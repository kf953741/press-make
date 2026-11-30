import type { ProjectedObject } from "./phaserScene.js";
import type { SunlitCoveSim, SunlitTuningValues } from "./sim.js";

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
  sim: SunlitCoveSim;
  specs: readonly TuningSpecLike[];
  isReady?: () => boolean;
  projectObjects: () => ProjectedObject[];
  setSelectedObjectId: (objectId: string | null) => void;
  clearInputs: () => void;
  suspendAudio: () => void;
  restartRun: (seed?: number, autoPlay?: boolean) => void;
}

const PROJECTION_INTERVAL_MS = 80; // <= 12.5 Hz rate-limited projection
const PICK_HIT_PADDING = 0.016; // Normalized viewport padding for effortless click-to-select across 100%/125%/150% DPI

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
): Partial<SunlitTuningValues> {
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
  return out as Partial<SunlitTuningValues>;
}

/**
 * DPI-independent normalized `[0..1]` click-to-select hit test.
 * Prefers direct hits over padded hits, and smaller foreground actors (e.g. hero boat) over large zones.
 */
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
    const distSq = (normX - cx) ** 2 + (normY - cy) ** 2;
    const area = b.w * b.h;
    candidates.push({ obj, exact, area, distSq });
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

/**
 * Installs the Press Make M1 Preview Bridge.
 * - Strictly dormant on standalone web builds, itch.io, third-party embeds, and Playtest runs.
 * - Activates ONLY when framed on local preview (`127.0.0.1` + `?pm_bridge=1`), same-origin
 *   `/__pm_bridge_nonce` succeeds, and the parent completes a strict `MessageChannel` handshake
 *   matching exact `parentOrigin`, `event.source === window.parent`, `protocolVersion === 1`,
 *   and per-mount random `nonce`.
 */
export function initDormantPreviewBridge(deps: BridgeControllerDeps): () => void {
  if (typeof window === "undefined") return () => {};
  const isFramed = Boolean(window.parent && window.parent !== window);
  const query = new URLSearchParams(window.location.search);
  if (
    !isFramed ||
    !isLocalPreviewBridgeHost(window.location.hostname) ||
    query.get("pm_bridge") !== "1"
  ) {
    return () => {};
  }

  let disposed = false;
  let activePort: MessagePort | null = null;
  let readyTimer: number | undefined;
  let projectionTimer: number | undefined;
  let rafId: number | undefined;
  let lastRafAtMs: number | null = null;
  let avgFrameTimeMs: number | null = null;
  let lastProjectionAtMs: number | null = null;
  let lastProjectionTick: number | null = null;
  let lastPerfEmitAtMs = 0;
  let selectedObjectId: string | null = null;
  let lastSentKey = "";
  let messageListener: ((ev: MessageEvent) => void) | null = null;

  const nowPerfMs = (): number =>
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();

  const stopPerfSampler = () => {
    if (rafId !== undefined && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(rafId);
    }
    rafId = undefined;
    lastRafAtMs = null;
    avgFrameTimeMs = null;
    lastProjectionAtMs = null;
    lastProjectionTick = null;
    lastPerfEmitAtMs = 0;
  };

  const startPerfSampler = () => {
    stopPerfSampler();
    if (typeof window.requestAnimationFrame !== "function" || typeof window.cancelAnimationFrame !== "function") {
      return;
    }
    const onFrame = () => {
      if (disposed || !activePort) {
        rafId = undefined;
        return;
      }
      const now = nowPerfMs();
      if (lastRafAtMs !== null) {
        const dt = now - lastRafAtMs;
        if (dt > 0.5 && dt <= 500) {
          avgFrameTimeMs = avgFrameTimeMs === null ? dt : avgFrameTimeMs * 0.8 + dt * 0.2;
        }
      }
      lastRafAtMs = now;
      rafId = window.requestAnimationFrame(onFrame);
    };
    rafId = window.requestAnimationFrame(onFrame);
  };

  const sampleProjectionPerf = (
    now: number,
    tick: number,
  ): { fps?: number; frameTimeMs?: number; heapUsedMb?: number } | undefined => {
    let frameTimeMs: number | undefined;
    let fps: number | undefined;
    if (avgFrameTimeMs !== null && Number.isFinite(avgFrameTimeMs) && avgFrameTimeMs > 0) {
      frameTimeMs = Math.round(avgFrameTimeMs * 10) / 10;
      fps = Math.round(Math.min(1000, 1000 / avgFrameTimeMs) * 10) / 10;
    } else if (lastProjectionAtMs !== null && lastProjectionTick !== null) {
      const dtMs = now - lastProjectionAtMs;
      const dtTicks = tick - lastProjectionTick;
      if (dtMs > 0 && dtMs <= 5000 && dtTicks > 0) {
        const estFrameMs = dtMs / dtTicks;
        if (estFrameMs > 0 && estFrameMs <= 10_000) {
          frameTimeMs = Math.round(estFrameMs * 10) / 10;
          fps = Math.round(Math.min(1000, 1000 / estFrameMs) * 10) / 10;
        }
      }
    }
    const perfMem =
      typeof performance !== "undefined"
        ? (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory
        : undefined;
    const usedBytes = perfMem?.usedJSHeapSize;
    const heapUsedMb =
      typeof usedBytes === "number" && Number.isFinite(usedBytes) && usedBytes > 0
        ? Math.round((usedBytes / (1024 * 1024)) * 10) / 10
        : undefined;
    if (fps === undefined && frameTimeMs === undefined && heapUsedMb === undefined) {
      return undefined;
    }
    return {
      ...(fps !== undefined ? { fps } : {}),
      ...(frameTimeMs !== undefined ? { frameTimeMs } : {}),
      ...(heapUsedMb !== undefined ? { heapUsedMb } : {}),
    };
  };

  const stopPort = () => {
    if (readyTimer !== undefined) {
      window.clearTimeout(readyTimer);
      readyTimer = undefined;
    }
    if (projectionTimer !== undefined) {
      window.clearInterval(projectionTimer);
      projectionTimer = undefined;
    }
    stopPerfSampler();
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
    const now = nowPerfMs();
    const objects = deps.projectObjects();
    const visibleCount = objects.filter((o) => Boolean(o.screenBounds)).length;
    const heroBounds = objects.find((o) => o.objectId === "hero-sailboat")?.screenBounds;
    const heroSig = heroBounds
      ? `${Math.round(heroBounds.x * 200)},${Math.round(heroBounds.y * 200)}`
      : "none";
    const key = `${s.phase}:${s.tick}:${s.score}:${s.passedRingIds.length}:${s.hull}:${Math.round(s.boostCharge * 100)}:${selectedObjectId ?? ""}:${visibleCount}:${heroSig}`;
    const perf = sampleProjectionPerf(now, s.tick);
    const shouldRefreshPerf = Boolean(perf && now - lastPerfEmitAtMs >= 500);
    if (!force && key === lastSentKey && !shouldRefreshPerf) return;
    lastSentKey = key;
    lastProjectionAtMs = now;
    lastProjectionTick = s.tick;
    if (perf) lastPerfEmitAtMs = now;
    activePort.postMessage({
      type: "pm:bridge:projection",
      protocolVersion: 1,
      sceneId: s.sceneId,
      seed: s.seed,
      phase: s.phase,
      tick: s.tick,
      score: s.score,
      ringsPassed: s.passedRingIds.length,
      totalRings: deps.sim.level.rings.length,
      hull: s.hull,
      maxHull: s.maxHull,
      boostCharge: Math.round(s.boostCharge * 100) / 100,
      selectedObjectId,
      viewport: {
        cssWidth: window.innerWidth,
        cssHeight: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
      },
      objects,
      ...(perf ? { perf } : {}),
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

        // Ready may have been sent to an already timed-out port. Keep accepting retries
        // from the exact same authenticated parent until teardown.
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
              typeof msg.seed === "number" && Number.isSafeInteger(msg.seed)
                ? msg.seed
                : undefined;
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
          startPerfSampler();
          emitProjection(true);
          projectionTimer = window.setInterval(() => emitProjection(false), PROJECTION_INTERVAL_MS);
        };
        announceReady();
      };

      window.addEventListener("message", messageListener);
    })
    .catch(() => {
      // Standalone / Playtest / legacy servers return 404 -> remain cleanly dormant
    });

  return cleanup;
}
