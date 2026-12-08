import type { WorkbenchAppContext } from "./app-context.js";
import {
  clientPointToNormalizedStageCoords,
  computeStageProfilerSample,
  type BridgeMode,
} from "./bridge-client.js";
import {
  computeStageMorePopoverLayout,
  resolveStageHudDensity,
} from "./creator-craft/index.js";
import { getSelectedObjectAssetSlot, getSelectedObjectTuningKeys } from "./creator-flow.js";
import { el } from "./dom.js";
import { createSlotAdoptionController } from "./slot-adoption/index.js";
import { SingleStageController } from "./stage-controller.js";
import { StageClipRecorder, type StageClip, type StageClipFrameSessionAdapter } from "./stage-recorder.js";
import { StageAnnotatorController, type AnnotatorTool } from "./stage-annotator.js";
import { createStagePointEditController } from "./stage-point-edit.js";
import { SceneInspectorController, type SceneInspectSnapshot } from "./scene-inspector.js";
import {
  ClipTrimmerController,
  encodeUint8ArrayToBase64,
  MAX_CLIP_IMPORT_BYTES,
  MIN_TRIM_SECONDS,
  probeClipMetadata,
  verifyWebmEbmlHeader,
  type ClipTrimmerSnapshot,
} from "./clip-composer.js";
import { isPortraitSkeleton } from "./template-catalog.js";
import { buildRuntimeConsoleRepairPrompt } from "./turn-diagnosis.js";
import type {
  DraftPreviewRequest,
  PreviewSessionInfo,
  ProjectedStageObject,
  StageProfilerHealth,
  StageProfilerSample,
  StageViewportPreset,
  StudioProjectSnapshot,
} from "./types.js";

export const STAGE_VIEWPORT_PRESETS = [
  { id: "desktop-16x9", label: "16:9 桌面" },
  { id: "mobile-9x16", label: "9:16 竖屏手机" },
  { id: "mobile-landscape", label: "16:9 横屏手机 (667×375)" },
  { id: "square-1x1", label: "1:1 方形" },
] as const;

export function isStageViewportPreset(value: string): value is StageViewportPreset {
  return (
    value === "desktop-16x9" ||
    value === "mobile-9x16" ||
    value === "mobile-landscape" ||
    value === "square-1x1"
  );
}

export function formatQrSvgDataUrl(qrSvg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg)}`;
}

export function extractLanHostLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

export function resolveLanQrSvgForUrl(
  info: { url: string; qrSvg: string; qrSvgByUrl?: Record<string, string> },
  targetUrl: string,
): string | null {
  const mapped = info.qrSvgByUrl?.[targetUrl];
  if (typeof mapped === "string" && mapped.trim().length > 0) {
    return mapped;
  }
  return targetUrl === info.url ? info.qrSvg : null;
}

interface DeferredAbCommit {
  reqSeq: number;
  revA: number;
  revB: number;
  side: "A" | "B";
  seed: number;
  sceneId: string;
  displayedConfigValues: Record<string, number | boolean>;
}

export function shouldReplayCommittedDraftPatches(params: {
  abActive: boolean;
  isCandidatePreview: boolean;
  bridgeConnected: boolean;
  viewingWorkspaceRevision: boolean;
  aiPreviewPending: boolean;
}): boolean {
  if (params.abActive || params.isCandidatePreview || !params.bridgeConnected) {
    return false;
  }
  return params.viewingWorkspaceRevision || !params.aiPreviewPending;
}

export function formatDeferredPreviewFailureMessage(
  err: unknown,
  isCandidate: boolean,
  restoredPrevious: boolean,
): string {
  const raw = err instanceof Error ? err.message : String(err);
  let detail = raw;
  if (/did not draw a ready frame/i.test(raw)) {
    detail = "新画面首帧加载超时（可能资源较大或初始化卡住）";
  } else if (/encountered a runtime error/i.test(raw)) {
    const extra = raw.replace(/^Candidate encountered a runtime error:?\s*/i, "").trim();
    detail = extra ? `运行期报错：${extra}` : "新画面触发运行期报错";
  } else if (/iframe load timed out/i.test(raw)) {
    detail = "预览页面加载超时";
  } else if (/iframe failed to load/i.test(raw)) {
    detail = "预览页面加载失败";
  } else if (/mount confirmation was rejected/i.test(raw)) {
    detail = "预览已过期或被替换，请重新试用";
  }
  const prefix = isCandidate ? "候选预览切换失败" : "草稿预览失败";
  return restoredPrevious
    ? `${prefix}：${detail}，已保留上一个可用预览`
    : `${prefix}：${detail}`;
}

export interface StartDraftPreviewOptions {
  captureFreeze?: boolean;
  muted?: boolean;
  isLiveGrowth?: boolean;
  canSwap?: () => boolean;
  signal?: AbortSignal;
}

interface PreviewMountOptions {
  projectSessionId?: string;
  revision?: number;
  candidateId?: string;
  seed?: number;
  sceneId?: string;
  captureFreeze?: boolean;
  muted?: boolean;
  isLiveGrowth?: boolean;
  canSwap?: () => boolean;
  signal?: AbortSignal;
  settleCandidate?: (accept: boolean) => Promise<boolean>;
  restorePreviousPreview?: (previous: PreviewSessionInfo) => Promise<PreviewSessionInfo | null>;
  deferStageCommit?: boolean;
  requireFreezeFrame?: boolean;
  requireFrameReady?: boolean;
  resumeDraft?: () => Promise<PreviewSessionInfo | null>;
  preview?: PreviewSessionInfo;
  abCommit?: DeferredAbCommit;
}

interface DeferredMountRequest extends PreviewMountOptions {
  requestSeq: number;
  projectSessionId: string;
  deferredHostLease?: boolean;
  cancelled?: boolean;
}

interface ActiveStageRecording {
  recorder: StageClipRecorder;
  projectId: string;
  projectSessionId: string;
  projectName: string;
  started: boolean;
  finalizing: Promise<void> | null;
}

type PreviewStageContext = Pick<WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "projects" | "revisions" | "settings" | "shell" | "stage"
  | "state" | "stream" | "tuning" | "turns"
> & Partial<Pick<WorkbenchAppContext, "creatorSession" | "objectInspector" | "liveGrowth">>;

export function createPreviewStage(context: PreviewStageContext) {
  const { dom, desktop, stage, shell, state } = context;

  const {
    shell: shellState,
    project: projectState,
    stage: stageState,
    tuning: tuningState,
  } = state;

  const localState = {
    pickMode: false,
    consoleOpen: false,
    consoleFilter: "all" as "all" | "error" | "warn" | "log",
    mountRequestSeq: 0,
    lanPreviewSeq: 0,
    pendingMount: null as DeferredMountRequest | null,
    draftRequest: null as DeferredMountRequest | null,
    abRequestSeq: 0,
    diagnosticsOpen: false,
    stageRecordingSec: 0,
    viewportPreset: "desktop-16x9" as StageViewportPreset,
    profilerSample: null as StageProfilerSample | null,
    profilerProjectSessionId: null as string | null,
    annotatorOpen: false,
    annotatorDrawing: false,
    annotatorGeneration: 0,
    inspectorOpen: false,
    stageTransitioning: false,
    clipExportBusy: false,
    pendingReselectEntityId: null as string | null,
  };

  let lastRecordedClip: { projectSessionId: string; clip: StageClip } | null = null;
  let activeStudioClip: { projectSessionId: string; clip: StageClip } | null = null;
  let clipVideoObjectUrl: string | null = null;
  let clipPlaybackFrame: number | null = null;
  let clipTrimmer: ClipTrimmerController | null = null;
  let clipImportGen = 0;
  let clipImportAbort: AbortController | null = null;
  let clipExportSeq = 0;
  let clipExportAbort: AbortController | null = null;

  const annotator = new StageAnnotatorController({
    onChange: () => {
      renderAnnotatorCanvas();
      syncAnnotatorToolbarState();
    },
  });

  const pointEdit = createStagePointEditController({
    overlay: dom.pointEditOverlay,
    frameCanvas: dom.pointEditFrameCanvas,
    selectionBox: dom.pointEditSelection,
    hintText: dom.pointEditHintText,
    cancelButton: dom.btnPointEditCancel,
    toggleButton: dom.btnStagePointEdit,
    stageFrameBox: dom.stageFrameBox,
    stageFrame: dom.stageFrame,
    getProjectSessionId: () => projectState.snapshot?.projectSessionId ?? null,
    isProjectSwitching: () => projectState.projectSwitching,
    getActiveTab: () => shellState.activeTab,
    getMountGeneration: () => stage.getMountGeneration(),
    getCurrentPreview: () => stage.getCurrentPreview(),
    readBridgeFrame: () => stage.bridge.readPointEditFrame(),
    pickBridgeObject: (normX, normY, frame) => stage.bridge.pick(normX, normY, frame),
    captureStageFrame: async (rect) => {
      // Allow the stage-only visibility change to reach the compositor.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (!dom.stageFrameBox.classList.contains("point-edit-capturing")) return { dataUrl: null };
      return desktop.captureStageFrame({ rect, clipInside: true });
    },
    onBeforeOpen: () => {
      closeStageAnnotator();
      setPickMode(false);
      slotAdoption.closePopover();
      setStageMoreOpen(false);
    },
    onActiveChange: (active) => {
      dom.stagePane.classList.toggle("point-edit-active", active);
    },
    onAttachSample: (result) => {
      const attached = context.turns.attachPointEditSample(result);
      if (!attached.ok) {
        shell.showToast(attached.reason, 3200);
        return false;
      }
      clearSelectionUi();
      shell.showToast("已附上选区。请在对话中描述想改的内容。", 3200);
      return true;
    },
    showToast: (msg, durationMs) => shell.showToast(msg, durationMs),
  });

  const sceneInspector = new SceneInspectorController({
    getProjection: () => stage.bridge.getLastProjection(),
    getBridgeMode: () => stage.getBridgeMode(),
    getEngineId: () => projectState.snapshot?.project.engineId ?? "phaser-2d",
    getFallbackFps: () => localState.profilerSample?.fps ?? undefined,
    requestProjection: () => stage.bridge.requestProjection(),
    onSelectNode: (nodeId) => {
      const preview = stage.getCurrentPreview();
      void stage.bridge.select(nodeId).then((selectedId) => {
        if (!selectedId || !preview || stage.getCurrentPreview() !== preview ||
            !studioOwnsSession(preview.projectSessionId)) return;
        const matched = stage.bridge.getLastProjection()?.objects.find((o) => o.objectId === selectedId);
        if (matched) renderSelectedObjectUi(matched);
      });
    },
    onSnapshot: (snapshot) => {
      if (isSceneInspectorVisible()) {
        renderSceneInspectorView(snapshot);
      }
    },
    pollIntervalMs: 600,
  });

  const slotAdoption = createSlotAdoptionController({
    appWindow: dom.appWindow,
    stageFrameBox: dom.stageFrameBox,
    selectionChip: dom.selectionChip,
    btnSelAsset: dom.btnSelAsset,
    composerSelectionChip: dom.composerSelectionChip,
    btnClearComposerSelection: dom.btnClearComposerSelection,
    composerAttachmentsRow: dom.composerAttachmentsRow,
    chatScroll: dom.chatScroll,
    desktop,
    stage,
    state,
    ...(context.creatorSession ? { creatorSession: context.creatorSession } : {}),
    t: (key, params) => context.settings.t(key, params),
    isAnyWriteRunning: () => shell.isAnyWriteRunning(),
    isSyncPendingSnapshot: (snap) => shell.isSyncPendingSnapshot(snap),
    showToast: (msg, durationMs) => shell.showToast(msg, durationMs),
    updateStatusChrome: () => shell.updateStatusChrome(),
    refreshSnapshot: (projectSessionId) => context.projects.refreshSnapshot(projectSessionId),
    mountPreviewRevision: (mountOpts) => mountPreviewRevision(mountOpts),
    onOpenAssetsWorkshop: () => jumpToSelectedObject("assets"),
    onAfterMutationSync: () => {
      context.tuning.syncDraftFromSnapshot();
      context.assets.renderAssetsPanel();
      context.revisions.renderVersionPopover();
      context.stream.renderStream();
      shell.updateStatusChrome();
    },
    onReselectEntityAfterMount: (entityId) => {
      if (stage.getBridgeMode() !== "connected") return;
      const matched = stage.getLastProjection()?.objects.find((o) => o.objectId === entityId);
      if (matched) {
        localState.pendingReselectEntityId = null;
        void stage.bridge.select(entityId);
        renderSelectedObjectUi(matched);
      } else {
        localState.pendingReselectEntityId = entityId;
        void stage.bridge.requestProjection();
      }
    },
    isImageGenReady: () => Boolean(context.settings.getEffectiveMediaCapabilities().imageAvailable && context.settings.isAiReady()),
  });

  function readStageFrameCssRect(): { x: number; y: number; width: number; height: number } | null {
    const rect = dom.stageFrameBox.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return null;
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  }

  function watchStageCaptureRect(captureId: string): () => void {
    let pendingFrame: number | null = null;
    let lastRect = "";
    const sendRect = () => {
      pendingFrame = null;
      const rect = readStageFrameCssRect();
      const key = JSON.stringify(rect);
      if (key === lastRect) return;
      lastRect = key;
      void desktop.updateStageFrameCaptureRect?.({ captureId, rect }).catch(() => {});
    };
    const schedule = () => {
      pendingFrame ??= requestAnimationFrame(sendRect);
    };
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    observer?.observe(dom.stageFrameBox);
    observer?.observe(dom.stagePane);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    document.addEventListener("fullscreenchange", schedule);
    sendRect();
    return () => {
      observer?.disconnect();
      if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      document.removeEventListener("fullscreenchange", schedule);
    };
  }

  function renderAnnotatorCanvas(): void {
    if (!localState.annotatorOpen) return;
    const snap = annotator.getSnapshot();
    if (snap.imageWidth <= 0 || snap.imageHeight <= 0) return;
    if (dom.stageAnnotatorCanvas.width !== snap.imageWidth || dom.stageAnnotatorCanvas.height !== snap.imageHeight) {
      dom.stageAnnotatorCanvas.width = snap.imageWidth;
      dom.stageAnnotatorCanvas.height = snap.imageHeight;
    }
    const ctx = dom.stageAnnotatorCanvas.getContext("2d");
    if (!ctx) return;
    annotator.renderToCanvas(ctx);
  }

  function syncAnnotatorToolbarState(): void {
    const snap = annotator.getSnapshot();
    dom.btnAnnUndo.disabled = !snap.canUndo;
    for (const btn of dom.annToolGroup.querySelectorAll<HTMLButtonElement>("[data-ann-tool]")) {
      btn.classList.toggle("active", btn.dataset.annTool === snap.tool);
    }
    for (const swatch of dom.annColorGroup.querySelectorAll<HTMLButtonElement>("[data-ann-color]")) {
      swatch.classList.toggle("active", swatch.dataset.annColor === snap.color);
    }
  }

  function syncStageFloatingHud(): void {
    const hud = document.getElementById("stage-floating-hud");
    if (!hud) return;
    hud.classList.toggle("hidden", localState.annotatorOpen || localState.pickMode);
    const width = hud.clientWidth || dom.stagePane.clientWidth;
    if (width > 0) {
      hud.dataset.hudDensity = resolveStageHudDensity(width);
    }
    if (dom.stageMorePopover.matches(":popover-open")) positionStageMorePopover();
  }

  function closeStageAnnotator(): void {
    const wasOpen = localState.annotatorOpen;
    localState.annotatorGeneration++;
    localState.annotatorOpen = false;
    localState.annotatorDrawing = false;
    dom.stageAnnotatorCanvas.classList.add("hidden");
    dom.stageAnnotatorToolbar.classList.add("hidden");
    dom.btnStageAnnotate.classList.remove("active");
    document.getElementById("btn-more-annotate")?.classList.remove("active");
    dom.stageAnnotatorCanvas.width = 0;
    dom.stageAnnotatorCanvas.height = 0;
    annotator.unbindSession();
    syncStageFloatingHud();
    if (wasOpen && shellState.activeTab === "game" && !stageState.theatreMode && !stageState.stageFullscreen) {
      dom.stageFrame.focus({ preventScroll: true });
    }
  }

  function ownsAnnotation(projectSessionId: string, generation: number): boolean {
    return localState.annotatorGeneration === generation &&
      projectState.snapshot?.projectSessionId === projectSessionId &&
      !projectState.projectSwitching && !localState.stageTransitioning &&
      shellState.activeTab === "game" && stage.getCurrentPreview() !== null &&
      annotator.isSessionCurrent(projectSessionId, generation);
  }

  async function openStageAnnotator(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !stage.getCurrentPreview() || localState.stageTransitioning ||
        projectState.projectSwitching) return;
    if (annotator.getSession()) {
      closeStageAnnotator();
      return;
    }
    slotAdoption.closePopover();
    pointEdit.cancel({ restoreFocus: false });
    if (shellState.activeTab === "tuning") {
      const genBeforeSwitch = ++localState.annotatorGeneration;
      shell.setActiveTab("game");
      await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
      const currentTab: string = shellState.activeTab;
      if (localState.annotatorGeneration !== genBeforeSwitch ||
          projectState.snapshot?.projectSessionId !== snap.projectSessionId ||
          localState.stageTransitioning || projectState.projectSwitching ||
          currentTab !== "game" || !stage.getCurrentPreview() ||
          annotator.getSession()) return;
    } else if (shellState.activeTab !== "game") {
      return;
    }
    const fixedSessionId = snap.projectSessionId;
    const gen = ++localState.annotatorGeneration;
    annotator.bindSession(fixedSessionId, gen);
    try {
      const dataUrl = await captureStageFreezeUrl();
      if (!ownsAnnotation(fixedSessionId, gen)) return;
      if (!dataUrl) {
        closeStageAnnotator();
        shell.showToast("未能截取当前舞台画面，请确保游戏正在试玩页运行", 3000);
        return;
      }
      await annotator.loadBaseImage(dataUrl, {
        expectedSession: { projectSessionId: fixedSessionId, stageGeneration: gen },
      });
      if (!ownsAnnotation(fixedSessionId, gen)) return;
      localState.annotatorOpen = true;
      dom.stageAnnotatorCanvas.classList.remove("hidden");
      dom.stageAnnotatorToolbar.classList.remove("hidden");
      dom.btnStageAnnotate.classList.add("active");
      document.getElementById("btn-more-annotate")?.classList.add("active");
      setPickMode(false);
      syncStageFloatingHud();
      renderAnnotatorCanvas();
      syncAnnotatorToolbarState();
    } catch (err) {
      if (!ownsAnnotation(fixedSessionId, gen)) return;
      closeStageAnnotator();
      shell.showToast(`启动画圈标注失败：${err instanceof Error ? err.message : String(err)}`, 3200);
    }
  }

  async function exportAnnotationToComposer(autoSend: boolean): Promise<void> {
    const snap = projectState.snapshot;
    const session = annotator.getSession();
    if (!snap || !session || !localState.annotatorOpen ||
        !ownsAnnotation(session.projectSessionId, session.stageGeneration)) return;
    try {
      const pngDataUrl = await annotator.exportAnnotatedPngDataUrl({ expectedSession: session });
      if (!ownsAnnotation(session.projectSessionId, session.stageGeneration)) return;
      const attached = context.turns.addComposerDataUrlAttachment(pngDataUrl, "stage-annotation.png");
      if (!attached.ok) {
        shell.showToast(attached.reason, 3200);
        return;
      }
      closeStageAnnotator();
      if (autoSend) {
        if (!dom.composerInput.value.trim()) {
          context.turns.setComposerPromptText("请根据我画圈标注的位置优化当前游戏画面与交互体验。", false);
        }
        await context.turns.handleComposerSubmit();
      } else {
        shell.showToast("已将画圈标注图附加到对话输入框", 2400);
        dom.composerInput.focus();
      }
    } catch (err) {
      if (ownsAnnotation(session.projectSessionId, session.stageGeneration)) {
        shell.showToast(`导出标注图失败：${err instanceof Error ? err.message : String(err)}`, 3400);
      }
    }
  }

  function handleAnnotatorUndo(redo: boolean): boolean {
    if (!localState.annotatorOpen) return false;
    if (redo) annotator.redo();
    else annotator.undo();
    return true;
  }

  const inspectorRows = new Map<string, {
    button: HTMLButtonElement;
    label: HTMLSpanElement;
    kind: HTMLSpanElement;
  }>();
  const inspectorEmpty = document.createElement("div");
  inspectorEmpty.className = "console-empty";
  let inspectorDetailKey = "";
  let inspectorRefreshFrame: number | null = null;

  function isSceneInspectorVisible(): boolean {
    return localState.inspectorOpen && !localState.stageTransitioning &&
      !stageState.stageFullscreen && !projectState.projectSwitching &&
      shellState.activeTab === "game" && stage.getCurrentPreview() !== null;
  }

  function renderSceneInspectorView(snapshot: SceneInspectSnapshot): void {
    const meta = [
      `场景：${snapshot.sceneName || "--"}`,
      `对象：${snapshot.entityCount}`,
      snapshot.fps !== undefined ? `${snapshot.fps.toFixed(1)} FPS` : null,
    ].filter(Boolean).join(" · ");
    if (dom.inspectorSceneMeta.textContent !== meta) dom.inspectorSceneMeta.textContent = meta;

    const tree = sceneInspector.getTreeRows();
    const visibleIds = new Set(tree.map(({ node }) => node.objectId));
    const focused = document.activeElement instanceof HTMLButtonElement &&
      dom.inspectorNodeList.contains(document.activeElement) ? document.activeElement : null;
    for (const [id, row] of inspectorRows) {
      if (visibleIds.has(id)) continue;
      row.button.remove();
      inspectorRows.delete(id);
    }

    if (tree.length > 0) {
      inspectorEmpty.remove();
      for (const [index, { node, depth }] of tree.entries()) {
        const id = node.objectId;
        let row = inspectorRows.get(id);
        if (!row) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "inspector-node-btn";
          const label = document.createElement("span");
          const kind = document.createElement("span");
          kind.className = "inspector-node-kind";
          button.append(label, kind);
          button.addEventListener("click", () => { sceneInspector.selectNode(id); });
          row = { button, label, kind };
          inspectorRows.set(id, row);
        }
        if (row.label.textContent !== node.label) row.label.textContent = node.label;
        if (row.kind.textContent !== node.kind) row.kind.textContent = node.kind;
        row.button.classList.toggle("selected", node.selected);
        const indent = String(Math.min(depth, 8));
        if (row.button.style.getPropertyValue("--inspector-node-depth") !== indent) {
          row.button.style.setProperty("--inspector-node-depth", indent);
        }
        const atIndex = dom.inspectorNodeList.children.item(index);
        if (atIndex !== row.button) dom.inspectorNodeList.insertBefore(row.button, atIndex);
      }
      if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
    } else {
      const message = snapshot.error === "legacy_unavailable"
        ? "当前运行的游戏未接入 Press Make 桥接协议，暂不支持实时场景对象树。"
        : snapshot.nodes.length === 0 ? "当前场景暂无上报的可检视对象。" : "没有匹配筛选条件的对象。";
      if (inspectorEmpty.textContent !== message) inspectorEmpty.textContent = message;
      if (!inspectorEmpty.isConnected) dom.inspectorNodeList.appendChild(inspectorEmpty);
    }

    const selected = snapshot.nodes.find((node) => node.objectId === snapshot.selectedNodeId);
    const detailKey = JSON.stringify([snapshot.error, selected]);
    if (detailKey === inspectorDetailKey) return;
    inspectorDetailKey = detailKey;
    dom.inspectorNodeDetail.replaceChildren();
    dom.btnInspectorAskAi.disabled = !selected;
    if (snapshot.error === "legacy_unavailable") return;
    if (!selected) {
      const hint = document.createElement("div");
      hint.className = "console-empty";
      hint.textContent = "点击左侧任意场景对象，查看实时坐标、可见性与属性并一键带入 AI 对话。";
      dom.inspectorNodeDetail.appendChild(hint);
      return;
    }

    const addKv = (key: string, value: string) => {
      const row = document.createElement("div");
      row.className = "inspector-detail-kv";
      const label = document.createElement("span");
      label.textContent = key;
      const text = document.createElement("strong");
      text.textContent = value;
      row.append(label, text);
      dom.inspectorNodeDetail.appendChild(row);
    };

    addKv("名称 / ID", `${selected.label} (${selected.objectId})`);
    addKv("类型", selected.kind);
    if (selected.parentId) addKv("父对象", selected.parentId);
    addKv("可见性", selected.visible === null ? "未知" : selected.visible ? "可见" : "隐藏");
    if (selected.worldPos) {
      const { x, y, z } = selected.worldPos;
      addKv("世界坐标", z !== undefined ? `(${x}, ${y}, ${z})` : `(${x}, ${y})`);
    }
    if (selected.screenBounds) {
      const b = selected.screenBounds;
      addKv("屏幕区域", `${(b.x * 100).toFixed(1)}%, ${(b.y * 100).toFixed(1)}% · ${(b.w * 100).toFixed(1)}%×${(b.h * 100).toFixed(1)}%`);
    }
    for (const [key, value] of Object.entries(selected.props)) addKv(key, String(value));
  }

  function scheduleInspectorRefresh(): void {
    if (!isSceneInspectorVisible() || inspectorRefreshFrame !== null) return;
    inspectorRefreshFrame = requestAnimationFrame(() => {
      inspectorRefreshFrame = null;
      if (isSceneInspectorVisible()) sceneInspector.refresh();
    });
  }

  function syncSceneInspectorVisibility(): void {
    const visible = isSceneInspectorVisible();
    const wasVisible = !dom.stageInspectorDrawer.classList.contains("hidden");
    dom.stageInspectorDrawer.classList.toggle("hidden", !visible);
    dom.btnInspectorToggle.classList.toggle("active", visible);
    if (visible) {
      sceneInspector.startPolling();
      if (!wasVisible) {
        sceneInspector.refresh();
        void stage.bridge.requestProjection();
      }
    } else {
      sceneInspector.stopPolling();
      if (inspectorRefreshFrame !== null) cancelAnimationFrame(inspectorRefreshFrame);
      inspectorRefreshFrame = null;
    }
  }

  function setSceneInspectorOpen(open: boolean): void {
    localState.inspectorOpen = open;
    syncSceneInspectorVisibility();
  }

  function resetSceneInspector(): void {
    sceneInspector.reset();
    inspectorRows.clear();
    inspectorDetailKey = "";
    dom.inspectorFilterInput.value = "";
    dom.inspectorSceneMeta.textContent = "";
    dom.inspectorNodeList.replaceChildren();
    dom.inspectorNodeDetail.replaceChildren();
    dom.btnInspectorAskAi.disabled = true;
  }

  function setStageTheatreMode(enabled: boolean): void {
    if (enabled && !stage.getCurrentPreview()) return;
    if (stageState.theatreMode === enabled) return;
    if (enabled && stageState.stageFullscreen) {
      setStageFullscreen(false);
    }
    stageState.theatreMode = enabled;
    dom.appWindow.classList.toggle("stage-theatre", enabled);
    dom.btnExitTheatre.classList.toggle("hidden", !enabled);
    dom.btnTheatreToggle.classList.toggle("active", enabled);
    setStageMoreOpen(false);
    shell.updateStatusChrome();
  }

  function stopClipPlaybackMonitor(): void {
    if (clipPlaybackFrame !== null) cancelAnimationFrame(clipPlaybackFrame);
    clipPlaybackFrame = null;
  }

  function revokeClipVideoUrl(): void {
    stopClipPlaybackMonitor();
    if (!clipVideoObjectUrl) return;
    dom.clipStudioVideo.pause();
    dom.clipStudioVideo.removeAttribute("src");
    dom.clipStudioVideo.load();
    URL.revokeObjectURL(clipVideoObjectUrl);
    clipVideoObjectUrl = null;
  }

  function syncClipControls(snap: ClipTrimmerSnapshot): void {
    const maxDur = Math.max(MIN_TRIM_SECONDS, snap.durationSec);
    const disabled = !snap.loaded || localState.clipExportBusy || clipImportAbort !== null;
    dom.clipTrimStart.max = String(maxDur);
    dom.clipTrimEnd.max = String(maxDur);
    dom.clipTrimStart.value = String(snap.range.startSec);
    dom.clipTrimEnd.value = String(snap.range.endSec);
    dom.clipTrimStart.disabled = disabled;
    dom.clipTrimEnd.disabled = disabled;
    dom.clipTrimRangeLabel.textContent = `${snap.range.startSec.toFixed(2)}s – ${snap.range.endSec.toFixed(2)}s（净长 ${snap.trimmedDurationSec.toFixed(2)}s）`;
    dom.btnClipExportTrimmed.disabled = disabled;
    dom.btnClipExportTrailer.disabled = disabled;
  }

  function ensureClipTrimmer(): ClipTrimmerController {
    clipTrimmer ??= new ClipTrimmerController({ onChange: syncClipControls });
    return clipTrimmer;
  }

  function enforceClipPlaybackRange(restart = false): void {
    const video = dom.clipStudioVideo;
    const range = clipTrimmer?.getRange();
    if (!clipVideoObjectUrl || !range || video.readyState === 0) return;
    if (video.currentTime < range.startSec || (restart && video.currentTime >= range.endSec)) {
      video.currentTime = range.startSec;
    } else if (video.currentTime >= range.endSec) {
      video.pause();
      if (video.currentTime > range.endSec) video.currentTime = range.endSec;
    }
  }

  function monitorClipPlayback(): void {
    clipPlaybackFrame = null;
    enforceClipPlaybackRange();
    if (clipVideoObjectUrl && !dom.clipStudioVideo.paused) {
      clipPlaybackFrame = requestAnimationFrame(monitorClipPlayback);
    }
  }

  function showStudioClipPreview(clip: StageClip): void {
    revokeClipVideoUrl();
    clipVideoObjectUrl = URL.createObjectURL(clip.blob);
    dom.clipStudioVideo.src = clipVideoObjectUrl;
    dom.clipStudioVideo.classList.remove("hidden");
    dom.clipStudioEmptyHint.classList.add("hidden");
    dom.clipStudioStatus.textContent = `已加载片段（${clip.durationSec.toFixed(2)}s，${Math.round(clip.blob.size / 1024)} KB）`;
  }

  function loadClipIntoStudio(clip: StageClip, projectSessionId: string): void {
    activeStudioClip = { projectSessionId, clip };
    ensureClipTrimmer().loadClip(clip);
    showStudioClipPreview(clip);
  }

  function openClipStudioModal(): void {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || dom.clipStudioModal.classList.contains("open")) return;
    dom.clipStudioModal.classList.add("open");
    dom.clipStudioModal.setAttribute("aria-hidden", "false");
    if (!dom.clipTitleInput.value.trim()) dom.clipTitleInput.value = snap.project.name;
    if (!dom.clipEndInput.value.trim()) dom.clipEndInput.value = "使用 Press Make 创作 · 立即试玩";

    if (activeStudioClip?.projectSessionId === snap.projectSessionId) {
      showStudioClipPreview(activeStudioClip.clip);
      syncClipControls(ensureClipTrimmer().getSnapshot());
    } else if (lastRecordedClip?.projectSessionId === snap.projectSessionId) {
      loadClipIntoStudio(lastRecordedClip.clip, snap.projectSessionId);
    } else {
      dom.clipStudioVideo.classList.add("hidden");
      dom.clipStudioEmptyHint.classList.remove("hidden");
      dom.clipStudioStatus.textContent = "准备就绪（请先录制片段或导入本地 WebM）";
      syncClipControls(ensureClipTrimmer().getSnapshot());
    }
  }

  function cancelClipImport(): void {
    clipImportGen++;
    clipImportAbort?.abort();
    clipImportAbort = null;
  }

  function cancelClipExport(): void {
    clipExportSeq++;
    clipExportAbort?.abort();
    clipExportAbort = null;
    localState.clipExportBusy = false;
    if (clipTrimmer) syncClipControls(clipTrimmer.getSnapshot());
  }

  function closeClipStudioModal(): void {
    cancelClipImport();
    cancelClipExport();
    dom.clipStudioModal.classList.remove("open");
    dom.clipStudioModal.setAttribute("aria-hidden", "true");
    dom.clipStudioFileInput.value = "";
    revokeClipVideoUrl();
  }

  function studioOwnsSession(sessionId: string): boolean {
    return projectState.snapshot?.projectSessionId === sessionId && !projectState.projectSwitching &&
      dom.clipStudioModal.classList.contains("open");
  }

  async function importStudioClip(file: File): Promise<void> {
    const sessionId = projectState.snapshot?.projectSessionId;
    if (!sessionId || !studioOwnsSession(sessionId)) return;
    cancelClipImport();
    const gen = clipImportGen;
    const abort = new AbortController();
    clipImportAbort = abort;
    cancelClipExport();
    const ownsImport = () => gen === clipImportGen && studioOwnsSession(sessionId);
    dom.clipStudioStatus.textContent = "正在读取 WebM…";
    try {
      if (file.size > MAX_CLIP_IMPORT_BYTES) throw new Error("WebM 文件最大支持 40 MiB");
      const header = new Uint8Array(await file.slice(0, 64).arrayBuffer());
      if (!ownsImport()) return;
      if (!verifyWebmEbmlHeader(header)) throw new Error("所选文件不是有效的 WebM 视频");

      const { durationSec } = await probeClipMetadata(file, abort.signal);
      if (!ownsImport()) return;
      loadClipIntoStudio({ blob: file, durationSec, mimeType: "video/webm" }, sessionId);
    } catch (err) {
      if (!ownsImport()) return;
      const message = err instanceof Error ? err.message : String(err);
      dom.clipStudioStatus.textContent = `读取视频失败：${message}`;
      shell.showToast(dom.clipStudioStatus.textContent, 3200);
    } finally {
      if (clipImportAbort === abort) {
        clipImportAbort = null;
        if (ownsImport() && clipTrimmer) syncClipControls(clipTrimmer.getSnapshot());
      }
    }
  }

  async function handleExportStudioClip(withCards: boolean): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !studioOwnsSession(snap.projectSessionId) || localState.clipExportBusy || clipImportAbort) return;
    const trimmer = ensureClipTrimmer();
    if (!trimmer.getSnapshot().loaded) return;
    if (typeof desktop.pickExportClipPath !== "function" || typeof desktop.saveStageClip !== "function") {
      shell.showToast("当前桌面桥接暂不支持保存剪辑视频", 3000);
      return;
    }

    const fixedProjectId = snap.project.projectId;
    const fixedSessionId = snap.projectSessionId;
    const exportSeq = ++clipExportSeq;
    const abortController = new AbortController();
    clipExportAbort = abortController;
    const ownsExport = () => exportSeq === clipExportSeq && studioOwnsSession(fixedSessionId);
    localState.clipExportBusy = true;
    syncClipControls(trimmer.getSnapshot());
    dom.clipStudioStatus.textContent = withCards ? "正在离线合成预告片…" : "正在导出裁剪片段…";

    try {
      const titleText = dom.clipTitleInput.value.trim();
      const endText = dom.clipEndInput.value.trim();
      const composed = await trimmer.exportTrimmedWebm({
        signal: abortController.signal,
        ...(withCards && titleText ? { titleCard: { title: titleText, durationSec: 1.8 } } : {}),
        ...(withCards && endText ? { endCard: { title: endText, durationSec: 1.8 } } : {}),
        onProgress: (p) => {
          if (ownsExport()) {
            dom.clipStudioStatus.textContent = `合成进度 ${Math.round(p.progress01 * 100)}%（${p.phase}）`;
          }
        },
      });
      if (!ownsExport()) return;
      const slug = snap.project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "pressmake";
      const picked = await desktop.pickExportClipPath(`${slug}-${withCards ? "trailer" : "trimmed"}.webm`);
      if (!ownsExport()) return;
      if (picked.canceled) {
        dom.clipStudioStatus.textContent = "已取消保存";
        return;
      }
      const saved = await desktop.saveStageClip({
        projectId: fixedProjectId,
        projectSessionId: fixedSessionId,
        outClipPath: picked.path,
        bytesBase64: encodeUint8ArrayToBase64(composed.bytes),
      });
      if (!ownsExport()) return;
      dom.clipStudioStatus.textContent = `导出成功（${composed.durationSec.toFixed(2)}s，${Math.round(saved.bytes / 1024)} KB）`;
      shell.showToast(`已导出${withCards ? "宣传预告片" : "裁剪片段"}（${Math.round(saved.bytes / 1024)} KB）`, 3600);
    } catch (err) {
      if (ownsExport() && (err as Error)?.name !== "AbortError") {
        const msg = err instanceof Error ? err.message : String(err);
        dom.clipStudioStatus.textContent = `导出失败：${msg}`;
        shell.showToast(`视频导出失败：${msg}`, 3600);
      }
    } finally {
      if (exportSeq === clipExportSeq) {
        clipExportAbort = null;
        localState.clipExportBusy = false;
        if (studioOwnsSession(fixedSessionId)) syncClipControls(trimmer.getSnapshot());
      }
    }
  }

  function renderWave3StageChrome(currentPreview: PreviewSessionInfo | null): void {
    const hasProject = Boolean(projectState.snapshot);
    const annotateDisabled = !currentPreview || projectState.projectSwitching;
    dom.btnStageAnnotate.disabled = annotateDisabled;
    dom.btnStageAnnotate.classList.toggle("active", localState.annotatorOpen);
    const btnMoreAnnotate = document.getElementById("btn-more-annotate") as HTMLButtonElement | null;
    if (btnMoreAnnotate) {
      btnMoreAnnotate.disabled = annotateDisabled;
      btnMoreAnnotate.classList.toggle("active", localState.annotatorOpen);
    }
    const btnPickToAnnotate = document.getElementById("btn-pick-to-annotate") as HTMLButtonElement | null;
    if (btnPickToAnnotate) btnPickToAnnotate.disabled = annotateDisabled;
    const btnSelAnnotate = document.getElementById("btn-sel-annotate") as HTMLButtonElement | null;
    if (btnSelAnnotate) btnSelAnnotate.disabled = annotateDisabled;
    pointEdit.syncButtonState(!annotateDisabled);
    dom.btnInspectorToggle.disabled = !currentPreview || projectState.projectSwitching;
    syncSceneInspectorVisibility();
    dom.btnClipStudio.disabled = !hasProject || projectState.projectSwitching;
    dom.btnTheatreToggle.disabled = !currentPreview || projectState.projectSwitching;
    dom.btnTheatreToggle.classList.toggle("active", stageState.theatreMode);
    slotAdoption.syncProjectSession(projectState.snapshot);
    if (shellState.activeTab === "game") {
      slotAdoption.resumeForActiveTab();
    }
  }

  function pauseWave3ForInactiveTab(): void {
    closeStageAnnotator();
    pointEdit.cancel({ restoreFocus: false });
    slotAdoption.pauseForInactiveTab();
    syncSceneInspectorVisibility();
    if (stageState.theatreMode) setStageTheatreMode(false);
  }

  function resetWave3Tools(): void {
    localState.pendingReselectEntityId = null;
    pauseWave3ForInactiveTab();
    slotAdoption.resetForProjectChange();
    setSceneInspectorOpen(false);
    resetSceneInspector();
    closeClipStudioModal();
    lastRecordedClip = null;
    activeStudioClip = null;
    dom.clipTitleInput.value = "";
    dom.clipEndInput.value = "";
    if (clipTrimmer) {
      clipTrimmer.dispose();
      clipTrimmer = null;
    }
  }

  function disposeWave3Tools(): void {
    discardDeferredMount();
    stage.dispose();
    resetWave3Tools();
    pointEdit.dispose();
    slotAdoption.dispose();
    sceneInspector.dispose();
  }

  function renderRecordingControl(currentPreview: PreviewSessionInfo | null): void {
    const recordingActive = Boolean(stageRecording?.started && !stageRecording.finalizing);
    const recordParent = stageRecording
      ? (stageState.stageFullscreen ? dom.btnExitFullscreen.parentElement! : dom.btnStageMore.parentElement!)
      : dom.stageMorePopover;
    if (dom.btnRecordClip.parentElement !== recordParent) {
      const before = recordParent === dom.stageMorePopover ? dom.btnConsoleToggle
        : stageState.stageFullscreen ? dom.btnExitFullscreen : dom.btnStageMore;
      recordParent.insertBefore(dom.btnRecordClip, before);
    }
    dom.btnRecordClip.disabled = projectState.projectSwitching || (stageRecording
      ? !recordingActive : !currentPreview);
    dom.btnRecordClip.classList.toggle("is-recording", recordingActive);
    dom.btnRecordClip.classList.toggle("fullscreen-record", Boolean(stageRecording && stageState.stageFullscreen));
    dom.btnRecordClip.textContent = recordingActive
      ? `停止录制 · ${formatRecordingTimer(localState.stageRecordingSec)}`
      : stageRecording?.finalizing ? "正在保存录屏…" : stageRecording ? "正在启动录屏…" : "录制";
    syncStageFloatingHud();
  }

  function releasePendingMount(): void {
    if (deferredMountFrame !== null) {
      window.cancelAnimationFrame(deferredMountFrame);
      deferredMountFrame = null;
    }
    const deferred = localState.pendingMount;
    if (!deferred) return;
    localState.pendingMount = null;
    void deferred.settleCandidate?.(false).catch(() => false);
  }

  function resumeDeferredMount(): void {
    const deferred = localState.pendingMount;
    if (!deferred || deferredMountFrame !== null) return;
    const frame = window.requestAnimationFrame(() => {
      if (deferredMountFrame !== frame) return;
      deferredMountFrame = null;
      if (localState.pendingMount !== deferred) return;
      if (!isCurrentMount(deferred) || deferred.cancelled || deferred.signal?.aborted) {
        releasePendingMount();
        return;
      }
      if (!hasUsableStageBox()) return;
      localState.pendingMount = null;
      const run = deferred.resumeDraft ? deferred.resumeDraft() : mountPreviewRequest(deferred);
      void run.catch((err) => {
        if (isCurrentMount(deferred) && !/superseded/i.test(String(err))) {
          shell.showToast(`预览启动失败：${err instanceof Error ? err.message : String(err)}`, 3600);
        }
      });
    });
    deferredMountFrame = frame;
  }

  function isLiveStageUnderlayVisible(): boolean {
    return (
      shellState.activeTab === "game" ||
      (shellState.activeTab === "tuning" &&
        !stage.getAbState()?.active &&
        dom.stagePane.classList.contains("is-tuning-floating"))
    );
  }

  function deferMountForInactiveTab(): void {
    if (isLiveStageUnderlayVisible()) return;
    if (mountingStage) {
      const { request, controller } = mountingStage;
      if (settlingDraft?.request === request) return;
      if (!request.isLiveGrowth && isCurrentMount(request)) {
        localState.pendingMount = request;
      }
      controller.abort();
    }
  }

  let stageRecording: ActiveStageRecording | null = null;

  let deferredMountFrame: number | null = null;
  let mountingStage: {
    request: DeferredMountRequest;
    controller: AbortController;
    result?: ReturnType<SingleStageController["mount"]>;
  } | null = null;
  let settlingDraft: { request: DeferredMountRequest; done: Promise<void> } | null = null;

  function hasUsableStageBox(): boolean {
    if (!isLiveStageUnderlayVisible()) return false;
    const rect = dom.stageFrameBox.getBoundingClientRect();
    return rect.width >= 16 && rect.height >= 16 && getComputedStyle(dom.stageFrameBox).visibility === "visible";
  }

  function applyStageViewportPreset(preset: StageViewportPreset): void {
    const portrait = preset === "mobile-9x16";
    localState.viewportPreset = preset;
    stageState.mobileAspect = portrait;
    dom.stageFrameBox.dataset.stagePreset = preset;
    dom.stageFrameBox.classList.toggle("mobile-aspect", portrait);
    dom.btnAspectToggle.classList.toggle("active", portrait);
    const aspectLabel = dom.btnAspectToggle.querySelector(".stage-hud-btn-label");
    if (aspectLabel) {
      aspectLabel.textContent = portrait ? "桌面视角" : "手机视角";
    }
    const hudHint = document.getElementById("stage-hud-hint");
    if (hudHint) {
      hudHint.textContent = portrait ? "滑动 / 点击画面试玩" : "WASD / 方向键移动 · 点击画面试玩";
    }
    dom.diagStagePresetSelect.value = preset;
  }

  function applyStageAspectForSkeleton(skeletonId?: string): void {
    const portrait = isPortraitSkeleton(projectState.engineCatalog, skeletonId);
    applyStageViewportPreset(portrait ? "mobile-9x16" : "desktop-16x9");
  }

  function renderStageConsoleDrawer(): void {
    const entries = stage.getConsoleEntries();
    const errCount = entries.filter((e) => e.level === "error").length;
    const warnCount = entries.filter((e) => e.level === "warn").length;

    dom.btnConsoleToggle.classList.toggle("active", localState.consoleOpen);
    dom.consoleErrBadge.textContent = String(errCount);
    dom.consoleErrBadge.classList.toggle("hidden", errCount === 0);
    dom.consoleWarnBadge.textContent = String(warnCount);
    dom.consoleWarnBadge.classList.toggle("hidden", warnCount === 0);
    dom.stageMoreErrBadge.textContent = String(errCount);
    dom.stageMoreErrBadge.classList.toggle("hidden", errCount === 0);
    dom.stageMoreWarnBadge.textContent = String(warnCount);
    dom.stageMoreWarnBadge.classList.toggle("hidden", warnCount === 0);
    const counts = [errCount ? `${errCount} 条运行错误` : "", warnCount ? `${warnCount} 条警告` : ""].filter(Boolean);
    dom.btnStageMore.setAttribute("aria-label", ["更多舞台工具", ...counts].join("，"));
    dom.stageConsoleDrawer.classList.toggle("hidden", !localState.consoleOpen);

    for (const pill of dom.consoleFilterPills.querySelectorAll<HTMLButtonElement>("[data-console-filter]")) {
      pill.classList.toggle("active", pill.dataset.consoleFilter === localState.consoleFilter);
    }

    const canFix = Boolean(
      (errCount > 0 || warnCount > 0) &&
        projectState.snapshot &&
        !shell.isAnyWriteRunning() &&
        !stage.getAbState()?.active,
    );
    dom.btnConsoleSendAi.disabled = !canFix;

    if (!localState.consoleOpen) return;

    const filtered = entries.filter((e) => {
      if (localState.consoleFilter === "all") return true;
      if (localState.consoleFilter === "log") return e.level === "log" || e.level === "info";
      return e.level === localState.consoleFilter;
    });

    dom.stageConsoleList.replaceChildren();
    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "console-empty";
      empty.textContent =
        entries.length === 0 ? "当前预览无运行期日志或报错。" : "当前筛选条件下暂无日志。";
      dom.stageConsoleList.appendChild(empty);
      return;
    }

    for (const item of filtered) {
      const row = document.createElement("div");
      row.className = `console-entry level-${item.level}`;

      const top = document.createElement("div");
      top.className = "console-entry-top";

      const timeEl = document.createElement("span");
      timeEl.className = "console-time";
      const parsed = new Date(item.timestamp);
      timeEl.textContent = Number.isNaN(parsed.getTime())
        ? ""
        : parsed.toTimeString().slice(0, 8);

      const lvlEl = document.createElement("span");
      lvlEl.className = "console-level-tag";
      lvlEl.textContent =
        item.level === "error"
          ? "ERR"
          : item.level === "warn"
            ? "WARN"
            : item.level === "info"
              ? "INFO"
              : "LOG";

      const msgEl = document.createElement("span");
      msgEl.className = "console-entry-msg";
      msgEl.textContent = item.message;

      top.append(timeEl, lvlEl, msgEl);

      if (item.filename) {
        const locEl = document.createElement("span");
        locEl.className = "console-entry-loc";
        const shortFile = item.filename.split("/").pop() ?? item.filename;
        locEl.textContent = `${shortFile}${item.lineno !== undefined ? `:${item.lineno}` : ""}${item.colno !== undefined ? `:${item.colno}` : ""}`;
        top.appendChild(locEl);
      }

      row.appendChild(top);

      if (item.stack) {
        const pre = document.createElement("pre");
        pre.className = "console-entry-stack";
        pre.textContent = item.stack;
        row.appendChild(pre);
      }

      dom.stageConsoleList.appendChild(row);
    }
    dom.stageConsoleList.scrollTop = dom.stageConsoleList.scrollHeight;
  }

  async function handleSendConsoleErrorsToAi(): Promise<void> {
    const prompt = buildRuntimeConsoleRepairPrompt(stage.getConsoleEntries());
    if (!prompt) {
      shell.showToast("当前没有可发送给 AI 的报错或警告");
      return;
    }
    if (!context.settings.isAiReady()) {
      shell.showToast("请先连接 AI 引擎再发送运行期报错修复");
      void context.settings.openAiSettingsModal();
      return;
    }
    const errCount = stage.getConsoleEntries().filter((e) => e.level === "error").length;
    context.turns.setComposerMode("execute");
    context.stream.addNote("user", `修复运行期控制台报错（${errCount > 0 ? `${errCount} 条错误` : "运行期警告"}）`);
    await context.turns.runAiAgentTurn(prompt);
  }

  function positionStageMorePopover(): void {
    const anchor = dom.btnStageMore.getBoundingClientRect();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    if (!anchor.width || !anchor.height || anchor.right <= 0 || anchor.left >= viewport.width ||
        anchor.bottom <= 0 || anchor.top >= viewport.height) {
      setStageMoreOpen(false);
      return;
    }
    const { width, height } = dom.stageMorePopover.getBoundingClientRect();
    const layout = computeStageMorePopoverLayout(anchor, { width, height }, viewport);
    dom.stageMorePopover.style.right = `${layout.right}px`;
    dom.stageMorePopover.style.top = `${layout.top}px`;
    dom.stageMorePopover.dataset.placement = layout.placement;
  }

  function setStageMoreOpen(open: boolean): void {
    dom.btnStageMore.setAttribute("aria-expanded", String(open));
    if (open) {
      dom.stageMorePopover.classList.add("open");
      dom.stageMorePopover.showPopover();
      positionStageMorePopover();
    } else {
      if (dom.stageMorePopover.matches(":popover-open")) {
        dom.stageMorePopover.hidePopover();
      }
      dom.stageMorePopover.classList.remove("open");
      delete dom.stageMorePopover.dataset.placement;
    }
  }

  function setStageFullscreen(enabled: boolean): void {
    if (enabled && !stage.getCurrentPreview()) return;
    if (stageState.stageFullscreen === enabled) return;
    if (enabled && stageState.theatreMode) {
      setStageTheatreMode(false);
    }
    stageState.stageFullscreen = enabled;
    syncSceneInspectorVisibility();
    dom.appWindow.classList.toggle("stage-fullscreen", enabled);
    dom.btnExitFullscreen.classList.toggle("hidden", !enabled);
    dom.btnStageFullscreen.classList.toggle("active", enabled);
    setStageMoreOpen(false);
    shell.updateStatusChrome();
    if (enabled) {
      const reqFs = dom.appWindow.requestFullscreen?.bind(dom.appWindow);
      if (reqFs) {
        void Promise.resolve(reqFs()).catch(() => {});
      }
    } else if (typeof document !== "undefined" && document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {});
    }
  }

  let lanCopyFeedbackTimer: number | null = null;

  function resetLanCopyFeedback(): void {
    if (lanCopyFeedbackTimer !== null) {
      window.clearTimeout(lanCopyFeedbackTimer);
      lanCopyFeedbackTimer = null;
    }
    dom.btnLanCopyUrl.textContent = "复制链接";
    dom.btnLanCopyUrl.classList.remove("is-copied");
  }

  function applyLanModalSelectedUrl(pickedUrl: string, showSwitchHint: boolean): void {
    const info = stageState.lanPreview;
    if (!info || !info.active) return;
    const nextQrSvg = resolveLanQrSvgForUrl(info, pickedUrl);
    if (!nextQrSvg) return;
    resetLanCopyFeedback();
    dom.lanUrlInput.value = pickedUrl;
    dom.lanQrImg.src = formatQrSvgDataUrl(nextQrSvg);
    dom.lanQrImg.dataset.qrUrl = pickedUrl;
    if (showSwitchHint) {
      dom.lanAltIpHint.textContent = `已切换到 ${extractLanHostLabel(pickedUrl)}，上方二维码已同步更新`;
      dom.lanAltIpHint.classList.remove("hidden");
    } else {
      dom.lanAltIpHint.textContent = "";
      dom.lanAltIpHint.classList.add("hidden");
    }
  }

  function renderLanPreviewModal(): void {
    const info = stageState.lanPreview;
    dom.lanMetaLabel.textContent = "手机连同一个 Wi-Fi，微信或相机扫码即可试玩";
    dom.lanFootStatus.textContent = "30 分钟后自动关闭";
    if (!info || !info.active) {
      resetLanCopyFeedback();
      dom.lanQrCard.classList.add("hidden");
      dom.lanUrlControls.classList.add("hidden");
      dom.lanAltIpDetails.classList.add("hidden");
      dom.lanAltIpDetails.open = false;
      dom.lanQrImg.removeAttribute("src");
      delete dom.lanQrImg.dataset.qrUrl;
      dom.lanUrlInput.value = "";
      dom.lanUrlSelect.replaceChildren();
      return;
    }
    dom.lanStatusText.classList.add("hidden");
    dom.lanStatusText.textContent = "";
    dom.lanQrCard.classList.remove("hidden");
    dom.lanUrlControls.classList.remove("hidden");

    const urls = [...new Set([info.url, ...info.allUrls])].filter((url) => resolveLanQrSvgForUrl(info, url));
    dom.lanUrlSelect.replaceChildren();
    for (let i = 0; i < urls.length; i++) {
      const u = urls[i]!;
      const opt = document.createElement("option");
      opt.value = u;
      const hostLabel = extractLanHostLabel(u);
      opt.textContent = i === 0 ? `${hostLabel}（推荐）` : hostLabel;
      dom.lanUrlSelect.appendChild(opt);
    }
    dom.lanUrlSelect.value = info.url;
    dom.lanAltIpDetails.open = false;
    dom.lanAltIpDetails.classList.toggle("hidden", urls.length <= 1);
    dom.lanUrlSelectWrap.classList.toggle("hidden", urls.length <= 1);
    applyLanModalSelectedUrl(info.url, false);
  }

  async function openLanPreviewModal(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) return;
    if (typeof desktop.startLanPreview !== "function") {
      shell.showToast("当前宿主暂不支持手机扫码试玩");
      return;
    }
    const origSessionId = snap.projectSessionId;
    const seq = ++localState.lanPreviewSeq;
    const isCurrent = () =>
      seq === localState.lanPreviewSeq &&
      projectState.snapshot?.projectSessionId === origSessionId &&
      !projectState.projectSwitching;
    dom.lanPreviewModal.classList.add("open");
    dom.lanPreviewModal.setAttribute("aria-hidden", "false");
    dom.lanMetaLabel.textContent = "手机连同一个 Wi-Fi，微信或相机扫码即可试玩";
    dom.lanStatusText.textContent = "正在准备扫码试玩链接…";
    dom.lanStatusText.classList.remove("hidden");
    dom.lanQrCard.classList.add("hidden");
    dom.lanUrlControls.classList.add("hidden");
    dom.lanAltIpDetails.classList.add("hidden");
    dom.lanAltIpDetails.open = false;

    try {
      const cur = stage.getCurrentPreview();
      const rev = cur?.revision ?? snap.pointers.previewRev ?? undefined;
      const info = await desktop.startLanPreview({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        ...(rev !== undefined ? { revision: rev } : {}),
        ...(cur ? { seed: cur.seed, sceneId: cur.sceneId } : {}),
      });
      if (!isCurrent()) {
        if (
          seq === localState.lanPreviewSeq &&
          projectState.snapshot?.projectSessionId !== origSessionId &&
          typeof desktop.stopLanPreview === "function"
        ) {
          void desktop.stopLanPreview().catch(() => {});
        }
        return;
      }
      stageState.lanPreview = info;
      renderLanPreviewModal();
      shell.updateStatusChrome();
    } catch (err) {
      if (!isCurrent()) return;
      stageState.lanPreview = null;
      renderLanPreviewModal();
      dom.lanStatusText.textContent = `启动扫码试玩失败：${err instanceof Error ? err.message : String(err)}`;
      dom.lanStatusText.classList.remove("hidden");
      shell.updateStatusChrome();
    }
  }

  function closeLanPreviewModal(): void {
    dom.lanPreviewModal.classList.remove("open");
    dom.lanPreviewModal.setAttribute("aria-hidden", "true");
  }

  async function stopLanPreviewSession(): Promise<void> {
    const seq = ++localState.lanPreviewSeq;
    try {
      if (typeof desktop.stopLanPreview === "function") {
        await desktop.stopLanPreview();
      }
      if (seq !== localState.lanPreviewSeq) return;
      stageState.lanPreview = null;
      renderLanPreviewModal();
      closeLanPreviewModal();
      shell.updateStatusChrome();
      shell.showToast("已停止局域网扫码共享");
    } catch (err) {
      shell.showToast(`停止局域网共享失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function applyProfilerHealthClass(target: HTMLElement, health: StageProfilerHealth): void {
    target.classList.toggle("good", health === "good");
    target.classList.toggle("warn", health === "warn");
    target.classList.toggle("bad", health === "bad");
  }

  function formatProfilerFps(fps: number): string {
    const rounded = Math.round(fps * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  }

  function renderProfilerReadouts(sample: StageProfilerSample | null): void {
    const health: StageProfilerHealth = sample?.health ?? "unknown";
    const estimated = sample?.source === "estimated";
    dom.diagFps.textContent = sample && sample.fps !== null
      ? `${formatProfilerFps(sample.fps)} ${estimated ? "tick/s" : "FPS"}`
      : "--";
    dom.diagFps.title =
      sample?.source === "estimated"
        ? "每秒模拟 Tick（估算）"
        : sample?.source === "perf"
          ? "游戏报告的渲染帧率"
          : "暂无渲染或模拟速率数据";
    dom.diagFrametime.textContent =
      sample && sample.frameTimeMs !== null
        ? `${sample.frameTimeMs.toFixed(1)} ${estimated ? "ms/tick" : "ms"}`
        : "--";
    dom.diagFrametime.title = estimated ? "每个模拟 Tick 的估算耗时" : "每帧渲染耗时";
    dom.diagMemory.textContent =
      sample !== null && sample.heapUsedMb !== null ? `${sample.heapUsedMb.toFixed(1)} MB` : "--";
    applyProfilerHealthClass(dom.diagFps, health);
    applyProfilerHealthClass(dom.diagFrametime, health);
  }

  function resetStageProfiler(): void {
    localState.profilerSample = null;
    renderProfilerReadouts(null);
  }

  function renderDiagnosticsDrawer(): void {
    const inAb = Boolean(stage.getAbState()?.active);
    renderDraftPreviewBar();
    const sessionId = projectState.snapshot?.projectSessionId ?? null;
    if (sessionId !== localState.profilerProjectSessionId) {
      localState.profilerProjectSessionId = sessionId;
      resetStageProfiler();
    }
    if (stageState.mobileAspect && localState.viewportPreset !== "mobile-9x16") {
      localState.viewportPreset = "mobile-9x16";
      dom.stageFrameBox.dataset.stagePreset = "mobile-9x16";
    } else if (!stageState.mobileAspect && localState.viewportPreset === "mobile-9x16") {
      localState.viewportPreset = "desktop-16x9";
      dom.stageFrameBox.dataset.stagePreset = "desktop-16x9";
    }
    dom.diagStagePresetSelect.value = localState.viewportPreset;
    dom.diagStagePresetSelect.disabled = inAb;
    dom.stageDiagDrawer.classList.toggle("hidden", !localState.diagnosticsOpen);
    dom.btnDiagnosticsToggle.classList.toggle("active", localState.diagnosticsOpen);
    if (!localState.diagnosticsOpen) return;
    const curPrev = stage.getCurrentPreview();
    const proj = curPrev ? stage.getLastProjection() : null;
    dom.diagRevision.textContent = curPrev ? (curPrev.isDraft || curPrev.revision === null ? "草稿" : `v${curPrev.revision}`) : "--";
    dom.diagPhase.textContent = proj?.phase ?? "--";
    dom.diagScene.textContent = proj?.sceneId ?? curPrev?.sceneId ?? "--";
    dom.diagTick.textContent = String(proj?.tick ?? 0);
    dom.diagSeed.textContent = String(proj?.seed ?? curPrev?.seed ?? "--");
    dom.diagScore.textContent = String(proj?.score ?? 0);
    dom.diagObjects.textContent = String(proj?.objects?.length ?? 0);
    dom.diagViewport.textContent = proj?.viewport
      ? `${proj.viewport.cssWidth}×${proj.viewport.cssHeight} @${proj.viewport.dpr}x`
      : "--";
    dom.diagBridge.textContent = stage.getBridgeMode();
    if (!curPrev || !proj) {
      resetStageProfiler();
    } else {
      if (!localState.profilerSample) {
        localState.profilerSample = computeStageProfilerSample(null, proj, performance.now());
      }
      renderProfilerReadouts(localState.profilerSample);
    }
  }

  async function captureStageFreezeUrl(): Promise<string | null> {
    const rect = dom.stageFrameBox.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return null;
    const res = await desktop.captureStageFrame({
      rect: {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      },
    });
    return res.dataUrl;
  }

  async function captureCurrentThumbnail(): Promise<string | undefined> {
    try {
      const preview = stage.getCurrentPreview();
      const generation = stage.getMountGeneration();
      const projection = stage.getLastProjection();
      if (!preview?.candidateId || !hasUsableStageBox() || projection?.seed !== preview.seed ||
          projection.sceneId !== preview.sceneId) return undefined;
      const rect = dom.stageFrameBox.getBoundingClientRect();
      const dataUrl = await captureStageFreezeUrl();
      const after = dom.stageFrameBox.getBoundingClientRect();
      if (!dataUrl?.startsWith("data:image/png;base64,") || stage.getCurrentPreview() !== preview ||
          stage.getMountGeneration() !== generation || stage.getLastProjection()?.tick !== projection.tick ||
          rect.x !== after.x || rect.y !== after.y || rect.width !== after.width || rect.height !== after.height) return undefined;
      const image = new Image();
      image.src = dataUrl;
      await image.decode();
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 256 / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx || stage.getMountGeneration() !== generation) return undefined;
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/webp", 0.88);
    } catch {
      return undefined;
    }
  }

  function setFreezeFrame(dataUrl: string | null): void {
    if (dataUrl) {
      dom.freezeOverlay.src = dataUrl;
      dom.freezeOverlay.classList.add("visible");
    } else {
      dom.freezeOverlay.classList.remove("visible");
      dom.freezeOverlay.removeAttribute("src");
    }
  }

  async function captureCandidateFreeze(): Promise<string | null> {
    if (!stage.getCurrentPreview()) return null;
    const dataUrl = await captureStageFreezeUrl();
    if (!dataUrl?.startsWith("data:image/png;base64,") || dataUrl.length > 16_000_000) return null;
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    return dataUrl;
  }

  function isCurrentMount(request: DeferredMountRequest): boolean {
    return request.requestSeq === localState.mountRequestSeq &&
      request.projectSessionId === projectState.snapshot?.projectSessionId &&
      (!request.abCommit || request.abCommit.reqSeq === localState.abRequestSeq);
  }

  async function mountPreviewRevision(opts: PreviewMountOptions = {}): Promise<PreviewSessionInfo | null> {
    const snap = projectState.snapshot;
    if (!snap) return null;
    if (settlingDraft?.request.projectSessionId === snap.projectSessionId) {
      await settlingDraft.done;
      if (projectState.projectSwitching || projectState.snapshot?.projectSessionId !== snap.projectSessionId) return null;
    }
    if (opts.projectSessionId && opts.projectSessionId !== snap.projectSessionId) {
      return null;
    }
    if (opts.abCommit && opts.abCommit.reqSeq !== localState.abRequestSeq) {
      return null;
    }
    const requestSeq = ++localState.mountRequestSeq;
    releasePendingMount();
    mountingStage?.controller.abort();
    return mountPreviewRequest({
      ...opts,
      requestSeq,
      projectSessionId: snap.projectSessionId,
    });
  }

  async function reloadActivePreview(projectSessionId: string): Promise<void> {
    const preview = stage.getCurrentPreview();
    if (!preview || preview.projectSessionId !== projectSessionId ||
        projectState.snapshot?.projectSessionId !== projectSessionId || mountingStage) return;
    await mountPreviewRevision({ preview, projectSessionId, captureFreeze: true, muted: stage.isPreviewMuted() });
  }

  function renderDraftPreviewBar(): void {
    const sessionId = projectState.snapshot?.projectSessionId;
    const request = localState.draftRequest ?? (localState.pendingMount?.resumeDraft ? localState.pendingMount : null);
    const pending = Boolean(request && isCurrentMount(request) && !request.cancelled);
    const pendingLiveGrowth = Boolean(pending && request?.isLiveGrowth);
    const mounted = stage.getCurrentPreview();
    const showingDraft = Boolean(mounted?.isDraft && mounted.projectSessionId === sessionId);
    const suppressForLiveGrowth = Boolean(
      pendingLiveGrowth ||
      (showingDraft && context.liveGrowth?.isSuppressingDraftBar(mounted)),
    );
    dom.draftPreviewBar.classList.toggle("hidden", suppressForLiveGrowth || (!pending && !showingDraft));
    dom.draftPreviewStatus.textContent = pending ? "正在构建草稿…" : "草稿预览 · 未保存";
    dom.btnStopDraftPreview.textContent = pending ? "取消构建" : "退出预览";
  }

  async function replayEditableDraftState(
    snap: StudioProjectSnapshot,
    request: DeferredMountRequest,
  ): Promise<boolean> {
    if (context.creatorSession?.isSupported() && !stage.getAbState()?.active) {
      const replay = await context.creatorSession.replayDraftStateToStage(snap);
      if (!isCurrentMount(request)) return false;
      if (!replay.allAcked) {
        if (context.creatorSession.getRecoveryState().degraded) {
          shell.showToast("草稿会话暂不可用，当前版本仍可试玩", 4000);
        } else if (context.creatorSession.hasDirtyDraft()) {
          shell.showToast("草稿已保存，舞台恢复尚未全部确认，请重试预览", 4000);
        }
      }
      return true;
    }
    const dirty = context.tuning.getDirtyPatch();
    if (Object.keys(dirty).length > 0 && !stage.getAbState()?.active) {
      await stage.bridge.tune(dirty);
      if (!isCurrentMount(request)) return false;
    }
    return true;
  }

  async function resolveRestorablePreview(
    snap: StudioProjectSnapshot,
    previous: PreviewSessionInfo,
    request: DeferredMountRequest,
  ): Promise<PreviewSessionInfo | null> {
    if (
      !isCurrentMount(request) ||
      projectState.projectSwitching ||
      projectState.snapshot?.projectSessionId !== snap.projectSessionId
    ) {
      return null;
    }
    if (!previous.isDraft) {
      const restarted = await desktop.startPreview({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        ...(previous.revision !== null ? { revision: previous.revision } : {}),
        seed: previous.seed,
        sceneId: previous.sceneId,
      });
      return restarted.projectSessionId === snap.projectSessionId ? restarted : null;
    }
    if (previous.candidateId && desktop.startDraftPreview) {
      try {
        const restarted = await desktop.startDraftPreview({
          projectId: snap.project.projectId,
          projectSessionId: snap.projectSessionId,
          expectedBaseRevision: snap.pointers.previewRev ?? 0,
          expectedBaseCasVersion: snap.pointers.casVersion,
          candidateId: previous.candidateId,
        });
        if (!restarted.superseded && restarted.projectSessionId === snap.projectSessionId) {
          return { ...restarted, revision: restarted.baseRevision, isPrebuiltSample: false };
        }
      } catch {
        // Candidate may have been evicted; fall back to the formal sealed revision below.
      }
    }
    if (snap.pointers.previewRev !== null || snap.project.skeletonId !== "blank") {
      const fallback = await desktop.startPreview({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        ...(snap.pointers.previewRev !== null ? { revision: snap.pointers.previewRev } : {}),
        seed: previous.seed,
        sceneId: previous.sceneId,
      });
      return fallback.projectSessionId === snap.projectSessionId ? fallback : null;
    }
    return null;
  }

  async function restoreVerifiedFallbackPreview(
    snap: StudioProjectSnapshot,
    previous: PreviewSessionInfo,
    muted: boolean,
    previousSelection: string | undefined,
    request: DeferredMountRequest,
  ): Promise<PreviewSessionInfo | null> {
    if (
      !isCurrentMount(request) ||
      projectState.projectSwitching ||
      projectState.snapshot?.projectSessionId !== snap.projectSessionId
    ) {
      return null;
    }
    const restoreTarget = request.deferredHostLease || previous.isDraft
      ? previous
      : await resolveRestorablePreview(snap, previous, request).catch(() => previous);
    if (!restoreTarget || !isCurrentMount(request) || projectState.projectSwitching) return null;
    const isCandidate = Boolean(restoreTarget.candidateId);
    const viewingWorkspace = !isCandidate && !restoreTarget.isDraft &&
      restoreTarget.revision === snap.pointers.previewRev;
    const tuningSpecs = viewingWorkspace ? snap.config?.specs : undefined;
    const restored = await stage.mount(dom.stageFrame, {
      preview: restoreTarget,
      enableBridge: true,
      muted,
      onFreezeFrame: setFreezeFrame,
      canMount: () => isCurrentMount(request) && !projectState.projectSwitching,
      ...(tuningSpecs ? { tuningSpecs } : {}),
    }).catch(() => null);
    if (!restored?.mounted || !isCurrentMount(request)) return null;
    await restorePreviewEditsAndSelection(snap, restored.preview, previousSelection, request);
    return restored.preview;
  }

  async function restorePreviewEditsAndSelection(
    snap: StudioProjectSnapshot,
    restored: PreviewSessionInfo,
    previousSelection: string | undefined,
    request: DeferredMountRequest,
  ): Promise<void> {
    const bridgeConnected = stage.getBridgeMode() === "connected";
    if (shouldReplayCommittedDraftPatches({
      abActive: Boolean(stage.getAbState()?.active),
      isCandidatePreview: Boolean(restored.candidateId),
      bridgeConnected,
      viewingWorkspaceRevision: !restored.isDraft && restored.revision === snap.pointers.previewRev,
      aiPreviewPending: stageState.aiPreviewPending,
    })) {
      await replayEditableDraftState(snap, request).catch(() => false);
    }
    if (!isCurrentMount(request) || stage.getCurrentPreview() !== restored) return;
    if (previousSelection && bridgeConnected) void stage.bridge.select(previousSelection);
    shell.updateStatusChrome();
    renderDraftPreviewBar();
  }

  async function startDraftPreview(
    edits: NonNullable<DraftPreviewRequest["edits"]>,
    candidateId?: string,
    opts?: StartDraftPreviewOptions,
  ): Promise<PreviewSessionInfo | null> {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || !desktop.startDraftPreview || !desktop.stopDraftPreview) return null;
    if (settlingDraft?.request.projectSessionId === snap.projectSessionId) {
      await settlingDraft.done;
      if (projectState.projectSwitching || projectState.snapshot?.projectSessionId !== snap.projectSessionId) return null;
    }
    const isLiveGrowth = Boolean(opts?.isLiveGrowth);
    if (opts?.signal?.aborted) return null;
    if (isLiveGrowth && (!desktop.settleDraftPreview || opts?.canSwap?.() === false || !hasUsableStageBox())) return null;
    const useDeferredHostLease = Boolean(candidateId && desktop.settleDraftPreview);
    const previousBeforeStart = stage.getRollbackPreview();
    const previousSelectionBeforeStart = stageState.selectedObject?.objectId;
    const previousMutedBeforeStart = stage.isPreviewMuted();
    const request: DeferredMountRequest = {
      requestSeq: ++localState.mountRequestSeq,
      projectSessionId: snap.projectSessionId,
      captureFreeze: opts?.captureFreeze ?? Boolean(previousBeforeStart),
      deferStageCommit: true,
      deferredHostLease: useDeferredHostLease,
      requireFreezeFrame: isLiveGrowth,
      ...(candidateId ? { candidateId } : {}),
      ...(opts?.muted !== undefined
        ? { muted: opts.muted }
        : previousBeforeStart ? { muted: previousMutedBeforeStart } : {}),
      ...(isLiveGrowth ? { isLiveGrowth: true } : {}),
      ...(opts?.canSwap ? { canSwap: opts.canSwap } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(!isLiveGrowth ? {
        resumeDraft: () => startDraftPreview(edits, candidateId, opts),
      } : {}),
    };
    localState.draftRequest = request;
    releasePendingMount();
    if (mountingStage && mountingStage.request.projectSessionId === snap.projectSessionId) {
      mountingStage.controller.abort();
    }
    renderDraftPreviewBar();
    let candidateAccepted = false;
    let confirmationRejected = false;
    let rejectLease: Promise<boolean> | undefined;
    let finishSettlement: (() => void) | undefined;
    try {
      const info = await desktop.startDraftPreview({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        expectedBaseRevision: snap.pointers.previewRev ?? 0,
        expectedBaseCasVersion: snap.pointers.casVersion,
        ...(candidateId ? { candidateId } : { edits, tuningPatch: context.tuning.getDirtyPatch() }),
        ...(useDeferredHostLease ? { deferActivation: true } : {}),
      });
      if (info.superseded) {
        if (
          !request.cancelled &&
          isCurrentMount(request) &&
          !stage.getCurrentPreview() &&
          previousBeforeStart &&
          previousBeforeStart.projectSessionId === snap.projectSessionId &&
          !projectState.projectSwitching
        ) {
          await restoreVerifiedFallbackPreview(
            snap,
            previousBeforeStart,
            previousMutedBeforeStart,
            previousSelectionBeforeStart,
            request,
          );
        }
        return null;
      }
      if (useDeferredHostLease) {
        request.settleCandidate = async (accept) => {
          if (accept) {
            if (request.cancelled || request.signal?.aborted || projectState.projectSwitching ||
                !isCurrentMount(request) || request.canSwap?.() === false) return false;
            // A positive ACK may retire the previous server immediately. Finish publishing the
            // verified frame before another preview request can change host or renderer state.
            const done = new Promise<void>((resolve) => { finishSettlement = resolve; });
            settlingDraft = { request, done };
            const result = await desktop.settleDraftPreview!({
              projectId: snap.project.projectId,
              projectSessionId: snap.projectSessionId,
              draftGeneration: info.draftGeneration,
              accept: true,
            });
            candidateAccepted ||= result;
            confirmationRejected = !result;
            return result;
          }
          if (candidateAccepted) return false;
          return rejectLease ??= desktop.settleDraftPreview!({
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
            draftGeneration: info.draftGeneration,
            accept: false,
          });
        };
      } else {
        // Non-candidate code-draft previews only use digest-pinned `pm:preview:frameReady`
        // negotiation when the host returns a sealed artifact digest + bridge nonce.
        // Unsealed preview hosts without a digest still keep load, bridge, runtime-error,
        // and rollback protection via `candidateSwap`.
        if (!candidateId && !isLiveGrowth) {
          request.requireFrameReady = Boolean(info.artifactDigestHex && info.bridgeNonce);
        }
        request.settleCandidate = async (accept) => {
          if (accept) {
            candidateAccepted = true;
            return true;
          }
          if (candidateAccepted) return false;
          return rejectLease ??= (async () => {
            if (isCurrentMount(request) && !projectState.projectSwitching) await desktop.stopDraftPreview?.({
              projectId: snap.project.projectId,
              projectSessionId: snap.projectSessionId,
            }).catch(() => {});
            return false;
          })();
        };
        request.restorePreviousPreview = async (previous) =>
          resolveRestorablePreview(snap, previous, request);
      }
      if (!isCurrentMount(request) || request.cancelled || request.signal?.aborted || projectState.projectSwitching) return null;
      request.preview = { ...info, revision: info.baseRevision, isPrebuiltSample: false };
      if (!isLiveGrowth) shell.setActiveTab("game");
      const mounted = await mountPreviewRequest(request);
      if (confirmationRejected) throw new Error("Candidate mount confirmation was rejected");
      return mounted;
    } catch (err) {
      const current = stage.getCurrentPreview();
      let restoredPrevious = Boolean(
        previousBeforeStart &&
        current &&
        current.origin === previousBeforeStart.origin &&
        current.artifactDigestHex === previousBeforeStart.artifactDigestHex,
      );
      if (
        !restoredPrevious &&
        !request.cancelled &&
        isCurrentMount(request) &&
        !current &&
        previousBeforeStart &&
        previousBeforeStart.projectSessionId === snap.projectSessionId &&
        !projectState.projectSwitching
      ) {
        const restored = await restoreVerifiedFallbackPreview(
          snap,
          previousBeforeStart,
          previousMutedBeforeStart,
          previousSelectionBeforeStart,
          request,
        );
        restoredPrevious = Boolean(restored);
      }
      if (!isLiveGrowth && !request.cancelled && isCurrentMount(request) && !/superseded/i.test(String(err))) {
        shell.showToast(
          formatDeferredPreviewFailureMessage(err, Boolean(candidateId), restoredPrevious),
          4200,
        );
      }
      return null;
    } finally {
      try {
        if (!candidateAccepted) await request.settleCandidate?.(false).catch(() => false);
        if (localState.draftRequest === request) localState.draftRequest = null;
        if (localState.pendingMount === request) resumeDeferredMount();
        renderDraftPreviewBar();
      } finally {
        if (settlingDraft?.request === request) settlingDraft = null;
        finishSettlement?.();
      }
    }
  }

  async function stopDraftPreview(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !desktop.stopDraftPreview) return;
    const pending = localState.draftRequest ?? localState.pendingMount;
    if (pending?.deferredHostLease && isCurrentMount(pending)) {
      if (settlingDraft?.request === pending) {
        await settlingDraft.done;
        return;
      }
      pending.cancelled = true;
      localState.draftRequest = null;
      releasePendingMount();
      renderDraftPreviewBar();
      if (mountingStage?.request === pending) {
        const { controller, result } = mountingStage;
        controller.abort();
        await result?.catch(() => null);
      } else {
        const previous = stage.getRollbackPreview();
        if (!stage.getCurrentPreview() && previous) {
          await restoreVerifiedFallbackPreview(snap, previous, stage.isPreviewMuted(), stageState.selectedObject?.objectId, pending);
        }
      }
      return;
    }
    const restorePreview = Boolean(
      stage.getCurrentPreview()?.isDraft ||
      (!stage.getCurrentPreview() && stage.getRollbackPreview()) ||
      localState.pendingMount?.preview?.isDraft,
    );
    cancelStageRecording();
    closeStageAnnotator();
    if (restorePreview) {
      setSceneInspectorOpen(false);
      resetSceneInspector();
    }
    const requestSequence = ++localState.mountRequestSeq;
    localState.draftRequest = null;
    releasePendingMount();
    mountingStage?.controller.abort();
    renderDraftPreviewBar();
    try {
      const stopped = await desktop.stopDraftPreview({ projectId: snap.project.projectId, projectSessionId: snap.projectSessionId });
      if ((restorePreview || stopped.stoppedActiveDraft) &&
          requestSequence === localState.mountRequestSeq && shell.isCurrentWorkspaceRevision(snap)) {
        if (snap.pointers.previewRev === null && snap.project.skeletonId === "blank") {
          await stage.unmount(dom.stageFrame);
          context.projects.renderBlankStageBanner();
          shell.updateStatusChrome();
        } else {
          await mountPreviewRevision({ projectSessionId: snap.projectSessionId, captureFreeze: true });
        }
      }
    } catch (err) {
      if (requestSequence === localState.mountRequestSeq && shell.isCurrentWorkspaceRevision(snap)) {
        shell.showToast(`退出草稿预览失败：${err instanceof Error ? err.message : String(err)}`, 3600);
      }
    }
  }

  async function playLatestAiRevision(snap: StudioProjectSnapshot): Promise<void> {
    if (!shell.isCurrentWorkspaceRevision(snap) || snap.pointers.previewRev === null || shell.isAnyWriteRunning()) return;
    shell.setActiveTab("game");
    try {
      if (stage.getAbState()?.active) {
        await exitAbCompare();
      } else {
        await mountPreviewRevision({ projectSessionId: snap.projectSessionId, revision: snap.pointers.previewRev, captureFreeze: true });
      }
    } catch (err) {
      if (shell.isCurrentWorkspaceRevision(snap)) {
        shell.showToast(`试玩启动失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async function mountPreviewRequest(request: DeferredMountRequest): Promise<PreviewSessionInfo | null> {
    const snap = projectState.snapshot;
    const canMount = () => {
      if (!isCurrentMount(request) || request.cancelled || request.signal?.aborted) return false;
      if (hasUsableStageBox() && (!request.isLiveGrowth || shellState.activeTab === "game")) return true;
      if (!request.isLiveGrowth) localState.pendingMount = request;
      return false;
    };
    if (!snap || !canMount()) return null;

    const preview = request.preview ?? await desktop.startPreview({
      projectId: snap.project.projectId,
      projectSessionId: request.projectSessionId,
      ...(request.revision !== undefined ? { revision: request.revision } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
      ...(request.sceneId !== undefined ? { sceneId: request.sceneId } : {}),
    });
    request.preview = preview;
    if (preview.projectSessionId !== request.projectSessionId || !canMount()) return null;

    const deferStageCommit = Boolean(request.deferStageCommit || request.settleCandidate || request.isLiveGrowth);
    if (!deferStageCommit) {
      dom.welcomeOverlay.classList.add("hidden");
      dom.godotStageBanner.classList.add("hidden");
      if (preview.isDraft) dom.blankStageBanner.classList.add("hidden");
      clearSelectionUi();
      resetStageProfiler();
    }

    const controller = new AbortController();
    const mounting: NonNullable<typeof mountingStage> = { request, controller };
    mountingStage = mounting;
    const ab = request.abCommit;
    const previousSelection = stageState.selectedObject?.objectId;
    const isCandidatePreview = Boolean(preview.candidateId || request.candidateId || request.isLiveGrowth);
    const viewingWorkspaceRevision = !isCandidatePreview && preview.revision === snap.pointers.previewRev;
    const tuningSpecs = viewingWorkspaceRevision ? snap.config?.specs : undefined;
    let mounted: Awaited<ReturnType<SingleStageController["mount"]>>;
    let restored: PreviewSessionInfo | undefined;
    try {
      mounting.result = stage.mount(dom.stageFrame, {
        preview,
        enableBridge: true,
        muted: Boolean(request.muted),
        captureFreezeFrame: Boolean(request.captureFreeze),
        onFreezeFrame: setFreezeFrame,
        captureRect: request.isLiveGrowth ? captureCandidateFreeze : captureStageFreezeUrl,
        canMount,
        signal: request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal,
        ...(request.settleCandidate ? { candidateSwap: {
          canLeaveCurrentFrame: () => request.canSwap?.() !== false,
          canRestore: () =>
            isCurrentMount(request) &&
            !projectState.projectSwitching &&
            projectState.snapshot?.projectSessionId === request.projectSessionId,
          preserveRollback: () =>
            !projectState.projectSwitching &&
            projectState.snapshot?.projectSessionId === request.projectSessionId,
          settle: request.settleCandidate,
          onRestored: (preview) => { restored = preview; },
          ...(request.requireFreezeFrame !== undefined
            ? { requireFreezeFrame: request.requireFreezeFrame }
            : {}),
          ...(request.requireFrameReady !== undefined
            ? { requireFrameReady: request.requireFrameReady }
            : {}),
          ...(request.restorePreviousPreview
            ? { restorePreview: request.restorePreviousPreview }
            : {}),
        } } : {}),
        ...(tuningSpecs ? { tuningSpecs } : {}),
        ...(ab ? {
          abState: {
            active: true,
            revA: ab.revA,
            revB: ab.revB,
            showing: ab.side,
            seed: ab.seed,
            sceneId: ab.sceneId,
            displayedConfigValues: { ...ab.displayedConfigValues },
          },
        } : {}),
      });
      mounted = await mounting.result;
    } finally {
      if (mountingStage === mounting) mountingStage = null;
      if (restored && isCurrentMount(request)) {
        await restorePreviewEditsAndSelection(snap, restored, previousSelection, request);
      }
    }
    if (!mounted.mounted || !isCurrentMount(request)) return null;
    if (deferStageCommit) {
      dom.welcomeOverlay.classList.add("hidden");
      dom.godotStageBanner.classList.add("hidden");
      if (request.isLiveGrowth || preview.isDraft) dom.blankStageBanner.classList.add("hidden");
      clearSelectionUi();
      resetStageProfiler();
    }
    if (
      shouldReplayCommittedDraftPatches({
        abActive: Boolean(ab),
        isCandidatePreview,
        bridgeConnected: mounted.bridge.mode === "connected",
        viewingWorkspaceRevision,
        aiPreviewPending: stageState.aiPreviewPending,
      })
    ) {
      const stillCurrent = await replayEditableDraftState(snap, request);
      if (!stillCurrent) return null;
    }

    if (!ab && !preview.isDraft && stageState.aiPreviewPending && preview.revision === projectState.snapshot?.pointers.previewRev) {
      stageState.aiPreviewPending = false;
      context.stream.renderStream();
    }
    if (localState.draftRequest === request) localState.draftRequest = null;
    shell.updateStatusChrome();
    context.tuning.renderTuningPanel();
    context.revisions.renderVersionPopover();
    context.liveGrowth?.syncProjectSnapshot(projectState.snapshot, preview);
    renderDraftPreviewBar();
    return preview;
  }

  async function mountAbSide(
    reqSeq: number,
    side: "A" | "B",
    revA: number,
    revB: number,
    seed: number,
    sceneId: string,
  ): Promise<boolean> {
    const snap = projectState.snapshot;
    if (!snap) return false;
    const targetRev = side === "A" ? revA : revB;

    try {
      const summary = await desktop.getRevisionSummary({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        revision: targetRev,
        includeFileDiff: false,
      });
      if (reqSeq !== localState.abRequestSeq || projectState.snapshot?.projectSessionId !== snap.projectSessionId) {
        return false;
      }

      const preview = await mountPreviewRevision({
        projectSessionId: snap.projectSessionId,
        revision: targetRev,
        seed,
        sceneId,
        captureFreeze: true,
        abCommit: {
          reqSeq,
          revA,
          revB,
          side,
          seed,
          sceneId,
          displayedConfigValues: { ...summary.configValues },
        },
      });
      return Boolean(preview);
    } catch (err) {
      if (reqSeq !== localState.abRequestSeq || /superseded/i.test(String(err))) {
        return false;
      }
      shell.showToast(`A/B 切换失败：${err instanceof Error ? err.message : String(err)}`, 3600);
      return false;
    }
  }

  async function startAbCompare(revA: number, revB: number): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || revA === revB || shell.isAnyWriteRunning() || shell.isSyncPendingSnapshot(snap)) return;
    const curPreview = stage.getCurrentPreview();
    const seed = curPreview?.seed ?? 42;
    const sceneId = curPreview?.sceneId ?? "cove-main";

    // Snapshot user's editable draft before locking into read-only A/B compare
    if (!tuningState.savedPreAbDraft) {
      tuningState.savedPreAbDraft = {
        draftValues: { ...tuningState.draftValues },
        dirtyKeys: [...tuningState.dirtyKeys],
      };
    }

    const reqSeq = ++localState.abRequestSeq;
    slotAdoption.closePopover();
    shell.setActiveTab("game");
    stage.setAbState({
      active: true,
      revA,
      revB,
      showing: "A",
      seed,
      sceneId,
      displayedConfigValues: null,
    });
    context.tuning.renderTuningPanel();
    shell.updateStatusChrome();

    // Wait a frame if tab just became visible so stage box has real dimensions
    await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
    const ok = await mountAbSide(reqSeq, "A", revA, revB, seed, sceneId);
    if (ok) {
      shell.showToast(`单舞台只读 A/B 对比中：v${revA} ↔ v${revB}（同 seed=${seed}）`);
    }
  }

  async function switchAbSide(side: "A" | "B"): Promise<void> {
    const ab = stage.getAbState();
    if (!ab || !ab.active) return;
    const reqSeq = ++localState.abRequestSeq;
    await mountAbSide(reqSeq, side, ab.revA, ab.revB, ab.seed, ab.sceneId);
  }

  async function exitAbCompare(): Promise<void> {
    const snap = projectState.snapshot;
    const ab = stage.getAbState();
    localState.abRequestSeq++;
    stage.setAbState(null);

    if (tuningState.savedPreAbDraft) {
      tuningState.draftValues = { ...tuningState.savedPreAbDraft.draftValues };
      tuningState.dirtyKeys = new Set(tuningState.savedPreAbDraft.dirtyKeys);
      tuningState.savedPreAbDraft = null;
    }

    context.tuning.renderTuningPanel();
    shell.updateStatusChrome();
    if (snap && snap.pointers.previewRev !== null && ab) {
      await mountPreviewRevision({
        revision: snap.pointers.previewRev,
        seed: ab.seed,
        sceneId: ab.sceneId,
        captureFreeze: true,
      });
    }
  }

  async function handleCaptureProjectCover(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !stage.getCurrentPreview() || stageState.coverCaptureBusy || projectState.projectSwitching) return;
    if (typeof desktop.saveProjectCover !== "function") {
      shell.showToast("当前桌面桥接暂不支持保存项目封面", 3000);
      return;
    }
    const fixedProjectId = snap.project.projectId;
    const fixedSessionId = snap.projectSessionId;
    const isCurrent = () => !projectState.projectSwitching && projectState.snapshot?.projectSessionId === fixedSessionId;
    stageState.coverCaptureBusy = true;
    shell.updateStatusChrome();
    try {
      const pngDataUrl = await captureStageFreezeUrl();
      if (!isCurrent()) return;
      if (!pngDataUrl) {
        shell.showToast("未能截取到舞台画面，请确保游戏正在试玩页运行", 3200);
        return;
      }
      await desktop.saveProjectCover({
        projectId: fixedProjectId,
        projectSessionId: fixedSessionId,
        pngDataUrl,
      });
      await context.projects.refreshManagedProjects();
      if (dom.projectsHubModal.classList.contains("open")) context.projects.renderProjectsHubGrid();
      if (isCurrent()) {
        shell.showToast("已更新项目封面（将显示在项目中心）", 3200);
      }
    } catch (err) {
      if (isCurrent()) shell.showToast(`封面抓拍失败：${err instanceof Error ? err.message : String(err)}`, 3600);
    } finally {
      stageState.coverCaptureBusy = false;
      shell.updateStatusChrome();
    }
  }

  function formatRecordingTimer(sec: number): string {
    const safe = Math.max(0, Math.floor(sec));
    const mm = String(Math.floor(safe / 60)).padStart(2, "0");
    const ss = String(safe % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  }

  function isCurrentRecording(recording: ActiveStageRecording): boolean {
    return stageRecording === recording && shellState.activeTab === "game" && !projectState.projectSwitching &&
      projectState.snapshot?.projectSessionId === recording.projectSessionId;
  }

  function cancelStageRecording(): void {
    if (!stageRecording) return;
    const { recorder } = stageRecording;
    stageRecording = null;
    recorder.cancel();
    localState.stageRecordingSec = 0;
    shell.updateStatusChrome();
  }

  function finalizeStageRecording(recording: ActiveStageRecording): Promise<void> {
    if (recording.finalizing) return recording.finalizing;
    if (!isCurrentRecording(recording)) return Promise.resolve();
    recording.finalizing = Promise.resolve().then(async () => {
      try {
        if (!isCurrentRecording(recording)) return;
        const clip = await recording.recorder.stop();
        if (!isCurrentRecording(recording)) return;
        if (!clip) {
          shell.showToast("录屏时长过短或已取消", 2400);
          return;
        }
        if (activeStudioClip?.clip === lastRecordedClip?.clip &&
            !dom.clipStudioModal.classList.contains("open")) activeStudioClip = null;
        lastRecordedClip = { projectSessionId: recording.projectSessionId, clip };
        if (typeof desktop.pickExportClipPath !== "function" || typeof desktop.saveStageClip !== "function") {
          shell.showToast("当前桌面桥接暂不支持保存录屏", 3000);
          return;
        }
        const slug = recording.projectName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "pressmake";
        const picked = await desktop.pickExportClipPath(`${slug}-clip.webm`);
        if (picked.canceled || !isCurrentRecording(recording)) return;

        const bytes = new Uint8Array(await clip.blob.arrayBuffer());
        if (!isCurrentRecording(recording)) return;
        const saved = await desktop.saveStageClip({
          projectId: recording.projectId,
          projectSessionId: recording.projectSessionId,
          outClipPath: picked.path,
          bytesBase64: encodeUint8ArrayToBase64(bytes),
        });
        if (isCurrentRecording(recording)) {
          shell.showToast(`已保存实机录屏（${clip.durationSec.toFixed(1)}s，${Math.round(saved.bytes / 1024)} KB）`, 3600);
        }
      } catch (err) {
        if (isCurrentRecording(recording)) {
          shell.showToast(`保存录屏失败：${err instanceof Error ? err.message : String(err)}`, 4000);
        }
      } finally {
        if (isCurrentRecording(recording)) cancelStageRecording();
      }
    });
    shell.updateStatusChrome();
    return recording.finalizing;
  }

  async function handleToggleStageRecording(): Promise<void> {
    if (stageRecording) {
      if (stageRecording.started) await finalizeStageRecording(stageRecording);
      return;
    }
    const snap = projectState.snapshot;
    if (!snap || !stage.getCurrentPreview() || shellState.activeTab !== "game" || projectState.projectSwitching) return;

    const hasNativeSub =
      typeof desktop.startStageFrameCapture === "function" &&
      typeof desktop.stopStageFrameCapture === "function" &&
      typeof desktop.ackStageFrameCapture === "function" &&
      typeof desktop.updateStageFrameCaptureRect === "function" &&
      typeof desktop.onStageFrame === "function";

    const frameSession: StageClipFrameSessionAdapter | undefined = hasNativeSub
      ? {
          projectSessionId: snap.projectSessionId,
          start: async (captureId, targetFps) => {
            const rect = readStageFrameCssRect();
            if (!rect || !desktop.startStageFrameCapture) return false;
            const started = await desktop.startStageFrameCapture({
              captureId,
              projectId: snap.project.projectId,
              projectSessionId: snap.projectSessionId,
              rect,
              fps: targetFps,
              format: "jpeg",
              jpegQuality: 82,
            });
            return started.captureId === captureId && started.projectSessionId === snap.projectSessionId;
          },
          stop: async (captureId) => {
            await desktop.stopStageFrameCapture?.({ captureId });
          },
          ack: async (captureId, seq) => {
            await desktop.ackStageFrameCapture?.({ captureId, seq });
          },
          onFrame: (cb) => desktop.onStageFrame!(cb),
          watchRect: watchStageCaptureRect,
        }
      : undefined;

    const recorder = new StageClipRecorder({
      captureFrame: () => isCurrentRecording(recording) ? captureStageFreezeUrl() : Promise.resolve(null),
      ...(frameSession ? { frameSession } : {}),
      fps: frameSession ? 24 : 12,
      maxDurationSec: 30,
      onTick: (sec) => {
        if (!isCurrentRecording(recording) || recording.finalizing) return;
        localState.stageRecordingSec = sec;
        shell.updateStatusChrome();
      },
      onAutoStop: () => {
        if (isCurrentRecording(recording)) void finalizeStageRecording(recording);
      },
    });
    const recording: ActiveStageRecording = {
      recorder,
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      projectName: snap.project.name,
      started: false,
      finalizing: null,
    };
    stageRecording = recording;
    localState.stageRecordingSec = 0;
    shell.updateStatusChrome();
    try {
      const started = await recorder.start();
      if (!isCurrentRecording(recording)) {
        recorder.cancel();
        return;
      }
      if (!started) {
        cancelStageRecording();
        return;
      }
      recording.started = true;
      shell.updateStatusChrome();
      shell.showToast("开始录制舞台实机画面（最长 30 秒，再次点击停止保存）", 2600);
    } catch (err) {
      if (!isCurrentRecording(recording)) return;
      cancelStageRecording();
      shell.showToast(`无法启动录屏：${err instanceof Error ? err.message : String(err)}`, 3600);
    }
  }

  function syncPickModeBanner(): void {
    const banner = document.getElementById("pick-mode-banner");
    banner?.classList.toggle("visible", localState.pickMode && !stageState.selectedObject);
  }

  function setPickMode(active: boolean): void {
    if (active) pointEdit.cancel({ restoreFocus: false });
    localState.pickMode = active;
    dom.pickOverlay.classList.toggle("active", active);
    dom.btnPickMode.classList.toggle("active", active);
    if (!active) {
      dom.pickReticle.classList.remove("visible");
    }
    syncPickModeBanner();
    syncStageFloatingHud();
  }

  function renderSelectedObjectUi(obj: ProjectedStageObject | null): void {
    if (stageState.selectedObject?.objectId !== obj?.objectId) stageState.creatorTarget = null;
    stageState.selectedObject = obj;
    syncPickModeBanner();
    if (!obj) {
      dom.pickReticle.classList.remove("visible");
      dom.selectionChip.classList.remove("visible");
      dom.composerSelectionChip.classList.remove("open");
      context.objectInspector?.render(null);
      slotAdoption.syncSelectedObject(null);
      return;
    }

    const b = obj.screenBounds;
    if (b && b.w > 0 && b.h > 0) {
      dom.pickReticle.style.left = `${(b.x * 100).toFixed(2)}%`;
      dom.pickReticle.style.top = `${(b.y * 100).toFixed(2)}%`;
      dom.pickReticle.style.width = `${(b.w * 100).toFixed(2)}%`;
      dom.pickReticle.style.height = `${(b.h * 100).toFixed(2)}%`;
      dom.pickReticle.classList.add("visible");
    } else {
      dom.pickReticle.classList.remove("visible");
    }

    dom.selectionChipText.textContent = `已选中：${obj.label} (${obj.objectId})`;
    dom.selectionChip.classList.add("visible");

    dom.composerSelectionLabel.textContent = `舞台选中：${obj.label}`;
    dom.composerSelectionChip.classList.add("open");
    context.objectInspector?.render(obj);
    slotAdoption.syncSelectedObject(obj);
  }

  function clearSelectionUi(): void {
    localState.pendingReselectEntityId = null;
    setPickMode(false);
    renderSelectedObjectUi(null);
    if (stage.getBridgeMode() === "connected") {
      void stage.bridge.select(null);
    }
  }

  async function handlePickAtNormalized(normX: number, normY: number): Promise<ProjectedStageObject | null> {
    if (stage.getBridgeMode() !== "connected") return null;
    const preview = stage.getCurrentPreview();
    const hit = await stage.bridge.pick(normX, normY);
    if (stage.getCurrentPreview() !== preview) return null;
    renderSelectedObjectUi(hit);
    if (hit) {
      setPickMode(false);
    } else {
      shell.showToast("该位置未命中可选对象，试试点击游戏里的角色或道具");
    }
    return hit;
  }

  function focusCreatorTarget(target: HTMLElement): void {
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ behavior: reducedMotion ? "instant" : "smooth", block: "nearest" });
  }

  function jumpToSelectedObject(tab: "tuning" | "assets"): void {
    const object = stageState.selectedObject;
    if (!object) return;
    const snap = projectState.snapshot;
    if (tab === "tuning") {
      stageState.creatorTarget = { tab, keys: getSelectedObjectTuningKeys(object, snap?.config?.specs ?? []) };
      shell.setActiveTab(tab);
      context.tuning.renderTuningPanel();
      focusCreatorTarget(dom.fullTuneList.querySelector<HTMLElement>(".creator-target-focus") ?? dom.fullTuneList);
    } else {
      const slots = (snap?.assetsManifest?.slots ?? []).filter((slot) => context.assets.isVisualSlotKind(slot.kind));
      stageState.creatorTarget = { tab, slotId: getSelectedObjectAssetSlot(object, slots) };
      context.assets.selectVisualCategory();
      shell.setActiveTab(tab);
      context.assets.renderAssetsPanel();
      focusCreatorTarget(dom.assetSlotGrid.querySelector<HTMLElement>(".creator-target-focus") ?? dom.assetSlotGrid);
    }
  }

  function bindEvents(): void {
    const onStageViewportResize = () => {
      setStageMoreOpen(false);
      syncStageFloatingHud();
    };
    window.addEventListener("resize", onStageViewportResize);
    if (typeof ResizeObserver === "function") {
      const hudObserver = new ResizeObserver(() => syncStageFloatingHud());
      hudObserver.observe(dom.stagePane);
    }
    syncStageFloatingHud();
    document.addEventListener("fullscreenchange", () => {
      if (!document.fullscreenElement && stageState.stageFullscreen) {
        setStageFullscreen(false);
      }
    });
    const restartStage = async () => {
      const cur = stage.getCurrentPreview();
      if (!cur) return;
      if (stage.getBridgeMode() === "connected") {
        const ok = await stage.bridge.restart(cur.seed, true);
        if (ok) return;
      }
      await mountPreviewRevision({
        ...(cur.isDraft ? { preview: cur } : cur.revision !== null ? { revision: cur.revision } : {}),
        seed: cur.seed,
        sceneId: cur.sceneId,
        captureFreeze: true,
      });
    };
    const returnToGameTitleScreen = async () => {
      const cur = stage.getCurrentPreview();
      if (!cur) return;
      await mountPreviewRevision({
        ...(cur.isDraft ? { preview: cur } : cur.revision !== null ? { revision: cur.revision } : {}),
        seed: cur.seed,
        sceneId: cur.sceneId,
        captureFreeze: true,
      });
    };
    dom.btnStageTitle.addEventListener("click", () => void returnToGameTitleScreen());
    dom.btnStageRestart.addEventListener("click", () => void restartStage());
    dom.btnStopDraftPreview.addEventListener("click", () => void stopDraftPreview());
    dom.btnStageMore.addEventListener("click", () => setStageMoreOpen(!dom.stageMorePopover.classList.contains("open")));
    dom.stageMorePopover.addEventListener("click", (ev) => {
      if (ev.target instanceof Element && ev.target.closest("button:not(:disabled)")) {
        setStageMoreOpen(false);
        dom.btnStageMore.focus();
      }
    }, { capture: true });
    dom.btnAspectToggle.addEventListener("click", () => {
      if (stage.getAbState()?.active) return;
      applyStageViewportPreset(stageState.mobileAspect ? "desktop-16x9" : "mobile-9x16");
    });
    dom.diagStagePresetSelect.addEventListener("change", () => {
      if (stage.getAbState()?.active) {
        dom.diagStagePresetSelect.value = localState.viewportPreset;
        return;
      }
      const picked = dom.diagStagePresetSelect.value;
      if (isStageViewportPreset(picked)) {
        applyStageViewportPreset(picked);
      }
    });
    dom.btnPickMode.addEventListener("click", () => {
      setPickMode(!localState.pickMode);
    });
    dom.pickOverlay.addEventListener("click", (ev) => {
      const rect = dom.stageFrameBox.getBoundingClientRect();
      const mapped = clientPointToNormalizedStageCoords(rect, ev.clientX, ev.clientY);
      if (!mapped.inside) return;
      void handlePickAtNormalized(mapped.normX, mapped.normY);
    });
    dom.btnSelClear.addEventListener("click", () => clearSelectionUi());
    dom.btnClearComposerSelection.addEventListener("click", () => clearSelectionUi());
    dom.btnSelTune.addEventListener("click", () => jumpToSelectedObject("tuning"));
    dom.btnSelAsset.addEventListener("click", () => jumpToSelectedObject("assets"));
    document.getElementById("btn-sel-annotate")?.addEventListener("click", () => void openStageAnnotator());
    document.getElementById("btn-pick-to-annotate")?.addEventListener("click", () => void openStageAnnotator());
    document.getElementById("btn-pick-cancel")?.addEventListener("click", () => setPickMode(false));
    document.getElementById("btn-more-annotate")?.addEventListener("click", () => void openStageAnnotator());
    el("btn-jump-art-bible").addEventListener("click", () => {
      context.assets.selectVisualCategory();
      shell.setActiveTab("assets");
      context.assets.applyAssetsCategoryFilter();
      const artDetails = document.getElementById("art-bible-details");
      if (artDetails instanceof HTMLDetailsElement) artDetails.open = true;
      focusCreatorTarget(dom.assetsArtBibleSection);
    });
    el("btn-jump-creator-rules").addEventListener("click", () => {
      const tuningAdv = document.getElementById("tuning-adv-details");
      if (tuningAdv instanceof HTMLDetailsElement) {
        tuningAdv.dataset.userOpened = "true";
        tuningAdv.open = true;
      }
      shell.setActiveTab("tuning");
      focusCreatorTarget(el("guardrails-section"));
    });
    dom.btnAbToggle.addEventListener("click", () => {
      const ab = stage.getAbState();
      if (ab?.active) {
        void exitAbCompare();
        return;
      }
      const snap = projectState.snapshot;
      if (!snap || snap.revisions.length < 2) return;
      const sorted = [...snap.revisions].sort((a, b) => a.revision - b.revision);
      const revB = sorted[sorted.length - 1]!.revision;
      const revA = sorted[sorted.length - 2]!.revision;
      void startAbCompare(revA, revB);
    });
    dom.btnAbA.addEventListener("click", () => void switchAbSide("A"));
    dom.btnAbB.addEventListener("click", () => void switchAbSide("B"));
    dom.btnAbClose.addEventListener("click", () => void exitAbCompare());
    dom.btnCaptureCover.addEventListener("click", () => void handleCaptureProjectCover());
    dom.btnRecordClip.addEventListener("click", () => void handleToggleStageRecording());
    dom.btnDiagnosticsToggle.addEventListener("click", () => {
      localState.diagnosticsOpen = !localState.diagnosticsOpen;
      renderDiagnosticsDrawer();
    });
    // Fullscreen Playtest & Wave 3 Stage Tools
    dom.btnStageFullscreen.addEventListener("click", () => {
      setStageFullscreen(!stageState.stageFullscreen);
    });
    dom.btnExitFullscreen.addEventListener("click", () => {
      setStageFullscreen(false);
    });
    dom.btnTheatreToggle.addEventListener("click", () => {
      setStageTheatreMode(!stageState.theatreMode);
    });
    dom.btnExitTheatre.addEventListener("click", () => {
      setStageTheatreMode(false);
    });
    dom.btnStageAnnotate.addEventListener("click", () => void openStageAnnotator());
    pointEdit.bindEvents();
    dom.btnAnnClose.addEventListener("click", () => closeStageAnnotator());
    dom.btnAnnUndo.addEventListener("click", () => {
      annotator.undo();
    });
    dom.btnAnnClear.addEventListener("click", () => {
      annotator.clear();
    });
    dom.btnAnnAttach.addEventListener("click", () => void exportAnnotationToComposer(false));
    dom.btnAnnSend.addEventListener("click", () => void exportAnnotationToComposer(true));
    for (const btn of dom.annToolGroup.querySelectorAll<HTMLButtonElement>("[data-ann-tool]")) {
      btn.addEventListener("click", () => {
        const tool = btn.dataset.annTool as AnnotatorTool | undefined;
        if (tool) annotator.setTool(tool);
      });
    }
    for (const swatch of dom.annColorGroup.querySelectorAll<HTMLButtonElement>("[data-ann-color]")) {
      swatch.addEventListener("click", () => {
        const color = swatch.dataset.annColor;
        if (color) annotator.setColor(color);
      });
    }
    dom.stageAnnotatorCanvas.addEventListener("pointerdown", (ev) => {
      if (!localState.annotatorOpen) return;
      const pt = annotator.clientToImagePoint(ev.clientX, ev.clientY, dom.stageAnnotatorCanvas.getBoundingClientRect());
      if (!pt.inside) return;
      localState.annotatorDrawing = true;
      dom.stageAnnotatorCanvas.setPointerCapture?.(ev.pointerId);
      annotator.beginStroke({ x: pt.x, y: pt.y });
    });
    dom.stageAnnotatorCanvas.addEventListener("pointermove", (ev) => {
      if (!localState.annotatorOpen || !localState.annotatorDrawing) return;
      const pt = annotator.clientToImagePoint(ev.clientX, ev.clientY, dom.stageAnnotatorCanvas.getBoundingClientRect());
      annotator.appendPoint({ x: pt.x, y: pt.y });
    });
    const finishAnnotatorStroke = () => {
      if (!localState.annotatorDrawing) return;
      localState.annotatorDrawing = false;
      annotator.endStroke();
    };
    dom.stageAnnotatorCanvas.addEventListener("pointerup", finishAnnotatorStroke);
    dom.stageAnnotatorCanvas.addEventListener("pointercancel", finishAnnotatorStroke);

    // Live Scene Inspector
    dom.btnInspectorToggle.addEventListener("click", () => {
      setSceneInspectorOpen(!localState.inspectorOpen);
    });
    dom.btnInspectorRefresh.addEventListener("click", () => {
      void stage.bridge.requestProjection();
      sceneInspector.refresh();
    });
    dom.inspectorFilterInput.addEventListener("input", () => {
      sceneInspector.setFilter(dom.inspectorFilterInput.value);
      renderSceneInspectorView(sceneInspector.getSnapshot());
    });
    dom.btnInspectorAskAi.addEventListener("click", () => {
      const ctx = sceneInspector.formatNodePromptContext();
      if (!ctx) return;
      context.turns.setComposerPromptText(`请调整以下场景对象：${ctx}\n期望改动：`, true);
      shell.showToast("已将选中对象属性带入对话输入框", 2400);
    });

    // Clip Trimmer & Trailer Composer Modal
    dom.btnClipStudio.addEventListener("click", () => openClipStudioModal());
    dom.btnCloseClipStudio.addEventListener("click", () => closeClipStudioModal());
    dom.clipStudioModal.addEventListener("click", (ev) => {
      if (ev.target === dom.clipStudioModal) closeClipStudioModal();
    });
    dom.btnClipImportFile.addEventListener("click", () => {
      dom.clipStudioFileInput.value = "";
      dom.clipStudioFileInput.click();
    });
    dom.clipStudioFileInput.addEventListener("change", () => {
      const file = dom.clipStudioFileInput.files?.[0];
      if (file) void importStudioClip(file);
    });
    const seekTrimEdge = (edge: "start" | "end") => {
      const trimmer = ensureClipTrimmer();
      const { loaded, durationSec, range } = trimmer.getSnapshot();
      if (!loaded || localState.clipExportBusy) return;
      const start = edge === "start"
        ? Math.min(Number(dom.clipTrimStart.value), Math.max(0, range.endSec - MIN_TRIM_SECONDS))
        : range.startSec;
      const end = edge === "end"
        ? Math.max(Number(dom.clipTrimEnd.value), Math.min(durationSec, range.startSec + MIN_TRIM_SECONDS))
        : range.endSec;
      const updated = trimmer.setRange(start, end);
      const time = trimmer.setPlayhead(edge === "start" ? updated.startSec : updated.endSec);
      if (clipVideoObjectUrl && dom.clipStudioVideo.readyState > 0) {
        dom.clipStudioVideo.pause();
        dom.clipStudioVideo.currentTime = time;
      }
    };
    dom.clipTrimStart.addEventListener("input", () => seekTrimEdge("start"));
    dom.clipTrimEnd.addEventListener("input", () => seekTrimEdge("end"));
    dom.clipStudioVideo.addEventListener("loadedmetadata", () => {
      if (clipVideoObjectUrl && clipTrimmer) dom.clipStudioVideo.currentTime = clipTrimmer.getRange().startSec;
    });
    dom.clipStudioVideo.addEventListener("play", () => {
      enforceClipPlaybackRange(true);
      stopClipPlaybackMonitor();
      clipPlaybackFrame = requestAnimationFrame(monitorClipPlayback);
    });
    dom.clipStudioVideo.addEventListener("pause", stopClipPlaybackMonitor);
    for (const event of ["timeupdate", "seeking"]) {
      dom.clipStudioVideo.addEventListener(event, () => enforceClipPlaybackRange());
    }
    dom.btnClipExportTrimmed.addEventListener("click", () => void handleExportStudioClip(false));
    dom.btnClipExportTrailer.addEventListener("click", () => void handleExportStudioClip(true));
    // LAN QR Code Mobile Playtest Modal
    dom.btnLanPreview.addEventListener("click", () => void openLanPreviewModal());
    dom.btnCloseLanModal.addEventListener("click", () => void stopLanPreviewSession());
    dom.btnLanCloseKeep.addEventListener("click", () => closeLanPreviewModal());
    dom.lanPreviewModal.addEventListener("click", (e) => {
      if (e.target === dom.lanPreviewModal) closeLanPreviewModal();
    });
    dom.btnLanStop.addEventListener("click", () => void stopLanPreviewSession());
    dom.lanUrlSelect.addEventListener("change", () => {
      const pickedUrl = dom.lanUrlSelect.value;
      if (!pickedUrl) return;
      applyLanModalSelectedUrl(pickedUrl, true);
    });
    dom.btnLanCopyUrl.addEventListener("click", async () => {
      const text = dom.lanUrlInput.value.trim();
      if (!text) return;
      try {
        await shell.writeClipboardText(text);
        if (dom.lanUrlInput.value !== text) return;
        dom.btnLanCopyUrl.textContent = "已复制 ✓";
        dom.btnLanCopyUrl.classList.add("is-copied");
        if (lanCopyFeedbackTimer !== null) window.clearTimeout(lanCopyFeedbackTimer);
        lanCopyFeedbackTimer = window.setTimeout(() => {
          lanCopyFeedbackTimer = null;
          dom.btnLanCopyUrl.textContent = "复制链接";
          dom.btnLanCopyUrl.classList.remove("is-copied");
        }, 1800);
        shell.showToast("已复制试玩链接");
      } catch {
        shell.showToast("复制失败，请检查剪贴板权限");
      }
    });
    // Live Runtime Console / JS Error Drawer
    dom.btnConsoleToggle.addEventListener("click", () => {
      localState.consoleOpen = !localState.consoleOpen;
      renderStageConsoleDrawer();
    });
    for (const pill of dom.consoleFilterPills.querySelectorAll<HTMLButtonElement>("[data-console-filter]")) {
      pill.addEventListener("click", () => {
        const f = pill.dataset.consoleFilter as "all" | "error" | "warn" | "log" | undefined;
        if (!f) return;
        localState.consoleFilter = f;
        renderStageConsoleDrawer();
      });
    }
    dom.btnConsoleClear.addEventListener("click", () => {
      stage.clearConsoleEntries();
      renderStageConsoleDrawer();
    });
    dom.btnConsoleCopy.addEventListener("click", async () => {
      const entries = stage.getConsoleEntries();
      if (entries.length === 0) {
        shell.showToast("控制台当前没有可复制的日志");
        return;
      }
      const text = entries
        .map((e) => `[${e.timestamp}] [${e.level.toUpperCase()}] ${e.message}${e.stack ? `\n${e.stack}` : ""}`)
        .join("\n\n");
      try {
        await shell.writeClipboardText(text);
        shell.showToast(`已复制 ${entries.length} 条控制台日志`);
      } catch {
        shell.showToast("复制失败，请检查系统剪贴板权限");
      }
    });
    dom.btnConsoleSendAi.addEventListener("click", () => void handleSendConsoleErrorsToAi());
    stage.onPreviewTransition((changing) => {
      localState.stageTransitioning = changing;
      if (changing) {
        closeStageAnnotator();
        pointEdit.cancel({
          restoreFocus: false,
          toastMessage: "预览画面已更新，本次「指哪改哪」已取消，请重新选取。",
        });
        resetSceneInspector();
        cancelStageRecording();
      }
      syncSceneInspectorVisibility();
    });
    stage.bridge.onProjection((proj) => {
      if (localState.stageTransitioning) return;
      const sessionId = projectState.snapshot?.projectSessionId ?? null;
      if (sessionId !== localState.profilerProjectSessionId) {
        localState.profilerProjectSessionId = sessionId;
        localState.profilerSample = null;
      }
      localState.profilerSample = computeStageProfilerSample(
        localState.profilerSample,
        proj,
        performance.now(),
      );
      if (localState.diagnosticsOpen) {
        renderDiagnosticsDrawer();
      }
      scheduleInspectorRefresh();
      if (!stage.isCandidatePreview()) void context.creatorSession?.syncStageProjection(proj);
      slotAdoption.onStageProjection(proj);
      if (localState.pendingReselectEntityId) {
        const reselected = proj.objects.find((o) => o.objectId === localState.pendingReselectEntityId);
        if (reselected) {
          localState.pendingReselectEntityId = null;
          void stage.bridge.select(reselected.objectId);
          renderSelectedObjectUi(reselected);
          return;
        }
      }
      if (stageState.selectedObject && proj.selectedObjectId === stageState.selectedObject.objectId) {
        const updated = proj.objects.find((o) => o.objectId === stageState.selectedObject?.objectId);
        if (updated) {
          renderSelectedObjectUi(updated);
        }
      }
    });
    stage.bridge.onModeChange((mode: BridgeMode) => {
      if (mode !== "connected") {
        resetStageProfiler();
      }
      shell.updateStatusChrome();
      context.tuning.renderTuningPanel();
    });
    stage.onConsoleEntry(() => {
      renderStageConsoleDrawer();
    });
    stage.onConsoleReset(() => {
      renderStageConsoleDrawer();
    });
  }

  function discardDeferredMount(): void {
    ++localState.mountRequestSeq;
    releasePendingMount();
    localState.draftRequest = null;
    settlingDraft = null;
    if (mountingStage) {
      mountingStage.controller.abort();
      mountingStage = null;
    }
    setFreezeFrame(null);
    resetStageProfiler();
    renderDraftPreviewBar();
  }

  function resetLanPreview(): void {
    stageState.lanPreview = null;
    renderLanPreviewModal();
    closeLanPreviewModal();
  }

  return {
    resetLanPreview,
    discardDeferredMount,
    applyStageAspectForSkeleton,
    applyStageViewportPreset,
    bindEvents,
    cancelStageRecording,
    captureCurrentThumbnail,
    captureStageFreezeUrl,
    clearSelectionUi,
    closeLanPreviewModal,
    deferMountForInactiveTab,
    exitAbCompare,
    handlePickAtNormalized,
    hasUsableStageBox,
    mountPreviewRevision,
    reloadActivePreview,
    startDraftPreview,
    stopDraftPreview,
    playLatestAiRevision,
    renderDiagnosticsDrawer,
    renderDraftPreviewBar,
    renderRecordingControl,
    renderStageConsoleDrawer,
    renderWave3StageChrome,
    closeStageAnnotator,
    closeClipStudioModal,
    pauseWave3ForInactiveTab,
    resetWave3Tools,
    disposeWave3Tools,
    setStageTheatreMode,
    isAnnotatorOpen: () => localState.annotatorOpen || Boolean(annotator.getSession()),
    isPointEditActive: () => pointEdit.isActive(),
    openPointEdit: () => pointEdit.open(),
    cancelPointEdit: (opts?: { restoreFocus?: boolean; toastMessage?: string }) => pointEdit.cancel(opts),
    isStageRecording: () => Boolean(stageRecording),
    isPickModeActive: () => localState.pickMode,
    handleAnnotatorUndo,
    syncSceneInspectorVisibility,
    resumeDeferredMount,
    setFreezeFrame,
    setPickMode,
    setStageFullscreen,
    setStageMoreOpen,
    startAbCompare,
    switchAbSide,
  };
}
