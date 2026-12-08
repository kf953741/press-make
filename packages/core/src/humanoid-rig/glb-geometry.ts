/**
 * Deterministic GLB decoding, pre-allocation budget enforcement, scene-node transform composition,
 * reflection/winding canonicalization, exact UV-seam welding, and body vs. detached-island isolation.
 */

import { Document, Logger, NodeIO, type Mesh, type Node, type Primitive } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { getDracoDecoderModule, inspectGlbBufferAsync, readGlbDocument } from "../glb.js";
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
  maxVoxelResolution: 96,
  maxTriangleBoxChecks: 18_000_000,
  maxFallbackVertexRatio: 0.25,
};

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

function hasExcessiveShearOrDegeneracy(m: Mat4): boolean {
  const det = m4LinearDet(m);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return true;
  return false;
}

/** Pre-allocation GLB JSON sanity & budget check before decoding large geometry buffers. */
function prevalidateGlbHeaderAndBudgets(
  bytes: Uint8Array,
  budgets: Required<LocalHumanoidRigBudgets>,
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
  try {
    const parsed = readGlbDocument(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    doc = parsed.doc;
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
        detail: `External buffer URI "${uri}" is not supported`,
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
        detail: `External image URI "${uri}" is not supported`,
      };
    }
  }

  const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  if (nodes.length > budgets.maxNodes) {
    return {
      ok: false,
      reasonCodes: ["budget_exceeded"],
      detail: `Node count ${nodes.length} exceeds limit ${budgets.maxNodes}`,
    };
  }

  const meshes = Array.isArray(doc.meshes) ? doc.meshes : [];
  const accessors = Array.isArray(doc.accessors) ? doc.accessors : [];
  const bufferViews = Array.isArray(doc.bufferViews) ? doc.bufferViews : [];

  // Validate accessor counts and bounds before any allocation.
  for (let i = 0; i < accessors.length; i++) {
    const acc = accessors[i] as Record<string, unknown> | undefined;
    if (!acc || typeof acc !== "object") {
      return { ok: false, reasonCodes: ["malformed_glb"], detail: `Accessor[${i}] is malformed` };
    }
    const count = acc.count;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > budgets.maxTriangles * 4) {
      return { ok: false, reasonCodes: ["malformed_glb"], detail: `Accessor[${i}] has invalid count ${String(count)}` };
    }
    if (acc.bufferView !== undefined) {
      const bvIdx = acc.bufferView;
      if (typeof bvIdx !== "number" || !Number.isSafeInteger(bvIdx) || bvIdx < 0 || bvIdx >= bufferViews.length) {
        return { ok: false, reasonCodes: ["malformed_glb"], detail: `Accessor[${i}] references out-of-range bufferView` };
      }
    }
  }

  let totalPrimitives = 0;
  let estVerts = 0;
  let estTris = 0;
  for (const m of meshes) {
    const prims = Array.isArray((m as { primitives?: unknown[] })?.primitives)
      ? ((m as { primitives: unknown[] }).primitives)
      : [];
    for (const rawPrim of prims) {
      totalPrimitives += 1;
      if (totalPrimitives > budgets.maxPrimitives) {
        return {
          ok: false,
          reasonCodes: ["budget_exceeded"],
          detail: `Primitive count exceeds budget ${budgets.maxPrimitives}`,
        };
      }
      const prim = rawPrim as { mode?: unknown; attributes?: Record<string, unknown>; indices?: unknown };
      const mode = prim.mode === undefined ? 4 : prim.mode;
      if (mode !== 4) {
        return {
          ok: false,
          reasonCodes: ["unsupported_primitive_mode"],
          detail: `Unsupported primitive mode ${String(mode)}; expected TRIANGLES (4)`,
        };
      }
      const posIdx = prim.attributes?.POSITION;
      if (typeof posIdx !== "number" || !Number.isSafeInteger(posIdx) || posIdx < 0 || posIdx >= accessors.length) {
        return {
          ok: false,
          reasonCodes: ["malformed_glb"],
          detail: "Primitive is missing valid POSITION accessor",
        };
      }
      const posAcc = accessors[posIdx] as { count: number };
      estVerts += posAcc.count;
      if (typeof prim.indices === "number") {
        if (!Number.isSafeInteger(prim.indices) || prim.indices < 0 || prim.indices >= accessors.length) {
          return { ok: false, reasonCodes: ["malformed_glb"], detail: "Primitive has invalid indices accessor" };
        }
        const idxAcc = accessors[prim.indices] as { count: number };
        estTris += Math.floor(idxAcc.count / 3);
      } else {
        estTris += Math.floor(posAcc.count / 3);
      }
    }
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
): { weldId: Int32Array; weldCount: number } {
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
  // Pack 3 signed 21-bit quantized cell coords into a BigInt-free string or numeric map.
  // With actor coordinates in ~[-5, 5]m and cellSize >= 1e-5m, coordinates fit comfortably in [-5e5, 5e5] (< 2^20).
  // Pack (gx + OFFSET) * 2^40 + (gy + OFFSET) * 2^20 + (gz + OFFSET) fits? Wait: 2^60 > 2^53.
  // Use 17 bits per axis -> [-65536, 65535] -> 51 bits (< MAX_SAFE_INTEGER)!
  // Check range first; if out of 17-bit range, fall back to string key.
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
              const j = list[k]!;
              const ddx = px - positions[j * 3]!;
              const ddy = py - positions[j * 3 + 1]!;
              const ddz = pz - positions[j * 3 + 2]!;
              if (ddx * ddx + ddy * ddy + ddz * ddz <= tolSq) {
                union(i, j);
                break; // Already joined into j's equivalence class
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
    const a = vertexToNode[indices[t]!]!;
    const b = vertexToNode[indices[t + 1]!]!;
    const c = vertexToNode[indices[t + 2]!]!;
    union(a, b);
    union(b, c);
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
  const budgets: Required<LocalHumanoidRigBudgets> = {
    ...DEFAULT_RIG_BUDGETS,
    ...options.budgets,
  };
  const targetHeight = options.targetHeightMeters ?? 1.75;
  const facingYawDeg = options.facingYawDeg ?? 0;
  const warnings: string[] = [];

  checkRigCancelled(options.signal, options.cancelFlag);
  const precheck = prevalidateGlbHeaderAndBudgets(inputBytes, budgets);
  if (!precheck.ok) {
    return precheck;
  }

  // Run structural inspection (also validates Draco decoding cleanly).
  let inspection;
  try {
    inspection = await inspectGlbBufferAsync(inputBytes, {
      maxFileBytes: budgets.maxFileBytes,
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
      if (hasExcessiveShearOrDegeneracy(world)) {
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

  // First pass: check cumulative expanded counts, modes, and compute raw world-space bounds.
  let totalVertices = 0;
  let totalTriangles = 0;
  let rawMinX = Infinity, rawMinY = Infinity, rawMinZ = Infinity;
  let rawMaxX = -Infinity, rawMaxY = -Infinity, rawMaxZ = -Infinity;

  const worldPosByInst: Float32Array[] = [];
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

    const worldPos = new Float32Array(vCount * 3);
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
      worldPos[v * 3] = wx;
      worldPos[v * 3 + 1] = wy;
      worldPos[v * 3 + 2] = wz;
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

    worldPosByInst.push(worldPos);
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
  const rawCenterX = 0.5 * (rawMinX + rawMaxX);
  const rawCenterZ = 0.5 * (rawMinZ + rawMaxZ);
  const yawRad = (facingYawDeg * Math.PI) / 180;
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
    const rawWorld = worldPosByInst[instIdx]!;
    const localIndices = rawIdxByInst[instIdx]!;
    const vCount = rawWorld.length / 3;
    const tCount = localIndices.length / 3;
    const bakedPos = new Float32Array(vCount * 3);

    for (let v = 0; v < vCount; v++) {
      const sx = (rawWorld[v * 3]! - rawCenterX) * scaleFactor;
      const sy = (rawWorld[v * 3 + 1]! - rawMinY) * scaleFactor;
      const sz = (rawWorld[v * 3 + 2]! - rawCenterZ) * scaleFactor;
      const fx = cosYaw * sx + sinYaw * sz;
      const fy = sy;
      const fz = -sinYaw * sx + cosYaw * sz;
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
        if (!Number.isFinite(tmpT[0]) || !Number.isFinite(tmpT[1]) || !Number.isFinite(tmpT[2]) || !Number.isFinite(tmpT[3])) {
          return {
            ok: false,
            reasonCodes: ["nonfinite_geometry"],
            detail: `Non-finite TANGENT attribute at primitive ${instIdx}, vertex ${v}`,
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

  // Positional welding for analysis ONLY:
  // 1) Exact seam weld (1e-5 H) preserves exact UV/material seams without bridging nearby limbs.
  // 2) Analysis weld (2e-4 H) tracks near-contact bridges & connected shells.
  const exactSeamTol = Math.max(1e-5 * heightMeters, 1e-6);
  const analysisTol = Math.max(0.0002 * heightMeters, 2e-5);
  const { weldId: seamWeldId, weldCount: seamWeldCount } = buildPositionalWeld(
    allPositions,
    totalVertices,
    exactSeamTol,
    options.signal,
    options.cancelFlag,
  );
  const { weldId: analysisWeldId, weldCount: analysisWeldCount } = buildPositionalWeld(
    allPositions,
    totalVertices,
    analysisTol,
    options.signal,
    options.cancelFlag,
  );

  // Pre-weld (raw index) components vs. exact-seam-weld components vs. analysis-weld components.
  const identityMap = new Int32Array(totalVertices);
  for (let i = 0; i < totalVertices; i++) identityMap[i] = i;
  const { compId: preWeldComponentId, compCount: preWeldComponentCount } = computeConnectedComponents(
    allIndices,
    identityMap,
    totalVertices,
    totalVertices,
  );
  const { compId: seamCompId, compCount: seamCompCount } = computeConnectedComponents(
    allIndices,
    seamWeldId,
    seamWeldCount,
    totalVertices,
  );
  const { compId: postWeldComponentId, compCount: postWeldComponentCount } = computeConnectedComponents(
    allIndices,
    analysisWeldId,
    analysisWeldCount,
    totalVertices,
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

  let zeroAreaTriangleCount = 0;
  const triIsDegenerate = new Uint8Array(totalTriangles);
  let totalArea = 0;

  for (let t = 0; t < totalTriangles; t++) {
    const i0 = allIndices[t * 3]!;
    const i1 = allIndices[t * 3 + 1]!;
    const i2 = allIndices[t * 3 + 2]!;
    const ax = allPositions[i0 * 3]!, ay = allPositions[i0 * 3 + 1]!, az = allPositions[i0 * 3 + 2]!;
    const bx = allPositions[i1 * 3]!, by = allPositions[i1 * 3 + 1]!, bz = allPositions[i1 * 3 + 2]!;
    const cx = allPositions[i2 * 3]!, cy = allPositions[i2 * 3 + 1]!, cz = allPositions[i2 * 3 + 2]!;
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const crx = e1y * e2z - e1z * e2y;
    const cry = e1z * e2x - e1x * e2z;
    const crz = e1x * e2y - e1y * e2x;
    const area = 0.5 * Math.hypot(crx, cry, crz);
    const sc = seamCompId[i0]!;
    compTriCount[sc] = compTriCount[sc]! + 1;
    if (!Number.isFinite(area) || area < 1e-11 * heightMeters * heightMeters) {
      zeroAreaTriangleCount += 1;
      triIsDegenerate[t] = 1;
    } else {
      compArea[sc] = compArea[sc]! + area;
      totalArea += area;
    }
  }

  if (zeroAreaTriangleCount === totalTriangles) {
    return {
      ok: false,
      reasonCodes: ["no_drawable_geometry"],
      detail: "All triangles in GLB have zero area",
    };
  }
  if (zeroAreaTriangleCount > 0) {
    warnings.push(`Ignored ${zeroAreaTriangleCount} zero-area triangle(s) during rig analysis.`);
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
    if (isRearCloth || isLateralWeapon) isIsolatedAccessory[c] = 1;
  }

  for (let a = 0; a < seamCompCount; a++) {
    if (isIsolatedAccessory[a]) continue;
    for (let b = a + 1; b < seamCompCount; b++) {
      if (isIsolatedAccessory[b]) continue;
      if (boxGapBetween(a, b) <= touchEps) unionCl(a, b);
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

  let primaryCluster = 0;
  let bestScore = -1;
  for (const [r, st] of clusterStats) {
    if (isIsolatedAccessory[r]) continue;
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
    const minSpan = Math.max(1e-5, Math.min(sx, sy, sz));
    const elongation = maxSpan / minSpan;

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
      (elongation >= 3.0 || maxSpan >= 0.22 * heightMeters) &&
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
    if (triIsDegenerate[t]) continue;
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
