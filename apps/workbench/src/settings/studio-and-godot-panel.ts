import {
  meetsGodotMinimumVersion,
  minimumGodotVersionForTemplate,
  type MediaCapabilitiesStatus,
} from "@pressmake/protocol";
import { createGodotStatusRequestGate } from "../godot-status.js";
import type { I18nKey, I18nParams, WorkbenchI18n } from "../i18n.js";
import { engineDisplayName, formatBytes, isBlankUninitializedProject } from "../state.js";
import type { GodotEnvironmentStatus } from "../types.js";
import { buildMcpSetupSnippets } from "../workshop-helpers.js";
import {
  GODOT_PLUGIN_STORAGE_KEY,
  type SettingsLocalState,
  type SettingsModalContext,
  type SettingsModalTab,
} from "./types.js";

export interface StudioAndGodotCallbacks {
  i18n: WorkbenchI18n;
  studioText(node: HTMLElement, key?: I18nKey, params?: I18nParams): void;
  setAiModalTab(tab: SettingsModalTab): void;
  updateAiFooterChrome(): void;
  updateSettingsNavBadges(): void;
  getEffectiveMediaCapabilities(): MediaCapabilitiesStatus;
}

export function createStudioAndGodotPanelController(
  context: SettingsModalContext,
  localState: SettingsLocalState,
  callbacks: StudioAndGodotCallbacks,
) {
  const { dom, desktop, stage, shell, state } = context;
  const { settings: settingsState, project: projectState, turn: turnState, shell: shellState } = state;
  const { i18n, studioText } = callbacks;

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
      callbacks.setAiModalTab("studio");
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
      callbacks.updateAiFooterChrome();
      return;
    }
    try {
      settingsState.onboardingCapabilities = await desktop.getOnboardingCapabilities();
    } catch {
      // Preserve graceful local fallback if desktop bridge doesn't expose onboarding capabilities.
    }
    callbacks.updateAiFooterChrome();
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

  const requestGodotStatus = createGodotStatusRequestGate();
  let godotInstallPollTimer: ReturnType<typeof setInterval> | null = null;
  let godotInstallPollInFlight = false;
  let godotInstallPollErrors = 0;
  let godotInstallPollGen = 0;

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
    callbacks.updateSettingsNavBadges();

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
      ? `${launcherStatus}使用 Node.js 22.19+，在 Press Make 源码目录运行 pnpm install 和 pnpm build。请将 pressmake 加入 PATH，或在下方配置中用 node 和 cli/dist/index.js 的绝对路径替换 pressmake。自动试玩需要本机 Chromium，可运行 pnpm --filter @pressmake/playtest install:chromium 安装。`
      : "";
    dom.mcpClaudePre.textContent = snippets.claudeCliCommand;
    dom.mcpCodexPre.textContent = snippets.codexCliCommand;
    dom.mcpJsonPre.textContent = snippets.mcpJson;
  }

  function renderDiagnosticsSettingsPanel(): void {
    const info = shellState.desktopInfo;
    const caps = callbacks.getEffectiveMediaCapabilities();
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
      if (res.redactionDegraded) {
        dom.diagExportStatus.textContent = "安全存储读取不完整，已导出故障说明。";
        shell.showToast("诊断包已导出，仅包含故障说明", 4000);
      } else {
        dom.diagExportStatus.textContent = `已导出（${res.fileCount} 个文件，${Math.max(1, Math.round(res.zipBytes / 1024))} KB，不含任何密钥或源码）`;
        shell.showToast("脱敏诊断包导出成功", 3200);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      dom.diagExportStatus.textContent = `导出失败：${msg}`;
      shell.showToast(`诊断包导出失败：${msg}`, 4000);
    } finally {
      localState.diagnosticsExportBusy = false;
      dom.btnExportDiagnosticsZip.disabled = false;
    }
  }

  return {
    handleCancelGodotTemplateInstall,
    handleCheckForAppUpdates,
    handleExportDiagnosticsZip,
    handleOpenProjectInGodot,
    handleStartGodotTemplateInstall,
    handleToggleGameServicesOptIn,
    handleToggleGodotPlugin,
    invalidateStudioRequests,
    isGodotPluginEnabled,
    isGodotSurfaceVisible,
    refreshEnginePlugins,
    refreshGameServicesUi,
    refreshGodotStatus,
    refreshInstalledPluginsUi,
    refreshOnboardingCapabilities,
    refreshStudioForProject,
    renderDiagnosticsSettingsPanel,
    renderGodotUi,
    renderMcpSettingsPanel,
    saveGodotPath,
    stopGodotInstallPolling,
    syncGodotPluginVisibility,
  };
}
