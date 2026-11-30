import type { ProjectedObject } from "./phaserScene.js";
import type { CozyGardenSim, CozyGardenTuningValues } from "./sim.js";

export const TRUSTED_WORKBENCH_ORIGIN = "pressmake://workbench" as const;

export interface TuningSpecLike {
  key: string;
  type: "number" | "boolean";
  min?: number;
  max?: number;
  step?: number;
}

export interface BridgeHandshakeMeta {
  protocolVersion: 1;
  nonce: string;
  parentOrigin: string;
}

export interface BridgeControllerDeps {
  sim: CozyGardenSim;
  specs: readonly TuningSpecLike[];
  isReady?: () => boolean;
  projectObjects: () => ProjectedObject[];
  setSelectedObjectId: (objectId: string | null) => void;
  clearInputs: () => void;
  suspendAudio: () => void;
  restartRun: (seed?: number, autoPlay?: boolean) => void;
}

const PROJECTION_INTERVAL_MS = 80;
const PICK_HIT_PADDING = 0.016;

export function isLocalPreviewBridgeHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}

export function isTrustedBridgeParentOrigin(parentOrigin: string): boolean {
  return parentOrigin === TRUSTED_WORKBENCH_ORIGIN;
}

export function validateBridgeHandshake(params: {
  meta: BridgeHandshakeMeta;
  origin: string;
  sourceMatchesParent: boolean;
  data: unknown;
  portsCount: number;
}): boolean {
  if (!params.sourceMatchesParent) return false;
  if (!isTrustedBridgeParentOrigin(params.meta.parentOrigin)) return false;
  if (params.origin !== params.meta.parentOrigin) return false;
  if (params.portsCount !== 1) return false;
  if (!params.data || typeof params.data !== "object") return false;
  const payload = params.data as Record<string, unknown>;
  return (
    payload.type === "pm:bridge:connect" &&
    payload.protocolVersion === params.meta.protocolVersion &&
    typeof payload.nonce === "string" &&
    payload.nonce.length >= 16 &&
    payload.nonce === params.meta.nonce
  );
}

function snapToStepGrid(value: number, min: number | undefined, max: number | undefined, step: number | undefined): number {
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

export function sanitizeWhitelistedTuningPatch(
  rawPatch: unknown,
  specs: readonly TuningSpecLike[],
): Partial<CozyGardenTuningValues> {
  if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
    return {};
  }
  const specByKey = new Map(specs.map((s) => [s.key, s]));
  const out: Record<string, number | boolean> = {};
  for (const [key, value] of Object.entries(rawPatch as Record<string, unknown>)) {
    if (!Object.prototype.hasOwnProperty.call(rawPatch, key)) continue;
    const spec = specByKey.get(key);
    if (!spec) continue;
    if (spec.type === "boolean") {
      if (typeof value === "boolean") out[key] = value;
    } else if (spec.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      out[key] = snapToStepGrid(value, spec.min, spec.max, spec.step);
    }
  }
  return out as Partial<CozyGardenTuningValues>;
}

export function hitTestProjectedObjects(
  objects: readonly ProjectedObject[],
  normX: number,
  normY: number,
): ProjectedObject | null {
  if (!Number.isFinite(normX) || !Number.isFinite(normY)) return null;
  if (normX < 0 || normX > 1 || normY < 0 || normY > 1) return null;

  const candidates: Array<{ obj: ProjectedObject; exact: boolean; area: number; distSq: number }> = [];
  for (const obj of objects) {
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
    if (Math.abs(a.area - b.area) > 1e-6) return a.area - b.area;
    return a.distSq - b.distSq;
  });
  return candidates[0]!.obj;
}

/**
 * Dormant nonce-authenticated Press Make Preview Bridge for Cozy Garden.
 * Activates ONLY when framed on local loopback with `?pm_bridge=1`.
 */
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
    if (readyTimer !== undefined) {
      window.clearTimeout(readyTimer);
      readyTimer = undefined;
    }
    if (projectionTimer !== undefined) {
      window.clearInterval(projectionTimer);
      projectionTimer = undefined;
    }
    if (activePort) {
      try {
        activePort.onmessage = null;
        activePort.close();
      } catch {
        // ignore
      }
      activePort = null;
    }
  };

  const cleanup = () => {
    disposed = true;
    if (messageListener) {
      window.removeEventListener("message", messageListener);
      messageListener = null;
    }
    stopPort();
    deps.setSelectedObjectId(null);
  };

  const emitProjection = (force = false) => {
    if (!activePort || disposed) return;
    const s = deps.sim.state;
    const objects = deps.projectObjects();
    const viewport = {
      cssWidth: window.innerWidth,
      cssHeight: window.innerHeight,
      dpr: window.devicePixelRatio || 1,
    };
    const key = `${s.phase}:${s.tick}:${s.wallCount}:${s.flowerCount}:${s.cottageCount}:${selectedObjectId ?? ""}:${objects.length}:${viewport.cssWidth}x${viewport.cssHeight}`;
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
      ringsPassed: s.wallCount,
      totalRings: Math.max(1, s.structureCount),
      hull: s.cottageCount,
      maxHull: Math.max(1, s.cottageCount),
      boostCharge: 1,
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
        typeof raw.parentOrigin !== "string" ||
        !isTrustedBridgeParentOrigin(raw.parentOrigin)
      ) {
        return;
      }
      const meta: BridgeHandshakeMeta = {
        protocolVersion: 1,
        nonce: raw.nonce,
        parentOrigin: raw.parentOrigin,
      };
      if (disposed) return;

      messageListener = (ev: MessageEvent) => {
        if (disposed) return;
        const ok = validateBridgeHandshake({
          meta,
          origin: ev.origin,
          sourceMatchesParent: ev.source === window.parent,
          data: ev.data,
          portsCount: ev.ports?.length ?? 0,
        });
        if (!ok) return;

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
            if (appliedKeys.length > 0) {
              deps.sim.applyTuningPatch(clean);
            }
            port.postMessage({
              type: "pm:bridge:tuned",
              ...(reqId ? { reqId } : {}),
              appliedKeys,
              tuning: deps.sim.getTuning(),
            });
            return;
          }

          if (msg.type === "pm:bridge:pick") {
            const normX = typeof msg.normX === "number" ? msg.normX : -1;
            const normY = typeof msg.normY === "number" ? msg.normY : -1;
            const hit = hitTestProjectedObjects(deps.projectObjects(), normX, normY);
            selectedObjectId = hit?.objectId ?? null;
            deps.setSelectedObjectId(selectedObjectId);
            port.postMessage({
              type: "pm:bridge:picked",
              ...(reqId ? { reqId } : {}),
              normX,
              normY,
              object: hit,
            });
            emitProjection(true);
            return;
          }

          if (msg.type === "pm:bridge:select") {
            selectedObjectId = typeof msg.objectId === "string" ? msg.objectId : null;
            deps.setSelectedObjectId(selectedObjectId);
            port.postMessage({
              type: "pm:bridge:selected",
              ...(reqId ? { reqId } : {}),
              selectedObjectId,
            });
            emitProjection(true);
            return;
          }

          if (msg.type === "pm:bridge:restart") {
            const nextSeed =
              typeof msg.seed === "number" && Number.isSafeInteger(msg.seed) ? msg.seed : undefined;
            const autoPlay = typeof msg.autoPlay === "boolean" ? msg.autoPlay : true;
            deps.clearInputs();
            deps.suspendAudio();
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
            port.postMessage({
              type: "pm:bridge:torn_down",
              ...(reqId ? { reqId } : {}),
            });
            cleanup();
          }
        };

        port.start();
        const announceReady = () => {
          if (disposed || activePort !== port) return;
          if (deps.isReady && !deps.isReady()) {
            readyTimer = window.setTimeout(announceReady, 30);
            return;
          }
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
    .catch(() => {
      // Remain cleanly dormant outside local workbench preview
    });

  return cleanup;
}
