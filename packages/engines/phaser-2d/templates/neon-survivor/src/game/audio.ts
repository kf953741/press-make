import {
  createAudioDirector,
  type AudioBufferLike,
  type AudioBusId,
  type AudioContextLike,
  type AudioDirector,
  type AudioMetrics,
} from "@pressmake/game-sdk";
import { synthesizeCombatFeel2DBuffers } from "@pressmake/engine-phaser-2d/combat-feel";
import type { SimEvent } from "./sim.js";

const KILL_PITCH_SCALE = [0.96, 1.0, 1.05, 1.12, 1.18, 1.24, 1.32];

function synthTonePool(
  ctx: AudioContext,
  freqs: readonly number[],
  durationSec: number,
  wave: "sine" | "triangle" | "sawtooth" | "noise",
): AudioBufferLike[] {
  const sr = Math.max(8000, ctx.sampleRate || 44100);
  const len = Math.max(1, Math.floor(sr * durationSec));
  return freqs.map((baseFreq, variantIdx) => {
    const buf = ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);
    let seed = (variantIdx + 1) * 0x9e3779b9;
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const env = Math.min(1, t / 0.008) * Math.pow(1 - i / len, 1.85);
      let sample = 0;
      if (wave === "noise") {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const n = (seed / 4294967296) * 2 - 1;
        const sweep = baseFreq * (1 - 0.65 * (i / len));
        sample = n * 0.55 + Math.sin(2 * Math.PI * sweep * t) * 0.45;
      } else if (wave === "sawtooth") {
        const sweep = baseFreq * (1 - 0.55 * (i / len));
        const phase = (sweep * t) % 1;
        sample = (phase * 2 - 1) * 0.65 + Math.sin(2 * Math.PI * (sweep * 0.5) * t) * 0.35;
      } else if (wave === "triangle") {
        const phase = (baseFreq * t) % 1;
        sample = 1 - 4 * Math.abs(Math.round(phase - 0.25) - (phase - 0.25));
      } else {
        const sweep = baseFreq * (1 + 0.8 * (i / len));
        sample = Math.sin(2 * Math.PI * sweep * t);
      }
      data[i] = sample * env * 0.72;
    }
    return buf as unknown as AudioBufferLike;
  });
}

export interface NeonAudioOptions {
  director?: AudioDirector;
}

export class NeonAudio {
  private readonly director: AudioDirector;
  private readonly ownDirector: boolean;
  private rawCtx: AudioContext | null = null;
  private poolsRegistered = false;
  private unlockAttempted: boolean;
  private disposed = false;
  private step = 0;
  private killsInRun = 0;

  constructor(options: NeonAudioOptions = {}) {
    this.ownDirector = !options.director;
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
    if (this.disposed) return Promise.resolve(false);
    this.unlockAttempted = true;
    const res = this.director.unlock();
    this.ensurePools();
    return res;
  }

  suspendAll(): void {
    this.step = 0;
    this.killsInRun = 0;
    this.director.stopAll();
  }

  setMuted(muted: boolean): void {
    this.director.setMuted(muted);
    if (muted) this.director.stopAll();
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
        "first_kill",
        synthesizeCombatFeel2DBuffers<AudioBufferLike>(this.rawCtx, "first_kill"),
        { bus: "sfx", gainDb: 2.5, pitchJitter: 0.15 },
      );
      this.director.registerBuffer(
        "objective_hit",
        synthesizeCombatFeel2DBuffers<AudioBufferLike>(this.rawCtx, "enemy_kill"),
        { bus: "sfx", gainDb: 1.5, pitchJitter: 0.4 },
      );
      this.director.registerBuffer(
        "boost",
        synthTonePool(this.rawCtx, [270, 295, 320], 0.16, "sine"),
        { bus: "sfx", gainDb: 1.0, pitchJitter: 0.4 },
      );
      this.director.registerBuffer(
        "hazard_hit",
        synthesizeCombatFeel2DBuffers<AudioBufferLike>(this.rawCtx, "player_hit"),
        { bus: "sfx", gainDb: 3.0, pitchJitter: 0.2 },
      );
      this.director.registerBuffer(
        "upgrade_selected",
        synthTonePool(this.rawCtx, [523.25, 587.33, 659.25], 0.24, "triangle"),
        { bus: "ui", gainDb: 1.5, pitchJitter: 0.2 },
      );
      this.director.registerBuffer(
        "run_clear",
        synthTonePool(this.rawCtx, [523.25, 659.25], 0.36, "triangle"),
        { bus: "music", gainDb: 2.0, pitchJitter: 0 },
      );
      this.director.registerBuffer(
        "run_fail",
        synthTonePool(this.rawCtx, [220, 196], 0.32, "sawtooth"),
        { bus: "sfx", gainDb: 1.5, pitchJitter: 0.15 },
      );
      this.director.registerBuffer(
        "game_start",
        synthTonePool(this.rawCtx, [440, 523.25], 0.22, "triangle"),
        { bus: "music", gainDb: -1.5, pitchJitter: 0 },
      );
      this.poolsRegistered = true;
    } catch {
      // Fall back cleanly to procedural synth cues if buffer synthesis fails.
    }
  }

  playEvent(ev: SimEvent): void {
    if (this.disposed || !this.unlockAttempted || this.isMuted()) return;
    this.ensurePools();
    switch (ev.event) {
      case "game_start":
      case "game_restart":
        this.step = 0;
        this.killsInRun = 0;
        if (ev.event === "game_start") {
          if (this.director.has("game_start")) {
            this.director.play("game_start", { bus: "music" });
          } else {
            this.director.playSynthCue("confirm", 0.45, { bus: "music" });
          }
        }
        break;
      case "objective_hit": {
        this.killsInRun += 1;
        const isFirstKill = this.killsInRun === 1;
        if (isFirstKill && this.director.has("first_kill")) {
          this.director.play("first_kill", { playbackRate: 1.0 });
        } else if (this.director.has("objective_hit")) {
          const rate = KILL_PITCH_SCALE[this.step % KILL_PITCH_SCALE.length]!;
          this.step += 1;
          this.director.play("objective_hit", { playbackRate: rate });
        } else {
          this.director.playSynthCue("collect", isFirstKill ? 0.92 : 0.72, { bus: "sfx" });
        }
        break;
      }
      case "boost":
        if (this.director.has("boost")) {
          this.director.play("boost");
        } else {
          this.director.playSynthCue("whoosh", 0.65, { bus: "sfx" });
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
        this.director.duckMusic(10, 0.2, 0.36);
        if (this.director.has("hazard_hit")) {
          this.director.play("hazard_hit");
        } else {
          this.director.playSynthCue("hit", 0.9, { bus: "sfx" });
        }
        break;
      case "run_clear":
        this.director.duckMusic(8, 0.28, 0.42);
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

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.rawCtx = null;
    if (this.ownDirector) await this.director.dispose();
  }
}
