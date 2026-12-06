import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import {
  ARENA_LIGHTING_PRESETS,
  ARENA_LIGHTING_PRESET_IDS,
  COMBAT_AUDIO_CUE_IDS,
  COMBAT_FEEDBACK_TIERS,
  COMBAT_FEEDBACK_TIER_PRESETS,
  applyCharacterRimReadability,
  createArenaLightingRig,
  createCombatActorFeedbackController,
  createCombatAudioSynth,
  createCombatCameraShake,
  createCombatHitStopController,
  createCombatImpactVfxPool,
  createCombatJuicePack,
  createContactShadowPool,
  createGroundingContactShadow,
  getArenaLightingPreset,
  type CombatAudioContextLike,
  type CombatAudioNodeLike,
  type CombatBufferSourceLike,
  type CombatOscillatorLike,
} from "./index.js";

function createMockCombatAudioContext(initialState: AudioContextState = "running") {
  let state: AudioContextState = initialState;
  let currentTime = 1.0;
  let createdNodes = 0;
  let disconnectedNodes = 0;
  let mockOutputPeak = 0;
  const activeSources: Array<{ onended: (() => void) | null; stopped: boolean }> = [];

  const makeParam = (initial = 0) => ({
    value: initial,
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
  });

  const makeNode = (): CombatAudioNodeLike => {
    createdNodes += 1;
    let disconnected = false;
    return {
      connect: vi.fn(),
      disconnect: vi.fn(() => {
        if (!disconnected) {
          disconnected = true;
          disconnectedNodes += 1;
        }
      }),
    };
  };

  const ctx: CombatAudioContextLike = {
    get currentTime() {
      return currentTime;
    },
    sampleRate: 44100,
    get state() {
      return state;
    },
    destination: { connect: vi.fn(), disconnect: vi.fn() },
    resume: vi.fn(async () => {
      state = "running";
    }),
    suspend: vi.fn(async () => {
      state = "suspended";
    }),
    close: vi.fn(async () => {
      state = "closed";
    }),
    createOscillator(): CombatOscillatorLike {
      const base = makeNode();
      const src = {
        ...base,
        type: "sine" as OscillatorType,
        frequency: makeParam(440),
        onended: null as (() => void) | null,
        stopped: false,
        start: vi.fn(),
        stop: vi.fn(function (this: { stopped: boolean }) {
          this.stopped = true;
        }),
      };
      activeSources.push(src);
      return src;
    },
    createGain() {
      return { ...makeNode(), gain: makeParam(1) };
    },
    createBiquadFilter() {
      return {
        ...makeNode(),
        type: "lowpass" as BiquadFilterType,
        frequency: makeParam(1000),
        Q: makeParam(1),
      };
    },
    createBuffer(_ch: number, len: number, sr: number) {
      const data = new Float32Array(len);
      return {
        length: len,
        sampleRate: sr,
        duration: len / sr,
        numberOfChannels: 1,
        getChannelData: () => data,
      } as unknown as AudioBuffer;
    },
    createBufferSource(): CombatBufferSourceLike {
      const base = makeNode();
      const src = {
        ...base,
        buffer: null,
        onended: null as (() => void) | null,
        stopped: false,
        start: vi.fn(),
        stop: vi.fn(function (this: { stopped: boolean }) {
          this.stopped = true;
        }),
      };
      activeSources.push(src);
      return src;
    },
    createDynamicsCompressor() {
      return makeNode();
    },
    createAnalyser() {
      return {
        ...makeNode(),
        fftSize: 256,
        getFloatTimeDomainData(array: Float32Array<ArrayBuffer>) {
          array.fill(0);
          if (array.length > 0) array[0] = mockOutputPeak;
        },
      };
    },
  };

  return {
    ctx,
    advanceTime(sec: number) {
      currentTime += sec;
    },
    setOutputPeak(peak: number) {
      mockOutputPeak = peak;
    },
    finishAllSources() {
      for (const src of activeSources.splice(0)) {
        src.onended?.();
      }
    },
    getNodeCounts: () => ({ createdNodes, disconnectedNodes }),
  };
}

describe("3D Combat Juice & Arena Lighting Pack (@pressmake/three-runtime)", () => {
  describe("CombatHitStopController — fixed-step safety & reduced-motion", () => {
    it("quantizes hit-stop into exact fixed steps without warping fixedDt and replays buffered inputs", () => {
      const fixedDt = 1 / 60;
      const hs = createCombatHitStopController<string>({ fixedDt, reducedMotion: false });

      // 50ms -> 3 exact 60Hz ticks
      expect(hs.trigger(0.05)).toBe(true);
      expect(hs.getState().remainingFixedSteps).toBe(3);

      expect(hs.bufferInput("attack_q")).toBe(true);
      expect(hs.bufferInput("dash_e")).toBe(true);

      const s1 = hs.stepFixed(fixedDt);
      expect(s1.frozen).toBe(true);
      expect(s1.simDt).toBe(0);
      expect(s1.vfxDt).toBe(fixedDt);
      expect(s1.replayedInputs).toEqual([]);

      const s2 = hs.stepFixed(fixedDt);
      expect(s2.frozen).toBe(true);
      expect(s2.simDt).toBe(0);

      const s3 = hs.stepFixed(fixedDt);
      expect(s3.frozen).toBe(true);
      expect(s3.justEnded).toBe(true);
      expect(s3.remainingFixedSteps).toBe(0);
      expect(s3.replayedInputs).toEqual(["attack_q", "dash_e"]);

      // Resume tick receives exact unmodified fixedDt (never partial fractional remainder)
      const s4 = hs.stepFixed(fixedDt);
      expect(s4.frozen).toBe(false);
      expect(s4.simDt).toBe(fixedDt);
      expect(hs.bufferInput("normal_input")).toBe(false);
    });

    it("auto-respects prefers-reduced-motion and disables freeze when reducedMotion is active", () => {
      vi.stubGlobal("window", {
        matchMedia: (q: string) => ({ matches: q.includes("prefers-reduced-motion") }),
      });
      try {
        const hs = createCombatHitStopController({ fixedDt: 1 / 60 });
        expect(hs.getState().reducedMotion).toBe(true);
        expect(hs.trigger(0.1)).toBe(false);
        expect(hs.stepFixed(1 / 60).simDt).toBe(1 / 60);

        hs.setReducedMotion(false);
        expect(hs.trigger(0.05)).toBe(true);
        expect(hs.getState().frozen).toBe(true);

        hs.setReducedMotion(true);
        expect(hs.getState().frozen).toBe(false);
        expect(hs.getState().remainingFixedSteps).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("CombatActorFeedbackController — emissive hit-flash, squash-stretch, knockback & pool reuse", () => {
    it("flashes emissive white, springs squash-stretch back to base scale, recoils along direction, and restores exact material baseline", () => {
      const mat = new THREE.MeshStandardMaterial({
        color: 0x38bdf8,
        emissive: 0x112233,
        emissiveIntensity: 0.4,
      });
      const baseEmissiveHex = mat.emissive.getHex();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
      const otherActor = new THREE.Mesh(mesh.geometry, mat);
      mesh.scale.set(1.5, 1.5, 1.5);

      const ctrl = createCombatActorFeedbackController({ maxActors: 4, reducedMotion: false });
      ctrl.triggerHit(mesh, {
        tier: "heavy",
        direction: [1, 0, 0],
        flashDurationSec: 0.1,
      });

      // Immediately flashed and squashed around base scale (1.5)
      const flashMaterial = mesh.material;
      const disposedFlash = vi.fn();
      flashMaterial.addEventListener("dispose", disposedFlash);
      expect(flashMaterial).not.toBe(mat);
      expect(flashMaterial.emissive.r).toBeGreaterThan(0.8);
      expect(flashMaterial.emissiveIntensity).toBeGreaterThan(0.8);
      expect(otherActor.material.emissive.getHex()).toBe(baseEmissiveHex);
      expect(mesh.scale.x).toBeGreaterThan(1.5);
      expect(mesh.scale.y).toBeLessThan(1.5);

      // First step kicks along +X knockback
      ctrl.update(1 / 60);
      const knock = ctrl.getKnockbackOffset(mesh);
      expect(knock.x).toBeGreaterThan(0.01);

      // Simulate ~1.2s -> flash, squash spring, and knockback settle and restore exact material baseline
      for (let i = 0; i < 80; i++) ctrl.update(1 / 60);
      expect(mesh.material).toBe(mat);
      expect(disposedFlash).toHaveBeenCalledOnce();
      expect(mat.emissive.getHex()).toBe(baseEmissiveHex);
      expect(mat.emissiveIntensity).toBeCloseTo(0.4, 4);
      expect(mesh.scale.x).toBeCloseTo(1.5, 3);
      expect(mesh.scale.y).toBeCloseTo(1.5, 3);
      expect(mesh.scale.z).toBeCloseTo(1.5, 3);
      expect(ctrl.getKnockbackOffset(mesh).length()).toBeCloseTo(0, 3);
      expect(ctrl.activeCount()).toBe(0);

      // Pool recycling with more actors than maxActors never exceeds capacity
      const extras = Array.from({ length: 8 }, () => new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat.clone()));
      for (const extra of extras) ctrl.triggerHit(extra, { tier: "normal" });
      expect(ctrl.activeCount()).toBeLessThanOrEqual(4);

      ctrl.dispose();
      ctrl.dispose();
      expect(disposedFlash).toHaveBeenCalledOnce();
      expect(ctrl.triggerHit(mesh)).toBe(false);
      mesh.geometry.dispose();
      mat.dispose();
      for (const extra of extras) {
        extra.geometry.dispose();
        (extra.material as THREE.Material).dispose();
      }
    });

    it("suppresses squash and knockback under reducedMotion while still cleaning up flash cleanly", () => {
      const mat = new THREE.MeshStandardMaterial({ color: 0xff4466, emissive: 0x000000 });
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
      const ctrl = createCombatActorFeedbackController({ reducedMotion: true });

      ctrl.triggerHit(mesh, { tier: "ko", direction: [0, 0, 1] });
      expect(mesh.scale.toArray()).toEqual([1, 1, 1]);
      ctrl.update(1 / 60);
      expect(ctrl.getKnockbackOffset(mesh).toArray()).toEqual([0, 0, 0]);
      for (let i = 0; i < 20; i++) ctrl.update(1 / 60);
      expect(mat.emissive.getHex()).toBe(0x000000);

      ctrl.dispose();
      mesh.geometry.dispose();
      mat.dispose();
    });
  });

  describe("CombatImpactVfxPool — 3 visual tiers, ring/spark pool bounds & floating KO feedback", () => {
    it("enforces fixed pool bounds under heavy burst load and distinguishes normal / heavy / ko tiers", () => {
      const scene = new THREE.Scene();
      const floatingEvents: string[] = [];
      const pool = createCombatImpactVfxPool(scene, {
        maxRings: 8,
        maxSparks: 32,
        maxFloating: 6,
        seed: 77,
        reducedMotion: false,
        onFloatingFeedback: (item) => floatingEvents.push(item.text),
      });

      expect(COMBAT_FEEDBACK_TIERS).toEqual(["normal", "heavy", "ko"]);
      expect(COMBAT_FEEDBACK_TIER_PRESETS.ko.ringMaxRadius).toBeGreaterThan(
        COMBAT_FEEDBACK_TIER_PRESETS.heavy.ringMaxRadius,
      );
      expect(COMBAT_FEEDBACK_TIER_PRESETS.heavy.ringMaxRadius).toBeGreaterThan(
        COMBAT_FEEDBACK_TIER_PRESETS.normal.ringMaxRadius,
      );
      expect(COMBAT_FEEDBACK_TIER_PRESETS.ko.sparkCount).toBeGreaterThan(
        COMBAT_FEEDBACK_TIER_PRESETS.normal.sparkCount,
      );

      pool.emitImpact({ tier: "normal", position: [0, 1, 0], damageText: "-42" });
      const afterNormal = pool.getStats();
      expect(afterNormal.activeRings).toBe(1);
      expect(afterNormal.activeSparks).toBe(8);
      expect(afterNormal.activeFloating).toBe(0); // counted after update or via view
      expect(pool.getActiveFloatingFeedback().map((f) => f.text)).toEqual(["-42"]);

      // Heavy burst floods ring/spark pools beyond capacity -> strictly capped without reallocating mesh
      for (let i = 0; i < 40; i++) {
        pool.emitImpact({ tier: "ko", position: [i * 0.2, 1, 0], label: i === 0 ? "FIRST BLOOD" : "KO!" });
      }
      const flooded = pool.getStats();
      expect(flooded.activeRings).toBeLessThanOrEqual(8);
      expect(flooded.activeSparks).toBeLessThanOrEqual(32);
      expect(pool.ringMesh?.count).toBeLessThanOrEqual(8);
      expect(pool.sparkMesh?.count).toBeLessThanOrEqual(32);
      expect(floatingEvents).toContain("FIRST BLOOD");

      // Advance time until all pooled VFX expire cleanly
      for (let i = 0; i < 90; i++) pool.update(1 / 30);
      const settled = pool.getStats();
      expect(settled.activeRings).toBe(0);
      expect(settled.activeSparks).toBe(0);
      expect(settled.activeFloating).toBe(0);

      pool.dispose();
      expect(scene.children).toHaveLength(0);
    });

    it("degrades spark density and disables secondary shockwave rings under reducedMotion", () => {
      const normalPool = createCombatImpactVfxPool(null, { seed: 42, reducedMotion: false });
      const reducedPool = createCombatImpactVfxPool(null, { seed: 42, reducedMotion: true });

      normalPool.emitImpact({ tier: "ko", position: [0, 1, 0] });
      reducedPool.emitImpact({ tier: "ko", position: [0, 1, 0] });

      expect(normalPool.getStats().activeRings).toBe(2);
      expect(reducedPool.getStats().activeRings).toBe(1);
      expect(reducedPool.getStats().activeSparks).toBeLessThan(normalPool.getStats().activeSparks);
      normalPool.setReducedMotion(true);
      expect(normalPool.getStats()).toMatchObject({ activeRings: 0, activeSparks: 0 });

      normalPool.dispose();
      reducedPool.dispose();
    });
  });

  describe("CombatCameraShake — quadratic trauma, anti-sickness clamping & reduced-motion", () => {
    it("clamps extreme options and trauma spikes, decays smoothly, and zeroes under reducedMotion", () => {
      const shake = createCombatCameraShake({
        maxOffsetX: 99,
        maxOffsetY: 99,
        maxPitchRad: 9,
        reducedMotion: false,
        seed: 5,
      });

      shake.addTrauma(5.0);
      const peak = shake.update(1 / 60);
      expect(peak.trauma).toBeLessThanOrEqual(1);
      expect(Math.abs(peak.offsetX)).toBeLessThanOrEqual(0.75);
      expect(Math.abs(peak.offsetY)).toBeLessThanOrEqual(0.6);
      expect(Math.abs(peak.pitchRad)).toBeLessThanOrEqual(0.035);

      for (let i = 0; i < 60; i++) shake.update(1 / 60);
      expect(shake.getState().trauma).toBe(0);
      expect(shake.getState().offsetX).toBe(0);

      shake.addTrauma(0.8);
      shake.setReducedMotion(true);
      expect(shake.getState().trauma).toBe(0);
      expect(shake.getState().offsetX).toBe(0);
    });
  });

  describe("CombatAudioSynth — Node safety, autoplay gate, mute & 4 distinct combat cues", () => {
    it("releases local voices during mute and suspend without suspending or closing a borrowed context", () => {
      const { ctx, advanceTime } = createMockCombatAudioContext("running");
      const synth = createCombatAudioSynth({ audioContext: ctx });
      expect(synth.play("swing")).toBe(true);
      synth.setMuted(true);
      expect(synth.getStats().activeVoiceCount).toBe(0);
      synth.setMuted(false);
      advanceTime(0.15);
      expect(synth.play("hit")).toBe(true);
      synth.suspend();
      expect(synth.getStats().activeVoiceCount).toBe(0);
      expect(ctx.suspend).not.toHaveBeenCalled();
      expect(synth.play("swing")).toBe(false);
      synth.dispose();
      synth.dispose();
      expect(ctx.close).not.toHaveBeenCalled();
    });

    it("degrades with zero errors in headless Node without AudioContext", () => {
      const synth = createCombatAudioSynth();
      expect(() => synth.unlock()).not.toThrow();
      for (const cue of COMBAT_AUDIO_CUE_IDS) {
        expect(synth.play(cue)).toBe(false);
      }
      const stats = synth.getStats();
      expect(stats.available).toBe(false);
      expect(stats.unlocked).toBe(false);
      expect(stats.cueCount).toBe(4);
      expect(stats.playedCount).toBe(0);
      expect(synth.getAudioTelemetry()).toEqual({
        audioMuted: false, audioUnlocked: false, audioContextState: "unavailable",
        audioCueCount: 0, audioPeakDelta: 0, audioOutputPeak: 0,
      });
      expect(() => synth.dispose()).not.toThrow();
    });

    it.each([false, true])("keeps the output connected when an optional analyser is missing or fails (%s)", (throws) => {
      const mock = createMockCombatAudioContext();
      if (throws) {
        mock.ctx.createAnalyser = () => { throw new Error("Analyser unavailable"); };
      } else {
        delete mock.ctx.createAnalyser;
      }
      const compressor = mock.ctx.createDynamicsCompressor!();
      mock.ctx.createDynamicsCompressor = () => compressor;
      const synth = createCombatAudioSynth({ audioContext: mock.ctx });
      try {
        expect(synth.play("hit")).toBe(true);
        expect(compressor.connect).toHaveBeenCalledWith(mock.ctx.destination);
        expect(synth.getAudioTelemetry()).toEqual({
          audioMuted: false, audioUnlocked: true, audioContextState: "running",
          audioCueCount: 1, audioPeakDelta: 0, audioOutputPeak: 0,
        });
        synth.suspend();
        expect(synth.getAudioTelemetry()).toMatchObject({ audioUnlocked: false, audioOutputPeak: 0 });
      } finally {
        synth.dispose();
      }
      expect(mock.getNodeCounts().disconnectedNodes).toBe(mock.getNodeCounts().createdNodes);
    });

    it("enforces autoplay unlock, mute control, concurrency cap, and zero AudioNode leaks across all 4 cues", async () => {
      const mock = createMockCombatAudioContext("suspended");
      const factory = vi.fn(() => mock.ctx);
      const synth = createCombatAudioSynth({ audioContextFactory: factory, maxVoices: 3 });

      // Before unlock: factory not called, playback refused
      expect(synth.play("swing")).toBe(false);
      expect(factory).not.toHaveBeenCalled();

      // Unlock resumes context
      synth.unlock();
      await Promise.resolve();
      expect(factory).toHaveBeenCalledOnce();
      expect(synth.getStats().unlocked).toBe(true);

      // Muted blocks playback
      synth.setMuted(true);
      expect(synth.play("hit")).toBe(false);
      synth.setMuted(false);

      // Play all 4 cues spaced beyond rate limit
      for (const cue of COMBAT_AUDIO_CUE_IDS) {
        mock.advanceTime(0.15);
        expect(synth.play(cue)).toBe(true);
      }
      expect(synth.getStats().playedCount).toBe(4);
      expect(synth.getStats().activeVoiceCount).toBeLessThanOrEqual(3);

      // Finish all sources & dispose -> every created node disconnected
      mock.finishAllSources();
      expect(synth.getStats().activeVoiceCount).toBe(0);
      synth.dispose();
      const counts = mock.getNodeCounts();
      expect(counts.createdNodes).toBeGreaterThan(0);
      expect(counts.disconnectedNodes).toBe(counts.createdNodes);
    });

    it("exposes 6-field quality-gate audio telemetry via AnalyserNode on both createCombatAudioSynth and createCombatJuicePack", async () => {
      const mock = createMockCombatAudioContext("suspended");
      const pack = createCombatJuicePack({
        seed: 99,
        audio: { audioContextFactory: () => mock.ctx },
      });

      // Before unlock: unavailable & zero output
      expect(pack.getAudioTelemetry()).toEqual({
        audioMuted: false,
        audioUnlocked: false,
        audioContextState: "unavailable",
        audioCueCount: 0,
        audioPeakDelta: 0,
        audioOutputPeak: 0,
      });

      pack.unlockAudio();
      await Promise.resolve();
      // Baseline silent sample after unlock
      const idleTel = pack.getAudioTelemetry();
      expect(idleTel.audioUnlocked).toBe(true);
      expect(idleTel.audioContextState).toBe("running");
      expect(idleTel.audioPeakDelta).toBe(0);

      // Trigger combat hit with active analyser waveform output
      mock.advanceTime(0.2);
      pack.triggerHit({ position: [0, 1, 0] });
      mock.setOutputPeak(0.48);
      const activeTel = pack.getAudioTelemetry();
      expect(activeTel).toEqual({
        audioMuted: false,
        audioUnlocked: true,
        audioContextState: "running",
        audioCueCount: 1,
        audioPeakDelta: 0.48,
        audioOutputPeak: 0.48,
      });
      mock.setOutputPeak(Infinity);
      expect(pack.getAudioTelemetry()).toMatchObject({ audioOutputPeak: 0, audioPeakDelta: 0.48 });
      mock.setOutputPeak(0.48);

      // Muted zeroes audioOutputPeak and marks audioMuted=true
      pack.setMuted(true);
      expect(pack.getAudioTelemetry().audioMuted).toBe(true);
      expect(pack.getAudioTelemetry().audioOutputPeak).toBe(0);
      pack.setMuted(false);

      // Reset clears counters & peak tracking
      pack.reset();
      expect(pack.getAudioTelemetry().audioCueCount).toBe(0);
      expect(pack.getAudioTelemetry().audioPeakDelta).toBe(0);

      mock.finishAllSources();
      pack.dispose();
      const counts = mock.getNodeCounts();
      expect(counts.createdNodes).toBeGreaterThan(0);
      expect(counts.disconnectedNodes).toBe(counts.createdNodes);
    });
  });

  describe("createCombatJuicePack — unified orchestration & deterministic replay parity", () => {
    it("coordinates triggerSwing/triggerHit/triggerSkill/triggerKill identically for the same seed", () => {
      const sceneA = new THREE.Scene();
      const sceneB = new THREE.Scene();
      const packA = createCombatJuicePack({ scene: sceneA, seed: 42, reducedMotion: false });
      const packB = createCombatJuicePack({ scene: sceneB, seed: 42, reducedMotion: false });

      packA.triggerSwing();
      packB.triggerSwing();
      packA.triggerHit({ position: [1, 1, -2], damageText: "-24" });
      packB.triggerHit({ position: [1, 1, -2], damageText: "-24" });
      packA.triggerSkill({ position: [0, 1, 0] });
      packB.triggerSkill({ position: [0, 1, 0] });
      packA.triggerKill({ position: [-3, 1, 2], firstBlood: true });
      packB.triggerKill({ position: [-3, 1, 2], firstBlood: true });

      for (let i = 0; i < 12; i++) {
        const a = packA.stepFixed(1 / 60);
        const b = packB.stepFixed(1 / 60);
        expect(a.simDt).toBe(b.simDt);
        expect(a.frozen).toBe(b.frozen);
        expect(a.shake.offsetX).toBeCloseTo(b.shake.offsetX, 6);
        expect(a.shake.offsetY).toBeCloseTo(b.shake.offsetY, 6);
      }
      expect(packA.getActiveFloatingFeedback().map((f) => f.text)).toEqual(["-24", "FIRST BLOOD"]);
      expect(packA.getStats().vfx.totalSparksSpawned).toBe(packB.getStats().vfx.totalSparksSpawned);

      packA.dispose();
      packB.dispose();
    });
  });

  describe("Arena Lighting Presets, Contact Shadow Pool & Character Rim Readability", () => {
    it("validates arena-crisp / hero-daylight / twilight-clash preset bounds and SwiftShader-aware rig setup", () => {
      expect(ARENA_LIGHTING_PRESET_IDS).toEqual(["arena-crisp", "hero-daylight", "twilight-clash"]);
      for (const id of ARENA_LIGHTING_PRESET_IDS) {
        const p = ARENA_LIGHTING_PRESETS[id];
        expect(p.keyIntensity).toBeGreaterThanOrEqual(1.5);
        expect(p.keyIntensity).toBeLessThanOrEqual(3.2);
        expect(p.hemiIntensity).toBeGreaterThanOrEqual(0.5);
        expect(p.hemiIntensity).toBeLessThanOrEqual(1.5);
        expect(p.rimIntensity).toBeGreaterThanOrEqual(0.8);
        expect(p.rimIntensity).toBeLessThanOrEqual(2.0);
        expect(p.exposure).toBeGreaterThanOrEqual(0.85);
        expect(p.exposure).toBeLessThanOrEqual(1.3);
        expect(p.contactShadowOpacity).toBeGreaterThan(0.2);
        expect(p.contactShadowOpacity).toBeLessThanOrEqual(0.9);
        expect(p.fogFar).toBeGreaterThan(p.fogNear);
        // Warm key and cool hemi fill must be genuinely distinct colors
        expect(p.keyColor.toLowerCase()).not.toBe(p.hemiSkyColor.toLowerCase());
      }
      expect(getArenaLightingPreset("non-existent").id).toBe("arena-crisp");

      // Mock SwiftShader WebGL context disables shadow map by default for zero jitter
      const swiftGl = {
        RENDERER: 0x1f01,
        VENDOR: 0x1f00,
        getParameter: (k: number) => (k === 0x1f01 ? "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))" : "Google"),
        getExtension: () => null,
      };
      const swiftRenderer = {
        toneMapping: THREE.NoToneMapping,
        toneMappingExposure: 1,
        outputColorSpace: THREE.SRGBColorSpace,
        shadowMap: { enabled: false, type: THREE.PCFShadowMap },
        getContext: () => swiftGl,
        setClearColor: vi.fn(),
      } as unknown as THREE.WebGLRenderer;

      const scene = new THREE.Scene();
      const rig = createArenaLightingRig(scene, { preset: "twilight-clash", renderer: swiftRenderer });
      expect(rig.softwareRasterizer).toBe(true);
      expect(rig.shadowsEnabled).toBe(false);
      expect(swiftRenderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
      expect(swiftRenderer.toneMappingExposure).toBeCloseTo(ARENA_LIGHTING_PRESETS["twilight-clash"].exposure, 5);

      rig.applyPreset("hero-daylight");
      expect(rig.getPreset().id).toBe("hero-daylight");
      expect(rig.keyLight.intensity).toBe(ARENA_LIGHTING_PRESETS["hero-daylight"].keyIntensity);
      rig.setFocus(4, 0, -6);
      expect(rig.keyLight.target.position.x).toBe(4);
      expect(rig.rimLight.target.position.z).toBe(-6);

      rig.dispose();
      expect(swiftRenderer.toneMapping).toBe(THREE.NoToneMapping);
      expect(scene.children).toHaveLength(0);
    });

    it("builds grounding contact shadows, instanced shadow pool, and character rim shader readability", () => {
      const scene = new THREE.Scene();
      const single = createGroundingContactShadow({ radiusX: 1.4, opacity: 0.65 });
      expect(single.mesh.userData.pressmakeRole).toBe("contact-shadow");
      expect(single.mesh.userData.pmIgnoreArtRecipe).toBe(true);
      single.setRadius(2.0, 1.5);
      expect(single.mesh.scale.x).toBe(2.0);
      expect(single.mesh.scale.z).toBe(1.5);
      const pool = createContactShadowPool(scene, { maxShadows: 4 });
      const texture = (single.mesh.material as THREE.MeshBasicMaterial).map!;
      const disposeTexture = vi.fn();
      texture.addEventListener("dispose", disposeTexture);
      single.dispose();
      single.dispose();
      expect(disposeTexture).not.toHaveBeenCalled();
      pool.beginFrame();
      expect(pool.pushShadow(0, 0, 1.5)).toBe(true);
      expect(pool.pushShadow(3, -2, 1.0)).toBe(true);
      expect(pool.pushShadow(4, 2, 1.0)).toBe(true);
      expect(pool.pushShadow(-2, 4, 1.0)).toBe(true);
      expect(pool.pushShadow(9, 9, 1.0)).toBe(false); // strictly respects capacity
      expect(pool.commit()).toBe(4);
      expect(pool.mesh.count).toBe(4);
      pool.dispose();
      pool.dispose();
      expect(disposeTexture).toHaveBeenCalledOnce();
      expect(scene.children).toHaveLength(0);

      const mat = applyCharacterRimReadability(new THREE.MeshStandardMaterial({ color: 0x38bdf8 }), {
        color: "#7de8ff",
        strength: 0.55,
        power: 2.4,
      });
      const fakeShader = {
        uniforms: {} as Record<string, THREE.IUniform>,
        fragmentShader: "#include <common>\nvoid main() {\n#include <dithering_fragment>\n}",
      } as unknown as THREE.WebGLProgramParametersWithUniforms;
      mat.onBeforeCompile(fakeShader, {} as THREE.WebGLRenderer);
      expect(fakeShader.fragmentShader).toContain("uPmRimColor");
      expect(fakeShader.fragmentShader).toContain("uPmRimStrength");
      expect(fakeShader.uniforms.uPmRimStrength?.value).toBeCloseTo(0.55, 5);
      // Idempotent update mutates existing uniforms without double-wrapping
      applyCharacterRimReadability(mat, { strength: 0.85 });
      expect(fakeShader.uniforms.uPmRimStrength?.value).toBeCloseTo(0.85, 5);
      mat.dispose();
    });
  });
});
