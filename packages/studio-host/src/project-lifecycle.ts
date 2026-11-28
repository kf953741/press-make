import { constants as fsConstants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  AssetsManifestSchema,
  DesignConstraintsSchema,
  GameConfigSchema,
  type AssetsManifest,
  type CodingSession,
  type DesignConstraints,
  type EngineAdapter,
  type GameConfig,
  type ProjectMeta,
  type SessionSnapshot,
} from "@pressmake/protocol";
import {
  LocalCasStore,
  LedgerConflictError,
  LocalLedger,
  TurnOrchestrator,
  assertLocalNonNetworkRoot,
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  isMonotonicGodotUpgrade,
  isProcessAlive,
  type PlaytestExecutor,
} from "@pressmake/core";
import {
  Godot4EngineAdapter,
  ensureWebExportPreset,
  upgradeLegacyGodotBridgeIfNeeded,
} from "@pressmake/engine-godot-4";
import { Phaser2DEngineAdapter, type Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import {
  STUDIO_ENGINE_CATALOG,
  defaultSkeletonForEngine,
  inferEngineIdForSkeleton,
  type StudioEngineCatalogItem,
  type StudioEnginesOptions,
} from "./engine-catalog.js";

export {
  STUDIO_ENGINE_CATALOG,
  defaultSkeletonForEngine,
  inferEngineIdForSkeleton,
  type StudioEngineCatalogItem,
  type StudioEnginesOptions,
};

export const META_DIR_NAME = ".pressmake";
export const PROJECT_JSON = "project.json";

export function createStudioEngineAdapter(
  engineId: string,
  opts?: { engineOptions?: Phaser2DEngineOptions; enginesOptions?: StudioEnginesOptions },
): EngineAdapter {
  if (engineId === "three-3d") {
    return new Three3DEngineAdapter(opts?.enginesOptions?.three);
  }
  if (engineId === "godot-4") {
    return new Godot4EngineAdapter(opts?.enginesOptions?.godot);
  }
  if (engineId === "phaser-2d") {
    return new Phaser2DEngineAdapter(opts?.enginesOptions?.phaser ?? opts?.engineOptions);
  }
  throw new Error(`Unsupported Press Make engine "${engineId}"`);
}

const ProjectMetaFileSchema = z
  .object({
    projectId: z.string().min(1),
    name: z.string().min(1),
    engineId: z.string().min(1),
    skeletonId: z.string().min(1),
    servingProfile: z.enum(["standard-static", "cross-origin-isolated"]),
    createdAt: z.string().datetime(),
  })
  .strict();

export function makeInitialEmptySessionSnapshot(): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "mock",
    provider: "pressmake-local",
    modelId: "zero-key-deterministic",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}

/**
 * Zero-key deterministic session used for `v1` bootstrap, tuning, local asset adoption,
 * and rollback without overwriting any existing Pi `SessionSnapshot` branch!
 */
export function createDeterministicStudioSession(initial?: SessionSnapshot): CodingSession {
  let snapshot: SessionSnapshot = initial ?? makeInitialEmptySessionSnapshot();
  return {
    adapterKind: snapshot.adapterKind,
    async run(req) {
      return {
        attemptId: req.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: `Applied local deterministic change: ${req.userPrompt}`,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        provider: snapshot.provider,
        modelId: snapshot.modelId,
        snapshot,
      };
    },
    async cancel() {},
    async awaitSettled() {},
    async exportSnapshot() {
      return snapshot;
    },
    async restore(next) {
      snapshot = next;
    },
  };
}

export interface InitStudioProjectParams {
  targetDir: string;
  name: string;
  engineId?: string;
  skeletonId?: string;
  engineOptions?: Phaser2DEngineOptions;
  enginesOptions?: StudioEnginesOptions;
  playtestSuiteVersion: string;
  driveHelperPath?: string;
}

/**
 * Atomic cross-platform project initializer (macOS + Windows):
 * - Rejects UNC/network shares and symlink/junction ancestors
 * - Claims `.pressmake` exclusively via `mkdir(recursive: false)`
 * - Scaffolds into private `.pressmake/.scaffold-tmp` first, then promotes every dir via
 *   `mkdir(recursive: false)` and every file via `O_CREAT | O_EXCL`, registering each file
 *   BEFORE writing so even a mid-write `ENOSPC`/`EIO` unlinks half-written files without
 *   ever touching concurrent user files or succeeding concurrent `init` projects!
 */
export async function initStudioProject(
  params: InitStudioProjectParams,
): Promise<{ project: ProjectMeta; workspaceDir: string; canonicalWorkspaceDir: string }> {
  const workspaceDir = await assertLocalNonNetworkRootAsync(params.targetDir, {
    ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
  });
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

  const resolvedEngineId = params.engineId ?? inferEngineIdForSkeleton(params.skeletonId);
  const resolvedSkeletonId = params.skeletonId ?? defaultSkeletonForEngine(resolvedEngineId);
  const engine = createStudioEngineAdapter(resolvedEngineId, {
    ...(params.engineOptions ? { engineOptions: params.engineOptions } : {}),
    ...(params.enginesOptions ? { enginesOptions: params.enginesOptions } : {}),
  });
  const createdFiles: string[] = [];
  const createdDirs: string[] = [];
  const scaffoldTmp = path.join(metaDir, ".scaffold-tmp");

  async function promoteScaffoldExclusively(srcDir: string, dstDir: string): Promise<void> {
    const entries = await readdir(srcDir, { withFileTypes: true });
    for (const ent of entries) {
      const srcChild = path.join(srcDir, ent.name);
      const dstChild = path.join(dstDir, ent.name);
      if (ent.isDirectory()) {
        await mkdir(dstChild, { recursive: false });
        createdDirs.push(dstChild);
        await promoteScaffoldExclusively(srcChild, dstChild);
      } else {
        const bytes = await readFile(srcChild);
        const fh = await open(
          dstChild,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
          0o644,
        );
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

    // Initialize SQLite ledger + baseline snapshot UNDER maintenance lease BEFORE publishing `.pressmake/project.json`
    // so no concurrent process can open or run CAS GC on the project prior to baseline registration!
    const canonicalWorkspaceDir = await realpath(workspaceDir);
    assertLocalNonNetworkRoot(canonicalWorkspaceDir);
    const canonicalMetaDir = path.join(canonicalWorkspaceDir, META_DIR_NAME);
    const ledger = new LocalLedger(path.join(canonicalMetaDir, "ledger.sqlite"));
    const store = new LocalCasStore(path.join(canonicalMetaDir, "cas"));
    try {
      await store.init();
      const policy = {
        profile: engine.playtestProfile(project),
        expectedSuiteVersion: params.playtestSuiteVersion,
      };
      ledger.createProject(project, policy);
      const initLease = ledger.acquireMaintenanceLease(project.projectId, `maint-init-${randomUUID()}`);
      try {
        const snap = await store.snapshotSource(workspaceDir);
        ledger.setProjectBaseline(
          project.projectId,
          snap.sourceRev,
          makeInitialEmptySessionSnapshot(),
        );
      } finally {
        ledger.releaseMaintenanceLease(project.projectId, initLease.leaseId);
      }
    } finally {
      ledger.close();
    }

    // Publish `.pressmake/project.json` LAST as the atomic readiness marker!
    const projectJsonPath = path.join(canonicalMetaDir, PROJECT_JSON);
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

    return { project, workspaceDir, canonicalWorkspaceDir };
  } catch (err) {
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

export interface DuplicateStudioProjectParams {
  sourceWorkspaceDir: string;
  targetDir: string;
  newName: string;
  playtestSuiteVersion: string;
  engineOptions?: Phaser2DEngineOptions;
  enginesOptions?: StudioEnginesOptions;
  driveHelperPath?: string;
}

/**
 * M4.2: Cleanly duplicates an existing Press Make project from its latest verified CAS source snapshot
 * (zero `.pressmake/` history bloat, brand-new `projectId`, independent SQLite ledger & CAS).
 */
export async function duplicateStudioProject(
  params: DuplicateStudioProjectParams,
): Promise<{ project: ProjectMeta; workspaceDir: string; canonicalWorkspaceDir: string; sourceRev: string }> {
  const sourceDir = await assertLocalNonNetworkRootAsync(params.sourceWorkspaceDir, {
    ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
  });
  await assertNoSymlinkPath(sourceDir, { leaf: "directory" });
  const canonicalSourceDir = await realpath(sourceDir);
  const srcMetaDir = path.join(canonicalSourceDir, META_DIR_NAME);
  await assertNoSymlinkPath(srcMetaDir, { leaf: "directory" });
  const srcProjFile = path.join(srcMetaDir, PROJECT_JSON);
  await assertNoSymlinkPath(srcProjFile, { leaf: "file" });
  const srcProject = JSON.parse(await readFile(srcProjFile, "utf8")) as ProjectMeta;
  if (!srcProject?.projectId || !srcProject?.engineId) {
    throw new Error(`Invalid source Press Make project metadata in "${srcProjFile}"`);
  }

  const targetDir = await assertLocalNonNetworkRootAsync(params.targetDir, {
    ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
  });
  await assertNoSymlinkPath(targetDir, { leaf: "directory", allowMissing: true });
  const resolveCanonicalPlannedPath = async (p: string): Promise<string> => {
    const abs = path.resolve(p);
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      try {
        const real = await realpath(cur);
        return tail.length ? path.join(real, ...tail.reverse()) : real;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        const parent = path.dirname(cur);
        if (parent === cur) return abs;
        tail.push(path.basename(cur));
        cur = parent;
      }
    }
  };
  const plannedTarget = await resolveCanonicalPlannedPath(targetDir);
  const cmpSrc = process.platform === "win32" ? canonicalSourceDir.toLowerCase() : canonicalSourceDir;
  const cmpDst = process.platform === "win32" ? plannedTarget.toLowerCase() : plannedTarget;
  const relInside = path.relative(cmpSrc, cmpDst);
  const relReverse = path.relative(cmpDst, cmpSrc);
  if (
    relInside === "" ||
    (!relInside.startsWith("..") && !path.isAbsolute(relInside)) ||
    (!relReverse.startsWith("..") && !path.isAbsolute(relReverse))
  ) {
    throw new Error("Duplicate target directory cannot be the same as, inside, or an ancestor of the source project directory");
  }

  const targetMetaDir = path.join(targetDir, META_DIR_NAME);
  let createdTargetDir = false;
  try {
    const st = await lstat(targetDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Duplicate target exists and is not a regular directory: ${params.targetDir}`);
    }
    const entries = (await readdir(targetDir)).filter((e) => e !== ".DS_Store");
    if (entries.length > 0) {
      throw new Error(`Duplicate target directory "${targetDir}" is not empty`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      await mkdir(targetDir, { recursive: true });
      createdTargetDir = true;
    } else {
      throw err;
    }
  }

  await mkdir(targetMetaDir, { recursive: false });

  const createdFiles: string[] = [];
  const createdDirs: string[] = [];
  const cloneTmp = path.join(targetMetaDir, ".clone-tmp");

  async function promoteCloneExclusively(src: string, dst: string): Promise<void> {
    const entries = await readdir(src, { withFileTypes: true });
    for (const ent of entries) {
      const s = path.join(src, ent.name);
      const d = path.join(dst, ent.name);
      const st = await lstat(s);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await mkdir(d, { recursive: false });
        createdDirs.push(d);
        await promoteCloneExclusively(s, d);
      } else if (st.isFile()) {
        await copyFile(s, d, fsConstants.COPYFILE_EXCL);
        createdFiles.push(d);
      }
    }
  }

  try {
    // 1. Read verified sourceRev from source CAS under a short maintenance lease so GC can never race!
    const srcLedger = new LocalLedger(path.join(srcMetaDir, "ledger.sqlite"));
    const srcStore = new LocalCasStore(path.join(srcMetaDir, "cas"));
    let clonedSourceRev: string;
    try {
      await srcStore.init();
      const srcLease = srcLedger.acquireMaintenanceLease(srcProject.projectId, `maint-dup-${randomUUID()}`);
      try {
        const sync = srcLedger.getProjectSyncState(srcProject.projectId);
        if (!sync) throw new Error("Source project sync state missing from ledger");
        let chosenRev: string | null = null;
        if (sync.previewRev !== null) {
          const revRec = srcLedger.getRevision(srcProject.projectId, sync.previewRev);
          chosenRev = revRec?.sourceRev ?? null;
        }
        if (!chosenRev) {
          chosenRev = sync.baselineSourceRev;
        }
        if (!chosenRev) {
          throw new Error("Source project has no sealed CAS source snapshot to duplicate");
        }
        clonedSourceRev = chosenRev;
        await mkdir(cloneTmp, { recursive: false });
        await srcStore.restoreSource(clonedSourceRev, cloneTmp);
      } finally {
        try {
          srcLedger.releaseMaintenanceLease(srcProject.projectId, srcLease.leaseId);
        } catch {
          // ignore
        }
      }
    } finally {
      srcLedger.close();
    }

    // 2. Sync Godot project name if applicable
    if (srcProject.engineId === "godot-4") {
      const godotFile = path.join(cloneTmp, "project.godot");
      try {
        const raw = await readFile(godotFile, "utf8");
        const escaped = params.newName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        const next = /^config\/name=.*$/m.test(raw)
          ? raw.replace(/^config\/name=.*$/m, `config/name="${escaped}"`)
          : raw;
        await writeFile(godotFile, next, "utf8");
      } catch {
        // ignore missing project.godot
      }
    }

    // 3. Promote cloned files exclusively into target workspace
    const preEntries = (await readdir(targetDir)).filter((e) => e !== ".DS_Store" && e !== META_DIR_NAME);
    if (preEntries.length > 0) {
      throw new Error(`Duplicate target directory "${targetDir}" became non-empty`);
    }
    await promoteCloneExclusively(cloneTmp, targetDir);
    await rm(cloneTmp, { recursive: true, force: true });

    const newProject: ProjectMeta = {
      projectId: `pm-${randomUUID().slice(0, 8)}`,
      name: params.newName.trim(),
      engineId: srcProject.engineId,
      skeletonId: srcProject.skeletonId,
      servingProfile: srcProject.servingProfile ?? "standard-static",
      createdAt: new Date().toISOString(),
    };
    const engine = createStudioEngineAdapter(newProject.engineId, {
      ...(params.engineOptions ? { engineOptions: params.engineOptions } : {}),
      ...(params.enginesOptions ? { enginesOptions: params.enginesOptions } : {}),
    });

    const canonicalTargetDir = await realpath(targetDir);
    assertLocalNonNetworkRoot(canonicalTargetDir);
    const canonicalMetaDir = path.join(canonicalTargetDir, META_DIR_NAME);
    const ledger = new LocalLedger(path.join(canonicalMetaDir, "ledger.sqlite"));
    const store = new LocalCasStore(path.join(canonicalMetaDir, "cas"));
    let newSourceRev: string;
    try {
      await store.init();
      const policy = {
        profile: engine.playtestProfile(newProject),
        expectedSuiteVersion: params.playtestSuiteVersion,
      };
      ledger.createProject(newProject, policy);
      const initLease = ledger.acquireMaintenanceLease(newProject.projectId, `maint-dup-init-${randomUUID()}`);
      try {
        const snap = await store.snapshotSource(canonicalTargetDir);
        newSourceRev = snap.sourceRev;
        ledger.setProjectBaseline(
          newProject.projectId,
          snap.sourceRev,
          makeInitialEmptySessionSnapshot(),
        );
      } finally {
        ledger.releaseMaintenanceLease(newProject.projectId, initLease.leaseId);
      }
    } finally {
      ledger.close();
    }

    // Publish `.pressmake/project.json` LAST as the atomic readiness marker
    const projectJsonPath = path.join(canonicalMetaDir, PROJECT_JSON);
    const fh = await open(
      projectJsonPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o644,
    );
    try {
      await fh.writeFile(`${JSON.stringify(newProject, null, 2)}\n`, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }

    return {
      project: newProject,
      workspaceDir: targetDir,
      canonicalWorkspaceDir: canonicalTargetDir,
      sourceRev: newSourceRev,
    };
  } catch (err) {
    for (let i = createdFiles.length - 1; i >= 0; i--) {
      await unlink(createdFiles[i]!).catch(() => {});
    }
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      await rmdir(createdDirs[i]!).catch(() => {});
    }
    await rm(targetMetaDir, { recursive: true, force: true }).catch(() => {});
    if (createdTargetDir) {
      await rmdir(targetDir).catch(() => {});
    }
    throw err;
  }
}

export interface OpenedStudioProject {
  workspaceDir: string;
  canonicalWorkspaceDir: string;
  metaDir: string;
  project: ProjectMeta;
  ledger: LocalLedger;
  store: LocalCasStore;
  engine: EngineAdapter;
  busyByOtherProcess: boolean;
  needsRepair: boolean;
  repairReason?: string;
}

/**
 * Opens an existing Press Make project (including existing Stage 1 CLI projects!),
 * preserving its DB-bound PlaytestPolicy, running dead-writer crash recovery, detecting
 * live external writers (e.g. concurrent CLI), and verifying committed CAS objects on disk.
 */
export async function openStudioProject(params: {
  projectDir: string;
  playtest: PlaytestExecutor;
  engineOptions?: Phaser2DEngineOptions;
  enginesOptions?: StudioEnginesOptions;
  driveHelperPath?: string;
}): Promise<OpenedStudioProject> {
  const workspaceDir = await assertLocalNonNetworkRootAsync(params.projectDir, {
    ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
  });
  await assertNoSymlinkPath(workspaceDir, { leaf: "directory" });

  const canonicalWorkspaceDir = await realpath(workspaceDir);
  assertLocalNonNetworkRoot(canonicalWorkspaceDir);
  const metaDir = path.join(canonicalWorkspaceDir, META_DIR_NAME);
  const projectJson = path.join(metaDir, PROJECT_JSON);
  await assertNoSymlinkPath(projectJson, { leaf: "file" });
  const raw = await readFile(projectJson, "utf8");
  const project: ProjectMeta = ProjectMetaFileSchema.parse(JSON.parse(raw));

  const ledger = new LocalLedger(path.join(metaDir, "ledger.sqlite"));
  try {
    const store = new LocalCasStore(path.join(metaDir, "cas"));
    await store.init();

    const engine = createStudioEngineAdapter(project.engineId, {
      ...(params.engineOptions ? { engineOptions: params.engineOptions } : {}),
      ...(params.enginesOptions ? { enginesOptions: params.enginesOptions } : {}),
    });

    let busyByOtherProcess = false;
    const syncBefore = ledger.getProjectSyncState(project.projectId);
    if (syncBefore) {
      if (
        syncBefore.activeAttemptId !== null &&
        syncBefore.activeOwnerPid !== null &&
        syncBefore.activeOwnerPid !== process.pid &&
        isProcessAlive(syncBefore.activeOwnerPid)
      ) {
        busyByOtherProcess = true;
      } else if (
        syncBefore.activeAttemptId !== null ||
        syncBefore.pendingSyncSourceRev !== null ||
        syncBefore.syncedCasVersion < syncBefore.casVersion
      ) {
        const existingSnap =
          syncBefore.previewRev !== null
            ? (ledger.getSessionSnapshot(project.projectId, syncBefore.previewRev) ?? undefined)
            : undefined;
        const recoveryOrch = new TurnOrchestrator({
          project,
          workspaceDir: canonicalWorkspaceDir,
          ledger,
          store,
          engine,
          session: createDeterministicStudioSession(existingSnap),
          playtest: params.playtest,
          deferPolicyRegistration: true,
        });
        await recoveryOrch.recoverAfterProcessRestart();
      }
    }

    let effectiveProject: ProjectMeta = project;
    let needsRepair = false;
    let repairReason: string | undefined;
    const acquireMaintenance = () => {
      if (busyByOtherProcess) return null;
      try {
        return ledger.acquireMaintenanceLease(project.projectId);
      } catch (err) {
        if (!(err instanceof LedgerConflictError)) throw err;
        busyByOtherProcess = true;
        return null;
      }
    };
    const projRow = ledger.getProject(project.projectId);
    if (!projRow) {
      needsRepair = true;
      repairReason = `Project record "${project.projectId}" missing from ledger.sqlite`;
    } else {
      if (projRow.name && projRow.name !== project.name) {
        effectiveProject = { ...project, name: projRow.name };
      }
      const strictPolicy = project.engineId === "godot-4" ? {
        profile: engine.playtestProfile(effectiveProject),
        expectedSuiteVersion: params.playtest.suiteVersion,
      } : null;
      const existingPolicy = strictPolicy && ledger.getProjectPolicy(project.projectId);
      if (
        effectiveProject.name !== project.name ||
        (existingPolicy && strictPolicy && isMonotonicGodotUpgrade(existingPolicy, strictPolicy))
      ) {
        const lease = acquireMaintenance();
        if (lease) {
          try {
            const current = ledger.getProject(project.projectId)!;
            effectiveProject = { ...project, name: current.name };
            if (effectiveProject.name !== project.name) {
              const tmpMeta = `${projectJson}.sync-${randomUUID()}`;
              await writeFile(tmpMeta, `${JSON.stringify(effectiveProject, null, 2)}\n`, "utf8")
                .then(() => rename(tmpMeta, projectJson))
                .catch(() => rm(tmpMeta, { force: true }).catch(() => {}));
            }
            const latestPolicy = strictPolicy && ledger.getProjectPolicy(project.projectId);
            if (latestPolicy && strictPolicy && isMonotonicGodotUpgrade(latestPolicy, strictPolicy)) {
              // A committed project's source is prepared only on the next isolated candidate.
              let baselineSourceRev: string | undefined;
              if (current.pointers.previewRev === null) {
                await upgradeLegacyGodotBridgeIfNeeded(
                  canonicalWorkspaceDir,
                  params.enginesOptions?.godot?.templatesDir,
                );
                await ensureWebExportPreset(canonicalWorkspaceDir);
                ({ sourceRev: baselineSourceRev } = await store.snapshotSource(canonicalWorkspaceDir));
              }
              ledger.upgradeLegacyGodotPolicy({
                projectId: project.projectId,
                policy: strictPolicy,
                lease,
                ...(baselineSourceRev ? { baselineSourceRev } : {}),
              });
            }
          } finally {
            ledger.releaseMaintenanceLease(project.projectId, lease.leaseId);
          }
        }
      }

      const previewRev = ledger.getProject(project.projectId)!.pointers.previewRev;
      if (previewRev !== null) {
        const rev = ledger.getRevision(effectiveProject.projectId, previewRev);
        if (!rev) {
          needsRepair = true;
          repairReason = `Committed preview revision v${previewRev} missing from ledger`;
        } else {
          try {
            await store.verifySealedSource(rev.sourceRev);
            if (await store.hasCachedArtifact(rev.artifactDigestHex)) {
              try {
                await store.verifySealedArtifact(rev.artifactDigestHex);
              } catch {
                const lease = acquireMaintenance();
                if (lease) {
                  try {
                    // A competing repair or GC may have finished before the lease was acquired.
                    if (await store.hasCachedArtifact(rev.artifactDigestHex)) {
                      try {
                        await store.verifySealedArtifact(rev.artifactDigestHex);
                      } catch {
                        await store.repairSealedArtifactFromBlobs(rev.artifactDigestHex);
                      }
                    }
                  } finally {
                    ledger.releaseMaintenanceLease(project.projectId, lease.leaseId);
                  }
                }
              }
            }
          } catch (err) {
            needsRepair = true;
            repairReason = `Committed revision v${rev.revision} CAS object missing or corrupted: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      }
    }

    return {
      workspaceDir: canonicalWorkspaceDir,
      canonicalWorkspaceDir,
      metaDir,
      project: effectiveProject,
      ledger,
      store,
      engine,
      busyByOtherProcess,
      needsRepair,
      ...(repairReason ? { repairReason } : {}),
    };
  } catch (err) {
    try {
      ledger.close();
    } catch {
      // ignore close error on failure path
    }
    throw err;
  }
}

export async function readWorkspaceMetadataFiles(workspaceDir: string): Promise<{
  config: GameConfig | null;
  constraints: DesignConstraints | null;
  assetsManifest: AssetsManifest | null;
}> {
  const tryParse = async <T>(rel: string, parse: (v: unknown) => T): Promise<T | null> => {
    try {
      const file = path.join(workspaceDir, rel);
      await assertNoSymlinkPath(file, { leaf: "file" });
      const raw = await readFile(file, "utf8");
      return parse(JSON.parse(raw));
    } catch {
      return null;
    }
  };
  const [config, constraints, assetsManifest] = await Promise.all([
    tryParse("src/config.json", (v) => GameConfigSchema.parse(v)),
    tryParse("design-constraints.json", (v) => DesignConstraintsSchema.parse(v)),
    tryParse("src/assets.manifest.json", (v) => AssetsManifestSchema.parse(v)),
  ]);
  return { config, constraints, assetsManifest };
}
