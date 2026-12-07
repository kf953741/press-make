import { formatBytes } from "../state.js";
import type { PreviewSessionInfo, StudioProjectSnapshot } from "../types.js";
import {
  isSafeAudioDataUrl,
  isSafeImageDataUrl,
  type GrowthMilestoneEntry,
  type LiveGrowthBubblePayload,
  type LiveGrowthEvent,
  type LiveGrowthModel3dSummary,
  type LiveGrowthStageKind,
  type LivePreviewProbeState,
} from "./types.js";

export const MAX_VISIBLE_BUBBLES = 5;
export const MAX_IN_TURN_MILESTONES = 12;

export interface LiveGrowthBubbleItem {
  payload: LiveGrowthBubblePayload;
  turnToken?: string;
  resolvedAudioDataUrl?: string;
}

export interface PendingLiveCandidate {
  candidateId: string;
  artifactDigestHex?: string;
  badgeLabel: string;
  milestoneLabel: string;
  milestoneIndex: number;
  needsThumbnailCapture: boolean;
  turnToken?: string;
}

export interface StageActivityContext {
  hasMountedPreview: boolean;
  activeTab?: string;
  stageFrame?: unknown;
  activeElement?: unknown;
  pointerLockElement?: unknown;
  isAnnotating?: boolean;
  isRecording?: boolean;
  isAbComparing?: boolean;
  isTuningActive?: boolean;
  isPickMode?: boolean;
}

/**
 * Conservative stage-ownership guard:
 * - Blank stage (no preview mounted): auto-mount immediately on the game tab (no focus stealing).
 * - Already-mounted stage: NEVER interrupt a user actively playing inside the stage iframe,
 *   pointer-locked, annotating, recording, A/B comparing, tuning, picking, or working on another tab.
 */
export function shouldDeferLiveAutoSwap(ctx: StageActivityContext): boolean {
  if (ctx.hasMountedPreview) return true;
  if (ctx.activeTab && ctx.activeTab !== "game") return true;
  if (ctx.stageFrame && ctx.activeElement === ctx.stageFrame) return true;
  if (Boolean(ctx.pointerLockElement)) return true;
  if (ctx.isAnnotating || ctx.isRecording || ctx.isAbComparing || ctx.isTuningActive || ctx.isPickMode) {
    return true;
  }
  return false;
}

export interface LiveGrowthStateSnapshot {
  projectSessionId: string | null;
  activeTurnToken: string | null;
  turnActive: boolean;
  probeState: LivePreviewProbeState;
  statusMessage: string | null;
  keepingLastGood: boolean;
  latestBadgeLabel: string | null;
  latestStageKind: LiveGrowthStageKind | null;
  latestCandidateId: string | null;
  latestBuildDurationMs: number | null;
  activeLiveCandidateId: string | null;
  pendingCandidate: PendingLiveCandidate | null;
  autoMuted: boolean;
  muteAwaitingGesture: boolean;
  userExplicitlySetMute: boolean;
  bubbles: readonly LiveGrowthBubbleItem[];
  bubblesCollapsed: boolean;
  playingBubbleId: string | null;
  loadingAudioBubbleId: string | null;
  inTurnMilestones: readonly GrowthMilestoneEntry[];
  selectedMilestoneId: string | null;
  timelineExpandedOverride: boolean | null;
}

export interface HandleLiveGrowthEventResult {
  handled: boolean;
  deferredPending?: boolean;
  autoMountCandidate?: {
    candidateId: string;
    artifactDigestHex?: string;
    muted: boolean;
    needsThumbnailCapture: boolean;
    turnToken?: string;
  };
}

export function formatMilestoneStepCode(entry: Pick<GrowthMilestoneEntry, "source" | "order" | "revision">): string {
  if (entry.source === "revision") {
    return `v${entry.revision ?? entry.order}`;
  }
  return String(Math.max(1, entry.order)).padStart(2, "0");
}

export function formatModel3dMetrics(summary: LiveGrowthModel3dSummary): string {
  const triLabel =
    summary.triangles >= 1000
      ? `${(summary.triangles / 1000).toFixed(summary.triangles >= 10_000 ? 1 : 1)}k 面`
      : `${summary.triangles} 面`;
  const parts = [triLabel, `${summary.meshes} 网格`];
  if (summary.animations > 0) {
    parts.push(`${summary.animations} 动画`);
  }
  if (summary.bytes > 0) {
    parts.push(formatBytes(summary.bytes));
  }
  return parts.join(" · ");
}

export function formatAudioDurationLabel(durationSec: number | undefined): string | null {
  if (durationSec === undefined || !Number.isFinite(durationSec) || durationSec <= 0) return null;
  if (durationSec < 60) {
    return `${durationSec.toFixed(durationSec < 10 ? 1 : 0)}s`;
  }
  const mins = Math.floor(durationSec / 60);
  const secs = Math.floor(durationSec % 60);
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function sanitizeMilestoneLabel(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return fallback;
  const chars = [...cleaned];
  return chars.length > 26 ? `${chars.slice(0, 25).join("")}…` : cleaned;
}

export class LiveGrowthStateStore {
  private projectSessionId: string | null = null;
  private activeTurnToken: string | null = null;
  private turnActive = false;
  private probeState: LivePreviewProbeState = "idle";
  private statusMessage: string | null = null;
  private keepingLastGood = false;
  private latestBadgeLabel: string | null = null;
  private latestStageKind: LiveGrowthStageKind | null = null;
  private latestCandidateId: string | null = null;
  private latestBuildDurationMs: number | null = null;
  private activeLiveCandidateId: string | null = null;
  private pendingCandidate: PendingLiveCandidate | null = null;
  private autoMuted = true;
  private muteAwaitingGesture = false;
  private userExplicitlySetMute = false;
  private bubbles: LiveGrowthBubbleItem[] = [];
  private bubblesCollapsed = false;
  private playingBubbleId: string | null = null;
  private loadingAudioBubbleId: string | null = null;
  private inTurnMilestones: GrowthMilestoneEntry[] = [];
  private selectedMilestoneId: string | null = null;
  private timelineExpandedOverride: boolean | null = null;
  private readonly revisionThumbnails = new Map<number, { artifactDigestHex: string; dataUrl: string }>();
  private readonly capturedCandidateThumbnails = new Map<string, { artifactDigestHex: string; dataUrl: string }>();
  private readonly seenCandidateIds = new Set<string>();
  private readonly seenArtifactDigests = new Set<string>();
  private readonly verifiedCandidateIds = new Set<string>();
  private lastSnapshotSignature = "";

  getSnapshot(): LiveGrowthStateSnapshot {
    return {
      projectSessionId: this.projectSessionId,
      activeTurnToken: this.activeTurnToken,
      turnActive: this.turnActive,
      probeState: this.probeState,
      statusMessage: this.statusMessage,
      keepingLastGood: this.keepingLastGood,
      latestBadgeLabel: this.latestBadgeLabel,
      latestStageKind: this.latestStageKind,
      latestCandidateId: this.latestCandidateId,
      latestBuildDurationMs: this.latestBuildDurationMs,
      activeLiveCandidateId: this.activeLiveCandidateId,
      pendingCandidate: this.pendingCandidate,
      autoMuted: this.autoMuted,
      muteAwaitingGesture: this.muteAwaitingGesture,
      userExplicitlySetMute: this.userExplicitlySetMute,
      bubbles: this.bubbles,
      bubblesCollapsed: this.bubblesCollapsed,
      playingBubbleId: this.playingBubbleId,
      loadingAudioBubbleId: this.loadingAudioBubbleId,
      inTurnMilestones: this.inTurnMilestones,
      selectedMilestoneId: this.selectedMilestoneId,
      timelineExpandedOverride: this.timelineExpandedOverride,
    };
  }

  beginTurn(turnToken: string, projectSessionId: string): void {
    if (this.projectSessionId !== projectSessionId) {
      this.resetForProjectSwitch(projectSessionId);
    }
    this.projectSessionId = projectSessionId;
    this.activeTurnToken = turnToken;
    this.turnActive = true;
    this.probeState = "idle";
    this.statusMessage = null;
    this.keepingLastGood = false;
    this.latestBadgeLabel = null;
    this.latestStageKind = null;
    this.latestCandidateId = null;
    this.latestBuildDurationMs = null;
    this.activeLiveCandidateId = null;
    this.pendingCandidate = null;
    this.autoMuted = true;
    this.muteAwaitingGesture = false;
    this.userExplicitlySetMute = false;
    this.bubbles = [];
    this.bubblesCollapsed = true;
    this.playingBubbleId = null;
    this.loadingAudioBubbleId = null;
    this.inTurnMilestones = [];
    this.seenCandidateIds.clear();
    this.capturedCandidateThumbnails.clear();
    this.seenArtifactDigests.clear();
    this.verifiedCandidateIds.clear();
  }

  handleEvent(
    event: LiveGrowthEvent,
    meta: { projectSessionId: string | null; turnToken?: string; deferAutoSwap?: boolean; alreadyMounted?: boolean },
  ): HandleLiveGrowthEventResult {
    if (meta.projectSessionId && this.projectSessionId && meta.projectSessionId !== this.projectSessionId) {
      return { handled: false };
    }
    if (!this.projectSessionId && meta.projectSessionId) {
      this.projectSessionId = meta.projectSessionId;
    }
    if (meta.turnToken && this.activeTurnToken && meta.turnToken !== this.activeTurnToken) {
      return { handled: false };
    }
    if (!this.activeTurnToken && meta.turnToken) {
      this.activeTurnToken = meta.turnToken;
    }

    if (event.type === "live_preview_building") {
      this.turnActive = true;
      this.probeState = event.probeState;
      this.statusMessage = event.message;
      this.keepingLastGood = event.keepingLastGood;
      return { handled: true };
    }

    if (event.type === "live_preview_updated") {
      this.turnActive = true;
      this.probeState = "live_ready";
      this.statusMessage = null;
      this.keepingLastGood = true;
      if (!this.userExplicitlySetMute) {
        this.autoMuted = event.muteByDefault;
      }

      const alreadySeen = this.hasSeenCandidate(event.candidateId, event.artifactDigestHex);
      this.seenCandidateIds.add(event.candidateId);
      this.seenArtifactDigests.add(event.artifactDigestHex);

      const id = `cand:${event.candidateId}`;
      const existingIdx = this.inTurnMilestones.findIndex((m) => m.id === id);
      const existing = existingIdx >= 0 ? this.inTurnMilestones[existingIdx] : undefined;
      const verified = this.verifiedCandidateIds.has(event.candidateId);
      const badgeLabel = verified ? "✨ 实机试玩通过 · 可试玩" : event.badgeLabel;
      const stageKind = verified ? "polish" : event.stageKind;
      const safeThumb = isSafeImageDataUrl(event.thumbnailDataUrl)
        ? event.thumbnailDataUrl.trim()
        : existing && event.artifactDigestHex && existing.artifactDigestHex === event.artifactDigestHex
          ? existing.thumbnailDataUrl
          : undefined;
      const effectiveTurnToken = meta.turnToken ?? this.activeTurnToken ?? undefined;

      const entry: GrowthMilestoneEntry = {
        id,
        source: "live_candidate",
        order: event.milestoneIndex,
        stageKind,
        label: sanitizeMilestoneLabel(event.milestoneLabel, `节点 ${event.milestoneIndex}`),
        detail: badgeLabel,
        candidateId: event.candidateId,
        ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}),
        artifactDigestHex: event.artifactDigestHex,
        ...(safeThumb ? { thumbnailDataUrl: safeThumb } : {}),
        createdAt: event.timestamp,
        canRollback: false,
      };

      if (existingIdx >= 0) {
        this.inTurnMilestones = [
          ...this.inTurnMilestones.slice(0, existingIdx),
          entry,
          ...this.inTurnMilestones.slice(existingIdx + 1),
        ];
      } else {
        const next = [...this.inTurnMilestones, entry].sort((a, b) => a.order - b.order);
        this.inTurnMilestones =
          next.length > MAX_IN_TURN_MILESTONES ? next.slice(next.length - MAX_IN_TURN_MILESTONES) : next;
      }

      if (!alreadySeen || this.latestCandidateId === event.candidateId) {
        this.latestBadgeLabel = badgeLabel;
        this.latestStageKind = stageKind;
        this.latestCandidateId = event.candidateId;
        this.latestBuildDurationMs = event.buildDurationMs;
      }
      if (alreadySeen || meta.alreadyMounted) {
        return { handled: true };
      }

      if (meta.deferAutoSwap) {
        this.pendingCandidate = {
          candidateId: event.candidateId,
          artifactDigestHex: event.artifactDigestHex,
          badgeLabel: event.badgeLabel,
          milestoneLabel: entry.label,
          milestoneIndex: event.milestoneIndex,
          needsThumbnailCapture: !safeThumb,
          ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}),
        };
        return { handled: true, deferredPending: true };
      }

      this.pendingCandidate = null;
      this.selectedMilestoneId = id;
      return {
        handled: true,
        autoMountCandidate: {
          candidateId: event.candidateId,
          artifactDigestHex: event.artifactDigestHex,
          muted: this.autoMuted,
          needsThumbnailCapture: !safeThumb,
          ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}),
        },
      };
    }

    if (event.type === "live_growth_bubble") {
      const turnToken = meta.turnToken ?? this.activeTurnToken ?? undefined;
      const existingIdx = this.bubbles.findIndex((item) => item.payload.bubbleId === event.bubble.bubbleId);
      const existingAudio = existingIdx >= 0 ? this.bubbles[existingIdx]?.resolvedAudioDataUrl : undefined;
      const nextItem: LiveGrowthBubbleItem = {
        payload: event.bubble,
        ...(turnToken ? { turnToken } : {}),
        ...(existingAudio ? { resolvedAudioDataUrl: existingAudio } : {}),
      };
      if (existingIdx >= 0) {
        this.bubbles = [
          ...this.bubbles.slice(0, existingIdx),
          nextItem,
          ...this.bubbles.slice(existingIdx + 1),
        ];
      } else {
        const next = [...this.bubbles, nextItem];
        this.bubbles = next.length > MAX_VISIBLE_BUBBLES ? next.slice(next.length - MAX_VISIBLE_BUBBLES) : next;
      }
      return { handled: true };
    }

    return { handled: false };
  }

  setCandidateMounted(candidateId: string): void {
    this.activeLiveCandidateId = candidateId;
    if (this.pendingCandidate?.candidateId === candidateId) {
      this.pendingCandidate = null;
    }
    this.selectedMilestoneId = `cand:${candidateId}`;
  }

  consumePendingCandidate(): PendingLiveCandidate | null {
    const pending = this.pendingCandidate;
    this.pendingCandidate = null;
    return pending;
  }

  offerPendingCandidate(candidate: PendingLiveCandidate): void {
    if (this.turnActive && this.activeTurnToken === candidate.turnToken && this.latestCandidateId === candidate.candidateId) {
      this.pendingCandidate ??= candidate;
    }
  }

  evictCandidate(candidateId: string): void {
    this.inTurnMilestones = this.inTurnMilestones.filter((entry) => entry.candidateId !== candidateId);
    this.capturedCandidateThumbnails.delete(candidateId);
    if (this.pendingCandidate?.candidateId === candidateId) this.pendingCandidate = null;
    if (this.latestCandidateId === candidateId) this.latestCandidateId = null;
  }

  hasSeenCandidate(candidateId: string, artifactDigestHex?: string): boolean {
    if (this.seenCandidateIds.has(candidateId) || this.hasMilestoneCandidate(candidateId)) {
      return true;
    }
    if (artifactDigestHex && this.seenArtifactDigests.has(artifactDigestHex)) {
      return true;
    }
    if (artifactDigestHex && this.inTurnMilestones.some((item) => item.artifactDigestHex === artifactDigestHex)) {
      return true;
    }
    return false;
  }

  handleCandidatePreviewReady(params: {
    candidateId: string;
    artifactDigestHex?: string;
    turnToken?: string;
    deferAutoSwap?: boolean;
    verified?: boolean;
    alreadyMounted?: boolean;
  }): HandleLiveGrowthEventResult {
    const { candidateId, artifactDigestHex, turnToken, deferAutoSwap } = params;
    if (turnToken && this.activeTurnToken && turnToken !== this.activeTurnToken) {
      return { handled: false };
    }
    if (!this.activeTurnToken && turnToken) {
      this.activeTurnToken = turnToken;
    }

    const alreadySeen = this.hasSeenCandidate(candidateId, artifactDigestHex);
    this.seenCandidateIds.add(candidateId);
    if (artifactDigestHex) this.seenArtifactDigests.add(artifactDigestHex);

    const verified = params.verified === true;
    const verifiedLabel = verified ? "✨ 实机试玩通过 · 可试玩" : "✨ 游戏已启动 · 可查看";
    const stageKind = verified ? "polish" : "update";
    if (verified) this.verifiedCandidateIds.add(candidateId);
    this.turnActive = true;
    this.probeState = "live_ready";
    this.statusMessage = null;
    this.keepingLastGood = true;
    if (!alreadySeen || this.latestCandidateId === candidateId ||
        (Boolean(artifactDigestHex) &&
          this.inTurnMilestones.some((m) => m.candidateId === this.latestCandidateId && m.artifactDigestHex === artifactDigestHex))) {
      if (!alreadySeen || verified) {
        this.latestBadgeLabel = verifiedLabel;
        this.latestStageKind = stageKind;
      }
    }

    if (alreadySeen) {
      // Upgrade honesty badge for already-seen candidate without double-mounting!
      const matchIdx = this.inTurnMilestones.findIndex(
        (m) => m.candidateId === candidateId || (artifactDigestHex && m.artifactDigestHex === artifactDigestHex),
      );
      if (matchIdx >= 0 && verified) {
        const current = this.inTurnMilestones[matchIdx]!;
        if (current.candidateId) this.verifiedCandidateIds.add(current.candidateId);
        this.inTurnMilestones = [
          ...this.inTurnMilestones.slice(0, matchIdx),
          { ...current, stageKind: "polish", detail: verifiedLabel },
          ...this.inTurnMilestones.slice(matchIdx + 1),
        ];
      }
      if (verified &&
        this.pendingCandidate &&
        (this.pendingCandidate.candidateId === candidateId ||
          (artifactDigestHex && this.pendingCandidate.artifactDigestHex === artifactDigestHex))
      ) {
        this.pendingCandidate = { ...this.pendingCandidate, badgeLabel: verifiedLabel };
      }
      return { handled: true };
    }

    this.latestCandidateId = candidateId;
    const nextOrder =
      this.inTurnMilestones.reduce((max, item) => Math.max(max, item.order), 0) + 1;
    const effectiveTurnToken = turnToken ?? this.activeTurnToken ?? undefined;
    const entry: GrowthMilestoneEntry = {
      id: `cand:${candidateId}`,
      source: "live_candidate",
      order: nextOrder,
      stageKind,
      label: verified ? "实机试玩" : "游戏已启动",
      detail: verifiedLabel,
      candidateId,
      ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}),
      artifactDigestHex: artifactDigestHex ?? "",
      createdAt: new Date().toISOString(),
      canRollback: false,
    };
    const nextList = [...this.inTurnMilestones, entry];
    this.inTurnMilestones =
      nextList.length > MAX_IN_TURN_MILESTONES
        ? nextList.slice(nextList.length - MAX_IN_TURN_MILESTONES)
        : nextList;

    if (params.alreadyMounted) return { handled: true };
    if (deferAutoSwap) {
      this.pendingCandidate = {
        candidateId,
        ...(artifactDigestHex ? { artifactDigestHex } : {}),
        badgeLabel: verifiedLabel,
        milestoneLabel: entry.label,
        milestoneIndex: nextOrder,
        needsThumbnailCapture: true,
        ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}),
      };
      return { handled: true, deferredPending: true };
    }

    this.pendingCandidate = null;
    this.selectedMilestoneId = entry.id;
    return {
      handled: true,
      autoMountCandidate: {
        candidateId,
        ...(artifactDigestHex ? { artifactDigestHex } : {}),
        muted: this.autoMuted,
        needsThumbnailCapture: true,
        ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}),
      },
    };
  }

  setMuteAwaitingGesture(awaiting: boolean): boolean {
    const next = Boolean(awaiting);
    if (this.muteAwaitingGesture === next) return false;
    this.muteAwaitingGesture = next;
    return true;
  }

  setCandidateThumbnail(candidateId: string, thumbnailDataUrl: string): boolean {
    if (!isSafeImageDataUrl(thumbnailDataUrl) || thumbnailDataUrl.length > 320_000) return false;
    const id = `cand:${candidateId}`;
    const idx = this.inTurnMilestones.findIndex((item) => item.id === id);
    if (idx < 0) return false;
    const current = this.inTurnMilestones[idx]!;
    this.capturedCandidateThumbnails.set(candidateId, { artifactDigestHex: current.artifactDigestHex, dataUrl: thumbnailDataUrl });
    if (current.thumbnailDataUrl === thumbnailDataUrl) return false;
    this.inTurnMilestones = [
      ...this.inTurnMilestones.slice(0, idx),
      { ...current, thumbnailDataUrl },
      ...this.inTurnMilestones.slice(idx + 1),
    ];
    return true;
  }

  getCommittedThumbnail(revision: number, artifactDigestHex: string | undefined): string | undefined {
    if (!artifactDigestHex) return undefined;
    const thumbnail = this.revisionThumbnails.get(revision);
    return thumbnail && thumbnail.artifactDigestHex === artifactDigestHex ? thumbnail.dataUrl : undefined;
  }

  hasMilestoneCandidate(candidateId: string): boolean {
    return this.inTurnMilestones.some((item) => item.candidateId === candidateId);
  }

  isAutoMuted(): boolean {
    return this.autoMuted;
  }

  setAutoMuted(muted: boolean, userExplicit = true): boolean {
    this.autoMuted = Boolean(muted);
    if (this.autoMuted) {
      this.muteAwaitingGesture = false;
    }
    if (userExplicit) {
      this.userExplicitlySetMute = true;
    }
    return this.autoMuted;
  }

  toggleAutoMuted(): boolean {
    return this.setAutoMuted(!this.autoMuted, true);
  }

  dismissBubble(bubbleId: string): boolean {
    const before = this.bubbles.length;
    this.bubbles = this.bubbles.filter((item) => item.payload.bubbleId !== bubbleId);
    if (this.playingBubbleId === bubbleId) this.playingBubbleId = null;
    if (this.loadingAudioBubbleId === bubbleId) this.loadingAudioBubbleId = null;
    return this.bubbles.length !== before;
  }

  dismissAllBubbles(): void {
    this.bubbles = [];
    this.playingBubbleId = null;
    this.loadingAudioBubbleId = null;
  }

  toggleBubblesCollapsed(): boolean {
    this.bubblesCollapsed = !this.bubblesCollapsed;
    return this.bubblesCollapsed;
  }

  setPlayingAudio(bubbleId: string | null): void {
    this.playingBubbleId = bubbleId;
    if (bubbleId !== null && this.loadingAudioBubbleId === bubbleId) {
      this.loadingAudioBubbleId = null;
    }
  }

  setLoadingAudio(bubbleId: string | null): void {
    this.loadingAudioBubbleId = bubbleId;
  }

  cacheBubbleAudioDataUrl(bubbleId: string, dataUrl: string): boolean {
    if (!isSafeAudioDataUrl(dataUrl)) return false;
    const idx = this.bubbles.findIndex((item) => item.payload.bubbleId === bubbleId);
    if (idx < 0) return false;
    this.bubbles = [
      ...this.bubbles.slice(0, idx),
      { ...this.bubbles[idx]!, resolvedAudioDataUrl: dataUrl },
      ...this.bubbles.slice(idx + 1),
    ];
    return true;
  }

  toggleTimelineExpanded(): boolean {
    const next = !this.isTimelineExpanded();
    this.timelineExpandedOverride = next;
    return next;
  }

  setTimelineExpanded(expanded: boolean | null): void {
    this.timelineExpandedOverride = expanded;
  }

  shouldShowTimeline(): boolean {
    return this.turnActive && this.inTurnMilestones.length > 0;
  }

  isTimelineExpanded(): boolean {
    if (this.timelineExpandedOverride !== null) {
      return this.timelineExpandedOverride;
    }
    return false;
  }

  syncCommittedRevisions(
    snapshot: StudioProjectSnapshot | null,
    mountedPreview: PreviewSessionInfo | null = null,
  ): boolean {
    if (!snapshot) {
      const hadState = Boolean(this.projectSessionId || this.inTurnMilestones.length);
      this.resetForProjectSwitch(null);
      return hadState;
    }

    if (this.projectSessionId !== snapshot.projectSessionId) {
      this.resetForProjectSwitch(snapshot.projectSessionId);
    }

    const activePreviewForSession =
      mountedPreview && mountedPreview.projectSessionId === snapshot.projectSessionId ? mountedPreview : null;
    const nextSelectedId =
      activePreviewForSession?.isDraft && activePreviewForSession.candidateId
        ? `cand:${activePreviewForSession.candidateId}`
        : typeof activePreviewForSession?.revision === "number"
          ? `rev:${activePreviewForSession.revision}`
          : snapshot.pointers.previewRev !== null
            ? `rev:${snapshot.pointers.previewRev}`
            : null;
    const nextActiveLiveCandidate =
      activePreviewForSession?.isDraft && activePreviewForSession.candidateId
        ? activePreviewForSession.candidateId
        : null;

    const sig = [
      snapshot.projectSessionId,
      snapshot.pointers.previewRev ?? "null",
      snapshot.pointers.casVersion,
      nextSelectedId ?? "none",
      nextActiveLiveCandidate ?? "none",
    ].join("::");

    if (sig === this.lastSnapshotSignature) {
      return false;
    }
    this.lastSnapshotSignature = sig;
    this.selectedMilestoneId = nextSelectedId;
    this.activeLiveCandidateId = nextActiveLiveCandidate;

    return true;
  }

  finishTurn(
    outcome: "committed" | "cancelled" | "failed",
    snapshot: StudioProjectSnapshot | null,
    mountedPreview: PreviewSessionInfo | null = null,
  ): void {
    // Only carry an in-turn live thumbnail forward to the newly committed revision when its
    // artifactDigestHex matches the committed revision's exact artifactDigestHex.
    if (outcome === "committed" && snapshot?.projectSessionId === this.projectSessionId && snapshot.pointers.previewRev !== null) {
      const committedRev = snapshot.revisions.find((r) => r.revision === snapshot.pointers.previewRev);
      if (committedRev?.artifactDigestHex && !this.revisionThumbnails.has(committedRev.revision)) {
        const matchingThumb = [...this.capturedCandidateThumbnails.values()]
          .reverse()
          .find((item) => item.artifactDigestHex === committedRev.artifactDigestHex)?.dataUrl;
        if (matchingThumb) {
          this.revisionThumbnails.set(committedRev.revision, { artifactDigestHex: committedRev.artifactDigestHex, dataUrl: matchingThumb });
          if (this.revisionThumbnails.size > MAX_IN_TURN_MILESTONES) {
            const oldest = this.revisionThumbnails.keys().next().value;
            if (oldest !== undefined) this.revisionThumbnails.delete(oldest);
          }
        }
      }
    }

    this.turnActive = false;
    this.activeTurnToken = null;
    this.probeState = "idle";
    this.statusMessage = null;
    this.keepingLastGood = false;
    this.latestBadgeLabel = null;
    this.latestStageKind = null;
    this.latestCandidateId = null;
    this.latestBuildDurationMs = null;
    this.activeLiveCandidateId = null;
    this.pendingCandidate = null;
    this.muteAwaitingGesture = false;
    this.bubbles = [];
    this.bubblesCollapsed = false;
    this.playingBubbleId = null;
    this.loadingAudioBubbleId = null;
    this.inTurnMilestones = [];
    this.seenCandidateIds.clear();
    this.capturedCandidateThumbnails.clear();
    this.seenArtifactDigests.clear();
    this.verifiedCandidateIds.clear();
    this.lastSnapshotSignature = "";

    this.syncCommittedRevisions(snapshot, mountedPreview);
  }

  fenceTurn(): void {
    this.turnActive = false;
    this.pendingCandidate = null;
    this.dismissAllBubbles();
  }

  resetForProjectSwitch(nextProjectSessionId: string | null): void {
    if (this.projectSessionId !== nextProjectSessionId) {
      this.revisionThumbnails.clear();
      this.timelineExpandedOverride = null;
    }
    this.projectSessionId = nextProjectSessionId;
    this.activeTurnToken = null;
    this.turnActive = false;
    this.probeState = "idle";
    this.statusMessage = null;
    this.keepingLastGood = false;
    this.latestBadgeLabel = null;
    this.latestStageKind = null;
    this.latestCandidateId = null;
    this.latestBuildDurationMs = null;
    this.activeLiveCandidateId = null;
    this.pendingCandidate = null;
    this.autoMuted = true;
    this.muteAwaitingGesture = false;
    this.userExplicitlySetMute = false;
    this.bubbles = [];
    this.bubblesCollapsed = false;
    this.playingBubbleId = null;
    this.loadingAudioBubbleId = null;
    this.inTurnMilestones = [];
    this.selectedMilestoneId = null;
    this.seenCandidateIds.clear();
    this.capturedCandidateThumbnails.clear();
    this.seenArtifactDigests.clear();
    this.verifiedCandidateIds.clear();
    this.lastSnapshotSignature = "";
  }

  isLiveGrowthDraftActive(mountedPreview: PreviewSessionInfo | null): boolean {
    if (!this.turnActive || !mountedPreview?.isDraft || !mountedPreview.candidateId ||
        mountedPreview.turnToken !== this.activeTurnToken) return false;
    if (this.activeLiveCandidateId && mountedPreview.candidateId === this.activeLiveCandidateId) {
      return true;
    }
    if (this.turnActive && this.activeTurnToken && mountedPreview.turnToken === this.activeTurnToken) {
      return true;
    }
    return this.hasMilestoneCandidate(mountedPreview.candidateId);
  }
}
