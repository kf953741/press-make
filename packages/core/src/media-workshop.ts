import {
  AUDIO_PRESETS,
  AssetsManifestSchema,
  MAX_PIXEL_ART_TARGET_DIMENSION,
  assertSafeRelativePosixPath,
  assertTrackedSourcePath,
  type AudioPresetId,
  type PixelArtCheckExpectations,
  type PixelArtCheckItem,
  type PixelArtCheckReport,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import path from "node:path";
import { probeImageBytes } from "./image-probe.js";
import type { RestrictedWorkspaceOps } from "./sandbox.js";

export {
  AUDIO_PRESETS,
  type AudioPresetId,
  type PixelArtCheckExpectations,
  type PixelArtCheckItem,
  type PixelArtCheckReport,
};
export interface MinimalWorkspaceOps {
  readBytes(relPath: string, opts?: { maxFileBytes?: number; signal?: AbortSignal }): Promise<Buffer>;
  writeBytes(relPath: string, data: Uint8Array, opts?: { maxFileBytes?: number }): Promise<{ bytes: number }>;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_IMAGE_DIM = 4096;
const MAX_IMAGE_PIXELS = 4 * 1024 * 1024;
export const MAX_MEDIA_FILE_BYTES = 16 * 1024 * 1024;
const MEDIA_FILE_LIMIT = { maxFileBytes: MAX_MEDIA_FILE_BYTES };

export interface DecodedRgbaImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface FixPixelArtOptions {
  targetWidth?: number;
  targetHeight?: number;
  mergeDistance?: number;
  preserveScale?: boolean;
}

export interface FixPixelArtResult {
  image: DecodedRgbaImage;
  logicalWidth: number;
  logicalHeight: number;
  scale: number;
  paletteSize: number;
}

function assertImageDimensions(width: number, height: number): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_IMAGE_DIM ||
    height > MAX_IMAGE_DIM ||
    width * height > MAX_IMAGE_PIXELS
  ) {
    throw new Error(`Unsupported image dimensions: ${width}x${height}`);
  }
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePngRgba(buf: Buffer): DecodedRgbaImage {
  if (buf.byteLength < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error("Invalid PNG signature");
  }
  if (buf.byteLength > MAX_MEDIA_FILE_BYTES) {
    throw new Error(`PNG exceeds max image processing size (${MAX_MEDIA_FILE_BYTES} bytes)`);
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  let hasIend = false;
  const idatChunks: Buffer[] = [];

  let offset = 8;
  while (offset + 12 <= buf.byteLength) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.byteLength) throw new Error(`Truncated PNG chunk "${type}"`);
    const storedCrc = buf.readUInt32BE(dataEnd);
    const computedCrc = crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
    if (storedCrc !== computedCrc) throw new Error(`PNG CRC-32 mismatch in chunk "${type}"`);
    const data = buf.subarray(dataStart, dataEnd);
    if (offset === 8 && type !== "IHDR") throw new Error("PNG must begin with IHDR");
    if (type === "IHDR") {
      if (offset !== 8 || len !== 13) throw new Error("Invalid PNG IHDR");
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      const compression = data[10]!;
      const filterMethod = data[11]!;
      interlace = data[12]!;
      assertImageDimensions(width, height);
      const supportedDepth = bitDepth === 8 || (colorType === 3 && [1, 2, 4].includes(bitDepth));
      if (!supportedDepth || compression !== 0 || filterMethod !== 0 || interlace !== 0) {
        throw new Error(
          `Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}); requires non-interlaced 8-bit PNG or 1/2/4-bit indexed PNG`,
        );
      }
    } else if (type === "acTL") {
      throw new Error("Animated PNG (APNG) is not supported by image workshop operations");
    } else if (type === "PLTE") {
      plte = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      if (len !== 0 || dataEnd + 4 !== buf.byteLength) throw new Error("Invalid PNG IEND");
      hasIend = true;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!hasIend || width <= 0 || height <= 0 || idatChunks.length === 0) {
    throw new Error("Incomplete PNG image (missing IHDR, IDAT or IEND)");
  }
  if (
    trns &&
    ((colorType === 0 && trns.byteLength !== 2) ||
      (colorType === 2 && trns.byteLength !== 6) ||
      (colorType === 3 && (trns.byteLength === 0 || trns.byteLength > (plte?.byteLength ?? 0) / 3)) ||
      (colorType !== 0 && colorType !== 2 && colorType !== 3))
  ) {
    throw new Error("Invalid PNG transparency chunk (tRNS)");
  }
  const channels =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 || colorType === 3 ? 1 : 0;
  if (channels === 0) throw new Error(`Unsupported PNG colorType=${colorType}`);
  const stride = Math.ceil((width * channels * bitDepth) / 8);
  const filterBytesPerPixel = Math.ceil((channels * bitDepth) / 8);
  const expectedRawLen = height * (stride + 1);
  const raw = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedRawLen });
  if (raw.byteLength !== expectedRawLen) {
    throw new Error(`Invalid PNG pixel stream: got ${raw.byteLength}, expected ${expectedRawLen}`);
  }

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const byte = raw[rowIn + x]!;
      const left = x >= filterBytesPerPixel ? recon[rowOut + x - filterBytesPerPixel]! : 0;
      const up = y > 0 ? recon[rowOut - stride + x]! : 0;
      const upLeft = y > 0 && x >= filterBytesPerPixel ? recon[rowOut - stride + x - filterBytesPerPixel]! : 0;
      let val = byte;
      if (filter === 1) val = (byte + left) & 0xff;
      else if (filter === 2) val = (byte + up) & 0xff;
      else if (filter === 3) val = (byte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (byte + paethPredictor(left, up, upLeft)) & 0xff;
      else if (filter !== 0) throw new Error(`Invalid PNG scanline filter=${filter}`);
      recon[rowOut + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(recon);
  } else if (colorType === 2) {
    const transparentRgb = trns ? [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)] : undefined;
    for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
      rgba[j] = recon[i]!;
      rgba[j + 1] = recon[i + 1]!;
      rgba[j + 2] = recon[i + 2]!;
      rgba[j + 3] =
        transparentRgb &&
        recon[i] === transparentRgb[0] &&
        recon[i + 1] === transparentRgb[1] &&
        recon[i + 2] === transparentRgb[2]
          ? 0
          : 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < recon.length; i += 2, j += 4) {
      const g = recon[i]!;
      rgba[j] = g;
      rgba[j + 1] = g;
      rgba[j + 2] = g;
      rgba[j + 3] = recon[i + 1]!;
    }
  } else if (colorType === 0) {
    const transparentGray = trns?.readUInt16BE(0);
    for (let i = 0, j = 0; i < recon.length; i++, j += 4) {
      const g = recon[i]!;
      rgba[j] = g;
      rgba[j + 1] = g;
      rgba[j + 2] = g;
      rgba[j + 3] = g === transparentGray ? 0 : 255;
    }
  } else if (colorType === 3) {
    if (!plte || plte.byteLength < 3 || plte.byteLength > 3 * (1 << bitDepth) || plte.byteLength % 3 !== 0) {
      throw new Error("Indexed PNG missing or invalid PLTE chunk");
    }
    const maxIndex = plte.byteLength / 3 - 1;
    const indexMask = (1 << bitDepth) - 1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const bitOffset = x * bitDepth;
        const packed = recon[y * stride + (bitOffset >> 3)]!;
        const idx = (packed >> (8 - bitDepth - (bitOffset & 7))) & indexMask;
        if (idx > maxIndex) throw new Error(`PNG palette index out of bounds: ${idx}`);
        const j = (y * width + x) * 4;
        rgba[j] = plte[idx * 3]!;
        rgba[j + 1] = plte[idx * 3 + 1]!;
        rgba[j + 2] = plte[idx * 3 + 2]!;
        rgba[j + 3] = trns?.[idx] ?? 255;
      }
    }
  }
  return { width, height, rgba };
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.byteLength, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcVal = crc32(Buffer.concat([typeBuf, data])) >>> 0;
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crcVal, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function encodePngRgba(img: DecodedRgbaImage): Buffer {
  const { width, height, rgba } = img;
  assertImageDimensions(width, height);
  if (rgba.byteLength !== width * height * 4) {
    throw new Error(`Invalid RGBA buffer for ${width}x${height}`);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function parseRgbHexColor(hex: string, fieldName = "keyColorHex"): [number, number, number] {
  const m = typeof hex === "string" && /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error(`Invalid ${fieldName}. Expected a six-digit RGB hex color.`);
  const v = parseInt(m[1]!, 16);
  return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a | 0);
  let y = Math.abs(b | 0);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function isUniformUpscale(rgba: Uint8Array, width: number, height: number, scale: number): boolean {
  if (scale <= 1) return true;
  if (width % scale !== 0 || height % scale !== 0) return false;
  for (let by = 0; by < height; by += scale) {
    for (let bx = 0; bx < width; bx += scale) {
      const base = (by * width + bx) * 4;
      const r = rgba[base]!;
      const g = rgba[base + 1]!;
      const b = rgba[base + 2]!;
      const a = rgba[base + 3]!;
      for (let dy = 0; dy < scale; dy++) {
        const rowOff = (by + dy) * width;
        for (let dx = 0; dx < scale; dx++) {
          if (dx === 0 && dy === 0) continue;
          const idx = (rowOff + bx + dx) * 4;
          if (rgba[idx] !== r || rgba[idx + 1] !== g || rgba[idx + 2] !== b || rgba[idx + 3] !== a) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

function detectUniformScale(
  rgba: Uint8Array,
  width: number,
  height: number,
  expectedW?: number,
  expectedH?: number,
): number {
  const expectedScale = expectedW !== undefined ? width / expectedW : expectedH !== undefined ? height / expectedH : 0;
  if (
    Number.isInteger(expectedScale) &&
    expectedScale >= 1 &&
    (expectedH === undefined || height / expectedScale === expectedH) &&
    isUniformUpscale(rgba, width, height, expectedScale)
  ) {
    return expectedScale;
  }
  const maxDiv = Math.min(64, gcd(width, height));
  for (let s = maxDiv; s > 1; s--) {
    if (width % s === 0 && height % s === 0 && isUniformUpscale(rgba, width, height, s)) {
      return s;
    }
  }
  return 1;
}

export function checkPixelArtRgba(
  img: DecodedRgbaImage,
  expected: PixelArtCheckExpectations = {},
): PixelArtCheckReport {
  const { width, height, rgba } = img;
  let semiTransparentPixels = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    const a = rgba[i]!;
    if (a > 0 && a < 255) semiTransparentPixels++;
  }

  const scale = detectUniformScale(rgba, width, height, expected.width, expected.height);
  const logicalWidth = width / scale;
  const logicalHeight = height / scale;
  const logical = new Uint8Array(logicalWidth * logicalHeight * 4);
  for (let y = 0; y < logicalHeight; y++) {
    for (let x = 0; x < logicalWidth; x++) {
      const src = (y * scale * width + x * scale) * 4;
      const dst = (y * logicalWidth + x) * 4;
      if (rgba[src + 3]! >= 128) {
        logical[dst] = rgba[src]!;
        logical[dst + 1] = rgba[src + 1]!;
        logical[dst + 2] = rgba[src + 2]!;
        logical[dst + 3] = 255;
      }
    }
  }

  const outlineTarget = expected.outlineHex ? parseRgbHexColor(expected.outlineHex, "outlineHex") : undefined;
  const palette = new Set<number>();
  let opaquePixels = 0;
  let isolatedPixels = 0;
  let edgePixels = 0;
  let outlinedEdges = 0;
  let minX = logicalWidth;
  let maxX = -1;
  let minY = logicalHeight;
  let maxY = -1;

  for (let y = 0; y < logicalHeight; y++) {
    for (let x = 0; x < logicalWidth; x++) {
      const idx = (y * logicalWidth + x) * 4;
      if (logical[idx + 3] === 0) continue;
      opaquePixels++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const r = logical[idx]!;
      const g = logical[idx + 1]!;
      const b = logical[idx + 2]!;
      palette.add((r << 16) | (g << 8) | b);

      let hasSameNeighbor = false;
      for (let dy = -1; dy <= 1 && !hasSameNeighbor; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= logicalWidth || ny >= logicalHeight) continue;
          const ni = (ny * logicalWidth + nx) * 4;
          if (logical[ni + 3] !== 0 && logical[ni] === r && logical[ni + 1] === g && logical[ni + 2] === b) {
            hasSameNeighbor = true;
            break;
          }
        }
      }
      if (!hasSameNeighbor) isolatedPixels++;

      const touchesTransparent =
        x === 0 ||
        y === 0 ||
        x === logicalWidth - 1 ||
        y === logicalHeight - 1 ||
        logical[(y * logicalWidth + x - 1) * 4 + 3] === 0 ||
        logical[(y * logicalWidth + x + 1) * 4 + 3] === 0 ||
        logical[((y - 1) * logicalWidth + x) * 4 + 3] === 0 ||
        logical[((y + 1) * logicalWidth + x) * 4 + 3] === 0;
      if (touchesTransparent) {
        edgePixels++;
        const matchesOutline = outlineTarget
          ? r === outlineTarget[0] && g === outlineTarget[1] && b === outlineTarget[2]
          : r + g + b < 150;
        if (matchesOutline) outlinedEdges++;
      }
    }
  }

  const isolatedRatio = opaquePixels > 0 ? isolatedPixels / opaquePixels : 0;
  const outlineCoverage = edgePixels > 0 ? outlinedEdges / edgePixels : 0;
  const hasBounds = maxX >= minX && maxY >= minY;
  const feetBaselineRow = hasBounds ? maxY : null;
  const horizontalCenter = hasBounds ? (minX + maxX) / 2 : null;
  const canvasCenter = (logicalWidth - 1) / 2;
  const expectsSize = expected.width !== undefined || expected.height !== undefined;
  const matchesSize = (expected.width === undefined || logicalWidth === expected.width) &&
    (expected.height === undefined || logicalHeight === expected.height);
  const expectsContent = expectsSize || expected.maxColors !== undefined ||
    outlineTarget !== undefined || expected.baselineRow !== undefined;

  const items: PixelArtCheckItem[] = [
    {
      id: "size",
      labelZh: "逻辑像素网格",
      status: expectsSize ? (matchesSize ? "pass" : "fail") : "info",
      value: `${logicalWidth}×${logicalHeight}（${scale}x）`,
      ...(expectsSize ? { expected: `${expected.width ?? "—"}×${expected.height ?? "—"}` } : {}),
    },
    {
      id: "alpha",
      labelZh: "半透明杂边像素",
      status: semiTransparentPixels === 0 ? "pass" : "fail",
      value: String(semiTransparentPixels),
      expected: "0",
    },
    {
      id: "colors",
      labelZh: "色板颜色数",
      status: expected.maxColors !== undefined ? (palette.size <= expected.maxColors ? "pass" : "fail") : "info",
      value: String(palette.size),
      ...(expected.maxColors !== undefined ? { expected: `≤ ${expected.maxColors}` } : {}),
    },
    {
      id: "isolated",
      labelZh: "孤立噪点像素",
      status: isolatedRatio <= 0.12 ? "pass" : "fail",
      value: `${isolatedPixels} (${Math.round(isolatedRatio * 100)}%)`,
      expected: "≤ 12%",
    },
    {
      id: "outline",
      labelZh: "外轮廓覆盖率",
      status: outlineTarget ? (outlineCoverage >= 0.8 ? "pass" : "fail") : "info",
      value: `${Math.round(outlineCoverage * 100)}%`,
      ...(outlineTarget ? { expected: "≥ 80%" } : {}),
    },
    {
      id: "baseline",
      labelZh: "脚底基线行",
      status:
        expected.baselineRow === undefined
          ? "info"
          : feetBaselineRow === expected.baselineRow
            ? "pass"
            : "fail",
      value: feetBaselineRow !== null ? String(feetBaselineRow) : "—",
      ...(expected.baselineRow !== undefined ? { expected: String(expected.baselineRow) } : {}),
    },
    {
      id: "center",
      labelZh: "水平重心",
      status: "info",
      value: horizontalCenter !== null ? horizontalCenter.toFixed(1) : "—",
      expected: canvasCenter.toFixed(1),
    },
  ];

  if (expectsContent && opaquePixels === 0) {
    items.push({ id: "content", labelZh: "可见精灵像素", status: "fail", value: "0", expected: "≥ 1" });
  }

  return {
    width,
    height,
    logicalWidth,
    logicalHeight,
    scale,
    semiTransparentPixels,
    paletteSize: palette.size,
    opaquePixels,
    isolatedPixels,
    isolatedRatio,
    outlineCoverage,
    feetBaselineRow,
    horizontalCenter,
    canvasCenter,
    passed: items.every((i) => i.status !== "fail"),
    items,
  };
}

function computeAxisEdgeProfile(rgba: Uint8Array, width: number, height: number): { gx: Float64Array; gy: Float64Array } {
  const gx = new Float64Array(width);
  const gy = new Float64Array(height);
  const luma = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    const a = rgba[o + 3]! / 255;
    luma[i] = (0.299 * rgba[o]! + 0.587 * rgba[o + 1]! + 0.114 * rgba[o + 2]!) * a + a * 40;
  }
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const dx = Math.abs(luma[y * width + x]! - luma[y * width + x - 1]!);
      const dy = Math.abs(luma[y * width + x]! - luma[(y - 1) * width + x]!);
      gx[x]! += dx;
      gy[y]! += dy;
    }
  }
  return { gx, gy };
}

function estimateCellPitchFromProfile(profile: Float64Array, size: number): number | null {
  let maxVal = 0;
  for (let i = 0; i < size; i++) if (profile[i]! > maxVal) maxVal = profile[i]!;
  if (maxVal < 1e-3) return null;

  const threshold = maxVal * 0.2;
  const peaks: number[] = [];
  for (let i = 1; i < size - 1; i++) {
    if (profile[i]! >= threshold && profile[i]! >= profile[i - 1]! && profile[i]! > profile[i + 1]!) {
      peaks.push(i);
    }
  }
  if (peaks.length < 2) return null;

  const maxP = Math.min(32, Math.floor(size / 8));
  if (maxP < 2) return null;

  const gaps = new Set<number>();
  for (let i = 1; i < peaks.length; i++) {
    const g = peaks[i]! - peaks[i - 1]!;
    if (g >= 2 && g <= maxP) gaps.add(g);
  }

  let totalWeight = 0;
  for (const pk of peaks) totalWeight += profile[pk]!;

  let bestPitch: number | null = null;
  let bestScore = -Infinity;
  const nearWeight = 0.85;
  for (let p = 2; p <= maxP; p++) {
    const allowNear = p >= 4;
    let bestAlignedWeight = 0;
    let bestWithinTolWeight = 0;
    for (let phase = 0; phase < p; phase++) {
      let aligned = 0;
      let withinTol = 0;
      for (const pk of peaks) {
        const rem = (((pk - phase) % p) + p) % p;
        const dist = Math.min(rem, p - rem);
        if (dist === 0) {
          aligned += profile[pk]!;
          withinTol += profile[pk]!;
        } else if (allowNear && dist === 1) {
          aligned += profile[pk]! * nearWeight;
          withinTol += profile[pk]!;
        }
      }
      if (aligned > bestAlignedWeight) {
        bestAlignedWeight = aligned;
        bestWithinTolWeight = withinTol;
      }
    }
    const peakCoverage = totalWeight > 0 ? bestAlignedWeight / totalWeight : 0;
    const withinTolCoverage = totalWeight > 0 ? bestWithinTolWeight / totalWeight : 0;
    if (withinTolCoverage < 0.82 || peakCoverage < 0.65) continue;
    const randomBaseline = (1 + (allowNear ? 2 * nearWeight : 0)) / p;
    const excess = peakCoverage - randomBaseline;
    const gapBonus = gaps.has(p)
      ? 0.14
      : allowNear && gaps.has(p - 1) && gaps.has(p + 1)
        ? 0.16
        : 0;
    const divBonus = size % p === 0 ? 0.12 : 0;
    const score = excess + gapBonus + divBonus + Math.log2(p) * 0.08;
    if (score > bestScore) {
      bestScore = score;
      bestPitch = p;
    }
  }
  return bestPitch;
}

function buildRefinedGrid(size: number, cellPitch: number, profile: Float64Array): number[] {
  let maxVal = 0;
  for (let i = 0; i < size; i++) if (profile[i]! > maxVal) maxVal = profile[i]!;
  const minSnapEnergy = maxVal * 0.08;
  const lines = [0];
  const radius = Math.max(1, Math.floor(cellPitch * 0.3));
  let pos = cellPitch;
  while (pos < size - cellPitch * 0.4) {
    const nominal = Math.round(pos);
    let best = nominal;
    let bestE = profile[nominal] ?? 0;
    const lo = Math.max(lines[lines.length - 1]! + 1, nominal - radius);
    const hi = Math.min(size - 1, nominal + radius);
    for (let k = lo; k <= hi; k++) {
      if (profile[k]! >= minSnapEnergy && profile[k]! > bestE) {
        bestE = profile[k]!;
        best = k;
      }
    }
    lines.push(best);
    pos = best + cellPitch;
  }
  lines.push(size);
  return lines;
}

// Grid sampling quantizes RGB channels to multiples of four.
function quantizedRgbKey(rgba: Uint8Array, offset: number): number {
  return ((rgba[offset]! >> 2) << 12) | ((rgba[offset + 1]! >> 2) << 6) | (rgba[offset + 2]! >> 2);
}

function mergeNearColorsRgba(rgba: Uint8Array, mergeDistance = 24): number {
  const dist = Math.max(0, Math.min(96, mergeDistance));
  const counts = new Map<number, number>();
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) continue;
    const key = quantizedRgbKey(rgba, i);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (dist < 4 || counts.size <= 1) return counts.size;

  const colorSpaceSize = 64 ** 3;
  const order = Uint32Array.from(counts.keys());
  const frequencies = new Uint32Array(colorSpaceSize);
  for (const [key, count] of counts) frequencies[key] = count;
  order.sort((a, b) => frequencies[b]! - frequencies[a]! || a - b);

  const radius = dist / 4;
  const radiusSq = radius ** 2;
  const cellSize = Math.ceil(radius);
  const cellsPerAxis = Math.ceil(64 / cellSize);
  const cellHeads = new Int32Array(cellsPerAxis ** 3).fill(-1);
  const nextInCell = new Int32Array(order.length);
  const kept: number[] = [];
  const mapping = new Uint32Array(colorSpaceSize);
  const cellFor = (channel: number) => Math.floor(channel / cellSize);
  const cellIndex = (r: number, g: number, b: number) => (r * cellsPerAxis + g) * cellsPerAxis + b;
  for (const key of order) {
    const r = key >> 12;
    const g = (key >> 6) & 63;
    const b = key & 63;
    const rEnd = cellFor(Math.min(63, r + radius));
    const gEnd = cellFor(Math.min(63, g + radius));
    const bStart = cellFor(Math.max(0, b - radius));
    const bEnd = cellFor(Math.min(63, b + radius));
    let firstMatch = kept.length;
    // Representatives are inserted by frequency, then by color key. Pick the first
    // matching representative in that order even when it lives in a later cell.
    for (let rc = cellFor(Math.max(0, r - radius)); rc <= rEnd; rc++) {
      for (let gc = cellFor(Math.max(0, g - radius)); gc <= gEnd; gc++) {
        for (let bc = bStart; bc <= bEnd; bc++) {
          const cell = cellIndex(rc, gc, bc);
          for (let index = cellHeads[cell]!; index >= 0; index = nextInCell[index]!) {
            if (index >= firstMatch) continue;
            const k = kept[index]!;
            const dr = (k >> 12) - r;
            const dg = ((k >> 6) & 63) - g;
            const db = (k & 63) - b;
            if (dr * dr + dg * dg + db * db <= radiusSq) {
              firstMatch = index;
            }
          }
        }
      }
    }
    if (firstMatch === kept.length) {
      const cell = cellIndex(cellFor(r), cellFor(g), cellFor(b));
      nextInCell[firstMatch] = cellHeads[cell]!;
      cellHeads[cell] = firstMatch;
      kept.push(key);
    }
    mapping[key] = kept[firstMatch]!;
  }
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) continue;
    const mapped = mapping[quantizedRgbKey(rgba, i)]!;
    rgba[i] = (mapped >> 12) << 2;
    rgba[i + 1] = ((mapped >> 6) & 63) << 2;
    rgba[i + 2] = (mapped & 63) << 2;
  }
  return kept.length;
}

function assertPixelArtTargetDimension(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1 || value > MAX_PIXEL_ART_TARGET_DIMENSION) {
    throw new Error(`${name} must be an integer from 1 through ${MAX_PIXEL_ART_TARGET_DIMENSION}`);
  }
}

function buildEvenGrid(size: number, target: number): number[] {
  // In an upscale, repeated boundaries sample the same source pixel.
  const snap = target > size ? Math.floor : Math.round;
  return Array.from({ length: target + 1 }, (_, i) => snap((i * size) / target));
}

export function fixPixelArtRgba(
  img: DecodedRgbaImage,
  opts: FixPixelArtOptions = {},
): FixPixelArtResult {
  const { width, height, rgba } = img;
  assertImageDimensions(width, height);
  const { targetWidth, targetHeight } = opts;
  const explicitSize = targetWidth !== undefined || targetHeight !== undefined;
  let xLines: number[];
  let yLines: number[];

  if (explicitSize) {
    const logicalWidth = targetWidth ?? Math.max(1, Math.round((width * targetHeight!) / height));
    const logicalHeight = targetHeight ?? Math.max(1, Math.round((height * targetWidth!) / width));
    assertPixelArtTargetDimension(logicalWidth, "targetWidth");
    assertPixelArtTargetDimension(logicalHeight, "targetHeight");
    xLines = buildEvenGrid(width, logicalWidth);
    yLines = buildEvenGrid(height, logicalHeight);
  } else {
    const { gx, gy } = computeAxisEdgeProfile(rgba, width, height);
    const px = estimateCellPitchFromProfile(gx, width);
    const py = estimateCellPitchFromProfile(gy, height);
    const pitch =
      px && py
        ? Math.round((px + py) / 2)
        : (px ?? py ?? Math.max(1, Math.round(Math.min(width, height) / 32)));
    xLines = buildRefinedGrid(width, Math.max(1, pitch), gx);
    yLines = buildRefinedGrid(height, Math.max(1, pitch), gy);
  }

  const logicalW = Math.max(1, xLines.length - 1);
  const logicalH = Math.max(1, yLines.length - 1);
  const logical = new Uint8Array(logicalW * logicalH * 4);

  for (let cy = 0; cy < logicalH; cy++) {
    const y0 = Math.min(height - 1, yLines[cy]!);
    const y1 = Math.max(y0 + 1, yLines[cy + 1]!);
    for (let cx = 0; cx < logicalW; cx++) {
      const x0 = Math.min(width - 1, xLines[cx]!);
      const x1 = Math.max(x0 + 1, xLines[cx + 1]!);
      let opaqueCount = 0;
      let totalCount = 0;
      const cellCounts = new Map<number, number>();
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 4;
          totalCount++;
          if (rgba[i + 3]! >= 128) {
            opaqueCount++;
            const qr = rgba[i]! & 0xfc;
            const qg = rgba[i + 1]! & 0xfc;
            const qb = rgba[i + 2]! & 0xfc;
            const k = (qr << 16) | (qg << 8) | qb;
            cellCounts.set(k, (cellCounts.get(k) ?? 0) + 1);
          }
        }
      }
      const dst = (cy * logicalW + cx) * 4;
      if (opaqueCount * 2 < totalCount) {
        logical[dst + 3] = 0;
      } else {
        let bestColor = 0;
        let bestCnt = -1;
        for (const [k, cnt] of cellCounts) {
          if (cnt > bestCnt) {
            bestCnt = cnt;
            bestColor = k;
          }
        }
        logical[dst] = (bestColor >> 16) & 0xff;
        logical[dst + 1] = (bestColor >> 8) & 0xff;
        logical[dst + 2] = bestColor & 0xff;
        logical[dst + 3] = 255;
      }
    }
  }

  const paletteSize = mergeNearColorsRgba(logical, opts.mergeDistance ?? 24);
  const preserveScale = opts.preserveScale ?? !explicitSize;
  const outScale = preserveScale ? Math.max(1, Math.round(width / logicalW)) : 1;
  const outW = logicalW * outScale;
  const outH = logicalH * outScale;
  assertImageDimensions(outW, outH);
  if (outScale === 1) {
    return { image: { width: outW, height: outH, rgba: logical }, logicalWidth: logicalW, logicalHeight: logicalH, scale: 1, paletteSize };
  }
  const outRgba = new Uint8Array(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const sy = Math.floor(y / outScale);
    for (let x = 0; x < outW; x++) {
      const sx = Math.floor(x / outScale);
      const s = (sy * logicalW + sx) * 4;
      const d = (y * outW + x) * 4;
      outRgba[d] = logical[s]!;
      outRgba[d + 1] = logical[s + 1]!;
      outRgba[d + 2] = logical[s + 2]!;
      outRgba[d + 3] = logical[s + 3]!;
    }
  }
  return {
    image: { width: outW, height: outH, rgba: outRgba },
    logicalWidth: logicalW,
    logicalHeight: logicalH,
    scale: outScale,
    paletteSize,
  };
}


export interface SynthesizeWavParams {
  preset: AudioPresetId;
  durationSec?: number;
  frequencyHz?: number;
  volume?: number;
  seed?: number;
}

function makePrng(seed: number): () => number {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function encodePcm16MonoWav(samples: Float32Array, sampleRate = 44100): Buffer {
  const numSamples = samples.length;
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

export function synthesizeProceduralWavBuffer(args: SynthesizeWavParams): {
  wavBuffer: Buffer;
  preset: AudioPresetId;
  durationSec: number;
  sampleRate: number;
  bytes: number;
} {
  if (!AUDIO_PRESETS.includes(args.preset)) throw new Error(`Unknown audio preset: ${String(args.preset)}`);
  const sampleRate = 44100;
  const isBgm = args.preset === "bgm_chiptune" || args.preset === "bgm_ambient";
  const defaultDur = isBgm ? 4.0 : args.preset === "explosion" ? 0.55 : args.preset === "win" ? 0.65 : 0.22;
  const durationSec = Math.max(0.05, Math.min(12, args.durationSec ?? defaultDur));
  const volume = Math.max(0.05, Math.min(1.0, args.volume ?? 0.55));
  const baseFreq = Math.max(60, Math.min(4000, args.frequencyHz ?? 440));
  const rand = makePrng(args.seed ?? 42);
  const count = Math.max(1, Math.round(durationSec * sampleRate));
  const samples = new Float32Array(count);
  let phase = 0;

  for (let i = 0; i < count; i++) {
    const t = i / sampleRate;
    const u = i / count;
    let s = 0;
    if (args.preset === "jump") {
      const freq = baseFreq * (0.65 + 1.45 * u);
      phase += (2 * Math.PI * freq) / sampleRate;
      s = Math.sin(phase) * (1 - u);
    } else if (args.preset === "coin") {
      const freq = u < 0.35 ? baseFreq * 1.5 : baseFreq * 2.0;
      phase += (2 * Math.PI * freq) / sampleRate;
      const env = Math.min(1, u * 25) * Math.pow(1 - u, 0.7);
      s = (Math.sin(phase) * 0.7 + (Math.sin(phase * 2) > 0 ? 0.3 : -0.3)) * env;
    } else if (args.preset === "laser") {
      const freq = baseFreq * (2.2 * Math.pow(0.18, u));
      phase += (2 * Math.PI * freq) / sampleRate;
      s = (2 * ((phase / (2 * Math.PI)) % 1) - 1) * (1 - u);
    } else if (args.preset === "hit") {
      const freq = baseFreq * 0.45 * (1 - 0.6 * u);
      phase += (2 * Math.PI * freq) / sampleRate;
      const noise = (rand() * 2 - 1) * 0.6;
      s = (Math.sin(phase) * 0.6 + noise) * Math.pow(1 - u, 1.8);
    } else if (args.preset === "explosion") {
      const noise = rand() * 2 - 1;
      const rumble = Math.sin(2 * Math.PI * 62 * t * (1 - 0.5 * u));
      s = (noise * 0.7 + rumble * 0.45) * Math.pow(1 - u, 1.5);
    } else if (args.preset === "click") {
      const freq = baseFreq * 2.4;
      s = Math.sin(2 * Math.PI * freq * t) * Math.exp(-u * 18);
    } else if (args.preset === "powerup") {
      const step = Math.floor(u * 6);
      const scale = [1, 1.25, 1.5, 1.875, 2.0, 2.5];
      const freq = baseFreq * scale[Math.min(step, scale.length - 1)]!;
      phase += (2 * Math.PI * freq) / sampleRate;
      s = (Math.sin(phase) * 0.7 + Math.sin(phase * 2) * 0.25) * (1 - u * 0.4);
    } else if (args.preset === "win") {
      const notes = [523.25, 659.25, 783.99, 1046.5];
      const freq = notes[Math.min(notes.length - 1, Math.floor(u * notes.length))]!;
      phase += (2 * Math.PI * freq) / sampleRate;
      const localU = (u * notes.length) % 1;
      s = Math.sin(phase) * Math.min(1, localU * 20) * (1 - localU * 0.35);
    } else if (args.preset === "bgm_chiptune") {
      const melody = [261.63, 329.63, 392.0, 523.25, 392.0, 329.63, 293.66, 392.0];
      const bass = [130.81, 130.81, 164.81, 164.81, 146.83, 146.83, 196.0, 196.0];
      const beat = Math.floor(t * 4) % melody.length;
      const lead = Math.sin(2 * Math.PI * melody[beat]! * t) > 0 ? 0.35 : -0.35;
      const sub = Math.sin(2 * Math.PI * bass[beat]! * t) * 0.4;
      const loopFade = Math.min(1, t * 25) * Math.min(1, (durationSec - t) * 25);
      s = (lead + sub) * loopFade;
    } else {
      const f1 = baseFreq * 0.5;
      const f2 = f1 * 1.25;
      const f3 = f1 * 1.5;
      const f4 = f1 * 2.25;
      const lfo = 0.7 + 0.3 * Math.sin(2 * Math.PI * (t / durationSec));
      const loopFade = Math.min(1, t * 8) * Math.min(1, (durationSec - t) * 8);
      s =
        (Math.sin(2 * Math.PI * f1 * t) * 0.35 +
          Math.sin(2 * Math.PI * f2 * t) * 0.25 +
          Math.sin(2 * Math.PI * f3 * t) * 0.2 +
          Math.sin(2 * Math.PI * f4 * t) * 0.12) *
        lfo *
        loopFade;
    }
    samples[i] = s * volume;
  }

  const wavBuffer = encodePcm16MonoWav(samples, sampleRate);
  return {
    wavBuffer,
    preset: args.preset,
    durationSec,
    sampleRate,
    bytes: wavBuffer.byteLength,
  };
}

export function removeBackgroundRgba(
  img: DecodedRgbaImage,
  opts: { tolerance?: number; keyColor?: [number, number, number]; feather?: number } = {},
): DecodedRgbaImage {
  const { width, height } = img;
  const out = new Uint8Array(img.rgba);
  const tol = Math.max(0, Math.min(200, opts.tolerance ?? 28));
  const feather = Math.max(0, Math.min(64, opts.feather ?? 8));
  const seeds: Array<[number, number, number]> = [];
  if (opts.keyColor) {
    seeds.push(opts.keyColor);
  } else {
    const corners = [
      [0, 0],
      [width - 1, 0],
      [0, height - 1],
      [width - 1, height - 1],
    ];
    for (const [cx, cy] of corners) {
      const idx = (cy! * width + cx!) * 4;
      if (out[idx + 3]! > 16) seeds.push([out[idx]!, out[idx + 1]!, out[idx + 2]!]);
    }
    if (seeds.length === 0) return { width, height, rgba: out };
  }

  const colorDist = (r: number, g: number, b: number): number => {
    let best = 1e9;
    for (const [sr, sg, sb] of seeds) {
      const d = Math.max(Math.abs(r - sr), Math.abs(g - sg), Math.abs(b - sb));
      if (d < best) best = d;
    }
    return best;
  };

  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;
  const pushIfBg = (x: number, y: number) => {
    const p = y * width + x;
    if (visited[p]) return;
    const idx = p * 4;
    if (out[idx + 3] === 0 || colorDist(out[idx]!, out[idx + 1]!, out[idx + 2]!) <= tol) {
      visited[p] = 1;
      queue[tail++] = p;
    }
  };
  for (let x = 0; x < width; x++) {
    pushIfBg(x, 0);
    pushIfBg(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    pushIfBg(0, y);
    pushIfBg(width - 1, y);
  }
  while (head < tail) {
    const p = queue[head++]!;
    out[p * 4 + 3] = 0;
    const x = p % width;
    const y = (p - x) / width;
    if (x > 0) pushIfBg(x - 1, y);
    if (x + 1 < width) pushIfBg(x + 1, y);
    if (y > 0) pushIfBg(x, y - 1);
    if (y + 1 < height) pushIfBg(x, y + 1);
  }

  if (feather > 0) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        if (visited[p]) continue;
        const touchesBg =
          (x > 0 && visited[p - 1]) ||
          (x + 1 < width && visited[p + 1]) ||
          (y > 0 && visited[p - width]) ||
          (y + 1 < height && visited[p + width]);
        if (!touchesBg) continue;
        const idx = p * 4;
        const d = colorDist(out[idx]!, out[idx + 1]!, out[idx + 2]!);
        if (d <= tol + feather) {
          const factor = Math.max(0, Math.min(1, (d - tol) / feather));
          out[idx + 3] = Math.round(out[idx + 3]! * factor);
        }
      }
    }
  }
  return { width, height, rgba: out };
}

export function cropRgba(img: DecodedRgbaImage, x: number, y: number, w: number, h: number): DecodedRgbaImage {
  const cx = Math.max(0, Math.min(img.width - 1, Math.round(x)));
  const cy = Math.max(0, Math.min(img.height - 1, Math.round(y)));
  const cw = Math.max(1, Math.min(img.width - cx, Math.round(w)));
  const ch = Math.max(1, Math.min(img.height - cy, Math.round(h)));
  const out = new Uint8Array(cw * ch * 4);
  for (let row = 0; row < ch; row++) {
    const srcStart = ((cy + row) * img.width + cx) * 4;
    out.set(img.rgba.subarray(srcStart, srcStart + cw * 4), row * cw * 4);
  }
  return { width: cw, height: ch, rgba: out };
}

export function trimTransparentRgba(
  img: DecodedRgbaImage,
  padding = 0,
): { image: DecodedRgbaImage; box: { x: number; y: number; width: number; height: number } } {
  let minX = img.width;
  let minY = img.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      if (img.rgba[(y * img.width + x) * 4 + 3]! > 0) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    return { image: img, box: { x: 0, y: 0, width: img.width, height: img.height } };
  }
  const pad = Math.max(0, Math.min(64, Math.round(padding)));
  const x0 = Math.max(0, minX - pad);
  const y0 = Math.max(0, minY - pad);
  const x1 = Math.min(img.width - 1, maxX + pad);
  const y1 = Math.min(img.height - 1, maxY + pad);
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  return { image: cropRgba(img, x0, y0, w, h), box: { x: x0, y: y0, width: w, height: h } };
}

export function resizeRgba(
  img: DecodedRgbaImage,
  targetW: number,
  targetH: number,
  interpolation: "nearest" | "bilinear" = "bilinear",
): DecodedRgbaImage {
  const w = Math.round(targetW);
  const h = Math.round(targetH);
  assertImageDimensions(w, h);
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dstIdx = (y * w + x) * 4;
      if (interpolation === "nearest") {
        const sx = Math.min(img.width - 1, Math.floor((x * img.width) / w));
        const sy = Math.min(img.height - 1, Math.floor((y * img.height) / h));
        const srcIdx = (sy * img.width + sx) * 4;
        out[dstIdx] = img.rgba[srcIdx]!;
        out[dstIdx + 1] = img.rgba[srcIdx + 1]!;
        out[dstIdx + 2] = img.rgba[srcIdx + 2]!;
        out[dstIdx + 3] = img.rgba[srcIdx + 3]!;
      } else {
        const gx = ((x + 0.5) * img.width) / w - 0.5;
        const gy = ((y + 0.5) * img.height) / h - 0.5;
        const x0 = Math.max(0, Math.min(img.width - 1, Math.floor(gx)));
        const y0 = Math.max(0, Math.min(img.height - 1, Math.floor(gy)));
        const x1 = Math.min(img.width - 1, x0 + 1);
        const y1 = Math.min(img.height - 1, y0 + 1);
        const fx = Math.max(0, Math.min(1, gx - x0));
        const fy = Math.max(0, Math.min(1, gy - y0));
        const i00 = (y0 * img.width + x0) * 4;
        const i10 = (y0 * img.width + x1) * 4;
        const i01 = (y1 * img.width + x0) * 4;
        const i11 = (y1 * img.width + x1) * 4;
        const a00 = img.rgba[i00 + 3]! * (1 - fx) * (1 - fy);
        const a10 = img.rgba[i10 + 3]! * fx * (1 - fy);
        const a01 = img.rgba[i01 + 3]! * (1 - fx) * fy;
        const a11 = img.rgba[i11 + 3]! * fx * fy;
        const alpha = a00 + a10 + a01 + a11;
        const roundedAlpha = Math.round(alpha);
        if (roundedAlpha === 0) continue;
        out[dstIdx + 3] = roundedAlpha;
        for (let c = 0; c < 3; c++) {
          out[dstIdx + c] = Math.round(
            (img.rgba[i00 + c]! * a00 + img.rgba[i10 + c]! * a10 +
              img.rgba[i01 + c]! * a01 + img.rgba[i11 + c]! * a11) / alpha,
          );
        }
      }
    }
  }
  return { width: w, height: h, rgba: out };
}



export function downscalePngDataUrlForAi(dataUrl: string, maxLongEdge = 640): string {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!m) return dataUrl;
  try {
    const raw = Buffer.from(m[1]!, "base64");
    const decoded = decodePngRgba(raw);
    const longest = Math.max(decoded.width, decoded.height);
    if (longest <= maxLongEdge) return dataUrl;
    const scale = maxLongEdge / longest;
    const targetW = Math.max(1, Math.round(decoded.width * scale));
    const targetH = Math.max(1, Math.round(decoded.height * scale));
    const resized = resizeRgba(decoded, targetW, targetH, "bilinear");
    const encoded = encodePngRgba(resized);
    if (encoded.byteLength >= raw.byteLength) return dataUrl;
    return `data:image/png;base64,${encoded.toString("base64")}`;
  } catch {
    return dataUrl;
  }
}

export interface ImageProcessArgs {
  op: "bg_remove" | "trim" | "crop" | "resize" | "grid_split" | "fix_pixel_art";
  inputPath: string;
  outputPath?: string;
  outputDir?: string;
  prefix?: string;
  tolerance?: number;
  keyColorHex?: string;
  feather?: number;
  padding?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  interpolation?: "nearest" | "bilinear";
  cols?: number;
  rows?: number;
  skipEmpty?: boolean;
  targetWidth?: number;
  targetHeight?: number;
  mergeDistance?: number;
  preserveScale?: boolean;
}

type ImageWorkspaceOps = MinimalWorkspaceOps & Partial<Pick<RestrictedWorkspaceOps, "statFile" | "updateJsonFile">>;

async function workspaceFileIdentity(
  statFile: RestrictedWorkspaceOps["statFile"], relPath: string,
): Promise<string | undefined> {
  try {
    return (await statFile(relPath)).identity;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return undefined;
  }
}

async function reconcileWrittenImages(
  ops: ImageWorkspaceOps, writtenPaths: string[], signal?: AbortSignal,
): Promise<void> {
  if (writtenPaths.length === 0 || !ops.statFile || !ops.updateJsonFile) return;
  const statFile = ops.statFile.bind(ops);
  const manifestPath = "src/assets.manifest.json";
  if ((await workspaceFileIdentity(statFile, manifestPath)) === undefined) return;
  await ops.updateJsonFile(manifestPath, async (parsed) => {
    signal?.throwIfAborted();
    const manifest = AssetsManifestSchema.parse(parsed);
    if (manifest.slots.length === 0) return undefined;
    // Compare the current files after atomic replacement. This matches aliases on
    // case-insensitive volumes without conflating distinct files on case-sensitive ones.
    const writtenIdentities = new Set(await Promise.all(writtenPaths.map((rel) => workspaceFileIdentity(statFile, rel))));
    const updates = new Map<string, { adoptedHash: string; expectedWidth: number; expectedHeight: number }>();
    let changed = false;
    const slots = [];
    for (const slot of manifest.slots) {
      const identity = await workspaceFileIdentity(statFile, slot.adoptedPath);
      if (identity === undefined || !writtenIdentities.has(identity)) {
        slots.push(slot);
        continue;
      }
      let update = updates.get(identity);
      if (!update) {
        const bytes = await ops.readBytes(slot.adoptedPath, { ...MEDIA_FILE_LIMIT, ...(signal ? { signal } : {}) });
        const { width, height } = probeImageBytes(bytes);
        update = { adoptedHash: sha256Hex(bytes), expectedWidth: width, expectedHeight: height };
        updates.set(identity, update);
      }
      changed ||= slot.adoptedHash !== update.adoptedHash ||
        slot.expectedWidth !== update.expectedWidth || slot.expectedHeight !== update.expectedHeight;
      slots.push({ ...slot, ...update });
    }
    signal?.throwIfAborted();
    return changed ? AssetsManifestSchema.parse({ ...manifest, slots }) : undefined;
  });
}

export async function processImageInWorkspace(
  ops: ImageWorkspaceOps,
  args: ImageProcessArgs,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  const safeInput = assertSafeRelativePosixPath(args.inputPath);
  const safeOutput = args.outputPath?.trim() ? assertTrackedSourcePath(args.outputPath.trim()) : undefined;
  const safeOutputDir = args.outputDir?.trim() ? assertTrackedSourcePath(args.outputDir.trim()) : undefined;
  const keyColor = args.keyColorHex === undefined ? undefined : parseRgbHexColor(args.keyColorHex);
  const decoded = decodePngRgba(await ops.readBytes(safeInput, { ...MEDIA_FILE_LIMIT, ...(signal ? { signal } : {}) }));

  if (args.op === "grid_split") {
    const cols = args.cols ?? 1;
    const rows = args.rows ?? 1;
    if (![cols, rows].every((n) => Number.isInteger(n) && n >= 1 && n <= 32)) {
      throw new Error("Grid rows and columns must be integers from 1 through 32");
    }
    if (decoded.width % cols !== 0 || decoded.height % rows !== 0) {
      throw new Error(`Grid ${cols}x${rows} must evenly divide the ${decoded.width}x${decoded.height} image`);
    }
    const frameW = decoded.width / cols;
    const frameH = decoded.height / rows;
    const dir = safeOutputDir ?? path.posix.dirname(safeInput);
    const baseDir = dir === "." ? "" : `${assertTrackedSourcePath(dir)}/`;
    const prefix = (args.prefix ?? path.posix.basename(safeInput).replace(/\.png$/i, "")).replace(/[^a-zA-Z0-9_-]/g, "_") || "frame";
    const paths = Array.from({ length: rows * cols }, (_, index) =>
      assertTrackedSourcePath(`${baseDir}${prefix}_${String(index).padStart(2, "0")}.png`),
    );
    const frames: string[] = [];
    const framePositions: Array<{ path: string; row: number; column: number; index: number }> = [];
    try {
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          signal?.throwIfAborted();
          const tile = cropRgba(decoded, c * frameW, r * frameH, frameW, frameH);
          if (args.skipEmpty) {
            let anyOpaque = false;
            for (let i = 3; i < tile.rgba.length; i += 4) {
              if (tile.rgba[i]! > 0) {
                anyOpaque = true;
                break;
              }
            }
            if (!anyOpaque) continue;
          }
          const frameIndex = r * cols + c;
          const rel = paths[frameIndex]!;
          await ops.writeBytes(rel, encodePngRgba(tile), MEDIA_FILE_LIMIT);
          frames.push(rel);
          framePositions.push({ path: rel, row: r, column: c, index: frameIndex });
        }
      }
    } finally {
      if (!signal?.aborted) await reconcileWrittenImages(ops, frames, signal);
    }
    return {
      op: "grid_split",
      inputPath: safeInput,
      cols,
      rows,
      frameWidth: frameW,
      frameHeight: frameH,
      frameCount: frames.length,
      frames,
      framePositions,
    };
  }

  const outPath = safeOutput ?? assertTrackedSourcePath(safeInput);
  if (!outPath.toLowerCase().endsWith(".png")) {
    throw new Error(`Image processing outputPath must end with .png (got "${outPath}")`);
  }
  let resultImg: DecodedRgbaImage;
  const extra: Record<string, unknown> = {};

  if (args.op === "bg_remove") {
    resultImg = removeBackgroundRgba(decoded, {
      ...(args.tolerance !== undefined ? { tolerance: args.tolerance } : {}),
      ...(keyColor ? { keyColor } : {}),
      ...(args.feather !== undefined ? { feather: args.feather } : {}),
    });
  } else if (args.op === "trim") {
    const trimmed = trimTransparentRgba(decoded, args.padding ?? 0);
    resultImg = trimmed.image;
    extra.trimBox = trimmed.box;
  } else if (args.op === "crop") {
    if (args.width === undefined || args.height === undefined) {
      throw new Error("crop requires width and height");
    }
    resultImg = cropRgba(decoded, args.x ?? 0, args.y ?? 0, args.width, args.height);
  } else if (args.op === "resize") {
    if (args.width === undefined || args.height === undefined) {
      throw new Error("resize requires width and height");
    }
    resultImg = resizeRgba(decoded, args.width, args.height, args.interpolation ?? "bilinear");
  } else if (args.op === "fix_pixel_art") {
    const fixed = fixPixelArtRgba(decoded, {
      ...(args.targetWidth !== undefined ? { targetWidth: args.targetWidth } : {}),
      ...(args.targetHeight !== undefined ? { targetHeight: args.targetHeight } : {}),
      ...(args.mergeDistance !== undefined ? { mergeDistance: args.mergeDistance } : {}),
      ...(args.preserveScale !== undefined ? { preserveScale: args.preserveScale } : {}),
    });
    resultImg = fixed.image;
    extra.logicalWidth = fixed.logicalWidth;
    extra.logicalHeight = fixed.logicalHeight;
    extra.scale = fixed.scale;
    extra.paletteSize = fixed.paletteSize;
  } else {
    throw new Error(`Unsupported image_process op: ${String(args.op)}`);
  }

  const encoded = encodePngRgba(resultImg);
  signal?.throwIfAborted();
  await ops.writeBytes(outPath, encoded, MEDIA_FILE_LIMIT);
  await reconcileWrittenImages(ops, [outPath], signal);
  return {
    op: args.op,
    inputPath: safeInput,
    outputPath: outPath,
    origWidth: decoded.width,
    origHeight: decoded.height,
    width: resultImg.width,
    height: resultImg.height,
    bytes: encoded.byteLength,
    ...extra,
  };
}

export async function checkPixelArtInWorkspace(
  ops: MinimalWorkspaceOps,
  relPath: string,
  expected: PixelArtCheckExpectations = {},
): Promise<PixelArtCheckReport & { path: string }> {
  const safePath = assertSafeRelativePosixPath(relPath);
  const decoded = decodePngRgba(await ops.readBytes(safePath, MEDIA_FILE_LIMIT));
  return {
    ...checkPixelArtRgba(decoded, expected),
    path: safePath,
  };
}

export interface GenerateAudioArgs {
  preset: AudioPresetId;
  outputPath: string;
  durationSec?: number;
  frequencyHz?: number;
  volume?: number;
  seed?: number;
}

export async function generateProceduralWavAudio(
  ops: MinimalWorkspaceOps,
  args: GenerateAudioArgs,
): Promise<{ outputPath: string; preset: AudioPresetId; durationSec: number; sampleRate: number; bytes: number }> {
  if (!AUDIO_PRESETS.includes(args.preset)) {
    throw new Error(`Unknown audio preset: ${String(args.preset)}`);
  }
  const rawOut = args.outputPath.trim();
  if (!rawOut) throw new Error("outputPath is required");
  const outRel = assertTrackedSourcePath(
    rawOut.toLowerCase().endsWith(".wav") ? rawOut : `${rawOut}.wav`,
  );
  const synth = synthesizeProceduralWavBuffer({
    preset: args.preset,
    ...(args.durationSec !== undefined ? { durationSec: args.durationSec } : {}),
    ...(args.frequencyHz !== undefined ? { frequencyHz: args.frequencyHz } : {}),
    ...(args.volume !== undefined ? { volume: args.volume } : {}),
    ...(args.seed !== undefined ? { seed: args.seed } : {}),
  });
  await ops.writeBytes(outRel, synth.wavBuffer, MEDIA_FILE_LIMIT);
  return {
    outputPath: outRel,
    preset: synth.preset,
    durationSec: synth.durationSec,
    sampleRate: synth.sampleRate,
    bytes: synth.bytes,
  };
}
