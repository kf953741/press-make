import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import {
  buildMinimalValidGlb,
  inspectGlbBuffer,
  inspectGlbFile,
  inspectGlbTextures,
  inspectGlbTextureSlots,
  readGlbDocument,
} from "./glb.js";
import { assessGlbRuntimeIntake, ACTOR_ROLE_BUDGETS } from "./glb-runtime-intake.js";
import { encodePngRgba } from "./media-workshop.js";
import { inspectGlbRigMetadata, processActorGlbInWorkspace } from "./actor-pipeline.js";
import * as blenderTools from "./blender-tools.js";
import { dequantizeAccessorComponent } from "./gltf-accessors.js";
import { inspectGlbSmoothNormals } from "./kitbash-pipeline.js";
import { buildFourWheelGlb } from "./vehicle-glb.fixture.js";

function packGlb(doc: Record<string, unknown>, bin: Buffer): Buffer {
  const paddedBin = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);
  if (Array.isArray(doc.buffers) && doc.buffers[0] && typeof doc.buffers[0] === "object") {
    (doc.buffers[0] as Record<string, unknown>).byteLength = paddedBin.length;
  }
  const rawJson = Buffer.from(JSON.stringify(doc), "utf8");
  const jsonBuf = Buffer.concat([rawJson, Buffer.alloc((4 - (rawJson.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(20);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + jsonBuf.length + paddedBin.length, 8);
  header.writeUInt32LE(jsonBuf.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(paddedBin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonBuf, binHeader, paddedBin]);
}

function editGlb(bytes: Buffer, edit: (doc: Record<string, any>, binary: Buffer) => Buffer | void): Buffer {
  const { doc, binary } = readGlbDocument(bytes);
  const data = Buffer.from(binary!);
  return packGlb(doc, edit(doc, data) ?? data);
}

function viewBytes(bytes: Buffer, viewIndex: number): Buffer {
  const { doc, binary } = readGlbDocument(bytes);
  const view = (doc.bufferViews as Array<{ byteOffset?: number; byteLength: number }>)[viewIndex]!;
  return binary!.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
}

it("verifies stored geometry before slot intake and measures grounding before display rounding", () => {
  const bytes = buildMinimalValidGlb();
  const geometry = { strictGeometry: { maxTriangles: 4, maxVertices: 12 } };
  const withFloat = (y: number) => editGlb(bytes, (doc) => { doc.nodes[0].translation = [0, y, 0]; });
  expect(inspectGlbBuffer(withFloat(0.03), geometry).pivotGrounded).toBe(true);
  const justAbove = inspectGlbBuffer(withFloat(0.03004), geometry);
  expect(justAbove.bounds?.min[1]).toBe(0.03);
  expect(justAbove.pivotGrounded).toBe(false);

  const badVertices = editGlb(bytes, (_doc, bin) => { bin.writeFloatLE(NaN, 0); });
  expect(() => inspectGlbBuffer(badVertices, geometry)).toThrow(/non-finite/i);
  const unbacked = editGlb(bytes, (doc) => { delete doc.accessors[0].bufferView; });
  expect(() => inspectGlbBuffer(unbacked, geometry)).toThrow(/positions/i);
  const missingMesh = editGlb(bytes, (doc) => { doc.nodes[0].mesh = 5; });
  expect(() => inspectGlbBuffer(missingMesh, geometry)).toThrow(/mesh/i);
  expect(() => inspectGlbBuffer(buildMinimalValidGlb({ triangles: 5 }), geometry)).toThrow(/triangle budget/i);
  const flat = editGlb(bytes, (_doc, bin) => { bin.writeFloatLE(0, 28); });
  expect(inspectGlbBuffer(flat, geometry)).toMatchObject({ pivotGrounded: false, bounds: { size: [1, 0, 0] } });
});

function makeQuantizedNormalizedShortGlb(): Buffer {
  // 1-meter triangle stored as KHR_mesh_quantization normalized SHORT (componentType 5122, max = 32767 -> 1.0m)
  const verts = Buffer.alloc(3 * 8);
  // v0 = (0, 0, 0), v1 = (32767, 0, 0), v2 = (0, 32767, 32767)
  verts.writeInt16LE(0, 0);
  verts.writeInt16LE(0, 2);
  verts.writeInt16LE(0, 4);
  verts.writeInt16LE(32767, 8);
  verts.writeInt16LE(0, 10);
  verts.writeInt16LE(32767, 18);
  verts.writeInt16LE(32767, 20);
  const doc = {
    asset: { version: "2.0" },
    extensionsUsed: ["KHR_mesh_quantization"],
    extensionsRequired: ["KHR_mesh_quantization"],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: "quantized_unit" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    buffers: [{ byteLength: verts.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: verts.length, byteStride: 8 }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5122,
        normalized: true,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [32767, 32767, 32767],
      },
    ],
  };
  return packGlb(doc, verts);
}

function makeDracoPlaceholderGlb(): Buffer {
  // Simulates a KHR_draco_mesh_compression GLB with unbacked accessors and a skin block
  const payload = Buffer.from("DRACO_PLACEHOLDER_BYTES_12345678");
  const doc = {
    asset: { version: "2.0" },
    extensionsUsed: ["KHR_draco_mesh_compression"],
    extensionsRequired: ["KHR_draco_mesh_compression"],
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { mesh: 0, skin: 0, name: "draco_hero" },
      { name: "Hips" },
    ],
    skins: [{ joints: [1] }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 },
            mode: 4,
            extensions: {
              KHR_draco_mesh_compression: {
                bufferView: 0,
                attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 },
              },
            },
          },
        ],
      },
    ],
    buffers: [{ byteLength: payload.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: payload.length }],
    accessors: [
      { componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1.75, 1] },
      { componentType: 5121, count: 3, type: "VEC4" },
      { componentType: 5126, count: 3, type: "VEC4" },
    ],
  };
  return packGlb(doc, payload);
}

function makeMultiMapPbrGlb(): Buffer {
  const base = buildMinimalValidGlb();
  const jsonLen = base.readUInt32LE(12);
  const doc = JSON.parse(base.subarray(20, 20 + jsonLen).toString("utf8")) as Record<string, any>;
  const geom = base.subarray(28 + jsonLen);

  const uv = Buffer.alloc(24);
  uv.writeFloatLE(0, 0); uv.writeFloatLE(0, 4);
  uv.writeFloatLE(1, 8); uv.writeFloatLE(0, 12);
  uv.writeFloatLE(0.5, 16); uv.writeFloatLE(1, 20);

  const size = 512;
  const makeImg = (fn: (x: number, y: number) => [number, number, number, number]) => {
    const rgba = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const [r, g, b, a] = fn(x, y);
        const o = (y * size + x) * 4;
        rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a;
      }
    }
    return encodePngRgba({ width: size, height: size, rgba });
  };

  // Rich noisy color, tangent normal, and ORM maps so WebP shrinks substantially vs PNG
  const colorPng = makeImg((x, y) => [
    (x * 3 + y * 5) & 255,
    ((x ^ y) * 7) & 255,
    (x * 11 + y * 2) & 255,
    255,
  ]);
  const normalPng = makeImg((x, y) => {
    const nx = Math.sin(x * 0.08) * 0.35;
    const ny = Math.cos(y * 0.08) * 0.35;
    const nz = Math.sqrt(Math.max(0.01, 1 - nx * nx - ny * ny));
    return [
      Math.round((nx * 0.5 + 0.5) * 255),
      Math.round((ny * 0.5 + 0.5) * 255),
      Math.round((nz * 0.5 + 0.5) * 255),
      255,
    ];
  });
  const ormPng = makeImg((x, y) => [
    220,
    Math.min(255, Math.max(40, Math.round(128 + Math.sin(x * 0.05) * 60))),
    Math.min(255, Math.max(10, Math.round(64 + Math.cos(y * 0.05) * 50))),
    255,
  ]);

  const chunks: Buffer[] = [geom];
  const pushBuf = (buf: Buffer) => {
    const pad = (4 - (chunks.reduce((s, c) => s + c.length, 0) % 4)) % 4;
    if (pad) chunks.push(Buffer.alloc(pad));
    const offset = chunks.reduce((s, c) => s + c.length, 0);
    chunks.push(buf);
    return { offset, length: buf.length };
  };

  const uvView = pushBuf(uv);
  const colView = pushBuf(colorPng);
  const nrmView = pushBuf(normalPng);
  const ormView = pushBuf(ormPng);

  doc.bufferViews.push({ buffer: 0, byteOffset: uvView.offset, byteLength: uvView.length });
  doc.bufferViews.push({ buffer: 0, byteOffset: colView.offset, byteLength: colView.length });
  doc.bufferViews.push({ buffer: 0, byteOffset: nrmView.offset, byteLength: nrmView.length });
  doc.bufferViews.push({ buffer: 0, byteOffset: ormView.offset, byteLength: ormView.length });
  doc.accessors.push({ bufferView: 1, componentType: 5126, count: 3, type: "VEC2" });
  doc.images = [
    { bufferView: 2, mimeType: "image/png", name: "albedo" },
    { bufferView: 3, mimeType: "image/png", name: "normal" },
    { bufferView: 4, mimeType: "image/png", name: "orm" },
  ];
  doc.textures = [{ source: 0 }, { source: 1 }, { source: 2 }];
  doc.materials = [
    {
      name: "pbr_multi",
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0 },
        metallicRoughnessTexture: { index: 2 },
      },
      normalTexture: { index: 1 },
      occlusionTexture: { index: 2 },
    },
  ];
  doc.meshes[0].primitives[0].attributes.TEXCOORD_0 = 1;
  doc.meshes[0].primitives[0].material = 0;

  return packGlb(doc, Buffer.concat(chunks));
}

describe("Phase 1 universal 3D GLB pipeline invariants", () => {
  it("dequantizes KHR_mesh_quantization normalized SHORT min/max bounds to exact meters (not 32,767m)", () => {
    const glb = makeQuantizedNormalizedShortGlb();
    const report = inspectGlbBuffer(glb);
    expect(report.valid).toBe(true);
    expect(report.geometryVerified).toBe(true);
    expect(report.heightMeters).toBe(1);
    expect(report.bounds?.size).toEqual([1, 1, 1]);
    expect(report.pivotGrounded).toBe(true);
  });

  it.each([
    [5120, -128, -1], [5122, -32768, -1], [5121, 128, 128 / 255], [5123, 32768, 32768 / 65535],
  ])("uses the glTF normalized conversion for component type %i", (type, value, expected) => {
    expect(dequantizeAccessorComponent(value, type, true)).toBe(expected);
    expect(dequantizeAccessorComponent(value, type, false)).toBe(value);
  });

  it("measures a rotated sparse quantized mesh identically from a file and from bytes", async () => {
    const bytes = editGlb(makeQuantizedNormalizedShortGlb(), (doc, binary) => {
      doc.nodes[0].rotation = [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)];
      doc.bufferViews = [
        { buffer: 0, byteOffset: 0, byteLength: 2 },
        { buffer: 0, byteOffset: 4, byteLength: 12 },
      ];
      delete doc.accessors[0].bufferView;
      doc.accessors[0].sparse = { count: 2, indices: { bufferView: 0, componentType: 5121 }, values: { bufferView: 1 } };
      binary.fill(0);
      binary.set([1, 2]);
      binary.writeInt16LE(32767, 4);
      binary.writeInt16LE(32767, 10);
      binary.writeInt16LE(32767, 12);
      binary.writeInt16LE(32767, 14);
      return binary.subarray(0, 16);
    });
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-sparse-bounds-"));
    try {
      const filename = path.join(ws, "rotation.glb");
      await writeFile(filename, bytes);
      const report = inspectGlbBuffer(bytes);
      expect(report.bounds?.min[0]).toBeCloseTo(0);
      expect(report.bounds?.max).toEqual([0.7071, 1.4142, 1]);
      expect(await inspectGlbFile(filename)).toEqual(report);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("uses actual rotated wheel bounds for a quantized wheel, including shared mesh instances", () => {
    const glb = editGlb(buildFourWheelGlb(), (doc, binary) => {
      doc.extensionsUsed = doc.extensionsRequired = ["KHR_mesh_quantization"];
      const rotation = [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)];
      for (const node of doc.nodes.slice(1)) {
        node.rotation = rotation;
        node.scale = [0.45, 0.28, 0.28];
        node.translation[1] = Math.SQRT1_2 * 0.45;
      }
      const access = doc.accessors[doc.meshes[1].primitives[0].attributes.POSITION];
      access.componentType = 5120;
      access.normalized = true;
      access.min = [-128, -128, -128];
      access.max = [127, 127, 127];
      const view = doc.bufferViews[access.bufferView];
      view.byteStride = 4;
      view.byteLength = 32;
      Buffer.from([
        128, 0, 0, 0, 127, 0, 0, 0, 0, 128, 0, 0, 0, 127, 0, 0,
        0, 0, 128, 0, 0, 0, 127, 0, 128, 0, 0, 0, 127, 0, 0, 0,
      ]).copy(binary, view.byteOffset);
    });
    expect(inspectGlbRigMetadata(glb, "vehicle_prop", inspectGlbBuffer(glb)).wheelNodes)
      .toEqual(["wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr"]);
  });

  it.each(["EXT_meshopt_compression", "KHR_meshopt_compression"])("marks index-only %s with a valid placeholder buffer as source-only", (extension) => {
    const glb = editGlb(buildMinimalValidGlb(), (doc, binary) => {
      doc.extensionsUsed = doc.extensionsRequired = [extension];
      doc.buffers.push({ byteLength: 6 });
      doc.bufferViews.push({
        buffer: 1, byteLength: 6,
        extensions: { [extension]: { buffer: 0, byteOffset: binary.length, byteLength: 4, byteStride: 2, count: 3, mode: "TRIANGLES" } },
      });
      doc.accessors.push({ bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" });
      doc.meshes[0].primitives[0].indices = 1;
      return Buffer.concat([binary, Buffer.alloc(4)]);
    });
    expect(inspectGlbBuffer(glb)).toMatchObject({ selfContained: true, geometryVerified: false, triangleCount: 1 });
    expect(assessGlbRuntimeIntake(glb).issues).toContain("unverified-compressed-geometry");
    const badOffset = editGlb(glb, (doc) => { doc.bufferViews[1].extensions[extension].byteOffset = 999; });
    expect(() => inspectGlbBuffer(badOffset)).toThrow(/exceeds the referenced buffer/);
  });

  it("does not verify skinning through compressed sparse weight data", () => {
    const bytes = editGlb(buildMinimalValidGlb(), (doc, bin) => {
      const offset = bin.length;
      const skinData = Buffer.alloc(68);
      skinData.set([0, 1, 2], 12);
      for (let i = 0; i < 3; i++) skinData.writeFloatLE(1, 16 + i * 16);
      doc.extensionsUsed = ["EXT_meshopt_compression"];
      doc.nodes[0].skin = 0;
      doc.nodes.push({ name: "Hips" });
      doc.scenes[0].nodes.push(1);
      doc.skins = [{ joints: [1] }];
      doc.bufferViews.push(
        { buffer: 0, byteOffset: offset, byteLength: 12 },
        { buffer: 0, byteOffset: offset + 12, byteLength: 3 },
        { buffer: 0, byteOffset: offset + 16, byteLength: 48, extensions: {
          EXT_meshopt_compression: { buffer: 0, byteOffset: offset + 64, byteLength: 4, byteStride: 16, count: 3, mode: "ATTRIBUTES" },
        } },
      );
      doc.accessors.push(
        { bufferView: 1, componentType: 5121, count: 3, type: "VEC4" },
        { componentType: 5126, count: 3, type: "VEC4", sparse: {
          count: 3, indices: { bufferView: 2, componentType: 5121 }, values: { bufferView: 3 },
        } },
      );
      Object.assign(doc.meshes[0].primitives[0].attributes, { JOINTS_0: 1, WEIGHTS_0: 2 });
      return Buffer.concat([bin, skinData]);
    });
    expect(inspectGlbBuffer(bytes)).toMatchObject({ geometryVerified: false, hasSkinningAttributes: false, bounds: null });
    const uncompressed = editGlb(bytes, doc => {
      delete doc.extensionsUsed;
      delete doc.bufferViews[3].extensions;
    });
    expect(inspectGlbBuffer(uncompressed)).toMatchObject({ geometryVerified: true, hasSkinningAttributes: true, heightMeters: 1 });
  });

  it("marks KHR_draco_mesh_compression GLBs as geometryVerified=false, avoids fake skinning, and flags runtime intake as source-only", () => {
    const draco = makeDracoPlaceholderGlb();
    const report = inspectGlbBuffer(draco);
    expect(report.valid).toBe(true);
    expect(report.geometryVerified).toBe(false);
    expect(report.extensionsUsed).toContain("KHR_draco_mesh_compression");
    expect(report.hasSkinningAttributes).toBe(false);
    expect(report.warnings.some((w) => /compressed geometry/i.test(w))).toBe(true);

    const intake = assessGlbRuntimeIntake(draco, { inspection: report, budgetTier: "hero" });
    expect(intake.status).toBe("source-only");
    expect(intake.issues).toContain("unverified-compressed-geometry");
    expect(intake.budget.triangles).toBe(ACTOR_ROLE_BUDGETS.hero.maxTriangles);
    expect(intake.budget.bytes).toBe(ACTOR_ROLE_BUDGETS.hero.maxBytes);
  });

  it("forbids mutating or outputting back into immutable art-source/ masters", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-art-source-guard-"));
    try {
      const input = buildMinimalValidGlb();
      await mkdir(path.join(ws, "models", "ART-SOURCE"), { recursive: true });
      await writeFile(path.join(ws, "models", "ART-SOURCE", "master.glb"), input);

      await expect(
        processActorGlbInWorkspace({
          workspaceDir: ws,
          inputRelPath: "models/ART-SOURCE/master.glb",
          role: "environment_prop",
        }),
      ).rejects.toThrow(/read-only masters/i);

      await expect(
        processActorGlbInWorkspace({
          workspaceDir: ws,
          inputRelPath: "models/ART-SOURCE/master.glb",
          outputRelPath: "art-source/derived.glb",
          role: "environment_prop",
        }),
      ).rejects.toThrow(/outside art-source/i);
      await writeFile(path.join(ws, "runtime.glb"), input);
      for (const request of [
        { outputRelPath: "assets/ART-SOURCE/derived.glb" },
        { contractRelPath: "models/ART-SOURCE/master.actor.json" },
      ]) {
        await expect(processActorGlbInWorkspace({
          workspaceDir: ws, inputRelPath: "runtime.glb", role: "environment_prop", ...request,
        })).rejects.toThrow(/outside art-source/i);
      }
      expect(await readdir(path.join(ws, "models", "ART-SOURCE"))).toEqual(["master.glb"]);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("reads extension texture slots and local data URIs, including optional WebP fallback", () => {
    const png = encodePngRgba({ width: 1, height: 1, rgba: Buffer.from([160, 128, 64, 255]) });
    const webp = "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAdQwIIWqP+BiOh/AAA=";
    const bytes = editGlb(buildMinimalValidGlb(), (doc) => {
      doc.extensionsUsed = ["EXT_texture_webp", "KHR_materials_sheen", "KHR_materials_transmission",
        "KHR_materials_specular", "KHR_materials_pbrSpecularGlossiness"];
      doc.images = [{ uri: "data:image/png;base64," + png.toString("base64") }, { uri: "data:image/webp;base64," + webp }];
      doc.textures = [{ source: 0, extensions: { EXT_texture_webp: { source: 1 } } }];
      doc.materials = [{
        extensions: {
          KHR_materials_pbrSpecularGlossiness: { diffuseTexture: { index: 0 }, specularGlossinessTexture: { index: 0 } },
          KHR_materials_sheen: { sheenColorTexture: { index: 0 }, sheenRoughnessTexture: { index: 0 } },
          KHR_materials_transmission: { transmissionTexture: { index: 0 } },
          KHR_materials_specular: { specularTexture: { index: 0 }, specularColorTexture: { index: 0 } },
        },
      }];
    });
    const { images, slots, canEncodeWebp } = inspectGlbTextures(bytes);
    expect(images.map(img => img.mimeType)).toEqual(["image/png", "image/webp"]);
    expect(canEncodeWebp).toBe(false);
    expect(Object.fromEntries(slots.map(slot => [slot.slot, slot.usage]))).toEqual({
      diffuseTexture: "color", specularGlossinessTexture: "data",
      sheenColorTexture: "color", sheenRoughnessTexture: "data", transmissionTexture: "data",
      specularTexture: "data", specularColorTexture: "color",
    });
    expect(slots.every(slot => slot.imageIndex === 1)).toBe(true);
    expect(() => inspectGlbTextureSlots(editGlb(bytes, doc => {
      delete doc.textures[0].extensions.EXT_texture_webp.source;
    }))).toThrow(/missing source image/);
    expect(() => inspectGlbTextureSlots(editGlb(bytes, doc => {
      delete doc.textures[0].source;
    }))).toThrow(/invalid EXT_texture_webp/);
    expect(() => inspectGlbTextureSlots(editGlb(bytes, doc => {
      doc.images[1].uri = doc.images[0].uri;
    }))).toThrow(/invalid EXT_texture_webp/);
  });

  it("normalizes WebP textures via zero-Blender wasm-normalized when Blender is unavailable, and never rewrites input in place", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-webp-unavailable-"));
    const discovery = vi.spyOn(blenderTools, "discoverBlenderCli").mockResolvedValue({
      found: false, compatible: false, version: null, binaryPath: null, realPath: null, source: "none", diagnostic: null,
    });
    try {
      const input = editGlb(makeMultiMapPbrGlb(), doc => {
        delete doc.materials;
        delete doc.meshes[0].primitives[0].material;
      });
      await writeFile(path.join(ws, "actor.glb"), input);
      const opts = { workspaceDir: ws, inputRelPath: "actor.glb", role: "environment_prop" as const, textureEncoding: "webp" as const };
      await expect(processActorGlbInWorkspace({ ...opts, outputRelPath: "actor.glb" })).rejects.toThrow(/separate output path/);
      await expect(processActorGlbInWorkspace({
        ...opts, textureEncoding: "preserve", budgetTier: "hero", targetHeightMeters: 2,
      })).rejects.toThrow(/separate output path/);
      const res = await processActorGlbInWorkspace({ ...opts, outputRelPath: "runtime.glb" });
      expect(res.mode).toBe("wasm-normalized");
      expect(res.blenderVersion).toBeNull();
      expect(res.inspection.extensionsUsed).toContain("EXT_texture_webp");
      expect(await readFile(path.join(ws, "actor.glb"))).toEqual(input);
    } finally {
      discovery.mockRestore();
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("converts legacy diffuse/specular-glossiness slots or rejects them on Blender 4.0 before publication", async ({ skip }) => {
    const blender = await blenderTools.discoverBlenderCli();
    if (!blender.compatible) { skip(); return; }
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-glb-specgloss-"));
    try {
      const bytes = editGlb(makeMultiMapPbrGlb(), doc => {
        doc.extensionsUsed = ["KHR_materials_pbrSpecularGlossiness"];
        doc.materials = [{ name: "legacy_brdf", extensions: {
          KHR_materials_pbrSpecularGlossiness: { diffuseTexture: { index: 0 }, specularGlossinessTexture: { index: 2 } },
        } }];
      });
      await writeFile(path.join(ws, "actor.glb"), bytes);
      const request = { workspaceDir: ws, inputRelPath: "actor.glb", outputRelPath: "out.glb", role: "environment_prop",
        textureEncoding: "webp", useBlender: true } as const;
      if (blender.version?.startsWith("4.0.")) {
        await expect(processActorGlbInWorkspace(request)).rejects.toThrow(/Blender 4\.1\+ is required.*pbrSpecularGlossiness/);
        expect(await readdir(ws)).toEqual(["actor.glb"]);
        return;
      }
      const result = await processActorGlbInWorkspace(request);
      expect(result.inspection.extensionsUsed).not.toContain("KHR_materials_pbrSpecularGlossiness");
      const slots = inspectGlbTextureSlots(await readFile(path.join(ws, "out.glb")));
      expect(slots.map(s => s.slot)).toEqual(expect.arrayContaining([
        "baseColorTexture", "specularColorTexture", "metallicRoughnessTexture",
      ]));
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  }, 45_000);

  it("rejects a lost material texture slot even when total slot count stays constant", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-glb-material-slots-"));
    try {
      const bytes = editGlb(makeMultiMapPbrGlb(), (doc) => {
        doc.materials.push({ name: "Receiver" });
      });
      await writeFile(path.join(ws, "actor.glb"), bytes);
      const shifted = editGlb(bytes, doc => {
        doc.materials[1].normalTexture = doc.materials[0].normalTexture;
        delete doc.materials[0].normalTexture;
      });
      const replacement = path.join(ws, "converter-output.glb");
      await writeFile(replacement, shifted);
      const copy = "require('node:fs').copyFileSync(process.argv[1], process.argv[process.argv.indexOf('--') + 2])";
      await expect(processActorGlbInWorkspace({
        workspaceDir: ws, inputRelPath: "actor.glb", outputRelPath: "out.glb",
        role: "environment_prop", textureEncoding: "webp",
        spawnSpec: { command: process.execPath, args: ["-e", copy, replacement] },
      })).rejects.toThrow(/lost an embedded texture slot.*normalTexture/);
      expect(await readdir(ws)).toEqual(["actor.glb", "converter-output.glb"]);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("combines tier limits with explicit runtime caps and independent profile checks", () => {
    const bytes = editGlb(buildMinimalValidGlb({ triangles: 101 }), doc => {
      const png = encodePngRgba({ width: 2049, height: 1, rgba: Buffer.alloc(2049 * 4, 255) });
      doc.images = [{ uri: "data:image/png;base64," + png.toString("base64") }];
    });
    const result = assessGlbRuntimeIntake(bytes, {
      profile: "articulated-vehicle", budgetTier: "hero", maxTriangles: 100, maxBytes: 1,
    });
    expect(result.budget).toEqual({ triangles: 100, bytes: 1, maxTextureDimension: 2048 });
    expect(result.issues).toEqual(["triangle-budget", "byte-budget", "texture-dimension-budget", "missing-independent-wheels"]);
    expect(() => assessGlbRuntimeIntake(bytes, { budgetTier: "" as "hero" })).toThrow(/budgetTier/);
    expect(() => assessGlbRuntimeIntake(bytes, { maxBytes: NaN })).toThrow(/positive integer/);
  });

  it("enforces the tier byte budget before publication and preserves morph targets under a default triangle cap", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-tier-budget-"));
    try {
      const opts = { workspaceDir: ws, inputRelPath: "actor.glb", outputRelPath: "runtime.glb",
        role: "environment_prop" as const, budgetTier: "environment_prop" as const };
      const inputFile = path.join(ws, opts.inputRelPath);
      const envMaxBytes = ACTOR_ROLE_BUDGETS.environment_prop.maxBytes;
      const baseWebp = await sharp({
        create: { width: 4, height: 4, channels: 4, background: { r: 120, g: 140, b: 160, alpha: 1 } },
      })
        .webp({ quality: 80 })
        .toBuffer();
      const evenBase = baseWebp.length % 2 === 1 ? Buffer.concat([baseWebp, Buffer.alloc(1)]) : baseWebp;
      const junkLen = Math.max(0, envMaxBytes + 4096 - evenBase.length - 8);
      const evenJunkLen = junkLen + (junkLen & 1);
      const junkHeader = Buffer.alloc(8);
      junkHeader.write("JUNK", 0, "ascii");
      junkHeader.writeUInt32LE(evenJunkLen, 4);
      const oversizedWebp = Buffer.concat([evenBase, junkHeader, Buffer.alloc(evenJunkLen)]);
      oversizedWebp.writeUInt32LE(oversizedWebp.length - 8, 4);
      const oversizedGlb = editGlb(buildMinimalValidGlb(), (doc, bin) => {
        const alignPad = (4 - (bin.length % 4)) % 4;
        const webpOffset = bin.length + alignPad;
        doc.extensionsUsed = ["EXT_texture_webp"];
        doc.extensionsRequired = ["EXT_texture_webp"];
        doc.bufferViews.push({ buffer: 0, byteOffset: webpOffset, byteLength: oversizedWebp.length });
        doc.images = [{ mimeType: "image/webp", bufferView: doc.bufferViews.length - 1 }];
        doc.textures = [{ extensions: { EXT_texture_webp: { source: 0 } } }];
        doc.materials = [{ name: "OversizedEnvMat", pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }];
        doc.meshes[0].primitives[0].material = 0;
        return Buffer.concat([bin, Buffer.alloc(alignPad), oversizedWebp]);
      });
      await writeFile(inputFile, oversizedGlb);
      await expect(processActorGlbInWorkspace(opts)).rejects.toThrow(/file byte budget/);
      expect(await readdir(ws)).toEqual(["actor.glb"]);
      const relaxed = await processActorGlbInWorkspace({ ...opts, preserveOriginalGeometry: true });
      expect(relaxed.inspection.fileBytes).toBeGreaterThan(envMaxBytes);

      const morph = editGlb(buildMinimalValidGlb({ triangles: 50_001 }), doc => {
        doc.meshes[0].primitives[0].targets = [{ POSITION: 0 }];
      });
      await writeFile(inputFile, morph);
      const result = await processActorGlbInWorkspace(opts);
      expect(result.inspection.triangleCount).toBe(50_001);
      expect(result.warnings.join(" ")).toContain("Preserved skinned or morph-target geometry");
      await expect(processActorGlbInWorkspace({ ...opts, maxTriangles: 10_000 })).rejects.toThrow(/morph-target geometry/);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("repacks deterministic unassigned textures and duplicate definitions without changing sparse geometry", async ({ skip }) => {
    if (!(await blenderTools.discoverBlenderCli()).compatible) { skip(); return; }
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-webp-unassigned-"));
    try {
      const bytes = editGlb(makeMultiMapPbrGlb(), (doc, bin) => {
        const primitive = doc.meshes[0].primitives[0];
        delete primitive.material;
        delete doc.materials;
        doc.textures.push({ ...doc.textures[0] });
        const extraView = doc.bufferViews.length;
        doc.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: 1 });
        doc.bufferViews.push({ buffer: 0, byteOffset: bin.length + 4, byteLength: 12 });
        doc.accessors[0].sparse = {
          count: 1, indices: { bufferView: extraView, componentType: 5121 }, values: { bufferView: extraView + 1 },
        };
        const data = Buffer.alloc(16);
        data[0] = 2;
        data.writeFloatLE(1, 8);
        return Buffer.concat([bin, data]);
      });
      await writeFile(path.join(ws, "actor.glb"), bytes);
      const opts = { workspaceDir: ws, inputRelPath: "actor.glb", role: "environment_prop" as const, textureEncoding: "webp" as const, useBlender: true, draco: false };
      await processActorGlbInWorkspace({ ...opts, outputRelPath: "derived.glb" });
      await processActorGlbInWorkspace({ ...opts, outputRelPath: "repeat.glb" });
      const output = await readFile(path.join(ws, "derived.glb"));
      expect(await readFile(path.join(ws, "repeat.glb"))).toEqual(output);
      expect(await readFile(path.join(ws, "actor.glb"))).toEqual(bytes);
      const { doc } = readGlbDocument(output);
      expect(doc.materials).toBeUndefined();
      expect(doc.textures).toHaveLength(4);
      const textures = doc.textures as Array<Record<string, unknown>>;
      expect(textures[0]).toEqual(textures[3]);
      expect(textures[0]).toMatchObject({ extensions: { EXT_texture_webp: { source: 0 } } });
      expect(textures[0]).not.toHaveProperty("source");
      expect(viewBytes(output, 5)).toEqual(viewBytes(bytes, 5));
      expect(viewBytes(output, 6)).toEqual(viewBytes(bytes, 6));
      expect((doc.bufferViews as Array<{ byteOffset: number }>).every(v => (v.byteOffset ?? 0) % 4 === 0)).toBe(true);

      // Force the full Blender round trip, which usually drops all unassigned images.
      await processActorGlbInWorkspace({ ...opts, targetHeightMeters: 2, outputRelPath: "normalized.glb" });
      const normalized = readGlbDocument(await readFile(path.join(ws, "normalized.glb")));
      expect(normalized.doc.textures).toHaveLength(4);
      expect(normalized.doc.images).toHaveLength(3);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  }, 45_000);

  it("keeps packed data RGB under fully transparent pixels and preserves optional fallback textures", async ({ skip }) => {
    if (!(await blenderTools.discoverBlenderCli()).compatible) { skip(); return; }
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-webp-packed-alpha-"));
    try {
      const rgba = Buffer.alloc(32 * 32 * 4);
      for (let i = 0; i < rgba.length; i += 4) rgba.set([127, 31, 63, 0], i);
      const png = encodePngRgba({ width: 32, height: 32, rgba });
      const bytes = editGlb(makeMultiMapPbrGlb(), doc => {
        doc.images[2] = { uri: "data:image/png;base64," + png.toString("base64") };
        doc.images.push({ uri: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAdQwIIWqP+BiOh/AAA=" });
        doc.textures[0].extensions = { EXT_texture_webp: { source: 3 } };
        doc.extensionsUsed = ["EXT_texture_webp"];
      });
      await writeFile(path.join(ws, "actor.glb"), bytes);
      await processActorGlbInWorkspace({
        workspaceDir: ws, inputRelPath: "actor.glb", outputRelPath: "out.glb", role: "environment_prop", textureEncoding: "webp", useBlender: true, draco: false,
      });
      const { doc } = readGlbDocument(await readFile(path.join(ws, "out.glb")));
      expect((doc.textures as unknown[])[0]).toEqual({ source: 0, extensions: { EXT_texture_webp: { source: 3 } } });
      expect((doc.textures as unknown[])[2]).toEqual({ source: 2 });
      expect((doc.images as unknown[])[2]).toEqual({ uri: "data:image/png;base64," + png.toString("base64") });
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  }, 45_000);

  it("derives from art-source/ with purpose-aware EXT_texture_webp (Color lossy VP8, Normal/ORM lossless VP8L), normal renormalization, and _SMOOTH_NORMAL", async ({ skip }) => {
    const blender = await blenderTools.discoverBlenderCli();
    if (!blender.compatible || !blender.binaryPath) { skip(); return; }
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-phase1-webp-"));
    try {
      await mkdir(path.join(ws, "art-source"), { recursive: true });
      const rawGlb = makeMultiMapPbrGlb();
      await writeFile(path.join(ws, "art-source", "prop-master.glb"), rawGlb);

      const res = await processActorGlbInWorkspace({
        workspaceDir: ws,
        inputRelPath: "art-source/prop-master.glb",
        outputRelPath: "assets/models/prop-runtime.glb",
        role: "environment_prop",
        styleMode: "stylized-cel",
        maxTextureDimension: 256,
        useBlender: true,
        draco: false,
      });

      expect(res.mode).toBe("blender-normalized");
      expect(await readFile(path.join(ws, "art-source", "prop-master.glb"))).toEqual(rawGlb);

      const outBytes = await readFile(path.join(ws, "assets", "models", "prop-runtime.glb"));
      expect(outBytes.byteLength).toBeLessThan(rawGlb.byteLength);
      expect(res.inspection.extensionsUsed).toContain("EXT_texture_webp");
      expect(res.inspection.extensionsRequired).toContain("EXT_texture_webp");
      expect(res.inspection.geometryVerified).toBe(true);
      expect(inspectGlbSmoothNormals(outBytes)).toBe(true);

      const slots = inspectGlbTextureSlots(outBytes);
      const colorSlot = slots.find((s) => s.slot === "baseColorTexture");
      const normalSlot = slots.find((s) => s.slot === "normalTexture");
      const ormSlot = slots.find((s) => s.slot === "metallicRoughnessTexture");
      expect(colorSlot).toBeDefined();
      expect(normalSlot).toBeDefined();
      expect(ormSlot).toBeDefined();
      for (const s of [colorSlot!, normalSlot!, ormSlot!]) {
        expect(s.width).toBe(256);
        expect(s.height).toBe(256);
        expect(s.mimeType).toBe("image/webp");
      }

      // Inspect raw WebP chunks inside BIN: Color uses lossy VP8, Normal & ORM use true lossless VP8L!
      const jsonLen = outBytes.readUInt32LE(12);
      const doc = JSON.parse(outBytes.subarray(20, 20 + jsonLen).toString("utf8")) as any;
      const binStart = 28 + jsonLen;
      const sliceFor = (imgIndex: number) => {
        const bv = doc.bufferViews[doc.images[imgIndex].bufferView];
        return outBytes.subarray(binStart + (bv.byteOffset ?? 0), binStart + (bv.byteOffset ?? 0) + bv.byteLength);
      };
      expect(sliceFor(colorSlot!.imageIndex).includes(Buffer.from("VP8 "))).toBe(true);
      expect(sliceFor(normalSlot!.imageIndex).includes(Buffer.from("VP8L"))).toBe(true);
      expect(sliceFor(ormSlot!.imageIndex).includes(Buffer.from("VP8L"))).toBe(true);

      const normalFile = path.join(ws, "normal.webp");
      await writeFile(normalFile, sliceFor(normalSlot!.imageIndex));
      const sample = [
        "import bpy, numpy as np, sys",
        "img = bpy.data.images.load(sys.argv[-1]); img.colorspace_settings.name = 'Non-Color'",
        "pixels = np.empty(len(img.pixels), dtype=np.float32); img.pixels.foreach_get(pixels)",
        "error = np.max(np.abs(np.linalg.norm(pixels.reshape(-1,4)[:,:3] * 2 - 1, axis=1) - 1))",
        "print('NORMAL_LENGTH_ERROR', error)",
      ].join("\n");
      const { stdout } = await promisify(execFile)(blender.binaryPath,
        ["--background", "--factory-startup", "--python-expr", sample, "--", normalFile]);
      const error = stdout.match(/NORMAL_LENGTH_ERROR ([0-9.eE+-]+)/);
      expect(Number(error?.[1])).toBeLessThan(0.01);

      const intake = assessGlbRuntimeIntake(outBytes, { budgetTier: "environment_prop" });
      expect(intake.status).toBe("eligible-for-scene-review");
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  }, 45_000);

  it("evaluates pivotGrounded using a height-relative threshold instead of a flat 0.12m absolute threshold (P1-5)", () => {
    const makeBoxAtY = (minY: number, maxY: number, width = 0.1, depth = 0.08): Buffer => {
      const hx = width * 0.5;
      const hz = depth * 0.5;
      const pos = new Float32Array([
        -hx, minY, -hz, hx, minY, -hz, hx, maxY, -hz, -hx, maxY, -hz,
        -hx, minY, hz, hx, minY, hz, hx, maxY, hz, -hx, maxY, hz,
      ]);
      const idx = new Uint16Array([
        0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7,
        0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6,
        0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
      ]);
      const posBuf = Buffer.from(pos.buffer);
      const idxBuf = Buffer.from(idx.buffer);
      const pad = Buffer.alloc((-idxBuf.length) % 4);
      const bin = Buffer.concat([posBuf, idxBuf, pad]);
      const doc = {
        asset: { version: "2.0" },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ name: "Actor", mesh: 0 }],
        meshes: [{ name: "Actor", primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: posBuf.length, target: 34962 },
          { buffer: 0, byteOffset: posBuf.length, byteLength: idxBuf.length, target: 34963 },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 8, type: "VEC3", min: [-hx, minY, -hz], max: [hx, maxY, hz] },
          { bufferView: 1, componentType: 5123, count: 36, type: "SCALAR" },
        ],
        buffers: [{ byteLength: bin.length }],
      };
      return packGlb(doc, bin);
    };

    // Raw Voxa 3D scale: 0.15m tall, centered at origin (min.y = -0.0751, 50% buried underground!) -> MUST be false!
    const rawVoxa = inspectGlbBuffer(makeBoxAtY(-0.0751, 0.0746, 0.1057, 0.0782));
    expect(rawVoxa.heightMeters).toBeCloseTo(0.1497, 3);
    expect(rawVoxa.pivotGrounded).toBe(false);

    // Small 0.15m asset with 2% penetration is still grounded.
    const smallGrounded = inspectGlbBuffer(makeBoxAtY(-0.003, 0.147));
    expect(smallGrounded.pivotGrounded).toBe(true);
    expect(inspectGlbBuffer(makeBoxAtY(0.004, 0.014)).pivotGrounded).toBe(false);

    // Standard 2.0m character with -0.02m heel sink (within 2.0 * 0.03 = 0.06m) -> true.
    const standardGrounded = inspectGlbBuffer(makeBoxAtY(-0.02, 1.98, 0.8, 0.5));
    expect(standardGrounded.pivotGrounded).toBe(true);

    // Tall 5.0m boss sunk 0.10m (exceeds 0.08m cap) -> false.
    const tallSunk = inspectGlbBuffer(makeBoxAtY(-0.10, 4.90, 2.0, 1.5));
    expect(tallSunk.pivotGrounded).toBe(false);

    // Surfaces asset.extras.pressmake.autoRigWarning into report.autoRigWarning and report.warnings.
    const warnedGlb = editGlb(makeBoxAtY(0, 2.35, 1.2, 0.8), (doc) => {
      doc.asset = {
        version: "2.0",
        extras: {
          pressmake: {
            autoRigWarning: "Fused long weapon detected; prefer rigid-body secondary motion.",
          },
        },
      };
    });
    const warnedReport = inspectGlbBuffer(warnedGlb);
    expect(warnedReport.pivotGrounded).toBe(true);
    expect(warnedReport.autoRigWarning).toContain("Fused long weapon detected");
    expect(warnedReport.warnings).toContain(warnedReport.autoRigWarning);
  });
});
