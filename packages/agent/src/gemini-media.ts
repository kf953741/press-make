import {
  cancelAudioBody,
  isAudioPreConnectError,
  makeAudioPreExecutionError,
  MAX_EXTERNAL_AUDIO_BYTES,
  readBoundedAudioBody,
  requestAudioHttp,
} from "./audio-network.js";
import { tagAudioProviderError } from "./audio-intent-policy.js";
import { decodeAudioBase64, MAX_BASE64_AUDIO_JSON_BYTES } from "./audio-payload.js";
import { probeAudioAsset } from "@pressmake/protocol/node";
import { MediaGenerationHttpError, redactMediaProviderText } from "./media-network.js";
import {
  TtsGenerationResultSchema,
  type TtsGenerationResult,
  type TtsSpeakerSpec,
} from "@pressmake/protocol";
import { sniffImageMediaType } from "./codex/images.js";
import {
  buildTransparentAssetPrompt,
  resolveImageModelCapability,
} from "./ui-image-models.js";

export const DEFAULT_GEMINI_IMAGE_MODEL = "gemini-2.5-flash-image";
export const DEFAULT_GEMINI_TTS_MODEL = "gemini-3.1-flash-tts-preview";
export const FALLBACK_GEMINI_TTS_MODEL = "gemini-2.5-flash-preview-tts";
export const DEFAULT_GEMINI_TTS_VOICE = "Sadaltager";

const GEMINI_API_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const MAX_GEMINI_REFERENCE_IMAGES = 6;
const MAX_GEMINI_IMAGE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MEDIA_TIMEOUT_MS = 120_000;

export type GeminiAspectRatio = "1:1" | "16:9" | "9:16" | "4:3" | "3:4";
export type GeminiImageMediaType = "image/png" | "image/jpeg" | "image/webp";

export interface GeminiReferenceImageInput {
  dataBase64?: string;
  bytesBase64?: string;
  mediaType?: GeminiImageMediaType;
  role?: string;
}

export interface GeminiImageGenerateRequest {
  apiKey: string;
  prompt: string;
  model?: string;
  aspectRatio?: GeminiAspectRatio;
  referenceImages?: readonly GeminiReferenceImageInput[];
  transparentBackground?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface GeminiImageGenerateResult {
  bytes: Buffer;
  bytesBase64: string;
  mediaType: GeminiImageMediaType;
  provider: "google";
  model: string;
  costUsd: number;
  text?: string;
}

export interface GeminiTtsGenerateRequest {
  apiKey: string;
  text: string;
  voice?: string;
  stylePrompt?: string;
  model?: string;
  speakers?: readonly TtsSpeakerSpec[];
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface GeminiInlineDataPart {
  mimeType?: string;
  mime_type?: string;
  data?: string;
}

interface GeminiContentPart {
  text?: string;
  inlineData?: GeminiInlineDataPart;
  inline_data?: GeminiInlineDataPart;
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: GeminiContentPart[];
    };
    finishReason?: string;
    finishMessage?: string;
  }>;
  promptFeedback?: {
    blockReason?: string;
    blockReasonMessage?: string;
  };
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
}

function makeRedactedError(message: string, apiKey: string, cause?: unknown): Error {
  const safeMsg = redactMediaProviderText(message, [apiKey]);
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

function normalizeDeclaredImageMimeType(raw?: string): GeminiImageMediaType | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase().split(";")[0]?.trim();
  if (lower === "image/png") return "image/png";
  if (lower === "image/jpeg" || lower === "image/jpg") return "image/jpeg";
  if (lower === "image/webp") return "image/webp";
  return null;
}

function normalizeReferenceImage(
  ref: GeminiReferenceImageInput,
  apiKey: string,
): { mimeType: GeminiImageMediaType; data: string } {
  const rawB64 = (ref.bytesBase64 ?? ref.dataBase64 ?? "").trim();
  if (!rawB64) {
    throw makeRedactedError("Gemini reference image is missing base64 data", apiKey);
  }
  const dataUrlMatch = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(rawB64);
  const cleanB64 = (dataUrlMatch ? dataUrlMatch[2]! : rawB64).replace(/\s+/g, "");
  if (
    cleanB64.length === 0 ||
    cleanB64.length > Math.ceil(MAX_GEMINI_IMAGE_BYTES / 3) * 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)
  ) {
    throw makeRedactedError("Invalid or oversized Gemini reference image base64", apiKey);
  }
  const bytes = Buffer.from(cleanB64, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_GEMINI_IMAGE_BYTES) {
    throw makeRedactedError("Gemini reference image exceeds allowed byte budget", apiKey);
  }
  const sniffed = sniffImageMediaType(bytes);
  const declared =
    normalizeDeclaredImageMimeType(ref.mediaType) ??
    normalizeDeclaredImageMimeType(dataUrlMatch?.[1]);
  const mimeType = sniffed ?? declared;
  if (!mimeType) {
    throw makeRedactedError("Unsupported Gemini reference image format (requires PNG, JPEG, or WebP)", apiKey);
  }
  return { mimeType, data: cleanB64 };
}

function getInlineData(part: GeminiContentPart): { mimeType?: string; data: string } | null {
  const inline = part.inlineData ?? part.inline_data;
  if (!inline || typeof inline.data !== "string" || !inline.data.trim()) return null;
  const mimeType = typeof inline.mimeType === "string"
    ? inline.mimeType
    : typeof inline.mime_type === "string"
      ? inline.mime_type
      : undefined;
  return {
    ...(mimeType ? { mimeType } : {}),
    data: inline.data.replace(/\s+/g, ""),
  };
}

function extractApiErrorDetail(rawBody: string, parsed: GeminiGenerateContentResponse | null): string {
  const message = parsed?.error?.message;
  return (typeof message === "string" && message.trim()) || rawBody.trim() || "empty response body";
}

/**
 * Parses `rate=<hz>` from Gemini audio MIME types such as `audio/L16;codec=pcm;rate=24000`.
 */
export function parsePcmSampleRate(mimeType?: string, defaultRate = 24000): number {
  if (!mimeType) return defaultRate;
  const match = /\brate=(\d+)/i.exec(mimeType);
  if (!match) return defaultRate;
  const parsed = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(parsed) || parsed < 8000 || parsed > 192000) {
    return defaultRate;
  }
  return parsed;
}

/**
 * Wraps raw signed 16-bit little-endian mono PCM bytes into a standard 44-byte RIFF/WAVE buffer.
 * Pure Node.js with zero external binary (e.g. ffmpeg) dependency.
 */
export function wrapPcm16LeToWav(pcmBytes: Uint8Array, sampleRate = 24000, channels = 1): Buffer {
  const dataBytes = pcmBytes.byteLength;
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const buf = Buffer.allocUnsafe(44 + dataBytes);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  Buffer.from(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength).copy(buf, 44);
  return buf;
}

/**
 * BYOK Google Gemini native image generation (`generateContent` with `IMAGE` modality).
 * Security: API key is strictly passed in the `x-goog-api-key` request header (NEVER in the URL query)
 * and redacted from all thrown errors.
 */
export async function generateImageWithGemini(
  req: GeminiImageGenerateRequest,
): Promise<GeminiImageGenerateResult> {
  const apiKey = req.apiKey?.trim() ?? "";
  if (!apiKey) {
    throw new Error("Gemini API Key is required for image generation");
  }
  const rawPrompt = req.prompt?.trim() ?? "";
  if (!rawPrompt) {
    throw makeRedactedError("Image generation prompt must not be empty", apiKey);
  }
  if (req.signal?.aborted) {
    throw makeRedactedError("Gemini image generation aborted", apiKey, req.signal.reason);
  }

  const model = req.model?.trim() || DEFAULT_GEMINI_IMAGE_MODEL;
  const fetchFn = req.fetchImpl ?? globalThis.fetch;
  const refs = (req.referenceImages ?? []).slice(0, MAX_GEMINI_REFERENCE_IMAGES);
  const parts: Array<Record<string, unknown>> = [];
  for (const ref of refs) {
    const normalized = normalizeReferenceImage(ref, apiKey);
    parts.push({
      inlineData: {
        mimeType: normalized.mimeType,
        data: normalized.data,
      },
    });
  }

  const capability = resolveImageModelCapability("google", model);
  const effectivePrompt = req.transparentBackground
    ? buildTransparentAssetPrompt(rawPrompt, { supportsNativeAlpha: capability.supportsNativeAlpha })
    : rawPrompt;
  parts.push({ text: effectivePrompt });

  const generationConfig: Record<string, unknown> = {
    responseModalities: ["IMAGE", "TEXT"],
    ...(req.aspectRatio ? { imageConfig: { aspectRatio: req.aspectRatio } } : {}),
  };

  const url = `${GEMINI_API_BASE_URL}/models/${encodeURIComponent(model)}:generateContent`;
  const signal = combineSignal(req.signal, req.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig,
      }),
      signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw makeRedactedError(`Gemini image request failed: ${msg}`, apiKey, err);
  }

  const rawText = await response.text().catch(() => "");
  let parsed: GeminiGenerateContentResponse | null = null;
  try {
    parsed = rawText ? (JSON.parse(rawText) as GeminiGenerateContentResponse) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const detail = redactMediaProviderText(extractApiErrorDetail(rawText, parsed), [apiKey]).slice(0, 400);
    throw new MediaGenerationHttpError(
      `Gemini image generation failed (HTTP ${response.status}): ${detail}`,
      response.status,
      apiKey,
    );
  }

  if (!parsed) {
    throw makeRedactedError("Gemini image generation returned non-JSON response", apiKey);
  }

  const textSnippets: string[] = [];
  for (const candidate of parsed.candidates ?? []) {
    for (const part of candidate.content?.parts ?? []) {
      if (typeof part.text === "string" && part.text.trim()) {
        textSnippets.push(part.text.trim());
      }
      const inline = getInlineData(part);
      if (!inline) continue;
      const bytes = Buffer.from(inline.data, "base64");
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_GEMINI_IMAGE_BYTES) continue;
      const sniffed = sniffImageMediaType(bytes);
      const declared = normalizeDeclaredImageMimeType(inline.mimeType);
      const mediaType = sniffed ?? declared;
      if (!mediaType) continue;
      return {
        bytes,
        bytesBase64: bytes.toString("base64"),
        mediaType,
        provider: "google",
        model,
        costUsd: 0,
        ...(textSnippets.length ? { text: textSnippets.join("\n") } : {}),
      };
    }
  }

  const blockReason = parsed.promptFeedback?.blockReason;
  const finishReason = parsed.candidates?.[0]?.finishReason;
  const reason = blockReason
    ? `blocked (${blockReason})`
    : finishReason && finishReason !== "STOP"
      ? `finishReason=${finishReason}`
      : textSnippets.length
        ? redactMediaProviderText(textSnippets[0]!, [apiKey]).slice(0, 200)
        : "no inline image part returned";
  throw makeRedactedError(`Gemini image generation produced no image: ${reason}`, apiKey);
}

function isModelNotFoundResponse(status: number, detail: string): boolean {
  if (status === 404) return true;
  if (status === 400 && /\bnot\s+found\b|\bunknown\s+model\b|models\/[^\s]+.*not\s+(?:found|supported)/i.test(detail)) {
    return true;
  }
  return false;
}

/**
 * BYOK Google Gemini Text-to-Speech (`generateContent` with `AUDIO` modality).
 * Automatically falls back from `gemini-3.1-flash-tts-preview` to `gemini-2.5-flash-preview-tts` on 404/model-not-found,
 * supports single-speaker and multi-speaker dialogues, and wraps raw PCM into a valid 44-byte RIFF/WAVE buffer in pure Node.
 */
export async function generateTtsWithGemini(
  req: GeminiTtsGenerateRequest,
): Promise<TtsGenerationResult> {
  const apiKey = req.apiKey?.trim() ?? "";
  if (!apiKey) {
    throw new Error("Gemini API Key is required for TTS generation");
  }
  const rawText = req.text?.trim() ?? "";
  if (!rawText) {
    throw makeRedactedError("TTS text must not be empty", apiKey);
  }
  if (req.signal?.aborted) {
    throw makeRedactedError("Gemini TTS generation aborted", apiKey, req.signal.reason);
  }

  const primaryModel = req.model?.trim() || DEFAULT_GEMINI_TTS_MODEL;
  const speakers = (req.speakers ?? [])
    .map((s) => ({ label: s.label.trim(), voice: s.voice.trim() }))
    .filter((s) => s.label.length > 0 && s.voice.length > 0);
  const isMultiSpeaker = speakers.length >= 2;
  const effectiveVoice =
    req.voice?.trim() ||
    (isMultiSpeaker ? speakers.map((s) => s.voice).join(",") : DEFAULT_GEMINI_TTS_VOICE);

  const stylePrefix = req.stylePrompt?.trim();
  const fullText = stylePrefix ? `${stylePrefix}\n\n${rawText}` : rawText;

  const speechConfig = isMultiSpeaker
    ? {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: speakers.map((s) => ({
            speaker: s.label,
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: s.voice,
              },
            },
          })),
        },
      }
    : {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: effectiveVoice,
          },
        },
      };

  const payload = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: fullText }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig,
    },
  });

  const modelsToTry =
    primaryModel !== FALLBACK_GEMINI_TTS_MODEL
      ? [primaryModel, FALLBACK_GEMINI_TTS_MODEL]
      : [primaryModel];

  let lastError: Error | null = null;
  const signal = combineSignal(req.signal, req.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS);
  for (let i = 0; i < modelsToTry.length; i++) {
    const currentModel = modelsToTry[i]!;
    const url = `${GEMINI_API_BASE_URL}/models/${encodeURIComponent(currentModel)}:generateContent`;

    let response: Response;
    try {
      response = await requestAudioHttp(new URL(url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: payload,
        signal,
      }, undefined, req.fetchImpl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout =
        (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) ||
        signal.aborted;
      if (!isTimeout && isAudioPreConnectError(err)) {
        throw tagAudioProviderError(
          makeAudioPreExecutionError(`Gemini TTS request failed: ${msg}`, apiKey),
          { reasonCode: "network_error", confirmedNotExecuted: true },
        );
      }
      throw makeRedactedError(`Gemini TTS request failed: ${msg}`, apiKey, err);
    }

    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      cancelAudioBody(response);
      throw new Error("Gemini TTS refused an API redirect");
    }
    const bodyText = (await readBoundedAudioBody(response, {
      maxBytes: response.ok ? MAX_BASE64_AUDIO_JSON_BYTES : 64 * 1024, signal, label: "Gemini TTS",
    })).toString("utf8");
    let parsed: GeminiGenerateContentResponse | null = null;
    try {
      parsed = bodyText ? (JSON.parse(bodyText) as GeminiGenerateContentResponse) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const detail = extractApiErrorDetail(bodyText, parsed);
      const fallbackDetail = typeof parsed?.error?.message === "string" ? detail : detail.slice(0, 400);
      const canFallback =
        i + 1 < modelsToTry.length && isModelNotFoundResponse(response.status, fallbackDetail);
      if (canFallback) {
        continue;
      }
      const safeDetail = redactMediaProviderText(detail, [apiKey]).slice(0, 400);
      lastError = new MediaGenerationHttpError(
        `Gemini TTS failed (HTTP ${response.status}): ${safeDetail}`,
        response.status,
        apiKey,
      );
      throw lastError;
    }

    if (!parsed) {
      throw makeRedactedError("Gemini TTS returned non-JSON response", apiKey);
    }

    for (const candidate of parsed.candidates ?? []) {
      for (const part of candidate.content?.parts ?? []) {
        const inline = getInlineData(part);
        if (!inline) continue;
        if (inline.mimeType && !inline.mimeType.toLowerCase().startsWith("audio/")) {
          continue;
        }
        const rawBytes = decodeAudioBase64(inline.data, "Gemini TTS", apiKey);

        let wavBuffer: Buffer;
        let sampleRate: number;
        let durationSec: number;
        const info = probeAudioAsset(rawBytes);
        if (info?.mediaType === "audio/wav") {
          wavBuffer = rawBytes;
          sampleRate = info.sampleRate;
          durationSec = info.durationSec;
        } else {
          if (info || (inline.mimeType && !/^audio\/(?:l16|pcm)(?:;|$)/i.test(inline.mimeType)) ||
              rawBytes.byteLength % 2 !== 0 || rawBytes.byteLength + 44 > MAX_EXTERNAL_AUDIO_BYTES) {
            throw makeRedactedError("Gemini TTS returned invalid or oversized PCM audio", apiKey);
          }
          sampleRate = parsePcmSampleRate(inline.mimeType, 24000);
          wavBuffer = wrapPcm16LeToWav(rawBytes, sampleRate, 1);
          durationSec = rawBytes.byteLength / (sampleRate * 2);
        }

        return TtsGenerationResultSchema.parse({
          bytesBase64: wavBuffer.toString("base64"),
          mediaType: "audio/wav",
          sampleRate,
          durationSec,
          provider: "google",
          model: redactMediaProviderText(currentModel, [apiKey]),
          voice: redactMediaProviderText(effectiveVoice, [apiKey]),
          costUsd: 0,
        });
      }
    }

    const blockReason = parsed.promptFeedback?.blockReason;
    const finishReason = parsed.candidates?.[0]?.finishReason;
    const reason = blockReason
      ? `blocked (${blockReason})`
      : finishReason && finishReason !== "STOP"
        ? `finishReason=${finishReason}`
        : "no inline audio part returned";
    throw makeRedactedError(`Gemini TTS produced no audio: ${reason}`, apiKey);
  }

  throw lastError ?? makeRedactedError("Gemini TTS failed unexpectedly", apiKey);
}
