import * as THREE from "three";
import type { ContactBus, ContactEvent } from "../contact-bus.js";
import {
  RUNTIME_ART_RECIPE_BINDINGS,
  type BoundArtRecipe,
  type BoundArtRecipeFamilyId,
} from "../look-spec-adapter.js";
import { createSeededRng } from "../physics.js";
import type { RuntimeEffectsBus, RuntimeSession, RuntimeSimulationEvent } from "../runtime-session.js";
import type { CraftCameraStagerHandle } from "./camera-staging.js";

export const CRAFT_JUICE_CUE_IDS = [
  "drift_start",
  "boost_burst",
  "collision_thud",
  "clay_sculpt_tick",
  "gear_lock_click",
  "puzzle_solve_chime",
  "error_jam_buzz",
] as const;

export type CraftJuiceCueId = (typeof CRAFT_JUICE_CUE_IDS)[number];

export interface CraftJuicePreset {
  readonly cue: CraftJuiceCueId;
  readonly trauma: number;
  readonly hitstopSec: number;
  readonly particleCount: number;
  readonly particleSpread: number;
  readonly particleLifeSec: number;
  readonly colorSlot: "primary" | "secondary" | "accent" | "highlightWarmth";
  readonly durationSec: number;
  readonly pitchJitter: number;
}

export const CRAFT_JUICE_PRESETS: Readonly<Record<CraftJuiceCueId, CraftJuicePreset>> = {
  drift_start: {
    cue: "drift_start",
    trauma: 0.14,
    hitstopSec: 0,
    particleCount: 8,
    particleSpread: 2.6,
    particleLifeSec: 0.42,
    colorSlot: "highlightWarmth",
    durationSec: 0.24,
    pitchJitter: 0.06,
  },
  boost_burst: {
    cue: "boost_burst",
    trauma: 0.28,
    hitstopSec: 0.045,
    particleCount: 14,
    particleSpread: 4.2,
    particleLifeSec: 0.48,
    colorSlot: "accent",
    durationSec: 0.36,
    pitchJitter: 0.05,
  },
  collision_thud: {
    cue: "collision_thud",
    trauma: 0.48,
    hitstopSec: 0.075,
    particleCount: 16,
    particleSpread: 4.8,
    particleLifeSec: 0.52,
    colorSlot: "secondary",
    durationSec: 0.28,
    pitchJitter: 0.08,
  },
  clay_sculpt_tick: {
    cue: "clay_sculpt_tick",
    trauma: 0.05,
    hitstopSec: 0,
    particleCount: 6,
    particleSpread: 1.4,
    particleLifeSec: 0.34,
    colorSlot: "primary",
    durationSec: 0.14,
    pitchJitter: 0.08,
  },
  gear_lock_click: {
    cue: "gear_lock_click",
    trauma: 0.1,
    hitstopSec: 0.03,
    particleCount: 7,
    particleSpread: 1.8,
    particleLifeSec: 0.32,
    colorSlot: "accent",
    durationSec: 0.42,
    pitchJitter: 0.04,
  },
  puzzle_solve_chime: {
    cue: "puzzle_solve_chime",
    trauma: 0.18,
    hitstopSec: 0.05,
    particleCount: 20,
    particleSpread: 3.6,
    particleLifeSec: 0.68,
    colorSlot: "highlightWarmth",
    durationSec: 0.72,
    pitchJitter: 0.02,
  },
  error_jam_buzz: {
    cue: "error_jam_buzz",
    trauma: 0.34,
    hitstopSec: 0.06,
    particleCount: 10,
    particleSpread: 2.2,
    particleLifeSec: 0.38,
    colorSlot: "secondary",
    durationSec: 0.32,
    pitchJitter: 0.03,
  },
};

const EVENT_TO_JUICE_CUE: Readonly<Record<string, CraftJuiceCueId>> = {
  // Direct canonical names
  drift_start: "drift_start",
  boost_burst: "boost_burst",
  collision_thud: "collision_thud",
  clay_sculpt_tick: "clay_sculpt_tick",
  gear_lock_click: "gear_lock_click",
  puzzle_solve_chime: "puzzle_solve_chime",
  error_jam_buzz: "error_jam_buzz",

  // ContactBus kinds
  ground_carve: "drift_start",
  boost_ignite: "boost_burst",
  boost_tick: "boost_burst",
  hazard_hit: "collision_thud",
  land: "collision_thud",
  objective_hit: "puzzle_solve_chime",
  rescue_complete: "puzzle_solve_chime",

  // Action-Driving capability events
  vfx_drift_sparks: "drift_start",
  audio_tire_scrub: "drift_start",
  audio_boost_burst: "boost_burst",
  haptic_wall_bump: "collision_thud",
  combo_surge_awarded: "boost_burst",
  circuit_goal_cleared: "puzzle_solve_chime",

  // Tactile Object Studio capability events
  sculpt_deform: "clay_sculpt_tick",
  sculpt_smoothed: "clay_sculpt_tick",
  glaze_band_painted: "clay_sculpt_tick",
  sculpt_stroke_undone: "clay_sculpt_tick",
  turntable_toggled: "gear_lock_click",
  clay_overthin_warning: "error_jam_buzz",
  kiln_not_ready: "error_jam_buzz",
  ceramic_vessel_fired: "puzzle_solve_chime",

  // Rule Puzzle Mechanics capability events
  mechanism_actuated: "gear_lock_click",
  mechanism_undo: "gear_lock_click",
  brass_chime_harmonic: "gear_lock_click",
  mechanism_jammed: "error_jam_buzz",
  mechanism_jammed_blocked: "error_jam_buzz",
  mechanism_move_budget_exhausted: "error_jam_buzz",
  puzzle_failed_out_of_moves: "error_jam_buzz",
  mechanism_error_recovered: "clay_sculpt_tick",
  mechanism_solved: "puzzle_solve_chime",
  puzzle_cleared: "puzzle_solve_chime",
};

/** Maps any ContactBus or RuntimeSession semantic event kind to a canonical CraftJuiceCueId. */
export function resolveJuiceCueFromEvent(eventKind: string): CraftJuiceCueId | null {
  return Object.hasOwn(EVENT_TO_JUICE_CUE, eventKind) ? EVENT_TO_JUICE_CUE[eventKind]! : null;
}

export interface CraftAudioParamLike {
  value: number;
  setValueAtTime(value: number, startTime: number): unknown;
  linearRampToValueAtTime?(value: number, endTime: number): unknown;
  exponentialRampToValueAtTime(value: number, endTime: number): unknown;
}

export interface CraftAudioNodeLike {
  connect(destination: CraftAudioNodeLike): unknown;
  disconnect(): void;
}

export interface CraftOscillatorNodeLike extends CraftAudioNodeLike {
  type: OscillatorType;
  frequency: CraftAudioParamLike;
  onended: (() => void) | null;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface CraftBufferSourceNodeLike extends CraftAudioNodeLike {
  buffer: AudioBuffer | null;
  onended: (() => void) | null;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface CraftBiquadFilterNodeLike extends CraftAudioNodeLike {
  type: BiquadFilterType;
  frequency: CraftAudioParamLike;
  Q: CraftAudioParamLike;
}

export interface CraftGainNodeLike extends CraftAudioNodeLike {
  gain: CraftAudioParamLike;
}

export interface CraftAudioContextLike {
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly state: AudioContextState;
  readonly destination: CraftAudioNodeLike;
  resume(): Promise<void>;
  close(): Promise<void>;
  createOscillator(): CraftOscillatorNodeLike;
  createGain(): CraftGainNodeLike;
  createBiquadFilter(): CraftBiquadFilterNodeLike;
  createBuffer(numberOfChannels: number, length: number, sampleRate: number): AudioBuffer;
  createBufferSource(): CraftBufferSourceNodeLike;
  createDynamicsCompressor?(): CraftAudioNodeLike;
}

export interface CraftAudioSynthOptions {
  readonly seed?: number;
  readonly maxVoices?: number;
  readonly masterVolume?: number;
  readonly audioContext?: CraftAudioContextLike;
  readonly audioContextFactory?: () => CraftAudioContextLike | null;
}

export interface CraftAudioSynthStats {
  readonly available: boolean;
  readonly unlocked: boolean;
  readonly muted: boolean;
  readonly cueCount: number;
  readonly activeVoiceCount: number;
  readonly activeNodeCount: number;
  readonly createdNodeCount: number;
  readonly disconnectedNodeCount: number;
  readonly lastCue: CraftJuiceCueId | null;
}

export interface CraftAudioSynthHandle {
  unlock(): void;
  setMuted(muted: boolean): void;
  setVolume(volume: number): void;
  playCue(cue: CraftJuiceCueId, opts?: { readonly intensity?: number; readonly pitchScale?: number }): boolean;
  reset(seed?: number): void;
  getStats(): CraftAudioSynthStats;
  dispose(): void;
}

interface ActiveVoiceRecord {
  readonly nodes: CraftAudioNodeLike[];
  readonly sources: Array<CraftOscillatorNodeLike | CraftBufferSourceNodeLike>;
  remainingSources: number;
  cleaned: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function getAudioContextConstructor(): (new () => CraftAudioContextLike) | undefined {
  const g = globalThis as unknown as {
    AudioContext?: new () => CraftAudioContextLike;
    webkitAudioContext?: new () => CraftAudioContextLike;
  };
  return g.AudioContext ?? g.webkitAudioContext;
}

/**
 * Pure zero-external-asset Web Audio procedural synthesizer with deterministic seeded noise/pitch variation,
 * strict concurrency voice capping, `onended` AudioNode auto-disconnection, and headless-Node safety.
 */
export function createCraftAudioSynth(options: CraftAudioSynthOptions = {}): CraftAudioSynthHandle {
  const initialSeed = options.seed ?? 7331;
  const maxVoices = clamp(Math.floor(finiteOr(options.maxVoices, 16)), 1, 32);
  let rng = createSeededRng(initialSeed);
  let masterVolume = clamp(finiteOr(options.masterVolume, 0.65), 0, 1.5);
  let muted = false;
  let disposed = false;

  let ctx: CraftAudioContextLike | null = options.audioContext ?? null;
  const ownsContext = !options.audioContext;
  let resumePending = false;
  let masterGain: CraftGainNodeLike | null = null;
  let noiseBuffer: AudioBuffer | null = null;
  const busNodes = new Set<CraftAudioNodeLike>();
  const activeNodes = new Set<CraftAudioNodeLike>();
  const activeVoices: ActiveVoiceRecord[] = [];
  const lastPlayedAt = new Map<CraftJuiceCueId, number>();

  let cueCount = 0;
  let createdNodeCount = 0;
  let disconnectedNodeCount = 0;
  let lastCue: CraftJuiceCueId | null = null;

  const trackNode = <T extends CraftAudioNodeLike>(node: T, isBus = false): T => {
    createdNodeCount += 1;
    if (isBus) busNodes.add(node);
    else activeNodes.add(node);
    return node;
  };

  const releaseNode = (node: CraftAudioNodeLike, isBus = false): void => {
    const set = isBus ? busNodes : activeNodes;
    if (!set.has(node)) return;
    set.delete(node);
    try {
      node.disconnect();
    } catch {
      // Ignore disconnect errors on already torn-down contexts
    }
    disconnectedNodeCount += 1;
  };

  const cleanupVoice = (voice: ActiveVoiceRecord, forceStop = false): void => {
    if (voice.cleaned) return;
    voice.cleaned = true;
    for (const src of voice.sources) {
      src.onended = null;
      if (forceStop) {
        try {
          src.stop();
        } catch {
          // Already stopped
        }
      }
    }
    for (const node of voice.nodes) {
      releaseNode(node, false);
    }
    const idx = activeVoices.indexOf(voice);
    if (idx >= 0) activeVoices.splice(idx, 1);
  };

  const ensureBus = (audio: CraftAudioContextLike): CraftGainNodeLike | null => {
    if (masterGain) return masterGain;
    try {
      const gain = trackNode(audio.createGain(), true);
      gain.gain.value = muted ? 0 : masterVolume;
      if (audio.createDynamicsCompressor) {
        const compressor = trackNode(audio.createDynamicsCompressor(), true) as CraftAudioNodeLike & {
          threshold?: CraftAudioParamLike;
          knee?: CraftAudioParamLike;
          ratio?: CraftAudioParamLike;
          attack?: CraftAudioParamLike;
          release?: CraftAudioParamLike;
        };
        const tNow = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
        compressor.threshold?.setValueAtTime(-8, tNow);
        compressor.knee?.setValueAtTime(10, tNow);
        compressor.ratio?.setValueAtTime(4, tNow);
        compressor.attack?.setValueAtTime(0.003, tNow);
        compressor.release?.setValueAtTime(0.15, tNow);
        gain.connect(compressor);
        compressor.connect(audio.destination);
      } else {
        gain.connect(audio.destination);
      }
      const sr = audio.sampleRate;
      const buffer = audio.createBuffer(1, Math.floor(sr * 0.45), sr);
      const data = buffer.getChannelData(0);
      const noiseRng = createSeededRng(initialSeed ^ 0x55aa);
      for (let i = 0; i < data.length; i++) {
        data[i] = noiseRng() * 2 - 1;
      }
      noiseBuffer = buffer;
      masterGain = gain;
      return gain;
    } catch {
      for (const node of busNodes) releaseNode(node, true);
      return null;
    }
  };

  const bindSourceEnded = (
    voice: ActiveVoiceRecord,
    source: CraftOscillatorNodeLike | CraftBufferSourceNodeLike,
  ): void => {
    voice.sources.push(source);
    voice.remainingSources += 1;
    source.onended = () => {
      if (voice.cleaned) return;
      voice.remainingSources -= 1;
      if (voice.remainingSources <= 0) {
        cleanupVoice(voice, false);
      }
    };
  };

  const playCue = (
    cue: CraftJuiceCueId,
    opts?: { readonly intensity?: number; readonly pitchScale?: number },
  ): boolean => {
    if (disposed) return false;
    const preset = CRAFT_JUICE_PRESETS[cue];
    if (!Object.hasOwn(CRAFT_JUICE_PRESETS, cue)) return false;
    const intensity = clamp(finiteOr(opts?.intensity, 1.0), 0.05, 1.5);
    const jitter = 1 + (rng() * 2 - 1) * preset.pitchJitter;
    const pitchScale = finiteOr(opts?.pitchScale, 1.0);
    const pitch = clamp(pitchScale * jitter, 0.45, 2.2);

    cueCount += 1;
    lastCue = cue;

    const audio = ctx;
    if (muted || !audio || audio.state !== "running") return false;
    const now = audio.currentTime;
    if (!Number.isFinite(now) || now - (lastPlayedAt.get(cue) ?? -Infinity) < 0.04) return false;
    lastPlayedAt.set(cue, now);
    const gain = ensureBus(audio);
    if (!gain) return false;

    while (activeVoices.length >= maxVoices) {
      const oldest = activeVoices[0];
      if (oldest) cleanupVoice(oldest, true);
      else break;
    }

    const voice: ActiveVoiceRecord = { nodes: [], sources: [], remainingSources: 0, cleaned: false };
    const addNode = <T extends CraftAudioNodeLike>(node: T): T => {
      trackNode(node, false);
      voice.nodes.push(node);
      return node;
    };

    const addTone = (
      type: OscillatorType,
      fStart: number,
      fEnd: number,
      dur: number,
      peakGain: number,
      startOffset = 0,
      filterHz?: number,
      sustainFraction?: number,
    ): void => {
      const t0 = now + startOffset;
      const clampedDur = Math.max(0.025, dur);
      const t1 = t0 + clampedDur;
      const osc = addNode(audio.createOscillator());
      const env = addNode(audio.createGain());
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(30, fStart * pitch), t0);
      osc.frequency.exponentialRampToValueAtTime(Math.max(30, fEnd * pitch), t1);

      const peak = Math.max(0.001, peakGain * intensity);
      const attackEnd = t0 + Math.min(0.014, clampedDur * 0.25);
      env.gain.setValueAtTime(0.0001, t0);
      env.gain.exponentialRampToValueAtTime(peak, attackEnd);
      if (
        sustainFraction !== undefined &&
        sustainFraction > 0 &&
        sustainFraction < 1 &&
        clampedDur >= 0.12
      ) {
        const bodyEnd = Math.max(attackEnd + 0.02, t0 + clampedDur * 0.72);
        env.gain.exponentialRampToValueAtTime(Math.max(0.001, peak * sustainFraction), bodyEnd);
      }
      env.gain.exponentialRampToValueAtTime(0.0001, t1);

      if (filterHz !== undefined) {
        const flt = addNode(audio.createBiquadFilter());
        flt.type = "lowpass";
        flt.frequency.setValueAtTime(filterHz, t0);
        flt.Q.setValueAtTime(1.2, t0);
        osc.connect(flt);
        flt.connect(env);
      } else {
        osc.connect(env);
      }
      env.connect(gain);
      bindSourceEnded(voice, osc);
      osc.start(t0);
      osc.stop(t1 + 0.005);
    };

    const addNoise = (
      filterType: BiquadFilterType,
      fStart: number,
      fEnd: number,
      q: number,
      dur: number,
      peakGain: number,
      startOffset = 0,
    ): void => {
      if (!noiseBuffer) return;
      const t0 = now + startOffset;
      const t1 = t0 + Math.max(0.025, dur);
      const src = addNode(audio.createBufferSource());
      const flt = addNode(audio.createBiquadFilter());
      const env = addNode(audio.createGain());
      src.buffer = noiseBuffer;
      flt.type = filterType;
      flt.frequency.setValueAtTime(Math.max(60, fStart * pitch), t0);
      flt.frequency.exponentialRampToValueAtTime(Math.max(60, fEnd * pitch), t1);
      flt.Q.setValueAtTime(q, t0);

      env.gain.setValueAtTime(0.0001, t0);
      env.gain.exponentialRampToValueAtTime(Math.max(0.001, peakGain * intensity), t0 + Math.min(0.018, dur * 0.25));
      env.gain.exponentialRampToValueAtTime(0.0001, t1);

      src.connect(flt);
      flt.connect(env);
      env.connect(gain);
      bindSourceEnded(voice, src);
      src.start(t0);
      src.stop(t1 + 0.005);
    };

    try {
      switch (cue) {
        case "drift_start":
          addNoise("bandpass", 920, 1680, 2.4, 0.24, 0.24);
          addTone("sawtooth", 145, 225, 0.18, 0.09, 0, 720);
          break;
        case "boost_burst":
          addTone("triangle", 220, 680, 0.34, 0.22);
          addTone("sawtooth", 330, 880, 0.28, 0.12, 0.02, 1800);
          addNoise("highpass", 1200, 3200, 1.0, 0.26, 0.16);
          break;
        case "collision_thud":
          addTone("sine", 148, 42, 0.24, 0.36);
          addNoise("lowpass", 640, 140, 0.9, 0.16, 0.28);
          break;
        case "clay_sculpt_tick":
          addTone("triangle", 410, 290, 0.12, 0.2, 0, 1100, 0.38);
          addNoise("bandpass", 680, 520, 2.2, 0.12, 0.14);
          break;
        case "gear_lock_click":
          // Tactile brass ratchet click + warm resonant mechanical spring & clockwork chime body (~420ms)
          // Keeps clean audible headroom across slow 80-250ms software WebGL (SwiftShader) frames.
          addTone("triangle", 1680, 1120, 0.075, 0.24, 0, 2800);
          addTone("triangle", 587.33, 554.37, 0.42, 0.4, 0.008, 2200, 0.66);
          addTone("sine", 880, 868, 0.405, 0.26, 0.016, undefined, 0.62);
          addTone("sine", 2349.32, 2217.46, 0.26, 0.14, 0.01, undefined, 0.46);
          break;
        case "puzzle_solve_chime":
          // Warm brass music-box / mantel-clock victory arpeggio (~720ms)
          addTone("triangle", 523.25, 523.25, 0.42, 0.28, 0.0, 2800, 0.5);
          addTone("sine", 659.25, 659.25, 0.44, 0.22, 0.07, undefined, 0.5);
          addTone("sine", 783.99, 783.99, 0.48, 0.25, 0.14, undefined, 0.48);
          addTone("triangle", 1046.5, 1046.5, 0.52, 0.22, 0.2, 4200, 0.46);
          break;
        case "error_jam_buzz":
          // Mechanical detent bind / brass tooth jam warning (~320ms)
          addTone("sawtooth", 185, 134, 0.3, 0.28, 0, 760, 0.48);
          addTone("triangle", 262, 198, 0.28, 0.22, 0.015, 720, 0.46);
          break;
      }
    } catch {
      cleanupVoice(voice, true);
      return false;
    }

    activeVoices.push(voice);
    return true;
  };

  return {
    unlock() {
      if (disposed || resumePending) return;
      try {
        if (!ctx) {
          const Context = getAudioContextConstructor();
          ctx = options.audioContextFactory ? options.audioContextFactory() : Context ? new Context() : null;
        }
        if (ctx && ctx.state !== "running" && ctx.state !== "closed") {
          resumePending = true;
          void ctx.resume().catch(() => {}).finally(() => { resumePending = false; });
        }
      } catch {
        resumePending = false;
      }
    },
    setMuted(nextMuted: boolean) {
      muted = Boolean(nextMuted);
      if (masterGain) {
        masterGain.gain.value = muted ? 0 : masterVolume;
      }
    },
    setVolume(volume: number) {
      if (!Number.isFinite(volume)) return;
      masterVolume = clamp(volume, 0, 1.5);
      if (masterGain && !muted) {
        masterGain.gain.value = masterVolume;
      }
    },
    playCue,
    reset(seed?: number) {
      rng = createSeededRng(seed ?? initialSeed);
      lastPlayedAt.clear();
      for (const voice of [...activeVoices]) {
        cleanupVoice(voice, true);
      }
      cueCount = 0;
      lastCue = null;
    },
    getStats(): CraftAudioSynthStats {
      return {
        available: !disposed && Boolean(ctx ? ctx.state !== "closed" : options.audioContextFactory || getAudioContextConstructor()),
        unlocked: ctx?.state === "running",
        muted,
        cueCount,
        activeVoiceCount: activeVoices.length,
        activeNodeCount: activeNodes.size + busNodes.size,
        createdNodeCount,
        disconnectedNodeCount,
        lastCue,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const voice of [...activeVoices]) {
        cleanupVoice(voice, true);
      }
      for (const node of [...activeNodes]) {
        releaseNode(node, false);
      }
      for (const node of [...busNodes]) {
        releaseNode(node, true);
      }
      masterGain = null;
      noiseBuffer = null;
      lastPlayedAt.clear();
      if (ctx && ownsContext) {
        try {
          void ctx.close().catch(() => {});
        } catch {
          // The owned context may already be closed.
        }
      }
      ctx = null;
    },
  };
}

interface MicroParticleSlot {
  active: boolean;
  age: number;
  life: number;
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  size: number;
  color: THREE.Color;
}

export interface CraftJuiceControllerOptions {
  readonly recipe?: BoundArtRecipe | BoundArtRecipeFamilyId;
  readonly scene?: THREE.Scene;
  readonly contactBus?: ContactBus;
  readonly effectsBus?: RuntimeEffectsBus;
  readonly session?: Pick<RuntimeSession, "effects">;
  readonly cameraStager?: CraftCameraStagerHandle;
  readonly seed?: number;
  readonly maxParticles?: number;
  readonly reducedMotion?: boolean;
  readonly intensity?: number;
  readonly audioContext?: CraftAudioContextLike;
  readonly audioContextFactory?: () => CraftAudioContextLike | null;
}

export interface CraftJuiceFrameStep {
  readonly simDt: number;
  readonly vfxDt: number;
  readonly frozen: boolean;
  readonly hitstopRemainingSec: number;
  readonly shakeOffset: readonly [number, number, number];
}

export interface CraftJuiceControllerStats {
  readonly cueCount: number;
  readonly lastCue: CraftJuiceCueId | null;
  readonly trauma: number;
  readonly hitstopRemainingSec: number;
  readonly activeParticles: number;
  readonly totalParticlesSpawned: number;
  readonly audio: CraftAudioSynthStats;
}

export interface CraftJuiceControllerHandle {
  readonly synth: CraftAudioSynthHandle;
  readonly particleMesh: THREE.InstancedMesh | null;
  unlockAudio(): void;
  setMuted(muted: boolean): void;
  setIntensity(scale: number): void;
  setReducedMotion(reduced: boolean): void;
  setRecipe(recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId): void;
  triggerCue(
    cue: CraftJuiceCueId,
    opts?: {
      readonly intensity?: number;
      readonly position?: readonly [number, number, number];
      readonly pitchScale?: number;
    },
  ): void;
  handleSimulationEvent(event: RuntimeSimulationEvent): CraftJuiceCueId | null;
  handleContactEvent(event: ContactEvent): CraftJuiceCueId | null;
  consumeFrameDt(rawDt: number): CraftJuiceFrameStep;
  update(dt: number): CraftJuiceFrameStep;
  reset(seed?: number): void;
  getStats(): CraftJuiceControllerStats;
  dispose(): void;
}

/**
 * Unified event-driven indie-game juice layer combining:
 * - Zero-external-file procedural Web Audio synth (`createCraftAudioSynth`) with leak-free node cleanup
 * - Pooled 3D micro-particle burst emitter matched to `ArtRecipe.palette`
 * - Deterministic camera micro-shake trauma & selective combat/impact Hitstop (freeze-frame)
 * - Direct subscription to `ContactBus` and `RuntimeSession.effects`
 */
export function createCraftJuiceController(options: CraftJuiceControllerOptions = {}): CraftJuiceControllerHandle {
  const initialSeed = options.seed ?? 9021;
  let rng = createSeededRng(initialSeed);
  let recipe: BoundArtRecipe =
    options.recipe === undefined
      ? RUNTIME_ART_RECIPE_BINDINGS["sunlit-craft-ceramic"]
      : typeof options.recipe === "string"
        ? RUNTIME_ART_RECIPE_BINDINGS[options.recipe]
        : options.recipe;

  let intensityScale = clamp(finiteOr(options.intensity, 1.0), 0, 2.0);
  let reducedMotion = Boolean(options.reducedMotion);
  let trauma = 0;
  let hitstopRemainingSec = 0;
  let elapsedSec = 0;
  let totalParticlesSpawned = 0;
  let disposed = false;

  const synth = createCraftAudioSynth({
    seed: initialSeed ^ 0x2419,
    ...(options.audioContext ? { audioContext: options.audioContext } : {}),
    ...(options.audioContextFactory ? { audioContextFactory: options.audioContextFactory } : {}),
  });

  const maxParticles = clamp(Math.floor(finiteOr(options.maxParticles, 96)), 16, 512);
  const slots: MicroParticleSlot[] = Array.from({ length: maxParticles }, () => ({
    active: false,
    age: 0,
    life: 0.4,
    px: 0,
    py: 0,
    pz: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    size: 0.14,
    color: new THREE.Color(0xffffff),
  }));
  let cursor = 0;
  let activeParticleCount = 0;

  let particleGeo: THREE.BufferGeometry | null = null;
  let particleMat: THREE.MeshBasicMaterial | null = null;
  let particleMesh: THREE.InstancedMesh | null = null;
  const dummy = new THREE.Object3D();

  if (options.scene) {
    particleGeo = new THREE.OctahedronGeometry(0.11, 0);
    particleMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
    });
    particleMesh = new THREE.InstancedMesh(particleGeo, particleMat, maxParticles);
    particleMesh.name = "PressMakeCraftJuiceParticles";
    particleMesh.userData.pressmakeRole = "vfx";
    particleMesh.frustumCulled = false;
    particleMesh.count = 0;
    options.scene.add(particleMesh);
  }

  const syncParticles = (): void => {
    let visible = 0;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i]!;
      if (!s.active) continue;
      if (particleMesh) {
        const lifeT = clamp(1 - s.age / Math.max(0.01, s.life), 0, 1);
        const sc = Math.max(0.01, s.size * lifeT);
        dummy.position.set(s.px, s.py, s.pz);
        dummy.rotation.set(s.age * 7, s.age * 5, 0);
        dummy.scale.set(sc, sc, sc);
        dummy.updateMatrix();
        particleMesh.setMatrixAt(visible, dummy.matrix);
        particleMesh.setColorAt(visible, s.color);
      }
      visible += 1;
    }
    activeParticleCount = visible;
    if (particleMesh) {
      particleMesh.count = visible;
      particleMesh.instanceMatrix.needsUpdate = true;
      if (particleMesh.instanceColor) particleMesh.instanceColor.needsUpdate = true;
    }
  };

  const spawnBurst = (
    preset: CraftJuicePreset,
    position: readonly [number, number, number],
    cueIntensity: number,
  ): void => {
    if (intensityScale <= 0.01) return;
    const count = Math.max(
      1,
      Math.round(preset.particleCount * intensityScale * cueIntensity * (reducedMotion ? 0.35 : 1)),
    );
    const hex = recipe.palette[preset.colorSlot];
    const tint = new THREE.Color(hex);
    for (let i = 0; i < count; i++) {
      const s = slots[cursor]!;
      cursor = (cursor + 1) % maxParticles;
      const angle = (i / count) * Math.PI * 2 + (rng() - 0.5) * 0.5;
      const speed = (0.45 + rng() * 0.85) * preset.particleSpread;
      s.active = true;
      s.age = 0;
      s.life = preset.particleLifeSec * (0.75 + rng() * 0.5);
      s.px = position[0] + (rng() - 0.5) * 0.25;
      s.py = position[1] + 0.1 + rng() * 0.2;
      s.pz = position[2] + (rng() - 0.5) * 0.25;
      s.vx = Math.cos(angle) * speed;
      s.vy = 1.4 + rng() * preset.particleSpread * 0.75;
      s.vz = Math.sin(angle) * speed;
      s.size = (0.75 + rng() * 0.65) * clamp(0.6 + intensityScale * 0.4, 0.4, 1.5);
      s.color.copy(tint);
      totalParticlesSpawned += 1;
    }
    syncParticles();
  };

  const triggerCue: CraftJuiceControllerHandle["triggerCue"] = (cue, opts) => {
    if (disposed || !Object.hasOwn(CRAFT_JUICE_PRESETS, cue)) return;
    const preset = CRAFT_JUICE_PRESETS[cue];
    const cueIntensity = clamp(finiteOr(opts?.intensity, 1.0), 0.05, 1.5);
    const effective = cueIntensity * intensityScale;

    synth.playCue(cue, {
      intensity: effective,
      ...(opts?.pitchScale !== undefined ? { pitchScale: opts.pitchScale } : {}),
    });

    if (effective > 0.01) {
      if (!reducedMotion && preset.trauma > 0) {
        const deltaTrauma = preset.trauma * Math.min(1.25, effective);
        trauma = clamp(trauma + deltaTrauma, 0, 1);
        options.cameraStager?.addTrauma(deltaTrauma);
      }
      if (preset.hitstopSec > 0) {
        const nextStop = preset.hitstopSec * Math.min(1.15, 0.7 + cueIntensity * 0.3);
        hitstopRemainingSec = Math.max(hitstopRemainingSec, Math.min(0.12, nextStop));
      }
      spawnBurst(preset, opts?.position ?? [0, 0.4, 0], cueIntensity);
    }
  };

  const handleSimulationEvent = (event: RuntimeSimulationEvent): CraftJuiceCueId | null => {
    if (disposed) return null;
    const cue = resolveJuiceCueFromEvent(event.kind);
    if (!cue) return null;
    const posRaw = event.payload?.position;
    const pos: readonly [number, number, number] =
      Array.isArray(posRaw) && posRaw.length === 3 && posRaw.every((v) => typeof v === "number" && Number.isFinite(v))
        ? [posRaw[0] as number, posRaw[1] as number, posRaw[2] as number]
        : [0, 0.4, 0];
    triggerCue(cue, {
      intensity: event.intensity ?? 1.0,
      position: pos,
    });
    return cue;
  };

  const handleContactEvent = (event: ContactEvent): CraftJuiceCueId | null => {
    if (disposed) return null;
    const cue = resolveJuiceCueFromEvent(event.kind);
    if (!cue) return null;
    triggerCue(cue, {
      intensity: event.intensity,
      position: event.position,
    });
    return cue;
  };

  const unsubContact = options.contactBus?.subscribe((ev) => {
    handleContactEvent(ev);
  });
  const effectsTarget = options.effectsBus ?? options.session?.effects;
  const unsubEffects = effectsTarget?.subscribe((ev) => {
    handleSimulationEvent(ev);
  });

  const advance = (rawDt: number): CraftJuiceFrameStep => {
    const dt = clamp(Number.isFinite(rawDt) ? rawDt : 0, 0, 0.1);
    elapsedSec += dt;

    let frozen = false;
    let simDt = dt;
    if (hitstopRemainingSec > 0) {
      frozen = true;
      hitstopRemainingSec = Math.max(0, hitstopRemainingSec - dt);
      simDt = 0;
    }

    trauma = Math.max(0, trauma - dt * 1.65);
    const shakePower = reducedMotion ? 0 : trauma * trauma;
    const shakeOffset: readonly [number, number, number] =
      shakePower > 1e-5
        ? [
            Number((Math.sin(elapsedSec * 51.3) * shakePower * 0.24).toFixed(5)),
            Number((Math.cos(elapsedSec * 59.1) * shakePower * 0.18).toFixed(5)),
            Number((Math.sin(elapsedSec * 41.7) * shakePower * 0.025).toFixed(5)),
          ]
        : [0, 0, 0];

    if (activeParticleCount > 0 && dt > 0) {
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i]!;
        if (!s.active) continue;
        s.age += dt;
        if (s.age >= s.life) {
          s.active = false;
          continue;
        }
        s.vy -= 9.2 * dt;
        s.px += s.vx * dt;
        s.py += s.vy * dt;
        s.pz += s.vz * dt;
      }
      syncParticles();
    }

    return {
      simDt,
      vfxDt: dt,
      frozen,
      hitstopRemainingSec: Number(hitstopRemainingSec.toFixed(5)),
      shakeOffset,
    };
  };

  return {
    synth,
    particleMesh,
    unlockAudio() {
      synth.unlock();
    },
    setMuted(muted: boolean) {
      synth.setMuted(muted);
    },
    setIntensity(scale: number) {
      if (!Number.isFinite(scale)) return;
      intensityScale = clamp(scale, 0, 2.0);
    },
    setReducedMotion(reduced: boolean) {
      reducedMotion = Boolean(reduced);
      if (reducedMotion) trauma = 0;
    },
    setRecipe(nextRecipeOrFamily) {
      recipe =
        typeof nextRecipeOrFamily === "string"
          ? RUNTIME_ART_RECIPE_BINDINGS[nextRecipeOrFamily]
          : nextRecipeOrFamily;
    },
    triggerCue,
    handleSimulationEvent,
    handleContactEvent,
    consumeFrameDt: advance,
    update: advance,
    reset(seed?: number) {
      rng = createSeededRng(seed ?? initialSeed);
      trauma = 0;
      hitstopRemainingSec = 0;
      elapsedSec = 0;
      cursor = 0;
      totalParticlesSpawned = 0;
      for (const s of slots) s.active = false;
      syncParticles();
      synth.reset(seed !== undefined ? seed ^ 0x2419 : undefined);
    },
    getStats(): CraftJuiceControllerStats {
      const audio = synth.getStats();
      return {
        cueCount: audio.cueCount,
        lastCue: audio.lastCue,
        trauma: Number(trauma.toFixed(4)),
        hitstopRemainingSec: Number(hitstopRemainingSec.toFixed(5)),
        activeParticles: activeParticleCount,
        totalParticlesSpawned,
        audio,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubContact?.();
      unsubEffects?.();
      synth.dispose();
      if (particleMesh) {
        particleMesh.removeFromParent();
        particleMesh.dispose();
      }
      particleGeo?.dispose();
      particleMat?.dispose();
      activeParticleCount = 0;
    },
  };
}
