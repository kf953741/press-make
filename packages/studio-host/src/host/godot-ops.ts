import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";
import { assertLocalNonNetworkRootAsync, assertNoSymlinkPath } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  checkGodotDesktopTemplates,
  exportGodotDesktop,
  type GodotDesktopTemplateCheck,
  type GodotExecutablePin,
} from "@pressmake/engine-godot-4";
import type { StudioEnginesOptions } from "../project-lifecycle.js";
import {
  CheckGodotDesktopTemplatesRequestSchema,
  ExportGodotDesktopRequestSchema,
  type CheckGodotDesktopTemplatesRequest,
  type ExportGodotDesktopRequest,
  type ExportGodotDesktopRpcResult,
} from "../rpc.js";
import { buildDeterministicZip, type ZipFileInput } from "../zip-export.js";
import { writeAtomicExportFile } from "../export-destination.js";
import { stripMatchingAuthorizedExportRoot } from "./export-ops.js";
import type { StudioHostOpsContext } from "./types.js";

export function buildUpdatedGodotEnginesOptions(
  current: StudioEnginesOptions | undefined,
  godotPath?: string,
  templatesFolder?: string,
): StudioEnginesOptions {
  const trimmed = godotPath?.trim();
  const trimmedTpl = templatesFolder?.trim();
  const prev = current?.godot;
  const nextGodot = {
    ...(prev?.templatesDir ? { templatesDir: prev.templatesDir } : {}),
    ...(prev?.skillsDir ? { skillsDir: prev.skillsDir } : {}),
    ...(trimmed ? { godotPath: trimmed } : {}),
    ...(trimmedTpl
      ? { templatesFolder: trimmedTpl }
      : prev?.templatesFolder
        ? { templatesFolder: prev.templatesFolder }
        : {}),
  };
  return {
    ...current,
    godot: nextGodot,
  };
}

export async function checkGodotDesktopTemplatesOp(
  rawReq: CheckGodotDesktopTemplatesRequest,
  executablePin: GodotExecutablePin | null = null,
): Promise<GodotDesktopTemplateCheck> {
  const req = CheckGodotDesktopTemplatesRequestSchema.parse(rawReq);
  return checkGodotDesktopTemplates({
    platform: req.platform,
    ...(req.arch ? { arch: req.arch } : {}),
    executablePin,
  });
}

function assertInsideAuthorizedRoot(root: string, target: string): void {
  const rel = path.relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error("Export path must stay inside the authorized export directory");
  }
}

async function collectGodotRegularFiles(
  rootDir: string,
  signal: AbortSignal,
): Promise<ZipFileInput[]> {
  const collected: ZipFileInput[] = [];
  const walk = async (curDir: string, relPrefix: string): Promise<void> => {
    signal.throwIfAborted();
    const entries = await readdir(curDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      signal.throwIfAborted();
      const fullPath = path.join(curDir, entry.name);
      const st = await lstat(fullPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Godot desktop export produced disallowed symlink: ${entry.name}`);
      }
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (st.isDirectory()) {
        await walk(fullPath, relPosix);
      } else if (st.isFile()) {
        assertSafeRelativePosixPath(relPosix);
        collected.push({
          path: relPosix,
          data: await readFile(fullPath),
          ...(st.mode & 0o111 ? { mode: 0o100644 | (st.mode & 0o111) } : {}),
        });
      }
    }
  };
  await walk(rootDir, "");
  return collected;
}

export async function exportGodotDesktopOp(
  host: StudioHostOpsContext,
  rawReq: ExportGodotDesktopRequest,
  authorizedRoot?: string,
  executablePin: GodotExecutablePin | null = null,
): Promise<ExportGodotDesktopRpcResult> {
  const req = ExportGodotDesktopRequestSchema.parse(
    stripMatchingAuthorizedExportRoot(rawReq, authorizedRoot),
  );
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.project.engineId !== "godot-4") {
    throw new Error(
      `Godot desktop export is only supported for godot-4 projects (current engine: ${ctx.project.engineId})`,
    );
  }
  const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
  if (!rev) {
    throw new Error(`Revision v${req.revision} not found`);
  }

  return host.trackMaintenanceOp(ctx, async (ac) => {
    const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
    let stagingCleanup: (() => Promise<void>) | null = null;
    let tempExportParent: string | null = null;
    try {
      await ctx.store.verifySealedSource(rev.sourceRev);
      const isZipOutput = req.outPath.trim().toLowerCase().endsWith(".zip");
      const driveOpts = host.driveHelperPath ? { driveHelperPath: host.driveHelperPath } : undefined;
      const requestedOut = await assertLocalNonNetworkRootAsync(req.outPath, driveOpts);
      const resolvedAuthRoot = authorizedRoot ? path.resolve(authorizedRoot) : null;
      if (resolvedAuthRoot) {
        assertInsideAuthorizedRoot(resolvedAuthRoot, requestedOut);
      }
      await assertNoSymlinkPath(requestedOut, {
        leaf: isZipOutput ? "file" : "directory",
        allowMissing: true,
      });
      if (resolvedAuthRoot && !isZipOutput) {
        const parentDir = path.dirname(requestedOut);
        await mkdir(parentDir, { recursive: true });
        const canonicalParent = await realpath(parentDir);
        const canonicalDest = path.join(canonicalParent, path.basename(requestedOut));
        const canonicalRoot = await realpath(resolvedAuthRoot);
        assertInsideAuthorizedRoot(canonicalRoot, canonicalDest);
      }

      const staging = await ctx.store.createIsolatedStagingFromSourceRev(
        rev.sourceRev,
        host.externalStagingBaseDir ? { externalBaseDir: host.externalStagingBaseDir } : undefined,
      );
      stagingCleanup = staging.cleanup;
      host.assertNotClosing(ctx);

      let targetOutDir = requestedOut;
      if (isZipOutput) {
        tempExportParent = await mkdtemp(path.join(os.tmpdir(), "pm-godot-zip-out-"));
        targetOutDir = path.join(tempExportParent, "export");
      }

      const res = await exportGodotDesktop({
        sourceDir: staging.stagingWorkspace,
        outDir: targetOutDir,
        platform: req.platform,
        appName: req.appName ?? ctx.project.name,
        ...(req.arch ? { arch: req.arch } : {}),
        ...(req.bundleIdentifier ? { bundleIdentifier: req.bundleIdentifier } : {}),
        executablePin,
        expectedSourceRev: rev.sourceRev,
        signal: ac.signal,
      });

      host.assertNotClosing(ctx);
      if (isZipOutput) {
        const producedFiles = await collectGodotRegularFiles(res.outDir, ac.signal);
        const linuxEntry = res.platform === "Linux" ? producedFiles.find((file) => file.path === res.entryFile) : undefined;
        if (linuxEntry && !linuxEntry.mode) linuxEntry.mode = 0o100755;
        let finalBuf: Buffer;
        if (
          producedFiles.length === 1 &&
          producedFiles[0]!.path === res.entryFile &&
          res.entryFile.toLowerCase().endsWith(".zip")
        ) {
          finalBuf = producedFiles[0]!.data;
        } else {
          finalBuf = buildDeterministicZip(producedFiles);
        }
        const writtenPath = await writeAtomicExportFile(req.outPath, finalBuf, {
          ...(authorizedRoot ? { authorizedRoot } : {}),
          ...(host.driveHelperPath ? { driveHelperPath: host.driveHelperPath } : {}),
          signal: ac.signal,
        });
        return {
          platform: res.platform,
          arch: res.arch,
          outPath: writtenPath,
          entryFile: res.entryFile,
          bytes: finalBuf.byteLength,
          sha256Hex: sha256Hex(finalBuf),
          durationMs: res.durationMs,
          builtFromSourceRev: res.builtFromSourceRev,
          godotVersion: res.godotVersion,
        };
      }

      return {
        platform: res.platform,
        arch: res.arch,
        outPath: res.artifactPath,
        outDir: res.outDir,
        entryFile: res.entryFile,
        bytes: res.artifactBytes,
        sha256Hex: res.sha256,
        durationMs: res.durationMs,
        builtFromSourceRev: res.builtFromSourceRev,
        godotVersion: res.godotVersion,
      };
    } finally {
      if (tempExportParent) await rm(tempExportParent, { recursive: true, force: true }).catch(() => {});
      if (stagingCleanup) await stagingCleanup().catch(() => {});
      host.safeReleaseMaintenanceLease(ctx, lease.leaseId);
    }
  });
}
