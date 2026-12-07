import { crc32 } from "node:zlib";
import { Document, NodeIO } from "@gltf-transform/core";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { ImageProbeError, MAX_DECODED_IMAGE_BYTES, probeImageBytes } from "./image-probe.js";
import { inspectGlbTextureSlots } from "./glb.js";
import { optimizeGlbZeroBlender } from "./glb-wasm-optimizer.js";

function makeSolidPng(width: number, height: number, progressive = false): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 64, g: 132, b: 214, alpha: 1 },
    },
  })
    .png({ compressionLevel: 1, progressive })
    .toBuffer();
}

async function buildSingleTriTexturedGlb(pngBytes: Buffer): Promise<Uint8Array> {
  const doc = new Document();
  const buf = doc.createBuffer();
  const posAcc = doc
    .createAccessor("pos")
    .setType("VEC3")
    .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]))
    .setBuffer(buf);
  const uvAcc = doc
    .createAccessor("uv")
    .setType("VEC2")
    .setArray(new Float32Array([0, 0, 1, 0, 0, 1]))
    .setBuffer(buf);
  const idxAcc = doc
    .createAccessor("idx")
    .setType("SCALAR")
    .setArray(new Uint16Array([0, 1, 2]))
    .setBuffer(buf);
  const tex = doc
    .createTexture("totem_albedo_4k")
    .setImage(new Uint8Array(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength))
    .setMimeType("image/png");
  const mat = doc.createMaterial("totem_mat").setBaseColorTexture(tex);
  const prim = doc
    .createPrimitive()
    .setAttribute("POSITION", posAcc)
    .setAttribute("TEXCOORD_0", uvAcc)
    .setIndices(idxAcc)
    .setMaterial(mat);
  const node = doc.createNode("totem").setMesh(doc.createMesh("totem").addPrimitive(prim));
  doc.createScene("main").addChild(node);
  return new NodeIO().writeBinary(doc);
}

describe("image-probe 4K RGBA PNG scanline headroom & decompression bomb cap", () => {
  it("accepts valid 4096x4096 8-bit RGBA PNGs (non-interlaced and Adam7) and resizes them to 2048x2048 WebP in optimizeGlbZeroBlender", async () => {
    expect(MAX_DECODED_IMAGE_BYTES).toBeGreaterThanOrEqual(4096 * (4096 * 4 + 1));

    const png4k = await makeSolidPng(4096, 4096, false);
    expect([...png4k.subarray(24, 26)]).toEqual([8, 6]);
    const probed = probeImageBytes(png4k, { stillOnly: true });
    expect(probed).toMatchObject({
      mediaType: "image/png",
      extension: ".png",
      width: 4096,
      height: 4096,
    });

    const adam7Png4k = await makeSolidPng(4096, 4096, true);
    expect(adam7Png4k[28]).toBe(1);
    expect(probeImageBytes(adam7Png4k, { stillOnly: true })).toMatchObject({
      mediaType: "image/png",
      width: 4096,
      height: 4096,
    });

    const glb4k = await buildSingleTriTexturedGlb(png4k);
    const optimized = await optimizeGlbZeroBlender(glb4k, {
      maxTextureDimension: 2048,
      textureEncoding: "webp",
      draco: false,
      skipSimplify: true,
    });
    expect(optimized.warnings.some((w) => /exceeds limit/i.test(w))).toBe(false);
    expect(optimized.texturesResized).toBe(1);
    expect(optimized.texturesEncodedWebp).toBe(1);
    expect(optimized.maxTextureDimension).toBe(2048);

    const outTextures = inspectGlbTextureSlots(Buffer.from(optimized.bytes));
    expect(outTextures).toHaveLength(1);
    expect(outTextures[0]).toMatchObject({
      mimeType: "image/webp",
      width: 2048,
      height: 2048,
    });
  }, 30_000);

  it("reserves the extra scanline bytes for up-to-4K images and keeps the configured dimension ceiling", async () => {
    const overBudget = await makeSolidPng(4097, 4096);
    expect(() => probeImageBytes(overBudget, { stillOnly: true })).toThrow(/exceeds limit/);

    const wide = await makeSolidPng(4097, 16);
    expect(probeImageBytes(wide).width).toBe(4097);
    expect(() => probeImageBytes(wide, { maxDimension: 4096 })).toThrow(/dimensions.*exceed/);
  });

  it("rejects oversized headers and bounds inflation to the declared scanline size", async () => {
    const png = await makeSolidPng(32, 32);
    function setDimensions(width: number, height: number) {
      png.writeUInt32BE(width, 16);
      png.writeUInt32BE(height, 20);
      png.writeUInt32BE(crc32(png.subarray(12, 29)), 29);
    }

    setDimensions(0xffffffff, 0xffffffff);
    expect(() => probeImageBytes(png, { maxDimension: NaN })).toThrow(/dimensions.*exceed/);
    setDimensions(1, 1);
    expect(() => probeImageBytes(png, { stillOnly: true })).toThrow(ImageProbeError);
    expect(() => probeImageBytes(png, { stillOnly: true })).toThrow(/oversized PNG IDAT zlib payload/);
  });
});
