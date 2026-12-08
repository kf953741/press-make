import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContactBus } from "../contact-bus.js";
import { BOUND_ART_RECIPE_FAMILY_IDS, RUNTIME_ART_RECIPE_BINDINGS } from "../look-spec-adapter.js";
import { createRuntimeSession } from "../runtime-session.js";
import {
  CRAFT_JUICE_CUE_IDS,
  applyCraftFinishToObject,
  applyStarterFocusMaterialTuning,
  applyStarterHudTheme,
  computeCraftCameraSafeFrame,
  computeWcagContrastRatio,
  createCraftAudioSynth,
  createCraftCameraStager,
  createCraftJuiceController,
  createCraftMaterial,
  createCraftProceduralTextures,
  createCraftSkyBackdrop,
  createStarterCameraStager,
  createStarterCraftStageMaterials,
  createStarterEventAudio,
  ensureWcagContrastColor,
  resolveJuiceCueFromEvent,
  resolveStarterAudioCue,
  resolveStarterCraftQuality,
  resolveStarterHudStyle,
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

function createMockAudioContext(initialState: AudioContextState = "suspended") {
  const allNodes: Array<{ kind: string; disconnected: boolean; stopped?: boolean }> = [];
  const sources: Array<CraftOscillatorNodeLike | CraftBufferSourceNodeLike> = [];
  let closed = false;
  let resumed = false;
  let state = initialState;
  let currentTime = 1.5;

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
    get currentTime() { return currentTime; },
    sampleRate: 44100,
    get state() { return state; },
    destination: makeBaseNode("destination"),
    resume: vi.fn(async () => {
      resumed = true;
      state = "running";
    }),
    close: vi.fn(async () => {
      closed = true;
      state = "closed";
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
    advanceTime: (seconds: number) => { currentTime += seconds; },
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

  it("fits the projected subject through asymmetric insets, opposite shots and an interrupted transition", () => {
    const recipe = structuredClone(RUNTIME_ART_RECIPE_BINDINGS["tactile-clockwork-diorama"]);
    const shot = { ...recipe.cameraComposition.coreAction, distance: 0.4, height: 0.4, fov: 55 };
    const cameraRecipe = {
      ...recipe,
      cameraComposition: {
        opening: { ...shot, shotRole: "opening" as const, yawOffsetDeg: 0 },
        coreAction: { ...shot, yawOffsetDeg: 180 },
        climax: { ...shot, shotRole: "climax" as const, yawOffsetDeg: -30 },
      },
    };
    const subject = new THREE.Vector3(3, 1, -5);
    const stager = createCraftCameraStager({
      recipe: cameraRecipe,
      viewport: { width: 540, height: 960, safeInsets: { leftRatio: 0.3, bottomRatio: 0.42 } },
      anchor: { position: subject.toArray(), subjectRadius: 2 },
      maxSubjectOccupancy: 0.92,
    });
    const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
    stager.setShot("core_action", { durationSec: 1, easing: "linear" });
    stager.addTrauma(1);
    const assertProjectedSphere = () => {
      const { safeFrame } = stager.applyToCamera(camera);
      const centre = subject.clone().project(camera);
      expect(centre.x).toBeCloseTo(safeFrame.subjectNdcX, 9);
      expect(centre.y).toBeCloseTo(safeFrame.subjectNdcY, 9);
      const box = safeFrame.safeRect;
      for (let latitude = -90; latitude <= 90; latitude += 15) {
        const polar = THREE.MathUtils.degToRad(latitude);
        for (let longitude = 0; longitude < 360; longitude += 15) {
          const azimuth = THREE.MathUtils.degToRad(longitude);
          const point = subject.clone().add(new THREE.Vector3(
            2 * Math.cos(polar) * Math.cos(azimuth), 2 * Math.sin(polar), 2 * Math.cos(polar) * Math.sin(azimuth),
          )).project(camera);
          const x = (point.x + 1) / 2;
          const y = (1 - point.y) / 2;
          if (!(x >= box.minX && x <= box.maxX && y >= box.minY && y <= box.maxY && Math.abs(point.z) <= 1)) {
            throw new Error(`Projected subject escapes the safe frame at ${latitude}, ${longitude}: ${point.toArray()}`);
          }
        }
      }
    };
    for (let frame = 0; frame < 5; frame++) {
      stager.step(0.1);
      assertProjectedSphere();
    }
    const mid = stager.evaluatePose();
    stager.setShot("climax_result", { durationSec: NaN, easing: "linear" });
    expect(stager.evaluatePose().position).toEqual(mid.position);
    const saved = stager.getState();
    const next = stager.step(0.1);
    stager.restoreState(saved);
    expect(stager.step(0.1)).toEqual(next);
    stager.setViewport(1280, 720);
    assertProjectedSphere();
    stager.restoreState({ ...saved, viewportWidth: NaN, viewportHeight: Infinity, trauma: NaN, anchorHeadingRad: NaN });
    expect(stager.applyToCamera(camera).position.every(Number.isFinite)).toBe(true);
  });

  it("keeps map bytes and orientation through canvas fallback and releases all old and active material maps", () => {
    const recipe = "sunlit-craft-ceramic";
    const options = { recipe, seed: 7, baseColor: "#808080", rimColor: "#00ff00", rimStrength: 0 } as const;
    const raw = createCraftProceduralTextures(recipe, options);
    const pixelWrites: Uint8Array[] = [];
    vi.stubGlobal("document", {
      createElement: () => ({
        getContext: () => ({
          createImageData: (w: number, h: number) => ({ data: new Uint8Array(w * h * 4) }),
          putImageData: ({ data }: { data: Uint8Array }) => pixelWrites.push(data),
        }),
      }),
    });
    const finished = createCraftMaterial(options);
    expect(finished.textures.albedoMap).toBeInstanceOf(THREE.CanvasTexture);
    expect(finished.textures.albedoMap.flipY).toBe(raw.albedoMap.flipY);
    expect(pixelWrites).toEqual([raw.albedoMap.image.data, raw.roughnessMap.image.data, raw.normalMap!.image.data]);
    const oldMaps = [finished.textures.albedoMap, finished.textures.roughnessMap, finished.textures.normalMap!];
    const releaseOld = oldMaps.map((map) => vi.spyOn(map, "dispose"));
    vi.stubGlobal("document", { createElement: () => { throw new Error("Canvas unavailable"); } });
    finished.applyRecipe("atmospheric-twilight-noir");
    expect(finished.textures.albedoMap).toBeInstanceOf(THREE.DataTexture);
    expect(finished.rimColor).toBe("#00ff00");
    const currentMaps = [finished.textures.albedoMap, finished.textures.roughnessMap, finished.textures.normalMap!];
    const releaseCurrent = [...currentMaps, finished.material].map((resource) => vi.spyOn(resource, "dispose"));
    finished.dispose();
    finished.dispose();
    for (const release of [...releaseOld, ...releaseCurrent]) expect(release).toHaveBeenCalledTimes(1);
    raw.dispose();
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
    mock.advanceTime(0.05);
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

  it("drops suspended and burst cues and cleans up partial Web Audio graphs", async () => {
    const mock = createMockAudioContext();
    let rejectResume: (error: Error) => void = () => {};
    const resume = vi.spyOn(mock.ctx, "resume").mockImplementationOnce(() => new Promise((_, reject) => {
      rejectResume = reject;
    }));
    const synth = createCraftAudioSynth({ audioContext: mock.ctx });
    synth.unlock();
    synth.unlock();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(synth.getStats().unlocked).toBe(false);
    for (let i = 0; i < 1000; i++) expect(synth.playCue("boost_burst")).toBe(false);
    expect(synth.getStats().createdNodeCount).toBe(0);
    rejectResume(new Error("Autoplay denied"));
    await Promise.resolve();
    await Promise.resolve();
    synth.unlock();
    expect(synth.getStats().unlocked).toBe(true);
    expect(synth.playCue("boost_burst")).toBe(true);
    const created = synth.getStats().createdNodeCount;
    for (let i = 0; i < 1000; i++) expect(synth.playCue("boost_burst")).toBe(false);
    expect(synth.getStats().createdNodeCount).toBe(created);
    expect(synth.getStats().activeVoiceCount).toBe(1);
    vi.spyOn(mock.ctx, "createBufferSource").mockImplementationOnce(() => {
      throw new Error("BufferSource unavailable");
    });
    expect(synth.playCue("collision_thud")).toBe(false);
    expect(synth.getStats().activeVoiceCount).toBe(1);
    expect(synth.getStats().disconnectedNodeCount).toBe(2);
    expect(resolveJuiceCueFromEvent("constructor")).toBeNull();
    synth.dispose();
    expect(synth.getStats().createdNodeCount).toBe(synth.getStats().disconnectedNodeCount);
    expect(mock.getCreatedVoiceAndBusNodes().every((node) => node.disconnected)).toBe(true);
    expect(mock.isClosed()).toBe(false);
  });

  it("synthesizes resonant clockwork gear/win/jam envelopes >=280ms, enforces strict mute silence, and disconnects nodes on reset", () => {
    const mock = createMockAudioContext("running");
    const synth = createCraftAudioSynth({
      seed: 321,
      audioContext: mock.ctx,
    });

    // Strict mute emits zero audio nodes
    synth.setMuted(true);
    expect(synth.playCue("gear_lock_click")).toBe(false);
    expect(synth.getStats().createdNodeCount).toBe(0);
    expect(synth.getStats().activeVoiceCount).toBe(0);

    // Unmuted gear_lock_click schedules a resonant >=300ms brass spring/chime body
    synth.setMuted(false);
    expect(synth.playCue("gear_lock_click", { intensity: 1.0 })).toBe(true);
    const gearStopTimes = mock.sources.map((src) => {
      const stopMock = src.stop as ReturnType<typeof vi.fn>;
      return Number(stopMock.mock.calls[0]?.[0] ?? 0) - mock.ctx.currentTime;
    });
    expect(Math.max(...gearStopTimes)).toBeGreaterThanOrEqual(0.32);

    // Deadlock buzz and solve chime sustain >=300ms and >=600ms respectively
    const beforeJamCount = mock.sources.length;
    expect(synth.playCue("error_jam_buzz", { intensity: 1.0 })).toBe(true);
    const jamStopTimes = mock.sources.slice(beforeJamCount).map((src) => {
      const stopMock = src.stop as ReturnType<typeof vi.fn>;
      return Number(stopMock.mock.calls[0]?.[0] ?? 0) - mock.ctx.currentTime;
    });
    expect(Math.max(...jamStopTimes)).toBeGreaterThanOrEqual(0.29);

    const beforeSolveCount = mock.sources.length;
    expect(synth.playCue("puzzle_solve_chime", { intensity: 1.0 })).toBe(true);
    const solveStopTimes = mock.sources.slice(beforeSolveCount).map((src) => {
      const stopMock = src.stop as ReturnType<typeof vi.fn>;
      return Number(stopMock.mock.calls[0]?.[0] ?? 0) - mock.ctx.currentTime;
    });
    expect(Math.max(...solveStopTimes)).toBeGreaterThanOrEqual(0.65);

    // Reset stops & disconnects all active voice nodes cleanly (leaving only the 2 bus nodes)
    synth.reset(321);
    expect(synth.getStats().activeVoiceCount).toBe(0);
    expect(synth.getStats().activeNodeCount).toBe(2);

    synth.dispose();
    expect(synth.getStats().activeNodeCount).toBe(0);
    expect(synth.getStats().disconnectedNodeCount).toBe(synth.getStats().createdNodeCount);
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
      const runtimeIndex = fileURLToPath(new URL("../index.ts", import.meta.url));
      await writeFile(
        entry,
        `import {
  RUNTIME_ART_RECIPE_BINDINGS,
  applyStarterFocusMaterialTuning,
  applyStarterHudTheme,
  createActionDrivingCraftSuite,
  createClockworkPuzzleCraftSuite,
  createCraftCameraStager,
  createCraftJuiceController,
  createCraftMaterial,
  createCraftSkyBackdrop,
  createStarterCameraStager,
  createStarterCraftStageMaterials,
  createStarterEventAudio,
  createTactileStudioCraftSuite,
  resolveStarterHudStyle,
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
  resolveStarterHudStyle,
  applyStarterHudTheme,
  createStarterCraftStageMaterials,
  applyStarterFocusMaterialTuning,
  createStarterCameraStager,
  createStarterEventAudio,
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
      expect(output).toContain("resolveStarterHudStyle");
      expect(output).toContain("createStarterEventAudio");
      expect(output).not.toMatch(/["']node:/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("projects WCAG AA (>=4.5:1) HUD styles with >=44px touch targets across all 4 ArtRecipe families and adversarial low-contrast custom recipes", () => {
    const frameStyles = new Set<string>();
    const tones = new Set<string>();
    const surfaces = new Set<string>();

    for (const family of BOUND_ART_RECIPE_FAMILY_IDS) {
      const hud = resolveStarterHudStyle(family);
      frameStyles.add(hud.frameStyle);
      tones.add(hud.tone);
      surfaces.add(hud.surfaceHex);

      expect(hud.minTouchTargetPx).toBeGreaterThanOrEqual(44);
      expect(hud.contrastReport.inkOnSurface).toBeGreaterThanOrEqual(4.5);
      expect(hud.contrastReport.mutedOnSurface).toBeGreaterThanOrEqual(4.5);
      expect(hud.contrastReport.accentOnSurface).toBeGreaterThanOrEqual(4.5);
      expect(hud.contrastReport.accentInkOnButton).toBeGreaterThanOrEqual(4.5);
      expect(hud.contrastReport.dangerInkOnDanger).toBeGreaterThanOrEqual(4.5);
      expect(hud.contrastReport.successInkOnSuccess).toBeGreaterThanOrEqual(4.5);

      expect(computeWcagContrastRatio(hud.inkHex, hud.surfaceHex, hud.surfaceAlpha)).toBeGreaterThanOrEqual(4.5);
      expect(computeWcagContrastRatio(hud.inkMutedHex, hud.surfaceHex, hud.surfaceAlpha)).toBeGreaterThanOrEqual(4.5);
      expect(computeWcagContrastRatio(hud.accentHex, hud.surfaceHex, hud.surfaceAlpha)).toBeGreaterThanOrEqual(4.5);
      expect(computeWcagContrastRatio(hud.accentInkHex, hud.accentSurfaceHex)).toBeGreaterThanOrEqual(4.5);
      expect(computeWcagContrastRatio(hud.accentInkHex, hud.accentSurfaceEndHex)).toBeGreaterThanOrEqual(4.5);
    }

    expect(frameStyles.size).toBeGreaterThanOrEqual(3);
    expect(tones).toEqual(new Set(["light", "dark"]));
    expect(surfaces.size).toBe(4);

    // Adversarial low-contrast mid-gray custom recipe still enforces >= 4.5:1 on every text/button pair
    const adversarial = structuredClone(RUNTIME_ART_RECIPE_BINDINGS["sunlit-craft-ceramic"]);
    const lowContrast = {
      ...adversarial,
      palette: {
        ...adversarial.palette,
        primary: "#888888",
        secondary: "#7e7e7e",
        accent: "#848484",
        hudSurface: "#828282",
        hudInk: "#7a7a7a",
      },
    };
    const resolvedAdv = resolveStarterHudStyle(lowContrast);
    expect(resolvedAdv.contrastReport.inkOnSurface).toBeGreaterThanOrEqual(4.5);
    expect(resolvedAdv.contrastReport.mutedOnSurface).toBeGreaterThanOrEqual(4.5);
    expect(resolvedAdv.contrastReport.accentOnSurface).toBeGreaterThanOrEqual(4.5);
    expect(resolvedAdv.contrastReport.accentInkOnButton).toBeGreaterThanOrEqual(4.5);
    expect(computeWcagContrastRatio(ensureWcagContrastColor("#808080", "#828282", 4.5), "#828282")).toBeGreaterThanOrEqual(4.5);
    expect(computeWcagContrastRatio("#808080", "#000000", 0.1)).toBe(1);
    expect(computeWcagContrastRatio(ensureWcagContrastColor("#808080", "#777777"), "#777777")).toBeGreaterThanOrEqual(4.5);

    const adversarialColors = ["#000000", "#777777", "#9d9d9d", "#ffffff", "#ff00ff", "#00aa00", "#0000ff"];
    for (const hudSurface of adversarialColors) {
      for (const primary of adversarialColors) {
        const style = resolveStarterHudStyle({
          ...adversarial,
          palette: { ...adversarial.palette, hudSurface, primary, secondary: "#ffffff", shadowTint: "#000000" },
        });
        for (const stop of style.surfaceElevatedCss.matchAll(/rgba\((\d+), (\d+), (\d+), ([\d.]+)\)/g)) {
          const [, r, g, b, alpha] = stop;
          const background = "#" + [r, g, b].map((channel) => Number(channel).toString(16).padStart(2, "0")).join("");
          for (const foreground of [style.inkHex, style.inkMutedHex, style.accentHex]) {
            expect(computeWcagContrastRatio(foreground, background, Number(alpha))).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }

    // applyStarterHudTheme supports both real DOM style.setProperty and plain Record style mocks
    const attrsA = new Map<string, string>();
    const propsA = new Map<string, string>();
    const domLike = {
      setAttribute: (k: string, v: string) => { attrsA.set(k, v); },
      style: { setProperty: (k: string, v: string) => { propsA.set(k, v); } },
    } as unknown as HTMLElement;
    const noirHud = resolveStarterHudStyle("atmospheric-twilight-noir");
    applyStarterHudTheme(domLike, noirHud);
    expect(attrsA.get("data-pm-art-recipe")).toBe("atmospheric-twilight-noir");
    expect(attrsA.get("data-pm-hud-frame")).toBe("noir-hairline");
    expect(attrsA.get("data-pm-hud-tone")).toBe("dark");
    expect(propsA.get("--pm-hud-min-touch")).toBe("44px");
    expect(propsA.get("--pm-hud-ink")).toBe(noirHud.inkHex);

    const attrsB = new Map<string, string>();
    const plainStyle: Record<string, string> = {};
    const miniLike = {
      setAttribute: (k: string, v: string) => { attrsB.set(k, v); },
      style: plainStyle,
    } as unknown as HTMLElement;
    applyStarterHudTheme(miniLike, noirHud);
    expect(attrsB.get("data-pm-art-recipe")).toBe("atmospheric-twilight-noir");
    expect(plainStyle["--pm-hud-min-touch"]).toBe("44px");
    expect(plainStyle["--pm-hud-cta-bg"]).toBe(noirHud.accentSurfaceHex);
  });

  it("builds distinct zero-network stage materials, focus finish tuning, low-capability quality, and clean disposal", () => {
    const warm = createStarterCraftStageMaterials("sunlit-craft-ceramic", { seed: 99 });
    const cool = createStarterCraftStageMaterials("atmospheric-twilight-noir", { seed: 99 });
    expect(warm.heroPrimary.textures.pixelDigest).not.toBe(cool.heroPrimary.textures.pixelDigest);
    expect(warm.ground.textures.pixelDigest).not.toBe(cool.ground.textures.pixelDigest);
    expect(warm.heroAccent.textures.pixelDigest).not.toBe(cool.heroAccent.textures.pixelDigest);

    const oldAlbedoDispose = vi.spyOn(warm.heroPrimary.textures.albedoMap, "dispose");
    warm.applyRecipe("tactile-clockwork-diorama");
    expect(warm.family).toBe("tactile-clockwork-diorama");
    expect(oldAlbedoDispose).toHaveBeenCalledTimes(1);

    // Software WebGL renderer triggers low-capability 64px/no-normal degradation cleanly
    const swRenderer = {
      getContext: () => ({
        RENDERER: 0x1f01,
        getParameter: () => "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)",
        getExtension: () => null,
      }),
    } as unknown as THREE.WebGLRenderer;
    expect(resolveStarterCraftQuality(swRenderer)).toBe("low-capability");
    const lowCap = createStarterCraftStageMaterials("sunlit-craft-ceramic", { quality: "low-capability", seed: 11 });
    expect(lowCap.heroPrimary.textures.resolution).toBe(64);
    expect(lowCap.heroPrimary.textures.normalMap).toBeNull();

    // Focus tuning applies to untextured placeholder mesh, skips textured & opt-out meshes
    const plainMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xaaaaaa }));
    const plainOrigMat = plainMesh.material;
    const finish = applyStarterFocusMaterialTuning(plainMesh, "sunlit-craft-ceramic", { seed: 44 });
    expect(finish).not.toBeNull();
    expect(plainMesh.material).not.toBe(plainOrigMat);
    finish!.dispose();
    expect(plainMesh.material).toBe(plainOrigMat);

    const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    const texturedMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ map: tex }));
    expect(applyStarterFocusMaterialTuning(texturedMesh, "sunlit-craft-ceramic")).toBeNull();

    const optOutMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x333333 }));
    optOutMesh.userData.pmIgnoreArtRecipe = true;
    expect(applyStarterFocusMaterialTuning(optOutMesh, "sunlit-craft-ceramic")).toBeNull();

    const texturedMaterial = texturedMesh.material;
    const optOutMaterial = optOutMesh.material;
    const optOutGroup = new THREE.Group();
    optOutGroup.userData.pmIgnoreArtRecipe = true;
    const optedOutChild = new THREE.Mesh(optOutMesh.geometry, optOutMaterial);
    optOutGroup.add(optedOutChild);
    const mixedFocus = new THREE.Group().add(plainMesh, texturedMesh, optOutMesh, optOutGroup);
    const mixedFinish = applyStarterFocusMaterialTuning(mixedFocus, "kinetic-arcade-coastal");
    expect(mixedFinish?.outline?.outlines).toHaveLength(1);
    expect(plainMesh.material).not.toBe(plainOrigMat);
    expect(texturedMesh.material).toBe(texturedMaterial);
    expect(optOutMesh.material).toBe(optOutMaterial);
    expect(optedOutChild.material).toBe(optOutMaterial);
    mixedFinish?.dispose();
    expect(plainMesh.children).toHaveLength(0);
    expect(plainMesh.material).toBe(plainOrigMat);

    // Starter camera stager wrapper frames portrait & desktop cleanly
    const stager = createStarterCameraStager("sunlit-craft-ceramic", {
      viewport: { width: 390, height: 844 },
      anchorPosition: [0, 1.0, 0],
      subjectRadius: 1.0,
    });
    const pose = stager.evaluatePose();
    expect(pose.safeFrame.isPortrait).toBe(true);
    expect(pose.safeFrame.insideSafeFrame).toBe(true);

    warm.dispose();
    cool.dispose();
    lowCap.dispose();
    tex.dispose();
    plainMesh.geometry.dispose();
    (plainOrigMat as THREE.Material).dispose();
    texturedMesh.geometry.dispose();
    (texturedMesh.material as THREE.Material).dispose();
    optOutMesh.geometry.dispose();
    (optOutMesh.material as THREE.Material).dispose();
  });

  it("routes starter event audio through a single analyser tap, skips configured tracks, enforces mute silence, and cleanly resets/disposes", () => {
    // Distinct family cues for generic gameplay actions
    const ceramicCue = resolveStarterAudioCue("action", "sunlit-craft-ceramic");
    const coastalCue = resolveStarterAudioCue("action", "kinetic-arcade-coastal");
    const noirCue = resolveStarterAudioCue("action", "atmospheric-twilight-noir");
    expect(ceramicCue?.cue).toBe("gear_lock_click");
    expect(ceramicCue?.pitchScale).toBeLessThan(0.85);
    expect(coastalCue?.cue).toBe("boost_burst");
    expect(noirCue?.cue).toBe("collision_thud");
    expect(resolveStarterAudioCue("puzzle_cleared", "sunlit-craft-ceramic")?.cue).toBe("puzzle_solve_chime");
    expect(resolveStarterAudioCue("hazard_failed", "sunlit-craft-ceramic")?.cue).toBe("error_jam_buzz");

    const mock = createMockAudioContext("suspended");
    const analyserPeak = 0.42;
    let analyserDisconnected = false;
    const createAnalyser = vi.fn(() => ({
      fftSize: 0,
      getFloatTimeDomainData(target: Float32Array) {
        target.fill(0);
        target[0] = analyserPeak;
        target[1] = -analyserPeak * 0.5;
      },
      disconnect: vi.fn(() => {
        analyserDisconnected = true;
      }),
    }));
    const ctxWithAnalyser = Object.assign(mock.ctx, { createAnalyser });

    const audio = createStarterEventAudio({
      recipe: "sunlit-craft-ceramic",
      seed: 2026,
      audioContext: ctxWithAnalyser,
      configuredTracks: { success: "./sfx/custom-win.ogg" },
    });

    // Unlock resumes caller context once and attaches single 2048-sample analyser tap
    audio.unlock();
    expect(mock.ctx.resume).toHaveBeenCalledTimes(1);
    expect(createAnalyser).toHaveBeenCalledTimes(1);
    expect(createAnalyser.mock.results[0]!.value.fftSize).toBe(2048);

    // Action triggers synthesized cue and reports live waveform peak + delta
    expect(audio.triggerEvent("action")).toBe(true);
    const afterAction = audio.getAudioTelemetry();
    expect(afterAction.audioUnlocked).toBe(true);
    expect(afterAction.audioMuted).toBe(false);
    expect(afterAction.audioCueCount).toBe(1);
    expect(afterAction.audioOutputPeak).toBeCloseTo(0.42, 4);
    expect(afterAction.audioPeakDelta).toBeCloseTo(0.42, 4);
    expect(audio.triggerEvent("action")).toBe(false);
    expect(audio.getAudioTelemetry().audioCueCount).toBe(1);

    // External configured track suppresses synthesized fallback for that event
    expect(audio.hasExternalTrack("success")).toBe(true);
    expect(audio.triggerEvent("success")).toBe(false);
    expect(audio.getAudioTelemetry().audioCueCount).toBe(1);

    // Unconfigured failure event still synthesizes
    expect(audio.triggerEvent("failure")).toBe(true);
    expect(audio.getAudioTelemetry().audioCueCount).toBe(2);

    // Strict mute silences output and emits zero new audio nodes
    const nodesBeforeMute = audio.getStats().createdNodeCount;
    audio.setMuted(true);
    expect(audio.triggerEvent("action")).toBe(false);
    expect(audio.getStats().createdNodeCount).toBe(nodesBeforeMute);
    const mutedSnap = audio.getAudioTelemetry();
    expect(mutedSnap.audioMuted).toBe(true);
    expect(mutedSnap.audioOutputPeak).toBe(0);
    expect(mutedSnap.audioPeakDelta).toBe(0);
    expect(mutedSnap.audioCueCount).toBe(2);

    // Reset starts with a quiet run even while the analyser still holds samples from the old run.
    audio.setMuted(false);
    audio.reset(2026);
    expect(audio.getStats().activeVoiceCount).toBe(0);
    expect(audio.getAudioTelemetry().audioCueCount).toBe(0);
    expect(audio.getAudioTelemetry().audioPeakDelta).toBe(0);
    expect(audio.getAudioTelemetry().audioOutputPeak).toBe(0);
    mock.advanceTime(0.1);
    expect(audio.triggerEvent("action")).toBe(true);
    expect(audio.getAudioTelemetry().audioCueCount).toBe(1);

    // Dispose disconnects tap, analyser, and synth nodes without closing caller-owned context
    audio.dispose();
    expect(analyserDisconnected).toBe(true);
    expect(audio.getStats().activeNodeCount).toBe(0);
    expect(audio.getStats().disconnectedNodeCount).toBe(audio.getStats().createdNodeCount);
    expect(mock.isClosed()).toBe(false);

    // Owned context via audioContextFactory IS closed on dispose
    const ownedMock = createMockAudioContext("running");
    const ownedAudio = createStarterEventAudio({
      recipe: "kinetic-arcade-coastal",
      audioContextFactory: () => ownedMock.ctx,
    });
    ownedAudio.unlock();
    ownedAudio.triggerEvent("action");
    ownedAudio.dispose();
    expect(ownedMock.isClosed()).toBe(true);
  });

  it("releases the old output graph when replacing or detaching the AudioContext", () => {
    const owned = createMockAudioContext("running");
    const external = createMockAudioContext("running");
    const failingTap = vi.fn(() => { throw new Error("Analyser unavailable"); });
    const faulty = createMockAudioContext("running");
    const audio = createStarterEventAudio({ audioContextFactory: () => owned.ctx });

    audio.unlock();
    expect(audio.triggerEvent("action")).toBe(true);
    audio.attachAudioContext(external.ctx);
    expect(owned.isClosed()).toBe(true);
    expect(owned.getCreatedVoiceAndBusNodes().every((node) => node.disconnected)).toBe(true);
    expect(audio.triggerEvent("action")).toBe(true);
    expect(external.sources.length).toBeGreaterThan(0);

    audio.attachAudioContext(Object.assign(faulty.ctx, { createAnalyser: failingTap }));
    expect(external.isClosed()).toBe(false);
    expect(external.getCreatedVoiceAndBusNodes().every((node) => node.disconnected)).toBe(true);
    expect(failingTap).toHaveBeenCalledOnce();
    expect(faulty.getCreatedVoiceAndBusNodes().every((node) => node.disconnected)).toBe(true);
    expect(audio.triggerEvent("action")).toBe(false);
    audio.attachAudioContext(null);
    expect(audio.getAudioTelemetry().audioContextState).toBe("unavailable");
    audio.dispose();
    expect(faulty.isClosed()).toBe(false);
  });
});
