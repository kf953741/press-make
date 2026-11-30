import type { SimEvent } from "./sim.js";

const PASTORAL_NOTES = [329.63, 392.0, 440.0, 493.88, 587.33, 659.25, 783.99];

/**
 * Gentle Web Audio pastoral synthesizer for Cozy Garden Builder.
 * No-ops gracefully in headless browsers or before first user gesture.
 */
export class GardenAudio {
  private ctx: AudioContext | null = null;
  private muted = false;
  private noteIdx = 0;

  unlock(): void {
    try {
      if (!this.ctx && typeof AudioContext !== "undefined") {
        this.ctx = new AudioContext();
      }
      if (this.ctx && this.ctx.state === "suspended") {
        void this.ctx.resume().catch(() => {});
      }
    } catch {
      // Ignore audio unlock errors in headless contexts
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  suspendAll(): void {
    this.noteIdx = 0;
    try {
      if (this.ctx && this.ctx.state === "running") {
        void this.ctx.suspend().catch(() => {});
      }
    } catch {
      // Ignore audio suspend errors
    }
  }

  playEvent(ev: SimEvent): void {
    if (this.muted || !this.ctx || this.ctx.state !== "running") return;
    if (ev.event === "placed_structure") {
      const freq = PASTORAL_NOTES[this.noteIdx % PASTORAL_NOTES.length]!;
      this.noteIdx += 1;
      if (ev.tool === "cottage") {
        this.tone(freq * 0.75, "triangle", 0.28, 0.11, 0);
        this.tone(freq, "sine", 0.3, 0.09, 0.05);
        this.tone(freq * 1.25, "sine", 0.34, 0.07, 0.1);
      } else if (ev.tool === "flower") {
        this.tone(freq * 1.5, "sine", 0.18, 0.08, 0);
      } else {
        this.tone(freq * 0.65, "triangle", 0.14, 0.09, 0);
        this.tone(freq, "sine", 0.16, 0.05, 0.025);
      }
    } else if (ev.event === "game_start") {
      [392.0, 493.88, 587.33].forEach((f, idx) => this.tone(f, "sine", 0.3, 0.08, idx * 0.07));
    } else if (ev.event === "tool_changed") {
      this.tone(523.25, "sine", 0.1, 0.06, 0);
    } else if (ev.event === "game_restart") {
      this.noteIdx = 0;
      this.tone(440.0, "sine", 0.18, 0.07, 0);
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
    gain.gain.exponentialRampToValueAtTime(gainPeak, t0 + 0.014);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }
}
