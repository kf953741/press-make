import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  resolveByokEndpointConfig,
  validateCustomProviders,
} from "@pressmake/agent";
import {
  AiSettingsSchema,
  DEFAULT_ACP_AGENT_SETTINGS,
  DEFAULT_ACP_SETTINGS,
  DEFAULT_CLAUDE_CODE_SETTINGS,
  DEFAULT_MEDIA_GENERATION_SETTINGS,
  isDeployCredentialId,
  type AcpAgentSettings,
  type AiSettings,
  type BuiltinProviderOverride,
  type ByokApiProtocol,
  type ByokPresetId,
  type ByokProviderProfile,
  type CustomProviderConfig,
} from "@pressmake/protocol";
import type { ResolvedDesktopLlmEndpoint } from "./types.js";

export const BUILTIN_BYOK_PRESETS = new Set<string>([
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "openrouter",
]);

export function normalizeProviderOverrides(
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

export function findCustomProvider(
  settings: AiSettings,
  providerId?: string,
): CustomProviderConfig | undefined {
  const trimmed = providerId?.trim();
  if (!trimmed) return undefined;
  if (isDeployCredentialId(trimmed)) throw new Error("Deployment credentials are reserved");
  return settings.customProviders?.find((p) => p.id === trimmed);
}

export function resolveLlmEndpoint(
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
    findCustomProvider(settings, requestedProviderId) ??
    (!overrides?.presetId && !requestedProviderId
      ? findCustomProvider(settings, settings.byok.providerId)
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

export function normalizeAiSettings(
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

  const rawAcp = parsed.acp ?? DEFAULT_ACP_SETTINGS;
  const normalizedAcpAgents: Record<string, AcpAgentSettings> = {};
  for (const [id, cfg] of Object.entries(rawAcp.agents ?? {})) {
    normalizedAcpAgents[id] = {
      ...DEFAULT_ACP_AGENT_SETTINGS,
      ...(cfg ?? {}),
    };
  }
  if (!normalizedAcpAgents.antigravity) {
    normalizedAcpAgents.antigravity = { ...DEFAULT_ACP_AGENT_SETTINGS };
  }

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
    acp: {
      activeAgentId: rawAcp.activeAgentId || "antigravity",
      agents: normalizedAcpAgents,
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

export interface PreparedAiSettingsSave {
  rawObj: Record<string, unknown>;
  parsedInput: AiSettings;
  hasByok: boolean;
  hasCodex: boolean;
  hasClaudeCode: boolean;
  hasAcp: boolean;
  hasMedia: boolean;
  hasProviders: boolean;
  hasActiveEngine: boolean;
  hasCustomProviders: boolean;
  hasMediaDefaults: boolean;
  hasCustomInstructions: boolean;
}

export function prepareAiSettingsSave(raw: unknown): PreparedAiSettingsSave {
  const rawObj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const hasByok = Boolean(Object.hasOwn(rawObj, "byok") && rawObj.byok && typeof rawObj.byok === "object");
  const hasCodex = Boolean(Object.hasOwn(rawObj, "codex") && rawObj.codex && typeof rawObj.codex === "object");
  const hasClaudeCode = Boolean(
    Object.hasOwn(rawObj, "claudeCode") && rawObj.claudeCode && typeof rawObj.claudeCode === "object",
  );
  const hasAcp = Boolean(Object.hasOwn(rawObj, "acp") && rawObj.acp && typeof rawObj.acp === "object");
  const hasMedia = Boolean(
    Object.hasOwn(rawObj, "media") && rawObj.media && typeof rawObj.media === "object",
  );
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

  return {
    rawObj,
    parsedInput,
    hasByok,
    hasCodex,
    hasClaudeCode,
    hasAcp,
    hasMedia,
    hasProviders,
    hasActiveEngine,
    hasCustomProviders,
    hasMediaDefaults,
    hasCustomInstructions,
  };
}

export function mergeAiSettingsForSave(
  saved: AiSettings,
  prepared: PreparedAiSettingsSave,
  activeProjectId?: string,
): AiSettings {
  const {
    rawObj,
    parsedInput,
    hasByok,
    hasCodex,
    hasClaudeCode,
    hasAcp,
    hasMedia,
    hasProviders,
    hasActiveEngine,
    hasCustomProviders,
    hasMediaDefaults,
    hasCustomInstructions,
  } = prepared;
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

  const savedAcp = saved.acp ?? DEFAULT_ACP_SETTINGS;
  let nextAcp = savedAcp;
  if (hasAcp) {
    const rawAcpObj = rawObj.acp as Record<string, unknown>;
    const rawAgentsObj =
      rawAcpObj.agents && typeof rawAcpObj.agents === "object" && !Array.isArray(rawAcpObj.agents)
        ? (rawAcpObj.agents as Record<string, unknown>)
        : null;
    const mergedAgents: Record<string, AcpAgentSettings> = { ...(savedAcp.agents ?? {}) };
    if (rawAgentsObj && parsedInput.acp?.agents) {
      for (const id of Object.keys(rawAgentsObj)) {
        const parsedAgent = parsedInput.acp.agents[id];
        if (parsedAgent) {
          mergedAgents[id] = {
            ...DEFAULT_ACP_AGENT_SETTINGS,
            ...parsedAgent,
          };
        }
      }
    }
    nextAcp = {
      activeAgentId: Object.hasOwn(rawAcpObj, "activeAgentId")
        ? (parsedInput.acp?.activeAgentId ?? savedAcp.activeAgentId)
        : savedAcp.activeAgentId,
      agents: mergedAgents,
    };
  }

  const mergedRaw: AiSettings = {
    ...parsedInputRest,
    activeEngine: hasActiveEngine ? parsedInput.activeEngine : saved.activeEngine,
    ...(nextCustomInstructions ? { customInstructions: nextCustomInstructions } : {}),
    byok: effectiveByok,
    codex: hasCodex ? { ...parsedInput.codex, projectPermissions } : { ...saved.codex, projectPermissions },
    claudeCode: hasClaudeCode
      ? { ...DEFAULT_CLAUDE_CODE_SETTINGS, ...(parsedInput.claudeCode ?? {}) }
      : (saved.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS }),
    acp: nextAcp,
    ...(nextProviders !== undefined ? { providers: nextProviders } : {}),
    ...(nextCustomProviders !== undefined ? { customProviders: nextCustomProviders } : {}),
    ...(nextMediaDefaults !== undefined ? { mediaDefaults: nextMediaDefaults } : {}),
    media: hasMedia
      ? { ...DEFAULT_MEDIA_GENERATION_SETTINGS, ...(parsedInput.media ?? {}) }
      : (saved.media ?? { ...DEFAULT_MEDIA_GENERATION_SETTINGS }),
  };

  return normalizeAiSettings(mergedRaw, existingProfiles);
}

export async function readAiSettingsFile(settingsPath: string): Promise<AiSettings> {
  try {
    const raw = await readFile(settingsPath, "utf8");
    return normalizeAiSettings(AiSettingsSchema.parse(JSON.parse(raw)));
  } catch {
    return normalizeAiSettings(AiSettingsSchema.parse({}));
  }
}

export async function writeAiSettingsFileAtomic(
  settingsPath: string,
  next: AiSettings,
): Promise<void> {
  await mkdir(path.dirname(settingsPath), { recursive: true });
  const tmpPath = `${settingsPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await rename(tmpPath, settingsPath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}
