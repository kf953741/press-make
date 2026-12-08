/**
 * Deterministic GLB decoding, pre-allocation budget enforcement, scene-node transform composition,
 * reflection/winding canonicalization, exact UV-seam welding, and body vs. detached-island isolation.
 */

import { Document, Logger, NodeIO, type Mesh, type Node, type Primitive } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { DRACO_EXTENSION, getDracoDecoderModule, inspectGlbBufferAsync, readGlbDocument } from "../glb.js";
import { parseGltfDataUri } from "../gltf-accessors.js";
import {
  m4LinearDet,
  m4Mul,
  m4NormalMatrix3,
  m4TransformDirection,
  m4TransformPoint,
  MAT4_IDENTITY,
  m4FromTRS,
  qFromAxisAngle,
  VEC3_Y,
  v3Normalize,
} from "./math.js";
import {
  checkRigCancelled,
  type LocalHumanoidRigBudgets,
  type LocalRigReasonCode,
  type Mat4,
  type Vec3,
} from "./types.js";

export const DEFAULT_RIG_BUDGETS: Required<LocalHumanoidRigBudgets> = {
  maxFileBytes: 100 * 1024 * 1024,
  maxVertices: 600_000,
  maxTriangles: 300_000,
  maxPrimitives: 256,
  maxNodes: 2_048,
  maxDecodedAccessorBytes: 128 * 1024 * 1024,
  maxVoxelResolution: 96,
  maxTriangleBoxChecks: 18_000_000,
  maxFallbackVertexRatio: 0.25,
};

export function resolveRigBudgets(overrides?: LocalHumanoidRigBudgets): Required<LocalHumanoidRigBudgets> {
  const cap = (value: number | undefined, maximum: number) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : maximum;
  const defaults = DEFAULT_RIG_BUDGETS;
  const fallback = overrides?.maxFallbackVertexRatio;
  return {
    maxFileBytes: cap(overrides?.maxFileBytes, defaults.maxFileBytes),
    maxVertices: cap(overrides?.maxVertices, defaults.maxVertices),
    maxTriangles: cap(overrides?.maxTriangles, defaults.maxTriangles),
    maxPrimitives: cap(overrides?.maxPrimitives, defaults.maxPrimitives),
    maxNodes: cap(overrides?.maxNodes, defaults.maxNodes),
    maxDecodedAccessorBytes: cap(overrides?.maxDecodedAccessorBytes, defaults.maxDecodedAccessorBytes),
    maxVoxelResolution: overrides?.maxVoxelResolution === 64 ? 64 : 96,
    maxTriangleBoxChecks: cap(overrides?.maxTriangleBoxChecks, defaults.maxTriangleBoxChecks),
    maxFallbackVertexRatio: typeof fallback === "number" && Number.isFinite(fallback) && fallback >= 0
      ? Math.min(fallback, defaults.maxFallbackVertexRatio) : defaults.maxFallbackVertexRatio,
  };
}

export interface FlattenedPrimitive {
  readonly primitiveIndex: number;
  readonly meshName: string;
  readonly nodeName: string;
  readonly sourcePrimitive: Primitive;
  readonly sourceMesh: Mesh;
  readonly sourceNode: Node;
  readonly vertexOffset: number;
  readonly vertexCount: number;
  readonly triangleOffset: number;
  readonly triangleCount: number;
  readonly reflected: boolean;
  /** Canonical actor-space positions (length = vertexCount * 3). */
  readonly positions: Float32Array;
  /** Canonical actor-space normals if present (length = vertexCount * 3). */
  readonly normals: Float32Array | null;
  /** Canonical actor-space tangents if present (length = vertexCount * 4). */
  readonly tangents: Float32Array | null;
  /** Canonical actor-space triangle indices local to this primitive (length = triangleCount * 3). */
  readonly indices: Uint32Array;
}

export type IslandClassification =
  | "body-core"
  | "rigid-small"
  | "draped-cloth"
  | "detached-weapon"
  | "unknown-large";

export interface ComponentInfo {
  readonly id: number;
  readonly triangleCount: number;
  readonly vertexCount: number;
  readonly surfaceArea: number;
  readonly min: Vec3;
  readonly max: Vec3;
  readonly centroid: Vec3;
  readonly classification: IslandClassification;
  readonly nearWeldBridges: number;
}

export interface AnalyzedActorGeometry {
  readonly sourceDoc: Document;
  readonly primitives: readonly FlattenedPrimitive[];
  /** Concatenated canonical actor-space positions across all primitives (N * 3). */
  readonly positions: Float32Array;
  /** Concatenated global triangle indices referencing `positions` (T * 3). */
  readonly indices: Uint32Array;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly zeroAreaTriangleCount: number;
  readonly heightMeters: number;
  readonly boundsMin: Vec3;
  readonly boundsMax: Vec3;
  readonly rawBoundsMin: Vec3;
  readonly rawBoundsMax: Vec3;
  readonly scaleFactor: number;
  readonly facingYawDeg: number;
  /** Exact seam-twin weld ID (tol = 1e-5 * H) for UV/material-seam parity. */
  readonly seamWeldId: Int32Array;
  readonly seamWeldCount: number;
  /** Analysis weld ID (tol = 2e-4 * H). */
  readonly analysisWeldId: Int32Array;
  readonly analysisWeldCount: number;
  readonly preWeldComponentId: Int32Array;
  readonly preWeldComponentCount: number;
  /** Component ID after reconciling shared boundary edges at UV/material seams. */
  readonly bodyIslandId: Int32Array;
  readonly postWeldComponentId: Int32Array;
  readonly postWeldComponentCount: number;
  readonly components: readonly ComponentInfo[];
  /** Per-vertex flag: 1 if vertex belongs to `body-core`, 0 for detached islands. */
  readonly isBodyCoreVertex: Uint8Array;
  /** Per-triangle flag: 1 if triangle belongs to `body-core` and has positive area. */
  readonly isBodyCoreTriangle: Uint8Array;
  readonly warnings: readonly string[];
}

export type GeometryDecodeOutcome =
  | { readonly ok: true; readonly geometry: AnalyzedActorGeometry }
  | {
      readonly ok: false;
      readonly reasonCodes: readonly LocalRigReasonCode[];
      readonly detail: string;
    };

function nodeLocalMatrix(node: Node): Mat4 {
  const m = node.getMatrix();
  if (m && m.length === 16) {
    return m as unknown as Mat4;
  }
  const t = node.getTranslation() as unknown as Vec3;
  const r = node.getRotation() as unknown as [number, number, number, number];
  const s = node.getScale() as unknown as Vec3;
  return m4FromTRS(t, r, s);
}

function isFiniteMat4(m: Mat4): boolean {
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(m[i]!)) return false;
  }
  return true;
}

function hasDegenerateLinearTransform(m: Mat4): boolean {
  const det = m4LinearDet(m);
  const scale = Math.hypot(m[0], m[1], m[2]) * Math.hypot(m[4], m[5], m[6]) * Math.hypot(m[8], m[9], m[10]);
  return !Number.isFinite(det) || !Number.isFinite(scale) || scale === 0 || Math.abs(det) <= scale * 1e-10;
}

type GlbObject = Record<string, unknown>;
const ACCESSOR_COMPONENT_BYTES: Readonly<Record<number, number>> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const ACCESSOR_LANES: Readonly<Record<string, number>> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

function glbObject(value: unknown): GlbObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as GlbObject : undefined;
}

function unsignedInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function fitsAccessorView(
  views: readonly unknown[],
  viewIndex: unknown,
  baseOffset: unknown,
  count: number,
  elementBytes: number,
  componentBytes: number,
  packed = false,
): boolean {
  const view = unsignedInt(viewIndex) ? glbObject(views[viewIndex]) : undefined;
  if (!view || !unsignedInt(view.byteLength)) return false;
  const offset = baseOffset ?? 0;
  const viewOffset = view.byteOffset ?? 0;
  const stride = view.byteStride ?? elementBytes;
  return unsignedInt(offset) && unsignedInt(viewOffset) && unsignedInt(stride) &&
    offset % componentBytes === 0 && viewOffset % componentBytes === 0 &&
    stride >= elementBytes && stride % componentBytes === 0 &&
    (view.byteStride === undefined || (!packed && stride >= 4 && stride <= 252 && stride % 4 === 0)) &&
    offset + (count - 1) * stride + elementBytes <= view.byteLength;
}

/** Pre-allocation GLB JSON sanity & budget check before decoding large geometry buffers. */
function prevalidateGlbHeaderAndBudgets(
  bytes: Uint8Array,
  budgets: Required<LocalHumanoidRigBudgets>,
  signal?: AbortSignal,
  cancelFlag?: Int32Array,
): { ok: true } | { ok: false; reasonCodes: LocalRigReasonCode[]; detail: string } {
  if (bytes.byteLength < 28) {
    return { ok: false, reasonCodes: ["malformed_glb"], detail: "GLB buffer is smaller than header" };
  }
  if (bytes.byteLength > budgets.maxFileBytes) {
    return {
      ok: false,
      reasonCodes: ["budget_exceeded"],
      detail: `GLB file size ${bytes.byteLength} exceeds budget ${budgets.maxFileBytes}`,
    };
  }
  let doc: Record<string, unknown>;
  let binary: Buffer | undefined;
  try {
    const parsed = readGlbDocument(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    doc = parsed.doc;
    binary = parsed.binary;
  } catch (err) {
    return {
      ok: false,
      reasonCodes: ["malformed_glb"],
      detail: err instanceof Error ? err.message : "Failed to parse GLB header",
    };
  }

  // Self-contained check: reject any external buffer or image URI before decoding.
  const buffers = Array.isArray(doc.buffers) ? doc.buffers : [];
  for (const buf of buffers) {
    const uri = (buf as { uri?: unknown })?.uri;
    if (typeof uri === "string" && !uri.startsWith("data:")) {
      return {
        ok: false,
        reasonCodes: ["not_self_contained"],
        detail: "External GLB buffers are unsupported",
      };
    }
  }
  const images = Array.isArray(doc.images) ? doc.images : [];
  for (const img of images) {
    const uri = (img as { uri?: unknown })?.uri;
    if (typeof uri === "string" && !uri.startsWith("data:")) {
      return {
        ok: false,
        reasonCodes: ["not_self_contained"],
        detail: "External GLB images are unsupported",
      };
    }
  }

  const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  const scenes = Array.isArray(doc.scenes) ? doc.scenes : [];
  if (nodes.length > budgets.maxNodes || scenes.length > 64) {
    return {
      ok: false,
      reasonCodes: ["budget_exceeded"],
      detail: "GLB exceeds its node or scene budget",
    };
  }

  const meshes = Array.isArray(doc.meshes) ? doc.meshes : [];
  const accessors = Array.isArray(doc.accessors) ? doc.accessors : [];
  const bufferViews = Array.isArray(doc.bufferViews) ? doc.bufferViews : [];
  const malformed = (detail: string) => ({ ok: false as const, reasonCodes: ["malformed_glb" as const], detail });
  const overBudget = (detail: string) => ({ ok: false as const, reasonCodes: ["budget_exceeded" as const], detail });
  if (accessors.length > 8_192 || bufferViews.length > 16_384 || meshes.length > budgets.maxPrimitives ||
      buffers.length > 256 || images.length > 256 || (Array.isArray(doc.materials) && doc.materials.length > 256)) {
    return overBudget("GLB exceeds its accessor, mesh or material count budget");
  }
  if ((Array.isArray(doc.skins) && doc.skins.length) || (Array.isArray(doc.animations) && doc.animations.length)) {
    return { ok: false, reasonCodes: ["unsupported_skin_inheritance"], detail: "Auto-rig requires a static source without authored skin or motion" };
  }

  // Accessors can alias one view or materialize a dense array from sparse data. Charge each decoded array.
  let decodedAccessorBytes = 0;
  for (let i = 0; i < accessors.length; i++) {
    const acc = glbObject(accessors[i]);
    const bytes = typeof acc?.componentType === "number" ? ACCESSOR_COMPONENT_BYTES[acc.componentType] : undefined;
    const type = typeof acc?.type === "string" ? acc.type : "";
    const lanes = ACCESSOR_LANES[type];
    if (!acc || !bytes || typeof lanes !== "number" || !unsignedInt(acc.count) || acc.count === 0 ||
        (acc.normalized !== undefined && typeof acc.normalized !== "boolean") ||
        (acc.normalized && (acc.componentType === 5125 || acc.componentType === 5126))) {
      return malformed(`Accessor[${i}] has invalid format or count`);
    }
    if (acc.count > Math.max(budgets.maxVertices, budgets.maxTriangles * 3)) {
      return overBudget(`Accessor[${i}] exceeds the element count budget`);
    }
    const matrixSize = type.startsWith("MAT") ? Number(type[3]) : 0;
    const elementBytes = matrixSize ? Math.ceil(matrixSize * bytes / 4) * 4 * matrixSize : lanes * bytes;
    decodedAccessorBytes += acc.count * Math.max(elementBytes, lanes * 4);
    if (decodedAccessorBytes > budgets.maxDecodedAccessorBytes) return overBudget("Decoded GLB accessors exceed the memory budget");
    if (acc.bufferView !== undefined && !fitsAccessorView(bufferViews, acc.bufferView, acc.byteOffset, acc.count, elementBytes, bytes)) {
      return malformed(`Accessor[${i}] exceeds its bufferView or has invalid alignment`);
    }
    if (acc.sparse === undefined) continue;
    const sparse = glbObject(acc.sparse);
    const indices = glbObject(sparse?.indices);
    const values = glbObject(sparse?.values);
    if (!sparse || !indices || !values || !unsignedInt(sparse.count) || sparse.count === 0 || sparse.count > acc.count ||
        !(indices.componentType === 5121 || indices.componentType === 5123 || indices.componentType === 5125)) {
      return malformed(`Accessor[${i}] has malformed sparse data`);
    }
    const indexBytes = ACCESSOR_COMPONENT_BYTES[indices.componentType]!;
    if (!fitsAccessorView(bufferViews, indices.bufferView, indices.byteOffset, sparse.count, indexBytes, indexBytes, true) ||
        !fitsAccessorView(bufferViews, values.bufferView, values.byteOffset, sparse.count, elementBytes, bytes, true)) {
      return malformed(`Accessor[${i}] sparse data exceeds its bufferViews or has invalid alignment`);
    }
  }

  let totalPrimitives = 0;
  let estVerts = 0;
  let estTris = 0;
  const meshCounts: { primitives: number; vertices: number; triangles: number; decodedBytes: number }[] = [];
  for (const m of meshes) {
    const prims = Array.isArray((m as { primitives?: unknown[] })?.primitives)
      ? ((m as { primitives: unknown[] }).primitives)
      : [];
    const beforeVerts = estVerts;
    const beforeTris = estTris;
    let meshBytes = 0;
    for (const rawPrim of prims) {
      totalPrimitives += 1;
      if (totalPrimitives > budgets.maxPrimitives) {
        return {
          ok: false,
          reasonCodes: ["budget_exceeded"],
          detail: `Primitive count exceeds budget ${budgets.maxPrimitives}`,
        };
      }
      const prim = glbObject(rawPrim);
      if (!prim) return malformed("GLB contains an invalid mesh primitive");
      const attributes = glbObject(prim.attributes);
      if (!attributes) return malformed("Primitive is missing its vertex attributes");
      const attributeEntries = Object.entries(attributes);
      if (attributeEntries.length > 32) return overBudget("Primitive exceeds its vertex attribute count budget");
      if (prim.targets !== undefined || attributeEntries.some(([name]) => /^(?:JOINTS|WEIGHTS)_/.test(name))) {
        return { ok: false, reasonCodes: ["unsupported_skin_inheritance"], detail: "Auto-rig requires a source without skin attributes or morph targets" };
      }
      const mode = prim.mode === undefined ? 4 : prim.mode;
      if (mode !== 4) {
        return {
          ok: false,
          reasonCodes: ["unsupported_primitive_mode"],
          detail: `Unsupported primitive mode ${String(mode)}; expected TRIANGLES (4)`,
        };
      }
      const pos = unsignedInt(attributes.POSITION) ? glbObject(accessors[attributes.POSITION]) : undefined;
      if (pos?.type !== "VEC3" || !unsignedInt(pos.count)) return malformed("Primitive is missing a valid POSITION accessor");
      const compressed = glbObject(glbObject(prim.extensions)?.[DRACO_EXTENSION]);
      const compressedAttributes = glbObject(compressed?.attributes);
      for (const [name, index] of attributeEntries) {
        const attr = unsignedInt(index) ? glbObject(accessors[index]) : undefined;
        if (!attr || attr.count !== pos.count ||
            (attr.bufferView === undefined && attr.sparse === undefined && !unsignedInt(compressedAttributes?.[name])) ||
            (name === "NORMAL" && attr.type !== "VEC3") ||
            (name === "TANGENT" && attr.type !== "VEC4") ||
            (name.startsWith("TEXCOORD_") && attr.type !== "VEC2") ||
            (name.startsWith("COLOR_") && attr.type !== "VEC3" && attr.type !== "VEC4")) {
          return malformed(`Primitive has an invalid ${name} accessor`);
        }
        meshBytes += pos.count * ACCESSOR_LANES[String(attr.type)]! * 4;
      }
      const indices = unsignedInt(prim.indices) ? glbObject(accessors[prim.indices]) : undefined;
      if (prim.indices !== undefined && (!indices || indices.type !== "SCALAR" || indices.normalized ||
          !(indices.componentType === 5121 || indices.componentType === 5123 || indices.componentType === 5125) ||
          (indices.bufferView === undefined && indices.sparse === undefined && !compressed))) {
        return malformed("Primitive has an invalid indices accessor");
      }
      const indicesCount = indices?.count ?? pos.count;
      if (!unsignedInt(indicesCount) || indicesCount % 3 !== 0) return malformed("Triangle index count must be a multiple of three");
      estVerts += pos.count;
      estTris += indicesCount / 3;
      meshBytes += indicesCount * 4 + pos.count * 20;
    }
    meshCounts.push({ primitives: prims.length, vertices: estVerts - beforeVerts, triangles: estTris - beforeTris, decodedBytes: meshBytes });
  }

  if (totalPrimitives === 0 || estVerts === 0 || estTris === 0) {
    return {
      ok: false,
      reasonCodes: ["no_drawable_geometry"],
      detail: "GLB contains no drawable triangle primitives",
    };
  }
  if (estVerts > budgets.maxVertices || estTris > budgets.maxTriangles) {
    return {
      ok: false,
      reasonCodes: ["budget_exceeded"],
      detail: `Geometry budget exceeded (vertices=${estVerts}/${budgets.maxVertices}, triangles=${estTris}/${budgets.maxTriangles})`,
    };
  }
  // Count the expanded geometry of all drawable nodes before starting either decoder.
  let expandedPrimitives = 0;
  let expandedVertices = 0;
  let expandedTriangles = 0;
  let expandedBytes = 0;
  for (const value of nodes) {
    const node = glbObject(value);
    if (!node || glbObject(node.extensions)?.EXT_mesh_gpu_instancing !== undefined) {
      return malformed("Unsupported GLB scene node or GPU instancing");
    }
    for (const [key, length] of [["matrix", 16], ["translation", 3], ["rotation", 4], ["scale", 3]] as const) {
      const transform = node[key];
      if (transform !== undefined && (!Array.isArray(transform) || transform.length !== length ||
          !transform.every(element => typeof element === "number" && Number.isFinite(element)))) {
        return { ok: false, reasonCodes: ["nonfinite_geometry"], detail: `Invalid node ${key}` };
      }
    }
    if (Array.isArray(node.matrix) && (node.matrix[3] !== 0 || node.matrix[7] !== 0 || node.matrix[11] !== 0 || node.matrix[15] !== 1 ||
        node.translation !== undefined || node.rotation !== undefined || node.scale !== undefined)) {
      return malformed("GLB node matrix must be affine and exclusive of TRS");
    }
    if (Array.isArray(node.rotation) && Math.abs(Math.hypot(...node.rotation) - 1) > 1e-3) {
      return malformed("GLB node quaternion is not normalized");
    }
    if (node.mesh === undefined) continue;
    const counts = unsignedInt(node.mesh) ? meshCounts[node.mesh] : undefined;
    if (!counts?.primitives) return malformed("GLB node references a missing mesh");
    expandedPrimitives += counts.primitives;
    expandedVertices += counts.vertices;
    expandedTriangles += counts.triangles;
    expandedBytes += counts.decodedBytes;
    if (expandedPrimitives > budgets.maxPrimitives || expandedVertices > budgets.maxVertices || expandedTriangles > budgets.maxTriangles) {
      return overBudget("Expanded scene instances exceed the geometry budget");
    }
    if (expandedBytes > budgets.maxDecodedAccessorBytes) return overBudget("Expanded scene instances exceed the decoded memory budget");
  }

  const decodedBuffers = new Map<number, Buffer>();
  if (binary && glbObject(buffers[0])?.uri === undefined) decodedBuffers.set(0, binary);
  const accessorBytes = (viewIndex: number) => {
    const view = glbObject(bufferViews[viewIndex]);
    if (!view || !unsignedInt(view.buffer) || !unsignedInt(view.byteLength)) return;
    const buffer = glbObject(buffers[view.buffer]);
    if (!buffer || !unsignedInt(buffer.byteLength)) return;
    if (typeof buffer.uri === "string" && !decodedBuffers.has(view.buffer)) {
      const data = parseGltfDataUri(buffer.uri);
      if (!data || data.bytes.length < buffer.byteLength) return;
      decodedBuffers.set(view.buffer, data.bytes);
    }
    const data = decodedBuffers.get(view.buffer);
    const offset = view.byteOffset ?? 0;
    if (!data || !unsignedInt(offset) || offset + view.byteLength > Math.min(data.length, buffer.byteLength)) return;
    return { data, offset, stride: view.byteStride as number | undefined };
  };
  // Check float values and sparse index order before NodeIO materializes vertex arrays.
  for (const [index, raw] of accessors.entries()) {
    const acc = glbObject(raw)!;
    const count = acc.count as number;
    const lanes = ACCESSOR_LANES[acc.type as string]!;
    const sparse = glbObject(acc.sparse);
    const sections: { view: number; byteOffset: number; elements: number }[] = [];
    if (acc.componentType === 5126 && acc.bufferView !== undefined) {
      sections.push({ view: acc.bufferView as number, byteOffset: (acc.byteOffset as number | undefined) ?? 0, elements: count });
    }
    if (sparse) {
      const ids = glbObject(sparse.indices)!;
      const idsBytes = accessorBytes(ids.bufferView as number);
      if (!idsBytes) return malformed(`Accessor[${index}] sparse indices are outside the embedded data`);
      const length = sparse.count as number;
      const size = ACCESSOR_COMPONENT_BYTES[ids.componentType as number]!;
      const start = idsBytes.offset + ((ids.byteOffset as number | undefined) ?? 0);
      let previous = -1;
      for (let element = 0; element < length; element++) {
        if ((element & 8191) === 0) checkRigCancelled(signal, cancelFlag);
        const next = idsBytes.data.readUIntLE(start + element * size, size);
        if (next <= previous || next >= count) return malformed(`Accessor[${index}] has invalid sparse indices`);
        previous = next;
      }
      const values = glbObject(sparse.values)!;
      if (acc.componentType === 5126) {
        sections.push({ view: values.bufferView as number, byteOffset: (values.byteOffset as number | undefined) ?? 0, elements: length });
      }
    }
    for (const { view, byteOffset, elements } of sections) {
      const source = accessorBytes(view);
      if (!source) return malformed(`Accessor[${index}] is outside the embedded data`);
      const stride = source.stride ?? lanes * 4;
      const start = source.offset + byteOffset;
      for (let element = 0; element < elements; element++) {
        if ((element & 8191) === 0) checkRigCancelled(signal, cancelFlag);
        for (let lane = 0; lane < lanes; lane++) {
          if (!Number.isFinite(source.data.readFloatLE(start + element * stride + lane * 4))) {
            return { ok: false, reasonCodes: ["nonfinite_geometry"], detail: `Accessor[${index}] contains a non-finite value` };
          }
        }
      }
    }
  }
  return { ok: true };
}

/**
 * Spatial positional weld with 27-neighbor search using Union-Find so boundary splits never miss twins.
 * Runs in O(N) average time (~10–25 ms on 70k vertices).
 */
function buildPositionalWeld(
  positions: Float32Array,
  vertexCount: number,
  tolerance: number,
  signal?: AbortSignal,
  cancelFlag?: Int32Array,
): { weldId: Int32Array; weldCount: number } | null {
  const parent = new Int32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) parent[i] = i;

  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r]!;
    let cur = x;
    while (cur !== r) {
      const next = parent[cur]!;
      parent[cur] = r;
      cur = next;
    }
    return r;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      if (ra < rb) parent[rb] = ra;
      else parent[ra] = rb;
    }
  };

  const cellSize = Math.max(tolerance, 1e-6);
  const invCell = 1 / cellSize;
  const tolSq = tolerance * tolerance;
  // Three 17-bit cell coordinates fit exactly in a JS number.
  let useNumericKey = true;
  for (let i = 0; i < vertexCount; i++) {
    const x = Math.abs(positions[i * 3]! * invCell);
    const y = Math.abs(positions[i * 3 + 1]! * invCell);
    const z = Math.abs(positions[i * 3 + 2]! * invCell);
    if (x > 60_000 || y > 60_000 || z > 60_000) {
      useNumericKey = false;
      break;
    }
  }

  const OFFSET = 65_536;
  const STRIDE_Y = 131_072; // 2^17
  const STRIDE_X = STRIDE_Y * STRIDE_Y; // 2^34
  let comparisonsRemaining = 18_000_000;

  if (useNumericKey) {
    const buckets = new Map<number, number[]>();
    for (let i = 0; i < vertexCount; i++) {
      if ((i & 8191) === 0) checkRigCancelled(signal, cancelFlag);
      const px = positions[i * 3]!;
      const py = positions[i * 3 + 1]!;
      const pz = positions[i * 3 + 2]!;
      const gx = Math.floor(px * invCell);
      const gy = Math.floor(py * invCell);
      const gz = Math.floor(pz * invCell);
      for (let dx = -1; dx <= 1; dx++) {
        const kx = (gx + dx + OFFSET) * STRIDE_X;
        for (let dy = -1; dy <= 1; dy++) {
          const kxy = kx + (gy + dy + OFFSET) * STRIDE_Y;
          for (let dz = -1; dz <= 1; dz++) {
            const list = buckets.get(kxy + (gz + dz + OFFSET));
            if (!list) continue;
            for (let k = 0; k < list.length; k++) {
              if (--comparisonsRemaining < 0) return null;
              const j = list[k]!;
              const ddx = px - positions[j * 3]!;
              const ddy = py - positions[j * 3 + 1]!;
              const ddz = pz - positions[j * 3 + 2]!;
              if (ddx * ddx + ddy * ddy + ddz * ddz <= tolSq) {
                union(i, j);
                break;
              }
            }
          }
        }
      }
      const key = (gx + OFFSET) * STRIDE_X + (gy + OFFSET) * STRIDE_Y + (gz + OFFSET);
      const list = buckets.get(key);
      if (list) list.push(i);
      else buckets.set(key, [i]);
    }
  } else {
    const buckets = new Map<string, number[]>();
    for (let i = 0; i < vertexCount; i++) {
      if ((i & 8191) === 0) checkRigCancelled(signal, cancelFlag);
      const px = positions[i * 3]!;
      const py = positions[i * 3 + 1]!;
      const pz = positions[i * 3 + 2]!;
      const gx = Math.floor(px * invCell);
      const gy = Math.floor(py * invCell);
      const gz = Math.floor(pz * invCell);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const list = buckets.get(`${gx + dx},${gy + dy},${gz + dz}`);
            if (!list) continue;
            for (let k = 0; k < list.length; k++) {
              if (--comparisonsRemaining < 0) return null;
              const j = list[k]!;
              const ddx = px - positions[j * 3]!;
              const ddy = py - positions[j * 3 + 1]!;
              const ddz = pz - positions[j * 3 + 2]!;
              if (ddx * ddx + ddy * ddy + ddz * ddz <= tolSq) {
                union(i, j);
                break;
              }
            }
          }
        }
      }
      const key = `${gx},${gy},${gz}`;
      const list = buckets.get(key);
      if (list) list.push(i);
      else buckets.set(key, [i]);
    }
  }

  const rootToCompact = new Int32Array(vertexCount).fill(-1);
  const weldId = new Int32Array(vertexCount);
  let weldCount = 0;
  for (let i = 0; i < vertexCount; i++) {
    const r = find(i);
    let cid = rootToCompact[r]!;
    if (cid === -1) {
      cid = weldCount++;
      rootToCompact[r] = cid;
    }
    weldId[i] = cid;
  }
  return { weldId, weldCount };
}

function computeConnectedComponents(
  indices: Uint32Array,
  vertexToNode: Int32Array,
  nodeCount: number,
  vertexCount: number,
  areas: Float64Array,
  matchedEdges?: readonly (readonly [number, number])[],
): { compId: Int32Array; compCount: number } {
  const parent = new Int32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) parent[i] = i;
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r]!;
    let cur = x;
    while (cur !== r) {
      const next = parent[cur]!;
      parent[cur] = r;
      cur = next;
    }
    return r;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      if (ra < rb) parent[rb] = ra;
      else parent[ra] = rb;
    }
  };
  for (let t = 0; t < indices.length; t += 3) {
    if (areas[t / 3] === 0) continue;
    const a = vertexToNode[indices[t]!]!;
    const b = vertexToNode[indices[t + 1]!]!;
    const c = vertexToNode[indices[t + 2]!]!;
    union(a, b);
    union(b, c);
  }
  if (matchedEdges) {
    for (const [a, b] of matchedEdges) union(vertexToNode[a]!, vertexToNode[b]!);
  }
  const rootToComp = new Int32Array(nodeCount).fill(-1);
  const compId = new Int32Array(vertexCount);
  let compCount = 0;
  for (let v = 0; v < vertexCount; v++) {
    const r = find(vertexToNode[v]!);
    let cid = rootToComp[r]!;
    if (cid === -1) {
      cid = compCount++;
      rootToComp[r] = cid;
    }
    compId[v] = cid;
  }
  return { compId, compCount };
}

function matchPositionalBoundaryEdges(
  indices: Uint32Array,
  areas: Float64Array,
  weldIds: Int32Array,
  weldCount: number,
  rawComponentIds: Int32Array,
  signal?: AbortSignal,
  cancelFlag?: Int32Array,
): [number, number][] {
  const members = new Uint8Array(weldCount);
  for (const weld of weldIds) members[weld] = Math.min(2, members[weld]! + 1);
  const stride = indices.length + 1;
  const edges = new Map<number, number>();
  const nextCorner = (corner: number) => corner % 3 === 2 ? corner - 2 : corner + 1;
  for (let corner = 0; corner < indices.length; corner++) {
    if ((corner & 16383) === 0) checkRigCancelled(signal, cancelFlag);
    if (areas[Math.floor(corner / 3)] === 0) continue;
    const a = weldIds[indices[corner]!]!;
    const b = weldIds[indices[nextCorner(corner)]!]!;
    if (a === b || members[a] !== 2 || members[b] !== 2) continue;
    const key = Math.min(a, b) * weldCount + Math.max(a, b);
    const first = edges.get(key) ?? 0;
    if (first === 0) edges.set(key, corner + 1);
    else if (first > 0 && first < stride) edges.set(key, first + (corner + 1) * stride);
    else edges.set(key, -1);
  }
  const matched: [number, number][] = [];
  for (const pair of edges.values()) {
    if (pair < stride) continue;
    const first = pair % stride - 1;
    const second = Math.floor(pair / stride) - 1;
    const a = indices[first]!;
    const b = indices[second]!;
    if (rawComponentIds[a] !== rawComponentIds[b] && weldIds[a] === weldIds[indices[nextCorner(second)]!]) {
      matched.push([a, b]);
    }
  }
  return matched;
}

function separateCoincidentIslands(weldIds: Int32Array, weldCount: number, components: Int32Array): number {
  const ownerByWeld = new Int32Array(weldCount).fill(-1);
  const split = new Map<number, number>();
  let count = weldCount;
  for (let vertex = 0; vertex < weldIds.length; vertex++) {
    const weld = weldIds[vertex]!;
    const component = components[vertex]!;
    const owner = ownerByWeld[weld]!;
    if (owner === -1) ownerByWeld[weld] = component;
    if (owner === -1 || owner === component) continue;
    const key = component * weldCount + weld;
    let separated = split.get(key);
    if (separated === undefined) {
      separated = count++;
      split.set(key, separated);
    }
    weldIds[vertex] = separated;
  }
  return count;
}

/**
 * Decode a self-contained GLB (including Draco), enforce budgets, compose transforms into the
 * canonical actor frame (`+Y` up, `+Z` front, `+X` actor-left, meters, grounded `minY=0`),
 * handle reflections, weld UV seams for analysis, and isolate body vs. detached islands.
 */
export async function decodeAndAnalyzeActorGlb(
  inputBytes: Uint8Array,
  options: {
    readonly targetHeightMeters?: number;
    readonly facingYawDeg?: number;
    readonly budgets?: LocalHumanoidRigBudgets;
    readonly signal?: AbortSignal;
    readonly cancelFlag?: Int32Array;
  } = {},
): Promise<GeometryDecodeOutcome> {
  const budgets = resolveRigBudgets(options.budgets);
  const targetHeight = options.targetHeightMeters ?? 1.75;
  const facingYawDeg = options.facingYawDeg ?? 0;
  const warnings: string[] = [];

  checkRigCancelled(options.signal, options.cancelFlag);
  if (!Number.isFinite(targetHeight) || targetHeight <= 0 || !Number.isFinite(facingYawDeg)) {
    return { ok: false, reasonCodes: ["nonfinite_geometry"], detail: "Actor height and facing must be finite, with positive height" };
  }
  const precheck = prevalidateGlbHeaderAndBudgets(inputBytes, budgets, options.signal, options.cancelFlag);
  if (!precheck.ok) {
    return precheck;
  }

  // Run structural inspection (also validates Draco decoding cleanly).
  let inspection;
  try {
    inspection = await inspectGlbBufferAsync(inputBytes, {
      maxFileBytes: budgets.maxFileBytes,
      strictGeometry: { maxTriangles: budgets.maxTriangles, maxVertices: Math.max(budgets.maxVertices, budgets.maxTriangles * 3) },
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    checkRigCancelled(options.signal, options.cancelFlag);
    return {
      ok: false,
      reasonCodes: ["malformed_glb"],
      detail: err instanceof Error ? err.message : "GLB structural inspection failed",
    };
  }
  if (!inspection.valid || !inspection.selfContained) {
    return {
      ok: false,
      reasonCodes: [inspection.selfContained ? "malformed_glb" : "not_self_contained"],
      detail: "GLB must be valid and self-contained",
    };
  }
  if (inspection.geometryVerified === false) {
    return {
      ok: false,
      reasonCodes: ["malformed_glb"],
      detail: "Compressed GLB geometry could not be decoded and verified",
    };
  }
  if (inspection.triangleCount < 1) {
    return {
      ok: false,
      reasonCodes: ["no_drawable_geometry"],
      detail: "GLB has zero triangles",
    };
  }
  if (inspection.triangleCount > budgets.maxTriangles || inspection.vertexCount > budgets.maxVertices) {
    return {
      ok: false,
      reasonCodes: ["budget_exceeded"],
      detail: `Decoded geometry exceeds budget (tris=${inspection.triangleCount}, verts=${inspection.vertexCount})`,
    };
  }

  checkRigCancelled(options.signal, options.cancelFlag);
  const dracoDecoder = await getDracoDecoderModule();
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  if (dracoDecoder) {
    io.registerDependencies({ "draco3d.decoder": dracoDecoder });
  }

  let doc: Document;
  try {
    const view = new Uint8Array(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength);
    doc = await io.readBinary(view);
    doc.setLogger(new Logger(Logger.Verbosity.SILENT));
  } catch (err) {
    checkRigCancelled(options.signal, options.cancelFlag);
    return {
      ok: false,
      reasonCodes: ["malformed_glb"],
      detail: err instanceof Error ? err.message : "Failed to decode GLB document",
    };
  }

  const root = doc.getRoot();
  const scenes = root.listScenes();
  const scene = root.getDefaultScene() ?? scenes[0];
  if (!scene) {
    return { ok: false, reasonCodes: ["no_drawable_geometry"], detail: "GLB contains no scene" };
  }
  if (scenes.length > 1) {
    warnings.push(`GLB has ${scenes.length} scenes; fitting default scene only.`);
  }

  // Collect all drawable (node, primitive, worldMatrix) instances from the active scene.
  interface RawInstance {
    node: Node;
    mesh: Mesh;
    primitive: Primitive;
    worldMatrix: Mat4;
    reflected: boolean;
  }
  const instances: RawInstance[] = [];
  const visitedNodes = new Set<Node>();
  let nonfiniteTransform = false;
  let singularTransform = false;

  const visit = (node: Node, parentWorld: Mat4): void => {
    if (visitedNodes.has(node)) return;
    visitedNodes.add(node);
    const local = nodeLocalMatrix(node);
    if (!isFiniteMat4(local)) {
      nonfiniteTransform = true;
      return;
    }
    const world = m4Mul(parentWorld, local);
    if (!isFiniteMat4(world)) {
      nonfiniteTransform = true;
      return;
    }
    const mesh = node.getMesh();
    if (mesh) {
      if (hasDegenerateLinearTransform(world)) {
        singularTransform = true;
        return;
      }
      const reflected = m4LinearDet(world) < 0;
      for (const primitive of mesh.listPrimitives()) {
        instances.push({ node, mesh, primitive, worldMatrix: world, reflected });
      }
    }
    for (const child of node.listChildren()) {
      visit(child, world);
    }
  };

  for (const child of scene.listChildren()) {
    visit(child, MAT4_IDENTITY);
  }

  if (nonfiniteTransform) {
    return {
      ok: false,
      reasonCodes: ["nonfinite_geometry"],
      detail: "Scene node contains non-finite transform values",
    };
  }
  if (singularTransform) {
    return {
      ok: false,
      reasonCodes: ["unsupported_skin_inheritance"],
      detail: "Scene node has singular or degenerate zero-scale transform",
    };
  }
  if (instances.length === 0) {
    return {
      ok: false,
      reasonCodes: ["no_drawable_geometry"],
      detail: "Active scene contains no drawable mesh primitives",
    };
  }
  if (instances.length > budgets.maxPrimitives) {
    return {
      ok: false,
      reasonCodes: ["budget_exceeded"],
      detail: `Expanded primitive instance count ${instances.length} exceeds budget ${budgets.maxPrimitives}`,
    };
  }
  const nodesByMesh = new Map<Mesh, Node>();
  for (const { mesh, node } of instances) {
    const previous = nodesByMesh.get(mesh);
    if (previous && previous !== node) {
      return { ok: false, reasonCodes: ["multi_body_ambiguous"], detail: "The active scene has multiple instances of a mesh without a selected actor" };
    }
    nodesByMesh.set(mesh, node);
  }

  // Measure world bounds in double precision. Center before rounding transformed coordinates to float32.
  let totalVertices = 0;
  let totalTriangles = 0;
  let rawMinX = Infinity, rawMinY = Infinity, rawMinZ = Infinity;
  let rawMaxX = -Infinity, rawMaxY = -Infinity, rawMaxZ = -Infinity;

  const rawIdxByInst: Uint32Array[] = [];

  for (let instIdx = 0; instIdx < instances.length; instIdx++) {
    checkRigCancelled(options.signal, options.cancelFlag);
    const inst = instances[instIdx]!;
    if (inst.primitive.getMode() !== 4) {
      return {
        ok: false,
        reasonCodes: ["unsupported_primitive_mode"],
        detail: `Primitive ${instIdx} has unsupported mode ${inst.primitive.getMode()}`,
      };
    }
    const posAcc = inst.primitive.getAttribute("POSITION");
    if (!posAcc) {
      return { ok: false, reasonCodes: ["malformed_glb"], detail: `Primitive ${instIdx} lacks POSITION` };
    }
    const vCount = posAcc.getCount();
    const idxAcc = inst.primitive.getIndices();
    const idxCount = idxAcc ? idxAcc.getCount() : vCount;
    const triCount = Math.floor(idxCount / 3);
    if (vCount <= 0 || triCount <= 0) {
      return { ok: false, reasonCodes: ["no_drawable_geometry"], detail: `Primitive ${instIdx} is empty` };
    }
    totalVertices += vCount;
    totalTriangles += triCount;
    if (totalVertices > budgets.maxVertices || totalTriangles > budgets.maxTriangles) {
      return {
        ok: false,
        reasonCodes: ["budget_exceeded"],
        detail: `Expanded instance geometry exceeds budget (verts=${totalVertices}, tris=${totalTriangles})`,
      };
    }

    const tmp: [number, number, number] = [0, 0, 0];
    const m = inst.worldMatrix;
    for (let v = 0; v < vCount; v++) {
      if ((v & 16383) === 0) checkRigCancelled(options.signal, options.cancelFlag);
      posAcc.getElement(v, tmp);
      const x = tmp[0], y = tmp[1], z = tmp[2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        return {
          ok: false,
          reasonCodes: ["nonfinite_geometry"],
          detail: `Non-finite POSITION vertex at primitive ${instIdx}, vertex ${v}`,
        };
      }
      const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
      const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
      const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
      if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) {
        return {
          ok: false,
          reasonCodes: ["nonfinite_geometry"],
          detail: `Non-finite world position after node transform at primitive ${instIdx}`,
        };
      }
      if (wx < rawMinX) rawMinX = wx;
      if (wx > rawMaxX) rawMaxX = wx;
      if (wy < rawMinY) rawMinY = wy;
      if (wy > rawMaxY) rawMaxY = wy;
      if (wz < rawMinZ) rawMinZ = wz;
      if (wz > rawMaxZ) rawMaxZ = wz;
    }

    const triIndices = new Uint32Array(triCount * 3);
    for (let t = 0; t < triCount; t++) {
      const a = idxAcc ? idxAcc.getScalar(t * 3) : t * 3;
      const b = idxAcc ? idxAcc.getScalar(t * 3 + 1) : t * 3 + 1;
      const c = idxAcc ? idxAcc.getScalar(t * 3 + 2) : t * 3 + 2;
      if (a < 0 || a >= vCount || b < 0 || b >= vCount || c < 0 || c >= vCount ||
          !Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c)) {
        return {
          ok: false,
          reasonCodes: ["malformed_glb"],
          detail: `Out-of-bounds triangle index in primitive ${instIdx}`,
        };
      }
      if (inst.reflected) {
        // Flip triangle winding under negative-determinant reflection to preserve outward faces.
        triIndices[t * 3] = a;
        triIndices[t * 3 + 1] = c;
        triIndices[t * 3 + 2] = b;
      } else {
        triIndices[t * 3] = a;
        triIndices[t * 3 + 1] = b;
        triIndices[t * 3 + 2] = c;
      }
    }

    rawIdxByInst.push(triIndices);
  }

  const rawHeight = rawMaxY - rawMinY;
  if (!Number.isFinite(rawHeight) || rawHeight < 1e-5) {
    return {
      ok: false,
      reasonCodes: ["no_drawable_geometry"],
      detail: "Actor mesh has degenerate zero height",
    };
  }

  // Canonical normalization transform: scale uniformly to `targetHeight`, ground `minY = 0`, center X & Z,
  // and apply optional explicit `facingYawDeg` around +Y.
  const scaleFactor = targetHeight / rawHeight;
  const rawCenterX = 0.5 * rawMinX + 0.5 * rawMaxX;
  const rawCenterZ = 0.5 * rawMinZ + 0.5 * rawMaxZ;
  const yawRad = ((facingYawDeg % 360) * Math.PI) / 180;
  const cosYaw = Math.cos(yawRad);
  const sinYaw = Math.sin(yawRad);
  const yawQuat = Math.abs(yawRad) > 1e-9 ? qFromAxisAngle(VEC3_Y, yawRad) : null;
  const normScaleMat: Mat4 = yawQuat
    ? m4FromTRS(
        [0, 0, 0],
        yawQuat,
        [scaleFactor, scaleFactor, scaleFactor],
      )
    : [
        scaleFactor, 0, 0, 0,
        0, scaleFactor, 0, 0,
        0, 0, scaleFactor, 0,
        0, 0, 0, 1,
      ];

  const allPositions = new Float32Array(totalVertices * 3);
  const allIndices = new Uint32Array(totalTriangles * 3);
  const primitives: FlattenedPrimitive[] = [];

  let boundsMinX = Infinity, boundsMinY = Infinity, boundsMinZ = Infinity;
  let boundsMaxX = -Infinity, boundsMaxY = -Infinity, boundsMaxZ = -Infinity;
  let vertexOffset = 0;
  let triangleOffset = 0;

  for (let instIdx = 0; instIdx < instances.length; instIdx++) {
    checkRigCancelled(options.signal, options.cancelFlag);
    const inst = instances[instIdx]!;
    const posAcc = inst.primitive.getAttribute("POSITION")!;
    const world = inst.worldMatrix;
    const localIndices = rawIdxByInst[instIdx]!;
    const vCount = posAcc.getCount();
    const tCount = localIndices.length / 3;
    const bakedPos = new Float32Array(vCount * 3);
    const source: [number, number, number] = [0, 0, 0];

    for (let v = 0; v < vCount; v++) {
      if ((v & 16383) === 0) checkRigCancelled(options.signal, options.cancelFlag);
      const [x, y, z] = posAcc.getElement(v, source);
      const sx = (world[0] * x + world[4] * y + world[8] * z + (world[12] - rawCenterX)) * scaleFactor;
      const sy = (world[1] * x + world[5] * y + world[9] * z + (world[13] - rawMinY)) * scaleFactor;
      const sz = (world[2] * x + world[6] * y + world[10] * z + (world[14] - rawCenterZ)) * scaleFactor;
      const fx = Math.fround(cosYaw * sx + sinYaw * sz);
      const fy = Math.fround(sy);
      const fz = Math.fround(-sinYaw * sx + cosYaw * sz);
      if (!Number.isFinite(fx) || !Number.isFinite(fy) || !Number.isFinite(fz)) {
        return { ok: false, reasonCodes: ["nonfinite_geometry"], detail: "Canonical vertex is outside the finite float32 range" };
      }
      bakedPos[v * 3] = fx;
      bakedPos[v * 3 + 1] = fy;
      bakedPos[v * 3 + 2] = fz;
      allPositions[(vertexOffset + v) * 3] = fx;
      allPositions[(vertexOffset + v) * 3 + 1] = fy;
      allPositions[(vertexOffset + v) * 3 + 2] = fz;
      if (fx < boundsMinX) boundsMinX = fx;
      if (fx > boundsMaxX) boundsMaxX = fx;
      if (fy < boundsMinY) boundsMinY = fy;
      if (fy > boundsMaxY) boundsMaxY = fy;
      if (fz < boundsMinZ) boundsMinZ = fz;
      if (fz > boundsMaxZ) boundsMaxZ = fz;
    }

    // Bake normals with inverse-transpose of the combined transform (preserving outward orientation on reflections).
    const combinedMat = m4Mul(normScaleMat, inst.worldMatrix);
    const normalMat = m4NormalMatrix3(combinedMat);
    const normAcc = inst.primitive.getAttribute("NORMAL");
    let bakedNormals: Float32Array | null = null;
    if (normAcc && normAcc.getCount() === vCount) {
      bakedNormals = new Float32Array(vCount * 3);
      const tmpN: [number, number, number] = [0, 0, 0];
      for (let v = 0; v < vCount; v++) {
        normAcc.getElement(v, tmpN);
        const nx = tmpN[0], ny = tmpN[1], nz = tmpN[2];
        if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
          return {
            ok: false,
            reasonCodes: ["nonfinite_geometry"],
            detail: `Non-finite NORMAL attribute at primitive ${instIdx}, vertex ${v}`,
          };
        }
        const tx = normalMat[0] * nx + normalMat[3] * ny + normalMat[6] * nz;
        const ty = normalMat[1] * nx + normalMat[4] * ny + normalMat[7] * nz;
        const tz = normalMat[2] * nx + normalMat[5] * ny + normalMat[8] * nz;
        const n = v3Normalize([tx, ty, tz], [0, 1, 0]);
        bakedNormals[v * 3] = n[0];
        bakedNormals[v * 3 + 1] = n[1];
        bakedNormals[v * 3 + 2] = n[2];
      }
    }

    // Bake tangents with linear transform + parity sign flip on reflection (`det < 0`).
    const tanAcc = inst.primitive.getAttribute("TANGENT");
    let bakedTangents: Float32Array | null = null;
    if (tanAcc && tanAcc.getCount() === vCount) {
      bakedTangents = new Float32Array(vCount * 4);
      const tmpT: [number, number, number, number] = [0, 0, 0, 1];
      for (let v = 0; v < vCount; v++) {
        tanAcc.getElement(v, tmpT);
        if (!Number.isFinite(tmpT[0]) || !Number.isFinite(tmpT[1]) || !Number.isFinite(tmpT[2]) || Math.abs(tmpT[3]) !== 1) {
          return {
            ok: false,
            reasonCodes: ["nonfinite_geometry"],
            detail: `Invalid TANGENT attribute at primitive ${instIdx}, vertex ${v}`,
          };
        }
        const dir = v3Normalize(
          m4TransformDirection(combinedMat, [tmpT[0], tmpT[1], tmpT[2]]),
          [1, 0, 0],
        );
        bakedTangents[v * 4] = dir[0];
        bakedTangents[v * 4 + 1] = dir[1];
        bakedTangents[v * 4 + 2] = dir[2];
        bakedTangents[v * 4 + 3] = inst.reflected ? -tmpT[3] : tmpT[3];
      }
    }

    for (let i = 0; i < localIndices.length; i++) {
      allIndices[triangleOffset * 3 + i] = localIndices[i]! + vertexOffset;
    }

    primitives.push({
      primitiveIndex: instIdx,
      meshName: inst.mesh.getName() || `mesh_${instIdx}`,
      nodeName: inst.node.getName() || `node_${instIdx}`,
      sourcePrimitive: inst.primitive,
      sourceMesh: inst.mesh,
      sourceNode: inst.node,
      vertexOffset,
      vertexCount: vCount,
      triangleOffset,
      triangleCount: tCount,
      reflected: inst.reflected,
      positions: bakedPos,
      normals: bakedNormals,
      tangents: bakedTangents,
      indices: localIndices,
    });
    vertexOffset += vCount;
    triangleOffset += tCount;
  }

  // Re-center X/Z post-yaw cleanly so actor sits around X=0, Z=0 with exact minY=0.
  const finalCenterX = 0.5 * (boundsMinX + boundsMaxX);
  const finalCenterZ = 0.5 * (boundsMinZ + boundsMaxZ);
  if (Math.abs(finalCenterX) > 1e-6 || Math.abs(finalCenterZ) > 1e-6 || Math.abs(boundsMinY) > 1e-6) {
    for (let v = 0; v < totalVertices; v++) {
      allPositions[v * 3] = allPositions[v * 3]! - finalCenterX;
      allPositions[v * 3 + 1] = allPositions[v * 3 + 1]! - boundsMinY;
      allPositions[v * 3 + 2] = allPositions[v * 3 + 2]! - finalCenterZ;
    }
    for (const p of primitives) {
      for (let v = 0; v < p.vertexCount; v++) {
        p.positions[v * 3] = p.positions[v * 3]! - finalCenterX;
        p.positions[v * 3 + 1] = p.positions[v * 3 + 1]! - boundsMinY;
        p.positions[v * 3 + 2] = p.positions[v * 3 + 2]! - finalCenterZ;
      }
    }
    boundsMinX -= finalCenterX;
    boundsMaxX -= finalCenterX;
    boundsMaxY -= boundsMinY;
    boundsMinY = 0;
    boundsMinZ -= finalCenterZ;
    boundsMaxZ -= finalCenterZ;
  }

  const heightMeters = boundsMaxY - boundsMinY;
  checkRigCancelled(options.signal, options.cancelFlag);

  let zeroAreaTriangleCount = 0;
  let totalArea = 0;
  const triangleAreas = new Float64Array(totalTriangles);
  for (let t = 0; t < totalTriangles; t++) {
    if ((t & 8191) === 0) checkRigCancelled(options.signal, options.cancelFlag);
    const a = allIndices[t * 3]! * 3;
    const b = allIndices[t * 3 + 1]! * 3;
    const c = allIndices[t * 3 + 2]! * 3;
    const abX = allPositions[b]! - allPositions[a]!;
    const abY = allPositions[b + 1]! - allPositions[a + 1]!;
    const abZ = allPositions[b + 2]! - allPositions[a + 2]!;
    const acX = allPositions[c]! - allPositions[a]!;
    const acY = allPositions[c + 1]! - allPositions[a + 1]!;
    const acZ = allPositions[c + 2]! - allPositions[a + 2]!;
    const area = 0.5 * Math.hypot(abY * acZ - abZ * acY, abZ * acX - abX * acZ, abX * acY - abY * acX);
    if (area > 1e-11 * heightMeters * heightMeters) {
      triangleAreas[t] = area;
      totalArea += area;
    } else {
      zeroAreaTriangleCount++;
    }
  }
  if (totalArea === 0) return { ok: false, reasonCodes: ["no_drawable_geometry"], detail: "All triangles in GLB have zero area" };
  if (zeroAreaTriangleCount > 0) warnings.push(`Ignored ${zeroAreaTriangleCount} zero-area triangle(s) during rig analysis.`);

  // Positional welding for analysis ONLY:
  // 1) Exact seam weld (1e-5 H) preserves exact UV/material seams without bridging nearby limbs.
  // 2) Analysis weld (2e-4 H) tracks near-contact bridges & connected shells.
  const exactSeamTol = Math.max(1e-5 * heightMeters, 1e-6);
  const analysisTol = Math.max(0.0002 * heightMeters, 2e-5);
  const seamWeld = buildPositionalWeld(
    allPositions,
    totalVertices,
    exactSeamTol,
    options.signal,
    options.cancelFlag,
  );
  const analysisWeld = buildPositionalWeld(
    allPositions,
    totalVertices,
    analysisTol,
    options.signal,
    options.cancelFlag,
  );
  if (!seamWeld || !analysisWeld) {
    return { ok: false, reasonCodes: ["budget_exceeded"], detail: "Positional welding exceeds its comparison budget" };
  }
  const { weldId: analysisWeldId, weldCount: analysisWeldCount } = analysisWeld;
  const seamWeldId = seamWeld.weldId;

  // Pre-weld (raw index) components vs. exact-seam-weld components vs. analysis-weld components.
  const identityMap = new Int32Array(totalVertices);
  for (let i = 0; i < totalVertices; i++) identityMap[i] = i;
  const { compId: preWeldComponentId, compCount: preWeldComponentCount } = computeConnectedComponents(
    allIndices,
    identityMap,
    totalVertices,
    totalVertices,
    triangleAreas,
  );
  const matchedEdges = matchPositionalBoundaryEdges(
    allIndices, triangleAreas, seamWeldId, seamWeld.weldCount, preWeldComponentId, options.signal, options.cancelFlag,
  );
  const { compId: seamCompId, compCount: seamCompCount } = computeConnectedComponents(
    allIndices,
    preWeldComponentId,
    preWeldComponentCount,
    totalVertices,
    triangleAreas,
    matchedEdges,
  );
  const seamWeldCount = separateCoincidentIslands(seamWeldId, seamWeld.weldCount, seamCompId);
  const { compId: postWeldComponentId, compCount: postWeldComponentCount } = computeConnectedComponents(
    allIndices,
    analysisWeldId,
    analysisWeldCount,
    totalVertices,
    triangleAreas,
  );

  // Use exact-seam components as the primary island partition so UV/material splits merge into one body,
  // while tracking whenever analysis-weld (0.0002 H) bridges distinct exact-seam components (e.g., coincident armor / nearby hand).
  const compTriCount = new Int32Array(seamCompCount);
  const compVertCount = new Int32Array(seamCompCount);
  const compArea = new Float64Array(seamCompCount);
  const compMinX = new Float64Array(seamCompCount).fill(Infinity);
  const compMinY = new Float64Array(seamCompCount).fill(Infinity);
  const compMinZ = new Float64Array(seamCompCount).fill(Infinity);
  const compMaxX = new Float64Array(seamCompCount).fill(-Infinity);
  const compMaxY = new Float64Array(seamCompCount).fill(-Infinity);
  const compMaxZ = new Float64Array(seamCompCount).fill(-Infinity);
  const compSumX = new Float64Array(seamCompCount);
  const compSumY = new Float64Array(seamCompCount);
  const compSumZ = new Float64Array(seamCompCount);
  const compNearBridges = new Int32Array(seamCompCount);

  // Count analysis-weld vertices that bridge multiple distinct seam components.
  const analysisWeldSeamOwner = new Int32Array(analysisWeldCount).fill(-1);
  for (let v = 0; v < totalVertices; v++) {
    const sc = seamCompId[v]!;
    compVertCount[sc] = compVertCount[sc]! + 1;
    const px = allPositions[v * 3]!;
    const py = allPositions[v * 3 + 1]!;
    const pz = allPositions[v * 3 + 2]!;
    if (px < compMinX[sc]!) compMinX[sc] = px;
    if (px > compMaxX[sc]!) compMaxX[sc] = px;
    if (py < compMinY[sc]!) compMinY[sc] = py;
    if (py > compMaxY[sc]!) compMaxY[sc] = py;
    if (pz < compMinZ[sc]!) compMinZ[sc] = pz;
    if (pz > compMaxZ[sc]!) compMaxZ[sc] = pz;
    compSumX[sc] = compSumX[sc]! + px;
    compSumY[sc] = compSumY[sc]! + py;
    compSumZ[sc] = compSumZ[sc]! + pz;

    const aw = analysisWeldId[v]!;
    const owner = analysisWeldSeamOwner[aw]!;
    if (owner === -1) {
      analysisWeldSeamOwner[aw] = sc;
    } else if (owner !== sc) {
      compNearBridges[sc] = compNearBridges[sc]! + 1;
      compNearBridges[owner] = compNearBridges[owner]! + 1;
    }
  }

  for (let t = 0; t < totalTriangles; t++) {
    const area = triangleAreas[t]!;
    if (area === 0) continue;
    const sc = seamCompId[allIndices[t * 3]!]!;
    compTriCount[sc] = compTriCount[sc]! + 1;
    compArea[sc] = compArea[sc]! + area;
  }

  // Group physically touching/overlapping components (`boxGap <= 0.004 H`) into clusters BEFORE selecting the
  // primary humanoid body cluster — so a modular multi-part character (head + torso + limbs + boots) never loses
  // primary-body selection to a single large flat cloak or shield!
  const boxGapBetween = (a: number, b: number): number => {
    const gx = Math.max(0, compMinX[a]! - compMaxX[b]!, compMinX[b]! - compMaxX[a]!);
    const gy = Math.max(0, compMinY[a]! - compMaxY[b]!, compMinY[b]! - compMaxY[a]!);
    const gz = Math.max(0, compMinZ[a]! - compMaxZ[b]!, compMinZ[b]! - compMaxZ[a]!);
    return Math.hypot(gx, gy, gz);
  };
  const touchEps = 0.004 * heightMeters;
  const clusterParent = new Int32Array(seamCompCount);
  for (let c = 0; c < seamCompCount; c++) clusterParent[c] = c;
  const findCl = (x: number): number => {
    let r = x;
    while (clusterParent[r] !== r) r = clusterParent[r]!;
    while (x !== r) { const n = clusterParent[x]!; clusterParent[x] = r; x = n; }
    return r;
  };
  const unionCl = (a: number, b: number): void => {
    const ra = findCl(a), rb = findCl(b);
    if (ra !== rb) { if (ra < rb) clusterParent[rb] = ra; else clusterParent[ra] = rb; }
  };

  // Pre-flag clear detached rear cloth / lateral weapons so they don't merge into body clusters
  const isIsolatedAccessory = new Uint8Array(seamCompCount);
  for (let c = 0; c < seamCompCount; c++) {
    const vc = compVertCount[c]!;
    const cz = vc > 0 ? compSumZ[c]! / vc : 0;
    const cx = vc > 0 ? compSumX[c]! / vc : 0;
    const sx = compMaxX[c]! - compMinX[c]!;
    const sy = compMaxY[c]! - compMinY[c]!;
    const sz = compMaxZ[c]! - compMinZ[c]!;
    const maxSpan = Math.max(sx, sy, sz);
    const minSpan = Math.max(1e-5, Math.min(sx, sy, sz));
    const elongation = maxSpan / minSpan;
    const isRearCloth = compMaxY[c]! >= 0.55 * heightMeters && cz <= -0.06 * heightMeters && compMaxZ[c]! <= -0.02 * heightMeters && sy >= 0.18 * heightMeters;
    const isLateralWeapon = Math.abs(cx) >= 0.42 * heightMeters && elongation >= 3.0;
    const isThinPlate = minSpan <= 0.025 * heightMeters && maxSpan >= 0.08 * heightMeters && elongation >= 4;
    if (isRearCloth || isLateralWeapon || isThinPlate) isIsolatedAccessory[c] = 1;
  }

  const clusterCandidates = Array.from({ length: seamCompCount }, (_, i) => i)
    .filter(i => compArea[i]! > 0 && !isIsolatedAccessory[i])
    .sort((a, b) => compMinY[a]! - compMinY[b]! || a - b);
  const standaloneBodies = clusterCandidates.filter(i =>
    compMaxY[i]! - compMinY[i]! >= 0.72 * heightMeters && compArea[i]! >= 0.2 * totalArea)
    .sort((a, b) => compArea[b]! - compArea[a]! || a - b);
  if (standaloneBodies.length > 1) {
    const outer = standaloneBodies[0]!;
    const axes = [[compMinX, compMaxX], [compMinY, compMaxY], [compMinZ, compMaxZ]] as const;
    for (const inner of standaloneBodies.slice(1)) {
      const separations = axes.flatMap(([min, max]) => [min[inner]! - min[outer]!, max[outer]! - max[inner]!]);
      const nestedShell = separations.every(gap => gap >= -analysisTol && gap <= 0.06 * heightMeters) &&
        separations.some(gap => gap > 2 * analysisTol);
      if (!nestedShell) {
        return { ok: false, reasonCodes: ["multi_body_ambiguous"], detail: "The scene has multiple full-height body components" };
      }
      unionCl(outer, inner);
    }
  }
  // Once a complete connected body exists, adjacent islands cannot extend its fit silhouette.
  if (standaloneBodies.length === 0) {
    let comparisons = 0;
    for (let i = 0; i < clusterCandidates.length; i++) {
      const a = clusterCandidates[i]!;
      for (let j = i + 1; j < clusterCandidates.length; j++) {
        const b = clusterCandidates[j]!;
        if (compMinY[b]! > compMaxY[a]! + touchEps) break;
        if ((++comparisons & 8191) === 0) checkRigCancelled(options.signal, options.cancelFlag);
        if (comparisons > 2_000_000) {
          return { ok: false, reasonCodes: ["budget_exceeded"], detail: "Body component clustering exceeds its contact budget" };
        }
        if (boxGapBetween(a, b) <= touchEps) unionCl(a, b);
      }
    }
  }

  // Score each touching cluster by combined area, vertical span, and centrality
  const clusterStats = new Map<number, { area: number; tris: number; minY: number; maxY: number; minX: number; maxX: number; sumX: number; verts: number }>();
  for (let c = 0; c < seamCompCount; c++) {
    const r = findCl(c);
    let st = clusterStats.get(r);
    if (!st) {
      st = { area: 0, tris: 0, minY: Infinity, maxY: -Infinity, minX: Infinity, maxX: -Infinity, sumX: 0, verts: 0 };
      clusterStats.set(r, st);
    }
    st.area += compArea[c]!;
    st.tris += compTriCount[c]!;
    st.minY = Math.min(st.minY, compMinY[c]!);
    st.maxY = Math.max(st.maxY, compMaxY[c]!);
    st.minX = Math.min(st.minX, compMinX[c]!);
    st.maxX = Math.max(st.maxX, compMaxX[c]!);
    st.sumX += compSumX[c]!;
    st.verts += compVertCount[c]!;
  }

  let primaryCluster = standaloneBodies.length ? findCl(standaloneBodies[0]!) : 0;
  let bestScore = -1;
  for (const [r, st] of clusterStats) {
    if (isIsolatedAccessory[r] || st.area === 0 || standaloneBodies.length > 0) continue;
    const spanY = st.maxY - st.minY;
    const areaFrac = totalArea > 0 ? st.area / totalArea : st.tris / Math.max(1, totalTriangles);
    const cx = st.verts > 0 ? st.sumX / st.verts : 0;
    const centerBonus = Math.max(0.2, 1 - Math.abs(cx) / Math.max(0.35 * heightMeters, 0.35));
    const score = areaFrac * (0.35 + 0.65 * (spanY / heightMeters)) * centerBonus;
    if (score > bestScore) {
      bestScore = score;
      primaryCluster = r;
    }
  }
  if (standaloneBodies.length === 0 && bestScore < 0) {
    return { ok: false, reasonCodes: ["no_drawable_geometry"], detail: "No body component can be isolated for fitting" };
  }

  // Detect multiple full-height separate humanoid bodies side-by-side (using touching clusters!).
  const fullBodyClusters = [...clusterStats.entries()].filter(
    ([r, st]) => !isIsolatedAccessory[r] && st.maxY - st.minY >= 0.65 * heightMeters && (totalArea > 0 ? st.area / totalArea : 0) >= 0.20,
  );
  if (fullBodyClusters.length >= 2) {
    const sorted = fullBodyClusters
      .map(([r, st]) => ({ r, cx: st.sumX / Math.max(1, st.verts), minX: st.minX, maxX: st.maxX }))
      .sort((a, b) => a.cx - b.cx);
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1]!;
      const curr = sorted[i]!;
      if (curr.minX - prev.maxX > 0.10 * heightMeters || Math.abs(curr.cx - prev.cx) > 0.35 * heightMeters) {
        return {
          ok: false,
          reasonCodes: ["multi_body_ambiguous"],
          detail: "Scene contains multiple separate full-height bodies",
        };
      }
    }
  }

  const isCompBodyCore = new Uint8Array(seamCompCount);
  let bMinX = Infinity, bMaxX = -Infinity, bMinY = Infinity, bMaxY = -Infinity, bMinZ = Infinity, bMaxZ = -Infinity;
  for (let c = 0; c < seamCompCount; c++) {
    if (findCl(c) === primaryCluster) {
      isCompBodyCore[c] = 1;
      if (compMinX[c]! < bMinX) bMinX = compMinX[c]!;
      if (compMaxX[c]! > bMaxX) bMaxX = compMaxX[c]!;
      if (compMinY[c]! < bMinY) bMinY = compMinY[c]!;
      if (compMaxY[c]! > bMaxY) bMaxY = compMaxY[c]!;
      if (compMinZ[c]! < bMinZ) bMinZ = compMinZ[c]!;
      if (compMaxZ[c]! > bMaxZ) bMaxZ = compMaxZ[c]!;
    }
  }

  const components: ComponentInfo[] = [];

  for (let c = 0; c < seamCompCount; c++) {
    const vc = compVertCount[c]!;
    const tc = compTriCount[c]!;
    const area = compArea[c]!;
    const areaFrac = totalArea > 0 ? area / totalArea : tc / Math.max(1, totalTriangles);
    const min: Vec3 = [compMinX[c]!, compMinY[c]!, compMinZ[c]!];
    const max: Vec3 = [compMaxX[c]!, compMaxY[c]!, compMaxZ[c]!];
    const centroid: Vec3 = [
      vc > 0 ? compSumX[c]! / vc : 0,
      vc > 0 ? compSumY[c]! / vc : 0,
      vc > 0 ? compSumZ[c]! / vc : 0,
    ];
    const sx = max[0] - min[0];
    const sy = max[1] - min[1];
    const sz = max[2] - min[2];
    const maxSpan = Math.max(sx, sy, sz);
    const middleSpan = sx + sy + sz - maxSpan - Math.min(sx, sy, sz);

    const gapX = Math.max(0, min[0] - bMaxX, bMinX - max[0]);
    const gapY = Math.max(0, min[1] - bMaxY, bMinY - max[1]);
    const gapZ = Math.max(0, min[2] - bMaxZ, bMinZ - max[2]);
    const aabbGap = Math.hypot(gapX, gapY, gapZ);

    let classification: IslandClassification;
    if (isCompBodyCore[c]) {
      classification = "body-core";
    } else if (
      // Rear cape or long hair strip anchored near upper back/head
      max[1] >= 0.58 * heightMeters &&
      centroid[2] <= -0.04 * heightMeters &&
      sy >= 0.18 * heightMeters &&
      Math.abs(centroid[0]) <= 0.28 * heightMeters
    ) {
      classification = "draped-cloth";
    } else if (
      // Detached rigid sword/staff/weapon positioned laterally near hands
      maxSpan >= 0.22 * heightMeters && maxSpan >= 4 * middleSpan &&
      Math.abs(centroid[0]) >= 0.20 * heightMeters &&
      areaFrac <= 0.22
    ) {
      classification = "detached-weapon";
    } else if (areaFrac < 0.08 && maxSpan <= 0.32 * heightMeters && aabbGap <= 0.12 * heightMeters) {
      // Small rigid plate, helmet, pauldron, buckle, ornament
      classification = "rigid-small";
    } else if (areaFrac >= 0.12 || aabbGap > 0.15 * heightMeters) {
      classification = "unknown-large";
    } else {
      classification = "rigid-small";
    }

    components.push({
      id: c,
      triangleCount: tc,
      vertexCount: vc,
      surfaceArea: area,
      min,
      max,
      centroid,
      classification,
      nearWeldBridges: compNearBridges[c]!,
    });
  }

  const isBodyCoreVertex = new Uint8Array(totalVertices);
  for (let v = 0; v < totalVertices; v++) {
    isBodyCoreVertex[v] = isCompBodyCore[seamCompId[v]!]!;
  }
  const isBodyCoreTriangle = new Uint8Array(totalTriangles);
  for (let t = 0; t < totalTriangles; t++) {
    if (triangleAreas[t] === 0) continue;
    isBodyCoreTriangle[t] = isCompBodyCore[seamCompId[allIndices[t * 3]!]!]!;
  }

  return {
    ok: true,
    geometry: {
      sourceDoc: doc,
      primitives,
      positions: allPositions,
      indices: allIndices,
      vertexCount: totalVertices,
      triangleCount: totalTriangles,
      zeroAreaTriangleCount,
      heightMeters,
      boundsMin: [boundsMinX, boundsMinY, boundsMinZ],
      boundsMax: [boundsMaxX, boundsMaxY, boundsMaxZ],
      rawBoundsMin: [rawMinX, rawMinY, rawMinZ],
      rawBoundsMax: [rawMaxX, rawMaxY, rawMaxZ],
      scaleFactor,
      facingYawDeg,
      seamWeldId,
      seamWeldCount,
      analysisWeldId,
      analysisWeldCount,
      preWeldComponentId,
      preWeldComponentCount,
      bodyIslandId: seamCompId,
      postWeldComponentId,
      postWeldComponentCount,
      components,
      isBodyCoreVertex,
      isBodyCoreTriangle,
      warnings,
    },
  };
}

/** Expose canonical point transform utility for verifying baked mesh alignment. */
export function transformCanonicalPoint(m: Mat4, p: Vec3): Vec3 {
  return m4TransformPoint(m, p);
}
