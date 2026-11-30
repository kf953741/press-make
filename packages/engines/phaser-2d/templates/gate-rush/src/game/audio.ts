import type { SimEvent } from "./sim.js";

export class GateAudio {
  private ctx: AudioContext | null = null;
  unlock(): void {
    try {
      if (!this.ctx && typeof AudioContext !== "undefined") this.ctx = new AudioContext();
      if (this.ctx && this.ctx.state === "suspended") void this.ctx.resume().catch(() => {});
    } catch {}
  }
  suspendAll(): void {
    try { if (this.ctx && this.ctx.state === "running") void this.ctx.suspend().catch(() => {}); } catch {}
  }
  playEvent(ev: SimEvent): void {
    if (!this.ctx || this.ctx.state !== "running") return;
    if (ev.event === "objective_hit") { this.tone(587.33, "triangle", 0.14, 0.09); this.tone(880, "sine", 0.16, 0.07, 0.04); }
    else if (ev.event === "boost") this.sweep(300, 720, "sine", 0.16, 0.08);
    else if (ev.event === "hazard_hit") this.sweep(170, 68, "sawtooth", 0.18, 0.1);
    else if (ev.event === "run_clear") [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => this.tone(f, "triangle", 0.25, 0.1, i * 0.07));
  }
  private tone(freq: number, type: OscillatorType, dur: number, peak: number, delay = 0): void {
    if (!this.ctx) return;
    const t0 = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type; osc.frequency.setValueAtTime(freq, t0);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain); gain.connect(this.ctx.destination);
    osc.start(t0); osc.stop(t0 + dur + 0.02);
  }
  private sweep(fromHz: number, toHz: number, type: OscillatorType, dur: number, peak: number): void {
    if (!this.ctx) return;
    const t0 = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type; osc.frequency.setValueAtTime(fromHz, t0);
    osc.frequency.exponentialRampToValueAtTime(toHz, t0 + dur);
    gain.gain.setValueAtTime(peak, t0);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain); gain.connect(this.ctx.destination);
    osc.start(t0); osc.stop(t0 + dur + 0.02);
  }
}
