import { z } from "zod";
import { SafeNonNegativeIntSchema } from "./artifact.js";
import { DirectorSpecSchema, OriginalIdeaDirectionSchema, type ArtDirection, type CodingSkill } from "./creative.js";
import { WorkspaceEditConflictSchema, type TurnCommand } from "./turn.js";

/**
 * Narrow, SDK-agnostic runtime events emitted to UI/CLI/Bridge.
 * Never leak raw Pi SDK or third-party CLI event objects across package boundaries.
 */
export const RuntimeEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("turn_started"),
    commandId: z.string().min(1),
    attemptId: z.string().min(1),
    baseRevision: SafeNonNegativeIntSchema,
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("assistant_delta"),
    attemptId: z.string().min(1),
    text: z.string(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("thinking_pulse"),
    attemptId: z.string().min(1),
    thinkingChars: SafeNonNegativeIntSchema,
    thinkingSnippet: z.string().max(400).optional(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("agent_wait_state"),
    attemptId: z.string().min(1),
    state: z.enum(["quiet", "extended", "clear"]),
    phase: z.enum(["provider", "tool", "approval"]),
    silentForMs: SafeNonNegativeIntSchema,
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("tool_started"),
    attemptId: z.string().min(1),
    callId: z.string().min(1),
    toolName: z.string().min(1),
    target: z.string().max(180).optional(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("tool_finished"),
    attemptId: z.string().min(1),
    callId: z.string().min(1),
    toolName: z.string().min(1),
    ok: z.boolean(),
    durationMs: SafeNonNegativeIntSchema,
    summary: z.string().max(240).optional(),
    errorMessage: z.string().optional(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("build_started"),
    attemptId: z.string().min(1),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("build_finished"),
    attemptId: z.string().min(1),
    ok: z.boolean(),
    artifactDigestLabel: z.string().optional(),
    durationMs: SafeNonNegativeIntSchema,
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("playtest_started"),
    attemptId: z.string().min(1),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("playtest_finished"),
    attemptId: z.string().min(1),
    promotable: z.boolean(),
    passedCount: SafeNonNegativeIntSchema,
    totalCount: SafeNonNegativeIntSchema,
    durationMs: SafeNonNegativeIntSchema,
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("turn_settled"),
    attemptId: z.string().min(1),
    committedRevision: z.number().int().positive(),
    summary: z.string().min(1),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("turn_failed"),
    attemptId: z.string().min(1),
    code: z.string().min(1),
    message: z.string().min(1),
    keptRevision: z.number().int().positive().nullable(),
    workspaceConflict: WorkspaceEditConflictSchema.optional(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("ai_repair_started"),
    attemptId: z.string().min(1),
    repairAttempt: z.number().int().positive(),
    stage: z.enum(["validation", "build", "playtest"]),
    reason: z.string().min(1),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("asset_generated"),
    attemptId: z.string().min(1),
    assetId: z.string().min(1),
    filename: z.string().min(1),
    mediaType: z.enum([
      "image/png",
      "image/jpeg",
      "image/webp",
      "audio/wav",
      "audio/mpeg",
      "audio/ogg",
      "model/gltf-binary",
    ]),
    source: z.enum([
      "codex-inline",
      "codex-image",
      "byok-image",
      "gemini-image",
      "gemini-tts",
      "procedural-audio",
      "ai-image",
      "ai-speech",
      "ai-sfx",
      "ai-music",
      "ai-model3d",
      "blender-convert",
      "asset-library",
    ]),
    prompt: z.string().optional(),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("turn_cancelled"),
    attemptId: z.string().min(1),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("plan_proposed"),
    attemptId: z.string().min(1),
    planId: z.string().min(1),
    title: z.string().min(1),
    baseSourceRev: z.string().min(1),
    timestamp: z.string().datetime(),
  }),
  z.object({
    type: z.literal("questionnaire_requested"),
    attemptId: z.string().min(1),
    questionnaireId: z.string().min(1),
    questionCount: z.number().int().positive(),
    timestamp: z.string().datetime(),
  }),
]);
export type RuntimeEvent = z.infer<typeof RuntimeEventSchema>;

export const UserPromptImageAttachmentSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(160).optional(),
    mediaType: z.enum(["image/png", "image/jpeg", "image/webp"]),
    dataUrl: z
      .string()
      .min(20)
      .max(12 * 1024 * 1024)
      .refine(
        (v) => /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(v.trim()),
        "Attachment must be a valid base64 PNG/JPEG/WebP data URL",
      ),
  })
  .strict();
export type UserPromptImageAttachment = z.infer<typeof UserPromptImageAttachmentSchema>;

export const GeneratedTurnImageSchema = z.object({
  id: z.string().min(1),
  filename: z.string().min(1),
  mediaType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  dataBase64: z.string().min(1),
  prompt: z.string().optional(),
  source: z.enum(["codex-inline", "codex-image", "byok-image", "gemini-image", "ai-image"]),
});
export type GeneratedTurnImage = z.infer<typeof GeneratedTurnImageSchema>;

export const AiRepairFeedbackSchema = z.object({
  round: z.number().int().positive(),
  stage: z.enum(["validation", "build", "playtest"]),
  summary: z.string().min(1),
  details: z.array(z.string()),
  screenshotDataUrls: z.array(z.string().min(1)).max(4).optional(),
  seed: z.number().int().optional(),
  startSceneId: z.string().min(1).optional(),
});
export type AiRepairFeedback = z.infer<typeof AiRepairFeedbackSchema>;

export const TurnQuestionnaireQuestionSchema = z.object({
  id: z.string().min(1).max(64),
  question: z.string().min(1).max(240),
  options: z.array(z.string().min(1).max(160)).min(2).max(6),
  multiSelect: z.boolean().default(false),
});
export type TurnQuestionnaireQuestion = z.infer<typeof TurnQuestionnaireQuestionSchema>;

export const TurnQuestionnaireSchema = z.object({
  questionnaireId: z.string().min(1),
  title: z.string().min(1).max(120).optional(),
  questions: z.array(TurnQuestionnaireQuestionSchema).min(1).max(3),
  baseSourceRev: z.string().min(1).optional(),
  createdAt: z.string().datetime(),
});
export type TurnQuestionnaire = z.infer<typeof TurnQuestionnaireSchema>;

export const ExecutionPlanStepSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(240),
  detail: z.string().min(1),
});
export type ExecutionPlanStep = z.infer<typeof ExecutionPlanStepSchema>;

export const ExecutionPlanProposalSchema = z.object({
  planId: z.string().min(1),
  title: z.string().min(1).max(240),
  summary: z.string().min(1),
  directorSpec: DirectorSpecSchema.optional(),
  steps: z.array(ExecutionPlanStepSchema).min(1).max(16),
  prompt: z.string().min(1),
  baseSourceRev: z.string().min(1),
  baseRevision: SafeNonNegativeIntSchema,
  createdAt: z.string().datetime(),
});
export type ExecutionPlanProposal = z.infer<typeof ExecutionPlanProposalSchema>;

export const EnhancePromptRequestSchema = z.object({
  prompt: z.string().trim().min(1),
  scope: z.enum(["first-playable", "prepare-original"]).optional(),
  requestId: z.string().trim().min(1).max(128).optional(),
  projectId: z.string().min(1).optional(),
  projectSessionId: z.string().min(1).optional(),
  engineId: z.string().min(1).optional(),
  projectName: z.string().min(1).optional(),
});
export type EnhancePromptRequest = z.infer<typeof EnhancePromptRequestSchema>;

export const CancelEnhancePromptRequestSchema = z.object({
  requestId: z.string().trim().min(1).max(128).optional(),
});
export type CancelEnhancePromptRequest = z.infer<typeof CancelEnhancePromptRequestSchema>;

export const EnhancePromptResultSchema = z.object({
  originalPrompt: z.string().min(1),
  enhancedPrompt: z.string().min(1),
  direction: OriginalIdeaDirectionSchema.optional(),
  preparationId: z.string().uuid().optional(),
  engineId: z.enum(["phaser-2d", "three-3d", "godot-4"]).optional(),
  provider: z.string().optional(),
  modelId: z.string().optional(),
  costUsd: z.number().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
});
export type EnhancePromptResult = z.infer<typeof EnhancePromptResultSchema>;

export const AiEngineModeSchema = z.enum(["pi-byok", "codex-cli", "claude-code", "acp-cli"]);
export type AiEngineMode = z.infer<typeof AiEngineModeSchema>;

export const DEPLOY_CREDENTIAL_PROVIDER_IDS = ["cloudflare-pages", "s3-r2", "github-pages"] as const;

export function isDeployCredentialId(providerId: string): boolean {
  const id = providerId.trim().toLowerCase();
  return id.startsWith("deploy:") || DEPLOY_CREDENTIAL_PROVIDER_IDS.some((provider) => provider === id);
}

export const ByokPresetIdSchema = z.enum([
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
  "custom-openai",
]);
export type ByokPresetId = z.infer<typeof ByokPresetIdSchema>;

export const ByokApiProtocolSchema = z.enum([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]);
export type ByokApiProtocol = z.infer<typeof ByokApiProtocolSchema>;

export const ByokThinkingLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ByokThinkingLevel = z.infer<typeof ByokThinkingLevelSchema>;

export const ByokProviderProfileSchema = z.object({
  modelId: z.string().min(1).optional(),
  baseUrl: z.string().trim().optional(),
  apiProtocol: ByokApiProtocolSchema.optional(),
  thinkingLevel: ByokThinkingLevelSchema.optional(),
});
export type ByokProviderProfile = z.infer<typeof ByokProviderProfileSchema>;

export const ClaudeCodeEffortSchema = z.enum(["low", "medium", "high", "max"]);
export type ClaudeCodeEffort = z.infer<typeof ClaudeCodeEffortSchema>;

export const ClaudeCodePermissionModeSchema = z.enum([
  "default",
  "acceptEdits",
  "bypassPermissions",
]);
export type ClaudeCodePermissionMode = z.infer<typeof ClaudeCodePermissionModeSchema>;

export const AcpAgentIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "ACP agent id must be lowercase alphanumeric / ._-");
export type AcpAgentId = z.infer<typeof AcpAgentIdSchema>;

export const AcpPermissionModeSchema = z.enum(["auto", "accept-edits", "default"]);
export type AcpPermissionMode = z.infer<typeof AcpPermissionModeSchema>;

export const AcpAgentSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  binaryPath: z.string().trim().optional(),
  modelId: z.string().trim().optional(),
  effort: z.string().trim().optional(),
  permissionMode: AcpPermissionModeSchema.default("accept-edits"),
  sandbox: z.boolean().default(true),
});
export type AcpAgentSettings = z.infer<typeof AcpAgentSettingsSchema>;

export const AcpSettingsSchema = z.object({
  activeAgentId: AcpAgentIdSchema.default("antigravity"),
  agents: z.record(AcpAgentIdSchema, AcpAgentSettingsSchema).default({}),
});
export type AcpSettings = z.infer<typeof AcpSettingsSchema>;

export const ProviderCapabilitySchema = z.enum([
  "llm",
  "image",
  "video",
  "model3d",
  "speech",
  "sfx",
  "music",
]);
export type ProviderCapability = z.infer<typeof ProviderCapabilitySchema>;

export const ImageAdapterProtocolSchema = z.enum([
  "openai-images",
  "gemini-image",
  "openrouter-chat-image",
  "codex-cli",
]);
export type ImageAdapterProtocol = z.infer<typeof ImageAdapterProtocolSchema>;

export const SpeechAdapterProtocolSchema = z.enum([
  "openai-speech",
  "gemini-tts",
  "elevenlabs-tts",
  "minimax-tts",
]);
export type SpeechAdapterProtocol = z.infer<typeof SpeechAdapterProtocolSchema>;

export const SfxAdapterProtocolSchema = z.enum([
  "procedural-wav",
  "elevenlabs-sfx",
  "fal-sfx",
  "openai-compat-sfx",
]);
export type SfxAdapterProtocol = z.infer<typeof SfxAdapterProtocolSchema>;

export const MusicAdapterProtocolSchema = z.enum([
  "procedural-wav",
  "elevenlabs-music",
  "minimax-music",
  "fal-music",
  "openai-compat-music",
]);
export type MusicAdapterProtocol = z.infer<typeof MusicAdapterProtocolSchema>;

export const MINIMAX_SPEECH_VOICES = [
  { id: "male-qn-qingse", label: "青涩青年（男声·默认）", gender: "male", tone: "自然清新、角色对话" },
  { id: "female-shaonv", label: "活力少女（女声·推荐）", gender: "female", tone: "明快自然、引导与剧情" },
  { id: "male-qn-jingying", label: "沉稳精英（男声）", gender: "male", tone: "稳重清晰、旁白解说" },
  { id: "female-yujie", label: "御姐音色（女声）", gender: "female", tone: "磁性笃定、Boss 与剧情" },
  { id: "presenter_male", label: "播音男声（解说）", gender: "male", tone: "节奏利落、战斗播报" },
  { id: "presenter_female", label: "播音女声（解说）", gender: "female", tone: "清晰温暖、新手引导" },
] as const;

export const AUDIO_PROVIDER_DEFAULTS = {
  minimax: {
    baseUrl: "https://api.minimax.io/v1",
    speechModel: "speech-02-hd",
    musicModel: "music-3.0",
    voice: "male-qn-qingse",
  },
  fal: {
    baseUrl: "https://queue.fal.run",
    model: "fal-ai/stable-audio-25/text-to-audio",
    sfxModel: "cassetteai/sound-effects-generator",
    musicModel: "cassetteai/music-generator",
  },
} as const;

export const Model3dAdapterProtocolSchema = z.enum([
  "voxa-3d-mcp",
  "tripo-3d",
  "meshy-3d",
]);
export type Model3dAdapterProtocol = z.infer<typeof Model3dAdapterProtocolSchema>;

export const MediaModelRefSchema = z.object({
  providerId: z.string().trim().min(1).max(64),
  modelId: z.string().trim().min(1).max(160),
});
export type MediaModelRef = z.infer<typeof MediaModelRefSchema>;

const PersistedAudioModelRefSchema = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const match = /^([a-z0-9][a-z0-9._-]{0,63}):{1,2}(?!:)(.+)$/i.exec(value.trim());
  return match ? { providerId: match[1], modelId: match[2] } : value;
}, MediaModelRefSchema.nullable());

export const MediaDefaultsSchema = z.object({
  image: MediaModelRefSchema.nullable().optional(),
  video: MediaModelRefSchema.nullable().optional(),
  model3d: MediaModelRefSchema.nullable().optional(),
  speech: PersistedAudioModelRefSchema.optional(),
  sfx: PersistedAudioModelRefSchema.optional(),
  music: PersistedAudioModelRefSchema.optional(),
  defaultSpeechVoice: z.string().trim().min(1).max(64).optional(),
});
export type MediaDefaults = z.infer<typeof MediaDefaultsSchema>;

export const CustomProviderConfigSchema = z.object({
  id: z
    .string()
    .trim()
    .min(2)
    .max(48)
    .regex(/^[a-z0-9][a-z0-9._-]{1,47}$/, "Provider id must be lowercase alphanumeric / ._-"),
  displayName: z.string().trim().min(1).max(80),
  description: z.string().trim().max(200).optional(),
  enabled: z.boolean().default(true),
  baseUrl: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine((v) => /^https?:\/\//i.test(v), "Base URL must start with http:// or https://"),
  capabilities: z.array(ProviderCapabilitySchema).min(1).max(7),
  llmProtocol: ByokApiProtocolSchema.default("openai-completions"),
  imageProtocol: ImageAdapterProtocolSchema.optional(),
  speechProtocol: SpeechAdapterProtocolSchema.optional(),
  sfxProtocol: SfxAdapterProtocolSchema.optional(),
  musicProtocol: MusicAdapterProtocolSchema.optional(),
  model3dProtocol: Model3dAdapterProtocolSchema.optional(),
  llmModels: z.array(z.string().trim().min(1).max(160)).max(32).default([]),
  imageModels: z.array(z.string().trim().min(1).max(160)).max(32).default([]),
  speechModels: z.array(z.string().trim().min(1).max(160)).max(32).default([]),
  sfxModels: z.array(z.string().trim().min(1).max(160)).max(32).default([]),
  musicModels: z.array(z.string().trim().min(1).max(160)).max(32).default([]),
  model3dModels: z.array(z.string().trim().min(1).max(160)).max(32).default([]),
  defaultSpeechVoice: z.string().trim().min(1).max(64).optional(),
});
export type CustomProviderConfig = z.infer<typeof CustomProviderConfigSchema>;

export const BuiltinProviderOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  baseUrl: z.string().trim().max(512).optional(),
  imageModels: z.array(z.string().trim().min(1).max(160)).max(32).optional(),
  speechModels: z.array(z.string().trim().min(1).max(160)).max(32).optional(),
  sfxModels: z.array(z.string().trim().min(1).max(160)).max(32).optional(),
  musicModels: z.array(z.string().trim().min(1).max(160)).max(32).optional(),
  model3dModels: z.array(z.string().trim().min(1).max(160)).max(32).optional(),
  defaultSpeechVoice: z.string().trim().min(1).max(64).optional(),
});
export type BuiltinProviderOverride = z.infer<typeof BuiltinProviderOverrideSchema>;

export const CapabilityVoiceOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  gender: z.enum(["male", "female", "neutral"]).optional(),
  tone: z.string().optional(),
});
export type CapabilityVoiceOption = z.infer<typeof CapabilityVoiceOptionSchema>;

export const CapabilityModelOptionSchema = z.object({
  providerId: z.string().min(1),
  providerName: z.string().min(1),
  modelId: z.string().min(1),
  displayName: z.string().min(1),
  capability: ProviderCapabilitySchema,
  protocol: z.string().min(1),
  voices: z.array(CapabilityVoiceOptionSchema).optional(),
  supportsFreeformVoice: z.boolean().optional(),
});
export type CapabilityModelOption = z.infer<typeof CapabilityModelOptionSchema>;

export const ProviderCatalogEntrySchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string().min(1),
  kind: z.enum(["byok-cloud", "local-cli", "local-builtin", "custom"]),
  builtIn: z.boolean(),
  connected: z.boolean(),
  enabled: z.boolean(),
  hasSecret: z.boolean(),
  requiresSecret: z.boolean(),
  capabilities: z.array(ProviderCapabilitySchema),
  baseUrl: z.string().optional(),
  llmProtocol: ByokApiProtocolSchema.optional(),
  imageProtocol: ImageAdapterProtocolSchema.optional(),
  speechProtocol: SpeechAdapterProtocolSchema.optional(),
  sfxProtocol: SfxAdapterProtocolSchema.optional(),
  musicProtocol: MusicAdapterProtocolSchema.optional(),
  model3dProtocol: Model3dAdapterProtocolSchema.optional(),
  llmModels: z.array(z.string()).default([]),
  imageModels: z.array(z.string()).default([]),
  speechModels: z.array(z.string()).default([]),
  sfxModels: z.array(z.string()).default([]),
  musicModels: z.array(z.string()).default([]),
  model3dModels: z.array(z.string()).default([]),
  defaultSpeechVoice: z.string().optional(),
  statusHint: z.string().optional(),
});
export type ProviderCatalogEntry = z.infer<typeof ProviderCatalogEntrySchema>;

/** @deprecated Legacy M5.0 vendor-coupled settings retained strictly for automatic migration on read. */
export const MediaGenerationSettingsSchema = z.object({
  imageProvider: z.enum(["auto", "gemini", "codex"]).default("auto"),
  geminiImageModel: z.string().trim().min(1).default("gemini-2.5-flash-image"),
  geminiTtsModel: z.string().trim().min(1).default("gemini-3.1-flash-tts-preview"),
  geminiTtsVoice: z.string().trim().min(1).default("Sadaltager"),
});
export type MediaGenerationSettings = z.infer<typeof MediaGenerationSettingsSchema>;

export const MediaCapabilitiesStatusSchema = z.object({
  /** Unified list of all built-in + user-added providers with connection status & capability tags. */
  providers: z.array(ProviderCatalogEntrySchema).default([]),
  /** Ready selectable models grouped by capability across all connected & enabled providers. */
  availableModels: z
    .object({
      image: z.array(CapabilityModelOptionSchema).default([]),
      video: z.array(CapabilityModelOptionSchema).default([]),
      model3d: z.array(CapabilityModelOptionSchema).default([]),
      speech: z.array(CapabilityModelOptionSchema).default([]),
      sfx: z.array(CapabilityModelOptionSchema).default([]),
      music: z.array(CapabilityModelOptionSchema).default([]),
    })
    .default({}),
  /** Resolved effective default model per capability (null when no supporting provider is connected). */
  resolvedDefaults: z
    .object({
      image: CapabilityModelOptionSchema.nullable().default(null),
      video: CapabilityModelOptionSchema.nullable().default(null),
      model3d: CapabilityModelOptionSchema.nullable().default(null),
      speech: CapabilityModelOptionSchema.nullable().default(null),
      sfx: CapabilityModelOptionSchema.nullable().default(null),
      music: CapabilityModelOptionSchema.nullable().default(null),
    })
    .default({}),
  /** Creator-selected capability defaults (null/undefined means auto). */
  configuredDefaults: MediaDefaultsSchema.default({}),
  imageAvailable: z.boolean(),
  speechAvailable: z.boolean().default(false),
  sfxAvailable: z.boolean().default(true),
  musicAvailable: z.boolean().default(true),
  videoAvailable: z.boolean().default(false),
  model3dAvailable: z.boolean().default(false),
  /** Optional legacy summary fields kept purely for smooth transition; UI/runtime should use providers/resolvedDefaults. */
  activeImageProvider: z.string().optional(),
  geminiImageReady: z.boolean().optional(),
  codexImageReady: z.boolean().optional(),
  geminiTtsReady: z.boolean().optional(),
  geminiImageModel: z.string().optional(),
  geminiTtsModel: z.string().optional(),
  geminiTtsVoice: z.string().optional(),
});
export type MediaCapabilitiesStatus = z.infer<typeof MediaCapabilitiesStatusSchema>;

export const CodexProjectPermissionsSchema = z.object({
  shellNetworkMode: z.enum(["disabled", "project-allowed"]).default("disabled"),
  allowedMcpServers: z.array(z.string().min(1).max(128)).default([]),
});
export type CodexProjectPermissions = z.infer<typeof CodexProjectPermissionsSchema>;

export const DEFAULT_CLAUDE_CODE_SETTINGS = {
  enabled: false,
  permissionMode: "acceptEdits" as const,
};

export const DEFAULT_ACP_AGENT_SETTINGS: AcpAgentSettings = {
  enabled: false,
  permissionMode: "accept-edits",
  sandbox: true,
};

export const DEFAULT_ACP_SETTINGS: AcpSettings = {
  activeAgentId: "antigravity",
  agents: {
    antigravity: { ...DEFAULT_ACP_AGENT_SETTINGS },
  },
};

export const DEFAULT_MEDIA_GENERATION_SETTINGS: MediaGenerationSettings = {
  imageProvider: "auto",
  geminiImageModel: "gemini-2.5-flash-image",
  geminiTtsModel: "gemini-3.1-flash-tts-preview",
  geminiTtsVoice: "Sadaltager",
};

export const AiSettingsSchema = z.object({
  activeEngine: AiEngineModeSchema.default("pi-byok"),
  byok: z
    .object({
      presetId: ByokPresetIdSchema.default("openai"),
      providerId: z.string().min(1).default("openai"),
      modelId: z.string().min(1).default("gpt-4.1"),
      baseUrl: z.string().trim().optional(),
      apiProtocol: ByokApiProtocolSchema.optional(),
      thinkingLevel: ByokThinkingLevelSchema.optional(),
      providerProfiles: z
        .record(z.string().min(1).max(64), ByokProviderProfileSchema)
        .optional(),
    })
    .default({}),
  codex: z
    .object({
      enabled: z.boolean().default(false),
      binaryPath: z.string().trim().optional(),
      modelId: z.string().trim().optional(),
      reasoningEffort: z.string().trim().optional(),
      serviceTier: z.string().trim().min(1).max(40).optional(),
      imageGenerationEnabled: z.boolean().default(true),
      webSearchMode: z.enum(["cached", "live", "disabled"]).default("cached"),
      projectPermissions: z.record(z.string().min(1).max(128), CodexProjectPermissionsSchema).default({}),
    })
    .default({}),
  claudeCode: z
    .object({
      enabled: z.boolean().default(false),
      binaryPath: z.string().trim().optional(),
      modelId: z.string().trim().optional(),
      effort: ClaudeCodeEffortSchema.optional(),
      permissionMode: ClaudeCodePermissionModeSchema.default("acceptEdits"),
    })
    .optional(),
  acp: AcpSettingsSchema.optional(),
  providers: z.record(z.string().min(1).max(64), BuiltinProviderOverrideSchema).optional(),
  customProviders: z.array(CustomProviderConfigSchema).max(32).optional(),
  mediaDefaults: MediaDefaultsSchema.optional(),
  customInstructions: z.string().max(4000).optional(),
  media: MediaGenerationSettingsSchema.optional(),
});
export type AiSettings = z.infer<typeof AiSettingsSchema>;

export const ClaudeCodeModelInfoSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  alias: z.string().optional(),
});
export type ClaudeCodeModelInfo = z.infer<typeof ClaudeCodeModelInfoSchema>;

export const ClaudeCodeDiscoveryStatusSchema = z.object({
  found: z.boolean(),
  binaryPath: z.string().nullable(),
  realPath: z.string().nullable(),
  source: z.enum(["manual", "path", "login-shell", "common", "none"]),
  version: z.string().nullable(),
  compatible: z.boolean(),
  signedIn: z.boolean(),
  accountEmail: z.string().nullable(),
  subscriptionType: z.string().nullable().optional(),
  models: z.array(ClaudeCodeModelInfoSchema).default([]),
  diagnostic: z.string().nullable(),
  checkedAt: z.string().datetime(),
});
export type ClaudeCodeDiscoveryStatus = z.infer<typeof ClaudeCodeDiscoveryStatusSchema>;

export const AcpModelInfoSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  reasoningEfforts: z.array(z.string()).default([]),
});
export type AcpModelInfo = z.infer<typeof AcpModelInfoSchema>;

export const AcpQuotaBucketSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  window: z.string().min(1),
  remainingFraction: z.number().min(0).max(1),
  resetTime: z.string().optional(),
});
export type AcpQuotaBucket = z.infer<typeof AcpQuotaBucketSchema>;

export const AcpQuotaGroupSchema = z.object({
  name: z.string().min(1),
  buckets: z.array(AcpQuotaBucketSchema).default([]),
});
export type AcpQuotaGroup = z.infer<typeof AcpQuotaGroupSchema>;

export const AcpDiscoveryStatusSchema = z.object({
  agentId: AcpAgentIdSchema,
  displayName: z.string().min(1),
  found: z.boolean(),
  binaryPath: z.string().nullable(),
  realPath: z.string().nullable(),
  source: z.enum(["manual", "path", "login-shell", "common", "none"]),
  version: z.string().nullable(),
  compatible: z.boolean(),
  signedIn: z.boolean(),
  authStatus: z.enum(["signed-in", "signed-out", "unknown"]).default("unknown"),
  tierName: z.string().nullable().optional(),
  supportsHttpMcp: z.boolean().default(false),
  supportsFork: z.boolean().default(false),
  supportsImages: z.boolean().default(false),
  models: z.array(AcpModelInfoSchema).default([]),
  modes: z.array(z.string()).default([]),
  quotas: z.array(AcpQuotaGroupSchema).optional(),
  diagnostic: z.string().nullable(),
  loginCommand: z.string().nullable().optional(),
  checkedAt: z.string().datetime(),
});
export type AcpDiscoveryStatus = z.infer<typeof AcpDiscoveryStatusSchema>;

export const CodexModelServiceTierSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
});
export type CodexModelServiceTier = z.infer<typeof CodexModelServiceTierSchema>;

export const CodexModelInfoSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  reasoningEfforts: z.array(z.string()).default([]),
  serviceTiers: z.array(CodexModelServiceTierSchema).optional(),
});
export type CodexModelInfo = z.infer<typeof CodexModelInfoSchema>;

export const CodexDiscoveryStatusSchema = z.object({
  found: z.boolean(),
  binaryPath: z.string().nullable(),
  realPath: z.string().nullable(),
  source: z.enum(["manual", "bundled", "path", "login-shell", "common", "none"]),
  version: z.string().nullable(),
  compatible: z.boolean(),
  signedIn: z.boolean(),
  accountEmail: z.string().nullable(),
  models: z.array(CodexModelInfoSchema).default([]),
  discoveredMcpServers: z.array(z.string()).default([]),
  capabilities: z
    .object({
      apps: z.boolean(),
      hooks: z.boolean(),
      multiAgent: z.boolean(),
    })
    .optional(),
  imageGenerationAvailable: z.boolean(),
  diagnostic: z.string().nullable(),
  checkedAt: z.string().datetime(),
});
export type CodexDiscoveryStatus = z.infer<typeof CodexDiscoveryStatusSchema>;

export const ProjectCostSummarySchema = z.object({
  totalUsd: z.number().finite().nonnegative(),
  totalInputTokens: SafeNonNegativeIntSchema,
  totalOutputTokens: SafeNonNegativeIntSchema,
  llmTurns: SafeNonNegativeIntSchema,
  imageGenerations: SafeNonNegativeIntSchema,
});
export type ProjectCostSummary = z.infer<typeof ProjectCostSummarySchema>;

export const ChatHistoryItemSchema = z
  .object({
    id: z.string().min(1),
    role: z.enum(["user", "assistant", "compaction", "reset"]),
    text: z.string(),
    timestamp: z.string().optional(),
    toolSummary: z.string().optional(),
    adapterKind: z.string().min(1),
  })
  .strict();
export type ChatHistoryItem = z.infer<typeof ChatHistoryItemSchema>;

export const InterruptedTurnSummarySchema = z.object({
  attemptId: z.string().min(1),
  kind: z.enum(["create", "edit"]),
  status: z.enum(["cancelled", "failed", "rejected"]),
  baseRevision: SafeNonNegativeIntSchema,
  baseCasVersion: SafeNonNegativeIntSchema.optional(),
  baseSourceRev: z.string().min(1).optional(),
  candidateSourceRev: z.string().min(1).optional(),
  prompt: z.string().min(1),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
});
export type InterruptedTurnSummary = z.infer<typeof InterruptedTurnSummarySchema>;

export const RevisionDiffLineSchema = z
  .object({
    kind: z.enum(["context", "add", "del", "hunk"]),
    text: z.string(),
    oldLine: z.number().int().positive().optional(),
    newLine: z.number().int().positive().optional(),
    noNewlineAtEnd: z.boolean().optional(),
  })
  .strict();
export type RevisionDiffLine = z.infer<typeof RevisionDiffLineSchema>;

export const RevisionFileDiffEntrySchema = z
  .object({
    path: z.string().min(1),
    status: z.enum(["added", "modified", "deleted"]),
    addedLines: SafeNonNegativeIntSchema,
    removedLines: SafeNonNegativeIntSchema,
    isBinary: z.boolean(),
    truncated: z.boolean(),
    approximate: z.boolean().optional(),
    oldBytes: SafeNonNegativeIntSchema,
    newBytes: SafeNonNegativeIntSchema,
    lines: z.array(RevisionDiffLineSchema),
  })
  .strict();
export type RevisionFileDiffEntry = z.infer<typeof RevisionFileDiffEntrySchema>;

export const RevisionCodeDiffSchema = z
  .object({
    filesChanged: SafeNonNegativeIntSchema,
    totalAdded: SafeNonNegativeIntSchema,
    totalRemoved: SafeNonNegativeIntSchema,
    truncatedFiles: z.boolean().default(false),
    files: z.array(RevisionFileDiffEntrySchema),
  })
  .strict();
export type RevisionCodeDiff = z.infer<typeof RevisionCodeDiffSchema>;

export const AiRequestErrorCategorySchema = z.enum([
  "auth",
  "quota",
  "rate_limit",
  "context_length",
  "network",
  "cli_unavailable",
  "provider_disabled",
  "server",
  "unknown",
]);
export type AiRequestErrorCategory = z.infer<typeof AiRequestErrorCategorySchema>;

export const AiRequestErrorDiagnosisSchema = z
  .object({
    category: AiRequestErrorCategorySchema,
    titleZh: z.string().min(1),
    guidanceZh: z.string().min(1),
    suggestedSettingsTab: z.enum(["agent", "providers", "godot"]).optional(),
    httpStatus: z.number().int().positive().optional(),
    providerId: z.string().optional(),
    modelId: z.string().optional(),
    rawMessage: z.string().min(1),
    diagnosticText: z.string().min(1),
  })
  .strict();
export type AiRequestErrorDiagnosis = z.infer<typeof AiRequestErrorDiagnosisSchema>;

const REDACTED_SECRET = "[REDACTED_SECRET]";

/** Removes common credentials from messages in both the main process and renderer. */
export function scrubCredentialPatterns(text: string): string {
  return text
    .replace(/(\b(?:https?|socks[45][ah]?):\/\/)[^\s/?#<>"]+@(?=[^\s/?#<>"'])/gi, `$1${REDACTED_SECRET}@`)
    .replace(/(\b(?:(?:proxy-authorization|authorization|x-api-key|api[_-]?key|access[_-]?token|client[_-]?secret)["']?\s*[:=]|key\s*=)\s*)("[^"\r\n]*"|'[^'\r\n]*'|(?:basic|bearer)\s+(?:\[REDACTED_SECRET\]|[^\s,;\]}"']+)|\[REDACTED_SECRET\]|[^\s&#,;\[\]{}<>"']+)/gi,
      (_match, prefix: string, value: string) => {
        const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
        return `${prefix}${quote}${REDACTED_SECRET}${quote}`;
      })
    .replace(/(\bBearer\s+)(?:\[REDACTED_SECRET\]|[A-Za-z0-9._~+/=-]+)/gi, `$1${REDACTED_SECRET}`)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g, REDACTED_SECRET);
}

/** Media provider diagnostics can contain signed URLs, including credentials in their paths. */
export function scrubMediaProviderText(text: string): string {
  return scrubCredentialPatterns(text.replace(/\\\//g, "/")
    .replace(/https?:\/\/[^\s"'<>\x60]+/gi, "[REDACTED_SIGNED_URL]"))
    .replace(/\b(?:tsk|msy|sk|xi)_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_SECRET]")
    .replace(/(\bxi-api-key["']?\s*[:=]\s*["']?)[^\s,"';}]+/gi, "$1[REDACTED_SECRET]");
}

/**
 * Classifies an AI request or CLI error into a structured,
 * creator-friendly Chinese diagnostic card with actionable settings routing and copyable text.
 */
export function classifyAiRequestError(
  rawError: string,
  context?: { providerId?: string; modelId?: string; engine?: string },
): AiRequestErrorDiagnosis {
  const rawMessage = scrubCredentialPatterns(rawError.trim() || "未知错误");
  const lower = rawMessage.toLowerCase();
  const statusMatch = /\b(?:http\s*|status(?:\s*code)?[=:\s]+)(4\d\d|5\d\d)\b/i.exec(rawMessage);
  const httpStatus = statusMatch ? Number(statusMatch[1]) : undefined;
  const isCli =
    context?.engine === "codex-cli" ||
    context?.engine === "claude-code" ||
    context?.engine === "acp-cli" ||
    /\b(?:codex|claude[- ]code|claude cli|antigravity|agy\b|acp[- ]cli)\b/i.test(rawMessage);
  const authError = httpStatus === 401 || httpStatus === 403 ||
    /尚未配置.*api key|尚未保存.*api key|missing.*api.?key|invalid.?api.?key|incorrect api key|authentication|not authenticated|auth failed|unauthorized|permission.?denied|forbidden|api key not valid/i.test(rawMessage);

  let category: AiRequestErrorCategory = "unknown";
  let titleZh = "AI 请求未能完成";
  let guidanceZh = "请检查当前模型与网络连接后重试，或点击左下角切换其他可用模型。";
  let suggestedSettingsTab: "agent" | "providers" | "godot" | undefined = "providers";

  if (isCli && (authError || /未启用|未安装|未找到|not found|enoent|not signed in|signed out|未登录|log[ -]?in|incompatible|版本过低/i.test(lower))) {
    category = "cli_unavailable";
    titleZh = "本机 CLI 引擎未就绪或未登录";
    guidanceZh = "请打开「设置 → 对话大脑」检查本机 Codex / Claude Code / Antigravity (ACP) CLI 的安装路径、启用开关与登录状态。";
    suggestedSettingsTab = "agent";
  } else if (/已停用|provider.*disabled|服务商已停用/.test(rawMessage)) {
    category = "provider_disabled";
    titleZh = "当前 AI 服务商已停用";
    guidanceZh = "请打开「设置 → 服务商」重新开启该服务商开关，或在左下角切换到其他已启用模型。";
    suggestedSettingsTab = "providers";
  } else if (authError) {
    category = "auth";
    titleZh = "API Key 无效或未授权";
    guidanceZh = "请前往「设置 → 服务商」核对或重新填入该服务商的 API Key，并用「测试连接」确认权限有效。";
    suggestedSettingsTab = "providers";
  } else if (
    /insufficient_quota|quota|billing|credit|balance is too low|free_tier|payment required|exceeded your current quota/i.test(
      lower,
    ) ||
    httpStatus === 402
  ) {
    category = "quota";
    titleZh = "服务商额度或余额不足";
    guidanceZh = "当前 API Key 所在账户额度已耗尽或处于免费限额，请充值/绑定结算账户，或在左下角切换其他服务商或本地 CLI。";
    suggestedSettingsTab = "providers";
  } else if (
    /rate.?limit|too many requests|resource_exhausted|no_more_concurrent_tasks|concurrency limit|rpm|tpm/i.test(lower) ||
    httpStatus === 429
  ) {
    category = "rate_limit";
    titleZh = "触发服务商频率限制（429）";
    guidanceZh = "请求过于频繁或达到并发上限，建议稍等 10–30 秒后重试，或临时切换到其他备用模型。";
    suggestedSettingsTab = "agent";
  } else if (
    /context.?length|maximum context|token.?limit|too many tokens|prompt is too long|input is too long|max_tokens/i.test(
      lower,
    )
  ) {
    category = "context_length";
    titleZh = "对话上下文超出模型长度限制";
    guidanceZh = "请点击创作流右上角「压缩上下文」或「新开对话」释放上下文窗口（不会影响当前游戏版本），再重试。";
    suggestedSettingsTab = undefined;
  } else if (
    /enotfound|econnrefused|econnreset|etimedout|timeout|timed out|无响应超时|超过最大时长|超时|abort|fetch failed|network|socket hang up|certificate|tls|ssl|proxy|eai_again|unreachable/i.test(
      lower,
    )
  ) {
    category = "network";
    if (isCli && /无响应超时|超过最大时长|超时|timeout|timed out|abort/i.test(lower)) {
      titleZh = "本机 CLI 响应超时或连接中断";
      guidanceZh = "本机 CLI 本轮长时间无响应，请点击「重试本轮」，或打开「设置 → 对话大脑」检查本机 CLI 状态或切换其他模型。";
      suggestedSettingsTab = "agent";
    } else {
      titleZh = "网络连接超时或无法访问接口";
      guidanceZh = "请检查网络/代理环境以及该服务商的 Base URL 是否可达（本地网关请确认端口已启动）。";
      suggestedSettingsTab = isCli ? "agent" : "providers";
    }
  } else if (
    (httpStatus !== undefined && httpStatus >= 500) ||
    /overloaded|internal server error|bad gateway|service unavailable|gateway timeout/i.test(lower)
  ) {
    category = "server";
    titleZh = `服务商服务端异常${httpStatus ? `（HTTP ${httpStatus}）` : ""}`;
    guidanceZh = "上游模型服务暂时过载或不可用，通常等待片刻即可恢复，或可先切换至其他模型。";
    suggestedSettingsTab = "agent";
  }

  const engine = context?.engine ? scrubCredentialPatterns(context.engine) : undefined;
  const providerId = context?.providerId ? scrubCredentialPatterns(context.providerId) : undefined;
  const modelId = context?.modelId ? scrubCredentialPatterns(context.modelId) : undefined;
  const diagLines = [
    `[Press Make AI 诊断]`,
    `分类: ${category}`,
    ...(engine ? [`引擎: ${engine}`] : []),
    ...(providerId ? [`服务商: ${providerId}`] : []),
    ...(modelId ? [`模型: ${modelId}`] : []),
    ...(httpStatus ? [`HTTP 状态: ${httpStatus}`] : []),
    `详情: ${rawMessage.slice(0, 1200)}`,
  ];

  return {
    category,
    titleZh,
    guidanceZh,
    ...(suggestedSettingsTab ? { suggestedSettingsTab } : {}),
    ...(httpStatus ? { httpStatus } : {}),
    ...(providerId ? { providerId } : {}),
    ...(modelId ? { modelId } : {}),
    rawMessage: rawMessage.slice(0, 2000),
    diagnosticText: diagLines.join("\n"),
  };
}

/**
 * Validated Pi SDK 1.3.0 in-memory session snapshot.
 * Verifies headerJson is a valid JSON object, entriesJson is a valid JSON array of entries with `id`,
 * and non-null `activeLeafId` actually exists in `entriesJson` (preventing broken branch restores).
 */
export const PiSessionSnapshotBaseSchema = z.object({
  formatVersion: z.literal(1),
  adapterKind: z.literal("pi-sdk"),
  provider: z.string().min(1),
  modelId: z.string().min(1),
  headerJson: z.string().min(2),
  entriesJson: z.string().min(2),
  activeLeafId: z.string().min(1).nullable(),
  savedAt: z.string().datetime(),
});

const KNOWN_PI_ENTRY_TYPES = new Set([
  "message",
  "thinking_level_change",
  "model_change",
  "usage",
  "compaction",
  "branch_summary",
  "custom",
  "custom_message",
  "context_edit",
  "label",
  "session_info",
]);

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isValidUserOrToolContentBlock(blk: unknown): boolean {
  if (!blk || typeof blk !== "object" || Array.isArray(blk)) return false;
  const b = blk as Record<string, unknown>;
  if (b.type === "text") return typeof b.text === "string";
  if (b.type === "image") {
    return typeof b.data === "string" && isNonEmptyString(b.mimeType);
  }
  return false;
}

function isValidContextEditableBlock(blk: unknown): boolean {
  if (isValidUserOrToolContentBlock(blk)) return true;
  if (!blk || typeof blk !== "object" || Array.isArray(blk)) return false;
  const b = blk as Record<string, unknown>;
  if (b.type === "thinking") return typeof b.thinking === "string";
  if (b.type === "toolCall") {
    return (
      isNonEmptyString(b.id) &&
      isNonEmptyString(b.name) &&
      Boolean(b.arguments) &&
      typeof b.arguments === "object" &&
      !Array.isArray(b.arguments)
    );
  }
  return false;
}

function validatePiSessionSnapshot(
  snap: z.infer<typeof PiSessionSnapshotBaseSchema>,
  ctx: z.RefinementCtx,
): void {
  let header: unknown;
  try {
    header = JSON.parse(snap.headerJson);
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "pi-sdk headerJson is not valid JSON" });
    return;
  }
  if (!header || typeof header !== "object" || Array.isArray(header)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "pi-sdk headerJson must parse to a JSON object",
    });
    return;
  }
  const h = header as Record<string, unknown>;
  if (h.type !== "session" || !isNonEmptyString(h.id) || typeof h.timestamp !== "string" || typeof h.cwd !== "string") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "pi-sdk headerJson missing required SessionHeader fields (type='session', id, timestamp, cwd)",
    });
    return;
  }
  if (h.version !== undefined && (typeof h.version !== "number" || !Number.isInteger(h.version) || h.version < 1 || h.version > 3)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `pi-sdk headerJson has unsupported version: ${String(h.version)}`,
    });
    return;
  }

  let entries: unknown;
  try {
    entries = JSON.parse(snap.entriesJson);
  } catch {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "pi-sdk entriesJson is not valid JSON",
    });
    return;
  }
  if (!Array.isArray(entries)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "pi-sdk entriesJson must parse to a JSON array",
    });
    return;
  }

  const byId = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `pi-sdk entriesJson[${i}] must be a JSON object`,
      });
      return;
    }
    const e = raw as Record<string, unknown>;
    if (!isNonEmptyString(e.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `pi-sdk entriesJson[${i}] must have a non-empty string id`,
      });
      return;
    }
    if (byId.has(e.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `pi-sdk entriesJson contains duplicate entry id "${e.id}"`,
      });
      return;
    }
    if (e.parentId !== null && !isNonEmptyString(e.parentId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `pi-sdk entriesJson[${i}] ("${e.id}") parentId must be null or non-empty string`,
      });
      return;
    }
    if (!isNonEmptyString(e.timestamp)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `pi-sdk entriesJson[${i}] ("${e.id}") missing required timestamp`,
      });
      return;
    }
    if (!isNonEmptyString(e.type) || !KNOWN_PI_ENTRY_TYPES.has(e.type)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `pi-sdk entriesJson[${i}] ("${e.id}") has unknown entry type "${String(e.type)}"`,
      });
      return;
    }

    // Native per-type structural checks
    switch (e.type) {
      case "message": {
        const msg = e.message as Record<string, unknown> | null | undefined;
        if (!msg || typeof msg !== "object" || Array.isArray(msg) || !isNonEmptyString(msg.role)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `pi-sdk message entry "${e.id}" missing valid message.role`,
          });
          return;
        }
        if (msg.role === "user") {
          const validStr = typeof msg.content === "string";
          const validArr =
            Array.isArray(msg.content) &&
            msg.content.every((blk) => isValidUserOrToolContentBlock(blk));
          if (!validStr && !validArr) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `pi-sdk user message "${e.id}" must have string or valid text/image content blocks`,
            });
            return;
          }
        } else if (msg.role === "assistant") {
          if (!Array.isArray(msg.content)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `pi-sdk assistant message "${e.id}" must have an array content (not null/missing)`,
            });
            return;
          }
          for (const blk of msg.content) {
            if (!blk || typeof blk !== "object" || Array.isArray(blk)) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `pi-sdk assistant message "${e.id}" contains non-object content block`,
              });
              return;
            }
            const b = blk as Record<string, unknown>;
            if (b.type === "text") {
              if (typeof b.text !== "string") {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  message: `pi-sdk assistant text block in "${e.id}" missing string text`,
                });
                return;
              }
            } else if (b.type === "thinking") {
              if (typeof b.thinking !== "string") {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  message: `pi-sdk assistant thinking block in "${e.id}" missing string thinking`,
                });
                return;
              }
            } else if (b.type === "toolCall") {
              if (
                !isNonEmptyString(b.id) ||
                !isNonEmptyString(b.name) ||
                !b.arguments ||
                typeof b.arguments !== "object" ||
                Array.isArray(b.arguments)
              ) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  message: `pi-sdk assistant toolCall block in "${e.id}" missing id/name/arguments`,
                });
                return;
              }
            } else {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `pi-sdk assistant message "${e.id}" has unsupported content block type "${String(b.type)}"`,
              });
              return;
            }
          }
        } else if (msg.role === "toolResult") {
          if (
            !isNonEmptyString(msg.toolCallId) ||
            !isNonEmptyString(msg.toolName) ||
            !Array.isArray(msg.content) ||
            !msg.content.every((blk) => isValidUserOrToolContentBlock(blk)) ||
            typeof msg.isError !== "boolean"
          ) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `pi-sdk toolResult message "${e.id}" missing valid toolCallId/toolName/content[]/isError`,
            });
            return;
          }
        }
        break;
      }
      case "thinking_level_change":
        if (!isNonEmptyString(e.thinkingLevel)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `pi-sdk thinking_level_change "${e.id}" missing thinkingLevel`,
          });
          return;
        }
        break;
      case "model_change":
        if (!isNonEmptyString(e.provider) || !isNonEmptyString(e.modelId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `pi-sdk model_change "${e.id}" missing provider/modelId`,
          });
          return;
        }
        break;
      case "usage":
        if (
          !isNonEmptyString(e.kind) ||
          !isNonEmptyString(e.provider) ||
          !isNonEmptyString(e.model) ||
          !e.usage ||
          typeof e.usage !== "object"
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `pi-sdk usage "${e.id}" missing required fields`,
          });
          return;
        }
        break;
      case "compaction":
        if (
          typeof e.summary !== "string" ||
          (e.firstKeptEntryId !== null && !isNonEmptyString(e.firstKeptEntryId)) ||
          typeof e.tokensBefore !== "number" ||
          !Number.isFinite(e.tokensBefore)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `pi-sdk compaction "${e.id}" missing summary/firstKeptEntryId/tokensBefore`,
          });
          return;
        }
        break;
      case "branch_summary":
        if (!isNonEmptyString(e.fromId) || typeof e.summary !== "string") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `pi-sdk branch_summary "${e.id}" missing fromId/summary`,
          });
          return;
        }
        break;
      case "custom":
        if (!isNonEmptyString(e.customType)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `pi-sdk custom "${e.id}" missing customType`,
          });
          return;
        }
        break;
      case "custom_message":
        if (
          !isNonEmptyString(e.customType) ||
          (typeof e.content !== "string" && !Array.isArray(e.content)) ||
          typeof e.display !== "boolean"
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `pi-sdk custom_message "${e.id}" missing customType/content/display`,
          });
          return;
        }
        break;
      case "label":
        if (
          !isNonEmptyString(e.targetId) ||
          (e.label !== undefined && typeof e.label !== "string")
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `pi-sdk label "${e.id}" missing targetId or non-string label`,
          });
          return;
        }
        break;
      case "context_edit": {
        const rep = e.replacement as Record<string, unknown> | null | undefined;
        const validReplacement =
          rep === null ||
          (Boolean(rep) &&
            typeof rep === "object" &&
            !Array.isArray(rep) &&
            (typeof rep!.content === "string" ||
              (Array.isArray(rep!.content) &&
                rep!.content.every((blk) => isValidContextEditableBlock(blk)))));
        if (!isNonEmptyString(e.targetId) || !validReplacement) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `pi-sdk context_edit "${e.id}" invalid targetId/replacement content`,
          });
          return;
        }
        break;
      }
      case "session_info":
        if (e.name !== undefined && typeof e.name !== "string") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `pi-sdk session_info "${e.id}" invalid name`,
          });
          return;
        }
        break;
    }
    byId.set(e.id, e);
  }

  // Validate parent chain integrity: no dangling parentId, no cycles!
  const ancestorsOf = new Map<string, Set<string>>();
  for (const [id] of byId) {
    const chain = new Set<string>();
    let cur: string | null = id;
    while (cur !== null) {
      if (chain.has(cur)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `pi-sdk parentId cycle detected involving entry "${cur}"`,
        });
        return;
      }
      chain.add(cur);
      const node = byId.get(cur);
      if (!node) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `pi-sdk entry has dangling parentId "${cur}"`,
        });
        return;
      }
      cur = node.parentId as string | null;
    }
    ancestorsOf.set(id, chain);
  }

  // Validate compaction.firstKeptEntryId AND cross-entry references (label/context_edit/branch_summary)
  for (const [id, e] of byId) {
    if (e.type === "compaction" && typeof e.firstKeptEntryId === "string") {
      const chain = ancestorsOf.get(id)!;
      if (!chain.has(e.firstKeptEntryId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `pi-sdk compaction "${id}" firstKeptEntryId "${e.firstKeptEntryId}" is not self or an ancestor on its branch`,
        });
        return;
      }
    }
    if ((e.type === "label" || e.type === "context_edit") && typeof e.targetId === "string") {
      if (!byId.has(e.targetId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `pi-sdk ${e.type} "${id}" references nonexistent targetId "${e.targetId}"`,
        });
        return;
      }
    }
    if (e.type === "branch_summary" && typeof e.fromId === "string") {
      // Pi SDK 1.3.0 natively uses fromId="root" when summarizing from before the first entry
      if (e.fromId !== "root" && !byId.has(e.fromId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `pi-sdk branch_summary "${id}" references nonexistent fromId "${e.fromId}"`,
        });
        return;
      }
    }
  }

  if (snap.activeLeafId !== null && !byId.has(snap.activeLeafId)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `pi-sdk activeLeafId "${snap.activeLeafId}" does not exist in entriesJson`,
    });
  }
}

export const PiSessionSnapshotSchema = PiSessionSnapshotBaseSchema.superRefine(
  validatePiSessionSnapshot,
);

export const ExternalCliSnapshotSchema = z.object({
  formatVersion: z.literal(1),
  adapterKind: z.enum(["claude-code", "codex-cli", "opencode", "acp-cli"]),
  provider: z.string().min(1),
  modelId: z.string().min(1),
  restoreCapability: z.enum(["full", "transcript-only", "none"]),
  cliSessionId: z.string().min(1).nullable(),
  payloadJson: z.string().min(2),
  activeLeafId: z.string().min(1).nullable(),
  savedAt: z.string().datetime(),
});

export const MockSessionSnapshotSchema = z.object({
  formatVersion: z.literal(1),
  adapterKind: z.literal("mock"),
  provider: z.string().min(1),
  modelId: z.string().min(1),
  headerJson: z.string(),
  entriesJson: z.string(),
  activeLeafId: z.string().min(1).nullable(),
  savedAt: z.string().datetime(),
});

export const SessionSnapshotSchema = z
  .discriminatedUnion("adapterKind", [
    PiSessionSnapshotBaseSchema,
    ExternalCliSnapshotSchema,
    MockSessionSnapshotSchema,
  ])
  .superRefine((snap, ctx) => {
    if (snap.adapterKind === "pi-sdk") {
      validatePiSessionSnapshot(snap, ctx);
    }
  });
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

export const TurnEffortModeSchema = z.enum(["auto", "fast", "deep"]);
export type TurnEffortMode = z.infer<typeof TurnEffortModeSchema>;

const HIGH_EFFORT_LEVELS = new Set(["high", "xhigh", "max", "ultra"]);

/**
 * Resolves the effective reasoning effort for a coding/text turn:
 * - `mode === "text"`: always `"medium"` (balanced speed + quality for prompt expansion).
 * - `effortMode === "fast"`: caps heavy coding tiers (`high`/`xhigh`/`max`) down to `"medium"`.
 * - `effortMode === "auto"`: uses full configured effort for initial game creation (`create` / rev 0),
 *   and caps heavy tiers to `"medium"` for incremental edits (v1+) to avoid 50+ rounds of `xhigh`.
 * - `effortMode === "deep"` (or omitted for backwards compatibility): uses full configured effort.
 */
export function resolveEffectiveTurnEffort(
  configuredEffort: string | undefined,
  opts: {
    mode?: "execute" | "plan" | "text";
    effortMode?: TurnEffortMode;
    isInitialCreate?: boolean;
    fallback?: string;
  },
): string {
  if (opts.mode === "text") return "medium";
  const base = configuredEffort?.trim() || opts.fallback || "";
  if (!base) return "";
  const lower = base.toLowerCase();
  if (opts.effortMode === "fast") {
    return HIGH_EFFORT_LEVELS.has(lower) ? "medium" : base;
  }
  if (opts.effortMode === "auto" && !opts.isInitialCreate) {
    return HIGH_EFFORT_LEVELS.has(lower) ? "medium" : base;
  }
  return base;
}

export interface CodingRunRequest {
  attemptId: string;
  command: TurnCommand;
  workspaceDir: string;
  /** Optional sibling private temp directory pre-created alongside an external candidate workspace. */
  privateTmpDir?: string;
  /**
   * Execution mode:
   * - `"execute"`: full workspace write + tool access
   * - `"plan"`: read-only inspection + `pressmake_submit_plan` / `pressmake_ask_questionnaire`
   * - `"text"`: strictly read-only pure-text generation (zero tools, zero MCP, zero Plan prompts, ephemeral)
   */
  mode?: "execute" | "plan" | "text";
  /** Optional turn-level effort selector (`"auto"` = deep on initial create, medium on edits; `"fast"` = medium; `"deep"` = configured max). */
  effortMode?: TurnEffortMode;
  /** Committed base revision & sealed sourceRev this turn starts from (binds Plan Mode & Codex thread/fork!). */
  baseRevision?: number;
  nextRevision?: number;
  baseSourceRev?: string;
  /** Null records a sealed baseline with no Art Style Bible. Omission allows workspace fallback. */
  baselineArtDirection?: ArtDirection | null;
  skills?: readonly CodingSkill[];
  /** Creator answers supplied when resuming after a short Plan Mode questionnaire. */
  questionnaireAnswers?: Record<string, string | string[]>;
  questionnaireQuestions?: Record<string, string>;
  systemPrompt: string;
  userPrompt: string;
  stageScreenshotDataUrl?: string;
  /** Optional creator-pasted/dropped reference images & annotated screenshots (max 4). */
  userAttachments?: UserPromptImageAttachment[];
  /** Optional failed candidate CAS sourceRev when resuming a targeted repair turn. */
  resumeFromCandidateSourceRev?: string;
  repairFeedback?: AiRepairFeedback;
  signal?: AbortSignal;
}

export function formatQuestionnaireAnswers(
  answers?: Record<string, string | string[]>,
  questions?: Record<string, string>,
): string {
  const entries = Object.entries(answers ?? {}).map(([id, answer]) => ({
    question: questions && Object.hasOwn(questions, id) ? questions[id] : id,
    answer,
  }));
  return entries.length ? `Creator questionnaire answers\n${JSON.stringify(entries, null, 2)}` : "";
}

export type CodingRunDisposition =
  | "settled"
  | "preflight_handled"
  | "cancelled"
  | "failed";

export interface CodingRunResult {
  attemptId: string;
  disposition: CodingRunDisposition;
  settled: boolean;
  cancelled: boolean;
  finalText: string;
  inputTokens: number;
  cachedInputTokens?: number;
  /** Peak/latest single-turn context window size in tokens (used for 200k context pressure warnings). */
  contextInputTokens?: number;
  outputTokens: number;
  costUsd: number;
  provider: string;
  modelId: string;
  snapshot: SessionSnapshot;
  generatedImages?: GeneratedTurnImage[];
  plan?: ExecutionPlanProposal;
  questionnaire?: TurnQuestionnaire;
  errorMessage?: string;
}

/**
 * Day 1 CodingSession facade isolating Pi SDK (Stage 1) and future external CLIs (Stage 3).
 * `cancel` and `awaitSettled` are explicitly attempt-scoped to prevent cross-attempt races.
 */
export interface CodingSession {
  readonly adapterKind: SessionSnapshot["adapterKind"];
  run(
    request: CodingRunRequest,
    onEvent?: (event: RuntimeEvent) => void,
  ): Promise<CodingRunResult>;
  cancel(attemptId: string): Promise<void>;
  awaitSettled(attemptId: string): Promise<void>;
  exportSnapshot(): Promise<SessionSnapshot>;
  restore(snapshot: SessionSnapshot): Promise<void>;
}
