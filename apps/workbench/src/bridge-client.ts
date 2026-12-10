import { StagePatchAckSchema } from "@pressmake/protocol";
import {
  isOnTuningStepGrid,
  type EditCommandApplyPolicy,
  type EditPatchValue,
  type StagePatchAck,
  type TuningParamSpec,
} from "@pressmake/protocol";
import type {
  ProjectedStageObject,
  StageProfilerHealth,
  StageProfilerSample,
  StageProjectionPerf,
  StageProjectionSnapshot,
} from "./types.js";
import {
  MAX_INSPECT_ID_LENGTH,
  MAX_INSPECT_KIND_LENGTH,
  MAX_INSPECT_LABEL_LENGTH,
  MAX_INSPECT_OBJECTS,
  parseExtendedProjectedFields,
  parseStageObjectId,
} from "./scene-inspector.js";
import { isComposerImeActive } from "./workshop-helpers.js";

export type BridgeMode = "disconnected" | "connecting" | "connected" | "legacy";

export interface NormalizedStagePoint {
  normX: number;
  normY: number;
  inside: boolean;
}

/**
 * Pure DPI-independent coordinate mapper from CSS pointer coordinates onto `[0..1]` stage space.
 */
export function clientPointToNormalizedStageCoords(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
): NormalizedStagePoint {
  if (
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY)
  ) {
    return { normX: -1, normY: -1, inside: false };
  }
  const normX = (clientX - rect.left) / rect.width;
  const normY = (clientY - rect.top) / rect.height;
  const inside = normX >= 0 && normX <= 1 && normY >= 0 && normY <= 1;
  return {
    normX: Math.max(0, Math.min(1, normX)),
    normY: Math.max(0, Math.min(1, normY)),
    inside,
  };
}

/**
 * Guard helper for IME (Chinese / Japanese / Korean) Enter-key handling.
 */
export function shouldSubmitComposerKeydown(ev: {
  key: string;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  imeComposingState: boolean;
}): boolean {
  if (ev.key !== "Enter" || ev.shiftKey) return false;
  return !isComposerImeActive(ev);
}

function parseTuningRecord(
  raw: unknown,
  specs: ReadonlyMap<string, TuningParamSpec> | undefined,
  checkStep: boolean,
): Record<string, number | boolean> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const prototype = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const out: Record<string, number | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key.trim() || key === "__proto__" || key === "constructor" || key === "prototype") return undefined;
    if (typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value))) return undefined;
    const spec = specs?.get(key);
    if (specs && !spec) return undefined;
    if (spec?.type === "boolean" && typeof value !== "boolean") return undefined;
    if (spec?.type === "number" && (
      typeof value !== "number" || value < spec.min || value > spec.max ||
      (checkStep && !isOnTuningStepGrid(value, spec.min, spec.max, spec.step))
    )) return undefined;
    out[key] = value;
  }
  return out;
}

function isNormalizedCoordinate(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

const GAME_PHASES = new Set(["menu", "playing", "upgrade", "cleared", "failed"]);

export interface BridgeProjectedStageObject extends ProjectedStageObject {
  readonly zIndex?: number;
  readonly depth?: number;
  readonly pickable?: boolean;
}

export interface BridgeStageProjectionSnapshot extends StageProjectionSnapshot {
  readonly objectListIncomplete?: true;
  objects: BridgeProjectedStageObject[];
}

export interface BridgePointEditFrame {
  readonly frame: BridgeStageProjectionSnapshot;
  // Older previews return the frame alone and use the existing tick-qualified pick.
  readonly hit?: BridgeProjectedStageObject | null;
}

export function hasCompleteStageObjectList(projection: BridgeStageProjectionSnapshot): boolean {
  if (projection.objectListIncomplete) return false;
  const seen = new Set<string>();
  for (const object of projection.objects) {
    const id = object.objectId.trim();
    if (!id || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

export function parseProjectedStageObject(raw: unknown): BridgeProjectedStageObject | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const objectId = parseStageObjectId(o.objectId);
  if (!objectId) return null;
  if (typeof o.label !== "string" || typeof o.kind !== "string") return null;
  let screenBounds: { x: number; y: number; w: number; h: number } | undefined;
  if (o.screenBounds !== undefined) {
    if (!o.screenBounds || typeof o.screenBounds !== "object" || Array.isArray(o.screenBounds)) {
      return null;
    }
    const b = o.screenBounds as Record<string, unknown>;
    if (
      typeof b.x !== "number" ||
      typeof b.y !== "number" ||
      typeof b.w !== "number" ||
      typeof b.h !== "number" ||
      !Number.isFinite(b.x) ||
      !Number.isFinite(b.y) ||
      !Number.isFinite(b.w) ||
      !Number.isFinite(b.h) ||
      b.x < 0 ||
      b.x > 1 ||
      b.y < 0 ||
      b.y > 1 ||
      b.w <= 0 ||
      b.w > 1 ||
      b.h <= 0 ||
      b.h > 1
    ) {
      return null;
    }
    screenBounds = { x: b.x, y: b.y, w: b.w, h: b.h };
  }
  return {
    ...(typeof o.sceneId === "string" ? { sceneId: o.sceneId.slice(0, MAX_INSPECT_ID_LENGTH) } : {}),
    objectId,
    label: o.label.slice(0, MAX_INSPECT_LABEL_LENGTH),
    kind: o.kind.slice(0, MAX_INSPECT_KIND_LENGTH),
    ...(screenBounds ? { screenBounds } : {}),
    ...(typeof o.zIndex === "number" && Number.isFinite(o.zIndex) ? { zIndex: o.zIndex } : {}),
    ...(typeof o.depth === "number" && Number.isFinite(o.depth) ? { depth: o.depth } : {}),
    ...(typeof o.pickable === "boolean" ? { pickable: o.pickable } : {}),
    ...parseExtendedProjectedFields(o),
  };
}

export function parseStageProjectionSnapshot(raw: unknown): BridgeStageProjectionSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (
    m.protocolVersion !== 1 ||
    typeof m.sceneId !== "string" ||
    typeof m.seed !== "number" ||
    !Number.isSafeInteger(m.seed) ||
    typeof m.phase !== "string" ||
    typeof m.tick !== "number" ||
    !Number.isFinite(m.tick) ||
    typeof m.score !== "number" ||
    !Number.isFinite(m.score) ||
    typeof m.ringsPassed !== "number" ||
    !Number.isFinite(m.ringsPassed) ||
    typeof m.totalRings !== "number" ||
    !Number.isFinite(m.totalRings) ||
    typeof m.hull !== "number" ||
    !Number.isFinite(m.hull) ||
    typeof m.maxHull !== "number" ||
    !Number.isFinite(m.maxHull) ||
    typeof m.boostCharge !== "number" ||
    !Number.isFinite(m.boostCharge) ||
    !Array.isArray(m.objects)
  ) {
    return null;
  }
  const vp = m.viewport as Record<string, unknown> | undefined;
  if (
    !vp ||
    typeof vp !== "object" ||
    typeof vp.cssWidth !== "number" ||
    !Number.isFinite(vp.cssWidth) ||
    typeof vp.cssHeight !== "number" ||
    !Number.isFinite(vp.cssHeight) ||
    typeof vp.dpr !== "number" ||
    !Number.isFinite(vp.dpr)
  ) {
    return null;
  }
  const objects: BridgeProjectedStageObject[] = [];
  const seen = new Set<string>();
  let objectListIncomplete = m.objects.length > MAX_INSPECT_OBJECTS;
  for (const item of m.objects.slice(0, MAX_INSPECT_OBJECTS)) {
    const parsed = parseProjectedStageObject(item);
    const id = parsed?.objectId.trim();
    if (!parsed || !id || seen.has(id)) {
      // Keep the bounded inspector view usable and tell edit consumers that
      // omitted rows can hide a conflicting identity or an occluding object.
      objectListIncomplete = true;
      continue;
    }
    seen.add(id);
    objects.push(parsed);
  }
  const appliedRevision =
    typeof m.appliedRevision === "number" &&
    Number.isSafeInteger(m.appliedRevision) &&
    m.appliedRevision >= 0
      ? m.appliedRevision
      : undefined;
  const perf = parseStageProjectionPerf(m.perf);
  const rect = vp.contentRect as Record<string, unknown> | undefined;
  const contentRect = rect && typeof rect.x === "number" && Number.isFinite(rect.x) &&
    typeof rect.y === "number" && Number.isFinite(rect.y) && typeof rect.width === "number" &&
    typeof rect.height === "number" && rect.width > 1 && rect.width <= 8192 && rect.height > 1 && rect.height <= 8192
    ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : undefined;
  return {
    sceneId: m.sceneId.slice(0, MAX_INSPECT_ID_LENGTH),
    seed: m.seed,
    phase: m.phase.slice(0, MAX_INSPECT_KIND_LENGTH),
    tick: m.tick,
    score: m.score,
    ringsPassed: m.ringsPassed,
    totalRings: m.totalRings,
    hull: m.hull,
    maxHull: m.maxHull,
    boostCharge: m.boostCharge,
    selectedObjectId: parseStageObjectId(m.selectedObjectId) ?? null,
    ...(appliedRevision !== undefined ? { appliedRevision } : {}),
    viewport: { cssWidth: vp.cssWidth, cssHeight: vp.cssHeight, dpr: vp.dpr, ...(contentRect ? { contentRect } : {}) },
    objects,
    ...(objectListIncomplete ? { objectListIncomplete: true } : {}),
    ...(perf ? { perf } : {}),
  };
}

const MAX_PERF_FPS = 1000;
const MAX_PERF_FRAME_TIME_MS = 10_000;
const MAX_PERF_HEAP_USED_MB = 65_536;
const MAX_ESTIMATE_DT_MS = 10_000;
const MAX_EMA_DT_MS = 2000;
const MAX_STALL_HOLD_MS = 1500;

function parsePositiveBoundedNumber(raw: unknown, max: number): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw > max) return undefined;
  return raw;
}

function parseStageProjectionPerf(raw: unknown): StageProjectionPerf | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const p = raw as Record<string, unknown>;
  const fps = parsePositiveBoundedNumber(p.fps, MAX_PERF_FPS);
  const frameTimeMs = parsePositiveBoundedNumber(p.frameTimeMs, MAX_PERF_FRAME_TIME_MS);
  const heapUsedMb = parsePositiveBoundedNumber(p.heapUsedMb, MAX_PERF_HEAP_USED_MB);
  if (fps === undefined && frameTimeMs === undefined && heapUsedMb === undefined) return undefined;
  return {
    ...(fps !== undefined ? { fps } : {}),
    ...(frameTimeMs !== undefined ? { frameTimeMs } : {}),
    ...(heapUsedMb !== undefined ? { heapUsedMb } : {}),
  };
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

export function classifyStageProfilerHealth(fps: number | null): StageProfilerHealth {
  if (fps === null || !Number.isFinite(fps) || fps <= 0) return "unknown";
  if (fps >= 50) return "good";
  if (fps >= 30) return "warn";
  return "bad";
}

/**
 * Pure rolling stage profiler helper.
 * Prefers game-reported `perf.fps` / `perf.frameTimeMs` / `perf.heapUsedMb` when present,
 * and falls back to smoothed tick-rate estimation for games that omit `perf`.
 */
export function computeStageProfilerSample(
  prev: StageProfilerSample | null,
  next: StageProjectionSnapshot,
  nowMs: number,
): StageProfilerSample {
  const safeNow = Number.isFinite(nowMs) ? nowMs : (prev?.timestampMs ?? 0);
  const perf = next.perf;
  const reportedFps = parsePositiveBoundedNumber(perf?.fps, MAX_PERF_FPS);
  const reportedFrameTimeMs = parsePositiveBoundedNumber(perf?.frameTimeMs, MAX_PERF_FRAME_TIME_MS);
  const heapUsedMb =
    parsePositiveBoundedNumber(perf?.heapUsedMb, MAX_PERF_HEAP_USED_MB) !== undefined
      ? roundOneDecimal(perf!.heapUsedMb!)
      : null;

  const sameScenario = prev && prev.sceneId === next.sceneId && prev.seed === next.seed;
  if (sameScenario && next.tick === prev.tick) {
    const ageMs = safeNow - prev.timestampMs;
    return ageMs >= MAX_STALL_HOLD_MS
      ? { ...prev, fps: null, frameTimeMs: null, heapUsedMb: null, source: "none", health: "unknown" }
      : prev;
  }

  if (reportedFps !== undefined || reportedFrameTimeMs !== undefined) {
    const fps = roundOneDecimal(
      reportedFps !== undefined ? reportedFps : Math.min(MAX_PERF_FPS, 1000 / reportedFrameTimeMs!),
    );
    const frameTimeMs = roundOneDecimal(
      reportedFrameTimeMs !== undefined ? reportedFrameTimeMs : Math.min(MAX_PERF_FRAME_TIME_MS, 1000 / fps),
    );
    return {
      timestampMs: safeNow,
      tick: next.tick,
      sceneId: next.sceneId,
      seed: next.seed,
      fps,
      frameTimeMs,
      heapUsedMb,
      source: "perf",
      health: classifyStageProfilerHealth(fps),
    };
  }

  let fps: number | null = null;
  let frameTimeMs: number | null = null;
  let source: "perf" | "estimated" | "none" = "none";

  if (
    sameScenario &&
    Number.isFinite(nowMs) &&
    Number.isFinite(prev.timestampMs)
  ) {
    const dtMs = safeNow - prev.timestampMs;
    const dtTicks = next.tick - prev.tick;
    if (dtMs > 0 && dtMs <= MAX_ESTIMATE_DT_MS && dtTicks > 0) {
      const rawFps = Math.max(0.1, Math.min(240, (dtTicks * 1000) / dtMs));
      const smoothed =
        prev.fps !== null && prev.source === "estimated" && dtMs <= MAX_EMA_DT_MS
          ? prev.fps * 0.65 + rawFps * 0.35
          : rawFps;
      fps = roundOneDecimal(smoothed);
      frameTimeMs = roundOneDecimal(Math.min(MAX_PERF_FRAME_TIME_MS, 1000 / smoothed));
      source = "estimated";
    }
  }

  return {
    timestampMs: safeNow,
    tick: next.tick,
    sceneId: next.sceneId,
    seed: next.seed,
    fps,
    frameTimeMs,
    heapUsedMb,
    source,
    health: classifyStageProfilerHealth(fps),
  };
}

interface PendingRpc {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface BridgeConnectResult {
  mode: "connected" | "legacy" | "superseded";
  tuning?: Record<string, number | boolean>;
  sceneId?: string;
  seed?: number;
  phase?: string;
}

export type PointEditFrameIdentity = Pick<StageProjectionSnapshot, "sceneId" | "seed" | "tick" | "phase" | "appliedRevision">;

export function matchesPointEditFrame(left: Partial<PointEditFrameIdentity> | null, expected: PointEditFrameIdentity): boolean {
  return Boolean(left && left.sceneId === expected.sceneId && left.seed === expected.seed &&
    left.tick === expected.tick && left.phase === expected.phase && left.appliedRevision === expected.appliedRevision);
}

/**
 * Typed Workbench-side `MessageChannel` + Nonce client with strict generation fencing.
 * Stale/timed-out handshake attempts NEVER disconnect or overwrite a newer connection!
 */
export class PreviewBridgeClient {
  private port: MessagePort | null = null;
  private mode: BridgeMode = "disconnected";
  private lastProjection: BridgeStageProjectionSnapshot | null = null;
  private objectListIncomplete = false;
  private supportsPointEditFrame = false;
  private supportsPatchProjection = false;
  private pending = new Map<string, PendingRpc>();
  private reqCounter = 0;
  private connectSeq = 0;
  private cancelConnectWait: (() => void) | undefined;
  private tuningSpecs: ReadonlyMap<string, TuningParamSpec> | undefined;
  private onProjectionListeners = new Set<(snap: StageProjectionSnapshot) => void>();
  private onModeListeners = new Set<(mode: BridgeMode) => void>();

  getMode(): BridgeMode {
    return this.mode;
  }

  getLastProjection(): BridgeStageProjectionSnapshot | null {
    return this.lastProjection;
  }

  hasIncompleteObjectList(): boolean {
    return this.objectListIncomplete;
  }

  onProjection(listener: (snap: StageProjectionSnapshot) => void): () => void {
    this.onProjectionListeners.add(listener);
    return () => this.onProjectionListeners.delete(listener);
  }

  onModeChange(listener: (mode: BridgeMode) => void): () => void {
    this.onModeListeners.add(listener);
    return () => this.onModeListeners.delete(listener);
  }

  private setMode(next: BridgeMode): void {
    if (this.mode === next) return;
    this.mode = next;
    for (const listener of this.onModeListeners) {
      listener(next);
    }
  }

  async connect(params: {
    targetWindow: Window;
    targetOrigin: string;
    nonce: string;
    tuningSpecs?: readonly TuningParamSpec[];
    timeoutMs?: number;
    maxAttempts?: number;
  }): Promise<BridgeConnectResult> {
    const mySeq = ++this.connectSeq;
    this.clearActivePort();
    this.tuningSpecs = params.tuningSpecs && new Map(params.tuningSpecs.map((spec) => [spec.key, spec]));
    this.setMode("connecting");

    const timeoutMs = params.timeoutMs ?? 3500;
    const maxAttempts = params.maxAttempts ?? 16;
    const attemptIntervalMs = Math.max(80, Math.floor(timeoutMs / maxAttempts));

    const startTime = Date.now();
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (mySeq !== this.connectSeq) return { mode: "superseded" };
      if (Date.now() - startTime >= timeoutMs) break;

      const result = await this.trySingleHandshake(
        mySeq,
        params.targetWindow,
        params.targetOrigin,
        params.nonce,
        Math.min(attemptIntervalMs + 160, timeoutMs),
      );
      if (mySeq !== this.connectSeq) return { mode: "superseded" };
      if (result) {
        this.setMode("connected");
        return result;
      }
      await new Promise<void>((resolve) => {
        const finish = () => {
          if (this.cancelConnectWait !== finish) return;
          clearTimeout(timer);
          this.cancelConnectWait = undefined;
          resolve();
        };
        const timer = setTimeout(finish, attemptIntervalMs);
        this.cancelConnectWait = finish;
      });
    }

    if (mySeq !== this.connectSeq) return { mode: "superseded" };
    // Legacy Stage 1 artifact (no `previewBridge.ts`) or bridge disabled — degrade cleanly!
    this.clearActivePort();
    this.setMode("legacy");
    return { mode: "legacy" };
  }

  private trySingleHandshake(
    mySeq: number,
    targetWindow: Window,
    targetOrigin: string,
    nonce: string,
    waitMs: number,
  ): Promise<BridgeConnectResult | null> {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      let settled = false;
      const closeChannel = () => {
        try {
          channel.port1.onmessage = null;
          channel.port1.close();
        } catch {
          // ignore
        }
      };
      const finish = (result: BridgeConnectResult | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.cancelConnectWait = undefined;
        if (!result) closeChannel();
        resolve(result);
      };
      const cancel = () => finish(null);
      const timer = setTimeout(cancel, waitMs);
      this.cancelConnectWait = cancel;

      channel.port1.onmessage = (ev: MessageEvent) => {
        if (mySeq !== this.connectSeq) {
          cancel();
          return;
        }
        const msg = ev.data as Record<string, unknown> | null;
        if (!msg || typeof msg !== "object") return;
        if (!settled && msg.type === "pm:bridge:ready") {
          if (msg.protocolVersion !== 1 || msg.nonce !== nonce) {
            return;
          }
          this.port = channel.port1;
          this.supportsPointEditFrame = msg.pointEditFrame === true;
          this.supportsPatchProjection = this.supportsPointEditFrame && msg.patchProjection === true;
          channel.port1.onmessage = (portEv: MessageEvent) => {
            if (mySeq !== this.connectSeq) {
              closeChannel();
              return;
            }
            this.handlePortMessage(portEv);
          };
          const tuning = parseTuningRecord(msg.tuning, this.tuningSpecs, true);
          finish({
            mode: "connected",
            ...(tuning ? { tuning } : {}),
            ...(typeof msg.sceneId === "string" ? { sceneId: msg.sceneId } : {}),
            ...(typeof msg.seed === "number" && Number.isSafeInteger(msg.seed)
              ? { seed: msg.seed }
              : {}),
            ...(typeof msg.phase === "string" ? { phase: msg.phase } : {}),
          });
          return;
        }
        if (settled) {
          this.handlePortMessage(ev);
        }
      };

      channel.port1.start();
      try {
        targetWindow.postMessage(
          {
            type: "pm:bridge:connect",
            protocolVersion: 1,
            nonce,
          },
          targetOrigin,
          [channel.port2],
        );
      } catch {
        channel.port2.close();
        cancel();
      }
    });
  }

  private handlePortMessage(ev: MessageEvent): void {
    const msg = ev.data as Record<string, unknown> | null;
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;

    if (msg.type === "pm:bridge:projection") {
      const snap = parseStageProjectionSnapshot(msg);
      this.objectListIncomplete = !snap || snap.objectListIncomplete === true;
      if (!snap) return;
      this.lastProjection = snap;
      for (const listener of this.onProjectionListeners) {
        listener(snap);
      }
      return;
    }

    const reqId = typeof msg.reqId === "string" ? msg.reqId : null;
    if (reqId) {
      const pending = this.pending.get(reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(reqId);
        pending.resolve(msg);
      }
    }
  }

  private callPort(
    payload: Record<string, unknown>,
    timeoutMs = 1500,
  ): Promise<Record<string, unknown> | null> {
    if (!this.port || this.mode !== "connected") return Promise.resolve(null);
    const reqId = `req-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        resolve(null);
      }, timeoutMs);
      this.pending.set(reqId, {
        resolve: (data) => resolve(data),
        reject: () => resolve(null),
        timer,
      });
      try {
        this.port!.postMessage({ ...payload, reqId });
      } catch {
        clearTimeout(timer);
        this.pending.delete(reqId);
        resolve(null);
      }
    });
  }

  async tune(
    patch: Record<string, number | boolean>,
    opts?: { documentRevision?: number; operationId?: string; applyPolicy?: EditCommandApplyPolicy },
  ): Promise<{
    appliedKeys: string[];
    tuning?: Record<string, number | boolean>;
    appliedRevision?: number;
    ack?: StagePatchAck;
  } | null> {
    const checkedPatch = parseTuningRecord(patch, this.tuningSpecs, false);
    if (!checkedPatch) return null;
    const res = await this.callPort({
      type: "pm:bridge:tune",
      patch: checkedPatch,
      ...(opts?.documentRevision !== undefined ? { documentRevision: opts.documentRevision } : {}),
      ...(opts?.operationId ? { operationId: opts.operationId } : {}),
      ...(opts?.applyPolicy ? { applyPolicy: opts.applyPolicy } : {}),
    });
    if (!res || res.type !== "pm:bridge:tuned" || !Array.isArray(res.appliedKeys)) return null;
    const tuning = parseTuningRecord(res.tuning, this.tuningSpecs, true);
    if (!tuning) return null;
    const appliedKeys = new Set<string>();
    for (const key of res.appliedKeys) {
      if (
        typeof key !== "string" || appliedKeys.has(key) ||
        !Object.hasOwn(checkedPatch, key) || !Object.hasOwn(tuning, key) ||
        typeof tuning[key] !== typeof checkedPatch[key]
      ) return null;
      appliedKeys.add(key);
    }
    const parsedAck = StagePatchAckSchema.safeParse(res.ack);
    const ack = parsedAck.success &&
      parsedAck.data.operationId === opts?.operationId &&
      parsedAck.data.appliedRevision === opts?.documentRevision ? parsedAck.data : undefined;
    const appliedRevision = ack?.appliedRevision;
    return {
      appliedKeys: [...appliedKeys],
      tuning,
      ...(appliedRevision !== undefined ? { appliedRevision } : {}),
      ...(ack ? { ack } : {}),
    };
  }

  async patchObject(
    objectId: string,
    patch: Record<string, EditPatchValue>,
    opts?: { documentRevision?: number; operationId?: string; applyPolicy?: EditCommandApplyPolicy; verifyProjection?: boolean },
  ): Promise<{
    ok: boolean;
    objectId: string;
    appliedKeys: string[];
    rejectedKeys: string[];
    props: Record<string, EditPatchValue>;
    appliedRevision: number;
    applyPolicy: EditCommandApplyPolicy;
    ack: StagePatchAck;
    projection?: BridgeStageProjectionSnapshot | null;
    error?: string;
  } | null> {
    if (this.objectListIncomplete || !objectId.trim() || !patch || typeof patch !== "object" || Array.isArray(patch)) return null;
    const verifyProjection = opts?.verifyProjection === true;
    const inlineProjection = verifyProjection && this.supportsPatchProjection;
    const patchRequest = this.callPort({
      type: "pm:bridge:patch_object",
      objectId,
      patch,
      ...(opts?.documentRevision !== undefined ? { documentRevision: opts.documentRevision } : {}),
      ...(opts?.operationId ? { operationId: opts.operationId } : {}),
      ...(opts?.applyPolicy ? { applyPolicy: opts.applyPolicy } : {}),
      ...(inlineProjection ? { verifyProjection: true } : {}),
    }, inlineProjection ? 250 : undefined);
    // Saved previews with the older SDK still prove their actual frame via an
    // ordered read after sending the patch on the same port.
    const frameRequest = verifyProjection && !inlineProjection ? this.readPointEditFrame() : undefined;
    const [res, frame] = await Promise.all([patchRequest, frameRequest]);
    if (this.objectListIncomplete || !res || res.type !== "pm:bridge:object_patched" || typeof res.ok !== "boolean") return null;
    const appliedKeys = Array.isArray(res.appliedKeys)
      ? res.appliedKeys.filter((k): k is string => typeof k === "string")
      : [];
    const rejectedKeys = Array.isArray(res.rejectedKeys)
      ? res.rejectedKeys.filter((k): k is string => typeof k === "string")
      : [];
    const props: Record<string, EditPatchValue> = {};
    if (res.props && typeof res.props === "object" && !Array.isArray(res.props)) {
      for (const [k, v] of Object.entries(res.props as Record<string, unknown>)) {
        if (
          k === "__proto__" ||
          k === "constructor" ||
          k === "prototype"
        ) continue;
        if (
          typeof v === "string" ||
          typeof v === "boolean" ||
          v === null ||
          (typeof v === "number" && Number.isFinite(v))
        ) {
          props[k] = v;
        }
      }
    }
    const parsedAck = StagePatchAckSchema.safeParse(res.ack);
    if (!parsedAck.success || parsedAck.data.operationId !== opts?.operationId ||
        parsedAck.data.appliedRevision !== opts?.documentRevision ||
        parsedAck.data.entityId !== objectId) return null;
    const ack = parsedAck.data;
    const appliedRevision = ack.appliedRevision;
    const applyPolicy = ack.applyPolicy;
    const error = ack.error;
    return {
      ok: res.ok,
      objectId: ack.entityId ?? objectId,
      appliedKeys,
      rejectedKeys,
      props,
      appliedRevision,
      applyPolicy,
      ack,
      ...(verifyProjection ? { projection: inlineProjection ? parseStageProjectionSnapshot(res.projection) : frame ?? null } : {}),
      ...(error ? { error } : {}),
    };
  }

  async pick(normX: number, normY: number, expectedFrame?: PointEditFrameIdentity): Promise<BridgeProjectedStageObject | null> {
    if (!isNormalizedCoordinate(normX) || !isNormalizedCoordinate(normY)) return null;
    if (expectedFrame && (!this.supportsPointEditFrame || this.objectListIncomplete)) return null;
    const res = await this.callPort({
      type: "pm:bridge:pick", normX, normY,
      ...(expectedFrame ? { expectedFrame } : {}),
    }, expectedFrame ? 250 : undefined);
    if (
      !res ||
      res.type !== "pm:bridge:picked" ||
      res.normX !== normX ||
      res.normY !== normY ||
      !("object" in res) ||
      (expectedFrame && !matchesPointEditFrame(res.frame as Partial<PointEditFrameIdentity> | null, expectedFrame))
    ) {
      return null;
    }
    if (res.object === null) return null;
    return parseProjectedStageObject(res.object);
  }

  async readPointEditFrame(): Promise<BridgeStageProjectionSnapshot | null> {
    return (await this.readPointEditFrameWithHit())?.frame ?? null;
  }

  async readPointEditFrameWithHit(point?: { normX: number; normY: number }): Promise<BridgePointEditFrame | null> {
    if (!this.supportsPointEditFrame) return null;
    const generation = this.connectSeq;
    const result = await this.callPort({ type: "pm:bridge:point_edit_frame", ...point }, 250);
    // A missing reply fails this read. Only a received frame can update the
    // Stage object's completeness state used by subsequent edits.
    if (generation !== this.connectSeq || !result) return null;
    const frame = result.type === "pm:bridge:point_edit_frame" ? parseStageProjectionSnapshot(result) : null;
    this.objectListIncomplete = !frame || frame.objectListIncomplete === true;
    if (!frame) return null;
    if (!point || !("pointHit" in result)) return { frame };
    const hit = result.pointHit as { normX?: unknown; normY?: unknown; object?: unknown } | null;
    return {
      frame,
      hit: !this.objectListIncomplete && hit?.normX === point.normX && hit.normY === point.normY
        ? parseProjectedStageObject(hit.object)
        : null,
    };
  }

  async select(objectId: string | null): Promise<string | null> {
    if (objectId !== null && (typeof objectId !== "string" || !objectId.trim())) return null;
    const res = await this.callPort({ type: "pm:bridge:select", objectId });
    if (!res || res.type !== "pm:bridge:selected" || res.selectedObjectId !== objectId) return null;
    return objectId;
  }

  async restart(seed?: number, autoPlay = true): Promise<boolean> {
    if ((seed !== undefined && !Number.isSafeInteger(seed)) || typeof autoPlay !== "boolean") return false;
    const res = await this.callPort({
      type: "pm:bridge:restart",
      ...(seed !== undefined ? { seed } : {}),
      autoPlay,
    });
    return Boolean(
      res &&
        res.type === "pm:bridge:restarted" &&
        typeof res.seed === "number" &&
        Number.isSafeInteger(res.seed) &&
        (seed === undefined || res.seed === seed) &&
        typeof res.sceneId === "string" &&
        res.sceneId.trim().length > 0 &&
        typeof res.phase === "string" &&
        GAME_PHASES.has(res.phase) &&
        typeof res.tick === "number" &&
        Number.isInteger(res.tick) &&
        res.tick >= 0,
    );
  }

  async requestProjection(): Promise<void> {
    if (!this.port || this.mode !== "connected") return;
    try {
      this.port.postMessage({ type: "pm:bridge:request_projection" });
    } catch {
      // ignore
    }
  }

  async teardown(): Promise<void> {
    // Keep current `connectSeq` active while awaiting `pm:bridge:torn_down` so the immediate reply is NOT dropped!
    const mySeq = this.connectSeq;
    if (this.port && this.mode === "connected") {
      await this.callPort({ type: "pm:bridge:teardown" }, 350);
    }
    if (mySeq !== this.connectSeq) return;
    this.connectSeq++;
    this.clearActivePort();
    this.setMode("disconnected");
  }

  disconnectImmediate(): void {
    this.connectSeq++;
    this.clearActivePort();
    this.setMode("disconnected");
  }

  private clearActivePort(): void {
    this.cancelConnectWait?.();
    this.supportsPointEditFrame = false;
    this.supportsPatchProjection = false;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("Bridge disconnected"));
    }
    this.pending.clear();
    if (this.port) {
      try {
        this.port.onmessage = null;
        this.port.close();
      } catch {
        // ignore
      }
      this.port = null;
    }
    this.lastProjection = null;
    this.objectListIncomplete = false;
    this.tuningSpecs = undefined;
  }
}
