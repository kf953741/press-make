import type { ByokPresetId } from "@pressmake/protocol";
import type { ProviderCapabilityFilter } from "./ai-config.js";
import type { WorkbenchAppContext, WorkbenchShell } from "./app-context.js";
import { createAssetsWorkshop } from "./assets-workshop.js";
import { createCodeDiff } from "./code-diff.js";
import { bindWorkbenchDom, el } from "./dom.js";
import { createExportPopover } from "./exports.js";
import { createPreviewStage } from "./preview-stage.js";
import { createProjectsWorkspace } from "./projects-workspace.js";
import { createSettingsModal, type LegacySettingsModalTarget } from "./settings-modal.js";
import { createSkillsStudio } from "./skills-studio.js";
import { SingleStageController } from "./stage-controller.js";
import { createWorkbenchState, engineDisplayName, isBlankUninitializedProject } from "./state.js";
import { createStreamView } from "./stream-view.js";
import { createTuningPanel } from "./tuning.js";
import { createTurnController } from "./turns.js";
import type { PreviewSessionInfo, StudioProjectSnapshot, WorkbenchTab, WorkbenchTheme } from "./types.js";
import { createUiModeController, type UiMode } from "./ui-mode.js";

export {
  type ProviderCapabilityFilter,
  type MediaDefaultCapabilityKey,
  resolveByokProfileForPreset,
  resolveByokProfileStorageKey,
  isAiReadyForSettings,
  BUILTIN_PROVIDER_IDS,
  PROVIDER_CAPABILITY_LABELS,
  isLoopbackBaseUrl,
  slugifyProviderId,
  parseModelIdList,
  type CustomProviderFormDraft,
  validateCustomProviderDraft,
  matchesProviderCapabilityFilter,
  filterProvidersCatalog,
  encodeMediaModelRef,
  decodeMediaModelRef,
  applyMediaDefaultChange,
  removeCustomProviderFromSettings,
  resolveEffectiveImageModel,
  resolveEffectiveSpeechModel,
  resolveSpeechVoiceOptions,
  CUSTOM_SPEECH_VOICE_SENTINEL,
  resolveTtsVoiceUiSelection,
  buildFallbackMediaCapabilities,
} from "./ai-config.js";

export {
  MAX_COMPOSER_ATTACHMENTS,
  MAX_ATTACHMENT_DATA_URL_LENGTH,
  ALLOWED_ATTACHMENT_MIME_TYPES,
  validateComposerAttachment,
  appendComposerAttachment,
} from "./composer-attachments.js";

export {
  type TurnTimelineStep,
} from "./state.js";

export {
  type FailureDiagnosisRepairPayload,
  buildFailureDiagnosisRepairPayload,
  buildRuntimeConsoleRepairPrompt,
} from "./turn-diagnosis.js";

export {
  formatQrSvgDataUrl,
} from "./preview-stage.js";

export {
  resolveTemplatesForEngine,
  findCatalogTemplateBySkeleton,
  resolveStarterPromptRecipes,
  applyStarterPrompt,
  isPortraitSkeleton,
} from "./template-catalog.js";

function startWorkbench(): void {
  const dom = bindWorkbenchDom();
  const desktop = window.pressmakeDesktop;
  const stage = new SingleStageController();
  const state = createWorkbenchState();

  const {
    shell: shellState,
    project: projectState,
    turn: turnState,
    tuning: tuningState,
    stage: stageState,
    settings: settingsState,
  } = state;

  let controllersReady = false;

  function syncExportTopButtonLabel(): void {
    if (!controllersReady) return;
    const isCreator = uiMode.isCreatorMode();
    dom.btnExportZip.textContent = settings.t(isCreator ? "titlebar.sharePublish" : "titlebar.export");
    dom.btnExportZip.title = settings.t(isCreator ? "titlebar.sharePublishTitle" : "titlebar.exportTitle");
  }

  const uiMode = createUiModeController({
    toggleButton: dom.btnUiModeToggle,
    getActiveTab: () => shellState.activeTab,
    onSwitchToSafeTab: (tab) => setActiveTab(tab),
    getLocale: () => (controllersReady ? settings.getLocale() : "zh-CN"),
    bindShortcutTarget: document,
    onModeChange: (mode, policies) => {
      if (!controllersReady) return;
      if (policies.forceExecuteMode) {
        turns.setComposerMode("execute");
      }
      syncExportTopButtonLabel();
      updateStatusChrome();
      showToast(
        mode === "developer"
          ? "已切换为开发者模式（显示代码、变更与专业参数）"
          : "已切换为极简创作模式（专注试玩、改编与分享）",
        2400,
      );
    },
  });

  const shell: WorkbenchShell = {
    isAnyWriteRunning,
    showToast,
    updateStatusChrome,
    isCurrentWorkspaceRevision,
    setActiveTab,
    isSyncPendingSnapshot,
    copyTextWithToast,
    writeClipboardText,
  };

  // Controllers are constructed synchronously. Cross-panel calls begin after event wiring.
  const context: WorkbenchAppContext = {
    dom,
    desktop,
    stage,
    state,
    shell,
    uiMode,
    get projects() { return projects; },
    get preview() { return preview; },
    get tuning() { return tuning; },
    get assets() { return assets; },
    get skills() { return skills; },
    get revisions() { return revisions; },
    get exporter() { return exporter; },
    get stream() { return stream; },
    get turns() { return turns; },
    get settings() { return settings; },
  };

  const projects = createProjectsWorkspace(context);
  const preview = createPreviewStage(context);
  const tuning = createTuningPanel(context);
  const assets = createAssetsWorkshop(context);
  const skills = createSkillsStudio(context);
  const revisions = createCodeDiff(context);
  const exporter = createExportPopover(context);
  const stream = createStreamView(context);
  const turns = createTurnController(context);
  const settings = createSettingsModal(context);
  controllersReady = true;

  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  function showToast(message: string, durationMs = 2800): void {
    dom.toast.textContent = message;
    dom.toast.classList.add("visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => dom.toast.classList.remove("visible"), durationMs);
  }

  function syncWindowsTitlebarOverlayInset(): void {
    const nav = navigator as Navigator & {
      windowControlsOverlay?: {
        visible?: boolean;
        getTitlebarAreaRect?: () => { x: number; width: number };
        addEventListener?: (type: string, listener: () => void) => void;
      };
    };
    const rect = nav.windowControlsOverlay?.getTitlebarAreaRect?.();
    if (rect && rect.width > 0 && window.innerWidth > rect.width) {
      const rightInset = Math.max(120, Math.ceil(window.innerWidth - (rect.x + rect.width)) + 12);
      dom.appWindow.style.setProperty("--pm-win-overlay-right", `${rightInset}px`);
    }
  }

  async function applyTheme(theme: WorkbenchTheme): Promise<{ ok: boolean; theme: WorkbenchTheme }> {
    const res = await desktop.setWindowTheme({ theme });
    if (!res?.ok) {
      throw new Error(`Native window theme update failed for "${theme}"`);
    }
    shellState.theme = res.theme;
    dom.appWindow.setAttribute("data-theme", res.theme);
    dom.btnThemeToggle.textContent = res.theme === "dark" ? "暖白" : "暗色";
    revisions.setEditorTheme(res.theme);
    try {
      window.localStorage.setItem("pressmake.theme", res.theme);
    } catch {
      // ignore
    }
    return res;
  }

  function setActiveTab(tab: WorkbenchTab, refreshCode = true): void {
    shellState.activeTab = tab;
    dom.stagePane.dataset.activeTab = tab;
    if (projectState.snapshot) {
      dom.welcomeOverlay.classList.add("hidden");
    }
    if (tab !== "game") {
      preview.setStageMoreOpen(false);
      preview.cancelStageRecording();
      preview.pauseWave3ForInactiveTab();
      preview.deferMountForInactiveTab();
    }
    for (const btn of dom.stageTabs.querySelectorAll<HTMLButtonElement>(".tab")) {
      btn.classList.toggle("active", btn.dataset.tab === tab);
    }
    const views: Record<WorkbenchTab, string> = {
      game: "view-game",
      tuning: "view-tuning",
      assets: "view-assets",
      code: "view-code",
      diff: "view-diff",
    };
    for (const [k, id] of Object.entries(views)) {
      el(id).classList.toggle("active", k === tab);
    }
    preview.syncSceneInspectorVisibility();
    if (tab === "game") preview.resumeDeferredMount();
    if (tab === "assets") {
      void assets.refreshWorkspaceMediaSection();
    }
    if (tab === "code" && refreshCode) {
      void revisions.refreshCodeExplorer();
    }
    if (tab === "diff") {
      void revisions.refreshDiffPanel();
    }
  }

  function isSyncPendingSnapshot(snap: StudioProjectSnapshot | null): boolean {
    if (!snap) return false;
    return projectState.workspaceSyncPending || Boolean(snap.syncState.pendingSyncSourceRev) ||
      snap.syncState.syncedCasVersion < snap.pointers.casVersion;
  }

  function isAnyWriteRunning(): boolean {
    return turnState.isBootstrapping || turnState.isMutatingTurn;
  }

  let promptDispatchWasBusy = false;
  function updateStatusChrome(): void {
    const promptDispatchBusy = isAnyWriteRunning() || projectState.projectSwitching ||
      Boolean(projectState.snapshot?.activeTurn || projectState.snapshot?.busyByOtherProcess) ||
      isSyncPendingSnapshot(projectState.snapshot);
    if (promptDispatchWasBusy && !promptDispatchBusy) turns.drainPromptQueueIfIdle();
    promptDispatchWasBusy = promptDispatchBusy;
    revisions.updateCodeEditorChrome();
    preview.renderDiagnosticsDrawer();
    preview.renderStageConsoleDrawer();
    const snap = projectState.snapshot;
    const currentPreview = stage.getCurrentPreview();
    const ab = stage.getAbState();
    const inAb = Boolean(ab?.active);
    const bridgeMode = stage.getBridgeMode();
    const isLegacy = bridgeMode === "legacy";
    const syncPending = isSyncPendingSnapshot(snap);

    // Strictly reflect the ACTUAL mounted revision on stage (never lie "v1" while running draft rev=null!)
    const mountedRev = currentPreview ? currentPreview.revision : (snap?.pointers.previewRev ?? null);
    const hasDirty = !inAb && tuningState.dirtyKeys.size > 0;
    const hasProject = Boolean(snap);
    const canCommit = Boolean(
      snap &&
        (snap.pointers.previewRev !== null || (snap.project.skeletonId !== "blank" && currentPreview)) &&
        !snap.busyByOtherProcess &&
        !projectState.projectSwitching &&
        !isAnyWriteRunning() &&
        !inAb &&
        !syncPending &&
        !stageState.aiPreviewPending &&
        !snap.needsRepair,
    );

    dom.btnWelcomeResume.classList.toggle("hidden", !hasProject);
    if (hasProject && snap) {
      dom.btnWelcomeResume.textContent = `← 返回当前项目（${snap.project.name}）`;
    }
    dom.stagePane.dataset.hasProject = String(hasProject);
    dom.quickTuneStrip.classList.toggle("hidden", !hasProject);
    dom.topProjectName.textContent = snap ? snap.project.name : "Press Make";
    dom.topProjectEngine.textContent = snap ? engineDisplayName(snap.project.engineId) : "多引擎";
    const showGodotStageControls = snap?.project.engineId === "godot-4" && settings.isGodotSurfaceVisible();
    dom.btnOpenInGodot.classList.toggle("hidden", !showGodotStageControls);
    dom.btnGodotSetup.classList.toggle("hidden", !showGodotStageControls);
    syncExportTopButtonLabel();

    const isBlankPreV1 = isBlankUninitializedProject(snap);
    const chatOpsDisabled = !hasProject || isAnyWriteRunning() || projectState.projectSwitching;
    dom.btnChatCompact.disabled = chatOpsDisabled;
    dom.btnChatNew.disabled = chatOpsDisabled;
    dom.verBtn.disabled = !hasProject || (snap?.revisions.length ?? 0) === 0;
    dom.verBtnLabel.textContent = !hasProject ? "历史" : mountedRev !== null ? `v${mountedRev}` : isBlankPreV1 ? "空白" : "草稿";
    const quickDisabled = projectState.projectSwitching || turnState.isBootstrapping;
    for (const card of dom.welcomeQuickTemplates.querySelectorAll<HTMLButtonElement>("[data-quick-skeleton], [data-remix-action]")) {
      card.disabled = quickDisabled;
    }
    dom.btnWelcomeHeroCreate.disabled = quickDisabled;
    dom.btnStageTitle.disabled = !currentPreview;
    dom.btnStageRestart.disabled = !currentPreview;
    dom.btnStageFullscreen.disabled = !currentPreview;
    dom.btnStageFullscreen.classList.toggle("active", stageState.stageFullscreen);
    dom.btnLanPreview.disabled = !hasProject || (!currentPreview && snap?.pointers.previewRev === null);
    dom.btnLanPreview.classList.toggle("active", Boolean(stageState.lanPreview?.active));
    dom.btnCaptureCover.disabled = !currentPreview || stageState.coverCaptureBusy || projectState.projectSwitching;
    preview.renderRecordingControl(currentPreview);
    preview.renderWave3StageChrome(currentPreview);
    dom.btnPickMode.disabled = !currentPreview || bridgeMode !== "connected";
    dom.btnExportZip.disabled =
      !hasProject || isAnyWriteRunning() || projectState.projectSwitching || syncPending || Boolean(snap?.needsRepair);
    if (dom.exportPopover.classList.contains("open")) {
      exporter.renderExportPopover();
    }
    dom.btnAbToggle.disabled =
      !snap || snap.revisions.length < 2 || isAnyWriteRunning() || syncPending;
    dom.btnAspectToggle.disabled = inAb;

    // Honest, creator-friendly status pill
    dom.stageStateDot.className = "status-dot";
    if (!snap) {
      dom.stageStateText.textContent = "准备就绪";
    } else if (snap.needsRepair) {
      dom.stageStateDot.classList.add("rose");
      dom.stageStateText.textContent = "需要修复";
    } else if (syncPending) {
      dom.stageStateDot.classList.add("rose");
      dom.stageStateText.textContent = "待恢复同步";
    } else if (inAb && ab) {
      dom.stageStateDot.classList.add("amber");
      dom.stageStateText.textContent = `对比中 · ${ab.showing} (v${ab.showing === "A" ? ab.revA : ab.revB})`;
    } else if (isAnyWriteRunning()) {
      dom.stageStateDot.classList.add("pulse");
      dom.stageStateText.textContent = turnState.activeTurnPhase
        ? `${turnState.activeTurnPhase}…`
        : "正在更新…";
    } else if (isBlankPreV1 && !currentPreview) {
      dom.stageStateDot.classList.add("amber");
      dom.stageStateText.textContent = "空白项目 · 待首版构建";
    } else if (stageState.aiPreviewPending) {
      dom.stageStateDot.classList.add("amber");
      dom.stageStateText.textContent = `v${snap.pointers.previewRev} 可试玩${mountedRev === null ? "" : ` · 当前 v${mountedRev}`}`;
    } else if (hasDirty || currentPreview?.isPrebuiltSample || mountedRev === null) {
      dom.stageStateDot.classList.add("amber");
      dom.stageStateText.textContent =
        mountedRev === null
          ? snap.pointers.previewRev !== null
            ? `试玩草稿（v${snap.pointers.previewRev} 已就绪）`
            : "试玩草稿"
          : `试玩草稿（基于 v${mountedRev}）`;
    } else {
      dom.stageStateText.textContent = `已保存 v${mountedRev}`;
    }

    dom.verBtnDot.className =
      syncPending || snap?.needsRepair
        ? "status-dot rose"
        : hasDirty || mountedRev === null
          ? "status-dot amber"
          : "status-dot";

    const showProgress = isAnyWriteRunning();
    dom.turnProgressBanner.classList.toggle("open", showProgress);
    if (showProgress) {
      dom.turnProgressLabel.textContent = turnState.activeTurnPhase
        ? `${turnState.activeTurnPhase}（当前游戏仍可继续试玩）`
        : "正在后台生成与检查，当前游戏仍可继续试玩…";
    }

    // Live tuning sliders stay ENABLED during background v1 bootstrap (`isBootstrapping`)!
    // Locked during read-only A/B compare, explicit mutation turn, or sync recovery!
    const canEditValues = Boolean(
      currentPreview && snap && !turnState.isMutatingTurn && !stageState.aiPreviewPending && !inAb && !syncPending && !snap.needsRepair,
    );
    const canLiveHotPatch = canEditValues && bridgeMode === "connected";
    tuning.renderQuickSliders(!canEditValues || isLegacy);

    if (inAb) {
      dom.tuningFootHint.textContent = "版本对比中：已锁定参数与视口，退出对比后恢复编辑";
    } else if (stageState.aiPreviewPending) {
      dom.tuningFootHint.textContent = `试玩 v${snap?.pointers.previewRev} 后可继续调参`;
    } else if (isLegacy) {
      dom.tuningFootHint.textContent = "旧版游戏暂不支持实时拖动生效，调完后点击保存即可应用";
    } else if (syncPending) {
      dom.tuningFootHint.textContent = "工作区同步尚未完成，重新打开项目即可自动恢复";
    } else if (canLiveHotPatch) {
      dom.tuningFootHint.textContent = "拖动滑条即刻在画面中生效，满意后保存为新版本";
    } else {
      dom.tuningFootHint.textContent = "保存后将自动试玩检查并生成新版本";
    }

    const nextRevNum = Math.max(0, ...(snap?.revisions.map((r) => r.revision) ?? [])) + 1;
    dom.btnQuickReset.disabled = !hasDirty || turnState.isMutatingTurn || stageState.aiPreviewPending || inAb || syncPending;
    dom.btnQuickSave.disabled = !hasDirty || !canCommit;
    dom.btnQuickSave.textContent = syncPending
      ? "待恢复"
      : inAb
        ? "对比中"
        : canCommit
          ? `保存为 v${nextRevNum}`
          : turnState.isBootstrapping
            ? "初始化中…"
            : "等待就绪";

    dom.btnFullReset.disabled = dom.btnQuickReset.disabled;
    dom.btnFullSave.disabled = dom.btnQuickSave.disabled;
    dom.btnFullSave.textContent = dom.btnQuickSave.textContent;

    dom.abBar.classList.toggle("open", inAb);
    dom.btnAbToggle.classList.toggle("active", inAb);
    if (inAb && ab) {
      dom.btnAbA.textContent = `A · v${ab.revA}`;
      dom.btnAbB.textContent = `B · v${ab.revB}`;
      dom.btnAbA.classList.toggle("active", ab.showing === "A");
      dom.btnAbB.classList.toggle("active", ab.showing === "B");
      dom.abSeedLabel.textContent = `同随机起点 · seed=${ab.seed}`;
    }

    projects.renderBlankStageBanner();
    settings.updateAiFooterChrome();
  }

  function isCurrentWorkspaceRevision(snap: StudioProjectSnapshot): boolean {
    const current = projectState.snapshot;
    return !projectState.projectSwitching && current?.projectSessionId === snap.projectSessionId &&
      current.pointers.previewRev === snap.pointers.previewRev &&
      current.pointers.casVersion === snap.pointers.casVersion;
  }

  async function writeClipboardText(text: string): Promise<void> {
    if (typeof desktop.copyTextToClipboard === "function") {
      await desktop.copyTextToClipboard(text);
    } else {
      await navigator.clipboard.writeText(text);
    }
  }

  async function copyTextWithToast(text: string, label: string): Promise<void> {
    try {
      await writeClipboardText(text);
      showToast(`已复制 ${label}`);
    } catch {
      showToast("剪贴板复制失败，请手动选中复制");
    }
  }

  function exposeTestHook(): void {
    window.__PM_WORKBENCH_TEST__ = {
      getState: () => {
        const firstSlider = dom.quickSliders.querySelector<HTMLInputElement>("input[type='range']");
        return {
          theme: shellState.theme,
          uiMode: uiMode.getMode(),
          platform: dom.appWindow.getAttribute("data-platform"),
          activeTab: shellState.activeTab,
          mobileAspect: stageState.mobileAspect,
          stageFullscreen: stageState.stageFullscreen,
          iframeCount: document.querySelectorAll("iframe").length,
          bridgeMode: stage.getBridgeMode(),
          currentPreview: stage.getCurrentPreview(),
          abState: stage.getAbState(),
          selectedObject: stageState.selectedObject,
          dirtyKeys: [...tuningState.dirtyKeys],
          workspaceSyncPending: projectState.workspaceSyncPending,
          slidersDisabled: firstSlider ? firstSlider.disabled : true,
          verLabel: dom.verBtnLabel.textContent,
          stateText: dom.stageStateText.textContent,
          streamCount: stream.noteCount(),
          aiSettings: settingsState.aiSettings,
          mediaCaps: settingsState.mediaCaps,
          consoleCount: stage.getConsoleEntries().length,
        };
      },
      setTheme: (theme: WorkbenchTheme) => applyTheme(theme),
      setUiMode: (mode: UiMode) => uiMode.setMode(mode),
      setActiveTab: (tab: WorkbenchTab) => setActiveTab(tab),
      setStageFullscreen: (enabled: boolean) => preview.setStageFullscreen(enabled),
      getConsoleEntries: () => [...stage.getConsoleEntries()],
      getCodeEditorValue: revisions.getEditorValue,
      setCodeEditorValue: revisions.setEditorValue,
      openAiSettings: (
        tab?: LegacySettingsModalTarget,
        preset?: ByokPresetId,
        opts?: { providerFilter?: ProviderCapabilityFilter; expandProviderId?: string },
      ) => settings.openAiSettingsModal(tab, preset, opts),
      closeAiSettings: () => settings.closeAiSettingsModal(),
      openProjectsHub: () => projects.openProjectsHub(),
      closeProjectsHub: () => projects.closeProjectsHub(),
      getLocale: () => settings.getLocale(),
      setLocale: (locale: "zh-CN" | "en-US") => settings.setLocale(locale),
      openExportFactory: () => exporter.openExportFactoryModal(),
      closeExportFactory: () => exporter.closeExportFactoryModal(),
      openCloudPublish: () => exporter.openCloudPublishModal(),
      closeCloudPublish: () => exporter.closeCloudPublishModal(),
      openNewProjectModal: (
        engine?: "phaser-2d" | "three-3d" | "godot-4",
        mode?: "blank" | "template",
      ) => projects.openNewProjectModal(engine, mode),
      closeNewProjectModal: () => projects.closeNewProjectModal(),
      refreshManagedProjects: () => projects.refreshManagedProjects(),
      getManagedProjects: () => projectState.managedProjects,
      setMobileAspect: (enabled: boolean) =>
        preview.applyStageViewportPreset(enabled ? "mobile-9x16" : "desktop-16x9"),
      setPickMode: (active: boolean) => preview.setPickMode(active),
      clearSelection: () => preview.clearSelectionUi(),
      mountPreview: async (preview: PreviewSessionInfo, enableBridge = true) => {
        dom.welcomeOverlay.classList.add("hidden");
        return stage.mount(dom.stageFrame, {
          preview,
          enableBridge,
          captureFreezeFrame: false,
        });
      },
      tuneLive: (patch: Record<string, number | boolean>) => stage.bridge.tune(patch),
      pickAtNormalized: (nx: number, ny: number) => preview.handlePickAtNormalized(nx, ny),
      getLastProjection: () => stage.getLastProjection(),
      getStageBoxRect: () => {
        const r = dom.stageFrameBox.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      },
      swapAb: async (session: PreviewSessionInfo) => {
        dom.welcomeOverlay.classList.add("hidden");
        return stage.mount(dom.stageFrame, {
          preview: session,
          enableBridge: true,
          captureFreezeFrame: true,
          onFreezeFrame: preview.setFreezeFrame,
          captureRect: preview.captureStageFreezeUrl,
        });
      },
      startAbCompare: (revA: number, revB: number) => preview.startAbCompare(revA, revB),
      switchAbSide: (side: "A" | "B") => preview.switchAbSide(side),
      exitAbCompare: () => preview.exitAbCompare(),
      syncFromHost: async () => {
        const snap = await projects.refreshSnapshot();
        if (snap) {
          tuning.syncDraftFromSnapshot();
          projects.renderRail();
          tuning.renderTuningPanel();
          assets.renderAssetsPanel();
          revisions.renderVersionPopover();
          stream.renderStream();
          updateStatusChrome();
        }
        return snap;
      },
      waitForInit: () => initReadyPromise,
    };
  }

  let resolveInitReady!: () => void;

  const initReadyPromise = new Promise<void>((resolve) => {
    resolveInitReady = resolve;
  });

  async function init(): Promise<void> {
    try {
    revisions.initializeEditor();
    assets.initializeViewers();
      wireEvents();
      settings.applySavedLocale();
      uiMode.refreshLabels();
      if (uiMode.isCreatorMode()) {
        turns.setComposerMode("execute");
      }
      syncExportTopButtonLabel();
      settings.syncGodotPluginVisibility();
      projects.updateWelcomeTemplateCount();
      projects.renderWelcomeRemixGallery();
      exposeTestHook();

      const savedTheme: WorkbenchTheme = (() => {
        try {
          return window.localStorage.getItem("pressmake.theme") === "light" ? "light" : "dark";
        } catch {
          return "dark";
        }
      })();
      await applyTheme(savedTheme).catch(() => {});

      const info = await desktop.getDesktopInfo().catch(() => null);
      shellState.desktopInfo = info;
      if (info) {
        dom.appWindow.setAttribute("data-platform", info.platform);
        if (info.platform === "win32") {
          syncWindowsTitlebarOverlayInset();
          window.addEventListener("resize", syncWindowsTitlebarOverlayInset);
        }
        dom.bridgePopTitle.textContent = `本机运行环境 · ${info.platform} (${info.arch})`;
        dom.bridgePopBody.textContent = `Electron ${info.electronVersion} · Node ${info.nodeVersion} · 游戏运行在离线安全沙箱，API Key 仅存本机系统保险箱。`;
      }

      await Promise.all([
        settings.refreshAiConfiguration(),
        settings.refreshEnginePlugins(),
        settings.refreshOnboardingCapabilities(),
      ]);
      projectState.engineCatalog = await desktop.listEngineCatalog().catch(() => []);
      projects.updateWelcomeTemplateCount();
      projects.renderWelcomeRemixGallery();
      await projects.refreshManagedProjects();
      const existing = await projects.refreshSnapshot();
      settings.syncGodotPluginVisibility();
      projects.updateWelcomeTemplateCount();
      projects.renderWelcomeRemixGallery();
      if (existing) {
        preview.applyStageAspectForSkeleton(existing.project.skeletonId);
        await stream.refreshChatHistory(existing);
        tuning.syncDraftFromSnapshot();
        tuning.renderTuningPanel();
        assets.renderAssetsPanel();
        revisions.renderVersionPopover();
        stream.showWorkspaceRecoveryBackup(existing);
        stream.renderStream();
        updateStatusChrome();
        void projects.refreshStorageUsage();
        if (isBlankUninitializedProject(existing)) {
          dom.welcomeOverlay.classList.add("hidden");
          if (existing.project.engineId === "godot-4") {
            await settings.refreshGodotStatus();
          }
          updateStatusChrome();
          settings.renderGodotUi();
        } else if (existing.project.engineId === "godot-4" && existing.pointers.previewRev === null) {
          dom.welcomeOverlay.classList.add("hidden");
          await settings.refreshGodotStatus();
          updateStatusChrome();
          settings.renderGodotUi();
        } else {
          await preview.mountPreviewRevision({ captureFreeze: false });
        }
      } else {
        stream.renderStream();
        updateStatusChrome();
      }
    } finally {
      resolveInitReady();
    }
  }

  function wireEvents(): void {
    settings.bindSettingsEntryEvents();

    dom.btnThemeToggle.addEventListener("click", () => {
      void applyTheme(shellState.theme === "dark" ? "light" : "dark").catch((err) => {
        showToast(`主题切换失败：${err instanceof Error ? err.message : String(err)}`);
      });
    });
    dom.verBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      preview.setStageMoreOpen(false);
      dom.bridgePopover.classList.remove("open");
      dom.exportPopover.classList.remove("open");
      revisions.renderVersionPopover();
      dom.verPopover.classList.toggle("open");
    });
    dom.bridgeIcon.addEventListener("click", (e) => {
      e.stopPropagation();
      preview.setStageMoreOpen(false);
      dom.verPopover.classList.remove("open");
      dom.exportPopover.classList.remove("open");
      dom.bridgePopover.classList.toggle("open");
      if (dom.bridgePopover.classList.contains("open")) {
        void projects.refreshStorageUsage();
      }
    });
    document.addEventListener("click", (e) => {
      const target = e.target as Node | null;
      if (target && !dom.verPopover.contains(target) && target !== dom.verBtn) {
        dom.verPopover.classList.remove("open");
      }
      if (target && !dom.bridgePopover.contains(target) && target !== dom.bridgeIcon) {
        dom.bridgePopover.classList.remove("open");
      }
      if (target && !dom.exportPopover.contains(target) && target !== dom.btnExportZip) {
        dom.exportPopover.classList.remove("open");
      }
      if (target && !dom.stageMorePopover.contains(target) && !dom.btnStageMore.contains(target)) {
        preview.setStageMoreOpen(false);
      }
    });
    // Global Escape modal dismiss & Cmd+Z / Ctrl+Z quick rollback to previous revision when not editing text
    window.addEventListener("beforeunload", () => {
      uiMode.dispose();
      turns.disposePromptQueueAndRetry();
      settings.stopGodotInstallPolling();
      preview.cancelStageRecording();
      preview.disposeWave3Tools();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        if (turns.cancelVisibleRetry()) {
          ev.preventDefault();
          return;
        }
        const dismiss = [
          [dom.cloudPublishModal, () => exporter.closeCloudPublishModal()],
          [dom.exportFactoryModal, () => exporter.closeExportFactoryModal()],
          [dom.clipStudioModal, () => preview.closeClipStudioModal()],
          [dom.skillsStudioModal, () => skills.closeSkillsStudioModal()],
          [dom.lanPreviewModal, () => preview.closeLanPreviewModal()],
          [dom.newProjectModal, () => projects.closeNewProjectModal()],
          [dom.projectsHubModal, () => projects.closeProjectsHub()],
          [dom.assetLightboxModal, () => assets.closeAssetLightbox()],
          [dom.aiSettingsModal, () => settings.closeAiSettingsModal()],
          [dom.exportPopover, () => dom.exportPopover.classList.remove("open")],
          [dom.stageMorePopover, () => {
            preview.setStageMoreOpen(false);
            dom.btnStageMore.focus();
          }],
        ] as const;
        const openLayer = dismiss.find(([element]) => element.classList.contains("open"));
        if (openLayer) {
          ev.preventDefault();
          openLayer[1]();
          return;
        }
        if (preview.isAnnotatorOpen()) {
          ev.preventDefault();
          preview.closeStageAnnotator();
          return;
        }
        if (stageState.stageFullscreen) {
          ev.preventDefault();
          preview.setStageFullscreen(false);
          return;
        }
        if (stageState.theatreMode) {
          ev.preventDefault();
          preview.setStageTheatreMode(false);
          return;
        }
      }
      const target = ev.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable ||
          Boolean(target.closest(".cm-editor")));
      if (isEditable) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "z") {
        if (preview.handleAnnotatorUndo(ev.shiftKey)) {
          ev.preventDefault();
          return;
        }
        if (ev.shiftKey) return;
        const snap = projectState.snapshot;
        const curRev = snap?.revisions.find((r) => r.revision === snap.pointers.previewRev);
        if (curRev?.parentRevision && !isAnyWriteRunning() && !stage.getAbState()?.active) {
          ev.preventDefault();
          void tuning.handleRollback(curRev.parentRevision);
        }
      }
    });
    for (const tabBtn of dom.stageTabs.querySelectorAll<HTMLButtonElement>(".tab")) {
      tabBtn.addEventListener("click", () => {
        const tab = tabBtn.dataset.tab as WorkbenchTab | undefined;
        if (tab) setActiveTab(tab);
      });
    }

    projects.bindEvents();
    settings.bindEvents();
    preview.bindEvents();
    tuning.bindEvents();
    revisions.bindEvents();
    assets.bindEvents();
    exporter.bindEvents();
    skills.bindEvents();
    turns.bindEvents();
  }

  void init();
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  startWorkbench();
}
