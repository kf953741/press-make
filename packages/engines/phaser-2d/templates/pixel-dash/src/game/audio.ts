import {
  createAudioDirector,
  type AudioBufferLike,
  type AudioBusId,
  type AudioContextLike,
  type AudioDirector,
  type AudioMetrics,
} from "@pressmake/game-sdk";
import type { SimEvent } from "./sim.js";

const SCALE = [392.0, 440.0, 523.25, 587.33, 659.25, 783.99, 880.0];

function synthDashPool(
  ctx: AudioContext,
  freqs: readonly number[],
  durationSec: number,
  wave: "square" | "triangle" | "sawtooth" | "noise",
): AudioBufferLike[] {
  const sr = Math.max(8000, ctx.sampleRate || 44100);
  const len = Math.max(1, Math.floor(sr * durationSec));
  return freqs.map((baseFreq, variantIdx) => {
    const buf = ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);
    let seed = (variantIdx + 17) * 0x85ebca6b;
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const env = Math.min(1, t / 0.006) * Math.pow(1 - i / len, 1.75);
      let sample = 0;
      if (wave === "noise") {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const n = (seed / 4294967296) * 2 - 1;
        const sweep = baseFreq * (1 - 0.6 * (i / len));
        sample = n * 0.5 + Math.sin(2 * Math.PI * sweep * t) * 0.5;
      } else if (wave === "square") {
        sample = Math.sin(2 * Math.PI * baseFreq * t) >= 0 ? 0.55 : -0.55;
      } else if (wave === "sawtooth") {
        const sweep = baseFreq * (1 - 0.6 * (i / len));
        sample = ((sweep * t) % 1) * 2 - 1;
      } else {
        const sweep = baseFreq * (1 + 0.75 * (i / len));
        const phase = (sweep * t) % 1;
        sample = 1 - 4 * Math.abs(Math.round(phase - 0.25) - (phase - 0.25));
      }
      data[i] = sample * env * 0.68;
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
        synthDashPool(this.rawCtx, [523.25, 587.33, 659.25], 0.14, "square"),
        { bus: "sfx", gainDb: 1.0, pitchJitter: 0.45 },
      );
      this.director.registerBuffer(
        "boost",
        synthDashPool(this.rawCtx, [260, 290, 325], 0.13, "triangle"),
        { bus: "sfx", gainDb: 1.2, pitchJitter: 0.45 },
      );
      this.director.registerBuffer(
        "hazard_hit",
        synthDashPool(this.rawCtx, [195, 175, 210], 0.22, "noise"),
        { bus: "sfx", gainDb: 2.5, pitchJitter: 0.35 },
      );
      this.director.registerBuffer(
        "upgrade_selected",
        synthDashPool(this.rawCtx, [523.25, 659.25, 783.99], 0.22, "triangle"),
        { bus: "ui", gainDb: 1.5, pitchJitter: 0.2 },
      );
      this.director.registerBuffer(
        "run_clear",
        synthDashPool(this.rawCtx, [659.25, 783.99], 0.38, "triangle"),
        { bus: "music", gainDb: 2.0, pitchJitter: 0 },
      );
      this.director.registerBuffer(
        "run_fail",
        synthDashPool(this.rawCtx, [210, 185], 0.3, "sawtooth"),
        { bus: "sfx", gainDb: 1.5, pitchJitter: 0.15 },
      );
      this.director.registerBuffer(
        "game_start",
        synthDashPool(this.rawCtx, [392, 523.25], 0.2, "triangle"),
        { bus: "music", gainDb: -1.5, pitchJitter: 0 },
      );
      this.poolsRegistered = true;
    } catch {
      // Fall back cleanly to procedural synth cues if buffer synthesis fails.
    }
  }

  playEvent(ev: SimEvent): void {
    if (!this.unlockAttempted) return;
    this.ensurePools();
    switch (ev.event) {
      case "game_start":
        if (this.director.has("game_start")) {
          this.director.play("game_start", { bus: "music" });
        } else {
          this.director.playSynthCue("confirm", 0.45, { bus: "music" });
        }
        break;
      case "objective_hit": {
        const hz = SCALE[this.chimeIdx % SCALE.length]!;
        this.chimeIdx += 1;
        if (this.director.has("objective_hit")) {
          this.director.play("objective_hit", { playbackRate: hz / 587.33 });
        } else {
          this.director.playSynthCue("collect", 0.72, { bus: "sfx" });
        }
        break;
      }
      case "boost":
        if (this.director.has("boost")) {
          this.director.play("boost");
        } else {
          this.director.playSynthCue("jump", 0.65, { bus: "sfx" });
        }
        break;
      case "upgrade_selected":
        this.director.duckMusic(6, 0.16, 0.28);
        if (this.director.has("upgrade_selected")) {
          this.director.play("upgrade_selected", { bus: "ui" });
        } else {
          this.director.playSynthCue("confirm", 0.85, { bus: "ui" });
        }
        break;
      case "hazard_hit":
        this.director.duckMusic(10, 0.22, 0.38);
        if (this.director.has("hazard_hit")) {
          this.director.play("hazard_hit");
        } else {
          this.director.playSynthCue("hit", 0.9, { bus: "sfx" });
        }
        break;
      case "run_clear":
        this.director.duckMusic(8, 0.3, 0.45);
        if (this.director.has("run_clear")) {
          this.director.play("run_clear", { bus: "music" });
        } else {
          this.director.playSynthCue("confirm", 1.0, { bus: "music" });
        }
        break;
      case "run_fail":
        this.director.duckMusic(10, 0.28, 0.42);
        if (this.director.has("run_fail")) {
          this.director.play("run_fail");
        } else {
          this.director.playSynthCue("explosion", 0.85, { bus: "sfx" });
        }
        break;
      default:
        break;
    }
  }
}

export { DashAudio as PixelDashAudio };
