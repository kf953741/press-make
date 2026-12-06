import type { LiveArtRecipePatchResponse } from "@pressmake/three-runtime/live-art-recipe";
import type { ProjectedObject } from "./threeScene.js";
import { TOTAL_TARGET_KILLS, type VoxelArenaSim, type VoxelTuningValues } from "./sim.js";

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
  sim: VoxelArenaSim;
  specs: readonly TuningSpecLike[];
  isReady?: () => boolean;
  projectObjects: () => ProjectedObject[];
  applyObjectPatch?: (
    objectId: string,
    patch: Readonly<Record<string, unknown>>,
    meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
  ) => LiveArtRecipePatchResponse | null;
  pickAtNormalized: (normX: number, normY: number) => ProjectedObject | null;
  setSelectedObjectId: (objectId: string | null) => void;
  clearInputs: () => void;
  suspendAudio: () => void;
  restartRun: (seed?: number, autoPlay?: boolean) => void;
}

const PROJECTION_INTERVAL_MS = 80;

function isLocalPreviewBridgeHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}

function snapToStepGrid(value: number, min: number | undefined, max: number | undefined, step: number | undefined): number {
  let clamped = value;
  if (typeof min === "number") clamped = Math.max(min, clamped);
  if (typeof max === "number") clamped = Math.min(max, clamped);
  if (typeof step === "number" && Number.isFinite(step) && step > 0) {
    const origin = typeof min === "number" ? min : 0;
    clamped = Number((origin + Math.round((clamped - origin) / step) * step).toFixed(6));
    if (typeof min === "number") clamped = Math.max(min, clamped);
    if (typeof max === "number") clamped = Math.min(max, clamped);
  }
  return clamped;
}

function sanitizeWhitelistedTuningPatch(
  rawPatch: unknown,
  specs: readonly TuningSpecLike[],
): Partial<VoxelTuningValues> {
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
  return out as Partial<VoxelTuningValues>;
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
  let readyTimer: number | undefined;
  let projectionTimer: number | undefined;
  let selectedObjectId: string | null = null;
  let lastSentKey = "";
  let messageListener: ((ev: MessageEvent) => void) | null = null;

  const stopPort = () => {
    if (readyTimer !== undefined) { window.clearTimeout(readyTimer); readyTimer = undefined; }
    if (projectionTimer !== undefined) { window.clearInterval(projectionTimer); projectionTimer = undefined; }
    if (activePort) {
      try { activePort.onmessage = null; activePort.close(); } catch {}
      activePort = null;
    }
  };

  const cleanup = () => {
    disposed = true;
    if (messageListener) { window.removeEventListener("message", messageListener); messageListener = null; }
    stopPort();
    deps.setSelectedObjectId(null);
  };

  const emitProjection = (force = false) => {
    if (!activePort || disposed) return;
    const s = deps.sim.state;
    const objects = deps.projectObjects();
    const viewport = { cssWidth: window.innerWidth, cssHeight: window.innerHeight, dpr: window.devicePixelRatio || 1 };
    const artProp = objects.find((o) => o.objectId === "world-art-recipe")?.props?.artRecipeId ?? "";
    const key = [s.phase, s.tick, s.score, s.kills, s.coreHp, selectedObjectId,
      artProp, objects.length, viewport.cssWidth, viewport.cssHeight, viewport.dpr].join(":");
    if (!force && key === lastSentKey) return;
    lastSentKey = key;
    activePort.postMessage({
      type: "pm:bridge:projection",
      protocolVersion: 1,
      sceneId: s.sceneId,
      seed: s.seed,
      phase: s.phase,
      tick: s.tick,
      score: s.score,
      ringsPassed: s.kills,
      totalRings: TOTAL_TARGET_KILLS,
      hull: s.coreHp,
      maxHull: s.maxCoreHp,
      boostCharge: Math.round(s.boostCharge * 100) / 100,
      selectedObjectId,
      viewport,
      objects,
    });
  };

  void fetch("./__pm_bridge_nonce", { credentials: "omit", cache: "no-store" })
    .then(async (res) => {
      if (!res.ok || disposed) return;
      const raw = (await res.json()) as Partial<BridgeHandshakeMeta>;
      if (
        raw.protocolVersion !== 1 ||
        typeof raw.nonce !== "string" ||
        raw.nonce.length < 16 ||
        raw.parentOrigin !== TRUSTED_WORKBENCH_ORIGIN
      ) {
        return;
      }
      const meta: BridgeHandshakeMeta = { protocolVersion: 1, nonce: raw.nonce, parentOrigin: raw.parentOrigin };
      if (disposed) return;

      messageListener = (ev: MessageEvent) => {
        if (disposed || ev.source !== window.parent || ev.origin !== meta.parentOrigin || (ev.ports?.length ?? 0) !== 1) return;
        const payload = ev.data as Record<string, unknown> | null;
        if (!payload || payload.type !== "pm:bridge:connect" || payload.protocolVersion !== 1 || payload.nonce !== meta.nonce) return;

        stopPort();
        const port = ev.ports[0]!;
        activePort = port;
        let ready = false;
        port.onmessage = (portEv: MessageEvent) => {
          if (!ready || activePort !== port) return;
          const msg = portEv.data as Record<string, unknown> | null;
          if (!msg || typeof msg !== "object") return;
          const reqId = typeof msg.reqId === "string" ? msg.reqId : undefined;
          if (msg.type === "pm:bridge:tune") {
            const clean = sanitizeWhitelistedTuningPatch(msg.patch, deps.specs);
            const appliedKeys = Object.keys(clean);
            if (appliedKeys.length > 0) deps.sim.applyTuningPatch(clean);
            port.postMessage({ type: "pm:bridge:tuned", ...(reqId ? { reqId } : {}), appliedKeys, tuning: deps.sim.getTuning() });
            return;
          }
          if (msg.type === "pm:bridge:patch_object") {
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
              port.postMessage({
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
              port.postMessage({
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
            emitProjection(true);
            return;
          }
          if (msg.type === "pm:bridge:pick") {
            const normX = typeof msg.normX === "number" ? msg.normX : -1;
            const normY = typeof msg.normY === "number" ? msg.normY : -1;
            const hit = deps.pickAtNormalized(normX, normY);
            selectedObjectId = hit?.objectId ?? null;
            deps.setSelectedObjectId(selectedObjectId);
            port.postMessage({ type: "pm:bridge:picked", ...(reqId ? { reqId } : {}), normX, normY, object: hit });
            emitProjection(true);
            return;
          }
          if (msg.type === "pm:bridge:select") {
            selectedObjectId = typeof msg.objectId === "string" ? msg.objectId : null;
            deps.setSelectedObjectId(selectedObjectId);
            port.postMessage({ type: "pm:bridge:selected", ...(reqId ? { reqId } : {}), selectedObjectId });
            emitProjection(true);
            return;
          }
          if (msg.type === "pm:bridge:restart") {
            const nextSeed = typeof msg.seed === "number" && Number.isSafeInteger(msg.seed) ? msg.seed : undefined;
            const autoPlay = typeof msg.autoPlay === "boolean" ? msg.autoPlay : true;
            deps.clearInputs();
            deps.suspendAudio();
            selectedObjectId = null;
            deps.setSelectedObjectId(null);
            deps.restartRun(nextSeed, autoPlay);
            port.postMessage({
              type: "pm:bridge:restarted",
              ...(reqId ? { reqId } : {}),
              seed: deps.sim.state.seed,
              sceneId: deps.sim.state.sceneId,
              phase: deps.sim.state.phase,
              tick: deps.sim.state.tick,
            });
            emitProjection(true);
            return;
          }
          if (msg.type === "pm:bridge:request_projection") {
            emitProjection(true);
            return;
          }
          if (msg.type === "pm:bridge:teardown") {
            deps.clearInputs();
            deps.suspendAudio();
            port.postMessage({ type: "pm:bridge:torn_down", ...(reqId ? { reqId } : {}) });
            cleanup();
          }
        };
        port.start();
        const announceReady = () => {
          if (disposed || activePort !== port) return;
          if (deps.isReady && !deps.isReady()) { readyTimer = window.setTimeout(announceReady, 30); return; }
          readyTimer = undefined;
          ready = true;
          port.postMessage({
            type: "pm:bridge:ready",
            protocolVersion: 1,
            nonce: meta.nonce,
            sceneId: deps.sim.state.sceneId,
            seed: deps.sim.state.seed,
            phase: deps.sim.state.phase,
            tuning: deps.sim.getTuning(),
          });
          emitProjection(true);
          projectionTimer = window.setInterval(() => emitProjection(false), PROJECTION_INTERVAL_MS);
        };
        announceReady();
      };
      window.addEventListener("message", messageListener);
    })
    .catch(() => {});

  return cleanup;
}
