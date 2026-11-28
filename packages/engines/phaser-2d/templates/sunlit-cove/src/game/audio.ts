import type { SimEvent } from "./sim.js";

const PENTATONIC_HZ = [392.0, 440.0, 523.25, 587.33, 659.25, 783.99, 880.0];

/**
 * Zero-asset Web Audio coastal synthesizer driven strictly by gameplay events.
 * Gracefully no-ops in headless environments or before first user gesture.
 */
export class CoastalAudio {
  private ctx: AudioContext | null = null;
  private muted = false;
  private ringStep = 0;

  unlock(): void {
    try {
      if (!this.ctx && typeof AudioContext !== "undefined") {
        this.ctx = new AudioContext();
      }
      if (this.ctx && this.ctx.state === "suspended") {
        void this.ctx.resume().catch(() => {});
      }
    } catch {
      // Ignore blocked audio contexts
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  suspendAll(): void {
    this.ringStep = 0;
    try {
      if (this.ctx && this.ctx.state === "running") {
        void this.ctx.suspend().catch(() => {});
      }
    } catch {
      // Ignore suspended audio context errors
    }
  }

  playEvent(ev: SimEvent): void {
    if (this.muted || !this.ctx || this.ctx.state !== "running") return;
    switch (ev.event) {
      case "objective_hit": {
        const freq = PENTATONIC_HZ[this.ringStep % PENTATONIC_HZ.length]!;
        this.ringStep += 1;
        this.tone(freq, "triangle", 0.22, 0.14);
        this.tone(freq * 1.5, "sine", 0.18, 0.06, 0.04);
        break;
      }
      case "boost":
        this.sweep(220, 520, "sine", 0.24, 0.1);
        break;
      case "near_miss":
        this.tone(783.99, "sine", 0.14, 0.08);
        this.tone(1046.5, "sine", 0.16, 0.06, 0.04);
        break;
      case "upgrade_selected":
        this.tone(523.25, "triangle", 0.18, 0.12);
        this.tone(659.25, "triangle", 0.2, 0.12, 0.07);
        this.tone(783.99, "triangle", 0.26, 0.12, 0.14);
        break;
      case "hazard_hit":
        this.sweep(150, 58, "sawtooth", 0.2, 0.14);
        break;
      case "run_clear":
        [523.25, 659.25, 783.99, 1046.5].forEach((f, idx) =>
          this.tone(f, "triangle", 0.36, 0.12, idx * 0.08),
        );
        break;
      case "run_fail":
        this.sweep(260, 110, "triangle", 0.4, 0.12);
        break;
      case "game_restart":
        this.ringStep = 0;
        break;
      default:
        break;
    }
  }

  private tone(
    freq: number,
    type: OscillatorType,
    duration: number,
    gainPeak: number,
    delay = 0,
  ): void {
    if (!this.ctx) return;
    const t0 = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(gainPeak, t0 + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }

  private sweep(
    fromHz: number,
    toHz: number,
    type: OscillatorType,
    duration: number,
    gainPeak: number,
  ): void {
    if (!this.ctx) return;
    const t0 = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(fromHz, t0);
    osc.frequency.exponentialRampToValueAtTime(toHz, t0 + duration);
    gain.gain.setValueAtTime(gainPeak, t0);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }
}
