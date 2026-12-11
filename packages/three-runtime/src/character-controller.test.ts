import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { describe, expect, it, vi } from "vitest";
import { buildAnimatedSkinnedHumanoidGlb } from "../../core/src/humanoid-glb.fixture.js";
import { optimizeGlbZeroBlender } from "../../core/src/glb-wasm-optimizer.js";
import { ContactBus } from "./contact-bus.js";
import {
  cloneCharacterVisual,
  createCharacterAnimationController,
  type CharacterAnimationMarkerEvent,
} from "./character-controller.js";
import { createStylizedArticulatedRig } from "./rig-ik.js";
import { VOXA_HUMANOID_52_EXPECTED_PARENT } from "./voxa-humanoid-skeleton.js";

function makeTrack(boneName: string, times: number[], xs: number[], ys?: number[]): THREE.VectorKeyframeTrack {
  const values: number[] = [];
  times.forEach((_, i) => values.push(xs[i] ?? 0, ys?.[i] ?? 0, 0));
  return new THREE.VectorKeyframeTrack(`${boneName}.position`, times, values);
}

function makeSkinnedFighterTemplate() {
  const root = new THREE.Group();
  root.name = "FighterTemplate";
  const hips = new THREE.Bone();
  hips.name = "hips";
  const spine = new THREE.Bone();
  spine.name = "spine";
  spine.position.set(0, 0.5, 0);
  const spine2 = new THREE.Bone();
  spine2.name = "spine2";
  spine2.position.set(0, 0.35, 0);
  const head = new THREE.Bone();
  head.name = "head";
  head.position.set(0, 0.3, 0);
  const upperarmR = new THREE.Bone();
  upperarmR.name = "upperarm_r";
  upperarmR.position.set(-0.25, 0.2, 0);
  const handR = new THREE.Bone();
  handR.name = "hand_r";
  handR.position.set(-0.35, 0, 0);
  const thighL = new THREE.Bone();
  thighL.name = "thigh_l";
  thighL.position.set(0.12, -0.1, 0);
  const footL = new THREE.Bone();
  footL.name = "foot_l";
  footL.position.set(0, -0.75, 0);

  hips.add(spine, thighL);
  spine.add(spine2);
  spine2.add(head, upperarmR);
  upperarmR.add(handR);
  thighL.add(footL);

  const geo = new THREE.BoxGeometry(0.5, 1.75, 0.35);
  geo.translate(0, 0.875, 0);
  const posCount = geo.getAttribute("position").count;
  const skinIndices = new Uint16Array(posCount * 4);
  const skinWeights = new Float32Array(posCount * 4);
  for (let i = 0; i < posCount; i++) {
    skinIndices[i * 4] = 0;
    skinWeights[i * 4] = 1;
  }
  geo.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(skinIndices, 4));
  geo.setAttribute("skinWeight", new THREE.Float32BufferAttribute(skinWeights, 4));

  const mesh = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial());
  mesh.name = "FighterMesh";
  const skeleton = new THREE.Skeleton([hips, spine, spine2, head, upperarmR, handR, thighL, footL]);
  mesh.add(hips);
  mesh.bind(skeleton);
  root.add(mesh);

  const clips = [
    new THREE.AnimationClip("Combat_Idle", 1.0, [makeTrack("spine2", [0, 1], [0, 0], [0.35, 0.37])]),
    new THREE.AnimationClip("Walk_Forward", 1.0, [makeTrack("spine2", [0, 1], [0.1, 0.1], [0.35, 0.35])]),
    new THREE.AnimationClip("Run_Sprint", 1.0, [makeTrack("spine2", [0, 1], [0.3, 0.3], [0.35, 0.35])]),
    new THREE.AnimationClip("Guard_Block", 1.0, [makeTrack("spine2", [0, 1], [-0.15, -0.15], [0.30, 0.30])]),
    new THREE.AnimationClip("Attack_Light_Jab", 0.5, [makeTrack("hand_r", [0, 0.25, 0.5], [-0.35, -0.35, -0.35], [0, 0.45, 0])]),
    new THREE.AnimationClip("Attack_Heavy_Cleave", 0.7, [makeTrack("hand_r", [0, 0.35, 0.7], [-0.35, -0.35, -0.35], [0, 0.85, 0])]),
    new THREE.AnimationClip("Special_Finisher", 0.9, [makeTrack("hand_r", [0, 0.45, 0.9], [-0.35, -0.35, -0.35], [0, 1.2, 0])]),
    new THREE.AnimationClip("Hit_React", 0.4, [makeTrack("head", [0, 0.2, 0.4], [0, -0.12, 0], [0.3, 0.3, 0.3])]),
    new THREE.AnimationClip("KO_Fall", 0.6, [makeTrack("hips", [0, 0.6], [0, 0], [0, -0.7])]),
  ];

  return { root, clips };
}

function makeStaticBoxActor(): THREE.Group {
  const root = new THREE.Group();
  root.name = "StaticPropActor";
  const geo = new THREE.BoxGeometry(0.6, 1.8, 0.4);
  geo.translate(0, 0.9, 0);
  root.add(new THREE.Mesh(geo, new THREE.MeshStandardMaterial()));
  return root;
}

describe("createCharacterAnimationController", () => {
  it("runs a deterministic fixed-tick combat state machine immune to frame drops and hit-stop", () => {
    const moves = {
      light: {
        startupTicks: 4,
        activeTicks: 4,
        recoveryTicks: 8,
        cancelFromTick: 8,
        markers: [{ tickOffset: 2, name: "swing_whoosh" }],
      },
      heavy: { startupTicks: 8, activeTicks: 5, recoveryTicks: 10 },
    };

    const runTrace = (ticks: readonly number[]) => {
      const { root, clips } = makeSkinnedFighterTemplate();
      const fighter = createCharacterAnimationController({
        visualRoot: root,
        clips,
        moves,
        strictClipBinding: true,
      });
      const events: CharacterAnimationMarkerEvent[] = [];
      fighter.onMarker((e) => events.push(e));

      fighter.stepFixed({ tick: 0, dt: 1 / 60, hitStopped: false });
      expect(fighter.playAction({ kind: "light", actionId: "atk-01" })).toBe(true);
      // Un-cancelable during startup/active: duplicate playAction must be rejected without restarting!
      expect(fighter.playAction({ kind: "heavy", actionId: "atk-02" })).toBe(false);

      let prev = 0;
      for (const t of ticks) {
        fighter.stepFixed({ tick: t, dt: Math.max(1, t - prev) / 60, hitStopped: false });
        prev = t;
      }
      fighter.dispose();
      return events.map((e) => ({ type: e.type, name: e.name, simTick: e.simTick, actionId: e.actionId }));
    };

    // Smooth 60 Hz step-by-step vs severe frame drops skipping straight across the active window!
    const smoothTicks = Array.from({ length: 20 }, (_, i) => i + 1);
    const jitterTicks = [2, 6, 11, 18, 20];
    const smoothEvents = runTrace(smoothTicks);
    const jitterEvents = runTrace(jitterTicks);

    expect(smoothEvents).toEqual([
      { type: "action_start", name: "action_start", simTick: 0, actionId: "atk-01" },
      { type: "custom", name: "swing_whoosh", simTick: 2, actionId: "atk-01" },
      { type: "active_window_open", name: "active_window_open", simTick: 4, actionId: "atk-01" },
      { type: "active_window_close", name: "active_window_close", simTick: 8, actionId: "atk-01" },
      { type: "action_complete", name: "action_complete", simTick: 16, actionId: "atk-01" },
    ]);
    expect(jitterEvents).toEqual(smoothEvents);

    // Hit-stop freezes combat tick progression and shifts close/complete by exact hit-stop ticks
    const { root, clips } = makeSkinnedFighterTemplate();
    const fighter = createCharacterAnimationController({ visualRoot: root, clips, moves });
    const hsEvents: CharacterAnimationMarkerEvent[] = [];
    fighter.onMarker((e) => hsEvents.push(e));
    fighter.stepFixed({ tick: 0, dt: 1 / 60 });
    fighter.playAction({ kind: "light", actionId: "hs-1" });
    for (let t = 1; t <= 4; t++) fighter.stepFixed({ tick: t, dt: 1 / 60, hitStopped: false });
    expect(fighter.getAnimationDiagnostics().activeWindowOpen).toBe(true);
    // 3 ticks of hit-stop: elapsed stays frozen at 4!
    for (let t = 5; t <= 7; t++) {
      const diag = fighter.stepFixed({ tick: t, dt: 1 / 60, hitStopped: true });
      expect(diag.hitStopped).toBe(true);
      expect(diag.actionElapsedTicks).toBe(4);
      expect(diag.activeWindowOpen).toBe(true);
    }
    for (let t = 8; t <= 22; t++) fighter.stepFixed({ tick: t, dt: 1 / 60, hitStopped: false });
    expect(hsEvents.find((e) => e.type === "active_window_open")?.simTick).toBe(4);
    expect(hsEvents.find((e) => e.type === "active_window_close")?.simTick).toBe(11);
    expect(hsEvents.find((e) => e.type === "action_complete")?.simTick).toBe(19);
    fighter.dispose();
  });

  it("enforces priority (ko > hit > cancel-gated attacks > block > locomotion), zero stale markers on cancel/KO/reset, and deduplicated ContactBus hits", () => {
    const { root, clips } = makeSkinnedFighterTemplate();
    const bus = new ContactBus();
    const fighter = createCharacterAnimationController({
      visualRoot: root,
      clips,
      contactBus: bus,
      moves: {
        light: { startupTicks: 2, activeTicks: 4, recoveryTicks: 6, cancelFromTick: 5 },
        heavy: { startupTicks: 4, activeTicks: 4, recoveryTicks: 8 },
        hit: { startupTicks: 0, activeTicks: 0, recoveryTicks: 6 },
        ko: { startupTicks: 0, activeTicks: 0, recoveryTicks: 10 },
      },
    });
    const events: CharacterAnimationMarkerEvent[] = [];
    fighter.onMarker((e) => events.push(e));

    // Locomotion & block
    fighter.stepFixed({ tick: 0, dt: 1 / 60 });
    expect(fighter.getAnimationDiagnostics().activeState).toBe("idle");
    fighter.setLocomotion({ speed: 1.5, guarding: false });
    expect(fighter.stepFixed({ tick: 1, dt: 1 / 60 }).activeState).toBe("move");
    fighter.setLocomotion({ speed: 5.0, guarding: false });
    expect(fighter.stepFixed({ tick: 2, dt: 1 / 60 }).activeState).toBe("run");
    fighter.setLocomotion({ speed: 5.0, guarding: true });
    expect(fighter.stepFixed({ tick: 3, dt: 1 / 60 }).activeState).toBe("block");

    // Attack opens active window at tick 5 (3 + 2), cancelable at elapsed 5 (tick 8)
    expect(fighter.playAction({ kind: "light", actionId: "combo-1" })).toBe(true);
    for (let t = 4; t <= 7; t++) fighter.stepFixed({ tick: t, dt: 1 / 60 });
    expect(fighter.playAction({ kind: "heavy", actionId: "combo-2" })).toBe(false); // elapsed=4 < cancelFromTick=5

    // Deduplicated ContactBus hit confirmation uses exact simTick (NOT mixer.time * 60!)
    expect(fighter.confirmHit({ actionId: "combo-1", targetId: "enemy-p2", simTick: 7 })).toBe(true);
    expect(fighter.confirmHit({ actionId: "combo-1", targetId: "enemy-p2", simTick: 8 })).toBe(false); // deduped!
    expect(bus.count()).toBe(1);
    expect(bus.recent(1)[0]).toMatchObject({
      tick: 7,
      objectId: "enemy-p2",
      tag: "combo-1:enemy-p2",
    });

    // At tick 8 (elapsed = 5), cancel into heavy succeeds and closes combo-1 cleanly with ZERO stale combo-1 markers
    fighter.stepFixed({ tick: 8, dt: 1 / 60 });
    expect(fighter.playAction({ kind: "heavy", actionId: "combo-2" })).toBe(true);
    // Interrupt heavy with hitstun mid-active window
    for (let t = 9; t <= 13; t++) fighter.stepFixed({ tick: t, dt: 1 / 60 });
    expect(fighter.getAnimationDiagnostics().activeWindowOpen).toBe(true);
    expect(fighter.playAction({ kind: "hit", actionId: "hit-1" })).toBe(true);
    // Attack cannot interrupt hitstun
    expect(fighter.playAction({ kind: "light", actionId: "blocked-by-hit" })).toBe(false);
    // KO interrupts hitstun and holds until reset()
    expect(fighter.playAction({ kind: "ko", actionId: "ko-1" })).toBe(true);
    for (let t = 14; t <= 30; t++) fighter.stepFixed({ tick: t, dt: 1 / 60 });
    expect(fighter.getAnimationDiagnostics()).toMatchObject({
      activeState: "ko",
      actionPhase: "ko-hold",
      isKo: true,
    });
    expect(fighter.playAction({ kind: "light", actionId: "after-ko" })).toBe(false);
    expect(fighter.playAction({ kind: "hit", actionId: "hit-after-ko" })).toBe(false);
    // No stale completion events from cancelled combo-1 or interrupted combo-2
    expect(events.some((e) => e.actionId === "combo-1" && e.type === "action_complete")).toBe(false);
    expect(events.some((e) => e.actionId === "combo-2" && e.type === "action_complete")).toBe(false);

    // reset() clears KO hold, restores idle, and resets confirmed-hit dedupe
    fighter.reset();
    expect(fighter.getAnimationDiagnostics()).toMatchObject({
      activeState: "idle",
      isKo: false,
      actionPhase: "none",
      activeWindowOpen: false,
    });
    expect(fighter.playAction({ kind: "light", actionId: "combo-1" })).toBe(true);
    expect(fighter.confirmHit({ actionId: "combo-1", targetId: "enemy-p2", simTick: 2 })).toBe(true);

    fighter.dispose();
  });

  it("uses each crossed marker's tick for callback-driven cancels and confirmed hits", () => {
    const run = (ticks: readonly number[]) => {
      const bus = new ContactBus();
      const fighter = createCharacterAnimationController({
        visualRoot: makeStaticBoxActor(), contactBus: bus,
        moves: {
          light: { startupTicks: 2, activeTicks: 5, recoveryTicks: 5, cancelFromTick: 3,
            markers: [{ tickOffset: 3, name: "chain" }, { tickOffset: 4, name: "stale" }] },
          heavy: { startupTicks: 1, activeTicks: 2, recoveryTicks: 2 },
        },
      });
      const trace: Array<[string, string, number, number]> = [];
      fighter.onMarker((event) => {
        trace.push([event.name, event.actionId, event.simTick, event.elapsedTicks]);
        if (event.type === "active_window_open") {
          fighter.confirmHit({ targetId: "opponent" });
          fighter.confirmHit({ targetId: "opponent" });
        }
        if (event.name === "chain") {
          fighter.playAction({ kind: "heavy", actionId: "follow-up" });
        }
      });
      fighter.stepFixed({ tick: 10, dt: 0 });
      fighter.playAction({ kind: "light", actionId: "first" });
      for (const tick of ticks) fighter.stepFixed({ tick, dt: 1 / 120, hitStopped: tick === 13 || tick === 14 });
      fighter.dispose();
      return { trace, hits: bus.recent().map(({ actionId, targetId, simTick }) => ({ actionId, targetId, simTick })) };
    };
    const smooth = run([11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
    expect(run([12, 14, 14, 12, 21])).toEqual(smooth);
    expect(smooth.hits).toEqual([
      { actionId: "first", targetId: "opponent", simTick: 12 },
      { actionId: "follow-up", targetId: "opponent", simTick: 16 },
    ]);
    expect(smooth.trace).toContainEqual(["active_window_close", "first", 15, 3]);
    expect(smooth.trace).toContainEqual(["action_complete", "follow-up", 20, 5]);
    expect(smooth.trace.some(([name]) => name === "stale")).toBe(false);
  });

  it("binds UUID tracks on cloned visuals without sharing skeletons, then holds the final KO pose", () => {
    const { root } = makeSkinnedFighterTemplate();
    const hand = root.getObjectByName("hand_r")!;
    const clips = [new THREE.AnimationClip("KO", 0.25, [makeTrack(hand.uuid, [0, 0.25], [-0.35, -0.35], [0, 1])])];
    const opts = { visualRoot: root, clips, cloneVisual: true, strictClipBinding: true, defaultFadeSec: 0 };
    const first = createCharacterAnimationController(opts);
    const second = createCharacterAnimationController(opts);
    const ownedSkeleton = (first.visualRoot.getObjectByName("FighterMesh") as THREE.SkinnedMesh).skeleton;
    const dispose = vi.spyOn(ownedSkeleton, "dispose");
    const sourceSkeleton = (root.getObjectByName("FighterMesh") as THREE.SkinnedMesh).skeleton;
    const sourceDispose = vi.spyOn(sourceSkeleton, "dispose");
    first.stepFixed({ tick: 0, dt: 0 });
    first.playAction({ kind: "ko" });
    first.stepFixed({ tick: 15, dt: 0 });
    expect(first.visualRoot.getObjectByName("hand_r")!.position.y).toBeCloseTo(0.5);
    first.stepFixed({ tick: 30, dt: 0 });
    first.stepFixed({ tick: 40, dt: 1 / 60 });
    expect(first.getAnimationDiagnostics().actionPhase).toBe("ko-hold");
    expect(first.visualRoot.getObjectByName("hand_r")!.position.y).toBeCloseTo(1);
    expect(second.visualRoot.getObjectByName("hand_r")!.position.y).toBeCloseTo(0);
    expect(clips[0]!.tracks[0]!.name).toBe(`${hand.uuid}.position`);
    first.dispose();
    expect(first.presentationPivot.parent).toBeNull();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(sourceDispose).not.toHaveBeenCalled();
    second.dispose();
  });

  it("loads the normalized rig and morph animation in GLTFLoader with equivalent posed vertices and hand sockets", async () => {
    const load = (bytes: Uint8Array) => new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "");
    for (const layout of ["sibling-roots", "nested-wrappers"] as const) {
      const bytes = buildAnimatedSkinnedHumanoidGlb({ layout, offset: [1.4, -0.45, -0.9], scale: 0.6 });
      const normalized = await optimizeGlbZeroBlender(bytes, { targetHeightMeters: 1.9, draco: false });
      const [raw, result] = await Promise.all([load(bytes), load(normalized.bytes)]);
      expect(result.animations.map((clip) => clip.tracks.length)).toEqual([4, 4]);
      const mesh = (scene: THREE.Object3D) => scene.getObjectByName("HumanoidHero") as THREE.SkinnedMesh;
      const targetMesh = mesh(result.scene);
      result.scene.updateMatrixWorld(true);
      const ground = targetMesh.getVertexPosition(0, new THREE.Vector3()).applyMatrix4(targetMesh.matrixWorld);
      expect(ground.y).toBeCloseTo(0, 3);
      const transform = result.scene.getObjectByName("pm_normalized_root")!.matrixWorld;
      for (const name of ["Idle", "Attack"]) {
        const mixers = [raw, result].map(({ scene, animations }) => {
          const mix = new THREE.AnimationMixer(scene);
          mix.clipAction(animations.find((clip) => clip.name === name)!).play();
          return mix;
        });
        for (const t of [0, 0.18, 0.36, 0.5]) {
          mixers.forEach((mix) => mix.setTime(t));
          raw.scene.updateMatrixWorld(true);
          result.scene.updateMatrixWorld(true);
          const sourceMesh = mesh(raw.scene);
          for (const vertex of [0, 49, 106, 171]) {
            const before = sourceMesh.getVertexPosition(vertex, new THREE.Vector3()).applyMatrix4(sourceMesh.matrixWorld).applyMatrix4(transform);
            const after = targetMesh.getVertexPosition(vertex, new THREE.Vector3()).applyMatrix4(targetMesh.matrixWorld);
            expect(before.distanceTo(after)).toBeLessThan(0.001);
          }
          const sourceHand = raw.scene.getObjectByName("hand_item_r")!.getWorldPosition(new THREE.Vector3()).applyMatrix4(transform);
          const targetHand = result.scene.getObjectByName("hand_item_r")!.getWorldPosition(new THREE.Vector3());
          expect(sourceHand.distanceTo(targetHand)).toBeLessThan(0.001);
        }
        mixers.forEach((mix) => mix.stopAllAction());
      }
    }
  });

  it("strictClipBinding NEVER guesses an unrelated single clip as idle, and falls back to procedural-rig cleanly without overwriting active clips", () => {
    const rig = createStylizedArticulatedRig();
    const unrelatedSingleClip = new THREE.AnimationClip("Take 001", 1.0, [
      makeTrack("spine", [0, 1], [0, 0.25]),
    ]);

    const strictFighter = createCharacterAnimationController({
      visualRoot: rig,
      clips: [unrelatedSingleClip],
      strictClipBinding: true,
    });
    const diag = strictFighter.getAnimationDiagnostics();
    expect(diag.clipBindings.idle).toBeUndefined();
    expect(diag.slotSources.idle).toBe("procedural-rig");
    expect(diag.slotSources.light).toBe("procedural-rig");
    expect(diag.simplifiedMotion).toBe(true);

    // Procedural-rig drives bounded bone motion during light attack & block
    strictFighter.stepFixed({ tick: 0, dt: 1 / 60 });
    strictFighter.playAction({ kind: "light", actionId: "rig-jab" });
    for (let t = 1; t <= 6; t++) strictFighter.stepFixed({ tick: t, dt: 1 / 60 });
    const rightArm = rig.getObjectByName("upperarm_r")!;
    expect(Math.abs(rightArm.rotation.x)).toBeGreaterThan(0.2);

    strictFighter.dispose();

    // Non-strict mode still allows single-clip idle fallback when not a combat clip
    const relaxedRig = createStylizedArticulatedRig();
    const relaxed = createCharacterAnimationController({
      visualRoot: relaxedRig,
      clips: [unrelatedSingleClip],
      strictClipBinding: false,
    });
    expect(relaxed.getAnimationDiagnostics().clipBindings.idle).toBe("Take 001");
    expect(relaxed.getAnimationDiagnostics().slotSources.idle).toBe("clip");
    relaxed.dispose();
  });

  it("animates unrigged/static GLBs strictly on presentationPivot (procedural-root) without mutating simulationRoot", () => {
    const simRoot = new THREE.Group();
    simRoot.position.set(3.5, 0, -1.25);
    simRoot.rotation.set(0, 0.5, 0);
    const staticVisual = makeStaticBoxActor();
    simRoot.add(staticVisual);

    const fighter = createCharacterAnimationController({
      simulationRoot: simRoot,
      visualRoot: staticVisual,
      clips: [],
    });

    const initDiag = fighter.getAnimationDiagnostics();
    expect(initDiag.hasRiggedBones).toBe(false);
    expect(initDiag.slotSources.idle).toBe("procedural-root");
    expect(initDiag.slotSources.light).toBe("procedural-root");
    expect(initDiag.slotSources.ko).toBe("procedural-root");

    // Idle breathing, attack lunge, hit recoil, KO fall animate presentationPivot while simulationRoot stays bit-exact!
    fighter.stepFixed({ tick: 0, dt: 1 / 60 });
    fighter.playAction({ kind: "heavy", actionId: "static-heavy" });
    for (let t = 1; t <= 12; t++) fighter.stepFixed({ tick: t, dt: 1 / 60 });
    expect(fighter.presentationPivot.position.z).toBeGreaterThan(0.05);
    expect(simRoot.position.x).toBe(3.5);
    expect(simRoot.position.y).toBe(0);
    expect(simRoot.position.z).toBe(-1.25);
    expect(simRoot.rotation.y).toBe(0.5);

    fighter.playAction({ kind: "ko", actionId: "static-ko" });
    for (let t = 13; t <= 50; t++) fighter.stepFixed({ tick: t, dt: 1 / 60 });
    expect(fighter.presentationPivot.rotation.x).toBeLessThan(-1.0);
    expect(simRoot.position.x).toBe(3.5);
    expect(simRoot.rotation.x).toBe(0);

    fighter.reset();
    expect(fighter.presentationPivot.rotation.x).toBeCloseTo(0, 4);
    expect(fighter.presentationPivot.position.z).toBeCloseTo(0, 4);
    fighter.dispose();
  });

  it("isolates two fighters cloned from the same skinned GLB template & shared clips with independent skeletons/mixers and zero-leak dispose", () => {
    const template = makeSkinnedFighterTemplate();
    const p1Root = cloneCharacterVisual(template.root);
    const p2Root = cloneCharacterVisual(template.root);

    const p1 = createCharacterAnimationController({
      visualRoot: p1Root,
      clips: template.clips,
      strictClipBinding: true,
    });
    const p2 = createCharacterAnimationController({
      visualRoot: p2Root,
      clips: template.clips,
      strictClipBinding: true,
    });

    p1.stepFixed({ tick: 0, dt: 1 / 60 });
    p2.stepFixed({ tick: 0, dt: 1 / 60 });

    // P1 attacks while P2 stays idle
    p1.playAction({ kind: "heavy", actionId: "p1-heavy" });
    for (let t = 1; t <= 20; t++) {
      p1.stepFixed({ tick: t, dt: 1 / 60 });
      p2.stepFixed({ tick: t, dt: 1 / 60 });
    }

    const p1Hand = p1Root.getObjectByName("hand_r")!;
    const p2Hand = p2Root.getObjectByName("hand_r")!;
    expect(p1Hand).not.toBe(p2Hand);
    expect(p1Hand.position.y).toBeGreaterThan(0.3);
    expect(p2Hand.position.y).toBeCloseTo(0, 4);
    expect(p1.getAnimationDiagnostics().activeState).toBe("heavy");
    expect(p2.getAnimationDiagnostics().activeState).toBe("idle");

    // Socket attachment & idempotent dispose without disposing caller weapon
    const weaponGeo = new THREE.BoxGeometry(0.1, 0.7, 0.1);
    const weaponMat = new THREE.MeshStandardMaterial();
    const geoDispose = vi.spyOn(weaponGeo, "dispose");
    const sword = new THREE.Mesh(weaponGeo, weaponMat);
    const att = p1.attachToSocket("rightHand", sword, { position: [0, 0.1, 0] });
    expect(att.attached).toBe(true);
    expect(p1.getSocket("rightHand")).toBe(att.socket);

    p1.dispose();
    p2.dispose();
    expect(att.attached).toBe(false);
    expect(geoDispose).not.toHaveBeenCalled();
    weaponGeo.dispose();
    weaponMat.dispose();
  });

  it("strips confirmed horizontal XZ locomotion root motion while keeping vertical pelvis bob", () => {
    const { root } = makeSkinnedFighterTemplate();
    const rootMotionClip = new THREE.AnimationClip("Run_RootMotion", 1.0, [
      new THREE.VectorKeyframeTrack("hips.position", [0, 0.5, 1.0], [
        0, 0.9, 0,
        0.5, 1.05, 1.8,
        1.0, 0.9, 3.6,
      ]),
    ]);
    const fighter = createCharacterAnimationController({
      visualRoot: root,
      clips: [rootMotionClip],
      clipMap: { run: "Run_RootMotion" },
      strictClipBinding: true,
    });
    fighter.setLocomotion({ speed: 5.0 });
    for (let t = 0; t <= 30; t++) fighter.stepFixed({ tick: t, dt: 1 / 60 });

    const hips = root.getObjectByName("hips")!;
    expect(Math.abs(hips.position.x)).toBeLessThan(1e-4);
    expect(Math.abs(hips.position.z)).toBeLessThan(1e-4);
    expect(hips.position.y).toBeGreaterThan(0.95); // vertical bob preserved!
    // Original clip was NOT mutated
    expect(rootMotionClip.tracks[0]!.values[8]).toBeCloseTo(3.6, 4);
    fighter.dispose();
  });

  it("preserves combat tick, active action state, and attached weapons across rebindVisual() hot-swap", () => {
    const placeholder = makeStaticBoxActor();
    const fighter = createCharacterAnimationController({
      visualRoot: placeholder,
      clips: [],
      moves: { light: { startupTicks: 4, activeTicks: 4, recoveryTicks: 8 } },
    });
    const weapon = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.5, 0.1), new THREE.MeshStandardMaterial());
    const att = fighter.attachToSocket("rightHand", weapon, { position: [0, 0.05, 0.1] });
    expect(fighter.getAnimationDiagnostics().slotSources.light).toBe("procedural-root");

    fighter.stepFixed({ tick: 0, dt: 1 / 60 });
    fighter.playAction({ kind: "light", actionId: "swap-atk" });
    fighter.stepFixed({ tick: 1, dt: 1 / 60 });
    fighter.stepFixed({ tick: 2, dt: 1 / 60 });
    expect(fighter.getAnimationDiagnostics().actionElapsedTicks).toBe(2);

    // Hot-swap in a real skinned GLB mid-attack!
    const { root: loadedGlb, clips } = makeSkinnedFighterTemplate();
    fighter.rebindVisual(loadedGlb, { clips });
    const afterSwap = fighter.getAnimationDiagnostics();
    expect(afterSwap.activeState).toBe("light");
    expect(afterSwap.actionId).toBe("swap-atk");
    expect(afterSwap.actionElapsedTicks).toBe(2);
    expect(afterSwap.slotSources.light).toBe("clip");
    expect(afterSwap.socketSources.rightHand).toBe("bone");
    expect(att.attached).toBe(true);
    expect(weapon.parent).toBe(fighter.getSocket("rightHand"));

    // Active window still opens at exact tick 4!
    const markers: CharacterAnimationMarkerEvent[] = [];
    fighter.onMarker((e) => markers.push(e));
    fighter.stepFixed({ tick: 3, dt: 1 / 60 });
    fighter.stepFixed({ tick: 4, dt: 1 / 60 });
    expect(markers.some((m) => m.type === "active_window_open" && m.simTick === 4)).toBe(true);

    fighter.dispose();
    weapon.geometry.dispose();
    weapon.material.dispose();
  });

  it("maps Voxa 52-bone (`bone_0..bone_51`) skeletons into procedural-rig fallback and strips horizontal locomotion root motion on `bone_0`", () => {
    const worldPos: Array<[number, number, number]> = new Array(52);
    worldPos[0] = [0, 0.92, 0];
    worldPos[1] = [0, 1.05, 0];
    worldPos[2] = [0, 1.20, 0];
    worldPos[3] = [0, 1.36, 0];
    worldPos[4] = [0, 1.50, 0];
    worldPos[5] = [0, 1.64, 0.01];
    const fillArm = (base: number, sx: number) => {
      worldPos[base] = [sx * 0.09, 1.42, 0];
      worldPos[base + 1] = [sx * 0.20, 1.40, 0];
      worldPos[base + 2] = [sx * 0.44, 1.38, 0];
      worldPos[base + 3] = [sx * 0.68, 1.36, 0.01];
      for (let f = 0; f < 5; f++) {
        const b = base + 4 + f * 3;
        worldPos[b] = [sx * 0.72, 1.36, 0.02 - f * 0.01];
        worldPos[b + 1] = [sx * 0.75, 1.355, 0.02 - f * 0.01];
        worldPos[b + 2] = [sx * 0.78, 1.35, 0.02 - f * 0.01];
      }
    };
    fillArm(6, 1);
    fillArm(25, -1);
    const fillLeg = (base: number, sx: number) => {
      worldPos[base] = [sx * 0.11, 0.88, 0];
      worldPos[base + 1] = [sx * 0.11, 0.48, 0];
      worldPos[base + 2] = [sx * 0.11, 0.08, -0.02];
      worldPos[base + 3] = [sx * 0.11, 0.02, 0.12];
    };
    fillLeg(44, 1);
    fillLeg(48, -1);

    const root = new THREE.Group();
    root.name = "Voxa52Character";
    const bones = Array.from({ length: 52 }, (_, i) => {
      const b = new THREE.Bone();
      b.name = `bone_${i}`;
      return b;
    });
    for (let i = 0; i < 52; i++) {
      const p = VOXA_HUMANOID_52_EXPECTED_PARENT[i]!;
      const [wx, wy, wz] = worldPos[i]!;
      const [px, py, pz] = p >= 0 ? worldPos[p]! : [0, 0, 0];
      bones[i]!.position.set(wx - px, wy - py, wz - pz);
      if (p >= 0) bones[p]!.add(bones[i]!);
      else root.add(bones[i]!);
    }

    const driftingRun = new THREE.AnimationClip("Run", 1.0, [
      new THREE.VectorKeyframeTrack("bone_0.position", [0, 0.5, 1.0], [0, 0.92, 0, 0.4, 0.99, 1.5, 0.8, 0.92, 3.0]),
    ]);

    const fighter = createCharacterAnimationController({
      visualRoot: root,
      clips: [driftingRun],
      strictClipBinding: true,
    });
    const diag = fighter.stepFixed({ tick: 1, dt: 1 / 60 });
    expect(diag.hasRiggedBones).toBe(true);
    expect(diag.mappedBoneCount).toBe(22);
    expect(diag.slotSources.idle).toBe("procedural-rig");
    expect(diag.slotSources.run).toBe("clip");
    expect(diag.socketSources.rightHand).toBe("bone");
    expect(diag.socketSources.leftHand).toBe("bone");
    expect(diag.socketSources.head).toBe("bone");
    expect(diag.socketSources.chest).toBe("bone");
    expect(diag.socketSources.leftFoot).toBe("bone");
    expect(diag.socketSources.rightFoot).toBe("bone");

    // Procedural-rig attack rotates real Voxa right upperarm (`bone_26`)
    expect(fighter.playAction({ kind: "light" })).toBe(true);
    const armRestX = bones[26]!.rotation.x;
    for (let tick = 2; tick <= 8; tick++) fighter.stepFixed({ tick, dt: 1 / 60 });
    expect(Math.abs(bones[26]!.rotation.x - armRestX)).toBeGreaterThan(0.1);

    // Locomotion root-motion stripping locks horizontal X/Z on `bone_0` while preserving Y bob
    fighter.reset();
    fighter.setLocomotion({ speed: 5.0 });
    for (let tick = 0; tick <= 30; tick++) fighter.stepFixed({ tick, dt: 1 / 60 });
    expect(Math.abs(bones[0]!.position.x)).toBeLessThan(1e-4);
    expect(Math.abs(bones[0]!.position.z)).toBeLessThan(1e-4);
    expect(bones[0]!.position.y).toBeGreaterThan(0.95);

    fighter.dispose();
  });
});
