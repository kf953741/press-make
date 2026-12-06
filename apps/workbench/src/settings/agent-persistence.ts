import {
  DEFAULT_ACP_AGENT_SETTINGS,
  DEFAULT_ACP_SETTINGS,
  type AcpAgentSettings,
  type AcpPermissionMode,
  type AiEngineMode,
  type AiSettings,
  type ByokApiProtocol,
  type ByokPresetId,
  type ByokProviderProfile,
  type ClaudeCodePermissionMode,
  type CustomProviderConfig,
  type MediaCapabilitiesStatus,
} from "@pressmake/protocol";
import {
  buildFallbackMediaCapabilities,
  isAiReadyForSettings,
  isLoopbackBaseUrl,
} from "../ai-config.js";
import type { I18nKey, I18nParams } from "../i18n.js";
import {
  resolveActiveModelEffortSpec,
  resolveAntigravityModelEfforts,
  resolveByokEffortsForSettings,
  resolveClaudeCodeModelEfforts,
  resolveCodexModelEfforts,
  sanitizeEffortForModel,
} from "../model-switcher/effort-catalog.js";
import { AI_SETTINGS_UPDATED_EVENT, enqueueAiSettingsWrite } from "./ai-settings-sync.js";
import {
  THINKING_SHORT_LABELS,
  type CapturedAgentFormSnapshot,
  type SettingsLocalState,
  type SettingsModalContext,
} from "./types.js";

export function getEffectiveMediaCapabilitiesFrom(
  settingsState: SettingsModalContext["state"]["settings"],
  localState: SettingsLocalState,
): MediaCapabilitiesStatus {
  if (settingsState.mediaCaps && Array.isArray(settingsState.mediaCaps.providers) && settingsState.mediaCaps.providers.length > 0) {
    return settingsState.mediaCaps;
  }
  return buildFallbackMediaCapabilities(
    settingsState.aiSettings,
    localState.configuredProviders,
    localState.codexStatus,
    localState.claudeStatus,
    localState.antigravityStatus,
  );
}

export function getAntigravitySettingsFrom(aiSettings: AiSettings): AcpAgentSettings {
  return {
    ...DEFAULT_ACP_AGENT_SETTINGS,
    ...(aiSettings.acp?.agents?.antigravity ?? {}),
  };
}

export function getAntigravitySupportedEffortsFrom(
  aiSettings: AiSettings,
  localState: SettingsLocalState,
  dom: SettingsModalContext["dom"],
  modelId?: string,
): string[] {
  const targetId = modelId ?? (dom.selAntigravityModel.value || getAntigravitySettingsFrom(aiSettings).modelId || "");
  return resolveAntigravityModelEfforts(targetId, localState.antigravityStatus);
}

export function getConnectedCustomLlmProvidersFrom(
  aiSettings: AiSettings,
  configuredProviders: readonly string[],
): CustomProviderConfig[] {
  return (aiSettings.customProviders ?? []).filter(
    (c) =>
      c.enabled !== false &&
      c.capabilities.includes("llm") &&
      (configuredProviders.includes(c.id) || isLoopbackBaseUrl(c.baseUrl)),
  );
}

export function hasConfiguredByokProviderFrom(
  aiSettings: AiSettings,
  configuredProviders: readonly string[],
  providerId: string,
): boolean {
  if (configuredProviders.includes(providerId)) return true;
  const custom = (aiSettings.customProviders ?? []).find((c) => c.id === providerId);
  if (custom && custom.enabled !== false && custom.capabilities.includes("llm") && isLoopbackBaseUrl(custom.baseUrl)) {
    return true;
  }
  return false;
}

export function hasAnySwitcherCandidateFrom(
  aiSettings: AiSettings,
  localState: SettingsLocalState,
): boolean {
  if (isAiReadyForSettings(aiSettings, localState.configuredProviders)) return true;
  if (
    localState.configuredProviders.some(
      (id) =>
        aiSettings.providers?.[id]?.enabled !== false &&
        !(aiSettings.customProviders ?? []).some((c) => c.id === id && c.enabled === false),
    )
  ) {
    return true;
  }
  if (getConnectedCustomLlmProvidersFrom(aiSettings, localState.configuredProviders).length > 0) return true;
  if (aiSettings.codex.enabled || (localState.codexStatus?.found && localState.codexStatus.compatible && localState.codexStatus.signedIn)) {
    return true;
  }
  if (aiSettings.claudeCode?.enabled || (localState.claudeStatus?.found && localState.claudeStatus.compatible && localState.claudeStatus.signedIn)) {
    return true;
  }
  if (
    getAntigravitySettingsFrom(aiSettings).enabled ||
    (localState.antigravityStatus?.found && localState.antigravityStatus.compatible && localState.antigravityStatus.signedIn)
  ) {
    return true;
  }
  return false;
}

export function resolveByokModelDisplayNameFrom(
  localState: SettingsLocalState,
  presetId: ByokPresetId,
  modelId: string,
): string {
  const catalog = localState.byokModelsByPreset.get(presetId);
  const found = catalog?.models.find((m) => m.id === modelId);
  return found?.name ?? modelId;
}

export function getActiveConversationModelSummaryFrom(
  aiSettings: AiSettings,
  localState: SettingsLocalState,
): string {
  const ready = isAiReadyForSettings(aiSettings, localState.configuredProviders);
  const { current: effort } = resolveActiveModelEffortSpec({ aiSettings, ...localState });
  const effortSuffix = effort ? ` · ${THINKING_SHORT_LABELS[effort] ?? effort}` : "";
  if (aiSettings.activeEngine === "codex-cli") {
    const modelId = aiSettings.codex.modelId || "Codex 默认模型";
    const codexFound = localState.codexStatus?.models.find((m) => m.id === modelId);
    const modelLabel = codexFound?.displayName ?? modelId;
    const speed = aiSettings.codex.serviceTier;
    const speedSuffix =
      speed === "ultrafast"
        ? " · ⚡ Ultra Fast"
        : speed === "priority"
          ? " · ⚡ Fast"
          : speed
            ? ` · ${speed}`
            : "";
    return aiSettings.codex.enabled
      ? `本机 Codex · ${modelLabel}${effortSuffix}${speedSuffix}`
      : "本机 Codex（未开启）";
  }
  if (aiSettings.activeEngine === "claude-code") {
    const cc = aiSettings.claudeCode;
    const modelId = cc?.modelId || "Claude 默认模型";
    const found = localState.claudeStatus?.models.find((m) => m.id === modelId);
    const modelLabel = found?.displayName ?? modelId;
    return cc?.enabled ? `Claude Code · ${modelLabel}${effortSuffix}` : "Claude Code（未开启）";
  }
  if (aiSettings.activeEngine === "acp-cli") {
    const ag = getAntigravitySettingsFrom(aiSettings);
    const modelId = ag.modelId || "Antigravity 默认模型";
    const found = localState.antigravityStatus?.models.find((m) => m.id === modelId);
    const modelLabel = found?.displayName ?? modelId;
    return ag.enabled ? `Antigravity · ${modelLabel}${effortSuffix}` : "Antigravity（未开启）";
  }
  const custom = (aiSettings.customProviders ?? []).find(
    (c) => c.id === aiSettings.byok.providerId,
  );
  const preset = localState.byokPresets.find((p) => p.id === aiSettings.byok.presetId);
  const label = custom?.displayName ?? preset?.displayName ?? aiSettings.byok.providerId;
  const modelLabel = custom
    ? localState.customLlmModelsById.get(custom.id)?.models.find((m) => m.id === aiSettings.byok.modelId)?.name ??
      aiSettings.byok.modelId
    : resolveByokModelDisplayNameFrom(localState, aiSettings.byok.presetId, aiSettings.byok.modelId);
  return ready ? `${label} · ${modelLabel}${effortSuffix}` : "未连接 AI · 点击设置";
}

export function mergeCapturedAgentSettings(
  base: AiSettings,
  snap: CapturedAgentFormSnapshot,
  opts?: { overrideActiveEngine?: AiEngineMode; promoteSelectedByok?: boolean },
): AiSettings {
  const mergedProfiles: Record<string, ByokProviderProfile> = {
    ...(base.byok.providerProfiles ?? {}),
    ...snap.byokProfileDrafts,
  };
  const isEditingActiveByok =
    base.byok.presetId === snap.presetId &&
    base.byok.providerId === snap.providerId;
  const shouldUpdateTopByok = Boolean(opts?.promoteSelectedByok) || isEditingActiveByok;
  const nextByok: AiSettings["byok"] = shouldUpdateTopByok
    ? {
        presetId: snap.presetId,
        providerId: snap.providerId,
        modelId: snap.chosenModelId,
        ...(snap.chosenBaseUrl ? { baseUrl: snap.chosenBaseUrl } : {}),
        ...(snap.chosenProtocol ? { apiProtocol: snap.chosenProtocol } : {}),
        thinkingLevel: snap.chosenThinking,
        providerProfiles: mergedProfiles,
      }
    : {
        ...base.byok,
        providerProfiles: mergedProfiles,
      };

  const existingProjectPerms = { ...(base.codex.projectPermissions ?? {}) };
  if (snap.projectId) {
    existingProjectPerms[snap.projectId] = {
      shellNetworkMode: snap.codexNetwork,
      allowedMcpServers: snap.codexAllowedMcp,
    };
  }
  const prevAcp = base.acp ?? DEFAULT_ACP_SETTINGS;
  const targetActiveEngine = opts?.overrideActiveEngine ?? base.activeEngine;

  return {
    ...base,
    activeEngine: targetActiveEngine,
    customInstructions: snap.customInstructions,
    byok: nextByok,
    codex: {
      enabled: snap.codexEnabled,
      imageGenerationEnabled: snap.codexImage,
      webSearchMode: snap.codexWebSearch,
      projectPermissions: existingProjectPerms,
      ...(snap.codexBinary ? { binaryPath: snap.codexBinary } : {}),
      ...(snap.codexModelId ? { modelId: snap.codexModelId } : {}),
      ...(snap.codexEffort ? { reasoningEffort: snap.codexEffort } : {}),
      ...(snap.codexSpeed ? { serviceTier: snap.codexSpeed } : {}),
    },
    claudeCode: {
      enabled: snap.claudeEnabled,
      permissionMode: snap.claudePermissionMode,
      ...(snap.claudeBinary ? { binaryPath: snap.claudeBinary } : {}),
      ...(snap.claudeModelId ? { modelId: snap.claudeModelId } : {}),
      ...(snap.claudeEffort ? { effort: snap.claudeEffort } : {}),
    },
    acp: {
      activeAgentId: opts?.overrideActiveEngine === "acp-cli" ? "antigravity" : prevAcp.activeAgentId || "antigravity",
      agents: {
        ...(prevAcp.agents ?? {}),
        antigravity: {
          enabled: snap.agEnabled,
          permissionMode: snap.agPermissionMode,
          sandbox: snap.agSandbox,
          ...(snap.agBinary ? { binaryPath: snap.agBinary } : {}),
          ...(snap.agModelId ? { modelId: snap.agModelId } : {}),
          ...(snap.agEffort ? { effort: snap.agEffort } : {}),
        },
      },
    },
  };
}

export interface AgentAutosaveCallbacks {
  studioText(node: HTMLElement, key?: I18nKey, params?: I18nParams): void;
  snapshotCurrentByokProfileDraft(): void;
  refreshMediaCapabilities(): Promise<void>;
  refreshOnboardingCapabilities(): Promise<void>;
  updateAiFooterChrome(): void;
  updateSettingsNavBadges(): void;
  renderAgentOverviewList(): void;
  syncAgentDetailHeader(): void;
}

export function createAgentAutosaveController(
  context: SettingsModalContext,
  localState: SettingsLocalState,
  callbacks: AgentAutosaveCallbacks,
) {
  const { dom, desktop, shell, state } = context;
  const { settings: settingsState } = state;

  let agentAutosaveTimer: ReturnType<typeof setTimeout> | null = null;
  let agentAutosaveDirty = false;
  let agentAutosaveNeedsRefreshCaps = false;
  let agentPendingByokActivation = false;
  let agentSaveQueue: Promise<void> = Promise.resolve();
  let pendingSaves = 0;

  function updateAutosaveStatusFooter(): void {
    const hintEl = dom.aiModalFootHint;
    const wrapEl = document.getElementById("ai-autosave-status");
    const nextState =
      localState.agentAutosaveStatus === "saving"
        ? "saving"
        : localState.agentAutosaveStatus === "error"
          ? "error"
          : "saved";
    const nextText =
      nextState === "saving"
        ? "正在保存…"
        : nextState === "error"
          ? (localState.agentAutosaveError || "保存失败，请重试")
          : "所有更改已自动保存";
    if (hintEl) {
      callbacks.studioText(hintEl);
      hintEl.classList.add("settings-autosave-status");
      hintEl.classList.toggle("is-saving", nextState === "saving");
      hintEl.classList.toggle("is-saved", nextState === "saved");
      hintEl.classList.toggle("is-error", nextState === "error");
      hintEl.dataset.state = nextState;
      hintEl.textContent = nextText;
    }
    if (wrapEl) {
      wrapEl.dataset.state = nextState;
      wrapEl.classList.toggle("is-saving", nextState === "saving");
      wrapEl.classList.toggle("is-saved", nextState === "saved");
      wrapEl.classList.toggle("is-error", nextState === "error");
    }
  }

  function captureAgentFormSnapshot(opts?: { overrideActiveEngine?: AiEngineMode }): CapturedAgentFormSnapshot {
    callbacks.snapshotCurrentByokProfileDraft();
    const presetId = ((dom.selByokPreset?.value || settingsState.aiSettings.byok.presetId || "openai") as ByokPresetId);
    const preset = localState.byokPresets.find((p) => p.id === presetId);
    const providerId = preset?.providerId ?? presetId;
    const isCustom = presetId === "custom-openai";
    const chosenModelId = dom.inpByokModel?.value.trim() || preset?.defaultModelId || settingsState.aiSettings.byok.modelId || "gpt-4.1";
    const chosenBaseUrl = isCustom && dom.inpByokBaseUrl?.value.trim() ? dom.inpByokBaseUrl.value.trim() : undefined;
    const chosenProtocol =
      isCustom && dom.selByokProtocol?.value
        ? (dom.selByokProtocol.value as ByokApiProtocol)
        : preset?.defaultApiProtocol;
    const chosenThinking = sanitizeEffortForModel(dom.selByokThinking?.value, resolveByokEffortsForSettings({
      presetId, providerId, modelId: chosenModelId, apiProtocol: chosenProtocol,
    }, localState));
    if (dom.selByokThinking) dom.selByokThinking.value = chosenThinking ?? "";

    const claudePermRaw = dom.selClaudePermission?.value ?? settingsState.aiSettings.claudeCode?.permissionMode;
    const claudePermissionMode: ClaudeCodePermissionMode =
      claudePermRaw === "default" || claudePermRaw === "bypassPermissions"
        ? claudePermRaw
        : "acceptEdits";

    const agPermRaw = dom.selAntigravityPermission?.value ?? getAntigravitySettingsFrom(settingsState.aiSettings).permissionMode;
    const agPermissionMode: AcpPermissionMode =
      agPermRaw === "auto" || agPermRaw === "default" ? agPermRaw : "accept-edits";
    const agModelId = localState.antigravityModelEdited
      ? (dom.selAntigravityModel?.value || undefined)
      : (getAntigravitySettingsFrom(settingsState.aiSettings).modelId || undefined);
    const agSupportedEfforts = getAntigravitySupportedEffortsFrom(settingsState.aiSettings, localState, dom, agModelId ?? "");
    const agEffort = sanitizeEffortForModel(localState.antigravityEffortDraft, agSupportedEfforts);

    const codexModelId = localState.codexModelEdited
      ? (dom.selCodexModel?.value || undefined)
      : (settingsState.aiSettings.codex.modelId || undefined);
    const claudeModelId = localState.claudeModelEdited
      ? (dom.selClaudeModel?.value || undefined)
      : (settingsState.aiSettings.claudeCode?.modelId || undefined);
    const codexEffort = sanitizeEffortForModel(dom.selCodexEffort?.value,
      resolveCodexModelEfforts(codexModelId, localState.codexStatus));
    const claudeEffort = sanitizeEffortForModel(localState.claudeEffortDraft, resolveClaudeCodeModelEfforts(claudeModelId));
    if (dom.selCodexEffort) dom.selCodexEffort.value = codexEffort ?? "";
    localState.claudeEffortDraft = claudeEffort ?? "";
    localState.antigravityEffortDraft = agEffort ?? "";

    const draftsCopy: Record<string, ByokProviderProfile> = {};
    for (const [k, v] of Object.entries(localState.byokProfileDrafts)) {
      draftsCopy[k] = { ...v };
    }
    draftsCopy[presetId] = {
      modelId: chosenModelId,
      ...(chosenBaseUrl ? { baseUrl: chosenBaseUrl } : {}),
      ...(chosenProtocol ? { apiProtocol: chosenProtocol } : {}),
      ...(chosenThinking ? { thinkingLevel: chosenThinking } : {}),
    };

    return {
      presetId,
      providerId,
      isCustom,
      chosenModelId,
      ...(chosenBaseUrl ? { chosenBaseUrl } : {}),
      ...(chosenProtocol ? { chosenProtocol } : {}),
      ...(chosenThinking ? { chosenThinking } : {}),
      byokProfileDrafts: draftsCopy,
      projectId: localState.aiModalProjectId,
      codexNetwork: dom.selCodexNetwork?.value === "project-allowed" ? "project-allowed" : "disabled",
      codexAllowedMcp: dom.codexMcpList
        ? [...dom.codexMcpList.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')].map((item) => item.value)
        : [],
      codexEnabled: opts?.overrideActiveEngine === "codex-cli" ? true : Boolean(dom.chkCodexEnabled?.checked),
      codexImage: Boolean(dom.chkCodexImage?.checked),
      codexWebSearch: ((dom.selCodexWebSearch?.value as "cached" | "live" | "disabled") || "cached"),
      ...(dom.inpCodexBinary?.value.trim() ? { codexBinary: dom.inpCodexBinary.value.trim() } : {}),
      ...(codexModelId ? { codexModelId } : {}),
      ...(codexEffort ? { codexEffort } : {}),
      ...(dom.selCodexSpeed?.value ? { codexSpeed: dom.selCodexSpeed.value } : {}),
      claudeEnabled: opts?.overrideActiveEngine === "claude-code" ? true : Boolean(dom.chkClaudeEnabled?.checked),
      claudePermissionMode,
      ...(dom.inpClaudeBinary?.value.trim() ? { claudeBinary: dom.inpClaudeBinary.value.trim() } : {}),
      ...(claudeModelId ? { claudeModelId } : {}),
      ...(claudeEffort ? { claudeEffort } : {}),
      agEnabled: opts?.overrideActiveEngine === "acp-cli" ? true : Boolean(dom.chkAntigravityEnabled?.checked),
      agPermissionMode,
      agSandbox: dom.chkAntigravitySandbox ? dom.chkAntigravitySandbox.checked : true,
      ...(dom.inpAntigravityBinary?.value.trim() ? { agBinary: dom.inpAntigravityBinary.value.trim() } : {}),
      ...(agModelId ? { agModelId } : {}),
      ...(agEffort ? { agEffort } : {}),
      customInstructions: dom.inpGlobalCustomInstructions
        ? dom.inpGlobalCustomInstructions.value.trim()
        : (settingsState.aiSettings.customInstructions ?? ""),
    };
  }

  function persistAgentSettingsNow(opts?: {
    overrideActiveEngine?: AiEngineMode;
    promoteSelectedByok?: boolean;
    refreshCaps?: boolean;
    toast?: string;
  }): Promise<void> {
    if (agentAutosaveTimer !== null) {
      clearTimeout(agentAutosaveTimer);
      agentAutosaveTimer = null;
    }
    if (!localState.agentHydrated && !opts?.overrideActiveEngine) {
      return agentSaveQueue;
    }
    const shouldRefreshCaps = Boolean(opts?.refreshCaps || agentAutosaveNeedsRefreshCaps);
    const shouldPromoteByok = Boolean(opts?.promoteSelectedByok || agentPendingByokActivation);
    const captured = captureAgentFormSnapshot(
      opts?.overrideActiveEngine ? { overrideActiveEngine: opts.overrideActiveEngine } : undefined,
    );
    agentAutosaveDirty = false;
    agentAutosaveNeedsRefreshCaps = false;
    agentPendingByokActivation = false;
    localState.agentAutosaveStatus = "saving";
    localState.agentAutosaveError = "";
    updateAutosaveStatusFooter();

    pendingSaves++;
    const nextRun = enqueueAiSettingsWrite(settingsState, async () => {
      try {
        const nextSettings = mergeCapturedAgentSettings(settingsState.aiSettings, captured, {
          ...(opts?.overrideActiveEngine ? { overrideActiveEngine: opts.overrideActiveEngine } : {}),
          promoteSelectedByok: shouldPromoteByok,
        });
        // The catalog can finish refreshing while this form snapshot waits behind an earlier write.
        nextSettings.codex.reasoningEffort = sanitizeEffortForModel(captured.codexEffort,
          resolveCodexModelEfforts(captured.codexModelId, localState.codexStatus));
        const antigravity = nextSettings.acp?.agents.antigravity;
        if (antigravity) antigravity.effort = sanitizeEffortForModel(captured.agEffort,
          resolveAntigravityModelEfforts(captured.agModelId, localState.antigravityStatus));
        const profile = nextSettings.byok.providerProfiles?.[captured.presetId];
        if (profile) {
          profile.thinkingLevel = sanitizeEffortForModel(captured.chosenThinking, resolveByokEffortsForSettings({
            presetId: captured.presetId, providerId: captured.providerId, modelId: captured.chosenModelId,
            apiProtocol: captured.chosenProtocol,
          }, localState));
          if (nextSettings.byok.presetId === captured.presetId && nextSettings.byok.providerId === captured.providerId) {
            nextSettings.byok.thinkingLevel = profile.thinkingLevel;
          }
        }
        settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
        callbacks.updateAiFooterChrome();
        if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
          window.dispatchEvent(new CustomEvent(AI_SETTINGS_UPDATED_EVENT));
        }
        if (shouldRefreshCaps) {
          await callbacks.refreshMediaCapabilities();
          void callbacks.refreshOnboardingCapabilities();
        }
        localState.agentAutosaveStatus = pendingSaves > 1 || agentAutosaveDirty ? "saving" : "saved";
        localState.agentAutosaveError = "";
        callbacks.updateSettingsNavBadges();
        updateAutosaveStatusFooter();
        callbacks.renderAgentOverviewList();
        callbacks.syncAgentDetailHeader();
        if (opts?.toast) {
          shell.showToast(opts.toast);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        localState.agentAutosaveStatus = pendingSaves > 1 || agentAutosaveDirty ? "saving" : "error";
        localState.agentAutosaveError = `保存失败：${msg}`;
        updateAutosaveStatusFooter();
        shell.showToast(`自动保存设置失败：${msg}`, 3600);
      } finally {
        pendingSaves--;
      }
    });
    agentSaveQueue = nextRun.catch(() => {});
    return nextRun;
  }

  function scheduleDebouncedAgentAutosave(
    delayMs = 450,
    opts?: { refreshCaps?: boolean; promoteSelectedByok?: boolean },
  ): void {
    if (!localState.agentHydrated) return;
    agentAutosaveDirty = true;
    if (opts?.refreshCaps) agentAutosaveNeedsRefreshCaps = true;
    if (opts?.promoteSelectedByok) agentPendingByokActivation = true;
    localState.agentAutosaveStatus = "saving";
    localState.agentAutosaveError = "";
    updateAutosaveStatusFooter();
    if (agentAutosaveTimer !== null) clearTimeout(agentAutosaveTimer);
    agentAutosaveTimer = setTimeout(() => {
      agentAutosaveTimer = null;
      void persistAgentSettingsNow();
    }, delayMs);
  }

  function triggerImmediateAgentAutosave(opts?: {
    overrideActiveEngine?: AiEngineMode;
    promoteSelectedByok?: boolean;
    refreshCaps?: boolean;
    toast?: string;
  }): void {
    if (!localState.agentHydrated) return;
    agentAutosaveDirty = true;
    void persistAgentSettingsNow(opts);
  }

  function flushPendingAgentAutosave(): Promise<void> {
    if (agentAutosaveTimer !== null) {
      clearTimeout(agentAutosaveTimer);
      agentAutosaveTimer = null;
    }
    if (agentAutosaveDirty && localState.agentHydrated) {
      return persistAgentSettingsNow();
    }
    return agentSaveQueue;
  }

  function resetAutosaveFlags(): void {
    agentAutosaveDirty = false;
    agentAutosaveNeedsRefreshCaps = false;
    agentPendingByokActivation = false;
  }

  function hasPendingAutosave(): boolean {
    return agentAutosaveTimer !== null || agentAutosaveDirty || pendingSaves > 0;
  }

  return {
    captureAgentFormSnapshot,
    flushPendingAgentAutosave,
    hasPendingAutosave,
    persistAgentSettingsNow,
    resetAutosaveFlags,
    scheduleDebouncedAgentAutosave,
    triggerImmediateAgentAutosave,
    updateAutosaveStatusFooter,
  };
}
