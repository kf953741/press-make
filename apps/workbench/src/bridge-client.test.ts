import { describe, expect, it, vi } from "vitest";
import {
  createStageDirectEditBridge,
  type StageDirectEditBridgeOptions,
  type StageDirectEditObject,
} from "../../../packages/game-sdk/dist/stage-bridge.js";
import { hasCompleteStageObjectList, parseProjectedStageObject, parseStageProjectionSnapshot, PreviewBridgeClient } from "./bridge-client.js";
import { MAX_INSPECT_OBJECTS } from "./scene-inspector.js";

const actor: StageDirectEditObject = {
  objectId: "hero",
  sceneId: "main",
  label: "Hero",
  kind: "player",
  screenBounds: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 },
  visible: true,
  zIndex: 10,
  depth: 2.5,
  pickable: true,
  editableProps: [{ key: "color", label: "Color", type: "color", group: "material", applyPolicy: "live" }],
  props: { color: "#38bdf8" },
};

function rawProjection(objects: readonly unknown[]) {
  return {
    type: "pm:bridge:projection",
    protocolVersion: 1,
    sceneId: "main",
    seed: 42,
    phase: "playing",
    tick: 8,
    score: 0,
    ringsPassed: 0,
    totalRings: 0,
    hull: 1,
    maxHull: 1,
    boostCharge: 0,
    viewport: { cssWidth: 800, cssHeight: 450, dpr: 1 },
    objects,
  };
}

describe("Preview bridge object identity and layers", () => {
  it("preserves finite stacking, depth and pickability for projections and picked objects", () => {
    const projected = parseStageProjectionSnapshot(rawProjection([actor]));
    expect(projected?.objects[0]).toMatchObject({ zIndex: 10, depth: 2.5, pickable: true });
    expect(hasCompleteStageObjectList(projected!)).toBe(true);
    expect(parseProjectedStageObject({ ...actor, zIndex: -2, depth: 0, pickable: false })).toMatchObject({
      zIndex: -2, depth: 0, pickable: false,
    });
    const invalid = parseProjectedStageObject({ ...actor, zIndex: Number.NaN, depth: "close", pickable: "no" });
    expect(invalid).not.toHaveProperty("zIndex");
    expect(invalid).not.toHaveProperty("depth");
    expect(invalid).not.toHaveProperty("pickable");
  });

  it("marks collapsed IDs, malformed rows and truncated evidence while retaining a bounded inspector snapshot", () => {
    const overflow = Array.from({ length: MAX_INSPECT_OBJECTS }, (_, index) => ({ ...actor, objectId: `node-${index}` }));
    const cases = [
      [actor, { ...actor, zIndex: 0 }],
      [actor, { ...actor, objectId: " hero " }],
      [actor, { ...actor, label: undefined }],
      [...overflow, { ...actor, objectId: overflow[0]!.objectId }],
    ];
    for (const objects of cases) {
      const frame = parseStageProjectionSnapshot(rawProjection(objects));
      expect(frame?.objects).toHaveLength(Math.min(objects.length - 1, MAX_INSPECT_OBJECTS));
      expect(frame?.objectListIncomplete).toBe(true);
      expect(hasCompleteStageObjectList(frame!)).toBe(false);
    }
  });

  it.each([false, true])("blocks ambiguous edits and verifies the real SDK's runtime values (inline projection: %s)", async (patchProjection) => {
    const background = { ...actor, zIndex: 0 };
    let objects = [actor];
    const onLiveObjectPatch = vi.fn<NonNullable<StageDirectEditBridgeOptions["onLiveObjectPatch"]>>((id, patch, { object }) => {
      objects = objects.map((candidate) => candidate.zIndex === object.zIndex
        ? { ...candidate, props: { ...candidate.props, ...patch } }
        : candidate);
      return { ok: true, props: objects.find((candidate) => candidate.objectId === id)?.props ?? {} };
    });
    const runtime = createStageDirectEditBridge({ getObjects: () => objects, onLiveObjectPatch });
    const bridge = new PreviewBridgeClient();
    let stagePort: MessagePort | undefined;
    const targetWindow = {
      postMessage({ nonce }: { nonce: string }, _origin: string, [port]: [MessagePort]) {
        stagePort = port;
        runtime.attachPort(port);
        port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce, pointEditFrame: true, patchProjection });
        port.postMessage(runtime.buildProjection());
      },
    } as unknown as Window;

    try {
      expect(await bridge.connect({ targetWindow, targetOrigin: "http://127.0.0.1", nonce: "review-proof" }))
        .toMatchObject({ mode: "connected" });
      await vi.waitFor(() => expect(bridge.getLastProjection()?.objects[0]?.zIndex).toBe(10));
      const sameFrameHit = await bridge.readPointEditFrameWithHit({ normX: 0.5, normY: 0.5 });
      expect(sameFrameHit?.hit).toEqual(sameFrameHit?.frame.objects[0]);
      expect(sameFrameHit?.hit).toMatchObject({ objectId: "hero", zIndex: 10 });

      const receive = stagePort!.onmessage!;
      const dropPointReads = (event: MessageEvent) => {
        if (event.data?.type !== "pm:bridge:point_edit_frame") receive.call(stagePort!, event);
      };
      stagePort!.onmessage = dropPointReads;
      await expect(bridge.readPointEditFrame()).resolves.toBeNull();
      expect(bridge.hasIncompleteObjectList()).toBe(false);
      stagePort!.onmessage = receive;

      objects = [background, actor];
      expect(runtime.pickAt(0.5, 0.5)?.zIndex).toBe(10);
      const frame = await bridge.readPointEditFrame();
      expect(frame?.objects[0]?.zIndex).toBe(0);
      expect(frame?.objectListIncomplete).toBe(true);
      stagePort!.onmessage = dropPointReads;
      await expect(bridge.readPointEditFrame()).resolves.toBeNull();
      expect(bridge.hasIncompleteObjectList()).toBe(true);
      stagePort!.onmessage = receive;
      await expect(bridge.readPointEditFrameWithHit({ normX: 0.5, normY: 0.5 }))
        .resolves.toMatchObject({ frame: { objectListIncomplete: true }, hit: null });
      // The last broadcast still describes the earlier, unambiguous frame.
      expect(bridge.getLastProjection()?.objectListIncomplete).toBeUndefined();
      const patch = { color: "#ef4444" };
      const meta = { documentRevision: 1, operationId: "color-edit", applyPolicy: "live" as const };
      await expect(bridge.pick(0.5, 0.5, frame!)).resolves.toBeNull();
      await expect(bridge.patchObject("hero", patch, meta)).resolves.toBeNull();
      expect(onLiveObjectPatch).not.toHaveBeenCalled();
      expect(objects.map(({ props }) => props?.color)).toEqual(["#38bdf8", "#38bdf8"]);

      await bridge.requestProjection();
      await vi.waitFor(() => expect(bridge.getLastProjection()?.objectListIncomplete).toBe(true));
      await expect(bridge.patchObject("hero", patch, meta)).resolves.toBeNull();
      expect(onLiveObjectPatch).not.toHaveBeenCalled();

      objects = [actor];
      const recoveredFrame = await bridge.readPointEditFrame();
      expect(recoveredFrame?.objectListIncomplete).toBeUndefined();
      await expect(bridge.pick(0.5, 0.5, recoveredFrame!)).resolves.toMatchObject({ zIndex: 10, depth: 2.5 });
      const readFrame = vi.spyOn(bridge, "readPointEditFrame");
      await expect(bridge.patchObject("hero", patch, { ...meta, verifyProjection: true })).resolves.toMatchObject({
        ok: true,
        ack: { ok: true },
        projection: { appliedRevision: 1, objects: [{ objectId: "hero", props: patch }] },
      });
      expect(readFrame).toHaveBeenCalledTimes(patchProjection ? 0 : 1);
      expect(onLiveObjectPatch).toHaveBeenCalledOnce();
      expect(objects[0]?.props?.color).toBe("#ef4444");

      await vi.waitFor(() => expect(bridge.getLastProjection()?.objectListIncomplete).toBeUndefined());
      stagePort!.postMessage({ ...runtime.buildProjection(), viewport: null });
      await vi.waitFor(() => expect(bridge.hasIncompleteObjectList()).toBe(true));
      await expect(bridge.patchObject("hero", { color: "#16a34a" }, { ...meta, documentRevision: 2 })).resolves.toBeNull();
      expect(onLiveObjectPatch).toHaveBeenCalledOnce();
    } finally {
      bridge.disconnectImmediate();
      runtime.dispose();
    }
  });
});
