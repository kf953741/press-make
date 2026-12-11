import {
  DEFAULT_CLAUDE_CODE_SETTINGS,
  type AcpDiscoveryStatus,
  type AiEngineMode,
  type AiSettings,
  type ByokApiProtocol,
  type ByokPresetId,
  type ByokProviderProfile,
  type ClaudeCodeDiscoveryStatus,
  type ClaudeCodeEffort,
  type CodexDiscoveryStatus,
  type MediaCapabilitiesStatus,
} from "@pressmake/protocol";
import {
  DEFAULT_AI_SETTINGS,
  isAiReadyForSettings,
  resolveByokProfileStorageKey,
  type ProviderCapabilityFilter,
} from "./ai-config.js";
import {
  DEFAULT_WORKBENCH_LOCALE,
  createWorkbenchI18n,
  setLocalizedText,
  type I18nKey,
  type I18nParams,
  type WorkbenchLocale,
} from "./i18n.js";
import { createProvidersPanel } from "./providers-panel.js";
import {
  createAgentAutosaveController,
  getActiveConversationModelSummaryFrom,
  getAntigravitySettingsFrom,
  getEffectiveMediaCapabilitiesFrom,
  hasAnySwitcherCandidateFrom,
} from "./settings/agent-persistence.js";
import { createByokFormController } from "./settings/byok-form.js";
import { createModelSwitcherController } from "./settings/model-switcher.js";
import { createAgentsPanelController } from "./settings/quota-and-agents-panel.js";
import { createStudioAndGodotPanelController } from "./settings/studio-and-godot-panel.js";
import {
  GODOT_PLUGIN_STORAGE_KEY,
  formatWelcomeOnboardingPill,
  type LegacySettingsModalTarget,
  type SettingsLocalState,
  type SettingsModalContext,
  type SettingsModalTab,
  type WelcomeOnboardingPillDisplay,
  type WelcomeOnboardingPillInput,
} from "./settings/types.js";
import { formatCompactTokens } from "./state.js";
import type {
  ByokModelDiscoveryResult,
  ByokPresetDefinition,
  GodotTemplateInstallStatus,
} from "./types.js";

export { GODOT_PLUGIN_STORAGE_KEY, formatWelcomeOnboardingPill };
export type {
  LegacySettingsModalTarget,
  SettingsModalTab,
  WelcomeOnboardingPillDisplay,
  WelcomeOnboardingPillInput,
};

export function createSettingsModal(context: SettingsModalContext) {
  const { dom, desktop, shell, state } = context;
  const {
    settings: settingsState,
    project: projectState,
    shell: shellState,
  } = state;

  const localState: SettingsLocalState = {
    byokPresets: [] as ByokPresetDefinition[],
    byokModelsByPreset: new Map<ByokPresetId, ByokModelDiscoveryResult>(),
    byokModelsLoadingPreset: null as ByokPresetId | null,
    byokModelLoadSeq: 0,
    byokModelSearch: "",
    byokProfileDrafts: {} as Record<string, ByokProviderProfile>,
    modelSwitcherOpen: false,
    modelSwitcherSearch: "",
    configuredProviders: [] as string[],
    codexStatus: null as CodexDiscoveryStatus | null,
    claudeStatus: null as ClaudeCodeDiscoveryStatus | null,
    claudeProbeSequence: 0,
    claudeModelEdited: false,
    claudeEffortDraft: "" as "" | ClaudeCodeEffort,
    antigravityStatus: null as AcpDiscoveryStatus | null,
    antigravityProbeSequence: 0,
    antigravityModelEdited: false,
    antigravityEffortDraft: "",
    aiModalTab: "agent" as SettingsModalTab,
    agentEngineTab: "pi-byok" as AiEngineMode,
    agentViewMode: "overview" as "overview" | "detail",
    agentHydrated: false,
    agentAutosaveStatus: "idle" as "idle" | "saving" | "saved" | "error",
    agentAutosaveError: "",
    customLlmModelsById: new Map<string, ByokModelDiscoveryResult>(),
    aiModalProjectId: null as string | null,
    codexProbeSequence: 0,
    codexModelEdited: false,
    godotInstall: { state: "idle", receivedBytes: 0, totalBytes: 0 } as GodotTemplateInstallStatus,
    diagnosticsExportBusy: false,
    gameServicesBusy: false,
    godotPluginBusy: false,
    pluginsBusy: false,
    updateCheckBusy: false,
  };

  const STUDIO_LOCALE_STORAGE_KEY = "pressmake.locale";
  const i18n = createWorkbenchI18n({
    storageKey: STUDIO_LOCALE_STORAGE_KEY,
    useNavigatorFallback: false,
  });

  const studioText = (node: HTMLElement, key?: I18nKey, params?: I18nParams) =>
    setLocalizedText(node, i18n.t, key, params);

  let aiSettingsOpenSequence = 0;
  let aiSettingsInteraction = 0;
  let closingSettingsModal = false;

  function syncStudioLocaleUi(): void {
    const loc = i18n.getLocale();
    dom.selStudioLocale.value = loc;
    dom.studioLocaleBadge.textContent = loc;
    dom.navBadgeStudio.textContent = loc;
  }

  function applySavedLocale(): void {
    syncStudioLocaleUi();
    // Default zh-CN leaves DOM 100% untouched so protected E2E elements stay verbatim.
    if (i18n.getLocale() !== DEFAULT_WORKBENCH_LOCALE) {
      i18n.applyToDom(document);
    }
  }

  function setLocale(next: WorkbenchLocale): WorkbenchLocale {
    const applied = i18n.setLocale(next, document);
    syncStudioLocaleUi();
    context.uiMode?.refreshLabels();
    context.turns.renderPromptLocale();
    return applied;
  }

  function getEffectiveMediaCapabilities(): MediaCapabilitiesStatus {
    return getEffectiveMediaCapabilitiesFrom(settingsState, localState);
  }

  function isAiReady(): boolean {
    return isAiReadyForSettings(settingsState.aiSettings, localState.configuredProviders);
  }

  function getActiveConversationModelSummary(): string {
    return getActiveConversationModelSummaryFrom(settingsState.aiSettings, localState);
  }

  const studioAndGodot = createStudioAndGodotPanelController(context, localState, {
    i18n,
    studioText,
    setAiModalTab: (tab) => setAiModalTab(tab),
    updateAiFooterChrome: () => updateAiFooterChrome(),
    updateSettingsNavBadges: () => updateSettingsNavBadges(),
    getEffectiveMediaCapabilities,
  });

  const autosave = createAgentAutosaveController(context, localState, {
    studioText,
    snapshotCurrentByokProfileDraft: () => byokForm.snapshotCurrentByokProfileDraft(),
    refreshMediaCapabilities: () => refreshMediaCapabilities(),
    refreshOnboardingCapabilities: () => studioAndGodot.refreshOnboardingCapabilities(),
    updateAiFooterChrome: () => updateAiFooterChrome(),
    updateSettingsNavBadges: () => updateSettingsNavBadges(),
    renderAgentOverviewList: () => agentsPanel.renderAgentOverviewList(),
    syncAgentDetailHeader: () => agentsPanel.syncAgentDetailHeader(),
  });

  const byokForm = createByokFormController(context, localState, {
    isAiReady,
    triggerImmediateAgentAutosave: (opts) => autosave.triggerImmediateAgentAutosave(opts),
    renderModelSwitcherList: () => modelSwitcher.renderModelSwitcherList(),
    updateAiFooterChrome: () => updateAiFooterChrome(),
    syncAgentDetailHeader: () => agentsPanel.syncAgentDetailHeader(),
    updateSettingsFooterButton: () => updateSettingsFooterButton(),
    updateSettingsNavBadges: () => updateSettingsNavBadges(),
    refreshMediaCapabilities: () => refreshMediaCapabilities(),
  });

  const modelSwitcher = createModelSwitcherController(context, localState, {
    getFallbackCatalogForPreset: (presetId) => byokForm.getFallbackCatalogForPreset(presetId),
    loadByokModelsForPreset: (presetId, opts) => byokForm.loadByokModelsForPreset(presetId, opts),
    refreshMediaCapabilities: () => refreshMediaCapabilities(),
    updateAiFooterChrome: () => updateAiFooterChrome(),
    openAiSettingsModal: (preferredTarget, preferredByokPreset, opts) =>
      openAiSettingsModal(preferredTarget, preferredByokPreset, opts),
  });

  const agentsPanel = createAgentsPanelController(context, localState, {
    isAiReady,
    markInteraction: () => { aiSettingsInteraction++; },
    openAgentDetail: (engine) => openAgentDetail(engine),
    setAiModalTab: (tab) => setAiModalTab(tab),
    persistAgentSettingsNow: (opts) => autosave.persistAgentSettingsNow(opts),
    triggerImmediateAgentAutosave: (opts) => autosave.triggerImmediateAgentAutosave(opts),
    persistPendingByokSecretIfPresent: (providerId) => byokForm.persistPendingByokSecretIfPresent(providerId),
    renderByokPresetFields: (presetId, keepExisting) => byokForm.renderByokPresetFields(presetId, keepExisting),
    updateSettingsNavBadges: () => updateSettingsNavBadges(),
    renderProvidersIfOpen: () => {
      if (localState.aiModalTab === "providers") providersPanel.render();
    },
  });

  const providersPanel = createProvidersPanel(context, localState, {
    getActiveConversationModelSummary,
    getEffectiveMediaCapabilities,
    probeAntigravitySettings: (force) => agentsPanel.probeAntigravitySettings(force),
    probeClaudeCodeSettings: (force) => agentsPanel.probeClaudeCodeSettings(force),
    probeCodexSettings: (force) => agentsPanel.probeCodexSettings(force),
    refreshMediaCapabilities,
    renderByokPresetFields: (presetId, keepExisting) => byokForm.renderByokPresetFields(presetId, keepExisting),
    updateAiFooterChrome,
    updateSettingsNavBadges,
    openAgentTab(engine) {
      if (engine) {
        localState.agentEngineTab = engine;
        localState.agentViewMode = "detail";
      } else {
        localState.agentViewMode = "overview";
      }
      setAiModalTab("agent");
    },
  });

  function openAgentDetail(engine: AiEngineMode): void {
    void autosave.flushPendingAgentAutosave();
    localState.agentViewMode = "detail";
    setAgentEngineTab(engine);
    agentsPanel.syncAgentViewVisibility();
  }

  function openAgentOverview(): void {
    void autosave.flushPendingAgentAutosave();
    localState.agentViewMode = "overview";
    agentsPanel.syncAgentViewVisibility();
  }

  function syncStudioUiModeControls(): void {
    const mode = context.uiMode?.getMode() ??
      (document.documentElement?.dataset?.uiMode === "developer" ? "developer" : "creator");
    const isDev = mode === "developer";
    const badge = document.getElementById("studio-ui-mode-badge");
    if (badge) {
      badge.textContent = isDev ? "开发者模式" : "创作模式";
      badge.classList.toggle("is-active", isDev);
    }
    const chk = document.getElementById("chk-studio-dev-mode") as HTMLInputElement | null;
    if (chk) chk.checked = isDev;
    const sw = document.getElementById("studio-dev-mode-switch");
    sw?.classList.toggle("is-on", isDev);
    const toggleBtn = document.getElementById("btn-studio-ui-mode-toggle") as HTMLButtonElement | null;
    if (toggleBtn) {
      const labelEl = toggleBtn.querySelector("span");
      if (labelEl) labelEl.textContent = isDev ? "切换为创作模式" : "切换为开发者模式";
      else toggleBtn.textContent = isDev ? "切换为创作模式" : "切换为开发者模式";
      toggleBtn.setAttribute("aria-pressed", String(isDev));
    }
    if (!isDev && localState.aiModalTab === "mcp") {
      setAiModalTab("agent");
    }
  }

  function setUiModeFromSettings(nextMode: "creator" | "developer"): void {
    if (context.uiMode) {
      context.uiMode.setMode(nextMode);
    } else {
      if (document.documentElement?.dataset) document.documentElement.dataset.uiMode = nextMode;
      if (document.body?.dataset) document.body.dataset.uiMode = nextMode;
      window.dispatchEvent(new CustomEvent("pressmake:toggle-ui-mode", { detail: { mode: nextMode } }));
    }
    syncStudioUiModeControls();
    shell.showToast(nextMode === "developer" ? "已切换为开发者模式" : "已切换为创作模式");
  }

  function updateAiFooterChrome(): void {
    const ready = isAiReady();
    const canOpenSwitcher = hasAnySwitcherCandidateFrom(settingsState.aiSettings, localState);
    dom.composerAiDot.className = ready ? "status-dot" : "status-dot amber";
    dom.composerAiCaret.classList.toggle("hidden", !canOpenSwitcher);
    dom.composerModeLabel.textContent = getActiveConversationModelSummary();
    const welcomePill = formatWelcomeOnboardingPill({
      aiReady: ready,
      activeModelSummary: getActiveConversationModelSummary(),
      capabilities: settingsState.onboardingCapabilities,
      localCodexSignedIn: Boolean(
        localState.codexStatus?.found && localState.codexStatus?.compatible && localState.codexStatus?.signedIn,
      ),
      localClaudeSignedIn: Boolean(
        localState.claudeStatus?.found && localState.claudeStatus?.compatible && localState.claudeStatus?.signedIn,
      ),
      localAntigravitySignedIn: Boolean(
        localState.antigravityStatus?.found &&
          localState.antigravityStatus?.compatible &&
          localState.antigravityStatus?.signedIn,
      ),
    });
    dom.welcomeAiDot.className = welcomePill.dotClass;
    dom.welcomeAiText.textContent = welcomePill.text;
    if (dom.btnWelcomeAiPill) {
      dom.btnWelcomeAiPill.title = welcomePill.title;
    }

    const cost = projectState.snapshot?.costSummary;
    if (!cost || (cost.totalInputTokens === 0 && cost.totalOutputTokens === 0 && cost.imageGenerations === 0)) {
      const caps = getEffectiveMediaCapabilities();
      if (settingsState.aiSettings.activeEngine === "codex-cli" && settingsState.aiSettings.codex.enabled) {
        dom.composerCostLabel.textContent = caps.imageAvailable ? "本机 Codex · 生图已就绪" : "本机 Codex CLI";
      } else if (settingsState.aiSettings.activeEngine === "claude-code" && settingsState.aiSettings.claudeCode?.enabled) {
        dom.composerCostLabel.textContent = "本机 Claude Code CLI";
      } else if (settingsState.aiSettings.activeEngine === "acp-cli" && getAntigravitySettingsFrom(settingsState.aiSettings).enabled) {
        dom.composerCostLabel.textContent = "本机 Antigravity CLI";
      } else if (caps.imageAvailable && caps.speechAvailable) {
        dom.composerCostLabel.textContent = "AI 生图 / 配音已就绪";
      } else if (caps.imageAvailable) {
        dom.composerCostLabel.textContent = "AI 生图已就绪";
      } else if (caps.speechAvailable) {
        dom.composerCostLabel.textContent = "AI 配音已就绪";
      } else {
        dom.composerCostLabel.textContent = "";
      }
    } else {
      const totalTok = cost.totalInputTokens + cost.totalOutputTokens;
      const parts: string[] = [];
      if (totalTok > 0) parts.push(`${formatCompactTokens(totalTok)} tokens`);
      if (cost.totalUsd > 0) parts.push(`$${cost.totalUsd.toFixed(4)}`);
      if (cost.imageGenerations > 0) parts.push(`生图 ${cost.imageGenerations}`);
      dom.composerCostLabel.textContent = parts.join(" · ");
    }
  }

  async function refreshMediaCapabilities(): Promise<void> {
    if (typeof desktop.getMediaCapabilities !== "function") {
      settingsState.mediaCaps = null;
      context.assets.renderMediaCapabilitiesUi();
      updateAiFooterChrome();
      if (dom.aiSettingsModal.classList.contains("open")) {
        providersPanel.render();
        updateSettingsNavBadges();
      }
      return;
    }
    try {
      settingsState.mediaCaps = await desktop.getMediaCapabilities();
    } catch {
      settingsState.mediaCaps = null;
    }
    context.assets.renderMediaCapabilitiesUi();
    updateAiFooterChrome();
    if (dom.aiSettingsModal.classList.contains("open")) {
      providersPanel.render();
      updateSettingsNavBadges();
    }
  }

  async function refreshAiConfiguration(): Promise<void> {
    const [settings, presets, configured] = await Promise.all([
      desktop.getAiSettings().catch(() => ({ ...DEFAULT_AI_SETTINGS })),
      desktop.getByokPresets().catch(() => [] as ByokPresetDefinition[]),
      desktop.listConfiguredProviders().catch(() => [] as string[]),
    ]);
    settingsState.aiSettings = settings;
    localState.byokPresets = presets;
    localState.configuredProviders = configured;
    await refreshMediaCapabilities();
    updateAiFooterChrome();
    if (
      settings.activeEngine === "pi-byok" &&
      configured.includes(settings.byok.providerId) &&
      !localState.byokModelsByPreset.has(settings.byok.presetId)
    ) {
      void byokForm.loadByokModelsForPreset(settings.byok.presetId, { silent: true });
    }
  }

  function updateSettingsFooterButton(): void {
    dom.btnAiCancel?.classList.add("hidden");
    if (dom.btnAiSaveApply) {
      studioText(dom.btnAiSaveApply, "studio.done");
    }
    autosave.updateAutosaveStatusFooter();
  }

  function setNavBadge(el: HTMLSpanElement, text: string, tone: "default" | "active" | "ready"): void {
    el.textContent = text;
    el.classList.toggle("is-active", tone === "active");
    el.classList.toggle("is-ready", tone === "ready");
  }

  function updateSettingsNavBadges(): void {
    const codexInUse = settingsState.aiSettings.activeEngine === "codex-cli" && settingsState.aiSettings.codex.enabled;
    if (codexInUse) {
      setNavBadge(dom.navBadgeCodex, "使用中", "active");
    } else if (localState.codexStatus?.found && localState.codexStatus.compatible && localState.codexStatus.signedIn) {
      setNavBadge(dom.navBadgeCodex, "已就绪", "ready");
    } else if (localState.codexStatus) {
      setNavBadge(dom.navBadgeCodex, "待配置", "default");
    } else {
      setNavBadge(dom.navBadgeCodex, "待检测", "default");
    }

    const claudeInUse = settingsState.aiSettings.activeEngine === "claude-code" && Boolean(settingsState.aiSettings.claudeCode?.enabled);
    if (claudeInUse) {
      setNavBadge(dom.navBadgeClaude, "使用中", "active");
    } else if (localState.claudeStatus?.found && localState.claudeStatus.compatible && localState.claudeStatus.signedIn) {
      setNavBadge(dom.navBadgeClaude, "已就绪", "ready");
    } else if (localState.claudeStatus) {
      setNavBadge(dom.navBadgeClaude, "待配置", "default");
    } else {
      setNavBadge(dom.navBadgeClaude, "待检测", "default");
    }

    const antigravityInUse =
      settingsState.aiSettings.activeEngine === "acp-cli" && Boolean(getAntigravitySettingsFrom(settingsState.aiSettings).enabled);
    if (antigravityInUse) {
      setNavBadge(dom.navBadgeAntigravity, "使用中", "active");
    } else if (
      localState.antigravityStatus?.found &&
      localState.antigravityStatus.compatible &&
      localState.antigravityStatus.signedIn
    ) {
      setNavBadge(dom.navBadgeAntigravity, "已就绪", "ready");
    } else if (localState.antigravityStatus) {
      setNavBadge(dom.navBadgeAntigravity, "待配置", "default");
    } else {
      setNavBadge(dom.navBadgeAntigravity, "待检测", "default");
    }

    const keyCount = localState.configuredProviders.length;
    const byokInUse = settingsState.aiSettings.activeEngine === "pi-byok" && isAiReady();
    if (byokInUse) {
      setNavBadge(dom.navBadgeByok, "使用中", "active");
    } else if (keyCount > 0) {
      setNavBadge(dom.navBadgeByok, `${keyCount} 个已存`, "ready");
    } else {
      setNavBadge(dom.navBadgeByok, "未配置", "default");
    }

    if (codexInUse) {
      setNavBadge(dom.navBadgeAgent, "Codex", "active");
    } else if (claudeInUse) {
      setNavBadge(dom.navBadgeAgent, "Claude", "active");
    } else if (antigravityInUse) {
      setNavBadge(dom.navBadgeAgent, "Antigravity", "active");
    } else if (byokInUse) {
      const custom = (settingsState.aiSettings.customProviders ?? []).find((c) => c.id === settingsState.aiSettings.byok.providerId);
      const preset = localState.byokPresets.find((p) => p.id === settingsState.aiSettings.byok.presetId);
      setNavBadge(dom.navBadgeAgent, custom?.displayName ?? preset?.displayName ?? "BYOK", "active");
    } else {
      setNavBadge(dom.navBadgeAgent, "未配置", "default");
    }

    const caps = getEffectiveMediaCapabilities();
    const connectedCount = caps.providers.filter((p) => p.connected).length;
    setNavBadge(
      dom.navBadgeProviders,
      `${connectedCount} 已连接`,
      connectedCount > 1 ? "ready" : "default",
    );

    const gst = settingsState.godotStatus;
    if (!gst) {
      setNavBadge(dom.navBadgeGodot, "按需检测", "default");
    } else if (gst.available) {
      setNavBadge(dom.navBadgeGodot, "已就绪", "ready");
    } else if (gst.found && gst.problem === null) {
      setNavBadge(dom.navBadgeGodot, "缺模板", "default");
    } else {
      setNavBadge(dom.navBadgeGodot, "未安装", "default");
    }
    setNavBadge(dom.navBadgeMcp, "13 工具", "ready");
    const appVer = `v${shellState.desktopInfo?.appVersion ?? "0.1.0"}`;
    setNavBadge(dom.navBadgeDiagnostics, appVer, "default");
    dom.appUpdateVersionBadge.textContent = appVer;
    setNavBadge(dom.navBadgeStudio, i18n.getLocale(), "default");
  }

  function setAgentEngineTab(engine: AiEngineMode): void {
    localState.agentEngineTab = engine;
    if (dom.agentEngineTabs) {
      for (const btn of dom.agentEngineTabs.querySelectorAll<HTMLButtonElement>("[data-agent-engine]")) {
        const active = btn.dataset.agentEngine === engine;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", String(active));
      }
    }
    dom.aiPanelCodex?.classList.toggle("active", engine === "codex-cli");
    dom.aiPanelByok?.classList.toggle("active", engine === "pi-byok");
    dom.aiPanelClaude?.classList.toggle("active", engine === "claude-code");
    dom.aiPanelAntigravity?.classList.toggle("active", engine === "acp-cli");
    agentsPanel.syncAgentDetailHeader();
    updateSettingsFooterButton();
    if (localState.aiModalTab === "agent") {
      if (engine === "pi-byok" && dom.selByokPreset) {
        const curPreset = (dom.selByokPreset.value || settingsState.aiSettings.byok.presetId) as ByokPresetId;
        void byokForm.loadByokModelsForPreset(curPreset, { forceRefresh: false });
      }
    }
  }

  function setAiModalTab(tab: SettingsModalTab): void {
    if (localState.aiModalTab !== tab) {
      void autosave.flushPendingAgentAutosave();
    }
    if (localState.aiModalTab === "studio" && tab !== "studio") studioAndGodot.invalidateStudioRequests();
    localState.aiModalTab = tab;
    for (const btn of dom.aiModalTabs.querySelectorAll<HTMLButtonElement>(".modal-tab")) {
      btn.classList.toggle("active", btn.dataset.settingsTab === tab);
    }
    dom.aiPanelAgent?.classList.toggle("active", tab === "agent");
    dom.aiPanelProviders?.classList.toggle("active", tab === "providers");
    dom.aiPanelGodot?.classList.toggle("active", tab === "godot-4");
    dom.aiPanelMcp?.classList.toggle("active", tab === "mcp");
    dom.aiPanelDiagnostics?.classList.toggle("active", tab === "diagnostics");
    dom.aiPanelStudio?.classList.toggle("active", tab === "studio");
    const ctxHint = document.getElementById("settings-context-hint");
    if (ctxHint) {
      if (tab !== "providers") {
        ctxHint.textContent = "";
      }
      ctxHint.classList.toggle("hidden", !ctxHint.textContent?.trim());
    }
    updateSettingsFooterButton();
    updateSettingsNavBadges();
    if (tab === "godot-4") {
      void studioAndGodot.refreshGodotStatus();
    } else if (tab === "providers") {
      providersPanel.render();
    } else if (tab === "mcp") {
      studioAndGodot.renderMcpSettingsPanel();
    } else if (tab === "diagnostics") {
      studioAndGodot.renderDiagnosticsSettingsPanel();
    } else if (tab === "studio") {
      syncStudioLocaleUi();
      syncStudioUiModeControls();
      studioAndGodot.syncGodotPluginVisibility();
      studioAndGodot.refreshStudioForProject();
    } else if (tab === "agent") {
      setAgentEngineTab(localState.agentEngineTab);
      agentsPanel.syncAgentViewVisibility();
    }
  }

  function defaultAgentSettingsTab(): AiEngineMode {
    if (isAiReady()) return settingsState.aiSettings.activeEngine;
    const codex = localState.codexStatus;
    if (codex?.found && codex.compatible && codex.signedIn) return "codex-cli";
    const claude = localState.claudeStatus;
    if (claude?.found && claude.compatible && claude.signedIn) return "claude-code";
    const ag = localState.antigravityStatus;
    if (ag?.found && ag.compatible && ag.signedIn) return "acp-cli";
    return "pi-byok";
  }

  async function openAiSettingsModal(
    preferredTarget?: LegacySettingsModalTarget,
    preferredByokPreset?: ByokPresetId,
    opts?: {
      providerFilter?: ProviderCapabilityFilter;
      expandProviderId?: string;
    },
  ): Promise<void> {
    const request = ++aiSettingsOpenSequence;
    const explicitEngine =
      preferredTarget === "pi-byok" ||
      preferredTarget === "codex-cli" ||
      preferredTarget === "claude-code" ||
      preferredTarget === "acp-cli"
        ? preferredTarget
        : undefined;
    const target = explicitEngine ? "agent" : (preferredTarget as SettingsModalTab | undefined) ?? "agent";
    const ctxHintEl = document.getElementById("settings-context-hint");
    if (ctxHintEl) {
      const contextualText = opts?.providerFilter === "image"
        ? "连接支持图片生成的服务商，再为素材槽生成候选贴图。"
        : opts?.providerFilter === "model3d"
          ? "连接支持 3D 生成的服务商（如 Voxa3D / Tripo / Meshy），一键生成 PBR 3D 模型。"
          : opts?.providerFilter === "audio"
            ? "连接支持语音与音频生成的服务商，生成和试听配音、音效与配乐。"
            : "";
      ctxHintEl.textContent = contextualText;
      ctxHintEl.classList.toggle("hidden", !contextualText);
    }
    if (dom.aiSettingsModal.classList.contains("open")) {
      providersPanel.setSelection(opts?.providerFilter, opts?.expandProviderId || undefined);
      if (explicitEngine) {
        localState.agentEngineTab = explicitEngine;
        localState.agentViewMode = "detail";
      } else if (target === "agent") {
        localState.agentViewMode = "overview";
      }
      studioAndGodot.syncGodotPluginVisibility();
      setAiModalTab(target === "godot-4" && !studioAndGodot.isGodotSurfaceVisible() ? "studio" : target);
      return;
    }
    await refreshAiConfiguration();
    if (request !== aiSettingsOpenSequence) return;
    dom.selByokPreset.innerHTML = "";
    for (const p of localState.byokPresets) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.displayName;
      dom.selByokPreset.appendChild(opt);
    }

    localState.byokProfileDrafts = {};
    if (settingsState.aiSettings.byok.providerProfiles) {
      for (const [k, v] of Object.entries(settingsState.aiSettings.byok.providerProfiles)) {
        localState.byokProfileDrafts[k] = { ...v };
      }
    }
    const activeProfileKey = resolveByokProfileStorageKey(settingsState.aiSettings.byok);
    localState.byokProfileDrafts[activeProfileKey] = {
      ...localState.byokProfileDrafts[activeProfileKey],
      modelId: settingsState.aiSettings.byok.modelId,
      ...(settingsState.aiSettings.byok.baseUrl ? { baseUrl: settingsState.aiSettings.byok.baseUrl } : {}),
      ...(settingsState.aiSettings.byok.apiProtocol ? { apiProtocol: settingsState.aiSettings.byok.apiProtocol } : {}),
      ...(settingsState.aiSettings.byok.thinkingLevel ? { thinkingLevel: settingsState.aiSettings.byok.thinkingLevel } : {}),
    };

    const targetPreset: ByokPresetId =
      preferredByokPreset && localState.byokPresets.some((p) => p.id === preferredByokPreset)
        ? preferredByokPreset
        : settingsState.aiSettings.byok.presetId;
    dom.selByokPreset.value = targetPreset;
    dom.inpByokSecret.value = "";
    dom.byokTestStatus.textContent = "";
    localState.byokModelSearch = "";
    dom.inpByokModelSearch.value = "";
    byokForm.renderByokPresetFields(targetPreset, false);

    dom.chkCodexEnabled.checked = settingsState.aiSettings.codex.enabled;
    dom.chkCodexImage.checked = settingsState.aiSettings.codex.imageGenerationEnabled;
    dom.selCodexEffort.value = settingsState.aiSettings.codex.reasoningEffort ?? "";
    dom.selCodexSpeed.value = settingsState.aiSettings.codex.serviceTier ?? "";
    dom.inpCodexBinary.value = settingsState.aiSettings.codex.binaryPath ?? "";
    dom.selCodexWebSearch.value = settingsState.aiSettings.codex.webSearchMode ?? "cached";
    const projectId = projectState.snapshot?.project.projectId ?? null;
    localState.aiModalProjectId = projectId;
    localState.codexModelEdited = false;
    const projectPermissions = projectId && Object.hasOwn(settingsState.aiSettings.codex.projectPermissions, projectId)
      ? settingsState.aiSettings.codex.projectPermissions[projectId]
      : undefined;
    dom.selCodexNetwork.value = projectPermissions?.shellNetworkMode ?? "disabled";
    dom.selCodexNetwork.disabled = projectId === null;

    const cc: NonNullable<AiSettings["claudeCode"]> =
      settingsState.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
    dom.chkClaudeEnabled.checked = Boolean(cc.enabled);
    dom.selClaudePermission.value = cc.permissionMode ?? "acceptEdits";
    dom.inpClaudeBinary.value = cc.binaryPath ?? "";
    localState.claudeEffortDraft = cc.effort ?? "";
    localState.claudeModelEdited = false;
    agentsPanel.renderClaudeCodeStatusBox(cc.modelId ?? "");

    const ag = getAntigravitySettingsFrom(settingsState.aiSettings);
    dom.chkAntigravityEnabled.checked = Boolean(ag.enabled);
    dom.selAntigravityPermission.value = ag.permissionMode ?? "accept-edits";
    dom.chkAntigravitySandbox.checked = ag.sandbox !== false;
    dom.inpAntigravityBinary.value = ag.binaryPath ?? "";
    localState.antigravityEffortDraft = ag.effort ?? "";
    localState.antigravityModelEdited = false;
    agentsPanel.renderAntigravityStatusBox(ag.modelId ?? "");

    dom.inpGlobalCustomInstructions.value = settingsState.aiSettings.customInstructions ?? "";
    dom.globalInstructionsCount.textContent = `${dom.inpGlobalCustomInstructions.value.length} / 4000`;

    providersPanel.prepareForOpen(
      opts?.providerFilter ?? (target === "providers" ? "all" : undefined),
      opts?.expandProviderId ?? null,
    );

    localState.agentEngineTab = explicitEngine ?? defaultAgentSettingsTab();
    localState.agentViewMode = explicitEngine ? "detail" : "overview";
    localState.agentHydrated = true;
    localState.agentAutosaveStatus = "idle";
    localState.agentAutosaveError = "";
    autosave.resetAutosaveFlags();
    dom.aiSettingsModal.classList.add("open");
    dom.aiSettingsModal.setAttribute("aria-hidden", "false");
    agentsPanel.renderCodexStatusBox({
      modelId: settingsState.aiSettings.codex.modelId ?? "",
      allowedMcpServers: projectPermissions?.allowedMcpServers ?? [],
    });
    studioAndGodot.syncGodotPluginVisibility();
    syncStudioUiModeControls();
    setAiModalTab(target === "godot-4" && !studioAndGodot.isGodotSurfaceVisible() ? "studio" : target);
    const interaction = aiSettingsInteraction;
    const selectReadyEngine = () => {
      if (request !== aiSettingsOpenSequence || explicitEngine || interaction !== aiSettingsInteraction || isAiReady()) return;
      const engine = defaultAgentSettingsTab();
      if (engine !== localState.agentEngineTab) setAgentEngineTab(engine);
    };
    void agentsPanel.probeCodexSettings().then(selectReadyEngine);
    void agentsPanel.probeClaudeCodeSettings().then(selectReadyEngine);
    void agentsPanel.probeAntigravitySettings().then(selectReadyEngine);
  }

  function finalizeCloseAiSettingsModal(): void {
    studioAndGodot.invalidateStudioRequests();
    aiSettingsOpenSequence++;
    localState.codexProbeSequence++;
    localState.claudeProbeSequence++;
    localState.antigravityProbeSequence++;
    localState.agentHydrated = false;
    localState.aiModalProjectId = null;
    dom.aiSettingsModal.classList.remove("open");
    dom.aiSettingsModal.setAttribute("aria-hidden", "true");
    if (dom.inpByokSecret) dom.inpByokSecret.value = "";
    context.assets.refreshOpenSlotDrawer();
  }

  async function flushAndCloseAiSettingsModal(opts?: { allowForceAfterError?: boolean }): Promise<void> {
    if (!dom.aiSettingsModal.classList.contains("open") || closingSettingsModal) return;
    const hasGodotPathDiff =
      localState.aiModalTab === "godot-4" &&
      Boolean(dom.inpGodotPath) &&
      dom.inpGodotPath.value.trim() !== (settingsState.godotStatus?.configuredPath ?? "");
    const hasPendingByokSecret =
      localState.aiModalTab === "agent" &&
      localState.agentViewMode === "detail" &&
      localState.agentEngineTab === "pi-byok" &&
      Boolean(dom.inpByokSecret?.value.trim());
    const hasPendingAutosave = autosave.hasPendingAutosave();

    if (!hasGodotPathDiff && !hasPendingByokSecret && !hasPendingAutosave) {
      void autosave.flushPendingAgentAutosave();
      finalizeCloseAiSettingsModal();
      return;
    }
    if (opts?.allowForceAfterError && localState.agentAutosaveStatus === "error") {
      finalizeCloseAiSettingsModal();
      return;
    }

    closingSettingsModal = true;
    try {
      if (hasGodotPathDiff) {
        try {
          await studioAndGodot.saveGodotPath(dom.inpGodotPath.value.trim());
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          localState.agentAutosaveStatus = "error";
          localState.agentAutosaveError = "保存失败，请重试";
          autosave.updateAutosaveStatusFooter();
          shell.showToast(`保存 Godot 路径失败：${msg}`);
          return;
        }
      }
      if (hasPendingByokSecret) {
        const presetId = dom.selByokPreset.value as ByokPresetId;
        const preset = localState.byokPresets.find((p) => p.id === presetId);
        const providerId = preset?.providerId ?? presetId;
        try {
          await byokForm.persistPendingByokSecretIfPresent(providerId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          localState.agentAutosaveStatus = "error";
          localState.agentAutosaveError = "保存失败，请重试";
          autosave.updateAutosaveStatusFooter();
          shell.showToast(`保存 Key 失败：${msg}`);
          return;
        }
      }
      await autosave.flushPendingAgentAutosave();
      if (localState.agentAutosaveStatus === "error") return;
      finalizeCloseAiSettingsModal();
    } finally {
      closingSettingsModal = false;
    }
  }

  function closeAiSettingsModal(): void {
    void flushAndCloseAiSettingsModal({ allowForceAfterError: true });
  }

  function bindSettingsEntryEvents(): void {
    dom.btnWelcomeAi.addEventListener("click", () => void openAiSettingsModal());
    dom.btnWelcomeAiPill.addEventListener("click", () => void openAiSettingsModal());
    dom.btnRailAiSettings.addEventListener("click", () => void openAiSettingsModal());
    dom.btnComposerAi.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!hasAnySwitcherCandidateFrom(settingsState.aiSettings, localState)) {
        void openAiSettingsModal();
        return;
      }
      if (localState.modelSwitcherOpen) modelSwitcher.closeModelSwitcher();
      else modelSwitcher.openModelSwitcher();
    });
    dom.btnSwitcherOpenSettings.addEventListener("click", () => {
      modelSwitcher.closeModelSwitcher();
      void openAiSettingsModal("agent");
    });
    dom.btnSwitcherRefresh.addEventListener("click", () => {
      modelSwitcher.refreshAllSwitcherSources();
    });
    dom.inpSwitcherSearch.addEventListener("input", () => {
      localState.modelSwitcherSearch = dom.inpSwitcherSearch.value;
      modelSwitcher.renderModelSwitcherList();
    });
    dom.modelSwitcherPopover.addEventListener("click", (ev) => {
      ev.stopPropagation();
    });
    document.addEventListener("click", (ev) => {
      if (!localState.modelSwitcherOpen) return;
      const target = ev.target as Node | null;
      if (target && !dom.modelSwitcherPopover.contains(target) && !dom.btnComposerAi.contains(target)) {
        modelSwitcher.closeModelSwitcher();
      }
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && localState.modelSwitcherOpen) {
        modelSwitcher.closeModelSwitcher();
      }
    });
  }

  function bindEvents(): void {
    // Godot 4 Stage & Settings actions
    dom.btnOpenInGodot.addEventListener("click", () => void studioAndGodot.handleOpenProjectInGodot());
    dom.btnGodotSetup.addEventListener("click", () => void openAiSettingsModal("godot-4"));
    dom.btnGodotStageConfig.addEventListener("click", () => void openAiSettingsModal("godot-4"));
    dom.btnGodotStageInstall.addEventListener("click", () => void studioAndGodot.handleStartGodotTemplateInstall());
    dom.btnGodotStageCancel.addEventListener("click", () => void studioAndGodot.handleCancelGodotTemplateInstall());
    dom.btnGodotStageRebuild.addEventListener("click", () => {
      if (projectState.snapshot && !shell.isAnyWriteRunning()) {
        void context.projects.runBackgroundV1Bootstrap(projectState.snapshot);
      }
    });
    dom.btnGodotRecheck.addEventListener("click", () => {
      void studioAndGodot.refreshGodotStatus(dom.inpGodotPath.value.trim() || undefined);
    });
    dom.btnGodotPick.addEventListener("click", async () => {
      const picked = await desktop.pickGodotExecutable();
      if (!picked.canceled) {
        dom.inpGodotPath.value = picked.path;
        const st = await studioAndGodot.saveGodotPath(picked.path);
        if (!st) return;
        shell.showToast(st.found ? `已关联 Godot ${st.version ?? ""}` : "已保存路径，但未检测到有效 Godot 4");
      }
    });
    dom.btnGodotSavePath.addEventListener("click", async () => {
      try {
        const st = await studioAndGodot.saveGodotPath(dom.inpGodotPath.value.trim());
        if (!st) return;
        shell.showToast(st.found ? `已应用 Godot ${st.version ?? ""}` : "已更新路径配置");
      } catch (err) {
        shell.showToast(`保存 Godot 路径失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
    dom.btnGodotInstallTpl.addEventListener("click", () => void studioAndGodot.handleStartGodotTemplateInstall());
    dom.btnGodotCancelTpl.addEventListener("click", () => void studioAndGodot.handleCancelGodotTemplateInstall());

    // Dual-engine AI settings modal events
    dom.btnCloseAiModal.addEventListener("click", () => closeAiSettingsModal());
    dom.btnAiCancel.addEventListener("click", () => closeAiSettingsModal());
    dom.aiSettingsModal.addEventListener("click", (e) => {
      if (e.target === dom.aiSettingsModal) closeAiSettingsModal();
    });
    dom.aiSettingsModal.addEventListener("input", () => { aiSettingsInteraction++; }, { capture: true });
    for (const tabBtn of dom.aiModalTabs.querySelectorAll<HTMLButtonElement>(".modal-tab")) {
      tabBtn.addEventListener("click", () => {
        aiSettingsInteraction++;
        const tab = tabBtn.dataset.settingsTab as SettingsModalTab | undefined;
        if (tab) setAiModalTab(tab);
      });
    }
    for (const engineBtn of dom.agentEngineTabs.querySelectorAll<HTMLButtonElement>("[data-agent-engine]")) {
      engineBtn.addEventListener("click", () => {
        aiSettingsInteraction++;
        const engine = engineBtn.dataset.agentEngine as AiEngineMode | undefined;
        if (engine) openAgentDetail(engine);
      });
    }
    document.getElementById("btn-agent-detail-back")?.addEventListener("click", () => {
      aiSettingsInteraction++;
      openAgentOverview();
    });
    document.getElementById("btn-agent-set-default")?.addEventListener("click", () => {
      aiSettingsInteraction++;
      void agentsPanel.setDefaultConversationEngine(localState.agentEngineTab);
    });
    providersPanel.bindEvents();

    // BYOK form events
    dom.selByokPreset.addEventListener("change", () => {
      dom.byokTestStatus.textContent = "";
      localState.byokModelSearch = "";
      dom.inpByokModelSearch.value = "";
      const presetId = dom.selByokPreset.value as ByokPresetId;
      byokForm.renderByokPresetFields(presetId, false);
      void byokForm.loadByokModelsForPreset(presetId, { forceRefresh: false });
    });
    dom.inpByokModelSearch.addEventListener("input", () => {
      localState.byokModelSearch = dom.inpByokModelSearch.value;
      byokForm.renderByokModelPicker(dom.selByokPreset.value as ByokPresetId);
    });
    dom.inpByokSecret.addEventListener("input", () => {
      dom.btnByokSaveFetch.classList.toggle("hidden", dom.inpByokSecret.value.trim().length === 0);
    });
    dom.btnByokSaveFetch.addEventListener("click", async () => {
      const presetId = dom.selByokPreset.value as ByokPresetId;
      const preset = localState.byokPresets.find((p) => p.id === presetId);
      const providerId = preset?.providerId ?? presetId;
      try {
        const saved = await byokForm.persistPendingByokSecretIfPresent(providerId);
        if (saved) {
          dom.byokTestStatus.textContent = "已保存 Key（待测试）";
          byokForm.syncByokFeedbackVisibility();
          if (!isAiReady()) {
            await autosave.persistAgentSettingsNow({ overrideActiveEngine: "pi-byok", promoteSelectedByok: true, refreshCaps: true });
          } else {
            agentsPanel.renderAgentOverviewList();
            agentsPanel.syncAgentDetailHeader();
          }
          shell.showToast(`已加密保存 ${preset?.displayName ?? providerId} API Key，正在拉取可用模型…`);
        }
        const res = await byokForm.loadByokModelsForPreset(presetId, { forceRefresh: true });
        if (res && res.source === "live") {
          shell.showToast(`已在线拉取 ${res.models.length} 个可用模型`);
        }
      } catch (err) {
        shell.showToast(`保存 Key 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
    dom.btnByokRefreshModels.addEventListener("click", async () => {
      const presetId = dom.selByokPreset.value as ByokPresetId;
      const preset = localState.byokPresets.find((p) => p.id === presetId);
      const providerId = preset?.providerId ?? presetId;
      try {
        await byokForm.persistPendingByokSecretIfPresent(providerId);
        const res = await byokForm.loadByokModelsForPreset(presetId, { forceRefresh: true });
        if (res?.source === "live") {
          shell.showToast(`已同步 ${res.models.length} 个在线模型`);
        } else if (res?.warning) {
          shell.showToast(res.warning, 3600);
        }
      } catch (err) {
        shell.showToast(`刷新模型列表失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
    dom.btnByokDeleteKey.addEventListener("click", async () => {
      const preset = localState.byokPresets.find((p) => p.id === dom.selByokPreset.value);
      const providerId = preset?.providerId ?? dom.selByokPreset.value;
      try {
        const res = await desktop.deleteProviderSecret({ providerId });
        localState.configuredProviders = res.configuredProviders;
        localState.byokModelsByPreset.delete(dom.selByokPreset.value as ByokPresetId);
        byokForm.renderByokPresetFields(dom.selByokPreset.value as ByokPresetId, true);
        void byokForm.loadByokModelsForPreset(dom.selByokPreset.value as ByokPresetId, { forceRefresh: true });
        await refreshMediaCapabilities();
        updateAiFooterChrome();
        agentsPanel.renderAgentOverviewList();
        agentsPanel.syncAgentDetailHeader();
        shell.showToast(`已清除 ${providerId} API Key`);
      } catch (err) {
        shell.showToast(`清除 Key 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
    dom.btnByokTest.addEventListener("click", async () => {
      const presetId = dom.selByokPreset.value as ByokPresetId;
      const preset = localState.byokPresets.find((p) => p.id === presetId);
      const providerId = preset?.providerId ?? presetId;
      const isCustom = presetId === "custom-openai";
      dom.byokTestStatus.textContent = "正在保存 Key 并测试连接…";
      byokForm.syncByokFeedbackVisibility();
      try {
        const savedKey = await byokForm.persistPendingByokSecretIfPresent(providerId);
        if (savedKey) {
          void byokForm.loadByokModelsForPreset(presetId, { forceRefresh: true });
        }
        const res = await desktop.testByokConnection({
          presetId,
          providerId,
          modelId: dom.inpByokModel.value.trim() || preset?.defaultModelId || "gpt-6.1-sol",
          ...(isCustom && dom.inpByokBaseUrl.value.trim() ? { baseUrl: dom.inpByokBaseUrl.value.trim() } : {}),
          ...(isCustom && dom.selByokProtocol.value
            ? { apiProtocol: dom.selByokProtocol.value as ByokApiProtocol }
            : preset?.defaultApiProtocol
              ? { apiProtocol: preset.defaultApiProtocol }
              : {}),
        });
        dom.byokTestStatus.textContent = res.ok
          ? `连接成功（${res.latencyMs}ms）`
          : `连接失败：${res.errorMessage ?? "请检查 API Key 或网络"}`;
        byokForm.syncByokFeedbackVisibility();
      } catch (err) {
        dom.byokTestStatus.textContent = `测试异常：${err instanceof Error ? err.message : String(err)}`;
        byokForm.syncByokFeedbackVisibility();
      }
    });

    // Immediate auto-save bindings for ALL Agent controls
    dom.chkCodexEnabled.addEventListener("change", () => {
      const enabled = dom.chkCodexEnabled.checked;
      autosave.triggerImmediateAgentAutosave({
        ...(enabled && !isAiReady() ? { overrideActiveEngine: "codex-cli" } : {}),
        refreshCaps: true,
        toast: enabled ? "已启用本机 Codex CLI" : "已停用本机 Codex CLI",
      });
    });
    dom.chkCodexImage.addEventListener("change", () => {
      autosave.triggerImmediateAgentAutosave({ refreshCaps: true });
    });
    dom.selCodexModel.addEventListener("change", () => {
      localState.codexModelEdited = true;
      autosave.triggerImmediateAgentAutosave();
    });
    dom.selCodexEffort.addEventListener("change", () => autosave.triggerImmediateAgentAutosave());
    dom.selCodexSpeed.addEventListener("change", () => autosave.triggerImmediateAgentAutosave());
    dom.selCodexWebSearch.addEventListener("change", () => autosave.triggerImmediateAgentAutosave());
    dom.selCodexNetwork.addEventListener("change", () => autosave.triggerImmediateAgentAutosave());
    dom.codexMcpList.addEventListener("change", (ev) => {
      if ((ev.target as HTMLElement | null)?.tagName === "INPUT") {
        autosave.triggerImmediateAgentAutosave();
      }
    });
    dom.inpCodexBinary.addEventListener("input", () => autosave.scheduleDebouncedAgentAutosave(450));
    dom.inpCodexBinary.addEventListener("blur", () => void autosave.flushPendingAgentAutosave());
    dom.btnCodexRecheck.addEventListener("click", () => void agentsPanel.probeCodexSettings(true));

    dom.chkClaudeEnabled.addEventListener("change", () => {
      const enabled = dom.chkClaudeEnabled.checked;
      autosave.triggerImmediateAgentAutosave({
        ...(enabled && !isAiReady() ? { overrideActiveEngine: "claude-code" } : {}),
        refreshCaps: true,
        toast: enabled ? "已启用本机 Claude Code CLI" : "已停用本机 Claude Code CLI",
      });
    });
    dom.selClaudeModel.addEventListener("change", () => {
      localState.claudeModelEdited = true;
      autosave.triggerImmediateAgentAutosave();
    });
    dom.selClaudePermission.addEventListener("change", () => autosave.triggerImmediateAgentAutosave());
    dom.inpClaudeBinary.addEventListener("input", () => autosave.scheduleDebouncedAgentAutosave(450));
    dom.inpClaudeBinary.addEventListener("blur", () => void autosave.flushPendingAgentAutosave());
    dom.btnClaudeRecheck.addEventListener("click", () => void agentsPanel.probeClaudeCodeSettings(true));
    for (const pill of dom.claudeEffortPills.querySelectorAll<HTMLButtonElement>("[data-claude-effort]")) {
      pill.addEventListener("click", () => {
        const val = (pill.dataset.claudeEffort ?? "") as "" | ClaudeCodeEffort;
        localState.claudeEffortDraft = val;
        agentsPanel.renderClaudeEffortPills();
        autosave.triggerImmediateAgentAutosave();
      });
    }

    dom.chkAntigravityEnabled.addEventListener("change", () => {
      const enabled = dom.chkAntigravityEnabled.checked;
      autosave.triggerImmediateAgentAutosave({
        ...(enabled && !isAiReady() ? { overrideActiveEngine: "acp-cli" } : {}),
        refreshCaps: true,
        toast: enabled ? "已启用本机 Antigravity CLI" : "已停用本机 Antigravity CLI",
      });
    });
    dom.selAntigravityModel.addEventListener("change", () => {
      localState.antigravityModelEdited = true;
      agentsPanel.renderAntigravityEffortPills();
      autosave.triggerImmediateAgentAutosave();
    });
    dom.selAntigravityPermission.addEventListener("change", () => autosave.triggerImmediateAgentAutosave());
    dom.chkAntigravitySandbox.addEventListener("change", () => autosave.triggerImmediateAgentAutosave());
    dom.inpAntigravityBinary.addEventListener("input", () => autosave.scheduleDebouncedAgentAutosave(450));
    dom.inpAntigravityBinary.addEventListener("blur", () => void autosave.flushPendingAgentAutosave());
    dom.btnAntigravityRecheck.addEventListener("click", () => void agentsPanel.probeAntigravitySettings(true));

    dom.selByokThinking.addEventListener("change", () => autosave.triggerImmediateAgentAutosave());
    dom.selByokProtocol.addEventListener("change", () => autosave.triggerImmediateAgentAutosave());
    dom.inpByokBaseUrl.addEventListener("input", () => autosave.scheduleDebouncedAgentAutosave(450));
    dom.inpByokBaseUrl.addEventListener("blur", () => void autosave.flushPendingAgentAutosave());

    dom.inpGlobalCustomInstructions.addEventListener("input", () => {
      dom.globalInstructionsCount.textContent = `${dom.inpGlobalCustomInstructions.value.length} / 4000`;
      autosave.scheduleDebouncedAgentAutosave(450);
    });
    dom.inpGlobalCustomInstructions.addEventListener("blur", () => void autosave.flushPendingAgentAutosave());
    dom.btnSaveGlobalInstructions.addEventListener("click", () => {
      void autosave.persistAgentSettingsNow({ toast: "已保存全局创作指令" });
    });

    // Unified exit: #btn-close-ai-modal (×) and #btn-ai-save-apply (完成) share the exact same flush + close path
    dom.btnAiSaveApply.addEventListener("click", () => {
      void flushAndCloseAiSettingsModal({ allowForceAfterError: true });
    });
    dom.btnCopyMcpClaude.addEventListener("click", () =>
      void shell.copyTextWithToast(dom.mcpClaudePre.textContent ?? "", "Claude Code MCP 命令"),
    );
    dom.btnCopyMcpCodex.addEventListener("click", () =>
      void shell.copyTextWithToast(dom.mcpCodexPre.textContent ?? "", "Codex CLI MCP 命令"),
    );
    dom.btnCopyMcpJson.addEventListener("click", () =>
      void shell.copyTextWithToast(dom.mcpJsonPre.textContent ?? "", "mcp.json 配置"),
    );
    dom.btnExportDiagnosticsZip.addEventListener("click", () => void studioAndGodot.handleExportDiagnosticsZip());
    dom.selStudioLocale.addEventListener("change", () => {
      const next = dom.selStudioLocale.value === "en-US" ? "en-US" : "zh-CN";
      setLocale(next);
      shell.showToast(i18n.t("studio.localeChanged"));
    });
    dom.chkGameServicesOptIn.addEventListener("change", () => void studioAndGodot.handleToggleGameServicesOptIn());
    dom.chkPluginGodot4?.addEventListener("change", () => void studioAndGodot.handleToggleGodotPlugin());
    dom.btnRefreshPlugins.addEventListener("click", () => void studioAndGodot.refreshInstalledPluginsUi());
    dom.btnCheckAppUpdates.addEventListener("click", () => void studioAndGodot.handleCheckForAppUpdates());
    const chkStudioDevMode = document.getElementById("chk-studio-dev-mode") as HTMLInputElement | null;
    chkStudioDevMode?.addEventListener("change", () => {
      setUiModeFromSettings(chkStudioDevMode.checked ? "developer" : "creator");
    });
    document.getElementById("btn-studio-ui-mode-toggle")?.addEventListener("click", () => {
      const isDev = (context.uiMode?.getMode() ?? document.documentElement?.dataset?.uiMode) === "developer";
      setUiModeFromSettings(isDev ? "creator" : "developer");
    });
    context.uiMode?.subscribe(() => {
      syncStudioUiModeControls();
    });
    syncStudioUiModeControls();
  }

  return {
    applySavedLocale,
    bindEvents,
    bindSettingsEntryEvents,
    closeAiSettingsModal,
    flushPendingAgentAutosave: autosave.flushPendingAgentAutosave,
    getEffectiveMediaCapabilities,
    getLocale: () => i18n.getLocale(),
    handleToggleGodotPlugin: studioAndGodot.handleToggleGodotPlugin,
    isAiReady,
    isGodotPluginEnabled: studioAndGodot.isGodotPluginEnabled,
    isGodotSurfaceVisible: studioAndGodot.isGodotSurfaceVisible,
    openAiSettingsModal,
    refreshAiConfiguration,
    refreshEnginePlugins: studioAndGodot.refreshEnginePlugins,
    refreshOnboardingCapabilities: studioAndGodot.refreshOnboardingCapabilities,
    syncGodotPluginVisibility: studioAndGodot.syncGodotPluginVisibility,
    refreshGameServicesUi: studioAndGodot.refreshGameServicesUi,
    refreshStudioForProject: studioAndGodot.refreshStudioForProject,
    refreshGodotStatus: studioAndGodot.refreshGodotStatus,
    refreshInstalledPluginsUi: studioAndGodot.refreshInstalledPluginsUi,
    renderGodotUi: studioAndGodot.renderGodotUi,
    setLocale,
    subscribeLocale: (listener: (locale: WorkbenchLocale) => void) => i18n.subscribe(listener),
    stopGodotInstallPolling: studioAndGodot.stopGodotInstallPolling,
    t: (key: I18nKey, params?: I18nParams) => i18n.t(key, params),
    updateAiFooterChrome,
  };
}
