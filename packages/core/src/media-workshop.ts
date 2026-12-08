import {
  AUDIO_PRESETS,
  AssetsManifestSchema,
  MAX_PIXEL_ART_TARGET_DIMENSION,
  MAX_MEDIA_FILE_BYTES,
  MAX_MODEL3D_FILE_BYTES,
  assertSafeRelativePosixPath,
  assertTrackedSourcePath,
  type AudioPresetId,
  type PixelArtCheckExpectations,
  type PixelArtCheckItem,
  type PixelArtCheckReport,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { decode as decodeJpeg } from "jpeg-js";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import path from "node:path";
import { probeImageBytes } from "./image-probe.js";
import { workspaceFileIdentity, type RestrictedWorkspaceOps } from "./sandbox.js";

export {
  AUDIO_PRESETS,
  MAX_MEDIA_FILE_BYTES,
  MAX_MODEL3D_FILE_BYTES,
  type AudioPresetId,
  type PixelArtCheckExpectations,
  type PixelArtCheckItem,
  type PixelArtCheckReport,
};
export interface MinimalWorkspaceOps {
  readBytes(relPath: string, opts?: { maxFileBytes?: number; signal?: AbortSignal }): Promise<Buffer>;
  writeBytes(relPath: string, data: Uint8Array, opts?: { maxFileBytes?: number; signal?: AbortSignal }): Promise<{ bytes: number }>;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_IMAGE_DIM = 4096;
const MAX_IMAGE_PIXELS = 4 * 1024 * 1024;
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

const VP8L_CODE_LENGTH_ORDER = [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;

const VP8L_DISTANCE_MAP: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [1, 0], [1, 1], [-1, 1], [0, 2], [2, 0], [1, 2], [-1, 2],
  [2, 1], [-2, 1], [2, 2], [-2, 2], [0, 3], [3, 0], [1, 3], [-1, 3],
  [3, 1], [-3, 1], [2, 3], [-2, 3], [3, 2], [-3, 2], [0, 4], [4, 0],
  [1, 4], [-1, 4], [4, 1], [-4, 1], [3, 3], [-3, 3], [2, 4], [-2, 4],
  [4, 2], [-4, 2], [0, 5], [3, 4], [-3, 4], [4, 3], [-4, 3], [5, 0],
  [1, 5], [-1, 5], [5, 1], [-5, 1], [2, 5], [-2, 5], [5, 2], [-5, 2],
  [4, 4], [-4, 4], [3, 5], [-3, 5], [5, 3], [-5, 3], [0, 6], [6, 0],
  [1, 6], [-1, 6], [6, 1], [-6, 1], [2, 6], [-2, 6], [6, 2], [-6, 2],
  [4, 5], [-4, 5], [5, 4], [-5, 4], [3, 6], [-3, 6], [6, 3], [-6, 3],
  [0, 7], [7, 0], [1, 7], [-1, 7], [5, 5], [-5, 5], [7, 1], [-7, 1],
  [4, 6], [-4, 6], [6, 4], [-6, 4], [2, 7], [-2, 7], [7, 2], [-7, 2],
  [3, 7], [-3, 7], [7, 3], [-7, 3], [5, 6], [-5, 6], [6, 5], [-6, 5],
  [8, 0], [4, 7], [-4, 7], [7, 4], [-7, 4], [8, 1], [8, 2], [6, 6],
  [-6, 6], [8, 3], [5, 7], [-5, 7], [7, 5], [-7, 5], [8, 4], [6, 7],
  [-6, 7], [7, 6], [-7, 6], [8, 5], [7, 7], [-7, 7], [8, 6], [8, 7],
];

class Vp8lBitReader {
  private bytePos = 0;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(private readonly data: Uint8Array) {}

  get remainingBits(): number {
    return (this.data.byteLength - this.bytePos) * 8 + this.bitCount;
  }

  private refill(minBits: number): void {
    while (this.bitCount < minBits && this.bytePos < this.data.byteLength) {
      this.bitBuf = (this.bitBuf | (this.data[this.bytePos++]! << this.bitCount)) >>> 0;
      this.bitCount += 8;
    }
  }

  readBits(n: number): number {
    if (n === 0) return 0;
    if (n > 24) {
      const lo = this.readBits(16);
      const hi = this.readBits(n - 16);
      return lo + hi * 65536;
    }
    this.refill(n);
    if (this.bitCount < n) {
      throw new Error("Unexpected end of WebP VP8L bitstream");
    }
    const val = this.bitBuf & ((1 << n) - 1);
    this.bitBuf >>>= n;
    this.bitCount -= n;
    return val;
  }

  peekBits(n: number): number {
    this.refill(n);
    return this.bitBuf & ((1 << n) - 1);
  }

  skipBits(n: number): void {
    if (n === 0) return;
    this.refill(n);
    if (this.bitCount < n) {
      throw new Error("Unexpected end of WebP VP8L bitstream");
    }
    this.bitBuf >>>= n;
    this.bitCount -= n;
  }
}

const MAX_VP8L_HUFFMAN_GROUPS = 1024;
const MAX_VP8L_HUFFMAN_TABLE_BYTES = 8 * 1024 * 1024;
interface Vp8lHuffmanBudget { groups: number; bytes: number }

function reserveVp8lHuffmanBytes(budget: Vp8lHuffmanBudget, bytes: number): void {
  budget.bytes -= bytes;
  if (budget.bytes < 0) throw new Error("WebP VP8L aggregate Huffman table byte budget exceeded");
}

type Vp8lHuffmanTree =
  | { kind: "empty" }
  | { kind: "single"; symbol: number }
  | { kind: "pair"; sym0: number; sym1: number }
  | { kind: "table"; fastSym: Int32Array; fastLen: Uint8Array; trie: Int32Array };

function reverseBits(code: number, len: number): number {
  let out = 0;
  let v = code;
  for (let i = 0; i < len; i++) {
    out = (out << 1) | (v & 1);
    v >>>= 1;
  }
  return out;
}

function buildVp8lHuffmanTree(codeLengths: Int32Array, budget: Vp8lHuffmanBudget): Vp8lHuffmanTree {
  reserveVp8lHuffmanBytes(budget, 16 * Int32Array.BYTES_PER_ELEMENT);
  const blCount = new Int32Array(16);
  let activeCount = 0;
  let singleSymbol = -1;
  let maxLen = 0;
  for (let sym = 0; sym < codeLengths.length; sym++) {
    const len = codeLengths[sym]!;
    if (len < 0 || len > 15) {
      throw new Error(`Invalid WebP VP8L Huffman code length: ${len}`);
    }
    if (len > 0) {
      blCount[len]!++;
      activeCount++;
      singleSymbol = sym;
      if (len > maxLen) maxLen = len;
    }
  }
  if (activeCount === 0) {
    return { kind: "empty" };
  }
  if (activeCount === 1) {
    return { kind: "single", symbol: singleSymbol };
  }

  let kraft = 0;
  for (let len = 1; len <= maxLen; len++) {
    kraft += blCount[len]! << (maxLen - len);
  }
  if (kraft !== 1 << maxLen) {
    throw new Error("Invalid WebP VP8L Huffman code table (non-canonical Kraft sum)");
  }

  const trieLength = Math.max(4, activeCount * 4);
  reserveVp8lHuffmanBytes(budget, (16 + 256 + trieLength) * Int32Array.BYTES_PER_ELEMENT + 256);
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]!) << 1;
    nextCode[bits] = code;
  }

  const fastSym = new Int32Array(256);
  const fastLen = new Uint8Array(256);
  const trie = new Int32Array(trieLength);
  let nextNode = 1;

  for (let sym = 0; sym < codeLengths.length; sym++) {
    const len = codeLengths[sym]!;
    if (len === 0) continue;
    const canonical = nextCode[len]!++;
    if (len <= 8) {
      const rev = reverseBits(canonical, len);
      const step = 1 << len;
      for (let i = rev; i < 256; i += step) {
        fastSym[i] = sym;
        fastLen[i] = len;
      }
    }
    let node = 0;
    for (let b = len - 1; b >= 0; b--) {
      const bit = (canonical >>> b) & 1;
      const slot = node * 2 + bit;
      if (b === 0) {
        trie[slot] = -1 - sym;
      } else {
        let child = trie[slot]!;
        if (child === 0) {
          child = nextNode++;
          trie[slot] = child;
        }
        node = child;
      }
    }
  }
  return { kind: "table", fastSym, fastLen, trie };
}

function decodeVp8lSymbol(tree: Vp8lHuffmanTree, reader: Vp8lBitReader): number {
  if (tree.kind === "single") return tree.symbol;
  if (tree.kind === "pair") return reader.readBits(1) === 0 ? tree.sym0 : tree.sym1;
  if (tree.kind === "empty") throw new Error("Attempted to decode from empty WebP VP8L Huffman tree");
  const peek = reader.peekBits(8);
  const fl = tree.fastLen[peek]!;
  if (fl > 0) {
    reader.skipBits(fl);
    return tree.fastSym[peek]!;
  }
  let node = 0;
  while (true) {
    const bit = reader.readBits(1);
    const next = tree.trie[node * 2 + bit]!;
    if (next === 0) throw new Error("Invalid WebP VP8L Huffman code in bitstream");
    if (next < 0) return -1 - next;
    node = next;
  }
}

function readVp8lHuffmanCode(reader: Vp8lBitReader, alphabetSize: number, budget: Vp8lHuffmanBudget): Vp8lHuffmanTree {
  const isSimple = reader.readBits(1);
  if (isSimple === 1) {
    const numSymbols = reader.readBits(1) + 1;
    const isFirst8Bits = reader.readBits(1);
    const sym0 = reader.readBits(isFirst8Bits ? 8 : 1);
    if (sym0 >= alphabetSize) {
      throw new Error(`WebP VP8L simple Huffman symbol out of bounds: ${sym0} >= ${alphabetSize}`);
    }
    if (numSymbols === 1) {
      return { kind: "single", symbol: sym0 };
    }
    const sym1 = reader.readBits(8);
    if (sym1 >= alphabetSize) {
      throw new Error(`WebP VP8L simple Huffman symbol out of bounds: ${sym1} >= ${alphabetSize}`);
    }
    return { kind: "pair", sym0, sym1 };
  }

  const numCodeLengths = reader.readBits(4) + 4;
  reserveVp8lHuffmanBytes(budget, (19 + alphabetSize) * Int32Array.BYTES_PER_ELEMENT);
  const clCodeLengths = new Int32Array(19);
  for (let i = 0; i < numCodeLengths; i++) {
    clCodeLengths[VP8L_CODE_LENGTH_ORDER[i]!] = reader.readBits(3);
  }
  const clTree = buildVp8lHuffmanTree(clCodeLengths, budget);

  const useMaxSymbol = reader.readBits(1);
  let maxSymbol = alphabetSize;
  if (useMaxSymbol === 1) {
    const lengthNBits = 2 + 2 * reader.readBits(3);
    maxSymbol = 2 + reader.readBits(lengthNBits);
    if (maxSymbol > alphabetSize) {
      throw new Error(`WebP VP8L max_symbol (${maxSymbol}) exceeds alphabet size (${alphabetSize})`);
    }
  }

  const codeLengths = new Int32Array(alphabetSize);
  let prevCodeLen = 8;
  let sym = 0;
  let remaining = maxSymbol;
  while (sym < alphabetSize) {
    if (remaining-- === 0) break;
    const codeLen = decodeVp8lSymbol(clTree, reader);
    if (codeLen < 16) {
      codeLengths[sym++] = codeLen;
      if (codeLen !== 0) prevCodeLen = codeLen;
    } else {
      const extraBits = codeLen === 16 ? 2 : codeLen === 17 ? 3 : 7;
      const repeatOffset = codeLen === 18 ? 11 : 3;
      const repeat = reader.readBits(extraBits) + repeatOffset;
      if (sym + repeat > alphabetSize) {
        throw new Error("WebP VP8L Huffman code length repeat exceeds alphabet size");
      }
      const val = codeLen === 16 ? prevCodeLen : 0;
      for (let r = 0; r < repeat; r++) {
        codeLengths[sym++] = val;
      }
    }
  }
  return buildVp8lHuffmanTree(codeLengths, budget);
}

function vp8lSubsampleSize(size: number, bits: number): number {
  return (size + (1 << bits) - 1) >> bits;
}

function decodeVp8lPrefixValue(prefixCode: number, reader: Vp8lBitReader): number {
  if (prefixCode < 4) return prefixCode + 1;
  const extraBits = (prefixCode - 2) >> 1;
  const offset = (2 + (prefixCode & 1)) << extraBits;
  return offset + reader.readBits(extraBits) + 1;
}

interface Vp8lHuffmanGroup {
  green: Vp8lHuffmanTree;
  red: Vp8lHuffmanTree;
  blue: Vp8lHuffmanTree;
  alpha: Vp8lHuffmanTree;
  dist: Vp8lHuffmanTree;
}

function decodeVp8lImageStream(
  reader: Vp8lBitReader,
  width: number,
  height: number,
  isTopLevel: boolean,
  budget: Vp8lHuffmanBudget,
): Uint32Array {
  const total = width * height;
  if (total <= 0 || total > MAX_IMAGE_PIXELS) {
    throw new Error(`WebP VP8L stream pixel count out of bounds: ${width}x${height}`);
  }

  const useColorCache = reader.readBits(1);
  let colorCacheBits = 0;
  let colorCache: Uint32Array | null = null;
  let colorCacheShift = 0;
  if (useColorCache === 1) {
    colorCacheBits = reader.readBits(4);
    if (colorCacheBits < 1 || colorCacheBits > 11) {
      throw new Error(`Invalid WebP VP8L color_cache_bits: ${colorCacheBits}`);
    }
    colorCache = new Uint32Array(1 << colorCacheBits);
    colorCacheShift = 32 - colorCacheBits;
  }

  let huffmanBits = 0;
  let metaWidth = 0;
  let metaImage: Uint32Array | null = null;
  let numGroups = 1;
  if (isTopLevel && reader.readBits(1) === 1) {
    huffmanBits = reader.readBits(3) + 2;
    metaWidth = vp8lSubsampleSize(width, huffmanBits);
    const metaHeight = vp8lSubsampleSize(height, huffmanBits);
    metaImage = decodeVp8lImageStream(reader, metaWidth, metaHeight, false, budget);
    let maxGroup = 0;
    for (let i = 0; i < metaImage.length; i++) {
      const g = (metaImage[i]! >>> 8) & 0xffff;
      if (g > maxGroup) maxGroup = g;
    }
    numGroups = maxGroup + 1;
    if (numGroups > 65536 || numGroups * 15 > reader.remainingBits) {
      throw new Error(`Invalid WebP VP8L Huffman group count: ${numGroups}`);
    }
  }

  budget.groups -= numGroups;
  if (budget.groups < 0) throw new Error("WebP VP8L aggregate Huffman group budget exceeded");

  const greenAlphabetSize = 256 + 24 + (colorCache ? colorCache.length : 0);
  const groups: Vp8lHuffmanGroup[] = [];
  for (let i = 0; i < numGroups; i++) {
    groups.push({
      green: readVp8lHuffmanCode(reader, greenAlphabetSize, budget),
      red: readVp8lHuffmanCode(reader, 256, budget),
      blue: readVp8lHuffmanCode(reader, 256, budget),
      alpha: readVp8lHuffmanCode(reader, 256, budget),
      dist: readVp8lHuffmanCode(reader, 40, budget),
    });
  }

  const pixels = new Uint32Array(total);
  let pos = 0;
  let x = 0;
  let y = 0;
  while (pos < total) {
    const group = metaImage
      ? groups[(metaImage[(y >> huffmanBits) * metaWidth + (x >> huffmanBits)]! >>> 8) & 0xffff]!
      : groups[0]!;
    const green = decodeVp8lSymbol(group.green, reader);
    if (green < 256) {
      const red = decodeVp8lSymbol(group.red, reader);
      const blue = decodeVp8lSymbol(group.blue, reader);
      const alpha = decodeVp8lSymbol(group.alpha, reader);
      const argb = ((alpha << 24) | (red << 16) | (green << 8) | blue) >>> 0;
      pixels[pos++] = argb;
      if (colorCache) {
        colorCache[Math.imul(0x1e35a7bd, argb) >>> colorCacheShift] = argb;
      }
      x++;
      if (x === width) {
        x = 0;
        y++;
      }
    } else if (green < 256 + 24) {
      const length = decodeVp8lPrefixValue(green - 256, reader);
      const distCode = decodeVp8lSymbol(group.dist, reader);
      const distSym = decodeVp8lPrefixValue(distCode, reader);
      let dist: number;
      if (distSym > 120) {
        dist = distSym - 120;
      } else {
        const [dx, dy] = VP8L_DISTANCE_MAP[distSym - 1]!;
        dist = dy * width + dx;
        if (dist < 1) dist = 1;
      }
      if (dist > pos || pos + length > total) {
        throw new Error(`Invalid WebP VP8L LZ77 back-reference (pos=${pos}, dist=${dist}, len=${length})`);
      }
      for (let i = 0; i < length; i++) {
        const px = pixels[pos - dist]!;
        pixels[pos++] = px;
        if (colorCache) {
          colorCache[Math.imul(0x1e35a7bd, px) >>> colorCacheShift] = px;
        }
      }
      x = pos % width;
      y = (pos - x) / width;
    } else {
      const cacheIdx = green - (256 + 24);
      if (!colorCache || cacheIdx >= colorCache.length) {
        throw new Error(`WebP VP8L color cache index out of bounds: ${cacheIdx}`);
      }
      const argb = colorCache[cacheIdx]!;
      pixels[pos++] = argb;
      x++;
      if (x === width) {
        x = 0;
        y++;
      }
    }
  }
  return pixels;
}

function vp8lAddPixels(a: number, b: number): number {
  const aa = ((a >>> 24) + (b >>> 24)) & 0xff;
  const rr = (((a >>> 16) & 0xff) + ((b >>> 16) & 0xff)) & 0xff;
  const gg = (((a >>> 8) & 0xff) + ((b >>> 8) & 0xff)) & 0xff;
  const bb = ((a & 0xff) + (b & 0xff)) & 0xff;
  return ((aa << 24) | (rr << 16) | (gg << 8) | bb) >>> 0;
}

function vp8lAvg2(a: number, b: number): number {
  const aa = (((a >>> 24) + (b >>> 24)) >>> 1) & 0xff;
  const rr = ((((a >>> 16) & 0xff) + ((b >>> 16) & 0xff)) >>> 1) & 0xff;
  const gg = ((((a >>> 8) & 0xff) + ((b >>> 8) & 0xff)) >>> 1) & 0xff;
  const bb = (((a & 0xff) + (b & 0xff)) >>> 1) & 0xff;
  return ((aa << 24) | (rr << 16) | (gg << 8) | bb) >>> 0;
}

function vp8lClampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function vp8lSelectPredictor(left: number, top: number, topLeft: number): number {
  const pa = (left >>> 24) + (top >>> 24) - (topLeft >>> 24);
  const pr = ((left >>> 16) & 0xff) + ((top >>> 16) & 0xff) - ((topLeft >>> 16) & 0xff);
  const pg = ((left >>> 8) & 0xff) + ((top >>> 8) & 0xff) - ((topLeft >>> 8) & 0xff);
  const pb = (left & 0xff) + (top & 0xff) - (topLeft & 0xff);
  const pL =
    Math.abs(pa - (left >>> 24)) +
    Math.abs(pr - ((left >>> 16) & 0xff)) +
    Math.abs(pg - ((left >>> 8) & 0xff)) +
    Math.abs(pb - (left & 0xff));
  const pT =
    Math.abs(pa - (top >>> 24)) +
    Math.abs(pr - ((top >>> 16) & 0xff)) +
    Math.abs(pg - ((top >>> 8) & 0xff)) +
    Math.abs(pb - (top & 0xff));
  return pL < pT ? left : top;
}

function vp8lClampAddSubtractFull(a: number, b: number, c: number): number {
  const aa = vp8lClampByte((a >>> 24) + (b >>> 24) - (c >>> 24));
  const rr = vp8lClampByte(((a >>> 16) & 0xff) + ((b >>> 16) & 0xff) - ((c >>> 16) & 0xff));
  const gg = vp8lClampByte(((a >>> 8) & 0xff) + ((b >>> 8) & 0xff) - ((c >>> 8) & 0xff));
  const bb = vp8lClampByte((a & 0xff) + (b & 0xff) - (c & 0xff));
  return ((aa << 24) | (rr << 16) | (gg << 8) | bb) >>> 0;
}

function vp8lClampAddSubtractHalf(a: number, b: number): number {
  const aa = vp8lClampByte((a >>> 24) + Math.trunc(((a >>> 24) - (b >>> 24)) / 2));
  const rr = vp8lClampByte(((a >>> 16) & 0xff) + Math.trunc((((a >>> 16) & 0xff) - ((b >>> 16) & 0xff)) / 2));
  const gg = vp8lClampByte(((a >>> 8) & 0xff) + Math.trunc((((a >>> 8) & 0xff) - ((b >>> 8) & 0xff)) / 2));
  const bb = vp8lClampByte((a & 0xff) + Math.trunc(((a & 0xff) - (b & 0xff)) / 2));
  return ((aa << 24) | (rr << 16) | (gg << 8) | bb) >>> 0;
}

function vp8lColorDelta(multiplierByte: number, channelByte: number): number {
  const t = (multiplierByte << 24) >> 24;
  const c = (channelByte << 24) >> 24;
  return (t * c) >> 5;
}

type Vp8lTransform =
  | { type: 0; width: number; height: number; sizeBits: number; subWidth: number; data: Uint32Array }
  | { type: 1; width: number; height: number; sizeBits: number; subWidth: number; data: Uint32Array }
  | { type: 2; width: number; height: number }
  | { type: 3; origWidth: number; packedWidth: number; height: number; widthBits: number; palette: Uint32Array };

function extractWebpVp8lPayload(bytes: Uint8Array): Uint8Array {
  const riffSize = bytes[4]! | (bytes[5]! << 8) | (bytes[6]! << 16) | ((bytes[7]! << 24) >>> 0);
  const riffEnd = Math.min(bytes.byteLength, 8 + riffSize);
  let pos = 12;
  let sawLossyVp8 = false;
  while (pos + 8 <= riffEnd) {
    const fourcc = String.fromCharCode(bytes[pos]!, bytes[pos + 1]!, bytes[pos + 2]!, bytes[pos + 3]!);
    const chunkSize =
      (bytes[pos + 4]! | (bytes[pos + 5]! << 8) | (bytes[pos + 6]! << 16) | ((bytes[pos + 7]! << 24) >>> 0)) >>> 0;
    const dataStart = pos + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > bytes.byteLength) {
      throw new Error(`Truncated WebP "${fourcc}" chunk`);
    }
    if (fourcc === "VP8X") {
      if (chunkSize < 10) throw new Error("Truncated WebP VP8X header");
      const flags = bytes[dataStart]!;
      if ((flags & 0x02) !== 0) {
        throw new Error("Animated WebP is not supported by image workshop operations; convert to PNG or JPEG first");
      }
    } else if (fourcc === "ANIM" || fourcc === "ANMF") {
      throw new Error("Animated WebP is not supported by image workshop operations; convert to PNG or JPEG first");
    } else if (fourcc === "VP8L") {
      return bytes.subarray(dataStart, dataEnd);
    } else if (fourcc === "VP8 ") {
      sawLossyVp8 = true;
    }
    pos = dataEnd + (chunkSize & 1);
  }
  if (sawLossyVp8) {
    throw new Error(
      "Unsupported lossy WebP (VP8) image: pure-JS decoder supports PNG, JPEG, and lossless WebP (VP8L); convert lossy WebP to PNG or JPEG first",
    );
  }
  throw new Error("Unsupported WebP container: missing VP8L lossless image chunk");
}

function decodeWebpLosslessRgba(bytes: Uint8Array): DecodedRgbaImage {
  const vp8l = extractWebpVp8lPayload(bytes);
  if (vp8l.byteLength < 5 || vp8l[0] !== 0x2f) {
    throw new Error("Invalid WebP VP8L signature byte");
  }
  const reader = new Vp8lBitReader(vp8l.subarray(1));
  const width = reader.readBits(14) + 1;
  const height = reader.readBits(14) + 1;
  reader.readBits(1); // alpha_is_used hint
  const version = reader.readBits(3);
  if (version !== 0) {
    throw new Error(`Unsupported WebP VP8L version: ${version}`);
  }
  assertImageDimensions(width, height);

  const budget = { groups: MAX_VP8L_HUFFMAN_GROUPS, bytes: MAX_VP8L_HUFFMAN_TABLE_BYTES };
  const transforms: Vp8lTransform[] = [];
  const seenTransformTypes = new Set<number>();
  let curWidth = width;
  while (reader.readBits(1) === 1) {
    const tType = reader.readBits(2);
    if (seenTransformTypes.has(tType)) {
      throw new Error(`Duplicate WebP VP8L transform type: ${tType}`);
    }
    seenTransformTypes.add(tType);
    if (tType === 0 || tType === 1) {
      const sizeBits = reader.readBits(3) + 2;
      const subWidth = vp8lSubsampleSize(curWidth, sizeBits);
      const subHeight = vp8lSubsampleSize(height, sizeBits);
      const data = decodeVp8lImageStream(reader, subWidth, subHeight, false, budget);
      transforms.push({ type: tType, width: curWidth, height, sizeBits, subWidth, data });
    } else if (tType === 2) {
      transforms.push({ type: 2, width: curWidth, height });
    } else {
      const colorTableSize = reader.readBits(8) + 1;
      const palette = decodeVp8lImageStream(reader, colorTableSize, 1, false, budget);
      for (let i = 1; i < colorTableSize; i++) {
        palette[i] = vp8lAddPixels(palette[i]!, palette[i - 1]!);
      }
      const widthBits = colorTableSize <= 2 ? 3 : colorTableSize <= 4 ? 2 : colorTableSize <= 16 ? 1 : 0;
      const origWidth = curWidth;
      curWidth = vp8lSubsampleSize(curWidth, widthBits);
      transforms.push({ type: 3, origWidth, packedWidth: curWidth, height, widthBits, palette });
    }
  }

  let pixels = decodeVp8lImageStream(reader, curWidth, height, true, budget);

  for (let ti = transforms.length - 1; ti >= 0; ti--) {
    const tr = transforms[ti]!;
    if (tr.type === 2) {
      for (let i = 0; i < pixels.length; i++) {
        const argb = pixels[i]!;
        const g = (argb >>> 8) & 0xff;
        const r = (((argb >>> 16) & 0xff) + g) & 0xff;
        const b = ((argb & 0xff) + g) & 0xff;
        pixels[i] = ((argb & 0xff00ff00) | (r << 16) | b) >>> 0;
      }
    } else if (tr.type === 1) {
      const { width: w, height: h, sizeBits, subWidth, data } = tr;
      for (let y = 0; y < h; y++) {
        const subRow = (y >> sizeBits) * subWidth;
        const rowOff = y * w;
        for (let x = 0; x < w; x++) {
          const ct = data[subRow + (x >> sizeBits)]!;
          const greenToRed = ct & 0xff;
          const greenToBlue = (ct >>> 8) & 0xff;
          const redToBlue = (ct >>> 16) & 0xff;
          const argb = pixels[rowOff + x]!;
          const g = (argb >>> 8) & 0xff;
          const r = (((argb >>> 16) & 0xff) + vp8lColorDelta(greenToRed, g)) & 0xff;
          let b = ((argb & 0xff) + vp8lColorDelta(greenToBlue, g)) & 0xff;
          b = (b + vp8lColorDelta(redToBlue, r)) & 0xff;
          pixels[rowOff + x] = ((argb & 0xff00ff00) | (r << 16) | b) >>> 0;
        }
      }
    } else if (tr.type === 0) {
      const { width: w, height: h, sizeBits, subWidth, data } = tr;
      pixels[0] = vp8lAddPixels(pixels[0]!, 0xff000000);
      for (let x = 1; x < w; x++) {
        pixels[x] = vp8lAddPixels(pixels[x]!, pixels[x - 1]!);
      }
      for (let y = 1; y < h; y++) {
        const rowOff = y * w;
        pixels[rowOff] = vp8lAddPixels(pixels[rowOff]!, pixels[rowOff - w]!);
        const subRow = (y >> sizeBits) * subWidth;
        for (let x = 1; x < w; x++) {
          const mode = (data[subRow + (x >> sizeBits)]! >>> 8) & 0xff;
          const pos = rowOff + x;
          const left = pixels[pos - 1]!;
          const top = pixels[pos - w]!;
          const topLeft = pixels[pos - w - 1]!;
          const topRight = pixels[pos - w + 1]!;
          let pred: number;
          switch (mode) {
            case 0: pred = 0xff000000; break;
            case 1: pred = left; break;
            case 2: pred = top; break;
            case 3: pred = topRight; break;
            case 4: pred = topLeft; break;
            case 5: pred = vp8lAvg2(vp8lAvg2(left, topRight), top); break;
            case 6: pred = vp8lAvg2(left, topLeft); break;
            case 7: pred = vp8lAvg2(left, top); break;
            case 8: pred = vp8lAvg2(topLeft, top); break;
            case 9: pred = vp8lAvg2(top, topRight); break;
            case 10: pred = vp8lAvg2(vp8lAvg2(left, topLeft), vp8lAvg2(top, topRight)); break;
            case 11: pred = vp8lSelectPredictor(left, top, topLeft); break;
            case 12: pred = vp8lClampAddSubtractFull(left, top, topLeft); break;
            case 13: pred = vp8lClampAddSubtractHalf(vp8lAvg2(left, top), topLeft); break;
            default:
              throw new Error(`Invalid WebP VP8L predictor mode: ${mode}`);
          }
          pixels[pos] = vp8lAddPixels(pixels[pos]!, pred);
        }
      }
    } else {
      const { origWidth, packedWidth, height: h, widthBits, palette } = tr;
      const unpacked = new Uint32Array(origWidth * h);
      const bitsPerPixel = 8 >> widthBits;
      const mask = (1 << bitsPerPixel) - 1;
      const xMask = (1 << widthBits) - 1;
      for (let y = 0; y < h; y++) {
        const srcRow = y * packedWidth;
        const dstRow = y * origWidth;
        for (let x = 0; x < origWidth; x++) {
          const packedGreen = (pixels[srcRow + (x >> widthBits)]! >>> 8) & 0xff;
          const idx = (packedGreen >>> ((x & xMask) * bitsPerPixel)) & mask;
          unpacked[dstRow + x] = idx < palette.length ? palette[idx]! : 0;
        }
      }
      pixels = unpacked;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < pixels.length; i++, j += 4) {
    const argb = pixels[i]!;
    rgba[j] = (argb >>> 16) & 0xff;
    rgba[j + 1] = (argb >>> 8) & 0xff;
    rgba[j + 2] = argb & 0xff;
    rgba[j + 3] = (argb >>> 24) & 0xff;
  }
  return { width, height, rgba };
}

export function decodeImageRgba(bytes: Uint8Array): DecodedRgbaImage {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_MEDIA_FILE_BYTES) {
    throw new Error(`Image size (${bytes.byteLength} bytes) out of allowed bounds (1..${MAX_MEDIA_FILE_BYTES})`);
  }
  const probed = probeImageBytes(bytes);
  assertImageDimensions(probed.width, probed.height);
  if (probed.mediaType === "image/png") {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return decodePngRgba(buf);
  }
  if (probed.mediaType === "image/jpeg") {
    const decoded = decodeJpeg(bytes, {
      useTArray: true,
      formatAsRGBA: true,
      maxResolutionInMP: 64,
      maxMemoryUsageInMB: 64,
    });
    assertImageDimensions(decoded.width, decoded.height);
    const expectedBytes = decoded.width * decoded.height * 4;
    if (decoded.data.byteLength !== expectedBytes) {
      throw new Error(`Invalid decoded JPEG RGBA buffer length (${decoded.data.byteLength} !== ${expectedBytes})`);
    }
    return { width: decoded.width, height: decoded.height, rgba: new Uint8Array(decoded.data) };
  }
  return decodeWebpLosslessRgba(bytes);
}

export interface SpriteAtlasFrameEntry {
  frame: { x: number; y: number; w: number; h: number };
  rotated: boolean;
  trimmed: boolean;
  spriteSourceSize: { x: number; y: number; w: number; h: number };
  sourceSize: { w: number; h: number };
  pivot: { x: number; y: number };
}

export interface SpriteAtlasJson {
  frames: Record<string, SpriteAtlasFrameEntry>;
  meta: {
    app: "pressmake";
    version: "1";
    image: string;
    format: "RGBA8888";
    size: { w: number; h: number };
    scale: "1";
  };
}

export interface EmitAtlasJsonOptions {
  imagePath: string;
  atlasPath?: string;
  imageWidth: number;
  imageHeight: number;
  cols: number;
  rows: number;
  prefix: string;
  framePositions?: ReadonlyArray<{ path?: string; row: number; column: number; index: number }>;
}

export function emitAtlasJson(opts: EmitAtlasJsonOptions): SpriteAtlasJson {
  const { imagePath, imageWidth, imageHeight, cols, rows, prefix } = opts;
  assertImageDimensions(imageWidth, imageHeight);
  if (![cols, rows].every((n) => Number.isInteger(n) && n >= 1 && n <= 32)) {
    throw new Error("Atlas grid rows and columns must be integers from 1 through 32");
  }
  if (imageWidth % cols !== 0 || imageHeight % rows !== 0) {
    throw new Error(`Atlas grid ${cols}x${rows} must evenly divide the ${imageWidth}x${imageHeight} image`);
  }
  const frameW = imageWidth / cols;
  const frameH = imageHeight / rows;
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "_") || "frame";
  const positions = opts.framePositions ?? (() => {
    const list: Array<{ row: number; column: number; index: number }> = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        list.push({ row: r, column: c, index: r * cols + c });
      }
    }
    return list;
  })();

  const frames: Record<string, SpriteAtlasFrameEntry> = {};
  for (const pos of positions) {
    const key = `${cleanPrefix}_${String(pos.index).padStart(2, "0")}`;
    frames[key] = {
      frame: { x: pos.column * frameW, y: pos.row * frameH, w: frameW, h: frameH },
      rotated: false,
      trimmed: false,
      spriteSourceSize: { x: 0, y: 0, w: frameW, h: frameH },
      sourceSize: { w: frameW, h: frameH },
      pivot: { x: 0.5, y: 0.5 },
    };
  }

  return {
    frames,
    meta: {
      app: "pressmake",
      version: "1",
      image: opts.atlasPath ? path.posix.relative(path.posix.dirname(opts.atlasPath), imagePath) : path.posix.basename(imagePath),
      format: "RGBA8888",
      size: { w: imageWidth, h: imageHeight },
      scale: "1",
    },
  };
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

export interface RemoveBackgroundOptions {
  tolerance?: number;
  keyColor?: [number, number, number];
  feather?: number;
  /**
   * Decontaminate the 1-2 px foreground rim that still carries the background colour
   * (white fringes / green-screen halos): un-mix each rim pixel against the nearest
   * solid interior colour and lower its alpha by the estimated coverage. Default false.
   */
  despill?: boolean;
  /**
   * Also clear background-coloured regions that are fully enclosed by the subject
   * (the gap between legs, the inside of a handle). Default false.
   */
  removeInteriorHoles?: boolean;
  /** Smallest enclosed hole (in pixels) that removeInteriorHoles clears, so 1-3 px eye highlights survive. Default 4. */
  minHolePixels?: number;
  /**
   * When true, checks if decoded pixels already have a clean native straight-alpha exterior margin
   * and returns the pixels untouched instead of double-keying native-alpha output. Default false.
   */
  preserveNativeAlpha?: boolean;
}

/**
 * Checks whether a decoded RGBA image already has a clean native-alpha exterior border
 * (>=85% perimeter pixels transparent with alpha <= 8 and at least some visible interior subject).
 */
export function hasCleanNativeAlphaMargin(img: DecodedRgbaImage): boolean {
  const { width, height, rgba } = img;
  if (width < 2 || height < 2) return false;
  let borderTotal = 0;
  let borderTransparent = 0;
  const check = (x: number, y: number) => {
    borderTotal++;
    if (rgba[(y * width + x) * 4 + 3]! <= 8) borderTransparent++;
  };
  for (let x = 0; x < width; x++) {
    check(x, 0);
    if (height > 1) check(x, height - 1);
  }
  for (let y = 1; y < height - 1; y++) {
    check(0, y);
    if (width > 1) check(width - 1, y);
  }
  if (borderTotal === 0 || borderTransparent / borderTotal < 0.85) return false;
  let visiblePixels = 0;
  const total = width * height;
  for (let i = 0; i < total; i++) {
    if (rgba[i * 4 + 3]! > 16) visiblePixels++;
  }
  return visiblePixels >= Math.max(1, Math.floor(total * 0.002));
}

/**
 * Removes isolated tiny alpha speck components (e.g. 1-3 px residual chroma dots)
 * while preserving the main subject silhouettes.
 */
export function removeIsolatedAlphaSpecksRgba(
  img: DecodedRgbaImage,
  maxSpeckPixels = 3,
): DecodedRgbaImage {
  const { width, height } = img;
  const out = new Uint8Array(img.rgba);
  const total = width * height;
  if (maxSpeckPixels < 1 || total === 0) return { width, height, rgba: out };
  const visited = new Uint8Array(total);
  const comp = new Int32Array(total);
  let largestCompSize = 0;
  const smallComps: number[][] = [];

  for (let start = 0; start < total; start++) {
    if (visited[start] || out[start * 4 + 3]! <= 8) continue;
    let head = 0;
    let tail = 0;
    visited[start] = 1;
    comp[tail++] = start;
    while (head < tail) {
      const p = comp[head++]!;
      const x = p % width;
      const y = (p - x) / width;
      const push = (n: number) => {
        if (visited[n] || out[n * 4 + 3]! <= 8) return;
        visited[n] = 1;
        comp[tail++] = n;
      };
      if (x > 0) push(p - 1);
      if (x + 1 < width) push(p + 1);
      if (y > 0) push(p - width);
      if (y + 1 < height) push(p + width);
    }
    if (tail > largestCompSize) largestCompSize = tail;
    if (tail <= maxSpeckPixels) {
      const copy: number[] = [];
      for (let i = 0; i < tail; i++) copy.push(comp[i]!);
      smallComps.push(copy);
    }
  }

  // Only erase tiny specks when a larger subject exists (never wipe a tiny 2x2 icon).
  if (largestCompSize > maxSpeckPixels * 4) {
    for (const pixels of smallComps) {
      for (const p of pixels) {
        out[p * 4 + 3] = 0;
      }
    }
  }
  return { width, height, rgba: out };
}

export function removeBackgroundRgba(
  img: DecodedRgbaImage,
  opts: RemoveBackgroundOptions = {},
): DecodedRgbaImage {
  const { width, height } = img;
  const out = new Uint8Array(img.rgba);
  if (opts.preserveNativeAlpha && hasCleanNativeAlphaMargin(img)) {
    return { width, height, rgba: out };
  }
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

  if (opts.removeInteriorHoles) {
    const total = width * height;
    const minHole = Math.max(1, Math.min(total, Math.round(opts.minHolePixels ?? 4)));
    const seen = new Uint8Array(total);
    const comp = new Int32Array(total);
    const isBgColor = (p: number): boolean => {
      const idx = p * 4;
      return out[idx + 3] === 0 || colorDist(out[idx]!, out[idx + 1]!, out[idx + 2]!) <= tol;
    };
    for (let start = 0; start < total; start++) {
      if (visited[start] || seen[start] || !isBgColor(start)) continue;
      let cHead = 0;
      let cTail = 0;
      comp[cTail++] = start;
      seen[start] = 1;
      while (cHead < cTail) {
        const q = comp[cHead++]!;
        const qx = q % width;
        const qy = (q - qx) / width;
        const visit = (n: number) => {
          if (visited[n] || seen[n] || !isBgColor(n)) return;
          seen[n] = 1;
          comp[cTail++] = n;
        };
        if (qx > 0) visit(q - 1);
        if (qx + 1 < width) visit(q + 1);
        if (qy > 0) visit(q - width);
        if (qy + 1 < height) visit(q + width);
      }
      // Every unvisited bg-coloured component is enclosed: the border flood already reached the rest.
      if (cTail < minHole) continue;
      for (let i = 0; i < cTail; i++) {
        const p = comp[i]!;
        visited[p] = 1;
        out[p * 4 + 3] = 0;
      }
    }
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
  if (opts.despill) despillEdgeRgba(out, width, height, visited, seeds);
  return { width, height, rgba: out };
}

const DESPILL_RING_PX = 2;
const DESPILL_SEARCH_PX = DESPILL_RING_PX + 1;

/** Un-mix the rim pixels that touch removed background (Chebyshev distance 1..2). */
function despillEdgeRgba(
  out: Uint8Array,
  width: number,
  height: number,
  background: Uint8Array,
  seeds: ReadonlyArray<readonly [number, number, number]>,
): void {
  const total = width * height;
  const dist = new Uint8Array(total).fill(255);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  for (let p = 0; p < total; p++) {
    if (background[p]) {
      dist[p] = 0;
      queue[tail++] = p;
    }
  }
  if (tail === 0 || tail === total) return;
  while (head < tail) {
    const p = queue[head++]!;
    const d = dist[p]!;
    if (d >= DESPILL_SEARCH_PX) continue;
    const x = p % width;
    const y = (p - x) / width;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= height) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        if ((dx === 0 && dy === 0) || nx < 0 || nx >= width) continue;
        const n = ny * width + nx;
        if (dist[n]! <= d + 1) continue;
        dist[n] = d + 1;
        queue[tail++] = n;
      }
    }
  }
  const src = new Uint8Array(out);
  for (let p = 0; p < total; p++) {
    const d = dist[p]!;
    if (d < 1 || d > DESPILL_RING_PX) continue;
    const idx = p * 4;
    if (src[idx + 3] === 0) continue;
    const c0 = src[idx]!;
    const c1 = src[idx + 1]!;
    const c2 = src[idx + 2]!;
    let bg = seeds[0]!;
    let bestBg = Infinity;
    for (const s of seeds) {
      const sd = Math.max(Math.abs(c0 - s[0]), Math.abs(c1 - s[1]), Math.abs(c2 - s[2]));
      if (sd < bestBg) {
        bestBg = sd;
        bg = s;
      }
    }
    const x = p % width;
    const y = (p - x) / width;
    let f0 = 0;
    let f1 = 0;
    let f2 = 0;
    let count = 0;
    for (let dy = -DESPILL_SEARCH_PX; dy <= DESPILL_SEARCH_PX; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= height) continue;
      for (let dx = -DESPILL_SEARCH_PX; dx <= DESPILL_SEARCH_PX; dx++) {
        const nx = x + dx;
        if (nx < 0 || nx >= width) continue;
        const n = ny * width + nx;
        if (dist[n]! <= DESPILL_RING_PX || src[n * 4 + 3] === 0) continue;
        f0 += src[n * 4]!;
        f1 += src[n * 4 + 1]!;
        f2 += src[n * 4 + 2]!;
        count++;
      }
    }
    if (count > 0) {
      f0 /= count;
      f1 /= count;
      f2 /= count;
      const v0 = f0 - bg[0];
      const v1 = f1 - bg[1];
      const v2 = f2 - bg[2];
      const vv = v0 * v0 + v1 * v1 + v2 * v2;
      if (vv < 64) continue;
      const e0 = c0 - bg[0];
      const e1 = c1 - bg[1];
      const e2 = c2 - bg[2];
      const coverage = Math.max(0, Math.min(1, (e0 * v0 + e1 * v1 + e2 * v2) / vv));
      if (coverage >= 1) continue;
      // Only treat pixels that really lie on the bg→subject blend line as spill (keeps outlines/details).
      const residual = Math.max(
        Math.abs(e0 - coverage * v0),
        Math.abs(e1 - coverage * v1),
        Math.abs(e2 - coverage * v2),
      );
      if (residual > 48) continue;
      if (coverage < 0.04) {
        out[idx + 3] = 0;
        continue;
      }
      out[idx] = Math.max(0, Math.min(255, Math.round(bg[0] + e0 / coverage)));
      out[idx + 1] = Math.max(0, Math.min(255, Math.round(bg[1] + e1 / coverage)));
      out[idx + 2] = Math.max(0, Math.min(255, Math.round(bg[2] + e2 / coverage)));
      out[idx + 3] = Math.round(src[idx + 3]! * coverage);
    } else {
      // Thin features without a solid interior: classic key-channel suppression for chromatic keys.
      const maxKey = Math.max(bg[0], bg[1], bg[2]);
      const minKey = Math.min(bg[0], bg[1], bg[2]);
      if (maxKey - minKey < 40) continue;
      const k = bg[0] === maxKey ? 0 : bg[1] === maxKey ? 1 : 2;
      const channels = [c0, c1, c2];
      const others = channels.filter((_, i) => i !== k);
      const limit = Math.max(others[0]!, others[1]!);
      if (channels[k]! > limit) out[idx + k] = limit;
    }
  }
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

export type SpriteFrameAnchor = "bottom-center" | "center";

export interface NormalizeSpriteFramesOptions {
  cols: number;
  rows: number;
  /** Where each frame's subject is pinned on the shared canvas. Default "bottom-center" (feet on one baseline). */
  anchor?: SpriteFrameAnchor;
  /** Transparent margin added around the union box on every side. Default 1. */
  padding?: number;
  /** Pixels with alpha <= threshold are ignored when measuring a frame (filters AI haze). Default 8. */
  alphaThreshold?: number;
}

export interface NormalizeSpriteFramesResult {
  image: DecodedRgbaImage;
  cols: number;
  rows: number;
  frameCount: number;
  emptyFrameCount: number;
  frameWidth: number;
  frameHeight: number;
  anchor: SpriteFrameAnchor;
  /** Shared anchor pixel inside every output frame. */
  anchorPx: { x: number; y: number };
  /** Largest pairwise distance between per-frame anchors before / after normalization. */
  maxAnchorDriftBeforePx: number;
  maxAnchorDriftAfterPx: number;
}

interface FrameBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function scanFrameBox(
  img: DecodedRgbaImage, x0: number, y0: number, w: number, h: number, alphaThreshold: number,
): FrameBox | undefined {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = (y0 + y) * img.width;
    for (let x = 0; x < w; x++) {
      if (img.rgba[(row + x0 + x) * 4 + 3]! > alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return maxX < 0 ? undefined : { minX, minY, maxX, maxY };
}

function frameAnchor(box: FrameBox, anchor: SpriteFrameAnchor): { x: number; y: number } {
  const x = Math.floor((box.minX + box.maxX + 1) / 2);
  const y = anchor === "bottom-center" ? box.maxY + 1 : Math.floor((box.minY + box.maxY + 1) / 2);
  return { x, y };
}

function maxPairwiseDistance(points: ReadonlyArray<{ x: number; y: number }>): number {
  let best = 0;
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const d = Math.hypot(points[i]!.x - points[j]!.x, points[i]!.y - points[j]!.y);
      if (d > best) best = d;
    }
  }
  return Math.round(best * 1000) / 1000;
}

function assertGridDivides(img: DecodedRgbaImage, cols: number, rows: number): void {
  if (![cols, rows].every((n) => Number.isInteger(n) && n >= 1 && n <= 32)) {
    throw new Error("Grid rows and columns must be integers from 1 through 32");
  }
  if (img.width % cols !== 0 || img.height % rows !== 0) {
    throw new Error(`Grid ${cols}x${rows} must evenly divide the ${img.width}x${img.height} image`);
  }
}

/**
 * Re-registers every cell of a sprite sheet onto one shared, equally sized frame canvas so the
 * subject's anchor (feet or centre) no longer jitters between frames. Cell content is copied
 * verbatim (no resampling), only translated by whole pixels.
 */
export function normalizeSpriteFramesRgba(
  img: DecodedRgbaImage,
  opts: NormalizeSpriteFramesOptions,
): NormalizeSpriteFramesResult {
  const { cols, rows } = opts;
  assertGridDivides(img, cols, rows);
  const anchor: SpriteFrameAnchor = opts.anchor ?? "bottom-center";
  if (anchor !== "bottom-center" && anchor !== "center") {
    throw new Error(`normalize_frames anchor must be "bottom-center" or "center" (got "${String(anchor)}")`);
  }
  const padding = Math.max(0, Math.min(64, Math.round(opts.padding ?? 1)));
  const alphaThreshold = Math.max(0, Math.min(254, Math.round(opts.alphaThreshold ?? 8)));
  const cellW = img.width / cols;
  const cellH = img.height / rows;
  const frames: Array<{ col: number; row: number; box?: FrameBox; anchor?: { x: number; y: number } }> = [];
  let maxLeft = 0;
  let maxRight = 0;
  let maxUp = 0;
  let maxDown = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const box = scanFrameBox(img, c * cellW, r * cellH, cellW, cellH, alphaThreshold);
      if (!box) {
        frames.push({ col: c, row: r });
        continue;
      }
      const a = frameAnchor(box, anchor);
      maxLeft = Math.max(maxLeft, a.x - box.minX);
      maxRight = Math.max(maxRight, box.maxX + 1 - a.x);
      maxUp = Math.max(maxUp, a.y - box.minY);
      maxDown = Math.max(maxDown, box.maxY + 1 - a.y);
      frames.push({ col: c, row: r, box, anchor: a });
    }
  }
  const measured = frames.filter((f) => f.anchor !== undefined);
  if (measured.length === 0) {
    throw new Error("normalize_frames found no visible pixels in any frame (is the sheet fully transparent?)");
  }
  const halfW = Math.max(maxLeft, maxRight, 1);
  const frameWidth = 2 * halfW + 2 * padding;
  let anchorY: number;
  let frameHeight: number;
  if (anchor === "bottom-center") {
    anchorY = padding + Math.max(maxUp, 1);
    frameHeight = anchorY + maxDown + padding;
  } else {
    const halfH = Math.max(maxUp, maxDown, 1);
    anchorY = padding + halfH;
    frameHeight = 2 * halfH + 2 * padding;
  }
  const anchorX = padding + halfW;
  const outW = frameWidth * cols;
  const outH = frameHeight * rows;
  assertImageDimensions(outW, outH);
  const out = new Uint8Array(outW * outH * 4);
  for (const f of frames) {
    if (!f.box || !f.anchor) continue;
    const dx = anchorX - f.anchor.x;
    const dy = anchorY - f.anchor.y;
    // Copy the full cell (including faint haze below the alpha threshold), clipped to the new frame.
    for (let y = 0; y < cellH; y++) {
      const ty = y + dy;
      if (ty < 0 || ty >= frameHeight) continue;
      for (let x = 0; x < cellW; x++) {
        const tx = x + dx;
        if (tx < 0 || tx >= frameWidth) continue;
        const s = ((f.row * cellH + y) * img.width + f.col * cellW + x) * 4;
        if (img.rgba[s + 3] === 0) continue;
        const d = ((f.row * frameHeight + ty) * outW + f.col * frameWidth + tx) * 4;
        out[d] = img.rgba[s]!;
        out[d + 1] = img.rgba[s + 1]!;
        out[d + 2] = img.rgba[s + 2]!;
        out[d + 3] = img.rgba[s + 3]!;
      }
    }
  }
  const image: DecodedRgbaImage = { width: outW, height: outH, rgba: out };
  // Measure the result instead of trusting the arithmetic above.
  const afterAnchors: Array<{ x: number; y: number }> = [];
  for (const f of frames) {
    if (!f.anchor) continue;
    const box = scanFrameBox(image, f.col * frameWidth, f.row * frameHeight, frameWidth, frameHeight, alphaThreshold);
    if (box) afterAnchors.push(frameAnchor(box, anchor));
  }
  return {
    image,
    cols,
    rows,
    frameCount: cols * rows,
    emptyFrameCount: frames.length - measured.length,
    frameWidth,
    frameHeight,
    anchor,
    anchorPx: { x: anchorX, y: anchorY },
    maxAnchorDriftBeforePx: maxPairwiseDistance(measured.map((f) => f.anchor!)),
    maxAnchorDriftAfterPx: maxPairwiseDistance(afterAnchors),
  };
}

/**
 * Mean absolute RGB difference (0..255) across the wrap-around seams: right column vs left
 * column plus bottom row vs top row. 0 means the tile repeats with no visible edge.
 */
export function measureTileSeamError(img: DecodedRgbaImage): number {
  const { width: w, height: h, rgba } = img;
  let sum = 0;
  let count = 0;
  for (let y = 0; y < h; y++) {
    const a = (y * w + w - 1) * 4;
    const b = y * w * 4;
    for (let c = 0; c < 3; c++) sum += Math.abs(rgba[a + c]! - rgba[b + c]!);
    count += 3;
  }
  for (let x = 0; x < w; x++) {
    const a = ((h - 1) * w + x) * 4;
    const b = x * 4;
    for (let c = 0; c < 3; c++) sum += Math.abs(rgba[a + c]! - rgba[b + c]!);
    count += 3;
  }
  return count === 0 ? 0 : Math.round((sum / count) * 1000) / 1000;
}

export interface MakeTileableOptions {
  /** Fraction of each axis cross-faded across the seam. Default 0.15, clamped to 0.02..0.5. */
  blendFraction?: number;
}

export interface MakeTileableResult {
  image: DecodedRgbaImage;
  blendFraction: number;
  blendPixelsX: number;
  blendPixelsY: number;
  seamErrorBefore: number;
  seamErrorAfter: number;
}

function crossfadeWrapAxis(img: DecodedRgbaImage, band: number, axis: "x" | "y"): DecodedRgbaImage {
  const { width: w, height: h, rgba } = img;
  const outW = axis === "x" ? w - band : w;
  const outH = axis === "y" ? h - band : h;
  const out = new Uint8Array(outW * outH * 4);
  const len = axis === "x" ? w : h;
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const i = axis === "x" ? x : y;
      const d = (y * outW + x) * 4;
      const s = (y * w + x) * 4;
      if (i >= band) {
        out[d] = rgba[s]!;
        out[d + 1] = rgba[s + 1]!;
        out[d + 2] = rgba[s + 2]!;
        out[d + 3] = rgba[s + 3]!;
        continue;
      }
      // Fade from the content just past the far edge (len-band+i) into the near-edge content (i):
      // the new last pixel (len-band-1) and new first pixel (len-band) were source neighbours.
      const t0 = (i + 0.5) / band;
      const t = t0 * t0 * (3 - 2 * t0);
      const far = axis === "x" ? (y * w + (len - band + i)) * 4 : ((len - band + i) * w + x) * 4;
      for (let c = 0; c < 4; c++) out[d + c] = Math.round(rgba[far + c]! * (1 - t) + rgba[s + c]! * t);
    }
  }
  return { width: outW, height: outH, rgba: out };
}

function resizeWrapBilinear(img: DecodedRgbaImage, w: number, h: number): DecodedRgbaImage {
  const out = new Uint8Array(w * h * 4);
  const mod = (v: number, m: number) => ((v % m) + m) % m;
  for (let y = 0; y < h; y++) {
    const gy = ((y + 0.5) * img.height) / h - 0.5;
    const fy0 = Math.floor(gy);
    const fy = gy - fy0;
    const y0 = mod(fy0, img.height);
    const y1 = mod(fy0 + 1, img.height);
    for (let x = 0; x < w; x++) {
      const gx = ((x + 0.5) * img.width) / w - 0.5;
      const fx0 = Math.floor(gx);
      const fx = gx - fx0;
      const x0 = mod(fx0, img.width);
      const x1 = mod(fx0 + 1, img.width);
      const i00 = (y0 * img.width + x0) * 4;
      const i10 = (y0 * img.width + x1) * 4;
      const i01 = (y1 * img.width + x0) * 4;
      const i11 = (y1 * img.width + x1) * 4;
      const d = (y * w + x) * 4;
      for (let c = 0; c < 4; c++) {
        out[d + c] = Math.round(
          img.rgba[i00 + c]! * (1 - fx) * (1 - fy) + img.rgba[i10 + c]! * fx * (1 - fy) +
            img.rgba[i01 + c]! * (1 - fx) * fy + img.rgba[i11 + c]! * fx * fy,
        );
      }
    }
  }
  return { width: w, height: h, rgba: out };
}

/**
 * Turns a texture into a seamlessly repeating tile of the same size: cross-fades a band of
 * `blendFraction` across each wrap seam, then resamples back with wrap-aware bilinear filtering.
 */
export function makeTileableRgba(img: DecodedRgbaImage, opts: MakeTileableOptions = {}): MakeTileableResult {
  const { width, height } = img;
  if (width < 4 || height < 4) throw new Error(`make_tileable needs at least a 4x4 image (got ${width}x${height})`);
  const raw = opts.blendFraction ?? 0.15;
  if (!Number.isFinite(raw)) throw new Error("make_tileable blendFraction must be a finite number");
  const blendFraction = Math.max(0.02, Math.min(0.5, raw));
  const bandX = Math.max(1, Math.min(Math.floor(width / 2), Math.round(width * blendFraction)));
  const bandY = Math.max(1, Math.min(Math.floor(height / 2), Math.round(height * blendFraction)));
  const blended = crossfadeWrapAxis(crossfadeWrapAxis(img, bandX, "x"), bandY, "y");
  const image = resizeWrapBilinear(blended, width, height);
  return {
    image,
    blendFraction,
    blendPixelsX: bandX,
    blendPixelsY: bandY,
    seamErrorBefore: measureTileSeamError(img),
    seamErrorAfter: measureTileSeamError(image),
  };
}

export interface DerivePbrOptions {
  /** Height-to-slope gain for the normal map. Default 2. */
  normalStrength?: number;
  /** Green-channel convention. "opengl" (Y+ up, Three.js/Godot/Blender) by default; "directx" flips green. */
  normalConvention?: "opengl" | "directx";
}

export interface DerivePbrResult {
  normal: DecodedRgbaImage;
  roughness: DecodedRgbaImage;
  normalStrength: number;
  normalConvention: "opengl" | "directx";
  meanRoughness: number;
  /** Mean deviation of the encoded normals from flat (0 = perfectly flat surface, 1 = horizontal). */
  meanNormalTilt: number;
}

/**
 * Derives a tangent-space normal map and a roughness map from an albedo texture using a
 * 3x3 Sobel operator on luminance height with wrap-around sampling, so tileable inputs stay tileable.
 */
export function derivePbrMapsRgba(img: DecodedRgbaImage, opts: DerivePbrOptions = {}): DerivePbrResult {
  const { width: w, height: h, rgba } = img;
  assertImageDimensions(w, h);
  const strengthRaw = opts.normalStrength ?? 2;
  if (!Number.isFinite(strengthRaw)) throw new Error("derive_pbr normalStrength must be a finite number");
  const normalStrength = Math.max(0, Math.min(32, strengthRaw));
  const normalConvention = opts.normalConvention ?? "opengl";
  if (normalConvention !== "opengl" && normalConvention !== "directx") {
    throw new Error(`derive_pbr normalConvention must be "opengl" or "directx" (got "${String(normalConvention)}")`);
  }
  const height = new Float32Array(w * h);
  for (let p = 0; p < w * h; p++) {
    height[p] = (0.2126 * rgba[p * 4]! + 0.7152 * rgba[p * 4 + 1]! + 0.0722 * rgba[p * 4 + 2]!) / 255;
  }
  const at = (x: number, y: number) => height[((y + h) % h) * w + ((x + w) % w)]!;
  const normal = new Uint8Array(w * h * 4);
  const rough = new Uint8Array(w * h * 4);
  const greenSign = normalConvention === "opengl" ? 1 : -1;
  let roughSum = 0;
  let tiltSum = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const tl = at(x - 1, y - 1);
      const tc = at(x, y - 1);
      const tr = at(x + 1, y - 1);
      const ml = at(x - 1, y);
      const mr = at(x + 1, y);
      const bl = at(x - 1, y + 1);
      const bc = at(x, y + 1);
      const br = at(x + 1, y + 1);
      const gx = tr + 2 * mr + br - (tl + 2 * ml + bl);
      const gy = bl + 2 * bc + br - (tl + 2 * tc + tr);
      // Image y grows downward; OpenGL tangent space has +Y up, so a height rising downward tilts +Y.
      let nx = -gx * normalStrength;
      let ny = greenSign * gy * normalStrength;
      let nz = 1;
      const len = Math.hypot(nx, ny, nz);
      nx /= len;
      ny /= len;
      nz /= len;
      const p = (y * w + x) * 4;
      normal[p] = Math.round((nx * 0.5 + 0.5) * 255);
      normal[p + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normal[p + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normal[p + 3] = 255;
      tiltSum += 1 - nz;
      const lum = height[y * w + x]!;
      const gradient = Math.min(1, Math.hypot(gx, gy) / (4 * Math.SQRT2));
      // Dark crevices and high-frequency detail read rougher; bright smooth areas read glossier.
      const r = Math.max(0.04, Math.min(1, 0.3 + 0.45 * (1 - lum) + 0.6 * gradient));
      roughSum += r;
      const rv = Math.round(r * 255);
      rough[p] = rv;
      rough[p + 1] = rv;
      rough[p + 2] = rv;
      rough[p + 3] = 255;
    }
  }
  const n = w * h;
  return {
    normal: { width: w, height: h, rgba: normal },
    roughness: { width: w, height: h, rgba: rough },
    normalStrength,
    normalConvention,
    meanRoughness: Math.round((roughSum / n) * 1000) / 1000,
    meanNormalTilt: Math.round((tiltSum / n) * 1000) / 1000,
  };
}

export function downscalePngDataUrlForAi(dataUrl: string, maxLongEdge = 640): string {
  const m = /^data:image\/(?:png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!m) return dataUrl;
  try {
    const raw = Buffer.from(m[1]!, "base64");
    const decoded = decodeImageRgba(raw);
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
  op:
    | "bg_remove"
    | "trim"
    | "crop"
    | "resize"
    | "grid_split"
    | "fix_pixel_art"
    | "normalize_frames"
    | "make_tileable"
    | "derive_pbr";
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
  emitAtlasJson?: boolean;
  atlasPath?: string;
  targetWidth?: number;
  targetHeight?: number;
  mergeDistance?: number;
  preserveScale?: boolean;
  /** bg_remove: un-mix background-coloured fringes on the subject rim. */
  despill?: boolean;
  /** bg_remove: also clear background-coloured holes enclosed by the subject. */
  removeInteriorHoles?: boolean;
  /** normalize_frames: shared anchor, default "bottom-center". */
  anchor?: SpriteFrameAnchor;
  /** normalize_frames: alpha threshold used to measure frame bounds (default 8). */
  alphaThreshold?: number;
  /** make_tileable: cross-fade band fraction (default 0.15). */
  blendFraction?: number;
  /** derive_pbr: output path of the tangent-space normal map (default `<input>_normal.png`). */
  normalOutputPath?: string;
  /** derive_pbr: output path of the roughness map (default `<input>_roughness.png`). */
  roughnessOutputPath?: string;
  /** derive_pbr: slope gain (default 2). */
  normalStrength?: number;
  /** derive_pbr: "opengl" (default) or "directx" green channel. */
  normalConvention?: "opengl" | "directx";
}

function optionalImageNumber(args: ImageProcessArgs, key: keyof ImageProcessArgs): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Image processing ${String(key)} must be a finite number`);
  }
  return value;
}

function optionalImageBoolean(args: ImageProcessArgs, key: keyof ImageProcessArgs): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`Image processing ${String(key)} must be a boolean`);
  return value;
}

function resolvePngOutput(raw: string | undefined, fallback: string, key: string): string {
  const trimmed = raw?.trim();
  const resolved = assertTrackedSourcePath(trimmed ? trimmed : fallback);
  if (!resolved.toLowerCase().endsWith(".png")) {
    throw new Error(`Image processing ${key} must end with .png (got "${resolved}")`);
  }
  return resolved;
}

type ImageWorkspaceOps = MinimalWorkspaceOps & Partial<Pick<RestrictedWorkspaceOps, "statFile" | "updateJsonFile">>;

export async function reconcileWrittenImages(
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
  const despill = optionalImageBoolean(args, "despill");
  const removeInteriorHoles = optionalImageBoolean(args, "removeInteriorHoles");
  const alphaThreshold = optionalImageNumber(args, "alphaThreshold");
  const blendFraction = optionalImageNumber(args, "blendFraction");
  const normalStrength = optionalImageNumber(args, "normalStrength");
  const decoded = decodeImageRgba(await ops.readBytes(safeInput, { ...MEDIA_FILE_LIMIT, ...(signal ? { signal } : {}) }));

  if (args.op === "derive_pbr") {
    const base = safeInput.replace(/\.(?:png|jpe?g|webp)$/i, "");
    const normalPath = resolvePngOutput(args.normalOutputPath, `${base}_normal.png`, "normalOutputPath");
    const roughnessPath = resolvePngOutput(args.roughnessOutputPath, `${base}_roughness.png`, "roughnessOutputPath");
    if (normalPath.toLowerCase() === roughnessPath.toLowerCase()) {
      throw new Error("derive_pbr normalOutputPath and roughnessOutputPath must differ");
    }
    const pbr = derivePbrMapsRgba(decoded, {
      ...(normalStrength !== undefined ? { normalStrength } : {}),
      ...(args.normalConvention !== undefined ? { normalConvention: args.normalConvention } : {}),
    });
    const normalPng = encodePngRgba(pbr.normal);
    const roughnessPng = encodePngRgba(pbr.roughness);
    signal?.throwIfAborted();
    const written: string[] = [];
    try {
      await ops.writeBytes(normalPath, normalPng, { ...MEDIA_FILE_LIMIT, ...(signal ? { signal } : {}) });
      written.push(normalPath);
      await ops.writeBytes(roughnessPath, roughnessPng, { ...MEDIA_FILE_LIMIT, ...(signal ? { signal } : {}) });
      written.push(roughnessPath);
    } finally {
      await reconcileWrittenImages(ops, written);
    }
    return {
      op: "derive_pbr",
      inputPath: safeInput,
      normalOutputPath: normalPath,
      roughnessOutputPath: roughnessPath,
      width: decoded.width,
      height: decoded.height,
      normalStrength: pbr.normalStrength,
      normalConvention: pbr.normalConvention,
      meanRoughness: pbr.meanRoughness,
      meanNormalTilt: pbr.meanNormalTilt,
      bytes: normalPng.byteLength + roughnessPng.byteLength,
    };
  }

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
    const prefix =
      (args.prefix ?? path.posix.basename(safeInput).replace(/\.(?:png|jpe?g|webp)$/i, "")).replace(/[^a-zA-Z0-9_-]/g, "_") ||
      "frame";
    const paths = Array.from({ length: rows * cols }, (_, index) =>
      assertTrackedSourcePath(`${baseDir}${prefix}_${String(index).padStart(2, "0")}.png`),
    );
    let resolvedAtlasPath: string | undefined;
    if (args.emitAtlasJson) {
      const rawAtlas = args.atlasPath?.trim();
      resolvedAtlasPath = assertTrackedSourcePath(rawAtlas || `${baseDir}${prefix}.atlas.json`);
      if (!resolvedAtlasPath.toLowerCase().endsWith(".json")) {
        throw new Error(`Image processing atlasPath must end with .json (got "${resolvedAtlasPath}")`);
      }
    }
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
          await ops.writeBytes(rel, encodePngRgba(tile), { ...MEDIA_FILE_LIMIT, ...(signal ? { signal } : {}) });
          frames.push(rel);
          framePositions.push({ path: rel, row: r, column: c, index: frameIndex });
        }
      }
      if (resolvedAtlasPath) {
        signal?.throwIfAborted();
        const atlas = emitAtlasJson({
          imagePath: safeInput,
          atlasPath: resolvedAtlasPath,
          imageWidth: decoded.width,
          imageHeight: decoded.height,
          cols,
          rows,
          prefix,
          framePositions,
        });
        await ops.writeBytes(
          resolvedAtlasPath,
          Buffer.from(`${JSON.stringify(atlas, null, 2)}\n`, "utf8"),
          { ...MEDIA_FILE_LIMIT, ...(signal ? { signal } : {}) },
        );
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
      ...(resolvedAtlasPath ? { atlasPath: resolvedAtlasPath } : {}),
    };
  }

  const defaultOutPath = safeInput.replace(/\.(?:jpe?g|webp)$/i, ".png");
  const outPath = safeOutput ?? assertTrackedSourcePath(defaultOutPath);
  if (!outPath.toLowerCase().endsWith(".png")) {
    throw new Error(`Image processing outputPath must end with .png (got "${outPath}")`);
  }
  let resultImg: DecodedRgbaImage;
  const extra: Record<string, unknown> = {};
  let pendingAtlas: { path: string; json: SpriteAtlasJson } | undefined;

  if (args.op === "bg_remove") {
    resultImg = removeBackgroundRgba(decoded, {
      ...(args.tolerance !== undefined ? { tolerance: args.tolerance } : {}),
      ...(keyColor ? { keyColor } : {}),
      ...(args.feather !== undefined ? { feather: args.feather } : {}),
      ...(despill !== undefined ? { despill } : {}),
      ...(removeInteriorHoles !== undefined ? { removeInteriorHoles } : {}),
    });
    if (despill) extra.despill = true;
    if (removeInteriorHoles) extra.removeInteriorHoles = true;
  } else if (args.op === "normalize_frames") {
    const cols = args.cols ?? 1;
    const rows = args.rows ?? 1;
    const normalized = normalizeSpriteFramesRgba(decoded, {
      cols,
      rows,
      ...(args.anchor !== undefined ? { anchor: args.anchor } : {}),
      ...(args.padding !== undefined ? { padding: args.padding } : {}),
      ...(alphaThreshold !== undefined ? { alphaThreshold } : {}),
    });
    resultImg = normalized.image;
    extra.cols = normalized.cols;
    extra.rows = normalized.rows;
    extra.anchor = normalized.anchor;
    extra.anchorPx = normalized.anchorPx;
    extra.frameCount = normalized.frameCount;
    extra.emptyFrameCount = normalized.emptyFrameCount;
    extra.frameWidth = normalized.frameWidth;
    extra.frameHeight = normalized.frameHeight;
    extra.maxAnchorDriftBeforePx = normalized.maxAnchorDriftBeforePx;
    extra.maxAnchorDriftAfterPx = normalized.maxAnchorDriftAfterPx;
    if (args.emitAtlasJson) {
      const prefix =
        (args.prefix ?? path.posix.basename(outPath).replace(/\.png$/i, "")).replace(/[^a-zA-Z0-9_-]/g, "_") || "frame";
      const atlasPath = assertTrackedSourcePath(args.atlasPath?.trim() || outPath.replace(/\.png$/i, ".atlas.json"));
      if (!atlasPath.toLowerCase().endsWith(".json")) {
        throw new Error(`Image processing atlasPath must end with .json (got "${atlasPath}")`);
      }
      const atlas = emitAtlasJson({
        imagePath: outPath, atlasPath, imageWidth: resultImg.width, imageHeight: resultImg.height, cols, rows, prefix,
      });
      const pivot = {
        x: normalized.anchorPx.x / normalized.frameWidth,
        y: normalized.anchorPx.y / normalized.frameHeight,
      };
      for (const entry of Object.values(atlas.frames)) entry.pivot = pivot;
      extra.atlasPath = atlasPath;
      pendingAtlas = { path: atlasPath, json: atlas };
    }
  } else if (args.op === "make_tileable") {
    const tiled = makeTileableRgba(decoded, blendFraction !== undefined ? { blendFraction } : {});
    resultImg = tiled.image;
    extra.blendFraction = tiled.blendFraction;
    extra.blendPixelsX = tiled.blendPixelsX;
    extra.blendPixelsY = tiled.blendPixelsY;
    extra.seamErrorBefore = tiled.seamErrorBefore;
    extra.seamErrorAfter = tiled.seamErrorAfter;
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
  await ops.writeBytes(outPath, encoded, { ...MEDIA_FILE_LIMIT, ...(signal ? { signal } : {}) });
  try {
    if (pendingAtlas) {
      signal?.throwIfAborted();
      await ops.writeBytes(
        pendingAtlas.path,
        Buffer.from(`${JSON.stringify(pendingAtlas.json, null, 2)}\n`, "utf8"),
        { ...MEDIA_FILE_LIMIT, ...(signal ? { signal } : {}) },
      );
    }
  } finally {
    await reconcileWrittenImages(ops, [outPath]);
  }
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
  const decoded = decodeImageRgba(await ops.readBytes(safePath, MEDIA_FILE_LIMIT));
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
  signal?: AbortSignal,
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
  signal?.throwIfAborted();
  await ops.writeBytes(outRel, synth.wavBuffer, { ...MEDIA_FILE_LIMIT, ...(signal ? { signal } : {}) });
  return {
    outputPath: outRel,
    preset: synth.preset,
    durationSec: synth.durationSec,
    sampleRate: synth.sampleRate,
    bytes: synth.bytes,
  };
}
