import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  ContactBus,
  FrameTimeTracker,
  ProceduralHeightfield,
  SlopeGlideController,
  createFollowCamera3C,
  createContactVfxSystem,
  createHumanoidPoseController,
  createLayeredAudioEngine,
  createStylizedArticulatedRig,
  createSurfaceTrailSystem,
} from "./index.js";

describe("@pressmake/three-runtime", () => {
  it("runs deterministic slope-glide physics across identical seeds and clean resets", () => {
    const run = () => {
      const bus = new ContactBus();
      const terrain = new ProceduralHeightfield({ seed: 42, primarySurface: "sand", ridgeSurface: "stone" });
      const ctrl = new SlopeGlideController({ terrain, bus });
      for (let i = 0; i < 60; i++) {
        ctrl.step({ steer: 0.7, throttle: 1, brake: 0, boost: i >= 15 && i < 35, jump: i === 10 });
      }
      const mid = { ...ctrl.state };
      ctrl.reset();
      for (let i = 0; i < 60; i++) {
        ctrl.step({ steer: 0.7, throttle: 1, brake: 0, boost: i >= 15 && i < 35, jump: i === 10 });
      }
      return { mid, replay: { ...ctrl.state }, eventCount: bus.count() };
    };

    const a = run();
    const b = run();
    expect(a.mid.x).toBeCloseTo(b.mid.x, 8);
    expect(a.mid.z).toBeCloseTo(b.mid.z, 8);
    expect(a.mid.fuel).toBeCloseTo(b.mid.fuel, 8);
    expect(a.replay.x).toBeCloseTo(a.mid.x, 8);
    expect(a.replay.z).toBeCloseTo(a.mid.z, 8);
    expect(a.eventCount).toBeGreaterThan(10);
  });

  it("changes turning arc measurably when turnGrip tuning slider changes", () => {
    const runWithGrip = (turnGrip: number) => {
      const bus = new ContactBus();
      const terrain = new ProceduralHeightfield({ seed: 77, primarySurface: "snow" });
      const ctrl = new SlopeGlideController({ terrain, bus, tuning: { turnGrip } });
      for (let i = 0; i < 45; i++) {
        ctrl.step({ steer: 1, throttle: 1, brake: 0, boost: false, jump: false });
      }
      return { heading: ctrl.state.heading, yawDelta: ctrl.state.cumulativeYawDelta, x: ctrl.state.x };
    };

    const soft = runWithGrip(0.6);
    const sharp = runWithGrip(1.8);
    expect(sharp.yawDelta).toBeGreaterThan(soft.yawDelta * 2.2);
    expect(Math.abs(sharp.heading)).toBeGreaterThan(Math.abs(soft.heading) * 2.2);
  });

  it("drives skeletal animation, enforceFootLock, surface trails, camera anti-occlusion, and audio from ContactBus", () => {
    const scene = new THREE.Scene();
    const bus = new ContactBus();
    const terrain = new ProceduralHeightfield({ seed: 99, primarySurface: "sand" });
    const ctrl = new SlopeGlideController({ terrain, bus });
    const trails = createSurfaceTrailSystem(scene, bus, { maxPoints: 120 });
    const audio = createLayeredAudioEngine(bus);
    const rig = createStylizedArticulatedRig();
    const pose = createHumanoidPoseController(rig);
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);
    const cam3c = createFollowCamera3C(camera, terrain, bus);

    for (let i = 0; i < 90; i++) {
      const st = ctrl.step({ steer: 0.6, throttle: 1, brake: 0, boost: i === 28, jump: i === 24 });
      const poseTel = pose.update(
        {
          speed: st.speed,
          carveAngle: st.carveAngle,
          grounded: st.grounded,
          airTime: st.airTime,
          boosting: st.boosting,
          landingCompression: st.lastLandingImpact,
          time: i / 60,
        },
        1 / 60,
      );
      cam3c.update(
        {
          x: st.x,
          y: st.y,
          z: st.z,
          heading: st.heading,
          speed: st.speed,
          carveAngle: st.carveAngle,
          boosting: st.boosting,
        },
        1 / 60,
      );
      audio.updateContinuous({
        speed: st.speed,
        carveIntensity: Math.abs(st.carveAngle),
        grounded: st.grounded,
        boosting: st.boosting,
        surface: st.surface,
      });
      if (i === 89) {
        expect(poseTel.activeBoneCount).toBeGreaterThanOrEqual(12);
        expect(poseTel.animatedBoneDelta).toBeGreaterThan(0);
        expect(poseTel.footSlipMeters).toBeLessThan(0.12);
      }
    }

    expect(trails.pointCount()).toBeGreaterThan(5);
    expect(cam3c.getTelemetry().clearanceMeters).toBeGreaterThanOrEqual(1.4);
    audio.unlock();
    expect(audio.getTelemetry()).toMatchObject({ audioUnlocked: false, audioContextState: "unavailable", audioCueCount: 0, audioPeakDelta: 0 });

    const tracker = new FrameTimeTracker(32);
    for (let i = 1; i <= 20; i++) tracker.record(i);
    expect(tracker.p95()).toBeGreaterThanOrEqual(19);

    trails.dispose();
    cam3c.dispose();
    audio.dispose();
  });
});

it("banks in the air, latches depleted fuel, and releases landing compression", () => {
  const terrain = new ProceduralHeightfield({ seed: 9, slopeGrade: 0, ridgeAmplitude: 0 });
  const bus = new ContactBus();
  const ctrl = new SlopeGlideController({ terrain, bus });
  let ignitions = 0;
  bus.subscribe(ev => { if (ev.kind === "boost_ignite") ignitions++; });
  const input = { steer: 1, throttle: 1, brake: 0, boost: true, jump: false };
  ctrl.state.y += 10;
  ctrl.state.grounded = false;
  ctrl.state.vz = -10;
  for (let i = 0; i < 15; i++) ctrl.step(input);
  expect(ctrl.state.x).toBeGreaterThan(.5);
  expect(ctrl.state.fuel).toBeLessThan(.91);
  for (let i = 15; i < 600; i++) ctrl.step(input);
  expect(ignitions).toBeLessThan(8);
  ctrl.reset();
  ctrl.state.lastLandingImpact = 1;
  for (let i=0; i<60; i++) ctrl.step({ ...input, boost: false });
  expect(ctrl.state.lastLandingImpact).toBeLessThan(.001);
});

it("measures both 3D leg residuals in board space and leaves unavailable contacts empty", () => {
  const actor = createStylizedArticulatedRig();
  const sockets = { footLeft: [-.14,.04,-.18], footRight: [.14,.04,.18], backpack: [0,1.2,.15],
    handRight: [.31,.95,.02], head: [0,1.65,0] } as const;
  const rig = createHumanoidPoseController(actor, { sockets, pivotOffsetY: -.3, recommendedScale: 1.5 });
  expect(actor.getWorldScale(new THREE.Vector3()).y).toBeCloseTo(1.5);
  expect(actor.getWorldPosition(new THREE.Vector3()).y).toBeCloseTo(-.3);
  expect(rig.backpackMount.getWorldPosition(new THREE.Vector3()).distanceTo(new THREE.Vector3(...sockets.backpack))).toBeLessThan(1e-6);
  rig.root.position.set(5,2,-3); rig.root.rotation.z = .2;
  const left = new THREE.Vector3(-3,.04,-.3), right = new THREE.Vector3(...sockets.footRight);
  const residual = rig.enforceFootLock(left, right);
  const measured = (id: "foot_l" | "foot_r", anchor: THREE.Vector3) =>
    rig.boardMount.worldToLocal(rig.bones.get(id)!.getWorldPosition(new THREE.Vector3())).distanceTo(anchor);
  expect(residual).toBeCloseTo(Math.max(measured("foot_l",left), measured("foot_r",right)), 6);
  expect(residual).toBeGreaterThan(1);
  expect(rig.update({ speed: 10, carveAngle: .4, grounded: false, airTime: 1, boosting: false, landingCompression: 0, time: 1 }, 1/60).footSlipMeters).toBeNull();
  expect(createHumanoidPoseController(new THREE.Group()).enforceFootLock(left,right)).toBeNull();
});

it("scales particle emission across intermediate slider values and replays the seed", () => {
  const bus = new ContactBus(), scene = new THREE.Scene();
  const vfx = createContactVfxSystem(scene,bus);
  const mesh = scene.children[0] as THREE.InstancedMesh;
  function burst(intensity: number, seed: number) {
    vfx.reset(seed); vfx.setIntensity(intensity);
    for (let tick=0; tick<5; tick++) bus.emit({ kind: "boost_ignite", tick, position: [0,0,0], velocity:[0,0,-5], normal:[0,1,0], speed:5, intensity:1, surface:"sand" });
    vfx.update(1/60);
    return { count: vfx.totalSpawned(), matrices: Array.from(mesh.instanceMatrix.array.slice(0,16)) };
  }
  expect(burst(.1,9).count).toBe(5);
  const high = burst(1.4,9);
  expect(high.count).toBe(70);
  expect(burst(1.4,9)).toEqual(high);
  expect(burst(1.4,10).matrices).not.toEqual(high.matrices);
  vfx.dispose();
  expect(scene.children).toHaveLength(0);
});
