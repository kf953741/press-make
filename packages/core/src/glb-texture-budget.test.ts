import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildMinimalValidGlb, inspectEmbeddedGlbTextures } from "./glb.js";
import { encodePngRgba } from "./media-workshop.js";
import { processActorGlbInWorkspace } from "./actor-pipeline.js";
import { discoverBlenderCli } from "./blender-tools.js";

function makeTextureFixture(external = false) {
  const glb = buildMinimalValidGlb();
  const jsonBytes = glb.readUInt32LE(12);
  const doc = JSON.parse(glb.subarray(20, 20 + jsonBytes).toString("utf8"));
  const geometry = glb.subarray(28 + jsonBytes);
  const uv = Buffer.alloc(24);
  uv.writeFloatLE(1, 8);
  uv.writeFloatLE(1, 20);
  const width = 512, height = 256;
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = (i / 4) % width;
    rgba[i + 1] = Math.floor(i / 4 / width);
    rgba[i + 2] = 127; rgba[i + 3] = 255;
  }
  const png = encodePngRgba({ width, height, rgba });
  const binary = Buffer.concat([geometry, uv, png, Buffer.alloc((4 - png.length % 4) % 4)]);
  doc.buffers[0].byteLength = binary.length;
  doc.bufferViews.push({ buffer: 0, byteOffset: geometry.length, byteLength: uv.length });
  doc.bufferViews.push({ buffer: 0, byteOffset: geometry.length + uv.length, byteLength: png.length });
  doc.accessors.push({ bufferView: 1, componentType: 5126, count: 3, type: "VEC2" });
  doc.images = [external ? { uri: "./badge.png" } : { bufferView: 2, mimeType: "image/png" }];
  doc.textures = [{ source: 0 }];
  doc.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }];
  doc.meshes[0].primitives[0].attributes.TEXCOORD_0 = 1;
  doc.meshes[0].primitives[0].material = 0;
  const rawJson = Buffer.from(JSON.stringify(doc));
  const text = Buffer.concat([rawJson, Buffer.alloc((4 - rawJson.length % 4) % 4, 0x20)]);
  const header = Buffer.from(glb.subarray(0, 20));
  header.writeUInt32LE(28 + text.length + binary.length, 8);
  header.writeUInt32LE(text.length, 12);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binary.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, text, binHeader, binary]);
}

it("reads embedded texture dimensions but refuses external images", () => {
  expect(inspectEmbeddedGlbTextures(makeTextureFixture())).toEqual([{ width:512,height:256 }]);
  expect(() => inspectEmbeddedGlbTextures(makeTextureFixture(true))).toThrow(/embedded/);
});

it("checks scaled texture output via Blender and preserves the original GLB", async ({ skip }) => {
  const blender = await discoverBlenderCli();
  if (!blender.compatible) skip();
  const ws = await mkdtemp(join(tmpdir(),"pressmake-texture-budget-"));
  try {
    const a = makeTextureFixture();
    await writeFile(join(ws,"large.glb"),a);
    const request = { workspaceDir:ws, inputRelPath:"large.glb", maxTextureDimension:256, role:"environment_prop" as const };
    await expect(processActorGlbInWorkspace(request)).rejects.toThrow(/separate output/);
    const res = await processActorGlbInWorkspace({ ...request, outputRelPath:"small.glb" });
    expect(res.inspection.triangleCount).toBe(1);
    expect(inspectEmbeddedGlbTextures(await readFile(join(ws,"small.glb")))).toEqual([{ width:256,height:128 }]);
    expect(await readFile(join(ws,"large.glb"))).toEqual(a);
  } finally { await rm(ws,{recursive:true,force:true}); }
}, 30_000);
