/**
 * Generic Stage Direct-Edit Bridge for 2D & 3D games.
 *
 * Provides:
 * - Z-index / depth-sorted hit-testing (`pickAt`, `pickAllAt`) over normalized `[0..1]` bounds
 * - Explicit per-object declarations (`tuningKeys`, `assetSlotId`, `editableProps`)
 * - Validated live patch callbacks for both global tuning keys and per-object properties
 * - Workbench `MessagePort` / `pm:bridge:*` protocol adapter that degrades cleanly without DOM globals
 */

export interface StageNormalizedRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export type StageEditablePropType = "number" | "boolean" | "string" | "color";

export type StageEditablePropGroup = "prop" | "camera" | "material" | "transform";

export type StageEditApplyPolicy = "live" | "next_restart";

export type StageEditablePropValue = string | number | boolean | null;

export interface StageEditablePropSpec {
  readonly key: string;
  readonly label?: string;
  readonly group?: StageEditablePropGroup;
  readonly type: StageEditablePropType;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly unit?: string;
  readonly options?: readonly string[];
  readonly defaultValue?: StageEditablePropValue;
  readonly applyPolicy?: StageEditApplyPolicy;
  readonly aliases?: readonly string[];
}

export interface StagePatchAck {
  readonly ok: boolean;
  readonly operationId?: string;
  readonly appliedRevision: number;
  readonly entityId: string;
  readonly appliedProps: Record<string, StageEditablePropValue>;
  readonly applyPolicy: StageEditApplyPolicy;
  readonly error?: string;
}

export interface StageTuningParamSpec {
  readonly key: string;
  readonly type: "number" | "boolean";
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
}

export interface StageDirectEditObject {
  readonly objectId: string;
  readonly sceneId?: string;
  readonly label: string;
  readonly kind: string;
  readonly screenBounds?: StageNormalizedRect;
  /** Render stacking order: higher `zIndex` sits visually in front. */
  readonly zIndex?: number;
  /** Secondary depth order (higher wins in `"higher-first"`, smaller wins in `"lower-first"`). */
  readonly depth?: number;
  readonly visible?: boolean;
  readonly pickable?: boolean;
  readonly parentId?: string;
  readonly worldPos?: { readonly x: number; readonly y: number; readonly z?: number };
  /** Explicit `src/config.json` tuning parameter keys exposed when this object is selected. */
  readonly tuningKeys?: readonly string[];
  /** Explicit `src/assets.manifest.json` asset slot ID bound to this object. */
  readonly assetSlotId?: string;
  /** Explicit live-editable object property schema. */
  readonly editableProps?: readonly StageEditablePropSpec[];
  /** Current property values shown in the inspector. */
  readonly props?: Readonly<Record<string, StageEditablePropValue>>;
  /** Optional natural-language aliases for this entity. */
  readonly aliases?: readonly string[];
}

export interface StageLivePatchEvent {
  readonly target: "tuning" | "object";
  readonly objectId?: string;
  readonly operationId?: string;
  readonly appliedRevision?: number;
  readonly applyPolicy?: StageEditApplyPolicy;
  readonly appliedKeys: readonly string[];
  readonly patch: Readonly<Record<string, StageEditablePropValue>>;
  readonly tuning?: Readonly<Record<string, number | boolean>>;
  readonly props?: Readonly<Record<string, StageEditablePropValue>>;
}

interface StageViewport {
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly dpr: number;
  /** Game pixels, in iframe client CSS coordinates. */
  readonly contentRect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

export interface StageStateSummary {
  readonly sceneId: string;
  readonly seed: number;
  readonly phase: string;
  readonly tick: number;
  readonly score?: number;
  readonly ringsPassed?: number;
  readonly totalRings?: number;
  readonly hull?: number;
  readonly maxHull?: number;
  readonly boostCharge?: number;
  readonly viewport?: StageViewport;
}

export interface StageObjectInspection {
  readonly object: StageDirectEditObject;
  readonly tuningKeys: readonly string[];
  readonly assetSlotId: string | null;
  readonly editableProps: readonly StageEditablePropSpec[];
  readonly tuningValues: Record<string, number | boolean>;
  readonly propValues: Record<string, StageEditablePropValue>;
}

export interface StagePickOptions {
  /** Overrides bridge-level `hitPadding` for this query (`0` disables padded hits). */
  hitPadding?: number;
  /** Overrides bridge-level `depthOrder` (`"higher-first"` by default). */
  depthOrder?: "higher-first" | "lower-first";
  /** Optional filter predicate (e.g. pick only objects with an `assetSlotId`). */
  predicate?: (obj: StageDirectEditObject) => boolean;
}

export interface ApplyTuningPatchOptions {
  /** When true and `objectId` (or selected object) declares `tuningKeys`, restrict accepted keys to that set. */
  scopeToObject?: boolean;
  objectId?: string;
  documentRevision?: number;
  operationId?: string;
  applyPolicy?: StageEditApplyPolicy;
}

export interface ApplyObjectPatchOptions {
  documentRevision?: number;
  operationId?: string;
  applyPolicy?: StageEditApplyPolicy;
}

export interface TuningPatchResult {
  readonly ok: boolean;
  readonly appliedKeys: string[];
  readonly rejectedKeys: string[];
  readonly tuning: Record<string, number | boolean>;
  readonly appliedRevision: number;
  readonly operationId?: string;
  readonly ack: StagePatchAck;
}

export interface ObjectPatchResult {
  readonly ok: boolean;
  readonly objectId: string;
  readonly appliedKeys: string[];
  readonly rejectedKeys: string[];
  readonly props: Record<string, StageEditablePropValue>;
  readonly appliedRevision: number;
  readonly applyPolicy: StageEditApplyPolicy;
  readonly operationId?: string;
  readonly ack: StagePatchAck;
  readonly error?: string;
}

export interface LiveObjectPatchCallbackResult {
  readonly ok?: boolean;
  readonly props?: Record<string, StageEditablePropValue>;
  readonly appliedRevision?: number;
  readonly applyPolicy?: StageEditApplyPolicy;
  readonly error?: string;
}

export interface StagePortMessageEvent {
  readonly data: unknown;
}

export interface StagePortLike<TEvent extends StagePortMessageEvent = StagePortMessageEvent> {
  onmessage: ((this: any, ev: TEvent) => unknown) | null;
  postMessage(message: unknown): void;
  start?(): void;
  close?(): void;
}

export interface InitialEditableDocumentLike {
  readonly schemaVersion?: number;
  readonly cameraEntityId?: string;
  readonly entities?: readonly {
    readonly entityId?: string;
    readonly props?: Readonly<Record<string, unknown>>;
  }[];
  readonly entityPatchOverlay?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface StageDirectEditBridgeOptions {
  getObjects: () => readonly StageDirectEditObject[];
  tuningSpecs?: readonly StageTuningParamSpec[];
  getTuning?: () => Record<string, number | boolean>;
  /** Optional pre-loaded `src/editable-document.json` payload; defaults to `#pm-editable-document` in DOM when present. */
  initialEditableDocument?: InitialEditableDocumentLike | null;
  /** Disable automatic boot hydration from `#pm-editable-document` / `initialEditableDocument` when false. */
  applyInitialEditableDocument?: boolean;
  onLiveTuningPatch?: (
    patch: Record<string, number | boolean>,
    meta: {
      readonly appliedKeys: readonly string[];
      readonly objectId: string | null;
      readonly documentRevision?: number;
      readonly operationId?: string;
      readonly applyPolicy?: StageEditApplyPolicy;
    },
  ) => void | Record<string, number | boolean>;
  onLiveObjectPatch?: (
    objectId: string,
    patch: Record<string, StageEditablePropValue>,
    meta: {
      readonly appliedKeys: readonly string[];
      readonly object: StageDirectEditObject;
      readonly documentRevision?: number;
      readonly operationId?: string;
      readonly applyPolicy: StageEditApplyPolicy;
    },
  ) => void | Record<string, StageEditablePropValue> | LiveObjectPatchCallbackResult;
  onLivePatch?: (event: StageLivePatchEvent) => void;
  onSelectObject?: (objectId: string | null, object: StageDirectEditObject | null) => void;
  onRestart?: (seed?: number, autoPlay?: boolean) => void;
  getStateSummary?: () => StageStateSummary;
  isReady?: () => boolean;
  clearInputs?: () => void;
  suspendAudio?: () => void;
  /** Normalized slop around `screenBounds` for touch/small targets. Default `0.016`. */
  hitPadding?: number;
  /** `"higher-first"` (2D zIndex/Phaser depth, default) or `"lower-first"` (camera distance). */
  depthOrder?: "higher-first" | "lower-first";
  trustedOrigins?: readonly string[];
}

function readGameCanvasRect(viewport: StageViewport): StageViewport["contentRect"] {
  if (viewport.contentRect || typeof document === "undefined") return viewport.contentRect;
  const canvases = Array.from(document.querySelectorAll("canvas")).filter((canvas) => {
    const style = window.getComputedStyle(canvas);
    const rect = canvas.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1 && style.visibility === "visible" && Number(style.opacity) > 0;
  });
  if (canvases.length !== 1) return undefined;
  const canvas = canvases[0]!;
  const style = window.getComputedStyle(canvas);
  const { left, top, width, height } = canvas.getBoundingClientRect();
  if (style.objectFit !== "fill" || canvas.clientLeft || canvas.clientTop ||
      Math.abs(canvas.clientWidth - width) > 1 || Math.abs(canvas.clientHeight - height) > 1) return undefined;
  return { x: left, y: top, width, height };
}

export interface StageProjectionPayload {
  readonly type: "pm:bridge:projection";
  readonly protocolVersion: 1;
  readonly sceneId: string;
  readonly seed: number;
  readonly phase: string;
  readonly tick: number;
  readonly score: number;
  readonly ringsPassed: number;
  readonly totalRings: number;
  readonly hull: number;
  readonly maxHull: number;
  readonly boostCharge: number;
  readonly selectedObjectId: string | null;
  readonly appliedRevision: number;
  readonly viewport: StageViewport;
  readonly objects: StageDirectEditObject[];
}

export interface StageDirectEditBridge {
  getObjects(): StageDirectEditObject[];
  getSelectedObjectId(): string | null;
  getAppliedRevision(): number;
  selectObject(objectId: string | null): StageDirectEditObject | null;
  pickAt(normX: number, normY: number, options?: StagePickOptions): StageDirectEditObject | null;
  pickAllAt(normX: number, normY: number, options?: StagePickOptions): StageDirectEditObject[];
  inspectObject(objectId: string): StageObjectInspection | null;
  applyTuningPatch(
    rawPatch: Readonly<Record<string, unknown>>,
    options?: ApplyTuningPatchOptions,
  ): TuningPatchResult;
  applyObjectPatch(
    objectId: string,
    rawPatch: Readonly<Record<string, unknown>>,
    options?: ApplyObjectPatchOptions,
  ): ObjectPatchResult;
  /** Applies any unhydrated initial `src/editable-document.json` entity patches to matching live objects. */
  hydrateInitialDocument(): number;
  buildProjection(): StageProjectionPayload;
  /** Attach a Workbench `MessagePort` directly (usable in headless tests or custom transport). */
  attachPort<TEvent extends StagePortMessageEvent = StagePortMessageEvent>(port: StagePortLike<TEvent>, onDetach?: () => void): () => void;
  /** Mount onto a browser `window` matching the `?pm_bridge=1` iframe handshake; returns a disposer. */
  mountPreviewBridge(): () => void;
  dispose(): void;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TRUSTED_WORKBENCH_ORIGIN = "pressmake://workbench";
const DEFAULT_HIT_PADDING = 0.016;
const PROJECTION_INTERVAL_MS = 80;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function isSafeKey(key: string): boolean {
  return key.trim().length > 0 && !FORBIDDEN_KEYS.has(key);
}

function snapToStepGrid(
  value: number,
  min: number | undefined,
  max: number | undefined,
  step: number | undefined,
): number {
  let clamped = value;
  if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
  if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  if (typeof step === "number" && Number.isFinite(step) && step > 0) {
    const origin = typeof min === "number" && Number.isFinite(min) ? min : 0;
    clamped = Number((origin + Math.round((clamped - origin) / step) * step).toFixed(6));
    if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
    if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  }
  return clamped;
}

function isValidBounds(b: StageNormalizedRect | undefined): b is StageNormalizedRect {
  return Boolean(
    b &&
      Number.isFinite(b.x) &&
      Number.isFinite(b.y) &&
      Number.isFinite(b.w) &&
      Number.isFinite(b.h) &&
      b.w > 0 &&
      b.h > 0,
  );
}

function sanitizeEditablePropValue(
  spec: StageEditablePropSpec,
  raw: unknown,
): { ok: true; value: StageEditablePropValue } | { ok: false } {
  if (spec.type === "boolean") {
    return typeof raw === "boolean" ? { ok: true, value: raw } : { ok: false };
  }
  if (spec.type === "number") {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return { ok: false };
    return { ok: true, value: snapToStepGrid(raw, spec.min, spec.max, spec.step) };
  }
  if (spec.type === "color") {
    if (typeof raw !== "string") return { ok: false };
    const trimmed = raw.trim();
    if (!HEX_COLOR_RE.test(trimmed)) return { ok: false };
    return { ok: true, value: trimmed };
  }
  if (spec.type === "string") {
    if (typeof raw !== "string") return { ok: false };
    if (spec.options && spec.options.length > 0 && !spec.options.includes(raw)) {
      return { ok: false };
    }
    return { ok: true, value: raw };
  }
  return { ok: false };
}

function cloneObject(obj: StageDirectEditObject): StageDirectEditObject {
  return {
    objectId: obj.objectId,
    ...(obj.sceneId !== undefined ? { sceneId: obj.sceneId } : {}),
    label: obj.label,
    kind: obj.kind,
    ...(obj.screenBounds ? { screenBounds: { ...obj.screenBounds } } : {}),
    ...(obj.zIndex !== undefined ? { zIndex: obj.zIndex } : {}),
    ...(obj.depth !== undefined ? { depth: obj.depth } : {}),
    ...(obj.visible !== undefined ? { visible: obj.visible } : {}),
    ...(obj.pickable !== undefined ? { pickable: obj.pickable } : {}),
    ...(obj.parentId !== undefined ? { parentId: obj.parentId } : {}),
    ...(obj.worldPos ? { worldPos: { ...obj.worldPos } } : {}),
    ...(obj.tuningKeys ? { tuningKeys: [...obj.tuningKeys] } : {}),
    ...(obj.assetSlotId !== undefined ? { assetSlotId: obj.assetSlotId } : {}),
    ...(obj.editableProps
      ? {
          editableProps: obj.editableProps.map((p) => ({
            ...p,
            ...(p.options ? { options: [...p.options] } : {}),
            ...(p.aliases ? { aliases: [...p.aliases] } : {}),
          })),
        }
      : {}),
    ...(obj.props ? { props: { ...obj.props } } : {}),
    ...(obj.aliases ? { aliases: [...obj.aliases] } : {}),
  };
}

function isLiveObjectPatchCallbackResult(value: unknown): value is LiveObjectPatchCallbackResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.ok === "boolean" ||
    typeof v.appliedRevision === "number" ||
    v.applyPolicy === "live" ||
    v.applyPolicy === "next_restart" ||
    typeof v.error === "string" ||
    (v.props !== undefined && typeof v.props === "object" && v.props !== null && !Array.isArray(v.props))
  );
}

function normalizeRevision(rev: unknown): number | undefined {
  return typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 0 ? rev : undefined;
}

function isLocalPreviewHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}

function isEditablePropPrimitive(v: unknown): v is StageEditablePropValue {
  return (
    v === null ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v))
  );
}

/**
 * Reads an embedded `<script id="pm-editable-document" type="application/json">` document
 * emitted by the engine builder when a project declares `src/editable-document.json`.
 */
export function readInitialEditableDocument(
  doc?: { getElementById(id: string): { textContent?: string | null } | null } | null,
): InitialEditableDocumentLike | null {
  const targetDoc =
    doc !== undefined
      ? doc
      : typeof globalThis !== "undefined" && "document" in globalThis
        ? ((globalThis as unknown as { document?: { getElementById?(id: string): { textContent?: string | null } | null } }).document ?? null)
        : null;
  if (!targetDoc || typeof targetDoc.getElementById !== "function") return null;
  const el = targetDoc.getElementById("pm-editable-document");
  const rawText = el?.textContent?.trim();
  if (!rawText) return null;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as { schemaVersion?: unknown }).schemaVersion !== 1) return null;
    return parsed as InitialEditableDocumentLike;
  } catch {
    return null;
  }
}

function extractInitialEntityPatches(
  doc: InitialEditableDocumentLike | null | undefined,
): Map<string, Record<string, StageEditablePropValue>> {
  const out = new Map<string, Record<string, StageEditablePropValue>>();
  if (!doc || typeof doc !== "object" || doc.schemaVersion !== 1) return out;

  const mergeProps = (entityId: string, rawProps: unknown) => {
    if (!isSafeKey(entityId) || !rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) return;
    const target = out.get(entityId) ?? {};
    for (const key of Object.getOwnPropertyNames(rawProps)) {
      if (!isSafeKey(key)) continue;
      const val = (rawProps as Record<string, unknown>)[key];
      if (isEditablePropPrimitive(val)) target[key] = val;
    }
    if (Object.keys(target).length > 0) out.set(entityId, target);
  };

  if (Array.isArray(doc.entities)) {
    for (const ent of doc.entities) {
      if (ent && typeof ent.entityId === "string" && ent.props) {
        mergeProps(ent.entityId.trim(), ent.props);
      }
    }
  }
  if (doc.entityPatchOverlay && typeof doc.entityPatchOverlay === "object" && !Array.isArray(doc.entityPatchOverlay)) {
    for (const entityId of Object.getOwnPropertyNames(doc.entityPatchOverlay)) {
      if (!isSafeKey(entityId)) continue;
      mergeProps(entityId.trim(), doc.entityPatchOverlay[entityId]);
    }
  }
  return out;
}

/**
 * Pure depth/zIndex-aware object picking helper.
 * Precedence: exact hit > padded hit -> primary zIndex/depth order -> secondary depth ->
 * smaller bounding area -> later draw order (painter's order) -> closer center.
 */
export function pickStageObjectsAt(
  objects: readonly StageDirectEditObject[],
  normX: number,
  normY: number,
  options: StagePickOptions = {},
): StageDirectEditObject[] {
  if (!Number.isFinite(normX) || !Number.isFinite(normY) || normX < 0 || normX > 1 || normY < 0 || normY > 1) {
    return [];
  }
  const padding = Math.max(0, Number.isFinite(options.hitPadding) ? options.hitPadding! : DEFAULT_HIT_PADDING);
  const depthOrder = options.depthOrder ?? "higher-first";
  const sign = depthOrder === "higher-first" ? -1 : 1;

  interface Candidate {
    obj: StageDirectEditObject;
    exact: boolean;
    primaryLayer: number;
    secondaryDepth: number;
    area: number;
    index: number;
    distSq: number;
  }

  const hits: Candidate[] = [];
  for (let i = 0; i < objects.length; i++) {
    const obj = objects[i]!;
    if (obj.visible === false || obj.pickable === false) continue;
    if (options.predicate && !options.predicate(obj)) continue;
    const b = obj.screenBounds;
    if (!isValidBounds(b)) continue;

    const exact = normX >= b.x && normX <= b.x + b.w && normY >= b.y && normY <= b.y + b.h;
    const padded =
      exact ||
      (padding > 0 &&
        normX >= b.x - padding &&
        normX <= b.x + b.w + padding &&
        normY >= b.y - padding &&
        normY <= b.y + b.h + padding);
    if (!padded) continue;

    const primaryLayer =
      typeof obj.zIndex === "number" && Number.isFinite(obj.zIndex)
        ? obj.zIndex
        : typeof obj.depth === "number" && Number.isFinite(obj.depth)
          ? obj.depth
          : 0;
    const secondaryDepth = typeof obj.depth === "number" && Number.isFinite(obj.depth) ? obj.depth : primaryLayer;

    hits.push({
      obj,
      exact,
      primaryLayer,
      secondaryDepth,
      area: b.w * b.h,
      index: i,
      distSq: (normX - (b.x + b.w / 2)) ** 2 + (normY - (b.y + b.h / 2)) ** 2,
    });
  }

  hits.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (a.primaryLayer !== b.primaryLayer) return sign * (a.primaryLayer - b.primaryLayer);
    if (a.secondaryDepth !== b.secondaryDepth) return sign * (a.secondaryDepth - b.secondaryDepth);
    if (Math.abs(a.area - b.area) > 1e-6) return a.area - b.area;
    if (a.index !== b.index) return b.index - a.index;
    return a.distSq - b.distSq;
  });

  return hits.map((h) => cloneObject(h.obj));
}

export function createStageDirectEditBridge(options: StageDirectEditBridgeOptions): StageDirectEditBridge {
  const defaultHitPadding = Math.max(0, Number.isFinite(options.hitPadding) ? options.hitPadding! : DEFAULT_HIT_PADDING);
  const defaultDepthOrder = options.depthOrder ?? "higher-first";
  const tuningSpecMap = options.tuningSpecs
    ? new Map(options.tuningSpecs.map((spec) => [spec.key, spec]))
    : undefined;
  const trustedOrigins = new Set([TRUSTED_WORKBENCH_ORIGIN, ...(options.trustedOrigins ?? [])]);

  let selectedObjectId: string | null = null;
  let lastAppliedRevision = 0;
  let disposed = false;
  const portDisposers = new Set<() => void>();
  let activeCleanup: (() => void) | null = null;

  const commitRevision = (candidate: number | undefined): number => {
    if (candidate !== undefined && candidate > lastAppliedRevision) {
      lastAppliedRevision = candidate;
    }
    return lastAppliedRevision;
  };

  const initialDoc =
    options.applyInitialEditableDocument === false
      ? null
      : options.initialEditableDocument !== undefined
        ? options.initialEditableDocument
        : readInitialEditableDocument();
  const pendingInitialPatches = extractInitialEntityPatches(initialDoc);
  const hydratedInitialEntities = new Set<string>();

  const findObject = (objectId: string | null): StageDirectEditObject | null => {
    if (!objectId) return null;
    for (const obj of options.getObjects()) {
      if (obj.objectId === objectId) return obj;
    }
    return null;
  };

  let hydratingInitial = false;
  const runInitialHydration = (): number => {
    if (disposed || hydratingInitial || pendingInitialPatches.size === 0 || !options.onLiveObjectPatch) return 0;
    hydratingInitial = true;
    let appliedCount = 0;
    try {
      const currentObjects = options.getObjects();
      const byId = new Map(currentObjects.map((o) => [o.objectId, o]));
      for (const [entityId, rawPatch] of [...pendingInitialPatches.entries()]) {
        if (hydratedInitialEntities.has(entityId)) {
          pendingInitialPatches.delete(entityId);
          continue;
        }
        const obj = byId.get(entityId);
        if (!obj) continue;
        const declared = new Set((obj.editableProps ?? []).map((p) => p.key));
        const filtered: Record<string, StageEditablePropValue> = {};
        for (const [k, v] of Object.entries(rawPatch)) {
          if (declared.size === 0 || declared.has(k)) filtered[k] = v;
        }
        hydratedInitialEntities.add(entityId);
        pendingInitialPatches.delete(entityId);
        if (Object.keys(filtered).length === 0) continue;
        const res = api.applyObjectPatch(entityId, filtered, { applyPolicy: "live" });
        if (res.ok) appliedCount += 1;
      }
    } finally {
      hydratingInitial = false;
    }
    return appliedCount;
  };

  const readStateSummary = () => options.getStateSummary?.() ?? {
    sceneId: "main",
    seed: 0,
    phase: "playing" as const,
    tick: 0,
  };

  const api: StageDirectEditBridge = {
    getObjects() {
      runInitialHydration();
      return options.getObjects().map(cloneObject);
    },

    getSelectedObjectId() {
      return selectedObjectId;
    },

    getAppliedRevision() {
      return lastAppliedRevision;
    },

    selectObject(objectId) {
      if (objectId === null) {
        selectedObjectId = null;
        options.onSelectObject?.(null, null);
        return null;
      }
      const match = findObject(objectId);
      if (!match) {
        selectedObjectId = null;
        options.onSelectObject?.(null, null);
        return null;
      }
      selectedObjectId = match.objectId;
      const cloned = cloneObject(match);
      options.onSelectObject?.(selectedObjectId, cloned);
      return cloned;
    },

    pickAllAt(normX, normY, pickOpts = {}) {
      return pickStageObjectsAt(options.getObjects(), normX, normY, {
        hitPadding: pickOpts.hitPadding ?? defaultHitPadding,
        depthOrder: pickOpts.depthOrder ?? defaultDepthOrder,
        ...(pickOpts.predicate ? { predicate: pickOpts.predicate } : {}),
      });
    },

    pickAt(normX, normY, pickOpts = {}) {
      return api.pickAllAt(normX, normY, pickOpts)[0] ?? null;
    },

    inspectObject(objectId) {
      const obj = findObject(objectId);
      if (!obj) return null;
      const tuningKeys = [...(obj.tuningKeys ?? [])];
      const allTuning = options.getTuning?.() ?? {};
      const tuningValues: Record<string, number | boolean> = {};
      for (const key of tuningKeys) {
        if (Object.hasOwn(allTuning, key)) {
          tuningValues[key] = allTuning[key]!;
        }
      }
      const propValues: Record<string, StageEditablePropValue> = {};
      if (obj.props) {
        for (const [k, v] of Object.entries(obj.props)) {
          if (isSafeKey(k)) propValues[k] = v;
        }
      }
      return {
        object: cloneObject(obj),
        tuningKeys,
        assetSlotId: obj.assetSlotId ?? null,
        editableProps: obj.editableProps
          ? obj.editableProps.map((p) => ({ ...p, ...(p.options ? { options: [...p.options] } : {}) }))
          : [],
        tuningValues,
        propValues,
      };
    },

    applyTuningPatch(rawPatch, patchOpts = {}) {
      const requestedRev = normalizeRevision(patchOpts.documentRevision);
      const operationId =
        typeof patchOpts.operationId === "string" && patchOpts.operationId.trim()
          ? patchOpts.operationId.trim()
          : undefined;
      const applyPolicy: StageEditApplyPolicy = patchOpts.applyPolicy ?? "live";
      if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
        const tuning = options.getTuning?.() ?? {};
        const ack: StagePatchAck = {
          ok: false,
          ...(operationId ? { operationId } : {}),
          appliedRevision: lastAppliedRevision,
          entityId: patchOpts.objectId ?? selectedObjectId ?? "__tuning__",
          appliedProps: {},
          applyPolicy,
          error: "Tuning patch must be a plain object",
        };
        return {
          ok: false,
          appliedKeys: [],
          rejectedKeys: [],
          tuning,
          appliedRevision: lastAppliedRevision,
          ...(operationId ? { operationId } : {}),
          ack,
        };
      }
      const targetId = patchOpts.objectId ?? selectedObjectId;
      const targetObj = patchOpts.scopeToObject ? findObject(targetId) : null;
      const allowedByObject = patchOpts.scopeToObject ? new Set(targetObj?.tuningKeys ?? []) : null;

      const clean: Record<string, number | boolean> = {};
      const rejectedKeys: string[] = [];

      for (const [key, value] of Object.entries(rawPatch)) {
        if (!isSafeKey(key)) {
          rejectedKeys.push(key);
          continue;
        }
        if (allowedByObject && !allowedByObject.has(key)) {
          rejectedKeys.push(key);
          continue;
        }
        const spec = tuningSpecMap?.get(key);
        if (tuningSpecMap && !spec) {
          rejectedKeys.push(key);
          continue;
        }
        if (spec?.type === "boolean") {
          if (typeof value === "boolean") clean[key] = value;
          else rejectedKeys.push(key);
        } else if (spec?.type === "number") {
          if (typeof value === "number" && Number.isFinite(value)) {
            clean[key] = snapToStepGrid(value, spec.min, spec.max, spec.step);
          } else {
            rejectedKeys.push(key);
          }
        } else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
          clean[key] = value;
        } else {
          rejectedKeys.push(key);
        }
      }

      if (requestedRev !== undefined && (requestedRev < lastAppliedRevision || rejectedKeys.length > 0 || !options.onLiveTuningPatch)) {
        const ack: StagePatchAck = { ok: false, ...(operationId ? { operationId } : {}),
          appliedRevision: lastAppliedRevision, entityId: "__tuning__", appliedProps: {}, applyPolicy,
          error: "Stale, partially invalid, or unsupported revision-bearing tuning command" };
        return { ok: false, appliedKeys: [], rejectedKeys: Object.keys(rawPatch), tuning: options.getTuning?.() ?? {},
          appliedRevision: lastAppliedRevision, ...(operationId ? { operationId } : {}), ack };
      }

      const appliedKeys = Object.keys(clean);
      let nextTuning = options.getTuning?.() ?? {};
      let appliedRevision = lastAppliedRevision;
      if (appliedKeys.length > 0) {
        const returned = options.onLiveTuningPatch?.(clean, {
          appliedKeys,
          objectId: targetId,
          ...(requestedRev !== undefined ? { documentRevision: requestedRev } : {}),
          ...(operationId ? { operationId } : {}),
          applyPolicy,
        });
        nextTuning = returned ?? options.getTuning?.() ?? { ...nextTuning, ...clean };
        appliedRevision = commitRevision(requestedRev);
        options.onLivePatch?.({
          target: "tuning",
          ...(targetId ? { objectId: targetId } : {}),
          ...(operationId ? { operationId } : {}),
          appliedRevision,
          applyPolicy,
          appliedKeys,
          patch: { ...clean },
          tuning: { ...nextTuning },
        });
      }
      const ok = rejectedKeys.length === 0 || appliedKeys.length > 0;
      const ack: StagePatchAck = {
        ok,
        ...(operationId ? { operationId } : {}),
        appliedRevision,
        entityId: targetId ?? "__tuning__",
        appliedProps: { ...clean },
        applyPolicy,
        ...(!ok ? { error: `Rejected tuning keys: ${rejectedKeys.join(", ")}` } : {}),
      };
      return {
        ok,
        appliedKeys,
        rejectedKeys,
        tuning: { ...nextTuning },
        appliedRevision,
        ...(operationId ? { operationId } : {}),
        ack,
      };
    },

    applyObjectPatch(objectId, rawPatch, patchOpts = {}) {
      const requestedRev = normalizeRevision(patchOpts.documentRevision);
      const operationId =
        typeof patchOpts.operationId === "string" && patchOpts.operationId.trim()
          ? patchOpts.operationId.trim()
          : undefined;
      const requestedPolicy: StageEditApplyPolicy = patchOpts.applyPolicy ?? "live";
      if (!hydratingInitial) {
        hydratedInitialEntities.add(objectId);
        pendingInitialPatches.delete(objectId);
      }
      const obj = findObject(objectId);
      if (!obj) {
        const error = `Unknown stage object: ${objectId}`;
        const ack: StagePatchAck = {
          ok: false,
          ...(operationId ? { operationId } : {}),
          appliedRevision: lastAppliedRevision,
          entityId: objectId,
          appliedProps: {},
          applyPolicy: requestedPolicy,
          error,
        };
        return {
          ok: false,
          objectId,
          appliedKeys: [],
          rejectedKeys: Object.keys(rawPatch ?? {}),
          props: {},
          appliedRevision: lastAppliedRevision,
          applyPolicy: requestedPolicy,
          ...(operationId ? { operationId } : {}),
          ack,
          error,
        };
      }
      if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
        const error = "Patch must be a plain object";
        const props = { ...(obj.props ?? {}) };
        const ack: StagePatchAck = {
          ok: false,
          ...(operationId ? { operationId } : {}),
          appliedRevision: lastAppliedRevision,
          entityId: objectId,
          appliedProps: {},
          applyPolicy: requestedPolicy,
          error,
        };
        return {
          ok: false,
          objectId,
          appliedKeys: [],
          rejectedKeys: [],
          props,
          appliedRevision: lastAppliedRevision,
          applyPolicy: requestedPolicy,
          ...(operationId ? { operationId } : {}),
          ack,
          error,
        };
      }
      const specByKey = new Map((obj.editableProps ?? []).map((spec) => [spec.key, spec]));
      const clean: Record<string, StageEditablePropValue> = {};
      const rejectedKeys: string[] = [];
      let effectivePolicy: StageEditApplyPolicy = requestedPolicy;

      for (const [key, value] of Object.entries(rawPatch)) {
        if (!isSafeKey(key)) {
          rejectedKeys.push(key);
          continue;
        }
        const spec = specByKey.get(key);
        if (!spec) {
          rejectedKeys.push(key);
          continue;
        }
        const parsed = sanitizeEditablePropValue(spec, value);
        if (!parsed.ok) {
          rejectedKeys.push(key);
          continue;
        }
        clean[key] = parsed.value;
        if (spec.applyPolicy === "next_restart") {
          effectivePolicy = "next_restart";
        }
      }

      if (requestedRev !== undefined && (requestedRev < lastAppliedRevision || rejectedKeys.length > 0 || !options.onLiveObjectPatch)) {
        const error = "Stale, partially invalid, or unsupported revision-bearing object command";
        const ack: StagePatchAck = { ok: false, ...(operationId ? { operationId } : {}),
          appliedRevision: lastAppliedRevision, entityId: objectId, appliedProps: {}, applyPolicy: effectivePolicy, error };
        return { ok: false, objectId, appliedKeys: [], rejectedKeys: Object.keys(rawPatch), props: { ...(obj.props ?? {}) },
          appliedRevision: lastAppliedRevision, applyPolicy: effectivePolicy, ...(operationId ? { operationId } : {}), ack, error };
      }

      const appliedKeys = Object.keys(clean);
      let nextProps: Record<string, StageEditablePropValue> = { ...(obj.props ?? {}) };
      let callbackOk = true;
      let callbackError: string | undefined;
      let appliedRevision = lastAppliedRevision;

      if (appliedKeys.length > 0) {
        const returned = options.onLiveObjectPatch?.(objectId, clean, {
          appliedKeys,
          object: cloneObject(obj),
          ...(requestedRev !== undefined ? { documentRevision: requestedRev } : {}),
          ...(operationId ? { operationId } : {}),
          applyPolicy: effectivePolicy,
        });
        if (isLiveObjectPatchCallbackResult(returned)) {
          if (returned.ok === false) callbackOk = false;
          if (returned.error) callbackError = returned.error;
          if (returned.applyPolicy) effectivePolicy = returned.applyPolicy;
          if (returned.props) nextProps = { ...returned.props };
          else if (callbackOk) nextProps = { ...nextProps, ...clean };
          if (callbackOk) {
            appliedRevision = commitRevision(normalizeRevision(returned.appliedRevision) ?? requestedRev);
          }
        } else {
          nextProps = returned ?? { ...nextProps, ...clean };
          appliedRevision = commitRevision(requestedRev);
        }
        if (callbackOk) {
          options.onLivePatch?.({
            target: "object",
            objectId,
            ...(operationId ? { operationId } : {}),
            appliedRevision,
            applyPolicy: effectivePolicy,
            appliedKeys,
            patch: { ...clean },
            props: { ...nextProps },
          });
        }
      }

      const ok = callbackOk && appliedKeys.length > 0 && rejectedKeys.length === 0;
      const error =
        callbackError ??
        (!ok && rejectedKeys.length > 0
          ? `Rejected object patch keys on "${objectId}": ${rejectedKeys.join(", ")}`
          : !ok && appliedKeys.length === 0
            ? `No editable properties applied on "${objectId}"`
            : undefined);
      const ack: StagePatchAck = {
        ok,
        ...(operationId ? { operationId } : {}),
        appliedRevision,
        entityId: objectId,
        appliedProps: callbackOk ? { ...clean } : {},
        applyPolicy: effectivePolicy,
        ...(error ? { error } : {}),
      };
      return {
        ok,
        objectId,
        appliedKeys: callbackOk ? appliedKeys : [],
        rejectedKeys,
        props: nextProps,
        appliedRevision,
        applyPolicy: effectivePolicy,
        ...(operationId ? { operationId } : {}),
        ack,
        ...(error ? { error } : {}),
      };
    },

    hydrateInitialDocument() {
      return runInitialHydration();
    },

    buildProjection() {
      const summary = readStateSummary();
      const win = globalThis as unknown as { innerWidth?: number; innerHeight?: number; devicePixelRatio?: number };
      const viewport = summary.viewport ?? {
        cssWidth: typeof win.innerWidth === "number" && win.innerWidth > 0 ? win.innerWidth : 1280,
        cssHeight: typeof win.innerHeight === "number" && win.innerHeight > 0 ? win.innerHeight : 720,
        dpr: typeof win.devicePixelRatio === "number" && win.devicePixelRatio > 0 ? win.devicePixelRatio : 1,
      };
      return {
        type: "pm:bridge:projection",
        protocolVersion: 1,
        sceneId: summary.sceneId,
        seed: summary.seed,
        phase: summary.phase,
        tick: summary.tick,
        score: summary.score ?? 0,
        ringsPassed: summary.ringsPassed ?? 0,
        totalRings: summary.totalRings ?? 0,
        hull: summary.hull ?? 100,
        maxHull: summary.maxHull ?? 100,
        boostCharge: summary.boostCharge ?? 0,
        selectedObjectId,
        appliedRevision: lastAppliedRevision,
        viewport,
        objects: api.getObjects(),
      };
    },

    attachPort(port, onDetach) {
      if (disposed) {
        port.close?.();
        return () => {};
      }
      let detached = false;
      const emitProjection = () => {
        if (detached || disposed) return;
        port.postMessage(api.buildProjection());
      };
      port.onmessage = (ev) => {
        if (detached || disposed) return;
        const msg = ev.data as Record<string, unknown> | null;
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
        const reqId = typeof msg.reqId === "string" ? msg.reqId : undefined;
        const withReq = reqId ? { reqId } : {};

        if (msg.type === "pm:bridge:tune") {
          const documentRevision = normalizeRevision(msg.documentRevision);
          const operationId = typeof msg.operationId === "string" && msg.operationId.trim() ? msg.operationId.trim() : undefined;
          const applyPolicy = msg.applyPolicy === "live" || msg.applyPolicy === "next_restart" ? msg.applyPolicy : undefined;
          const res = api.applyTuningPatch((msg.patch ?? {}) as Record<string, unknown>, {
            ...(documentRevision !== undefined ? { documentRevision } : {}),
            ...(operationId ? { operationId } : {}),
            ...(applyPolicy ? { applyPolicy } : {}),
          });
          port.postMessage({
            type: "pm:bridge:tuned",
            ...withReq,
            appliedKeys: res.appliedKeys,
            tuning: res.tuning,
            appliedRevision: res.appliedRevision,
            ...(res.operationId ? { operationId: res.operationId } : {}),
            ack: res.ack,
          });
          return;
        }
        if (msg.type === "pm:bridge:patch_object") {
          const objectId = typeof msg.objectId === "string" ? msg.objectId : "";
          const documentRevision = normalizeRevision(msg.documentRevision);
          const operationId = typeof msg.operationId === "string" && msg.operationId.trim() ? msg.operationId.trim() : undefined;
          const applyPolicy = msg.applyPolicy === "live" || msg.applyPolicy === "next_restart" ? msg.applyPolicy : undefined;
          const res = api.applyObjectPatch(objectId, (msg.patch ?? {}) as Record<string, unknown>, {
            ...(documentRevision !== undefined ? { documentRevision } : {}),
            ...(operationId ? { operationId } : {}),
            ...(applyPolicy ? { applyPolicy } : {}),
          });
          // Read the running game once after the edit. The ACK alone contains the
          // requested fields and cannot establish that the game applied them.
          const projection = msg.verifyProjection === true ? api.buildProjection() : undefined;
          port.postMessage({
            type: "pm:bridge:object_patched",
            ...withReq,
            ok: res.ok,
            objectId: res.objectId,
            appliedKeys: res.appliedKeys,
            rejectedKeys: res.rejectedKeys,
            props: res.props,
            appliedRevision: res.appliedRevision,
            applyPolicy: res.applyPolicy,
            ...(res.operationId ? { operationId: res.operationId } : {}),
            ...(res.error ? { error: res.error } : {}),
            ack: res.ack,
            ...(projection ? { projection } : {}),
          });
          if (projection) port.postMessage(projection);
          else emitProjection();
          return;
        }
        if (msg.type === "pm:bridge:pick") {
          const normX = typeof msg.normX === "number" ? msg.normX : -1;
          const normY = typeof msg.normY === "number" ? msg.normY : -1;
          const expected = msg.expectedFrame as Partial<StageProjectionPayload> | undefined;
          if (expected) runInitialHydration();
          const summary = expected ? readStateSummary() : undefined;
          // Frame-qualified requests often target an adjacent tick. Check the identity
          // before projecting any objects, then project once for a matching pick.
          const frame = summary && {
            sceneId: summary.sceneId, seed: summary.seed, tick: summary.tick,
            phase: summary.phase, appliedRevision: lastAppliedRevision,
          };
          const sameFrame = !expected || (frame &&
            frame.sceneId === expected.sceneId && frame.seed === expected.seed && frame.tick === expected.tick &&
            frame.phase === expected.phase && frame.appliedRevision === expected.appliedRevision);
          const hit = sameFrame ? api.pickAt(normX, normY) : null;
          if (!expected) api.selectObject(hit?.objectId ?? null);
          port.postMessage({
            type: "pm:bridge:picked",
            ...withReq,
            normX,
            normY,
            object: hit,
            ...(frame ? { frame } : {}),
          });
          if (!expected) emitProjection();
          return;
        }
        if (msg.type === "pm:bridge:point_edit_frame") {
          const projection = api.buildProjection();
          const contentRect = readGameCanvasRect(projection.viewport);
          // Derive the hit from these exact objects, before the next simulation tick.
          const { normX, normY } = msg;
          const pointHit = typeof normX === "number" && typeof normY === "number" ? {
            normX,
            normY,
            object: pickStageObjectsAt(projection.objects, normX, normY, {
              hitPadding: defaultHitPadding,
              depthOrder: defaultDepthOrder,
            })[0] ?? null,
          } : undefined;
          port.postMessage({
            ...projection,
            viewport: { ...projection.viewport, ...(contentRect ? { contentRect } : {}) },
            type: "pm:bridge:point_edit_frame",
            ...withReq,
            ...(pointHit ? { pointHit } : {}),
          });
          return;
        }
        if (msg.type === "pm:bridge:select") {
          const nextId = typeof msg.objectId === "string" ? msg.objectId : null;
          const selected = api.selectObject(nextId);
          port.postMessage({
            type: "pm:bridge:selected",
            ...withReq,
            selectedObjectId: selected?.objectId ?? null,
            inspection: selected ? api.inspectObject(selected.objectId) : null,
          });
          emitProjection();
          return;
        }
        if (msg.type === "pm:bridge:inspect") {
          const id = typeof msg.objectId === "string" ? msg.objectId : selectedObjectId;
          port.postMessage({
            type: "pm:bridge:inspected",
            ...withReq,
            inspection: id ? api.inspectObject(id) : null,
          });
          return;
        }
        if (msg.type === "pm:bridge:restart") {
          const nextSeed = typeof msg.seed === "number" && Number.isSafeInteger(msg.seed) ? msg.seed : undefined;
          const autoPlay = typeof msg.autoPlay === "boolean" ? msg.autoPlay : true;
          options.clearInputs?.();
          options.suspendAudio?.();
          api.selectObject(null);
          options.onRestart?.(nextSeed, autoPlay);
          const summary = options.getStateSummary?.() ?? { sceneId: "main", seed: nextSeed ?? 0, phase: "playing", tick: 0 };
          port.postMessage({
            type: "pm:bridge:restarted",
            ...withReq,
            seed: summary.seed,
            sceneId: summary.sceneId,
            phase: summary.phase,
            tick: summary.tick,
          });
          emitProjection();
          return;
        }
        if (msg.type === "pm:bridge:request_projection") {
          emitProjection();
          return;
        }
        if (msg.type === "pm:bridge:teardown") {
          options.clearInputs?.();
          options.suspendAudio?.();
          port.postMessage({ type: "pm:bridge:torn_down", ...withReq });
          detach();
        }
      };
      const detach = () => {
        if (detached) return;
        detached = true;
        portDisposers.delete(detach);
        try {
          port.onmessage = null;
          port.close?.();
        } catch {
          /* ignore */
        } finally {
          onDetach?.();
        }
      };
      portDisposers.add(detach);
      port.start?.();
      return detach;
    },

    mountPreviewBridge() {
      if (disposed) return () => {};
      activeCleanup?.();
      const win = (globalThis as unknown as { window?: Window }).window;
      if (!win || typeof win.addEventListener !== "function") return () => {};
      const isFramed = Boolean(win.parent && win.parent !== win);
      const query = typeof win.location?.search === "string" ? new URLSearchParams(win.location.search) : null;
      if (!isFramed || !isLocalPreviewHost(win.location?.hostname ?? "") || query?.get("pm_bridge") !== "1") {
        return () => {};
      }

      let mounted = true;
      let detachPort: (() => void) | null = null;
      let readyTimer: ReturnType<typeof setTimeout> | undefined;
      let projectionTimer: ReturnType<typeof setInterval> | undefined;
      let lastKey = "";
      let messageListener: ((ev: MessageEvent) => void) | null = null;

      const stopPort = () => {
        if (readyTimer !== undefined) {
          clearTimeout(readyTimer);
          readyTimer = undefined;
        }
        if (projectionTimer !== undefined) {
          clearInterval(projectionTimer);
          projectionTimer = undefined;
        }
        const detach = detachPort;
        detachPort = null;
        detach?.();
      };

      const cleanup = () => {
        if (!mounted) return;
        mounted = false;
        if (messageListener) {
          win.removeEventListener("message", messageListener);
          messageListener = null;
        }
        stopPort();
        api.selectObject(null);
      };
      activeCleanup = cleanup;

      void fetch("./__pm_bridge_nonce", { credentials: "omit", cache: "no-store" })
        .then(async (res) => {
          if (!res.ok || !mounted || disposed) return;
          const meta = (await res.json()) as { protocolVersion?: unknown; nonce?: unknown; parentOrigin?: unknown };
          if (
            meta.protocolVersion !== 1 ||
            typeof meta.nonce !== "string" ||
            meta.nonce.length < 16 ||
            typeof meta.parentOrigin !== "string" ||
            !trustedOrigins.has(meta.parentOrigin)
          ) {
            return;
          }
          if (!mounted || disposed) return;
          messageListener = (ev: MessageEvent) => {
            if (!mounted || disposed) return;
            if (ev.source !== win.parent || ev.origin !== meta.parentOrigin || (ev.ports?.length ?? 0) !== 1) return;
            const payload = ev.data as Record<string, unknown> | null;
            if (!payload || payload.type !== "pm:bridge:connect" || payload.protocolVersion !== 1 || payload.nonce !== meta.nonce) {
              return;
            }
            stopPort();
            const port = ev.ports[0]!;
            detachPort = api.attachPort(port, stopPort);

            const emitIfChanged = (force: boolean) => {
              if (!mounted || disposed) return;
              const proj = api.buildProjection();
              const key = JSON.stringify(proj);
              if (!force && key === lastKey) return;
              lastKey = key;
              port.postMessage(proj);
            };

            const announceReady = () => {
              if (!mounted || disposed) return;
              if (options.isReady && !options.isReady()) {
                readyTimer = setTimeout(announceReady, 30);
                return;
              }
              readyTimer = undefined;
              const summary = options.getStateSummary?.() ?? { sceneId: "main", seed: 0, phase: "playing", tick: 0 };
              port.postMessage({
                type: "pm:bridge:ready",
                protocolVersion: 1,
                nonce: meta.nonce,
                sceneId: summary.sceneId,
                seed: summary.seed,
                phase: summary.phase,
                pointEditFrame: Boolean(options.getStateSummary),
                patchProjection: Boolean(options.getStateSummary),
                tuning: options.getTuning?.() ?? {},
              });
              emitIfChanged(true);
              projectionTimer = setInterval(() => emitIfChanged(false), PROJECTION_INTERVAL_MS);
            };
            announceReady();
          };
          win.addEventListener("message", messageListener);
        })
        .catch(() => {
          /* preview nonce unavailable outside Workbench */
        });

      return cleanup;
    },

    dispose() {
      disposed = true;
      activeCleanup?.();
      activeCleanup = null;
      for (const detach of portDisposers) detach();
      selectedObjectId = null;
    },
  };

  runInitialHydration();
  return api;
}
