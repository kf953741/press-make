import type { SimEvent } from "./sim.js";

const SCALE = [392.0, 440.0, 523.25, 587.33, 659.25, 783.99, 880.0];

export class DashAudio {
  private ctx: AudioContext | null = null;
  private chimeIdx = 0;

  unlock(): void {
    try {
      if (!this.ctx && typeof AudioContext !== "undefined") this.ctx = new AudioContext();
      if (this.ctx && this.ctx.state === "suspended") void this.ctx.resume().catch(() => {});
    } catch {}
  }

  suspendAll(): void {
    this.chimeIdx = 0;
    try {
      if (this.ctx && this.ctx.state === "running") void this.ctx.suspend().catch(() => {});
    } catch {}
  }

  playEvent(ev: SimEvent): void {
    if (!this.ctx || this.ctx.state !== "running") return;
    switch (ev.event) {
      case "objective_hit": {
        const hz = SCALE[this.chimeIdx % SCALE.length]!;
        this.chimeIdx += 1;
        this.tone(hz, "square", 0.14, 0.06);
        break;
      }
      case "boost":
        this.sweep(260, 560, "triangle", 0.12, 0.08);
        break;
      case "upgrade_selected":
        [523.25, 659.25, 783.99].forEach((f, i) => this.tone(f, "triangle", 0.18, 0.09, i * 0.06));
        break;
      case "hazard_hit":
        this.sweep(200, 75, "sawtooth", 0.22, 0.1);
        break;
      case "run_clear":
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => this.tone(f, "triangle", 0.3, 0.1, i * 0.08));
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
