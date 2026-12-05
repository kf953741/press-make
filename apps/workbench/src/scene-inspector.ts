import type { EditablePropSpec } from "@pressmake/protocol";
import type { ProjectedStageObject, StageProjectionSnapshot } from "./types.js";

export const MAX_INSPECT_PROP_KEYS = 24;
export const MAX_INSPECT_RAW_KEYS = 64;
export const MAX_INSPECT_PROP_KEY_LENGTH = 48;
export const MAX_INSPECT_PROP_STRING_LENGTH = 160;
export const MAX_INSPECT_OBJECTS = 128;
export const MAX_INSPECT_ID_LENGTH = 128;
export const MAX_INSPECT_LABEL_LENGTH = 160;
export const MAX_INSPECT_KIND_LENGTH = 64;

const FORBIDDEN_PROP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type SceneInspectPropValue = string | number | boolean | null;

export interface WorldPosition {
  x: number;
  y: number;
  z?: number;
}

export interface NormalizedScreenBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SceneNodeTransform {
  worldPos?: WorldPosition;
  screenBounds?: NormalizedScreenBounds;
}

export interface ExtendedProjectedFields {
  parentId?: string;
  worldPos?: WorldPosition;
  visible?: boolean;
  tuningKeys?: string[];
  assetSlotId?: string | null;
  editableProps?: EditablePropSpec[];
  aliases?: string[];
  props?: Record<string, SceneInspectPropValue>;
}

export interface SceneInspectNode {
  id: string;
  objectId: string;
  label: string;
  kind: string;
  sceneId?: string;
  parentId?: string;
  visible: boolean | null;
  selected: boolean;
  transform: SceneNodeTransform;
  screenBounds?: NormalizedScreenBounds;
  worldPos?: WorldPosition;
  props: Record<string, SceneInspectPropValue>;
}

export interface SceneInspectSnapshot {
  capturedAtMs: number;
  engineId: string;
  sceneName: string;
  phase?: string;
  tick?: number;
  fps?: number;
  frameTimeMs?: number;
  heapUsedMb?: number;
  entityCount: number;
  viewport: { width: number; height: number; dpr?: number };
  selectedNodeId: string | null;
  nodes: SceneInspectNode[];
  error?: string;
}

export interface BuildSceneInspectSnapshotOptions {
  engineId?: string;
  bridgeMode?: string;
  fallbackFps?: number;
  capturedAtMs?: number;
}

export interface SceneInspectorOptions {
  getProjection: () => StageProjectionSnapshot | null;
  getBridgeMode?: () => string;
  getEngineId?: () => string;
  getFallbackFps?: () => number | undefined;
  requestProjection?: () => void | Promise<void>;
  onSelectNode?: (nodeId: string | null) => void | Promise<void>;
  onSnapshot?: (snapshot: SceneInspectSnapshot) => void;
  pollIntervalMs?: number;
  now?: () => number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseWorldPos(raw: unknown): WorldPosition | undefined {
  if (Array.isArray(raw)) {
    const [x, y, z] = raw;
    if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) {
      return undefined;
    }
    if (z !== undefined && (typeof z !== "number" || !Number.isFinite(z))) {
      return undefined;
    }
    return {
      x,
      y,
      ...(z !== undefined ? { z } : {}),
    };
  }
  if (!isPlainRecord(raw)) return undefined;
  const { x, y, z } = raw;
  if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) {
    return undefined;
  }
  if (z !== undefined && (typeof z !== "number" || !Number.isFinite(z))) {
    return undefined;
  }
  return {
    x,
    y,
    ...(z !== undefined ? { z } : {}),
  };
}

function parseScreenBounds(raw: unknown): NormalizedScreenBounds | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const { x, y, w, h } = raw;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof w !== "number" ||
    typeof h !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    x < 0 ||
    x > 1 ||
    y < 0 ||
    y > 1 ||
    w <= 0 ||
    w > 1 ||
    h <= 0 ||
    h > 1
  ) {
    return undefined;
  }
  return { x, y, w, h };
}

export function parseStageObjectId(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length > 0 && raw.length <= MAX_INSPECT_ID_LENGTH && raw.trim()
    ? raw : undefined;
}

function parseInspectProps(raw: unknown): Record<string, SceneInspectPropValue> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const keys: string[] = [];
  // Reject oversized records before reading any values and avoid creating an
  // equally large array of keys/entries from the entire projection payload.
  for (const key in raw) {
    if (!Object.hasOwn(raw, key)) continue;
    if (keys.length === MAX_INSPECT_RAW_KEYS) return undefined;
    keys.push(key);
  }
  const out: Record<string, SceneInspectPropValue> = {};
  let accepted = 0;

  for (const key of keys) {
    if (accepted >= MAX_INSPECT_PROP_KEYS) break;
    if (
      FORBIDDEN_PROP_KEYS.has(key) ||
      key.length > MAX_INSPECT_PROP_KEY_LENGTH ||
      key.trim().length === 0
    ) {
      continue;
    }
    const rawVal: unknown = Object.getOwnPropertyDescriptor(raw, key)?.value;
    let parsedVal: SceneInspectPropValue | undefined;
    if (typeof rawVal === "boolean" || rawVal === null) {
      parsedVal = rawVal;
    } else if (typeof rawVal === "number") {
      if (Number.isFinite(rawVal)) parsedVal = rawVal;
    } else if (typeof rawVal === "string") {
      parsedVal =
        rawVal.length > MAX_INSPECT_PROP_STRING_LENGTH
          ? rawVal.slice(0, MAX_INSPECT_PROP_STRING_LENGTH)
          : rawVal;
    }
    if (parsedVal === undefined) continue;
    Object.defineProperty(out, key, {
      value: parsedVal,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    accepted++;
  }

  return accepted > 0 ? out : undefined;
}

function parseStringList(raw: unknown, maxItems: number, maxLen: number): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, maxItems)) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLen || FORBIDDEN_PROP_KEYS.has(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

function parseEditablePropSpecs(raw: unknown): EditablePropSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: EditablePropSpec[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, MAX_INSPECT_PROP_KEYS)) {
    if (!isPlainRecord(item)) continue;
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!key || key.length > MAX_INSPECT_PROP_KEY_LENGTH || FORBIDDEN_PROP_KEYS.has(key) || seen.has(key)) continue;
    const type = item.type;
    if (type !== "number" && type !== "boolean" && type !== "string" && type !== "color") continue;
    const group =
      item.group === "prop" || item.group === "camera" || item.group === "material" || item.group === "transform"
        ? item.group
        : "prop";
    const applyPolicy = item.applyPolicy === "next_restart" ? "next_restart" : "live";
    const label = typeof item.label === "string" && item.label.trim() ? item.label.trim().slice(0, 120) : undefined;
    const unit = typeof item.unit === "string" && item.unit.trim() ? item.unit.trim().slice(0, 24) : undefined;
    const min = typeof item.min === "number" && Number.isFinite(item.min) ? item.min : undefined;
    const max = typeof item.max === "number" && Number.isFinite(item.max) ? item.max : undefined;
    const step = typeof item.step === "number" && Number.isFinite(item.step) && item.step > 0 ? item.step : undefined;
    const options = parseStringList(item.options, 32, 80);
    const aliases = parseStringList(item.aliases, 16, 64);
    const defaultValue =
      typeof item.defaultValue === "boolean" ||
      typeof item.defaultValue === "string" ||
      item.defaultValue === null ||
      (typeof item.defaultValue === "number" && Number.isFinite(item.defaultValue))
        ? item.defaultValue
        : undefined;
    seen.add(key);
    out.push({
      key,
      group,
      type,
      applyPolicy,
      ...(label ? { label } : {}),
      ...(unit ? { unit } : {}),
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(step !== undefined ? { step } : {}),
      ...(options ? { options } : {}),
      ...(aliases ? { aliases } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Defensively extracts optional scene-inspect metadata
 * from a projected stage object while blocking prototype pollution and bounding key/value sizes.
 */
export function parseExtendedProjectedFields(raw: unknown): ExtendedProjectedFields {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const record = raw as Record<string, unknown>;
  const parentId = parseStageObjectId(record.parentId);
  const worldPos = parseWorldPos(record.worldPos);
  const visible = typeof record.visible === "boolean" ? record.visible : undefined;
  const tuningKeys = parseStringList(record.tuningKeys, 32, 80);
  const assetSlotId =
    record.assetSlotId === null ? null : parseStageObjectId(record.assetSlotId);
  const editableProps = parseEditablePropSpecs(record.editableProps);
  const aliases = parseStringList(record.aliases, 16, 64);
  const props = parseInspectProps(record.props);

  return {
    ...(parentId ? { parentId } : {}),
    ...(worldPos ? { worldPos } : {}),
    ...(visible !== undefined ? { visible } : {}),
    ...(tuningKeys ? { tuningKeys } : {}),
    ...(assetSlotId !== undefined ? { assetSlotId } : {}),
    ...(editableProps ? { editableProps } : {}),
    ...(aliases ? { aliases } : {}),
    ...(props ? { props } : {}),
  };
}

function parsePositiveFinite(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.round(value * 10) / 10;
}

function mapProjectedObjectToNode(
  obj: ProjectedStageObject,
  objectId: string,
  selectedObjectId: string | null,
): SceneInspectNode {
  const extended = parseExtendedProjectedFields(obj);
  const visible = extended.visible ?? null;
  const screenBounds = visible !== false ? parseScreenBounds(obj.screenBounds) : undefined;
  const worldPos = extended.worldPos;
  const transform: SceneNodeTransform = {
    ...(worldPos ? { worldPos } : {}),
    ...(screenBounds ? { screenBounds } : {}),
  };

  return {
    id: objectId,
    objectId,
    label: obj.label.slice(0, MAX_INSPECT_LABEL_LENGTH),
    kind: obj.kind.slice(0, MAX_INSPECT_KIND_LENGTH),
    ...(obj.sceneId !== undefined ? { sceneId: obj.sceneId.slice(0, MAX_INSPECT_ID_LENGTH) } : {}),
    ...(extended.parentId ? { parentId: extended.parentId } : {}),
    visible,
    selected: selectedObjectId === objectId,
    transform,
    ...(screenBounds ? { screenBounds } : {}),
    ...(worldPos ? { worldPos } : {}),
    props: extended.props ?? {},
  };
}

export function buildSceneInspectSnapshot(
  projection: StageProjectionSnapshot | null,
  opts?: BuildSceneInspectSnapshotOptions,
): SceneInspectSnapshot {
  const capturedAtMs =
    typeof opts?.capturedAtMs === "number" && Number.isFinite(opts.capturedAtMs)
      ? opts.capturedAtMs
      : Date.now();
  const engineId = opts?.engineId?.trim() || "unknown";

  if (opts?.bridgeMode === "legacy" || !projection) {
    return {
      capturedAtMs,
      engineId,
      sceneName: "",
      entityCount: 0,
      viewport: { width: 0, height: 0 },
      selectedNodeId: null,
      nodes: [],
      error: "legacy_unavailable",
    };
  }

  const selectedObjectId = parseStageObjectId(projection.selectedObjectId) ?? null;
  const nodes: SceneInspectNode[] = [];
  const seen = new Set<string>();
  for (const obj of projection.objects.slice(0, MAX_INSPECT_OBJECTS)) {
    const objectId = parseStageObjectId(obj?.objectId);
    if (!objectId || seen.has(objectId) || typeof obj.label !== "string" || typeof obj.kind !== "string") continue;
    seen.add(objectId);
    nodes.push(mapProjectedObjectToNode(obj, objectId, selectedObjectId));
  }
  const fps = parsePositiveFinite(projection.perf?.fps) ?? parsePositiveFinite(opts?.fallbackFps);
  const frameTimeMs = parsePositiveFinite(projection.perf?.frameTimeMs);
  const heapUsedMb = parsePositiveFinite(projection.perf?.heapUsedMb);
  const vpWidth = Number.isFinite(projection.viewport.cssWidth) ? projection.viewport.cssWidth : 0;
  const vpHeight = Number.isFinite(projection.viewport.cssHeight) ? projection.viewport.cssHeight : 0;
  const vpDpr =
    Number.isFinite(projection.viewport.dpr) && projection.viewport.dpr > 0
      ? projection.viewport.dpr
      : undefined;

  return {
    capturedAtMs,
    engineId,
    sceneName: projection.sceneId.slice(0, MAX_INSPECT_ID_LENGTH),
    phase: projection.phase.slice(0, MAX_INSPECT_KIND_LENGTH),
    tick: projection.tick,
    ...(fps !== undefined ? { fps } : {}),
    ...(frameTimeMs !== undefined ? { frameTimeMs } : {}),
    ...(heapUsedMb !== undefined ? { heapUsedMb } : {}),
    entityCount: nodes.length,
    viewport: {
      width: vpWidth,
      height: vpHeight,
      ...(vpDpr !== undefined ? { dpr: vpDpr } : {}),
    },
    selectedNodeId: selectedObjectId && seen.has(selectedObjectId) ? selectedObjectId : null,
    nodes,
  };
}

export function buildSceneInspectTree(
  nodes: readonly SceneInspectNode[],
  matchingIds?: ReadonlySet<string>,
): Array<{ node: SceneInspectNode; depth: number }> {
  const byId = new Map(nodes.map((node) => [node.objectId, node]));
  const included = new Set<string>();
  if (matchingIds) {
    for (const id of matchingIds) {
      let node = byId.get(id);
      while (node && !included.has(node.objectId)) {
        included.add(node.objectId);
        node = node.parentId ? byId.get(node.parentId) : undefined;
      }
    }
  }

  const children = new Map<string, SceneInspectNode[]>();
  const roots: SceneInspectNode[] = [];
  for (const node of nodes) {
    if (matchingIds && !included.has(node.objectId)) continue;
    if (node.parentId && node.parentId !== node.objectId && byId.has(node.parentId)) {
      const siblings = children.get(node.parentId);
      if (siblings) siblings.push(node);
      else children.set(node.parentId, [node]);
    } else {
      roots.push(node);
    }
  }

  const rows: Array<{ node: SceneInspectNode; depth: number }> = [];
  const visited = new Set<string>();
  const visit = (node: SceneInspectNode, depth: number) => {
    if (visited.has(node.objectId) || (matchingIds && !included.has(node.objectId))) return;
    visited.add(node.objectId);
    rows.push({ node, depth });
    for (const child of children.get(node.objectId) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  // A cycle has no root. Show its nodes once, starting at the first reported node.
  for (const node of nodes) visit(node, 0);
  return rows;
}

function formatNumberCompact(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

export class SceneInspectorController {
  private snapshot: SceneInspectSnapshot;
  private filterQuery = "";
  private localSelectedNodeId: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private readonly nowFn: () => number;
  private readonly defaultPollMs: number;

  constructor(private readonly opts: SceneInspectorOptions) {
    this.nowFn = opts.now ?? (() => Date.now());
    const rawPoll = opts.pollIntervalMs ?? 500;
    this.defaultPollMs = Math.max(100, Math.min(10_000, Number.isFinite(rawPoll) ? Math.floor(rawPoll) : 500));
    this.snapshot = this.computeSnapshot();
  }

  refresh(): SceneInspectSnapshot {
    if (this.disposed) return this.snapshot;
    this.snapshot = this.computeSnapshot();
    this.opts.onSnapshot?.(this.snapshot);
    return this.snapshot;
  }

  startPolling(intervalMs?: number): void {
    if (this.disposed || this.pollTimer !== null) return;
    const ms =
      intervalMs !== undefined && Number.isFinite(intervalMs)
        ? Math.max(100, Math.min(10_000, Math.floor(intervalMs)))
        : this.defaultPollMs;
    this.pollTimer = setInterval(() => {
      if (this.disposed) return;
      try {
        void this.opts.requestProjection?.();
      } catch {
        // Ignore bridge request errors while polling.
      }
      this.refresh();
    }, ms);
  }

  stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  selectNode(id: string | null): SceneInspectNode | null {
    if (this.disposed) return null;
    const normalized = parseStageObjectId(id) ?? null;
    this.localSelectedNodeId = normalized;

    const nodes = this.snapshot.nodes.map((node) => ({
      ...node,
      selected: normalized !== null && node.objectId === normalized,
    }));
    const matched = normalized !== null ? nodes.find((node) => node.objectId === normalized) ?? null : null;
    this.snapshot = {
      ...this.snapshot,
      selectedNodeId: matched ? matched.objectId : normalized,
      nodes,
    };

    try {
      void this.opts.onSelectNode?.(normalized);
    } catch {
      // Selection callback errors must not break local inspector state.
    }
    this.opts.onSnapshot?.(this.snapshot);
    return matched;
  }

  setFilter(query: string): void {
    this.filterQuery = query.slice(0, MAX_INSPECT_LABEL_LENGTH).trim().toLowerCase();
  }

  getFilter(): string {
    return this.filterQuery;
  }

  getSnapshot(): SceneInspectSnapshot {
    return this.snapshot;
  }

  getFilteredNodes(): SceneInspectNode[] {
    if (!this.filterQuery) return [...this.snapshot.nodes];
    const q = this.filterQuery;
    return this.snapshot.nodes.filter((node) => {
      if (
        node.label.toLowerCase().includes(q) ||
        node.objectId.toLowerCase().includes(q) ||
        node.kind.toLowerCase().includes(q) ||
        (node.sceneId !== undefined && node.sceneId.toLowerCase().includes(q))
      ) {
        return true;
      }
      for (const [k, v] of Object.entries(node.props)) {
        if (k.toLowerCase().includes(q) || String(v).toLowerCase().includes(q)) {
          return true;
        }
      }
      return false;
    });
  }

  getTreeRows(): ReturnType<typeof buildSceneInspectTree> {
    return buildSceneInspectTree(
      this.snapshot.nodes,
      this.filterQuery ? new Set(this.getFilteredNodes().map((node) => node.objectId)) : undefined,
    );
  }

  formatNodePromptContext(nodeId?: string | null): string | null {
    const targetId =
      nodeId !== undefined ? nodeId : this.snapshot.selectedNodeId ?? this.localSelectedNodeId;
    if (!targetId) return null;
    const node = this.snapshot.nodes.find((entry) => entry.objectId === targetId);
    if (!node) return null;

    const parts: string[] = [
      `[Scene Node] ${node.label} (${node.objectId})`,
      `kind=${node.kind}`,
      `engine=${this.snapshot.engineId}`,
    ];
    if (this.snapshot.sceneName) {
      parts.push(`scene=${this.snapshot.sceneName}`);
    }
    if (node.parentId) parts.push(`parentId=${node.parentId}`);
    parts.push(`visible=${node.visible ?? "unknown"}`);

    if (node.worldPos) {
      const coords =
        node.worldPos.z !== undefined
          ? `${formatNumberCompact(node.worldPos.x)}, ${formatNumberCompact(node.worldPos.y)}, ${formatNumberCompact(node.worldPos.z)}`
          : `${formatNumberCompact(node.worldPos.x)}, ${formatNumberCompact(node.worldPos.y)}`;
      parts.push(`worldPos=(${coords})`);
    }

    if (node.screenBounds) {
      const b = node.screenBounds;
      parts.push(
        `screenBounds=(${formatNumberCompact(b.x)}, ${formatNumberCompact(b.y)}, ${formatNumberCompact(b.w)}, ${formatNumberCompact(b.h)})`,
      );
    }

    const propEntries = Object.entries(node.props);
    if (propEntries.length > 0) {
      const rendered = propEntries
        .map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v) : String(v)}`)
        .join(", ");
      parts.push(`props: ${rendered}`);
    }

    return parts.join(" | ");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPolling();
  }

  reset(): void {
    this.stopPolling();
    this.localSelectedNodeId = null;
    this.filterQuery = "";
    this.snapshot = buildSceneInspectSnapshot(null, { capturedAtMs: this.nowFn() });
  }

  private computeSnapshot(): SceneInspectSnapshot {
    const projection = this.opts.getProjection();
    const engineId = this.opts.getEngineId?.();
    const bridgeMode = this.opts.getBridgeMode?.();
    const fallbackFps = this.opts.getFallbackFps?.();
    const snap = buildSceneInspectSnapshot(projection, {
      ...(engineId !== undefined ? { engineId } : {}),
      ...(bridgeMode !== undefined ? { bridgeMode } : {}),
      ...(fallbackFps !== undefined ? { fallbackFps } : {}),
      capturedAtMs: this.nowFn(),
    });

    if (snap.error) {
      return snap;
    }

    if (snap.selectedNodeId !== null) {
      this.localSelectedNodeId = snap.selectedNodeId;
      return snap;
    }

    if (this.localSelectedNodeId !== null) {
      const stillPresent = snap.nodes.some((n) => n.objectId === this.localSelectedNodeId);
      if (stillPresent) {
        const selectedId = this.localSelectedNodeId;
        return {
          ...snap,
          selectedNodeId: selectedId,
          nodes: snap.nodes.map((n) => ({ ...n, selected: n.objectId === selectedId })),
        };
      }
      this.localSelectedNodeId = null;
    }

    return snap;
  }
}
