import { Document, NodeIO, type Material } from "@gltf-transform/core";
import { EXTTextureWebP } from "@gltf-transform/extensions";
import sharp from "sharp";
import { optimizeGlbZeroBlender } from "./glb-wasm-optimizer.js";

// Deterministic test mesh with four independent low corner nodes and an
// indexed deck. Does not depend on any shipped game, art kit or provider.
export function buildFourWheelGlb(grid = 2): Buffer {
  const body: number[] = [], bodyIndices: number[] = [];
  for (let row = 0; row <= grid; row++) for (let col = 0; col <= grid; col++) {
    body.push(-1 + col / grid * 2, 1.05, -1.35 + row / grid * 2.7);
    if (row < grid && col < grid) {
      const i = row * (grid + 1) + col;
      bodyIndices.push(i, i + grid + 1, i + 1, i + 1, i + grid + 1, i + grid + 2);
    }
  }
  const wheel = [-.5,-.5,-.5, .5,-.5,-.5, .5,.5,-.5, -.5,.5,-.5,
    -.5,-.5,.5, .5,-.5,.5, .5,.5,.5, -.5,.5,.5];
  const wheelIndices = [0,2,1,0,3,2, 4,5,6,4,6,7, 0,1,5,0,5,4,
    3,7,6,3,6,2, 1,2,6,1,6,5, 0,4,7,0,7,3];
  const chunks: Buffer[] = [];
  let offset = 0;
  const bufferViews: { buffer: number; byteOffset: number; byteLength: number }[] = [];
  const accessors: { bufferView: number; type: string; count: number; componentType: number; min?: number[]; max?: number[] }[] = [];
  const add = (nums: number[], type: "VEC3" | "SCALAR", min?: number[], max?: number[]) => {
    const bytes = Buffer.alloc(nums.length * 4);
    nums.forEach((v, i) => type === "VEC3" ? bytes.writeFloatLE(v, i * 4) : bytes.writeUInt32LE(v, i * 4));
    const bufferView = bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length }) - 1;
    chunks.push(bytes); offset += bytes.length;
    return accessors.push({ bufferView, type, count: nums.length / (type === "VEC3" ? 3 : 1),
      componentType: type === "VEC3" ? 5126 : 5125,
      ...(min && max ? { min, max } : {}) }) - 1;
  };
  const deck = { attributes: { POSITION: add(body, "VEC3", [-1,1.05,-1.35], [1,1.05,1.35]) }, indices: add(bodyIndices, "SCALAR") };
  const roller = { attributes: { POSITION: add(wheel, "VEC3", [-.5,-.5,-.5], [.5,.5,.5]) }, indices: add(wheelIndices, "SCALAR") };
  const nodes = [{ name: "Platform", mesh: 0 },
    ...[["fl", -.92, -.99], ["fr", .92, -.99], ["rl", -.92, .99], ["rr", .92, .99]].map(([id, x, z]) => ({
      name: `wheel_${id}`, mesh: 1, translation: [x, .22, z], scale: [.28,.36,.43],
    }))];
  const text = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, scene: 0,
    scenes: [{ nodes: [0,1,2,3,4] }], nodes, meshes: [{ primitives: [deck] }, { primitives: [roller] }],
    buffers: [{ byteLength: offset }], bufferViews, accessors }));
  const json = Buffer.concat([text, Buffer.alloc((4 - text.length % 4) % 4, 0x20)]);
  const bin = Buffer.concat(chunks);
  const header = Buffer.alloc(20);
  header.write("glTF"); header.writeUInt32LE(2, 4); header.writeUInt32LE(28 + json.length + bin.length, 8);
  header.writeUInt32LE(json.length, 12); header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length); binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, binHeader, bin]);
}

interface MeshAccumulator {
  positions: number[];
  normals: number[];
  uvs: number[];
  tangents: number[];
  colors: number[];
  indices: number[];
}

function createAccumulator(): MeshAccumulator {
  return { positions: [], normals: [], uvs: [], tangents: [], colors: [], indices: [] };
}

function pushBoxPart(
  acc: MeshAccumulator,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
  color: readonly [number, number, number, number] = [0.85, 0.14, 0.12, 1],
  subdivX = 1,
  subdivZ = 1,
): void {
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const faces: ReadonlyArray<{
    n: [number, number, number];
    t: [number, number, number, number];
    u: [number, number, number];
    v: [number, number, number];
    o: [number, number, number];
    su: number;
    sv: number;
  }> = [
    { n: [0, 1, 0], t: [1, 0, 0, 1], u: [sx, 0, 0], v: [0, 0, sz], o: [cx - hx, cy + hy, cz - hz], su: subdivX, sv: subdivZ },
    { n: [0, -1, 0], t: [1, 0, 0, 1], u: [sx, 0, 0], v: [0, 0, -sz], o: [cx - hx, cy - hy, cz + hz], su: subdivX, sv: subdivZ },
    { n: [1, 0, 0], t: [0, 0, -1, 1], u: [0, 0, -sz], v: [0, sy, 0], o: [cx + hx, cy - hy, cz + hz], su: subdivZ, sv: 1 },
    { n: [-1, 0, 0], t: [0, 0, 1, 1], u: [0, 0, sz], v: [0, sy, 0], o: [cx - hx, cy - hy, cz - hz], su: subdivZ, sv: 1 },
    { n: [0, 0, 1], t: [1, 0, 0, 1], u: [sx, 0, 0], v: [0, sy, 0], o: [cx - hx, cy - hy, cz + hz], su: subdivX, sv: 1 },
    { n: [0, 0, -1], t: [-1, 0, 0, 1], u: [-sx, 0, 0], v: [0, sy, 0], o: [cx + hx, cy - hy, cz - hz], su: subdivX, sv: 1 },
  ];
  for (const f of faces) {
    const base = acc.positions.length / 3;
    for (let iv = 0; iv <= f.sv; iv++) {
      const tv = iv / f.sv;
      for (let iu = 0; iu <= f.su; iu++) {
        const tu = iu / f.su;
        acc.positions.push(
          f.o[0] + f.u[0] * tu + f.v[0] * tv,
          f.o[1] + f.u[1] * tu + f.v[1] * tv,
          f.o[2] + f.u[2] * tu + f.v[2] * tv,
        );
        acc.normals.push(f.n[0], f.n[1], f.n[2]);
        acc.uvs.push(tu, tv);
        acc.tangents.push(f.t[0], f.t[1], f.t[2], f.t[3]);
        acc.colors.push(color[0], color[1], color[2], color[3]);
      }
    }
    const stride = f.su + 1;
    for (let iv = 0; iv < f.sv; iv++) {
      for (let iu = 0; iu < f.su; iu++) {
        const a = base + iv * stride + iu;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        acc.indices.push(a, c, b, b, c, d);
      }
    }
  }
}

/** Pushes a rounded-shoulder wide cylindrical racing tire rotated around the X axis. */
function pushRoundedTireMesh(
  acc: MeshAccumulator,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  width: number,
  radialSegments = 24,
  color: readonly [number, number, number, number] = [0.12, 0.13, 0.16, 1],
): void {
  const hw = width * 0.5;
  // Profile ring from inner bead -> sidewall -> shoulder -> flat tread -> shoulder -> sidewall -> inner bead
  const profile: ReadonlyArray<readonly [number, number]> = [
    [-hw * 0.88, radius * 0.52],
    [-hw, radius * 0.72],
    [-hw * 0.96, radius * 0.92],
    [-hw * 0.78, radius],
    [hw * 0.78, radius],
    [hw * 0.96, radius * 0.92],
    [hw, radius * 0.72],
    [hw * 0.88, radius * 0.52],
  ];
  const base = acc.positions.length / 3;
  const pLen = profile.length;
  for (let s = 0; s <= radialSegments; s++) {
    const theta = (s / radialSegments) * Math.PI * 2;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    for (let p = 0; p < pLen; p++) {
      const [xOff, r] = profile[p]!;
      acc.positions.push(cx + xOff, cy + sinT * r, cz + cosT * r);
      const nx = p === 0 || p === 1 ? -0.8 : p === pLen - 1 || p === pLen - 2 ? 0.8 : 0;
      const ny = sinT;
      const nz = cosT;
      const nLen = Math.hypot(nx, ny, nz) || 1;
      acc.normals.push(nx / nLen, ny / nLen, nz / nLen);
      acc.uvs.push(s / radialSegments, p / (pLen - 1));
      acc.tangents.push(0, cosT, -sinT, 1);
      acc.colors.push(color[0], color[1], color[2], color[3]);
    }
  }
  for (let s = 0; s < radialSegments; s++) {
    for (let p = 0; p < pLen - 1; p++) {
      const a = base + s * pLen + p;
      const b = a + 1;
      const c = base + (s + 1) * pLen + p;
      const d = c + 1;
      acc.indices.push(a, b, d, a, d, c);
    }
  }
  // Inner rim disc & hub spokes (watertight inside tire bead)
  const hubBase = acc.positions.length / 3;
  const hubR = radius * 0.54;
  for (const side of [-1, 1] as const) {
    const xFace = cx + side * hw * 0.76;
    const centerIdx = acc.positions.length / 3;
    acc.positions.push(xFace, cy, cz);
    acc.normals.push(side, 0, 0);
    acc.uvs.push(0.5, 0.5);
    acc.tangents.push(0, 0, side, 1);
    acc.colors.push(0.75, 0.78, 0.84, 1);
    const ringStart = acc.positions.length / 3;
    for (let s = 0; s <= radialSegments; s++) {
      const theta = (s / radialSegments) * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      acc.positions.push(xFace, cy + sinT * hubR, cz + cosT * hubR);
      acc.normals.push(side, 0, 0);
      acc.uvs.push(0.5 + 0.45 * cosT, 0.5 + 0.45 * sinT);
      acc.tangents.push(0, 0, side, 1);
      // Directional marker on one quadrant of the outer rim face
      const marker = s < 3 ? 1 : 0;
      acc.colors.push(marker ? 0.98 : 0.75, marker ? 0.25 : 0.78, marker ? 0.15 : 0.84, 1);
    }
    for (let s = 0; s < radialSegments; s++) {
      const v1 = ringStart + s;
      const v2 = ringStart + s + 1;
      if (side > 0) acc.indices.push(centerIdx, v1, v2);
      else acc.indices.push(centerIdx, v2, v1);
    }
  }
  void hubBase;
}

async function createPbrFixtureMaterial(
  doc: Document,
  name: string,
  opts: {
    baseColor: [number, number, number, number];
    textureSize?: number;
    textureFormat?: "webp" | "png";
    includeTextures?: boolean;
    includeNormalAndOrm?: boolean;
  },
): Promise<Material> {
  const mat = doc
    .createMaterial(name)
    .setBaseColorFactor(opts.baseColor)
    .setMetallicFactor(0.42)
    .setRoughnessFactor(0.32);

  if (!opts.includeTextures) return mat;
  const sz = opts.textureSize ?? 64;
  const format = opts.textureFormat ?? "png";
  const encode = async (rgba: Uint8Array, lossless: boolean) => {
    const pipe = sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), {
      raw: { width: sz, height: sz, channels: 4 },
    });
    if (format === "webp") {
      return pipe.webp({ quality: 85, effort: 2, lossless, exact: lossless }).toBuffer();
    }
    return pipe.png({ compressionLevel: 1 }).toBuffer();
  };

  const albedoRgba = new Uint8Array(sz * sz * 4);
  for (let y = 0; y < sz; y++) {
    for (let x = 0; x < sz; x++) {
      const o = (y * sz + x) * 4;
      const stripe = (x + y) % 16 < 4 ? 1.15 : 0.92;
      albedoRgba[o] = Math.min(255, Math.round(opts.baseColor[0] * 255 * stripe));
      albedoRgba[o + 1] = Math.min(255, Math.round(opts.baseColor[1] * 255 * stripe));
      albedoRgba[o + 2] = Math.min(255, Math.round(opts.baseColor[2] * 255 * stripe));
      albedoRgba[o + 3] = 255;
    }
  }
  const mime = format === "webp" ? "image/webp" : "image/png";
  const albedoBytes = await encode(albedoRgba, false);
  const albedoTex = doc
    .createTexture(`${name}_albedo`)
    .setImage(new Uint8Array(albedoBytes.buffer, albedoBytes.byteOffset, albedoBytes.byteLength))
    .setMimeType(mime);
  mat.setBaseColorTexture(albedoTex);

  if (opts.includeNormalAndOrm !== false) {
    const normRgba = new Uint8Array(sz * sz * 4);
    const ormRgba = new Uint8Array(sz * sz * 4);
    for (let i = 0; i < sz * sz; i++) {
      const o = i * 4;
      normRgba[o] = 128;
      normRgba[o + 1] = 128;
      normRgba[o + 2] = 255;
      normRgba[o + 3] = 255;
      ormRgba[o] = 240;
      ormRgba[o + 1] = 96;
      ormRgba[o + 2] = 180;
      ormRgba[o + 3] = 255;
    }
    const normBytes = await encode(normRgba, true);
    const ormBytes = await encode(ormRgba, true);
    mat.setNormalTexture(
      doc
        .createTexture(`${name}_normal`)
        .setImage(new Uint8Array(normBytes.buffer, normBytes.byteOffset, normBytes.byteLength))
        .setMimeType(mime),
    );
    mat.setMetallicRoughnessTexture(
      doc
        .createTexture(`${name}_orm`)
        .setImage(new Uint8Array(ormBytes.buffer, ormBytes.byteOffset, ormBytes.byteLength))
        .setMimeType(mime),
    );
  }
  if (format === "webp") {
    doc.createExtension(EXTTextureWebP).setRequired(true);
  }
  return mat;
}

function addAccumulatorPrimitive(
  doc: Document,
  acc: MeshAccumulator,
  material: Material,
  opts: { includeTangent?: boolean; includeVertexColor?: boolean } = {},
) {
  const buf = doc.getRoot().listBuffers()[0] ?? doc.createBuffer();
  const prim = doc
    .createPrimitive()
    .setAttribute("POSITION", doc.createAccessor().setType("VEC3").setArray(new Float32Array(acc.positions)).setBuffer(buf))
    .setAttribute("NORMAL", doc.createAccessor().setType("VEC3").setArray(new Float32Array(acc.normals)).setBuffer(buf))
    .setAttribute("TEXCOORD_0", doc.createAccessor().setType("VEC2").setArray(new Float32Array(acc.uvs)).setBuffer(buf))
    .setIndices(doc.createAccessor().setType("SCALAR").setArray(new Uint32Array(acc.indices)).setBuffer(buf))
    .setMaterial(material);
  if (opts.includeTangent) {
    prim.setAttribute("TANGENT", doc.createAccessor().setType("VEC4").setArray(new Float32Array(acc.tangents)).setBuffer(buf));
  }
  if (opts.includeVertexColor) {
    prim.setAttribute("COLOR_0", doc.createAccessor().setType("VEC4").setArray(new Float32Array(acc.colors)).setBuffer(buf));
  }
  return prim;
}

const F1_WHEEL_SPECS: ReadonlyArray<{
  slot: "FL" | "FR" | "RL" | "RR";
  x: number;
  y: number;
  z: number;
  radius: number;
  width: number;
}> = [
  { slot: "FL", x: -0.82, y: 0.34, z: -1.48, radius: 0.34, width: 0.32 },
  { slot: "FR", x: 0.82, y: 0.34, z: -1.48, radius: 0.34, width: 0.32 },
  { slot: "RL", x: -0.84, y: 0.36, z: 1.48, radius: 0.36, width: 0.38 },
  { slot: "RR", x: 0.84, y: 0.36, z: 1.48, radius: 0.36, width: 0.38 },
];

function appendF1ChassisGeometry(acc: MeshAccumulator, subdivChassis = 1): void {
  // Narrow central F1 monocoque + nose + sidepods + front wing + rear wing (clear of the 4 outer open wheels!)
  pushBoxPart(acc, 0, 0.42, 0.05, 0.62, 0.38, 3.3, [0.86, 0.1, 0.12, 1], subdivChassis, subdivChassis * 2);
  pushBoxPart(acc, 0, 0.34, -1.85, 0.30, 0.16, 1.05, [0.88, 0.12, 0.14, 1], 1, 1);
  pushBoxPart(acc, 0, 0.20, -2.30, 1.54, 0.08, 0.34, [0.14, 0.15, 0.19, 1], 1, 1);
  pushBoxPart(acc, 0, 0.42, 0.18, 1.12, 0.28, 1.55, [0.84, 0.1, 0.12, 1], subdivChassis, subdivChassis);
  pushBoxPart(acc, 0, 0.82, 0.25, 0.44, 0.34, 0.92, [0.15, 0.17, 0.22, 1], 1, 1);
  pushBoxPart(acc, 0, 0.94, 2.08, 1.48, 0.12, 0.32, [0.14, 0.16, 0.2, 1], 1, 1);
}

/**
 * Single-mesh vehicle GLB where the chassis and 4 cylindrical wheels live inside ONE mesh node
 * as discrete connected components (separated by clear wheel-arch air gaps).
 * Tests zero-Blender discrete connected-component four-wheel separation.
 */
export async function buildSingleMeshDiscreteWheelVehicleGlb(opts: {
  draco?: boolean;
  includeTextures?: boolean;
  textureSize?: number;
  textureFormat?: "webp" | "png";
  includeTangent?: boolean;
  includeVertexColor?: boolean;
  scale?: number;
  offset?: [number, number, number];
} = {}): Promise<Buffer> {
  const doc = new Document();
  const mat = await createPbrFixtureMaterial(doc, "f1_chassis_pbr", {
    baseColor: [0.88, 0.12, 0.14, 1],
    includeTextures: opts.includeTextures ?? true,
    textureSize: opts.textureSize ?? 64,
    textureFormat: opts.textureFormat ?? "webp",
  });
  const acc = createAccumulator();
  appendF1ChassisGeometry(acc, 2);
  for (const w of F1_WHEEL_SPECS) {
    pushRoundedTireMesh(acc, w.x, w.y, w.z, w.radius, w.width, 24);
  }
  const prim = addAccumulatorPrimitive(doc, acc, mat, {
    includeTangent: opts.includeTangent ?? true,
    includeVertexColor: opts.includeVertexColor ?? true,
  });
  const mesh = doc.createMesh("F1SingleMesh").addPrimitive(prim);
  const node = doc.createNode("F1SingleMesh").setMesh(mesh);
  if (opts.scale !== undefined) node.setScale([opts.scale, opts.scale, opts.scale]);
  if (opts.offset) node.setTranslation(opts.offset);
  doc.createScene("main").addChild(node);

  const raw = await new NodeIO().registerExtensions([EXTTextureWebP]).writeBinary(doc);
  if (opts.draco) {
    const opt = await optimizeGlbZeroBlender(raw, {
      draco: true,
      skipSimplify: true,
      textureEncoding: "preserve",
      maxTextureDimension: 4096,
    });
    return Buffer.from(opt.bytes.buffer, opt.bytes.byteOffset, opt.bytes.byteLength);
  }
  return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
}

/**
 * Truly welded single-connected-component vehicle GLB (chassis floorpan bridges directly into
 * all 4 tires sharing vertices) used to verify zero-Blender separation stops honestly without cutting.
 */
export async function buildFusedWeldedVehicleGlb(opts: {
  draco?: boolean;
  includeTextures?: boolean;
} = {}): Promise<Buffer> {
  const doc = new Document();
  const mat = await createPbrFixtureMaterial(doc, "fused_car_pbr", {
    baseColor: [0.16, 0.38, 0.82, 1],
    includeTextures: opts.includeTextures ?? false,
    textureSize: 32,
  });
  const acc = createAccumulator();
  const partStarts: number[] = [];
  const pushWeldedPart = (fn: () => void) => {
    partStarts.push(acc.positions.length / 3);
    fn();
  };
  pushWeldedPart(() => pushBoxPart(acc, 0, 0.24, 0.0, 1.06, 0.14, 4.10, [0.16, 0.17, 0.2, 1], 1, 1));
  pushWeldedPart(() => pushBoxPart(acc, 0, 0.34, -1.85, 0.30, 0.16, 1.05, [0.88, 0.12, 0.14, 1], 1, 1));
  pushWeldedPart(() => pushBoxPart(acc, 0, 0.20, -2.30, 1.54, 0.08, 0.34, [0.14, 0.15, 0.19, 1], 1, 1));
  pushWeldedPart(() => pushBoxPart(acc, 0, 0.42, 0.18, 1.12, 0.28, 1.55, [0.84, 0.1, 0.12, 1], 1, 1));
  pushWeldedPart(() => pushBoxPart(acc, 0, 0.82, 0.25, 0.44, 0.34, 0.92, [0.15, 0.17, 0.22, 1], 1, 1));
  pushWeldedPart(() => pushBoxPart(acc, 0, 0.94, 2.08, 1.48, 0.12, 0.32, [0.14, 0.16, 0.2, 1], 1, 1));
  for (const w of F1_WHEEL_SPECS) {
    pushWeldedPart(() => pushRoundedTireMesh(acc, w.x, w.y, w.z, w.radius, w.width, 20));
  }
  // Explicitly weld every sub-part directly to vertex 0 so the entire vehicle is 1 single connected component.
  for (let i = 1; i < partStarts.length; i++) {
    acc.indices.push(0, partStarts[i]!, 1);
  }
  const prim = addAccumulatorPrimitive(doc, acc, mat);
  const mesh = doc.createMesh("WeldedCar").addPrimitive(prim);
  doc.createScene("main").addChild(doc.createNode("WeldedCar").setMesh(mesh));
  const raw = await new NodeIO().registerExtensions([EXTTextureWebP]).writeBinary(doc);
  if (opts.draco) {
    const opt = await optimizeGlbZeroBlender(raw, {
      draco: true,
      skipSimplify: true,
      textureEncoding: "preserve",
      maxTextureDimension: 4096,
    });
    return Buffer.from(opt.bytes.buffer, opt.bytes.byteOffset, opt.bytes.byteLength);
  }
  return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
}

/** Clean wheel-less racing chassis GLB with clear wheel arches for PBR replacement wheel mounting. */
export async function buildWheellessChassisGlb(opts: {
  draco?: boolean;
  includeTextures?: boolean;
} = {}): Promise<Buffer> {
  const doc = new Document();
  const mat = await createPbrFixtureMaterial(doc, "body_paint", {
    baseColor: [0.88, 0.12, 0.16, 1],
    includeTextures: opts.includeTextures ?? true,
    textureSize: 64,
    textureFormat: "webp",
  });
  const bodyAcc = createAccumulator();
  pushBoxPart(bodyAcc, 0, 0.24, 0.0, 1.06, 0.14, 4.10, [0.16, 0.17, 0.2, 1], 2, 2);
  pushBoxPart(bodyAcc, 0, 0.34, -1.85, 0.30, 0.16, 1.05, [0.88, 0.12, 0.14, 1], 1, 1);
  pushBoxPart(bodyAcc, 0, 0.20, -2.30, 1.54, 0.08, 0.34, [0.14, 0.15, 0.19, 1], 1, 1);
  pushBoxPart(bodyAcc, 0, 0.42, 0.18, 1.12, 0.28, 1.55, [0.84, 0.1, 0.12, 1], 2, 2);
  pushBoxPart(bodyAcc, 0, 0.82, 0.25, 0.44, 0.34, 0.92, [0.15, 0.17, 0.22, 1], 1, 1);
  const wingAcc = createAccumulator();
  pushBoxPart(wingAcc, 0, 0.94, 2.08, 1.48, 0.12, 0.32, [0.14, 0.16, 0.2, 1], 1, 1);

  const bodyMesh = doc.createMesh("F1ChassisNoWheels").addPrimitive(addAccumulatorPrimitive(doc, bodyAcc, mat));
  const wingMesh = doc.createMesh("F1RearWing").addPrimitive(addAccumulatorPrimitive(doc, wingAcc, mat));
  const scene = doc.createScene("main");
  scene.addChild(doc.createNode("F1ChassisNoWheels").setMesh(bodyMesh));
  scene.addChild(doc.createNode("F1RearWing").setMesh(wingMesh));
  const raw = await new NodeIO().registerExtensions([EXTTextureWebP]).writeBinary(doc);
  if (opts.draco) {
    const opt = await optimizeGlbZeroBlender(raw, {
      draco: true,
      skipSimplify: true,
      textureEncoding: "preserve",
      maxTextureDimension: 4096,
    });
    return Buffer.from(opt.bytes.buffer, opt.bytes.byteOffset, opt.bytes.byteLength);
  }
  return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
}

/**
 * Public articulated F1 fixture with independent `Wheel_FL / Wheel_FR / Wheel_RL / Wheel_RR` nodes,
 * wide rounded tires, optional exact high triangle count (e.g. 99,994 tris), 3x 2K WebP PBR maps,
 * and Draco compression for both P0 fidelity and P1 browser wheel-motion verification.
 */
export async function buildRealisticF1ArticulatedGlb(opts: {
  draco?: boolean;
  textureSize?: number;
  textureFormat?: "webp" | "png";
  includeTextures?: boolean;
  targetTriangles?: number;
  scale?: number;
  offset?: [number, number, number];
} = {}): Promise<Buffer> {
  const doc = new Document();
  const chassisMat = await createPbrFixtureMaterial(doc, "body_paint", {
    baseColor: [0.88, 0.11, 0.14, 1],
    includeTextures: opts.includeTextures ?? true,
    textureSize: opts.textureSize ?? 128,
    textureFormat: opts.textureFormat ?? "webp",
    includeNormalAndOrm: true,
  });
  const tireMat = doc
    .createMaterial("tire_rubber")
    .setBaseColorFactor([0.11, 0.12, 0.15, 1])
    .setMetallicFactor(0.08)
    .setRoughnessFactor(0.58);

  const scene = doc.createScene("main");
  const rootWrapper = opts.scale !== undefined || opts.offset
    ? doc
        .createNode("F1Root")
        .setScale(opts.scale !== undefined ? [opts.scale, opts.scale, opts.scale] : [1, 1, 1])
        .setTranslation(opts.offset ?? [0, 0, 0])
    : null;
  const attach = (child: ReturnType<Document["createNode"]>) => {
    if (rootWrapper) rootWrapper.addChild(child);
    else scene.addChild(child);
  };
  if (rootWrapper) scene.addChild(rootWrapper);

  // Build 4 independent wheel nodes centered at their local pivots.
  let wheelTriTotal = 0;
  for (const w of F1_WHEEL_SPECS) {
    const wAcc = createAccumulator();
    pushRoundedTireMesh(wAcc, 0, 0, 0, w.radius, w.width, 24);
    wheelTriTotal += wAcc.indices.length / 3;
    const wPrim = addAccumulatorPrimitive(doc, wAcc, tireMat, { includeVertexColor: true });
    const wMesh = doc.createMesh(`Wheel_${w.slot}`).addPrimitive(wPrim);
    attach(doc.createNode(`Wheel_${w.slot}`).setMesh(wMesh).setTranslation([w.x, w.y, w.z]));
  }

  // Build chassis (optionally hitting an exact high triangle count like 99,994 for P0 fidelity regression!).
  const chassisAcc = createAccumulator();
  appendF1ChassisGeometry(chassisAcc, 2);
  if (opts.targetTriangles && opts.targetTriangles > wheelTriTotal + chassisAcc.indices.length / 3) {
    const neededTris = opts.targetTriangles - wheelTriTotal - chassisAcc.indices.length / 3;
    // Append a fine aerodynamic floorpanel grid with exact needed triangle count (2 tris per quad, or +1 if odd).
    const quads = Math.floor(neededTris / 2);
    const cols = Math.max(1, Math.floor(Math.sqrt(quads)));
    const rows = Math.max(1, Math.floor(quads / cols));
    const gridTris = cols * rows * 2;
    const base = chassisAcc.positions.length / 3;
    for (let r = 0; r <= rows; r++) {
      const z = -1.2 + (r / rows) * 2.4;
      for (let c = 0; c <= cols; c++) {
        const x = -0.52 + (c / cols) * 1.04;
        chassisAcc.positions.push(x, 0.24, z);
        chassisAcc.normals.push(0, 1, 0);
        chassisAcc.uvs.push(c / cols, r / rows);
        chassisAcc.tangents.push(1, 0, 0, 1);
        chassisAcc.colors.push(0.18, 0.19, 0.23, 1);
      }
    }
    const stride = cols + 1;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const a = base + r * stride + c;
        const b = a + 1;
        const d = a + stride;
        const e = d + 1;
        chassisAcc.indices.push(a, d, b, b, d, e);
      }
    }
    // Top off remaining exact triangle count with small clean aero strake triangles inside the chassis floor.
    const rem = neededTris - gridTris;
    for (let k = 0; k < rem; k++) {
      const vb = chassisAcc.positions.length / 3;
      const z0 = -0.8 + (k % 200) * 0.008;
      chassisAcc.positions.push(-0.2, 0.245, z0, 0.2, 0.245, z0, 0.0, 0.245, z0 + 0.005);
      chassisAcc.normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
      chassisAcc.uvs.push(0, 0, 1, 0, 0.5, 1);
      chassisAcc.tangents.push(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1);
      chassisAcc.colors.push(0.2, 0.2, 0.24, 1, 0.2, 0.2, 0.24, 1, 0.2, 0.2, 0.24, 1);
      chassisAcc.indices.push(vb, vb + 2, vb + 1);
    }
  }

  const chassisPrim = addAccumulatorPrimitive(doc, chassisAcc, chassisMat, { includeVertexColor: true });
  const chassisMesh = doc.createMesh("F1_Chassis").addPrimitive(chassisPrim);
  attach(doc.createNode("F1_Chassis").setMesh(chassisMesh));

  const raw = await new NodeIO().registerExtensions([EXTTextureWebP]).writeBinary(doc);
  if (opts.draco) {
    const opt = await optimizeGlbZeroBlender(raw, {
      draco: true,
      requireDraco: true,
      skipSimplify: true,
      textureEncoding: "preserve",
      maxTextureDimension: 4096,
    });
    return Buffer.from(opt.bytes.buffer, opt.bytes.byteOffset, opt.bytes.byteLength);
  }
  return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
}
