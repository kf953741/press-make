import type { ByokPresetId } from "@pressmake/protocol";
import type { ProviderCapabilityFilter } from "./ai-config.js";
import type { WorkbenchAppContext, WorkbenchShell } from "./app-context.js";
import { createAssetsWorkshop } from "./assets-workshop.js";
import {
  createCloudCommunityGalleryView,
  createCloudCommunityPlayerModal,
} from "./cloud-community/index.js";
import { createCodeDiff } from "./code-diff.js";
import { bindWorkbenchDom, el } from "./dom.js";
import { createExportPopover } from "./exports.js";
import { createHomeSharedToolsController } from "./home-lobby.js";
import { createLiveGrowthController } from "./live-growth/index.js";
import { MODEL_SWITCHER_DISMISS_EVENT } from "./model-switcher/index.js";
import { createPreviewStage, formatQrSvgDataUrl } from "./preview-stage.js";
import { createProjectsWorkspace } from "./projects-workspace.js";
import { runWorkbenchStartupHydration } from "./rail-projects-cache.js";
import { createSettingsModal, type LegacySettingsModalTarget } from "./settings-modal.js";
import { CreatorSessionClient } from "./session/creator-session-client.js";
import { StageObjectInspectorPanel } from "./session/object-inspector.js";
import { createSkillsStudio } from "./skills-studio.js";
import { SingleStageController } from "./stage-controller.js";
import { createWorkbenchState, engineDisplayName, isBlankUninitializedProject } from "./state.js";
import { createStreamView } from "./stream-view.js";
import { createStudioUxCoordinator } from "./studio-ux/index.js";
import { createTuningPanel } from "./tuning.js";
import { createTurnController } from "./turns.js";
import type {
  PreviewSessionInfo,
  StudioProjectSnapshot,
  WorkbenchSurface,
  WorkbenchTab,
  WorkbenchTheme,
} from "./types.js";
import { createUiModeController, type UiMode } from "./ui-mode.js";
import { createVersionHistoryController } from "./version-history/index.js";
import { appendPromptToComposerDraft } from "./workshop-helpers.js";
import { createVfxPreviewStageController } from "./workshop/vfx-preview-stage.js";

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

  const THEME_SUN_ICON_SVG =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="4.2" />' +
    '<path d="M12 2.5v2.2M12 19.3v2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6" />' +
    "</svg>";
  const THEME_MOON_ICON_SVG =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M20.4 14.5A8.5 8.5 0 1 1 9.5 3.6a6.8 6.8 0 0 0 10.9 10.9z" />' +
    "</svg>";

  function syncTopbarTabChrome(): void {
    const tab = shellState.activeTab;
    dom.appWindow.dataset.activeTab = tab;
    const onAssets = tab === "assets";
    dom.btnPickMode.classList.toggle("hidden", onAssets);
    if (onAssets) {
      dom.btnPickMode.disabled = true;
    }
  }

  function syncExportTopButtonLabel(): void {
    if (!controllersReady) return;
    const isCreator = uiMode.isCreatorMode();
    const isEn = settings.getLocale() === "en-US";
    // Unified concise topbar Publish label across Creator and Developer modes (Dev menu retains full export options).
    dom.btnExportZip.textContent = isEn ? "Publish" : "发布";
    dom.btnExportZip.title = settings.t(isCreator ? "titlebar.sharePublishTitle" : "titlebar.exportTitle");
  }

  const uiMode = createUiModeController({
    toggleButton: null,
    getActiveTab: () => shellState.activeTab,
    onSwitchToSafeTab: (tab) => {
      if (shellState.surface === "workspace") {
        setActiveTab(tab);
      } else {
        // Update background workspace pending tab without stealing foreground surface.
        shellState.activeTab = tab;
        dom.stagePane.dataset.activeTab = tab;
        syncTopbarTabChrome();
        for (const btn of dom.stageTabs.querySelectorAll<HTMLButtonElement>(".tab")) {
          btn.classList.toggle("active", btn.dataset.tab === tab);
        }
      }
    },
    getLocale: () => (controllersReady ? settings.getLocale() : "zh-CN"),
    bindShortcutTarget: document,
    onModeChange: (mode, policies) => {
      if (!controllersReady) return;
      if (policies.forceExecuteMode) {
        turns.setComposerMode("execute");
      }
      syncTopbarTabChrome();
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
    getSurface: () => shellState.surface,
    getSurfaceNavGen: () => shellState.surfaceNavGen,
    showHome: (opts) => transitionSurface("home", opts),
    showCommunity: () => transitionSurface("community"),
    enterWorkspace: (opts) => transitionSurface("workspace", opts),
    updateStatusChrome,
    isCurrentWorkspaceRevision,
    setActiveTab,
    isSyncPendingSnapshot,
    copyTextWithToast,
    writeClipboardText,
    getWelcomePromptStyle: () => (controllersReady ? studioUx.getDraftStyle("home") : null),
    setWelcomePromptStyle: (family, opts) => {
      if (controllersReady) studioUx.setDraftStyle("home", family, opts);
    },
    decorateComposerPrompt: (prompt) => (controllersReady ? studioUx.decorateComposerPrompt(prompt) : prompt),
    setComposerPromptStyle: (family, opts) => {
      if (!controllersReady) return;
      const owner = projectState.snapshot?.projectSessionId ?? "home";
      studioUx.setDraftStyle(owner, family, opts);
    },
    clearWelcomePromptStyle: () => { if (controllersReady) studioUx.clearWelcomePromptStyle(); },
    clearComposerPromptStyle: () => { if (controllersReady) studioUx.clearComposerPromptStyle(); },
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
    get creatorSession() { return creatorSession; },
    get objectInspector() { return objectInspector; },
    get liveGrowth() { return liveGrowth; },
  };

  const creatorSession = new CreatorSessionClient({
    desktop,
    stage,
    getProjectSnapshot: () => projectState.snapshot,
    canEdit: () => !isAnyWriteRunning() && !projectState.projectSwitching &&
      !projectState.snapshot?.busyByOtherProcess && !projectState.snapshot?.needsRepair &&
      !projectState.snapshot?.activeTurn &&
      !stageState.aiPreviewPending && !stage.getAbState()?.active &&
      !isSyncPendingSnapshot(projectState.snapshot) && Boolean(projectState.snapshot && isCurrentWorkspaceRevision(projectState.snapshot)) &&
      (!stage.getCurrentPreview() || (!stage.getCurrentPreview()?.isDraft && stage.getCurrentPreview()?.revision === projectState.snapshot?.pointers.previewRev)),
  });
  const objectInspector = new StageObjectInspectorPanel({
    container: document.getElementById("stage-object-inspector"),
    creatorSession,
    onStatusChange: () => {
      if (!controllersReady) return;
      tuning.renderTuningPanel();
      updateStatusChrome();
    },
    onPromoteVersion: () => {
      if (!controllersReady) return;
      void tuning.handleSaveTuning();
    },
    showToast,
  });
  creatorSession.subscribe((sessionSnap) => {
    if (!controllersReady || !sessionSnap) return;
    const baseValues = projectState.snapshot?.config?.values ?? {};
    tuningState.draftValues = { ...sessionSnap.documentView.values };
    tuningState.dirtyKeys.clear();
    for (const [key, value] of Object.entries(sessionSnap.documentView.values)) {
      if (baseValues[key] !== value) tuningState.dirtyKeys.add(key);
    }
    tuning.renderTuningPanel();
    studioUx.renderAll();
    updateStatusChrome();
  });

  const projects = createProjectsWorkspace(context);
  const preview = createPreviewStage(context);
  const tuning = createTuningPanel(context);
  const rawAssets = createAssetsWorkshop(context);
  const vfxWorkshop = createVfxPreviewStageController({
    desktop,
    getSnapshot: () => projectState.snapshot,
    isProjectSwitching: () => projectState.projectSwitching,
    isSyncPendingSnapshot,
    isCurrentWorkspaceRevision,
    onPauseSiblingStudios: () => {
      rawAssets.setTabActive(false);
    },
    onResumeSiblingStudios: () => {
      rawAssets.setTabActive(shellState.activeTab === "assets");
    },
    onInsertComposerDraft: (instruction, dedupeToken) => {
      dom.composerInput.value = appendPromptToComposerDraft(
        dom.composerInput.value,
        instruction,
        dedupeToken,
      );
      dom.composerInput.dispatchEvent(new Event("input", { bubbles: true }));
      if (shellState.activeTab !== "game") {
        setActiveTab("game");
      }
      dom.composerInput.focus();
      dom.composerInput.setSelectionRange(dom.composerInput.value.length, dom.composerInput.value.length);
      dom.composerInput.scrollIntoView({ behavior: "smooth", block: "nearest" });
    },
    showToast,
  });
  const assets: ReturnType<typeof createAssetsWorkshop> = {
    ...rawAssets,
    setTabActive(active: boolean) {
      rawAssets.setTabActive(active && !vfxWorkshop.isOpen());
      vfxWorkshop.setWorkshopTabActive(active);
    },
    resetWorkspaceAssets() {
      vfxWorkshop.handleProjectReset();
      rawAssets.resetWorkspaceAssets();
    },
    renderAssetsPanel() {
      rawAssets.renderAssetsPanel();
      vfxWorkshop.syncVisibilityAfterAssetsRender();
    },
    async refreshWorkspaceMediaSection() {
      await Promise.all([
        rawAssets.refreshWorkspaceMediaSection(),
        vfxWorkshop.refreshIfActive(),
      ]);
    },
    selectVisualCategory() {
      vfxWorkshop.closePanel();
      rawAssets.selectVisualCategory();
    },
  };
  const skills = createSkillsStudio(context);
  const revisions = createCodeDiff(context);
  const exporter = createExportPopover(context, () => studioUx.shareFeedbackPanel.generateShareBundle("lan_qr"));
  const stream = createStreamView(context);
  const turns = createTurnController(context);
  const settings = createSettingsModal({
    dom, stage, state, shell, uiMode, projects, preview, assets, turns,
    desktop: {
      ...desktop,
      getAiSettings: () => settingsState.readAiSettings(() => desktop.getAiSettings()),
    },
  });
  const studioUx = createStudioUxCoordinator({
    desktop,
    creatorSession,
    objectInspector,
    stage,
    getProjectSnapshot: () => projectState.snapshot,
    getLocale: () => settings.getLocale(),
    getShareRevision: () => exporter.getExportTarget()?.revision || null,
    getEffectiveParamValue: (key, fallback) =>
      creatorSession.getEffectiveParamValue(
        key,
        tuningState.draftValues[key] ?? projectState.snapshot?.config?.values?.[key] ?? fallback,
      ),
    setActiveTab: (tab) => setActiveTab(tab),
    closePublishModals: () => {
      exporter.closeExportFactoryModal();
      exporter.closeCloudPublishModal();
    },
    onStatusChange: () => {
      tuning.renderTuningPanel();
      updateStatusChrome();
    },
    onQualificationDirty: () => {
      exporter.refreshStudioUxPublishSurfaces();
    },
    onDraftStyleChange: (owner) => {
      if (owner === "home" && controllersReady) {
        projects.cancelWelcomePreparation("style");
      }
    },
    copyText: (text) => writeClipboardText(text),
    showToast,
  });
  settings.subscribeLocale(() => {
    studioUx.refreshLocale();
    if (controllersReady && dom.newProjectModal.classList.contains("open")) {
      projects.refreshNewProjectModalLocale?.();
    }
  });
  const homeSharedTools = createHomeSharedToolsController(
    {
      homeAttachmentsSlot: dom.homeAttachmentsSlot,
      homeComposerToolsSlot: dom.homeComposerToolsSlot,
      welcomeHeroForm: dom.welcomeHeroForm,
      wsAttachmentsSlot: dom.wsAttachmentsSlot,
      wsComposerToolsSlot: dom.wsComposerToolsSlot,
      composerWrap: dom.composerBox.parentElement,
      tbSettingsSlot: dom.tbSettingsSlot,
      stageMoreSettingsSlot: dom.stageMoreSettingsSlot,
      composerAttachmentsRow: dom.composerAttachmentsRow,
      inpComposerFile: dom.inpComposerFile,
      btnComposerAttach: dom.btnComposerAttach,
      btnComposerAi: dom.btnComposerAi,
      composerFastBriefBar: dom.composerFastBriefBar,
      modelSwitcherPopover: dom.modelSwitcherPopover,
      btnRailAiSettings: dom.btnRailAiSettings,
    },
    {
      closePopoversBeforeMove: () => {
        dismissModelSwitcherPopover();
        studioUx.composerBrief.setMenuOpen(false);
      },
    },
  );
  const versionHistory = createVersionHistoryController({
    getRevisionThumbnail: (revision, digest) => controllersReady ? liveGrowth.getCommittedThumbnail(revision, digest) : undefined,
    verBtn: dom.verBtn,
    verBtnDot: dom.verBtnDot,
    verBtnLabel: dom.verBtnLabel,
    verPopover: dom.verPopover,
    verList: dom.verList,
    rollbackLatencyBadge: dom.rollbackLatencyBadge,
    getSnapshot: () => projectState.snapshot,
    getMountedRevision: () => {
      const currentPreview = stage.getCurrentPreview();
      return currentPreview && currentPreview.projectSessionId === projectState.snapshot?.projectSessionId
        ? currentPreview.revision : (projectState.snapshot?.pointers.previewRev ?? null);
    },
    hasUnsavedDraft: () =>
      !stage.getAbState()?.active && (tuningState.dirtyKeys.size > 0 || creatorSession.hasDirtyDraft()),
    isBlankPreV1: () => isBlankUninitializedProject(projectState.snapshot),
    isSyncPending: () => isSyncPendingSnapshot(projectState.snapshot),
    isWriteRunning: () => isAnyWriteRunning() || shortcutRollbackInFlight,
    isProjectSwitching: () => projectState.projectSwitching,
    isInAbCompare: () => Boolean(stage.getAbState()?.active),
    canSaveTemplateV1: () => {
      const snap = projectState.snapshot;
      return Boolean(
        snap &&
          snap.revisions.length === 0 &&
          snap.project.skeletonId !== "blank" &&
          snap.project.engineId !== "godot-4" &&
          typeof desktop.ensureV1Bootstrapped === "function",
      );
    },
    getLastRollbackBadge: () => revisions.getLastRollbackBadge(),
    getLocale: () => settings.getLocale(),
    t: (key, params) => settings.t(key, params),
    showToast,
    onDiscardUnsavedDraft: async (snap) => {
      if (!creatorSession.isSupported()) {
        await tuning.handleResetDraft();
        return;
      }
      const result = await creatorSession.discardDraft(snap);
      if (!isCurrentWorkspaceRevision(snap)) return;
      if (!result.ok) throw new Error(result.reason);
      if (stage.getCurrentPreview()) {
        await preview.mountPreviewRevision({ projectSessionId: snap.projectSessionId, captureFreeze: true });
      }
      if (isCurrentWorkspaceRevision(snap)) {
        showToast(settings.t("ver.pop.unsavedDiscarded"));
      }
    },
    onRollbackToRevision: async (targetRevision, snap) => {
      const prevRev = snap.pointers.previewRev;
      const curRecord = snap.revisions.find((r) => r.revision === prevRev);
      if (curRecord?.parentRevision === targetRevision && prevRev !== null) {
        await handleShortcutUndoRevision();
        return;
      }
      await tuning.handleRollback(targetRevision);
    },
    onMountRevision: async (targetRevision, snap) => {
      await preview.mountPreviewRevision({ projectSessionId: snap.projectSessionId, revision: targetRevision, captureFreeze: true });
    },
    onStartAbCompare: async (revA, revB) => {
      await preview.startAbCompare(revA, revB);
    },
    onSaveTemplateAsV1: async (snap) => {
      await creatorSession.flushPendingEdits();
      if (!isCurrentWorkspaceRevision(snap)) return;
      const hasDirty = tuningState.dirtyKeys.size > 0 || creatorSession.hasDirtyDraft();
      if (hasDirty) {
        await tuning.handleSaveTuning();
      } else {
        await projects.runBackgroundV1Bootstrap(snap);
      }
    },
    onCloseSiblingPopovers: () => {
      dismissModelSwitcherPopover();
      skills.closeSkillMentionPopover();
      liveGrowth.closeMilestonePopover();
      preview.setStageMoreOpen(false);
      dom.bridgePopover.classList.remove("open");
      dom.exportPopover.classList.remove("open");
    },
  });
  revisions.setVersionPopover(versionHistory);
  const liveGrowth = createLiveGrowthController({
    hudContainer: dom.liveGrowthHud,
    bubblesContainer: dom.liveGrowthBubbles,
    timelineContainer: dom.liveGrowthTimeline,
    getSnapshot: () => projectState.snapshot,
    getMountedPreview: () => stage.getCurrentPreview(),
    getActiveTurnToken: () => turnState.activeTurnToken,
    getActiveTab: () => shellState.activeTab,
    getStageFrame: () => dom.stageFrame,
    isAnnotatorOpen: () => controllersReady && preview.isAnnotatorOpen(),
    isStageRecording: () => controllersReady && preview.isStageRecording(),
    isAbComparing: () => Boolean(stage.getAbState()?.active),
    isTuningActive: () => shellState.activeTab === "tuning" || tuningState.dirtyKeys.size > 0,
    isPickModeActive: () => controllersReady && (preview.isPickModeActive() || preview.isPointEditActive()),
    isProjectSwitching: () => projectState.projectSwitching,
    setPreviewMuted: (muted) => stage.setPreviewMuted(muted),
    isPreviewMuted: () => stage.isPreviewMuted(),
    onMountLiveCandidate: async (candidateId, opts) => {
      return await preview.startDraftPreview([], candidateId, opts);
    },
    onCaptureThumbnail: () => preview.captureCurrentThumbnail(),
    readWorkspaceMediaAsset: (req) => desktop.readWorkspaceMediaAsset(req),
    onChromeUpdated: () => {
      if (!controllersReady) return;
      preview.renderDraftPreviewBar();
      projects.renderBlankStageBanner();
      if (versionHistory.isOpen()) versionHistory.renderPopover();
    },
  });
  stage.onMuteAck((ack) => {
    liveGrowth.handleMuteAck(ack);
  });
  const communityPlayerModal = createCloudCommunityPlayerModal({
    backdrop: dom.cloudCommunityPlayerModal,
    bridge: desktop,
    t: (key, params) => settings.t(key, params),
    formatQrSvgDataUrl,
    copyText: (text, label) => copyTextWithToast(text, label),
    openExternalUrl: (url) => {
      if (typeof desktop.openExternalUrl === "function") {
        void desktop.openExternalUrl({ url });
      } else {
        void copyTextWithToast(url, settings.t("pmCommunity.player.playUrlLabel"));
      }
    },
    showToast,
    getSignedIn: () => communityGallery.isSignedIn(),
    onRequestAuth: () => {
      communityPlayerModal.close();
      communityGallery.openAuthPrompt();
    },
    onEngagementUpdated: (releaseId, patch) => {
      communityGallery.applyEngagementPatch(releaseId, patch);
    },
    onRemixImported: async (result) => {
      exporter.setProjectRemixAttribution(result.projectId, result.attribution);
      closeCommunityGallery();
      await projects.refreshManagedProjects();
    },
    onClose: (releaseId) => {
      dom.workbenchTitlebar.inert = false;
      dom.cloudCommunityOverlay.inert = false;
      if (communityGallery.isOpen() && !communityGallery.focusCard(releaseId)) {
        dom.navModeCommunity.focus();
      }
    },
  });
  const communityGallery = createCloudCommunityGalleryView({
    container: dom.cloudCommunityOverlay,
    accountSlot: dom.tbCommunityAccountSlot,
    bridge: desktop,
    t: (key, params) => settings.t(key, params),
    onSelectCard: (card) => {
      communityGallery.closeActivePopovers();
      dom.workbenchTitlebar.inert = true;
      dom.cloudCommunityOverlay.inert = true;
      communityPlayerModal.open(card);
    },
    onPortalOriginResolved: (info) => {
      communityPlayerModal.setCachedOriginInfo(info);
    },
    onCardEngagementUpdated: (releaseId, patch) => {
      communityPlayerModal.syncCardEngagement(releaseId, patch);
    },
    onClose: () => {
      communityPlayerModal.close();
      dom.workbenchTitlebar.inert = false;
      if (shellState.surface === "community") {
        transitionSurface("home", { preserveWelcomePrep: true });
        if (document.activeElement === document.body) dom.navModeCreate.focus();
      }
    },
    showToast,
    openExternalUrl: (url) => {
      if (typeof desktop.openExternalUrl === "function") {
        void desktop.openExternalUrl({ url });
      }
    },
  });
  controllersReady = true;

  function dismissModelSwitcherPopover(): void {
    if (typeof window !== "undefined" && typeof Event === "function") {
      window.dispatchEvent(new Event(MODEL_SWITCHER_DISMISS_EVENT));
    }
  }

  function closeAllTransientPopovers(): void {
    versionHistory.closePopover();
    liveGrowth.closeMilestonePopover();
    dismissModelSwitcherPopover();
    studioUx.composerBrief.setMenuOpen(false);
    skills.closeSkillMentionPopover();
    dom.bridgePopover.classList.remove("open");
    dom.exportPopover.classList.remove("open");
    preview.setStageMoreOpen(false);
  }

  let syncingSurface = false;

  function transitionSurface(
    requested: WorkbenchSurface,
    opts?: { tab?: WorkbenchTab; focus?: boolean; preserveWelcomePrep?: boolean },
  ): void {
    const next: WorkbenchSurface = requested === "workspace" && !projectState.snapshot ? "home" : requested;
    const prev = shellState.surface;
    if (syncingSurface) return;
    syncingSurface = true;
    try {
      if (prev !== next) {
        shellState.surfaceNavGen += 1;
      }
      closeAllTransientPopovers();

      if (prev === "workspace" && next !== "workspace") {
        if (stageState.stageFullscreen) preview.setStageFullscreen(false);
        if (stageState.theatreMode) preview.setStageTheatreMode(false);
        projects.suspendWorkspaceStageMount();
      }
      if (prev === "home" && next !== "home" && !opts?.preserveWelcomePrep) {
        projects.cancelWelcomePreparation("leave");
      }
      if (next === "community") {
        projects.closeNewProjectModal();
        projects.closeProjectsHub();
      }

      shellState.surface = next;
      dom.appWindow.setAttribute("data-surface", next);
      dom.appWindow.classList.remove("mode-community");

      // Strict top-level visibility and inert matrix (single source of truth)
      const onHome = next === "home";
      const onCommunity = next === "community";
      const onWorkspace = next === "workspace";

      if (prev === "workspace" && !onWorkspace) {
        preview.suspendForBackgroundSurface();
        assets.setTabActive(false);
      }

      dom.welcomeOverlay.hidden = !onHome;
      dom.welcomeOverlay.inert = !onHome;
      dom.welcomeOverlay.classList.toggle("hidden", !onHome);

      dom.creatorWorkspace.hidden = !onWorkspace;
      dom.creatorWorkspace.inert = !onWorkspace;

      dom.cloudCommunityOverlay.hidden = !onCommunity;
      dom.cloudCommunityOverlay.inert = !onCommunity;

      // Single-row titlebar semantic groups
      dom.tbBrandGroup.hidden = onWorkspace;
      dom.tbWsLeft.hidden = !onWorkspace;
      dom.workspaceModeSeg.hidden = onWorkspace;
      dom.stageTabs.hidden = !onWorkspace;
      dom.tbHomeRight.hidden = !onHome;
      dom.tbCommunityAccountSlot.hidden = !onCommunity;
      dom.tbSettingsSlot.hidden = onWorkspace;
      dom.tbWsRight.hidden = !onWorkspace;

      // Segmented control ARIA state
      dom.navModeCreate.tabIndex = onHome ? 0 : -1;
      dom.navModeCommunity.tabIndex = onCommunity ? 0 : -1;
      dom.navModeCreate.classList.toggle("is-active", onHome);
      dom.navModeCreate.setAttribute("aria-selected", onHome ? "true" : "false");
      dom.navModeCommunity.classList.toggle("is-active", onCommunity);
      dom.navModeCommunity.setAttribute("aria-selected", onCommunity ? "true" : "false");

      // Reparent shared composer tools & settings button before entering target surface
      homeSharedTools.mountForSurface(next);
      const draftOwner = onWorkspace && projectState.snapshot ? projectState.snapshot.projectSessionId : "home";
      studioUx.setActiveDraftOwner(draftOwner, onWorkspace ? "composer" : "welcome");
      turns.setAttachmentOwner(draftOwner);

      if (prev === "community" && !onCommunity && communityGallery.isOpen()) {
        communityGallery.close();
      }
      if (!onCommunity) {
        communityPlayerModal.close();
        dom.workbenchTitlebar.inert = false;
      }

      if (onCommunity) {
        projects.onHomeSurfaceChange("community");
        if (!communityGallery.isOpen()) communityGallery.open();
      } else if (onHome) {
        projects.enterHomeSurface();
        if (opts?.focus) {
          dom.inpWelcomeHeroIdea.focus();
        }
      } else {
        projects.onHomeSurfaceChange("workspace");
        setActiveTab(opts?.tab ?? shellState.activeTab);
        preview.resumeFromBackgroundSurface();
        projects.resumeWorkspaceStage();
        updateStatusChrome();
      }
      syncDocumentTitle();
      projects.syncTitlebarRenameUi?.();
    } finally {
      syncingSurface = false;
    }
  }

  function syncDocumentTitle(): void {
    if (typeof document === "undefined") return;
    const snap = projectState.snapshot;
    document.title =
      shellState.surface === "workspace" && snap ? `${snap.project.name} — Press Make` : "Press Make";
  }

  function openCommunityGallery(): void {
    transitionSurface("community");
  }

  function closeCommunityGallery(): void {
    transitionSurface("home");
  }

  let communityPrefetchDelayTimer: ReturnType<typeof setTimeout> | null = null;
  let communityPrefetchIdleId: number | null = null;

  function cancelScheduledCommunityPrefetch(): void {
    if (communityPrefetchDelayTimer !== null) {
      clearTimeout(communityPrefetchDelayTimer);
      communityPrefetchDelayTimer = null;
    }
    if (
      communityPrefetchIdleId !== null &&
      typeof window !== "undefined" &&
      typeof window.cancelIdleCallback === "function"
    ) {
      window.cancelIdleCallback(communityPrefetchIdleId);
      communityPrefetchIdleId = null;
    }
  }

  function scheduleCommunityIdlePrefetch(): void {
    cancelScheduledCommunityPrefetch();
    communityPrefetchDelayTimer = setTimeout(() => {
      communityPrefetchDelayTimer = null;
      const runPrefetch = () => {
        communityPrefetchIdleId = null;
        if (projectState.projectSwitching || turnState.isBootstrapping) return;
        communityGallery.prefetch();
      };
      if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
        communityPrefetchIdleId = window.requestIdleCallback(runPrefetch, { timeout: 2500 });
      } else {
        runPrefetch();
      }
    }, 1500);
  }

  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let redoRevisionStack: number[] = [];
  let trackedRedoSessionId: string | null = null;
  let trackedMaxRevision = 0;
  let shortcutRollbackInFlight = false;

  function showToast(message: string, durationMs = 2800): void {
    dom.toast.textContent = message;
    dom.toast.classList.add("visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => dom.toast.classList.remove("visible"), durationMs);
  }

  function getShortcutsHelpModal(): HTMLElement | null {
    return document.getElementById("shortcuts-help-modal");
  }

  function openShortcutsHelpModal(): void {
    const modal = getShortcutsHelpModal();
    if (!modal) return;
    versionHistory.closePopover();
    dismissModelSwitcherPopover();
    skills.closeSkillMentionPopover();
    dom.bridgePopover.classList.remove("open");
    dom.exportPopover.classList.remove("open");
    preview.setStageMoreOpen(false);
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    document.getElementById("btn-close-shortcuts-help")?.focus();
  }

  function closeShortcutsHelpModal(): void {
    const modal = getShortcutsHelpModal();
    if (!modal) return;
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
  }

  function toggleShortcutsHelpModal(): void {
    const modal = getShortcutsHelpModal();
    if (!modal) return;
    if (modal.classList.contains("open")) closeShortcutsHelpModal();
    else openShortcutsHelpModal();
  }

  function hasOpenModal(opts?: { ignoreShortcutsHelp?: boolean }): boolean {
    const modals: Array<HTMLElement | null> = [
      dom.cloudCommunityPlayerModal,
      dom.cloudPublishModal,
      dom.exportFactoryModal,
      dom.clipStudioModal,
      dom.skillsStudioModal,
      dom.lanPreviewModal,
      dom.newProjectModal,
      dom.projectsHubModal,
      dom.assetLightboxModal,
      dom.aiSettingsModal,
      opts?.ignoreShortcutsHelp ? null : getShortcutsHelpModal(),
    ];
    return modals.some((node) => Boolean(node?.classList.contains("open")));
  }

  function syncRedoStackWithSnapshot(): void {
    const snap = projectState.snapshot;
    const sessionId = snap?.projectSessionId ?? null;
    const maxRev = snap ? Math.max(0, ...snap.revisions.map((r) => r.revision)) : 0;
    if (sessionId !== trackedRedoSessionId) {
      redoRevisionStack = [];
      trackedRedoSessionId = sessionId;
      trackedMaxRevision = maxRev;
      return;
    }
    if (maxRev > trackedMaxRevision) {
      redoRevisionStack = [];
      trackedMaxRevision = maxRev;
      return;
    }
    trackedMaxRevision = maxRev;
    if (snap && redoRevisionStack.length > 0) {
      const validRevs = new Set(snap.revisions.map((r) => r.revision));
      redoRevisionStack = redoRevisionStack.filter((rev) => validRevs.has(rev));
    }
  }

  async function handleShortcutUndoRevision(): Promise<void> {
    syncRedoStackWithSnapshot();
    const snap = projectState.snapshot;
    if (
      !snap ||
      shortcutRollbackInFlight ||
      isAnyWriteRunning() ||
      projectState.projectSwitching ||
      isSyncPendingSnapshot(snap) ||
      stage.getAbState()?.active
    ) {
      return;
    }
    const prevRev = snap.pointers.previewRev;
    if (prevRev === null) return;
    const curRev = snap.revisions.find((r) => r.revision === prevRev);
    const parentRev = curRev?.parentRevision;
    if (!parentRev) return;

    shortcutRollbackInFlight = true;
    const origSessionId = snap.projectSessionId;
    try {
      await tuning.handleRollback(parentRev);
      const after = projectState.snapshot;
      if (
        after &&
        after.projectSessionId === origSessionId &&
        after.pointers.previewRev === parentRev &&
        !isSyncPendingSnapshot(after)
      ) {
        redoRevisionStack.push(prevRev);
        showToast(
          settings.t("shortcut.undoToast", { parent: parentRev, prev: prevRev }),
          3600,
        );
      }
    } finally {
      shortcutRollbackInFlight = false;
    }
  }

  async function handleShortcutRedoRevision(): Promise<void> {
    syncRedoStackWithSnapshot();
    const snap = projectState.snapshot;
    if (
      !snap ||
      shortcutRollbackInFlight ||
      isAnyWriteRunning() ||
      projectState.projectSwitching ||
      isSyncPendingSnapshot(snap) ||
      stage.getAbState()?.active
    ) {
      return;
    }
    const curRev = snap.pointers.previewRev;
    let redoRev: number | undefined;
    while (redoRevisionStack.length > 0) {
      const candidate = redoRevisionStack.pop()!;
      if (candidate !== curRev && snap.revisions.some((r) => r.revision === candidate)) {
        redoRev = candidate;
        break;
      }
    }
    if (redoRev === undefined) return;

    shortcutRollbackInFlight = true;
    const origSessionId = snap.projectSessionId;
    try {
      await tuning.handleRollback(redoRev);
      const after = projectState.snapshot;
      if (
        after &&
        after.projectSessionId === origSessionId &&
        after.pointers.previewRev === redoRev &&
        !isSyncPendingSnapshot(after)
      ) {
        showToast(settings.t("shortcut.redoToast", { version: redoRev }), 2800);
      } else if (
        after &&
        after.projectSessionId === origSessionId &&
        after.pointers.previewRev === curRev
      ) {
        redoRevisionStack.push(redoRev);
      }
    } finally {
      shortcutRollbackInFlight = false;
    }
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
    const toLight = res.theme === "dark";
    const isEn = controllersReady && settings.getLocale() === "en-US";
    const themeLabel = toLight
      ? (isEn ? "Switch to Warm Light" : "切换暖白主题")
      : (isEn ? "Switch to Dark" : "切换暗色主题");
    dom.btnThemeToggle.innerHTML = `${toLight ? THEME_SUN_ICON_SVG : THEME_MOON_ICON_SVG}<span>${themeLabel}</span>`;
    dom.btnThemeToggle.title = themeLabel;
    dom.btnThemeToggle.setAttribute("aria-label", themeLabel);
    revisions.setEditorTheme(res.theme);
    try {
      window.localStorage.setItem("pressmake.theme", res.theme);
    } catch {
      // ignore
    }
    return res;
  }

  function setActiveTab(tab: WorkbenchTab, refreshCode = true): void {
    const prevTab = shellState.activeTab;
    shellState.activeTab = tab;
    dom.stagePane.dataset.activeTab = tab;
    syncTopbarTabChrome();
    const isWorkspaceForeground = shellState.surface === "workspace";
    if (controllersReady) {
      assets.setTabActive(isWorkspaceForeground && tab === "assets");
      if (tab === "assets") {
        preview.setPickMode(false);
      }
      tuning.syncFloatingTuningLayout();
      if (isWorkspaceForeground && prevTab === "tuning" && tab === "game" && tuningState.dirtyKeys.size > 0 && !stage.getAbState()?.active) {
        showToast("手感草稿仍在生效中，可随时点「调手感」还原或保存", 3200);
      }
    }
    const isFloatingTuning =
      tab === "tuning" &&
      !stage.getAbState()?.active &&
      (dom.stagePane.classList.contains("is-tuning-floating") ||
        el("view-tuning").classList.contains("tuning-floating-drawer"));
    if (tab !== "game") {
      projects.suspendWorkspaceStageMount();
      preview.setStageMoreOpen(false);
      preview.cancelStageRecording();
      if (!isFloatingTuning) {
        preview.pauseWave3ForInactiveTab();
        preview.deferMountForInactiveTab();
      }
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
      el(id).classList.toggle("active", k === tab || (isFloatingTuning && k === "game"));
    }
    preview.syncSceneInspectorVisibility();
    if (!isWorkspaceForeground) return;
    if (tab === "game" || isFloatingTuning) preview.resumeDeferredMount();
    if (tab === "game") projects.resumeWorkspaceStage();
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
    if (controllersReady && projectState.projectSwitching && vfxWorkshop.isOpen()) vfxWorkshop.handleProjectReset();
    if (controllersReady) studioUx.syncEditAvailability();
    syncRedoStackWithSnapshot();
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
    const isPilot = projects.isLocalPlayablePilot(snap);
    const ab = stage.getAbState();
    const inAb = Boolean(ab?.active);
    const bridgeMode = stage.getBridgeMode();
    const isLegacy = bridgeMode === "legacy";
    const syncPending = isSyncPendingSnapshot(snap);

    // Strictly reflect the ACTUAL mounted revision on stage (never lie "v1" while running draft rev=null!)
    const mountedRev = currentPreview ? currentPreview.revision : (snap?.pointers.previewRev ?? null);
    const hasEntityOverlay = creatorSession.hasEntityOverlayChanges();
    const hasDirty = !inAb && (tuningState.dirtyKeys.size > 0 || hasEntityOverlay);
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

    dom.stagePane.dataset.hasProject = String(hasProject);
    dom.quickTuneStrip.classList.toggle("hidden", !hasProject);
    dom.topProjectName.textContent = snap ? snap.project.name : "Press Make";
    dom.btnOpenProjectTop.setAttribute("aria-label", snap ? `${snap.project.name} · 管理与切换项目` : "管理与切换全部项目");
    syncDocumentTitle();
    if (controllersReady) projects.syncTitlebarRenameUi?.();
    dom.topProjectEngine.textContent = snap ? engineDisplayName(snap.project.engineId) : "多引擎";
    const showGodotStageControls = snap?.project.engineId === "godot-4" && settings.isGodotSurfaceVisible();
    dom.btnOpenInGodot.classList.toggle("hidden", !showGodotStageControls);
    dom.btnGodotSetup.classList.toggle("hidden", !showGodotStageControls);
    syncExportTopButtonLabel();

    const isBlankPreV1 = isBlankUninitializedProject(snap);
    const chatOpsDisabled = !hasProject || isAnyWriteRunning() || projectState.projectSwitching;
    dom.btnChatCompact.disabled = chatOpsDisabled;
    dom.btnChatNew.disabled = chatOpsDisabled;
    versionHistory.syncPill();
    const quickDisabled = projectState.projectSwitching || turnState.isBootstrapping;
    for (const card of dom.welcomeQuickTemplates.querySelectorAll<HTMLButtonElement>("[data-quick-skeleton], [data-remix-action]")) {
      card.disabled = quickDisabled;
    }
    dom.btnWelcomeHeroCreate.disabled = quickDisabled;
    dom.btnStageTitle.disabled = !currentPreview;
    dom.btnStageRestart.disabled = !currentPreview;
    dom.btnStageFullscreen.disabled = !currentPreview;
    dom.btnStageFullscreen.classList.toggle("active", stageState.stageFullscreen);
    dom.btnLanPreview.classList.toggle("is-live", Boolean(stageState.lanPreview?.active));
    dom.btnLanPreview.disabled =
      !hasProject ||
      projectState.projectSwitching ||
      (!currentPreview && snap?.pointers.previewRev === null && !syncPending && !snap?.needsRepair);
    preview.syncLanPreviewModalWithWorkspace();
    dom.btnLanPreview.title = stageState.lanPreview?.active
      ? "手机扫码试玩运行中（点击查看二维码或停止）"
      : hasDirty
        ? "当前有未保存修改，点击保存并生成手机扫码二维码"
        : "生成同 Wi-Fi 二维码，手机扫码直接试玩";
    dom.btnCaptureCover.disabled = !currentPreview || stageState.coverCaptureBusy || projectState.projectSwitching;
    preview.renderRecordingControl(currentPreview);
    preview.renderWave3StageChrome(currentPreview);
    dom.btnPickMode.disabled = shellState.activeTab === "assets" || !currentPreview || bridgeMode !== "connected";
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
    } else if (isPilot && (!currentPreview || bridgeMode !== "connected")) {
      dom.stageStateDot.classList.add("amber");
      dom.stageStateText.textContent = snap.pointers.previewRev === null
        ? "待构建与验收 v1"
        : `v${snap.pointers.previewRev} 已封存 · 舞台待加载`;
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

    const tuningTabBtn = dom.stageTabs.querySelector<HTMLButtonElement>('[data-tab="tuning"]');
    tuningTabBtn?.classList.toggle("has-draft", hasDirty);

    const showProgress = isAnyWriteRunning();
    dom.turnProgressBanner.classList.toggle("open", showProgress);
    if (showProgress) {
      if (!currentPreview) {
        dom.turnProgressLabel.textContent = turnState.activeTurnPhase
          ? `${turnState.activeTurnPhase}…`
          : isPilot
            ? "正在构建与验收首版 v1…"
            : settings.t("stream.turnRunningBlank");
      } else {
        dom.turnProgressLabel.textContent = turnState.activeTurnPhase
          ? `${turnState.activeTurnPhase}（当前游戏仍可继续试玩）`
          : "正在后台生成与检查，当前游戏仍可继续试玩…";
      }
    }

    // Live tuning sliders stay ENABLED during background v1 bootstrap (`isBootstrapping`)!
    // Locked during read-only A/B compare, explicit mutation turn, or sync recovery!
    const canEditValues = Boolean(
      currentPreview && snap && !turnState.isMutatingTurn && !stageState.aiPreviewPending && !inAb && !syncPending && !snap.needsRepair,
    );
    tuning.renderQuickSliders(!canEditValues || isLegacy);

    const tuningSubEl = document.querySelector<HTMLElement>("#view-tuning .tuning-full-only-sub");
    if (inAb) {
      dom.tuningFootHint.textContent = "版本对比中：已锁定参数与视口，退出对比后恢复编辑";
      if (tuningSubEl) tuningSubEl.textContent = "版本对比中：已锁定参数，退出对比后恢复编辑";
    } else if (stageState.aiPreviewPending) {
      dom.tuningFootHint.textContent = `试玩 v${snap?.pointers.previewRev} 后可继续调参`;
      if (tuningSubEl) tuningSubEl.textContent = `试玩 v${snap?.pointers.previewRev} 后可继续调参`;
    } else if (syncPending) {
      dom.tuningFootHint.textContent = "工作区同步尚未完成，重新打开项目即可自动恢复";
      if (tuningSubEl) tuningSubEl.textContent = "工作区同步尚未完成，重新打开项目即可自动恢复";
    } else if (bridgeMode === "connected") {
      const liveHint = "拖动即时热调，满意后保存为新版本";
      dom.tuningFootHint.textContent = liveHint;
      if (tuningSubEl) tuningSubEl.textContent = liveHint;
    } else {
      const offlineHint = "当前版本暂不支持热调，修改后点保存生成新版本";
      dom.tuningFootHint.textContent = offlineHint;
      if (tuningSubEl) tuningSubEl.textContent = offlineHint;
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
    dom.btnFullReset.textContent = "还原";
    dom.btnFullSave.disabled = dom.btnQuickSave.disabled;
    dom.btnFullSave.textContent = syncPending
      ? "待恢复"
      : inAb
        ? "对比中"
        : canCommit
          ? (hasDirty ? `保存为 v${nextRevNum}` : "保存参数")
          : turnState.isBootstrapping
            ? "初始化中…"
            : "等待就绪";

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
    if (controllersReady) liveGrowth.syncProjectSnapshot(snap, currentPreview);
    studioUx.syncProjectState(snap);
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
    const syncFromHost = async (opts?: { workspaceTab?: WorkbenchTab }): Promise<StudioProjectSnapshot | null> => {
      const hadProject = Boolean(projectState.snapshot);
      const snap = await projects.refreshSnapshot();
      if (snap) {
        if (!hadProject && shellState.surface === "home") {
          transitionSurface("workspace", opts?.workspaceTab ? { tab: opts.workspaceTab } : undefined);
        }
        tuning.syncDraftFromSnapshot();
        projects.renderRail();
        tuning.renderTuningPanel();
        assets.renderAssetsPanel();
        revisions.renderVersionPopover();
        stream.renderStream();
        updateStatusChrome();
      }
      return snap;
    };

    const ensureWorkspaceStageForTestMount = async (): Promise<void> => {
      if (!projectState.snapshot) {
        await syncFromHost({ workspaceTab: "game" });
      }
      if (projectState.snapshot) {
        if (shellState.surface !== "workspace" || shellState.activeTab !== "game") {
          transitionSurface("workspace", { tab: "game" });
        }
        // Flush CSS grid layout so #stage-frame has non-zero dimensions before iframe navigation.
        dom.stageFrameBox.getBoundingClientRect();
      }
    };

    window.__PM_WORKBENCH_TEST__ = {
      getState: () => {
        const firstSlider = dom.quickSliders.querySelector<HTMLInputElement>("input[type='range']");
        return {
          theme: shellState.theme,
          surface: shellState.surface,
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
          communityOpen: communityGallery.isOpen(),
          projectIdentity: projectState.snapshot && {
            id: projectState.snapshot.project.projectId,
            name: projectState.snapshot.project.name,
            sessionId: projectState.snapshot.projectSessionId,
            previewRev: projectState.snapshot.pointers.previewRev,
          },
          instantCreateTimings: projects.getInstantCreateTimings(),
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
      setLocale: (locale: "zh-CN" | "en-US") => {
        const applied = settings.setLocale(locale);
        versionHistory.syncPill();
        return applied;
      },
      openExportFactory: () => exporter.openExportFactoryModal(),
      closeExportFactory: () => exporter.closeExportFactoryModal(),
      openCloudPublish: () => exporter.openCloudPublishModal(),
      closeCloudPublish: () => exporter.closeCloudPublishModal(),
      openCommunity: () => openCommunityGallery(),
      closeCommunity: () => closeCommunityGallery(),
      isCommunityOpen: () => shellState.surface === "community" && communityGallery.isOpen(),
      showHome: () => transitionSurface("home"),
      enterWorkspace: (tab?: WorkbenchTab) => transitionSurface("workspace", tab ? { tab } : undefined),
      openNewProjectModal: (
        engine?: "phaser-2d" | "three-3d" | "godot-4",
        mode?: "blank" | "template",
      ) => projects.openNewProjectModal(engine, mode),
      closeNewProjectModal: () => projects.closeNewProjectModal(),
      openShortcutsHelp: () => openShortcutsHelpModal(),
      closeShortcutsHelp: () => closeShortcutsHelpModal(),
      getRedoRevisionStack: () => [...redoRevisionStack],
      refreshManagedProjects: () => projects.refreshManagedProjects(),
      getManagedProjects: () => projectState.managedProjects,
      setMobileAspect: (enabled: boolean) =>
        preview.applyStageViewportPreset(enabled ? "mobile-9x16" : "desktop-16x9"),
      setPickMode: (active: boolean) => preview.setPickMode(active),
      clearSelection: () => preview.clearSelectionUi(),
      mountPreview: async (previewInfo: PreviewSessionInfo, enableBridge = true) => {
        await ensureWorkspaceStageForTestMount();
        return stage.mount(dom.stageFrame, {
          preview: previewInfo,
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
        await ensureWorkspaceStageForTestMount();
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
      syncFromHost: () => syncFromHost(),
      waitForInit: () => initReadyPromise,
    };
  }

  let resolveInitReady!: () => void;

  const initReadyPromise = new Promise<void>((resolve) => {
    resolveInitReady = resolve;
  });

  async function init(): Promise<void> {
    let initFailed = false;
    try {
    revisions.initializeEditor();
    assets.initializeViewers();
      wireEvents();
      homeSharedTools.mountForSurface("home");
      studioUx.setActiveDraftOwner("home", "welcome");
      turns.setAttachmentOwner("home");
      settings.applySavedLocale();
      studioUx.refreshLocale();
      uiMode.refreshLabels();
      if (uiMode.isCreatorMode()) {
        turns.setComposerMode("execute");
      }
      syncTopbarTabChrome();
      syncExportTopButtonLabel();
      settings.syncGodotPluginVisibility();
      projects.updateWelcomeTemplateCount();
      projects.renderWelcomeRemixGallery();
      exposeTestHook();

      const startupNavGen = shellState.surfaceNavGen;

      const savedTheme: WorkbenchTheme = (() => {
        try {
          return window.localStorage.getItem("pressmake.theme") === "light" ? "light" : "dark";
        } catch {
          return "dark";
        }
      })();

      const { desktopInfo: info, engineCatalog } = await runWorkbenchStartupHydration({
        hydrateRailFromCache: () => projects.hydrateRailFromCache(),
        applyTheme: () => applyTheme(savedTheme),
        getDesktopInfo: () => desktop.getDesktopInfo(),
        refreshAiConfiguration: () => settings.refreshAiConfiguration(),
        isAiReady: () => settings.isAiReady(),
        refreshOnboardingCapabilities: () => settings.refreshOnboardingCapabilities(),
        refreshEnginePlugins: () => settings.refreshEnginePlugins(),
        listEngineCatalog: () => desktop.listEngineCatalog(),
        refreshManagedProjects: (opts) => projects.refreshManagedProjects(opts),
      });

      // Let the initial metadata-only list paint before asking Desktop for ledger stats.
      requestAnimationFrame(() => requestAnimationFrame(projects.backfillStartupProjectMetadata));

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

      projectState.engineCatalog = engineCatalog;
      const existing = projectState.snapshot
        ? null
        : await projects.refreshSnapshot(undefined, { skipWhileSwitching: true });
      settings.syncGodotPluginVisibility();
      projects.updateWelcomeTemplateCount();
      projects.renderWelcomeRemixGallery();
      const isStartupProjectCurrent = () => Boolean(
        existing &&
        !projectState.projectSwitching &&
        projectState.snapshot?.projectSessionId === existing.projectSessionId,
      );
      const canClaimStartupForeground = () =>
        isStartupProjectCurrent() &&
        shellState.surface === "home" &&
        shellState.surfaceNavGen === startupNavGen;
      if (existing && isStartupProjectCurrent()) {
        const isStartupPilot = projects.isLocalPlayablePilot(existing);
        if (canClaimStartupForeground()) {
          transitionSurface("workspace", { tab: "game", preserveWelcomePrep: true });
        }
        projects.renderRail();
        preview.applyStageAspectForSkeleton(existing.project.skeletonId);
        void stream.refreshChatHistory(existing).catch(() => {});
        tuning.syncDraftFromSnapshot();
        tuning.renderTuningPanel();
        assets.renderAssetsPanel();
        revisions.renderVersionPopover();
        stream.showWorkspaceRecoveryBackup(existing);
        stream.renderStream();
        updateStatusChrome();
        void projects.refreshStorageUsage();
        if (isBlankUninitializedProject(existing)) {
          if (existing.project.engineId === "godot-4") {
            await settings.refreshGodotStatus();
            if (!isStartupProjectCurrent()) return;
          }
          updateStatusChrome();
          settings.renderGodotUi();
        } else if (existing.project.engineId === "godot-4" && existing.pointers.previewRev === null) {
          await settings.refreshGodotStatus();
          if (!isStartupProjectCurrent()) return;
          updateStatusChrome();
          settings.renderGodotUi();
        } else if (isStartupPilot) {
          await projects.ensureLocalPilotReady(existing);
        } else {
          await preview.mountPreviewRevision({ captureFreeze: false });
        }
      } else {
        stream.renderStream();
        updateStatusChrome();
        if (shellState.surface === "home") {
          projects.onHomeSurfaceChange("home");
        }
      }
    } catch (err) {
      initFailed = true;
      throw err;
    } finally {
      resolveInitReady();
      if (!initFailed) {
        scheduleCommunityIdlePrefetch();
      }
    }
  }

  function wireEvents(): void {
    let lastNonModalFocusEl: HTMLElement | null = null;
    document.addEventListener("focusin", (ev) => {
      const target = ev.target;
      if (target instanceof HTMLElement && !target.closest(".modal-backdrop")) {
        lastNonModalFocusEl = target;
      }
    });
    dom.btnThemeToggle.addEventListener("click", () => {
      void applyTheme(shellState.theme === "dark" ? "light" : "dark").catch((err) => {
        showToast(`主题切换失败：${err instanceof Error ? err.message : String(err)}`);
      });
    });
    dom.verBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (shellState.surface !== "workspace") return;
      versionHistory.togglePopover();
    });
    dom.bridgeIcon.addEventListener("click", (e) => {
      e.stopPropagation();
      preview.setStageMoreOpen(false);
      versionHistory.closePopover();
      dom.exportPopover.classList.remove("open");
      dom.bridgePopover.classList.toggle("open");
      if (dom.bridgePopover.classList.contains("open")) {
        const rect = dom.bridgeIcon.getBoundingClientRect();
        if (rect.width > 0 || rect.height > 0) {
          const popWidth = dom.bridgePopover.offsetWidth || 300;
          const left = Math.max(12, Math.min(rect.right - popWidth, window.innerWidth - popWidth - 12));
          const top = Math.min(rect.bottom + 8, window.innerHeight - 160);
          dom.bridgePopover.style.position = "fixed";
          dom.bridgePopover.style.left = `${Math.round(left)}px`;
          dom.bridgePopover.style.top = `${Math.round(top)}px`;
          dom.bridgePopover.style.right = "auto";
          dom.bridgePopover.style.bottom = "auto";
        }
        void projects.refreshStorageUsage();
      }
    });
    document.addEventListener("click", (e) => {
      const target = e.target as Node | null;
      if (target && !dom.bridgePopover.contains(target) && !dom.bridgeIcon.contains(target)) {
        dom.bridgePopover.classList.remove("open");
      }
      if (target && !dom.exportPopover.contains(target) && !dom.btnExportZip.contains(target)) {
        dom.exportPopover.classList.remove("open");
      }
      if (target && !dom.stageMorePopover.contains(target) && !dom.btnStageMore.contains(target)) {
        preview.setStageMoreOpen(false);
      }
    });
    dom.navModeCreate.addEventListener("click", () => {
      if (shellState.surface !== "home") {
        transitionSurface("home");
      }
    });
    dom.navModeCommunity.addEventListener("click", () => {
      if (shellState.surface !== "community") {
        transitionSurface("community");
      }
    });
    dom.workspaceModeSeg.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "ArrowRight") {
        ev.preventDefault();
        if (shellState.surface !== "community") transitionSurface("community");
        dom.navModeCommunity.focus();
      } else if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        if (shellState.surface !== "home") transitionSurface("home");
        dom.navModeCreate.focus();
      }
    });
    dom.selStudioLocale.addEventListener("change", () => {
      versionHistory.syncPill();
      syncExportTopButtonLabel();
      void applyTheme(shellState.theme).catch(() => {});
      if (communityGallery.isOpen()) communityGallery.render();
      if (communityPlayerModal.isOpen()) communityPlayerModal.render();
    });
    dom.btnRailHelp.addEventListener("click", () => {
      if (dom.aiSettingsModal.classList.contains("open")) {
        settings.closeAiSettingsModal();
      }
      openShortcutsHelpModal();
    });
    document.getElementById("btn-close-shortcuts-help")?.addEventListener("click", () => {
      closeShortcutsHelpModal();
    });
    document.getElementById("btn-shortcuts-help-done")?.addEventListener("click", () => {
      closeShortcutsHelpModal();
    });
    const shortcutsHelpModal = getShortcutsHelpModal();
    shortcutsHelpModal?.addEventListener("click", (ev) => {
      if (ev.target === shortcutsHelpModal) {
        closeShortcutsHelpModal();
      }
    });
    // Global Escape modal dismiss, desktop keyboard accelerators & safe undo/redo revision rollback
    window.addEventListener("beforeunload", () => {
      uiMode.dispose();
      turns.disposePromptQueueAndRetry();
      settings.stopGodotInstallPolling();
      preview.cancelStageRecording();
      preview.disposeWave3Tools();
      vfxWorkshop.dispose();
      cancelScheduledCommunityPrefetch();
      communityPlayerModal.dispose();
      communityGallery.dispose();
      versionHistory.dispose();
      liveGrowth.dispose();
      projects.disposeWelcomeOriginal();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.isComposing) return;
      if (ev.key === "Escape") {
        if (ev.defaultPrevented) return;
        if (projects.handleTitlebarRenameEscape?.()) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          return;
        }
        // Priority 1: Topmost open foreground modal -> close and return focus to its trigger
        const isElementFocusableInSurface = (candidate: HTMLElement | null | undefined): candidate is HTMLElement =>
          Boolean(
            candidate &&
            candidate.isConnected &&
            !candidate.closest(".modal-backdrop") &&
            !candidate.closest("[hidden], [inert], .hidden") &&
            candidate.getClientRects().length > 0 &&
            !(candidate as HTMLButtonElement).disabled,
          );
        const modalLayers: ReadonlyArray<readonly [HTMLElement | null, () => void, () => HTMLElement | null]> = [
          [getShortcutsHelpModal(), () => closeShortcutsHelpModal(), () => (shellState.surface === "home" ? dom.inpWelcomeHeroIdea : dom.btnStageMore)],
          [dom.cloudCommunityPlayerModal, () => communityPlayerModal.close(), () => dom.navModeCommunity],
          [dom.cloudPublishModal, () => exporter.closeCloudPublishModal(), () => dom.btnExportZip],
          [dom.exportFactoryModal, () => exporter.closeExportFactoryModal(), () => dom.btnExportZip],
          [dom.clipStudioModal, () => preview.closeClipStudioModal(), () => dom.btnStageMore],
          [dom.skillsStudioModal, () => skills.closeSkillsStudioModal(), () => dom.btnComposerSkills],
          [dom.lanPreviewModal, () => preview.closeLanPreviewModal(), () =>
            (!dom.btnLanPreview.disabled && isElementFocusableInSurface(dom.btnLanPreview)) ? dom.btnLanPreview : dom.btnExportZip],
          [dom.newProjectModal, () => projects.closeNewProjectModal(), () =>
            (shellState.surface === "home" ? dom.btnWelcomeStart : dom.btnOpenProjectTop)],
          [dom.projectsHubModal, () => projects.closeProjectsHub(), () =>
            (shellState.surface === "home" ? dom.btnWelcomeSeeAll : dom.btnOpenProjectTop)],
          [dom.assetLightboxModal, () => assets.closeAssetLightbox(), () => null],
          [dom.aiSettingsModal, () => settings.closeAiSettingsModal(), () =>
            (shellState.surface === "workspace" ? dom.btnStageMore : dom.btnRailAiSettings)],
        ];
        const openModal = modalLayers.find(([element]) => Boolean(element?.classList.contains("open")));
        if (openModal) {
          const [modalEl, closeFn, getFallbackTrigger] = openModal;
          ev.preventDefault();
          ev.stopImmediatePropagation();
          closeFn();
          const activeEl = document.activeElement as HTMLElement | null;
          const needsFocusRestore = !activeEl || activeEl === document.body || Boolean(modalEl?.contains(activeEl));
          if (needsFocusRestore) {
            const preferred = isElementFocusableInSurface(lastNonModalFocusEl)
              ? lastNonModalFocusEl
              : isElementFocusableInSurface(getFallbackTrigger())
                ? getFallbackTrigger()
                : shellState.surface === "home"
                  ? dom.inpWelcomeHeroIdea
                  : shellState.surface === "community"
                    ? dom.navModeCommunity
                    : dom.composerInput;
            preferred?.focus?.();
          }
          return;
        }
        // Priority 2: Open popovers
        if (liveGrowth.closeMilestonePopover()) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          return;
        }
        if (!dom.skillMentionPopover.classList.contains("hidden")) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          skills.closeSkillMentionPopover();
          dom.composerInput.focus();
          return;
        }
        const popoverLayers: ReadonlyArray<readonly [HTMLElement | null, () => void]> = [
          [dom.exportPopover, () => {
            dom.exportPopover.classList.remove("open");
            dom.btnExportZip.focus();
          }],
          [dom.verPopover, () => {
            versionHistory.closePopover({ restoreFocus: true });
          }],
          [dom.bridgePopover, () => {
            dom.bridgePopover.classList.remove("open");
            dom.bridgeIcon.focus();
          }],
          [dom.stageMorePopover, () => {
            preview.setStageMoreOpen(false);
            dom.btnStageMore.focus();
          }],
        ];
        const openPopover = popoverLayers.find(([element]) => Boolean(element?.classList.contains("open")));
        if (openPopover) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          openPopover[1]();
          return;
        }
        // Priority 3: Active community overlay / workspace stage modes
        if (shellState.surface === "community") {
          ev.preventDefault();
          if (communityGallery.closeActivePopovers()) {
            return;
          }
          transitionSurface("home");
          dom.navModeCreate.focus();
          return;
        }
        if (shellState.surface === "workspace") {
          if (preview.isPointEditActive()) {
            ev.preventDefault();
            preview.cancelPointEdit({ restoreFocus: true });
            return;
          }
          if (preview.isAnnotatorOpen()) {
            ev.preventDefault();
            preview.closeStageAnnotator();
            return;
          }
          if (dom.pickOverlay.classList.contains("active") || dom.btnPickMode.classList.contains("active")) {
            ev.preventDefault();
            preview.setPickMode(false);
            dom.btnPickMode.focus();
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
          // Priority 4: ONLY when no modal/popover/overlay is open -> cancel pending auto-retry
          if (turns.cancelVisibleRetry()) {
            ev.preventDefault();
            return;
          }
        }
      }
      const target = ev.target as HTMLElement | null;
      const isEditable = Boolean(
        target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable ||
            Boolean(target.closest(".cm-editor"))),
      );
      const mod = ev.metaKey || ev.ctrlKey;
      const keyLower = ev.key.toLowerCase();
      const isMac =
        dom.appWindow.getAttribute("data-platform") === "darwin" ||
        (typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent));

      // Cmd/Ctrl + K : Focus community spotlight search when browsing community
      if (mod && !ev.altKey && !ev.shiftKey && keyLower === "k") {
        if (shellState.surface === "community" && !hasOpenModal()) {
          ev.preventDefault();
          communityGallery.focusSearch();
          return;
        }
      }

      // Cmd/Ctrl + , : Open Settings
      if (mod && !ev.altKey && !ev.shiftKey && ev.key === ",") {
        ev.preventDefault();
        versionHistory.closePopover();
        dismissModelSwitcherPopover();
        if (!dom.aiSettingsModal.classList.contains("open")) {
          closeShortcutsHelpModal();
          if (!hasOpenModal({ ignoreShortcutsHelp: true })) {
            settings.openAiSettingsModal();
          }
        }
        return;
      }

      // Cmd/Ctrl + / : Toggle Shortcuts Help Modal
      if (mod && !ev.altKey && !ev.shiftKey && (ev.key === "/" || ev.code === "Slash")) {
        ev.preventDefault();
        if (getShortcutsHelpModal()?.classList.contains("open")) {
          closeShortcutsHelpModal();
        } else if (!hasOpenModal({ ignoreShortcutsHelp: true })) {
          openShortcutsHelpModal();
        }
        return;
      }

      // Cmd/Ctrl + N : New Project
      if (mod && !ev.altKey && !ev.shiftKey && keyLower === "n") {
        ev.preventDefault();
        if (
          !hasOpenModal({ ignoreShortcutsHelp: true }) &&
          !projectState.projectSwitching &&
          !turnState.isBootstrapping
        ) {
          closeShortcutsHelpModal();
          projects.openNewProjectModal();
        }
        return;
      }

      // Cmd/Ctrl + 1/2/3 (+ 4/5 in Developer Mode) : Switch Stage Tabs (Workspace foreground only)
      if (
        mod &&
        !ev.altKey &&
        !ev.shiftKey &&
        (ev.key === "1" || ev.key === "2" || ev.key === "3" || ev.key === "4" || ev.key === "5")
      ) {
        if (shellState.surface === "workspace" && !hasOpenModal() && projectState.snapshot) {
          const tabMap: Record<string, WorkbenchTab | null> = {
            "1": "game",
            "2": "tuning",
            "3": "assets",
            "4": uiMode.isDeveloperMode() ? "code" : null,
            "5": uiMode.isDeveloperMode() ? "diff" : null,
          };
          const nextTab = tabMap[ev.key] ?? null;
          if (nextTab) {
            ev.preventDefault();
            setActiveTab(nextTab);
          }
        }
        return;
      }

      // Cmd/Ctrl + R : Restart Current Playtest (Workspace foreground only)
      if (mod && !ev.altKey && !ev.shiftKey && keyLower === "r") {
        if (shellState.surface === "workspace" && !hasOpenModal() && stage.getCurrentPreview() && !dom.btnStageRestart.disabled) {
          ev.preventDefault();
          if (shellState.activeTab !== "game") {
            setActiveTab("game");
          }
          dom.btnStageRestart.click();
          showToast(settings.t("shortcut.restartToast"), 1600);
        }
        return;
      }

      if (isEditable) return;

      // ? : Toggle Shortcuts Help Modal (outside editable inputs)
      if (!mod && !ev.altKey && ev.key === "?") {
        if (getShortcutsHelpModal()?.classList.contains("open")) {
          ev.preventDefault();
          closeShortcutsHelpModal();
        } else if (!hasOpenModal({ ignoreShortcutsHelp: true })) {
          ev.preventDefault();
          openShortcutsHelpModal();
        }
        return;
      }

      // Cmd/Ctrl + Z (Undo) & Cmd/Ctrl + Shift + Z / Ctrl + Y (Redo) (Workspace foreground only)
      const isUndo = mod && !ev.altKey && !ev.shiftKey && keyLower === "z";
      const isRedo =
        (mod && !ev.altKey && ev.shiftKey && keyLower === "z") ||
        (!isMac && ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey && keyLower === "y");
      if (isUndo || isRedo) {
        if (shellState.surface !== "workspace") return;
        if (preview.handleAnnotatorUndo(isRedo)) {
          ev.preventDefault();
          return;
        }
        if (hasOpenModal() || versionHistory.hasActionInFlight()) return;
        if (isUndo) {
          if (
            creatorSession.canUndoDraft() &&
            !isAnyWriteRunning() &&
            !stage.getAbState()?.active &&
            !shortcutRollbackInFlight
          ) {
            ev.preventDefault();
            void creatorSession.undo().then((out) => {
              if (out.ok) {
                showToast(`已撤销实时编辑（r${out.snapshot?.documentRevision ?? 0}）`, 2200);
              }
            });
            return;
          }
          const snap = projectState.snapshot;
          const curRev = snap?.revisions.find((r) => r.revision === snap.pointers.previewRev);
          if (
            curRev?.parentRevision &&
            !isAnyWriteRunning() &&
            !stage.getAbState()?.active &&
            !shortcutRollbackInFlight
          ) {
            ev.preventDefault();
            void handleShortcutUndoRevision();
          }
        } else if (
          creatorSession.canRedoDraft() &&
          !isAnyWriteRunning() &&
          !stage.getAbState()?.active &&
          !shortcutRollbackInFlight
        ) {
          ev.preventDefault();
          void creatorSession.redo().then((out) => {
            if (out.ok) {
              showToast(`已重做实时编辑（r${out.snapshot?.documentRevision ?? 0}）`, 2200);
            }
          });
          return;
        } else if (
          redoRevisionStack.length > 0 &&
          !isAnyWriteRunning() &&
          !stage.getAbState()?.active &&
          !shortcutRollbackInFlight
        ) {
          ev.preventDefault();
          void handleShortcutRedoRevision();
        }
      }
    });
    for (const tabBtn of dom.stageTabs.querySelectorAll<HTMLButtonElement>(".tab")) {
      tabBtn.addEventListener("click", () => {
        const tab = tabBtn.dataset.tab as WorkbenchTab | undefined;
        if (tab) setActiveTab(tab);
      });
    }

    settings.bindSettingsEntryEvents();
    projects.bindEvents();
    settings.bindEvents();
    preview.bindEvents();
    tuning.bindEvents();
    revisions.bindEvents();
    assets.bindEvents();
    vfxWorkshop.bindEvents();
    exporter.bindEvents();
    skills.bindEvents();
    turns.bindEvents();
  }

  void init().catch((error) => { console.error("Workbench initialization failed", error); });
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  startWorkbench();
}
