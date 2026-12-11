export interface RacingAudioEngine {
  unlock: () => Promise<void>;
  setMuted: (muted: boolean) => void;
  isMuted: () => boolean;
  updateContinuous: (params: {
    speedKmh: number;
    throttle: boolean;
    driftAmount: number;
    nitroAmount: number;
    gear: number;
    isCountdown: boolean;
    revBoost: number;
  }) => void;
  playCountdownBeep: (isGo: boolean) => void;
  playBoostPad: () => void;
  playCheckpoint: () => void;
  playLapComplete: () => void;
  playFinish: (won: boolean) => void;
  playCollision: (strength: number) => void;
  playGearShift: () => void;
  suspend: () => void;
  getTelemetry: () => {
    audioMuted: boolean;
    audioUnlocked: boolean;
    audioContextState: string;
    audioCueCount: number;
    audioPeakDelta: number;
  };
}

export function createRacingAudioEngine(): RacingAudioEngine {
  let ctx: AudioContext | null = null;
  let masterGain: GainNode | null = null;
  let engineOsc1: OscillatorNode | null = null;
  let engineOsc2: OscillatorNode | null = null;
  let engineFilter: BiquadFilterNode | null = null;
  let engineGain: GainNode | null = null;

  let screechFilter: BiquadFilterNode | null = null;
  let screechGain: GainNode | null = null;

  let nitroFilter: BiquadFilterNode | null = null;
  let nitroGain: GainNode | null = null;

  let noiseBuffer: AudioBuffer | null = null;

  let muted = false;
  let unlocked = false;
  let cueCount = 0;
  let peakDelta = 0;

  const ensureNodes = () => {
    if (ctx) return;
    const AudioCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return;

    ctx = new AudioCtor();
    masterGain = ctx.createGain();
    masterGain.gain.value = muted ? 0 : 0.42;
    masterGain.connect(ctx.destination);

    // Create shared 2-second white noise buffer
    const sr = ctx.sampleRate;
    noiseBuffer = ctx.createBuffer(1, sr * 2, sr);
    const ch = noiseBuffer.getChannelData(0);
    for (let i = 0; i < ch.length; i++) {
      ch[i] = Math.random() * 2 - 1;
    }

    // 1. Supercar twin-oscillator engine synth
    engineOsc1 = ctx.createOscillator();
    engineOsc1.type = 'sawtooth';
    engineOsc1.frequency.value = 55;

    engineOsc2 = ctx.createOscillator();
    engineOsc2.type = 'triangle';
    engineOsc2.frequency.value = 110;

    engineFilter = ctx.createBiquadFilter();
    engineFilter.type = 'lowpass';
    engineFilter.frequency.value = 260;
    engineFilter.Q.value = 2.4;

    engineGain = ctx.createGain();
    engineGain.gain.value = 0.0;

    engineOsc1.connect(engineFilter);
    engineOsc2.connect(engineFilter);
    engineFilter.connect(engineGain);
    engineGain.connect(masterGain);

    engineOsc1.start();
    engineOsc2.start();

    // 2. Drift tire screech (filtered looping noise)
    const screechSrc = ctx.createBufferSource();
    screechSrc.buffer = noiseBuffer;
    screechSrc.loop = true;

    screechFilter = ctx.createBiquadFilter();
    screechFilter.type = 'bandpass';
    screechFilter.frequency.value = 1050;
    screechFilter.Q.value = 6.5;

    screechGain = ctx.createGain();
    screechGain.gain.value = 0;

    screechSrc.connect(screechFilter);
    screechFilter.connect(screechGain);
    screechGain.connect(masterGain);
    screechSrc.start();

    // 3. Nitrous plasma jet roar
    const nitroSrc = ctx.createBufferSource();
    nitroSrc.buffer = noiseBuffer;
    nitroSrc.loop = true;

    nitroFilter = ctx.createBiquadFilter();
    nitroFilter.type = 'bandpass';
    nitroFilter.frequency.value = 420;
    nitroFilter.Q.value = 1.4;

    nitroGain = ctx.createGain();
    nitroGain.gain.value = 0;

    nitroSrc.connect(nitroFilter);
    nitroFilter.connect(nitroGain);
    nitroGain.connect(masterGain);
    nitroSrc.start();
  };

  const unlock = async () => {
    ensureNodes();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    unlocked = ctx.state === 'running';
  };

  const setMuted = (next: boolean) => {
    muted = next;
    if (masterGain && ctx) {
      masterGain.gain.setTargetAtTime(muted ? 0 : 0.42, ctx.currentTime, 0.03);
    }
  };

  const triggerTone = (freq: number, endFreq: number, dur: number, type: OscillatorType, vol: number, delay = 0) => {
    if (!ctx || !masterGain || muted || ctx.state !== 'running') return;
    const t = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), t + dur);
    g.gain.setValueAtTime(0.001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    osc.connect(g);
    g.connect(masterGain);
    osc.start(t);
    osc.stop(t + dur + 0.02);
    cueCount += 1;
    peakDelta = Math.max(peakDelta, vol);
  };

  const triggerNoiseBurst = (dur: number, filterFreq: number, q: number, vol: number) => {
    if (!ctx || !masterGain || !noiseBuffer || muted || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer;
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.setValueAtTime(filterFreq, t);
    f.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(f);
    f.connect(g);
    g.connect(masterGain);
    src.start(t);
    src.stop(t + dur + 0.02);
    cueCount += 1;
    peakDelta = Math.max(peakDelta, vol);
  };

  const updateContinuous: RacingAudioEngine['updateContinuous'] = ({
    speedKmh,
    throttle,
    driftAmount,
    nitroAmount,
    gear,
    isCountdown,
    revBoost,
  }) => {
    if (!ctx || !engineOsc1 || !engineOsc2 || !engineFilter || !engineGain || !screechGain || !screechFilter || !nitroGain || !nitroFilter) {
      return;
    }
    if (ctx.state === 'running') unlocked = true;
    if (ctx.state !== 'running' || muted) {
      engineGain.gain.setTargetAtTime(0, ctx.currentTime, 0.05);
      screechGain.gain.setTargetAtTime(0, ctx.currentTime, 0.05);
      nitroGain.gain.setTargetAtTime(0, ctx.currentTime, 0.05);
      return;
    }

    const t = ctx.currentTime;
    // Compute expressive RPM curve per gear
    const gearMin = [0, 0, 58, 112, 165, 222, 275][Math.min(6, Math.max(0, gear))] ?? 0;
    const gearMax = [40, 72, 128, 184, 244, 300, 355][Math.min(6, Math.max(0, gear))] ?? 320;
    const rpmNorm = isCountdown
      ? 0.25 + revBoost * 0.72
      : Math.max(0.16, Math.min(1.05, (speedKmh - gearMin * 0.75) / Math.max(40, gearMax - gearMin * 0.75)));

    const baseFreq = 46 + rpmNorm * 112 + nitroAmount * 28;
    engineOsc1.frequency.setTargetAtTime(baseFreq, t, 0.04);
    engineOsc2.frequency.setTargetAtTime(baseFreq * 1.99, t, 0.04);
    engineFilter.frequency.setTargetAtTime(220 + rpmNorm * 780 + (throttle ? 240 : 0) + nitroAmount * 520, t, 0.05);

    const engVol = 0.09 + (throttle || isCountdown ? 0.08 : 0.02) + rpmNorm * 0.06;
    engineGain.gain.setTargetAtTime(engVol, t, 0.05);

    // Drift tire screech
    const sVol = driftAmount > 0.16 && speedKmh > 35 ? Math.min(0.16, (driftAmount - 0.16) * 0.19) : 0;
    screechGain.gain.setTargetAtTime(sVol, t, 0.04);
    screechFilter.frequency.setTargetAtTime(920 + driftAmount * 420 + (speedKmh / 300) * 260, t, 0.05);

    // Nitro jet
    const nVol = nitroAmount > 0.05 ? nitroAmount * 0.22 : 0;
    nitroGain.gain.setTargetAtTime(nVol, t, 0.04);
    nitroFilter.frequency.setTargetAtTime(340 + nitroAmount * 760, t, 0.05);
    if (engVol > peakDelta) peakDelta = Number(engVol.toFixed(4));
  };

  return {
    unlock,
    setMuted,
    isMuted: () => muted,
    updateContinuous,
    playCountdownBeep(isGo) {
      if (isGo) {
        triggerTone(880, 1320, 0.34, 'triangle', 0.26, 0);
        triggerTone(587, 880, 0.28, 'sawtooth', 0.14, 0);
      } else {
        triggerTone(440, 420, 0.16, 'triangle', 0.20, 0);
      }
    },
    playBoostPad() {
      triggerTone(320, 960, 0.28, 'sawtooth', 0.18, 0);
      triggerTone(640, 1480, 0.26, 'triangle', 0.16, 0.04);
    },
    playCheckpoint() {
      triggerTone(523.25, 659.25, 0.14, 'triangle', 0.16, 0);
      triggerTone(659.25, 783.99, 0.18, 'triangle', 0.16, 0.08);
    },
    playLapComplete() {
      triggerTone(523.25, 523.25, 0.12, 'triangle', 0.18, 0);
      triggerTone(659.25, 659.25, 0.12, 'triangle', 0.18, 0.09);
      triggerTone(783.99, 1046.5, 0.28, 'triangle', 0.22, 0.18);
    },
    playFinish(won) {
      if (won) {
        triggerTone(523.25, 523.25, 0.14, 'triangle', 0.22, 0);
        triggerTone(659.25, 659.25, 0.14, 'triangle', 0.22, 0.11);
        triggerTone(783.99, 783.99, 0.14, 'triangle', 0.22, 0.22);
        triggerTone(1046.5, 1046.5, 0.45, 'triangle', 0.26, 0.33);
      } else {
        triggerTone(440, 440, 0.15, 'triangle', 0.18, 0);
        triggerTone(554.37, 554.37, 0.15, 'triangle', 0.18, 0.12);
        triggerTone(659.25, 659.25, 0.35, 'triangle', 0.20, 0.24);
      }
    },
    playCollision(strength) {
      const s = Math.min(1, Math.max(0.15, strength));
      triggerNoiseBurst(0.12, 240 + s * 220, 1.2, 0.20 * s);
      triggerTone(130, 52, 0.14, 'triangle', 0.18 * s, 0);
    },
    playGearShift() {
      triggerNoiseBurst(0.07, 190, 1.6, 0.12);
    },
    suspend() {
      if (!ctx || !engineGain || !screechGain || !nitroGain) return;
      const t = ctx.currentTime;
      engineGain.gain.setTargetAtTime(0, t, 0.02);
      screechGain.gain.setTargetAtTime(0, t, 0.02);
      nitroGain.gain.setTargetAtTime(0, t, 0.02);
    },
    getTelemetry() {
      return {
        audioMuted: muted,
        audioUnlocked: unlocked,
        audioContextState: ctx?.state ?? 'unavailable',
        audioCueCount: cueCount,
        audioPeakDelta: peakDelta,
      };
    },
  };
}
