import {
  LiveGrowthBubbleKindSchema,
  LiveGrowthBubblePayloadSchema,
  LiveGrowthEventSchema,
  LiveGrowthStageKindSchema,
  LivePreviewProbeStateSchema,
  type GrowthMilestoneEntry,
  type LiveGrowthBubbleKind,
  type LiveGrowthBubblePayload,
  type LiveGrowthEvent,
  type LiveGrowthStageKind,
  type LivePreviewProbeState,
} from "@pressmake/protocol";
import type { PreviewSessionInfo, SequencedStudioEvent, StudioProjectSnapshot } from "../types.js";

export {
  LiveGrowthBubbleKindSchema,
  LiveGrowthBubblePayloadSchema,
  LiveGrowthEventSchema,
  LiveGrowthStageKindSchema,
  LivePreviewProbeStateSchema,
  type GrowthMilestoneEntry,
  type LiveGrowthBubbleKind,
  type LiveGrowthBubblePayload,
  type LiveGrowthEvent,
  type LiveGrowthStageKind,
  type LivePreviewProbeState,
};

/** Ordered progression phases displayed on the stage badge & milestone strip. */
export const LIVE_GROWTH_STAGE_KINDS = LiveGrowthStageKindSchema.options;

/** Non-alarming probe state shown on the stage HUD during an active AI turn. */
export const LIVE_PREVIEW_PROBE_STATES = LivePreviewProbeStateSchema.options;

export const LIVE_GROWTH_BUBBLE_KINDS = LiveGrowthBubbleKindSchema.options;

export type LivePreviewBuildingEvent = Extract<LiveGrowthEvent, { type: "live_preview_building" }>;
export type LivePreviewUpdatedEvent = Extract<LiveGrowthEvent, { type: "live_preview_updated" }>;
export type LiveGrowthBubbleEvent = Extract<LiveGrowthEvent, { type: "live_growth_bubble" }>;
export type LiveGrowthVfxSummary = NonNullable<LiveGrowthBubblePayload["vfxSummary"]>;
export type LiveGrowthModel3dSummary = NonNullable<LiveGrowthBubblePayload["model3dSummary"]>;

export interface LiveGrowthController {
  beginTurn(turnToken: string, projectSessionId: string): void;
  handleStudioEvent(seqEv: SequencedStudioEvent): boolean;
  handleCandidatePreviewReady(
    candidateId: string,
    artifactDigestHex?: string,
    turnToken?: string,
    verified?: boolean,
  ): boolean;
  handleMuteAck(ack: { muted: boolean; awaitingGesture: boolean }): void;
  handleCandidateEvicted(candidateId: string, turnToken: string): void;
  getCommittedThumbnail(revision: number, artifactDigestHex: string | undefined): string | undefined;
  applyPendingCandidate(): boolean;
  fenceTurn(turnToken: string): void;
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
  hasSeenCandidate(candidateId: string, artifactDigestHex?: string): boolean;
  closeMilestonePopover(): boolean;
  dispose(): void;
}

const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i;
const SAFE_AUDIO_DATA_URL_RE =
  /^data:audio\/(?:wav|wave|x-wav|mpeg|mp3|ogg|flac|mp4|m4a|aac|webm);base64,/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}(?![\s\S])/;
const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

const MAX_IMAGE_DATA_URL_LENGTH = 4_000_000;
const MAX_AUDIO_DATA_URL_LENGTH = 16_000_000;

function isMediaDataUrl(value: unknown, prefix: RegExp, limit: number): value is string {
  if (typeof value !== "string" || value.length > limit || !prefix.test(value)) return false;
  const encoded = value.slice(value.indexOf(",") + 1);
  return encoded.length % 4 === 0 && BASE64_RE.test(encoded);
}

export function isSafeImageDataUrl(value: unknown, limit = MAX_IMAGE_DATA_URL_LENGTH): value is string {
  return isMediaDataUrl(value, SAFE_IMAGE_DATA_URL_RE, limit);
}

export function isSafeAudioDataUrl(value: unknown): value is string {
  return isMediaDataUrl(value, SAFE_AUDIO_DATA_URL_RE, MAX_AUDIO_DATA_URL_LENGTH);
}

export function isSafeHexColor(value: unknown): value is string {
  return typeof value === "string" && SAFE_HEX_COLOR_RE.test(value.trim());
}

/**
 * Strictly validates an incoming `SequencedStudioEvent["event"]` payload against the canonical
 * `@pressmake/protocol` `LiveGrowthEventSchema` and sanitizes DOM-bound media URLs & hex swatches.
 */
export function parseLiveGrowthEvent(raw: unknown): LiveGrowthEvent | null {
  const parsed = LiveGrowthEventSchema.safeParse(raw);
  if (!parsed.success) return null;
  const ev = parsed.data;

  if (ev.type === "live_preview_updated") {
    const safeThumb = isSafeImageDataUrl(ev.thumbnailDataUrl) ? ev.thumbnailDataUrl.trim() : undefined;
    const { thumbnailDataUrl: _ignored, ...rest } = ev;
    return {
      ...rest,
      ...(safeThumb !== undefined ? { thumbnailDataUrl: safeThumb } : {}),
    };
  }

  if (ev.type === "live_growth_bubble") {
    const { thumbnailDataUrl: rawThumb, audioDataUrl: rawAudio, vfxSummary, ...restBubble } = ev.bubble;
    const safeThumb = isSafeImageDataUrl(rawThumb) ? rawThumb.trim() : undefined;
    const safeAudio = isSafeAudioDataUrl(rawAudio) ? rawAudio.trim() : undefined;
    const safeVfx = vfxSummary
      ? {
          ...vfxSummary,
          palette: vfxSummary.palette
            .filter((hex) => isSafeHexColor(hex))
            .map((hex) => hex.trim())
            .slice(0, 6),
        }
      : undefined;
    return {
      type: "live_growth_bubble",
      bubble: {
        ...restBubble,
        ...(safeThumb !== undefined ? { thumbnailDataUrl: safeThumb } : {}),
        ...(safeAudio !== undefined ? { audioDataUrl: safeAudio } : {}),
        ...(safeVfx !== undefined ? { vfxSummary: safeVfx } : {}),
      },
    };
  }

  return ev;
}
