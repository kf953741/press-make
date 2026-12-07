import {
  BUILTIN_PROVIDER_DEFINITIONS,
  DEFAULT_VOXA_MCP_URL,
  DEFAULT_VOXA_MODEL,
  discoverByokModels,
  getAcpAgentProfile,
  isLoopbackBaseUrl,
  probeAcpAgentStatus,
  probeClaudeCodeStatus,
  probeCodexStatus,
  redactMediaProviderText,
  redactSecrets,
  resolveToolSurface,
  testByokConnection,
  testVoxaMcpConnection,
  type ByokConnectionTestResult,
  type ByokModelDiscoveryResult,
  type HostToolSurface,
} from "@pressmake/agent";
import {
  MediaJobConflictError,
  MediaJobFingerprintMismatchError,
} from "@pressmake/core";
import type {
  AcpDiscoveryStatus,
  AiSettings,
  ByokApiProtocol,
  ByokPresetId,
  ClaudeCodeDiscoveryStatus,
  CodexDiscoveryStatus,
  RuntimeEvent,
} from "@pressmake/protocol";
import { findCustomProvider, resolveLlmEndpoint } from "./settings-store.js";
import type {
  ByokModelCacheEntry,
  CliProbeState,
  ManagedCloudGatewayInfo,
} from "./types.js";

export function normalizeManagedGatewayUrl(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" && parsed.hostname) return parsed.toString();
    if (parsed.protocol === "http:" && isLoopbackBaseUrl(trimmed)) return parsed.toString();
    return undefined;
  } catch {
    return undefined;
  }
}

export function resolveDesktopToolSurface(
  env: Record<string, string | undefined> = process.env,
): HostToolSurface {
  return resolveToolSurface(undefined, { env });
}

export function detectManagedCloudGateway(
  settings?: Pick<AiSettings, "customProviders">,
  env: Record<string, string | undefined> = process.env,
): ManagedCloudGatewayInfo {
  const customPresets = (settings?.customProviders ?? []).map((provider) => ({
    id: provider.id,
    name: provider.displayName,
    baseUrl: provider.baseUrl,
    enabled: provider.enabled !== false,
    managed: /^pressmake[-_](managed|cloud)/i.test(provider.id.trim()),
    capabilities: provider.capabilities,
  }));
  const envGatewayUrl =
    normalizeManagedGatewayUrl(env.PRESSMAKE_MANAGED_GATEWAY_URL) ??
    normalizeManagedGatewayUrl(env.PRESSMAKE_CLOUD_API_URL);
  if (envGatewayUrl) {
    return {
      configured: true,
      gatewayUrl: envGatewayUrl,
      source: "env",
      customPresets,
    };
  }
  const matchedPreset = customPresets.find(
    (preset) => preset.enabled && preset.managed && preset.capabilities.includes("llm") &&
      Boolean(normalizeManagedGatewayUrl(preset.baseUrl)),
  );
  if (matchedPreset) {
    const normalized = normalizeManagedGatewayUrl(matchedPreset.baseUrl)!;
    return {
      configured: true,
      gatewayUrl: normalized,
      source: "custom-preset",
      presetId: matchedPreset.id,
      customPresets,
    };
  }
  return {
    configured: false,
    customPresets,
  };
}

export function probeCli<T>(
  state: CliProbeState<T>,
  forceRefresh: boolean | undefined,
  probe: () => Promise<T>,
): Promise<T> {
  if (state.pending) return state.pending;
  if (!forceRefresh && state.cached) return Promise.resolve(state.cached);
  state.pending = probe()
    .then((status) => {
      state.cached = status;
      return status;
    })
    .finally(() => { delete state.pending; });
  return state.pending;
}

export function redactStructuredStrings<T>(value: T, secrets: readonly string[]): T {
  return JSON.parse(JSON.stringify(value), (_key, field: unknown) =>
    typeof field === "string" ? redactSecrets(field, secrets) : field,
  ) as T;
}

export function redactRuntimeEvent(
  event: RuntimeEvent,
  secrets: readonly string[],
): RuntimeEvent {
  if (event.type === "assistant_delta") {
    return { ...event, text: redactSecrets(event.text, secrets) };
  }
  if (event.type === "thinking_pulse" && event.thinkingSnippet) {
    return { ...event, thinkingSnippet: redactSecrets(event.thinkingSnippet, secrets) };
  }
  if (event.type === "tool_started" && event.target) {
    return { ...event, target: redactSecrets(event.target, secrets) };
  }
  if (event.type === "tool_finished") {
    if (!event.errorMessage && !event.summary) return event;
    return {
      ...event,
      ...(event.summary ? { summary: redactSecrets(event.summary, secrets) } : {}),
      ...(event.errorMessage ? { errorMessage: redactSecrets(event.errorMessage, secrets) } : {}),
    };
  }
  if (event.type === "plan_proposed" || event.type === "questionnaire_requested") {
    return redactStructuredStrings(event, secrets);
  }
  return event;
}

export async function withSafeMediaDiagnostics<T>(
  collectAllStoredSecrets: (extra?: string | null) => Promise<string[]>,
  operation: (secrets: string[]) => Promise<T>,
): Promise<T> {
  const secrets = await collectAllStoredSecrets();
  try {
    return await operation(secrets);
  } catch (err) {
    const safeMsg = redactMediaProviderText(err instanceof Error ? err.message : String(err), secrets);
    if (err instanceof MediaJobFingerprintMismatchError) {
      throw new MediaJobFingerprintMismatchError(redactMediaProviderText(err.idempotencyKey, secrets), safeMsg);
    }
    if (err instanceof MediaJobConflictError) {
      throw new MediaJobConflictError(safeMsg);
    }
    const wrapped = new Error(safeMsg);
    if (err instanceof Error && err.name && err.name !== "Error") {
      wrapped.name = err.name;
    }
    throw wrapped;
  }
}

export function findCachedByokModelMetadata(
  byokModelsCache: Map<string, ByokModelCacheEntry>,
  presetId: ByokPresetId,
  providerId: string,
  modelId: string,
): { contextWindow?: number; maxTokens?: number; reasoning?: boolean; supportsImages?: boolean } | undefined {
  for (const entry of byokModelsCache.values()) {
    if (entry.result.providerId !== providerId && entry.result.presetId !== presetId) continue;
    const found = entry.result.models.find((m) => m.id === modelId);
    if (found) {
      return {
        ...(found.contextWindow !== undefined ? { contextWindow: found.contextWindow } : {}),
        ...(found.maxTokens !== undefined ? { maxTokens: found.maxTokens } : {}),
        ...(found.reasoning !== undefined ? { reasoning: found.reasoning } : {}),
        ...(found.supportsImages !== undefined ? { supportsImages: found.supportsImages } : {}),
      };
    }
  }
  return undefined;
}

export async function listByokModelsWithCache(
  deps: {
    getSettings: () => Promise<AiSettings>;
    getAiSecret: (providerId: string) => Promise<string | null>;
    collectAllStoredSecrets: (extra?: string | null) => Promise<string[]>;
    byokModelsCache: Map<string, ByokModelCacheEntry>;
    fetchImpl?: typeof fetch | undefined;
  },
  overrides?: {
    presetId?: ByokPresetId;
    providerId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
    forceRefresh?: boolean;
  },
): Promise<ByokModelDiscoveryResult> {
  const settings = await deps.getSettings();
  const effective = resolveLlmEndpoint(settings, overrides);

  const apiKey = (await deps.getAiSecret(effective.providerId)) ?? "";
  const cacheKey = `${effective.providerId}:${effective.presetId}:${effective.baseUrl ?? ""}:${effective.apiProtocol}:${apiKey ? "key" : "nokey"}`;
  const cached = deps.byokModelsCache.get(cacheKey);
  if (!overrides?.forceRefresh && cached && Date.now() < cached.expiresAt) {
    return cached.result;
  }

  const secrets = await deps.collectAllStoredSecrets(apiKey);
  const raw = await discoverByokModels({
    presetId: effective.presetId,
    providerId: effective.providerId,
    ...(effective.baseUrl ? { baseUrl: effective.baseUrl } : {}),
    apiProtocol: effective.apiProtocol,
    allowBaseUrlOverride: effective.allowBaseUrlOverride,
    ...(effective.suggestedModels?.length ? { suggestedModels: effective.suggestedModels } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const result: ByokModelDiscoveryResult = {
    ...raw,
    ...(raw.warning ? { warning: redactSecrets(raw.warning, secrets) } : {}),
    ...(raw.errorMessage ? { errorMessage: redactSecrets(raw.errorMessage, secrets) } : {}),
  };
  if (!result.errorMessage) {
    deps.byokModelsCache.set(cacheKey, {
      expiresAt: Date.now() + 5 * 60_000,
      result,
    });
  }
  return result;
}

export async function testByokWithSettings(
  deps: {
    getSettings: () => Promise<AiSettings>;
    getAiSecret: (providerId: string) => Promise<string | null>;
    collectAllStoredSecrets: (extra?: string | null) => Promise<string[]>;
    fetchImpl?: typeof fetch | undefined;
  },
  overrides?: {
    presetId?: ByokPresetId;
    providerId?: string;
    modelId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
  },
): Promise<ByokConnectionTestResult> {
  const settings = await deps.getSettings();
  const requestedId = overrides?.providerId?.trim() || "";
  const requestedCustom = findCustomProvider(settings, requestedId);
  const isVoxaMcp =
    requestedId === "voxa3d" || requestedCustom?.model3dProtocol === "voxa-3d-mcp";
  if (isVoxaMcp) {
    const providerId = requestedId || "voxa3d";
    const modelId =
      overrides?.modelId?.trim() ||
      requestedCustom?.model3dModels?.[0] ||
      DEFAULT_VOXA_MODEL;
    const baseUrl =
      overrides?.baseUrl?.trim() ||
      settings.providers?.[providerId]?.baseUrl?.trim() ||
      requestedCustom?.baseUrl?.trim() ||
      DEFAULT_VOXA_MCP_URL;
    const apiKey = (await deps.getAiSecret(providerId))?.trim() || "";
    const keylessAllowed = isLoopbackBaseUrl(baseUrl);
    if (!apiKey && !keylessAllowed) {
      return {
        ok: false,
        latencyMs: 0,
        providerId,
        modelId,
        errorMessage: `尚未保存 "${providerId}" 的 API Key，请先填写并保存。`,
      };
    }
    const secrets = await deps.collectAllStoredSecrets(apiKey);
    const probe = await testVoxaMcpConnection({
      protocol: "voxa-3d-mcp",
      providerId,
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      diagnosticSecrets: secrets,
    });
    const preview = probe.ok
      ? `Voxa3D MCP 鉴权通过（${probe.toolCount ?? 0} 个工具${probe.balanceSummary ? ` · ${probe.balanceSummary}` : ""}；未试跑生成）`
      : undefined;
    return {
      ok: probe.ok,
      latencyMs: probe.latencyMs,
      providerId,
      modelId,
      ...(preview ? { replyPreview: redactSecrets(preview, secrets) } : {}),
      ...(probe.errorMessage ? { errorMessage: redactSecrets(probe.errorMessage, secrets) } : {}),
    };
  }

  const llmProviderId = requestedId || (!overrides?.presetId ? settings.byok.providerId : "");
  const builtinMediaOnly = llmProviderId
    ? BUILTIN_PROVIDER_DEFINITIONS.find(
        (def) => def.id === llmProviderId && !def.capabilities.includes("llm"),
      )
    : undefined;
  if (builtinMediaOnly) {
    const modelId =
      overrides?.modelId?.trim() ||
      builtinMediaOnly.model3dModels?.[0] ||
      builtinMediaOnly.speechModels[0] ||
      builtinMediaOnly.sfxModels?.[0] ||
      builtinMediaOnly.musicModels?.[0] ||
      builtinMediaOnly.id;
    return {
      ok: false,
      latencyMs: 0,
      providerId: builtinMediaOnly.id,
      modelId,
      errorMessage: `服务商「${builtinMediaOnly.displayName}」仅用于媒体素材生成，不支持对话接口连通性测试；保存 API Key 后可直接用于对应素材生成。`,
    };
  }

  const effective = resolveLlmEndpoint(settings, overrides);

  const apiKey = (await deps.getAiSecret(effective.providerId))?.trim() || "";
  const keylessAllowed = Boolean(effective.baseUrl && isLoopbackBaseUrl(effective.baseUrl));
  if (!apiKey && !keylessAllowed) {
    return {
      ok: false,
      latencyMs: 0,
      providerId: effective.providerId,
      modelId: effective.modelId,
      errorMessage: `尚未保存 "${effective.providerId}" 的 API Key，请先填写并保存。`,
    };
  }

  const secrets = await deps.collectAllStoredSecrets(apiKey);
  const res = await testByokConnection({
    ...(effective.isCustomProvider ? {} : { presetId: effective.presetId }),
    providerId: effective.providerId,
    modelId: effective.modelId,
    ...(apiKey ? { apiKey } : {}),
    ...(effective.baseUrl ? { baseUrl: effective.baseUrl } : {}),
    apiProtocol: effective.apiProtocol,
    allowBaseUrlOverride: effective.allowBaseUrlOverride,
  });
  return {
    ...res,
    ...(res.errorMessage ? { errorMessage: redactSecrets(res.errorMessage, secrets) } : {}),
    ...(res.replyPreview ? { replyPreview: redactSecrets(res.replyPreview, secrets) } : {}),
  };
}

export async function probeCodexWithCache(
  deps: {
    getSettings: () => Promise<AiSettings>;
    getCachedSettings: () => AiSettings | null;
    getProbeState: () => CliProbeState<CodexDiscoveryStatus>;
  },
  opts?: { binaryPath?: string; forceRefresh?: boolean },
): Promise<CodexDiscoveryStatus> {
  const loaded = await deps.getSettings();
  const savedPath = (deps.getCachedSettings() ?? loaded).codex.binaryPath;
  const binaryPath = opts?.binaryPath ?? savedPath;
  const probe = () => probeCodexStatus(binaryPath ? { binaryPath } : undefined);
  if (binaryPath !== savedPath) return probe();
  return probeCli(deps.getProbeState(), opts?.forceRefresh || Boolean(opts?.binaryPath), probe);
}

export async function probeClaudeCodeWithCache(
  deps: {
    getSettings: () => Promise<AiSettings>;
    getCachedSettings: () => AiSettings | null;
    getProbeState: () => CliProbeState<ClaudeCodeDiscoveryStatus>;
  },
  opts?: { binaryPath?: string; forceRefresh?: boolean },
): Promise<ClaudeCodeDiscoveryStatus> {
  const loaded = await deps.getSettings();
  const savedPath = (deps.getCachedSettings() ?? loaded).claudeCode?.binaryPath;
  const binaryPath = opts?.binaryPath ?? savedPath;
  const probe = () => probeClaudeCodeStatus(binaryPath ? { binaryPath } : undefined);
  if (binaryPath !== savedPath) return probe();
  return probeCli(deps.getProbeState(), opts?.forceRefresh || Boolean(opts?.binaryPath), probe);
}

export interface ProbeAcpAgentOptions {
  agentId?: string;
  binaryPath?: string;
  forceRefresh?: boolean;
  includeQuotas?: boolean;
}

export function probeAcpAgentForRuntime(
  runtime: {
    probeAcpAgent(opts?: {
      agentId?: string;
      binaryPath?: string;
      forceRefresh?: boolean;
    }): Promise<AcpDiscoveryStatus>;
  },
  opts: ProbeAcpAgentOptions,
): Promise<AcpDiscoveryStatus> {
  return (runtime.probeAcpAgent as (opts?: ProbeAcpAgentOptions) => Promise<AcpDiscoveryStatus>)(opts);
}

export async function probeAcpAgentWithCache(
  deps: {
    getSettings: () => Promise<AiSettings>;
    getCachedSettings: () => AiSettings | null;
    acpProbes: Map<string, CliProbeState<AcpDiscoveryStatus>>;
  },
  opts?: ProbeAcpAgentOptions,
): Promise<AcpDiscoveryStatus> {
  const loaded = await deps.getSettings();
  const settings = deps.getCachedSettings() ?? loaded;
  const agentId = opts?.agentId?.trim() || settings.acp?.activeAgentId || "antigravity";
  const profile = getAcpAgentProfile(agentId);
  if (!profile) {
    throw new Error(`不支持的 ACP 代理：${agentId}`);
  }
  const savedPath = settings.acp?.agents?.[profile.id]?.binaryPath;
  const binaryPath = opts?.binaryPath ?? savedPath;
  const includeQuotas = opts?.includeQuotas;
  const probe = () =>
    probeAcpAgentStatus(profile, {
      ...(binaryPath ? { binaryPath } : {}),
      ...(includeQuotas !== undefined ? { includeQuotas } : {}),
    });
  if (binaryPath !== savedPath) return probe();

  const forceRefresh = Boolean(opts?.forceRefresh || opts?.binaryPath);
  const fullState = deps.acpProbes.get(profile.id);
  if (includeQuotas === false) {
    if (!forceRefresh && fullState?.cached) {
      return fullState.cached;
    }
    if (!forceRefresh && fullState?.pending) {
      return fullState.pending;
    }
    const liteKey = `${profile.id}:no-quotas`;
    let liteState = deps.acpProbes.get(liteKey);
    if (!liteState) {
      liteState = {};
      deps.acpProbes.set(liteKey, liteState);
    }
    return probeCli(liteState, forceRefresh, probe);
  }

  let state = fullState;
  if (!state) {
    state = {};
    deps.acpProbes.set(profile.id, state);
  }
  return probeCli(state, forceRefresh, probe);
}
