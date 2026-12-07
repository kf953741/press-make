import {
  VFX_RECIPE_LIMITS,
  sanitizeVfxRecipe,
  type VfxRecipeBudgetSummary,
  type VfxRecipeDocument,
  type VfxSurfaceMode,
} from "@pressmake/protocol";
import type * as THREE_NS from "three";
import type {
  VfxInstanceHandle,
  VfxLabManager,
  VfxLabManagerOptions,
} from "@pressmake/three-runtime/vfx-presets";
import type {
  PressMakeDesktopBridge,
  StudioProjectSnapshot,
  WorkspaceFileEntry,
} from "../types.js";

export const VFX_WEBGL_BUNDLE_FILENAME = "vfx-webgl.js";
export const VFX_WEBGL_GLOBAL_KEY = "__PRESSMAKE_VFX_WEBGL__";
export const VFX_PREVIEW_DETERMINISTIC_SEED = 1337;
export const WORKSHOP_AUDIO_PAUSE_EVENT = "pressmake:workshop-audio-pause";

const SAFE_VFX_RECIPE_PATH_RE = /^src\/vfx\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.vfx\.json$/i;
const SAFE_CUE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const VFX_CUE_MANIFEST_PATHS = new Set(["src/vfx/cues.json", "src/vfx/vfx-cues.json"]);
const MAX_VFX_RECIPES_LISTED = 48;
const MAX_CUE_MANIFEST_BYTES = 32 * 1024;

export interface VfxWebGlBundleApi {
  readonly THREE: typeof THREE_NS;
  readonly createVfxLabManager: (
    scene: THREE_NS.Scene,
    options?: VfxLabManagerOptions,
  ) => VfxLabManager;
}

export interface LoadVfxWebGlBundleOptions {
  readonly scriptUrl?: string;
  readonly timeoutMs?: number;
}

export interface ValidatedVfxRecipeEntry {
  readonly relPath: string;
  readonly bytes: number;
  readonly sha256Hex: string;
  readonly valid: true;
  readonly recipe: VfxRecipeDocument;
  readonly displayName: string;
  readonly durationSec: number;
  readonly layerCount: number;
  readonly paletteSwatches: readonly string[];
  readonly warnings: readonly string[];
  readonly budget: VfxRecipeBudgetSummary;
}

export interface InvalidVfxRecipeEntry {
  readonly relPath: string;
  readonly bytes: number;
  readonly sha256Hex: string;
  readonly valid: false;
  readonly displayName: string;
  readonly errors: readonly string[];
}

export type WorkspaceVfxRecipeItem = ValidatedVfxRecipeEntry | InvalidVfxRecipeEntry;

export interface DeclaredVfxCueEntry {
  readonly cueId: string;
  readonly label: string;
  readonly recipePath: string;
  readonly consumedBy: string;
}

export interface DeclaredVfxCueManifest {
  readonly manifestPath: string;
  readonly sha256Hex: string;
  readonly cues: readonly DeclaredVfxCueEntry[];
  readonly rawCues: readonly Record<string, unknown>[];
}

export interface VfxPreviewStageDebugState {
  readonly isOpen: boolean;
  readonly workshopTabActive: boolean;
  readonly hasRenderer: boolean;
  readonly hasActiveRaf: boolean;
  readonly hasContextLostListener: boolean;
  readonly hasResizeObserver: boolean;
  readonly surfaceMode: VfxSurfaceMode;
  readonly selectedRelPath: string | null;
  readonly playing: boolean;
  readonly disposalCount: number;
  readonly recipeCount: number;
  readonly validRecipeCount: number;
  readonly declaredCueCount: number;
}

export interface VfxPreviewStageOptions {
  readonly desktop: Pick<
    PressMakeDesktopBridge,
    "listWorkspaceFiles" | "readWorkspaceFile" | "submitManualFileEdit"
  >;
  readonly getSnapshot: () => StudioProjectSnapshot | null;
  readonly isProjectSwitching: () => boolean;
  readonly isAnyWriteRunning: () => boolean;
  readonly isSyncPendingSnapshot: (snap: StudioProjectSnapshot | null) => boolean;
  readonly isInAbCompare: () => boolean;
  readonly isCurrentWorkspaceRevision: (snap: StudioProjectSnapshot) => boolean;
  readonly onPauseSiblingStudios: () => void;
  readonly onResumeSiblingStudios: () => void;
  readonly onInsertComposerDraft: (instruction: string, dedupeToken?: string | null) => void;
  readonly onAfterAtomicCueReplace?: (projectSessionId: string) => Promise<void> | void;
  readonly showToast: (message: string, durationMs?: number) => void;
  readonly loadBundle?: (options?: LoadVfxWebGlBundleOptions) => Promise<VfxWebGlBundleApi | null>;
  readonly requestAnimationFrameFn?: (cb: FrameRequestCallback) => number;
  readonly cancelAnimationFrameFn?: (id: number) => void;
  readonly nowFn?: () => number;
}

export interface VfxPreviewStageController {
  bindEvents(): void;
  isOpen(): boolean;
  openPanel(): void;
  closePanel(): void;
  setWorkshopTabActive(active: boolean): void;
  handleProjectReset(): void;
  syncVisibilityAfterAssetsRender(): void;
  refreshIfActive(): Promise<void>;
  refreshRecipes(): Promise<void>;
  selectRecipe(relPath: string): Promise<void>;
  playSelectedOnce(): Promise<boolean>;
  toggleSurfaceMode(): Promise<void>;
  setSurfaceMode(mode: VfxSurfaceMode): Promise<void>;
  adoptOrDraftSelected(): Promise<boolean>;
  dispose(): void;
  getDebugState(): VfxPreviewStageDebugState;
}

let cachedVfxWebGlBundlePromise: Promise<VfxWebGlBundleApi | null> | null = null;

function readGlobalVfxWebGlBundle(): VfxWebGlBundleApi | null {
  if (typeof globalThis === "undefined") return null;
  const candidate = (globalThis as Record<string, unknown>)[VFX_WEBGL_GLOBAL_KEY];
  if (
    candidate &&
    typeof candidate === "object" &&
    "THREE" in candidate &&
    "createVfxLabManager" in candidate &&
    typeof (candidate as VfxWebGlBundleApi).createVfxLabManager === "function"
  ) {
    return candidate as VfxWebGlBundleApi;
  }
  return null;
}

export function loadVfxWebGlBundle(
  options: LoadVfxWebGlBundleOptions = {},
): Promise<VfxWebGlBundleApi | null> {
  const existing = readGlobalVfxWebGlBundle();
  if (existing) return Promise.resolve(existing);

  if (typeof window === "undefined" || typeof document === "undefined" || !document.head) {
    return Promise.resolve(null);
  }

  const defaultUrl = `./${VFX_WEBGL_BUNDLE_FILENAME}`;
  const scriptUrl = options.scriptUrl ?? defaultUrl;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const useDefaultCache = scriptUrl === defaultUrl;

  if (useDefaultCache && cachedVfxWebGlBundlePromise) {
    return cachedVfxWebGlBundlePromise;
  }

  const promise = new Promise<VfxWebGlBundleApi | null>((resolve) => {
    const script = document.createElement("script");
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (api: VfxWebGlBundleApi | null, removeScript: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      script.removeEventListener("load", onLoad);
      script.removeEventListener("error", onError);
      if (removeScript) script.remove();
      if (!api && useDefaultCache && cachedVfxWebGlBundlePromise === promise) {
        cachedVfxWebGlBundlePromise = null;
      }
      resolve(api);
    };

    const onLoad = () => {
      const loaded = readGlobalVfxWebGlBundle();
      finish(loaded, !loaded);
    };
    const onError = () => finish(null, true);

    script.src = scriptUrl;
    script.async = true;
    script.dataset.pressmakeVfxWebgl = "1";
    script.addEventListener("load", onLoad);
    script.addEventListener("error", onError);

    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => finish(null, true), timeoutMs);
    }

    document.head.appendChild(script);
  });

  if (useDefaultCache) {
    cachedVfxWebGlBundlePromise = promise;
  }
  return promise;
}

export function resetVfxWebGlBundleCacheForTest(): void {
  cachedVfxWebGlBundlePromise = null;
}

export function sanitizeDisplayText(raw: string, maxLen = 80): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, maxLen);
}

export function isSafeVfxRecipePath(relPath: string): boolean {
  const normalized = relPath.trim().replace(/^\.\//, "");
  if (
    !normalized ||
    normalized.includes("\\") ||
    normalized.includes("..") ||
    normalized.includes("%") ||
    normalized.startsWith("/")
  ) {
    return false;
  }
  return SAFE_VFX_RECIPE_PATH_RE.test(normalized);
}

export function extractRecipePaletteSwatches(recipe: VfxRecipeDocument): string[] {
  const out: string[] = [];
  const pushHex = (candidate: unknown) => {
    if (out.length >= 5 || typeof candidate !== "string") return;
    const trimmed = candidate.trim().toLowerCase();
    if (HEX_COLOR_RE.test(trimmed) && !out.includes(trimmed)) {
      out.push(trimmed);
    }
  };
  if (Array.isArray(recipe.palette)) {
    for (const c of recipe.palette) pushHex(c);
  }
  for (const layer of recipe.layers ?? []) {
    if ("grad" in layer && Array.isArray(layer.grad)) {
      for (const stop of layer.grad) {
        if (typeof stop === "string") pushHex(stop);
        else if (stop && typeof stop === "object" && "c" in stop) pushHex(stop.c);
      }
    }
  }
  return out;
}

export function parseAndValidateVfxRecipeFile(params: {
  readonly relPath: string;
  readonly content: string;
  readonly bytes: number;
  readonly sha256Hex: string;
}): WorkspaceVfxRecipeItem {
  const fallbackName = sanitizeDisplayText(
    params.relPath.split("/").pop()?.replace(/\.vfx\.json$/i, "") || params.relPath,
  );
  if (!isSafeVfxRecipePath(params.relPath)) {
    return {
      relPath: params.relPath,
      bytes: params.bytes,
      sha256Hex: params.sha256Hex,
      valid: false,
      displayName: fallbackName || "未命名特效",
      errors: ["特效路径不合法，仅允许 src/vfx/*.vfx.json 内的声明式配方"],
    };
  }
  const utf8Bytes = new TextEncoder().encode(params.content).byteLength;
  if (params.bytes > VFX_RECIPE_LIMITS.maxJsonBytes || utf8Bytes > VFX_RECIPE_LIMITS.maxJsonBytes) {
    return {
      relPath: params.relPath,
      bytes: Math.max(params.bytes, utf8Bytes),
      sha256Hex: params.sha256Hex,
      valid: false,
      displayName: fallbackName || "未命名特效",
      errors: [`特效文件超出安全体积上限（${VFX_RECIPE_LIMITS.maxJsonBytes} 字节）`],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(params.content);
  } catch (err) {
    return {
      relPath: params.relPath,
      bytes: params.bytes,
      sha256Hex: params.sha256Hex,
      valid: false,
      displayName: fallbackName || "未命名特效",
      errors: [`JSON 解析失败：${err instanceof Error ? err.message : "格式无效"}`],
    };
  }

  const result = sanitizeVfxRecipe(parsed);
  if (!result.ok) {
    return {
      relPath: params.relPath,
      bytes: params.bytes,
      sha256Hex: params.sha256Hex,
      valid: false,
      displayName: fallbackName || "未命名特效",
      errors: result.errors.length > 0 ? result.errors : ["特效配方未通过声明式校验"],
    };
  }

  const safeName = sanitizeDisplayText(result.recipe.name || result.recipe.id) || fallbackName;
  const durationSec = Number.isFinite(result.budget.durationSec) && result.budget.durationSec > 0
    ? result.budget.durationSec
    : (result.recipe.durationSec ?? 1.2);
  return {
    relPath: params.relPath,
    bytes: params.bytes,
    sha256Hex: params.sha256Hex,
    valid: true,
    recipe: result.recipe,
    displayName: safeName,
    durationSec,
    layerCount: result.budget.layerCount,
    paletteSwatches: extractRecipePaletteSwatches(result.recipe),
    warnings: result.warnings,
    budget: result.budget,
  };
}

export function parseDeclaredVfxCueManifest(params: {
  readonly manifestPath: string;
  readonly content: string;
  readonly sha256Hex: string;
  readonly workspacePaths: ReadonlySet<string>;
}): DeclaredVfxCueManifest | null {
  if (!VFX_CUE_MANIFEST_PATHS.has(params.manifestPath)) return null;
  if (new TextEncoder().encode(params.content).byteLength > MAX_CUE_MANIFEST_BYTES) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(params.content);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const doc = parsed as Record<string, unknown>;
  if (doc.schemaVersion !== 1 || !Array.isArray(doc.cues)) return null;

  const cues: DeclaredVfxCueEntry[] = [];
  const rawCues: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const raw of doc.cues) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const cueId = typeof entry.cueId === "string" ? entry.cueId.trim() : "";
    const recipePath = typeof entry.recipePath === "string" ? entry.recipePath.trim().replace(/^\.\//, "") : "";
    const consumedBy = typeof entry.consumedBy === "string" ? entry.consumedBy.trim().replace(/^\.\//, "") : "";
    if (!SAFE_CUE_ID_RE.test(cueId) || seen.has(cueId)) continue;
    if (!isSafeVfxRecipePath(recipePath)) continue;
    if (!consumedBy || !params.workspacePaths.has(consumedBy)) continue;
    const label = sanitizeDisplayText(typeof entry.label === "string" ? entry.label : cueId, 48) || cueId;
    seen.add(cueId);
    cues.push({ cueId, label, recipePath, consumedBy });
    rawCues.push({ ...entry, cueId, label, recipePath, consumedBy });
  }
  if (cues.length === 0) return null;
  return {
    manifestPath: params.manifestPath,
    sha256Hex: params.sha256Hex,
    cues,
    rawCues,
  };
}

export function buildVfxComposerDraftPrompt(item: ValidatedVfxRecipeEntry): string {
  return `请将已验证的特效配方 ${item.relPath}（${item.displayName}，id: ${item.recipe.id}）接入当前游戏的对应触发时机。`;
}

function createStoneTileCanvasTexture(
  THREE: typeof THREE_NS,
  surfaceMode: VfxSurfaceMode,
): THREE_NS.Texture | null {
  if (typeof document === "undefined") return null;
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext?.("2d");
  if (!ctx) return null;
  const isDay = surfaceMode !== "dark";

  ctx.fillStyle = isDay ? "#d6dbe0" : "#111827";
  ctx.fillRect(0, 0, size, size);

  const tiles = 4;
  const step = size / tiles;
  const tones = isDay
    ? ["#d9dde1", "#d4d8dd", "#dce0e4", "#d1d6db"]
    : ["#101829", "#151f33", "#0e1524", "#182338"];

  for (let row = 0; row < tiles; row++) {
    const offset = (row % 2) * (step * 0.5);
    for (let col = -1; col <= tiles; col++) {
      const x = col * step + offset;
      const y = row * step;
      ctx.fillStyle = tones[(row * 3 + col + 8) % tones.length]!;
      ctx.fillRect(x + 1, y + 1, step - 2, step - 2);
      ctx.strokeStyle = isDay ? "#bcc4cc" : "#22304a";
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, step - 1, step - 1);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(6, 6);
  tex.needsUpdate = true;
  return tex;
}

interface ActiveVfxGpuRuntime {
  readonly bundle: VfxWebGlBundleApi;
  readonly canvas: HTMLCanvasElement;
  readonly renderer: THREE_NS.WebGLRenderer;
  readonly scene: THREE_NS.Scene;
  readonly camera: THREE_NS.PerspectiveCamera;
  groundTex: THREE_NS.Texture | null;
  readonly groundGeo: THREE_NS.BufferGeometry;
  readonly groundMat: THREE_NS.MeshBasicMaterial;
  readonly ringGeo: THREE_NS.BufferGeometry;
  readonly ringMat: THREE_NS.MeshBasicMaterial;
  vfxManager: VfxLabManager;
  surfaceMode: VfxSurfaceMode;
  readonly onContextLost: (ev: Event) => void;
  readonly resizeObserver: ResizeObserver | null;
}

export function createVfxPreviewStageController(
  options: VfxPreviewStageOptions,
): VfxPreviewStageController {
  const rafFn =
    options.requestAnimationFrameFn ??
    ((cb: FrameRequestCallback) => window.requestAnimationFrame(cb));
  const cancelRafFn =
    options.cancelAnimationFrameFn ??
    ((id: number) => window.cancelAnimationFrame(id));
  const nowFn =
    options.nowFn ??
    (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const loadBundleFn = options.loadBundle ?? loadVfxWebGlBundle;

  let panelOpen = false;
  let workshopTabActive = false;
  let surfaceMode: VfxSurfaceMode = "daylight";
  let recipes: WorkspaceVfxRecipeItem[] = [];
  let selectedRelPath: string | null = null;
  let declaredManifest: DeclaredVfxCueManifest | null = null;
  let selectedCueId = "";
  let refreshSeq = 0;
  let renderInitSeq = 0;
  let gpuRuntime: ActiveVfxGpuRuntime | null = null;
  let activeHandle: VfxInstanceHandle | null = null;
  let rafId: number | null = null;
  let simTimeSec = 0;
  let lastFrameMs = 0;
  let playing = false;
  let disposalCount = 0;
  let disposed = false;
  let contextLostNotice = false;
  let adoptBusy = false;

  const getViewAssets = () => document.getElementById("view-assets");
  const getShellEl = () => document.getElementById("vfx-workshop-shell");
  const getVfxPillBtn = () => document.getElementById("btn-assets-cat-vfx") as HTMLButtonElement | null;
  const getCatPillsWrap = () => document.getElementById("assets-cat-pills");
  const getShelfList = () => document.getElementById("vfx-shelf-list");
  const getShelfCount = () => document.getElementById("vfx-shelf-count");
  const getTitleEl = () => document.getElementById("vfx-stage-title");
  const getMetaEl = () => document.getElementById("vfx-stage-meta");
  const getViewportWrap = () => document.getElementById("vfx-viewport-wrap");
  const getCanvas = () => document.getElementById("vfx-preview-canvas") as HTMLCanvasElement | null;
  const getEmptyEl = () => document.getElementById("vfx-viewport-empty");
  const getEmptyTitleEl = () => document.getElementById("vfx-empty-title");
  const getEmptySubEl = () => document.getElementById("vfx-empty-sub");
  const getStatusPillEl = () => document.getElementById("vfx-stage-status");
  const getBgToggleBtn = () => document.getElementById("btn-vfx-bg-toggle") as HTMLButtonElement | null;
  const getPlayBtn = () => document.getElementById("btn-vfx-play") as HTMLButtonElement | null;
  const getAdoptBtn = () => document.getElementById("btn-vfx-adopt") as HTMLButtonElement | null;
  const getCueSelectEl = () => document.getElementById("vfx-cue-select") as HTMLSelectElement | null;

  function getSelectedItem(): WorkspaceVfxRecipeItem | null {
    if (!selectedRelPath) return null;
    return recipes.find((item) => item.relPath === selectedRelPath) ?? null;
  }

  function stopPlaybackLoop(): void {
    if (rafId !== null) {
      cancelRafFn(rafId);
      rafId = null;
    }
    if (activeHandle) {
      try {
        activeHandle.stop();
      } catch {
        // Ignore stop errors on already disposed handles.
      }
      activeHandle = null;
    }
    playing = false;
    simTimeSec = 0;
  }

  function teardownGpuRuntime(): void {
    renderInitSeq++;
    stopPlaybackLoop();
    const rt = gpuRuntime;
    if (!rt) return;
    gpuRuntime = null;
    disposalCount++;

    try {
      rt.canvas.removeEventListener("webglcontextlost", rt.onContextLost);
    } catch {
      // Ignore listener removal errors.
    }
    try {
      rt.resizeObserver?.disconnect();
    } catch {
      // Ignore ResizeObserver cleanup errors.
    }
    try {
      rt.vfxManager.dispose();
    } catch {
      // Ignore disposal errors when context is already lost.
    }
    try {
      rt.groundTex?.dispose();
    } catch {
      // Ignore texture disposal errors.
    }
    try {
      rt.groundGeo.dispose();
      rt.groundMat.dispose();
      rt.ringGeo.dispose();
      rt.ringMat.dispose();
    } catch {
      // Ignore geometry/material disposal errors.
    }
    try {
      rt.renderer.renderLists?.dispose?.();
      rt.renderer.dispose();
    } catch {
      // Ignore renderer disposal errors.
    }
  }

  function setStatusPill(text: string | null): void {
    const pill = getStatusPillEl();
    if (!pill) return;
    if (!text) {
      pill.textContent = "";
      pill.classList.add("hidden");
    } else {
      pill.textContent = text;
      pill.classList.remove("hidden");
    }
  }

  function showViewportOverlay(title: string, sub: string): void {
    const emptyEl = getEmptyEl();
    const titleEl = getEmptyTitleEl();
    const subEl = getEmptySubEl();
    const canvas = getCanvas();
    if (titleEl) titleEl.textContent = title;
    if (subEl) subEl.textContent = sub;
    emptyEl?.classList.remove("hidden");
    canvas?.classList.add("hidden");
  }

  function hideViewportOverlay(): void {
    getEmptyEl()?.classList.add("hidden");
    getCanvas()?.classList.remove("hidden");
  }

  function syncToolbarAndActions(): void {
    const snap = options.getSnapshot();
    const selected = getSelectedItem();
    const validSelected = selected && selected.valid ? selected : null;
    const viewportWrap = getViewportWrap();
    if (viewportWrap) {
      viewportWrap.dataset.surfaceMode = surfaceMode;
    }

    const bgBtn = getBgToggleBtn();
    if (bgBtn) {
      const isNight = surfaceMode === "dark";
      bgBtn.textContent = isNight ? "夜间背景" : "日间背景";
      bgBtn.setAttribute("aria-pressed", String(isNight));
      bgBtn.setAttribute("aria-label", isNight ? "切换为日间背景" : "切换为夜间背景");
      bgBtn.disabled = !validSelected;
    }

    const playBtn = getPlayBtn();
    if (playBtn) {
      playBtn.disabled = !validSelected;
      playBtn.setAttribute("aria-label", "播放特效");
      playBtn.textContent = playing ? "重播特效" : "播放特效";
    }

    const cueSelect = getCueSelectEl();
    const hasDeclaredCues = Boolean(declaredManifest && declaredManifest.cues.length > 0);
    if (cueSelect) {
      cueSelect.replaceChildren();
      if (hasDeclaredCues && declaredManifest) {
        for (const cue of declaredManifest.cues) {
          const opt = document.createElement("option");
          opt.value = cue.cueId;
          opt.textContent = `${cue.label} (${cue.cueId})`;
          cueSelect.appendChild(opt);
        }
        if (!declaredManifest.cues.some((c) => c.cueId === selectedCueId)) {
          selectedCueId = declaredManifest.cues[0]!.cueId;
        }
        cueSelect.value = selectedCueId;
        cueSelect.classList.remove("hidden");
        cueSelect.disabled = !validSelected || adoptBusy;
      } else {
        selectedCueId = "";
        cueSelect.classList.add("hidden");
      }
    }

    const adoptBtn = getAdoptBtn();
    if (adoptBtn) {
      if (hasDeclaredCues) {
        const writeBlocked =
          !snap ||
          snap.pointers.previewRev === null ||
          snap.needsRepair ||
          options.isAnyWriteRunning() ||
          options.isProjectSwitching() ||
          options.isInAbCompare() ||
          options.isSyncPendingSnapshot(snap);
        adoptBtn.textContent = adoptBusy ? "正在替换…" : "使用此特效";
        adoptBtn.setAttribute("aria-label", "使用此特效");
        adoptBtn.title = "原子替换当前项目已声明并消费的特效槽位";
        adoptBtn.disabled = !validSelected || adoptBusy || writeBlocked;
      } else {
        adoptBtn.textContent = "用于当前游戏";
        adoptBtn.setAttribute("aria-label", "用于当前游戏");
        adoptBtn.title = "将已验证的特效配方路径带入对话输入框，由创作回合安全接入游戏";
        adoptBtn.disabled = !validSelected || !snap;
      }
    }

    const titleEl = getTitleEl();
    const metaEl = getMetaEl();
    if (!selected) {
      if (titleEl) titleEl.textContent = "特效实时预览";
      if (metaEl) {
        metaEl.textContent = snap
          ? "点选左侧已验证的 src/vfx/*.vfx.json 特效配方查看效果"
          : "打开项目后自动扫描声明式特效配方";
      }
    } else if (!selected.valid) {
      if (titleEl) titleEl.textContent = selected.displayName;
      if (metaEl) metaEl.textContent = `配方未就绪 · ${selected.relPath}`;
    } else {
      if (titleEl) titleEl.textContent = selected.displayName;
      const warnSuffix = selected.warnings.length > 0 ? ` · ${selected.warnings.length} 条提示` : "";
      if (metaEl) {
        metaEl.textContent = `${selected.durationSec.toFixed(2)}s · ${selected.layerCount} 层 · ${selected.relPath}${warnSuffix}`;
      }
    }
  }

  function renderShelf(): void {
    const list = getShelfList();
    const countEl = getShelfCount();
    if (!list) return;
    list.replaceChildren();
    if (countEl) {
      countEl.textContent = recipes.length > 0 ? String(recipes.length) : "";
    }

    const snap = options.getSnapshot();
    if (recipes.length === 0) {
      const empty = document.createElement("div");
      empty.className = "vfx-shelf-empty";
      empty.textContent = snap
        ? "当前项目还没有 src/vfx/*.vfx.json 特效配方。可以在对话里让 AI 生成自定义 3D 特效。"
        : "打开项目后自动扫描特效配方";
      list.appendChild(empty);
      return;
    }

    for (const item of recipes) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `vfx-shelf-item${item.relPath === selectedRelPath ? " active" : ""}${item.valid ? "" : " is-invalid"}`;
      btn.dataset.vfxPath = item.relPath;
      btn.title = item.relPath;

      const top = document.createElement("div");
      top.className = "vfx-shelf-item-top";

      const name = document.createElement("span");
      name.className = "vfx-shelf-item-name";
      name.textContent = item.displayName;
      top.appendChild(name);

      if (item.valid && item.paletteSwatches.length > 0) {
        const swatches = document.createElement("span");
        swatches.className = "vfx-shelf-swatches";
        swatches.setAttribute("aria-hidden", "true");
        for (const hex of item.paletteSwatches.slice(0, 4)) {
          const dot = document.createElement("span");
          dot.className = "vfx-shelf-swatch";
          dot.style.background = hex;
          swatches.appendChild(dot);
        }
        top.appendChild(swatches);
      }

      const meta = document.createElement("span");
      meta.className = "vfx-shelf-item-meta";
      meta.textContent = item.valid
        ? `${item.durationSec.toFixed(2)}s · ${item.layerCount} 层`
        : "配方未就绪 · 未通过校验";

      btn.append(top, meta);
      btn.addEventListener("click", () => {
        void selectRecipe(item.relPath);
      });
      list.appendChild(btn);
    }
  }

  function resizeGpuRuntime(rt: ActiveVfxGpuRuntime): void {
    const wrap = getViewportWrap();
    const rect = wrap?.getBoundingClientRect();
    const cssW = Math.max(240, Math.round(rect?.width || 640));
    const cssH = Math.max(180, Math.round(rect?.height || 360));
    const dpr = Math.min(2, (typeof window !== "undefined" ? window.devicePixelRatio : 1) || 1);
    rt.renderer.setPixelRatio(dpr);
    rt.renderer.setSize(cssW, cssH, false);
    rt.camera.aspect = cssW / cssH;
    rt.camera.updateProjectionMatrix();
  }

  function applySurfaceModeToRuntime(rt: ActiveVfxGpuRuntime, nextMode: VfxSurfaceMode): void {
    const { THREE } = rt.bundle;
    const isDay = nextMode !== "dark";
    rt.scene.background = new THREE.Color(isDay ? "#d9dee3" : "#0b101c");

    const oldTex = rt.groundTex;
    const nextTex = createStoneTileCanvasTexture(THREE, nextMode);
    rt.groundTex = nextTex;
    rt.groundMat.map = nextTex;
    rt.groundMat.color.set(isDay ? "#ffffff" : "#141e33");
    rt.groundMat.needsUpdate = true;
    oldTex?.dispose();

    rt.ringMat.color.set(isDay ? "#aeb8c2" : "#24324c");
    rt.ringMat.opacity = isDay ? 0.55 : 0.45;
    rt.ringMat.needsUpdate = true;

    if (rt.surfaceMode !== nextMode) {
      try {
        rt.vfxManager.dispose();
      } catch {
        // Ignore disposal errors when switching surface modes.
      }
      rt.vfxManager = rt.bundle.createVfxLabManager(rt.scene, {
        surfaceMode: nextMode,
        maxActiveInstances: 4,
      });
      rt.surfaceMode = nextMode;
    }
  }

  async function ensureGpuRuntime(): Promise<ActiveVfxGpuRuntime | null> {
    if (disposed || !panelOpen || !workshopTabActive) return null;
    if (gpuRuntime) return gpuRuntime;

    const canvas = getCanvas();
    if (!canvas) return null;
    const seq = ++renderInitSeq;
    const bundle = await loadBundleFn();
    if (disposed || !panelOpen || !workshopTabActive || seq !== renderInitSeq) {
      return null;
    }
    if (!bundle) {
      showViewportOverlay("3D 特效渲染引擎未就绪", "未能加载轻量 Three.js 特效预览模块，请重试或刷新。");
      setStatusPill(null);
      return null;
    }

    const { THREE, createVfxLabManager } = bundle;
    let renderer: THREE_NS.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: false,
        powerPreference: "low-power",
      });
    } catch {
      showViewportOverlay("当前环境不支持 WebGL 特效预览", "请检查图形加速状态；你仍可将已验证配方直接带入对话使用。");
      setStatusPill(null);
      return null;
    }
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    const scene = new THREE.Scene();
    const isDay = surfaceMode !== "dark";
    scene.background = new THREE.Color(isDay ? "#d9dee3" : "#0b101c");

    const groundTex = createStoneTileCanvasTexture(THREE, surfaceMode);
    const groundGeo = new THREE.PlaneGeometry(24, 24);
    const groundMat = new THREE.MeshBasicMaterial({
      ...(groundTex ? { map: groundTex } : {}),
      color: isDay ? "#ffffff" : "#141e33",
    });
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = 0;
    scene.add(ground);

    const ringGeo = new THREE.RingGeometry(1.48, 1.52, 64);
    const ringMat = new THREE.MeshBasicMaterial({
      color: isDay ? "#aeb8c2" : "#24324c",
      side: THREE.DoubleSide,
      transparent: true,
      opacity: isDay ? 0.55 : 0.45,
    });
    const refRing = new THREE.Mesh(ringGeo, ringMat);
    refRing.rotation.x = -Math.PI / 2;
    refRing.position.y = 0.005;
    scene.add(refRing);

    const camera = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 100);
    camera.position.set(0, 3.25, 6.35);
    camera.lookAt(0, 1.15, 0);

    let vfxManager: VfxLabManager;
    try {
      vfxManager = createVfxLabManager(scene, {
        surfaceMode,
        maxActiveInstances: 4,
      });
    } catch {
      groundTex?.dispose();
      groundGeo.dispose();
      groundMat.dispose();
      ringGeo.dispose();
      ringMat.dispose();
      renderer.dispose();
      showViewportOverlay("特效运行时初始化失败", "无法初始化声明式特效管理器，请刷新重试。");
      setStatusPill(null);
      return null;
    }

    const onContextLost = (ev: Event) => {
      ev.preventDefault?.();
      contextLostNotice = true;
      teardownGpuRuntime();
      showViewportOverlay("图形上下文已释放", "WebGL 上下文暂时中断，点击「播放特效」可重新初始化预览。");
      setStatusPill(null);
      syncToolbarAndActions();
    };
    canvas.addEventListener("webglcontextlost", onContextLost);

    const wrap = getViewportWrap();
    const resizeObserver =
      wrap && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (!gpuRuntime || !panelOpen || !workshopTabActive) return;
            resizeGpuRuntime(gpuRuntime);
            gpuRuntime.renderer.render(gpuRuntime.scene, gpuRuntime.camera);
          })
        : null;
    if (wrap) resizeObserver?.observe(wrap);

    const runtime: ActiveVfxGpuRuntime = {
      bundle,
      canvas,
      renderer,
      scene,
      camera,
      groundTex,
      groundGeo,
      groundMat,
      ringGeo,
      ringMat,
      vfxManager,
      surfaceMode,
      onContextLost,
      resizeObserver,
    };
    gpuRuntime = runtime;
    contextLostNotice = false;
    resizeGpuRuntime(runtime);
    hideViewportOverlay();
    runtime.renderer.render(runtime.scene, runtime.camera);
    return runtime;
  }

  function renderIdleStageForSelected(): void {
    const selected = getSelectedItem();
    if (!selected) {
      teardownGpuRuntime();
      showViewportOverlay(
        "声明式 3D 特效预览台",
        options.getSnapshot()
          ? "当前项目暂无已验证的 src/vfx/*.vfx.json 配方"
          : "打开项目后自动扫描声明式特效配方",
      );
      setStatusPill(null);
      return;
    }
    if (!selected.valid) {
      teardownGpuRuntime();
      showViewportOverlay("配方未就绪 · 无法预览", selected.errors.join("；"));
      setStatusPill(null);
      return;
    }
    if (contextLostNotice) return;
    if (gpuRuntime) {
      hideViewportOverlay();
      gpuRuntime.vfxManager.reset();
      gpuRuntime.renderer.render(gpuRuntime.scene, gpuRuntime.camera);
      setStatusPill("点击「播放特效」查看一次完整演出");
    }
  }

  async function selectRecipe(relPath: string): Promise<void> {
    stopPlaybackLoop();
    selectedRelPath = relPath;
    contextLostNotice = false;
    renderShelf();
    syncToolbarAndActions();

    const item = getSelectedItem();
    if (!item || !item.valid) {
      renderIdleStageForSelected();
      return;
    }
    if (!panelOpen || !workshopTabActive) return;

    const rt = await ensureGpuRuntime();
    if (!rt || selectedRelPath !== relPath || !panelOpen || !workshopTabActive) return;
    applySurfaceModeToRuntime(rt, surfaceMode);
    rt.vfxManager.reset();
    try {
      rt.vfxManager.registerRecipe(item.recipe);
    } catch (err) {
      teardownGpuRuntime();
      showViewportOverlay(
        "配方加载失败",
        err instanceof Error ? err.message : "声明式特效注册失败",
      );
      setStatusPill(null);
      return;
    }
    hideViewportOverlay();
    rt.renderer.render(rt.scene, rt.camera);
    setStatusPill("点击「播放特效」查看一次完整演出");
    syncToolbarAndActions();
  }

  async function playSelectedOnce(): Promise<boolean> {
    if (disposed || !panelOpen || !workshopTabActive) return false;
    const item = getSelectedItem();
    if (!item || !item.valid) {
      renderIdleStageForSelected();
      return false;
    }

    stopPlaybackLoop();
    contextLostNotice = false;
    const rt = await ensureGpuRuntime();
    if (!rt || !panelOpen || !workshopTabActive || selectedRelPath !== item.relPath) {
      return false;
    }

    applySurfaceModeToRuntime(rt, surfaceMode);
    rt.vfxManager.reset();
    let handle: VfxInstanceHandle;
    try {
      rt.vfxManager.registerRecipe(item.recipe);
      handle = rt.vfxManager.spawn(item.recipe.id, {
        position: [0, 0, 0],
        scale: 1,
        loop: false,
        startTime: 0,
        surfaceMode,
      });
    } catch (err) {
      teardownGpuRuntime();
      showViewportOverlay(
        "特效播放受阻",
        err instanceof Error ? err.message : "无法实例化该声明式特效",
      );
      setStatusPill(null);
      syncToolbarAndActions();
      return false;
    }

    const totalDuration = Math.max(0.15, handle.duration || item.durationSec);
    activeHandle = handle;
    simTimeSec = 0;
    lastFrameMs = nowFn();
    playing = true;
    hideViewportOverlay();
    rt.vfxManager.update(0);
    rt.renderer.render(rt.scene, rt.camera);
    setStatusPill(`播放中 · 0.00s / ${totalDuration.toFixed(2)}s · Seed ${VFX_PREVIEW_DETERMINISTIC_SEED}`);
    syncToolbarAndActions();

    const step = () => {
      rafId = null;
      if (disposed || !playing || !gpuRuntime || gpuRuntime !== rt || !panelOpen || !workshopTabActive) {
        return;
      }
      const now = nowFn();
      const rawDt = Math.max(0, (now - lastFrameMs) / 1000);
      lastFrameMs = now;
      const dt = Math.min(0.05, rawDt > 0 ? rawDt : 1 / 60);
      simTimeSec += dt;

      rt.vfxManager.update(simTimeSec);
      rt.renderer.render(rt.scene, rt.camera);

      if (simTimeSec >= totalDuration || !handle.isActive()) {
        stopPlaybackLoop();
        rt.vfxManager.reset();
        rt.renderer.render(rt.scene, rt.camera);
        setStatusPill(`播放完成（${totalDuration.toFixed(2)}s）· 点击「播放特效」再次预览`);
        syncToolbarAndActions();
        return;
      }

      setStatusPill(`播放中 · ${simTimeSec.toFixed(2)}s / ${totalDuration.toFixed(2)}s · Seed ${VFX_PREVIEW_DETERMINISTIC_SEED}`);
      rafId = rafFn(step);
    };

    rafId = rafFn(step);
    return true;
  }

  async function setSurfaceMode(mode: VfxSurfaceMode): Promise<void> {
    if (surfaceMode === mode) return;
    surfaceMode = mode;
    stopPlaybackLoop();
    if (gpuRuntime) {
      applySurfaceModeToRuntime(gpuRuntime, surfaceMode);
      gpuRuntime.renderer.render(gpuRuntime.scene, gpuRuntime.camera);
    }
    syncToolbarAndActions();
    if (getSelectedItem()?.valid && panelOpen && workshopTabActive) {
      setStatusPill(
        surfaceMode === "dark"
          ? "已切换至夜间背景 · 点击「播放特效」查看"
          : "已切换至日间背景 · 点击「播放特效」查看",
      );
    }
  }

  async function toggleSurfaceMode(): Promise<void> {
    await setSurfaceMode(surfaceMode === "daylight" ? "dark" : "daylight");
  }

  async function adoptOrDraftSelected(): Promise<boolean> {
    const snap = options.getSnapshot();
    const item = getSelectedItem();
    if (!snap || !item || !item.valid) return false;

    if (declaredManifest && declaredManifest.cues.length > 0) {
      const targetCueId = selectedCueId || declaredManifest.cues[0]!.cueId;
      const cueIndex = declaredManifest.rawCues.findIndex((c) => c.cueId === targetCueId);
      if (cueIndex < 0) return false;
      if (
        adoptBusy ||
        snap.pointers.previewRev === null ||
        snap.needsRepair ||
        options.isAnyWriteRunning() ||
        options.isProjectSwitching() ||
        options.isInAbCompare() ||
        options.isSyncPendingSnapshot(snap)
      ) {
        return false;
      }

      adoptBusy = true;
      syncToolbarAndActions();
      const origSessionId = snap.projectSessionId;
      try {
        const updatedCues = declaredManifest.rawCues.map((entry, idx) =>
          idx === cueIndex ? { ...entry, recipePath: item.relPath } : entry,
        );
        const nextContent = `${JSON.stringify({ schemaVersion: 1, cues: updatedCues }, null, 2)}\n`;
        const res = await options.desktop.submitManualFileEdit({
          projectId: snap.project.projectId,
          projectSessionId: origSessionId,
          expectedRevision: snap.pointers.previewRev,
          expectedCasVersion: snap.pointers.casVersion,
          edits: [
            {
              path: declaredManifest.manifestPath,
              content: nextContent,
              expectedSha256Hex: declaredManifest.sha256Hex,
            },
          ],
          summary: `替换特效槽位 ${targetCueId} -> ${item.relPath}`,
        });
        if (options.getSnapshot()?.projectSessionId !== origSessionId || options.isProjectSwitching()) {
          return false;
        }
        if (res.committed) {
          options.showToast(`已将特效槽位「${targetCueId}」替换为 ${item.displayName}`);
          await options.onAfterAtomicCueReplace?.(origSessionId);
          await refreshRecipes();
          return true;
        }
        options.showToast(
          `未能应用特效替换：${res.errorMessage ?? "工作区版本已变化，请刷新后重试"}`,
          3600,
        );
        return false;
      } catch (err) {
        options.showToast(
          `特效替换失败：${err instanceof Error ? err.message : String(err)}`,
          3600,
        );
        return false;
      } finally {
        adoptBusy = false;
        syncToolbarAndActions();
      }
    }

    // Honest non-claimed fallback: targeted composer draft referencing verified recipe path.
    const prompt = buildVfxComposerDraftPrompt(item);
    options.onInsertComposerDraft(prompt, item.relPath);
    options.showToast(`已将已验证特效「${item.displayName}」带入对话，发送后接入游戏`, 3200);
    return true;
  }

  async function refreshRecipes(): Promise<void> {
    const snap = options.getSnapshot();
    const seq = ++refreshSeq;
    if (!snap || options.isProjectSwitching() || options.isSyncPendingSnapshot(snap)) {
      recipes = [];
      selectedRelPath = null;
      declaredManifest = null;
      teardownGpuRuntime();
      renderShelf();
      syncToolbarAndActions();
      renderIdleStageForSelected();
      return;
    }

    const isStillCurrent = () =>
      !disposed &&
      seq === refreshSeq &&
      !options.isProjectSwitching() &&
      options.isCurrentWorkspaceRevision(snap);

    try {
      const files: WorkspaceFileEntry[] = await options.desktop.listWorkspaceFiles({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
      });
      if (!isStillCurrent()) return;

      const workspacePaths = new Set(files.map((f) => f.path.replace(/^\.\//, "")));
      const vfxFiles = files
        .filter((f) => isSafeVfxRecipePath(f.path))
        .sort((a, b) => a.path.localeCompare(b.path))
        .slice(0, MAX_VFX_RECIPES_LISTED);

      const loadedRecipes: WorkspaceVfxRecipeItem[] = [];
      for (const file of vfxFiles) {
        if (!isStillCurrent()) return;
        try {
          const contentRes = await options.desktop.readWorkspaceFile({
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
            relPath: file.path,
          });
          if (!isStillCurrent()) return;
          loadedRecipes.push(
            parseAndValidateVfxRecipeFile({
              relPath: file.path,
              content: contentRes.content,
              bytes: contentRes.bytes,
              sha256Hex: contentRes.sha256Hex,
            }),
          );
        } catch (err) {
          loadedRecipes.push({
            relPath: file.path,
            bytes: file.bytes,
            sha256Hex: "",
            valid: false,
            displayName: sanitizeDisplayText(file.path.split("/").pop()?.replace(/\.vfx\.json$/i, "") || file.path),
            errors: [err instanceof Error ? err.message : "读取特效配方失败"],
          });
        }
      }

      let foundManifest: DeclaredVfxCueManifest | null = null;
      for (const manifestPath of VFX_CUE_MANIFEST_PATHS) {
        if (!workspacePaths.has(manifestPath)) continue;
        try {
          const mRes = await options.desktop.readWorkspaceFile({
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
            relPath: manifestPath,
          });
          if (!isStillCurrent()) return;
          foundManifest = parseDeclaredVfxCueManifest({
            manifestPath,
            content: mRes.content,
            sha256Hex: mRes.sha256Hex,
            workspacePaths,
          });
          if (foundManifest) break;
        } catch {
          // Ignore unreadable cue manifest and stay on honest composer draft flow.
        }
      }

      if (!isStillCurrent()) return;
      recipes = loadedRecipes;
      declaredManifest = foundManifest;

      const stillExists = selectedRelPath && recipes.some((r) => r.relPath === selectedRelPath);
      if (!stillExists) {
        const firstValid = recipes.find((r) => r.valid);
        selectedRelPath = firstValid?.relPath ?? recipes[0]?.relPath ?? null;
      }

      renderShelf();
      syncToolbarAndActions();
      if (selectedRelPath && panelOpen && workshopTabActive) {
        await selectRecipe(selectedRelPath);
      } else {
        renderIdleStageForSelected();
      }
    } catch {
      if (!isStillCurrent()) return;
      recipes = [];
      selectedRelPath = null;
      declaredManifest = null;
      teardownGpuRuntime();
      renderShelf();
      syncToolbarAndActions();
      renderIdleStageForSelected();
    }
  }

  function applyPillSelectionVisuals(): void {
    const viewAssets = getViewAssets();
    const shell = getShellEl();
    const vfxPill = getVfxPillBtn();
    const pillsWrap = getCatPillsWrap();

    viewAssets?.classList.toggle("vfx-panel-active", panelOpen);
    shell?.classList.toggle("hidden", !panelOpen);
    if (vfxPill) {
      vfxPill.classList.toggle("active", panelOpen);
      vfxPill.setAttribute("aria-selected", String(panelOpen));
    }
    if (panelOpen && pillsWrap) {
      for (const btn of pillsWrap.querySelectorAll<HTMLButtonElement>("[data-assets-cat]")) {
        btn.classList.remove("active");
        btn.setAttribute("aria-selected", "false");
      }
    }
  }

  function openPanel(): void {
    if (disposed) return;
    const wasOpen = panelOpen;
    panelOpen = true;
    applyPillSelectionVisuals();
    options.onPauseSiblingStudios();
    if (typeof window !== "undefined" && typeof Event === "function") {
      window.dispatchEvent(new Event(WORKSHOP_AUDIO_PAUSE_EVENT));
    }
    renderShelf();
    syncToolbarAndActions();
    if (!wasOpen || recipes.length === 0) {
      void refreshRecipes();
    } else if (selectedRelPath && workshopTabActive) {
      void selectRecipe(selectedRelPath);
    }
  }

  function closePanel(): void {
    const wasOpen = panelOpen;
    panelOpen = false;
    teardownGpuRuntime();
    applyPillSelectionVisuals();
    if (wasOpen && workshopTabActive) {
      options.onResumeSiblingStudios();
    }
  }

  function setWorkshopTabActive(active: boolean): void {
    workshopTabActive = active;
    if (!active) {
      teardownGpuRuntime();
      if (typeof window !== "undefined" && typeof Event === "function") {
        window.dispatchEvent(new Event(WORKSHOP_AUDIO_PAUSE_EVENT));
      }
      return;
    }
    if (panelOpen) {
      applyPillSelectionVisuals();
      void refreshRecipes();
    }
  }

  function handleProjectReset(): void {
    refreshSeq++;
    panelOpen = false;
    recipes = [];
    selectedRelPath = null;
    declaredManifest = null;
    selectedCueId = "";
    contextLostNotice = false;
    teardownGpuRuntime();
    applyPillSelectionVisuals();
    renderShelf();
    syncToolbarAndActions();
  }

  function syncVisibilityAfterAssetsRender(): void {
    if (panelOpen) {
      applyPillSelectionVisuals();
      options.onPauseSiblingStudios();
    }
  }

  async function refreshIfActive(): Promise<void> {
    if (panelOpen && workshopTabActive) {
      await refreshRecipes();
    }
  }

  function bindEvents(): void {
    const vfxPill = getVfxPillBtn();
    vfxPill?.addEventListener("click", () => {
      openPanel();
    });
    const pillsWrap = getCatPillsWrap();
    if (pillsWrap) {
      for (const btn of pillsWrap.querySelectorAll<HTMLButtonElement>("[data-assets-cat]")) {
        btn.addEventListener("click", () => {
          if (panelOpen) {
            closePanel();
          }
        });
      }
    }
    document.getElementById("btn-vfx-refresh")?.addEventListener("click", () => {
      void refreshRecipes();
    });
    getBgToggleBtn()?.addEventListener("click", () => {
      void toggleSurfaceMode();
    });
    getPlayBtn()?.addEventListener("click", () => {
      void playSelectedOnce();
    });
    getAdoptBtn()?.addEventListener("click", () => {
      void adoptOrDraftSelected();
    });
    getCueSelectEl()?.addEventListener("change", () => {
      selectedCueId = getCueSelectEl()?.value ?? "";
    });
  }

  function dispose(): void {
    disposed = true;
    refreshSeq++;
    teardownGpuRuntime();
  }

  function getDebugState(): VfxPreviewStageDebugState {
    return {
      isOpen: panelOpen,
      workshopTabActive,
      hasRenderer: Boolean(gpuRuntime),
      hasActiveRaf: rafId !== null,
      hasContextLostListener: Boolean(gpuRuntime),
      hasResizeObserver: Boolean(gpuRuntime?.resizeObserver),
      surfaceMode,
      selectedRelPath,
      playing,
      disposalCount,
      recipeCount: recipes.length,
      validRecipeCount: recipes.filter((r) => r.valid).length,
      declaredCueCount: declaredManifest?.cues.length ?? 0,
    };
  }

  return {
    bindEvents,
    isOpen: () => panelOpen,
    openPanel,
    closePanel,
    setWorkshopTabActive,
    handleProjectReset,
    syncVisibilityAfterAssetsRender,
    refreshIfActive,
    refreshRecipes,
    selectRecipe,
    playSelectedOnce,
    toggleSurfaceMode,
    setSurfaceMode,
    adoptOrDraftSelected,
    dispose,
    getDebugState,
  };
}
