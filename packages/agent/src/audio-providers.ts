import {
  AUDIO_PROVIDER_DEFAULTS,
  MusicGenerationResultSchema,
  SfxGenerationResultSchema,
  TtsGenerationResultSchema,
  type MusicGenerationResult,
  type SfxGenerationResult,
  type TtsGenerationResult,
} from "@pressmake/protocol";
import { probeAudioAsset, sha256Hex, type DecodedAudioPayload } from "@pressmake/protocol/node";
import { setTimeout as sleep } from "node:timers/promises";
import { isLoopbackBaseUrl } from "./provider-registry.js";
import {
  classifyAudioHttpStatus,
  redactAudioDiagnostics,
  tagAudioProviderError,
} from "./audio-intent-policy.js";

import {
  MAX_EXTERNAL_AUDIO_BYTES,
  MAX_AUDIO_ERROR_BODY_BYTES,
  cancelAudioBody,
  configuredAudioLoopbackOrigin,
  makeRedactedAudioError as makeRedactedError,
  makeAudioPreExecutionError as makePreExecutionError,
  normalizeAudioBaseUrl,
  readBoundedAudioBody,
  requestAudioHttp,
} from "./audio-network.js";
import {
  decodeAudioBase64,
  MAX_BASE64_AUDIO_JSON_BYTES,
  MAX_HEX_AUDIO_JSON_BYTES,
} from "./audio-payload.js";

export { MAX_EXTERNAL_AUDIO_BYTES, AudioProviderPreExecutionError } from "./audio-network.js";
export const DEFAULT_AUDIO_PROVIDER_TIMEOUT_MS = 120_000;

export const DEFAULT_MINIMAX_BASE_URL = AUDIO_PROVIDER_DEFAULTS.minimax.baseUrl;
export const DEFAULT_MINIMAX_MUSIC_MODEL = AUDIO_PROVIDER_DEFAULTS.minimax.musicModel;
export const DEFAULT_MINIMAX_TTS_MODEL = AUDIO_PROVIDER_DEFAULTS.minimax.speechModel;
export const DEFAULT_MINIMAX_VOICE_ID = AUDIO_PROVIDER_DEFAULTS.minimax.voice;

export const DEFAULT_FAL_BASE_URL = AUDIO_PROVIDER_DEFAULTS.fal.baseUrl;
export const DEFAULT_FAL_SFX_MODEL = AUDIO_PROVIDER_DEFAULTS.fal.model;
export const DEFAULT_FAL_MUSIC_MODEL = AUDIO_PROVIDER_DEFAULTS.fal.model;

export const DEFAULT_OPENAI_COMPAT_SFX_MODEL = "sfx-1";
export const DEFAULT_OPENAI_COMPAT_MUSIC_MODEL = "music-1";

const MAX_AUDIO_REDIRECTS = 3;
const MAX_FAL_POLLS = 60;
const FAL_POLL_INTERVAL_MS = 1_000;
const AUDIO_ACCEPT = "audio/mpeg, audio/wav, audio/ogg, audio/flac, audio/mp4, application/json";
const FAL_MODEL_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

export interface MiniMaxMusicRequest {
  baseUrl?: string;
  apiKey?: string;
  providerId?: string;
  prompt: string;
  lyrics?: string;
  model?: string;
  durationSec?: number;
  instrumental?: boolean;
  loop?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface MiniMaxTtsRequest {
  baseUrl?: string;
  apiKey?: string;
  providerId?: string;
  text: string;
  voice?: string;
  stylePrompt?: string;
  model?: string;
  speed?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

type ObserveFalSubmission = (receipt: { requestId: string; endpointFingerprint: string }) => void;

export class FalAudioJobFailedError extends Error {}

export interface FalSfxRequest {
  onQueueSubmitted?: ObserveFalSubmission;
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

export interface FalMusicRequest {
  onQueueSubmitted?: ObserveFalSubmission;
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

export interface OpenAiCompatAudioRequest {
  kind: "sfx" | "music";
  baseUrl: string;
  apiKey?: string;
  providerId?: string;
  prompt: string;
  model?: string;
  durationSec?: number;
  promptInfluence?: number;
  instrumental?: boolean;
  loop?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = Number.isFinite(timeoutMs)
    ? Math.max(1, Math.min(DEFAULT_AUDIO_PROVIDER_TIMEOUT_MS, Math.trunc(timeoutMs)))
    : DEFAULT_AUDIO_PROVIDER_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function inspectAudioPayload(bytes: Buffer, operation: string, apiKey?: string): DecodedAudioPayload {
  if (bytes.byteLength === 0) {
    throw tagAudioProviderError(
      makeRedactedError(operation + " returned empty audio payload", apiKey),
      { reasonCode: "invalid_payload", confirmedNotExecuted: false },
    );
  }
  if (bytes.byteLength > MAX_EXTERNAL_AUDIO_BYTES) {
    throw tagAudioProviderError(
      makeRedactedError(operation + " audio payload exceeds maximum allowed limit", apiKey),
      { reasonCode: "invalid_payload", confirmedNotExecuted: false },
    );
  }
  const audio = probeAudioAsset(bytes);
  if (audio && Number.isFinite(audio.durationSec) && audio.durationSec > 0) return audio;
  throw tagAudioProviderError(
    makeRedactedError(
      operation + " returned invalid audio payload (expected MP3, WAV, Ogg, FLAC, or M4A with positive duration)",
      apiKey,
    ),
    { reasonCode: "invalid_payload", confirmedNotExecuted: false },
  );
}

function tryDecodeHexAudioBuffer(raw: string, operation: string, apiKey?: string): Buffer | null {
  const hex = raw.replace(/^0x/i, "").replace(/\s+/g, "");
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  if (hex.length > MAX_EXTERNAL_AUDIO_BYTES * 2) {
    throw makeRedactedError(operation + " hex audio payload exceeds the 32 MiB limit", apiKey);
  }
  return Buffer.from(hex, "hex");
}

async function downloadBoundedAudio(params: {
  rawUrl: string;
  operation: string;
  fetchOverride?: typeof fetch;
  signal: AbortSignal;
  apiKey?: string;
  providerBaseUrl?: string;
}): Promise<DecodedAudioPayload> {
  const { rawUrl, operation, fetchOverride, signal, apiKey, providerBaseUrl } = params;
  let loopbackOrigin = configuredAudioLoopbackOrigin(providerBaseUrl ?? "");
  let currentUrl: URL;
  try {
    if (rawUrl.length > 16 * 1024) throw new Error("Audio URL is too long");
    currentUrl = new URL(rawUrl);
  } catch {
    throw makeRedactedError(operation + " received an invalid audio download URL", apiKey);
  }
  let response: Response;

  for (let redirects = 0; ; redirects++) {
    try {
      // Provider credentials are intentionally absent on artifact requests.
      response = await requestAudioHttp(currentUrl, { method: "GET", signal }, loopbackOrigin, fetchOverride);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw makeRedactedError(operation + " failed to download audio: " + msg, apiKey, err);
    }
    if (response.redirected) {
      cancelAudioBody(response);
      throw makeRedactedError(`${operation} refused an unvalidated audio download redirect`, apiKey);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      cancelAudioBody(response);
      if (redirects >= MAX_AUDIO_REDIRECTS || !location) {
        throw makeRedactedError(
          `${operation} audio download redirect limit exceeded or Location missing`,
          apiKey,
        );
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw makeRedactedError(`${operation} audio download redirect has an invalid Location`, apiKey);
      }
      if (nextUrl.origin !== loopbackOrigin) loopbackOrigin = undefined;
      currentUrl = nextUrl;
      continue;
    }
    break;
  }

  if (!response.ok) {
    cancelAudioBody(response);
    throw makeRedactedError(
      `${operation} failed to download generated audio (HTTP ${response.status})`,
      apiKey,
    );
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (/^\s*(?:text\/|application\/(?:xhtml\+xml|json|xml|javascript)|image\/|video\/)/i.test(contentType)) {
    cancelAudioBody(response);
    throw tagAudioProviderError(
      makeRedactedError(
        `${operation} download URL returned non-audio content-type "${contentType.trim()}"`,
        apiKey,
      ),
      { reasonCode: "invalid_payload", confirmedNotExecuted: false },
    );
  }

  let bytes: Buffer;
  try {
    bytes = await readBoundedAudioBody(response, {
      maxBytes: MAX_EXTERNAL_AUDIO_BYTES, signal, label: operation + " downloaded audio",
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isSize = /exceeds maximum allowed limit/i.test(msg);
    const isTimeout = (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) || signal.aborted;
    throw tagAudioProviderError(makeRedactedError(msg, apiKey, err), {
      reasonCode: isSize ? "invalid_payload" : isTimeout ? "timeout" : "network_error",
      confirmedNotExecuted: false,
    });
  }
  return inspectAudioPayload(bytes, operation, apiKey);
}

function extractErrorDetail(rawBody: string, parsed: unknown, apiKey?: string): string {
  const secrets = apiKey ? [apiKey] : [];
  const safe = (text: string) => redactAudioDiagnostics(text.trim(), secrets).slice(0, 400);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    const baseResp = rec.base_resp;
    if (baseResp && typeof baseResp === "object" && !Array.isArray(baseResp)) {
      const statusMsg = (baseResp as Record<string, unknown>).status_msg;
      if (typeof statusMsg === "string" && statusMsg.trim()) return safe(statusMsg);
    }
    const detail = rec.detail;
    if (typeof detail === "string" && detail.trim()) return safe(detail);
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
    if (typeof errObj === "string" && errObj.trim()) return safe(errObj);
    if (typeof rec.message === "string" && rec.message.trim()) return safe(rec.message);
  }
  const trimmed = rawBody.trim();
  return trimmed ? safe(trimmed) : "empty response body";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isUrlLikeString(value: string): boolean {
  const trimmed = value.trim();
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^data:/i.test(trimmed);
}

async function resolveAudioFromStringOrUrl(params: {
  raw: string;
  allowHex: boolean;
  operation: string;
  baseUrl: string;
  apiKey?: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<DecodedAudioPayload> {
  const { raw, allowHex, operation, baseUrl, apiKey, signal, fetchImpl } = params;
  const trimmed = raw.trim();
  if (isUrlLikeString(trimmed)) {
    return downloadBoundedAudio({
      rawUrl: trimmed,
      operation,
      ...(fetchImpl ? { fetchOverride: fetchImpl } : {}),
      signal,
      ...(apiKey ? { apiKey } : {}),
      providerBaseUrl: baseUrl,
    });
  }
  const hexBytes = allowHex ? tryDecodeHexAudioBuffer(trimmed, operation, apiKey) : null;
  const hexAudio = hexBytes ? probeAudioAsset(hexBytes) : undefined;
  if (hexAudio) return hexAudio;
  return inspectAudioPayload(decodeAudioBase64(trimmed, operation, apiKey), operation, apiKey);
}

async function requestAudioProvider(params: {
  operation: string;
  provider: string;
  url: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
  inputRejectionConfirmed?: boolean;
  loopbackOrigin?: string | undefined;
  apiKey?: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<Response> {
  let response: Response;
  try {
    response = await requestAudioHttp(new URL(params.url), {
      method: params.body ? "POST" : "GET",
      headers: params.headers,
      ...(params.body ? { body: JSON.stringify(params.body) } : {}),
      signal: params.signal,
    }, params.loopbackOrigin, params.fetchImpl);
  } catch (err) {
    const isTimeout =
      (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) ||
      params.signal.aborted;
    const msg = err instanceof Error ? err.message : String(err);
    throw tagAudioProviderError(
      makeRedactedError(`${params.operation} request failed (${params.provider}): ${msg}`, params.apiKey, err),
      { reasonCode: isTimeout ? "timeout" : "network_error", confirmedNotExecuted: false },
    );
  }

  if ((response.status >= 300 && response.status < 400) || response.redirected) {
    cancelAudioBody(response);
    throw tagAudioProviderError(
      makeRedactedError(
        `${params.operation} refused an API redirect (HTTP ${response.status})`,
        params.apiKey,
      ),
      { reasonCode: "network_error", httpStatus: response.status, confirmedNotExecuted: false },
    );
  }

  if (!response.ok) {
    const rawText = await readBoundedAudioBody(response, {
      maxBytes: MAX_AUDIO_ERROR_BODY_BYTES, signal: params.signal, label: params.operation,
    }).then((bytes) => bytes.toString("utf8"), () => "");
    let parsed: unknown = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    const detail = extractErrorDetail(rawText, parsed, params.apiKey);
    const classified = classifyAudioHttpStatus(response.status);
    const message = redactAudioDiagnostics(
      `${params.operation} failed (${params.provider}, HTTP ${response.status}): ${detail}`,
      params.apiKey ? [params.apiKey] : [],
    );
    const isPreExec = Boolean(
      params.body && (
        [401, 402, 403, 429].includes(response.status) ||
        (params.inputRejectionConfirmed && [400, 422].includes(response.status))
      ),
    );
    if (isPreExec) {
      throw tagAudioProviderError(makePreExecutionError(message, params.apiKey), {
        reasonCode: classified.reasonCode,
        httpStatus: response.status,
        confirmedNotExecuted: true,
      });
    }
    throw tagAudioProviderError(makeRedactedError(message, params.apiKey), {
      reasonCode: classified.reasonCode,
      httpStatus: response.status,
      confirmedNotExecuted: false,
    });
  }

  return response;
}

function isMiniMaxPreExecutionCode(statusCode: number): boolean {
  // MiniMax documented pre-execution codes: 1004 auth failed, 1008 insufficient balance,
  // 2013 invalid params, 2049 invalid api key.
  return statusCode === 1004 || statusCode === 1008 || statusCode === 2013 || statusCode === 2049;
}

async function readAudioEnvelope(
  response: Response,
  operation: string,
  signal: AbortSignal,
  apiKey?: string,
  maxBytes = MAX_EXTERNAL_AUDIO_BYTES,
  maxJsonBytes = MAX_BASE64_AUDIO_JSON_BYTES,
): Promise<{ audio: DecodedAudioPayload } | { json: Record<string, unknown> }> {
  const contentType = response.headers.get("content-type") ?? "";
  if (/^\s*(?:text\/|application\/(?:xhtml\+xml|xml|javascript)|image\/|video\/)/i.test(contentType)) {
    cancelAudioBody(response);
    throw tagAudioProviderError(
      makeRedactedError(operation + " returned unexpected HTML or non-audio response", apiKey),
      { reasonCode: "invalid_payload", confirmedNotExecuted: false },
    );
  }
  const raw = await readBoundedAudioBody(response, {
    maxBytes, maxJsonBytes: /^audio\//i.test(contentType.trim()) ? maxBytes : maxJsonBytes, signal, label: operation,
  });
  if (raw.byteLength === 0) {
    throw tagAudioProviderError(
      makeRedactedError(operation + " returned empty response body", apiKey),
      { reasonCode: "invalid_payload", confirmedNotExecuted: false },
    );
  }
  const audio = probeAudioAsset(raw);
  if (audio) {
    if (!(audio.durationSec > 0)) {
      throw tagAudioProviderError(
        makeRedactedError(operation + " returned zero duration audio payload", apiKey),
        { reasonCode: "invalid_payload", confirmedNotExecuted: false },
      );
    }
    return { audio };
  }
  let json: Record<string, unknown> | null = null;
  try {
    json = asRecord(JSON.parse(raw.toString("utf8")));
  } catch {
    // Gateways may omit Content-Type or return a generic binary type for valid audio.
  }
  if (!json) {
    throw tagAudioProviderError(
      makeRedactedError(operation + " returned invalid audio or JSON payload", apiKey),
      { reasonCode: "invalid_payload", confirmedNotExecuted: false },
    );
  }
  return { json };
}

async function decodeMiniMaxResponse(params: {
  response: Response;
  operation: string;
  provider: string;
  baseUrl: string;
  apiKey?: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<DecodedAudioPayload> {
  const { response, operation, provider, baseUrl, apiKey, signal, fetchImpl } = params;
  const envelope = await readAudioEnvelope(response, operation, signal, apiKey, MAX_EXTERNAL_AUDIO_BYTES, MAX_HEX_AUDIO_JSON_BYTES);
  if ("audio" in envelope) return envelope.audio;
  const root = envelope.json;

  const baseResp = asRecord(root.base_resp);
  const statusCode = baseResp?.status_code;
  if (statusCode !== undefined && typeof statusCode !== "number" &&
      !(typeof statusCode === "string" && /^\d+$/.test(statusCode))) {
    throw makeRedactedError(operation + " returned an invalid status code", apiKey);
  }
  if (statusCode !== undefined && Number(statusCode) !== 0) {
    const statusMsg = nonEmptyString(baseResp?.status_msg)
      ? extractErrorDetail("", root, apiKey) : `status_code=${statusCode}`;
    const msg = `${operation} failed (${provider}, code ${statusCode}): ${statusMsg}`;
    if (isMiniMaxPreExecutionCode(Number(statusCode))) {
      throw makePreExecutionError(msg, apiKey);
    }
    throw makeRedactedError(msg, apiKey);
  }

  const data = asRecord(root.data);
  const audioFile = asRecord(root.audio_file) ?? asRecord(data?.audio_file);
  const candidate =
    nonEmptyString(data?.audio) ??
    nonEmptyString(data?.audio_url) ??
    nonEmptyString(data?.url) ??
    nonEmptyString(audioFile?.url) ??
    nonEmptyString(data?.audio_file) ??
    nonEmptyString(root.audio_file) ??
    nonEmptyString(data?.audio_base64) ??
    nonEmptyString(root.audio_base64) ??
    nonEmptyString(root.audio) ??
    nonEmptyString(root.audio_url) ??
    nonEmptyString(root.url);

  if (!candidate) {
    throw makeRedactedError(
      `${operation} (${provider}) response did not include audio hex, base64, or download URL`,
      apiKey,
    );
  }

  const decoded = await resolveAudioFromStringOrUrl({
    raw: candidate,
    allowHex: true,
    operation,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    signal,
    ...(fetchImpl ? { fetchImpl } : {}),
  });

  const extra = asRecord(root.extra_info);
  const extraRate = typeof extra?.audio_sample_rate === "number" && extra.audio_sample_rate > 0
    ? Math.round(extra.audio_sample_rate)
    : undefined;
  const extraDurationMs =
    typeof extra?.music_duration === "number" && extra.music_duration > 0
      ? extra.music_duration
      : typeof extra?.audio_length === "number" && extra.audio_length > 0
        ? extra.audio_length
        : undefined;

  const durationSec = decoded.durationSec > 0 ? decoded.durationSec : extraDurationMs ? extraDurationMs / 1000 : 0;
  if (!(durationSec > 0)) {
    throw tagAudioProviderError(
      makeRedactedError(`${operation} (${provider}) returned zero duration audio`, apiKey),
      { reasonCode: "invalid_payload", confirmedNotExecuted: false },
    );
  }
  return {
    ...decoded,
    sampleRate: decoded.sampleRate || extraRate || 44100,
    durationSec,
  };
}

/**
 * MiniMax Music adapter (`POST <baseUrl>/music_generation`).
 * Supports hex-encoded audio, base64 audio, SSRF-checked audio URLs, or direct MP3/WAV streams.
 */
export async function generateMusicWithMiniMax(
  req: MiniMaxMusicRequest,
): Promise<MusicGenerationResult> {
  const apiKey = req.apiKey?.trim() || "";
  if (req.signal?.aborted) {
    throw makeRedactedError("MiniMax Music aborted", apiKey, req.signal.reason);
  }
  const prompt = req.prompt?.trim() ?? "";
  if (!prompt) {
    throw makePreExecutionError("MiniMax Music prompt must not be empty", apiKey);
  }
  if (
    req.durationSec !== undefined &&
    (!Number.isFinite(req.durationSec) || req.durationSec < 3 || req.durationSec > 600)
  ) {
    throw makePreExecutionError("MiniMax Music durationSec must be between 3 and 600 seconds", apiKey);
  }

  const baseUrl = normalizeAudioBaseUrl(
    req.baseUrl?.trim() || DEFAULT_MINIMAX_BASE_URL,
    "MiniMax",
    apiKey,
  );
  if (!apiKey && !isLoopbackBaseUrl(baseUrl)) {
    throw makePreExecutionError("MiniMax API key is required for non-loopback endpoints", apiKey);
  }

  const provider = req.providerId?.trim() || "minimax";
  const model = req.model?.trim() || DEFAULT_MINIMAX_MUSIC_MODEL;
  const lyrics = req.lyrics?.trim();
  const supportsInstrumental = /^music-(?:3\.0|2\.6)(?:-free)?$/.test(model);
  const instrumental = req.instrumental ?? !lyrics;
  // MiniMax exposes no exact duration or loop setting on this endpoint.
  const musicPrompt = [
    prompt,
    ...(req.durationSec !== undefined ? [`Target length: ${req.durationSec} seconds.`] : []),
    ...(req.loop ? ["Make the start and end join in a seamless loop."] : []),
  ].join(" ").slice(0, 2000);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: AUDIO_ACCEPT,
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
  const body: Record<string, unknown> = {
    model,
    prompt: musicPrompt,
    ...(supportsInstrumental
      ? instrumental
        ? { is_instrumental: true }
        : lyrics ? { lyrics } : { lyrics_optimizer: true }
      : { lyrics: lyrics || (instrumental ? "[Instrumental]" : prompt) }),
    output_format: "url",
    audio_setting: {
      sample_rate: 44100,
      bitrate: 128000,
      format: "mp3",
    },
  };

  const signal = combineSignal(req.signal, req.timeoutMs ?? DEFAULT_AUDIO_PROVIDER_TIMEOUT_MS);
  const response = await requestAudioProvider({
    operation: "MiniMax Music",
    provider,
    url: `${baseUrl}/music_generation`,
    inputRejectionConfirmed: baseUrl === DEFAULT_MINIMAX_BASE_URL,
    headers,
    loopbackOrigin: configuredAudioLoopbackOrigin(baseUrl),
    body,
    ...(apiKey ? { apiKey } : {}),
    signal,
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
  });

  const audio = await decodeMiniMaxResponse({
    response,
    operation: "MiniMax Music",
    provider,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    signal,
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
  });

  return MusicGenerationResultSchema.parse({
    bytesBase64: audio.bytes.toString("base64"),
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactAudioDiagnostics(provider, apiKey ? [apiKey] : []),
    model: redactAudioDiagnostics(model, apiKey ? [apiKey] : []),
    costUsd: 0,
  });
}

/**
 * MiniMax Text-to-Speech adapter (`POST <baseUrl>/t2a_v2`).
 * Supports hex-encoded audio, base64 audio, SSRF-checked audio URLs, or direct MP3/WAV streams.
 */
export async function generateTtsWithMiniMax(
  req: MiniMaxTtsRequest,
): Promise<TtsGenerationResult> {
  const apiKey = req.apiKey?.trim() || "";
  if (req.signal?.aborted) {
    throw makeRedactedError("MiniMax TTS aborted", apiKey, req.signal.reason);
  }
  const text = req.text?.trim() ?? "";
  if (!text) {
    throw makePreExecutionError("MiniMax TTS text must not be empty", apiKey);
  }
  if (text.length > 4000) {
    throw makePreExecutionError("MiniMax TTS text exceeds maximum length of 4000 characters", apiKey);
  }

  const baseUrl = normalizeAudioBaseUrl(
    req.baseUrl?.trim() || DEFAULT_MINIMAX_BASE_URL,
    "MiniMax",
    apiKey,
  );
  if (!apiKey && !isLoopbackBaseUrl(baseUrl)) {
    throw makePreExecutionError("MiniMax API key is required for non-loopback endpoints", apiKey);
  }

  const provider = req.providerId?.trim() || "minimax";
  const model = req.model?.trim() || DEFAULT_MINIMAX_TTS_MODEL;
  const voice = req.voice?.trim() || DEFAULT_MINIMAX_VOICE_ID;
  const speed =
    req.speed !== undefined && Number.isFinite(req.speed)
      ? Math.max(0.5, Math.min(2.0, req.speed))
      : 1;

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: AUDIO_ACCEPT,
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
  const body: Record<string, unknown> = {
    model,
    text,
    stream: false,
    output_format: "hex",
    voice_setting: {
      voice_id: voice,
      speed,
      vol: 1,
      pitch: 0,
    },
    audio_setting: {
      sample_rate: 32000,
      bitrate: 128000,
      format: "mp3",
      channel: 1,
    },
  };

  const signal = combineSignal(req.signal, req.timeoutMs ?? DEFAULT_AUDIO_PROVIDER_TIMEOUT_MS);
  const response = await requestAudioProvider({
    operation: "MiniMax TTS",
    provider,
    url: `${baseUrl}/t2a_v2`,
    inputRejectionConfirmed: baseUrl === DEFAULT_MINIMAX_BASE_URL,
    headers,
    loopbackOrigin: configuredAudioLoopbackOrigin(baseUrl),
    body,
    ...(apiKey ? { apiKey } : {}),
    signal,
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
  });

  const audio = await decodeMiniMaxResponse({
    response,
    operation: "MiniMax TTS",
    provider,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    signal,
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
  });

  if (audio.mediaType !== "audio/wav" && audio.mediaType !== "audio/mpeg") {
    throw makeRedactedError("MiniMax TTS must return MP3 or WAV", apiKey);
  }

  return TtsGenerationResultSchema.parse({
    bytesBase64: audio.bytes.toString("base64"),
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactAudioDiagnostics(provider, apiKey ? [apiKey] : []),
    model: redactAudioDiagnostics(model, apiKey ? [apiKey] : []),
    voice: redactAudioDiagnostics(voice, apiKey ? [apiKey] : []),
    costUsd: 0,
  });
}

function normalizeFalModelPath(rawModel: string, apiKey?: string): string {
  const cleaned = rawModel.trim().replace(/^\/+|\/+$/g, "");
  if (!FAL_MODEL_PATH_RE.test(cleaned) || cleaned.split("/").some((segment) => segment === "." || segment === "..")) {
    throw makePreExecutionError(
      "fal.ai model ID must be a valid model path (for example fal-ai/stable-audio-25/text-to-audio)",
      apiKey,
    );
  }
  return /^fal-ai\/cassetteai\/(?:sound-effects-generator|music-generator)$/i.test(cleaned)
    ? cleaned.slice("fal-ai/".length)
    : cleaned;
}

async function executeFalAudioRequest(params: {
  operation: string;
  provider: string;
  baseUrl?: string;
  apiKey?: string;
  model: string;
  body: Record<string, unknown>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onQueueSubmitted?: ObserveFalSubmission;
}): Promise<DecodedAudioPayload> {
  const apiKey = params.apiKey?.trim() || "";
  if (params.signal?.aborted) {
    throw makeRedactedError(`${params.operation} aborted`, apiKey, params.signal.reason);
  }
  const baseUrl = normalizeAudioBaseUrl(
    params.baseUrl?.trim() || DEFAULT_FAL_BASE_URL,
    "fal.ai",
    apiKey,
  );
  if (!apiKey && !isLoopbackBaseUrl(baseUrl)) {
    throw makePreExecutionError("fal.ai API key is required for non-loopback endpoints", apiKey);
  }
  const modelPath = normalizeFalModelPath(params.model, apiKey);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: AUDIO_ACCEPT,
    ...(apiKey ? { authorization: `Key ${apiKey}` } : {}),
  };

  const signal = combineSignal(params.signal, params.timeoutMs ?? DEFAULT_AUDIO_PROVIDER_TIMEOUT_MS);
  const response = await requestAudioProvider({
    operation: params.operation,
    provider: params.provider,
    url: `${baseUrl}/${modelPath}`,
    inputRejectionConfirmed: baseUrl === DEFAULT_FAL_BASE_URL,
    headers,
    loopbackOrigin: configuredAudioLoopbackOrigin(baseUrl),
    body: params.body,
    ...(apiKey ? { apiKey } : {}),
    signal,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
  });

  const { operation, provider, fetchImpl, onQueueSubmitted } = params;
  const envelope = await readAudioEnvelope(response, operation, signal, apiKey);
  if ("audio" in envelope) return envelope.audio;
  let root = envelope.json;
  if (isFalQueueResponse(root) || response.status === 202) {
    const requestId = nonEmptyString(root.request_id) ?? "";
    const receipt = falQueueRoutes(baseUrl, modelPath, requestId);
    if (receipt && (baseUrl === DEFAULT_FAL_BASE_URL || baseUrl === "https://fal.run")) {
      root = {
        ...root,
        status: nonEmptyString(root.status) ?? "IN_QUEUE",
        status_url: nonEmptyString(root.status_url) ?? receipt.statusUrl,
        response_url: nonEmptyString(root.response_url) ?? receipt.resultUrl,
      };
    }
    if (onQueueSubmitted && receipt && root.status_url === receipt.statusUrl && root.response_url === receipt.resultUrl &&
        (!apiKey || requestId !== apiKey)) {
      onQueueSubmitted({ requestId, endpointFingerprint: receipt.endpointFingerprint });
    }
  }
  return collectFalAudio(root, { operation, provider, baseUrl, signal, apiKey, fetchImpl });
}

function falQueueRoutes(baseUrl: string, modelPath: string, requestId: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)) return undefined;
  const [owner, app] = modelPath.split("/");
  if (!owner || !app) return undefined;
  const queueUrl = baseUrl === "https://fal.run" ? "https://queue.fal.run" : baseUrl;
  const endpoint = queueUrl + "/" + owner + "/" + app;
  const resultUrl = endpoint + "/requests/" + requestId;
  return {
    resultUrl,
    statusUrl: resultUrl + "/status",
    endpointFingerprint: sha256Hex(Buffer.from(endpoint)),
  };
}

async function collectFalAudio(root: Record<string, unknown>, params: {
  operation: string;
  provider: string;
  baseUrl: string;
  signal: AbortSignal;
  apiKey: string;
  fetchImpl: typeof fetch | undefined;
}): Promise<DecodedAudioPayload> {
  const { operation, provider, baseUrl, signal, apiKey, fetchImpl } = params;
  if (isFalQueueResponse(root)) {
    const origin = new URL(baseUrl).origin;
    const loopbackOrigin = configuredAudioLoopbackOrigin(baseUrl);
    const readQueueUrl = (raw: string): string => {
      let url: URL;
      try {
        if (raw.length > 16 * 1024) throw new Error("Queue URL is too long");
        url = new URL(raw, baseUrl + "/");
      } catch {
        throw makeRedactedError("fal.ai returned an invalid queue URL", apiKey);
      }
      const officialQueue = origin === "https://fal.run" && url.origin === "https://queue.fal.run";
      if (url.origin !== origin && !officialQueue) {
        throw makeRedactedError("fal.ai queue URL must use the configured provider origin", apiKey);
      }
      return url.href;
    };
    const getQueue = (url: string) => requestAudioProvider({
      operation, provider, url: readQueueUrl(url), headers: { accept: AUDIO_ACCEPT, ...(apiKey ? { authorization: "Key " + apiKey } : {}) },
      loopbackOrigin, signal, ...(apiKey ? { apiKey } : {}), ...(fetchImpl ? { fetchImpl } : {}),
    });
    let statusUrl = nonEmptyString(root.status_url);
    let resultUrl = nonEmptyString(root.response_url);
    for (let polls = 0; ; polls++) {
      const state = nonEmptyString(root.status)?.toUpperCase();
      if (state === "FAILED" || state === "CANCELLED" || state === "ERROR" || root.error || root.error_type) {
        throw new FalAudioJobFailedError(operation + " queue job failed: " + extractErrorDetail("", root, apiKey));
      }
      if (state === "COMPLETED") {
        if (extractFalAudioCandidate(root)) break;
        if (!resultUrl) throw makeRedactedError(operation + " queue response did not include a result URL", apiKey);
        const result = await readAudioEnvelope(await getQueue(resultUrl), operation, signal, apiKey);
        if ("audio" in result) return result.audio;
        root = result.json;
        break;
      }
      if (state !== "IN_QUEUE" && state !== "IN_PROGRESS") {
        throw makeRedactedError(operation + " returned an unsupported queue state", apiKey);
      }
      if (!statusUrl) throw makeRedactedError(operation + " queue response did not include a status URL", apiKey);
      if (polls >= MAX_FAL_POLLS) throw makeRedactedError(operation + " exceeded the queue polling limit", apiKey);
      if (polls > 0) {
        try {
          await sleep(FAL_POLL_INTERVAL_MS, undefined, { signal });
        } catch (error) {
          throw makeRedactedError(operation + " queue polling aborted or timed out", apiKey, error);
        }
      }
      const status = await readAudioEnvelope(
        await getQueue(statusUrl), operation, signal, apiKey, MAX_AUDIO_ERROR_BODY_BYTES, MAX_AUDIO_ERROR_BODY_BYTES,
      );
      if ("audio" in status) throw makeRedactedError(operation + " returned invalid queue status", apiKey);
      root = status.json;
      statusUrl = nonEmptyString(root.status_url) ?? statusUrl;
      resultUrl = nonEmptyString(root.response_url) ?? resultUrl;
    }
  }

  const candidate = extractFalAudioCandidate(root);
  if (!candidate || root.error || root.error_type) {
    throw makeRedactedError(operation + " response did not include generated audio", apiKey);
  }
  return resolveAudioFromStringOrUrl({
    raw: candidate, allowHex: false, operation, baseUrl, signal,
    ...(apiKey ? { apiKey } : {}), ...(fetchImpl ? { fetchImpl } : {}),
  });
}

function isFalQueueResponse(root: Record<string, unknown>): boolean {
  const status = nonEmptyString(root.status)?.toUpperCase();
  return Boolean(root.status_url || root.response_url ||
    (status && ["IN_QUEUE", "IN_PROGRESS", "COMPLETED", "FAILED", "CANCELLED", "ERROR"].includes(status)));
}

function extractFalAudioCandidate(root: Record<string, unknown>): string | undefined {
  for (const record of [root, asRecord(root.output), asRecord(root.data)]) {
    if (!record) continue;
    const candidate =
      nonEmptyString(record.audio) ??
      nonEmptyString(record.audio_file) ??
      extractOpenAiCompatAudioCandidate(record);
    if (candidate) return candidate;
  }
  return undefined;
}

function buildFalAudioBody(
  model: string,
  prompt: string,
  durationSec: number,
): Record<string, unknown> {
  const duration = Math.round(durationSec);
  return model.toLowerCase().startsWith("cassetteai/")
    ? { prompt, duration }
    : { prompt, seconds_total: duration };
}

/**
 * fal.ai Sound Effects adapter (`POST https://fal.run/<model>`).
 */
export async function generateSfxWithFal(req: FalSfxRequest): Promise<SfxGenerationResult> {
  const apiKey = req.apiKey?.trim() || "";
  const prompt = req.prompt?.trim() ?? "";
  if (!prompt) {
    throw makePreExecutionError("fal.ai SFX prompt must not be empty", apiKey);
  }
  if (
    req.durationSec !== undefined &&
    (!Number.isFinite(req.durationSec) || req.durationSec < 0.5 || req.durationSec > 30)
  ) {
    throw makePreExecutionError("fal.ai SFX durationSec must be between 0.5 and 30 seconds", apiKey);
  }
  const provider = req.providerId?.trim() || "fal";
  const model = req.model?.trim() || DEFAULT_FAL_SFX_MODEL;

  const audio = await executeFalAudioRequest({
    operation: "fal.ai SFX",
    provider,
    ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    model,
    body: buildFalAudioBody(model, req.loop ? prompt + ". Make a seamless loop." : prompt, req.durationSec ?? 2),
    ...(req.signal ? { signal: req.signal } : {}),
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    ...(req.onQueueSubmitted ? { onQueueSubmitted: req.onQueueSubmitted } : {}),
  });

  return SfxGenerationResultSchema.parse({
    bytesBase64: audio.bytes.toString("base64"),
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactAudioDiagnostics(provider, apiKey ? [apiKey] : []),
    model: redactAudioDiagnostics(model, apiKey ? [apiKey] : []),
    costUsd: 0,
  });
}

/**
 * fal.ai Music adapter (`POST https://fal.run/<model>`).
 */
export async function generateMusicWithFal(req: FalMusicRequest): Promise<MusicGenerationResult> {
  const apiKey = req.apiKey?.trim() || "";
  const prompt = req.prompt?.trim() ?? "";
  if (!prompt) {
    throw makePreExecutionError("fal.ai Music prompt must not be empty", apiKey);
  }
  if (
    req.durationSec !== undefined &&
    (!Number.isFinite(req.durationSec) || req.durationSec < 3 || req.durationSec > 600)
  ) {
    throw makePreExecutionError("fal.ai Music durationSec must be between 3 and 600 seconds", apiKey);
  }
  const provider = req.providerId?.trim() || "fal";
  const model = req.model?.trim() || DEFAULT_FAL_MUSIC_MODEL;

  const audio = await executeFalAudioRequest({
    operation: "fal.ai Music",
    provider,
    ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    model,
    body: buildFalAudioBody(
      model,
      [prompt, ...(req.instrumental ? ["Instrumental only."] : []), ...(req.loop ? ["Make a seamless loop."] : [])].join(" "),
      req.durationSec ?? 30,
    ),
    ...(req.signal ? { signal: req.signal } : {}),
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    ...(req.onQueueSubmitted ? { onQueueSubmitted: req.onQueueSubmitted } : {}),
  });

  return MusicGenerationResultSchema.parse({
    bytesBase64: audio.bytes.toString("base64"),
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactAudioDiagnostics(provider, apiKey ? [apiKey] : []),
    model: redactAudioDiagnostics(model, apiKey ? [apiKey] : []),
    costUsd: 0,
  });
}

/** Collect a persisted fal.ai queue receipt using only authenticated GET requests. */
export async function resumeFalAudioQueue(req: {
  requestId: string;
  endpointFingerprint: string;
  providerId: string;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<SfxGenerationResult> {
  const apiKey = req.apiKey?.trim() || "";
  const baseUrl = normalizeAudioBaseUrl(req.baseUrl?.trim() || DEFAULT_FAL_BASE_URL, "fal.ai", apiKey);
  if (!apiKey && !isLoopbackBaseUrl(baseUrl)) throw new Error("fal.ai API key is required to collect audio");
  const routes = falQueueRoutes(baseUrl, normalizeFalModelPath(req.model, apiKey), req.requestId);
  if (!routes || routes.endpointFingerprint !== req.endpointFingerprint) {
    throw new Error("Restore the original fal.ai provider endpoint to collect this audio job");
  }
  const audio = await collectFalAudio({
    status: "IN_QUEUE", status_url: routes.statusUrl, response_url: routes.resultUrl,
  }, {
    operation: "fal.ai audio collection",
    provider: req.providerId,
    baseUrl,
    signal: combineSignal(req.signal, DEFAULT_AUDIO_PROVIDER_TIMEOUT_MS),
    apiKey,
    fetchImpl: req.fetchImpl,
  });
  return SfxGenerationResultSchema.parse({
    bytesBase64: audio.bytes.toString("base64"),
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactAudioDiagnostics(req.providerId, [apiKey]),
    model: redactAudioDiagnostics(req.model, [apiKey]),
    costUsd: 0,
  });
}

function extractOpenAiCompatAudioCandidate(parsed: unknown): string | undefined {
  const root = asRecord(parsed);
  if (!root) return undefined;

  const direct =
    nonEmptyString(root.audio_base64) ??
    nonEmptyString(root.b64_json) ??
    nonEmptyString(root.url) ??
    nonEmptyString(root.audio_url);
  if (direct) return direct;

  if (typeof root.data === "string" && root.data.trim()) {
    return root.data.trim();
  }
  const dataObj = asRecord(root.data);
  if (dataObj) {
    const fromDataObj =
      nonEmptyString(dataObj.audio_base64) ??
      nonEmptyString(dataObj.b64_json) ??
      nonEmptyString(dataObj.audio) ??
      nonEmptyString(dataObj.url) ??
      nonEmptyString(dataObj.audio_url);
    if (fromDataObj) return fromDataObj;
  }
  if (Array.isArray(root.data)) {
    for (const item of root.data) {
      if (typeof item === "string" && item.trim()) return item.trim();
      const rec = asRecord(item);
      if (!rec) continue;
      const fromItem =
        nonEmptyString(rec.audio_base64) ??
        nonEmptyString(rec.b64_json) ??
        nonEmptyString(rec.audio) ??
        nonEmptyString(rec.url) ??
        nonEmptyString(rec.audio_url);
      if (fromItem) return fromItem;
    }
  }
  const audioFile = asRecord(root.audio_file);
  const audioObj = asRecord(root.audio);
  return (
    nonEmptyString(audioFile?.url) ??
    nonEmptyString(audioFile?.base64) ??
    nonEmptyString(audioObj?.url) ??
    nonEmptyString(audioObj?.base64)
  );
}

/**
 * Generic OpenAI-compatible audio gateway adapter.
 * Calls `POST <baseUrl>/audio/sound-effects` (for sfx) or `POST <baseUrl>/audio/music` (for music)
 * with Bearer auth, accepting either direct binary `audio/*` streams (MP3/WAV) or JSON
 * `{ audio_base64 | data | url }` with full SSRF and 32 MiB protections.
 */
export async function generateAudioWithOpenAiCompat(
  req: OpenAiCompatAudioRequest & { kind: "sfx" },
): Promise<SfxGenerationResult>;
export async function generateAudioWithOpenAiCompat(
  req: OpenAiCompatAudioRequest & { kind: "music" },
): Promise<MusicGenerationResult>;
export async function generateAudioWithOpenAiCompat(
  req: OpenAiCompatAudioRequest,
): Promise<SfxGenerationResult | MusicGenerationResult>;
export async function generateAudioWithOpenAiCompat(
  req: OpenAiCompatAudioRequest,
): Promise<SfxGenerationResult | MusicGenerationResult> {
  const apiKey = req.apiKey?.trim() || "";
  const operation = req.kind === "sfx" ? "OpenAI-compat SFX" : "OpenAI-compat Music";
  if (req.signal?.aborted) {
    throw makeRedactedError(`${operation} aborted`, apiKey, req.signal.reason);
  }
  const prompt = req.prompt?.trim() ?? "";
  if (!prompt) {
    throw makePreExecutionError(`${operation} prompt must not be empty`, apiKey);
  }
  if (req.kind === "sfx") {
    if (
      req.durationSec !== undefined &&
      (!Number.isFinite(req.durationSec) || req.durationSec < 0.5 || req.durationSec > 30)
    ) {
      throw makePreExecutionError(`${operation} durationSec must be between 0.5 and 30 seconds`, apiKey);
    }
    if (
      req.promptInfluence !== undefined &&
      (!Number.isFinite(req.promptInfluence) || req.promptInfluence < 0 || req.promptInfluence > 1)
    ) {
      throw makePreExecutionError(`${operation} promptInfluence must be between 0 and 1`, apiKey);
    }
  } else if (
    req.durationSec !== undefined &&
    (!Number.isFinite(req.durationSec) || req.durationSec < 3 || req.durationSec > 600)
  ) {
    throw makePreExecutionError(`${operation} durationSec must be between 3 and 600 seconds`, apiKey);
  }

  if (!req.baseUrl?.trim()) {
    throw makePreExecutionError(`${operation} requires a configured baseUrl`, apiKey);
  }
  const baseUrl = normalizeAudioBaseUrl(req.baseUrl, operation, apiKey);
  if (!apiKey && !isLoopbackBaseUrl(baseUrl)) {
    throw makePreExecutionError(`${operation} API key is required for non-loopback endpoints`, apiKey);
  }

  const provider = req.providerId?.trim() || "custom-audio";
  const model =
    req.model?.trim() ||
    (req.kind === "sfx" ? DEFAULT_OPENAI_COMPAT_SFX_MODEL : DEFAULT_OPENAI_COMPAT_MUSIC_MODEL);
  const endpoint = req.kind === "sfx" ? "/audio/sound-effects" : "/audio/music";

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: AUDIO_ACCEPT,
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
  const body: Record<string, unknown> = {
    model,
    prompt,
    response_format: "mp3",
    ...(req.durationSec !== undefined ? { duration_seconds: req.durationSec } : {}),
    ...(req.kind === "sfx" && req.promptInfluence !== undefined
      ? { prompt_influence: req.promptInfluence }
      : {}),
    ...(req.kind === "music" && req.instrumental !== undefined
      ? { instrumental: req.instrumental }
      : {}),
    ...(req.loop !== undefined ? { loop: req.loop } : {}),
  };

  const signal = combineSignal(req.signal, req.timeoutMs ?? DEFAULT_AUDIO_PROVIDER_TIMEOUT_MS);
  const response = await requestAudioProvider({
    operation,
    provider,
    url: `${baseUrl}${endpoint}`,
    headers,
    loopbackOrigin: configuredAudioLoopbackOrigin(baseUrl),
    body,
    ...(apiKey ? { apiKey } : {}),
    signal,
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
  });

  const envelope = await readAudioEnvelope(response, operation, signal, apiKey);
  let audio: DecodedAudioPayload;
  if ("audio" in envelope) {
    audio = envelope.audio;
  } else {
    const candidate = extractOpenAiCompatAudioCandidate(envelope.json);
    if (!candidate || envelope.json.error) {
      throw makeRedactedError(operation + " JSON response did not contain generated audio_base64, data, or url", apiKey);
    }
    audio = await resolveAudioFromStringOrUrl({
      raw: candidate, allowHex: false, operation, baseUrl, signal,
      ...(apiKey ? { apiKey } : {}), ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
    });
  }

  const payload = {
    bytesBase64: audio.bytes.toString("base64"),
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactAudioDiagnostics(provider, apiKey ? [apiKey] : []),
    model: redactAudioDiagnostics(model, apiKey ? [apiKey] : []),
    costUsd: 0,
  };
  return req.kind === "sfx"
    ? SfxGenerationResultSchema.parse(payload)
    : MusicGenerationResultSchema.parse(payload);
}
