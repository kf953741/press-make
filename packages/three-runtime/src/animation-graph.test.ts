import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { createConfiguredGltfLoader, loadActorWithContract, loadMeshoptDecoder } from "./actor-loader.js";
import { createActorAnimationGraph, scoreClipForSlot } from "./animation-graph.js";
import { ContactBus } from "./contact-bus.js";

function track(times: number[], xs: number[], ys?: number[]): THREE.VectorKeyframeTrack {
  const values: number[] = [];
  times.forEach((_, i) => values.push(xs[i] ?? 0, ys?.[i] ?? 0, 0));
  return new THREE.VectorKeyframeTrack("Bone.position", times, values);
}

function makeActor() {
  const root = new THREE.Group();
  const bone = new THREE.Bone();
  bone.name = "Bone";
  root.add(bone);
  const clips = [
    new THREE.AnimationClip("mixamo.com|Idle", 1, [track([0, 1], [0, 0])]),
    new THREE.AnimationClip("Armature|Walk_Loop", 1, [track([0, 1], [1, 1])]),
    new THREE.AnimationClip("Run_Back", 1, [track([0, 1], [-3, -3])]),
    new THREE.AnimationClip("Run", 1, [track([0, 1], [3, 3])]),
    new THREE.AnimationClip("Attack_Slash", 1, [track([0, 1], [0, 0], [0, 2])]),
    new THREE.AnimationClip("Death", 0.5, [track([0, 0.5], [0, 0], [0, -1])]),
  ];
  return { root, bone, clips };
}

describe("createActorAnimationGraph", () => {
  it("fuzzy-binds Mixamo/Blender clip names to semantic slots, preferring canonical over variant clips", () => {
    expect(scoreClipForSlot("mixamo.com|Run", "run")).toBeGreaterThan(scoreClipForSlot("Run_Back", "run"));
    expect(scoreClipForSlot("Walk_Loop", "walk")).toBeGreaterThan(90);
    expect(scoreClipForSlot("Walk_Loop", "run")).toBe(0);
    const { root, clips } = makeActor();
    const graph = createActorAnimationGraph(root, clips);
    expect(graph.bindings).toMatchObject({
      idle: "mixamo.com|Idle",
      walk: "Armature|Walk_Loop",
      run: "Run",
      attack: "Attack_Slash",
      die: "Death",
    });
    expect(graph.has("jump")).toBe(false);
    expect(graph.has("Run_Back")).toBe(true); // exact clip names stay addressable
    expect(graph.getTelemetry()).toMatchObject({ activeState: "idle", clipCount: 6, isOneShotActive: false });
    graph.dispose();
  });

  it("crossfades base locomotion smoothly through the mixer", () => {
    const { root, bone, clips } = makeActor();
    const graph = createActorAnimationGraph(root, clips);
    graph.update(0.05);
    expect(bone.position.x).toBeCloseTo(0, 5);
    expect(graph.transitionTo("walk", { fadeSec: 0.4 })).toBe(true);
    graph.update(0.2);
    expect(bone.position.x).toBeGreaterThan(0.2);
    expect(bone.position.x).toBeLessThan(0.8);
    for (let i = 0; i < 10; i++) graph.update(0.05);
    expect(bone.position.x).toBeCloseTo(1, 3);
    const telemetry = graph.update(0.016);
    expect(telemetry).toMatchObject({ activeState: "walk", activeClipName: "Armature|Walk_Loop", isOneShotActive: false });
    // Re-requesting the active state every frame is a no-op (no restart pops).
    const action = graph.getAction("walk")!;
    const time = action.time;
    graph.transitionTo("walk");
    expect(action.time).toBe(time);
    expect(graph.transitionTo("nonexistent")).toBe(false);
    graph.dispose();
  });

  it("plays one-shots with normalized-time events on the ContactBus, queues base changes, and blends back", () => {
    const { root, bone, clips } = makeActor();
    const bus = new ContactBus();
    const onEvent = vi.fn();
    const graph = createActorAnimationGraph(root, clips, { bus, onEvent });
    graph.update(0.05);
    const onComplete = vi.fn();
    const hit = vi.fn();
    expect(graph.playOneShot("attack", {
      fadeIn: 0.05,
      fadeOut: 0.15,
      events: [{ at: 0.5, name: "slash-hit", callback: hit, contact: { kind: "hazard_hit", intensity: 0.8 } }],
      onComplete,
    })).toBe(true);
    graph.update(0.2);
    expect(graph.getTelemetry()).toMatchObject({ activeState: "attack", isOneShotActive: true });
    expect(graph.transitionTo("run")).toBe(true); // queued, does not interrupt the attack
    expect(graph.getTelemetry()).toMatchObject({ activeState: "attack", baseState: "run" });
    expect(hit).not.toHaveBeenCalled();
    graph.update(0.4);
    expect(hit).toHaveBeenCalledTimes(1);
    expect(bone.position.y).toBeGreaterThan(0.9);
    expect(bus.count()).toBe(1);
    expect(bus.recent(1)[0]).toMatchObject({ kind: "hazard_hit", intensity: 0.8, tag: "slash-hit" });
    for (let i = 0; i < 20; i++) graph.update(0.05);
    expect(onComplete).toHaveBeenCalledWith("attack");
    expect(hit).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledTimes(1);
    const tel = graph.getTelemetry();
    expect(tel).toMatchObject({ activeState: "run", activeClipName: "Run", isOneShotActive: false, firedEventCount: 1 });
    expect(bone.position.x).toBeCloseTo(3, 2);
    expect(bone.position.y).toBeCloseTo(0, 2);
    graph.dispose();
  });

  it("holds the final death pose and fully disposes the mixer", () => {
    const { root, bone, clips } = makeActor();
    const graph = createActorAnimationGraph(root, clips);
    graph.update(0.05);
    graph.playOneShot("die", { fadeIn: 0 });
    for (let i = 0; i < 20; i++) graph.update(0.05);
    expect(graph.getTelemetry()).toMatchObject({ activeState: "die", isOneShotActive: false });
    expect(bone.position.y).toBeCloseTo(-1, 3);
    graph.transitionTo("idle", { fadeSec: 0.1 });
    for (let i = 0; i < 10; i++) graph.update(0.05);
    expect(bone.position.y).toBeCloseTo(0, 3);
    const stopSpy = vi.spyOn(graph.mixer, "stopAllAction");
    graph.dispose();
    graph.dispose();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(() => graph.update(0.1)).not.toThrow();
    expect(graph.transitionTo("walk")).toBe(false);
  });

  it("resumes the base loop when it shares the one-shot's clip", () => {
    const { root, clips } = makeActor();
    const graph = createActorAnimationGraph(root, clips, { clipMap: { attack: clips[0]!.name } });
    expect(graph.playOneShot("attack", { fadeIn: 0 })).toBe(true);
    for (let i = 0; i < 36; i++) graph.update(0.05);
    expect(graph.getTelemetry()).toMatchObject({ activeState: "idle", isOneShotActive: false });
    expect(graph.getAction("idle")?.isRunning()).toBe(true);
    expect(graph.getAction("idle")?.getEffectiveWeight()).toBe(1);
    graph.dispose();
    expect(graph.getAction("idle")).toBeNull();
  });

  it("supports explicit clip maps and single-clip idle fallback", () => {
    const { root, clips } = makeActor();
    const mapped = createActorAnimationGraph(root, clips, { clipMap: { idle: "Run_Back", sprint: "Run" }, initialState: null });
    expect(mapped.bindings.idle).toBe("Run_Back");
    expect(mapped.getTelemetry().activeState).toBeNull();
    expect(mapped.transitionTo("sprint")).toBe(true);
    expect(mapped.getTelemetry().activeClipName).toBe("Run");
    mapped.dispose();
    const singleRoot = new THREE.Group();
    const singleBone = new THREE.Bone();
    singleBone.name = "Bone";
    singleRoot.add(singleBone);
    const single = createActorAnimationGraph(singleRoot, [new THREE.AnimationClip("Take 001", 1, [track([0, 1], [0, 1])])]);
    expect(single.bindings.idle).toBe("Take 001");
    single.dispose();
  });
});

describe("configured GLTF loader & GLB animations", () => {
  it("synchronously attaches meshopt support (eager or cached) and can opt out", async () => {
    const immediateLoader = createConfiguredGltfLoader();
    const immediateAttached = (immediateLoader as unknown as { meshoptDecoder: { supported?: boolean } | null }).meshoptDecoder;
    const immediateDraco = (immediateLoader as unknown as { dracoLoader: { decodeDracoFile?: unknown } | null }).dracoLoader;
    if (typeof WebAssembly === "object") {
      expect(immediateAttached?.supported).toBe(true);
      expect(typeof immediateDraco?.decodeDracoFile).toBe("function");
    }
    const decoder = await loadMeshoptDecoder();
    const cachedLoader = createConfiguredGltfLoader();
    const plain = createConfiguredGltfLoader({ meshopt: false, draco: false });
    const attached = (cachedLoader as unknown as { meshoptDecoder: unknown }).meshoptDecoder;
    if (typeof WebAssembly === "object") {
      expect(decoder).not.toBeNull();
      expect(attached).toBe(decoder);
    }
    expect((plain as unknown as { meshoptDecoder: unknown }).meshoptDecoder ?? null).toBeNull();
    expect((plain as unknown as { dracoLoader: unknown }).dracoLoader ?? null).toBeNull();
  });

  it("preserves gltf.animations on LoadedGlbAsset for createActorAnimationGraph", async () => {
    const { root, clips } = makeActor();
    const fakeGltf = {
      scene: root,
      scenes: [root],
      animations: clips,
      parser: { associations: new Map(), json: { nodes: [] } },
    } as unknown as GLTF;
    const origWindow = globalThis.window;
    vi.stubGlobal("window", {});
    const spy = vi.spyOn(GLTFLoader.prototype, "loadAsync").mockResolvedValue(fakeGltf);
    try {
      const handle = loadActorWithContract({ glbUrl: "hero.glb" });
      expect(handle.getState().animations).toEqual([]);
      const loaded = await handle.ready;
      expect(loaded.status).toBe("loaded");
      expect(loaded.animations).toHaveLength(clips.length);
      const graph = createActorAnimationGraph(loaded.root, loaded.animations);
      expect(graph.bindings.run).toBe("Run");
      graph.dispose();
      handle.dispose();
    } finally {
      spy.mockRestore();
      if (origWindow === undefined) vi.unstubAllGlobals();
      else vi.stubGlobal("window", origWindow);
    }
  });
});
