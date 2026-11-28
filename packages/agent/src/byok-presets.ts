import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ByokApiProtocol, ByokPresetId } from "@pressmake/protocol";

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
    defaultModelId: "gpt-4.1",
    suggestedModels: ["gpt-4.1", "gpt-4.1-mini", "gpt-4o", "o4-mini"],
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultApiProtocol: "openai-responses",
    requiresBaseUrl: false,
  },
  {
    id: "anthropic",
    displayName: "Anthropic (Claude)",
    providerId: "anthropic",
    defaultModelId: "claude-sonnet-4-20250514",
    suggestedModels: ["claude-sonnet-4-20250514", "claude-3-7-sonnet-latest", "claude-3-5-haiku-latest"],
    defaultBaseUrl: "https://api.anthropic.com",
    defaultApiProtocol: "anthropic-messages",
    requiresBaseUrl: false,
  },
  {
    id: "google",
    displayName: "Google Gemini",
    providerId: "google",
    defaultModelId: "gemini-2.5-flash",
    suggestedModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultApiProtocol: "google-generative-ai",
    requiresBaseUrl: false,
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    providerId: "deepseek",
    defaultModelId: "deepseek-chat",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
    defaultBaseUrl: "https://api.deepseek.com",
    defaultApiProtocol: "openai-completions",
    requiresBaseUrl: false,
  },
  {
    id: "openrouter",
    displayName: "OpenRouter",
    providerId: "openrouter",
    defaultModelId: "anthropic/claude-sonnet-4",
    suggestedModels: ["anthropic/claude-sonnet-4", "openai/gpt-4.1", "google/gemini-2.5-pro"],
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    defaultApiProtocol: "openai-completions",
    requiresBaseUrl: false,
  },
  {
    id: "custom-openai",
    displayName: "自定义 OpenAI 兼容接口",
    providerId: "custom-openai",
    defaultModelId: "gpt-4o-mini",
    suggestedModels: ["gpt-4o-mini", "deepseek-chat", "qwen-max"],
    defaultBaseUrl: "",
    defaultApiProtocol: "openai-completions",
    requiresBaseUrl: true,
  },
] as const;

export function getByokPreset(id: ByokPresetId): ByokPresetDefinition {
  return BYOK_PRESETS.find((p) => p.id === id) ?? BYOK_PRESETS[0]!;
}

export interface CreateConfiguredRuntimeParams {
  presetId?: ByokPresetId;
  providerId: string;
  modelId: string;
  apiKey?: string;
  baseUrl?: string;
  apiProtocol?: ByokApiProtocol;
}

export async function createConfiguredModelRuntime(
  params: CreateConfiguredRuntimeParams,
): Promise<{ runtime: ModelRuntime; model: Model<Api> }> {
  const runtime = await ModelRuntime.create({
    allowModelNetwork: false,
    refreshOnCreate: false,
  });

  const preset = params.presetId ? getByokPreset(params.presetId) : undefined;
  const trimmedBaseUrl = params.baseUrl?.trim() || undefined;
  const effectiveProtocol: Api =
    (params.apiProtocol ?? preset?.defaultApiProtocol ?? "openai-completions") as Api;

  // Check if built-in model exists AND user is NOT overriding baseUrl/protocol
  const builtinModel =
    !trimmedBaseUrl && !params.apiProtocol
      ? runtime.getModel(params.providerId, params.modelId)
      : undefined;

  if (builtinModel) {
    if (params.apiKey) {
      await runtime.setRuntimeApiKey(params.providerId, params.apiKey);
    }
    return { runtime, model: builtinModel };
  }

  const effectiveBaseUrl = trimmedBaseUrl || preset?.defaultBaseUrl;
  if (!effectiveBaseUrl) {
    throw new Error(
      `Provider "${params.providerId}" requires a Base URL (e.g. https://api.openai.com/v1)`,
    );
  }
  if (!/^https?:\/\//i.test(effectiveBaseUrl)) {
    throw new Error(`Invalid Base URL "${effectiveBaseUrl}": must start with http:// or https://`);
  }

  const customProviderId = `pressmake-byok-${params.providerId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const providerConfig: ProviderConfigInput = {
    name: preset?.displayName ?? params.providerId,
    baseUrl: effectiveBaseUrl,
    api: effectiveProtocol,
    ...(params.apiKey ? { apiKey: params.apiKey } : {}),
    models: [
      {
        id: params.modelId,
        name: params.modelId,
        api: effectiveProtocol,
        baseUrl: effectiveBaseUrl,
        input: ["text", "image"],
        reasoning: false,
        contextWindow: 128_000,
        maxTokens: 16_384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  };

  runtime.registerProvider(customProviderId, providerConfig);
  if (params.apiKey) {
    await runtime.setRuntimeApiKey(customProviderId, params.apiKey);
  }

  const resolved = runtime.getModel(customProviderId, params.modelId);
  if (!resolved) {
    throw new Error(`Failed to register model "${params.modelId}" on provider "${customProviderId}"`);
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
  params: CreateConfiguredRuntimeParams & { apiKey: string; timeoutMs?: number },
): Promise<ByokConnectionTestResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 15_000);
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
        errorMessage: msg.errorMessage || "Model returned an error response",
      };
    }
    const text = msg.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("")
      .trim()
      .slice(0, 80);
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
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
