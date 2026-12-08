import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConfiguredGltfLoader } from "./actor-loader.js";
import { InlineDracoLoader, loadInlineDracoModule } from "./draco-decoder.js";
import * as runtimeDracoWasm from "./draco-wasm.js";
import * as protocolDracoLimits from "../../protocol/src/draco-limits.js";

interface DracoEncoderMesh {
  num_faces(): number;
  num_points(): number;
}

interface DracoEncoderPointCloud {
  num_points(): number;
}

interface DracoInt8ArrayLike {
  GetValue(index: number): number;
}

interface DracoEncoderInstance {
  SetAttributeQuantization(attributeType: number, bits: number): void;
  EncodeMeshToDracoBuffer(mesh: DracoEncoderMesh, outBuffer: DracoInt8ArrayLike): number;
  EncodePointCloudToDracoBuffer(
    pc: DracoEncoderPointCloud,
    deduplicateValues: boolean,
    outBuffer: DracoInt8ArrayLike,
  ): number;
}

interface DracoMeshBuilderInstance {
  AddFacesToMesh(mesh: DracoEncoderMesh, numFaces: number, faces: Uint32Array): boolean;
  AddFloatAttribute(
    mesh: DracoEncoderMesh,
    attributeType: number,
    numVertices: number,
    numComponents: number,
    values: Float32Array,
  ): number;
  AddUInt16Attribute(
    mesh: DracoEncoderMesh,
    attributeType: number,
    numVertices: number,
    numComponents: number,
    values: Uint16Array,
  ): number;
}

interface DracoPointCloudBuilderInstance {
  AddFloatAttribute(
    pc: DracoEncoderPointCloud,
    attributeType: number,
    numPoints: number,
    numComponents: number,
    values: Float32Array,
  ): number;
}

interface DracoEncoderModuleLike {
  readonly POSITION: number;
  readonly NORMAL: number;
  readonly COLOR: number;
  readonly TEX_COORD: number;
  readonly GENERIC: number;
  readonly Encoder: new () => DracoEncoderInstance;
  readonly MeshBuilder: new () => DracoMeshBuilderInstance;
  readonly PointCloudBuilder: new () => DracoPointCloudBuilderInstance;
  readonly Mesh: new () => DracoEncoderMesh;
  readonly PointCloud: new () => DracoEncoderPointCloud;
  readonly DracoInt8Array: new () => DracoInt8ArrayLike;
  destroy(obj: unknown): void;
}

let cachedEncoderPromise: Promise<{ encoderModule: DracoEncoderModuleLike }> | null = null;

function loadDracoEncoder(): Promise<DracoEncoderModuleLike> {
  if (!cachedEncoderPromise) {
    cachedEncoderPromise = new Promise<{ encoderModule: DracoEncoderModuleLike }>((resolve, reject) => {
      try {
        const req = createRequire(import.meta.url);
        const encPath = req.resolve("three/examples/jsm/libs/draco/gltf/draco_encoder.js");
        const src = readFileSync(encPath, "utf8");
        const modBox = { exports: {} as unknown };
        const fn = vm.runInThisContext(
          `(function(module, exports) {\n${src}\nreturn module.exports;\n})`,
          { filename: encPath },
        ) as (m: { exports: unknown }, e: unknown) => (opts: {
          onModuleLoaded: (mod: DracoEncoderModuleLike) => void;
        }) => void;
        const DracoEncoderModule = fn(modBox, modBox.exports);
        DracoEncoderModule({
          onModuleLoaded(encoderModule) {
            delete (encoderModule as unknown as { then?: unknown }).then;
            resolve({ encoderModule });
          },
        });
      } catch (err) {
        reject(err);
      }
    });
  }
  return cachedEncoderPromise.then(({ encoderModule }) => encoderModule);
}

function pad4(buf: Buffer, fillByte: number): Buffer {
  const rem = buf.length % 4;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(4 - rem, fillByte)]);
}

function extractDracoBytes(arr: DracoInt8ArrayLike, byteLength: number): Buffer {
  const out = Buffer.alloc(byteLength);
  for (let i = 0; i < byteLength; i++) {
    out[i] = arr.GetValue(i) & 0xff;
  }
  return out;
}

async function buildRichDracoGlb(): Promise<{
  glbBytes: Uint8Array;
  dracoBuffer: Buffer;
  expectedPositions: Float32Array;
  expectedNormals: Float32Array;
  expectedUvs: Float32Array;
}> {
  const enc = await loadDracoEncoder();
  const builder = new enc.MeshBuilder();
  const mesh = new enc.Mesh();
  const encoder = new enc.Encoder();
  const outBuf = new enc.DracoInt8Array();

  // Two-triangle quad in XY plane (4 vertices, 2 faces)
  const positions = new Float32Array([
    -1.0, 0.0, 0.5,
    1.5, 0.0, 0.5,
    1.5, 2.0, -0.25,
    -1.0, 2.0, -0.25,
  ]);
  const normals = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ]);
  const uvs = new Float32Array([
    0.0, 0.0,
    1.0, 0.0,
    1.0, 1.0,
    0.0, 1.0,
  ]);
  const colors = new Float32Array([
    1.0, 0.2, 0.1, 1.0,
    0.2, 1.0, 0.3, 1.0,
    0.1, 0.4, 1.0, 1.0,
    0.9, 0.9, 0.2, 1.0,
  ]);
  const tangents = new Float32Array([
    1, 0, 0, 1,
    1, 0, 0, 1,
    1, 0, 0, 1,
    1, 0, 0, 1,
  ]);
  const joints = new Uint16Array([
    0, 1, 0, 0,
    1, 0, 0, 0,
    1, 2, 0, 0,
    2, 0, 0, 0,
  ]);
  const weights = new Float32Array([
    0.75, 0.25, 0, 0,
    1.0, 0.0, 0, 0,
    0.5, 0.5, 0, 0,
    1.0, 0.0, 0, 0,
  ]);
  const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);

  let dracoBuffer: Buffer;
  let posId: number;
  let normId: number;
  let uvId: number;
  let colorId: number;
  let tangentId: number;
  let jointsId: number;
  let weightsId: number;

  try {
    builder.AddFacesToMesh(mesh, 2, indices);
    posId = builder.AddFloatAttribute(mesh, enc.POSITION, 4, 3, positions);
    normId = builder.AddFloatAttribute(mesh, enc.NORMAL, 4, 3, normals);
    uvId = builder.AddFloatAttribute(mesh, enc.TEX_COORD, 4, 2, uvs);
    colorId = builder.AddFloatAttribute(mesh, enc.COLOR, 4, 4, colors);
    tangentId = builder.AddFloatAttribute(mesh, enc.GENERIC, 4, 4, tangents);
    jointsId = builder.AddUInt16Attribute(mesh, enc.GENERIC, 4, 4, joints);
    weightsId = builder.AddFloatAttribute(mesh, enc.GENERIC, 4, 4, weights);

    encoder.SetAttributeQuantization(enc.POSITION, 14);
    encoder.SetAttributeQuantization(enc.NORMAL, 10);
    encoder.SetAttributeQuantization(enc.TEX_COORD, 12);

    const encodedLen = encoder.EncodeMeshToDracoBuffer(mesh, outBuf);
    if (encodedLen <= 0) throw new Error("Failed to encode Draco test mesh");
    dracoBuffer = extractDracoBytes(outBuf, encodedLen);
  } finally {
    enc.destroy(outBuf);
    enc.destroy(encoder);
    enc.destroy(mesh);
    enc.destroy(builder);
  }

  const binChunk = pad4(dracoBuffer, 0);
  const gltf = {
    asset: { version: "2.0", generator: "pressmake-draco-test" },
    extensionsUsed: ["KHR_draco_mesh_compression"],
    extensionsRequired: ["KHR_draco_mesh_compression"],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: "DracoHeroMesh", mesh: 0 }],
    meshes: [
      {
        name: "DracoQuad",
        primitives: [
          {
            attributes: {
              POSITION: 0,
              NORMAL: 1,
              TEXCOORD_0: 2,
              COLOR_0: 3,
              TANGENT: 4,
              JOINTS_0: 5,
              WEIGHTS_0: 6,
            },
            indices: 7,
            mode: 4,
            extensions: {
              KHR_draco_mesh_compression: {
                bufferView: 0,
                attributes: {
                  POSITION: posId,
                  NORMAL: normId,
                  TEXCOORD_0: uvId,
                  COLOR_0: colorId,
                  TANGENT: tangentId,
                  JOINTS_0: jointsId,
                  WEIGHTS_0: weightsId,
                },
              },
            },
          },
        ],
      },
    ],
    buffers: [{ byteLength: binChunk.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: dracoBuffer.length }],
    accessors: [
      { componentType: 5126, count: 4, type: "VEC3", min: [-1.0, 0.0, -0.25], max: [1.5, 2.0, 0.5] },
      { componentType: 5126, count: 4, type: "VEC3" },
      { componentType: 5126, count: 4, type: "VEC2" },
      { componentType: 5126, count: 4, type: "VEC4" },
      { componentType: 5126, count: 4, type: "VEC4" },
      { componentType: 5123, count: 4, type: "VEC4" },
      { componentType: 5126, count: 4, type: "VEC4" },
      { componentType: 5123, count: 6, type: "SCALAR" },
    ],
  };

  const jsonChunk = pad4(Buffer.from(JSON.stringify(gltf), "utf8"), 0x20);
  const totalLen = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const glb = Buffer.alloc(totalLen);
  glb.writeUInt32LE(0x46546c67, 0);
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(totalLen, 8);
  glb.writeUInt32LE(jsonChunk.length, 12);
  glb.writeUInt32LE(0x4e4f534a, 16);
  jsonChunk.copy(glb, 20);
  const binStart = 20 + jsonChunk.length;
  glb.writeUInt32LE(binChunk.length, binStart);
  glb.writeUInt32LE(0x004e4942, binStart + 4);
  binChunk.copy(glb, binStart + 8);

  return {
    glbBytes: new Uint8Array(glb.buffer, glb.byteOffset, glb.byteLength),
    dracoBuffer,
    expectedPositions: positions,
    expectedNormals: normals,
    expectedUvs: uvs,
  };
}

async function buildLarge32BitIndexDracoBuffer(vertexCount: number): Promise<Buffer> {
  const enc = await loadDracoEncoder();
  const builder = new enc.MeshBuilder();
  const mesh = new enc.Mesh();
  const encoder = new enc.Encoder();
  const outBuf = new enc.DracoInt8Array();
  try {
    const faceCount = Math.floor(vertexCount / 3);
    const usedVertices = faceCount * 3;
    const positions = new Float32Array(usedVertices * 3);
    const indices = new Uint32Array(usedVertices);
    for (let i = 0; i < usedVertices; i++) {
      positions[i * 3] = (i % 256) * 0.01;
      positions[i * 3 + 1] = Math.floor(i / 256) * 0.01;
      positions[i * 3 + 2] = 0;
      indices[i] = i;
    }
    builder.AddFacesToMesh(mesh, faceCount, indices);
    builder.AddFloatAttribute(mesh, enc.POSITION, usedVertices, 3, positions);
    encoder.SetAttributeQuantization(enc.POSITION, 11);
    const len = encoder.EncodeMeshToDracoBuffer(mesh, outBuf);
    if (len <= 0) throw new Error("Failed to encode large 32-bit Draco mesh");
    return extractDracoBytes(outBuf, len);
  } finally {
    enc.destroy(outBuf);
    enc.destroy(encoder);
    enc.destroy(mesh);
    enc.destroy(builder);
  }
}

async function buildStandaloneColoredDracoMesh(): Promise<Buffer> {
  const enc = await loadDracoEncoder();
  const builder = new enc.MeshBuilder();
  const mesh = new enc.Mesh();
  const encoder = new enc.Encoder();
  const outBuf = new enc.DracoInt8Array();
  try {
    const positions = new Float32Array([
      0, 0, 0,
      1, 0, 0,
      0, 1, 0,
    ]);
    const colors = new Float32Array([
      0.5, 0.5, 0.5,
      1.0, 0.0, 0.0,
      0.0, 1.0, 0.0,
    ]);
    const indices = new Uint32Array([0, 1, 2]);
    builder.AddFacesToMesh(mesh, 1, indices);
    builder.AddFloatAttribute(mesh, enc.POSITION, 3, 3, positions);
    builder.AddFloatAttribute(mesh, enc.COLOR, 3, 3, colors);
    const len = encoder.EncodeMeshToDracoBuffer(mesh, outBuf);
    if (len <= 0) throw new Error("Failed to encode colored Draco mesh");
    return extractDracoBytes(outBuf, len);
  } finally {
    enc.destroy(outBuf);
    enc.destroy(encoder);
    enc.destroy(mesh);
    enc.destroy(builder);
  }
}

async function buildDracoPointCloudBuffer(): Promise<Buffer> {
  const enc = await loadDracoEncoder();
  const builder = new enc.PointCloudBuilder();
  const pc = new enc.PointCloud();
  const encoder = new enc.Encoder();
  const outBuf = new enc.DracoInt8Array();
  try {
    const positions = new Float32Array([0, 0, 0, 1, 2, 3, -2, 4, 1]);
    builder.AddFloatAttribute(pc, enc.POSITION, 3, 3, positions);
    const len = encoder.EncodePointCloudToDracoBuffer(pc, false, outBuf);
    if (len <= 0) throw new Error("Failed to encode Draco point cloud");
    return extractDracoBytes(outBuf, len);
  } finally {
    enc.destroy(outBuf);
    enc.destroy(encoder);
    enc.destroy(pc);
    enc.destroy(builder);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("InlineDracoLoader (zero-Worker main-thread WASM decoder)", () => {
  it("decodes a real KHR_draco_mesh_compression GLB via GLTFLoader with ZERO Workers, ZERO blob URLs, and ZERO fetch()", async () => {
    const workerSpy = vi.fn(() => {
      throw new Error("Worker MUST NOT be constructed under worker-src 'none'");
    });
    const fetchSpy = vi.fn(() => {
      throw new Error("fetch() MUST NOT be called under connect-src 'none'");
    });
    const blobUrlSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      throw new Error("URL.createObjectURL MUST NOT be called by InlineDracoLoader");
    });
    vi.stubGlobal("Worker", workerSpy);
    vi.stubGlobal("fetch", fetchSpy);

    const fixture = await buildRichDracoGlb();
    const loader = createConfiguredGltfLoader();
    const exactAb = fixture.glbBytes.buffer.slice(
      fixture.glbBytes.byteOffset,
      fixture.glbBytes.byteOffset + fixture.glbBytes.byteLength,
    );
    const gltf = await loader.parseAsync(exactAb, "");

    expect(workerSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(blobUrlSpy).not.toHaveBeenCalled();

    let decodedMesh: THREE.Mesh | null = null;
    gltf.scene.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) decodedMesh = obj as THREE.Mesh;
    });
    expect(decodedMesh).not.toBeNull();

    const geom = decodedMesh!.geometry;
    expect(geom.index).not.toBeNull();
    expect(geom.index!.count).toBe(6);
    expect(geom.index!.array).toBeInstanceOf(Uint16Array);

    const posAttr = geom.getAttribute("position") as THREE.BufferAttribute;
    const normAttr = geom.getAttribute("normal") as THREE.BufferAttribute;
    const uvAttr = geom.getAttribute("uv") as THREE.BufferAttribute;
    const colorAttr = geom.getAttribute("color") as THREE.BufferAttribute;
    const tangentAttr = geom.getAttribute("tangent") as THREE.BufferAttribute;
    const skinIndexAttr = geom.getAttribute("skinIndex") as THREE.BufferAttribute;
    const skinWeightAttr = geom.getAttribute("skinWeight") as THREE.BufferAttribute;

    expect(posAttr.count).toBe(4);
    expect(posAttr.itemSize).toBe(3);
    expect(normAttr.count).toBe(4);
    expect(normAttr.itemSize).toBe(3);
    expect(uvAttr.count).toBe(4);
    expect(uvAttr.itemSize).toBe(2);
    expect(colorAttr.count).toBe(4);
    expect(colorAttr.itemSize).toBe(4);
    expect(tangentAttr.count).toBe(4);
    expect(tangentAttr.itemSize).toBe(4);
    expect(skinIndexAttr.count).toBe(4);
    expect(skinIndexAttr.itemSize).toBe(4);
    expect(skinIndexAttr.array).toBeInstanceOf(Uint16Array);
    expect(skinWeightAttr.count).toBe(4);
    expect(skinWeightAttr.itemSize).toBe(4);

    // Quantized positions, normals, and UVs decode accurately within quantization tolerance
    const box = new THREE.Box3().setFromObject(gltf.scene);
    expect(box.min.x).toBeCloseTo(-1.0, 2);
    expect(box.min.y).toBeCloseTo(0.0, 2);
    expect(box.min.z).toBeCloseTo(-0.25, 2);
    expect(box.max.x).toBeCloseTo(1.5, 2);
    expect(box.max.y).toBeCloseTo(2.0, 2);
    expect(box.max.z).toBeCloseTo(0.5, 2);

    // Every normal points along +Z
    for (let i = 0; i < normAttr.count; i++) {
      expect(normAttr.getX(i)).toBeCloseTo(0, 1);
      expect(normAttr.getY(i)).toBeCloseTo(0, 1);
      expect(normAttr.getZ(i)).toBeCloseTo(1, 1);
    }

    // UVs span [0, 1] x [0, 1]
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (let i = 0; i < uvAttr.count; i++) {
      minU = Math.min(minU, uvAttr.getX(i));
      maxU = Math.max(maxU, uvAttr.getX(i));
      minV = Math.min(minV, uvAttr.getY(i));
      maxV = Math.max(maxV, uvAttr.getY(i));
    }
    expect(minU).toBeCloseTo(0, 2);
    expect(maxU).toBeCloseTo(1, 2);
    expect(minV).toBeCloseTo(0, 2);
    expect(maxV).toBeCloseTo(1, 2);

    // Skin weights per vertex sum to 1.0
    for (let i = 0; i < skinWeightAttr.count; i++) {
      const sum =
        skinWeightAttr.getX(i) +
        skinWeightAttr.getY(i) +
        skinWeightAttr.getZ(i) +
        skinWeightAttr.getW(i);
      expect(sum).toBeCloseTo(1.0, 3);
    }

    geom.dispose();
  });

  it("uses Uint32Array indices for >65,535 vertices, parses standalone .drc with sRGB vertex colors, and rejects unsupported point clouds cleanly", async () => {
    const loader = new InlineDracoLoader();
    loader.preload();

    const largeBuf = await buildLarge32BitIndexDracoBuffer(66_000);
    const largeGeom = await loader.decodeGeometry(largeBuf);
    expect(largeGeom.index).not.toBeNull();
    expect(largeGeom.index!.array).toBeInstanceOf(Uint32Array);
    expect(largeGeom.index!.count).toBe(66_000);
    expect(largeGeom.getAttribute("position").count).toBe(66_000);
    largeGeom.dispose();

    const coloredMeshBuf = await buildStandaloneColoredDracoMesh();
    const parsedGeom = await new Promise<THREE.BufferGeometry>((resolve, reject) => {
      loader.parse(coloredMeshBuf, resolve, reject);
    });
    expect(parsedGeom.index).not.toBeNull();
    expect(parsedGeom.index!.array).toBeInstanceOf(Uint16Array);
    expect(parsedGeom.getAttribute("position").count).toBe(3);
    const colorAttr = parsedGeom.getAttribute("color") as THREE.BufferAttribute;
    expect(colorAttr.count).toBe(3);
    // Standalone .drc assumes sRGB input; 0.5 sRGB -> ~0.214 linear working space
    expect(colorAttr.getX(0)).toBeGreaterThan(0.18);
    expect(colorAttr.getX(0)).toBeLessThan(0.25);
    parsedGeom.dispose();

    // The glTF-specialized draco_decoder.wasm cleanly rejects POINT_CLOUD without leaking or crashing
    const pcBuf = await buildDracoPointCloudBuffer();
    const pcErr = await new Promise<unknown>((resolve) => {
      loader.parse(pcBuf, () => resolve(null), (err) => resolve(err));
    });
    expect(pcErr).toBeInstanceOf(Error);
    expect((pcErr as Error).message).toContain("Decoding failed");

    loader.dispose();
  });

  it("releases C++ Draco heap allocations cleanly across repeated decodes and rejects corrupt buffers without leaking", async () => {
    const draco = await loadInlineDracoModule();
    const fixture = await buildRichDracoGlb();
    const loader = new InlineDracoLoader();

    // Warm up allocator once, then verify heap size stays flat across 50 repeated decodes
    const warm = await loader.decodeGeometry(fixture.dracoBuffer);
    warm.dispose();
    const heapAfterWarmup = draco.HEAPU8.byteLength;

    for (let i = 0; i < 50; i++) {
      const geom = await loader.decodeGeometry(fixture.dracoBuffer);
      expect(geom.getAttribute("position").count).toBe(4);
      expect(geom.index?.count).toBe(6);
      geom.dispose();
    }
    expect(draco.HEAPU8.byteLength).toBe(heapAfterWarmup);

    // Corrupt buffer fails cleanly via onError callback and does not break subsequent decodes
    const corruptErr = await new Promise<unknown>((resolve) => {
      loader.decodeDracoFile(
        new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]),
        () => resolve(null),
        null,
        null,
        THREE.LinearSRGBColorSpace,
        (err) => resolve(err),
      );
    });
    expect(corruptErr).toBeInstanceOf(Error);

    const afterErr = await loader.decodeGeometry(fixture.dracoBuffer);
    expect(afterErr.getAttribute("position").count).toBe(4);
    afterErr.dispose();
  });

  it("releases owned WASM objects after an attribute fails partway through decoding", async () => {
    const draco = await loadInlineDracoModule();
    const { dracoBuffer } = await buildRichDracoGlb();
    const destroy = vi.spyOn(draco, "destroy");
    const malloc = vi.spyOn(draco, "_malloc");
    const free = vi.spyOn(draco, "_free");
    try {
      await expect(new InlineDracoLoader().decodeGeometry(dracoBuffer, {
        attributeIDs: { position: 0, missing: 1000 },
      })).rejects.toThrow(/Missing Draco attribute/);
      expect(destroy).toHaveBeenCalledTimes(2); // Mesh and Decoder own the attribute and status objects.
      expect(malloc.mock.results.length).toBeGreaterThanOrEqual(1);
      for (const result of malloc.mock.results) {
        if (result.type === "return" && result.value) expect(free).toHaveBeenCalledWith(result.value);
      }
    } finally {
      destroy.mockRestore();
      malloc.mockRestore();
      free.mockRestore();
    }
    const geometry = await new InlineDracoLoader().decodeGeometry(dracoBuffer);
    expect(geometry.getAttribute("position").count).toBe(4);
    geometry.dispose();
  });

  it("keeps browser-sealed draco-wasm limits and helpers in strict parity with @pressmake/protocol/draco", () => {
    expect(runtimeDracoWasm.MAX_DRACO_INPUT_BYTES).toBe(protocolDracoLimits.MAX_DRACO_INPUT_BYTES);
    expect(runtimeDracoWasm.MAX_DRACO_OUTPUT_BYTES).toBe(protocolDracoLimits.MAX_DRACO_OUTPUT_BYTES);
    expect(runtimeDracoWasm.MAX_DRACO_VERTICES).toBe(protocolDracoLimits.MAX_DRACO_VERTICES);
    expect(runtimeDracoWasm.MAX_DRACO_TRIANGLES).toBe(protocolDracoLimits.MAX_DRACO_TRIANGLES);

    const validHeader = new Uint8Array([68, 82, 65, 67, 79, 0, 0, 0, 0, 0, 0]);
    const invalidHeader = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(runtimeDracoWasm.isBoundedDracoInput(validHeader)).toBe(true);
    expect(protocolDracoLimits.isBoundedDracoInput(validHeader)).toBe(true);
    expect(runtimeDracoWasm.isBoundedDracoInput(invalidHeader)).toBe(false);
    expect(protocolDracoLimits.isBoundedDracoInput(invalidHeader)).toBe(false);

    // Minimal valid wasm header + memory section (id=5, count=1, flags=1, min=16, max=65536)
    const sampleWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x05, 0x06, 0x01, 0x01, 0x10, 0x80, 0x80, 0x04,
    ]);
    expect(Array.from(runtimeDracoWasm.boundDracoWasmMemory(sampleWasm))).toEqual(
      Array.from(protocolDracoLimits.boundDracoWasmMemory(sampleWasm)),
    );

    const cls = {};
    const cacheA: Record<number, unknown> = { 42: { ptr: 42 } };
    const cacheB: Record<number, unknown> = { 42: { ptr: 42 } };
    runtimeDracoWasm.forgetDracoBorrowedHandle({ getCache: () => cacheA }, { ptr: 42, __class__: cls });
    protocolDracoLimits.forgetDracoBorrowedHandle({ getCache: () => cacheB }, { ptr: 42, __class__: cls });
    expect(cacheA).toEqual({});
    expect(cacheB).toEqual({});
  });
});
