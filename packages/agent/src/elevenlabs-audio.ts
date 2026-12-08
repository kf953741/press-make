import { synthesizeProceduralWavBuffer } from "@pressmake/core";
import {
  AUDIO_PRESETS,
  MAX_MEDIA_FILE_BYTES,
  MusicGenerationResultSchema,
  SfxGenerationResultSchema,
  TtsGenerationResultSchema,
  type AudioAssetMediaType,
  type AudioPresetId,
  type MusicAdapterProtocol,
  type MusicGenerationResult,
  type SfxAdapterProtocol,
  type SfxGenerationResult,
  type TtsGenerationResult,
} from "@pressmake/protocol";
import { isLoopbackBaseUrl } from "./provider-registry.js";
import {
  classifyAudioHttpStatus,
  redactAudioDiagnostics,
  tagAudioProviderError,
  type AudioIntentReasonCode,
} from "./audio-intent-policy.js";
import {
  generateAudioWithOpenAiCompat,
  generateMusicWithFal,
  generateMusicWithMiniMax,
  generateSfxWithFal,
  type FalSfxRequest,
} from "./audio-providers.js";

import { cancelAudioBody, configuredAudioLoopbackOrigin, normalizeAudioBaseUrl, readBoundedAudioBody, requestAudioHttp } from "./audio-network.js";
import { probeAudioAsset } from "@pressmake/protocol/node";

export const DEFAULT_ELEVENLABS_BASE_URL = "https://api.elevenlabs.io/v1";
export const DEFAULT_ELEVENLABS_TTS_MODEL = "eleven_flash_v2_5";
export const DEFAULT_ELEVENLABS_SFX_MODEL = "eleven_text_to_sound_v3";
export const DEFAULT_ELEVENLABS_MUSIC_MODEL = "music_v2_5";
export const DEFAULT_ELEVENLABS_VOICE_ID = "JBFqnCBsd6RMkjVDRZzb";

const ELEVENLABS_OUTPUT_FORMAT = "mp3_44100_128";
const DEFAULT_ELEVENLABS_TIMEOUT_MS = 120_000;

export interface ElevenLabsTtsRequest {
  baseUrl?: string;
  apiKey?: string;
  providerId?: string;
  text: string;
  voice?: string;
  stylePrompt?: string;
  model?: string;
  languageCode?: string;
  speed?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ElevenLabsSfxRequest {
  baseUrl?: string;
  apiKey?: string;
  providerId?: string;
  prompt: string;
  model?: string;
  durationSec?: number;
  promptInfluence?: number;
  loop?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ElevenLabsMusicRequest {
  baseUrl?: string;
  apiKey?: string;
  providerId?: string;
  prompt: string;
  model?: string;
  durationSec?: number;
  instrumental?: boolean;
  loop?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ProtocolSfxDispatchRequest {
  protocol: SfxAdapterProtocol;
  providerId: string;
  baseUrl?: string;
  apiKey?: string;
  prompt: string;
  model?: string;
  durationSec?: number;
  promptInfluence?: number;
  loop?: boolean;
  preset?: AudioPresetId;
  frequencyHz?: number;
  volume?: number;
  seed?: number;
  onQueueSubmitted?: NonNullable<FalSfxRequest["onQueueSubmitted"]>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ProtocolMusicDispatchRequest {
  protocol: MusicAdapterProtocol;
  providerId: string;
  baseUrl?: string;
  apiKey?: string;
  prompt: string;
  model?: string;
  durationSec?: number;
  instrumental?: boolean;
  loop?: boolean;
  preset?: AudioPresetId;
  frequencyHz?: number;
  volume?: number;
  seed?: number;
  onQueueSubmitted?: NonNullable<FalSfxRequest["onQueueSubmitted"]>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface AudioBudgetSummary {
  bytes: number;
  kb: number;
  mediaType: AudioAssetMediaType;
  bitrateKbps: number;
  budgetStatus: "ok" | "warn" | "heavy";
  recommendation?: string;
}

function makeRedactedError(
  message: string,
  apiKey?: string,
  cause?: unknown,
  meta?: { reasonCode?: AudioIntentReasonCode; httpStatus?: number; confirmedNotExecuted?: boolean },
): Error {
  const safeMsg = redactAudioDiagnostics(message, apiKey ? [apiKey] : []);
  const err = new Error(safeMsg);
  if (cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError")) {
    err.name = cause.name;
  }
  if (meta?.reasonCode) {
    tagAudioProviderError(err, {
      reasonCode: meta.reasonCode,
      ...(meta.httpStatus !== undefined ? { httpStatus: meta.httpStatus } : {}),
      ...(meta.confirmedNotExecuted !== undefined ? { confirmedNotExecuted: meta.confirmedNotExecuted } : {}),
    });
  }
  return err;
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export class ElevenLabsPreExecutionError extends Error {
  audioReasonCode?: AudioIntentReasonCode;
  httpStatus?: number;
  confirmedNotExecuted = true;
}

function makePreExecutionError(
  message: string,
  apiKey: string | undefined,
  reasonCode: AudioIntentReasonCode,
  httpStatus?: number,
): ElevenLabsPreExecutionError {
  const err = new ElevenLabsPreExecutionError(redactAudioDiagnostics(message, apiKey ? [apiKey] : []));
  err.audioReasonCode = reasonCode;
  if (httpStatus !== undefined) err.httpStatus = httpStatus;
  return err;
}

function buildElevenLabsHeaders(baseUrl: string, rawApiKey?: string): { apiKey: string; headers: Record<string, string> } {
  const apiKey = rawApiKey?.trim() || "";
  if (!apiKey && !isLoopbackBaseUrl(baseUrl)) {
    throw makePreExecutionError(
      "ElevenLabs API key (xi-api-key) is required for non-loopback endpoints",
      apiKey,
      "credentials_missing",
    );
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "audio/mpeg",
  };
  if (apiKey) {
    headers["xi-api-key"] = apiKey;
  }
  return { apiKey, headers };
}

function extractElevenLabsErrorDetail(rawBody: string, parsed: unknown, apiKey: string): string {
  const safe = (text: string) => redactAudioDiagnostics(text.trim(), [apiKey]).slice(0, 400);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    const detail = rec.detail;
    if (typeof detail === "string" && detail.trim()) {
      return safe(detail);
    }
    if (detail && typeof detail === "object" && !Array.isArray(detail)) {
      const msg = (detail as Record<string, unknown>).message;
      if (typeof msg === "string" && msg.trim()) return safe(msg);
    }
    if (Array.isArray(detail)) {
      const parts = detail
        .map((item) => {
          if (typeof item === "string") return item.trim();
          if (item && typeof item === "object") {
            const r = item as Record<string, unknown>;
            if (typeof r.msg === "string" && r.msg.trim()) return r.msg.trim();
            if (typeof r.message === "string" && r.message.trim()) return r.message.trim();
          }
          return "";
        })
        .filter(Boolean);
      if (parts.length > 0) return safe(parts.join("; "));
    }
    const errObj = rec.error;
    if (errObj && typeof errObj === "object" && !Array.isArray(errObj)) {
      const msg = (errObj as Record<string, unknown>).message;
      if (typeof msg === "string" && msg.trim()) return safe(msg);
    }
    if (typeof errObj === "string" && errObj.trim()) {
      return safe(errObj);
    }
    if (typeof rec.message === "string" && rec.message.trim()) {
      return safe(rec.message);
    }
  }
  const trimmed = rawBody.trim();
  return trimmed ? safe(trimmed) : "empty response body";
}

const DISALLOWED_AUDIO_MIME_RE =
  /^\s*(?:text\/|application\/(?:json|xml|xhtml\+xml|javascript|html)|image\/|video\/)/i;

async function requestElevenLabsAudio(params: {
  operation: string;
  provider: string;
  baseUrl?: string;
  path: string;
  apiKey?: string;
  body: Record<string, unknown>;
  allowExtendedAudioFormats?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{
  bytesBase64: string;
  mediaType: AudioAssetMediaType;
  sampleRate: number;
  durationSec: number;
}> {
  const rawApiKey = params.apiKey?.trim() || "";
  if (params.signal?.aborted) {
    throw makeRedactedError(`${params.operation} aborted`, rawApiKey, params.signal.reason, {
      reasonCode: "timeout",
      confirmedNotExecuted: false,
    });
  }
  let baseUrl: string;
  try {
    baseUrl = normalizeAudioBaseUrl(params.baseUrl?.trim() || DEFAULT_ELEVENLABS_BASE_URL, "ElevenLabs", rawApiKey);
  } catch (error) {
    throw makePreExecutionError((error as Error).message, rawApiKey, "validation_failed");
  }
  const { apiKey, headers } = buildElevenLabsHeaders(baseUrl, rawApiKey);
  const signal = combineSignal(params.signal, params.timeoutMs ?? DEFAULT_ELEVENLABS_TIMEOUT_MS);
  const url = `${baseUrl}${params.path}?output_format=${ELEVENLABS_OUTPUT_FORMAT}`;

  let response: Response;
  try {
    response = await requestAudioHttp(new URL(url), {
      method: "POST",
      headers,
      body: JSON.stringify(params.body),
      signal,
    }, configuredAudioLoopbackOrigin(baseUrl), params.fetchImpl);
  } catch (err) {
    const isTimeout =
      (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) ||
      signal.aborted;
    const msg = err instanceof Error ? err.message : String(err);
    throw makeRedactedError(`${params.operation} request failed (${params.provider}): ${msg}`, apiKey, err, {
      reasonCode: isTimeout ? "timeout" : "network_error",
      confirmedNotExecuted: false,
    });
  }

  if ((response.status >= 300 && response.status < 400) || response.redirected) {
    cancelAudioBody(response);
    throw makeRedactedError(
      `${params.operation} refused an API redirect (HTTP ${response.status})`,
      apiKey,
      undefined,
      { reasonCode: "network_error", httpStatus: response.status, confirmedNotExecuted: false },
    );
  }
  if (!response.ok) {
    const rawText = await readBoundedAudioBody(response, { maxBytes: 64 * 1024, signal, label: params.operation })
      .then((bytes) => bytes.toString("utf8"), () => "");
    let parsed: unknown = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    const detail = extractElevenLabsErrorDetail(rawText, parsed, apiKey);
    const classified = classifyAudioHttpStatus(response.status);
    const message = redactAudioDiagnostics(
      `${params.operation} failed (${params.provider}, HTTP ${response.status}): ${detail}`,
      [apiKey],
    );
    if (classified.confirmedNotExecuted) {
      throw makePreExecutionError(message, apiKey, classified.reasonCode, response.status);
    }
    throw makeRedactedError(message, apiKey, undefined, {
      reasonCode: classified.reasonCode,
      httpStatus: response.status,
      confirmedNotExecuted: false,
    });
  }

  const contentType = (response.headers.get("content-type") ?? "").trim();
  if (contentType && DISALLOWED_AUDIO_MIME_RE.test(contentType)) {
    cancelAudioBody(response);
    throw makeRedactedError(
      `${params.operation} (${params.provider}) returned invalid binary audio payload (expected audio/*, got content-type="${contentType}")`,
      apiKey,
      undefined,
      { reasonCode: "invalid_payload", confirmedNotExecuted: false },
    );
  }

  let audioBytes: Buffer;
  try {
    audioBytes = await readBoundedAudioBody(response, { maxBytes: MAX_MEDIA_FILE_BYTES, signal, label: params.operation });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isSize = /exceeds maximum allowed limit/i.test(msg);
    const isTimeout = (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) || signal.aborted;
    throw makeRedactedError(msg, apiKey, err, {
      reasonCode: isSize ? "invalid_payload" : isTimeout ? "timeout" : "network_error",
      confirmedNotExecuted: false,
    });
  }
  if (audioBytes.byteLength === 0) {
    throw makeRedactedError(params.operation + " returned empty audio body", apiKey, undefined, {
      reasonCode: "invalid_payload",
      confirmedNotExecuted: false,
    });
  }
  const info = probeAudioAsset(audioBytes);
  const formatAllowed = info
    ? params.allowExtendedAudioFormats
      ? true
      : info.mediaType === "audio/mpeg" || info.mediaType === "audio/wav"
    : false;
  if (info && formatAllowed && Number.isFinite(info.durationSec) && info.durationSec > 0) {
    return {
      bytesBase64: audioBytes.toString("base64"),
      mediaType: info.mediaType,
      sampleRate: info.sampleRate,
      durationSec: info.durationSec,
    };
  }

  const safeContentType = contentType || "unknown";
  throw makeRedactedError(
    `${params.operation} (${params.provider}) returned invalid binary audio payload (expected MP3, WAV, Ogg, FLAC, or M4A with positive duration, got content-type="${safeContentType}")`,
    apiKey,
    undefined,
    { reasonCode: "invalid_payload", confirmedNotExecuted: false },
  );
}

/**
 * ElevenLabs Text-to-Speech adapter (`POST /text-to-speech/{voice}?output_format=mp3_44100_128`).
 */
export async function generateTtsWithElevenLabs(
  req: ElevenLabsTtsRequest,
): Promise<TtsGenerationResult> {
  const apiKey = req.apiKey?.trim() || "";
  const text = req.text?.trim() ?? "";
  if (!text) {
    throw makePreExecutionError("ElevenLabs TTS text must not be empty", apiKey, "validation_failed");
  }
  const provider = req.providerId?.trim() || "elevenlabs";
  const modelId = req.model?.trim() || DEFAULT_ELEVENLABS_TTS_MODEL;
  const voice = req.voice?.trim() || DEFAULT_ELEVENLABS_VOICE_ID;
  const languageCode = req.languageCode?.trim() || undefined;

  const body: Record<string, unknown> = {
    text,
    model_id: modelId,
    ...(languageCode ? { language_code: languageCode } : {}),
    ...(req.speed !== undefined && Number.isFinite(req.speed) && modelId === "eleven_flash_v2_5"
      ? { voice_settings: { speed: Math.max(0.7, Math.min(1.2, req.speed)) } }
      : {}),
  };

  const audio = await requestElevenLabsAudio({
    operation: "ElevenLabs TTS",
    provider,
    ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
    path: `/text-to-speech/${encodeURIComponent(voice)}`,
    ...(apiKey ? { apiKey } : {}),
    body,
    ...(req.signal ? { signal: req.signal } : {}),
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
  });

  return TtsGenerationResultSchema.parse({
    bytesBase64: audio.bytesBase64,
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactAudioDiagnostics(provider, [apiKey]),
    model: redactAudioDiagnostics(modelId, [apiKey]),
    voice: redactAudioDiagnostics(voice, [apiKey]),
    costUsd: 0,
  });
}

/**
 * ElevenLabs Sound Effects adapter (`POST /sound-generation?output_format=mp3_44100_128`).
 */
export async function generateSfxWithElevenLabs(
  req: ElevenLabsSfxRequest,
): Promise<SfxGenerationResult> {
  const apiKey = req.apiKey?.trim() || "";
  const prompt = req.prompt?.trim() ?? "";
  if (!prompt) {
    throw makePreExecutionError("ElevenLabs SFX prompt must not be empty", apiKey, "validation_failed");
  }
  if (req.durationSec !== undefined && (!Number.isFinite(req.durationSec) || req.durationSec < 0.5 || req.durationSec > 30)) {
    throw makePreExecutionError("ElevenLabs SFX durationSec must be between 0.5 and 30 seconds", apiKey, "validation_failed");
  }
  if (req.promptInfluence !== undefined && (!Number.isFinite(req.promptInfluence) || req.promptInfluence < 0 || req.promptInfluence > 1)) {
    throw makePreExecutionError("ElevenLabs SFX promptInfluence must be between 0 and 1", apiKey, "validation_failed");
  }

  const provider = req.providerId?.trim() || "elevenlabs";
  const modelId = req.model?.trim() || DEFAULT_ELEVENLABS_SFX_MODEL;

  const body: Record<string, unknown> = {
    text: prompt,
    model_id: modelId,
    ...(req.durationSec ? { duration_seconds: req.durationSec } : {}),
    ...(req.promptInfluence !== undefined ? { prompt_influence: req.promptInfluence } : {}),
    ...(req.loop ? { loop: true } : {}),
  };

  const audio = await requestElevenLabsAudio({
    operation: "ElevenLabs SFX",
    provider,
    ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
    path: "/sound-generation",
    allowExtendedAudioFormats: true,
    ...(apiKey ? { apiKey } : {}),
    body,
    ...(req.signal ? { signal: req.signal } : {}),
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
  });

  return SfxGenerationResultSchema.parse({
    bytesBase64: audio.bytesBase64,
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactAudioDiagnostics(provider, [apiKey]),
    model: redactAudioDiagnostics(modelId, [apiKey]),
    costUsd: 0,
  });
}

/**
 * ElevenLabs Music adapter (`POST /music?output_format=mp3_44100_128`).
 */
export async function generateMusicWithElevenLabs(
  req: ElevenLabsMusicRequest,
): Promise<MusicGenerationResult> {
  const apiKey = req.apiKey?.trim() || "";
  const prompt = req.prompt?.trim() ?? "";
  if (!prompt) {
    throw makePreExecutionError("ElevenLabs Music prompt must not be empty", apiKey, "validation_failed");
  }
  if (req.durationSec !== undefined && (!Number.isFinite(req.durationSec) || req.durationSec < 3 || req.durationSec > 600)) {
    throw makePreExecutionError("ElevenLabs Music durationSec must be between 3 and 600 seconds", apiKey, "validation_failed");
  }

  const provider = req.providerId?.trim() || "elevenlabs";
  const modelId = req.model?.trim() || DEFAULT_ELEVENLABS_MUSIC_MODEL;

  const body: Record<string, unknown> = {
    prompt,
    model_id: modelId,
    ...(req.instrumental !== undefined ? { force_instrumental: req.instrumental } : {}),
    ...(req.durationSec ? { music_length_ms: Math.round(req.durationSec * 1000) } : {}),
  };

  const audio = await requestElevenLabsAudio({
    operation: "ElevenLabs Music",
    provider,
    ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
    path: "/music",
    allowExtendedAudioFormats: true,
    ...(apiKey ? { apiKey } : {}),
    body,
    ...(req.signal ? { signal: req.signal } : {}),
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
  });

  return MusicGenerationResultSchema.parse({
    bytesBase64: audio.bytesBase64,
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactAudioDiagnostics(provider, [apiKey]),
    model: redactAudioDiagnostics(modelId, [apiKey]),
    costUsd: 0,
  });
}

function inferProceduralSfxPreset(prompt: string, explicit?: AudioPresetId): AudioPresetId {
  if (explicit && AUDIO_PRESETS.includes(explicit)) return explicit;
  const lower = prompt.toLowerCase();
  if (/explo|boom|blast|detonat|轰|爆炸/.test(lower)) return "explosion";
  if (/laser|shoot|zap|beam|blaster|pew|激光|射击/.test(lower)) return "laser";
  if (/coin|pickup|gem|collect|chime|bling|金币|拾取/.test(lower)) return "coin";
  if (/jump|hop|bounce|spring|leap|跳/.test(lower)) return "jump";
  if (/power|level|upgrade|heal|buff|magic|升级|强化|治疗/.test(lower)) return "powerup";
  if (/win|victory|fanfare|clear|complete|胜利|通关/.test(lower)) return "win";
  if (/hit|damage|hurt|punch|impact|slash|thud|strike|打击|受击|碰撞/.test(lower)) return "hit";
  return "click";
}

function inferProceduralMusicPreset(prompt: string, explicit?: AudioPresetId): AudioPresetId {
  if (explicit === "bgm_chiptune" || explicit === "bgm_ambient") return explicit;
  const lower = prompt.toLowerCase();
  if (/chiptune|8-?bit|retro|arcade|pixel|upbeat|nes|像素|复古|街机|欢快/.test(lower)) {
    return "bgm_chiptune";
  }
  return "bgm_ambient";
}

/**
 * Unified vendor-agnostic SFX dispatcher across ElevenLabs and built-in procedural WAV.
 */
export async function generateSfxViaProtocol(
  req: ProtocolSfxDispatchRequest,
): Promise<SfxGenerationResult> {
  switch (req.protocol) {
    case "elevenlabs-sfx":
      return generateSfxWithElevenLabs({
        ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
        ...(req.apiKey ? { apiKey: req.apiKey } : {}),
        providerId: req.providerId,
        prompt: req.prompt,
        ...(req.model ? { model: req.model } : {}),
        ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}),
        ...(req.promptInfluence !== undefined ? { promptInfluence: req.promptInfluence } : {}),
        ...(req.loop !== undefined ? { loop: req.loop } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      });

    case "fal-sfx":
      return generateSfxWithFal({
        ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
        ...(req.apiKey ? { apiKey: req.apiKey } : {}),
        providerId: req.providerId,
        prompt: req.prompt,
        ...(req.model ? { model: req.model } : {}),
        ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}),
        ...(req.promptInfluence !== undefined ? { promptInfluence: req.promptInfluence } : {}),
        ...(req.loop !== undefined ? { loop: req.loop } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.onQueueSubmitted ? { onQueueSubmitted: req.onQueueSubmitted } : {}),
      });

    case "openai-compat-sfx":
      return generateAudioWithOpenAiCompat({
        kind: "sfx",
        baseUrl: req.baseUrl ?? "",
        ...(req.apiKey ? { apiKey: req.apiKey } : {}),
        providerId: req.providerId,
        prompt: req.prompt,
        ...(req.model ? { model: req.model } : {}),
        ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}),
        ...(req.promptInfluence !== undefined ? { promptInfluence: req.promptInfluence } : {}),
        ...(req.loop !== undefined ? { loop: req.loop } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      });

    case "procedural-wav": {
      if (req.signal?.aborted) {
        throw makeRedactedError("Procedural SFX synthesis aborted", undefined, req.signal.reason);
      }
      const preset = inferProceduralSfxPreset(req.prompt ?? "", req.preset);
      const synth = synthesizeProceduralWavBuffer({
        preset,
        ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}),
        ...(req.frequencyHz !== undefined ? { frequencyHz: req.frequencyHz } : {}),
        ...(req.volume !== undefined ? { volume: req.volume } : {}),
        ...(req.seed !== undefined ? { seed: req.seed } : {}),
      });
      return SfxGenerationResultSchema.parse({
        bytesBase64: synth.wavBuffer.toString("base64"),
        mediaType: "audio/wav",
        sampleRate: synth.sampleRate,
        durationSec: synth.durationSec,
        provider: req.providerId?.trim() || "pressmake-procedural",
        model: req.model?.trim() || "procedural-sfx",
        costUsd: 0,
      });
    }

    default: {
      const exhaustive: never = req.protocol;
      throw makeRedactedError(`Unsupported SFX adapter protocol: ${String(exhaustive)}`, req.apiKey);
    }
  }
}

/**
 * Unified vendor-agnostic BGM/Music dispatcher across ElevenLabs and built-in procedural WAV.
 */
export async function generateMusicViaProtocol(
  req: ProtocolMusicDispatchRequest,
): Promise<MusicGenerationResult> {
  switch (req.protocol) {
    case "elevenlabs-music":
      return generateMusicWithElevenLabs({
        ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
        ...(req.apiKey ? { apiKey: req.apiKey } : {}),
        providerId: req.providerId,
        prompt: req.prompt,
        ...(req.model ? { model: req.model } : {}),
        ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}),
        ...(req.instrumental !== undefined ? { instrumental: req.instrumental } : {}),
        ...(req.loop !== undefined ? { loop: req.loop } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      });

    case "minimax-music":
      return generateMusicWithMiniMax({
        ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
        ...(req.apiKey ? { apiKey: req.apiKey } : {}),
        providerId: req.providerId,
        prompt: req.prompt,
        ...(req.model ? { model: req.model } : {}),
        ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}),
        ...(req.instrumental !== undefined ? { instrumental: req.instrumental } : {}),
        ...(req.loop !== undefined ? { loop: req.loop } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      });

    case "fal-music":
      return generateMusicWithFal({
        ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
        ...(req.apiKey ? { apiKey: req.apiKey } : {}),
        providerId: req.providerId,
        prompt: req.prompt,
        ...(req.model ? { model: req.model } : {}),
        ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}),
        ...(req.instrumental !== undefined ? { instrumental: req.instrumental } : {}),
        ...(req.loop !== undefined ? { loop: req.loop } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.onQueueSubmitted ? { onQueueSubmitted: req.onQueueSubmitted } : {}),
      });

    case "openai-compat-music":
      return generateAudioWithOpenAiCompat({
        kind: "music",
        baseUrl: req.baseUrl ?? "",
        ...(req.apiKey ? { apiKey: req.apiKey } : {}),
        providerId: req.providerId,
        prompt: req.prompt,
        ...(req.model ? { model: req.model } : {}),
        ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}),
        ...(req.instrumental !== undefined ? { instrumental: req.instrumental } : {}),
        ...(req.loop !== undefined ? { loop: req.loop } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      });

    case "procedural-wav": {
      if (req.signal?.aborted) {
        throw makeRedactedError("Procedural BGM synthesis aborted", undefined, req.signal.reason);
      }
      const preset = inferProceduralMusicPreset(req.prompt ?? "", req.preset);
      const synth = synthesizeProceduralWavBuffer({
        preset,
        ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}),
        ...(req.frequencyHz !== undefined ? { frequencyHz: req.frequencyHz } : {}),
        ...(req.volume !== undefined ? { volume: req.volume } : {}),
        ...(req.seed !== undefined ? { seed: req.seed } : {}),
      });
      return MusicGenerationResultSchema.parse({
        bytesBase64: synth.wavBuffer.toString("base64"),
        mediaType: "audio/wav",
        sampleRate: synth.sampleRate,
        durationSec: synth.durationSec,
        provider: req.providerId?.trim() || "pressmake-procedural",
        model: req.model?.trim() || "procedural-bgm",
        costUsd: 0,
      });
    }

    default: {
      const exhaustive: never = req.protocol;
      throw makeRedactedError(`Unsupported Music adapter protocol: ${String(exhaustive)}`, req.apiKey);
    }
  }
}

/**
 * Estimates audio bundle footprint and compression status for web game asset budgeting.
 */
export function estimateAudioBudgetSummary(
  bytes: Uint8Array,
  mediaType: AudioAssetMediaType,
  durationSec: number,
): AudioBudgetSummary {
  const byteCount = bytes.byteLength;
  const kb = Math.round((byteCount / 1024) * 10) / 10;
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  const bitrateKbps =
    safeDuration > 0 ? Math.round(((byteCount * 8) / safeDuration / 1000) * 10) / 10 : 0;

  const isHeavy =
    byteCount >= 1.5 * 1024 * 1024 ||
    (mediaType === "audio/wav" && byteCount >= 512 * 1024);
  const isWarn =
    !isHeavy &&
    (byteCount >= 512 * 1024 ||
      (mediaType === "audio/wav" && byteCount >= 192 * 1024) ||
      (bitrateKbps > 256 && byteCount >= 256 * 1024));

  if (isHeavy) {
    const recommendation =
      mediaType === "audio/wav"
        ? "Uncompressed WAV is large for web bundles; prefer MP3 (audio/mpeg at 128 kbps) or trim duration to cut size ~5-10x."
        : "Audio asset exceeds 1.5 MiB web audio budget; shorten loop duration or target 96-128 kbps for faster initial load.";
    return {
      bytes: byteCount,
      kb,
      mediaType,
      bitrateKbps,
      budgetStatus: "heavy",
      recommendation,
    };
  }

  if (isWarn) {
    const recommendation =
      mediaType === "audio/wav"
        ? "WAV is best reserved for short SFX (<2s); consider MP3 (audio/mpeg) for longer dialogue or looping BGM."
        : "Moderate audio footprint (>512 KiB); consider shorter seamless loops when targeting fast mobile loads.";
    return {
      bytes: byteCount,
      kb,
      mediaType,
      bitrateKbps,
      budgetStatus: "warn",
      recommendation,
    };
  }

  return {
    bytes: byteCount,
    kb,
    mediaType,
    bitrateKbps,
    budgetStatus: "ok",
  };
}
