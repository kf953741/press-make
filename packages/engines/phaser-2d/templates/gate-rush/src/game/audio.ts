import {
  createAudioDirector,
  type AudioBufferLike,
  type AudioBusId,
  type AudioContextLike,
  type AudioDirector,
  type AudioMetrics,
} from "@pressmake/game-sdk";
import type { SimEvent } from "./sim.js";

// Pentatonic ascending scale for ultra-satisfying gate-charge pitch climb!
const CHARGE_SCALE_RATIOS = [
  1.0,
  1.122,
  1.26,
  1.498,
  1.682,
  2.0,
  2.245,
  2.52,
  2.997,
] as const;

function synthGateBuffer(
  ctx: AudioContext,
  durationSec: number,
  renderSample: (t: number, progress: number, noise: number) => number,
): AudioBufferLike {
  const sr = Math.max(8000, ctx.sampleRate || 44100);
  const len = Math.max(1, Math.floor(sr * durationSec));
  const buf = ctx.createBuffer(1, len, sr);
  const data = buf.getChannelData(0);
  let seed = 0x9e3779b9;
  for (let i = 0; i < len; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = (seed / 4294967296) * 2 - 1;
    const t = i / sr;
    const progress = i / len;
    data[i] = Math.max(-0.95, Math.min(0.95, renderSample(t, progress, noise)));
  }
  return buf as unknown as AudioBufferLike;
}

export interface GateAudioOptions {
  director?: AudioDirector;
}

export class GateAudio {
  private readonly director: AudioDirector;
  private rawCtx: AudioContext | null = null;
  private poolsRegistered = false;
  private unlockAttempted: boolean;
  private lastShotAtMs = 0;
  private lastHitAtMs = 0;
  private lastChargeAtMs = 0;

  constructor(options: GateAudioOptions = {}) {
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
        busDb: { music: -16, sfx: -10, ui: -11, voice: -6 },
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
    this.lastShotAtMs = 0;
    this.lastHitAtMs = 0;
    this.lastChargeAtMs = 0;
    this.director.stopAll();
    try {
      if (this.rawCtx && this.rawCtx.state === "running") {
        void this.rawCtx.suspend().catch(() => {});
      }
    } catch {
      // ignore
    }
  }

  setMuted(muted: boolean): void {
    this.director.setMuted(muted);
  }

  isMuted(): boolean {
    return this.director.isMuted();
  }

  toggleMute(): boolean {
    const next = !this.director.isMuted();
    this.director.setMuted(next);
    return next;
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
    const ctx = this.rawCtx;
    try {
      // Crisp sci-fi pulse shot (tight 58ms laser blip)
      this.director.registerBuffer(
        "shot",
        [
          synthGateBuffer(ctx, 0.058, (t, p, n) => {
            const env = Math.min(1, t / 0.003) * Math.pow(1 - p, 2.2);
            const hz = 1120 * Math.pow(0.28, p);
            return (Math.sin(2 * Math.PI * hz * t) * 0.72 + n * 0.16) * env * 0.42;
          }),
          synthGateBuffer(ctx, 0.058, (t, p, n) => {
            const env = Math.min(1, t / 0.003) * Math.pow(1 - p, 2.1);
            const hz = 1240 * Math.pow(0.26, p);
            return (Math.sin(2 * Math.PI * hz * t) * 0.72 + n * 0.14) * env * 0.4;
          }),
        ],
        { bus: "sfx", gainDb: -4.5, pitchJitter: 0.35 },
      );

      // Gate charge crystal ping (pitched up by chargeStep!)
      this.director.registerBuffer(
        "gate_charge",
        [
          synthGateBuffer(ctx, 0.11, (t, p) => {
            const env = Math.min(1, t / 0.004) * Math.pow(1 - p, 2.0);
            const fundamental = Math.sin(2 * Math.PI * 523.25 * t);
            const harmonic = Math.sin(2 * Math.PI * 1046.5 * t) * 0.45;
            return (fundamental + harmonic) * env * 0.56;
          }),
        ],
        { bus: "sfx", gainDb: -0.5, pitchJitter: 0 },
      );

      // Gate polarity flip (red -> green radiant chord!)
      this.director.registerBuffer(
        "gate_flip",
        [
          synthGateBuffer(ctx, 0.24, (t, p) => {
            const env = Math.min(1, t / 0.008) * Math.pow(1 - p, 1.5);
            const a = Math.sin(2 * Math.PI * 587.33 * t);
            const b = Math.sin(2 * Math.PI * 880 * t) * (t > 0.04 ? 0.85 : 0.25);
            const c = Math.sin(2 * Math.PI * 1174.66 * t) * (t > 0.08 ? 0.7 : 0.1);
            return (a * 0.45 + b * 0.4 + c * 0.35) * env * 0.72;
          }),
        ],
        { bus: "sfx", gainDb: 1.5, pitchJitter: 0 },
      );

      // Positive arithmetic gate buff chord
      this.director.registerBuffer(
        "gate_buff",
        [
          synthGateBuffer(ctx, 0.22, (t, p) => {
            const env = Math.min(1, t / 0.006) * Math.pow(1 - p, 1.55);
            const f1 = Math.sin(2 * Math.PI * 523.25 * t);
            const f2 = Math.sin(2 * Math.PI * 659.25 * t) * (t > 0.03 ? 0.8 : 0.3);
            const f3 = Math.sin(2 * Math.PI * 1046.5 * t) * (t > 0.06 ? 0.75 : 0.15);
            return (f1 * 0.45 + f2 * 0.4 + f3 * 0.35) * env * 0.72;
          }),
        ],
        { bus: "sfx", gainDb: 1.8, pitchJitter: 0.2 },
      );

      // Weapon upgrade futuristic power-up shimmer
      this.director.registerBuffer(
        "weapon_upgrade",
        [
          synthGateBuffer(ctx, 0.34, (t, p) => {
            const env = Math.min(1, t / 0.01) * Math.pow(1 - p, 1.35);
            const sweep = 420 * Math.pow(2.8, p);
            const sparkle = Math.sin(2 * Math.PI * 1567.98 * t) * (p > 0.35 ? 0.4 : 0);
            return (Math.sin(2 * Math.PI * sweep * t) * 0.6 + sparkle) * env * 0.75;
          }),
        ],
        { bus: "ui", gainDb: 2.0, pitchJitter: 0 },
      );

      // Explosive barrel boom (sub-bass punch + crackle)
      this.director.registerBuffer(
        "barrel_explode",
        [
          synthGateBuffer(ctx, 0.36, (t, p, n) => {
            const env = Math.min(1, t / 0.005) * Math.pow(1 - p, 1.45);
            const subHz = 135 * Math.pow(0.24, p);
            const sub = Math.sin(2 * Math.PI * subHz * t) * 0.72;
            const blast = n * Math.pow(1 - p, 1.2) * 0.55;
            return (sub + blast) * env * 0.85;
          }),
        ],
        { bus: "sfx", gainDb: 3.0, pitchJitter: 0.25 },
      );

      // Overdrive volley boost surge
      this.director.registerBuffer(
        "boost",
        [
          synthGateBuffer(ctx, 0.28, (t, p, n) => {
            const env = Math.min(1, t / 0.012) * Math.pow(1 - p, 1.3);
            const hz = 280 * Math.pow(3.1, p);
            return (Math.sin(2 * Math.PI * hz * t) * 0.65 + n * 0.14) * env * 0.72;
          }),
        ],
        { bus: "sfx", gainDb: 1.8, pitchJitter: 0.15 },
      );

      // Squad loss / negative gate warning thud
      this.director.registerBuffer(
        "hazard_hit",
        [
          synthGateBuffer(ctx, 0.22, (t, p, n) => {
            const env = Math.min(1, t / 0.005) * Math.pow(1 - p, 1.7);
            const hz = 180 * Math.pow(0.36, p);
            const saw = ((hz * t) % 1) * 2 - 1;
            return (saw * 0.52 + Math.sin(2 * Math.PI * hz * 0.5 * t) * 0.35 + n * 0.2) * env * 0.75;
          }),
        ],
        { bus: "sfx", gainDb: 2.2, pitchJitter: 0.2 },
      );

      // Boss metallic impact & shield shatter
      this.director.registerBuffer(
        "boss_hit",
        [
          synthGateBuffer(ctx, 0.08, (t, p, n) => {
            const env = Math.min(1, t / 0.003) * Math.pow(1 - p, 2.2);
            return (Math.sin(2 * Math.PI * 240 * t) * 0.55 + Math.sin(2 * Math.PI * 690 * t) * 0.25 + n * 0.2) * env * 0.52;
          }),
        ],
        { bus: "sfx", gainDb: -1.5, pitchJitter: 0.45 },
      );

      this.director.registerBuffer(
        "boss_shield_break",
        [
          synthGateBuffer(ctx, 0.34, (t, p, n) => {
            const env = Math.min(1, t / 0.004) * Math.pow(1 - p, 1.4);
            const chime = Math.sin(2 * Math.PI * (1480 - p * 600) * t) * 0.42;
            const shatter = n * Math.pow(1 - p, 0.9) * 0.48;
            return (chime + shatter) * env * 0.8;
          }),
        ],
        { bus: "sfx", gainDb: 2.5, pitchJitter: 0 },
      );

      // Celebratory 4-note victory fanfare
      this.director.registerBuffer(
        "run_clear",
        [
          synthGateBuffer(ctx, 0.68, (t, p) => {
            const notes = [523.25, 659.25, 783.99, 1046.5];
            const idx = Math.min(3, Math.floor(t / 0.11));
            const localT = t - idx * 0.11;
            const noteEnv = Math.min(1, localT / 0.01) * Math.pow(1 - p, 1.05);
            const hz = notes[idx]!;
            const wave = Math.sin(2 * Math.PI * hz * t) * 0.6 + Math.sin(2 * Math.PI * hz * 2 * t) * 0.25;
            return wave * noteEnv * 0.72;
          }),
        ],
        { bus: "music", gainDb: 2.2, pitchJitter: 0 },
      );

      // Orbital Strike skybeam drop (deep orbital sub-boom + harmonic plasma shimmer)
      this.director.registerBuffer(
        "orbital_strike",
        [
          synthGateBuffer(ctx, 0.56, (t, p, n) => {
            const env = Math.min(1, t / 0.01) * Math.pow(1 - p, 1.25);
            const dropHz = 260 * Math.pow(0.18, p);
            const sub = Math.sin(2 * Math.PI * dropHz * t) * 0.68;
            const beam = Math.sin(2 * Math.PI * (640 - p * 220) * t) * 0.28;
            const roar = n * Math.pow(1 - p, 1.1) * 0.42;
            return (sub + beam + roar) * env * 0.88;
          }),
        ],
        { bus: "sfx", gainDb: 3.2, pitchJitter: 0.08 },
      );

      // Aegis Surge emerald shield barrier chime
      this.director.registerBuffer(
        "aegis_surge",
        [
          synthGateBuffer(ctx, 0.36, (t, p) => {
            const env = Math.min(1, t / 0.012) * Math.pow(1 - p, 1.3);
            const f1 = Math.sin(2 * Math.PI * 392 * t) * 0.42;
            const f2 = Math.sin(2 * Math.PI * 587.33 * t) * 0.38;
            const f3 = Math.sin(2 * Math.PI * 783.99 * t) * (t > 0.04 ? 0.35 : 0.1);
            return (f1 + f2 + f3) * env * 0.78;
          }),
        ],
        { bus: "sfx", gainDb: 2.0, pitchJitter: 0.08 },
      );

      // Cryo Barrel frost shatter
      this.director.registerBuffer(
        "cryo_explode",
        [
          synthGateBuffer(ctx, 0.34, (t, p, n) => {
            const env = Math.min(1, t / 0.004) * Math.pow(1 - p, 1.45);
            const glass = Math.sin(2 * Math.PI * (1680 - p * 740) * t) * 0.45;
            const chime = Math.sin(2 * Math.PI * 2349 * t) * Math.exp(-t * 14) * 0.35;
            const frost = n * Math.pow(1 - p, 1.5) * 0.36;
            return (glass + chime + frost) * env * 0.82;
          }),
        ],
        { bus: "sfx", gainDb: 2.4, pitchJitter: 0.18 },
      );

      // Boss laser telegraph warning siren
      this.director.registerBuffer(
        "boss_laser_warn",
        [
          synthGateBuffer(ctx, 0.28, (t, p) => {
            const env = Math.min(1, t / 0.01) * Math.pow(1 - p, 1.15);
            const pulse = 0.65 + 0.35 * Math.sin(2 * Math.PI * 16 * t);
            const hz = 520 + p * 340;
            return Math.sin(2 * Math.PI * hz * t) * pulse * env * 0.56;
          }),
        ],
        { bus: "ui", gainDb: 0.8, pitchJitter: 0 },
      );

      // Defeat power-down
      this.director.registerBuffer(
        "run_fail",
        [
          synthGateBuffer(ctx, 0.42, (t, p) => {
            const env = Math.min(1, t / 0.01) * Math.pow(1 - p, 1.4);
            const hz = 290 * Math.pow(0.32, p);
            const saw = ((hz * t) % 1) * 2 - 1;
            return (saw * 0.45 + Math.sin(2 * Math.PI * hz * t) * 0.45) * env * 0.65;
          }),
        ],
        { bus: "sfx", gainDb: 1.5, pitchJitter: 0 },
      );

      this.poolsRegistered = true;
    } catch {
      // Fall back cleanly to built-in AudioDirector synth cues if buffer synthesis fails.
    }
  }

  private nowMs(): number {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
  }

  playEvent(ev: SimEvent): void {
    if (!this.unlockAttempted) return;
    this.ensurePools();
    const now = this.nowMs();

    if (ev.detail === "shot") {
      if (now - this.lastShotAtMs < 76) return;
      this.lastShotAtMs = now;
      const tier = ev.value ?? 0;
      if (this.director.has("shot")) {
        this.director.play("shot", { playbackRate: 1 + tier * 0.09 });
      }
      return;
    }

    if (ev.detail === "gate_charge") {
      if (now - this.lastChargeAtMs < 55) return;
      this.lastChargeAtMs = now;
      const step = Math.max(0, ev.chargeStep ?? 0);
      const ratio = CHARGE_SCALE_RATIOS[Math.min(CHARGE_SCALE_RATIOS.length - 1, step)]!;
      if (this.director.has("gate_charge")) {
        this.director.play("gate_charge", { playbackRate: ratio });
      } else {
        this.director.playSynthCue("collect", 0.45, { bus: "sfx" });
      }
      return;
    }

    if (ev.detail === "gate_flip") {
      if (this.director.has("gate_flip")) {
        this.director.play("gate_flip");
      } else {
        this.director.playSynthCue("confirm", 0.85, { bus: "sfx" });
      }
      return;
    }

    if (ev.detail === "barrel_explode") {
      this.director.duckMusic(8, 0.16, 0.3);
      if (this.director.has("barrel_explode")) {
        this.director.play("barrel_explode");
      } else {
        this.director.playSynthCue("explosion", 0.9, { bus: "sfx" });
      }
      return;
    }

    if (ev.detail === "weapon_upgrade" || ev.detail === "gate_weapon") {
      this.director.duckMusic(6, 0.14, 0.25);
      if (this.director.has("weapon_upgrade")) {
        this.director.play("weapon_upgrade", { bus: "ui" });
      } else {
        this.director.playSynthCue("confirm", 0.9, { bus: "ui" });
      }
      return;
    }

    if (ev.detail === "skill_orbital") {
      this.director.duckMusic(10, 0.22, 0.42);
      if (this.director.has("orbital_strike")) {
        this.director.play("orbital_strike");
      } else {
        this.director.playSynthCue("explosion", 0.95, { bus: "sfx" });
      }
      return;
    }

    if (ev.detail === "skill_aegis" || ev.detail === "aegis_block") {
      if (this.director.has("aegis_surge")) {
        this.director.play("aegis_surge", { playbackRate: ev.detail === "aegis_block" ? 1.24 : 1.0 });
      } else {
        this.director.playSynthCue("confirm", 0.8, { bus: "sfx" });
      }
      return;
    }

    if (ev.detail === "cryo_explode") {
      this.director.duckMusic(7, 0.16, 0.28);
      if (this.director.has("cryo_explode")) {
        this.director.play("cryo_explode");
      } else {
        this.director.playSynthCue("explosion", 0.85, { bus: "sfx" });
      }
      return;
    }

    if (ev.detail === "boss_laser_warn") {
      if (this.director.has("boss_laser_warn")) {
        this.director.play("boss_laser_warn");
      } else {
        this.director.playSynthCue("alarm", 0.6, { bus: "ui" });
      }
      return;
    }

    if (ev.detail === "boss_laser_fire") {
      if (this.director.has("orbital_strike")) {
        this.director.play("orbital_strike", { playbackRate: 1.35 });
      } else {
        this.director.playSynthCue("hit", 0.85, { bus: "sfx" });
      }
      return;
    }

    if (ev.detail === "boss_interrupt" || ev.detail === "gate_unlock") {
      if (this.director.has("gate_flip")) {
        this.director.play("gate_flip", { playbackRate: 1.16 });
      } else {
        this.director.playSynthCue("confirm", 0.9, { bus: "sfx" });
      }
      return;
    }

    if (ev.detail === "stage_clear" || ev.detail === "upgrade_pick") {
      this.director.duckMusic(6, 0.2, 0.35);
      if (this.director.has("weapon_upgrade")) {
        this.director.play("weapon_upgrade", { bus: "ui", playbackRate: ev.detail === "stage_clear" ? 1.08 : 1.2 });
      } else {
        this.director.playSynthCue("confirm", 0.95, { bus: "ui" });
      }
      return;
    }

    if (ev.detail === "boss_shield_break" || ev.detail === "boss_phase_shift") {
      this.director.duckMusic(8, 0.18, 0.3);
      if (this.director.has("boss_shield_break")) {
        this.director.play("boss_shield_break");
      } else {
        this.director.playSynthCue("explosion", 0.85, { bus: "sfx" });
      }
      return;
    }

    if (ev.detail === "boss_defeat") {
      this.director.duckMusic(10, 0.25, 0.45);
      if (this.director.has("barrel_explode")) {
        this.director.play("barrel_explode", { playbackRate: 0.78 });
      } else {
        this.director.playSynthCue("explosion", 1.0, { bus: "sfx" });
      }
      return;
    }

    if (ev.detail === "boss_hit" || ev.detail === "enemy_hit" || ev.detail === "barrel_hit" || ev.detail === "crate_hit") {
      if (now - this.lastHitAtMs < 62) return;
      this.lastHitAtMs = now;
      if (this.director.has("boss_hit")) {
        this.director.play("boss_hit", { playbackRate: ev.detail === "boss_hit" ? 0.92 : 1.15 });
      }
      return;
    }

    switch (ev.event) {
      case "objective_hit":
        if (this.director.has("gate_buff")) {
          this.director.play("gate_buff");
        } else {
          this.director.playSynthCue("collect", 0.75, { bus: "sfx" });
        }
        break;
      case "boost":
        if (this.director.has("boost")) {
          this.director.play("boost");
        } else {
          this.director.playSynthCue("whoosh", 0.75, { bus: "sfx" });
        }
        break;
      case "hazard_hit":
        this.director.duckMusic(9, 0.18, 0.34);
        if (this.director.has("hazard_hit")) {
          this.director.play("hazard_hit");
        } else {
          this.director.playSynthCue("hit", 0.85, { bus: "sfx" });
        }
        break;
      case "run_clear":
        this.director.duckMusic(6, 0.25, 0.4);
        if (this.director.has("run_clear")) {
          this.director.play("run_clear", { bus: "music" });
        } else {
          this.director.playSynthCue("confirm", 1.0, { bus: "music" });
        }
        break;
      case "run_fail":
        this.director.duckMusic(10, 0.25, 0.4);
        if (this.director.has("run_fail")) {
          this.director.play("run_fail");
        } else {
          this.director.playSynthCue("alarm", 0.8, { bus: "sfx" });
        }
        break;
      default:
        break;
    }
  }
}
