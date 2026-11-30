import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import {
  BYOK_PRESETS,
  ClaudeCodeCodingSession,
  CodexCodingSession,
  CodexServerPool,
  codexProjectPoolKey,
  PiCodingSession,
  StreamingSecretRedactor,
  discoverByokModels,
  generateImageViaProtocol,
  generateImageWithCodex,
  generateSpeechViaProtocol,
  isLoopbackBaseUrl,
  probeClaudeCodeStatus,
  probeCodexStatus,
  redactSecrets,
  redactSessionSnapshot,
  resolveByokEndpointConfig,
  resolveMediaCapabilitiesStatus,
  testByokConnection,
  validateCustomProviders,
  type ByokConnectionTestResult,
  type ByokModelDiscoveryResult,
  type ByokPresetDefinition,
  type CandidatePlaytestToolOutput,
  type GodotControlledToolsCallbacks,
  type UnifiedHostToolCallbacks,
} from "@pressmake/agent";
import {
  AiSettingsSchema,
  CodexProjectPermissionsSchema,
  DEFAULT_CLAUDE_CODE_SETTINGS,
  DEFAULT_MEDIA_GENERATION_SETTINGS,
  type AiSettings,
  type BuiltinProviderOverride,
  type ByokApiProtocol,
  type ByokPresetId,
  type ByokProviderProfile,
  type ClaudeCodeDiscoveryStatus,
  type CodingRunRequest,
  type CodingRunResult,
  type CodexDiscoveryStatus,
  type CustomProviderConfig,
  type MediaCapabilitiesStatus,
  type ProjectMeta,
  type ProviderCatalogEntry,
  type RuntimeEvent,
  type SessionSnapshot,
  type TtsSpeakerSpec,
} from "@pressmake/protocol";
import type { SecretStore } from "@pressmake/studio-host/main";

const BUILTIN_BYOK_PRESETS = new Set<string>([
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
]);

export interface MainAgentTurnRequest {
  project: ProjectMeta;
  workspaceDir?: string;
  initialSnapshot?: SessionSnapshot;
  request: Omit<CodingRunRequest, "signal">;
  turnToken?: string;
}

export interface MainImageGenRequest {
  prompt: string;
  providerId?: string;
  modelId?: string;
  aspectRatio?: "1:1" | "16:9" | "9:16" | "4:3" | "3:4";
  transparentBackground?: boolean;
  referenceImages?: Array<{
    dataBase64: string;
    mediaType?: "image/png" | "image/jpeg" | "image/webp";
  }>;
  idempotencyKey?: string;
}

export interface MainImageGenResult {
  bytesBase64: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  provider: string;
  model: string;
  costUsd: number;
}

export interface MainTtsGenRequest {
  text: string;
  providerId?: string;
  voice?: string;
  stylePrompt?: string;
  model?: string;
  speakers?: TtsSpeakerSpec[];
  idempotencyKey?: string;
}

export interface MainTtsGenResult {
  bytesBase64: string;
  mediaType: "audio/wav" | "audio/mpeg";
  sampleRate: number;
  durationSec: number;
  provider: string;
  model: string;
  voice: string;
  costUsd: number;
}

interface ResolvedDesktopLlmEndpoint {
  presetId: ByokPresetId;
  providerId: string;
  modelId: string;
  baseUrl?: string;
  apiProtocol: ByokApiProtocol;
  allowBaseUrlOverride: boolean;
  isCustomProvider: boolean;
  suggestedModels?: readonly string[];
}

export function redactStructuredStrings<T>(value: T, secrets: readonly string[]): T {
  return JSON.parse(JSON.stringify(value), (_key, field: unknown) =>
    typeof field === "string" ? redactSecrets(field, secrets) : field,
  ) as T;
}

function redactRuntimeEvent(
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

function normalizeProviderOverrides(
  raw?: Record<string, BuiltinProviderOverride>,
): Record<string, BuiltinProviderOverride> | undefined {
  if (!raw) return undefined;
  const out: Record<string, BuiltinProviderOverride> = {};
  for (const [key, entry] of Object.entries(raw)) {
    const cleanKey = key.trim();
    if (!cleanKey || !entry) continue;
    const baseUrl = entry.baseUrl?.trim() || undefined;
    if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
      throw new Error(`服务商 "${cleanKey}" 的 Base URL 无效：必须以 http:// 或 https:// 开头。`);
    }
    const imageModels = entry.imageModels?.map((m) => m.trim()).filter(Boolean);
    const speechModels = entry.speechModels?.map((m) => m.trim()).filter(Boolean);
    const defaultSpeechVoice = entry.defaultSpeechVoice?.trim() || undefined;
    out[cleanKey] = {
      ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(imageModels && imageModels.length > 0 ? { imageModels } : {}),
      ...(speechModels && speechModels.length > 0 ? { speechModels } : {}),
      ...(defaultSpeechVoice ? { defaultSpeechVoice } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Main-process-only AI runtime supervisor:
 * - Persists non-secret AI settings in `userData/ai-settings.json`
 * - Reads provider API keys exclusively from OS `safeStorage` (`SecretStore`) in Main memory;
 *   raw keys NEVER cross into UtilityProcess (`studio-worker`), Renderer, workspace, logs, SQLite, or Codex env!
 * - Routes LLM, image, and speech capabilities through the unified vendor-agnostic Provider Registry
 * - Pins engine & settings per `turnToken` across all self-repair rounds of a single turn
 * - Redacts every outgoing event, result, snapshot, and thrown error before crossing IPC / MessagePort
 */
export type DesktopGodotToolsProvider = (
  workspaceDir: string,
  signal?: AbortSignal,
) => GodotControlledToolsCallbacks & {
  exportWeb?: (opts?: { timeoutMs?: number }) => Promise<unknown>;
};

export type DesktopCandidatePlaytestProvider = (params: {
  candidateWorkspaceDir: string;
  turnToken?: string;
  seed?: number;
  sceneId?: string;
  viewports?: Array<"desktop" | "mobile">;
  signal?: AbortSignal;
}) => Promise<CandidatePlaytestToolOutput>;

export class DesktopAiRuntime {
  private readonly settingsPath: string;
  private cachedSettings: AiSettings | null = null;
  private cachedCodexStatus: CodexDiscoveryStatus | null = null;
  private cachedClaudeCodeStatus: ClaudeCodeDiscoveryStatus | null = null;
  private readonly byokModelsCache = new Map<
    string,
    { expiresAt: number; result: ByokModelDiscoveryResult }
  >();
  private settingsWrites: Promise<void> = Promise.resolve();
  private readonly pinnedTurnSettings = new Map<string, { projectKey: string; settings: AiSettings }>();
  private readonly codexAttempts = new Map<string, { session: CodexCodingSession; turnToken?: string }>();
  private readonly codexPool = new CodexServerPool();

  private readonly libraryRoots: readonly string[];
  private readonly godotToolsProvider?: DesktopGodotToolsProvider | undefined;
  private candidatePlaytestProvider?: DesktopCandidatePlaytestProvider | undefined;
  private readonly fetchImpl?: typeof fetch | undefined;

  constructor(
    private readonly secretStore: SecretStore,
    opts?: {
      settingsFilePath?: string;
      libraryRoots?: readonly string[];
      godotToolsProvider?: DesktopGodotToolsProvider;
      candidatePlaytestProvider?: DesktopCandidatePlaytestProvider;
      fetchImpl?: typeof fetch;
    },
  ) {
    this.settingsPath =
      opts?.settingsFilePath ?? path.join(app.getPath("userData"), "ai-settings.json");
    this.libraryRoots = opts?.libraryRoots ?? [];
    this.godotToolsProvider = opts?.godotToolsProvider;
    this.candidatePlaytestProvider = opts?.candidatePlaytestProvider;
    this.fetchImpl = opts?.fetchImpl;
  }

  setCandidatePlaytestProvider(provider: DesktopCandidatePlaytestProvider): void {
    this.candidatePlaytestProvider = provider;
  }

  async invalidateCodexProject(projectId: string, workspaceDir: string): Promise<void> {
    const canonical = await realpath(workspaceDir).catch(() => path.resolve(workspaceDir));
    await this.codexPool.invalidateProject(codexProjectPoolKey(projectId, canonical));
  }

  async disposeAll(): Promise<void> {
    await this.codexPool.disposeAll();
    this.pinnedTurnSettings.clear();
    this.codexAttempts.clear();
  }

  getByokPresets(): readonly ByokPresetDefinition[] {
    return BYOK_PRESETS;
  }

  invalidateByokModelCache(providerId?: string): void {
    if (!providerId) {
      this.byokModelsCache.clear();
      return;
    }
    for (const key of this.byokModelsCache.keys()) {
      if (key.startsWith(`${providerId}:`)) {
        this.byokModelsCache.delete(key);
      }
    }
  }

  private findCustomProvider(
    settings: AiSettings,
    providerId?: string,
  ): CustomProviderConfig | undefined {
    const trimmed = providerId?.trim();
    if (!trimmed) return undefined;
    return settings.customProviders?.find((p) => p.id === trimmed);
  }

  private resolveLlmEndpoint(
    settings: AiSettings,
    overrides?: {
      presetId?: ByokPresetId;
      providerId?: string;
      modelId?: string;
      baseUrl?: string;
      apiProtocol?: ByokApiProtocol;
    },
  ): ResolvedDesktopLlmEndpoint {
    const requestedProviderId = overrides?.providerId?.trim() || undefined;
    const savedCustom =
      this.findCustomProvider(settings, requestedProviderId) ??
      (!overrides?.presetId && !requestedProviderId
        ? this.findCustomProvider(settings, settings.byok.providerId)
        : undefined);

    if (savedCustom) {
      const sameAsSaved = settings.byok.providerId === savedCustom.id;
      const savedProfile = settings.byok.providerProfiles?.[savedCustom.id];
      const modelId =
        overrides?.modelId?.trim() ||
        (sameAsSaved ? settings.byok.modelId : undefined) ||
        savedProfile?.modelId ||
        savedCustom.llmModels[0] ||
        "default";
      const baseUrl =
        overrides?.baseUrl !== undefined
          ? overrides.baseUrl.trim() || undefined
          : savedCustom.baseUrl.trim();
      const apiProtocol = overrides?.apiProtocol ?? savedCustom.llmProtocol;
      return {
        presetId: "custom-openai",
        providerId: savedCustom.id,
        modelId,
        ...(baseUrl ? { baseUrl } : {}),
        apiProtocol,
        allowBaseUrlOverride: true,
        isCustomProvider: true,
        suggestedModels: savedCustom.llmModels,
      };
    }

    // Unsaved custom provider being tested/discovered directly from the "+ Add Provider" dialog
    if (
      requestedProviderId &&
      !BUILTIN_BYOK_PRESETS.has(requestedProviderId) &&
      requestedProviderId !== "custom-openai"
    ) {
      const baseUrl = overrides?.baseUrl?.trim() || undefined;
      return {
        presetId: "custom-openai",
        providerId: requestedProviderId,
        modelId: overrides?.modelId?.trim() || "default",
        ...(baseUrl ? { baseUrl } : {}),
        apiProtocol: overrides?.apiProtocol ?? "openai-completions",
        allowBaseUrlOverride: true,
        isCustomProvider: true,
      };
    }

    const requestedPresetId: ByokPresetId =
      overrides?.presetId ??
      (requestedProviderId && BUILTIN_BYOK_PRESETS.has(requestedProviderId)
        ? (requestedProviderId as ByokPresetId)
        : requestedProviderId === "custom-openai"
          ? "custom-openai"
          : settings.byok.presetId);
    const samePresetAsSaved =
      requestedPresetId === settings.byok.presetId &&
      (requestedPresetId !== "custom-openai" ||
        !requestedProviderId ||
        requestedProviderId === settings.byok.providerId);
    const savedProfile = settings.byok.providerProfiles?.[requestedPresetId];
    const effectiveModelId =
      overrides?.modelId ?? (samePresetAsSaved ? settings.byok.modelId : savedProfile?.modelId);

    const builtinProviderOverrideBaseUrl =
      requestedPresetId !== "custom-openai"
        ? settings.providers?.[requestedPresetId]?.baseUrl?.trim() || undefined
        : undefined;

    let effectiveBaseUrl: string | undefined;
    let allowBaseUrlOverride: boolean;
    if (requestedPresetId === "custom-openai") {
      effectiveBaseUrl =
        overrides?.baseUrl !== undefined
          ? overrides.baseUrl
          : samePresetAsSaved
            ? settings.byok.baseUrl
            : savedProfile?.baseUrl;
      allowBaseUrlOverride = true;
    } else {
      // Built-in providers ONLY accept their own provider-scoped override (or explicit test override),
      // NEVER inheriting a stale `byok.baseUrl` from `custom-openai`!
      effectiveBaseUrl =
        overrides?.baseUrl !== undefined
          ? overrides.baseUrl.trim() || undefined
          : builtinProviderOverrideBaseUrl;
      allowBaseUrlOverride = Boolean(effectiveBaseUrl);
    }

    const effectiveProtocol =
      overrides?.apiProtocol !== undefined
        ? overrides.apiProtocol
        : samePresetAsSaved
          ? settings.byok.apiProtocol
          : savedProfile?.apiProtocol;

    const resolved = resolveByokEndpointConfig({
      presetId: requestedPresetId,
      ...(requestedProviderId ? { providerId: requestedProviderId } : {}),
      ...(effectiveModelId !== undefined ? { modelId: effectiveModelId } : {}),
      ...(effectiveBaseUrl !== undefined ? { baseUrl: effectiveBaseUrl } : {}),
      ...(effectiveProtocol !== undefined ? { apiProtocol: effectiveProtocol } : {}),
      allowBaseUrlOverride,
    });
    return {
      presetId: resolved.presetId,
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
      apiProtocol: resolved.apiProtocol,
      allowBaseUrlOverride,
      isCustomProvider: false,
    };
  }

  async listByokModels(overrides?: {
    presetId?: ByokPresetId;
    providerId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
    forceRefresh?: boolean;
  }): Promise<ByokModelDiscoveryResult> {
    const settings = await this.getSettings();
    const effective = this.resolveLlmEndpoint(settings, overrides);

    const apiKey = (await this.secretStore.getSecret(effective.providerId)) ?? "";
    const cacheKey = `${effective.providerId}:${effective.presetId}:${effective.baseUrl ?? ""}:${effective.apiProtocol}:${apiKey ? "key" : "nokey"}`;
    const cached = this.byokModelsCache.get(cacheKey);
    if (!overrides?.forceRefresh && cached && Date.now() < cached.expiresAt) {
      return cached.result;
    }

    const secrets = await this.collectAllStoredSecrets(apiKey);
    const raw = await discoverByokModels({
      presetId: effective.presetId,
      providerId: effective.providerId,
      ...(effective.baseUrl ? { baseUrl: effective.baseUrl } : {}),
      apiProtocol: effective.apiProtocol,
      allowBaseUrlOverride: effective.allowBaseUrlOverride,
      ...(effective.suggestedModels?.length ? { suggestedModels: effective.suggestedModels } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
    const result: ByokModelDiscoveryResult = {
      ...raw,
      ...(raw.warning ? { warning: redactSecrets(raw.warning, secrets) } : {}),
      ...(raw.errorMessage ? { errorMessage: redactSecrets(raw.errorMessage, secrets) } : {}),
    };
    if (!result.errorMessage) {
      this.byokModelsCache.set(cacheKey, {
        expiresAt: Date.now() + 5 * 60_000,
        result,
      });
    }
    return result;
  }

  private normalizeSettings(
    parsed: AiSettings,
    existingProfiles?: Record<string, ByokProviderProfile>,
  ): AiSettings {
    const customProviders = parsed.customProviders ?? [];
    const customProviderIds = new Set(customProviders.map((p) => p.id));
    const matchedCustom = customProviders.find((p) => p.id === parsed.byok.providerId);

    const resolved = matchedCustom
      ? {
          presetId: "custom-openai" as ByokPresetId,
          providerId: matchedCustom.id,
          modelId: parsed.byok.modelId?.trim() || matchedCustom.llmModels[0] || "default",
          baseUrl: parsed.byok.baseUrl?.trim() || matchedCustom.baseUrl.trim(),
          apiProtocol: parsed.byok.apiProtocol ?? matchedCustom.llmProtocol,
        }
      : resolveByokEndpointConfig({
          presetId: parsed.byok.presetId,
          providerId: parsed.byok.providerId,
          modelId: parsed.byok.modelId,
          ...(parsed.byok.baseUrl ? { baseUrl: parsed.byok.baseUrl } : {}),
          ...(parsed.byok.apiProtocol ? { apiProtocol: parsed.byok.apiProtocol } : {}),
        });

    const mergedProfiles: Record<string, ByokProviderProfile> = {};
    const mergeProfileEntry = (key: string, profile: ByokProviderProfile | undefined) => {
      if (!profile) return;
      const isCustom = key === "custom-openai" || customProviderIds.has(key);
      const cleanBaseUrl = isCustom && profile.baseUrl?.trim() ? profile.baseUrl.trim() : undefined;
      mergedProfiles[key] = {
        ...(profile.modelId?.trim() ? { modelId: profile.modelId.trim() } : {}),
        ...(cleanBaseUrl ? { baseUrl: cleanBaseUrl } : {}),
        ...(profile.apiProtocol ? { apiProtocol: profile.apiProtocol } : {}),
        ...(profile.thinkingLevel ? { thinkingLevel: profile.thinkingLevel } : {}),
      };
    };

    if (existingProfiles) {
      for (const [k, v] of Object.entries(existingProfiles)) {
        mergeProfileEntry(k, v);
      }
    }
    if (parsed.byok.providerProfiles) {
      for (const [k, v] of Object.entries(parsed.byok.providerProfiles)) {
        mergeProfileEntry(k, v);
      }
    }

    const activeProfileKey = matchedCustom ? matchedCustom.id : resolved.presetId;
    mergedProfiles[activeProfileKey] = {
      modelId: resolved.modelId,
      ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
      apiProtocol: resolved.apiProtocol,
      ...(parsed.byok.thinkingLevel ? { thinkingLevel: parsed.byok.thinkingLevel } : {}),
    };

    const normalizedProviders = normalizeProviderOverrides(parsed.providers);

    const { customInstructions: rawCustomInstructions, ...parsedRest } = parsed;
    const trimmedCustomInstructions = rawCustomInstructions?.trim();

    return {
      ...parsedRest,
      ...(trimmedCustomInstructions ? { customInstructions: trimmedCustomInstructions } : {}),
      byok: {
        presetId: resolved.presetId,
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
        apiProtocol: resolved.apiProtocol,
        ...(parsed.byok.thinkingLevel ? { thinkingLevel: parsed.byok.thinkingLevel } : {}),
        providerProfiles: mergedProfiles,
      },
      claudeCode: {
        ...DEFAULT_CLAUDE_CODE_SETTINGS,
        ...(parsed.claudeCode ?? {}),
      },
      ...(normalizedProviders ? { providers: normalizedProviders } : {}),
      ...(parsed.customProviders !== undefined ? { customProviders: parsed.customProviders } : {}),
      ...(parsed.mediaDefaults !== undefined ? { mediaDefaults: parsed.mediaDefaults } : {}),
      media: {
        ...DEFAULT_MEDIA_GENERATION_SETTINGS,
        ...(parsed.media ?? {}),
      },
    };
  }

  private findCachedByokModelMetadata(
    presetId: ByokPresetId,
    providerId: string,
    modelId: string,
  ): { contextWindow?: number; maxTokens?: number; reasoning?: boolean; supportsImages?: boolean } | undefined {
    for (const entry of this.byokModelsCache.values()) {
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

  async getSettings(): Promise<AiSettings> {
    if (this.cachedSettings) return this.cachedSettings;
    try {
      const raw = await readFile(this.settingsPath, "utf8");
      this.cachedSettings = this.normalizeSettings(AiSettingsSchema.parse(JSON.parse(raw)));
    } catch {
      this.cachedSettings = this.normalizeSettings(AiSettingsSchema.parse({}));
    }
    return this.cachedSettings;
  }

  async saveSettings(raw: unknown, activeProjectId?: string): Promise<AiSettings> {
    const rawObj =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    const hasByok = Object.hasOwn(rawObj, "byok") && rawObj.byok && typeof rawObj.byok === "object";
    const hasCodex = Object.hasOwn(rawObj, "codex") && rawObj.codex && typeof rawObj.codex === "object";
    const hasClaudeCode =
      Object.hasOwn(rawObj, "claudeCode") && rawObj.claudeCode && typeof rawObj.claudeCode === "object";
    const hasMedia =
      Object.hasOwn(rawObj, "media") && rawObj.media && typeof rawObj.media === "object";
    const hasProviders = Object.hasOwn(rawObj, "providers");
    const hasActiveEngine = Object.hasOwn(rawObj, "activeEngine");
    const hasCustomProviders = Object.hasOwn(rawObj, "customProviders");
    const hasMediaDefaults = Object.hasOwn(rawObj, "mediaDefaults");
    const hasCustomInstructions = Object.hasOwn(rawObj, "customInstructions");

    const parsedInput = AiSettingsSchema.parse(raw ?? {});
    if (hasCustomProviders) {
      validateCustomProviders(parsedInput.customProviders);
    }
    if (hasProviders) {
      normalizeProviderOverrides(parsedInput.providers);
    }

    const write = this.settingsWrites.then(async () => {
      const saved = await this.getSettings();
      const existingProfiles = saved.byok.providerProfiles ?? {};
      const nextCustomProviders = hasCustomProviders
        ? (parsedInput.customProviders ?? [])
        : saved.customProviders;
      if (nextCustomProviders) {
        validateCustomProviders(nextCustomProviders);
      }

      // Merge BYOK carefully so switching presets or updating another tab NEVER overwrites saved providerProfiles!
      let effectiveByok = parsedInput.byok;
      if (!hasByok) {
        effectiveByok = saved.byok;
      } else {
        const rawByok = rawObj.byok as Record<string, unknown>;
        const rawProviderId =
          typeof rawByok.providerId === "string" && rawByok.providerId.trim().length > 0
            ? rawByok.providerId.trim()
            : undefined;
        const matchedCustom = rawProviderId
          ? nextCustomProviders?.find((p) => p.id === rawProviderId)
          : undefined;

        const targetPreset: ByokPresetId = matchedCustom ? "custom-openai" : parsedInput.byok.presetId;
        const targetProfileKey = matchedCustom ? matchedCustom.id : targetPreset;
        const switchingPreset =
          targetPreset !== saved.byok.presetId ||
          (matchedCustom !== undefined && matchedCustom.id !== saved.byok.providerId);
        const incomingProfiles = parsedInput.byok.providerProfiles ?? {};
        const targetSavedProfile =
          incomingProfiles[targetProfileKey] ?? existingProfiles[targetProfileKey];
        const explicitModel =
          typeof rawByok.modelId === "string" && rawByok.modelId.trim().length > 0;
        const explicitBaseUrl = Object.hasOwn(rawByok, "baseUrl");
        const explicitProtocol = Object.hasOwn(rawByok, "apiProtocol");
        const explicitThinking = Object.hasOwn(rawByok, "thinkingLevel");
        const inheritOptionalFromProfile = switchingPreset || !explicitModel;

        if (matchedCustom) {
          effectiveByok = {
            ...parsedInput.byok,
            presetId: "custom-openai",
            providerId: matchedCustom.id,
            modelId:
              explicitModel
                ? parsedInput.byok.modelId
                : (targetSavedProfile?.modelId ?? matchedCustom.llmModels[0] ?? parsedInput.byok.modelId),
            baseUrl: explicitBaseUrl
              ? parsedInput.byok.baseUrl
              : (targetSavedProfile?.baseUrl ?? matchedCustom.baseUrl),
            apiProtocol: explicitProtocol
              ? parsedInput.byok.apiProtocol
              : (targetSavedProfile?.apiProtocol ?? matchedCustom.llmProtocol),
            ...(!explicitThinking && inheritOptionalFromProfile && targetSavedProfile?.thinkingLevel
              ? { thinkingLevel: targetSavedProfile.thinkingLevel }
              : {}),
          };
        } else {
          effectiveByok = {
            ...parsedInput.byok,
            ...(!explicitModel && targetSavedProfile?.modelId
              ? { modelId: targetSavedProfile.modelId }
              : {}),
            ...(!explicitBaseUrl &&
            inheritOptionalFromProfile &&
            targetPreset === "custom-openai" &&
            targetSavedProfile?.baseUrl
              ? { baseUrl: targetSavedProfile.baseUrl }
              : {}),
            ...(!explicitProtocol && inheritOptionalFromProfile && targetSavedProfile?.apiProtocol
              ? { apiProtocol: targetSavedProfile.apiProtocol }
              : {}),
            ...(!explicitThinking && inheritOptionalFromProfile && targetSavedProfile?.thinkingLevel
              ? { thinkingLevel: targetSavedProfile.thinkingLevel }
              : {}),
          };
        }
      }

      const projectPermissions = { ...saved.codex.projectPermissions };
      if (hasCodex && activeProjectId && Object.hasOwn(parsedInput.codex.projectPermissions, activeProjectId)) {
        Object.defineProperty(projectPermissions, activeProjectId, {
          value: parsedInput.codex.projectPermissions[activeProjectId],
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }

      const nextProviders = hasProviders ? parsedInput.providers : saved.providers;
      const nextMediaDefaults = hasMediaDefaults ? parsedInput.mediaDefaults : saved.mediaDefaults;
      const nextCustomInstructions = hasCustomInstructions
        ? parsedInput.customInstructions?.trim()
        : saved.customInstructions;
      const { customInstructions: _ignoredCustomInstructions, ...parsedInputRest } = parsedInput;

      const mergedRaw: AiSettings = {
        ...parsedInputRest,
        activeEngine: hasActiveEngine ? parsedInput.activeEngine : saved.activeEngine,
        ...(nextCustomInstructions ? { customInstructions: nextCustomInstructions } : {}),
        byok: effectiveByok,
        codex: hasCodex ? { ...parsedInput.codex, projectPermissions } : { ...saved.codex, projectPermissions },
        claudeCode: hasClaudeCode
          ? { ...DEFAULT_CLAUDE_CODE_SETTINGS, ...(parsedInput.claudeCode ?? {}) }
          : (saved.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS }),
        ...(nextProviders !== undefined ? { providers: nextProviders } : {}),
        ...(nextCustomProviders !== undefined ? { customProviders: nextCustomProviders } : {}),
        ...(nextMediaDefaults !== undefined ? { mediaDefaults: nextMediaDefaults } : {}),
        media: hasMedia
          ? { ...DEFAULT_MEDIA_GENERATION_SETTINGS, ...(parsedInput.media ?? {}) }
          : (saved.media ?? { ...DEFAULT_MEDIA_GENERATION_SETTINGS }),
      };

      const next = this.normalizeSettings(mergedRaw, existingProfiles);
      await mkdir(path.dirname(this.settingsPath), { recursive: true });
      const tmpPath = `${this.settingsPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
        await rename(tmpPath, this.settingsPath);
      } finally {
        await rm(tmpPath, { force: true }).catch(() => {});
      }
      this.cachedSettings = next;
      this.cachedCodexStatus = null;
      this.cachedClaudeCodeStatus = null;
      if (hasProviders || hasCustomProviders) {
        this.byokModelsCache.clear();
      }
      await this.codexPool.retireAll();
      return next;
    });
    this.settingsWrites = write.then(() => undefined, () => undefined);
    return write;
  }

  private async collectAllStoredSecrets(extra?: string | null): Promise<string[]> {
    const out: string[] = [];
    if (extra) out.push(extra);
    try {
      const providers = await this.secretStore.listConfiguredProviders();
      for (const p of providers) {
        const s = await this.secretStore.getSecret(p).catch(() => null);
        if (s) out.push(s);
      }
    } catch {
      // ignore listing errors
    }
    return out;
  }

  async probeCodex(opts?: { binaryPath?: string; forceRefresh?: boolean }): Promise<CodexDiscoveryStatus> {
    if (!opts?.forceRefresh && !opts?.binaryPath && this.cachedCodexStatus) {
      return this.cachedCodexStatus;
    }
    const settings = await this.getSettings();
    const binaryPath = opts?.binaryPath ?? settings.codex.binaryPath;
    const status = await probeCodexStatus(binaryPath ? { binaryPath } : undefined);
    this.cachedCodexStatus = status;
    return status;
  }

  async testByok(overrides?: {
    presetId?: ByokPresetId;
    providerId?: string;
    modelId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
  }): Promise<ByokConnectionTestResult> {
    const settings = await this.getSettings();
    const effective = this.resolveLlmEndpoint(settings, overrides);

    const apiKey = (await this.secretStore.getSecret(effective.providerId))?.trim() || "";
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

    const secrets = await this.collectAllStoredSecrets(apiKey);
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

  releaseTurnPin(turnToken?: string): void {
    if (!turnToken) return;
    this.pinnedTurnSettings.delete(turnToken);
    for (const [key, attempt] of this.codexAttempts) {
      if (attempt.turnToken === turnToken) this.codexAttempts.delete(key);
    }
  }

  async runAgentTurn(
    params: MainAgentTurnRequest,
    onEvent: (event: RuntimeEvent) => void,
    signal: AbortSignal,
  ): Promise<CodingRunResult> {
    const projectKey = codexProjectPoolKey(params.project.projectId, params.workspaceDir ?? params.request.workspaceDir);
    const token = params.turnToken;
    const pinned = token ? this.pinnedTurnSettings.get(token) : undefined;
    const settings = pinned?.projectKey === projectKey ? pinned.settings : await this.getSettings();
    if (token && pinned?.projectKey !== projectKey) {
      this.pinnedTurnSettings.set(token, { projectKey, settings });
    }

    const allSecrets = await this.collectAllStoredSecrets();
    let byokEffective: ResolvedDesktopLlmEndpoint | null = null;
    let byokApiKey = "";
    if (settings.activeEngine === "pi-byok") {
      byokEffective = this.resolveLlmEndpoint(settings);
      const customProvider = this.findCustomProvider(settings, byokEffective.providerId);
      const isDisabledCustom = Boolean(customProvider && customProvider.enabled === false);
      const isDisabledBuiltin = settings.providers?.[byokEffective.providerId]?.enabled === false;
      if (isDisabledCustom || isDisabledBuiltin) {
        throw new Error("服务商已停用，请在「设置 → 服务商」中启用后再使用。");
      }
      byokApiKey = (await this.secretStore.getSecret(byokEffective.providerId))?.trim() || "";
      const keylessAllowed = Boolean(byokEffective.baseUrl && isLoopbackBaseUrl(byokEffective.baseUrl));
      if (!byokApiKey && !keylessAllowed) {
        throw new Error(
          `尚未配置 "${byokEffective.providerId}" 的 API Key：请打开「设置 → 服务商」填入 Key，或切换到本机 Codex / Claude Code / 本地免 Key 服务商。`,
        );
      }
      if (byokApiKey && !allSecrets.includes(byokApiKey)) allSecrets.push(byokApiKey);
    }

    const streamRedactor = new StreamingSecretRedactor(allSecrets);
    let lastDeltaAttemptId = params.request.attemptId;
    const flushStreamRedactor = () => {
      const tail = streamRedactor.flush();
      if (tail) {
        onEvent({
          type: "assistant_delta",
          attemptId: lastDeltaAttemptId,
          timestamp: new Date().toISOString(),
          text: tail,
        });
      }
    };
    const safeOnEvent = (ev: RuntimeEvent) => {
      if (ev.type === "assistant_delta") {
        lastDeltaAttemptId = ev.attemptId;
        const safeText = streamRedactor.push(ev.text);
        if (safeText) {
          onEvent({ ...ev, text: safeText });
        }
        return;
      }
      // Tool events can occur between two fragments of the same assistant credential.
      onEvent(redactRuntimeEvent(ev, allSecrets));
    };

    try {
      const configuredProviders = await this.secretStore.listConfiguredProviders();
      const mediaCaps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });

      const hostToolCallbacks: UnifiedHostToolCallbacks = {
        libraryRoots: this.libraryRoots,
        ...(params.project.engineId === "godot-4" && this.godotToolsProvider
          ? { godot: this.godotToolsProvider(params.request.workspaceDir, signal) }
          : {}),
        ...(this.candidatePlaytestProvider
          ? {
              playtestCandidate: (opts) =>
                this.candidatePlaytestProvider!({
                  candidateWorkspaceDir: opts?.candidateWorkspaceDir ?? params.request.workspaceDir,
                  ...(token ? { turnToken: token } : {}),
                  ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
                  ...(opts?.sceneId ? { sceneId: opts.sceneId } : {}),
                  ...(opts?.viewports ? { viewports: opts.viewports } : {}),
                  signal: opts?.signal ?? signal,
                }),
            }
          : {}),
        ...(mediaCaps.imageAvailable
          ? {
              generateImage: (args) =>
                this.generateImageWithSettings(
                  settings,
                  {
                    prompt: args.prompt,
                    ...(args.providerId ? { providerId: args.providerId } : {}),
                    ...(args.modelId ? { modelId: args.modelId } : {}),
                    ...(args.aspectRatio ? { aspectRatio: args.aspectRatio } : {}),
                    ...(args.transparentBackground !== undefined
                      ? { transparentBackground: args.transparentBackground }
                      : {}),
                    ...(args.referenceImages ? { referenceImages: args.referenceImages } : {}),
                  },
                  args.signal ?? signal,
                ),
            }
          : {}),
        ...(mediaCaps.speechAvailable
          ? {
              generateTts: (args) =>
                this.generateTtsWithSettings(
                  settings,
                  {
                    text: args.text,
                    ...(args.providerId ? { providerId: args.providerId } : {}),
                    ...(args.voice ? { voice: args.voice } : {}),
                    ...(args.stylePrompt ? { stylePrompt: args.stylePrompt } : {}),
                    ...(args.model ? { model: args.model } : {}),
                    ...(args.speakers ? { speakers: args.speakers } : {}),
                  },
                  args.signal ?? signal,
                ),
            }
          : {}),
      };

      const globalInstructions = settings.customInstructions?.trim();
      const effectiveSystemPrompt = globalInstructions
        ? `${params.request.systemPrompt}\n\n[Global Creator Custom Instructions]\n${globalInstructions}`
        : params.request.systemPrompt;
      const effectiveRequest = {
        ...params.request,
        systemPrompt: effectiveSystemPrompt,
        signal,
      };

      let result: CodingRunResult;
      if (settings.activeEngine === "codex-cli") {
        if (!settings.codex.enabled) {
          throw new Error("本机 Codex CLI 尚未启用，请在「设置 → Agent / 服务商」中先开启连接。");
        }
        const sandboxBaseDir = path.join(app.getPath("userData"), "codex-work");
        const allPermissions = settings.codex.projectPermissions;
        const permissions = CodexProjectPermissionsSchema.parse(
          params.request.mode !== "plan" && Object.hasOwn(allPermissions, params.project.projectId)
            ? allPermissions[params.project.projectId]
            : {},
        );
        const attemptKey = JSON.stringify([projectKey, params.request.attemptId]);
        const previousAttempt = this.codexAttempts.get(attemptKey);
        const session = params.request.repairFeedback && previousAttempt?.turnToken === token
          ? previousAttempt?.session
          : undefined;
        const activeSession = session ?? new CodexCodingSession({
          ...(settings.codex.binaryPath ? { binaryPath: settings.codex.binaryPath } : {}),
          ...(settings.codex.modelId ? { modelId: settings.codex.modelId } : {}),
          ...(settings.codex.reasoningEffort ? { reasoningEffort: settings.codex.reasoningEffort } : {}),
          ...(settings.codex.serviceTier ? { serviceTier: settings.codex.serviceTier } : {}),
          imageGenerationEnabled: settings.codex.imageGenerationEnabled,
          webSearchMode: settings.codex.webSearchMode,
          shellNetworkMode: permissions.shellNetworkMode,
          allowedMcpServers: permissions.allowedMcpServers,
          serverPool: this.codexPool,
          projectKey: params.project.projectId,
          engineId: params.project.engineId,
          sandboxBaseDir,
          ...(params.workspaceDir ? { projectDir: params.workspaceDir } : {}),
          ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
        });
        if (params.request.mode !== "plan") {
          this.codexAttempts.delete(attemptKey);
          this.codexAttempts.set(attemptKey, { session: activeSession, ...(token ? { turnToken: token } : {}) });
          if (this.codexAttempts.size > 32) {
            const oldest = this.codexAttempts.keys().next().value;
            if (oldest) this.codexAttempts.delete(oldest);
          }
        }
        result = await activeSession.run(effectiveRequest, safeOnEvent, hostToolCallbacks);
      } else if (settings.activeEngine === "claude-code") {
        const claudeCfg: NonNullable<AiSettings["claudeCode"]> = {
          ...DEFAULT_CLAUDE_CODE_SETTINGS,
          ...(settings.claudeCode ?? {}),
        };
        if (!claudeCfg.enabled) {
          throw new Error("本机 Claude Code CLI 尚未启用，请在「设置 → Agent / 服务商」中先开启连接。");
        }
        const session = new ClaudeCodeCodingSession({
          ...(claudeCfg.binaryPath ? { binaryPath: claudeCfg.binaryPath } : {}),
          ...(claudeCfg.modelId ? { modelId: claudeCfg.modelId } : {}),
          ...(claudeCfg.effort ? { effort: claudeCfg.effort } : {}),
          permissionMode: claudeCfg.permissionMode,
          engineId: params.project.engineId,
          hostToolCallbacks,
          ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
        });
        result = await session.run(effectiveRequest, safeOnEvent, hostToolCallbacks);
      } else {
        const cachedMeta = this.findCachedByokModelMetadata(
          byokEffective!.presetId,
          byokEffective!.providerId,
          byokEffective!.modelId,
        );
        // Omit presetId when using a custom provider or explicit built-in baseUrl override so PiCodingSession honors baseUrl directly.
        const useDirectEndpoint =
          byokEffective!.isCustomProvider ||
          (byokEffective!.allowBaseUrlOverride && Boolean(byokEffective!.baseUrl));
        const session = new PiCodingSession({
          cwd: params.request.workspaceDir,
          ...(useDirectEndpoint ? {} : { presetId: byokEffective!.presetId }),
          provider: byokEffective!.providerId,
          modelId: byokEffective!.modelId,
          ...(byokEffective!.baseUrl ? { baseUrl: byokEffective!.baseUrl } : {}),
          apiProtocol: byokEffective!.apiProtocol,
          ...(settings.byok.thinkingLevel ? { thinkingLevel: settings.byok.thinkingLevel } : {}),
          ...(cachedMeta ? { modelMetadata: cachedMeta } : {}),
          ...(byokApiKey ? { apiKey: byokApiKey } : {}),
          engineId: params.project.engineId,
          hostToolCallbacks,
          ...(params.initialSnapshot ? { initialSnapshot: params.initialSnapshot } : {}),
        });
        result = await session.run(effectiveRequest, safeOnEvent);
      }

      flushStreamRedactor();
      return {
        ...result,
        finalText: redactSecrets(result.finalText, allSecrets),
        snapshot: redactSessionSnapshot(result.snapshot, allSecrets),
        ...(result.plan ? { plan: redactStructuredStrings(result.plan, allSecrets) } : {}),
        ...(result.questionnaire ? { questionnaire: redactStructuredStrings(result.questionnaire, allSecrets) } : {}),
        ...(result.errorMessage
          ? { errorMessage: redactSecrets(result.errorMessage, allSecrets) }
          : {}),
      };
    } catch (err) {
      flushStreamRedactor();
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), allSecrets);
      const sanitized = new Error(msg);
      if (err instanceof Error && err.name) sanitized.name = err.name;
      throw sanitized;
    }
  }

  async probeClaudeCode(opts?: {
    binaryPath?: string;
    forceRefresh?: boolean;
  }): Promise<ClaudeCodeDiscoveryStatus> {
    if (!opts?.forceRefresh && !opts?.binaryPath && this.cachedClaudeCodeStatus) {
      return this.cachedClaudeCodeStatus;
    }
    const settings = await this.getSettings();
    const binaryPath = opts?.binaryPath ?? settings.claudeCode?.binaryPath;
    const status = await probeClaudeCodeStatus(binaryPath ? { binaryPath } : undefined);
    if (!opts?.binaryPath || opts.binaryPath === settings.claudeCode?.binaryPath) {
      this.cachedClaudeCodeStatus = status;
    }
    return status;
  }

  async getMediaCapabilities(): Promise<MediaCapabilitiesStatus> {
    const settings = await this.getSettings();
    const configuredProviders = await this.secretStore.listConfiguredProviders();
    return resolveMediaCapabilitiesStatus({ settings, configuredProviders });
  }

  private resolveTargetImageProvider(
    settings: AiSettings,
    caps: MediaCapabilitiesStatus,
    requestedProviderId?: string,
    requestedModelId?: string,
  ): { provider: ProviderCatalogEntry; modelId: string } {
    const providersById = new Map(caps.providers.map((p) => [p.id, p]));
    const cleanProviderId = requestedProviderId?.trim() || undefined;
    const cleanModelId = requestedModelId?.trim() || undefined;

    if (cleanProviderId) {
      const provider = providersById.get(cleanProviderId);
      if (!provider) {
        throw new Error(`未找到生图服务商 "${cleanProviderId}"，请先在「设置 → 服务商」中添加。`);
      }
      if (!provider.capabilities.includes("image") || !provider.imageProtocol) {
        throw new Error(`服务商「${provider.displayName}」不支持图片生成能力。`);
      }
      if (
        !provider.connected ||
        !provider.enabled ||
        (provider.id === "codex-cli" && !settings.codex.imageGenerationEnabled)
      ) {
        throw new Error(
          `服务商「${provider.displayName}」尚未连接或已停用，请先在「设置 → 服务商」中检查配置。`,
        );
      }
      const modelId = cleanModelId || provider.imageModels[0] || "";
      if (!modelId) {
        throw new Error(`服务商「${provider.displayName}」未配置可用生图模型 ID，请先在设置中填写。`);
      }
      return { provider, modelId };
    }

    if (cleanModelId) {
      const matched = caps.availableModels.image.find((m) => m.modelId === cleanModelId);
      if (matched) {
        const provider = providersById.get(matched.providerId);
        if (provider) return { provider, modelId: matched.modelId };
      }
    }

    const configuredImage = caps.configuredDefaults.image;
    if (configuredImage) {
      const configuredProvider = providersById.get(configuredImage.providerId);
      const configuredReady = Boolean(
        configuredProvider &&
          configuredProvider.connected &&
          configuredProvider.enabled &&
          configuredProvider.imageProtocol &&
          (configuredProvider.id !== "codex-cli" || settings.codex.imageGenerationEnabled),
      );
      if (configuredReady && configuredProvider) {
        return {
          provider: configuredProvider,
          modelId: cleanModelId || configuredImage.modelId || configuredProvider.imageModels[0] || "",
        };
      }
    }

    if (caps.resolvedDefaults.image) {
      const resolvedProvider = providersById.get(caps.resolvedDefaults.image.providerId);
      if (resolvedProvider) {
        return {
          provider: resolvedProvider,
          modelId: cleanModelId || caps.resolvedDefaults.image.modelId,
        };
      }
    }

    throw new Error(
      "尚未连接支持图片生成的服务商：请先在「设置 → 服务商」连接支持图片能力的服务商（如 OpenAI、Google Gemini、OpenRouter、本机 Codex 或自定义生图网关）。",
    );
  }

  private resolveTargetSpeechProvider(
    caps: MediaCapabilitiesStatus,
    requestedProviderId?: string,
    requestedModelId?: string,
  ): { provider: ProviderCatalogEntry; modelId: string } {
    const providersById = new Map(caps.providers.map((p) => [p.id, p]));
    const cleanProviderId = requestedProviderId?.trim() || undefined;
    const cleanModelId = requestedModelId?.trim() || undefined;

    if (cleanProviderId) {
      const provider = providersById.get(cleanProviderId);
      if (!provider) {
        throw new Error(`未找到配音服务商 "${cleanProviderId}"，请先在「设置 → 服务商」中添加。`);
      }
      if (!provider.capabilities.includes("speech") || !provider.speechProtocol) {
        throw new Error(`服务商「${provider.displayName}」不支持语音合成（配音）能力。`);
      }
      if (!provider.connected || !provider.enabled) {
        throw new Error(
          `服务商「${provider.displayName}」尚未连接或已停用，请先在「设置 → 服务商」中检查配置。`,
        );
      }
      const modelId = cleanModelId || provider.speechModels[0] || "";
      if (!modelId) {
        throw new Error(`服务商「${provider.displayName}」未配置可用配音模型 ID，请先在设置中填写。`);
      }
      return { provider, modelId };
    }

    if (cleanModelId) {
      const matched = caps.availableModels.speech.find((m) => m.modelId === cleanModelId);
      if (matched) {
        const provider = providersById.get(matched.providerId);
        if (provider) return { provider, modelId: matched.modelId };
      }
    }

    const configuredSpeech = caps.configuredDefaults.speech;
    if (configuredSpeech) {
      const configuredProvider = providersById.get(configuredSpeech.providerId);
      if (
        configuredProvider &&
        configuredProvider.connected &&
        configuredProvider.enabled &&
        configuredProvider.speechProtocol
      ) {
        return {
          provider: configuredProvider,
          modelId: cleanModelId || configuredSpeech.modelId || configuredProvider.speechModels[0] || "",
        };
      }
    }

    if (caps.resolvedDefaults.speech) {
      const resolvedProvider = providersById.get(caps.resolvedDefaults.speech.providerId);
      if (resolvedProvider) {
        return {
          provider: resolvedProvider,
          modelId: cleanModelId || caps.resolvedDefaults.speech.modelId,
        };
      }
    }

    throw new Error(
      "尚未连接支持配音的服务商：请先在「设置 → 服务商」连接支持语音合成能力的服务商（如 OpenAI、Google Gemini 或自定义 TTS 网关）。",
    );
  }

  private async generateImageWithSettings(
    settings: AiSettings,
    params: MainImageGenRequest,
    signal: AbortSignal,
  ): Promise<MainImageGenResult> {
    const configuredProviders = await this.secretStore.listConfiguredProviders();
    const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });
    const { provider, modelId } = this.resolveTargetImageProvider(
      settings,
      caps,
      params.providerId,
      params.modelId,
    );
    const protocol = provider.imageProtocol!;
    const apiKey = (await this.secretStore.getSecret(provider.id))?.trim() || "";
    const keylessAllowed =
      !provider.requiresSecret || Boolean(provider.baseUrl && isLoopbackBaseUrl(provider.baseUrl));
    if (!apiKey && !keylessAllowed) {
      throw new Error(
        `服务商「${provider.displayName}」尚未保存 API Key，请先在「设置 → 服务商」中填写并保存。`,
      );
    }

    const allSecrets = await this.collectAllStoredSecrets(apiKey);
    try {
      const res = await generateImageViaProtocol({
        protocol,
        providerId: provider.id,
        ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
        ...(apiKey ? { apiKey } : {}),
        prompt: params.prompt,
        ...(modelId ? { model: modelId } : {}),
        ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
        ...(params.transparentBackground !== undefined
          ? { transparentBackground: params.transparentBackground }
          : {}),
        ...(params.referenceImages ? { referenceImages: params.referenceImages } : {}),
        ...(settings.codex.binaryPath ? { codexBinaryPath: settings.codex.binaryPath } : {}),
        codexImageImpl: generateImageWithCodex,
        signal,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      });
      return {
        bytesBase64: res.bytesBase64,
        mediaType: res.mediaType,
        provider: res.provider,
        model: res.model,
        costUsd: res.costUsd,
      };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), allSecrets);
      const sanitized = new Error(msg);
      if (err instanceof Error && err.name) sanitized.name = err.name;
      throw sanitized;
    }
  }

  async generateImage(
    params: MainImageGenRequest,
    signal: AbortSignal,
  ): Promise<MainImageGenResult> {
    const settings = await this.getSettings();
    return this.generateImageWithSettings(settings, params, signal);
  }

  private async generateTtsWithSettings(
    settings: AiSettings,
    params: MainTtsGenRequest,
    signal: AbortSignal,
  ): Promise<MainTtsGenResult> {
    const configuredProviders = await this.secretStore.listConfiguredProviders();
    const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });
    const { provider, modelId } = this.resolveTargetSpeechProvider(
      caps,
      params.providerId,
      params.model,
    );
    const protocol = provider.speechProtocol!;
    const apiKey = (await this.secretStore.getSecret(provider.id))?.trim() || "";
    const keylessAllowed =
      !provider.requiresSecret || Boolean(provider.baseUrl && isLoopbackBaseUrl(provider.baseUrl));
    if (!apiKey && !keylessAllowed) {
      throw new Error(
        `服务商「${provider.displayName}」尚未保存 API Key，请先在「设置 → 服务商」中填写并保存。`,
      );
    }

    const legacyGeminiVoice =
      protocol === "gemini-tts" ? settings.media?.geminiTtsVoice?.trim() || undefined : undefined;
    const effectiveVoice =
      params.voice?.trim() ||
      settings.mediaDefaults?.defaultSpeechVoice?.trim() ||
      legacyGeminiVoice ||
      provider.defaultSpeechVoice?.trim() ||
      (protocol === "gemini-tts" ? "Sadaltager" : "coral");

    const allSecrets = await this.collectAllStoredSecrets(apiKey);
    try {
      return await generateSpeechViaProtocol({
        protocol,
        providerId: provider.id,
        ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
        ...(apiKey ? { apiKey } : {}),
        text: params.text,
        voice: effectiveVoice,
        ...(params.stylePrompt ? { stylePrompt: params.stylePrompt } : {}),
        ...(modelId ? { model: modelId } : {}),
        ...(params.speakers ? { speakers: params.speakers } : {}),
        signal,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), allSecrets);
      const sanitized = new Error(msg);
      if (err instanceof Error && err.name) sanitized.name = err.name;
      throw sanitized;
    }
  }

  async generateTts(
    params: MainTtsGenRequest,
    signal: AbortSignal,
  ): Promise<MainTtsGenResult> {
    const settings = await this.getSettings();
    return this.generateTtsWithSettings(settings, params, signal);
  }
}
