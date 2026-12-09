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
  parseRetryAfterHeaderMs,
  redactAudioDiagnostics,
  resolveAudioResponseMime,
  sanitizeProviderRequestId,
  tagAudioProviderError,
  type AudioIntentReasonCode,
  type AudioProviderErrorCategory,
  type AudioProviderErrorCode,
} from "./audio-intent-policy.js";
import {
  generateAudioWithOpenAiCompat,
  generateMusicWithFal,
  generateMusicWithMiniMax,
  generateSfxWithFal,
  type FalSfxRequest,
} from "./audio-providers.js";

import {
  cancelAudioBody,
  configuredAudioLoopbackOrigin,
  isAudioPreConnectError,
  isAudioRequestTimeout,
  normalizeAudioBaseUrl,
  readBoundedAudioBody,
  requestAudioHttp,
} from "./audio-network.js";
import { builtinProviderApiHosts } from "./provider-dns.js";
import { probeAudioAsset } from "@pressmake/protocol/node";

export const DEFAULT_ELEVENLABS_BASE_URL = "https://api.elevenlabs.io/v1";
export const DEFAULT_ELEVENLABS_TTS_MODEL = "eleven_flash_v2_5";
export const DEFAULT_ELEVENLABS_SFX_MODEL = "eleven_text_to_sound_v3";
export const DEFAULT_ELEVENLABS_MUSIC_MODEL = "music_v2_5";
export const DEFAULT_ELEVENLABS_VOICE_ID = "JBFqnCBsd6RMkjVDRZzb";

const ELEVENLABS_OUTPUT_FORMAT = "mp3_44100_128";
const DEFAULT_ELEVENLABS_TIMEOUT_MS = 120_000;
export const MAX_ELEVENLABS_ERROR_BODY_BYTES = 8 * 1024;
export const DEFAULT_ELEVENLABS_ERROR_READ_TIMEOUT_MS = 3_000;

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
  errorReadTimeoutMs?: number;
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
  errorReadTimeoutMs?: number;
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
  errorReadTimeoutMs?: number;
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

interface ElevenLabsErrorMeta {
  reasonCode?: AudioIntentReasonCode;
  httpStatus?: number;
  confirmedNotExecuted?: boolean;
  providerErrorCode?: AudioProviderErrorCode;
  providerErrorCategory?: AudioProviderErrorCategory;
  safeProviderReason?: string;
  providerRequestId?: string;
  retryAfterMs?: number;
}

function makeRedactedError(
  message: string,
  apiKey?: string,
  cause?: unknown,
  meta?: ElevenLabsErrorMeta,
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
      ...(meta.providerErrorCode ? { providerErrorCode: meta.providerErrorCode } : {}),
      ...(meta.providerErrorCategory ? { providerErrorCategory: meta.providerErrorCategory } : {}),
      ...(meta.safeProviderReason ? { safeProviderReason: meta.safeProviderReason } : {}),
      ...(meta.providerRequestId ? { providerRequestId: meta.providerRequestId } : {}),
      ...(meta.retryAfterMs !== undefined ? { retryAfterMs: meta.retryAfterMs } : {}),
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
  providerErrorCode?: AudioProviderErrorCode;
  providerErrorCategory?: AudioProviderErrorCategory;
  safeProviderReason?: string;
  providerRequestId?: string;
  retryAfterMs?: number;
}

function makePreExecutionError(
  message: string,
  apiKey: string | undefined,
  reasonCode: AudioIntentReasonCode,
  httpStatus?: number,
  extra?: Omit<ElevenLabsErrorMeta, "reasonCode" | "httpStatus" | "confirmedNotExecuted">,
): ElevenLabsPreExecutionError {
  const err = new ElevenLabsPreExecutionError(redactAudioDiagnostics(message, apiKey ? [apiKey] : []));
  err.audioReasonCode = reasonCode;
  if (httpStatus !== undefined) err.httpStatus = httpStatus;
  if (extra?.providerErrorCode) err.providerErrorCode = extra.providerErrorCode;
  if (extra?.providerErrorCategory) err.providerErrorCategory = extra.providerErrorCategory;
  if (extra?.safeProviderReason) err.safeProviderReason = extra.safeProviderReason;
  if (extra?.providerRequestId) err.providerRequestId = extra.providerRequestId;
  if (extra?.retryAfterMs !== undefined) err.retryAfterMs = extra.retryAfterMs;
  return err;
}

export interface ParsedElevenLabsErrorResponse {
  readonly httpStatus: number;
  readonly reasonCode: AudioIntentReasonCode;
  readonly confirmedNotExecuted: boolean;
  readonly providerErrorCode?: AudioProviderErrorCode;
  readonly providerErrorCategory: AudioProviderErrorCategory;
  readonly safeProviderReason?: string;
  readonly providerRequestId?: string;
  readonly retryAfterMs?: number;
  readonly message: string;
}

interface KnownElevenLabsCodeSpec {
  readonly code: AudioProviderErrorCode;
  readonly category: AudioProviderErrorCategory;
  readonly reasonCode: AudioIntentReasonCode;
  readonly confirmedNotExecuted: boolean;
  readonly safeReason: string;
}

const KNOWN_ELEVENLABS_CODES: Readonly<Record<string, KnownElevenLabsCodeSpec>> = {
  subscription_required: {
    code: "subscription_required",
    category: "auth_or_plan",
    reasonCode: "auth_failed",
    confirmedNotExecuted: true,
    safeReason: "subscription upgrade required for this feature",
  },
  paid_plan_required: {
    code: "subscription_required",
    category: "auth_or_plan",
    reasonCode: "auth_failed",
    confirmedNotExecuted: true,
    safeReason: "subscription upgrade required for this feature",
  },
  "only_for_creator+": {
    code: "subscription_required",
    category: "auth_or_plan",
    reasonCode: "auth_failed",
    confirmedNotExecuted: true,
    safeReason: "subscription upgrade required for this feature",
  },
  feature_not_available: {
    code: "feature_not_available",
    category: "auth_or_plan",
    reasonCode: "capability_unsupported",
    confirmedNotExecuted: true,
    safeReason: "feature is not available on this plan",
  },
  feature_unavailable: {
    code: "feature_not_available",
    category: "auth_or_plan",
    reasonCode: "capability_unsupported",
    confirmedNotExecuted: true,
    safeReason: "feature is not available on this plan",
  },
  model_access_denied: {
    code: "model_access_denied",
    category: "model_unavailable",
    reasonCode: "model_invalid",
    confirmedNotExecuted: true,
    safeReason: "requested model is not available for this account",
  },
  model_not_available: {
    code: "model_access_denied",
    category: "model_unavailable",
    reasonCode: "model_invalid",
    confirmedNotExecuted: true,
    safeReason: "requested model is not available for this account",
  },
  insufficient_credits: {
    code: "insufficient_credits",
    category: "credits_or_quota",
    reasonCode: "quota_or_rate_limited",
    confirmedNotExecuted: true,
    safeReason: "insufficient credits",
  },
  out_of_credits: {
    code: "insufficient_credits",
    category: "credits_or_quota",
    reasonCode: "quota_or_rate_limited",
    confirmedNotExecuted: true,
    safeReason: "insufficient credits",
  },
  credit_limit_exceeded: {
    code: "insufficient_credits",
    category: "credits_or_quota",
    reasonCode: "quota_or_rate_limited",
    confirmedNotExecuted: true,
    safeReason: "insufficient credits",
  },
  quota_exceeded: {
    code: "quota_exceeded",
    category: "credits_or_quota",
    reasonCode: "quota_or_rate_limited",
    confirmedNotExecuted: true,
    safeReason: "account quota exceeded",
  },
  character_limit_exceeded: {
    code: "quota_exceeded",
    category: "credits_or_quota",
    reasonCode: "quota_or_rate_limited",
    confirmedNotExecuted: true,
    safeReason: "account quota exceeded",
  },
  rate_limit_exceeded: {
    code: "rate_limit_exceeded",
    category: "rate_or_concurrency",
    reasonCode: "quota_or_rate_limited",
    confirmedNotExecuted: true,
    safeReason: "rate limit exceeded",
  },
  too_many_requests: {
    code: "rate_limit_exceeded",
    category: "rate_or_concurrency",
    reasonCode: "quota_or_rate_limited",
    confirmedNotExecuted: true,
    safeReason: "rate limit exceeded",
  },
  concurrent_limit_exceeded: {
    code: "concurrent_limit_exceeded",
    category: "rate_or_concurrency",
    reasonCode: "quota_or_rate_limited",
    confirmedNotExecuted: true,
    safeReason: "concurrent request limit exceeded",
  },
  too_many_concurrent_requests: {
    code: "concurrent_limit_exceeded",
    category: "rate_or_concurrency",
    reasonCode: "quota_or_rate_limited",
    confirmedNotExecuted: true,
    safeReason: "concurrent request limit exceeded",
  },
  system_busy: {
    code: "concurrent_limit_exceeded",
    category: "rate_or_concurrency",
    reasonCode: "quota_or_rate_limited",
    confirmedNotExecuted: true,
    safeReason: "concurrent request limit exceeded",
  },
};

function readStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractElevenLabsErrorFields(bodyText: string, truncated: boolean): {
  code?: string;
  status?: string;
  type?: string;
  requestId?: string;
} {
  const trimmed = bodyText.trim();
  if (!trimmed || trimmed.startsWith("<")) return {};

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const root = parsed as Record<string, unknown>;
    const detail = root.detail;
    const errObj = root.error;
    let source: Record<string, unknown> = root;
    if (detail && typeof detail === "object" && !Array.isArray(detail)) {
      source = detail as Record<string, unknown>;
    } else if (errObj && typeof errObj === "object" && !Array.isArray(errObj)) {
      source = errObj as Record<string, unknown>;
    }
    const code = readStringField(source, "code") ?? readStringField(root, "code");
    const status = readStringField(source, "status") ?? readStringField(root, "status");
    const type = readStringField(source, "type") ?? readStringField(root, "type");
    const requestId =
      readStringField(source, "request_id") ??
      readStringField(source, "requestId") ??
      readStringField(root, "request_id") ??
      readStringField(root, "requestId");
    return {
      ...(code ? { code } : {}),
      ...(status ? { status } : {}),
      ...(type ? { type } : {}),
      ...(requestId ? { requestId } : {}),
    };
  } catch {
    // If an oversized JSON response was truncated at 8 KiB before its closing brace,
    // recover only strictly allowlisted machine fields without ever echoing raw text.
    if (!truncated || !trimmed.startsWith("{")) return {};
    const extractJsonField = (field: string): string | undefined => {
      const match = new RegExp(`"${field}"\\s*:\\s*"([A-Za-z0-9._:+-]{2,96})"`).exec(trimmed);
      return match?.[1];
    };
    const code = extractJsonField("code");
    const status = extractJsonField("status");
    const type = extractJsonField("type");
    const requestId = extractJsonField("request_id") ?? extractJsonField("requestId");
    return {
      ...(code ? { code } : {}),
      ...(status ? { status } : {}),
      ...(type ? { type } : {}),
      ...(requestId ? { requestId } : {}),
    };
  }
}

function defaultCategoryForHttpStatus(status: number): AudioProviderErrorCategory {
  if (status === 401 || status === 403) return "auth_or_plan";
  if (status === 402) return "payment_unknown";
  if (status === 429) return "rate_or_concurrency";
  if (status === 400 || status === 422) return "validation";
  return "server_or_network_unknown";
}

/**
 * Parses a bounded ElevenLabs HTTP error response (current `detail.type/code/message` and
 * legacy `detail.status/message`) into strictly sanitized, allowlisted diagnostic fields.
 * Never echoes raw provider prose, API keys, accounts, local paths, or HTML.
 */
export function parseElevenLabsErrorResponse(params: {
  operation: string;
  status: number;
  bodyText: string;
  headers?: Headers;
  apiKey?: string;
  truncated?: boolean;
}): ParsedElevenLabsErrorResponse {
  const secrets = params.apiKey ? [params.apiKey] : [];
  const fields = extractElevenLabsErrorFields(params.bodyText, Boolean(params.truncated));
  const rawRequestId =
    params.headers?.get("request-id") ??
    params.headers?.get("x-request-id") ??
    params.headers?.get("elevenlabs-request-id") ??
    fields.requestId;
  const providerRequestId = sanitizeProviderRequestId(rawRequestId, secrets);
  const retryAfterMs = parseRetryAfterHeaderMs(params.headers?.get("retry-after"));

  const normalizedCandidates = [fields.code, fields.status, fields.type]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .map((v) => v.toLowerCase());
  let matched: KnownElevenLabsCodeSpec | undefined;
  for (const candidate of normalizedCandidates) {
    if (Object.hasOwn(KNOWN_ELEVENLABS_CODES, candidate)) {
      matched = KNOWN_ELEVENLABS_CODES[candidate];
      break;
    }
  }
  if (!matched && params.status === 429 && fields.type?.toLowerCase() === "rate_limit_error") {
    matched = KNOWN_ELEVENLABS_CODES.rate_limit_exceeded;
  }

  const reqSuffix = providerRequestId ? `, request-id: ${providerRequestId}` : "";
  if (matched) {
    const confirmedNotExecuted = params.status >= 500 ? false : matched.confirmedNotExecuted;
    return {
      httpStatus: params.status,
      reasonCode: matched.reasonCode,
      confirmedNotExecuted,
      providerErrorCode: matched.code,
      providerErrorCategory: matched.category,
      safeProviderReason: matched.safeReason,
      ...(providerRequestId ? { providerRequestId } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      message: `${params.operation}: ${matched.safeReason} [${matched.code}] (HTTP ${params.status}${reqSuffix})`,
    };
  }

  const classified = classifyAudioHttpStatus(params.status);
  const category = defaultCategoryForHttpStatus(params.status);
  if (params.status === 402) {
    const safeReason = "payment or entitlement rejected (provider reason unspecified)";
    return {
      httpStatus: params.status,
      reasonCode: classified.reasonCode,
      confirmedNotExecuted: classified.confirmedNotExecuted,
      providerErrorCategory: "payment_unknown",
      safeProviderReason: safeReason,
      ...(providerRequestId ? { providerRequestId } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      message: `${params.operation}: ${safeReason} (HTTP 402${reqSuffix})`,
    };
  }

  const labelWithReq = providerRequestId
    ? classified.label.replace(/\)$/, `${reqSuffix})`)
    : classified.label;
  return {
    httpStatus: params.status,
    reasonCode: classified.reasonCode,
    confirmedNotExecuted: classified.confirmedNotExecuted,
    providerErrorCategory: category,
    ...(providerRequestId ? { providerRequestId } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    message: `${params.operation}: ${labelWithReq}`,
  };
}

/**
 * Reads at most `maxBytes` (default 8 KiB) from an error response stream under the shared
 * caller signal and a bounded read timeout, cancelling any unread tail immediately.
 */
async function readBoundedElevenLabsErrorBody(
  response: Response,
  options: { maxBytes: number; signal: AbortSignal; readTimeoutMs: number },
): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const readSignal = combineSignal(options.signal, Math.max(25, options.readTimeoutMs));
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  readSignal.addEventListener("abort", onAbort, { once: true });

  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  let streamDone = false;
  try {
    while (!readSignal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        streamDone = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      const remaining = options.maxBytes - total;
      if (value.byteLength >= remaining) {
        chunks.push(value.byteLength === remaining ? value : value.subarray(0, remaining));
        total += remaining;
        if (value.byteLength > remaining) {
          truncated = true;
          await reader.cancel().catch(() => {});
          streamDone = true;
          break;
        }
        // Exactly reached cap: peek-free stop and cancel any remaining unread tail.
        truncated = true;
        await reader.cancel().catch(() => {});
        streamDone = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // Error-body read timeouts, heartbeats, or broken error streams must never mask HTTP status.
  } finally {
    readSignal.removeEventListener("abort", onAbort);
    if (!streamDone) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore already-released reader locks.
    }
  }

  if (total === 0) return { text: "", truncated };
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(combined),
    truncated,
  };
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
  errorReadTimeoutMs?: number;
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
    }, {
      loopbackOrigin: configuredAudioLoopbackOrigin(baseUrl),
      fetchImpl: params.fetchImpl,
      allowedFakeIpHosts: builtinProviderApiHosts("elevenlabs", params.provider),
    });
  } catch (err) {
    const isTimeout = isAudioRequestTimeout(signal, err);
    if (!isTimeout && isAudioPreConnectError(err)) {
      throw makePreExecutionError(
        `${params.operation} request failed before sending`,
        apiKey,
        "network_error",
      );
    }
    throw makeRedactedError(`${params.operation} request ${isTimeout ? "timed out" : "failed"}`, apiKey, err, {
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
    const readTimeoutMs = Math.min(
      params.errorReadTimeoutMs ?? DEFAULT_ELEVENLABS_ERROR_READ_TIMEOUT_MS,
      params.timeoutMs ?? DEFAULT_ELEVENLABS_TIMEOUT_MS,
    );
    const { text: errorBodyText, truncated } = await readBoundedElevenLabsErrorBody(response, {
      maxBytes: MAX_ELEVENLABS_ERROR_BODY_BYTES,
      signal,
      readTimeoutMs,
    });
    if (params.signal?.aborted) {
      throw makeRedactedError(`${params.operation} aborted`, apiKey, params.signal.reason, {
        reasonCode: "timeout",
        httpStatus: response.status,
        confirmedNotExecuted: response.status >= 400 && response.status < 500 && response.status !== 408,
      });
    }
    const parsed = parseElevenLabsErrorResponse({
      operation: params.operation,
      status: response.status,
      bodyText: errorBodyText,
      headers: response.headers,
      apiKey,
      truncated,
    });
    const extraMeta = {
      ...(parsed.providerErrorCode ? { providerErrorCode: parsed.providerErrorCode } : {}),
      providerErrorCategory: parsed.providerErrorCategory,
      ...(parsed.safeProviderReason ? { safeProviderReason: parsed.safeProviderReason } : {}),
      ...(parsed.providerRequestId ? { providerRequestId: parsed.providerRequestId } : {}),
      ...(parsed.retryAfterMs !== undefined ? { retryAfterMs: parsed.retryAfterMs } : {}),
    };
    if (parsed.confirmedNotExecuted) {
      throw makePreExecutionError(parsed.message, apiKey, parsed.reasonCode, response.status, extraMeta);
    }
    throw makeRedactedError(parsed.message, apiKey, undefined, {
      reasonCode: parsed.reasonCode,
      httpStatus: response.status,
      confirmedNotExecuted: false,
      ...extraMeta,
    });
  }

  const mime = resolveAudioResponseMime(response.headers.get("content-type"));
  if (!mime || mime === "json") {
    cancelAudioBody(response);
    throw makeRedactedError(
      `${params.operation} returned invalid binary audio payload (non-audio content-type)`,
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
  if (info && formatAllowed && (mime === "unspecified" || mime === info.mediaType) && Number.isFinite(info.durationSec) && info.durationSec > 0) {
    return {
      bytesBase64: audioBytes.toString("base64"),
      mediaType: info.mediaType,
      sampleRate: info.sampleRate,
      durationSec: info.durationSec,
    };
  }

  throw makeRedactedError(
    `${params.operation} returned invalid binary audio payload (expected MP3, WAV, Ogg, FLAC, or M4A with matching MIME and positive duration)`,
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
    ...(req.errorReadTimeoutMs !== undefined ? { errorReadTimeoutMs: req.errorReadTimeoutMs } : {}),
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
    ...(req.errorReadTimeoutMs !== undefined ? { errorReadTimeoutMs: req.errorReadTimeoutMs } : {}),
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
    ...(req.errorReadTimeoutMs !== undefined ? { errorReadTimeoutMs: req.errorReadTimeoutMs } : {}),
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
