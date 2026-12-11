import { z } from "zod";
import { Model3dAdapterProtocolSchema } from "./agent.js";
import { decodedBase64ByteLength, isValidSha256Hex } from "./codec.js";

/** PressMake's text-to-3D Voxa submission budget. Image input is a separate route. */
export const MAX_VOXA_PROMPT_CHARS = 600;
export const MAX_WORKBENCH_MODEL3D_PROMPT_CHARS = 1024;

/** Versioned humanoid pose prompt encoding for zero-Blender local auto-rigging. */
export const VOXA_HUMANOID_POSE_PROMPT_VERSION = "humanoid-pose-v2";
export const HUMANOID_POSE_PRESETS = ["a-pose", "t-pose"] as const;
export const HumanoidPosePresetSchema = z.enum(HUMANOID_POSE_PRESETS);
export type HumanoidPosePreset = z.infer<typeof HumanoidPosePresetSchema>;

export const CANONICAL_HUMANOID_APOSE_CLAUSE =
  "One full-body humanoid, upright and front-facing, symmetric A-pose. Both arms are straight and 30–45° below horizontal. Hands relaxed and empty, palms facing the thighs. Legs straight but unlocked, feet shoulder-width apart, flat and parallel. Leave clear gaps between hands, arms and torso, and between both legs. Show head, hands and feet completely. Keep weapons, shields and large accessories separate from the body.";

export const CANONICAL_HUMANOID_TPOSE_CLAUSE_V1 =
  "One full-body humanoid, upright and front-facing, symmetric T-pose. Both arms are straight and horizontal at shoulder height. Hands relaxed and empty, palms facing down. Legs straight, feet shoulder-width apart, flat and parallel. Leave clear gaps between arms and torso, and between both legs. Show head, hands and feet completely. Keep weapons, shields and large accessories separate from the body.";

export const CANONICAL_HUMANOID_TPOSE_CLAUSE =
  "Single full-body humanoid, upright and front-facing, symmetric T-pose. Both arms are straight and horizontal at shoulder height. Hands open, relaxed and empty, palms facing down. Legs straight and slightly apart naturally, feet shoulder-width apart, flat and parallel. Leave clear gaps between arms and torso, and between both legs. Show head, hands and feet completely. Keep weapons, shields and large accessories separate from the body.";

export interface ComposeModel3dPromptInput {
  readonly prompt: string;
  readonly mode?: "text-to-3d" | "image-to-3d";
  readonly assetProfile?: GlbRuntimeProfile;
  readonly posePreset?: HumanoidPosePreset;
  readonly poseEncodingVersion?: string;
  readonly optionalStylePadding?: string;
  readonly maxChars?: number;
}

export interface ComposeModel3dPromptResult {
  readonly prompt: string;
  readonly poseClauseApplied: boolean;
  readonly posePreset?: HumanoidPosePreset;
  readonly poseEncodingVersion?: string;
  readonly droppedStylePadding: boolean;
  readonly truncatedBasePrompt: boolean;
  readonly conflicts: readonly string[];
  readonly codeUnits: number;
}

const POSE_CONFLICT_PATTERNS: ReadonlyArray<{ readonly code: string; readonly re: RegExp }> = [
  {
    code: "held_weapon_conflict",
    re: /\b(?:holding|wielding|carrying|gripping)\s+(?:a\s+|an\s+|two\s+|dual\s+|his\s+|her\s+|their\s+)?(?:sword|blade|katana|axe|spear|staff|wand|shield|gun|rifle|bow|weapon|hammer|dagger|halberd)\b|手持|握剑|拿剑|持刀|持盾|握持武器/i,
  },
  {
    code: "incompatible_pose_conflict",
    re: /\b(?:crouch(?:ing|ed)?|kneel(?:ing|ed)?|sit(?:ting)?|seated|lying|prone|jumping|mid-?air|action\s+pose|combat\s+pose|dynamic\s+pose|arms\s+crossed|crossed\s+arms|hugging)\b|蹲姿|坐姿|跪姿|抱胸|动态姿势|战斗姿势|跳跃姿势/i,
  },
];

function trimAtBoundary(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  // Avoid splitting UTF-16 surrogate pairs
  let end = maxUnits;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  const slice = text.slice(0, end).trimEnd();
  // Prefer clean boundary if it keeps >= 70% of the budget
  const lastSep = Math.max(slice.lastIndexOf(" "), slice.lastIndexOf(","), slice.lastIndexOf("，"), slice.lastIndexOf(";"));
  if (lastSep >= Math.floor(end * 0.7)) {
    return slice.slice(0, lastSep).replace(/[,;，；\s]+$/, "");
  }
  return slice.replace(/[,;，；\s]+$/, "");
}

/**
 * Shared versioned 3D text prompt composition for Voxa and provider adapters.
 * - Injects the canonical T-pose (default) or explicit A-pose clause ONLY for `text-to-3d` humanoid requests.
 * - Never injects into `image-to-3d` mode or `static`/`articulated-vehicle` prop/vehicle prompts.
 * - Strictly enforces `maxChars` in UTF-16 code units (default 600 for Voxa): reserves the pose clause
 *   first, preserves core appearance/gear, drops optional style padding first, and surfaces conflicts.
 */
export function composeModel3dPromptForProfile(input: ComposeModel3dPromptInput): ComposeModel3dPromptResult {
  const rawBase = input.prompt.trim();
  const mode = input.mode ?? "text-to-3d";
  const maxChars = input.maxChars ?? MAX_VOXA_PROMPT_CHARS;
  const stylePadding = input.optionalStylePadding?.trim() ?? "";

  if (mode === "image-to-3d" || input.assetProfile !== "animated-humanoid") {
    return {
      prompt: rawBase,
      poseClauseApplied: false,
      droppedStylePadding: false,
      truncatedBasePrompt: false,
      conflicts: [],
      codeUnits: rawBase.length,
    };
  }

  const encodingVersion = input.poseEncodingVersion ?? VOXA_HUMANOID_POSE_PROMPT_VERSION;
  const isV1 = encodingVersion === "humanoid-pose-v1";
  const tposeClause = isV1 ? CANONICAL_HUMANOID_TPOSE_CLAUSE_V1 : CANONICAL_HUMANOID_TPOSE_CLAUSE;
  const posePreset: HumanoidPosePreset = input.posePreset ??
    (isV1
      ? (rawBase.includes(CANONICAL_HUMANOID_TPOSE_CLAUSE_V1) ? "t-pose" : "a-pose")
      : (rawBase.includes(CANONICAL_HUMANOID_APOSE_CLAUSE) && !rawBase.includes(CANONICAL_HUMANOID_TPOSE_CLAUSE)
          ? "a-pose"
          : "t-pose"));
  const clause = posePreset === "t-pose" ? tposeClause : CANONICAL_HUMANOID_APOSE_CLAUSE;
  if (!Number.isSafeInteger(maxChars) || maxChars < clause.length) throw new RangeError("Voxa prompt budget cannot contain the full humanoid pose clause");
  const base = rawBase
    .replaceAll(CANONICAL_HUMANOID_APOSE_CLAUSE, " ")
    .replaceAll(CANONICAL_HUMANOID_TPOSE_CLAUSE, " ")
    .replaceAll(CANONICAL_HUMANOID_TPOSE_CLAUSE_V1, " ")
    .trim();
  const conflicts: string[] = [];
  for (const { code, re } of POSE_CONFLICT_PATTERNS) {
    if (re.test(base)) conflicts.push(code);
  }

  // Reserve the pose clause FIRST, then fit core appearance/gear, then optional style padding.
  const budgetForBaseAndStyle = Math.max(0, maxChars - clause.length - 1);
  let chosenBase = base;
  let truncatedBasePrompt = false;
  let droppedStylePadding = false;

  if (chosenBase.length > budgetForBaseAndStyle) {
    chosenBase = trimAtBoundary(chosenBase, budgetForBaseAndStyle);
    truncatedBasePrompt = true;
    droppedStylePadding = stylePadding.length > 0;
  } else if (stylePadding.length > 0) {
    const withStyle = chosenBase.length > 0 ? `${chosenBase} ${stylePadding}` : stylePadding;
    if (withStyle.length <= budgetForBaseAndStyle) {
      chosenBase = withStyle;
    } else {
      droppedStylePadding = true;
    }
  }

  const finalPrompt = chosenBase.length > 0 ? `${chosenBase} ${clause}` : clause;
  return {
    prompt: finalPrompt,
    poseClauseApplied: true,
    posePreset,
    poseEncodingVersion: encodingVersion,
    droppedStylePadding,
    truncatedBasePrompt,
    conflicts,
    codeUnits: finalPrompt.length,
  };
}

/** Zero-Blender standard 3D asset targets (50k standard, 100k hero/player-controlled, 2K textures, Draco on). */
export const MODEL3D_STANDARD_POLYCOUNT = 50_000;
export const MODEL3D_HERO_POLYCOUNT = 100_000;
export const MODEL3D_TARGET_TEXTURE_SIZE = 2048;
export const MODEL3D_DRACO_DEFAULT = true;

export const MODEL3D_ASSET_TIERS = ["standard", "hero"] as const;
export const Model3dAssetTierSchema = z.enum(MODEL3D_ASSET_TIERS);
export type Model3dAssetTier = z.infer<typeof Model3dAssetTierSchema>;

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
  provider?: string;
  model?: string;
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

export const ELEVENLABS_SPEECH_VOICES: readonly SpeechVoiceInfo[] = [
  { id: "JBFqnCBsd6RMkjVDRZzb", label: "George（沉稳叙事·默认）", gender: "male", tone: "温暖磁性、开场旁白" },
  { id: "EXAVITQu4vr4xnSDxMaL", label: "Sarah（清晰女声·推荐）", gender: "female", tone: "自然流畅、角色引导" },
  { id: "TX3LPaxmHKxFdv7VOQHJ", label: "Liam（年轻男声）", gender: "male", tone: "轻快利落、互动对话" },
  { id: "XB0fDUnXU5powFXDhCwa", label: "Charlotte（温柔女声）", gender: "female", tone: "柔和细腻、治愈剧情" },
  { id: "pNInz6obpgDQGcFmaJgB", label: "Adam（低沉男声）", gender: "male", tone: "厚重有力、史诗解说" },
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

// Shared by downloads, workspace adoption and browser preview (images, audio).
export const MAX_MEDIA_FILE_BYTES = 16 * 1024 * 1024;
export const AUDIO_ASSET_EXTENSIONS = {
  "audio/wav": ".wav",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "audio/flac": ".flac",
  "audio/mp4": ".m4a",
} as const;
export const AudioAssetMediaTypeSchema = z.enum(Object.keys(AUDIO_ASSET_EXTENSIONS) as [
  keyof typeof AUDIO_ASSET_EXTENSIONS,
  ...(keyof typeof AUDIO_ASSET_EXTENSIONS)[],
]);
export type AudioAssetMediaType = z.infer<typeof AudioAssetMediaTypeSchema>;
// Raw 3D GLB generations (Voxa3D / Tripo / Meshy textured meshes before optimization).
export const MAX_MODEL3D_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_AUTOMATIC_MODEL3D_PREVIEW_BYTES = 20 * 1024 * 1024;
export const MediaOperationIdSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const MediaOperationKindSchema = z.enum(["image", "speech", "sfx", "music", "model3d"]);
export type MediaOperationKind = z.infer<typeof MediaOperationKindSchema>;

export const SfxGenerationRequestSchema = z
  .object({
    prompt: z.string().trim().min(1).max(2000),
    providerId: z.string().trim().min(1).max(64).optional(),
    model: z.string().trim().min(1).max(160).optional(),
    durationSec: z.number().finite().min(0.5).max(30).optional(),
    promptInfluence: z.number().finite().min(0).max(1).optional(),
    loop: z.boolean().optional(),
    preset: AudioPresetIdSchema.optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type SfxGenerationRequest = z.infer<typeof SfxGenerationRequestSchema>;

export const SfxGenerationResultSchema = z
  .object({
    bytesBase64: z.string().min(1),
    mediaType: AudioAssetMediaTypeSchema,
    sampleRate: z.number().int().positive(),
    durationSec: z.number().finite().nonnegative(),
    provider: z.string().min(1),
    model: z.string().min(1),
    costUsd: z.number().finite().nonnegative().default(0),
  })
  .strict();
export type SfxGenerationResult = z.infer<typeof SfxGenerationResultSchema>;

export const MusicGenerationRequestSchema = z
  .object({
    prompt: z.string().trim().min(1).max(2000),
    providerId: z.string().trim().min(1).max(64).optional(),
    model: z.string().trim().min(1).max(160).optional(),
    durationSec: z.number().finite().min(3).max(180).optional(),
    instrumental: z.boolean().optional(),
    loop: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type MusicGenerationRequest = z.infer<typeof MusicGenerationRequestSchema>;

export const MusicGenerationResultSchema = z
  .object({
    bytesBase64: z.string().min(1),
    mediaType: AudioAssetMediaTypeSchema,
    sampleRate: z.number().int().positive(),
    durationSec: z.number().finite().nonnegative(),
    provider: z.string().min(1),
    model: z.string().min(1),
    costUsd: z.number().finite().nonnegative().default(0),
  })
  .strict();
export type MusicGenerationResult = z.infer<typeof MusicGenerationResultSchema>;

export const VOXA_MAX_ANIMATION_CLIPS = 5;
export const VOXA_ALLOWED_ANIMATION_PRESETS = ["idle", "walk", "run", "wave", "combat_idle"] as const;
export type VoxaAnimationPreset = (typeof VOXA_ALLOWED_ANIMATION_PRESETS)[number];
export const VOXA_DEFAULT_ANIMATION_PRESETS: readonly VoxaAnimationPreset[] = ["idle", "walk", "run"];

export const Model3dAnimationPromptItemSchema = z
  .object({
    clipName: z.string().trim().min(1).max(64),
    prompt: z.string().trim().min(1).max(1024),
  })
  .strict();
export type Model3dAnimationPromptItem = z.infer<typeof Model3dAnimationPromptItemSchema>;

export const Model3dAnimationActionsSchema = z
  .record(
    z.string().trim().min(1).max(64),
    z.union([z.number().int().min(0).max(100_000), z.string().trim().min(1).max(1024)]),
  )
  .refine((rec) => Object.keys(rec).length >= 1 && Object.keys(rec).length <= 10, {
    message: "animationActions must define between 1 and 10 semantic slots",
  });
export type Model3dAnimationActions = z.infer<typeof Model3dAnimationActionsSchema>;

export const Model3dGenerationRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(128),
    providerAccountId: z.string().trim().min(1).max(128).default("default"),
    prompt: z.string().trim().min(1).max(8000),
    providerId: z.string().trim().min(1).max(64).optional(),
    modelId: z.string().trim().min(1).max(160).optional(),
    mode: z.enum(["text-to-3d", "image-to-3d"]).default("text-to-3d"),
    referenceImage: MediaReferenceImageSchema.optional(),
    targetPolycount: z.number().int().min(100).max(300_000).optional(),
    assetTier: Model3dAssetTierSchema.optional(),
    assetProfile: z.enum(["static", "animated-humanoid", "articulated-vehicle"]).optional(),
    posePreset: HumanoidPosePresetSchema.optional(),
    poseEncodingVersion: z.string().trim().min(1).max(64).optional(),
    texture: z.boolean().default(true),
    pbr: z.boolean().default(true),
    rig: z.boolean().default(false),
    animationPreset: z.string().trim().min(1).max(128).optional(),
    animationPresets: z.array(z.string().trim().min(1).max(128)).min(1).max(10).optional(),
    animationActions: Model3dAnimationActionsSchema.optional(),
    animationPrompts: z.array(Model3dAnimationPromptItemSchema).min(1).max(VOXA_MAX_ANIMATION_CLIPS).optional(),
    animationInPlace: z.boolean().optional(),
  })
  .strict();
export type Model3dGenerationRequest = z.infer<typeof Model3dGenerationRequestSchema>;

export const Model3dJobPollResultSchema = z
  .object({
    status: z.enum(["pending", "running", "completed", "failed", "unknown_outcome"]),
    confirmedNotExecuted: z.boolean().optional(),
    providerJobId: z.string().min(1),
    progressPct: z.number().finite().min(0).max(100).optional(),
    downloadUrl: z.string().url().optional(),
    mediaType: z.literal("model/gltf-binary").optional(),
    costUsd: z.number().finite().nonnegative().optional(),
    errorMessage: z.string().optional(),
    exportFallbackReason: z.string().optional(),
    warning: z.string().optional(),
  })
  .strict();
export type Model3dJobPollResult = z.infer<typeof Model3dJobPollResultSchema>;

export const GLB_RUNTIME_PROFILES = ["static", "animated-humanoid", "articulated-vehicle"] as const;
export type GlbRuntimeProfile = typeof GLB_RUNTIME_PROFILES[number];

export const ACTOR_BUDGET_TIERS = ["hero", "humanoid_actor", "creature_actor", "vehicle_prop", "environment_prop"] as const;
export type ActorBudgetTier = typeof ACTOR_BUDGET_TIERS[number];

export interface GlbRuntimeIntake {
  readonly profile: GlbRuntimeProfile;
  readonly status: "eligible-for-scene-review" | "source-only";
  readonly issues: readonly ("not-self-contained" | "no-drawable-geometry" | "triangle-budget" | "byte-budget" |
    "texture-dimension-budget" | "missing-humanoid-rig" | "missing-independent-wheels" | "unverified-compressed-geometry" |
    "invalid-skinning" | "unsupported-skinning-influences")[];
  readonly actual: {
    readonly triangles: number;
    readonly bytes: number;
    readonly textures: number;
    readonly mappedHumanoidCoverage: number;
    readonly jointCount: number;
    readonly animationClips: number;
    readonly wheelNodes: number;
    readonly hasUsableHumanoidRig: boolean;
    readonly animationReadiness?: "clips" | "rigged-no-clips" | "static";
  };
  readonly budget: { readonly triangles: number; readonly bytes: number; readonly maxTextureDimension?: number };
  /** Import checks do not establish pose, animation quality, camera readability, or achieved FPS. */
  readonly sceneReviewRequired: true;
}

export type Model3dGenerationOutcome =
  | {
      outcome: "completed";
      bytes: Uint8Array;
      mediaType: "model/gltf-binary";
      provider: string;
      model: string;
      providerJobId?: string;
      costUsd?: number;
      rigged?: boolean;
      rigFallbackReason?: string;
      animationPresetApplied?: string;
      animationClipMap?: Record<string, string>;
      checkTaskId?: string;
      rigTaskId?: string;
      animationTaskId?: string;
      remeshTaskId?: string;
      voxaModelId?: string;
      rigInputGlbHash?: string;
      rigActionSetFingerprint?: string;
      rigSettledResultHash?: string;
      exportFallbackReason?: string;
      warning?: string;
    }
  | {
      outcome: "pending";
      provider: string;
      model: string;
      jobId?: string;
      providerJobId?: string;
      progressPct?: number;
      elapsedMs?: number;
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

export type ImageAssetGenerationOutcome =
  | {
      outcome: "completed";
      bytesBase64: string;
      mediaType: "image/png" | "image/jpeg" | "image/webp";
      provider: string;
      model: string;
      costUsd?: number;
      providerJobId?: string;
      appliedArtDirection?: boolean;
      transparentBackground?: boolean;
    }
  | {
      outcome: "pending";
      provider: string;
      model: string;
      jobId?: string;
      providerJobId?: string;
      progressPct?: number;
      elapsedMs?: number;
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

export type SpeechAssetGenerationOutcome =
  | ({ outcome: "completed" } & TtsGenerationResult & { providerJobId?: string })
  | {
      outcome: "pending";
      provider: string;
      model: string;
      jobId?: string;
      providerJobId?: string;
      progressPct?: number;
      elapsedMs?: number;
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

export type AudioAssetGenerationOutcome =
  | ({ outcome: "completed"; journaled?: false; jobId?: string } & SfxGenerationResult)
  | {
      outcome: "pending" | "failed" | "unknown_outcome";
      provider: string;
      model: string;
      jobId?: string;
      providerJobId?: string;
      errorMessage?: string;
      progressPct?: number;
      elapsedMs?: number;
      retryable?: boolean;
    };

export const MediaJobCollectionOptionsSchema = z
  .object({
    outputPath: z.string().trim().min(1).max(320).optional(),
    transparentBackground: z.boolean().optional(),
    appliedArtDirection: z.boolean().optional(),
    assetProfile: z.enum(GLB_RUNTIME_PROFILES).optional(),
    posePreset: HumanoidPosePresetSchema.optional(),
    assetTier: Model3dAssetTierSchema.optional(),
    assetUsage: z.enum(["realtime", "source"]).optional(),
    maxGameTriangles: z.number().int().min(100).max(300_000).optional(),
    requestedPolycount: z.number().int().min(100).max(300_000).optional(),
    expectedOutputBaseHash: z.string().refine(isValidSha256Hex).nullable().optional(),
  })
  .strict();
export type MediaJobCollectionOptions = z.infer<typeof MediaJobCollectionOptionsSchema>;

export const VoxaAnimationSubtaskCheckpointSchema = z
  .object({
    slot: z.string().trim().min(1).max(64),
    clipName: z.string().trim().min(1).max(64),
    kind: z.enum(["preset", "prompt"]),
    value: z.string().trim().min(1).max(1024),
    idempotencyKey: z.string().trim().min(1).max(160),
    taskId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
    status: z.enum(["pending", "submitted", "completed", "failed"]),
  })
  .strict();
export type VoxaAnimationSubtaskCheckpoint = z.infer<typeof VoxaAnimationSubtaskCheckpointSchema>;

export const MediaJobCheckpointSchema = z
  .object({
    voxaExportStarted: z.literal(true).optional(),
    voxaExportId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
    voxaExportPolycount: z.number().int().min(100).max(300_000).optional(),
    voxaExportTextureSize: z.number().int().min(64).max(4096).optional(),
    voxaExportStartedAt: z.string().datetime().optional(),
    voxaExportFallbackReason: z.string().min(1).max(500).optional(),
    voxaModelId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
    voxaRigSourceModelId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
    voxaRemeshTaskId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
    voxaRemeshIdempotencyKey: z.string().trim().min(1).max(160).optional(),
    voxaRemeshTargetFaces: z.number().int().min(100).max(2_100_000).optional(),
    voxaRigIdempotencyKey: z.string().trim().min(1).max(160).optional(),
    voxaRiggedModelId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
    voxaRigVersionId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
    voxaAnimationSubtasks: z.array(VoxaAnimationSubtaskCheckpointSchema).max(10).optional(),
    falQueueEndpointFingerprint: z.string().refine(isValidSha256Hex).optional(),
    rigCheckTaskId: z.string().trim().min(1).max(160).optional(),
    rigTaskId: z.string().trim().min(1).max(160).optional(),
    animationTaskId: z.string().trim().min(1).max(160).optional(),
    rigInputGlbHash: z.string().refine(isValidSha256Hex).optional(),
    rigActionSetFingerprint: z.string().refine(isValidSha256Hex).optional(),
    rigSettledResultHash: z.string().refine(isValidSha256Hex).optional(),
    rigStage: z
      .enum([
        "check_submitting",
        "check_submitted",
        "check_completed",
        "remesh_submitting",
        "remesh_submitted",
        "remesh_completed",
        "rig_submitting",
        "rig_submitted",
        "rig_completed",
        "animation_submitting",
        "animation_submitted",
        "animation_completed",
        "settled",
        "fallback_base",
      ])
      .optional(),
    rigType: z.string().trim().min(1).max(64).optional(),
  })
  .strict();
export type MediaJobCheckpoint = z.infer<typeof MediaJobCheckpointSchema>;

export type MediaAssetOperationResult =
  | {
      kind: "image";
      operationId: string;
      result: ImageAssetGenerationOutcome;
      collectionOptions?: MediaJobCollectionOptions | null;
    }
  | {
      kind: "speech";
      operationId: string;
      result: SpeechAssetGenerationOutcome;
      collectionOptions?: MediaJobCollectionOptions | null;
    }
  | {
      kind: "sfx" | "music";
      operationId: string;
      result: AudioAssetGenerationOutcome;
      collectionOptions?: MediaJobCollectionOptions | null;
    }
  | {
      kind: "model3d";
      operationId: string;
      result: Model3dGenerationOutcome;
      collectionOptions?: MediaJobCollectionOptions | null;
    };

export const Model3dResumeSettingsSchema = z.object({
  protocol: Model3dAdapterProtocolSchema,
  endpointFingerprint: z.string().refine(isValidSha256Hex),
  mode: z.enum(["text-to-3d", "image-to-3d"]),
  refine: z.boolean(),
  pbr: z.boolean(),
  targetPolycount: z.number().int().min(100).max(300_000).optional(),
  assetTier: Model3dAssetTierSchema.optional(),
  assetProfile: z.enum(["static", "animated-humanoid", "articulated-vehicle"]).optional(),
  posePreset: HumanoidPosePresetSchema.optional(),
  poseEncodingVersion: z.string().trim().min(1).max(64).optional(),
  rig: z.boolean().optional(),
  rigAttemptStarted: z.literal(true).optional(),
  animationPreset: z.string().trim().min(1).max(128).optional(),
  animationPresets: z.array(z.string().trim().min(1).max(128)).min(1).max(10).optional(),
  animationActions: Model3dAnimationActionsSchema.optional(),
  animationPrompts: z.array(Model3dAnimationPromptItemSchema).min(1).max(VOXA_MAX_ANIMATION_CLIPS).optional(),
  animationInPlace: z.boolean().optional(),
}).strict();
export type Model3dResumeSettings = z.infer<typeof Model3dResumeSettingsSchema>;

export const MediaJobKindSchema = z.enum(["image", "speech", "sfx", "music", "model3d"]);
export type MediaJobKind = z.infer<typeof MediaJobKindSchema>;

export const MediaJobStatusSchema = z.enum([
  "queued",
  "claimed",
  "submitted",
  "completed",
  "failed",
  "unknown_outcome",
]);
export type MediaJobStatus = z.infer<typeof MediaJobStatusSchema>;

export const MediaJobRecordSchema = z
  .object({
    jobId: z.string().min(1),
    projectId: z.string().min(1),
    kind: MediaJobKindSchema,
    providerId: z.string().min(1),
    providerAccountId: z.string().min(1),
    model: z.string().min(1),
    idempotencyKey: z.string().min(1),
    requestFingerprint: z.string().refine(isValidSha256Hex),
    status: MediaJobStatusSchema,
    providerJobId: z.string().min(1).nullable(),
    previewProviderJobId: z.string().min(1).nullable().optional(),
    refineProviderJobId: z.string().min(1).nullable().optional(),
    model3dResume: Model3dResumeSettingsSchema.nullable().optional(),
    collectionOptions: MediaJobCollectionOptionsSchema.nullable().optional(),
    checkpoint: MediaJobCheckpointSchema.nullable().optional(),
    localPath: z.string().min(1).nullable(),
    contentHash: z.string().refine(isValidSha256Hex).nullable(),
    mediaType: z.string().min(1).nullable(),
    costUsd: z.number().finite().nonnegative(),
    confirmedNotExecuted: z.boolean(),
    errorMessage: z.string().nullable(),
    resultJson: z.string().nullable(),
    ownerPid: z.number().int().positive().nullable(),
    version: z.number().int().positive(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict();
export type MediaJobRecord = z.infer<typeof MediaJobRecordSchema>;

/** Classify persisted diagnostics too: the journal can outlive the transport error object. */
export function isVoxaGenerationFeatureDisabled(message: string | undefined): boolean {
  return typeof message === "string" &&
    /^Voxa3D MCP (?:tool )?(?:text_to_3d|image_to_3d)\b[^\n]*\bfeature_disabled\b/i.test(message);
}
