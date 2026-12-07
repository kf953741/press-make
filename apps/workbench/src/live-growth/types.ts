import type { PreviewSessionInfo, SequencedStudioEvent, StudioProjectSnapshot } from "../types.js";

/** Ordered progression phases displayed on the stage badge & milestone strip. */
export const LIVE_GROWTH_STAGE_KINDS = [
  "graybox",
  "gameplay",
  "model3d",
  "vfx_audio",
  "polish",
  "update",
] as const;

export type LiveGrowthStageKind = (typeof LIVE_GROWTH_STAGE_KINDS)[number];

/** Non-alarming probe state shown on the stage HUD during an active AI turn. */
export const LIVE_PREVIEW_PROBE_STATES = [
  "idle",
  "probing",
  "editing_in_progress",
  "live_ready",
] as const;

export type LivePreviewProbeState = (typeof LIVE_PREVIEW_PROBE_STATES)[number];

export const LIVE_GROWTH_BUBBLE_KINDS = [
  "image",
  "model3d",
  "vfx",
  "audio_sfx",
  "audio_music",
  "playtest_screenshot",
] as const;

export type LiveGrowthBubbleKind = (typeof LIVE_GROWTH_BUBBLE_KINDS)[number];

export interface LiveGrowthVfxSummary {
  recipeId: string;
  surfaceMode?: "daylight" | "dark";
  layerCount: number;
  palette: string[];
}

export interface LiveGrowthModel3dSummary {
  triangles: number;
  meshes: number;
  animations: number;
  bytes: number;
}

export interface LiveGrowthBubblePayload {
  bubbleId: string;
  kind: LiveGrowthBubbleKind;
  /** Concise plain-Chinese title, e.g. "3D 主角模型已上线" / "技能特效已接入" / "背景音乐已就绪". */
  title: string;
  /** Secondary concise detail, e.g. "hero.glb · 12.4k 三角面" / "1.8s WAV". */
  subtitle?: string;
  /** Workspace-relative POSIX path (when backed by a file inside attemptWork). */
  relPath?: string;
  mimeType?: string;
  /** Bounded inline preview thumbnail (data:image/*, <= 220 KB) for images & playtest frames. */
  thumbnailDataUrl?: string;
  /** Bounded inline audio data URL (<= 512 KB) for instant SFX play, or fetched via readWorkspaceMediaAsset(turnToken). */
  audioDataUrl?: string;
  /** Duration in seconds for audio bubbles. */
  durationSec?: number;
  /** Palette hex swatches (up to 6) + layer count for custom *.vfx.json bubbles. */
  vfxSummary?: LiveGrowthVfxSummary;
  /** GLB quick metrics for model3d bubbles. */
  model3dSummary?: LiveGrowthModel3dSummary;
  timestamp: string;
}

export interface LivePreviewBuildingEvent {
  type: "live_preview_building";
  probeState: "probing" | "editing_in_progress";
  /** Plain-Chinese non-alarming status, e.g. "正在编写多文件改动..." or "正在刷新实时画面...". */
  message: string;
  changedFiles?: string[];
  /** True when the stage already holds a playable last-known-good build. */
  keepingLastGood: boolean;
  timestamp: string;
}

export interface LivePreviewUpdatedEvent {
  type: "live_preview_updated";
  candidateId: string;
  artifactDigestHex: string;
  milestoneIndex: number;
  stageKind: LiveGrowthStageKind;
  /** Plain-Chinese badge, e.g. "✨ 画面已更新 · 接入新脚本" / "✨ 3D 主角模型已上线". */
  badgeLabel: string;
  /** Short milestone strip title, e.g. "亮屏骨架" / "核心玩法" / "换上3D角色". */
  milestoneLabel: string;
  changedFiles: string[];
  buildDurationMs: number;
  /** Workbench defaults to muted auto-refresh while an AI turn is actively generating. */
  muteByDefault: boolean;
  /** Optional playtest/render thumbnail if available at probe time. */
  thumbnailDataUrl?: string;
  timestamp: string;
}

export interface LiveGrowthBubbleEvent {
  type: "live_growth_bubble";
  bubble: LiveGrowthBubblePayload;
}

/** Structured live-growth events added to SequencedStudioEvent["event"]. */
export type LiveGrowthEvent =
  | LivePreviewBuildingEvent
  | LivePreviewUpdatedEvent
  | LiveGrowthBubbleEvent;

/** Unified UI model for the collapsible Growth Milestone Timeline strip under the stage. */
export interface GrowthMilestoneEntry {
  /** Stable key: `rev:${revision}` for committed revisions or `cand:${candidateId}` for in-turn growth checkpoints. */
  id: string;
  source: "revision" | "live_candidate";
  order: number;
  stageKind: LiveGrowthStageKind;
  /** Concise label, e.g. "亮屏骨架", "核心玩法", "换上3D角色", "接入特效音效", "成品打磨", or revision summary. */
  label: string;
  detail?: string;
  /** Committed revision number (present when `source === "revision"`). */
  revision?: number;
  /** In-turn candidate ID (present when `source === "live_candidate"`). */
  candidateId?: string;
  /** Turn token owning this live candidate. */
  turnToken?: string;
  artifactDigestHex: string;
  thumbnailDataUrl?: string;
  createdAt: string;
  /** True for committed revisions eligible for 1-click CAS rollback (`submitRollback`). */
  canRollback: boolean;
}

export interface LiveGrowthController {
  beginTurn(turnToken: string, projectSessionId: string): void;
  handleStudioEvent(seqEv: SequencedStudioEvent): boolean;
  finishTurn(
    outcome: "committed" | "cancelled" | "failed",
    snapshot: StudioProjectSnapshot | null,
    mountedPreview?: PreviewSessionInfo | null,
  ): void;
  syncProjectSnapshot(
    snapshot: StudioProjectSnapshot | null,
    mountedPreview?: PreviewSessionInfo | null,
  ): void;
  resetForProjectSwitch(nextProjectSessionId?: string | null): void;
  isAutoMuted(): boolean;
  setAutoMuted(muted: boolean): void;
  isSuppressingDraftBar(mountedPreview: PreviewSessionInfo | null): boolean;
  hasLivePreview(): boolean;
  hasMilestoneCandidate(candidateId: string): boolean;
  closeMilestonePopover(): boolean;
  dispose(): void;
}

const STAGE_KIND_SET = new Set<string>(LIVE_GROWTH_STAGE_KINDS);
const BUBBLE_KIND_SET = new Set<string>(LIVE_GROWTH_BUBBLE_KINDS);
const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_AUDIO_DATA_URL_RE =
  /^data:audio\/(?:wav|wave|x-wav|mpeg|mp3|ogg|flac|mp4|m4a|aac|webm);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

const MAX_IMAGE_DATA_URL_LENGTH = 4_000_000;
const MAX_AUDIO_DATA_URL_LENGTH = 16_000_000;

export function isSafeImageDataUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_IMAGE_DATA_URL_LENGTH && SAFE_IMAGE_DATA_URL_RE.test(trimmed);
}

export function isSafeAudioDataUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_AUDIO_DATA_URL_LENGTH && SAFE_AUDIO_DATA_URL_RE.test(trimmed);
}

export function isSafeHexColor(value: unknown): value is string {
  return typeof value === "string" && SAFE_HEX_COLOR_RE.test(value.trim());
}

function asNonEmptyString(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

function asOptionalString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function asStringArray(value: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= maxItems) break;
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim().slice(0, maxLen));
    }
  }
  return out;
}

function parseVfxSummary(raw: unknown): LiveGrowthVfxSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const recipeId = asNonEmptyString(obj.recipeId, 64);
  if (!recipeId) return undefined;
  const layerCount =
    typeof obj.layerCount === "number" && Number.isFinite(obj.layerCount) && obj.layerCount >= 0
      ? Math.trunc(obj.layerCount)
      : 0;
  const palette = Array.isArray(obj.palette)
    ? obj.palette
        .filter((item): item is string => isSafeHexColor(item))
        .map((item) => item.trim())
        .slice(0, 6)
    : [];
  const surfaceMode =
    obj.surfaceMode === "daylight" || obj.surfaceMode === "dark" ? obj.surfaceMode : undefined;
  return {
    recipeId,
    ...(surfaceMode ? { surfaceMode } : {}),
    layerCount,
    palette,
  };
}

function parseModel3dSummary(raw: unknown): LiveGrowthModel3dSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const num = (val: unknown): number | null =>
    typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : null;
  const triangles = num(obj.triangles);
  const meshes = num(obj.meshes);
  const animations = num(obj.animations);
  const bytes = num(obj.bytes);
  if (triangles === null || meshes === null || animations === null || bytes === null) return undefined;
  return { triangles, meshes, animations, bytes };
}

function parseBubblePayload(raw: unknown): LiveGrowthBubblePayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const bubbleId = asNonEmptyString(obj.bubbleId, 128);
  const kind = typeof obj.kind === "string" && BUBBLE_KIND_SET.has(obj.kind) ? (obj.kind as LiveGrowthBubbleKind) : null;
  const title = asNonEmptyString(obj.title, 80);
  if (!bubbleId || !kind || !title) return null;

  const timestamp = asOptionalString(obj.timestamp, 64) ?? new Date().toISOString();
  const subtitle = asOptionalString(obj.subtitle, 160);
  const relPath = asOptionalString(obj.relPath, 512);
  const mimeType = asOptionalString(obj.mimeType, 80);
  const thumbnailDataUrl = isSafeImageDataUrl(obj.thumbnailDataUrl) ? obj.thumbnailDataUrl.trim() : undefined;
  const audioDataUrl = isSafeAudioDataUrl(obj.audioDataUrl) ? obj.audioDataUrl.trim() : undefined;
  const durationSec =
    typeof obj.durationSec === "number" && Number.isFinite(obj.durationSec) && obj.durationSec >= 0
      ? obj.durationSec
      : undefined;
  const vfxSummary = parseVfxSummary(obj.vfxSummary);
  const model3dSummary = parseModel3dSummary(obj.model3dSummary);

  return {
    bubbleId,
    kind,
    title,
    ...(subtitle !== undefined ? { subtitle } : {}),
    ...(relPath !== undefined ? { relPath } : {}),
    ...(mimeType !== undefined ? { mimeType } : {}),
    ...(thumbnailDataUrl !== undefined ? { thumbnailDataUrl } : {}),
    ...(audioDataUrl !== undefined ? { audioDataUrl } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(vfxSummary !== undefined ? { vfxSummary } : {}),
    ...(model3dSummary !== undefined ? { model3dSummary } : {}),
    timestamp,
  };
}

/**
 * Strictly validates an incoming `SequencedStudioEvent["event"]` payload against the frozen
 * Live-Growth contract without throwing on malformed or unrelated events.
 */
export function parseLiveGrowthEvent(raw: unknown): LiveGrowthEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const type = obj.type;

  if (type === "live_preview_building") {
    const probeState =
      obj.probeState === "probing" || obj.probeState === "editing_in_progress" ? obj.probeState : null;
    const message = asNonEmptyString(obj.message, 120);
    if (!probeState || !message) return null;
    const changedFiles = asStringArray(obj.changedFiles, 12, 260);
    return {
      type: "live_preview_building",
      probeState,
      message,
      ...(changedFiles.length > 0 ? { changedFiles } : {}),
      keepingLastGood: Boolean(obj.keepingLastGood),
      timestamp: asOptionalString(obj.timestamp, 64) ?? new Date().toISOString(),
    };
  }

  if (type === "live_preview_updated") {
    const candidateId = asNonEmptyString(obj.candidateId, 128);
    const artifactDigestHex = asNonEmptyString(obj.artifactDigestHex, 128);
    const stageKind =
      typeof obj.stageKind === "string" && STAGE_KIND_SET.has(obj.stageKind)
        ? (obj.stageKind as LiveGrowthStageKind)
        : null;
    const badgeLabel = asNonEmptyString(obj.badgeLabel, 96);
    const milestoneLabel = asNonEmptyString(obj.milestoneLabel, 32);
    const milestoneIndex =
      typeof obj.milestoneIndex === "number" && Number.isFinite(obj.milestoneIndex) && obj.milestoneIndex >= 1
        ? Math.trunc(obj.milestoneIndex)
        : null;
    const buildDurationMs =
      typeof obj.buildDurationMs === "number" && Number.isFinite(obj.buildDurationMs) && obj.buildDurationMs >= 0
        ? Math.trunc(obj.buildDurationMs)
        : 0;
    if (!candidateId || !artifactDigestHex || !stageKind || !badgeLabel || !milestoneLabel || milestoneIndex === null) {
      return null;
    }
    const thumbnailDataUrl = isSafeImageDataUrl(obj.thumbnailDataUrl) ? obj.thumbnailDataUrl.trim() : undefined;
    return {
      type: "live_preview_updated",
      candidateId,
      artifactDigestHex,
      milestoneIndex,
      stageKind,
      badgeLabel,
      milestoneLabel,
      changedFiles: asStringArray(obj.changedFiles, 12, 260),
      buildDurationMs,
      muteByDefault: obj.muteByDefault !== false,
      ...(thumbnailDataUrl !== undefined ? { thumbnailDataUrl } : {}),
      timestamp: asOptionalString(obj.timestamp, 64) ?? new Date().toISOString(),
    };
  }

  if (type === "live_growth_bubble") {
    const bubble = parseBubblePayload(obj.bubble);
    if (!bubble) return null;
    return {
      type: "live_growth_bubble",
      bubble,
    };
  }

  return null;
}
