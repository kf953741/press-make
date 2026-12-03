import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  ContactBus,
  DEFAULT_KART_DRIFT_TUNING,
  KART_DEFAULT_KEY_BINDINGS,
  KartDriftController,
  SplineRoadTrack,
  cloneHeroAssetForOpponent,
  createHeroPresentation,
  createKartInputState,
  createLayeredAudioEngine,
  createSignatureEffects,
  createStylizedChibiDriver,
  disposeClonedOpponent,
  mountSeatedDriver,
  type KartDriftInput,
} from "./index.js";

const KNOWN_PRIMITIVE_RE =
  /^(Icosahedron|Sphere|Octahedron|Dodecahedron|Tetrahedron|Cone|Box|Polyhedron|Cylinder)(?:Buffer)?Geometry$/i;

const IDLE_INPUT: KartDriftInput = {
  throttle: 0,
  brake: 0,
  steer: 0,
  drift: false,
};

function makeOvalCircuit(roadHalfWidth = 11): SplineRoadTrack {
  return new SplineRoadTrack({
    closed: true,
    roadHalfWidth,
    samplesPerSegment: 32,
    points: [
      { x: 0, y: 0, z: 0, bank: 0 },
      { x: 0, y: 1, z: -120, bank: 0.04 },
      { x: 85, y: 2, z: -190, bank: -0.06 },
      { x: 170, y: 1, z: -115, bank: -0.05 },
      { x: 165, y: 0, z: 15, bank: -0.04 },
      { x: 80, y: 0, z: 75, bank: -0.04 },
    ],
  });
}

function makeStraightOpenTrack(roadHalfWidth = 12): SplineRoadTrack {
  return new SplineRoadTrack({
    closed: false,
    roadHalfWidth,
    samplesPerSegment: 24,
    points: [
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: -140 },
      { x: 0, y: 0, z: -280 },
      { x: 0, y: 0, z: -420 },
    ],
  });
}

function makeCurvedOpenTrack(roadHalfWidth = 12): SplineRoadTrack {
  return new SplineRoadTrack({
    closed: false,
    roadHalfWidth,
    samplesPerSegment: 24,
    points: [
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: -40 },
      { x: 42, y: 0, z: -90 },
      { x: 110, y: 0, z: -120 },
    ],
  });
}

it("publishes honest race metrics for both circuit and point-to-point snapshots", () => {
  const circuit = new KartDriftController({ track: makeOvalCircuit(), bus: new ContactBus() });
  const sprint = new KartDriftController({ track: makeStraightOpenTrack(), bus: new ContactBus() });
  const throttle = { ...IDLE_INPUT, throttle: 1 };
  for (let i = 0; i < 60; i++) {
    circuit.step(throttle, 1 / 60);
    sprint.step(throttle, 1 / 60);
  }
  const closed = circuit.getRaceMetrics(1, 3, false);
  const point = sprint.getRaceMetrics(1);
  expect(closed).toMatchObject({ raceTime: 1, rank: 3, raceFinished: false, speedKmh: circuit.state.speedKmh,
    lap: circuit.state.lap, lapProgress: circuit.state.lapProgress, checkpointIndex: circuit.state.checkpointIndex,
    wallImpactCount: circuit.state.wallImpactCount });
  expect(closed).not.toHaveProperty("progressMeters");
  expect(point).toMatchObject({ raceTime: 1, progressMeters: sprint.state.trackS });
  expect(sprint.state.trackS).toBeGreaterThan(0);
  expect(point).not.toHaveProperty("lap");
  expect(point).not.toHaveProperty("rank");
});

function buildTexturedKartFixture(withSkinned = false) {
  const root = new THREE.Group();
  root.name = "KartAssetRoot";

  const albedoMap = new THREE.DataTexture(new Uint8Array([235, 65, 45, 255]), 1, 1);
  const normalMap = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
  const roughnessMap = new THREE.DataTexture(new Uint8Array([95, 95, 95, 255]), 1, 1);

  const bodyMat = new THREE.MeshStandardMaterial({
    name: "kart_baked_body",
    color: 0xffffff,
    map: albedoMap,
    normalMap,
    roughnessMap,
    roughness: 0.38,
    metalness: 0.25,
  });
  const trimMat = new THREE.MeshStandardMaterial({
    name: "body_paint",
    color: 0xef4444,
    roughness: 0.3,
    metalness: 0.2,
  });
  const tireMat = new THREE.MeshStandardMaterial({
    name: "tire_rubber",
    color: 0x1d1f29,
    roughness: 0.85,
  });

  const chassis = new THREE.Mesh(new THREE.BoxGeometry(1.45, 0.52, 2.2), bodyMat);
  chassis.name = "Kart_Chassis";
  chassis.position.set(0, 0.44, 0);
  root.add(chassis);

  const fairing = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.26, 0.65), trimMat);
  fairing.name = "Kart_NoseFairing";
  fairing.position.set(0, 0.62, -0.78);
  root.add(fairing);

  const wheelGeo = new THREE.CylinderGeometry(0.26, 0.26, 0.22, 14);
  wheelGeo.rotateZ(Math.PI / 2);
  const wheelCoords: readonly [string, number, number][] = [
    ["Wheel_FL", -0.72, -0.72],
    ["Wheel_FR", 0.72, -0.72],
    ["Wheel_RL", -0.76, 0.78],
    ["Wheel_RR", 0.76, 0.78],
  ];
  const wheels: THREE.Group[] = [];
  for (const [name, wx, wz] of wheelCoords) {
    const wg = new THREE.Group();
    wg.name = name;
    wg.position.set(wx, 0.26, wz);
    wg.add(new THREE.Mesh(wheelGeo, tireMat));
    root.add(wg);
    wheels.push(wg);
  }

  let skinnedMesh: THREE.SkinnedMesh | null = null;
  if (withSkinned) {
    const boneA = new THREE.Bone();
    boneA.name = "Kart_RootBone";
    const boneB = new THREE.Bone();
    boneB.name = "Kart_FlagBone";
    boneB.position.set(0, 0.5, 0);
    boneA.add(boneB);
    const skel = new THREE.Skeleton([boneA, boneB]);
    const flagGeo = new THREE.BoxGeometry(0.18, 0.45, 0.04);
    const posCount = flagGeo.getAttribute("position").count;
    const skinIndices = new Uint16Array(posCount * 4);
    const skinWeights = new Float32Array(posCount * 4);
    for (let i = 0; i < posCount; i++) {
      skinIndices[i * 4] = 0;
      skinWeights[i * 4] = 1;
    }
    flagGeo.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(skinIndices, 4));
    flagGeo.setAttribute("skinWeight", new THREE.Float32BufferAttribute(skinWeights, 4));
    skinnedMesh = new THREE.SkinnedMesh(flagGeo, bodyMat);
    skinnedMesh.name = "Kart_FlagSkinned";
    skinnedMesh.add(boneA);
    skinnedMesh.bind(skel);
    root.add(skinnedMesh);
  }

  return {
    root,
    chassis,
    fairing,
    wheels,
    skinnedMesh,
    materials: { bodyMat, trimMat, tireMat },
    textures: { albedoMap, normalMap, roughnessMap },
  };
}

describe("@pressmake/three-runtime — KartRider Drift Physics, Chibi Driver & Cohesive Fleet", () => {
  it("enforces zero-input stationary invariant and true free-plane heading (never auto-drives or snaps to curves)", () => {
    const bus = new ContactBus();
    const track = makeOvalCircuit();
    const kart = new KartDriftController({ track, bus, objectId: "player-kart" });

    const startX = kart.state.x;
    const startZ = kart.state.z;
    for (let i = 0; i < 600; i++) {
      kart.step(IDLE_INPUT);
    }

    expect(kart.state.speed).toBe(0);
    expect(kart.state.distance).toBe(0);
    expect(kart.state.x).toBe(startX);
    expect(kart.state.z).toBe(startZ);
    expect(kart.state.lap).toBe(1);
    expect(bus.count()).toBe(0);

    // Free-plane invariant on curved track: throttle=1, steer=0 keeps exact straight heading before wall contact
    const curved = makeCurvedOpenTrack(22);
    const freeKart = new KartDriftController({ track: curved, bus: new ContactBus() });
    const initialHeading = freeKart.state.heading;
    for (let i = 0; i < 165; i++) {
      freeKart.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    }
    expect(freeKart.state.wallImpactCount).toBe(0);
    expect(freeKart.state.heading).toBeCloseTo(initialHeading, 6);
    // Because the road curves right (+X) while kart drives straight (-Z), lateral offset becomes markedly negative
    expect(Math.abs(freeKart.state.lateralOffset)).toBeGreaterThan(2.5);
  });

  it("supports instant 150ms crisp tap-drift (点漂) opening the post-drift mini-boost window cleanly", () => {
    const bus = new ContactBus();
    const track = makeStraightOpenTrack(16);
    const kart = new KartDriftController({ track, bus, objectId: "player-kart" });

    // Accelerate to cruising speed
    for (let i = 0; i < 70; i++) {
      kart.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    }
    expect(kart.state.speed).toBeGreaterThan(18);
    expect(kart.state.driftPhase).toBe("grip");

    // 150ms crisp tap-drift (9 ticks at 60Hz)
    for (let i = 0; i < 9; i++) {
      kart.step({ throttle: 1, brake: 0, steer: 1, drift: true, driftPressed: i === 0 });
      expect(kart.state.driftPhase).toBe("drifting");
      expect(kart.state.drifting).toBe(true);
    }
    expect(kart.state.driftDuration).toBeCloseTo(0.15, 2);
    expect(kart.state.peakAbsSlip).toBeGreaterThanOrEqual(0.14);

    // Release drift -> immediately exits into recovering and opens 0.65s mini-boost window
    kart.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    expect(kart.state.drifting).toBe(false);
    expect(kart.state.driftPhase).toBe("recovering");
    expect(kart.state.miniBoostWindow).toBeGreaterThan(0.6);
    expect(kart.state.miniBoostCharges).toBe(1);
  });

  it("differentiates counter-steer (反打拉车头) from neutral and sustained drift by measurably reducing slip and straightening heading", () => {
    const track = makeStraightOpenTrack(28);
    const kartCounter = new KartDriftController({ track, bus: new ContactBus() });
    const kartNeutral = new KartDriftController({ track, bus: new ContactBus() });
    const kartHold = new KartDriftController({ track, bus: new ContactBus() });

    const all = [kartCounter, kartNeutral, kartHold];
    // Accelerate identically
    for (let i = 0; i < 70; i++) {
      for (const k of all) k.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    }
    // Initiate identical right drift for 0.35s
    for (let i = 0; i < 21; i++) {
      for (const k of all) k.step({ throttle: 1, brake: 0, steer: 1, drift: true, driftPressed: i === 0 });
    }

    const headingAtSplit = kartCounter.state.heading;
    const slipAtSplit = Math.abs(kartCounter.state.slipAngle);
    expect(slipAtSplit).toBeGreaterThan(0.25);

    // Next 0.25s: counter-steer left (-1) vs neutral (0) vs hold right (+1)
    for (let i = 0; i < 15; i++) {
      kartCounter.step({ throttle: 1, brake: 0, steer: -1, drift: true });
      kartNeutral.step({ throttle: 1, brake: 0, steer: 0, drift: true });
      kartHold.step({ throttle: 1, brake: 0, steer: 1, drift: true });
    }

    expect(kartCounter.state.counterSteering).toBe(true);
    expect(kartHold.state.counterSteering).toBe(false);

    // Counter-steering measurably shrinks slip angle vs both neutral and sustained drift
    expect(Math.abs(kartCounter.state.slipAngle)).toBeLessThan(Math.abs(kartNeutral.state.slipAngle) * 0.7);
    expect(Math.abs(kartCounter.state.slipAngle)).toBeLessThan(Math.abs(kartHold.state.slipAngle) * 0.55);

    // Counter-steering rotates nose back (positive heading delta on a right drift) instead of continuing right
    expect(kartCounter.state.heading).toBeGreaterThan(headingAtSplit);
    expect(kartHold.state.heading).toBeLessThan(headingAtSplit);
  });

  it("triggers manual mini-turbo (小喷) inside window, expires cleanly outside window, and chains double-boost (断位双喷)", () => {
    const track = makeStraightOpenTrack(24);

    // A) Manual mini-turbo fires cleanly inside the 0.65s window
    const busA = new ContactBus();
    const kartA = new KartDriftController({ track, bus: busA, objectId: "player-kart" });
    for (let i = 0; i < 70; i++) kartA.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    for (let i = 0; i < 12; i++) kartA.step({ throttle: 1, brake: 0, steer: 1, drift: true });
    kartA.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    expect(kartA.state.miniBoostWindow).toBeGreaterThan(0.6);

    for (let i = 0; i < 8; i++) kartA.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    const speedBeforeMini = kartA.state.speed;
    kartA.step({ throttle: 1, brake: 0, steer: 0, drift: false, miniBoostPressed: true });
    expect(kartA.state.boosting).toBe(true);
    expect(kartA.state.boostSource).toBe("mini-turbo");
    expect(kartA.state.miniBoostTime).toBeGreaterThan(0.55);
    expect(kartA.state.miniBoostCount).toBe(1);
    expect(kartA.state.speed).toBeGreaterThan(speedBeforeMini + 2.5);

    const miniEvents = busA.recent(32).filter((e) => e.kind === "boost_ignite" && e.tag === "mini-turbo");
    expect(miniEvents.length).toBe(1);
    expect(miniEvents[0]!.objectId).toBe("player-kart");

    // B) Unused window expires cleanly back to 0
    const kartB = new KartDriftController({ track, bus: new ContactBus(), objectId: "player-kart" });
    for (let i = 0; i < 70; i++) kartB.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    for (let i = 0; i < 12; i++) kartB.step({ throttle: 1, brake: 0, steer: 1, drift: true });
    kartB.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    expect(kartB.state.miniBoostWindow).toBeGreaterThan(0.6);
    for (let i = 0; i < 45; i++) kartB.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    expect(kartB.state.miniBoostWindow).toBe(0);
    expect(kartB.state.miniBoostCharges).toBe(0);
    kartB.step({ throttle: 1, brake: 0, steer: 0, drift: false, miniBoostPressed: true });
    expect(kartB.state.miniBoostCount).toBe(0);
    expect(kartB.state.boosting).toBe(false);

    // C) Counter-tap double-boost (断位双喷) chains exactly 2 mini-boosts ("mini-turbo" -> "double-boost")
    const busC = new ContactBus();
    const kartC = new KartDriftController({ track, bus: busC, objectId: "player-kart" });
    for (let i = 0; i < 70; i++) kartC.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    // Drift right then release into window
    for (let i = 0; i < 15; i++) kartC.step({ throttle: 1, brake: 0, steer: 1, drift: true });
    kartC.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    expect(kartC.state.miniBoostCharges).toBe(1);
    // Rapid counter-tap left drift (6 ticks = 100ms) -> upgrades to 2 chained mini-boosts
    for (let i = 0; i < 6; i++) kartC.step({ throttle: 1, brake: 0, steer: -1, drift: true });
    kartC.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    expect(kartC.state.miniBoostCharges).toBe(2);
    expect(kartC.state.doubleBoostReady).toBe(true);

    // First tap -> mini-turbo
    kartC.step({ throttle: 1, brake: 0, steer: 0, drift: false, miniBoostPressed: true });
    expect(kartC.state.boostSource).toBe("mini-turbo");
    expect(kartC.state.miniBoostCharges).toBe(1);
    expect(kartC.state.miniBoostWindow).toBeGreaterThan(0.5);
    // Release tap then press second tap -> double-boost
    kartC.step({ throttle: 1, brake: 0, steer: 0, drift: false, miniBoostPressed: false });
    kartC.step({ throttle: 1, brake: 0, steer: 0, drift: false, miniBoostPressed: true });
    expect(kartC.state.boostSource).toBe("double-boost");
    expect(kartC.state.miniBoostCharges).toBe(0);
    expect(kartC.state.miniBoostCount).toBe(2);
    // Third press does nothing
    kartC.step({ throttle: 1, brake: 0, steer: 0, drift: false, miniBoostPressed: false });
    kartC.step({ throttle: 1, brake: 0, steer: 0, drift: false, miniBoostPressed: true });
    expect(kartC.state.miniBoostCount).toBe(2);

    const igniteTags = busC
      .recent(64)
      .filter((e) => e.kind === "boost_ignite")
      .map((e) => e.tag);
    expect(igniteTags).toEqual(["mini-turbo", "double-boost"]);
  });

  it("charges 2-slot N2O canisters with rollover, caps strictly at 2, and spends 1 slot for a 2.8s nitro surge", () => {
    const bus = new ContactBus();
    const track = makeOvalCircuit(18);
    const kart = new KartDriftController({
      track,
      bus,
      objectId: "player-kart",
      tuning: { nitroChargeRate: 1.5 },
    });

    for (let i = 0; i < 60; i++) kart.step({ throttle: 1, brake: 0, steer: 0, drift: false });

    // Alternate left/right drifts to stay comfortably on track while charging >2 full canisters worth
    let sawRolloverAfterFirstSlot = false;
    for (let cycle = 0; cycle < 10; cycle++) {
      const dir = cycle % 2 === 0 ? 1 : -1;
      for (let i = 0; i < 36; i++) {
        kart.step({ throttle: 1, brake: 0, steer: dir, drift: true });
        if (kart.state.nitroSlots === 1 && kart.state.nitroGauge > 0) {
          sawRolloverAfterFirstSlot = true;
        }
      }
      for (let i = 0; i < 10; i++) {
        kart.step({ throttle: 1, brake: 0, steer: 0, drift: false });
      }
    }

    expect(sawRolloverAfterFirstSlot).toBe(true);
    expect(kart.state.nitroSlots).toBe(2);
    expect(kart.state.nitroGauge).toBe(0);

    // Spend slot #1
    kart.step({ throttle: 1, brake: 0, steer: 0, drift: false, nitroPressed: true });
    expect(kart.state.nitroSlots).toBe(1);
    expect(kart.state.nitroTime).toBeCloseTo(2.8, 3);
    expect(kart.state.boostSource).toBe("nitro");
    expect(kart.state.boosting).toBe(true);

    // Confirm ContactBus emitted nitro boost_ignite tagged with objectId
    const nitroIgnites = bus.recent(64).filter((e) => e.kind === "boost_ignite" && e.tag === "nitro");
    expect(nitroIgnites.length).toBe(1);
    expect(nitroIgnites[0]!.objectId).toBe("player-kart");

    // Spend slot #2, then verify 3rd press does nothing at 0 slots
    kart.step({ throttle: 1, brake: 0, steer: 0, drift: false, nitroPressed: false });
    kart.step({ throttle: 1, brake: 0, steer: 0, drift: false, nitroPressed: true });
    expect(kart.state.nitroSlots).toBe(0);
    expect(kart.state.nitroCount).toBe(2);
    kart.step({ throttle: 1, brake: 0, steer: 0, drift: false, nitroPressed: false });
    kart.step({ throttle: 1, brake: 0, steer: 0, drift: false, nitroPressed: true });
    expect(kart.state.nitroCount).toBe(2);
  });

  it("triggers shared track boost pads once per crossing with per-pad cooldown", () => {
    const bus = new ContactBus();
    const track = makeStraightOpenTrack(12);
    const kart = new KartDriftController({
      track,
      bus,
      objectId: "player-kart",
      boostPads: [
        { s: 32, lateral: 0, length: 9, width: 5 },
        { s: 130, lateral: 0, length: 9, width: 5 },
      ],
    });

    for (let i = 0; i < 120; i++) {
      kart.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    }

    // First pad crossed around s=32, should fire exactly once while traversing its 9m length
    const padEventsAfterFirst = bus.recent(128).filter((e) => e.kind === "boost_ignite" && e.tag === "boost-pad");
    expect(kart.state.padBoostCount).toBe(1);
    expect(padEventsAfterFirst.length).toBe(1);
    expect(padEventsAfterFirst[0]!.objectId).toBe("player-kart");

    // Continue through second pad at s=130 -> fires cleanly as pad #2
    for (let i = 0; i < 160; i++) {
      kart.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    }
    expect(kart.state.padBoostCount).toBe(2);
  });

  it("clamps glancing wall scrapes inside the road while preserving forward momentum", () => {
    const bus = new ContactBus();
    const track = makeStraightOpenTrack(10);
    const kart = new KartDriftController({
      track,
      bus,
      objectId: "player-kart",
      vehicleHalfWidth: 1.0,
      spawnLateral: 6.8,
    });

    // Build speed straight, then steer gently right (~12 deg) into the right wall
    for (let i = 0; i < 65; i++) {
      kart.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    }
    const speedBeforeScrape = kart.state.speed;
    expect(speedBeforeScrape).toBeGreaterThan(20);

    for (let i = 0; i < 45; i++) {
      kart.step({ throttle: 1, brake: 0, steer: i < 10 ? 0.55 : 0, drift: false });
    }

    expect(Math.abs(kart.state.lateralOffset)).toBeLessThanOrEqual(track.roadHalfWidth - 1.0 + 1e-4);
    expect(kart.state.wallImpactCount).toBeGreaterThanOrEqual(1);
    // Shallow glancing scrape preserves > 75% of forward speed instead of dead-stopping
    expect(kart.state.speed).toBeGreaterThan(speedBeforeScrape * 0.75);

    const wallEvents = bus.recent(64).filter((e) => e.kind === "hazard_hit");
    expect(wallEvents.length).toBeGreaterThanOrEqual(1);
    expect(wallEvents[0]!.objectId).toBe("player-kart");
  });

  it("does not auto-steer around a wall under throttle alone and still lets the driver recover", () => {
    // Tight curved circuit reproduced from a 3D game's throttle-only wall riding, reduced to
    // the track and player. No opponents, renderer, gameplay logic, or boost pads required.
    const track = new SplineRoadTrack({
      closed: true,
      roadHalfWidth: 7.9,
      samplesPerSegment: 36,
      points: [
        [0, 42], [0, 24], [1, 1], [13, -21], [39, -33], [65, -27],
        [84, -8], [87, 16], [71, 35], [64, 56], [44, 73], [17, 73], [-5, 62],
      ].map(([x, z]) => ({ x: x!, y: 0.12, z: z! })),
    });
    const kart = new KartDriftController({
      track, bus: new ContactBus(), finishLineS: 22, spawnS: 9, vehicleHalfWidth: 1.03,
      tuning: { topSpeed: 0.83, accelRate: 1.17 },
    });
    const initialHeading = kart.state.heading;
    const neutralThrottle = { ...IDLE_INPUT, throttle: 1 };
    for (let i = 0; i < 480; i++) {
      kart.step(neutralThrottle);
      expect(Math.abs(kart.state.lateralOffset)).toBeLessThanOrEqual(6.87 + 1e-4);
    }
    // A throttle-only kart meets the outer wall at the first bend and may scrape,
    // but cannot use contact to steer through checkpoints at race pace.
    expect(kart.state.wallImpactCount).toBeGreaterThan(3);
    expect(kart.state.speed).toBeLessThan(8);
    expect(kart.state.lapProgress).toBeLessThan(0.2);
    expect(kart.state.checkpointIndex).toBe(0);
    expect(kart.state.heading).toBe(initialHeading);

    // A player who steers back to the course is not pinned or permanently penalized.
    for (let i = 0; i < 240; i++) {
      const { x, z, trackS, speed, heading } = kart.state;
      const ahead = track.sampleAtS(trackS + 9 + speed * 0.3, 0);
      const target = Math.atan2(-(ahead.centerX - x), -(ahead.centerZ - z));
      const error = Math.atan2(Math.sin(heading - target), Math.cos(heading - target));
      kart.step({ ...neutralThrottle, steer: Math.max(-1, Math.min(1, 2.35 * error)) });
    }
    expect(kart.state.speed).toBeGreaterThan(16);
    expect(Math.abs(kart.state.lateralOffset)).toBeLessThan(3);
    expect(kart.state.checkpointIndex).toBeGreaterThanOrEqual(1);
  });

  it("uses directional sequential checkpoints to block reverse/oscillation lap cheese while counting real forward laps", () => {
    const bus = new ContactBus();
    const track = makeOvalCircuit(14);
    const kart = new KartDriftController({ track, bus, objectId: "player-kart", checkpointCount: 4 });

    // Reverse backward across s=0 into sector 3, then drive forward back across s=0 -> MUST NOT increment lap!
    for (let i = 0; i < 140; i++) {
      kart.step({ throttle: 0, brake: 1, steer: 0, drift: false });
    }
    expect(kart.state.trackS).toBeGreaterThan(track.totalLength * 0.85);
    expect(kart.state.checkpointIndex).toBe(0);
    expect(kart.state.lap).toBe(1);

    for (let i = 0; i < 140; i++) {
      kart.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    }
    expect(kart.state.lap).toBe(1);
    expect(kart.state.checkpointIndex).toBe(0);

    // Now drive forward smoothly around the entire oval with a simple steering-to-road-tangent driver
    kart.reset();
    let maxCheckpointSeen = 0;
    for (let i = 0; i < 2400 && kart.state.lap < 2; i++) {
      const ahead = track.sampleAtS(kart.state.trackS + 14, 0);
      const targetHeading = Math.atan2(-(ahead.centerX - kart.state.x), -(ahead.centerZ - kart.state.z));
      let err = targetHeading - kart.state.heading;
      while (err > Math.PI) err -= Math.PI * 2;
      while (err < -Math.PI) err += Math.PI * 2;
      const steer = Math.max(-1, Math.min(1, -err * 2.2));
      kart.step({ throttle: 1, brake: 0, steer, drift: false });
      maxCheckpointSeen = Math.max(maxCheckpointSeen, kart.state.checkpointIndex);
    }

    expect(maxCheckpointSeen).toBe(3);
    expect(kart.state.lap).toBe(2);
    expect(kart.state.checkpointIndex).toBe(0);
    expect(bus.recent(128).some((e) => e.kind === "objective_hit" && e.tag === "lap-complete")).toBe(true);
  });

  it("produces bit-identical deterministic replays after reset and supports setTuning/getTuning", () => {
    const track = makeOvalCircuit(14);
    const bus = new ContactBus();
    const kart = new KartDriftController({
      track,
      bus,
      objectId: "player-kart",
      boostPads: [{ s: 45, lateral: 0, length: 8, width: 6 }],
    });

    expect(kart.getTuning()).toEqual(DEFAULT_KART_DRIFT_TUNING);
    const updated = kart.setTuning({ topSpeed: 1.1, nitroChargeRate: 1.4 });
    expect(updated.topSpeed).toBe(1.1);
    expect(updated.nitroChargeRate).toBe(1.4);

    const run = () => {
      const frames: Array<{ x: number; z: number; heading: number; speed: number; slip: number; nitro: number }> = [];
      for (let i = 0; i < 220; i++) {
        const drift = i >= 60 && i < 95;
        const steer = i >= 60 && i < 82 ? 1 : i >= 82 && i < 95 ? -0.6 : 0;
        const miniBoostPressed = i === 100;
        const nitroPressed = i === 145;
        kart.step({ throttle: 1, brake: 0, steer, drift, miniBoostPressed, nitroPressed });
        frames.push({
          x: kart.state.x,
          z: kart.state.z,
          heading: kart.state.heading,
          speed: kart.state.speed,
          slip: kart.state.slipAngle,
          nitro: kart.state.nitroGauge + kart.state.nitroSlots,
        });
      }
      return { frames, state: { ...kart.state }, busCount: bus.count() };
    };

    const first = run();
    kart.reset();
    bus.reset();
    const replay = run();

    expect(replay.frames).toEqual(first.frames);
    expect(replay.state).toEqual(first.state);
    expect(replay.busCount).toBe(first.busCount);
  });

  it("maps both classic KartRider PC keys (Arrows+Shift+Ctrl) and WASD (WASD+Space+X) with rising-edge mini-boost tap", () => {
    expect(KART_DEFAULT_KEY_BINDINGS.drift).toEqual(expect.arrayContaining(["ShiftLeft", "ShiftRight", "Space"]));
    expect(KART_DEFAULT_KEY_BINDINGS.nitro).toEqual(expect.arrayContaining(["ControlLeft", "ControlRight", "KeyX"]));

    const input = createKartInputState();
    input.onKeyDown("ArrowUp");
    input.onKeyDown("ArrowRight");
    input.onKeyDown("ShiftLeft");
    const tick1 = input.consumeInput();
    expect(tick1).toMatchObject({
      throttle: 1,
      brake: 0,
      steer: 1,
      drift: true,
      driftPressed: true,
      miniBoostPressed: true,
      nitroPressed: false,
      autoMiniBoost: false,
    });

    // Holding keys + repeat event must NOT re-trigger rising-edge latches
    input.onKeyDown("ArrowUp", true);
    const tick2 = input.consumeInput();
    expect(tick2.throttle).toBe(1);
    expect(tick2.driftPressed).toBe(false);
    expect(tick2.miniBoostPressed).toBe(false);

    // Releasing ArrowUp and tapping KeyW triggers manual mini-boost rising edge; KeyX triggers nitro
    input.onKeyUp("ArrowUp");
    input.onKeyUp("ArrowRight");
    input.onKeyUp("ShiftLeft");
    input.onKeyDown("KeyW");
    input.onKeyDown("KeyA");
    input.onKeyDown("Space");
    input.onKeyDown("KeyX");
    const tick3 = input.consumeInput();
    expect(tick3).toMatchObject({
      throttle: 1,
      steer: -1,
      drift: true,
      driftPressed: true,
      miniBoostPressed: true,
      nitroPressed: true,
    });
  });

  it("filters opponent ContactBus objectId events out of player createSignatureEffects", () => {
    const scene = new THREE.Scene();
    const bus = new ContactBus();
    const heroMount = new THREE.Group();
    heroMount.userData.pressmakeObjectId = "player-kart";
    scene.add(heroMount);

    const fx = createSignatureEffects(scene, bus, {
      look: "stylized-cel",
      heroMount,
      seed: 99,
    });

    // Rival boosts, drifts, and crashes MUST NOT ignite player exhaust, smoke, or shards
    bus.emit({
      kind: "boost_ignite",
      tick: 1,
      position: [4, 0.4, -10],
      normal: [0, 1, 0],
      velocity: [0, 0, -32],
      speed: 32,
      surface: "asphalt",
      intensity: 1.2,
      objectId: "rival-1",
      tag: "nitro",
    });
    bus.emit({
      kind: "ground_carve",
      tick: 2,
      position: [4, 0.1, -11],
      normal: [0, 1, 0],
      velocity: [2, 0, -25],
      speed: 25,
      surface: "asphalt",
      intensity: 1.0,
      objectId: "rival-1",
      tag: "drift",
    });
    bus.emit({
      kind: "hazard_hit",
      tick: 3,
      position: [4, 0.4, -12],
      normal: [0, 1, 0],
      velocity: [0, 0, -15],
      speed: 15,
      surface: "asphalt",
      intensity: 1.0,
      objectId: "rival-2",
      tag: "wall-crash",
    });

    fx.update(1 / 30, { position: [0, 0, 0], speed: 20, drifting: false, boosting: false, boost: 0 });
    expect(fx.exhaustLight.intensity).toBe(0);
    expect(fx.getStats().activeSmokePuffs).toBe(0);
    expect(fx.getStats().activeShards).toBe(0);

    // Player-tagged events DO trigger player VFX immediately
    bus.emit({
      kind: "boost_ignite",
      tick: 4,
      position: [0, 0.4, -2],
      normal: [0, 1, 0],
      velocity: [0, 0, -34],
      speed: 34,
      surface: "asphalt",
      intensity: 1.1,
      objectId: "player-kart",
      tag: "nitro",
    });
    bus.emit({
      kind: "ground_carve",
      tick: 5,
      position: [0, 0.1, -3],
      normal: [0, 1, 0],
      velocity: [2, 0, -28],
      speed: 28,
      surface: "asphalt",
      intensity: 0.9,
      objectId: "player-kart",
      tag: "drift",
    });
    bus.emit({
      kind: "hazard_hit",
      tick: 6,
      position: [0, 0.4, -4],
      normal: [0, 1, 0],
      velocity: [1, 0, -18],
      speed: 18,
      surface: "asphalt",
      intensity: 0.9,
      objectId: "player-kart",
      tag: "wall-scrape",
    });

    fx.update(1 / 30, { position: [0, 0, -4], speed: 34, drifting: false, boosting: false, boost: 0 });
    expect(fx.exhaustLight.intensity).toBeGreaterThan(0);
    expect(fx.getStats().activeSmokePuffs).toBeGreaterThan(0);
    expect(fx.getStats().activeShards).toBeGreaterThan(0);

    fx.dispose();
  });

  it("builds a zero-primitive stylized chibi driver, mounts it visibly onto the hero, and animates on setMotion()", async () => {
    const scene = new THREE.Scene();
    const fixture = buildTexturedKartFixture();

    const hero = createHeroPresentation(scene, {
      model: fixture.root,
      assetKind: "vehicle",
      look: "stylized-cel",
      objectId: "player-kart",
      driver: {
        helmetColor: 0xffffff,
        suitColor: 0x2563eb,
        stripeColor: 0xef4444,
      },
    });
    await hero.ready;

    expect(hero.driverHandle).not.toBeNull();
    const dh = hero.driverHandle!;
    expect(dh.root.userData.pressmakeRole).toBe("driver");
    expect(dh.root.userData.pressmakeVisibleDriver).toBe(true);
    expect(hero.root.userData.pressmakeObjectId).toBe("player-kart");

    let driverMeshCount = 0;
    const primitiveMatches: string[] = [];
    dh.root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      if (mesh.name === "PressMakeSmoothOutline" || mesh.userData?.pressmakeOutline || mesh.userData?.__pressmakeOutline) return;
      driverMeshCount += 1;
      const gType = mesh.geometry?.type ?? "";
      if (KNOWN_PRIMITIVE_RE.test(gType)) primitiveMatches.push(`${mesh.name}:${gType}`);
      expect(mesh.geometry.getAttribute("position").count).toBeGreaterThan(36);
      expect(mesh.castShadow).toBe(true);
    });
    expect(driverMeshCount).toBeGreaterThanOrEqual(8);
    expect(primitiveMatches).toEqual([]);

    const initHeadYaw = dh.headPivot.rotation.y;
    const initTorsoRoll = dh.torsoPivot.rotation.z;
    const initTorsoPitch = dh.torsoPivot.rotation.x;

    for (let i = 0; i < 12; i++) {
      hero.setMotion({ speed: 30, steer: 0.45, slip: 0.55, boost: 0.9, brake: 0, dt: 1 / 30 });
    }

    expect(Math.abs(dh.headPivot.rotation.y - initHeadYaw)).toBeGreaterThan(0.12);
    expect(Math.abs(dh.torsoPivot.rotation.z - initTorsoRoll)).toBeGreaterThan(0.08);
    expect(Math.abs(dh.torsoPivot.rotation.x - initTorsoPitch)).toBeGreaterThan(0.05);

    // Direct standalone mountSeatedDriver + createStylizedChibiDriver sanity check
    const standaloneBody = new THREE.Group();
    const standaloneDriver = createStylizedChibiDriver({ scarf: true });
    const standaloneHandle = mountSeatedDriver(standaloneBody, standaloneDriver, {
      seatOffset: [0, 0.52, 0.1],
    });
    expect(standaloneHandle.root.position.y).toBeCloseTo(0.52, 5);
    standaloneHandle.update({ speed: 24, steer: -0.5, slip: -0.4, boost: 0.6, dt: 1 / 30 });
    expect(standaloneHandle.headPivot.rotation.y).toBeLessThan(-0.05);
    expect(standaloneHandle.torsoPivot.rotation.z).toBeLessThan(-0.02);
    standaloneHandle.dispose();

    hero.dispose();
    expect(scene.children).toHaveLength(0);
  });

  it("clones hero assets for cohesive opponents preserving baked PBR textures and independent wheels/materials/skeletons", () => {
    const fixture = buildTexturedKartFixture(true);
    // Mirror actor-loader's parser association marker on the imported chassis node.
    fixture.root.getObjectByName("Kart_Chassis")!.userData.pressmakeGlbNodeIndex = 0;
    const rival = cloneHeroAssetForOpponent(fixture.root, {
      number: 2,
      accentColor: 0x2563eb,
      helmetColor: 0xfacc15,
      objectId: "rival-2",
    });

    expect(rival.userData.pressmakeRole).toBe("opponent");
    expect(rival.userData.pressmakeAssetSource).toBe("shared-glb");
    expect(rival.userData.pressmakeObjectId).toBe("rival-2");
    expect(rival.userData.pressmakeRaceNumber).toBe("2");

    // 1. Baked PBR textures strictly preserved on a CLONED (independent) material instance
    const rivalChassis = rival.getObjectByName("Kart_Chassis") as THREE.Mesh;
    expect(rivalChassis).toBeDefined();
    const rivalBodyMat = rivalChassis.material as THREE.MeshStandardMaterial;
    expect(rivalBodyMat).not.toBe(fixture.materials.bodyMat);
    expect(rivalBodyMat.map).toBe(fixture.textures.albedoMap);
    expect(rivalBodyMat.normalMap).toBe(fixture.textures.normalMap);
    expect(rivalBodyMat.roughnessMap).toBe(fixture.textures.roughnessMap);

    // Untextured body_paint slot tinted cleanly to rival accent color without mutating hero material
    const rivalFairing = rival.getObjectByName("Kart_NoseFairing") as THREE.Mesh;
    const rivalTrimMat = rivalFairing.material as THREE.MeshStandardMaterial;
    expect(rivalTrimMat).not.toBe(fixture.materials.trimMat);
    expect(rivalTrimMat.color.getHex()).toBe(0x2563eb);
    expect(fixture.materials.trimMat.color.getHex()).toBe(0xef4444);

    // 2. Wheels are completely independent Object3D instances
    const rivalWheelFL = rival.getObjectByName("Wheel_FL")!;
    expect(rivalWheelFL).toBeDefined();
    expect(rivalWheelFL).not.toBe(fixture.wheels[0]);
    rivalWheelFL.rotation.y = 0.42;
    expect(fixture.wheels[0]!.rotation.y).toBe(0);

    // 3. SkinnedMesh cloned via SkeletonUtils with an independent Skeleton
    const rivalFlag = rival.getObjectByName("Kart_FlagSkinned") as THREE.SkinnedMesh;
    expect(rivalFlag).toBeDefined();
    expect(rivalFlag.isSkinnedMesh).toBe(true);
    expect(rivalFlag.skeleton).not.toBe(fixture.skinnedMesh!.skeleton);

    // 4. Livery plates, trim, and seated chibi driver use ZERO raw primitive geometries
    const liveryKit = rival.getObjectByName("OpponentLiveryKit")!;
    expect(liveryKit).toBeDefined();
    const plates = rival.getObjectByName("OpponentNumberPlates") as THREE.Mesh;
    expect(plates).toBeDefined();
    expect((plates.material as THREE.MeshStandardMaterial).map).toBeInstanceOf(THREE.Texture);
    expect(KNOWN_PRIMITIVE_RE.test(plates.geometry.type)).toBe(false);

    const driverMount = rival.getObjectByName("PressMakeSeatedDriverMount")!;
    expect(driverMount).toBeDefined();
    expect(driverMount.userData.pressmakeVisibleDriver).toBe(true);
  });

  it("preserves all 4 extracted wheels when cloning hero.root or hero.body, recolors cel driver materials, and disposes cleanly", async () => {
    const scene = new THREE.Scene();
    const fixture = buildTexturedKartFixture();
    const hero = createHeroPresentation(scene, {
      model: fixture.root,
      assetKind: "vehicle",
      look: "stylized-cel",
      objectId: "player-kart",
      driver: {
        scale: 0.5,
        helmetColor: 0xffffff,
        suitColor: 0x2563eb,
        stripeColor: 0xef4444,
      },
    });
    await hero.ready;

    // 1. Driver explicit scale is applied ONCE (0.5), never squared to 0.25!
    const dh = hero.driverHandle!;
    expect(dh.driver.scale.x * dh.root.scale.x).toBeCloseTo(0.5, 5);

    // 2. Cloning hero.root preserves all 4 articulated wheels and strips hero-only contactShadow / headlight / taillight extras.
    const rivalFromRoot = cloneHeroAssetForOpponent(hero.root, {
      number: 7,
      accentColor: 0x10b981,
      helmetColor: 0xfacc15,
      suitColor: 0x7c3aed,
      look: "stylized-cel",
      objectId: "rival-root",
    });
    for (const wName of ["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]) {
      expect(rivalFromRoot.getObjectByName(wName), `root clone missing ${wName}`).toBeDefined();
    }
    expect(rivalFromRoot.getObjectByName("PressMakeContactShadow")).toBeUndefined();
    expect(rivalFromRoot.getObjectByName("PressMakeHeadlightHaze")).toBeUndefined();
    expect(rivalFromRoot.getObjectByName("PressMakeTaillightGlow")).toBeUndefined();

    expect(rivalFromRoot.userData.pressmakeAssetSource).toBe("shared-vehicle");

    // Cel MeshToonMaterial helmet & suit slots actually recolor on rivals without mutating hero!
    const rivalHelmet = rivalFromRoot.getObjectByName("ChibiDriver_Helmet") as THREE.Mesh;
    const rivalSuit = rivalFromRoot.getObjectByName("ChibiDriver_TorsoSuit") as THREE.Mesh;
    expect(rivalHelmet.material).toBeInstanceOf(THREE.MeshToonMaterial);
    expect((rivalHelmet.material as THREE.MeshToonMaterial).color.getHex()).toBe(0xfacc15);
    expect((rivalSuit.material as THREE.MeshToonMaterial).color.getHex()).toBe(0x7c3aed);
    const heroHelmet = hero.body.getObjectByName("ChibiDriver_Helmet") as THREE.Mesh;
    expect((heroHelmet.material as THREE.MeshToonMaterial).color.getHex()).toBe(0xffffff);

    // 3. Cloning hero.body ALSO pulls in sibling wheelGroundGroup wheels!
    const rivalFromBody = cloneHeroAssetForOpponent(hero.body, {
      number: 9,
      accentColor: 0xf97316,
      look: "stylized-cel",
      objectId: "rival-body",
    });
    for (const wName of ["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]) {
      expect(rivalFromBody.getObjectByName(wName), `body clone missing ${wName}`).toBeDefined();
    }

    // 4. Cloned built-in chibi driver can be remounted safely via mountSeatedDriver without stale pivot crashes,
    //    and non-chibi driver autoFit uses local bounds inside a scaled parent body!
    const clonedChibi = createStylizedChibiDriver({ look: "stylized-cel" }).clone(true);
    const remountBody = new THREE.Group();
    const remountHandle = mountSeatedDriver(remountBody, clonedChibi, { autoFit: true });
    expect(() => remountHandle.update({ speed: 20, steer: -0.4, slip: -0.2, dt: 1 / 30 })).not.toThrow();
    expect(remountHandle.headPivot.rotation.y).toBeLessThan(-0.04);
    remountHandle.dispose();

    const scaledParent = new THREE.Group();
    scaledParent.scale.setScalar(3);
    const bodyA = new THREE.Group();
    bodyA.add(new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.0, 2.2), new THREE.MeshStandardMaterial()));
    const bodyB = new THREE.Group();
    bodyB.add(new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.0, 2.2), new THREE.MeshStandardMaterial()));
    scaledParent.add(bodyB);
    const customDriverA = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.8, 0.4), new THREE.MeshStandardMaterial());
    const customDriverB = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.8, 0.4), new THREE.MeshStandardMaterial());
    const fitA = mountSeatedDriver(bodyA, customDriverA, { autoFit: true });
    const fitB = mountSeatedDriver(bodyB, customDriverB, { autoFit: true });
    expect(fitB.root.scale.x).toBeCloseTo(fitA.root.scale.x, 4);
    fitA.dispose();
    fitB.dispose();

    // 5. disposeClonedOpponent frees rival resources without touching hero scene!
    scene.add(rivalFromRoot, rivalFromBody);
    disposeClonedOpponent(rivalFromRoot);
    disposeClonedOpponent(rivalFromBody);
    expect(scene.children).not.toContain(rivalFromRoot);
    expect(scene.children).not.toContain(rivalFromBody);

    hero.dispose();
  });

  it("handles back-to-back latched nitro presses, blocks reverse drift with negative wheel spin, guards sector-1 spawn, and filters rival audio", () => {
    const track = makeOvalCircuit(16);

    // 1. Back-to-back nitroPressed: true on consecutive ticks spends both slots without dropping press #2
    const bus = new ContactBus();
    const nitroKart = new KartDriftController({ track, bus, objectId: "player-kart", initialNitroSlots: 2 });
    nitroKart.step({ throttle: 1, brake: 0, steer: 0, drift: false, nitroPressed: true });
    nitroKart.step({ throttle: 1, brake: 0, steer: 0, drift: false, nitroPressed: true });
    expect(nitroKart.state.nitroSlots).toBe(0);
    expect(nitroKart.state.nitroCount).toBe(2);

    // 2. Reversing at high speed must NEVER enter drift and spins wheels backwards (wheelSpin < 0)
    const revKart = new KartDriftController({ track: makeStraightOpenTrack(16), bus: new ContactBus(), spawnS: 80 });
    for (let i = 0; i < 90; i++) {
      revKart.step({ throttle: 0, brake: 1, steer: 1, drift: true, driftPressed: i === 60 });
    }
    expect(revKart.state.drifting).toBe(false);
    expect(revKart.state.driftPhase).toBe("grip");
    expect(revKart.state.wheelSpin).toBeLessThan(-5);

    // 3. Spawning inside sector 1 must NOT falsely credit checkpoint 1 before actually crossing boundary 1/N
    const sector1Kart = new KartDriftController({
      track,
      bus: new ContactBus(),
      checkpointCount: 4,
      spawnS: track.totalLength * 0.30,
    });
    for (let i = 0; i < 20; i++) {
      sector1Kart.step({ throttle: 1, brake: 0, steer: 0, drift: false });
    }
    expect(sector1Kart.state.checkpointIndex).toBe(0);

    // 4. createLayeredAudioEngine ignores rival ContactBus events while playing player events
    const prevWindow = (globalThis as { window?: unknown }).window;
    class FakeAudioContext {
      state = "running";
      sampleRate = 48_000;
      currentTime = 0;
      destination = {};
      createDynamicsCompressor() {
        return { threshold: { value: 0 }, ratio: { value: 1 }, connect() {} };
      }
      createGain() {
        return {
          gain: { value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} },
          connect() {},
          disconnect() {},
        };
      }
      createAnalyser() {
        return { fftSize: 256, connect() {}, getFloatTimeDomainData() {} };
      }
      createBuffer(_c: number, len: number) {
        const data = new Float32Array(len);
        return { getChannelData: () => data };
      }
      createBufferSource() {
        return { buffer: null, loop: false, connect() {}, start() {} };
      }
      createBiquadFilter() {
        return { type: "bandpass", frequency: { value: 0, setTargetAtTime() {} }, Q: { value: 0 }, connect() {} };
      }
      createOscillator() {
        return {
          type: "triangle",
          frequency: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
          connect() {},
          disconnect() {},
          start() {},
          stop() {},
          onended: null as null | (() => void),
        };
      }
      resume() { return Promise.resolve(); }
      suspend() { return Promise.resolve(); }
      close() { this.state = "closed"; return Promise.resolve(); }
    }
    (globalThis as { window?: unknown }).window = { AudioContext: FakeAudioContext };
    try {
      const audioBus = new ContactBus();
      const audio = createLayeredAudioEngine(audioBus, { objectId: "player-kart" });
      audio.unlock();
      audioBus.emit({
        kind: "boost_ignite",
        tick: 1,
        position: [0, 0, 0],
        normal: [0, 1, 0],
        velocity: [0, 0, -25],
        speed: 25,
        surface: "asphalt",
        intensity: 1,
        objectId: "rival-1",
      });
      expect(audio.getTelemetry().transientCount).toBe(0);
      audioBus.emit({
        kind: "boost_ignite",
        tick: 2,
        position: [0, 0, 0],
        normal: [0, 1, 0],
        velocity: [0, 0, -25],
        speed: 25,
        surface: "asphalt",
        intensity: 1,
        objectId: "player-kart",
      });
      expect(audio.getTelemetry().transientCount).toBe(1);
      audio.dispose();
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
