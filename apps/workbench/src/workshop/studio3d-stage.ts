import { MAX_MODEL3D_FILE_BYTES } from "@pressmake/protocol";
import { AdaptiveGlbViewer, GlbViewerBudgetError } from "../glb-viewer.js";
import { formatBytes, makeTurnToken } from "../state.js";
import type { WorkspaceFileEntry, WorkspaceMediaAssetPreview } from "../types.js";
import {
  PROP_3D_STUDIO_PRESETS,
  buildEquip3dModelPrompt,
  buildUniqueMediaAssetPath,
  extractMediaTaskProgressPct,
  formatStudio3dDisplayName,
  isProceduralStudio3dPath,
  type PersistedMediaTask,
} from "../workshop-helpers.js";
import {
  formatPlain3dTaskLabel,
  isLargeGlbPreviewFile,
  isRawSourceModelPath,
} from "./studio3d-models.js";
import {
  mediaCacheKey,
  normalizeHexInput,
  type AssetsWorkshopContext,
  type AssetsWorkshopLocalState,
  type Studio3dActiveModel,
} from "./types.js";

export const STUDIO3D_MEDIA_CACHE_MAX_BYTES = 24 * 1024 * 1024;
export const STUDIO3D_MEDIA_CACHE_MAX_ENTRIES = 12;

function revokeBlobUrlIfNeeded(url: string | null | undefined): void {
  if (
    typeof url === "string" &&
    url.startsWith("blob:") &&
    typeof URL !== "undefined" &&
    typeof URL.revokeObjectURL === "function"
  ) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked object URLs.
    }
  }
}

export function estimateMediaPreviewBytes(payload: WorkspaceMediaAssetPreview): number {
  const stringBytes = typeof payload.dataUrl === "string" ? payload.dataUrl.length * 2 : 0;
  const rawBytes = typeof payload.bytes === "number" && Number.isFinite(payload.bytes) && payload.bytes > 0
    ? payload.bytes
    : 0;
  return 512 + Math.max(stringBytes, rawBytes);
}

export function getBoundedMediaPreviewCache(
  cache: Map<string, WorkspaceMediaAssetPreview>,
  key: string,
): WorkspaceMediaAssetPreview | undefined {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  // Refresh LRU recency so actively inspected assets stay warm while old ones evict.
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

export function putBoundedMediaPreviewCache(
  cache: Map<string, WorkspaceMediaAssetPreview>,
  key: string,
  payload: WorkspaceMediaAssetPreview,
  limits?: { readonly maxBytes?: number; readonly maxEntries?: number },
): { readonly stored: boolean; readonly evictedKeys: readonly string[]; readonly totalBytes: number } {
  const maxBytes = limits?.maxBytes ?? STUDIO3D_MEDIA_CACHE_MAX_BYTES;
  const maxEntries = limits?.maxEntries ?? STUDIO3D_MEDIA_CACHE_MAX_ENTRIES;
  const entryBytes = estimateMediaPreviewBytes(payload);
  const evictedKeys: string[] = [];
  const release = (url: string | undefined): void => {
    if (url === payload.dataUrl) return;
    if ([...cache.values()].some((entry) => entry.dataUrl === url)) return;
    revokeBlobUrlIfNeeded(url);
  };

  const prev = cache.get(key);
  if (prev) {
    cache.delete(key);
    release(prev.dataUrl);
  }

  let totalBytes = 0;
  for (const item of cache.values()) {
    totalBytes += estimateMediaPreviewBytes(item);
  }

  if (entryBytes > maxBytes || maxEntries <= 0) {
    return { stored: false, evictedKeys, totalBytes };
  }

  cache.set(key, payload);
  totalBytes += entryBytes;

  for (const [oldestKey, oldestVal] of cache) {
    if (totalBytes <= maxBytes && cache.size <= maxEntries) break;
    if (oldestKey === key) break;
    cache.delete(oldestKey);
    totalBytes -= estimateMediaPreviewBytes(oldestVal);
    release(oldestVal.dataUrl);
    evictedKeys.push(oldestKey);
  }

  return { stored: true, evictedKeys, totalBytes };
}

export function clearBoundedMediaPreviewCache(cache: Map<string, WorkspaceMediaAssetPreview>): void {
  for (const url of new Set([...cache.values()].map((item) => item.dataUrl))) revokeBlobUrlIfNeeded(url);
  cache.clear();
}

export interface Studio3dStageCallbacks {
  isDeveloperMode(): boolean;
  collectExistingWorkspacePaths(): Set<string>;
  insertInstructionIntoComposer(instruction: string, dedupeToken?: string | null): void;
  readProjectMediaTasks(projectId: string): PersistedMediaTask[];
  handleAi3d(resume: boolean, taskLabelOverride?: string): Promise<void>;
  resetWorkspaceMedia(): void;
  renderAssetsPanel(): void;
  refreshWorkspaceMediaSection(): Promise<void>;
}

export function createStudio3dStageController(
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  callbacks: Studio3dStageCallbacks,
) {
  const previewCache = new Map<string, WorkspaceMediaAssetPreview>();
  const { dom, desktop, stage, shell, state } = context;
  const { project: projectState, turn: turnState } = state;

  let inlineGlbViewer: AdaptiveGlbViewer | null = null;
  let inlineGlbResizeObserver: ResizeObserver | null = null;
  let loadGuardedPreview: (() => void | Promise<void>) | null = null;
  let inlineAutoSpin = false;
  let inlineWireframe = false;

  function syncInlineGlbCanvasClass(): void {
    const webglCanvas = inlineGlbViewer?.getWebGlCanvas();
    if (webglCanvas) {
      webglCanvas.classList.add("studio3d-inline-canvas");
    }
  }

  function initInlineViewer(): void {
    if (inlineGlbViewer) return;
    const inlineCanvas = document.getElementById("studio3d-inline-canvas") as HTMLCanvasElement | null;
    if (!inlineCanvas) return;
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
        hideLargeFileGuard();
        setViewportSizePill(active?.bytes);
        const texPart = scene.textureCount > 0 ? "带贴图" : `${scene.materialCount} 材质`;
        const animPart = scene.animations.length > 0 ? ` · ${scene.animations.length} 动画` : "";
        const statsLine = `${scene.totalTriangles.toLocaleString("zh-CN")} 面 · ${texPart}${animPart}`;
        if (telemetryEl) {
          telemetryEl.textContent = statsLine;
        }
        syncStudio3dViewportControls();
      },
      onError: (err) => {
        const telemetryEl = document.getElementById("studio3d-telemetry");
        const emptyEl = document.getElementById("studio3d-viewport-empty");
        const emptyTitle = document.getElementById("studio3d-empty-title");
        const emptySub = document.getElementById("studio3d-empty-sub");
        hideLargeFileGuard();
        const reason = err instanceof GlbViewerBudgetError ? "模型超出预览上限" : "暂时无法显示 3D 预览";
        if (telemetryEl) telemetryEl.textContent = reason;
        if (emptyTitle) emptyTitle.textContent = reason;
        if (emptySub) emptySub.textContent = err.message;
        emptyEl?.classList.remove("hidden");
        inlineCanvas.classList.add("hidden");
        inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
        syncStudio3dViewportControls();
      },
    });
    inlineGlbViewer.setAutoSpin(inlineAutoSpin);
    inlineGlbViewer.setWireframe(inlineWireframe);
    const wrap = document.getElementById("studio3d-viewport-canvas-wrap");
    if (wrap && typeof ResizeObserver !== "undefined") {
      inlineGlbResizeObserver = new ResizeObserver(() => {
        inlineGlbViewer?.resize();
      });
      inlineGlbResizeObserver.observe(wrap);
    }
  }

  function setViewportSizePill(bytes?: number): void {
    const pill = document.getElementById("studio3d-size-pill");
    if (!pill) return;
    if (bytes !== undefined && Number.isFinite(bytes) && bytes > 0) {
      pill.textContent = formatBytes(bytes);
      pill.classList.remove("hidden");
    } else {
      pill.textContent = "";
      pill.classList.add("hidden");
    }
  }

  function showLargeFileGuard(bytes: number, displayTitle: string, isRaw: boolean): void {
    const guardEl = document.getElementById("studio3d-large-guard");
    const badgeEl = document.getElementById("studio3d-large-guard-badge");
    const titleEl = document.getElementById("studio3d-large-guard-title");
    const descEl = document.getElementById("studio3d-large-guard-desc");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    const inlineCanvas = document.getElementById("studio3d-inline-canvas");
    const loadButton = document.querySelector<HTMLButtonElement>("#btn-studio3d-force-load-large");
    const overLimit = bytes > MAX_MODEL3D_FILE_BYTES;
    if (overLimit) loadGuardedPreview = null;

    inlineCanvas?.classList.add("hidden");
    inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
    emptyEl?.classList.add("hidden");

    if (badgeEl) {
      badgeEl.textContent = `${formatBytes(bytes)} · ${isRaw ? "原始高模文件较大" : "模型文件较大"}`;
    }
    if (titleEl) titleEl.textContent = displayTitle;
    if (descEl) {
      descEl.textContent = overLimit
        ? "该模型超过 100 MB 的预览上限。可以先简化模型，再重新打开。"
        : "该模型超过 20 MB，已跳过自动预览。需要时可手动加载。";
    }
    loadButton?.classList.toggle("hidden", overLimit);
    guardEl?.classList.remove("hidden");
  }

  function hideLargeFileGuard(): void {
    loadGuardedPreview = null;
    document.getElementById("studio3d-large-guard")?.classList.add("hidden");
  }

  function resetInlineView(): void {
    inlineGlbViewer?.resetView();
  }

  function setInlineViewerPaused(paused: boolean): void {
    if (paused) {
      inlineGlbResizeObserver?.disconnect();
      inlineGlbResizeObserver = null;
      inlineGlbViewer?.dispose();
      inlineGlbViewer = null;
      document.getElementById("studio3d-inline-canvas")?.classList.add("hidden");
    } else if (!inlineGlbViewer) {
      initInlineViewer();
      const active = localState.studio3dActiveModel;
      if (active) renderInlineModel(active, localState.studio3dLoadSeq);
    }
  }

  function setInlineWireframe(wireframe: boolean): void {
    if (!inlineGlbViewer) return;
    inlineWireframe = wireframe;
    inlineGlbViewer.setWireframe(wireframe);
    syncStudio3dViewportControls();
  }

  function toggleInlineAutoSpin(): void {
    if (!inlineGlbViewer) return;
    inlineAutoSpin = !inlineGlbViewer.getAutoSpin();
    inlineGlbViewer.setAutoSpin(inlineAutoSpin);
    syncStudio3dViewportControls();
  }

  function syncStudio3dViewportControls(): void {
    const active = localState.studio3dActiveModel;
    const hasModel = Boolean(active && active.glbDataUrl);
    const btnSolid = document.getElementById("btn-studio3d-solid") as HTMLButtonElement | null;
    const btnWire = document.getElementById("btn-studio3d-wire") as HTMLButtonElement | null;
    const btnReset = document.getElementById("btn-studio3d-reset") as HTMLButtonElement | null;
    const btnSpin = document.getElementById("btn-studio3d-spin") as HTMLButtonElement | null;
    const btnFullscreen = document.getElementById("btn-studio3d-fullscreen") as HTMLButtonElement | null;
    const btnEquip = document.getElementById("btn-studio3d-equip") as HTMLButtonElement | null;
    const btnReplace = document.getElementById("btn-studio3d-replace-local") as HTMLButtonElement | null;
    const snap = projectState.snapshot;
    const isWire = Boolean(inlineGlbViewer?.getWireframe());
    const isSpinning = Boolean(inlineGlbViewer?.getAutoSpin());
    const isRawActive = Boolean(active?.relPath && isRawSourceModelPath(active.relPath));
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
    if (btnReset) btnReset.disabled = !hasModel;
    if (btnSpin) {
      btnSpin.disabled = !hasModel;
      btnSpin.classList.toggle("active", hasModel && isSpinning);
      btnSpin.setAttribute("aria-pressed", String(hasModel && isSpinning));
    }
    if (btnFullscreen) btnFullscreen.disabled = !hasModel;
    if (btnEquip) {
      btnEquip.disabled = !hasModel || !snap || isRawActive;
      btnEquip.textContent = "用到游戏里";
      btnEquip.title = isRawActive
        ? "未压缩源文件不直接进游戏，请选择优化后的游戏模型"
        : active?.slotId
          ? `将「${active.title}」用到游戏里`
          : "将此 3D 模型带入对话并用到游戏里";
    }
    if (btnReplace) {
      const canShowReplace = Boolean(active?.slotId && !isRawActive && desktop.pickLocalAssetFile);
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
    const prevUrl = localState.studio3dActiveModel?.glbDataUrl;
    localState.studio3dActiveModel = null;
    localState.studio3dLargeGuardFile = null;
    inlineGlbViewer?.clear();
    revokeUnusedModelUrl(prevUrl);
    clearBoundedMediaPreviewCache(previewCache);
    hideLargeFileGuard();
    setViewportSizePill(undefined);
    const inlineCanvas = document.getElementById("studio3d-inline-canvas");
    inlineCanvas?.classList.add("hidden");
    inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    const emptyTitleEl = document.getElementById("studio3d-empty-title");
    const emptySubEl = document.getElementById("studio3d-empty-sub");
    if (titleEl) titleEl.textContent = "3D 模型预览";
    if (telemetryEl) telemetryEl.textContent = "点选左侧模型即可拖拽旋转查看";
    if (emptyTitleEl) emptyTitleEl.textContent = emptyTitle ?? "3D 模型预览";
    if (emptySubEl) emptySubEl.textContent = emptySub ?? "点选左侧模型即可拖拽旋转查看，或在下方输入描述生成新模型";
    emptyEl?.classList.remove("hidden");
    syncStudio3dViewportControls();
  }

  function renderInlineModel(model: Studio3dActiveModel, loadSeq: number): void {
    const viewer = inlineGlbViewer;
    if (!viewer) return;
    document.getElementById("studio3d-inline-canvas")?.classList.remove("hidden");
    void viewer.loadGlbDataUrl(model.glbDataUrl).then(() => {
      if (viewer !== inlineGlbViewer || loadSeq !== localState.studio3dLoadSeq) return;
      syncInlineGlbCanvasClass();
      viewer.resize();
    });
  }

  function revokeUnusedModelUrl(url: string | undefined): void {
    if (!url?.startsWith("blob:") || localState.studio3dActiveModel?.glbDataUrl === url) return;
    if (![...previewCache.values()].some((payload) => payload.dataUrl === url)) revokeBlobUrlIfNeeded(url);
  }

  function loadModelIntoInlineViewport(model: Studio3dActiveModel, forceLargePreview = false): void {
    const loadSeq = ++localState.studio3dLoadSeq;
    const prevUrl = localState.studio3dActiveModel?.glbDataUrl;
    inlineGlbViewer?.clear();
    localState.studio3dSelectedKey = model.key;
    localState.studio3dActiveModel = null;
    localState.studio3dLargeGuardFile = null;
    if (prevUrl !== model.glbDataUrl) revokeUnusedModelUrl(prevUrl);
    hideLargeFileGuard();
    setViewportSizePill(model.bytes);
    const titleEl = document.getElementById("studio3d-viewport-title");
    const telemetryEl = document.getElementById("studio3d-telemetry");
    const emptyEl = document.getElementById("studio3d-viewport-empty");
    if (titleEl) titleEl.textContent = model.title;
    if (!forceLargePreview && model.bytes !== undefined && isLargeGlbPreviewFile(model.bytes)) {
      loadGuardedPreview = () => loadModelIntoInlineViewport(model, true);
      showLargeFileGuard(model.bytes, model.title, Boolean(model.relPath && isRawSourceModelPath(model.relPath)));
      renderStudio3dShelf();
      syncStudio3dViewportControls();
      return;
    }
    localState.studio3dActiveModel = model;
    if (telemetryEl) telemetryEl.textContent = model.metaFallback ?? "正在加载 3D 预览…";
    emptyEl?.classList.add("hidden");
    renderStudio3dShelf();
    syncStudio3dViewportControls();
    renderInlineModel(model, loadSeq);
  }

  async function selectWorkspaceGlbFile(
    file: WorkspaceFileEntry,
    options?: { forceLargePreview?: boolean },
  ): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap) return;
    const previousUrl = localState.studio3dActiveModel?.glbDataUrl;
    localState.studio3dActiveModel = null;
    inlineGlbViewer?.clear();
    revokeUnusedModelUrl(previousUrl);
    const key = `file:${file.path}`;
    localState.studio3dSelectedKey = key;

    const slotLabelByPath = new Map(
      (snap.assetsManifest?.slots ?? []).map((s) => [s.adoptedPath.replace(/^\.?\//, ""), s.label]),
    );
    const matchingModels = (snap.assetsManifest?.slots ?? []).filter(
      (s) => s.kind === "model3d" && s.adoptedPath.replace(/^\.?\//, "") === file.path.replace(/^\.?\//, ""),
    );
    const slotId = matchingModels.length === 1 ? matchingModels[0]!.slotId : undefined;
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
    setViewportSizePill(file.bytes);

    if (!options?.forceLargePreview && isLargeGlbPreviewFile(file.bytes)) {
      localState.studio3dLoadSeq++;
      localState.studio3dLargeGuardFile = file;
      if (telemetryEl) {
        telemetryEl.textContent = isRawSourceModelPath(file.path)
          ? "未压缩源文件 · 已跳过自动预览"
          : "模型体积超过 20 MB · 已跳过自动预览";
      }
      loadGuardedPreview = () => {
        if (shell.isCurrentWorkspaceRevision(snap)) return selectWorkspaceGlbFile(file, { forceLargePreview: true });
      };
      showLargeFileGuard(file.bytes, displayTitle, isRawSourceModelPath(file.path));
      renderStudio3dShelf();
      syncStudio3dViewportControls();
      return;
    }

    localState.studio3dLargeGuardFile = null;
    hideLargeFileGuard();
    renderStudio3dShelf();
    syncStudio3dViewportControls();
    if (telemetryEl) telemetryEl.textContent = "正在加载 3D 预览…";

    const loadSeq = ++localState.studio3dLoadSeq;
    const cacheKey = mediaCacheKey(snap, file.path);
    const cached = getBoundedMediaPreviewCache(previewCache, cacheKey);
    const applyPayload = (payload: WorkspaceMediaAssetPreview) => {
      if (loadSeq !== localState.studio3dLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) return;
      if (!payload.dataUrl) {
        if (titleEl) {
          titleEl.textContent = displayTitle;
          titleEl.title = file.path;
        }
        setViewportSizePill(payload.bytes ?? file.bytes);
        const statsParts = [
          payload.glb ? `${payload.glb.triangleCount.toLocaleString("zh-CN")} 面` : null,
          payload.glb ? `${payload.glb.materialCount} 材质` : null,
        ].filter(Boolean);
        if (telemetryEl) {
          telemetryEl.textContent = statsParts.length > 0
            ? `${statsParts.join(" · ")} · 文件超过预览上限`
            : "文件超过浏览器内实时预览上限";
        }
        if (emptyTitleEl) emptyTitleEl.textContent = `${displayTitle}（体积超出实时预览上限）`;
        if (emptySubEl) {
          emptySubEl.textContent = statsParts.length > 0
            ? `${formatBytes(file.bytes)} · ${statsParts.join(" · ")}，请使用优化后的游戏模型进行交互预览`
            : `${formatBytes(file.bytes)} · 请使用优化后的游戏模型进行交互预览`;
        }
        emptyEl?.classList.remove("hidden");
        document.getElementById("studio3d-inline-canvas")?.classList.add("hidden");
        inlineGlbViewer?.getWebGlCanvas()?.classList.add("hidden");
        inlineGlbViewer?.clear();
        const previousUrl = localState.studio3dActiveModel?.glbDataUrl;
        localState.studio3dActiveModel = null;
        revokeUnusedModelUrl(previousUrl);
        syncStudio3dViewportControls();
        return;
      }
      const fallbackParts = [
        payload.glb ? `${payload.glb.triangleCount.toLocaleString("zh-CN")} 面` : null,
        payload.glb ? `${payload.glb.materialCount} 材质` : null,
      ].filter(Boolean);
      loadModelIntoInlineViewport({
        key,
        title: displayTitle,
        relPath: file.path,
        ...(slotId ? { slotId } : {}),
        glbDataUrl: payload.dataUrl,
        bytes: payload.bytes,
        metaFallback: fallbackParts.join(" · "),
      }, options?.forceLargePreview);
    };

    if (cached && (cached.dataUrl || !options?.forceLargePreview)) {
      applyPayload(cached);
      return;
    }

    if (emptyTitleEl) emptyTitleEl.textContent = `正在加载 ${displayTitle}…`;
    if (emptySubEl) emptySubEl.textContent = formatBytes(file.bytes);
    emptyEl?.classList.remove("hidden");

    try {
      const payload = await desktop.readWorkspaceMediaAsset({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        relPath: file.path,
        ...(options?.forceLargePreview ? { allowLargeGlb: true } : {}),
      });
      if (loadSeq !== localState.studio3dLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) {
        revokeUnusedModelUrl(payload.dataUrl);
        return;
      }
      if (!isLargeGlbPreviewFile(payload.bytes) || !payload.dataUrl) {
        putBoundedMediaPreviewCache(previewCache, cacheKey, payload);
      }
      applyPayload(payload);
    } catch (err) {
      if (loadSeq !== localState.studio3dLoadSeq || !shell.isCurrentWorkspaceRevision(snap)) return;
      clearInlineStudio3dViewport("加载 3D 模型失败", err instanceof Error ? err.message : String(err));
    }
  }

  async function forceLoadLargeGuardFile(): Promise<void> {
    await loadGuardedPreview?.();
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
    const rawGlbFiles = localState.workspaceRawGlbFiles;
    const tasks = snap ? callbacks.readProjectMediaTasks(snap.project.projectId) : [];
    const activeTasks = tasks.filter(
      (t) => t.kind === "model3d" && (t.status === "pending" || t.status === "ready"),
    );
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
      const displayName = preview.prompt.slice(0, 18) || "新 3D 模型";
      list.appendChild(
        createStudio3dShelfCard({
          title: displayName,
          subtitle: `新生成 · ${formatBytes(preview.bytes)}`,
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
      const displayName = preview.title.replace(/^🧊\s*/, "").replace(/\s*\([^)]*\.glb\)$/i, "").trim() || "免费低模";
      list.appendChild(
        createStudio3dShelfCard({
          title: displayName,
          subtitle: "免费低模",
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
      const subtitle = isProcedural ? `免费低模 · ${formatBytes(file.bytes)}` : formatBytes(file.bytes);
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

    for (const task of activeTasks.slice(0, 3)) {
      const pct = extractMediaTaskProgressPct(task.detail, task.progressPct);
      const isReady = task.status === "ready";
      const cleanTitle = formatPlain3dTaskLabel(task.label) || "新 3D 模型";
      const subtitle = isReady
        ? "已生成好 · 点击放入项目"
        : pct !== null
          ? `生成中 ${pct}%`
          : "正在生成…";
      list.appendChild(
        createStudio3dShelfCard({
          title: cleanTitle,
          subtitle,
          tooltip: cleanTitle,
          active: false,
          variant: isReady ? "ready" : "pending",
          progressPct: pct,
          onClick: () => {
            if (localState.ai3dBusy) return;
            if (task.assetProfile) dom.ai3dProfileSelect.value = task.assetProfile;
            dom.ai3dOperationId.value = task.operationId;
            void callbacks.handleAi3d(true, task.label);
          },
        }),
      );
    }

    if (totalCount === 0) {
      const empty = document.createElement("div");
      empty.className = "agent-muted";
      empty.style.padding = "10px 8px";
      empty.style.fontSize = "11.5px";
      empty.textContent = !snap ? "打开项目后自动扫描 3D 模型" : rawGlbFiles.length > 0
        ? "此项目只有高模源文件。展开下方备份即可查看。"
        : "当前暂无可用的游戏 3D 模型，可在下方生成";
      list.appendChild(empty);
    }

    if (rawGlbFiles.length > 0) {
      const backupDetails = document.createElement("details");
      backupDetails.id = "studio3d-raw-backup-details";
      backupDetails.className = "studio3d-raw-backup-details";
      backupDetails.open = localState.studio3dRawBackupsExpanded;
      backupDetails.addEventListener("toggle", () => {
        if (backupDetails.isConnected) localState.studio3dRawBackupsExpanded = backupDetails.open;
      });

      const summary = document.createElement("summary");
      summary.className = "studio3d-raw-backup-summary";
      summary.textContent = `高模源文件备份 (${rawGlbFiles.length})`;
      backupDetails.appendChild(summary);

      const note = document.createElement("div");
      note.className = "studio3d-raw-backup-note";
      note.textContent = "未压缩源文件，不直接进游戏";
      backupDetails.appendChild(note);

      const backupList = document.createElement("div");
      backupList.className = "studio3d-raw-backup-list";
      for (const file of rawGlbFiles) {
        const key = `file:${file.path}`;
        const displayName = formatStudio3dDisplayName(file.path);
        const card = createStudio3dShelfCard({
          title: displayName,
          subtitle: `${formatBytes(file.bytes)} · 源文件`,
          tooltip: `${file.path}（未压缩源文件）`,
          active: localState.studio3dSelectedKey === key,
          variant: "mesh",
          relPath: file.path,
          onClick: () => {
            void selectWorkspaceGlbFile(file);
          },
        });
        card.classList.add("is-raw-backup");
        backupList.appendChild(card);
      }
      backupDetails.appendChild(backupList);
      list.appendChild(backupDetails);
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

  function populateComposerWith3dModel(params: {
    relPath?: string;
    label?: string;
    promptHint?: string;
    operationId?: string;
  }): void {
    const instruction = buildEquip3dModelPrompt(params);
    callbacks.insertInstructionIntoComposer(instruction, params.relPath);
    const targetName = params.relPath?.split("/").pop() ?? params.label ?? "3D 模型";
    shell.showToast(`已将「${targetName}」添加到对话栏，点击发送即可接入游戏`, 3200);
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
    const customOut = callbacks.isDeveloperMode() && localState.prop3dPathManuallyEdited ? dom.prop3dOutputPathInput.value.trim() : "";
    const autoOut = buildUniqueMediaAssetPath({
      dir: "assets/models",
      baseName: localState.prop3dPreset,
      ext: "glb",
      existingPaths: callbacks.collectExistingWorkspacePaths(),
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
        callbacks.resetWorkspaceMedia();
        callbacks.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        void callbacks.refreshWorkspaceMediaSection();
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

  return {
    applyStudio3dDockMode,
    clearInlineStudio3dViewport,
    forceLoadLargeGuardFile,
    handleEquipSelected3dModel,
    handleGenerateProcedural3DProp,
    loadModelIntoInlineViewport,
    renderProcedural3DStudio,
    renderStudio3dShelf,
    resetInlineView,
    selectWorkspaceGlbFile,
    setInlineViewerPaused,
    setInlineWireframe,
    syncStudio3dViewportControls,
    toggleInlineAutoSpin,
  };
}
