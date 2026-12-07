import { synthesizeProceduralWavBuffer } from "@pressmake/core";
import {
  AUDIO_PRESETS,
  MAX_MEDIA_FILE_BYTES,
  MusicGenerationResultSchema,
  SfxGenerationResultSchema,
  TtsGenerationResultSchema,
  type AudioPresetId,
  type MusicAdapterProtocol,
  type MusicGenerationResult,
  type SfxAdapterProtocol,
  type SfxGenerationResult,
  type TtsGenerationResult,
} from "@pressmake/protocol";
import { isLoopbackBaseUrl } from "./provider-registry.js";
import { normalizeMediaProviderBaseUrl, redactMediaProviderText } from "./media-network.js";
import {
  generateAudioWithOpenAiCompat,
  generateMusicWithFal,
  generateMusicWithMiniMax,
  generateSfxWithFal,
} from "./audio-providers.js";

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
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface AudioBudgetSummary {
  bytes: number;
  kb: number;
  mediaType: "audio/wav" | "audio/mpeg";
  bitrateKbps: number;
  budgetStatus: "ok" | "warn" | "heavy";
  recommendation?: string;
}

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

export class ElevenLabsPreExecutionError extends Error {}

function buildElevenLabsHeaders(baseUrl: string, rawApiKey?: string): { apiKey: string; headers: Record<string, string> } {
  const apiKey = rawApiKey?.trim() || "";
  if (!apiKey && !isLoopbackBaseUrl(baseUrl)) {
    throw new ElevenLabsPreExecutionError("ElevenLabs API key (xi-api-key) is required for non-loopback endpoints");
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
  const safe = (text: string) => redactMediaProviderText(text.trim(), [apiKey]).slice(0, 400);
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

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  apiKey?: string,
  label = "ElevenLabs audio",
): Promise<Buffer> {
  const lenHeader = response.headers.get("content-length");
  if (lenHeader) {
    const parsedLen = Number.parseInt(lenHeader, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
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
  return buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0;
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

async function requestElevenLabsAudio(params: {
  operation: string;
  provider: string;
  baseUrl?: string;
  path: string;
  apiKey?: string;
  body: Record<string, unknown>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{
  bytesBase64: string;
  mediaType: "audio/wav" | "audio/mpeg";
  sampleRate: number;
  durationSec: number;
}> {
  const rawApiKey = params.apiKey?.trim() || "";
  if (params.signal?.aborted) {
    throw makeRedactedError(`${params.operation} aborted`, rawApiKey, params.signal.reason);
  }
  let baseUrl: string;
  try {
    baseUrl = normalizeMediaProviderBaseUrl(params.baseUrl?.trim() || DEFAULT_ELEVENLABS_BASE_URL);
  } catch {
    throw new ElevenLabsPreExecutionError("ElevenLabs base URL must use HTTPS or loopback HTTP and contain no credentials, query or fragment");
  }
  const { apiKey, headers } = buildElevenLabsHeaders(baseUrl, rawApiKey);
  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const signal = combineSignal(params.signal, params.timeoutMs ?? DEFAULT_ELEVENLABS_TIMEOUT_MS);
  const url = `${baseUrl}${params.path}?output_format=${ELEVENLABS_OUTPUT_FORMAT}`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      redirect: "manual",
      headers,
      body: JSON.stringify(params.body),
      signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw makeRedactedError(`${params.operation} request failed (${params.provider}): ${msg}`, apiKey, err);
  }

  if ((response.status >= 300 && response.status < 400) || response.redirected) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${params.operation} refused an API redirect (HTTP ${response.status})`);
  }
  if (!response.ok) {
    const rawText = await readBoundedResponseBytes(response, 64 * 1024, apiKey, params.operation)
      .then((bytes) => bytes.toString("utf8"), () => "");
    let parsed: unknown = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    const detail = extractElevenLabsErrorDetail(rawText, parsed, apiKey);
    const message = redactMediaProviderText(
      `${params.operation} failed (${params.provider}, HTTP ${response.status}): ${detail}`, [apiKey],
    );
    if ([400, 401, 403, 422].includes(response.status)) throw new ElevenLabsPreExecutionError(message);
    throw new Error(message);
  }

  const audioBytes = await readBoundedResponseBytes(
    response,
    MAX_MEDIA_FILE_BYTES,
    apiKey,
    params.operation,
  );
  if (audioBytes.byteLength === 0) {
    throw makeRedactedError(`${params.operation} (${params.provider}) returned empty audio body`, apiKey);
  }

  if (isWavBufferLocal(audioBytes)) {
    const info = inspectWavBufferLocal(audioBytes, 44100);
    return {
      bytesBase64: audioBytes.toString("base64"),
      mediaType: "audio/wav",
      sampleRate: info.sampleRate,
      durationSec: info.durationSec,
    };
  }

  if (isMp3BufferLocal(audioBytes)) {
    const info = inspectMp3BufferLocal(audioBytes);
    return {
      bytesBase64: audioBytes.toString("base64"),
      mediaType: "audio/mpeg",
      sampleRate: info.sampleRate,
      durationSec: info.durationSec,
    };
  }

  const contentType = (response.headers.get("content-type") ?? "").trim() || "unknown";
  throw makeRedactedError(
    `${params.operation} (${params.provider}) returned invalid binary audio payload (expected MP3 or WAV header, got content-type="${contentType}")`,
    apiKey,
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
    throw makeRedactedError("ElevenLabs TTS text must not be empty", apiKey);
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
    provider: redactMediaProviderText(provider, [apiKey]),
    model: redactMediaProviderText(modelId, [apiKey]),
    voice,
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
    throw makeRedactedError("ElevenLabs SFX prompt must not be empty", apiKey);
  }
  if (req.durationSec !== undefined && (!Number.isFinite(req.durationSec) || req.durationSec < 0.5 || req.durationSec > 30)) {
    throw makeRedactedError("ElevenLabs SFX durationSec must be between 0.5 and 30 seconds", apiKey);
  }
  if (req.promptInfluence !== undefined && (!Number.isFinite(req.promptInfluence) || req.promptInfluence < 0 || req.promptInfluence > 1)) {
    throw makeRedactedError("ElevenLabs SFX promptInfluence must be between 0 and 1", apiKey);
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
    provider: redactMediaProviderText(provider, [apiKey]),
    model: redactMediaProviderText(modelId, [apiKey]),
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
    throw makeRedactedError("ElevenLabs Music prompt must not be empty", apiKey);
  }
  if (req.durationSec !== undefined && (!Number.isFinite(req.durationSec) || req.durationSec < 3 || req.durationSec > 600)) {
    throw makeRedactedError("ElevenLabs Music durationSec must be between 3 and 600 seconds", apiKey);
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
    provider: redactMediaProviderText(provider, [apiKey]),
    model: redactMediaProviderText(modelId, [apiKey]),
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
  mediaType: "audio/wav" | "audio/mpeg",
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
        : "MP3 asset exceeds 1.5 MiB web audio budget; shorten loop duration or target 96-128 kbps for faster initial load.";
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
        : "Moderate MP3 footprint (>512 KiB); consider shorter seamless loops when targeting fast mobile loads.";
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
