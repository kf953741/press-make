import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHUNK_TYPE_BIN, CHUNK_TYPE_JSON, GLB_MAGIC, GLB_VERSION_2, parseGlbDocumentJson, readGlbLayout } from "@pressmake/protocol/node";
import {
  boundDracoWasmMemory,
  forgetDracoBorrowedHandle,
  isBoundedDracoInput,
  MAX_DRACO_OUTPUT_BYTES,
  MAX_DRACO_TRIANGLES,
  MAX_DRACO_VERTICES,
  type DracoBorrowedHandle,
} from "@pressmake/protocol/draco";
import { probeImageBytes } from "./image-probe.js";
import { createAccessorReader, dequantizeAccessorComponent, dequantizeAccessorVec3, MESHOPT_EXTENSIONS, parseGltfDataUri } from "./gltf-accessors.js";
import { openVerifiedRegularFile, resolveWorkspacePath } from "./sandbox.js";
import {
  resolveIndexedHumanoid52BoneMap,
  VOXA_HUMANOID_52_BONE_COUNT,
  VOXA_ROLE_TO_PRESSMAKE_BONE,
  type IndexedHumanoidBoneNodeInput,
  type IndexedHumanoidCanonicalRole,
} from "./voxa-humanoid-skeleton.js";

export const DEFAULT_MAX_GLB_FILE_BYTES = 256 * 1024 * 1024;
export const DRACO_EXTENSION = "KHR_draco_mesh_compression";

interface DracoWasmStatus extends DracoBorrowedHandle {
  ok(): boolean;
  error_msg?(): string;
}

interface DracoAttributeHandle extends DracoBorrowedHandle {
  num_components(): number;
}

interface DracoGeometryHandle {
  ptr: number;
  num_points(): number;
  num_faces(): number;
}

interface DracoDecoderInstance {
  ptr: number;
  GetEncodedGeometryType(buf: Int8Array): number;
  DecodeArrayToMesh(buf: Int8Array, size: number, mesh: DracoGeometryHandle): DracoWasmStatus;
  GetAttributeByUniqueId(geom: DracoGeometryHandle, uniqueId: number): DracoAttributeHandle | null;
  GetAttributeDataArrayForAllPoints(
    geom: DracoGeometryHandle,
    attr: DracoAttributeHandle,
    dataType: number,
    outSize: number,
    outPtr: number,
  ): boolean;
  GetTrianglesUInt32Array(geom: DracoGeometryHandle, outSize: number, outPtr: number): boolean;
}

interface DracoDecoderModuleLike {
  Decoder: new () => DracoDecoderInstance;
  Mesh: new () => DracoGeometryHandle;
  TRIANGULAR_MESH: number;
  DT_INT8: number;
  DT_UINT8: number;
  DT_INT16: number;
  DT_UINT16: number;
  DT_UINT32: number;
  DT_FLOAT32: number;
  HEAPU8: Uint8Array<ArrayBuffer>;
  _malloc(size: number): number;
  _free(ptr: number): void;
  getCache?(type: object): Record<number, unknown>;
  destroy(obj: unknown): void;
}

const coreRequire = createRequire(import.meta.url);
const DRACO_PACKAGE = "draco3dgltf";
const dracoWasmCache = new Map<string, Uint8Array>();
let cachedDracoDecoder: DracoDecoderModuleLike | null = null;
let dracoDecoderInitPromise: Promise<DracoDecoderModuleLike | null> | null = null;
let dracoEncoderInitPromise: Promise<unknown | null> | null = null;

function resolveDracoPackageEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const stagedRoots = [
    ...(resourcesPath ? [path.join(resourcesPath, "pressmake-runtime", "draco")] : []),
    path.resolve(here, "../draco"),
    path.resolve(here, "../extra-runtime/draco"),
  ];
  const candidates = [...stagedRoots.map((dir) => path.join(dir, "node_modules", DRACO_PACKAGE)), DRACO_PACKAGE];
  for (const candidate of candidates) {
    try {
      return coreRequire.resolve(candidate);
    } catch {
      // Development and packaged apps resolve the same CommonJS package from different roots.
    }
  }
  throw new Error("Draco package is missing");
}

/** Loads a Draco WASM binary from node_modules or staged Desktop runtime paths. */
export async function resolveDracoWasmBinary(
  filename: "draco_decoder_gltf.wasm" | "draco_encoder.wasm",
): Promise<Uint8Array | undefined> {
  const cached = dracoWasmCache.get(filename);
  if (cached) return cached;
  try {
    const bytes = await readFile(path.join(path.dirname(resolveDracoPackageEntry()), filename));
    const out = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    dracoWasmCache.set(filename, out);
    return out;
  } catch {
    return undefined;
  }
}

function loadDraco3dGltfFactory(): {
  createDecoderModule: (opts?: { wasmBinary?: Uint8Array }) => Promise<DracoDecoderModuleLike>;
  createEncoderModule: (opts?: { wasmBinary?: Uint8Array }) => Promise<unknown>;
} {
  return coreRequire(resolveDracoPackageEntry());
}

/** Returns the singleton initialized Draco decoder module (used by `inspectGlbBuffer` and `@gltf-transform`). */
export async function getDracoDecoderModule(): Promise<DracoDecoderModuleLike | null> {
  if (cachedDracoDecoder) return cachedDracoDecoder;
  if (!dracoDecoderInitPromise) {
    dracoDecoderInitPromise = (async () => {
      try {
        const wasmBinary = await resolveDracoWasmBinary("draco_decoder_gltf.wasm");
        if (!wasmBinary) throw new Error("Draco WASM decoder is missing");
        const draco3d = loadDraco3dGltfFactory();
        const instance = await draco3d.createDecoderModule({ wasmBinary: boundDracoWasmMemory(wasmBinary) });
        cachedDracoDecoder = instance;
        return instance;
      } catch {
        dracoDecoderInitPromise = null;
        return null;
      }
    })();
  }
  return dracoDecoderInitPromise;
}

/** Returns the singleton initialized Draco encoder module (used by `@gltf-transform`). */
export async function getDracoEncoderModule(): Promise<unknown | null> {
  if (!dracoEncoderInitPromise) {
    dracoEncoderInitPromise = (async () => {
      try {
        const wasmBinary = await resolveDracoWasmBinary("draco_encoder.wasm");
        if (!wasmBinary) throw new Error("Draco WASM encoder is missing");
        const draco3d = loadDraco3dGltfFactory();
        return await draco3d.createEncoderModule({ wasmBinary: boundDracoWasmMemory(wasmBinary) });
      } catch {
        dracoEncoderInitPromise = null;
        return null;
      }
    })();
  }
  return dracoEncoderInitPromise;
}

/** Pre-initializes the Node Draco WASM decoder so both async and sync `inspectGlbBuffer` verify Draco GLBs. */
export async function ensureGlbDracoDecoderReady(): Promise<boolean> {
  return (await getDracoDecoderModule()) !== null;
}

interface DecodedAccessorView {
  count: number;
  read: (vertex: number, component: number) => number;
}

const DRACO_COMPONENTS = new Map<string, number>([["SCALAR", 1], ["VEC2", 2], ["VEC3", 3], ["VEC4", 4]]);
type DracoArray = Int8Array<ArrayBuffer> | Uint8Array<ArrayBuffer> | Int16Array<ArrayBuffer> |
  Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer> | Float32Array<ArrayBuffer>;
const DRACO_ARRAYS = new Map<number, Int8ArrayConstructor | Uint8ArrayConstructor | Int16ArrayConstructor |
  Uint16ArrayConstructor | Uint32ArrayConstructor | Float32ArrayConstructor>([
  [5120, Int8Array], [5121, Uint8Array], [5122, Int16Array], [5123, Uint16Array], [5125, Uint32Array], [5126, Float32Array],
]);

interface DecodedDracoAccessor extends DecodedAccessorView {
  array: DracoArray;
}

interface DecodedDracoPrimitive {
  indices: DecodedDracoAccessor;
  attributes: Map<string, DecodedDracoAccessor>;
  decodedBytes: number;
}

function getBufferViewSlice(
  viewIndex: number,
  views: unknown[],
  buffers: unknown[],
  binary: Buffer | undefined,
  dataUriCache: Map<number, Buffer>,
): Buffer | undefined {
  const view = asRecord(views[viewIndex]);
  if (!view || typeof view.buffer !== "number") return undefined;
  const bufferIndex = view.buffer;
  const buffer = asRecord(buffers[bufferIndex]);
  if (!buffer || typeof buffer.byteLength !== "number") return undefined;
  let bytes: Buffer | undefined;
  if (buffer.uri === undefined) {
    bytes = bufferIndex === 0 ? binary : undefined;
  } else if (typeof buffer.uri === "string") {
    if (!dataUriCache.has(bufferIndex)) {
      const parsed = parseGltfDataUri(buffer.uri);
      if (parsed) dataUriCache.set(bufferIndex, parsed.bytes);
    }
    bytes = dataUriCache.get(bufferIndex);
  }
  if (!bytes) return undefined;
  const start = typeof view.byteOffset === "number" ? view.byteOffset : 0;
  const length = typeof view.byteLength === "number" ? view.byteLength : 0;
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length <= 0) return undefined;
  if (start + length > Math.min(bytes.length, buffer.byteLength)) return undefined;
  return bytes.subarray(start, start + length);
}

function readDracoAttribute(
  draco: DracoDecoderModuleLike,
  decoder: DracoDecoderInstance,
  geom: DracoGeometryHandle,
  attribute: DracoAttributeHandle,
  count: number,
  components: number,
  componentType: number,
  normalized: boolean,
): DecodedDracoAccessor {
  const Ctor = DRACO_ARRAYS.get(componentType)!;
  const dataType = componentType === 5126 ? draco.DT_FLOAT32
    : componentType === 5120 ? draco.DT_INT8
      : componentType === 5121 ? draco.DT_UINT8
        : componentType === 5122 ? draco.DT_INT16
          : componentType === 5123 ? draco.DT_UINT16 : draco.DT_UINT32;
  const totalValues = count * components;
  const byteLength = totalValues * Ctor.BYTES_PER_ELEMENT;
  const ptr = draco._malloc(byteLength);
  if (!ptr) throw new Error("Draco vertex allocation failed");
  try {
    if (!decoder.GetAttributeDataArrayForAllPoints(geom, attribute, dataType, byteLength, ptr)) {
      throw new Error("Invalid Draco vertex data");
    }
    const data = new Ctor(draco.HEAPU8.buffer, ptr, totalValues);
    if (data instanceof Float32Array && data.some((value) => !Number.isFinite(value))) {
      throw new Error("Non-finite Draco vertex data");
    }
    const array = data.slice();
    return {
      array,
      count,
      read: (v, c) => dequantizeAccessorComponent(array[v * components + c]!, componentType, normalized),
    };
  } finally {
    draco._free(ptr);
  }
}

function readDracoIndices(
  draco: DracoDecoderModuleLike,
  decoder: DracoDecoderInstance,
  geom: DracoGeometryHandle,
  count: number,
  vertexCount: number,
  Ctor: Uint8ArrayConstructor | Uint16ArrayConstructor | Uint32ArrayConstructor,
): DecodedDracoAccessor {
  const byteLength = count * Uint32Array.BYTES_PER_ELEMENT;
  const ptr = draco._malloc(byteLength);
  if (!ptr) throw new Error("Draco index allocation failed");
  try {
    if (!decoder.GetTrianglesUInt32Array(geom, byteLength, ptr)) throw new Error("Invalid Draco triangle data");
    const source = new Uint32Array(draco.HEAPU8.buffer, ptr, count);
    const maxIndex = Math.min(vertexCount - 1, 2 ** (Ctor.BYTES_PER_ELEMENT * 8) - 1);
    if (source.some((value) => value > maxIndex)) throw new Error("Invalid Draco triangle index");
    const array = new Ctor(source);
    return { array, count, read: (i) => array[i]! };
  } finally {
    draco._free(ptr);
  }
}

export function decodeDracoPrimitive(
  draco: DracoDecoderModuleLike,
  slice: Uint8Array,
  dracoExt: Record<string, unknown>,
  prim: Record<string, unknown>,
  accessors: (Record<string, unknown> | undefined)[],
  byteBudget = MAX_DRACO_OUTPUT_BYTES,
  strictLimits?: { maxTriangles: number; maxVertices: number },
): DecodedDracoPrimitive {
  const dracoAttrs = asRecord(dracoExt.attributes);
  const primAttrs = asRecord(prim.attributes);
  const mode = prim.mode ?? 4;
  // Both installed glTF consumers receive triangle lists from the Draco decoder.
  if (!dracoAttrs || !primAttrs || !isBoundedDracoInput(slice) || mode !== 4) {
    throw new Error("Invalid or unsupported compressed glTF geometry");
  }
  const position = typeof primAttrs.POSITION === "number" ? accessors[primAttrs.POSITION] : undefined;
  const numPoints = nonnegativeInteger(position?.count, "Draco position accessor count", 1);
  if (position?.type !== "VEC3") throw new Error("Invalid Draco position accessor");
  const maxVertices = Math.min(strictLimits?.maxVertices ?? MAX_DRACO_VERTICES, MAX_DRACO_VERTICES);
  const maxTriangles = Math.min(strictLimits?.maxTriangles ?? MAX_DRACO_TRIANGLES, MAX_DRACO_TRIANGLES);
  const maxIndices = strictLimits?.maxVertices ?? MAX_DRACO_TRIANGLES * 3;
  if (numPoints > maxVertices) throw new Error("Draco geometry exceeds its vertex budget");

  let indexCtor: Uint8ArrayConstructor | Uint16ArrayConstructor | Uint32ArrayConstructor = Uint32Array;
  let declaredIndexCount: number | undefined;
  if (prim.indices !== undefined) {
    const idx = accessors[nonnegativeInteger(prim.indices, "Draco index accessor")];
    if (idx?.type !== "SCALAR" || idx.normalized || idx.sparse !== undefined) {
      throw new Error("Invalid Draco index accessor");
    }
    switch (idx.componentType) {
      case 5121: indexCtor = Uint8Array; break;
      case 5123: indexCtor = Uint16Array; break;
      case 5125: break;
      default: throw new Error("Invalid Draco index component type");
    }
    declaredIndexCount = nonnegativeInteger(idx.count, "Draco index count", 3);
    if (declaredIndexCount % 3 !== 0) throw new Error("Invalid Draco index count");
    if (declaredIndexCount > maxIndices || declaredIndexCount / 3 > maxTriangles) {
      throw new Error("Draco geometry exceeds its triangle or index budget");
    }
  }

  let decodedBytes = (declaredIndexCount ?? 0) * indexCtor.BYTES_PER_ELEMENT;
  const descriptors = Object.entries(dracoAttrs).map(([semantic, value]) => {
    const id = nonnegativeInteger(value, "Draco attribute ID");
    const acc = accessors[nonnegativeInteger(primAttrs[semantic], "Draco attribute accessor")];
    const components = typeof acc?.type === "string" ? DRACO_COMPONENTS.get(acc.type) : undefined;
    const componentType = acc?.componentType;
    const Ctor = typeof componentType === "number" ? DRACO_ARRAYS.get(componentType) : undefined;
    const normalized = acc?.normalized === true;
    const validShape = /^(?:POSITION|NORMAL)$/.test(semantic) ? components === 3
      : /^(?:TANGENT|JOINTS_\d+|WEIGHTS_\d+)$/.test(semantic) ? components === 4
        : /^TEXCOORD_\d+$/.test(semantic) ? components === 2
          : /^COLOR_\d+$/.test(semantic) ? components === 3 || components === 4 : true;
    if (id > 0xffff_ffff || !components || !validShape || typeof componentType !== "number" || !Ctor || acc?.count !== numPoints ||
        acc.sparse !== undefined || (normalized && (componentType === 5125 || componentType === 5126))) {
      throw new Error("Invalid Draco attribute accessor");
    }
    decodedBytes += numPoints * components * Ctor.BYTES_PER_ELEMENT;
    if (decodedBytes > byteBudget) throw new Error("Draco geometry exceeds its decoded byte budget");
    return { semantic, id, components, componentType, normalized };
  });
  if (descriptors.length === 0) throw new Error("Missing Draco attribute map");

  const input = new Int8Array(slice.buffer, slice.byteOffset, slice.byteLength);
  const decoder = new draco.Decoder();
  let geom: DracoGeometryHandle | undefined;
  try {
    if (!decoder.ptr) throw new Error("Could not allocate a Draco decoder");
    if (decoder.GetEncodedGeometryType(input) !== draco.TRIANGULAR_MESH) {
      throw new Error("Unsupported compressed glTF geometry type");
    }
    geom = new draco.Mesh();
    if (!geom.ptr) throw new Error("Could not allocate a Draco mesh");
    const status = decoder.DecodeArrayToMesh(input, input.byteLength, geom);
    try {
      if (!status.ptr || !status.ok()) throw new Error("Cannot decode compressed glTF geometry");
    } finally {
      forgetDracoBorrowedHandle(draco, status);
    }
    const numFaces = geom.num_faces();
    const numIndices = numFaces * 3;
    if (numFaces > maxTriangles || numIndices > maxIndices) {
      throw new Error("Draco geometry exceeds its triangle or index budget");
    }
    if (numFaces < 1 || geom.num_points() !== numPoints ||
        (declaredIndexCount !== undefined && numIndices !== declaredIndexCount)) {
      throw new Error("Draco geometry counts do not match the glTF accessors");
    }
    if (declaredIndexCount === undefined) decodedBytes += numIndices * indexCtor.BYTES_PER_ELEMENT;
    if (decodedBytes > byteBudget) throw new Error("Draco geometry exceeds its decoded byte budget");

    const attributes = new Map<string, DecodedDracoAccessor>();
    for (const { semantic, id, components, componentType, normalized } of descriptors) {
      const attribute = decoder.GetAttributeByUniqueId(geom, id);
      if (!attribute?.ptr) throw new Error("Missing Draco vertex attribute");
      try {
        if (attribute.num_components() !== components) throw new Error("Invalid Draco attribute size");
        attributes.set(semantic, readDracoAttribute(draco, decoder, geom, attribute, numPoints, components, componentType, normalized));
      } finally {
        forgetDracoBorrowedHandle(draco, attribute);
      }
    }
    const indices = readDracoIndices(draco, decoder, geom, numIndices, numPoints, indexCtor);
    return { indices, attributes, decodedBytes };
  } catch (error) {
    // A WASM trap may leave temporary C++ allocations live. Retire the cached module.
    if (error instanceof Error && error.name === "RuntimeError") {
      cachedDracoDecoder = null;
      dracoDecoderInitPromise = null;
    }
    throw error;
  } finally {
    try {
      if (geom) draco.destroy(geom);
    } finally {
      draco.destroy(decoder);
    }
  }
}

export function tryReadDracoPrimitivePositions(
  doc: Record<string, unknown>,
  prim: Record<string, unknown>,
  binary: Buffer | undefined,
  dataUriCache = new Map<number, Buffer>(),
): DecodedAccessorView | undefined {
  if (!cachedDracoDecoder) return undefined;
  const ext = asRecord(asRecord(prim.extensions)?.[DRACO_EXTENSION]);
  if (!ext || !asArray(doc.extensionsUsed).includes(DRACO_EXTENSION)) return undefined;
  const views = asArray(doc.bufferViews);
  const buffers = asArray(doc.buffers);
  const accessors = asArray(doc.accessors).map((a) => asRecord(a));
  try {
    const view = nonnegativeInteger(ext.bufferView, "Draco bufferView");
    const slice = getBufferViewSlice(view, views, buffers, binary, dataUriCache);
    if (!slice) return undefined;
    const decoded = decodeDracoPrimitive(cachedDracoDecoder, slice, ext, prim, accessors);
    return decoded.attributes.get("POSITION");
  } catch {
    return undefined;
  }
}

export interface GlbBounds {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
}

export interface GlbInspectionReport {
  valid: boolean;
  version: number;
  fileBytes: number;
  jsonChunkBytes: number;
  binChunkBytes: number;
  generator?: string;
  sceneCount: number;
  nodeCount: number;
  meshCount: number;
  primitiveCount: number;
  materialCount: number;
  textureCount: number;
  animationCount: number;
  playableAnimationCount?: number;
  skinCount: number;
  jointCount: number;
  jointNames: string[];
  /** Strict Voxa3D 52-bone (`bone_0..bone_51`) raw bone name -> canonical role map when topology matches. */
  indexedHumanoidBoneMap?: Record<string, IndexedHumanoidCanonicalRole>;
  hasSkinningAttributes: boolean;
  invalidSkinningAttributes?: boolean;
  unsupportedSkinningInfluences?: boolean;
  hasMorphTargets?: boolean;
  humanoidRigCoverage: number;
  pivotGrounded: boolean;
  heightMeters: number | null;
  vertexCount: number;
  triangleCount: number;
  selfContained: boolean;
  externalUris: string[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  /** False when geometry relies on compressed extensions (e.g. Draco/Meshopt) whose raw vertices were not decoded here. */
  geometryVerified?: boolean;
  /** Diagnostic warning embedded by process_actor_glb.py when auto-rigging encounters a fused long weapon/protrusion. */
  autoRigWarning?: string;
  bounds: GlbBounds | null;
  warnings: string[];
}

export type GlbTextureUsage = "color" | "normal" | "data";

export interface GlbTextureSlotReport {
  materialIndex: number;
  slot: string;
  usage: GlbTextureUsage;
  /** The alpha channel of a legacy specular-glossiness map contributes glossiness. */
  usesGlossiness?: boolean;
  textureIndex: number;
  imageIndex: number;
  width: number;
  height: number;
  mimeType: string;
  bytes: number;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function isFiniteVec3(v: unknown): v is [number, number, number] {
  return (
    Array.isArray(v) &&
    v.length >= 3 &&
    typeof v[0] === "number" &&
    Number.isFinite(v[0]) &&
    typeof v[1] === "number" &&
    Number.isFinite(v[1]) &&
    typeof v[2] === "number" &&
    Number.isFinite(v[2])
  );
}

type Mat4 = number[];
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function nodeMatrix(node: Record<string, unknown>): Mat4 {
  function vector(value: unknown, defaults: number[]): number[] {
    if (value === undefined) return defaults;
    if (!Array.isArray(value) || value.length !== defaults.length || !value.every(Number.isFinite)) {
      throw new Error("Invalid glTF node transform");
    }
    return value;
  }
  if (node.matrix !== undefined) return vector(node.matrix, IDENTITY);
  const [x = 0, y = 0, z = 0, w = 1] = vector(node.rotation, [0, 0, 0, 1]);
  const [a = 1, b = 1, c = 1] = vector(node.scale, [1, 1, 1]);
  const t = vector(node.translation, [0, 0, 0]);
  return [
    a*(1-2*(y*y+z*z)), a*2*(x*y+w*z), a*2*(x*z-w*y), 0,
    b*2*(x*y-w*z), b*(1-2*(x*x+z*z)), b*2*(y*z+w*x), 0,
    c*2*(x*z+w*y), c*2*(y*z-w*x), c*(1-2*(x*x+y*y)), 0,
    ...t, 1,
  ];
}

export function multiplyGltfMatrices(parent: Mat4, local: Mat4): Mat4 {
  return local.map((_, i) => {
    const row = i % 4, col = i - row;
    return parent[row]! * local[col]! + parent[row+4]! * local[col+1]! +
      parent[row+8]! * local[col+2]! + parent[row+12]! * local[col+3]!;
  });
}

export function collectGltfSceneNodes(root: Record<string, unknown>) {
  const nodes = asArray(root.nodes);
  const scene = asRecord(asArray(root.scenes)[Number(root.scene ?? 0)]);
  const pending = asArray(scene?.nodes).map(index => ({ index, parentIndex: null as number | null }));
  const result = new Map<number, { node: Record<string, unknown>; matrix: Mat4; parentIndex: number | null }>();
  while (pending.length) {
    const { index, parentIndex } = pending.pop()!;
    if (typeof index !== "number" || result.has(index)) throw new Error("Invalid glTF scene hierarchy");
    const node = asRecord(nodes[index]);
    if (!node) throw new Error("Missing glTF scene node");
    const matrix = multiplyGltfMatrices(parentIndex === null ? IDENTITY : result.get(parentIndex)!.matrix, nodeMatrix(node));
    result.set(index, { node, matrix, parentIndex });
    for (const child of asArray(node.children)) pending.push({ index: child, parentIndex: index });
  }
  return result;
}

export function resolveGlbIndexedHumanoid52BoneMap(
  worlds: ReadonlyMap<number, { node: Record<string, unknown>; matrix: Mat4; parentIndex: number | null }>,
  jointIndices: ReadonlySet<number>,
): Map<string, IndexedHumanoidCanonicalRole> {
  if (jointIndices.size !== VOXA_HUMANOID_52_BONE_COUNT) {
    return new Map();
  }
  const ordered = Array.from(worlds.entries());
  const indexByNodeId = new Map<number, number>();
  ordered.forEach(([nodeId], idx) => indexByNodeId.set(nodeId, idx));
  const inputs: IndexedHumanoidBoneNodeInput[] = ordered.map(([nodeId, entry]) => ({
    name: typeof entry.node.name === "string" && entry.node.name.trim() ? entry.node.name.trim() : `joint_${nodeId}`,
    parentIndex: entry.parentIndex !== null ? (indexByNodeId.get(entry.parentIndex) ?? null) : null,
    worldMatrix: entry.matrix,
    isJoint: jointIndices.has(nodeId),
  }));
  return resolveIndexedHumanoid52BoneMap(inputs);
}

export function transformGltfCoordinate(m: Mat4, x: number, y: number, z: number, axis: number): number {
  return m[axis]! * x + m[4+axis]! * y + m[8+axis]! * z + m[12+axis]!;
}

export function visitGltfPositionBounds(
  accessor: Record<string, unknown> | undefined,
  matrix: Mat4,
  readPositions: () => ReturnType<ReturnType<typeof createAccessorReader>>,
  visit: (x: number, y: number, z: number) => void,
): void {
  if (accessor?.type !== "VEC3" || typeof accessor.count !== "number" || accessor.count < 1) return;
  const point = (x: number, y: number, z: number) => visit(
    transformGltfCoordinate(matrix, x, y, z, 0),
    transformGltfCoordinate(matrix, x, y, z, 1),
    transformGltfCoordinate(matrix, x, y, z, 2),
  );
  const hasBounds = isFiniteVec3(accessor.min) && isFiniteVec3(accessor.max);
  // A rotated or sheared local AABB can overstate a primitive's actual world bounds.
  const positions = !hasBounds || [1, 2, 4, 6, 8, 9].some(i => matrix[i] !== 0) ? readPositions() : undefined;
  if (positions) {
    for (let v = 0; v < positions.count; v++) point(positions.read(v, 0), positions.read(v, 1), positions.read(v, 2));
    return;
  }
  if (!hasBounds) return;
  const min = dequantizeAccessorVec3(accessor.min as [number, number, number], accessor);
  const max = dequantizeAccessorVec3(accessor.max as [number, number, number], accessor);
  for (const x of [min[0], max[0]]) {
    for (const y of [min[1], max[1]]) {
      for (const z of [min[2], max[2]]) point(x, y, z);
    }
  }
}

function parseGlbJsonChunk(
  json: Buffer,
  fileBytes: number,
  binChunkBytes: number | undefined,
  signal?: AbortSignal,
  binary?: Buffer,
  root = parseGlbDocumentJson(json),
  strictGeometry?: { maxTriangles: number; maxVertices: number },
): GlbInspectionReport {
  const asset = asRecord(root.asset);
  const assetVersion = typeof asset?.version === "string" ? asset.version : "";
  if (assetVersion !== "2.0" || (asset?.minVersion !== undefined && asset.minVersion !== "2.0")) {
    throw new Error(`Unsupported glTF asset version "${assetVersion || "missing"}" (expected 2.0)`);
  }
  const generator = typeof asset?.generator === "string" && asset.generator.trim()
    ? asset.generator.trim()
    : undefined;

  const scenes = asArray(root.scenes);
  const nodes = asArray(root.nodes);
  const meshes = asArray(root.meshes);
  const materials = asArray(root.materials);
  const textures = asArray(root.textures);
  const animations = asArray(root.animations);
  const skins = asArray(root.skins);
  const accessors = asArray(root.accessors).map((a) => asRecord(a));
  const buffers = optionalArray(root, "buffers");
  const views = optionalArray(root, "bufferViews");
  const images = optionalArray(root, "images");
  const extensionsUsed = optionalArray(root, "extensionsUsed").filter((e): e is string => typeof e === "string");
  const extensionsRequired = optionalArray(root, "extensionsRequired").filter((e): e is string => typeof e === "string");
  const compressedExtensionsFound = new Set(
    [...extensionsUsed, ...extensionsRequired].filter(e => MESHOPT_EXTENSIONS.some(name => name === e)),
  );
  const meshoptFallbacks = new Set<number>();
  const realBuffers = new Set<number>();
  const meshoptViews: { source: Record<string, unknown>; label: string }[] = [];
  for (const [index, item] of views.entries()) {
    signal?.throwIfAborted();
    const view = asRecord(item);
    const extensions = asRecord(view?.extensions);
    const name = MESHOPT_EXTENSIONS.find(extension => extensions?.[extension] !== undefined);
    if (!name || !view) {
      if (typeof view?.buffer === "number") realBuffers.add(view.buffer);
      continue;
    }
    const label = `glTF bufferViews[${index}].extensions.${name}`;
    const source = asRecord(extensions?.[name]);
    if (!source) throw new Error(`Invalid ${label}`);
    compressedExtensionsFound.add(name);
    if (typeof source.buffer === "number") realBuffers.add(source.buffer);
    if (typeof view.buffer === "number" && extensionsRequired.includes(name)) meshoptFallbacks.add(view.buffer);
    else if (typeof view.buffer === "number") realBuffers.add(view.buffer);
    meshoptViews.push({ source, label });
  }
  const externalUris: string[] = [];
  const resourceUri = (record: Record<string, unknown>, label: string): string | undefined => {
    if (record.uri === undefined) return undefined;
    if (typeof record.uri !== "string" || !record.uri.trim()) throw new Error(`Invalid ${label}.uri`);
    const uri = record.uri;
    if (!/^data:/i.test(uri)) externalUris.push(uri);
    return uri;
  };

  const bufferSizes = buffers.map((item, index) => {
    signal?.throwIfAborted();
    const label = `glTF buffers[${index}]`;
    const buffer = asRecord(item);
    if (!buffer) throw new Error(`Invalid ${label}`);
    const size = nonnegativeInteger(buffer.byteLength, `${label}.byteLength`, 1);
    const isMeshoptPlaceholder = index > 0 && meshoptFallbacks.has(index) && !realBuffers.has(index);
    if (resourceUri(buffer, label) === undefined && !isMeshoptPlaceholder &&
        (index !== 0 || binChunkBytes === undefined || size > binChunkBytes || binChunkBytes - size > 3)) {
      throw new Error(`${label} does not match the embedded GLB BIN chunk`);
    }
    return size;
  });

  for (const [index, item] of views.entries()) {
    signal?.throwIfAborted();
    const label = `glTF bufferViews[${index}]`;
    const view = asRecord(item);
    if (!view) throw new Error(`Invalid ${label}`);
    const size = nonnegativeInteger(view.byteLength, `${label}.byteLength`, 1);
    const offset = nonnegativeInteger(view.byteOffset === undefined ? 0 : view.byteOffset, `${label}.byteOffset`);
    const bufferIndex = nonnegativeInteger(view.buffer, `${label}.buffer`);
    const bufferSize = bufferSizes[bufferIndex];
    if (bufferSize === undefined || size > bufferSize - offset) {
      throw new Error(`${label} exceeds the referenced buffer's byte length`);
    }
  }

  for (const { source, label } of meshoptViews) {
    const index = nonnegativeInteger(source.buffer, `${label}.buffer`);
    const offset = nonnegativeInteger(source.byteOffset ?? 0, `${label}.byteOffset`);
    const size = nonnegativeInteger(source.byteLength, `${label}.byteLength`, 1);
    const bufferSize = bufferSizes[index];
    if (bufferSize === undefined || size > bufferSize - offset) {
      throw new Error(`${label} exceeds the referenced buffer's byte length`);
    }
  }

  for (const [index, item] of images.entries()) {
    signal?.throwIfAborted();
    const image = asRecord(item);
    const label = `glTF images[${index}]`;
    if (!image) throw new Error(`Invalid ${label}`);
    if (resourceUri(image, label) === undefined) {
      const view = nonnegativeInteger(image.bufferView, `${label}.bufferView`);
      if (view >= views.length) throw new Error(`${label} references a missing bufferView`);
    }
  }

  // The renderer can load any authored scene. Validate each Draco primitive once,
  // including those outside the default scene, under one decoded byte budget.
  const dracoPrimitives = new Map<Record<string, unknown>, DecodedDracoPrimitive>();
  const dracoDataUriCache = new Map<number, Buffer>();
  let dracoBytesRemaining = MAX_DRACO_OUTPUT_BYTES;
  for (const mesh of meshes) {
    for (const item of asArray(asRecord(mesh)?.primitives)) {
      signal?.throwIfAborted();
      const prim = asRecord(item);
      const extension = asRecord(prim?.extensions)?.[DRACO_EXTENSION];
      if (!prim || extension === undefined) continue;
      try {
        const ext = asRecord(extension);
        const view = ext && nonnegativeInteger(ext.bufferView, "Draco bufferView");
        const slice = view === undefined ? undefined : getBufferViewSlice(view, views, buffers, binary, dracoDataUriCache);
        if (!ext || !slice || !cachedDracoDecoder || !extensionsUsed.includes(DRACO_EXTENSION)) {
          throw new Error("Cannot verify compressed glTF geometry");
        }
        const decoded = decodeDracoPrimitive(cachedDracoDecoder, slice, ext, prim, accessors, dracoBytesRemaining, strictGeometry);
        dracoPrimitives.set(prim, decoded);
        dracoBytesRemaining -= decoded.decodedBytes;
      } catch (err) {
        if (strictGeometry) throw err;
        compressedExtensionsFound.add(DRACO_EXTENSION);
      }
    }
  }
  if (extensionsRequired.includes(DRACO_EXTENSION) && dracoPrimitives.size === 0) {
    compressedExtensionsFound.add(DRACO_EXTENSION);
  }
  if (strictGeometry && compressedExtensionsFound.size > 0) throw new Error("Cannot verify compressed glTF geometry");

  let primitiveCount = 0;
  let vertexCount = 0;
  let triangleCount = 0;
  let checkedVertices = 0;
  let checkedElements = 0;
  let referencedDracoVertices = 0;
  let hasSkinningAttributes = false;
  let hasMorphTargets = false;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  const readAccessor = createAccessorReader(accessors, views, buffers, binary);
  function extendBounds(x: number, y: number, z: number): void {
    if (![x,y,z].every(Number.isFinite)) throw new Error("Non-finite glTF world position");
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
  }
  const transform = transformGltfCoordinate;

  const jointIndices = new Set<number>();
  let invalidSkin = false;
  let unsupportedSkinningInfluences = false;
  const worlds = collectGltfSceneNodes(root);
  for (const { node, matrix } of worlds.values()) {
    if (node.mesh === undefined) continue;
    const rawMesh = meshes[Number(node.mesh)];
    const skin = asRecord(skins[Number(node.skin)]);
    const joints = asArray(skin?.joints);
    signal?.throwIfAborted();
    const mesh = asRecord(rawMesh);
    const prims = asArray(mesh?.primitives);
    if (strictGeometry && (!Number.isSafeInteger(node.mesh) || prims.length === 0)) {
      throw new Error("Invalid or missing glTF mesh primitives");
    }
    if (strictGeometry && asRecord(node.extensions)?.EXT_mesh_gpu_instancing !== undefined) {
      throw new Error("Cannot verify instanced glTF bounds for slot intake");
    }
    for (const rawPrim of prims) {
      const prim = asRecord(rawPrim);
      if (!prim) {
        if (strictGeometry) throw new Error("Invalid glTF mesh primitive");
        continue;
      }
      primitiveCount++;
      if (asArray(prim.targets).length > 0) hasMorphTargets = true;
      const attrs = asRecord(prim.attributes);
      const posIdx = typeof attrs?.POSITION === "number" ? attrs.POSITION : -1;
      const posAcc = posIdx >= 0 ? accessors[posIdx] : undefined;
      const posCount = typeof posAcc?.count === "number" && posAcc.count >= 0 ? Math.floor(posAcc.count) : 0;
      vertexCount += posCount;

      const hasDraco = asRecord(prim.extensions)?.[DRACO_EXTENSION] !== undefined;
      const dracoDecoded = dracoPrimitives.get(prim);
      if (dracoDecoded && !strictGeometry) {
        referencedDracoVertices += posCount;
        if (referencedDracoVertices > MAX_DRACO_VERTICES) throw new Error("Draco scene exceeds its vertex budget");
      }
      const mode = typeof prim.mode === "number" ? prim.mode : 4; // 4 = TRIANGLES
      const idxAccIdx = typeof prim.indices === "number" ? prim.indices : -1;
      const idxAcc = idxAccIdx >= 0 ? accessors[idxAccIdx] : undefined;
      const elemCount = dracoDecoded?.indices
        ? dracoDecoded.indices.count
        : typeof idxAcc?.count === "number" && idxAcc.count >= 0
          ? Math.floor(idxAcc.count)
          : posCount;

      if (mode === 4) {
        triangleCount += Math.floor(elemCount / 3);
      } else if (mode === 5 || mode === 6) {
        triangleCount += Math.max(0, elemCount - 2);
      }

      if (strictGeometry) {
        if (triangleCount > strictGeometry.maxTriangles) throw new Error("glTF geometry exceeds its triangle budget");
        checkedElements += elemCount;
        if (checkedElements > strictGeometry.maxVertices || checkedVertices + posCount > strictGeometry.maxVertices) {
          throw new Error("glTF geometry exceeds its vertex budget");
        }
      }
      const dracoPos = dracoDecoded?.attributes.get("POSITION");
      const targets = asArray(prim.targets);
      const weights = asArray(node.weights ?? mesh?.weights);
      const activeMorphs = targets.flatMap((target, index) => {
        const weight = weights[index];
        const positionIndex = asRecord(target)?.POSITION;
        if (typeof weight !== "number" || !Number.isFinite(weight) || weight === 0 || positionIndex === undefined) return [];
        const accessor = readAccessor(positionIndex, "VEC3");
        return accessor?.count === posCount ? [{ accessor, weight }] : [];
      });
      const positions = dracoPos
        ? dracoPos
        : (hasDraco && !dracoDecoded) || (!strictGeometry && node.skin === undefined && !activeMorphs.length)
          ? undefined
          : readAccessor(posIdx, "VEC3");
      const restPosition = (v: number, axis: number) => {
        let value = positions!.read(v, axis);
        for (const { accessor, weight } of activeMorphs) value += accessor.read(v, axis) * weight;
        return value;
      };
      const extendRestBounds = (v: number) => {
        const x = restPosition(v, 0), y = restPosition(v, 1), z = restPosition(v, 2);
        extendBounds(transform(matrix, x, y, z, 0), transform(matrix, x, y, z, 1), transform(matrix, x, y, z, 2));
      };
      if (strictGeometry) {
        if (
          !positions ||
          (!dracoPos && !posAcc?.sparse && posAcc?.bufferView === undefined) ||
          ![0, 1, 2, 3, 4, 5, 6].includes(mode)
        ) {
          throw new Error("Invalid or missing glTF mesh positions");
        }
        const validatePositions = (accessor: NonNullable<typeof positions>, visit?: typeof extendBounds) => {
          checkedVertices += accessor.count;
          if (checkedVertices > strictGeometry.maxVertices) throw new Error("glTF geometry exceeds its vertex budget");
          for (let v = 0; v < accessor.count; v++) {
            if (v % 4096 === 0) signal?.throwIfAborted();
            const x = accessor.read(v, 0), y = accessor.read(v, 1), z = accessor.read(v, 2);
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) throw new Error("Non-finite glTF vertex position");
            visit?.(transform(matrix, x, y, z, 0), transform(matrix, x, y, z, 1), transform(matrix, x, y, z, 2));
          }
        };
        validatePositions(positions, node.skin === undefined && !activeMorphs.length ? extendBounds : undefined);
        if (node.skin === undefined && activeMorphs.length) for (let v = 0; v < positions.count; v++) extendRestBounds(v);
        for (const target of targets) {
          const positionIndex = asRecord(target)?.POSITION;
          if (positionIndex === undefined) continue;
          if (accessors[Number(positionIndex)]?.count !== positions.count || checkedVertices + positions.count > strictGeometry.maxVertices) {
            throw new Error("Invalid or oversized glTF morph positions");
          }
          const morph = readAccessor(positionIndex, "VEC3");
          if (morph?.count !== positions.count) throw new Error("Invalid glTF morph positions");
          validatePositions(morph);
        }
        if (prim.indices !== undefined || dracoDecoded?.indices) {
          const indices = dracoDecoded?.indices ?? readAccessor(idxAccIdx, "SCALAR");
          if (
            !indices ||
            (!dracoDecoded?.indices && (!idxAcc || ![5121, 5123, 5125].includes(Number(idxAcc.componentType)) || idxAcc.normalized ||
              (!idxAcc.sparse && idxAcc.bufferView === undefined))) ||
            indices.count > strictGeometry.maxVertices
          ) {
            throw new Error("Invalid or oversized glTF mesh indices");
          }
          for (let i = 0; i < indices.count; i++) {
            if (i % 4096 === 0) signal?.throwIfAborted();
            if (indices.read(i, 0) >= positions.count) throw new Error("glTF mesh index references a missing vertex");
          }
        }
      }
      const skinSemantics = Object.keys(attrs ?? {}).filter(key => /^(?:JOINTS|WEIGHTS)_/.test(key));
      if (node.skin === undefined && skinSemantics.length) invalidSkin = true;
      if (node.skin !== undefined) {
        if (!positions) {
          invalidSkin = true;
        } else {
          const inverseBind = readAccessor(skin?.inverseBindMatrices, "MAT4");
          const bindValid = skin?.inverseBindMatrices === undefined || (inverseBind && inverseBind.count >= joints.length &&
            accessors[Number(skin?.inverseBindMatrices)]?.componentType === 5126);
          const jointMatrices = joints.map((j, i) => {
            const world = typeof j === "number" ? worlds.get(j)?.matrix : undefined;
            if (!world || !bindValid) return;
            return inverseBind ? multiplyGltfMatrices(world, IDENTITY.map((_, k) => inverseBind.read(i, k))) : world;
          });
          const jointSets = skinSemantics.filter(key => key.startsWith("JOINTS_")).sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)));
          const influences = jointSets.map(key => {
            const weightsKey = "WEIGHTS_" + key.slice(7);
            const j = attrs![key], w = attrs![weightsKey];
            const jointsAcc = accessors[Number(j)], weightsAcc = accessors[Number(w)];
            if (!jointsAcc || !weightsAcc || ![5121,5123].includes(Number(jointsAcc.componentType)) || jointsAcc.normalized ||
                !(weightsAcc.componentType === 5126 ? !weightsAcc.normalized
                  : [5121,5123].includes(Number(weightsAcc.componentType)) && weightsAcc.normalized === true)) return;
            const indices = dracoDecoded?.attributes.get(key) ?? readAccessor(j, "VEC4");
            const weights = dracoDecoded?.attributes.get(weightsKey) ?? readAccessor(w, "VEC4");
            return indices?.count === posCount && weights?.count === posCount ? { indices, weights } : undefined;
          });
          let usable = !!bindValid && posCount > 0 && influences.length > 0 && jointSets.length * 2 === skinSemantics.length &&
            skinSemantics.every(key => /^(?:JOINTS|WEIGHTS)_\d+$/.test(key)) &&
            jointSets.every((key, i) => key === `JOINTS_${i}`) && influences.every(Boolean) && joints.length > 0 &&
            jointMatrices.every(m => m?.every(Number.isFinite));
          const usedJoints = new Set<number>();
          for (let v = 0; usable && v < posCount; v++) {
            if (v % 4096 === 0) signal?.throwIfAborted();
            const x = restPosition(v, 0), y = restPosition(v, 1), z = restPosition(v, 2);
            let tx = 0, ty = 0, tz = 0, total = 0;
            usedJoints.clear();
            for (let setIndex = 0; setIndex < influences.length; setIndex++) for (let channel = 0; channel < 4; channel++) {
              const set = influences[setIndex]!;
              const joint = set.indices.read(v, channel), w = set.weights.read(v, channel);
              const m = jointMatrices[joint];
              if (!m || !Number.isFinite(w) || w < 0 || (w > 0 && usedJoints.has(joint))) { usable = false; break; }
              if (w === 0) continue;
              usedJoints.add(joint);
              if (setIndex > 0) unsupportedSkinningInfluences = true;
              total += w;
              tx += w * transform(m,x,y,z,0);
              ty += w * transform(m,x,y,z,1);
              tz += w * transform(m,x,y,z,2);
            }
            if (Math.abs(total - 1) <= 1e-3 && usable) extendBounds(tx/total, ty/total, tz/total);
            else usable = false;
          }
          if (usable) {
            hasSkinningAttributes = true;
            for (const j of joints) jointIndices.add(j as number);
          } else invalidSkin = true;
        }
      } else if (!strictGeometry) {
        if (positions) {
          for (let v = 0; v < positions.count; v++) {
            if (v % 4096 === 0) signal?.throwIfAborted();
            extendRestBounds(v);
          }
        } else {
          visitGltfPositionBounds(posAcc, matrix, () => hasDraco && !dracoDecoded ? undefined : readAccessor(posIdx, "VEC3"), extendBounds);
        }
      }
    }
  }
  if (strictGeometry && invalidSkin) throw new Error("Invalid glTF skinning attributes");
  if (strictGeometry && unsupportedSkinningInfluences) throw new Error("The runtime only supports skin weights in JOINTS_0/WEIGHTS_0");

  // Clip counts alone include empty and unbindable channels. Check playable clip data
  // under a shared budget so repeated references cannot make intake unbounded.
  let animationValuesRemaining = 8_000_000;
  const playableAnimationCount = animations.filter((rawAnimation) => {
    const animation = asRecord(rawAnimation);
    const channels = asArray(animation?.channels);
    const samplers = asArray(animation?.samplers);
    const targets = new Set<string>();
    let bindsScene = false;
    let positiveDuration = false;
    const valid = channels.length > 0 && channels.every((rawChannel) => {
      const channel = asRecord(rawChannel);
      const target = asRecord(channel?.target);
      const path = target?.path;
      const nodeId = target?.node;
      if (typeof nodeId !== "number" || !Number.isSafeInteger(nodeId) ||
          (path !== "rotation" && path !== "translation" && path !== "scale" && path !== "weights")) return false;
      const node = asRecord(nodes[nodeId]);
      const key = `${nodeId}:${path}`;
      if (!node || targets.has(key)) return false;
      targets.add(key);
      bindsScene ||= worlds.has(nodeId);
      const sampler = asRecord(samplers[Number(channel?.sampler)]);
      const interpolation = sampler?.interpolation ?? "LINEAR";
      if (interpolation !== "LINEAR" && interpolation !== "STEP" && interpolation !== "CUBICSPLINE") return false;
      const input = readAccessor(sampler?.input, "SCALAR");
      const output = readAccessor(sampler?.output, path === "rotation" ? "VEC4" : path === "weights" ? "SCALAR" : "VEC3");
      const inputDef = accessors[Number(sampler?.input)];
      const outputDef = accessors[Number(sampler?.output)];
      if (!input || !output || inputDef?.componentType !== 5126 || inputDef.normalized ||
          (!inputDef.sparse && inputDef.bufferView === undefined) ||
          (!outputDef?.sparse && outputDef?.bufferView === undefined)) return false;
      const prim = asRecord(asArray(asRecord(meshes[Number(node.mesh)])?.primitives)[0]);
      const morphCount = path === "weights" ? asArray(prim?.targets).length : 1;
      const components = path === "rotation" ? 4 : path === "weights" ? 1 : 3;
      if (!morphCount || output.count !== input.count * morphCount * (interpolation === "CUBICSPLINE" ? 3 : 1)) return false;
      animationValuesRemaining -= input.count + output.count * components;
      if (animationValuesRemaining < 0) return false;
      let lastTime = -1;
      for (let i = 0; i < input.count; i++) {
        if (i % 4096 === 0) signal?.throwIfAborted();
        const time = input.read(i, 0);
        if (!Number.isFinite(time) || time < 0 || time <= lastTime) return false;
        lastTime = time;
      }
      positiveDuration ||= lastTime > 0;
      for (let i = 0; i < output.count; i++) {
        if (i % 4096 === 0) signal?.throwIfAborted();
        for (let component = 0; component < components; component++) {
          if (!Number.isFinite(output.read(i, component))) return false;
        }
      }
      return true;
    });
    return valid && bindsScene && positiveDuration;
  }).length;

  const bounds: GlbBounds | null =
    Number.isFinite(minX) && Number.isFinite(maxX)
      ? {
          min: [Number(minX.toFixed(4)), Number(minY.toFixed(4)), Number(minZ.toFixed(4))],
          max: [Number(maxX.toFixed(4)), Number(maxY.toFixed(4)), Number(maxZ.toFixed(4))],
          size: [
            Number((maxX - minX).toFixed(4)),
            Number((maxY - minY).toFixed(4)),
            Number((maxZ - minZ).toFixed(4)),
          ],
        }
      : null;

  const warnings: string[] = [];
  if (externalUris.length > 0) {
    warnings.push(`GLB references ${externalUris.length} external URI(s); re-export self-contained GLB for offline games.`);
  }
  if (meshCountIsEmpty(meshes.length, primitiveCount)) {
    warnings.push("GLB contains zero renderable mesh primitives.");
  }
  if (triangleCount > 120_000) {
    warnings.push(`High polygon count (${triangleCount.toLocaleString()} triangles) may reduce mobile WebGL framerate.`);
  }
  if (fileBytes > 32 * 1024 * 1024) {
    warnings.push(`Large GLB asset (${(fileBytes / (1024 * 1024)).toFixed(1)} MiB); consider triangle budget and EXT_texture_webp optimization.`);
  }
  if (compressedExtensionsFound.size > 0) {
    warnings.push(
      `GLB uses compressed geometry (${[...compressedExtensionsFound].join(", ")}); raw vertex/skin buffers were not verified. Derive a universal runtime GLB via pressmake_process_3d_actor before runtime adoption.`,
    );
  }

  const jointNames: string[] = [];
  for (const idx of jointIndices) {
    const node = asRecord(nodes[idx]);
    const name = typeof node?.name === "string" && node.name.trim() ? node.name.trim() : `joint_${idx}`;
    jointNames.push(name);
  }
  const indexedBoneMap = resolveGlbIndexedHumanoid52BoneMap(worlds, jointIndices);
  const indexedHumanoidBoneMap =
    indexedBoneMap.size > 0
      ? (Object.fromEntries(indexedBoneMap.entries()) as Record<string, IndexedHumanoidCanonicalRole>)
      : undefined;
  const CORE_HUMANOID_TOKENS = [
    ["hips", "hip", "pelvis"],
    ["spine", "chest"],
    ["head"],
    ["upperarm_l", "arm_upperl", "leftarm", "leftupperarm", "upperarml", "arm_l"],
    ["lowerarm_l", "arm_lowerl", "leftforearm", "leftlowerarm", "lowerarml", "forearm_l"],
    ["upperarm_r", "arm_upperr", "rightarm", "rightupperarm", "upperarmr", "arm_r"],
    ["lowerarm_r", "arm_lowerr", "rightforearm", "rightlowerarm", "lowerarmr", "forearm_r"],
    ["thigh_l", "leg_upperl", "leftupleg", "leftupperleg", "thighl", "upleg_l"],
    ["calf_l", "leg_lowerl", "leftleg", "leftlowerleg", "calfl", "shin_l"],
    ["foot_l", "footl", "leftfoot"],
    ["thigh_r", "leg_upperr", "rightupleg", "rightupperleg", "thighr", "upleg_r"],
    ["calf_r", "leg_lowerr", "rightleg", "rightlowerleg", "calfr", "shin_r"],
    ["foot_r", "footr", "rightfoot"],
  ];
  const lowerJoints = jointNames.flatMap((n) => {
    const raw = n.toLowerCase().replace(/[^a-z0-9_]/g, "");
    const role = indexedBoneMap.get(n);
    if (!role) return [raw];
    return [raw, VOXA_ROLE_TO_PRESSMAKE_BONE[role]];
  });
  let matchedCore = 0;
  for (const group of CORE_HUMANOID_TOKENS) {
    if (lowerJoints.some((jn) => group.some((tok) => jn.includes(tok)))) {
      matchedCore++;
    }
  }
  const humanoidRigCoverage = Number((matchedCore / CORE_HUMANOID_TOKENS.length).toFixed(3));
  const heightMeters = bounds ? Number(bounds.size[1].toFixed(4)) : null;
  const rawHeight = maxY - minY;
  const groundTolerance = Math.min(0.08, rawHeight * 0.03);
  const pivotGrounded = Boolean(bounds && Number.isFinite(rawHeight) && rawHeight > 0 &&
    Math.abs(minY) <= groundTolerance);
  const pressmakeExtras = asRecord(asRecord(asset?.extras)?.pressmake);
  const autoRigWarning =
    typeof pressmakeExtras?.autoRigWarning === "string" && pressmakeExtras.autoRigWarning.trim()
      ? pressmakeExtras.autoRigWarning.trim()
      : undefined;
  if (autoRigWarning) {
    warnings.push(autoRigWarning);
  }

  return {
    valid: true,
    version: GLB_VERSION_2,
    fileBytes,
    jsonChunkBytes: json.length,
    binChunkBytes: binChunkBytes ?? 0,
    ...(generator ? { generator } : {}),
    sceneCount: scenes.length,
    nodeCount: nodes.length,
    meshCount: meshes.length,
    primitiveCount,
    materialCount: materials.length,
    textureCount: textures.length,
    animationCount: animations.length,
    ...(animations.length ? { playableAnimationCount } : {}),
    skinCount: skins.length,
    jointCount: jointIndices.size,
    jointNames,
    ...(indexedHumanoidBoneMap ? { indexedHumanoidBoneMap } : {}),
    hasSkinningAttributes: hasSkinningAttributes && !invalidSkin,
    ...(invalidSkin ? { invalidSkinningAttributes: true } : {}),
    ...(unsupportedSkinningInfluences ? { unsupportedSkinningInfluences: true } : {}),
    ...(hasMorphTargets ? { hasMorphTargets } : {}),
    humanoidRigCoverage,
    pivotGrounded,
    heightMeters,
    vertexCount,
    triangleCount,
    selfContained: externalUris.length === 0,
    externalUris,
    ...(extensionsUsed.length ? { extensionsUsed } : {}),
    ...(extensionsRequired.length ? { extensionsRequired } : {}),
    geometryVerified: compressedExtensionsFound.size === 0,
    ...(autoRigWarning ? { autoRigWarning } : {}),
    bounds,
    warnings,
  };
}

function meshCountIsEmpty(meshCount: number, primitiveCount: number): boolean {
  return meshCount === 0 || primitiveCount === 0;
}

function optionalArray(root: Record<string, unknown>, key: string): unknown[] {
  if (root[key] !== undefined && !Array.isArray(root[key])) {
    throw new Error(`glTF ${key} must be an array`);
  }
  return asArray(root[key]);
}

function nonnegativeInteger(value: unknown, label: string, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

interface GlbReadOptions {
  maxFileBytes?: number;
  signal?: AbortSignal;
  /** Verify real vertex/index buffers and cap geometry before runtime adoption. */
  strictGeometry?: { maxTriangles: number; maxVertices: number };
}

function checkGlbSize(bytes: number, max = DEFAULT_MAX_GLB_FILE_BYTES): void {
  if (bytes < 20) throw new Error(`GLB truncated: expected at least 20 bytes, got ${bytes}`);
  if (bytes > max) throw new Error(`GLB file exceeds maximum supported size (${bytes} > ${max})`);
}

function readGlbChunks(buf: Buffer, signal?: AbortSignal) {
  const layout = readGlbLayout(buf.subarray(0, 12), buf.length, signal);
  let step = layout.next();
  while (!step.done) step = layout.next(buf.subarray(step.value, step.value + 8));
  const { jsonBytes, binBytes } = step.value;
  return {
    json: buf.subarray(20, 20 + jsonBytes),
    binBytes,
    binary: binBytes ? buf.subarray(28 + jsonBytes, 28 + jsonBytes + binBytes) : undefined,
  };
}

export function readGlbDocument(bytes: Buffer) {
  checkGlbSize(bytes.length);
  const { json, binary } = readGlbChunks(bytes);
  return { doc: parseGlbDocumentJson(json), binary };
}

/** Pure-Node glTF 2.0 binary validator and metadata extractor. */
export function inspectGlbBuffer(raw: Uint8Array, opts?: GlbReadOptions): GlbInspectionReport {
  const signal = opts?.signal;
  signal?.throwIfAborted();
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  checkGlbSize(buf.length, opts?.maxFileBytes);
  const { json, binBytes, binary } = readGlbChunks(buf, signal);
  return parseGlbJsonChunk(json, buf.length, binBytes, signal, binary, undefined, opts?.strictGeometry);
}

/** Async glTF 2.0 validator that ensures the Draco WASM decoder is ready before verifying compressed buffers. */
export async function inspectGlbBufferAsync(raw: Uint8Array, opts?: GlbReadOptions): Promise<GlbInspectionReport> {
  opts?.signal?.throwIfAborted();
  await ensureGlbDracoDecoderReady();
  opts?.signal?.throwIfAborted();
  return inspectGlbBuffer(raw, opts);
}

function getEmbeddedImageBytes(
  img: Record<string, unknown>,
  views: unknown[],
  buffers: unknown[],
  binary: Buffer | undefined,
  decodeBufferUri: (index: number, uri: unknown) => Buffer | undefined,
): { bytes: Buffer; uriMediaType?: string } | undefined {
  if (typeof img.uri === "string") {
    const embedded = parseGltfDataUri(img.uri);
    return img.bufferView === undefined && embedded ? { bytes: embedded.bytes, uriMediaType: embedded.mediaType } : undefined;
  }
  const view = typeof img.bufferView === "number" ? asRecord(views[img.bufferView]) : undefined;
  if (!view || typeof view.buffer !== "number") return;
  const buffer = asRecord(buffers[view.buffer]);
  const start = view.byteOffset ?? 0;
  const length = view.byteLength;
  const payload = buffer?.uri === undefined && view.buffer === 0 ? binary : decodeBufferUri(view.buffer, buffer?.uri);
  if (payload && typeof start === "number" && Number.isSafeInteger(start) && start >= 0 &&
      typeof length === "number" && Number.isSafeInteger(length) && length > 0 &&
      typeof buffer?.byteLength === "number" && start + length <= Math.min(buffer.byteLength, payload.length)) {
    return { bytes: payload.subarray(start, start + length) };
  }
}

const COLOR_TEXTURE_SLOTS = new Set([
  "baseColorTexture", "emissiveTexture", "diffuseTexture", "sheenColorTexture", "specularColorTexture",
  "diffuseTransmissionColorTexture",
]);
const NORMAL_TEXTURE_SLOTS = new Set(["normalTexture", "clearcoatNormalTexture"]);

function readEmbeddedImages(doc: Record<string, unknown>, binary: Buffer | undefined) {
  const views = asArray(doc.bufferViews);
  const buffers = asArray(doc.buffers);
  const bufferCache = new Map<number, Buffer>();
  const decodeBufferUri = (index: number, uri: unknown) => {
    if (!bufferCache.has(index) && typeof uri === "string") {
      const data = parseGltfDataUri(uri);
      if (data) bufferCache.set(index, data.bytes);
    }
    return bufferCache.get(index);
  };
  return asArray(doc.images).map((value, i) => {
    const img = asRecord(value);
    const embedded = img && getEmbeddedImageBytes(img, views, buffers, binary, decodeBufferUri);
    if (!embedded) throw new Error(`Texture ${i + 1} must be an embedded GLB image`);
    const { width, height, mediaType, bytes } = probeImageBytes(embedded.bytes);
    const declared = [img?.mimeType, embedded.uriMediaType].filter(value => value !== undefined);
    if (declared.some(value => typeof value !== "string" || value.toLowerCase() !== mediaType)) {
      throw new Error(`Texture ${i + 1} MIME type does not match ${mediaType} image bytes`);
    }
    return { width, height, mimeType: mediaType, bytes };
  });
}

/** Reads supported embedded texture sizes from self-contained GLB bytes. */
export function inspectEmbeddedGlbTextures(bytes: Buffer): readonly { width: number; height: number }[] {
  const { doc, binary } = readGlbDocument(bytes);
  return readEmbeddedImages(doc, binary).map(({ width, height }) => ({ width, height }));
}

/** Inspect embedded image variants and their usage in core and extension material slots. */
export function inspectGlbTextures(bytes: Buffer) {
  const { doc, binary } = readGlbDocument(bytes);
  const images = readEmbeddedImages(doc, binary);
  const required = asArray(doc.extensionsRequired);
  const used = asArray(doc.extensionsUsed);
  const fallbackImages = new Set<number>();
  const sources = asArray(doc.textures).map((value, textureIndex) => {
    const tex = asRecord(value);
    if (!tex) throw new Error(`Invalid texture ${textureIndex}`);
    const image = (source: unknown) => {
      if (typeof source !== "number" || !images[source]) throw new Error(`Texture ${textureIndex} references a missing source image`);
      return source;
    };
    const core = tex.source === undefined ? undefined : image(tex.source);
    if (core !== undefined && images[core]!.mimeType === "image/webp") {
      throw new Error(`Texture ${textureIndex} must reference WebP through EXT_texture_webp.source`);
    }
    const extensions = asRecord(tex.extensions);
    if (core !== undefined && Object.values(extensions ?? {}).some(value => asRecord(value)?.source !== undefined)) {
      fallbackImages.add(core);
    }
    const extension = extensions?.EXT_texture_webp;
    if (extension === undefined) {
      if (core === undefined) throw new Error(`Texture ${textureIndex} has no supported source image`);
      return core;
    }
    const webp = image(asRecord(extension)?.source);
    if (images[webp]!.mimeType !== "image/webp" || !used.includes("EXT_texture_webp") ||
        (core === undefined && !required.includes("EXT_texture_webp"))) {
      throw new Error(`Texture ${textureIndex} has an invalid EXT_texture_webp declaration`);
    }
    return webp;
  });

  const slots: GlbTextureSlotReport[] = [];
  const materials = asArray(doc.materials);
  const materialNames = materials.map(material => {
    const name = asRecord(material)?.name;
    return typeof name === "string" && name ? name : undefined;
  });
  for (const [materialIndex, value] of materials.entries()) {
    const material = asRecord(value);
    if (!material) continue;
    const pending = [material];
    while (pending.length > 0) {
      const parent = pending.pop()!;
      for (const [slot, value] of Object.entries(parent)) {
        const ref = asRecord(value);
        if (!ref || slot === "extras") continue;
        if (!slot.endsWith("Texture") || ref.index === undefined) {
          pending.push(ref);
          continue;
        }
        const textureIndex = ref.index;
        const imageIndex = typeof textureIndex === "number" ? sources[textureIndex] : undefined;
        if (typeof textureIndex !== "number" || imageIndex === undefined) {
          throw new Error(`Material ${materialIndex} ${slot} references a missing texture`);
        }
        const usage = NORMAL_TEXTURE_SLOTS.has(slot) ? "normal" : COLOR_TEXTURE_SLOTS.has(slot) ? "color" : "data";
        slots.push({
          materialIndex, slot, usage, textureIndex, imageIndex, ...images[imageIndex]!,
          ...(slot === "specularGlossinessTexture" ? { usesGlossiness: parent.glossinessFactor !== 0 } : {}),
        });
      }
    }
  }
  const canEncodeWebp = images.some((image, index) => image.mimeType !== "image/webp" && !fallbackImages.has(index));
  return { images, slots, materialNames, canEncodeWebp };
}

/** Resolves material texture slots, preferring EXT_texture_webp over its core fallback. */
export function inspectGlbTextureSlots(bytes: Buffer): readonly GlbTextureSlotReport[] {
  return inspectGlbTextures(bytes).slots;
}

/** Geometry-only inspections need only the chunk headers and bounded JSON metadata. */
export async function inspectGlbFile(filePath: string, opts?: GlbReadOptions): Promise<GlbInspectionReport> {
  const signal = opts?.signal;
  signal?.throwIfAborted();
  const fh = await openVerifiedRegularFile(filePath);
  try {
    const before = await fh.stat();
    checkGlbSize(before.size, opts?.maxFileBytes);
    const readExact = async (pos: number, len: number): Promise<Buffer> => {
      const out = Buffer.allocUnsafe(len);
      let total = 0;
      while (total < len) {
        signal?.throwIfAborted();
        const { bytesRead } = await fh.read(out, total, Math.min(64 * 1024, len - total), pos + total);
        if (bytesRead === 0) throw new Error("Unexpected EOF while reading GLB file");
        total += bytesRead;
      }
      return out;
    };
    const layout = readGlbLayout(await readExact(0, 12), before.size, signal);
    let step = layout.next();
    while (!step.done) step = layout.next(await readExact(step.value, 8));
    const { jsonBytes, binBytes } = step.value;
    const json = await readExact(20, jsonBytes);
    const doc = parseGlbDocumentJson(json);
    const hasDracoExt =
      asArray(doc.extensionsUsed).includes(DRACO_EXTENSION) ||
      asArray(doc.extensionsRequired).includes(DRACO_EXTENSION) ||
      asArray(doc.meshes).some((m) =>
        asArray(asRecord(m)?.primitives).some((p) => asRecord(asRecord(p)?.extensions)?.[DRACO_EXTENSION] !== undefined),
      );
    const needsVertexData = Boolean(opts?.strictGeometry) || hasDracoExt || asArray(doc.skins).length > 0 || asArray(doc.nodes).some(item => {
      const node = asRecord(item);
      return node?.rotation !== undefined || node?.matrix !== undefined;
    });
    const binary = binBytes && needsVertexData ? await readExact(28 + jsonBytes, binBytes) : undefined;
    if (hasDracoExt) {
      await ensureGlbDracoDecoderReady();
    }
    const after = await fh.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw new Error("GLB file changed during inspection");
    }
    signal?.throwIfAborted();
    return parseGlbJsonChunk(json, before.size, binBytes, signal, binary, doc, opts?.strictGeometry);
  } finally {
    await fh.close();
  }
}

/** Inspects a GLB under the same workspace path checks as other asset reads. */
export async function inspectGlbInWorkspace(
  workspaceDir: string,
  relPath: string,
  opts?: GlbReadOptions,
): Promise<GlbInspectionReport & { path: string }> {
  opts?.signal?.throwIfAborted();
  const fullPath = await resolveWorkspacePath(workspaceDir, relPath);
  return { path: relPath, ...(await inspectGlbFile(fullPath, opts)) };
}

/**
 * Builds a minimal, spec-compliant glTF 2.0 binary `.glb` buffer (for deterministic fixtures & tests).
 */
export function buildMinimalValidGlb(opts?: {
  name?: string;
  triangles?: number;
  externalUri?: string;
  generator?: string;
}): Buffer {
  const triCount = Math.max(1, Math.floor(opts?.triangles ?? 1));
  const vertexCount = triCount * 3;
  const floatsPerVert = 3;
  const binRaw = Buffer.alloc(vertexCount * floatsPerVert * 4);
  // Write a simple unit triangle repeated so POSITION bounds are well-defined [0,0,0]..[1,1,0]
  for (let i = 0; i < triCount; i++) {
    const base = i * 9 * 4;
    binRaw.writeFloatLE(0, base);
    binRaw.writeFloatLE(0, base + 4);
    binRaw.writeFloatLE(0, base + 8);
    binRaw.writeFloatLE(1, base + 12);
    binRaw.writeFloatLE(0, base + 16);
    binRaw.writeFloatLE(0, base + 20);
    binRaw.writeFloatLE(0, base + 24);
    binRaw.writeFloatLE(1, base + 28);
    binRaw.writeFloatLE(0, base + 32);
  }
  const binPad = (4 - (binRaw.byteLength % 4)) % 4;
  const binChunk = binPad ? Buffer.concat([binRaw, Buffer.alloc(binPad, 0)]) : binRaw;

  const gltf: Record<string, unknown> = {
    asset: { version: "2.0", generator: opts?.generator ?? "Press Make Test GLB Builder" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: opts?.name ?? "Mesh", mesh: 0 }],
    meshes: [{ name: opts?.name ?? "Mesh", primitives: [{ attributes: { POSITION: 0 }, mode: 4 }] }],
    materials: [{ name: "Default" }],
    buffers: [
      {
        byteLength: binRaw.byteLength,
        ...(opts?.externalUri ? { uri: opts.externalUri } : {}),
      },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: binRaw.byteLength }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: vertexCount,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
  };

  const jsonRaw = Buffer.from(JSON.stringify(gltf), "utf8");
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonChunk = jsonPad ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;

  const totalLen = 12 + 8 + jsonChunk.byteLength + (opts?.externalUri ? 0 : 8 + binChunk.byteLength);
  const out = Buffer.alloc(totalLen);
  out.writeUInt32LE(GLB_MAGIC, 0);
  out.writeUInt32LE(GLB_VERSION_2, 4);
  out.writeUInt32LE(totalLen, 8);
  out.writeUInt32LE(jsonChunk.byteLength, 12);
  out.writeUInt32LE(CHUNK_TYPE_JSON, 16);
  jsonChunk.copy(out, 20);
  if (!opts?.externalUri) {
    const binHeaderOffset = 20 + jsonChunk.byteLength;
    out.writeUInt32LE(binChunk.byteLength, binHeaderOffset);
    out.writeUInt32LE(CHUNK_TYPE_BIN, binHeaderOffset + 4);
    binChunk.copy(out, binHeaderOffset + 8);
  }
  return out;
}
