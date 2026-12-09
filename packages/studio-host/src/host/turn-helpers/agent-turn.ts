import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  formatDirectorSpecPromptBlock,
  formatQuestionnaireAnswers,
  type CodingSession,
} from "@pressmake/protocol";
import {
  LedgerConflictError,
  readDesignConstraintsFromSourceRev,
  removeUnapprovedInitialLocks,
  resolveInvokedSkills,
  type ResolveInvokedSkillsOptions,
  type TurnExecutionResult,
} from "@pressmake/core";
import { startDirectorArtwork } from "../director-artwork.js";
import { formatArtDirectionHint } from "../../project-lifecycle.js";
import {
  SubmitAgentTurnRequestSchema,
  type SubmitAgentTurnRequest,
} from "../../rpc.js";
import {
  PlanStaleError,
  type BuiltInteractiveCandidate,
  type SimulateGameRequest,
  type StudioHostOpsContext,
  type StudioPlaySessionActionResult,
} from "../types.js";
import {
  bindInitialBlankProjectPolicyForTurnOp,
  requireApprovedPlanOp,
  resolveInitialTurnProject,
  simulateCandidateWorkspaceOp,
} from "./candidate-build.js";
import {
  createInTurnEvidenceCache,
  recordVerifiedInlineImages,
} from "./director-and-media.js";
import {
  LiveGrowthWatcher,
  type FirstPlayableTimelineSnapshot,
  type PrepareOriginalClockSample,
} from "./live-growth-watcher.js";
import { playtestCandidateWorkspaceOp } from "./playtest-evidence.js";
import {
  resolveHostToolSurface,
  toCodingSkills,
} from "./session-compaction.js";

const MAX_RECORDED_FIRST_PLAYABLE_TIMELINES = 64;
const MAX_PREPARE_ORIGINAL_CLOCKS = 16;
const PREPARE_ORIGINAL_CLOCK_TTL_MS = 15 * 60_000;

const recentFirstPlayableTimelines = new Map<string, FirstPlayableTimelineSnapshot>();
const timelineAttemptByTurnToken = new Map<string, string>();
const prepareOriginalClockByProject = new Map<
  string,
  { readonly sample: PrepareOriginalClockSample; readonly expiresAt: number }
>();

/**
 * Registers an independent Clock 1 (`prepare-original`) sample for a project before or
 * alongside initial creation so `agent-turn.ts` reports both clocks separately without
 * conflating pre-creation preparation latency with the 60s agent-accepted SLO.
 */
export function registerPrepareOriginalClockSample(
  projectId: string,
  sample: PrepareOriginalClockSample,
): void {
  const now = Date.now();
  for (const [id, entry] of prepareOriginalClockByProject) {
    if (entry.expiresAt <= now) prepareOriginalClockByProject.delete(id);
  }
  while (prepareOriginalClockByProject.size >= MAX_PREPARE_ORIGINAL_CLOCKS) {
    const oldest = prepareOriginalClockByProject.keys().next().value;
    if (!oldest) break;
    prepareOriginalClockByProject.delete(oldest);
  }
  prepareOriginalClockByProject.set(projectId, {
    sample,
    expiresAt: now + PREPARE_ORIGINAL_CLOCK_TTL_MS,
  });
}

function consumePrepareOriginalClock(
  projectId: string,
  projectCreatedAtIso: string,
  isPreparedOriginal: boolean | undefined,
  expectedRevision: number,
  turnAcceptedWallMs: number,
): PrepareOriginalClockSample | undefined {
  const entry = prepareOriginalClockByProject.get(projectId);
  if (entry) {
    prepareOriginalClockByProject.delete(projectId);
    if (entry.expiresAt > Date.now()) {
      return entry.sample;
    }
  }
  if (isPreparedOriginal && expectedRevision === 0) {
    const createdAtMs = Date.parse(projectCreatedAtIso);
    if (Number.isFinite(createdAtMs) && createdAtMs <= turnAcceptedWallMs) {
      return {
        submittedAtMs: createdAtMs,
        finishedAtMs: createdAtMs,
        durationMs: 0,
      };
    }
  }
  return undefined;
}

function recordFirstPlayableTimeline(snapshot: FirstPlayableTimelineSnapshot): void {
  if (!recentFirstPlayableTimelines.has(snapshot.attemptId)) {
    while (recentFirstPlayableTimelines.size >= MAX_RECORDED_FIRST_PLAYABLE_TIMELINES) {
      const oldest = recentFirstPlayableTimelines.keys().next().value;
      if (!oldest) break;
      const evicted = recentFirstPlayableTimelines.get(oldest);
      recentFirstPlayableTimelines.delete(oldest);
      if (evicted?.turnToken && timelineAttemptByTurnToken.get(evicted.turnToken) === oldest) {
        timelineAttemptByTurnToken.delete(evicted.turnToken);
      }
    }
  }
  recentFirstPlayableTimelines.set(snapshot.attemptId, snapshot);
  if (snapshot.turnToken) {
    timelineAttemptByTurnToken.set(snapshot.turnToken, snapshot.attemptId);
  }
}

export function getFirstPlayableTimelineByAttemptId(
  attemptId: string,
): FirstPlayableTimelineSnapshot | undefined {
  return recentFirstPlayableTimelines.get(attemptId);
}

export function getFirstPlayableTimelineByTurnToken(
  turnToken: string,
): FirstPlayableTimelineSnapshot | undefined {
  const attemptId = timelineAttemptByTurnToken.get(turnToken);
  return attemptId ? recentFirstPlayableTimelines.get(attemptId) : undefined;
}

export function getRecentFirstPlayableTimelines(
  projectId?: string,
): readonly FirstPlayableTimelineSnapshot[] {
  const all = [...recentFirstPlayableTimelines.values()];
  return projectId ? all.filter((entry) => entry.projectId === projectId) : all;
}

export function clearFirstPlayableTimelineHistoryForTest(): void {
  recentFirstPlayableTimelines.clear();
  timelineAttemptByTurnToken.clear();
  prepareOriginalClockByProject.clear();
}

export async function submitAgentTurnOp(
  host: StudioHostOpsContext,
  rawReq: SubmitAgentTurnRequest,
  turnOpts?: { turnToken?: string; toolSurface?: "unified" | "legacy" },
): Promise<TurnExecutionResult> {
  const agentAcceptedAtMs = performance.now();
  const agentAcceptedWallMs = Date.now();
  const toolSurface = resolveHostToolSurface(turnOpts?.toolSurface);
  const req = SubmitAgentTurnRequestSchema.parse(rawReq);
  if (req.approvedPlanId && !host.getActiveProject()) throw new PlanStaleError();
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  if (!req.approvedPlanId) host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  if (
    req.approvedPlanId &&
    turnToken &&
    [...host.pendingWrites].some((write) => write.turnToken === turnToken)
  ) {
    throw new PlanStaleError();
  }
  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const initialApproved = req.approvedPlanId ? requireApprovedPlanOp(host, ctx, req) : undefined;
    if (
      !req.approvedPlanId &&
      req.expectedBaseSourceRev &&
      req.expectedBaseSourceRev !== host.resolveCurrentSourceRev(ctx).sourceRev
    ) {
      throw new PlanStaleError();
    }
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before AI edit: ${ctx.repairReason ?? "unknown"}`);
    }
    if (req.resumeFromCandidateSourceRev && req.resumeCandidateBaseline && req.authorizedRuleChangeIds?.length) {
      const kind = req.expectedRevision === 0 ? "create" : "edit";
      const now = Date.now();
      return host.runOrchestratedTurn({
        ctx,
        kind,
        turnToken,
        abortController,
        toolSurface,
        recordVisibleChat: true,
        visibleUserPrompt: req.originalPrompt ?? req.prompt,
        resumeFromCandidateSourceRev: req.resumeFromCandidateSourceRev,
        resumeCandidateBaseline: req.resumeCandidateBaseline,
        authorizedRuleChangeIds: req.authorizedRuleChangeIds,
        command: {
          commandId: `studio-approve-${randomUUID()}`,
          projectId: ctx.project.projectId,
          expectedCasVersion: req.expectedCasVersion,
          workerEpoch: ctx.ledger.getProjectSyncState(ctx.project.projectId)!.workerEpoch,
          ...(kind === "create" ? { kind, expectedRevision: 0 } : { kind, expectedRevision: req.expectedRevision }),
          prompt: req.prompt,
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 120 * 60_000).toISOString(),
        },
      });
    }
    if (!host.codingSessionFactory) {
      throw new Error("未配置 AI 引擎：请在设置中连接本机 Codex 或填写模型 API Key。");
    }

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const existingSnap =
      sync && sync.previewRev !== null
        ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ?? undefined)
        : undefined;
    const currentBase = host.resolveCurrentSourceRev(ctx);
    const sealedConstraints = await readDesignConstraintsFromSourceRev(ctx.store, currentBase.sourceRev);
    const originalCreateRequest = req.originalPrompt ?? initialApproved?.plan.prompt ?? req.prompt;
    const preparedPrompt = ctx.project.preparedOriginal && currentBase.revision === 0 &&
      sealedConstraints?.creatorRequest === originalCreateRequest ? sealedConstraints.firstPlayablePrompt : undefined;
    const turnPrompt = initialApproved?.plan.prompt ?? preparedPrompt ?? req.prompt;
    const artDirectionHint = formatArtDirectionHint(sealedConstraints?.artDirection);
    const isInitialCreate = req.expectedRevision === 0;
    const skillResolveOpts: ResolveInvokedSkillsOptions = {
      ...(artDirectionHint ? { artDirectionHint } : {}),
      ...(preparedPrompt && !initialApproved ? { creatorPrompt: originalCreateRequest } : {}),
      turnKind: req.resumeFailureContext ? "repair" : isInitialCreate ? "create" : "edit",
      toolSurface,
    };
    let skills = await host.listSkillsForProject(ctx);
    let invoked = resolveInvokedSkills(
      turnPrompt,
      skills,
      resolveInitialTurnProject(ctx.project, currentBase.revision, turnPrompt, artDirectionHint),
      skillResolveOpts,
    );
    if (initialApproved && initialApproved.invokedSkillsFingerprint !== invoked.fingerprint) {
      throw new PlanStaleError();
    }
    const revisionMatches = sync !== null && (sync.previewRev ?? 0) === req.expectedRevision;
    const casMatches = sync !== null && sync.casVersion === req.expectedCasVersion;
    abortController.signal.throwIfAborted();
    if (
      revisionMatches &&
      casMatches &&
      !ctx.project.preparedOriginal &&
      ctx.project.skeletonId === "blank" &&
      (ctx.project.engineId === "three-3d" || ctx.project.engineId === "godot-4") &&
      !ctx.project.lookPreset &&
      !ctx.project.sceneAuditPolicy &&
      sync?.previewRev === null &&
      originalCreateRequest.trim().length > 0
    ) {
      await bindInitialBlankProjectPolicyForTurnOp(
        host,
        ctx,
        originalCreateRequest,
        artDirectionHint,
        { expectedCasVersion: req.expectedCasVersion, signal: abortController.signal },
      );
      invoked = resolveInvokedSkills(
        turnPrompt,
        skills,
        ctx.project,
        skillResolveOpts,
      );
    }

    const prepareOriginalClock = consumePrepareOriginalClock(
      ctx.project.projectId,
      ctx.project.createdAt,
      ctx.project.preparedOriginal,
      req.expectedRevision,
      agentAcceptedWallMs,
    );
    const evidenceCache = createInTurnEvidenceCache();
    const turnPlaySessionIds = new Set<string>();
    const playSessionLifetime = new AbortController();
    const pendingCandidatePlaytests = new Set<ReturnType<typeof playtestCandidateWorkspaceOp>>();
    let interactiveOrder = 0;
    let activeWatcher: LiveGrowthWatcher | null = null;
    let activeLiveCandidateKey: string | undefined = turnToken;
    const retainCandidate = (workspaceDir: string | undefined) => {
      const watcher = activeWatcher;
      if (!watcher || !turnToken || !sync || !workspaceDir || workspaceDir === ctx.canonicalWorkspaceDir) {
        return undefined;
      }
      const order = ++interactiveOrder;
      return (candidate: BuiltInteractiveCandidate) => watcher === activeWatcher && host.offerInteractiveCandidate(ctx, {
        ...candidate, order, turnToken, casVersion: currentBase.casVersion, workerEpoch: sync.workerEpoch,
      });
    };
    const milestoneCounter = { value: 0 };
    const lastGoodDigestRef = { value: null as string | null };
    const pendingPlaySessionActions = new Set<Promise<StudioPlaySessionActionResult>>();
    const cleanupTurnPlaySessions = async () => {
      playSessionLifetime.abort();
      await Promise.allSettled([...pendingPlaySessionActions, ...pendingCandidatePlaytests]);
      const ids = [...turnPlaySessionIds];
      turnPlaySessionIds.clear();
      const manager = host.getPlaySessionManager();
      await Promise.allSettled(ids.map((id) => manager?.close({ sessionId: id })));
      await Promise.allSettled(ids.map((id) => host.cleanupPlaySessionTmpDir(id)));
      await Promise.allSettled([...host.playSessionTmpPendingCleanup]);
    };
    const onAbortPlaySessions = () => {
      activeWatcher?.fence();
      if (activeLiveCandidateKey) host.discardInteractiveCandidate(activeLiveCandidateKey);
      if (turnToken && turnToken !== activeLiveCandidateKey) host.discardInteractiveCandidate(turnToken);
      void cleanupTurnPlaySessions();
    };
    abortController.signal.addEventListener("abort", onAbortPlaySessions, { once: true });
    const artwork = preparedPrompt && sealedConstraints && revisionMatches && casMatches
      ? startDirectorArtwork({ host, ctx, constraints: sealedConstraints, turnToken, signal: abortController.signal })
      : undefined;
    const preparePreviewSnapshot = currentBase.revision === 0
      ? async (workspaceDir: string) => {
          await artwork?.apply(workspaceDir);
          await removeUnapprovedInitialLocks(workspaceDir, sealedConstraints, req.authorizedRuleChangeIds);
        }
      : artwork?.apply;
    try {
      const session = await host.codingSessionFactory!({
        project: ctx.project,
        workspaceDir: ctx.canonicalWorkspaceDir,
        toolSurface,
        ...(turnToken ? { turnToken } : {}),
        ...(existingSnap ? { initialSnapshot: existingSnap } : {}),
        ...(host.simulateGame ? {
          simulateGame: (opts: SimulateGameRequest) => simulateCandidateWorkspaceOp(host, {
            ...opts,
            signal: opts.signal ? AbortSignal.any([opts.signal, abortController.signal]) : abortController.signal,
          }),
        } : {}),
        playtestCandidate: async (opts) => {
          const watcher = activeWatcher;
          const release = watcher?.prioritizeVerification();
          const retainBootedCandidate = retainCandidate(opts?.candidateWorkspaceDir);
          const pending = playtestCandidateWorkspaceOp(host, {
            candidateWorkspaceDir: opts?.candidateWorkspaceDir ?? ctx.canonicalWorkspaceDir,
            ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
            ...(opts?.sceneId ? { sceneId: opts.sceneId } : {}),
            ...(opts?.viewports ? { viewports: opts.viewports } : {}),
            ...(turnToken ? { turnToken } : {}),
            trustedCreatorRequest: sealedConstraints?.creatorRequest ?? originalCreateRequest,
            ...(initialApproved?.plan.directorSpec?.verificationChecklist?.length
              ? { approvedDirectorChecklist: initialApproved.plan.directorSpec.verificationChecklist }
              : {}),
            signal: AbortSignal.any([playSessionLifetime.signal, abortController.signal, ...(opts?.signal ? [opts.signal] : [])]),
            ...(preparePreviewSnapshot ? { prepareSnapshot: preparePreviewSnapshot } : {}),
            ...(retainBootedCandidate ? { retainBootedCandidate } : {}),
            onVerifiedEvidence: (verified) => evidenceCache.recordVerifiedEvidence(verified),
          }).finally(release);
          pendingCandidatePlaytests.add(pending);
          const result = await pending.finally(() => { pendingCandidatePlaytests.delete(pending); });
          if (result.screenshotDataUrls.length > 0) {
            watcher?.recordPlaytestScreenshots({
              source: "playtest_candidate",
              screenshotDataUrls: result.screenshotDataUrls,
              passed: result.ok && result.promotable,
              passedCount: result.passedCount,
              totalCount: result.totalCount,
            });
          }
          return result;
        },
        playSession: (args) => {
          const watcher = activeWatcher;
          const release = args.action === "open" ? watcher?.prioritizeVerification() : undefined;
          const onCandidate = args.action === "open" ? retainCandidate(args.candidateWorkspaceDir) : undefined;
          const pending = host.handlePlaySessionAction(
            {
              ...args,
              ...(args.action === "open"
                ? { candidateWorkspaceDir: args.candidateWorkspaceDir ?? ctx.canonicalWorkspaceDir }
                : {}),
            },
            {
              sessionIds: turnPlaySessionIds,
              signal: playSessionLifetime.signal,
              ...(preparePreviewSnapshot ? { beforeBuild: preparePreviewSnapshot } : {}),
              ...(onCandidate ? { onCandidate } : {}),
            },
          ).then((result) => {
            if (
              result.ok &&
              (args.action === "open" || args.action === "capture") &&
              result.screenshotDataUrls &&
              result.screenshotDataUrls.length > 0
            ) {
              watcher?.recordPlaytestScreenshots({
                source: "play_session",
                screenshotDataUrls: result.screenshotDataUrls,
                passed: !result.consoleErrors?.length && !result.pageErrors?.length,
                ...(result.viewport ? { viewport: result.viewport } : {}),
              });
            }
            return result;
          }).finally(release);
          pendingPlaySessionActions.add(pending);
          return pending.finally(() => { pendingPlaySessionActions.delete(pending); });
        },
      });
      const wrappedSession: CodingSession = {
        adapterKind: session.adapterKind,
        async run(input, onEvent) {
          activeWatcher?.fence();
          const attemptWorkDir = input.workspaceDir;
          const liveCandidateKey = turnToken ?? input.attemptId;
          activeLiveCandidateKey = liveCandidateKey;
          const canTrackAttemptWork =
            Boolean(attemptWorkDir) && attemptWorkDir !== ctx.canonicalWorkspaceDir;
          const watcher = canTrackAttemptWork
            ? new LiveGrowthWatcher({
                host,
                ctx,
                workspaceDir: attemptWorkDir,
                attemptId: input.attemptId,
                expectedRevision: req.expectedRevision,
                ...(turnToken ? { turnToken } : {}),
                agentAcceptedAtMs,
                agentAcceptedWallMs,
                ...(prepareOriginalClock ? { prepareOriginalClock } : {}),
                onFirstPlayableTimelineUpdate: recordFirstPlayableTimeline,
                ...(preparePreviewSnapshot ? { prepareSnapshot: preparePreviewSnapshot } : {}),
                ...(sync
                  ? {
                      baseSync: { casVersion: currentBase.casVersion, workerEpoch: sync.workerEpoch },
                      beginCandidate: () => {
                        const order = ++interactiveOrder;
                        return (candidate) => host.retainInteractiveCandidate(ctx, {
                          ...candidate,
                          order,
                          turnToken: liveCandidateKey,
                          casVersion: currentBase.casVersion,
                          workerEpoch: sync.workerEpoch,
                          emitPreviewReady: false,
                        });
                      },
                    }
                  : {}),
                signal: input.signal
                  ? AbortSignal.any([input.signal, abortController.signal])
                  : abortController.signal,
                milestoneCounter,
                lastGoodDigestRef,
              })
            : null;
          activeWatcher = watcher;
          const onInputAbort = () => {
            watcher?.fence();
            host.discardInteractiveCandidate(liveCandidateKey);
          };
          input.signal?.addEventListener("abort", onInputAbort, { once: true });
          const unregisterFence = watcher ? host.registerTurnFence(() => watcher.fence()) : undefined;
          const unregisterMedia = watcher && turnToken ? host.registerTurnMedia(ctx, turnToken, watcher.media) : undefined;
          try {
            await watcher?.start();
            return await session.run(input, (event) => {
              onEvent?.(event);
              try {
                watcher?.handleRuntimeEvent(event);
              } catch {
                // Isolate live-growth observer failures from provider stream forwarding
              }
            });
          } finally {
            watcher?.fence();
            unregisterFence?.();
            unregisterMedia?.();
            input.signal?.removeEventListener("abort", onInputAbort);
            if (activeWatcher === watcher) activeWatcher = null;
            await watcher?.stop();
          }
        },
        cancel: (attemptId) => {
          activeWatcher?.fence();
          if (activeLiveCandidateKey) host.discardInteractiveCandidate(activeLiveCandidateKey);
          return session.cancel(attemptId);
        },
        awaitSettled: (attemptId) => {
          activeWatcher?.fence();
          return session.awaitSettled(attemptId);
        },
        exportSnapshot: () => session.exportSnapshot(),
        restore: (snapshot) => session.restore(snapshot),
      };
      if (initialApproved) {
        skills = await host.listSkillsForProject(ctx);
        const rechecked = resolveInvokedSkills(
          turnPrompt,
          skills,
          ctx.project,
          skillResolveOpts,
        );
        if (rechecked.fingerprint !== initialApproved.invokedSkillsFingerprint) throw new PlanStaleError();
        invoked = rechecked;
      }
      abortController.signal.throwIfAborted();
      host.assertNotClosing(ctx);
      const approved = req.approvedPlanId ? requireApprovedPlanOp(host, ctx, req) : undefined;
      const selectedObject = approved ? approved.selectedObject : req.selectedObject;
      const approvedPlanContext = approved
        ? [
            "Implement this creator-approved plan.",
            approved.plan.title,
            approved.plan.summary,
            formatDirectorSpecPromptBlock(approved.plan.directorSpec),
            ...approved.plan.steps.map((step, index) => `${index + 1}. ${step.title} — ${step.detail}`),
            formatQuestionnaireAnswers(approved.questionnaireAnswers, approved.questionnaireQuestions),
          ].filter(Boolean).join("\n")
        : undefined;
      const workerEpoch = ctx.ledger.getProjectSyncState(ctx.project.projectId)!.workerEpoch;
      const res = await host.runOrchestratedTurn({
        ctx,
        kind: isInitialCreate ? "create" : "edit",
        turnToken,
        abortController,
        sessionOverride: wrappedSession,
        recordVisibleChat: true,
        ...(req.originalPrompt ? { visibleUserPrompt: req.originalPrompt } : {}),
        ...(req.effortMode ? { effortMode: req.effortMode } : {}),
        ...(req.verificationTrack ? { verificationTrack: req.verificationTrack } : {}),
        toolSurface,
        tryReuseVerifiedEvidence: (reuseReq) => evidenceCache.tryReuseVerifiedEvidence(reuseReq),
        ...(isInitialCreate && ctx.project.skeletonId === "blank" && ctx.project.archetypeId
          ? { originalRequest: originalCreateRequest } : {}),
        skills: toCodingSkills(skills),
        ...(invoked.block || artwork || preparedPrompt ? { extraSystemPromptBlocks: [
          invoked.block,
          preparedPrompt
            ? toolSurface === "unified"
              ? 'Once a small complete gameplay loop runs, use pressmake_verify (action: "play_session", sessionAction: "open") before adding optional polish. After opening, use real controls to exercise the primary action and restart. This makes the same build available for the creator to try.'
              : 'Once a small complete gameplay loop runs, use pressmake_play_session (action: "open") before adding optional polish. After opening, use real controls to exercise the primary action and restart. This makes the same build available for the creator to try.'
            : undefined,
          artwork?.guidance,
        ].filter(
          (block): block is string => Boolean(block),
        ) } : {}),
        ...(artwork ? { applyReadyDirectorArtwork: artwork.apply } : {}),
        ...(approvedPlanContext ? { approvedPlanContext } : {}),
        ...(req.approvedPlanId ? { consumePlanId: req.approvedPlanId } : {}),
        ...(req.authorizedRuleChangeIds ? { authorizedRuleChangeIds: req.authorizedRuleChangeIds } : {}),
        ...(req.stageScreenshotDataUrl ? { stageScreenshotDataUrl: req.stageScreenshotDataUrl } : {}),
        ...(req.userAttachments?.length ? { userAttachments: req.userAttachments } : {}),
        ...(req.resumeFromCandidateSourceRev
          ? { resumeFromCandidateSourceRev: req.resumeFromCandidateSourceRev }
          : {}),
        ...(req.resumeCandidateBaseline ? { resumeCandidateBaseline: req.resumeCandidateBaseline } : {}),
        ...(req.resumeFailureContext ? { resumeFailureContext: req.resumeFailureContext } : {}),
        maxAiRepairRounds: Math.min(2, req.maxAiRepairRounds ?? 2),
        command: isInitialCreate
          ? {
              commandId: `studio-agent-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: 0,
              expectedCasVersion: req.expectedCasVersion,
              workerEpoch,
              kind: "create",
              prompt: turnPrompt,
              ...(req.verificationTrack ? { verificationTrack: req.verificationTrack } : {}),
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 120 * 60_000).toISOString(),
            }
          : {
              commandId: `studio-agent-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: req.expectedRevision,
              expectedCasVersion: req.expectedCasVersion,
              workerEpoch,
              kind: "edit",
              prompt: turnPrompt,
              ...(selectedObject ? { selectedObject } : {}),
              ...(req.verificationTrack ? { verificationTrack: req.verificationTrack } : {}),
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 120 * 60_000).toISOString(),
            },
      }).catch((err) => {
        if (approved && err instanceof LedgerConflictError) throw new PlanStaleError();
        throw err;
      });
      recordVerifiedInlineImages(host, res.generatedImages);
      return res;
    } finally {
      abortController.signal.removeEventListener("abort", onAbortPlaySessions);
      artwork?.close();
      await cleanupTurnPlaySessions();
      await evidenceCache.cleanup();
    }
  });
}
