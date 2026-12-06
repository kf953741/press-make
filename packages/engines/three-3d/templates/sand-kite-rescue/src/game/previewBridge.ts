import type { LiveArtRecipeDescriptor, LiveArtRecipePatchResponse } from "@pressmake/three-runtime/live-art-recipe";
import type { SandKiteRescueSim, SandKiteTuning, ObjectRef } from "./sim.js";

export const TRUSTED_WORKBENCH_ORIGIN = "pressmake://workbench" as const;

export interface TuningSpecLike {
  key: string;
  type: "number" | "boolean";
  min?: number;
  max?: number;
  step?: number;
}

interface BridgeHandshakeMeta {
  protocolVersion: 1;
  nonce: string;
  parentOrigin: string;
}

export interface BridgeControllerDeps {
  sim: SandKiteRescueSim;
  applyTuningPatch?: (patch: Partial<SandKiteTuning>) => SandKiteTuning;
  specs: readonly TuningSpecLike[];
  isReady?: () => boolean;
  projectObjects: () => ReadonlyArray<ObjectRef | LiveArtRecipeDescriptor>;
  applyObjectPatch?: (
    objectId: string,
    patch: Readonly<Record<string, unknown>>,
    meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
  ) => LiveArtRecipePatchResponse | null;
  pickAtNormalized?: (normX: number, normY: number) => ObjectRef | null;
  setSelectedObjectId: (objectId: string | null) => void;
  clearInputs: () => void;
  suspendAudio: () => void;
  restartRun: (seed?: number, autoPlay?: boolean) => void;
}

const PROJECTION_INTERVAL_MS = 80;
const PICK_HIT_PADDING = 0.018;

function isLocalPreviewBridgeHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}

function snapToStepGrid(
  value: number,
  min: number | undefined,
  max: number | undefined,
  step: number | undefined,
): number {
  let clamped = value;
  if (typeof min === "number") clamped = Math.max(min, clamped);
  if (typeof max === "number") clamped = Math.min(max, clamped);
  if (typeof step === "number" && Number.isFinite(step) && step > 0) {
    const origin = typeof min === "number" ? min : 0;
    const steps = Math.round((clamped - origin) / step);
    clamped = Number((origin + steps * step).toFixed(6));
    if (typeof min === "number") clamped = Math.max(min, clamped);
    if (typeof max === "number") clamped = Math.min(max, clamped);
  }
  return clamped;
}

function sanitizeWhitelistedTuningPatch(
  rawPatch: unknown,
  specs: readonly TuningSpecLike[],
): Partial<SandKiteTuning> {
  if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) return {};
  const specByKey = new Map(specs.map((s) => [s.key, s]));
  const out: Record<string, number | boolean> = {};
  for (const [key, value] of Object.entries(rawPatch as Record<string, unknown>)) {
    const spec = specByKey.get(key);
    if (!spec) continue;
    if (spec.type === "boolean") {
      if (typeof value === "boolean") out[key] = value;
    } else if (spec.type === "number" && typeof value === "number" && Number.isFinite(value)) {
      out[key] = snapToStepGrid(value, spec.min, spec.max, spec.step);
    }
  }
  return out as Partial<SandKiteTuning>;
}

function hitTestProjectedObjects(
  objects: ReadonlyArray<ObjectRef | LiveArtRecipeDescriptor>,
  normX: number,
  normY: number,
): ObjectRef | null {
  if (!Number.isFinite(normX) || !Number.isFinite(normY)) return null;
  if (normX < 0 || normX > 1 || normY < 0 || normY > 1) return null;
  const candidates: Array<{ obj: ObjectRef; exact: boolean; area: number; distSq: number }> = [];
  for (const raw of objects) {
    if (!("screenBounds" in raw)) continue;
    const obj = raw as ObjectRef;
    const b = obj.screenBounds;
    if (!b || b.w <= 0 || b.h <= 0) continue;
    const exact = normX >= b.x && normX <= b.x + b.w && normY >= b.y && normY <= b.y + b.h;
    const padded =
      exact ||
      (normX >= b.x - PICK_HIT_PADDING &&
        normX <= b.x + b.w + PICK_HIT_PADDING &&
        normY >= b.y - PICK_HIT_PADDING &&
        normY <= b.y + b.h + PICK_HIT_PADDING);
    if (!padded) continue;
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    candidates.push({ obj, exact, area: b.w * b.h, distSq: (normX - cx) ** 2 + (normY - cy) ** 2 });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (a.obj.kind === "player" && b.obj.kind !== "player") return -1;
    if (b.obj.kind === "player" && a.obj.kind !== "player") return 1;
    if (Math.abs(a.area - b.area) > 1e-6) return a.area - b.area;
    return a.distSq - b.distSq;
  });
  return candidates[0]!.obj;
}

export function initDormantPreviewBridge(deps: BridgeControllerDeps): () => void {
  if (typeof window === "undefined") return () => {};
  const isFramed = Boolean(window.parent && window.parent !== window);
  const query = new URLSearchParams(window.location.search);
  if (!isFramed || !isLocalPreviewBridgeHost(window.location.hostname) || query.get("pm_bridge") !== "1") {
    return () => {};
  }

  let disposed = false;
  let activePort: MessagePort | null = null;
  let projTimer: number | null = null;
  let meta: BridgeHandshakeMeta | null = null;
  let selectedObjectId: string | null = null;

  const stopPort = () => {
    if (projTimer !== null) {
      window.clearInterval(projTimer);
      projTimer = null;
    }
    if (activePort) {
      activePort.onmessage = null;
      activePort.close();
      activePort = null;
    }
  };

  const cleanup = () => {
    disposed = true;
    window.removeEventListener("message", onWindowMessage);
    deps.setSelectedObjectId(null);
    stopPort();
  };

  const pushProjection = () => {
    if (!activePort || disposed) return;
    if (deps.isReady && !deps.isReady()) return;
    const s = deps.sim;
    activePort.postMessage({
      type: "pm:bridge:projection",
      protocolVersion: 1,
      phase: s.phase,
      tick: s.state.tick,
      seed: s.seed,
      sceneId: s.sceneId,
      score: s.score,
      ringsPassed: s.rescuedCount,
      totalRings: s.travelers.length,
      hull: s.hull,
      maxHull: s.maxHull,
      boostCharge: s.state.fuel,
      selectedObjectId,
      viewport: {
        cssWidth: window.innerWidth,
        cssHeight: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
      },
      objects: deps.projectObjects(),
    });
  };

  const handlePortMessage = (ev: MessageEvent) => {
    if (disposed || !activePort) return;
    const msg = ev.data as Record<string, unknown> | null;
    if (!msg || typeof msg !== "object") return;
    const reqId = typeof msg.reqId === "string" ? msg.reqId : undefined;

    if (msg.type === "pm:bridge:tune") {
      const sanitized = sanitizeWhitelistedTuningPatch(msg.patch, deps.specs);
      const appliedKeys = Object.keys(sanitized);
      if (appliedKeys.length > 0) {
        if (deps.applyTuningPatch) deps.applyTuningPatch(sanitized);
        else deps.sim.applyTuningPatch(sanitized);
      }
      activePort.postMessage({
        type: "pm:bridge:tuned",
        reqId,
        appliedKeys,
        tuning: { ...deps.sim.getTuning() },
      });
      pushProjection();
    } else if (msg.type === "pm:bridge:patch_object") {
      const objectId = typeof msg.objectId === "string" ? msg.objectId : "";
      const documentRevision =
        typeof msg.documentRevision === "number" && Number.isSafeInteger(msg.documentRevision) && msg.documentRevision >= 0
          ? msg.documentRevision
          : undefined;
      const operationId = typeof msg.operationId === "string" && msg.operationId.trim() ? msg.operationId.trim() : undefined;
      const applyPolicy = msg.applyPolicy === "next_restart" ? "next_restart" : "live";
      const patched = deps.applyObjectPatch?.(objectId, (msg.patch ?? {}) as Record<string, unknown>, {
        ...(documentRevision !== undefined ? { documentRevision } : {}),
        ...(operationId ? { operationId } : {}),
        applyPolicy,
      });
      if (patched) {
        activePort.postMessage({
          type: "pm:bridge:object_patched",
          ...(reqId ? { reqId } : {}),
          ok: patched.ok,
          objectId: patched.objectId,
          appliedKeys: patched.appliedKeys,
          rejectedKeys: patched.rejectedKeys,
          props: patched.props,
          appliedRevision: patched.appliedRevision,
          applyPolicy: patched.applyPolicy,
          ...(patched.operationId ? { operationId: patched.operationId } : {}),
          ...(patched.error ? { error: patched.error } : {}),
          ack: patched.ack,
        });
      } else {
        const error = `Unknown editable object "${objectId}"`;
        activePort.postMessage({
          type: "pm:bridge:object_patched",
          ...(reqId ? { reqId } : {}),
          ok: false,
          objectId,
          appliedKeys: [],
          rejectedKeys: Object.keys((msg.patch ?? {}) as Record<string, unknown>),
          props: {},
          appliedRevision: documentRevision ?? 0,
          applyPolicy,
          ...(operationId ? { operationId } : {}),
          error,
          ack: {
            ok: false,
            ...(operationId ? { operationId } : {}),
            appliedRevision: documentRevision ?? 0,
            entityId: objectId || "unknown",
            appliedProps: {},
            applyPolicy,
            error,
          },
        });
      }
      pushProjection();
    } else if (msg.type === "pm:bridge:pick") {
      const normX = typeof msg.normX === "number" ? msg.normX : Number.NaN;
      const normY = typeof msg.normY === "number" ? msg.normY : Number.NaN;
      const objects = deps.projectObjects();
      const hit = deps.pickAtNormalized?.(normX, normY) ?? hitTestProjectedObjects(objects, normX, normY);
      selectedObjectId = hit?.objectId ?? null;
      deps.setSelectedObjectId(selectedObjectId);
      activePort.postMessage({
        type: "pm:bridge:picked",
        reqId,
        normX,
        normY,
        object: hit,
      });
      pushProjection();
    } else if (msg.type === "pm:bridge:select") {
      selectedObjectId = typeof msg.objectId === "string" ? msg.objectId : null;
      deps.setSelectedObjectId(selectedObjectId);
      activePort.postMessage({ type: "pm:bridge:selected", reqId, selectedObjectId });
      pushProjection();
    } else if (msg.type === "pm:bridge:restart") {
      deps.clearInputs();
      deps.suspendAudio();
      selectedObjectId = null;
      deps.setSelectedObjectId(null);
      const seed = typeof msg.seed === "number" && Number.isSafeInteger(msg.seed) ? msg.seed : undefined;
      const autoPlay = typeof msg.autoPlay === "boolean" ? msg.autoPlay : true;
      deps.restartRun(seed, autoPlay);
      const s = deps.sim;
      activePort.postMessage({
        type: "pm:bridge:restarted",
        reqId,
        seed: s.seed,
        sceneId: s.sceneId,
        phase: s.phase,
        tick: s.state.tick,
      });
      pushProjection();
    } else if (msg.type === "pm:bridge:request_projection") {
      pushProjection();
    } else if (msg.type === "pm:bridge:teardown") {
      deps.clearInputs();
      deps.suspendAudio();
      activePort.postMessage({ type: "pm:bridge:torn_down", reqId });
      cleanup();
    }
  };

  const onWindowMessage = (ev: MessageEvent) => {
    if (disposed || !meta) return;
    const payload = ev.data as Record<string, unknown> | null;
    if (
      ev.source !== window.parent ||
      meta.parentOrigin !== TRUSTED_WORKBENCH_ORIGIN ||
      ev.origin !== meta.parentOrigin ||
      ev.ports.length !== 1 ||
      !payload ||
      payload.type !== "pm:bridge:connect" ||
      payload.protocolVersion !== 1 ||
      payload.nonce !== meta.nonce
    ) {
      return;
    }
    stopPort();
    const port = ev.ports[0]!;
    activePort = port;
    port.onmessage = handlePortMessage;
    port.start();
    port.postMessage({
      type: "pm:bridge:ready",
      protocolVersion: 1,
      nonce: meta.nonce,
      sceneId: deps.sim.sceneId,
      seed: deps.sim.seed,
      phase: deps.sim.phase,
      tuning: { ...deps.sim.getTuning() },
    });
    pushProjection();
    projTimer = window.setInterval(pushProjection, PROJECTION_INTERVAL_MS);
  };

  window.addEventListener("message", onWindowMessage);

  void (async () => {
    try {
      const res = await fetch("./__pm_bridge_nonce", { credentials: "omit", cache: "no-store" });
      if (!res.ok || disposed) return;
      const body = (await res.json()) as Partial<BridgeHandshakeMeta>;
      if (
        body.protocolVersion !== 1 ||
        typeof body.nonce !== "string" ||
        body.nonce.length < 16 ||
        body.parentOrigin !== TRUSTED_WORKBENCH_ORIGIN
      ) {
        return;
      }
      if (disposed) return;
      meta = { protocolVersion: 1, nonce: body.nonce, parentOrigin: body.parentOrigin };
      window.parent.postMessage({ type: "pm:bridge:available", protocolVersion: 1 }, meta.parentOrigin);
    } catch {
      // Dormant when nonce endpoint is absent
    }
  })();

  return cleanup;
}
