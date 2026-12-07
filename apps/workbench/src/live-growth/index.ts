import type {
  PreviewSessionInfo,
  SequencedStudioEvent,
  StudioProjectSnapshot,
} from "../types.js";
import type { LiveGrowthMediaRef } from "@pressmake/protocol";
import {
  LiveGrowthOverlay,
  type AuditionAudioHandle,
} from "./live-growth-overlay.js";
import {
  LiveGrowthStateStore,
  shouldDeferLiveAutoSwap,
  type LiveGrowthBubbleItem,
  type PendingLiveCandidate,
} from "./live-growth-state.js";
import { MilestoneTimelineView } from "./milestone-timeline.js";
import {
  isSafeAudioDataUrl,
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
  canSwap: () => boolean;
  signal: AbortSignal;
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
  isProjectSwitching: () => boolean;
  setPreviewMuted: (muted: boolean) => boolean | void;
  isPreviewMuted?: () => boolean;
  onMountLiveCandidate: (
    candidateId: string,
    opts: LiveGrowthMountCandidateOptions,
  ) => Promise<PreviewSessionInfo | null | void>;
  onCaptureThumbnail?: () => Promise<string | undefined>;
  readWorkspaceMediaAsset?: (req: {
    projectId: string;
    projectSessionId: string;
    relPath: string;
    turnToken?: string;
    mediaRef?: LiveGrowthMediaRef;
  }) => Promise<{ dataUrl?: string }>;
  onChromeUpdated?: () => void;
  createAudio?: (src: string) => AuditionAudioHandle;
  captureThumbnailDelayMs?: number;
}

export function createLiveGrowthController(deps: LiveGrowthControllerDeps): LiveGrowthController {
  const store = new LiveGrowthStateStore();
  let mountSeq = 0;
  let inFlightMount: AbortController | null = null;
  let applyWhenUnlocked = false;
  let auditionPreview: { preview: PreviewSessionInfo; muted: boolean } | null = null;
  let captureTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearCaptureTimer = () => {
    if (captureTimer !== null) {
      clearTimeout(captureTimer);
      captureTimer = null;
    }
  };

  const resolveBubbleAudioUrl = async (item: LiveGrowthBubbleItem): Promise<string | null> => {
    if (isSafeAudioDataUrl(item.resolvedAudioDataUrl)) return item.resolvedAudioDataUrl.trim();
    if (isSafeAudioDataUrl(item.payload.audioDataUrl)) return item.payload.audioDataUrl.trim();
    const { relPath, mediaRef } = item.payload;
    const snap = deps.getSnapshot();
    const turnToken = item.turnToken;
    if (!relPath || !mediaRef || !snap || !deps.readWorkspaceMediaAsset ||
        !turnToken || turnToken !== store.getSnapshot().activeTurnToken ||
        turnToken !== deps.getActiveTurnToken() || snap.projectSessionId !== store.getSnapshot().projectSessionId) return null;
    const res = await deps.readWorkspaceMediaAsset({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      relPath,
      turnToken,
      mediaRef,
    });
    return isSafeAudioDataUrl(res?.dataUrl) ? res.dataUrl.trim() : null;
  };

  const shouldDeferAutoSwap = (): boolean => {
    if (deps.isProjectSwitching() || inFlightMount) return true;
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

  const canManuallySwap = (): boolean => {
    const activeTab = deps.getActiveTab?.();
    return !deps.isProjectSwitching() && (!activeTab || activeTab === "game") &&
      !deps.isAnnotatorOpen?.() && !deps.isStageRecording?.() && !deps.isAbComparing?.() && !deps.isPickModeActive?.();
  };

  const cancelMount = (): void => {
    mountSeq += 1;
    applyWhenUnlocked = false;
    inFlightMount?.abort();
    inFlightMount = null;
    clearCaptureTimer();
  };

  const applyPendingCandidate = (): boolean => {
    if (disposed || !canManuallySwap()) return false;
    if (inFlightMount) {
      if (!store.getSnapshot().pendingCandidate) return false;
      applyWhenUnlocked = true;
      inFlightMount.abort();
      return true;
    }
    const pending = store.consumePendingCandidate();
    if (!pending) return false;
    overlay.renderHud();
    triggerCandidateMount(pending.candidateId, {
      muted: store.isAutoMuted(),
      needsThumbnailCapture: pending.needsThumbnailCapture,
      manual: true,
      retry: pending,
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
      if (!auditionPreview && store.isLiveGrowthDraftActive(deps.getMountedPreview())) deps.setPreviewMuted(nextMuted);
      overlay.renderHud();
    },
    onApplyPendingCandidate: () => {
      applyPendingCandidate();
    },
    resolveBubbleAudioUrl,
    onAuditionChange: (playing) => {
      if (playing) {
        const preview = deps.getMountedPreview();
        if (preview && deps.isPreviewMuted) {
          auditionPreview = { preview, muted: deps.isPreviewMuted() };
          deps.setPreviewMuted(true);
        }
      } else if (auditionPreview) {
        const { preview, muted } = auditionPreview;
        auditionPreview = null;
        if (deps.getMountedPreview() === preview) {
          deps.setPreviewMuted(store.isLiveGrowthDraftActive(preview) ? store.isAutoMuted() : muted);
        }
      }
    },
    ...(deps.createAudio ? { createAudio: deps.createAudio } : {}),
  });

  const triggerCandidateMount = (
    candidateId: string,
    opts: { muted: boolean; needsThumbnailCapture: boolean; artifactDigestHex?: string; manual?: boolean; retry?: PendingLiveCandidate },
  ): void => {
    if (inFlightMount || !store.getSnapshot().turnActive) return;
    const canSwap = opts.manual ? canManuallySwap : () => !shouldDeferAutoSwap();
    if (!canSwap()) return;
    overlay.stopAudio();
    const cancellation = new AbortController();
    const canSwapCurrent = () => {
      if (inFlightMount !== cancellation || cancellation.signal.aborted || !canManuallySwap()) return false;
      if (opts.manual) return true;
      const doc = typeof document !== "undefined" ? document : undefined;
      return !deps.getMountedPreview() && !deps.isTuningActive?.() && !doc?.pointerLockElement &&
        (!deps.getStageFrame || doc?.activeElement !== deps.getStageFrame());
    };
    inFlightMount = cancellation;
    const reqSeq = ++mountSeq;
    const sessionId = deps.getSnapshot()?.projectSessionId ?? store.getSnapshot().projectSessionId;
    clearCaptureTimer();
    void Promise.resolve(
      deps.onMountLiveCandidate(candidateId, {
        captureFreeze: true,
        muted: opts.muted,
        isLiveGrowth: true,
        canSwap: canSwapCurrent,
        signal: cancellation.signal,
      }),
    )
      .then((mountedPreview) => {
        if (disposed || reqSeq !== mountSeq) return;
        const currentSession = deps.getSnapshot()?.projectSessionId ?? store.getSnapshot().projectSessionId;
        if (sessionId && currentSession !== sessionId) return;
        if (!mountedPreview || deps.getMountedPreview() !== mountedPreview || mountedPreview.candidateId !== candidateId ||
            (opts.artifactDigestHex && mountedPreview.artifactDigestHex !== opts.artifactDigestHex)) return;

        store.setCandidateMounted(candidateId);
        overlay.renderHud();
        timeline.render();
        deps.onChromeUpdated?.();

        if (opts.needsThumbnailCapture && deps.onCaptureThumbnail) {
          const delayMs = deps.captureThumbnailDelayMs ?? 220;
          const runCapture = () => {
            captureTimer = null;
            if (disposed || reqSeq !== mountSeq) return;
            if (deps.getMountedPreview() !== mountedPreview) return;
            void deps
              .onCaptureThumbnail?.()
              .then((thumb) => {
                if (disposed || reqSeq !== mountSeq || !thumb) return;
                const liveSession = deps.getSnapshot()?.projectSessionId ?? store.getSnapshot().projectSessionId;
                if (sessionId && liveSession !== sessionId) return;
                if (deps.getMountedPreview() !== mountedPreview) return;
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
      })
      .finally(() => {
        if (inFlightMount === cancellation) inFlightMount = null;
        if (disposed || reqSeq !== mountSeq) return;
        if (applyWhenUnlocked) {
          applyWhenUnlocked = false;
          applyPendingCandidate();
          return;
        }
        if (deps.getMountedPreview()?.candidateId === candidateId) return;
        const entry = store.getSnapshot().inTurnMilestones.find((item) => item.candidateId === candidateId);
        if (!entry?.turnToken) return;
        store.offerPendingCandidate(opts.retry ?? {
          candidateId, artifactDigestHex: entry.artifactDigestHex, milestoneIndex: entry.order,
          milestoneLabel: entry.label, badgeLabel: entry.detail ?? entry.label,
          turnToken: entry.turnToken, needsThumbnailCapture: opts.needsThumbnailCapture,
        });
        overlay.renderHud();
      });
  };

  const timeline = new MilestoneTimelineView({
    container: deps.timelineContainer,
    store,
    onSelectLiveCandidate: (candidateId) => {
      const entry = store.getSnapshot().inTurnMilestones.find((m) => m.candidateId === candidateId);
      triggerCandidateMount(candidateId, {
        muted: store.isAutoMuted(),
        manual: true,
        needsThumbnailCapture: !entry?.thumbnailDataUrl,
        ...(entry?.artifactDigestHex ? { artifactDigestHex: entry.artifactDigestHex } : {}),
      });
    },
  });

  function renderAll(): void {
    if (disposed) return;
    overlay.render();
    timeline.render();
  }

  return {
    beginTurn(turnToken, projectSessionId) {
      if (disposed) return;
      cancelMount();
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
      const current = store.getSnapshot();
      if (!current.turnActive || !activeTurnToken || seqEv.turnToken !== activeTurnToken ||
          seqEv.turnToken !== current.activeTurnToken || seqEv.projectSessionId !== current.projectSessionId) {
        return true;
      }

      const deferAutoSwap = parsed.type === "live_preview_updated" ? shouldDeferAutoSwap() : false;
      const mounted = deps.getMountedPreview();
      const result = store.handleEvent(parsed, {
        projectSessionId: seqEv.projectSessionId,
        ...(seqEv.turnToken ? { turnToken: seqEv.turnToken } : {}),
        deferAutoSwap,
        alreadyMounted: parsed.type === "live_preview_updated" && mounted?.artifactDigestHex === parsed.artifactDigestHex,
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
      verified?: boolean,
    ): boolean {
      if (disposed || !candidateId) return false;
      const activeTurnToken = deps.getActiveTurnToken();
      const current = store.getSnapshot();
      if (!current.turnActive || !activeTurnToken || turnToken !== activeTurnToken || turnToken !== current.activeTurnToken) {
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
          alreadyMounted: true,
          ...(verified !== undefined ? { verified } : {}),
        });
        renderAll();
        return true;
      }
      const result = store.handleCandidatePreviewReady({
        candidateId,
        ...(artifactDigestHex ? { artifactDigestHex } : {}),
        ...(turnToken ? { turnToken } : {}),
        deferAutoSwap: shouldDeferAutoSwap(),
        ...(verified !== undefined ? { verified } : {}),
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

    handleCandidateEvicted(candidateId, turnToken) {
      if (disposed || turnToken !== store.getSnapshot().activeTurnToken) return;
      store.evictCandidate(candidateId);
      renderAll();
    },

    getCommittedThumbnail(revision, artifactDigestHex) {
      return store.getCommittedThumbnail(revision, artifactDigestHex);
    },

    applyPendingCandidate,

    fenceTurn(turnToken) {
      if (disposed || turnToken !== store.getSnapshot().activeTurnToken) return;
      cancelMount();
      overlay.stopAudio();
      timeline.closePopover();
      store.fenceTurn();
      renderAll();
      deps.onChromeUpdated?.();
    },

    finishTurn(outcome, snapshot, mountedPreview) {
      if (disposed) return;
      cancelMount();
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
        cancelMount();
        overlay.stopAudio();
        timeline.closePopover();
      }
      const changed = store.syncCommittedRevisions(snapshot, mountedPreview ?? deps.getMountedPreview());
      if (changed || prevSession !== nextSession) {
        renderAll();
      }
    },

    resetForProjectSwitch(nextProjectSessionId = null) {
      if (disposed) return;
      cancelMount();
      overlay.stopAudio();
      timeline.closePopover();
      store.resetForProjectSwitch(nextProjectSessionId);
      renderAll();
      deps.onChromeUpdated?.();
    },

    isAutoMuted() {
      return store.isAutoMuted();
    },

    setAutoMuted(muted) {
      const next = store.setAutoMuted(muted, true);
      if (!auditionPreview && store.isLiveGrowthDraftActive(deps.getMountedPreview())) deps.setPreviewMuted(next);
      overlay.renderHud();
    },

    isSuppressingDraftBar(mountedPreview) {
      const snap = store.getSnapshot();
      return snap.turnActive && store.isLiveGrowthDraftActive(mountedPreview);
    },

    hasLivePreview() {
      return Boolean(deps.getMountedPreview()?.candidateId);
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
      cancelMount();
      overlay.dispose();
      timeline.dispose();
    },
  };
}
