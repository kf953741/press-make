import dns from "node:dns";
import { get as httpGet } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { MediaGenerationHttpError, redactMediaProviderText } from "./media-network.js";
import {
  TtsGenerationResultSchema,
  type ImageAdapterProtocol,
  type SpeechAdapterProtocol,
  type TtsGenerationResult,
  type TtsSpeakerSpec,
} from "@pressmake/protocol";
import { generateImageWithCodex } from "./codex/codex-image-provider.js";
import { sniffImageMediaType } from "./codex/images.js";
import { generateTtsWithMiniMax } from "./audio-providers.js";
import { generateTtsWithElevenLabs } from "./elevenlabs-audio.js";
import {
  DEFAULT_GEMINI_IMAGE_MODEL,
  DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_TTS_VOICE,
  FALLBACK_GEMINI_TTS_MODEL,
  generateImageWithGemini,
  generateTtsWithGemini,
  parsePcmSampleRate,
  wrapPcm16LeToWav,
} from "./gemini-media.js";
import { isLoopbackBaseUrl } from "./provider-registry.js";

const DEFAULT_MEDIA_TIMEOUT_MS = 120_000;
const MAX_DOWNLOAD_IMAGE_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_SPEECH_AUDIO_BYTES = 32 * 1024 * 1024; // 32 MiB
const MAX_REFERENCE_IMAGES = 6;
const CANONICAL_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

export type MediaAspectRatio = "1:1" | "16:9" | "9:16" | "4:3" | "3:4";
export type MediaImageMimeType = "image/png" | "image/jpeg" | "image/webp";

export interface MediaAdapterReferenceImage {
  dataBase64?: string;
  bytesBase64?: string;
  mediaType?: MediaImageMimeType;
  role?: string;
}

export interface MediaImageGenerateResult {
  bytes: Buffer;
  bytesBase64: string;
  mediaType: MediaImageMimeType;
  provider: string;
  model: string;
  costUsd: number;
  text?: string;
}

export interface OpenAiCompatImageRequest {
  baseUrl: string;
  apiKey?: string;
  providerId?: string;
  prompt: string;
  model?: string;
  aspectRatio?: MediaAspectRatio;
  transparentBackground?: boolean;
  referenceImages?: readonly MediaAdapterReferenceImage[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface OpenRouterChatImageRequest {
  baseUrl: string;
  apiKey?: string;
  providerId?: string;
  prompt: string;
  model?: string;
  aspectRatio?: MediaAspectRatio;
  transparentBackground?: boolean;
  referenceImages?: readonly MediaAdapterReferenceImage[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface OpenAiCompatSpeechRequest {
  baseUrl: string;
  apiKey?: string;
  providerId?: string;
  text: string;
  voice?: string;
  stylePrompt?: string;
  model?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ProtocolImageDispatchRequest {
  protocol: ImageAdapterProtocol;
  providerId: string;
  baseUrl?: string;
  apiKey?: string;
  prompt: string;
  model?: string;
  aspectRatio?: MediaAspectRatio;
  transparentBackground?: boolean;
  referenceImages?: readonly MediaAdapterReferenceImage[];
  codexBinaryPath?: string;
  codexImageImpl?: typeof generateImageWithCodex;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ProtocolSpeechDispatchRequest {
  protocol: SpeechAdapterProtocol;
  providerId: string;
  baseUrl?: string;
  apiKey?: string;
  text: string;
  voice?: string;
  stylePrompt?: string;
  model?: string;
  speakers?: readonly TtsSpeakerSpec[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const OPENAI_ASPECT_RATIO_TO_SIZE: Record<MediaAspectRatio, string> = {
  "1:1": "1024x1024",
  "16:9": "1536x1024",
  "9:16": "1024x1536",
  "4:3": "1536x1024",
  "3:4": "1024x1536",
};

function makeRedactedError(message: string, apiKey?: string, cause?: unknown): Error {
  const safeMsg = redactMediaProviderText(message, apiKey ? [apiKey] : []);
  const err = new Error(safeMsg);
  if (cause instanceof Error && cause.name === "AbortError") {
    err.name = "AbortError";
  }
  return err;
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function normalizeBaseUrl(rawUrl: string, apiKey?: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) {
    throw makeRedactedError(`Invalid provider baseUrl "${rawUrl}": must start with http:// or https://`, apiKey);
  }
  return trimmed;
}

function normalizeDeclaredImageMime(raw?: string): MediaImageMimeType | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase().split(";")[0]?.trim();
  if (lower === "image/png") return "image/png";
  if (lower === "image/jpeg" || lower === "image/jpg") return "image/jpeg";
  if (lower === "image/webp") return "image/webp";
  return null;
}

function normalizeReferenceImage(
  ref: MediaAdapterReferenceImage,
  apiKey?: string,
): { mimeType: MediaImageMimeType; data: string } {
  const rawB64 = (ref.bytesBase64 ?? ref.dataBase64 ?? "").trim();
  if (!rawB64) {
    throw makeRedactedError("Reference image is missing base64 data", apiKey);
  }
  const dataUrlMatch = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(rawB64);
  const cleanB64 = (dataUrlMatch ? dataUrlMatch[2]! : rawB64).replace(/\s+/g, "");
  if (
    cleanB64.length === 0 ||
    cleanB64.length > Math.ceil(MAX_DOWNLOAD_IMAGE_BYTES / 3) * 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)
  ) {
    throw makeRedactedError("Invalid or oversized reference image base64", apiKey);
  }
  const bytes = Buffer.from(cleanB64, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_DOWNLOAD_IMAGE_BYTES) {
    throw makeRedactedError("Reference image exceeds allowed 16 MiB byte budget", apiKey);
  }
  const sniffed = sniffImageMediaType(bytes);
  const declared = normalizeDeclaredImageMime(ref.mediaType) ?? normalizeDeclaredImageMime(dataUrlMatch?.[1]);
  const mimeType = sniffed ?? declared;
  if (!mimeType) {
    throw makeRedactedError("Unsupported reference image format (requires PNG, JPEG, or WebP)", apiKey);
  }
  return { mimeType, data: cleanB64 };
}

function extractErrorDetail(rawBody: string, parsed: unknown, apiKey: string): string {
  const safeDetail = (detail: string) => redactMediaProviderText(detail.trim(), [apiKey]).slice(0, 400);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    const errObj = rec.error;
    if (errObj && typeof errObj === "object" && !Array.isArray(errObj)) {
      const msg = (errObj as Record<string, unknown>).message;
      if (typeof msg === "string" && msg.trim()) return safeDetail(msg);
    }
    if (typeof errObj === "string" && errObj.trim()) return safeDetail(errObj);
    if (typeof rec.message === "string" && rec.message.trim()) return safeDetail(rec.message);
  }
  const trimmed = rawBody.trim();
  return trimmed ? safeDetail(trimmed) : "empty response body";
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  apiKey?: string,
  label = "response",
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
          throw makeRedactedError(
            `${label} exceeds maximum allowed limit (${maxBytes}B)`,
            apiKey,
          );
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

const IMAGE_NON_PUBLIC_V4 = new BlockList();
const IMAGE_LOOPBACK_V4 = new BlockList();
IMAGE_LOOPBACK_V4.addSubnet("127.0.0.0", 8, "ipv4");
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) IMAGE_NON_PUBLIC_V4.addSubnet(address, prefix, "ipv4");
const IMAGE_GLOBAL_V6 = new BlockList();
IMAGE_GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
const IMAGE_SPECIAL_V6 = new BlockList();
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  IMAGE_SPECIAL_V6.addSubnet(address, prefix, "ipv6");
}

function isPublicImageAddress(address: string, family: number): boolean {
  if (family === 4) return !IMAGE_NON_PUBLIC_V4.check(address, "ipv4");
  return family === 6 && IMAGE_GLOBAL_V6.check(address, "ipv6") && !IMAGE_SPECIAL_V6.check(address, "ipv6");
}

function assertSafeImageDownloadUrl(rawUrl: string, loopbackOrigin?: string, apiKey?: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw makeRedactedError("Image provider returned an invalid image URL", apiKey);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw makeRedactedError(`Unsupported image download protocol "${parsed.protocol}"`, apiKey);
  }
  if (parsed.username || parsed.password) {
    throw makeRedactedError("Image download URL must not contain embedded credentials", apiKey);
  }
  if (isLoopbackBaseUrl(parsed.href)) {
    if (parsed.origin !== loopbackOrigin) {
      throw makeRedactedError("Image download can only use the configured loopback origin", apiKey);
    }
    return parsed;
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  const family = isIP(hostname);
  if (
    parsed.protocol !== "https:" ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    (family !== 0 && !isPublicImageAddress(hostname, family))
  ) {
    throw makeRedactedError("Image download URL must use a public HTTPS address", apiKey);
  }
  return parsed;
}

function requestImageDownload(url: URL, signal: AbortSignal, loopback: boolean): Promise<Response> {
  const get = url.protocol === "https:" ? https.get : httpGet;
  return new Promise((resolve, reject) => {
    const request = get(url, {
      agent: false,
      signal,
      headers: { "Accept-Encoding": "identity" },
      // Return only checked addresses to the socket and keep the URL hostname for Host and TLS.
      lookup: (hostname, options, callback) => {
        dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
          if (err) return callback(err, "", 0);
          const allowed = addresses.filter(({ address, family }) =>
            loopback
              ? (family === 4 && IMAGE_LOOPBACK_V4.check(address, "ipv4")) || address === "::1"
              : isPublicImageAddress(address, family),
          );
          const first = allowed[0];
          if (!first) return callback(new Error("Image download host did not resolve to an allowed address"), "", 0);
          if (options.all) callback(null, allowed);
          else callback(null, first.address, first.family);
        });
      },
    }, (incoming) => {
      try {
        const status = incoming.statusCode ?? 502;
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        const body = status === 204 || status === 205 || status === 304
          ? null
          : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        if (!body) incoming.resume();
        resolve(new Response(body, { status, headers }));
      } catch (err) {
        incoming.destroy();
        reject(err);
      }
    });
    request.once("error", reject);
    request.once("close", () => reject(new Error("Image download connection closed before receiving a response")));
  });
}

const MAX_IMAGE_REDIRECTS = 3;

async function downloadBoundedImage(
  rawUrl: string,
  fetchOverride: typeof fetch | undefined,
  signal: AbortSignal,
  apiKey?: string,
  providerBaseUrl?: string,
): Promise<{ bytes: Buffer; mediaType: MediaImageMimeType }> {
  let loopbackOrigin = providerBaseUrl && isLoopbackBaseUrl(providerBaseUrl)
    ? new URL(providerBaseUrl).origin
    : undefined;
  let currentUrl = assertSafeImageDownloadUrl(rawUrl, loopbackOrigin, apiKey);
  let response: Response;
  for (let redirects = 0; ; redirects++) {
    const local = currentUrl.origin === loopbackOrigin;
    try {
      signal.throwIfAborted();
      // Never forward provider API credentials when downloading returned artifact URLs.
      response = fetchOverride && fetchOverride !== globalThis.fetch
        ? await fetchOverride(currentUrl.href, { method: "GET", redirect: "manual", signal })
        : await requestImageDownload(currentUrl, signal, local);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw makeRedactedError(`Failed to download generated image: ${msg}`, apiKey, err);
    }
    if (response.redirected) {
      await response.body?.cancel().catch(() => {});
      throw makeRedactedError("Image download refused an unvalidated redirect", apiKey);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (redirects >= MAX_IMAGE_REDIRECTS || !location) {
        throw makeRedactedError("Image download redirect limit exceeded or Location missing", apiKey);
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).href;
      } catch {
        throw makeRedactedError("Image download redirect has an invalid Location", apiKey);
      }
      if (!local) loopbackOrigin = undefined;
      currentUrl = assertSafeImageDownloadUrl(nextUrl, loopbackOrigin, apiKey);
      continue;
    }
    break;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw makeRedactedError(
      `Failed to download generated image (HTTP ${response.status})`,
      apiKey,
    );
  }
  const bytes = await readBoundedResponseBytes(
    response,
    MAX_DOWNLOAD_IMAGE_BYTES,
    apiKey,
    "Downloaded image",
  );
  if (bytes.byteLength === 0) {
    throw makeRedactedError("Downloaded image payload was empty", apiKey);
  }
  const mediaType = sniffImageMediaType(bytes);
  if (!mediaType) {
    throw makeRedactedError("Downloaded image has unsupported or unrecognized magic bytes", apiKey);
  }
  return { bytes, mediaType };
}

function decodeBase64ImagePayload(
  raw: string,
  apiKey?: string,
): { bytes: Buffer; mediaType: MediaImageMimeType } {
  const trimmed = raw.trim();
  const dataUrlMatch = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  const cleanB64 = (dataUrlMatch ? dataUrlMatch[2]! : trimmed).replace(/\s+/g, "");
  if (
    cleanB64.length === 0 ||
    cleanB64.length > Math.ceil(MAX_DOWNLOAD_IMAGE_BYTES / 3) * 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)
  ) {
    throw makeRedactedError("Image provider returned invalid or oversized base64 image payload", apiKey);
  }
  const bytes = Buffer.from(cleanB64, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_DOWNLOAD_IMAGE_BYTES) {
    throw makeRedactedError("Decoded image exceeds allowed 16 MiB limit", apiKey);
  }
  const mediaType = sniffImageMediaType(bytes);
  if (!mediaType) {
    throw makeRedactedError("Decoded image has unsupported or unrecognized magic bytes", apiKey);
  }
  return { bytes, mediaType };
}

export function isWavBuffer(buf: Buffer): boolean {
  return (
    buf.byteLength >= 44 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WAVE"
  );
}

export function inspectWavBuffer(
  buf: Buffer,
  fallbackRate = 24000,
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
    if (buf[i] === 0xff && (buf[i + 1]! & 0xe0) === 0xe0) {
      return i;
    }
  }
  return -1;
}

export function isMp3Buffer(buf: Buffer): boolean {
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
  return buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0;
}

function inspectMp3Buffer(buf: Buffer): { sampleRate: number; durationSec: number } {
  const frameOffset = findMp3FrameOffset(buf);
  let sampleRate = 24000;
  let bitrateKbps = 128;

  if (frameOffset >= 0 && frameOffset + 4 <= buf.byteLength) {
    const b1 = buf[frameOffset + 1]!;
    const b2 = buf[frameOffset + 2]!;
    const versionBits = (b1 >> 3) & 0x03;
    const bitrateIdx = (b2 >> 4) & 0x0f;
    const srIdx = (b2 >> 2) & 0x03;

    const sampleRatesByVersion: Record<number, readonly number[]> = {
      3: [44100, 48000, 32000], // MPEG 1
      2: [22050, 24000, 16000], // MPEG 2
      0: [11025, 12000, 8000], // MPEG 2.5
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

/**
 * Standard OpenAI-compatible image generation adapter (`POST ${baseUrl}/images/generations`).
 * Works with OpenAI (`gpt-image-1`, `dall-e-3`) AND any OpenAI-compatible remote/localhost gateway
 * (ComfyUI bridge, LiteLLM, New API, Flux/SDXL OpenAI wrapper).
 */
export async function generateImageWithOpenAiCompat(
  req: OpenAiCompatImageRequest,
): Promise<MediaImageGenerateResult> {
  const apiKey = req.apiKey?.trim() || "";
  const baseUrl = normalizeBaseUrl(req.baseUrl, apiKey);
  const prompt = req.prompt?.trim() ?? "";
  if (!prompt) {
    throw makeRedactedError("Image generation prompt must not be empty", apiKey);
  }
  if (req.signal?.aborted) {
    throw makeRedactedError("Image generation aborted", apiKey, req.signal.reason);
  }

  const provider = req.providerId?.trim() || "openai";
  const model = req.model?.trim() || "gpt-image-1";
  const fetchFn = req.fetchImpl ?? globalThis.fetch;
  const aspectRatio: MediaAspectRatio = req.aspectRatio ?? "1:1";
  const size = OPENAI_ASPECT_RATIO_TO_SIZE[aspectRatio] ?? "1024x1024";

  const body: Record<string, unknown> = {
    model,
    prompt,
    n: 1,
    size,
  };
  if (req.transparentBackground === true && /^gpt-image/i.test(model)) {
    body.background = "transparent";
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }

  const signal = combineSignal(req.signal, req.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS);
  const url = `${baseUrl}/images/generations`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw makeRedactedError(`Image generation request failed (${provider}): ${msg}`, apiKey, err);
  }

  const rawText = await response.text().catch(() => "");
  let parsed: unknown = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const detail = extractErrorDetail(rawText, parsed, apiKey);
    throw new MediaGenerationHttpError(
      `Image generation failed (${provider}, HTTP ${response.status}): ${detail}`,
      response.status,
      apiKey,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw makeRedactedError(`Image generation (${provider}) returned non-JSON response`, apiKey);
  }

  const data = (parsed as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length === 0) {
    throw makeRedactedError(`Image generation (${provider}) returned empty data array`, apiKey);
  }

  const first = data[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) {
    throw makeRedactedError(`Image generation (${provider}) returned malformed image entry`, apiKey);
  }
  const item = first as Record<string, unknown>;

  let decoded: { bytes: Buffer; mediaType: MediaImageMimeType };
  if (typeof item.b64_json === "string" && item.b64_json.trim()) {
    decoded = decodeBase64ImagePayload(item.b64_json, apiKey);
  } else if (typeof item.url === "string" && item.url.trim()) {
    decoded = await downloadBoundedImage(item.url.trim(), req.fetchImpl, signal, apiKey, baseUrl);
  } else {
    throw makeRedactedError(
      `Image generation (${provider}) returned neither b64_json nor url`,
      apiKey,
    );
  }

  return {
    bytes: decoded.bytes,
    bytesBase64: decoded.bytes.toString("base64"),
    mediaType: decoded.mediaType,
    provider,
    model,
    costUsd: 0,
  };
}

function extractImageSourceFromOpenRouterMessage(
  message: Record<string, unknown>,
): { kind: "base64" | "url"; value: string } | null {
  const inspectCandidate = (val: unknown): { kind: "base64" | "url"; value: string } | null => {
    if (typeof val === "string") {
      const trimmed = val.trim();
      const dataMatch = /(data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\s]+)/i.exec(trimmed);
      if (dataMatch) return { kind: "base64", value: dataMatch[1]! };
      if (/^https?:\/\/\S+$/i.test(trimmed)) return { kind: "url", value: trimmed };
      return null;
    }
    if (!val || typeof val !== "object" || Array.isArray(val)) return null;
    const obj = val as Record<string, unknown>;

    if (typeof obj.b64_json === "string" && obj.b64_json.trim()) {
      return { kind: "base64", value: obj.b64_json.trim() };
    }
    if (typeof obj.data === "string" && obj.data.trim()) {
      return { kind: "base64", value: obj.data.trim() };
    }
    if (typeof obj.url === "string" && obj.url.trim()) {
      return inspectCandidate(obj.url);
    }
    if (typeof obj.image_url === "string" && obj.image_url.trim()) {
      return inspectCandidate(obj.image_url);
    }
    if (obj.image_url && typeof obj.image_url === "object" && !Array.isArray(obj.image_url)) {
      const nestedUrl = (obj.image_url as Record<string, unknown>).url;
      if (typeof nestedUrl === "string" && nestedUrl.trim()) {
        return inspectCandidate(nestedUrl);
      }
    }
    if (obj.inline_data && typeof obj.inline_data === "object" && !Array.isArray(obj.inline_data)) {
      const nestedData = (obj.inline_data as Record<string, unknown>).data;
      if (typeof nestedData === "string" && nestedData.trim()) {
        return { kind: "base64", value: nestedData.trim() };
      }
    }
    if (typeof obj.text === "string") {
      const dataMatch = /(data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\s]+)/i.exec(obj.text);
      if (dataMatch) return { kind: "base64", value: dataMatch[1]! };
    }
    return null;
  };

  if (Array.isArray(message.images)) {
    for (const img of message.images) {
      const found = inspectCandidate(img);
      if (found) return found;
    }
  }
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      const found = inspectCandidate(part);
      if (found) return found;
    }
  } else if (typeof message.content === "string") {
    const found = inspectCandidate(message.content);
    if (found) return found;
  }
  return null;
}

/**
 * OpenRouter multimodal chat-completions image generation (`POST ${baseUrl}/chat/completions` with `modalities: ["image", "text"]`).
 * Supports reference images and extracts generated images from `message.images` or `message.content` parts.
 */
export async function generateImageWithOpenRouterChat(
  req: OpenRouterChatImageRequest,
): Promise<MediaImageGenerateResult> {
  const apiKey = req.apiKey?.trim() || "";
  const baseUrl = normalizeBaseUrl(req.baseUrl, apiKey);
  const rawPrompt = req.prompt?.trim() ?? "";
  if (!rawPrompt) {
    throw makeRedactedError("Image generation prompt must not be empty", apiKey);
  }
  if (req.signal?.aborted) {
    throw makeRedactedError("Image generation aborted", apiKey, req.signal.reason);
  }

  const provider = req.providerId?.trim() || "openrouter";
  const model = req.model?.trim() || "google/gemini-2.5-flash-image-preview";
  const fetchFn = req.fetchImpl ?? globalThis.fetch;

  const effectivePrompt = req.transparentBackground
    ? `${rawPrompt}\n\nRender the subject cleanly isolated on a single solid uniform background color with crisp edges so the background can be cleanly removed.`
    : rawPrompt;

  const contentParts: Array<Record<string, unknown>> = [];
  for (const ref of (req.referenceImages ?? []).slice(0, MAX_REFERENCE_IMAGES)) {
    const normalized = normalizeReferenceImage(ref, apiKey);
    contentParts.push({
      type: "image_url",
      image_url: {
        url: `data:${normalized.mimeType};base64,${normalized.data}`,
      },
    });
  }
  contentParts.push({ type: "text", text: effectivePrompt });

  const body: Record<string, unknown> = {
    model,
    modalities: ["image", "text"],
    messages: [
      {
        role: "user",
        content: contentParts,
      },
    ],
    ...(req.aspectRatio ? { image_config: { aspect_ratio: req.aspectRatio } } : {}),
  };

  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }

  const signal = combineSignal(req.signal, req.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS);
  const url = `${baseUrl}/chat/completions`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw makeRedactedError(`OpenRouter image request failed (${provider}): ${msg}`, apiKey, err);
  }

  const rawText = await response.text().catch(() => "");
  let parsed: unknown = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const detail = extractErrorDetail(rawText, parsed, apiKey);
    throw new MediaGenerationHttpError(
      `Image generation failed (${provider}, HTTP ${response.status}): ${detail}`,
      response.status,
      apiKey,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw makeRedactedError(`Image generation (${provider}) returned non-JSON response`, apiKey);
  }

  const choices = (parsed as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw makeRedactedError(`Image generation (${provider}) returned no choices`, apiKey);
  }

  for (const choice of choices) {
    if (!choice || typeof choice !== "object" || Array.isArray(choice)) continue;
    const message = (choice as { message?: unknown }).message;
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    const source = extractImageSourceFromOpenRouterMessage(message as Record<string, unknown>);
    if (!source) continue;

    const decoded =
      source.kind === "base64"
        ? decodeBase64ImagePayload(source.value, apiKey)
        : await downloadBoundedImage(source.value, req.fetchImpl, signal, apiKey, baseUrl);

    return {
      bytes: decoded.bytes,
      bytesBase64: decoded.bytes.toString("base64"),
      mediaType: decoded.mediaType,
      provider,
      model,
      costUsd: 0,
    };
  }

  throw makeRedactedError(
    `Image generation (${provider}) produced no image in chat completion response`,
    apiKey,
  );
}

/**
 * Standard OpenAI-compatible Text-to-Speech adapter (`POST ${baseUrl}/audio/speech`).
 * Requests `response_format: "wav"`, parses real RIFF/WAVE sampleRate & durationSec, and gracefully
 * accepts MP3 (`audio/mpeg`) when a gateway returns MP3 despite requesting WAV.
 */
export async function generateSpeechWithOpenAiCompat(
  req: OpenAiCompatSpeechRequest,
): Promise<TtsGenerationResult> {
  const apiKey = req.apiKey?.trim() || "";
  const baseUrl = normalizeBaseUrl(req.baseUrl, apiKey);
  const input = req.text?.trim() ?? "";
  if (!input) {
    throw makeRedactedError("Speech synthesis text must not be empty", apiKey);
  }
  if (req.signal?.aborted) {
    throw makeRedactedError("Speech synthesis aborted", apiKey, req.signal.reason);
  }

  const provider = req.providerId?.trim() || "openai";
  const model = req.model?.trim() || "gpt-4o-mini-tts";
  const voice = req.voice?.trim() || "coral";
  const instructions = req.stylePrompt?.trim() || undefined;
  const fetchFn = req.fetchImpl ?? globalThis.fetch;

  const body: Record<string, unknown> = {
    model,
    input,
    voice,
    response_format: "wav",
    ...(instructions ? { instructions } : {}),
  };

  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }

  const signal = combineSignal(req.signal, req.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS);
  const url = `${baseUrl}/audio/speech`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw makeRedactedError(`Speech synthesis request failed (${provider}): ${msg}`, apiKey, err);
  }

  if (!response.ok) {
    const rawText = await response.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    const detail = extractErrorDetail(rawText, parsed, apiKey);
    throw new MediaGenerationHttpError(
      `Speech synthesis failed (${provider}, HTTP ${response.status}): ${detail}`,
      response.status,
      apiKey,
    );
  }

  const audioBytes = await readBoundedResponseBytes(
    response,
    MAX_SPEECH_AUDIO_BYTES,
    apiKey,
    "Speech audio",
  );
  if (audioBytes.byteLength === 0) {
    throw makeRedactedError(`Speech synthesis (${provider}) returned empty audio body`, apiKey);
  }

  if (isWavBuffer(audioBytes)) {
    const info = inspectWavBuffer(audioBytes, 24000);
    return TtsGenerationResultSchema.parse({
      bytesBase64: audioBytes.toString("base64"),
      mediaType: "audio/wav",
      sampleRate: info.sampleRate,
      durationSec: info.durationSec,
      provider,
      model,
      voice,
      costUsd: 0,
    });
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (isMp3Buffer(audioBytes) || (contentType.includes("audio/mpeg") && audioBytes.byteLength >= 4)) {
    const info = inspectMp3Buffer(audioBytes);
    return TtsGenerationResultSchema.parse({
      bytesBase64: audioBytes.toString("base64"),
      mediaType: "audio/mpeg",
      sampleRate: info.sampleRate,
      durationSec: info.durationSec,
      provider,
      model,
      voice,
      costUsd: 0,
    });
  }

  throw makeRedactedError(
    `Speech synthesis (${provider}) returned unsupported audio payload (expected WAV or MP3, got content-type="${contentType || "unknown"}")`,
    apiKey,
  );
}

/**
 * Gemini-protocol image generation for custom endpoints / mirrors / custom provider IDs.
 */
async function generateImageWithGeminiCompat(
  req: ProtocolImageDispatchRequest,
): Promise<MediaImageGenerateResult> {
  const apiKey = req.apiKey?.trim() || "";
  const baseUrl = normalizeBaseUrl(req.baseUrl || CANONICAL_GEMINI_BASE_URL, apiKey);
  const rawPrompt = req.prompt?.trim() ?? "";
  if (!rawPrompt) {
    throw makeRedactedError("Image generation prompt must not be empty", apiKey);
  }
  if (req.signal?.aborted) {
    throw makeRedactedError("Image generation aborted", apiKey, req.signal.reason);
  }

  const provider = req.providerId?.trim() || "google";
  const model = req.model?.trim() || DEFAULT_GEMINI_IMAGE_MODEL;
  const fetchFn = req.fetchImpl ?? globalThis.fetch;

  const parts: Array<Record<string, unknown>> = [];
  for (const ref of (req.referenceImages ?? []).slice(0, MAX_REFERENCE_IMAGES)) {
    const normalized = normalizeReferenceImage(ref, apiKey);
    parts.push({
      inlineData: {
        mimeType: normalized.mimeType,
        data: normalized.data,
      },
    });
  }
  const effectivePrompt = req.transparentBackground
    ? `${rawPrompt}\n\nRender the subject cleanly isolated on a single solid uniform background color with crisp edges so the background can be cleanly removed.`
    : rawPrompt;
  parts.push({ text: effectivePrompt });

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers["x-goog-api-key"] = apiKey;

  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
  const signal = combineSignal(req.signal, req.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseModalities: ["IMAGE", "TEXT"],
          ...(req.aspectRatio ? { imageConfig: { aspectRatio: req.aspectRatio } } : {}),
        },
      }),
      signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw makeRedactedError(`Gemini-protocol image request failed (${provider}): ${msg}`, apiKey, err);
  }

  const rawText = await response.text().catch(() => "");
  let parsed: unknown = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const detail = extractErrorDetail(rawText, parsed, apiKey);
    throw new MediaGenerationHttpError(
      `Image generation failed (${provider}, HTTP ${response.status}): ${detail}`,
      response.status,
      apiKey,
    );
  }

  const candidates = (parsed as { candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }> } | null)?.candidates;
  for (const candidate of candidates ?? []) {
    for (const part of candidate.content?.parts ?? []) {
      const inline = (part.inlineData ?? part.inline_data) as { data?: string; mimeType?: string; mime_type?: string } | undefined;
      if (!inline || typeof inline.data !== "string" || !inline.data.trim()) continue;
      const decoded = decodeBase64ImagePayload(inline.data, apiKey);
      return {
        bytes: decoded.bytes,
        bytesBase64: decoded.bytes.toString("base64"),
        mediaType: decoded.mediaType,
        provider,
        model,
        costUsd: 0,
      };
    }
  }

  throw makeRedactedError(`Image generation (${provider}) produced no inline image part`, apiKey);
}

/**
 * Gemini-protocol TTS for custom endpoints / mirrors / custom provider IDs.
 */
async function generateSpeechWithGeminiCompat(
  req: ProtocolSpeechDispatchRequest,
): Promise<TtsGenerationResult> {
  const apiKey = req.apiKey?.trim() || "";
  const baseUrl = normalizeBaseUrl(req.baseUrl || CANONICAL_GEMINI_BASE_URL, apiKey);
  const rawText = req.text?.trim() ?? "";
  if (!rawText) {
    throw makeRedactedError("Speech synthesis text must not be empty", apiKey);
  }
  if (req.signal?.aborted) {
    throw makeRedactedError("Speech synthesis aborted", apiKey, req.signal.reason);
  }

  const provider = req.providerId?.trim() || "google";
  const primaryModel = req.model?.trim() || DEFAULT_GEMINI_TTS_MODEL;
  const fetchFn = req.fetchImpl ?? globalThis.fetch;
  const speakers = (req.speakers ?? [])
    .map((s) => ({ label: s.label.trim(), voice: s.voice.trim() }))
    .filter((s) => s.label.length > 0 && s.voice.length > 0);
  const isMultiSpeaker = speakers.length >= 2;
  const effectiveVoice =
    req.voice?.trim() ||
    (isMultiSpeaker ? speakers.map((s) => s.voice).join(",") : DEFAULT_GEMINI_TTS_VOICE);
  const fullText = req.stylePrompt?.trim() ? `${req.stylePrompt.trim()}\n\n${rawText}` : rawText;

  const speechConfig = isMultiSpeaker
    ? {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: speakers.map((s) => ({
            speaker: s.label,
            voiceConfig: { prebuiltVoiceConfig: { voiceName: s.voice } },
          })),
        },
      }
    : {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: effectiveVoice } },
      };

  const payload = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: fullText }] }],
    generationConfig: { responseModalities: ["AUDIO"], speechConfig },
  });

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers["x-goog-api-key"] = apiKey;

  const modelsToTry =
    primaryModel !== FALLBACK_GEMINI_TTS_MODEL && provider === "google"
      ? [primaryModel, FALLBACK_GEMINI_TTS_MODEL]
      : [primaryModel];

  for (let i = 0; i < modelsToTry.length; i++) {
    const currentModel = modelsToTry[i]!;
    const url = `${baseUrl}/models/${encodeURIComponent(currentModel)}:generateContent`;
    const signal = combineSignal(req.signal, req.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS);

    let response: Response;
    try {
      response = await fetchFn(url, { method: "POST", headers, body: payload, signal });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw makeRedactedError(`Gemini-protocol TTS request failed (${provider}): ${msg}`, apiKey, err);
    }

    const rawTextBody = await response.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = rawTextBody ? JSON.parse(rawTextBody) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const detail = extractErrorDetail(rawTextBody, parsed, apiKey);
      if (i + 1 < modelsToTry.length && response.status === 404) continue;
      throw new MediaGenerationHttpError(
        `Speech synthesis failed (${provider}, HTTP ${response.status}): ${detail}`,
        response.status,
        apiKey,
      );
    }

    const candidates = (parsed as { candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }> } | null)?.candidates;
    for (const candidate of candidates ?? []) {
      for (const part of candidate.content?.parts ?? []) {
        const inline = (part.inlineData ?? part.inline_data) as { data?: string; mimeType?: string; mime_type?: string } | undefined;
        if (!inline || typeof inline.data !== "string" || !inline.data.trim()) continue;
        const mimeType = inline.mimeType ?? inline.mime_type;
        if (mimeType && !mimeType.toLowerCase().startsWith("audio/")) continue;
        const rawBytes = Buffer.from(inline.data.replace(/\s+/g, ""), "base64");
        if (rawBytes.byteLength === 0) continue;

        let wavBuffer: Buffer;
        let sampleRate: number;
        let durationSec: number;
        if (isWavBuffer(rawBytes)) {
          wavBuffer = rawBytes;
          const info = inspectWavBuffer(rawBytes, parsePcmSampleRate(mimeType, 24000));
          sampleRate = info.sampleRate;
          durationSec = info.durationSec;
        } else {
          sampleRate = parsePcmSampleRate(mimeType, 24000);
          wavBuffer = wrapPcm16LeToWav(rawBytes, sampleRate, 1);
          durationSec = rawBytes.byteLength / (sampleRate * 2);
        }

        return TtsGenerationResultSchema.parse({
          bytesBase64: wavBuffer.toString("base64"),
          mediaType: "audio/wav",
          sampleRate,
          durationSec,
          provider,
          model: currentModel,
          voice: effectiveVoice,
          costUsd: 0,
        });
      }
    }

    throw makeRedactedError(`Speech synthesis (${provider}) produced no inline audio part`, apiKey);
  }

  throw makeRedactedError(`Speech synthesis (${provider}) failed unexpectedly`, apiKey);
}

/**
 * Unified vendor-agnostic image generation dispatcher across all supported protocols.
 */
export async function generateImageViaProtocol(
  req: ProtocolImageDispatchRequest,
): Promise<MediaImageGenerateResult> {
  switch (req.protocol) {
    case "openai-images":
      return generateImageWithOpenAiCompat({
        baseUrl: req.baseUrl || "https://api.openai.com/v1",
        ...(req.apiKey ? { apiKey: req.apiKey } : {}),
        providerId: req.providerId,
        prompt: req.prompt,
        ...(req.model ? { model: req.model } : {}),
        ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
        ...(req.transparentBackground !== undefined
          ? { transparentBackground: req.transparentBackground }
          : {}),
        ...(req.referenceImages ? { referenceImages: req.referenceImages } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      });

    case "openrouter-chat-image":
      return generateImageWithOpenRouterChat({
        baseUrl: req.baseUrl || "https://openrouter.ai/api/v1",
        ...(req.apiKey ? { apiKey: req.apiKey } : {}),
        providerId: req.providerId,
        prompt: req.prompt,
        ...(req.model ? { model: req.model } : {}),
        ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
        ...(req.transparentBackground !== undefined
          ? { transparentBackground: req.transparentBackground }
          : {}),
        ...(req.referenceImages ? { referenceImages: req.referenceImages } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      });

    case "gemini-image": {
      const normalizedUrl = req.baseUrl?.trim().replace(/\/+$/, "");
      const isCanonicalGoogle =
        req.providerId === "google" &&
        (!normalizedUrl || normalizedUrl === CANONICAL_GEMINI_BASE_URL) &&
        Boolean(req.apiKey?.trim());
      if (isCanonicalGoogle) {
        return generateImageWithGemini({
          apiKey: req.apiKey!.trim(),
          prompt: req.prompt,
          ...(req.model ? { model: req.model } : {}),
          ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
          ...(req.transparentBackground !== undefined
            ? { transparentBackground: req.transparentBackground }
            : {}),
          ...(req.referenceImages ? { referenceImages: req.referenceImages } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
          ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
          ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        });
      }
      return generateImageWithGeminiCompat(req);
    }

    case "codex-cli": {
      const codexFn = req.codexImageImpl ?? generateImageWithCodex;
      const refs = req.referenceImages
        ?.map((ref) => {
          const dataBase64 = (ref.bytesBase64 ?? ref.dataBase64 ?? "").trim();
          return dataBase64
            ? {
                dataBase64,
                ...(ref.mediaType ? { mediaType: ref.mediaType } : {}),
              }
            : null;
        })
        .filter((r): r is { dataBase64: string; mediaType?: MediaImageMimeType } => r !== null);
      const decoded = await codexFn({
        prompt: req.prompt,
        ...(refs && refs.length ? { referenceImages: refs } : {}),
        ...(req.codexBinaryPath ? { binaryPath: req.codexBinaryPath } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      });
      return {
        bytes: decoded.bytes,
        bytesBase64: decoded.bytes.toString("base64"),
        mediaType: decoded.mediaType,
        provider: req.providerId || "codex-cli",
        model: req.model?.trim() || "codex-image",
        costUsd: 0,
      };
    }
  }
}

/**
 * Unified vendor-agnostic speech/TTS dispatcher across all supported protocols.
 */
export async function generateSpeechViaProtocol(
  req: ProtocolSpeechDispatchRequest,
): Promise<TtsGenerationResult> {
  switch (req.protocol) {
    case "openai-speech":
      return generateSpeechWithOpenAiCompat({
        baseUrl: req.baseUrl || "https://api.openai.com/v1",
        ...(req.apiKey ? { apiKey: req.apiKey } : {}),
        providerId: req.providerId,
        text: req.text,
        ...(req.voice ? { voice: req.voice } : {}),
        ...(req.stylePrompt ? { stylePrompt: req.stylePrompt } : {}),
        ...(req.model ? { model: req.model } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      });

    case "gemini-tts": {
      const normalizedUrl = req.baseUrl?.trim().replace(/\/+$/, "");
      const isCanonicalGoogle =
        req.providerId === "google" &&
        (!normalizedUrl || normalizedUrl === CANONICAL_GEMINI_BASE_URL) &&
        Boolean(req.apiKey?.trim());
      if (isCanonicalGoogle) {
        return generateTtsWithGemini({
          apiKey: req.apiKey!.trim(),
          text: req.text,
          ...(req.voice ? { voice: req.voice } : {}),
          ...(req.stylePrompt ? { stylePrompt: req.stylePrompt } : {}),
          ...(req.model ? { model: req.model } : {}),
          ...(req.speakers ? { speakers: req.speakers } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
          ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
          ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        });
      }
      return generateSpeechWithGeminiCompat(req);
    }

    case "elevenlabs-tts":
      return generateTtsWithElevenLabs({
        ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
        ...(req.apiKey ? { apiKey: req.apiKey } : {}),
        providerId: req.providerId,
        text: req.text,
        ...(req.voice ? { voice: req.voice } : {}),
        ...(req.stylePrompt ? { stylePrompt: req.stylePrompt } : {}),
        ...(req.model ? { model: req.model } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      });

    case "minimax-tts":
      return generateTtsWithMiniMax({
        ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
        ...(req.apiKey ? { apiKey: req.apiKey } : {}),
        providerId: req.providerId,
        text: req.text,
        ...(req.voice ? { voice: req.voice } : {}),
        ...(req.stylePrompt ? { stylePrompt: req.stylePrompt } : {}),
        ...(req.model ? { model: req.model } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      });
  }
}

export {
  AudioProviderPreExecutionError,
  DEFAULT_AUDIO_PROVIDER_TIMEOUT_MS,
  DEFAULT_FAL_BASE_URL,
  DEFAULT_FAL_MUSIC_MODEL,
  DEFAULT_FAL_SFX_MODEL,
  DEFAULT_MINIMAX_BASE_URL,
  DEFAULT_MINIMAX_MUSIC_MODEL,
  DEFAULT_MINIMAX_TTS_MODEL,
  DEFAULT_MINIMAX_VOICE_ID,
  DEFAULT_OPENAI_COMPAT_MUSIC_MODEL,
  DEFAULT_OPENAI_COMPAT_SFX_MODEL,
  MAX_EXTERNAL_AUDIO_BYTES,
  generateAudioWithOpenAiCompat,
  generateMusicWithFal,
  generateMusicWithMiniMax,
  generateSfxWithFal,
  generateTtsWithMiniMax,
  type FalMusicRequest,
  type FalSfxRequest,
  type MiniMaxMusicRequest,
  type MiniMaxTtsRequest,
  type OpenAiCompatAudioRequest,
} from "./audio-providers.js";

export {
  DEFAULT_ELEVENLABS_BASE_URL,
  DEFAULT_ELEVENLABS_MUSIC_MODEL,
  DEFAULT_ELEVENLABS_SFX_MODEL,
  DEFAULT_ELEVENLABS_TTS_MODEL,
  DEFAULT_ELEVENLABS_VOICE_ID,
  estimateAudioBudgetSummary,
  generateMusicViaProtocol,
  generateMusicWithElevenLabs,
  generateSfxViaProtocol,
  generateSfxWithElevenLabs,
  generateTtsWithElevenLabs,
  type AudioBudgetSummary,
  type ElevenLabsMusicRequest,
  type ElevenLabsSfxRequest,
  type ElevenLabsTtsRequest,
  type ProtocolMusicDispatchRequest,
  type ProtocolSfxDispatchRequest,
} from "./elevenlabs-audio.js";
