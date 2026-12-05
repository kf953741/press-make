import { randomUUID } from "node:crypto";
import {
  DesignConstraintsSchema,
  type ArtDirection,
  type CodingSession,
  type DesignConstraints,
} from "@pressmake/protocol";
import {
  LedgerConflictError,
  SandboxViolationError,
  WorkspaceEditConflictError,
  createRestrictedWorkspaceOps,
  readDesignConstraintsFromSourceRev,
  withExclusiveWorkspaceLock,
  type TurnExecutionResult,
} from "@pressmake/core";
import { createDeterministicStudioSession } from "../../project-lifecycle.js";
import {
  UpdateArtDirectionRequestSchema,
  UpdateLockedRulesRequestSchema,
  type UpdateArtDirectionRequest,
  type UpdateLockedRulesRequest,
} from "../../rpc.js";
import type { OpenProjectSession, StudioHostOpsContext } from "../types.js";

export async function updateBlankProjectConstraintsOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  expectedCasVersion: number,
  updateConstraints: (workspaceDir: string) => Promise<unknown>,
  signal: AbortSignal,
): Promise<TurnExecutionResult> {
  const projectId = ctx.project.projectId;
  const { leaseId, workerEpoch } = ctx.ledger.acquireMaintenanceLease(projectId);
  let committedVersion: number | undefined;
  try {
    const sync = ctx.ledger.getProjectSyncState(projectId)!;
    if (
      sync.previewRev !== null ||
      sync.casVersion !== expectedCasVersion ||
      !sync.baselineSourceRev
    ) {
      throw new LedgerConflictError("Project baseline changed before saving instructions");
    }
    const previousSourceRev = sync.baselineSourceRev;
    await host.verifyActiveWorkspace(ctx, previousSourceRev, signal);
    const staged = await ctx.store.createIsolatedStagingFromSourceRev(previousSourceRev);
    try {
      await updateConstraints(staged.stagingWorkspace);
      signal.throwIfAborted();
      const { sourceRev } = await ctx.store.snapshotSource(staged.stagingWorkspace);
      if (sourceRev === previousSourceRev) return { attemptId: leaseId, committed: true, keptRevision: null };

      await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
        try {
          await ctx.store.restoreSource(sourceRev, ctx.canonicalWorkspaceDir, {
            beforeApply: async () => {
              await host.verifyActiveWorkspace(ctx, previousSourceRev, signal);
              signal.throwIfAborted();
              host.assertNotClosing(ctx);
              committedVersion = ctx.ledger.commitUpdatedBaseline({
                projectId, leaseId, workerEpoch, expectedCasVersion, previousSourceRev, sourceRev,
              });
            },
          });
        } catch (err) {
          if (committedVersion === undefined && err instanceof SandboxViolationError) {
            await host.verifyActiveWorkspace(ctx, previousSourceRev, signal);
          }
          throw err;
        }
        ctx.ledger.completeWorkspaceSync({
          projectId, attemptId: leaseId, expectedWorkerEpoch: workerEpoch, expectedCasVersion: committedVersion!,
        });
      });
    } finally {
      await staged.cleanup().catch(() => {});
    }
    return { attemptId: leaseId, committed: true, keptRevision: null };
  } catch (err) {
    if (err instanceof WorkspaceEditConflictError) {
      const conflict = {
        attemptId: leaseId, keptRevision: null, workspaceConflict: err.workspaceConflict,
      };
      host.emit({
        type: "turn_failed", ...conflict, code: err.code, message: err.message, timestamp: new Date().toISOString(),
      }, leaseId);
      return { ...conflict, committed: false, errorCode: err.code, errorMessage: err.message };
    }
    if (committedVersion === undefined) throw err;
    return { attemptId: leaseId, committed: true, keptRevision: null, workspaceSyncPending: true };
  } finally {
    host.safeReleaseMaintenanceLease(ctx, leaseId);
  }
}

export async function updateLockedRulesOp(
  host: StudioHostOpsContext,
  rawReq: UpdateLockedRulesRequest,
  turnOpts?: { turnToken?: string },
): Promise<TurnExecutionResult> {
  const req = UpdateLockedRulesRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before updating rules: ${ctx.repairReason ?? "unknown"}`);
  }
  const proj = ctx.ledger.getProject(ctx.project.projectId);
  if (!proj) throw new Error("Project missing from ledger");

  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  const updateConstraints = (workspaceDir: string) => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    return ops.updateJsonFile("design-constraints.json", (parsed) => {
      const current = DesignConstraintsSchema.parse(parsed);
      const next: DesignConstraints = { ...current, lockedRules: req.lockedRules };
      if (req.customInstructions !== undefined) {
        const instructions = req.customInstructions.trim();
        if (instructions) next.customInstructions = instructions;
        else delete next.customInstructions;
      }
      return DesignConstraintsSchema.parse(next);
    });
  };

  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    if (req.expectedRevision === 0) {
      return updateBlankProjectConstraintsOp(host, ctx, req.expectedCasVersion, updateConstraints, abortController.signal);
    }
    const prior = ctx.ledger.getRevision(ctx.project.projectId, req.expectedRevision);
    const constraints = prior ? await readDesignConstraintsFromSourceRev(ctx.store, prior.sourceRev) : null;
    const baselineIds = constraints?.lockedRules.map((r) => r.id) ?? [];
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const existingSnap =
      sync && sync.previewRev !== null
        ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ?? undefined)
        : undefined;
    const baseSession = createDeterministicStudioSession(existingSnap);
    const ruleUpdaterSession: CodingSession = {
      adapterKind: baseSession.adapterKind,
      async run(runReq) {
        await updateConstraints(runReq.workspaceDir);
        return {
          attemptId: runReq.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText:
            req.customInstructions !== undefined
              ? `Updated design constraints (${req.lockedRules.length} pinned rules & project instructions)`
              : `Updated locked design rules (${req.lockedRules.length} pinned)`,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: "pressmake-local",
          modelId: "rule-pin",
          snapshot: await baseSession.exportSnapshot(),
        };
      },
      cancel: (id) => baseSession.cancel(id),
      awaitSettled: (id) => baseSession.awaitSettled(id),
      exportSnapshot: () => baseSession.exportSnapshot(),
      restore: (s) => baseSession.restore(s),
    };

    return host.runOrchestratedTurn({
      ctx,
      kind: "edit",
      turnToken,
      abortController,
      sessionOverride: ruleUpdaterSession,
      metadataOnly: true,
      authorizedRuleChangeIds: [...new Set([...baselineIds, ...req.lockedRules.map((r) => r.id)])],
      allowCustomInstructionsChange: req.customInstructions !== undefined,
      maxAiRepairRounds: 0,
      command: {
        commandId: `studio-rules-${randomUUID().slice(0, 8)}`,
        projectId: ctx.project.projectId,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch: proj.pointers.workerEpoch,
        kind: "edit",
        prompt: `Update pinned rules (${req.lockedRules.length})`,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    });
  });
}

export async function updateArtDirectionOp(
  host: StudioHostOpsContext,
  rawReq: UpdateArtDirectionRequest,
  turnOpts?: { turnToken?: string },
): Promise<TurnExecutionResult> {
  const req = UpdateArtDirectionRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before updating Art Style Bible: ${ctx.repairReason ?? "unknown"}`);
  }
  const proj = ctx.ledger.getProject(ctx.project.projectId);
  if (!proj) throw new Error("Project missing from ledger");

  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  const nextArtDirection: ArtDirection | null = req.artDirection
    ? { ...req.artDirection, updatedAt: new Date().toISOString() }
    : null;

  const updateConstraints = (workspaceDir: string) => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    return ops.updateJsonFile("design-constraints.json", (parsed) => {
      const current = DesignConstraintsSchema.parse(parsed);
      const next: DesignConstraints = { ...current };
      if (nextArtDirection) {
        next.artDirection = nextArtDirection;
      } else {
        delete next.artDirection;
      }
      return DesignConstraintsSchema.parse(next);
    });
  };

  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    if (req.expectedRevision === 0) {
      return updateBlankProjectConstraintsOp(host, ctx, req.expectedCasVersion, updateConstraints, abortController.signal);
    }
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const existingSnap =
      sync && sync.previewRev !== null
        ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ?? undefined)
        : undefined;
    const baseSession = createDeterministicStudioSession(existingSnap);
    const artUpdaterSession: CodingSession = {
      adapterKind: baseSession.adapterKind,
      async run(runReq) {
        await updateConstraints(runReq.workspaceDir);
        return {
          attemptId: runReq.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: nextArtDirection
            ? `Updated Art Style Bible (${nextArtDirection.presetId})`
            : "Cleared Art Style Bible",
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: "pressmake-local",
          modelId: "art-bible",
          snapshot: await baseSession.exportSnapshot(),
        };
      },
      cancel: (id) => baseSession.cancel(id),
      awaitSettled: (id) => baseSession.awaitSettled(id),
      exportSnapshot: () => baseSession.exportSnapshot(),
      restore: (s) => baseSession.restore(s),
    };

    return host.runOrchestratedTurn({
      ctx,
      kind: "edit",
      turnToken,
      abortController,
      sessionOverride: artUpdaterSession,
      metadataOnly: true,
      allowArtDirectionChange: true,
      maxAiRepairRounds: 0,
      command: {
        commandId: `studio-artbible-${randomUUID().slice(0, 8)}`,
        projectId: ctx.project.projectId,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch: proj.pointers.workerEpoch,
        kind: "edit",
        prompt: nextArtDirection
          ? `Update Art Style Bible (${nextArtDirection.presetId})`
          : "Clear Art Style Bible",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    });
  });
}
