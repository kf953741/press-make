import {
  ART_DIRECTION_PRESETS,
  MAX_VOXA_PROMPT_CHARS,
  type GlbRuntimeProfile,
  MediaOperationIdSchema,
  isVoxaGenerationFeatureDisabled,
  type MediaOperationKind,
  type ArtDirection,
  type ArtDirectionPresetId,
  type AudioPresetId,
  type CapabilityModelOption,
  type GeneratedTurnImage,
  type PixelArtCheckReport,
  type Prop3DPresetId,
} from "@pressmake/protocol";
import {
  CUSTOM_SPEECH_VOICE_SENTINEL,
  decodeMediaModelRef,
  encodeMediaModelRef,
  resolveEffectiveImageModel,
  resolveEffectiveSpeechModel,
  resolveSpeechVoiceOptions,
  resolveTtsVoiceUiSelection,
} from "./ai-config.js";
import type { WorkbenchAppContext } from "./app-context.js";
import { AdaptiveGlbViewer, GlbViewerBudgetError } from "./glb-viewer.js";
import { SpriteSheetPlayer } from "./sprite-animator.js";
import { formatBytes, makeTurnToken } from "./state.js";
import type {
  PressMakeDesktopBridge,
  StudioProjectSnapshot,
  WorkspaceFileEntry,
  WorkspaceMediaAssetPreview,
  WorkshopAssetWriteRequest,
  WorkshopAssetWriteResult,
} from "./types.js";
import {
  parseAvoidListInput,
  parseHexPaletteInput,
  refreshArtBibleDraft,
  PROP_3D_STUDIO_PRESETS,
  SFX_STUDIO_PRESETS,
  type ArtBibleDraft,
} from "./workshop-helpers.js";

interface SlotImageDraft {
  prompt: string;
  useReference: boolean;
  model: string;
  candidate?: { id: string; dataUrl: string; casVersion: number };
  error?: string;
  busyAction?: "preview" | "adopt";
}

type AssetsWorkshopContext = Pick<WorkbenchAppContext,
  "desktop" | "dom" | "preview" | "projects" | "revisions" | "settings" | "shell" | "stage"
  | "state" | "stream" | "tuning" | "turns"
>;

export function createAssetsWorkshop(context: AssetsWorkshopContext) {
  const { dom, desktop, stage, shell, state } = context;

  const {
    shell: shellState,
    settings: settingsState,
    project: projectState,
    turn: turnState,
    stage: stageState,
  } = state;

  const localState = {
    ttsPreviewCandidateId: null as string | null,
    slotImageDrafts: new Map<string, SlotImageDraft>(),
    openAssetGenSlotId: null as string | null,
    openWorkshopPath: null as string | null,
    sfxRequest: null as { projectSessionId: string; seq: number } | null,
    prop3dRequest: null as { projectSessionId: string; seq: number } | null,
    prop3dLastPreview: null as { title: string; meta: string; glbDataUrl: string } | null,
    assetsCategory: "all" as "all" | "visual" | "audio" | "model3d",
    workspaceHasGlb: null as boolean | null,
    artBibleDraft: null as ArtBibleDraft | null,
    ttsBusy: false,
    ttsModelOverride: "",
    lastTtsVoiceModelKey: "",
    pixelArtCheckSeq: 0,
    pixelArtCheckingPath: null as string | null,
    pixelArtCheckByPath: new Map<string, PixelArtCheckReport & { path: string }>(),
    lightboxMode: "static" as "static" | "anim" | "glb",
    sfxPreset: "jump" as AudioPresetId,
    sfxRequestSeq: 0,
    prop3dPreset: "crate" as Prop3DPresetId,
    prop3dRequestSeq: 0,
    artBiblePresetId: "custom" as ArtDirectionPresetId,
    workspaceImages: [] as WorkspaceFileEntry[],
    mediaPreviewCache: new Map<string, WorkspaceMediaAssetPreview>(),
    mediaLoadSeq: 0,
    glbAnimPlaying: true,
    aiAudioBusy: false,
    ai3dBusy: false,
    ai3dModelOverride: "",
    requestSeq: {
      audio: 0, model3d: 0, blender: 0, librarySearch: 0, libraryUse: 0, libraryImport: 0,
    },
  };

  function initializeViewers(): void {
    spritePlayer = new SpriteSheetPlayer(dom.lightboxSpriteCanvas, {
      onFrameRendered: (rect) => {
        setLightboxFrameStatus(`帧 ${rect.index + 1} / ${rect.totalFrames} (${rect.sw}×${rect.sh})`, true);
      },
      onInvalidGrid: ({ imageWidth, imageHeight, cols, rows }) => {
        setLightboxFrameStatus(`图片 ${imageWidth}×${imageHeight} 无法按 ${cols}×${rows} 等分，请调整行列。`);
      },
      onPlayStateChange: (playing) => {
        dom.btnLightboxPlayToggle.textContent = playing ? "暂停" : "播放";
      },
    });
    glbViewer = new AdaptiveGlbViewer(dom.lightboxGlbCanvas, {
      onSceneLoaded: (scene) => {
        const dims = scene.bounds.size.map((n) => n.toFixed(1)).join("×");
        const modeTag = scene.renderer === "webgl" ? "WebGL PBR" : "Canvas2D";
        const texPart = scene.textureCount > 0 ? ` · ${scene.textureCount} 贴图` : "";
        const animPart = scene.animations.length > 0 ? ` · ${scene.animations.length} 动画` : "";
        dom.lightboxGlbStats.textContent = `${modeTag} · ${scene.totalTriangles.toLocaleString()} 三角面${scene.truncated ? "（已抽稀显示）" : ""} · ${scene.materialCount} 材质${texPart}${animPart} · 包围盒 ${dims}`;
        if (scene.animations.length > 0) {
          dom.lightboxGlbClipSelect.replaceChildren();
          for (const clip of scene.animations) {
            const opt = document.createElement("option");
            opt.value = String(clip.index);
            opt.textContent = `${clip.name} (${clip.durationSec.toFixed(1)}s)`;
            dom.lightboxGlbClipSelect.appendChild(opt);
          }
          dom.lightboxGlbAnimControls.classList.remove("hidden");
          dom.btnLightboxGlbAnimToggle.textContent = "暂停动画";
          localState.glbAnimPlaying = true;
        } else {
          dom.lightboxGlbAnimControls.classList.add("hidden");
        }
      },
      onError: (err) => {
        dom.lightboxGlbCanvas.classList.add("hidden");
        dom.lightboxGlbButtons.classList.add("hidden");
        dom.lightboxGlbAnimControls.classList.add("hidden");
        const reason = err instanceof GlbViewerBudgetError ? "模型超出交互预览预算" : "无法显示交互预览";
        dom.lightboxGlbStats.textContent = `${reason} · 已显示模型体检信息（${err.message}）`;
      },
    });
    populateTtsModelAndVoiceSelects();
    renderProceduralSfxStudio();
    renderProcedural3DStudio();
  }

  let spritePlayer: SpriteSheetPlayer | null = null;

  let glbViewer: AdaptiveGlbViewer | null = null;

  let lightboxImageLoad: AbortController | null = null;

  function formatAudioDuration(sec?: number): string {
    if (sec === undefined || !Number.isFinite(sec) || sec <= 0) return "--";
    if (sec < 10) return `${sec.toFixed(2)}s`;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function setLightboxFrameStatus(status: string, hasFrame = false): void {
    dom.lightboxFrameStatus.textContent = status;
    dom.btnLightboxPlayToggle.disabled = !hasFrame;
    dom.btnLightboxPrevFrame.disabled = !hasFrame;
    dom.btnLightboxNextFrame.disabled = !hasFrame;
  }

  function setLightboxMode(mode: "static" | "anim"): void {
    lightboxImageLoad?.abort();
    lightboxImageLoad = null;
    localState.lightboxMode = mode;
    const isAnim = mode === "anim";
    dom.btnLightboxModeStatic.classList.toggle("active", !isAnim);
    dom.btnLightboxModeStatic.setAttribute("aria-selected", String(!isAnim));
    dom.btnLightboxModeAnim.classList.toggle("active", isAnim);
    dom.btnLightboxModeAnim.setAttribute("aria-selected", String(isAnim));
    dom.lightboxImg.classList.toggle("hidden", isAnim);
    dom.lightboxAnimWrap.classList.toggle("hidden", !isAnim);

    if (isAnim && spritePlayer) {
      const img = dom.lightboxImg;
      const applyFromLoadedImage = () => {
        if (!spritePlayer) return;
        const guessed = spritePlayer.setImage(img, true);
        dom.lightboxColsInput.value = String(guessed.cols);
        dom.lightboxRowsInput.value = String(guessed.rows);
        const fps = Number(dom.lightboxFpsInput.value) || 8;
        spritePlayer.setFps(fps);
        if (guessed.cols * guessed.rows > 1) {
          spritePlayer.play();
        }
      };
      const showLoadError = () => {
        spritePlayer?.dispose();
        setLightboxFrameStatus("无法加载雪碧图");
      };
      if (img.complete) {
        if (img.naturalWidth > 0) applyFromLoadedImage();
        else showLoadError();
      } else {
        setLightboxFrameStatus("正在加载雪碧图…");
        const loading = new AbortController();
        lightboxImageLoad = loading;
        const complete = (apply: () => void) => () => {
          loading.abort();
          lightboxImageLoad = null;
          apply();
        };
        img.addEventListener("load", complete(applyFromLoadedImage), { signal: loading.signal });
        img.addEventListener("error", complete(showLoadError), { signal: loading.signal });
      }
    } else {
      spritePlayer?.dispose();
      setLightboxFrameStatus("");
      dom.btnLightboxPlayToggle.textContent = "播放";
    }
  }

  function setInspectionFeedback(action?: () => void): void {
    dom.btnLightboxFeedback.classList.toggle("hidden", !action);
    dom.btnLightboxFeedback.onclick = action ?? null;
  }

  function openAssetLightbox(title: string, meta: string, dataUrl: string): void {
    setInspectionFeedback();
    glbViewer?.clear();
    dom.lightboxGlbWrap.classList.add("hidden");
    dom.lightboxModeRow.classList.remove("hidden");
    dom.lightboxTitle.textContent = title;
    dom.lightboxMeta.textContent = meta;
    dom.lightboxImg.alt = title;
    setLightboxMode("static");
    dom.lightboxImg.src = dataUrl;
    dom.assetLightboxModal.classList.add("open");
    dom.assetLightboxModal.setAttribute("aria-hidden", "false");
  }

  let inspectionTrigger: HTMLElement | null = null;
  function openInspectionLightbox(title: string, meta: string, dataUrl: string, trigger: HTMLElement, feedback?: () => void): void {
    openAssetLightbox(title, meta, dataUrl);
    inspectionTrigger = trigger;
    dom.lightboxModeRow.classList.add("hidden");
    setInspectionFeedback(feedback);
    dom.btnCloseLightbox.focus();
  }

  function openGlbLightbox(title: string, meta: string, glbDataUrl: string): void {
    setInspectionFeedback();
    lightboxImageLoad?.abort();
    lightboxImageLoad = null;
    spritePlayer?.dispose();
    localState.lightboxMode = "glb";
    dom.lightboxTitle.textContent = title;
    dom.lightboxMeta.textContent = meta;
    dom.lightboxModeRow.classList.add("hidden");
    dom.lightboxImg.classList.add("hidden");
    dom.lightboxImg.removeAttribute("src");
    dom.lightboxAnimWrap.classList.add("hidden");
    dom.lightboxGlbWrap.classList.remove("hidden");
    dom.lightboxGlbCanvas.classList.remove("hidden");
    dom.lightboxGlbButtons.classList.remove("hidden");
    dom.lightboxGlbAnimControls.classList.add("hidden");
    dom.lightboxGlbLightingSelect.value = "studio";
    dom.lightboxGlbStats.textContent = "正在加载 WebGL PBR / glTF 2.0 预览…";
    dom.assetLightboxModal.classList.add("open");
    dom.assetLightboxModal.setAttribute("aria-hidden", "false");
    if (glbViewer) {
      glbViewer.setAutoSpin(true);
      glbViewer.setWireframe(false);
      glbViewer.setLightingPreset("studio");
      dom.btnLightboxGlbSpin.classList.add("active");
      dom.btnLightboxGlbWire.classList.remove("active");
      void glbViewer.loadGlbDataUrl(glbDataUrl);
    }
  }

  function closeAssetLightbox(): void {
    setInspectionFeedback();
    glbViewer?.clear();
    dom.lightboxGlbWrap.classList.add("hidden");
    dom.lightboxGlbAnimControls.classList.add("hidden");
    dom.lightboxModeRow.classList.remove("hidden");
    setLightboxMode("static");
    dom.assetLightboxModal.classList.remove("open");
    dom.assetLightboxModal.setAttribute("aria-hidden", "true");
    dom.lightboxImg.removeAttribute("src");
    const trigger = inspectionTrigger;
    inspectionTrigger = null;
    if (trigger?.isConnected) trigger.focus();
  }

  function mediaCacheKey(snap: StudioProjectSnapshot, relPath: string): string {
    return JSON.stringify([snap.projectSessionId, snap.pointers.previewRev, snap.pointers.casVersion, relPath]);
  }

  function isVisualSlotKind(kind: string): boolean {
    return kind === "sprite" || kind === "spritesheet" || kind === "background" || kind === "poster";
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
        openAssetLightbox(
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
    placeholder.textContent = "🖼";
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

  function populateTtsModelAndVoiceSelects(): void {
    const caps = context.settings.getEffectiveMediaCapabilities();
    const speechModels = caps.availableModels.speech;

    // Validate current override still exists in availableModels.speech
    if (localState.ttsModelOverride) {
      const ref = decodeMediaModelRef(localState.ttsModelOverride);
      const exists = Boolean(
        ref && speechModels.some((m) => m.providerId === ref.providerId && m.modelId === ref.modelId),
      );
      if (!exists) {
        localState.ttsModelOverride = "";
      }
    }

    // Populate #tts-model-select
    dom.ttsModelSelect.innerHTML = "";
    const defaultOpt = document.createElement("option");
    defaultOpt.value = "";
    const resolvedDef = caps.resolvedDefaults.speech;
    defaultOpt.textContent = resolvedDef
      ? `默认（${resolvedDef.providerName} · ${resolvedDef.displayName}）`
      : "默认（未配置配音模型）";
    dom.ttsModelSelect.appendChild(defaultOpt);
    for (const m of speechModels) {
      const opt = document.createElement("option");
      opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
      opt.textContent = `${m.providerName} · ${m.displayName}`;
      dom.ttsModelSelect.appendChild(opt);
    }
    dom.ttsModelSelect.value = localState.ttsModelOverride;
    dom.ttsModelSelect.disabled = speechModels.length === 0;

    // Populate dynamic voice selector for currently effective speech model
    const activeModel = resolveEffectiveSpeechModel(caps, localState.ttsModelOverride);
    const activeModelKey = activeModel
      ? encodeMediaModelRef({ providerId: activeModel.providerId, modelId: activeModel.modelId })
      : "";
    const modelChanged = activeModelKey !== localState.lastTtsVoiceModelKey;
    localState.lastTtsVoiceModelKey = activeModelKey;

    const voiceSpec = resolveSpeechVoiceOptions(activeModel);
    const prevVoice = modelChanged ? "" : dom.ttsVoiceSelect.value;
    const prevCustom = dom.ttsVoiceCustomInput.value.trim();

    const configuredDefaultVoice =
      settingsState.aiSettings.mediaDefaults?.defaultSpeechVoice ||
      caps.providers.find((p) => p.id === activeModel?.providerId)?.defaultSpeechVoice ||
      voiceSpec.defaultVoice;

    const selection = resolveTtsVoiceUiSelection({
      prevVoice,
      configuredDefaultVoice,
      voiceSpec,
    });

    dom.ttsVoiceSelect.innerHTML = "";
    if (voiceSpec.voices.length === 0) {
      dom.ttsVoiceSelect.classList.add("hidden");
      dom.ttsVoiceCustomInput.classList.remove("hidden");
      if (selection.customInputValue && (modelChanged || !prevCustom)) {
        dom.ttsVoiceCustomInput.value = selection.customInputValue;
      } else if (!prevCustom && voiceSpec.defaultVoice) {
        dom.ttsVoiceCustomInput.placeholder = `输入音色 ID（如 ${voiceSpec.defaultVoice}、af_heart）`;
      }
      return;
    }

    dom.ttsVoiceSelect.classList.remove("hidden");
    for (const v of voiceSpec.voices) {
      const opt = document.createElement("option");
      opt.value = v.id;
      opt.textContent = v.tone ? `${v.label} · ${v.tone}` : v.label;
      dom.ttsVoiceSelect.appendChild(opt);
    }
    if (voiceSpec.supportsFreeform) {
      const customOpt = document.createElement("option");
      customOpt.value = CUSTOM_SPEECH_VOICE_SENTINEL;
      customOpt.textContent = "自定义音色名…";
      dom.ttsVoiceSelect.appendChild(customOpt);
    }

    dom.ttsVoiceSelect.value = selection.selectValue;
    dom.ttsVoiceCustomInput.classList.toggle("hidden", !selection.useCustomInput);
    if (selection.useCustomInput && selection.customInputValue && (modelChanged || !prevCustom)) {
      dom.ttsVoiceCustomInput.value = selection.customInputValue;
    }
  }

  function getSelectedTtsVoiceValue(activeModel: CapabilityModelOption | null): string | undefined {
    const voiceSpec = resolveSpeechVoiceOptions(activeModel);
    if (voiceSpec.voices.length === 0 || dom.ttsVoiceSelect.value === CUSTOM_SPEECH_VOICE_SENTINEL) {
      const custom = dom.ttsVoiceCustomInput.value.trim();
      return custom || voiceSpec.defaultVoice || undefined;
    }
    return dom.ttsVoiceSelect.value.trim() || voiceSpec.defaultVoice || undefined;
  }

  function renderMediaCapabilitiesUi(): void {
    const caps = context.settings.getEffectiveMediaCapabilities();
    populateTtsModelAndVoiceSelects();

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

    // AI 3D capability status & provider/mode selector
    const model3dModels = caps.availableModels.model3d;
    if (localState.ai3dModelOverride) {
      const ref = decodeMediaModelRef(localState.ai3dModelOverride);
      if (!ref || !model3dModels.some((m) => m.providerId === ref.providerId && m.modelId === ref.modelId)) {
        localState.ai3dModelOverride = "";
      }
    }
    const resolved3d = caps.resolvedDefaults.model3d ?? model3dModels[0] ?? null;
    const default3dOpt = document.createElement("option");
    default3dOpt.value = "";
    default3dOpt.textContent = resolved3d
      ? `默认（${resolved3d.providerName} · ${resolved3d.displayName}）`
      : "默认（未配置 3D 服务）";
    const model3dOpts: HTMLOptionElement[] = [default3dOpt];
    for (const m of model3dModels) {
      const opt = document.createElement("option");
      opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
      opt.textContent = `${m.providerName} · ${m.displayName}`;
      model3dOpts.push(opt);
    }
    dom.ai3dModelSelect.replaceChildren(...model3dOpts);
    dom.ai3dModelSelect.value = localState.ai3dModelOverride;
    syncAi3dPromptLimit();
    dom.ai3dModelSelect.disabled = model3dModels.length === 0 || localState.ai3dBusy;

    if (caps.model3dAvailable && resolved3d) {
      dom.ai3dCapBadge.textContent = `默认 3D · ${resolved3d.providerName} / ${resolved3d.displayName}`;
      dom.ai3dCapBadge.classList.add("saved");
      dom.ai3dCapBadge.classList.remove("warn");
    } else {
      dom.ai3dCapBadge.textContent = "配置 3D 服务";
      dom.ai3dCapBadge.classList.remove("saved");
      dom.ai3dCapBadge.classList.add("warn");
    }
  }

  async function handleGenerateTts(adoptIntoProject: boolean): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) {
      shell.showToast("请先打开或创建一个项目");
      return;
    }
    if (typeof desktop.generateTtsAsset !== "function") {
      shell.showToast("当前宿主暂不支持 AI 配音");
      return;
    }
    const caps = context.settings.getEffectiveMediaCapabilities();
    if (!caps.speechAvailable) {
      shell.showToast("先连接一个支持配音的服务商");
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
      return;
    }
    const text = dom.ttsScriptInput.value.trim();
    if (!text) {
      shell.showToast("请先输入配音台词或旁白文本");
      dom.ttsScriptInput.focus();
      return;
    }
    const activeSpeechModel = resolveEffectiveSpeechModel(caps, localState.ttsModelOverride);
    const voice = getSelectedTtsVoiceValue(activeSpeechModel);
    const stylePrompt = dom.ttsStyleInput.value.trim() || undefined;
    const rawPath = dom.ttsOutputPathInput.value.trim() || "assets/audio/voice_01.wav";
    const outputPath = /\.(wav|mp3)$/i.test(rawPath) ? rawPath : `${rawPath}.wav`;
    if (adoptIntoProject && shell.isAnyWriteRunning()) {
      shell.showToast("当前有其他写入任务正在运行，请稍候");
      return;
    }

    const turnToken = adoptIntoProject ? makeTurnToken("tts") : undefined;
    localState.ttsBusy = true;
    if (adoptIntoProject && turnToken) {
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = turnToken;
      turnState.activeTurnPhase = `AI 配音${activeSpeechModel ? `（${activeSpeechModel.displayName}）` : ""}并导入项目`;
      shell.updateStatusChrome();
    }
    renderMediaCapabilitiesUi();

    try {
      const res = await desktop.generateTtsAsset({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        text,
        ...(activeSpeechModel ? { providerId: activeSpeechModel.providerId, model: activeSpeechModel.modelId } : {}),
        ...(voice ? { voice } : {}),
        ...(stylePrompt ? { stylePrompt } : {}),
        ...(adoptIntoProject ? {
          outputPath,
          ...(localState.ttsPreviewCandidateId ? { previewCandidateId: localState.ttsPreviewCandidateId } : {}),
        } : {}),
        adoptIntoProject,
        ...(adoptIntoProject
          ? {
              expectedRevision: snap.pointers.previewRev ?? 0,
              expectedCasVersion: snap.pointers.casVersion,
              ...(turnToken ? { turnToken } : {}),
            }
          : {}),
      });

      if (projectState.snapshot?.projectSessionId !== snap.projectSessionId || projectState.projectSwitching) return;
      localState.ttsPreviewCandidateId = res.previewCandidateId ?? null;
      dom.ttsPreviewAudio.src = `data:${res.tts.mediaType};base64,${res.tts.bytesBase64}`;
      const formatBadge = res.tts.mediaType === "audio/mpeg" ? "MP3" : "WAV";
      dom.ttsPreviewMeta.textContent = `${res.tts.provider} · ${res.tts.model} · ${res.tts.voice} · ${formatBadge} · ${formatAudioDuration(res.tts.durationSec)}${res.tts.sampleRate ? ` · ${res.tts.sampleRate}Hz` : ""}${res.outputPath ? ` · ${res.outputPath}` : ""}`;
      dom.ttsPreviewBox.classList.remove("hidden");

      if (adoptIntoProject) {
        await context.projects.refreshSnapshot();
        renderAssetsPanel();
        context.revisions.renderVersionPopover();
        resetWorkspaceMedia();
        void refreshWorkspaceMediaSection();
        const tr = res.turnResult;
        if (tr?.workspaceConflict) return;
        if (tr?.committed && tr.revision) {
          context.stream.addNote("agent", `已生成 AI 配音并写入 ${res.outputPath ?? outputPath}（保存为 v${tr.revision.revision}）。`, {
            subtext: `${res.tts.provider} · ${res.tts.model} · ${res.tts.voice} · ${formatAudioDuration(res.tts.durationSec)}`,
          });
          await context.preview.mountPreviewRevision({ revision: tr.revision.revision, captureFreeze: true });
          shell.showToast(`配音已导入项目（v${tr.revision.revision}）`);
        } else if (tr && !tr.committed) {
          shell.showToast(`配音已试听，但导入版本未通过校验：${tr.errorMessage ?? "已保留旧版"}`, 4200);
        } else {
          shell.showToast(`配音已写入 ${res.outputPath ?? outputPath}`);
        }
      } else {
        shell.showToast(`已生成试听音频（${formatAudioDuration(res.tts.durationSec)}）`);
      }
    } catch (err) {
      shell.showToast(`AI 配音生成失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    } finally {
      localState.ttsBusy = false;
      if (adoptIntoProject && turnToken && turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      shell.updateStatusChrome();
      renderMediaCapabilitiesUi();
    }
  }

  function renderProceduralSfxStudio(): void {
    dom.sfxPresetChips.replaceChildren();
    for (const preset of SFX_STUDIO_PRESETS) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `sfx-preset-chip${localState.sfxPreset === preset.id ? " active" : ""}`;
      chip.dataset.sfxPreset = preset.id;
      chip.textContent = preset.labelZh;
      chip.addEventListener("click", () => {
        localState.sfxPreset = preset.id;
        dom.sfxFreqInput.value = String(preset.defaultFrequencyHz);
        dom.sfxDurationInput.value = String(preset.defaultDurationSec);
        dom.sfxOutputPathInput.value = `assets/audio/${preset.defaultFileName}`;
        renderProceduralSfxStudio();
      });
      dom.sfxPresetChips.appendChild(chip);
    }
    const snap = projectState.snapshot;
    const syncPending = shell.isSyncPendingSnapshot(snap);
    const inAb = Boolean(stage.getAbState()?.active);
    const busy = Boolean(snap && localState.sfxRequest?.projectSessionId === snap.projectSessionId);
    const canPreview = Boolean(snap && !busy);
    const canAdopt = Boolean(
      canPreview &&
        snap &&
        !shell.isAnyWriteRunning() &&
        !inAb &&
        !syncPending &&
        !snap.needsRepair &&
        (snap.pointers.previewRev !== null || snap.project.skeletonId === "blank"),
    );
    dom.btnSfxPreview.disabled = !canPreview;
    dom.btnSfxAdopt.disabled = !canAdopt;
    const activeDesc = SFX_STUDIO_PRESETS.find((p) => p.id === localState.sfxPreset);
    dom.sfxStatusHint.textContent = busy
      ? `正在合成「${activeDesc?.labelZh ?? localState.sfxPreset}」…`
      : "点击「即时试听」不会写入磁盘；满意后点击「保存并接入项目」自动验证入库";
  }

  async function handleSynthesizeProceduralAudio(adoptIntoProject: boolean): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) {
      shell.showToast("请先打开或创建一个项目");
      return;
    }
    if (projectState.projectSwitching || localState.sfxRequest?.projectSessionId === snap.projectSessionId) return;
    if (typeof desktop.synthesizeProceduralAudio !== "function") {
      shell.showToast("当前宿主暂不支持程序化音效合成");
      return;
    }
    if (adoptIntoProject && shell.isAnyWriteRunning()) {
      shell.showToast("当前有其他写入任务正在运行，请稍候");
      return;
    }
    const origSessionId = snap.projectSessionId;
    const seq = ++localState.sfxRequestSeq;
    const isCurrent = () => !projectState.projectSwitching && projectState.snapshot?.projectSessionId === origSessionId &&
      localState.sfxRequest?.seq === seq;
    const durationSec = Math.max(0.05, Math.min(8, Number(dom.sfxDurationInput.value) || 0.22));
    const frequencyHz = Math.max(60, Math.min(4000, Number(dom.sfxFreqInput.value) || 440));
    const volume = Math.max(0.05, Math.min(1, Number(dom.sfxVolumeInput.value) || 0.65));
    const seed = Math.max(0, Math.min(1_000_000, Math.round(Number(dom.sfxSeedInput.value) || 0)));
    const rawOut = dom.sfxOutputPathInput.value.trim() || `assets/audio/sfx_${localState.sfxPreset}.wav`;
    const outputPath = rawOut.toLowerCase().endsWith(".wav") ? rawOut : `${rawOut}.wav`;

    const turnToken = adoptIntoProject ? makeTurnToken("sfx") : undefined;
    localState.sfxRequest = { projectSessionId: origSessionId, seq };
    if (adoptIntoProject && turnToken) {
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = turnToken;
      turnState.activeTurnPhase = `保存程序化音效（${localState.sfxPreset}）`;
      shell.updateStatusChrome();
    }
    renderProceduralSfxStudio();

    try {
      const res = await desktop.synthesizeProceduralAudio({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        preset: localState.sfxPreset,
        durationSec,
        frequencyHz,
        volume,
        seed,
        ...(adoptIntoProject
          ? {
              outputPath,
              adoptIntoProject: true,
              expectedRevision: snap.pointers.previewRev ?? 0,
              expectedCasVersion: snap.pointers.casVersion,
              ...(turnToken ? { turnToken } : {}),
            }
          : { adoptIntoProject: false }),
      });
      if (!isCurrent()) return;
      const latest = adoptIntoProject ? await context.projects.refreshSnapshot(origSessionId) : null;
      if (!isCurrent()) return;
      const syncPending = Boolean(adoptIntoProject && res.committed &&
        (res.workspaceSyncPending || res.turnResult?.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)));
      if (syncPending) projectState.workspaceSyncPending = true;

      dom.sfxPreviewAudio.src = res.wavDataUrl;
      const savedPath = res.committed && !syncPending ? res.outputPath : undefined;
      dom.sfxPreviewMeta.textContent = `${res.preset} · ${formatAudioDuration(res.durationSec)} · ${res.sampleRate}Hz · ${formatBytes(res.bytes)}${savedPath ? ` · ${savedPath}` : "（仅内存试听）"}`;
      dom.sfxPreviewBox.classList.remove("hidden");
      void dom.sfxPreviewAudio.play().catch(() => {});

      if (adoptIntoProject) {
        resetWorkspaceMedia();
        renderAssetsPanel();
        context.revisions.renderVersionPopover();
        void refreshWorkspaceMediaSection();
        if (res.committed && res.revision) {
          if (syncPending) {
            context.stream.addNote("agent", `音效已随 v${res.revision.revision} 写入账本，重新打开项目可恢复工作区同步。`);
            shell.showToast("音效版本已保存，工作区待恢复同步", 4200);
          } else {
            context.stream.addNote("agent", `已合成程序化音效并写入 ${res.outputPath ?? outputPath}（保存为 v${res.revision.revision}）。`, {
              subtext: `预设 ${res.preset} · ${formatAudioDuration(res.durationSec)} · ${formatBytes(res.bytes)}`,
            });
            await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
            if (isCurrent()) shell.showToast(`音效已保存并接入项目（v${res.revision.revision}）`);
          }
        } else {
          shell.showToast(`音效未通过版本校验：${res.errorMessage ?? "已保留旧版"}`, 4200);
        }
      } else {
        shell.showToast(`已生成程序化试听音频（${formatAudioDuration(res.durationSec)}）`);
      }
    } catch (err) {
      if (isCurrent()) {
        shell.showToast(`程序化音效合成失败：${err instanceof Error ? err.message : String(err)}`, 4200);
      }
    } finally {
      const shouldRender = isCurrent();
      if (localState.sfxRequest?.seq === seq) localState.sfxRequest = null;
      if (adoptIntoProject && turnToken && turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      if (shouldRender) {
        shell.updateStatusChrome();
        renderProceduralSfxStudio();
      }
    }
  }

  function renderProcedural3DStudio(): void {
    dom.prop3dPresetChips.replaceChildren();
    for (const preset of PROP_3D_STUDIO_PRESETS) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `sfx-preset-chip${localState.prop3dPreset === preset.id ? " active" : ""}`;
      chip.dataset.prop3dPreset = preset.id;
      chip.textContent = preset.labelZh;
      chip.addEventListener("click", () => {
        localState.prop3dPreset = preset.id;
        dom.prop3dPrimaryInput.value = preset.defaultPrimaryHex;
        dom.prop3dPrimaryPicker.value = preset.defaultPrimaryHex;
        dom.prop3dAccentInput.value = preset.defaultAccentHex;
        dom.prop3dAccentPicker.value = preset.defaultAccentHex;
        dom.prop3dOutputPathInput.value = `assets/models/${preset.defaultFileName}`;
        renderProcedural3DStudio();
      });
      dom.prop3dPresetChips.appendChild(chip);
    }
    const snap = projectState.snapshot;
    const syncPending = shell.isSyncPendingSnapshot(snap);
    const inAb = Boolean(stage.getAbState()?.active);
    const busy = Boolean(snap && localState.prop3dRequest?.projectSessionId === snap.projectSessionId);
    const canPreview = Boolean(snap && !busy && typeof desktop.generateProcedural3DProp === "function");
    const canAdopt = Boolean(
      canPreview &&
        snap &&
        !shell.isAnyWriteRunning() &&
        !inAb &&
        !syncPending &&
        !snap.needsRepair &&
        (snap.pointers.previewRev !== null || snap.project.skeletonId === "blank"),
    );
    dom.btnProp3dPreview.disabled = !canPreview;
    dom.btnProp3dAdopt.disabled = !canAdopt;
    const activeDesc = PROP_3D_STUDIO_PRESETS.find((p) => p.id === localState.prop3dPreset);
    dom.prop3dStatusHint.textContent = busy
      ? `正在生成 3D 道具「${activeDesc?.labelZh ?? localState.prop3dPreset}」…`
      : "点击「即时 3D 预览」直接打开 360° 旋转台；满意后一键保存并验证入库";
  }

  function normalizeHexInput(raw: string, fallback: string): string {
    const cleaned = raw.trim().toUpperCase();
    if (/^#[0-9A-F]{6}$/.test(cleaned)) return cleaned;
    if (/^[0-9A-F]{6}$/.test(cleaned)) return `#${cleaned}`;
    return fallback;
  }

  async function handleGenerateProcedural3DProp(adoptIntoProject: boolean): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) {
      shell.showToast("请先打开或创建一个项目");
      return;
    }
    if (projectState.projectSwitching || localState.prop3dRequest?.projectSessionId === snap.projectSessionId) return;
    if (typeof desktop.generateProcedural3DProp !== "function") {
      shell.showToast("当前宿主暂不支持程序化 3D 道具生成");
      return;
    }
    if (adoptIntoProject && shell.isAnyWriteRunning()) {
      shell.showToast("当前有其他写入任务正在运行，请稍候");
      return;
    }
    const origSessionId = snap.projectSessionId;
    const seq = ++localState.prop3dRequestSeq;
    const isCurrent = () =>
      !projectState.projectSwitching &&
      projectState.snapshot?.projectSessionId === origSessionId &&
      localState.prop3dRequest?.seq === seq;
    const presetDesc = PROP_3D_STUDIO_PRESETS.find((p) => p.id === localState.prop3dPreset);
    const primaryHex = normalizeHexInput(dom.prop3dPrimaryInput.value, presetDesc?.defaultPrimaryHex ?? "#B47B46");
    const accentHex = normalizeHexInput(dom.prop3dAccentInput.value, presetDesc?.defaultAccentHex ?? "#475569");
    dom.prop3dPrimaryInput.value = primaryHex;
    dom.prop3dPrimaryPicker.value = primaryHex;
    dom.prop3dAccentInput.value = accentHex;
    dom.prop3dAccentPicker.value = accentHex;
    const scale = Math.max(0.2, Math.min(10, Number(dom.prop3dScaleInput.value) || 1));
    const seed = Math.max(0, Math.min(1_000_000, Math.round(Number(dom.prop3dSeedInput.value) || 0)));
    const rawOut = dom.prop3dOutputPathInput.value.trim() || `assets/models/prop_${localState.prop3dPreset}.glb`;
    const outputPath = rawOut.toLowerCase().endsWith(".glb") ? rawOut : `${rawOut}.glb`;

    const turnToken = adoptIntoProject ? makeTurnToken("prop3d") : undefined;
    localState.prop3dRequest = { projectSessionId: origSessionId, seq };
    if (adoptIntoProject && turnToken) {
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = turnToken;
      turnState.activeTurnPhase = `保存程序化 3D 模型（${localState.prop3dPreset}）`;
      shell.updateStatusChrome();
    }
    renderProcedural3DStudio();

    try {
      const res = await desktop.generateProcedural3DProp({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        preset: localState.prop3dPreset,
        primaryHex,
        accentHex,
        scale,
        seed,
        ...(adoptIntoProject
          ? {
              outputPath,
              adoptIntoProject: true,
              expectedRevision: snap.pointers.previewRev ?? 0,
              expectedCasVersion: snap.pointers.casVersion,
              ...(turnToken ? { turnToken } : {}),
            }
          : { adoptIntoProject: false }),
      });
      if (!isCurrent()) return;
      const latest = adoptIntoProject ? await context.projects.refreshSnapshot(origSessionId) : null;
      if (!isCurrent()) return;
      const syncPending = Boolean(
        adoptIntoProject &&
          res.committed &&
          (res.workspaceSyncPending || res.turnResult?.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)),
      );
      if (syncPending) projectState.workspaceSyncPending = true;

      const savedPath = res.committed && !syncPending ? res.outputPath : undefined;
      const dims = res.report.bounds
        ? ` · 尺寸 ${res.report.bounds.size.map((n) => n.toFixed(1)).join("×")}`
        : "";
      const metaText = `${presetDesc?.labelZh ?? res.preset} · ${res.report.triangleCount} 三角面 · ${res.report.materialCount} 材质${dims} · ${formatBytes(res.bytes)}${savedPath ? ` · ${savedPath}` : "（仅内存预览）"}`;
      dom.prop3dPreviewMeta.textContent = metaText;
      dom.prop3dPreviewBox.classList.remove("hidden");
      localState.prop3dLastPreview = {
        title: `🧊 ${presetDesc?.labelZh ?? res.preset} (${res.preset}.glb)`,
        meta: metaText,
        glbDataUrl: res.glbDataUrl,
      };

      if (adoptIntoProject) {
        resetWorkspaceMedia();
        renderAssetsPanel();
        context.revisions.renderVersionPopover();
        void refreshWorkspaceMediaSection();
        if (res.committed && res.revision) {
          if (syncPending) {
            context.stream.addNote("agent", `3D 道具已随 v${res.revision.revision} 写入账本，重新打开项目可恢复工作区同步。`);
            shell.showToast("3D 模型版本已保存，工作区待恢复同步", 4200);
          } else {
            context.stream.addNote("agent", `已生成程序化 3D 模型并写入 ${res.outputPath ?? outputPath}（保存为 v${res.revision.revision}）。`, {
              subtext: metaText,
            });
            await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
            if (isCurrent()) shell.showToast(`3D 模型已保存并接入项目（v${res.revision.revision}）`);
          }
        } else {
          shell.showToast(`3D 模型未通过版本校验：${res.errorMessage ?? "已保留旧版"}`, 4200);
        }
      } else {
        openGlbLightbox(localState.prop3dLastPreview.title, metaText, res.glbDataUrl);
      }
    } catch (err) {
      if (isCurrent()) {
        shell.showToast(`程序化 3D 模型生成失败：${err instanceof Error ? err.message : String(err)}`, 4200);
      }
    } finally {
      const shouldRender = isCurrent();
      if (localState.prop3dRequest?.seq === seq) localState.prop3dRequest = null;
      if (adoptIntoProject && turnToken && turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      if (shouldRender) {
        shell.updateStatusChrome();
        renderProcedural3DStudio();
      }
    }
  }

  async function handleCheckPixelArt(relPath: string): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || typeof desktop.checkWorkspacePixelArt !== "function") return;
    const seq = ++localState.pixelArtCheckSeq;
    const isCurrent = () => seq === localState.pixelArtCheckSeq && shell.isCurrentWorkspaceRevision(snap);
    localState.pixelArtCheckingPath = relPath;
    renderAssetsPanel();
    try {
      const report = await desktop.checkWorkspacePixelArt({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        relPath,
      });
      if (!isCurrent()) return;
      localState.pixelArtCheckByPath.set(relPath, report);
      shell.showToast(
        report.passed
          ? `像素画体检通过（逻辑网格 ${report.logicalWidth}×${report.logicalHeight}，${report.paletteSize} 色）`
          : `发现像素画问题：${report.items.filter((i) => i.status === "fail").map((i) => i.labelZh).join("、")}`,
        3600,
      );
    } catch (err) {
      if (isCurrent()) {
        shell.showToast(`像素画体检失败：${err instanceof Error ? err.message : String(err)}`, 4000);
      }
    } finally {
      if (seq === localState.pixelArtCheckSeq) localState.pixelArtCheckingPath = null;
      if (isCurrent()) renderAssetsPanel();
    }
  }

  async function handleWorkshopProcess(
    inputPath: string,
    params: Omit<
      Parameters<PressMakeDesktopBridge["processWorkspaceImage"]>[0],
      "projectId" | "projectSessionId" | "inputPath" | "expectedRevision" | "expectedCasVersion" | "turnToken"
    >,
    actionLabel: string,
  ): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || snap.pointers.previewRev === null) {
      shell.showToast("请等待项目初始化完成后再处理图片");
      return;
    }
    if (typeof desktop.processWorkspaceImage !== "function") {
      shell.showToast("当前宿主暂不支持图片工坊处理");
      return;
    }
    if (shell.isAnyWriteRunning()) {
      shell.showToast("当前有其他写入任务正在运行，请稍候");
      return;
    }
    const origSessionId = snap.projectSessionId;
    const turnToken = makeTurnToken("img-op");
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = `图片工坊：${actionLabel}`;
    shell.updateStatusChrome();
    renderAssetsPanel();

    try {
      const res = await desktop.processWorkspaceImage({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        inputPath,
        ...params,
        expectedRevision: snap.pointers.previewRev,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken,
      });
      if (projectState.snapshot?.projectSessionId !== origSessionId) return;
      const latest = await context.projects.refreshSnapshot(origSessionId);
      if (projectState.snapshot?.projectSessionId !== origSessionId) return;
      const syncPending = Boolean(res.committed && (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)));
      if (syncPending) projectState.workspaceSyncPending = true;
      resetWorkspaceMedia();
      renderAssetsPanel();
      context.revisions.renderVersionPopover();
      void refreshWorkspaceMediaSection();
      if (res.committed && res.revision) {
        if (syncPending) {
          context.stream.addNote("agent", `图片工坊「${actionLabel}」已随 v${res.revision.revision} 写入账本，重新打开项目可恢复工作区同步。`);
          shell.showToast("图片版本已保存，工作区待恢复同步", 4200);
        } else {
          context.stream.addNote("agent", `图片工坊「${actionLabel}」已完成（${inputPath}，保存为 v${res.revision.revision}）。`);
          await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
          if (projectState.snapshot?.projectSessionId === origSessionId) {
            shell.showToast(`已${actionLabel}并提交新版本（v${res.revision.revision}）`);
          }
        }
      } else {
        shell.showToast(`${actionLabel}未通过验证门禁：${res.errorMessage ?? "已保留旧版"}`, 4200);
      }
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        shell.showToast(`${actionLabel}失败：${err instanceof Error ? err.message : String(err)}`, 4200);
      }
    } finally {
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      shell.updateStatusChrome();
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        renderAssetsPanel();
      }
    }
  }

  function buildSpriteWorkshopDrawer(
    relPath: string,
    actionsDisabled: boolean,
    defaultW?: number,
    defaultH?: number,
  ): HTMLDivElement {
    const box = document.createElement("div");
    box.className = "sprite-workshop-box";

    const quickRow = document.createElement("div");
    quickRow.className = "sprite-workshop-actions";

    const tolLabel = document.createElement("label");
    tolLabel.style.display = "inline-flex";
    tolLabel.style.alignItems = "center";
    tolLabel.style.gap = "4px";
    tolLabel.style.fontSize = "11px";
    tolLabel.style.color = "var(--pm-text-2)";
    const tolSpan = document.createElement("span");
    tolSpan.textContent = "容差";
    const tolInput = document.createElement("input");
    tolInput.type = "number";
    tolInput.min = "0";
    tolInput.max = "120";
    tolInput.value = "28";
    tolInput.className = "text-field sprite-workshop-num";
    tolLabel.append(tolSpan, tolInput);

    const btnBgRemove = document.createElement("button");
    btnBgRemove.type = "button";
    btnBgRemove.className = "outline-btn";
    btnBgRemove.textContent = "抠图去背景";
    btnBgRemove.disabled = actionsDisabled;
    btnBgRemove.addEventListener("click", () => {
      const tol = Math.max(0, Math.min(255, Number(tolInput.value) || 28));
      void handleWorkshopProcess(relPath, { op: "bg_remove", tolerance: tol, feather: 6 }, "抠图去背景");
    });

    const btnTrim = document.createElement("button");
    btnTrim.type = "button";
    btnTrim.className = "outline-btn";
    btnTrim.textContent = "自动裁边";
    btnTrim.disabled = actionsDisabled;
    btnTrim.addEventListener("click", () => {
      void handleWorkshopProcess(relPath, { op: "trim", padding: 2 }, "自动裁边");
    });

    const pixelGridSelect = document.createElement("select");
    pixelGridSelect.className = "text-field";
    pixelGridSelect.style.height = "25px";
    pixelGridSelect.style.fontSize = "11px";
    pixelGridSelect.style.width = "auto";
    for (const [val, label] of [
      ["auto", "网格:自动"],
      ["16", "16×16"],
      ["32", "32×32"],
      ["64", "64×64"],
    ] as const) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = label;
      pixelGridSelect.appendChild(opt);
    }

    const btnFixPixel = document.createElement("button");
    btnFixPixel.type = "button";
    btnFixPixel.className = "primary-btn";
    btnFixPixel.textContent = "像素画修复";
    btnFixPixel.disabled = actionsDisabled;
    btnFixPixel.addEventListener("click", () => {
      const chosen = pixelGridSelect.value;
      const dim = chosen === "auto" ? undefined : Number(chosen);
      void handleWorkshopProcess(
        relPath,
        {
          op: "fix_pixel_art",
          ...(dim ? { targetWidth: dim, targetHeight: dim } : {}),
          preserveScale: true,
        },
        "像素画修复",
      );
    });

    const btnCheckPixel = document.createElement("button");
    btnCheckPixel.type = "button";
    btnCheckPixel.className = "outline-btn";
    btnCheckPixel.textContent = localState.pixelArtCheckingPath === relPath ? "体检中…" : "像素画体检";
    btnCheckPixel.disabled = !projectState.snapshot || localState.pixelArtCheckingPath === relPath;
    btnCheckPixel.addEventListener("click", () => {
      void handleCheckPixelArt(relPath);
    });

    quickRow.append(tolLabel, btnBgRemove, btnTrim, pixelGridSelect, btnFixPixel, btnCheckPixel);

    // Row 2: Grid split + Resize
    const row2 = document.createElement("div");
    row2.className = "sprite-workshop-row";

    const colsInput = document.createElement("input");
    colsInput.type = "number";
    colsInput.min = "1";
    colsInput.max = "32";
    colsInput.value = "4";
    colsInput.className = "text-field sprite-workshop-num";
    const rowsInput = document.createElement("input");
    rowsInput.type = "number";
    rowsInput.min = "1";
    rowsInput.max = "32";
    rowsInput.value = "1";
    rowsInput.className = "text-field sprite-workshop-num";
    const splitLabel = document.createElement("label");
    splitLabel.append("切帧 ", colsInput, "×", rowsInput);

    const btnSplit = document.createElement("button");
    btnSplit.type = "button";
    btnSplit.className = "outline-btn";
    btnSplit.style.height = "24px";
    btnSplit.style.fontSize = "11px";
    btnSplit.textContent = "雪碧图切帧";
    btnSplit.disabled = actionsDisabled;
    btnSplit.addEventListener("click", () => {
      const cols = Math.max(1, Math.min(32, Math.round(Number(colsInput.value) || 4)));
      const rows = Math.max(1, Math.min(32, Math.round(Number(rowsInput.value) || 1)));
      void handleWorkshopProcess(
        relPath,
        { op: "grid_split", cols, rows, skipEmpty: true, emitAtlasJson: true },
        `雪碧图切帧与图集 (${cols}×${rows})`,
      );
    });

    const wInput = document.createElement("input");
    wInput.type = "number";
    wInput.min = "4";
    wInput.max = "2048";
    wInput.value = String(defaultW && defaultW > 0 ? defaultW : 64);
    wInput.className = "text-field sprite-workshop-num";
    const hInput = document.createElement("input");
    hInput.type = "number";
    hInput.min = "4";
    hInput.max = "2048";
    hInput.value = String(defaultH && defaultH > 0 ? defaultH : 64);
    hInput.className = "text-field sprite-workshop-num";
    const interpSelect = document.createElement("select");
    interpSelect.className = "text-field";
    interpSelect.style.height = "24px";
    interpSelect.style.fontSize = "11px";
    interpSelect.style.width = "auto";
    for (const [val, lbl] of [
      ["nearest", "最近邻(像素)"],
      ["bilinear", "双线性"],
    ] as const) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = lbl;
      interpSelect.appendChild(o);
    }
    const resizeLabel = document.createElement("label");
    resizeLabel.append("缩放 ", wInput, "×", hInput);

    const btnResize = document.createElement("button");
    btnResize.type = "button";
    btnResize.className = "outline-btn";
    btnResize.style.height = "24px";
    btnResize.style.fontSize = "11px";
    btnResize.textContent = "应用缩放";
    btnResize.disabled = actionsDisabled;
    btnResize.addEventListener("click", () => {
      const width = Math.max(4, Math.min(2048, Math.round(Number(wInput.value) || 64)));
      const height = Math.max(4, Math.min(2048, Math.round(Number(hInput.value) || 64)));
      const interpolation = interpSelect.value === "bilinear" ? "bilinear" : "nearest";
      void handleWorkshopProcess(relPath, { op: "resize", width, height, interpolation }, `缩放至 ${width}×${height}`);
    });

    row2.append(splitLabel, btnSplit, resizeLabel, interpSelect, btnResize);
    box.append(quickRow, row2);

    // Pixel-art inspection report (read-only)
    const report = localState.pixelArtCheckByPath.get(relPath);
    if (report) {
      const reportEl = document.createElement("div");
      reportEl.className = "pixel-check-report";
      const head = document.createElement("div");
      head.className = "pixel-check-head";
      const summary = document.createElement("strong");
      summary.textContent = `${report.passed ? "✓ 像素画体检通过" : "⚠ 检测到像素画瑕疵"} · 逻辑网格 ${report.logicalWidth}×${report.logicalHeight} · ${report.scale}x · ${report.paletteSize} 色`;
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "outline-btn";
      clearBtn.style.height = "20px";
      clearBtn.style.fontSize = "10px";
      clearBtn.textContent = "收起报告";
      clearBtn.addEventListener("click", () => {
        localState.pixelArtCheckByPath.delete(relPath);
        renderAssetsPanel();
      });
      head.append(summary, clearBtn);

      const grid = document.createElement("div");
      grid.className = "pixel-check-grid";
      for (const item of report.items) {
        const pill = document.createElement("div");
        const statusCls = item.status === "fail" ? "is-fail" : item.status === "pass" ? "is-pass" : "";
        const icon = item.status === "fail" ? "✕" : item.status === "pass" ? "✓" : "•";
        pill.className = `pixel-check-pill ${statusCls}`.trim();
        const nameEl = document.createElement("strong");
        nameEl.textContent = `${icon} ${item.labelZh}`;
        const detailEl = document.createElement("span");
        detailEl.textContent = item.expected ? `${item.value}（期望 ${item.expected}）` : item.value;
        pill.append(nameEl, detailEl);
        grid.appendChild(pill);
      }
      reportEl.append(head, grid);
      box.appendChild(reportEl);
    }

    return box;
  }

  function renderArtBiblePaletteSwatches(rawValue: string): void {
    const { colors } = parseHexPaletteInput(rawValue);
    dom.artBiblePaletteSwatches.innerHTML = "";
    for (const hex of colors) {
      const pill = document.createElement("span");
      pill.className = "art-palette-swatch";
      const dot = document.createElement("span");
      dot.className = "art-palette-dot";
      dot.style.background = hex;
      const label = document.createElement("span");
      label.textContent = hex;
      pill.append(dot, label);
      dom.artBiblePaletteSwatches.appendChild(pill);
    }
  }

  function loadArtBibleDraft(draft: ArtBibleDraft | null): void {
    localState.artBibleDraft = draft;
    const art = draft?.artDirection;
    localState.artBiblePresetId = art?.presetId ?? "custom";
    dom.artBibleStyleInput.value = art?.stylePrompt ?? "";
    dom.artBiblePaletteInput.value = art?.paletteHex?.join(", ") ?? "";
    dom.artBibleLightingInput.value = art?.lighting ?? "";
    dom.artBibleCameraInput.value = art?.cameraStyle ?? "";
    dom.artBibleAvoidInput.value = art?.avoidList?.join(", ") ?? "";
    renderArtBiblePaletteSwatches(dom.artBiblePaletteInput.value);
  }

  function artBibleDraftForSnapshot(snap: StudioProjectSnapshot | null): ArtBibleDraft | null {
    const pending = snap && snap.syncState.syncedCasVersion < snap.pointers.casVersion;
    const previouslySaved = localState.artBibleDraft?.projectSessionId === snap?.projectSessionId &&
      localState.artBibleDraft?.waitingForCasVersion === snap?.pointers.casVersion ? localState.artBibleDraft?.artDirection : null;
    return snap && {
      projectSessionId: snap.projectSessionId,
      revision: snap.pointers.previewRev,
      casVersion: snap.pointers.casVersion,
      artDirection: (pending ? previouslySaved : snap.constraints?.artDirection) ?? null,
    };
  }

  function holdArtBibleForSnapshot(snap: StudioProjectSnapshot, artDirection: ArtDirection | null): void {
    if (projectState.snapshot?.projectSessionId !== snap.projectSessionId ||
        projectState.snapshot.pointers.casVersion > snap.pointers.casVersion) return;
    loadArtBibleDraft({ ...artBibleDraftForSnapshot(snap)!, artDirection, waitingForCasVersion: snap.pointers.casVersion + 1 });
  }

  function canEditArtBible(snap: StudioProjectSnapshot | null): boolean {
    const draft = localState.artBibleDraft;
    return Boolean(snap && draft?.projectSessionId === snap.projectSessionId &&
      draft.revision === snap.pointers.previewRev && draft.casVersion === snap.pointers.casVersion &&
      draft.waitingForCasVersion === undefined && !projectState.projectSwitching && !shell.isAnyWriteRunning() &&
      !stage.getAbState()?.active && !shell.isSyncPendingSnapshot(snap) && !snap.needsRepair);
  }

  function renderArtBibleCard(): void {
    const snap = projectState.snapshot;
    const savedArt = localState.artBibleDraft?.artDirection;
    const canEdit = canEditArtBible(snap);

    if (savedArt) {
      const presetMeta = ART_DIRECTION_PRESETS.find((p) => p.id === savedArt.presetId);
      dom.artBibleStatusBadge.textContent = presetMeta ? `已启用 · ${presetMeta.labelZh}` : "已启用 · 自定义";
      dom.artBibleStatusBadge.classList.add("saved");
    } else {
      dom.artBibleStatusBadge.textContent = localState.artBibleDraft?.waitingForCasVersion !== undefined
        ? "等待版本更新" : snap ? "未设定" : "需打开项目";
      dom.artBibleStatusBadge.classList.remove("saved");
    }

    dom.artBiblePresetChips.innerHTML = "";
    for (const preset of ART_DIRECTION_PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `art-preset-chip${localState.artBiblePresetId === preset.id ? " active" : ""}`;
      btn.textContent = preset.labelZh;
      btn.title = preset.taglineZh;
      btn.disabled = !canEdit;
      btn.addEventListener("click", () => {
        if (!canEditArtBible(projectState.snapshot)) return;
        localState.artBiblePresetId = preset.id;
        dom.artBibleStyleInput.value = preset.stylePrompt;
        dom.artBiblePaletteInput.value = preset.paletteHex.join(", ");
        dom.artBibleLightingInput.value = preset.lighting;
        dom.artBibleCameraInput.value = preset.cameraStyle;
        dom.artBibleAvoidInput.value = preset.avoidList.join(", ");
        renderArtBiblePaletteSwatches(dom.artBiblePaletteInput.value);
        renderArtBibleCard();
      });
      dom.artBiblePresetChips.appendChild(btn);
    }

    dom.artBibleStyleInput.disabled = !canEdit;
    dom.artBiblePaletteInput.disabled = !canEdit;
    dom.artBibleLightingInput.disabled = !canEdit;
    dom.artBibleCameraInput.disabled = !canEdit;
    dom.artBibleAvoidInput.disabled = !canEdit;
    dom.btnArtBibleSave.disabled = !canEdit || !desktop.updateArtDirection;
    dom.btnArtBibleClear.disabled = !canEdit || !savedArt || !desktop.updateArtDirection;
    renderArtBiblePaletteSwatches(dom.artBiblePaletteInput.value);
  }

  async function handleSaveArtBible(clear = false): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !canEditArtBible(snap) || !desktop.updateArtDirection) return;
    if (clear && !localState.artBibleDraft?.artDirection) return;

    let payload: ArtDirection | null = null;
    if (!clear) {
      const { colors, invalid, excessCount } = parseHexPaletteInput(dom.artBiblePaletteInput.value);
      if (invalid.length || excessCount) {
        shell.showToast([
          invalid.length ? `色板格式有误（需 #RRGGBB）：${invalid.join(", ")}` : "",
          excessCount ? `色板最多 8 色，超出 ${excessCount} 色` : "",
        ].filter(Boolean).join("。"), 4000);
        return;
      }
      const stylePrompt = dom.artBibleStyleInput.value.trim();
      const lighting = dom.artBibleLightingInput.value.trim();
      const cameraStyle = dom.artBibleCameraInput.value.trim();
      const avoidList = parseAvoidListInput(dom.artBibleAvoidInput.value);
      if (!stylePrompt && colors.length === 0 && !lighting && !cameraStyle && avoidList.length === 0) {
        shell.showToast("请先选择预设或填写至少一项画风圣经内容");
        return;
      }
      payload = {
        presetId: localState.artBiblePresetId,
        stylePrompt,
        paletteHex: colors,
        lighting,
        cameraStyle,
        avoidList,
      };
    }

    const sessionId = snap.projectSessionId;
    const turnToken = `artbible-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = clear ? "清除画风圣经" : "保存画风圣经";
    shell.updateStatusChrome();
    renderArtBibleCard();

    try {
      const res = await desktop.updateArtDirection({
        projectId: snap.project.projectId,
        projectSessionId: sessionId,
        artDirection: payload,
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken,
      });
      if (projectState.snapshot?.projectSessionId !== sessionId) return;
      if (res.committed) {
        holdArtBibleForSnapshot(snap, payload);
        const latest = await context.projects.refreshSnapshot(sessionId);
        if (projectState.snapshot?.projectSessionId !== sessionId) return;
        renderAssetsPanel();
        context.revisions.renderVersionPopover();
        if (latest && latest.pointers.casVersion > snap.pointers.casVersion && latest.pointers.previewRev !== null) {
          context.stream.addNote(
            "agent",
            clear
              ? `已清除项目画风圣经（保存为 v${latest.pointers.previewRev}）。`
              : `已保存项目画风圣经（v${latest.pointers.previewRev}）。后续 AI 对话与生图会带上这套设定。`,
          );
        }
        if (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)) {
          shell.showToast("画风设置已写入版本，重新打开项目可恢复工作区同步。");
        } else {
          shell.showToast(clear ? "画风圣经已清除" : "画风圣经已保存");
        }
      } else {
        shell.showToast(`保存画风圣经未通过：${res.errorMessage ?? "请稍后重试"}`, 4000);
      }
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === sessionId) {
        shell.showToast(`保存画风圣经失败：${err instanceof Error ? err.message : String(err)}`, 4000);
      }
    } finally {
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      shell.updateStatusChrome();
      renderArtBibleCard();
    }
  }

  function applyAssetsCategoryFilter(): void {
    const snap = projectState.snapshot;
    const hasGlb = localState.workspaceHasGlb ?? snap?.assetsManifest?.slots.some((slot) => /\.glb$/i.test(slot.adoptedPath));
    const supportsModels = Boolean(snap && (snap.project.engineId !== "phaser-2d" || hasGlb));
    if (!supportsModels && localState.assetsCategory === "model3d") localState.assetsCategory = "all";
    const cat = localState.assetsCategory;
    for (const btn of dom.assetsCatPills.querySelectorAll<HTMLButtonElement>("[data-assets-cat]")) {
      btn.classList.toggle("hidden", !supportsModels && btn.dataset.assetsCat === "model3d");
      const active = btn.dataset.assetsCat === cat;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    }
    const showVisual = cat === "all" || cat === "visual";
    const showAudio = cat === "all" || cat === "audio";
    const showModel3d = supportsModels && (cat === "all" || cat === "model3d");
    dom.assetsVisualSection.classList.toggle("hidden", !showVisual);
    dom.assetsArtBibleSection.classList.toggle("hidden", !showVisual);
    dom.assetsSfxSection.classList.toggle("hidden", !showAudio);
    dom.assetsAiAudioSection.classList.toggle("hidden", !showAudio);
    dom.assetsTtsSection.classList.toggle("hidden", !showAudio);
    dom.assets3dSection.classList.toggle("hidden", !showModel3d);
    dom.assetsAi3dSection.classList.toggle("hidden", !showModel3d);
    dom.assetsLibrarySection.classList.toggle("hidden", cat !== "all" && !showVisual && !showAudio && !showModel3d);
    dom.workspaceMediaSection.classList.toggle("hidden", !(cat === "all" || cat === "audio" || cat === "model3d"));
  }

  function renderAssetsPanel(): void {
    applyAssetsCategoryFilter();
    renderArtBibleCard();
    renderMediaCapabilitiesUi();
    renderProceduralSfxStudio();
    renderProcedural3DStudio();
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
          buildSpriteWorkshopDrawer(slot.adoptedPath, actionsDisabled, slot.expectedWidth, slot.expectedHeight),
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
          thumb.addEventListener("click", () => openAssetLightbox("候选贴图", slot.label, candidate.dataUrl));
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
          buildSpriteWorkshopDrawer(imgFile.path, actionsDisabled, cachedImg?.width, cachedImg?.height),
        );
      }
      dom.assetSlotGrid.appendChild(wrap);
    }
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
    localState.mediaPreviewCache.clear();
    localState.pixelArtCheckSeq++;
    localState.pixelArtCheckingPath = null;
    localState.pixelArtCheckByPath.clear();
    destroyWorkspaceMediaElements();
  }

  async function refreshWorkspaceMediaSection(): Promise<void> {
    const snap = projectState.snapshot;
    const reqSeq = ++localState.mediaLoadSeq;
    destroyWorkspaceMediaElements();
    if (!snap || projectState.projectSwitching || shell.isSyncPendingSnapshot(snap)) {
      localState.workspaceImages = [];
      showWorkspaceMediaMessage(dom.workspaceMediaList, "打开项目后将自动扫描音频与 3D 模型资产。");
      return;
    }
    const isCurrent = () => reqSeq === localState.mediaLoadSeq && shell.isCurrentWorkspaceRevision(snap);
    try {
      const files = await desktop.listWorkspaceFiles({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
      });
      if (!isCurrent()) return;
      localState.workspaceHasGlb = files.some((f) => /\.glb$/i.test(f.path));
      localState.workspaceImages = files.filter(
        (f) => f.kind === "image" && /\.(png|jpg|jpeg|webp)$/i.test(f.path),
      );
      renderAssetsPanel();

      const slotLabelByPath = new Map(
        (snap.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
      );
      const mediaFiles = files.filter((f) => f.kind === "audio" || (f.kind === "model3d" && f.path.toLowerCase().endsWith(".glb")));
      if (mediaFiles.length === 0) {
        showWorkspaceMediaMessage(dom.workspaceMediaList, "当前项目暂无 .wav/.ogg/.mp3 音效或 .glb 3D 模型。");
        return;
      }
      for (const f of mediaFiles) {
        const card = document.createElement("div");
        card.className = "media-asset-card";
        const row = document.createElement("div");
        row.className = "media-asset-row";
        const nameEl = document.createElement("strong");
        const friendlyLabel = slotLabelByPath.get(f.path.replace(/^\.?\//, ""));
        nameEl.textContent = `${f.kind === "audio" ? "🔊" : "🧊"} ${friendlyLabel ? `${friendlyLabel} · ` : ""}${f.path}`;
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
            playBtn.style.fontSize = "10.5px";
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
              view3dBtn.style.fontSize = "10.5px";
              view3dBtn.style.marginTop = "6px";
              view3dBtn.textContent = "🧊 3D 旋转预览";
              view3dBtn.addEventListener("click", () => {
                openGlbLightbox(
                  `🧊 ${friendlyLabel ? `${friendlyLabel} · ` : ""}${f.path}`,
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
          loadBtn.style.fontSize = "10.5px";
          loadBtn.textContent = f.kind === "audio" ? "▶ 加载试听" : "🧊 体检并 3D 预览";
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
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = token;
      turnState.activeTurnPhase = `校验并采纳 ${slotId}`;
      shell.updateStatusChrome();

      const res = await desktop.importAndAdoptLocalAsset({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        slotId,
        sourceFilePath: picked.path,
        expectedRevision: snap.pointers.previewRev,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken: token,
      });

      const latestSnap = await context.projects.refreshSnapshot();
      turnState.isMutatingTurn = false;
      turnState.activeTurnToken = null;
      turnState.activeTurnPhase = null;

      if (res.committed && res.revision) {
        if (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latestSnap)) {
          projectState.workspaceSyncPending = true;
          shell.showToast(`v${res.revision.revision} 已采纳，但工作区同步待恢复`, 4200);
        } else {
          // P0-1: Switch to visible Game tab & wait one layout frame BEFORE mounting Phaser so canvas & cameras.main are 100% live!
          shell.setActiveTab("game");
          await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
          await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
          shell.showToast(kind === "model3d"
            ? `模型替换保存为 v${res.revision.revision}。请在场景中确认朝向、碰撞与互动`
            : `已采纳本地图片并生成已验证版本 v${res.revision.revision}`);
        }
      } else if (res.errorCode === "TURN_CANCELLED") {
        shell.showToast(`${mediaLabel}已取消`);
      } else {
        shell.showToast(`${mediaLabel}未通过：${res.errorMessage ?? "校验失败"}`, 4200);
      }

      renderAssetsPanel();
      context.revisions.renderVersionPopover();
      context.stream.renderStream();
      shell.updateStatusChrome();
    } catch (err) {
      if (turnState.activeTurnToken === token) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      shell.updateStatusChrome();
      shell.showToast(`${mediaLabel}失败：${err instanceof Error ? err.message : String(err)}`, 4200);
    }
  }

  function formatSlotImageErrorZh(rawMsg: string | undefined, errorCode?: string): string {
    const text = (rawMsg ?? "").trim();
    if (errorCode === "ASSET_ADOPTION_REJECTED" || /Decoded candidate aspect ratio/i.test(text)) {
      return "采用失败：候选贴图的宽高比例与该槽位要求差异过大，请重新生成或调整尺寸后再采用。";
    }
    if (errorCode === "MANUAL_EDIT_CONFLICT" || /MANUAL_EDIT_CONFLICT/i.test(text)) {
      return "采用失败：检测到外部编辑修改了工作区文件，请先处理冲突后再采用贴图。";
    }
    if (/贴图候选已过期|版本已变更|Stale revision/i.test(text)) {
      return "该候选贴图已过期或项目已更新到新版本，请点击「重新生成」。";
    }
    if (text) return `操作未完成：${text}`;
    return "未能完成贴图操作，请确认当前版本后重试。";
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
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = "采纳生成的贴图";
    shell.updateStatusChrome();
    try {
      const res = await desktop.adoptInlineGeneratedImage({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        slotId,
        dataBase64: img.dataBase64,
        ...(img.prompt ? { prompt: img.prompt } : {}),
        expectedRevision: snap.pointers.previewRev,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken,
      });
      await context.projects.refreshSnapshot();
      context.tuning.syncDraftFromSnapshot();
      renderAssetsPanel();
      context.revisions.renderVersionPopover();
      if (res.committed && res.revision) {
        shell.setActiveTab("game");
        await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
        shell.showToast(`已将生成贴图采纳到槽位 ${slotId}（v${res.revision.revision}）`);
      } else {
        shell.showToast(`贴图采纳失败：${res.errorMessage ?? "尺寸或校验未通过"}`);
      }
    } catch (err) {
      shell.showToast(`贴图采纳失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      turnState.isMutatingTurn = false;
      turnState.activeTurnToken = null;
      turnState.activeTurnPhase = null;
      shell.updateStatusChrome();
      context.stream.renderStream();
    }
  }

  function bindEvents(): void {
    for (const btn of dom.assetsCatPills.querySelectorAll<HTMLButtonElement>("[data-assets-cat]")) {
      btn.addEventListener("click", () => {
        const next = btn.dataset.assetsCat as "all" | "visual" | "audio" | "model3d" | undefined;
        if (!next) return;
        localState.assetsCategory = next;
        applyAssetsCategoryFilter();
      });
    }
    dom.btnCloseLightbox.addEventListener("click", () => closeAssetLightbox());
    dom.assetLightboxModal.addEventListener("click", (e) => {
      if (e.target === dom.assetLightboxModal) closeAssetLightbox();
    });
    dom.btnLightboxModeStatic.addEventListener("click", () => setLightboxMode("static"));
    dom.btnLightboxModeAnim.addEventListener("click", () => setLightboxMode("anim"));
    const syncLightboxGrid = () => {
      if (!spritePlayer) return;
      const cols = Math.max(1, Math.min(32, Math.round(Number(dom.lightboxColsInput.value) || 1)));
      const rows = Math.max(1, Math.min(32, Math.round(Number(dom.lightboxRowsInput.value) || 1)));
      spritePlayer.setGrid(cols, rows);
    };
    dom.lightboxColsInput.addEventListener("change", syncLightboxGrid);
    dom.lightboxRowsInput.addEventListener("change", syncLightboxGrid);
    dom.lightboxFpsInput.addEventListener("change", () => {
      spritePlayer?.setFps(Number(dom.lightboxFpsInput.value) || 8);
    });
    dom.btnLightboxPlayToggle.addEventListener("click", () => spritePlayer?.toggle());
    dom.btnLightboxPrevFrame.addEventListener("click", () => spritePlayer?.step(-1));
    dom.btnLightboxNextFrame.addEventListener("click", () => spritePlayer?.step(1));
    dom.btnLightboxGlbSpin.addEventListener("click", () => {
      if (!glbViewer) return;
      const next = !glbViewer.getAutoSpin();
      glbViewer.setAutoSpin(next);
      dom.btnLightboxGlbSpin.classList.toggle("active", next);
    });
    dom.btnLightboxGlbWire.addEventListener("click", () => {
      if (!glbViewer) return;
      const next = !glbViewer.getWireframe();
      glbViewer.setWireframe(next);
      dom.btnLightboxGlbWire.classList.toggle("active", next);
    });
    dom.btnLightboxGlbReset.addEventListener("click", () => glbViewer?.resetView());
    dom.lightboxGlbLightingSelect.addEventListener("change", () => {
      const val = dom.lightboxGlbLightingSelect.value;
      if (val === "studio" || val === "warm" || val === "neutral") {
        glbViewer?.setLightingPreset(val);
      }
    });
    dom.lightboxGlbClipSelect.addEventListener("change", () => {
      const idx = Number(dom.lightboxGlbClipSelect.value);
      if (Number.isInteger(idx) && idx >= 0) {
        glbViewer?.setAnimationClip(idx);
        glbViewer?.setAnimationPlaying(true);
        localState.glbAnimPlaying = true;
        dom.btnLightboxGlbAnimToggle.textContent = "暂停动画";
      }
    });
    dom.btnLightboxGlbAnimToggle.addEventListener("click", () => {
      localState.glbAnimPlaying = !localState.glbAnimPlaying;
      glbViewer?.setAnimationPlaying(localState.glbAnimPlaying);
      dom.btnLightboxGlbAnimToggle.textContent = localState.glbAnimPlaying ? "暂停动画" : "播放动画";
    });
    dom.aiAudioCapBadge.addEventListener("click", () => {
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
    });
    dom.ai3dCapBadge.addEventListener("click", () => {
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "model3d" });
    });
    dom.ai3dModelSelect.addEventListener("change", () => {
      localState.ai3dModelOverride = dom.ai3dModelSelect.value;
      syncAi3dPromptLimit();
    });
    dom.ai3dPromptInput.addEventListener("input", syncAi3dPromptLimit);
    dom.aiAudioKindSelect.addEventListener("change", syncAiAudioKind);
    dom.btnAiAudioGenerate.addEventListener("click", () => void handleAiAudio(false));
    dom.btnAiAudioResume.addEventListener("click", () => void handleAiAudio(true));
    dom.btnAi3dGenerate.addEventListener("click", () => void handleAi3d(false));
    dom.btnAi3dResume.addEventListener("click", () => void handleAi3d(true));
    dom.btnBlenderProbe.addEventListener("click", () => void handleProbeBlender());
    dom.btnBlenderConvert.addEventListener("click", () => void handleConvertBlend());
    dom.btnLibraryRefresh.addEventListener("click", () => void handleRefreshAssetLibrary());
    dom.btnLibraryImportLocal.addEventListener("click", () => void handleImportLocalToLibrary());
    dom.librarySearchInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") void handleRefreshAssetLibrary();
    });
    dom.libraryKindSelect.addEventListener("change", () => void handleRefreshAssetLibrary());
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
    dom.btnTtsPreview.addEventListener("click", () => void handleGenerateTts(false));
    dom.btnTtsAdopt.addEventListener("click", () => void handleGenerateTts(true));
    dom.btnSfxRandomSeed.addEventListener("click", () => {
      dom.sfxSeedInput.value = String(Math.floor(Math.random() * 100_000));
    });
    dom.btnSfxPreview.addEventListener("click", () => void handleSynthesizeProceduralAudio(false));
    dom.btnSfxAdopt.addEventListener("click", () => void handleSynthesizeProceduralAudio(true));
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
    dom.btnProp3dPreview.addEventListener("click", () => void handleGenerateProcedural3DProp(false));
    dom.btnProp3dAdopt.addEventListener("click", () => void handleGenerateProcedural3DProp(true));
    dom.btnProp3dOpenLightbox.addEventListener("click", () => {
      if (!localState.prop3dLastPreview) return;
      openGlbLightbox(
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
      renderArtBiblePaletteSwatches(dom.artBiblePaletteInput.value);
    });
    dom.btnArtBibleSave.addEventListener("click", () => void handleSaveArtBible(false));
    dom.btnArtBibleClear.addEventListener("click", () => void handleSaveArtBible(true));
  }

  function resetWorkspaceAssets(): void {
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
    for (const scope of Object.keys(localState.requestSeq) as Array<keyof typeof localState.requestSeq>) {
      localState.requestSeq[scope]++;
    }
    syncAiAudioKind();
    dom.ai3dProfileSelect.value = "static";
    setAi3dBusy(false);
    setBlenderBusy(false);
    const projectId = projectState.snapshot?.project.projectId;
    dom.ai3dOperationId.value = projectId ? readMediaOperationId(projectId, "model3d") : "";
    dom.ai3dStatusHint.textContent = "";
    dom.blenderStatusHint.textContent = "";
    dom.libraryStatusHint.textContent = "";
    dom.libraryResultsList.replaceChildren();
    localState.assetsCategory = "all";
    localState.workspaceHasGlb = null;
    applyAssetsCategoryFilter();
    dom.prop3dPreviewBox.classList.add("hidden");
    dom.prop3dPreviewMeta.textContent = "";
    localState.openWorkshopPath = null;
    localState.openAssetGenSlotId = null;
    localState.slotImageDrafts.clear();
    closeAssetLightbox();
    resetWorkspaceMedia();
  }

  function syncArtBibleSnapshot(snap: StudioProjectSnapshot | null, syncChanged: boolean): void {
    const artBibleDraft = refreshArtBibleDraft(localState.artBibleDraft, artBibleDraftForSnapshot(snap));
    if (artBibleDraft !== localState.artBibleDraft || syncChanged) {
      loadArtBibleDraft(syncChanged && artBibleDraft?.waitingForCasVersion === undefined
        ? artBibleDraftForSnapshot(snap) : artBibleDraft);
      renderArtBibleCard();
    }
  }

  function invalidateImageCandidates(): void {
    for (const draft of localState.slotImageDrafts.values()) delete draft.candidate;
  }

  function refreshOpenSlotDrawer(): void {
    if (localState.openAssetGenSlotId) renderAssetsPanel();
  }

  function workshopRequest(scope: keyof typeof localState.requestSeq, sessionId: string | undefined): () => boolean {
    const sequence = ++localState.requestSeq[scope];
    return () => localState.requestSeq[scope] === sequence && projectState.snapshot?.projectSessionId === sessionId;
  }

  function mediaOperationStorageKey(projectId: string, kind: MediaOperationKind): string {
    return `pressmake.media-operation.${projectId}.${kind}`;
  }

  function readMediaOperationId(projectId: string, kind: MediaOperationKind): string {
    try {
      return window.localStorage.getItem(mediaOperationStorageKey(projectId, kind)) ?? "";
    } catch {
      return "";
    }
  }

  function rememberMediaOperationId(projectId: string, kind: MediaOperationKind, operationId: string): void {
    try {
      window.localStorage.setItem(mediaOperationStorageKey(projectId, kind), operationId);
    } catch {
      // The host still records the operation before making the provider request.
    }
  }

  function aiAudioKind(): "sfx" | "music" {
    return dom.aiAudioKindSelect.value === "music" ? "music" : "sfx";
  }

  function setAiAudioBusy(busy: boolean): void {
    localState.aiAudioBusy = busy;
    dom.aiAudioOperationId.disabled = busy;
    dom.btnAiAudioGenerate.disabled = busy;
    dom.btnAiAudioResume.disabled = busy;
  }

  function syncAiAudioKind(): void {
    localState.requestSeq.audio++;
    setAiAudioBusy(false);
    const music = aiAudioKind() === "music";
    dom.aiAudioDurationInput.min = music ? "3" : "0.5";
    dom.aiAudioDurationInput.max = music ? "180" : "30";
    dom.aiAudioDurationInput.value = music ? "10" : "2.5";
    const projectId = projectState.snapshot?.project.projectId;
    dom.aiAudioOperationId.value = projectId ? readMediaOperationId(projectId, aiAudioKind()) : "";
    dom.aiAudioStatusHint.textContent = "";
    dom.aiAudioPreviewBox.classList.add("hidden");
    dom.aiAudioPreviewAudio.pause();
    dom.aiAudioPreviewAudio.removeAttribute("src");
    dom.aiAudioPreviewAudio.load();
    dom.aiAudioPreviewMeta.textContent = "";
  }

  function mediaOperationStatus(result: { outcome: string; errorMessage?: string }): string {
    if (isVoxaGenerationFeatureDisabled(result.errorMessage)) {
      return "Voxa3D 暂停本次模型生成（feature_disabled）。当前没有可用模型，请保留任务 ID 核对，不要重新提交。";
    }
    const label = result.outcome === "pending" ? "任务处理中，可稍后读取结果"
      : result.outcome === "unknown_outcome" ? "结果待服务商核对" : "任务失败";
    return result.errorMessage ? `${label}：${result.errorMessage}` : label;
  }

  async function handleAiAudio(resume: boolean): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || localState.aiAudioBusy) return;
    const kind = aiAudioKind();
    const generate = kind === "music" ? desktop.generateMusicAsset : desktop.generateSfxAsset;
    const recover = desktop.resumeMediaOperation;
    if ((resume && !recover) || (!resume && !generate)) {
      shell.showToast("当前宿主不支持此音频操作");
      return;
    }
    const prompt = dom.aiAudioPromptInput.value.trim();
    if (!resume && !prompt) {
      shell.showToast("请先输入音效或音乐提示词");
      return;
    }
    const duration = dom.aiAudioDurationInput;
    const durationSec = duration.value === "" ? (kind === "music" ? 10 : 2.5) : duration.valueAsNumber;
    if (!resume && (!Number.isFinite(durationSec) || durationSec < Number(duration.min) || durationSec > Number(duration.max))) {
      shell.showToast(`时长须为 ${duration.min}–${duration.max} 秒`);
      return;
    }
    const id = MediaOperationIdSchema.safeParse(resume ? dom.aiAudioOperationId.value : crypto.randomUUID());
    if (!id.success) {
      shell.showToast("请输入有效的音频任务 ID");
      return;
    }
    const projectId = snap.project.projectId;
    const projectSessionId = snap.projectSessionId;
    const isCurrent = workshopRequest("audio", projectSessionId);
    const operationId = id.data;
    rememberMediaOperationId(projectId, kind, operationId);
    dom.aiAudioOperationId.value = operationId;
    setAiAudioBusy(true);
    dom.aiAudioStatusHint.textContent = resume ? "正在读取任务结果…" : kind === "music" ? "正在生成 AI 背景音乐…" : "正在生成 AI 音效…";
    try {
      const loop = dom.aiAudioLoopCheck.checked;
      const session = { projectId, projectSessionId };
      const recovered = resume ? await recover!({ ...session, kind, operationId }) : undefined;
      const res = recovered
        ? (recovered.kind !== "model3d" ? recovered.result : null)
        : await generate!({ ...session, idempotencyKey: operationId, prompt, durationSec, loop, ...(kind === "music" ? { instrumental: loop } : {}) });
      if (!isCurrent() || !res) return;
      if (res.outcome !== "completed") {
        dom.aiAudioStatusHint.textContent = mediaOperationStatus(res);
        return;
      }
      dom.aiAudioPreviewAudio.src = `data:${res.mediaType};base64,${res.bytesBase64}`;
      const budget = res.budget ? ` · ${res.budget.kb.toFixed(1)} KB (${res.budget.budgetStatus})` : "";
      dom.aiAudioPreviewMeta.textContent = `${res.provider} / ${res.model} · ${res.durationSec.toFixed(1)}s${budget}`;
      dom.aiAudioPreviewBox.classList.remove("hidden");
      dom.aiAudioStatusHint.textContent = "音频已就绪";
    } catch (err) {
      if (isCurrent()) dom.aiAudioStatusHint.textContent = `音频任务失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (isCurrent()) setAiAudioBusy(false);
    }
  }

  function syncAi3dPromptLimit(): boolean {
    const caps = context.settings.getEffectiveMediaCapabilities();
    const selection = decodeMediaModelRef(localState.ai3dModelOverride);
    const selected = selection && caps.availableModels.model3d.find(
      (option) => option.providerId === selection.providerId && option.modelId === selection.modelId);
    const model = selected ?? caps.resolvedDefaults.model3d ?? caps.availableModels.model3d[0];
    const isVoxa = model?.protocol === "voxa-3d-mcp";
    const length = dom.ai3dPromptInput.value.trim().length;
    const tooLong = isVoxa && length > MAX_VOXA_PROMPT_CHARS;
    dom.ai3dPromptLimit.hidden = !isVoxa;
    dom.ai3dPromptLimit.textContent = isVoxa
      ? `Voxa 描述 ${length}/${MAX_VOXA_PROMPT_CHARS}${tooLong ? " · 超长，缩短后才能提交" : ""}`
      : "";
    if (tooLong) dom.ai3dPromptInput.setAttribute("aria-invalid", "true");
    else dom.ai3dPromptInput.removeAttribute("aria-invalid");
    dom.btnAi3dGenerate.disabled = localState.ai3dBusy || tooLong;
    return tooLong;
  }

  function setAi3dBusy(busy: boolean): void {
    localState.ai3dBusy = busy;
    dom.ai3dModelSelect.disabled = busy || dom.ai3dModelSelect.options.length <= 1;
    dom.ai3dOperationId.disabled = busy;
    dom.ai3dProfileSelect.disabled = busy;
    syncAi3dPromptLimit();
    dom.btnAi3dResume.disabled = busy;
  }

  async function handleAi3d(resume: boolean): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || localState.ai3dBusy) return;
    const generate = desktop.generateModel3dAsset;
    const recover = desktop.resumeMediaOperation;
    if ((resume && !recover) || (!resume && !generate)) {
      shell.showToast("当前宿主不支持此 3D 操作");
      return;
    }
    const prompt = dom.ai3dPromptInput.value.trim();
    if (!resume && !prompt) {
      shell.showToast("请先输入 3D 模型描述");
      return;
    }
    if (!resume && syncAi3dPromptLimit()) return;
    const id = MediaOperationIdSchema.safeParse(resume ? dom.ai3dOperationId.value : crypto.randomUUID());
    if (!id.success) {
      shell.showToast("请输入有效的 3D 任务 ID");
      return;
    }
    const projectId = snap.project.projectId;
    const projectSessionId = snap.projectSessionId;
    const isCurrent = workshopRequest("model3d", projectSessionId);
    const operationId = id.data;
    rememberMediaOperationId(projectId, "model3d", operationId);
    dom.ai3dOperationId.value = operationId;
    setAi3dBusy(true);
    dom.ai3dStatusHint.textContent = resume ? "正在读取 3D 任务结果…" : "正在生成 3D 模型…";
    try {
      const session = { projectId, projectSessionId };
      const assetProfile = dom.ai3dProfileSelect.value as GlbRuntimeProfile;
      const recovered = resume ? await recover!({ ...session, kind: "model3d", operationId, assetProfile }) : undefined;
      const selected3dRef = localState.ai3dModelOverride
        ? decodeMediaModelRef(localState.ai3dModelOverride)
        : null;
      const res = recovered
        ? (recovered.kind === "model3d" ? recovered.result : null)
        : await generate!({
            ...session, idempotencyKey: operationId, prompt, assetProfile,
            ...(selected3dRef ? { providerId: selected3dRef.providerId, modelId: selected3dRef.modelId } : {}),
            targetPolycount: Number(dom.ai3dPolySelect.value) || 10000,
            texture: true, pbr: dom.ai3dPbrCheck.checked,
          });
      if (!isCurrent() || !res) return;
      if (res.outcome !== "completed") {
        dom.ai3dStatusHint.textContent = mediaOperationStatus(res);
        return;
      }
      const meta = `${res.provider} · ${res.model} · ${formatBytes(res.bytes)}`;
      const r = res.readiness;
      if (r) {
        const reasons: Record<(typeof r.issues)[number], string> = {
          "not-self-contained": "依赖外部资源或 GLB 无效",
          "no-drawable-geometry": "无可渲染几何",
          "triangle-budget": "超过实时面数预算",
          "byte-budget": "超过实时体积预算",
          "texture-dimension-budget": "超过实时贴图尺寸预算",
          "missing-humanoid-rig": "未检测到可用人体骨骼",
          "missing-independent-wheels": "没有四个独立车轮",
          "unverified-compressed-geometry": "包含未解码的压缩几何（如 Draco/Meshopt），需先规范化为通用运行资产",
        };
        const stats = `${r.actual.triangles.toLocaleString("zh-CN")} 三角面 · ${formatBytes(r.actual.bytes)}`;
        dom.ai3dStatusHint.textContent = r.status === "source-only"
          ? `已生成 · 仅作源模型（${r.issues.map(issue => reasons[issue] ?? issue).join("、")}） · ${stats}`
          : `已生成 · 通过导入检查，仍需在游戏里验收 · ${stats}`;
      } else {
        dom.ai3dStatusHint.textContent = `3D 模型已生成（${meta}）${res.readinessUnavailable ? " · 无法确认导入条件" : ""}`;
      }
      openGlbLightbox(resume ? "AI 3D" : `AI 3D · ${prompt.slice(0, 28)}`, meta, `data:model/gltf-binary;base64,${res.glbBase64}`);
    } catch (err) {
      if (isCurrent()) dom.ai3dStatusHint.textContent = `3D 任务失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (isCurrent()) setAi3dBusy(false);
    }
  }

  function setBlenderBusy(busy: boolean): void {
    dom.btnBlenderProbe.disabled = busy;
    dom.btnBlenderConvert.disabled = busy;
  }

  async function handleProbeBlender(): Promise<void> {
    if (!desktop.probeBlenderStatus || dom.btnBlenderProbe.disabled) return;
    const isCurrent = workshopRequest("blender", projectState.snapshot?.projectSessionId);
    dom.blenderStatusHint.textContent = "正在检测本机 Blender 4.0+ CLI…";
    setBlenderBusy(true);
    try {
      const status = await desktop.probeBlenderStatus();
      if (!isCurrent()) return;
      dom.blenderStatusHint.textContent = status.found && status.compatible
        ? `已检测到 Blender ${status.version ?? ""}（${status.binaryPath ?? ""}）`
        : `未检测到可用 Blender 4.0+：${status.diagnostic ?? "请安装 Blender 4.0 或更高版本"}`;
    } catch (err) {
      if (isCurrent()) dom.blenderStatusHint.textContent = `检测失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (isCurrent()) setBlenderBusy(false);
    }
  }

  async function runVerifiedAssetWrite<T>(
    snap: StudioProjectSnapshot, label: string, isCurrent: () => boolean,
    run: (req: WorkshopAssetWriteRequest) => Promise<WorkshopAssetWriteResult<T>>,
  ): Promise<{ asset: T; revision: number; syncPending: boolean } | null> {
    if (shell.isAnyWriteRunning()) throw new Error("当前有其他写入任务正在运行，请稍候");
    const turnToken = makeTurnToken("asset");
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = label;
    shell.updateStatusChrome();
    try {
      const res = await run({
        projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
        expectedRevision: snap.pointers.previewRev ?? 0, expectedCasVersion: snap.pointers.casVersion, turnToken,
      });
      if (!isCurrent()) return null;
      const latest = await context.projects.refreshSnapshot(snap.projectSessionId);
      if (!isCurrent()) return null;
      if (!res.committed || !res.revision || !res.assetResult) {
        throw new Error(res.errorMessage ?? "资产变更未通过验证");
      }
      const syncPending = Boolean(res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest));
      if (syncPending) projectState.workspaceSyncPending = true;
      resetWorkspaceMedia();
      renderAssetsPanel();
      context.revisions.renderVersionPopover();
      void refreshWorkspaceMediaSection();
      if (!syncPending) await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
      return isCurrent() ? { asset: res.assetResult, revision: res.revision.revision, syncPending } : null;
    } finally {
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
      }
    }
  }

  async function handleConvertBlend(): Promise<void> {
    const snap = projectState.snapshot;
    const convert = desktop.convertBlendToGlb;
    if (!snap || !convert || dom.btnBlenderConvert.disabled) return;
    const inputRelPath = dom.blenderInputPath.value.trim();
    const outputRelPath = dom.blenderOutputPath.value.trim();
    if (!inputRelPath || !outputRelPath) {
      shell.showToast("请填写工作区内 .blend 输入路径与 .glb 输出路径");
      return;
    }
    const isCurrent = workshopRequest("blender", snap.projectSessionId);
    setBlenderBusy(true);
    dom.blenderStatusHint.textContent = "正在转换并验证 .glb…";
    try {
      const saved = await runVerifiedAssetWrite(snap, "Blender 转换", isCurrent, (req) =>
        convert({ ...req, inputRelPath, outputRelPath }));
      if (!saved || !isCurrent()) return;
      dom.blenderStatusHint.textContent = `已保存 ${saved.asset.outputPath} 至 v${saved.revision}${saved.syncPending ? "，工作区待同步" : ""}`;
    } catch (err) {
      if (isCurrent()) dom.blenderStatusHint.textContent = `转换失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (isCurrent()) setBlenderBusy(false);
    }
  }

  async function handleRefreshAssetLibrary(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !desktop.searchAssetLibrary) return;
    const isCurrent = workshopRequest("librarySearch", snap.projectSessionId);
    dom.libraryResultsList.replaceChildren();
    dom.libraryStatusHint.textContent = "正在检索本地资产库…";
    try {
      const query = dom.librarySearchInput.value.trim();
      const rawKind = dom.libraryKindSelect.value;
      const kind = rawKind === "image" || rawKind === "audio" || rawKind === "model3d" ? rawKind : "all";
      const { items } = await desktop.searchAssetLibrary({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        ...(query ? { query } : {}),
        kind,
        limit: 40,
      });
      if (!isCurrent()) return;
      dom.libraryResultsList.replaceChildren();
      if (items.length === 0) {
        const empty = document.createElement("div");
        empty.className = "agent-muted";
        empty.textContent = "未找到匹配资产。点击「导入到资产库」可跨项目沉淀常用素材。";
        dom.libraryResultsList.appendChild(empty);
      } else {
        for (const item of items) {
          const card = document.createElement("div");
          card.className = "media-asset-card";
          const info = document.createElement("div");
          const title = document.createElement("strong");
          title.textContent = item.path;
          const meta = document.createElement("div");
          meta.className = "agent-muted";
          const lic = item.attribution?.license ? ` · ${item.attribution.license}` : "";
          meta.textContent = `${item.source === "library" ? "全局库" : "当前项目"} · ${item.kind} · ${formatBytes(item.bytes)}${lic}`;
          info.append(title, meta);
          const btnUse = document.createElement("button");
          btnUse.type = "button";
          btnUse.className = "outline-btn";
          btnUse.textContent = "导入当前项目";
          btnUse.disabled = item.source === "workspace" || !desktop.useAssetFromLibrary;
          btnUse.addEventListener("click", async () => {
            if (!isCurrent() || btnUse.disabled) return;
            const use = desktop.useAssetFromLibrary;
            const latest = projectState.snapshot;
            if (!use || !latest) return;
            if (shell.isAnyWriteRunning()) {
              shell.showToast("当前有其他写入任务正在运行，请稍候");
              return;
            }
            const isUseCurrent = workshopRequest("libraryUse", snap.projectSessionId);
            const fileName = item.path.split("/").pop() || "imported-asset";
            btnUse.disabled = true;
            try {
              const saved = await runVerifiedAssetWrite(latest, "资产库导入", isUseCurrent, (req) =>
                use({ ...req, assetId: item.id, targetPath: `assets/library/${fileName}` }));
              if (saved && isUseCurrent()) {
                shell.showToast(`已保存 ${saved.asset.targetPath} 至 v${saved.revision}${saved.syncPending ? "，工作区待同步" : ""}`);
              }
            } catch (err) {
              if (isUseCurrent()) shell.showToast(err instanceof Error ? err.message : String(err));
            } finally {
              if (isCurrent() && isUseCurrent()) btnUse.disabled = false;
            }
          });
          card.append(info, btnUse);
          dom.libraryResultsList.appendChild(card);
        }
      }
      dom.libraryStatusHint.textContent = `共检索到 ${items.length} 项跨项目资产`;
    } catch (err) {
      if (isCurrent()) dom.libraryStatusHint.textContent = `检索失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async function handleImportLocalToLibrary(): Promise<void> {
    if (!desktop.pickLocalAssetFile || !desktop.importAssetToUserLibrary) return;
    const isCurrent = workshopRequest("libraryImport", projectState.snapshot?.projectSessionId);
    const picked = await desktop.pickLocalAssetFile();
    if (picked.canceled || !picked.path) return;
    const baseName = picked.path.split(/[\\/]/).pop() || "asset.bin";
    const ext = baseName.split(".").pop()?.toLowerCase() ?? "";
    const folder = ext === "glb" ? "models" : ext === "wav" || ext === "mp3" || ext === "ogg" ? "audio" : "images";
    try {
      const entry = await desktop.importAssetToUserLibrary({
        sourcePath: picked.path,
        targetRelPath: `${folder}/${baseName}`,
        tags: [folder],
        attribution: { license: "Creator Imported (Local)" },
      });
      if (!isCurrent()) return;
      shell.showToast(`已收录到跨项目资产库：${entry.path}`);
      void handleRefreshAssetLibrary();
    } catch (err) {
      if (isCurrent()) shell.showToast(`入库失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function selectVisualCategory(): void {
    localState.assetsCategory = "visual";
  }

  return {
    selectVisualCategory,
    refreshOpenSlotDrawer,
    invalidateImageCandidates,
    syncArtBibleSnapshot,
    resetWorkspaceAssets,
    applyAssetsCategoryFilter,
    bindEvents,
    closeAssetLightbox,
    handleAdoptInlineGeneratedImage,
    holdArtBibleForSnapshot,
    initializeViewers,
    isVisualSlotKind,
    openAssetLightbox,
    openInspectionLightbox,
    refreshWorkspaceMediaSection,
    renderArtBibleCard,
    renderAssetsPanel,
    renderMediaCapabilitiesUi,
    resetWorkspaceMedia,
  };
}
