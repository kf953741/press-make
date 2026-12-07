/**
 * Zero-dependency pure-TypeScript glTF 2.0 binary (.glb) parser & interactive
 * Canvas2D perspective 3D turntable viewer for Press Make Workbench.
 * - Zero WebGL context/driver crash risk in Electron modals
 * - 100% CSP-safe & offline
 * - Strictly bounds-checked and unit-testable directly in Node/Vitest
 */

import { MAX_MODEL3D_FILE_BYTES } from "@pressmake/protocol";
import { readGlbTextureDimensions } from "./glb-texture-budget.js";

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_VERSION_2 = 2;
const CHUNK_TYPE_JSON = 0x4e4f534a; // "JSON"
const CHUNK_TYPE_BIN = 0x004e4942; // "BIN\0"
const MAX_GLB_VIEWER_BYTES = MAX_MODEL3D_FILE_BYTES;
const MAX_GLB_DATA_URL_CHARS = 4 * Math.ceil(MAX_GLB_VIEWER_BYTES / 3) + 64;
const MAX_GLB_VIEWER_JSON_BYTES = 1024 * 1024;
const DEFAULT_MAX_TRIANGLES = 12_000;
const MAX_NODE_DEPTH = 32;
const MAX_NODE_VISITS = 2_048;
const MAX_PRIMITIVE_VISITS = 8_192;
const MAX_TRANSFORMED_VERTICES = 120_000;
const MAX_PROCESSED_INDICES = 120_000;
const MAX_PROCESSED_TRIANGLES = 36_000;

export class GlbViewerBudgetError extends Error {
  constructor(readonly resource: string, readonly limit: number) {
    super(`GLB viewer budget exceeded: ${resource} (limit ${limit})`);
    this.name = "GlbViewerBudgetError";
  }
}

function checkBudget(resource: string, count: number, limit: number): void {
  if (count > limit) throw new GlbViewerBudgetError(resource, limit);
}

export type Vec3 = [number, number, number];
type Mat4 = Float64Array; // 16 entries, column-major (glTF convention)

export interface ParsedGlbTriangle {
  a: Vec3;
  b: Vec3;
  c: Vec3;
  normal: Vec3;
  colorRgb: [number, number, number];
  emissiveRgb: [number, number, number];
}

export interface ParsedGlbViewerScene {
  triangles: ParsedGlbTriangle[];
  totalTriangles: number;
  truncated: boolean;
  meshCount: number;
  materialCount: number;
  bounds: {
    min: Vec3;
    max: Vec3;
    size: Vec3;
    center: Vec3;
    radius: number;
  };
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function validIndex(value: unknown, length: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < length;
}

interface SceneNode {
  spec: Record<string, unknown>;
  children: number[];
  mesh: number | undefined;
}

interface AccessorLayout {
  offset: number;
  stride: number;
  count: number;
  itemBytes: number;
}

interface MeshGeometry {
  primitives: Array<{
    positions: AccessorLayout;
    indices: AccessorLayout | null;
    triangleCount: number;
    material: number | undefined;
  }>;
  vertexCount: number;
  indexCount: number;
  triangleCount: number;
}

function validateHierarchy(root: Record<string, unknown>, meshCount: number): {
  nodes: SceneNode[];
  roots: number[];
} {
  const rawNodes = asArray(root.nodes);
  const scenes = asArray(root.scenes);
  checkBudget("nodes", rawNodes.length, MAX_NODE_VISITS);
  checkBudget("scenes", scenes.length, MAX_NODE_VISITS);
  const parents = new Int32Array(rawNodes.length).fill(-1);
  let links = 0;
  const nodes = rawNodes.map((raw, i): SceneNode => {
    const spec = asRecord(raw);
    if (!spec || (spec.children !== undefined && !Array.isArray(spec.children))) {
      throw new Error(`Invalid glTF node ${i}`);
    }
    const kids = asArray(spec.children);
    links += kids.length;
    checkBudget("node links", links, MAX_NODE_VISITS);
    const children = kids.map((child) => {
      if (!validIndex(child, rawNodes.length) || child === i || parents[child] !== -1) {
        throw new Error(`Invalid glTF hierarchy at node ${i}: invalid child or multiple parents`);
      }
      parents[child] = i;
      return child;
    });
    const mesh = spec.mesh;
    if (mesh !== undefined && !validIndex(mesh, meshCount)) {
      throw new Error(`Invalid glTF mesh reference at node ${i}`);
    }
    return { spec, children, mesh };
  });

  const forestRoots: number[] = [];
  for (let i = 0; i < parents.length; i++) {
    if (parents[i] === -1) forestRoots.push(i);
  }
  let visits = 0;
  const validateDepth = (index: number, depth: number) => {
    checkBudget("node depth", depth, MAX_NODE_DEPTH);
    visits++;
    for (const child of nodes[index]!.children) validateDepth(child, depth + 1);
  };
  for (const index of forestRoots) validateDepth(index, 1);
  if (visits !== nodes.length) throw new Error("Invalid glTF hierarchy: node cycle");

  if (root.scene !== undefined && !validIndex(root.scene, scenes.length)) {
    throw new Error("Invalid glTF active scene reference");
  }
  const activeScene = root.scene ?? 0;
  let sceneLinks = 0;
  let roots = forestRoots;
  for (const [i, raw] of scenes.entries()) {
    const scene = asRecord(raw);
    if (!scene || (scene.nodes !== undefined && !Array.isArray(scene.nodes))) {
      throw new Error(`Invalid glTF scene ${i}`);
    }
    const sceneNodes = asArray(scene.nodes);
    sceneLinks += sceneNodes.length;
    checkBudget("scene root references", sceneLinks, MAX_NODE_VISITS);
    const seen = new Set<number>();
    for (const index of sceneNodes) {
      if (!validIndex(index, nodes.length) || parents[index] !== -1 || seen.has(index)) {
        throw new Error(`Invalid glTF scene ${i}: invalid or repeated root node`);
      }
      seen.add(index);
    }
    if (i === activeScene) roots = [...seen];
  }
  return { nodes, roots };
}

function linearToSrgbByte(c: number): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(c) ? c : 0));
  const srgb = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(srgb * 255)));
}

function identityMat4(): Mat4 {
  const m = new Float64Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

function mulMat4(a: Mat4, b: Mat4): Mat4 {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[row]! * b0 +
        a[4 + row]! * b1 +
        a[8 + row]! * b2 +
        a[12 + row]! * b3;
    }
  }
  return out;
}

function nodeLocalMatrix(node: Record<string, unknown>): Mat4 {
  const rawMat = asArray(node.matrix);
  if (rawMat.length === 16 && rawMat.every((n) => typeof n === "number" && Number.isFinite(n))) {
    return Float64Array.from(rawMat as number[]);
  }
  const t = asArray(node.translation);
  const r = asArray(node.rotation);
  const s = asArray(node.scale);

  const tx = typeof t[0] === "number" && Number.isFinite(t[0]) ? t[0] : 0;
  const ty = typeof t[1] === "number" && Number.isFinite(t[1]) ? t[1] : 0;
  const tz = typeof t[2] === "number" && Number.isFinite(t[2]) ? t[2] : 0;

  let qx = typeof r[0] === "number" && Number.isFinite(r[0]) ? r[0] : 0;
  let qy = typeof r[1] === "number" && Number.isFinite(r[1]) ? r[1] : 0;
  let qz = typeof r[2] === "number" && Number.isFinite(r[2]) ? r[2] : 0;
  let qw = typeof r[3] === "number" && Number.isFinite(r[3]) ? r[3] : 1;
  const qLen = Math.hypot(qx, qy, qz, qw);
  if (qLen > 1e-8) {
    qx /= qLen;
    qy /= qLen;
    qz /= qLen;
    qw /= qLen;
  } else {
    qx = 0;
    qy = 0;
    qz = 0;
    qw = 1;
  }

  const sx = typeof s[0] === "number" && Number.isFinite(s[0]) ? s[0] : 1;
  const sy = typeof s[1] === "number" && Number.isFinite(s[1]) ? s[1] : 1;
  const sz = typeof s[2] === "number" && Number.isFinite(s[2]) ? s[2] : 1;

  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;

  const out = new Float64Array(16);
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;
  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;
  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;
  out[12] = tx;
  out[13] = ty;
  out[14] = tz;
  out[15] = 1;
  return out;
}

function transformPoint(m: Mat4, p: Vec3): Vec3 {
  const x = p[0];
  const y = p[1];
  const z = p[2];
  return [
    m[0]! * x + m[4]! * y + m[8]! * z + m[12]!,
    m[1]! * x + m[5]! * y + m[9]! * z + m[13]!,
    m[2]! * x + m[6]! * y + m[10]! * z + m[14]!,
  ];
}

function faceNormal(a: Vec3, b: Vec3, c: Vec3): Vec3 {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

export { MAX_GLB_VIEWER_BYTES };

/**
 * Decodes a base64 string into bytes in pure JS without using `fetch()`.
 * Works identically in Electron renderer (`atob`) and Node/Vitest (`Buffer`).
 */
export function decodeBase64ToBytes(base64: string, maxBytes = MAX_GLB_VIEWER_BYTES): Uint8Array {
  const cleaned = base64.replace(/\s+/g, "");
  if (cleaned.length === 0) throw new Error("Empty base64 payload");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
    throw new Error("Invalid base64 payload");
  }
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  checkBudget("GLB bytes", Math.floor(cleaned.length * 3 / 4) - padding, maxBytes);
  if (typeof globalThis.atob === "function") {
    const bin = globalThis.atob(cleaned);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(cleaned, "base64"));
  }
  throw new Error("No base64 decoder available");
}

/**
 * Decodes a `data:model/gltf-binary;base64,...` (or octet-stream) data URL into bytes.
 * Works identically in Electron renderer (`atob`) and Node/Vitest (`Buffer`).
 */
export function decodeGlbDataUrl(dataUrl: string): Uint8Array {
  checkBudget("data URL characters", dataUrl.length, MAX_GLB_DATA_URL_CHARS);
  const m = /^data:(?:model\/gltf-binary|application\/octet-stream);base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    dataUrl.trim(),
  );
  if (!m) {
    throw new Error("Invalid GLB data URL");
  }
  const b64 = m[1]!.replace(/\s+/g, "");
  if (b64.length === 0) throw new Error("Empty GLB payload");
  return decodeBase64ToBytes(b64, MAX_GLB_VIEWER_BYTES);
}

const MAX_GLTF_LAYOUTS = 8192;
const MAX_GLTF_ALLOCATED_BYTES = 64 * 1024 * 1024;
const MAX_GLTF_TRIANGLES = 500_000;
const MAX_GLTF_MESH_ELEMENTS = 2_000_000;
const MAX_GLTF_TEXTURES = 128;
const MAX_GLTF_TEXTURE_DIMENSION = 4096;
const MAX_GLTF_TEXTURE_PIXELS = 32 * 1024 * 1024;
const MAX_GLTF_TEXTURE_BYTES = 128 * 1024 * 1024;
const COMPONENT_BYTES: Readonly<Record<number, number>> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COMPONENTS: Readonly<Record<string, number>> = {
  SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16,
};

function gltfInteger(value: unknown, label: string): number {
  if (!validIndex(value, Number.MAX_SAFE_INTEGER)) throw new Error(`Invalid GLB ${label}`);
  return value;
}

function gltfIndex<T>(items: readonly T[], index: unknown, label: string): T {
  if (!validIndex(index, items.length)) throw new Error(`Invalid GLB ${label} reference`);
  return items[index]!;
}

function offlineDataBytes(value: unknown, type: "buffer" | "image"): Uint8Array {
  const pattern = type === "buffer"
    ? /^data:(?:application\/(?:octet-stream|gltf-buffer))?;base64,([A-Za-z0-9+/=\s]+)$/i
    : /^data:image\/[a-z0-9.+-]+(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i;
  const match = typeof value === "string" ? pattern.exec(value) : null;
  if (!match) throw new Error(`External or invalid GLB ${type} URI is blocked by offline preview`);
  return decodeBase64ToBytes(match[1]!);
}

/** Validate the shared container and allocation budgets before either renderer reads geometry or images. */
export function preflightGlbForViewer(bytes: Uint8Array) {
  if (bytes.byteLength < 20) {
    throw new Error("GLB file is too small");
  }
  checkBudget("GLB bytes", bytes.byteLength, MAX_GLB_VIEWER_BYTES);

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  const version = dv.getUint32(4, true);
  const totalLen = dv.getUint32(8, true);
  if (magic !== GLB_MAGIC || version !== GLB_VERSION_2) {
    throw new Error("Invalid glTF 2.0 binary header");
  }
  if (totalLen !== bytes.byteLength) {
    throw new Error("Truncated GLB container length");
  }

  let jsonBytes: Uint8Array | null = null;
  let binBytes: Uint8Array | null = null;
  let offset = 12;
  let chunkIndex = 0;
  while (offset < totalLen) {
    if (totalLen - offset < 8) throw new Error("Truncated GLB chunk header");
    const chunkLen = dv.getUint32(offset, true);
    const chunkType = dv.getUint32(offset + 4, true);
    if (chunkLen % 4 !== 0 || chunkLen > totalLen - offset - 8) {
      throw new Error("Invalid GLB chunk bounds");
    }
    const slice = bytes.subarray(offset + 8, offset + 8 + chunkLen);
    if (chunkIndex === 0) {
      if (chunkType !== CHUNK_TYPE_JSON) throw new Error("GLB first chunk must be JSON");
      checkBudget("JSON chunk bytes", chunkLen, MAX_GLB_VIEWER_JSON_BYTES);
      jsonBytes = slice;
    } else if (chunkType === CHUNK_TYPE_BIN && chunkIndex === 1) {
      binBytes = slice;
    }
    offset += 8 + chunkLen;
    chunkIndex++;
    if (chunkIndex > 32) throw new Error("Too many GLB chunks");
  }
  if (!jsonBytes) throw new Error("Missing glTF JSON chunk");

  const rootText = new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes);
  const root = asRecord(JSON.parse(rootText));
  if (!root) throw new Error("Invalid glTF JSON root");
  const asset = asRecord(root.asset);
  if (asset?.version !== "2.0") throw new Error("Unsupported glTF version");


  const meshes = asArray(root.meshes);
  checkBudget("meshes", meshes.length, MAX_NODE_VISITS);
  const { nodes, roots } = validateHierarchy(root, meshes.length);
  const rawBuffers = asArray(root.buffers);
  checkBudget("buffers", rawBuffers.length, MAX_GLTF_LAYOUTS);
  let bufferBytes = 0;
  const buffers = rawBuffers.map((raw, i) => {
    const spec = asRecord(raw);
    const length = gltfInteger(spec?.byteLength, "buffer byte length");
    const data = spec?.uri !== undefined ? offlineDataBytes(spec.uri, "buffer") : i === 0 ? binBytes : null;
    if (!data || length > data.byteLength) throw new Error("Invalid GLB buffer bounds");
    bufferBytes += data.byteLength;
    checkBudget("binary buffer bytes", bufferBytes, MAX_GLB_VIEWER_BYTES);
    return data.subarray(0, length);
  });
  const rawViews = asArray(root.bufferViews);
  checkBudget("buffer views", rawViews.length, MAX_GLTF_LAYOUTS);
  let allocatedBytes = 0;
  const reserve = (count: number) => {
    allocatedBytes += count;
    checkBudget("decoded geometry bytes", allocatedBytes, MAX_GLTF_ALLOCATED_BYTES);
  };
  const views = rawViews.map((raw) => {
    const spec = asRecord(raw);
    if (!spec) throw new Error("Invalid GLB buffer view");
    const buffer = gltfIndex(buffers, spec.buffer, "buffer");
    const offset = gltfInteger(spec.byteOffset ?? 0, "buffer view offset");
    const length = gltfInteger(spec.byteLength, "buffer view length");
    const stride = gltfInteger(spec.byteStride ?? 0, "buffer view stride");
    if (offset > buffer.byteLength || length > buffer.byteLength - offset ||
        (stride !== 0 && (stride < 4 || stride > 252 || stride % 4 !== 0))) {
      throw new Error("Invalid GLB buffer view bounds");
    }
    reserve(length); // GLTFLoader slices each loaded buffer view, even when they overlap.
    return { data: buffer.subarray(offset, offset + length), offset, stride };
  });
  const checkAccessorRange = (index: unknown, rawOffset: unknown, count: number, itemBytes: number, componentBytes: number) => {
    const view = gltfIndex(views, index, "accessor buffer view");
    const offset = gltfInteger(rawOffset ?? 0, "accessor offset");
    const stride = view.stride || itemBytes;
    if (stride < itemBytes || stride % componentBytes || (offset + view.offset) % componentBytes ||
        offset + (count - 1) * stride + itemBytes > view.data.byteLength) {
      throw new Error("Invalid GLB accessor bounds");
    }
  };
  const rawAccessors = asArray(root.accessors);
  checkBudget("accessors", rawAccessors.length, MAX_GLTF_LAYOUTS);
  const accessors = rawAccessors.map((raw) => {
    const acc = asRecord(raw);
    const count = gltfInteger(acc?.count, "accessor count");
    const component = typeof acc?.componentType === "number" ? COMPONENT_BYTES[acc.componentType] : undefined;
    const components = typeof acc?.type === "string" && Object.hasOwn(TYPE_COMPONENTS, acc.type) ? TYPE_COMPONENTS[acc.type] : undefined;
    if (!acc || !component || !components || count === 0) throw new Error("Invalid GLB accessor layout");
    checkBudget("accessor elements", count, MAX_GLTF_MESH_ELEMENTS);
    // Small-component matrix columns are padded to four-byte alignment.
    const itemBytes = acc.type === "MAT2" ? 2 * Math.ceil(2 * component / 4) * 4
      : acc.type === "MAT3" ? 3 * Math.ceil(3 * component / 4) * 4 : component * components;
    const decodedBytes = count * itemBytes;
    reserve(decodedBytes);
    if (acc.bufferView !== undefined) checkAccessorRange(acc.bufferView, acc.byteOffset, count, itemBytes, component);
    if (acc.sparse !== undefined) {
      const sparse = asRecord(acc.sparse);
      const sparseCount = gltfInteger(sparse?.count, "sparse accessor count");
      const indices = asRecord(sparse?.indices);
      const values = asRecord(sparse?.values);
      const indexType = indices?.componentType;
      if (sparseCount === 0 || sparseCount > count || !values ||
          (indexType !== 5121 && indexType !== 5123 && indexType !== 5125)) {
        throw new Error("Invalid GLB sparse accessor");
      }
      const indexBytes = COMPONENT_BYTES[indexType]!;
      checkAccessorRange(indices?.bufferView, indices?.byteOffset, sparseCount, indexBytes, indexBytes);
      checkAccessorRange(values.bufferView, values.byteOffset, sparseCount, itemBytes, component);
      reserve(decodedBytes + sparseCount * (itemBytes + indexBytes));
    }
    return { count, decodedBytes };
  });
  let primitiveDefinitions = 0;
  const meshBudgets = meshes.map((raw) => {
    const primitives = asArray(asRecord(raw)?.primitives);
    primitiveDefinitions += primitives.length;
    checkBudget("mesh primitive definitions", primitiveDefinitions, MAX_PRIMITIVE_VISITS);
    let elements = 0;
    let triangles = 0;
    for (const rawPrim of primitives) {
      const prim = asRecord(rawPrim);
      const attrs = asRecord(prim?.attributes);
      const vertexCount = gltfIndex(accessors, attrs?.POSITION, "POSITION accessor").count;
      const drawCount = prim?.indices === undefined ? vertexCount : gltfIndex(accessors, prim.indices, "index accessor").count;
      const mode = gltfInteger(prim?.mode ?? 4, "primitive mode");
      if (mode > 6) throw new Error("Invalid GLB primitive mode");
      elements += vertexCount + drawCount;
      triangles += mode === 4 ? Math.floor(drawCount / 3) : mode >= 5 ? Math.max(0, drawCount - 2) : 0;
      const targets = asArray(prim?.targets);
      checkBudget("morph targets", targets.length, 64);
      for (const target of [attrs, ...targets.map(asRecord)]) {
        for (const accessor of Object.values(target ?? {})) {
          if (gltfIndex(accessors, accessor, "vertex accessor").count !== vertexCount) {
            throw new Error("GLB vertex accessor counts do not match");
          }
        }
      }
    }
    return { elements, triangles, primitives: primitives.length };
  });
  let meshElements = 0;
  let triangles = 0;
  let meshPrimitives = 0;
  const countMesh = (mesh: (typeof meshBudgets)[number], copies: number) => {
    meshElements += mesh.elements * copies;
    triangles += mesh.triangles * copies;
    meshPrimitives += mesh.primitives;
    checkBudget("mesh draw elements", meshElements, MAX_GLTF_MESH_ELEMENTS);
    checkBudget("mesh triangles", triangles, MAX_GLTF_TRIANGLES);
    checkBudget("mesh primitive instances", meshPrimitives, MAX_PRIMITIVE_VISITS);
  };
  for (const mesh of meshBudgets) countMesh(mesh, 1);
  for (const node of nodes) {
    if (node.mesh === undefined) continue;
    const instancing = asRecord(asRecord(node.spec.extensions)?.EXT_mesh_gpu_instancing);
    let copies = 1;
    if (instancing) {
      const counts = Object.values(asRecord(instancing.attributes) ?? {})
        .map((index) => gltfIndex(accessors, index, "instance accessor").count);
      copies = counts[0] ?? 0;
      if (copies === 0 || counts.some((count) => count !== copies)) throw new Error("Invalid GLB GPU instancing attributes");
      reserve(copies * 64); // One 4x4 float matrix per rendered instance.
    }
    countMesh(meshBudgets[node.mesh]!, copies);
  }

  const skins = asArray(root.skins);
  checkBudget("skins", skins.length, 128);
  let joints = 0;
  for (const raw of skins) {
    const skin = asRecord(raw);
    const links = asArray(skin?.joints);
    checkBudget("joints per skin", links.length, 256);
    joints += links.length;
    checkBudget("skin joints", joints, MAX_GLTF_LAYOUTS);
    for (const index of links) gltfIndex(nodes, index, "joint");
    if (skin?.inverseBindMatrices !== undefined &&
        gltfIndex(accessors, skin.inverseBindMatrices, "inverse bind matrices").count < links.length) {
      throw new Error("GLB inverse bind matrices do not cover the skin's joints");
    }
  }
  const rawAnimations = asArray(root.animations);
  checkBudget("animations", rawAnimations.length, 128);
  let channels = 0;
  for (const raw of rawAnimations) {
    const animation = asRecord(raw);
    const samplers = asArray(animation?.samplers);
    const tracks = asArray(animation?.channels);
    channels += tracks.length;
    checkBudget("animation channels", channels, MAX_GLTF_LAYOUTS);
    checkBudget("animation samplers", samplers.length, MAX_GLTF_LAYOUTS);
    for (const track of tracks) {
      const sampler = asRecord(gltfIndex(samplers, asRecord(track)?.sampler, "animation sampler"));
      reserve(gltfIndex(accessors, sampler?.input, "animation time accessor").decodedBytes);
      reserve(gltfIndex(accessors, sampler?.output, "animation value accessor").decodedBytes);
    }
  }

  const images = asArray(root.images);
  const textures = asArray(root.textures);
  checkBudget("textures", textures.length, MAX_GLTF_TEXTURES);
  checkBudget("texture images", images.length, MAX_GLTF_TEXTURES);
  const uses = new Uint32Array(images.length);
  for (const raw of textures) {
    const texture = asRecord(raw);
    const webp = asRecord(asRecord(texture?.extensions)?.EXT_texture_webp);
    for (const source of new Set([texture?.source, webp?.source])) {
      if (source === undefined) continue;
      if (!validIndex(source, images.length)) throw new Error("Invalid GLB texture image reference");
      uses[source]!++;
    }
  }
  let pixels = 0;
  let decodedTextureBytes = 0;
  for (const [index, raw] of images.entries()) {
    const image = asRecord(raw);
    const imageBytes = image?.uri !== undefined ? offlineDataBytes(image.uri, "image")
      : gltfIndex(views, image?.bufferView, "image buffer view").data;
    const { width, height, bytesPerPixel } = readGlbTextureDimensions(imageBytes);
    if (width === 0 || height === 0) throw new Error("Invalid GLB texture dimensions");
    checkBudget("texture dimension", Math.max(width, height), MAX_GLTF_TEXTURE_DIMENSION);
    const pixelCount = width * height * Math.max(1, uses[index]!);
    pixels += pixelCount;
    decodedTextureBytes += pixelCount * bytesPerPixel;
    checkBudget("decoded texture pixels", pixels, MAX_GLTF_TEXTURE_PIXELS);
    checkBudget("decoded texture bytes", decodedTextureBytes, MAX_GLTF_TEXTURE_BYTES);
  }
  return { root, binBytes, nodes, roots };
}

/**
 * Parses a self-contained glTF 2.0 binary (.glb) buffer into world-space triangles,
 * material colors, and bounding sphere for interactive 3D turntable preview.
 */
export function parseGlbTrianglesForViewer(
  bytes: Uint8Array,
  opts?: { maxTriangles?: number },
): ParsedGlbViewerScene {
  const requestedMax = opts?.maxTriangles ?? DEFAULT_MAX_TRIANGLES;
  const maxTriangles = Number.isFinite(requestedMax)
    ? Math.max(1, Math.min(MAX_PROCESSED_TRIANGLES, Math.floor(requestedMax)))
    : DEFAULT_MAX_TRIANGLES;
  const { root, binBytes, nodes, roots } = preflightGlbForViewer(bytes);
  if (!binBytes) throw new Error("GLB contains no embedded binary geometry chunk");
  const bufferViews = asArray(root.bufferViews);
  const accessors = asArray(root.accessors);
  const materials = asArray(root.materials);
  const meshes = asArray(root.meshes);
  const binLength = binBytes.byteLength;
  const binDv = new DataView(binBytes.buffer, binBytes.byteOffset, binBytes.byteLength);

  const layout = (acc: Record<string, unknown>, itemBytes: number): AccessorLayout | null => {
    const { count, bufferView, byteOffset: accessorOffset = 0, sparse } = acc;
    if (sparse !== undefined || !validIndex(count, binLength + 1) || count === 0 ||
        !validIndex(bufferView, bufferViews.length)) return null;
    const bv = asRecord(bufferViews[bufferView]);
    if (!bv || (bv.buffer !== undefined && bv.buffer !== 0)) return null;
    const { byteOffset: bufferOffset = 0, byteLength, byteStride: stride = itemBytes } = bv;
    if (!validIndex(bufferOffset, binLength + 1) || !validIndex(byteLength, binLength + 1) ||
        !validIndex(accessorOffset, byteLength) || !validIndex(stride, binLength + 1) ||
        stride < itemBytes || bufferOffset + byteLength > binLength ||
        accessorOffset + (count - 1) * stride + itemBytes > byteLength) return null;
    return { offset: bufferOffset + accessorOffset, count, stride, itemBytes };
  };

  const geometryByMesh = new Map<number, MeshGeometry>();
  const instances: Array<{ geometry: MeshGeometry; worldMat: Mat4 }> = [];
  let primitiveVisits = 0;
  let vertexCount = 0;
  let indexCount = 0;
  let totalTriangles = 0;
  let sawDracoPrimitive = false;
  const queueMesh = (meshIndex: number, worldMat: Mat4) => {
    const definitions = asArray(asRecord(meshes[meshIndex])?.primitives);
    primitiveVisits += definitions.length;
    checkBudget("mesh primitives", primitiveVisits, MAX_PRIMITIVE_VISITS);
    let geometry = geometryByMesh.get(meshIndex);
    if (!geometry) {
      geometry = { primitives: [], vertexCount: 0, indexCount: 0, triangleCount: 0 };
      for (const definition of definitions) {
        const prim = asRecord(definition);
        if (!prim || (prim.mode ?? 4) !== 4) continue;
        if (asRecord(asRecord(prim.extensions)?.KHR_draco_mesh_compression)) {
          sawDracoPrimitive = true;
        }
        const positionIndex = asRecord(prim.attributes)?.POSITION;
        const position = validIndex(positionIndex, accessors.length) ? asRecord(accessors[positionIndex]) : undefined;
        if (position?.componentType !== 5126 || position.type !== "VEC3") continue;
        const positions = layout(position, 12);
        if (!positions) continue;
        let indices: AccessorLayout | null = null;
        if (prim.indices !== undefined) {
          const acc = validIndex(prim.indices, accessors.length) ? asRecord(accessors[prim.indices]) : undefined;
          if (acc?.type !== "SCALAR") continue;
          const bytes = acc.componentType === 5121 ? 1 : acc.componentType === 5123 ? 2 : acc.componentType === 5125 ? 4 : 0;
          if (bytes === 0) continue;
          indices = layout(acc, bytes);
          if (!indices) continue;
        }
        const elements = indices?.count ?? positions.count;
        if (elements < 3 || elements % 3 !== 0) continue;
        const triangleCount = elements / 3;
        const material = validIndex(prim.material, materials.length) ? prim.material : undefined;
        geometry.primitives.push({ positions, indices, triangleCount, material });
        geometry.vertexCount += positions.count;
        geometry.indexCount += indices?.count ?? 0;
        geometry.triangleCount += triangleCount;
      }
      geometryByMesh.set(meshIndex, geometry);
    }
    // Count every mesh instance even when they share binary accessors. No vertex
    // or index data is read until all geometry has passed the aggregate budget.
    vertexCount += geometry.vertexCount;
    indexCount += geometry.indexCount;
    totalTriangles += geometry.triangleCount;
    checkBudget("transformed vertices", vertexCount, MAX_TRANSFORMED_VERTICES);
    checkBudget("decoded indices", indexCount, MAX_PROCESSED_INDICES);
    checkBudget("processed triangles", totalTriangles, MAX_PROCESSED_TRIANGLES);
    instances.push({ geometry, worldMat });
  };

  const visit = (index: number, parentMat: Mat4) => {
    const node = nodes[index]!;
    const worldMat = mulMat4(parentMat, nodeLocalMatrix(node.spec));
    if (node.mesh !== undefined) queueMesh(node.mesh, worldMat);
    for (const child of node.children) visit(child, worldMat);
  };
  const identity = identityMat4();
  if (nodes.length === 0) {
    checkBudget("mesh instances", meshes.length, MAX_NODE_VISITS);
    for (let i = 0; i < meshes.length; i++) queueMesh(i, identity);
  } else {
    for (const index of roots) visit(index, identity);
  }

  const resolveMaterialColors = (
    matIdx: number | undefined,
  ): { colorRgb: [number, number, number]; emissiveRgb: [number, number, number] } => {
    const mat = matIdx !== undefined ? asRecord(materials[matIdx]) : undefined;
    const pbr = asRecord(mat?.pbrMetallicRoughness);
    const bcf = asArray(pbr?.baseColorFactor);
    const colorRgb: [number, number, number] =
      bcf.length >= 3 && bcf.slice(0, 3).every((n) => typeof n === "number")
        ? [
            linearToSrgbByte(bcf[0] as number),
            linearToSrgbByte(bcf[1] as number),
            linearToSrgbByte(bcf[2] as number),
          ]
        : [194, 206, 224];
    const em = asArray(mat?.emissiveFactor);
    const emissiveRgb: [number, number, number] =
      em.length >= 3 && em.slice(0, 3).every((n) => typeof n === "number")
        ? [
            linearToSrgbByte(em[0] as number),
            linearToSrgbByte(em[1] as number),
            linearToSrgbByte(em[2] as number),
          ]
        : [0, 0, 0];
    return { colorRgb, emissiveRgb };
  };

  const triangles: ParsedGlbTriangle[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  const includePoint = (p: Vec3) => {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[2] < minZ) minZ = p[2];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
    if (p[2] > maxZ) maxZ = p[2];
  };

  for (const { geometry, worldMat } of instances) {
    for (const { positions, indices, triangleCount, material } of geometry.primitives) {
      const transformed: Vec3[] = new Array(positions.count);
      for (let i = 0; i < positions.count; i++) {
        const offset = positions.offset + i * positions.stride;
        const point = transformPoint(worldMat, [
          binDv.getFloat32(offset, true),
          binDv.getFloat32(offset + 4, true),
          binDv.getFloat32(offset + 8, true),
        ]);
        if (!point.every(Number.isFinite)) throw new Error("GLB contains a non-finite transformed vertex");
        transformed[i] = point;
      }
      const vertexAt = (i: number): Vec3 => {
        if (!indices) return transformed[i]!;
        const offset = indices.offset + i * indices.stride;
        const index = indices.itemBytes === 1 ? binDv.getUint8(offset)
          : indices.itemBytes === 2 ? binDv.getUint16(offset, true) : binDv.getUint32(offset, true);
        const vertex = transformed[index];
        if (!vertex) throw new Error("GLB triangle index is out of bounds");
        return vertex;
      };
      const { colorRgb, emissiveRgb } = resolveMaterialColors(material);
      for (let t = 0; t < triangleCount; t++) {
        const a = vertexAt(t * 3);
        const b = vertexAt(t * 3 + 1);
        const c = vertexAt(t * 3 + 2);
        includePoint(a);
        includePoint(b);
        includePoint(c);
        if (triangles.length < maxTriangles) {
          triangles.push({
            a,
            b,
            c,
            normal: faceNormal(a, b, c),
            colorRgb,
            emissiveRgb,
          });
        }
      }
    }
  }

  if (triangles.length === 0 || !Number.isFinite(minX)) {
    if (sawDracoPrimitive || glbMetadataFromRoot(root).hasDraco) {
      throw new Error(
        "该 3D 模型使用了 Draco 压缩，Canvas2D 兼容模式暂不支持解码，请在支持 WebGL 的环境中预览",
      );
    }
    throw new Error("GLB contains no renderable triangle geometry");
  }

  const size: Vec3 = [maxX - minX, maxY - minY, maxZ - minZ];
  const center: Vec3 = [minX + size[0] * 0.5, minY + size[1] * 0.5, minZ + size[2] * 0.5];
  const radius = Math.max(0.05, Math.hypot(size[0], size[1], size[2]) * 0.5);
  if (!Number.isFinite(radius)) throw new Error("GLB contains non-finite bounds");

  return {
    triangles,
    totalTriangles,
    truncated: triangles.length < totalTriangles,
    meshCount: meshes.length,
    materialCount: materials.length,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      size,
      center,
      radius,
    },
  };
}

/**
 * Alias preserved for compatibility with tests and callers referencing `parseGlbForViewer`.
 */
export const parseGlbForViewer = parseGlbTrianglesForViewer;

export interface GlbTurntableViewerCallbacks {
  onSceneLoaded?: (scene: ParsedGlbViewerScene) => void;
  onError?: (error: Error) => void;
}

/**
 * Interactive Canvas2D 3D Turntable Viewer with pointer orbit, wheel zoom,
 * auto-spin, wireframe overlay, studio ground grid, and deterministic cleanup.
 */
export class GlbTurntableViewer {
  private readonly canvas: HTMLCanvasElement;
  private readonly callbacks: GlbTurntableViewerCallbacks;
  private scene: ParsedGlbViewerScene | null = null;
  private yaw = -0.65;
  private pitch = 0.42;
  private distance = 2.85;
  private autoSpin = false;
  private wireframe = false;
  private paused = false;
  private dragging = false;
  private activePointerId: number | null = null;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private rafId: number | null = null;
  private lastFrameTs = 0;
  private disposed = false;

  private readonly onPointerDown = (ev: PointerEvent) => {
    if (this.disposed || !this.scene) return;
    this.dragging = true;
    this.activePointerId = ev.pointerId;
    this.lastPointerX = ev.clientX;
    this.lastPointerY = ev.clientY;
    try {
      this.canvas.setPointerCapture(ev.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture.
    }
  };

  private readonly onPointerMove = (ev: PointerEvent) => {
    if (!this.dragging || ev.pointerId !== this.activePointerId) return;
    const dx = ev.clientX - this.lastPointerX;
    const dy = ev.clientY - this.lastPointerY;
    this.lastPointerX = ev.clientX;
    this.lastPointerY = ev.clientY;
    this.yaw += dx * 0.011;
    this.pitch = Math.max(-1.32, Math.min(1.32, this.pitch + dy * 0.009));
    this.renderFrame();
  };

  private readonly onPointerUp = (ev: PointerEvent) => {
    if (ev.pointerId !== this.activePointerId) return;
    this.dragging = false;
    this.activePointerId = null;
    try {
      if (this.canvas.hasPointerCapture(ev.pointerId)) {
        this.canvas.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // Ignore release errors.
    }
  };

  private readonly onWheel = (ev: WheelEvent) => {
    if (this.disposed || !this.scene) return;
    ev.preventDefault();
    const factor = ev.deltaY > 0 ? 1.09 : 0.92;
    this.distance = Math.max(1.45, Math.min(6.2, this.distance * factor));
    this.renderFrame();
  };

  private readonly onVisibilityChange = () => {
    if (this.canvas.ownerDocument?.hidden) {
      this.stopLoop();
    } else if (!this.paused && this.scene) {
      this.renderFrame();
      this.ensureLoop();
    }
  };

  constructor(canvas: HTMLCanvasElement, callbacks: GlbTurntableViewerCallbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("pointercancel", this.onPointerUp);
    this.canvas.addEventListener("wheel", this.onWheel, { passive: false });
    this.canvas.ownerDocument?.addEventListener?.("visibilitychange", this.onVisibilityChange);
  }

  loadGlbDataUrl(dataUrl: string): ParsedGlbViewerScene | null {
    try {
      const bytes = decodeGlbDataUrl(dataUrl);
      return this.loadGlbBytes(bytes);
    } catch (err) {
      this.clear();
      this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      return null;
    }
  }

  loadGlbBytes(bytes: Uint8Array): ParsedGlbViewerScene | null {
    if (this.disposed) return null;
    try {
      const parsed = parseGlbTrianglesForViewer(bytes);
      this.scene = parsed;
      this.resetView();
      this.callbacks.onSceneLoaded?.(parsed);
      this.ensureLoop();
      this.renderFrame();
      return parsed;
    } catch (err) {
      this.clear();
      this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      return null;
    }
  }

  setAutoSpin(enabled: boolean): void {
    this.autoSpin = enabled;
    if (enabled && this.scene && !this.paused) {
      this.ensureLoop();
    } else if (!enabled) {
      this.stopLoop();
    }
  }

  getAutoSpin(): boolean {
    return this.autoSpin;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      this.stopLoop();
    } else if (!paused && this.scene) {
      this.renderFrame();
      this.ensureLoop();
    }
  }

  isLoopRunning(): boolean {
    return this.rafId !== null;
  }

  setWireframe(enabled: boolean): void {
    this.wireframe = enabled;
    this.renderFrame();
  }

  getWireframe(): boolean {
    return this.wireframe;
  }

  resetView(): void {
    this.yaw = -0.65;
    this.pitch = 0.42;
    this.distance = 2.85;
    this.renderFrame();
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  clear(): void {
    this.stopLoop();
    const pointerId = this.activePointerId;
    if (pointerId !== null && this.canvas.hasPointerCapture(pointerId)) {
      this.canvas.releasePointerCapture(pointerId);
    }
    this.scene = null;
    this.dragging = false;
    this.activePointerId = null;
    const ctx = this.canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
    this.canvas.removeEventListener("pointerdown", this.onPointerDown);
    this.canvas.removeEventListener("pointermove", this.onPointerMove);
    this.canvas.removeEventListener("pointerup", this.onPointerUp);
    this.canvas.removeEventListener("pointercancel", this.onPointerUp);
    this.canvas.removeEventListener("wheel", this.onWheel);
    this.canvas.ownerDocument?.removeEventListener?.("visibilitychange", this.onVisibilityChange);
  }

  private ensureLoop(): void {
    if (this.disposed || this.paused || this.canvas.ownerDocument?.hidden ||
      !this.autoSpin || !this.scene || this.rafId !== null) return;
    this.lastFrameTs = performance.now();
    const tick = (now: number) => {
      this.rafId = null;
      if (this.disposed || this.paused || this.canvas.ownerDocument?.hidden || !this.scene) return;
      const dt = Math.min(0.08, Math.max(0, (now - this.lastFrameTs) / 1000));
      this.lastFrameTs = now;
      if (this.autoSpin && !this.dragging) {
        this.yaw += dt * 0.62;
        this.renderFrame();
      }
      if (this.autoSpin && !this.paused) {
        this.rafId = requestAnimationFrame(tick);
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  renderFrame(): void {
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    const cssW = this.canvas.clientWidth || this.canvas.width || 480;
    const cssH = this.canvas.clientHeight || this.canvas.height || 360;
    const dpr = Math.min(1.5, typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
    const targetW = Math.max(1, Math.round(cssW * dpr));
    const targetH = Math.max(1, Math.round(cssH * dpr));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    ctx.save();
    ctx.scale(dpr, dpr);

    // Studio radial backdrop
    const bg = ctx.createRadialGradient(cssW * 0.5, cssH * 0.42, 20, cssW * 0.5, cssH * 0.5, Math.max(cssW, cssH) * 0.72);
    bg.addColorStop(0, "#1c2436");
    bg.addColorStop(1, "#0d111a");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, cssW, cssH);

    const scene = this.scene;
    if (!scene) {
      ctx.restore();
      return;
    }

    const { center, radius, min } = scene.bounds;
    const normScale = 1 / radius;
    const cosY = Math.cos(this.yaw);
    const sinY = Math.sin(this.yaw);
    const cosP = Math.cos(this.pitch);
    const sinP = Math.sin(this.pitch);
    const fov = Math.min(cssW, cssH) * 0.92;
    const cx = cssW * 0.5;
    const cy = cssH * 0.52;
    const camDist = this.distance;

    const toCam = (p: Vec3): Vec3 => {
      const lx = (p[0] - center[0]) * normScale;
      const ly = (p[1] - center[1]) * normScale;
      const lz = (p[2] - center[2]) * normScale;
      const rx = lx * cosY + lz * sinY;
      const rz = -lx * sinY + lz * cosY;
      const py = ly * cosP - rz * sinP;
      const pz = ly * sinP + rz * cosP;
      return [rx, py, pz + camDist];
    };

    const project = (c: Vec3): [number, number] => {
      const z = Math.max(0.18, c[2]);
      return [cx + (c[0] * fov) / z, cy - (c[1] * fov) / z];
    };

    // Subtle 3D turntable ground grid beneath model minY
    const floorY = min[1] - 0.02 * radius;
    const gridHalf = radius * 1.45;
    const gridSteps = 6;
    ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = -gridSteps; i <= gridSteps; i++) {
      const t = (i / gridSteps) * gridHalf;
      const xA = toCam([center[0] - gridHalf, floorY, center[2] + t]);
      const xB = toCam([center[0] + gridHalf, floorY, center[2] + t]);
      if (xA[2] > 0.2 && xB[2] > 0.2) {
        const pA = project(xA);
        const pB = project(xB);
        ctx.moveTo(pA[0], pA[1]);
        ctx.lineTo(pB[0], pB[1]);
      }
      const zA = toCam([center[0] + t, floorY, center[2] - gridHalf]);
      const zB = toCam([center[0] + t, floorY, center[2] + gridHalf]);
      if (zA[2] > 0.2 && zB[2] > 0.2) {
        const pA = project(zA);
        const pB = project(zB);
        ctx.moveTo(pA[0], pA[1]);
        ctx.lineTo(pB[0], pB[1]);
      }
    }
    ctx.stroke();

    // Key & rim directional lights in camera space
    const keyL: Vec3 = [0.46, 0.72, -0.52];
    const rimL: Vec3 = [-0.55, 0.25, 0.79];

    const drawList: Array<{
      depth: number;
      pa: [number, number];
      pb: [number, number];
      pc: [number, number];
      fill: string;
    }> = [];

    for (const tri of scene.triangles) {
      const ca = toCam(tri.a);
      const cb = toCam(tri.b);
      const cc = toCam(tri.c);
      if (ca[2] <= 0.2 && cb[2] <= 0.2 && cc[2] <= 0.2) continue;
      const depth = (ca[2] + cb[2] + cc[2]) / 3;

      // Rotate normal to camera space
      const n = tri.normal;
      const rnx = n[0] * cosY + n[2] * sinY;
      const rnz = -n[0] * sinY + n[2] * cosY;
      const pny = n[1] * cosP - rnz * sinP;
      const pnz = n[1] * sinP + rnz * cosP;

      const ndl = Math.max(0, rnx * keyL[0] + pny * keyL[1] + pnz * keyL[2]);
      const backNdl = Math.max(0, -(rnx * keyL[0] + pny * keyL[1] + pnz * keyL[2])) * 0.35;
      const rim = Math.max(0, rnx * rimL[0] + pny * rimL[1] + pnz * rimL[2]) * 0.22;
      const light = 0.28 + Math.max(ndl, backNdl) * 0.74 + rim;

      const r = Math.min(255, Math.round(tri.colorRgb[0] * light + tri.emissiveRgb[0] * 0.85));
      const g = Math.min(255, Math.round(tri.colorRgb[1] * light + tri.emissiveRgb[1] * 0.85));
      const b = Math.min(255, Math.round(tri.colorRgb[2] * light + tri.emissiveRgb[2] * 0.85));

      drawList.push({
        depth,
        pa: project(ca),
        pb: project(cb),
        pc: project(cc),
        fill: `rgb(${r},${g},${b})`,
      });
    }

    // Painter's algorithm (far to near)
    drawList.sort((u, v) => v.depth - u.depth);

    ctx.lineJoin = "round";
    for (const item of drawList) {
      ctx.beginPath();
      ctx.moveTo(item.pa[0], item.pa[1]);
      ctx.lineTo(item.pb[0], item.pb[1]);
      ctx.lineTo(item.pc[0], item.pc[1]);
      ctx.closePath();
      if (this.wireframe) {
        ctx.fillStyle = "rgba(56, 189, 248, 0.08)";
        ctx.fill();
        ctx.strokeStyle = "rgba(56, 189, 248, 0.78)";
        ctx.lineWidth = 0.85;
        ctx.stroke();
      } else {
        ctx.fillStyle = item.fill;
        ctx.fill();
        ctx.strokeStyle = item.fill;
        ctx.lineWidth = 0.55;
        ctx.stroke();
      }
    }

    ctx.restore();
  }
}

export const GLB_WEBGL_BUNDLE_FILENAME = "glb-webgl.js";
export const GLB_WEBGL_GLOBAL_KEY = "__PRESSMAKE_GLB_WEBGL__";

export type GlbLightingPreset = "studio" | "warm" | "neutral";

export interface GlbAnimationClipInfo {
  index: number;
  name: string;
  durationSec: number;
}

export interface GlbViewerDiagnostics {
  minY: number;
  grounded: boolean;
  hasDraco: boolean;
  hasBlendAlpha: boolean;
}

export interface GlbViewerBounds {
  min: Vec3;
  max: Vec3;
  size: Vec3;
  center: Vec3;
  radius: number;
}

export interface GlbViewerSceneInfo {
  renderer: "webgl" | "canvas2d";
  meshCount: number;
  materialCount: number;
  totalTriangles: number;
  truncated: boolean;
  textureCount: number;
  animations: GlbAnimationClipInfo[];
  bounds: GlbViewerBounds;
  diagnostics: GlbViewerDiagnostics;
}

export interface GlbWebGlViewerCallbacks {
  onSceneLoaded?: (scene: GlbViewerSceneInfo) => void;
  onError?: (error: Error) => void;
  onAnimationTick?: (timeSec: number, durationSec: number) => void;
  onContextLost?: () => void;
}

export interface GlbWebGlViewer {
  loadGlbBytes(bytes: Uint8Array): Promise<GlbViewerSceneInfo>;
  loadGlbDataUrl(dataUrl: string): Promise<GlbViewerSceneInfo>;
  setAutoSpin(enabled: boolean): void;
  getAutoSpin(): boolean;
  setWireframe(enabled: boolean): void;
  getWireframe(): boolean;
  setLightingPreset(preset: GlbLightingPreset): void;
  getLightingPreset(): GlbLightingPreset;
  setAnimationClip(index: number | null): void;
  getAnimationClip(): number | null;
  setAnimationPlaying(playing: boolean): void;
  isAnimationPlaying(): boolean;
  seekAnimation(timeSec: number): void;
  resetView(): void;
  resize(): void;
  setPaused?(paused: boolean): void;
  isLoopRunning?(): boolean;
  clear(): void;
  dispose(): void;
}

export interface GlbWebGlBundleApi {
  version: 1;
  isWebGlAvailable(): boolean;
  createWebGlGlbViewer(canvas: HTMLCanvasElement, callbacks?: GlbWebGlViewerCallbacks): GlbWebGlViewer;
}

export interface GlbViewerMetadata {
  textureCount: number;
  animations: GlbAnimationClipInfo[];
  hasDraco: boolean;
  hasBlendAlpha: boolean;
}

/**
 * Lightweight bounds-checked GLB JSON chunk inspection used by both WebGL and
 * Canvas2D fallback paths to report texture count, animation clips, and diagnostics.
 */
export function inspectGlbViewerMetadata(bytes: Uint8Array): GlbViewerMetadata {
  const empty: GlbViewerMetadata = {
    textureCount: 0,
    animations: [],
    hasDraco: false,
    hasBlendAlpha: false,
  };
  if (bytes.byteLength < 20) return empty;
  try {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, true) !== GLB_MAGIC || dv.getUint32(4, true) !== GLB_VERSION_2) {
      return empty;
    }
    const totalLen = dv.getUint32(8, true);
    if (totalLen < 20 || totalLen > bytes.byteLength) return empty;
    const chunkLen = dv.getUint32(12, true);
    const chunkType = dv.getUint32(16, true);
    if (
      chunkType !== CHUNK_TYPE_JSON ||
      chunkLen % 4 !== 0 ||
      chunkLen > MAX_GLB_VIEWER_JSON_BYTES ||
      20 + chunkLen > totalLen
    ) {
      return empty;
    }
    const jsonBytes = bytes.subarray(20, 20 + chunkLen);
    const root = asRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes)));
    if (!root) return empty;

    return glbMetadataFromRoot(root);
  } catch {
    return empty;
  }
}

export function glbMetadataFromRoot(root: Record<string, unknown>): GlbViewerMetadata {
  const textures = asArray(root.textures);
  const materials = asArray(root.materials);
  const accessors = asArray(root.accessors);
  const rawAnimations = asArray(root.animations);
  const extensionsUsed = asArray(root.extensionsUsed);
  const extensionsRequired = asArray(root.extensionsRequired);

  const hasDraco =
    extensionsUsed.includes("KHR_draco_mesh_compression") ||
    extensionsRequired.includes("KHR_draco_mesh_compression");
  const hasBlendAlpha = materials.some((mat) => asRecord(mat)?.alphaMode === "BLEND");

  const animations: GlbAnimationClipInfo[] = rawAnimations.map((raw, index) => {
    const anim = asRecord(raw);
    const rawName = typeof anim?.name === "string" ? anim.name.trim() : "";
    let durationSec = 0;
    for (const rawSampler of asArray(anim?.samplers)) {
      const sampler = asRecord(rawSampler);
      const inputIdx = sampler?.input;
      if (!validIndex(inputIdx, accessors.length)) continue;
      const acc = asRecord(accessors[inputIdx]);
      const maxVals = asArray(acc?.max);
      const maxT = maxVals[0];
      if (typeof maxT === "number" && Number.isFinite(maxT) && maxT > durationSec) {
        durationSec = maxT;
      }
    }
    return {
      index,
      name: rawName || `Clip ${index + 1}`,
      durationSec,
    };
  });

  return {
    textureCount: textures.length,
    animations,
    hasDraco,
    hasBlendAlpha,
  };
}

export interface LoadGlbWebGlBundleOptions {
  scriptUrl?: string;
  timeoutMs?: number;
}

let cachedGlbWebGlBundlePromise: Promise<GlbWebGlBundleApi | null> | null = null;

function readGlobalGlbWebGlBundle(): GlbWebGlBundleApi | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as Record<string, unknown>)[GLB_WEBGL_GLOBAL_KEY];
  if (
    candidate &&
    typeof candidate === "object" &&
    (candidate as GlbWebGlBundleApi).version === 1 &&
    typeof (candidate as GlbWebGlBundleApi).isWebGlAvailable === "function" &&
    typeof (candidate as GlbWebGlBundleApi).createWebGlGlbViewer === "function"
  ) {
    return candidate as GlbWebGlBundleApi;
  }
  return null;
}

/**
 * Lazily injects `./glb-webgl.js` under `script-src 'self'` using a cached
 * singleton promise. Resolves to `null` on failure/timeout instead of throwing.
 */
export function loadGlbWebGlBundle(
  options: LoadGlbWebGlBundleOptions = {},
): Promise<GlbWebGlBundleApi | null> {
  const existing = readGlobalGlbWebGlBundle();
  if (existing) return Promise.resolve(existing);

  if (typeof window === "undefined" || typeof document === "undefined" || !document.head) {
    return Promise.resolve(null);
  }

  const defaultUrl = `./${GLB_WEBGL_BUNDLE_FILENAME}`;
  const scriptUrl = options.scriptUrl ?? defaultUrl;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const useDefaultCache = scriptUrl === defaultUrl;

  if (useDefaultCache && cachedGlbWebGlBundlePromise) {
    return cachedGlbWebGlBundlePromise;
  }

  const promise = new Promise<GlbWebGlBundleApi | null>((resolve) => {
    const script = document.createElement("script");
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (api: GlbWebGlBundleApi | null, removeScript: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      script.removeEventListener("load", onLoad);
      script.removeEventListener("error", onError);
      if (removeScript) {
        script.remove();
      }
      if (!api && useDefaultCache && cachedGlbWebGlBundlePromise === promise) {
        cachedGlbWebGlBundlePromise = null;
      }
      resolve(api);
    };

    const onLoad = () => {
      const loaded = readGlobalGlbWebGlBundle();
      finish(loaded, !loaded);
    };

    const onError = () => {
      finish(null, true);
    };

    script.src = scriptUrl;
    script.async = true;
    script.dataset.pressmakeGlbWebgl = "1";
    script.addEventListener("load", onLoad);
    script.addEventListener("error", onError);

    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => finish(null, true), timeoutMs);
    }

    document.head.appendChild(script);
  });

  if (useDefaultCache) {
    cachedGlbWebGlBundlePromise = promise;
  }
  return promise;
}

export interface AdaptiveGlbViewerCallbacks {
  onSceneLoaded?: (scene: GlbViewerSceneInfo) => void;
  onError?: (error: Error) => void;
  onAnimationTick?: (timeSec: number, durationSec: number) => void;
  onRendererChange?: (renderer: "webgl" | "canvas2d", reason?: string) => void;
}

export interface AdaptiveGlbViewerOptions {
  loadBundle?: (options?: LoadGlbWebGlBundleOptions) => Promise<GlbWebGlBundleApi | null>;
  preferWebGl?: boolean;
}

/**
 * Adaptive GLB Viewer that lazily upgrades to Three.js PBR WebGL on a dedicated
 * sibling `<canvas class="lightbox-glb-webgl-canvas hidden">` (never calling
 * `getContext("webgl2")` on the 2D fallback canvas) and seamlessly falls back
 * to `GlbTurntableViewer` on WebGL unavailability, bundle failure, or context loss.
 */
export class AdaptiveGlbViewer {
  private readonly canvas2d: HTMLCanvasElement;
  private readonly callbacks: AdaptiveGlbViewerCallbacks;
  private readonly loadBundleFn: (options?: LoadGlbWebGlBundleOptions) => Promise<GlbWebGlBundleApi | null>;
  private readonly preferWebGl: boolean;

  private webglCanvas: HTMLCanvasElement | null = null;
  private webglViewer: GlbWebGlViewer | null = null;
  private canvas2dViewer: GlbTurntableViewer | null = null;
  private activeRenderer: "webgl" | "canvas2d" | null = null;
  private webglDisabledDueToContextLoss = false;
  private lastLoadedBytes: Uint8Array | null = null;
  private loadSeq = 0;
  private disposed = false;

  private autoSpin = false;
  private wireframe = false;
  private paused = false;
  private lightingPreset: GlbLightingPreset = "studio";
  private animationClip: number | null = 0;
  private animationPlaying = true;

  constructor(
    canvas2d: HTMLCanvasElement,
    callbacks: AdaptiveGlbViewerCallbacks = {},
    options: AdaptiveGlbViewerOptions = {},
  ) {
    this.canvas2d = canvas2d;
    this.callbacks = callbacks;
    this.loadBundleFn = options.loadBundle ?? loadGlbWebGlBundle;
    this.preferWebGl = options.preferWebGl ?? true;
  }

  getActiveRenderer(): "webgl" | "canvas2d" | null {
    return this.activeRenderer;
  }

  getWebGlCanvas(): HTMLCanvasElement | null {
    return this.webglCanvas;
  }

  async loadGlbDataUrl(dataUrl: string): Promise<GlbViewerSceneInfo | null> {
    if (this.disposed) return null;
    try {
      const bytes = decodeGlbDataUrl(dataUrl);
      return await this.loadGlbBytes(bytes);
    } catch (err) {
      this.clear();
      this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      return null;
    }
  }

  async loadGlbBytes(bytes: Uint8Array): Promise<GlbViewerSceneInfo | null> {
    if (this.disposed) return null;
    const seq = ++this.loadSeq;
    try {
      preflightGlbForViewer(bytes);
    } catch (err) {
      this.clear();
      this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      return null;
    }
    this.lastLoadedBytes = bytes;

    let fallbackReason: string | undefined;

    if (this.preferWebGl && !this.webglDisabledDueToContextLoss) {
      const bundle = await this.safeLoadBundle();
      if (this.disposed || seq !== this.loadSeq) return null;

      if (!bundle) {
        fallbackReason = "webgl-bundle-unavailable";
      } else if (!this.webglViewer && !bundle.isWebGlAvailable()) {
        fallbackReason = "webgl-unavailable";
      } else if (!this.canvas2d.parentElement) {
        fallbackReason = "missing-canvas-parent";
      } else {
        try {
          const viewer = this.ensureWebGlViewer(bundle);
          if (viewer) {
            this.showWebGlCanvas();
            viewer.resize();
            const info = await viewer.loadGlbBytes(bytes);
            if (this.disposed || seq !== this.loadSeq) return null;
            this.canvas2dViewer?.clear();
            this.animationClip = info.animations.length > 0 ? 0 : null;
            this.setActiveRenderer("webgl");
            this.callbacks.onSceneLoaded?.(info);
            return info;
          }
          fallbackReason = "webgl-init-failed";
        } catch (err) {
          if (this.disposed || seq !== this.loadSeq) return null;
          this.teardownWebGlViewer();
          fallbackReason = err instanceof Error ? err.message : String(err);
        }
      }
    } else if (this.webglDisabledDueToContextLoss) {
      fallbackReason = "webglcontextlost";
    } else {
      fallbackReason = "webgl-disabled";
    }

    return this.loadWithCanvas2d(bytes, fallbackReason);
  }

  setAutoSpin(enabled: boolean): void {
    this.autoSpin = enabled;
    this.webglViewer?.setAutoSpin(enabled);
    this.canvas2dViewer?.setAutoSpin(enabled);
  }

  getAutoSpin(): boolean {
    return this.autoSpin;
  }

  setWireframe(enabled: boolean): void {
    this.wireframe = enabled;
    this.webglViewer?.setWireframe(enabled);
    this.canvas2dViewer?.setWireframe(enabled);
  }

  getWireframe(): boolean {
    return this.wireframe;
  }

  setLightingPreset(preset: GlbLightingPreset): void {
    this.lightingPreset = preset;
    this.webglViewer?.setLightingPreset(preset);
  }

  getLightingPreset(): GlbLightingPreset {
    return this.lightingPreset;
  }

  setAnimationClip(index: number | null): void {
    this.animationClip = index;
    this.webglViewer?.setAnimationClip(index);
  }

  getAnimationClip(): number | null {
    return this.animationClip;
  }

  setAnimationPlaying(playing: boolean): void {
    this.animationPlaying = playing;
    this.webglViewer?.setAnimationPlaying(playing);
  }

  isAnimationPlaying(): boolean {
    return this.animationPlaying;
  }

  seekAnimation(timeSec: number): void {
    this.webglViewer?.seekAnimation(timeSec);
  }

  resetView(): void {
    if (this.activeRenderer === "webgl") {
      this.webglViewer?.resetView();
    } else {
      this.canvas2dViewer?.resetView();
    }
  }

  resize(): void {
    if (this.paused) return;
    if (this.activeRenderer === "webgl") {
      this.webglViewer?.resize();
    } else if (this.activeRenderer === "canvas2d") {
      this.canvas2dViewer?.renderFrame();
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.webglViewer?.setPaused?.(paused);
    this.canvas2dViewer?.setPaused(paused);
  }

  isLoopRunning(): boolean {
    if (this.activeRenderer === "webgl") {
      return Boolean(this.webglViewer?.isLoopRunning?.());
    }
    if (this.activeRenderer === "canvas2d") {
      return Boolean(this.canvas2dViewer?.isLoopRunning());
    }
    return false;
  }

  clear(): void {
    this.loadSeq++;
    this.lastLoadedBytes = null;
    this.webglViewer?.clear();
    this.canvas2dViewer?.clear();
    this.hideWebGlCanvas();
  }

  dispose(): void {
    this.disposed = true;
    this.loadSeq++;
    this.lastLoadedBytes = null;
    this.teardownWebGlViewer();
    this.canvas2dViewer?.dispose();
    this.canvas2dViewer = null;
    this.activeRenderer = null;
  }

  private async safeLoadBundle(): Promise<GlbWebGlBundleApi | null> {
    try {
      return await this.loadBundleFn();
    } catch {
      return null;
    }
  }

  private ensureWebGlViewer(bundle: GlbWebGlBundleApi): GlbWebGlViewer | null {
    if (this.webglViewer) return this.webglViewer;
    const parent = this.canvas2d.parentElement;
    if (!parent) return null;

    const ownerDoc = this.canvas2d.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    if (!ownerDoc) return null;

    const webglCanvas = ownerDoc.createElement("canvas");
    webglCanvas.className = "lightbox-glb-canvas lightbox-glb-webgl-canvas hidden";
    webglCanvas.width = this.canvas2d.width || 520;
    webglCanvas.height = this.canvas2d.height || 360;
    parent.insertBefore(webglCanvas, this.canvas2d.nextSibling);

    try {
      const viewerCallbacks: GlbWebGlViewerCallbacks = {
        onContextLost: () => {
          this.handleWebGlContextLost();
        },
      };
      if (this.callbacks.onAnimationTick) {
        viewerCallbacks.onAnimationTick = this.callbacks.onAnimationTick;
      }
      const viewer = bundle.createWebGlGlbViewer(webglCanvas, viewerCallbacks);
      viewer.setAutoSpin(this.autoSpin);
      viewer.setWireframe(this.wireframe);
      viewer.setLightingPreset(this.lightingPreset);
      viewer.setAnimationPlaying(this.animationPlaying);
      viewer.setPaused?.(this.paused);
      this.webglCanvas = webglCanvas;
      this.webglViewer = viewer;
      return viewer;
    } catch (err) {
      webglCanvas.remove();
      throw err;
    }
  }

  private teardownWebGlViewer(): void {
    if (this.webglViewer) {
      try {
        this.webglViewer.dispose();
      } catch {
        // Ignore disposal errors when WebGL context is already lost.
      }
      this.webglViewer = null;
    }
    if (this.webglCanvas) {
      this.webglCanvas.remove();
      this.webglCanvas = null;
    }
  }

  private showWebGlCanvas(): void {
    if (this.webglCanvas) {
      this.webglCanvas.classList.remove("hidden");
    }
    this.canvas2d.classList.add("hidden");
  }

  private hideWebGlCanvas(): void {
    if (this.webglCanvas) {
      this.webglCanvas.classList.add("hidden");
    }
  }

  private showCanvas2d(): void {
    this.hideWebGlCanvas();
    this.canvas2d.classList.remove("hidden");
  }

  private setActiveRenderer(renderer: "webgl" | "canvas2d", reason?: string): void {
    const changed = this.activeRenderer !== renderer;
    this.activeRenderer = renderer;
    if (changed) {
      this.callbacks.onRendererChange?.(renderer, reason);
    }
  }

  private handleWebGlContextLost(): void {
    if (this.disposed) return;
    this.webglDisabledDueToContextLoss = true;
    const bytesToRestore = this.lastLoadedBytes;
    this.teardownWebGlViewer();
    this.showCanvas2d();
    this.setActiveRenderer("canvas2d", "webglcontextlost");
    if (bytesToRestore) {
      this.loadWithCanvas2d(bytesToRestore, "webglcontextlost");
    }
  }

  private loadWithCanvas2d(bytes: Uint8Array, reason?: string): GlbViewerSceneInfo | null {
    if (this.disposed) return null;
    this.showCanvas2d();

    let capturedError: Error | null = null;
    if (!this.canvas2dViewer) {
      this.canvas2dViewer = new GlbTurntableViewer(this.canvas2d, {
        onError: (err) => {
          capturedError = err;
        },
      });
    }
    this.canvas2dViewer.setAutoSpin(this.autoSpin);
    this.canvas2dViewer.setWireframe(this.wireframe);
    this.canvas2dViewer.setPaused(this.paused);

    const parsed = this.canvas2dViewer.loadGlbBytes(bytes);
    if (!parsed) {
      this.setActiveRenderer("canvas2d", reason);
      const fallbackError =
        capturedError ??
        (inspectGlbViewerMetadata(bytes).hasDraco
          ? new Error(
              "该 3D 模型使用了 Draco 压缩，Canvas2D 兼容模式暂不支持解码，请在支持 WebGL 的环境中预览",
            )
          : new Error("Failed to parse GLB scene"));
      this.callbacks.onError?.(fallbackError);
      return null;
    }

    const meta = inspectGlbViewerMetadata(bytes);
    const minY = parsed.bounds.min[1];
    const sizeY = parsed.bounds.size[1];
    const info: GlbViewerSceneInfo = {
      renderer: "canvas2d",
      meshCount: parsed.meshCount,
      materialCount: parsed.materialCount,
      totalTriangles: parsed.totalTriangles,
      truncated: parsed.truncated,
      textureCount: meta.textureCount,
      animations: meta.animations,
      bounds: parsed.bounds,
      diagnostics: {
        minY,
        grounded: Math.abs(minY) <= Math.max(0.05, sizeY * 0.03),
        hasDraco: meta.hasDraco,
        hasBlendAlpha: meta.hasBlendAlpha,
      },
    };
    this.setActiveRenderer("canvas2d", reason);
    this.callbacks.onSceneLoaded?.(info);
    return info;
  }
}
