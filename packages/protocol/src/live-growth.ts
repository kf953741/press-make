import { z } from "zod";

/** Ordered progression phases displayed on the stage badge & milestone strip. */
export const LiveGrowthStageKindSchema = z.enum([
  "graybox",    // ① 亮屏骨架（地面、镜头、可操控占位主角）
  "gameplay",   // ② 核心玩法（移动/碰撞/得分/胜负循环）
  "model3d",    // ③ 换上角色/场景素材（3D GLB 或 2D 精灵贴图）
  "vfx_audio",  // ④ 接入特效与音效（VFX 配方 / SFX / BGM）
  "polish",     // ⑤ 试玩验收与成品打磨
  "update",     // 常规增量代码/配置更新
]);
export type LiveGrowthStageKind = z.infer<typeof LiveGrowthStageKindSchema>;

/** Non-alarming probe state shown on the stage HUD during an active AI turn. */
export const LivePreviewProbeStateSchema = z.enum([
  "idle",                 // No active turn
  "probing",              // Fast candidate build running (< 500ms)
  "editing_in_progress",  // Multi-file edit incomplete / syntax transient — keeping last-known-good build!
  "live_ready",           // Candidate build succeeded and live preview swapped/ready
]);
export type LivePreviewProbeState = z.infer<typeof LivePreviewProbeStateSchema>;

export const LiveGrowthBubbleKindSchema = z.enum([
  "image",               // Newly generated/processed PNG/JPG/WebP texture/sprite
  "model3d",             // Newly generated/processed 3D .glb model
  "vfx",                 // Newly authored src/vfx/*.vfx.json custom GPU VFX recipe
  "audio_sfx",           // Newly generated SFX .wav/.mp3/.ogg
  "audio_music",         // Newly generated BGM .wav/.mp3/.ogg
  "playtest_screenshot", // Live frame captured from play_session / playtest_candidate
]);
export type LiveGrowthBubbleKind = z.infer<typeof LiveGrowthBubbleKindSchema>;

export const LiveGrowthMediaRefSchema = z.object({
  attemptId: z.string().min(1).max(128),
  assetId: z.string().uuid(),
  sha256Hex: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type LiveGrowthMediaRef = z.infer<typeof LiveGrowthMediaRefSchema>;

export const LiveGrowthBubblePayloadSchema = z.object({
  bubbleId: z.string().min(1).max(128),
  kind: LiveGrowthBubbleKindSchema,
  /** Concise plain-Chinese title, e.g. "3D 主角模型已上线" / "技能特效已接入" / "背景音乐已就绪". */
  title: z.string().min(1).max(80),
  /** Secondary concise detail, e.g. "hero.glb · 12.4k 三角面" / "1.8s WAV". */
  subtitle: z.string().max(160).optional(),
  /** Display path and exact lookup key for a turn-owned media snapshot. */
  relPath: z.string().max(512).optional(),
  mediaRef: LiveGrowthMediaRefSchema.optional(),
  mimeType: z.string().max(80).optional(),
  /** Bounded inline preview thumbnail (data:image/*, <= 220 KB) for images & playtest frames. */
  thumbnailDataUrl: z.string().max(320_000).optional(),
  /** Bounded inline audio data URL (<= 512 KB) for instant SFX play, or fetched via readWorkspaceMediaAsset(turnToken). */
  audioDataUrl: z.string().max(720_000).optional(),
  /** Duration in seconds for audio bubbles. */
  durationSec: z.number().finite().nonnegative().optional(),
  /** Palette hex swatches (up to 6) + layer count for custom *.vfx.json bubbles. */
  vfxSummary: z.object({
    recipeId: z.string().min(1).max(64),
    surfaceMode: z.enum(["daylight", "dark"]).optional(),
    layerCount: z.number().int().nonnegative(),
    palette: z.array(z.string().max(16)).max(6),
  }).optional(),
  /** GLB quick metrics for model3d bubbles. */
  model3dSummary: z.object({
    triangles: z.number().int().nonnegative(),
    meshes: z.number().int().nonnegative(),
    animations: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
  }).optional(),
  timestamp: z.string().datetime(),
});
export type LiveGrowthBubblePayload = z.infer<typeof LiveGrowthBubblePayloadSchema>;

/** Structured live-growth events added to SequencedStudioEvent["event"]. */
export const LiveGrowthEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("live_preview_building"),
    probeState: z.enum(["probing", "editing_in_progress"]),
    /** Plain-Chinese non-alarming status, e.g. "正在编写多文件改动..." or "正在刷新实时画面...". */
    message: z.string().min(1).max(120),
    changedFiles: z.array(z.string().max(260)).max(12).optional(),
    /** True when the stage already holds a playable last-known-good build. */
    keepingLastGood: z.boolean(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("live_preview_updated"),
    candidateId: z.string().uuid(),
    artifactDigestHex: z.string().regex(/^[0-9a-f]{64}$/),
    milestoneIndex: z.number().int().positive(),
    stageKind: LiveGrowthStageKindSchema,
    /** Plain-Chinese badge, e.g. "✨ 画面已更新 · 接入新脚本" / "✨ 3D 主角模型已上线". */
    badgeLabel: z.string().min(1).max(96),
    /** Short milestone strip title, e.g. "亮屏骨架" / "核心玩法" / "换上3D角色". */
    milestoneLabel: z.string().min(1).max(32),
    changedFiles: z.array(z.string().max(260)).max(12),
    buildDurationMs: z.number().int().nonnegative(),
    buildTiming: z.object({
      sourceRev: z.string().regex(/^[0-9a-f]{64}$/),
      cacheHit: z.boolean(),
      materializeDurationMs: z.number().int().nonnegative(),
      bundleDurationMs: z.number().int().nonnegative().optional(),
    }).optional(),
    /** Workbench defaults to muted auto-refresh while an AI turn is actively generating. */
    muteByDefault: z.boolean(),
    /** Optional playtest/render thumbnail if available at probe time. */
    thumbnailDataUrl: z.string().max(320_000).optional(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("live_growth_bubble"),
    bubble: LiveGrowthBubblePayloadSchema,
  }),
]);
export type LiveGrowthEvent = z.infer<typeof LiveGrowthEventSchema>;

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
