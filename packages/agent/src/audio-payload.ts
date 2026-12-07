import { MAX_EXTERNAL_AUDIO_BYTES, makeRedactedAudioError } from "./audio-network.js";

const MAX_BASE64_BYTES = Math.ceil(MAX_EXTERNAL_AUDIO_BYTES / 3) * 4;
export const MAX_BASE64_AUDIO_JSON_BYTES = MAX_BASE64_BYTES + 64 * 1024;
export const MAX_HEX_AUDIO_JSON_BYTES = MAX_EXTERNAL_AUDIO_BYTES * 2 + 64 * 1024;

export function decodeAudioBase64(raw: string, operation: string, apiKey?: string): Buffer {
  const text = raw.trim();
  const prefix = /^data:audio\/[a-z0-9.+-]+;base64,/i.exec(text);
  const clean = (prefix ? text.slice(prefix[0].length) : text).replace(/\s+/g, "");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const decodedLength = Math.floor((clean.length - padding) * 3 / 4);
  if (decodedLength === 0 || decodedLength > MAX_EXTERNAL_AUDIO_BYTES) {
    throw makeRedactedAudioError(`${operation} decoded audio size is empty or exceeds the 32 MiB limit`, apiKey);
  }
  if (clean.length > MAX_BASE64_BYTES || clean.length % 4 === 1 ||
      (padding > 0 && clean.length % 4 !== 0) || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw makeRedactedAudioError(`${operation} returned invalid base64 audio`, apiKey);
  }
  return Buffer.from(clean, "base64");
}
