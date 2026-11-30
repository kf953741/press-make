import { z } from "zod";
import { decodedBase64ByteLength, isValidSha256Hex } from "./codec.js";

const MAX_REFERENCE_IMAGE_BYTES = 16 * 1024 * 1024; // 16 MiB

export const MediaReferenceImageSchema = z
  .object({
    mediaType: z.enum(["image/png", "image/jpeg", "image/webp"]),
    bytesBase64: z.string().min(1),
    role: z.enum(["style-reference", "concept-mockup", "character-sheet", "edit-source"]),
  })
  .strict()
  .superRefine((img, ctx) => {
    try {
      const byteLen = decodedBase64ByteLength(img.bytesBase64);
      if (byteLen === 0 || byteLen > MAX_REFERENCE_IMAGE_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Reference image size (${byteLen}B) out of allowed bounds (1..${MAX_REFERENCE_IMAGE_BYTES}B)`,
        });
      }
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : "Invalid Base64 reference image",
      });
    }
  });
export type MediaReferenceImage = z.infer<typeof MediaReferenceImageSchema>;

export const ImageGenerationRequestSchema = z
  .object({
    idempotencyKey: z.string().min(1),
    providerAccountId: z.string().min(1).default("default"),
    slotId: z.string().min(1),
    prompt: z.string().trim().min(1),
    providerId: z.string().trim().min(1).max(64).optional(),
    modelId: z.string().trim().min(1).max(160).optional(),
    aspectRatio: z.enum(["1:1", "16:9", "9:16", "4:3", "3:4"]).default("1:1"),
    transparentBackground: z.boolean().default(false),
    references: z.array(MediaReferenceImageSchema).max(6).default([]),
  })
  .strict();
export type ImageGenerationRequest = z.infer<typeof ImageGenerationRequestSchema>;

export const MediaJobPollResultSchema = z
  .object({
    status: z.enum(["pending", "completed", "failed", "unknown_outcome"]),
    /** True ONLY when the provider explicitly guarantees the original job never ran / was not billed. */
    confirmedNotExecuted: z.boolean().optional(),
    providerJobId: z.string().min(1).optional(),
    idempotencyKey: z.string().min(1).optional(),
    contentHash: z.string().refine(isValidSha256Hex).optional(),
    mediaType: z.enum(["image/png", "image/jpeg", "image/webp"]).optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    costUsd: z.number().finite().nonnegative().optional(),
    errorMessage: z.string().optional(),
  })
  .strict();
export type MediaJobPollResult = z.infer<typeof MediaJobPollResultSchema>;

export interface MediaFetchedArtifact {
  bytes: Uint8Array;
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  providerJobId?: string;
  costUsd?: number;
}

export type ImageGenerationOutcome =
  | {
      outcome: "completed";
      bytes: Uint8Array;
      mediaType: "image/png" | "image/jpeg" | "image/webp";
      width?: number;
      height?: number;
      provider: string;
      model: string;
      providerJobId?: string;
      costUsd?: number;
    }
  | {
      outcome: "pending";
      provider: string;
      model: string;
      providerJobId: string;
    }
  | {
      outcome: "failed";
      provider: string;
      model: string;
      retryable: boolean;
      errorMessage: string;
      providerJobId?: string;
    }
  | {
      outcome: "unknown_outcome";
      provider: string;
      model: string;
      errorMessage: string;
      providerJobId?: string;
    };

/**
 * Unified local MediaProvider contract (Stage 1: images; Stage 2+: audio/3D extensions).
 * Supports:
 * 1) Fast direct BYOK (Gemini / OpenAI / Seedream / OpenRouter),
 * 2) Local CLI fallback (e.g. Codex isolated image thread),
 * 3) Local/CC0 curated library reuse.
 *
 * Timeout/unknown-outcome recovery:
 * Callers MUST persist `requestFingerprint` before invoking `generateImage`, and when
 * `outcome === "unknown_outcome"`, MUST query `checkJobStatus` (by `providerJobId` or
 * `idempotencyKey`) before deciding whether retrying is safe without double-charging.
 */
export interface MediaProvider {
  readonly id: string;
  readonly displayName: string;
  readonly kind: "byok-http" | "local-cli" | "local-library";
  readonly guaranteesIdempotencyKeyDedup: boolean;
  isAvailable(): Promise<boolean>;
  generateImage(
    request: ImageGenerationRequest,
    signal?: AbortSignal,
  ): Promise<ImageGenerationOutcome>;
  checkJobStatus?(
    query: { providerAccountId: string; providerJobId?: string; idempotencyKey?: string },
    signal?: AbortSignal,
  ): Promise<MediaJobPollResult>;
  fetchJobArtifact?(
    query: { providerAccountId: string; providerJobId?: string; idempotencyKey?: string },
    signal?: AbortSignal,
  ): Promise<MediaFetchedArtifact>;
}

export interface SpeechVoiceInfo {
  readonly id: string;
  readonly label: string;
  readonly gender: "male" | "female" | "neutral";
  readonly tone: string;
}

export type GeminiTtsVoiceInfo = SpeechVoiceInfo;

export const OPENAI_SPEECH_VOICES: readonly SpeechVoiceInfo[] = [
  { id: "coral", label: "Coral（自然女声·默认）", gender: "female", tone: "温暖清脆、游戏引导" },
  { id: "alloy", label: "Alloy（中性·平衡）", gender: "neutral", tone: "清晰平衡、系统播报" },
  { id: "ash", label: "Ash（男声·沉稳）", gender: "male", tone: "克制干练、策略旁白" },
  { id: "echo", label: "Echo（男声·温和）", gender: "male", tone: "舒缓叙事、角色对话" },
  { id: "fable", label: "Fable（中性·故事感）", gender: "neutral", tone: "富有表现力、剧情开场" },
  { id: "nova", label: "Nova（女声·明快）", gender: "female", tone: "活力轻快、休闲互动" },
  { id: "onyx", label: "Onyx（男声·低沉）", gender: "male", tone: "厚重有力、史诗战斗" },
  { id: "sage", label: "Sage（女声·知性）", gender: "female", tone: "冷静清晰、新手教学" },
  { id: "shimmer", label: "Shimmer（女声·柔和）", gender: "female", tone: "柔和明亮、治愈氛围" },
] as const;

export const GEMINI_TTS_VOICES: readonly SpeechVoiceInfo[] = [
  { id: "Sadaltager", label: "Sadaltager（男声·默认）", gender: "male", tone: "博学沉稳、口播旁白质感" },
  { id: "Leda", label: "Leda（女声·推荐）", gender: "female", tone: "年轻轻盈、清晰自然" },
  { id: "Puck", label: "Puck（男声·活泼）", gender: "male", tone: "轻松幽默、节奏明快" },
  { id: "Kore", label: "Kore（女声·坚定）", gender: "female", tone: "干练果断、引导提示" },
  { id: "Fenrir", label: "Fenrir（男声·热血）", gender: "male", tone: "力量感强、战斗播报" },
  { id: "Zephyr", label: "Zephyr（女声·清亮）", gender: "female", tone: "明亮舒展、休闲氛围" },
  { id: "Charon", label: "Charon（男声·低沉）", gender: "male", tone: "厚重神秘、剧情旁白" },
  { id: "Aoede", label: "Aoede（女声·柔和）", gender: "female", tone: "温和叙事、治愈系" },
  { id: "Orus", label: "Orus（男声·沉稳）", gender: "male", tone: "利落清晰、系统提示" },
] as const;

export const TtsSpeakerSpecSchema = z
  .object({
    label: z.string().trim().min(1).max(40),
    voice: z.string().trim().min(1).max(64),
  })
  .strict();
export type TtsSpeakerSpec = z.infer<typeof TtsSpeakerSpecSchema>;

export const TtsGenerationRequestSchema = z
  .object({
    text: z.string().trim().min(1).max(4000),
    providerId: z.string().trim().min(1).max(64).optional(),
    voice: z.string().trim().min(1).max(64).optional(),
    stylePrompt: z.string().trim().max(600).optional(),
    model: z.string().trim().min(1).max(160).optional(),
    speakers: z.array(TtsSpeakerSpecSchema).max(4).optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type TtsGenerationRequest = z.infer<typeof TtsGenerationRequestSchema>;

export const TtsGenerationResultSchema = z
  .object({
    bytesBase64: z.string().min(1),
    mediaType: z.enum(["audio/wav", "audio/mpeg"]),
    sampleRate: z.number().int().positive(),
    durationSec: z.number().finite().nonnegative(),
    provider: z.string().min(1),
    model: z.string().min(1),
    voice: z.string().min(1),
    costUsd: z.number().finite().nonnegative().default(0),
  })
  .strict();
export type TtsGenerationResult = z.infer<typeof TtsGenerationResultSchema>;

export const TtsPreviewCandidateIdSchema = z.string().uuid();

export interface TtsAssetPreview {
  tts: TtsGenerationResult;
  previewCandidateId?: string;
}

export const AUDIO_PRESETS = [
  "jump",
  "coin",
  "laser",
  "hit",
  "explosion",
  "click",
  "powerup",
  "win",
  "bgm_chiptune",
  "bgm_ambient",
] as const;
export const AudioPresetIdSchema = z.enum(AUDIO_PRESETS);
export type AudioPresetId = (typeof AUDIO_PRESETS)[number];

export const MAX_PIXEL_ART_TARGET_DIMENSION = 512;

export interface PixelArtCheckExpectations {
  width?: number;
  height?: number;
  maxColors?: number;
  outlineHex?: string;
  baselineRow?: number;
}

export const PixelArtCheckItemSchema = z
  .object({
    id: z.enum(["size", "content", "alpha", "colors", "isolated", "outline", "baseline", "center"]),
    labelZh: z.string().min(1),
    status: z.enum(["pass", "fail", "info"]),
    value: z.string(),
    expected: z.string().optional(),
  })
  .strict();
export type PixelArtCheckItem = z.infer<typeof PixelArtCheckItemSchema>;

export const PixelArtCheckReportSchema = z
  .object({
    path: z.string().min(1).optional(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    logicalWidth: z.number().int().positive(),
    logicalHeight: z.number().int().positive(),
    scale: z.number().int().positive(),
    semiTransparentPixels: z.number().int().nonnegative(),
    paletteSize: z.number().int().nonnegative(),
    opaquePixels: z.number().int().nonnegative(),
    isolatedPixels: z.number().int().nonnegative(),
    isolatedRatio: z.number().finite().min(0).max(1),
    outlineCoverage: z.number().finite().min(0).max(1),
    feetBaselineRow: z.number().int().nonnegative().nullable(),
    horizontalCenter: z.number().finite().nullable(),
    canvasCenter: z.number().finite(),
    passed: z.boolean(),
    items: z.array(PixelArtCheckItemSchema),
  })
  .strict();
export type PixelArtCheckReport = z.infer<typeof PixelArtCheckReportSchema>;
