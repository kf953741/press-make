import {
  createStageDirectEditBridge,
  pickStageObjectsAt,
  type StageDirectEditObject,
  type StageEditablePropValue,
} from "@pressmake/game-sdk";
import type { ProjectedObject } from "./phaserScene.js";
import type { GateRushSim, GateRushTuningValues } from "./sim.js";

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
  sim: GateRushSim;
  specs: readonly TuningSpecLike[];
  isReady?: () => boolean;
  projectObjects: () => ProjectedObject[];
  pickAtNormalized?: (normX: number, normY: number) => ProjectedObject | null;
  setSelectedObjectId: (objectId: string | null) => void;
  clearInputs: () => void;
  suspendAudio: () => void;
  restartRun: (seed?: number, autoPlay?: boolean) => void;
}

const PROJECTION_INTERVAL_MS = 80;

function isLocalPreviewBridgeHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}

function toStageObject(
  obj: ProjectedObject,
  propOverrides: ReadonlyMap<string, Record<string, StageEditablePropValue>>,
): StageDirectEditObject {
  const override = propOverrides.get(obj.objectId);
  const mergedProps = override ? { ...(obj.props ?? {}), ...override } : obj.props;
  return {
    objectId: obj.objectId,
    sceneId: obj.sceneId,
    label: obj.label,
    kind: obj.kind,
    ...(obj.parentId !== undefined ? { parentId: obj.parentId } : {}),
    ...(obj.worldPos ? { worldPos: obj.worldPos } : {}),
    ...(obj.visible !== undefined ? { visible: obj.visible } : {}),
    ...(obj.screenBounds ? { screenBounds: obj.screenBounds } : {}),
    ...(obj.zIndex !== undefined ? { zIndex: obj.zIndex } : {}),
    ...(obj.depth !== undefined ? { depth: obj.depth } : {}),
    ...(obj.tuningKeys ? { tuningKeys: obj.tuningKeys } : {}),
    ...(obj.assetSlotId !== undefined ? { assetSlotId: obj.assetSlotId } : {}),
    ...(obj.editableProps ? { editableProps: obj.editableProps } : {}),
    ...(mergedProps ? { props: mergedProps } : {}),
  };
}

export function initDormantPreviewBridge(deps: BridgeControllerDeps): () => void {
  if (typeof window === "undefined") return () => {};
  const isFramed = Boolean(window.parent && window.parent !== window);
  const query = new URLSearchParams(window.location.search);
  if (!isFramed || !isLocalPreviewBridgeHost(window.location.hostname) || query.get("pm_bridge") !== "1") return () => {};

  let disposed = false;
  let activePort: MessagePort | null = null;
  let readyTimer: number | undefined;
  let projectionTimer: number | undefined;
  let fallbackSelectedId: string | null = null;
  let lastSentKey = "";
  let messageListener: ((ev: MessageEvent) => void) | null = null;
  const propOverrides = new Map<string, Record<string, StageEditablePropValue>>();

  const bridge = createStageDirectEditBridge({
    getObjects: () => deps.projectObjects().map((obj) => toStageObject(obj, propOverrides)),
    tuningSpecs: deps.specs,
    getTuning: () => deps.sim.getTuning() as unknown as Record<string, number | boolean>,
    onLiveTuningPatch: (patch) => {
      deps.sim.applyTuningPatch(patch as Partial<GateRushTuningValues>);
      return deps.sim.getTuning() as unknown as Record<string, number | boolean>;
    },
    onLiveObjectPatch: (objectId, patch) => {
      const liveApplied = deps.sim.applyObjectPatch(objectId, patch);
      const next = { ...(propOverrides.get(objectId) ?? {}), ...patch, ...(liveApplied ?? {}) };
      propOverrides.set(objectId, next);
      return next;
    },
    onSelectObject: (objectId) => {
      fallbackSelectedId = null;
      deps.setSelectedObjectId(objectId);
    },
    onRestart: (seed, autoPlay) => {
      propOverrides.clear();
      fallbackSelectedId = null;
      deps.restartRun(seed, autoPlay);
    },
    getStateSummary: () => {
      const s = deps.sim.state;
      return {
        sceneId: s.sceneId,
        seed: s.seed,
        phase: s.phase,
        tick: s.tick,
        score: s.score,
        ringsPassed: s.gates.filter((gate) => gate.triggered).length,
        totalRings: s.gates.length,
        hull: s.squad,
        maxHull: s.maxSquadSeen,
        boostCharge: s.boostCharge,
        viewport: {
          cssWidth: window.innerWidth,
          cssHeight: window.innerHeight,
          dpr: window.devicePixelRatio || 1,
        },
      };
    },
    ...(deps.isReady ? { isReady: deps.isReady } : {}),
    clearInputs: deps.clearInputs,
    suspendAudio: deps.suspendAudio,
  });

  const stopPort = () => {
    if (readyTimer !== undefined) { window.clearTimeout(readyTimer); readyTimer = undefined; }
    if (projectionTimer !== undefined) { window.clearInterval(projectionTimer); projectionTimer = undefined; }
    if (activePort) { try { activePort.onmessage = null; activePort.close(); } catch {} activePort = null; }
  };

  const cleanup = () => {
    disposed = true;
    if (messageListener) { window.removeEventListener("message", messageListener); messageListener = null; }
    stopPort();
    fallbackSelectedId = null;
    bridge.dispose();
    deps.setSelectedObjectId(null);
  };

  const emitProjection = (force = false) => {
    if (!activePort || disposed) return;
    const s = deps.sim.state;
    const proj = bridge.buildProjection();
    const selectedObjectId = bridge.getSelectedObjectId() ?? fallbackSelectedId;
    const key = [
      s.seed, s.phase, s.tick, s.score, s.squad, s.weaponTier, selectedObjectId,
      proj.objects.length, proj.viewport.cssWidth, proj.viewport.cssHeight, proj.viewport.dpr,
    ].join(":");
    if (!force && key === lastSentKey) return;
    lastSentKey = key;
    activePort.postMessage({ ...proj, selectedObjectId });
  };

  void fetch("./__pm_bridge_nonce", { credentials: "omit", cache: "no-store" })
    .then(async (res) => {
      if (!res.ok || disposed) return;
      const raw = (await res.json()) as Partial<BridgeHandshakeMeta>;
      if (raw.protocolVersion !== 1 || typeof raw.nonce !== "string" || raw.nonce.length < 16 || raw.parentOrigin !== TRUSTED_WORKBENCH_ORIGIN) return;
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
          const withReq = reqId ? { reqId } : {};

          if (msg.type === "pm:bridge:tune") {
            const tuned = bridge.applyTuningPatch((msg.patch ?? {}) as Record<string, unknown>);
            port.postMessage({
              type: "pm:bridge:tuned",
              ...withReq,
              appliedKeys: tuned.appliedKeys,
              tuning: tuned.tuning,
            });
            return;
          }
          if (msg.type === "pm:bridge:patch_object") {
            const objectId = typeof msg.objectId === "string" ? msg.objectId : "";
            const resPatch = bridge.applyObjectPatch(objectId, (msg.patch ?? {}) as Record<string, unknown>);
            port.postMessage({
              type: "pm:bridge:object_patched",
              ...withReq,
              ok: resPatch.ok,
              objectId: resPatch.objectId,
              appliedKeys: resPatch.appliedKeys,
              rejectedKeys: resPatch.rejectedKeys,
              props: resPatch.props,
            });
            emitProjection(true);
            return;
          }
          if (msg.type === "pm:bridge:pick") {
            const normX = typeof msg.normX === "number" ? msg.normX : -1;
            const normY = typeof msg.normY === "number" ? msg.normY : -1;
            const rawObjects = deps.projectObjects();
            const customHit = deps.pickAtNormalized ? deps.pickAtNormalized(normX, normY) : null;
            const sdkHit = deps.pickAtNormalized
              ? null
              : pickStageObjectsAt(rawObjects.map((o) => toStageObject(o, propOverrides)), normX, normY)[0] ?? null;
            const hit = customHit ?? sdkHit;
            if (hit) {
              const matched = bridge.selectObject(hit.objectId);
              if (!matched) {
                fallbackSelectedId = hit.objectId;
                deps.setSelectedObjectId(hit.objectId);
              }
            } else {
              bridge.selectObject(null);
            }
            port.postMessage({ type: "pm:bridge:picked", ...withReq, normX, normY, object: hit });
            emitProjection(true);
            return;
          }
          if (msg.type === "pm:bridge:point_edit_frame") {
            const proj = bridge.buildProjection();
            const selectedObjectId = bridge.getSelectedObjectId() ?? fallbackSelectedId;
            port.postMessage({
              ...proj,
              selectedObjectId,
              type: "pm:bridge:point_edit_frame",
              ...withReq,
            });
            return;
          }
          if (msg.type === "pm:bridge:select") {
            const nextId = typeof msg.objectId === "string" ? msg.objectId : null;
            const matched = bridge.selectObject(nextId);
            if (!matched && nextId) {
              fallbackSelectedId = nextId;
              deps.setSelectedObjectId(nextId);
            } else {
              fallbackSelectedId = null;
            }
            port.postMessage({
              type: "pm:bridge:selected",
              ...withReq,
              selectedObjectId: matched?.objectId ?? fallbackSelectedId,
              inspection: matched ? bridge.inspectObject(matched.objectId) : null,
            });
            emitProjection(true);
            return;
          }
          if (msg.type === "pm:bridge:inspect") {
            const id = typeof msg.objectId === "string" ? msg.objectId : (bridge.getSelectedObjectId() ?? fallbackSelectedId);
            port.postMessage({
              type: "pm:bridge:inspected",
              ...withReq,
              inspection: id ? bridge.inspectObject(id) : null,
            });
            return;
          }
          if (msg.type === "pm:bridge:restart") {
            const nextSeed = typeof msg.seed === "number" && Number.isSafeInteger(msg.seed) ? msg.seed : undefined;
            const autoPlay = typeof msg.autoPlay === "boolean" ? msg.autoPlay : true;
            deps.clearInputs();
            deps.suspendAudio();
            propOverrides.clear();
            fallbackSelectedId = null;
            bridge.selectObject(null);
            deps.restartRun(nextSeed, autoPlay);
            port.postMessage({
              type: "pm:bridge:restarted",
              ...withReq,
              seed: deps.sim.state.seed,
              sceneId: deps.sim.state.sceneId,
              phase: deps.sim.state.phase,
              tick: deps.sim.state.tick,
            });
            emitProjection(true);
            return;
          }
          if (msg.type === "pm:bridge:request_projection") { emitProjection(true); return; }
          if (msg.type === "pm:bridge:teardown") {
            deps.clearInputs();
            deps.suspendAudio();
            port.postMessage({ type: "pm:bridge:torn_down", ...withReq });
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
            pointEditFrame: true,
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
