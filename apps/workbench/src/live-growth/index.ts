import {
  RevisionEvidenceCache,
  auditedActionEvidenceFrames,
  selectPlayableEvidenceFrames,
} from "../evidence.js";
import type {
  PreviewSessionInfo,
  RevisionEvidenceResponse,
  SequencedStudioEvent,
  StudioProjectSnapshot,
} from "../types.js";
import {
  LiveGrowthOverlay,
  type AuditionAudioHandle,
} from "./live-growth-overlay.js";
import {
  LiveGrowthStateStore,
  shouldDeferLiveAutoSwap,
  type LiveGrowthBubbleItem,
} from "./live-growth-state.js";
import { MilestoneTimelineView } from "./milestone-timeline.js";
import {
  isSafeAudioDataUrl,
  isSafeImageDataUrl,
  parseLiveGrowthEvent,
  type LiveGrowthController,
} from "./types.js";

export * from "./types.js";
export * from "./live-growth-state.js";
export * from "./live-growth-overlay.js";
export * from "./milestone-timeline.js";

export interface LiveGrowthMountCandidateOptions {
  captureFreeze: boolean;
  muted: boolean;
  isLiveGrowth: true;
}

export interface LiveGrowthControllerDeps {
  hudContainer: HTMLElement;
  bubblesContainer: HTMLElement;
  timelineContainer: HTMLElement;
  getSnapshot: () => StudioProjectSnapshot | null;
  getMountedPreview: () => PreviewSessionInfo | null;
  getActiveTurnToken: () => string | null;
  getActiveTab?: () => string;
  getStageFrame?: () => unknown;
  isAnnotatorOpen?: () => boolean;
  isStageRecording?: () => boolean;
  isAbComparing?: () => boolean;
  isTuningActive?: () => boolean;
  isPickModeActive?: () => boolean;
  isWriteRunning: () => boolean;
  isProjectSwitching: () => boolean;
  setPreviewMuted: (muted: boolean) => boolean | void;
  onMountLiveCandidate: (
    candidateId: string,
    opts: LiveGrowthMountCandidateOptions,
  ) => Promise<PreviewSessionInfo | null | void>;
  onMountRevision: (revision: number, snap: StudioProjectSnapshot) => Promise<void> | void;
  onStartAbCompare: (revA: number, revB: number) => Promise<void> | void;
  onRollbackToRevision: (revision: number, snap: StudioProjectSnapshot) => Promise<void> | void;
  onCaptureThumbnail?: () => Promise<string | undefined>;
  readWorkspaceMediaAsset?: (req: {
    projectId: string;
    projectSessionId: string;
    relPath: string;
    turnToken?: string;
  }) => Promise<{ dataUrl?: string }>;
  getRevisionEvidence?: (req: {
    projectId: string;
    projectSessionId: string;
    revision: number;
  }) => Promise<RevisionEvidenceResponse>;
  onChromeUpdated?: () => void;
  createAudio?: (src: string) => AuditionAudioHandle;
  captureThumbnailDelayMs?: number;
}

function pickBestRevisionThumbnail(payload: RevisionEvidenceResponse | null | undefined): string | null {
  if (!payload) return null;
  const audited = auditedActionEvidenceFrames(payload);
  for (const frame of audited) {
    if (isSafeImageDataUrl(frame.dataUrl)) return frame.dataUrl.trim();
  }
  const playable = selectPlayableEvidenceFrames(payload.frames);
  for (const frame of playable) {
    if (isSafeImageDataUrl(frame.dataUrl)) return frame.dataUrl.trim();
  }
  for (const frame of payload.frames) {
    if (isSafeImageDataUrl(frame.dataUrl)) return frame.dataUrl.trim();
  }
  return null;
}

export function createLiveGrowthController(deps: LiveGrowthControllerDeps): LiveGrowthController {
  const store = new LiveGrowthStateStore();
  let mountSeq = 0;
  let captureTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const evidenceCache = new RevisionEvidenceCache(() => {
    // Cache evictions do not need to clear already-rendered small strip thumbnails.
  });

  const clearCaptureTimer = () => {
    if (captureTimer !== null) {
      clearTimeout(captureTimer);
      captureTimer = null;
    }
  };

  const resolveBubbleAudioUrl = async (item: LiveGrowthBubbleItem): Promise<string | null> => {
    if (isSafeAudioDataUrl(item.resolvedAudioDataUrl)) return item.resolvedAudioDataUrl.trim();
    if (isSafeAudioDataUrl(item.payload.audioDataUrl)) return item.payload.audioDataUrl.trim();
    const relPath = item.payload.relPath;
    const snap = deps.getSnapshot();
    if (!relPath || !snap || !deps.readWorkspaceMediaAsset) return null;
    const turnToken = item.turnToken ?? deps.getActiveTurnToken() ?? undefined;
    const res = await deps.readWorkspaceMediaAsset({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      relPath,
      ...(turnToken ? { turnToken } : {}),
    });
    return isSafeAudioDataUrl(res?.dataUrl) ? res.dataUrl.trim() : null;
  };

  const shouldDeferAutoSwap = (): boolean => {
    const doc = typeof document !== "undefined" ? document : undefined;
    const activeTab = deps.getActiveTab?.();
    const stageFrame = deps.getStageFrame?.();
    return shouldDeferLiveAutoSwap({
      hasMountedPreview: Boolean(deps.getMountedPreview()),
      ...(activeTab !== undefined ? { activeTab } : {}),
      ...(stageFrame !== undefined ? { stageFrame } : {}),
      ...(doc ? { activeElement: doc.activeElement, pointerLockElement: doc.pointerLockElement } : {}),
      isAnnotating: Boolean(deps.isAnnotatorOpen?.()),
      isRecording: Boolean(deps.isStageRecording?.()),
      isAbComparing: Boolean(deps.isAbComparing?.()),
      isTuningActive: Boolean(deps.isTuningActive?.()),
      isPickMode: Boolean(deps.isPickModeActive?.()),
    });
  };

  const applyPendingCandidate = (): boolean => {
    if (disposed) return false;
    const pending = store.consumePendingCandidate();
    if (!pending) return false;
    overlay.renderHud();
    triggerCandidateMount(pending.candidateId, {
      muted: store.isAutoMuted(),
      needsThumbnailCapture: pending.needsThumbnailCapture,
      ...(pending.artifactDigestHex ? { artifactDigestHex: pending.artifactDigestHex } : {}),
    });
    return true;
  };

  const overlay = new LiveGrowthOverlay({
    hudContainer: deps.hudContainer,
    bubblesContainer: deps.bubblesContainer,
    store,
    onToggleMute: () => {
      const nextMuted = store.toggleAutoMuted();
      deps.setPreviewMuted(nextMuted);
      overlay.renderHud();
    },
    onApplyPendingCandidate: () => {
      applyPendingCandidate();
    },
    resolveBubbleAudioUrl,
    ...(deps.createAudio ? { createAudio: deps.createAudio } : {}),
  });

  const triggerCandidateMount = (
    candidateId: string,
    opts: { muted: boolean; needsThumbnailCapture: boolean; artifactDigestHex?: string },
  ): void => {
    const reqSeq = ++mountSeq;
    const sessionId = deps.getSnapshot()?.projectSessionId ?? store.getSnapshot().projectSessionId;
    clearCaptureTimer();
    void Promise.resolve(
      deps.onMountLiveCandidate(candidateId, {
        captureFreeze: true,
        muted: opts.muted,
        isLiveGrowth: true,
      }),
    )
      .then((mountedPreview) => {
        if (disposed || reqSeq !== mountSeq) return;
        const currentSession = deps.getSnapshot()?.projectSessionId ?? store.getSnapshot().projectSessionId;
        if (sessionId && currentSession !== sessionId) return;
        if (mountedPreview === null) return;

        store.setCandidateMounted(candidateId);
        overlay.renderHud();
        timeline.render();
        deps.onChromeUpdated?.();

        if (opts.needsThumbnailCapture && deps.onCaptureThumbnail) {
          const delayMs = deps.captureThumbnailDelayMs ?? 220;
          const runCapture = () => {
            captureTimer = null;
            if (disposed || reqSeq !== mountSeq) return;
            const liveMounted = deps.getMountedPreview();
            if (
              liveMounted &&
              ((liveMounted.candidateId && liveMounted.candidateId !== candidateId) ||
                (opts.artifactDigestHex &&
                  liveMounted.artifactDigestHex &&
                  liveMounted.artifactDigestHex !== opts.artifactDigestHex))
            ) {
              return;
            }
            void deps
              .onCaptureThumbnail?.()
              .then((thumb) => {
                if (disposed || reqSeq !== mountSeq || !thumb) return;
                const liveSession = deps.getSnapshot()?.projectSessionId ?? store.getSnapshot().projectSessionId;
                if (sessionId && liveSession !== sessionId) return;
                const postMounted = deps.getMountedPreview();
                if (
                  postMounted &&
                  ((postMounted.candidateId && postMounted.candidateId !== candidateId) ||
                    (opts.artifactDigestHex &&
                      postMounted.artifactDigestHex &&
                      postMounted.artifactDigestHex !== opts.artifactDigestHex))
                ) {
                  return;
                }
                if (store.setCandidateThumbnail(candidateId, thumb)) {
                  timeline.render();
                }
              })
              .catch(() => {
                // Best-effort thumbnail capture never disrupts live playback.
              });
          };
          if (delayMs <= 0) {
            runCapture();
          } else {
            captureTimer = setTimeout(runCapture, delayMs);
          }
        }
      })
      .catch(() => {
        // Keep last-known-good build visible with zero error popups.
      });
  };

  const requestRevisionThumbnail = (revision: number): void => {
    const snap = deps.getSnapshot();
    const getEvidence = deps.getRevisionEvidence;
    if (!snap || !getEvidence) return;
    const sessionId = snap.projectSessionId;
    const projectId = snap.project.projectId;
    const existing = store.getRevisionThumbnail(sessionId, revision);
    if (existing) return;

    void evidenceCache
      .load(sessionId, revision, () => getEvidence({ projectId, projectSessionId: sessionId, revision }))
      .then((payload) => {
        if (disposed) return;
        const currentSnap = deps.getSnapshot();
        if (!currentSnap || currentSnap.projectSessionId !== sessionId) return;
        const thumb = pickBestRevisionThumbnail(payload);
        if (thumb && store.setRevisionThumbnail(sessionId, revision, thumb)) {
          timeline.render();
        }
      })
      .catch(() => {
        // Ignore missing or unavailable evidence frames quietly.
      });
  };

  const timeline = new MilestoneTimelineView({
    container: deps.timelineContainer,
    store,
    isWriteRunning: deps.isWriteRunning,
    isProjectSwitching: deps.isProjectSwitching,
    getCurrentHeadRevision: () => deps.getSnapshot()?.pointers.previewRev ?? null,
    canCompareRevisions: () => {
      const snap = deps.getSnapshot();
      return Boolean(snap && snap.revisions.length >= 2);
    },
    onSelectLiveCandidate: (candidateId) => {
      const entry = store.getSnapshot().inTurnMilestones.find((m) => m.candidateId === candidateId);
      triggerCandidateMount(candidateId, {
        muted: store.isAutoMuted(),
        needsThumbnailCapture: !entry?.thumbnailDataUrl,
        ...(entry?.artifactDigestHex ? { artifactDigestHex: entry.artifactDigestHex } : {}),
      });
    },
    onMountRevision: (revision) => {
      const snap = deps.getSnapshot();
      if (!snap) return;
      void deps.onMountRevision(revision, snap);
    },
    onStartAbCompare: (revA, revB) => {
      void deps.onStartAbCompare(revA, revB);
    },
    onRollbackToRevision: (revision) => {
      const snap = deps.getSnapshot();
      if (!snap) return;
      void deps.onRollbackToRevision(revision, snap);
    },
    onRequestRevisionThumbnail: requestRevisionThumbnail,
  });

  function renderAll(): void {
    if (disposed) return;
    overlay.render();
    timeline.render();
  }

  return {
    beginTurn(turnToken, projectSessionId) {
      if (disposed) return;
      clearCaptureTimer();
      overlay.stopAudio();
      timeline.closePopover();
      store.beginTurn(turnToken, projectSessionId);
      renderAll();
      deps.onChromeUpdated?.();
    },

    handleStudioEvent(seqEv: SequencedStudioEvent): boolean {
      if (disposed) return false;
      const parsed = parseLiveGrowthEvent(seqEv.event);
      if (!parsed) return false;

      const activeTurnToken = deps.getActiveTurnToken();
      if (seqEv.turnToken && activeTurnToken && seqEv.turnToken !== activeTurnToken) {
        return true;
      }

      const deferAutoSwap = parsed.type === "live_preview_updated" ? shouldDeferAutoSwap() : false;
      const result = store.handleEvent(parsed, {
        projectSessionId: seqEv.projectSessionId,
        ...(seqEv.turnToken ? { turnToken: seqEv.turnToken } : {}),
        deferAutoSwap,
      });
      if (!result.handled) return true;

      renderAll();
      if (result.autoMountCandidate) {
        triggerCandidateMount(result.autoMountCandidate.candidateId, {
          muted: result.autoMountCandidate.muted,
          needsThumbnailCapture: result.autoMountCandidate.needsThumbnailCapture,
          ...(result.autoMountCandidate.artifactDigestHex
            ? { artifactDigestHex: result.autoMountCandidate.artifactDigestHex }
            : {}),
        });
      }
      return true;
    },

    handleCandidatePreviewReady(
      candidateId: string,
      artifactDigestHex?: string,
      turnToken?: string,
    ): boolean {
      if (disposed || !candidateId) return false;
      const activeTurnToken = deps.getActiveTurnToken();
      if (turnToken && activeTurnToken && turnToken !== activeTurnToken) {
        return false;
      }
      const mounted = deps.getMountedPreview();
      if (
        mounted &&
        (mounted.candidateId === candidateId ||
          (artifactDigestHex && mounted.artifactDigestHex === artifactDigestHex))
      ) {
        store.handleCandidatePreviewReady({
          candidateId,
          ...(artifactDigestHex ? { artifactDigestHex } : {}),
          ...(turnToken ? { turnToken } : {}),
          deferAutoSwap: true,
        });
        renderAll();
        return true;
      }
      const result = store.handleCandidatePreviewReady({
        candidateId,
        ...(artifactDigestHex ? { artifactDigestHex } : {}),
        ...(turnToken ? { turnToken } : {}),
        deferAutoSwap: shouldDeferAutoSwap(),
      });
      if (!result.handled) return false;
      renderAll();
      if (result.autoMountCandidate) {
        triggerCandidateMount(result.autoMountCandidate.candidateId, {
          muted: result.autoMountCandidate.muted,
          needsThumbnailCapture: result.autoMountCandidate.needsThumbnailCapture,
          ...(result.autoMountCandidate.artifactDigestHex
            ? { artifactDigestHex: result.autoMountCandidate.artifactDigestHex }
            : {}),
        });
      }
      return true;
    },

    handleMuteAck(ack: { muted: boolean; awaitingGesture: boolean }): void {
      if (disposed) return;
      const changed = store.setMuteAwaitingGesture(!ack.muted && ack.awaitingGesture);
      if (changed) {
        overlay.renderHud();
      }
    },

    applyPendingCandidate,

    finishTurn(outcome, snapshot, mountedPreview) {
      if (disposed) return;
      mountSeq += 1;
      clearCaptureTimer();
      overlay.stopAudio();
      timeline.closePopover();
      store.finishTurn(outcome, snapshot, mountedPreview ?? deps.getMountedPreview());
      renderAll();
      deps.onChromeUpdated?.();
    },

    syncProjectSnapshot(snapshot, mountedPreview) {
      if (disposed) return;
      const prevSession = store.getSnapshot().projectSessionId;
      const nextSession = snapshot?.projectSessionId ?? null;
      if (prevSession !== nextSession) {
        mountSeq += 1;
        clearCaptureTimer();
        overlay.stopAudio();
        evidenceCache.clear();
        timeline.resetEvidenceRequests();
      }
      const changed = store.syncCommittedRevisions(snapshot, mountedPreview ?? deps.getMountedPreview());
      if (changed || prevSession !== nextSession) {
        renderAll();
      }
    },

    resetForProjectSwitch(nextProjectSessionId = null) {
      if (disposed) return;
      mountSeq += 1;
      clearCaptureTimer();
      overlay.stopAudio();
      evidenceCache.clear();
      timeline.resetEvidenceRequests();
      store.resetForProjectSwitch(nextProjectSessionId);
      renderAll();
      deps.onChromeUpdated?.();
    },

    isAutoMuted() {
      return store.isAutoMuted();
    },

    setAutoMuted(muted) {
      const next = store.setAutoMuted(muted, true);
      deps.setPreviewMuted(next);
      overlay.renderHud();
    },

    isSuppressingDraftBar(mountedPreview) {
      const snap = store.getSnapshot();
      return snap.turnActive || store.isLiveGrowthDraftActive(mountedPreview);
    },

    hasLivePreview() {
      const snap = store.getSnapshot();
      return Boolean(snap.activeLiveCandidateId || snap.latestCandidateId);
    },

    hasMilestoneCandidate(candidateId) {
      return store.hasMilestoneCandidate(candidateId);
    },

    hasSeenCandidate(candidateId, artifactDigestHex) {
      return store.hasSeenCandidate(candidateId, artifactDigestHex);
    },

    closeMilestonePopover() {
      return timeline.closePopover();
    },

    dispose() {
      disposed = true;
      mountSeq += 1;
      clearCaptureTimer();
      evidenceCache.clear();
      overlay.dispose();
      timeline.dispose();
    },
  };
}
