import { describe, expect, it, vi } from "vitest";
import {
  AUDIO_BUS_DEFAULT_DB,
  SYNTH_CUE_IDS,
  createAudioDirector,
  dbToGain,
  gainToDb,
  type AudioBufferLike,
  type AudioContextLike,
  type AudioNodeLike,
  type AudioParamLike,
} from "./audio-director.js";

type Event = [kind: string, value: number, time: number];

class FakeParam implements AudioParamLike {
  value: number;
  events: Event[] = [];
  constructor(value = 1) {
    this.value = value;
  }
  setValueAtTime(v: number, t: number) {
    this.events.push(["set", v, t]);
    this.value = v;
  }
  linearRampToValueAtTime(v: number, t: number) {
    this.events.push(["linear", v, t]);
  }
  exponentialRampToValueAtTime(v: number, t: number) {
    this.events.push(["exp", v, t]);
  }
  cancelScheduledValues(t: number) {
    this.events.push(["cancel", 0, t]);
  }
}

class FakeNode implements AudioNodeLike {
  outputs: FakeNode[] = [];
  disconnected = false;
  constructor(public kind: string) {}
  connect(dest: AudioNodeLike) {
    this.outputs.push(dest as FakeNode);
    return dest;
  }
  disconnect() {
    this.disconnected = true;
  }
}

class FakeGain extends FakeNode {
  gain = new FakeParam(1);
  constructor() {
    super("gain");
  }
}

class FakeSource extends FakeNode {
  started: number | undefined;
  stopped: number | undefined;
  onended: ((event?: unknown) => void) | null = null;
  type = "sine";
  frequency = new FakeParam(440);
  playbackRate = new FakeParam(1);
  buffer: AudioBufferLike | null = null;
  loop = false;
  start(when = 0) {
    this.started = when;
  }
  stop(when = 0) {
    this.stopped = when;
  }
  end() {
    this.onended?.();
  }
}

function fakeBuffer(duration = 0.5, sampleRate = 48000): AudioBufferLike {
  const length = Math.max(1, Math.round(duration * sampleRate));
  const data = new Float32Array(length);
  return { duration, length, sampleRate, numberOfChannels: 1, getChannelData: () => data };
}

class FakeContext implements AudioContextLike {
  currentTime = 0;
  sampleRate = 8000;
  state = "suspended";
  destination = new FakeNode("destination");
  gains: FakeGain[] = [];
  sources: FakeSource[] = [];
  compressors: Array<FakeNode & {
    threshold: FakeParam; knee: FakeParam; ratio: FakeParam;
    attack: FakeParam; release: FakeParam; reduction: number;
  }> = [];
  filters: Array<FakeNode & { type: string; frequency: FakeParam; Q: FakeParam }> = [];
  closed = false;
  createGain() {
    const g = new FakeGain();
    this.gains.push(g);
    return g;
  }
  createDynamicsCompressor() {
    const c = Object.assign(new FakeNode("compressor"), {
      threshold: new FakeParam(-24), knee: new FakeParam(30), ratio: new FakeParam(12),
      attack: new FakeParam(0.003), release: new FakeParam(0.25), reduction: -1.5,
    });
    this.compressors.push(c);
    return c;
  }
  createOscillator() {
    const s = new FakeSource("oscillator");
    this.sources.push(s);
    return s;
  }
  createBufferSource() {
    const s = new FakeSource("buffer");
    this.sources.push(s);
    return s;
  }
  createBiquadFilter() {
    const f = Object.assign(new FakeNode("biquad"), { type: "lowpass", frequency: new FakeParam(350), Q: new FakeParam(1) });
    this.filters.push(f);
    return f;
  }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    return fakeBuffer(length / sampleRate, sampleRate);
  }
  decodeAudioData = vi.fn(async (_data: ArrayBuffer) => fakeBuffer(1.25));
  async resume() {
    this.state = "running";
  }
  async close() {
    this.closed = true;
    this.state = "closed";
  }
}

function seq(values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length]!;
}

/** Bus gains are the 4 gains connected to master or musicDuck, created after master+duck. */
function graphOf(ctx: FakeContext) {
  const [master, musicDuck, music, sfx, ui, voice] = ctx.gains;
  return { master: master!, musicDuck: musicDuck!, music: music!, sfx: sfx!, ui: ui!, voice: voice!, limiter: ctx.compressors[0]! };
}

describe("AudioDirector shared mixer", () => {
  it("builds four loudness-targeted buses into a -3 dBFS master limiter", () => {
    const ctx = new FakeContext();
    const audio = createAudioDirector({ context: ctx });
    expect(audio.available).toBe(true);
    const g = graphOf(ctx);
    expect(g.limiter.outputs).toEqual([ctx.destination]);
    expect((g.limiter.threshold as FakeParam).value).toBe(-3);
    expect((g.limiter.ratio as FakeParam).value).toBe(20);
    expect(g.master.outputs).toEqual([g.limiter]);
    expect(g.musicDuck.outputs).toEqual([g.master]);
    expect(g.music.outputs).toEqual([g.musicDuck]);
    for (const bus of [g.sfx, g.ui, g.voice]) expect(bus.outputs).toEqual([g.master]);
    expect(gainToDb(g.music.gain.value)).toBeCloseTo(-18, 6);
    expect(gainToDb(g.sfx.gain.value)).toBeCloseTo(-10, 6);
    expect(gainToDb(g.ui.gain.value)).toBeCloseTo(-12, 6);
    expect(gainToDb(g.voice.gain.value)).toBeCloseTo(-6, 6);
    expect(AUDIO_BUS_DEFAULT_DB).toEqual({ music: -18, sfx: -10, ui: -12, voice: -6 });
    const metrics = audio.getAudioMetrics();
    expect(metrics).toMatchObject({
      available: true, unlocked: false, contextState: "suspended", muted: false, limiterThresholdDb: -3,
      limiterReductionDb: -1.5, activeVoices: 0, ducking: false, busDb: { music: -18, sfx: -10, ui: -12, voice: -6 },
    });
    expect(dbToGain(-6)).toBeCloseTo(0.501, 3);
    expect(gainToDb(0)).toBe(-Infinity);
  });

  it("honours custom bus levels, limiter threshold and setBusVolume ramps", () => {
    const ctx = new FakeContext();
    const audio = createAudioDirector({ context: ctx, busDb: { music: -24 }, limiterThresholdDb: -1 });
    const g = graphOf(ctx);
    expect(gainToDb(g.music.gain.value)).toBeCloseTo(-24, 6);
    expect((g.limiter.threshold as FakeParam).value).toBe(-1);
    ctx.currentTime = 2;
    audio.setBusVolume("sfx", -20);
    expect(audio.getBusVolume("sfx")).toBe(-20);
    const last = g.sfx.gain.events.at(-1)!;
    expect(last[0]).toBe("linear");
    expect(gainToDb(last[1])).toBeCloseTo(-20, 6);
    expect(last[2]).toBeCloseTo(2.05, 6);
    expect(() => audio.setBusVolume("master" as never, 0)).toThrow(/Unknown audio bus/);
  });

  it("unlocks on first gesture by resuming and starting a silent buffer", async () => {
    const ctx = new FakeContext();
    const audio = createAudioDirector({ context: ctx });
    await expect(audio.unlock()).resolves.toBe(true);
    expect(ctx.state).toBe("running");
    const primer = ctx.sources.at(-1)!;
    expect(primer.started).toBe(0);
    expect(primer.outputs).toEqual([graphOf(ctx).master]);
    expect(audio.getAudioMetrics().unlocked).toBe(true);
  });

  it("keeps inspection and preferences gesture-free and primes an owned context once", async () => {
    const context = new FakeContext();
    const createContext = vi.fn(() => context);
    const audio = createAudioDirector({ createContext });
    audio.setMuted(true);
    audio.setBusVolume("sfx", -20);
    expect(audio.getAudioMetrics()).toMatchObject({ available: false, muted: true });
    expect(createContext).not.toHaveBeenCalled();
    await expect(Promise.all([audio.unlock(), audio.unlock()])).resolves.toEqual([true, true]);
    expect(createContext).toHaveBeenCalledOnce();
    await audio.unlock();
    expect(context.sources).toHaveLength(1);
    context.sources[0]!.end();
    expect(context.sources[0]!.disconnected).toBe(true);
    expect(context.sources[0]!.onended).toBeNull();
    await audio.dispose();
  });

  it("plays registered buffers through their bus with pitch jitter and non-repeating variation pools", () => {
    const ctx = new FakeContext();
    const audio = createAudioDirector({ context: ctx, random: seq([0.0, 0.0, 0.0, 0.0]) });
    const a = fakeBuffer(0.2);
    const b = fakeBuffer(0.3);
    audio.registerBuffer("coin", [a, b], { bus: "sfx", gainDb: -2, pitchJitter: 2 });
    expect(audio.has("coin")).toBe(true);
    const h1 = audio.play("coin");
    expect(h1).toMatchObject({ id: "coin", bus: "sfx" });
    const src1 = ctx.sources.at(-1)!;
    const voiceGain1 = ctx.gains.at(-1)!;
    expect(voiceGain1.outputs).toEqual([graphOf(ctx).sfx]);
    expect(gainToDb(voiceGain1.gain.value)).toBeCloseTo(-2, 6);
    // First play picks index 0 (a), then jitter random 0.0 → -2 semitones; second play skips lastIndex=0 → b.
    expect(src1.buffer).toBe(a);
    expect(src1.playbackRate.value).toBeCloseTo(Math.pow(2, -2 / 12), 6);
    audio.play("coin");
    const src2 = ctx.sources.at(-1)!;
    expect(src2.buffer).toBe(b); // never repeats the previous variation immediately
    expect(audio.getAudioMetrics()).toMatchObject({ activeVoices: 2, playedCount: 2, registeredIds: ["coin"] });
    src1.end();
    expect(audio.getAudioMetrics().activeVoices).toBe(1);
    expect(voiceGain1.disconnected).toBe(true);
    h1!.stop();
    expect(audio.play("missing")).toBeNull();
    expect(() => audio.registerBuffer(" ", a)).toThrow(/non-empty id/);
    expect(() => audio.registerBuffer("x", [])).toThrow(/at least one/);
    expect(() => audio.registerBuffer("x", a, { bus: "nope" as never })).toThrow(/Unknown audio bus/);
  });

  it("caps concurrent voices and counts dropped plays", () => {
    const ctx = new FakeContext();
    const audio = createAudioDirector({ context: ctx, maxVoices: 2 });
    audio.registerBuffer("thud", fakeBuffer(1));
    expect(audio.play("thud")).not.toBeNull();
    expect(audio.play("thud")).not.toBeNull();
    expect(audio.play("thud")).toBeNull();
    expect(audio.getAudioMetrics()).toMatchObject({ activeVoices: 2, droppedVoices: 1, maxVoices: 2 });
    audio.stopAll();
    expect(audio.getAudioMetrics().activeVoices).toBe(0);
  });

  it("ducks music with attack/hold/release and lets deeper ducks win", () => {
    const ctx = new FakeContext();
    const audio = createAudioDirector({ context: ctx });
    const duck = graphOf(ctx).musicDuck.gain;
    ctx.currentTime = 1;
    audio.duckMusic(10, 0.5, 0.5);
    const events = duck.events.slice(-5);
    expect(events[0]).toEqual(["cancel", 0, 1]);
    expect(events[2]![0]).toBe("linear");
    expect(gainToDb(events[2]![1])).toBeCloseTo(-10, 6);
    expect(events[2]![2]).toBeCloseTo(1.03, 6);
    expect(events[3]![2]).toBeCloseTo(1.53, 6);
    expect(events[4]).toEqual(["linear", 1, expect.closeTo(2.03, 6)]);
    ctx.currentTime = 1.2;
    expect(audio.getAudioMetrics()).toMatchObject({ ducking: true, duckDepthDb: 10 });
    audio.duckMusic(4, 0.1, 0.2); // shallower request keeps the deeper duck and its hold
    expect(audio.getAudioMetrics().duckDepthDb).toBe(10);
    ctx.currentTime = 1.78; // halfway through the release ramp
    expect(audio.getAudioMetrics().duckDepthDb).toBeCloseTo(5, 3);
    ctx.currentTime = 3;
    expect(audio.getAudioMetrics()).toMatchObject({ ducking: false, duckDepthDb: 0 });
  });

  it("auto-ducks music while voice-bus clips play", () => {
    const ctx = new FakeContext();
    const audio = createAudioDirector({ context: ctx });
    audio.registerBuffer("line", fakeBuffer(2), { bus: "voice" });
    audio.play("line");
    expect(audio.getAudioMetrics()).toMatchObject({ ducking: false });
    ctx.currentTime = 0.5;
    expect(audio.getAudioMetrics()).toMatchObject({ ducking: true, duckDepthDb: 6 });
    const off = createAudioDirector({ context: new FakeContext(), autoDuckOnVoiceDb: false });
    off.registerBuffer("line", fakeBuffer(2), { bus: "voice" });
    off.play("line");
    expect(off.getAudioMetrics().duckDepthDb).toBe(0);
  });

  it("synthesizes every procedural cue with zero assets and scales with intensity", () => {
    const ctx = new FakeContext();
    const audio = createAudioDirector({ context: ctx, random: () => 0.5 });
    for (const cue of SYNTH_CUE_IDS) {
      const before = ctx.sources.length;
      const handle = audio.playSynthCue(cue, 0.8);
      expect(handle?.id).toBe(`synth:${cue}`);
      expect(ctx.sources.length).toBeGreaterThan(before);
      for (const s of ctx.sources.slice(before)) {
        expect(s.started).toBeTypeOf("number");
        expect(s.stopped!).toBeGreaterThan(s.started!);
      }
    }
    expect(audio.getAudioMetrics().synthCueCount).toBe(SYNTH_CUE_IDS.length);
    expect(audio.playSynthCue("confirm")?.bus).toBe("ui");
    expect(audio.playSynthCue("hit", 1, { bus: "voice" })?.bus).toBe("voice");
    // Unknown ids that name a cue fall back to the synth.
    expect(audio.play("explosion")?.id).toBe("synth:explosion");
    expect(() => audio.playSynthCue("laser" as never)).toThrow(/Unknown synth cue/);

    const quiet = new FakeContext();
    createAudioDirector({ context: quiet, random: () => 0.5 }).playSynthCue("jump", 0);
    const loud = new FakeContext();
    createAudioDirector({ context: loud, random: () => 0.5 }).playSynthCue("jump", 1);
    const peak = (c: FakeContext) => Math.max(...c.gains.flatMap((g) => g.gain.events.filter((e) => e[0] === "linear").map((e) => e[1])));
    expect(peak(loud)).toBeGreaterThan(peak(quiet));
  });

  it("mutes via the master fader and reports state", () => {
    const ctx = new FakeContext();
    const audio = createAudioDirector({ context: ctx, muted: true });
    const master = graphOf(ctx).master.gain;
    expect(master.value).toBe(0);
    expect(audio.isMuted()).toBe(true);
    audio.setMuted(false);
    expect(master.events.at(-1)).toEqual(["linear", 1, expect.closeTo(0.05, 6)]);
    audio.setMuted(true);
    expect(master.events.at(-1)![1]).toBe(0);
    expect(audio.getAudioMetrics().muted).toBe(true);
  });

  it("loads URLs through fetch + decodeAudioData and fails soft", async () => {
    const ctx = new FakeContext();
    const fetch = vi.fn(async (url: string) => ({
      ok: !url.includes("404"), status: url.includes("404") ? 404 : 200, arrayBuffer: async () => new ArrayBuffer(8),
    }));
    const audio = createAudioDirector({ context: ctx, fetch });
    await expect(audio.loadUrl("theme", "/audio/theme.ogg", { bus: "music", loop: true })).resolves.toBe(true);
    expect(ctx.decodeAudioData).toHaveBeenCalledOnce();
    const h = audio.play("theme");
    expect(h?.bus).toBe("music");
    expect(ctx.sources.at(-1)!.loop).toBe(true);
    await expect(audio.loadUrl("x", "/audio/404.ogg")).resolves.toBe(false);
    ctx.decodeAudioData.mockRejectedValueOnce(new Error("bad data"));
    await expect(audio.loadUrl("y", "/audio/bad.ogg")).resolves.toBe(false);
    expect(audio.has("y")).toBe(false);
  });

  it("degrades safely without Web Audio", async () => {
    const silent = createAudioDirector({ context: null });
    expect(silent.available).toBe(false);
    await expect(silent.unlock()).resolves.toBe(false);
    silent.registerBuffer("coin", fakeBuffer());
    expect(silent.play("coin")).toBeNull();
    expect(silent.playSynthCue("jump")).toBeNull();
    expect(() => silent.duckMusic()).not.toThrow();
    expect(() => silent.setMuted(true)).not.toThrow();
    silent.setBusVolume("music", -30);
    expect(silent.getBusVolume("music")).toBe(-30);
    await expect(silent.loadUrl("a", "/a.ogg")).resolves.toBe(false);
    expect(silent.getAudioMetrics()).toMatchObject({ available: false, contextState: "unavailable", muted: true });

    // Default factory in Node: no AudioContext global → silent, no throw.
    expect(createAudioDirector().available).toBe(false);
    // Throwing factories are contained too.
    expect(createAudioDirector({ createContext: () => { throw new Error("blocked"); } }).available).toBe(false);
  });

  it("disposes owned contexts and only disconnects its graph from borrowed contexts", async () => {
    const ctx = new FakeContext();
    const audio = createAudioDirector({ createContext: () => ctx });
    audio.playSynthCue("alarm", 1);
    await audio.dispose();
    expect(ctx.closed).toBe(true);
    expect(audio.getAudioMetrics()).toMatchObject({ available: false, activeVoices: 0, contextState: "closed" });
    expect(audio.playSynthCue("jump")).toBeNull();

    const shared = new FakeContext();
    const borrowed = createAudioDirector({ context: shared });
    const other = createAudioDirector({ context: shared });
    await other.unlock();
    await borrowed.dispose();
    expect(shared.closed).toBe(false);
    expect(other.playSynthCue("jump")).not.toBeNull();
    await other.dispose();
  });

  it("tracks per-cue provenance (asset/fallback/muted/blocked) and emits playback fallback warnings on decode failure", async () => {
    const ctx = new FakeContext();
    const fallbacks: Array<{ cueId: string; label: string; fallbackReason: string; warningMessage: string }> = [];
    const fetch = vi.fn(async (url: string) => ({
      ok: !url.includes("404"),
      status: url.includes("404") ? 404 : 200,
      arrayBuffer: async () => new ArrayBuffer(16),
    }));
    const audio = createAudioDirector({
      context: ctx,
      fetch,
      cueLabels: { heavy_hit: "重击", bgm: "主旋律" },
      onPlaybackFallback: (ev) => {
        fallbacks.push({
          cueId: ev.cueId,
          label: ev.label,
          fallbackReason: ev.fallbackReason,
          warningMessage: ev.warningMessage,
        });
      },
    });

    // Load succeeds while context is still suspended -> loaded=true, unlocked=false
    await expect(audio.loadUrl("bgm", "/audio/bgm.mp3", { bus: "music", loop: true })).resolves.toBe(true);
    expect(audio.getAudioProvenanceSnapshot()).toMatchObject({
      unlocked: false,
      cues: {
        bgm: { cueId: "bgm", loaded: true, unlocked: false, assetPath: "/audio/bgm.mp3" },
      },
    });

    // Decode failure emits exact Chinese warning immediately
    ctx.decodeAudioData.mockRejectedValueOnce(new Error("corrupt audio"));
    await expect(audio.loadUrl("heavy_hit", "/audio/heavy_hit.mp3")).resolves.toBe(false);
    expect(fallbacks).toContainEqual({
      cueId: "heavy_hit",
      label: "重击",
      fallbackReason: "asset_decode_failed",
      warningMessage: "本局的「重击」音效读取失败，暂用内置音效。",
    });
    expect(audio.getAudioProvenanceSnapshot().cues.heavy_hit).toMatchObject({
      source: "fallback",
      loaded: false,
      fallbackReason: "asset_decode_failed",
    });

    // Unlock and play verified buffer -> source="asset"; synth cue -> source="fallback"; muted -> source="muted"
    await audio.unlock();
    audio.play("bgm");
    expect(audio.getAudioProvenanceSnapshot().cues.bgm).toMatchObject({
      source: "asset",
      loaded: true,
      unlocked: true,
    });

    audio.playSynthCue("jump");
    expect(audio.getAudioProvenanceSnapshot().cues.jump).toMatchObject({
      source: "fallback",
      fallbackReason: "synth_fallback",
    });

    audio.setMuted(true);
    audio.play("bgm");
    expect(audio.getAudioProvenanceSnapshot().cues.bgm?.source).toBe("muted");

    await audio.dispose();
  });

  it("binds playback to the last scheduled buffer and rejects stale loads and digest substitutions", async () => {
    const { createHash } = await import("node:crypto");
    const bytes = new Uint8Array([3, 5, 8, 13]);
    const assetSha256 = createHash("sha256").update(bytes).digest("hex");
    let resolveOld!: (value: { ok: boolean; arrayBuffer(): Promise<ArrayBuffer> }) => void;
    const older = new Promise<{ ok: boolean; arrayBuffer(): Promise<ArrayBuffer> }>((resolve) => { resolveOld = resolve; });
    const ctx = new FakeContext();
    const audio = createAudioDirector({
      context: ctx,
      cueAssetDigests: { hit: assetSha256, bgm: assetSha256 },
      fetch: async (url) => url === "/old.wav" ? older : {
        ok: true,
        arrayBuffer: async () => url === "/right.wav" ? bytes.slice().buffer : new Uint8Array([2, 3, 5]).buffer,
      },
    });
    const stale = audio.loadUrl("hit", "/old.wav");
    expect(await audio.loadUrl("hit", "/right.wav")).toBe(true);
    resolveOld({ ok: true, arrayBuffer: async () => bytes.slice().buffer });
    expect(await stale).toBe(false);
    expect(await audio.loadUrl("bgm", "/ElevenLabs.mp3", { bus: "music" })).toBe(false);
    await audio.unlock();
    expect(audio.getAudioProvenanceSnapshot().cues.hit).toMatchObject({
      source: "blocked", loaded: true, unlocked: true, assetPlayCount: 0,
    });
    audio.play("hit");
    expect(audio.getAudioProvenanceSnapshot().cues.hit).toMatchObject({
      source: "asset", assetPath: "/right.wav", assetSha256, assetPlayCount: 1,
    });
    expect(audio.getAudioProvenanceSnapshot().cues.bgm).toMatchObject({
      source: "blocked", loaded: false, fallbackReason: "asset_digest_mismatch",
    });
    audio.registerBuffer("hit", fakeBuffer());
    audio.play("hit");
    expect(audio.getAudioProvenanceSnapshot().cues.hit?.assetSha256).toBeUndefined();
    await audio.dispose();
  });

  it("resets per-run telemetry counters via resetMetrics() without disturbing unlock state or loaded buffers", async () => {
    const ctx = new FakeContext();
    const audio = createAudioDirector({ context: ctx, maxVoices: 2 });
    audio.registerBuffer("coin", fakeBuffer(0.5), { bus: "sfx" });
    await expect(audio.unlock()).resolves.toBe(true);

    expect(audio.play("coin")).not.toBeNull();
    expect(audio.playSynthCue("confirm", 0.6)).not.toBeNull();
    expect(audio.play("coin")).toBeNull(); // dropped due to maxVoices: 2

    expect(audio.getAudioMetrics()).toMatchObject({
      unlocked: true,
      contextState: "running",
      playedCount: 2,
      synthCueCount: 1,
      lastCue: "synth:confirm",
      registeredIds: ["coin"],
    });
    expect(audio.getAudioMetrics().droppedVoices).toBeGreaterThanOrEqual(1);
    expect(audio.getAudioProvenanceSnapshot().cues.coin?.assetPlayCount).toBe(1);

    audio.resetMetrics();

    expect(audio.getAudioMetrics()).toMatchObject({
      available: true,
      unlocked: true,
      contextState: "running",
      playedCount: 0,
      synthCueCount: 0,
      droppedVoices: 0,
      lastCue: null,
      registeredIds: ["coin"],
    });
    expect(audio.has("coin")).toBe(true);
    expect(audio.getAudioProvenanceSnapshot().cues.coin).toMatchObject({
      loaded: true,
      unlocked: true,
      assetPlayCount: 0,
      fallbackPlayCount: 0,
    });
    expect(audio.getAudioProvenanceSnapshot().cues.confirm).toBeUndefined();

    // Subsequent playback still uses the loaded buffer and counts cleanly from zero.
    audio.stopAll();
    expect(audio.play("coin")).not.toBeNull();
    expect(audio.getAudioMetrics()).toMatchObject({
      unlocked: true,
      playedCount: 1,
      synthCueCount: 0,
      droppedVoices: 0,
      lastCue: "coin",
    });
    await audio.dispose();
  });

  it("supports optional resetMetrics on stopAll({ resetMetrics: true }) while keeping default stopAll() counters intact", async () => {
    const ctx = new FakeContext();
    const audio = createAudioDirector({ context: ctx, maxVoices: 1 });
    audio.registerBuffer("boost", fakeBuffer(0.8), { bus: "sfx" });
    await expect(audio.unlock()).resolves.toBe(true);

    expect(audio.play("boost")).not.toBeNull();
    expect(audio.play("boost")).toBeNull(); // dropped
    const beforeStop = audio.getAudioMetrics();
    expect(beforeStop).toMatchObject({
      activeVoices: 1,
      playedCount: 1,
      lastCue: "boost",
    });
    expect(beforeStop.droppedVoices).toBeGreaterThanOrEqual(1);

    // Default stopAll() stops active voices without clearing metrics.
    audio.stopAll();
    expect(audio.getAudioMetrics()).toMatchObject({
      activeVoices: 0,
      playedCount: 1,
      droppedVoices: beforeStop.droppedVoices,
      lastCue: "boost",
    });

    // stopAll({ resetMetrics: true }) stops active voices AND resets metrics while preserving unlock/buffers.
    expect(audio.playSynthCue("hit", 0.7)).not.toBeNull();
    expect(audio.play("boost")).toBeNull();
    audio.stopAll({ resetMetrics: true });
    expect(audio.getAudioMetrics()).toMatchObject({
      available: true,
      unlocked: true,
      contextState: "running",
      activeVoices: 0,
      playedCount: 0,
      synthCueCount: 0,
      droppedVoices: 0,
      lastCue: null,
      registeredIds: ["boost"],
    });
    expect(audio.has("boost")).toBe(true);
    await audio.dispose();
  });
});
