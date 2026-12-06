import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
  getSupportedThinkingLevels,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { isDeployCredentialId, type ByokApiProtocol, type ByokPresetId, type ByokThinkingLevel } from "@pressmake/protocol";
import { isLoopbackBaseUrl } from "./provider-registry.js";
import { redactSecrets } from "./redact.js";

const BUILTIN_BYOK_PRESET_IDS = new Set<string>([
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
]);

type ProviderConfigInput = Parameters<ModelRuntime["registerProvider"]>[1];

export interface ByokPresetDefinition {
  id: ByokPresetId;
  displayName: string;
  providerId: string;
  defaultModelId: string;
  suggestedModels: readonly string[];
  defaultBaseUrl: string;
  defaultApiProtocol: ByokApiProtocol;
  requiresBaseUrl: boolean;
}

export const BYOK_PRESETS: readonly ByokPresetDefinition[] = [
  {
    id: "openai",
    displayName: "OpenAI",
    providerId: "openai",
    defaultModelId: "gpt-6.2-sol",
    suggestedModels: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-5.4-mini"],
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultApiProtocol: "openai-responses",
    requiresBaseUrl: false,
  },
  {
    id: "anthropic",
    displayName: "Anthropic (Claude)",
    providerId: "anthropic",
    defaultModelId: "claude-sonnet-5-5",
    suggestedModels: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
    defaultBaseUrl: "https://api.anthropic.com",
    defaultApiProtocol: "anthropic-messages",
    requiresBaseUrl: false,
  },
  {
    id: "google",
    displayName: "Google Gemini",
    providerId: "google",
    defaultModelId: "gemini-4-hydrogen",
    suggestedModels: ["gemini-4-hydrogen", "gemini-4-neon", "gemini-3.8-flash", "gemini-4-argon"],
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultApiProtocol: "google-generative-ai",
    requiresBaseUrl: false,
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    providerId: "deepseek",
    defaultModelId: "deepseek-flash",
    suggestedModels: ["deepseek-flash", "deepseek-v4-pro"],
    defaultBaseUrl: "https://api.deepseek.com",
    defaultApiProtocol: "openai-completions",
    requiresBaseUrl: false,
  },
  {
    id: "openrouter",
    displayName: "OpenRouter",
    providerId: "openrouter",
    defaultModelId: "anthropic/claude-sonnet-5.5",
    suggestedModels: ["anthropic/claude-sonnet-5.5", "google/gemini-4-hydrogen", "openai/gpt-6.2-sol"],
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    defaultApiProtocol: "openai-completions",
    requiresBaseUrl: false,
  },
  {
    id: "custom-openai",
    displayName: "自定义 OpenAI 兼容接口",
    providerId: "custom-openai",
    defaultModelId: "gpt-4o-mini",
    suggestedModels: ["gpt-4o-mini", "deepseek-flash", "qwen-max"],
    defaultBaseUrl: "",
    defaultApiProtocol: "openai-completions",
    requiresBaseUrl: true,
  },
] as const;

export function getByokPreset(id: ByokPresetId): ByokPresetDefinition {
  return BYOK_PRESETS.find((p) => p.id === id) ?? BYOK_PRESETS[0]!;
}

export interface ByokModelCapabilitiesMetadata {
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  supportsImages?: boolean;
}

export interface CreateConfiguredRuntimeParams {
  presetId?: ByokPresetId;
  providerId: string;
  modelId: string;
  apiKey?: string;
  baseUrl?: string;
  apiProtocol?: ByokApiProtocol;
  allowBaseUrlOverride?: boolean;
  modelMetadata?: ByokModelCapabilitiesMetadata;
}

type ThinkingLevelMapSpec = Partial<
  Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max", string | null>
>;

export function inferFallbackModelCapabilities(
  modelId: string,
  protocol: ByokApiProtocol,
  metadata?: ByokModelCapabilitiesMetadata,
): {
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input: ("text" | "image")[];
  thinkingLevelMap?: ThinkingLevelMapSpec;
} {
  const id = modelId.toLowerCase();
  const supportsImages = metadata?.supportsImages ?? true;
  const input: ("text" | "image")[] = supportsImages ? ["text", "image"] : ["text"];

  if (protocol === "google-generative-ai" || /gemini|gemma-?4/i.test(id)) {
    const isGemini4 = /gemini-(?:[4-9]|[1-9]\d)/.test(id);
    const isGemini3Pro = /gemini-3(?:\.\d+)?-pro/.test(id);
    const isGemini3Flash =
      /gemini-3(?:\.\d+)?-flash/.test(id) ||
      id === "gemini-flash-latest" ||
      id === "gemini-flash-lite-latest";
    const isGemma4 = /gemma-?4/.test(id);
    const isGemini25 = /gemini-2\.5/.test(id);
    const reasoning =
      metadata?.reasoning ??
      (isGemini4 || isGemini3Pro || isGemini3Flash || isGemma4 || isGemini25 || /thinking|deep-research/.test(id));
    const thinkingLevelMap: ThinkingLevelMapSpec | undefined = isGemini4
      ? { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null }
      : isGemini3Pro
        ? { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null }
        : isGemini3Flash
          ? { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null }
          : isGemma4
            ? { off: null, minimal: "MINIMAL", low: null, medium: null, high: "HIGH" }
            : undefined;
    return {
      contextWindow: metadata?.contextWindow ?? (isGemma4 ? 262_144 : 1_048_576),
      maxTokens: metadata?.maxTokens ?? 65_536,
      reasoning,
      input,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    };
  }

  if (protocol === "anthropic-messages" || /claude/i.test(id)) {
    const isModernClaude = /claude-(?:3-7|4|5|opus|sonnet|fable|haiku-4-5|haiku-5)/.test(id);
    const isClaude5Or46Plus = /claude-(?:[5-9]|(?:opus|sonnet|haiku|fable)-(?:5|4-[6-9]))/.test(id);
    const reasoning = metadata?.reasoning ?? isModernClaude;
    return {
      contextWindow: metadata?.contextWindow ?? (isClaude5Or46Plus ? 1_000_000 : 200_000),
      maxTokens: metadata?.maxTokens ?? (isClaude5Or46Plus ? 128_000 : 64_000),
      reasoning,
      input,
      ...(isClaude5Or46Plus
        ? {
            thinkingLevelMap: {
              off: null,
              minimal: null,
              low: "low",
              medium: "medium",
              high: "high",
              xhigh: "xhigh",
              max: "max",
            },
          }
        : {}),
    };
  }

  const isReasoningOpenAiOrDeepSeek =
    /(?:^|\/)(?:gpt-[5-9]|o[134](?:$|[-.])|deepseek-(?:reasoner|flash|v4|r1))|reasoning|thinking/.test(id);
  const reasoning = metadata?.reasoning ?? isReasoningOpenAiOrDeepSeek;
  return {
    contextWindow: metadata?.contextWindow ?? (isReasoningOpenAiOrDeepSeek ? 272_000 : 128_000),
    maxTokens: metadata?.maxTokens ?? (isReasoningOpenAiOrDeepSeek ? 128_000 : 65_536),
    reasoning,
    input,
  };
}

export interface ResolvedByokEndpoint {
  presetId: ByokPresetId;
  providerId: string;
  modelId: string;
  baseUrl?: string;
  apiProtocol: ByokApiProtocol;
}

/**
 * Resolves a BYOK endpoint strictly bound to the chosen preset so switching presets can NEVER
 * send a newly selected provider's API key to a stale custom Base URL from another preset!
 * Built-in presets always bind to their canonical provider & official endpoint; custom endpoints
 * are exclusively allowed on `custom-openai`.
 */
export function resolveByokEndpointConfig(params: {
  presetId?: ByokPresetId;
  providerId?: string;
  modelId?: string;
  baseUrl?: string;
  apiProtocol?: ByokApiProtocol;
  allowBaseUrlOverride?: boolean;
}): ResolvedByokEndpoint {
  const rawProviderId = params.providerId?.trim();
  if (rawProviderId && isDeployCredentialId(rawProviderId)) throw new Error("Deployment credentials are reserved");
  const presetId: ByokPresetId =
    params.presetId ??
    (rawProviderId
      ? BUILTIN_BYOK_PRESET_IDS.has(rawProviderId)
        ? (rawProviderId as ByokPresetId)
        : "custom-openai"
      : "openai");
  const preset = getByokPreset(presetId);
  const modelId = params.modelId?.trim() || preset.defaultModelId;
  if (presetId !== "custom-openai") {
    const overrideBaseUrl =
      params.allowBaseUrlOverride === true && params.baseUrl?.trim()
        ? params.baseUrl.trim()
        : undefined;
    return {
      presetId,
      providerId: preset.providerId,
      modelId,
      ...(overrideBaseUrl ? { baseUrl: overrideBaseUrl } : {}),
      apiProtocol: preset.defaultApiProtocol,
    };
  }
  const trimmedBaseUrl = params.baseUrl?.trim() || undefined;
  const effectiveProviderId =
    rawProviderId && !BUILTIN_BYOK_PRESET_IDS.has(rawProviderId) ? rawProviderId : "custom-openai";
  return {
    presetId: "custom-openai",
    providerId: effectiveProviderId,
    modelId,
    ...(trimmedBaseUrl ? { baseUrl: trimmedBaseUrl } : {}),
    apiProtocol: params.apiProtocol ?? preset.defaultApiProtocol,
  };
}

export async function createConfiguredModelRuntime(
  params: CreateConfiguredRuntimeParams,
): Promise<{ runtime: ModelRuntime; model: Model<Api> }> {
  if (isDeployCredentialId(params.providerId)) throw new Error("Deployment credentials are reserved");
  // Strictly isolate from user ambient ~/.pi/agent/models.json and ~/.pi/agent/auth.json
  // so local Pi config files can NEVER hijack official BYOK preset endpoints!
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });

  const resolvedCfg = params.presetId
    ? resolveByokEndpointConfig(params)
    : {
        presetId: undefined,
        providerId: params.providerId,
        modelId: params.modelId,
        ...(params.baseUrl?.trim() ? { baseUrl: params.baseUrl.trim() } : {}),
        apiProtocol: params.apiProtocol ?? ("openai-completions" as ByokApiProtocol),
      };
  const preset = resolvedCfg.presetId ? getByokPreset(resolvedCfg.presetId) : undefined;
  const trimmedBaseUrl = resolvedCfg.baseUrl?.trim() || undefined;
  const effectiveProtocol: Api = resolvedCfg.apiProtocol as Api;

  // Check if built-in model exists AND user is NOT using a custom Base URL
  const builtinModel =
    !trimmedBaseUrl && (!params.presetId || params.presetId !== "custom-openai")
      ? runtime.getModel(resolvedCfg.providerId, resolvedCfg.modelId)
      : undefined;

  if (builtinModel) {
    if (params.apiKey) {
      await runtime.setRuntimeApiKey(resolvedCfg.providerId, params.apiKey);
    }
    return { runtime, model: builtinModel };
  }

  const effectiveBaseUrl = trimmedBaseUrl || preset?.defaultBaseUrl;
  if (!effectiveBaseUrl) {
    throw new Error(
      `Provider "${resolvedCfg.providerId}" requires a Base URL (e.g. https://api.openai.com/v1)`,
    );
  }
  if (!/^https?:\/\//i.test(effectiveBaseUrl)) {
    throw new Error(`Invalid Base URL "${effectiveBaseUrl}": must start with http:// or https://`);
  }

  const runtimeApiKey =
    params.apiKey?.trim() ||
    (isLoopbackBaseUrl(effectiveBaseUrl) ? "pressmake-local-no-key" : undefined);

  const inferred = inferFallbackModelCapabilities(
    resolvedCfg.modelId,
    resolvedCfg.apiProtocol,
    params.modelMetadata,
  );
  const customProviderId = `pressmake-byok-${resolvedCfg.providerId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const providerConfig: ProviderConfigInput = {
    name: preset?.displayName ?? resolvedCfg.providerId,
    baseUrl: effectiveBaseUrl,
    api: effectiveProtocol,
    ...(runtimeApiKey ? { apiKey: runtimeApiKey } : {}),
    models: [
      {
        id: resolvedCfg.modelId,
        name: resolvedCfg.modelId,
        api: effectiveProtocol,
        baseUrl: effectiveBaseUrl,
        input: inferred.input,
        reasoning: inferred.reasoning,
        ...(inferred.thinkingLevelMap ? { thinkingLevelMap: inferred.thinkingLevelMap } : {}),
        contextWindow: inferred.contextWindow,
        maxTokens: inferred.maxTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  };

  runtime.registerProvider(customProviderId, providerConfig);
  if (runtimeApiKey) {
    await runtime.setRuntimeApiKey(customProviderId, runtimeApiKey);
  }

  const resolved = runtime.getModel(customProviderId, resolvedCfg.modelId);
  if (!resolved) {
    throw new Error(`Failed to register model "${resolvedCfg.modelId}" on provider "${customProviderId}"`);
  }
  return { runtime, model: resolved };
}

export interface ByokConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  providerId: string;
  modelId: string;
  replyPreview?: string;
  errorMessage?: string;
}

export async function testByokConnection(
  params: CreateConfiguredRuntimeParams & { apiKey?: string; timeoutMs?: number },
): Promise<ByokConnectionTestResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 15_000);
  const secretList = params.apiKey ? [params.apiKey] : [];
  try {
    const { runtime, model } = await createConfiguredModelRuntime(params);
    const msg = await runtime.completeSimple(
      model,
      {
        messages: [
          {
            role: "user",
            content: "Reply with exactly: OK",
            timestamp: Date.now(),
          },
        ],
      },
      { maxTokens: 16, signal: controller.signal },
    );
    if (msg.stopReason === "error") {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        providerId: params.providerId,
        modelId: params.modelId,
        errorMessage: redactSecrets(msg.errorMessage || "Model returned an error response", secretList),
      };
    }
    const text = redactSecrets(
      msg.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("")
        .trim()
        .slice(0, 80),
      secretList,
    );
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      providerId: params.providerId,
      modelId: params.modelId,
      ...(text ? { replyPreview: text } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      providerId: params.providerId,
      modelId: params.modelId,
      errorMessage: redactSecrets(err instanceof Error ? err.message : String(err), secretList),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface ByokModelCatalogItem {
  id: string;
  name: string;
  providerId: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  thinkingLevels?: ByokThinkingLevel[];
  supportsImages?: boolean;
  source: "live" | "builtin" | "preset";
  recommended?: boolean;
}

export interface ByokModelDiscoveryResult {
  presetId: ByokPresetId;
  providerId: string;
  source: "live" | "builtin" | "preset";
  models: ByokModelCatalogItem[];
  fetchedAt: string;
  warning?: string;
  errorMessage?: string;
}

export interface DiscoverByokModelsParams {
  presetId?: ByokPresetId;
  providerId?: string;
  baseUrl?: string;
  apiProtocol?: ByokApiProtocol;
  allowBaseUrlOverride?: boolean;
  suggestedModels?: readonly string[];
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const MAX_DISCOVERY_PAGES = 10;
const MAX_DISCOVERED_MODELS = 500;
const NOT_CHAT_MODEL_RE =
  /(?:^|[-/_.:])(?:embed|embedding|embeddings|aqa|imagen|veo|lyria|chirp|rerank|reranker|bge|tts|stt|asr|whisper|transcribe|transcription|moderation|omni-moderation|realtime|live-preview|native-audio|computer-use|dall-e|sora|babbage|davinci|audio-preview|search-preview|flux|sdxl|stable-diffusion)(?=$|[-/_.\d])|-image(?:-|$)/i;
const NOT_CHAT_KIND_RE =
  /^(?:embed|embedding|embeddings|rerank|reranker|tts|stt|asr|speech|transcription|moderation|image|video|audio)$/i;
const CHAT_KIND_RE = /^(?:chat|llm|text|text-generation|completion|vlm|reasoning)$/i;

let builtinPiModelsPromise: Promise<Map<string, Map<string, Model<Api>>>> | null = null;

async function getBuiltinPiModelsByProvider(): Promise<Map<string, Map<string, Model<Api>>>> {
  if (!builtinPiModelsPromise) {
    builtinPiModelsPromise = ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      modelsStore: new InMemoryModelsStore(),
      allowModelNetwork: false,
      refreshOnCreate: false,
    })
      .then((runtime) => {
        const grouped = new Map<string, Map<string, Model<Api>>>();
        for (const m of runtime.getModels()) {
          let byId = grouped.get(m.provider);
          if (!byId) {
            byId = new Map<string, Model<Api>>();
            grouped.set(m.provider, byId);
          }
          byId.set(m.id, m);
        }
        return grouped;
      })
      .catch(() => new Map<string, Map<string, Model<Api>>>());
  }
  return builtinPiModelsPromise;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function safeTokenLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 100_000_000
    ? value
    : undefined;
}

function parseVersionScore(id: string): [number, number] {
  // Match patterns like gemini-3.8-flash, gpt-6.1-sol, claude-sonnet-5-5, claude-opus-4-8, gemini-4-argon
  const dotted = id.match(/(?:^|[-/_])(\d{1,2})\.(\d{1,2})(?=$|[-/_a-z])/i);
  if (dotted) return [Number(dotted[1]), Number(dotted[2])];
  const dashed = id.match(/(?:sonnet|opus|haiku|fable|gemini|gpt|o|v|r|deepseek|qwen)-(\d{1,2})-(\d{1,2})(?=$|[-/_])/i);
  if (dashed && Number(dashed[2]) < 20) return [Number(dashed[1]), Number(dashed[2])];
  const single = id.match(/(?:gemini|gpt|sonnet|opus|haiku|fable|gemma|deepseek|o)-?(\d{1,2})(?=$|[-/_])/i);
  if (single) return [Number(single[1]), 0];
  return [0, 0];
}

function isDatedSnapshot(id: string): boolean {
  return /-(?:20\d{2}-?\d{2}-?\d{2}|0\d{3}|\d{4})$/.test(id);
}

function sortByokModels(
  items: ByokModelCatalogItem[],
  preset: ByokPresetDefinition,
): ByokModelCatalogItem[] {
  const suggestedIdx = new Map<string, number>();
  preset.suggestedModels.forEach((id, idx) => suggestedIdx.set(id, idx));

  const enriched = items.map((item) => ({
    ...item,
    ...(suggestedIdx.has(item.id) ? { recommended: true } : {}),
  }));

  enriched.sort((a, b) => {
    const sa = suggestedIdx.get(a.id);
    const sb = suggestedIdx.get(b.id);
    if (sa !== undefined && sb !== undefined) return sa - sb;
    if (sa !== undefined) return -1;
    if (sb !== undefined) return 1;

    const [vaMaj, vaMin] = parseVersionScore(a.id);
    const [vbMaj, vbMin] = parseVersionScore(b.id);
    if (vaMaj !== vbMaj) return vbMaj - vaMaj;
    if (vaMin !== vbMin) return vbMin - vaMin;

    const da = isDatedSnapshot(a.id) ? 1 : 0;
    const db = isDatedSnapshot(b.id) ? 1 : 0;
    if (da !== db) return da - db;

    const pa = /preview|exp|experimental/i.test(a.id) ? 1 : 0;
    const pb = /preview|exp|experimental/i.test(b.id) ? 1 : 0;
    if (pa !== pb) return pa - pb;

    return a.id.localeCompare(b.id);
  });

  return enriched;
}

export async function listBuiltinByokModels(
  presetId: ByokPresetId,
): Promise<{ source: "builtin" | "preset"; models: ByokModelCatalogItem[] }> {
  const preset = getByokPreset(presetId);
  const grouped = await getBuiltinPiModelsByProvider();
  const providerModels = grouped.get(preset.providerId);
  if (providerModels && providerModels.size > 0) {
    const items: ByokModelCatalogItem[] = [];
    for (const m of providerModels.values()) {
      if (NOT_CHAT_MODEL_RE.test(m.id)) continue;
      items.push({
        id: m.id,
        name: m.name || m.id,
        providerId: preset.providerId,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        reasoning: Boolean(m.reasoning),
        thinkingLevels: m.reasoning ? getSupportedThinkingLevels(m) : [],
        supportsImages: Array.isArray(m.input) && m.input.includes("image"),
        source: "builtin",
      });
    }
    if (items.length > 0) {
      return { source: "builtin", models: sortByokModels(items, preset) };
    }
  }
  const fallback: ByokModelCatalogItem[] = preset.suggestedModels.map((id) => ({
    id,
    name: id,
    providerId: preset.providerId,
    source: "preset",
    recommended: true,
  }));
  return { source: "preset", models: fallback };
}

function buildModelsListUrl(
  baseUrl: string,
  protocol: ByokApiProtocol,
  cursor?: string,
): URL {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const endpoint =
    protocol === "anthropic-messages"
      ? normalizedBase.endsWith("/v1")
        ? `${normalizedBase}/models`
        : `${normalizedBase}/v1/models`
      : `${normalizedBase}/models`;
  const url = new URL(endpoint);
  if (protocol === "google-generative-ai") {
    url.searchParams.set("pageSize", "100");
    if (cursor) url.searchParams.set("pageToken", cursor);
  } else if (protocol === "anthropic-messages") {
    url.searchParams.set("limit", "100");
    if (cursor) url.searchParams.set("after_id", cursor);
  }
  return url;
}

function parseLiveModelEntry(
  entry: unknown,
  protocol: ByokApiProtocol,
  providerId: string,
  builtinMap?: Map<string, Model<Api>>,
): ByokModelCatalogItem | null {
  if (!isPlainRecord(entry)) return null;
  const isGoogle = protocol === "google-generative-ai";

  // Respect explicit provider type/modality tags if present
  const rawKinds = [entry.model_type, entry.type]
    .filter((v): v is string => typeof v === "string" && v !== "model")
    .map((v) => v.toLowerCase());
  if (rawKinds.some((k) => NOT_CHAT_KIND_RE.test(k)) && !rawKinds.some((k) => CHAT_KIND_RE.test(k))) {
    return null;
  }

  if (isGoogle) {
    const methods = Array.isArray(entry.supportedGenerationMethods)
      ? entry.supportedGenerationMethods.filter((m): m is string => typeof m === "string")
      : undefined;
    if (methods && methods.length > 0 && !methods.includes("generateContent")) {
      return null;
    }
  }

  const rawId = nonEmptyString(isGoogle ? entry.name : entry.id);
  const id = isGoogle ? rawId?.replace(/^models\//, "") : rawId;
  if (!id || id.length > 200 || /[\s\x00-\x1f]/.test(id)) return null;
  if (NOT_CHAT_MODEL_RE.test(id)) return null;

  const arch = isPlainRecord(entry.architecture) ? entry.architecture : undefined;
  const outputModalities = Array.isArray(arch?.output_modalities)
    ? arch.output_modalities.filter((m): m is string => typeof m === "string")
    : undefined;
  if (outputModalities && outputModalities.length > 0 && !outputModalities.includes("text")) {
    return null;
  }

  const known = builtinMap?.get(id);
  const displayName = (
    nonEmptyString(entry.displayName) ??
    nonEmptyString(entry.display_name) ??
    nonEmptyString(entry.name && !isGoogle ? entry.name : undefined) ??
    known?.name ??
    id
  ).slice(0, 200);

  const contextWindow =
    safeTokenLimit(entry.contextWindow ?? entry.context_length ?? entry.inputTokenLimit) ??
    known?.contextWindow;
  const topProvider = isPlainRecord(entry.top_provider) ? entry.top_provider : undefined;
  const maxTokens =
    safeTokenLimit(
      entry.maxTokens ??
        entry.max_tokens ??
        entry.outputTokenLimit ??
        topProvider?.max_completion_tokens,
    ) ?? known?.maxTokens;
  const inferredCaps = inferFallbackModelCapabilities(id, protocol);
  const reasoning =
    typeof entry.thinking === "boolean"
      ? entry.thinking
      : typeof entry.reasoning === "boolean"
        ? entry.reasoning
        : Array.isArray(entry.supported_parameters)
          ? entry.supported_parameters.some((p) => p === "reasoning" || p === "reasoning_effort")
          : known?.reasoning ?? inferredCaps.reasoning;
  const supportsImages = Array.isArray(arch?.input_modalities)
    ? arch.input_modalities.includes("image")
    : Array.isArray(entry.input)
      ? entry.input.includes("image")
      : known
        ? Array.isArray(known.input) && known.input.includes("image")
        : undefined;

  return {
    id,
    name: displayName,
    providerId,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(known?.reasoning && reasoning ? { thinkingLevels: getSupportedThinkingLevels(known) } : {}),
    ...(supportsImages !== undefined ? { supportsImages } : {}),
    source: "live",
  };
}

/**
 * Discovers selectable chat/coding models for a BYOK provider:
 * - If an API key (and valid Base URL) is available, queries the provider's official `/models` API
 *   using protocol-accurate auth (`x-goog-api-key` for Gemini, `x-api-key` + `anthropic-version` for Claude,
 *   `Authorization: Bearer` for OpenAI/DeepSeek/OpenRouter/Custom) and pagination, enriching with
 *   built-in Pi metadata (display name, context window, reasoning, vision).
 * - If no key is saved yet or remote discovery fails, gracefully returns the up-to-date built-in catalog
 *   with a redacted non-blocking warning so users can still pick models without typing raw IDs.
 */
export async function discoverByokModels(
  params: DiscoverByokModelsParams,
): Promise<ByokModelDiscoveryResult> {
  const fetchedAt = new Date().toISOString();
  const resolved = resolveByokEndpointConfig({
    ...(params.presetId !== undefined ? { presetId: params.presetId } : {}),
    ...(params.providerId !== undefined ? { providerId: params.providerId } : {}),
    ...(params.baseUrl !== undefined ? { baseUrl: params.baseUrl } : {}),
    ...(params.apiProtocol !== undefined ? { apiProtocol: params.apiProtocol } : {}),
    ...(params.allowBaseUrlOverride !== undefined
      ? { allowBaseUrlOverride: params.allowBaseUrlOverride }
      : {}),
  });
  const preset = getByokPreset(resolved.presetId);
  const builtin = await listBuiltinByokModels(resolved.presetId);
  const customFallbackModels: ByokModelCatalogItem[] | null =
    params.suggestedModels && params.suggestedModels.length > 0
      ? params.suggestedModels
          .map((id) => id.trim())
          .filter(Boolean)
          .map((id) => ({
            id,
            name: id,
            providerId: resolved.providerId,
            source: "preset" as const,
            recommended: true,
          }))
      : null;
  const fallbackSource: "builtin" | "preset" = customFallbackModels ? "preset" : builtin.source;
  const fallbackModels = customFallbackModels ?? (resolved.baseUrl
    ? builtin.models.map(({ thinkingLevels: _ignored, ...model }) => model)
    : builtin.models);
  const effectiveBaseUrl = resolved.baseUrl?.trim() || preset.defaultBaseUrl;
  const apiKey = params.apiKey?.trim() || "";
  const loopback = isLoopbackBaseUrl(effectiveBaseUrl);
  const secrets = apiKey ? [apiKey] : [];

  if (!effectiveBaseUrl || !/^https?:\/\//i.test(effectiveBaseUrl)) {
    return {
      presetId: resolved.presetId,
      providerId: resolved.providerId,
      source: fallbackSource,
      models: fallbackModels,
      fetchedAt,
      ...(resolved.presetId === "custom-openai"
        ? { warning: "填写 Base URL 与 API Key 后可点击「刷新模型」自动拉取列表。" }
        : {}),
    };
  }

  // Without an API key (and not a keyless local loopback gateway), return built-in/preset catalog immediately.
  if (!apiKey && !loopback) {
    return {
      presetId: resolved.presetId,
      providerId: resolved.providerId,
      source: fallbackSource,
      models: fallbackModels,
      fetchedAt,
    };
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const headers: Record<string, string> = { accept: "application/json" };
  if (resolved.apiProtocol === "google-generative-ai") {
    if (apiKey) headers["x-goog-api-key"] = apiKey;
  } else if (resolved.apiProtocol === "anthropic-messages") {
    if (apiKey) headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (apiKey) {
    headers["authorization"] = `Bearer ${apiKey}`;
  }

  const groupedBuiltin = await getBuiltinPiModelsByProvider();
  const builtinMap = resolved.baseUrl ? undefined : groupedBuiltin.get(resolved.providerId);
  const discovered = new Map<string, ByokModelCatalogItem>();
  const seenCursors = new Set<string>();
  const signal = AbortSignal.timeout(params.timeoutMs ?? 12_000);

  try {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_DISCOVERY_PAGES; page += 1) {
      const url = buildModelsListUrl(effectiveBaseUrl, resolved.apiProtocol, cursor);
      const response = await fetchFn(url, { headers, signal, redirect: "error" });
      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        const detail = bodyText ? `：${bodyText.slice(0, 160)}` : "";
        throw new Error(`HTTP ${response.status}${detail}`);
      }
      const body: unknown = await response.json();
      const entries = isPlainRecord(body)
        ? resolved.apiProtocol === "google-generative-ai"
          ? body.models
          : body.data
        : undefined;
      if (!Array.isArray(entries)) {
        throw new Error("服务商未返回标准模型列表格式");
      }
      for (const entry of entries) {
        const parsed = parseLiveModelEntry(entry, resolved.apiProtocol, resolved.providerId, builtinMap);
        if (parsed) {
          discovered.set(parsed.id, parsed);
        }
        if (discovered.size >= MAX_DISCOVERED_MODELS) break;
      }
      if (discovered.size >= MAX_DISCOVERED_MODELS) break;

      cursor = isPlainRecord(body)
        ? resolved.apiProtocol === "google-generative-ai"
          ? nonEmptyString(body.nextPageToken)
          : resolved.apiProtocol === "anthropic-messages" && body.has_more === true
            ? nonEmptyString(body.last_id)
            : undefined
        : undefined;
      if (!cursor || seenCursors.has(cursor)) break;
      seenCursors.add(cursor);
    }

    if (discovered.size > 0) {
      const sortPreset: ByokPresetDefinition = customFallbackModels
        ? { ...preset, suggestedModels: params.suggestedModels ?? [] }
        : preset;
      return {
        presetId: resolved.presetId,
        providerId: resolved.providerId,
        source: "live",
        models: sortByokModels([...discovered.values()], sortPreset),
        fetchedAt,
      };
    }

    return {
      presetId: resolved.presetId,
      providerId: resolved.providerId,
      source: fallbackSource,
      models: fallbackModels,
      fetchedAt,
      warning: "在线未返回可用对话模型，已显示内置目录。",
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanMsg = redactSecrets(rawMsg, secrets);
    return {
      presetId: resolved.presetId,
      providerId: resolved.providerId,
      source: fallbackSource,
      models: fallbackModels,
      fetchedAt,
      warning: `在线拉取失败（${cleanMsg}），已显示内置目录。`,
      errorMessage: cleanMsg,
    };
  }
}
