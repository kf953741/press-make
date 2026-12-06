import {
  createCombatAudioSynth,
  type CombatAudioSynth,
  type CombatAudioSynthStats,
} from "@pressmake/three-runtime/combat-juice";
import type { SimEvent } from "./sim.js";

export class VoxelArenaAudio {
  private readonly synth: CombatAudioSynth;
  private killCount = 0;

  constructor(synth?: CombatAudioSynth) {
    this.synth = synth ?? createCombatAudioSynth({ masterVolume: 0.52 });
  }

  unlock(): void {
    this.synth.unlock();
  }

  suspendAll(): void {
    this.killCount = 0;
    this.synth.suspend();
  }

  setMuted(muted: boolean): void {
    this.synth.setMuted(muted);
  }

  isMuted(): boolean {
    return this.synth.isMuted();
  }

  getStats(): CombatAudioSynthStats {
    return this.synth.getStats();
  }

  playEvent(ev: SimEvent): void {
    if (ev.event === "game_start") {
      this.killCount = 0;
      this.synth.reset();
      return;
    }
    if (ev.event === "laser_shot") {
      this.synth.play("swing", { intensity: 0.55, pitchScale: 1.35 });
    } else if (ev.event === "enemy_destroyed") {
      this.killCount += 1;
      if (this.killCount === 1 || this.killCount % 5 === 0) {
        this.synth.play("kill_announce", { intensity: 0.85 });
      } else {
        this.synth.play("hit", { intensity: 0.9, pitchScale: 1.05 + (this.killCount % 4) * 0.05 });
      }
    } else if (ev.event === "pulse_burst") {
      this.synth.play("heavy_skill", { intensity: 1.0, pitchScale: 1.05 });
    } else if (ev.event === "core_hit") {
      this.synth.play("heavy_skill", { intensity: 1.15, pitchScale: 0.62 });
    } else if (ev.event === "run_clear" || ev.event === "upgrade_selected") {
      this.synth.play("kill_announce", { intensity: 1.0, pitchScale: 1.08 });
    } else if (ev.event === "run_fail") {
      this.synth.play("heavy_skill", { intensity: 1.1, pitchScale: 0.52 });
    }
  }

  dispose(): void {
    this.synth.dispose();
  }
}
