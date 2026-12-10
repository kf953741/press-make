import { clamp, randomFor } from "./terrain";
import type { Rider } from "./ride";

export function createRideAudio() {
  let ctx: AudioContext | undefined;
  let volume: GainNode;
  let windFilter: BiquadFilterNode;
  let wind: GainNode;
  let powder: GainNode;
  let hissFilter: BiquadFilterNode;
  let muted = false;
  let lastGrounded = true;
  let lastRail = false;
  let lastPosts = 0;
  let lastPhase: Rider["phase"] = "menu";

  function initialize() {
    if (ctx) return;
    ctx = new AudioContext();
    volume = ctx.createGain();
    volume.gain.value = muted ? 0 : .60;
    volume.connect(ctx.destination);
    const noise = ctx.createBuffer(1, ctx.sampleRate * 3, ctx.sampleRate);
    const buffer = noise.getChannelData(0);
    const rng = randomFor(44);
    let memory = 0;
    for (let i = 0; i < buffer.length; i++) {
      const next = rng() * 2 - 1;
      memory = .89 * memory + .11 * next;
      buffer[i] = .69 * next + .31 * memory;
    }
    const src = ctx.createBufferSource();
    src.buffer = noise;
    src.loop = true;
    windFilter = ctx.createBiquadFilter();
    windFilter.type = "lowpass";
    windFilter.frequency.value = 450;
    wind = ctx.createGain();
    wind.gain.value = .007;
    src.connect(windFilter).connect(wind).connect(volume);

    hissFilter = ctx.createBiquadFilter();
    hissFilter.type = "bandpass";
    hissFilter.frequency.value = 700;
    hissFilter.Q.value = .52;
    powder = ctx.createGain();
    powder.gain.value = 0;
    src.connect(hissFilter).connect(powder).connect(volume);
    src.start();
  }

  function cue(time: number, freq: number, target: number, duration: number, amplitude: number, kind: OscillatorType = "sine") {
    if (!ctx) return;
    const wave = ctx.createOscillator();
    const envelope = ctx.createGain();
    wave.type = kind;
    wave.frequency.setValueAtTime(freq, time);
    wave.frequency.exponentialRampToValueAtTime(target, time + duration * .82);
    envelope.gain.setValueAtTime(.0001, time);
    envelope.gain.exponentialRampToValueAtTime(amplitude, time + .017);
    envelope.gain.exponentialRampToValueAtTime(.0001, time + duration);
    wave.connect(envelope).connect(volume);
    wave.start(time);
    wave.stop(time + duration + .015);
    wave.onended = () => { wave.disconnect(); envelope.disconnect(); };
  }

  return {
    engage() {
      if (muted) return;
      try {
        initialize();
        if (ctx?.state === "suspended") void ctx.resume().catch(() => {});
      } catch { /* Audio is optional on browser configurations with no AudioContext. */ }
    },
    setMuted(next: boolean) {
      muted = next;
      if (ctx) volume.gain.setTargetAtTime(muted ? 0 : .60, ctx.currentTime, .07);
    },
    frame(state: Rider) {
      const enabled = state.phase === "playing";
      if (ctx?.state === "running") {
        const now = ctx.currentTime;
        const intensity = enabled ? clamp(state.speed / 39, 0, 1) : 0;
        windFilter.frequency.setTargetAtTime(410 + 1120 * intensity + (state.boosting ? 420 : 0), now, .14);
        wind.gain.setTargetAtTime(.016 + .135 * intensity + (state.boosting ? .10 : 0), now, .14);
        hissFilter.frequency.setTargetAtTime(state.rail ? 2010 : 430 + intensity * 960, now, .09);
        powder.gain.setTargetAtTime(enabled && (state.grounded || state.rail) ? intensity * (state.rail ? .088 : .06 + .13 * Math.abs(state.lean)) : 0, now, .08);

        if (enabled && state.rail && !lastRail) cue(now, 560, 710, .17, .035, "triangle");
        if (enabled && state.grounded && !lastGrounded && state.compression > .38) cue(now, 129, 46, .18, .058, "triangle");
        if (enabled && state.passed > lastPosts) {
          cue(now, 626, 618, .23, .063);
          cue(now + .115, 935, 927, .31, .044);
        }
        if (state.phase === "cleared" && lastPhase !== "cleared") {
          cue(now, 493, 489, .33, .055);
          cue(now + .16, 622, 619, .32, .052);
          cue(now + .32, 739, 737, .48, .050);
        }
      }
      lastGrounded = state.grounded;
      lastRail = state.rail !== null;
      lastPosts = state.passed;
      lastPhase = state.phase;
    },
  };
}
