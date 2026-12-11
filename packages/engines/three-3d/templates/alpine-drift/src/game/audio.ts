export interface AlpineAudio {
  unlock(): void;
  suspend(): void;
  updateContinuous(speed: number, carveAbs: number, grounded: boolean, boosting: boolean): void;
  playJump(): void;
  playLanding(impact: number): void;
  playRing(combo: number): void;
  playSwap(riderIndex: number): void;
  playClear(): void;
}

const PENTATONIC_HZ = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5, 1174.66, 1318.51] as const;
const HERO_SWAP_ROOTS = [392.0, 440.0, 493.88, 523.25, 587.33, 659.25] as const;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/**
 * Zero-dependency procedural WebAudio synthesizer for Alpine Drift:
 * filtered snow carving hiss, alpine wind rush, plasma jetpack hum, and stylized chimes.
 * Fails silently whenever AudioContext is absent or blocked.
 */
export function createAlpineAudio(): AlpineAudio {
  let ctx: AudioContext | null = null;
  let noiseBuffer: AudioBuffer | null = null;
  let continuousWired = false;

  let carveFilter: BiquadFilterNode | null = null;
  let carveGain: GainNode | null = null;
  let windFilter: BiquadFilterNode | null = null;
  let windGain: GainNode | null = null;
  let jetOscA: OscillatorNode | null = null;
  let jetOscB: OscillatorNode | null = null;
  let jetFilter: BiquadFilterNode | null = null;
  let jetGain: GainNode | null = null;

  function createNoiseBuffer(audioCtx: AudioContext): AudioBuffer {
    const length = Math.max(1, Math.floor(audioCtx.sampleRate * 2));
    const buffer = audioCtx.createBuffer(1, length, audioCtx.sampleRate);
    const channel = buffer.getChannelData(0);
    let state = 0x12345678;
    for (let i = 0; i < length; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      channel[i] = (state / 4294967296) * 2 - 1;
    }
    return buffer;
  }

  function ensureContinuousNodes(): void {
    if (!ctx || continuousWired) return;
    try {
      noiseBuffer = createNoiseBuffer(ctx);

      const carveSrc = ctx.createBufferSource();
      carveSrc.buffer = noiseBuffer;
      carveSrc.loop = true;
      carveFilter = ctx.createBiquadFilter();
      carveFilter.type = "bandpass";
      carveFilter.frequency.value = 1400;
      carveFilter.Q.value = 1.45;
      carveGain = ctx.createGain();
      carveGain.gain.value = 0.0001;
      carveSrc.connect(carveFilter);
      carveFilter.connect(carveGain);
      carveGain.connect(ctx.destination);
      carveSrc.start();

      const windSrc = ctx.createBufferSource();
      windSrc.buffer = noiseBuffer;
      windSrc.loop = true;
      windFilter = ctx.createBiquadFilter();
      windFilter.type = "lowpass";
      windFilter.frequency.value = 460;
      windFilter.Q.value = 0.7;
      windGain = ctx.createGain();
      windGain.gain.value = 0.0001;
      windSrc.connect(windFilter);
      windFilter.connect(windGain);
      windGain.connect(ctx.destination);
      windSrc.start();

      jetOscA = ctx.createOscillator();
      jetOscB = ctx.createOscillator();
      jetOscA.type = "sawtooth";
      jetOscB.type = "triangle";
      jetOscA.frequency.value = 82;
      jetOscB.frequency.value = 123;
      jetFilter = ctx.createBiquadFilter();
      jetFilter.type = "lowpass";
      jetFilter.frequency.value = 640;
      jetFilter.Q.value = 2.2;
      jetGain = ctx.createGain();
      jetGain.gain.value = 0.0001;
      jetOscA.connect(jetFilter);
      jetOscB.connect(jetFilter);
      jetFilter.connect(jetGain);
      jetGain.connect(ctx.destination);
      jetOscA.start();
      jetOscB.start();

      continuousWired = true;
    } catch {
      continuousWired = false;
    }
  }

  function unlock(): void {
    if (typeof window === "undefined") return;
    if (!ctx) {
      const AudioCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtor) return;
      try {
        ctx = new AudioCtor();
      } catch {
        ctx = null;
        return;
      }
    }
    ensureContinuousNodes();
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
  }

  function suspend(): void {
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      carveGain?.gain.setTargetAtTime(0.0001, now, 0.03);
      windGain?.gain.setTargetAtTime(0.0001, now, 0.03);
      jetGain?.gain.setTargetAtTime(0.0001, now, 0.03);
      if (ctx.state === "running") {
        void ctx.suspend().catch(() => {});
      }
    } catch {
      // Ignore audio shutdown errors
    }
  }

  function updateContinuous(speed: number, carveAbs: number, grounded: boolean, boosting: boolean): void {
    if (!ctx || ctx.state !== "running" || !continuousWired) return;
    try {
      const now = ctx.currentTime;
      const spdNorm = clamp(speed / 44, 0, 1.35);
      const edge = clamp(carveAbs / 0.68, 0, 1);

      const targetCarve = grounded && speed > 2 ? 0.012 + spdNorm * 0.022 + edge * spdNorm * 0.055 : 0.0001;
      carveFilter?.frequency.setTargetAtTime(950 + spdNorm * 950 + edge * 850, now, 0.05);
      carveGain?.gain.setTargetAtTime(targetCarve, now, 0.05);

      const targetWind = speed > 1 ? 0.006 + spdNorm * spdNorm * 0.032 : 0.0001;
      windFilter?.frequency.setTargetAtTime(280 + spdNorm * 820, now, 0.08);
      windGain?.gain.setTargetAtTime(targetWind, now, 0.08);

      const targetJet = boosting ? 0.058 : 0.0001;
      jetOscA?.frequency.setTargetAtTime(boosting ? 84 + spdNorm * 32 : 76, now, 0.05);
      jetOscB?.frequency.setTargetAtTime(boosting ? 128 + spdNorm * 48 : 114, now, 0.05);
      jetFilter?.frequency.setTargetAtTime(boosting ? 760 + spdNorm * 420 : 300, now, 0.05);
      jetGain?.gain.setTargetAtTime(targetJet, now, 0.045);
    } catch {
      // Ignore transient WebAudio parameter errors
    }
  }

  function playJump(): void {
    if (!ctx || ctx.state !== "running") return;
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(210, now);
      osc.frequency.exponentialRampToValueAtTime(560, now + 0.16);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.085, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.19);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.2);
    } catch {
      // Ignore
    }
  }

  function playLanding(impact: number): void {
    if (!ctx || ctx.state !== "running") return;
    try {
      const now = ctx.currentTime;
      const amp = clamp(impact, 0.2, 1.5);
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(118, now);
      osc.frequency.exponentialRampToValueAtTime(44, now + 0.14);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.085 * amp, now + 0.014);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.17);

      if (noiseBuffer) {
        const puff = ctx.createBufferSource();
        puff.buffer = noiseBuffer;
        const filter = ctx.createBiquadFilter();
        filter.type = "lowpass";
        filter.frequency.value = 820;
        const nGain = ctx.createGain();
        nGain.gain.setValueAtTime(0.05 * amp, now);
        nGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.13);
        puff.connect(filter);
        filter.connect(nGain);
        nGain.connect(ctx.destination);
        puff.start(now);
        puff.stop(now + 0.14);
      }
    } catch {
      // Ignore
    }
  }

  function playRing(combo: number): void {
    if (!ctx || ctx.state !== "running") return;
    try {
      const now = ctx.currentTime;
      const idx = clamp(Math.floor(Math.max(1, combo) - 1), 0, PENTATONIC_HZ.length - 1);
      const root = PENTATONIC_HZ[idx]!;
      const notes = [root, root * 1.498];
      for (let i = 0; i < notes.length; i++) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const t0 = now + i * 0.045;
        osc.type = i === 0 ? "triangle" : "sine";
        osc.frequency.setValueAtTime(notes[i]!, t0);
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.exponentialRampToValueAtTime(i === 0 ? 0.095 : 0.06, t0 + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.28);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.3);
      }
    } catch {
      // Ignore
    }
  }

  function playSwap(riderIndex: number): void {
    if (!ctx || ctx.state !== "running") return;
    try {
      const now = ctx.currentTime;
      const safeIdx = ((Math.floor(riderIndex) % HERO_SWAP_ROOTS.length) + HERO_SWAP_ROOTS.length) % HERO_SWAP_ROOTS.length;
      const root = HERO_SWAP_ROOTS[safeIdx]!;
      const chord = [root, root * 1.25, root * 1.5];
      for (let i = 0; i < chord.length; i++) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const t0 = now + i * 0.032;
        osc.type = i === 2 ? "triangle" : "sine";
        osc.frequency.setValueAtTime(chord[i]!, t0);
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.exponentialRampToValueAtTime(0.055, t0 + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.2);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.22);
      }
    } catch {
      // Ignore
    }
  }

  function playClear(): void {
    if (!ctx || ctx.state !== "running") return;
    try {
      const now = ctx.currentTime;
      const fanfare = [523.25, 659.25, 783.99, 987.77, 1046.5];
      for (let i = 0; i < fanfare.length; i++) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const t0 = now + i * 0.075;
        osc.type = i % 2 === 0 ? "triangle" : "sine";
        osc.frequency.setValueAtTime(fanfare[i]!, t0);
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.exponentialRampToValueAtTime(0.085, t0 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.48);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.5);
      }
    } catch {
      // Ignore
    }
  }

  return {
    unlock,
    suspend,
    updateContinuous,
    playJump,
    playLanding,
    playRing,
    playSwap,
    playClear,
  };
}
