import * as THREE from "three";
import {
  resolveShellOptionsFromLookSpec,
  type BoundThreeLookSpecInput,
} from "./look-spec-adapter.js";
import { getActiveSceneProbe, type PressMakeSceneProbeEntry } from "./scene-probe.js";
import {
  createWorldPresentation,
  type WorldLightingPresetId,
  type WorldPresentationHandle,
  type WorldPresentationOptions,
  type WorldPresentationTelemetry,
  type WorldPresentationUpdateParams,
} from "./world-presentation.js";

export interface StageSelectableMeta {
  readonly objectId?: string;
  readonly id?: string;
  readonly label?: string;
  readonly kind?: string;
  readonly selectable?: boolean;
  readonly enabled?: boolean;
  readonly [key: string]: unknown;
}

export interface StagePickHit {
  /** Resolved selectable root carrying `userData.pressmakeSelectable` or `userData.pm`. */
  readonly object: THREE.Object3D;
  /** Exact child `Mesh`/`Points`/`Line` intersected by `THREE.Raycaster`. */
  readonly hitObject: THREE.Object3D;
  /** Raycaster distance from camera origin in world units (results are sorted ascending). */
  readonly distance: number;
  readonly point: THREE.Vector3;
  readonly faceIndex: number | null;
  readonly instanceId?: number;
  readonly objectId: string;
  readonly label: string;
  readonly kind: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface StagePickOptions {
  /** Candidate object trees to raycast against (defaults to `scene.children`). */
  readonly roots?: readonly THREE.Object3D[];
  /** When true, an opaque non-selectable mesh in front blocks selectable hits behind it (default false). */
  readonly respectOccluders?: boolean;
  readonly minDistance?: number;
  readonly maxDistance?: number;
  readonly recursive?: boolean;
  /** Include untagged visible scene meshes even without `pressmakeSelectable` / `pm` (default false). */
  readonly includeUntagged?: boolean;
}

export type StagePickCoordinates =
  | { readonly ndcX: number; readonly ndcY: number }
  | { readonly normX: number; readonly normY: number }
  | { readonly clientX: number; readonly clientY: number };

export interface StagePicker {
  pickAtNdc(ndcX: number, ndcY: number, opts?: StagePickOptions): StagePickHit | null;
  pickAllAtNdc(ndcX: number, ndcY: number, opts?: StagePickOptions): StagePickHit[];
  pickAtNormalized(normX: number, normY: number, opts?: StagePickOptions): StagePickHit | null;
  pickAllAtNormalized(normX: number, normY: number, opts?: StagePickOptions): StagePickHit[];
  pickAtClient(clientX: number, clientY: number, opts?: StagePickOptions): StagePickHit | null;
  pickAllAtClient(clientX: number, clientY: number, opts?: StagePickOptions): StagePickHit[];
  pick(coords: StagePickCoordinates, opts?: StagePickOptions): StagePickHit | null;
  pickAll(coords: StagePickCoordinates, opts?: StagePickOptions): StagePickHit[];
}

export type ThreeGameShellErrorSource = "frame" | "render";
export type ThreeGameShellErrorCode = "PM_SHELL_FRAME_ERROR" | "PM_SHELL_RENDER_ERROR";

export const SHELL_FRAME_ERROR_CODE: ThreeGameShellErrorCode = "PM_SHELL_FRAME_ERROR";
export const SHELL_RENDER_ERROR_CODE: ThreeGameShellErrorCode = "PM_SHELL_RENDER_ERROR";

export interface ThreeGameShellFrameError {
  readonly code: ThreeGameShellErrorCode;
  readonly source: ThreeGameShellErrorSource;
  readonly message: string;
  readonly error: unknown;
  readonly consecutiveRenderErrors: number;
  readonly renderHalted: boolean;
  readonly timestamp: number;
}

export interface ThreeGameShellOptions extends Omit<WorldPresentationOptions, "width" | "height" | "dpr"> {
  /** Host DOM element where a new WebGL2 canvas is mounted when `renderer` is omitted. */
  readonly container?: HTMLElement | null;
  /** Optional existing canvas element (used only when `renderer` is omitted). */
  readonly canvas?: HTMLCanvasElement | null;
  /** Optional pre-created or mock `THREE.WebGLRenderer`. */
  readonly renderer?: THREE.WebGLRenderer;
  /** WebGL2 renderer/context options when the shell creates the renderer. */
  readonly rendererOptions?: THREE.WebGLRendererParameters;
  /** Optional pre-created `THREE.Scene`. */
  readonly scene?: THREE.Scene;
  /** Optional pre-created `THREE.PerspectiveCamera`. */
  readonly camera?: THREE.PerspectiveCamera;
  readonly fov?: number;
  readonly near?: number;
  readonly far?: number;
  readonly cameraPosition?: readonly [number, number, number];
  readonly cameraLookAt?: readonly [number, number, number];
  readonly width?: number;
  readonly height?: number;
  readonly dpr?: number;
  /** Maximum DPR applied on creation and resize (default 2). */
  readonly maxDpr?: number;
  readonly ariaLabel?: string;
  /** Attach `ResizeObserver` / `window` resize listener automatically (default true). */
  readonly autoResize?: boolean;
  /** Dispose the renderer on `dispose()` (defaults to true when the shell created it). */
  readonly disposeRenderer?: boolean;
  /**
   * Optional arena or world lighting preset forwarded to `createWorldPresentation`
   * (`"world"` | `"arena-crisp"` | `"hero-daylight"` | `"twilight-clash"`).
   */
  readonly lightingPreset?: WorldLightingPresetId;
  /** Optional project LookSpec (`src/look-spec.json`) auto-bound underneath explicit overrides. */
  readonly lookSpec?: BoundThreeLookSpecInput | null;
  /** Nested world options (top-level world options take precedence when both are supplied). */
  readonly world?: Omit<WorldPresentationOptions, "width" | "height" | "dpr">;
  /** Optional initial hero object passed to `world.setHeroObject`. */
  readonly heroObject?: THREE.Object3D | null;
  /** Optional observer invoked when a gameplay `onFrame` or WebGL `render` callback throws inside the RAF loop. */
  readonly onFrameError?: (info: ThreeGameShellFrameError) => void;
  /** Optional restart action wired into the shell's fallback non-Canvas error overlay when `onFrameError` is omitted. */
  readonly onRestartRequest?: () => void;
}

export interface ThreeGameShellHandle extends StagePicker {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly world: WorldPresentationHandle;
  readonly probe: PressMakeSceneProbeEntry | null;
  readonly domElement: HTMLCanvasElement | undefined;
  setHeroObject(hero: THREE.Object3D | null): void;
  setFocalObject(hero: THREE.Object3D | null, opts?: { readonly occluders?: readonly THREE.Object3D[] }): void;
  getOccluders(): readonly THREE.Object3D[];
  update(params?: WorldPresentationUpdateParams): void;
  render(dt?: number, params?: WorldPresentationUpdateParams): void;
  resize(width?: number, height?: number, dpr?: number): void;
  setReducedMotion(reduced: boolean): void;
  start(onFrame?: (dt: number, elapsed: number) => void | boolean): void;
  stop(): void;
  getFrameError(): ThreeGameShellFrameError | null;
  clearFrameError(): void;
  isSimulationLocked(): boolean;
  getTelemetry(): WorldPresentationTelemetry;
  dispose(): void;
}

function asMetaRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isObjectTreeVisible(object: THREE.Object3D): boolean {
  for (let node: THREE.Object3D | null = object; node; node = node.parent) {
    if (!node.visible) return false;
  }
  return true;
}

function isNonStageHelper(object: THREE.Object3D, roleTags?: WeakMap<THREE.Object3D, string>): boolean {
  for (let node: THREE.Object3D | null = object; node; node = node.parent) {
    const ud = node.userData;
    if (ud?.__pressmakeOutline === true || ud?.pressmakeOutline === true) return true;
    const role = roleTags?.get(node) ?? ud?.pressmakeRole;
    if (role === "sky" || role === "vfx" || role === "contact-shadow") return true;
  }
  return false;
}

interface ResolvedSelectable {
  readonly object: THREE.Object3D;
  readonly objectId: string;
  readonly label: string;
  readonly kind: string;
  readonly metadata: Record<string, unknown>;
}

/**
 * Tag an object (mesh or parent group) so stage raycasting picks it via `userData.pressmakeSelectable`.
 * Returns the same object for fluent scene construction.
 */
export function markStageSelectable<T extends THREE.Object3D>(
  object: T,
  meta: boolean | StageSelectableMeta = true,
): T {
  object.userData.pressmakeSelectable = meta;
  if (typeof meta === "object" && meta !== null && typeof meta.objectId === "string" && meta.objectId.trim()) {
    object.userData.pressmakeObjectId = meta.objectId.trim();
  }
  return object;
}

/** Walk up from a raycast hit to the nearest ancestor carrying `userData.pressmakeSelectable` or `userData.pm`. */
export function resolveStageSelectable(object: THREE.Object3D): ResolvedSelectable | null {
  for (let node: THREE.Object3D | null = object; node; node = node.parent) {
    const ud = node.userData;
    const selRaw = ud?.pressmakeSelectable;
    const pmRaw = ud?.pm;

    if (selRaw === false) return null;
    const selObj = asMetaRecord(selRaw);
    if (selObj && (selObj.selectable === false || selObj.enabled === false)) return null;

    const pmObj = asMetaRecord(pmRaw);
    if (pmObj && (pmObj.selectable === false || pmObj.enabled === false)) return null;

    const hasSel = selRaw === true || selObj !== null;
    const hasPm = pmRaw === true || pmObj !== null;
    if (!hasSel && !hasPm) continue;

    const metadata: Record<string, unknown> = {
      ...(pmObj ?? {}),
      ...(selObj ?? {}),
    };
    const pickStr = (key: string): string | null => {
      const a = selObj?.[key];
      if (typeof a === "string" && a.trim()) return a.trim();
      const b = pmObj?.[key];
      if (typeof b === "string" && b.trim()) return b.trim();
      return null;
    };
    const objectId =
      pickStr("objectId") ??
      pickStr("id") ??
      (typeof ud?.pressmakeObjectId === "string" && ud.pressmakeObjectId.trim() ? ud.pressmakeObjectId.trim() : null) ??
      (node.name.trim() || node.uuid);
    const label = pickStr("label") ?? (node.name.trim() || objectId);
    const kind = pickStr("kind") ?? "prop";
    return { object: node, objectId, label, kind, metadata };
  }
  return null;
}

/**
 * Create a Raycaster depth-sorted stage picker honoring `userData.pressmakeSelectable` and `userData.pm`,
 * ignoring sky/outline/vfx helper nodes and deduplicating multi-mesh hits per selectable root.
 */
export function createStagePicker(
  scene: THREE.Scene,
  camera: THREE.Camera,
  config: {
    readonly roleTags?: WeakMap<THREE.Object3D, string>;
    readonly getViewportElement?: () => Element | null | undefined;
    readonly getViewportSize?: () => { width: number; height: number };
  } = {},
): StagePicker {
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const hits: THREE.Intersection[] = [];

  const pickAllAtNdc = (ndcX: number, ndcY: number, opts: StagePickOptions = {}): StagePickHit[] => {
    if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return [];
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    ndc.set(ndcX, ndcY);
    raycaster.setFromCamera(ndc, camera);
    raycaster.near = typeof opts.minDistance === "number" && Number.isFinite(opts.minDistance) ? Math.max(0, opts.minDistance) : 0;
    raycaster.far = typeof opts.maxDistance === "number" && Number.isFinite(opts.maxDistance) ? Math.max(0, opts.maxDistance) : Infinity;

    const roots = [...(opts.roots ?? scene.children)];
    hits.length = 0;
    if (roots.length === 0) return [];
    raycaster.intersectObjects(roots, opts.recursive ?? true, hits);

    const out: StagePickHit[] = [];
    const seen = new Set<string>();
    for (const hit of hits) {
      if (!isObjectTreeVisible(hit.object) || isNonStageHelper(hit.object, config.roleTags)) continue;
      let resolved = resolveStageSelectable(hit.object);
      if (!resolved) {
        if (opts.includeUntagged) {
          const fallbackId = hit.object.name.trim() || hit.object.uuid;
          resolved = {
            object: hit.object,
            objectId: fallbackId,
            label: fallbackId,
            kind: "prop",
            metadata: {},
          };
        } else if (opts.respectOccluders) {
          break;
        } else {
          continue;
        }
      }
      const key = `${resolved.object.uuid}:${hit.instanceId ?? -1}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        object: resolved.object,
        hitObject: hit.object,
        distance: hit.distance,
        point: hit.point.clone(),
        faceIndex: typeof hit.faceIndex === "number" ? hit.faceIndex : null,
        ...(hit.instanceId !== undefined ? { instanceId: hit.instanceId } : {}),
        objectId: resolved.objectId,
        label: resolved.label,
        kind: resolved.kind,
        metadata: resolved.metadata,
      });
    }
    out.sort((a, b) => a.distance - b.distance);
    return out;
  };

  const pickAllAtNormalized = (normX: number, normY: number, opts?: StagePickOptions): StagePickHit[] => {
    if (!Number.isFinite(normX) || !Number.isFinite(normY)) return [];
    return pickAllAtNdc(normX * 2 - 1, -(normY * 2 - 1), opts);
  };

  const pickAllAtClient = (clientX: number, clientY: number, opts?: StagePickOptions): StagePickHit[] => {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return [];
    const el = config.getViewportElement?.();
    const rect = el && typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0) {
      return pickAllAtNormalized((clientX - rect.left) / rect.width, (clientY - rect.top) / rect.height, opts);
    }
    const size = config.getViewportSize?.();
    if (size && size.width > 0 && size.height > 0) {
      return pickAllAtNormalized(clientX / size.width, clientY / size.height, opts);
    }
    return [];
  };

  const pickAll = (coords: StagePickCoordinates, opts?: StagePickOptions): StagePickHit[] => {
    if ("ndcX" in coords) return pickAllAtNdc(coords.ndcX, coords.ndcY, opts);
    if ("normX" in coords) return pickAllAtNormalized(coords.normX, coords.normY, opts);
    return pickAllAtClient(coords.clientX, coords.clientY, opts);
  };

  return {
    pickAllAtNdc,
    pickAtNdc: (x, y, opts) => pickAllAtNdc(x, y, opts)[0] ?? null,
    pickAllAtNormalized,
    pickAtNormalized: (x, y, opts) => pickAllAtNormalized(x, y, opts)[0] ?? null,
    pickAllAtClient,
    pickAtClient: (x, y, opts) => pickAllAtClient(x, y, opts)[0] ?? null,
    pickAll,
    pick: (coords, opts) => pickAll(coords, opts)[0] ?? null,
  };
}

function measureDimension(value: number | undefined, containerDim: number | undefined, windowDim: number | undefined, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof containerDim === "number" && Number.isFinite(containerDim) && containerDim > 0) return Math.floor(containerDim);
  if (typeof windowDim === "number" && Number.isFinite(windowDim) && windowDim > 0) return Math.floor(windowDim);
  return fallback;
}

function stripUndefinedFields<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      (out as Record<string, unknown>)[key] = value;
    }
  }
  return out;
}

function extractWorldOptions(opts: ThreeGameShellOptions): Omit<WorldPresentationOptions, "width" | "height" | "dpr"> {
  const {
    container: _container,
    canvas: _canvas,
    renderer: _renderer,
    rendererOptions: _rendererOptions,
    scene: _scene,
    camera: _camera,
    fov: _fov,
    near: _near,
    far: _far,
    cameraPosition: _camPos,
    cameraLookAt: _camLook,
    width: _width,
    height: _height,
    dpr: _dpr,
    maxDpr: _maxDpr,
    ariaLabel: _ariaLabel,
    autoResize: _autoResize,
    disposeRenderer: _disposeRenderer,
    lookSpec,
    world,
    heroObject: _heroObject,
    onFrameError: _onFrameError,
    onRestartRequest: _onRestartRequest,
    ...topLevelWorld
  } = opts;
  const resolvedLook = lookSpec ? resolveShellOptionsFromLookSpec(lookSpec) : {};
  const {
    width: _rw,
    height: _rh,
    dpr: _rd,
    ...lookWorldDefaults
  } = resolvedLook;
  return {
    ...stripUndefinedFields(lookWorldDefaults),
    ...(typeof lookSpec?.postProcess?.bloom === "boolean" ? { bloom: lookSpec.postProcess.bloom } : {}),
    ...stripUndefinedFields((world ?? {}) as Record<string, unknown>),
    ...stripUndefinedFields(topLevelWorld as Record<string, unknown>),
  };
}

/**
 * One-line PressMake 3D shell assembling:
 * `WebGLRenderer` (WebGL2) + `createWorldPresentation` + `registerSceneProbe` +
 * Raycaster depth-sorted stage picker (`userData.pressmakeSelectable` / `userData.pm`) +
 * automatic resize, render loop helpers, and full `dispose()`.
 */
export function createThreeGameShell(options: ThreeGameShellOptions = {}): ThreeGameShellHandle {
  const maxDpr = typeof options.maxDpr === "number" && Number.isFinite(options.maxDpr) && options.maxDpr > 0
    ? options.maxDpr
    : 2;
  const resolveDpr = (explicit?: number): number => {
    const raw = typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0
      ? explicit
      : typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
    return Math.min(maxDpr, raw);
  };

  let currentWidth = measureDimension(
    options.width,
    options.container?.clientWidth,
    typeof window !== "undefined" ? window.innerWidth : undefined,
    1280,
  );
  let currentHeight = measureDimension(
    options.height,
    options.container?.clientHeight,
    typeof window !== "undefined" ? window.innerHeight : undefined,
    720,
  );
  let currentDpr = resolveDpr(options.dpr);

  let createdCanvas: HTMLCanvasElement | null = null;
  let renderer: THREE.WebGLRenderer;
  const shellOwnsRenderer = !options.renderer;

  if (options.renderer) {
    renderer = options.renderer;
  } else {
    let canvas = options.canvas ?? null;
    if (!canvas) {
      if (typeof document === "undefined") {
        throw new Error("createThreeGameShell requires options.renderer or a DOM environment");
      }
      canvas = document.createElement("canvas");
      canvas.setAttribute("aria-label", options.ariaLabel ?? "Three.js 3D game canvas");
      canvas.style.width = "100%";
      canvas.style.height = "100%";
      canvas.style.display = "block";
      createdCanvas = canvas;
    }
    const lowCore =
      typeof navigator !== "undefined" &&
      typeof navigator.hardwareConcurrency === "number" &&
      navigator.hardwareConcurrency <= 2;
    const attrs: THREE.WebGLRendererParameters = {
      antialias: !lowCore,
      alpha: false,
      powerPreference: "high-performance",
      ...(options.rendererOptions ?? {}),
    };
    // Three.js r174 strictly requires WebGL2; never fall back to a WebGL1 context.
    const gl2 = canvas.getContext("webgl2", attrs as WebGLContextAttributes) as WebGL2RenderingContext | null;
    if (!gl2) {
      throw new Error("WebGL2 context unavailable for createThreeGameShell");
    }
    renderer = new THREE.WebGLRenderer({ canvas, context: gl2, ...attrs });
    if (options.container && createdCanvas && createdCanvas.parentElement !== options.container) {
      options.container.appendChild(createdCanvas);
    }
  }

  try {
    renderer.setPixelRatio?.(currentDpr);
    renderer.setSize?.(currentWidth, currentHeight, false);
  } catch {
    // Allow minimal mock renderers without setSize
  }

  const scene = options.scene ?? new THREE.Scene();
  const camera = options.camera ?? new THREE.PerspectiveCamera(
    options.fov ?? 58,
    currentWidth / Math.max(1, currentHeight),
    options.near ?? 0.1,
    options.far ?? 500,
  );
  if (!options.camera) {
    const pos = options.cameraPosition ?? [0, 3, 6];
    const look = options.cameraLookAt ?? [0, 0, 0];
    camera.position.set(pos[0], pos[1], pos[2]);
    camera.lookAt(look[0], look[1], look[2]);
  }

  const worldOpts = extractWorldOptions(options);
  const world = createWorldPresentation(renderer, scene, camera, {
    ...worldOpts,
    width: currentWidth,
    height: currentHeight,
    dpr: currentDpr,
  });
  if (!world.sky && !scene.background && worldOpts.fogColor !== undefined) {
    scene.background = new THREE.Color(worldOpts.fogColor);
  }
  let occluders: readonly THREE.Object3D[] = Object.freeze([]);
  const setFocalObject = (
    hero: THREE.Object3D | null,
    focalOpts?: { readonly occluders?: readonly THREE.Object3D[] },
  ): void => {
    world.setHeroObject(hero);
    if (focalOpts && focalOpts.occluders !== undefined) {
      occluders = Object.freeze([...focalOpts.occluders]);
    } else if (hero === null) {
      occluders = Object.freeze([]);
    }
  };
  const getOccluders = (): readonly THREE.Object3D[] => occluders;
  if (options.heroObject) {
    world.setHeroObject(options.heroObject);
  }
  const probe = worldOpts.registerProbe === false ? null : getActiveSceneProbe();

  const picker = createStagePicker(scene, camera, {
    roleTags: world.roleTags,
    getViewportElement: () => (renderer.domElement as unknown as Element | undefined) ?? options.container ?? null,
    getViewportSize: () => ({ width: currentWidth, height: currentHeight }),
  });

  let disposed = false;
  let rafId = 0;
  let loopRunning = false;
  let loopGeneration = 0;
  let frameError: ThreeGameShellFrameError | null = null;
  let simulationLocked = false;
  let renderHalted = false;
  let consecutiveRenderErrors = 0;
  let reportedFrameErrorInWindow = false;
  let reportedRenderErrorInWindow = false;
  let fallbackErrorEl: HTMLDivElement | null = null;
  const RENDER_HALT_THRESHOLD = 2;

  const removeFallbackErrorOverlay = (): void => {
    if (!fallbackErrorEl) return;
    try {
      fallbackErrorEl.parentNode?.removeChild(fallbackErrorEl);
    } catch {
      // Ignore partial DOM mock cleanup failures
    }
    fallbackErrorEl = null;
  };

  const showFallbackErrorOverlay = (info: ThreeGameShellFrameError): void => {
    const container = options.container;
    const doc = container?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    if (!container || !doc || typeof doc.createElement !== "function") return;
    if (!fallbackErrorEl) {
      const overlay = doc.createElement("div");
      overlay.setAttribute("role", "alert");
      overlay.setAttribute("aria-live", "assertive");
      overlay.setAttribute("data-pm-shell-error", "true");
      overlay.style.position = "absolute";
      overlay.style.inset = "0";
      overlay.style.zIndex = "40";
      overlay.style.display = "flex";
      overlay.style.alignItems = "center";
      overlay.style.justifyContent = "center";
      overlay.style.padding = "20px";
      overlay.style.background = "rgba(11, 18, 34, 0.92)";
      overlay.style.color = "#f8fafc";
      overlay.style.fontFamily = "-apple-system, BlinkMacSystemFont, sans-serif";
      const card = doc.createElement("div");
      card.style.maxWidth = "380px";
      card.style.padding = "18px 20px";
      card.style.borderRadius = "14px";
      card.style.border = "1px solid rgba(248, 113, 113, 0.5)";
      card.style.background = "rgba(15, 23, 42, 0.96)";
      card.style.textAlign = "center";
      const heading = doc.createElement("h2");
      heading.textContent = "运行发生异常";
      heading.style.margin = "0 0 8px";
      heading.style.fontSize = "18px";
      const detail = doc.createElement("p");
      detail.setAttribute("data-pm-shell-error-message", "true");
      detail.style.margin = "0 0 12px";
      detail.style.fontSize = "13px";
      card.appendChild(heading);
      card.appendChild(detail);
      if (options.onRestartRequest) {
        const btn = doc.createElement("button");
        btn.id = "btn-error-restart";
        btn.type = "button";
        btn.textContent = "重新开始";
        btn.style.minWidth = "128px";
        btn.style.minHeight = "44px";
        btn.style.cursor = "pointer";
        btn.addEventListener("click", () => {
          options.onRestartRequest?.();
        });
        card.appendChild(btn);
      }
      overlay.appendChild(card);
      container.appendChild(overlay);
      fallbackErrorEl = overlay;
    }
    fallbackErrorEl.setAttribute("data-pm-error-code", info.code);
    const msgEl = fallbackErrorEl.querySelector?.("[data-pm-shell-error-message='true']");
    if (msgEl) {
      msgEl.textContent = `[${info.code}] ${info.message}`;
    }
  };

  const clearFrameError = (): void => {
    frameError = null;
    simulationLocked = false;
    renderHalted = false;
    consecutiveRenderErrors = 0;
    reportedFrameErrorInWindow = false;
    reportedRenderErrorInWindow = false;
    removeFallbackErrorOverlay();
  };

  const resize = (width?: number, height?: number, dpr?: number): void => {
    if (disposed) return;
    currentWidth = measureDimension(
      width,
      options.container?.clientWidth,
      typeof window !== "undefined" ? window.innerWidth : undefined,
      currentWidth,
    );
    currentHeight = measureDimension(
      height,
      options.container?.clientHeight,
      typeof window !== "undefined" ? window.innerHeight : undefined,
      currentHeight,
    );
    currentDpr = resolveDpr(dpr);
    world.resize(currentWidth, currentHeight, currentDpr);
    // Minimal mock renderers or callers opting out of post size management still need setSize synced.
    if (typeof renderer.setDrawingBufferSize !== "function" && worldOpts.manageOutputSize !== false) {
      try {
        renderer.setPixelRatio?.(currentDpr);
        renderer.setSize?.(currentWidth, currentHeight, false);
      } catch {
        // Ignore minimal mock renderers
      }
    }
  };

  let resizeObserver: ResizeObserver | null = null;
  const onWindowResize = () => resize();
  if (options.autoResize !== false) {
    if (options.container && typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(() => resize());
      resizeObserver.observe(options.container);
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("resize", onWindowResize);
    }
  }

  const render = (dt?: number, params?: WorldPresentationUpdateParams): void => {
    if (disposed) return;
    if (params || dt !== undefined) {
      world.update({ ...(params ?? {}), ...(dt !== undefined ? { dt } : {}) });
    }
    world.render(dt);
  };

  const stop = (): void => {
    loopGeneration += 1;
    loopRunning = false;
    if (rafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = 0;
  };

  const start = (onFrame?: (dt: number, elapsed: number) => void | boolean): void => {
    if (disposed) return;
    stop();
    if (typeof requestAnimationFrame !== "function") return;
    const generation = loopGeneration;
    loopRunning = true;
    let lastMs = typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
    let elapsed = 0;
    const tick = (nowMs: number) => {
      if (!loopRunning || disposed || generation !== loopGeneration) return;
      rafId = 0;
      const dt = Math.min(0.1, Math.max(0, (nowMs - lastMs) / 1000));
      lastMs = nowMs;
      elapsed += dt;
      let keepRendering: void | boolean = undefined;
      if (!simulationLocked && onFrame) {
        try {
          keepRendering = onFrame(dt, elapsed);
        } catch (err) {
          simulationLocked = true;
          const message = err instanceof Error ? err.message : String(err);
          const info: ThreeGameShellFrameError = {
            code: SHELL_FRAME_ERROR_CODE,
            source: "frame",
            message,
            error: err,
            consecutiveRenderErrors,
            renderHalted,
            timestamp: Date.now(),
          };
          frameError = info;
          if (!reportedFrameErrorInWindow) {
            reportedFrameErrorInWindow = true;
            console.error(`[${SHELL_FRAME_ERROR_CODE}] Unhandled gameplay frame error: ${message}`, err);
          }
          try {
            if (options.onFrameError) options.onFrameError(info);
            else showFallbackErrorOverlay(info);
          } catch {
            if (options.onFrameError && !disposed) showFallbackErrorOverlay(info);
          }
        }
      }
      if (!loopRunning || disposed || generation !== loopGeneration) return;
      if (keepRendering !== false && !renderHalted) {
        try {
          render(dt);
          consecutiveRenderErrors = 0;
        } catch (err) {
          consecutiveRenderErrors += 1;
          if (consecutiveRenderErrors >= RENDER_HALT_THRESHOLD) {
            renderHalted = true;
            simulationLocked = true;
          }
          const message = err instanceof Error ? err.message : String(err);
          const info: ThreeGameShellFrameError = {
            code: SHELL_RENDER_ERROR_CODE,
            source: "render",
            message,
            error: err,
            consecutiveRenderErrors,
            renderHalted,
            timestamp: Date.now(),
          };
          frameError = info;
          if (!reportedRenderErrorInWindow) {
            reportedRenderErrorInWindow = true;
            console.error(`[${SHELL_RENDER_ERROR_CODE}] Unhandled WebGL render error: ${message}`, err);
          }
          try {
            if (options.onFrameError) options.onFrameError(info);
            else if (renderHalted) showFallbackErrorOverlay(info);
          } catch {
            if (options.onFrameError && renderHalted && !disposed) showFallbackErrorOverlay(info);
          }
        }
      }
      if (loopRunning && !disposed && generation === loopGeneration && !rafId) {
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    occluders = Object.freeze([]);
    stop();
    removeFallbackErrorOverlay();
    resizeObserver?.disconnect();
    resizeObserver = null;
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("resize", onWindowResize);
    }
    try {
      world.dispose();
    } finally {
      createdCanvas?.parentElement?.removeChild(createdCanvas);
      if (options.disposeRenderer ?? shellOwnsRenderer) {
        try {
          renderer.dispose?.();
        } catch {
          // Ignore mock renderer disposal failures
        }
      }
    }
  };

  return {
    renderer,
    scene,
    camera,
    world,
    probe,
    domElement: renderer.domElement,
    setHeroObject: (hero) => world.setHeroObject(hero),
    setFocalObject,
    getOccluders,
    update: (params) => world.update(params),
    render,
    resize,
    setReducedMotion: (reduced) => world.setReducedMotion(reduced),
    start,
    stop,
    getFrameError: () => frameError,
    clearFrameError,
    isSimulationLocked: () => simulationLocked,
    getTelemetry: () => world.getTelemetry(),
    dispose,
    ...picker,
  };
}
