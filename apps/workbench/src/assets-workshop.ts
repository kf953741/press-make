import type { GeneratedTurnImage } from "@pressmake/protocol";
import {
  CUSTOM_SPEECH_VOICE_SENTINEL,
  decodeMediaModelRef,
  encodeMediaModelRef,
  resolveEffectiveImageModel,
  resolveEffectiveSpeechModel,
} from "./ai-config.js";
import { formatBytes, makeTurnToken } from "./state.js";
import type {
  StudioProjectSnapshot,
  WorkspaceMediaAssetPreview,
} from "./types.js";
import {
  appendPromptToComposerDraft,
  resolveDefaultAssetsCategory,
  type AssetsWorkshopCategory,
} from "./workshop-helpers.js";
import { createAudioWaveformStageController } from "./workshop/audio-waveform-stage.js";
import { createLightboxAndArtBibleController } from "./workshop/lightbox-and-art-bible.js";
import { createMediaTasksAndAiGenController } from "./workshop/media-tasks-and-ai-gen.js";
import { createStudio3dStageController } from "./workshop/studio3d-stage.js";
import { createUiSkinWorkshopController } from "./ui-skin-workshop.js";
import {
  formatPlain3dModelOptionLabels,
  partitionStudio3dFiles,
  pickDefaultStudio3dSelection,
} from "./workshop/studio3d-models.js";
import {
  formatAudioDuration,
  formatSlotImageErrorZh,
  isVisualSlotKind,
  mediaCacheKey,
  normalizeHexInput,
  type AssetsWorkshopContext,
  type AssetsWorkshopLocalState,
  type SlotImageDraft,
} from "./workshop/types.js";

export function createAssetsWorkshop(context: AssetsWorkshopContext) {
  const { dom, desktop, stage, shell, state } = context;

  const {
    shell: shellState,
    project: projectState,
    turn: turnState,
    stage: stageState,
  } = state;

  const localState: AssetsWorkshopLocalState = {
    ttsPreviewCandidateId: null,
    slotImageDrafts: new Map(),
    openAssetGenSlotId: null,
    openWorkshopPath: null,
    sfxRequest: null,
    prop3dRequest: null,
    prop3dLastPreview: null,
    ai3dLastPreview: null,
    assetsCategory: "visual",
    assetsCategoryProjectSessionId: null,
    studio3dMode: "ai",
    audioStudioMode: "sfx",
    workspaceHasGlb: null,
    workspaceGlbFiles: [],
    workspaceRawGlbFiles: [],
    workspaceAudioFiles: [],
    collectedMediaOperations: new Set(),
    studio3dSelectedKey: null,
    studio3dActiveModel: null,
    studio3dRawBackupsExpanded: false,
    studio3dLargeGuardFile: null,
    studio3dLoadSeq: 0,
    audioStageSelectedKey: null,
    audioStageItem: null,
    audioStageLoadSeq: 0,
    sfxLastPreview: null,
    aiAudioLastPreview: null,
    ttsLastPreview: null,
    prop3dPathManuallyEdited: false,
    sfxPathManuallyEdited: false,
    ttsPathManuallyEdited: false,
    libraryLoadedForSessionId: null,
    artBibleDraft: null,
    ttsBusy: false,
    ttsModelOverride: "",
    lastTtsVoiceModelKey: "",
    pixelArtCheckSeq: 0,
    pixelArtCheckingPath: null,
    pixelArtCheckByPath: new Map(),
    lightboxMode: "static",
    sfxPreset: "jump",
    sfxRequestSeq: 0,
    prop3dPreset: "crate",
    prop3dRequestSeq: 0,
    artBiblePresetId: "custom",
    workspaceImages: [],
    mediaPreviewCache: new Map(),
    mediaLoadSeq: 0,
    glbAnimPlaying: true,
    aiAudioBusy: false,
    ai3dBusy: false,
    ai3dModelOverride: "",
    mediaNotices: new Map(),
    requestSeq: {
      audio: 0,
      model3d: 0,
      blender: 0,
      librarySearch: 0,
      libraryUse: 0,
      libraryImport: 0,
    },
  };

  function isDeveloperMode(): boolean {
    return context.uiMode
      ? context.uiMode.isDeveloperMode()
      : document.documentElement.dataset.uiMode === "developer";
  }

  function collectExistingWorkspacePaths(): Set<string> {
    const out = new Set<string>();
    for (const f of localState.workspaceGlbFiles) out.add(f.path.replace(/^\.?\//, ""));
    for (const f of localState.workspaceRawGlbFiles) out.add(f.path.replace(/^\.?\//, ""));
    for (const f of localState.workspaceAudioFiles) out.add(f.path.replace(/^\.?\//, ""));
    for (const f of localState.workspaceImages) out.add(f.path.replace(/^\.?\//, ""));
    for (const slot of projectState.snapshot?.assetsManifest?.slots ?? []) {
      out.add(slot.adoptedPath.replace(/^\.?\//, ""));
    }
    return out;
  }

  function insertInstructionIntoComposer(instruction: string, dedupeToken?: string | null): void {
    dom.composerInput.value = appendPromptToComposerDraft(
      dom.composerInput.value,
      instruction,
      dedupeToken,
    );
    dom.composerInput.dispatchEvent(new Event("input", { bubbles: true }));
    if (shellState.activeTab !== "game") {
      shell.setActiveTab("game");
    }
    dom.composerInput.focus();
    dom.composerInput.setSelectionRange(dom.composerInput.value.length, dom.composerInput.value.length);
    dom.composerInput.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  const studio3dStage = createStudio3dStageController(context, localState, {
    isDeveloperMode,
    collectExistingWorkspacePaths,
    insertInstructionIntoComposer,
    readProjectMediaTasks: (projectId) => mediaTasks.readVisibleProjectMediaTasks(projectId),
    handleAi3d: (resume, taskLabelOverride) => mediaTasks.handleAi3d(resume, taskLabelOverride),
    resetWorkspaceMedia,
    renderAssetsPanel,
    refreshWorkspaceMediaSection,
  });

  const audioStage = createAudioWaveformStageController(context, localState, {
    isDeveloperMode,
    collectExistingWorkspacePaths,
    insertInstructionIntoComposer,
    readProjectMediaTasks: (projectId) => mediaTasks.readVisibleProjectMediaTasks(projectId),
    handleAiAudio: (resume, taskLabelOverride) => mediaTasks.handleAiAudio(resume, taskLabelOverride),
    renderMediaCapabilitiesUi,
    resetWorkspaceMedia,
    renderAssetsPanel,
    refreshWorkspaceMediaSection,
  });

  const mediaTasks = createMediaTasksAndAiGenController(context, localState, {
    loadModelIntoInlineViewport: (model) => studio3dStage.loadModelIntoInlineViewport(model),
    loadAudioIntoWaveformStage: (item, opts) => audioStage.loadAudioIntoWaveformStage(item, opts),
    renderStudio3dShelf: () => studio3dStage.renderStudio3dShelf(),
    renderAudioStudioShelf: () => audioStage.renderAudioStudioShelf(),
    resetWorkspaceMedia,
    renderAssetsPanel,
    refreshWorkspaceMediaSection,
  });

  const lightboxAndArtBible = createLightboxAndArtBibleController(context, localState, {
    resetWorkspaceMedia,
    renderAssetsPanel,
    refreshWorkspaceMediaSection,
  });

  const uiSkinWorkshop = createUiSkinWorkshopController(context, {
    resetWorkspaceMedia,
    renderAssetsPanel,
    refreshWorkspaceMediaSection,
  });

  function initializeViewers(): void {
    lightboxAndArtBible.initLightboxViewers();
    audioStage.initWaveformObservers();
    audioStage.populateTtsModelAndVoiceSelects();
    audioStage.renderProceduralSfxStudio();
    studio3dStage.renderProcedural3DStudio();
    studio3dStage.applyStudio3dDockMode();
    audioStage.applyAudioStudioMode();
    audioStage.syncAudioStageControls();
  }

  function populateImageSwatch(
    swatch: HTMLButtonElement,
    snap: StudioProjectSnapshot,
    relPath: string,
    title: string,
    subEl?: HTMLElement,
    fallbackDimText?: string,
  ): void {
    const renderImg = (preview: WorkspaceMediaAssetPreview) => {
      if (preview.kind !== "image" || !preview.dataUrl) return;
      swatch.replaceChildren();
      const img = document.createElement("img");
      img.src = preview.dataUrl;
      img.alt = title;
      swatch.appendChild(img);
      swatch.title = "点击放大预览原图";
      const dimLabel = preview.width && preview.height ? `${preview.width}×${preview.height}` : fallbackDimText ?? "";
      if (subEl && !fallbackDimText && dimLabel) {
        subEl.textContent = `${dimLabel} · ${relPath}`;
      }
      swatch.onclick = () => {
        lightboxAndArtBible.openAssetLightbox(
          title,
          `${dimLabel ? `${dimLabel} · ` : ""}${formatBytes(preview.bytes)} · ${relPath}`,
          preview.dataUrl!,
        );
      };
    };

    const key = mediaCacheKey(snap, relPath);
    const cached = localState.mediaPreviewCache.get(key);
    if (cached) {
      renderImg(cached);
      return;
    }
    const placeholder = document.createElement("span");
    placeholder.className = "slot-swatch-placeholder";
    placeholder.innerHTML = "<svg width=\"18\" height=\"18\" viewBox=\"0 0 16 16\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.3\" aria-hidden=\"true\"><rect x=\"2\" y=\"3\" width=\"12\" height=\"10\" rx=\"1.6\"/><circle cx=\"5.5\" cy=\"6.5\" r=\"1\"/><path d=\"M2.5 11.2l3.1-3.1 2.2 2.2 2.5-2.7 3.2 3.6\"/></svg>";
    swatch.replaceChildren(placeholder);
    swatch.title = "正在加载缩略图…";

    const ext = relPath.toLowerCase();
    if (!/\.(png|jpg|jpeg|webp)$/.test(ext) || shellState.activeTab !== "assets") {
      swatch.title = relPath;
      return;
    }
    void desktop
      .readWorkspaceMediaAsset({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        relPath,
      })
      .then((payload) => {
        if (!shell.isCurrentWorkspaceRevision(snap) || !swatch.isConnected) return;
        localState.mediaPreviewCache.set(key, payload);
        renderImg(payload);
      })
      .catch(() => {
        if (!swatch.isConnected) return;
        swatch.title = "暂无法预览该图片";
      });
  }

  function renderMediaCapabilitiesUi(): void {
    const caps = context.settings.getEffectiveMediaCapabilities();
    audioStage.populateTtsModelAndVoiceSelects();

    // Image capability header badge & neutral unconfigured banner
    const resolvedImg = caps.resolvedDefaults.image;
    if (caps.imageAvailable && resolvedImg) {
      dom.assetsImgCapBadge.textContent = `默认生图 · ${resolvedImg.providerName} / ${resolvedImg.displayName}`;
      dom.assetsImgCapBadge.classList.add("saved");
      dom.assetsImgCapBadge.classList.remove("warn");
    } else {
      dom.assetsImgCapBadge.textContent = "未连接生图服务商";
      dom.assetsImgCapBadge.classList.remove("saved");
      dom.assetsImgCapBadge.classList.add("warn");
    }
    dom.assetsImgUnconfiguredBanner.classList.toggle("hidden", caps.imageAvailable);

    // Speech capability status & neutral unconfigured banner
    const speechReady = caps.speechAvailable;
    const activeSpeechModel = resolveEffectiveSpeechModel(caps, localState.ttsModelOverride);
    dom.ttsCapBadge.textContent =
      speechReady && activeSpeechModel
        ? `${activeSpeechModel.providerName} · ${activeSpeechModel.displayName}`
        : "未连接配音服务商";
    dom.ttsCapBadge.classList.toggle("saved", speechReady);
    dom.ttsCapBadge.classList.toggle("warn", !speechReady);
    dom.ttsUnconfiguredBanner.classList.toggle("hidden", speechReady);

    const snap = projectState.snapshot;
    const syncPending = shell.isSyncPendingSnapshot(snap);
    const inAb = Boolean(stage.getAbState()?.active);
    const canAdopt = Boolean(
      speechReady &&
        snap &&
        !localState.ttsBusy &&
        !shell.isAnyWriteRunning() &&
        !inAb &&
        !syncPending &&
        !snap.needsRepair &&
        (snap.pointers.previewRev !== null || snap.project.skeletonId === "blank"),
    );
    dom.btnTtsPreview.disabled = !speechReady || !snap || localState.ttsBusy;
    dom.btnTtsAdopt.disabled = !canAdopt;
    dom.ttsStatusHint.textContent = localState.ttsBusy
      ? `正在合成配音${activeSpeechModel ? `（${activeSpeechModel.providerName} · ${activeSpeechModel.displayName}）` : ""}…`
      : speechReady && activeSpeechModel
        ? `当前模型：${activeSpeechModel.providerName} · ${activeSpeechModel.displayName}（支持 WAV / MP3 试听与导入）`
        : "先连接一个支持配音的服务商，即可生成游戏旁白与角色台词";

    // AI 3D capability status & plain-language style selector
    const model3dModels = caps.availableModels.model3d;
    if (localState.ai3dModelOverride) {
      const ref = decodeMediaModelRef(localState.ai3dModelOverride);
      if (!ref || !model3dModels.some((m) => m.providerId === ref.providerId && m.modelId === ref.modelId)) {
        localState.ai3dModelOverride = "";
      }
    }
    const plainLabels = formatPlain3dModelOptionLabels(model3dModels);
    const resolved3d = caps.resolvedDefaults.model3d ?? model3dModels[0] ?? null;
    const default3dOpt = document.createElement("option");
    default3dOpt.value = "";
    const resolvedLabel = resolved3d
      ? plainLabels.get(`${resolved3d.providerId}::${resolved3d.modelId}`) ?? "带贴图（推荐）"
      : "";
    default3dOpt.textContent = resolvedLabel
      ? `默认 · ${resolvedLabel}`
      : "未配置 3D 服务";
    const model3dOpts: HTMLOptionElement[] = [default3dOpt];
    for (const m of model3dModels) {
      const opt = document.createElement("option");
      opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
      opt.dataset.providerId = m.providerId;
      opt.dataset.modelId = m.modelId;
      opt.textContent = plainLabels.get(`${m.providerId}::${m.modelId}`) ?? "带贴图模型";
      model3dOpts.push(opt);
    }
    dom.ai3dModelSelect.replaceChildren(...model3dOpts);
    dom.ai3dModelSelect.value = localState.ai3dModelOverride;
    mediaTasks.syncAi3dPromptLimit();
    dom.ai3dModelSelect.disabled = model3dModels.length === 0 || localState.ai3dBusy;

    if (caps.model3dAvailable && resolved3d) {
      dom.ai3dCapBadge.textContent = "3D 服务已连接";
      dom.ai3dCapBadge.title = `当前在设置中配置的 3D 服务：${resolved3d.providerName} / ${resolved3d.displayName}`;
      dom.ai3dCapBadge.classList.add("saved");
      dom.ai3dCapBadge.classList.remove("warn");
    } else {
      dom.ai3dCapBadge.textContent = "配置 3D 服务";
      dom.ai3dCapBadge.title = "点击前往服务商设置连接 3D 模型生成服务";
      dom.ai3dCapBadge.classList.remove("saved");
      dom.ai3dCapBadge.classList.add("warn");
    }
  }

  function getAssetsCategorySessionKey(): string | null {
    const snap = projectState.snapshot;
    return snap ? `${snap.projectSessionId}:${snap.project.engineId}` : null;
  }

  function applyAssetsCategoryFilter(): void {
    const snap = projectState.snapshot;
    const sessionKey = getAssetsCategorySessionKey();
    if (sessionKey !== localState.assetsCategoryProjectSessionId) {
      localState.assetsCategoryProjectSessionId = sessionKey;
      localState.assetsCategory = resolveDefaultAssetsCategory(snap?.project.engineId);
    }
    const devMode = isDeveloperMode();
    if (!devMode && localState.assetsCategory === "all") {
      localState.assetsCategory = resolveDefaultAssetsCategory(snap?.project.engineId);
    }
    const hasGlb = localState.workspaceHasGlb ?? snap?.assetsManifest?.slots.some((slot) => /\.glb$/i.test(slot.adoptedPath));
    const supportsModels = Boolean(!snap || snap.project.engineId !== "phaser-2d" || hasGlb);
    if (!supportsModels && localState.assetsCategory === "model3d") {
      localState.assetsCategory = "visual";
    }
    const cat = localState.assetsCategory;
    for (const btn of dom.assetsCatPills.querySelectorAll<HTMLButtonElement>("[data-assets-cat]")) {
      const btnCat = btn.dataset.assetsCat;
      btn.classList.toggle("hidden", !supportsModels && btnCat === "model3d");
      const active = btnCat === cat;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    }
    const showVisual = cat === "all" || cat === "visual";
    const showAudio = cat === "all" || cat === "audio";
    const showModel3d = supportsModels && (cat === "all" || cat === "model3d");
    const showLibrary = cat === "all" || cat === "library";

    dom.assetsImgCapBadge.classList.toggle("hidden", !showVisual);
    dom.assetsVisualSection.classList.toggle("hidden", !showVisual);
    dom.assetsArtBibleSection.classList.toggle("hidden", !showVisual);

    const studio3dShell = document.getElementById("studio3d-shell");
    studio3dShell?.classList.toggle("hidden", !showModel3d);
    const shouldRender3d = showModel3d && shellState.activeTab === "assets";
    studio3dStage.setInlineViewerPaused(!shouldRender3d);
    if (showModel3d) {
      studio3dStage.applyStudio3dDockMode();
      const dockOptions = document.getElementById("studio3d-dock-options");
      if (dockOptions instanceof HTMLDetailsElement && cat === "all") {
        dockOptions.open = true;
      }
    } else {
      dom.assets3dSection.classList.add("hidden");
      dom.assetsAi3dSection.classList.add("hidden");
    }

    const audioStudioShell = document.getElementById("assets-audio-studio");
    audioStudioShell?.classList.toggle("hidden", !showAudio);
    const audioSubtabs = document.getElementById("audio-studio-subtabs");
    audioSubtabs?.classList.toggle("hidden", cat !== "audio");
    if (cat === "audio") {
      audioStage.applyAudioStudioMode();
      window.requestAnimationFrame(() => audioStage.drawAudioWaveform());
    } else if (showAudio) {
      dom.assetsSfxSection.classList.remove("hidden");
      dom.assetsAiAudioSection.classList.remove("hidden");
      dom.assetsTtsSection.classList.remove("hidden");
      const aiAudioAdv = document.getElementById("ai-audio-adv-params");
      if (aiAudioAdv instanceof HTMLDetailsElement) aiAudioAdv.open = true;
      window.requestAnimationFrame(() => audioStage.drawAudioWaveform());
    } else {
      audioStage.stopAudioStagePlayback(false);
      dom.assetsSfxSection.classList.add("hidden");
      dom.assetsAiAudioSection.classList.add("hidden");
      dom.assetsTtsSection.classList.add("hidden");
    }

    dom.assetsLibrarySection.classList.toggle("hidden", !showLibrary);
    if (cat === "library" && snap && localState.libraryLoadedForSessionId !== snap.projectSessionId) {
      localState.libraryLoadedForSessionId = snap.projectSessionId;
      void mediaTasks.handleRefreshAssetLibrary();
    }

    const showWorkspaceMedia = cat === "all";
    dom.workspaceMediaSection.classList.toggle("hidden", !showWorkspaceMedia);
    const mediaHeading = document.getElementById("workspace-media-heading");
    if (mediaHeading) {
      mediaHeading.textContent = "项目里的音效、音乐与 3D 模型";
    }
    for (const card of dom.workspaceMediaList.querySelectorAll<HTMLElement>("[data-media-kind]")) {
      card.classList.remove("hidden");
    }
    mediaTasks.renderMediaTaskStrips();
    studio3dStage.renderStudio3dShelf();
    audioStage.renderAudioStudioShelf();
    studio3dStage.syncStudio3dViewportControls();
    audioStage.syncAudioStageControls();
  }

  function renderAssetsPanel(): void {
    applyAssetsCategoryFilter();
    lightboxAndArtBible.renderArtBibleCard();
    renderMediaCapabilitiesUi();
    audioStage.renderProceduralSfxStudio();
    studio3dStage.renderProcedural3DStudio();
    dom.assetSlotGrid.innerHTML = "";
    const snap = projectState.snapshot;
    const allSlots = snap?.assetsManifest?.slots ?? [];
    const visualSlots = allSlots.filter((s) => isVisualSlotKind(s.kind));
    dom.assetSlotGrid.classList.toggle("creator-target-focus", stageState.creatorTarget?.tab === "assets" && stageState.creatorTarget.slotId === null);
    const manifestPaths = new Set(visualSlots.map((s) => s.adoptedPath.replace(/^\.?\//, "")));
    const extraImages = localState.workspaceImages.filter(
      (f) => !manifestPaths.has(f.path.replace(/^\.?\//, "")),
    );

    const syncPending = shell.isSyncPendingSnapshot(snap);
    const inAb = Boolean(stage.getAbState()?.active);
    const actionsDisabled =
      shell.isAnyWriteRunning() ||
      inAb ||
      syncPending ||
      !snap ||
      snap.pointers.previewRev === null;

    if (visualSlots.length === 0 && extraImages.length === 0) {
      const emptyCard = document.createElement("div");
      emptyCard.className = "asset-empty-card";
      const left = document.createElement("div");
      const title = document.createElement("div");
      title.className = "slot-title";
      title.textContent = snap ? "当前项目还没有生成图片素材（如开始界面海报或贴图）" : "打开项目后显示图片与视觉素材";
      const sub = document.createElement("div");
      sub.className = "slot-sub";
      sub.textContent = snap
        ? "点击右侧按钮可让 AI 自动生成标题主视觉海报并接入开始界面。"
        : "支持缩略图直出、点击放大预览、一键 AI 生成或导入本地图片。";
      left.append(title, sub);
      emptyCard.appendChild(left);

      if (snap) {
        const imgReady = context.settings.getEffectiveMediaCapabilities().imageAvailable && context.settings.isAiReady();
        const genBackdropBtn = document.createElement("button");
        genBackdropBtn.type = "button";
        genBackdropBtn.className = imgReady ? "primary-btn" : "outline-btn";
        genBackdropBtn.textContent = "让 AI 生成开始界面海报";
        genBackdropBtn.disabled = shell.isAnyWriteRunning() || inAb || syncPending || snap.needsRepair;
        genBackdropBtn.addEventListener("click", () => {
          const prompt =
            "请调用图像生成工具为当前游戏的开始界面生成一张高辨识度主视觉海报（保存为 assets/title-backdrop.png，画面留出标题和开始按钮安全区，不要在图里直接画文字），将其以 poster 槽位登记到 src/assets.manifest.json（含真实宽高与 sha256），并在游戏开始界面中实际渲染展示，保留现有玩法和试玩检查通过。";
          if (!context.settings.getEffectiveMediaCapabilities().imageAvailable) {
            void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "image" });
            return;
          }
          if (!context.settings.isAiReady()) {
            void context.settings.openAiSettingsModal("agent");
            return;
          }
          context.turns.setComposerMode("execute");
          context.stream.addNote("user", "为开始界面生成主视觉海报并接入标题画面");
          void context.turns.runAiAgentTurn(prompt);
        });
        emptyCard.appendChild(genBackdropBtn);
      }

      dom.assetSlotGrid.appendChild(emptyCard);
      uiSkinWorkshop.renderEmptySkinEntry(emptyCard, dom.assetSlotGrid, snap, actionsDisabled);
      return;
    }

    for (const slot of visualSlots) {
      const wrap = document.createElement("div");
      wrap.className = "slot-row slot-row-wrap";
      wrap.dataset.assetSlotId = slot.slotId;
      wrap.classList.toggle("creator-target-focus", stageState.creatorTarget?.tab === "assets" && stageState.creatorTarget.slotId === slot.slotId);

      const topRow = document.createElement("div");
      topRow.style.display = "flex";
      topRow.style.justifyContent = "space-between";
      topRow.style.alignItems = "center";
      topRow.style.width = "100%";
      topRow.style.gap = "10px";

      const left = document.createElement("div");
      left.className = "slot-left";
      const swatch = document.createElement("button");
      swatch.type = "button";
      swatch.className = "slot-swatch";
      const info = document.createElement("div");
      const title = document.createElement("div");
      title.className = "slot-title";
      title.textContent = slot.label;
      const dimText =
        slot.expectedWidth && slot.expectedHeight ? `${slot.expectedWidth}×${slot.expectedHeight}` : "";
      const sub = document.createElement("div");
      sub.className = "slot-sub";
      sub.textContent = `${dimText ? `${dimText} · ` : ""}${slot.adoptedPath}`;
      info.append(title, sub);
      left.append(swatch, info);
      if (snap) {
        populateImageSwatch(swatch, snap, slot.adoptedPath, slot.label, sub, dimText || undefined);
      }

      const actions = document.createElement("div");
      actions.className = "slot-actions";

      const aiGenBtn = document.createElement("button");
      aiGenBtn.className = "primary-btn";
      aiGenBtn.dataset.genSlotId = slot.slotId;
      aiGenBtn.textContent = "AI 生成贴图";
      aiGenBtn.disabled = actionsDisabled;
      aiGenBtn.addEventListener("click", () => {
        localState.openAssetGenSlotId = localState.openAssetGenSlotId === slot.slotId ? null : slot.slotId;
        renderAssetsPanel();
      });

      const importBtn = document.createElement("button");
      importBtn.className = "outline-btn";
      importBtn.dataset.slotId = slot.slotId;
      importBtn.textContent = "导入本地图片";
      importBtn.disabled = actionsDisabled;
      importBtn.addEventListener("click", () => {
        void handleImportAsset(slot.slotId);
      });

      actions.append(aiGenBtn, importBtn);
      if (/\.(?:png|jpe?g|webp)$/i.test(slot.adoptedPath)) {
        const workshopBtn = document.createElement("button");
        workshopBtn.type = "button";
        workshopBtn.className = "outline-btn";
        workshopBtn.textContent = localState.openWorkshopPath === slot.adoptedPath ? "收起工坊" : "工坊处理";
        workshopBtn.disabled = !snap;
        workshopBtn.addEventListener("click", () => {
          localState.openWorkshopPath = localState.openWorkshopPath === slot.adoptedPath ? null : slot.adoptedPath;
          if (localState.openWorkshopPath) localState.openAssetGenSlotId = null;
          renderAssetsPanel();
        });
        actions.appendChild(workshopBtn);
      }
      topRow.append(left, actions);
      wrap.appendChild(topRow);

      if (localState.openWorkshopPath === slot.adoptedPath) {
        wrap.appendChild(
          lightboxAndArtBible.buildSpriteWorkshopDrawer(slot.adoptedPath, actionsDisabled, slot.expectedWidth, slot.expectedHeight),
        );
      }

      if (localState.openAssetGenSlotId === slot.slotId) {
        const caps = context.settings.getEffectiveMediaCapabilities();
        const imageModels = caps.availableModels.image;
        const draft: SlotImageDraft = localState.slotImageDrafts.get(slot.slotId) ?? { prompt: "", useReference: true, model: "" };
        localState.slotImageDrafts.set(slot.slotId, draft);
        const candidate = draft.candidate?.casVersion === snap?.pointers.casVersion ? draft.candidate : undefined;

        const genBox = document.createElement("div");
        genBox.className = "slot-gen-box";
        const promptInput = document.createElement("input");
        promptInput.className = "text-field";
        promptInput.type = "text";
        promptInput.value = draft.prompt;
        promptInput.disabled = actionsDisabled;
        promptInput.setAttribute("aria-label", "描述候选贴图");
        promptInput.placeholder = slot.kind === "poster"
          ? `描述想要的「${slot.label}」（已自动带上游戏主题与配色，无需手写标题文字）…`
          : slot.kind === "background" ? "描述玩家视角中的环境、光线和交互区域…"
          : `描述想要的新「${slot.label}」（如：发光的蒸汽朋克飞艇，俯视角透明底）…`;
        promptInput.addEventListener("input", () => {
          draft.prompt = promptInput.value;
          if (draft.error) delete draft.error;
        });

        const contextHint = document.createElement("div");
        contextHint.className = "slot-gen-context-hint";
        const gameTitle = snap?.constraints?.gameTitle?.trim() || snap?.project.name || "";
        contextHint.textContent = gameTitle
          ? `将自动附带当前游戏「${gameTitle}」的主题玩法与配色设定${snap?.constraints?.artDirection ? "及统一画风" : ""}`
          : "将自动附带当前项目主题与画风设定";

        const modelRow = document.createElement("div");
        modelRow.className = "slot-gen-model-row";
        const modelLabel = document.createElement("span");
        modelLabel.className = "slot-gen-model-label";
        modelLabel.textContent = "生图模型";
        const modelSelect = document.createElement("select");
        modelSelect.className = "text-field slot-gen-model-select";
        const defaultOpt = document.createElement("option");
        defaultOpt.value = "";
        defaultOpt.textContent = caps.resolvedDefaults.image
          ? `默认（${caps.resolvedDefaults.image.providerName} · ${caps.resolvedDefaults.image.displayName}）`
          : "默认（先连接支持生图的服务商）";
        modelSelect.appendChild(defaultOpt);
        for (const m of imageModels) {
          const opt = document.createElement("option");
          opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
          opt.textContent = `${m.providerName} · ${m.displayName}`;
          modelSelect.appendChild(opt);
        }
        modelSelect.value = [...modelSelect.options].some((opt) => opt.value === draft.model) ? draft.model : "";
        modelSelect.disabled = actionsDisabled || imageModels.length === 0;
        modelSelect.addEventListener("change", () => {
          draft.model = modelSelect.value;
        });
        modelRow.append(modelLabel, modelSelect);

        if (!caps.imageAvailable) {
          const setupBtn = document.createElement("button");
          setupBtn.type = "button";
          setupBtn.className = "outline-btn";
          setupBtn.textContent = "连接生图服务商";
          setupBtn.addEventListener("click", () => {
            void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "image" });
          });
          modelRow.appendChild(setupBtn);
        }

        const row2 = document.createElement("div");
        row2.className = "slot-gen-row";
        const refLabel = document.createElement("label");
        refLabel.className = "toggle-row";
        refLabel.style.flex = "1";
        const refCheck = document.createElement("input");
        refCheck.type = "checkbox";
        refCheck.checked = draft.useReference;
        refCheck.disabled = actionsDisabled;
        refCheck.addEventListener("change", () => { draft.useReference = refCheck.checked; });
        const refSpan = document.createElement("span");
        refSpan.textContent = "参考当前贴图构图";
        refLabel.append(refCheck, refSpan);

        const submitBtn = document.createElement("button");
        submitBtn.type = "button";
        submitBtn.className = candidate ? "outline-btn" : "primary-btn";
        submitBtn.textContent = draft.busyAction === "preview"
          ? "正在生成…"
          : candidate ? "重新生成" : "生成候选贴图";
        submitBtn.disabled = actionsDisabled;
        submitBtn.addEventListener("click", () => {
          draft.model = modelSelect.value;
          void handleGenerateAssetForSlot(slot.slotId, draft, "preview");
        });

        row2.append(refLabel);
        if (!candidate) row2.appendChild(submitBtn);
        genBox.append(promptInput, contextHint, modelRow, row2);
        if (candidate) {
          const candidateBox = document.createElement("div");
          candidateBox.className = "slot-candidate";
          const thumb = document.createElement("button");
          thumb.type = "button";
          thumb.className = "slot-swatch";
          thumb.title = "放大候选贴图";
          const img = document.createElement("img");
          img.src = candidate.dataUrl;
          img.alt = `${slot.label}的候选贴图`;
          thumb.appendChild(img);
          thumb.addEventListener("click", () => lightboxAndArtBible.openAssetLightbox("候选贴图", slot.label, candidate.dataUrl));
          const caption = document.createElement("div");
          caption.className = "agent-muted";
          caption.textContent = draft.busyAction === "adopt"
            ? "正在验证并保存为新版本…"
            : "待采用 · 采用后保存为新版本";
          const adopt = document.createElement("button");
          adopt.type = "button";
          adopt.className = "primary-btn";
          adopt.textContent = draft.busyAction === "adopt" ? "采用中…" : "采用此图";
          adopt.disabled = actionsDisabled;
          adopt.addEventListener("click", () => void handleGenerateAssetForSlot(slot.slotId, draft, "adopt"));
          const candidateActions = document.createElement("div");
          candidateActions.className = "slot-actions";
          candidateActions.append(adopt, submitBtn);
          candidateBox.append(thumb, caption, candidateActions);
          if (draft.error) {
            const errBox = document.createElement("div");
            errBox.className = "slot-candidate-error";
            errBox.setAttribute("role", "alert");
            errBox.textContent = draft.error;
            candidateBox.appendChild(errBox);
          }
          genBox.appendChild(candidateBox);
        } else if (draft.error) {
          const errBox = document.createElement("div");
          errBox.className = "slot-candidate-error";
          errBox.setAttribute("role", "alert");
          errBox.textContent = draft.error;
          genBox.appendChild(errBox);
        }
        wrap.appendChild(genBox);
      }

      dom.assetSlotGrid.appendChild(wrap);
    }

    for (const imgFile of extraImages) {
      const wrap = document.createElement("div");
      wrap.className = "slot-row slot-row-wrap";
      const topRow = document.createElement("div");
      topRow.style.display = "flex";
      topRow.style.justifyContent = "space-between";
      topRow.style.alignItems = "center";
      topRow.style.width = "100%";
      topRow.style.gap = "10px";

      const left = document.createElement("div");
      left.className = "slot-left";
      const swatch = document.createElement("button");
      swatch.type = "button";
      swatch.className = "slot-swatch";
      const info = document.createElement("div");
      const title = document.createElement("div");
      title.className = "slot-title";
      title.textContent = imgFile.path.split("/").pop() ?? imgFile.path;
      const sub = document.createElement("div");
      sub.className = "slot-sub";
      sub.textContent = `${formatBytes(imgFile.bytes)} · ${imgFile.path}`;
      info.append(title, sub);
      left.append(swatch, info);
      if (snap) {
        populateImageSwatch(swatch, snap, imgFile.path, title.textContent, sub);
      }
      const right = document.createElement("div");
      right.className = "slot-actions";
      const badge = document.createElement("span");
      badge.className = "secret-badge";
      badge.textContent = "项目图片";
      right.appendChild(badge);
      if (/\.(?:png|jpe?g|webp)$/i.test(imgFile.path)) {
        const workshopBtn = document.createElement("button");
        workshopBtn.type = "button";
        workshopBtn.className = "outline-btn";
        workshopBtn.textContent = localState.openWorkshopPath === imgFile.path ? "收起工坊" : "工坊处理";
        workshopBtn.disabled = !snap;
        workshopBtn.addEventListener("click", () => {
          localState.openWorkshopPath = localState.openWorkshopPath === imgFile.path ? null : imgFile.path;
          renderAssetsPanel();
        });
        right.appendChild(workshopBtn);
      }
      topRow.append(left, right);
      wrap.appendChild(topRow);
      if (localState.openWorkshopPath === imgFile.path) {
        const cachedImg = snap ? localState.mediaPreviewCache.get(mediaCacheKey(snap, imgFile.path)) : undefined;
        wrap.appendChild(
          lightboxAndArtBible.buildSpriteWorkshopDrawer(imgFile.path, actionsDisabled, cachedImg?.width, cachedImg?.height),
        );
      }
      dom.assetSlotGrid.appendChild(wrap);
    }
    uiSkinWorkshop.renderSkinSection(dom.assetSlotGrid, snap, actionsDisabled);
  }

  function showWorkspaceMediaMessage(container: HTMLElement, text: string): void {
    const label = document.createElement("span");
    label.className = "agent-muted";
    label.textContent = text;
    container.replaceChildren(label);
  }

  function destroyWorkspaceMediaElements(): void {
    for (const audio of dom.workspaceMediaList.querySelectorAll("audio")) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
    dom.workspaceMediaList.replaceChildren();
  }

  function resetWorkspaceMedia(): void {
    localState.mediaLoadSeq++;
    localState.workspaceImages = [];
    localState.workspaceGlbFiles = [];
    localState.workspaceRawGlbFiles = [];
    localState.workspaceAudioFiles = [];
    localState.collectedMediaOperations.clear();
    localState.studio3dLargeGuardFile = null;
    localState.mediaPreviewCache.clear();
    localState.pixelArtCheckSeq++;
    localState.pixelArtCheckingPath = null;
    localState.pixelArtCheckByPath.clear();
    audioStage.stopAudioStagePlayback(false);
    destroyWorkspaceMediaElements();
  }

  async function refreshWorkspaceMediaSection(): Promise<void> {
    const snap = projectState.snapshot;
    const reqSeq = ++localState.mediaLoadSeq;
    destroyWorkspaceMediaElements();
    if (!snap || projectState.projectSwitching || shell.isSyncPendingSnapshot(snap)) {
      localState.workspaceImages = [];
      localState.workspaceGlbFiles = [];
      localState.workspaceRawGlbFiles = [];
      localState.workspaceAudioFiles = [];
      localState.collectedMediaOperations.clear();
      localState.studio3dLargeGuardFile = null;
      studio3dStage.renderStudio3dShelf();
      audioStage.renderAudioStudioShelf();
      showWorkspaceMediaMessage(dom.workspaceMediaList, "打开项目后将自动扫描音频资产。");
      return;
    }
    const isCurrent = () => reqSeq === localState.mediaLoadSeq && shell.isCurrentWorkspaceRevision(snap);
    try {
      const files = await desktop.listWorkspaceFiles({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        mediaOperations: mediaTasks.trackedMediaOperations(snap.project.projectId),
      });
      if (!isCurrent()) return;
      localState.collectedMediaOperations = new Set(files.flatMap((file) =>
        file.collectedMediaOperations?.map(({ kind, operationId }) => `${kind}:${operationId}`) ?? [],
      ));
      const { gameModels, rawSourceModels } = partitionStudio3dFiles(files, snap.assetsManifest?.slots);
      const audioFiles = files.filter((f) => f.kind === "audio");
      localState.workspaceHasGlb = gameModels.length + rawSourceModels.length > 0;
      localState.workspaceGlbFiles = gameModels;
      localState.workspaceRawGlbFiles = rawSourceModels;
      localState.workspaceAudioFiles = audioFiles;
      localState.workspaceImages = files.filter(
        (f) => f.kind === "image" && /\.(png|jpg|jpeg|webp)$/i.test(f.path),
      );
      renderAssetsPanel();

      const autoSelectFile = pickDefaultStudio3dSelection({
        gameModels,
        currentSelectedKey: localState.studio3dSelectedKey,
        hasActiveModel: Boolean(localState.studio3dActiveModel || localState.studio3dLargeGuardFile),
      });
      if (autoSelectFile) {
        void studio3dStage.selectWorkspaceGlbFile(autoSelectFile);
      } else if (
        gameModels.length === 0 &&
        localState.studio3dSelectedKey?.startsWith("file:") &&
        !rawSourceModels.some((f) => `file:${f.path}` === localState.studio3dSelectedKey)
      ) {
        localState.studio3dSelectedKey = null;
        studio3dStage.clearInlineStudio3dViewport();
      }

      if (audioFiles.length > 0) {
        const selectedAudio =
          localState.audioStageSelectedKey?.startsWith("file:")
            ? audioFiles.find((f) => `file:${f.path}` === localState.audioStageSelectedKey)
            : null;
        if (selectedAudio) {
          void audioStage.selectWorkspaceAudioFile(selectedAudio);
        } else if (!localState.audioStageItem && localState.audioStageSelectedKey !== "__new__") {
          void audioStage.selectWorkspaceAudioFile(audioFiles[0]!);
        }
      } else if (localState.audioStageSelectedKey?.startsWith("file:")) {
        localState.audioStageSelectedKey = null;
        audioStage.clearAudioWaveformStage();
      }
      audioStage.renderAudioStudioShelf();

      const slotLabelByPath = new Map(
        (snap.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
      );
      const mediaFiles = [...audioFiles, ...gameModels];
      if (mediaFiles.length === 0) {
        showWorkspaceMediaMessage(dom.workspaceMediaList, "当前项目暂无 .wav/.ogg/.mp3 音效或音频文件。");
        return;
      }
      if (localState.assetsCategory === "audio" && audioFiles.length === 0) {
        const emptyHint = document.createElement("span");
        emptyHint.className = "agent-muted";
        emptyHint.dataset.mediaKind = "audio";
        emptyHint.textContent = "当前项目暂无 .wav/.ogg/.mp3 音频，可在上方合成或生成。";
        dom.workspaceMediaList.appendChild(emptyHint);
      }
      for (const f of mediaFiles) {
        const card = document.createElement("div");
        card.className = "media-asset-card";
        card.dataset.mediaKind = f.kind;
        if (localState.assetsCategory === "audio" && f.kind !== "audio") {
          card.classList.add("hidden");
        }
        const row = document.createElement("div");
        row.className = "media-asset-row";
        const nameEl = document.createElement("strong");
        const friendlyLabel = slotLabelByPath.get(f.path.replace(/^\.?\//, ""));
        nameEl.textContent = `${friendlyLabel ? `${friendlyLabel} · ` : ""}${f.path}`;
        const sizeEl = document.createElement("span");
        sizeEl.className = "agent-muted";
        sizeEl.textContent = formatBytes(f.bytes);
        row.append(nameEl, sizeEl);
        const matchingModels = (snap.assetsManifest?.slots ?? []).filter(s =>
          s.kind === "model3d" && s.adoptedPath === f.path);
        if (f.kind === "model3d" && matchingModels.length === 1 && desktop.pickLocalAssetFile) {
          const replace = document.createElement("button");
          replace.type = "button";
          replace.className = "outline-btn";
          replace.textContent = "替换本地 GLB";
          replace.title = "适用于已接入的静态模型。会检查尺寸和原点，替换后请到游戏中确认朝向、碰撞和互动。";
          replace.disabled =
            snap.pointers.previewRev === null ||
            snap.needsRepair ||
            shell.isAnyWriteRunning() ||
            Boolean(stage.getAbState()?.active) ||
            shell.isSyncPendingSnapshot(snap);
          replace.addEventListener("click", () => { void handleImportAsset(matchingModels[0]!.slotId, "model3d"); });
          row.appendChild(replace);
        }
        card.appendChild(row);

        const previewBox = document.createElement("div");
        const cacheKey = mediaCacheKey(snap, f.path);
        const cached = localState.mediaPreviewCache.get(cacheKey);
        const renderPreviewPayload = (payload: WorkspaceMediaAssetPreview) => {
          previewBox.replaceChildren();
          if (payload.kind === "audio" && payload.dataUrl) {
            const playerRow = document.createElement("div");
            playerRow.className = "media-audio-player-row";
            const playBtn = document.createElement("button");
            playBtn.type = "button";
            playBtn.className = "outline-btn";
            playBtn.style.height = "24px";
            playBtn.style.fontSize = "11px";
            playBtn.textContent = "▶ 试听";
            const durPill = document.createElement("span");
            durPill.className = "media-duration-pill";
            durPill.textContent = payload.durationSec !== undefined ? formatAudioDuration(payload.durationSec) : "--";
            const audio = document.createElement("audio");
            audio.controls = true;
            audio.preload = "metadata";
            audio.src = payload.dataUrl;
            audio.addEventListener("loadedmetadata", () => {
              if (Number.isFinite(audio.duration) && audio.duration > 0) {
                durPill.textContent = formatAudioDuration(audio.duration);
              }
            });
            playBtn.addEventListener("click", () => {
              audio.currentTime = 0;
              void audio.play().catch(() => {});
            });
            playerRow.append(playBtn, durPill, audio);
            previewBox.appendChild(playerRow);
          } else if (payload.kind === "model3d" && payload.glb) {
            const pills = document.createElement("div");
            pills.className = "glb-meta-pills";
            const items = [
              `glTF ${payload.glb.version}.0`,
              `网格 ${payload.glb.meshCount}`,
              `三角面 ${payload.glb.triangleCount.toLocaleString()}`,
              `材质 ${payload.glb.materialCount}`,
              payload.glb.animationCount > 0 ? `动画 ${payload.glb.animationCount}` : null,
              payload.glb.bounds
                ? `尺寸 ${payload.glb.bounds.size.map((n) => n.toFixed(1)).join("×")}`
                : null,
              payload.glb.selfContained ? "离线自包含 ✓" : "含外部引用 ⚠",
            ].filter((x): x is string => Boolean(x));
            for (const t of items) {
              const p = document.createElement("span");
              p.className = "glb-pill";
              p.textContent = t;
              pills.appendChild(p);
            }
            previewBox.appendChild(pills);
            if (payload.dataUrl) {
              const glbDataUrl = payload.dataUrl;
              const view3dBtn = document.createElement("button");
              view3dBtn.type = "button";
              view3dBtn.className = "outline-btn";
              view3dBtn.style.height = "24px";
              view3dBtn.style.fontSize = "11px";
              view3dBtn.style.marginTop = "6px";
              view3dBtn.textContent = "3D 旋转预览";
              view3dBtn.addEventListener("click", () => {
                lightboxAndArtBible.openGlbLightbox(
                  `${friendlyLabel ? `${friendlyLabel} · ` : ""}${f.path}`,
                  `${items.join(" · ")} · ${formatBytes(payload.bytes)}`,
                  glbDataUrl,
                );
              });
              previewBox.appendChild(view3dBtn);
            }
          }
        };

        if (cached) {
          renderPreviewPayload(cached);
        } else {
          const loadBtn = document.createElement("button");
          loadBtn.type = "button";
          loadBtn.className = "outline-btn";
          loadBtn.style.height = "22px";
          loadBtn.style.fontSize = "11px";
          loadBtn.textContent = f.kind === "audio" ? "加载试听" : "体检并 3D 预览";
          loadBtn.addEventListener("click", async () => {
            loadBtn.disabled = true;
            loadBtn.textContent = "加载中…";
            try {
              const payload = await desktop.readWorkspaceMediaAsset({
                projectId: snap.project.projectId,
                projectSessionId: snap.projectSessionId,
                relPath: f.path,
              });
              if (!isCurrent()) return;
              localState.mediaPreviewCache.set(cacheKey, payload);
              renderPreviewPayload(payload);
            } catch (err) {
              if (!isCurrent()) return;
              showWorkspaceMediaMessage(previewBox, `加载失败：${err instanceof Error ? err.message : String(err)}`);
            }
          });
          previewBox.appendChild(loadBtn);
        }
        card.appendChild(previewBox);
        dom.workspaceMediaList.appendChild(card);
      }
    } catch (err) {
      if (!isCurrent()) return;
      showWorkspaceMediaMessage(dom.workspaceMediaList, `扫描失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleImportAsset(slotId: string, kind: "image" | "model3d" = "image"): Promise<void> {
    const snap = projectState.snapshot;
    if (
      !snap ||
      snap.needsRepair ||
      snap.pointers.previewRev === null ||
      shell.isAnyWriteRunning() ||
      stage.getAbState()?.active ||
      shell.isSyncPendingSnapshot(snap)
    ) {
      return;
    }

    const token = makeTurnToken("asset");
    const mediaLabel = kind === "model3d" ? "模型替换" : "图片采纳";
    try {
      const picked = await (kind === "model3d" ? desktop.pickLocalAssetFile?.("model3d") : desktop.pickLocalImage());
      if (
        !picked ||
        picked.canceled ||
        !picked.path ||
        !shell.isCurrentWorkspaceRevision(snap) ||
        shell.isAnyWriteRunning() ||
        Boolean(stage.getAbState()?.active) ||
        shell.isSyncPendingSnapshot(snap)
      ) return;
      const origSessionId = snap.projectSessionId;
      const isCurrent = () =>
        turnState.activeTurnToken === token &&
        !projectState.projectSwitching &&
        projectState.snapshot?.projectSessionId === origSessionId;
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = token;
      turnState.activeTurnPhase = `校验并采纳 ${slotId}`;
      shell.updateStatusChrome();

      const res = await desktop.importAndAdoptLocalAsset({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        slotId,
        sourceFilePath: picked.path,
        expectedRevision: snap.pointers.previewRev,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken: token,
      });
      if (!isCurrent()) return;

      const latestSnap = await context.projects.refreshSnapshot(origSessionId);
      if (!isCurrent()) return;

      if (res.committed && res.revision) {
        if (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latestSnap)) {
          projectState.workspaceSyncPending = true;
          shell.showToast(`v${res.revision.revision} 已采纳，但工作区同步待恢复`, 4200);
        } else {
          // P0-1: Switch to visible Game tab & wait one layout frame BEFORE mounting Phaser so canvas & cameras.main are 100% live!
          shell.setActiveTab("game");
          await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
          if (!isCurrent()) return;
          await context.preview.mountPreviewRevision({
            projectSessionId: origSessionId,
            revision: res.revision.revision,
            captureFreeze: true,
          });
          if (!isCurrent()) return;
          shell.showToast(kind === "model3d"
            ? `模型替换保存为 v${res.revision.revision}。请在场景中确认朝向、碰撞与互动`
            : `已采纳本地图片并生成已验证版本 v${res.revision.revision}`);
        }
      } else if (res.errorCode === "TURN_CANCELLED") {
        shell.showToast(`${mediaLabel}已取消`);
      } else {
        shell.showToast(`${mediaLabel}未通过：${res.errorMessage ?? "校验失败"}`, 4200);
      }
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === snap.projectSessionId && !projectState.projectSwitching) {
        shell.showToast(`${mediaLabel}失败：${err instanceof Error ? err.message : String(err)}`, 4200);
      }
    } finally {
      if (turnState.activeTurnToken === token) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
        context.turns.drainPromptQueueIfIdle();
      }
      if (projectState.snapshot?.projectSessionId === snap.projectSessionId && !projectState.projectSwitching) {
        renderAssetsPanel();
        context.revisions.renderVersionPopover();
        context.stream.renderStream();
      }
    }
  }

  async function handleGenerateAssetForSlot(slotId: string, draft: SlotImageDraft, action: "preview" | "adopt"): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || snap.pointers.previewRev === null || shell.isAnyWriteRunning() || projectState.projectSwitching ||
        snap.needsRepair || shell.isSyncPendingSnapshot(snap) || stage.getAbState()?.active) {
      if (action === "adopt") {
        const reason = stage.getAbState()?.active
          ? "请先退出版本对比，再采用贴图。"
          : shell.isSyncPendingSnapshot(snap)
            ? "当前项目工作区同步尚未完成，请先重新打开项目恢复同步。"
            : shell.isAnyWriteRunning()
              ? "当前已有任务正在执行，请稍候再试。"
              : "当前状态暂不支持采用贴图，请稍后重试。";
        draft.error = reason;
        shell.showToast(reason, 4200);
        renderAssetsPanel();
      }
      return;
    }
    const candidate = draft.candidate;
    const caps = context.settings.getEffectiveMediaCapabilities();
    const prompt = draft.prompt.trim();
    if (action === "adopt") {
      if (!candidate || candidate.casVersion !== snap.pointers.casVersion) {
        const msg = "该候选贴图已过期或项目已更新到新版本，请点击「重新生成」。";
        draft.error = msg;
        shell.showToast(msg, 4200);
        renderAssetsPanel();
        return;
      }
    } else {
      if (!caps.imageAvailable) {
        void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "image" });
        return;
      }
      if (!prompt) {
        shell.showToast("请先输入贴图描述");
        return;
      }
    }

    const overrideRef = decodeMediaModelRef(draft.model);
    const model = resolveEffectiveImageModel(caps, draft.model);
    const turnToken = makeTurnToken("gen-img");
    const isCurrent = () => turnState.activeTurnToken === turnToken &&
      projectState.snapshot?.projectSessionId === snap.projectSessionId && !projectState.projectSwitching;
    delete draft.error;
    draft.busyAction = action;
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnCancelledLocally = false;
    turnState.activeTurnPhase = action === "adopt" ? "验证并采用贴图" : "生成候选贴图";
    context.turns.beginTurnTimeline(action === "adopt" ? "验证候选贴图" : (model ? `使用 ${model.displayName} 生成候选贴图` : "生成候选贴图"));
    shell.updateStatusChrome();
    renderAssetsPanel();
    context.stream.renderStream();

    try {
      const res = await desktop.generateAndAdoptAsset({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        slotId,
        expectedRevision: snap.pointers.previewRev,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken,
        ...(action === "adopt" && candidate ? { previewCandidateId: candidate.id } : {
          prompt,
          ...(overrideRef ? { providerId: overrideRef.providerId, modelId: overrideRef.modelId } : {}),
          useCurrentSlotAsReference: draft.useReference,
          idempotencyKey: turnToken,
          previewOnly: true as const,
        }),
      });
      if (!isCurrent()) return;
      const latest = await context.projects.refreshSnapshot(snap.projectSessionId);
      if (!isCurrent()) return;
      if (action === "preview" && res.previewDataUrl && res.candidateId &&
          latest?.pointers.casVersion === snap.pointers.casVersion && !turnState.activeTurnCancelledLocally) {
        draft.candidate = { id: res.candidateId, dataUrl: res.previewDataUrl, casVersion: snap.pointers.casVersion };
        delete draft.error;
      } else if (action === "adopt" && res.committed && res.revision) {
        delete draft.error;
        delete draft.candidate;
        if (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)) {
          shell.showToast("贴图版本已保存，重新打开项目可恢复工作区同步。");
        } else if (latest?.pointers.previewRev === res.revision.revision) {
          context.revisions.renderVersionPopover();
          localState.openAssetGenSlotId = null;
          context.tuning.syncDraftFromSnapshot(context.tuning.getDirtyPatch());
          shell.setActiveTab("game");
          await context.preview.mountPreviewRevision({ projectSessionId: snap.projectSessionId, revision: res.revision.revision, captureFreeze: true });
          if (isCurrent()) shell.showToast(`已采用贴图（v${res.revision.revision}）`);
        }
      } else if (!turnState.activeTurnCancelledLocally) {
        const msg = res.workspaceConflict
          ? formatSlotImageErrorZh(res.errorMessage, "MANUAL_EDIT_CONFLICT")
          : formatSlotImageErrorZh(res.errorMessage, res.errorCode);
        draft.error = msg;
        shell.showToast(msg, 4800);
      }
    } catch (err) {
      if (isCurrent() && !turnState.activeTurnCancelledLocally) {
        const msg = formatSlotImageErrorZh(err instanceof Error ? err.message : String(err));
        draft.error = msg;
        shell.showToast(msg, 4800);
      }
    } finally {
      delete draft.busyAction;
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnStartedAtMs = null;
        turnState.activeTurnCancelledLocally = false;
        if (turnState.liveProgressTimerId !== null) {
          window.clearInterval(turnState.liveProgressTimerId);
          turnState.liveProgressTimerId = null;
        }
        turnState.activeTurnPhase = null;
        turnState.liveStreamSteps = [];
        turnState.liveTimeline = [];
        shell.updateStatusChrome();
        renderAssetsPanel();
        context.stream.renderStream();
      }
    }
  }

  async function handleAdoptInlineGeneratedImage(
    slotId: string,
    img: GeneratedTurnImage,
  ): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || snap.pointers.previewRev === null || shell.isAnyWriteRunning()) return;
    const turnToken = makeTurnToken("adopt-inline");
    const origSessionId = snap.projectSessionId;
    const isCurrent = () =>
      turnState.activeTurnToken === turnToken &&
      !projectState.projectSwitching &&
      projectState.snapshot?.projectSessionId === origSessionId;
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = "采纳生成的贴图";
    shell.updateStatusChrome();
    try {
      const res = await desktop.adoptInlineGeneratedImage({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        slotId,
        dataBase64: img.dataBase64,
        ...(img.prompt ? { prompt: img.prompt } : {}),
        expectedRevision: snap.pointers.previewRev,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken,
      });
      if (!isCurrent()) return;
      await context.projects.refreshSnapshot(origSessionId);
      if (!isCurrent()) return;
      context.tuning.syncDraftFromSnapshot();
      renderAssetsPanel();
      context.revisions.renderVersionPopover();
      if (res.committed && res.revision) {
        shell.setActiveTab("game");
        await context.preview.mountPreviewRevision({
          projectSessionId: origSessionId,
          revision: res.revision.revision,
          captureFreeze: true,
        });
        if (isCurrent()) {
          shell.showToast(`已将生成贴图采纳到槽位 ${slotId}（v${res.revision.revision}）`);
        }
      } else {
        shell.showToast(`贴图采纳失败：${res.errorMessage ?? "尺寸或校验未通过"}`);
      }
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === origSessionId && !projectState.projectSwitching) {
        shell.showToast(`贴图采纳失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
        context.turns.drainPromptQueueIfIdle();
      }
      if (projectState.snapshot?.projectSessionId === origSessionId && !projectState.projectSwitching) {
        context.stream.renderStream();
      }
    }
  }

  function bindEvents(): void {
    desktop.onMediaJobReady?.((notice) => {
      mediaTasks.handleMediaJobReadyNotice(notice);
    });
    context.uiMode?.subscribe(() => {
      applyAssetsCategoryFilter();
    });
    for (const btn of dom.assetsCatPills.querySelectorAll<HTMLButtonElement>("[data-assets-cat]")) {
      btn.addEventListener("click", () => {
        const next = btn.dataset.assetsCat as AssetsWorkshopCategory | undefined;
        if (!next) return;
        localState.assetsCategory = next;
        localState.assetsCategoryProjectSessionId = getAssetsCategorySessionKey();
        applyAssetsCategoryFilter();
      });
    }
    const studio3dModeTabs = document.getElementById("studio3d-mode-tabs");
    if (studio3dModeTabs) {
      for (const btn of studio3dModeTabs.querySelectorAll<HTMLButtonElement>("[data-studio3d-mode]")) {
        btn.addEventListener("click", () => {
          const mode = btn.dataset.studio3dMode === "procedural" ? "procedural" : "ai";
          localState.studio3dMode = mode;
          studio3dStage.applyStudio3dDockMode();
        });
      }
    }
    const audioSubtabs = document.getElementById("audio-studio-subtabs");
    if (audioSubtabs) {
      for (const btn of audioSubtabs.querySelectorAll<HTMLButtonElement>("[data-audio-mode]")) {
        btn.addEventListener("click", () => {
          const raw = btn.dataset.audioMode;
          localState.audioStudioMode = raw === "ai-audio" || raw === "tts" ? raw : "sfx";
          audioStage.applyAudioStudioMode();
        });
      }
    }
    document.getElementById("btn-studio3d-new")?.addEventListener("click", () => {
      localState.studio3dSelectedKey = "__new__";
      studio3dStage.renderStudio3dShelf();
      if (localState.studio3dMode === "ai") {
        dom.ai3dPromptInput.focus();
      } else {
        dom.prop3dPresetChips.querySelector<HTMLButtonElement>("button")?.focus();
      }
    });
    document.getElementById("btn-studio3d-refresh")?.addEventListener("click", () => {
      resetWorkspaceMedia();
      void refreshWorkspaceMediaSection();
    });
    document.getElementById("btn-studio3d-solid")?.addEventListener("click", () => {
      studio3dStage.setInlineWireframe(false);
    });
    document.getElementById("btn-studio3d-wire")?.addEventListener("click", () => {
      studio3dStage.setInlineWireframe(true);
    });
    document.getElementById("btn-studio3d-reset")?.addEventListener("click", () => {
      studio3dStage.resetInlineView();
    });
    document.getElementById("btn-studio3d-force-load-large")?.addEventListener("click", () => {
      void studio3dStage.forceLoadLargeGuardFile();
    });
    const btnImportLocal3d = document.getElementById("btn-studio3d-import-local");
    const studio3dAdvDetails = document.getElementById("studio3d-adv-details");
    btnImportLocal3d?.addEventListener("click", () => {
      if (studio3dAdvDetails instanceof HTMLDetailsElement) {
        studio3dAdvDetails.open = !studio3dAdvDetails.open;
        if (studio3dAdvDetails.open) {
          studio3dAdvDetails.scrollIntoView({ behavior: "smooth", block: "nearest" });
          dom.blenderInputPath.focus();
        }
      }
    });
    document.getElementById("btn-studio3d-spin")?.addEventListener("click", () => {
      studio3dStage.toggleInlineAutoSpin();
    });
    document.getElementById("btn-studio3d-fullscreen")?.addEventListener("click", () => {
      const active = localState.studio3dActiveModel;
      if (!active) return;
      const telemetryText = document.getElementById("studio3d-telemetry")?.textContent ?? active.metaFallback ?? "";
      lightboxAndArtBible.openGlbLightbox(active.title, telemetryText, active.glbDataUrl);
    });
    document.getElementById("btn-studio3d-replace-local")?.addEventListener("click", () => {
      const slotId = localState.studio3dActiveModel?.slotId;
      if (slotId) void handleImportAsset(slotId, "model3d");
    });
    document.getElementById("btn-studio3d-equip")?.addEventListener("click", () => {
      void studio3dStage.handleEquipSelected3dModel();
    });
    document.getElementById("btn-audio-stage-to-chat")?.addEventListener("click", () => {
      audioStage.handleAudioStageToChat();
    });
    document.getElementById("btn-audio-studio-refresh")?.addEventListener("click", () => {
      resetWorkspaceMedia();
      void refreshWorkspaceMediaSection();
    });
    document.getElementById("btn-audio-studio-new")?.addEventListener("click", () => {
      localState.audioStageSelectedKey = "__new__";
      audioStage.renderAudioStudioShelf();
      if (localState.audioStudioMode === "ai-audio") {
        dom.aiAudioPromptInput.focus();
      } else if (localState.audioStudioMode === "tts") {
        dom.ttsScriptInput.focus();
      } else {
        dom.sfxPresetChips.querySelector<HTMLButtonElement>("button")?.focus();
      }
    });
    document.getElementById("btn-audio-wave-play")?.addEventListener("click", () => {
      audioStage.toggleAudioStagePlayback();
    });
    document.getElementById("btn-audio-wave-loop")?.addEventListener("click", () => {
      audioStage.toggleAudioWaveformLoop();
    });
    audioStage.bindWaveformCanvasEvents();
    dom.aiAudioPromptInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing && !ev.shiftKey) {
        ev.preventDefault();
        void mediaTasks.handleAiAudio(false);
      }
    });
    dom.prop3dOutputPathInput.addEventListener("input", () => {
      localState.prop3dPathManuallyEdited = dom.prop3dOutputPathInput.value.trim().length > 0;
    });
    dom.sfxOutputPathInput.addEventListener("input", () => {
      localState.sfxPathManuallyEdited = dom.sfxOutputPathInput.value.trim().length > 0;
    });
    dom.ttsOutputPathInput.addEventListener("input", () => {
      localState.ttsPathManuallyEdited = dom.ttsOutputPathInput.value.trim().length > 0;
    });
    lightboxAndArtBible.bindLightboxEvents();
    dom.aiAudioCapBadge.addEventListener("click", () => {
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
    });
    dom.ai3dCapBadge.addEventListener("click", () => {
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "model3d" });
    });
    dom.ai3dModelSelect.addEventListener("change", () => {
      localState.ai3dModelOverride = dom.ai3dModelSelect.value;
      mediaTasks.syncAi3dPromptLimit();
    });
    dom.ai3dPromptInput.addEventListener("input", () => mediaTasks.syncAi3dPromptLimit());
    dom.ai3dPromptInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing && !ev.shiftKey) {
        ev.preventDefault();
        void mediaTasks.handleAi3d(false);
      }
    });
    dom.aiAudioKindSelect.addEventListener("change", () => mediaTasks.syncAiAudioKind());
    dom.btnAiAudioGenerate.addEventListener("click", () => void mediaTasks.handleAiAudio(false));
    dom.btnAiAudioResume.addEventListener("click", () => void mediaTasks.handleAiAudio(true));
    dom.btnAi3dGenerate.addEventListener("click", () => void mediaTasks.handleAi3d(false));
    dom.btnAi3dResume.addEventListener("click", () => void mediaTasks.handleAi3d(true));
    dom.btnBlenderProbe.addEventListener("click", () => void mediaTasks.handleProbeBlender());
    dom.btnBlenderConvert.addEventListener("click", () => void mediaTasks.handleConvertBlend());
    dom.btnLibraryRefresh.addEventListener("click", () => void mediaTasks.handleRefreshAssetLibrary());
    dom.btnLibraryImportLocal.addEventListener("click", () => void mediaTasks.handleImportLocalToLibrary());
    dom.librarySearchInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") void mediaTasks.handleRefreshAssetLibrary();
    });
    dom.libraryKindSelect.addEventListener("change", () => void mediaTasks.handleRefreshAssetLibrary());
    // Vendor-Agnostic Assets Media Capabilities & AI Voiceover Studio
    dom.assetsImgCapBadge.addEventListener("click", () => {
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "image" });
    });
    dom.btnAssetsOpenImageProviders.addEventListener("click", () => {
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "image" });
    });
    dom.ttsCapBadge.addEventListener("click", () => {
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
    });
    dom.btnTtsOpenSpeechSettings.addEventListener("click", () => {
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
    });
    dom.ttsModelSelect.addEventListener("change", () => {
      localState.ttsModelOverride = dom.ttsModelSelect.value;
      renderMediaCapabilitiesUi();
    });
    dom.ttsVoiceSelect.addEventListener("change", () => {
      const isCustom = dom.ttsVoiceSelect.value === CUSTOM_SPEECH_VOICE_SENTINEL;
      dom.ttsVoiceCustomInput.classList.toggle("hidden", !isCustom);
      if (isCustom) {
        dom.ttsVoiceCustomInput.focus();
      }
    });
    dom.btnTtsPreview.addEventListener("click", () => void audioStage.handleGenerateTts(false));
    dom.btnTtsAdopt.addEventListener("click", () => void audioStage.handleGenerateTts(true));
    dom.btnSfxRandomSeed.addEventListener("click", () => {
      dom.sfxSeedInput.value = String(Math.floor(Math.random() * 100_000));
    });
    dom.btnSfxPreview.addEventListener("click", () => void audioStage.handleSynthesizeProceduralAudio(false));
    dom.btnSfxAdopt.addEventListener("click", () => void audioStage.handleSynthesizeProceduralAudio(true));
    dom.prop3dPrimaryPicker.addEventListener("input", () => {
      dom.prop3dPrimaryInput.value = dom.prop3dPrimaryPicker.value.toUpperCase();
    });
    dom.prop3dPrimaryInput.addEventListener("change", () => {
      const clean = normalizeHexInput(dom.prop3dPrimaryInput.value, dom.prop3dPrimaryPicker.value.toUpperCase());
      dom.prop3dPrimaryInput.value = clean;
      dom.prop3dPrimaryPicker.value = clean;
    });
    dom.prop3dAccentPicker.addEventListener("input", () => {
      dom.prop3dAccentInput.value = dom.prop3dAccentPicker.value.toUpperCase();
    });
    dom.prop3dAccentInput.addEventListener("change", () => {
      const clean = normalizeHexInput(dom.prop3dAccentInput.value, dom.prop3dAccentPicker.value.toUpperCase());
      dom.prop3dAccentInput.value = clean;
      dom.prop3dAccentPicker.value = clean;
    });
    dom.btnProp3dRandomSeed.addEventListener("click", () => {
      dom.prop3dSeedInput.value = String(Math.floor(Math.random() * 100_000));
    });
    dom.btnProp3dPreview.addEventListener("click", () => void studio3dStage.handleGenerateProcedural3DProp(false));
    dom.btnProp3dAdopt.addEventListener("click", () => void studio3dStage.handleGenerateProcedural3DProp(true));
    dom.btnProp3dOpenLightbox.addEventListener("click", () => {
      if (!localState.prop3dLastPreview) return;
      lightboxAndArtBible.openGlbLightbox(
        localState.prop3dLastPreview.title,
        localState.prop3dLastPreview.meta,
        localState.prop3dLastPreview.glbDataUrl,
      );
    });
    dom.btnRefreshMediaAssets.addEventListener("click", () => {
      resetWorkspaceMedia();
      void refreshWorkspaceMediaSection();
    });
    // M10: Art Style Bible events
    dom.artBiblePaletteInput.addEventListener("input", () => {
      lightboxAndArtBible.renderArtBiblePaletteSwatches(dom.artBiblePaletteInput.value);
    });
    dom.btnArtBibleSave.addEventListener("click", () => void lightboxAndArtBible.handleSaveArtBible(false));
    dom.btnArtBibleClear.addEventListener("click", () => void lightboxAndArtBible.handleSaveArtBible(true));
  }

  function resetWorkspaceAssets(): void {
    localState.mediaNotices.clear();
    localState.ttsPreviewCandidateId = null;
    dom.ttsPreviewBox.classList.add("hidden");
    dom.ttsPreviewAudio.removeAttribute("src");
    localState.sfxRequest = null;
    dom.sfxPreviewBox.classList.add("hidden");
    dom.sfxPreviewAudio.pause();
    dom.sfxPreviewAudio.removeAttribute("src");
    dom.sfxPreviewAudio.load();
    dom.sfxPreviewMeta.textContent = "";
    localState.prop3dRequest = null;
    localState.prop3dLastPreview = null;
    localState.ai3dLastPreview = null;
    localState.studio3dSelectedKey = null;
    localState.studio3dRawBackupsExpanded = false;
    localState.studio3dLargeGuardFile = null;
    localState.audioStageSelectedKey = null;
    localState.sfxLastPreview = null;
    localState.aiAudioLastPreview = null;
    localState.ttsLastPreview = null;
    localState.prop3dPathManuallyEdited = false;
    localState.sfxPathManuallyEdited = false;
    localState.ttsPathManuallyEdited = false;
    localState.libraryLoadedForSessionId = null;
    dom.prop3dOutputPathInput.value = "";
    dom.sfxOutputPathInput.value = "";
    dom.ttsOutputPathInput.value = "";
    studio3dStage.clearInlineStudio3dViewport();
    audioStage.clearAudioWaveformStage();
    for (const scope of Object.keys(localState.requestSeq) as Array<keyof typeof localState.requestSeq>) {
      localState.requestSeq[scope]++;
    }
    mediaTasks.syncAiAudioKind();
    dom.ai3dProfileSelect.value = "static";
    mediaTasks.setAi3dBusy(false);
    mediaTasks.setBlenderBusy(false);
    const projectId = projectState.snapshot?.project.projectId;
    dom.ai3dOperationId.value = projectId ? mediaTasks.readMediaOperationId(projectId, "model3d") : "";
    dom.ai3dStatusHint.textContent = "";
    dom.blenderStatusHint.textContent = "";
    dom.libraryStatusHint.textContent = "";
    dom.libraryResultsList.replaceChildren();
    localState.assetsCategoryProjectSessionId = null;
    localState.assetsCategory = resolveDefaultAssetsCategory(projectState.snapshot?.project.engineId);
    localState.workspaceHasGlb = null;
    applyAssetsCategoryFilter();
    dom.prop3dPreviewBox.classList.add("hidden");
    dom.prop3dPreviewMeta.textContent = "";
    localState.openWorkshopPath = null;
    localState.openAssetGenSlotId = null;
    localState.slotImageDrafts.clear();
    lightboxAndArtBible.closeAssetLightbox();
    resetWorkspaceMedia();
  }

  function invalidateImageCandidates(): void {
    for (const draft of localState.slotImageDrafts.values()) delete draft.candidate;
  }

  function refreshOpenSlotDrawer(): void {
    if (localState.openAssetGenSlotId) renderAssetsPanel();
  }

  function selectVisualCategory(): void {
    localState.assetsCategoryProjectSessionId = getAssetsCategorySessionKey();
    localState.assetsCategory = "visual";
  }

  function setTabActive(active: boolean): void {
    const showModel3d =
      active &&
      (localState.assetsCategory === "model3d" || localState.assetsCategory === "all");
    studio3dStage.setInlineViewerPaused(!showModel3d);
  }

  return {
    selectVisualCategory,
    setTabActive,
    refreshOpenSlotDrawer,
    invalidateImageCandidates,
    syncArtBibleSnapshot: lightboxAndArtBible.syncArtBibleSnapshot,
    resetWorkspaceAssets,
    applyAssetsCategoryFilter,
    bindEvents,
    closeAssetLightbox: lightboxAndArtBible.closeAssetLightbox,
    handleAdoptInlineGeneratedImage,
    holdArtBibleForSnapshot: lightboxAndArtBible.holdArtBibleForSnapshot,
    initializeViewers,
    isVisualSlotKind,
    openAssetLightbox: lightboxAndArtBible.openAssetLightbox,
    openInspectionLightbox: lightboxAndArtBible.openInspectionLightbox,
    refreshWorkspaceMediaSection,
    renderArtBibleCard: lightboxAndArtBible.renderArtBibleCard,
    renderAssetsPanel,
    renderMediaCapabilitiesUi,
    resetWorkspaceMedia,
  };
}
