import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rm, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  buildPlayOriginUrl,
  findThreeRuntimeArchetype,
  QualityTierSchema,
  routePromptToArchetype,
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
  ByoZipDeployAdapter,
  CloudflarePagesDeployAdapter,
  DEPLOY_PROVIDER_IDS,
  GitHubPagesDeployAdapter,
  S3R2DeployAdapter,
  STUDIO_TEMPLATE_CATALOG,
  assertStrictHttpsUrl,
  criticalPublishAssetPaths,
  createStudioEngineAdapter,
  findStudioTemplate,
  inferEngineIdForSkeleton,
  redactSecrets,
  type DeployProviderId,
  type DeployReceipt,
  type DeployTargetInput,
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
  archetypeId?: string;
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
      ...(params.archetypeId ? { archetypeId: params.archetypeId } : {}),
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

export interface RunCliCommandOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export async function runCliCommand(
  argv: readonly string[],
  opts?: RunCliCommandOptions,
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  const env = opts?.env ?? process.env;
  const activeSecrets = [
    env.CLOUDFLARE_API_TOKEN,
    env.AWS_SECRET_ACCESS_KEY,
    env.AWS_SESSION_TOKEN,
    env.GITHUB_TOKEN,
  ];
  const [cmd, ...rest] = argv;
  let playtestJson = false;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    return {
      exitCode: 0,
      stdout: [
        "Press Make CLI (Stage 1 — Local-First Zero-Cloud-Compute Game Studio)",
        "",
        "Commands:",
        `  pressmake init <dir> [--name <title>] [--skeleton ${[...STUDIO_TEMPLATE_CATALOG.map((template) => template.skeletonId), "blank"].join("|")}]`,
        "  pressmake init <dir> [--name <title>] [--prompt <idea>] [--skeleton ...]",
        "  pressmake status [dir]",
        "  pressmake build [dir]",
        "  pressmake playtest [dir] [--seed 42] [--json] [--require-quality deliverable|playable_needs_polish]",
        "  pressmake commit [dir] [--message <summary>]",
        "  pressmake tune [dir] <key=value>...",
        "  pressmake rollback [dir] <targetRevision>",
        "  pressmake publish [dir] [revision] [--domain pmplay.gg | --local | --target cloudflare-pages|s3-r2|github-pages|byo-zip ...]",
        "    --target byo-zip --out <zipPath> [--include-launchers] [--custom-domain <url>]",
        "    --target cloudflare-pages --account-id <id> --project-name <name> [--branch <bname>] [--custom-domain <url>] [--no-verify-live]",
        "    --target s3-r2 --bucket <name> --endpoint <httpsUrl> [--region auto] [--prefix <path>] --custom-domain <httpsUrl> [--no-verify-live]",
        "    --target github-pages --repo <owner/repo> [--branch gh-pages] [--custom-domain <host>] [--no-verify-live]",
        "  pressmake mcp [--workspace <dir>]",
      ].join("\n"),
      stderr: "",
    };
  }

  try {
    if (cmd === "init") {
      const { dir: targetDir, values } = parseProjectArgs(rest, ["--skeleton", "--prompt", "--name"]);
      const explicitSkeleton = values.get("--skeleton");
      const promptArg = values.get("--prompt");
      const route = !explicitSkeleton && promptArg ? routePromptToArchetype(promptArg, { preferThreeRuntime: true }) : null;
      const skeletonId = explicitSkeleton ?? route?.skeletonId;
      const templateMeta = findStudioTemplate(skeletonId);
      const name = values.get("--name") ?? templateMeta?.name ?? "Sunlit Cove";
      const { project, workspaceDir } = await initLocalProject({
        targetDir,
        name,
        ...(skeletonId !== undefined ? { skeletonId } : {}),
        ...(route && findThreeRuntimeArchetype(route.archetypeId) ? { archetypeId: route.archetypeId } : {}),
      });
      return {
        exitCode: 0,
        stdout: [
          `Initialized Press Make project "${project.name}" (${project.projectId}) at ${workspaceDir}`,
          `Engine: ${project.engineId} | Skeleton: ${project.skeletonId}`,
          ...(route ? [`Routed archetype: ${route.archetypeId} (confidence=${route.confidence})`] : []),
        ].join("\n"),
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
      const { dir, values, asJson } = parseProjectArgs(rest, ["--seed", "--require-quality"], true);
      const qualityFlag = values.get("--require-quality");
      const requireQuality = qualityFlag === undefined ? undefined : QualityTierSchema.safeParse(qualityFlag);
      if (requireQuality && !requireQuality.success) {
        throw new Error(`Unknown --require-quality tier "${qualityFlag}". Expected ${QualityTierSchema.options.join(", ")}.`);
      }
      playtestJson = asJson;
      const minimumTier = requireQuality?.data;
      const rawSeed = values.get("--seed");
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
        const needs3DQuality = minimumTier !== undefined &&
          (policy.profile.engineId === "three-3d" || policy.profile.skeletonId === "puzzle-room-3d" ||
            (policy.profile.engineId === "godot-4" && policy.profile.defaultSceneId === "puzzle-room-main"));
        const profile = needs3DQuality ? { ...policy.profile, requireHardware3D: true } : policy.profile;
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
        const qa = evidence.qualityAssessment;
        const qualityOk = minimumTier === undefined ||
          (qa !== undefined && QualityTierSchema.options.indexOf(qa.tier) <= QualityTierSchema.options.indexOf(minimumTier));
        const ok = evidence.promotable && qualityOk;
        if (asJson) {
          return {
            exitCode: ok ? 0 : 1,
            stdout: JSON.stringify(
              {
                ok,
                promotable: evidence.promotable,
                verificationLevel: evidence.verificationLevel,
                artifactLabel: sealed.artifactDigestLabel,
                assertionsPassed: passed,
                assertionsTotal: evidence.assertions.length,
                qualityAssessment: qa ?? null,
                evidenceDir: evDir,
              },
              null,
              2,
            ),
            stderr: "",
          };
        }
        return {
          exitCode: ok ? 0 : 1,
          stdout: [
            `Playtest ${ok ? "PASSED" : "FAILED"} (${evidence.verificationLevel}) in ${evidence.durationMs}ms`,
            `  artifactLabel: ${sealed.artifactDigestLabel}`,
            `  assertions:    ${passed}/${evidence.assertions.length}`,
            ...(qa ? [`  quality:       ${qa.tier} (${qa.score0to10}/10, backend=${qa.renderBackend})`] : []),
            `  frames:        ${evidence.contactSheetPaths.length} PNG(s) in ${evDir}/frames`,
            ...evidence.assertions
              .filter((a) => !a.passed)
              .map((a) => `  FAIL [${a.viewportId}:${a.id}] ${a.message ?? a.name}`),
            ...(!qualityOk
              ? [`  FAIL [quality-gate] required=${minimumTier}, actual=${qa?.tier ?? "missing"}`]
              : []),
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
      const parsed = parsePublishArgs(rest);
      if (parsed.local && parsed.target) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Cannot combine --local with --target",
        };
      }
      const ctx = await openLocalProject(parsed.dir);
      try {
        const proj = ctx.ledger.getProject(ctx.project.projectId)!;
        const revNum = parsed.revision ?? proj.pointers.previewRev;
        if (!revNum) {
          return { exitCode: 1, stdout: "", stderr: "No committed revision available to publish" };
        }
        const rev = ctx.ledger.getRevision(ctx.project.projectId, revNum);
        if (!rev) {
          return { exitCode: 1, stdout: "", stderr: `Revision v${revNum} not found` };
        }

        if (!parsed.target) {
          const domain = parsed.domain ?? "pmplay.gg";
          const url = buildPlayOriginUrl(domain, rev.artifactDigestLabel);
          await ctx.store.verifySealedArtifact(rev.artifactDigestHex);

          return {
            exitCode: 0,
            stdout: [
              `Prepared v${revNum}${parsed.local ? " (local)" : ""}. Live verification pending.`,
              `  Origin URL: ${url}`,
              `  Digest:     ${rev.artifactDigestHex}`,
            ].join("\n"),
            stderr: "",
          };
        }

        if (!DEPLOY_PROVIDER_IDS.includes(parsed.target as DeployProviderId)) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `Unsupported publish --target "${parsed.target}". Expected one of: ${DEPLOY_PROVIDER_IDS.join(", ")}`,
          };
        }
        const target = parsed.target as DeployProviderId;
        const verified = await ctx.store.verifySealedArtifact(rev.artifactDigestHex);
        const entry = verified.manifest.entry;
        const deployInput: DeployTargetInput = {
          artifactDir: verified.filesDir,
          artifactDigestHex: rev.artifactDigestHex,
          sourceDigestHex: rev.sourceRev,
          projectTitle: proj.name,
          entry,
          criticalPaths: criticalPublishAssetPaths(verified.manifest.files.map((file) => file.path)),
          verifyLive: !parsed.noVerifyLive,
          ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        };

        let receipt: DeployReceipt;
        if (target === "byo-zip") {
          const outZipPath = parsed.out?.trim();
          if (!outZipPath) {
            throw new Error("--out <zipPath> is required for --target byo-zip");
          }
          const plannedLiveUrl = parsed.customDomain
            ? normalizeCustomHttpsUrl(parsed.customDomain, "BYO ZIP custom domain")
            : undefined;
          receipt = await new ByoZipDeployAdapter().deploy(deployInput, {
            outZipPath,
            ...(parsed.includeLaunchers ? { includeDoubleClickLaunchers: true } : {}),
            ...(plannedLiveUrl ? { plannedLiveUrl } : {}),
          });
        } else if (target === "cloudflare-pages") {
          const apiToken = env.CLOUDFLARE_API_TOKEN?.trim();
          if (!apiToken) {
            throw new Error("CLOUDFLARE_API_TOKEN environment variable is required for --target cloudflare-pages");
          }
          const accountId = (parsed.accountId ?? env.CLOUDFLARE_ACCOUNT_ID)?.trim();
          const projectName = parsed.projectName?.trim();
          if (!accountId) {
            throw new Error("--account-id (or CLOUDFLARE_ACCOUNT_ID) is required for --target cloudflare-pages");
          }
          if (!projectName) {
            throw new Error("--project-name is required for --target cloudflare-pages");
          }
          const customLiveUrl = parsed.customDomain
            ? normalizeCustomHttpsUrl(parsed.customDomain, "Cloudflare custom domain")
            : undefined;
          receipt = await new CloudflarePagesDeployAdapter().deploy(deployInput, {
            accountId,
            projectName,
            apiToken,
            ...(parsed.branch ? { branch: parsed.branch } : {}),
            ...(customLiveUrl ? { customLiveUrl } : {}),
          });
        } else if (target === "s3-r2") {
          const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
          const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
          const sessionToken = env.AWS_SESSION_TOKEN?.trim();
          if (!accessKeyId || !secretAccessKey) {
            throw new Error("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY environment variables are required for --target s3-r2");
          }
          const bucket = parsed.bucket?.trim();
          const endpoint = (parsed.endpoint ?? env.AWS_ENDPOINT_URL)?.trim();
          const region = (parsed.region ?? env.AWS_REGION ?? "auto").trim();
          const rawPublicUrl = (parsed.publicBaseUrl ?? parsed.customDomain)?.trim();
          if (!bucket) {
            throw new Error("--bucket is required for --target s3-r2");
          }
          if (!endpoint) {
            throw new Error("--endpoint is required for --target s3-r2");
          }
          if (!rawPublicUrl) {
            throw new Error("--custom-domain (or --public-base-url) is required for --target s3-r2");
          }
          const publicBaseUrl = normalizeCustomHttpsUrl(rawPublicUrl, "S3/R2 public base URL");
          receipt = await new S3R2DeployAdapter().deploy(deployInput, {
            endpoint,
            bucket,
            region,
            accessKeyId,
            secretAccessKey,
            ...(sessionToken ? { sessionToken } : {}),
            ...(parsed.prefix ? { keyPrefix: parsed.prefix } : {}),
            publicBaseUrl,
          });
        } else {
          const token = env.GITHUB_TOKEN?.trim();
          if (!token) {
            throw new Error("GITHUB_TOKEN environment variable is required for --target github-pages");
          }
          const { owner, repo } = parseGitHubOwnerRepo(parsed.owner, parsed.repo);
          const cname = parsed.customDomain ? normalizeGitHubCname(parsed.customDomain) : undefined;
          receipt = await new GitHubPagesDeployAdapter().deploy(deployInput, {
            owner,
            repo,
            token,
            ...(parsed.branch ? { branch: parsed.branch } : {}),
            ...(cname ? { cname } : {}),
          });
        }

        if (receipt.verifiedLive === true) {
          ctx.ledger.publishVerifiedRevision(ctx.project.projectId, revNum);
        }

        const lines = [
          receipt.verifiedLive === true
            ? `Published verified v${revNum} via ${receipt.provider}`
            : target === "byo-zip"
              ? `Exported v${revNum} as an offline deployment ZIP`
              : `Uploaded v${revNum} via ${receipt.provider} (live verification pending)`,
          ...(receipt.liveUrl ? [`  Live URL:     ${receipt.liveUrl}`] : []),
          ...(receipt.localOutputPath ? [`  Output ZIP:   ${receipt.localOutputPath}`] : []),
          `  Deployment:   ${receipt.deploymentId}`,
          `  Files:        ${receipt.uploadedFileCount} uploaded, ${receipt.skippedFileCount} skipped (${receipt.totalBytes} bytes)`,
          `  Verified:     ${receipt.verifiedLive ? "yes" : "no"}`,
          `  Digest:       ${rev.artifactDigestHex}`,
          ...receipt.warnings.map((w) => `  Warning:      ${w}`),
        ];
        return {
          exitCode: 0,
          stdout: lines.join("\n"),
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
    const message = redactSecrets(err instanceof Error ? err.message : String(err), activeSecrets);
    return {
      exitCode: 1,
      stdout: playtestJson ? JSON.stringify({ ok: false, error: message }) : "",
      stderr: message,
    };
  }
}

function parseProjectArgs(args: readonly string[], valueFlags: readonly string[], allowJson = false) {
  const hasDir = args[0] !== undefined && !args[0].startsWith("-");
  const dir = hasDir ? args[0]! : ".";
  const values = new Map<string, string>();
  let asJson = false;
  for (let i = hasDir ? 1 : 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (flag === "--json" && allowJson) {
      const next = args[i + 1];
      if (eq !== -1 || (next !== undefined && !next.startsWith("-"))) {
        throw new Error("--json does not take a value");
      }
      asJson = true;
      continue;
    }
    if (!valueFlags.includes(flag)) throw new Error(`Unexpected argument: ${arg}`);
    if (values.has(flag)) throw new Error(`Duplicate option: ${flag}`);
    const rawValue = eq === -1 ? args[++i] : arg.slice(eq + 1);
    const value = rawValue?.trim();
    if (!value || (value.startsWith("-") && !(flag === "--seed" && /^-\d+$/.test(value)))) {
      throw new Error(`${flag} requires a non-empty value`);
    }
    values.set(flag, value);
  }
  return { dir, values, asJson };
}

function readFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

interface ParsedPublishArgs {
  dir: string;
  revision?: number;
  domain?: string;
  local: boolean;
  target?: string;
  out?: string;
  accountId?: string;
  projectName?: string;
  bucket?: string;
  region?: string;
  endpoint?: string;
  prefix?: string;
  publicBaseUrl?: string;
  owner?: string;
  repo?: string;
  branch?: string;
  customDomain?: string;
  noVerifyLive: boolean;
  includeLaunchers: boolean;
}

const PUBLISH_VALUE_FLAGS = new Set([
  "--domain",
  "--target",
  "--out",
  "--account-id",
  "--project-name",
  "--bucket",
  "--region",
  "--endpoint",
  "--prefix",
  "--public-base-url",
  "--owner",
  "--repo",
  "--branch",
  "--custom-domain",
]);

function parsePublishArgs(args: readonly string[]): ParsedPublishArgs {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  let local = false;
  let noVerifyLive = false;
  let includeLaunchers = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--local") {
      local = true;
      continue;
    }
    if (token === "--no-verify-live") {
      noVerifyLive = true;
      continue;
    }
    if (token === "--include-launchers") {
      includeLaunchers = true;
      continue;
    }
    const eqIdx = token.indexOf("=");
    if (eqIdx > 0 && PUBLISH_VALUE_FLAGS.has(token.slice(0, eqIdx))) {
      const flag = token.slice(0, eqIdx);
      const val = token.slice(eqIdx + 1);
      if (!val.trim()) throw new Error(`${flag} requires a non-empty value`);
      values.set(flag, val);
      continue;
    }
    if (PUBLISH_VALUE_FLAGS.has(token)) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${token} requires a value`);
      }
      values.set(token, next);
      i += 1;
      continue;
    }
    if (token.startsWith("--")) {
      throw new Error(`Unknown publish flag: ${token}`);
    }
    positionals.push(token);
  }

  let dir = ".";
  let revision: number | undefined;
  if (positionals.length === 1) {
    if (/^\d+$/.test(positionals[0]!)) {
      revision = Number.parseInt(positionals[0]!, 10);
    } else {
      dir = positionals[0]!;
    }
  } else if (positionals.length >= 2) {
    dir = positionals[0]!;
    if (!/^\d+$/.test(positionals[1]!)) {
      throw new Error(`Invalid revision number: ${positionals[1]}`);
    }
    revision = Number.parseInt(positionals[1]!, 10);
  }

  return {
    dir,
    ...(revision !== undefined ? { revision } : {}),
    ...(values.has("--domain") ? { domain: values.get("--domain")! } : {}),
    local,
    ...(values.has("--target") ? { target: values.get("--target")!.trim() } : {}),
    ...(values.has("--out") ? { out: values.get("--out")! } : {}),
    ...(values.has("--account-id") ? { accountId: values.get("--account-id")! } : {}),
    ...(values.has("--project-name") ? { projectName: values.get("--project-name")! } : {}),
    ...(values.has("--bucket") ? { bucket: values.get("--bucket")! } : {}),
    ...(values.has("--region") ? { region: values.get("--region")! } : {}),
    ...(values.has("--endpoint") ? { endpoint: values.get("--endpoint")! } : {}),
    ...(values.has("--prefix") ? { prefix: values.get("--prefix")! } : {}),
    ...(values.has("--public-base-url") ? { publicBaseUrl: values.get("--public-base-url")! } : {}),
    ...(values.has("--owner") ? { owner: values.get("--owner")! } : {}),
    ...(values.has("--repo") ? { repo: values.get("--repo")! } : {}),
    ...(values.has("--branch") ? { branch: values.get("--branch")! } : {}),
    ...(values.has("--custom-domain") ? { customDomain: values.get("--custom-domain")! } : {}),
    noVerifyLive,
    includeLaunchers,
  };
}

function normalizeCustomHttpsUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  return assertStrictHttpsUrl(candidate, label).toString();
}

function normalizeGitHubCname(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("://")) {
    const parsed = assertStrictHttpsUrl(trimmed, "GitHub Pages custom domain");
    if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.port) {
      throw new Error("GitHub Pages --custom-domain must be a bare hostname without path, port, or query");
    }
    return parsed.hostname;
  }
  return trimmed;
}

function parseGitHubOwnerRepo(
  ownerFlag: string | undefined,
  repoFlag: string | undefined,
): { owner: string; repo: string } {
  const rawRepo = repoFlag?.trim() ?? "";
  if (!rawRepo) {
    throw new Error("--repo <owner/repo> is required for --target github-pages");
  }
  if (rawRepo.includes("/")) {
    const parts = rawRepo.split("/").filter(Boolean);
    if (parts.length !== 2) {
      throw new Error("--repo must be formatted as <owner>/<repo>");
    }
    if (ownerFlag?.trim() && ownerFlag.trim() !== parts[0]) {
      throw new Error(`Conflicting --owner (${ownerFlag.trim()}) and --repo (${rawRepo})`);
    }
    return { owner: parts[0]!, repo: parts[1]! };
  }
  const owner = ownerFlag?.trim();
  if (!owner) {
    throw new Error("--repo must be formatted as <owner>/<repo> (or pass --owner <owner> --repo <repo>)");
  }
  return { owner, repo: rawRepo };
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
