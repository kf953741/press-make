import { afterEach, describe, expect, it, vi } from "vitest";
import { GameSnapshotSchema } from "../protocol/src/playtest.js";
import { clippedScreenBounds } from "./three-3d/templates/sand-kite-rescue/src/game/view.js";
import { webGpuPhysicsTuning } from "./three-3d/templates/alpine-drift/src/game/liveTuning.js";
import { PreviewBridgeClient } from "../../apps/workbench/src/bridge-client.js";
import { GameConfigSchema, type TuningParamSpec } from "../protocol/src/creative.js";
import gateConfig from "./phaser-2d/templates/gate-rush/src/config.json";
import { initDormantPreviewBridge as initGateBridge } from "./phaser-2d/templates/gate-rush/src/game/previewBridge.js";
import { GateRushSim } from "./phaser-2d/templates/gate-rush/src/game/sim.js";
import neonConfig from "./phaser-2d/templates/neon-survivor/src/config.json";
import { initDormantPreviewBridge as initNeonBridge } from "./phaser-2d/templates/neon-survivor/src/game/previewBridge.js";
import { NeonSurvivorSim } from "./phaser-2d/templates/neon-survivor/src/game/sim.js";
import pixelConfig from "./phaser-2d/templates/pixel-dash/src/config.json";
import { initDormantPreviewBridge as initPixelBridge } from "./phaser-2d/templates/pixel-dash/src/game/previewBridge.js";
import { PixelDashSim } from "./phaser-2d/templates/pixel-dash/src/game/sim.js";
import skywardConfig from "./three-3d/templates/skyward-drift/src/config.json";
import { initDormantPreviewBridge as initSkywardBridge } from "./three-3d/templates/skyward-drift/src/game/previewBridge.js";
import { SkywardDriftSim } from "./three-3d/templates/skyward-drift/src/game/sim.js";
import kiteConfig from "./three-3d/templates/sand-kite-rescue/src/config.json";
import { SandKiteRescueSim } from "./three-3d/templates/sand-kite-rescue/src/game/sim.js";
import { initDormantPreviewBridge as initKiteBridge } from "./three-3d/templates/sand-kite-rescue/src/game/previewBridge.js";
import alpineConfig from "./three-3d/templates/alpine-drift/src/config.json";
import { initDormantPreviewBridge as initAlpineBridge } from "./three-3d/templates/alpine-drift/src/game/previewBridge.js";
import { AlpineDriftSim } from "./three-3d/templates/alpine-drift/src/game/sim.js";
import voxelConfig from "./three-3d/templates/voxel-arena/src/config.json";
import { initDormantPreviewBridge as initVoxelBridge } from "./three-3d/templates/voxel-arena/src/game/previewBridge.js";
import { VoxelArenaSim } from "./three-3d/templates/voxel-arena/src/game/sim.js";

const WORKBENCH_ORIGIN = "pressmake://workbench";
const PREVIEW_ORIGIN = "http://127.0.0.1:1337";
const NONCE = "test-nonce-1234567890";

function previewFrame() {
  const parent = { postMessage: vi.fn() };
  const preview = Object.assign(new EventTarget(), {
    parent,
    location: new URL(`${PREVIEW_ORIGIN}/?pm_bridge=1`),
    innerWidth: 390,
    innerHeight: 844,
    devicePixelRatio: 2,
    setTimeout, clearTimeout, setInterval, clearInterval,
  });
  vi.stubGlobal("window", preview);
  vi.stubGlobal("fetch", async () => Response.json({
    protocolVersion: 1, nonce: NONCE, parentOrigin: WORKBENCH_ORIGIN,
  }));

  const replies: unknown[] = [];
  const targetWindow = {
    postMessage(data: unknown, origin: string, ports: MessagePort[]) {
      expect(origin).toBe(PREVIEW_ORIGIN);
      const port = ports[0]!;
      const send = port.postMessage.bind(port);
      vi.spyOn(port, "postMessage").mockImplementation((message) => {
        replies.push(message);
        send(message);
      });
      setTimeout(() => preview.dispatchEvent(Object.assign(new Event("message"), {
        data, origin: WORKBENCH_ORIGIN, source: parent, ports,
      })), 0);
    },
  } as unknown as Window;
  return { targetWindow, replies };
}

interface Restartable {
  sceneId: string;
  restart(seed?: number, autoPlay?: boolean): unknown;
}

const hero = {
  objectId: "hero",
  label: "Hero",
  kind: "player" as const,
  screenBounds: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 },
};

interface BridgeTestDeps<Sim> {
  sim: Sim;
  specs: readonly TuningParamSpec[];
  projectObjects: () => (typeof hero & { sceneId: string })[];
  pickAtNormalized: (x: number, y: number) => (typeof hero & { sceneId: string }) | null;
  setSelectedObjectId: (id: string | null) => void;
  clearInputs: () => void;
  suspendAudio: () => void;
  restartRun: (seed?: number, autoPlay?: boolean) => void;
}

function testBridge<Sim extends Restartable>(
  name: string,
  config: unknown,
  makeSim: () => Sim,
  initBridge: (deps: BridgeTestDeps<Sim>) => () => void,
  opts?: { expectRings?: boolean },
) {
  it(`${name} exchanges all live RPCs and full stage projections with PreviewBridgeClient`, async () => {
    const { specs, values } = GameConfigSchema.parse(config);
    const { targetWindow, replies } = previewFrame();
    const sim = makeSim();
    const actor = { ...hero, sceneId: sim.sceneId };
    const setSelectedObjectId = vi.fn();
    const clearInputs = vi.fn();
    const suspendAudio = vi.fn();
    const dispose = initBridge({
      sim, specs, setSelectedObjectId, clearInputs, suspendAudio,
      projectObjects: () => [actor],
      pickAtNormalized: (x, y) => x === 0.5 && y === 0.5 ? actor : null,
      restartRun: (seed, autoPlay) => { sim.restart(seed, autoPlay); },
    });
    const client = new PreviewBridgeClient();

    try {
      expect(await client.connect({
        targetWindow, targetOrigin: PREVIEW_ORIGIN, nonce: NONCE, tuningSpecs: specs,
      })).toMatchObject({ mode: "connected", seed: 0, phase: "menu", tuning: values });
      await vi.waitFor(() => expect(client.getLastProjection()).toMatchObject({
        sceneId: sim.sceneId,
        seed: 0,
        phase: "menu",
        tick: 0,
        score: 0,
        ringsPassed: 0,
        totalRings: expect.any(Number),
        hull: expect.any(Number),
        maxHull: expect.any(Number),
        boostCharge: 1,
        selectedObjectId: null,
        viewport: { cssWidth: 390, cssHeight: 844, dpr: 2 },
        objects: [actor],
      }));
      if (opts?.expectRings === false) {
        expect(client.getLastProjection()!.totalRings).toBeGreaterThanOrEqual(0);
      } else {
        expect(client.getLastProjection()!.totalRings).toBeGreaterThan(0);
      }
      expect(await client.tune({ reducedMotion: true })).toEqual({
        appliedKeys: ["reducedMotion"],
        tuning: { ...values, reducedMotion: true },
      });
      expect(await client.pick(0, 0)).toBeNull();
      expect(await client.pick(0.5, 0.5)).toEqual(actor);
      expect(setSelectedObjectId).toHaveBeenLastCalledWith(actor.objectId);
      expect(await client.select("other")).toBe("other");
      await vi.waitFor(() => expect(client.getLastProjection()?.selectedObjectId).toBe("other"));
      expect(await client.restart(17, false)).toBe(true);
      expect(setSelectedObjectId).toHaveBeenLastCalledWith(null);
      await vi.waitFor(() => expect(client.getLastProjection()).toMatchObject({
        seed: 17, phase: "menu", tick: 0, selectedObjectId: null, boostCharge: 1,
      }));
      expect(await client.restart(0, true)).toBe(true);
      await vi.waitFor(() => expect(client.getLastProjection()).toMatchObject({
        seed: 0, phase: "playing", tick: 0, selectedObjectId: null,
      }));
      await client.teardown();
      expect(replies).toContainEqual({ type: "pm:bridge:torn_down", reqId: expect.any(String) });
      expect(client.getMode()).toBe("disconnected");
      expect(client.getLastProjection()).toBeNull();
      expect(clearInputs).toHaveBeenCalledTimes(3);
      expect(suspendAudio).toHaveBeenCalledTimes(3);
    } finally {
      client.disconnectImmediate();
      dispose();
    }
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("M9 live template bridges", () => {
  testBridge("Neon Survivor", neonConfig, () => new NeonSurvivorSim(neonConfig.values, 0), initNeonBridge);
  testBridge("Pixel Dash", pixelConfig, () => new PixelDashSim(pixelConfig.values, 0), initPixelBridge);
  testBridge("Gate Rush", gateConfig, () => new GateRushSim(gateConfig.values, 0), initGateBridge);
  testBridge("Voxel Arena", voxelConfig, () => new VoxelArenaSim(voxelConfig.values, 0), initVoxelBridge);
  testBridge("Skyward Drift", skywardConfig, () => new SkywardDriftSim(skywardConfig.values, 0), initSkywardBridge);
  testBridge("Sand Kite Rescue", kiteConfig, () => new SandKiteRescueSim(kiteConfig.values, 0), initKiteBridge);
  testBridge("Alpine Drift", alpineConfig, () => new AlpineDriftSim(alpineConfig.values, 0), initAlpineBridge, { expectRings: false });
});

describe("M9 simulation regressions", () => {
  it("dashes horizontally on a new press, charges over fixed ticks, and replays the same seed", () => {
    const sim = new PixelDashSim(pixelConfig.values, 42);
    const idle = { left: false, right: false, jump: false, dash: false };
    const airDash = () => {
      sim.restart(42);
      expect(sim.boostCharge).toBe(1);
      sim.step({ ...idle, jump: true });
      expect(sim.state.player.grounded).toBe(false);
      const before = { ...sim.state.player };
      expect(sim.step({ ...idle, left: true, dash: true })).toContainEqual(
        expect.objectContaining({ tick: 2, event: "boost" }),
      );
      expect(sim.state.player.x).toBeLessThan(before.x - pixelConfig.values.runSpeed / 60);
      expect(sim.state.player.y).toBe(before.y);
      expect(sim.boostCharge).toBe(0);
      sim.step(idle);
      expect(sim.step({ ...idle, dash: true })).toEqual([]);
      expect(sim.boostCharge).toBeGreaterThan(0);
      for (let i = 0; i < 40; i++) sim.step({ ...idle, dash: true });
      expect(sim.boostCharge).toBe(1);
      expect(sim.state.recentEvents.filter(({ event }) => event === "boost")).toHaveLength(2);
      return structuredClone(sim.state);
    };
    expect(airDash()).toEqual(airDash());
    sim.restart(42);
    expect(sim.step({ ...idle, dash: true })).toContainEqual(
      expect.objectContaining({ tick: 1, event: "boost" }),
    );
    expect(sim.state.player.grounded).toBe(true);
    expect(sim.state.player.x).toBeGreaterThan(90 + pixelConfig.values.runSpeed / 60);
  });

  it("uses Pixel Dash's upgraded jump in the run while keeping the live base setting on-grid", () => {
    const sim = new PixelDashSim(pixelConfig.values, 42);
    const jump = { left: false, right: false, jump: true, dash: false };
    sim.state.phase = "upgrade";
    sim.selectUpgrade("wind-stride");
    sim.applyTuningPatch({ jumpVelocity: 600 });
    sim.step(jump);
    const upgradedJump = sim.state.player.vy;
    expect(GameConfigSchema.parse({ ...pixelConfig, values: sim.getTuning() }).values.jumpVelocity).toBe(600);
    sim.restart(42);
    expect(sim.state.activeUpgradeIds).toEqual([]);
    sim.step(jump);
    expect(upgradedJump).toBeLessThan(sim.state.player.vy);
    expect(sim.state.player.vy).toBeCloseTo(-600 + pixelConfig.values.gravity / 60);
  });

  it("applies Neon Survivor's run-only magnet and damage bonuses and clears them on restart", () => {
    const sim = new NeonSurvivorSim(neonConfig.values, 42);
    for (const id of ["overclock-core", "magnet-aegis"]) {
      sim.state.phase = "upgrade";
      sim.selectUpgrade(id);
    }
    sim.applyTuningPatch({ bulletDamage: 6, magnetRadius: 260 });
    const idle = { left: false, right: false, up: false, down: false, boost: false };
    const spawn = () => {
      sim.state.gems.push({ id: "test-gem", x: 290, y: 0, value: 1 });
      sim.state.enemies.push({
        id: "test-enemy", kind: "swarmer", x: 200, y: 0,
        hp: 100, maxHp: 100, speed: 0, radius: 10, flashTicks: 0,
      });
      for (let i = 0; i < 16; i++) sim.step(idle);
    };
    spawn();
    expect(sim.state.gems[0]?.x).toBeLessThan(290);
    expect(sim.state.bullets[0]?.damage).toBe(7);
    expect(GameConfigSchema.parse({ ...neonConfig, values: sim.getTuning() }).values)
      .toMatchObject({ bulletDamage: 6, magnetRadius: 260 });
    sim.restart(42);
    expect(sim.state.fireRateBonus).toBe(1);
    expect(sim.state.activeUpgradeIds).toEqual([]);
    spawn();
    expect(sim.state.gems[0]?.x).toBe(290);
    expect(sim.state.bullets[0]?.damage).toBe(6);
  });

  it("starts Gate Rush with the current menu tuning and retains it on restart", () => {
    const sim = new GateRushSim(gateConfig.values, 42);
    sim.applyTuningPatch({ startSquad: 10 });
    sim.start();
    expect(sim.state).toMatchObject({ squad: 10, maxSquadSeen: 10 });
    sim.restart(42);
    expect(sim.state).toMatchObject({ squad: 10, maxSquadSeen: 10 });
  });
});

it("maintains Alpine default WebGPU units and makes the speed endpoints change the riding trajectory", () => {
  expect(webGpuPhysicsTuning(alpineConfig.values)).toMatchObject({ speedCapFlat:27, speedCapDescent:42,
    jetYawRate:150, carveGain:1.75, jetAccel:46 });
  const pathAt = (carveSpeed: number) => {
    const sim = new AlpineDriftSim({ ...alpineConfig.values, carveSpeed }, 5);
    sim.restart(5,true);
    for (let n=0;n<120;n++) sim.step({ left:false, right:false, brake:false, boost:false, jump:false });
    return sim.state.player.z;
  };
  expect(Math.abs(pathAt(52)-pathAt(18))).toBeGreaterThan(2);
  const slow = webGpuPhysicsTuning({ ...alpineConfig.values, carveSpeed:18, turnGrip:.6 });
  const fast = webGpuPhysicsTuning({ ...alpineConfig.values, carveSpeed:52, turnGrip:2 });
  expect(fast.speedCapFlat / slow.speedCapFlat).toBeCloseTo(52/18);
  expect(fast.jetYawRate / slow.jetYawRate).toBeCloseTo(2/.6);
});

it("clips every projected edge and reports both desert endings through GameSnapshotSchema", () => {
  const sim = new SandKiteRescueSim(kiteConfig.values,42);
  expect(sim.travelers[0]).toMatchObject({ x:-6,z:-38,highRisk:false });
  const metrics = { rendererBackend:"webgl2", degraded:false, activeBoneCount:0, animatedBoneDelta:0,
    footSlipMeters:null, surfaceTrailPoints:0, vfxSpawnedCount:0, cameraFov:60, audioMuted:true, audioUnlocked:false,
    audioContextState:"suspended", audioCueCount:0, audioPeakDelta:0, audioOutputPeak:0, audioActiveCues:0, audioWindLevel:0, frameTimeP95Ms:0 };
  const objects = [[0, 0], [1, 1], [0, 1], [1, 0]].map(([x,y],i) => ({ ...hero, sceneId:sim.sceneId,
    objectId:"edge-"+i, screenBounds:clippedScreenBounds(x!,y!,.06,.1)! }));
  expect(clippedScreenBounds(1.1,.5,.05,.1)).toBeUndefined();
  for (const obj of objects) {
    expect(obj.screenBounds.x + obj.screenBounds.w).toBeLessThanOrEqual(1);
    expect(obj.screenBounds.y + obj.screenBounds.h).toBeLessThanOrEqual(1);
  }
  const idle = { left:false,right:false,throttle:false,brake:false,boost:false,jump:false };
  sim.restart();
  sim.state.z=-490;
  sim.step(idle);
  expect(GameSnapshotSchema.parse(sim.getSnapshot(objects, metrics)).phase).toBe("failed");
  sim.restart();
  for (const person of sim.travelers) {
    sim.state.x = person.x; sim.state.z = person.z;
    sim.state.fuel = .4;
    const before = sim.score, combo = sim.combo;
    sim.step(idle);
    expect(sim.score - before).toBe(combo * (person.highRisk ? 300 : 150));
    expect(sim.state.fuel).toBeCloseTo(.75, 2);
  }
  expect(GameSnapshotSchema.parse(sim.getSnapshot(objects, metrics)).phase).toBe("cleared");
});
