import type { AudioAssetMediaType } from "./media.js";

type Timing = { sampleRate: number; durationSec: number };
type AudioInfo = Timing & { mediaType: AudioAssetMediaType };
export type DecodedAudioPayload = AudioInfo & { bytes: Buffer };

function readWaveTiming(bytes: Buffer): Timing | undefined {
  if (bytes.length < 44 || bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WAVE") {
    return undefined;
  }
  const end = bytes.readUInt32LE(4) + 8;
  if (end > bytes.length) return undefined;
  let sampleRate = 0;
  let byteRate = 0;
  let dataSize = 0;
  for (let offset = 12; offset + 8 <= end;) {
    const name = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > end) return undefined;
    if (name === "fmt " && size >= 16) {
      sampleRate = bytes.readUInt32LE(start + 4);
      byteRate = bytes.readUInt32LE(start + 8);
    }
    if (name === "data") dataSize = size;
    if (sampleRate > 0 && byteRate > 0 && dataSize > 0) {
      return { sampleRate, durationSec: dataSize / byteRate };
    }
    offset = start + size + (size % 2);
  }
  return undefined;
}

const MPEG1_RATES = [44100, 48000, 32000];
const MPEG1_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function readMp3Frame(bytes: Buffer, offset: number) {
  if (offset + 4 > bytes.length || bytes[offset] !== 0xff) return undefined;
  const flags = bytes[offset + 1]!;
  const timing = bytes[offset + 2]!;
  if ((flags & 0xe6) !== 0xe2) return undefined;
  const version = (flags >> 3) & 3;
  const rateIndex = (timing >> 2) & 3;
  const bitrateIndex = timing >> 4;
  if (version === 1 || rateIndex === 3 || bitrateIndex === 0 || bitrateIndex === 15) return undefined;
  const sampleRate = MPEG1_RATES[rateIndex]! / (version === 3 ? 1 : version === 2 ? 2 : 4);
  const bitrate = (version === 3 ? MPEG1_KBPS : MPEG2_KBPS)[bitrateIndex]!;
  const samples = version === 3 ? 1152 : 576;
  const size = Math.floor((bitrate * 125 * samples) / sampleRate) + ((timing >> 1) & 1);
  return offset + size <= bytes.length ? { sampleRate, samples, size, version } : undefined;
}

function readMp3Timing(bytes: Buffer): Timing | undefined {
  let offset = 0;
  if (bytes.toString("latin1", 0, 3) === "ID3") {
    if (bytes.length < 10 || ![2, 3, 4].includes(bytes[3]!) || bytes[4] === 0xff) return undefined;
    let size = 0;
    for (const byte of bytes.subarray(6, 10)) {
      if (byte >= 128) return undefined;
      size = size * 128 + byte;
    }
    offset = 10 + size + (bytes[3] === 4 && (bytes[5]! & 0x10) !== 0 ? 10 : 0);
  }
  const first = readMp3Frame(bytes, offset);
  if (!first) return undefined;
  // A Xing/Info header sits after channel side information and can use a different bitrate.
  const mono = (bytes[offset + 3]! >> 6) === 3;
  const sideInfoSize = first.version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
  const crcSize = (bytes[offset + 1]! & 1) === 0 ? 2 : 0;
  const infoStart = offset + 4 + crcSize + sideInfoSize;
  const label = bytes.toString("latin1", infoStart, Math.min(infoStart + 4, offset + first.size));
  const metadataFrame = label === "Xing" || label === "Info";
  let samples = metadataFrame ? 0 : first.samples;
  for (offset += first.size; offset + 4 <= bytes.length;) {
    const frame = readMp3Frame(bytes, offset);
    if (!frame || frame.sampleRate !== first.sampleRate) break;
    samples += frame.samples;
    offset += frame.size;
  }
  return samples > 0 ? { sampleRate: first.sampleRate, durationSec: samples / first.sampleRate } : undefined;
}

function readFlacTiming(bytes: Buffer): Timing | undefined {
  if (bytes.length < 44 || bytes.toString("latin1", 0, 4) !== "fLaC" ||
      (bytes[4]! & 0x7f) !== 0 || bytes.readUIntBE(5, 3) !== 34) return undefined;
  const sampleRate = bytes.readUIntBE(18, 3) >> 4;
  const samples = bytes.readUIntBE(21, 5) % (2 ** 36);
  let offset = 4;
  while (offset + 4 <= bytes.length) {
    const last = (bytes[offset]! & 0x80) !== 0;
    offset += 4 + bytes.readUIntBE(offset + 1, 3);
    if (last) {
      if (sampleRate === 0 || offset + 2 > bytes.length ||
          bytes[offset] !== 0xff || (bytes[offset + 1]! & 0xfe) !== 0xf8) return undefined;
      return { sampleRate, durationSec: samples / sampleRate };
    }
  }
  return undefined;
}

function readOggTiming(bytes: Buffer): Timing | undefined {
  let sampleRate = 0;
  let preSkip = 0;
  let pcmEnd = 0;
  let serial = 0;
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 27 > bytes.length || bytes.toString("latin1", offset, offset + 4) !== "OggS" ||
        bytes[offset + 4] !== 0) return undefined;
    const start = offset + 27 + bytes[offset + 26]!;
    let end = start;
    if (start > bytes.length) return undefined;
    for (let i = offset + 27; i < start; i++) end += bytes[i]!;
    if (end > bytes.length) return undefined;
    if (offset === 0) {
      if ((bytes[offset + 5]! & 2) === 0) return undefined;
      serial = bytes.readUInt32LE(offset + 14);
      if (end - start >= 19 && bytes.toString("latin1", start, start + 8) === "OpusHead") {
        sampleRate = 48000;
        preSkip = bytes.readUInt16LE(start + 10);
      } else if (end - start >= 30 && bytes.toString("latin1", start, start + 7) === "\x01vorbis") {
        sampleRate = bytes.readUInt32LE(start + 12);
      }
      if (sampleRate === 0) return undefined;
    }
    if (bytes.readUInt32LE(offset + 14) === serial) {
      const granule = bytes.readBigInt64LE(offset + 6);
      if (granule >= 0 && granule <= Number.MAX_SAFE_INTEGER) pcmEnd = Number(granule);
    }
    offset = end;
  }
  return pcmEnd > preSkip ? { sampleRate, durationSec: (pcmEnd - preSkip) / sampleRate } : undefined;
}

function* mp4Boxes(bytes: Buffer, start: number, end: number) {
  for (let offset = start; offset + 8 <= end;) {
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    let size = bytes.readUInt32BE(offset);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end || bytes.readUInt32BE(offset + 8) !== 0) return;
      header = 16;
      size = bytes.readUInt32BE(offset + 12);
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) return;
    yield { type, start: offset + header, end: offset + size };
    offset += size;
  }
}

function readMp4Timing(bytes: Buffer): Timing | undefined {
  if (bytes.length < 16 || bytes.toString("latin1", 4, 8) !== "ftyp") return undefined;
  let timing: Timing | undefined;
  let hasMediaData = false;
  for (const box of mp4Boxes(bytes, 0, bytes.length)) {
    if (box.type === "mdat") hasMediaData ||= box.end > box.start;
    if (box.type !== "moov") continue;
    for (const track of mp4Boxes(bytes, box.start, box.end)) {
      if (track.type !== "trak") continue;
      for (const media of mp4Boxes(bytes, track.start, track.end)) {
        if (media.type !== "mdia") continue;
        let audioTrack = false;
        let mediaTiming: Timing | undefined;
        for (const field of mp4Boxes(bytes, media.start, media.end)) {
          const size = field.end - field.start;
          if (field.type === "hdlr" && size >= 12) {
            const handler = bytes.toString("latin1", field.start + 8, field.start + 12);
            if (handler === "vide") return undefined;
            audioTrack = handler === "soun";
          } else if (field.type === "mdhd") {
            const version = bytes[field.start];
            if ((version !== 0 && version !== 1) || size < (version === 1 ? 32 : 20)) continue;
            const offset = field.start + (version === 1 ? 20 : 12);
            const sampleRate = bytes.readUInt32BE(offset);
            const samples = version === 1 ? Number(bytes.readBigUInt64BE(offset + 4)) : bytes.readUInt32BE(offset + 4);
            if (sampleRate > 0) mediaTiming = { sampleRate, durationSec: samples / sampleRate };
          }
        }
        if (audioTrack && mediaTiming) timing ??= mediaTiming;
      }
    }
  }
  return hasMediaData ? timing : undefined;
}

/** Check audio container headers and read timing without decoding or trusting a MIME header. */
export function probeAudioAsset(bytes: Buffer): DecodedAudioPayload | undefined {
  const formats = [
    ["audio/wav", readWaveTiming],
    ["audio/mpeg", readMp3Timing],
    ["audio/ogg", readOggTiming],
    ["audio/flac", readFlacTiming],
    ["audio/mp4", readMp4Timing],
  ] as const;
  for (const [mediaType, read] of formats) {
    const timing = read(bytes);
    if (timing) return { bytes, mediaType, ...timing };
  }
  return undefined;
}
