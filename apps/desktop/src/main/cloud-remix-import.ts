/**
 * Zero-execution strict-allowlist local Remix importer for PressMake Cloud Phase 2.
 *
 * Security invariants:
 * - Strictly static data transfer & local file creation: NEVER invokes `eval`, dynamic `import`,
 *   child processes/build tools, or any browser/WebContents on downloaded Remix content.
 * - Validates the full bundle manifest through `@pressmake/cloud-contract`'s
 *   `validateRemixBundleManifest` + `resolveRemixImportPathSegments` BEFORE downloading any byte.
 * - Enforces same-origin anti-SSRF, streaming byte ceiling, and exact SHA-256 verification on
 *   every downloaded file.
 * - Enforces `assertNoSymlinkPath` + `realpath` containment + exclusive `"wx"` file creation at
 *   every directory and leaf path segment inside an isolated staging directory.
 * - Thoroughly removes all temporary directories on any error, validation failure, or abort.
 */

import { randomUUID } from "node:crypto";
import { lstatSync, rmSync, type BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath } from "node:fs/promises";
import path from "node:path";
import {
  CLOUD_REMIX_LIMITS,
  buildRemixAttributionRecord,
  resolveRemixImportPathSegments,
  validateReleaseIdParam,
  validateRemixAttributionRecord,
  validateRemixBundleManifest,
  type CloudDesktopImportRemixProjectResult,
  type CloudOriginConfigInput,
  type CloudRemixAttributionRecord,
  type CloudRemixBundleManifest,
  type CloudRemixImportProgressEvent,
  type CloudRemixImportStage,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";
import {
  LocalCasStore,
  LocalLedger,
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  isOutsideRoot,
  readRegularFileBounded,
  renameWithWindowsRetry,
} from "@pressmake/core";
import type { ProjectMeta, SessionSnapshot } from "@pressmake/protocol";
import {
  PressMakeCloudApiError,
  downloadAndVerifyRemixFile,
  fetchCloudRemixBundle,
  redactSecrets,
  resolvePressMakeCloudPortalOrigin,
} from "@pressmake/studio-host/main";
import type { RecentProjectRecord } from "./recent-projects.js";

export const CLOUD_REMIX_ATTRIBUTION_FILENAME = "remix-attribution.json" as const;
const MAX_ATTRIBUTION_FILE_BYTES = 64 * 1024;
const MAX_PROJECT_NAME_LENGTH = 80;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/g;

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError" || /aborted|canceled/i.test(err.message))
  );
}

function isStrictlyInsideDir(canonicalRoot: string, canonicalTarget: string): boolean {
  const rel = path.relative(canonicalRoot, canonicalTarget);
  return Boolean(rel && !isOutsideRoot(rel));
}

function resolveImportedProjectName(sourceTitle: string, requestedName?: string): string {
  const cleanRequested = requestedName?.replace(CONTROL_CHAR_RE, " ").trim() ?? "";
  if (cleanRequested.length > 0) {
    return cleanRequested.slice(0, MAX_PROJECT_NAME_LENGTH).trim() || "Remixed Game";
  }
  const suffix = " (Remix)";
  const cleanSource = sourceTitle.replace(CONTROL_CHAR_RE, " ").trim() || "Remixed Game";
  const maxBaseLen = MAX_PROJECT_NAME_LENGTH - suffix.length;
  const trimmedBase =
    cleanSource.length > maxBaseLen ? cleanSource.slice(0, maxBaseLen).trimEnd() : cleanSource;
  return `${trimmedBase || "Game"}${suffix}`;
}

function sanitizeProjectDirSlug(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "remix-game";
}

function isSameFilesystemEntry(current: BigIntStats, original: BigIntStats): boolean {
  return current.dev === original.dev && current.ino === original.ino;
}

function assertOriginalDirectory(dir: string, identity: BigIntStats): void {
  assertNoSymlinkPathSync(dir, { leaf: "directory" });
  if (!isSameFilesystemEntry(lstatSync(dir, { bigint: true }), identity)) {
    throw new PressMakeCloudApiError("PATH_UNSAFE", "Remix import directory changed during the operation");
  }
}

async function writeExclusiveFileDurable(filePath: string, content: Uint8Array | string): Promise<void> {
  const fh = await open(filePath, "wx", 0o644);
  try {
    await fh.writeFile(content);
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function allocateUniqueProjectDir(
  canonicalManagedRoot: string,
  projectName: string,
): Promise<string> {
  const slug = sanitizeProjectDirSlug(projectName);
  const stamp = Date.now().toString(36);
  for (let attempt = 0; attempt < 8; attempt++) {
    const suffix = randomUUID();
    const candidate = path.join(canonicalManagedRoot, `${slug}-remix-${stamp}-${suffix}`);
    if (path.dirname(candidate) !== canonicalManagedRoot) {
      throw new PressMakeCloudApiError("PATH_UNSAFE", "Computed Remix project directory escapes managed root");
    }
    await assertNoSymlinkPath(candidate, { allowMissing: true });
    try {
      await lstat(candidate);
      // Already exists; pick another random suffix
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return candidate;
      }
      throw err;
    }
  }
  throw new PressMakeCloudApiError("CONFLICT", "Failed to allocate unique directory for imported Remix project");
}

function makeInitialRemixSessionSnapshot(savedAt: string): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "mock",
    provider: "pressmake-local",
    modelId: "zero-key-deterministic",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt,
  };
}

/**
 * Safely reads and validates `.pressmake/remix-attribution.json` from an active workspace.
 * Returns `null` when absent, symlinked, outside `.pressmake`, or invalid.
 */
export async function readWorkspaceRemixAttribution(
  workspaceDir: string,
  originConfig?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): Promise<CloudRemixAttributionRecord | null> {
  try {
    await assertNoSymlinkPath(workspaceDir, { leaf: "directory" });
    const canonicalWorkspaceDir = await realpath(workspaceDir);
    const metaDir = path.join(canonicalWorkspaceDir, ".pressmake");
    await assertNoSymlinkPath(metaDir, { leaf: "directory" });
    const canonicalMetaDir = await realpath(metaDir);
    if (!isStrictlyInsideDir(canonicalWorkspaceDir, canonicalMetaDir)) {
      return null;
    }

    const attrPath = path.join(canonicalMetaDir, CLOUD_REMIX_ATTRIBUTION_FILENAME);
    await assertNoSymlinkPath(attrPath, { leaf: "file" });
    const canonicalAttrPath = await realpath(attrPath);
    if (!isStrictlyInsideDir(canonicalMetaDir, canonicalAttrPath)) {
      return null;
    }

    const bytes = await readRegularFileBounded(attrPath, MAX_ATTRIBUTION_FILE_BYTES);
    const raw = JSON.parse(bytes.toString("utf8")) as unknown;
    const validated = validateRemixAttributionRecord(raw, originConfig);
    return validated.ok ? validated.value : null;
  } catch {
    return null;
  }
}

export interface ImportCloudRemixProjectParams {
  readonly remixOpId: string;
  readonly releaseId: string;
  readonly projectName?: string;
  readonly portalOrigin?: string;
  readonly accessToken?: string;
  readonly managedProjectsRoot: string;
  readonly driveHelperPath?: string;
  readonly recentProjects?: { readonly record: (entry: RecentProjectRecord) => Promise<void> };
  readonly authorizeProjectDir?: (dirPath: string) => Promise<void>;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: CloudRemixImportProgressEvent) => void;
  readonly now?: () => Date;
  /** Optional pre-fetched manifest object (still ALWAYS strictly validated via `validateRemixBundleManifest`). */
  readonly prefetchedManifest?: unknown;
}

/**
 * Downloads a verified opt-in Remix bundle and statically materializes an isolated local
 * PressMake project inside `managedProjectsRoot` without executing a single byte of downloaded code.
 */
export async function importCloudRemixProject(
  params: ImportCloudRemixProjectParams,
): Promise<CloudDesktopImportRemixProjectResult> {
  const accessToken = params.accessToken?.trim() || undefined;
  const secrets = [accessToken];

  let totalFiles = 0;
  let completedFiles = 0;
  let totalBytes = 0;
  let downloadedBytes = 0;

  const emitProgress = (
    stage: CloudRemixImportStage,
    extra?: { readonly currentFilePath?: string; readonly message?: string },
  ) => {
    params.onProgress?.({
      remixOpId: params.remixOpId,
      sourceReleaseId: params.releaseId,
      stage,
      completedFiles,
      totalFiles,
      downloadedBytes: Math.min(downloadedBytes, totalBytes),
      totalBytes,
      ...(extra?.currentFilePath !== undefined ? { currentFilePath: extra.currentFilePath } : {}),
      ...(extra?.message !== undefined
        ? { message: redactSecrets(extra.message, secrets) }
        : {}),
    });
  };

  let dirToCleanup: string | null = null;
  let managedRootIdentity: BigIntStats | undefined;
  let importDirIdentity: BigIntStats | undefined;

  try {
    params.signal?.throwIfAborted();

    const idCheck = validateReleaseIdParam(params.releaseId);
    if (!idCheck.ok) {
      throw new PressMakeCloudApiError(idCheck.error.code, idCheck.error.message, {
        secretsToRedact: secrets,
      });
    }
    const { portalOrigin, allowLocalhostHttp } = resolvePressMakeCloudPortalOrigin({
      ...(params.portalOrigin ? { portalOrigin: params.portalOrigin } : {}),
    });
    const originConfig = { portalOrigin, allowLocalhostHttp };

    // 1. Fetch manifest
    emitProgress("fetching_manifest", { message: "Fetching Remix bundle manifest" });
    const rawManifest: unknown =
      params.prefetchedManifest !== undefined
        ? params.prefetchedManifest
        : await fetchCloudRemixBundle({
            portalOrigin,
            releaseId: idCheck.value,
            ...(accessToken ? { accessToken } : {}),
            ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
            ...(params.signal ? { signal: params.signal } : {}),
          });

    params.signal?.throwIfAborted();

    // 2. Strictly validate manifest & all relative paths before touching disk or downloading files
    emitProgress("validating_bundle", { message: "Validating Remix bundle allowlist and paths" });
    const validatedManifest = validateRemixBundleManifest(rawManifest, { originConfig });
    if (!validatedManifest.ok) {
      throw new PressMakeCloudApiError("REMIX_BUNDLE_INVALID", validatedManifest.error.message, {
        details: {
          validationCode: validatedManifest.error.code,
          ...(validatedManifest.error.details ?? {}),
        },
        secretsToRedact: secrets,
      });
    }
    const manifest: CloudRemixBundleManifest = validatedManifest.value;
    if (manifest.sourceReleaseId !== idCheck.value) {
      throw new PressMakeCloudApiError(
        "REMIX_BUNDLE_INVALID",
        `Remix manifest sourceReleaseId "${manifest.sourceReleaseId}" does not match requested release "${idCheck.value}"`,
        { secretsToRedact: secrets },
      );
    }
    totalFiles = manifest.files.length;
    totalBytes = manifest.totalBytes;

    // Prepare isolated staging directory on the same volume as `managedProjectsRoot`
    const verifiedManagedRoot = await assertLocalNonNetworkRootAsync(
      params.managedProjectsRoot,
      params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : undefined,
    );
    await assertNoSymlinkPath(verifiedManagedRoot, { leaf: "directory", allowMissing: true });
    await mkdir(verifiedManagedRoot, { recursive: true });
    await assertNoSymlinkPath(verifiedManagedRoot, { leaf: "directory" });
    const canonicalManagedRoot = await realpath(verifiedManagedRoot);

    managedRootIdentity = lstatSync(canonicalManagedRoot, { bigint: true });
    const stagingDir = await mkdtemp(path.join(canonicalManagedRoot, ".pm-remix-tmp-"));
    dirToCleanup = stagingDir;
    importDirIdentity = lstatSync(stagingDir, { bigint: true });
    await assertNoSymlinkPath(stagingDir, { leaf: "directory" });
    const canonicalStagingDir = await realpath(stagingDir);
    if (!isStrictlyInsideDir(canonicalManagedRoot, canonicalStagingDir)) {
      throw new PressMakeCloudApiError("PATH_UNSAFE", "Remix staging directory escaped managed projects root");
    }

    // 3. Stream, verify, and statically write every whitelisted file into staging
    let cumulativeWrittenBytes = 0;
    for (const file of manifest.files) {
      params.signal?.throwIfAborted();

      const segCheck = resolveRemixImportPathSegments(file.path);
      if (!segCheck.ok) {
        throw new PressMakeCloudApiError(segCheck.error.code, segCheck.error.message, {
          secretsToRedact: secrets,
        });
      }
      const segments = segCheck.value;

      emitProgress("downloading_files", {
        currentFilePath: file.path,
        message: `Downloading ${file.path}`,
      });

      const bytesBeforeFile = downloadedBytes;
      const downloaded = await downloadAndVerifyRemixFile({
        portalOrigin,
        downloadUrl: file.downloadUrl,
        expectedBytes: file.bytes,
        expectedSha256Hex: file.sha256Hex,
        ...(accessToken ? { accessToken } : {}),
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
        onChunkBytes: (delta) => {
          downloadedBytes += delta;
          emitProgress("downloading_files", { currentFilePath: file.path });
        },
      });
      params.signal?.throwIfAborted();
      assertOriginalDirectory(canonicalManagedRoot, managedRootIdentity);
      assertOriginalDirectory(canonicalStagingDir, importDirIdentity);

      if (
        downloaded.byteLength !== file.bytes ||
        cumulativeWrittenBytes + downloaded.byteLength > CLOUD_REMIX_LIMITS.maxTotalBytes
      ) {
        throw new PressMakeCloudApiError(
          "BUNDLE_TOO_LARGE",
          `Remix bundle exceeded maximum total byte budget (${CLOUD_REMIX_LIMITS.maxTotalBytes} bytes)`,
          { secretsToRedact: secrets },
        );
      }

      // Segment-by-segment symlink-free directory creation + realpath containment verification
      let currentDir = canonicalStagingDir;
      for (let i = 0; i < segments.length - 1; i++) {
        currentDir = path.join(currentDir, segments[i]!);
        await assertNoSymlinkPath(currentDir, { leaf: "directory", allowMissing: true });
        await mkdir(currentDir, { recursive: true });
        await assertNoSymlinkPath(currentDir, { leaf: "directory" });
        const realParent = await realpath(currentDir);
        if (!isStrictlyInsideDir(canonicalStagingDir, realParent)) {
          throw new PressMakeCloudApiError(
            "PATH_UNSAFE",
            `Remix parent directory escaped staging root: ${file.path}`,
          );
        }
        currentDir = realParent;
      }

      const leafName = segments[segments.length - 1]!;
      const targetFilePath = path.join(currentDir, leafName);
      await assertNoSymlinkPath(targetFilePath, { leaf: "file", allowMissing: true });
      await writeExclusiveFileDurable(targetFilePath, downloaded.bytes);
      await assertNoSymlinkPath(targetFilePath, { leaf: "file" });
      const realLeaf = await realpath(targetFilePath);
      if (!isStrictlyInsideDir(canonicalStagingDir, realLeaf)) {
        throw new PressMakeCloudApiError(
          "PATH_UNSAFE",
          `Written Remix file escaped staging root: ${file.path}`,
        );
      }

      cumulativeWrittenBytes += downloaded.byteLength;
      downloadedBytes = bytesBeforeFile + file.bytes;
      completedFiles += 1;
      emitProgress("downloading_files", {
        currentFilePath: file.path,
        message: `Verified ${file.path}`,
      });
    }

    if (completedFiles !== manifest.fileCount || cumulativeWrittenBytes !== manifest.totalBytes) {
      throw new PressMakeCloudApiError(
        "SIZE_MISMATCH",
        "Downloaded Remix file count or total byte count did not match manifest",
        { secretsToRedact: secrets },
      );
    }

    // 4. Statically initialize local `.pressmake` metadata, ledger.sqlite, CAS baseline & attribution
    params.signal?.throwIfAborted();
    emitProgress("writing_project", { message: "Writing local PressMake project metadata" });

    const importedAtIso = (params.now?.() ?? new Date()).toISOString();
    const projectName = resolveImportedProjectName(manifest.sourceTitle, params.projectName);
    const projectMeta: ProjectMeta = {
      projectId: `pm-${randomUUID().slice(0, 8)}`,
      name: projectName,
      engineId: manifest.sourceEngineId,
      skeletonId: "blank",
      servingProfile: manifest.sourceServingProfile,
      createdAt: importedAtIso,
    };

    const attribution = buildRemixAttributionRecord(manifest, importedAtIso);
    const attrCheck = validateRemixAttributionRecord(attribution, originConfig);
    if (!attrCheck.ok) {
      throw new PressMakeCloudApiError("REMIX_BUNDLE_INVALID", attrCheck.error.message, {
        secretsToRedact: secrets,
      });
    }

    const stagingMetaDir = path.join(canonicalStagingDir, ".pressmake");
    await mkdir(stagingMetaDir, { mode: 0o755 });
    await assertNoSymlinkPath(stagingMetaDir, { leaf: "directory" });

    await writeExclusiveFileDurable(
      path.join(stagingMetaDir, CLOUD_REMIX_ATTRIBUTION_FILENAME),
      `${JSON.stringify(attrCheck.value, null, 2)}\n`,
    );

    const store = new LocalCasStore(path.join(stagingMetaDir, "cas"));
    await store.init();
    const ledger = new LocalLedger(path.join(stagingMetaDir, "ledger.sqlite"));
    try {
      ledger.createProject(projectMeta);
      const initLease = ledger.acquireMaintenanceLease(
        projectMeta.projectId,
        `maint-remix-init-${randomUUID()}`,
      );
      try {
        const snap = await store.snapshotSource(canonicalStagingDir, params.signal);
        ledger.setProjectBaseline(
          projectMeta.projectId,
          snap.sourceRev,
          makeInitialRemixSessionSnapshot(importedAtIso),
        );
      } finally {
        ledger.releaseMaintenanceLease(projectMeta.projectId, initLease.leaseId);
      }
    } finally {
      ledger.close();
    }

    params.signal?.throwIfAborted();

    // Write the complete readiness marker under a temporary name so the project list
    // only discovers it at its final path.
    await assertNoSymlinkPath(stagingMetaDir, { leaf: "directory" });
    const metaIdentity = lstatSync(stagingMetaDir, { bigint: true });
    const markerName = ".project-ready.tmp";
    const markerPath = path.join(stagingMetaDir, markerName);
    await writeExclusiveFileDurable(markerPath, `${JSON.stringify(projectMeta, null, 2)}\n`);
    const markerIdentity = lstatSync(markerPath, { bigint: true });
    const finalDir = await allocateUniqueProjectDir(canonicalManagedRoot, projectName);
    const rootIdentity = managedRootIdentity;
    const stagingIdentity = importDirIdentity;
    await renameWithWindowsRetry(canonicalStagingDir, finalDir, params.signal, () => {
      assertOriginalDirectory(canonicalManagedRoot, rootIdentity);
      assertOriginalDirectory(canonicalStagingDir, stagingIdentity);
      if (lstatSync(finalDir, { throwIfNoEntry: false })) {
        throw new PressMakeCloudApiError("CONFLICT", "Remix target directory already exists");
      }
    });
    dirToCleanup = finalDir;

    await assertNoSymlinkPath(finalDir, { leaf: "directory" });
    const canonicalFinalDir = await realpath(finalDir);
    if (!isStrictlyInsideDir(canonicalManagedRoot, canonicalFinalDir)) {
      throw new PressMakeCloudApiError("PATH_UNSAFE", "Final Remix project directory escaped managed root");
    }

    const finalMetaDir = path.join(canonicalFinalDir, ".pressmake");
    const finalMarker = path.join(finalMetaDir, markerName);
    const projectJson = path.join(finalMetaDir, "project.json");
    await renameWithWindowsRetry(finalMarker, projectJson, params.signal, () => {
      assertOriginalDirectory(canonicalManagedRoot, rootIdentity);
      assertOriginalDirectory(canonicalFinalDir, stagingIdentity);
      assertOriginalDirectory(finalMetaDir, metaIdentity);
      assertNoSymlinkPathSync(finalMarker, { leaf: "file" });
      if (!isSameFilesystemEntry(lstatSync(finalMarker, { bigint: true }), markerIdentity) ||
          lstatSync(projectJson, { throwIfNoEntry: false })) {
        throw new PressMakeCloudApiError("PATH_UNSAFE", "Remix project readiness marker changed during import");
      }
    });

    params.signal?.throwIfAborted();
    if (params.authorizeProjectDir) {
      await params.authorizeProjectDir(canonicalFinalDir);
    }
    params.signal?.throwIfAborted();
    if (params.recentProjects) {
      await params.recentProjects.record({
        workspaceDir: canonicalFinalDir,
        projectId: projectMeta.projectId,
        name: projectMeta.name,
        engineId: projectMeta.engineId,
        skeletonId: projectMeta.skeletonId,
        updatedAt: importedAtIso,
      });
    }

    // Fully committed and registered: disarm rollback cleanup
    dirToCleanup = null;

    emitProgress("done", { message: "Remix project imported" });

    return {
      ok: true,
      projectId: projectMeta.projectId,
      projectName: projectMeta.name,
      workspaceDir: canonicalFinalDir,
      engineId: manifest.sourceEngineId,
      importedFiles: completedFiles,
      importedBytes: cumulativeWrittenBytes,
      skippedPaths: [...(manifest.omittedPaths ?? [])],
      attribution: attrCheck.value,
    };
  } catch (err) {
    if (dirToCleanup && managedRootIdentity && importDirIdentity) {
      try {
        assertOriginalDirectory(path.dirname(dirToCleanup), managedRootIdentity);
        assertOriginalDirectory(dirToCleanup, importDirIdentity);
        rmSync(dirToCleanup, { recursive: true, force: true });
      } catch {
        // A replaced or inaccessible directory no longer belongs to this operation.
      }
    }

    const aborted = isAbortError(err, params.signal);
    const safeMessage = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    emitProgress(aborted ? "canceled" : "error", {
      message: aborted ? "Remix import canceled" : safeMessage,
    });

    if (err instanceof PressMakeCloudApiError) {
      throw err;
    }
    if (aborted) {
      const abortErr = new Error(safeMessage || "Remix import canceled");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    throw new PressMakeCloudApiError("INTERNAL_ERROR", safeMessage, {
      secretsToRedact: secrets,
      cause: err,
    });
  }
}
