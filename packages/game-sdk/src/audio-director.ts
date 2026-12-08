/**
 * Shared four-bus mixer with loudness targets, a master brick-wall limiter, automatic music
 * ducking, pitch-jittered sample pools and a zero-asset procedural synth fallback.
 *
 * Every method is safe to call where Web Audio is missing (SSR, tests, locked-down WebViews):
 * the director then runs in silent mode and reports `available: false` from getAudioMetrics().
 */

export type AudioBusId = "music" | "sfx" | "ui" | "voice";

export const AUDIO_BUS_IDS: readonly AudioBusId[] = ["music", "sfx", "ui", "voice"];

/** Default loudness targets per bus in dBFS (peak gain applied to the bus fader). */
export const AUDIO_BUS_DEFAULT_DB: Readonly<Record<AudioBusId, number>> = Object.freeze({
  music: -18,
  sfx: -10,
  ui: -12,
  voice: -6,
});

export const AUDIO_LIMITER_DEFAULT_THRESHOLD_DB = -3;

export type SynthCueId = "jump" | "hit" | "collect" | "confirm" | "alarm" | "whoosh" | "explosion" | "footstep";

export const SYNTH_CUE_IDS: readonly SynthCueId[] = [
  "jump", "hit", "collect", "confirm", "alarm", "whoosh", "explosion", "footstep",
];

/* ---------- Minimal structural Web Audio surface (lets tests inject a fake context) ---------- */

export interface AudioParamLike {
  value: number;
  setValueAtTime(value: number, time: number): unknown;
  linearRampToValueAtTime(value: number, time: number): unknown;
  exponentialRampToValueAtTime?(value: number, time: number): unknown;
  cancelScheduledValues(time: number): unknown;
}

export interface AudioNodeLike {
  connect(destination: AudioNodeLike): unknown;
  disconnect(): void;
}

export interface GainNodeLike extends AudioNodeLike {
  readonly gain: AudioParamLike;
}

export interface DynamicsCompressorLike extends AudioNodeLike {
  readonly threshold: AudioParamLike;
  readonly knee: AudioParamLike;
  readonly ratio: AudioParamLike;
  readonly attack: AudioParamLike;
  readonly release: AudioParamLike;
  readonly reduction?: number;
}

export interface AudioBufferLike {
  readonly duration: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

export interface ScheduledSourceLike extends AudioNodeLike {
  start(when?: number): void;
  stop(when?: number): void;
  onended: ((event?: unknown) => void) | null;
}

export interface OscillatorLike extends ScheduledSourceLike {
  type: string;
  readonly frequency: AudioParamLike;
}

export interface BufferSourceLike extends ScheduledSourceLike {
  buffer: AudioBufferLike | null;
  loop: boolean;
  readonly playbackRate: AudioParamLike;
}

export interface BiquadFilterLike extends AudioNodeLike {
  type: string;
  readonly frequency: AudioParamLike;
  readonly Q: AudioParamLike;
}

export interface AudioContextLike {
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly state: string;
  readonly destination: AudioNodeLike;
  createGain(): GainNodeLike;
  createDynamicsCompressor(): DynamicsCompressorLike;
  createOscillator(): OscillatorLike;
  createBufferSource(): BufferSourceLike;
  createBiquadFilter(): BiquadFilterLike;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBufferLike;
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>;
  resume(): Promise<void>;
  close?(): Promise<void>;
}

export interface AudioFetchLike {
  (url: string): Promise<{ ok: boolean; status?: number; arrayBuffer(): Promise<ArrayBuffer> }>;
}

/* ---------- Public API ---------- */

export type AudioDirectorCueSource = "asset" | "fallback" | "muted" | "blocked";

export interface AudioDirectorCueProvenance {
  readonly cueId: string;
  readonly label: string;
  readonly source: AudioDirectorCueSource;
  readonly assetPath?: string;
  readonly loaded: boolean;
  readonly unlocked: boolean;
  readonly fallbackReason?: string;
  readonly warningMessage?: string;
}

export interface AudioDirectorPlaybackFallbackEvent {
  readonly cueId: string;
  readonly label: string;
  readonly source: "fallback";
  readonly assetPath?: string;
  readonly fallbackReason: string;
  readonly warningMessage: string;
  readonly loaded: boolean;
  readonly unlocked: boolean;
}

export interface AudioDirectorProvenanceSnapshot {
  readonly unlocked: boolean;
  readonly muted: boolean;
  readonly contextState: string;
  readonly anyFallbackTriggered: boolean;
  readonly cues: Readonly<Record<string, AudioDirectorCueProvenance>>;
  readonly warnings: readonly AudioDirectorPlaybackFallbackEvent[];
}

export interface AudioDirectorOptions {
  /** Borrow a context (e.g. a shared engine context). `null` forces silent mode. */
  context?: AudioContextLike | null;
  /** Lazily create the context on first use. Defaults to globalThis.AudioContext / webkitAudioContext. */
  createContext?: () => AudioContextLike | null;
  busDb?: Partial<Record<AudioBusId, number>>;
  /** Master limiter threshold in dBFS. Default -3. */
  limiterThresholdDb?: number;
  /** Start muted (e.g. restored user preference). */
  muted?: boolean;
  /** Concurrent voice cap; further plays are dropped and counted. Default 32. */
  maxVoices?: number;
  /** Duck music automatically while voice-bus clips play. Default true (-6 dB). */
  autoDuckOnVoiceDb?: number | false;
  random?: () => number;
  fetch?: AudioFetchLike;
  cueLabels?: Readonly<Record<string, string>>;
  onPlaybackFallback?: (event: AudioDirectorPlaybackFallbackEvent) => void;
}

export interface RegisterBufferOptions {
  bus?: AudioBusId;
  /** Per-clip trim in dB. Default 0. */
  gainDb?: number;
  /** Random pitch variation range in semitones (+/-). Default 0 (music/voice) or 0.5 for sfx/ui. */
  pitchJitter?: number;
  loop?: boolean;
}

export interface PlayOptions {
  bus?: AudioBusId;
  gainDb?: number;
  pitchJitter?: number;
  playbackRate?: number;
  loop?: boolean;
  /** Delay in seconds from now. */
  delaySec?: number;
}

export interface SynthCueOptions {
  bus?: AudioBusId;
  gainDb?: number;
  /** Random pitch variation in semitones (+/-). Default 0.4. */
  pitchJitter?: number;
}

export interface AudioVoiceHandle {
  readonly id: string;
  readonly bus: AudioBusId;
  stop(fadeSec?: number): void;
}

export interface AudioMetrics {
  available: boolean;
  unlocked: boolean;
  contextState: string;
  muted: boolean;
  busDb: Record<AudioBusId, number>;
  limiterThresholdDb: number;
  /** Gain reduction currently applied by the master limiter (dB, <= 0). */
  limiterReductionDb: number;
  activeVoices: number;
  maxVoices: number;
  droppedVoices: number;
  playedCount: number;
  synthCueCount: number;
  ducking: boolean;
  /** Current music duck depth (positive dB of attenuation). */
  duckDepthDb: number;
  registeredIds: string[];
}

export interface AudioDirector {
  readonly available: boolean;
  /** Call from the first user gesture (pointerdown/keydown/touchend). Resolves true when audio can play. */
  unlock(): Promise<boolean>;
  registerBuffer(id: string, buffers: AudioBufferLike | readonly AudioBufferLike[], options?: RegisterBufferOptions): void;
  /** Fetch + decode a clip (appended to the id's variation pool). Resolves false in silent mode or on failure. */
  loadUrl(id: string, url: string, options?: RegisterBufferOptions): Promise<boolean>;
  has(id: string): boolean;
  /** Play a registered clip; unknown ids that name a synth cue fall back to playSynthCue. */
  play(id: string, options?: PlayOptions): AudioVoiceHandle | null;
  playSynthCue(cue: SynthCueId, intensity?: number, options?: SynthCueOptions): AudioVoiceHandle | null;
  /** Attenuate the music bus by `dbDrop`, hold, then release back to unity. Deeper/longer ducks win. */
  duckMusic(dbDrop?: number, holdSec?: number, releaseSec?: number): void;
  setBusVolume(bus: AudioBusId, db: number): void;
  getBusVolume(bus: AudioBusId): number;
  setMuted(muted: boolean): void;
  isMuted(): boolean;
  stopAll(): void;
  getAudioMetrics(): AudioMetrics;
  getAudioProvenanceSnapshot(): AudioDirectorProvenanceSnapshot;
  onPlaybackFallback(listener: (event: AudioDirectorPlaybackFallbackEvent) => void): () => void;
  dispose(): Promise<void>;
}

export function dbToGain(db: number): number {
  if (!Number.isFinite(db)) return db === Infinity ? Infinity : 0;
  return Math.pow(10, db / 20);
}

export function gainToDb(gain: number): number {
  return gain <= 0 ? -Infinity : 20 * Math.log10(gain);
}

const SILENT_GAIN = 0.0001;
const DUCK_ATTACK_SEC = 0.03;
const MUTE_RAMP_SEC = 0.05;

function isBus(value: unknown): value is AudioBusId {
  return typeof value === "string" && (AUDIO_BUS_IDS as readonly string[]).includes(value);
}

function isSynthCue(value: string): value is SynthCueId {
  return (SYNTH_CUE_IDS as readonly string[]).includes(value);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function defaultCreateContext(): AudioContextLike | null {
  const g = globalThis as unknown as {
    AudioContext?: new () => unknown;
    webkitAudioContext?: new () => unknown;
  };
  const Ctor = g.AudioContext ?? g.webkitAudioContext;
  if (typeof Ctor !== "function") return null;
  try {
    return new Ctor() as AudioContextLike;
  } catch {
    return null;
  }
}

interface ClipEntry {
  buffers: AudioBufferLike[];
  bus: AudioBusId;
  gainDb: number;
  pitchJitter: number | undefined;
  loop: boolean;
  lastIndex: number;
}

interface Graph {
  ctx: AudioContextLike;
  buses: Record<AudioBusId, GainNodeLike>;
  musicDuck: GainNodeLike;
  master: GainNodeLike;
  limiter: DynamicsCompressorLike;
}

interface Voice {
  id: string;
  bus: AudioBusId;
  sources: ScheduledSourceLike[];
  output: GainNodeLike;
  ended: boolean;
}

export function createAudioDirector(options: AudioDirectorOptions = {}): AudioDirector {
  const random = options.random ?? Math.random;
  const busDb: Record<AudioBusId, number> = { ...AUDIO_BUS_DEFAULT_DB };
  for (const bus of AUDIO_BUS_IDS) {
    const v = options.busDb?.[bus];
    if (typeof v === "number" && Number.isFinite(v)) busDb[bus] = clamp(v, -96, 12);
  }
  const limiterThresholdDb = clamp(finiteOr(options.limiterThresholdDb, AUDIO_LIMITER_DEFAULT_THRESHOLD_DB), -60, 0);
  const maxVoices = Math.max(1, Math.floor(finiteOr(options.maxVoices, 32)));
  const autoDuckDb = options.autoDuckOnVoiceDb === false ? 0 : clamp(finiteOr(options.autoDuckOnVoiceDb, 6), 0, 48);
  const clips = new Map<string, ClipEntry>();
  const voices = new Set<Voice>();
  let muted = options.muted === true;
  let unlocked = false;
  let pendingUnlock: Promise<boolean> | null = null;
  let disposed = false;
  let droppedVoices = 0;
  let playedCount = 0;
  let synthCueCount = 0;
  let duckDepthDb = 0;
  let duckStart = 0;
  let duckHoldEnd = 0;
  let duckReleaseEnd = 0;
  let graph: Graph | null | undefined;
  let noiseBuffer: AudioBufferLike | null = null;
  const cueLabels = options.cueLabels ?? {};
  const fallbackListeners = new Set<(event: AudioDirectorPlaybackFallbackEvent) => void>();
  if (options.onPlaybackFallback) fallbackListeners.add(options.onPlaybackFallback);
  const cueMeta = new Map<string, { assetPath?: string; loaded: boolean; failedReason?: string; lastSource?: AudioDirectorCueSource; warningMessage?: string }>();
  const fallbackWarnings: AudioDirectorPlaybackFallbackEvent[] = [];

  const labelForCue = (id: string): string => cueLabels[id]?.trim() || id;
  const emitFallback = (cueId: string, fallbackReason: string, assetPath?: string) => {
    const label = labelForCue(cueId);
    const warningMessage = `本局的「${label}」音效读取失败，暂用内置音效。`;
    const prev = cueMeta.get(cueId) ?? { loaded: false };
    cueMeta.set(cueId, {
      ...prev,
      ...(assetPath ? { assetPath } : {}),
      failedReason: fallbackReason,
      lastSource: "fallback",
      warningMessage,
    });
    const event: AudioDirectorPlaybackFallbackEvent = {
      cueId,
      label,
      source: "fallback",
      ...(assetPath ?? prev.assetPath ? { assetPath: assetPath ?? prev.assetPath } : {}),
      fallbackReason,
      warningMessage,
      loaded: clips.has(cueId),
      unlocked: unlocked && graph?.ctx.state === "running",
    };
    fallbackWarnings.push(event);
    if (fallbackWarnings.length > 64) fallbackWarnings.shift();
    for (const listener of fallbackListeners) {
      try {
        listener(event);
      } catch {
        // Ignore callback errors
      }
    }
  };

  const createContext = (): AudioContextLike | null => {
    if (options.context !== undefined) return options.context;
    return (options.createContext ?? defaultCreateContext)();
  };

  const ensureGraph = (): Graph | null => {
    if (disposed) return null;
    if (graph !== undefined) return graph;
    let ctx: AudioContextLike | null = null;
    try {
      ctx = createContext();
    } catch {
      ctx = null;
    }
    if (!ctx) {
      graph = null;
      return graph;
    }
    const nodes: Array<{ disconnect(): void }> = [];
    try {
      const t = ctx.currentTime;
      const limiter = ctx.createDynamicsCompressor();
      nodes.push(limiter);
      limiter.threshold.setValueAtTime(limiterThresholdDb, t);
      limiter.knee.setValueAtTime(0, t);
      limiter.ratio.setValueAtTime(20, t);
      limiter.attack.setValueAtTime(0.003, t);
      limiter.release.setValueAtTime(0.25, t);
      limiter.connect(ctx.destination);
      const master = ctx.createGain();
      nodes.push(master);
      master.gain.setValueAtTime(muted ? 0 : 1, t);
      master.connect(limiter);
      const musicDuck = ctx.createGain();
      nodes.push(musicDuck);
      musicDuck.gain.setValueAtTime(1, t);
      musicDuck.connect(master);
      const buses = {} as Record<AudioBusId, GainNodeLike>;
      for (const bus of AUDIO_BUS_IDS) {
        const node = ctx.createGain();
        nodes.push(node);
        node.gain.setValueAtTime(dbToGain(busDb[bus]), t);
        node.connect(bus === "music" ? musicDuck : master);
        buses[bus] = node;
      }
      graph = { ctx, buses, musicDuck, master, limiter };
    } catch {
      for (const node of nodes) {
        try { node.disconnect(); } catch { /* graph may be partially connected */ }
      }
      if (options.context === undefined) void ctx.close?.().catch(() => {});
      graph = null;
    }
    return graph;
  };

  const now = (g: Graph) => g.ctx.currentTime;

  const currentDuckDepth = (t: number): number => {
    if (duckDepthDb <= 0 || t >= duckReleaseEnd) return 0;
    if (t < duckStart + DUCK_ATTACK_SEC) return duckDepthDb * clamp((t - duckStart) / DUCK_ATTACK_SEC, 0, 1);
    if (t <= duckHoldEnd) return duckDepthDb;
    const release = duckReleaseEnd - duckHoldEnd;
    return release <= 0 ? 0 : duckDepthDb * (1 - (t - duckHoldEnd) / release);
  };

  const getNoise = (g: Graph): AudioBufferLike => {
    if (noiseBuffer) return noiseBuffer;
    const length = Math.max(1, Math.floor(g.ctx.sampleRate));
    const buffer = g.ctx.createBuffer(1, length, g.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = random() * 2 - 1;
    noiseBuffer = buffer;
    return buffer;
  };

  const jitterRate = (semitones: number): number => {
    if (!(semitones > 0)) return 1;
    return Math.pow(2, ((random() * 2 - 1) * semitones) / 12);
  };

  const finishVoice = (voice: Voice) => {
    if (voice.ended) return;
    voice.ended = true;
    voices.delete(voice);
    try {
      voice.output.disconnect();
    } catch {
      /* already disconnected */
    }
  };

  const startVoice = (
    g: Graph, id: string, bus: AudioBusId, gainDb: number,
    build: (output: GainNodeLike, t: number) => { sources: ScheduledSourceLike[]; durationSec: number },
    delaySec = 0,
  ): AudioVoiceHandle | null => {
    if (voices.size >= maxVoices) {
      droppedVoices++;
      return null;
    }
    const t = now(g) + Math.max(0, delaySec);
    const output = g.ctx.createGain();
    output.gain.setValueAtTime(dbToGain(gainDb), t);
    output.connect(g.buses[bus]);
    const voice: Voice = { id, bus, sources: [], output, ended: false };
    let built: { sources: ScheduledSourceLike[]; durationSec: number };
    try {
      built = build(output, t);
    } catch {
      try {
        output.disconnect();
      } catch {
        /* noop */
      }
      return null;
    }
    voice.sources = built.sources;
    voices.add(voice);
    let remaining = built.sources.length;
    for (const source of built.sources) {
      source.onended = () => {
        remaining--;
        if (remaining <= 0) finishVoice(voice);
      };
    }
    if (built.sources.length === 0) finishVoice(voice);
    playedCount++;
    if (bus === "voice" && autoDuckDb > 0 && Number.isFinite(built.durationSec)) {
      api.duckMusic(autoDuckDb, Math.max(0, built.durationSec - DUCK_ATTACK_SEC), 0.35);
    }
    return {
      id,
      bus,
      stop(fadeSec = 0.02) {
        if (voice.ended) return;
        const st = now(g);
        const fade = Math.max(0, finiteOr(fadeSec, 0.02));
        try {
          output.gain.cancelScheduledValues(st);
          output.gain.setValueAtTime(output.gain.value, st);
          output.gain.linearRampToValueAtTime(0, st + fade);
          for (const s of voice.sources) s.stop(st + fade);
        } catch {
          finishVoice(voice);
        }
      },
    };
  };

  /* ---------- Procedural synth recipes ---------- */

  const envelope = (param: AudioParamLike, t: number, peak: number, attack: number, decay: number) => {
    param.setValueAtTime(SILENT_GAIN, t);
    param.linearRampToValueAtTime(peak, t + attack);
    if (param.exponentialRampToValueAtTime) param.exponentialRampToValueAtTime(SILENT_GAIN, t + attack + decay);
    else param.linearRampToValueAtTime(0, t + attack + decay);
  };

  const sweep = (param: AudioParamLike, t: number, from: number, to: number, dur: number) => {
    param.setValueAtTime(from, t);
    if (param.exponentialRampToValueAtTime && from > 0 && to > 0) param.exponentialRampToValueAtTime(to, t + dur);
    else param.linearRampToValueAtTime(to, t + dur);
  };

  const tone = (
    g: Graph, out: GainNodeLike, t: number, type: string, f0: number, f1: number, dur: number, peak: number,
  ): ScheduledSourceLike => {
    const osc = g.ctx.createOscillator();
    osc.type = type;
    sweep(osc.frequency, t, f0, f1, dur);
    const amp = g.ctx.createGain();
    envelope(amp.gain, t, peak, Math.min(0.01, dur * 0.2), dur);
    osc.connect(amp);
    amp.connect(out);
    osc.start(t);
    osc.stop(t + dur + 0.02);
    return osc;
  };

  const noise = (
    g: Graph, out: GainNodeLike, t: number, dur: number, peak: number,
    filterType: string, f0: number, f1: number, q = 0.8,
  ): ScheduledSourceLike => {
    const src = g.ctx.createBufferSource();
    src.buffer = getNoise(g);
    src.loop = true;
    const filter = g.ctx.createBiquadFilter();
    filter.type = filterType;
    filter.Q.setValueAtTime(q, t);
    sweep(filter.frequency, t, f0, f1, dur);
    const amp = g.ctx.createGain();
    envelope(amp.gain, t, peak, Math.min(0.008, dur * 0.2), dur);
    src.connect(filter);
    filter.connect(amp);
    amp.connect(out);
    src.start(t);
    src.stop(t + dur + 0.02);
    return src;
  };

  const synthRecipe = (
    g: Graph, cue: SynthCueId, k: number, rate: number,
  ) => (out: GainNodeLike, t: number): { sources: ScheduledSourceLike[]; durationSec: number } => {
    const peak = 0.35 + 0.65 * k;
    switch (cue) {
      case "jump": {
        const dur = 0.1 + 0.06 * k;
        return { sources: [tone(g, out, t, "square", 260 * rate, (520 + 200 * k) * rate, dur, peak * 0.5)], durationSec: dur };
      }
      case "hit": {
        const dur = 0.07 + 0.06 * k;
        return {
          sources: [
            noise(g, out, t, dur, peak, "lowpass", 2400 * rate, 600, 0.7),
            tone(g, out, t, "sine", 160 * rate, 55, dur + 0.03, peak * 0.8),
          ],
          durationSec: dur + 0.03,
        };
      }
      case "collect": {
        const step = 0.06;
        return {
          sources: [
            tone(g, out, t, "triangle", 880 * rate, 880 * rate, step, peak * 0.6),
            tone(g, out, t + step, "triangle", 1320 * rate, 1320 * rate, step + 0.04 * k, peak * 0.6),
          ],
          durationSec: 2 * step + 0.04 * k,
        };
      }
      case "confirm": {
        const step = 0.08;
        return {
          sources: [
            tone(g, out, t, "sine", 523.25 * rate, 523.25 * rate, step, peak * 0.6),
            tone(g, out, t + step, "sine", 783.99 * rate, 783.99 * rate, step + 0.05, peak * 0.6),
          ],
          durationSec: 2 * step + 0.05,
        };
      }
      case "alarm": {
        const pulses = 2 + Math.round(2 * k);
        const step = 0.12;
        const sources: ScheduledSourceLike[] = [];
        for (let i = 0; i < pulses; i++) {
          const f = (i % 2 === 0 ? 880 : 660) * rate;
          sources.push(tone(g, out, t + i * step, "square", f, f, step * 0.9, peak * 0.35));
        }
        return { sources, durationSec: pulses * step };
      }
      case "whoosh": {
        const dur = 0.22 + 0.18 * k;
        return { sources: [noise(g, out, t, dur, peak * 0.7, "bandpass", 350 * rate, 2600 * rate, 1.2)], durationSec: dur };
      }
      case "explosion": {
        const dur = 0.45 + 0.5 * k;
        return {
          sources: [
            noise(g, out, t, dur, peak, "lowpass", 1400 * rate, 90, 0.6),
            tone(g, out, t, "sine", 90 * rate, 30, dur * 0.8, peak),
          ],
          durationSec: dur,
        };
      }
      case "footstep": {
        const dur = 0.04 + 0.03 * k;
        return { sources: [noise(g, out, t, dur, peak * 0.6, "lowpass", 700 * rate, 250, 1)], durationSec: dur };
      }
    }
  };

  const api: AudioDirector = {
    get available() {
      return ensureGraph() !== null;
    },

    async unlock() {
      const g = ensureGraph();
      if (!g) return false;
      if (unlocked && g.ctx.state === "running") return true;
      if (pendingUnlock) return pendingUnlock;
      pendingUnlock = (async () => {
        let primer: ScheduledSourceLike | null = null;
        try {
          // Safari needs the silent buffer scheduled in the same gesture as resume().
          const src = g.ctx.createBufferSource();
          primer = src;
          src.buffer = g.ctx.createBuffer(1, 1, g.ctx.sampleRate);
          src.connect(g.master);
          src.onended = () => { src.onended = null; src.disconnect(); };
          src.start(0);
          if (g.ctx.state !== "running") await g.ctx.resume();
          unlocked = !disposed && g.ctx.state === "running";
        } catch {
          if (primer) {
            primer.onended = null;
            try { primer.disconnect(); } catch { /* The context may have closed. */ }
          }
          unlocked = false;
        }
        return unlocked;
      })().finally(() => { pendingUnlock = null; });
      return pendingUnlock;
    },

    registerBuffer(id, buffers, opts = {}) {
      const key = String(id).trim();
      if (!key) throw new Error("AudioDirector.registerBuffer requires a non-empty id");
      const list = (Array.isArray(buffers) ? buffers : [buffers]) as AudioBufferLike[];
      const valid = list.filter((b) => b && typeof b.duration === "number");
      if (valid.length === 0) throw new Error(`AudioDirector.registerBuffer("${key}") needs at least one AudioBuffer`);
      const bus = opts.bus === undefined ? undefined : isBus(opts.bus) ? opts.bus : undefined;
      if (opts.bus !== undefined && bus === undefined) throw new Error(`Unknown audio bus: ${String(opts.bus)}`);
      const existing = clips.get(key);
      if (existing) {
        existing.buffers.push(...valid);
        if (bus) existing.bus = bus;
        if (opts.gainDb !== undefined) existing.gainDb = finiteOr(opts.gainDb, existing.gainDb);
        if (opts.pitchJitter !== undefined) existing.pitchJitter = clamp(finiteOr(opts.pitchJitter, 0), 0, 12);
        if (opts.loop !== undefined) existing.loop = opts.loop;
        return;
      }
      clips.set(key, {
        buffers: [...valid],
        bus: bus ?? "sfx",
        gainDb: finiteOr(opts.gainDb, 0),
        pitchJitter: opts.pitchJitter === undefined ? undefined : clamp(finiteOr(opts.pitchJitter, 0), 0, 12),
        loop: opts.loop === true,
        lastIndex: -1,
      });
      const prev = cueMeta.get(key);
      cueMeta.set(key, { ...(prev ?? {}), loaded: true });
    },

    async loadUrl(id, url, opts) {
      const key = String(id).trim();
      const prev = cueMeta.get(key);
      cueMeta.set(key, { ...(prev ?? {}), assetPath: url, loaded: clips.has(key) });
      const g = ensureGraph();
      if (!g) {
        emitFallback(key, "audio_unavailable", url);
        return false;
      }
      const fetcher = options.fetch ?? (globalThis as { fetch?: AudioFetchLike }).fetch;
      if (typeof fetcher !== "function") {
        emitFallback(key, "fetch_unavailable", url);
        return false;
      }
      try {
        const res = await fetcher(url);
        if (!res.ok) {
          emitFallback(key, "asset_fetch_failed", url);
          return false;
        }
        const raw = await res.arrayBuffer();
        if (raw.byteLength === 0) {
          emitFallback(key, "asset_empty", url);
          return false;
        }
        const decoded = await g.ctx.decodeAudioData(raw);
        if (disposed) return false;
        api.registerBuffer(key, decoded, opts);
        const cur = cueMeta.get(key);
        cueMeta.set(key, { ...(cur ?? {}), assetPath: url, loaded: true });
        return true;
      } catch {
        emitFallback(key, "asset_decode_failed", url);
        return false;
      }
    },

    has(id) {
      return clips.has(id);
    },

    play(id, opts = {}) {
      const clip = clips.get(id);
      if (!clip) {
        if (isSynthCue(id)) {
          const handle = api.playSynthCue(id, 0.6, {
            ...(opts.bus !== undefined ? { bus: opts.bus } : {}),
            ...(opts.gainDb !== undefined ? { gainDb: opts.gainDb } : {}),
            ...(opts.pitchJitter !== undefined ? { pitchJitter: opts.pitchJitter } : {}),
          });
          if (handle) {
            const meta = cueMeta.get(id);
            emitFallback(id, meta?.failedReason ?? "asset_not_loaded", meta?.assetPath);
          }
          return handle;
        }
        return null;
      }
      const g = ensureGraph();
      if (!g) return null;
      const meta = cueMeta.get(id);
      cueMeta.set(id, {
        ...(meta ?? {}),
        loaded: true,
        lastSource: muted ? "muted" : (unlocked && g.ctx.state === "running") ? "asset" : "blocked",
      });
      const bus = opts.bus !== undefined && isBus(opts.bus) ? opts.bus : clip.bus;
      let index = 0;
      if (clip.buffers.length > 1) {
        // Random variation without immediate repeats.
        const poolCount = clip.lastIndex < 0 ? clip.buffers.length : clip.buffers.length - 1;
        index = Math.floor(random() * poolCount);
        if (clip.lastIndex >= 0 && index >= clip.lastIndex) index++;
        index = clamp(index, 0, clip.buffers.length - 1);
      }
      clip.lastIndex = index;
      const buffer = clip.buffers[index]!;
      const defaultJitter = bus === "sfx" || bus === "ui" ? 0.5 : 0;
      const jitter = clamp(finiteOr(opts.pitchJitter, clip.pitchJitter ?? defaultJitter), 0, 12);
      const rate = clamp(finiteOr(opts.playbackRate, 1), 0.0625, 16) * jitterRate(jitter);
      const loop = opts.loop ?? clip.loop;
      return startVoice(g, id, bus, clip.gainDb + finiteOr(opts.gainDb, 0), (out, t) => {
        const src = g.ctx.createBufferSource();
        src.buffer = buffer;
        src.loop = loop;
        src.playbackRate.setValueAtTime(rate, t);
        src.connect(out);
        src.start(t);
        return { sources: [src], durationSec: loop ? Infinity : buffer.duration / rate };
      }, finiteOr(opts.delaySec, 0));
    },

    playSynthCue(cue, intensity = 0.5, opts = {}) {
      if (!isSynthCue(cue)) throw new Error(`Unknown synth cue: ${String(cue)}`);
      const g = ensureGraph();
      if (!g) return null;
      const k = clamp(finiteOr(intensity, 0.5), 0, 1);
      const bus = opts.bus !== undefined && isBus(opts.bus) ? opts.bus : cue === "confirm" ? "ui" : "sfx";
      const rate = jitterRate(clamp(finiteOr(opts.pitchJitter, 0.4), 0, 12));
      const handle = startVoice(g, `synth:${cue}`, bus, finiteOr(opts.gainDb, 0), synthRecipe(g, cue, k, rate));
      if (handle) synthCueCount++;
      const existing = cueMeta.get(cue);
      cueMeta.set(cue, {
        ...(existing ?? {}),
        loaded: existing?.loaded ?? false,
        lastSource: muted ? "muted" : (unlocked && g.ctx.state === "running") ? "fallback" : "blocked",
        failedReason: existing?.failedReason ?? "synth_fallback",
      });
      return handle;
    },

    duckMusic(dbDrop = 8, holdSec = 0.25, releaseSec = 0.4) {
      const g = ensureGraph();
      if (!g) return;
      const drop = clamp(finiteOr(dbDrop, 8), 0, 60);
      const hold = clamp(finiteOr(holdSec, 0.25), 0, 30);
      const release = clamp(finiteOr(releaseSec, 0.4), 0.01, 30);
      if (drop <= 0) return;
      const t = now(g);
      const current = currentDuckDepth(t);
      const depth = Math.max(drop, current);
      const holdEnd = Math.max(t + DUCK_ATTACK_SEC + hold, current > 0 ? duckHoldEnd : 0);
      const releaseEnd = Math.max(holdEnd + release, current > 0 ? duckReleaseEnd : 0);
      const param = g.musicDuck.gain;
      param.cancelScheduledValues(t);
      param.setValueAtTime(dbToGain(-current), t);
      param.linearRampToValueAtTime(dbToGain(-depth), t + DUCK_ATTACK_SEC);
      param.setValueAtTime(dbToGain(-depth), holdEnd);
      param.linearRampToValueAtTime(1, releaseEnd);
      duckStart = current > 0 ? t - DUCK_ATTACK_SEC : t;
      duckDepthDb = depth;
      duckHoldEnd = holdEnd;
      duckReleaseEnd = releaseEnd;
    },

    setBusVolume(bus, db) {
      if (!isBus(bus)) throw new Error(`Unknown audio bus: ${String(bus)}`);
      busDb[bus] = clamp(finiteOr(db, busDb[bus]), -96, 12);
      const g = graph;
      if (!g) return;
      const t = now(g);
      const param = g.buses[bus].gain;
      param.cancelScheduledValues(t);
      param.setValueAtTime(param.value, t);
      param.linearRampToValueAtTime(dbToGain(busDb[bus]), t + MUTE_RAMP_SEC);
    },

    getBusVolume(bus) {
      return busDb[bus];
    },

    setMuted(next) {
      muted = next === true;
      const g = graph;
      if (!g) return;
      const t = now(g);
      const param = g.master.gain;
      param.cancelScheduledValues(t);
      param.setValueAtTime(param.value, t);
      param.linearRampToValueAtTime(muted ? 0 : 1, t + MUTE_RAMP_SEC);
    },

    isMuted() {
      return muted;
    },

    stopAll() {
      for (const voice of [...voices]) {
        try {
          for (const s of voice.sources) s.stop();
        } catch {
          /* already stopped */
        }
        finishVoice(voice);
      }
    },

    getAudioMetrics() {
      const g = graph;
      const t = g ? now(g) : 0;
      const depth = g ? currentDuckDepth(t) : 0;
      const reduction = g?.limiter.reduction;
      return {
        available: Boolean(g),
        unlocked: unlocked && g?.ctx.state === "running",
        contextState: g ? g.ctx.state : disposed ? "closed" : "unavailable",
        muted,
        busDb: { ...busDb },
        limiterThresholdDb,
        limiterReductionDb: typeof reduction === "number" && Number.isFinite(reduction) ? Math.min(0, reduction) : 0,
        activeVoices: voices.size,
        maxVoices,
        droppedVoices,
        playedCount,
        synthCueCount,
        ducking: depth > 0,
        duckDepthDb: Math.round(depth * 1000) / 1000,
        registeredIds: [...clips.keys()].sort(),
      };
    },

    getAudioProvenanceSnapshot() {
      const g = graph;
      const isUnlocked = unlocked && g?.ctx.state === "running";
      const cues: Record<string, AudioDirectorCueProvenance> = {};
      const ids = new Set<string>([...clips.keys(), ...cueMeta.keys()]);
      for (const id of ids) {
        const meta = cueMeta.get(id);
        const loaded = clips.has(id);
        let source: AudioDirectorCueSource;
        let fallbackReason = meta?.failedReason;
        if (muted) {
          source = "muted";
          fallbackReason = "muted";
        } else if (meta?.lastSource === "fallback" || meta?.failedReason) {
          source = "fallback";
        } else if (!isUnlocked) {
          source = "blocked";
          fallbackReason = "autoplay_blocked";
        } else if (loaded) {
          source = "asset";
          fallbackReason = undefined;
        } else {
          source = "fallback";
          fallbackReason = "asset_not_loaded";
        }
        cues[id] = {
          cueId: id,
          label: labelForCue(id),
          source,
          ...(meta?.assetPath ? { assetPath: meta.assetPath } : {}),
          loaded,
          unlocked: Boolean(isUnlocked),
          ...(fallbackReason ? { fallbackReason } : {}),
          ...(meta?.warningMessage && source === "fallback" ? { warningMessage: meta.warningMessage } : {}),
        };
      }
      return {
        unlocked: Boolean(isUnlocked),
        muted,
        contextState: g ? g.ctx.state : disposed ? "closed" : "unavailable",
        anyFallbackTriggered: fallbackWarnings.length > 0 || synthCueCount > 0,
        cues,
        warnings: [...fallbackWarnings],
      };
    },

    onPlaybackFallback(listener) {
      fallbackListeners.add(listener);
      return () => {
        fallbackListeners.delete(listener);
      };
    },

    async dispose() {
      if (disposed) return;
      api.stopAll();
      const g = graph;
      disposed = true;
      graph = null;
      clips.clear();
      cueMeta.clear();
      fallbackWarnings.length = 0;
      fallbackListeners.clear();
      noiseBuffer = null;
      if (g) {
        for (const node of [...Object.values(g.buses), g.musicDuck, g.master, g.limiter]) {
          try { node.disconnect(); } catch { /* context may already be closed */ }
        }
      }
      if (g?.ctx.close && options.context === undefined) {
        try {
          await g.ctx.close();
        } catch {
          /* already closed */
        }
      }
    },
  };

  if (options.context) ensureGraph();
  return api;
}
