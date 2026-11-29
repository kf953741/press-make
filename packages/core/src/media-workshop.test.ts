import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { MAX_PIXEL_ART_TARGET_DIMENSION, PixelArtCheckReportSchema } from "@pressmake/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUDIO_PRESETS,
  checkPixelArtInWorkspace,
  checkPixelArtRgba,
  createRestrictedWorkspaceOps,
  cropRgba,
  decodePngRgba,
  encodePngRgba,
  fixPixelArtRgba,
  generateProceduralWavAudio,
  processImageInWorkspace,
  removeBackgroundRgba,
  resizeRgba,
  synthesizeProceduralWavBuffer,
  trimTransparentRgba,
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
});
