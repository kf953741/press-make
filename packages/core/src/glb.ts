import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHUNK_TYPE_BIN, CHUNK_TYPE_JSON, GLB_MAGIC, GLB_VERSION_2, parseGlbDocumentJson, readGlbLayout } from "@pressmake/protocol/node";
import { probeImageBytes } from "./image-probe.js";
import { createAccessorReader, dequantizeAccessorComponent, dequantizeAccessorVec3, MESHOPT_EXTENSIONS, parseGltfDataUri } from "./gltf-accessors.js";
import { openVerifiedRegularFile, resolveWorkspacePath } from "./sandbox.js";

export const DEFAULT_MAX_GLB_FILE_BYTES = 256 * 1024 * 1024;
const DRACO_EXTENSION = "KHR_draco_mesh_compression";
const MAX_DRACO_DECODE_VERTICES = 16_777_216;
const MAX_DRACO_DECODE_ELEMENTS = 50_331_648;

interface DracoWasmStatus {
  ok(): boolean;
  error_msg?(): string;
}

interface DracoAttributeHandle {
  num_components(): number;
}

interface DracoGeometryHandle {
  ptr?: number;
  num_points(): number;
  num_faces(): number;
}

interface DracoDecoderInstance {
  GetEncodedGeometryType(buf: unknown): number;
  DecodeBufferToMesh(buf: unknown, mesh: DracoGeometryHandle): DracoWasmStatus;
  DecodeBufferToPointCloud(buf: unknown, cloud: DracoGeometryHandle): DracoWasmStatus;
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
  DecoderBuffer: new () => { Init(data: Int8Array, size: number): void };
  Mesh: new () => DracoGeometryHandle;
  PointCloud: new () => DracoGeometryHandle;
  TRIANGULAR_MESH: number;
  POINT_CLOUD: number;
  DT_INT8: number;
  DT_UINT8: number;
  DT_INT16: number;
  DT_UINT16: number;
  DT_UINT32: number;
  DT_FLOAT32: number;
  HEAP8: Int8Array;
  HEAPU8: Uint8Array;
  HEAP16: Int16Array;
  HEAPU16: Uint16Array;
  HEAPU32: Uint32Array;
  HEAPF32: Float32Array;
  _malloc(size: number): number;
  _free(ptr: number): void;
  destroy(obj: unknown): void;
}

const coreRequire = createRequire(import.meta.url);
const dracoWasmCache = new Map<string, Uint8Array>();
let cachedDracoDecoder: DracoDecoderModuleLike | null = null;
let dracoDecoderInitPromise: Promise<DracoDecoderModuleLike | null> | null = null;
let dracoEncoderInitPromise: Promise<unknown | null> | null = null;

function resolveDracoWasmCandidates(filename: "draco_decoder_gltf.wasm" | "draco_encoder.wasm"): string[] {
  const candidates: string[] = [];
  try {
    candidates.push(coreRequire.resolve(`draco3dgltf/${filename}`));
  } catch {
    // Bundled runtime (ASAR / extra-runtime worker) resolves via adjacent / resources paths below.
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.join(here, filename));
    candidates.push(path.resolve(here, "../draco", filename));
  } catch {
    // ignore
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, "pressmake-runtime", "draco", filename));
  }
  return candidates;
}

/** Loads a Draco WASM binary from node_modules or staged Desktop runtime paths. */
export async function resolveDracoWasmBinary(
  filename: "draco_decoder_gltf.wasm" | "draco_encoder.wasm",
): Promise<Uint8Array | undefined> {
  const cached = dracoWasmCache.get(filename);
  if (cached) return cached;
  for (const candidate of resolveDracoWasmCandidates(filename)) {
    if (!existsSync(candidate)) continue;
    try {
      const bytes = await readFile(candidate);
      const out = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      dracoWasmCache.set(filename, out);
      return out;
    } catch {
      // Try next candidate path.
    }
  }
  return undefined;
}

async function loadDraco3dGltfFactory(): Promise<{
  createDecoderModule: (opts?: { wasmBinary?: Uint8Array }) => Promise<DracoDecoderModuleLike>;
  createEncoderModule: (opts?: { wasmBinary?: Uint8Array }) => Promise<unknown>;
}> {
  // @ts-expect-error draco3dgltf ships CommonJS without bundled TypeScript declarations
  const mod = await import("draco3dgltf");
  const resolved = (mod as { default?: unknown }).default ?? mod;
  return resolved as {
    createDecoderModule: (opts?: { wasmBinary?: Uint8Array }) => Promise<DracoDecoderModuleLike>;
    createEncoderModule: (opts?: { wasmBinary?: Uint8Array }) => Promise<unknown>;
  };
}

/** Returns the singleton initialized Draco decoder module (used by `inspectGlbBuffer` and `@gltf-transform`). */
export async function getDracoDecoderModule(): Promise<unknown | null> {
  if (cachedDracoDecoder) return cachedDracoDecoder;
  if (!dracoDecoderInitPromise) {
    dracoDecoderInitPromise = (async () => {
      try {
        const draco3d = await loadDraco3dGltfFactory();
        const wasmBinary = await resolveDracoWasmBinary("draco_decoder_gltf.wasm");
        const instance = await draco3d.createDecoderModule(wasmBinary ? { wasmBinary } : {});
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
        const draco3d = await loadDraco3dGltfFactory();
        const wasmBinary = await resolveDracoWasmBinary("draco_encoder.wasm");
        return await draco3d.createEncoderModule(wasmBinary ? { wasmBinary } : {});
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

interface DecodedDracoPrimitive {
  numPoints: number;
  numFaces: number;
  indices: DecodedAccessorView | null;
  attributes: Map<string, DecodedAccessorView>;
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

function readDracoAttributeView(
  draco: DracoDecoderModuleLike,
  decoder: DracoDecoderInstance,
  geom: DracoGeometryHandle,
  attr: DracoAttributeHandle,
  numPoints: number,
  expectedComponents: number,
  componentType: number,
  normalized: boolean,
  forceFloat32: boolean,
): DecodedAccessorView | null {
  if (attr.num_components() !== expectedComponents) return null;
  const totalValues = numPoints * expectedComponents;
  if (!Number.isSafeInteger(totalValues) || totalValues <= 0) return null;

  let dracoType: number;
  let bytesPerElement: number;
  let effectiveComponentType = componentType;
  let applyNormalized = normalized;
  if (forceFloat32 || componentType === 5126) {
    dracoType = draco.DT_FLOAT32;
    bytesPerElement = 4;
    effectiveComponentType = 5126;
    applyNormalized = false;
  } else if (componentType === 5120) {
    dracoType = draco.DT_INT8;
    bytesPerElement = 1;
  } else if (componentType === 5121) {
    dracoType = draco.DT_UINT8;
    bytesPerElement = 1;
  } else if (componentType === 5122) {
    dracoType = draco.DT_INT16;
    bytesPerElement = 2;
  } else if (componentType === 5123) {
    dracoType = draco.DT_UINT16;
    bytesPerElement = 2;
  } else if (componentType === 5125) {
    dracoType = draco.DT_UINT32;
    bytesPerElement = 4;
  } else {
    return null;
  }

  const byteLength = totalValues * bytesPerElement;
  const ptr = draco._malloc(byteLength);
  if (!ptr) return null;
  try {
    const ok = decoder.GetAttributeDataArrayForAllPoints(geom, attr, dracoType, byteLength, ptr);
    if (!ok) return null;
    let data: ArrayLike<number>;
    if (dracoType === draco.DT_FLOAT32) {
      data = new Float32Array(draco.HEAPF32.buffer, ptr, totalValues).slice();
    } else if (dracoType === draco.DT_INT8) {
      data = new Int8Array(draco.HEAP8.buffer, ptr, totalValues).slice();
    } else if (dracoType === draco.DT_UINT8) {
      data = new Uint8Array(draco.HEAPU8.buffer, ptr, totalValues).slice();
    } else if (dracoType === draco.DT_INT16) {
      data = new Int16Array(draco.HEAP16.buffer, ptr, totalValues).slice();
    } else if (dracoType === draco.DT_UINT16) {
      data = new Uint16Array(draco.HEAPU16.buffer, ptr, totalValues).slice();
    } else {
      data = new Uint32Array(draco.HEAPU32.buffer, ptr, totalValues).slice();
    }
    const read = applyNormalized
      ? (v: number, c: number) => dequantizeAccessorComponent(data[v * expectedComponents + c]!, effectiveComponentType, true)
      : (v: number, c: number) => data[v * expectedComponents + c]!;
    return { count: numPoints, read };
  } finally {
    draco._free(ptr);
  }
}

function decodeDracoPrimitive(
  draco: DracoDecoderModuleLike,
  slice: Buffer,
  dracoExt: Record<string, unknown>,
  prim: Record<string, unknown>,
  accessors: (Record<string, unknown> | undefined)[],
  needsSkinning: boolean,
  strictLimits?: { maxTriangles: number; maxVertices: number },
): DecodedDracoPrimitive | null {
  const dracoAttrMap = asRecord(dracoExt.attributes);
  const primAttrs = asRecord(prim.attributes);
  if (!dracoAttrMap || !primAttrs) return null;

  const decoder = new draco.Decoder();
  const decBuf = new draco.DecoderBuffer();
  let geom: DracoGeometryHandle | null = null;
  try {
    decBuf.Init(new Int8Array(slice.buffer, slice.byteOffset, slice.byteLength), slice.byteLength);
    const geomType = decoder.GetEncodedGeometryType(decBuf);
    let status: DracoWasmStatus;
    if (geomType === draco.TRIANGULAR_MESH) {
      geom = new draco.Mesh();
      status = decoder.DecodeBufferToMesh(decBuf, geom);
    } else if (geomType === draco.POINT_CLOUD) {
      geom = new draco.PointCloud();
      status = decoder.DecodeBufferToPointCloud(decBuf, geom);
    } else {
      return null;
    }
    if (!status.ok() || geom.ptr === 0) return null;

    const numPoints = geom.num_points();
    const numFaces = geomType === draco.TRIANGULAR_MESH ? geom.num_faces() : 0;
    const maxVertices = strictLimits
      ? Math.min(strictLimits.maxVertices, MAX_DRACO_DECODE_VERTICES)
      : MAX_DRACO_DECODE_VERTICES;
    const maxElements = strictLimits
      ? Math.min(Math.max(strictLimits.maxVertices, strictLimits.maxTriangles * 3), MAX_DRACO_DECODE_ELEMENTS)
      : MAX_DRACO_DECODE_ELEMENTS;
    if (
      !Number.isSafeInteger(numPoints) ||
      numPoints < 1 ||
      numPoints > maxVertices ||
      !Number.isSafeInteger(numFaces) ||
      numFaces < 0 ||
      numFaces * 3 > maxElements
    ) {
      return null;
    }

    // Verify all declared Draco attributes resolve cleanly to valid unique IDs.
    for (const [semantic, rawUniqueId] of Object.entries(dracoAttrMap)) {
      if (typeof rawUniqueId !== "number" || !Number.isSafeInteger(rawUniqueId) || rawUniqueId < 0) {
        return null;
      }
      const attrHandle = decoder.GetAttributeByUniqueId(geom, rawUniqueId);
      if (!attrHandle) return null;
      const accIdx = primAttrs[semantic];
      const acc = typeof accIdx === "number" ? accessors[accIdx] : undefined;
      if (acc && typeof acc.count === "number" && acc.count !== numPoints) {
        return null;
      }
    }

    let indices: DecodedAccessorView | null = null;
    if (geomType === draco.TRIANGULAR_MESH && numFaces > 0) {
      const numIndices = numFaces * 3;
      const idxAccIdx = typeof prim.indices === "number" ? prim.indices : -1;
      const idxAcc = idxAccIdx >= 0 ? accessors[idxAccIdx] : undefined;
      if (idxAcc && typeof idxAcc.count === "number" && idxAcc.count !== numIndices) {
        return null;
      }
      const byteSize = numIndices * 4;
      const ptr = draco._malloc(byteSize);
      if (!ptr) return null;
      try {
        if (!decoder.GetTrianglesUInt32Array(geom, byteSize, ptr)) return null;
        const arr = new Uint32Array(draco.HEAPU32.buffer, ptr, numIndices).slice();
        indices = { count: numIndices, read: (i) => arr[i]! };
      } finally {
        draco._free(ptr);
      }
    }

    const decodedAttributes = new Map<string, DecodedAccessorView>();
    const wantedSemantics = new Set<string>(["POSITION"]);
    if (needsSkinning) {
      for (const key of Object.keys(dracoAttrMap)) {
        if (/^(?:JOINTS|WEIGHTS)_\d+$/.test(key)) wantedSemantics.add(key);
      }
    }
    for (const semantic of wantedSemantics) {
      const uniqueId = dracoAttrMap[semantic];
      if (typeof uniqueId !== "number") continue;
      const accIdx = primAttrs[semantic];
      const acc = typeof accIdx === "number" ? accessors[accIdx] : undefined;
      if (!acc) return null;
      const expectedComponents = semantic === "POSITION" ? 3 : 4;
      const attrHandle = decoder.GetAttributeByUniqueId(geom, uniqueId);
      if (!attrHandle) return null;
      const view = readDracoAttributeView(
        draco,
        decoder,
        geom,
        attrHandle,
        numPoints,
        expectedComponents,
        Number(acc.componentType),
        acc.normalized === true,
        semantic === "POSITION",
      );
      if (!view) return null;
      decodedAttributes.set(semantic, view);
    }

    return { numPoints, numFaces, indices, attributes: decodedAttributes };
  } catch {
    return null;
  } finally {
    if (geom) {
      try {
        draco.destroy(geom);
      } catch {
        // ignore
      }
    }
    try {
      draco.destroy(decBuf);
    } catch {
      // ignore
    }
    try {
      draco.destroy(decoder);
    } catch {
      // ignore
    }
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
  skinCount: number;
  jointCount: number;
  jointNames: string[];
  hasSkinningAttributes: boolean;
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

function multiplyMatrices(parent: Mat4, local: Mat4): Mat4 {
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
    const matrix = multiplyMatrices(parentIndex === null ? IDENTITY : result.get(parentIndex)!.matrix, nodeMatrix(node));
    result.set(index, { node, matrix, parentIndex });
    for (const child of asArray(node.children)) pending.push({ index: child, parentIndex: index });
  }
  return result;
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
  if (accessor?.type !== "VEC3" || typeof accessor.count !== "number" || accessor.count < 1 ||
      !isFiniteVec3(accessor.min) || !isFiniteVec3(accessor.max)) return;
  const point = (x: number, y: number, z: number) => visit(
    transformGltfCoordinate(matrix, x, y, z, 0),
    transformGltfCoordinate(matrix, x, y, z, 1),
    transformGltfCoordinate(matrix, x, y, z, 2),
  );
  // A rotated or sheared local AABB can overstate a primitive's actual world bounds.
  const positions = [1, 2, 4, 6, 8, 9].some(i => matrix[i] !== 0) ? readPositions() : undefined;
  if (positions) {
    for (let v = 0; v < positions.count; v++) point(positions.read(v, 0), positions.read(v, 1), positions.read(v, 2));
    return;
  }
  const min = dequantizeAccessorVec3(accessor.min, accessor);
  const max = dequantizeAccessorVec3(accessor.max, accessor);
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
  const dracoDeclaredInHeader =
    extensionsUsed.includes(DRACO_EXTENSION) || extensionsRequired.includes(DRACO_EXTENSION);
  const dracoDataUriCache = new Map<number, Buffer>();
  let dracoPrimitiveCount = 0;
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

  let primitiveCount = 0;
  let vertexCount = 0;
  let triangleCount = 0;
  let checkedVertices = 0;
  let checkedElements = 0;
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

      const dracoExt = asRecord(asRecord(prim.extensions)?.[DRACO_EXTENSION]);
      const hasDraco = dracoExt !== undefined;
      let dracoDecoded: DecodedDracoPrimitive | null = null;
      if (hasDraco) {
        dracoPrimitiveCount++;
        const dracoViewIndex = typeof dracoExt.bufferView === "number" && Number.isSafeInteger(dracoExt.bufferView)
          ? dracoExt.bufferView
          : -1;
        const dracoSlice = dracoViewIndex >= 0
          ? getBufferViewSlice(dracoViewIndex, views, buffers, binary, dracoDataUriCache)
          : undefined;
        if (cachedDracoDecoder && dracoSlice) {
          dracoDecoded = decodeDracoPrimitive(
            cachedDracoDecoder,
            dracoSlice,
            dracoExt,
            prim,
            accessors,
            node.skin !== undefined,
            strictGeometry,
          );
        }
        if (!dracoDecoded) {
          compressedExtensionsFound.add(DRACO_EXTENSION);
        }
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
        if (compressedExtensionsFound.size > 0) throw new Error("Cannot verify compressed glTF geometry");
        if (triangleCount > strictGeometry.maxTriangles) throw new Error("glTF geometry exceeds its triangle budget");
        checkedElements += elemCount;
        if (checkedElements > strictGeometry.maxVertices || checkedVertices + posCount > strictGeometry.maxVertices) {
          throw new Error("glTF geometry exceeds its vertex budget");
        }
      }
      const dracoPos = dracoDecoded?.attributes.get("POSITION");
      const positions = dracoPos
        ? dracoPos
        : hasDraco || (!strictGeometry && node.skin === undefined)
          ? undefined
          : readAccessor(posIdx, "VEC3");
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
        validatePositions(positions, node.skin === undefined ? extendBounds : undefined);
        for (const target of asArray(prim.targets)) {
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
            return inverseBind ? multiplyMatrices(world, IDENTITY.map((_, k) => inverseBind.read(i, k))) : world;
          });
          const influences = Object.keys(attrs ?? {}).filter(key => /^JOINTS_\d+$/.test(key)).map(key => {
            const weightsKey = "WEIGHTS_" + key.slice(7);
            const j = attrs![key], w = attrs![weightsKey];
            const jointsAcc = accessors[Number(j)], weightsAcc = accessors[Number(w)];
            if (!jointsAcc || !weightsAcc || ![5121,5123].includes(Number(jointsAcc.componentType)) || jointsAcc.normalized ||
                !(weightsAcc.componentType === 5126 || ([5121,5123].includes(Number(weightsAcc.componentType)) && weightsAcc.normalized === true))) return;
            const indices = dracoDecoded?.attributes.get(key) ?? readAccessor(j, "VEC4");
            const weights = dracoDecoded?.attributes.get(weightsKey) ?? readAccessor(w, "VEC4");
            return indices?.count === posCount && weights?.count === posCount ? { indices, weights } : undefined;
          });
          let usable = !!bindValid && !!positions && posCount > 0 && attrs?.JOINTS_0 !== undefined && influences.length > 0 &&
            influences.every(Boolean) && joints.length > 0 && jointMatrices.every(Boolean);
          for (let v = 0; usable && v < posCount; v++) {
            const x = positions!.read(v,0), y = positions!.read(v,1), z = positions!.read(v,2);
            let tx = 0, ty = 0, tz = 0, total = 0;
            for (const set of influences) for (let channel = 0; channel < 4; channel++) {
              const m = jointMatrices[set!.indices.read(v,channel)], w = set!.weights.read(v,channel);
              if (!m || !Number.isFinite(w) || w < 0) { usable = false; break; }
              if (w === 0) continue;
              total += w;
              tx += w * transform(m,x,y,z,0);
              ty += w * transform(m,x,y,z,1);
              tz += w * transform(m,x,y,z,2);
            }
            if (total > 0 && usable) extendBounds(tx/total, ty/total, tz/total);
            else usable = false;
          }
          if (usable) {
            hasSkinningAttributes = true;
            for (const j of joints) jointIndices.add(j as number);
          } else invalidSkin = true;
        }
      } else if (!strictGeometry) {
        if (dracoPos) {
          for (let v = 0; v < dracoPos.count; v++) {
            if (v % 4096 === 0) signal?.throwIfAborted();
            const x = dracoPos.read(v, 0), y = dracoPos.read(v, 1), z = dracoPos.read(v, 2);
            extendBounds(transform(matrix, x, y, z, 0), transform(matrix, x, y, z, 1), transform(matrix, x, y, z, 2));
          }
        } else {
          visitGltfPositionBounds(posAcc, matrix, () => hasDraco ? undefined : readAccessor(posIdx, "VEC3"), extendBounds);
        }
      }
    }
  }
  if (dracoDeclaredInHeader && dracoPrimitiveCount === 0 && primitiveCount === 0) {
    compressedExtensionsFound.add(DRACO_EXTENSION);
  }
  if (strictGeometry && invalidSkin) throw new Error("Invalid glTF skinning attributes");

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
  const CORE_HUMANOID_TOKENS = [
    ["hips", "hip", "pelvis"],
    ["spine", "chest"],
    ["head"],
    ["upperarm_l", "arm_upperl", "leftarm", "arm_l"],
    ["lowerarm_l", "arm_lowerl", "leftforearm", "forearm_l"],
    ["upperarm_r", "arm_upperr", "rightarm", "arm_r"],
    ["lowerarm_r", "arm_lowerr", "rightforearm", "forearm_r"],
    ["thigh_l", "leg_upperl", "leftupleg", "upleg_l"],
    ["calf_l", "leg_lowerl", "leftleg", "shin_l"],
    ["foot_l", "footl", "leftfoot"],
    ["thigh_r", "leg_upperr", "rightupleg", "upleg_r"],
    ["calf_r", "leg_lowerr", "rightleg", "shin_r"],
    ["foot_r", "footr", "rightfoot"],
  ];
  const lowerJoints = jointNames.map((n) => n.toLowerCase().replace(/[^a-z0-9_]/g, ""));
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
    skinCount: skins.length,
    jointCount: jointIndices.size,
    jointNames,
    hasSkinningAttributes: hasSkinningAttributes && !invalidSkin,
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
