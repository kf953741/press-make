import {
  COMBAT_AUDIO_CUE_IDS,
  type CombatAnalyserNodeLike,
  type CombatAudioContextLike,
  type CombatAudioCueId,
  type CombatAudioNodeLike,
  type CombatAudioParamLike,
  type CombatAudioTelemetry,
  type CombatBufferSourceLike,
  type CombatGainNodeLike,
  type CombatOscillatorLike,
} from "./combat-juice.js";

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                   */
/* -------------------------------------------------------------------------- */

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

interface LcgRng {
  next(): number;
  reset(seed: number): void;
}

function createFastRng(initialSeed: number): LcgRng {
  let state = (initialSeed >>> 0) || 0x6d2b79f5;
  return {
    next(): number {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    },
    reset(seed: number): void {
      state = (seed >>> 0) || 0x6d2b79f5;
    },
  };
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256HexBytes(input: ArrayBuffer | Uint8Array): string {
  const data = input instanceof Uint8Array ? input : new Uint8Array(input);
  const len = data.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

/* -------------------------------------------------------------------------- */
/*  Public Types                                                              */
/* -------------------------------------------------------------------------- */

export interface ThreeAudioParamLike extends CombatAudioParamLike {
  cancelScheduledValues?(cancelTime: number): unknown;
  cancelAndHoldAtTime?(cancelTime: number): unknown;
}

export interface ThreeAudioGainNodeLike extends CombatGainNodeLike {
  gain: ThreeAudioParamLike;
}

export interface ThreeAudioBufferSourceLike extends CombatBufferSourceLike {
  loop?: boolean;
  playbackRate?: ThreeAudioParamLike;
}

export interface ThreeAudioContextLike extends Omit<CombatAudioContextLike, "createBufferSource" | "createGain"> {
  createGain(): ThreeAudioGainNodeLike;
  createBufferSource(): ThreeAudioBufferSourceLike;
  decodeAudioData(
    audioData: ArrayBuffer,
    successCallback?: ((decodedData: AudioBuffer) => void) | null,
    errorCallback?: ((error: unknown) => void) | null,
  ): Promise<AudioBuffer> | void;
}

/**
 * Standard 6-field audio telemetry contract aligned 1:1 with
 * `CombatAudioTelemetry` (`combat-juice.ts`) and `OriginalGameAudioTelemetry` (`original-game.ts`).
 */
export type ThreeAudioBridgeTelemetry = CombatAudioTelemetry;

export interface ThreeAudioBridgeFallbackSynth {
  play(cue: CombatAudioCueId, opts?: { readonly intensity?: number; readonly pitchScale?: number }): boolean;
  unlock?(): void;
  setMuted?(muted: boolean): void;
  getAudioTelemetry?(): CombatAudioTelemetry;
  getStats?(): { readonly unlocked?: boolean };
}

export type ThreeAudioBridgeFetcher = (
  url: string,
  signal: AbortSignal,
) => Promise<ArrayBuffer | { readonly ok: boolean; readonly status?: number; arrayBuffer(): Promise<ArrayBuffer> }>;

export type ThreeAudioCuePlaybackSource = "asset" | "fallback" | "muted" | "blocked";

export type ThreeAudioFallbackReason =
  | "asset_fetch_failed"
  | "asset_decode_failed"
  | "asset_empty"
  | "asset_digest_mismatch"
  | "asset_not_loaded"
  | "asset_not_played"
  | "asset_unconfigured"
  | "buffer_play_failed"
  | "autoplay_blocked"
  | "muted";

export interface ThreeAudioCueProvenance {
  readonly cueId: string;
  readonly label: string;
  readonly kind: "sfx" | "bgm";
  readonly source: ThreeAudioCuePlaybackSource;
  readonly assetPath?: string;
  readonly assetSha256?: string;
  readonly operationId?: string;
  readonly loaded: boolean;
  readonly unlocked: boolean;
  readonly fallbackReason?: ThreeAudioFallbackReason;
  readonly warningMessage?: string;
  readonly playCount: number;
  readonly assetPlayCount: number;
  readonly fallbackPlayCount: number;
}

export interface ThreeAudioPlaybackFallbackEvent {
  readonly cueId: string;
  readonly label: string;
  readonly kind: "sfx" | "bgm";
  readonly source: "fallback" | "blocked" | "muted";
  readonly assetPath?: string;
  readonly assetSha256?: string;
  readonly operationId?: string;
  readonly fallbackReason: ThreeAudioFallbackReason;
  readonly warningMessage: string;
  readonly loaded: boolean;
  readonly unlocked: boolean;
  readonly timestampMs: number;
}

export interface ThreeAudioProvenanceSnapshot {
  readonly unlocked: boolean;
  readonly muted: boolean;
  readonly contextState: AudioContextState | "unavailable";
  readonly allConfiguredAssetsLoaded: boolean;
  readonly anyFallbackTriggered: boolean;
  readonly cues: Readonly<Record<string, ThreeAudioCueProvenance>>;
  readonly warnings: readonly ThreeAudioPlaybackFallbackEvent[];
}

export interface ThreeAudioBridgeOptions {
  /** Optional looping background music URL (e.g. `"assets/audio/bgm-arena.mp3"`). */
  readonly bgmUrl?: string | null;
  /** Target BGM bus volume (default `0.34`, clamped `0..1.5`). */
  readonly bgmVolume?: number;
  /** Target SFX bus volume (default `0.85`, clamped `0..1.5`). */
  readonly sfxVolume?: number;
  /** Master bus volume (default `0.85`, clamped `0..1.5`). */
  readonly masterVolume?: number;
  /** Smooth BGM fade-in duration in seconds on unlock/start (default `0.35`). */
  readonly bgmFadeInSec?: number;
  /** BGM ducking multiplier when `playSfx(..., { duckBgm: true })` fires (default `0.32`). */
  readonly duckLevel?: number;
  /** Total BGM duck-and-restore duration in seconds (default `0.45`). */
  readonly duckDurationSec?: number;
  /** Optional map of cue ID -> audio URL (e.g. `{ hit: "assets/audio/sfx-hit.mp3" }`). */
  readonly sfxUrls?: Readonly<Record<string, string>>;
  /** Optional human-readable labels per cue ID (e.g. `{ heavy_skill: "重击", bgm: "背景音乐" }`). */
  readonly cueLabels?: Readonly<Record<string, string>>;
  /** Optional expected manifest SHA-256 digests per cue ID (including `"bgm"`). */
  readonly cueAssetDigests?: Readonly<Record<string, string>>;
  /** Optional generation operation IDs alongside the accepted manifest paths/digests. */
  readonly cueOperationIds?: Readonly<Record<string, string>>;
  /** Optional expected SHA-256 digest for the BGM asset. */
  readonly bgmAssetSha256?: string;
  /** Optional listener invoked immediately whenever runtime audio fails to decode or falls back to synth. */
  readonly onPlaybackFallback?: (event: ThreeAudioPlaybackFallbackEvent) => void;
  /** Optional procedural fallback synth (e.g. `combatJuice.audio`) used when a cue is loading/missing/failed. */
  readonly fallbackSynth?: ThreeAudioBridgeFallbackSynth | null;
  /** Maximum concurrent one-shot SFX + built-in synth voices (default `16`). */
  readonly maxVoices?: number;
  /** Optional minimum interval in seconds between identical SFX cues (default `0`). */
  readonly minCueIntervalSec?: number;
  /** Deterministic PRNG seed for pitch jitter and built-in noise synthesis. */
  readonly seed?: number;
  /** Start muted (default `false`). */
  readonly muted?: boolean;
  /** Use passive gesture listeners to retry `unlock()` until activation (default `true`). */
  readonly autoUnlockOnGesture?: boolean;
  /** Optional caller-owned Web Audio context (will NOT be closed on `dispose()`). */
  readonly audioContext?: AudioContext | ThreeAudioContextLike | null;
  /** Optional AudioContext factory for testing or custom environments. */
  readonly audioContextFactory?: () => AudioContext | ThreeAudioContextLike | null;
  /** Optional asset fetcher (defaults to `globalThis.fetch`). */
  readonly fetcher?: ThreeAudioBridgeFetcher;
}

export interface ThreeAudioBridgePlaySfxOptions {
  /** Linear gain multiplier for this one-shot cue (default `1.0`, clamped `0..2`). */
  readonly volume?: number;
  /** Symmetric random pitch jitter ratio, e.g. `0.05` => ±5% playbackRate (default `0.05`). */
  readonly pitchJitter?: number;
  /** Base pitch / playbackRate scale before jitter (default `1.0`, clamped `0.5..2.0`). */
  readonly pitchScale?: number;
  /** Smoothly duck BGM volume for heavy hits / ultimates and restore after ~0.45s (default `false`). */
  readonly duckBgm?: boolean;
  /** Optional override for BGM duck duration in seconds. */
  readonly duckDurationSec?: number;
  /** Optional override for BGM duck gain multiplier (0.05..1). */
  readonly duckLevel?: number;
  /** Explicit fallback procedural cue when playing through `fallbackSynth` or built-in synth. */
  readonly fallbackCue?: CombatAudioCueId;
}

export interface ThreeAudioBridgeStats {
  readonly available: boolean;
  readonly unlocked: boolean;
  readonly muted: boolean;
  readonly contextState: AudioContextState | "unavailable";
  readonly bgmUrl: string | null;
  readonly bgmLoaded: boolean;
  readonly bgmFailed: boolean;
  readonly bgmPlaying: boolean;
  readonly loadedSfxCues: readonly string[];
  readonly failedSfxCues: readonly string[];
  readonly cueCount: number;
  readonly playedCount: number;
  readonly bufferPlayedCount: number;
  readonly fallbackPlayedCount: number;
  readonly activeVoiceCount: number;
  readonly duckCount: number;
  readonly lastCue: string | null;
  readonly audioRms: number;
}

export interface ThreeAudioBridge {
  unlock(externalContext?: AudioContext | ThreeAudioContextLike | null): Promise<void>;
  preload(): Promise<void>;
  playSfx(cueId: string, opts?: ThreeAudioBridgePlaySfxOptions): boolean;
  startBgm(opts?: { readonly fadeInSec?: number }): boolean;
  /** Select a loop. Returns whether it is playing now. Pending loads start when ready. */
  playBgm(url: string, opts?: { readonly fadeInSec?: number }): boolean;
  stopBgm(): void;
  setMuted(muted: boolean): void;
  isMuted(): boolean;
  setBgmVolume(volume: number): void;
  setSfxVolume(volume: number): void;
  setMasterVolume(volume: number): void;
  getAudioTelemetry(): ThreeAudioBridgeTelemetry;
  getAudioProvenanceSnapshot(): ThreeAudioProvenanceSnapshot;
  onPlaybackFallback(listener: (event: ThreeAudioPlaybackFallbackEvent) => void): () => void;
  getStats(): ThreeAudioBridgeStats;
  reset(seed?: number): void;
  dispose(): void;
}

/* -------------------------------------------------------------------------- */
/*  Internal Helpers                                                          */
/* -------------------------------------------------------------------------- */

interface ActiveVoiceRecord {
  readonly nodes: CombatAudioNodeLike[];
  readonly sources: Array<CombatOscillatorLike | CombatBufferSourceLike>;
  remainingSources: number;
  cleaned: boolean;
}

const KILL_CUE_RE = /kill|ko|victory|win|clear|level|announce|fanfare|triumph|pickup|coin|chime|reward|score/i;
const HEAVY_CUE_RE = /ult|heavy|skill|blast|boom|explod|slam|meteor|beam|boss|super|crit|smash|thunder|fire/i;
const SWING_CUE_RE = /swing|whoosh|dash|dodge|jump|step|slide|glide|boost|wind|cast|throw|shoot/i;

/** Map any semantic cue name (e.g. `"ult"`, `"victory"`, `"dash"`) to a procedural combat voice. */
export function resolveFallbackCombatCue(
  cueId: string,
  explicitFallback?: CombatAudioCueId,
): CombatAudioCueId {
  if (explicitFallback && COMBAT_AUDIO_CUE_IDS.includes(explicitFallback)) {
    return explicitFallback;
  }
  if ((COMBAT_AUDIO_CUE_IDS as readonly string[]).includes(cueId)) {
    return cueId as CombatAudioCueId;
  }
  if (KILL_CUE_RE.test(cueId)) return "kill_announce";
  if (HEAVY_CUE_RE.test(cueId)) return "heavy_skill";
  if (SWING_CUE_RE.test(cueId)) return "swing";
  return "hit";
}

function getGlobalAudioCtor(): (new () => ThreeAudioContextLike) | undefined {
  const g = globalThis as unknown as {
    AudioContext?: new () => ThreeAudioContextLike;
    webkitAudioContext?: new () => ThreeAudioContextLike;
  };
  return g.AudioContext ?? g.webkitAudioContext;
}

function asContextLike(ctx: AudioContext | ThreeAudioContextLike | null | undefined): ThreeAudioContextLike | null {
  return (ctx ?? null) as ThreeAudioContextLike | null;
}

function decodeAudioBuffer(audio: ThreeAudioContextLike, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise<AudioBuffer>((resolve, reject) => {
    let settled = false;
    const done = (buf: AudioBuffer) => {
      if (!settled) {
        settled = true;
        resolve(buf);
      }
    };
    const fail = (err: unknown) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    try {
      const cloned = data.slice(0);
      const maybePromise = audio.decodeAudioData(cloned, done, fail);
      if (maybePromise && typeof (maybePromise as Promise<AudioBuffer>).then === "function") {
        (maybePromise as Promise<AudioBuffer>).then(done, fail);
      }
    } catch (err) {
      fail(err);
    }
  });
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

const DEFAULT_AUDIO_CUE_LABELS: Readonly<Record<string, string>> = {
  hit: "命中",
  heavy_skill: "重击",
  swing: "挥击",
  kill_announce: "终结",
  bgm: "背景音乐",
};

export function formatThreeAudioPlaybackFallbackWarning(cueLabel: string): string {
  const clean = cueLabel.trim() || "音频";
  return `本局的「${clean}」音效读取失败，暂用内置音效。`;
}

class AudioDecodeStageError extends Error {
  constructor(readonly reason: ThreeAudioFallbackReason, message: string) {
    super(message);
    this.name = "AudioDecodeStageError";
  }
}

async function decodeAudioAsset(
  audio: ThreeAudioContextLike,
  url: string,
  signal: AbortSignal,
  fetcher?: ThreeAudioBridgeFetcher,
  expectedSha256?: string,
): Promise<{ buffer: AudioBuffer; sha256: string }> {
  signal.throwIfAborted();
  let res: ArrayBuffer | { readonly ok: boolean; readonly status?: number; arrayBuffer(): Promise<ArrayBuffer> };
  try {
    res = await untilAborted(fetcher ? fetcher(url, signal) : fetch(url, { signal }), signal);
  } catch (err) {
    if (signal.aborted) throw err;
    throw new AudioDecodeStageError("asset_fetch_failed", "Audio asset fetch failed");
  }
  signal.throwIfAborted();
  if (!(res instanceof ArrayBuffer) && !res.ok) {
    throw new AudioDecodeStageError("asset_fetch_failed", "Audio asset fetch failed");
  }
  let raw: ArrayBuffer;
  try {
    raw = res instanceof ArrayBuffer ? res : await untilAborted(res.arrayBuffer(), signal);
  } catch (err) {
    if (signal.aborted) throw err;
    throw new AudioDecodeStageError("asset_fetch_failed", "Audio asset body read failed");
  }
  signal.throwIfAborted();
  if (raw.byteLength === 0) throw new AudioDecodeStageError("asset_empty", "Empty audio asset");
  const nativeDigest = await globalThis.crypto?.subtle?.digest("SHA-256", raw).catch(() => undefined);
  signal.throwIfAborted();
  const sha256 = nativeDigest
    ? Array.from(new Uint8Array(nativeDigest), (byte) => byte.toString(16).padStart(2, "0")).join("")
    : sha256HexBytes(raw);
  if (expectedSha256 && sha256 !== expectedSha256.trim().toLowerCase()) {
    throw new AudioDecodeStageError("asset_digest_mismatch", "Audio asset SHA-256 mismatch");
  }
  try {
    const buffer = await untilAborted(decodeAudioBuffer(audio, raw), signal);
    if (!(buffer.duration > 0) || !Number.isFinite(buffer.duration)) {
      throw new AudioDecodeStageError("asset_decode_failed", "Decoded audio buffer is empty");
    }
    return { buffer, sha256 };
  } catch (err) {
    if (signal.aborted) throw err;
    throw new AudioDecodeStageError("asset_decode_failed", "Audio asset decode failed");
  }
}

function isContextClosed(audio: ThreeAudioContextLike): boolean {
  return audio.state === "closed";
}

function scheduleRamp(param: ThreeAudioParamLike, targetValue: number, endTime: number): void {
  if (typeof param.linearRampToValueAtTime === "function") {
    param.linearRampToValueAtTime(targetValue, endTime);
  } else {
    param.exponentialRampToValueAtTime(Math.max(0.0001, targetValue), endTime);
    if (targetValue === 0) param.setValueAtTime(0, endTime);
  }
}

/* -------------------------------------------------------------------------- */
/*  createThreeAudioBridge                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Turnkey 3D game audio bridge for AI-generated BGM/SFX (`assets/audio/*.mp3|*.wav|*.ogg`):
 * - Autoplay-safe `unlock()` with smooth looping BGM fade-in and optional passive first-gesture capture
 * - Decoded `AudioBuffer` SFX pool with subtle pitch jitter and BGM ducking (`duckBgm: true`)
 * - Seamless procedural fallback (`fallbackSynth` or built-in Web Audio synth) when files are loading/missing/offline
 * - Global mute toggle, cache-preserving `reset()`, leak-free `dispose()`
 * - Real `AnalyserNode` 6-field `getAudioTelemetry()` matching `createOriginalThreeGame` & `audio_responsiveness`
 */
export function createThreeAudioBridge(options: ThreeAudioBridgeOptions = {}): ThreeAudioBridge {
  const initialSeed = options.seed ?? 0x3da0d10;
  const rng = createFastRng(initialSeed);
  let bgmUrl = options.bgmUrl?.trim() || null;
  let manifestBgmPath = bgmUrl;
  const sfxEntries: ReadonlyArray<readonly [string, string]> = options.sfxUrls
    ? Object.entries(options.sfxUrls)
        .filter(([k, v]) => k.trim().length > 0 && typeof v === "string" && v.trim().length > 0)
        .map(([k, v]) => [k.trim(), v.trim()] as const)
    : [];
  const sfxUrlMap = new Map<string, string>(sfxEntries);
  const fallbackSynth = options.fallbackSynth ?? null;
  const maxVoices = clamp(Math.floor(finiteOr(options.maxVoices, 16)), 1, 32);
  const minCueIntervalSec = clamp(finiteOr(options.minCueIntervalSec, 0), 0, 1);
  const defaultBgmFadeInSec = clamp(finiteOr(options.bgmFadeInSec, 0.35), 0, 4);
  const defaultDuckLevel = clamp(finiteOr(options.duckLevel, 0.32), 0.05, 1);
  const defaultDuckDurationSec = clamp(finiteOr(options.duckDurationSec, 0.45), 0.08, 3);
  const autoUnlockOnGesture = options.autoUnlockOnGesture ?? true;

  let bgmVolume = clamp(finiteOr(options.bgmVolume, 0.34), 0, 1.5);
  let sfxVolume = clamp(finiteOr(options.sfxVolume, 0.85), 0, 1.5);
  let masterVolume = clamp(finiteOr(options.masterVolume, 0.85), 0, 1.5);
  let muted = Boolean(options.muted);
  let disposed = false;
  let wantsAudio = true;

  let ctx: ThreeAudioContextLike | null = asContextLike(options.audioContext);
  let ownsContext = !ctx;
  let masterGain: ThreeAudioGainNodeLike | null = null;
  let bgmGain: ThreeAudioGainNodeLike | null = null;
  let sfxGain: ThreeAudioGainNodeLike | null = null;
  let analyser: CombatAnalyserNodeLike | null = null;
  const analyserSamples = new Float32Array(256);
  let noiseBuffer: AudioBuffer | null = null;
  const busNodes: CombatAudioNodeLike[] = [];

  // Decoded buffer caches (preserved across reset())
  let bgmBuffer: AudioBuffer | null = null;
  let bgmFailed = false;
  let bgmFadeInSec = defaultBgmFadeInSec;
  let bgmLoad: { controller: AbortController; promise: Promise<void> } | null = null;
  const sfxLoadController = new AbortController();
  const sfxBuffers = new Map<string, AudioBuffer>();
  const failedSfx = new Set<string>();
  const sfxLoadPromises = new Map<string, Promise<void>>();

  // Active playback state
  let bgmSource: ThreeAudioBufferSourceLike | null = null;
  let bgmPlaying = false;
  let bgmExplicitlyStopped = false;
  let bgmDuckUntilTime = 0;
  const activeVoices: ActiveVoiceRecord[] = [];
  const lastCueTime = new Map<string, number>();

  // Per-cue playback provenance state
  interface MutableCueProvenance {
    readonly cueId: string;
    readonly label: string;
    readonly kind: "sfx" | "bgm";
    assetPath?: string;
    assetSha256?: string;
    operationId?: string;
    loaded: boolean;
    loadErrorReason?: ThreeAudioFallbackReason;
    lastOutcome?: ThreeAudioCuePlaybackSource;
    fallbackReason?: ThreeAudioFallbackReason;
    warningMessage?: string;
    playCount: number;
    assetPlayCount: number;
    fallbackPlayCount: number;
  }

  const cueLabels = options.cueLabels ?? {};
  const cueAssetDigests = options.cueAssetDigests ?? {};
  const fallbackListeners = new Set<(event: ThreeAudioPlaybackFallbackEvent) => void>();
  if (options.onPlaybackFallback) {
    fallbackListeners.add(options.onPlaybackFallback);
  }
  const fallbackWarnings: ThreeAudioPlaybackFallbackEvent[] = [];
  const emittedWarningKeys = new Set<string>();
  const cueProvenanceMap = new Map<string, MutableCueProvenance>();

  function resolveCueLabel(cueId: string): string {
    const label = Object.hasOwn(cueLabels, cueId) ? cueLabels[cueId]?.trim() : undefined;
    return label || (Object.hasOwn(DEFAULT_AUDIO_CUE_LABELS, cueId) ? DEFAULT_AUDIO_CUE_LABELS[cueId]! : cueId);
  }

  const cueKey = (cueId: string, kind: "sfx" | "bgm"): string =>
    kind === "sfx" && (cueId === "bgm" || cueId.startsWith("sfx:")) ? `sfx:${cueId}` : cueId;
  const evidencePath = (url: string | undefined): string | undefined =>
    url && !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url) ? url.split(/[?#]/, 1)[0] : undefined;

  function getOrCreateCueProvenance(
    cueId: string,
    kind: "sfx" | "bgm",
    assetPath?: string,
  ): MutableCueProvenance {
    const key = cueKey(cueId, kind);
    const existing = cueProvenanceMap.get(key);
    if (existing && (assetPath === undefined || evidencePath(assetPath) === existing.assetPath)) return existing;
    const bound = kind !== "bgm" || assetPath === manifestBgmPath;
    const operationId = bound ? options.cueOperationIds?.[cueId] : undefined;
    const safePath = evidencePath(assetPath);
    const created: MutableCueProvenance = {
      cueId,
      label: resolveCueLabel(cueId),
      kind,
      ...(safePath ? { assetPath: safePath } : {}),
      ...(typeof operationId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(operationId) ? { operationId } : {}),
      loaded: false,
      playCount: 0,
      assetPlayCount: 0,
      fallbackPlayCount: 0,
    };
    cueProvenanceMap.set(key, created);
    return created;
  }

  if (bgmUrl) {
    getOrCreateCueProvenance("bgm", "bgm", bgmUrl);
  }
  for (const [cueId, url] of sfxUrlMap.entries()) {
    getOrCreateCueProvenance(cueId, "sfx", url);
  }

  function isAudioUnlockedNow(): boolean {
    return !disposed && wantsAudio && (ctx?.state === "running" || isFallbackUnlocked());
  }

  function emitPlaybackFallback(
    record: MutableCueProvenance,
    reason: ThreeAudioFallbackReason,
    source: "fallback" | "blocked" | "muted" = "fallback",
  ): void {
    const warningMessage = record.kind === "bgm" && source === "blocked"
      ? `本局的「${record.label}」音乐读取失败。`
      : formatThreeAudioPlaybackFallbackWarning(record.label);
    record.fallbackReason = reason;
    record.warningMessage = warningMessage;
    const dedupeKey = JSON.stringify([record.kind, record.cueId, record.assetPath, source, reason]);
    if (emittedWarningKeys.has(dedupeKey)) return;
    const event: ThreeAudioPlaybackFallbackEvent = {
      cueId: record.cueId,
      label: record.label,
      kind: record.kind,
      source,
      ...(record.assetPath ? { assetPath: record.assetPath } : {}),
      ...(record.assetSha256 ? { assetSha256: record.assetSha256 } : {}),
      ...(record.operationId ? { operationId: record.operationId } : {}),
      fallbackReason: reason,
      warningMessage,
      loaded: record.loaded,
      unlocked: isAudioUnlockedNow(),
      timestampMs: Date.now(),
    };
    emittedWarningKeys.add(dedupeKey);
    fallbackWarnings.push(event);
    if (fallbackWarnings.length > 64) {
      const oldest = fallbackWarnings.shift()!;
      emittedWarningKeys.delete(JSON.stringify([oldest.kind, oldest.cueId, oldest.assetPath, oldest.source, oldest.fallbackReason]));
    }
    for (const listener of fallbackListeners) {
      try {
        listener(event);
      } catch {
        // Isolate caller callback failures from audio playback resilience.
      }
    }
  }

  // Telemetry & stats state
  let cueCount = 0;
  let playedCount = 0;
  let bufferPlayedCount = 0;
  let fallbackPlayedCount = 0;
  let duckCount = 0;
  let lastCue: string | null = null;
  let peakDelta = 0;
  let previousPeak = 0;
  let lastRms = 0;
  let resetQuietUntilAudioTime = 0;
  let fallbackCueBaseline = 0;
  let fallbackCuesTriggeredByBridge = 0;
  let lastSeenFallbackCueCount = 0;

  // Optional window first-gesture unlock listeners
  let gestureCleanups: Array<() => void> = [];

  function removeGestureListeners(): void {
    for (let i = 0; i < gestureCleanups.length; i++) {
      try {
        gestureCleanups[i]!();
      } catch {
        // Ignore teardown listener errors
      }
    }
    gestureCleanups = [];
  }

  function attachGestureListeners(): void {
    if (!autoUnlockOnGesture || disposed) return;
    const target = typeof window !== "undefined" ? window : typeof document !== "undefined" ? document : null;
    if (!target || typeof target.addEventListener !== "function") return;
    const onGesture = () => {
      void unlock();
    };
    const events = ["pointerdown", "touchstart", "keydown"] as const;
    for (const ev of events) {
      target.addEventListener(ev, onGesture, { passive: true, capture: true });
      gestureCleanups.push(() => {
        target.removeEventListener(ev, onGesture, true);
      });
    }
  }

  function cleanupVoice(voice: ActiveVoiceRecord, forceStop: boolean): void {
    if (voice.cleaned) return;
    voice.cleaned = true;
    for (let i = 0; i < voice.sources.length; i++) {
      const src = voice.sources[i]!;
      src.onended = null;
      if (forceStop) {
        try {
          src.stop();
        } catch {
          // Ignore already-stopped sources
        }
      }
    }
    for (let i = 0; i < voice.nodes.length; i++) {
      try {
        voice.nodes[i]!.disconnect();
      } catch {
        // Ignore already-disconnected nodes
      }
    }
    const idx = activeVoices.indexOf(voice);
    if (idx >= 0) activeVoices.splice(idx, 1);
  }

  function stopBgmSource(): void {
    const src = bgmSource;
    bgmSource = null;
    bgmPlaying = false;
    bgmDuckUntilTime = 0;
    if (!src) return;
    src.onended = null;
    try {
      src.stop();
    } catch {
      // Ignore already-stopped BGM
    }
    try {
      src.disconnect();
    } catch {
      // Ignore already-disconnected BGM
    }
  }

  function ensureBus(audio: ThreeAudioContextLike): boolean {
    if (masterGain && bgmGain && sfxGain) return true;
    try {
      const master = audio.createGain();
      busNodes.push(master);
      master.gain.value = muted ? 0 : masterVolume;
      const bgm = audio.createGain();
      busNodes.push(bgm);
      bgm.gain.value = bgmVolume;
      const sfx = audio.createGain();
      busNodes.push(sfx);
      sfx.gain.value = sfxVolume;

      bgm.connect(master);
      sfx.connect(master);

      let outputTail: CombatAudioNodeLike = master;
      if (audio.createDynamicsCompressor) {
        const comp = audio.createDynamicsCompressor();
        busNodes.push(comp);
        outputTail.connect(comp);
        outputTail = comp;
      }
      outputTail.connect(audio.destination);

      // Deterministic noise buffer for built-in fallback synth
      const sr = Math.max(8000, audio.sampleRate || 44100);
      const len = Math.max(1, Math.floor(sr * 0.35));
      const buf = audio.createBuffer(1, len, sr);
      const ch = buf.getChannelData(0);
      const noiseRng = createFastRng(initialSeed ^ 0x55aa);
      for (let i = 0; i < len; i++) {
        ch[i] = noiseRng.next() * 2 - 1;
      }
      noiseBuffer = buf;

      masterGain = master;
      bgmGain = bgm;
      sfxGain = sfx;

      // Side-tap AnalyserNode so missing/throwing analysers never block audible output
      try {
        const meter = audio.createAnalyser?.();
        if (meter) {
          busNodes.push(meter);
          meter.fftSize = analyserSamples.length;
          outputTail.connect(meter);
          analyser = meter;
        }
      } catch {
        // Continue with destination-only output if analyser creation fails
      }
      return true;
    } catch {
      for (let i = 0; i < busNodes.length; i++) {
        try {
          busNodes[i]!.disconnect();
        } catch {
          // Ignore
        }
      }
      busNodes.length = 0;
      masterGain = bgmGain = sfxGain = null;
      analyser = null;
      noiseBuffer = null;
      return false;
    }
  }

  function startBgmInternal(): boolean {
    if (disposed || muted || !wantsAudio || bgmExplicitlyStopped) return false;
    if (!ctx || ctx.state !== "running" || !bgmBuffer) return false;
    if (!ensureBus(ctx) || !bgmGain) return false;
    if (bgmSource && bgmPlaying) return true;

    try {
      const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
      const src = ctx.createBufferSource();
      bgmSource = src;
      src.buffer = bgmBuffer;
      src.loop = true;
      src.connect(bgmGain);

      bgmGain.gain.cancelScheduledValues?.(now);
      if (bgmFadeInSec > 0.01 && bgmVolume > 0) {
        bgmGain.gain.setValueAtTime(0.0001, now);
        scheduleRamp(bgmGain.gain, bgmVolume, now + bgmFadeInSec);
      } else {
        bgmGain.gain.setValueAtTime(bgmVolume, now);
      }

      src.onended = () => {
        if (bgmSource === src) {
          bgmSource = null;
          bgmPlaying = false;
        }
        try {
          src.disconnect();
        } catch {
          // Ignore
        }
      };

      bgmPlaying = true;
      src.start(now);
      bgmDuckUntilTime = 0;
      resetQuietUntilAudioTime = 0;
      const bgmRec = getOrCreateCueProvenance("bgm", "bgm", bgmUrl ?? undefined);
      bgmRec.loaded = true;
      bgmRec.lastOutcome = "asset";
      delete bgmRec.fallbackReason;
      delete bgmRec.warningMessage;
      bgmRec.playCount += 1;
      bgmRec.assetPlayCount += 1;
      return true;
    } catch {
      stopBgmSource();
      if (bgmUrl) {
        const record = getOrCreateCueProvenance("bgm", "bgm", bgmUrl);
        record.lastOutcome = "blocked";
        emitPlaybackFallback(record, "buffer_play_failed", "blocked");
      }
      return false;
    }
  }

  function applyBgmDuck(opts?: ThreeAudioBridgePlaySfxOptions): void {
    if (!opts?.duckBgm || !bgmPlaying || muted || !bgmVolume || !bgmGain || !ctx || ctx.state !== "running") return;
    const now = ctx.currentTime;
    if (!Number.isFinite(now)) return;
    const dur = clamp(finiteOr(opts.duckDurationSec, defaultDuckDurationSec), 0.08, 3);
    const level = clamp(finiteOr(opts.duckLevel, defaultDuckLevel), 0.05, 1);
    const duckedGain = Math.max(0.0001, bgmVolume * level);
    const attackSec = Math.min(0.03, dur * 0.25);
    const holdSec = Math.min(0.14, dur * 0.35);
    const restoreTime = Math.max(bgmDuckUntilTime, now + dur);

    try {
      // Read live computed value BEFORE cancelling scheduled automation to avoid audible snaps
      const currentVal = Number.isFinite(bgmGain.gain.value) && bgmGain.gain.value > 0
        ? Math.min(bgmVolume, bgmGain.gain.value)
        : bgmVolume;
      if (bgmGain.gain.cancelAndHoldAtTime) {
        bgmGain.gain.cancelAndHoldAtTime(now);
      } else {
        bgmGain.gain.cancelScheduledValues?.(now);
        bgmGain.gain.setValueAtTime(Math.max(0.0001, currentVal), now);
      }
      scheduleRamp(bgmGain.gain, duckedGain, now + attackSec);
      if (holdSec > attackSec && now + holdSec < restoreTime) {
        bgmGain.gain.setValueAtTime(duckedGain, now + holdSec);
      }
      scheduleRamp(bgmGain.gain, bgmVolume, restoreTime);
      bgmDuckUntilTime = restoreTime;
      duckCount += 1;
    } catch {
      // Never throw on ducking param ramps
    }
  }

  function loadBgmAsset(audio: ThreeAudioContextLike): Promise<void> {
    if (!bgmUrl || bgmBuffer || bgmFailed) return Promise.resolve();
    if (bgmLoad) return bgmLoad.promise;
    const controller = new AbortController();
    const url = bgmUrl;
    const bgmRec = getOrCreateCueProvenance("bgm", "bgm", url);
    const promise = (async () => {
      try {
        const expectedSha = url === manifestBgmPath ? options.bgmAssetSha256 ?? cueAssetDigests.bgm : undefined;
        const decoded = await decodeAudioAsset(audio, url, controller.signal, options.fetcher, expectedSha);
        if (controller.signal.aborted || disposed || isContextClosed(audio)) return;
        bgmBuffer = decoded.buffer;
        bgmRec.loaded = true;
        bgmRec.assetSha256 = decoded.sha256;
        delete bgmRec.loadErrorReason;
        if (ctx === audio) startBgmInternal();
      } catch (err) {
        if (!disposed && !controller.signal.aborted) {
          bgmFailed = true;
          const reason: ThreeAudioFallbackReason =
            err instanceof AudioDecodeStageError ? err.reason : "asset_decode_failed";
          bgmRec.loaded = false;
          bgmRec.loadErrorReason = reason;
          bgmRec.lastOutcome = "blocked";
          emitPlaybackFallback(bgmRec, reason, "blocked");
        }
      } finally {
        if (!controller.signal.aborted) bgmLoad = null;
      }
    })();
    bgmLoad = { controller, promise };
    return promise;
  }

  function loadSfxAsset(audio: ThreeAudioContextLike, cueId: string, url: string): Promise<void> {
    if (sfxBuffers.has(cueId) || failedSfx.has(cueId)) return Promise.resolve();
    const inflight = sfxLoadPromises.get(cueId);
    if (inflight) return inflight;
    const rec = getOrCreateCueProvenance(cueId, "sfx", url);
    const p = (async () => {
      try {
        const digest = Object.hasOwn(cueAssetDigests, cueId) ? cueAssetDigests[cueId] : undefined;
        const decoded = await decodeAudioAsset(audio, url, sfxLoadController.signal, options.fetcher, digest);
        if (disposed || isContextClosed(audio)) return;
        sfxBuffers.set(cueId, decoded.buffer);
        rec.loaded = true;
        rec.assetSha256 = decoded.sha256;
        delete rec.loadErrorReason;
      } catch (err) {
        if (!disposed) {
          failedSfx.add(cueId);
          const reason: ThreeAudioFallbackReason =
            err instanceof AudioDecodeStageError ? err.reason : "asset_decode_failed";
          rec.loaded = false;
          rec.loadErrorReason = reason;
          rec.lastOutcome = "fallback";
          emitPlaybackFallback(rec, reason, "fallback");
        }
      } finally {
        sfxLoadPromises.delete(cueId);
      }
    })();
    sfxLoadPromises.set(cueId, p);
    return p;
  }

  function loadAllConfiguredAssets(audio: ThreeAudioContextLike): Promise<void> {
    if (disposed || audio.state === "closed") return Promise.resolve();
    const tasks: Promise<void>[] = [];
    if (bgmUrl) tasks.push(loadBgmAsset(audio));
    for (const [cueId, url] of sfxUrlMap.entries()) {
      tasks.push(loadSfxAsset(audio, cueId, url));
    }
    return Promise.all(tasks).then(() => undefined);
  }

  function evictVoiceIfFull(): void {
    while (activeVoices.length >= maxVoices) {
      const oldest = activeVoices[0];
      if (oldest) cleanupVoice(oldest, true);
      else break;
    }
  }

  function playDecodedBuffer(
    audio: ThreeAudioContextLike,
    buffer: AudioBuffer,
    volumeScale: number,
    pitch: number,
  ): boolean {
    if (!ensureBus(audio) || !sfxGain) return false;
    const now = audio.currentTime;
    if (!Number.isFinite(now)) return false;

    evictVoiceIfFull();
    const voice: ActiveVoiceRecord = { nodes: [], sources: [], remainingSources: 0, cleaned: false };
    try {
      const src = audio.createBufferSource();
      voice.nodes.push(src);
      const gain = audio.createGain();
      voice.nodes.push(gain);
      voice.sources.push(src);
      voice.remainingSources = 1;

      src.buffer = buffer;
      src.loop = false;
      if (src.playbackRate) {
        if (typeof src.playbackRate.setValueAtTime === "function") {
          src.playbackRate.setValueAtTime(pitch, now);
        } else {
          src.playbackRate.value = pitch;
        }
      }
      gain.gain.setValueAtTime(volumeScale, now);
      src.connect(gain);
      gain.connect(sfxGain);

      src.onended = () => {
        if (voice.cleaned) return;
        voice.remainingSources -= 1;
        if (voice.remainingSources <= 0) cleanupVoice(voice, false);
      };

      activeVoices.push(voice);
      src.start(now);
      return true;
    } catch {
      cleanupVoice(voice, true);
      return false;
    }
  }

  function playBuiltinSynth(
    audio: ThreeAudioContextLike,
    cue: CombatAudioCueId,
    intensity: number,
    pitch: number,
  ): boolean {
    if (!ensureBus(audio) || !sfxGain) return false;
    const now = audio.currentTime;
    if (!Number.isFinite(now)) return false;

    evictVoiceIfFull();
    const voice: ActiveVoiceRecord = { nodes: [], sources: [], remainingSources: 0, cleaned: false };

    const bindSource = (src: CombatOscillatorLike | CombatBufferSourceLike): void => {
      voice.sources.push(src);
      voice.remainingSources += 1;
      src.onended = () => {
        if (voice.cleaned) return;
        voice.remainingSources -= 1;
        if (voice.remainingSources <= 0) cleanupVoice(voice, false);
      };
    };

    const addTone = (
      type: OscillatorType,
      fStart: number,
      fEnd: number,
      dur: number,
      peak: number,
      offset = 0,
      lpHz?: number,
    ): void => {
      const t0 = now + offset;
      const t1 = t0 + Math.max(0.025, dur);
      const osc = audio.createOscillator();
      voice.nodes.push(osc);
      const env = audio.createGain();
      voice.nodes.push(env);
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(30, fStart * pitch), t0);
      osc.frequency.exponentialRampToValueAtTime(Math.max(30, fEnd * pitch), t1);
      env.gain.setValueAtTime(0.0001, t0);
      env.gain.exponentialRampToValueAtTime(Math.max(0.001, peak * intensity), t0 + Math.min(0.01, dur * 0.2));
      env.gain.exponentialRampToValueAtTime(0.0001, t1);
      if (lpHz !== undefined) {
        const flt = audio.createBiquadFilter();
        voice.nodes.push(flt);
        flt.type = "lowpass";
        flt.frequency.setValueAtTime(lpHz, t0);
        flt.Q.setValueAtTime(1.1, t0);
        osc.connect(flt);
        flt.connect(env);
      } else {
        osc.connect(env);
      }
      env.connect(sfxGain!);
      bindSource(osc);
      osc.start(t0);
      osc.stop(t1 + 0.008);
    };

    const addNoise = (
      filterType: BiquadFilterType,
      fStart: number,
      fEnd: number,
      q: number,
      dur: number,
      peak: number,
    ): void => {
      if (!noiseBuffer) return;
      const t0 = now;
      const t1 = t0 + Math.max(0.02, dur);
      const src = audio.createBufferSource();
      voice.nodes.push(src);
      const flt = audio.createBiquadFilter();
      voice.nodes.push(flt);
      const env = audio.createGain();
      voice.nodes.push(env);
      src.buffer = noiseBuffer;
      flt.type = filterType;
      flt.frequency.setValueAtTime(Math.max(60, fStart * pitch), t0);
      flt.frequency.exponentialRampToValueAtTime(Math.max(60, fEnd * pitch), t1);
      flt.Q.setValueAtTime(q, t0);
      env.gain.setValueAtTime(0.0001, t0);
      env.gain.exponentialRampToValueAtTime(Math.max(0.001, peak * intensity), t0 + Math.min(0.008, dur * 0.2));
      env.gain.exponentialRampToValueAtTime(0.0001, t1);
      src.connect(flt);
      flt.connect(env);
      env.connect(sfxGain!);
      bindSource(src);
      src.start(t0);
      src.stop(t1 + 0.008);
    };

    try {
      switch (cue) {
        case "swing":
          addNoise("bandpass", 1850, 520, 1.9, 0.11, 0.22);
          addTone("sine", 390, 195, 0.085, 0.09);
          break;
        case "hit":
          addTone("triangle", 1360, 690, 0.085, 0.22, 0, 3800);
          addNoise("highpass", 2400, 1500, 1.1, 0.06, 0.2);
          addTone("sine", 240, 95, 0.07, 0.16);
          break;
        case "heavy_skill":
          addTone("sine", 165, 46, 0.25, 0.36);
          addTone("sawtooth", 310, 660, 0.19, 0.15, 0.01, 1650);
          addNoise("bandpass", 920, 240, 1.2, 0.2, 0.26);
          break;
        case "kill_announce":
          addTone("sine", 180, 68, 0.15, 0.18, 0);
          addTone("triangle", 523.25, 523.25, 0.2, 0.2, 0, 4200);
          addTone("triangle", 659.25, 659.25, 0.24, 0.2, 0.065, 4600);
          addTone("sine", 1046.5, 1046.5, 0.36, 0.22, 0.13);
          break;
      }
      activeVoices.push(voice);
      return true;
    } catch {
      cleanupVoice(voice, true);
      return false;
    }
  }

  function unlock(externalContext?: AudioContext | ThreeAudioContextLike | null): Promise<void> {
    if (disposed) return Promise.resolve();
    wantsAudio = true;

    try {
      fallbackSynth?.unlock?.();
      if (muted) fallbackSynth?.setMuted?.(true);
    } catch {
      // Keep bridge resilient if fallbackSynth throws
    }

    try {
      if (!ctx) {
        const adopted = asContextLike(externalContext);
        if (adopted) {
          ctx = adopted;
          ownsContext = false;
        } else if (options.audioContextFactory) {
          ctx = asContextLike(options.audioContextFactory());
          ownsContext = Boolean(ctx);
        } else {
          const Ctor = getGlobalAudioCtor();
          ctx = Ctor ? new Ctor() : null;
          ownsContext = Boolean(ctx);
        }
      }
    } catch {
      ctx = null;
      return Promise.resolve();
    }

    const audio = ctx;
    if (!audio || audio.state === "closed") return Promise.resolve();

    const finishActivation = (): void => {
      if (disposed || !wantsAudio || ctx !== audio || audio.state !== "running") return;
      removeGestureListeners();
      ensureBus(audio);
      if (bgmBuffer) {
        startBgmInternal();
      }
      void loadAllConfiguredAssets(audio);
    };

    if (audio.state === "running") {
      finishActivation();
      return Promise.resolve();
    }

    try {
      return Promise.resolve(audio.resume())
        .then(() => {
          finishActivation();
        })
        .catch(() => {
          // Autoplay rejections are never fatal
        });
    } catch {
      return Promise.resolve();
    }
  }

  function preload(): Promise<void> {
    if (disposed || !ctx || ctx.state === "closed") return Promise.resolve();
    return loadAllConfiguredAssets(ctx);
  }

  function startBgm(opts?: { readonly fadeInSec?: number }): boolean {
    if (disposed) return false;
    bgmExplicitlyStopped = false;
    bgmFadeInSec = clamp(finiteOr(opts?.fadeInSec, defaultBgmFadeInSec), 0, 4);
    if (ctx && !bgmBuffer && !isContextClosed(ctx)) void loadBgmAsset(ctx);
    return startBgmInternal();
  }

  function readFallbackTelemetry(): CombatAudioTelemetry | undefined {
    if (disposed) return undefined;
    try {
      return fallbackSynth?.getAudioTelemetry?.();
    } catch {
      return undefined;
    }
  }

  function isFallbackUnlocked(): boolean {
    if (disposed) return false;
    try {
      return fallbackSynth?.getStats?.().unlocked ?? readFallbackTelemetry()?.audioUnlocked ?? false;
    } catch {
      return false;
    }
  }

  function playSfx(cueId: string, opts: ThreeAudioBridgePlaySfxOptions = {}): boolean {
    if (disposed) return false;
    const normalizedCue = typeof cueId === "string" ? cueId.trim() : "";
    if (!normalizedCue) return false;

    cueCount += 1;
    lastCue = normalizedCue;
    const rec = getOrCreateCueProvenance(normalizedCue, "sfx", sfxUrlMap.get(normalizedCue));

    const volumeScale = clamp(finiteOr(opts.volume, 1.0), 0, 2.0);
    if (muted || volumeScale === 0 || masterVolume === 0 || sfxVolume === 0) {
      rec.lastOutcome = "muted";
      rec.fallbackReason = "muted";
      return false;
    }
    if (!wantsAudio) {
      return false;
    }

    const audio = ctx;
    const bridgeRunning = Boolean(audio && audio.state === "running");
    if (!bridgeRunning && !isFallbackUnlocked()) {
      rec.lastOutcome = "blocked";
      rec.fallbackReason = "autoplay_blocked";
      return false;
    }

    const now = bridgeRunning && audio && Number.isFinite(audio.currentTime) ? audio.currentTime : NaN;
    if (minCueIntervalSec > 0 && Number.isFinite(now)) {
      if (now - (lastCueTime.get(normalizedCue) ?? -Infinity) < minCueIntervalSec) {
        return false;
      }
      lastCueTime.set(normalizedCue, now);
    }

    const jitterRange = clamp(finiteOr(opts.pitchJitter, 0.05), 0, 0.35);
    const basePitch = clamp(finiteOr(opts.pitchScale, 1.0), 0.5, 2.0);
    const pitch = clamp(basePitch * (1 + (rng.next() * 2 - 1) * jitterRange), 0.5, 2.0);

    // 1. Decoded AudioBuffer fast path
    const decoded = sfxBuffers.get(normalizedCue);
    let bufferPlayFailed = false;
    if (decoded && bridgeRunning && audio) {
      if (playDecodedBuffer(audio, decoded, volumeScale, pitch)) {
        playedCount += 1;
        bufferPlayedCount += 1;
        rec.loaded = true;
        rec.lastOutcome = "asset";
        delete rec.fallbackReason;
        delete rec.warningMessage;
        rec.playCount += 1;
        rec.assetPlayCount += 1;
        resetQuietUntilAudioTime = 0;
        applyBgmDuck(opts);
        return true;
      }
      bufferPlayFailed = true;
    } else if (bridgeRunning && audio && sfxUrlMap.has(normalizedCue) && !failedSfx.has(normalizedCue)) {
      // Opportunistically kick off lazy decode if preload wasn't triggered yet
      void loadSfxAsset(audio, normalizedCue, sfxUrlMap.get(normalizedCue)!);
    }

    // 2. Seamless fallback path (external fallbackSynth -> built-in lightweight synth)
    const fallbackReason: ThreeAudioFallbackReason = bufferPlayFailed
      ? "buffer_play_failed"
      : rec.loadErrorReason
        ? rec.loadErrorReason
        : sfxUrlMap.has(normalizedCue)
          ? "asset_not_loaded"
          : "asset_unconfigured";
    const fallbackCue = resolveFallbackCombatCue(normalizedCue, opts.fallbackCue);
    if (fallbackSynth) {
      try {
        const beforeFallbackCues = readFallbackTelemetry()?.audioCueCount;
        const ok = fallbackSynth.play(fallbackCue, {
          intensity: clamp(volumeScale, 0.1, 1.5),
          pitchScale: pitch,
        });
        if (ok) {
          const afterFallbackCues = readFallbackTelemetry()?.audioCueCount;
          if (
            typeof beforeFallbackCues === "number" &&
            typeof afterFallbackCues === "number" &&
            afterFallbackCues > beforeFallbackCues
          ) {
            fallbackCuesTriggeredByBridge += afterFallbackCues - beforeFallbackCues;
          } else {
            fallbackCuesTriggeredByBridge += 1;
          }
          playedCount += 1;
          fallbackPlayedCount += 1;
          rec.lastOutcome = "fallback";
          rec.playCount += 1;
          rec.fallbackPlayCount += 1;
          emitPlaybackFallback(rec, fallbackReason, "fallback");
          resetQuietUntilAudioTime = 0;
          applyBgmDuck(opts);
          return true;
        }
      } catch {
        // Fall through to built-in synth
      }
    }

    // 3. Built-in zero-asset procedural Web Audio fallback routed through bridge master & analyser
    if (bridgeRunning && audio) {
      if (playBuiltinSynth(audio, fallbackCue, clamp(volumeScale, 0.1, 1.5), pitch)) {
        playedCount += 1;
        fallbackPlayedCount += 1;
        rec.lastOutcome = "fallback";
        rec.playCount += 1;
        rec.fallbackPlayCount += 1;
        emitPlaybackFallback(rec, fallbackReason, "fallback");
        resetQuietUntilAudioTime = 0;
        applyBgmDuck(opts);
        return true;
      }
    }

    rec.lastOutcome = "blocked";
    rec.fallbackReason = fallbackReason;
    return false;
  }

  attachGestureListeners();

  return {
    unlock,
    preload,
    playSfx,
    startBgm,

    playBgm(url, opts): boolean {
      const nextUrl = url.trim();
      if (disposed || !nextUrl) return false;
      if (nextUrl !== bgmUrl) {
        stopBgmSource();
        bgmLoad?.controller.abort();
        bgmLoad = null;
        bgmBuffer = null;
        bgmUrl = nextUrl;
        manifestBgmPath ??= nextUrl;
        cueProvenanceMap.delete("bgm");
        getOrCreateCueProvenance("bgm", "bgm", nextUrl);
      }
      bgmFailed = false;
      return startBgm(opts);
    },

    stopBgm(): void {
      bgmExplicitlyStopped = true;
      stopBgmSource();
    },

    setMuted(nextMuted: boolean): void {
      if (disposed) return;
      muted = Boolean(nextMuted);
      if (muted) {
        previousPeak = 0;
        lastRms = 0;
        for (const voice of [...activeVoices]) cleanupVoice(voice, true);
        lastCueTime.clear();
      }
      if (masterGain) {
        const now = ctx && Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
        const target = muted ? 0 : masterVolume;
        masterGain.gain.cancelScheduledValues?.(now);
        masterGain.gain.setValueAtTime(target, now);
        masterGain.gain.value = target;
      }
      try {
        fallbackSynth?.setMuted?.(muted);
      } catch {
        // Ignore fallback mute errors
      }
      if (!muted && wantsAudio && !bgmExplicitlyStopped && bgmBuffer && !bgmPlaying && ctx?.state === "running") {
        startBgmInternal();
      }
    },

    isMuted(): boolean {
      return muted;
    },

    setBgmVolume(volume: number): void {
      if (!Number.isFinite(volume)) return;
      bgmVolume = clamp(volume, 0, 1.5);
      if (bgmGain) {
        const now = ctx && Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
        bgmGain.gain.cancelScheduledValues?.(now);
        bgmGain.gain.setValueAtTime(bgmVolume, now);
        bgmGain.gain.value = bgmVolume;
        bgmDuckUntilTime = 0;
      }
    },

    setSfxVolume(volume: number): void {
      if (!Number.isFinite(volume)) return;
      sfxVolume = clamp(volume, 0, 1.5);
      if (sfxGain) {
        sfxGain.gain.value = sfxVolume;
      }
    },

    setMasterVolume(volume: number): void {
      if (!Number.isFinite(volume)) return;
      masterVolume = clamp(volume, 0, 1.5);
      if (masterGain && !muted) {
        const now = ctx && Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
        masterGain.gain.cancelScheduledValues?.(now);
        masterGain.gain.setValueAtTime(masterVolume, now);
      }
    },

    getAudioTelemetry(): ThreeAudioBridgeTelemetry {
      const audio = ctx;
      const fallbackTel = readFallbackTelemetry();

      const bridgeUnlocked = !disposed && wantsAudio && audio?.state === "running";
      const fallbackUnlocked = !disposed && wantsAudio && Boolean(fallbackTel?.audioUnlocked);
      const unlocked = bridgeUnlocked || fallbackUnlocked;
      const contextState: AudioContextState | "unavailable" =
        audio?.state ?? fallbackTel?.audioContextState ?? "unavailable";

      const quietActive = Boolean(audio && Number.isFinite(audio.currentTime) && audio.currentTime < resetQuietUntilAudioTime);

      let bridgePeak = 0;
      let rms = 0;
      if (bridgeUnlocked && !muted && analyser && audio && !quietActive) {
        try {
          analyser.getFloatTimeDomainData(analyserSamples);
          let sumSq = 0;
          let validSamples = 0;
          for (let i = 0; i < analyserSamples.length; i++) {
            const sample = analyserSamples[i]!;
            if (!Number.isFinite(sample)) continue;
            const abs = Math.abs(sample);
            if (abs > bridgePeak) bridgePeak = abs;
            sumSq += sample * sample;
            validSamples += 1;
          }
          rms = validSamples > 0 ? Math.sqrt(sumSq / validSamples) : 0;
        } catch {
          bridgePeak = 0;
          rms = 0;
        }
      }

      let fallbackPeak = 0;
      if (!muted && !quietActive && fallbackTel && !fallbackTel.audioMuted && fallbackTel.audioUnlocked) {
        const rawPeak = fallbackTel.audioOutputPeak;
        if (Number.isFinite(rawPeak) && rawPeak > 0) {
          fallbackPeak = rawPeak;
        }
      }

      let externalFallbackCues = 0;
      if (fallbackTel && Number.isFinite(fallbackTel.audioCueCount)) {
        const curFallbackCues = Math.max(0, Math.floor(fallbackTel.audioCueCount));
        if (curFallbackCues < lastSeenFallbackCueCount) {
          // External reset occurred on fallbackSynth
          fallbackCueBaseline = 0;
          fallbackCuesTriggeredByBridge = 0;
        }
        lastSeenFallbackCueCount = curFallbackCues;
        externalFallbackCues = Math.max(0, curFallbackCues - fallbackCueBaseline - fallbackCuesTriggeredByBridge);
      }

      const outputPeak = unlocked && !muted ? Math.max(bridgePeak, fallbackPeak) : 0;
      if (unlocked && !muted && !quietActive) {
        peakDelta = Math.max(peakDelta, Math.abs(outputPeak - previousPeak));
        previousPeak = outputPeak;
        lastRms = rms > 0 ? rms : outputPeak * 0.70710678;
      } else {
        previousPeak = 0;
        lastRms = 0;
      }

      return {
        audioMuted: muted,
        audioUnlocked: unlocked,
        audioContextState: contextState,
        audioCueCount: playedCount + externalFallbackCues,
        audioPeakDelta: Number(peakDelta.toFixed(6)),
        audioOutputPeak: Number(outputPeak.toFixed(6)),
      };
    },

    getAudioProvenanceSnapshot(): ThreeAudioProvenanceSnapshot {
      const audio = ctx;
      const unlocked = isAudioUnlockedNow();
      const assetUnlocked = !disposed && wantsAudio && audio?.state === "running";
      const contextState: AudioContextState | "unavailable" =
        audio?.state ?? readFallbackTelemetry()?.audioContextState ?? "unavailable";
      const cues: Record<string, ThreeAudioCueProvenance> = Object.create(null);
      for (const [key, rec] of cueProvenanceMap) {
        const music = rec.kind === "bgm";
        const loaded = music ? bgmBuffer !== null : sfxBuffers.has(rec.cueId);
        const cueUnlocked = rec.lastOutcome === "fallback" ? unlocked : assetUnlocked;
        let source: ThreeAudioCuePlaybackSource = "blocked";
        let fallbackReason: ThreeAudioFallbackReason | undefined = rec.fallbackReason ?? rec.loadErrorReason;
        if (muted || masterVolume === 0 || (music ? bgmVolume === 0 : sfxVolume === 0) || rec.lastOutcome === "muted") {
          source = "muted";
          fallbackReason = "muted";
        } else if (rec.lastOutcome === "fallback" && (unlocked || rec.loadErrorReason)) {
          source = "fallback";
        } else if (rec.lastOutcome === "asset" && assetUnlocked && loaded && (!music || bgmPlaying)) {
          source = "asset";
          fallbackReason = undefined;
        } else if (!fallbackReason) {
          fallbackReason = !cueUnlocked ? "autoplay_blocked" : loaded ? "asset_not_played" : "asset_not_loaded";
        }
        cues[key] = {
          cueId: rec.cueId,
          label: rec.label,
          kind: rec.kind,
          source,
          ...(rec.assetPath ? { assetPath: rec.assetPath } : {}),
          ...(rec.assetSha256 ? { assetSha256: rec.assetSha256 } : {}),
          ...(rec.operationId ? { operationId: rec.operationId } : {}),
          loaded,
          unlocked: cueUnlocked,
          ...(fallbackReason ? { fallbackReason } : {}),
          ...(rec.warningMessage && (source === "fallback" || source === "blocked") ? { warningMessage: rec.warningMessage } : {}),
          playCount: rec.playCount,
          assetPlayCount: rec.assetPlayCount,
          fallbackPlayCount: rec.fallbackPlayCount,
        };
      }
      const allSfxLoaded = [...sfxUrlMap.keys()].every((cueId) => sfxBuffers.has(cueId));
      const allConfiguredAssetsLoaded = (bgmUrl ? bgmBuffer !== null : true) && allSfxLoaded;
      return {
        unlocked,
        muted,
        contextState,
        allConfiguredAssetsLoaded,
        anyFallbackTriggered: fallbackPlayedCount > 0 || bgmFailed || failedSfx.size > 0 || fallbackWarnings.length > 0,
        cues,
        warnings: [...fallbackWarnings],
      };
    },

    onPlaybackFallback(listener: (event: ThreeAudioPlaybackFallbackEvent) => void): () => void {
      fallbackListeners.add(listener);
      return () => {
        fallbackListeners.delete(listener);
      };
    },

    getStats(): ThreeAudioBridgeStats {
      const audio = ctx;
      const unlocked = !disposed && wantsAudio && (audio?.state === "running" || isFallbackUnlocked());
      return {
        available:
          !disposed &&
          Boolean(
            audio ? audio.state !== "closed" : options.audioContextFactory || getGlobalAudioCtor() || fallbackSynth,
          ),
        unlocked,
        muted,
        contextState: audio?.state ?? "unavailable",
        bgmUrl,
        bgmLoaded: bgmBuffer !== null,
        bgmFailed,
        bgmPlaying,
        loadedSfxCues: [...sfxBuffers.keys()],
        failedSfxCues: [...failedSfx.values()],
        cueCount,
        playedCount,
        bufferPlayedCount,
        fallbackPlayedCount,
        activeVoiceCount: activeVoices.length,
        duckCount,
        lastCue,
        audioRms: Number(lastRms.toFixed(6)),
      };
    },

    reset(seed?: number): void {
      if (disposed) return;
      rng.reset(seed ?? initialSeed);
      lastCueTime.clear();
      for (const voice of [...activeVoices]) {
        cleanupVoice(voice, true);
      }
      // Restore BGM gain cleanly if a duck ramp was active, while preserving decoded buffer caches
      if (bgmGain && bgmPlaying && ctx && ctx.state === "running") {
        const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
        bgmGain.gain.cancelScheduledValues?.(now);
        bgmGain.gain.setValueAtTime(bgmVolume, now);
        bgmGain.gain.value = bgmVolume;
        bgmDuckUntilTime = 0;
      }
      cueCount = 0;
      playedCount = 0;
      bufferPlayedCount = 0;
      fallbackPlayedCount = 0;
      duckCount = 0;
      lastCue = null;
      peakDelta = 0;
      previousPeak = 0;
      lastRms = 0;
      resetQuietUntilAudioTime = ctx && Number.isFinite(ctx.currentTime) ? ctx.currentTime + 0.12 : 0;

      const currentFallbackCues = Math.max(0, Math.floor(finiteOr(readFallbackTelemetry()?.audioCueCount, 0)));
      fallbackCueBaseline = currentFallbackCues;
      fallbackCuesTriggeredByBridge = 0;
      lastSeenFallbackCueCount = currentFallbackCues;
      fallbackWarnings.length = 0;
      emittedWarningKeys.clear();
      for (const rec of cueProvenanceMap.values()) {
        const stillPlayingBgm = rec.kind === "bgm" && bgmPlaying;
        rec.playCount = stillPlayingBgm ? 1 : 0;
        rec.assetPlayCount = stillPlayingBgm ? 1 : 0;
        rec.fallbackPlayCount = 0;
        if (!rec.loadErrorReason) {
          if (!stillPlayingBgm) delete rec.lastOutcome;
          delete rec.fallbackReason;
          delete rec.warningMessage;
        }
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      wantsAudio = false;
      removeGestureListeners();
      bgmLoad?.controller.abort();
      sfxLoadController.abort();
      stopBgmSource();
      for (const voice of [...activeVoices]) {
        cleanupVoice(voice, true);
      }
      for (let i = 0; i < busNodes.length; i++) {
        try {
          busNodes[i]!.disconnect();
        } catch {
          // Ignore
        }
      }
      busNodes.length = 0;
      masterGain = bgmGain = sfxGain = null;
      analyser = null;
      noiseBuffer = null;
      bgmBuffer = null;
      sfxBuffers.clear();
      failedSfx.clear();
      sfxLoadPromises.clear();
      bgmLoad = null;
      lastCueTime.clear();
      peakDelta = 0;
      previousPeak = 0;
      lastRms = 0;
      fallbackListeners.clear();
      fallbackWarnings.length = 0;
      emittedWarningKeys.clear();
      cueProvenanceMap.clear();
      if (ctx && ownsContext) {
        try {
          void ctx.close().catch(() => {});
        } catch {
          // Ignore
        }
      }
      ctx = null;
    },
  };
}
