import {
  AUDIO_PROVIDER_DEFAULTS,
  DEFAULT_MEDIA_GENERATION_SETTINGS,
  ELEVENLABS_SPEECH_VOICES,
  GEMINI_TTS_VOICES,
  MINIMAX_SPEECH_VOICES,
  MediaCapabilitiesStatusSchema,
  OPENAI_SPEECH_VOICES,
  isDeployCredentialId,
  type AiSettings,
  type ByokApiProtocol,
  type CapabilityModelOption,
  type CapabilityVoiceOption,
  type CustomProviderConfig,
  type ImageAdapterProtocol,
  type MediaCapabilitiesStatus,
  type MediaDefaults,
  type MediaModelRef,
  type Model3dAdapterProtocol,
  type MusicAdapterProtocol,
  type ProviderCapability,
  type ProviderCatalogEntry,
  type SfxAdapterProtocol,
  type SpeechAdapterProtocol,
} from "@pressmake/protocol";
import { getAcpAgentProfileByProviderId } from "./acp/profiles/index.js";
import { findBrokenIntendedExternalAudioProvider } from "./audio-intent-policy.js";

export interface BuiltinProviderDefinition {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly kind: "byok-cloud" | "local-cli" | "local-builtin";
  readonly builtIn: true;
  readonly requiresSecret: boolean;
  readonly capabilities: readonly ProviderCapability[];
  readonly baseUrl?: string;
  readonly llmProtocol?: ByokApiProtocol;
  readonly imageProtocol?: ImageAdapterProtocol;
  readonly speechProtocol?: SpeechAdapterProtocol;
  readonly sfxProtocol?: SfxAdapterProtocol;
  readonly musicProtocol?: MusicAdapterProtocol;
  readonly model3dProtocol?: Model3dAdapterProtocol;
  readonly llmModels: readonly string[];
  readonly imageModels: readonly string[];
  readonly speechModels: readonly string[];
  readonly sfxModels?: readonly string[];
  readonly musicModels?: readonly string[];
  readonly model3dModels?: readonly string[];
  readonly defaultSpeechVoice?: string;
}

export const BUILTIN_PROVIDER_DEFINITIONS: readonly BuiltinProviderDefinition[] = [
  {
    id: "openai",
    displayName: "OpenAI",
    description: "GPT 对话、GPT-Image 生图与 OpenAI 语音合成",
    kind: "byok-cloud",
    builtIn: true,
    requiresSecret: true,
    capabilities: ["llm", "image", "speech"],
    baseUrl: "https://api.openai.com/v1",
    llmProtocol: "openai-responses",
    imageProtocol: "openai-images",
    speechProtocol: "openai-speech",
    llmModels: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-5.4-mini"],
    imageModels: ["gpt-image-1", "gpt-image-1-mini", "dall-e-3"],
    speechModels: ["gpt-4o-mini-tts", "tts-1", "tts-1-hd"],
    defaultSpeechVoice: "coral",
  },
  {
    id: "google",
    displayName: "Google Gemini",
    description: "Gemini 多模态对话、原生生图与高表现力语音合成",
    kind: "byok-cloud",
    builtIn: true,
    requiresSecret: true,
    capabilities: ["llm", "image", "speech"],
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    llmProtocol: "google-generative-ai",
    imageProtocol: "gemini-image",
    speechProtocol: "gemini-tts",
    llmModels: ["gemini-4-hydrogen", "gemini-4-neon", "gemini-3.8-flash", "gemini-4-argon"],
    imageModels: ["gemini-2.5-flash-image", "gemini-3.1-flash-image-preview"],
    speechModels: ["gemini-3.1-flash-tts-preview", "gemini-2.5-flash-preview-tts"],
    defaultSpeechVoice: "Sadaltager",
  },
  {
    id: "anthropic",
    displayName: "Anthropic (Claude)",
    description: "Claude 编程与游戏架构推理模型",
    kind: "byok-cloud",
    builtIn: true,
    requiresSecret: true,
    capabilities: ["llm"],
    baseUrl: "https://api.anthropic.com",
    llmProtocol: "anthropic-messages",
    llmModels: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
    imageModels: [],
    speechModels: [],
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    description: "高性价比深度推理与代码生成模型",
    kind: "byok-cloud",
    builtIn: true,
    requiresSecret: true,
    capabilities: ["llm"],
    baseUrl: "https://api.deepseek.com",
    llmProtocol: "openai-completions",
    llmModels: ["deepseek-flash", "deepseek-v4-pro"],
    imageModels: [],
    speechModels: [],
  },
  {
    id: "openrouter",
    displayName: "OpenRouter",
    description: "多厂商统一网关，支持对话与多模型生图",
    kind: "byok-cloud",
    builtIn: true,
    requiresSecret: true,
    capabilities: ["llm", "image"],
    baseUrl: "https://openrouter.ai/api/v1",
    llmProtocol: "openai-completions",
    imageProtocol: "openrouter-chat-image",
    llmModels: ["anthropic/claude-sonnet-5.5", "google/gemini-4-hydrogen", "openai/gpt-6.2-sol"],
    imageModels: ["google/gemini-2.5-flash-image-preview", "openai/gpt-5-image-mini"],
    speechModels: [],
  },
  {
    id: "elevenlabs",
    displayName: "ElevenLabs",
    description: "AI 语音合成（TTS）、游戏音效（SFX）与原创背景音乐（BGM）",
    kind: "byok-cloud",
    builtIn: true,
    requiresSecret: true,
    capabilities: ["speech", "sfx", "music"],
    baseUrl: "https://api.elevenlabs.io/v1",
    speechProtocol: "elevenlabs-tts",
    sfxProtocol: "elevenlabs-sfx",
    musicProtocol: "elevenlabs-music",
    llmModels: [],
    imageModels: [],
    speechModels: ["eleven_flash_v2_5", "eleven_v4"],
    sfxModels: ["eleven_text_to_sound_v3", "eleven_text_to_sound_v2"],
    musicModels: ["music_v2_5", "music_v1"],
    defaultSpeechVoice: "JBFqnCBsd6RMkjVDRZzb",
  },
  {
    id: "minimax",
    displayName: "MiniMax 音频",
    description: "支持中文和英文角色配音，以及多种风格的游戏背景音乐生成",
    kind: "byok-cloud",
    builtIn: true,
    requiresSecret: true,
    capabilities: ["speech", "music"],
    baseUrl: AUDIO_PROVIDER_DEFAULTS.minimax.baseUrl,
    speechProtocol: "minimax-tts",
    musicProtocol: "minimax-music",
    llmModels: [],
    imageModels: [],
    speechModels: [AUDIO_PROVIDER_DEFAULTS.minimax.speechModel, "speech-02-turbo"],
    musicModels: [AUDIO_PROVIDER_DEFAULTS.minimax.musicModel, "music-2.6"],
    defaultSpeechVoice: AUDIO_PROVIDER_DEFAULTS.minimax.voice,
  },
  {
    id: "fal",
    displayName: "fal.ai 音效与音乐",
    description: "用文字描述快速生成游戏音效和可循环背景音乐",
    kind: "byok-cloud",
    builtIn: true,
    requiresSecret: true,
    capabilities: ["sfx", "music"],
    baseUrl: AUDIO_PROVIDER_DEFAULTS.fal.baseUrl,
    sfxProtocol: "fal-sfx",
    musicProtocol: "fal-music",
    llmModels: [],
    imageModels: [],
    speechModels: [],
    sfxModels: [
      AUDIO_PROVIDER_DEFAULTS.fal.model,
      AUDIO_PROVIDER_DEFAULTS.fal.sfxModel,
    ],
    musicModels: [
      AUDIO_PROVIDER_DEFAULTS.fal.model,
      AUDIO_PROVIDER_DEFAULTS.fal.musicModel,
    ],
  },
  {
    id: "voxa3d",
    displayName: "Voxa 3D (MCP)",
    description: "用文字或图片生成带贴图的 3D 模型，完成后会在本机优化模型大小。",
    kind: "byok-cloud",
    builtIn: true,
    requiresSecret: true,
    capabilities: ["model3d"],
    baseUrl: "https://voxa3d.ai/mcp",
    model3dProtocol: "voxa-3d-mcp",
    llmModels: [],
    imageModels: [],
    speechModels: [],
    model3dModels: ["textured", "mesh", "lowpoly"],
  },
  {
    id: "tripo",
    displayName: "Tripo 3D",
    description: "文生 3D / 图生 3D GLB 模型生成（Tripo V3）",
    kind: "byok-cloud",
    builtIn: true,
    requiresSecret: true,
    capabilities: ["model3d"],
    baseUrl: "https://openapi.tripo3d.ai/v3",
    model3dProtocol: "tripo-3d",
    llmModels: [],
    imageModels: [],
    speechModels: [],
    model3dModels: ["v3.0-20250812", "v3.1-20260211", "P2-20260801"],
  },
  {
    id: "meshy",
    displayName: "Meshy 3D",
    description: "文生 3D / 图生 3D PBR 材质网格生成",
    kind: "byok-cloud",
    builtIn: true,
    requiresSecret: true,
    capabilities: ["model3d"],
    baseUrl: "https://api.meshy.ai/openapi/v1",
    model3dProtocol: "meshy-3d",
    llmModels: [],
    imageModels: [],
    speechModels: [],
    model3dModels: ["meshy-6", "meshy-7", "meshy-t2.5"],
  },
  {
    id: "codex-cli",
    displayName: "Codex CLI",
    description: "本机 Codex CLI 编程代理与隔离生图",
    kind: "local-cli",
    builtIn: true,
    requiresSecret: false,
    capabilities: ["llm", "image"],
    imageProtocol: "codex-cli",
    llmModels: [],
    imageModels: ["codex-image"],
    speechModels: [],
  },
  {
    id: "claude-code",
    displayName: "Claude Code CLI",
    description: "本机 Claude Code CLI 编程代理",
    kind: "local-cli",
    builtIn: true,
    requiresSecret: false,
    capabilities: ["llm"],
    llmModels: [],
    imageModels: [],
    speechModels: [],
  },
  {
    id: "antigravity-cli",
    displayName: "Antigravity CLI",
    description: "本机 Google Antigravity CLI 编程代理（ACP）",
    kind: "local-cli",
    builtIn: true,
    requiresSecret: false,
    capabilities: ["llm"],
    llmModels: [],
    imageModels: [],
    speechModels: [],
  },
  {
    id: "pressmake-procedural",
    displayName: "内置程序化音频",
    description: "离线免 Key 游戏音效（SFX）与循环背景音乐（BGM）合成器",
    kind: "local-builtin",
    builtIn: true,
    requiresSecret: false,
    capabilities: ["sfx", "music"],
    sfxProtocol: "procedural-wav",
    musicProtocol: "procedural-wav",
    llmModels: [],
    imageModels: [],
    speechModels: [],
    sfxModels: ["procedural-sfx"],
    musicModels: ["procedural-bgm"],
  },
] as const;

export const BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set([
  ...BUILTIN_PROVIDER_DEFINITIONS.map((d) => d.id),
  "custom-openai",
]);

export function getBuiltinProviderDefinition(providerId: string): BuiltinProviderDefinition | undefined {
  return BUILTIN_PROVIDER_DEFINITIONS.find((d) => d.id === providerId);
}

/**
 * Returns true when `rawUrl` targets a local loopback host (`127.0.0.1`, `localhost`, `[::1]`, etc.)
 * so local open-source gateways (Ollama, ComfyUI, Kokoro, Fish Speech, vLLM) can connect keyless.
 */
export function isLoopbackBaseUrl(rawUrl?: string | null): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return true;
    }
    if (host.endsWith(".localhost")) return true;
    if (/^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(host)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function getSpeechVoicesForProtocol(
  protocol?: SpeechAdapterProtocol,
): CapabilityVoiceOption[] {
  const source =
    protocol === "openai-speech"
      ? OPENAI_SPEECH_VOICES
      : protocol === "gemini-tts"
        ? GEMINI_TTS_VOICES
        : protocol === "elevenlabs-tts"
          ? ELEVENLABS_SPEECH_VOICES
          : protocol === "minimax-tts"
            ? MINIMAX_SPEECH_VOICES
            : [];
  return source.map((v) => ({
    id: v.id,
    label: v.label,
    gender: v.gender,
    tone: v.tone,
  }));
}

export function validateCustomProviders(
  customProviders?: readonly (Pick<CustomProviderConfig, "id"> & Partial<CustomProviderConfig>)[],
): void {
  if (!customProviders || customProviders.length === 0) return;
  const seen = new Set<string>();
  for (const item of customProviders) {
    const id = item.id.trim().toLowerCase();
    if (isDeployCredentialId(id)) throw new Error("Deployment credentials are reserved");
    if (BUILTIN_PROVIDER_IDS.has(id)) {
      throw new Error(`自定义服务商 ID "${item.id}" 与内置服务商冲突，请更换其他 ID。`);
    }
    if (seen.has(id)) {
      throw new Error(`自定义服务商存在重复 ID "${item.id}"，每个服务商 ID 必须唯一。`);
    }
    seen.add(id);
  }
}

function uniqueModels(...lists: Array<readonly string[] | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      const m = raw.trim();
      if (!m || seen.has(m)) continue;
      seen.add(m);
      out.push(m);
    }
  }
  return out;
}

export function normalizeVoxa3dModelId(modelId: string): string {
  const trimmed = modelId.trim();
  return trimmed.toLowerCase() === "lowpoly_textured" ? "textured" : trimmed;
}

function sanitizeModel3dModelsForProtocol(
  models: readonly string[],
  protocol?: Model3dAdapterProtocol,
): string[] {
  if (protocol !== "voxa-3d-mcp") return [...models];
  return uniqueModels(models.map((m) => normalizeVoxa3dModelId(m)));
}

function formatBuiltinModelDisplayName(modelId: string): string {
  if (modelId === "codex-image") return "Codex 原生生图";
  if (modelId === "procedural-sfx") return "内置程序化音效";
  if (modelId === "procedural-bgm") return "内置程序化 BGM";
  if (modelId === "textured") return "PBR 材质 (textured)";
  if (modelId === "mesh") return "白模网格 (mesh)";
  if (modelId === "lowpoly") return "低面白模 (lowpoly)";
  return modelId;
}

function matchConfiguredModelOption(
  available: readonly CapabilityModelOption[],
  configured: MediaModelRef | null | undefined,
  providersById: ReadonlyMap<string, ProviderCatalogEntry>,
  capability: ProviderCapability,
): CapabilityModelOption | null {
  if (!configured) return null;
  const provider = providersById.get(configured.providerId);
  const effectiveModelId =
    capability === "model3d" &&
    (provider?.model3dProtocol === "voxa-3d-mcp" || configured.providerId === "voxa3d")
      ? normalizeVoxa3dModelId(configured.modelId)
      : configured.modelId;
  const exact = available.find(
    (opt) => opt.providerId === configured.providerId && opt.modelId === effectiveModelId,
  );
  if (exact) return exact;

  // If the provider IS connected & enabled for this capability and the creator typed a custom model ID, honor it.
  const sameProviderOption = available.find((opt) => opt.providerId === configured.providerId);
  if (sameProviderOption) {
    return {
      ...sameProviderOption,
      modelId: effectiveModelId,
      displayName: formatBuiltinModelDisplayName(effectiveModelId),
    };
  }
  if (provider && provider.connected && provider.enabled && provider.capabilities.includes(capability)) {
    const protocol =
      capability === "image"
        ? provider.imageProtocol
        : capability === "speech"
          ? provider.speechProtocol
          : capability === "sfx"
            ? provider.sfxProtocol
            : capability === "music"
              ? provider.musicProtocol
              : capability === "model3d"
                ? provider.model3dProtocol
                : undefined;
    if (protocol) {
      return {
        providerId: provider.id,
        providerName: provider.displayName,
        modelId: effectiveModelId,
        displayName: formatBuiltinModelDisplayName(effectiveModelId),
        capability,
        protocol,
        ...(capability === "speech"
          ? {
              voices: getSpeechVoicesForProtocol(provider.speechProtocol),
              supportsFreeformVoice: true,
            }
          : {}),
      };
    }
  }
  return null;
}

export function resolveMediaCapabilitiesStatus(params: {
  settings: AiSettings;
  configuredProviders: ReadonlySet<string> | readonly string[];
  credentialsUnreadable?: boolean;
}): MediaCapabilitiesStatus {
  const { settings, credentialsUnreadable = false } = params;
  const configuredSet =
    params.configuredProviders instanceof Set
      ? params.configuredProviders
      : new Set(params.configuredProviders);
  const legacyMedia = settings.media ?? DEFAULT_MEDIA_GENERATION_SETTINGS;
  const providerOverrides = settings.providers ?? {};

  const providers: ProviderCatalogEntry[] = [];
  const providersById = new Map<string, ProviderCatalogEntry>();

  const availableImage: CapabilityModelOption[] = [];
  const availableVideo: CapabilityModelOption[] = [];
  const availableModel3d: CapabilityModelOption[] = [];
  const availableSpeech: CapabilityModelOption[] = [];
  const availableSfx: CapabilityModelOption[] = [];
  const availableMusic: CapabilityModelOption[] = [];

  for (const def of BUILTIN_PROVIDER_DEFINITIONS) {
    const override = providerOverrides[def.id];
    const hasSecret = configuredSet.has(def.id);
    const overrideBaseUrl = override?.baseUrl?.trim() || undefined;
    const effectiveBaseUrl = overrideBaseUrl || def.baseUrl;
    const loopbackOverride = Boolean(overrideBaseUrl && isLoopbackBaseUrl(overrideBaseUrl));

    let enabled: boolean;
    let connected: boolean;
    let statusHint: string | undefined;

    if (def.id === "pressmake-procedural") {
      enabled = override?.enabled !== false;
      connected = true;
      statusHint = enabled ? "离线内置，随时可用" : "已停用";
    } else if (def.id === "codex-cli") {
      enabled = override?.enabled ?? Boolean(settings.codex.enabled);
      connected = Boolean(settings.codex.enabled);
      statusHint = !connected
        ? "在 Agent 设置中启用本机 Codex CLI"
        : !settings.codex.imageGenerationEnabled
          ? "已连接对话（生图开关未开启）"
          : "本机 Codex CLI 已启用";
    } else if (def.id === "claude-code") {
      enabled = override?.enabled ?? Boolean(settings.claudeCode?.enabled);
      connected = Boolean(settings.claudeCode?.enabled);
      statusHint = connected ? "本机 Claude Code CLI 已启用" : "在 Agent 设置中启用本机 Claude Code CLI";
    } else if (getAcpAgentProfileByProviderId(def.id)) {
      const acpProfile = getAcpAgentProfileByProviderId(def.id)!;
      const agentCfg = settings.acp?.agents?.[acpProfile.id];
      enabled = override?.enabled ?? Boolean(agentCfg?.enabled);
      connected = Boolean(agentCfg?.enabled);
      statusHint = connected
        ? `本机 ${acpProfile.displayName} 已启用`
        : `在 Agent 设置中启用本机 ${acpProfile.displayName}`;
    } else {
      enabled = override?.enabled ?? true;
      connected = hasSecret || loopbackOverride;
      if (!connected) {
        statusHint = "填写 API Key 即可连接";
      } else if (loopbackOverride && !hasSecret) {
        statusHint = "本地网关免 Key 已连接";
      } else if (!enabled) {
        statusHint = "已保存 Key（当前已停用）";
      }
    }

    const imageModels = uniqueModels(def.imageModels, override?.imageModels);
    const speechModels = uniqueModels(def.speechModels, override?.speechModels);
    const sfxModels = uniqueModels(def.sfxModels, override?.sfxModels);
    const musicModels = uniqueModels(def.musicModels, override?.musicModels);
    const model3dModels = sanitizeModel3dModelsForProtocol(
      uniqueModels(def.model3dModels, override?.model3dModels),
      def.model3dProtocol,
    );
    const defaultSpeechVoice = override?.defaultSpeechVoice?.trim() || def.defaultSpeechVoice;

    const entry: ProviderCatalogEntry = {
      id: def.id,
      displayName: def.displayName,
      description: def.description,
      kind: def.kind,
      builtIn: true,
      connected,
      enabled,
      hasSecret,
      requiresSecret: def.requiresSecret && !loopbackOverride,
      capabilities: [...def.capabilities],
      ...(effectiveBaseUrl ? { baseUrl: effectiveBaseUrl } : {}),
      ...(def.llmProtocol ? { llmProtocol: def.llmProtocol } : {}),
      ...(def.imageProtocol ? { imageProtocol: def.imageProtocol } : {}),
      ...(def.speechProtocol ? { speechProtocol: def.speechProtocol } : {}),
      ...(def.sfxProtocol ? { sfxProtocol: def.sfxProtocol } : {}),
      ...(def.musicProtocol ? { musicProtocol: def.musicProtocol } : {}),
      ...(def.model3dProtocol ? { model3dProtocol: def.model3dProtocol } : {}),
      llmModels: [...def.llmModels],
      imageModels,
      speechModels,
      sfxModels,
      musicModels,
      model3dModels,
      ...(defaultSpeechVoice ? { defaultSpeechVoice } : {}),
      ...(statusHint ? { statusHint } : {}),
    };
    providers.push(entry);
    providersById.set(entry.id, entry);

    if (connected && enabled) {
      if (
        entry.capabilities.includes("image") &&
        entry.imageProtocol &&
        (entry.id !== "codex-cli" || settings.codex.imageGenerationEnabled)
      ) {
        for (const modelId of entry.imageModels) {
          availableImage.push({
            providerId: entry.id,
            providerName: entry.displayName,
            modelId,
            displayName: formatBuiltinModelDisplayName(modelId),
            capability: "image",
            protocol: entry.imageProtocol,
          });
        }
      }
      if (entry.capabilities.includes("speech") && entry.speechProtocol) {
        const voices = getSpeechVoicesForProtocol(entry.speechProtocol);
        for (const modelId of entry.speechModels) {
          availableSpeech.push({
            providerId: entry.id,
            providerName: entry.displayName,
            modelId,
            displayName: formatBuiltinModelDisplayName(modelId),
            capability: "speech",
            protocol: entry.speechProtocol,
            voices,
            supportsFreeformVoice: true,
          });
        }
      }
      if (entry.capabilities.includes("sfx") && entry.sfxProtocol) {
        for (const modelId of entry.sfxModels) {
          availableSfx.push({
            providerId: entry.id,
            providerName: entry.displayName,
            modelId,
            displayName: formatBuiltinModelDisplayName(modelId),
            capability: "sfx",
            protocol: entry.sfxProtocol,
          });
        }
      }
      if (entry.capabilities.includes("music") && entry.musicProtocol) {
        for (const modelId of entry.musicModels) {
          availableMusic.push({
            providerId: entry.id,
            providerName: entry.displayName,
            modelId,
            displayName: formatBuiltinModelDisplayName(modelId),
            capability: "music",
            protocol: entry.musicProtocol,
          });
        }
      }
      if (entry.capabilities.includes("model3d") && entry.model3dProtocol) {
        for (const modelId of entry.model3dModels) {
          availableModel3d.push({
            providerId: entry.id,
            providerName: entry.displayName,
            modelId,
            displayName: formatBuiltinModelDisplayName(modelId),
            capability: "model3d",
            protocol: entry.model3dProtocol,
          });
        }
      }
    }
  }

  // Merge user-added CustomProviderConfig entries
  for (const custom of settings.customProviders ?? []) {
    if (isDeployCredentialId(custom.id) || providersById.has(custom.id)) continue;
    const baseUrl = custom.baseUrl.trim();
    const hasSecret = configuredSet.has(custom.id);
    const loopback = isLoopbackBaseUrl(baseUrl);
    const requiresSecret = !loopback;
    const connected = hasSecret || loopback;
    const enabled = custom.enabled !== false;

    const effectiveCapabilities = Array.from(
      new Set<ProviderCapability>([
        ...custom.capabilities,
        ...(custom.speechProtocol ? (["speech"] as const) : []),
        ...(custom.sfxProtocol ? (["sfx"] as const) : []),
        ...(custom.musicProtocol ? (["music"] as const) : []),
      ]),
    );
    const imageProtocol: ImageAdapterProtocol | undefined = effectiveCapabilities.includes("image")
      ? (custom.imageProtocol ?? "openai-images")
      : custom.imageProtocol;
    const speechProtocol: SpeechAdapterProtocol | undefined = effectiveCapabilities.includes("speech")
      ? (custom.speechProtocol ?? "openai-speech")
      : custom.speechProtocol;
    const sfxProtocol: SfxAdapterProtocol | undefined = effectiveCapabilities.includes("sfx")
      ? (custom.sfxProtocol ?? "openai-compat-sfx")
      : custom.sfxProtocol;
    const musicProtocol: MusicAdapterProtocol | undefined = effectiveCapabilities.includes("music")
      ? (custom.musicProtocol ?? "openai-compat-music")
      : custom.musicProtocol;
    const model3dProtocol: Model3dAdapterProtocol | undefined = effectiveCapabilities.includes("model3d")
      ? (custom.model3dProtocol ?? "tripo-3d")
      : custom.model3dProtocol;

    const llmModels = uniqueModels(custom.llmModels);
    const rawImageModels = uniqueModels(custom.imageModels);
    const imageModels =
      effectiveCapabilities.includes("image") && rawImageModels.length === 0
        ? imageProtocol === "gemini-image"
          ? ["gemini-2.5-flash-image"]
          : imageProtocol === "openai-images"
            ? ["gpt-image-1"]
            : ["default-image"]
        : rawImageModels;
    const rawSpeechModels = uniqueModels(custom.speechModels);
    const speechModels =
      effectiveCapabilities.includes("speech") && rawSpeechModels.length === 0
        ? speechProtocol === "gemini-tts"
          ? ["gemini-3.1-flash-tts-preview"]
          : speechProtocol === "elevenlabs-tts"
            ? ["eleven_flash_v2_5"]
            : speechProtocol === "minimax-tts"
              ? [AUDIO_PROVIDER_DEFAULTS.minimax.speechModel]
              : ["tts-1"]
        : rawSpeechModels;
    const rawSfxModels = uniqueModels(custom.sfxModels);
    const sfxModels =
      effectiveCapabilities.includes("sfx") && rawSfxModels.length === 0
        ? sfxProtocol === "procedural-wav"
          ? ["procedural-sfx"]
          : sfxProtocol === "elevenlabs-sfx"
            ? ["eleven_text_to_sound_v3"]
            : sfxProtocol === "fal-sfx"
              ? [AUDIO_PROVIDER_DEFAULTS.fal.model]
              : ["sfx-1"]
        : rawSfxModels;
    const rawMusicModels = uniqueModels(custom.musicModels);
    const musicModels =
      effectiveCapabilities.includes("music") && rawMusicModels.length === 0
        ? musicProtocol === "procedural-wav"
          ? ["procedural-bgm"]
          : musicProtocol === "elevenlabs-music"
            ? ["music_v2_5"]
            : musicProtocol === "minimax-music"
              ? [AUDIO_PROVIDER_DEFAULTS.minimax.musicModel]
              : musicProtocol === "fal-music"
                ? [AUDIO_PROVIDER_DEFAULTS.fal.model]
                : ["music-1"]
        : rawMusicModels;
    const rawModel3dModels = uniqueModels(custom.model3dModels);
    const model3dModels = sanitizeModel3dModelsForProtocol(
      effectiveCapabilities.includes("model3d") && rawModel3dModels.length === 0
        ? model3dProtocol === "voxa-3d-mcp"
          ? ["textured"]
          : model3dProtocol === "meshy-3d"
            ? ["meshy-6"]
            : ["v3.0-20250812"]
        : rawModel3dModels,
      model3dProtocol,
    );
    const defaultSpeechVoice =
      custom.defaultSpeechVoice?.trim() ||
      (speechProtocol === "gemini-tts"
        ? "Sadaltager"
        : speechProtocol === "elevenlabs-tts"
          ? "JBFqnCBsd6RMkjVDRZzb"
          : speechProtocol === "minimax-tts"
            ? AUDIO_PROVIDER_DEFAULTS.minimax.voice
            : speechProtocol === "openai-speech"
              ? "coral"
              : undefined);

    const statusHint = !connected
      ? "填写 API Key 或使用本地地址连接"
      : !enabled
        ? "已停用"
        : loopback && !hasSecret
          ? "本地服务免 Key 已连接"
          : "已连接";

    const entry: ProviderCatalogEntry = {
      id: custom.id,
      displayName: custom.displayName,
      description: custom.description?.trim() || `自定义服务商 (${baseUrl})`,
      kind: "custom",
      builtIn: false,
      connected,
      enabled,
      hasSecret,
      requiresSecret,
      capabilities: effectiveCapabilities,
      baseUrl,
      ...(effectiveCapabilities.includes("llm") ? { llmProtocol: custom.llmProtocol } : {}),
      ...(imageProtocol ? { imageProtocol } : {}),
      ...(speechProtocol ? { speechProtocol } : {}),
      ...(sfxProtocol ? { sfxProtocol } : {}),
      ...(musicProtocol ? { musicProtocol } : {}),
      ...(model3dProtocol ? { model3dProtocol } : {}),
      llmModels,
      imageModels,
      speechModels,
      sfxModels,
      musicModels,
      model3dModels,
      ...(defaultSpeechVoice ? { defaultSpeechVoice } : {}),
      statusHint,
    };
    providers.push(entry);
    providersById.set(entry.id, entry);

    if (connected && enabled) {
      if (entry.capabilities.includes("image") && imageProtocol) {
        for (const modelId of imageModels) {
          availableImage.push({
            providerId: entry.id,
            providerName: entry.displayName,
            modelId,
            displayName: modelId,
            capability: "image",
            protocol: imageProtocol,
          });
        }
      }
      if (entry.capabilities.includes("speech") && speechProtocol) {
        const voices = getSpeechVoicesForProtocol(speechProtocol);
        for (const modelId of speechModels) {
          availableSpeech.push({
            providerId: entry.id,
            providerName: entry.displayName,
            modelId,
            displayName: modelId,
            capability: "speech",
            protocol: speechProtocol,
            voices,
            supportsFreeformVoice: true,
          });
        }
      }
      if (entry.capabilities.includes("sfx") && sfxProtocol) {
        for (const modelId of sfxModels) {
          availableSfx.push({
            providerId: entry.id,
            providerName: entry.displayName,
            modelId,
            displayName: modelId,
            capability: "sfx",
            protocol: sfxProtocol,
          });
        }
      }
      if (entry.capabilities.includes("music") && musicProtocol) {
        for (const modelId of musicModels) {
          availableMusic.push({
            providerId: entry.id,
            providerName: entry.displayName,
            modelId,
            displayName: modelId,
            capability: "music",
            protocol: musicProtocol,
          });
        }
      }
      if (entry.capabilities.includes("model3d") && model3dProtocol) {
        for (const modelId of model3dModels) {
          availableModel3d.push({
            providerId: entry.id,
            providerName: entry.displayName,
            modelId,
            displayName: modelId,
            capability: "model3d",
            protocol: model3dProtocol,
          });
        }
      }
    }
  }

  // Build effective configured defaults with graceful legacy `settings.media` migration
  const rawDefaults = settings.mediaDefaults;
  let configuredImage: MediaModelRef | null | undefined = rawDefaults?.image;
  if (configuredImage === undefined) {
    if (legacyMedia.imageProvider === "codex") {
      configuredImage = { providerId: "codex-cli", modelId: "codex-image" };
    } else if (legacyMedia.imageProvider === "gemini") {
      configuredImage = { providerId: "google", modelId: legacyMedia.geminiImageModel };
    }
  }

  const configuredDefaults: MediaDefaults = {
    ...(configuredImage !== undefined ? { image: configuredImage } : {}),
    ...(rawDefaults?.video !== undefined ? { video: rawDefaults.video } : {}),
    ...(rawDefaults?.model3d !== undefined ? { model3d: rawDefaults.model3d } : {}),
    ...(rawDefaults?.speech !== undefined ? { speech: rawDefaults.speech } : {}),
    ...(rawDefaults?.sfx !== undefined ? { sfx: rawDefaults.sfx } : {}),
    ...(rawDefaults?.music !== undefined ? { music: rawDefaults.music } : {}),
    ...(rawDefaults?.defaultSpeechVoice ? { defaultSpeechVoice: rawDefaults.defaultSpeechVoice } : {}),
  };

  // Resolve effective defaults per capability
  let resolvedImage =
    matchConfiguredModelOption(availableImage, configuredImage, providersById, "image") ??
    availableImage[0] ??
    null;
  // When in auto mode and Google is the auto-picked provider, honor a customized legacy geminiImageModel
  if (
    !configuredImage &&
    resolvedImage?.providerId === "google" &&
    legacyMedia.geminiImageModel &&
    legacyMedia.geminiImageModel !== resolvedImage.modelId
  ) {
    const legacyMatch = availableImage.find(
      (opt) => opt.providerId === "google" && opt.modelId === legacyMedia.geminiImageModel,
    );
    if (legacyMatch) resolvedImage = legacyMatch;
  }

  const resolvedVideo =
    matchConfiguredModelOption(availableVideo, rawDefaults?.video, providersById, "video") ??
    availableVideo[0] ??
    null;
  const resolvedModel3d =
    matchConfiguredModelOption(availableModel3d, rawDefaults?.model3d, providersById, "model3d") ??
    availableModel3d[0] ??
    null;

  let resolvedSpeech =
    matchConfiguredModelOption(availableSpeech, rawDefaults?.speech, providersById, "speech") ??
    availableSpeech[0] ??
    null;
  if (
    !rawDefaults?.speech &&
    resolvedSpeech?.providerId === "google" &&
    legacyMedia.geminiTtsModel &&
    legacyMedia.geminiTtsModel !== resolvedSpeech.modelId
  ) {
    const legacyTtsMatch = availableSpeech.find(
      (opt) => opt.providerId === "google" && opt.modelId === legacyMedia.geminiTtsModel,
    );
    if (legacyTtsMatch) resolvedSpeech = legacyTtsMatch;
  }

  const externalSfxAuto = availableSfx.find((opt) => opt.protocol !== "procedural-wav") ?? null;
  const brokenIntendedSfx =
    !externalSfxAuto &&
    (credentialsUnreadable || Boolean(findBrokenIntendedExternalAudioProvider(settings, providers, "sfx")));
  const defaultAutoSfx = externalSfxAuto ?? (brokenIntendedSfx ? null : (availableSfx[0] ?? null));
  // Retain configured explicit defaults separately from effective availability:
  // an unresolved explicit audio default NEVER silently falls through to pressmake-procedural.
  const resolvedSfx =
    rawDefaults?.sfx !== undefined && rawDefaults?.sfx !== null
      ? matchConfiguredModelOption(availableSfx, rawDefaults.sfx, providersById, "sfx")
      : defaultAutoSfx;

  const externalMusicAuto = availableMusic.find((opt) => opt.protocol !== "procedural-wav") ?? null;
  const brokenIntendedMusic =
    !externalMusicAuto &&
    (credentialsUnreadable || Boolean(findBrokenIntendedExternalAudioProvider(settings, providers, "music")));
  const defaultAutoMusic = externalMusicAuto ?? (brokenIntendedMusic ? null : (availableMusic[0] ?? null));
  const resolvedMusic =
    rawDefaults?.music !== undefined && rawDefaults?.music !== null
      ? matchConfiguredModelOption(availableMusic, rawDefaults.music, providersById, "music")
      : defaultAutoMusic;

  const googleEntry = providersById.get("google");
  const codexEntry = providersById.get("codex-cli");
  const geminiImageReady = Boolean(googleEntry?.connected && googleEntry?.enabled);
  const codexImageReady = Boolean(
    codexEntry?.connected && codexEntry?.enabled && settings.codex.imageGenerationEnabled,
  );
  const geminiTtsReady = Boolean(googleEntry?.connected && googleEntry?.enabled);

  const activeImageProvider = !resolvedImage
    ? "none"
    : resolvedImage.providerId === "google"
      ? "gemini"
      : resolvedImage.providerId === "codex-cli"
        ? "codex"
        : resolvedImage.providerId;

  return MediaCapabilitiesStatusSchema.parse({
    providers,
    availableModels: {
      image: availableImage,
      video: availableVideo,
      model3d: availableModel3d,
      speech: availableSpeech,
      sfx: availableSfx,
      music: availableMusic,
    },
    resolvedDefaults: {
      image: resolvedImage,
      video: resolvedVideo,
      model3d: resolvedModel3d,
      speech: resolvedSpeech,
      sfx: resolvedSfx,
      music: resolvedMusic,
    },
    configuredDefaults,
    imageAvailable: availableImage.length > 0,
    speechAvailable: availableSpeech.length > 0,
    sfxAvailable: availableSfx.length > 0,
    musicAvailable: availableMusic.length > 0,
    videoAvailable: availableVideo.length > 0,
    model3dAvailable: availableModel3d.length > 0,
    activeImageProvider,
    geminiImageReady,
    codexImageReady,
    geminiTtsReady,
    geminiImageModel: legacyMedia.geminiImageModel,
    geminiTtsModel: legacyMedia.geminiTtsModel,
    geminiTtsVoice: rawDefaults?.defaultSpeechVoice ?? legacyMedia.geminiTtsVoice,
  });
}
