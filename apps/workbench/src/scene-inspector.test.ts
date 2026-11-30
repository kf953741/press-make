import { afterEach, describe, expect, it, vi } from "vitest";
import { parseStageProjectionSnapshot } from "./bridge-client.js";
import type { StageProjectionSnapshot } from "./types.js";
import {
  MAX_INSPECT_PROP_KEYS,
  MAX_INSPECT_RAW_KEYS,
  MAX_INSPECT_OBJECTS,
  MAX_INSPECT_PROP_STRING_LENGTH,
  SceneInspectorController,
  buildSceneInspectSnapshot,
  buildSceneInspectTree,
  parseExtendedProjectedFields,
} from "./scene-inspector.js";

function makeProjection(overrides: Partial<StageProjectionSnapshot> = {}): StageProjectionSnapshot {
  return {
    sceneId: "sunlit-cove",
    seed: 42,
    phase: "playing",
    tick: 120,
    score: 250,
    ringsPassed: 3,
    totalRings: 10,
    hull: 3,
    maxHull: 3,
    boostCharge: 0.75,
    selectedObjectId: null,
    viewport: { cssWidth: 1280, cssHeight: 720, dpr: 2 },
    objects: [],
    ...overrides,
  };
}

describe("scene-inspector", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("maps projections cleanly across Phaser 2D, Three 3D, and Godot 4 engines", () => {
    // 1) Phaser 2D
    const phaserProj = makeProjection({
      sceneId: "sunlit-cove",
      selectedObjectId: "hero-boat",
      perf: { fps: 59.84, frameTimeMs: 16.71, heapUsedMb: 42.33 },
      objects: [
        Object.assign(
          {
            objectId: "hero-boat",
            label: "Boat",
            kind: "player",
            screenBounds: { x: 0.45, y: 0.52, w: 0.12, h: 0.08 },
          },
          {
            worldPos: { x: 120, y: 340 },
            visible: true,
            props: { hp: 3, speed: 240, boosting: true },
          },
        ),
      ],
    });
    const phaserSnap = buildSceneInspectSnapshot(phaserProj, {
      engineId: "phaser-2d",
      bridgeMode: "connected",
      capturedAtMs: 1000,
    });
    expect(phaserSnap.error).toBeUndefined();
    expect(phaserSnap.engineId).toBe("phaser-2d");
    expect(phaserSnap.sceneName).toBe("sunlit-cove");
    expect(phaserSnap.fps).toBe(59.8);
    expect(phaserSnap.entityCount).toBe(1);
    expect(phaserSnap.selectedNodeId).toBe("hero-boat");
    expect(phaserSnap.nodes[0]).toMatchObject({
      objectId: "hero-boat",
      label: "Boat",
      kind: "player",
      visible: true,
      selected: true,
      worldPos: { x: 120, y: 340 },
      screenBounds: { x: 0.45, y: 0.52, w: 0.12, h: 0.08 },
      props: { hp: 3, speed: 240, boosting: true },
    });

    // 2) Three 3D (with 3D worldPos & fallbackFps)
    const threeProj = makeProjection({
      sceneId: "rune-chamber-3d",
      objects: [
        Object.assign(
          {
            objectId: "altar-mesh",
            label: "Rune Altar",
            kind: "Mesh",
            screenBounds: { x: 0.3, y: 0.4, w: 0.2, h: 0.25 },
          },
          {
            worldPos: { x: 1.5, y: 0, z: -4.25 },
            props: { material: "obsidian", castShadow: true },
          },
        ),
      ],
    });
    const threeSnap = buildSceneInspectSnapshot(threeProj, {
      engineId: "three-3d",
      fallbackFps: 58.24,
      capturedAtMs: 2000,
    });
    expect(threeSnap.fps).toBe(58.2);
    expect(threeSnap.nodes[0]?.worldPos).toEqual({ x: 1.5, y: 0, z: -4.25 });
    expect(threeSnap.nodes[0]?.visible).toBeNull();
    expect(threeSnap.nodes[0]?.transform.worldPos).toEqual({ x: 1.5, y: 0, z: -4.25 });

    // 3) Godot 4 (hidden node omits screenBounds)
    const godotProj = makeProjection({
      sceneId: "MainLevel",
      objects: [
        Object.assign(
          {
            objectId: "enemy-spawner",
            label: "EnemySpawner",
            kind: "Node3D",
            screenBounds: { x: 0.1, y: 0.1, w: 0.1, h: 0.1 },
          },
          {
            worldPos: { x: 12, y: 3, z: -8 },
            visible: false,
            props: { wave: 2, active: false },
          },
        ),
      ],
    });
    const godotSnap = buildSceneInspectSnapshot(godotProj, {
      engineId: "godot-4",
      capturedAtMs: 3000,
    });
    expect(godotSnap.engineId).toBe("godot-4");
    expect(godotSnap.nodes[0]?.visible).toBe(false);
    expect(godotSnap.nodes[0]?.screenBounds).toBeUndefined();
    expect(godotSnap.nodes[0]?.transform.screenBounds).toBeUndefined();
  });

  it("bounds raw projection work before reading values and constrains strings and object count", () => {
    const oversizedProps = Object.fromEntries(Array.from({ length: MAX_INSPECT_RAW_KEYS }, (_, i) => [`k${i}`, i]));
    const getValue = vi.fn(() => "unbounded");
    Object.defineProperty(oversizedProps, "late", { get: getValue, enumerable: true });
    const name = "e".repeat(800);
    const objects = Array.from({ length: MAX_INSPECT_OBJECTS + 8 }, (_, i) => ({
      objectId: `node-${i}`, label: name, kind: name, sceneId: name,
      parentId: i === 0 ? name : "node-0", props: oversizedProps,
    }));
    const projection = makeProjection({ sceneId: name, selectedObjectId: name, objects });
    const fromBridge = parseStageProjectionSnapshot({ ...projection, protocolVersion: 1 });
    expect(fromBridge?.objects).toHaveLength(MAX_INSPECT_OBJECTS);
    expect(fromBridge?.sceneId).toHaveLength(128);
    expect(fromBridge?.selectedObjectId).toBeNull();
    expect(fromBridge?.objects[0]?.props).toBeUndefined();
    expect(fromBridge?.objects[0]?.parentId).toBeUndefined();
    expect(fromBridge?.objects[1]?.parentId).toBe("node-0");
    expect(fromBridge?.objects[1]?.label).toHaveLength(160);
    expect(fromBridge?.objects[1]?.kind).toHaveLength(64);
    expect(fromBridge?.objects[1]?.sceneId).toHaveLength(128);
    const snapshot = buildSceneInspectSnapshot(projection);
    expect(snapshot.nodes).toHaveLength(MAX_INSPECT_OBJECTS);
    expect(snapshot.nodes[0]?.props).toEqual({});
    expect(getValue).not.toHaveBeenCalled();
  });

  it("orders nested rows, retains matching ancestors and tolerates cycles and missing parents", () => {
    const objects = [
      { objectId: "child", parentId: "root", label: "Child", kind: "mesh" },
      { objectId: "root", label: "Root", kind: "scene", visible: true },
      { objectId: "orphan", parentId: "missing", label: "Orphan", kind: "mesh" },
      { objectId: "a", parentId: "b", label: "First", kind: "mesh" },
      { objectId: "b", parentId: "a", label: "Second", kind: "mesh" },
    ];
    const projection = makeProjection({ objects });
    const rows = buildSceneInspectTree(buildSceneInspectSnapshot(projection).nodes);
    expect(rows.map(({ node, depth }) => [node.objectId, depth])).toEqual([
      ["root", 0], ["child", 1], ["orphan", 0], ["a", 0], ["b", 1],
    ]);
    const controller = new SceneInspectorController({ getProjection: () => projection });
    controller.setFilter("child");
    expect(controller.getTreeRows().map(({ node }) => node.objectId)).toEqual(["root", "child"]);
    controller.selectNode("child");
    expect(controller.formatNodePromptContext()).toContain("visible=unknown");
    controller.reset();
    expect(controller.getFilter()).toBe("");
    expect(controller.getSnapshot()).toMatchObject({ selectedNodeId: null, nodes: [] });
    expect(controller.refresh().selectedNodeId).toBeNull();
  });

  it("returns graceful legacy_unavailable empty snapshot for legacy bridge or null projection", () => {
    const legacySnap = buildSceneInspectSnapshot(makeProjection(), {
      engineId: "phaser-2d",
      bridgeMode: "legacy",
      capturedAtMs: 5555,
    });
    expect(legacySnap).toEqual({
      capturedAtMs: 5555,
      engineId: "phaser-2d",
      sceneName: "",
      entityCount: 0,
      viewport: { width: 0, height: 0 },
      selectedNodeId: null,
      nodes: [],
      error: "legacy_unavailable",
    });

    const nullSnap = buildSceneInspectSnapshot(null, {
      engineId: "three-3d",
      bridgeMode: "connected",
      capturedAtMs: 6666,
    });
    expect(nullSnap).toEqual({
      capturedAtMs: 6666,
      engineId: "three-3d",
      sceneName: "",
      entityCount: 0,
      viewport: { width: 0, height: 0 },
      selectedNodeId: null,
      nodes: [],
      error: "legacy_unavailable",
    });
  });

  it("blocks prototype pollution and enforces key/string limits in parseExtendedProjectedFields", () => {
    const hostileJson = JSON.parse(
      `{"worldPos":{"x":10,"y":20},"visible":true,"props":{"__proto__":{"polluted":true},"constructor":"evil","prototype":"evil","safeKey":"ok","nested":{"a":1},"nanVal":null}}`,
    ) as Record<string, unknown>;

    const parsed = parseExtendedProjectedFields(hostileJson);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(parsed.props).toEqual({ safeKey: "ok", nanVal: null });
    expect(Object.hasOwn(parsed.props ?? {}, "__proto__")).toBe(false);
    expect(Object.hasOwn(parsed.props ?? {}, "constructor")).toBe(false);
    expect(Object.hasOwn(parsed.props ?? {}, "prototype")).toBe(false);

    // Key count cap (<= 24), key length cap (<= 48), string value cap (<= 160), non-finite drop
    const largeProps: Record<string, unknown> = {
      ["k".repeat(49)]: "rejected-long-key",
      ["k".repeat(48)]: "x".repeat(220),
      badNum: Number.NaN,
      infNum: Number.POSITIVE_INFINITY,
    };
    for (let i = 0; i < 35; i++) {
      largeProps[`prop_${i}`] = i;
    }

    const bounded = parseExtendedProjectedFields({ props: largeProps });
    const keys = Object.keys(bounded.props ?? {});
    expect(keys.length).toBe(MAX_INSPECT_PROP_KEYS);
    expect(bounded.props?.["k".repeat(49)]).toBeUndefined();
    expect(bounded.props?.["k".repeat(48)]).toBe("x".repeat(MAX_INSPECT_PROP_STRING_LENGTH));
    expect(bounded.props?.badNum).toBeUndefined();
    expect(bounded.props?.infNum).toBeUndefined();
  });

  it("filters nodes, formats crisp prompt context, and manages polling/dispose lifecycle", () => {
    vi.useFakeTimers();
    const requestProjection = vi.fn();
    const onSelectNode = vi.fn();
    const onSnapshot = vi.fn();

    let projection: StageProjectionSnapshot = makeProjection({
      sceneId: "sunlit-cove",
      objects: [
        Object.assign(
          {
            objectId: "hero-boat",
            label: "Boat",
            kind: "player",
            screenBounds: { x: 0.45, y: 0.52, w: 0.12, h: 0.08 },
          },
          { worldPos: { x: 120, y: 340 }, props: { speed: 240, biome: "lagoon" } },
        ),
        Object.assign(
          {
            objectId: "ring-01",
            label: "Golden Ring",
            kind: "collectible",
            screenBounds: { x: 0.7, y: 0.3, w: 0.06, h: 0.06 },
          },
          { worldPos: { x: 480, y: 120 }, props: { points: 50 } },
        ),
      ],
    });

    const controller = new SceneInspectorController({
      getProjection: () => projection,
      getEngineId: () => "phaser-2d",
      getBridgeMode: () => "connected",
      requestProjection,
      onSelectNode,
      onSnapshot,
      pollIntervalMs: 250,
      now: () => 9000,
    });

    // Filtering by label, kind, and prop value
    controller.setFilter("ring");
    expect(controller.getFilteredNodes().map((n) => n.objectId)).toEqual(["ring-01"]);

    controller.setFilter("lagoon");
    expect(controller.getFilteredNodes().map((n) => n.objectId)).toEqual(["hero-boat"]);

    controller.setFilter("");
    expect(controller.getFilteredNodes()).toHaveLength(2);

    // Selecting node and formatting prompt context
    const selected = controller.selectNode("hero-boat");
    expect(selected?.selected).toBe(true);
    expect(onSelectNode).toHaveBeenCalledWith("hero-boat");

    const promptCtx = controller.formatNodePromptContext();
    expect(promptCtx).toContain("[Scene Node] Boat (hero-boat)");
    expect(promptCtx).toContain("kind=player");
    expect(promptCtx).toContain("engine=phaser-2d");
    expect(promptCtx).toContain("scene=sunlit-cove");
    expect(promptCtx).toContain("worldPos=(120, 340)");
    expect(promptCtx).toContain("screenBounds=(0.45, 0.52, 0.12, 0.08)");
    expect(promptCtx).toContain("speed=240");

    expect(controller.formatNodePromptContext("ring-01")).toContain("Golden Ring (ring-01)");
    expect(controller.formatNodePromptContext("missing-id")).toBeNull();

    // Polling & clean dispose
    controller.startPolling();
    controller.startPolling(); // idempotent
    vi.advanceTimersByTime(500);
    expect(requestProjection).toHaveBeenCalledTimes(2);

    controller.stopPolling();
    vi.advanceTimersByTime(500);
    expect(requestProjection).toHaveBeenCalledTimes(2);

    controller.startPolling(200);
    controller.dispose();
    vi.advanceTimersByTime(1000);
    expect(requestProjection).toHaveBeenCalledTimes(2);

    // Disposed refresh keeps last snapshot without crashing
    projection = makeProjection();
    expect(controller.refresh().entityCount).toBe(2);
  });
});
