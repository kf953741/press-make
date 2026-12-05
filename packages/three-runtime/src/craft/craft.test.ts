import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContactBus } from "../contact-bus.js";
import { BOUND_ART_RECIPE_FAMILY_IDS, RUNTIME_ART_RECIPE_BINDINGS } from "../look-spec-adapter.js";
import { createRuntimeSession } from "../runtime-session.js";
import {
  CRAFT_JUICE_CUE_IDS,
  applyCraftFinishToObject,
  computeCraftCameraSafeFrame,
  createCraftAudioSynth,
  createCraftCameraStager,
  createCraftJuiceController,
  createCraftMaterial,
  createCraftProceduralTextures,
  createCraftSkyBackdrop,
  resolveJuiceCueFromEvent,
  type CraftAudioContextLike,
  type CraftAudioNodeLike,
  type CraftAudioParamLike,
  type CraftBufferSourceNodeLike,
  type CraftOscillatorNodeLike,
} from "./index.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createMockAudioContext() {
  const allNodes: Array<{ kind: string; disconnected: boolean; stopped?: boolean }> = [];
  const sources: Array<CraftOscillatorNodeLike | CraftBufferSourceNodeLike> = [];
  let closed = false;
  let resumed = false;

  const makeParam = (initial = 0): CraftAudioParamLike => ({
    value: initial,
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
  });

  const makeBaseNode = (kind: string): CraftAudioNodeLike & { __rec: (typeof allNodes)[number] } => {
    const rec = { kind, disconnected: false };
    allNodes.push(rec);
    return {
      __rec: rec,
      connect: vi.fn(),
      disconnect: vi.fn(() => {
        rec.disconnected = true;
      }),
    };
  };

  const ctx: CraftAudioContextLike = {
    currentTime: 1.5,
    sampleRate: 44100,
    state: "suspended",
    destination: makeBaseNode("destination"),
    resume: vi.fn(async () => {
      resumed = true;
    }),
    close: vi.fn(async () => {
      closed = true;
    }),
    createOscillator() {
      const base = makeBaseNode("oscillator");
      const osc: CraftOscillatorNodeLike = {
        type: "sine",
        frequency: makeParam(440),
        onended: null,
        connect: base.connect,
        disconnect: base.disconnect,
        start: vi.fn(),
        stop: vi.fn(() => {
          base.__rec.stopped = true;
        }),
      };
      sources.push(osc);
      return osc;
    },
    createGain() {
      const base = makeBaseNode("gain");
      return {
        gain: makeParam(1),
        connect: base.connect,
        disconnect: base.disconnect,
      };
    },
    createBiquadFilter() {
      const base = makeBaseNode("biquad");
      return {
        type: "lowpass",
        frequency: makeParam(1000),
        Q: makeParam(1),
        connect: base.connect,
        disconnect: base.disconnect,
      };
    },
    createBuffer(_channels: number, length: number) {
      const buf = new Float32Array(length);
      return {
        length,
        getChannelData: () => buf,
      } as unknown as AudioBuffer;
    },
    createBufferSource() {
      const base = makeBaseNode("bufferSource");
      const src: CraftBufferSourceNodeLike = {
        buffer: null,
        onended: null,
        connect: base.connect,
        disconnect: base.disconnect,
        start: vi.fn(),
        stop: vi.fn(() => {
          base.__rec.stopped = true;
        }),
      };
      sources.push(src);
      return src;
    },
    createDynamicsCompressor() {
      return makeBaseNode("compressor");
    },
  };

  return {
    ctx,
    sources,
    getCreatedVoiceAndBusNodes: () => allNodes.filter((n) => n.kind !== "destination"),
    isClosed: () => closed,
    isResumed: () => resumed,
  };
}

describe("Craft Foundation: Zero-Network Procedural Materials, 3-Shot Staging & Juice Synth", () => {
  it("generates deterministic, zero-network procedural materials and sky domes differentiated across all 4 ArtRecipe families", () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("External network call forbidden in craft modules!");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const digests = new Set<string>();
    const rimColors = new Set<string>();
    const scene = new THREE.Scene();

    for (const family of BOUND_ART_RECIPE_FAMILY_IDS) {
      const texA = createCraftProceduralTextures(family, { role: "primary", seed: 2026, quality: "balanced" });
      const texB = createCraftProceduralTextures(family, { role: "primary", seed: 2026, quality: "balanced" });
      const texOtherSeed = createCraftProceduralTextures(family, { role: "primary", seed: 9999, quality: "balanced" });
      const texLow = createCraftProceduralTextures(family, { role: "primary", seed: 2026, quality: "low-capability" });

      // Deterministic seeded output
      expect(texA.pixelDigest).toBe(texB.pixelDigest);
      expect(texA.pixelDigest).not.toBe(texOtherSeed.pixelDigest);
      expect(texA.resolution).toBe(128);
      expect(texA.normalMap).not.toBeNull();

      // Lightweight 2-core software render degradation
      expect(texLow.resolution).toBe(64);
      expect(texLow.normalMap).toBeNull();

      digests.add(texA.pixelDigest);

      const matHandle = createCraftMaterial({ recipe: family, role: "hero", seed: 42, quality: "balanced" });
      expect(matHandle.material.map).toBe(matHandle.textures.albedoMap);
      expect(matHandle.material.roughnessMap).toBe(matHandle.textures.roughnessMap);
      expect(matHandle.material.normalMap).toBe(matHandle.textures.normalMap);
      rimColors.add(matHandle.rimColor);

      const sky = createCraftSkyBackdrop(scene, family, { quality: "low-capability" });
      expect(sky.family).toBe(family);
      expect(sky.mesh.parent).toBe(scene);
      sky.update([10, 5, -20]);
      expect(sky.mesh.position.x).toBe(10);

      // Apply finish to a raw mesh and verify clean restoration on dispose
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x808080 }));
      const origMat = mesh.material;
      const finish = applyCraftFinishToObject(mesh, family, { scene, seed: 77 });
      expect(mesh.material).not.toBe(origMat);
      expect(mesh.castShadow).toBe(true);
      expect(mesh.receiveShadow).toBe(true);
      finish.dispose();
      expect(mesh.material).toBe(origMat);

      sky.dispose();
      matHandle.dispose();
      texA.dispose();
      texB.dispose();
      texOtherSeed.dispose();
      texLow.dispose();
      mesh.geometry.dispose();
      (origMat as THREE.Material).dispose();
    }

    expect(digests.size).toBe(4);
    expect(rimColors.size).toBeGreaterThanOrEqual(3);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(scene.children).toHaveLength(0);
  });

  it("creates CanvasTexture in browser DOM environments and falls back cleanly in headless Node", () => {
    const fakeCtx = {
      fillStyle: "",
      fillRect: vi.fn(),
      createImageData: vi.fn((w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) })),
      putImageData: vi.fn(),
    };
    vi.stubGlobal("document", {
      createElement: vi.fn(() => ({
        width: 0,
        height: 0,
        getContext: () => fakeCtx,
      })),
    });

    const texSet = createCraftProceduralTextures("tactile-clockwork-diorama", { quality: "high", seed: 55 });
    expect(texSet.resolution).toBe(256);
    expect(texSet.albedoMap).toBeInstanceOf(THREE.CanvasTexture);
    expect(texSet.roughnessMap).toBeInstanceOf(THREE.CanvasTexture);
    expect(texSet.normalMap).toBeInstanceOf(THREE.CanvasTexture);
    expect(fakeCtx.putImageData).toHaveBeenCalledTimes(3);
    texSet.dispose();
  });

  it("stages opening, core_action, and climax_result shots deterministically with desktop 16:9 and portrait 9:16 safe frames", () => {
    for (const family of BOUND_ART_RECIPE_FAMILY_IDS) {
      const shot = RUNTIME_ART_RECIPE_BINDINGS[family].cameraComposition.coreAction;
      const desktop = computeCraftCameraSafeFrame(shot, { width: 1280, height: 720 }, { subjectRadius: 0.9 });
      const portrait = computeCraftCameraSafeFrame(shot, { width: 390, height: 844 }, { subjectRadius: 0.9 });

      expect(desktop.isPortrait).toBe(false);
      expect(portrait.isPortrait).toBe(true);
      expect(desktop.insideSafeFrame).toBe(true);
      expect(portrait.insideSafeFrame).toBe(true);
      // Mobile portrait automatically pulls back and reserves larger bottom touch-control clearance
      expect(portrait.effectiveDistance).toBeGreaterThan(desktop.effectiveDistance);
      expect(portrait.portraitPullbackApplied).toBeGreaterThan(0);
      expect(portrait.safeInsets.bottomRatio).toBeGreaterThan(desktop.safeInsets.bottomRatio);
      // Subject NDC Y shifts slightly upward on portrait so bottom controls never overlap the hero
      expect(portrait.subjectNdcY).toBeGreaterThan(desktop.subjectNdcY);
    }

    const stagerA = createCraftCameraStager({
      recipe: "kinetic-arcade-coastal",
      initialShot: "opening",
      viewport: { width: 1280, height: 720 },
      anchor: { position: [0, 0, 0], headingRad: 0, subjectRadius: 1.0 },
    });
    const stagerB = createCraftCameraStager({
      recipe: "kinetic-arcade-coastal",
      initialShot: "opening",
      viewport: { width: 1280, height: 720 },
      anchor: { position: [0, 0, 0], headingRad: 0, subjectRadius: 1.0 },
    });

    const openingPose = stagerA.evaluatePose();
    stagerA.setShot("core_action", { durationSec: 0.6 });
    stagerB.setShot("core_action", { durationSec: 0.6 });
    stagerA.step(0.15);
    const midPoseA = stagerA.step(0.15);
    stagerB.step(0.15);
    const midPoseB = stagerB.step(0.15);
    expect(midPoseA).toEqual(midPoseB);
    expect(midPoseA.transitionProgress).toBeCloseTo(0.5, 4);

    // Snapshot / restore reproduces exact remaining transition
    const snap = stagerA.getState();
    stagerA.step(0.2);
    const settledA = stagerA.step(0.2);
    expect(settledA.transitionProgress).toBe(1);
    expect(settledA.position).not.toEqual(openingPose.position);

    stagerA.restoreState(snap);
    stagerA.step(0.2);
    expect(stagerA.step(0.2)).toEqual(settledA);

    // Transition to climax_result + portrait viewport applies cleanly to Three.js PerspectiveCamera
    stagerA.setViewport(390, 844);
    stagerA.setShot("climax_result", { durationSec: 0.4 });
    stagerA.addTrauma(0.5);
    stagerA.step(0.2);
    const climaxPose = stagerA.step(0.2);
    expect(climaxPose.shot).toBe("climax_result");
    expect(climaxPose.safeFrame.isPortrait).toBe(true);
    expect(climaxPose.safeFrame.insideSafeFrame).toBe(true);

    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 200);
    stagerA.applyToCamera(camera, climaxPose);
    expect(camera.aspect).toBeCloseTo(390 / 844, 4);
    expect(camera.fov).toBeCloseTo(climaxPose.fov, 3);

    // Reduced motion zeroes trauma roll/shake
    stagerA.setReducedMotion(true);
    stagerA.addTrauma(0.8);
    expect(stagerA.step(0.016).rollRad).toBe(0);
  });

  it("synthesizes all 7 semantic cues with zero leaks in Web Audio AND zero crashes in headless Node", () => {
    // 1. Headless Node mode (no AudioContext): zero crashes, full hitstop + trauma + micro-particles
    const scene = new THREE.Scene();
    const bus = new ContactBus();
    const session = createRuntimeSession();
    session.load({ schemaVersion: 1, projectId: "juice-headless", artRecipeId: "tactile-clockwork-diorama" }, []);

    const headlessJuice = createCraftJuiceController({
      recipe: "tactile-clockwork-diorama",
      scene,
      contactBus: bus,
      session,
      seed: 404,
    });
    expect(headlessJuice.particleMesh?.parent).toBe(scene);

    for (const cue of CRAFT_JUICE_CUE_IDS) {
      headlessJuice.triggerCue(cue, { intensity: 0.9, position: [1, 0.5, -2] });
    }
    const afterCues = headlessJuice.getStats();
    expect(afterCues.cueCount).toBe(CRAFT_JUICE_CUE_IDS.length);
    expect(afterCues.audio.activeNodeCount).toBe(0);
    expect(afterCues.activeParticles).toBeGreaterThan(0);
    expect(afterCues.trauma).toBeGreaterThan(0);
    expect(afterCues.hitstopRemainingSec).toBeGreaterThan(0);

    // Selective Hitstop freezes simDt while keeping vfxDt active until timer finishes
    const frozenStep = headlessJuice.consumeFrameDt(0.016);
    expect(frozenStep.frozen).toBe(true);
    expect(frozenStep.simDt).toBe(0);
    expect(frozenStep.vfxDt).toBeCloseTo(0.016, 5);
    expect(Math.hypot(...frozenStep.shakeOffset)).toBeGreaterThan(0);

    let resumedStep = frozenStep;
    for (let i = 0; i < 10; i++) resumedStep = headlessJuice.consumeFrameDt(0.016);
    expect(resumedStep.frozen).toBe(false);
    expect(resumedStep.simDt).toBeCloseTo(0.016, 5);

    // ContactBus & semantic event mapping works automatically
    expect(resolveJuiceCueFromEvent("vfx_drift_sparks")).toBe("drift_start");
    expect(resolveJuiceCueFromEvent("audio_boost_burst")).toBe("boost_burst");
    expect(resolveJuiceCueFromEvent("haptic_wall_bump")).toBe("collision_thud");
    expect(resolveJuiceCueFromEvent("sculpt_deform")).toBe("clay_sculpt_tick");
    expect(resolveJuiceCueFromEvent("mechanism_actuated")).toBe("gear_lock_click");
    expect(resolveJuiceCueFromEvent("puzzle_cleared")).toBe("puzzle_solve_chime");
    expect(resolveJuiceCueFromEvent("mechanism_jammed")).toBe("error_jam_buzz");

    const beforeBusCount = headlessJuice.getStats().cueCount;
    bus.emit({
      kind: "boost_ignite",
      tick: 1,
      position: [0, 0, 0],
      normal: [0, 1, 0],
      velocity: [0, 0, -20],
      speed: 20,
      surface: "asphalt",
      intensity: 1,
    });
    expect(headlessJuice.getStats().cueCount).toBe(beforeBusCount + 1);
    expect(headlessJuice.getStats().lastCue).toBe("boost_burst");

    headlessJuice.dispose();
    expect(scene.children).toHaveLength(0);

    // 2. Mocked Web Audio AudioContext: strict AudioNode tracking, onended cleanup, voice capping, and 0-leak dispose
    const mock = createMockAudioContext();
    const synth = createCraftAudioSynth({
      seed: 123,
      maxVoices: 4,
      audioContextFactory: () => mock.ctx,
    });
    synth.unlock();
    expect(mock.isResumed()).toBe(true);

    // Play every semantic cue
    for (const cue of CRAFT_JUICE_CUE_IDS) {
      expect(synth.playCue(cue, { intensity: 0.85 })).toBe(true);
    }
    // Voice cap enforced strictly (<= 4 active voices despite 7 plays)
    expect(synth.getStats().activeVoiceCount).toBeLessThanOrEqual(4);
    expect(synth.getStats().createdNodeCount).toBeGreaterThan(20);
    expect(synth.getStats().disconnectedNodeCount).toBeGreaterThan(0);

    // Firing onended on remaining active sources auto-releases their voice nodes
    for (const src of [...mock.sources]) {
      src.onended?.();
    }
    expect(synth.getStats().activeVoiceCount).toBe(0);
    // Only masterGain + compressor bus nodes remain active before dispose
    expect(synth.getStats().activeNodeCount).toBe(2);

    // Play one more live voice and immediately dispose to confirm forced stop + 100% node cleanup
    synth.playCue("puzzle_solve_chime");
    expect(synth.getStats().activeVoiceCount).toBe(1);
    synth.dispose();

    const finalStats = synth.getStats();
    expect(finalStats.activeVoiceCount).toBe(0);
    expect(finalStats.activeNodeCount).toBe(0);
    expect(finalStats.disconnectedNodeCount).toBe(finalStats.createdNodeCount);
    expect(mock.isClosed()).toBe(true);
    expect(mock.getCreatedVoiceAndBusNodes().every((n) => n.disconnected)).toBe(true);
  });

  it("bundles cleanly with real esbuild for browser targets with zero Node built-ins", async () => {
    const req = createRequire(new URL("../../../engines/three-3d/package.json", import.meta.url));
    const esbuild = req("esbuild") as {
      build(opts: Record<string, unknown>): Promise<{
        errors: unknown[];
        warnings: unknown[];
        outputFiles: Array<{ text: string }>;
      }>;
    };

    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-craft-esbuild-"));
    try {
      const entry = path.join(dir, "game.ts");
      const runtimeIndex = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../index.ts");
      await writeFile(
        entry,
        `import {
  RUNTIME_ART_RECIPE_BINDINGS,
  createActionDrivingCraftSuite,
  createClockworkPuzzleCraftSuite,
  createCraftCameraStager,
  createCraftJuiceController,
  createCraftMaterial,
  createCraftSkyBackdrop,
  createTactileStudioCraftSuite,
} from ${JSON.stringify(runtimeIndex)};

export const bundleSmoke = {
  recipes: Object.keys(RUNTIME_ART_RECIPE_BINDINGS),
  createCraftMaterial,
  createCraftSkyBackdrop,
  createCraftCameraStager,
  createCraftJuiceController,
  createActionDrivingCraftSuite,
  createTactileStudioCraftSuite,
  createClockworkPuzzleCraftSuite,
};
`,
      );

      const result = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        platform: "browser",
        format: "esm",
        write: false,
        external: ["three", "three/*"],
      });

      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([]);
      const output = result.outputFiles[0]?.text ?? "";
      expect(output.length).toBeGreaterThan(2000);
      expect(output).toContain("createCraftMaterial");
      expect(output).toContain("createCraftCameraStager");
      expect(output).toContain("createCraftJuiceController");
      expect(output).not.toMatch(/["']node:/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
