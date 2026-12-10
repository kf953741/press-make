import type { ProjectedObject } from "./view";
import type { Tuning } from "./ride";
import { POSTS } from "./terrain";

export interface TuningSpecLike {
  key: string;
  min?: number;
  max?: number;
  step?: number;
  type: string;
}

interface Snapshot {
  phase: string;
  sceneId: string;
  tick: number;
  seed: number;
  metrics: {
    score: number;
    hull: number;
    maxHull: number;
    boostCharge: number;
    ringsPassed: number;
  };
}

interface BridgeOptions {
  snapshot: () => Snapshot;
  tuning: () => Tuning;
  tune: (patch: Record<string, unknown>) => string[];
  projectObjects: () => ProjectedObject[];
  pickAtNormalized: (x: number, y: number) => ProjectedObject | null;
  select: (objectId: string | null) => void;
  restart: (seed: number | undefined, autoPlay: boolean) => Snapshot;
  clearInputs: () => void;
}

const TRUSTED_ORIGIN = "pressmake://workbench";

export function initDormantPreviewBridge(options: BridgeOptions): void {
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(window.location.hostname);
  const enabled = new URLSearchParams(window.location.search).get("pm_bridge") === "1";
  if (window.parent === window || !local || !enabled) return;

  let nonce: string | undefined;
  let port: MessagePort | undefined;
  let timer: number | undefined;
  let selected: string | null = null;
  let disposed = false;

  const publish = () => {
    if (!port) return;
    const s = options.snapshot();
    port.postMessage({
      type: "pm:bridge:projection",
      protocolVersion: 1,
      phase: s.phase,
      tick: s.tick,
      sceneId: s.sceneId,
      seed: s.seed,
      score: s.metrics.score,
      ringsPassed: s.metrics.ringsPassed,
      totalRings: POSTS.length,
      hull: s.metrics.hull,
      maxHull: s.metrics.maxHull,
      boostCharge: s.metrics.boostCharge,
      selectedObjectId: selected,
      viewport: { cssWidth: innerWidth, cssHeight: innerHeight, dpr: devicePixelRatio || 1 },
      objects: options.projectObjects(),
    });
  };
  const closePort = () => {
    if (timer !== undefined) window.clearInterval(timer);
    timer = undefined;
    if (port) { port.onmessage = null; port.close(); }
    port = undefined;
  };
  const select = (objectId: string | null) => {
    selected = objectId;
    options.select(selected);
  };
  function request(ev: MessageEvent) {
    const data = ev.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || disposed || !port) return;
    const reqId = typeof data.reqId === "string" ? data.reqId : undefined;

    switch (data.type) {
      case "pm:bridge:tune": {
        const patch = data.patch && typeof data.patch === "object" ? data.patch as Record<string, unknown> : {};
        port.postMessage({ type: "pm:bridge:tuned", reqId, appliedKeys: options.tune(patch), tuning: options.tuning() });
        break;
      }
      case "pm:bridge:pick": {
        const x = typeof data.normX === "number" ? data.normX : -1;
        const y = typeof data.normY === "number" ? data.normY : -1;
        const object = options.pickAtNormalized(x, y) ?? options.projectObjects().find(({ screenBounds: b }) =>
          b && x >= b.x && y >= b.y && x <= b.x + b.w && y <= b.y + b.h) ?? null;
        select(object?.objectId ?? null);
        port.postMessage({ type: "pm:bridge:picked", reqId, normX: x, normY: y, object });
        break;
      }
      case "pm:bridge:select":
        select(typeof data.objectId === "string" ? data.objectId : null);
        port.postMessage({ type: "pm:bridge:selected", reqId, selectedObjectId: selected });
        break;
      case "pm:bridge:restart": {
        options.clearInputs();
        select(null);
        const seed = typeof data.seed === "number" && Number.isSafeInteger(data.seed) ? data.seed : undefined;
        const s = options.restart(seed, data.autoPlay !== false);
        port.postMessage({ type: "pm:bridge:restarted", reqId, seed: s.seed, sceneId: s.sceneId, phase: s.phase, tick: s.tick });
        break;
      }
      case "pm:bridge:teardown":
        options.clearInputs();
        select(null);
        port.postMessage({ type: "pm:bridge:torn_down", reqId });
        disposed = true;
        closePort();
        window.removeEventListener("message", connect);
        return;
      case "pm:bridge:request_projection":
        break;
      default:
        return;
    }
    publish();
  }

  function connect(event: MessageEvent) {
    const data = event.data as Record<string, unknown> | null;
    if (disposed || !nonce || event.origin !== TRUSTED_ORIGIN || event.source !== window.parent ||
      event.ports.length !== 1 || !data || data.type !== "pm:bridge:connect" || data.protocolVersion !== 1 || data.nonce !== nonce) return;
    closePort();
    port = event.ports[0]!;
    port.onmessage = request;
    port.start();
    const s = options.snapshot();
    port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce, seed: s.seed, sceneId: s.sceneId, phase: s.phase, tuning: options.tuning() });
    publish();
    timer = window.setInterval(publish, 100);
  }

  window.addEventListener("message", connect);
  void (async () => {
    try {
      const response = await fetch("./__pm_bridge_nonce", { credentials: "omit", cache: "no-store" });
      if (!response.ok || disposed) return;
      const meta = await response.json();
      if (disposed || meta.protocolVersion !== 1 || meta.parentOrigin !== TRUSTED_ORIGIN ||
        typeof meta.nonce !== "string" || meta.nonce.length < 16) return;
      nonce = meta.nonce;
      window.parent.postMessage({ type: "pm:bridge:available", protocolVersion: 1 }, TRUSTED_ORIGIN);
    } catch { /* The bridge stays dormant without the local preview handshake. */ }
  })();
}
