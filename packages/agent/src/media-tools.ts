import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { assertNoSymlinkPath, type RestrictedWorkspaceOps } from "@pressmake/core";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_IMAGE_DIM = 4096;
const MAX_IMAGE_PIXELS = 4 * 1024 * 1024;
const MAX_IMAGE_FILE_BYTES = 16 * 1024 * 1024;
const MEDIA_FILE_LIMIT = { maxFileBytes: MAX_IMAGE_FILE_BYTES };
const ASSET_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".svg", ".wav", ".ogg", ".mp3", ".glb", ".gltf"]);

export interface DecodedRgbaImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function assertImageDimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM ||
      width * height > MAX_IMAGE_PIXELS) {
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

/**
 * Pure-Node zero-dependency PNG decoder supporting 8-bit RGB, RGBA, Grayscale, Grayscale+Alpha,
 * and Indexed Palette (PLTE + optional tRNS), verifying signature, chunk CRCs, and zlib payload.
 */
export function decodePngRgba(buf: Buffer): DecodedRgbaImage {
  if (buf.byteLength < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error("Invalid PNG signature");
  }
  if (buf.byteLength > MAX_IMAGE_FILE_BYTES) {
    throw new Error(`PNG exceeds max image processing size (${MAX_IMAGE_FILE_BYTES} bytes)`);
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
    if (dataEnd + 4 > buf.byteLength) {
      throw new Error(`Truncated PNG chunk "${type}"`);
    }
    const storedCrc = buf.readUInt32BE(dataEnd);
    const computedCrc = crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
    if (storedCrc !== computedCrc) {
      throw new Error(`PNG CRC-32 mismatch in chunk "${type}"`);
    }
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
      if (bitDepth !== 8 || compression !== 0 || filterMethod !== 0 || interlace !== 0) {
        throw new Error(
          `Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}); requires 8-bit non-interlaced PNG`,
        );
      }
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
  if (trns && (
    (colorType === 0 && trns.byteLength !== 2) ||
    (colorType === 2 && trns.byteLength !== 6) ||
    (colorType === 3 && (trns.byteLength === 0 || trns.byteLength > (plte?.byteLength ?? 0) / 3)) ||
    (colorType !== 0 && colorType !== 2 && colorType !== 3)
  )) {
    throw new Error("Invalid PNG transparency chunk (tRNS)");
  }
  const channels =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 || colorType === 3 ? 1 : 0;
  if (channels === 0) {
    throw new Error(`Unsupported PNG colorType=${colorType}`);
  }
  const stride = width * channels;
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
      const left = x >= channels ? recon[rowOut + x - channels]! : 0;
      const up = y > 0 ? recon[rowOut - stride + x]! : 0;
      const upLeft = y > 0 && x >= channels ? recon[rowOut - stride + x - channels]! : 0;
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
      rgba[j + 3] = transparentRgb &&
        recon[i] === transparentRgb[0] && recon[i + 1] === transparentRgb[1] && recon[i + 2] === transparentRgb[2] ? 0 : 255;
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
    if (!plte || plte.byteLength < 3 || plte.byteLength > 768 || plte.byteLength % 3 !== 0) {
      throw new Error("Indexed PNG missing or invalid PLTE chunk");
    }
    const maxIndex = plte.byteLength / 3 - 1;
    for (let i = 0, j = 0; i < recon.length; i++, j += 4) {
      const idx = recon[i]!;
      if (idx > maxIndex) throw new Error(`PNG palette index out of bounds: ${idx}`);
      rgba[j] = plte[idx * 3]!;
      rgba[j + 1] = plte[idx * 3 + 1]!;
      rgba[j + 2] = plte[idx * 3 + 2]!;
      rgba[j + 3] = trns && idx < trns.byteLength ? trns[idx]! : 255;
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
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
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

function parseHexColor(hex: string): [number, number, number] {
  const m = typeof hex === "string" && /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error("Invalid keyColorHex. Expected a six-digit RGB hex color.");
  const v = parseInt(m[1]!, 16);
  return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
}

function removeBackgroundRgba(
  img: DecodedRgbaImage,
  opts: { tolerance?: number; keyColor?: [number, number, number]; feather?: number },
): DecodedRgbaImage {
  const { width, height } = img;
  const out = new Uint8Array(img.rgba);
  const tol = Math.max(0, Math.min(200, opts.tolerance ?? 28));
  const feather = Math.max(0, Math.min(64, opts.feather ?? 8));
  const explicitKey = opts.keyColor;

  // Sample 4 corner pixels as background seed colors (or explicit hex key color)
  const seeds: Array<[number, number, number]> = [];
  if (explicitKey) {
    seeds.push(explicitKey);
  } else {
    const corners = [
      [0, 0],
      [width - 1, 0],
      [0, height - 1],
      [width - 1, height - 1],
    ];
    for (const [cx, cy] of corners) {
      const idx = (cy! * width + cx!) * 4;
      if (out[idx + 3]! > 16) {
        seeds.push([out[idx]!, out[idx + 1]!, out[idx + 2]!]);
      }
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

  // Flood-fill from border pixels so internal matching colors inside the sprite are preserved!
  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;
  const pushIfBg = (x: number, y: number) => {
    const p = y * width + x;
    if (visited[p]) return;
    const idx = p * 4;
    const a = out[idx + 3]!;
    if (a === 0 || colorDist(out[idx]!, out[idx + 1]!, out[idx + 2]!) <= tol) {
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
    const idx = p * 4;
    out[idx + 3] = 0;
    const x = p % width;
    const y = (p - x) / width;
    if (x > 0) pushIfBg(x - 1, y);
    if (x + 1 < width) pushIfBg(x + 1, y);
    if (y > 0) pushIfBg(x, y - 1);
    if (y + 1 < height) pushIfBg(x, y + 1);
  }

  // Soft edge feather on 1px silhouette fringe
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

function cropRgba(img: DecodedRgbaImage, x: number, y: number, w: number, h: number): DecodedRgbaImage {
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

function trimTransparentRgba(img: DecodedRgbaImage, padding = 0): { image: DecodedRgbaImage; box: { x: number; y: number; width: number; height: number } } {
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
  return {
    image: cropRgba(img, x0, y0, w, h),
    box: { x: x0, y: y0, width: w, height: h },
  };
}

function resizeRgba(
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
        for (let c = 0; c < 4; c++) {
          const top = img.rgba[i00 + c]! * (1 - fx) + img.rgba[i10 + c]! * fx;
          const bot = img.rgba[i01 + c]! * (1 - fx) + img.rgba[i11 + c]! * fx;
          out[dstIdx + c] = Math.round(top * (1 - fy) + bot * fy);
        }
      }
    }
  }
  return { width: w, height: h, rgba: out };
}

/**
 * Downscales oversized PNG screenshots (e.g., 1280x720 ~1.3 MiB) to a crisp compact PNG
 * (`<= maxLongEdge` px on the longest side) before attaching to AI tool responses, preventing
 * multi-megabyte context bloat across repeated in-turn playtest inspections.
 */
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
  op: "bg_remove" | "trim" | "crop" | "resize" | "grid_split";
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
}

export async function processImageInWorkspace(
  ops: RestrictedWorkspaceOps,
  args: ImageProcessArgs,
): Promise<Record<string, unknown>> {
  const keyColor = args.keyColorHex === undefined ? undefined : parseHexColor(args.keyColorHex);
  const decoded = decodePngRgba(await ops.readBytes(args.inputPath, MEDIA_FILE_LIMIT));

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
    const baseDir = (args.outputDir ?? path.posix.dirname(args.inputPath)).replace(/\/+$/, "");
    const prefix = (args.prefix ?? path.posix.basename(args.inputPath, ".png")).replace(/[^a-zA-Z0-9_-]/g, "_");
    const frames: string[] = [];
    const framePositions: Array<{ path: string; row: number; column: number; index: number }> = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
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
        const rel = `${baseDir && baseDir !== "." ? `${baseDir}/` : ""}${prefix}_${String(frameIndex).padStart(2, "0")}.png`;
        await ops.writeBytes(rel, encodePngRgba(tile), MEDIA_FILE_LIMIT);
        frames.push(rel);
        framePositions.push({ path: rel, row: r, column: c, index: frameIndex });
      }
    }
    return {
      op: "grid_split",
      inputPath: args.inputPath,
      cols,
      rows,
      frameWidth: frameW,
      frameHeight: frameH,
      frameCount: frames.length,
      frames,
      framePositions,
    };
  }

  const outPath = args.outputPath?.trim() || args.inputPath;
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
  } else {
    throw new Error(`Unsupported image_process op: ${String(args.op)}`);
  }

  const encoded = encodePngRgba(resultImg);
  await ops.writeBytes(outPath, encoded, MEDIA_FILE_LIMIT);
  return {
    op: args.op,
    inputPath: args.inputPath,
    outputPath: outPath,
    origWidth: decoded.width,
    origHeight: decoded.height,
    width: resultImg.width,
    height: resultImg.height,
    bytes: encoded.byteLength,
    ...extra,
  };
}

export interface LibraryAssetEntry {
  id: string;
  path: string;
  source: "workspace" | "library";
  kind: "image" | "audio" | "model3d";
  bytes: number;
}

function classifyAssetKind(relPath: string): "image" | "audio" | "model3d" | null {
  const ext = path.extname(relPath).toLowerCase();
  if (!ASSET_EXTS.has(ext)) return null;
  if (ext === ".wav" || ext === ".ogg" || ext === ".mp3") return "audio";
  if (ext === ".glb" || ext === ".gltf") return "model3d";
  return "image";
}

export async function searchAssetLibrary(
  ops: RestrictedWorkspaceOps,
  opts: { query?: string; kind?: "image" | "audio" | "model3d" | "all"; libraryRoots?: readonly string[] },
): Promise<LibraryAssetEntry[]> {
  const q = (opts.query ?? "").trim().toLowerCase();
  const kindFilter = opts.kind ?? "all";
  const out: LibraryAssetEntry[] = [];

  const wsFiles = await ops.listFiles();
  for (const rel of wsFiles) {
    const kind = classifyAssetKind(rel);
    if (!kind) continue;
    if (kindFilter !== "all" && kind !== kindFilter) continue;
    if (q && !rel.toLowerCase().includes(q)) continue;
    try {
      const { bytes } = await ops.statFile(rel);
      out.push({ id: `ws:${rel}`, path: rel, source: "workspace", kind, bytes });
    } catch {
      // skip unreadable
    }
  }

  for (let rootIdx = 0; rootIdx < (opts.libraryRoots ?? []).length; rootIdx++) {
    const rootDir = path.resolve(opts.libraryRoots![rootIdx]!);
    const safeRoot = await assertNoSymlinkPath(rootDir, { leaf: "directory" }).then(() => true, () => false);
    if (!safeRoot) continue;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 4 || out.length >= 100) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (out.length >= 100) break;
        if (ent.name.startsWith(".")) continue;
        const full = path.join(dir, ent.name);
        const st = await lstat(full).catch(() => null);
        if (!st || st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          await walk(full, depth + 1);
        } else if (st.isFile()) {
          const rel = path.relative(rootDir, full).split(path.sep).join("/");
          const kind = classifyAssetKind(rel);
          if (!kind) continue;
          if (kindFilter !== "all" && kind !== kindFilter) continue;
          if (q && !rel.toLowerCase().includes(q)) continue;
          out.push({ id: `lib${rootIdx}:${rel}`, path: rel, source: "library", kind, bytes: st.size });
        }
      }
    };
    await walk(rootDir, 0);
  }

  return out.slice(0, 100);
}

export async function useAssetFromLibrary(
  ops: RestrictedWorkspaceOps,
  opts: { assetId: string; targetPath: string; libraryRoots?: readonly string[] },
): Promise<{ assetId: string; targetPath: string; bytes: number }> {
  let bytes: Buffer;
  if (opts.assetId.startsWith("ws:")) {
    const rel = opts.assetId.slice(3);
    bytes = await ops.readBytes(rel, MEDIA_FILE_LIMIT);
  } else {
    const m = /^lib(\d+):(.+)$/.exec(opts.assetId);
    if (!m) {
      throw new Error(`Invalid library assetId "${opts.assetId}" (use pressmake_library_search first)`);
    }
    const rootIdx = Number(m[1]);
    const rel = m[2]!;
    const rootDir = opts.libraryRoots?.[rootIdx];
    if (!rootDir) {
      throw new Error(`Unknown asset library root index ${rootIdx}`);
    }
    const safe = assertSafeRelativePosixPath(rel);
    if (!classifyAssetKind(safe)) throw new Error(`Unsupported library asset: ${safe}`);
    const full = path.resolve(rootDir, safe);
    await assertNoSymlinkPath(full, { leaf: "file" });
    const handle = await open(full, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size > MAX_IMAGE_FILE_BYTES) throw new Error(`Invalid library file: ${rel}`);
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
  }
  const written = await ops.writeBytes(opts.targetPath, bytes, MEDIA_FILE_LIMIT);
  return { assetId: opts.assetId, targetPath: opts.targetPath, bytes: written.bytes };
}

export const AUDIO_PRESETS = [
  "jump", "coin", "laser", "hit", "explosion", "click", "powerup", "win", "bgm_chiptune", "bgm_ambient",
] as const;
export type AudioPresetId = (typeof AUDIO_PRESETS)[number];

export interface GenerateAudioArgs {
  preset: AudioPresetId;
  outputPath: string;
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
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

/**
 * Deterministic pure-Node 16-bit 44.1 kHz PCM WAV synthesizer for instant game SFX & looping BGM.
 */
export async function generateProceduralWavAudio(
  ops: RestrictedWorkspaceOps,
  args: GenerateAudioArgs,
): Promise<{ outputPath: string; preset: AudioPresetId; durationSec: number; sampleRate: number; bytes: number }> {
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
      const mf = melody[beat]!;
      const bf = bass[beat]!;
      const lead = Math.sin(2 * Math.PI * mf * t) > 0 ? 0.35 : -0.35;
      const sub = Math.sin(2 * Math.PI * bf * t) * 0.4;
      const loopFade = Math.min(1, t * 25) * Math.min(1, (durationSec - t) * 25);
      s = (lead + sub) * loopFade;
    } else {
      // bgm_ambient: warm major-9th drifting pad that loops cleanly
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

  const outRel = args.outputPath.toLowerCase().endsWith(".wav")
    ? args.outputPath
    : `${args.outputPath}.wav`;
  const wavBuf = encodePcm16MonoWav(samples, sampleRate);
  await ops.writeBytes(outRel, wavBuf);
  return {
    outputPath: outRel,
    preset: args.preset,
    durationSec,
    sampleRate,
    bytes: wavBuf.byteLength,
  };
}
