import type { SimEvent } from "./sim.js";

const SYNTH_NOTES = [440, 523.25, 587.33, 659.25, 783.99, 880, 1046.5];

export class NeonAudio {
  private ctx: AudioContext | null = null;
  private step = 0;

  unlock(): void {
    try {
      if (!this.ctx && typeof AudioContext !== "undefined") this.ctx = new AudioContext();
      if (this.ctx && this.ctx.state === "suspended") void this.ctx.resume().catch(() => {});
    } catch {
      // ignore
    }
  }

  suspendAll(): void {
    this.step = 0;
    try {
      if (this.ctx && this.ctx.state === "running") void this.ctx.suspend().catch(() => {});
    } catch {
      // ignore
    }
  }

  playEvent(ev: SimEvent): void {
    if (!this.ctx || this.ctx.state !== "running") return;
    switch (ev.event) {
      case "objective_hit": {
        const hz = SYNTH_NOTES[this.step % SYNTH_NOTES.length]!;
        this.step += 1;
        this.tone(hz, "triangle", 0.12, 0.08);
        break;
      }
      case "boost":
        this.sweep(280, 740, "sine", 0.16, 0.09);
        break;
      case "upgrade_selected":
        this.tone(523.25, "triangle", 0.16, 0.1);
        this.tone(659.25, "triangle", 0.18, 0.1, 0.06);
        this.tone(1046.5, "triangle", 0.24, 0.1, 0.12);
        break;
      case "hazard_hit":
        this.sweep(180, 62, "sawtooth", 0.18, 0.12);
        break;
      case "run_clear":
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => this.tone(f, "triangle", 0.28, 0.1, i * 0.07));
        break;
      case "run_fail":
        this.sweep(240, 90, "triangle", 0.32, 0.1);
        break;
      default:
        break;
    }
  }

  private tone(freq: number, type: OscillatorType, dur: number, peak: number, delay = 0): void {
    if (!this.ctx) return;
    const t0 = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }

  private sweep(fromHz: number, toHz: number, type: OscillatorType, dur: number, peak: number): void {
    if (!this.ctx) return;
    const t0 = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(fromHz, t0);
    osc.frequency.exponentialRampToValueAtTime(toHz, t0 + dur);
    gain.gain.setValueAtTime(peak, t0);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }
}
