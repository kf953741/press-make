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
  setTargetAtTime?(target: number, startTime: number, timeConstant: number): unknown;
}

export interface ThreeAudioGainNodeLike extends CombatGainNodeLike {
  gain: ThreeAudioParamLike;
}

export interface ThreeAudioBufferSourceLike extends CombatBufferSourceLike {
  loop?: boolean;
  loopStart?: number;
  loopEnd?: number;
  playbackRate?: ThreeAudioParamLike;
}

export interface ThreeAudioCompressorNodeLike extends CombatAudioNodeLike {
  threshold?: ThreeAudioParamLike;
  knee?: ThreeAudioParamLike;
  ratio?: ThreeAudioParamLike;
  attack?: ThreeAudioParamLike;
  release?: ThreeAudioParamLike;
}

export interface ThreeAudioContextLike extends Omit<CombatAudioContextLike, "createBufferSource" | "createGain" | "createDynamicsCompressor"> {
  createGain(): ThreeAudioGainNodeLike;
  createBufferSource(): ThreeAudioBufferSourceLike;
  createDynamicsCompressor?(): ThreeAudioCompressorNodeLike;
  createWaveShaper?(): WaveShaperNode;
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
  reset?(seed?: number): void;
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

export type ThreeAudioAssetRole =
  | "sfx_ui"
  | "sfx_telemetry"
  | "sfx_impact"
  | "sfx_celebration"
  | "engine_loop"
  | "surface_loop"
  | "bgm"
  | "default";

export type ThreeAudioFallbackCueStyle =
  | CombatAudioCueId
  | "countdown_beep"
  | "lights_out"
  | "gear_shift"
  | "drs"
  | "kerb"
  | "finish";

export interface ThreeAudioBufferDynamics {
  readonly durationSec: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly samplePeak: number;
  readonly truePeak: number;
  readonly samplePeakDbfs: number;
  readonly truePeakDbfs: number;
  readonly overallRms: number;
  readonly overallRmsDbfs: number;
  readonly activeWindowRms: number;
  readonly activeRmsDbfs: number;
  readonly crestFactorDb: number;
  readonly activeWindowCount: number;
  readonly totalWindowCount: number;
  /** Explicitly active-window RMS in dBFS (not BS.1770 integrated LUFS). */
  readonly measurementMethod: "active_window_rms_dbfs";
}

export interface ThreeAudioLoudnessProfile {
  readonly role: ThreeAudioAssetRole;
  readonly dynamics: ThreeAudioBufferDynamics;
  readonly targetActiveRmsDbfs: number;
  readonly desiredGainDb: number;
  readonly appliedGainDb: number;
  readonly gainLinear: number;
  readonly peakLimited: boolean;
  readonly predictedTruePeakDbfs: number;
  readonly shortfallDb: number;
  readonly recommendedEngineDuckDb: number;
  readonly recommendedEngineDuckGain: number;
  readonly recommendedEngineDuckDurationSec: number;
}

export interface ThreeAudioEngineLayerSpec {
  readonly id: string;
  /** Optional URL to a looping recorded/generated engine sample. */
  readonly url?: string;
  readonly label?: string;
  readonly assetSha256?: string;
  readonly operationId?: string;
  /** Engine RPM corresponding to `playbackRate = 1.0`. */
  readonly referenceRpm: number;
  readonly minRpm?: number;
  readonly maxRpm?: number;
  readonly fadeWidthRpm?: number;
  readonly minPlaybackRate?: number;
  readonly maxPlaybackRate?: number;
  readonly loopStartSec?: number;
  readonly loopEndSec?: number;
  readonly loopCrossfadeSec?: number;
  readonly loadGainWeight?: number;
  readonly gain?: number;
}

export interface ThreeAudioEngineState {
  readonly rpm: number;
  readonly throttle?: number;
  readonly gear?: number;
  readonly speedNormalized?: number;
  readonly tireSlip?: number;
  readonly grounded?: boolean;
  readonly drsActive?: boolean;
  readonly active?: boolean;
}

export interface ThreeAudioReadinessResult {
  readonly ready: boolean;
  readonly timedOut: boolean;
  readonly loadedCues: readonly string[];
  readonly pendingCues: readonly string[];
  readonly failedCues: readonly string[];
}

export interface ThreeAudioCueProvenance {
  readonly cueId: string;
  readonly label: string;
  readonly kind: "sfx" | "bgm" | "engine";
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
  readonly appliedGainDb?: number;
  readonly activeRmsDbfs?: number;
  readonly truePeakDbfs?: number;
}

export interface ThreeAudioPlaybackFallbackEvent {
  readonly cueId: string;
  readonly label: string;
  readonly kind: "sfx" | "bgm" | "engine";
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
  readonly hasActualAsset: boolean;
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
  /** Pre-fetch same-origin audio bytes before `unlock()` (defaults to `true` in browsers). */
  readonly preloadBytes?: boolean;
  /** Maximum concurrent asset byte fetches during preload (default `4`, clamped `1..8`). */
  readonly maxPreloadConcurrency?: number;
  /** Cue IDs treated as critical (bounded short rhythm wait before type-matched fallback). */
  readonly criticalSfxCues?: readonly string[];
  /** Default rhythm wait window in ms for critical cues still decoding (default `120`, clamped `10..500`). */
  readonly criticalWaitWindowMs?: number;
  /** Enable post-decode active-window loudness balancing & true-peak guard (default `true`). */
  readonly loudnessBalancing?: boolean;
  /** Optional explicit role map per cue ID for loudness targeting. */
  readonly cueRoles?: Readonly<Record<string, ThreeAudioAssetRole>>;
  /** Optional loopable recorded/generated engine layers for RPM-tracked vehicle audio. */
  readonly engineLayers?: readonly ThreeAudioEngineLayerSpec[];
  /** Engine bus gain (default `0.42`, clamped `0..1.5`). */
  readonly engineVolume?: number;
  /** Independent tire scrub bus gain (default `0.28`, clamped `0..1.5`). */
  readonly tireVolume?: number;
  /** Independent wind/aero bus gain (default `0.24`, clamped `0..1.5`). */
  readonly windVolume?: number;
  /** Optional looping tire scrub audio URL (falls back to filtered noise bus when omitted). */
  readonly tireLoopUrl?: string | null;
  /** Optional looping wind/aero audio URL (falls back to filtered noise bus when omitted). */
  readonly windLoopUrl?: string | null;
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
  /** Explicitly duck the continuous engine bus so high-crest cues stay crisp without clipping. */
  readonly duckEngine?: boolean;
  /** Optional override for engine bus duck duration in seconds. */
  readonly engineDuckDurationSec?: number;
  /** Optional override for engine bus duck gain multiplier (0.1..1). */
  readonly engineDuckLevel?: number;
  /** Treat this cue as timing-critical: wait up to `maxWaitMs` for in-flight decode before type-matched fallback. */
  readonly critical?: boolean;
  /** Bounded rhythm window in ms to wait for in-flight decode of a critical cue (10..500). */
  readonly maxWaitMs?: number;
  /** Optional loudness role override for this playback. */
  readonly role?: ThreeAudioAssetRole;
  /** Explicit fallback procedural cue when playing through `fallbackSynth` or built-in synth. */
  readonly fallbackCue?: CombatAudioCueId;
  /** Explicit non-combat or racing built-in fallback voice style. */
  readonly fallbackStyle?: ThreeAudioFallbackCueStyle;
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
  readonly preloadedByteAssets: readonly string[];
  readonly hasActualAsset: boolean;
  readonly enginePlaying: boolean;
  readonly engineUsingAsset: boolean;
  readonly engineRpm: number;
  readonly engineDuckCount: number;
  readonly pendingCriticalCueCount: number;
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
  whenReady(cueIds?: readonly string[], opts?: { readonly timeoutMs?: number }): Promise<ThreeAudioReadinessResult>;
  playSfx(cueId: string, opts?: ThreeAudioBridgePlaySfxOptions): boolean;
  startBgm(opts?: { readonly fadeInSec?: number }): boolean;
  /** Select a loop. Returns whether it is playing now. Pending loads start when ready. */
  playBgm(url: string, opts?: { readonly fadeInSec?: number }): boolean;
  stopBgm(): void;
  updateEngine(state: ThreeAudioEngineState): void;
  stopEngine(): void;
  duckEngine(opts?: { readonly duckLevel?: number; readonly duckDurationSec?: number }): void;
  setEngineVolume(volume: number): void;
  setTireVolume(volume: number): void;
  setWindVolume(volume: number): void;
  getCueLoudnessProfile(cueId: string): ThreeAudioLoudnessProfile | undefined;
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
const LIGHTS_OUT_CUE_RE = /lights?[\s_-]?out|race[\s_-]?start|go[\s_-]?signal|green[\s_-]?light|launch[\s_-]?go|发车绿灯|熄灯/i;
const COUNTDOWN_CUE_RE = /start[\s_-]?light|countdown|red[\s_-]?light|grid[\s_-]?beep|beep|ready[\s_-]?tone|起步红灯|倒计时/i;
const GEAR_SHIFT_CUE_RE = /gear|shift|upshift|downshift|paddle/i;
const DRS_CUE_RE = /\bdrs\b|drs[_-]|[_-]drs|flap|aero|overtake|\bers\b/i;
const KERB_CUE_RE = /kerb|curb|rumble|gravel|offtrack|skid|tire/i;
const FINISH_CUE_RE = /finish|checkered|chequered|lap[_-]?complete|podium|race[_-]?end|冲线/i;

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

/**
 * Resolves a semantic cue name into either a specialized racing/countdown voice or a combat voice
 * so critical cues like start lights, DRS, gear shifts, kerbs, or race finishes never degrade
 * into a generic combat `"hit"`.
 */
export function resolveBuiltinFallbackVoice(
  cueId: string,
  explicitStyle?: ThreeAudioFallbackCueStyle,
  explicitCombatCue?: CombatAudioCueId,
): ThreeAudioFallbackCueStyle {
  if (explicitStyle) return explicitStyle;
  if (LIGHTS_OUT_CUE_RE.test(cueId)) return "lights_out";
  if (COUNTDOWN_CUE_RE.test(cueId)) return "countdown_beep";
  if (GEAR_SHIFT_CUE_RE.test(cueId)) return "gear_shift";
  if (DRS_CUE_RE.test(cueId)) return "drs";
  if (KERB_CUE_RE.test(cueId)) return "kerb";
  if (FINISH_CUE_RE.test(cueId)) return "finish";
  return resolveFallbackCombatCue(cueId, explicitCombatCue);
}

function isRacingNonCombatVoice(voice: ThreeAudioFallbackCueStyle): boolean {
  return (
    voice === "countdown_beep" ||
    voice === "lights_out" ||
    voice === "gear_shift" ||
    voice === "drs" ||
    voice === "kerb" ||
    voice === "finish"
  );
}

const ROLE_LOUDNESS_SPECS: Readonly<
  Record<
    ThreeAudioAssetRole,
    { readonly targetActiveRmsDbfs: number; readonly maxBoostDb: number; readonly maxCutDb: number; readonly truePeakCeilingDbfs: number }
  >
> = {
  sfx_ui: { targetActiveRmsDbfs: -13, maxBoostDb: 12, maxCutDb: 12, truePeakCeilingDbfs: -1.5 },
  sfx_telemetry: { targetActiveRmsDbfs: -14, maxBoostDb: 12, maxCutDb: 10, truePeakCeilingDbfs: -1.5 },
  sfx_impact: { targetActiveRmsDbfs: -12, maxBoostDb: 9, maxCutDb: 12, truePeakCeilingDbfs: -1.0 },
  sfx_celebration: { targetActiveRmsDbfs: -13, maxBoostDb: 10, maxCutDb: 12, truePeakCeilingDbfs: -1.0 },
  engine_loop: { targetActiveRmsDbfs: -20, maxBoostDb: 6, maxCutDb: 18, truePeakCeilingDbfs: -3.0 },
  surface_loop: { targetActiveRmsDbfs: -23, maxBoostDb: 6, maxCutDb: 18, truePeakCeilingDbfs: -4.0 },
  bgm: { targetActiveRmsDbfs: -21, maxBoostDb: 6, maxCutDb: 18, truePeakCeilingDbfs: -3.0 },
  default: { targetActiveRmsDbfs: -15, maxBoostDb: 9, maxCutDb: 12, truePeakCeilingDbfs: -1.5 },
};

export function inferAudioAssetRole(cueId: string): ThreeAudioAssetRole {
  if (cueId === "bgm") return "bgm";
  if (LIGHTS_OUT_CUE_RE.test(cueId) || COUNTDOWN_CUE_RE.test(cueId) || /\b(?:ui|click|menu)\b/i.test(cueId)) {
    return "sfx_ui";
  }
  if (DRS_CUE_RE.test(cueId) || GEAR_SHIFT_CUE_RE.test(cueId) || /boost|turbo/i.test(cueId)) {
    return "sfx_telemetry";
  }
  if (FINISH_CUE_RE.test(cueId) || KILL_CUE_RE.test(cueId)) {
    return "sfx_celebration";
  }
  if (KERB_CUE_RE.test(cueId) || HEAVY_CUE_RE.test(cueId) || /hit|crash|collision|impact/i.test(cueId)) {
    return "sfx_impact";
  }
  return "default";
}

function linearToDbfs(amp: number): number {
  return amp > 1e-7 ? 20 * Math.log10(amp) : -140;
}

function dbfsToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

/**
 * Single-pass post-decode analysis measuring sample peak, cubic-interpolated true peak,
 * whole-buffer RMS, and active-window RMS (20ms windows within 20 dB of peak window).
 * Explicitly reports active-window RMS in dBFS rather than claiming BS.1770 LUFS.
 */
export function analyzeAudioBufferDynamics(buffer: {
  readonly length: number;
  readonly sampleRate: number;
  readonly duration?: number;
  readonly numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}): ThreeAudioBufferDynamics {
  const sampleRate = Math.max(8000, Number.isFinite(buffer.sampleRate) ? buffer.sampleRate : 44100);
  const length = Math.max(0, Math.floor(buffer.length || 0));
  const channels = Math.max(1, Math.floor(buffer.numberOfChannels || 1));
  const durationSec =
    typeof buffer.duration === "number" && Number.isFinite(buffer.duration) && buffer.duration > 0
      ? buffer.duration
      : length / sampleRate;

  const channelArrays: Float32Array[] = [];
  for (let c = 0; c < channels; c++) {
    try {
      const arr = buffer.getChannelData(c);
      if (arr && arr.length > 0) channelArrays.push(arr);
    } catch {
      // Ignore unavailable channels on minimal mock buffers
    }
  }
  if (channelArrays.length === 0 || length === 0) {
    return {
      durationSec,
      sampleRate,
      channels,
      samplePeak: 0,
      truePeak: 0,
      samplePeakDbfs: -140,
      truePeakDbfs: -140,
      overallRms: 0,
      overallRmsDbfs: -140,
      activeWindowRms: 0,
      activeRmsDbfs: -140,
      crestFactorDb: 0,
      activeWindowCount: 0,
      totalWindowCount: 0,
      measurementMethod: "active_window_rms_dbfs",
    };
  }

  const effectiveLen = Math.min(length, ...channelArrays.map((a) => a.length));
  const windowSize = Math.max(32, Math.min(effectiveLen, Math.floor(sampleRate * 0.02)));
  const totalWindowCount = Math.max(1, Math.ceil(effectiveLen / windowSize));
  const windowMeanSquares = new Float64Array(totalWindowCount);

  let samplePeak = 0;
  let truePeak = 0;
  let totalSumSq = 0;
  let totalCount = 0;

  for (let w = 0; w < totalWindowCount; w++) {
    const start = w * windowSize;
    const end = Math.min(effectiveLen, start + windowSize);
    let winSumSq = 0;
    let winCount = 0;
    for (let c = 0; c < channelArrays.length; c++) {
      const data = channelArrays[c]!;
      for (let i = start; i < end; i++) {
        const s = data[i]!;
        if (!Number.isFinite(s)) continue;
        const abs = Math.abs(s);
        if (abs > samplePeak) samplePeak = abs;
        if (abs > truePeak) truePeak = abs;
        // 4-point Catmull-Rom midpoint oversampling catches inter-sample true peaks cleanly.
        if (i >= 1 && i + 2 < effectiveLen) {
          const mid = (-data[i - 1]! + 9 * s + 9 * data[i + 1]! - data[i + 2]!) * 0.0625;
          const midAbs = Math.abs(mid);
          if (midAbs > truePeak) truePeak = midAbs;
        }
        winSumSq += s * s;
        winCount += 1;
      }
    }
    if (winCount > 0) {
      windowMeanSquares[w] = winSumSq / winCount;
      totalSumSq += winSumSq;
      totalCount += winCount;
    }
  }

  let maxWinMs = 0;
  for (let w = 0; w < totalWindowCount; w++) {
    if (windowMeanSquares[w]! > maxWinMs) maxWinMs = windowMeanSquares[w]!;
  }
  const activeGateMs = Math.max(1e-8, maxWinMs * 0.01); // -20 dB below peak active window
  let activeSumMs = 0;
  let activeWindowCount = 0;
  for (let w = 0; w < totalWindowCount; w++) {
    const ms = windowMeanSquares[w]!;
    if (ms >= activeGateMs) {
      activeSumMs += ms;
      activeWindowCount += 1;
    }
  }

  const overallRms = totalCount > 0 ? Math.sqrt(totalSumSq / totalCount) : 0;
  const activeWindowRms = activeWindowCount > 0 ? Math.sqrt(activeSumMs / activeWindowCount) : overallRms;
  const samplePeakDbfs = linearToDbfs(samplePeak);
  const truePeakDbfs = linearToDbfs(truePeak);
  const overallRmsDbfs = linearToDbfs(overallRms);
  const activeRmsDbfs = linearToDbfs(activeWindowRms);
  const crestFactorDb = activeWindowRms > 1e-7 ? Math.max(0, truePeakDbfs - activeRmsDbfs) : 0;

  return {
    durationSec,
    sampleRate,
    channels,
    samplePeak: Number(samplePeak.toFixed(6)),
    truePeak: Number(truePeak.toFixed(6)),
    samplePeakDbfs: Number(samplePeakDbfs.toFixed(2)),
    truePeakDbfs: Number(truePeakDbfs.toFixed(2)),
    overallRms: Number(overallRms.toFixed(6)),
    overallRmsDbfs: Number(overallRmsDbfs.toFixed(2)),
    activeWindowRms: Number(activeWindowRms.toFixed(6)),
    activeRmsDbfs: Number(activeRmsDbfs.toFixed(2)),
    crestFactorDb: Number(crestFactorDb.toFixed(2)),
    activeWindowCount,
    totalWindowCount,
    measurementMethod: "active_window_rms_dbfs",
  };
}

/**
 * Computes bounded role-based gain compensation with strict true-peak headroom protection.
 * High-crest cues whose transient peaks already sit near 0 dBFS (e.g. DRS at -29.8 dB or
 * gear shift at -24.1 dB) are never pushed past 0 dBFS; instead the shortfall drives
 * smooth engine-bus ducking so the cue stays intelligible without clipping.
 */
export function computeLoudnessCompensation(
  dynamics: ThreeAudioBufferDynamics,
  role: ThreeAudioAssetRole = "default",
  enabled = true,
): ThreeAudioLoudnessProfile {
  const spec = ROLE_LOUDNESS_SPECS[role] ?? ROLE_LOUDNESS_SPECS.default;
  if (!enabled || dynamics.activeWindowRms <= 1e-6 || dynamics.truePeak <= 1e-6) {
    return {
      role,
      dynamics,
      targetActiveRmsDbfs: spec.targetActiveRmsDbfs,
      desiredGainDb: 0,
      appliedGainDb: 0,
      gainLinear: 1,
      peakLimited: false,
      predictedTruePeakDbfs: dynamics.truePeakDbfs,
      shortfallDb: 0,
      recommendedEngineDuckDb: 0,
      recommendedEngineDuckGain: 1,
      recommendedEngineDuckDurationSec: 0,
    };
  }

  const desiredGainDb = spec.targetActiveRmsDbfs - dynamics.activeRmsDbfs;
  const clampedDesiredDb = clamp(desiredGainDb, -spec.maxCutDb, spec.maxBoostDb);
  const maxHeadroomGainDb = spec.truePeakCeilingDbfs - dynamics.truePeakDbfs;
  const appliedGainDb = Math.min(clampedDesiredDb, maxHeadroomGainDb);
  const peakLimited = clampedDesiredDb > maxHeadroomGainDb + 0.05;
  const shortfallDb = Math.max(0, desiredGainDb - appliedGainDb);
  const isOneShotSfx =
    role === "sfx_ui" || role === "sfx_telemetry" || role === "sfx_impact" || role === "sfx_celebration" || role === "default";
  const recommendedEngineDuckDb =
    isOneShotSfx && (shortfallDb >= 2.0 || (peakLimited && shortfallDb >= 1.0))
      ? clamp(shortfallDb * 0.65, 3, 10)
      : 0;
  const recommendedEngineDuckGain =
    recommendedEngineDuckDb > 0 ? clamp(dbfsToLinear(-recommendedEngineDuckDb), 0.28, 0.78) : 1;
  const recommendedEngineDuckDurationSec =
    recommendedEngineDuckDb > 0 ? clamp(Math.max(0.22, Math.min(0.42, dynamics.durationSec * 0.85)), 0.18, 0.45) : 0;

  return {
    role,
    dynamics,
    targetActiveRmsDbfs: spec.targetActiveRmsDbfs,
    desiredGainDb: Number(desiredGainDb.toFixed(2)),
    appliedGainDb: Number(appliedGainDb.toFixed(2)),
    gainLinear: Math.min(dbfsToLinear(appliedGainDb), 4.0),
    peakLimited,
    predictedTruePeakDbfs: Number((dynamics.truePeakDbfs + appliedGainDb).toFixed(2)),
    shortfallDb: Number(shortfallDb.toFixed(2)),
    recommendedEngineDuckDb: Number(recommendedEngineDuckDb.toFixed(2)),
    recommendedEngineDuckGain: Number(recommendedEngineDuckGain.toFixed(4)),
    recommendedEngineDuckDurationSec: Number(recommendedEngineDuckDurationSec.toFixed(3)),
  };
}

/**
 * Eliminates loop-boundary pops/clicks in recorded/generated engine loops by trimming
 * near-silent MP3 padding (when explicit loop points aren't provided) and applying an
 * equal-power `sin/cos` overlap-add crossfade so sample `out[M-1]` transitions seamlessly
 * into `out[0]` (adjacent samples in the original recording).
 */
export function buildSeamlessLoopBuffer(
  audio: ThreeAudioContextLike,
  source: AudioBuffer,
  opts?: {
    readonly loopStartSec?: number;
    readonly loopEndSec?: number;
    readonly crossfadeSec?: number;
  },
): AudioBuffer {
  const sr = Math.max(8000, source.sampleRate || 44100);
  const channels = Math.max(1, source.numberOfChannels || 1);
  const totalLen = source.length;
  if (totalLen < 64) return source;

  let startSample =
    opts?.loopStartSec !== undefined && Number.isFinite(opts.loopStartSec)
      ? clamp(Math.floor(opts.loopStartSec * sr), 0, totalLen - 32)
      : 0;
  let endSample =
    opts?.loopEndSec !== undefined && Number.isFinite(opts.loopEndSec)
      ? clamp(Math.floor(opts.loopEndSec * sr), startSample + 32, totalLen)
      : totalLen;

  // Auto-trim near-silent encoder padding (< -55 dBFS) only when explicit loop bounds are omitted.
  if (opts?.loopStartSec === undefined && opts?.loopEndSec === undefined) {
    const padThreshold = 0.0018;
    let firstActive = 0;
    let lastActive = totalLen - 1;
    const channelData = Array.from({ length: channels }, (_, c) => source.getChannelData(c));
    const isQuiet = (i: number) => channelData.every((data) => Math.abs(data[i]!) < padThreshold);
    while (firstActive < totalLen - 32 && isQuiet(firstActive)) firstActive += 1;
    while (lastActive > firstActive + 32 && isQuiet(lastActive)) lastActive -= 1;
    const trimmedLen = lastActive - firstActive + 1;
    if (trimmedLen >= Math.floor(totalLen * 0.6) && trimmedLen >= 64) {
      startSample = firstActive;
      endSample = lastActive + 1;
    }
  }

  const regionLen = endSample - startSample;
  const requestedFade = clamp(finiteOr(opts?.crossfadeSec, 0.04), 0.005, 0.25);
  const fadeSamples = Math.min(Math.floor(requestedFade * sr), Math.floor(regionLen * 0.2));
  if (fadeSamples < 8 || regionLen - fadeSamples < 32) {
    return source;
  }

  const outLen = regionLen - fadeSamples;
  const outBuf = audio.createBuffer(channels, outLen, sr);
  for (let c = 0; c < channels; c++) {
    const srcData = source.getChannelData(c);
    const dstData = outBuf.getChannelData(c);
    for (let i = 0; i < fadeSamples; i++) {
      const t = i / fadeSamples;
      const fadeIn = Math.sin(t * Math.PI * 0.5);
      const fadeOut = Math.cos(t * Math.PI * 0.5);
      dstData[i] = srcData[startSample + i]! * fadeIn + srcData[startSample + outLen + i]! * fadeOut;
    }
    for (let i = fadeSamples; i < outLen; i++) {
      dstData[i] = srcData[startSample + i]!;
    }
  }
  return outBuf;
}

function isSameOriginAudioUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null") {
    try {
      return new URL(trimmed, window.location.href).origin === window.location.origin;
    } catch {
      return false;
    }
  }
  return !/^(?:[a-z][a-z\d+.-]*:|[\\/]{2})/i.test(trimmed);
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
  start_light: "起步红灯",
  lights_out: "发车绿灯",
  gear_shift: "换挡",
  drs: "DRS",
  kerb: "路肩",
  finish: "冲线",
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

async function fetchAudioAssetBytes(
  url: string,
  signal: AbortSignal,
  fetcher?: ThreeAudioBridgeFetcher,
  expectedSha256?: string,
  sameOrigin = false,
): Promise<{ bytes: ArrayBuffer; sha256: string }> {
  signal.throwIfAborted();
  let res: ArrayBuffer | { readonly ok: boolean; readonly status?: number; arrayBuffer(): Promise<ArrayBuffer> };
  try {
    res = await untilAborted(fetcher ? fetcher(url, signal) : fetch(url, {
      signal,
      ...(sameOrigin ? { mode: "same-origin" as const } : {}),
    }), signal);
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
  return { bytes: raw, sha256 };
}

async function decodeFetchedAudioBytes(
  audio: ThreeAudioContextLike,
  fetched: { bytes: ArrayBuffer; sha256: string },
  signal: AbortSignal,
): Promise<{ buffer: AudioBuffer; sha256: string }> {
  signal.throwIfAborted();
  try {
    const buffer = await untilAborted(decodeAudioBuffer(audio, fetched.bytes), signal);
    if (!(buffer.duration > 0) || !Number.isFinite(buffer.duration)) {
      throw new AudioDecodeStageError("asset_decode_failed", "Decoded audio buffer is empty");
    }
    return { buffer, sha256: fetched.sha256 };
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

// Smoothly absorb exceptional peaks left by the dynamics compressor's finite attack/ratio.
// The preceding gain maps a [-4, 4] mix into the WaveShaper's [-1, 1] input domain.
const MIX_PEAK_CURVE = Float32Array.from({ length: 2049 }, (_, index) => {
  const sample = (index - 1024) / 256;
  const magnitude = Math.abs(sample);
  return magnitude <= 0.8 ? sample : Math.sign(sample) * (0.8 + 0.14 * Math.tanh((magnitude - 0.8) / 0.14));
});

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
  const maxPreloadConcurrency = clamp(Math.floor(finiteOr(options.maxPreloadConcurrency, 4)), 1, 8);
  const loudnessBalancing = options.loudnessBalancing ?? true;
  const cueRoles = options.cueRoles ?? {};
  const criticalSfxCues = new Set((options.criticalSfxCues ?? []).map((id) => id.trim()).filter(Boolean));
  const prioritizedSfxUrls = [...sfxUrlMap].sort(([a], [b]) => Number(criticalSfxCues.has(b)) - Number(criticalSfxCues.has(a)));
  const defaultCriticalWaitWindowMs = clamp(finiteOr(options.criticalWaitWindowMs, 120), 10, 500);
  const engineLayerSpecs: readonly ThreeAudioEngineLayerSpec[] = (options.engineLayers ?? [])
    .filter((layer) => layer && typeof layer.id === "string" && layer.id.trim().length > 0 && Number.isFinite(layer.referenceRpm) && layer.referenceRpm > 0)
    .map((layer) => ({
      ...layer,
      id: layer.id.trim(),
      ...(layer.url?.trim() ? { url: layer.url.trim() } : {}),
    }));
  const tireLoopUrl = options.tireLoopUrl?.trim() || null;
  const windLoopUrl = options.windLoopUrl?.trim() || null;

  let bgmVolume = clamp(finiteOr(options.bgmVolume, 0.34), 0, 1.5);
  let sfxVolume = clamp(finiteOr(options.sfxVolume, 0.85), 0, 1.5);
  let masterVolume = clamp(finiteOr(options.masterVolume, 0.85), 0, 1.5);
  let engineVolume = clamp(finiteOr(options.engineVolume, 0.42), 0, 1.5);
  let tireVolume = clamp(finiteOr(options.tireVolume, 0.28), 0, 1.5);
  let windVolume = clamp(finiteOr(options.windVolume, 0.24), 0, 1.5);
  let muted = Boolean(options.muted);
  let disposed = false;
  let wantsAudio = true;
  let resetGeneration = 0;

  let ctx: ThreeAudioContextLike | null = asContextLike(options.audioContext);
  let ownsContext = !ctx;
  let masterGain: ThreeAudioGainNodeLike | null = null;
  let outputGate: ThreeAudioGainNodeLike | null = null;
  let bgmGain: ThreeAudioGainNodeLike | null = null;
  let sfxGain: ThreeAudioGainNodeLike | null = null;
  let engineGain: ThreeAudioGainNodeLike | null = null;
  let tireGain: ThreeAudioGainNodeLike | null = null;
  let windGain: ThreeAudioGainNodeLike | null = null;
  let analyser: CombatAnalyserNodeLike | null = null;
  const analyserSamples = new Float32Array(256);
  let noiseBuffer: AudioBuffer | null = null;
  const busNodes: CombatAudioNodeLike[] = [];

  // Bounded-concurrency same-origin byte pre-fetch cache (works BEFORE AudioContext exists!)
  let activeFetches = 0;
  const fetchWaitQueue: Array<{
    readonly signal: AbortSignal;
    readonly onAbort: () => void;
    readonly run: () => void;
  }> = [];

  function runWithFetchConcurrency<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const execute = async (): Promise<T> => {
      try {
        signal.throwIfAborted();
        return await task();
      } finally {
        activeFetches = Math.max(0, activeFetches - 1);
        while (fetchWaitQueue.length > 0 && activeFetches < maxPreloadConcurrency) {
          const next = fetchWaitQueue.shift()!;
          next.signal.removeEventListener("abort", next.onAbort);
          if (next.signal.aborted) {
            next.onAbort();
            continue;
          }
          activeFetches += 1;
          next.run();
        }
      }
    };
    if (activeFetches < maxPreloadConcurrency) {
      activeFetches += 1;
      return execute();
    }
    return new Promise<T>((resolve, reject) => {
      const waiter = {
        signal,
        onAbort: () => {
          const idx = fetchWaitQueue.indexOf(waiter);
          if (idx >= 0) fetchWaitQueue.splice(idx, 1);
          reject(signal.reason);
        },
        run: () => {
          void execute().then(resolve, reject);
        },
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      fetchWaitQueue.push(waiter);
    });
  }

  // Raw pre-fetched byte caches + decoded buffer & loudness caches (preserved across reset())
  const rawBytesCache = new Map<string, { bytes: ArrayBuffer; sha256: string }>();
  const rawBytesPromises = new Map<string, {
    signal: AbortSignal;
    promise: Promise<{ bytes: ArrayBuffer; sha256: string }>;
  }>();
  const loudnessProfiles = new Map<string, ThreeAudioLoudnessProfile>();

  let bgmBuffer: AudioBuffer | null = null;
  let bgmFailed = false;
  let bgmFadeInSec = defaultBgmFadeInSec;
  let bgmStartGeneration = resetGeneration;
  let bgmLoad: { controller: AbortController; promise: Promise<void> } | null = null;
  const sfxLoadController = new AbortController();
  const sfxBuffers = new Map<string, AudioBuffer>();
  const failedSfx = new Set<string>();
  const sfxLoadPromises = new Map<string, Promise<void>>();

  // Continuous engine / tire / wind buffers and active nodes
  const engineBuffers = new Map<string, AudioBuffer>();
  const failedEngineLayers = new Set<string>();
  const engineLoadPromises = new Map<string, Promise<void>>();
  let tireBuffer: AudioBuffer | null = null;
  let windBuffer: AudioBuffer | null = null;
  let tireLoadPromise: Promise<void> | null = null;
  let windLoadPromise: Promise<void> | null = null;
  const failedSurfaceLoops = new Set<"tire" | "wind">();

  interface ActiveEngineLayerInstance {
    readonly spec: ThreeAudioEngineLayerSpec;
    readonly source: ThreeAudioBufferSourceLike;
    readonly gain: ThreeAudioGainNodeLike;
  }
  interface ActiveFallbackEngineSynth {
    readonly osc1: CombatOscillatorLike;
    readonly osc2: CombatOscillatorLike;
    readonly filter: ReturnType<ThreeAudioContextLike["createBiquadFilter"]>;
    readonly gain: ThreeAudioGainNodeLike;
  }
  interface ActiveSurfaceBusLoop {
    readonly source: ThreeAudioBufferSourceLike;
    readonly filter: ReturnType<ThreeAudioContextLike["createBiquadFilter"]> | null;
    readonly gain: ThreeAudioGainNodeLike;
    readonly usingAsset: boolean;
  }

  let enginePlaying = false;
  let engineDesiredState: ThreeAudioEngineState | null = null;
  let lastEngineGear: number | undefined;
  let lastEngineRpm = 0;
  let engineDuckUntilTime = 0;
  let engineDuckCount = 0;
  const activeEngineLayers = new Map<string, ActiveEngineLayerInstance>();
  let fallbackEngineSynth: ActiveFallbackEngineSynth | null = null;
  let activeTireLoop: ActiveSurfaceBusLoop | null = null;
  let activeWindLoop: ActiveSurfaceBusLoop | null = null;
  const retiringLoops = new Set<() => void>();

  // Pending critical-cue short rhythm waits (cleared on reset / dispose / mute)
  const pendingCriticalCues = new Set<() => void>();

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
    readonly kind: "sfx" | "bgm" | "engine";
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
    appliedGainDb?: number;
    activeRmsDbfs?: number;
    truePeakDbfs?: number;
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

  const cueKey = (cueId: string, kind: "sfx" | "bgm" | "engine"): string =>
    kind === "engine"
      ? `engine:${cueId}`
      : kind === "sfx" && (cueId === "bgm" || cueId.startsWith("sfx:") || cueId.startsWith("engine:"))
        ? `sfx:${cueId}`
        : cueId;
  const evidencePath = (url: string | undefined): string | undefined =>
    url && !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url) ? url.split(/[?#]/, 1)[0] : undefined;

  function getOrCreateCueProvenance(
    cueId: string,
    kind: "sfx" | "bgm" | "engine",
    assetPath?: string,
    explicitLabel?: string,
    explicitOperationId?: string,
  ): MutableCueProvenance {
    const key = cueKey(cueId, kind);
    const existing = cueProvenanceMap.get(key);
    if (existing && (assetPath === undefined || evidencePath(assetPath) === existing.assetPath)) return existing;
    const bound = kind !== "bgm" || assetPath === manifestBgmPath;
    const operationId = explicitOperationId ?? (bound ? options.cueOperationIds?.[cueId] : undefined);
    const safePath = evidencePath(assetPath);
    const created: MutableCueProvenance = {
      cueId,
      label: explicitLabel?.trim() || resolveCueLabel(cueId),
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
  for (const layer of engineLayerSpecs) {
    if (layer.url) {
      getOrCreateCueProvenance(layer.id, "engine", layer.url, layer.label, layer.operationId);
    }
  }

  function isAudioUnlockedNow(): boolean {
    return !disposed && wantsAudio && (ctx?.state === "running" || isFallbackUnlocked());
  }

  function emitPlaybackFallback(
    record: MutableCueProvenance,
    reason: ThreeAudioFallbackReason,
    source: "fallback" | "blocked" | "muted" = "fallback",
  ): void {
    const warningMessage = source === "blocked"
      ? `本局的「${record.label}」暂未播放。`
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
      master.gain.value = masterVolume;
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
        // Control the summed mix before the sample peak guard.
        const now = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
        try {
          if (comp.threshold && typeof comp.threshold.setValueAtTime === "function") comp.threshold.setValueAtTime(-2, now);
          if (comp.knee && typeof comp.knee.setValueAtTime === "function") comp.knee.setValueAtTime(4, now);
          if (comp.ratio && typeof comp.ratio.setValueAtTime === "function") comp.ratio.setValueAtTime(12, now);
          if (comp.attack && typeof comp.attack.setValueAtTime === "function") comp.attack.setValueAtTime(0.002, now);
          if (comp.release && typeof comp.release.setValueAtTime === "function") comp.release.setValueAtTime(0.08, now);
        } catch {
          // Minimal test compressors without AudioParams keep default routing.
        }
        outputTail.connect(comp);
        outputTail = comp;
      }
      if (audio.createWaveShaper) {
        const scale = audio.createGain();
        const guard = audio.createWaveShaper();
        busNodes.push(scale, guard);
        scale.gain.value = 0.25;
        guard.curve = MIX_PEAK_CURVE;
        outputTail.connect(scale);
        scale.connect(guard);
        outputTail = guard;
      }
      // The compressor has lookahead. Gate its output so mute cannot leak delayed audio.
      const gate = audio.createGain();
      busNodes.push(gate);
      gate.gain.value = muted ? 0 : 1;
      outputTail.connect(gate);
      gate.connect(audio.destination);
      outputGate = gate;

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
          gate.connect(meter);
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
      masterGain = outputGate = bgmGain = sfxGain = engineGain = tireGain = windGain = null;
      analyser = null;
      noiseBuffer = null;
      return false;
    }
  }

  function ensureVehicleBuses(audio: ThreeAudioContextLike): boolean {
    if (!ensureBus(audio) || !masterGain) return false;
    if (engineGain && tireGain && windGain) return true;
    try {
      const eng = audio.createGain();
      busNodes.push(eng);
      eng.gain.value = engineVolume;
      eng.connect(masterGain);

      const tire = audio.createGain();
      busNodes.push(tire);
      tire.gain.value = tireVolume;
      tire.connect(masterGain);

      const wind = audio.createGain();
      busNodes.push(wind);
      wind.gain.value = windVolume;
      wind.connect(masterGain);

      engineGain = eng;
      tireGain = tire;
      windGain = wind;
      return true;
    } catch {
      return false;
    }
  }

  function clearPendingCriticalCues(): void {
    for (const cancel of pendingCriticalCues) cancel();
  }

  function retireLoop(
    sources: readonly (CombatOscillatorLike | ThreeAudioBufferSourceLike)[],
    nodes: readonly CombatAudioNodeLike[],
    gain: ThreeAudioGainNodeLike,
    now: number,
  ): void {
    const stop = () => {
      if (!retiringLoops.delete(stop)) return;
      for (const source of sources) {
        source.onended = null;
        try { source.stop(); } catch { /* Already stopped. */ }
      }
      for (const node of nodes) {
        try { node.disconnect(); } catch { /* Already disconnected. */ }
      }
    };
    retiringLoops.add(stop);
    const end = now + 0.06;
    try {
      gain.gain.cancelAndHoldAtTime?.(now);
      scheduleRamp(gain.gain, 0, end);
      sources[0]!.onended = stop;
      for (const source of sources) source.stop(end);
    } catch {
      stop();
    }
  }

  function stopEngineSources(): void {
    enginePlaying = false;
    engineDuckUntilTime = 0;
    lastEngineGear = undefined;
    for (const stop of retiringLoops) stop();
    if (engineGain && ctx?.state === "running") {
      engineGain.gain.cancelScheduledValues?.(ctx.currentTime);
      engineGain.gain.setValueAtTime(engineVolume, ctx.currentTime);
    }
    for (const inst of activeEngineLayers.values()) {
      inst.source.onended = null;
      try { inst.source.stop(); } catch { /* ignore */ }
      try { inst.source.disconnect(); } catch { /* ignore */ }
      try { inst.gain.disconnect(); } catch { /* ignore */ }
    }
    activeEngineLayers.clear();
    if (fallbackEngineSynth) {
      const fb = fallbackEngineSynth;
      fallbackEngineSynth = null;
      try { fb.osc1.stop(); } catch { /* ignore */ }
      try { fb.osc2.stop(); } catch { /* ignore */ }
      try { fb.osc1.disconnect(); } catch { /* ignore */ }
      try { fb.osc2.disconnect(); } catch { /* ignore */ }
      try { fb.filter.disconnect(); } catch { /* ignore */ }
      try { fb.gain.disconnect(); } catch { /* ignore */ }
    }
    for (const surfaceLoop of [activeTireLoop, activeWindLoop]) {
      if (!surfaceLoop) continue;
      surfaceLoop.source.onended = null;
      try { surfaceLoop.source.stop(); } catch { /* ignore */ }
      try { surfaceLoop.source.disconnect(); } catch { /* ignore */ }
      try { surfaceLoop.filter?.disconnect(); } catch { /* ignore */ }
      try { surfaceLoop.gain.disconnect(); } catch { /* ignore */ }
    }
    activeTireLoop = null;
    activeWindLoop = null;
  }

  function smoothParam(param: ThreeAudioParamLike, target: number, now: number, timeConstant = 0.035): void {
    if (typeof param.setTargetAtTime === "function") {
      param.setTargetAtTime(target, now, timeConstant);
    } else if (typeof param.linearRampToValueAtTime === "function") {
      param.cancelAndHoldAtTime?.(now);
      param.linearRampToValueAtTime(target, now + Math.max(0.015, timeConstant * 1.4));
    } else {
      param.setValueAtTime(target, now);
    }
  }

  function applyEngineDuck(duckLevel = 0.52, duckDurationSec = 0.28): void {
    if (!enginePlaying || muted || !engineVolume || !engineGain || !ctx || ctx.state !== "running") return;
    const now = ctx.currentTime;
    if (!Number.isFinite(now)) return;
    const dur = clamp(finiteOr(duckDurationSec, 0.28), 0.08, 2.0);
    const level = clamp(finiteOr(duckLevel, 0.52), 0.12, 1.0);
    if (level >= 0.99) return;
    const duckedGain = Math.max(0.0001, engineVolume * level);
    const attackSec = Math.min(0.02, dur * 0.2);
    const holdSec = Math.min(0.1, dur * 0.35);
    const restoreTime = Math.max(engineDuckUntilTime, now + dur);

    try {
      const currentVal =
        Number.isFinite(engineGain.gain.value) && engineGain.gain.value > 0
          ? Math.min(engineVolume, engineGain.gain.value)
          : engineVolume;
      if (engineGain.gain.cancelAndHoldAtTime) {
        engineGain.gain.cancelAndHoldAtTime(now);
      } else {
        engineGain.gain.cancelScheduledValues?.(now);
        engineGain.gain.setValueAtTime(Math.max(0.0001, currentVal), now);
      }
      scheduleRamp(engineGain.gain, duckedGain, now + attackSec);
      if (holdSec > attackSec && now + holdSec < restoreTime) {
        engineGain.gain.setValueAtTime(duckedGain, now + holdSec);
      }
      scheduleRamp(engineGain.gain, engineVolume, restoreTime);
      engineDuckUntilTime = restoreTime;
      engineDuckCount += 1;
    } catch {
      // Never throw on ducking param ramps
    }
  }

  function computeEngineLayerWeight(spec: ThreeAudioEngineLayerSpec, rpm: number): number {
    const fade = Math.max(200, finiteOr(spec.fadeWidthRpm, 1500));
    let weight = 1;
    if (spec.minRpm !== undefined && Number.isFinite(spec.minRpm)) {
      if (rpm <= spec.minRpm - fade) return 0;
      if (rpm < spec.minRpm) {
        const t = clamp((rpm - (spec.minRpm - fade)) / fade, 0, 1);
        weight *= Math.sin(t * Math.PI * 0.5);
      }
    }
    if (spec.maxRpm !== undefined && Number.isFinite(spec.maxRpm)) {
      if (rpm >= spec.maxRpm + fade) return 0;
      if (rpm > spec.maxRpm) {
        const t = clamp((spec.maxRpm + fade - rpm) / fade, 0, 1);
        weight *= Math.sin(t * Math.PI * 0.5);
      }
    }
    return weight;
  }

  function ensureRunningEngineGraphs(audio: ThreeAudioContextLike): void {
    if (disposed || muted || !wantsAudio || audio.state !== "running") return;
    if (!ensureVehicleBuses(audio) || !engineGain || !tireGain || !windGain) return;
    const now = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;

    // 1. Start decoded real/generated looping engine layers
    for (const spec of engineLayerSpecs) {
      const buf = engineBuffers.get(spec.id);
      if (!buf) continue;
      if (activeEngineLayers.has(spec.id)) continue;
      try {
        const src = audio.createBufferSource();
        const g = audio.createGain();
        src.buffer = buf;
        src.loop = true;
        g.gain.setValueAtTime(0.0001, now);
        src.connect(g);
        g.connect(engineGain);
        src.start(now);
        activeEngineLayers.set(spec.id, { spec, source: src, gain: g });
        const rec = getOrCreateCueProvenance(spec.id, "engine", spec.url, spec.label, spec.operationId);
        rec.loaded = true;
        rec.lastOutcome = "asset";
        delete rec.fallbackReason;
        delete rec.warningMessage;
        rec.playCount += 1;
        rec.assetPlayCount += 1;
      } catch {
        // Isolate individual layer startup failure
      }
    }

    // 2. Smoothly retire offline fallback engine synth once real engine assets are running,
    // or start lightweight offline harmonic engine synth when no real engine layer is ready yet.
    if (activeEngineLayers.size > 0 && fallbackEngineSynth) {
      const fb = fallbackEngineSynth;
      fallbackEngineSynth = null;
      retireLoop([fb.osc1, fb.osc2], [fb.osc1, fb.osc2, fb.filter, fb.gain], fb.gain, now);
    } else if (activeEngineLayers.size === 0 && !fallbackEngineSynth) {
      try {
        const osc1 = audio.createOscillator();
        const osc2 = audio.createOscillator();
        const flt = audio.createBiquadFilter();
        const g = audio.createGain();
        osc1.type = "sawtooth";
        osc2.type = "triangle";
        osc1.frequency.setValueAtTime(95, now);
        osc2.frequency.setValueAtTime(190, now);
        flt.type = "lowpass";
        flt.frequency.setValueAtTime(420, now);
        flt.Q.setValueAtTime(1.8, now);
        g.gain.setValueAtTime(0.0001, now);
        osc1.connect(flt);
        osc2.connect(flt);
        flt.connect(g);
        g.connect(engineGain);
        osc1.start(now);
        osc2.start(now);
        fallbackEngineSynth = { osc1, osc2, filter: flt, gain: g };
        for (const spec of engineLayerSpecs) {
          if (!spec.url) continue;
          const rec = getOrCreateCueProvenance(spec.id, "engine", spec.url, spec.label, spec.operationId);
          rec.lastOutcome = "fallback";
          rec.playCount += 1;
          rec.fallbackPlayCount += 1;
          const reason = rec.loadErrorReason ?? "asset_not_loaded";
          emitPlaybackFallback(rec, reason, "fallback");
        }
      } catch {
        // Keep resilient on minimal contexts
      }
    }

    // 3. Independent tire scrub bus (decoded tire loop asset or filtered noise loop)
    if (!activeTireLoop && (tireBuffer || noiseBuffer)) {
      try {
        const src = audio.createBufferSource();
        const g = audio.createGain();
        const usingAsset = Boolean(tireBuffer);
        src.buffer = tireBuffer ?? noiseBuffer!;
        src.loop = true;
        g.gain.setValueAtTime(0.0001, now);
        let filter: ReturnType<ThreeAudioContextLike["createBiquadFilter"]> | null = null;
        if (!usingAsset) {
          filter = audio.createBiquadFilter();
          filter.type = "bandpass";
          filter.frequency.setValueAtTime(1150, now);
          filter.Q.setValueAtTime(2.4, now);
          src.connect(filter);
          filter.connect(g);
        } else {
          src.connect(g);
        }
        g.connect(tireGain);
        src.start(now);
        activeTireLoop = { source: src, filter, gain: g, usingAsset };
      } catch {
        // Ignore
      }
    }

    // 4. Independent wind/aero bus (decoded wind loop asset or bandpass noise loop)
    if (!activeWindLoop && (windBuffer || noiseBuffer)) {
      try {
        const src = audio.createBufferSource();
        const g = audio.createGain();
        const usingAsset = Boolean(windBuffer);
        src.buffer = windBuffer ?? noiseBuffer!;
        src.loop = true;
        g.gain.setValueAtTime(0.0001, now);
        let filter: ReturnType<ThreeAudioContextLike["createBiquadFilter"]> | null = null;
        if (!usingAsset) {
          filter = audio.createBiquadFilter();
          filter.type = "bandpass";
          filter.frequency.setValueAtTime(420, now);
          filter.Q.setValueAtTime(1.1, now);
          src.connect(filter);
          filter.connect(g);
        } else {
          src.connect(g);
        }
        g.connect(windGain);
        src.start(now);
        activeWindLoop = { source: src, filter, gain: g, usingAsset };
      } catch {
        // Ignore
      }
    }

    enginePlaying = activeEngineLayers.size > 0 || Boolean(fallbackEngineSynth);
  }

  function applyEngineParameters(state: ThreeAudioEngineState): void {
    engineDesiredState = state;
    if (disposed || state.active === false) {
      stopEngineSources();
      return;
    }
    const rpm = clamp(finiteOr(state.rpm, 1800), 600, 22000);
    lastEngineRpm = rpm;
    const throttle = clamp(finiteOr(state.throttle, 0.5), 0, 1);
    const speedNorm = clamp(finiteOr(state.speedNormalized, 0), 0, 1);
    const tireSlip = state.grounded === false ? 0 : clamp(finiteOr(state.tireSlip, 0), 0, 1);
    const drsActive = Boolean(state.drsActive);
    const gearChanged =
      state.gear !== undefined && lastEngineGear !== undefined && state.gear !== lastEngineGear;
    if (state.gear !== undefined) lastEngineGear = state.gear;

    if (muted || !wantsAudio || !ctx || ctx.state !== "running") return;
    ensureRunningEngineGraphs(ctx);
    if (!enginePlaying) return;

    const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
    resetQuietUntilAudioTime = 0;

    // Brief seamless-shift torque-cut dip when changing gear so shift SFX reads crisply
    if (gearChanged) {
      applyEngineDuck(0.68, 0.085);
    }

    if (activeEngineLayers.size > 0) {
      let power = 0;
      let nearest: ActiveEngineLayerInstance | undefined;
      let nearestDistance = Infinity;
      for (const layer of activeEngineLayers.values()) {
        power += computeEngineLayerWeight(layer.spec, rpm) ** 2;
        const distance = Math.abs(layer.spec.referenceRpm - rpm);
        if (distance < nearestDistance) {
          nearest = layer;
          nearestDistance = distance;
        }
      }
      const norm = Math.sqrt(power);
      for (const inst of activeEngineLayers.values()) {
        const minRate = clamp(finiteOr(inst.spec.minPlaybackRate, 0.55), 0.25, 1.0);
        const maxRate = clamp(finiteOr(inst.spec.maxPlaybackRate, 1.85), 1.0, 3.0);
        const targetRate = clamp(rpm / inst.spec.referenceRpm, minRate, maxRate);
        if (inst.source.playbackRate) {
          smoothParam(inst.source.playbackRate, targetRate, now, 0.035);
        }
        const weight = norm > 0 ? computeEngineLayerWeight(inst.spec, rpm) / norm : Number(inst === nearest);
        const loadWeight = clamp(finiteOr(inst.spec.loadGainWeight, 0.35), 0, 0.8);
        const loadFactor = (1 - loadWeight) + loadWeight * throttle;
        const baseGain = clamp(finiteOr(inst.spec.gain, 1.0), 0, 2.0);
        const profile = loudnessProfiles.get(`engine:${inst.spec.id}`);
        const compGain = profile ? profile.gainLinear : 1.0;
        const targetGain = clamp(weight * loadFactor * baseGain * compGain, 0.0001, 1.5);
        smoothParam(inst.gain.gain, targetGain, now, 0.04);
      }
    } else if (fallbackEngineSynth) {
      const fundamentalHz = clamp(55 + (rpm / 15000) * 380, 48, 520);
      smoothParam(fallbackEngineSynth.osc1.frequency, fundamentalHz, now, 0.035);
      smoothParam(fallbackEngineSynth.osc2.frequency, fundamentalHz * 1.995, now, 0.035);
      smoothParam(fallbackEngineSynth.filter.frequency, 280 + fundamentalHz * (1.8 + throttle * 1.6), now, 0.04);
      smoothParam(fallbackEngineSynth.gain.gain, clamp(0.12 + throttle * 0.16, 0.0001, 0.35), now, 0.04);
    }

    if (activeTireLoop) {
      const tireLevel = tireSlip > 0.03 ? clamp(tireSlip * tireSlip * 0.85, 0.0001, 0.9) : 0.0001;
      smoothParam(activeTireLoop.gain.gain, tireLevel, now, 0.035);
      if (activeTireLoop.filter) {
        smoothParam(activeTireLoop.filter.frequency, 820 + tireSlip * 1350, now, 0.04);
      }
    }

    if (activeWindLoop) {
      const aeroBoost = drsActive ? 1.22 : 1.0;
      const windLevel = speedNorm > 0.05 ? clamp(Math.pow(speedNorm, 1.6) * 0.72 * aeroBoost, 0.0001, 0.9) : 0.0001;
      smoothParam(activeWindLoop.gain.gain, windLevel, now, 0.05);
      if (activeWindLoop.filter) {
        smoothParam(activeWindLoop.filter.frequency, 260 + speedNorm * (drsActive ? 1400 : 950), now, 0.05);
      }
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
      const bgmCompGain = loudnessProfiles.get("bgm")?.gainLinear ?? 1.0;
      const effectiveBgmVol = clamp(bgmVolume * bgmCompGain, 0, 1.5);
      if (bgmFadeInSec > 0.01 && effectiveBgmVol > 0) {
        bgmGain.gain.setValueAtTime(0.0001, now);
        scheduleRamp(bgmGain.gain, effectiveBgmVol, now + bgmFadeInSec);
      } else {
        bgmGain.gain.setValueAtTime(effectiveBgmVol, now);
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

  function getEffectiveBgmVolume(): number {
    const bgmCompGain = loudnessProfiles.get("bgm")?.gainLinear ?? 1.0;
    return clamp(bgmVolume * bgmCompGain, 0, 1.5);
  }

  function applyBgmDuck(opts?: ThreeAudioBridgePlaySfxOptions): void {
    const effectiveBgmVol = getEffectiveBgmVolume();
    if (!opts?.duckBgm || !bgmPlaying || muted || !effectiveBgmVol || !bgmGain || !ctx || ctx.state !== "running") return;
    const now = ctx.currentTime;
    if (!Number.isFinite(now)) return;
    const dur = clamp(finiteOr(opts.duckDurationSec, defaultDuckDurationSec), 0.08, 3);
    const level = clamp(finiteOr(opts.duckLevel, defaultDuckLevel), 0.05, 1);
    const duckedGain = Math.max(0.0001, effectiveBgmVol * level);
    const attackSec = Math.min(0.03, dur * 0.25);
    const holdSec = Math.min(0.14, dur * 0.35);
    const restoreTime = Math.max(bgmDuckUntilTime, now + dur);

    try {
      // Read live computed value BEFORE cancelling scheduled automation to avoid audible snaps
      const currentVal = Number.isFinite(bgmGain.gain.value) && bgmGain.gain.value > 0
        ? Math.min(effectiveBgmVol, bgmGain.gain.value)
        : effectiveBgmVol;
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
      scheduleRamp(bgmGain.gain, effectiveBgmVol, restoreTime);
      bgmDuckUntilTime = restoreTime;
      duckCount += 1;
    } catch {
      // Never throw on ducking param ramps
    }
  }

  function fetchCachedAssetBytes(
    cacheKey: string,
    url: string,
    signal: AbortSignal,
    expectedSha256?: string,
    sameOrigin = false,
  ): Promise<{ bytes: ArrayBuffer; sha256: string }> {
    const cached = rawBytesCache.get(cacheKey);
    if (cached) return Promise.resolve(cached);
    const inflight = rawBytesPromises.get(cacheKey);
    if (inflight && !inflight.signal.aborted) return inflight.promise;
    const promise = runWithFetchConcurrency(signal, () =>
      fetchAudioAssetBytes(url, signal, options.fetcher, expectedSha256, sameOrigin),
    ).then((result) => {
      if (!disposed && !signal.aborted && (!cacheKey.startsWith("bgm:") || url === bgmUrl)) {
        rawBytesCache.set(cacheKey, result);
      }
      return result;
    }).finally(() => {
      if (rawBytesPromises.get(cacheKey)?.promise === promise) rawBytesPromises.delete(cacheKey);
    });
    rawBytesPromises.set(cacheKey, { signal, promise });
    return promise;
  }

  function preloadBgmBytesOnly(): Promise<void> {
    if (!bgmUrl || !isSameOriginAudioUrl(bgmUrl) || bgmBuffer || bgmFailed) return Promise.resolve();
    const cacheKey = `bgm:${bgmUrl}`;
    if (rawBytesCache.has(cacheKey)) return Promise.resolve();
    const expectedSha = bgmUrl === manifestBgmPath ? options.bgmAssetSha256 ?? cueAssetDigests.bgm : undefined;
    return fetchCachedAssetBytes(cacheKey, bgmUrl, sfxLoadController.signal, expectedSha, true)
      .then(() => undefined)
      .catch(() => {
        // Defer error reporting until decode/play so transient pre-unlock failures surface cleanly on loadBgmAsset.
      });
  }

  function preloadSfxBytesOnly(cueId: string, url: string): Promise<void> {
    if (!isSameOriginAudioUrl(url) || sfxBuffers.has(cueId) || failedSfx.has(cueId)) return Promise.resolve();
    const cacheKey = `sfx:${cueId}:${url}`;
    if (rawBytesCache.has(cacheKey)) return Promise.resolve();
    const digest = Object.hasOwn(cueAssetDigests, cueId) ? cueAssetDigests[cueId] : undefined;
    return fetchCachedAssetBytes(cacheKey, url, sfxLoadController.signal, digest, true)
      .then(() => undefined)
      .catch(() => {
        // Defer error reporting until decode/play.
      });
  }

  function preloadEngineBytesOnly(spec: ThreeAudioEngineLayerSpec): Promise<void> {
    if (!spec.url || !isSameOriginAudioUrl(spec.url) || engineBuffers.has(spec.id) || failedEngineLayers.has(spec.id)) return Promise.resolve();
    const cacheKey = `engine:${spec.id}:${spec.url}`;
    if (rawBytesCache.has(cacheKey)) return Promise.resolve();
    return fetchCachedAssetBytes(cacheKey, spec.url, sfxLoadController.signal, spec.assetSha256, true)
      .then(() => undefined)
      .catch(() => {
        // Defer error reporting until decode/play.
      });
  }

  function preloadAllSameOriginBytes(): Promise<void> {
    if (disposed) return Promise.resolve();
    const tasks: Promise<void>[] = [];
    for (const [cueId, url] of prioritizedSfxUrls) {
      tasks.push(preloadSfxBytesOnly(cueId, url));
    }
    tasks.push(preloadBgmBytesOnly());
    for (const spec of engineLayerSpecs) {
      tasks.push(preloadEngineBytesOnly(spec));
    }
    if (tireLoopUrl && isSameOriginAudioUrl(tireLoopUrl)) {
      tasks.push(fetchCachedAssetBytes(`surface:tire:${tireLoopUrl}`, tireLoopUrl, sfxLoadController.signal, undefined, true).then(() => undefined).catch(() => {}));
    }
    if (windLoopUrl && isSameOriginAudioUrl(windLoopUrl)) {
      tasks.push(fetchCachedAssetBytes(`surface:wind:${windLoopUrl}`, windLoopUrl, sfxLoadController.signal, undefined, true).then(() => undefined).catch(() => {}));
    }
    return Promise.all(tasks).then(() => undefined);
  }

  function loadBgmAsset(audio: ThreeAudioContextLike): Promise<void> {
    if (!bgmUrl || bgmBuffer || bgmFailed) return Promise.resolve();
    if (bgmLoad) return bgmLoad.promise;
    const controller = new AbortController();
    const url = bgmUrl;
    const cacheKey = `bgm:${url}`;
    const bgmRec = getOrCreateCueProvenance("bgm", "bgm", url);
    const promise = (async () => {
      try {
        const expectedSha = url === manifestBgmPath ? options.bgmAssetSha256 ?? cueAssetDigests.bgm : undefined;
        const fetched = await fetchCachedAssetBytes(cacheKey, url, controller.signal, expectedSha);
        const decoded = await decodeFetchedAudioBytes(audio, fetched, controller.signal);
        if (controller.signal.aborted || disposed || isContextClosed(audio)) return;
        const dynamics = analyzeAudioBufferDynamics(decoded.buffer);
        const profile = computeLoudnessCompensation(dynamics, cueRoles.bgm ?? "bgm", loudnessBalancing);
        loudnessProfiles.set("bgm", profile);
        bgmBuffer = decoded.buffer;
        bgmRec.loaded = true;
        bgmRec.assetSha256 = decoded.sha256;
        bgmRec.appliedGainDb = profile.appliedGainDb;
        bgmRec.activeRmsDbfs = dynamics.activeRmsDbfs;
        bgmRec.truePeakDbfs = dynamics.truePeakDbfs;
        delete bgmRec.loadErrorReason;
        if (ctx === audio && bgmStartGeneration === resetGeneration) startBgmInternal();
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
    const cacheKey = `sfx:${cueId}:${url}`;
    const p = (async () => {
      try {
        const digest = Object.hasOwn(cueAssetDigests, cueId) ? cueAssetDigests[cueId] : undefined;
        const fetched = await fetchCachedAssetBytes(cacheKey, url, sfxLoadController.signal, digest);
        const decoded = await decodeFetchedAudioBytes(audio, fetched, sfxLoadController.signal);
        if (disposed || isContextClosed(audio)) return;
        const role = Object.hasOwn(cueRoles, cueId) ? cueRoles[cueId]! : inferAudioAssetRole(cueId);
        const dynamics = analyzeAudioBufferDynamics(decoded.buffer);
        const profile = computeLoudnessCompensation(dynamics, role, loudnessBalancing);
        loudnessProfiles.set(cueKey(cueId, "sfx"), profile);
        sfxBuffers.set(cueId, decoded.buffer);
        rec.loaded = true;
        rec.assetSha256 = decoded.sha256;
        rec.appliedGainDb = profile.appliedGainDb;
        rec.activeRmsDbfs = dynamics.activeRmsDbfs;
        rec.truePeakDbfs = dynamics.truePeakDbfs;
        delete rec.loadErrorReason;
      } catch (err) {
        if (!disposed) {
          failedSfx.add(cueId);
          const reason: ThreeAudioFallbackReason =
            err instanceof AudioDecodeStageError ? err.reason : "asset_decode_failed";
          rec.loaded = false;
          rec.loadErrorReason = reason;
          rec.lastOutcome = "blocked";
          emitPlaybackFallback(rec, reason, "blocked");
        }
      } finally {
        sfxLoadPromises.delete(cueId);
      }
    })();
    sfxLoadPromises.set(cueId, p);
    return p;
  }

  function loadEngineLayerAsset(audio: ThreeAudioContextLike, spec: ThreeAudioEngineLayerSpec): Promise<void> {
    if (!spec.url || engineBuffers.has(spec.id) || failedEngineLayers.has(spec.id)) return Promise.resolve();
    const inflight = engineLoadPromises.get(spec.id);
    if (inflight) return inflight;
    const rec = getOrCreateCueProvenance(spec.id, "engine", spec.url, spec.label, spec.operationId);
    const cacheKey = `engine:${spec.id}:${spec.url}`;
    const p = (async () => {
      try {
        const fetched = await fetchCachedAssetBytes(cacheKey, spec.url!, sfxLoadController.signal, spec.assetSha256);
        const decoded = await decodeFetchedAudioBytes(audio, fetched, sfxLoadController.signal);
        if (disposed || isContextClosed(audio)) return;
        const seamless = buildSeamlessLoopBuffer(audio, decoded.buffer, {
          ...(spec.loopStartSec !== undefined ? { loopStartSec: spec.loopStartSec } : {}),
          ...(spec.loopEndSec !== undefined ? { loopEndSec: spec.loopEndSec } : {}),
          ...(spec.loopCrossfadeSec !== undefined ? { crossfadeSec: spec.loopCrossfadeSec } : {}),
        });
        const dynamics = analyzeAudioBufferDynamics(seamless);
        const profile = computeLoudnessCompensation(dynamics, "engine_loop", loudnessBalancing);
        loudnessProfiles.set(`engine:${spec.id}`, profile);
        engineBuffers.set(spec.id, seamless);
        rec.loaded = true;
        rec.assetSha256 = decoded.sha256;
        rec.appliedGainDb = profile.appliedGainDb;
        rec.activeRmsDbfs = dynamics.activeRmsDbfs;
        rec.truePeakDbfs = dynamics.truePeakDbfs;
        delete rec.loadErrorReason;
        if (ctx === audio && engineDesiredState && engineDesiredState.active !== false && !muted) {
          applyEngineParameters(engineDesiredState);
        }
      } catch (err) {
        if (!disposed) {
          failedEngineLayers.add(spec.id);
          const reason: ThreeAudioFallbackReason =
            err instanceof AudioDecodeStageError ? err.reason : "asset_decode_failed";
          rec.loaded = false;
          rec.loadErrorReason = reason;
          if (rec.lastOutcome !== "fallback") {
            rec.lastOutcome = "blocked";
            emitPlaybackFallback(rec, reason, "blocked");
          }
        }
      } finally {
        engineLoadPromises.delete(spec.id);
      }
    })();
    engineLoadPromises.set(spec.id, p);
    return p;
  }

  function loadSurfaceLoopAsset(audio: ThreeAudioContextLike, kind: "tire" | "wind", url: string): Promise<void> {
    if (failedSurfaceLoops.has(kind)) return Promise.resolve();
    if (kind === "tire" && (tireBuffer || tireLoadPromise)) return tireLoadPromise ?? Promise.resolve();
    if (kind === "wind" && (windBuffer || windLoadPromise)) return windLoadPromise ?? Promise.resolve();
    const cacheKey = `surface:${kind}:${url}`;
    const p = (async () => {
      try {
        const fetched = await fetchCachedAssetBytes(cacheKey, url, sfxLoadController.signal);
        const decoded = await decodeFetchedAudioBytes(audio, fetched, sfxLoadController.signal);
        if (disposed || isContextClosed(audio)) return;
        const seamless = buildSeamlessLoopBuffer(audio, decoded.buffer);
        if (kind === "tire") tireBuffer = seamless;
        else windBuffer = seamless;
        if (ctx === audio && engineDesiredState && engineDesiredState.active !== false && !muted) {
          const previous = kind === "tire" ? activeTireLoop : activeWindLoop;
          if (previous && !previous.usingAsset) {
            if (kind === "tire") activeTireLoop = null;
            else activeWindLoop = null;
            const nodes = [previous.source, previous.gain];
            retireLoop([previous.source], previous.filter ? [...nodes, previous.filter] : nodes, previous.gain, audio.currentTime);
          }
          applyEngineParameters(engineDesiredState);
        }
      } catch {
        if (!disposed) failedSurfaceLoops.add(kind);
      } finally {
        if (kind === "tire") tireLoadPromise = null;
        else windLoadPromise = null;
      }
    })();
    if (kind === "tire") tireLoadPromise = p;
    else windLoadPromise = p;
    return p;
  }

  function loadAllConfiguredAssets(audio: ThreeAudioContextLike): Promise<void> {
    if (disposed || audio.state === "closed") return Promise.resolve();
    const tasks: Promise<void>[] = [];
    for (const [cueId, url] of prioritizedSfxUrls) {
      tasks.push(loadSfxAsset(audio, cueId, url));
    }
    if (bgmUrl) tasks.push(loadBgmAsset(audio));
    for (const spec of engineLayerSpecs) {
      if (spec.url) tasks.push(loadEngineLayerAsset(audio, spec));
    }
    if (tireLoopUrl) tasks.push(loadSurfaceLoopAsset(audio, "tire", tireLoopUrl));
    if (windLoopUrl) tasks.push(loadSurfaceLoopAsset(audio, "wind", windLoopUrl));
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
    cue: ThreeAudioFallbackCueStyle,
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
        case "countdown_beep":
          addTone("sine", 587.33, 587.33, 0.14, 0.28, 0);
          addTone("triangle", 1174.66, 1174.66, 0.09, 0.08, 0, 3200);
          break;
        case "lights_out":
          addTone("sine", 880, 880, 0.18, 0.3, 0);
          addTone("triangle", 1318.5, 1318.5, 0.22, 0.22, 0.015, 4800);
          break;
        case "gear_shift":
          addTone("triangle", 260, 125, 0.055, 0.24, 0, 1800);
          addNoise("bandpass", 1900, 950, 2.2, 0.045, 0.18);
          break;
        case "drs":
          addNoise("bandpass", 900, 2900, 2.0, 0.14, 0.22);
          addTone("sine", 740, 1180, 0.11, 0.16, 0);
          break;
        case "kerb":
          addTone("triangle", 115, 72, 0.09, 0.24, 0, 720);
          addNoise("bandpass", 460, 280, 1.4, 0.085, 0.18);
          break;
        case "finish":
          addTone("triangle", 523.25, 523.25, 0.18, 0.22, 0, 4400);
          addTone("triangle", 659.25, 659.25, 0.2, 0.22, 0.07, 4600);
          addTone("triangle", 783.99, 783.99, 0.24, 0.24, 0.14, 4800);
          addTone("sine", 1046.5, 1046.5, 0.38, 0.26, 0.21);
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
    bgmStartGeneration = resetGeneration;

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
      if (bgmBuffer && bgmStartGeneration === resetGeneration) {
        startBgmInternal();
      }
      if (engineDesiredState && engineDesiredState.active !== false && !muted) {
        applyEngineParameters(engineDesiredState);
      }
      void loadAllConfiguredAssets(audio);
    };

    if (audio.state === "running") {
      finishActivation();
      return Promise.resolve();
    }

    try {
      // Begin decoding pre-fetched bytes immediately while resume() settles on the user gesture.
      void loadAllConfiguredAssets(audio);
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
    if (disposed) return Promise.resolve();
    if (!ctx || ctx.state === "closed") {
      // Pre-fetch same-origin audio bytes before AudioContext creation so first gesture decodes immediately!
      return preloadAllSameOriginBytes();
    }
    return loadAllConfiguredAssets(ctx);
  }

  function whenReady(
    cueIds?: readonly string[],
    readyOpts?: { readonly timeoutMs?: number },
  ): Promise<ThreeAudioReadinessResult> {
    if (disposed) {
      return Promise.resolve({ ready: false, timedOut: false, loadedCues: [], pendingCues: [], failedCues: [] });
    }
    const targets =
      cueIds && cueIds.length > 0
        ? [...new Set(cueIds.map((c) => c.trim()).filter(Boolean))]
        : [
            ...(bgmUrl ? ["bgm"] : []),
            ...sfxUrlMap.keys(),
            ...engineLayerSpecs.filter((l) => Boolean(l.url)).map((l) => `engine:${l.id}`),
          ];

    const collectStatus = (timedOut: boolean): ThreeAudioReadinessResult => {
      const loadedCues: string[] = [];
      const pendingCues: string[] = [];
      const failedCues: string[] = [];
      for (const id of targets) {
        if (id === "bgm") {
          if (bgmBuffer) loadedCues.push(id);
          else if (bgmFailed || !bgmUrl) failedCues.push(id);
          else pendingCues.push(id);
        } else if (id.startsWith("engine:")) {
          const layerId = id.slice("engine:".length);
          if (engineBuffers.has(layerId)) loadedCues.push(id);
          else if (failedEngineLayers.has(layerId)) failedCues.push(id);
          else pendingCues.push(id);
        } else if (sfxBuffers.has(id)) {
          loadedCues.push(id);
        } else if (failedSfx.has(id) || !sfxUrlMap.has(id)) {
          failedCues.push(id);
        } else {
          pendingCues.push(id);
        }
      }
      return {
        ready: pendingCues.length === 0 && failedCues.length === 0,
        timedOut,
        loadedCues,
        pendingCues,
        failedCues,
      };
    };

    const initial = collectStatus(false);
    if (initial.pendingCues.length === 0) return Promise.resolve(initial);

    const tasks: Promise<void>[] = [];
    for (const id of initial.pendingCues) {
      if (ctx && ctx.state !== "closed") {
        if (id === "bgm") tasks.push(loadBgmAsset(ctx));
        else if (id.startsWith("engine:")) {
          const spec = engineLayerSpecs.find((l) => l.id === id.slice("engine:".length));
          if (spec?.url) tasks.push(loadEngineLayerAsset(ctx, spec));
        } else if (sfxUrlMap.has(id)) {
          tasks.push(loadSfxAsset(ctx, id, sfxUrlMap.get(id)!));
        }
      } else {
        if (id === "bgm") tasks.push(preloadBgmBytesOnly());
        else if (id.startsWith("engine:")) {
          const spec = engineLayerSpecs.find((l) => l.id === id.slice("engine:".length));
          if (spec) tasks.push(preloadEngineBytesOnly(spec));
        } else if (sfxUrlMap.has(id)) {
          tasks.push(preloadSfxBytesOnly(id, sfxUrlMap.get(id)!));
        }
      }
    }

    const timeoutMs = clamp(finiteOr(readyOpts?.timeoutMs, 300), 0, 10_000);
    const allSettled = Promise.allSettled(tasks).then(() => collectStatus(false));
    if (timeoutMs === 0) return Promise.resolve(collectStatus(true));

    return new Promise<ThreeAudioReadinessResult>((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve(collectStatus(true));
      }, timeoutMs);
      timer.unref?.();
      void allSettled.then((res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(res);
      });
    });
  }

  function startBgm(opts?: { readonly fadeInSec?: number }): boolean {
    if (disposed) return false;
    bgmExplicitlyStopped = false;
    bgmStartGeneration = resetGeneration;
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

    const playFallbackVoice = (fallbackReason: ThreeAudioFallbackReason): boolean => {
      const builtinVoice = resolveBuiltinFallbackVoice(normalizedCue, opts.fallbackStyle, opts.fallbackCue);
      if (fallbackSynth && !isRacingNonCombatVoice(builtinVoice)) {
        const fallbackCue = resolveFallbackCombatCue(builtinVoice);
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
            if (opts.duckEngine) applyEngineDuck(opts.engineDuckLevel, opts.engineDuckDurationSec);
            return true;
          }
        } catch {
          // Fall through to built-in synth
        }
      }

      // Built-in zero-asset procedural Web Audio fallback (supports racing & combat voices cleanly)
      if (bridgeRunning && audio) {
        if (playBuiltinSynth(audio, builtinVoice, clamp(volumeScale, 0.1, 1.5), pitch)) {
          playedCount += 1;
          fallbackPlayedCount += 1;
          rec.lastOutcome = "fallback";
          rec.playCount += 1;
          rec.fallbackPlayCount += 1;
          emitPlaybackFallback(rec, fallbackReason, "fallback");
          resetQuietUntilAudioTime = 0;
          applyBgmDuck(opts);
          if (opts.duckEngine) applyEngineDuck(opts.engineDuckLevel, opts.engineDuckDurationSec);
          return true;
        }
      }

      rec.lastOutcome = "blocked";
      rec.fallbackReason = fallbackReason;
      return false;
    };

    const playDecodedCue = (decodedBuf: AudioBuffer): boolean => {
      if (!audio || audio.state !== "running") return false;
      const baseProfile = loudnessProfiles.get(cueKey(normalizedCue, "sfx"));
      const profile =
        baseProfile && opts.role && baseProfile.role !== opts.role
          ? computeLoudnessCompensation(baseProfile.dynamics, opts.role, loudnessBalancing)
          : baseProfile;
      let effectiveGain = clamp(volumeScale * (profile?.gainLinear ?? 1), 0, 3);
      if (loudnessBalancing && profile && profile.dynamics.truePeak > 1e-6) {
        const peakCeiling = (ROLE_LOUDNESS_SPECS[profile.role] ?? ROLE_LOUDNESS_SPECS.default).truePeakCeilingDbfs;
        effectiveGain = Math.min(effectiveGain, dbfsToLinear(peakCeiling) / (profile.dynamics.truePeak * sfxVolume * masterVolume));
      }
      if (playDecodedBuffer(audio, decodedBuf, effectiveGain, pitch)) {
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
        if (opts.duckEngine) {
          applyEngineDuck(opts.engineDuckLevel, opts.engineDuckDurationSec);
        } else if (profile && profile.recommendedEngineDuckDb > 0) {
          applyEngineDuck(profile.recommendedEngineDuckGain, profile.recommendedEngineDuckDurationSec);
        }
        return true;
      }
      return false;
    };

    // 1. Decoded AudioBuffer fast path
    const decoded = sfxBuffers.get(normalizedCue);
    let bufferPlayFailed = false;
    if (decoded && bridgeRunning && audio) {
      if (playDecodedCue(decoded)) return true;
      bufferPlayFailed = true;
    } else if (bridgeRunning && audio && sfxUrlMap.has(normalizedCue) && !failedSfx.has(normalizedCue)) {
      const loadTask = loadSfxAsset(audio, normalizedCue, sfxUrlMap.get(normalizedCue)!);
      const isCriticalCue = Boolean(opts.critical) || criticalSfxCues.has(normalizedCue) || (opts.maxWaitMs !== undefined && opts.maxWaitMs > 0);
      if (isCriticalCue) {
        // Bounded rhythm wait window: preserve exact cue identity, play real asset if decode
        // finishes in time, otherwise emit asset_not_loaded and play type-matched fallback.
        const windowMs = clamp(finiteOr(opts.maxWaitMs, defaultCriticalWaitWindowMs), 10, 500);
        const deadline = performance.now() + windowMs;
        const gen = resetGeneration;
        const finish = () => {
          if (!pendingCriticalCues.has(cancel)) return;
          cancel();
          if (disposed || muted || !wantsAudio || gen !== resetGeneration || ctx !== audio || audio.state !== "running") return;
          const nowMs = performance.now();
          if (nowMs > deadline + windowMs) {
            rec.lastOutcome = "blocked";
            emitPlaybackFallback(rec, "asset_not_loaded", "blocked");
            return;
          }
          const readyBuf = nowMs < deadline ? sfxBuffers.get(normalizedCue) : undefined;
          if (readyBuf && playDecodedCue(readyBuf)) return;
          playFallbackVoice(readyBuf ? "buffer_play_failed" : rec.loadErrorReason ?? "asset_not_loaded");
        };
        const timer = setTimeout(finish, windowMs);
        const cancel = () => {
          clearTimeout(timer);
          pendingCriticalCues.delete(cancel);
        };
        timer.unref?.();
        pendingCriticalCues.add(cancel);
        void loadTask.then(finish);
        return true;
      }
    }

    // 2. Seamless fallback path (external fallbackSynth -> built-in lightweight synth)
    const fallbackReason: ThreeAudioFallbackReason = bufferPlayFailed
      ? "buffer_play_failed"
      : rec.loadErrorReason
        ? rec.loadErrorReason
        : sfxUrlMap.has(normalizedCue)
          ? "asset_not_loaded"
          : "asset_unconfigured";
    return playFallbackVoice(fallbackReason);
  }

  attachGestureListeners();
  const inBrowserOrigin =
    typeof window !== "undefined" &&
    typeof window.location === "object" &&
    Boolean(window.location?.origin) &&
    window.location.origin !== "null";
  if (options.preloadBytes === true || (options.preloadBytes !== false && inBrowserOrigin)) {
    void preloadAllSameOriginBytes();
  }

  return {
    unlock,
    preload,
    whenReady,
    playSfx,
    startBgm,

    playBgm(url, opts): boolean {
      const nextUrl = url.trim();
      if (disposed || !nextUrl) return false;
      if (nextUrl !== bgmUrl) {
        stopBgmSource();
        bgmLoad?.controller.abort();
        bgmLoad = null;
        if (bgmUrl) rawBytesCache.delete(`bgm:${bgmUrl}`);
        bgmBuffer = null;
        loudnessProfiles.delete("bgm");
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

    updateEngine(state: ThreeAudioEngineState): void {
      applyEngineParameters(state);
    },

    stopEngine(): void {
      engineDesiredState = null;
      stopEngineSources();
    },

    duckEngine(duckOpts): void {
      applyEngineDuck(duckOpts?.duckLevel, duckOpts?.duckDurationSec);
    },

    setEngineVolume(volume: number): void {
      if (!Number.isFinite(volume)) return;
      engineVolume = clamp(volume, 0, 1.5);
      if (engineGain) {
        const now = ctx && Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
        engineGain.gain.cancelScheduledValues?.(now);
        engineGain.gain.setValueAtTime(engineVolume, now);
        engineGain.gain.value = engineVolume;
        engineDuckUntilTime = 0;
      }
    },

    setTireVolume(volume: number): void {
      if (!Number.isFinite(volume)) return;
      tireVolume = clamp(volume, 0, 1.5);
      if (tireGain) {
        tireGain.gain.value = tireVolume;
      }
    },

    setWindVolume(volume: number): void {
      if (!Number.isFinite(volume)) return;
      windVolume = clamp(volume, 0, 1.5);
      if (windGain) {
        windGain.gain.value = windVolume;
      }
    },

    getCueLoudnessProfile(cueId: string): ThreeAudioLoudnessProfile | undefined {
      return loudnessProfiles.get(cueId) ?? loudnessProfiles.get(cueKey(cueId, "sfx")) ??
        loudnessProfiles.get(`engine:${cueId}`);
    },

    setMuted(nextMuted: boolean): void {
      if (disposed) return;
      muted = Boolean(nextMuted);
      if (muted) {
        previousPeak = 0;
        lastRms = 0;
        clearPendingCriticalCues();
        for (const voice of [...activeVoices]) cleanupVoice(voice, true);
        stopBgmSource();
        stopEngineSources();
        lastCueTime.clear();
      }
      if (outputGate) {
        const now = ctx && Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
        outputGate.gain.setValueAtTime(muted ? 0 : 1, now);
      }
      try {
        fallbackSynth?.setMuted?.(muted);
      } catch {
        // Ignore fallback mute errors
      }
      if (!muted && wantsAudio && ctx?.state === "running") {
        if (!bgmExplicitlyStopped && bgmBuffer && !bgmPlaying) {
          startBgmInternal();
        }
        if (engineDesiredState && engineDesiredState.active !== false) {
          applyEngineParameters(engineDesiredState);
        }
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
        const effectiveBgmVol = getEffectiveBgmVolume();
        bgmGain.gain.cancelScheduledValues?.(now);
        bgmGain.gain.setValueAtTime(effectiveBgmVol, now);
        bgmGain.gain.value = effectiveBgmVol;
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
      if (masterGain) {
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
        const engine = rec.kind === "engine";
        const loaded = music ? bgmBuffer !== null : engine ? engineBuffers.has(rec.cueId) : sfxBuffers.has(rec.cueId);
        const cueUnlocked = rec.lastOutcome === "fallback" ? unlocked : assetUnlocked;
        let source: ThreeAudioCuePlaybackSource = "blocked";
        let fallbackReason: ThreeAudioFallbackReason | undefined = rec.fallbackReason ?? rec.loadErrorReason;
        if (muted || masterVolume === 0 || (music ? bgmVolume === 0 : engine ? engineVolume === 0 : sfxVolume === 0) || rec.lastOutcome === "muted") {
          source = "muted";
          fallbackReason = "muted";
        } else if (rec.lastOutcome === "fallback" && (unlocked || rec.loadErrorReason)) {
          source = "fallback";
        } else if (rec.lastOutcome === "asset" && assetUnlocked && loaded && (!music || bgmPlaying) && (!engine || activeEngineLayers.has(rec.cueId))) {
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
          ...(rec.appliedGainDb !== undefined ? { appliedGainDb: rec.appliedGainDb } : {}),
          ...(rec.activeRmsDbfs !== undefined ? { activeRmsDbfs: rec.activeRmsDbfs } : {}),
          ...(rec.truePeakDbfs !== undefined ? { truePeakDbfs: rec.truePeakDbfs } : {}),
        };
      }
      const allSfxLoaded = [...sfxUrlMap.keys()].every((cueId) => sfxBuffers.has(cueId));
      const allEngineLoaded = engineLayerSpecs.filter((l) => Boolean(l.url)).every((l) => engineBuffers.has(l.id));
      const allConfiguredAssetsLoaded = (!bgmUrl || bgmBuffer !== null) && allSfxLoaded && allEngineLoaded &&
        (!tireLoopUrl || tireBuffer !== null) && (!windLoopUrl || windBuffer !== null);
      const hasActualAsset = bgmBuffer !== null || sfxBuffers.size > 0 || engineBuffers.size > 0 || tireBuffer !== null || windBuffer !== null;
      return {
        unlocked,
        muted,
        contextState,
        allConfiguredAssetsLoaded,
        hasActualAsset,
        anyFallbackTriggered: fallbackPlayedCount > 0 || bgmFailed || failedSfx.size > 0 ||
          failedEngineLayers.size > 0 || failedSurfaceLoops.size > 0 || fallbackWarnings.length > 0,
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
        preloadedByteAssets: [...rawBytesCache.keys()],
        hasActualAsset: bgmBuffer !== null || sfxBuffers.size > 0 || engineBuffers.size > 0 || tireBuffer !== null || windBuffer !== null,
        enginePlaying,
        engineUsingAsset: activeEngineLayers.size > 0,
        engineRpm: lastEngineRpm,
        engineDuckCount,
        pendingCriticalCueCount: pendingCriticalCues.size,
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
      resetGeneration += 1;
      rng.reset(seed ?? initialSeed);
      clearPendingCriticalCues();
      lastCueTime.clear();
      for (const voice of [...activeVoices]) {
        cleanupVoice(voice, true);
      }
      const restartBgm = bgmPlaying;
      stopBgmSource();
      engineDesiredState = null;
      stopEngineSources();
      lastEngineRpm = 0;
      engineDuckCount = 0;
      if (restartBgm) startBgm();
      try {
        if (fallbackCuesTriggeredByBridge > 0) fallbackSynth?.reset?.(seed);
      } catch {
        // Caller-owned synthesizers may already have been torn down.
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
      resetGeneration += 1;
      wantsAudio = false;
      removeGestureListeners();
      clearPendingCriticalCues();
      bgmLoad?.controller.abort();
      sfxLoadController.abort();
      stopBgmSource();
      engineDesiredState = null;
      stopEngineSources();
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
      masterGain = outputGate = bgmGain = sfxGain = engineGain = tireGain = windGain = null;
      analyser = null;
      noiseBuffer = null;
      bgmBuffer = null;
      tireBuffer = null;
      windBuffer = null;
      sfxBuffers.clear();
      engineBuffers.clear();
      rawBytesCache.clear();
      rawBytesPromises.clear();
      loudnessProfiles.clear();
      failedSfx.clear();
      failedEngineLayers.clear();
      failedSurfaceLoops.clear();
      sfxLoadPromises.clear();
      engineLoadPromises.clear();
      bgmLoad = null;
      lastCueTime.clear();
      peakDelta = 0;
      previousPeak = 0;
      lastRms = 0;
      fallbackListeners.clear();
      fallbackWarnings.length = 0;
      emittedWarningKeys.clear();
      cueProvenanceMap.clear();
      try {
        if (fallbackCuesTriggeredByBridge > 0) fallbackSynth?.reset?.();
      } catch {
        // The bridge does not own the fallback synthesizer.
      }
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
