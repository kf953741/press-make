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
  WorkbenchMediaJobReadyNotice,
  WorkspaceFileEntry,
  WorkspaceMediaAssetPreview,
  WorkshopAssetWriteRequest,
  WorkshopAssetWriteResult,
} from "./types.js";
import {
  appendPromptToComposerDraft,
  buildAudioToChatPrompt,
  buildEquip3dModelPrompt,
  buildUniqueMediaAssetPath,
  computeWaveformPeaks,
  decodeBase64DataUrlToArrayBuffer,
  extractMediaTaskProgressPct,
  formatAudioStudioDisplayName,
  formatStudio3dDisplayName,
  formatWaveformTimecode,
  isProceduralStudio3dPath,
  parseAvoidListInput,
  parseHexPaletteInput,
  readMediaTaskQueue,
  refreshArtBibleDraft,
  removeMediaTask,
  resolveDefaultAssetsCategory,
  upsertMediaTask,
  writeMediaTaskQueue,
  PROP_3D_STUDIO_PRESETS,
  SFX_STUDIO_PRESETS,
  type ArtBibleDraft,
  type AssetsWorkshopCategory,
  type PersistedMediaTask,
} from "./workshop-helpers.js";

interface SlotImageDraft {
  prompt: string;
  useReference: boolean;
  model: string;
  candidate?: { id: string; dataUrl: string; casVersion: number };
  error?: string;
  busyAction?: "preview" | "adopt";
}

interface Studio3dActiveModel {
  key: string;
  title: string;
  relPath?: string;
  slotId?: string;
  glbDataUrl: string;
  bytes?: number;
  promptHint?: string;
  operationId?: string;
  metaFallback?: string;
  isUnsavedProcedural?: boolean;
}

interface AudioStageItem {
  key: string;
  title: string;
  relPath?: string;
  dataUrl: string;
  meta: string;
  bytes?: number;
  durationSec?: number;
  sourceKind: "workspace" | "sfx" | "ai-audio" | "tts";
}

type AssetsWorkshopContext = Pick<WorkbenchAppContext,
  "desktop" | "dom" | "preview" | "projects" | "revisions" | "settings" | "shell" | "stage"
  | "state" | "stream" | "tuning" | "turns" | "uiMode"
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
    prop3dLastPreview: null as { title: string; meta: string; glbDataUrl: string; bytes?: number } | null,
    ai3dLastPreview: null as { title: string; meta: string; glbDataUrl: string; bytes: number; prompt: string; operationId: string; providerLabel?: string } | null,
    assetsCategory: "visual" as AssetsWorkshopCategory,
    assetsCategoryProjectSessionId: null as string | null,
    studio3dMode: "ai" as "ai" | "procedural",
    audioStudioMode: "sfx" as "sfx" | "ai-audio" | "tts",
    workspaceHasGlb: null as boolean | null,
    workspaceGlbFiles: [] as WorkspaceFileEntry[],
    workspaceAudioFiles: [] as WorkspaceFileEntry[],
    studio3dSelectedKey: null as string | null,
    studio3dActiveModel: null as Studio3dActiveModel | null,
    studio3dLoadSeq: 0,
    audioStageSelectedKey: null as string | null,
    audioStageItem: null as AudioStageItem | null,
    audioStageLoadSeq: 0,
    sfxLastPreview: null as AudioStageItem | null,
    aiAudioLastPreview: null as AudioStageItem | null,
    ttsLastPreview: null as AudioStageItem | null,
    prop3dPathManuallyEdited: false,
    sfxPathManuallyEdited: false,
    ttsPathManuallyEdited: false,
    libraryLoadedForSessionId: null as string | null,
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
    mediaNotices: new Map<MediaOperationKind, WorkbenchMediaJobReadyNotice>(),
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
    const inlineCanvas = document.getElementById("studio3d-inline-canvas") as HTMLCanvasElement | null;
    if (inlineCanvas) {
      inlineGlbViewer = new AdaptiveGlbViewer(inlineCanvas, {
        onRendererChange: () => {
          syncInlineGlbCanvasClass();
        },
        onSceneLoaded: (scene) => {
          syncInlineGlbCanvasClass();
          const active = localState.studio3dActiveModel;
          const telemetryEl = document.getElementById("studio3d-telemetry");
          const emptyEl = document.getElementById("studio3d-viewport-empty");
          emptyEl?.classList.add("hidden");
          const texPart = scene.textureCount > 0 ? "PBR 贴图" : `${scene.materialCount} 材质`;
          const animPart = scene.animations.length > 0 ? ` · ${scene.animations.length} 动画` : "";
          const sizePart = active?.bytes !== undefined ? ` · ${formatBytes(active.bytes)}` : "";
          const statsLine = `${scene.totalTriangles.toLocaleString("zh-CN")} 面 · ${texPart}${animPart}${sizePart}`;
          if (telemetryEl) {
            telemetryEl.replaceChildren();
            const statsSpan = document.createElement("span");
            statsSpan.textContent = statsLine;
            telemetryEl.appendChild(statsSpan);
            if (scene.totalTriangles > 0) {
              const pill = document.createElement("span");
              pill.className = "studio3d-telemetry-pill";
              pill.textContent = "减面优化";
              pill.title = scene.totalTriangles <= 12000
                ? "面数已处于实时游戏推荐预算内"
                : "面数较高，可在下方调低面数预算优化实时帧率";
              telemetryEl.appendChild(pill);
            }
          }
          syncStudio3dViewportControls();
        },
        onError: (err) => {
          const telemetryEl = document.getElementById("studio3d-telemetry");
          const emptyEl = document.getElementById("studio3d-viewport-empty");
          const emptyTitle = document.getElementById("studio3d-empty-title");
          const emptySub = document.getElementById("studio3d-empty-sub");
          const reason = err instanceof GlbViewerBudgetError ? "模型超出交互预览预算" : "暂时无法渲染 3D 预览";
          if (telemetryEl) telemetryEl.textContent = `${reason}（${err.message}）`;
          if (emptyTitle) emptyTitle.textContent = reason;
          if (emptySub) emptySub.textContent = err.message;
          emptyEl?.classList.remove("hidden");
          inlineCanvas.classList.add("hidden");
          inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
          syncStudio3dViewportControls();
        },
      });
      const wrap = document.getElementById("studio3d-viewport-canvas-wrap");
      if (wrap && typeof ResizeObserver !== "undefined") {
        inlineGlbResizeObserver = new ResizeObserver(() => {
          inlineGlbViewer?.resize();
        });
        inlineGlbResizeObserver.observe(wrap);
      }
    }
    const audioCanvasWrap = document.getElementById("audio-waveform-canvas-wrap");
    if (audioCanvasWrap && typeof ResizeObserver !== "undefined") {
      audioWaveformResizeObserver = new ResizeObserver(() => {
        drawAudioWaveform();
      });
      audioWaveformResizeObserver.observe(audioCanvasWrap);
    }
    if (typeof MutationObserver !== "undefined") {
      audioThemeObserver = new MutationObserver(() => {
        drawAudioWaveform();
      });
      audioThemeObserver.observe(dom.appWindow, { attributes: true, attributeFilter: ["data-theme"] });
    }
    populateTtsModelAndVoiceSelects();
    renderProceduralSfxStudio();
    renderProcedural3DStudio();
    applyStudio3dDockMode();
    applyAudioStudioMode();
    syncAudioStageControls();
  }

  let spritePlayer: SpriteSheetPlayer | null = null;

  let glbViewer: AdaptiveGlbViewer | null = null;

  let inlineGlbViewer: AdaptiveGlbViewer | null = null;

  let inlineGlbResizeObserver: ResizeObserver | null = null;

  let lightboxImageLoad: AbortController | null = null;

  let audioWaveformCtx: AudioContext | null = null;
  let audioWaveformBuffer: AudioBuffer | null = null;
  let audioWaveformPeaks: number[] = [];
  let audioWaveformPlaying = false;
  let audioWaveformLoop = false;
  let audioWaveformOffsetSec = 0;
  let audioWaveformStartedAt = 0;
  let audioWaveformSource: AudioBufferSourceNode | null = null;
  let audioWaveformRaf: number | null = null;
  let audioWaveformDecodeFailed = false;
  let audioWaveformScrubbing = false;
  let audioWaveformResizeObserver: ResizeObserver | null = null;
  let audioThemeObserver: MutationObserver | null = null;

  function isDeveloperMode(): boolean {
    return context.uiMode
      ? context.uiMode.isDeveloperMode()
      : document.documentElement.dataset.uiMode === "developer";
  }

  function collectExistingWorkspacePaths(): Set<string> {
    const out = new Set<string>();
    for (const f of localState.workspaceGlbFiles) out.add(f.path.replace(/^\.?\//, ""));
    for (const f of localState.workspaceAudioFiles) out.add(f.path.replace(/^\.?\//, ""));
    for (const f of localState.workspaceImages) out.add(f.path.replace(/^\.?\//, ""));
    for (const slot of projectState.snapshot?.assetsManifest?.slots ?? []) {
      out.add(slot.adoptedPath.replace(/^\.?\//, ""));
    }
    return out;
  }

  function syncInlineGlbCanvasClass(): void {
    const webglCanvas = inlineGlbViewer?.getWebGlCanvas();
    if (webglCanvas) {
      webglCanvas.classList.add("studio3d-inline-canvas");
    }
  }

  function syncStudio3dViewportControls(): void {
    const active = localState.studio3dActiveModel;
    const hasModel = Boolean(active && active.glbDataUrl);
    const btnSolid = document.getElementById("btn-studio3d-solid") as HTMLButtonElement | null;
    const btnWire = document.getElementById("btn-studio3d-wire") as HTMLButtonElement | null;
    const btnSpin = document.getElementById("btn-studio3d-spin") as HTMLButtonElement | null;
    const btnFullscreen = document.getElementById("btn-studio3d-fullscreen") as HTMLButtonElement | null;
    const btnEquip = document.getElementById("btn-studio3d-equip") as HTMLButtonElement | null;
    const btnReplace = document.getElementById("btn-studio3d-replace-local") as HTMLButtonElement | null;
    const snap = projectState.snapshot;
    const isWire = Boolean(inlineGlbViewer?.getWireframe());
    if (btnSolid) {
      btnSolid.disabled = !hasModel;
      btnSolid.classList.toggle("active", !isWire);
      btnSolid.setAttribute("aria-pressed", String(!isWire));
    }
    if (btnWire) {
      btnWire.disabled = !hasModel;
      btnWire.classList.toggle("active", isWire);
      btnWire.setAttribute("aria-pressed", String(isWire));
    }
    if (btnSpin) {
      btnSpin.disabled = !hasModel;
      btnSpin.classList.toggle("active", Boolean(inlineGlbViewer?.getAutoSpin()));
    }
    if (btnFullscreen) btnFullscreen.disabled = !hasModel;
    if (btnEquip) {
      btnEquip.disabled = !hasModel || !snap;
      btnEquip.textContent = "添加到对话";
      btnEquip.title = active?.slotId
        ? `将槽位「${active.title}」的替换说明添加到 AI 对话输入框`
        : "将此 3D 模型路径与说明添加到 AI 对话输入框";
    }
    if (btnReplace) {
      const canShowReplace = Boolean(active?.slotId && desktop.pickLocalAssetFile);
      btnReplace.classList.toggle("hidden", !canShowReplace);
      btnReplace.disabled =
        !canShowReplace ||
        !snap ||
        snap.pointers.previewRev === null ||
        snap.needsRepair ||
        shell.isAnyWriteRunning() ||
        Boolean(stage.getAbState()?.active) ||
        shell.isSyncPendingSnapshot(snap);
    }
  }

  function clearInlineStudio3dViewport(emptyTitle?: string, emptySub?: string): void {
    localState.studio3dLoadSeq++;
    localState.studio3dActiveModel = null;
    inlineGlbViewer?.clear();
    const inlineCanvas = document.getElementById("studio3d-inline-canvas");
    inlineCanvas?.classList.add("hidden");
    inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    const emptyTitleEl = document.getElementById("studio3d-empty-title");
    const emptySubEl = document.getElementById("studio3d-empty-sub");
    if (titleEl) titleEl.textContent = "3D 模型预览台";
    if (telemetryEl) telemetryEl.textContent = "选择左侧模型或在下方生成，即时 360° 预览材质与结构";
    if (emptyTitleEl) emptyTitleEl.textContent = emptyTitle ?? "360° WebGL PBR 实时预览台";
    if (emptySubEl) emptySubEl.textContent = emptySub ?? "点击左侧模型立即旋转检视，或在下方输入描述 / 选择预设生成新 3D 模型";
    emptyEl?.classList.remove("hidden");
    syncStudio3dViewportControls();
  }

  function loadModelIntoInlineViewport(model: Studio3dActiveModel): void {
    localState.studio3dSelectedKey = model.key;
    localState.studio3dActiveModel = model;
    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    const inlineCanvas = document.getElementById("studio3d-inline-canvas");
    if (titleEl) titleEl.textContent = model.title;
    if (telemetryEl) telemetryEl.textContent = model.metaFallback ?? "正在加载 WebGL PBR 预览…";
    emptyEl?.classList.add("hidden");
    inlineCanvas?.classList.remove("hidden");
    renderStudio3dShelf();
    syncStudio3dViewportControls();
    if (inlineGlbViewer) {
      void inlineGlbViewer.loadGlbDataUrl(model.glbDataUrl).then(() => {
        syncInlineGlbCanvasClass();
        inlineGlbViewer?.resize();
      });
    }
  }

  async function selectWorkspaceGlbFile(file: WorkspaceFileEntry): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) return;
    const key = `file:${file.path}`;
    localState.studio3dSelectedKey = key;
    renderStudio3dShelf();

    const slotLabelByPath = new Map(
      (snap.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );
    const matchingModels = (snap.assetsManifest?.slots ?? []).filter(
      (s) => s.kind === "model3d" && s.adoptedPath.replace(/^\.?\//, "") === file.path.replace(/^\.?\//, ""),
    );
    const slotId = matchingModels.length === 1 ? matchingModels[0]!.slotId : undefined;
    const fileName = file.path.split("/").pop() ?? file.path;
    const friendlyLabel = slotLabelByPath.get(file.path.replace(/^\.?\//, ""));
    const displayTitle = formatStudio3dDisplayName(file.path, friendlyLabel);

    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    const emptyTitleEl = document.getElementById("studio3d-empty-title");
    const emptySubEl = document.getElementById("studio3d-empty-sub");
    if (titleEl) {
      titleEl.textContent = displayTitle;
      titleEl.title = file.path;
    }
    if (telemetryEl) telemetryEl.textContent = `正在加载 ${file.path}（${formatBytes(file.bytes)}）…`;

    const loadSeq = ++localState.studio3dLoadSeq;
    const cacheKey = mediaCacheKey(snap, file.path);
    const cached = localState.mediaPreviewCache.get(cacheKey);
    const applyPayload = (payload: WorkspaceMediaAssetPreview) => {
      if (loadSeq !== localState.studio3dLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) return;
      if (!payload.dataUrl) {
        if (titleEl) {
          titleEl.textContent = displayTitle;
          titleEl.title = file.path;
        }
        if (telemetryEl) {
          telemetryEl.replaceChildren();
          const metaText = document.createElement("span");
          metaText.textContent = `${formatBytes(file.bytes)} · PBR 贴图`;
          const pill = document.createElement("span");
          pill.className = "studio3d-telemetry-pill";
          pill.textContent = "减面优化";
          telemetryEl.append(metaText, pill);
        }
        if (emptyTitleEl) emptyTitleEl.textContent = displayTitle;
        if (emptySubEl) emptySubEl.textContent = `${formatBytes(file.bytes)} · 360° 实时检视准备中`;
        emptyEl?.classList.remove("hidden");
        localState.studio3dActiveModel = {
          key,
          title: displayTitle,
          relPath: file.path,
          ...(slotId ? { slotId } : {}),
          glbDataUrl: "",
          bytes: file.bytes,
        };
        const btnEquip = document.getElementById("btn-studio3d-equip") as HTMLButtonElement | null;
        if (btnEquip) {
          btnEquip.disabled = false;
          btnEquip.textContent = slotId ? `替换槽位：${friendlyLabel ?? displayTitle}` : "添加到对话";
        }
        return;
      }
      const fallbackParts = [
        payload.glb ? `${payload.glb.triangleCount.toLocaleString("zh-CN")} 面` : null,
        payload.glb ? `${payload.glb.materialCount} 材质` : null,
        formatBytes(payload.bytes),
      ].filter(Boolean);
      loadModelIntoInlineViewport({
        key,
        title: displayTitle,
        relPath: file.path,
        ...(slotId ? { slotId } : {}),
        glbDataUrl: payload.dataUrl,
        bytes: payload.bytes,
        metaFallback: fallbackParts.join(" · "),
      });
    };

    if (cached) {
      applyPayload(cached);
      return;
    }

    if (emptyTitleEl) emptyTitleEl.textContent = `正在加载 ${fileName}…`;
    if (emptySubEl) emptySubEl.textContent = formatBytes(file.bytes);
    emptyEl?.classList.remove("hidden");

    try {
      const payload = await desktop.readWorkspaceMediaAsset({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        relPath: file.path,
      });
      if (loadSeq !== localState.studio3dLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) return;
      localState.mediaPreviewCache.set(cacheKey, payload);
      applyPayload(payload);
    } catch (err) {
      if (loadSeq !== localState.studio3dLoadSeq) return;
      clearInlineStudio3dViewport("加载 3D 模型失败", err instanceof Error ? err.message : String(err));
    }
  }

  function createStudio3dThumbIcon(variant: "mesh" | "procedural" | "pending" | "ready"): HTMLSpanElement {
    const box = document.createElement("span");
    box.className = `studio3d-shelf-thumb${variant === "pending" ? " is-pending" : variant === "ready" ? " is-ready" : variant === "procedural" ? " is-procedural" : ""}`;
    box.setAttribute("aria-hidden", "true");
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "22");
    svg.setAttribute("height", "22");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    if (variant === "pending") {
      const outer = document.createElementNS(ns, "circle");
      outer.setAttribute("cx", "12");
      outer.setAttribute("cy", "12");
      outer.setAttribute("r", "8.5");
      outer.setAttribute("stroke", "currentColor");
      outer.setAttribute("stroke-opacity", "0.22");
      outer.setAttribute("stroke-width", "1.8");
      const arc = document.createElementNS(ns, "path");
      arc.setAttribute("d", "M12 3.5a8.5 8.5 0 0 1 7.8 5.2");
      arc.setAttribute("stroke", "currentColor");
      arc.setAttribute("stroke-width", "1.8");
      arc.setAttribute("stroke-linecap", "round");
      const cube = document.createElementNS(ns, "path");
      cube.setAttribute("d", "M12 7.8l4 2.2v4.4l-4 2.2-4-2.2V10l4-2.2z");
      cube.setAttribute("stroke", "currentColor");
      cube.setAttribute("stroke-opacity", "0.72");
      cube.setAttribute("stroke-width", "1.3");
      cube.setAttribute("stroke-linejoin", "round");
      svg.append(outer, arc, cube);
    } else if (variant === "procedural") {
      const top = document.createElementNS(ns, "path");
      top.setAttribute("d", "M12 3.2L19.2 7.5 12 11.8 4.8 7.5 12 3.2z");
      top.setAttribute("fill", "currentColor");
      top.setAttribute("fill-opacity", "0.12");
      const body = document.createElementNS(ns, "path");
      body.setAttribute("d", "M12 3.2L19.2 7.5v9L12 20.8l-7.2-4.3v-9L12 3.2z");
      body.setAttribute("stroke", "currentColor");
      body.setAttribute("stroke-opacity", "0.82");
      body.setAttribute("stroke-width", "1.4");
      body.setAttribute("stroke-linejoin", "round");
      const edges = document.createElementNS(ns, "path");
      edges.setAttribute("d", "M12 11.8v9M12 11.8L4.8 7.5M12 11.8l7.2-4.3");
      edges.setAttribute("stroke", "currentColor");
      edges.setAttribute("stroke-width", "1.2");
      edges.setAttribute("stroke-opacity", "0.52");
      svg.append(top, body, edges);
    } else {
      const top = document.createElementNS(ns, "path");
      top.setAttribute("d", "M12 3.4L19.4 7.6 12 11.8 4.6 7.6 12 3.4z");
      top.setAttribute("fill", variant === "ready" ? "rgba(52,211,153,0.22)" : "currentColor");
      if (variant !== "ready") top.setAttribute("fill-opacity", "0.14");
      const left = document.createElementNS(ns, "path");
      left.setAttribute("d", "M4.6 7.6L12 11.8v8.6l-7.4-4.2V7.6z");
      left.setAttribute("fill", variant === "ready" ? "rgba(52,211,153,0.12)" : "currentColor");
      if (variant !== "ready") left.setAttribute("fill-opacity", "0.07");
      const right = document.createElementNS(ns, "path");
      right.setAttribute("d", "M19.4 7.6L12 11.8v8.6l7.4-4.2V7.6z");
      right.setAttribute("fill", "currentColor");
      right.setAttribute("fill-opacity", "0.03");
      const stroke = document.createElementNS(ns, "path");
      stroke.setAttribute("d", "M12 3.4L19.4 7.6v8.6L12 20.4l-7.4-4.2V7.6L12 3.4zM12 11.8v8.6M12 11.8L4.6 7.6M12 11.8l7.4-4.2");
      stroke.setAttribute("stroke", variant === "ready" ? "#34d399" : "currentColor");
      if (variant !== "ready") stroke.setAttribute("stroke-opacity", "0.86");
      stroke.setAttribute("stroke-width", "1.35");
      stroke.setAttribute("stroke-linejoin", "round");
      svg.append(top, left, right, stroke);
    }
    box.appendChild(svg);
    return box;
  }

  function createStudio3dShelfCard(params: {
    title: string;
    subtitle: string;
    tooltip: string;
    active: boolean;
    variant: "mesh" | "procedural" | "pending" | "ready";
    relPath?: string;
    progressPct?: number | null;
    onClick: () => void;
  }): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `studio3d-shelf-item${params.active ? " active" : ""}${params.variant === "pending" ? " is-generating" : ""}`;
    btn.title = params.tooltip;
    if (params.relPath) btn.dataset.relPath = params.relPath;

    const thumb = createStudio3dThumbIcon(params.variant);
    const metaWrap = document.createElement("div");
    metaWrap.className = "studio3d-shelf-meta";
    metaWrap.style.minWidth = "0";
    metaWrap.style.flex = "1";
    metaWrap.style.display = "flex";
    metaWrap.style.flexDirection = "column";
    metaWrap.style.gap = "3px";

    const name = document.createElement("span");
    name.className = "studio3d-shelf-name";
    name.style.overflow = "hidden";
    name.style.textOverflow = "ellipsis";
    name.style.whiteSpace = "nowrap";
    name.textContent = params.title;

    const sub = document.createElement("span");
    sub.className = "studio3d-shelf-sub agent-muted";
    sub.style.overflow = "hidden";
    sub.style.textOverflow = "ellipsis";
    sub.style.whiteSpace = "nowrap";
    sub.style.fontSize = "11.5px";
    sub.textContent = params.subtitle;

    metaWrap.append(name, sub);
    if (params.variant === "pending") {
      const track = document.createElement("div");
      track.className = "studio3d-shelf-progress";
      const hasRealPct = params.progressPct !== null && params.progressPct !== undefined;
      const fill = document.createElement("div");
      fill.className = `studio3d-shelf-progress-fill${hasRealPct ? "" : " is-indeterminate"}`;
      if (hasRealPct) {
        fill.style.width = `${Math.max(4, Math.min(100, params.progressPct!))}%`;
      }
      track.appendChild(fill);
      metaWrap.appendChild(track);
    }
    btn.append(thumb, metaWrap);
    btn.addEventListener("click", params.onClick);
    return btn;
  }

  function renderStudio3dShelf(): void {
    const list = document.getElementById("studio3d-shelf-list");
    const countEl = document.getElementById("studio3d-shelf-count");
    const newBtn = document.getElementById("btn-studio3d-new");
    if (!list) return;
    list.replaceChildren();
    const snap = projectState.snapshot;
    const glbFiles = localState.workspaceGlbFiles;
    const activeTasks = snap
      ? readProjectMediaTasks(snap.project.projectId).filter(
          (t) => t.kind === "model3d" && (t.status === "pending" || t.status === "ready"),
        )
      : [];
    const totalCount =
      glbFiles.length +
      activeTasks.length +
      (localState.ai3dLastPreview ? 1 : 0) +
      (localState.prop3dLastPreview ? 1 : 0);
    if (countEl) countEl.textContent = totalCount > 0 ? String(totalCount) : "";
    newBtn?.classList.toggle("active", localState.studio3dSelectedKey === "__new__");

    const slotLabelByPath = new Map(
      (snap?.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );

    if (localState.ai3dLastPreview) {
      const preview = localState.ai3dLastPreview;
      const displayName = preview.prompt.slice(0, 18) || "AI 3D 预览";
      const providerTag = preview.providerLabel ? `${preview.providerLabel} · PBR` : `AI 3D · ${formatBytes(preview.bytes)}`;
      list.appendChild(
        createStudio3dShelfCard({
          title: displayName,
          subtitle: providerTag,
          tooltip: `${preview.title} (${formatBytes(preview.bytes)})`,
          active: localState.studio3dSelectedKey === "mem:ai3d",
          variant: "mesh",
          onClick: () => {
            loadModelIntoInlineViewport({
              key: "mem:ai3d",
              title: displayName,
              glbDataUrl: preview.glbDataUrl,
              bytes: preview.bytes,
              promptHint: preview.prompt,
              operationId: preview.operationId,
              metaFallback: preview.meta,
            });
          },
        }),
      );
    }

    if (localState.prop3dLastPreview) {
      const preview = localState.prop3dLastPreview;
      const displayName = preview.title.replace(/^🧊\s*/, "").replace(/\s*\([^)]*\.glb\)$/i, "").trim() || "程序化 3D";
      list.appendChild(
        createStudio3dShelfCard({
          title: displayName,
          subtitle: "内置低模 · 免费",
          tooltip: preview.title,
          active: localState.studio3dSelectedKey === "mem:prop3d",
          variant: "procedural",
          onClick: () => {
            loadModelIntoInlineViewport({
              key: "mem:prop3d",
              title: displayName,
              glbDataUrl: preview.glbDataUrl,
              ...(preview.bytes !== undefined ? { bytes: preview.bytes } : {}),
              metaFallback: preview.meta,
              isUnsavedProcedural: true,
            });
          },
        }),
      );
    }

    for (const file of glbFiles) {
      const key = `file:${file.path}`;
      const friendlyLabel = slotLabelByPath.get(file.path.replace(/^\.?\//, ""));
      const displayName = formatStudio3dDisplayName(file.path, friendlyLabel);
      const isProcedural = isProceduralStudio3dPath(file.path);
      const lowerPath = file.path.toLowerCase();
      const providerTag = lowerPath.includes("voxa")
        ? "Voxa3D · PBR"
        : lowerPath.includes("tripo")
          ? "Tripo 3D · PBR"
          : lowerPath.includes("meshy")
            ? "Meshy 3D · PBR"
            : `PBR 模型 · ${formatBytes(file.bytes)}`;
      const subtitle = isProcedural ? "内置低模 · 免费" : providerTag;
      list.appendChild(
        createStudio3dShelfCard({
          title: displayName,
          subtitle,
          tooltip: file.path,
          active: localState.studio3dSelectedKey === key,
          variant: isProcedural ? "procedural" : "mesh",
          relPath: file.path,
          onClick: () => {
            void selectWorkspaceGlbFile(file);
          },
        }),
      );
    }

    for (const task of activeTasks.slice(0, 4)) {
      const pct = extractMediaTaskProgressPct(task.detail, task.progressPct);
      const isReady = task.status === "ready";
      const subtitle = isReady
        ? "已就绪 · 点击预览"
        : pct !== null
          ? `生成中 ${pct}%`
          : "生成中…";
      list.appendChild(
        createStudio3dShelfCard({
          title: task.label,
          subtitle,
          tooltip: `${task.label} (${task.operationId})`,
          active: false,
          variant: isReady ? "ready" : "pending",
          progressPct: pct,
          onClick: () => {
            if (localState.ai3dBusy) return;
            if (task.assetProfile) dom.ai3dProfileSelect.value = task.assetProfile;
            dom.ai3dOperationId.value = task.operationId;
            void handleAi3d(true, task.label);
          },
        }),
      );
    }

    if (totalCount === 0) {
      const empty = document.createElement("div");
      empty.className = "agent-muted";
      empty.style.padding = "10px 8px";
      empty.style.fontSize = "11.5px";
      empty.textContent = snap ? "当前项目暂无 .glb 模型，可在下方生成" : "打开项目后自动扫描 .glb 模型";
      list.appendChild(empty);
    }
  }

  function applyStudio3dDockMode(): void {
    const mode = localState.studio3dMode;
    const tabs = document.getElementById("studio3d-mode-tabs");
    if (tabs) {
      for (const btn of tabs.querySelectorAll<HTMLButtonElement>("[data-studio3d-mode]")) {
        const active = btn.dataset.studio3dMode === mode;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", String(active));
      }
    }
    dom.assetsAi3dSection.classList.toggle("hidden", mode !== "ai");
    dom.assets3dSection.classList.toggle("hidden", mode !== "procedural");
  }

  function applyAudioStudioMode(): void {
    const mode = localState.audioStudioMode;
    const tabs = document.getElementById("audio-studio-subtabs");
    if (tabs) {
      for (const btn of tabs.querySelectorAll<HTMLButtonElement>("[data-audio-mode]")) {
        const active = btn.dataset.audioMode === mode;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", String(active));
      }
    }
    if (localState.assetsCategory === "audio") {
      dom.assetsSfxSection.classList.toggle("hidden", mode !== "sfx");
      dom.assetsAiAudioSection.classList.toggle("hidden", mode !== "ai-audio");
      dom.assetsTtsSection.classList.toggle("hidden", mode !== "tts");
    }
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

  function populateComposerWith3dModel(params: {
    relPath?: string;
    label?: string;
    promptHint?: string;
    operationId?: string;
  }): void {
    const instruction = buildEquip3dModelPrompt(params);
    insertInstructionIntoComposer(instruction, params.relPath);
    const targetName = params.relPath?.split("/").pop() ?? params.label ?? "3D 模型";
    shell.showToast(`已将「${targetName}」添加到对话栏，点击发送即可接入游戏`, 3200);
  }

  function getAudioStageCurrentTime(): number {
    if (!audioWaveformBuffer) return 0;
    const dur = audioWaveformBuffer.duration;
    if (!audioWaveformPlaying || !audioWaveformCtx) {
      return Math.max(0, Math.min(dur, audioWaveformOffsetSec));
    }
    const elapsed = Math.max(0, audioWaveformCtx.currentTime - audioWaveformStartedAt);
    const raw = audioWaveformOffsetSec + elapsed;
    if (audioWaveformLoop && dur > 0) return raw % dur;
    return Math.min(dur, raw);
  }

  function stopAudioStagePlayback(resetPos = false): void {
    if (audioWaveformRaf !== null) {
      cancelAnimationFrame(audioWaveformRaf);
      audioWaveformRaf = null;
    }
    const currentTime = resetPos ? 0 : getAudioStageCurrentTime();
    if (audioWaveformSource) {
      audioWaveformSource.onended = null;
      try {
        audioWaveformSource.stop();
      } catch {
        // Ignore already stopped source nodes.
      }
      try {
        audioWaveformSource.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      audioWaveformSource = null;
    }
    audioWaveformPlaying = false;
    audioWaveformOffsetSec = resetPos ? 0 : currentTime;
    const fallbackAudio = document.getElementById("audio-stage-fallback-audio") as HTMLAudioElement | null;
    if (fallbackAudio && !fallbackAudio.paused) {
      fallbackAudio.pause();
      if (resetPos) fallbackAudio.currentTime = 0;
    }
    syncAudioStageControls();
    drawAudioWaveform();
  }

  function syncAudioStageControls(): void {
    const item = localState.audioStageItem;
    const snap = projectState.snapshot;
    const hasDecoded = Boolean(audioWaveformBuffer);
    const playBtn = document.getElementById("btn-audio-wave-play") as HTMLButtonElement | null;
    const loopBtn = document.getElementById("btn-audio-wave-loop") as HTMLButtonElement | null;
    const timeEl = document.getElementById("audio-wave-time");
    const toChatBtn = document.getElementById("btn-audio-stage-to-chat") as HTMLButtonElement | null;
    const canvas = document.getElementById("audio-waveform-canvas");

    if (canvas) {
      canvas.classList.toggle("hidden", !hasDecoded);
    }
    if (playBtn) {
      playBtn.disabled = !hasDecoded;
      playBtn.setAttribute("aria-label", audioWaveformPlaying ? "暂停音频" : "播放音频");
      playBtn.classList.toggle("is-playing", audioWaveformPlaying);
      playBtn.querySelector(".icon-play")?.classList.toggle("hidden", audioWaveformPlaying);
      playBtn.querySelector(".icon-pause")?.classList.toggle("hidden", !audioWaveformPlaying);
    }
    if (loopBtn) {
      loopBtn.disabled = !hasDecoded;
      loopBtn.classList.toggle("active", audioWaveformLoop);
      loopBtn.setAttribute("aria-pressed", String(audioWaveformLoop));
    }
    if (timeEl) {
      const total = audioWaveformBuffer?.duration ?? item?.durationSec ?? 0;
      const cur = hasDecoded ? getAudioStageCurrentTime() : 0;
      timeEl.textContent = `${formatWaveformTimecode(cur, total)} / ${formatWaveformTimecode(total, total)}`;
    }
    if (toChatBtn) {
      toChatBtn.disabled = !item || !snap;
      toChatBtn.title = item?.relPath
        ? `将「${item.relPath}」绑定指令添加到 AI 对话输入框`
        : "将此音频绑定指令添加到 AI 对话输入框";
    }
  }

  function drawAudioWaveform(): void {
    const canvas = document.getElementById("audio-waveform-canvas") as HTMLCanvasElement | null;
    if (!canvas || canvas.classList.contains("hidden")) return;
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(160, Math.round(rect.width || 680));
    const cssH = Math.max(64, Math.round(rect.height || 112));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    const isLight = dom.appWindow.dataset.theme === "light";
    const playedColor = isLight ? "#18181b" : "#f4f4f5";
    const unplayedColor = isLight ? "rgba(24, 24, 27, 0.2)" : "rgba(255, 255, 255, 0.22)";
    const baselineColor = isLight ? "rgba(24, 24, 27, 0.08)" : "rgba(255, 255, 255, 0.08)";
    const playheadColor = isLight ? "#18181b" : "#ffffff";

    const midY = cssH / 2;
    ctx.fillStyle = baselineColor;
    ctx.fillRect(0, midY - 0.5, cssW, 1);

    const peaks = audioWaveformPeaks;
    const dur = audioWaveformBuffer?.duration ?? 0;
    const progress = dur > 0 ? Math.max(0, Math.min(1, getAudioStageCurrentTime() / dur)) : 0;
    const playheadX = progress * cssW;

    if (peaks.length > 0) {
      const slotW = cssW / peaks.length;
      const barW = Math.max(2, Math.min(4.5, slotW * 0.54));
      const maxBarHalfH = Math.max(8, midY - 8);
      for (let i = 0; i < peaks.length; i++) {
        const amp = peaks[i] ?? 0.1;
        const barHalfH = Math.max(2, amp * maxBarHalfH);
        const x = i * slotW + (slotW - barW) / 2;
        const barCenter = x + barW / 2;
        ctx.fillStyle = barCenter <= playheadX ? playedColor : unplayedColor;
        const y = midY - barHalfH;
        const h = barHalfH * 2;
        const r = Math.min(barW / 2, h / 2);
        ctx.beginPath();
        if (typeof ctx.roundRect === "function") {
          ctx.roundRect(x, y, barW, h, r);
        } else {
          ctx.rect(x, y, barW, h);
        }
        ctx.fill();
      }
    }

    if (audioWaveformBuffer && (audioWaveformPlaying || progress > 0)) {
      const headX = Math.max(1, Math.min(cssW - 1, playheadX));
      ctx.fillStyle = playheadColor;
      ctx.fillRect(headX - 0.75, 4, 1.5, cssH - 8);
    }
    ctx.restore();
  }

  function tickAudioWaveformLoop(): void {
    audioWaveformRaf = null;
    if (!audioWaveformPlaying || !audioWaveformBuffer) return;
    syncAudioStageControls();
    drawAudioWaveform();
    audioWaveformRaf = requestAnimationFrame(tickAudioWaveformLoop);
  }

  function ensureAudioWaveformContext(): AudioContext | null {
    if (audioWaveformCtx) return audioWaveformCtx;
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      audioWaveformCtx = new Ctor();
      return audioWaveformCtx;
    } catch {
      return null;
    }
  }

  function startAudioStagePlayback(fromOffsetSec?: number): void {
    if (audioWaveformDecodeFailed) {
      const fallbackAudio = document.getElementById("audio-stage-fallback-audio") as HTMLAudioElement | null;
      if (fallbackAudio && fallbackAudio.src) {
        if (fallbackAudio.paused) void fallbackAudio.play().catch(() => {});
        else fallbackAudio.pause();
      }
      return;
    }
    if (!audioWaveformBuffer) return;
    const ctx = ensureAudioWaveformContext();
    if (!ctx) return;
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    if (audioWaveformSource) {
      audioWaveformSource.onended = null;
      try { audioWaveformSource.stop(); } catch {}
      try { audioWaveformSource.disconnect(); } catch {}
      audioWaveformSource = null;
    }
    if (audioWaveformRaf !== null) {
      cancelAnimationFrame(audioWaveformRaf);
      audioWaveformRaf = null;
    }
    const dur = audioWaveformBuffer.duration;
    let offset = fromOffsetSec ?? audioWaveformOffsetSec;
    if (!audioWaveformLoop && offset >= Math.max(0, dur - 0.01)) {
      offset = 0;
    }
    offset = Math.max(0, Math.min(dur, offset));
    const src = ctx.createBufferSource();
    src.buffer = audioWaveformBuffer;
    src.loop = audioWaveformLoop;
    src.connect(ctx.destination);
    audioWaveformSource = src;
    audioWaveformOffsetSec = offset;
    audioWaveformStartedAt = ctx.currentTime;
    audioWaveformPlaying = true;
    src.onended = () => {
      if (audioWaveformSource !== src) return;
      audioWaveformSource = null;
      audioWaveformPlaying = false;
      audioWaveformOffsetSec = 0;
      if (audioWaveformRaf !== null) {
        cancelAnimationFrame(audioWaveformRaf);
        audioWaveformRaf = null;
      }
      syncAudioStageControls();
      drawAudioWaveform();
    };
    try {
      src.start(0, offset);
      syncAudioStageControls();
      drawAudioWaveform();
      audioWaveformRaf = requestAnimationFrame(tickAudioWaveformLoop);
    } catch {
      audioWaveformSource = null;
      audioWaveformPlaying = false;
      syncAudioStageControls();
    }
  }

  function toggleAudioStagePlayback(): void {
    if (audioWaveformPlaying) {
      stopAudioStagePlayback(false);
    } else {
      startAudioStagePlayback();
    }
  }

  function seekAudioStageToNormalized(norm01: number): void {
    if (!audioWaveformBuffer || audioWaveformBuffer.duration <= 0) return;
    const clamped = Math.max(0, Math.min(1, norm01));
    const targetSec = clamped * audioWaveformBuffer.duration;
    if (audioWaveformPlaying) {
      startAudioStagePlayback(targetSec);
    } else {
      audioWaveformOffsetSec = targetSec;
      syncAudioStageControls();
      drawAudioWaveform();
    }
  }

  function clearAudioWaveformStage(emptyTitle?: string, emptySub?: string): void {
    localState.audioStageLoadSeq++;
    stopAudioStagePlayback(true);
    localState.audioStageItem = null;
    audioWaveformBuffer = null;
    audioWaveformPeaks = [];
    audioWaveformDecodeFailed = false;
    const titleEl = document.getElementById("audio-stage-title");
    const metaEl = document.getElementById("audio-stage-meta");
    const emptyEl = document.getElementById("audio-waveform-empty");
    const emptyTitleEl = document.getElementById("audio-waveform-empty-title");
    const emptySubEl = document.getElementById("audio-waveform-empty-sub");
    const fallbackWrap = document.getElementById("audio-waveform-fallback");
    const fallbackAudio = document.getElementById("audio-stage-fallback-audio") as HTMLAudioElement | null;
    if (titleEl) titleEl.textContent = "音频波形预览台";
    if (metaEl) metaEl.textContent = "选择左侧音频或在下方合成、生成，点击波形任意位置跳转试听";
    if (emptyTitleEl) emptyTitleEl.textContent = emptyTitle ?? "Web Audio 波形预览台";
    if (emptySubEl) emptySubEl.textContent = emptySub ?? "点击左侧项目音频，或在下方合成音效、生成 AI 音频与配音";
    emptyEl?.classList.remove("hidden");
    fallbackWrap?.classList.add("hidden");
    if (fallbackAudio) {
      fallbackAudio.pause();
      fallbackAudio.removeAttribute("src");
      fallbackAudio.load();
    }
    syncAudioStageControls();
  }

  async function loadAudioIntoWaveformStage(
    item: AudioStageItem,
    opts?: { autoPlay?: boolean; fallbackAudioEl?: HTMLAudioElement },
  ): Promise<void> {
    stopAudioStagePlayback(true);
    const loadSeq = ++localState.audioStageLoadSeq;
    localState.audioStageSelectedKey = item.key;
    localState.audioStageItem = item;
    audioWaveformBuffer = null;
    audioWaveformPeaks = [];
    audioWaveformDecodeFailed = false;

    const titleEl = document.getElementById("audio-stage-title");
    const metaEl = document.getElementById("audio-stage-meta");
    const emptyEl = document.getElementById("audio-waveform-empty");
    const emptyTitleEl = document.getElementById("audio-waveform-empty-title");
    const emptySubEl = document.getElementById("audio-waveform-empty-sub");
    const fallbackWrap = document.getElementById("audio-waveform-fallback");
    const fallbackAudio = document.getElementById("audio-stage-fallback-audio") as HTMLAudioElement | null;

    if (titleEl) {
      titleEl.textContent = item.title;
      titleEl.title = item.relPath ?? item.title;
    }
    if (metaEl) metaEl.textContent = item.meta;
    fallbackWrap?.classList.add("hidden");
    renderAudioStudioShelf();
    syncAudioStageControls();

    const applyFallback = () => {
      if (loadSeq !== localState.audioStageLoadSeq) return;
      audioWaveformBuffer = null;
      audioWaveformPeaks = [];
      audioWaveformDecodeFailed = true;
      if (opts?.fallbackAudioEl) {
        opts.fallbackAudioEl.classList.remove("hidden");
        if (opts.autoPlay) {
          void opts.fallbackAudioEl.play().catch(() => {});
        }
      }
      if (fallbackAudio && fallbackWrap) {
        fallbackAudio.src = item.dataUrl;
        fallbackWrap.classList.toggle("hidden", Boolean(opts?.fallbackAudioEl));
      }
      if (emptyTitleEl) emptyTitleEl.textContent = item.title;
      if (emptySubEl) emptySubEl.textContent = "波形解码不可用，已切换至原生播放器试听";
      emptyEl?.classList.remove("hidden");
      syncAudioStageControls();
    };

    const arrayBuffer = decodeBase64DataUrlToArrayBuffer(item.dataUrl);
    const ctx = arrayBuffer ? ensureAudioWaveformContext() : null;
    if (!arrayBuffer || !ctx) {
      applyFallback();
      return;
    }
    try {
      const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
      if (loadSeq !== localState.audioStageLoadSeq) return;
      const chCount = Math.max(1, decoded.numberOfChannels);
      let mono: Float32Array;
      if (chCount === 1) {
        mono = decoded.getChannelData(0);
      } else {
        const left = decoded.getChannelData(0);
        const right = decoded.getChannelData(1);
        mono = new Float32Array(left.length);
        for (let i = 0; i < left.length; i++) {
          mono[i] = (left[i]! + right[i]!) * 0.5;
        }
      }
      audioWaveformBuffer = decoded;
      audioWaveformPeaks = computeWaveformPeaks(mono, 84);
      audioWaveformDecodeFailed = false;
      audioWaveformOffsetSec = 0;
      item.durationSec = decoded.duration;
      emptyEl?.classList.add("hidden");
      fallbackWrap?.classList.add("hidden");
      if (opts?.fallbackAudioEl) {
        opts.fallbackAudioEl.classList.add("hidden");
      }
      if (metaEl) {
        const metaParts = [
          item.relPath ?? null,
          formatAudioDuration(decoded.duration),
          `${decoded.sampleRate}Hz`,
          decoded.numberOfChannels > 1 ? `${decoded.numberOfChannels}ch` : "单声道",
          item.bytes !== undefined ? formatBytes(item.bytes) : null,
        ].filter(Boolean);
        metaEl.textContent = metaParts.join(" · ");
      }
      syncAudioStageControls();
      drawAudioWaveform();
      if (opts?.autoPlay) {
        startAudioStagePlayback(0);
      }
    } catch {
      applyFallback();
    }
  }

  async function selectWorkspaceAudioFile(file: WorkspaceFileEntry): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) return;
    const key = `file:${file.path}`;
    localState.audioStageSelectedKey = key;
    renderAudioStudioShelf();

    const slotLabelByPath = new Map(
      (snap.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );
    const friendlyLabel = slotLabelByPath.get(file.path.replace(/^\.?\//, ""));
    const displayTitle = formatAudioStudioDisplayName(file.path, friendlyLabel);

    const titleEl = document.getElementById("audio-stage-title");
    const metaEl = document.getElementById("audio-stage-meta");
    if (titleEl) {
      titleEl.textContent = displayTitle;
      titleEl.title = file.path;
    }
    if (metaEl) metaEl.textContent = `正在加载 ${file.path}（${formatBytes(file.bytes)}）…`;

    const loadSeq = ++localState.audioStageLoadSeq;
    const cacheKey = mediaCacheKey(snap, file.path);
    const cached = localState.mediaPreviewCache.get(cacheKey);
    const applyPayload = (payload: WorkspaceMediaAssetPreview) => {
      if (loadSeq !== localState.audioStageLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) return;
      if (!payload.dataUrl) {
        clearAudioWaveformStage(displayTitle, `${formatBytes(file.bytes)} · 暂无法读取音频预览`);
        return;
      }
      void loadAudioIntoWaveformStage({
        key,
        title: displayTitle,
        relPath: file.path,
        dataUrl: payload.dataUrl,
        bytes: payload.bytes,
        ...(payload.durationSec !== undefined ? { durationSec: payload.durationSec } : {}),
        meta: [file.path, payload.durationSec !== undefined ? formatAudioDuration(payload.durationSec) : null, formatBytes(payload.bytes)].filter(Boolean).join(" · "),
        sourceKind: "workspace",
      });
    };

    if (cached) {
      applyPayload(cached);
      return;
    }

    try {
      const payload = await desktop.readWorkspaceMediaAsset({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        relPath: file.path,
      });
      if (loadSeq !== localState.audioStageLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) return;
      localState.mediaPreviewCache.set(cacheKey, payload);
      applyPayload(payload);
    } catch (err) {
      if (loadSeq !== localState.audioStageLoadSeq) return;
      clearAudioWaveformStage("加载音频失败", err instanceof Error ? err.message : String(err));
    }
  }

  function createAudioShelfThumbIcon(variant: "audio" | "pending" | "ready"): HTMLSpanElement {
    const box = document.createElement("span");
    box.className = `audio-studio-shelf-thumb${variant === "pending" ? " is-pending" : variant === "ready" ? " is-ready" : ""}`;
    box.setAttribute("aria-hidden", "true");
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "18");
    svg.setAttribute("height", "18");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", variant === "ready" ? "#34d399" : "currentColor");
    svg.setAttribute("stroke-width", "1.7");
    svg.setAttribute("stroke-linecap", "round");
    if (variant === "pending") {
      const circle = document.createElementNS(ns, "circle");
      circle.setAttribute("cx", "12");
      circle.setAttribute("cy", "12");
      circle.setAttribute("r", "8.5");
      circle.setAttribute("stroke-opacity", "0.24");
      const arc = document.createElementNS(ns, "path");
      arc.setAttribute("d", "M12 3.5a8.5 8.5 0 0 1 7.8 5.2");
      svg.append(circle, arc);
    } else {
      const bars = document.createElementNS(ns, "path");
      bars.setAttribute("d", "M4.5 12h0M8 8.5v7M12 5.5v13M16 8.5v7M19.5 12h0");
      svg.appendChild(bars);
    }
    box.appendChild(svg);
    return box;
  }

  function createAudioShelfCard(params: {
    title: string;
    subtitle: string;
    tooltip: string;
    active: boolean;
    variant: "audio" | "pending" | "ready";
    relPath?: string;
    progressPct?: number | null;
    onClick: () => void;
  }): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `audio-studio-shelf-item${params.active ? " active" : ""}${params.variant === "pending" ? " is-generating" : ""}`;
    btn.title = params.tooltip;
    if (params.relPath) btn.dataset.relPath = params.relPath;

    const thumb = createAudioShelfThumbIcon(params.variant);
    const metaWrap = document.createElement("div");
    metaWrap.className = "audio-studio-shelf-meta";
    const name = document.createElement("span");
    name.className = "audio-studio-shelf-name";
    name.textContent = params.title;
    const sub = document.createElement("span");
    sub.className = "audio-studio-shelf-sub agent-muted";
    sub.textContent = params.subtitle;
    metaWrap.append(name, sub);

    if (params.variant === "pending") {
      const track = document.createElement("div");
      track.className = "studio3d-shelf-progress";
      const hasRealPct = params.progressPct !== null && params.progressPct !== undefined;
      const fill = document.createElement("div");
      fill.className = `studio3d-shelf-progress-fill${hasRealPct ? "" : " is-indeterminate"}`;
      if (hasRealPct) {
        fill.style.width = `${Math.max(4, Math.min(100, params.progressPct!))}%`;
      }
      track.appendChild(fill);
      metaWrap.appendChild(track);
    }
    btn.append(thumb, metaWrap);
    btn.addEventListener("click", params.onClick);
    return btn;
  }

  function renderAudioStudioShelf(): void {
    const list = document.getElementById("audio-studio-shelf-list");
    const countEl = document.getElementById("audio-studio-shelf-count");
    const newBtn = document.getElementById("btn-audio-studio-new");
    if (!list) return;
    list.replaceChildren();

    const snap = projectState.snapshot;
    const audioFiles = localState.workspaceAudioFiles;
    const activeTasks = snap
      ? readProjectMediaTasks(snap.project.projectId).filter(
          (t) => (t.kind === "sfx" || t.kind === "music") && (t.status === "pending" || t.status === "ready"),
        )
      : [];
    const memPreviews = [localState.sfxLastPreview, localState.aiAudioLastPreview, localState.ttsLastPreview].filter(
      (item): item is AudioStageItem => Boolean(item),
    );
    const totalCount = audioFiles.length + activeTasks.length + memPreviews.length;
    if (countEl) countEl.textContent = totalCount > 0 ? String(totalCount) : "";
    newBtn?.classList.toggle("active", localState.audioStageSelectedKey === "__new__");

    const slotLabelByPath = new Map(
      (snap?.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );

    for (const mem of memPreviews) {
      const subLabel =
        mem.sourceKind === "sfx" ? "试听草稿 · 未保存" : mem.sourceKind === "tts" ? "AI 配音 · 试听" : "AI 音频 · 试听";
      list.appendChild(
        createAudioShelfCard({
          title: mem.title,
          subtitle: subLabel,
          tooltip: mem.meta,
          active: localState.audioStageSelectedKey === mem.key,
          variant: "audio",
          onClick: () => {
            void loadAudioIntoWaveformStage(mem);
          },
        }),
      );
    }

    for (const file of audioFiles) {
      const key = `file:${file.path}`;
      const friendlyLabel = slotLabelByPath.get(file.path.replace(/^\.?\//, ""));
      const displayName = formatAudioStudioDisplayName(file.path, friendlyLabel);
      const ext = (file.path.split(".").pop() ?? "wav").toUpperCase();
      list.appendChild(
        createAudioShelfCard({
          title: displayName,
          subtitle: `${ext} · ${formatBytes(file.bytes)}`,
          tooltip: file.path,
          active: localState.audioStageSelectedKey === key,
          variant: "audio",
          relPath: file.path,
          onClick: () => {
            void selectWorkspaceAudioFile(file);
          },
        }),
      );
    }

    for (const task of activeTasks.slice(0, 4)) {
      const pct = extractMediaTaskProgressPct(task.detail, task.progressPct);
      const isReady = task.status === "ready";
      const subtitle = isReady
        ? "已就绪 · 点击试听"
        : pct !== null
          ? `生成中 ${pct}%`
          : "生成中…";
      list.appendChild(
        createAudioShelfCard({
          title: task.label,
          subtitle,
          tooltip: `${task.label} (${task.operationId})`,
          active: false,
          variant: isReady ? "ready" : "pending",
          progressPct: pct,
          onClick: () => {
            if (localState.aiAudioBusy) return;
            localState.audioStudioMode = "ai-audio";
            applyAudioStudioMode();
            dom.aiAudioKindSelect.value = task.kind === "music" ? "music" : "sfx";
            dom.aiAudioOperationId.value = task.operationId;
            void handleAiAudio(true, task.label);
          },
        }),
      );
    }

    if (totalCount === 0) {
      const empty = document.createElement("div");
      empty.className = "agent-muted audio-studio-shelf-empty";
      empty.textContent = snap ? "当前项目暂无音频文件，可在下方合成或生成" : "打开项目后自动扫描音频资产";
      list.appendChild(empty);
    }
  }

  function handleAudioStageToChat(): void {
    const item = localState.audioStageItem;
    if (!item || !projectState.snapshot) return;
    const instruction = buildAudioToChatPrompt({
      relPath: item.relPath ?? null,
      label: item.title,
    });
    insertInstructionIntoComposer(instruction, item.relPath ?? null);
    const targetName = item.relPath?.split("/").pop() ?? item.title;
    shell.showToast(`已将「${targetName}」添加到对话栏，点击发送即可绑定到游戏`, 3200);
  }

  async function handleEquipSelected3dModel(): Promise<void> {
    const active = localState.studio3dActiveModel;
    if (!active) return;
    if (active.relPath) {
      populateComposerWith3dModel({ relPath: active.relPath, label: active.title });
      return;
    }
    if (active.isUnsavedProcedural) {
      const savedPath = await handleGenerateProcedural3DProp(true);
      if (savedPath) {
        populateComposerWith3dModel({ relPath: savedPath, label: active.title });
      }
      return;
    }
    populateComposerWith3dModel({
      ...(active.promptHint ? { promptHint: active.promptHint } : {}),
      ...(active.operationId ? { operationId: active.operationId } : {}),
      label: active.title,
    });
  }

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
    const normalizeVoxaProviderName = (providerName: string): string =>
      providerName.replace(/\s*\(MCP\)\s*/gi, "").replace(/^Voxa\s+3D$/i, "Voxa3D").trim();
    const formatShort3dLabel = (providerName: string, displayName: string): string => {
      const shortProv = normalizeVoxaProviderName(providerName);
      const shortDisp = displayName
        .replace(/^高精\s*PBR\s*贴图$/, "高精 PBR")
        .replace(/^低模\s*PBR\s*贴图$/, "低模 PBR")
        .trim();
      return `${shortProv} · ${shortDisp}`;
    };
    const resolved3d = caps.resolvedDefaults.model3d ?? model3dModels[0] ?? null;
    const default3dOpt = document.createElement("option");
    default3dOpt.value = "";
    default3dOpt.textContent = resolved3d
      ? formatShort3dLabel(resolved3d.providerName, resolved3d.displayName)
      : "未配置 3D 服务";
    const model3dOpts: HTMLOptionElement[] = [default3dOpt];
    for (const m of model3dModels) {
      const opt = document.createElement("option");
      opt.value = encodeMediaModelRef({ providerId: m.providerId, modelId: m.modelId });
      opt.textContent = formatShort3dLabel(m.providerName, m.displayName);
      model3dOpts.push(opt);
    }
    dom.ai3dModelSelect.replaceChildren(...model3dOpts);
    dom.ai3dModelSelect.value = localState.ai3dModelOverride;
    syncAi3dPromptLimit();
    dom.ai3dModelSelect.disabled = model3dModels.length === 0 || localState.ai3dBusy;

    if (caps.model3dAvailable && resolved3d) {
      dom.ai3dCapBadge.textContent = `默认 3D · ${normalizeVoxaProviderName(resolved3d.providerName)} / ${resolved3d.displayName}`;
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
    const customPath = isDeveloperMode() && localState.ttsPathManuallyEdited ? dom.ttsOutputPathInput.value.trim() : "";
    const autoPath = buildUniqueMediaAssetPath({
      dir: "assets/audio",
      baseName: voice ? `voice-${voice}` : "voice",
      ext: "wav",
      existingPaths: collectExistingWorkspacePaths(),
    });
    const rawPath = customPath || autoPath;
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
      const ttsDataUrl = `data:${res.tts.mediaType};base64,${res.tts.bytesBase64}`;
      dom.ttsPreviewAudio.src = ttsDataUrl;
      dom.ttsPreviewAudio.classList.remove("hidden");
      const formatBadge = res.tts.mediaType === "audio/mpeg" ? "MP3" : "WAV";
      const ttsMetaText = `${res.tts.provider} · ${res.tts.model} · ${res.tts.voice} · ${formatBadge} · ${formatAudioDuration(res.tts.durationSec)}${res.tts.sampleRate ? ` · ${res.tts.sampleRate}Hz` : ""}${res.outputPath ? ` · ${res.outputPath}` : ""}`;
      dom.ttsPreviewMeta.textContent = ttsMetaText;
      dom.ttsPreviewBox.classList.remove("hidden");
      const ttsStageItem: AudioStageItem = {
        key: adoptIntoProject && res.outputPath ? `file:${res.outputPath}` : "mem:tts",
        title: text.slice(0, 22) || "AI 配音",
        ...(adoptIntoProject && res.outputPath ? { relPath: res.outputPath } : {}),
        dataUrl: ttsDataUrl,
        meta: ttsMetaText,
        ...(res.tts.durationSec !== undefined ? { durationSec: res.tts.durationSec } : {}),
        sourceKind: "tts",
      };
      localState.ttsLastPreview = adoptIntoProject ? null : ttsStageItem;
      void loadAudioIntoWaveformStage(ttsStageItem, { autoPlay: false, fallbackAudioEl: dom.ttsPreviewAudio });

      if (adoptIntoProject) {
        localState.ttsPathManuallyEdited = false;
        dom.ttsOutputPathInput.value = "";
        await context.projects.refreshSnapshot(snap.projectSessionId);
        if (projectState.snapshot?.projectSessionId !== snap.projectSessionId || projectState.projectSwitching) return;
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
          await context.preview.mountPreviewRevision({
            projectSessionId: snap.projectSessionId,
            revision: tr.revision.revision,
            captureFreeze: true,
          });
          if (projectState.snapshot?.projectSessionId === snap.projectSessionId && !projectState.projectSwitching) {
            shell.showToast(`配音已导入项目（v${tr.revision.revision}）`);
          }
        } else if (tr && !tr.committed) {
          shell.showToast(`配音已试听，但导入版本未通过校验：${tr.errorMessage ?? "已保留旧版"}`, 4200);
        } else {
          shell.showToast(`配音已写入 ${res.outputPath ?? outputPath}`);
        }
      } else {
        shell.showToast(`已生成试听音频（${formatAudioDuration(res.tts.durationSec)}）`);
      }
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === snap.projectSessionId && !projectState.projectSwitching) {
        shell.showToast(`AI 配音生成失败：${err instanceof Error ? err.message : String(err)}`, 4200);
      }
    } finally {
      localState.ttsBusy = false;
      if (adoptIntoProject && turnToken && turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        context.turns.drainPromptQueueIfIdle();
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
        if (!localState.sfxPathManuallyEdited) {
          dom.sfxOutputPathInput.placeholder = `自动生成 assets/audio/${preset.id}-<id>.wav`;
        }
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
    const customOut = isDeveloperMode() && localState.sfxPathManuallyEdited ? dom.sfxOutputPathInput.value.trim() : "";
    const autoOut = buildUniqueMediaAssetPath({
      dir: "assets/audio",
      baseName: localState.sfxPreset,
      ext: "wav",
      existingPaths: collectExistingWorkspacePaths(),
    });
    const rawOut = customOut || autoOut;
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
      dom.sfxPreviewAudio.classList.remove("hidden");
      const savedPath = res.committed && !syncPending ? res.outputPath : undefined;
      const sfxMetaText = `${res.preset} · ${formatAudioDuration(res.durationSec)} · ${res.sampleRate}Hz · ${formatBytes(res.bytes)}${savedPath ? ` · ${savedPath}` : "（仅内存试听）"}`;
      dom.sfxPreviewMeta.textContent = sfxMetaText;
      dom.sfxPreviewBox.classList.remove("hidden");
      const activePresetLabel = SFX_STUDIO_PRESETS.find((p) => p.id === res.preset)?.labelZh ?? res.preset;
      const sfxStageItem: AudioStageItem = {
        key: savedPath ? `file:${savedPath}` : "mem:sfx",
        title: activePresetLabel,
        ...(savedPath ? { relPath: savedPath } : {}),
        dataUrl: res.wavDataUrl,
        bytes: res.bytes,
        durationSec: res.durationSec,
        meta: sfxMetaText,
        sourceKind: "sfx",
      };
      localState.sfxLastPreview = savedPath ? null : sfxStageItem;
      void loadAudioIntoWaveformStage(sfxStageItem, { autoPlay: true, fallbackAudioEl: dom.sfxPreviewAudio });

      if (adoptIntoProject) {
        localState.sfxPathManuallyEdited = false;
        dom.sfxOutputPathInput.value = "";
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
        if (!localState.prop3dPathManuallyEdited) {
          dom.prop3dOutputPathInput.placeholder = `自动生成 assets/models/${preset.id}-<id>.glb`;
        }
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
      : "免 API Key 离线生成，点击预览即可在上方 360° 检视；保存时自动生成防覆盖文件名";
  }

  function normalizeHexInput(raw: string, fallback: string): string {
    const cleaned = raw.trim().toUpperCase();
    if (/^#[0-9A-F]{6}$/.test(cleaned)) return cleaned;
    if (/^[0-9A-F]{6}$/.test(cleaned)) return `#${cleaned}`;
    return fallback;
  }

  async function handleGenerateProcedural3DProp(adoptIntoProject: boolean): Promise<string | null> {
    const snap = projectState.snapshot;
    if (!snap) {
      shell.showToast("请先打开或创建一个项目");
      return null;
    }
    if (projectState.projectSwitching || localState.prop3dRequest?.projectSessionId === snap.projectSessionId) return null;
    if (typeof desktop.generateProcedural3DProp !== "function") {
      shell.showToast("当前宿主暂不支持程序化 3D 道具生成");
      return null;
    }
    if (adoptIntoProject && shell.isAnyWriteRunning()) {
      shell.showToast("当前有其他写入任务正在运行，请稍候");
      return null;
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
    const customOut = isDeveloperMode() && localState.prop3dPathManuallyEdited ? dom.prop3dOutputPathInput.value.trim() : "";
    const autoOut = buildUniqueMediaAssetPath({
      dir: "assets/models",
      baseName: localState.prop3dPreset,
      ext: "glb",
      existingPaths: collectExistingWorkspacePaths(),
    });
    const rawOut = customOut || autoOut;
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
      if (!isCurrent()) return null;
      const latest = adoptIntoProject ? await context.projects.refreshSnapshot(origSessionId) : null;
      if (!isCurrent()) return null;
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
      dom.prop3dPreviewBox.classList.toggle("hidden", Boolean(inlineGlbViewer));
      localState.prop3dLastPreview = {
        title: `${presetDesc?.labelZh ?? res.preset} (${res.preset}.glb)`,
        meta: metaText,
        glbDataUrl: res.glbDataUrl,
        bytes: res.bytes,
      };

      if (adoptIntoProject) {
        const finalSavedPath = savedPath ?? res.outputPath ?? outputPath;
        localState.prop3dPathManuallyEdited = false;
        dom.prop3dOutputPathInput.value = "";
        localState.prop3dLastPreview = null;
        localState.studio3dSelectedKey = `file:${finalSavedPath}`;
        resetWorkspaceMedia();
        renderAssetsPanel();
        context.revisions.renderVersionPopover();
        void refreshWorkspaceMediaSection();
        if (res.committed && res.revision) {
          if (syncPending) {
            context.stream.addNote("agent", `3D 道具已随 v${res.revision.revision} 写入账本，重新打开项目可恢复工作区同步。`);
            shell.showToast("3D 模型版本已保存，工作区待恢复同步", 4200);
          } else {
            context.stream.addNote("agent", `已生成程序化 3D 模型并写入 ${finalSavedPath}（保存为 v${res.revision.revision}）。`, {
              subtext: metaText,
            });
            await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
            if (isCurrent()) shell.showToast(`3D 模型已保存为 ${finalSavedPath.split("/").pop()}（v${res.revision.revision}）`);
          }
          return finalSavedPath;
        } else {
          shell.showToast(`3D 模型未通过版本校验：${res.errorMessage ?? "已保留旧版"}`, 4200);
          return null;
        }
      } else {
        loadModelIntoInlineViewport({
          key: "mem:prop3d",
          title: localState.prop3dLastPreview.title,
          glbDataUrl: res.glbDataUrl,
          bytes: res.bytes,
          metaFallback: metaText,
          isUnsavedProcedural: true,
        });
        return null;
      }
    } catch (err) {
      if (isCurrent()) {
        shell.showToast(`程序化 3D 模型生成失败：${err instanceof Error ? err.message : String(err)}`, 4200);
      }
      return null;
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
      clearBtn.style.fontSize = "11px";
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
    const btnBlenderToggle = document.getElementById("btn-studio3d-blender-toggle");
    btnBlenderToggle?.classList.toggle("hidden", !showModel3d);
    dom.assetsVisualSection.classList.toggle("hidden", !showVisual);
    dom.assetsArtBibleSection.classList.toggle("hidden", !showVisual);

    const studio3dShell = document.getElementById("studio3d-shell");
    studio3dShell?.classList.toggle("hidden", !showModel3d);
    if (showModel3d) {
      applyStudio3dDockMode();
      const dockOptions = document.getElementById("studio3d-dock-options");
      if (dockOptions instanceof HTMLDetailsElement && cat === "all") {
        dockOptions.open = true;
      }
      window.requestAnimationFrame(() => inlineGlbViewer?.resize());
    } else {
      dom.assets3dSection.classList.add("hidden");
      dom.assetsAi3dSection.classList.add("hidden");
    }

    const audioStudioShell = document.getElementById("assets-audio-studio");
    audioStudioShell?.classList.toggle("hidden", !showAudio);
    const audioSubtabs = document.getElementById("audio-studio-subtabs");
    audioSubtabs?.classList.toggle("hidden", cat !== "audio");
    if (cat === "audio") {
      applyAudioStudioMode();
      window.requestAnimationFrame(() => drawAudioWaveform());
    } else if (showAudio) {
      dom.assetsSfxSection.classList.remove("hidden");
      dom.assetsAiAudioSection.classList.remove("hidden");
      dom.assetsTtsSection.classList.remove("hidden");
      const aiAudioAdv = document.getElementById("ai-audio-adv-params");
      if (aiAudioAdv instanceof HTMLDetailsElement) aiAudioAdv.open = true;
      window.requestAnimationFrame(() => drawAudioWaveform());
    } else {
      stopAudioStagePlayback(false);
      dom.assetsSfxSection.classList.add("hidden");
      dom.assetsAiAudioSection.classList.add("hidden");
      dom.assetsTtsSection.classList.add("hidden");
    }

    dom.assetsLibrarySection.classList.toggle("hidden", !showLibrary);
    if (cat === "library" && snap && localState.libraryLoadedForSessionId !== snap.projectSessionId) {
      localState.libraryLoadedForSessionId = snap.projectSessionId;
      void handleRefreshAssetLibrary();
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
    renderMediaTaskStrips();
    renderStudio3dShelf();
    renderAudioStudioShelf();
    syncStudio3dViewportControls();
    syncAudioStageControls();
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
    localState.workspaceGlbFiles = [];
    localState.workspaceAudioFiles = [];
    localState.mediaPreviewCache.clear();
    localState.pixelArtCheckSeq++;
    localState.pixelArtCheckingPath = null;
    localState.pixelArtCheckByPath.clear();
    stopAudioStagePlayback(false);
    destroyWorkspaceMediaElements();
  }

  async function refreshWorkspaceMediaSection(): Promise<void> {
    const snap = projectState.snapshot;
    const reqSeq = ++localState.mediaLoadSeq;
    destroyWorkspaceMediaElements();
    if (!snap || projectState.projectSwitching || shell.isSyncPendingSnapshot(snap)) {
      localState.workspaceImages = [];
      localState.workspaceGlbFiles = [];
      localState.workspaceAudioFiles = [];
      renderStudio3dShelf();
      renderAudioStudioShelf();
      showWorkspaceMediaMessage(dom.workspaceMediaList, "打开项目后将自动扫描音频资产。");
      return;
    }
    const isCurrent = () => reqSeq === localState.mediaLoadSeq && shell.isCurrentWorkspaceRevision(snap);
    try {
      const files = await desktop.listWorkspaceFiles({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
      });
      if (!isCurrent()) return;
      const glbFiles = files.filter((f) => f.kind === "model3d" && /\.glb$/i.test(f.path));
      const audioFiles = files.filter((f) => f.kind === "audio");
      localState.workspaceHasGlb = glbFiles.length > 0;
      localState.workspaceGlbFiles = glbFiles;
      localState.workspaceAudioFiles = audioFiles;
      localState.workspaceImages = files.filter(
        (f) => f.kind === "image" && /\.(png|jpg|jpeg|webp)$/i.test(f.path),
      );
      renderAssetsPanel();

      if (glbFiles.length > 0) {
        const selectedFile =
          localState.studio3dSelectedKey?.startsWith("file:")
            ? glbFiles.find((f) => `file:${f.path}` === localState.studio3dSelectedKey)
            : null;
        if (selectedFile) {
          void selectWorkspaceGlbFile(selectedFile);
        } else if (!localState.studio3dActiveModel && localState.studio3dSelectedKey !== "__new__") {
          void selectWorkspaceGlbFile(glbFiles[0]!);
        }
      } else if (localState.studio3dSelectedKey?.startsWith("file:")) {
        localState.studio3dSelectedKey = null;
        clearInlineStudio3dViewport();
      }

      if (audioFiles.length > 0) {
        const selectedAudio =
          localState.audioStageSelectedKey?.startsWith("file:")
            ? audioFiles.find((f) => `file:${f.path}` === localState.audioStageSelectedKey)
            : null;
        if (selectedAudio) {
          void selectWorkspaceAudioFile(selectedAudio);
        } else if (!localState.audioStageItem && localState.audioStageSelectedKey !== "__new__") {
          void selectWorkspaceAudioFile(audioFiles[0]!);
        }
      } else if (localState.audioStageSelectedKey?.startsWith("file:")) {
        localState.audioStageSelectedKey = null;
        clearAudioWaveformStage();
      }
      renderAudioStudioShelf();

      const slotLabelByPath = new Map(
        (snap.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
      );
      const mediaFiles = [...audioFiles, ...glbFiles];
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
                openGlbLightbox(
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
      const snap = projectState.snapshot;
      if (!snap || projectState.projectSwitching || notice.projectId !== snap.project.projectId ||
          notice.projectSessionId !== snap.projectSessionId) return;
      if (notice.kind === "model3d" || notice.kind === "sfx" || notice.kind === "music") {
        const nextStatus = notice.outcome === "completed" ? "ready" : "failed";
        const existingTask = readProjectMediaTasks(snap.project.projectId).find(
          (t) => t.operationId === notice.operationId && t.kind === notice.kind,
        );
        const fallbackLabel =
          notice.kind === "model3d" ? "后台 3D 模型" : notice.kind === "music" ? "后台背景音乐" : "后台游戏音效";
        recordMediaTask(snap.project.projectId, {
          operationId: notice.operationId,
          kind: notice.kind,
          label: existingTask?.label ?? fallbackLabel,
          status: nextStatus,
          ...(notice.errorMessage ? { detail: notice.errorMessage } : {}),
        });
        if (notice.outcome === "completed") {
          shell.showToast(
            notice.kind === "model3d"
              ? "后台 3D 模型已就绪，点击「恢复 / 拉取结果」即可 360° 预览"
              : "后台音频已就绪，点击「恢复 / 拉取结果」即可试听",
            3600,
          );
        }
      }
      if (notice.kind === "model3d" && dom.ai3dOperationId.value.trim() === notice.operationId ||
          notice.kind === aiAudioKind() && dom.aiAudioOperationId.value.trim() === notice.operationId) {
        localState.mediaNotices.set(notice.kind, notice);
        showPendingMediaStatus(notice.kind, notice.operationId, notice);
      }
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
          applyStudio3dDockMode();
        });
      }
    }
    const audioSubtabs = document.getElementById("audio-studio-subtabs");
    if (audioSubtabs) {
      for (const btn of audioSubtabs.querySelectorAll<HTMLButtonElement>("[data-audio-mode]")) {
        btn.addEventListener("click", () => {
          const raw = btn.dataset.audioMode;
          localState.audioStudioMode = raw === "ai-audio" || raw === "tts" ? raw : "sfx";
          applyAudioStudioMode();
        });
      }
    }
    document.getElementById("btn-studio3d-new")?.addEventListener("click", () => {
      localState.studio3dSelectedKey = "__new__";
      renderStudio3dShelf();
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
      if (!inlineGlbViewer) return;
      inlineGlbViewer.setWireframe(false);
      syncStudio3dViewportControls();
    });
    document.getElementById("btn-studio3d-wire")?.addEventListener("click", () => {
      if (!inlineGlbViewer) return;
      inlineGlbViewer.setWireframe(true);
      syncStudio3dViewportControls();
    });
    const btnBlenderToggle = document.getElementById("btn-studio3d-blender-toggle");
    const studio3dAdvDetails = document.getElementById("studio3d-adv-details");
    btnBlenderToggle?.addEventListener("click", () => {
      if (studio3dAdvDetails instanceof HTMLDetailsElement) {
        studio3dAdvDetails.open = !studio3dAdvDetails.open;
        btnBlenderToggle.classList.toggle("active", studio3dAdvDetails.open);
        if (studio3dAdvDetails.open) {
          studio3dAdvDetails.scrollIntoView({ behavior: "smooth", block: "nearest" });
          dom.blenderInputPath.focus();
        }
      }
    });
    studio3dAdvDetails?.addEventListener("toggle", () => {
      if (studio3dAdvDetails instanceof HTMLDetailsElement) {
        btnBlenderToggle?.classList.toggle("active", studio3dAdvDetails.open);
      }
    });
    document.getElementById("btn-studio3d-spin")?.addEventListener("click", () => {
      if (!inlineGlbViewer) return;
      inlineGlbViewer.setAutoSpin(!inlineGlbViewer.getAutoSpin());
      syncStudio3dViewportControls();
    });
    document.getElementById("btn-studio3d-fullscreen")?.addEventListener("click", () => {
      const active = localState.studio3dActiveModel;
      if (!active) return;
      const telemetryText = document.getElementById("studio3d-telemetry")?.textContent ?? active.metaFallback ?? "";
      openGlbLightbox(active.title, telemetryText, active.glbDataUrl);
    });
    document.getElementById("btn-studio3d-replace-local")?.addEventListener("click", () => {
      const slotId = localState.studio3dActiveModel?.slotId;
      if (slotId) void handleImportAsset(slotId, "model3d");
    });
    document.getElementById("btn-studio3d-equip")?.addEventListener("click", () => {
      void handleEquipSelected3dModel();
    });
    document.getElementById("btn-audio-stage-to-chat")?.addEventListener("click", () => {
      handleAudioStageToChat();
    });
    document.getElementById("btn-audio-studio-refresh")?.addEventListener("click", () => {
      resetWorkspaceMedia();
      void refreshWorkspaceMediaSection();
    });
    document.getElementById("btn-audio-studio-new")?.addEventListener("click", () => {
      localState.audioStageSelectedKey = "__new__";
      renderAudioStudioShelf();
      if (localState.audioStudioMode === "ai-audio") {
        dom.aiAudioPromptInput.focus();
      } else if (localState.audioStudioMode === "tts") {
        dom.ttsScriptInput.focus();
      } else {
        dom.sfxPresetChips.querySelector<HTMLButtonElement>("button")?.focus();
      }
    });
    document.getElementById("btn-audio-wave-play")?.addEventListener("click", () => {
      toggleAudioStagePlayback();
    });
    document.getElementById("btn-audio-wave-loop")?.addEventListener("click", () => {
      audioWaveformLoop = !audioWaveformLoop;
      if (audioWaveformSource) audioWaveformSource.loop = audioWaveformLoop;
      syncAudioStageControls();
    });
    const waveformCanvas = document.getElementById("audio-waveform-canvas");
    if (waveformCanvas) {
      const seekFromEvent = (ev: PointerEvent) => {
        const rect = waveformCanvas.getBoundingClientRect();
        if (rect.width <= 0) return;
        const norm = (ev.clientX - rect.left) / rect.width;
        seekAudioStageToNormalized(norm);
      };
      waveformCanvas.addEventListener("pointerdown", (ev) => {
        if (!audioWaveformBuffer) return;
        audioWaveformScrubbing = true;
        waveformCanvas.setPointerCapture?.(ev.pointerId);
        seekFromEvent(ev);
      });
      waveformCanvas.addEventListener("pointermove", (ev) => {
        if (!audioWaveformScrubbing) return;
        seekFromEvent(ev);
      });
      const stopScrub = () => {
        audioWaveformScrubbing = false;
      };
      waveformCanvas.addEventListener("pointerup", stopScrub);
      waveformCanvas.addEventListener("pointercancel", stopScrub);
    }
    dom.aiAudioPromptInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing && !ev.shiftKey) {
        ev.preventDefault();
        void handleAiAudio(false);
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
    dom.ai3dPromptInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing && !ev.shiftKey) {
        ev.preventDefault();
        void handleAi3d(false);
      }
    });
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
    clearInlineStudio3dViewport();
    clearAudioWaveformStage();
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
    localState.assetsCategoryProjectSessionId = null;
    localState.assetsCategory = resolveDefaultAssetsCategory(projectState.snapshot?.project.engineId);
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

  function readProjectMediaTasks(projectId: string): PersistedMediaTask[] {
    let tasks = readMediaTaskQueue(window.localStorage, projectId);
    if (tasks.length === 0) {
      for (const kind of ["model3d", "sfx", "music"] as const) {
        const legacyId = readMediaOperationId(projectId, kind).trim();
        if (legacyId) {
          tasks = upsertMediaTask(tasks, {
            operationId: legacyId,
            kind,
            label: kind === "model3d" ? "上次 3D 生成任务" : kind === "music" ? "上次 AI 背景音乐任务" : "上次 AI 音效任务",
            status: "pending",
          });
        }
      }
      if (tasks.length > 0) {
        writeMediaTaskQueue(window.localStorage, projectId, tasks);
      }
    }
    return tasks;
  }

  function recordMediaTask(
    projectId: string,
    entry: Omit<PersistedMediaTask, "createdAt" | "updatedAt">,
  ): void {
    const current = readProjectMediaTasks(projectId);
    const next = upsertMediaTask(current, entry);
    writeMediaTaskQueue(window.localStorage, projectId, next);
    renderMediaTaskStrips();
  }

  function deleteMediaTask(projectId: string, operationId: string, kind: PersistedMediaTask["kind"]): void {
    const current = readProjectMediaTasks(projectId);
    const next = removeMediaTask(current, operationId, kind);
    writeMediaTaskQueue(window.localStorage, projectId, next);
    if (kind === "model3d" && dom.ai3dOperationId.value.trim() === operationId) {
      dom.ai3dOperationId.value = "";
    } else if ((kind === "sfx" || kind === "music") && dom.aiAudioOperationId.value.trim() === operationId) {
      dom.aiAudioOperationId.value = "";
    }
    renderMediaTaskStrips();
  }

  function renderTaskStripForContainer(
    container: HTMLElement | null,
    projectId: string | undefined,
    tasks: readonly PersistedMediaTask[],
    onRecover: (task: PersistedMediaTask) => void,
    busy: boolean,
  ): void {
    if (!container) return;
    container.replaceChildren();
    if (!projectId || tasks.length === 0) {
      container.classList.add("hidden");
      return;
    }
    container.classList.remove("hidden");
    const statusLabels: Record<PersistedMediaTask["status"], string> = {
      pending: "后台生成中",
      ready: "已就绪",
      completed: "已完成",
      failed: "待核对",
    };
    for (const task of tasks.slice(0, 4)) {
      const row = document.createElement("div");
      row.style.display = "flex";
      row.style.alignItems = "center";
      row.style.justifyContent = "space-between";
      row.style.gap = "8px";
      row.style.width = "100%";

      const info = document.createElement("div");
      info.style.display = "flex";
      info.style.alignItems = "center";
      info.style.gap = "6px";
      info.style.minWidth = "0";
      info.style.flex = "1";

      const badge = document.createElement("span");
      badge.className = `secret-badge${task.status === "ready" || task.status === "completed" ? " saved" : task.status === "failed" ? " warn" : ""}`;
      badge.textContent = statusLabels[task.status];

      const text = document.createElement("span");
      text.style.overflow = "hidden";
      text.style.textOverflow = "ellipsis";
      text.style.whiteSpace = "nowrap";
      text.style.fontSize = "12px";
      text.textContent = task.detail ? `${task.label} · ${task.detail}` : task.label;
      text.title = `${task.label} (${task.operationId})`;

      info.append(badge, text);

      const actions = document.createElement("div");
      actions.style.display = "flex";
      actions.style.alignItems = "center";
      actions.style.gap = "6px";
      actions.style.flexShrink = "0";

      const recoverBtn = document.createElement("button");
      recoverBtn.type = "button";
      recoverBtn.className = task.status === "ready" ? "primary-btn" : "outline-btn";
      recoverBtn.style.height = "24px";
      recoverBtn.style.fontSize = "11px";
      recoverBtn.textContent = "恢复 / 拉取结果";
      recoverBtn.disabled = busy;
      recoverBtn.addEventListener("click", () => onRecover(task));

      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "quiet-btn";
      clearBtn.style.height = "24px";
      clearBtn.style.fontSize = "11px";
      clearBtn.textContent = "清除";
      clearBtn.disabled = busy;
      clearBtn.addEventListener("click", () => deleteMediaTask(projectId, task.operationId, task.kind));

      actions.append(recoverBtn, clearBtn);
      row.append(info, actions);
      container.appendChild(row);
    }
  }

  function renderMediaTaskStrips(): void {
    const projectId = projectState.snapshot?.project.projectId;
    const allTasks = projectId ? readProjectMediaTasks(projectId) : [];
    const model3dTasks = allTasks.filter((t) => t.kind === "model3d");
    const audioTasks = allTasks.filter((t) => t.kind === "sfx" || t.kind === "music");
    renderTaskStripForContainer(
      document.getElementById("studio3d-task-strip"),
      projectId,
      model3dTasks,
      (task) => {
        if (task.assetProfile) dom.ai3dProfileSelect.value = task.assetProfile;
        dom.ai3dOperationId.value = task.operationId;
        void handleAi3d(true, task.label);
      },
      localState.ai3dBusy,
    );
    renderTaskStripForContainer(
      document.getElementById("ai-audio-task-strip"),
      projectId,
      audioTasks,
      (task) => {
        dom.aiAudioKindSelect.value = task.kind === "music" ? "music" : "sfx";
        dom.aiAudioOperationId.value = task.operationId;
        void handleAiAudio(true, task.label);
      },
      localState.aiAudioBusy,
    );
    renderStudio3dShelf();
    renderAudioStudioShelf();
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

  function mediaOperationStatus(result: {
    outcome: string;
    errorMessage?: string;
    progressPct?: number;
    elapsedMs?: number;
  }): string {
    if (isVoxaGenerationFeatureDisabled(result.errorMessage)) {
      return "Voxa3D 暂停本次模型生成（feature_disabled）。当前没有可用模型，请保留任务 ID 核对，不要重新提交。";
    }
    if (result.outcome === "pending") {
      const stats: string[] = [];
      if (typeof result.progressPct === "number" && Number.isFinite(result.progressPct)) {
        stats.push(`${Math.round(result.progressPct)}%`);
      }
      if (typeof result.elapsedMs === "number" && Number.isFinite(result.elapsedMs) && result.elapsedMs >= 1000) {
        stats.push(`已耗时 ${Math.round(result.elapsedMs / 1000)}s`);
      }
      const suffix = stats.length ? `（${stats.join(" · ")}）` : "";
      const label = `任务后台处理中${suffix}，可继续其他操作并稍后点击「读取结果」`;
      return result.errorMessage ? `${label}：${result.errorMessage}` : label;
    }
    const label = result.outcome === "unknown_outcome" ? "结果待服务商核对" : "任务失败";
    return result.errorMessage ? `${label}：${result.errorMessage}` : label;
  }

  function showPendingMediaStatus(
    kind: "model3d" | "sfx" | "music", operationId: string, result: Parameters<typeof mediaOperationStatus>[0],
  ): void {
    const notice = localState.mediaNotices.get(kind);
    const status = notice?.operationId === operationId && result.outcome === "pending" ? notice : result;
    const element = kind === "model3d" ? dom.ai3dStatusHint : dom.aiAudioStatusHint;
    element.textContent = status.outcome === "completed"
      ? (kind === "model3d" ? "后台 3D 模型已就绪，点击「读取结果」预览" : "后台音频已就绪，点击「读取结果」试听")
      : mediaOperationStatus(status);
  }

  async function handleAiAudio(resume: boolean, taskLabelOverride?: string): Promise<void> {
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
    const taskLabel = taskLabelOverride || prompt || (kind === "music" ? "AI 背景音乐" : "AI 音效");
    rememberMediaOperationId(projectId, kind, operationId);
    dom.aiAudioOperationId.value = operationId;
    localState.mediaNotices.delete(kind);
    dom.aiAudioPreviewBox.classList.add("hidden");
    dom.aiAudioPreviewAudio.pause();
    dom.aiAudioPreviewAudio.removeAttribute("src");
    dom.aiAudioPreviewAudio.load();
    setAiAudioBusy(true);
    recordMediaTask(projectId, {
      operationId,
      kind,
      label: taskLabel,
      status: "pending",
    });
    dom.aiAudioStatusHint.textContent = resume ? "正在读取任务结果…" : kind === "music" ? "正在生成 AI 背景音乐…" : "正在生成 AI 音效…";
    try {
      const loop = dom.aiAudioLoopCheck.checked;
      const session = { projectId, projectSessionId };
      const recovered = resume ? await recover!({ ...session, kind, operationId, waitSeconds: 0 }) : undefined;
      const res = recovered
        ? (recovered.kind === kind ? recovered.result : null)
        : await generate!({ ...session, idempotencyKey: operationId, prompt, durationSec, loop, waitSeconds: 0, ...(kind === "music" ? { instrumental: loop } : {}) });
      if (!isCurrent() || !res) return;
      if (res.outcome !== "completed") {
        recordMediaTask(projectId, {
          operationId,
          kind,
          label: taskLabel,
          status: res.outcome === "pending" ? "pending" : "failed",
          detail: mediaOperationStatus(res),
        });
        showPendingMediaStatus(kind, operationId, res);
        return;
      }
      const aiAudioDataUrl = `data:${res.mediaType};base64,${res.bytesBase64}`;
      dom.aiAudioPreviewAudio.src = aiAudioDataUrl;
      dom.aiAudioPreviewAudio.classList.remove("hidden");
      const budget = res.budget ? ` · ${res.budget.kb.toFixed(1)} KB (${res.budget.budgetStatus})` : "";
      const aiAudioMetaText = `${res.provider} / ${res.model} · ${res.durationSec.toFixed(1)}s${budget}`;
      dom.aiAudioPreviewMeta.textContent = aiAudioMetaText;
      dom.aiAudioPreviewBox.classList.remove("hidden");
      dom.aiAudioStatusHint.textContent = "音频已就绪";
      const aiAudioStageItem: AudioStageItem = {
        key: "mem:ai-audio",
        title: taskLabel.slice(0, 24) || (kind === "music" ? "AI 背景音乐" : "AI 音效"),
        dataUrl: aiAudioDataUrl,
        durationSec: res.durationSec,
        meta: aiAudioMetaText,
        sourceKind: "ai-audio",
      };
      localState.aiAudioLastPreview = aiAudioStageItem;
      void loadAudioIntoWaveformStage(aiAudioStageItem, { autoPlay: false, fallbackAudioEl: dom.aiAudioPreviewAudio });
      recordMediaTask(projectId, {
        operationId,
        kind,
        label: taskLabel,
        status: "completed",
        detail: `${res.durationSec.toFixed(1)}s`,
      });
    } catch (err) {
      if (isCurrent()) {
        const errMsg = err instanceof Error ? err.message : String(err);
        dom.aiAudioStatusHint.textContent = `音频任务失败：${errMsg}`;
        recordMediaTask(projectId, {
          operationId,
          kind,
          label: taskLabel,
          status: "failed",
          detail: errMsg,
        });
      }
    } finally {
      if (isCurrent()) {
        setAiAudioBusy(false);
        renderMediaTaskStrips();
      }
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
      ? `Voxa3D 描述 ${length}/${MAX_VOXA_PROMPT_CHARS}${tooLong ? " · 超长，缩短后才能提交" : ""}`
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

  async function handleAi3d(resume: boolean, taskLabelOverride?: string): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || localState.ai3dBusy) return;
    const generate = desktop.generateModel3dAsset;
    const recover = desktop.resumeMediaOperation;
    if ((resume && !recover) || (!resume && !generate)) {
      shell.showToast("当前宿主不支持此 3D 操作");
      return;
    }
    const prompt = dom.ai3dPromptInput.value.trim();
    if (!resume && !context.settings.getEffectiveMediaCapabilities().model3dAvailable) {
      shell.showToast("请先连接 AI 3D 服务商，或切换到「免费程序化 3D」", 3400);
      void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "model3d" });
      return;
    }
    if (!resume && !prompt) {
      shell.showToast("请先输入 3D 模型描述");
      dom.ai3dPromptInput.focus();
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
    const assetProfile = dom.ai3dProfileSelect.value as GlbRuntimeProfile;
    const taskLabel = taskLabelOverride || prompt || "AI 3D 模型";
    rememberMediaOperationId(projectId, "model3d", operationId);
    dom.ai3dOperationId.value = operationId;
    localState.mediaNotices.delete("model3d");
    setAi3dBusy(true);
    recordMediaTask(projectId, {
      operationId,
      kind: "model3d",
      label: taskLabel,
      status: "pending",
      assetProfile,
    });
    dom.ai3dStatusHint.textContent = resume ? "正在读取 3D 任务结果…" : "正在生成 3D 模型…";
    try {
      const session = { projectId, projectSessionId };
      const recovered = resume ? await recover!({ ...session, kind: "model3d", operationId, assetProfile, waitSeconds: 0 }) : undefined;
      const selected3dRef = localState.ai3dModelOverride
        ? decodeMediaModelRef(localState.ai3dModelOverride)
        : null;
      const res = recovered
        ? (recovered.kind === "model3d" ? recovered.result : null)
        : await generate!({
            ...session, idempotencyKey: operationId, prompt, assetProfile, waitSeconds: 0,
            ...(selected3dRef ? { providerId: selected3dRef.providerId, modelId: selected3dRef.modelId } : {}),
            targetPolycount: Number(dom.ai3dPolySelect.value) || 10000,
            texture: true, pbr: dom.ai3dPbrCheck.checked,
          });
      if (!isCurrent() || !res) return;
      if (res.outcome !== "completed") {
        const progressPct =
          "progressPct" in res && typeof res.progressPct === "number" && Number.isFinite(res.progressPct)
            ? Math.max(0, Math.min(100, Math.round(res.progressPct)))
            : undefined;
        recordMediaTask(projectId, {
          operationId,
          kind: "model3d",
          label: taskLabel,
          status: res.outcome === "pending" ? "pending" : "failed",
          detail: mediaOperationStatus(res),
          assetProfile,
          ...(progressPct !== undefined ? { progressPct } : {}),
        });
        showPendingMediaStatus("model3d", operationId, res);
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
      const glbDataUrl = `data:model/gltf-binary;base64,${res.glbBase64}`;
      const modelTitle = resume ? taskLabel.slice(0, 24) : prompt.slice(0, 28);
      const providerLabel = /voxa/i.test(res.provider) ? "Voxa3D" : res.provider;
      localState.ai3dLastPreview = {
        title: modelTitle,
        meta,
        glbDataUrl,
        bytes: res.bytes,
        prompt: taskLabel,
        operationId,
        providerLabel,
      };
      recordMediaTask(projectId, {
        operationId,
        kind: "model3d",
        label: taskLabel,
        status: "completed",
        detail: formatBytes(res.bytes),
        assetProfile,
        progressPct: 100,
        providerLabel,
      });
      loadModelIntoInlineViewport({
        key: "mem:ai3d",
        title: modelTitle,
        glbDataUrl,
        bytes: res.bytes,
        promptHint: taskLabel,
        operationId,
        metaFallback: meta,
      });
      shell.showToast("3D 模型已就绪，点击「添加到对话」即可带入对话接入场景", 3000);
    } catch (err) {
      if (isCurrent()) {
        const errMsg = err instanceof Error ? err.message : String(err);
        dom.ai3dStatusHint.textContent = `3D 任务失败：${errMsg}`;
        recordMediaTask(projectId, {
          operationId,
          kind: "model3d",
          label: taskLabel,
          status: "failed",
          detail: errMsg,
          assetProfile,
        });
      }
    } finally {
      if (isCurrent()) {
        setAi3dBusy(false);
        renderMediaTaskStrips();
      }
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
    localState.assetsCategoryProjectSessionId = getAssetsCategorySessionKey();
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
