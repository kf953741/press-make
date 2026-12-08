import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCombatAudioSynth,
  createOriginalThreeGame,
  createThreeAudioBridge,
  resolveFallbackCombatCue,
  type CombatAudioNodeLike,
  type CombatOscillatorLike,
  type OriginalGameAudioTelemetry,
  type ThreeAudioBufferSourceLike,
  type ThreeAudioContextLike,
  type ThreeAudioGainNodeLike,
  type ThreeAudioParamLike,
} from "./index.js";

function createMockThreeAudioContext(initialState: AudioContextState = "running") {
  let state: AudioContextState = initialState;
  let currentTime = 1.0;
  let createdNodes = 0;
  let disconnectedNodes = 0;
  let mockSamples: number[] = [0];
  const activeSources: Array<{
    kind: "buffer" | "osc";
    loop?: boolean;
    buffer?: AudioBuffer | null;
    playbackRate?: ThreeAudioParamLike;
    onended: (() => void) | null;
    stopped: boolean;
    startCalls: number[];
    stopCalls: Array<number | undefined>;
  }> = [];
  const gainNodes: Array<ThreeAudioGainNodeLike & {
    setValueCalls: Array<[number, number]>;
    linearRampCalls: Array<[number, number]>;
    expRampCalls: Array<[number, number]>;
    cancelCalls: number[];
  }> = [];

  const makeParam = (initial = 0) => {
    const setValueCalls: Array<[number, number]> = [];
    const linearRampCalls: Array<[number, number]> = [];
    const expRampCalls: Array<[number, number]> = [];
    const cancelCalls: number[] = [];
    const param: ThreeAudioParamLike & {
      setValueCalls: Array<[number, number]>;
      linearRampCalls: Array<[number, number]>;
      expRampCalls: Array<[number, number]>;
      cancelCalls: number[];
    } = {
      value: initial,
      setValueCalls,
      linearRampCalls,
      expRampCalls,
      cancelCalls,
      setValueAtTime: vi.fn((value: number, startTime: number) => {
        param.value = value;
        setValueCalls.push([value, startTime]);
      }),
      linearRampToValueAtTime: vi.fn((value: number, endTime: number) => {
        linearRampCalls.push([value, endTime]);
      }),
      exponentialRampToValueAtTime: vi.fn((value: number, endTime: number) => {
        expRampCalls.push([value, endTime]);
      }),
      cancelScheduledValues: vi.fn((cancelTime: number) => {
        cancelCalls.push(cancelTime);
      }),
    };
    return param;
  };

  const makeNode = (): CombatAudioNodeLike => {
    createdNodes += 1;
    let disconnected = false;
    return {
      connect: vi.fn(),
      disconnect: vi.fn(() => {
        if (!disconnected) {
          disconnected = true;
          disconnectedNodes += 1;
        }
      }),
    };
  };

  const makeAudioBuffer = (len = 256, sr = 44100): AudioBuffer => {
    const data = new Float32Array(len);
    return {
      length: len,
      sampleRate: sr,
      duration: len / sr,
      numberOfChannels: 1,
      getChannelData: () => data,
    } as unknown as AudioBuffer;
  };

  const decodeAudioData = vi.fn(async (data: ArrayBuffer) => {
    const view = new Uint8Array(data);
    // Convention for tests: first byte 0xff means corrupt audio payload
    if (view.length === 0 || view[0] === 0xff) {
      throw new Error("EncodingError: Unable to decode audio data");
    }
    return makeAudioBuffer(Math.max(128, view.length * 16), 44100);
  });

  const ctx: ThreeAudioContextLike = {
    get currentTime() {
      return currentTime;
    },
    sampleRate: 44100,
    get state() {
      return state;
    },
    destination: { connect: vi.fn(), disconnect: vi.fn() },
    resume: vi.fn(async () => {
      state = "running";
    }),
    suspend: vi.fn(async () => {
      state = "suspended";
    }),
    close: vi.fn(async () => {
      state = "closed";
    }),
    createOscillator(): CombatOscillatorLike {
      const base = makeNode();
      const record = {
        kind: "osc" as const,
        onended: null as (() => void) | null,
        stopped: false,
        startCalls: [] as number[],
        stopCalls: [] as Array<number | undefined>,
      };
      const src: CombatOscillatorLike = {
        ...base,
        type: "sine",
        frequency: makeParam(440),
        get onended() {
          return record.onended;
        },
        set onended(fn) {
          record.onended = fn;
        },
        start: vi.fn((when = 0) => {
          record.startCalls.push(when);
        }),
        stop: vi.fn((when?: number) => {
          record.stopped = true;
          record.stopCalls.push(when);
        }),
      };
      activeSources.push(record);
      return src;
    },
    createGain(): ThreeAudioGainNodeLike {
      const param = makeParam(1);
      const node = Object.assign(makeNode(), {
        gain: param,
        setValueCalls: param.setValueCalls,
        linearRampCalls: param.linearRampCalls,
        expRampCalls: param.expRampCalls,
        cancelCalls: param.cancelCalls,
      });
      gainNodes.push(node);
      return node;
    },
    createBiquadFilter() {
      return {
        ...makeNode(),
        type: "lowpass" as BiquadFilterType,
        frequency: makeParam(1000),
        Q: makeParam(1),
      };
    },
    createBuffer(_ch: number, len: number, sr: number) {
      return makeAudioBuffer(len, sr);
    },
    createBufferSource(): ThreeAudioBufferSourceLike {
      const base = makeNode();
      const playbackRate = makeParam(1);
      const record = {
        kind: "buffer" as const,
        loop: false,
        buffer: null as AudioBuffer | null,
        playbackRate,
        onended: null as (() => void) | null,
        stopped: false,
        startCalls: [] as number[],
        stopCalls: [] as Array<number | undefined>,
      };
      const src: ThreeAudioBufferSourceLike = {
        ...base,
        get buffer() {
          return record.buffer;
        },
        set buffer(b) {
          record.buffer = b;
        },
        get loop() {
          return record.loop;
        },
        set loop(v) {
          record.loop = Boolean(v);
        },
        playbackRate,
        get onended() {
          return record.onended;
        },
        set onended(fn) {
          record.onended = fn;
        },
        start: vi.fn((when = 0) => {
          record.startCalls.push(when);
        }),
        stop: vi.fn((when?: number) => {
          record.stopped = true;
          record.stopCalls.push(when);
        }),
      };
      activeSources.push(record);
      return src;
    },
    createDynamicsCompressor() {
      return makeNode();
    },
    createAnalyser() {
      return {
        ...makeNode(),
        fftSize: 256,
        getFloatTimeDomainData(array: Float32Array<ArrayBuffer>) {
          array.fill(0);
          for (let i = 0; i < Math.min(array.length, mockSamples.length); i++) {
            array[i] = mockSamples[i]!;
          }
        },
      };
    },
    decodeAudioData,
  };

  return {
    ctx,
    decodeAudioData,
    gainNodes,
    activeSources,
    advanceTime(deltaSec: number) {
      currentTime += deltaSec;
    },
    setOutputPeak(peak: number) {
      mockSamples = [peak];
    },
    setOutputSamples(samples: number[]) {
      mockSamples = samples;
    },
    finishNonLoopingSources() {
      for (const src of activeSources) {
        if (!src.stopped && !src.loop && src.onended) {
          const cb = src.onended;
          src.onended = null;
          cb();
        }
      }
    },
    getNodeCounts() {
      return { createdNodes, disconnectedNodes };
    },
  };
}

function makeFakeBytes(marker: number, length = 32): ArrayBuffer {
  const arr = new Uint8Array(length);
  arr[0] = marker;
  for (let i = 1; i < length; i++) arr[i] = (marker + i) & 0xff;
  return arr.buffer;
}

describe("createThreeAudioBridge — 3D BGM/SFX bridge, ducking, fallback & telemetry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("maps semantic cue IDs deterministically onto fallback combat voices", () => {
    expect(resolveFallbackCombatCue("swing")).toBe("swing");
    expect(resolveFallbackCombatCue("hit")).toBe("hit");
    expect(resolveFallbackCombatCue("heavy_skill")).toBe("heavy_skill");
    expect(resolveFallbackCombatCue("kill_announce")).toBe("kill_announce");
    expect(resolveFallbackCombatCue("ult")).toBe("heavy_skill");
    expect(resolveFallbackCombatCue("meteor_blast")).toBe("heavy_skill");
    expect(resolveFallbackCombatCue("victory")).toBe("kill_announce");
    expect(resolveFallbackCombatCue("coin_pickup")).toBe("kill_announce");
    expect(resolveFallbackCombatCue("dash")).toBe("swing");
    expect(resolveFallbackCombatCue("shield_clink")).toBe("hit");
    expect(resolveFallbackCombatCue("custom", "heavy_skill")).toBe("heavy_skill");
  });

  it("degrades with zero errors in headless Node without AudioContext or fetch", async () => {
    const audio = createThreeAudioBridge({
      bgmUrl: "assets/audio/bgm-arena.mp3",
      sfxUrls: { hit: "assets/audio/sfx-hit.mp3" },
    });

    await expect(audio.unlock()).resolves.toBeUndefined();
    expect(audio.playSfx("hit")).toBe(false);
    expect(audio.startBgm()).toBe(false);
    expect(audio.getAudioTelemetry()).toEqual({
      audioMuted: false,
      audioUnlocked: false,
      audioContextState: "unavailable",
      audioCueCount: 0,
      audioPeakDelta: 0,
      audioOutputPeak: 0,
    });
    expect(audio.getStats()).toMatchObject({
      available: false,
      unlocked: false,
      bgmLoaded: false,
      bgmPlaying: false,
      cueCount: 1,
      playedCount: 0,
    });
    expect(() => audio.reset()).not.toThrow();
    expect(() => audio.dispose()).not.toThrow();
  });

  it("unlocks on demand, loops BGM with smooth fade-in, plays decoded SFX with pitch jitter & ducks BGM", async () => {
    const mock = createMockThreeAudioContext("suspended");
    const factory = vi.fn(() => mock.ctx);
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith("bgm-arena.mp3")) return makeFakeBytes(1, 64);
      if (url.endsWith("sfx-swing.mp3")) return makeFakeBytes(2, 32);
      if (url.endsWith("sfx-hit.mp3")) return makeFakeBytes(3, 32);
      if (url.endsWith("sfx-ult.mp3")) return makeFakeBytes(4, 48);
      return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    });

    const audio = createThreeAudioBridge({
      bgmUrl: "assets/audio/bgm-arena.mp3",
      bgmVolume: 0.34,
      bgmFadeInSec: 0.4,
      duckDurationSec: 0.45,
      duckLevel: 0.3,
      sfxUrls: {
        swing: "assets/audio/sfx-swing.mp3",
        hit: "assets/audio/sfx-hit.mp3",
        ult: "assets/audio/sfx-ult.mp3",
      },
      seed: 1234,
      audioContextFactory: factory,
      fetcher,
    });

    // Strict autoplay gate before unlock()
    expect(audio.playSfx("hit")).toBe(false);
    expect(factory).not.toHaveBeenCalled();

    // Unlock resumes context and starts loading assets
    await audio.unlock();
    await audio.preload();

    expect(factory).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(mock.decodeAudioData).toHaveBeenCalledTimes(4);

    // BGM is looping and faded in smoothly (gainNodes[1] is bgmGain: master=0, bgm=1, sfx=2)
    const bgmGain = mock.gainNodes[1]!;
    expect(audio.getStats().bgmLoaded).toBe(true);
    expect(audio.getStats().bgmPlaying).toBe(true);
    const bgmSrc = mock.activeSources.find((s) => s.loop === true);
    expect(bgmSrc).toBeDefined();
    expect(bgmGain.setValueCalls[0]).toEqual([0.0001, 1.0]);
    expect(bgmGain.linearRampCalls[0]?.[0]).toBeCloseTo(0.34, 5);
    expect(bgmGain.linearRampCalls[0]?.[1]).toBeCloseTo(1.4, 5);

    // Play decoded SFX with pitch jitter
    mock.advanceTime(0.6); // t = 1.6
    expect(audio.playSfx("swing", { volume: 0.9, pitchJitter: 0.08 })).toBe(true);
    expect(audio.playSfx("hit", { volume: 1.0, pitchJitter: 0.08 })).toBe(true);

    const sfxBufferSources = mock.activeSources.filter((s) => s.kind === "buffer" && !s.loop);
    expect(sfxBufferSources).toHaveLength(2);
    const rateA = sfxBufferSources[0]!.playbackRate!.value;
    const rateB = sfxBufferSources[1]!.playbackRate!.value;
    expect(rateA).toBeGreaterThanOrEqual(0.92);
    expect(rateA).toBeLessThanOrEqual(1.08);
    expect(rateB).toBeGreaterThanOrEqual(0.92);
    expect(rateB).toBeLessThanOrEqual(1.08);
    expect(rateA).not.toBe(rateB);

    // Trigger ultimate with duckBgm: true -> ducks BGM smoothly and schedules restore at t + 0.45s
    mock.advanceTime(0.2); // t = 1.8
    const rampsBeforeDuck = bgmGain.linearRampCalls.length;
    expect(audio.playSfx("ult", { volume: 1.2, duckBgm: true })).toBe(true);
    const duckRamps = bgmGain.linearRampCalls.slice(rampsBeforeDuck);
    expect(duckRamps).toHaveLength(2);
    expect(duckRamps[0]![0]).toBeCloseTo(0.34 * 0.3, 5);
    expect(duckRamps[0]![1]).toBeCloseTo(1.83, 5);
    expect(duckRamps[1]![0]).toBeCloseTo(0.34, 5);
    expect(duckRamps[1]![1]).toBeCloseTo(2.25, 5);
    expect(audio.getStats()).toMatchObject({
      bufferPlayedCount: 3,
      fallbackPlayedCount: 0,
      duckCount: 1,
      lastCue: "ult",
    });

    // stopBgm() stops playback while preserving decoded buffer cache
    audio.stopBgm();
    expect(audio.getStats().bgmPlaying).toBe(false);
    expect(audio.getStats().bgmLoaded).toBe(true);
    expect(audio.startBgm({ fadeInSec: 0 })).toBe(true);
    expect(audio.getStats().bgmPlaying).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(4); // zero re-fetch

    // Cleanup all sources & verify zero AudioNode leaks
    mock.finishNonLoopingSources();
    expect(audio.getStats().activeVoiceCount).toBe(0);
    audio.dispose();
    audio.dispose(); // idempotent
    expect(mock.ctx.close).toHaveBeenCalledOnce();
    const counts = mock.getNodeCounts();
    expect(counts.createdNodes).toBeGreaterThan(0);
    expect(counts.disconnectedNodes).toBe(counts.createdNodes);
  });

  it("falls back seamlessly to fallbackSynth and built-in synth on missing, 404, or corrupt audio files", async () => {
    const bridgeMock = createMockThreeAudioContext("suspended");
    const fallbackMock = createMockThreeAudioContext("suspended");
    const combatAudio = createCombatAudioSynth({
      seed: 7,
      audioContextFactory: () => fallbackMock.ctx,
    });

    const fetcher = vi.fn(async (url: string) => {
      if (url.includes("missing")) {
        return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      if (url.includes("corrupt")) {
        return makeFakeBytes(0xff, 16); // causes decodeAudioData rejection
      }
      throw new Error("Offline network error");
    });

    const audio = createThreeAudioBridge({
      bgmUrl: "assets/audio/bgm-offline.mp3",
      sfxUrls: {
        hit: "assets/audio/sfx-missing.mp3",
        ult: "assets/audio/sfx-corrupt.mp3",
      },
      fallbackSynth: combatAudio,
      audioContextFactory: () => bridgeMock.ctx,
      fetcher,
    });

    await audio.unlock();
    await audio.preload();

    expect(audio.getStats()).toMatchObject({
      bgmLoaded: false,
      bgmFailed: true,
      bgmPlaying: false,
      loadedSfxCues: [],
    });
    expect(audio.getStats().failedSfxCues).toEqual(expect.arrayContaining(["hit", "ult"]));

    // Playing failed/missing/unregistered cues routes cleanly into fallbackSynth with exact single counting
    fallbackMock.advanceTime(0.15);
    expect(audio.playSfx("hit")).toBe(true);
    fallbackMock.advanceTime(0.15);
    expect(audio.playSfx("ult")).toBe(true);
    fallbackMock.advanceTime(0.15);
    expect(audio.playSfx("victory")).toBe(true);

    expect(combatAudio.getStats().playedCount).toBe(3);
    expect(combatAudio.getStats().lastCue).toBe("kill_announce");
    expect(audio.getStats()).toMatchObject({
      playedCount: 3,
      bufferPlayedCount: 0,
      fallbackPlayedCount: 3,
      lastCue: "victory",
    });

    // Fallback synth's real AnalyserNode peak surfaces through audio.getAudioTelemetry()
    fallbackMock.setOutputPeak(0.46);
    const tel = audio.getAudioTelemetry();
    expect(tel).toEqual({
      audioMuted: false,
      audioUnlocked: true,
      audioContextState: "running",
      audioCueCount: 3,
      audioPeakDelta: 0.46,
      audioOutputPeak: 0.46,
    });

    // Bridge dispose() must NOT close/dispose caller-owned fallbackSynth
    audio.dispose();
    expect(fallbackMock.ctx.close).not.toHaveBeenCalled();
    combatAudio.dispose();
    expect(fallbackMock.ctx.close).toHaveBeenCalledOnce();

    // Without fallbackSynth: built-in lightweight procedural synth plays directly into bridge bus
    const standaloneMock = createMockThreeAudioContext("suspended");
    const standalone = createThreeAudioBridge({
      sfxUrls: { hit: "assets/audio/sfx-corrupt.mp3" },
      audioContextFactory: () => standaloneMock.ctx,
      fetcher: async () => makeFakeBytes(0xff, 16),
    });
    await standalone.unlock();
    await standalone.preload();

    expect(standalone.playSfx("hit")).toBe(true);
    expect(standalone.playSfx("swing")).toBe(true);
    expect(standalone.playSfx("ult")).toBe(true);
    expect(standalone.playSfx("victory")).toBe(true);
    expect(standalone.getStats()).toMatchObject({
      playedCount: 4,
      bufferPlayedCount: 0,
      fallbackPlayedCount: 4,
    });
    expect(standaloneMock.activeSources.some((s) => s.kind === "osc")).toBe(true);

    standaloneMock.finishNonLoopingSources();
    standalone.dispose();
    expect(standaloneMock.getNodeCounts().disconnectedNodes).toBe(standaloneMock.getNodeCounts().createdNodes);
  });

  it("enforces global mute, exposes standard 6-field AnalyserNode telemetry & preserves decoded cache across reset()", async () => {
    const mock = createMockThreeAudioContext("suspended");
    const fetcher = vi.fn(async () => makeFakeBytes(7, 32));

    const audio = createThreeAudioBridge({
      bgmUrl: "assets/audio/bgm.mp3",
      sfxUrls: { hit: "assets/audio/sfx-hit.mp3" },
      audioContextFactory: () => mock.ctx,
      fetcher,
    });

    // Exact 6 canonical keys before unlock
    const preTel = audio.getAudioTelemetry();
    expect(Object.keys(preTel).sort()).toEqual([
      "audioContextState",
      "audioCueCount",
      "audioMuted",
      "audioOutputPeak",
      "audioPeakDelta",
      "audioUnlocked",
    ]);
    expect(preTel).toEqual({
      audioMuted: false,
      audioUnlocked: false,
      audioContextState: "unavailable",
      audioCueCount: 0,
      audioPeakDelta: 0,
      audioOutputPeak: 0,
    });

    await audio.unlock();
    await audio.preload();
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Idle baseline
    expect(audio.getAudioTelemetry()).toEqual({
      audioMuted: false,
      audioUnlocked: true,
      audioContextState: "running",
      audioCueCount: 0,
      audioPeakDelta: 0,
      audioOutputPeak: 0,
    });

    // Active SFX playback + real AnalyserNode samples
    expect(audio.playSfx("hit")).toBe(true);
    mock.setOutputSamples([0.2, -0.5, 0.3, -0.4]);
    const activeTel = audio.getAudioTelemetry();
    expect(activeTel).toEqual({
      audioMuted: false,
      audioUnlocked: true,
      audioContextState: "running",
      audioCueCount: 1,
      audioPeakDelta: 0.5,
      audioOutputPeak: 0.5,
    });
    expect(audio.getStats().audioRms).toBeGreaterThan(0);

    // Non-finite analyser values are safely ignored
    mock.setOutputSamples([Infinity, Number.NaN, -Infinity]);
    expect(audio.getAudioTelemetry()).toMatchObject({ audioOutputPeak: 0, audioPeakDelta: 0.5 });

    // Global mute zeroes master gain & telemetry output peak and blocks playback
    audio.setMuted(true);
    expect(audio.isMuted()).toBe(true);
    expect(mock.gainNodes[0]!.gain.value).toBe(0);
    expect(audio.playSfx("hit")).toBe(false);
    expect(audio.getAudioTelemetry()).toMatchObject({
      audioMuted: true,
      audioOutputPeak: 0,
    });

    audio.setMuted(false);
    expect(audio.isMuted()).toBe(false);
    expect(mock.gainNodes[0]!.gain.value).toBeCloseTo(0.85, 5);

    // reset() clears counters & peak tracking while keeping decoded AudioBuffer cache (zero re-fetch)
    audio.reset();
    expect(audio.getAudioTelemetry()).toEqual({
      audioMuted: false,
      audioUnlocked: true,
      audioContextState: "running",
      audioCueCount: 0,
      audioPeakDelta: 0,
      audioOutputPeak: 0,
    });
    expect(audio.getStats()).toMatchObject({
      bgmLoaded: true,
      loadedSfxCues: ["hit"],
      cueCount: 0,
      playedCount: 0,
      duckCount: 0,
      lastCue: null,
    });

    // Restart cue plays instantaneously from cache without calling fetcher or decodeAudioData again
    expect(audio.playSfx("hit")).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(mock.decodeAudioData).toHaveBeenCalledTimes(2);
    expect(audio.getStats().bufferPlayedCount).toBe(1);

    mock.finishNonLoopingSources();
    audio.dispose();
    expect(mock.getNodeCounts().disconnectedNodes).toBe(mock.getNodeCounts().createdNodes);
  });

  it("adopts external AudioContext from unlock(ctx) without closing it, tolerates missing analyser, and supports first-gesture auto-unlock", async () => {
    const externalMock = createMockThreeAudioContext("running");
    delete externalMock.ctx.createAnalyser;

    // Mock window event listeners for first-gesture auto-unlock verification
    const listeners = new Map<string, Set<EventListener>>();
    const fakeWindow = {
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      }),
    };
    vi.stubGlobal("window", fakeWindow);

    try {
      const gestureMock = createMockThreeAudioContext("suspended");
      const gestureBridge = createThreeAudioBridge({
        audioContextFactory: () => gestureMock.ctx,
      });
      expect(listeners.get("pointerdown")?.size).toBe(1);
      expect(listeners.get("keydown")?.size).toBe(1);

      // Simulate first user gesture
      for (const fn of [...(listeners.get("pointerdown") ?? [])]) {
        fn({} as Event);
      }
      await Promise.resolve();
      expect(gestureMock.ctx.resume).toHaveBeenCalledOnce();
      expect(listeners.get("pointerdown")?.size).toBe(0);
      expect(listeners.get("keydown")?.size).toBe(0);
      gestureBridge.dispose();

      // External context passed to unlock(ctx) is adopted and never closed by dispose()
      const adopted = createThreeAudioBridge({ autoUnlockOnGesture: false });
      await adopted.unlock(externalMock.ctx);
      expect(adopted.playSfx("hit")).toBe(true);
      expect(adopted.getAudioTelemetry()).toEqual({
        audioMuted: false,
        audioUnlocked: true,
        audioContextState: "running",
        audioCueCount: 1,
        audioPeakDelta: 0,
        audioOutputPeak: 0,
      });
      adopted.dispose();
      expect(externalMock.ctx.close).not.toHaveBeenCalled();
      expect(externalMock.getNodeCounts().disconnectedNodes).toBe(externalMock.getNodeCounts().createdNodes);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("falls back while an SFX asset is still loading, switches to decoded AudioBuffer once ready, enforces maxVoices, and matches OriginalGameAudioTelemetry", async () => {
    const mock = createMockThreeAudioContext("running");
    let resolveHitFetch!: (buf: ArrayBuffer) => void;
    const hitFetchPromise = new Promise<ArrayBuffer>((resolve) => {
      resolveHitFetch = resolve;
    });

    const audio = createThreeAudioBridge({
      sfxUrls: { hit: "assets/audio/sfx-hit.mp3" },
      maxVoices: 2,
      audioContext: mock.ctx,
      autoUnlockOnGesture: false,
      fetcher: () => hitFetchPromise,
    });

    // Compile-time check: real browser AudioContext & createOriginalThreeGame audioTelemetry compatibility
    const verifyBrowserTypes = (browserCtx: AudioContext) => {
      const b = createThreeAudioBridge({ audioContext: browserCtx });
      void b.unlock(browserCtx);
      const telemetryProvider: () => OriginalGameAudioTelemetry = () => b.getAudioTelemetry();
      void telemetryProvider;
      const _unusedOriginalGameRef = createOriginalThreeGame;
      void _unusedOriginalGameRef;
    };
    void verifyBrowserTypes;

    const loadTask = audio.preload();

    // While fetch is still pending, playSfx falls back immediately with zero error
    expect(audio.playSfx("hit")).toBe(true);
    expect(audio.getStats()).toMatchObject({
      playedCount: 1,
      bufferPlayedCount: 0,
      fallbackPlayedCount: 1,
    });

    // Complete fetch & decode -> subsequent playSfx uses decoded AudioBuffer cache
    resolveHitFetch(makeFakeBytes(9, 48));
    await loadTask;

    expect(audio.playSfx("hit")).toBe(true);
    expect(audio.playSfx("hit")).toBe(true);
    expect(audio.playSfx("hit")).toBe(true);
    expect(audio.getStats().bufferPlayedCount).toBe(3);
    expect(audio.getStats().activeVoiceCount).toBeLessThanOrEqual(2);

    mock.finishNonLoopingSources();
    audio.dispose();
    // Borrowed audioContext passed via options.audioContext must NOT be closed
    expect(mock.ctx.close).not.toHaveBeenCalled();
    expect(mock.getNodeCounts().disconnectedNodes).toBe(mock.getNodeCounts().createdNodes);
  });

  it("keeps one BGM loop when a pending decode is replaced or the same track is requested twice", async () => {
    const mock = createMockThreeAudioContext("running");
    const oldDecode = Promise.withResolvers<AudioBuffer>();
    mock.decodeAudioData.mockImplementationOnce(() => oldDecode.promise);
    const fetcher = vi.fn(async (_url: string, _signal: AbortSignal) => makeFakeBytes(1));
    const audio = createThreeAudioBridge({ audioContext: mock.ctx, fetcher });

    expect(audio.playBgm("assets/audio/first.wav")).toBe(false);
    const firstLoad = audio.preload();
    await vi.waitFor(() => expect(mock.decodeAudioData).toHaveBeenCalledOnce());
    expect(audio.playBgm("assets/audio/second.wav", { fadeInSec: 0 })).toBe(false);
    expect(audio.playBgm("assets/audio/second.wav", { fadeInSec: 0 })).toBe(false);
    await audio.preload();
    expect(fetcher.mock.calls[0]?.[1].aborted).toBe(true);
    await firstLoad;
    oldDecode.resolve(mock.ctx.createBuffer(1, 4410, 44100));
    await Promise.resolve();
    expect(mock.activeSources.filter((source) => source.loop && !source.stopped)).toHaveLength(1);
    expect(audio.getStats()).toMatchObject({ bgmUrl: "assets/audio/second.wav", bgmPlaying: true });
    expect(fetcher).toHaveBeenCalledTimes(2);

    audio.playBgm("assets/audio/boss.wav");
    expect(mock.activeSources.filter((source) => source.loop && !source.stopped)).toHaveLength(0);
    await audio.preload();
    expect(mock.activeSources.filter((source) => source.loop && !source.stopped)).toHaveLength(1);
    audio.stopBgm();
    await audio.unlock();
    expect(audio.getStats().bgmPlaying).toBe(false);
    audio.dispose();
    expect(mock.getNodeCounts().disconnectedNodes).toBe(mock.getNodeCounts().createdNodes);
  });

  it("cancels native fetches on disposal and settles preload without accepting late assets", async () => {
    const mock = createMockThreeAudioContext("running");
    const pendingFetch = Promise.withResolvers<Response>();
    const fetcher = vi.fn((_url: string, _init: RequestInit) => pendingFetch.promise);
    vi.stubGlobal("fetch", fetcher);
    try {
      const audio = createThreeAudioBridge({
        bgmUrl: "assets/audio/bgm.wav", sfxUrls: { hit: "assets/audio/hit.wav" },
        audioContextFactory: () => mock.ctx,
      });
      await audio.unlock();
      const preload = audio.preload();
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls.every(([, init]) => init.signal && !init.signal.aborted)).toBe(true);
      audio.dispose();
      await preload;
      expect(fetcher.mock.calls.every(([, init]) => init.signal?.aborted)).toBe(true);
      pendingFetch.resolve(new Response(makeFakeBytes(4)));
      await Promise.resolve();
      expect(mock.decodeAudioData).not.toHaveBeenCalled();
      expect(audio.getStats()).toMatchObject({ bgmLoaded: false, bgmFailed: false, failedSfxCues: [] });
      expect(mock.ctx.close).toHaveBeenCalledOnce();
      expect(mock.getNodeCounts().disconnectedNodes).toBe(mock.getNodeCounts().createdNodes);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps gesture unlock available after an autoplay rejection and silences zero-volume fallbacks", async () => {
    const mock = createMockThreeAudioContext("suspended");
    vi.mocked(mock.ctx.resume).mockRejectedValueOnce(new DOMException("Activation required", "NotAllowedError"));
    const gestures = new EventTarget();
    vi.stubGlobal("window", gestures);
    try {
      const audio = createThreeAudioBridge({ audioContextFactory: () => mock.ctx });
      await audio.unlock();
      expect(audio.getAudioTelemetry().audioUnlocked).toBe(false);
      gestures.dispatchEvent(new Event("keydown"));
      await vi.waitFor(() => expect(audio.getAudioTelemetry().audioUnlocked).toBe(true));
      expect(audio.playSfx("hit", { volume: 0 })).toBe(false);
      expect(audio.getStats().activeVoiceCount).toBe(0);
      audio.dispose();
      gestures.dispatchEvent(new Event("pointerdown"));
      expect(mock.ctx.resume).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("tracks per-cue playback provenance (asset/fallback/muted/blocked), separates loaded vs unlocked, verifies SHA-256 bit-for-bit, and emits fallback warnings", async () => {
    const { createHash } = await import("node:crypto");
    const mock = createMockThreeAudioContext("suspended");
    const hitBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x01, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20]);
    const expectedHitSha256 = createHash("sha256").update(hitBytes).digest("hex");
    const bgmBytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00, 0x00, 0x00]);
    const expectedBgmSha256 = createHash("sha256").update(bgmBytes).digest("hex");
    const corruptBytes = new Uint8Array([0xff, 0x00, 0x01, 0x02]); // 0xff triggers mock decode failure

    const fallbackEvents: Array<{ cueId: string; label: string; fallbackReason: string; warningMessage: string }> = [];
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes("heavy_hit")) return hitBytes.slice().buffer;
      if (url.includes("bgm_arena")) return bgmBytes.slice().buffer;
      if (url.includes("corrupt_slash")) return corruptBytes.slice().buffer;
      throw new Error("HTTP 404");
    });

    const audio = createThreeAudioBridge({
      audioContext: mock.ctx,
      bgmUrl: "assets/audio/bgm_arena.mp3",
      sfxUrls: {
        heavy_hit: "assets/audio/heavy_hit.wav",
        corrupt_slash: "assets/audio/corrupt_slash.mp3",
        missing_guard: "assets/audio/missing_guard.mp3",
      },
      cueLabels: {
        heavy_hit: "重击",
        corrupt_slash: "挥砍",
        missing_guard: "格挡",
        bgm: "竞技场配乐",
      },
      fetcher,
      onPlaybackFallback: (event) => {
        fallbackEvents.push({
          cueId: event.cueId,
          label: event.label,
          fallbackReason: event.fallbackReason,
          warningMessage: event.warningMessage,
        });
      },
    });

    // Separate loaded vs unlocked before unlock
    await audio.preload();
    const preUnlockSnap = audio.getAudioProvenanceSnapshot();
    expect(preUnlockSnap.unlocked).toBe(false);
    expect(preUnlockSnap.cues.heavy_hit).toMatchObject({
      cueId: "heavy_hit",
      label: "重击",
      loaded: true,
      unlocked: false,
      assetPath: "assets/audio/heavy_hit.wav",
      assetSha256: expectedHitSha256,
    });
    expect(preUnlockSnap.cues.bgm).toMatchObject({
      cueId: "bgm",
      loaded: true,
      unlocked: false,
      assetPath: "assets/audio/bgm_arena.mp3",
      assetSha256: expectedBgmSha256,
    });

    // Corrupt decode & fetch failures emit immediate plain-Chinese warnings
    expect(fallbackEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cueId: "corrupt_slash",
          label: "挥砍",
          fallbackReason: "asset_decode_failed",
          warningMessage: "本局的「挥砍」音效读取失败，暂用内置音效。",
        }),
        expect.objectContaining({
          cueId: "missing_guard",
          label: "格挡",
          fallbackReason: "asset_fetch_failed",
          warningMessage: "本局的「格挡」音效读取失败，暂用内置音效。",
        }),
      ]),
    );

    // Playing while suspended records "blocked"
    audio.playSfx("heavy_hit");
    expect(audio.getAudioProvenanceSnapshot().cues.heavy_hit?.source).toBe("blocked");

    // Unlock and play verified asset -> source becomes "asset" with bit-exact SHA-256
    await audio.unlock();
    audio.playSfx("heavy_hit");
    expect(audio.getAudioProvenanceSnapshot().unlocked).toBe(true);
    expect(audio.getAudioProvenanceSnapshot().cues.heavy_hit).toMatchObject({
      source: "asset",
      loaded: true,
      unlocked: true,
      assetSha256: expectedHitSha256,
      assetPlayCount: 1,
    });

    // Playing a cue whose external decode failed falls back visibly to synth and reports source="fallback"
    audio.playSfx("corrupt_slash");
    expect(audio.getAudioProvenanceSnapshot().cues.corrupt_slash).toMatchObject({
      source: "fallback",
      loaded: false,
      fallbackReason: "asset_decode_failed",
      warningMessage: "本局的「挥砍」音效读取失败，暂用内置音效。",
    });
    expect(audio.getAudioProvenanceSnapshot().anyFallbackTriggered).toBe(true);
    expect(audio.getAudioProvenanceSnapshot().warnings.length).toBeGreaterThanOrEqual(2);

    // Muted playback records source="muted"
    audio.setMuted(true);
    audio.playSfx("heavy_hit");
    expect(audio.getAudioProvenanceSnapshot().cues.heavy_hit?.source).toBe("muted");

    audio.dispose();
  });

  it("rejects substituted bytes at a pinned path and clears playback proof when the BGM path changes", async () => {
    const { createHash } = await import("node:crypto");
    const fixture = new Uint8Array([1, 2, 3, 4]);
    const assetSha256 = createHash("sha256").update(fixture).digest("hex");
    const other = new Uint8Array([4, 3, 2, 1]);
    const { ctx } = createMockThreeAudioContext("running");
    const warned = vi.fn();
    const audio = createThreeAudioBridge({
      audioContext: ctx,
      bgmUrl: "assets/audio/bgm.mp3",
      bgmAssetSha256: assetSha256,
      sfxUrls: { hit: "assets/audio/elevenlabs-heavy-hit.wav" },
      cueAssetDigests: { hit: assetSha256 },
      cueOperationIds: { hit: "original-hit-task", bgm: "original-bgm-task" },
      onPlaybackFallback: warned,
      fetcher: async (url) => (url.endsWith("/bgm.mp3") ? fixture : other).slice().buffer,
    });
    expect(audio.getAudioProvenanceSnapshot().cues.hit?.assetSha256).toBeUndefined();
    await audio.preload();
    expect(audio.getAudioProvenanceSnapshot().cues.bgm).toMatchObject({
      source: "asset", assetSha256, operationId: "original-bgm-task", assetPlayCount: 1,
    });
    expect(audio.getAudioProvenanceSnapshot().cues.hit).toMatchObject({
      source: "fallback", loaded: false, fallbackReason: "asset_digest_mismatch",
    });
    expect(warned).toHaveBeenCalledWith(expect.objectContaining({
      cueId: "hit", operationId: "original-hit-task", warningMessage: "本局的「命中」音效读取失败，暂用内置音效。",
    }));
    audio.playSfx("hit");
    expect(warned).toHaveBeenCalledTimes(1);
    audio.playBgm("assets/audio/other.mp3");
    expect(audio.getAudioProvenanceSnapshot().cues.bgm).toMatchObject({ source: "blocked", assetPlayCount: 0 });
    await audio.preload();
    const newBgm = audio.getAudioProvenanceSnapshot().cues.bgm!;
    expect(newBgm).toMatchObject({ source: "asset", assetPath: "assets/audio/other.mp3", assetPlayCount: 1 });
    expect(newBgm.assetSha256).not.toBe(assetSha256);
    expect(newBgm.operationId).toBeUndefined();
    audio.dispose();
  });
});
