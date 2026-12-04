import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { encode as encodeJpeg } from "jpeg-js";
import { MAX_PIXEL_ART_TARGET_DIMENSION, PixelArtCheckReportSchema, type AssetsManifest } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUDIO_PRESETS,
  checkPixelArtInWorkspace,
  checkPixelArtRgba,
  createRestrictedWorkspaceOps,
  cropRgba,
  decodeImageRgba,
  decodePngRgba,
  derivePbrMapsRgba,
  downscalePngDataUrlForAi,
  emitAtlasJson,
  encodePngRgba,
  fixPixelArtRgba,
  generateProceduralWavAudio,
  makeTileableRgba,
  measureTileSeamError,
  normalizeSpriteFramesRgba,
  processImageInWorkspace,
  removeBackgroundRgba,
  resizeRgba,
  synthesizeProceduralWavBuffer,
  trimTransparentRgba,
  type SpriteAtlasJson,
} from "./index.js";

function makePixelSprite(logicalSize = 16, scale = 4, uneven = false): { width: number; height: number; rgba: Uint8Array } {
  const colWidths = Array.from({ length: logicalSize }, (_, i) => (uneven ? (i % 2 === 0 ? scale - 1 : scale + 1) : scale));
  const rowHeights = Array.from({ length: logicalSize }, (_, i) => (uneven ? (i % 2 === 0 ? scale - 1 : scale + 1) : scale));
  const width = colWidths.reduce((a, b) => a + b, 0);
  const height = rowHeights.reduce((a, b) => a + b, 0);
  const rgba = new Uint8Array(width * height * 4);
  let yOff = 0;
  for (let ly = 0; ly < logicalSize; ly++) {
    const rh = rowHeights[ly]!;
    let xOff = 0;
    for (let lx = 0; lx < logicalSize; lx++) {
      const cw = colWidths[lx]!;
      const inBody = lx >= 3 && lx <= logicalSize - 4 && ly >= 2 && ly <= logicalSize - 3;
      const isBorder = inBody && (lx === 3 || lx === logicalSize - 4 || ly === 2 || ly === logicalSize - 3);
      const isEye = (lx === 6 || lx === 9) && ly === 6;
      const color = !inBody
        ? [0, 0, 0, 0]
        : isBorder
          ? [20, 20, 28, 255]
          : isEye
            ? [255, 255, 255, 255]
            : [64, 180, 232, 255];
      for (let dy = 0; dy < rh; dy++) {
        for (let dx = 0; dx < cw; dx++) {
          const i = ((yOff + dy) * width + (xOff + dx)) * 4;
          rgba[i] = color[0]!;
          rgba[i + 1] = color[1]!;
          rgba[i + 2] = color[2]!;
          rgba[i + 3] = color[3]!;
        }
      }
      xOff += cw;
    }
    yOff += rh;
  }
  return { width, height, rgba };
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, "ascii");
  chunk.set(data, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

describe("@pressmake/core media-workshop", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it("round-trips PNG encode/decode and supports bg_remove, trim, crop, and resize", () => {
    const w = 16;
    const h = 16;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const inner = x >= 4 && x < 12 && y >= 4 && y < 12;
        rgba[i] = inner ? 210 : 250;
        rgba[i + 1] = inner ? 60 : 250;
        rgba[i + 2] = inner ? 40 : 250;
        rgba[i + 3] = 255;
      }
    }
    const png = encodePngRgba({ width: w, height: h, rgba });
    const decoded = decodePngRgba(png);
    expect(decoded.width).toBe(16);
    expect(decoded.height).toBe(16);

    const removed = removeBackgroundRgba(decoded, { tolerance: 24, feather: 0 });
    expect(removed.rgba[3]).toBe(0);
    expect(removed.rgba[(8 * w + 8) * 4 + 3]).toBe(255);

    const trimmed = trimTransparentRgba(removed, 1);
    expect(trimmed.image.width).toBe(10);
    expect(trimmed.image.height).toBe(10);

    const cropped = cropRgba(trimmed.image, 1, 1, 8, 8);
    expect(cropped.width).toBe(8);
    expect(cropped.height).toBe(8);

    const resized = resizeRgba(cropped, 16, 16, "nearest");
    expect(resized.width).toBe(16);
    expect(resized.height).toBe(16);
    expect(resized.rgba[0]).toBe(210);
  });

  it.each([1, 2, 4, 8])("decodes %i-bit indexed PNG rows with byte filters and palette alpha", (depth) => {
    const last = (1 << depth) - 1;
    const indices = [0, last, 1, last - 1, 0, 1, last, 0, last];
    const rows = [indices, [...indices].reverse()];
    const packed = rows.map((row) => {
      const bytes = new Uint8Array(Math.ceil((row.length * depth) / 8));
      row.forEach((index, x) => {
        const offset = x * depth;
        bytes[offset >> 3]! |= index << (8 - depth - (offset & 7));
      });
      return bytes;
    });
    const scanlines = Buffer.from([
      1, ...packed[0]!.map((byte, i, row) => byte - (row[i - 1] ?? 0)),
      2, ...packed[1]!.map((byte, i) => byte - packed[0]![i]!),
    ]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(indices.length, 0);
    ihdr.writeUInt32BE(rows.length, 4);
    ihdr[8] = depth;
    ihdr[9] = 3;
    const palette = Array.from({ length: last + 1 }, (_, i) => [i, 255 - i, 33]);
    const png = Buffer.concat([
      Buffer.from("89504e470d0a1a0a", "hex"),
      pngChunk("IHDR", ihdr),
      pngChunk("PLTE", Buffer.from(palette.flat())),
      pngChunk("tRNS", Buffer.from([0, 85])),
      pngChunk("IDAT", deflateSync(scanlines)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    const expected = new Uint8Array(rows.flatMap((row) => row.flatMap((i) =>
      [...palette[i]!, i === 0 ? 0 : i === 1 ? 85 : 255],
    )));
    expect(decodePngRgba(png)).toEqual({ width: 9, height: 2, rgba: expected });
  });

  it("rejects APNG and interpolates straight RGBA through premultiplied alpha", () => {
    const image = { width: 2, height: 1, rgba: new Uint8Array([252, 0, 0, 255, 0, 0, 252, 0]) };
    const still = encodePngRgba(image);
    const animation = Buffer.alloc(8);
    animation.writeUInt32BE(2);
    const apng = Buffer.concat([still.subarray(0, 33), pngChunk("acTL", animation), still.subarray(33)]);
    expect(() => decodePngRgba(apng)).toThrow(/Animated PNG.*APNG/);
    expect(resizeRgba(image, 1, 1, "bilinear").rgba).toEqual(new Uint8Array([252, 0, 0, 128]));
    expect(resizeRgba(image, 4, 1, "bilinear").rgba.slice(-4)).toEqual(new Uint8Array(4));
  });

  it("checks clean pixel art and repairs uneven AI-upscaled noisy sprites cleanly", () => {
    const clean = makePixelSprite(16, 4, false);
    const cleanReport = checkPixelArtRgba(clean, {
      width: 16,
      height: 16,
      maxColors: 6,
      outlineHex: "#14141c",
      baselineRow: 13,
    });
    expect(cleanReport.passed).toBe(true);
    expect(cleanReport.scale).toBe(4);
    expect(cleanReport.logicalWidth).toBe(16);
    expect(cleanReport.logicalHeight).toBe(16);
    expect(cleanReport.semiTransparentPixels).toBe(0);
    expect(cleanReport.outlineCoverage).toBe(1);
    expect(cleanReport.feetBaselineRow).toBe(13);

    // Uneven 3px/5px grid + semi-transparent fringe + diffusion RGB noise
    const dirty = makePixelSprite(16, 4, true);
    for (let i = 0; i < dirty.rgba.length; i += 4) {
      if (dirty.rgba[i + 3] === 255) {
        const jitter = ((i / 4) % 5) - 2;
        dirty.rgba[i] = Math.max(0, Math.min(255, dirty.rgba[i]! + jitter * 3));
      }
    }
    dirty.rgba[(3 * dirty.width + 3) * 4 + 3] = 96; // semi-transparent fringe

    const dirtyReport = checkPixelArtRgba(dirty);
    expect(dirtyReport.passed).toBe(false);
    expect(dirtyReport.semiTransparentPixels).toBeGreaterThan(0);

    const fixed = fixPixelArtRgba(dirty, { mergeDistance: 24, preserveScale: true });
    expect(fixed.logicalWidth).toBe(16);
    expect(fixed.logicalHeight).toBe(16);
    expect(fixed.paletteSize).toBeLessThanOrEqual(4);

    const fixedReport = checkPixelArtRgba(fixed.image, { width: 16, height: 16, maxColors: 6 });
    expect(fixedReport.passed).toBe(true);
    expect(fixedReport.semiTransparentPixels).toBe(0);
  });

  it("fails each violated sprite expectation, including a missing baseline on an empty canvas", () => {
    const clean = makePixelSprite();
    const report = checkPixelArtRgba(clean, {
      width: 15, height: 16, maxColors: 1, outlineHex: "#abcdef", baselineRow: 14,
    });
    expect(report.passed).toBe(false);
    expect(report.items.filter((i) => i.status === "fail").map((i) => i.id)).toEqual([
      "size", "colors", "outline", "baseline",
    ]);
    expect(checkPixelArtRgba(clean, { width: 16 }).items[0]?.status).toBe("pass");
    expect(checkPixelArtRgba(clean, { height: 15 }).items[0]?.status).toBe("fail");

    const blank = { width: 4, height: 4, rgba: new Uint8Array(64) };
    const emptyReport = PixelArtCheckReportSchema.parse(checkPixelArtRgba(blank, { baselineRow: 0, width: 4, height: 4 }));
    expect(emptyReport).toMatchObject({ passed: false, opaquePixels: 0, feetBaselineRow: null });
    expect(emptyReport.items.filter((i) => i.status === "fail").map((i) => i.id)).toEqual(["baseline", "content"]);
  });

  it("infers either missing target axis and duplicates bounded source pixels when upscaling", () => {
    const image = { width: 2, height: 2, rgba: new Uint8Array([
      252, 0, 0, 255, 0, 252, 0, 255,
      0, 0, 252, 255, 252, 252, 252, 255,
    ]) };
    for (const [width, height] of [[4, 4], [5, 3]] as const) {
      const fixed = fixPixelArtRgba(image, { targetWidth: width, targetHeight: height, mergeDistance: 0 });
      expect(fixed.image).toEqual(resizeRgba(image, width, height, "nearest"));
    }
    const wide = resizeRgba(image, 4, 2, "nearest");
    expect(fixPixelArtRgba(wide, { targetWidth: 2 })).toMatchObject({ logicalWidth: 2, logicalHeight: 1, scale: 1 });
    expect(fixPixelArtRgba(wide, { targetHeight: 3 })).toMatchObject({ logicalWidth: 6, logicalHeight: 3, scale: 1 });
    expect(() => fixPixelArtRgba(wide, { targetWidth: MAX_PIXEL_ART_TARGET_DIMENSION + 1 })).toThrow(/targetWidth.*512/);
    expect(() => fixPixelArtRgba(wide, { targetHeight: MAX_PIXEL_ART_TARGET_DIMENSION })).toThrow(/targetWidth.*512/);
  });

  it("keeps frequency-first palette merging across neighboring RGB cells", () => {
    const rgba = new Uint8Array([16, 16, 0, 0, 16, 16, 8].flatMap((r) => [r, 0, 0, 255]));
    const fixed = fixPixelArtRgba({ width: 7, height: 1, rgba }, { targetWidth: 7, mergeDistance: 8 });
    expect(fixed.paletteSize).toBe(2);
    expect(fixed.image.rgba.slice(-4)).toEqual(new Uint8Array([16, 0, 0, 255]));
  });

  it.each([0, 1, 4])("processes 512×512 unique-color noise within a bounded time at merge distance %i", (mergeDistance) => {
    const size = MAX_PIXEL_ART_TARGET_DIMENSION;
    const count = size * size;
    const rgba = new Uint8Array(count * 4);
    for (let n = 0; n < count; n++) {
      const color = (n * 911) & (count - 1);
      rgba.set([(color >> 12) << 2, ((color >> 6) & 63) << 2, (color & 63) << 2, 255], n * 4);
    }
    const start = performance.now();
    const fixed = fixPixelArtRgba({ width: size, height: size, rgba }, {
      targetWidth: size, targetHeight: size, mergeDistance,
    });
    expect(performance.now() - start).toBeLessThan(1500);
    expect(fixed.paletteSize).toBe(mergeDistance < 4 ? count : count / 2);
    if (mergeDistance < 4) expect(Buffer.from(fixed.image.rgba).equals(Buffer.from(rgba))).toBe(true);
  });

  it("synthesizes deterministic 16-bit 44.1kHz PCM WAV buffers for all 10 presets", () => {
    for (const preset of AUDIO_PRESETS) {
      const a = synthesizeProceduralWavBuffer({ preset, seed: 77, durationSec: 0.25 });
      const b = synthesizeProceduralWavBuffer({ preset, seed: 77, durationSec: 0.25 });
      expect(a.wavBuffer.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(a.wavBuffer.subarray(8, 12).toString("ascii")).toBe("WAVE");
      expect(a.sampleRate).toBe(44100);
      expect(a.wavBuffer.equals(b.wavBuffer)).toBe(true);
    }
  });

  it("runs processImageInWorkspace (fix_pixel_art + grid_split), checkPixelArtInWorkspace, and generateProceduralWavAudio", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-media-ws-"));
    dirs.push(dir);
    const ops = createRestrictedWorkspaceOps(dir);
    const unevenPng = encodePngRgba(makePixelSprite(16, 4, true));
    await ops.writeBytes("assets/hero.png", unevenPng);

    const fixed = await processImageInWorkspace(ops, {
      op: "fix_pixel_art",
      inputPath: "assets/hero.png",
      outputPath: "assets/hero-fixed.png",
      targetWidth: 16,
      mergeDistance: 24,
      preserveScale: true,
    });
    expect(fixed.logicalWidth).toBe(16);
    expect(fixed.logicalHeight).toBe(16);

    const report = await checkPixelArtInWorkspace(ops, "assets/hero-fixed.png", {
      width: 16,
      height: 16,
    });
    expect(report.passed).toBe(true);

    const split = await processImageInWorkspace(ops, {
      op: "grid_split",
      inputPath: "assets/hero-fixed.png",
      cols: 2,
      rows: 2,
      prefix: "hero_tile",
    });
    expect(split.frameCount).toBe(4);

    const wav = await generateProceduralWavAudio(ops, {
      preset: "coin",
      outputPath: "assets/audio/coin.wav",
      seed: 12,
    });
    expect(wav.outputPath).toBe("assets/audio/coin.wav");
    expect(wav.bytes).toBeGreaterThan(44);
  });

  it("rejects untracked image, grid, and audio destinations before writing", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-untracked-media-"));
    dirs.push(dir);
    const ops = createRestrictedWorkspaceOps(dir);
    const png = encodePngRgba(makePixelSprite());
    await ops.writeBytes("assets/sheet.png", png);
    await ops.writeBytes("dist/sheet.png", png);
    const write = vi.spyOn(ops, "writeBytes");
    await expect(processImageInWorkspace(ops, {
      op: "trim", inputPath: "assets/sheet.png", outputPath: "DIST/sprite.png",
    })).rejects.toThrow(/Ignored path.*tracked source/);
    await expect(processImageInWorkspace(ops, {
      op: "trim", inputPath: "dist/sheet.png",
    })).rejects.toThrow(/Ignored path.*tracked source/);
    await expect(processImageInWorkspace(ops, {
      op: "grid_split", inputPath: "assets/sheet.png", cols: 2, outputDir: "out",
    })).rejects.toThrow(/Ignored path.*tracked source/);
    await expect(processImageInWorkspace(ops, {
      op: "grid_split", inputPath: "dist/sheet.png", cols: 2,
    })).rejects.toThrow(/Ignored path.*tracked source/);
    await expect(generateProceduralWavAudio(ops, { preset: "jump", outputPath: "build/boom" }))
      .rejects.toThrow(/Ignored path.*tracked source/);
    expect(write).not.toHaveBeenCalled();
  });

  it("processes standalone byte-backed images through the minimal workspace interface", async () => {
    const input = encodePngRgba(makePixelSprite());
    const writeBytes = vi.fn(async (_rel: string, bytes: Uint8Array) => ({ bytes: bytes.length }));
    await expect(processImageInWorkspace({ readBytes: async () => input, writeBytes }, {
      op: "fix_pixel_art", inputPath: "sprite.png", targetWidth: 8, mergeDistance: 0,
    })).resolves.toMatchObject({ outputPath: "sprite.png", width: 8, height: 8 });
    expect(writeBytes).toHaveBeenCalledOnce();
  });

  it("decodes JPEG images via decodeImageRgba, rewrites omitted .jpg outputPath to .png, and downscales JPEG data URLs", async () => {
    const w = 32;
    const h = 32;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const inner = x >= 8 && x < 24 && y >= 8 && y < 24;
        rgba[i] = inner ? 220 : 250;
        rgba[i + 1] = inner ? 40 : 250;
        rgba[i + 2] = inner ? 50 : 250;
        rgba[i + 3] = 255;
      }
    }
    const jpegBuf = encodeJpeg({ width: w, height: h, data: Buffer.from(rgba) }, 95).data;
    const decoded = decodeImageRgba(jpegBuf);
    expect(decoded.width).toBe(w);
    expect(decoded.height).toBe(h);
    expect(decoded.rgba.byteLength).toBe(w * h * 4);
    // Center pixel stays bright red, corner pixel stays near-white
    const centerIdx = (16 * w + 16) * 4;
    expect(decoded.rgba[centerIdx]).toBeGreaterThan(190);
    expect(decoded.rgba[centerIdx + 1]).toBeLessThan(80);
    expect(decoded.rgba[centerIdx + 3]).toBe(255);
    expect(decoded.rgba[0]).toBeGreaterThan(230);

    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-jpeg-ws-"));
    dirs.push(dir);
    const ops = createRestrictedWorkspaceOps(dir);
    await ops.writeBytes("assets/hero.jpg", jpegBuf);

    const processed = await processImageInWorkspace(ops, {
      op: "bg_remove",
      inputPath: "assets/hero.jpg",
      tolerance: 36,
      feather: 0,
    });
    expect(processed.outputPath).toBe("assets/hero.png");
    const outPng = decodePngRgba(await ops.readBytes("assets/hero.png"));
    expect(outPng.rgba[3]).toBe(0);
    expect(outPng.rgba[centerIdx + 3]).toBe(255);

    const split = await processImageInWorkspace(ops, {
      op: "grid_split",
      inputPath: "assets/hero.jpg",
      cols: 2,
      rows: 2,
    });
    expect(split.frames).toEqual([
      "assets/hero_00.png",
      "assets/hero_01.png",
      "assets/hero_02.png",
      "assets/hero_03.png",
    ]);

    const check = await checkPixelArtInWorkspace(ops, "assets/hero.jpg");
    expect(check.width).toBe(w);
    expect(check.height).toBe(h);

    // Large noisy JPEG downscales cleanly via downscalePngDataUrlForAi
    const bigW = 160;
    const bigH = 160;
    const bigRgba = new Uint8Array(bigW * bigH * 4);
    for (let y = 0; y < bigH; y++) {
      for (let x = 0; x < bigW; x++) {
        const i = (y * bigW + x) * 4;
        bigRgba[i] = (x * 7 + y * 3) & 255;
        bigRgba[i + 1] = (x * 11 ^ y * 5) & 255;
        bigRgba[i + 2] = (y * 13) & 255;
        bigRgba[i + 3] = 255;
      }
    }
    const bigJpeg = encodeJpeg({ width: bigW, height: bigH, data: Buffer.from(bigRgba) }, 95).data;
    const jpegDataUrl = `data:image/jpeg;base64,${bigJpeg.toString("base64")}`;
    const downscaled = downscalePngDataUrlForAi(jpegDataUrl, 32);
    expect(downscaled.startsWith("data:image/png;base64,")).toBe(true);
    const downDecoded = decodePngRgba(Buffer.from(downscaled.slice("data:image/png;base64,".length), "base64"));
    expect(downDecoded.width).toBe(32);
    expect(downDecoded.height).toBe(32);
  });

  it("decodes lossless WebP (VP8L & VP8X+VP8L) pixel-accurately and rejects lossy VP8 / animated WebP clearly", async () => {
    // Real libwebp (cwebp -lossless -exact) fixtures: 8x8 indexed+alpha sprite & 16x16 predictor/color gradient
    const smallVp8l = Buffer.from(
      "UklGRkIAAABXRUJQVlA4TDUAAAAvB8ABEBcgEEhi259oErFgMn/MMLrEgsmI8mfrEpAk06XlxT+qgEwYYl79AwgrRET/I1gfAAA=",
      "base64",
    );
    const gradVp8l = Buffer.from(
      "UklGRjQAAABXRUJQVlA4TCcAAAAvD8ADEM1lRP9jEYUY8P5HgUjbphLm3/Dh6UCEgKDI/9EmgLSGvwUA",
      "base64",
    );
    const lossyVp8 = Buffer.from(
      "UklGRpYAAABXRUJQVlA4WAoAAAAQAAAABwAABwAAQUxQSBIAAAABD/DA/4iIIBBI2l97iIj+Rw5WUDggXgAAAFACAJ0BKggACAABQCYliALsBpR7YAbk3XvXIAD+/P7w+s/+yP/X6cua6vtG53GvP79Sx1hlb4ZL7w/65t+JS+qaEuC6HzEFpd/8QHx4S/5DP/SH//Od/n5vn8ngAAA=",
      "base64",
    );

    const dSmall = decodeImageRgba(smallVp8l);
    expect(dSmall.width).toBe(8);
    expect(dSmall.height).toBe(8);
    expect(Array.from(dSmall.rgba.subarray(0, 4))).toEqual([250, 250, 250, 128]);
    expect(Array.from(dSmall.rgba.subarray((3 * 8 + 3) * 4, (3 * 8 + 3) * 4 + 4))).toEqual([220, 60, 40, 255]);

    const dGrad = decodeImageRgba(gradVp8l);
    expect(dGrad.width).toBe(16);
    expect(dGrad.height).toBe(16);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const i = (y * 16 + x) * 4;
        expect([dGrad.rgba[i], dGrad.rgba[i + 1], dGrad.rgba[i + 2], dGrad.rgba[i + 3]]).toEqual([
          (x * 16) & 255,
          (y * 16) & 255,
          ((x + y) * 8) & 255,
          x === 0 || y === 0 ? 0 : 255,
        ]);
      }
    }

    // Wrap VP8L inside VP8X + odd-length EXIF chunk to verify extended WebP container + RIFF padding
    const makeRiffChunk = (fourcc: string, payload: Buffer): Buffer => {
      const hdr = Buffer.alloc(8);
      hdr.write(fourcc, 0, "ascii");
      hdr.writeUInt32LE(payload.byteLength, 4);
      return Buffer.concat([hdr, payload, payload.byteLength & 1 ? Buffer.from([0]) : Buffer.alloc(0)]);
    };
    const vp8xHeader = Buffer.alloc(10);
    vp8xHeader[0] = 0x18; // EXIF | Alpha
    vp8xHeader[4] = 7;
    vp8xHeader[7] = 7;
    const vp8xBody = Buffer.concat([
      Buffer.from("WEBP", "ascii"),
      makeRiffChunk("VP8X", vp8xHeader),
      makeRiffChunk("EXIF", Buffer.from("Exif\0\0odd")),
      smallVp8l.subarray(12),
    ]);
    const riffHdr = Buffer.alloc(8);
    riffHdr.write("RIFF", 0, "ascii");
    riffHdr.writeUInt32LE(vp8xBody.byteLength, 4);
    const vp8xWebp = Buffer.concat([riffHdr, vp8xBody]);
    expect(decodeImageRgba(vp8xWebp)).toEqual(dSmall);

    // Omitted outputPath rewrites .webp -> .png in workspace
    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-webp-ws-"));
    dirs.push(dir);
    const ops = createRestrictedWorkspaceOps(dir);
    await ops.writeBytes("assets/sprite.webp", vp8xWebp);
    const res = await processImageInWorkspace(ops, { op: "bg_remove", inputPath: "assets/sprite.webp", feather: 0 });
    expect(res.outputPath).toBe("assets/sprite.png");
    const outPng = decodePngRgba(await ops.readBytes("assets/sprite.png"));
    expect(outPng.rgba[3]).toBe(0);
    expect(outPng.rgba[(3 * 8 + 3) * 4 + 3]).toBe(255);

    // Lossy VP8 throws a clear structured error (never an opaque PNG signature error)
    expect(() => decodeImageRgba(lossyVp8)).toThrow(/Unsupported lossy WebP \(VP8\).*PNG or JPEG/i);
    expect(() => decodeImageRgba(lossyVp8)).not.toThrow(/PNG signature/i);

    // Animated VP8X rejected cleanly
    const animHeader = Buffer.from(vp8xHeader);
    animHeader[0] = 0x02;
    const animBody = Buffer.concat([Buffer.from("WEBP", "ascii"), makeRiffChunk("VP8X", animHeader), smallVp8l.subarray(12)]);
    const animHdr = Buffer.alloc(8);
    animHdr.write("RIFF", 0, "ascii");
    animHdr.writeUInt32LE(animBody.byteLength, 4);
    expect(() => decodeImageRgba(Buffer.concat([animHdr, animBody]))).toThrow(/Animated WebP/i);
  });

  it("mutates ONLY alpha bytes in removeBackgroundRgba (exact RGB byte-equality across all pixels)", () => {
    const w = 12;
    const h = 12;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const inOuterRing = x >= 2 && x <= 9 && y >= 2 && y <= 9;
        const inBody = x >= 3 && x <= 8 && y >= 3 && y <= 8;
        const inEnclosedHole = x >= 5 && x <= 6 && y >= 5 && y <= 6;
        if (inEnclosedHole) {
          // Same color as border background, but enclosed by opaque foreground -> must stay opaque!
          rgba.set([245, 240, 235, 255], i);
        } else if (inBody) {
          rgba.set([200, 45, 70, 255], i);
        } else if (inOuterRing) {
          // Within tolerance+feather of background so feathering modifies alpha!
          rgba.set([225, 222, 219, 255], i);
        } else {
          // Border background with slight per-pixel variation inside tolerance
          rgba.set([245 - (x % 3), 240 - (y % 3), 235, 255], i);
        }
      }
    }
    const origSnapshot = new Uint8Array(rgba);
    const input = { width: w, height: h, rgba };

    for (const feather of [16, 0]) {
      const out = removeBackgroundRgba(input, { tolerance: 12, feather });
      // Input buffer itself must never be mutated
      expect(Buffer.from(input.rgba).equals(Buffer.from(origSnapshot))).toBe(true);
      // Border background pixel cleared to alpha=0
      expect(out.rgba[3]).toBe(0);
      // Enclosed interior hole pixel NOT connected to border stays alpha=255
      expect(out.rgba[(5 * w + 5) * 4 + 3]).toBe(255);
      // Solid body pixel stays alpha=255
      expect(out.rgba[(4 * w + 4) * 4 + 3]).toBe(255);
      // Feathered boundary pixel has intermediate alpha when feather > 0
      const ringAlpha = out.rgba[(2 * w + 5) * 4 + 3]!;
      if (feather > 0) {
        expect(ringAlpha).toBeGreaterThan(0);
        expect(ringAlpha).toBeLessThan(255);
      } else {
        expect(ringAlpha).toBe(255);
      }
      // CRITICAL: R, G, B bytes MUST remain byte-for-byte identical for EVERY pixel (cleared, feathered, and opaque!)
      for (let i = 0; i < origSnapshot.length; i += 4) {
        expect(out.rgba[i]).toBe(origSnapshot[i]);
        expect(out.rgba[i + 1]).toBe(origSnapshot[i + 1]);
        expect(out.rgba[i + 2]).toBe(origSnapshot[i + 2]);
      }
    }
  });

  it("exports Phaser 3 / PixiJS standard JSON hash atlas via emitAtlasJson and grid_split emitAtlasJson", async () => {
    const direct = emitAtlasJson({
      imagePath: "assets/sheets/hero-run.png",
      imageWidth: 128,
      imageHeight: 64,
      cols: 4,
      rows: 2,
      prefix: "hero_run",
    });
    expect(direct.meta).toEqual({
      app: "pressmake",
      version: "1",
      image: "hero-run.png",
      format: "RGBA8888",
      size: { w: 128, h: 64 },
      scale: "1",
    });
    expect(Object.keys(direct.frames)).toHaveLength(8);
    expect(direct.frames["hero_run_05"]).toEqual({
      frame: { x: 32, y: 32, w: 32, h: 32 },
      rotated: false,
      trimmed: false,
      spriteSourceSize: { x: 0, y: 0, w: 32, h: 32 },
      sourceSize: { w: 32, h: 32 },
      pivot: { x: 0.5, y: 0.5 },
    });

    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-atlas-ws-"));
    dirs.push(dir);
    const ops = createRestrictedWorkspaceOps(dir);
    // 32x16 sheet with 2x1 tiles: left tile opaque, right tile completely transparent
    const sheetRgba = new Uint8Array(32 * 16 * 4);
    for (let y = 2; y < 14; y++) {
      for (let x = 2; x < 14; x++) {
        sheetRgba.set([80, 200, 120, 255], (y * 32 + x) * 4);
      }
    }
    await ops.writeBytes("assets/sheets/slime.png", encodePngRgba({ width: 32, height: 16, rgba: sheetRgba }));

    // Untracked atlasPath rejected before writing any frames
    const writeSpy = vi.spyOn(ops, "writeBytes");
    await expect(
      processImageInWorkspace(ops, {
        op: "grid_split",
        inputPath: "assets/sheets/slime.png",
        cols: 2,
        rows: 1,
        emitAtlasJson: true,
        atlasPath: "dist/slime.atlas.json",
      }),
    ).rejects.toThrow(/Ignored path.*tracked source/);
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();

    // Valid grid_split + emitAtlasJson + skipEmpty writes atlas matching non-empty frames
    const split = await processImageInWorkspace(ops, {
      op: "grid_split",
      inputPath: "assets/sheets/slime.png",
      cols: 2,
      rows: 1,
      skipEmpty: true,
      emitAtlasJson: true,
    });
    expect(split.frameCount).toBe(1);
    expect(split.atlasPath).toBe("assets/sheets/slime.atlas.json");
    const atlas = JSON.parse(await ops.readText("assets/sheets/slime.atlas.json")) as SpriteAtlasJson;
    expect(atlas.meta).toEqual({
      app: "pressmake",
      version: "1",
      image: "slime.png",
      format: "RGBA8888",
      size: { w: 32, h: 16 },
      scale: "1",
    });
    expect(Object.keys(atlas.frames)).toEqual(["slime_00"]);
    expect(atlas.frames["slime_00"]?.frame).toEqual({ x: 0, y: 0, w: 16, h: 16 });
  });
});

it("rejects excessive VP8L Huffman groups even for a one-pixel image", () => {
  const bits: number[] = [];
  const append = (value: number, count: number) => {
    for (let i = 0; i < count; i++) bits.push((value >>> i) & 1);
  };
  append(0, 32); // 1×1, base VP8L format.
  append(0, 1); // No transforms.
  append(0, 1); // No color cache.
  append(1, 1); // A Huffman group image follows.
  append(0, 3); // One group image pixel.
  append(0, 1); // No group image color cache.
  for (const symbol of [0, 8, 0, 0, 0]) {
    append(1, 1); // Simple code.
    append(0, 1); // Single symbol.
    append(symbol > 1 ? 1 : 0, 1);
    append(symbol, symbol > 1 ? 8 : 1);
  }
  // The group image's red/green fields select group 2048. There is ample
  // compressed data for the old bit-count check, but no tables should be read.
  const payload = Buffer.alloc(1 + Math.ceil(bits.length / 8) + 4096);
  payload[0] = 0x2f;
  for (const [i, bit] of bits.entries()) payload[1 + (i >> 3)]! |= bit << (i % 8);
  const webp = Buffer.alloc(20 + payload.length + (payload.length % 2));
  webp.write("RIFF", 0);
  webp.writeUInt32LE(webp.length - 8, 4);
  webp.write("WEBPVP8L", 8);
  webp.writeUInt32LE(payload.length, 16);
  payload.copy(webp, 20);
  expect(() => decodeImageRgba(webp)).toThrow(/aggregate Huffman group budget/);
});

it("writes the atlas texture path relative to the atlas directory", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-atlas-relative-"));
  try {
    const ops = createRestrictedWorkspaceOps(root);
    const imagePath = "assets/textures/robot.png";
    const atlasPath = "assets/animations/robot.atlas.json";
    const png = encodePngRgba({ width: 4, height: 4, rgba: new Uint8Array(4 * 4 * 4).fill(255) });
    await ops.writeBytes(imagePath, png);
    await processImageInWorkspace(ops, {
      op: "grid_split", inputPath: imagePath, outputDir: "assets/frames", rows: 2, cols: 2, emitAtlasJson: true, atlasPath,
    });
    const atlas = JSON.parse(await ops.readText(atlasPath)) as SpriteAtlasJson;
    expect(atlas.meta.image).toBe("../textures/robot.png");
    expect(path.posix.normalize(path.posix.join(path.posix.dirname(atlasPath), atlas.meta.image))).toBe(imagePath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function solidImage(w: number, h: number, rgb: [number, number, number]): { width: number; height: number; rgba: Uint8Array } {
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) rgba.set([rgb[0], rgb[1], rgb[2], 255], i * 4);
  return { width: w, height: h, rgba };
}

function setPx(img: { width: number; rgba: Uint8Array }, x: number, y: number, rgba: [number, number, number, number]): void {
  img.rgba.set(rgba, (y * img.width + x) * 4);
}

function px(img: { width: number; rgba: Uint8Array }, x: number, y: number): number[] {
  const i = (y * img.width + x) * 4;
  return Array.from(img.rgba.subarray(i, i + 4));
}

describe("media-workshop sprite & PBR asset upgrades", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it("bg_remove despill un-mixes white fringes into subject colour with partial alpha and keeps outlines", () => {
    const img = solidImage(20, 20, [255, 255, 255]);
    for (let y = 5; y <= 14; y++) {
      for (let x = 5; x <= 14; x++) {
        const ring = x === 5 || x === 14 || y === 5 || y === 14;
        setPx(img, x, y, ring ? [238, 148, 148, 255] : [220, 40, 40, 255]);
      }
    }
    setPx(img, 5, 5, [0, 0, 0, 255]); // dark outline pixel on the rim must survive untouched

    const plain = removeBackgroundRgba(img, { tolerance: 28, feather: 0 });
    expect(px(plain, 5, 9)).toEqual([238, 148, 148, 255]);
    expect(px(plain, 0, 0)[3]).toBe(0);

    const clean = removeBackgroundRgba(img, { tolerance: 28, feather: 0, despill: true });
    const fringe = px(clean, 5, 9);
    expect(fringe[0]).toBeGreaterThan(200);
    expect(fringe[1]).toBeLessThan(70);
    expect(fringe[2]).toBeLessThan(70);
    expect(fringe[3]).toBeGreaterThan(100);
    expect(fringe[3]).toBeLessThan(156);
    expect(px(clean, 5, 5)).toEqual([0, 0, 0, 255]);
    expect(px(clean, 9, 9)).toEqual([220, 40, 40, 255]);
    expect(px(clean, 7, 9)).toEqual([220, 40, 40, 255]);
    expect(px(clean, 0, 0)[3]).toBe(0);
  });

  it("bg_remove despill suppresses green-screen spill on thin features without a solid interior", () => {
    const img = solidImage(12, 12, [0, 255, 0]);
    for (let y = 2; y <= 9; y++) setPx(img, 6, y, [120, 200, 110, 255]); // 1px green-tinted strand
    const clean = removeBackgroundRgba(img, { tolerance: 28, feather: 0, despill: true });
    const strand = px(clean, 6, 5);
    expect(strand[3]).toBe(255);
    expect(strand[1]).toBeLessThanOrEqual(Math.max(strand[0]!, strand[2]!));
    expect(px(removeBackgroundRgba(img, { tolerance: 28, feather: 0 }), 6, 5)).toEqual([120, 200, 110, 255]);
  });

  it("bg_remove removeInteriorHoles clears enclosed gaps but keeps tiny highlights and stays opt-in", () => {
    const img = solidImage(20, 20, [255, 255, 255]);
    for (let y = 4; y <= 15; y++) {
      for (let x = 4; x <= 15; x++) {
        const hole = x >= 8 && x <= 11 && y >= 8 && y <= 11;
        if (!hole) setPx(img, x, y, [30, 90, 200, 255]);
      }
    }
    setPx(img, 5, 5, [255, 255, 255, 255]); // 1px eye highlight

    const legacy = removeBackgroundRgba(img, { tolerance: 20, feather: 0 });
    expect(px(legacy, 9, 9)[3]).toBe(255);

    const holes = removeBackgroundRgba(img, { tolerance: 20, feather: 0, removeInteriorHoles: true });
    for (const [x, y] of [[8, 8], [9, 9], [11, 11]] as const) expect(px(holes, x, y)[3]).toBe(0);
    expect(px(holes, 5, 5)).toEqual([255, 255, 255, 255]);
    expect(px(holes, 6, 6)).toEqual([30, 90, 200, 255]);
    expect(px(holes, 0, 0)[3]).toBe(0);

    const aggressive = removeBackgroundRgba(img, { tolerance: 20, feather: 0, removeInteriorHoles: true, minHolePixels: 1 });
    expect(px(aggressive, 5, 5)[3]).toBe(0);
  });

  function driftingSheet(): { width: number; height: number; rgba: Uint8Array } {
    const sheet = { width: 64, height: 16, rgba: new Uint8Array(64 * 16 * 4) };
    for (let i = 0; i < 4; i++) {
      const left = i * 16 + 2 + i * 3;
      const top = 4 + (i % 2) * 3;
      for (let y = top; y < top + 6; y++) {
        for (let x = left; x < left + 4; x++) setPx(sheet, x, y, [40 + i * 50, 120, 200, 255]);
      }
    }
    return sheet;
  }

  it("normalize_frames re-registers drifting frames on a bottom-center anchor with zero residual drift", () => {
    const result = normalizeSpriteFramesRgba(driftingSheet(), { cols: 4, rows: 1 });
    expect(result).toMatchObject({
      cols: 4, rows: 1, frameCount: 4, emptyFrameCount: 0, frameWidth: 6, frameHeight: 8,
      anchor: "bottom-center", anchorPx: { x: 3, y: 7 }, maxAnchorDriftAfterPx: 0,
    });
    expect(result.maxAnchorDriftBeforePx).toBeCloseTo(Math.hypot(9, 3), 2);
    expect(result.image.width).toBe(24);
    expect(result.image.height).toBe(8);
    for (let i = 0; i < 4; i++) {
      const box = trimTransparentRgba(cropRgba(result.image, i * 6, 0, 6, 8)).box;
      expect(box).toEqual({ x: 1, y: 1, width: 4, height: 6 });
      expect(px(result.image, i * 6 + 2, 3)[0]).toBe(40 + i * 50);
    }

    const centered = normalizeSpriteFramesRgba(driftingSheet(), { cols: 4, rows: 1, anchor: "center", padding: 0 });
    expect(centered).toMatchObject({ frameWidth: 4, frameHeight: 6, anchorPx: { x: 2, y: 3 }, maxAnchorDriftAfterPx: 0 });
    expect(() => normalizeSpriteFramesRgba(driftingSheet(), { cols: 3, rows: 1 })).toThrow(/evenly divide/);
    expect(() => normalizeSpriteFramesRgba(driftingSheet(), { cols: 4, rows: 1, anchor: "top" as never })).toThrow(/anchor/);
    expect(() => normalizeSpriteFramesRgba({ width: 8, height: 8, rgba: new Uint8Array(256) }, { cols: 2, rows: 2 }))
      .toThrow(/no visible pixels/);
  });

  it("make_tileable removes the wrap seam of a ramp texture while preserving size", () => {
    const w = 32;
    const h = 32;
    const ramp = { width: w, height: h, rgba: new Uint8Array(w * h * 4) };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) setPx(ramp, x, y, [x * 8, y * 8, 128, 255]);
    const result = makeTileableRgba(ramp);
    expect(result.image.width).toBe(w);
    expect(result.image.height).toBe(h);
    expect(result.blendFraction).toBe(0.15);
    expect(result.blendPixelsX).toBe(5);
    expect(result.seamErrorBefore).toBeCloseTo(measureTileSeamError(ramp), 6);
    expect(result.seamErrorBefore).toBeGreaterThan(80);
    expect(result.seamErrorAfter).toBeLessThan(result.seamErrorBefore / 10);
    expect(result.seamErrorAfter).toBe(measureTileSeamError(result.image));

    const flat = makeTileableRgba(solidImage(16, 16, [90, 100, 110]), { blendFraction: 0.9 });
    expect(flat.blendFraction).toBe(0.5);
    expect(flat.seamErrorBefore).toBe(0);
    expect(flat.seamErrorAfter).toBe(0);
    expect(px(flat.image, 7, 7)).toEqual([90, 100, 110, 255]);
    expect(() => makeTileableRgba(solidImage(3, 3, [0, 0, 0]))).toThrow(/at least a 4x4/);
    expect(() => makeTileableRgba(ramp, { blendFraction: Number.NaN })).toThrow(/finite/);
  });

  it("derive_pbr produces flat normals for flat albedo and wrap-consistent slopes for periodic height", () => {
    const flat = derivePbrMapsRgba(solidImage(8, 8, [128, 128, 128]));
    expect(px(flat.normal, 3, 3)).toEqual([128, 128, 255, 255]);
    expect(flat.meanNormalTilt).toBe(0);
    const r = px(flat.roughness, 0, 0);
    expect(r[0]).toBe(r[1]);
    expect(r[3]).toBe(255);

    const w = 32;
    const waves = { width: w, height: w, rgba: new Uint8Array(w * w * 4) };
    for (let y = 0; y < w; y++) {
      for (let x = 0; x < w; x++) {
        const v = Math.round(128 + 100 * Math.sin((2 * Math.PI * x) / w) + 20 * Math.sin((2 * Math.PI * y) / w));
        setPx(waves, x, y, [v, v, v, 255]);
      }
    }
    const gl = derivePbrMapsRgba(waves, { normalStrength: 2 });
    const dx = derivePbrMapsRgba(waves, { normalStrength: 2, normalConvention: "directx" });
    expect(px(gl.normal, 0, 5)[0]).toBeLessThan(110); // rising height → normal leans -X
    expect(px(gl.normal, w / 2, 5)[0]).toBeGreaterThan(146); // falling height → +X
    expect(px(gl.normal, 3, 0)[1]! + px(dx.normal, 3, 0)[1]!).toBeGreaterThanOrEqual(254);
    expect(px(gl.normal, 3, 0)[1]! + px(dx.normal, 3, 0)[1]!).toBeLessThanOrEqual(256);
    expect(px(gl.normal, 3, 0)[1]).not.toBe(128);
    // Wrap-around Sobel keeps a tileable input tileable.
    expect(measureTileSeamError(gl.normal)).toBeLessThan(12);
    expect(gl.meanNormalTilt).toBeGreaterThan(0);
    expect(gl.meanRoughness).toBeGreaterThan(0);
    expect(gl.meanRoughness).toBeLessThanOrEqual(1);
    expect(() => derivePbrMapsRgba(waves, { normalConvention: "metal" as never })).toThrow(/normalConvention/);
  });

  it("reconciles the adopted normal map when cancellation follows the first PBR write", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-media-cancel-"));
    dirs.push(dir);
    const ops = createRestrictedWorkspaceOps(dir);
    const input = "assets/stone.png";
    const normal = "assets/stone_normal.png";
    const manifestFile = "src/assets.manifest.json";
    const original = encodePngRgba(solidImage(4, 4, [30, 100, 90]));
    await ops.writeBytes(input, original);
    await ops.writeBytes(normal, original);
    await ops.writeText(manifestFile, JSON.stringify({
      schemaVersion: 1,
      slots: [{ slotId: "stone-normal", kind: "background", label: "Stone normal", adoptedHash: sha256Hex(original),
        adoptedPath: normal, expectedWidth: 4, expectedHeight: 4, provenance: { source: "procedural", license: "CC0" } }],
    }));
    const abort = new AbortController();
    const writeBytes = ops.writeBytes.bind(ops);
    vi.spyOn(ops, "writeBytes").mockImplementation(async (name, bytes, options) => {
      const written = await writeBytes(name, bytes, options);
      if (name === normal) abort.abort();
      return written;
    });
    await expect(processImageInWorkspace(ops, { op: "derive_pbr", inputPath: input }, abort.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    const updated = JSON.parse(await ops.readText(manifestFile)) as AssetsManifest;
    expect(updated.slots[0]?.adoptedHash).toBe(sha256Hex(await ops.readBytes(normal)));
    await expect(ops.readBytes("assets/stone_roughness.png")).rejects.toThrow();
  });

  it("runs normalize_frames, make_tileable, derive_pbr and enhanced bg_remove through processImageInWorkspace", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-media-upgrades-"));
    dirs.push(dir);
    const ops = createRestrictedWorkspaceOps(dir);
    await ops.writeBytes("assets/run.png", encodePngRgba(driftingSheet()));

    const normalized = await processImageInWorkspace(ops, {
      op: "normalize_frames", inputPath: "assets/run.png", outputPath: "assets/run_norm.png", cols: 4, rows: 1,
      emitAtlasJson: true,
    });
    expect(normalized).toMatchObject({
      op: "normalize_frames", outputPath: "assets/run_norm.png", frameCount: 4, frameWidth: 6, frameHeight: 8,
      maxAnchorDriftAfterPx: 0, width: 24, height: 8, atlasPath: "assets/run_norm.atlas.json",
    });
    expect(Number(normalized.maxAnchorDriftBeforePx)).toBeGreaterThan(9);
    expect(decodePngRgba(await ops.readBytes("assets/run_norm.png")).width).toBe(24);
    const atlas = JSON.parse(await ops.readText("assets/run_norm.atlas.json")) as SpriteAtlasJson;
    expect(Object.keys(atlas.frames)).toHaveLength(4);
    expect(atlas.frames.run_norm_00).toMatchObject({ frame: { x: 0, y: 0, w: 6, h: 8 }, pivot: { x: 0.5, y: 7 / 8 } });
    await expect(processImageInWorkspace(ops, {
      op: "normalize_frames", inputPath: "assets/run.png", cols: 4, anchor: "feet" as never,
    })).rejects.toThrow(/anchor/);

    const ramp = { width: 32, height: 32, rgba: new Uint8Array(32 * 32 * 4) };
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) setPx(ramp, x, y, [x * 8, 60, y * 8, 255]);
    await ops.writeBytes("assets/stone.png", encodePngRgba(ramp));
    const tiled = await processImageInWorkspace(ops, {
      op: "make_tileable", inputPath: "assets/stone.png", outputPath: "assets/stone_tile.png", blendFraction: 0.2,
    });
    expect(tiled).toMatchObject({ op: "make_tileable", width: 32, height: 32, blendFraction: 0.2 });
    expect(Number(tiled.seamErrorAfter)).toBeLessThan(Number(tiled.seamErrorBefore) / 5);
    await expect(processImageInWorkspace(ops, {
      op: "make_tileable", inputPath: "assets/stone.png", blendFraction: "0.2" as never,
    })).rejects.toThrow(/blendFraction must be a finite number/);

    const pbr = await processImageInWorkspace(ops, { op: "derive_pbr", inputPath: "assets/stone_tile.png" });
    expect(pbr).toMatchObject({
      op: "derive_pbr", normalOutputPath: "assets/stone_tile_normal.png",
      roughnessOutputPath: "assets/stone_tile_roughness.png", width: 32, height: 32, normalConvention: "opengl",
    });
    const normalMap = decodePngRgba(await ops.readBytes("assets/stone_tile_normal.png"));
    const roughMap = decodePngRgba(await ops.readBytes("assets/stone_tile_roughness.png"));
    expect([normalMap.width, normalMap.height, roughMap.width, roughMap.height]).toEqual([32, 32, 32, 32]);
    expect(normalMap.rgba[2]).toBeGreaterThan(127);
    await expect(processImageInWorkspace(ops, {
      op: "derive_pbr", inputPath: "assets/stone.png", normalOutputPath: "assets/a.png", roughnessOutputPath: "assets/a.png",
    })).rejects.toThrow(/must differ/);
    await expect(processImageInWorkspace(ops, {
      op: "derive_pbr", inputPath: "assets/stone.png", normalOutputPath: "assets/n.jpg",
    })).rejects.toThrow(/normalOutputPath must end with \.png/);

    const holed = solidImage(20, 20, [255, 255, 255]);
    for (let y = 4; y <= 15; y++) for (let x = 4; x <= 15; x++) {
      if (!(x >= 8 && x <= 11 && y >= 8 && y <= 11)) setPx(holed, x, y, [30, 90, 200, 255]);
    }
    await ops.writeBytes("assets/ring.png", encodePngRgba(holed));
    const cut = await processImageInWorkspace(ops, {
      op: "bg_remove", inputPath: "assets/ring.png", outputPath: "assets/ring_cut.png", feather: 0,
      removeInteriorHoles: true, despill: true,
    });
    expect(cut).toMatchObject({ removeInteriorHoles: true, despill: true });
    expect(px(decodePngRgba(await ops.readBytes("assets/ring_cut.png")), 9, 9)[3]).toBe(0);
    await expect(processImageInWorkspace(ops, {
      op: "bg_remove", inputPath: "assets/ring.png", despill: "yes" as never,
    })).rejects.toThrow(/despill must be a boolean/);
  });
});
