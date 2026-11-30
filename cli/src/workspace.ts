import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rm, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  buildPlayOriginUrl,
  type CodingSession,
  type EngineAdapter,
  type ProjectMeta,
  type SessionSnapshot,
} from "@pressmake/protocol";
import {
  LocalCasStore,
  LocalLedger,
  TurnOrchestrator,
  assertLocalNonNetworkRoot,
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
} from "@pressmake/core";
import {
  createStudioEngineAdapter,
  findStudioTemplate,
  inferEngineIdForSkeleton,
} from "@pressmake/studio-host";
import { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import { createMcpStudioSession, servePressMakeMcpStdio } from "./mcp-server.js";

export interface LocalProjectContext {
  workspaceDir: string;
  metaDir: string;
  project: ProjectMeta;
  ledger: LocalLedger;
  store: LocalCasStore;
  engine: EngineAdapter;
  playtest: PlaywrightPlaytestRunner;
}

const META_DIR_NAME = ".pressmake";
const PROJECT_JSON = "project.json";

export async function initLocalProject(params: {
  targetDir: string;
  name: string;
  skeletonId?: string;
}): Promise<{ project: ProjectMeta; workspaceDir: string }> {
  const resolvedSkeletonId = params.skeletonId?.trim() ?? "sunlit-cove";
  if (!resolvedSkeletonId) throw new Error("--skeleton requires a non-empty template ID");
  if (resolvedSkeletonId !== "blank" && !findStudioTemplate(resolvedSkeletonId)) {
    throw new Error(`Unknown skeleton "${resolvedSkeletonId}". Run pressmake --help for available templates.`);
  }
  const engine = createStudioEngineAdapter(inferEngineIdForSkeleton(resolvedSkeletonId));
  const playtest = new PlaywrightPlaytestRunner();

  const workspaceDir = await assertLocalNonNetworkRootAsync(params.targetDir);
  await assertNoSymlinkPath(workspaceDir, { leaf: "directory", allowMissing: true });
  const metaDir = path.join(workspaceDir, META_DIR_NAME);

  let createdWorkspaceDir = false;
  try {
    const st = await lstat(workspaceDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to initialize symlink target directory: ${params.targetDir}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Init target exists and is not a directory: ${params.targetDir}`);
    }
    const entries = (await readdir(workspaceDir)).filter((e) => e !== ".DS_Store");
    if (entries.includes(META_DIR_NAME)) {
      throw new Error(
        `Directory "${workspaceDir}" is already an initialized Press Make project; refusing to overwrite`,
      );
    }
    if (entries.length > 0) {
      throw new Error(
        `Directory "${workspaceDir}" is not empty (${entries.length} existing entry/entries); refusing to overwrite`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      await mkdir(workspaceDir, { recursive: true });
      createdWorkspaceDir = true;
    } else {
      throw err;
    }
  }

  // Atomic OS-kernel exclusive claim: concurrent `init` on same empty dir fails immediately with EEXIST!
  try {
    await mkdir(metaDir, { recursive: false });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Directory "${workspaceDir}" is already an initialized Press Make project (or concurrent init in progress)`,
      );
    }
    throw err;
  }

  const createdFiles: string[] = [];
  const createdDirs: string[] = [];
  const scaffoldTmp = path.join(metaDir, ".scaffold-tmp");

  async function promoteScaffoldExclusively(srcDir: string, dstDir: string): Promise<void> {
    const entries = await readdir(srcDir, { withFileTypes: true });
    for (const ent of entries) {
      const srcChild = path.join(srcDir, ent.name);
      const dstChild = path.join(dstDir, ent.name);
      if (ent.isDirectory()) {
        // Atomic kernel-enforced mkdir(recursive:false) -> EEXIST if user created dir/file concurrently!
        await mkdir(dstChild, { recursive: false });
        createdDirs.push(dstChild);
        await promoteScaffoldExclusively(srcChild, dstChild);
      } else {
        const bytes = await readFile(srcChild);
        // Atomic kernel-enforced O_CREAT | O_EXCL -> EEXIST if user created file concurrently (NEVER overwrites)!
        const fh = await open(
          dstChild,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
          0o644,
        );
        // Register immediately after exclusive create succeeds so even a mid-write ENOSPC/I/O error unlinks the partial file!
        createdFiles.push(dstChild);
        try {
          await fh.writeFile(bytes);
        } finally {
          await fh.close();
        }
      }
    }
  }

  try {
    const postClaimEntries = (await readdir(workspaceDir)).filter(
      (e) => e !== ".DS_Store" && e !== META_DIR_NAME,
    );
    if (postClaimEntries.length > 0) {
      throw new Error(
        `Directory "${workspaceDir}" is not empty (${postClaimEntries.length} existing entry/entries); refusing to overwrite`,
      );
    }

    // P0-2: Scaffold into private staging inside `.pressmake/.scaffold-tmp` FIRST, then promote every
    // directory via atomic `mkdir(recursive:false)` and every file via atomic `O_CREAT | O_EXCL`!
    await mkdir(scaffoldTmp, { recursive: false });
    await engine.scaffold(scaffoldTmp, resolvedSkeletonId, params.name);

    const prePromoteEntries = (await readdir(workspaceDir)).filter(
      (e) => e !== ".DS_Store" && e !== META_DIR_NAME,
    );
    if (prePromoteEntries.length > 0) {
      throw new Error(
        `Directory "${workspaceDir}" is not empty (${prePromoteEntries.length} existing entry/entries); refusing to overwrite`,
      );
    }

    await promoteScaffoldExclusively(scaffoldTmp, workspaceDir);
    await rm(scaffoldTmp, { recursive: true, force: true });

    const project: ProjectMeta = {
      projectId: `pm-${randomUUID().slice(0, 8)}`,
      name: params.name,
      engineId: engine.id,
      skeletonId: resolvedSkeletonId,
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    };

    const projectJsonPath = path.join(metaDir, PROJECT_JSON);
    const fh = await open(
      projectJsonPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o644,
    );
    try {
      await fh.writeFile(`${JSON.stringify(project, null, 2)}\n`, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }

    const canonicalWorkspaceDir = await realpath(workspaceDir);
    assertLocalNonNetworkRoot(canonicalWorkspaceDir);
    const canonicalMetaDir = path.join(canonicalWorkspaceDir, META_DIR_NAME);
    const ledger = new LocalLedger(path.join(canonicalMetaDir, "ledger.sqlite"));
    const store = new LocalCasStore(path.join(canonicalMetaDir, "cas"));
    try {
      await store.init();
      const policy = {
        profile: engine.playtestProfile(project),
        expectedSuiteVersion: playtest.suiteVersion,
      };
      ledger.createProject(project, policy);
      const snap = await store.snapshotSource(workspaceDir);
      ledger.setProjectBaseline(project.projectId, snap.sourceRev, makeIdleSnapshot());
    } finally {
      ledger.close();
    }

    return { project, workspaceDir };
  } catch (err) {
    // Delete ONLY the exact files we created (`unlink`) and ONLY empty dirs we created (`rmdir` — fails
    // with ENOTEMPTY if any user file was added inside e.g. `src/`!), NEVER recursive `rm` on workspace!
    for (let i = createdFiles.length - 1; i >= 0; i--) {
      await unlink(createdFiles[i]!).catch(() => {});
    }
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      await rmdir(createdDirs[i]!).catch(() => {});
    }
    await rm(metaDir, { recursive: true, force: true }).catch(() => {});
    if (createdWorkspaceDir) {
      await rmdir(workspaceDir).catch(() => {});
    }
    throw err;
  }
}

export async function openLocalProject(
  targetDir: string,
  opts?: { recoverOnOpen?: boolean },
): Promise<LocalProjectContext> {
  const requestedDir = await assertLocalNonNetworkRootAsync(targetDir);
  await assertNoSymlinkPath(requestedDir, { leaf: "directory" });
  const workspaceDir = await realpath(requestedDir);
  assertLocalNonNetworkRoot(workspaceDir);
  const metaDir = path.join(workspaceDir, META_DIR_NAME);
  const projectJson = path.join(metaDir, PROJECT_JSON);
  await assertNoSymlinkPath(projectJson, { leaf: "file" });
  const raw = await readFile(projectJson, "utf8");
  const project = JSON.parse(raw) as ProjectMeta;

  const ledger = new LocalLedger(path.join(metaDir, "ledger.sqlite"));
  try {
    const store = new LocalCasStore(path.join(metaDir, "cas"));
    await store.init();

    const engine = createStudioEngineAdapter(project.engineId);
    const playtest = new PlaywrightPlaytestRunner();

    // P1-1: Unified crash recovery on cold CLI process open (fences dead worker & reconciles pending sync!)
    if (opts?.recoverOnOpen !== false) {
      const sync = ledger.getProjectSyncState(project.projectId);
      if (
        sync &&
        (sync.activeAttemptId !== null ||
          sync.pendingSyncSourceRev !== null ||
          sync.syncedCasVersion < sync.casVersion)
      ) {
        const existingSnap =
          sync.previewRev !== null
            ? (ledger.getSessionSnapshot(project.projectId, sync.previewRev) ?? undefined)
            : undefined;
        const recoveryOrch = new TurnOrchestrator({
          project,
          workspaceDir,
          ledger,
          store,
          engine,
          session: createPreservingCliSession(existingSnap),
          playtest,
        });
        await recoveryOrch.recoverAfterProcessRestart();
      }
    }

    return {
      workspaceDir,
      metaDir,
      project,
      ledger,
      store,
      engine,
      playtest,
    };
  } catch (err) {
    ledger.close();
    throw err;
  }
}

/**
 * CLI session facade that PRESERVES any committed Pi SDK (or prior) SessionSnapshot
 * instead of clobbering it with an empty mock snapshot during deterministic CLI commits/tunes!
 */
export function createPreservingCliSession(existingSnapshot?: SessionSnapshot): CodingSession {
  let snap: SessionSnapshot = existingSnapshot ?? makeIdleSnapshot();
  return {
    adapterKind: snap.adapterKind,
    async run(req) {
      return {
        attemptId: req.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: "CLI deterministic turn",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        provider: snap.provider,
        modelId: snap.modelId,
        snapshot: snap,
      };
    },
    async cancel() {},
    async awaitSettled() {},
    async exportSnapshot() {
      return snap;
    },
    async restore(next) {
      snap = next;
    },
  };
}

export async function runCliCommand(argv: readonly string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    return {
      exitCode: 0,
      stdout: [
        "Press Make CLI (Stage 1 — Local-First Zero-Cloud-Compute Game Studio)",
        "",
        "Commands:",
        "  pressmake init <dir> [--name <title>] [--skeleton sunlit-cove|neon-survivor|pixel-dash|gate-rush|skyward-drift|voxel-arena|lantern-hopper|blank]",
        "  pressmake status [dir]",
        "  pressmake build [dir]",
        "  pressmake playtest [dir] [--seed 42]",
        "  pressmake commit [dir] [--message <summary>]",
        "  pressmake tune [dir] <key=value>...",
        "  pressmake rollback [dir] <targetRevision>",
        "  pressmake publish [dir] [revision] [--domain pmplay.gg]",
        "  pressmake mcp [--workspace <dir>]",
      ].join("\n"),
      stderr: "",
    };
  }

  try {
    if (cmd === "init") {
      const targetDir = rest[0] ?? ".";
      const skeletonId = readFlag(rest, "--skeleton")?.trim();
      if (rest.includes("--skeleton") && (!skeletonId || skeletonId.startsWith("--"))) {
        throw new Error("--skeleton requires a non-empty template ID");
      }
      const templateMeta = findStudioTemplate(skeletonId);
      const name = readFlag(rest, "--name") ?? templateMeta?.name ?? "Sunlit Cove";
      const { project, workspaceDir } = await initLocalProject({
        targetDir,
        name,
        ...(skeletonId !== undefined ? { skeletonId } : {}),
      });
      return {
        exitCode: 0,
        stdout: `Initialized Press Make project "${project.name}" (${project.projectId}) at ${workspaceDir}\nEngine: ${project.engineId} | Skeleton: ${project.skeletonId}`,
        stderr: "",
      };
    }

    if (cmd === "status") {
      const ctx = await openLocalProject(rest[0] ?? ".");
      try {
        const proj = ctx.ledger.getProject(ctx.project.projectId)!;
        const revs = ctx.ledger.listRevisions(ctx.project.projectId);
        const cost = ctx.ledger.getProjectTotalCost(ctx.project.projectId);
        const lines = [
          `Project: ${proj.name} (${proj.projectId})`,
          `Engine:  ${proj.engineId} | Skeleton: ${proj.skeletonId}`,
          `Preview: ${proj.pointers.previewRev !== null ? `v${proj.pointers.previewRev}` : "(none)"} | CAS: ${proj.pointers.casVersion} | Epoch: ${proj.pointers.workerEpoch}`,
          `Publish: ${proj.pointers.publishedRev !== null ? `v${proj.pointers.publishedRev} (${proj.pointers.publishedDigestLabel})` : "(unpublished)"}`,
          `Cost:    $${cost.totalUsd.toFixed(4)} (${cost.entryCount} entries)`,
          `History: ${revs.length} committed revision(s)`,
          ...revs
            .slice(0, 8)
            .map((r) => `  v${r.revision}  ${r.artifactDigestLabel.slice(0, 12)}  ${r.summary}`),
        ];
        return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "build") {
      const ctx = await openLocalProject(rest[0] ?? ".");
      try {
        const { sourceRev } = await ctx.store.snapshotSource(ctx.workspaceDir);
        const staging = await ctx.store.createIsolatedStagingFromSourceRev(sourceRev);
        try {
          const val = await ctx.engine.validate(staging.stagingWorkspace, { timeoutMs: 45_000 });
          if (!val.ok) {
            return {
              exitCode: 1,
              stdout: "",
              stderr: `Validation failed:\n${val.issues.map((i) => `- [${i.code}] ${i.message}`).join("\n")}`,
            };
          }
          const raw = await ctx.engine.build(staging.stagingWorkspace, staging.stagingOutDir, {
            timeoutMs: 45_000,
          });
          if (raw.builtFromSourceRev !== sourceRev) {
            throw new Error(
              `Built artifact sourceRev mismatch: builtFromSourceRev=${String(raw.builtFromSourceRev)}, expected=${sourceRev}`,
            );
          }
          await ctx.store.verifyWorkspaceMatchesSourceRev(staging.stagingWorkspace, sourceRev);
          const sealed = await ctx.store.sealBuiltOutput({
            rawOutDir: raw.outDir,
            engineId: ctx.engine.id,
            entry: raw.manifest.entry,
            servingProfile: raw.manifest.servingProfile,
            durationMs: raw.durationMs,
            warnings: raw.warnings,
            expectedArtifactDigestHex: raw.artifactDigestHex,
          });
          if (sealed.artifactDigestHex !== raw.artifactDigestHex) {
            throw new Error(
              `Sealed artifact digest mismatch: sealed=${sealed.artifactDigestHex}, builder=${raw.artifactDigestHex}`,
            );
          }
          await ctx.store.verifySealedArtifact(sealed.artifactDigestHex);
          return {
            exitCode: 0,
            stdout: [
              `Built & sealed immutable artifact (${sealed.durationMs}ms)`,
              `  sourceRev:    ${sourceRev}`,
              `  digestHex:    ${sealed.artifactDigestHex}`,
              `  digestLabel:  ${sealed.artifactDigestLabel}`,
              `  totalBytes:   ${sealed.manifest.totalBytes}`,
              `  files:        ${sealed.manifest.files.length}`,
            ].join("\n"),
            stderr: "",
          };
        } finally {
          await staging.cleanup();
        }
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "playtest") {
      const dir = rest[0] && !rest[0].startsWith("--") ? rest[0] : ".";
      const rawSeed = readFlag(rest, "--seed");
      const parsedSeed =
        rawSeed !== undefined && /^-?\d+$/.test(rawSeed.trim())
          ? Number.parseInt(rawSeed.trim(), 10)
          : 42;
      const seed = Number.isSafeInteger(parsedSeed) ? parsedSeed : 42;

      const ctx = await openLocalProject(dir);
      try {
        const { sourceRev } = await ctx.store.snapshotSource(ctx.workspaceDir);
        const staging = await ctx.store.createIsolatedStagingFromSourceRev(sourceRev);
        let sealed;
        try {
          const raw = await ctx.engine.build(staging.stagingWorkspace, staging.stagingOutDir, {
            timeoutMs: 45_000,
          });
          if (raw.builtFromSourceRev !== sourceRev) {
            throw new Error(
              `Built artifact sourceRev mismatch: builtFromSourceRev=${String(raw.builtFromSourceRev)}, expected=${sourceRev}`,
            );
          }
          await ctx.store.verifyWorkspaceMatchesSourceRev(staging.stagingWorkspace, sourceRev);
          sealed = await ctx.store.sealBuiltOutput({
            rawOutDir: raw.outDir,
            engineId: ctx.engine.id,
            entry: raw.manifest.entry,
            servingProfile: raw.manifest.servingProfile,
            durationMs: raw.durationMs,
            warnings: raw.warnings,
            expectedArtifactDigestHex: raw.artifactDigestHex,
          });
          if (sealed.artifactDigestHex !== raw.artifactDigestHex) {
            throw new Error(
              `Sealed artifact digest mismatch: sealed=${sealed.artifactDigestHex}, builder=${raw.artifactDigestHex}`,
            );
          }
        } finally {
          await staging.cleanup();
        }
        const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
        if (!policy) throw new Error("Project has no trusted playtest policy");
        const profile = policy.profile;
        const evDir = path.join(ctx.store.evidenceDir, `cli-${Date.now()}`);
        const evidence = await ctx.playtest.run({
          artifact: sealed,
          profile,
          seed,
          startSceneId: profile.defaultSceneId,
          evidenceOutputDir: evDir,
          evidenceBaseDir: ctx.store.storeRoot,
        });
        const passed = evidence.assertions.filter((a) => a.passed).length;
        return {
          exitCode: evidence.promotable ? 0 : 1,
          stdout: [
            `Playtest ${evidence.promotable ? "PASSED" : "FAILED"} (${evidence.verificationLevel}) in ${evidence.durationMs}ms`,
            `  artifactLabel: ${sealed.artifactDigestLabel}`,
            `  assertions:    ${passed}/${evidence.assertions.length}`,
            `  frames:        ${evidence.contactSheetPaths.length} PNG(s) in ${evDir}/frames`,
            ...evidence.assertions
              .filter((a) => !a.passed)
              .map((a) => `  FAIL [${a.viewportId}:${a.id}] ${a.message ?? a.name}`),
          ].join("\n"),
          stderr: "",
        };
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "commit") {
      const dir = rest[0] && !rest[0].startsWith("--") ? rest[0] : ".";
      const summary = readFlag(rest, "--message") ?? "Commit verified workspace revision";
      const ctx = await openLocalProject(dir);
      try {
        const proj = ctx.ledger.getProject(ctx.project.projectId)!;
        const existingSnap =
          proj.pointers.previewRev !== null
            ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, proj.pointers.previewRev) ??
              undefined)
            : undefined;
        // Capture current live edits into the attempt's working copy so CLI commit picks up manual edits!
        const liveSnap = await ctx.store.snapshotSource(ctx.workspaceDir);
        const preservingSession = createPreservingCliSession(existingSnap);
        const cliCommitSession: CodingSession = {
          ...preservingSession,
          async run(req) {
            await ctx.store.restoreSource(liveSnap.sourceRev, req.workspaceDir);
            return preservingSession.run(req);
          },
        };
        const orch = new TurnOrchestrator({
          project: ctx.project,
          workspaceDir: ctx.workspaceDir,
          ledger: ctx.ledger,
          store: ctx.store,
          engine: ctx.engine,
          session: cliCommitSession,
          playtest: ctx.playtest,
        });
        const now = new Date().toISOString();
        const isFirst = proj.pointers.previewRev === null;
        const res = await orch.execute(
          isFirst
            ? {
                commandId: `cli-commit-${randomUUID()}`,
                projectId: ctx.project.projectId,
                expectedRevision: 0,
                expectedCasVersion: proj.pointers.casVersion,
                workerEpoch: proj.pointers.workerEpoch,
                kind: "create",
                prompt: summary,
                createdAt: now,
                expiresAt: new Date(Date.now() + 120_000).toISOString(),
              }
            : {
                commandId: `cli-commit-${randomUUID()}`,
                projectId: ctx.project.projectId,
                expectedRevision: proj.pointers.previewRev!,
                expectedCasVersion: proj.pointers.casVersion,
                workerEpoch: proj.pointers.workerEpoch,
                kind: "edit",
                prompt: summary,
                createdAt: now,
                expiresAt: new Date(Date.now() + 120_000).toISOString(),
              },
        );
        if (!res.committed) {
          return { exitCode: 1, stdout: "", stderr: `Commit rejected: ${res.errorMessage}` };
        }
        return {
          exitCode: 0,
          stdout: `Committed verified v${res.revision!.revision} (${res.revision!.artifactDigestLabel})`,
          stderr: "",
        };
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "tune") {
      const dir = rest[0] && !rest[0].includes("=") ? rest[0] : ".";
      const kvArgs = rest.filter((a) => a.includes("="));
      if (kvArgs.length === 0) {
        return { exitCode: 1, stdout: "", stderr: "Usage: pressmake tune [dir] key=value..." };
      }
      const patch: Record<string, number | boolean> = {};
      for (const kv of kvArgs) {
        const [k, rawVal] = kv.split("=");
        if (!k || rawVal === undefined) continue;
        if (rawVal === "true" || rawVal === "false") {
          patch[k] = rawVal === "true";
        } else {
          const n = Number(rawVal);
          if (!Number.isFinite(n)) throw new Error(`Invalid tuning value for ${k}: ${rawVal}`);
          patch[k] = n;
        }
      }

      const ctx = await openLocalProject(dir);
      try {
        const proj = ctx.ledger.getProject(ctx.project.projectId)!;
        const existingSnap =
          proj.pointers.previewRev !== null
            ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, proj.pointers.previewRev) ??
              undefined)
            : undefined;
        const orch = new TurnOrchestrator({
          project: ctx.project,
          workspaceDir: ctx.workspaceDir,
          ledger: ctx.ledger,
          store: ctx.store,
          engine: ctx.engine,
          session: createPreservingCliSession(existingSnap),
          playtest: ctx.playtest,
        });
        const now = new Date().toISOString();
        const res = await orch.execute({
          commandId: `cli-tune-${randomUUID()}`,
          projectId: ctx.project.projectId,
          expectedRevision: proj.pointers.previewRev ?? 0,
          expectedCasVersion: proj.pointers.casVersion,
          workerEpoch: proj.pointers.workerEpoch,
          kind: "tune_apply",
          tuningPatch: patch,
          createdAt: now,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        if (!res.committed) {
          return { exitCode: 1, stdout: "", stderr: `Tune rejected: ${res.errorMessage}` };
        }
        return {
          exitCode: 0,
          stdout: `Committed v${res.revision!.revision} (${res.revision!.artifactDigestLabel})`,
          stderr: "",
        };
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "rollback") {
      const hasDir = rest.length >= 2 && !/^\d+$/.test(rest[0]!);
      const dir = hasDir ? rest[0]! : ".";
      const targetRev = Number.parseInt(hasDir ? rest[1]! : rest[0]!, 10);
      if (!Number.isInteger(targetRev) || targetRev <= 0) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Usage: pressmake rollback [dir] <targetRevision>",
        };
      }

      const ctx = await openLocalProject(dir);
      try {
        const proj = ctx.ledger.getProject(ctx.project.projectId)!;
        const existingSnap =
          proj.pointers.previewRev !== null
            ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, proj.pointers.previewRev) ??
              undefined)
            : undefined;
        const orch = new TurnOrchestrator({
          project: ctx.project,
          workspaceDir: ctx.workspaceDir,
          ledger: ctx.ledger,
          store: ctx.store,
          engine: ctx.engine,
          session: createPreservingCliSession(existingSnap),
          playtest: ctx.playtest,
        });
        const now = new Date().toISOString();
        const res = await orch.execute({
          commandId: `cli-rb-${randomUUID()}`,
          projectId: ctx.project.projectId,
          expectedRevision: proj.pointers.previewRev ?? 0,
          expectedCasVersion: proj.pointers.casVersion,
          workerEpoch: proj.pointers.workerEpoch,
          kind: "rollback",
          rollbackTargetRevision: targetRev,
          createdAt: now,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        if (!res.committed) {
          return { exitCode: 1, stdout: "", stderr: `Rollback failed: ${res.errorMessage}` };
        }
        return {
          exitCode: 0,
          stdout: `Rolled back preview to v${res.revision!.revision} (${res.revision!.artifactDigestLabel})`,
          stderr: "",
        };
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "publish") {
      const dir = rest[0] && !rest[0].startsWith("--") && !/^\d+$/.test(rest[0]) ? rest[0] : ".";
      const domain = readFlag(rest, "--domain") ?? "pmplay.gg";
      const explicitRevArg = rest.find((a) => /^\d+$/.test(a));
      const ctx = await openLocalProject(dir);
      try {
        const proj = ctx.ledger.getProject(ctx.project.projectId)!;
        const revNum = explicitRevArg ? Number.parseInt(explicitRevArg, 10) : proj.pointers.previewRev;
        if (!revNum) {
          return { exitCode: 1, stdout: "", stderr: "No committed revision available to publish" };
        }
        const rev = ctx.ledger.getRevision(ctx.project.projectId, revNum);
        if (!rev) {
          return { exitCode: 1, stdout: "", stderr: `Revision v${revNum} not found` };
        }

        // P1-5: Validate origin URL & verify sealed artifact BEFORE mutating published_rev!
        const url = buildPlayOriginUrl(domain, rev.artifactDigestLabel);
        await ctx.store.verifySealedArtifact(rev.artifactDigestHex);

        ctx.ledger.publishVerifiedRevision(ctx.project.projectId, revNum);
        return {
          exitCode: 0,
          stdout: `Published verified v${revNum}\n  Origin URL: ${url}\n  Digest:     ${rev.artifactDigestHex}`,
          stderr: "",
        };
      } finally {
        ctx.ledger.close();
      }
    }

    if (cmd === "mcp") {
      const workspaceFlag = readFlag(rest, "--workspace");
      const positionalDir = rest.find((a, idx) => !a.startsWith("--") && rest[idx - 1] !== "--workspace");
      const targetDir = workspaceFlag ?? positionalDir ?? ".";
      const session = await createMcpStudioSession(targetDir);
      await servePressMakeMcpStdio({ session }).done;
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    return { exitCode: 1, stdout: "", stderr: `Unknown command: ${cmd}` };
  } catch (err) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

function readFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function makeIdleSnapshot(): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "mock",
    provider: "cli-local",
    modelId: "deterministic",
    headerJson: JSON.stringify({ type: "session", id: "cli-idle" }),
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}
