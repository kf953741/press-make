import * as THREE from "three";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ArcadeCarController,
  ContactBus,
  HydrofoilSkiffController,
  OceanWaveField,
  SplineRoadTrack,
  createDualTireSkidSystem,
  createNitroExhaustSystem,
  createOceanSurface,
  createRibbonWakeSystem,
  createStylizedArticulatedRig,
  createHumanoidPoseController,
  createWhirlpoolVortex,
  createWetAsphaltRoad,
  loadActorWithContract,
  scatterInstancedOceanProps,
  updateSeatedPilotOnVehicle,
  type ActorContract,
  type HumanoidPoseController,
} from "./index.js";
import { sampleRenderedOceanHeight } from "./ocean-surface.js";
import {
  buildFallbackVehicleModel,
  createVehicleWheelRigController,
  getRegisteredVehicleWheelRigs,
  type VehicleWheelFitContract,
} from "./capabilities/action-driving/index.js";
import type { RuntimeActorContract } from "./actor-loader.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const contract: ActorContract = {
  schemaVersion: 1, actorId: "pilot", role: "humanoid_actor", heightMeters: 1.8,
  recommendedScale: 0.5, pivotOffsetY: 0.4, pivotGrounded: false, jointCount: 6, boneMap: {},
  sockets: { footLeft: [-0.1, 0, 0], footRight: [0.1, 0, 0], backpack: [0, 1, 0], handRight: [0.1, 1, 0], head: [0, 1.6, 0] },
};

function mockActorGltf() {
  const scene = new THREE.Group();
  const seat = new THREE.Object3D();
  seat.name = "Socket_Seat";
  seat.position.y = 2;
  const bones = Array.from({ length: 6 }, () => new THREE.Bone());
  const skeleton = new THREE.Skeleton(bones);
  skeleton.computeBoneTexture();
  const texture = new THREE.Texture();
  const material = new THREE.MeshPhysicalMaterial({ clearcoatNormalMap: texture });
  const mesh = new THREE.SkinnedMesh(new THREE.BoxGeometry(), material);
  scene.add(seat, mesh, ...bones);
  mesh.bind(skeleton);
  const gltf: GLTF = {
    scene, scenes: [scene], animations: [], cameras: [], asset: { version: "2.0" },
    parser: {} as GLTF["parser"], userData: {},
  };
  return { gltf, skeleton, texture };
}

const coast = { steer: 0, throttle: 0, brake: 0, drift: false, nitro: false };
function straightTrack(closed = false) {
  return new SplineRoadTrack({
    closed, points: [0, -40, -100, -190].map(z => ({ x: 0, y: -z * 0.025, z, bank: 0.25 })),
  });
}

describe("@pressmake/three-runtime — Ocean Hydrofoil & Arcade Street Racing", () => {
  it("OceanWaveField is deterministic and HydrofoilSkiffController launches cleanly off crests with forgiving crestWindow", () => {
    const bus = new ContactBus();
    const oceanA = new OceanWaveField({ seed: 42 });
    const oceanB = new OceanWaveField({ seed: 42 });
    expect(oceanA.sampleOcean(12, -45, 2.5)).toEqual(oceanB.sampleOcean(12, -45, 2.5));

    const skiff = new HydrofoilSkiffController({ ocean: oceanA, bus, tuning: { crestWindow: 0.9 } });
    // Build speed and trim down the wave face (before auto-crest release at 0.94)
    for (let i = 0; i < 25; i++) {
      skiff.step({ steer: 0.25, throttle: 1, brake: 0, trim: true, boost: false });
    }
    expect(skiff.state.crestCharge).toBeGreaterThan(0.4);
    expect(skiff.state.speed).toBeGreaterThan(8);

    // Release trim to launch!
    for (let i = 0; i < 45; i++) {
      skiff.step({ steer: 0.2, throttle: 1, brake: 0, trim: false, boost: false });
    }
    expect(skiff.state.launchCount).toBeGreaterThanOrEqual(1);
    expect(skiff.state.maxAirHeight).toBeGreaterThan(0.8);
    expect(bus.countByKind("air_takeoff")).toBeGreaterThanOrEqual(1);
    expect(bus.countByKind("ground_carve")).toBeGreaterThan(5);
  });

  it("createRibbonWakeSystem emits wake segments on water and inserts clean breaks when airborne", () => {
    const scene = new THREE.Scene();
    const bus = new ContactBus();
    const ocean = new OceanWaveField({ seed: 7 });
    const surface = createOceanSurface(scene, ocean, { segments: 16 });
    const wake = createRibbonWakeSystem(scene, ocean, bus);

    for (let i = 0; i < 8; i++) {
      wake.addSample(0, -i * 2.2, 0, 18, true, i * 0.1, 0.5);
    }
    expect(wake.pointCount()).toBeGreaterThanOrEqual(6);
    expect(wake.activeSegmentCount()).toBeGreaterThanOrEqual(5);

    // Airborne gap breaks the strip without stretching
    wake.addSample(0, -24, 0, 18, false, 0.9, 0.5);
    wake.addSample(0, -30, 0, 18, true, 1.1, 0.5);
    wake.addSample(0, -33, 0, 18, true, 1.2, 0.5);
    const segs = wake.activeSegmentCount();
    expect(segs).toBeGreaterThanOrEqual(6);

    surface.update(0, -20, 1.2, 0.4);
    surface.dispose();
    wake.dispose();
  });

  it("updateSeatedPilotOnVehicle mounts pilot onto authored sockets with low 3D attachment error", () => {
    const skiff = new THREE.Group();
    const seat = new THREE.Object3D();
    seat.name = "Socket_Seat";
    seat.position.set(0, 0.45, -0.2);
    const gripL = new THREE.Object3D();
    gripL.name = "Socket_Grip_L";
    gripL.position.set(-0.28, 0.82, -0.58);
    const gripR = new THREE.Object3D();
    gripR.name = "Socket_Grip_R";
    gripR.position.set(0.28, 0.82, -0.58);
    skiff.add(seat, gripL, gripR);

    const rig = createStylizedArticulatedRig();
    const pose = createHumanoidPoseController(rig);
    skiff.position.set(6, 2, -13);
    skiff.rotation.set(0.12, 0.76, -0.18);
    seat.rotation.y = .27;
    const pilotParent = new THREE.Group();
    pilotParent.position.set(-3, 1, 7);
    pilotParent.rotation.set(-0.1, -0.55, 0.23);
    pilotParent.add(pose.root);

    const tele = updateSeatedPilotOnVehicle({
      pilotContainer: pose.root,
      poseController: pose,
      seatSocket: seat,
      gripLeftSocket: gripL,
      gripRightSocket: gripR,
      carveAngle: 0.4,
      speed: 22,
      trimming: true,
      boosting: false,
      onWater: true,
      landingCompression: 0.1,
      time: 1.5,
      dt: 1 / 60,
    });
    expect(tele.activeBoneCount).toBeGreaterThanOrEqual(12);
    expect(tele.animatedBoneDelta).toBeGreaterThan(0);
    expect(tele.attachmentErrorMeters).not.toBeNull();
    expect(tele.attachmentErrorMeters!).toBeLessThan(0.25);
    expect(pose.bones.get("hips")!.getWorldPosition(new THREE.Vector3()).distanceTo(seat.getWorldPosition(new THREE.Vector3())))
      .toBeLessThan(1e-8);
    expect(pose.root.getWorldQuaternion(new THREE.Quaternion()).angleTo(seat.getWorldQuaternion(new THREE.Quaternion())))
      .toBeLessThan(1e-6);
  });

  it("SplineRoadTrack and ArcadeCarController drift to charge nitro, boost past base top speed, and stamp dual skids", () => {
    const bus = new ContactBus();
    const track = new SplineRoadTrack({
      closed: true,
      roadHalfWidth: 12,
      points: [
        { x: 0, y: 0, z: 0, bank: 0 },
        { x: 0, y: 2, z: -140, bank: 0.05 },
        { x: 110, y: 4, z: -220, bank: -0.08 },
        { x: 180, y: 1, z: -90, bank: -0.06 },
        { x: 100, y: 0, z: 30, bank: -0.04 },
      ],
    });
    const car = new ArcadeCarController({ track, bus });
    const scene = new THREE.Scene();
    const skids = createDualTireSkidSystem(scene);

    // Accelerate straight then initiate drift right
    for (let i = 0; i < 60; i++) {
      car.step({ steer: 0, throttle: 1, brake: 0, drift: false, nitro: false });
    }
    const baseSpeed = car.state.speed;
    expect(baseSpeed).toBeGreaterThan(18);

    // Consume some nitro then drift to recharge
    for (let i = 0; i < 45; i++) {
      car.step({ steer: 0, throttle: 1, brake: 0, drift: false, nitro: true });
    }
    const nitroAfterBoost = car.state.nitro;
    expect(car.state.speed).toBeGreaterThan(baseSpeed);
    expect(nitroAfterBoost).toBeLessThan(0.85);

    for (let i = 0; i < 55; i++) {
      car.step({ steer: 0.85, throttle: 1, brake: 0, drift: true, nitro: false });
      if (car.state.drifting) {
        skids.stamp(car.state.x, car.state.y, car.state.z, car.state.heading, car.state.driftChargeRate);
      }
    }
    expect(car.state.driftPoints).toBeGreaterThan(0);
    expect(car.state.nitro).toBeGreaterThan(nitroAfterBoost);
    expect(skids.pointCount()).toBeGreaterThan(10);
    expect(bus.countByKind("boost_ignite")).toBeGreaterThanOrEqual(1);
    skids.dispose();

    // Closing-segment wrap interpolation must smoothly bridge last sample -> first sample without snapping
    const nearEnd = track.sampleAtS(track.totalLength - 0.5);
    const wrapped = track.sampleAtS(0.5);
    const wrapDist = Math.hypot(
      nearEnd.centerX - wrapped.centerX,
      nearEnd.centerY - wrapped.centerY,
      nearEnd.centerZ - wrapped.centerZ,
    );
    expect(wrapDist).toBeLessThan(2.5);

    // Whirlpool vortex and twin nitro exhaust systems construct, animate, and dispose cleanly
    const vortex = createWhirlpoolVortex(scene, { position: [10, 0, -50], radius: 14 });
    expect(vortex.group.position.toArray()).toEqual([10, 0, -50]);
    vortex.update(0.8);
    expect(vortex.group.children.length).toBeGreaterThanOrEqual(4);
    vortex.dispose();
    expect(vortex.group.parent).toBeNull();

    const exhaust = createNitroExhaustSystem(scene);
    exhaust.update(true, 0.95, 0.25);
    expect(exhaust.group.visible).toBe(true);
    exhaust.update(false, 0, 0.3);
    expect(exhaust.group.visible).toBe(false);
    exhaust.dispose();
  });

  it.each([false, true])("mounts the normalized actor sockets and disposes owned resources (rigged=%s)", async bindHumanoidPose => {
    vi.stubGlobal("window", {});
    const { gltf, skeleton, texture } = mockActorGltf();
    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockResolvedValue(gltf);
    const disposeSkeleton = vi.spyOn(skeleton, "dispose");
    const disposeTexture = vi.spyOn(texture, "dispose");
    const actor = loadActorWithContract({ glbUrl: "pilot.glb", contract, bindHumanoidPose });
    const loaded = await actor.ready;
    expect(loaded.status).toBe("loaded");
    expect(loaded.root.parent).toBe(actor.container);
    expect(loaded.poseController?.root).toBe(bindHumanoidPose ? loaded.root : undefined);
    expect(loaded.sockets.Socket_Seat!.getWorldPosition(new THREE.Vector3()).y).toBeCloseTo(1.4);
    actor.dispose();
    actor.dispose();
    expect(actor.container.children).toHaveLength(0);
    expect(disposeSkeleton).toHaveBeenCalledTimes(1);
    expect(disposeTexture).toHaveBeenCalledTimes(1);
  });

  it.each([{ schemaVersion: 2 }, { sockets: { ...contract.sockets, footLeft: [0, 0] } }])(
    "rejects invalid actor sidecars before replacing the fallback (%j)", async patch => {
      vi.stubGlobal("window", {});
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ...contract, ...patch }))));
      const load = vi.spyOn(GLTFLoader.prototype, "loadAsync");
      const fallback = new THREE.Group();
      const actor = loadActorWithContract({ glbUrl: "pilot.glb", contractUrl: "pilot.actor.json", fallbackBuilder: () => ({ root: fallback }) });
      expect(await actor.ready).toMatchObject({ status: "fallback", root: fallback, contract: null });
      expect(load).not.toHaveBeenCalled();
      expect(fallback.parent).toBe(actor.container);
      actor.dispose();
    },
  );

  it("loads the creature actor contract", async () => {
    vi.stubGlobal("window", {});
    const { gltf } = mockActorGltf();
    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockResolvedValue(gltf);
    const actor = loadActorWithContract({ glbUrl: "creature.glb", contract: { ...contract, role: "creature_actor" } });
    expect(await actor.ready).toMatchObject({ status: "loaded", contract: { role: "creature_actor" } });
    actor.dispose();
  });

  it("disposes a GLB that arrives after the actor has been removed", async () => {
    vi.stubGlobal("window", {});
    const { gltf, skeleton, texture } = mockActorGltf();
    let finish!: (result: GLTF) => void;
    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const disposeSkeleton = vi.spyOn(skeleton, "dispose");
    const disposeTexture = vi.spyOn(texture, "dispose");
    const actor = loadActorWithContract({ glbUrl: "pilot.glb" });
    actor.dispose();
    finish(gltf);
    expect((await actor.ready).status).not.toBe("loaded");
    expect(actor.container.children).toHaveLength(0);
    expect(disposeSkeleton).toHaveBeenCalledTimes(1);
    expect(disposeTexture).toHaveBeenCalledTimes(1);
  });

  it("reports the actual hand separation when a grip lies at the shoulder", () => {
    const pilot = new THREE.Group();
    const hips = new THREE.Bone();
    const shoulder = new THREE.Bone();
    const elbow = new THREE.Bone();
    const hand = new THREE.Bone();
    pilot.add(hips);
    hips.add(shoulder);
    shoulder.add(elbow);
    elbow.add(hand);
    shoulder.position.y = 0.35;
    elbow.position.x = hand.position.x = 0.3;
    const pose: HumanoidPoseController = {
      root: pilot, boardMount: new THREE.Group(), backpackMount: new THREE.Group(),
      bones: new Map([["hips", hips], ["upperarm_l", shoulder], ["lowerarm_l", elbow], ["hand_l", hand]]),
      update: () => ({ activeBoneCount: 6, animatedBoneDelta: 0.1, footSlipMeters: null }),
      getTelemetry: () => ({ activeBoneCount: 6, animatedBoneDelta: 0.1, footSlipMeters: null }),
      enforceFootLock: () => null, reset() {},
    };
    const seat = new THREE.Object3D();
    const grip = new THREE.Object3D();
    grip.position.y = 0.35;
    const metrics = updateSeatedPilotOnVehicle({
      pilotContainer: pilot, poseController: pose, seatSocket: seat, gripLeftSocket: grip, gripRightSocket: null,
      carveAngle: 0, speed: 0, trimming: false, boosting: false, onWater: true, landingCompression: 0, time: 0, dt: 1 / 60,
    });
    expect(metrics.attachmentErrorMeters).toBeCloseTo(0.6);
  });

  it("projects onto the correct segment of a nonuniform two-deck road", () => {
    const points = [
      { x: 0, y: 0, z: -150 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 170 },
      { x: 80, y: 15, z: 160 }, { x: 150, y: 15, z: 0 }, { x: 0, y: 15, z: 0 },
      { x: -13, y: 15, z: 0 }, { x: -18, y: 15, z: -3 },
    ];
    const track = new SplineRoadTrack({ points, closed: false, samplesPerSegment: 60 });
    const frames = track.getFrames();
    const lower = frames.find(f => f.x === 0 && f.z === 0 && f.y === 0)!;
    const upper = frames.find(f => f.x === 0 && f.z === 0 && f.y === 15)!;
    expect(track.projectPoint(0.3, 0, lower.s).roadHeight).toBeCloseTo(0, 1);
    expect(track.projectPoint(0, 0.3, upper.s).roadHeight).toBeCloseTo(15, 1);
    expect(track.projectPoint(0, 0.3, undefined, 15).roadHeight).toBeCloseTo(15, 1);
    const a = frames[10]!, b = frames[11]!;
    const s = a.s + 0.4 * (b.s - a.s);
    const sample = track.sampleAtS(s);
    expect(track.projectPoint(sample.centerX, sample.centerZ, s).s).toBeCloseTo(s, 5);
  });

  it("resamples the bank at the guardrail and stops at the open sprint endpoint", () => {
    const track = straightTrack();
    const maxLateral = track.roadHalfWidth - 1.35;
    const car = new ArcadeCarController({ track, bus: new ContactBus(), spawnS: 40, spawnLateral: 30 });
    const clamped = car.step(coast);
    const road = track.sampleAtS(clamped.trackS, maxLateral);
    expect(clamped.lateralOffset).toBeCloseTo(maxLateral);
    expect(clamped.y).toBeCloseTo(road.roadHeight);
    expect(clamped.normal).toEqual(road.normal);

    car.reset({ spawnS: track.totalLength - 0.3, spawnLateral: 0 });
    car.state.vz = -40;
    for (let i = 0; i < 4; i++) car.step({ ...coast, throttle: 1 }, 0.08);
    expect(car.state).toMatchObject({ trackS: track.totalLength, lapProgress: 1, lap: 1, z: -190, vz: 0 });

    car.reset({ spawnS: track.totalLength - 0.3, spawnLateral: 30 });
    car.state.vz = -40;
    const corner = car.step(coast, 0.08);
    expect(corner).toMatchObject({ lapProgress: 1, z: -190, vz: 0 });
    expect(corner.lateralOffset).toBeCloseTo(maxLateral);
    expect(corner.y).toBeCloseTo(track.sampleAtS(track.totalLength, maxLateral).roadHeight);
  });

  it("uses signed progress across a forward-reverse-forward seam wobble", () => {
    const track = new SplineRoadTrack({ points: [
      { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -60 }, { x: 90, y: 0, z: -60 }, { x: 90, y: 0, z: 0 },
    ] });
    const length = track.totalLength;
    const car = new ArcadeCarController({ track, bus: new ContactBus(), spawnS: length - 0.5 });
    const move = (s: number) => {
      const r = track.sampleAtS(s);
      Object.assign(car.state, { x: r.centerX, y: r.centerY, z: r.centerZ, vx: 0, vz: 0 });
      return car.step(coast, 0.001).lap;
    };
    expect(move(0.5)).toBe(2);
    expect(move(length - 0.5)).toBe(2);
    expect(move(0.5)).toBe(2);
    for (const s of [length * 0.25, length * 0.5, length * 0.75, length - 0.5]) move(s);
    expect(move(0.5)).toBe(3);
  });

  it("keeps skid edges shared after a tight turn and breaks spans across repeated starts and buffer wrap", () => {
    const scene = new THREE.Scene();
    const track = straightTrack();
    const skids = createDualTireSkidSystem(scene, { maxMarks: 4, track });
    const bank = track.sampleAtS(40).bank;
    const stamp = (x: number, z: number) => skids.stamp(x, track.heightAt(x, z), z, 0, 0.9, bank, -z);
    stamp(0, -40);
    stamp(0, -41);
    stamp(1, -41);
    const geo = skids.mesh.geometry;
    const idx = geo.getIndex()!;
    expect(geo.drawRange.count).toBe(24);
    expect(idx.getX(2)).toBe(idx.getX(12));
    expect(idx.getX(4)).toBe(idx.getX(13));
    const vertices = geo.getAttribute("position");
    for (let i = 0; i < geo.drawRange.count; i++) {
      const v = idx.getX(i);
      expect(vertices.getY(v)).toBeCloseTo(track.heightAt(vertices.getX(v), vertices.getZ(v)) + 0.045, 4);
    }
    for (const z of [-43, -46, -49]) {
      skids.breakTrack();
      const total = skids.pointCount();
      stamp(0.5, z + 1);
      expect(skids.pointCount()).toBe(total);
      stamp(0.5, z);
      expect(skids.pointCount()).toBe(total + 2);
      expect(geo.drawRange.count).toBe(24);
      expect(new Set(Array.from(idx.array.slice(0, 24))).size).toBe(16);
    }
    skids.dispose();
  });

  it("keeps both vehicle clocks monotonic and emits one boost ignition at a crest transition", () => {
    const bus = new ContactBus();
    const ocean = new OceanWaveField({ seed: 42 });
    let spawnX = 0, spawnZ = 0;
    for (let x = -20; x <= 20; x++) for (let z = -20; z <= 20; z++) {
      if (ocean.sampleOcean(x, z).crestFactor > ocean.sampleOcean(spawnX, spawnZ).crestFactor) [spawnX, spawnZ] = [x, z];
    }
    const skiff = new HydrofoilSkiffController({ ocean, bus, spawnX, spawnZ, tuning: { crestWindow: 1 } });
    const input = { steer: 0, throttle: 1, brake: 0, trim: true, boost: true };
    const car = new ArcadeCarController({ track: straightTrack(), bus: new ContactBus() });
    for (const dt of [0.09, 0.003, NaN, 0, -1, Infinity]) {
      const carTime = car.state.time, skiffTime = skiff.state.time;
      expect(car.step(coast, dt).time).toBeGreaterThan(carTime);
      expect(skiff.step(input, dt).time).toBeGreaterThan(skiffTime);
    }
    expect(bus.recent().filter(e => e.kind === "air_takeoff")).toHaveLength(1);
    expect(bus.recent().filter(e => e.kind === "boost_ignite")).toHaveLength(1);
  });

  it("rejects invalid wave scales and geometry capacities before constructing resources", () => {
    const scene = new THREE.Scene();
    const ocean = new OceanWaveField();
    for (const value of [NaN, Infinity, -1, 0]) {
      expect(() => new OceanWaveField({ waveHeightScale: value })).toThrow(RangeError);
      expect(() => ocean.setWaveHeightScale(value)).toThrow(RangeError);
    }
    for (const value of [NaN, Infinity, -1, 0, 3.5]) {
      expect(() => createOceanSurface(scene, ocean, { segments: value })).toThrow(RangeError);
      expect(() => createRibbonWakeSystem(scene, ocean, new ContactBus(), { maxPoints: value })).toThrow(RangeError);
      expect(() => createDualTireSkidSystem(scene, { maxMarks: value })).toThrow(RangeError);
      expect(() => new SplineRoadTrack({ points: straightTrack().getFrames(), samplesPerSegment: value })).toThrow(RangeError);
    }
    expect(scene.children).toHaveLength(0);
  });

  it.each([0.35, 2])("keeps wake and whirlpool geometry above the rendered ocean at scale %s", scale => {
    const scene = new THREE.Scene();
    const ocean = new OceanWaveField({ seed: 17, waveHeightScale: scale });
    const surface = createOceanSurface(scene, ocean, { size: 96, segments: 8 });
    const time = 2.3;
    surface.update(0, 0, time);
    const wake = createRibbonWakeSystem(scene, ocean, new ContactBus());
    for (let i = 0; i < 8; i++) wake.addSample(2.4, 3.6 - i, 0, 18, true, time);
    const vortex = createWhirlpoolVortex(scene, { position: [2.4, 0, 3.6], radius: 7 });
    vortex.update(time);
    const rendered = 0.5 * ocean.sampleOcean(0, 0, time).height +
      0.2 * ocean.sampleOcean(12, 0, time).height + 0.3 * ocean.sampleOcean(0, 12, time).height;
    expect(vortex.group.position.x).toBe(2.4);
    expect(vortex.group.position.y).toBeCloseTo(rendered, 6);
    expect(vortex.group.position.z).toBe(3.6);
    const wakePositions = wake.mesh.geometry.getAttribute("position");
    const indices = wake.mesh.geometry.getIndex()!;
    for (let i = 0; i < wake.mesh.geometry.drawRange.count; i++) {
      const v = indices.getX(i);
      const height = sampleRenderedOceanHeight(scene, wakePositions.getX(v), wakePositions.getZ(v), time);
      expect(wakePositions.getY(v) - height!).toBeGreaterThan(0.14);
    }
    const spot = new THREE.Vector3();
    const disposers = [];
    for (const mesh of vortex.group.children) {
      if (!(mesh instanceof THREE.Mesh)) throw new Error("Expected a vortex mesh");
      disposers.push(vi.spyOn(mesh.geometry, "dispose"));
      mesh.updateWorldMatrix(true, false);
      const vertices = mesh.geometry.getAttribute("position");
      for (let i = 0; i < vertices.count; i += 13) {
        spot.fromBufferAttribute(vertices, i).applyMatrix4(mesh.matrixWorld);
        expect(spot.y - sampleRenderedOceanHeight(scene, spot.x, spot.z, time)!).toBeGreaterThan(0.07);
      }
    }
    expect(surface.material.vertexShader).toContain("(vCrest - 0.52) * 2.1 + length(vec2(dhdx, dhdz)) * 0.48");
    vortex.dispose();
    expect(disposers.every(dispose => dispose.mock.calls.length === 1)).toBe(true);
    wake.dispose();
    surface.dispose();
    expect(scene.children).toHaveLength(0);
  });

  it("keeps rotated city footprints out of the road, anchors gantry collars, and clears omitted glow", () => {
    const scene = new THREE.Scene();
    const track = new SplineRoadTrack({
      roadHalfWidth: 11, points: [
        { x: -30, y: 4, z: 0, bank: 0.18 }, { x: 60, y: 1, z: -120, bank: -0.13 },
        { x: 154, y: 8, z: -127, bank: 0.21 }, { x: 184, y: 14, z: -20, bank: 0.3 },
        { x: 44, y: 5, z: 84, bank: -0.2 },
      ],
    });
    const road = createWetAsphaltRoad(scene, track, { seed: 15 });
    const buildings = road.group.children.find(obj => obj instanceof THREE.InstancedMesh)!;
    const disposeBuildings = vi.spyOn(buildings, "dispose");
    expect(buildings.count).toBeGreaterThan(0);
    const transform = new THREE.Matrix4();
    const point = new THREE.Vector3();
    for (let i = 0; i < buildings.count; i++) {
      buildings.getMatrixAt(i, transform);
      for (const t of [-0.5, -0.25, 0, 0.25, 0.5]) for (const [x, z] of [[-0.5, t], [0.5, t], [t, -0.5], [t, 0.5]] as const) {
        point.set(x, -0.5, z).applyMatrix4(transform);
        const deck = track.projectPoint(point.x, point.z);
        expect(Math.hypot(point.x - deck.centerX, point.z - deck.centerZ)).toBeGreaterThanOrEqual(track.roadHalfWidth + 6.5);
      }
    }
    const collars: THREE.Object3D[] = [];
    road.group.traverse(obj => { if (obj.name === "Gantry deck collar") collars.push(obj); });
    expect(collars.length).toBeGreaterThan(2);
    for (const collar of collars) {
      const gantry = collar.parent!;
      const frame = track.getFrames().find(f => f.x === gantry.position.x && f.z === gantry.position.z)!;
      const lateral = Math.sign(collar.position.x) * (track.roadHalfWidth + 0.35);
      const expected = track.sampleAtS(frame.s, lateral);
      const position = collar.getWorldPosition(point);
      expect(position.y).toBeCloseTo(expected.roadHeight);
      expect(position.x).toBeCloseTo(expected.centerX + expected.rightX * lateral);
      expect(position.z).toBeCloseTo(expected.centerZ + expected.rightZ * lateral);
    }
    const asphalt = road.group.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    road.update(0, { x: 0, y: 15, z: 0 });
    expect(asphalt.material.uniforms.uCarGlowPos!.value.w).toBeGreaterThan(0);
    expect(asphalt.material.fragmentShader).toContain("abs(vWorldPos.y - uCarGlowPos.y)");
    road.update(1);
    expect(asphalt.material.uniforms.uCarGlowPos!.value.w).toBe(0);
    road.dispose();
    expect(disposeBuildings).toHaveBeenCalledOnce();
    expect(scene.children).toHaveLength(0);
  });

  it("accounts for the scaled rock footprint around the corridor and exclusion circles", () => {
    const scene = new THREE.Scene();
    const exclusion = { x: 79, z: -105, radius: 41 };
    const scenery = scatterInstancedOceanProps(scene, { seed: 9, courseLength: 310, corridorHalfWidth: 26, exclusions: [exclusion] });
    const instances = scenery.group.children.filter(obj => obj instanceof THREE.InstancedMesh);
    expect(instances).toHaveLength(2);
    const disposeInstances = instances.map(mesh => vi.spyOn(mesh, "dispose"));
    const transform = new THREE.Matrix4();
    const point = new THREE.Vector3();
    for (const mesh of instances) {
      expect(mesh.count).toBeGreaterThan(0);
      const pos = mesh.geometry.getAttribute("position");
      for (let i = 0; i < mesh.count; i++) {
        mesh.getMatrixAt(i, transform);
        for (let v = 0; v < pos.count; v++) {
          point.fromBufferAttribute(pos, v).applyMatrix4(transform);
          expect(Math.abs(point.x)).toBeGreaterThanOrEqual(26);
          expect(Math.hypot(point.x - exclusion.x, point.z - exclusion.z)).toBeGreaterThanOrEqual(exclusion.radius);
        }
      }
    }
    scenery.dispose();
    expect(disposeInstances.every(dispose => dispose.mock.calls.length === 1)).toBe(true);
    expect(scene.children).toHaveLength(0);
  });

  it("binds GLB 4-wheel rigs with exact deltaDistance/radius spin, front-only steer, stationary calipers, duplicate-mount protection, and clean disposal", () => {
    const vehicle = buildFallbackVehicleModel(0xe11d48);
    const controller = createVehicleWheelRigController({
      modelRoot: vehicle,
      attachStationaryCalipers: true,
    });
    expect(controller.mode).toBe("glb-wheels");
    expect(controller.articulated).toBe(true);
    expect(controller.wheelRig.wheelCount).toBe(4);
    expect(controller.wheelRig.frontWheelCount).toBe(2);
    expect(controller.wheelRig.rearWheelCount).toBe(2);
    expect(controller.mount.caliperGroups).toHaveLength(4);
    expect(getRegisteredVehicleWheelRigs().some((r) => r.wheelGroundGroup === controller.wheelGroundGroup)).toBe(true);

    // Duplicate mount onto another wheelGroundGroup must throw rather than corrupt pivots
    expect(() =>
      createVehicleWheelRigController({
        modelRoot: vehicle,
        wheelGroundGroup: new THREE.Group(),
      }),
    ).toThrow(/already mounted/i);

    // Straight forward + front left turn
    const s1 = controller.step({ deltaDistance: 3.4, steerAngle: 0.34 });
    expect(s1.steerAngleRad).toBeCloseTo(0.34, 5);
    expect(s1.wheels).toHaveLength(4);
    for (const w of s1.wheels) {
      expect(w.spinRad).toBeCloseTo(3.4 / w.radius, 4);
      expect(w.steerRad).toBeCloseTo(w.isFront ? 0.34 : 0, 5);
      expect(w.hasStationaryCaliper).toBe(true);
      expect(w.caliperSpinRad).toBe(0);
    }

    // Verify stationary calipers sit on steerPivot (NOT spinPivot) and front calipers steer without spinning
    const reg = controller.mount.registryEntry!;
    for (const w of reg.wheels) {
      expect(w.caliperGroup?.parent).toBe(w.steerPivot);
      expect(w.spinPivot.children).not.toContain(w.caliperGroup);
      expect(w.spinPivot.rotation.x).toBeCloseTo(-(3.4 / w.radius), 4);
      expect(w.caliperGroup!.rotation.x).toBe(0);
      expect(w.steerPivot.rotation.y).toBeCloseTo(w.isFront ? 0.34 : 0, 5);
    }

    // Reverse travel decrements spin cleanly and updates front steer only
    const s2 = controller.step({ deltaDistance: -1.7, steerAngle: -0.25 });
    for (const w of s2.wheels) {
      expect(w.spinRad).toBeCloseTo(1.7 / w.radius, 4);
      expect(w.steerRad).toBeCloseTo(w.isFront ? -0.25 : 0, 5);
      expect(w.caliperSpinRad).toBe(0);
    }

    // Disable freezes motion; enable resumes
    controller.setEnabled(false);
    const frozen = controller.step({ deltaDistance: 5.0, steerAngle: 0.5 });
    expect(frozen.steerAngleRad).toBeCloseTo(-0.25, 5);
    expect(frozen.wheels[0]!.spinRad).toBeCloseTo(s2.wheels[0]!.spinRad, 5);

    // Reset returns all steer & spin pivots to zero
    controller.setEnabled(true);
    const resetSnap = controller.reset();
    expect(resetSnap.steerAngleRad).toBe(0);
    for (const w of resetSnap.wheels) {
      expect(w.steerRad).toBe(0);
      expect(w.spinRad).toBe(0);
    }

    // Dispose restores original wheel nodes, unregisters observable handle, and is idempotent
    controller.dispose();
    controller.dispose();
    expect(getRegisteredVehicleWheelRigs().some((r) => r.wheelGroundGroup === controller.wheelGroundGroup)).toBe(false);
    for (const name of ["wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr"]) {
      const restored = vehicle.getObjectByName(name);
      expect(restored?.parent).toBe(vehicle);
      expect(restored?.userData.pressmakeWheelMounted).toBeUndefined();
    }
  });

  it("mounts high-detail rounded-shoulder PBR replacement wheels from wheelFit with independent per-axle radii and stationary calipers", () => {
    const chassis = new THREE.Group();
    const hull = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.7, 4.6), new THREE.MeshStandardMaterial({ color: 0xdc2626 }));
    hull.position.set(0, 0.55, 0);
    chassis.add(hull);

    const wheelFit: VehicleWheelFitContract = {
      coordinateSpace: "actor-local",
      source: "lower-quadrant-estimate",
      articulated: false,
      glbSha256: "a".repeat(64),
      confidence: 0.72,
      wheels: [
        { slot: "FL", front: true, side: "left", center: [-0.88, 0.33, -1.52], radius: 0.33, width: 0.30, axis: [1, 0, 0], aabb: { min: [-1.03, 0, -1.85], max: [-0.73, 0.66, -1.19] }, confidence: 0.72, source: "lower-quadrant-estimate" },
        { slot: "FR", front: true, side: "right", center: [0.88, 0.33, -1.52], radius: 0.33, width: 0.30, axis: [1, 0, 0], aabb: { min: [0.73, 0, -1.85], max: [1.03, 0.66, -1.19] }, confidence: 0.72, source: "lower-quadrant-estimate" },
        { slot: "RL", front: false, side: "left", center: [-0.92, 0.36, 1.48], radius: 0.36, width: 0.40, axis: [1, 0, 0], aabb: { min: [-1.12, 0, 1.12], max: [-0.72, 0.72, 1.84] }, confidence: 0.72, source: "lower-quadrant-estimate" },
        { slot: "RR", front: false, side: "right", center: [0.92, 0.36, 1.48], radius: 0.36, width: 0.40, axis: [1, 0, 0], aabb: { min: [0.72, 0, 1.12], max: [1.12, 0.72, 1.84] }, confidence: 0.72, source: "lower-quadrant-estimate" },
      ],
    };

    const controller = createVehicleWheelRigController({
      modelRoot: chassis,
      wheelMode: "pbr-replacement",
      wheelFit,
      sidewallAccentColor: 0xe11d48,
      caliperColor: 0xf59e0b,
    });
    expect(controller.mode).toBe("pbr-replacement");
    expect(controller.articulated).toBe(true);
    expect(controller.mount.caliperGroups).toHaveLength(4);

    // Step 3.6m forward -> front (r=0.33) and rear (r=0.36) spin at their exact per-wheel radii
    const snap = controller.step({ deltaDistance: 3.6, steerAngle: 0.28 });
    const fl = snap.wheels.find((w) => w.slot === "FL")!;
    const rl = snap.wheels.find((w) => w.slot === "RL")!;
    expect(fl.spinRad).toBeCloseTo(3.6 / 0.33, 4);
    expect(rl.spinRad).toBeCloseTo(3.6 / 0.36, 4);
    expect(fl.steerRad).toBeCloseTo(0.28, 5);
    expect(rl.steerRad).toBe(0);
    expect(fl.caliperSpinRad).toBe(0);
    expect(rl.caliperSpinRad).toBe(0);

    const geoDisposers = controller.mount.ownedGeometries.map((g) => vi.spyOn(g, "dispose"));
    const matDisposers = controller.mount.ownedMaterials.map((m) => vi.spyOn(m, "dispose"));
    controller.dispose();
    expect(geoDisposers.length).toBeGreaterThan(8);
    expect(geoDisposers.every((spy) => spy.mock.calls.length === 1)).toBe(true);
    expect(matDisposers.every((spy) => spy.mock.calls.length === 1)).toBe(true);
  });

  it("preserves the world pose of scaled donor wheels and moves authored calipers out of the spin pivots", () => {
    const vehicle = buildFallbackVehicleModel(0xe11d48);
    vehicle.scale.setScalar(1.6);
    vehicle.position.set(3, 1, 2);
    const wheel = vehicle.getObjectByName("wheel_fl")!;
    const authoredCaliper = new THREE.Mesh(new THREE.BoxGeometry(0.025, 0.05, 0.04), new THREE.MeshStandardMaterial());
    authoredCaliper.name = "Brake_Caliper_FL";
    authoredCaliper.position.z = 0.04;
    wheel.add(authoredCaliper);
    vehicle.updateWorldMatrix(true, true);
    const wheelBefore = wheel.matrixWorld.clone();
    const caliperBefore = authoredCaliper.matrixWorld.clone();

    const controller = createVehicleWheelRigController({ modelRoot: vehicle, wheelMode: "pbr-replacement" });
    expect(controller.mode).toBe("glb-wheels");
    expect(() => vehicle.clone()).not.toThrow();
    expect(() => createVehicleWheelRigController({ modelRoot: vehicle, wheelGroundGroup: controller.wheelGroundGroup }))
      .toThrow(/already mounted/i);
    vehicle.updateWorldMatrix(true, true);
    for (const [actual, expected] of [[wheel.matrixWorld, wheelBefore], [authoredCaliper.matrixWorld, caliperBefore]] as const) {
      actual.elements.forEach((value, i) => expect(value).toBeCloseTo(expected.elements[i]!, 8));
    }
    const front = controller.mount.registryEntry!.wheels.find(entry => entry.slot === "FL")!;
    expect(authoredCaliper.parent).toBe(front.caliperGroup);
    expect(front.caliperGroup!.parent).toBe(front.steerPivot);
    const step = controller.step({ deltaDistance: 0.4 });
    expect(step.wheels.find(entry => entry.slot === "FL")!.radius).toBeCloseTo(front.radius * 1.6, 8);
    expect(front.spinPivot.rotation.x).toBeCloseTo(-0.4 / (front.radius * 1.6), 8);
    authoredCaliper.matrixWorld.elements.forEach((value, i) => expect(value).toBeCloseTo(caliperBefore.elements[i]!, 8));
    controller.dispose();
    expect(authoredCaliper.parent).toBe(wheel);
    expect(wheel.parent).toBe(vehicle);
  });

  it("honestly downgrades legacy vehicle_prop sidecars claiming readyForAnimation=true on fused single-mesh GLBs and rejects malformed wheelFit", async () => {
    vi.stubGlobal("window", {});
    const fusedScene = new THREE.Group();
    const singleMesh = new THREE.Mesh(new THREE.BoxGeometry(1.8, 1.0, 4.4), new THREE.MeshStandardMaterial());
    singleMesh.name = "FusedCarBody";
    fusedScene.add(singleMesh);
    const fusedGltf: GLTF = {
      animations: [],
      scene: fusedScene,
      scenes: [fusedScene],
      cameras: [],
      asset: {},
      parser: {} as GLTF["parser"],
      userData: {},
    };
    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockResolvedValue(fusedGltf);

    const buggyLegacyContract: RuntimeActorContract = {
      ...contract,
      actorId: "legacy-f1",
      role: "vehicle_prop",
      recommendedScale: 1,
      pivotOffsetY: 0,
      pivotGrounded: true,
      jointCount: 0,
      readyForAnimation: true,
      rigStatus: "articulated-wheels",
      wheelNodes: ["Ghost_Wheel_FL", "Ghost_Wheel_FR", "Ghost_Wheel_RL", "Ghost_Wheel_RR"],
      wheelFit: {
        coordinateSpace: "actor-local",
        source: "glb-wheel-nodes",
        articulated: true,
        glbSha256: "b".repeat(64),
        confidence: 0.9,
        wheels: [],
      },
    };
    const actor = loadActorWithContract({ glbUrl: "legacy-f1.glb", contract: buggyLegacyContract });
    const loaded = await actor.ready;
    expect(loaded.status).toBe("loaded");
    const loadedContract = loaded.contract as RuntimeActorContract;
    expect(loadedContract.readyForAnimation).toBe(false);
    expect(loadedContract.rigStatus).toBe("fused-single-mesh");
    expect(loadedContract.wheelNodes).toEqual([]);
    expect(loadedContract.wheelFit?.articulated).toBe(false);
    actor.dispose();

    // Malformed wheelFit (negative radius) is rejected before replacing fallback
    const badContract = {
      ...buggyLegacyContract,
      wheelFit: {
        coordinateSpace: "actor-local",
        source: "lower-quadrant-estimate",
        articulated: false,
        glbSha256: "c".repeat(64),
        confidence: 0.5,
        wheels: [
          { slot: "FL", front: true, side: "left", center: [0, 0, 0], radius: -0.3, width: 0.25, axis: [1, 0, 0], aabb: { min: [0, 0, 0], max: [1, 1, 1] }, confidence: 0.5, source: "lower-quadrant-estimate" },
        ],
      },
    } as unknown as ActorContract;
    const fallback = new THREE.Group();
    const badActor = loadActorWithContract({
      glbUrl: "bad.glb",
      contract: badContract,
      fallbackBuilder: () => ({ root: fallback }),
    });
    expect(await badActor.ready).toMatchObject({ status: "fallback", root: fallback, contract: null });
    badActor.dispose();
  });
});
