import {
  createAudioDirector,
  type AudioBufferLike,
  type AudioBusId,
  type AudioContextLike,
  type AudioDirector,
  type AudioMetrics,
} from "@pressmake/game-sdk";
import type { SimEvent } from "./sim.js";

const COIN_SCALE = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5, 1174.66, 1318.51];

function synthArpeggioBuffer(
  ctx: AudioContext,
  notes: readonly number[],
  noteSec: number,
  wave: "square" | "triangle",
  gain = 0.58,
): AudioBufferLike {
  const sr = Math.max(8000, ctx.sampleRate || 44100);
  const totalSec = notes.length * noteSec + 0.08;
  const len = Math.max(1, Math.floor(sr * totalSec));
  const buf = ctx.createBuffer(1, len, sr);
  const data = buf.getChannelData(0);
  for (let n = 0; n < notes.length; n++) {
    const startIdx = Math.floor(n * noteSec * sr);
    const segLen = Math.floor((noteSec + 0.07) * sr);
    const freq = notes[n]!;
    for (let i = 0; i < segLen && startIdx + i < len; i++) {
      const t = i / sr;
      const env = Math.min(1, t / 0.005) * Math.pow(1 - i / segLen, 1.5);
      const sample =
        wave === "square"
          ? (Math.sin(2 * Math.PI * freq * t) >= 0 ? 0.5 : -0.5) + Math.sin(2 * Math.PI * freq * 2 * t) * 0.2
          : (1 - 4 * Math.abs(Math.round((freq * t) % 1 - 0.25) - ((freq * t) % 1 - 0.25))) * 0.75 +
            Math.sin(2 * Math.PI * freq * 2 * t) * 0.25;
      data[startIdx + i] = Math.max(-0.95, Math.min(0.95, data[startIdx + i]! + sample * env * gain));
    }
  }
  return buf as unknown as AudioBufferLike;
}

function synthSweepPool(
  ctx: AudioContext,
  specs: readonly { f0: number; f1: number; dur: number; wave: "square" | "triangle" | "sawtooth" | "noise" | "dash" | "crystal"; gain?: number }[],
): AudioBufferLike[] {
  const sr = Math.max(8000, ctx.sampleRate || 44100);
  return specs.map((spec, variantIdx) => {
    const len = Math.max(1, Math.floor(sr * spec.dur));
    const buf = ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);
    let seed = (variantIdx + 29) * 0x85ebca6b;
    let phase = 0;
    const gain = spec.gain ?? 0.62;
    for (let i = 0; i < len; i++) {
      const u = i / len;
      const t = i / sr;
      const env = Math.min(1, t / 0.004) * Math.pow(1 - u, 1.65);
      const freq = spec.f0 + (spec.f1 - spec.f0) * u;
      phase += freq / sr;
      let sample = 0;
      if (spec.wave === "noise") {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const n = (seed / 4294967296) * 2 - 1;
        sample = n * 0.55 + Math.sin(2 * Math.PI * phase) * 0.45;
      } else if (spec.wave === "dash") {
        // Cyber sonic boom: tight punchy sub-drop + filtered whoosh noise + neon ping
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const n = (seed / 4294967296) * 2 - 1;
        const sub = Math.sin(2 * Math.PI * phase) * Math.pow(1 - u, 1.1);
        const ping = Math.sin(2 * Math.PI * (880 + 440 * (1 - u)) * t) * Math.pow(1 - u, 2.8) * 0.25;
        sample = sub * 0.55 + n * 0.35 + ping;
      } else if (spec.wave === "crystal") {
        // Shimmering crystalline FM resonance chime
        const mod = Math.sin(2 * Math.PI * freq * 2.5 * t) * 1.4 * (1 - u);
        sample = Math.sin(2 * Math.PI * freq * t + mod) * 0.6 + Math.sin(2 * Math.PI * freq * 1.5 * t) * 0.35;
      } else if (spec.wave === "square") {
        const frac = phase % 1;
        sample = frac < 0.35 ? 0.6 : -0.6;
      } else if (spec.wave === "sawtooth") {
        sample = (phase % 1) * 2 - 1;
      } else {
        const frac = phase % 1;
        sample = 1 - 4 * Math.abs(Math.round(frac - 0.25) - (frac - 0.25));
      }
      data[i] = sample * env * gain;
    }
    return buf as unknown as AudioBufferLike;
  });
}

export interface DashAudioOptions {
  director?: AudioDirector;
}

export class DashAudio {
  private readonly director: AudioDirector;
  private rawCtx: AudioContext | null = null;
  private poolsRegistered = false;
  private unlockAttempted: boolean;
  private chimeIdx = 0;

  constructor(options: DashAudioOptions = {}) {
    if (options.director) {
      this.director = options.director;
      this.unlockAttempted = true;
    } else {
      this.unlockAttempted = false;
      this.director = createAudioDirector({
        createContext: () => {
          if (typeof AudioContext === "undefined") return null;
          this.rawCtx = new AudioContext();
          return this.rawCtx as unknown as AudioContextLike;
        },
        busDb: { music: -18, sfx: -10, ui: -12, voice: -6 },
        limiterThresholdDb: -3,
      });
    }
  }

  unlock(): Promise<boolean> {
    this.unlockAttempted = true;
    const res = this.director.unlock();
    this.ensurePools();
    return res;
  }

  suspendAll(): void {
    this.chimeIdx = 0;
    this.director.stopAll();
  }

  setMuted(muted: boolean): void {
    this.director.setMuted(muted);
  }

  isMuted(): boolean {
    return this.director.isMuted();
  }

  setBusVolume(bus: AudioBusId, db: number): void {
    this.director.setBusVolume(bus, db);
  }

  getAudioMetrics(): AudioMetrics {
    return this.director.getAudioMetrics();
  }

  getDirector(): AudioDirector {
    return this.director;
  }

  private ensurePools(): void {
    if (this.poolsRegistered || !this.rawCtx || typeof this.rawCtx.createBuffer !== "function") {
      return;
    }
    try {
      this.director.registerBuffer(
        "objective_hit",
        synthSweepPool(this.rawCtx, [
          { f0: 587.33, f1: 880, dur: 0.13, wave: "square", gain: 0.56 },
          { f0: 659.25, f1: 987.77, dur: 0.13, wave: "square", gain: 0.56 },
        ]),
        { bus: "sfx", gainDb: 1.0, pitchJitter: 0.15 },
      );
      this.director.registerBuffer(
        "jump",
        synthSweepPool(this.rawCtx, [
          { f0: 250, f1: 560, dur: 0.12, wave: "triangle", gain: 0.65 },
          { f0: 270, f1: 600, dur: 0.12, wave: "triangle", gain: 0.65 },
        ]),
        { bus: "sfx", gainDb: 0.8, pitchJitter: 0.35 },
      );
      this.director.registerBuffer(
        "double_jump",
        synthSweepPool(this.rawCtx, [
          { f0: 420, f1: 860, dur: 0.13, wave: "square", gain: 0.48 },
        ]),
        { bus: "sfx", gainDb: 0.4, pitchJitter: 0.25 },
      );
      this.director.registerBuffer(
        "wall_jump",
        synthSweepPool(this.rawCtx, [
          { f0: 320, f1: 720, dur: 0.11, wave: "square", gain: 0.55 },
        ]),
        { bus: "sfx", gainDb: 0.8, pitchJitter: 0.25 },
      );
      this.director.registerBuffer(
        "wall_slide",
        synthSweepPool(this.rawCtx, [
          { f0: 190, f1: 140, dur: 0.055, wave: "noise", gain: 0.24 },
        ]),
        { bus: "sfx", gainDb: -4.5, pitchJitter: 0.4 },
      );
      this.director.registerBuffer(
        "footstep",
        synthSweepPool(this.rawCtx, [
          { f0: 165, f1: 90, dur: 0.035, wave: "noise", gain: 0.26 },
          { f0: 190, f1: 105, dur: 0.035, wave: "noise", gain: 0.24 },
        ]),
        { bus: "sfx", gainDb: -6.0, pitchJitter: 0.55 },
      );
      this.director.registerBuffer(
        "land",
        synthSweepPool(this.rawCtx, [
          { f0: 150, f1: 65, dur: 0.07, wave: "triangle", gain: 0.42 },
        ]),
        { bus: "sfx", gainDb: -2.0, pitchJitter: 0.3 },
      );
      this.director.registerBuffer(
        "dash",
        synthSweepPool(this.rawCtx, [
          { f0: 310, f1: 78, dur: 0.17, wave: "dash", gain: 0.72 },
          { f0: 340, f1: 86, dur: 0.17, wave: "dash", gain: 0.72 },
        ]),
        { bus: "sfx", gainDb: 1.8, pitchJitter: 0.25 },
      );
      this.director.registerBuffer(
        "spring",
        [synthArpeggioBuffer(this.rawCtx, [330, 493.88, 659.25, 987.77], 0.038, "triangle", 0.65)],
        { bus: "sfx", gainDb: 1.6, pitchJitter: 0.15 },
      );
      this.director.registerBuffer(
        "crystal",
        synthSweepPool(this.rawCtx, [
          { f0: 784, f1: 1568, dur: 0.24, wave: "crystal", gain: 0.66 },
          { f0: 880, f1: 1760, dur: 0.24, wave: "crystal", gain: 0.66 },
        ]),
        { bus: "sfx", gainDb: 1.6, pitchJitter: 0.1 },
      );
      this.director.registerBuffer(
        "crumble",
        synthSweepPool(this.rawCtx, [
          { f0: 540, f1: 140, dur: 0.14, wave: "noise", gain: 0.45 },
        ]),
        { bus: "sfx", gainDb: -0.5, pitchJitter: 0.35 },
      );
      this.director.registerBuffer(
        "checkpoint",
        [synthArpeggioBuffer(this.rawCtx, [523.25, 783.99, 1046.5], 0.055, "triangle", 0.55)],
        { bus: "ui", gainDb: 0.6, pitchJitter: 0 },
      );
      this.director.registerBuffer(
        "hazard_hit",
        synthSweepPool(this.rawCtx, [
          { f0: 220, f1: 68, dur: 0.24, wave: "noise", gain: 0.75 },
          { f0: 195, f1: 60, dur: 0.24, wave: "noise", gain: 0.75 },
        ]),
        { bus: "sfx", gainDb: 2.2, pitchJitter: 0.25 },
      );
      this.director.registerBuffer(
        "upgrade_selected",
        [synthArpeggioBuffer(this.rawCtx, [523.25, 659.25, 783.99, 1046.5], 0.06, "triangle", 0.62)],
        { bus: "ui", gainDb: 1.4, pitchJitter: 0 },
      );
      this.director.registerBuffer(
        "run_clear",
        [synthArpeggioBuffer(this.rawCtx, [523.25, 659.25, 783.99, 1046.5, 1318.51], 0.085, "triangle", 0.68)],
        { bus: "music", gainDb: 2.4, pitchJitter: 0 },
      );
      this.director.registerBuffer(
        "run_fail",
        synthSweepPool(this.rawCtx, [
          { f0: 260, f1: 95, dur: 0.32, wave: "sawtooth", gain: 0.6 },
        ]),
        { bus: "sfx", gainDb: 1.2, pitchJitter: 0.1 },
      );
      this.director.registerBuffer(
        "game_start",
        [synthArpeggioBuffer(this.rawCtx, [392, 523.25, 659.25], 0.06, "triangle", 0.52)],
        { bus: "music", gainDb: -1.0, pitchJitter: 0 },
      );
      this.poolsRegistered = true;
    } catch {
      // Fall back cleanly to procedural synth cues if buffer synthesis fails.
    }
  }

  private playKeyOrSynth(
    key: string,
    synthFallback: "confirm" | "collect" | "jump" | "hit" | "explosion",
    volume = 0.65,
    bus: AudioBusId = "sfx",
    playbackRate?: number,
  ): void {
    if (this.director.has(key)) {
      this.director.play(key, { bus, ...(playbackRate ? { playbackRate } : {}) });
    } else {
      this.director.playSynthCue(synthFallback, volume, { bus });
    }
  }

  playEvent(ev: SimEvent): void {
    if (!this.unlockAttempted) return;
    this.ensurePools();

    // Fine-grained cue dispatch first
    if (ev.cue) {
      switch (ev.cue) {
        case "footstep":
          if (this.director.has("footstep")) this.director.play("footstep", { bus: "sfx" });
          return;
        case "land":
          if (this.director.has("land")) this.director.play("land", { bus: "sfx" });
          return;
        case "wall_slide":
          if (this.director.has("wall_slide")) this.director.play("wall_slide", { bus: "sfx" });
          return;
        case "jump":
          this.playKeyOrSynth("jump", "jump", 0.62, "sfx");
          return;
        case "double_jump":
          this.playKeyOrSynth("double_jump", "jump", 0.68, "sfx");
          return;
        case "wall_jump":
          this.playKeyOrSynth("wall_jump", "jump", 0.68, "sfx");
          return;
        case "dash":
          this.playKeyOrSynth("dash", "jump", 0.78, "sfx");
          return;
        case "spring":
          this.playKeyOrSynth("spring", "jump", 0.82, "sfx");
          return;
        case "crystal":
          this.playKeyOrSynth("crystal", "collect", 0.85, "sfx");
          return;
        case "crumble":
          this.playKeyOrSynth("crumble", "hit", 0.55, "sfx");
          return;
        case "checkpoint":
          this.playKeyOrSynth("checkpoint", "confirm", 0.72, "ui");
          return;
        case "coin": {
          const hz = COIN_SCALE[this.chimeIdx % COIN_SCALE.length]!;
          this.chimeIdx += 1;
          this.playKeyOrSynth("objective_hit", "collect", 0.72, "sfx", hz / 659.25);
          return;
        }
        default:
          break;
      }
    }

    switch (ev.event) {
      case "game_start":
      case "game_restart":
        this.chimeIdx = 0;
        this.playKeyOrSynth("game_start", "confirm", 0.45, "music");
        break;
      case "objective_hit": {
        const hz = COIN_SCALE[this.chimeIdx % COIN_SCALE.length]!;
        this.chimeIdx += 1;
        this.playKeyOrSynth("objective_hit", "collect", 0.72, "sfx", hz / 659.25);
        break;
      }
      case "boost":
        this.playKeyOrSynth("jump", "jump", 0.65, "sfx");
        break;
      case "upgrade_selected":
        this.director.duckMusic(6, 0.16, 0.28);
        this.playKeyOrSynth("upgrade_selected", "confirm", 0.85, "ui");
        break;
      case "hazard_hit":
        this.chimeIdx = 0;
        this.director.duckMusic(10, 0.22, 0.38);
        this.playKeyOrSynth("hazard_hit", "hit", 0.9, "sfx");
        break;
      case "run_clear":
        this.director.duckMusic(8, 0.3, 0.45);
        this.playKeyOrSynth("run_clear", "confirm", 1.0, "music");
        break;
      case "run_fail":
        this.chimeIdx = 0;
        this.director.duckMusic(10, 0.28, 0.42);
        this.playKeyOrSynth("run_fail", "explosion", 0.85, "sfx");
        break;
      default:
        break;
    }
  }
}

export { DashAudio as PixelDashAudio };
