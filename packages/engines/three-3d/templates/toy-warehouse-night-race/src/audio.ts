import { ContactBus } from "@pressmake/three-runtime";
import { createLayeredAudioEngine } from "@pressmake/three-runtime/vfx-audio";
import type { DriftTier, ItemKind, StartLaunchResult } from "./race";

export type ArcadeAudioEngine = ReturnType<typeof createArcadeAudio>;

export function createArcadeAudio(bus: ContactBus, playerObjectId: string) {
  const layered = createLayeredAudioEngine(bus, { objectId: playerObjectId });

  let ctx: AudioContext | null = null;
  let master: GainNode | null = null;
  let engineOscA: OscillatorNode | null = null;
  let engineOscB: OscillatorNode | null = null;
  let engineFilter: BiquadFilterNode | null = null;
  let engineGain: GainNode | null = null;
  let driftGain: GainNode | null = null;
  let driftFilter: BiquadFilterNode | null = null;
  let muted = false;

  function ensureSynth(): AudioContext | null {
    if (ctx) return ctx;
    if (typeof window === "undefined") return null;
    const AudioCtor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return null;
    try {
      ctx = new AudioCtor();
      master = ctx.createGain();
      master.gain.value = muted ? 0 : 0.34;
      master.connect(ctx.destination);

      // Dual-oscillator kart engine hum (warm triangle + crisp sawtooth harmonic)
      engineOscA = ctx.createOscillator();
      engineOscA.type = "triangle";
      engineOscA.frequency.value = 68;
      engineOscB = ctx.createOscillator();
      engineOscB.type = "sawtooth";
      engineOscB.frequency.value = 136;

      const oscBGain = ctx.createGain();
      oscBGain.gain.value = 0.28;

      engineFilter = ctx.createBiquadFilter();
      engineFilter.type = "lowpass";
      engineFilter.frequency.value = 340;
      engineFilter.Q.value = 1.6;

      engineGain = ctx.createGain();
      engineGain.gain.value = 0;

      engineOscA.connect(engineFilter);
      engineOscB.connect(oscBGain);
      oscBGain.connect(engineFilter);
      engineFilter.connect(engineGain);
      engineGain.connect(master);

      engineOscA.start();
      engineOscB.start();

      // Drift tire screech noise layer
      const noiseLen = ctx.sampleRate;
      const noiseBuf = ctx.createBuffer(1, noiseLen, ctx.sampleRate);
      const data = noiseBuf.getChannelData(0);
      let s = 0x51a7c0de;
      for (let i = 0; i < noiseLen; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        data[i] = (s / 2147483648) - 1;
      }
      const driftNoise = ctx.createBufferSource();
      driftNoise.buffer = noiseBuf;
      driftNoise.loop = true;

      driftFilter = ctx.createBiquadFilter();
      driftFilter.type = "bandpass";
      driftFilter.frequency.value = 1650;
      driftFilter.Q.value = 4.5;

      driftGain = ctx.createGain();
      driftGain.gain.value = 0;

      driftNoise.connect(driftFilter);
      driftFilter.connect(driftGain);
      driftGain.connect(master);
      driftNoise.start();

      return ctx;
    } catch {
      ctx = null;
      master = engineFilter = engineGain = driftGain = driftFilter = null;
      engineOscA = engineOscB = null;
      return null;
    }
  }

  function tone(
    freqStart: number,
    freqEnd: number,
    durationSec: number,
    peakGain: number,
    type: OscillatorType = "triangle",
    delaySec = 0,
  ) {
    if (muted || !ctx || ctx.state !== "running" || !master) return;
    try {
      const t0 = ctx.currentTime + delaySec;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freqStart, t0);
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), t0 + durationSec);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(peakGain, t0 + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + durationSec);
      osc.connect(g);
      g.connect(master);
      osc.onended = () => {
        osc.disconnect();
        g.disconnect();
      };
      osc.start(t0);
      osc.stop(t0 + durationSec + 0.02);
    } catch {
      // Ignore in headless audio environments
    }
  }

  function unlock() {
    layered.unlock();
    const c = ensureSynth();
    if (c && c.state !== "closed") {
      void c.resume().catch(() => {});
    }
  }

  function setMuted(next: boolean) {
    muted = next;
    layered.setMuted(next);
    if (master && ctx) {
      master.gain.setTargetAtTime(muted ? 0 : 0.34, ctx.currentTime, 0.03);
    }
  }

  function updateContinuous(params: {
    speed: number;
    carveIntensity: number;
    boosting: boolean;
    drifting: boolean;
    driftTier: DriftTier;
    revLevel: number;
    active: boolean;
  }) {
    layered.updateContinuous({
      speed: params.active ? params.speed : 0,
      carveIntensity: params.active ? params.carveIntensity : 0,
      grounded: true,
      boosting: params.active && params.boosting,
      surface: "asphalt",
    });

    if (!ctx || ctx.state !== "running" || !engineOscA || !engineOscB || !engineFilter || !engineGain || !driftGain || !driftFilter) {
      return;
    }

    const now = ctx.currentTime;
    if (!params.active || muted) {
      engineGain.gain.setTargetAtTime(0, now, 0.06);
      driftGain.gain.setTargetAtTime(0, now, 0.05);
      return;
    }

    const speedNorm = Math.min(1.25, params.speed / 34);
    const effectiveRev = Math.max(speedNorm, params.revLevel * 0.72);
    const baseHz = 62 + effectiveRev * 126 + (params.boosting ? 32 : 0);
    engineOscA.frequency.setTargetAtTime(baseHz, now, 0.045);
    engineOscB.frequency.setTargetAtTime(baseHz * 2.01, now, 0.045);
    engineFilter.frequency.setTargetAtTime(280 + effectiveRev * 920 + (params.boosting ? 500 : 0), now, 0.06);
    engineGain.gain.setTargetAtTime(0.09 + effectiveRev * 0.12 + (params.boosting ? 0.05 : 0), now, 0.05);

    const screech = params.drifting ? Math.min(0.18, 0.06 + params.carveIntensity * 0.14) : 0;
    driftGain.gain.setTargetAtTime(screech, now, 0.04);
    driftFilter.frequency.setTargetAtTime(1450 + params.driftTier * 260 + params.carveIntensity * 420, now, 0.05);
  }

  function playCountdown(stage: 3 | 2 | 1 | 0) {
    if (stage > 0) {
      tone(stage === 1 ? 523.25 : 440, stage === 1 ? 523.25 : 440, 0.16, 0.24, "square");
      layered.playSpatialChime(0, stage === 1 ? 1.0 : 0.84);
    } else {
      tone(880, 1174.66, 0.34, 0.28, "triangle");
      tone(1318.5, 1318.5, 0.28, 0.18, "sine", 0.02);
      layered.playSpatialChime(0, 1.45);
    }
  }

  function playStartLaunch(result: StartLaunchResult) {
    if (result === "perfect") {
      tone(587.33, 1174.66, 0.28, 0.24, "sawtooth");
      tone(880, 1760, 0.32, 0.22, "triangle", 0.06);
    } else if (result === "good") {
      tone(440, 880, 0.2, 0.18, "triangle");
    }
  }

  function playDriftTierUp(tier: 1 | 2 | 3) {
    const freqs = [0, 587.33, 783.99, 1046.5] as const;
    const f = freqs[tier]!;
    tone(f, f * 1.25, 0.13, 0.18, "triangle");
  }

  function playDriftReleaseBoost(tier: 1 | 2 | 3) {
    const base = 180 + tier * 65;
    tone(base, base * 2.4, 0.24 + tier * 0.05, 0.22 + tier * 0.03, "sawtooth");
    tone(base * 2, base * 3.1, 0.2, 0.14, "triangle", 0.03);
  }

  function playBoostPad() {
    tone(260, 780, 0.26, 0.24, "sawtooth");
    tone(520, 1040, 0.22, 0.15, "triangle", 0.02);
  }

  function playBoxPickup() {
    tone(660, 990, 0.1, 0.2, "triangle");
    tone(990, 1320, 0.14, 0.18, "sine", 0.05);
  }

  function playRouletteTick() {
    tone(720, 820, 0.045, 0.1, "square");
  }

  function playRouletteLock() {
    tone(880, 1318.5, 0.18, 0.22, "triangle");
  }

  function playItemUse(kind: ItemKind) {
    if (kind === "nitro") {
      tone(190, 620, 0.38, 0.28, "sawtooth");
      tone(440, 960, 0.34, 0.18, "triangle", 0.04);
    } else if (kind === "pulse") {
      tone(980, 340, 0.22, 0.24, "sawtooth");
      tone(1480, 640, 0.18, 0.14, "sine", 0.02);
    } else {
      tone(523.25, 1046.5, 0.26, 0.2, "sine");
      tone(783.99, 1567.98, 0.28, 0.14, "triangle", 0.05);
    }
  }

  function playPulseHit() {
    tone(320, 82, 0.26, 0.3, "sawtooth");
    tone(880, 1320, 0.22, 0.2, "triangle", 0.05);
  }

  function playCarBump(intensity: number) {
    tone(145, 58, 0.12, Math.min(0.24, 0.1 + intensity * 0.14), "square");
  }

  function playLapComplete(isFinalLap: boolean) {
    if (isFinalLap) {
      // Energetic 4-note Final Lap fanfare!
      tone(523.25, 523.25, 0.12, 0.22, "square", 0);
      tone(659.25, 659.25, 0.12, 0.22, "square", 0.09);
      tone(783.99, 783.99, 0.14, 0.24, "square", 0.18);
      tone(1046.5, 1046.5, 0.38, 0.26, "triangle", 0.28);
    } else {
      tone(587.33, 587.33, 0.12, 0.2, "triangle", 0);
      tone(880, 880, 0.22, 0.22, "triangle", 0.1);
    }
  }

  function playFinishFanfare(rank: number) {
    const notes = rank === 1
      ? [523.25, 659.25, 783.99, 1046.5, 1318.5]
      : [440, 523.25, 659.25, 783.99];
    notes.forEach((n, idx) => {
      tone(n, n * 1.01, idx === notes.length - 1 ? 0.55 : 0.14, 0.22, "triangle", idx * 0.09);
    });
  }

  function reset() {
    layered.reset();
    if (ctx && engineGain && driftGain) {
      engineGain.gain.setValueAtTime(0, ctx.currentTime);
      driftGain.gain.setValueAtTime(0, ctx.currentTime);
    }
  }

  return {
    unlock,
    setMuted,
    updateContinuous,
    playCountdown,
    playStartLaunch,
    playDriftTierUp,
    playDriftReleaseBoost,
    playBoostPad,
    playBoxPickup,
    playRouletteTick,
    playRouletteLock,
    playItemUse,
    playPulseHit,
    playCarBump,
    playLapComplete,
    playFinishFanfare,
    reset,
    getTelemetry: () => layered.getTelemetry(),
  };
}
