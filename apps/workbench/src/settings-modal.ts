import {
  DEFAULT_ACP_AGENT_SETTINGS,
  DEFAULT_ACP_SETTINGS,
  DEFAULT_CLAUDE_CODE_SETTINGS,
  meetsGodotMinimumVersion,
  minimumGodotVersionForTemplate,
  type AcpAgentSettings,
  type AcpDiscoveryStatus,
  type AcpPermissionMode,
  type AiEngineMode,
  type AiSettings,
  type ByokApiProtocol,
  type ByokPresetId,
  type ByokProviderProfile,
  type ByokThinkingLevel,
  type ClaudeCodeDiscoveryStatus,
  type ClaudeCodeEffort,
  type ClaudeCodePermissionMode,
  type CodexDiscoveryStatus,
  type CustomProviderConfig,
  type MediaCapabilitiesStatus,
} from "@pressmake/protocol";
import {
  buildFallbackMediaCapabilities,
  DEFAULT_AI_SETTINGS,
  isAiReadyForSettings,
  isLoopbackBaseUrl,
  resolveByokProfileForPreset,
  resolveByokProfileStorageKey,
  type ProviderCapabilityFilter,
} from "./ai-config.js";
import type { WorkbenchAppContext } from "./app-context.js";
import { el } from "./dom.js";
import { createGodotStatusRequestGate } from "./godot-status.js";
import {
  DEFAULT_WORKBENCH_LOCALE,
  createWorkbenchI18n,
  type I18nKey,
  type I18nParams,
  type WorkbenchLocale,
  setLocalizedText,
} from "./i18n.js";
import { createProvidersPanel } from "./providers-panel.js";
import { engineDisplayName, formatBytes, formatCompactTokens, isBlankUninitializedProject } from "./state.js";
import type {
  ByokModelCatalogItem,
  ByokModelDiscoveryResult,
  ByokPresetDefinition,
  GodotEnvironmentStatus,
  GodotTemplateInstallStatus,
  OnboardingCapabilitiesResponse,
} from "./types.js";
import type { UiModeController } from "./ui-mode.js";
import { buildMcpSetupSnippets } from "./workshop-helpers.js";

export const GODOT_PLUGIN_STORAGE_KEY = "pressmake.plugin.godot-4";

export interface WelcomeOnboardingPillInput {
  aiReady: boolean;
  activeModelSummary?: string;
  capabilities?: OnboardingCapabilitiesResponse | null;
  localCodexSignedIn?: boolean;
  localClaudeSignedIn?: boolean;
  localAntigravitySignedIn?: boolean;
}

export interface WelcomeOnboardingPillDisplay {
  ready: boolean;
  dotClass: "status-dot" | "status-dot amber";
  text: string;
  title: string;
}

export function formatWelcomeOnboardingPill(
  input: WelcomeOnboardingPillInput,
): WelcomeOnboardingPillDisplay {
  const caps = input.capabilities ?? null;
  const ready = Boolean(input.aiReady || caps?.aiReady);
  if (ready) {
    const summary = input.activeModelSummary?.trim();
    return {
      ready: true,
      dotClass: "status-dot",
      text: "AI 已就绪 · 本地 3D 管线开箱即用",
      title: summary
        ? `已连接 ${summary} · 本地 3D 管线开箱即用（点击查看或切换引擎）`
        : "AI 已就绪 · 本地 3D 管线开箱即用（点击查看或切换引擎）",
    };
  }
  const hasLocalOrManaged =
    (caps?.detectedLocalAgents?.length ?? 0) > 0 ||
    Boolean(caps?.managedCloudConfigured) ||
    Boolean(input.localCodexSignedIn) ||
    Boolean(input.localClaudeSignedIn) ||
    Boolean(input.localAntigravitySignedIn);
  if (hasLocalOrManaged) {
    return {
      ready: false,
      dotClass: "status-dot amber",
      text: "⚡ 检测到本机 AI / 云端引擎 · 一键连接",
      title: "检测到可用本机 CLI 或云端引擎，点击一键连接即可开始创作",
    };
  }
  return {
    ready: false,
    dotClass: "status-dot amber",
    text: "🔗 1 步连接 AI 开始创作",
    title: "点击 1 步连接 AI 引擎开始创作游戏",
  };
}

export type SettingsModalTab = "agent" | "providers" | "godot-4" | "mcp" | "diagnostics" | "studio";

export type LegacySettingsModalTarget = SettingsModalTab | AiEngineMode;

type SettingsModalContext = Pick<WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "preview" | "projects" | "shell" | "stage" | "state" | "turns"
> & {
  readonly uiMode?: UiModeController;
};

export function createSettingsModal(context: SettingsModalContext) {
  const { dom, desktop, stage, shell, state } = context;

  const {
    settings: settingsState,
    project: projectState,
    turn: turnState,
    shell: shellState,
  } = state;

  const localState = {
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

  const studioText = (node: HTMLElement, key?: I18nKey, params?: I18nParams) => setLocalizedText(node, i18n.t, key, params);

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

  function readStoredGodotPluginEnabled(): boolean {
    try {
      return globalThis.localStorage?.getItem(GODOT_PLUGIN_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  }

  function writeStoredGodotPluginEnabled(enabled: boolean): void {
    try {
      globalThis.localStorage?.setItem(GODOT_PLUGIN_STORAGE_KEY, enabled ? "1" : "0");
    } catch {
      // Ignore storage errors in restricted environments.
    }
  }

  settingsState.godotPluginEnabled = readStoredGodotPluginEnabled();

  function isGodotPluginEnabled(): boolean {
    return Boolean(settingsState.godotPluginEnabled);
  }

  function isGodotSurfaceVisible(): boolean {
    return Boolean(settingsState.godotPluginEnabled || projectState.snapshot?.project.engineId === "godot-4");
  }

  function syncGodotPluginVisibility(): void {
    const visible = isGodotSurfaceVisible();
    const enabled = isGodotPluginEnabled();
    const godotTabBtn = dom.aiModalTabs?.querySelector<HTMLButtonElement>('[data-settings-tab="godot-4"]');
    if (godotTabBtn) {
      godotTabBtn.classList.toggle("hidden", !visible);
    }
    dom.aiNavGroupLocalEngines?.classList.toggle("hidden", !visible);
    dom.aiNavDividerLocalEngines?.classList.toggle("hidden", !visible);
    if (dom.chkPluginGodot4) {
      dom.chkPluginGodot4.checked = enabled;
      dom.chkPluginGodot4.disabled = localState.godotPluginBusy;
    }
    if (dom.pluginGodot4Badge) {
      studioText(dom.pluginGodot4Badge, enabled ? "studio.pluginEnabled" : "studio.pluginDisabled");
      dom.pluginGodot4Badge.classList.toggle("is-ready", enabled);
    }
    if (!visible && localState.aiModalTab === "godot-4") {
      setAiModalTab("studio");
    }
  }

  async function refreshEnginePlugins(): Promise<void> {
    let enabled = readStoredGodotPluginEnabled();
    if (typeof desktop.getEnginePlugins === "function") {
      try {
        const res = await desktop.getEnginePlugins();
        settingsState.enginePlugins = Array.isArray(res.plugins) ? res.plugins : [];
        const fromHost =
          (Array.isArray(res.enabledPlugins) && res.enabledPlugins.includes("godot-4")) ||
          settingsState.enginePlugins.some((p) => (p.id === "godot-4" || p.engineId === "godot-4") && p.enabled);
        enabled = fromHost;
        writeStoredGodotPluginEnabled(enabled);
      } catch {
        // Fall back to stored preference.
      }
    }
    settingsState.godotPluginEnabled = enabled;
    syncGodotPluginVisibility();
  }

  async function handleToggleGodotPlugin(): Promise<void> {
    if (localState.godotPluginBusy || !dom.chkPluginGodot4) return;
    const targetEnabled = dom.chkPluginGodot4.checked;
    const previousEnabled = settingsState.godotPluginEnabled;
    localState.godotPluginBusy = true;
    dom.chkPluginGodot4.disabled = true;
    try {
      if (typeof desktop.setEnginePluginEnabled === "function") {
        const res = await desktop.setEnginePluginEnabled({ pluginId: "godot-4", enabled: targetEnabled });
        settingsState.enginePlugins = Array.isArray(res.plugins) ? res.plugins : settingsState.enginePlugins;
        const synced =
          (Array.isArray(res.enabledPlugins) && res.enabledPlugins.includes("godot-4")) ||
          settingsState.enginePlugins.some((p) => (p.id === "godot-4" || p.engineId === "godot-4") && p.enabled);
        settingsState.godotPluginEnabled = synced;
      } else {
        settingsState.godotPluginEnabled = targetEnabled;
      }
      writeStoredGodotPluginEnabled(settingsState.godotPluginEnabled);
      localState.godotPluginBusy = false;
      syncGodotPluginVisibility();
      context.projects.updateWelcomeTemplateCount?.();
      context.projects.renderWelcomeRemixGallery?.();
      shell.updateStatusChrome();
      shell.showToast(
        settingsState.godotPluginEnabled ? "已启用 Godot 4 原生引擎插件" : "已关闭 Godot 4 原生引擎插件",
      );
    } catch (err) {
      settingsState.godotPluginEnabled = previousEnabled;
      localState.godotPluginBusy = false;
      syncGodotPluginVisibility();
      shell.showToast(`切换 Godot 4 插件失败：${err instanceof Error ? err.message : String(err)}`, 4000);
    }
  }

  async function refreshOnboardingCapabilities(): Promise<void> {
    if (typeof desktop.getOnboardingCapabilities !== "function") {
      updateAiFooterChrome();
      return;
    }
    try {
      settingsState.onboardingCapabilities = await desktop.getOnboardingCapabilities();
    } catch {
      // Preserve graceful local fallback if desktop bridge doesn't expose onboarding capabilities.
    }
    updateAiFooterChrome();
  }

  function createStudioKvRow(label: I18nKey, value: string, copy = false): HTMLDivElement {
    const row = document.createElement("div");
    row.className = "studio-kv-row";
    const textWrap = document.createElement("span");
    textWrap.className = "export-check-msg";
    const name = document.createElement("span");
    studioText(name, label);
    textWrap.append(name, ` · ${value}`);
    row.appendChild(textWrap);
    if (copy) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "outline-btn";
      studioText(btn, "studio.copy");
      btn.addEventListener("click", () => void shell.copyTextWithToast(value, i18n.t(label)));
      row.appendChild(btn);
    }
    return row;
  }

  const studioSequences = { gameServices: 0, plugins: 0 };
  function studioPanelOpen(): boolean {
    return dom.aiSettingsModal.classList.contains("open") && localState.aiModalTab === "studio";
  }

  function beginStudioRequest(section: keyof typeof studioSequences): () => boolean {
    const seq = ++studioSequences[section];
    const sessionId = projectState.snapshot?.projectSessionId;
    return () => seq === studioSequences[section] &&
      sessionId === projectState.snapshot?.projectSessionId && studioPanelOpen();
  }

  function invalidateStudioRequests(): void {
    studioSequences.gameServices++;
    studioSequences.plugins++;
    localState.gameServicesBusy = false;
    localState.pluginsBusy = false;
    dom.btnRefreshPlugins.disabled = false;
  }

  function refreshStudioForProject(): void {
    invalidateStudioRequests();
    renderGameServicesReadout(null);
    dom.pluginsInstalledList.replaceChildren();
    studioText(dom.pluginsCountBadge, "studio.pluginsLoaded", { count: 0 });
    dom.pluginsCountBadge.classList.remove("is-ready");
    studioText(dom.pluginsStatusHint);
    if (studioPanelOpen()) {
      void refreshGameServicesUi();
      void refreshInstalledPluginsUi();
    }
  }

  function renderGameServicesReadout(
    cfg: { enabled: boolean; origin: string | null; wsUrl: string | null; httpUrl: string | null } | null,
    note?: { key: I18nKey; params?: I18nParams },
  ): void {
    const hasProject = Boolean(projectState.snapshot);
    dom.chkGameServicesOptIn.disabled = !hasProject || localState.gameServicesBusy;
    if (!hasProject) {
      dom.chkGameServicesOptIn.checked = false;
      studioText(dom.gameServicesStatusBadge, "studio.noProject");
      dom.gameServicesStatusBadge.classList.remove("is-ready");
      const msg = document.createElement("p");
      msg.className = "agent-muted";
      studioText(msg, note?.key ?? "studio.openProject", note?.params);
      dom.gameServicesDetail.replaceChildren(msg);
      return;
    }
    const enabled = Boolean(cfg?.enabled);
    dom.chkGameServicesOptIn.checked = enabled;
    studioText(dom.gameServicesStatusBadge, enabled ? "studio.gameOn" : "studio.gameOff");
    dom.gameServicesStatusBadge.classList.toggle("is-ready", enabled);
    if (!enabled) {
      const msg = document.createElement("p");
      msg.className = "agent-muted";
      studioText(msg, note?.key ?? "studio.gameOffHint", note?.params);
      dom.gameServicesDetail.replaceChildren(msg);
      return;
    }
    const rows: HTMLElement[] = [];
    if (cfg?.httpUrl) rows.push(createStudioKvRow("studio.gameHttp", cfg.httpUrl, true));
    if (cfg?.wsUrl) rows.push(createStudioKvRow("studio.gameWs", cfg.wsUrl, true));
    if (cfg?.origin && cfg.origin !== cfg.httpUrl) {
      rows.push(createStudioKvRow("studio.gameOrigin", cfg.origin));
    }
    if (rows.length === 0) {
      const msg = document.createElement("p");
      msg.className = "agent-muted";
      studioText(msg, "studio.gameReady");
      rows.push(msg);
    }
    dom.gameServicesDetail.replaceChildren(...rows);
  }

  async function refreshGameServicesUi(): Promise<void> {
    if (localState.gameServicesBusy) return;
    const current = beginStudioRequest("gameServices");
    const snap = projectState.snapshot;
    if (!snap) {
      renderGameServicesReadout(null);
      return;
    }
    if (typeof desktop.getGameServicesConfig !== "function") {
      renderGameServicesReadout(null, { key: "studio.gameUnavailable" });
      dom.chkGameServicesOptIn.disabled = true;
      return;
    }
    const sessionId = snap.projectSessionId;
    try {
      const cfg = await desktop.getGameServicesConfig({
        projectId: snap.project.projectId,
        projectSessionId: sessionId,
      });
      if (!current()) return;
      renderGameServicesReadout(cfg);
    } catch (err) {
      if (!current()) return;
      renderGameServicesReadout(null, { key: "studio.gameReadError", params: { error: String(err) } });
    }
  }

  async function handleToggleGameServicesOptIn(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || localState.gameServicesBusy) return;
    if (typeof desktop.setGameServicesOptIn !== "function") {
      dom.chkGameServicesOptIn.checked = false;
      shell.showToast(i18n.t("studio.gameUnavailable"));
      return;
    }
    const current = beginStudioRequest("gameServices");
    const targetEnabled = dom.chkGameServicesOptIn.checked;
    const sessionId = snap.projectSessionId;
    localState.gameServicesBusy = true;
    dom.chkGameServicesOptIn.disabled = true;
    try {
      const res = await desktop.setGameServicesOptIn({
        projectId: snap.project.projectId,
        projectSessionId: sessionId,
        enabled: targetEnabled,
      });
      if (!current()) return;
      localState.gameServicesBusy = false;
      renderGameServicesReadout(res);
      void context.preview.reloadActivePreview(sessionId).catch(() => {
        if (current()) shell.showToast(i18n.t("studio.gameReloadFailed"));
      });
      shell.showToast(i18n.t(res.enabled ? "studio.gameEnableToast" : "studio.gameDisableToast"));
    } catch (err) {
      if (!current()) return;
      dom.chkGameServicesOptIn.checked = !targetEnabled;
      const msg = err instanceof Error ? err.message : String(err);
      renderGameServicesReadout(null, { key: "studio.gameToggleError", params: { error: msg } });
      shell.showToast(i18n.t("studio.gameToggleError", { error: msg }), 4000);
    } finally {
      if (current()) {
        localState.gameServicesBusy = false;
        dom.chkGameServicesOptIn.disabled = !projectState.snapshot;
      }
    }
  }

  async function refreshInstalledPluginsUi(): Promise<void> {
    if (!studioPanelOpen()) return;
    const current = beginStudioRequest("plugins");
    if (typeof desktop.listInstalledPlugins !== "function") {
      studioText(dom.pluginsStatusHint, "studio.pluginsUnavailable");
      dom.pluginsInstalledList.replaceChildren();
      return;
    }
    localState.pluginsBusy = true;
    dom.btnRefreshPlugins.disabled = true;
    studioText(dom.pluginsStatusHint, "studio.pluginsScanning");
    try {
      const snap = projectState.snapshot;
      const res = await desktop.listInstalledPlugins(
        snap ? { projectId: snap.project.projectId, projectSessionId: snap.projectSessionId } : undefined,
      );
      if (!current()) return;
      studioText(dom.pluginsCountBadge, "studio.pluginsLoaded", { count: res.plugins.length });
      dom.pluginsCountBadge.classList.toggle("is-ready", res.plugins.length > 0);
      studioText(dom.pluginsStatusHint, res.issues.length ? "studio.pluginsIssues" : "studio.pluginsFound",
        { count: res.plugins.length, issues: res.issues.length });
      const nodes: HTMLElement[] = [];
      for (const plugin of res.plugins) {
        const card = document.createElement("div");
        card.className = "plugin-card-item";
        const head = document.createElement("div");
        head.className = "plugin-card-head";
        const title = document.createElement("strong");
        title.textContent = `${plugin.manifest.name} (v${plugin.manifest.version})`;
        const idBadge = document.createElement("span");
        idBadge.className = "secret-badge";
        idBadge.textContent = plugin.manifest.id;
        head.append(title, idBadge);
        card.appendChild(head);

        if (plugin.manifest.description) {
          const desc = document.createElement("span");
          desc.className = "agent-muted";
          desc.textContent = plugin.manifest.description;
          card.appendChild(desc);
        }

        const permsRow = document.createElement("div");
        permsRow.className = "plugin-perm-row";
        const perms = plugin.manifest.permissions.length > 0 ? plugin.manifest.permissions : ["read-only"];
        for (const perm of perms) {
          const pill = document.createElement("span");
          pill.className = "plugin-perm-pill";
          if (perm === "read-only") studioText(pill, "studio.pluginReadonly");
          else pill.textContent = perm;
          permsRow.appendChild(pill);
        }
        card.appendChild(permsRow);

        const dirEl = document.createElement("span");
        dirEl.className = "agent-muted";
        dirEl.textContent = plugin.pluginDir;
        card.appendChild(dirEl);
        nodes.push(card);
      }

      for (const issue of res.issues) {
        const row = document.createElement("div");
        row.className = "export-check-row";
        const badge = document.createElement("span");
        badge.className = "export-check-badge is-warn";
        badge.textContent = issue.code;
        const msg = document.createElement("span");
        msg.className = "export-check-msg";
        msg.textContent = `${issue.message}（${issue.pluginDir ?? issue.rootDir}）`;
        row.append(badge, msg);
        nodes.push(row);
      }

      if (nodes.length === 0) {
        const empty = document.createElement("p");
        empty.className = "agent-muted";
        studioText(empty, "studio.pluginsNone");
        nodes.push(empty);
      }
      dom.pluginsInstalledList.replaceChildren(...nodes);
    } catch (err) {
      if (!current()) return;
      const msg = err instanceof Error ? err.message : String(err);
      studioText(dom.pluginsStatusHint, "studio.pluginsError", { error: msg });
      const errRow = document.createElement("p");
      errRow.className = "agent-muted";
      errRow.textContent = msg;
      dom.pluginsInstalledList.replaceChildren(errRow);
    } finally {
      if (current()) {
        localState.pluginsBusy = false;
        dom.btnRefreshPlugins.disabled = false;
      }
    }
  }

  async function handleCheckForAppUpdates(): Promise<void> {
    if (localState.updateCheckBusy) return;
    if (typeof desktop.checkForAppUpdates !== "function") {
      studioText(dom.appUpdateStatus, "studio.updatesUnavailable");
      return;
    }
    localState.updateCheckBusy = true;
    dom.btnCheckAppUpdates.disabled = true;
    studioText(dom.appUpdateStatus, "studio.updatesChecking");
    try {
      const res = await desktop.checkForAppUpdates({ forceRefresh: true });
      dom.appUpdateVersionBadge.textContent = `v${res.currentVersion}`;
      const headline = `studio.${res.status}` as const;
      const version = { version: res.latestVersion ?? "" };
      studioText(dom.appUpdateStatus, headline, version);

      const box = document.createElement("div");
      box.className = "export-summary-banner";
      const strong = document.createElement("strong");
      studioText(strong, headline, version);
      const verLine = document.createElement("span");
      verLine.className = "agent-muted";
      studioText(verLine, res.latestVersion ? "studio.updateVersions" : "studio.updateCurrent",
        { current: res.currentVersion, latest: res.latestVersion ?? "" });
      box.append(strong, verLine);
      if (res.message) {
        const noteLine = document.createElement("span");
        noteLine.className = "agent-muted";
        noteLine.textContent = res.message;
        box.appendChild(noteLine);
      }
      if (res.checkedAt) {
        const tsLine = document.createElement("span");
        tsLine.className = "agent-muted";
        studioText(tsLine, "studio.updateTime", { timestamp: res.checkedAt });
        box.appendChild(tsLine);
      }
      if (res.releaseUrl && /^https:\/\//i.test(res.releaseUrl)) {
        const url = res.releaseUrl;
        const actions = document.createElement("div");
        actions.className = "export-summary-actions";
        const btnOpen = document.createElement("button");
        btnOpen.type = "button";
        btnOpen.className = "outline-btn";
        studioText(btnOpen, "studio.updateRelease");
        btnOpen.addEventListener("click", () => {
          if (typeof desktop.openExternalUrl === "function") {
            void desktop.openExternalUrl({ url });
          } else {
            void shell.copyTextWithToast(url, i18n.t("studio.updateRelease"));
          }
        });
        actions.appendChild(btnOpen);
        box.appendChild(actions);
      }
      dom.appUpdateResult.classList.remove("hidden");
      dom.appUpdateResult.replaceChildren(box);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      studioText(dom.appUpdateStatus, "studio.updateError", { error: msg });
      const errBox = document.createElement("p");
      errBox.className = "agent-muted";
      errBox.textContent = msg;
      dom.appUpdateResult.classList.remove("hidden");
      dom.appUpdateResult.replaceChildren(errBox);
    } finally {
      localState.updateCheckBusy = false;
      dom.btnCheckAppUpdates.disabled = false;
    }
  }

  const providersPanel = createProvidersPanel(context, localState, {
    getActiveConversationModelSummary,
    getEffectiveMediaCapabilities,
    probeAntigravitySettings,
    probeClaudeCodeSettings,
    probeCodexSettings,
    refreshMediaCapabilities,
    renderByokPresetFields,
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

  const requestGodotStatus = createGodotStatusRequestGate();

  let godotInstallPollTimer: ReturnType<typeof setInterval> | null = null;
  let godotInstallPollInFlight = false;
  let godotInstallPollErrors = 0;
  let godotInstallPollGen = 0;

  function getEffectiveMediaCapabilities(): MediaCapabilitiesStatus {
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

  function getAntigravitySettings(): AcpAgentSettings {
    return {
      ...DEFAULT_ACP_AGENT_SETTINGS,
      ...(settingsState.aiSettings.acp?.agents?.antigravity ?? {}),
    };
  }

  function getAntigravitySupportedEfforts(modelId?: string): string[] {
    const models = localState.antigravityStatus?.models ?? [];
    const targetId = modelId ?? (dom.selAntigravityModel.value || getAntigravitySettings().modelId || "");
    const liveMatch = models.find((m) => m.id === targetId);
    if (liveMatch && Array.isArray(liveMatch.reasoningEfforts)) {
      return [...liveMatch.reasoningEfforts];
    }
    const fallbackMatch = FALLBACK_ANTIGRAVITY_MODELS.find((m) => m.id === targetId);
    if (fallbackMatch) {
      return [...fallbackMatch.efforts];
    }
    return ["low", "medium", "high", "xhigh"];
  }

  function getConnectedCustomLlmProviders(): CustomProviderConfig[] {
    return (settingsState.aiSettings.customProviders ?? []).filter(
      (c) =>
        c.enabled !== false &&
        c.capabilities.includes("llm") &&
        (localState.configuredProviders.includes(c.id) || isLoopbackBaseUrl(c.baseUrl)),
    );
  }

  function isAiReady(): boolean {
    return isAiReadyForSettings(settingsState.aiSettings, localState.configuredProviders);
  }

  function hasAnySwitcherCandidate(): boolean {
    if (isAiReady()) return true;
    if (
      localState.configuredProviders.some(
        (id) =>
          settingsState.aiSettings.providers?.[id]?.enabled !== false &&
          !(settingsState.aiSettings.customProviders ?? []).some((c) => c.id === id && c.enabled === false),
      )
    ) {
      return true;
    }
    if (getConnectedCustomLlmProviders().length > 0) return true;
    if (settingsState.aiSettings.codex.enabled || (localState.codexStatus?.found && localState.codexStatus.compatible && localState.codexStatus.signedIn)) {
      return true;
    }
    if (settingsState.aiSettings.claudeCode?.enabled || (localState.claudeStatus?.found && localState.claudeStatus.compatible && localState.claudeStatus.signedIn)) {
      return true;
    }
    if (getAntigravitySettings().enabled || (localState.antigravityStatus?.found && localState.antigravityStatus.compatible && localState.antigravityStatus.signedIn)) {
      return true;
    }
    return false;
  }

  function resolveByokModelDisplayName(presetId: ByokPresetId, modelId: string): string {
    const catalog = localState.byokModelsByPreset.get(presetId);
    const found = catalog?.models.find((m) => m.id === modelId);
    return found?.name ?? modelId;
  }

  function getActiveConversationModelSummary(): string {
    const ready = isAiReady();
    if (settingsState.aiSettings.activeEngine === "codex-cli") {
      const modelId = settingsState.aiSettings.codex.modelId || "Codex 默认模型";
      const codexFound = localState.codexStatus?.models.find((m) => m.id === modelId);
      const modelLabel = codexFound?.displayName ?? modelId;
      const eff = settingsState.aiSettings.codex.reasoningEffort;
      const effSuffix = eff ? ` · ${THINKING_SHORT_LABELS[eff] ?? eff}` : "";
      const speed = settingsState.aiSettings.codex.serviceTier;
      const speedSuffix =
        speed === "ultrafast"
          ? " · ⚡ Ultra Fast"
          : speed === "priority"
            ? " · ⚡ Fast"
            : speed
              ? ` · ${speed}`
              : "";
      return settingsState.aiSettings.codex.enabled
        ? `本机 Codex · ${modelLabel}${effSuffix}${speedSuffix}`
        : "本机 Codex（未开启）";
    }
    if (settingsState.aiSettings.activeEngine === "claude-code") {
      const cc = settingsState.aiSettings.claudeCode;
      const modelId = cc?.modelId || "Claude 默认模型";
      const found = localState.claudeStatus?.models.find((m) => m.id === modelId);
      const modelLabel = found?.displayName ?? modelId;
      const eff = cc?.effort;
      const effSuffix = eff ? ` · ${THINKING_SHORT_LABELS[eff] ?? eff}` : "";
      return cc?.enabled ? `Claude Code · ${modelLabel}${effSuffix}` : "Claude Code（未开启）";
    }
    if (settingsState.aiSettings.activeEngine === "acp-cli") {
      const ag = getAntigravitySettings();
      const modelId = ag.modelId || "Antigravity 默认模型";
      const found = localState.antigravityStatus?.models.find((m) => m.id === modelId);
      const modelLabel = found?.displayName ?? modelId;
      const eff = ag.effort;
      const effSuffix = eff ? ` · ${THINKING_SHORT_LABELS[eff] ?? eff}` : "";
      return ag.enabled ? `Antigravity · ${modelLabel}${effSuffix}` : "Antigravity（未开启）";
    }
    const custom = (settingsState.aiSettings.customProviders ?? []).find(
      (c) => c.id === settingsState.aiSettings.byok.providerId,
    );
    const preset = localState.byokPresets.find((p) => p.id === settingsState.aiSettings.byok.presetId);
    const label = custom?.displayName ?? preset?.displayName ?? settingsState.aiSettings.byok.providerId;
    const modelLabel = custom
      ? localState.customLlmModelsById.get(custom.id)?.models.find((m) => m.id === settingsState.aiSettings.byok.modelId)?.name ??
        settingsState.aiSettings.byok.modelId
      : resolveByokModelDisplayName(settingsState.aiSettings.byok.presetId, settingsState.aiSettings.byok.modelId);
    const tl = settingsState.aiSettings.byok.thinkingLevel;
    const tlSuffix = tl ? ` · ${THINKING_SHORT_LABELS[tl] ?? tl}` : "";
    return ready ? `${label} · ${modelLabel}${tlSuffix}` : "未连接 AI · 点击设置";
  }

  const THINKING_SHORT_LABELS: Record<string, string> = {
    off: "关闭",
    minimal: "极快",
    low: "快速",
    medium: "均衡",
    high: "深度",
    xhigh: "极限",
    max: "极限",
  };

  const EFFORT_TOOLTIPS_ZH: Record<string, string> = {
    "": "自动（按任务复杂度智能匹配思考深度）",
    off: "off · 关闭扩展思考，响应最快",
    minimal: "minimal · 极轻推理，适合微调",
    low: "low · 轻量推理，响应更快",
    medium: "medium · 质量与速度均衡（推荐）",
    high: "high · 深度规划与复杂玩法实现",
    xhigh: "xhigh · 极限推理深度",
    max: "max · 极限推理深度",
  };

  let agentAutosaveTimer: ReturnType<typeof setTimeout> | null = null;
  let agentAutosaveDirty = false;
  let agentAutosaveNeedsRefreshCaps = false;
  let agentPendingByokActivation = false;
  let agentSaveQueue: Promise<void> = Promise.resolve();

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
      studioText(hintEl);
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

  function hasConfiguredByokProvider(providerId: string): boolean {
    if (localState.configuredProviders.includes(providerId)) return true;
    const custom = (settingsState.aiSettings.customProviders ?? []).find((c) => c.id === providerId);
    if (custom && custom.enabled !== false && custom.capabilities.includes("llm") && isLoopbackBaseUrl(custom.baseUrl)) {
      return true;
    }
    return false;
  }

  interface CapturedAgentFormSnapshot {
    presetId: ByokPresetId;
    providerId: string;
    isCustom: boolean;
    chosenModelId: string;
    chosenBaseUrl?: string;
    chosenProtocol?: ByokApiProtocol;
    chosenThinking?: ByokThinkingLevel;
    byokProfileDrafts: Record<string, ByokProviderProfile>;
    projectId: string | null;
    codexNetwork: "disabled" | "project-allowed";
    codexAllowedMcp: string[];
    codexEnabled: boolean;
    codexImage: boolean;
    codexWebSearch: "cached" | "live" | "disabled";
    codexBinary?: string;
    codexModelId?: string;
    codexEffort?: string;
    codexSpeed?: string;
    claudeEnabled: boolean;
    claudePermissionMode: ClaudeCodePermissionMode;
    claudeBinary?: string;
    claudeModelId?: string;
    claudeEffort?: ClaudeCodeEffort;
    agEnabled: boolean;
    agPermissionMode: AcpPermissionMode;
    agSandbox: boolean;
    agBinary?: string;
    agModelId?: string;
    agEffort?: string;
    customInstructions: string;
  }

  function captureAgentFormSnapshot(opts?: { overrideActiveEngine?: AiEngineMode }): CapturedAgentFormSnapshot {
    snapshotCurrentByokProfileDraft();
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
    const chosenThinking = dom.selByokThinking?.value
      ? (dom.selByokThinking.value as ByokThinkingLevel)
      : undefined;

    const claudePermRaw = dom.selClaudePermission?.value ?? settingsState.aiSettings.claudeCode?.permissionMode;
    const claudePermissionMode: ClaudeCodePermissionMode =
      claudePermRaw === "default" || claudePermRaw === "bypassPermissions"
        ? claudePermRaw
        : "acceptEdits";

    const agPermRaw = dom.selAntigravityPermission?.value ?? getAntigravitySettings().permissionMode;
    const agPermissionMode: AcpPermissionMode =
      agPermRaw === "auto" || agPermRaw === "default" ? agPermRaw : "accept-edits";
    const agModelId = localState.antigravityModelEdited
      ? (dom.selAntigravityModel?.value || undefined)
      : (getAntigravitySettings().modelId || undefined);
    const agSupportedEfforts = getAntigravitySupportedEfforts(agModelId ?? "");
    const agEffort =
      localState.antigravityEffortDraft && agSupportedEfforts.includes(localState.antigravityEffortDraft)
        ? localState.antigravityEffortDraft
        : undefined;

    const codexModelId = localState.codexModelEdited
      ? (dom.selCodexModel?.value || undefined)
      : (settingsState.aiSettings.codex.modelId || undefined);
    const claudeModelId = localState.claudeModelEdited
      ? (dom.selClaudeModel?.value || undefined)
      : (settingsState.aiSettings.claudeCode?.modelId || undefined);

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
      ...(dom.selCodexEffort?.value ? { codexEffort: dom.selCodexEffort.value } : {}),
      ...(dom.selCodexSpeed?.value ? { codexSpeed: dom.selCodexSpeed.value } : {}),
      claudeEnabled: opts?.overrideActiveEngine === "claude-code" ? true : Boolean(dom.chkClaudeEnabled?.checked),
      claudePermissionMode,
      ...(dom.inpClaudeBinary?.value.trim() ? { claudeBinary: dom.inpClaudeBinary.value.trim() } : {}),
      ...(claudeModelId ? { claudeModelId } : {}),
      ...(localState.claudeEffortDraft ? { claudeEffort: localState.claudeEffortDraft } : {}),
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

  function mergeCapturedAgentSettings(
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
          ...(snap.chosenThinking ? { thinkingLevel: snap.chosenThinking } : {}),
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
        activeAgentId: targetActiveEngine === "acp-cli" ? "antigravity" : prevAcp.activeAgentId || "antigravity",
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

    const nextRun = agentSaveQueue.then(async () => {
      try {
        const nextSettings = mergeCapturedAgentSettings(settingsState.aiSettings, captured, {
          ...(opts?.overrideActiveEngine ? { overrideActiveEngine: opts.overrideActiveEngine } : {}),
          promoteSelectedByok: shouldPromoteByok,
        });
        settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
        if (shouldRefreshCaps) {
          await refreshMediaCapabilities();
          void refreshOnboardingCapabilities();
        }
        localState.agentAutosaveStatus = "saved";
        localState.agentAutosaveError = "";
        updateAiFooterChrome();
        updateSettingsNavBadges();
        updateAutosaveStatusFooter();
        renderAgentOverviewList();
        syncAgentDetailHeader();
        if (opts?.toast) {
          shell.showToast(opts.toast);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        localState.agentAutosaveStatus = "error";
        localState.agentAutosaveError = `保存失败：${msg}`;
        updateAutosaveStatusFooter();
        shell.showToast(`自动保存设置失败：${msg}`, 3600);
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

  interface QuotaBarItem {
    groupName: string;
    window: string;
    pct: number;
    resetTime?: string;
  }

  function extractAntigravityQuotaBars(
    st: AcpDiscoveryStatus | null,
    selectedModelId?: string,
    maxItems = 2,
  ): QuotaBarItem[] {
    const rawGroups = st?.quotas ?? (st as ({ quotaGroups?: AcpDiscoveryStatus["quotas"] } | null))?.quotaGroups;
    if (!rawGroups || rawGroups.length === 0) return [];
    const resolveGroupName = (group: unknown): string => {
      if (!group || typeof group !== "object") return "";
      const record = group as { name?: unknown; groupName?: unknown };
      if (typeof record.name === "string" && record.name.trim()) return record.name.trim();
      if (typeof record.groupName === "string" && record.groupName.trim()) return record.groupName.trim();
      return "Quota";
    };
    const modelLower = (selectedModelId ?? "").toLowerCase();
    const sortedGroups = [...rawGroups].sort((a, b) => {
      const aMatch = modelLower && resolveGroupName(a).toLowerCase().includes(modelLower.split("-")[0] || "") ? -1 : 0;
      const bMatch = modelLower && resolveGroupName(b).toLowerCase().includes(modelLower.split("-")[0] || "") ? -1 : 0;
      return aMatch - bMatch;
    });
    const priority = (w: string): number => {
      const lw = w.toLowerCase();
      if (lw.includes("5h") || lw.includes("hour")) return 0;
      if (lw.includes("week")) return 1;
      return 2;
    };
    const items: QuotaBarItem[] = [];
    const seenWindows = new Set<string>();
    const dedupeByWindow = maxItems <= 2;
    for (const group of sortedGroups) {
      const groupName = resolveGroupName(group);
      const sortedBuckets = [...(group?.buckets ?? [])].sort((a, b) =>
        priority(typeof a?.window === "string" ? a.window : "") -
        priority(typeof b?.window === "string" ? b.window : ""),
      );
      for (const bucket of sortedBuckets) {
        if (!bucket || typeof bucket.window !== "string" || typeof bucket.remainingFraction !== "number") continue;
        const key = dedupeByWindow ? bucket.window.toLowerCase() : `${groupName}:${bucket.window}`;
        if (seenWindows.has(key)) continue;
        seenWindows.add(key);
        items.push({
          groupName,
          window: bucket.window,
          pct: Math.max(0, Math.min(100, Math.round(bucket.remainingFraction * 100))),
          ...(bucket.resetTime ? { resetTime: bucket.resetTime } : {}),
        });
      }
    }
    return items.slice(0, maxItems);
  }

  function formatQuotaWindowShort(rawWindow: unknown): string {
    if (typeof rawWindow !== "string") return "配额";
    const trimmed = rawWindow.trim();
    if (!trimmed) return "配额";
    const lower = trimmed.toLowerCase();
    if (lower.includes("week")) return "周";
    if (lower.includes("5h")) return "5h";
    if (lower.includes("24h") || lower.includes("day")) return "日";
    return trimmed;
  }

  function normalizeQuotaItem(item: Partial<QuotaBarItem> | null | undefined): QuotaBarItem {
    const groupName = typeof item?.groupName === "string" && item.groupName.trim() ? item.groupName.trim() : "Quota";
    const windowLabel = typeof item?.window === "string" && item.window.trim() ? item.window.trim() : "配额";
    const pct =
      typeof item?.pct === "number" && Number.isFinite(item.pct)
        ? Math.max(0, Math.min(100, Math.round(item.pct)))
        : 0;
    return {
      groupName,
      window: windowLabel,
      pct,
      ...(typeof item?.resetTime === "string" && item.resetTime.trim() ? { resetTime: item.resetTime.trim() } : {}),
    };
  }

  function createQuotaInlineNode(item: QuotaBarItem, includeGroup = false): HTMLDivElement {
    const safe = normalizeQuotaItem(item);
    const wrap = document.createElement("div");
    wrap.className = "quota-inline";
    wrap.title = `${safe.groupName} · ${safe.window} 剩余 ${safe.pct}%${safe.resetTime ? `（重置：${safe.resetTime}）` : ""}`;
    const label = document.createElement("span");
    label.className = "quota-label";
    label.textContent = includeGroup
      ? `${safe.groupName} ${formatQuotaWindowShort(safe.window)} ${safe.pct}%`
      : `${formatQuotaWindowShort(safe.window)} ${safe.pct}%`;
    const track = document.createElement("div");
    track.className = "quota-track";
    const fill = document.createElement("div");
    fill.className = safe.pct <= 15 ? "quota-fill is-low" : safe.pct <= 30 ? "quota-fill is-warn" : "quota-fill";
    fill.style.width = `${safe.pct}%`;
    track.appendChild(fill);
    wrap.append(label, track);
    return wrap;
  }

  function createQuotaMeterRightNode(item: QuotaBarItem): HTMLDivElement {
    const safe = normalizeQuotaItem(item);
    const shortWin = formatQuotaWindowShort(safe.window);
    const meter = document.createElement("div");
    meter.className = "quota-meter-right";
    meter.title = `${safe.groupName} · ${safe.window} 剩余 ${safe.pct}%${safe.resetTime ? `（重置：${safe.resetTime}）` : ""}`;
    meter.setAttribute("aria-label", `${shortWin} 配额剩余 ${safe.pct}%`);

    const top = document.createElement("div");
    top.className = "quota-meter-top";
    const lbl = document.createElement("span");
    lbl.className = "quota-meter-label";
    lbl.textContent = shortWin;
    const pctEl = document.createElement("span");
    pctEl.className = "quota-meter-pct";
    pctEl.textContent = `${safe.pct}%`;
    top.append(lbl, pctEl);

    const track = document.createElement("div");
    track.className = "quota-meter-track quota-track";
    const fill = document.createElement("div");
    fill.className =
      safe.pct <= 15
        ? "quota-meter-fill quota-fill is-low"
        : safe.pct <= 30
          ? "quota-meter-fill quota-fill is-warn"
          : "quota-meter-fill quota-fill";
    fill.style.width = `${safe.pct}%`;
    track.appendChild(fill);

    meter.append(top, track);
    return meter;
  }

  let agentBrandGradSeq = 0;

  function createAgentBrandMark(
    brand: "antigravity" | "codex" | "claude" | "byok" | "instructions",
  ): HTMLDivElement {
    const box = document.createElement("div");
    box.className = "brand-mark-bare";
    box.dataset.brand = brand;
    box.setAttribute("aria-hidden", "true");
    switch (brand) {
      case "antigravity": {
        const gid = `pm-ag-grad-a-${++agentBrandGradSeq}`;
        const gid2 = `pm-ag-grad-b-${agentBrandGradSeq}`;
        box.innerHTML =
          `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true"><defs><linearGradient id="${gid}" x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#34A853"/><stop offset="34%" stop-color="#06B6D4"/><stop offset="68%" stop-color="#4285F4"/><stop offset="100%" stop-color="#A855F7"/></linearGradient><linearGradient id="${gid2}" x1="8" y1="15" x2="16.5" y2="16.5" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FBBC05"/><stop offset="100%" stop-color="#EA4335"/></linearGradient></defs><path d="M5.2 19.6L10.95 4.4c.42-1.08 1.68-1.08 2.1 0l5.75 15.2c.24.64-.46 1.18-1.02.8-2.2-1.5-4.08-2.25-5.78-2.25s-3.58.75-5.78 2.25c-.56.38-1.26-.16-1.02-.8Z" stroke="url(#${gid})" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M8.6 15.2c2.1-1.15 4.7-1.15 6.8 0" stroke="url(#${gid2})" stroke-width="2.1" stroke-linecap="round"/></svg>`;
        break;
      }
      case "codex":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true"><rect x="0.5" y="0.5" width="21" height="21" rx="5.5" fill="#4F46E5"/><path d="M6.2 8.2l3.3 2.8-3.3 2.8" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><path d="M11.6 13.8h4.2" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round"/></svg>';
        break;
      case "claude":
        box.innerHTML =
          '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2.5v19M2.5 12h19M5.3 5.3l13.4 13.4M18.7 5.3L5.3 18.7M8.3 3.2l7.4 17.6M20.8 8.3L3.2 15.7" stroke="#D97757" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="12" r="2.2" fill="#D97757"/></svg>';
        break;
      case "byok":
        box.innerHTML =
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8.5" cy="15.5" r="3.5"/><path d="M11.2 12.8L19.5 4.5"/><path d="M16.5 7.5l2.5 2.5"/><path d="M14 10l2 2"/></svg>';
        break;
      case "instructions":
        box.innerHTML =
          '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><polyline points="14 3 14 8 19 8"/><line x1="9" y1="13" x2="15" y2="13"/><line x1="9" y1="17" x2="13" y2="17"/></svg>';
        break;
    }
    return box;
  }

  async function setDefaultConversationEngine(engine: AiEngineMode): Promise<void> {
    if (engine === "codex-cli") {
      if (dom.chkCodexEnabled) dom.chkCodexEnabled.checked = true;
      await persistAgentSettingsNow({
        overrideActiveEngine: "codex-cli",
        refreshCaps: true,
        toast: `已设为默认对话大脑：Codex CLI（${dom.selCodexModel?.value || settingsState.aiSettings.codex.modelId || "默认模型"}）`,
      });
      return;
    }
    if (engine === "claude-code") {
      if (dom.chkClaudeEnabled) dom.chkClaudeEnabled.checked = true;
      await persistAgentSettingsNow({
        overrideActiveEngine: "claude-code",
        refreshCaps: true,
        toast: `已设为默认对话大脑：Claude Code CLI（${dom.selClaudeModel?.value || settingsState.aiSettings.claudeCode?.modelId || "默认模型"}）`,
      });
      return;
    }
    if (engine === "acp-cli") {
      if (dom.chkAntigravityEnabled) dom.chkAntigravityEnabled.checked = true;
      await persistAgentSettingsNow({
        overrideActiveEngine: "acp-cli",
        refreshCaps: true,
        toast: `已设为默认对话大脑：Antigravity CLI（${dom.selAntigravityModel?.value || getAntigravitySettings().modelId || "默认模型"}）`,
      });
      return;
    }
    // pi-byok
    let targetPresetId = (dom.selByokPreset?.value || settingsState.aiSettings.byok.presetId || "openai") as ByokPresetId;
    let targetPreset = localState.byokPresets.find((p) => p.id === targetPresetId);
    let targetProviderId = targetPreset?.providerId ?? targetPresetId;

    if (localState.agentViewMode === "detail" && localState.agentEngineTab === "pi-byok") {
      try {
        await persistPendingByokSecretIfPresent(targetProviderId);
      } catch (err) {
        shell.showToast(`保存 Key 失败：${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    } else if (!hasConfiguredByokProvider(targetProviderId)) {
      const fallbackPreset = localState.byokPresets.find((p) => hasConfiguredByokProvider(p.providerId));
      if (fallbackPreset) {
        targetPresetId = fallbackPreset.id;
        targetPreset = fallbackPreset;
        targetProviderId = fallbackPreset.providerId;
        if (dom.selByokPreset) {
          dom.selByokPreset.value = targetPresetId;
          renderByokPresetFields(targetPresetId, false);
        }
      }
    }

    if (!hasConfiguredByokProvider(targetProviderId)) {
      openAgentDetail("pi-byok");
      dom.inpByokSecret?.focus();
      shell.showToast("请先粘贴 API Key，再设为默认引擎");
      return;
    }

    await persistAgentSettingsNow({
      overrideActiveEngine: "pi-byok",
      promoteSelectedByok: true,
      refreshCaps: true,
      toast: `已设为默认对话大脑：${targetPreset?.displayName ?? targetProviderId}（${dom.inpByokModel?.value.trim() || targetPreset?.defaultModelId || settingsState.aiSettings.byok.modelId}）`,
    });
  }

  const AGENT_ENGINE_TITLES: Record<AiEngineMode, string> = {
    "acp-cli": "Antigravity CLI",
    "codex-cli": "Codex CLI",
    "claude-code": "Claude Code CLI",
    "pi-byok": "自带 API Key",
  };

  function syncAgentDetailHeader(): void {
    const titleEl = document.getElementById("agent-detail-title");
    const setDefaultBtn = document.getElementById("btn-agent-set-default") as HTMLButtonElement | null;
    const engine = localState.agentEngineTab;
    if (titleEl) {
      titleEl.textContent = AGENT_ENGINE_TITLES[engine];
    }
    if (!setDefaultBtn) return;
    const activeEngine = settingsState.aiSettings.activeEngine;
    let isCurrentDefault = false;
    if (engine === "codex-cli") {
      isCurrentDefault = activeEngine === "codex-cli" && Boolean(settingsState.aiSettings.codex.enabled);
    } else if (engine === "claude-code") {
      isCurrentDefault = activeEngine === "claude-code" && Boolean(settingsState.aiSettings.claudeCode?.enabled);
    } else if (engine === "acp-cli") {
      isCurrentDefault = activeEngine === "acp-cli" && Boolean(getAntigravitySettings().enabled);
    } else {
      const viewedPresetId = dom.selByokPreset?.value as ByokPresetId | undefined;
      const viewedPreset = localState.byokPresets.find((p) => p.id === viewedPresetId);
      const viewedProviderId = viewedPreset?.providerId ?? viewedPresetId;
      isCurrentDefault =
        activeEngine === "pi-byok" &&
        isAiReady() &&
        (!viewedProviderId || settingsState.aiSettings.byok.providerId === viewedProviderId);
    }
    setDefaultBtn.disabled = isCurrentDefault;
    setDefaultBtn.className = isCurrentDefault ? "outline-btn" : "primary-btn";
    setDefaultBtn.textContent = isCurrentDefault ? "当前默认引擎" : "设为默认引擎";
  }

  function syncAgentViewVisibility(): void {
    const overviewEl = document.getElementById("agent-overview-view");
    const detailEl = document.getElementById("agent-detail-view");
    const isOverview = localState.agentViewMode === "overview";
    overviewEl?.classList.toggle("hidden", !isOverview);
    detailEl?.classList.toggle("hidden", isOverview);
    if (isOverview) {
      renderAgentOverviewList();
    } else {
      syncAgentDetailHeader();
    }
  }

  function openAgentDetail(engine: AiEngineMode): void {
    void flushPendingAgentAutosave();
    localState.agentViewMode = "detail";
    setAgentEngineTab(engine);
    syncAgentViewVisibility();
  }

  function openAgentOverview(): void {
    void flushPendingAgentAutosave();
    localState.agentViewMode = "overview";
    syncAgentViewVisibility();
  }

  function renderAgentOverviewList(): void {
    const listEl = document.getElementById("agent-overview-list");
    if (!listEl) return;
    listEl.replaceChildren();

    const agSettings = getAntigravitySettings();
    const agSt = localState.antigravityStatus;
    const agReady = Boolean(agSt?.found && agSt.compatible && agSt.signedIn);
    const codexSt = localState.codexStatus;
    const codexReady = Boolean(codexSt?.found && codexSt.compatible && codexSt.signedIn);
    const claudeSt = localState.claudeStatus;
    const claudeReady = Boolean(claudeSt?.found && claudeSt.compatible && claudeSt.signedIn);
    const byokConfiguredCount = localState.configuredProviders.filter((id) => {
      const custom = (settingsState.aiSettings.customProviders ?? []).find((c) => c.id === id);
      if (custom) return custom.enabled !== false && custom.capabilities.includes("llm");
      return localState.byokPresets.some((p) => p.providerId === id) && settingsState.aiSettings.providers?.[id]?.enabled !== false;
    }).length + getConnectedCustomLlmProviders().filter((c) => !localState.configuredProviders.includes(c.id)).length;
    const byokReady = byokConfiguredCount > 0;

    const activeEngine = settingsState.aiSettings.activeEngine;

    interface AgentOverviewRowSpec {
      engine: AiEngineMode;
      brand: "antigravity" | "codex" | "claude" | "byok";
      title: string;
      isDefault: boolean;
      enabled: boolean;
      ready: boolean;
      needsLogin: boolean;
      statusLine: string;
      quotaItems?: QuotaBarItem[];
    }

    const localSubscriptionRows: AgentOverviewRowSpec[] = [
      {
        engine: "acp-cli",
        brand: "antigravity",
        title: "Antigravity CLI",
        isDefault: activeEngine === "acp-cli" && Boolean(agSettings.enabled),
        enabled: Boolean(agSettings.enabled),
        ready: agReady,
        needsLogin: Boolean(agSt?.found && agSt.compatible && !agSt.signedIn),
        statusLine: !agSt
          ? "检测中…"
          : agReady
            ? `${agSt.models.find((m) => m.id === agSettings.modelId)?.displayName ?? agSettings.modelId ?? "默认模型"}${agSettings.effort ? ` · ${THINKING_SHORT_LABELS[agSettings.effort] ?? agSettings.effort}` : ""}${!agSettings.enabled ? " · 已停用" : ""}`
            : agSt.found && !agSt.compatible
              ? `版本不兼容 (${agSt.version ?? ""})`
              : agSt.found && !agSt.signedIn
                ? "待登录 · 在终端运行 agy auth login"
                : "未安装 · 点击查看配置指引",
        quotaItems: extractAntigravityQuotaBars(agSt, agSettings.modelId ?? "", 2),
      },
      {
        engine: "codex-cli",
        brand: "codex",
        title: "Codex CLI",
        isDefault: activeEngine === "codex-cli" && Boolean(settingsState.aiSettings.codex.enabled),
        enabled: Boolean(settingsState.aiSettings.codex.enabled),
        ready: codexReady,
        needsLogin: Boolean(codexSt?.found && codexSt.compatible && !codexSt.signedIn),
        statusLine: !codexSt
          ? "检测中…"
          : codexReady
            ? `${codexSt.models.find((m) => m.id === settingsState.aiSettings.codex.modelId)?.displayName ?? settingsState.aiSettings.codex.modelId ?? "默认模型"}${settingsState.aiSettings.codex.reasoningEffort ? ` · ${THINKING_SHORT_LABELS[settingsState.aiSettings.codex.reasoningEffort] ?? settingsState.aiSettings.codex.reasoningEffort}` : ""}${!settingsState.aiSettings.codex.enabled ? " · 已停用" : " · 本机已就绪"}`
            : codexSt.found && !codexSt.compatible
              ? `版本不兼容 (${codexSt.version ?? ""})`
              : codexSt.found && !codexSt.signedIn
                ? "待登录 · 在终端运行 codex login"
                : "未安装 · 点击查看配置指引",
      },
      {
        engine: "claude-code",
        brand: "claude",
        title: "Claude Code CLI",
        isDefault: activeEngine === "claude-code" && Boolean(settingsState.aiSettings.claudeCode?.enabled),
        enabled: Boolean(settingsState.aiSettings.claudeCode?.enabled),
        ready: claudeReady,
        needsLogin: Boolean(claudeSt?.found && claudeSt.compatible && !claudeSt.signedIn),
        statusLine: !claudeSt
          ? "检测中…"
          : claudeReady
            ? `${claudeSt.models.find((m) => m.id === settingsState.aiSettings.claudeCode?.modelId)?.displayName ?? settingsState.aiSettings.claudeCode?.modelId ?? "默认模型"}${settingsState.aiSettings.claudeCode?.effort ? ` · ${THINKING_SHORT_LABELS[settingsState.aiSettings.claudeCode.effort] ?? settingsState.aiSettings.claudeCode.effort}` : ""}${!settingsState.aiSettings.claudeCode?.enabled ? " · 已停用" : " · 本机已就绪"}`
            : claudeSt.found && !claudeSt.compatible
              ? `版本不兼容 (${claudeSt.version ?? ""})`
              : claudeSt.found && !claudeSt.signedIn
                ? "待登录 · 在终端运行 claude login"
                : "未安装 · 点击查看配置指引",
      },
    ];

    const byokRowSpec: AgentOverviewRowSpec = {
      engine: "pi-byok",
      brand: "byok",
      title: "自带 API Key",
      isDefault: activeEngine === "pi-byok" && isAiReady(),
      enabled: activeEngine === "pi-byok" && isAiReady(),
      ready: byokReady,
      needsLogin: false,
      statusLine: (() => {
        if (activeEngine === "pi-byok" && isAiReady()) {
          return getActiveConversationModelSummary();
        }
        if (byokConfiguredCount > 0) {
          return `已配置 ${byokConfiguredCount} 个服务商 · OpenAI / Gemini / DeepSeek`;
        }
        return "OpenAI / Gemini / Claude / DeepSeek 或自定义网关";
      })(),
    };

    const buildEngineRow = (item: AgentOverviewRowSpec): HTMLDivElement => {
      const row = document.createElement("div");
      row.className = "settings-drill-row settings-group-row";
      row.dataset.overviewEngine = item.engine;
      if (item.isDefault) row.dataset.isDefault = "true";
      row.tabIndex = 0;
      row.setAttribute("role", "button");
      row.setAttribute("aria-label", `配置 ${item.title}`);

      const left = document.createElement("div");
      left.className = "settings-row-left";

      const mark = createAgentBrandMark(item.brand);

      const text = document.createElement("div");
      text.className = "settings-row-text";

      const titleLine = document.createElement("div");
      titleLine.className = "settings-row-title-line";
      const titleEl = document.createElement("strong");
      titleEl.className = "settings-row-title";
      titleEl.textContent = item.title;
      titleLine.appendChild(titleEl);

      const subLine = document.createElement("span");
      subLine.className = "settings-row-sub";
      subLine.textContent = item.statusLine;
      text.append(titleLine, subLine);
      left.append(mark, text);

      const right = document.createElement("div");
      right.className = "settings-row-right";

      if (item.quotaItems && item.quotaItems.length > 0) {
        const quotaGroup = document.createElement("div");
        quotaGroup.className = "quota-meters-group";
        for (const q of item.quotaItems.slice(0, 2)) {
          quotaGroup.appendChild(createQuotaMeterRightNode(q));
        }
        right.appendChild(quotaGroup);
      }

      const stopKeyBubble = (ev: KeyboardEvent) => {
        if (ev.key === "Enter" || ev.key === " ") ev.stopPropagation();
      };

      if (item.isDefault) {
        const defPill = document.createElement("span");
        defPill.className = "settings-default-pill";
        defPill.textContent = "默认";
        right.appendChild(defPill);
      } else if (item.ready) {
        const setDefaultBtn = document.createElement("button");
        setDefaultBtn.type = "button";
        setDefaultBtn.className = "settings-set-default-btn";
        setDefaultBtn.textContent = "设为默认";
        setDefaultBtn.setAttribute("aria-label", `将 ${item.title} 设为默认对话大脑`);
        setDefaultBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          aiSettingsInteraction++;
          setDefaultBtn.disabled = true;
          void setDefaultConversationEngine(item.engine);
        });
        setDefaultBtn.addEventListener("keydown", stopKeyBubble);
        right.appendChild(setDefaultBtn);
      } else {
        const actBtn = document.createElement("button");
        actBtn.type = "button";
        actBtn.className = "settings-connect-btn";
        actBtn.textContent = item.needsLogin ? "登录" : "配置";
        actBtn.setAttribute("aria-label", item.needsLogin ? `登录 ${item.title}` : `配置 ${item.title}`);
        actBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          aiSettingsInteraction++;
          openAgentDetail(item.engine);
        });
        actBtn.addEventListener("keydown", stopKeyBubble);
        right.appendChild(actBtn);
      }

      if (!item.needsLogin) {
        const chev = document.createElement("span");
        chev.className = "settings-row-chevron";
        chev.setAttribute("aria-hidden", "true");
        chev.textContent = "›";
        right.appendChild(chev);
      }

      row.append(left, right);
      row.addEventListener("click", () => {
        aiSettingsInteraction++;
        openAgentDetail(item.engine);
      });
      row.addEventListener("keydown", (ev) => {
        if (ev.target !== ev.currentTarget) return;
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          aiSettingsInteraction++;
          openAgentDetail(item.engine);
        }
      });
      return row;
    };

    // Section 1: 本机订阅
    const subSection = document.createElement("section");
    subSection.className = "settings-section-block";
    const subCaption = document.createElement("div");
    subCaption.className = "settings-section-caption";
    subCaption.textContent = "本机订阅";
    const subCard = document.createElement("div");
    subCard.className = "settings-group-card";
    for (const item of localSubscriptionRows) {
      subCard.appendChild(buildEngineRow(item));
    }
    subSection.append(subCaption, subCard);

    // Section 2: API Key 与指令
    const keySection = document.createElement("section");
    keySection.className = "settings-section-block";
    const keyCaption = document.createElement("div");
    keyCaption.className = "settings-section-caption";
    keyCaption.textContent = "API Key 与指令";
    const keyCard = document.createElement("div");
    keyCard.className = "settings-group-card";
    keyCard.appendChild(buildEngineRow(byokRowSpec));

    // Global Custom Instructions drill-down row -> jumps to 创作偏好 & focuses textarea
    const instrRow = document.createElement("div");
    instrRow.className = "settings-drill-row settings-group-row";
    instrRow.dataset.overviewAction = "global-instructions";
    instrRow.tabIndex = 0;
    instrRow.setAttribute("role", "button");
    instrRow.setAttribute("aria-label", "配置全局创作指令");

    const instrLeft = document.createElement("div");
    instrLeft.className = "settings-row-left";
    const instrMark = createAgentBrandMark("instructions");
    const instrText = document.createElement("div");
    instrText.className = "settings-row-text";
    const instrTitle = document.createElement("strong");
    instrTitle.className = "settings-row-title";
    instrTitle.textContent = "全局创作指令";
    const instrSub = document.createElement("span");
    instrSub.className = "settings-row-sub";
    const savedInstr = (settingsState.aiSettings.customInstructions ?? "").trim();
    if (savedInstr) {
      const firstLine = savedInstr.split(/\r?\n/, 1)[0]?.trim() ?? "";
      const preview = firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine;
      instrSub.textContent = `已配置（${savedInstr.length} 字）· ${preview}`;
    } else {
      instrSub.textContent = "设定语言偏好、画风倾向与双端手感规则";
    }
    instrText.append(instrTitle, instrSub);
    instrLeft.append(instrMark, instrText);

    const instrRight = document.createElement("div");
    instrRight.className = "settings-row-right";
    const instrChev = document.createElement("span");
    instrChev.className = "settings-row-chevron";
    instrChev.setAttribute("aria-hidden", "true");
    instrChev.textContent = "›";
    instrRight.appendChild(instrChev);

    const jumpToGlobalInstructions = () => {
      aiSettingsInteraction++;
      setAiModalTab("studio");
      requestAnimationFrame(() => {
        dom.inpGlobalCustomInstructions?.focus();
        dom.inpGlobalCustomInstructions?.scrollIntoView({ block: "center", behavior: "smooth" });
      });
    };
    instrRow.append(instrLeft, instrRight);
    instrRow.addEventListener("click", jumpToGlobalInstructions);
    instrRow.addEventListener("keydown", (ev) => {
      if (ev.target !== ev.currentTarget) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        jumpToGlobalInstructions();
      }
    });
    keyCard.appendChild(instrRow);
    keySection.append(keyCaption, keyCard);

    listEl.append(subSection, keySection);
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
    const canOpenSwitcher = hasAnySwitcherCandidate();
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
      } else if (settingsState.aiSettings.activeEngine === "acp-cli" && getAntigravitySettings().enabled) {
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

  function renderGodotUi(): void {
    const st = settingsState.godotStatus;
    const inst = localState.godotInstall;
    const isRunning = inst.state === "running";
    const pct =
      inst.totalBytes > 0 ? Math.min(100, Math.round((inst.receivedBytes / inst.totalBytes) * 100)) : 0;

    if (!st) {
      dom.godotStatusTitle.textContent = "正在检测本机 Godot 4…";
      dom.godotStatusDetail.textContent = "支持 macOS 应用目录 / Homebrew 及 Windows Release / WinGet / Scoop / Steam 自动发现。";
      dom.godotTplBadge.textContent = "检测中";
    } else if (!st.found) {
      dom.godotStatusTitle.textContent = "未检测到本机 Godot 4.3+";
      dom.godotStatusDetail.textContent = st.details ?? "请安装标准版 Godot 4.3+ 或点击「浏览」指定可执行文件。";
      dom.godotTplBadge.textContent = "未安装 Godot";
    } else if (st.problem === "unknown") {
      dom.godotStatusTitle.textContent = "已找到 Godot · 无法读取版本";
      dom.godotStatusDetail.textContent = st.details ?? "请确认 Godot 可启动后重新检测。";
      dom.godotTplBadge.textContent = "模板未检测";
      dom.godotTplDetail.textContent = "";
    } else if (st.problem !== null) {
      dom.godotStatusTitle.textContent = `检测到不兼容版本 · Godot ${st.version ?? ""}`;
      dom.godotStatusDetail.textContent = st.details ?? "请使用 Godot 4.3+ 标准版（非 .NET/Mono）。";
      dom.godotTplBadge.textContent = "版本不兼容";
    } else if (st.webTemplatesInstalled) {
      dom.godotStatusTitle.textContent = `已就绪 · Godot ${st.version ?? "4"}`;
      dom.godotStatusDetail.textContent = `可执行文件：${st.executablePath ?? ""}${st.selfContained ? "（便携模式）" : ""}`;
      dom.godotTplBadge.textContent = "已安装";
      dom.godotTplDetail.textContent = `模板目录：${st.templatesFolder ?? ""}`;
    } else {
      dom.godotStatusTitle.textContent = `已检测到 Godot ${st.version ?? "4"}（待下载 Web 模板）`;
      dom.godotStatusDetail.textContent = `可执行文件：${st.executablePath ?? ""}`;
      dom.godotTplBadge.textContent = isRunning ? "下载中" : "未安装";
      dom.godotTplDetail.textContent = `将通过 HTTP Range 仅提取约 17 MB 单线程 Web 模板到：${st.templatesFolder ?? ""}`;
    }

    dom.godotTplProgressWrap.classList.toggle("hidden", !isRunning && inst.state !== "failed");
    dom.godotStageProgressWrap.classList.toggle("hidden", !isRunning && inst.state !== "failed");
    dom.godotTplProgressFill.style.width = `${pct}%`;
    dom.godotStageProgressFill.style.width = `${pct}%`;
    const progText = isRunning
      ? inst.totalBytes > 0
        ? `正在下载 ${inst.currentFile ?? "Web 模板"}：${formatBytes(inst.receivedBytes)} / ${formatBytes(inst.totalBytes)} (${pct}%)`
        : "正在解析官方模板索引（HTTP Range）…"
      : inst.state === "failed"
        ? `下载失败：${inst.error ?? "请检查网络或代理设置"}`
        : "";
    dom.godotTplProgressText.textContent = progText;
    dom.godotStageProgressText.textContent = progText;

    const canInstall = Boolean(st?.found && st.problem === null && !st.webTemplatesInstalled && !isRunning);
    dom.btnGodotInstallTpl.disabled = !canInstall;
    dom.btnGodotCancelTpl.classList.toggle("hidden", !isRunning);
    updateSettingsNavBadges();

    // Stage setup overlay (only shown for Godot 4 project when no preview is mounted yet;
    // for a blank Godot 4 project, show it only when Godot runtime or Web templates still need setup!)
    const snap = projectState.snapshot;
    const minimum = minimumGodotVersionForTemplate(snap?.project.skeletonId);
    const versionReady = meetsGodotMinimumVersion(st?.version, minimum);
    const isBlankGodot = isBlankUninitializedProject(snap) && snap?.project.engineId === "godot-4";
    const showStageBanner = Boolean(
      snap &&
        snap.project.engineId === "godot-4" &&
        !stage.getCurrentPreview() &&
        (!isBlankGodot || !st?.available || isRunning),
    );
    dom.godotStageBanner.classList.toggle("hidden", !showStageBanner);
    if (showStageBanner) {
      dom.godotStageBadge.textContent = st?.version ? `Godot ${st.version}` : "Godot 4";
      if (turnState.isBootstrapping) {
        dom.godotStageTitle.textContent = "正在通过本机 Godot 导出并自动试玩 v1…";
        dom.godotStageDesc.textContent = "首次导出会执行 60 帧无头检查与单线程 Web 构建，随后立即在右侧舞台呈现。";
      } else if (st?.problem === "unknown") {
        dom.godotStageTitle.textContent = "Godot 尚未完成环境检测";
        dom.godotStageDesc.textContent = st.details ?? "请确认 Godot 可启动后重新检测。";
      } else if (!st?.found || st.problem !== null || !versionReady) {
        dom.godotStageTitle.textContent = `请先关联本机 Godot ${minimum}+ 标准版`;
        dom.godotStageDesc.textContent = st?.version && !versionReady
          ? `当前版本为 Godot ${st.version}。请点击「配置 Godot 路径」选择 Godot ${minimum}+。`
          : st?.details ?? `未检测到本机 Godot ${minimum}+，请点击「配置 Godot 路径」指定应用或可执行文件。`;
      } else if (!st.webTemplatesInstalled) {
        dom.godotStageTitle.textContent = `已找到 Godot ${st.version ?? "4"} · 点击下载 17 MB Web 模板`;
        dom.godotStageDesc.textContent = isBlankGodot
          ? "下载约 17 MB 的单线程 Web 模板后，即可在 Press Make 舞台中自动导出与试玩你的 Godot 4 游戏。"
          : "只需下载约 17 MB 的单线程 Web 模板（无需 1 GB 完整包），完成后可点击「构建并试玩 v1」。";
      } else {
        dom.godotStageTitle.textContent = `Godot ${st.version ?? "4"} 与 Web 模板已就绪`;
        dom.godotStageDesc.textContent = "点击「构建并试玩 v1」运行 60 帧脚本检查与 Web 导出，即可在舞台中直接试玩与调参。";
      }
      dom.btnGodotStageInstall.classList.toggle("hidden", !canInstall || !versionReady);
      dom.btnGodotStageCancel.classList.toggle("hidden", !isRunning);
      dom.btnGodotStageRebuild.classList.toggle("hidden", isBlankGodot);
      dom.btnGodotStageRebuild.disabled = !st?.available || !versionReady || shell.isAnyWriteRunning();
    }
    context.projects.renderBlankStageBanner();
  }

  async function refreshGodotStatus(overridePath?: string): Promise<GodotEnvironmentStatus | null> {
    try {
      return await requestGodotStatus(
        async () => {
          const [status, installStatus] = await Promise.all([
            desktop.probeGodotStatus(overridePath !== undefined ? { godotPath: overridePath } : undefined),
            desktop.getGodotTemplateInstallStatus().catch(() => null),
          ]);
          return { ...status, installStatus };
        },
        ({ installStatus, ...status }) => {
          settingsState.godotStatus = status;
          if (overridePath === undefined && document.activeElement !== dom.inpGodotPath) {
            dom.inpGodotPath.value = status.configuredPath;
          }
          if (installStatus) localState.godotInstall = installStatus;
          renderGodotUi();
        },
      );
    } catch {
      return null;
    }
  }

  function saveGodotPath(godotPath: string): Promise<GodotEnvironmentStatus | null> {
    return requestGodotStatus(() => desktop.saveGodotPath({ godotPath }), (status) => {
      settingsState.godotStatus = status;
      renderGodotUi();
    });
  }

  function stopGodotInstallPolling(): void {
    godotInstallPollGen++;
    godotInstallPollInFlight = false;
    godotInstallPollErrors = 0;
    if (godotInstallPollTimer) {
      clearInterval(godotInstallPollTimer);
      godotInstallPollTimer = null;
    }
  }

  function startGodotInstallPolling(): void {
    stopGodotInstallPolling();
    const pollGen = godotInstallPollGen;
    godotInstallPollTimer = setInterval(() => {
      if (godotInstallPollInFlight || pollGen !== godotInstallPollGen) return;
      godotInstallPollInFlight = true;
      void desktop.getGodotTemplateInstallStatus()
        .then(async (inst) => {
          if (pollGen !== godotInstallPollGen) return;
          godotInstallPollErrors = 0;
          localState.godotInstall = inst;
          renderGodotUi();
          if (inst.state !== "running") {
            stopGodotInstallPolling();
            const st = await refreshGodotStatus();
            if (inst.state === "done" && st?.available) {
              shell.showToast("Godot Web 导出模板安装完成！");
            }
          }
        })
        .catch(() => {
          if (pollGen !== godotInstallPollGen) return;
          godotInstallPollErrors += 1;
          if (godotInstallPollErrors >= 3) {
            stopGodotInstallPolling();
          }
        })
        .finally(() => {
          if (pollGen === godotInstallPollGen) {
            godotInstallPollInFlight = false;
          }
        });
    }, 450);
  }

  async function handleStartGodotTemplateInstall(): Promise<void> {
    try {
      const inst = await desktop.installGodotWebTemplates();
      localState.godotInstall = inst;
      renderGodotUi();
      if (inst.state === "running") {
        startGodotInstallPolling();
      } else if (inst.state === "done") {
        await refreshGodotStatus();
        shell.showToast("Godot Web 导出模板已就绪");
      }
    } catch (err) {
      shell.showToast(`启动下载失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  }

  async function handleCancelGodotTemplateInstall(): Promise<void> {
    stopGodotInstallPolling();
    localState.godotInstall = await desktop.cancelGodotTemplateInstall().catch(() => localState.godotInstall);
    renderGodotUi();
    shell.showToast("已取消 Web 模板下载");
  }

  async function handleOpenProjectInGodot(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || snap.project.engineId !== "godot-4") return;
    try {
      await desktop.openProjectInGodot({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
      });
      shell.showToast("已在本地 Godot 编辑器中打开当前项目");
    } catch (err) {
      shell.showToast(`打开 Godot 失败：${err instanceof Error ? err.message : String(err)}`, 4200);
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

  function renderMcpSettingsPanel(): void {
    const workspaceDir = projectState.snapshot?.workspaceDir ?? null;
    const snippets = buildMcpSetupSnippets({
      workspaceDir,
      mcpCliPath: shellState.desktopInfo?.mcpCliPath ?? null,
      platform: shellState.desktopInfo?.platform ?? "darwin",
    });
    dom.mcpWorkspaceLabel.textContent = workspaceDir
      ? workspaceDir
      : "尚未打开项目（下方示例路径可替换为任意 Press Make 项目文件夹）";
    dom.mcpCliPrerequisite.classList.toggle("hidden", !snippets.requiresCliInstall);
    const launcherStatus = shellState.desktopInfo?.isPackaged
      ? "桌面打包版需要另行准备 Press Make CLI。"
      : "当前需要准备 Press Make CLI。";
    dom.mcpCliPrerequisite.textContent = snippets.requiresCliInstall
      ? `${launcherStatus}使用 Node.js 22.19+，在 Press Make 源码目录运行 pnpm install 和 pnpm build。请将 pressmake 加入 PATH，或在下方配置中用 node 和 cli/dist/index.js 的绝对路径替换 pressmake。自动试玩需要本机 Chromium，可运行 pnpm --filter @pressmake/playtest exec playwright-core install chromium 安装。`
      : "";
    dom.mcpClaudePre.textContent = snippets.claudeCliCommand;
    dom.mcpCodexPre.textContent = snippets.codexCliCommand;
    dom.mcpJsonPre.textContent = snippets.mcpJson;
  }

  function renderDiagnosticsSettingsPanel(): void {
    const info = shellState.desktopInfo;
    const caps = getEffectiveMediaCapabilities();
    const connectedCount = caps.providers.filter((p) => p.connected).length;
    const snap = projectState.snapshot;
    const rows: Array<[string, string]> = [
      ["Press Make 版本", `v${info?.appVersion ?? "0.1.0"}${info?.isPackaged ? " (打包版)" : " (开发版)"}`],
      ["Electron / Chromium", `${info?.electronVersion ?? "--"} / ${info?.chromiumVersion ?? "--"}`],
      ["Node.js / 系统架构", `${info?.nodeVersion ?? "--"} · ${info?.platform ?? "--"} (${info?.arch ?? "--"})`],
      ["密钥保险箱加密", info?.encryptionAvailable ? "系统钥匙串/DPAPI 已启用" : "未就绪"],
      ["当前对话引擎", settingsState.aiSettings.activeEngine],
      ["已连接服务商", `${connectedCount} 个（已存 Key ${localState.configuredProviders.length} 个）`],
      [
        "当前项目状态",
        snap
          ? `${engineDisplayName(snap.project.engineId)} · v${snap.pointers.previewRev ?? 0}（${snap.revisions.length} 版）`
          : "未打开项目",
      ],
    ];
    dom.diagSummaryGrid.replaceChildren();
    for (const [label, value] of rows) {
      const item = document.createElement("div");
      item.className = "diag-kv-item";
      const span = document.createElement("span");
      span.textContent = label;
      const strong = document.createElement("strong");
      strong.textContent = value;
      item.append(span, strong);
      dom.diagSummaryGrid.appendChild(item);
    }
    dom.btnExportDiagnosticsZip.disabled = localState.diagnosticsExportBusy;
  }

  async function handleExportDiagnosticsZip(): Promise<void> {
    if (localState.diagnosticsExportBusy) return;
    if (
      typeof desktop.pickExportDiagnosticsPath !== "function" ||
      typeof desktop.exportDiagnosticsZip !== "function"
    ) {
      shell.showToast("当前桌面桥接暂不支持导出诊断包", 3000);
      return;
    }
    const stamp = new Date().toISOString().slice(0, 10);
    const picked = await desktop.pickExportDiagnosticsPath(`pressmake-diagnostics-${stamp}.zip`);
    if (picked.canceled) return;
    localState.diagnosticsExportBusy = true;
    dom.btnExportDiagnosticsZip.disabled = true;
    dom.diagExportStatus.textContent = "正在生成脱敏诊断包…";
    try {
      const res = await desktop.exportDiagnosticsZip({ outZipPath: picked.path });
      dom.diagExportStatus.textContent = `已导出（${res.fileCount} 个文件，${Math.max(1, Math.round(res.zipBytes / 1024))} KB，不含任何密钥或源码）`;
      shell.showToast("脱敏诊断包导出成功", 3200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      dom.diagExportStatus.textContent = `导出失败：${msg}`;
      shell.showToast(`诊断包导出失败：${msg}`, 4000);
    } finally {
      localState.diagnosticsExportBusy = false;
      dom.btnExportDiagnosticsZip.disabled = false;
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
      void loadByokModelsForPreset(settings.byok.presetId, { silent: true });
    }
  }

  function updateSettingsFooterButton(): void {
    dom.btnAiCancel?.classList.add("hidden");
    if (dom.btnAiSaveApply) {
      studioText(dom.btnAiSaveApply, "studio.done");
    }
    updateAutosaveStatusFooter();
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
      settingsState.aiSettings.activeEngine === "acp-cli" && Boolean(getAntigravitySettings().enabled);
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

    // Top-level sidebar badges: Agent & Providers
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
    syncAgentDetailHeader();
    updateSettingsFooterButton();
    if (localState.aiModalTab === "agent") {
      if (engine === "pi-byok" && dom.selByokPreset) {
        const curPreset = (dom.selByokPreset.value || settingsState.aiSettings.byok.presetId) as ByokPresetId;
        void loadByokModelsForPreset(curPreset, { forceRefresh: false });
      }
    }
  }

  function setAiModalTab(tab: SettingsModalTab): void {
    if (localState.aiModalTab !== tab) {
      void flushPendingAgentAutosave();
    }
    if (localState.aiModalTab === "studio" && tab !== "studio") invalidateStudioRequests();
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
      void refreshGodotStatus();
    } else if (tab === "providers") {
      providersPanel.render();
    } else if (tab === "mcp") {
      renderMcpSettingsPanel();
    } else if (tab === "diagnostics") {
      renderDiagnosticsSettingsPanel();
    } else if (tab === "studio") {
      syncStudioLocaleUi();
      syncStudioUiModeControls();
      syncGodotPluginVisibility();
      refreshStudioForProject();
    } else if (tab === "agent") {
      setAgentEngineTab(localState.agentEngineTab);
      syncAgentViewVisibility();
    }
  }

  /* ==================== CAPABILITY-DRIVEN PROVIDERS REGISTRY UI ==================== */

  const BYOK_KEY_GUIDES: Record<string, string> = {
    google: "获取或查看 Gemini API Key：aistudio.google.com/apikey（官方地址已内置，保存后自动拉取全部可用模型）",
    openai: "获取 OpenAI API Key：platform.openai.com/api-keys（官方地址已内置，保存后自动拉取模型列表）",
    anthropic: "获取 Claude API Key：console.anthropic.com/settings/keys（官方地址已内置）",
    deepseek: "获取 DeepSeek API Key：platform.deepseek.com/api_keys（官方地址已内置）",
    openrouter: "获取 OpenRouter API Key：openrouter.ai/keys（一个 Key 调用多家模型）",
    "custom-openai": "兼容中转 / 本地 Ollama / 自建网关：填写下方 Base URL 后可点「刷新模型」自动拉取列表。",
  };

  function formatContextBadge(tokens?: number): string | null {
    if (!tokens || tokens <= 0) return null;
    if (tokens >= 1_000_000) {
      const m = tokens / 1_000_000;
      return `${m >= 2 || Math.abs(m - Math.round(m)) < 0.08 ? Math.round(m) : m.toFixed(1)}M`;
    }
    if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
    return String(tokens);
  }

  function getFallbackCatalogForPreset(presetId: ByokPresetId): ByokModelDiscoveryResult {
    const preset = localState.byokPresets.find((p) => p.id === presetId) ?? localState.byokPresets[0];
    const models: ByokModelCatalogItem[] = (preset?.suggestedModels ?? []).map((id) => ({
      id,
      name: id,
      providerId: preset?.providerId ?? presetId,
      source: "preset",
      recommended: true,
    }));
    return {
      presetId,
      providerId: preset?.providerId ?? presetId,
      source: "preset",
      models,
      fetchedAt: "",
    };
  }

  function syncByokFeedbackVisibility(): void {
    const hasTest = dom.byokTestStatus.textContent?.trim().length ?? 0;
    const hasWarn = dom.byokModelsWarning.textContent?.trim().length ?? 0;
    dom.byokFeedbackLine.classList.toggle("hidden", hasTest === 0 && hasWarn === 0);
  }

  function syncByokSelectedSummary(presetId: ByokPresetId): void {
    const selectedId = dom.inpByokModel.value.trim();
    const catalog = localState.byokModelsByPreset.get(presetId) ?? getFallbackCatalogForPreset(presetId);
    const found = catalog.models.find((m) => m.id === selectedId);
    dom.byokSelectedModelName.textContent = found?.name ?? (selectedId || "未选择");
    dom.byokSelectedModelId.textContent =
      selectedId && found && found.name !== selectedId ? selectedId : selectedId ? "" : "";
    if (selectedId && (!found || found.name !== selectedId)) {
      dom.byokSelectedModelId.textContent = selectedId;
    }
  }

  function renderByokModelPicker(presetId: ByokPresetId): void {
    const catalog = localState.byokModelsByPreset.get(presetId) ?? getFallbackCatalogForPreset(presetId);
    const loading = localState.byokModelsLoadingPreset === presetId;
    const selectedId = dom.inpByokModel.value.trim();
    const query = localState.byokModelSearch.trim();
    const qLower = query.toLowerCase();

    if (loading) {
      dom.byokModelsSource.textContent = "正在拉取模型…";
      dom.byokModelsSource.classList.remove("saved");
    } else if (catalog.source === "live") {
      dom.byokModelsSource.textContent = `在线同步 · ${catalog.models.length} 个模型`;
      dom.byokModelsSource.classList.add("saved");
    } else if (catalog.source === "builtin") {
      dom.byokModelsSource.textContent = `内置目录 · ${catalog.models.length} 个模型`;
      dom.byokModelsSource.classList.remove("saved");
    } else {
      dom.byokModelsSource.textContent = `预设推荐 · ${catalog.models.length} 个`;
      dom.byokModelsSource.classList.remove("saved");
    }
    dom.btnByokRefreshModels.disabled = loading;
    dom.byokModelsWarning.textContent = catalog.warning ?? "";
    syncByokFeedbackVisibility();
    syncByokSelectedSummary(presetId);

    const listItems: ByokModelCatalogItem[] = [...catalog.models];
    if (selectedId && !listItems.some((m) => m.id === selectedId)) {
      listItems.unshift({
        id: selectedId,
        name: selectedId,
        providerId: catalog.providerId,
        source: "preset",
      });
    }

    const filtered = qLower
      ? listItems.filter(
          (m) => m.id.toLowerCase().includes(qLower) || m.name.toLowerCase().includes(qLower),
        )
      : listItems;

    dom.byokModelList.innerHTML = "";
    const capped = filtered.slice(0, 150);

    for (const model of capped) {
      const isSelected = model.id === selectedId;
      const isCustomPinned = !catalog.models.some((m) => m.id === model.id);
      const row = document.createElement("button");
      row.type = "button";
      row.role = "option";
      row.className = "byok-model-row";
      row.classList.toggle("selected", isSelected);
      row.setAttribute("aria-selected", String(isSelected));
      row.dataset.modelId = model.id;

      const main = document.createElement("div");
      main.className = "byok-model-row-main";
      const top = document.createElement("div");
      top.className = "byok-model-row-top";
      const nameSpan = document.createElement("span");
      nameSpan.className = "byok-model-row-name";
      nameSpan.textContent = model.name;
      top.appendChild(nameSpan);
      if (model.recommended) {
        const rec = document.createElement("span");
        rec.className = "byok-model-pill rec";
        rec.textContent = "推荐";
        top.appendChild(rec);
      } else if (isCustomPinned) {
        const cust = document.createElement("span");
        cust.className = "byok-model-pill custom";
        cust.textContent = "自定义";
        top.appendChild(cust);
      }
      main.appendChild(top);
      if (model.name !== model.id) {
        const idSpan = document.createElement("span");
        idSpan.className = "byok-model-row-id";
        idSpan.textContent = model.id;
        main.appendChild(idSpan);
      }

      const meta = document.createElement("div");
      meta.className = "byok-model-row-meta";
      const ctx = formatContextBadge(model.contextWindow);
      if (ctx) {
        const p = document.createElement("span");
        p.className = "byok-model-pill";
        p.textContent = ctx;
        meta.appendChild(p);
      }
      if (model.reasoning) {
        const p = document.createElement("span");
        p.className = "byok-model-pill";
        p.textContent = "思考";
        meta.appendChild(p);
      }
      if (model.supportsImages) {
        const p = document.createElement("span");
        p.className = "byok-model-pill";
        p.textContent = "视觉";
        meta.appendChild(p);
      }
      const check = document.createElement("span");
      check.className = "byok-model-check";
      check.textContent = isSelected ? "✓" : "";
      meta.appendChild(check);

      row.append(main, meta);
      row.addEventListener("click", () => {
        dom.inpByokModel.value = model.id;
        dom.byokTestStatus.textContent = "";
        renderByokModelPicker(presetId);
        const preset = localState.byokPresets.find((p) => p.id === presetId);
        const pid = preset?.providerId ?? presetId;
        const configured = hasConfiguredByokProvider(pid);
        const shouldPromote = configured && (settingsState.aiSettings.activeEngine === "pi-byok" || !isAiReady());
        triggerImmediateAgentAutosave({
          ...(configured && !isAiReady() ? { overrideActiveEngine: "pi-byok", refreshCaps: true } : {}),
          promoteSelectedByok: shouldPromote,
        });
      });
      dom.byokModelList.appendChild(row);
    }

    // Allow 1-click custom model ID entry whenever user's search query isn't an exact match
    if (query && !listItems.some((m) => m.id.toLowerCase() === qLower)) {
      const customRow = document.createElement("button");
      customRow.type = "button";
      customRow.className = "byok-model-row custom-entry";
      const main = document.createElement("div");
      main.className = "byok-model-row-main";
      const nameSpan = document.createElement("span");
      nameSpan.className = "byok-model-row-name";
      nameSpan.textContent = `使用自定义模型 ID：「${query}」`;
      const idSpan = document.createElement("span");
      idSpan.className = "byok-model-row-id";
      idSpan.textContent = "列表未收录的预览版或私有中转模型也可直接使用";
      main.append(nameSpan, idSpan);
      customRow.appendChild(main);
      customRow.addEventListener("click", () => {
        dom.inpByokModel.value = query;
        localState.byokModelSearch = "";
        dom.inpByokModelSearch.value = "";
        dom.byokTestStatus.textContent = "";
        renderByokModelPicker(presetId);
        const preset = localState.byokPresets.find((p) => p.id === presetId);
        const pid = preset?.providerId ?? presetId;
        const configured = hasConfiguredByokProvider(pid);
        const shouldPromote = configured && (settingsState.aiSettings.activeEngine === "pi-byok" || !isAiReady());
        triggerImmediateAgentAutosave({
          ...(configured && !isAiReady() ? { overrideActiveEngine: "pi-byok", refreshCaps: true } : {}),
          promoteSelectedByok: shouldPromote,
        });
      });
      dom.byokModelList.appendChild(customRow);
    } else if (capped.length === 0) {
      const empty = document.createElement("div");
      empty.className = "byok-model-empty";
      empty.textContent = loading ? "正在从服务商拉取模型列表…" : "暂无匹配模型";
      dom.byokModelList.appendChild(empty);
    } else if (filtered.length > capped.length) {
      const more = document.createElement("div");
      more.className = "byok-model-empty";
      more.textContent = `仅展示前 ${capped.length} 个（共 ${filtered.length} 个），请输入关键词快速筛选`;
      dom.byokModelList.appendChild(more);
    }
  }

  async function loadByokModelsForPreset(
    presetId: ByokPresetId,
    opts?: { forceRefresh?: boolean; silent?: boolean },
  ): Promise<ByokModelDiscoveryResult | null> {
    if (typeof desktop.listByokModels !== "function") {
      return null;
    }
    const preset = localState.byokPresets.find((p) => p.id === presetId);
    const isCustom = presetId === "custom-openai";
    const seq = ++localState.byokModelLoadSeq;
    if (!opts?.silent) {
      localState.byokModelsLoadingPreset = presetId;
      if (dom.selByokPreset.value === presetId) {
        renderByokModelPicker(presetId);
      }
    }
    try {
      const res = await desktop.listByokModels({
        presetId,
        ...(preset ? { providerId: preset.providerId } : {}),
        ...(isCustom && dom.inpByokBaseUrl.value.trim() ? { baseUrl: dom.inpByokBaseUrl.value.trim() } : {}),
        ...(isCustom && dom.selByokProtocol.value
          ? { apiProtocol: dom.selByokProtocol.value as ByokApiProtocol }
          : preset?.defaultApiProtocol
            ? { apiProtocol: preset.defaultApiProtocol }
            : {}),
        ...(opts?.forceRefresh ? { forceRefresh: true } : {}),
      });
      localState.byokModelsByPreset.set(presetId, res);
      if (seq === localState.byokModelLoadSeq && localState.byokModelsLoadingPreset === presetId) {
        localState.byokModelsLoadingPreset = null;
      }
      if (dom.aiSettingsModal.classList.contains("open") && dom.selByokPreset.value === presetId) {
        renderByokModelPicker(presetId);
      }
      if (localState.modelSwitcherOpen) {
        renderModelSwitcherList();
      }
      updateAiFooterChrome();
      return res;
    } catch {
      if (seq === localState.byokModelLoadSeq && localState.byokModelsLoadingPreset === presetId) {
        localState.byokModelsLoadingPreset = null;
      }
      if (dom.aiSettingsModal.classList.contains("open") && dom.selByokPreset.value === presetId) {
        renderByokModelPicker(presetId);
      }
      return null;
    }
  }

  function snapshotCurrentByokProfileDraft(): void {
    const curId = dom.selByokPreset.value as ByokPresetId;
    if (!curId) return;
    const isCustom = curId === "custom-openai";
    const modelId = dom.inpByokModel.value.trim();
    const baseUrl = isCustom ? dom.inpByokBaseUrl.value.trim() : "";
    const apiProtocol = isCustom ? (dom.selByokProtocol.value as ByokApiProtocol | "") : "";
    const thinkingLevel = dom.selByokThinking.value as ByokThinkingLevel | "";
    localState.byokProfileDrafts[curId] = {
      ...(modelId ? { modelId } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiProtocol ? { apiProtocol } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
    };
  }

  function renderByokProviderCards(selectedId: ByokPresetId): void {
    dom.byokProviderGrid.innerHTML = "";
    for (const preset of localState.byokPresets) {
      const hasKey = localState.configuredProviders.includes(preset.providerId);
      const card = document.createElement("button");
      card.type = "button";
      card.className = "byok-provider-card";
      card.dataset.presetId = preset.id;
      card.classList.toggle("selected", preset.id === selectedId);
      const nameEl = document.createElement("span");
      nameEl.className = "byok-provider-name";
      nameEl.textContent = preset.displayName;
      const statusEl = document.createElement("span");
      statusEl.className = hasKey ? "byok-provider-status saved" : "byok-provider-status";
      statusEl.textContent = hasKey ? "已存 Key" : "未配置";
      card.append(nameEl, statusEl);
      card.addEventListener("click", () => {
        if (dom.selByokPreset.value === preset.id) return;
        snapshotCurrentByokProfileDraft();
        dom.selByokPreset.value = preset.id;
        dom.inpByokSecret.value = "";
        dom.byokTestStatus.textContent = "";
        localState.byokModelSearch = "";
        dom.inpByokModelSearch.value = "";
        renderByokPresetFields(preset.id, false);
        void loadByokModelsForPreset(preset.id, { forceRefresh: false });
        if (hasConfiguredByokProvider(preset.providerId) && settingsState.aiSettings.activeEngine === "pi-byok") {
          triggerImmediateAgentAutosave({ promoteSelectedByok: true, refreshCaps: true });
        }
      });
      dom.byokProviderGrid.appendChild(card);
    }
  }

  function renderByokPresetFields(presetId: ByokPresetId, keepExistingValues = false): void {
    const preset = localState.byokPresets.find((p) => p.id === presetId) ?? localState.byokPresets[0];
    if (!preset) return;
    if (!keepExistingValues) {
      const profile = resolveByokProfileForPreset(
        settingsState.aiSettings,
        localState.byokPresets,
        preset.id,
        localState.byokProfileDrafts,
      );
      dom.inpByokModel.value = profile.modelId;
      dom.inpByokBaseUrl.value = preset.id === "custom-openai" ? profile.baseUrl : "";
      dom.selByokProtocol.value = preset.id === "custom-openai" ? profile.apiProtocol : "";
      dom.selByokThinking.value = profile.thinkingLevel;
    }
    const isCustom = preset.id === "custom-openai";
    dom.byokCustomEndpointBox.classList.toggle("hidden", !isCustom);
    dom.inpByokBaseUrl.placeholder = preset.defaultBaseUrl || "https://your-endpoint.example/v1";

    renderByokProviderCards(preset.id);
    renderByokModelPicker(preset.id);

    const hasKey = localState.configuredProviders.includes(preset.providerId);
    dom.byokSecretSectionTitle.textContent = `2. ${preset.displayName} API Key`;
    dom.byokKeyBadge.textContent = hasKey ? "已存 Key（加密）" : "未保存";
    dom.byokKeyBadge.classList.toggle("saved", hasKey);
    dom.btnByokDeleteKey.classList.toggle("hidden", !hasKey);
    dom.btnByokSaveFetch.classList.toggle("hidden", dom.inpByokSecret.value.trim().length === 0);
    dom.inpByokSecret.placeholder = hasKey
      ? "已独立加密保存（如需更换，粘贴新 Key 后点右侧保存覆盖）"
      : `粘贴 ${preset.displayName} API Key，点右侧保存并自动拉取全部模型…`;
    dom.byokKeyGuide.textContent = BYOK_KEY_GUIDES[preset.id] ?? "";
    syncAgentDetailHeader();
    updateSettingsFooterButton();
    updateSettingsNavBadges();
  }

  async function persistPendingByokSecretIfPresent(providerId: string): Promise<boolean> {
    const pendingSecret = dom.inpByokSecret.value.trim();
    if (!pendingSecret) return false;
    const res = await desktop.setProviderSecret({ providerId, secret: pendingSecret });
    localState.configuredProviders = res.configuredProviders;
    dom.inpByokSecret.value = "";
    dom.btnByokSaveFetch.classList.add("hidden");
    renderByokPresetFields(dom.selByokPreset.value as ByokPresetId, true);
    await refreshMediaCapabilities();
    updateAiFooterChrome();
    return true;
  }

  function closeModelSwitcher(): void {
    if (!localState.modelSwitcherOpen) return;
    localState.modelSwitcherOpen = false;
    dom.modelSwitcherPopover.classList.add("hidden");
    dom.btnComposerAi.classList.remove("open");
  }

  async function loadCustomLlmModels(
    custom: CustomProviderConfig,
    opts?: { forceRefresh?: boolean },
  ): Promise<ByokModelDiscoveryResult | null> {
    if (typeof desktop.listByokModels !== "function") return null;
    try {
      const res = await desktop.listByokModels({
        presetId: "custom-openai",
        providerId: custom.id,
        baseUrl: custom.baseUrl,
        apiProtocol: custom.llmProtocol,
        ...(opts?.forceRefresh ? { forceRefresh: true } : {}),
      });
      localState.customLlmModelsById.set(custom.id, res);
      if (localState.modelSwitcherOpen) renderModelSwitcherList();
      updateAiFooterChrome();
      return res;
    } catch {
      return null;
    }
  }

  function openModelSwitcher(): void {
    localState.modelSwitcherOpen = true;
    localState.modelSwitcherSearch = "";
    dom.inpSwitcherSearch.value = "";
    dom.modelSwitcherPopover.classList.remove("hidden");
    dom.btnComposerAi.classList.add("open");
    renderModelSwitcherList();
    dom.inpSwitcherSearch.focus();
    // Background-refresh configured provider catalogs, custom LLM providers, Codex, and Claude Code if needed
    if (!localState.codexStatus && settingsState.aiSettings.codex.enabled) {
      void desktop.probeCodexStatus().then((st) => {
        localState.codexStatus = st;
        if (localState.modelSwitcherOpen) renderModelSwitcherList();
        updateAiFooterChrome();
      }).catch(() => {});
    }
    if (!localState.claudeStatus && typeof desktop.probeClaudeCodeStatus === "function") {
      void desktop.probeClaudeCodeStatus().then((st) => {
        localState.claudeStatus = st;
        if (localState.modelSwitcherOpen) renderModelSwitcherList();
        updateAiFooterChrome();
      }).catch(() => {});
    }
    if (!localState.antigravityStatus && typeof desktop.probeAcpAgentStatus === "function") {
      void desktop.probeAcpAgentStatus({ agentId: "antigravity" }).then((st) => {
        localState.antigravityStatus = st;
        if (localState.modelSwitcherOpen) renderModelSwitcherList();
        updateAiFooterChrome();
      }).catch(() => {});
    }
    for (const preset of localState.byokPresets) {
      if (localState.configuredProviders.includes(preset.providerId) && !localState.byokModelsByPreset.has(preset.id)) {
        void loadByokModelsForPreset(preset.id, { forceRefresh: false, silent: true });
      }
    }
    for (const custom of getConnectedCustomLlmProviders()) {
      if (!localState.customLlmModelsById.has(custom.id)) {
        void loadCustomLlmModels(custom, { forceRefresh: false });
      }
    }
  }

  async function quickSwitchCustomLlmModel(
    custom: CustomProviderConfig,
    modelId: string,
    modelName: string,
  ): Promise<void> {
    const prevProfiles: Record<string, ByokProviderProfile> = {
      ...(settingsState.aiSettings.byok.providerProfiles ?? {}),
    };
    const currentKey = resolveByokProfileStorageKey(settingsState.aiSettings.byok);
    prevProfiles[currentKey] = {
      ...prevProfiles[currentKey],
      modelId: settingsState.aiSettings.byok.modelId,
      ...(settingsState.aiSettings.byok.baseUrl ? { baseUrl: settingsState.aiSettings.byok.baseUrl } : {}),
      ...(settingsState.aiSettings.byok.apiProtocol ? { apiProtocol: settingsState.aiSettings.byok.apiProtocol } : {}),
      ...(settingsState.aiSettings.byok.thinkingLevel ? { thinkingLevel: settingsState.aiSettings.byok.thinkingLevel } : {}),
    };

    const savedCustomProfile = prevProfiles[custom.id];
    const resolvedThinking =
      settingsState.aiSettings.byok.providerId === custom.id
        ? settingsState.aiSettings.byok.thinkingLevel ?? savedCustomProfile?.thinkingLevel
        : savedCustomProfile?.thinkingLevel;

    prevProfiles[custom.id] = {
      ...prevProfiles[custom.id],
      modelId,
      baseUrl: custom.baseUrl,
      apiProtocol: custom.llmProtocol,
      ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
    };

    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      activeEngine: "pi-byok",
      byok: {
        presetId: "custom-openai",
        providerId: custom.id,
        modelId,
        baseUrl: custom.baseUrl,
        apiProtocol: custom.llmProtocol,
        ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
        providerProfiles: prevProfiles,
      },
    };
    closeModelSwitcher();
    try {
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      await refreshMediaCapabilities();
      updateAiFooterChrome();
      shell.showToast(`已切换至 ${custom.displayName} · ${modelName}`);
    } catch (err) {
      shell.showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function quickSwitchCodexModel(modelId: string, label: string): Promise<void> {
    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      activeEngine: "codex-cli",
      codex: {
        ...settingsState.aiSettings.codex,
        enabled: true,
        modelId,
      },
    };
    closeModelSwitcher();
    try {
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      await refreshMediaCapabilities();
      updateAiFooterChrome();
      shell.showToast(`已切换至 本机 Codex · ${label}`);
    } catch (err) {
      shell.showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function quickSwitchClaudeCodeModel(modelId: string, label: string): Promise<void> {
    const prevClaude = settingsState.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      activeEngine: "claude-code",
      claudeCode: {
        ...prevClaude,
        enabled: true,
        modelId,
      },
    };
    closeModelSwitcher();
    try {
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      await refreshMediaCapabilities();
      updateAiFooterChrome();
      shell.showToast(`已切换至 Claude Code · ${label}`);
    } catch (err) {
      shell.showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function quickSwitchAntigravityModel(modelId: string, label: string): Promise<void> {
    const prevAcp = settingsState.aiSettings.acp ?? DEFAULT_ACP_SETTINGS;
    const prevAg = getAntigravitySettings();
    const supportedEfforts = getAntigravitySupportedEfforts(modelId);
    const keepEffort =
      prevAg.effort && supportedEfforts.includes(prevAg.effort) ? prevAg.effort : undefined;
    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      activeEngine: "acp-cli",
      acp: {
        activeAgentId: "antigravity",
        agents: {
          ...(prevAcp.agents ?? {}),
          antigravity: {
            ...prevAg,
            enabled: true,
            modelId,
            effort: keepEffort,
          },
        },
      },
    };
    closeModelSwitcher();
    try {
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      await refreshMediaCapabilities();
      updateAiFooterChrome();
      shell.showToast(`已切换至 Antigravity · ${label}`);
    } catch (err) {
      shell.showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function quickSwitchByokModel(
    preset: ByokPresetDefinition,
    model: ByokModelCatalogItem,
  ): Promise<void> {
    const prevProfiles: Record<string, ByokProviderProfile> = {
      ...(settingsState.aiSettings.byok.providerProfiles ?? {}),
    };
    // Preserve current active provider's profile under providerId || presetId so switching away
    // from a custom LLM provider never corrupts providerProfiles["custom-openai"].
    const currentProfileKey = resolveByokProfileStorageKey(settingsState.aiSettings.byok);
    prevProfiles[currentProfileKey] = {
      ...prevProfiles[currentProfileKey],
      modelId: settingsState.aiSettings.byok.modelId,
      ...(settingsState.aiSettings.byok.baseUrl ? { baseUrl: settingsState.aiSettings.byok.baseUrl } : {}),
      ...(settingsState.aiSettings.byok.apiProtocol ? { apiProtocol: settingsState.aiSettings.byok.apiProtocol } : {}),
      ...(settingsState.aiSettings.byok.thinkingLevel ? { thinkingLevel: settingsState.aiSettings.byok.thinkingLevel } : {}),
    };

    const targetProfile = resolveByokProfileForPreset(settingsState.aiSettings, localState.byokPresets, preset.id);
    const resolvedBaseUrl = preset.id === "custom-openai" ? targetProfile.baseUrl : "";
    const resolvedProtocol =
      (preset.id === "custom-openai" && targetProfile.apiProtocol ? targetProfile.apiProtocol : undefined) ??
      preset.defaultApiProtocol;
    const isSameActivePreset =
      preset.id === settingsState.aiSettings.byok.presetId &&
      preset.providerId === settingsState.aiSettings.byok.providerId;
    const resolvedThinking = isSameActivePreset
      ? settingsState.aiSettings.byok.thinkingLevel ?? (targetProfile.thinkingLevel || undefined)
      : targetProfile.thinkingLevel || undefined;

    prevProfiles[preset.id] = {
      ...prevProfiles[preset.id],
      modelId: model.id,
      ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
      ...(resolvedProtocol ? { apiProtocol: resolvedProtocol } : {}),
      ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
    };

    const nextSettings: AiSettings = {
      ...settingsState.aiSettings,
      activeEngine: "pi-byok",
      byok: {
        presetId: preset.id,
        providerId: preset.providerId,
        modelId: model.id,
        ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
        apiProtocol: resolvedProtocol,
        ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
        providerProfiles: prevProfiles,
      },
    };
    closeModelSwitcher();
    try {
      settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
      await refreshMediaCapabilities();
      updateAiFooterChrome();
      shell.showToast(`已切换至 ${preset.displayName} · ${model.name}`);
    } catch (err) {
      shell.showToast(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function renderModelSwitcherThinkingPills(): void {
    const engine = settingsState.aiSettings.activeEngine;
    const isCodex = engine === "codex-cli";
    const isClaude = engine === "claude-code";
    const isAcp = engine === "acp-cli";
    const agSettings = getAntigravitySettings();
    const acpEfforts = isAcp ? getAntigravitySupportedEfforts(agSettings.modelId ?? "") : [];
    const current = isCodex
      ? settingsState.aiSettings.codex.reasoningEffort ?? ""
      : isClaude
        ? settingsState.aiSettings.claudeCode?.effort ?? ""
        : isAcp
          ? (agSettings.effort && acpEfforts.includes(agSettings.effort) ? agSettings.effort : "")
          : settingsState.aiSettings.byok.thinkingLevel ?? "";
    const options: Array<{ value: string; label: string }> = isCodex
      ? [
          { value: "", label: "自动" },
          { value: "low", label: "快速" },
          { value: "medium", label: "均衡" },
          { value: "high", label: "深度" },
          { value: "xhigh", label: "极限" },
          { value: "max", label: "极限" },
        ]
      : isClaude
        ? [
            { value: "", label: "自动" },
            { value: "low", label: "快速" },
            { value: "medium", label: "均衡" },
            { value: "high", label: "深度" },
            { value: "max", label: "极限" },
          ]
        : isAcp
          ? [
              { value: "", label: "自动" },
              ...acpEfforts.map((eff) => ({ value: eff, label: THINKING_SHORT_LABELS[eff] ?? eff })),
            ]
          : [
              { value: "", label: "自动" },
              { value: "off", label: "关闭" },
              { value: "low", label: "快速" },
              { value: "medium", label: "均衡" },
              { value: "high", label: "深度" },
              { value: "xhigh", label: "极限" },
            ];
    dom.modelSwitcherThinkingPills.innerHTML = "";
    for (const opt of options) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "radio";
      btn.className = "switcher-thinking-pill";
      const active = current === opt.value;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
      btn.dataset.thinkingValue = opt.value;
      btn.textContent = opt.label;
      btn.addEventListener("click", async () => {
        if (current === opt.value) return;
        let nextSettings: AiSettings;
        if (isCodex) {
          nextSettings = {
            ...settingsState.aiSettings,
            codex: {
              ...settingsState.aiSettings.codex,
              ...(opt.value ? { reasoningEffort: opt.value } : { reasoningEffort: undefined }),
            },
          };
        } else if (isClaude) {
          const prevClaude = settingsState.aiSettings.claudeCode ?? { ...DEFAULT_CLAUDE_CODE_SETTINGS };
          nextSettings = {
            ...settingsState.aiSettings,
            claudeCode: {
              ...prevClaude,
              ...(opt.value ? { effort: opt.value as ClaudeCodeEffort } : { effort: undefined }),
            },
          };
        } else if (isAcp) {
          const prevAcp = settingsState.aiSettings.acp ?? DEFAULT_ACP_SETTINGS;
          const prevAg = getAntigravitySettings();
          nextSettings = {
            ...settingsState.aiSettings,
            acp: {
              activeAgentId: prevAcp.activeAgentId || "antigravity",
              agents: {
                ...(prevAcp.agents ?? {}),
                antigravity: {
                  ...prevAg,
                  effort: opt.value || undefined,
                },
              },
            },
          };
        } else {
          const profileKey = resolveByokProfileStorageKey(settingsState.aiSettings.byok);
          const prevProfiles: Record<string, ByokProviderProfile> = {
            ...(settingsState.aiSettings.byok.providerProfiles ?? {}),
          };
          prevProfiles[profileKey] = {
            ...prevProfiles[profileKey],
            modelId: settingsState.aiSettings.byok.modelId,
            ...(opt.value
              ? { thinkingLevel: opt.value as ByokThinkingLevel }
              : { thinkingLevel: undefined }),
          };
          nextSettings = {
            ...settingsState.aiSettings,
            byok: {
              ...settingsState.aiSettings.byok,
              ...(opt.value
                ? { thinkingLevel: opt.value as ByokThinkingLevel }
                : { thinkingLevel: undefined }),
              providerProfiles: prevProfiles,
            },
          };
        }
        try {
          settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
          updateAiFooterChrome();
          renderModelSwitcherThinkingPills();
          shell.showToast(`思考强度已设为：${opt.label}`);
        } catch (err) {
          shell.showToast(`更新思考强度失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });
      dom.modelSwitcherThinkingPills.appendChild(btn);
    }

    renderModelSwitcherSpeedPills();
  }

  function renderModelSwitcherSpeedPills(): void {
    const isCodex = settingsState.aiSettings.activeEngine === "codex-cli";
    dom.modelSwitcherSpeedRow.classList.toggle("hidden", !isCodex);
    if (!isCodex) return;

    const current = settingsState.aiSettings.codex.serviceTier ?? "";
    const activeModelId = settingsState.aiSettings.codex.modelId ?? "";
    const probedModel = localState.codexStatus?.models.find((m) => m.id === activeModelId);
    const knownTiers = probedModel?.serviceTiers ?? [];
    const supportsTier = (tierId: string): boolean =>
      !tierId || knownTiers.length === 0 || knownTiers.some((t) => t.id === tierId);

    const speedOptions: Array<{ value: string; label: string; title: string }> = [
      { value: "", label: "普通", title: "标准速度（默认用量）" },
      { value: "priority", label: "Fast", title: "约 2x 响应速度（更高用量）" },
      { value: "ultrafast", label: "Ultra Fast", title: "极速响应（需当前模型支持）" },
    ];
    dom.modelSwitcherSpeedPills.replaceChildren();
    for (const opt of speedOptions) {
      const supported = supportsTier(opt.value);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "radio";
      btn.className = "switcher-thinking-pill";
      const active = current === opt.value;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
      btn.dataset.speedValue = opt.value;
      btn.disabled = !supported && !active;
      btn.title = supported ? opt.title : `${activeModelId || "当前模型"} 暂未声明支持 ${opt.label}`;
      btn.textContent = opt.label;
      btn.addEventListener("click", async () => {
        if (current === opt.value) return;
        const nextSettings: AiSettings = {
          ...settingsState.aiSettings,
          codex: {
            ...settingsState.aiSettings.codex,
            ...(opt.value ? { serviceTier: opt.value } : { serviceTier: undefined }),
          },
        };
        try {
          settingsState.aiSettings = await desktop.saveAiSettings(nextSettings);
          updateAiFooterChrome();
          renderModelSwitcherSpeedPills();
          shell.showToast(`Codex 速度已设为：${opt.label}`);
        } catch (err) {
          shell.showToast(`更新速度档位失败：${err instanceof Error ? err.message : String(err)}`);
        }
      });
      dom.modelSwitcherSpeedPills.appendChild(btn);
    }
  }

  const FALLBACK_CLAUDE_CODE_MODELS = [
    { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6" },
    { id: "claude-opus-4-6", displayName: "Claude Opus 4.6" },
    { id: "claude-haiku-4-5", displayName: "Claude Haiku 4.5" },
  ] as const;

  const FALLBACK_ANTIGRAVITY_MODELS = [
    { id: "gemini-4-neon", displayName: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-4-carbon", displayName: "Gemini 4 Carbon", efforts: ["low", "medium", "high"] },
    { id: "claude-opus-5-5", displayName: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },
    { id: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"] },
  ] as const;

  function renderModelSwitcherList(): void {
    renderModelSwitcherThinkingPills();
    const q = localState.modelSwitcherSearch.trim().toLowerCase();
    dom.modelSwitcherList.innerHTML = "";
    let totalShown = 0;

    // 1. Local Codex CLI group (when enabled or already detected & signed in)
    const showCodex =
      settingsState.aiSettings.codex.enabled ||
      Boolean(localState.codexStatus?.found && localState.codexStatus.compatible && localState.codexStatus.signedIn);
    if (showCodex) {
      const codexModels = [...(localState.codexStatus?.models ?? [])];
      const currentCodexId = settingsState.aiSettings.codex.modelId ?? "";
      if (currentCodexId && !codexModels.some((m) => m.id === currentCodexId)) {
        codexModels.unshift({ id: currentCodexId, displayName: currentCodexId, reasoningEfforts: [], serviceTiers: [] });
      }
      if (codexModels.length === 0) {
        codexModels.push({ id: "gpt-6.2-sol", displayName: "默认模型", reasoningEfforts: [], serviceTiers: [] });
      }
      const matchingCodex = q
        ? codexModels.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.displayName.toLowerCase().includes(q) ||
              "codex".includes(q),
          )
        : codexModels;
      if (matchingCodex.length > 0) {
        const head = document.createElement("div");
        head.className = "model-switcher-group-title";
        const left = document.createElement("span");
        left.textContent = "本机 Codex CLI（免 Key）";
        const right = document.createElement("span");
        right.className = "switcher-key-badge";
        right.textContent = "本机";
        head.append(left, right);
        dom.modelSwitcherList.appendChild(head);
        for (const m of matchingCodex.slice(0, 12)) {
          const active =
            settingsState.aiSettings.activeEngine === "codex-cli" &&
            settingsState.aiSettings.codex.enabled &&
            (settingsState.aiSettings.codex.modelId === m.id || (!settingsState.aiSettings.codex.modelId && m === matchingCodex[0]));
          const btn = document.createElement("button");
          btn.type = "button";
          btn.role = "menuitemradio";
          btn.className = "model-switcher-item";
          btn.classList.toggle("active", active);
          btn.setAttribute("aria-checked", String(active));
          const main = document.createElement("div");
          main.className = "model-switcher-item-main";
          const nameEl = document.createElement("span");
          nameEl.className = "model-switcher-item-name";
          nameEl.textContent = m.displayName;
          main.appendChild(nameEl);
          if (m.displayName !== m.id) {
            const idEl = document.createElement("span");
            idEl.className = "model-switcher-item-id";
            idEl.textContent = m.id;
            main.appendChild(idEl);
          }
          btn.appendChild(main);
          if (active) {
            const chk = document.createElement("span");
            chk.className = "model-switcher-check";
            chk.textContent = "✓";
            btn.appendChild(chk);
          }
          btn.addEventListener("click", () => void quickSwitchCodexModel(m.id, m.displayName));
          dom.modelSwitcherList.appendChild(btn);
          totalShown++;
        }
      }
    }

    // 2. Local Claude Code CLI group (when enabled or detected & signed in)
    const showClaude =
      Boolean(settingsState.aiSettings.claudeCode?.enabled) ||
      Boolean(localState.claudeStatus?.found && localState.claudeStatus.compatible && localState.claudeStatus.signedIn);
    if (showClaude) {
      const claudeModels: Array<{ id: string; displayName: string }> = [
        ...(localState.claudeStatus?.models?.length ? localState.claudeStatus.models : FALLBACK_CLAUDE_CODE_MODELS),
      ];
      const currentClaudeId = settingsState.aiSettings.claudeCode?.modelId ?? "";
      if (currentClaudeId && !claudeModels.some((m) => m.id === currentClaudeId)) {
        claudeModels.unshift({ id: currentClaudeId, displayName: currentClaudeId });
      }
      const matchingClaude = q
        ? claudeModels.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.displayName.toLowerCase().includes(q) ||
              "claude".includes(q) ||
              "claude code".includes(q),
          )
        : claudeModels;
      if (matchingClaude.length > 0) {
        const head = document.createElement("div");
        head.className = "model-switcher-group-title";
        const left = document.createElement("span");
        left.textContent = "本机 Claude Code CLI（免 Key）";
        const right = document.createElement("span");
        right.className = "switcher-key-badge";
        right.textContent = "本机";
        head.append(left, right);
        dom.modelSwitcherList.appendChild(head);
        for (const m of matchingClaude.slice(0, 12)) {
          const active =
            settingsState.aiSettings.activeEngine === "claude-code" &&
            Boolean(settingsState.aiSettings.claudeCode?.enabled) &&
            (settingsState.aiSettings.claudeCode?.modelId === m.id ||
              (!settingsState.aiSettings.claudeCode?.modelId && m === matchingClaude[0]));
          const btn = document.createElement("button");
          btn.type = "button";
          btn.role = "menuitemradio";
          btn.className = "model-switcher-item";
          btn.classList.toggle("active", active);
          btn.setAttribute("aria-checked", String(active));
          const main = document.createElement("div");
          main.className = "model-switcher-item-main";
          const nameEl = document.createElement("span");
          nameEl.className = "model-switcher-item-name";
          nameEl.textContent = m.displayName;
          main.appendChild(nameEl);
          if (m.displayName !== m.id) {
            const idEl = document.createElement("span");
            idEl.className = "model-switcher-item-id";
            idEl.textContent = m.id;
            main.appendChild(idEl);
          }
          btn.appendChild(main);
          if (active) {
            const chk = document.createElement("span");
            chk.className = "model-switcher-check";
            chk.textContent = "✓";
            btn.appendChild(chk);
          }
          btn.addEventListener("click", () => void quickSwitchClaudeCodeModel(m.id, m.displayName));
          dom.modelSwitcherList.appendChild(btn);
          totalShown++;
        }
      }
    }

    // 2b. Local Antigravity CLI (ACP) group (when enabled or detected & signed in)
    const agSettingsForSwitcher = getAntigravitySettings();
    const showAntigravity =
      Boolean(agSettingsForSwitcher.enabled) ||
      Boolean(
        localState.antigravityStatus?.found &&
          localState.antigravityStatus.compatible &&
          localState.antigravityStatus.signedIn,
      );
    if (showAntigravity) {
      const agModels: Array<{ id: string; displayName: string }> = [
        ...(localState.antigravityStatus?.models?.length
          ? localState.antigravityStatus.models
          : FALLBACK_ANTIGRAVITY_MODELS),
      ];
      const currentAgId = agSettingsForSwitcher.modelId ?? "";
      if (currentAgId && !agModels.some((m) => m.id === currentAgId)) {
        agModels.unshift({ id: currentAgId, displayName: currentAgId });
      }
      const matchingAg = q
        ? agModels.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.displayName.toLowerCase().includes(q) ||
              "antigravity".includes(q) ||
              "agy".includes(q),
          )
        : agModels;
      if (matchingAg.length > 0) {
        const head = document.createElement("div");
        head.className = "model-switcher-group-title";
        const left = document.createElement("span");
        left.textContent = "本机 Antigravity CLI（免 Key）";
        const right = document.createElement("span");
        right.className = "switcher-key-badge";
        right.textContent = "ACP";
        head.append(left, right);
        dom.modelSwitcherList.appendChild(head);
        for (const m of matchingAg.slice(0, 12)) {
          const active =
            settingsState.aiSettings.activeEngine === "acp-cli" &&
            Boolean(agSettingsForSwitcher.enabled) &&
            (agSettingsForSwitcher.modelId === m.id ||
              (!agSettingsForSwitcher.modelId && m === matchingAg[0]));
          const btn = document.createElement("button");
          btn.type = "button";
          btn.role = "menuitemradio";
          btn.className = "model-switcher-item";
          btn.classList.toggle("active", active);
          btn.setAttribute("aria-checked", String(active));
          const main = document.createElement("div");
          main.className = "model-switcher-item-main";
          const nameEl = document.createElement("span");
          nameEl.className = "model-switcher-item-name";
          nameEl.textContent = m.displayName;
          main.appendChild(nameEl);
          if (m.displayName !== m.id) {
            const idEl = document.createElement("span");
            idEl.className = "model-switcher-item-id";
            idEl.textContent = m.id;
            main.appendChild(idEl);
          }
          btn.appendChild(main);
          if (active) {
            const chk = document.createElement("span");
            chk.className = "model-switcher-check";
            chk.textContent = "✓";
            btn.appendChild(chk);
          }
          btn.addEventListener("click", () => void quickSwitchAntigravityModel(m.id, m.displayName));
          dom.modelSwitcherList.appendChild(btn);
          totalShown++;
        }
      }
    }

    // 3. Every configured & enabled BYOK provider (active provider pinned first)
    const configuredPresets = localState.byokPresets
      .filter(
        (p) =>
          localState.configuredProviders.includes(p.providerId) &&
          settingsState.aiSettings.providers?.[p.providerId]?.enabled !== false,
      )
      .sort((a, b) =>
        a.id === settingsState.aiSettings.byok.presetId && a.providerId === settingsState.aiSettings.byok.providerId
          ? -1
          : b.id === settingsState.aiSettings.byok.presetId && b.providerId === settingsState.aiSettings.byok.providerId
            ? 1
            : 0,
      );

    for (const preset of configuredPresets) {
      const catalog = localState.byokModelsByPreset.get(preset.id) ?? getFallbackCatalogForPreset(preset.id);
      const items = [...catalog.models];
      const savedProfile = settingsState.aiSettings.byok.providerProfiles?.[preset.id];
      const preferredId =
        settingsState.aiSettings.byok.presetId === preset.id &&
        settingsState.aiSettings.byok.providerId === preset.providerId
          ? settingsState.aiSettings.byok.modelId
          : savedProfile?.modelId;
      if (preferredId && !items.some((m) => m.id === preferredId)) {
        items.unshift({
          id: preferredId,
          name: preferredId,
          providerId: preset.providerId,
          source: "preset",
        });
      }
      const matching = q
        ? items.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.name.toLowerCase().includes(q) ||
              preset.displayName.toLowerCase().includes(q),
          )
        : items;
      if (matching.length === 0) continue;

      const head = document.createElement("div");
      head.className = "model-switcher-group-title";
      const srcLabel = catalog.source === "live" ? "在线" : catalog.source === "builtin" ? "目录" : "推荐";
      const left = document.createElement("span");
      left.textContent = preset.displayName;
      const right = document.createElement("span");
      right.style.display = "inline-flex";
      right.style.alignItems = "center";
      right.style.gap = "5px";
      const keyBadge = document.createElement("span");
      keyBadge.className = "switcher-key-badge";
      keyBadge.textContent = "已存 Key";
      const countMeta = document.createElement("span");
      countMeta.textContent = `${srcLabel} · ${matching.length}`;
      right.append(keyBadge, countMeta);
      head.append(left, right);
      dom.modelSwitcherList.appendChild(head);

      for (const m of matching.slice(0, 30)) {
        const active =
          settingsState.aiSettings.activeEngine === "pi-byok" &&
          settingsState.aiSettings.byok.providerId === preset.providerId &&
          settingsState.aiSettings.byok.presetId === preset.id &&
          settingsState.aiSettings.byok.modelId === m.id;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.role = "menuitemradio";
        btn.className = "model-switcher-item";
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-checked", String(active));
        const main = document.createElement("div");
        main.className = "model-switcher-item-main";
        const nameEl = document.createElement("span");
        nameEl.className = "model-switcher-item-name";
        nameEl.textContent = m.name;
        main.appendChild(nameEl);
        if (m.name !== m.id) {
          const idEl = document.createElement("span");
          idEl.className = "model-switcher-item-id";
          idEl.textContent = m.id;
          main.appendChild(idEl);
        }
        btn.appendChild(main);
        if (active) {
          const chk = document.createElement("span");
          chk.className = "model-switcher-check";
          chk.textContent = "✓";
          btn.appendChild(chk);
        }
        btn.addEventListener("click", () => void quickSwitchByokModel(preset, m));
        dom.modelSwitcherList.appendChild(btn);
        totalShown++;
      }
    }

    // 3b. Connected Custom Providers with "llm" capability
    const connectedCustomLlms = getConnectedCustomLlmProviders().sort((a, b) =>
      a.id === settingsState.aiSettings.byok.providerId
        ? -1
        : b.id === settingsState.aiSettings.byok.providerId
          ? 1
          : 0,
    );
    for (const custom of connectedCustomLlms) {
      const discovered = localState.customLlmModelsById.get(custom.id);
      const items: Array<{ id: string; name: string }> = [];
      const seenIds = new Set<string>();
      const addModel = (id: string, name?: string) => {
        const trimmed = id.trim();
        if (!trimmed || seenIds.has(trimmed)) return;
        seenIds.add(trimmed);
        items.push({ id: trimmed, name: name?.trim() || trimmed });
      };
      if (settingsState.aiSettings.byok.providerId === custom.id && settingsState.aiSettings.byok.modelId) {
        addModel(settingsState.aiSettings.byok.modelId);
      }
      for (const id of custom.llmModels ?? []) {
        addModel(id);
      }
      for (const m of discovered?.models ?? []) {
        addModel(m.id, m.name);
      }
      if (items.length === 0) continue;

      const matching = q
        ? items.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.name.toLowerCase().includes(q) ||
              custom.displayName.toLowerCase().includes(q) ||
              custom.id.toLowerCase().includes(q),
          )
        : items;
      if (matching.length === 0) continue;

      const head = document.createElement("div");
      head.className = "model-switcher-group-title";
      const left = document.createElement("span");
      left.textContent = custom.displayName;
      const right = document.createElement("span");
      right.style.display = "inline-flex";
      right.style.alignItems = "center";
      right.style.gap = "5px";
      const badge = document.createElement("span");
      badge.className = "switcher-key-badge";
      badge.textContent = localState.configuredProviders.includes(custom.id) ? "自定义 · 已存 Key" : "自定义 · 本机免 Key";
      const countMeta = document.createElement("span");
      countMeta.textContent = `${matching.length}`;
      right.append(badge, countMeta);
      head.append(left, right);
      dom.modelSwitcherList.appendChild(head);

      for (const m of matching.slice(0, 30)) {
        const active =
          settingsState.aiSettings.activeEngine === "pi-byok" &&
          settingsState.aiSettings.byok.providerId === custom.id &&
          settingsState.aiSettings.byok.modelId === m.id;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.role = "menuitemradio";
        btn.className = "model-switcher-item";
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-checked", String(active));
        const main = document.createElement("div");
        main.className = "model-switcher-item-main";
        const nameEl = document.createElement("span");
        nameEl.className = "model-switcher-item-name";
        nameEl.textContent = m.name;
        main.appendChild(nameEl);
        if (m.name !== m.id) {
          const idEl = document.createElement("span");
          idEl.className = "model-switcher-item-id";
          idEl.textContent = m.id;
          main.appendChild(idEl);
        }
        btn.appendChild(main);
        if (active) {
          const chk = document.createElement("span");
          chk.className = "model-switcher-check";
          chk.textContent = "✓";
          btn.appendChild(chk);
        }
        btn.addEventListener("click", () => void quickSwitchCustomLlmModel(custom, m.id, m.name));
        dom.modelSwitcherList.appendChild(btn);
        totalShown++;
      }
    }

    // 4. Unconfigured BYOK providers quick-jump when not searching or matching provider name
    const unconfiguredPresets = localState.byokPresets.filter(
      (p) =>
        !localState.configuredProviders.includes(p.providerId) &&
        (!q || p.displayName.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)),
    );
    if (unconfiguredPresets.length > 0 && (!q || totalShown === 0)) {
      const head = document.createElement("div");
      head.className = "model-switcher-group-title";
      head.textContent = "连接更多服务商";
      dom.modelSwitcherList.appendChild(head);
      for (const preset of unconfiguredPresets) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "model-switcher-setup-row";
        const nameSpan = document.createElement("span");
        nameSpan.textContent = preset.displayName;
        const hintSpan = document.createElement("span");
        hintSpan.textContent = "去配置 →";
        row.append(nameSpan, hintSpan);
        row.addEventListener("click", () => {
          closeModelSwitcher();
          void openAiSettingsModal("providers", undefined, { expandProviderId: preset.providerId });
        });
        dom.modelSwitcherList.appendChild(row);
      }
    }

    if (totalShown === 0 && unconfiguredPresets.length === 0) {
      const empty = document.createElement("div");
      empty.className = "model-switcher-empty";
      empty.textContent = q ? "未找到匹配的模型" : "尚未配置可用模型，点击右上角「设置」添加";
      dom.modelSwitcherList.appendChild(empty);
    }
  }

  function renderCodexStatusBox(initial?: { modelId: string; allowedMcpServers: readonly string[] }): void {
    const modelId = initial?.modelId ??
      (localState.codexModelEdited ? dom.selCodexModel.value : settingsState.aiSettings.codex.modelId ?? "");
    const renderedMcp = initial ? [] : [...dom.codexMcpList.querySelectorAll<HTMLInputElement>("input")];
    const selectedMcp = new Set(initial?.allowedMcpServers ?? renderedMcp.filter((el) => el.checked).map((el) => el.value));
    const st = localState.codexStatus;
    if (!st) {
      dom.codexStatusTitle.textContent = "正在检测本机 Codex CLI…";
      dom.codexStatusDetail.textContent = "自动复用本机已登录的 Codex / ChatGPT 订阅，绝不读取或复制凭据。";
    } else if (!st.found) {
      dom.codexStatusTitle.textContent = "未检测到本机 Codex CLI";
      dom.codexStatusDetail.textContent = st.diagnostic ?? "请先安装 Codex 桌面端或 npm i -g @openai/codex。";
    } else if (!st.compatible) {
      dom.codexStatusTitle.textContent = `检测到 Codex ${st.version ?? ""}（协议不兼容）`;
      dom.codexStatusDetail.textContent = st.diagnostic ?? "请升级 Codex CLI 后点击重新检测。";
    } else if (!st.signedIn) {
      dom.codexStatusTitle.textContent = `已检测到 Codex ${st.version ?? ""}（待登录）`;
      dom.codexStatusDetail.textContent = st.diagnostic ?? "请在终端执行 `codex login` 登录后点击重新检测。";
    } else {
      dom.codexStatusTitle.textContent = `已就绪 · Codex ${st.version ?? ""}${st.accountEmail ? ` (${st.accountEmail})` : ""}`;
      dom.codexStatusDetail.textContent = `可执行路径：${st.binaryPath ?? ""} · 共发现 ${st.models.length} 个模型 · 支持原生自动生图`;
    }

    dom.selCodexModel.innerHTML = "";
    const models = [...(st?.models ?? [])];
    if (modelId && !models.some((model) => model.id === modelId)) {
      models.unshift({ id: modelId, displayName: modelId, reasoningEfforts: [], serviceTiers: [] });
    }
    if (!models.length) models.push({ id: "gpt-6.2-sol", displayName: "默认模型", reasoningEfforts: [], serviceTiers: [] });
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = `${m.displayName} (${m.id})`;
      dom.selCodexModel.appendChild(opt);
    }
    if (modelId) dom.selCodexModel.value = modelId;

    const caps = st?.capabilities;
    const capLabels: string[] = [];
    if (caps?.apps) capLabels.push("Apps");
    if (caps?.hooks) capLabels.push("Hooks");
    if (caps?.multiAgent) capLabels.push("Multi-Agent");
    dom.codexCapabilitiesBadge.textContent = capLabels.length ? capLabels.join(" · ") : "标准能力";

    const allNames = Array.from(new Set([
      ...(st?.discoveredMcpServers ?? []), ...renderedMcp.map((el) => el.value), ...selectedMcp,
    ]));
    dom.codexMcpList.innerHTML = "";
    if (allNames.length === 0) {
      const empty = document.createElement("span");
      empty.className = "agent-muted";
      empty.textContent = "未在本机 Codex 配置中发现外部 MCP 服务器（所有外部 MCP 默认保持关闭）。";
      dom.codexMcpList.appendChild(empty);
    } else {
      for (const name of allNames) {
        const lbl = document.createElement("label");
        lbl.className = "codex-mcp-item";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.value = name;
        cb.checked = selectedMcp.has(name);
        cb.disabled = localState.aiModalProjectId === null;
        const txt = document.createElement("span");
        txt.textContent = name;
        lbl.append(cb, txt);
        dom.codexMcpList.appendChild(lbl);
      }
    }
    updateSettingsNavBadges();
    renderAgentOverviewList();
  }

  async function probeCodexSettings(forceRefresh = false): Promise<void> {
    const sequence = ++localState.codexProbeSequence;
    const binaryPath = dom.inpCodexBinary.value.trim();
    dom.codexStatusTitle.textContent = "正在检测本机 Codex CLI…";
    const isCurrent = () => sequence === localState.codexProbeSequence &&
      dom.aiSettingsModal.classList.contains("open") && dom.inpCodexBinary.value.trim() === binaryPath;
    try {
      const status = await desktop.probeCodexStatus({
        ...(binaryPath ? { binaryPath } : {}),
        ...(forceRefresh ? { forceRefresh: true } : {}),
      });
      if (!isCurrent()) return;
      localState.codexStatus = status;
      renderCodexStatusBox();
      if (localState.aiModalTab === "providers") providersPanel.render();
    } catch (err) {
      if (!isCurrent()) return;
      dom.codexStatusTitle.textContent = "检测失败";
      dom.codexStatusDetail.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  function renderClaudeEffortPills(): void {
    for (const btn of dom.claudeEffortPills.querySelectorAll<HTMLButtonElement>("[data-claude-effort]")) {
      const val = btn.dataset.claudeEffort ?? "";
      const active = localState.claudeEffortDraft === val;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
    }
  }

  function renderClaudeCodeStatusBox(initialModelId?: string): void {
    const modelId =
      initialModelId ??
      (localState.claudeModelEdited ? dom.selClaudeModel.value : settingsState.aiSettings.claudeCode?.modelId ?? "");
    const st = localState.claudeStatus;
    if (!st) {
      dom.claudeStatusTitle.textContent = "正在检测本机 Claude Code CLI…";
      dom.claudeStatusDetail.textContent = "自动检测本机 `claude` CLI 版本与登录状态，绝不读取或复制凭据。";
    } else if (!st.found) {
      dom.claudeStatusTitle.textContent = "未检测到本机 Claude Code CLI";
      dom.claudeStatusDetail.textContent =
        st.diagnostic ?? "请先安装 Claude Code CLI（npm i -g @anthropic-ai/claude-code），或下方填写自定义路径。";
    } else if (!st.compatible) {
      dom.claudeStatusTitle.textContent = `检测到 Claude Code ${st.version ?? ""}（协议不兼容）`;
      dom.claudeStatusDetail.textContent = st.diagnostic ?? "请升级 Claude Code CLI 后点击重新检测。";
    } else if (!st.signedIn) {
      dom.claudeStatusTitle.textContent = `已检测到 Claude Code ${st.version ?? ""}（待登录）`;
      dom.claudeStatusDetail.textContent = st.diagnostic ?? "请在终端执行 `claude login` 登录后点击重新检测。";
    } else {
      const acct = [st.accountEmail, st.subscriptionType].filter(Boolean).join(" · ");
      dom.claudeStatusTitle.textContent = `已就绪 · Claude Code ${st.version ?? ""}${acct ? ` (${acct})` : ""}`;
      dom.claudeStatusDetail.textContent = `可执行路径：${st.binaryPath ?? ""} · 共发现 ${st.models.length || FALLBACK_CLAUDE_CODE_MODELS.length} 个可用模型`;
    }

    dom.selClaudeModel.innerHTML = "";
    const models: Array<{ id: string; displayName: string }> = [
      ...(st?.models?.length ? st.models : FALLBACK_CLAUDE_CODE_MODELS),
    ];
    if (modelId && !models.some((m) => m.id === modelId)) {
      models.unshift({ id: modelId, displayName: modelId });
    }
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id;
      dom.selClaudeModel.appendChild(opt);
    }
    if (modelId) dom.selClaudeModel.value = modelId;
    renderClaudeEffortPills();
    updateSettingsNavBadges();
    renderAgentOverviewList();
  }

  async function probeClaudeCodeSettings(forceRefresh = false): Promise<void> {
    if (typeof desktop.probeClaudeCodeStatus !== "function") {
      dom.claudeStatusTitle.textContent = "当前宿主暂未启用 Claude Code CLI 检测";
      return;
    }
    const sequence = ++localState.claudeProbeSequence;
    const binaryPath = dom.inpClaudeBinary.value.trim();
    dom.claudeStatusTitle.textContent = "正在检测本机 Claude Code CLI…";
    const isCurrent = () =>
      sequence === localState.claudeProbeSequence &&
      dom.aiSettingsModal.classList.contains("open") &&
      dom.inpClaudeBinary.value.trim() === binaryPath;
    try {
      const status = await desktop.probeClaudeCodeStatus({
        ...(binaryPath ? { binaryPath } : {}),
        ...(forceRefresh ? { forceRefresh: true } : {}),
      });
      if (!isCurrent()) return;
      localState.claudeStatus = status;
      renderClaudeCodeStatusBox();
      if (localState.aiModalTab === "providers") providersPanel.render();
    } catch (err) {
      if (!isCurrent()) return;
      dom.claudeStatusTitle.textContent = "检测失败";
      dom.claudeStatusDetail.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  function renderAntigravityEffortPills(): void {
    const supported = getAntigravitySupportedEfforts(dom.selAntigravityModel.value || getAntigravitySettings().modelId || "");
    if (localState.antigravityEffortDraft && !supported.includes(localState.antigravityEffortDraft)) {
      localState.antigravityEffortDraft = "";
    }
    dom.antigravityEffortPills.innerHTML = "";
    if (supported.length === 0) {
      const note = document.createElement("span");
      note.className = "agent-muted";
      note.textContent = "当前模型不支持调节推理力度";
      dom.antigravityEffortPills.appendChild(note);
      return;
    }
    const opts = [
      { value: "", label: "自动" },
      ...supported.map((v) => ({ value: v, label: THINKING_SHORT_LABELS[v] ?? v })),
    ];
    for (const opt of opts) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "switcher-thinking-pill";
      btn.dataset.antigravityEffort = opt.value;
      btn.title = EFFORT_TOOLTIPS_ZH[opt.value] ?? opt.value;
      const active = localState.antigravityEffortDraft === opt.value;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
      btn.textContent = opt.label;
      btn.addEventListener("click", () => {
        localState.antigravityEffortDraft = opt.value;
        renderAntigravityEffortPills();
        triggerImmediateAgentAutosave();
      });
      dom.antigravityEffortPills.appendChild(btn);
    }
  }

  function renderAntigravityStatusBox(initialModelId?: string): void {
    const modelId =
      initialModelId ??
      (localState.antigravityModelEdited
        ? dom.selAntigravityModel.value
        : getAntigravitySettings().modelId ?? "");
    const st = localState.antigravityStatus;
    if (!st) {
      dom.antigravityStatusTitle.textContent = "正在检测本机 Antigravity CLI…";
      dom.antigravityStatusDetail.textContent =
        "自动检测本机 `agy` CLI 版本、ACP 协议与登录状态，绝不读取或复制凭据。";
    } else if (!st.found) {
      dom.antigravityStatusTitle.textContent = "未检测到本机 Antigravity CLI";
      dom.antigravityStatusDetail.textContent =
        st.diagnostic ?? "请先安装 Google Antigravity CLI（`agy`），或在下方填写自定义可执行路径。";
    } else if (!st.compatible) {
      dom.antigravityStatusTitle.textContent = `检测到 Antigravity ${st.version ?? ""}（协议不兼容）`;
      dom.antigravityStatusDetail.textContent =
        st.diagnostic ?? "请升级 Antigravity CLI 至支持 ACP v1 与 `--process-per-session` 的版本后重新检测。";
    } else if (!st.signedIn) {
      dom.antigravityStatusTitle.textContent = `已检测到 Antigravity ${st.version ?? ""}（待登录）`;
      dom.antigravityStatusDetail.textContent =
        st.diagnostic ?? "请在终端运行 `agy auth login` 完成登录后点击重新检测。";
    } else {
      const tier = st.tierName ? ` (${st.tierName})` : "";
      dom.antigravityStatusTitle.textContent = `已就绪 · Antigravity ${st.version ?? ""}${tier}`;
      dom.antigravityStatusDetail.textContent = `可执行路径：${st.binaryPath ?? ""} · 共发现 ${st.models.length || FALLBACK_ANTIGRAVITY_MODELS.length} 个可用模型`;
    }

    const quotaBarsEl = document.getElementById("antigravity-quota-bars");
    const quotaItems = extractAntigravityQuotaBars(st, modelId, 4);
    if (quotaBarsEl) {
      quotaBarsEl.replaceChildren();
      for (const q of quotaItems) {
        quotaBarsEl.appendChild(createQuotaInlineNode(q, true));
      }
      quotaBarsEl.classList.toggle("hidden", quotaItems.length === 0);
    }
    if (st?.quotas && st.quotas.length > 0) {
      const parts = st.quotas
        .slice(0, 3)
        .map((group) => {
          const bucketSummary = group.buckets
            .slice(0, 2)
            .map((b) => `${b.window} ${Math.round(b.remainingFraction * 100)}%`)
            .join("/");
          return bucketSummary ? `${group.name} (${bucketSummary})` : group.name;
        })
        .filter(Boolean);
      dom.antigravityQuotaSummary.textContent = parts.length ? `配额剩余：${parts.join(" · ")}` : "";
      dom.antigravityQuotaSummary.classList.toggle("hidden", quotaItems.length > 0 || parts.length === 0);
    } else {
      dom.antigravityQuotaSummary.textContent = "";
      dom.antigravityQuotaSummary.classList.add("hidden");
    }

    dom.selAntigravityModel.innerHTML = "";
    const models: Array<{ id: string; displayName: string }> = [
      ...(st?.models?.length ? st.models : FALLBACK_ANTIGRAVITY_MODELS),
    ];
    if (modelId && !models.some((m) => m.id === modelId)) {
      models.unshift({ id: modelId, displayName: modelId });
    }
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id;
      dom.selAntigravityModel.appendChild(opt);
    }
    if (modelId) dom.selAntigravityModel.value = modelId;
    renderAntigravityEffortPills();
    updateSettingsNavBadges();
    renderAgentOverviewList();
  }

  async function probeAntigravitySettings(forceRefresh = false): Promise<void> {
    if (typeof desktop.probeAcpAgentStatus !== "function") {
      dom.antigravityStatusTitle.textContent = "当前宿主暂未启用 Antigravity CLI 检测";
      return;
    }
    const sequence = ++localState.antigravityProbeSequence;
    const binaryPath = dom.inpAntigravityBinary.value.trim();
    dom.antigravityStatusTitle.textContent = "正在检测本机 Antigravity CLI…";
    const isCurrent = () =>
      sequence === localState.antigravityProbeSequence &&
      dom.aiSettingsModal.classList.contains("open") &&
      dom.inpAntigravityBinary.value.trim() === binaryPath;
    try {
      const status = await desktop.probeAcpAgentStatus({
        agentId: "antigravity",
        ...(binaryPath ? { binaryPath } : {}),
        ...(forceRefresh ? { forceRefresh: true } : {}),
      });
      if (!isCurrent()) return;
      localState.antigravityStatus = status;
      renderAntigravityStatusBox();
      if (localState.aiModalTab === "providers") providersPanel.render();
    } catch (err) {
      if (!isCurrent()) return;
      dom.antigravityStatusTitle.textContent = "检测失败";
      dom.antigravityStatusDetail.textContent = err instanceof Error ? err.message : String(err);
      renderAgentOverviewList();
    }
  }

  let aiSettingsOpenSequence = 0;

  let aiSettingsInteraction = 0;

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
      syncGodotPluginVisibility();
      setAiModalTab(target === "godot-4" && !isGodotSurfaceVisible() ? "studio" : target);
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

    // Seed working profile drafts from all saved per-provider profiles without losing any provider!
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
    renderByokPresetFields(targetPreset, false);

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
    renderClaudeCodeStatusBox(cc.modelId ?? "");

    const ag = getAntigravitySettings();
    dom.chkAntigravityEnabled.checked = Boolean(ag.enabled);
    dom.selAntigravityPermission.value = ag.permissionMode ?? "accept-edits";
    dom.chkAntigravitySandbox.checked = ag.sandbox !== false;
    dom.inpAntigravityBinary.value = ag.binaryPath ?? "";
    localState.antigravityEffortDraft = ag.effort ?? "";
    localState.antigravityModelEdited = false;
    renderAntigravityStatusBox(ag.modelId ?? "");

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
    agentAutosaveDirty = false;
    agentAutosaveNeedsRefreshCaps = false;
    agentPendingByokActivation = false;
    dom.aiSettingsModal.classList.add("open");
    dom.aiSettingsModal.setAttribute("aria-hidden", "false");
    renderCodexStatusBox({
      modelId: settingsState.aiSettings.codex.modelId ?? "",
      allowedMcpServers: projectPermissions?.allowedMcpServers ?? [],
    });
    syncGodotPluginVisibility();
    syncStudioUiModeControls();
    setAiModalTab(target === "godot-4" && !isGodotSurfaceVisible() ? "studio" : target);
    const interaction = aiSettingsInteraction;
    const selectReadyEngine = () => {
      if (request !== aiSettingsOpenSequence || explicitEngine || interaction !== aiSettingsInteraction || isAiReady()) return;
      const engine = defaultAgentSettingsTab();
      if (engine !== localState.agentEngineTab) setAgentEngineTab(engine);
    };
    void probeCodexSettings().then(selectReadyEngine);
    void probeClaudeCodeSettings().then(selectReadyEngine);
    void probeAntigravitySettings().then(selectReadyEngine);
  }

  let closingSettingsModal = false;

  function finalizeCloseAiSettingsModal(): void {
    invalidateStudioRequests();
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
    const hasPendingAutosave = agentAutosaveTimer !== null || agentAutosaveDirty;

    if (!hasGodotPathDiff && !hasPendingByokSecret && !hasPendingAutosave) {
      void flushPendingAgentAutosave();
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
          await saveGodotPath(dom.inpGodotPath.value.trim());
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          localState.agentAutosaveStatus = "error";
          localState.agentAutosaveError = "保存失败，请重试";
          updateAutosaveStatusFooter();
          shell.showToast(`保存 Godot 路径失败：${msg}`);
          return;
        }
      }
      if (hasPendingByokSecret) {
        const presetId = dom.selByokPreset.value as ByokPresetId;
        const preset = localState.byokPresets.find((p) => p.id === presetId);
        const providerId = preset?.providerId ?? presetId;
        try {
          await persistPendingByokSecretIfPresent(providerId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          localState.agentAutosaveStatus = "error";
          localState.agentAutosaveError = "保存失败，请重试";
          updateAutosaveStatusFooter();
          shell.showToast(`保存 Key 失败：${msg}`);
          return;
        }
      }
      await flushPendingAgentAutosave();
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
      if (!hasAnySwitcherCandidate()) {
        void openAiSettingsModal();
        return;
      }
      if (localState.modelSwitcherOpen) closeModelSwitcher();
      else openModelSwitcher();
    });
    dom.btnSwitcherOpenSettings.addEventListener("click", () => {
      closeModelSwitcher();
      void openAiSettingsModal("agent");
    });
    dom.btnSwitcherRefresh.addEventListener("click", () => {
      for (const preset of localState.byokPresets) {
        if (localState.configuredProviders.includes(preset.providerId)) {
          void loadByokModelsForPreset(preset.id, { forceRefresh: true, silent: true });
        }
      }
      for (const custom of getConnectedCustomLlmProviders()) {
        void loadCustomLlmModels(custom, { forceRefresh: true });
      }
      if (settingsState.aiSettings.codex.enabled) {
        void desktop.probeCodexStatus({ forceRefresh: true }).then((st) => {
          localState.codexStatus = st;
          if (localState.modelSwitcherOpen) renderModelSwitcherList();
          updateAiFooterChrome();
        }).catch(() => {});
      }
      if (typeof desktop.probeClaudeCodeStatus === "function") {
        void desktop.probeClaudeCodeStatus({ forceRefresh: true }).then((st) => {
          localState.claudeStatus = st;
          if (localState.modelSwitcherOpen) renderModelSwitcherList();
          updateAiFooterChrome();
        }).catch(() => {});
      }
      if (typeof desktop.probeAcpAgentStatus === "function") {
        void desktop.probeAcpAgentStatus({ agentId: "antigravity", forceRefresh: true }).then((st) => {
          localState.antigravityStatus = st;
          if (localState.modelSwitcherOpen) renderModelSwitcherList();
          updateAiFooterChrome();
        }).catch(() => {});
      }
      shell.showToast("正在刷新在线与本机模型列表…");
    });
    dom.inpSwitcherSearch.addEventListener("input", () => {
      localState.modelSwitcherSearch = dom.inpSwitcherSearch.value;
      renderModelSwitcherList();
    });
    dom.modelSwitcherPopover.addEventListener("click", (ev) => {
      ev.stopPropagation();
    });
    document.addEventListener("click", (ev) => {
      if (!localState.modelSwitcherOpen) return;
      const target = ev.target as Node | null;
      if (target && !dom.modelSwitcherPopover.contains(target) && !dom.btnComposerAi.contains(target)) {
        closeModelSwitcher();
      }
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && localState.modelSwitcherOpen) {
        closeModelSwitcher();
      }
    });
  }

  function bindEvents(): void {
    // Godot 4 Stage & Settings actions
    dom.btnOpenInGodot.addEventListener("click", () => void handleOpenProjectInGodot());
    dom.btnGodotSetup.addEventListener("click", () => void openAiSettingsModal("godot-4"));
    dom.btnGodotStageConfig.addEventListener("click", () => void openAiSettingsModal("godot-4"));
    dom.btnGodotStageInstall.addEventListener("click", () => void handleStartGodotTemplateInstall());
    dom.btnGodotStageCancel.addEventListener("click", () => void handleCancelGodotTemplateInstall());
    dom.btnGodotStageRebuild.addEventListener("click", () => {
      if (projectState.snapshot && !shell.isAnyWriteRunning()) {
        void context.projects.runBackgroundV1Bootstrap(projectState.snapshot);
      }
    });
    dom.btnGodotRecheck.addEventListener("click", () => {
      void refreshGodotStatus(dom.inpGodotPath.value.trim() || undefined);
    });
    dom.btnGodotPick.addEventListener("click", async () => {
      const picked = await desktop.pickGodotExecutable();
      if (!picked.canceled) {
        dom.inpGodotPath.value = picked.path;
        const st = await saveGodotPath(picked.path);
        if (!st) return;
        shell.showToast(st.found ? `已关联 Godot ${st.version ?? ""}` : "已保存路径，但未检测到有效 Godot 4");
      }
    });
    dom.btnGodotSavePath.addEventListener("click", async () => {
      try {
        const st = await saveGodotPath(dom.inpGodotPath.value.trim());
        if (!st) return;
        shell.showToast(st.found ? `已应用 Godot ${st.version ?? ""}` : "已更新路径配置");
      } catch (err) {
        shell.showToast(`保存 Godot 路径失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
    dom.btnGodotInstallTpl.addEventListener("click", () => void handleStartGodotTemplateInstall());
    dom.btnGodotCancelTpl.addEventListener("click", () => void handleCancelGodotTemplateInstall());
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
      void setDefaultConversationEngine(localState.agentEngineTab);
    });
    providersPanel.bindEvents();
    dom.selByokPreset.addEventListener("change", () => {
      dom.byokTestStatus.textContent = "";
      localState.byokModelSearch = "";
      dom.inpByokModelSearch.value = "";
      const presetId = dom.selByokPreset.value as ByokPresetId;
      renderByokPresetFields(presetId, false);
      void loadByokModelsForPreset(presetId, { forceRefresh: false });
    });
    dom.inpByokModelSearch.addEventListener("input", () => {
      localState.byokModelSearch = dom.inpByokModelSearch.value;
      renderByokModelPicker(dom.selByokPreset.value as ByokPresetId);
    });
    dom.inpByokSecret.addEventListener("input", () => {
      dom.btnByokSaveFetch.classList.toggle("hidden", dom.inpByokSecret.value.trim().length === 0);
    });
    dom.btnByokSaveFetch.addEventListener("click", async () => {
      const presetId = dom.selByokPreset.value as ByokPresetId;
      const preset = localState.byokPresets.find((p) => p.id === presetId);
      const providerId = preset?.providerId ?? presetId;
      try {
        const saved = await persistPendingByokSecretIfPresent(providerId);
        if (saved) {
          dom.byokTestStatus.textContent = "已保存 Key（待测试）";
          syncByokFeedbackVisibility();
          if (!isAiReady()) {
            await persistAgentSettingsNow({ overrideActiveEngine: "pi-byok", promoteSelectedByok: true, refreshCaps: true });
          } else {
            renderAgentOverviewList();
            syncAgentDetailHeader();
          }
          shell.showToast(`已加密保存 ${preset?.displayName ?? providerId} API Key，正在拉取可用模型…`);
        }
        const res = await loadByokModelsForPreset(presetId, { forceRefresh: true });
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
        await persistPendingByokSecretIfPresent(providerId);
        const res = await loadByokModelsForPreset(presetId, { forceRefresh: true });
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
        renderByokPresetFields(dom.selByokPreset.value as ByokPresetId, true);
        void loadByokModelsForPreset(dom.selByokPreset.value as ByokPresetId, { forceRefresh: true });
        await refreshMediaCapabilities();
        updateAiFooterChrome();
        renderAgentOverviewList();
        syncAgentDetailHeader();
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
      syncByokFeedbackVisibility();
      try {
        const savedKey = await persistPendingByokSecretIfPresent(providerId);
        if (savedKey) {
          void loadByokModelsForPreset(presetId, { forceRefresh: true });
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
        syncByokFeedbackVisibility();
      } catch (err) {
        dom.byokTestStatus.textContent = `测试异常：${err instanceof Error ? err.message : String(err)}`;
        syncByokFeedbackVisibility();
      }
    });
    // Immediate auto-save bindings for ALL Agent controls (zero double-confirmation, zero lost edits)
    dom.chkCodexEnabled.addEventListener("change", () => {
      const enabled = dom.chkCodexEnabled.checked;
      triggerImmediateAgentAutosave({
        ...(enabled && !isAiReady() ? { overrideActiveEngine: "codex-cli" } : {}),
        refreshCaps: true,
        toast: enabled ? "已启用本机 Codex CLI" : "已停用本机 Codex CLI",
      });
    });
    dom.chkCodexImage.addEventListener("change", () => {
      triggerImmediateAgentAutosave({ refreshCaps: true });
    });
    dom.selCodexModel.addEventListener("change", () => {
      localState.codexModelEdited = true;
      triggerImmediateAgentAutosave();
    });
    dom.selCodexEffort.addEventListener("change", () => triggerImmediateAgentAutosave());
    dom.selCodexSpeed.addEventListener("change", () => triggerImmediateAgentAutosave());
    dom.selCodexWebSearch.addEventListener("change", () => triggerImmediateAgentAutosave());
    dom.selCodexNetwork.addEventListener("change", () => triggerImmediateAgentAutosave());
    dom.codexMcpList.addEventListener("change", (ev) => {
      if ((ev.target as HTMLElement | null)?.tagName === "INPUT") {
        triggerImmediateAgentAutosave();
      }
    });
    dom.inpCodexBinary.addEventListener("input", () => scheduleDebouncedAgentAutosave(450));
    dom.inpCodexBinary.addEventListener("blur", () => void flushPendingAgentAutosave());
    dom.btnCodexRecheck.addEventListener("click", () => void probeCodexSettings(true));

    dom.chkClaudeEnabled.addEventListener("change", () => {
      const enabled = dom.chkClaudeEnabled.checked;
      triggerImmediateAgentAutosave({
        ...(enabled && !isAiReady() ? { overrideActiveEngine: "claude-code" } : {}),
        refreshCaps: true,
        toast: enabled ? "已启用本机 Claude Code CLI" : "已停用本机 Claude Code CLI",
      });
    });
    dom.selClaudeModel.addEventListener("change", () => {
      localState.claudeModelEdited = true;
      triggerImmediateAgentAutosave();
    });
    dom.selClaudePermission.addEventListener("change", () => triggerImmediateAgentAutosave());
    dom.inpClaudeBinary.addEventListener("input", () => scheduleDebouncedAgentAutosave(450));
    dom.inpClaudeBinary.addEventListener("blur", () => void flushPendingAgentAutosave());
    dom.btnClaudeRecheck.addEventListener("click", () => void probeClaudeCodeSettings(true));
    for (const pill of dom.claudeEffortPills.querySelectorAll<HTMLButtonElement>("[data-claude-effort]")) {
      pill.addEventListener("click", () => {
        const val = (pill.dataset.claudeEffort ?? "") as "" | ClaudeCodeEffort;
        localState.claudeEffortDraft = val;
        renderClaudeEffortPills();
        triggerImmediateAgentAutosave();
      });
    }

    dom.chkAntigravityEnabled.addEventListener("change", () => {
      const enabled = dom.chkAntigravityEnabled.checked;
      triggerImmediateAgentAutosave({
        ...(enabled && !isAiReady() ? { overrideActiveEngine: "acp-cli" } : {}),
        refreshCaps: true,
        toast: enabled ? "已启用本机 Antigravity CLI" : "已停用本机 Antigravity CLI",
      });
    });
    dom.selAntigravityModel.addEventListener("change", () => {
      localState.antigravityModelEdited = true;
      renderAntigravityEffortPills();
      triggerImmediateAgentAutosave();
    });
    dom.selAntigravityPermission.addEventListener("change", () => triggerImmediateAgentAutosave());
    dom.chkAntigravitySandbox.addEventListener("change", () => triggerImmediateAgentAutosave());
    dom.inpAntigravityBinary.addEventListener("input", () => scheduleDebouncedAgentAutosave(450));
    dom.inpAntigravityBinary.addEventListener("blur", () => void flushPendingAgentAutosave());
    dom.btnAntigravityRecheck.addEventListener("click", () => void probeAntigravitySettings(true));

    dom.selByokThinking.addEventListener("change", () => triggerImmediateAgentAutosave());
    dom.selByokProtocol.addEventListener("change", () => triggerImmediateAgentAutosave());
    dom.inpByokBaseUrl.addEventListener("input", () => scheduleDebouncedAgentAutosave(450));
    dom.inpByokBaseUrl.addEventListener("blur", () => void flushPendingAgentAutosave());

    dom.inpGlobalCustomInstructions.addEventListener("input", () => {
      dom.globalInstructionsCount.textContent = `${dom.inpGlobalCustomInstructions.value.length} / 4000`;
      scheduleDebouncedAgentAutosave(450);
    });
    dom.inpGlobalCustomInstructions.addEventListener("blur", () => void flushPendingAgentAutosave());
    dom.btnSaveGlobalInstructions.addEventListener("click", () => {
      void persistAgentSettingsNow({ toast: "已保存全局创作指令" });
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
    dom.btnExportDiagnosticsZip.addEventListener("click", () => void handleExportDiagnosticsZip());
    dom.selStudioLocale.addEventListener("change", () => {
      const next = dom.selStudioLocale.value === "en-US" ? "en-US" : "zh-CN";
      setLocale(next);
      shell.showToast(i18n.t("studio.localeChanged"));
    });
    dom.chkGameServicesOptIn.addEventListener("change", () => void handleToggleGameServicesOptIn());
    dom.chkPluginGodot4?.addEventListener("change", () => void handleToggleGodotPlugin());
    dom.btnRefreshPlugins.addEventListener("click", () => void refreshInstalledPluginsUi());
    dom.btnCheckAppUpdates.addEventListener("click", () => void handleCheckForAppUpdates());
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
    flushPendingAgentAutosave,
    getEffectiveMediaCapabilities,
    getLocale: () => i18n.getLocale(),
    handleToggleGodotPlugin,
    isAiReady,
    isGodotPluginEnabled,
    isGodotSurfaceVisible,
    openAiSettingsModal,
    refreshAiConfiguration,
    refreshEnginePlugins,
    refreshOnboardingCapabilities,
    syncGodotPluginVisibility,
    refreshGameServicesUi,
    refreshStudioForProject,
    refreshGodotStatus,
    refreshInstalledPluginsUi,
    renderGodotUi,
    setLocale,
    stopGodotInstallPolling,
    t: (key: I18nKey, params?: I18nParams) => i18n.t(key, params),
    updateAiFooterChrome,
  };
}
