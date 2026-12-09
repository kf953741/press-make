import { lstatSync, renameSync } from "node:fs";
import { lstat, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  ChatHistoryItem,
  CodingSession,
  PlaytestEvidence,
  ProjectMeta,
  RevisionRecord,
} from "@pressmake/protocol";
import {
  LedgerConflictError,
  LocalLedger,
  LocalCasStore,
  WorkspaceEditConflictError,
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  createRestrictedWorkspaceOps,
  discoverPluginManifests,
  extractChatHistoryFromSnapshot,
  extractEvidenceRetentionTopDir,
  pruneOrphanedExternalStaging,
  readRegularFileBounded,
  resolveWorkspacePath,
  withExclusiveWorkspaceLock,
  type CasPruneResult,
  type CasStorageUsage,
  type DiscoverPluginManifestsResult,
  type TurnExecutionResult,
  type VerifiedSourceSnapshot,
} from "@pressmake/core";
import { decodeUtf8, listTrackedSourceFiles, sha256Hex } from "@pressmake/protocol/node";
import {
  META_DIR_NAME,
  PROJECT_JSON,
  createDeterministicStudioSession,
  makeInitialEmptySessionSnapshot,
  readWorkspaceMetadataFiles,
} from "../project-lifecycle.js";
import {
  CompactChatSessionRequestSchema,
  GetChatHistoryRequestSchema,
  GetProjectStorageStatsRequestSchema,
  GetRevisionEvidenceRequestSchema,
  GetRevisionSummaryRequestSchema,
  ListInstalledPluginsRequestSchema,
  ListWorkspaceFilesRequestSchema,
  MAX_MANUAL_EDIT_BYTES,
  PruneProjectCacheRequestSchema,
  ReadWorkspaceFileRequestSchema,
  RenameInactiveProjectRequestSchema,
  RenameProjectRequestSchema,
  ResetChatSessionRequestSchema,
  ResolveExternalWorkspaceChangesRequestSchema,
  SubmitManualFileEditRequestSchema,
  type CompactChatSessionRequest,
  type CompactChatSessionResult,
  type GetChatHistoryRequest,
  type GetProjectStorageStatsRequest,
  type GetRevisionEvidenceRequest,
  type GetRevisionSummaryRequest,
  type ListInstalledPluginsRequest,
  type ListWorkspaceFilesRequest,
  type PruneProjectCacheRequest,
  type ReadWorkspaceFileRequest,
  type RenameInactiveProjectRequest,
  type RenameInactiveProjectResult,
  type RenameProjectRequest,
  type ResetChatSessionRequest,
  type ResolveExternalWorkspaceChangesRequest,
  type ResolveExternalWorkspaceChangesResult,
  type SubmitManualFileEditRequest,
} from "../rpc.js";
import { diffSourceSnapshots } from "../revision-diff.js";
import { isPureGodotEditorSideEffect } from "../godot-editor-noise.js";
import { classifyWorkspaceFileKind } from "./asset-ops.js";
import {
  compactExternalCliSnapshot,
  compactMockSessionSnapshot,
  compactPiSessionSnapshot,
} from "./turn-helpers.js";
import {
  EDITABLE_TEXT_EXTS,
  type OpenProjectSession,
  type PendingProjectWrite,
  type RevisionDiffSummary,
  type StudioHostOpsContext,
  type StudioProjectSnapshot,
  type WorkspaceFileContent,
  type WorkspaceFileEntry,
} from "./types.js";

export function deriveProjectPreviewPort(projectId: string): number {
  const digest = sha256Hex(`pressmake-preview-port:${projectId}`);
  const num = Number.parseInt(digest.slice(0, 8), 16);
  return 41000 + (num % 18000);
}

export {
  detectLanIpv4Addresses,
  detectLanIpv4AddressesAsync,
  lanIpv4Priority,
} from "../share/lan-network.js";

function codedRenameError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function projectMetaFingerprint(project: ProjectMeta): string {
  return JSON.stringify({
    projectId: project.projectId,
    engineId: project.engineId,
    skeletonId: project.skeletonId,
    archetypeId: project.archetypeId ?? null,
    lookPreset: project.lookPreset ?? null,
    worldTheme: project.worldTheme ?? null,
    sceneAuditPolicy: project.sceneAuditPolicy ?? null,
    servingProfile: project.servingProfile,
    preparedOriginal: project.preparedOriginal === true,
  });
}

async function readRenameMarker(projectJsonPath: string, projectId: string) {
  await assertNoSymlinkPath(projectJsonPath, { leaf: "file" });
  const markerStat = await lstat(projectJsonPath, { bigint: true });
  const raw = await readRegularFileBounded(projectJsonPath, 256 * 1024);
  const marker = JSON.parse(raw.toString("utf8")) as Record<string, unknown> | null;
  if (!marker || marker.projectId !== projectId) {
    throw new Error(`Project marker identity mismatch for "${projectId}"`);
  }
  const assertUnchanged = () => {
    assertNoSymlinkPathSync(projectJsonPath, { leaf: "file" });
    const latest = lstatSync(projectJsonPath, { bigint: true });
    if (latest.dev !== markerStat.dev || latest.ino !== markerStat.ino || latest.ctimeNs !== markerStat.ctimeNs) {
      throw new LedgerConflictError("Project marker changed during rename; please retry");
    }
  };
  assertUnchanged();
  return { marker, assertUnchanged };
}

function isTrustedSameHostActiveAgentTurn(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
): { attemptId: string } | null {
  if (host.getActiveProject() !== ctx || host.closingProjects.has(ctx)) return null;
  const activeTurn = host.getActiveTurnCtx();
  if (!activeTurn) return null;
  if (activeTurn.state.kind !== "create" && activeTurn.state.kind !== "edit") return null;
  if (
    activeTurn.state.sqlCommitted ||
    activeTurn.state.phase === "committing" ||
    activeTurn.state.phase === "syncing" ||
    activeTurn.abortController.signal.aborted
  ) {
    return null;
  }
  const attemptId = activeTurn.state.attemptId;
  if (!attemptId || attemptId === "pending" || attemptId.startsWith("maint-")) return null;
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  if (
    !sync ||
    sync.projectId !== ctx.project.projectId ||
    sync.activeAttemptId !== attemptId ||
    sync.activeOwnerPid !== process.pid ||
    sync.pendingSyncSourceRev !== null ||
    sync.syncedCasVersion !== sync.casVersion
  ) {
    return null;
  }
  return { attemptId };
}

function isTransientSameHostPolicyBind(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
): boolean {
  if (host.getActiveProject() !== ctx || host.closingProjects.has(ctx) || host.getPruningCache()) {
    return false;
  }
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  if (!sync || sync.activeOwnerPid !== process.pid || !sync.activeAttemptId?.startsWith("maint-")) {
    return false;
  }
  return [...host.pendingWrites].some((write) => write.ctx === ctx && write.writesProject === true);
}

type ActiveRenameGuard =
  | { mode: "maintenance_lease"; leaseId: string }
  | { mode: "active_agent_turn"; attemptId: string };

async function acquireActiveRenameGuard(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
): Promise<ActiveRenameGuard> {
  const tryOnce = (): ActiveRenameGuard | { retryForPolicyBind: true } => {
    host.assertNotClosing(ctx);
    if (host.getActiveProject() !== ctx) {
      throw new Error("Active project changed before rename");
    }
    try {
      const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      return { mode: "maintenance_lease", leaseId: lease.leaseId };
    } catch (err) {
      if (!(err instanceof LedgerConflictError)) throw err;
      const trustedTurn = isTrustedSameHostActiveAgentTurn(host, ctx);
      if (trustedTurn) {
        return { mode: "active_agent_turn", attemptId: trustedTurn.attemptId };
      }
      if (isTransientSameHostPolicyBind(host, ctx)) {
        return { retryForPolicyBind: true };
      }
      throw err;
    }
  };

  const first = tryOnce();
  if (!("retryForPolicyBind" in first)) return first;

  // Wait briefly for a transient in-process policy bind to settle, then retry once.
  const deadline = Date.now() + 200;
  while (Date.now() < deadline && isTransientSameHostPolicyBind(host, ctx)) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    host.assertNotClosing(ctx);
    if (host.getActiveProject() !== ctx) {
      throw new Error("Active project changed before rename");
    }
  }
  const second = tryOnce();
  if ("retryForPolicyBind" in second) {
    throw new LedgerConflictError(
      `Project "${ctx.project.projectId}" is busy with a local maintenance operation; please retry`,
    );
  }
  return second;
}

export async function renameProjectOp(
  host: StudioHostOpsContext,
  rawReq: RenameProjectRequest,
): Promise<StudioProjectSnapshot> {
  const req = RenameProjectRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) throw new Error("Project needs repair before it can be renamed");
  return host.trackMaintenanceOp(ctx, async () => {
    const trimmedName = req.name.trim();
    const expectedName = req.expectedName?.trim();
    const projectJsonPath = path.join(ctx.canonicalWorkspaceDir, META_DIR_NAME, PROJECT_JSON);

    await assertNoSymlinkPath(ctx.canonicalWorkspaceDir, { leaf: "directory" });
    await assertNoSymlinkPath(path.join(ctx.canonicalWorkspaceDir, META_DIR_NAME), { leaf: "directory" });
    await assertNoSymlinkPath(projectJsonPath, { leaf: "file", allowMissing: true });
    const canonicalDirCheck = await realpath(ctx.canonicalWorkspaceDir);
    if (canonicalDirCheck !== ctx.canonicalWorkspaceDir) {
      throw new Error("Active project canonical directory changed before rename");
    }

    let guard = await acquireActiveRenameGuard(host, ctx);
    let tmpPath: string | null = null;
    try {
      const executeAttempt = async (allowMetadataRetry: boolean): Promise<StudioProjectSnapshot> => {
        host.assertNotClosing(ctx);
        const previous = ctx.ledger.getProject(ctx.project.projectId);
        if (!previous) throw new Error("Project missing from ledger");
        if (expectedName !== undefined && previous.name !== expectedName) {
          throw codedRenameError(
            "RENAME_NAME_CONFLICT",
            `项目名称已变更为「${previous.name}」，请刷新确认后重试。`,
          );
        }

        const { marker, assertUnchanged } = await readRenameMarker(projectJsonPath, ctx.project.projectId);
        const preparedOriginalFlag = ctx.project.preparedOriginal === true || marker.preparedOriginal === true;
        const meta = await readWorkspaceMetadataFiles(ctx.canonicalWorkspaceDir);

        if (previous.name === trimmedName) {
          host.assertNotClosing(ctx);
          const unchanged = host.buildProjectSnapshot(ctx, meta);
          if (guard.mode === "maintenance_lease") {
            return {
              ...unchanged,
              syncState: { ...unchanged.syncState, activeAttemptId: null, activeOwnerPid: null },
            };
          }
          return unchanged;
        }

        const { pointers: _pointers, ...ledgerProject } = previous;
        const mirrorProject: ProjectMeta = {
          ...ledgerProject,
          name: trimmedName,
          ...(preparedOriginalFlag ? { preparedOriginal: true } : {}),
        };
        const preparedFingerprint = projectMetaFingerprint(mirrorProject);

        tmpPath = `${projectJsonPath}.tmp-${randomUUID()}`;
        await writeFile(tmpPath, `${JSON.stringify({ ...marker, ...mirrorProject }, null, 2)}\n`, {
          encoding: "utf8",
          flag: "wx",
        });

        // --- Final synchronous validation + commit section (ZERO awaits below!) ---
        host.assertNotClosing(ctx);
        if (host.getActiveProject() !== ctx) {
          throw new Error("Active project changed before rename commit");
        }
        host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

        const latestSync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
        const latestProject = ctx.ledger.getProject(ctx.project.projectId);
        if (!latestSync || !latestProject) {
          throw new Error("Project missing from ledger before rename commit");
        }
        if (latestSync.pendingSyncSourceRev !== null || latestSync.syncedCasVersion !== latestSync.casVersion) {
          throw new LedgerConflictError("Project needs workspace synchronization before it can be renamed");
        }

        if (guard.mode === "maintenance_lease") {
          if (latestSync.activeAttemptId !== guard.leaseId || latestSync.activeOwnerPid !== process.pid) {
            throw new LedgerConflictError("Maintenance lease lost before rename commit");
          }
        } else {
          const liveTurn = isTrustedSameHostActiveAgentTurn(host, ctx);
          if (liveTurn && liveTurn.attemptId === guard.attemptId) {
            // Still protected by the exact same active in-process Agent turn.
          } else if (!host.getActiveTurnCtx() && latestSync.activeAttemptId === null) {
            // Same-process Agent turn settled cleanly before our commit; acquire a fresh lease synchronously.
            const freshLease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
            guard = { mode: "maintenance_lease", leaseId: freshLease.leaseId };
          } else {
            throw new LedgerConflictError("Active turn state changed during rename; please retry");
          }
        }

        if (expectedName !== undefined && latestProject.name !== expectedName) {
          throw codedRenameError(
            "RENAME_NAME_CONFLICT",
            `项目名称已变更为「${latestProject.name}」，请刷新确认后重试。`,
          );
        }

        const { pointers: _latestPointers, ...latestMetaOnly } = latestProject;
        const latestFingerprint = projectMetaFingerprint({
          ...latestMetaOnly,
          name: trimmedName,
          ...(preparedOriginalFlag ? { preparedOriginal: true } : {}),
        });
        if (latestFingerprint !== preparedFingerprint) {
          const staleTmp = tmpPath;
          tmpPath = null;
          await rm(staleTmp, { force: true }).catch(() => {});
          if (allowMetadataRetry) {
            return executeAttempt(false);
          }
          throw new LedgerConflictError("Project metadata changed concurrently during rename; please retry");
        }

        assertUnchanged();
        const updated = ctx.ledger.renameProject(ctx.project.projectId, trimmedName);
        try {
          renameSync(tmpPath, projectJsonPath);
          tmpPath = null;
        } catch (err) {
          ctx.ledger.renameProject(ctx.project.projectId, latestProject.name);
          throw err;
        }
        ctx.project = {
          ...updated,
          ...(preparedOriginalFlag ? { preparedOriginal: true } : {}),
        };
        const committed = host.buildProjectSnapshot(ctx, meta);
        if (guard.mode === "maintenance_lease") {
          return {
            ...committed,
            syncState: { ...committed.syncState, activeAttemptId: null, activeOwnerPid: null },
          };
        }
        return committed;
      };

      return await executeAttempt(true);
    } catch (err) {
      if (tmpPath) {
        await rm(tmpPath, { force: true }).catch(() => {});
      }
      throw err;
    } finally {
      if (guard.mode === "maintenance_lease") {
        host.safeReleaseMaintenanceLease(ctx, guard.leaseId);
      }
    }
  });
}

export async function renameInactiveProjectAtDirOp(
  rawReq: RenameInactiveProjectRequest,
  opts?: { driveHelperPath?: string },
): Promise<RenameInactiveProjectResult> {
  const req = RenameInactiveProjectRequestSchema.parse(rawReq);
  const trimmedName = req.name.trim();
  const expectedName = req.expectedName?.trim();

  const absDir = await assertLocalNonNetworkRootAsync(req.workspaceDir, {
    ...(opts?.driveHelperPath ? { driveHelperPath: opts.driveHelperPath } : {}),
  });
  await assertNoSymlinkPath(absDir, { leaf: "directory" });
  const canonicalDir = await realpath(absDir);
  await assertLocalNonNetworkRootAsync(canonicalDir, {
    ...(opts?.driveHelperPath ? { driveHelperPath: opts.driveHelperPath } : {}),
  });

  const metaDir = path.join(canonicalDir, META_DIR_NAME);
  const projectJsonPath = path.join(metaDir, PROJECT_JSON);
  const ledgerPath = path.join(metaDir, "ledger.sqlite");
  await assertNoSymlinkPath(metaDir, { leaf: "directory" });
  await assertNoSymlinkPath(projectJsonPath, { leaf: "file" });
  await assertNoSymlinkPath(ledgerPath, { leaf: "file" });
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    await assertNoSymlinkPath(ledgerPath + suffix, { leaf: "file", allowMissing: true });
  }

  const { marker, assertUnchanged } = await readRenameMarker(projectJsonPath, req.projectId);

  const ledgerStat = await lstat(ledgerPath);
  if (!ledgerStat.isFile() || ledgerStat.size <= 0) {
    throw new Error("Target project ledger is missing or unreadable");
  }

  const ledger = new LocalLedger(ledgerPath);
  let leaseId: string | null = null;
  let tmpPath: string | null = null;
  try {
    const exists = ledger.getProject(req.projectId);
    if (!exists || exists.engineId !== marker.engineId || exists.skeletonId !== marker.skeletonId) {
      throw new Error(`Project "${req.projectId}" marker does not match the ledger`);
    }
    const lease = ledger.acquireMaintenanceLease(req.projectId);
    leaseId = lease.leaseId;

    const previous = ledger.getProject(req.projectId);
    if (!previous) {
      throw new Error(`Project "${req.projectId}" missing from ledger`);
    }
    const sync = ledger.getProjectSyncState(req.projectId);
    if (!sync || sync.pendingSyncSourceRev !== null || sync.syncedCasVersion !== sync.casVersion) {
      throw new Error("Project needs workspace synchronization before it can be renamed");
    }
    if (expectedName !== undefined && previous.name !== expectedName) {
      throw codedRenameError(
        "RENAME_NAME_CONFLICT",
        `项目名称已变更为「${previous.name}」，请刷新确认后重试。`,
      );
    }
    if (previous.name === trimmedName) {
      return {
        projectId: previous.projectId,
        workspaceDir: canonicalDir,
        name: previous.name,
        updatedAt: previous.pointers.updatedAt,
      };
    }

    if (previous.pointers.previewRev !== null) {
      const revision = ledger.getRevision(req.projectId, previous.pointers.previewRev);
      if (!revision) throw new Error("Project needs repair before it can be renamed");
      await new LocalCasStore(path.join(metaDir, "cas")).verifySealedSource(revision.sourceRev);
    }
    const { pointers: _pointers, ...ledgerProject } = previous;
    const mirrorProject: ProjectMeta = {
      ...ledgerProject,
      name: trimmedName,
    };

    tmpPath = `${projectJsonPath}.tmp-${randomUUID()}`;
    await writeFile(tmpPath, `${JSON.stringify({ ...marker, ...mirrorProject }, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });

    // Final synchronous verification + atomic commit
    const latestSync = ledger.getProjectSyncState(req.projectId);
    const latestProject = ledger.getProject(req.projectId);
    if (!latestSync || !latestProject || latestSync.activeAttemptId !== leaseId || latestSync.activeOwnerPid !== process.pid) {
      throw new LedgerConflictError("Maintenance lease lost before inactive rename commit");
    }
    if (expectedName !== undefined && latestProject.name !== expectedName) {
      throw codedRenameError(
        "RENAME_NAME_CONFLICT",
        `项目名称已变更为「${latestProject.name}」，请刷新确认后重试。`,
      );
    }

    assertUnchanged();
    const latestLedgerStat = lstatSync(ledgerPath);
    if (latestLedgerStat.dev !== ledgerStat.dev || latestLedgerStat.ino !== ledgerStat.ino) {
      throw new LedgerConflictError("Project ledger changed during rename; please retry");
    }
    const updated = ledger.renameProject(req.projectId, trimmedName);
    try {
      renameSync(tmpPath, projectJsonPath);
      tmpPath = null;
    } catch (err) {
      ledger.renameProject(req.projectId, latestProject.name);
      throw err;
    }
    const after = ledger.getProject(req.projectId);
    return {
      projectId: updated.projectId,
      workspaceDir: canonicalDir,
      name: updated.name,
      updatedAt: after?.pointers.updatedAt ?? new Date().toISOString(),
    };
  } catch (err) {
    if (tmpPath) {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
    throw err;
  } finally {
    if (leaseId) {
      try {
        ledger.releaseMaintenanceLease(req.projectId, leaseId);
      } catch {
        // ignore if ledger already closed
      }
    }
    ledger.close();
  }
}

async function protectCreatorCheckpoints(ctx: OpenProjectSession, protectedSourceRevs: Set<string>): Promise<void> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path.join(ctx.canonicalWorkspaceDir, ".pressmake/creator-session/checkpoints.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error; // A damaged retention journal must stop GC, never turn saved work into garbage.
  }
  if (!Array.isArray(raw)) throw new Error("Invalid CreatorSession checkpoint retention journal");
  for (const record of raw) {
    if (!record || record.projectId !== ctx.project.projectId || typeof record.sourceRev !== "string" || !/^[a-f0-9]{64}$/.test(record.sourceRev)) {
      throw new Error("Invalid CreatorSession checkpoint source reference");
    }
    await ctx.store.verifySealedSource(record.sourceRev);
    protectedSourceRevs.add(record.sourceRev);
  }
}

export async function getProjectStorageStatsOp(
  host: StudioHostOpsContext,
  rawReq: GetProjectStorageStatsRequest,
): Promise<CasStorageUsage> {
  const req = GetProjectStorageStatsRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const refs = ctx.ledger.collectCasRetentionRefs(ctx.project.projectId, req.keepRecentArtifacts);
  await protectCreatorCheckpoints(ctx, refs.protectedSourceRevs);
  await host.addProtectedFailedCandidates(ctx, refs.protectedSourceRevs);
  const activePreview = host.getActivePreviewInfo();
  if (activePreview?.projectSessionId === ctx.projectSessionId) {
    refs.keepArtifactDigests.add(activePreview.artifactDigestHex);
  }
  const activeLan = host.getActiveLanPreviewInfo();
  if (activeLan?.projectSessionId === ctx.projectSessionId) {
    refs.keepArtifactDigests.add(activeLan.artifactDigestHex);
  }
  const keepStagingBasenames = ctx.draftPreview
    ? new Set([path.basename(ctx.draftPreview.outDir)])
    : undefined;
  return ctx.store.getStorageUsage({
    ...refs,
    ...(keepStagingBasenames ? { keepStagingBasenames } : {}),
    minAgeMs: 0,
  });
}

export async function pruneProjectCacheOp(
  host: StudioHostOpsContext,
  rawReq: PruneProjectCacheRequest,
): Promise<CasPruneResult> {
  const req = PruneProjectCacheRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (host.getPruningCache() || host.getActiveTurnCtx() || host.pendingWrites.size > 0 || host.getBootstrapPromise()) {
    throw new Error("Cannot prune project cache while an AI, build, or maintenance operation is running");
  }
  host.setPruningCache(true);
  const abortController = new AbortController();
  const runPromise = host.withPreviewLock(async () => {
    host.assertNotClosing(ctx);
    const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
    try {
      const refs = ctx.ledger.collectCasRetentionRefs(ctx.project.projectId, req.keepRecentArtifacts);
      await protectCreatorCheckpoints(ctx, refs.protectedSourceRevs);
      await host.addProtectedFailedCandidates(ctx, refs.protectedSourceRevs);
      const activePreview = host.getActivePreviewInfo();
      if (activePreview?.projectSessionId === ctx.projectSessionId) {
        refs.keepArtifactDigests.add(activePreview.artifactDigestHex);
      }
      const activeLan = host.getActiveLanPreviewInfo();
      if (activeLan?.projectSessionId === ctx.projectSessionId) {
        refs.keepArtifactDigests.add(activeLan.artifactDigestHex);
      }
      const keepStagingBasenames = ctx.draftPreview
        ? new Set([path.basename(ctx.draftPreview.outDir)])
        : undefined;
      if (host.externalStagingBaseDir) {
        await pruneOrphanedExternalStaging(host.externalStagingBaseDir);
      }
      return await ctx.store.pruneCache({
        ...refs,
        ...(keepStagingBasenames ? { keepStagingBasenames } : {}),
        minAgeMs: req.minAgeMs,
      });
    } finally {
      host.safeReleaseMaintenanceLease(ctx, lease.leaseId);
    }
  });
  const write: PendingProjectWrite = {
    ctx,
    turnToken: undefined,
    abortController,
    settledPromise: runPromise.then(() => undefined, () => undefined),
  };
  host.pendingWrites.add(write);
  try {
    return await runPromise;
  } finally {
    host.pendingWrites.delete(write);
    host.setPruningCache(false);
  }
}

export async function resetChatSessionOp(
  host: StudioHostOpsContext,
  rawReq: ResetChatSessionRequest,
): Promise<{ ok: true }> {
  const req = ResetChatSessionRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (host.getActiveTurnCtx() || host.pendingWrites.size > 0 || host.getPruningCache() || host.getBootstrapPromise()) {
    throw new Error("Cannot reset chat session while a turn or maintenance operation is running");
  }
  if (host.refreshBusyFlag(ctx)) {
    throw new Error(
      `Project "${ctx.project.projectId}" is currently locked by another running Press Make process`,
    );
  }

  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId)!;
  const empty = makeInitialEmptySessionSnapshot();
  ctx.ledger.updateSessionSnapshot(
    ctx.project.projectId,
    sync.previewRev ?? 0,
    empty,
    {
      expectedCasVersion: sync.casVersion,
      reset: true,
      items: [{
        id: randomUUID(), role: "reset", text: "已开启新对话，当前游戏版本已保留",
        adapterKind: empty.adapterKind, timestamp: empty.savedAt,
      }],
    },
  );
  for (const [planId, pending] of host.pendingPlans) {
    if (pending.projectId === ctx.project.projectId) host.pendingPlans.delete(planId);
  }
  return { ok: true };
}

export async function compactChatSessionOp(
  host: StudioHostOpsContext,
  rawReq: CompactChatSessionRequest,
): Promise<CompactChatSessionResult> {
  const req = CompactChatSessionRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (host.getActiveTurnCtx() || host.pendingWrites.size > 0 || host.getPruningCache() || host.getBootstrapPromise()) {
    throw new Error("Cannot compact chat session while a turn or maintenance operation is running");
  }
  if (host.refreshBusyFlag(ctx)) {
    throw new Error(
      `Project "${ctx.project.projectId}" is currently locked by another running Press Make process`,
    );
  }

  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId)!;
  const targetRev = sync.previewRev ?? 0;
  const currentSnap =
    targetRev > 0
      ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, targetRev)
      : sync.baselineSessionSnapshot;

  if (!currentSnap) {
    return {
      ok: true,
      adapterKind: "none",
      beforeEntries: 0,
      afterEntries: 0,
      summary: "当前暂无可压缩的历史对话上下文。",
      estimatedTokensBefore: 0,
      estimatedTokensAfter: 0,
    };
  }

  const { nextSnapshot, result } = currentSnap.adapterKind === "pi-sdk"
    ? compactPiSessionSnapshot(currentSnap, req.customInstructions)
    : currentSnap.adapterKind === "mock"
      ? compactMockSessionSnapshot(currentSnap, req.customInstructions)
      : compactExternalCliSnapshot(currentSnap, targetRev, req.customInstructions);
  if (!nextSnapshot) return result;
  if (result.afterEntries >= result.beforeEntries) {
    return {
      ...result,
      afterEntries: result.beforeEntries,
      ...(result.estimatedTokensBefore !== undefined ? { estimatedTokensAfter: result.estimatedTokensBefore } : {}),
      summary: "当前对话上下文已经很精简，无需压缩。",
    };
  }
  ctx.ledger.updateSessionSnapshot(ctx.project.projectId, targetRev, nextSnapshot, {
    expectedCasVersion: sync.casVersion,
    items: [{
      id: randomUUID(), role: "compaction", text: result.summary,
      timestamp: nextSnapshot.savedAt, adapterKind: nextSnapshot.adapterKind,
    }],
  });
  return result;
}

export async function getChatHistoryOp(
  host: StudioHostOpsContext,
  rawReq: GetChatHistoryRequest,
): Promise<{
  items: ChatHistoryItem[];
  adapterKind: string;
  revision: number;
  interruptedTurn?: {
    attemptId: string;
    kind: "create" | "edit";
    status: "cancelled" | "failed" | "rejected";
    baseRevision: number;
    baseCasVersion?: number;
    baseSourceRev?: string;
    candidateSourceRev?: string;
    prompt: string;
    errorCode?: string;
    errorMessage?: string;
    startedAt: string;
    finishedAt?: string;
  };
}> {
  const req = GetChatHistoryRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  const projectId = ctx.project.projectId;
  const targetRev = req.revision ?? (ctx.ledger.getProject(projectId)?.pointers.previewRev ?? 0);
  let interruptedTurn =
    req.revision === undefined ? (ctx.ledger.getLatestInterruptedTurn(projectId) ?? undefined) : undefined;
  if (interruptedTurn?.candidateSourceRev) {
    try {
      await ctx.store.verifySealedSource(interruptedTurn.candidateSourceRev);
    } catch {
      // Candidate snapshot was pruned or unavailable; keep the prompt retry without stale resume metadata.
      const { baseCasVersion: _cas, baseSourceRev: _base, candidateSourceRev: _cand, ...rest } = interruptedTurn;
      interruptedTurn = rest;
    }
  }
  const visible = ctx.ledger.getVisibleChat(projectId, req.revision);
  if (visible) {
    return {
      items: visible,
      adapterKind: visible.at(-1)?.adapterKind ?? "none",
      revision: targetRev,
      ...(interruptedTurn ? { interruptedTurn } : {}),
    };
  }
  const snap =
    targetRev > 0
      ? ctx.ledger.getSessionSnapshot(projectId, targetRev)
      : ctx.ledger.getProjectSyncState(projectId)?.baselineSessionSnapshot;
  const items = extractChatHistoryFromSnapshot(snap);
  return {
    items,
    adapterKind: snap?.adapterKind ?? "none",
    revision: targetRev,
    ...(interruptedTurn ? { interruptedTurn } : {}),
  };
}

export async function getRevisionEvidenceOp(
  host: StudioHostOpsContext,
  rawReq: GetRevisionEvidenceRequest,
): Promise<{
  revision: RevisionRecord;
  evidence: PlaytestEvidence;
  resolvedFramePaths: string[];
  auditedActionFrames: { path: string; sha256Hex: string; tick: number }[];
}> {
  const req = GetRevisionEvidenceRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
  if (!rev) {
    throw new Error(`Revision v${req.revision} not found`);
  }
  const evidence = ctx.ledger.getEvidence(rev.evidenceId);
  if (!evidence) {
    throw new Error(`Evidence "${rev.evidenceId}" missing for revision v${req.revision}`);
  }

  await assertNoSymlinkPath(ctx.store.evidenceDir, { leaf: "directory" });
  const evidenceRoot = await realpath(ctx.store.evidenceDir);
  const isInsideEvidenceRoot = (candidate: string): boolean => {
    const rel = path.relative(evidenceRoot, candidate);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  };

  const verifyNoSymlinksUnderEvidenceRoot = async (candidate: string): Promise<string> => {
    await assertNoSymlinkPath(candidate, { allowMissing: true, leaf: "file" });
    let real: string;
    try {
      real = await realpath(candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return candidate;
    }
    if (!isInsideEvidenceRoot(real)) {
      throw new Error(`Evidence frame canonical path escapes evidence directory: "${candidate}"`);
    }
    return real;
  };

  const resolveFrame = async (p: string) => {
    const normalizedInput = p.replace(/\\/g, "/");
    let chosen: string | null = null;
    const sharedTop = extractEvidenceRetentionTopDir(p);
    if (!path.isAbsolute(p) && !/^[a-zA-Z]:[\\/]/.test(p) && !normalizedInput.startsWith("/")) {
      const fromStore = path.resolve(ctx.store.storeRoot, normalizedInput);
      if (isInsideEvidenceRoot(fromStore)) {
        chosen = fromStore;
      } else {
        const fromEvidence = path.resolve(evidenceRoot, normalizedInput);
        if (isInsideEvidenceRoot(fromEvidence)) {
          chosen = fromEvidence;
        }
      }
    } else {
      const directAbs = path.resolve(p);
      if (isInsideEvidenceRoot(directAbs)) {
        chosen = directAbs;
      } else if (sharedTop) {
        const legacyMarker = /\/\.pressmake\/cas\/evidence\/(.+)$/i.exec(normalizedInput);
        if (legacyMarker?.[1]) {
          const rerooted = path.resolve(evidenceRoot, legacyMarker[1]);
          if (isInsideEvidenceRoot(rerooted)) {
            chosen = rerooted;
          }
        }
      }
    }
    if (!chosen) {
      throw new Error(`Evidence frame path escapes project evidence directory: "${p}"`);
    }
    return verifyNoSymlinksUnderEvidenceRoot(chosen);
  };
  const resolvedFramePaths: string[] = [];
  for (const p of evidence.contactSheetPaths) resolvedFramePaths.push(await resolveFrame(p));
  const auditedActionFrames: { path: string; sha256Hex: string; tick: number }[] = [];
  const assessment = evidence.visualAssessment;
  if (
    assessment?.artifactDigestHex === rev.artifactDigestHex &&
    assessment.artifactDigestHex === evidence.artifactDigestHex
  ) {
    for (const sample of assessment.viewportEvidence ?? []) {
      const action = sample.action;
      const audit = sample.sceneAudit;
      const proof = audit?.actionFrame;
      if (
        !action || !audit?.probeDetected || audit.viewportId !== sample.viewportId ||
        action.sha256Hex !== proof?.sha256Hex || action.tick !== proof?.tick ||
        path.basename(action.path) !== `quality-${sample.viewportId}-action.png`
      ) continue;
      try {
        const file = await resolveFrame(action.path);
        if (!auditedActionFrames.some((frame) => frame.path === file)) {
          auditedActionFrames.push({ path: file, sha256Hex: action.sha256Hex, tick: action.tick });
        }
      } catch {
        // A missing or invalid optional audit reference must not hide ordinary playtest evidence.
      }
    }
  }

  host.assertNotClosing(ctx);
  return { revision: rev, evidence, resolvedFramePaths, auditedActionFrames };
}

export async function getRevisionSummaryOp(
  host: StudioHostOpsContext,
  rawReq: GetRevisionSummaryRequest,
): Promise<RevisionDiffSummary> {
  const req = GetRevisionSummaryRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
  if (!rev) {
    throw new Error(`Revision v${req.revision} not found`);
  }
  let prevRev: RevisionRecord | null;
  if (req.compareToRevision !== undefined) {
    prevRev = ctx.ledger.getRevision(ctx.project.projectId, req.compareToRevision);
    if (!prevRev) {
      throw new Error(`Comparison revision v${req.compareToRevision} not found`);
    }
  } else {
    prevRev =
      rev.parentRevision !== null
        ? ctx.ledger.getRevision(ctx.project.projectId, rev.parentRevision)
        : req.revision > 1
          ? ctx.ledger.getRevision(ctx.project.projectId, req.revision - 1)
          : null;
  }

  const readConfigAndAssets = async (source: VerifiedSourceSnapshot, revLabel: string) => {
    const maxMetadataBytes = 4 * 1024 * 1024;
    const [rawCfg, rawAssets] = await Promise.all([
      source.readFile("src/config.json", maxMetadataBytes),
      source.readFile("src/assets.manifest.json", maxMetadataBytes),
    ]);
    if (rawCfg === null) {
      throw new Error(`CAS source snapshot for ${revLabel} is missing src/config.json`);
    }
    const parsedCfg = JSON.parse(rawCfg.toString("utf8")) as { values?: Record<string, number | boolean> };
    if (!parsedCfg?.values || typeof parsedCfg.values !== "object" || Array.isArray(parsedCfg.values)) {
      throw new Error(`Invalid src/config.json in CAS snapshot for ${revLabel}`);
    }
    const configValues: Record<string, number | boolean> = parsedCfg.values;

    if (rawAssets === null) {
      throw new Error(`CAS source snapshot for ${revLabel} is missing src/assets.manifest.json`);
    }
    const parsedAssets = JSON.parse(rawAssets.toString("utf8")) as {
      slots?: Array<{
        slotId: string;
        label: string;
        adoptedPath: string;
        adoptedHash: string;
        provenance?: { source?: string };
      }>;
    };
    if (!Array.isArray(parsedAssets?.slots)) {
      throw new Error(`Invalid src/assets.manifest.json in CAS snapshot for ${revLabel}`);
    }
    const assetSlots: RevisionDiffSummary["assetSlots"] = parsedAssets.slots.map((s) => ({
      slotId: s.slotId,
      label: s.label,
      adoptedPath: s.adoptedPath,
      adoptedHash: s.adoptedHash,
      source: s.provenance?.source ?? "procedural",
    }));
    return { configValues, assetSlots };
  };

  const currentSource = ctx.store.openSourceSnapshot(rev.sourceRev);
  const previousSource = prevRev?.sourceRev === rev.sourceRev ? currentSource :
    prevRev ? ctx.store.openSourceSnapshot(prevRev.sourceRev) : null;
  const [target, base] = await Promise.all([currentSource, previousSource]);
  const [current, previous, fileDiff] = await Promise.all([
    readConfigAndAssets(target, `v${rev.revision}`),
    base && prevRev ? readConfigAndAssets(base, `v${prevRev.revision}`) : null,
    req.includeFileDiff !== false ? diffSourceSnapshots(base, target) : null,
  ]);
  host.assertNotClosing(ctx);
  return {
    revision: rev,
    previousRevision: prevRev ?? null,
    configValues: current.configValues,
    previousConfigValues: previous ? previous.configValues : null,
    assetSlots: current.assetSlots,
    previousAssetSlots: previous ? previous.assetSlots : null,
    ...(fileDiff ? { fileDiff } : {}),
  };
}

export async function listInstalledPluginsOp(
  host: StudioHostOpsContext,
  rawReq?: ListInstalledPluginsRequest,
): Promise<DiscoverPluginManifestsResult> {
  const req = ListInstalledPluginsRequestSchema.parse(rawReq);
  const roots: string[] = [];
  const seenRoots = new Set<string>();
  const addRoot = (dir: string): void => {
    const resolved = path.resolve(dir);
    if (!seenRoots.has(resolved)) {
      seenRoots.add(resolved);
      roots.push(resolved);
    }
  };
  const ctx = host.getActiveProject();
  if (ctx && !host.closingProjects.has(ctx)) {
    if (req?.projectId !== undefined || req?.projectSessionId !== undefined) {
      host.assertMatchingProjectId(
        ctx,
        req.projectId ?? ctx.project.projectId,
        req.projectSessionId,
      );
    }
    addRoot(path.join(ctx.canonicalWorkspaceDir, META_DIR_NAME, "plugins"));
  }
  for (const root of req?.userPluginRoots ?? []) {
    addRoot(root);
  }
  return discoverPluginManifests(roots);
}

export async function listWorkspaceFilesOp(
  host: StudioHostOpsContext,
  rawReq: ListWorkspaceFilesRequest,
): Promise<WorkspaceFileEntry[]> {
  const req = ListWorkspaceFilesRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  await assertNoSymlinkPath(ctx.canonicalWorkspaceDir, { leaf: "directory" });
  const relPaths = await listTrackedSourceFiles(ctx.canonicalWorkspaceDir, undefined, {
    skipInvalidEntries: true,
    ignoreNestedNodeModules: true,
  });
  const sourceFiles = new Map<string, { bytes: number; sha256Hex: string }>();
  if (req.mediaOperations?.length) {
    try {
      const source = await ctx.store.openSourceSnapshot(host.resolveCurrentSourceRev(ctx).sourceRev);
      for (const file of source.files) sourceFiles.set(file.path, file);
    } catch {
      // Keep the file list available during project recovery.
    }
  }
  const entries: WorkspaceFileEntry[] = [];
  for (const rel of relPaths) {
    try {
      const full = await resolveWorkspacePath(ctx.canonicalWorkspaceDir, rel);
      const st = await lstat(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const ext = path.posix.extname(rel).toLowerCase();
      const kind = classifyWorkspaceFileKind(rel);
      const editable = EDITABLE_TEXT_EXTS.has(ext) && st.size <= MAX_MANUAL_EDIT_BYTES;
      const sourceFile = sourceFiles.get(rel);
      entries.push({
        path: rel, bytes: st.size, kind, editable,
        ...(sourceFile?.bytes === st.size && (kind === "model3d" || kind === "audio")
          ? { sourceContentHash: sourceFile.sha256Hex }
          : {}),
      });
    } catch {
      // skip transient or unreadable entry
    }
  }
  return entries;
}

export async function readWorkspaceFileOp(
  host: StudioHostOpsContext,
  rawReq: ReadWorkspaceFileRequest,
): Promise<WorkspaceFileContent> {
  const req = ReadWorkspaceFileRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const ops = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir);
  const buf = await ops.readBytes(req.relPath, { maxFileBytes: MAX_MANUAL_EDIT_BYTES });
  if (buf.includes(0)) {
    throw new Error(`File "${req.relPath}" appears to be binary and cannot be edited as text`);
  }
  let content: string;
  try {
    content = decodeUtf8(buf);
  } catch (err) {
    throw new Error(`File "${req.relPath}" is not valid UTF-8`, { cause: err });
  }
  return { path: req.relPath, content, bytes: buf.byteLength, sha256Hex: sha256Hex(buf) };
}

export async function verifyActiveWorkspaceOp(
  ctx: OpenProjectSession,
  baselineSourceRev: string,
  signal: AbortSignal,
  edits: SubmitManualFileEditRequest["edits"] = [],
): Promise<void> {
  signal.throwIfAborted();
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  if (!sync || sync.pendingSyncSourceRev !== null || sync.syncedCasVersion < sync.casVersion) {
    throw new WorkspaceEditConflictError("Active workspace synchronization is pending.", {
      reason: "sync_pending", changedFiles: [], changedFileCount: 0,
    });
  }
  const ops = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir);
  for (const edit of edits) {
    if (!edit.expectedSha256Hex) continue;
    let bytes: Buffer;
    try {
      bytes = await ops.readBytes(edit.path, { maxFileBytes: MAX_MANUAL_EDIT_BYTES, signal });
    } catch (err) {
      signal.throwIfAborted();
      throw new WorkspaceEditConflictError(`Cannot verify "${edit.path}" on disk. Reload the file before editing.`, {
        reason: "unverifiable", changedFiles: [edit.path], changedFileCount: 1,
      }, err);
    }
    if (sha256Hex(bytes) !== edit.expectedSha256Hex.toLowerCase()) {
      throw new WorkspaceEditConflictError(`"${edit.path}" changed on disk. Reload the file before editing.`, {
        reason: "changed", changedFiles: [edit.path], changedFileCount: 1,
      });
    }
  }

  const changes = await ctx.store.getWorkspaceSourceChanges(ctx.canonicalWorkspaceDir, baselineSourceRev, signal).catch((err: unknown) => {
    signal.throwIfAborted();
    throw new WorkspaceEditConflictError("Cannot verify the active source tree. Review external workspace changes.", {
      reason: "unverifiable", changedFiles: [], changedFileCount: 0,
    }, err);
  });
  if (changes) {
    if (ctx.project.engineId === "godot-4") {
      const baselineSnap = await ctx.store.openSourceSnapshot(baselineSourceRev).catch(() => null);
      if (baselineSnap && await isPureGodotEditorSideEffect(ctx.canonicalWorkspaceDir, baselineSnap, signal)) {
        return;
      }
    }
    throw new WorkspaceEditConflictError("The active workspace differs from the committed source. External edits were preserved.", {
      reason: "changed", ...changes,
    });
  }
}

export async function resolveExternalWorkspaceChangesOp(
  host: StudioHostOpsContext,
  rawReq: ResolveExternalWorkspaceChangesRequest,
  turnOpts?: { turnToken?: string },
): Promise<ResolveExternalWorkspaceChangesResult> {
  const req = ResolveExternalWorkspaceChangesRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before resolving workspace changes: ${ctx.repairReason ?? "unknown"}`);
  }

  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const signal = abortController.signal;
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    if (!sync) throw new Error("Project missing from ledger");
    if (sync.casVersion !== req.expectedCasVersion) {
      throw new LedgerConflictError("Project state changed while resolving external edits; please retry.");
    }
    if (sync.pendingSyncSourceRev !== null || sync.syncedCasVersion < sync.casVersion) {
      throw new WorkspaceEditConflictError("Active workspace synchronization is pending.", {
        reason: "sync_pending", changedFiles: [], changedFileCount: 0,
      });
    }

    const baselineSourceRev =
      sync.previewRev !== null
        ? (ctx.ledger.getRevision(ctx.project.projectId, sync.previewRev)?.sourceRev ?? null)
        : sync.baselineSourceRev;
    if (!baselineSourceRev) {
      throw new Error("Missing baseline source snapshot for active project");
    }

    if (req.mode === "restore") {
      const { leaseId, workerEpoch } = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      let backupDir: string | undefined;
      try {
        const liveDigest = await ctx.store.computeSourceDigest(ctx.canonicalWorkspaceDir, signal);
        if (liveDigest === baselineSourceRev) {
          return {
            ok: true,
            mode: "restore" as const,
            unchanged: true,
            snapshot: await host.getProjectState(),
          };
        }
        await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
          backupDir = await ctx.store.restoreSource(baselineSourceRev, ctx.canonicalWorkspaceDir, {
            retainBackup: true,
            beforeApply: async () => {
              signal.throwIfAborted();
              host.assertNotClosing(ctx);
              ctx.ledger.assertActiveLease(ctx.project.projectId, leaseId, workerEpoch);
            },
          });
        });
        return {
          ok: true,
          mode: "restore" as const,
          ...(backupDir ? { backupDir } : {}),
          snapshot: await host.getProjectState(),
        };
      } finally {
        host.safeReleaseMaintenanceLease(ctx, leaseId);
      }
    }

    // mode === "adopt"
    const { sourceRev: adoptedSourceRev } = await ctx.store.snapshotSource(ctx.canonicalWorkspaceDir);
    if (adoptedSourceRev === baselineSourceRev) {
      return {
        ok: true,
        mode: "adopt" as const,
        unchanged: true,
        snapshot: await host.getProjectState(),
      };
    }

    if (sync.previewRev === null) {
      const { leaseId, workerEpoch } = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      try {
        await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
          signal.throwIfAborted();
          host.assertNotClosing(ctx);
          await verifyActiveWorkspaceOp(ctx, adoptedSourceRev, signal);
          const committedVersion = ctx.ledger.commitUpdatedBaseline({
            projectId: ctx.project.projectId,
            leaseId,
            workerEpoch,
            expectedCasVersion: req.expectedCasVersion,
            previousSourceRev: baselineSourceRev,
            sourceRev: adoptedSourceRev,
          });
          ctx.ledger.completeWorkspaceSync({
            projectId: ctx.project.projectId,
            attemptId: leaseId,
            expectedWorkerEpoch: workerEpoch,
            expectedCasVersion: committedVersion,
          });
        });
        return {
          ok: true,
          mode: "adopt" as const,
          snapshot: await host.getProjectState(),
        };
      } finally {
        host.safeReleaseMaintenanceLease(ctx, leaseId);
      }
    }

    const latestProj = ctx.ledger.getProject(ctx.project.projectId);
    if (!latestProj) throw new Error("Project missing from ledger");
    const summary = req.summary?.trim() || "采纳外部编辑器修改";
    const preservedSnap =
      ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ??
      (await (await createDeterministicStudioSession()).exportSnapshot());

    const adoptSession: CodingSession = {
      adapterKind: preservedSnap.adapterKind,
      async run(runReq) {
        signal.throwIfAborted();
        await ctx.store.restoreSource(adoptedSourceRev, runReq.workspaceDir);
        return {
          attemptId: runReq.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: summary,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: "external-sync",
          modelId: "external-workspace-adopt",
          snapshot: preservedSnap,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() {
        return preservedSnap;
      },
      async restore() {},
    };

    const turnResult = await host.runOrchestratedTurn({
      ctx,
      kind: "edit",
      turnToken,
      abortController,
      sessionOverride: adoptSession,
      expectedLiveSourceRev: adoptedSourceRev,
      allowCustomInstructionsChange: true,
      allowArtDirectionChange: true,
      maxAiRepairRounds: 0,
      command: {
        commandId: `studio-adopt-ext-${randomUUID().slice(0, 8)}`,
        projectId: ctx.project.projectId,
        expectedRevision: sync.previewRev,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch: latestProj.pointers.workerEpoch,
        kind: "edit",
        prompt: summary,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    });

    return {
      ok: Boolean(turnResult.committed),
      mode: "adopt" as const,
      ...(turnResult.revision ? { revision: turnResult.revision.revision } : {}),
      turnResult,
      snapshot: await host.getProjectState(),
    };
  });
}

export async function submitManualFileEditOp(
  host: StudioHostOpsContext,
  rawReq: SubmitManualFileEditRequest,
  turnOpts?: { turnToken?: string },
): Promise<TurnExecutionResult> {
  const req = SubmitManualFileEditRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before manual edit: ${ctx.repairReason ?? "unknown"}`);
  }
  const proj = ctx.ledger.getProject(ctx.project.projectId);
  if (!proj) throw new Error("Project missing from ledger");

  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const latestProj = ctx.ledger.getProject(ctx.project.projectId);
    if (!latestProj) throw new Error("Project missing from ledger");
    const fileSummary =
      req.summary?.trim() ||
      `手动编辑 ${req.edits.map((e) => e.path).slice(0, 3).join("、")}${req.edits.length > 3 ? ` 等 ${req.edits.length} 个文件` : ""}`;

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const preservedSnap =
      (sync && sync.previewRev !== null
        ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev)
        : null) ?? (await (await createDeterministicStudioSession()).exportSnapshot());

    const manualSession: CodingSession = {
      adapterKind: preservedSnap.adapterKind,
      async run(runReq) {
        const ops = createRestrictedWorkspaceOps(runReq.workspaceDir);
        for (const edit of req.edits) {
          abortController.signal.throwIfAborted();
          await ops.writeBytes(edit.path, Buffer.from(edit.content, "utf8"), {
            maxFileBytes: MAX_MANUAL_EDIT_BYTES,
          });
        }
        return {
          attemptId: runReq.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: fileSummary,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: "manual-editor",
          modelId: "manual-edit",
          snapshot: preservedSnap,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() {
        return preservedSnap;
      },
      async restore() {},
    };

    const isInitialCreate = req.expectedRevision === 0;
    return host.runOrchestratedTurn({
      ctx,
      kind: isInitialCreate ? "create" : "edit",
      turnToken,
      abortController,
      sessionOverride: manualSession,
      manualEdits: req.edits,
      maxAiRepairRounds: 0,
      command: isInitialCreate
        ? {
            commandId: `studio-manual-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision: 0,
            expectedCasVersion: req.expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "create",
            prompt: fileSummary,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          }
        : {
            commandId: `studio-manual-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision: req.expectedRevision,
            expectedCasVersion: req.expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "edit",
            prompt: fileSummary,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          },
    });
  });
}
