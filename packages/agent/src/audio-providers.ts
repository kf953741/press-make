import dns from "node:dns";
import { get as httpGet } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import {
  MusicGenerationResultSchema,
  SfxGenerationResultSchema,
  TtsGenerationResultSchema,
  type MusicGenerationResult,
  type SfxGenerationResult,
  type TtsGenerationResult,
} from "@pressmake/protocol";
import { isLoopbackBaseUrl } from "./provider-registry.js";
import { redactMediaProviderText } from "./media-network.js";

export const MAX_EXTERNAL_AUDIO_BYTES = 32 * 1024 * 1024; // 32 MiB hard cap
export const DEFAULT_AUDIO_PROVIDER_TIMEOUT_MS = 120_000;

export const DEFAULT_MINIMAX_BASE_URL = "https://api.minimaxi.chat/v1";
export const DEFAULT_MINIMAX_MUSIC_MODEL = "music-2.0";
export const DEFAULT_MINIMAX_TTS_MODEL = "speech-02-hd";
export const DEFAULT_MINIMAX_VOICE_ID = "male-qn-qingse";

export const DEFAULT_FAL_BASE_URL = "https://fal.run";
export const DEFAULT_FAL_SFX_MODEL = "fal-ai/stable-audio-25/text-to-audio";
export const DEFAULT_FAL_MUSIC_MODEL = "fal-ai/stable-audio-25/text-to-audio";

export const DEFAULT_OPENAI_COMPAT_SFX_MODEL = "sfx-1";
export const DEFAULT_OPENAI_COMPAT_MUSIC_MODEL = "music-1";

const MAX_AUDIO_REDIRECTS = 3;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const FAL_MODEL_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/**
 * Thrown when an external audio call failed strictly before remote execution/billing
 * (invalid input, invalid URL, missing key, or HTTP 400/401/403/422 / provider pre-check error).
 */
export class AudioProviderPreExecutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AudioProviderPreExecutionError";
  }
}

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

export interface FalSfxRequest {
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

interface DecodedAudioPayload {
  bytes: Buffer;
  mediaType: "audio/wav" | "audio/mpeg";
  sampleRate: number;
  durationSec: number;
}

function makeRedactedError(message: string, apiKey?: string, cause?: unknown): Error {
  const safeMsg = redactMediaProviderText(message, apiKey ? [apiKey] : []);
  const err = new Error(safeMsg);
  if (cause instanceof Error && cause.name === "AbortError") {
    err.name = "AbortError";
  }
  return err;
}

function makePreExecutionError(message: string, apiKey?: string): AudioProviderPreExecutionError {
  return new AudioProviderPreExecutionError(redactMediaProviderText(message, apiKey ? [apiKey] : []));
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

const AUDIO_NON_PUBLIC_V4 = new BlockList();
const AUDIO_LOOPBACK_V4 = new BlockList();
AUDIO_LOOPBACK_V4.addSubnet("127.0.0.0", 8, "ipv4");
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  AUDIO_NON_PUBLIC_V4.addSubnet(address, prefix, "ipv4");
}

const AUDIO_GLOBAL_V6 = new BlockList();
AUDIO_GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
const AUDIO_SPECIAL_V6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  AUDIO_SPECIAL_V6.addSubnet(address, prefix, "ipv6");
}

function isPublicAudioAddress(address: string, family: number): boolean {
  if (family === 4) return !AUDIO_NON_PUBLIC_V4.check(address, "ipv4");
  return family === 6 && AUDIO_GLOBAL_V6.check(address, "ipv6") && !AUDIO_SPECIAL_V6.check(address, "ipv6");
}

function normalizeAudioBaseUrl(rawUrl: string, label: string, apiKey?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw makePreExecutionError(`${label} base URL is invalid`, apiKey);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw makePreExecutionError(
      `${label} base URL must use HTTPS or loopback HTTP and contain no credentials, query or fragment`,
      apiKey,
    );
  }
  const loopback = isLoopbackBaseUrl(parsed.href);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw makePreExecutionError(
      `${label} base URL must use HTTPS or loopback HTTP and contain no credentials, query or fragment`,
      apiKey,
    );
  }
  if (!loopback) {
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
    const family = isIP(hostname);
    if (family !== 0 && !isPublicAudioAddress(hostname, family)) {
      throw makePreExecutionError(`${label} base URL must not target a private or link-local IP address`, apiKey);
    }
  }
  return parsed.href.replace(/\/+$/, "");
}

function assertSafeAudioDownloadUrl(rawUrl: string, loopbackOrigin?: string, apiKey?: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw makeRedactedError("Audio provider returned an invalid audio download URL", apiKey);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw makeRedactedError(`Unsupported audio download protocol "${parsed.protocol}"`, apiKey);
  }
  if (parsed.username || parsed.password) {
    throw makeRedactedError("Audio download URL must not contain embedded credentials", apiKey);
  }
  if (isLoopbackBaseUrl(parsed.href)) {
    if (!loopbackOrigin || parsed.origin !== loopbackOrigin) {
      throw makeRedactedError("Audio download can only use the configured loopback origin", apiKey);
    }
    return parsed;
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  const family = isIP(hostname);
  if (
    parsed.protocol !== "https:" ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    (family !== 0 && !isPublicAudioAddress(hostname, family))
  ) {
    throw makeRedactedError("Audio download URL must use a public HTTPS address", apiKey);
  }
  return parsed;
}

function requestAudioDownload(url: URL, signal: AbortSignal, loopback: boolean): Promise<Response> {
  const get = url.protocol === "https:" ? https.get : httpGet;
  return new Promise((resolve, reject) => {
    const request = get(
      url,
      {
        agent: false,
        signal,
        headers: { "Accept-Encoding": "identity" },
        lookup: (hostname, options, callback) => {
          dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
            if (err) return callback(err, "", 0);
            const allowed = addresses.filter(({ address, family }) =>
              loopback
                ? (family === 4 && AUDIO_LOOPBACK_V4.check(address, "ipv4")) || address === "::1"
                : isPublicAudioAddress(address, family),
            );
            const first = allowed[0];
            if (!first) {
              return callback(new Error("Audio download host did not resolve to an allowed address"), "", 0);
            }
            if (options.all) callback(null, allowed);
            else callback(null, first.address, first.family);
          });
        },
      },
      (incoming) => {
        try {
          const status = incoming.statusCode ?? 502;
          const headers = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
          }
          const body =
            status === 204 || status === 205 || status === 304
              ? null
              : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);
          if (!body) incoming.resume();
          resolve(new Response(body, { status, headers }));
        } catch (err) {
          incoming.destroy();
          reject(err);
        }
      },
    );
    request.once("error", reject);
    request.once("close", () =>
      reject(new Error("Audio download connection closed before receiving a response")),
    );
  });
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  apiKey?: string,
  label = "Audio payload",
): Promise<Buffer> {
  const lenHeader = response.headers.get("content-length");
  if (lenHeader) {
    const parsedLen = Number.parseInt(lenHeader, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw makeRedactedError(
        `${label} size (${parsedLen}B) exceeds maximum allowed limit (${maxBytes}B)`,
        apiKey,
      );
    }
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw makeRedactedError(`${label} exceeds maximum allowed limit (${maxBytes}B)`, apiKey);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const arr = await response.arrayBuffer();
  if (arr.byteLength > maxBytes) {
    throw makeRedactedError(
      `${label} size (${arr.byteLength}B) exceeds maximum allowed limit (${maxBytes}B)`,
      apiKey,
    );
  }
  return Buffer.from(arr);
}

function isWavBufferLocal(buf: Buffer): boolean {
  return (
    buf.byteLength >= 44 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE"
  );
}

function inspectWavBufferLocal(
  buf: Buffer,
  fallbackRate = 44100,
): { sampleRate: number; durationSec: number } {
  let sampleRate = fallbackRate;
  let channels = 1;
  let bitsPerSample = 16;
  let byteRate = 0;
  let dataSize: number | null = null;

  let offset = 12;
  while (offset + 8 <= buf.byteLength) {
    const chunkId = buf.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = Math.min(buf.byteLength, bodyStart + chunkSize);

    if (chunkId === "fmt " && bodyEnd - bodyStart >= 16) {
      channels = buf.readUInt16LE(bodyStart + 2) || 1;
      sampleRate = buf.readUInt32LE(bodyStart + 4) || fallbackRate;
      byteRate = buf.readUInt32LE(bodyStart + 8) || 0;
      bitsPerSample = buf.readUInt16LE(bodyStart + 14) || 16;
    } else if (chunkId === "data") {
      dataSize = Math.min(chunkSize, Math.max(0, buf.byteLength - bodyStart));
    }

    if (chunkSize === 0 && chunkId === "\x00\x00\x00\x00") break;
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  const effectiveBytesPerSec = Math.max(
    1,
    byteRate || sampleRate * channels * Math.max(1, bitsPerSample / 8),
  );
  const actualDataBytes = dataSize ?? Math.max(0, buf.byteLength - 44);
  return {
    sampleRate,
    durationSec: actualDataBytes / effectiveBytesPerSec,
  };
}

function isValidMpegFrameHeaderAt(buf: Buffer, offset: number): boolean {
  if (offset < 0 || offset + 4 > buf.byteLength) return false;
  const b0 = buf[offset]!;
  const b1 = buf[offset + 1]!;
  const b2 = buf[offset + 2]!;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return false;
  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const srIdx = (b2 >> 2) & 0x03;
  return versionBits !== 1 && layerBits !== 0 && bitrateIdx !== 0x0f && srIdx !== 0x03;
}

function findMp3FrameOffset(buf: Buffer): number {
  let offset = 0;
  if (buf.byteLength >= 10 && buf.subarray(0, 3).toString("ascii") === "ID3") {
    const b6 = buf[6]!;
    const b7 = buf[7]!;
    const b8 = buf[8]!;
    const b9 = buf[9]!;
    if (b6 < 0x80 && b7 < 0x80 && b8 < 0x80 && b9 < 0x80) {
      const tagSize = (b6 << 21) | (b7 << 14) | (b8 << 7) | b9;
      const hasFooter = buf[3] === 4 && (buf[5]! & 0x10) !== 0;
      offset = 10 + tagSize + (hasFooter ? 10 : 0);
    }
  }
  const scanLimit = Math.min(buf.byteLength - 4, offset + 4096);
  for (let i = offset; i <= scanLimit; i++) {
    if (isValidMpegFrameHeaderAt(buf, i)) {
      return i;
    }
  }
  return -1;
}

function isMp3BufferLocal(buf: Buffer): boolean {
  if (buf.byteLength < 4) return false;
  if (buf.subarray(0, 3).toString("ascii") === "ID3") {
    if (buf.byteLength < 10 || ![2, 3, 4].includes(buf[3]!) || buf[4] === 0xff) return false;
    let tagBytes = 0;
    for (let i = 6; i < 10; i++) {
      const octet = buf[i]!;
      if (octet >= 0x80) return false;
      tagBytes = tagBytes * 128 + octet;
    }
    const footerBytes = buf[3] === 4 && (buf[5]! & 0x10) !== 0 ? 10 : 0;
    return buf.byteLength > 10 + tagBytes + footerBytes;
  }
  return isValidMpegFrameHeaderAt(buf, 0);
}

function inspectMp3BufferLocal(buf: Buffer): { sampleRate: number; durationSec: number } {
  const frameOffset = findMp3FrameOffset(buf);
  let sampleRate = 44100;
  let bitrateKbps = 128;

  if (frameOffset >= 0 && frameOffset + 4 <= buf.byteLength) {
    const b1 = buf[frameOffset + 1]!;
    const b2 = buf[frameOffset + 2]!;
    const versionBits = (b1 >> 3) & 0x03;
    const bitrateIdx = (b2 >> 4) & 0x0f;
    const srIdx = (b2 >> 2) & 0x03;

    const sampleRatesByVersion: Record<number, readonly number[]> = {
      3: [44100, 48000, 32000],
      2: [22050, 24000, 16000],
      0: [11025, 12000, 8000],
    };
    const mpeg1Layer3Bitrates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
    const mpeg2Layer3Bitrates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

    const srTable = sampleRatesByVersion[versionBits];
    if (srTable && srIdx < srTable.length) {
      sampleRate = srTable[srIdx]!;
    }
    const brTable = versionBits === 3 ? mpeg1Layer3Bitrates : mpeg2Layer3Bitrates;
    if (bitrateIdx > 0 && bitrateIdx < brTable.length) {
      bitrateKbps = brTable[bitrateIdx]!;
    }
  }

  const audioBytes = Math.max(0, frameOffset > 0 ? buf.byteLength - frameOffset : buf.byteLength);
  const bytesPerSec = Math.max(1000, (bitrateKbps * 1000) / 8);
  return {
    sampleRate,
    durationSec: audioBytes / bytesPerSec,
  };
}

function inspectAudioPayload(
  bytes: Buffer,
  operation: string,
  provider: string,
  apiKey?: string,
  contentTypeHint?: string,
): DecodedAudioPayload {
  if (bytes.byteLength === 0) {
    throw makeRedactedError(`${operation} (${provider}) returned empty audio payload`, apiKey);
  }
  if (bytes.byteLength > MAX_EXTERNAL_AUDIO_BYTES) {
    throw makeRedactedError(
      `${operation} (${provider}) audio size (${bytes.byteLength}B) exceeds maximum allowed limit (${MAX_EXTERNAL_AUDIO_BYTES}B)`,
      apiKey,
    );
  }
  if (isWavBufferLocal(bytes)) {
    const info = inspectWavBufferLocal(bytes, 44100);
    return {
      bytes,
      mediaType: "audio/wav",
      sampleRate: info.sampleRate,
      durationSec: info.durationSec,
    };
  }
  if (isMp3BufferLocal(bytes)) {
    const info = inspectMp3BufferLocal(bytes);
    return {
      bytes,
      mediaType: "audio/mpeg",
      sampleRate: info.sampleRate,
      durationSec: info.durationSec,
    };
  }
  const ct = (contentTypeHint ?? "").trim() || "unknown";
  throw makeRedactedError(
    `${operation} (${provider}) returned invalid audio payload (expected MP3 or WAV magic bytes, got content-type="${ct}")`,
    apiKey,
  );
}

function decodeBase64AudioBuffer(raw: string, operation: string, apiKey?: string): Buffer {
  const trimmed = raw.trim();
  const dataUrlMatch = /^data:(audio\/(?:mpeg|mp3|wav|x-wav|wave|octet-stream));base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    trimmed,
  );
  if (/^data:/i.test(trimmed) && !dataUrlMatch) {
    throw makeRedactedError(`${operation} returned unsupported audio data URL media type`, apiKey);
  }
  const cleanB64 = (dataUrlMatch ? dataUrlMatch[2]! : trimmed).replace(/\s+/g, "");
  const maxEncodedLen = Math.ceil(MAX_EXTERNAL_AUDIO_BYTES / 3) * 4;
  if (
    cleanB64.length === 0 ||
    cleanB64.length > maxEncodedLen ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)
  ) {
    throw makeRedactedError(
      `${operation} returned invalid or oversized base64 audio payload`,
      apiKey,
    );
  }
  const bytes = Buffer.from(cleanB64, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_EXTERNAL_AUDIO_BYTES) {
    throw makeRedactedError(
      `${operation} decoded audio size exceeds maximum allowed 32 MiB limit`,
      apiKey,
    );
  }
  return bytes;
}

function tryDecodeHexAudioBuffer(raw: string, operation: string, apiKey?: string): Buffer | null {
  const cleanHex = raw.trim().replace(/^0x/i, "").replace(/\s+/g, "");
  if (cleanHex.length < 8 || cleanHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleanHex)) {
    return null;
  }
  if (cleanHex.length > MAX_EXTERNAL_AUDIO_BYTES * 2) {
    throw makeRedactedError(
      `${operation} hex audio payload exceeds maximum allowed 32 MiB limit`,
      apiKey,
    );
  }
  const bytes = Buffer.from(cleanHex, "hex");
  if (isWavBufferLocal(bytes) || isMp3BufferLocal(bytes)) {
    return bytes;
  }
  return null;
}

async function downloadBoundedAudio(params: {
  rawUrl: string;
  operation: string;
  provider: string;
  fetchOverride?: typeof fetch;
  signal: AbortSignal;
  apiKey?: string;
  providerBaseUrl?: string;
}): Promise<DecodedAudioPayload> {
  const { rawUrl, operation, provider, fetchOverride, signal, apiKey, providerBaseUrl } = params;
  let loopbackOrigin =
    providerBaseUrl && isLoopbackBaseUrl(providerBaseUrl)
      ? new URL(providerBaseUrl).origin
      : undefined;
  let currentUrl = assertSafeAudioDownloadUrl(rawUrl, loopbackOrigin, apiKey);
  let response: Response;

  for (let redirects = 0; ; redirects++) {
    const local = Boolean(loopbackOrigin && currentUrl.origin === loopbackOrigin);
    try {
      signal.throwIfAborted();
      // Never forward provider API credentials when downloading returned artifact URLs.
      response =
        fetchOverride && fetchOverride !== globalThis.fetch
          ? await fetchOverride(currentUrl.href, { method: "GET", redirect: "manual", signal })
          : await requestAudioDownload(currentUrl, signal, local);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw makeRedactedError(`${operation} failed to download audio: ${msg}`, apiKey, err);
    }
    if (response.redirected) {
      await response.body?.cancel().catch(() => {});
      throw makeRedactedError(`${operation} refused an unvalidated audio download redirect`, apiKey);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (redirects >= MAX_AUDIO_REDIRECTS || !location) {
        throw makeRedactedError(
          `${operation} audio download redirect limit exceeded or Location missing`,
          apiKey,
        );
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).href;
      } catch {
        throw makeRedactedError(`${operation} audio download redirect has an invalid Location`, apiKey);
      }
      if (!local) loopbackOrigin = undefined;
      currentUrl = assertSafeAudioDownloadUrl(nextUrl, loopbackOrigin, apiKey);
      continue;
    }
    break;
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw makeRedactedError(
      `${operation} failed to download generated audio (HTTP ${response.status})`,
      apiKey,
    );
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (/^\s*(?:text\/html|application\/xhtml\+xml|application\/json)/i.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    throw makeRedactedError(
      `${operation} (${provider}) download URL returned non-audio content-type "${contentType.trim()}"`,
      apiKey,
    );
  }

  const bytes = await readBoundedResponseBytes(
    response,
    MAX_EXTERNAL_AUDIO_BYTES,
    apiKey,
    `${operation} downloaded audio`,
  );
  return inspectAudioPayload(bytes, operation, provider, apiKey, contentType);
}

function extractErrorDetail(rawBody: string, parsed: unknown, apiKey?: string): string {
  const secrets = apiKey ? [apiKey] : [];
  const safe = (text: string) => redactMediaProviderText(text.trim(), secrets).slice(0, 400);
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
  provider: string;
  baseUrl: string;
  apiKey?: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<DecodedAudioPayload> {
  const { raw, allowHex, operation, provider, baseUrl, apiKey, signal, fetchImpl } = params;
  const trimmed = raw.trim();
  if (isUrlLikeString(trimmed)) {
    return downloadBoundedAudio({
      rawUrl: trimmed,
      operation,
      provider,
      ...(fetchImpl ? { fetchOverride: fetchImpl } : {}),
      signal,
      ...(apiKey ? { apiKey } : {}),
      providerBaseUrl: baseUrl,
    });
  }
  if (/^data:/i.test(trimmed)) {
    const bytes = decodeBase64AudioBuffer(trimmed, operation, apiKey);
    return inspectAudioPayload(bytes, operation, provider, apiKey);
  }
  if (allowHex) {
    const hexBytes = tryDecodeHexAudioBuffer(trimmed, operation, apiKey);
    if (hexBytes) {
      return inspectAudioPayload(hexBytes, operation, provider, apiKey);
    }
  }
  const b64Bytes = decodeBase64AudioBuffer(trimmed, operation, apiKey);
  return inspectAudioPayload(b64Bytes, operation, provider, apiKey);
}

async function postAudioProviderRequest(params: {
  operation: string;
  provider: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  apiKey?: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<Response> {
  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchFn(params.url, {
      method: "POST",
      redirect: "manual",
      headers: params.headers,
      body: JSON.stringify(params.body),
      signal: params.signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw makeRedactedError(`${params.operation} request failed (${params.provider}): ${msg}`, params.apiKey, err);
  }

  if ((response.status >= 300 && response.status < 400) || response.redirected) {
    await response.body?.cancel().catch(() => {});
    throw makeRedactedError(
      `${params.operation} refused an API redirect (HTTP ${response.status})`,
      params.apiKey,
    );
  }

  if (!response.ok) {
    const rawText = await readBoundedResponseBytes(
      response,
      MAX_ERROR_BODY_BYTES,
      params.apiKey,
      params.operation,
    ).then((bytes) => bytes.toString("utf8"), () => "");
    let parsed: unknown = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    const detail = extractErrorDetail(rawText, parsed, params.apiKey);
    const message = `${params.operation} failed (${params.provider}, HTTP ${response.status}): ${detail}`;
    if ([400, 401, 403, 422].includes(response.status)) {
      throw makePreExecutionError(message, params.apiKey);
    }
    throw makeRedactedError(message, params.apiKey);
  }

  return response;
}

function isMiniMaxPreExecutionCode(statusCode: number): boolean {
  // MiniMax documented pre-execution codes: 1004 auth failed, 1008 insufficient balance,
  // 2013 invalid params, 2049 invalid api key.
  return statusCode === 1004 || statusCode === 1008 || statusCode === 2013 || statusCode === 2049;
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
  const contentType = (response.headers.get("content-type") ?? "").trim();
  if (/^\s*(?:text\/html|application\/xhtml\+xml)/i.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    throw makeRedactedError(
      `${operation} (${provider}) returned unexpected HTML response ("${contentType}")`,
      apiKey,
    );
  }

  const rawBytes = await readBoundedResponseBytes(
    response,
    MAX_EXTERNAL_AUDIO_BYTES,
    apiKey,
    operation,
  );
  if (rawBytes.byteLength === 0) {
    throw makeRedactedError(`${operation} (${provider}) returned empty response body`, apiKey);
  }
  if (isWavBufferLocal(rawBytes) || isMp3BufferLocal(rawBytes)) {
    return inspectAudioPayload(rawBytes, operation, provider, apiKey, contentType);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch {
    throw makeRedactedError(
      `${operation} (${provider}) returned invalid audio or JSON payload (content-type="${contentType || "unknown"}")`,
      apiKey,
    );
  }

  const root = asRecord(parsed);
  if (!root) {
    throw makeRedactedError(`${operation} (${provider}) returned non-object JSON payload`, apiKey);
  }

  const baseResp = asRecord(root.base_resp);
  const statusCode = typeof baseResp?.status_code === "number" ? baseResp.status_code : 0;
  if (statusCode !== 0) {
    const statusMsg = nonEmptyString(baseResp?.status_msg) ?? `status_code=${statusCode}`;
    const msg = `${operation} failed (${provider}, code ${statusCode}): ${statusMsg}`;
    if (isMiniMaxPreExecutionCode(statusCode)) {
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
    provider,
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

  return {
    ...decoded,
    sampleRate: decoded.sampleRate || extraRate || 44100,
    durationSec: decoded.durationSec > 0 ? decoded.durationSec : extraDurationMs ? extraDurationMs / 1000 : 0,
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
  const lyrics =
    req.lyrics?.trim() ||
    (req.instrumental === false ? prompt : "[Instrumental]");
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, audio/mpeg, audio/wav",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
  const body: Record<string, unknown> = {
    model,
    prompt,
    lyrics,
    audio_setting: {
      sample_rate: 44100,
      bitrate: 128000,
      format: "mp3",
    },
  };

  const signal = combineSignal(req.signal, req.timeoutMs ?? DEFAULT_AUDIO_PROVIDER_TIMEOUT_MS);
  const response = await postAudioProviderRequest({
    operation: "MiniMax Music",
    provider,
    url: `${baseUrl}/music_generation`,
    headers,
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
    provider: redactMediaProviderText(provider, apiKey ? [apiKey] : []),
    model: redactMediaProviderText(model, apiKey ? [apiKey] : []),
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
    accept: "application/json, audio/mpeg, audio/wav",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
  const body: Record<string, unknown> = {
    model,
    text,
    stream: false,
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
  const response = await postAudioProviderRequest({
    operation: "MiniMax TTS",
    provider,
    url: `${baseUrl}/t2a_v2`,
    headers,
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

  return TtsGenerationResultSchema.parse({
    bytesBase64: audio.bytes.toString("base64"),
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactMediaProviderText(provider, apiKey ? [apiKey] : []),
    model: redactMediaProviderText(model, apiKey ? [apiKey] : []),
    voice,
    costUsd: 0,
  });
}

function normalizeFalModelPath(rawModel: string, apiKey?: string): string {
  const cleaned = rawModel.trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned.includes("..") || !FAL_MODEL_PATH_RE.test(cleaned)) {
    throw makePreExecutionError(
      "fal.ai model ID must be a valid model path (for example fal-ai/stable-audio-25/text-to-audio)",
      apiKey,
    );
  }
  return cleaned;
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
    accept: "application/json, audio/mpeg, audio/wav",
    ...(apiKey ? { authorization: `Key ${apiKey}` } : {}),
  };

  const signal = combineSignal(params.signal, params.timeoutMs ?? DEFAULT_AUDIO_PROVIDER_TIMEOUT_MS);
  const response = await postAudioProviderRequest({
    operation: params.operation,
    provider: params.provider,
    url: `${baseUrl}/${modelPath}`,
    headers,
    body: params.body,
    ...(apiKey ? { apiKey } : {}),
    signal,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
  });

  const contentType = (response.headers.get("content-type") ?? "").trim();
  if (/^\s*(?:text\/html|application\/xhtml\+xml)/i.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    throw makeRedactedError(
      `${params.operation} (${params.provider}) returned unexpected HTML response ("${contentType}")`,
      apiKey,
    );
  }

  const rawBytes = await readBoundedResponseBytes(
    response,
    MAX_EXTERNAL_AUDIO_BYTES,
    apiKey,
    params.operation,
  );
  if (rawBytes.byteLength === 0) {
    throw makeRedactedError(`${params.operation} (${params.provider}) returned empty response body`, apiKey);
  }
  if (isWavBufferLocal(rawBytes) || isMp3BufferLocal(rawBytes)) {
    return inspectAudioPayload(rawBytes, params.operation, params.provider, apiKey, contentType);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch {
    throw makeRedactedError(
      `${params.operation} (${params.provider}) returned invalid audio or JSON payload (content-type="${contentType || "unknown"}")`,
      apiKey,
    );
  }

  const root = asRecord(parsed);
  if (!root) {
    throw makeRedactedError(`${params.operation} (${params.provider}) returned non-object JSON payload`, apiKey);
  }
  const audioFile = asRecord(root.audio_file);
  const audioObj = asRecord(root.audio);
  const outputObj = asRecord(root.output);
  const dataObj = asRecord(root.data);

  const candidate =
    nonEmptyString(audioFile?.url) ??
    nonEmptyString(audioObj?.url) ??
    nonEmptyString(audioFile?.base64) ??
    nonEmptyString(audioObj?.base64) ??
    nonEmptyString(root.audio_file) ??
    nonEmptyString(root.audio) ??
    nonEmptyString(root.audio_base64) ??
    nonEmptyString(outputObj?.audio_url) ??
    nonEmptyString(outputObj?.url) ??
    nonEmptyString(dataObj?.audio_url) ??
    nonEmptyString(dataObj?.url) ??
    nonEmptyString(root.url);

  if (!candidate) {
    throw makeRedactedError(
      `${params.operation} (${params.provider}) response did not include audio_file.url, audio.url, or base64 audio`,
      apiKey,
    );
  }

  return resolveAudioFromStringOrUrl({
    raw: candidate,
    allowHex: false,
    operation: params.operation,
    provider: params.provider,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    signal,
    ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
  });
}

function buildFalAudioBody(
  model: string,
  prompt: string,
  durationSec?: number,
): Record<string, unknown> {
  const isCassette = model.toLowerCase().includes("cassetteai");
  return {
    prompt,
    ...(durationSec !== undefined
      ? isCassette
        ? { duration: durationSec }
        : { seconds_total: durationSec }
      : {}),
  };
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
    body: buildFalAudioBody(model, prompt, req.durationSec),
    ...(req.signal ? { signal: req.signal } : {}),
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
  });

  return SfxGenerationResultSchema.parse({
    bytesBase64: audio.bytes.toString("base64"),
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactMediaProviderText(provider, apiKey ? [apiKey] : []),
    model: redactMediaProviderText(model, apiKey ? [apiKey] : []),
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
    body: buildFalAudioBody(model, prompt, req.durationSec),
    ...(req.signal ? { signal: req.signal } : {}),
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
  });

  return MusicGenerationResultSchema.parse({
    bytesBase64: audio.bytes.toString("base64"),
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactMediaProviderText(provider, apiKey ? [apiKey] : []),
    model: redactMediaProviderText(model, apiKey ? [apiKey] : []),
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
    accept: "audio/mpeg, audio/wav, application/json",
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
  const response = await postAudioProviderRequest({
    operation,
    provider,
    url: `${baseUrl}${endpoint}`,
    headers,
    body,
    ...(apiKey ? { apiKey } : {}),
    signal,
    ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
  });

  const contentType = (response.headers.get("content-type") ?? "").trim();
  if (/^\s*(?:text\/html|application\/xhtml\+xml)/i.test(contentType)) {
    await response.body?.cancel().catch(() => {});
    throw makeRedactedError(
      `${operation} (${provider}) returned unexpected HTML response ("${contentType}")`,
      apiKey,
    );
  }

  const rawBytes = await readBoundedResponseBytes(
    response,
    MAX_EXTERNAL_AUDIO_BYTES,
    apiKey,
    operation,
  );
  if (rawBytes.byteLength === 0) {
    throw makeRedactedError(`${operation} (${provider}) returned empty response body`, apiKey);
  }

  let audio: DecodedAudioPayload;
  if (isWavBufferLocal(rawBytes) || isMp3BufferLocal(rawBytes)) {
    audio = inspectAudioPayload(rawBytes, operation, provider, apiKey, contentType);
  } else {
    const looksJson =
      /json/i.test(contentType) ||
      rawBytes.subarray(0, 64).toString("utf8").trimStart().startsWith("{");
    if (!looksJson) {
      throw makeRedactedError(
        `${operation} (${provider}) returned invalid binary audio payload (expected MP3/WAV or JSON, got content-type="${contentType || "unknown"}")`,
        apiKey,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString("utf8"));
    } catch {
      throw makeRedactedError(`${operation} (${provider}) returned malformed JSON payload`, apiKey);
    }
    const candidate = extractOpenAiCompatAudioCandidate(parsed);
    if (!candidate) {
      throw makeRedactedError(
        `${operation} (${provider}) JSON response did not contain audio_base64, data, or url`,
        apiKey,
      );
    }
    audio = await resolveAudioFromStringOrUrl({
      raw: candidate,
      allowHex: false,
      operation,
      provider,
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      signal,
      ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
    });
  }

  const payload = {
    bytesBase64: audio.bytes.toString("base64"),
    mediaType: audio.mediaType,
    sampleRate: audio.sampleRate,
    durationSec: audio.durationSec,
    provider: redactMediaProviderText(provider, apiKey ? [apiKey] : []),
    model: redactMediaProviderText(model, apiKey ? [apiKey] : []),
    costUsd: 0,
  };
  return req.kind === "sfx"
    ? SfxGenerationResultSchema.parse(payload)
    : MusicGenerationResultSchema.parse(payload);
}
