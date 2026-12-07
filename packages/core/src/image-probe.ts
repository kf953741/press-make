import { inflateSync } from "node:zlib";

export class ImageProbeError extends Error {
  readonly code = "INVALID_IMAGE_BYTES" as const;
  constructor(message: string) {
    super(message);
    this.name = "ImageProbeError";
  }
}

export interface ProbedImageInfo {
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  extension: ".png" | ".jpg" | ".webp";
  width: number;
  height: number;
  bytes: number;
}

interface ImageProbeOptions {
  maxDimension?: number;
  maxPixels?: number;
  stillOnly?: boolean;
}

export const MAX_IMAGE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_IMAGE_DIMENSION = 16_384;
export const MAX_IMAGE_PIXELS = 67_108_864; // 64 MP
const MAX_PNG_PIXEL_BYTES = 64 * 1024 * 1024;
const MAX_PNG_FILTER_ALLOWANCE_DIMENSION = 4096;
// 64 MiB decoded pixel budget + 64 KiB headroom for PNG scanline filter bytes
// (a valid 4096x4096 8-bit RGBA PNG inflates to 67,112,960 B non-interlaced or 67,116,544 B Adam7).
export const MAX_DECODED_IMAGE_BYTES = MAX_PNG_PIXEL_BYTES + 64 * 1024;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function assertValidDimensions(width: number, height: number, format: string, options: ImageProbeOptions): void {
  const maxDimension = Math.min(MAX_IMAGE_DIMENSION, options.maxDimension ?? Infinity);
  const maxPixels = Math.min(MAX_IMAGE_PIXELS, options.maxPixels ?? Infinity);
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    !(width <= maxDimension) ||
    !(height <= maxDimension) ||
    !(width * height <= maxPixels)
  ) {
    throw new ImageProbeError(
      `${format} image dimensions (${width}x${height}) exceed allowed bounds (max ${maxDimension}px / ${maxPixels}px^2)`,
    );
  }
}

function readUInt16BE(buf: Uint8Array, offset: number): number {
  return (buf[offset]! << 8) | buf[offset + 1]!;
}

function readUInt16LE(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8);
}

function readUInt24LE(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16);
}

function readUInt32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! << 24) >>> 0) +
    ((buf[offset + 1]! << 16) >>> 0) +
    ((buf[offset + 2]! << 8) >>> 0) +
    buf[offset + 3]!
  );
}

function readUInt32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! +
      (buf[offset + 1]! << 8) +
      (buf[offset + 2]! << 16) +
      ((buf[offset + 3]! << 24) >>> 0)) >>>
    0
  );
}

function asciiAt(buf: Uint8Array, offset: number, len: number): string {
  let out = "";
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(buf[offset + i]!);
  }
  return out;
}

function validateAndDecodePng(bytes: Uint8Array, options: ImageProbeOptions): ProbedImageInfo {
  if (bytes.byteLength < 33) {
    throw new ImageProbeError("Truncated PNG stream");
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let sawIhdr = false;
  let sawPlte = false;
  let plteEntries = 0;
  let sawIdat = false;
  let finishedIdat = false;
  let sawIend = false;
  const idatChunks: Uint8Array[] = [];

  const legalDepths: Record<number, number[]> = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16],
  };
  const channelsByColorType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

  let interlace = 0;
  while (pos + 12 <= bytes.byteLength) {
    const chunkLen = readUInt32BE(bytes, pos);
    const typeStart = pos + 4;
    const dataStart = pos + 8;
    const dataEnd = dataStart + chunkLen;
    const crcStart = dataEnd;
    const nextPos = crcStart + 4;

    if (chunkLen > bytes.byteLength || nextPos > bytes.byteLength) {
      throw new ImageProbeError("Corrupted PNG chunk length exceeds buffer bounds");
    }

    const expectedCrc = readUInt32BE(bytes, crcStart);
    const actualCrc = computeCrc32(bytes, typeStart, dataEnd);
    if (actualCrc !== expectedCrc) {
      throw new ImageProbeError(
        `PNG CRC-32 mismatch in chunk "${asciiAt(bytes, typeStart, 4)}"`,
      );
    }

    const type = asciiAt(bytes, typeStart, 4);
    if (options.stillOnly && (type === "acTL" || type === "fcTL" || type === "fdAT")) {
      throw new ImageProbeError("Animated PNG is not supported here");
    }
    for (let ti = 0; ti < 4; ti++) {
      const ch = bytes[typeStart + ti]!;
      const isAlpha = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
      if (!isAlpha) {
        throw new ImageProbeError(`Invalid non-ASCII PNG chunk type "${type}"`);
      }
    }
    if (!sawIhdr) {
      if (type !== "IHDR" || chunkLen !== 13) {
        throw new ImageProbeError("PNG must start with 13-byte IHDR chunk");
      }
      width = readUInt32BE(bytes, dataStart);
      height = readUInt32BE(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filter = bytes[dataStart + 11]!;
      interlace = bytes[dataStart + 12]!;
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        throw new ImageProbeError("Invalid PNG IHDR compression/filter/interlace method");
      }
      if (!channelsByColorType[colorType] || !legalDepths[colorType]?.includes(bitDepth)) {
        throw new ImageProbeError(`Unsupported PNG colorType=${colorType} bitDepth=${bitDepth}`);
      }
      assertValidDimensions(width, height, "PNG", options);
      sawIhdr = true;
    } else if (type === "IHDR") {
      throw new ImageProbeError("Duplicate PNG IHDR chunk");
    } else if (type === "PLTE") {
      if (sawPlte) {
        throw new ImageProbeError("Duplicate PNG PLTE chunk");
      }
      if (sawIdat) {
        throw new ImageProbeError("PNG PLTE chunk must appear before IDAT");
      }
      if (colorType === 0 || colorType === 4) {
        throw new ImageProbeError(`PNG PLTE chunk is forbidden for grayscale colorType=${colorType}`);
      }
      if (chunkLen === 0 || chunkLen % 3 !== 0) {
        throw new ImageProbeError(`Invalid PNG PLTE chunk length ${chunkLen} (must be positive multiple of 3)`);
      }
      const entries = chunkLen / 3;
      const maxEntries = colorType === 3 ? Math.min(256, 1 << bitDepth) : 256;
      if (entries > maxEntries) {
        throw new ImageProbeError(
          `PNG PLTE entry count ${entries} exceeds maximum ${maxEntries} for colorType=${colorType} bitDepth=${bitDepth}`,
        );
      }
      sawPlte = true;
      plteEntries = entries;
    } else if (type === "IDAT") {
      if (finishedIdat) {
        throw new ImageProbeError("PNG IDAT chunks must be consecutive");
      }
      if (colorType === 3 && !sawPlte) {
        throw new ImageProbeError("Indexed-color PNG (colorType=3) requires a PLTE chunk before IDAT");
      }
      sawIdat = true;
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      if (chunkLen !== 0) {
        throw new ImageProbeError("Invalid non-empty PNG IEND chunk");
      }
      sawIend = true;
      pos = nextPos;
      break;
    } else {
      // W3C PNG §5.4: Bit 5 (0x20) of first type byte is 0 for CRITICAL chunks; unknown critical chunks MUST be rejected!
      if ((bytes[typeStart]! & 0x20) === 0) {
        throw new ImageProbeError(`Unknown critical PNG chunk "${type}"`);
      }
      if (sawIdat) {
        finishedIdat = true;
      }
    }
    pos = nextPos;
  }

  if (!sawIhdr || !sawIend || idatChunks.length === 0) {
    throw new ImageProbeError("Incomplete PNG: requires valid IHDR, at least one IDAT, and IEND");
  }
  if (options.stillOnly && pos !== bytes.byteLength) throw new ImageProbeError("Unexpected data after PNG IEND");
  if (colorType === 3 && !sawPlte) {
    throw new ImageProbeError("Indexed-color PNG (colorType=3) missing required PLTE chunk");
  }

  const channels = channelsByColorType[colorType]!;
  const bitsPerPixel = channels * bitDepth;
  const rowByteLen = (w: number) => Math.ceil((w * bitsPerPixel) / 8);

  let expectedRawBytes = 0;
  const passLayouts: Array<{ width: number; height: number; dataLen: number }> = [];
  if (interlace === 0) {
    const dataLen = rowByteLen(width);
    expectedRawBytes = (dataLen + 1) * height;
    passLayouts.push({ width, height, dataLen });
  } else {
    // Adam7 7-pass interlace scanline layout
    const passes: ReadonlyArray<[number, number, number, number]> = [
      [0, 0, 8, 8],
      [4, 0, 8, 8],
      [0, 4, 4, 8],
      [2, 0, 4, 4],
      [0, 2, 2, 4],
      [1, 0, 2, 2],
      [0, 1, 1, 2],
    ];
    for (const [x0, y0, dx, dy] of passes) {
      const pw = Math.ceil((width - x0) / dx);
      const ph = Math.ceil((height - y0) / dy);
      if (pw > 0 && ph > 0) {
        const dataLen = rowByteLen(pw);
        expectedRawBytes += (dataLen + 1) * ph;
        passLayouts.push({ width: pw, height: ph, dataLen });
      }
    }
  }

  // Preserve the previous raw-byte limit on larger source images. For up to 4K,
  // allow only the filter bytes declared by the scanline layout above the pixel budget.
  const filterBytes = width <= MAX_PNG_FILTER_ALLOWANCE_DIMENSION && height <= MAX_PNG_FILTER_ALLOWANCE_DIMENSION
    ? passLayouts.reduce((rows, pass) => rows + pass.height, 0)
    : 0;
  const rawByteLimit = Math.min(MAX_DECODED_IMAGE_BYTES, MAX_PNG_PIXEL_BYTES + filterBytes);
  if (expectedRawBytes <= 0 || expectedRawBytes > rawByteLimit) {
    throw new ImageProbeError(
      `Decoded PNG raw buffer (${expectedRawBytes}B) exceeds limit (${rawByteLimit}B)`,
    );
  }

  const idatTotal = idatChunks.reduce((acc, c) => acc + c.byteLength, 0);
  const merged = Buffer.allocUnsafe(idatTotal);
  let off = 0;
  for (const c of idatChunks) {
    merged.set(c, off);
    off += c.byteLength;
  }

  let inflated: Buffer;
  try {
    inflated = inflateSync(merged, { maxOutputLength: expectedRawBytes });
  } catch (err) {
    throw new ImageProbeError(
      `Corrupted or oversized PNG IDAT zlib payload: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (inflated.byteLength !== expectedRawBytes) {
    throw new ImageProbeError(
      `PNG pixel payload length mismatch: inflated ${inflated.byteLength}B !== expected ${expectedRawBytes}B`,
    );
  }

  // Validate EVERY scanline filter byte (0..4 per PNG spec §9) and for indexed PNGs (colorType=3)
  // unfilter scanlines (bpp=1) and verify every decoded palette index lies within [0, plteEntries - 1]!
  let cursor = 0;
  let globalRow = 0;
  for (const pass of passLayouts) {
    const prevRecon = colorType === 3 ? new Uint8Array(pass.dataLen) : null;
    const curRecon = colorType === 3 ? new Uint8Array(pass.dataLen) : null;
    for (let y = 0; y < pass.height; y++) {
      const filterType = inflated[cursor]!;
      if (filterType > 4) {
        throw new ImageProbeError(
          `Invalid PNG scanline filter type ${filterType} at row ${globalRow} (expected 0..4)`,
        );
      }
      cursor += 1;
      if (colorType === 3 && prevRecon && curRecon) {
        for (let i = 0; i < pass.dataLen; i++) {
          const raw = inflated[cursor + i]!;
          const a = i >= 1 ? curRecon[i - 1]! : 0;
          const b = prevRecon[i]!;
          const c = i >= 1 ? prevRecon[i - 1]! : 0;
          let recon = raw;
          if (filterType === 1) recon = (raw + a) & 0xff;
          else if (filterType === 2) recon = (raw + b) & 0xff;
          else if (filterType === 3) recon = (raw + ((a + b) >> 1)) & 0xff;
          else if (filterType === 4) {
            const p = a + b - c;
            const pa = Math.abs(p - a);
            const pb = Math.abs(p - b);
            const pc = Math.abs(p - c);
            const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            recon = (raw + pr) & 0xff;
          }
          curRecon[i] = recon;
        }
        // Verify every pixel's palette index < plteEntries
        const pixelsPerByte = 8 / bitDepth;
        const mask = (1 << bitDepth) - 1;
        for (let px = 0; px < pass.width; px++) {
          const byteIdx = Math.floor(px / pixelsPerByte);
          const shift = 8 - bitDepth * ((px % pixelsPerByte) + 1);
          const palIdx = (curRecon[byteIdx]! >>> shift) & mask;
          if (palIdx >= plteEntries) {
            throw new ImageProbeError(
              `Indexed PNG pixel palette index ${palIdx} out of bounds (PLTE has ${plteEntries} entries)`,
            );
          }
        }
        prevRecon.set(curRecon);
      }
      cursor += pass.dataLen;
      globalRow++;
    }
  }

  return {
    mediaType: "image/png",
    extension: ".png",
    width,
    height,
    bytes: bytes.byteLength,
  };
}

function readWebpFrame(chunk: string, payload: Uint8Array): { width: number; height: number } {
  if (chunk === "VP8L") {
    if (payload.length < 5 || payload[0] !== 0x2f) throw new ImageProbeError("Corrupted WebP VP8L header");
    const bits = readUInt32LE(payload, 1);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8 ") {
    if (payload.length < 10 || payload[3] !== 0x9d || payload[4] !== 0x01 || payload[5] !== 0x2a) {
      throw new ImageProbeError("Corrupted WebP VP8 keyframe start code");
    }
    return { width: readUInt16LE(payload, 6) & 0x3fff, height: readUInt16LE(payload, 8) & 0x3fff };
  }
  throw new ImageProbeError(`Unsupported WebP chunk type: ${chunk}`);
}

function validateStillWebp(bytes: Uint8Array, riffEnd: number, width: number, height: number): void {
  if (riffEnd !== bytes.length) throw new ImageProbeError("Invalid WebP RIFF length");
  let offset = 12;
  let foundFrame = false;
  while (offset + 8 <= riffEnd) {
    const type = asciiAt(bytes, offset, 4);
    const size = readUInt32LE(bytes, offset + 4);
    const start = offset + 8;
    offset = start + size + (size & 1);
    if (offset > riffEnd) throw new ImageProbeError(`Truncated WebP "${type}" chunk`);
    if (type === "VP8X" && (start !== 20 || size !== 10)) throw new ImageProbeError("Invalid WebP VP8X header");
    if (type === "ANIM" || type === "ANMF" || (type === "VP8X" && (bytes[start]! & 2) !== 0)) {
      throw new ImageProbeError("Animated WebP is not supported here");
    }
    if (type !== "VP8 " && type !== "VP8L") continue;
    if (foundFrame || size <= (type === "VP8L" ? 5 : 10)) throw new ImageProbeError("Invalid WebP frame");
    if (type === "VP8L" && (bytes[start + 4]! >>> 5) !== 0) throw new ImageProbeError("Unsupported WebP VP8L version");
    if (type === "VP8 ") {
      const tag = readUInt24LE(bytes, start);
      const partitionBytes = tag >>> 5;
      const visibleKeyframe = (tag & 1) === 0 && ((tag >>> 1) & 7) <= 3 && (tag & 16) !== 0;
      if (!visibleKeyframe || partitionBytes === 0 || partitionBytes > size - 10) {
        throw new ImageProbeError("Invalid WebP VP8 keyframe header or partition size");
      }
    }
    const frame = readWebpFrame(type, bytes.subarray(start, start + size));
    if (frame.width !== width || frame.height !== height) throw new ImageProbeError("WebP frame dimensions do not match its canvas");
    foundFrame = true;
  }
  if (!foundFrame || offset !== riffEnd) throw new ImageProbeError("Incomplete WebP container");
}

/**
 * Resource-bounded binary image validator & decoder for PNG, JPEG, and WebP.
 * - PNG: validates EVERY chunk length, IEEE 802.3 CRC-32, IHDR/IDAT/IEND structure, AND inflates
 *   the compressed IDAT pixel stream under a strict memory cap (rejects fake header-only stubs!)
 * - JPEG: walks markers, requires SOF dimension header, SOS scan data, and EOI marker (`FF D9`)
 * - WebP: validates RIFF container length + VP8/VP8L/VP8X payload bounds & dimensions
 */
export function probeImageBytes(bytes: Uint8Array, options: ImageProbeOptions = {}): ProbedImageInfo {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new ImageProbeError(
      `Image size (${bytes.byteLength}B) out of allowed bounds (1..${MAX_IMAGE_BYTES}B)`,
    );
  }

  // 1. PNG
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return validateAndDecodePng(bytes, options);
  }

  // 2. WebP: RIFF<u32le>WEBP + bounded chunk payload
  if (
    bytes.byteLength >= 30 &&
    asciiAt(bytes, 0, 4) === "RIFF" &&
    asciiAt(bytes, 8, 4) === "WEBP"
  ) {
    const riffLen = readUInt32LE(bytes, 4);
    if (riffLen + 8 > bytes.byteLength || riffLen < 22) {
      throw new ImageProbeError("Truncated or invalid WebP RIFF container length");
    }
    const chunk = asciiAt(bytes, 12, 4);
    const chunkSize = readUInt32LE(bytes, 16);
    if (20 + chunkSize > bytes.byteLength) {
      throw new ImageProbeError(`Truncated WebP "${chunk}" chunk`);
    }
    if (chunk === "VP8X" && chunkSize < 10) throw new ImageProbeError("Truncated WebP VP8X header");
    const { width, height } = chunk === "VP8X"
      ? { width: readUInt24LE(bytes, 24) + 1, height: readUInt24LE(bytes, 27) + 1 }
      : readWebpFrame(chunk, bytes.subarray(20, 20 + chunkSize));
    assertValidDimensions(width, height, `WebP(${chunk.trim()})`, options);
    if (options.stillOnly) validateStillWebp(bytes, riffLen + 8, width, height);
    return { mediaType: "image/webp", extension: ".webp", width, height, bytes: bytes.byteLength };
  }

  // 3. JPEG: FF D8 ... SOF + SOS + EOI (FF D9)
  if (bytes.byteLength >= 16 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let pos = 2;
    let width = 0;
    let height = 0;
    let sawSos = false;
    while (pos + 4 <= bytes.byteLength) {
      if (bytes[pos] !== 0xff) {
        throw new ImageProbeError("Corrupted JPEG marker alignment");
      }
      while (pos < bytes.byteLength && bytes[pos] === 0xff) {
        pos++;
      }
      if (pos >= bytes.byteLength) break;
      const marker = bytes[pos++]!;

      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        if (marker === 0xd9) break;
        continue;
      }
      if (pos + 2 > bytes.byteLength) break;
      const segLen = readUInt16BE(bytes, pos);
      if (segLen < 2 || pos + segLen > bytes.byteLength) {
        throw new ImageProbeError("Corrupted JPEG segment length");
      }

      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (segLen < 7) throw new ImageProbeError("Truncated JPEG SOF frame header");
        height = readUInt16BE(bytes, pos + 3);
        width = readUInt16BE(bytes, pos + 5);
        assertValidDimensions(width, height, "JPEG", options);
      }
      if (marker === 0xda) {
        sawSos = true;
        break;
      }
      pos += segLen;
    }
    const endsWithEoi =
      bytes[bytes.byteLength - 2] === 0xff && bytes[bytes.byteLength - 1] === 0xd9;
    if (!width || !height || !sawSos || !endsWithEoi) {
      throw new ImageProbeError("Incomplete JPEG stream (requires SOF dimensions, SOS scan data, and EOI)");
    }
    return { mediaType: "image/jpeg", extension: ".jpg", width, height, bytes: bytes.byteLength };
  }

  throw new ImageProbeError("Unsupported or unrecognized binary image format (expected PNG/JPEG/WebP)");
}
