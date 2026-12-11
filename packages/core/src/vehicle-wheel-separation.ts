import {
  Document,
  PropertyType,
  type Accessor,
  type Material,
  type Node as GltfNode,
  type Primitive,
  type Scene,
} from "@gltf-transform/core";
import { draco, prune, unpartition } from "@gltf-transform/functions";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  collectGltfSceneNodes,
  DRACO_EXTENSION,
  inspectGlbBufferAsync,
  readGlbDocument,
  transformGltfCoordinate,
  tryReadDracoPrimitivePositions,
  visitGltfPositionBounds,
  type GlbInspectionReport,
} from "./glb.js";
import { createAccessorReader, MESHOPT_EXTENSIONS } from "./gltf-accessors.js";
import {
  countDocumentTriangles,
  createConfiguredNodeIO,
  inspectGlbDracoCoverage,
  inspectGlbTextureAudit,
  readOptimizationDocument,
  scopeDracoEncoder,
  validateOptimizationGeometry,
  type GlbDracoCoverageReport,
  type GlbTextureAuditEntry,
} from "./glb-wasm-optimizer.js";

const WHEEL_EXCLUDE_SUBSTRINGS = [
  "steering", "wheel_well", "wheelwell", "wheel_arch", "wheelarch", "wheelhouse", "fender", "spoiler", "trim",
];
const WHEEL_TOKEN_PATTERN = /^(?:wheel|wheels|tire|tires|tyre|tyres|rim|rims|whl)(?:fl|fr|rl|rr|lf|rf|lr|l|r|\d+)?$/;
function isWheelNodeName(name: string): boolean {
  const n = name.trim().toLowerCase();
  if (!n || WHEEL_EXCLUDE_SUBSTRINGS.some(bad => n.includes(bad))) return false;
  return n.split(/[^a-z0-9]+/).some(tok => tok.length > 0 && WHEEL_TOKEN_PATTERN.test(tok));
}

type WheelBounds = { min: [number, number, number]; max: [number, number, number] };

export function findGlbWheelNodes(doc: Record<string, unknown>, binary: Buffer | undefined, inspection: GlbInspectionReport, allowGeometricFallback: boolean) {
  if (!inspection.bounds || inspection.geometryVerified === false) return [];
  const meshBounds = new Map<number, WheelBounds>();
  const nodes = collectGltfSceneNodes(doc);
  const meshes = Array.isArray(doc.meshes) ? doc.meshes : [];
  const accessors = Array.isArray(doc.accessors) ? doc.accessors : [];
  const readAccessor = createAccessorReader(accessors,
    Array.isArray(doc.bufferViews) ? doc.bufferViews : [], Array.isArray(doc.buffers) ? doc.buffers : [], binary);
  const asset = doc.asset as { extras?: { pressmake?: { wheelNodes?: unknown; wheelNodeIndices?: unknown } } } | undefined;
  const hints = asset?.extras?.pressmake;
  const names = new Set(Array.isArray(hints?.wheelNodes) ? hints.wheelNodes : []);
  const indices = new Set(Array.isArray(hints?.wheelNodeIndices) ? hints.wheelNodeIndices : []);

  const emptyBox = (): WheelBounds => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });
  const dracoPositionCache = new WeakMap<object, ReturnType<typeof tryReadDracoPrimitivePositions>>();
  const dracoDataUriCache = new Map<number, Buffer>();
  const readPrimitivePositions = (prim: Record<string, unknown>, position: number) => {
    const hasDraco = Boolean(
      prim.extensions &&
      typeof prim.extensions === "object" &&
      !Array.isArray(prim.extensions) &&
      (prim.extensions as Record<string, unknown>)[DRACO_EXTENSION] !== undefined,
    );
    if (hasDraco) {
      if (!dracoPositionCache.has(prim)) {
        dracoPositionCache.set(prim, tryReadDracoPrimitivePositions(doc, prim, binary, dracoDataUriCache));
      }
      return dracoPositionCache.get(prim);
    }
    return readAccessor(position, "VEC3");
  };
  // Assemble subtree bounds bottom-up, including ancestor scale and orientation.
  for (const [index, { node, matrix, parentIndex }] of [...nodes].reverse()) {
    const box = meshBounds.get(index) ?? emptyBox();
    const mesh = typeof node.mesh === "number" ? meshes[node.mesh] : undefined;
    for (const prim of Array.isArray(mesh?.primitives) ? mesh.primitives : []) {
      const position = prim?.attributes?.POSITION;
      if (typeof position !== "number") continue;
      visitGltfPositionBounds(accessors[position], matrix, () => readPrimitivePositions(prim, position), (x, y, z) => {
        const point = [x, y, z];
        for (const axis of [0, 1, 2] as const) {
          box.min[axis] = Math.min(box.min[axis], point[axis]!);
          box.max[axis] = Math.max(box.max[axis], point[axis]!);
        }
      });
    }
    if (!Number.isFinite(box.min[0])) continue;
    meshBounds.set(index, box);
    if (parentIndex !== null) {
      const parent = meshBounds.get(parentIndex) ?? emptyBox();
      for (const axis of [0, 1, 2] as const) {
        parent.min[axis] = Math.min(parent.min[axis], box.min[axis]);
        parent.max[axis] = Math.max(parent.max[axis], box.max[axis]);
      }
      meshBounds.set(parentIndex, parent);
    }
  }

  const { min, size: [width, height, length] } = inspection.bounds;
  if (Math.min(width, height, length) <= 1e-4) return [];
  type Hub = { index: number; name: string; x: number; z: number; height: number; priority: number; box: WheelBounds };
  const candidates = new Map<number, Hub>();
  const select = (geometric: boolean) => {
    const hintsByNode = new Map<number, boolean>();
    const selectedGroups = new Set<number>();
    for (const [index, { node, parentIndex }] of nodes) {
      if (parentIndex !== null && selectedGroups.has(parentIndex)) {
        selectedGroups.add(index);
        continue;
      }
      const box = meshBounds.get(index);
      if (!box) continue;
      const mesh = typeof node.mesh === "number" ? meshes[node.mesh] : undefined;
      const nodeName = typeof node.name === "string" ? node.name.trim() : "";
      const meshName = typeof mesh?.name === "string" ? mesh.name.trim() : "";
      const explicit = indices.has(index) || (!indices.size && (names.has(nodeName) || names.has(meshName)));
      const named = isWheelNodeName(nodeName) || isWheelNodeName(meshName);
      const hinted = explicit || named || (parentIndex !== null && hintsByNode.get(parentIndex) === true);
      hintsByNode.set(index, hinted);
      if (!hinted && !(geometric && mesh)) continue;

      const x = (box.min[0] + box.max[0] - width) * 0.5 - min[0];
      const y = (box.min[1] + box.max[1] - height) * 0.5 - min[1];
      const z = (box.min[2] + box.max[2] - length) * 0.5 - min[2];
      const sx = box.max[0] - box.min[0], sy = box.max[1] - box.min[1], sz = box.max[2] - box.min[2];
      const isInline = Math.abs(x) <= width * 0.28 && Math.abs(z) >= length * 0.12;
      const isLateral = Math.abs(x) >= width * 0.12;
      const maxWidthRatio = isInline ? 0.85 : 0.52;
      if ((!isInline && !isLateral) ||
          sx > width * maxWidthRatio || sz > length * 0.52 || sy < height * 0.10 || sy > height * 0.75 ||
          box.min[1] > min[1] + height * 0.32 || y >= 0) continue;
      const priority = explicit ? 3 : named ? 2 : hinted ? 1 : 0;
      const previous = candidates.get(index);
      if (!previous || priority > previous.priority || (priority === previous.priority && sy > previous.height)) {
        candidates.set(index, { index, name: nodeName || meshName || `node_${index}`, x, z, height: sy, priority, box });
      }
      if (hinted && (!indices.size || explicit)) selectedGroups.add(index);
    }
  };

  const selectSymmetricLayout = (raw: Hub[]): Hub[] => {
    if (raw.length === 0) return [];
    const ordered = [...raw].sort((a, b) =>
      b.priority - a.priority || b.height - a.height || a.index - b.index,
    );
    const deduped: Hub[] = [];
    for (const hub of ordered) {
      if (deduped.some(kept =>
        Math.abs(hub.x - kept.x) <= width * 0.10 &&
        Math.abs(hub.z - kept.z) <= length * 0.10)) {
        continue;
      }
      deduped.push(hub);
    }

    const lateral = deduped.filter(h => Math.abs(h.x) >= width * 0.12);
    const inline = deduped.filter(h => Math.abs(h.x) < width * 0.12 && Math.abs(h.z) >= length * 0.12);

    // 4/6/8-wheel paired-axle vehicles (left/right matched along longitudinal Z).
    if (lateral.length >= 4 && !inline.some(h => h.priority >= 2)) {
      const left = lateral.filter(h => h.x < 0).sort((a, b) => a.z - b.z);
      const right = lateral.filter(h => h.x > 0).sort((a, b) => a.z - b.z);
      if (left.length === right.length && left.length >= 2 && left.length <= 4) {
        const axles: Array<{ z: number; left: Hub; right: Hub }> = [];
        let ok = true;
        for (let k = 0; k < left.length; k++) {
          const l = left[k]!;
          const r = right[k]!;
          if (Math.abs(l.z - r.z) > length * 0.22) {
            ok = false;
            break;
          }
          axles.push({ z: 0.5 * (l.z + r.z), left: l, right: r });
        }
        if (ok && axles[0]!.z <= -length * 0.12 && axles[axles.length - 1]!.z >= length * 0.12 &&
            axles.every((axle, k) => k === 0 || axle.z - axles[k - 1]!.z >= length * 0.12)) {
          return axles.flatMap(axle => [axle.left, axle.right]);
        }
      }
    }

    // 2-wheel motorcycles (front + rear inline) or coaxial 2-wheelers.
    if (deduped.length === 2) {
      const [a, b] = [...deduped].sort((u, v) => u.z - v.z) as [Hub, Hub];
      if (a.z <= -length * 0.12 && b.z >= length * 0.12 &&
          Math.abs(a.x) <= width * 0.28 && Math.abs(b.x) <= width * 0.28 &&
          Math.abs(a.x - b.x) <= width * 0.25) {
        return [a, b];
      }
      if (a.x * b.x < 0 && Math.abs(a.x) >= width * 0.12 && Math.abs(b.x) >= width * 0.12 &&
          Math.abs(a.z - b.z) <= length * 0.22) {
        return a.x < b.x ? [a, b] : [b, a];
      }
    }
    return [];
  };

  select(false);
  const explicitLayout = selectSymmetricLayout([...candidates.values()]);
  if (explicitLayout.length > 0) return explicitLayout;
  if (allowGeometricFallback) {
    select(true);
    return selectSymmetricLayout([...candidates.values()]);
  }
  return [];
}

export type VehicleWheelSlotId =
  | "FL"
  | "FR"
  | "RL"
  | "RR"
  | "F"
  | "R"
  | "ML"
  | "MR"
  | "M1L"
  | "M1R"
  | "M2L"
  | "M2R";

export type VehicleWheelFitSource =
  | "separated-wheel-nodes"
  | "glb-wheel-nodes"
  | "connected-component-analysis"
  | "lower-quadrant-estimate";

export interface ActorWheelFitEntry {
  readonly slot: VehicleWheelSlotId;
  readonly front: boolean;
  readonly side: "left" | "right" | "center";
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly width: number;
  readonly axis: readonly [number, number, number];
  readonly aabb: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly confidence: number;
  readonly source: VehicleWheelFitSource;
  readonly nodeName?: string;
  readonly nodeIndex?: number;
}

export interface ActorWheelFit {
  readonly coordinateSpace: "actor-local";
  readonly glbSha256: string;
  readonly articulated: boolean;
  readonly source: VehicleWheelFitSource;
  readonly confidence: number;
  readonly wheels: readonly ActorWheelFitEntry[];
  readonly wheelSlots?: Readonly<Partial<Record<"FL" | "FR" | "RL" | "RR", string>>>;
  readonly reason?: string;
}

export type VehicleWheelSeparationStatus =
  | "separated"
  | "already-articulated"
  | "fused-unseparable"
  | "rejected-geometry"
  | "skipped-deforming";

export interface SeparateVehicleWheelsOptions {
  /** Re-compress output with Draco (defaults to preserving input Draco status). */
  draco?: boolean;
  /** Fail if Draco encoding was requested and unavailable/incomplete. */
  requireDraco?: boolean;
  /** World-space vertex welding tolerance in meters for connected-component adjacency. */
  weldTolerance?: number;
  /**
   * When true, inspect the separated chassis for floating/disconnected wheel gaps and
   * automatically synthesize stationary through-axles, hub drums, brake calipers, and
   * suspension struts extending cleanly into each wheel hub center.
   */
  bridgeDisconnectedAxles?: boolean;
  signal?: AbortSignal;
  /** Internal test hook for Draco encoder injection. */
  _dracoEncoderOverride?: unknown | null;
}

export interface SeparateVehicleWheelsResult {
  readonly status: VehicleWheelSeparationStatus;
  readonly separated: boolean;
  readonly bytes: Buffer;
  readonly wheelNodes: readonly string[];
  readonly wheelNodeIndices: readonly number[];
  readonly wheelFit: ActorWheelFit;
  readonly inputTriangles: number;
  readonly outputTriangles: number;
  readonly texturesPreserved: boolean;
  readonly maxSurfaceDeviation: number;
  readonly dracoCoverage: GlbDracoCoverageReport;
  readonly bridgedWheelSlots?: readonly ("FL" | "FR" | "RL" | "RR")[];
  readonly addedBridgeTriangles?: number;
  readonly reason?: string;
}

export interface WheelAxleSpec {
  readonly slot: "FL" | "FR" | "RL" | "RR";
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly width: number;
}

export interface WheelAxleConnectivityEntry {
  readonly slot: "FL" | "FR" | "RL" | "RR";
  readonly side: "left" | "right";
  readonly axle: "front" | "rear";
  readonly hubCenterX: number;
  readonly innerFaceX: number;
  readonly nearestChassisX: number | null;
  readonly gapMeters: number;
  readonly floating: boolean;
}

export interface VehicleAxleConnectivityReport {
  readonly hasFloatingWheels: boolean;
  readonly floatingSlots: readonly ("FL" | "FR" | "RL" | "RR")[];
  readonly wheels: readonly WheelAxleConnectivityEntry[];
}

export interface AttachStationaryAxleBridgesOptions {
  readonly wheels: readonly WheelAxleSpec[];
  /** Force bridging both axles even when no gap is detected (default: only bridge floating axles). */
  readonly forceAllAxles?: boolean;
  /** Include diagonal suspension struts between the chassis core and bridged hub uprights (default: true). */
  readonly includeSuspensionStruts?: boolean;
  /** Material name for the stationary metallic bridge mesh (default: "Chassis_Axle_Bridge_Gunmetal"). */
  readonly materialName?: string;
  /** Node name for the stationary bridge mesh (default: "Chassis_Axle_Bridges"). */
  readonly nodeName?: string;
}

export interface AttachStationaryAxleBridgesResult {
  readonly attached: boolean;
  readonly nodeName: string;
  readonly materialName: string;
  readonly addedTriangles: number;
  readonly bridgedSlots: readonly ("FL" | "FR" | "RL" | "RR")[];
}

type Vec3 = [number, number, number];
type Mat4 = readonly number[];

interface Aabb3 {
  min: Vec3;
  max: Vec3;
}

function emptyBox(): Aabb3 {
  return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}

function expandBox(box: Aabb3, x: number, y: number, z: number): void {
  if (x < box.min[0]) box.min[0] = x;
  if (y < box.min[1]) box.min[1] = y;
  if (z < box.min[2]) box.min[2] = z;
  if (x > box.max[0]) box.max[0] = x;
  if (y > box.max[1]) box.max[1] = y;
  if (z > box.max[2]) box.max[2] = z;
}

function unionBox(dst: Aabb3, src: Aabb3): void {
  expandBox(dst, src.min[0], src.min[1], src.min[2]);
  expandBox(dst, src.max[0], src.max[1], src.max[2]);
}

function boxSize(box: Aabb3): Vec3 {
  return [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]];
}

function boxCenter(box: Aabb3): Vec3 {
  return [
    (box.min[0] + box.max[0]) * 0.5,
    (box.min[1] + box.max[1]) * 0.5,
    (box.min[2] + box.max[2]) * 0.5,
  ];
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function roundVec3(v: readonly [number, number, number]): readonly [number, number, number] {
  return [round4(v[0]), round4(v[1]), round4(v[2])];
}

function computeNormalMatrix3(m: Mat4): readonly [number, number, number, number, number, number, number, number, number] {
  // Column-major 4x4 upper-left 3x3 -> inverse transpose
  const a00 = m[0]!, a10 = m[1]!, a20 = m[2]!;
  const a01 = m[4]!, a11 = m[5]!, a21 = m[6]!;
  const a02 = m[8]!, a12 = m[9]!, a22 = m[10]!;

  const b00 = a11 * a22 - a12 * a21;
  const b01 = a12 * a20 - a10 * a22;
  const b02 = a10 * a21 - a11 * a20;
  const det = a00 * b00 + a01 * b01 + a02 * b02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }
  const inv = 1 / det;
  // Inverse transpose in column-major order
  return [
    b00 * inv,
    b01 * inv,
    b02 * inv,
    (a02 * a21 - a01 * a22) * inv,
    (a00 * a22 - a02 * a20) * inv,
    (a01 * a20 - a00 * a21) * inv,
    (a01 * a12 - a02 * a11) * inv,
    (a02 * a10 - a00 * a12) * inv,
    (a00 * a11 - a01 * a10) * inv,
  ];
}

function transformVec3Dir(
  m3: readonly [number, number, number, number, number, number, number, number, number],
  x: number,
  y: number,
  z: number,
): Vec3 {
  const ox = m3[0] * x + m3[3] * y + m3[6] * z;
  const oy = m3[1] * x + m3[4] * y + m3[7] * z;
  const oz = m3[2] * x + m3[5] * y + m3[8] * z;
  const len = Math.hypot(ox, oy, oz);
  return len > 1e-8 ? [ox / len, oy / len, oz / len] : [0, 1, 0];
}

interface SourcePrimitiveRef {
  readonly refId: number;
  readonly node: GltfNode;
  readonly primitive: Primitive;
  readonly material: Material | null;
  readonly mirrored: boolean;
  readonly normalMatrix: readonly [number, number, number, number, number, number, number, number, number];
  readonly tangentMatrix: readonly [number, number, number, number, number, number, number, number, number];
  readonly indices: Uint32Array;
  readonly worldPositions: Float64Array; // 3 * vertexCount
  readonly triCount: number;
}

function collectScenePrimitives(scene: Scene): {
  refs: SourcePrimitiveRef[];
  vehicleBox: Aabb3;
} {
  const refs: SourcePrimitiveRef[] = [];
  const vehicleBox = emptyBox();
  const elem: Vec3 = [0, 0, 0];

  scene.traverse((node) => {
    const mesh = node.getMesh();
    if (!mesh) return;
    const worldMatrix = node.getWorldMatrix();
    const normalMatrix = computeNormalMatrix3(worldMatrix);
    const tangentMatrix: readonly [number, number, number, number, number, number, number, number, number] = [
      worldMatrix[0]!, worldMatrix[1]!, worldMatrix[2]!,
      worldMatrix[4]!, worldMatrix[5]!, worldMatrix[6]!,
      worldMatrix[8]!, worldMatrix[9]!, worldMatrix[10]!,
    ];
    const [a, b, c, d, e, f, g, h, i] = tangentMatrix;
    const mirrored = a * (e * i - f * h) + d * (f * c - b * i) + g * (b * h - e * c) < 0;
    for (const primitive of mesh.listPrimitives()) {
      if (primitive.getMode() !== 4) continue;
      const pos = primitive.getAttribute("POSITION");
      if (!pos) continue;
      const vCount = pos.getCount();
      if (vCount < 3) continue;
      const worldPositions = new Float64Array(vCount * 3);
      for (let i = 0; i < vCount; i++) {
        pos.getElement(i, elem);
        const wx = transformGltfCoordinate(worldMatrix, elem[0], elem[1], elem[2], 0);
        const wy = transformGltfCoordinate(worldMatrix, elem[0], elem[1], elem[2], 1);
        const wz = transformGltfCoordinate(worldMatrix, elem[0], elem[1], elem[2], 2);
        worldPositions[i * 3] = wx;
        worldPositions[i * 3 + 1] = wy;
        worldPositions[i * 3 + 2] = wz;
        expandBox(vehicleBox, wx, wy, wz);
      }
      const idxAcc = primitive.getIndices();
      const idxCount = idxAcc ? idxAcc.getCount() : vCount;
      const triCount = Math.floor(idxCount / 3);
      if (triCount < 1) continue;
      const indices = new Uint32Array(triCount * 3);
      if (idxAcc) {
        for (let i = 0; i < triCount * 3; i++) indices[i] = idxAcc.getScalar(i);
      } else {
        for (let i = 0; i < triCount * 3; i++) indices[i] = i;
      }
      refs.push({
        refId: refs.length,
        node,
        primitive,
        material: primitive.getMaterial(),
        mirrored,
        normalMatrix,
        tangentMatrix,
        indices,
        worldPositions,
        triCount,
      });
    }
  });
  return { refs, vehicleBox };
}

class UnionFind {
  private readonly parent: Int32Array;
  private readonly rank: Uint8Array;

  constructor(size: number) {
    this.parent = new Int32Array(size);
    this.rank = new Uint8Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) root = this.parent[root]!;
    let curr = x;
    while (curr !== root) {
      const next = this.parent[curr]!;
      this.parent[curr] = root;
      curr = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (this.rank[ra]! < this.rank[rb]!) {
      this.parent[ra] = rb;
    } else if (this.rank[ra]! > this.rank[rb]!) {
      this.parent[rb] = ra;
    } else {
      this.parent[rb] = ra;
      this.rank[ra] = this.rank[ra]! + 1;
    }
  }
}

interface TriangleRef {
  readonly refId: number;
  readonly triIndex: number;
}

interface MeshComponent {
  readonly id: number;
  readonly box: Aabb3;
  readonly center: Vec3;
  readonly size: Vec3;
  readonly triangles: TriangleRef[];
  readonly uniquePoints: number[]; // flat [x, y, z, ...]
  readonly nodeNames: Set<string>;
}

const HALF_NEIGHBOR_OFFSETS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 1, 0],
  [1, -1, 0],
  [1, 0, 1],
  [1, 0, -1],
  [0, 1, 1],
  [0, 1, -1],
  [1, 1, 1],
  [1, 1, -1],
  [1, -1, 1],
  [1, -1, -1],
];

function buildConnectedComponents(refs: readonly SourcePrimitiveRef[], weldEps: number): MeshComponent[] {
  const invEps = 1 / weldEps;
  const epsSq = weldEps * weldEps;

  // Step 1: Quantize all world-space positions into spatial hash cells.
  const cellToId = new Map<string, number>();
  const cellRepX: number[] = [];
  const cellRepY: number[] = [];
  const cellRepZ: number[] = [];
  const cellCoords: [number, number, number][] = [];
  const vertexCellIds: Int32Array[] = [];

  for (const ref of refs) {
    const pos = ref.worldPositions;
    const vCount = pos.length / 3;
    const ids = new Int32Array(vCount);
    for (let v = 0; v < vCount; v++) {
      const x = pos[v * 3]!;
      const y = pos[v * 3 + 1]!;
      const z = pos[v * 3 + 2]!;
      const ix = Math.round(x * invEps);
      const iy = Math.round(y * invEps);
      const iz = Math.round(z * invEps);
      const key = `${ix},${iy},${iz}`;
      let cid = cellToId.get(key);
      if (cid === undefined) {
        cid = cellRepX.length;
        cellToId.set(key, cid);
        cellRepX.push(x);
        cellRepY.push(y);
        cellRepZ.push(z);
        cellCoords.push([ix, iy, iz]);
      }
      ids[v] = cid;
    }
    vertexCellIds.push(ids);
  }

  const totalCells = cellRepX.length;
  const uf = new UnionFind(totalCells);

  // Step 2: Merge adjacent quantized cells whose representative points are within weldEps.
  for (let cid = 0; cid < totalCells; cid++) {
    const [ix, iy, iz] = cellCoords[cid]!;
    const rx = cellRepX[cid]!;
    const ry = cellRepY[cid]!;
    const rz = cellRepZ[cid]!;
    for (const [dx, dy, dz] of HALF_NEIGHBOR_OFFSETS) {
      const nKey = `${ix + dx},${iy + dy},${iz + dz}`;
      const nid = cellToId.get(nKey);
      if (nid === undefined) continue;
      const ddx = rx - cellRepX[nid]!;
      const ddy = ry - cellRepY[nid]!;
      const ddz = rz - cellRepZ[nid]!;
      if (ddx * ddx + ddy * ddy + ddz * ddz <= epsSq * 2.25) {
        uf.union(cid, nid);
      }
    }
  }

  // Step 3: Union triangle vertices.
  for (const ref of refs) {
    const ids = vertexCellIds[ref.refId]!;
    const indices = ref.indices;
    for (let t = 0; t < ref.triCount; t++) {
      const c0 = ids[indices[t * 3]!]!;
      const c1 = ids[indices[t * 3 + 1]!]!;
      const c2 = ids[indices[t * 3 + 2]!]!;
      uf.union(c0, c1);
      uf.union(c1, c2);
    }
  }

  // Step 4: Group triangles and unique points by component root.
  const rootToComp = new Map<
    number,
    { box: Aabb3; triangles: TriangleRef[]; seenCells: Set<number>; uniquePoints: number[]; nodeNames: Set<string> }
  >();

  for (const ref of refs) {
    const ids = vertexCellIds[ref.refId]!;
    const indices = ref.indices;
    const nodeName = ref.node.getName().trim();
    for (let t = 0; t < ref.triCount; t++) {
      const c0 = ids[indices[t * 3]!]!;
      const c1 = ids[indices[t * 3 + 1]!]!;
      const c2 = ids[indices[t * 3 + 2]!]!;
      const root = uf.find(c0);
      let comp = rootToComp.get(root);
      if (!comp) {
        comp = {
          box: emptyBox(),
          triangles: [],
          seenCells: new Set<number>(),
          uniquePoints: [],
          nodeNames: new Set<string>(),
        };
        rootToComp.set(root, comp);
      }
      comp.triangles.push({ refId: ref.refId, triIndex: t });
      if (nodeName) comp.nodeNames.add(nodeName);
      for (const cid of [c0, c1, c2]) {
        if (!comp.seenCells.has(cid)) {
          comp.seenCells.add(cid);
          const px = cellRepX[cid]!;
          const py = cellRepY[cid]!;
          const pz = cellRepZ[cid]!;
          expandBox(comp.box, px, py, pz);
          comp.uniquePoints.push(px, py, pz);
        }
      }
    }
  }

  const components: MeshComponent[] = [];
  for (const entry of rootToComp.values()) {
    components.push({
      id: components.length,
      box: entry.box,
      center: boxCenter(entry.box),
      size: boxSize(entry.box),
      triangles: entry.triangles,
      uniquePoints: entry.uniquePoints,
      nodeNames: entry.nodeNames,
    });
  }
  return components;
}

interface WheelClusterCandidate {
  readonly componentIds: number[];
  readonly box: Aabb3;
  readonly center: Vec3;
  readonly size: Vec3;
  readonly radius: number;
  readonly width: number;
  readonly circularityRatio: number;
  readonly circularityCv: number;
  readonly populatedSectors: number;
  readonly confidence: number;
}

function evaluateCircularity(points: readonly number[], center: Vec3, size: Vec3): {
  valid: boolean;
  radius: number;
  minMaxRatio: number;
  cv: number;
  populatedSectors: number;
} {
  const numSectors = 12;
  const sectorMax = new Float64Array(numSectors);
  const sectorCount = new Int32Array(numSectors);
  const radii: number[] = [];
  const cy = center[1];
  const cz = center[2];
  const expectedR = 0.25 * (size[1] + size[2]);
  if (expectedR <= 1e-4) {
    return { valid: false, radius: 0, minMaxRatio: 0, cv: 1, populatedSectors: 0 };
  }

  for (let i = 0; i < points.length; i += 3) {
    const dy = points[i + 1]! - cy;
    const dz = points[i + 2]! - cz;
    const r = Math.hypot(dy, dz);
    radii.push(r);
    if (r < expectedR * 0.25) continue;
    let angle = Math.atan2(dy, dz);
    if (angle < 0) angle += Math.PI * 2;
    const sec = Math.min(numSectors - 1, Math.floor((angle / (Math.PI * 2)) * numSectors));
    sectorCount[sec] = sectorCount[sec]! + 1;
    if (r > sectorMax[sec]!) sectorMax[sec] = r;
  }

  let populatedSectors = 0;
  const activeMax: number[] = [];
  for (let s = 0; s < numSectors; s++) {
    if (sectorCount[s]! > 0 && sectorMax[s]! > 0) {
      populatedSectors += 1;
      activeMax.push(sectorMax[s]!);
    }
  }
  if (populatedSectors < 10 || activeMax.length < 10) {
    return { valid: false, radius: expectedR, minMaxRatio: 0, cv: 1, populatedSectors };
  }

  let minR = Infinity;
  let maxR = -Infinity;
  let sum = 0;
  for (const r of activeMax) {
    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
    sum += r;
  }
  const mean = sum / activeMax.length;
  let varSum = 0;
  for (const r of activeMax) {
    const d = r - mean;
    varSum += d * d;
  }
  const cv = mean > 1e-6 ? Math.sqrt(varSum / activeMax.length) / mean : 1;
  const minMaxRatio = maxR > 1e-6 ? minR / maxR : 0;

  // Reject rectangular boxes (minMaxRatio ~= 0.707) and irregular fenders while accepting >=10-segment cylinders/toroids.
  const radiusConsistency = Math.abs(mean - expectedR) / Math.max(expectedR, 1e-5);
  const valid = populatedSectors >= 11 && minMaxRatio >= 0.78 && cv <= 0.12 && radiusConsistency <= 0.2;
  return { valid, radius: mean, minMaxRatio, cv, populatedSectors };
}

function isCaliperOnlyComponent(comp: MeshComponent): boolean {
  if (comp.nodeNames.size === 0) return false;
  for (const name of comp.nodeNames) {
    if (!/caliper|brake_?pad/i.test(name)) return false;
  }
  return true;
}

function findFourDiscreteWheelClusters(
  components: readonly MeshComponent[],
  vehicleBox: Aabb3,
): {
  clusters: Record<"FL" | "FR" | "RL" | "RR", WheelClusterCandidate> | null;
  reason?: string;
} {
  const [W, H, L] = boxSize(vehicleBox);
  const [vcx, vcy, vcz] = boxCenter(vehicleBox);
  if (Math.min(W, H, L) <= 1e-4) return { clusters: null, reason: "degenerate-vehicle-bounds" };
  if (components.length < 5) return { clusters: null, reason: "welded-single-component" };

  // Identify chassis-spanning components (never wheel candidates).
  const isChassisComp = (c: MeshComponent): boolean => {
    const [sx, sy, sz] = c.size;
    return (
      sx > W * 0.52 ||
      sz > L * 0.52 ||
      sy > H * 0.80 ||
      c.box.max[1] > vehicleBox.min[1] + H * 0.82 ||
      (c.box.min[0] < vcx - W * 0.08 && c.box.max[0] > vcx + W * 0.08 && Math.max(sy, sz) > Math.min(H, L) * 0.25)
    );
  };

  // Pass 1: Find primary wheel-sized circular components in lower four quadrants.
  const primaries: Array<{ comp: MeshComponent; circ: ReturnType<typeof evaluateCircularity> }> = [];
  for (const comp of components) {
    if (isChassisComp(comp) || isCaliperOnlyComponent(comp)) continue;
    const [sx, sy, sz] = comp.size;
    const [cx, cy, cz] = comp.center;
    if (comp.triangles.length < 16) continue;
    if (comp.box.min[1] > vehicleBox.min[1] + H * 0.26) continue;
    if (cy > vcy + H * 0.12) continue;
    if (sy < H * 0.14 || sy > H * 0.78) continue;
    if (sz < L * 0.08 || sz > L * 0.42) continue;
    if (sx < W * 0.04 || sx > W * 0.36) continue;
    const yzRatio = sy / Math.max(sz, 1e-5);
    if (yzRatio < 0.78 || yzRatio > 1.28) continue;
    if (sx > Math.max(sy, sz) * 1.15) continue;
    if (Math.abs(cx - vcx) < W * 0.16 || Math.abs(cz - vcz) < L * 0.14) continue;
    const circ = evaluateCircularity(comp.uniquePoints, comp.center, comp.size);
    if (!circ.valid) continue;
    primaries.push({ comp, circ });
  }

  if (primaries.length === 0) {
    return { clusters: null, reason: "no-discrete-wheel-components" };
  }
  if (primaries.length < 4) {
    return { clusters: null, reason: "insufficient-circular-wheel-components" };
  }

  // Pass 2: Group concentric nested sub-components (rims, spokes, center caps) inside each primary wheel envelope.
  const assignedToCluster = new Set<number>();
  const clusterList: WheelClusterCandidate[] = [];
  const sortedPrimaries = [...primaries].sort((a, b) => b.circ.radius - a.circ.radius || b.comp.triangles.length - a.comp.triangles.length);

  for (const primary of sortedPrimaries) {
    if (assignedToCluster.has(primary.comp.id)) continue;
    const mergedIds = [primary.comp.id];
    assignedToCluster.add(primary.comp.id);
    const mergedBox: Aabb3 = {
      min: [...primary.comp.box.min],
      max: [...primary.comp.box.max],
    };
    const mergedPts = [...primary.comp.uniquePoints];
    const padX = Math.max(0.015, primary.comp.size[0] * 0.08);
    const padR = Math.max(0.015, primary.circ.radius * 0.06);

    for (const other of components) {
      if (assignedToCluster.has(other.id) || isChassisComp(other) || isCaliperOnlyComponent(other)) continue;
      const inX = other.box.min[0] >= mergedBox.min[0] - padX && other.box.max[0] <= mergedBox.max[0] + padX;
      const inY = other.box.min[1] >= mergedBox.min[1] - padR && other.box.max[1] <= mergedBox.max[1] + padR;
      const inZ = other.box.min[2] >= mergedBox.min[2] - padR && other.box.max[2] <= mergedBox.max[2] + padR;
      if (!inX || !inY || !inZ) continue;
      // Verify concentricity with wheel center in YZ plane.
      const dy = other.center[1] - primary.comp.center[1];
      const dz = other.center[2] - primary.comp.center[2];
      if (Math.hypot(dy, dz) > primary.circ.radius * 0.35) continue;
      mergedIds.push(other.id);
      assignedToCluster.add(other.id);
      unionBox(mergedBox, other.box);
      for (let i = 0; i < other.uniquePoints.length; i++) mergedPts.push(other.uniquePoints[i]!);
    }

    const cCenter = boxCenter(mergedBox);
    const cSize = boxSize(mergedBox);
    const cCirc = evaluateCircularity(mergedPts, cCenter, cSize);
    if (!cCirc.valid) continue;

    const conf = Math.min(
      0.99,
      Math.max(0.7, 0.72 + 0.18 * cCirc.minMaxRatio + 0.10 * (1 - Math.min(1, cCirc.cv / 0.12))),
    );
    clusterList.push({
      componentIds: mergedIds,
      box: mergedBox,
      center: cCenter,
      size: cSize,
      radius: 0.25 * (cSize[1] + cSize[2]),
      width: cSize[0],
      circularityRatio: cCirc.minMaxRatio,
      circularityCv: cCirc.cv,
      populatedSectors: cCirc.populatedSectors,
      confidence: round4(conf),
    });
  }

  // Pass 3: Assign best candidate per quadrant (FL: -X,-Z; FR: +X,-Z; RL: -X,+Z; RR: +X,+Z).
  const byQuad: Record<"FL" | "FR" | "RL" | "RR", WheelClusterCandidate[]> = {
    FL: [],
    FR: [],
    RL: [],
    RR: [],
  };
  for (const cl of clusterList) {
    const left = cl.center[0] < vcx;
    const front = cl.center[2] < vcz;
    const slot = front ? (left ? "FL" : "FR") : left ? "RL" : "RR";
    byQuad[slot].push(cl);
  }
  if (!byQuad.FL.length || !byQuad.FR.length || !byQuad.RL.length || !byQuad.RR.length) {
    return { clusters: null, reason: "missing-four-quadrant-wheels" };
  }

  const pickBest = (list: WheelClusterCandidate[]) =>
    [...list].sort((a, b) => b.radius - a.radius || b.confidence - a.confidence)[0]!;

  const FL = pickBest(byQuad.FL);
  const FR = pickBest(byQuad.FR);
  const RL = pickBest(byQuad.RL);
  const RR = pickBest(byQuad.RR);

  // Pass 4: Strict symmetry, track width, wheelbase, radius & ground alignment checks.
  if (Math.abs(FL.center[2] - FR.center[2]) > L * 0.08) {
    return { clusters: null, reason: "front-axle-z-asymmetry" };
  }
  if (Math.abs(RL.center[2] - RR.center[2]) > L * 0.08) {
    return { clusters: null, reason: "rear-axle-z-asymmetry" };
  }
  const frontLeftOff = Math.abs(FL.center[0] - vcx);
  const frontRightOff = Math.abs(FR.center[0] - vcx);
  const rearLeftOff = Math.abs(RL.center[0] - vcx);
  const rearRightOff = Math.abs(RR.center[0] - vcx);
  if (Math.abs(frontLeftOff - frontRightOff) > W * 0.10 || Math.abs(rearLeftOff - rearRightOff) > W * 0.10) {
    return { clusters: null, reason: "lateral-track-asymmetry" };
  }
  const frontTrack = FR.center[0] - FL.center[0];
  const rearTrack = RR.center[0] - RL.center[0];
  if (frontTrack < W * 0.42 || rearTrack < W * 0.42) {
    return { clusters: null, reason: "track-width-too-narrow" };
  }
  const wheelbase = 0.5 * (RL.center[2] + RR.center[2]) - 0.5 * (FL.center[2] + FR.center[2]);
  if (wheelbase < L * 0.35 || wheelbase > L * 0.85) {
    return { clusters: null, reason: "wheelbase-out-of-range" };
  }
  if (
    Math.abs(FL.radius - FR.radius) / Math.max(FL.radius, FR.radius) > 0.12 ||
    Math.abs(RL.radius - RR.radius) / Math.max(RL.radius, RR.radius) > 0.12
  ) {
    return { clusters: null, reason: "axle-radius-mismatch" };
  }
  const frontR = 0.5 * (FL.radius + FR.radius);
  const rearR = 0.5 * (RL.radius + RR.radius);
  if (frontR / rearR < 0.65 || frontR / rearR > 1.45) {
    return { clusters: null, reason: "front-rear-radius-ratio-out-of-range" };
  }
  const minYs = [FL.box.min[1], FR.box.min[1], RL.box.min[1], RR.box.min[1]];
  const maxMinY = Math.max(...minYs);
  const minMinY = Math.min(...minYs);
  if (maxMinY > vehicleBox.min[1] + H * 0.15 || maxMinY - minMinY > Math.max(H * 0.08, 0.05)) {
    return { clusters: null, reason: "wheel-ground-alignment-mismatch" };
  }

  // Pass 5: Wheel-arch / tread clearance check — reject when body geometry deeply intrudes into tire tread rings.
  const selectedIds = new Set([...FL.componentIds, ...FR.componentIds, ...RL.componentIds, ...RR.componentIds]);
  const four = [FL, FR, RL, RR];
  for (const wheel of four) {
    let intrudingBodyPts = 0;
    const xLo = wheel.box.min[0] + wheel.width * 0.15;
    const xHi = wheel.box.max[0] - wheel.width * 0.15;
    const rLo = wheel.radius * 0.48;
    const rHi = wheel.radius * 0.90;
    for (const comp of components) {
      if (selectedIds.has(comp.id) || isCaliperOnlyComponent(comp)) continue;
      if (
        comp.box.max[0] < xLo || comp.box.min[0] > xHi ||
        comp.box.max[1] < wheel.box.min[1] || comp.box.min[1] > wheel.box.max[1] ||
        comp.box.max[2] < wheel.box.min[2] || comp.box.min[2] > wheel.box.max[2]
      ) {
        continue;
      }
      const pts = comp.uniquePoints;
      for (let i = 0; i < pts.length; i += 3) {
        const x = pts[i]!;
        if (x <= xLo || x >= xHi) continue;
        const r = Math.hypot(pts[i + 1]! - wheel.center[1], pts[i + 2]! - wheel.center[2]);
        if (r > rLo && r < rHi) {
          intrudingBodyPts += 1;
          if (intrudingBodyPts > 8) {
            return { clusters: null, reason: "wheel-arch-clearance-violation" };
          }
        }
      }
    }
  }

  return { clusters: { FL, FR, RL, RR } };
}

/**
 * Computes an honest non-destructive `wheelFit` estimate in actor-local coordinates from a vehicle
 * Document when wheels cannot be separated automatically (fused single mesh or irregular chassis).
 * Estimation does NOT imply `articulated: true`.
 */
export function estimateVehicleWheelFitFromDoc(
  doc: Document,
  glbSha256: string,
  reason = "lower-quadrant-geometry-estimate",
): ActorWheelFit {
  const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];
  if (!scene) {
    return {
      coordinateSpace: "actor-local",
      glbSha256,
      articulated: false,
      source: "lower-quadrant-estimate",
      confidence: 0,
      wheels: [],
      reason: "empty-scene",
    };
  }
  const { refs, vehicleBox } = collectScenePrimitives(scene);
  const [W, H, L] = boxSize(vehicleBox);
  const [vcx, , vcz] = boxCenter(vehicleBox);
  if (!Number.isFinite(W) || Math.min(W, H, L) <= 1e-4) {
    return {
      coordinateSpace: "actor-local",
      glbSha256,
      articulated: false,
      source: "lower-quadrant-estimate",
      confidence: 0,
      wheels: [],
      reason: "degenerate-bounds",
    };
  }

  const slots: ReadonlyArray<{ slot: "FL" | "FR" | "RL" | "RR"; front: boolean; side: "left" | "right" }> = [
    { slot: "FL", front: true, side: "left" },
    { slot: "FR", front: true, side: "right" },
    { slot: "RL", front: false, side: "left" },
    { slot: "RR", front: false, side: "right" },
  ];

  const defaultRadius = Math.min(H * 0.34, L * 0.12);
  const defaultWidth = Math.min(W * 0.2, defaultRadius * 0.9);
  const defaultHalfTrack = (W - defaultWidth) * 0.5;
  const defaultFrontZ = vcz - L * 0.31;
  const defaultRearZ = vcz + L * 0.31;

  const wheels: ActorWheelFitEntry[] = [];
  let sumConf = 0;

  for (const { slot, front, side } of slots) {
    const qBox = emptyBox();
    let count = 0;
    const xSign = side === "left" ? -1 : 1;
    const zSign = front ? -1 : 1;
    for (const ref of refs) {
      const pos = ref.worldPositions;
      for (let i = 0; i < pos.length; i += 3) {
        const x = pos[i]!;
        const y = pos[i + 1]!;
        const z = pos[i + 2]!;
        if (y > vehicleBox.min[1] + H * 0.52) continue;
        if ((x - vcx) * xSign < W * 0.2) continue;
        if ((z - vcz) * zSign < L * 0.14) continue;
        expandBox(qBox, x, y, z);
        count += 1;
      }
    }

    let center: Vec3;
    let radius: number;
    let width: number;
    let conf: number;

    if (count >= 12 && Number.isFinite(qBox.min[0])) {
      const [qx, qy, qz] = boxSize(qBox);
      radius = Math.min(H * 0.44, L * 0.2, Math.max(defaultRadius * 0.5, Math.min(qy, qz) * 0.5));
      width = Math.min(W * 0.28, Math.max(defaultWidth * 0.5, qx * 0.65, radius * 0.55));
      const outerX = side === "left" ? qBox.min[0] + width * 0.5 : qBox.max[0] - width * 0.5;
      const cz = (qBox.min[2] + qBox.max[2]) * 0.5;
      const cy = vehicleBox.min[1] + radius;
      center = [outerX, cy, cz];
      conf = 0.56;
    } else {
      radius = defaultRadius;
      width = defaultWidth;
      center = [
        vcx + xSign * defaultHalfTrack,
        vehicleBox.min[1] + radius,
        front ? defaultFrontZ : defaultRearZ,
      ];
      conf = 0.35;
    }

    sumConf += conf;
    wheels.push({
      slot,
      front,
      side,
      center: roundVec3(center),
      radius,
      width,
      axis: [1, 0, 0],
      aabb: {
        min: roundVec3([center[0] - width * 0.5, center[1] - radius, center[2] - radius]),
        max: roundVec3([center[0] + width * 0.5, center[1] + radius, center[2] + radius]),
      },
      confidence: round4(conf),
      source: "lower-quadrant-estimate",
    });
  }

  return {
    coordinateSpace: "actor-local",
    glbSha256,
    articulated: false,
    source: "lower-quadrant-estimate",
    confidence: round4(sumConf / wheels.length),
    wheels,
    reason,
  };
}

export function buildWheelFitFromDetectedNodes(params: {
  glbSha256: string;
  source: "separated-wheel-nodes" | "glb-wheel-nodes";
  vehicleCenter: readonly [number, number, number];
  wheels: ReadonlyArray<{
    readonly name: string;
    readonly nodeIndex: number;
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
    readonly confidence?: number;
  }>;
}): ActorWheelFit {
  const { glbSha256, source, vehicleCenter, wheels } = params;
  const entries: ActorWheelFitEntry[] = [];
  const wheelSlots: Partial<Record<"FL" | "FR" | "RL" | "RR", string>> = {};
  const count = wheels.length;

  const sorted = [...wheels].sort((a, b) => {
    const az = (a.min[2] + a.max[2]) * 0.5;
    const bz = (b.min[2] + b.max[2]) * 0.5;
    const ax = (a.min[0] + a.max[0]) * 0.5;
    const bx = (b.min[0] + b.max[0]) * 0.5;
    return az - bz || ax - bx;
  });

  for (let i = 0; i < sorted.length; i++) {
    const w = sorted[i]!;
    const cx = (w.min[0] + w.max[0]) * 0.5;
    const cy = (w.min[1] + w.max[1]) * 0.5;
    const cz = (w.min[2] + w.max[2]) * 0.5;
    const sx = w.max[0] - w.min[0];
    const sy = w.max[1] - w.min[1];
    const sz = w.max[2] - w.min[2];
    const radius = Math.max(Number.EPSILON, 0.25 * (sy + sz));
    const width = Math.max(Number.EPSILON, sx);
    const front = cz < vehicleCenter[2];
    const side: "left" | "right" | "center" =
      count === 2 && Math.abs(cx - vehicleCenter[0]) <= Math.max(sx, 0.15)
        ? "center"
        : cx < vehicleCenter[0]
          ? "left"
          : "right";

    let slot: VehicleWheelSlotId;
    if (count === 4) {
      const s4: "FL" | "FR" | "RL" | "RR" = front ? (side === "left" ? "FL" : "FR") : side === "left" ? "RL" : "RR";
      slot = s4;
      wheelSlots[s4] = w.name;
    } else if (count === 2) {
      slot = front ? "F" : "R";
    } else if (count === 6) {
      const axleIdx = Math.floor(i / 2);
      slot = axleIdx === 0 ? (side === "left" ? "FL" : "FR") : axleIdx === 1 ? (side === "left" ? "ML" : "MR") : side === "left" ? "RL" : "RR";
    } else {
      const axleIdx = Math.floor(i / 2);
      slot =
        axleIdx === 0
          ? side === "left" ? "FL" : "FR"
          : axleIdx === 1
            ? side === "left" ? "M1L" : "M1R"
            : axleIdx === 2
              ? side === "left" ? "M2L" : "M2R"
              : side === "left" ? "RL" : "RR";
    }

    entries.push({
      slot,
      front,
      side,
      center: roundVec3([cx, cy, cz]),
      radius,
      width,
      axis: [1, 0, 0],
      aabb: { min: roundVec3(w.min), max: roundVec3(w.max) },
      confidence: round4(w.confidence ?? 0.98),
      source,
      nodeName: w.name,
      nodeIndex: w.nodeIndex,
    });
  }

  const avgConf = entries.length > 0 ? entries.reduce((acc, e) => acc + e.confidence, 0) / entries.length : 0;
  return {
    coordinateSpace: "actor-local",
    glbSha256,
    articulated: entries.length >= 2 && entries.length <= 8 && entries.length % 2 === 0,
    source,
    confidence: round4(avgConf),
    wheels: entries,
    ...(Object.keys(wheelSlots).length === 4 ? { wheelSlots } : {}),
  };
}

function buildCompactPrimitiveFromTriangles(params: {
  doc: Document;
  sourceRef: SourcePrimitiveRef;
  triIndices: readonly number[];
  transformToWheelPivot?: Vec3;
}): Primitive {
  const { doc, sourceRef, triIndices, transformToWheelPivot } = params;
  const srcPrim = sourceRef.primitive;
  const buffer = doc.getRoot().listBuffers()[0] ?? doc.createBuffer();

  // Remap referenced vertex indices densely in deterministic order.
  const oldToNew = new Map<number, number>();
  const orderedOldVertices: number[] = [];
  const newIndices = new Uint32Array(triIndices.length * 3);
  const reverseWinding = transformToWheelPivot !== undefined && sourceRef.mirrored;
  const corners = reverseWinding ? [0, 2, 1] : [0, 1, 2];
  for (let i = 0; i < triIndices.length; i++) {
    const t = triIndices[i]!;
    for (let k = 0; k < 3; k++) {
      const oldV = sourceRef.indices[t * 3 + corners[k]!]!;
      let newV = oldToNew.get(oldV);
      if (newV === undefined) {
        newV = orderedOldVertices.length;
        oldToNew.set(oldV, newV);
        orderedOldVertices.push(oldV);
      }
      newIndices[i * 3 + k] = newV;
    }
  }

  const newVCount = orderedOldVertices.length;
  const nextPrim = doc.createPrimitive().setMode(4);
  if (sourceRef.material) nextPrim.setMaterial(sourceRef.material);

  const idxArray = newVCount <= 65_535 ? new Uint16Array(newIndices) : newIndices;
  const idxAccessor = doc.createAccessor().setType("SCALAR").setArray(idxArray).setBuffer(buffer);
  nextPrim.setIndices(idxAccessor);

  for (const semantic of srcPrim.listSemantics()) {
    const srcAttr = srcPrim.getAttribute(semantic);
    if (!srcAttr) continue;
    const srcArr = srcAttr.getArray();
    if (!srcArr) continue;
    const elemSize = srcAttr.getElementSize();
    const Ctor = srcArr.constructor as new (len: number) => Float32Array | Uint16Array | Uint8Array | Uint32Array | Int16Array | Int8Array;

    if (transformToWheelPivot && semantic === "POSITION") {
      const out = new Float32Array(newVCount * 3);
      const [px, py, pz] = transformToWheelPivot;
      const wp = sourceRef.worldPositions;
      for (let i = 0; i < newVCount; i++) {
        const oldV = orderedOldVertices[i]!;
        out[i * 3] = wp[oldV * 3]! - px;
        out[i * 3 + 1] = wp[oldV * 3 + 1]! - py;
        out[i * 3 + 2] = wp[oldV * 3 + 2]! - pz;
      }
      const acc = doc.createAccessor().setType("VEC3").setArray(out).setBuffer(buffer);
      nextPrim.setAttribute("POSITION", acc);
      continue;
    }

    if (transformToWheelPivot && semantic === "NORMAL") {
      const out = new Float32Array(newVCount * 3);
      const tmp: Vec3 = [0, 0, 0];
      for (let i = 0; i < newVCount; i++) {
        srcAttr.getElement(orderedOldVertices[i]!, tmp);
        const [nx, ny, nz] = transformVec3Dir(sourceRef.normalMatrix, tmp[0], tmp[1], tmp[2]);
        out[i * 3] = nx;
        out[i * 3 + 1] = ny;
        out[i * 3 + 2] = nz;
      }
      const acc = doc.createAccessor().setType("VEC3").setArray(out).setBuffer(buffer);
      nextPrim.setAttribute("NORMAL", acc);
      continue;
    }

    if (transformToWheelPivot && semantic === "TANGENT") {
      const out = new Float32Array(newVCount * 4);
      const tmp = [0, 0, 0, 1];
      for (let i = 0; i < newVCount; i++) {
        srcAttr.getElement(orderedOldVertices[i]!, tmp);
        const [tx, ty, tz] = transformVec3Dir(sourceRef.tangentMatrix, tmp[0]!, tmp[1]!, tmp[2]!);
        out[i * 4] = tx;
        out[i * 4 + 1] = ty;
        out[i * 4 + 2] = tz;
        out[i * 4 + 3] = (tmp[3]! >= 0 ? 1 : -1) * (reverseWinding ? -1 : 1);
      }
      const acc = doc.createAccessor().setType("VEC4").setArray(out).setBuffer(buffer);
      nextPrim.setAttribute("TANGENT", acc);
      continue;
    }

    // Copy every other attribute verbatim (TEXCOORD_*, COLOR_*, custom attributes, or body local POSITION/NORMAL/TANGENT).
    const out = new Ctor(newVCount * elemSize);
    for (let i = 0; i < newVCount; i++) {
      const oldOff = orderedOldVertices[i]! * elemSize;
      const newOff = i * elemSize;
      for (let c = 0; c < elemSize; c++) {
        out[newOff + c] = srcArr[oldOff + c]!;
      }
    }
    const acc: Accessor = doc
      .createAccessor()
      .setType(srcAttr.getType())
      .setNormalized(srcAttr.getNormalized())
      .setArray(out)
      .setBuffer(buffer);
    nextPrim.setAttribute(semantic, acc);
  }

  return nextPrim;
}

function texturesIdentical(a: readonly GlbTextureAuditEntry[], b: readonly GlbTextureAuditEntry[]): boolean {
  if (a.length !== b.length) return false;
  const sig = (list: readonly GlbTextureAuditEntry[]) =>
    list.map((t) => `${t.width}x${t.height}:${t.mimeType}:${t.sha256}`).sort();
  const sa = sig(a);
  const sb = sig(b);
  return sa.every((v, i) => v === sb[i]);
}

/**
 * Zero-Blender discrete connected-component four-wheel auto-separator for vehicle GLBs.
 *
 * - Decodes existing Draco/Meshopt GLBs via in-repo `@gltf-transform/core`.
 * - Welds world-space vertices within a small tolerance solely for topological adjacency analysis.
 * - Verifies four symmetric, circular, wheel-sized physical clusters with wheel-arch clearance.
 * - Splits matched wheel primitives into independent `Wheel_FL`, `Wheel_FR`, `Wheel_RL`, `Wheel_RR`
 *   nodes centered at their local rotation pivots while preserving UV, normal, tangent, vertex color,
 *   material references, world pose, triangle count, embedded texture hashes, and Draco compression.
 * - Stops cleanly without destructive cutting when wheels are welded to the chassis or fail checks,
 *   returning the untouched GLB plus an honest non-articulated `wheelFit` estimate.
 */
export async function separateVehicleWheelsZeroBlender(
  inputBytes: Uint8Array,
  options: SeparateVehicleWheelsOptions = {},
): Promise<SeparateVehicleWheelsResult> {
  options.signal?.throwIfAborted();
  const inputBuf = Buffer.isBuffer(inputBytes)
    ? inputBytes
    : Buffer.from(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength);
  const inputSha256 = sha256Hex(inputBuf);
  const inputDracoCoverage = inspectGlbDracoCoverage(inputBuf);
  const inputHasDraco = inputDracoCoverage.compressedPrimitives > 0;
  const wantDraco = options.draco ?? inputHasDraco;
  const inputTextures = inspectGlbTextureAudit(inputBuf);

  const { io, dracoEncoder } = await createConfiguredNodeIO(wantDraco);
  options.signal?.throwIfAborted();
  const doc = await readOptimizationDocument(io, inputBuf);
  validateOptimizationGeometry(doc);

  const inputTriangles = countDocumentTriangles(doc);
  const hasDeformation =
    doc.getRoot().listSkins().length > 0 ||
    doc.getRoot().listAnimations().length > 0 ||
    doc.getRoot().listMeshes().some((m) =>
      m.listPrimitives().some((p) =>
        p.listTargets().length > 0 || p.listSemantics().some((s) => /^(?:JOINTS|WEIGHTS)_\d+$/.test(s)),
      ),
    );
  if (hasDeformation) {
    return {
      status: "skipped-deforming",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, "deforming-or-animated-vehicle"),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason: "deforming-or-animated-vehicle",
    };
  }

  const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];
  if (!scene || doc.getRoot().listScenes().length > 1) {
    const reason = scene ? "multiple-scenes" : "empty-scene";
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, reason),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason,
    };
  }

  // Use the same visible-node and axle checks as actor intake. Names alone provide hints.
  if (doc.getRoot().listNodes().filter(node => node.getMesh()).length > 2) {
    const inputInspection = await inspectGlbBufferAsync(inputBuf, options.signal ? { signal: options.signal } : {});
    const parsed = readGlbDocument(inputBuf);
    const existing = findGlbWheelNodes(parsed.doc, parsed.binary, inputInspection, true);
    if (existing.length > 0 && inputInspection.bounds) {
      const vehicleCenter = boxCenter(inputInspection.bounds);
      const wheels = existing.map(({ name, index, box }) => ({ name, nodeIndex: index, ...box }));
      return {
        status: "already-articulated",
        separated: false,
        bytes: inputBuf,
        wheelNodes: wheels.map(wheel => wheel.name),
        wheelNodeIndices: wheels.map(wheel => wheel.nodeIndex),
        wheelFit: buildWheelFitFromDetectedNodes({
          glbSha256: inputSha256, source: "glb-wheel-nodes", vehicleCenter, wheels,
        }),
        inputTriangles,
        outputTriangles: inputTriangles,
        texturesPreserved: true,
        maxSurfaceDeviation: 0,
        dracoCoverage: inputDracoCoverage,
        reason: "existing-independent-wheel-nodes",
      };
    }
  }

  const { refs, vehicleBox } = collectScenePrimitives(scene);
  const [W, H, L] = boxSize(vehicleBox);
  if (!Number.isFinite(W) || Math.min(W, H, L) <= 1e-4) {
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, "degenerate-bounds"),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason: "degenerate-bounds",
    };
  }

  const weldEps = options.weldTolerance ?? Math.max(1e-5, Math.min(W, H, L) * 1e-4);
  const components = buildConnectedComponents(refs, weldEps);
  const { clusters, reason } = findFourDiscreteWheelClusters(components, vehicleBox);
  if (!clusters) {
    const status: VehicleWheelSeparationStatus =
      reason === "welded-single-component" || reason === "no-discrete-wheel-components"
        ? "fused-unseparable"
        : "rejected-geometry";
    return {
      status,
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, reason ?? status),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      ...(reason ? { reason } : {}),
    };
  }

  // Map component ID -> wheel slot ("FL" | "FR" | "RL" | "RR").
  const compToSlot = new Map<number, "FL" | "FR" | "RL" | "RR">();
  for (const slot of ["FL", "FR", "RL", "RR"] as const) {
    for (const cid of clusters[slot].componentIds) compToSlot.set(cid, slot);
  }

  // Partition triangles per primitive into body vs each wheel slot.
  const perRefBodyTris = new Map<number, number[]>();
  const perSlotRefTris: Record<"FL" | "FR" | "RL" | "RR", Map<number, number[]>> = {
    FL: new Map(),
    FR: new Map(),
    RL: new Map(),
    RR: new Map(),
  };

  for (const comp of components) {
    const slot = compToSlot.get(comp.id);
    for (const { refId, triIndex } of comp.triangles) {
      if (slot) {
        const bucket = perSlotRefTris[slot];
        let arr = bucket.get(refId);
        if (!arr) {
          arr = [];
          bucket.set(refId, arr);
        }
        arr.push(triIndex);
      } else {
        let arr = perRefBodyTris.get(refId);
        if (!arr) {
          arr = [];
          perRefBodyTris.set(refId, arr);
        }
        arr.push(triIndex);
      }
    }
  }

  // Identify which source primitives were touched by any wheel slot.
  const touchedRefIds = new Set<number>();
  for (const slot of ["FL", "FR", "RL", "RR"] as const) {
    for (const refId of perSlotRefTris[slot].keys()) touchedRefIds.add(refId);
  }

  // Rebuild touched meshes with only remaining body triangles (preserving untouched meshes/nodes 100%).
  const refsByNode = new Map<GltfNode, SourcePrimitiveRef[]>();
  for (const ref of refs) {
    let arr = refsByNode.get(ref.node);
    if (!arr) {
      arr = [];
      refsByNode.set(ref.node, arr);
    }
    arr.push(ref);
  }

  for (const [node, nodeRefs] of refsByNode) {
    if (!nodeRefs.some((r) => touchedRefIds.has(r.refId))) continue;
    const origMesh = node.getMesh();
    if (!origMesh) continue;
    const newMesh = origMesh.clone();
    for (const ref of nodeRefs) {
      if (!touchedRefIds.has(ref.refId)) continue;
      newMesh.removePrimitive(ref.primitive);
      const bodyTris = perRefBodyTris.get(ref.refId);
      if (bodyTris?.length) {
        newMesh.addPrimitive(buildCompactPrimitiveFromTriangles({
          doc,
          sourceRef: ref,
          triIndices: bodyTris,
        }));
      }
    }
    if (newMesh.listPrimitives().length > 0) {
      node.setMesh(newMesh);
    } else {
      node.setMesh(null);
      if (node.listChildren().length === 0) node.dispose();
    }
  }

  // Create the 4 independent wheel nodes centered at their own local rotation pivots.
  const wheelNodeNames: string[] = [];
  const createdWheelNodes: Array<{ slot: "FL" | "FR" | "RL" | "RR"; node: GltfNode; cluster: WheelClusterCandidate }> = [];
  for (const slot of ["FL", "FR", "RL", "RR"] as const) {
    const cluster = clusters[slot];
    const nodeName = `Wheel_${slot}`;
    const wheelMesh = doc.createMesh(nodeName);
    const refMap = perSlotRefTris[slot];
    for (const [refId, tris] of refMap) {
      const sourceRef = refs[refId]!;
      const wheelPrim = buildCompactPrimitiveFromTriangles({
        doc,
        sourceRef,
        triIndices: tris,
        transformToWheelPivot: cluster.center,
      });
      wheelMesh.addPrimitive(wheelPrim);
    }
    const wheelNode = doc
      .createNode(nodeName)
      .setMesh(wheelMesh)
      .setTranslation([cluster.center[0], cluster.center[1], cluster.center[2]])
      .setRotation([0, 0, 0, 1])
      .setScale([1, 1, 1]);
    scene.addChild(wheelNode);
    wheelNodeNames.push(nodeName);
    createdWheelNodes.push({ slot, node: wheelNode, cluster });
  }

  // Clean up orphaned accessors/meshes while keeping all materials and solid textures intact.
  let bridgedWheelSlots: readonly ("FL" | "FR" | "RL" | "RR")[] = [];
  let addedBridgeTriangles = 0;
  if (options.bridgeDisconnectedAxles) {
    const wheelSpecs: WheelAxleSpec[] = createdWheelNodes.map(({ slot, cluster }) => ({
      slot,
      center: cluster.center,
      radius: cluster.radius,
      width: cluster.width,
    }));
    const bridgeResult = attachStationaryAxleBridgesToDocument(doc, { wheels: wheelSpecs });
    if (bridgeResult.attached) {
      bridgedWheelSlots = bridgeResult.bridgedSlots;
      addedBridgeTriangles = bridgeResult.addedTriangles;
    }
  }

  for (const name of [...MESHOPT_EXTENSIONS, DRACO_EXTENSION]) doc.disposeExtension(name);
  await doc.transform(
    prune({
      keepAttributes: true,
      keepSolidTextures: true,
      keepLeaves: true,
      propertyTypes: [PropertyType.ACCESSOR, PropertyType.BUFFER, PropertyType.MESH],
    }),
  );
  if (doc.getRoot().listBuffers().length > 1) await doc.transform(unpartition());

  const effectiveDracoEncoder =
    options._dracoEncoderOverride !== undefined ? options._dracoEncoderOverride : dracoEncoder;
  let outBytesUint8: Uint8Array | undefined;
  if (wantDraco && inputTriangles > 0) {
    if (typeof effectiveDracoEncoder === "object" && effectiveDracoEncoder) {
      const scope = scopeDracoEncoder(effectiveDracoEncoder);
      io.registerDependencies({ "draco3d.encoder": scope.binding });
      try {
        await doc.transform(draco({ quantizePosition: 16, quantizeNormal: 12, quantizeTexcoord: 16, quantizeGeneric: 16 }));
        options.signal?.throwIfAborted();
        outBytesUint8 = await io.writeBinary(doc);
      } finally {
        scope.release();
      }
    } else if (options.requireDraco || inputHasDraco) {
      throw new Error("Draco WASM encoder is unavailable; cannot recompress separated vehicle wheels");
    }
  }
  if (!outBytesUint8) {
    doc.disposeExtension(DRACO_EXTENSION);
    outBytesUint8 = await io.writeBinary(doc);
  }
  const outBuf = Buffer.from(outBytesUint8.buffer, outBytesUint8.byteOffset, outBytesUint8.byteLength);

  // End-to-end fidelity check: triangle count, texture hashes, world bounds deviation, Draco coverage.
  const outReport = await inspectGlbBufferAsync(outBuf, options.signal ? { signal: options.signal } : {});
  const outTextures = inspectGlbTextureAudit(outBuf);
  const outDraco = inspectGlbDracoCoverage(outBuf);
  const texturesMatch = texturesIdentical(inputTextures, outTextures);

  let maxSurfaceDeviation = 0;
  if (outReport.bounds) {
    for (const axis of [0, 1, 2] as const) {
      maxSurfaceDeviation = Math.max(
        maxSurfaceDeviation,
        Math.abs(outReport.bounds.min[axis]! - vehicleBox.min[axis]!),
        Math.abs(outReport.bounds.max[axis]! - vehicleBox.max[axis]!),
      );
    }
  }
  const maxAllowedDeviation = Math.max(0.004, Math.max(W, H, L) * 0.005);

  const expectedTriangles = inputTriangles + addedBridgeTriangles;
  const fidelityOk =
    outReport.valid &&
    outReport.selfContained &&
    outReport.geometryVerified === true &&
    outReport.triangleCount === expectedTriangles &&
    texturesMatch &&
    maxSurfaceDeviation <= maxAllowedDeviation &&
    (!(options.requireDraco || (wantDraco && inputDracoCoverage.fullCoverage)) || outDraco.fullCoverage);

  if (!fidelityOk) {
    const failReason = !texturesMatch
      ? "texture-hash-mismatch"
      : outReport.triangleCount !== expectedTriangles
        ? "triangle-count-mismatch"
        : maxSurfaceDeviation > maxAllowedDeviation
          ? "surface-deviation-exceeded"
          : "draco-or-verification-failed";
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, failReason),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: round4(maxSurfaceDeviation),
      dracoCoverage: inputDracoCoverage,
      reason: failReason,
    };
  }

  // NodeIO serializes nodes in document order. Names may also exist on unrelated source nodes.
  const jsonLen = outBuf.readUInt32LE(12);
  const outJson = JSON.parse(outBuf.subarray(20, 20 + jsonLen).toString("utf8")) as {
    nodes?: Array<{ name?: string }>;
  };
  const outNodes = outJson.nodes ?? [];
  const wheelNodeIndices: number[] = [];
  const fitNodes: Array<{
    name: string;
    nodeIndex: number;
    min: readonly [number, number, number];
    max: readonly [number, number, number];
    confidence: number;
  }> = [];

  const finalNodes = doc.getRoot().listNodes();
  for (const { slot, node, cluster } of createdWheelNodes) {
    const name = `Wheel_${slot}`;
    const idx = finalNodes.indexOf(node);
    if (idx < 0 || outNodes[idx]?.name !== name) {
      return {
        status: "rejected-geometry",
        separated: false,
        bytes: inputBuf,
        wheelNodes: [],
        wheelNodeIndices: [],
        wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, "missing-separated-wheel-node"),
        inputTriangles,
        outputTriangles: inputTriangles,
        texturesPreserved: true,
        maxSurfaceDeviation: round4(maxSurfaceDeviation),
        dracoCoverage: inputDracoCoverage,
        reason: "missing-separated-wheel-node",
      };
    }
    wheelNodeIndices.push(idx);
    fitNodes.push({
      name,
      nodeIndex: idx,
      min: cluster.box.min,
      max: cluster.box.max,
      confidence: cluster.confidence,
    });
  }

  const outSha256 = sha256Hex(outBuf);
  const wheelFit = buildWheelFitFromDetectedNodes({
    glbSha256: outSha256,
    source: "separated-wheel-nodes",
    vehicleCenter: boxCenter(vehicleBox),
    wheels: fitNodes,
  });

  return {
    status: "separated",
    separated: true,
    bytes: outBuf,
    wheelNodes: wheelNodeNames,
    wheelNodeIndices,
    wheelFit,
    inputTriangles,
    outputTriangles: outReport.triangleCount,
    texturesPreserved: texturesMatch,
    maxSurfaceDeviation: round4(maxSurfaceDeviation),
    dracoCoverage: outDraco,
    ...(addedBridgeTriangles > 0 ? { bridgedWheelSlots, addedBridgeTriangles } : {}),
  };
}

class StationaryAxleMeshBuilder {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly indices: number[] = [];

  get triangleCount(): number {
    return this.indices.length / 3;
  }

  addBox(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): void {
    const faces: ReadonlyArray<{ n: Vec3; v: readonly [Vec3, Vec3, Vec3, Vec3] }> = [
      { n: [1, 0, 0], v: [[maxX, minY, maxZ], [maxX, minY, minZ], [maxX, maxY, minZ], [maxX, maxY, maxZ]] },
      { n: [-1, 0, 0], v: [[minX, minY, minZ], [minX, minY, maxZ], [minX, maxY, maxZ], [minX, maxY, minZ]] },
      { n: [0, 1, 0], v: [[minX, maxY, maxZ], [maxX, maxY, maxZ], [maxX, maxY, minZ], [minX, maxY, minZ]] },
      { n: [0, -1, 0], v: [[minX, minY, minZ], [maxX, minY, minZ], [maxX, minY, maxZ], [minX, minY, maxZ]] },
      { n: [0, 0, 1], v: [[minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ]] },
      { n: [0, 0, -1], v: [[maxX, minY, minZ], [minX, minY, minZ], [minX, maxY, minZ], [maxX, maxY, minZ]] },
    ];
    for (const f of faces) {
      const base = this.positions.length / 3;
      for (const p of f.v) {
        this.positions.push(p[0], p[1], p[2]);
        this.normals.push(f.n[0], f.n[1], f.n[2]);
      }
      this.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }

  addCylinder(a: Vec3, b: Vec3, radius: number, segs = 10): void {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const dz = b[2] - a[2];
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-6 || radius <= 1e-6) return;
    const ax = dx / len;
    const ay = dy / len;
    const az = dz / len;
    const ref: Vec3 = Math.abs(ay) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let ux = ay * ref[2] - az * ref[1];
    let uy = az * ref[0] - ax * ref[2];
    let uz = ax * ref[1] - ay * ref[0];
    const uLen = Math.hypot(ux, uy, uz) || 1;
    ux /= uLen;
    uy /= uLen;
    uz /= uLen;
    const vx = ay * uz - az * uy;
    const vy = az * ux - ax * uz;
    const vz = ax * uy - ay * ux;

    const sideBase = this.positions.length / 3;
    for (let i = 0; i < segs; i++) {
      const theta = (i / segs) * Math.PI * 2;
      const c = Math.cos(theta);
      const s = Math.sin(theta);
      const rx = ux * c + vx * s;
      const ry = uy * c + vy * s;
      const rz = uz * c + vz * s;
      this.positions.push(a[0] + rx * radius, a[1] + ry * radius, a[2] + rz * radius);
      this.normals.push(rx, ry, rz);
      this.positions.push(b[0] + rx * radius, b[1] + ry * radius, b[2] + rz * radius);
      this.normals.push(rx, ry, rz);
    }
    for (let i = 0; i < segs; i++) {
      const i0 = sideBase + i * 2;
      const i1 = sideBase + ((i + 1) % segs) * 2;
      this.indices.push(i0, i1, i1 + 1, i0, i1 + 1, i0 + 1);
    }

    // End caps so cylinders are solid watertight meshes
    const addCap = (center: Vec3, nx: number, ny: number, nz: number, flip: boolean) => {
      const cBase = this.positions.length / 3;
      this.positions.push(center[0], center[1], center[2]);
      this.normals.push(nx, ny, nz);
      for (let i = 0; i < segs; i++) {
        const theta = (i / segs) * Math.PI * 2;
        const c = Math.cos(theta);
        const s = Math.sin(theta);
        const rx = ux * c + vx * s;
        const ry = uy * c + vy * s;
        const rz = uz * c + vz * s;
        this.positions.push(center[0] + rx * radius, center[1] + ry * radius, center[2] + rz * radius);
        this.normals.push(nx, ny, nz);
      }
      for (let i = 0; i < segs; i++) {
        const cur = cBase + 1 + i;
        const nxt = cBase + 1 + ((i + 1) % segs);
        if (flip) this.indices.push(cBase, nxt, cur);
        else this.indices.push(cBase, cur, nxt);
      }
    };
    addCap(a, -ax, -ay, -az, true);
    addCap(b, ax, ay, az, false);
  }
}

/**
 * Inspects whether each separated wheel has stationary chassis/axle geometry reaching its
 * inner hub face, or whether there is an exposed air gap that makes the wheel appear floating.
 */
export function inspectVehicleWheelAxleConnectivity(
  doc: Document,
  wheels: readonly WheelAxleSpec[],
): VehicleAxleConnectivityReport {
  const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];
  const chassisPoints: number[] = [];
  if (scene) {
    const elem: Vec3 = [0, 0, 0];
    const visit = (node: GltfNode, underWheel: boolean) => {
      const isWheel = underWheel || isWheelNodeName(node.getName());
      if (!isWheel) {
        const mesh = node.getMesh();
        if (mesh) {
          const wm = node.getWorldMatrix();
          for (const prim of mesh.listPrimitives()) {
            const pos = prim.getAttribute("POSITION");
            if (!pos) continue;
            for (let i = 0; i < pos.getCount(); i++) {
              pos.getElement(i, elem);
              chassisPoints.push(
                transformGltfCoordinate(wm, elem[0], elem[1], elem[2], 0),
                transformGltfCoordinate(wm, elem[0], elem[1], elem[2], 1),
                transformGltfCoordinate(wm, elem[0], elem[1], elem[2], 2),
              );
            }
          }
        }
      }
      for (const child of node.listChildren()) visit(child, isWheel);
    };
    for (const rootChild of scene.listChildren()) visit(rootChild, false);
  }

  const entries: WheelAxleConnectivityEntry[] = [];
  const floatingSlots: ("FL" | "FR" | "RL" | "RR")[] = [];

  for (const w of wheels) {
    const side: "left" | "right" = w.slot === "FL" || w.slot === "RL" ? "left" : "right";
    const axle: "front" | "rear" = w.slot === "FL" || w.slot === "FR" ? "front" : "rear";
    const sign = side === "left" ? -1 : 1;
    const hubCenterX = w.center[0];
    const innerFaceX = hubCenterX - sign * (w.width * 0.5);
    const bandY = Math.max(0.06, w.radius * 0.65);
    const bandZ = Math.max(0.06, w.radius * 0.55);

    let nearestChassisX: number | null = null;
    for (let i = 0; i < chassisPoints.length; i += 3) {
      const x = chassisPoints[i]!;
      const y = chassisPoints[i + 1]!;
      const z = chassisPoints[i + 2]!;
      if (Math.abs(y - w.center[1]) > bandY || Math.abs(z - w.center[2]) > bandZ) continue;
      if (side === "left") {
        if (nearestChassisX === null || x < nearestChassisX) nearestChassisX = x;
      } else {
        if (nearestChassisX === null || x > nearestChassisX) nearestChassisX = x;
      }
    }

    const rawGap =
      nearestChassisX === null
        ? Math.abs(innerFaceX)
        : side === "left"
          ? Math.max(0, nearestChassisX - innerFaceX)
          : Math.max(0, innerFaceX - nearestChassisX);
    const gapThreshold = Math.max(0.02, w.width * 0.12);
    const floating = rawGap > gapThreshold;
    if (floating) floatingSlots.push(w.slot);

    entries.push({
      slot: w.slot,
      side,
      axle,
      hubCenterX: round4(hubCenterX),
      innerFaceX: round4(innerFaceX),
      nearestChassisX: nearestChassisX === null ? null : round4(nearestChassisX),
      gapMeters: round4(rawGap),
      floating,
    });
  }

  return {
    hasFloatingWheels: floatingSlots.length > 0,
    floatingSlots,
    wheels: entries,
  };
}

/**
 * Generates stationary mechanical bridge geometry (through-axles extending cleanly into each
 * wheel hub center, stationary brake hub drums + caliper housings, and optional suspension
 * struts) on the chassis so separated wheels never appear disconnected or floating.
 */
export function attachStationaryAxleBridgesToDocument(
  doc: Document,
  options: AttachStationaryAxleBridgesOptions,
): AttachStationaryAxleBridgesResult {
  const nodeName = options.nodeName ?? "Chassis_Axle_Bridges";
  const materialName = options.materialName ?? "Chassis_Axle_Bridge_Gunmetal";
  const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];
  if (!scene || options.wheels.length === 0) {
    return { attached: false, nodeName, materialName, addedTriangles: 0, bridgedSlots: [] };
  }

  const connectivity = inspectVehicleWheelAxleConnectivity(doc, options.wheels);
  const bySlot = new Map<WheelAxleSpec["slot"], WheelAxleSpec>(options.wheels.map((w) => [w.slot, w]));
  const floatingSet = new Set(connectivity.floatingSlots);
  const includeStruts = options.includeSuspensionStruts ?? true;

  const axlePairs: ReadonlyArray<{
    axle: "front" | "rear";
    left: "FL" | "RL";
    right: "FR" | "RR";
  }> = [
    { axle: "front", left: "FL", right: "FR" },
    { axle: "rear", left: "RL", right: "RR" },
  ];

  const builder = new StationaryAxleMeshBuilder();
  const bridgedSlots: ("FL" | "FR" | "RL" | "RR")[] = [];

  for (const pair of axlePairs) {
    const wl = bySlot.get(pair.left);
    const wr = bySlot.get(pair.right);
    if (!wl || !wr) continue;
    const needBridge =
      options.forceAllAxles === true || floatingSet.has(pair.left) || floatingSet.has(pair.right);
    if (!needBridge) continue;

    const avgY = 0.5 * (wl.center[1] + wr.center[1]);
    const avgZ = 0.5 * (wl.center[2] + wr.center[2]);
    const avgR = 0.5 * (wl.radius + wr.radius);
    const axleRadius = Math.max(0.02, Math.min(avgR * 0.16, 0.06));
    const strutRadius = Math.max(0.014, axleRadius * 0.55);

    // Solid through-axle penetrating cleanly into both left and right wheel hub centers.
    builder.addCylinder([wl.center[0], avgY, avgZ], [wr.center[0], avgY, avgZ], axleRadius, 10);

    for (const [slot, w, sign] of [
      [pair.left, wl, -1] as const,
      [pair.right, wr, 1] as const,
    ]) {
      bridgedSlots.push(slot);
      const innerX = w.center[0] - sign * (w.width * 0.5);
      const drumOuterX = innerX + sign * Math.min(w.width * 0.28, 0.06);
      const drumInnerX = innerX - sign * Math.min(w.width * 0.12, 0.025);
      const drumRadius = Math.max(0.06, Math.min(w.radius * 0.48, w.radius - 0.04));

      // Stationary brake rotor / hub drum seated inside the inner wheel pocket.
      builder.addCylinder(
        [Math.min(drumInnerX, drumOuterX), w.center[1], w.center[2]],
        [Math.max(drumInnerX, drumOuterX), w.center[1], w.center[2]],
        drumRadius,
        10,
      );

      // Stationary caliper + hub upright block clamping the brake drum.
      const calMinX = Math.min(drumInnerX, drumOuterX);
      const calMaxX = Math.max(drumInnerX, drumOuterX);
      const calZ = pair.axle === "rear" ? w.center[2] + drumRadius * 0.45 : w.center[2] + drumRadius * 0.35;
      builder.addBox(
        calMinX,
        w.center[1] + drumRadius * 0.05,
        calZ,
        calMaxX,
        w.center[1] + drumRadius * 0.85,
        calZ + Math.max(0.04, drumRadius * 0.55),
      );

      if (includeStruts) {
        const coreX = sign * Math.min(Math.abs(innerX) * 0.48, Math.abs(innerX) - 0.05);
        const zShift = pair.axle === "rear" ? -w.radius * 0.85 : w.radius * 0.75;
        // Upper wishbone + diagonal trailing arm linking chassis core to stationary hub upright.
        builder.addCylinder(
          [coreX, w.center[1] + w.radius * 0.45, w.center[2] + zShift * 0.35],
          [drumInnerX, w.center[1] + drumRadius * 0.55, w.center[2]],
          strutRadius,
          8,
        );
        builder.addCylinder(
          [coreX, Math.max(0.05, w.center[1] - w.radius * 0.32), w.center[2] + zShift],
          [drumInnerX, Math.max(0.05, w.center[1] - drumRadius * 0.48), w.center[2]],
          strutRadius,
          8,
        );
      }
    }
  }

  if (builder.triangleCount === 0) {
    return { attached: false, nodeName, materialName, addedTriangles: 0, bridgedSlots: [] };
  }

  const buffer = doc.getRoot().listBuffers()[0] ?? doc.createBuffer();
  const mat = doc
    .createMaterial(materialName)
    .setBaseColorFactor([0.17, 0.19, 0.22, 1.0])
    .setMetallicFactor(0.78)
    .setRoughnessFactor(0.42);
  const posAcc = doc.createAccessor(`${nodeName}_POS`).setType("VEC3").setArray(new Float32Array(builder.positions)).setBuffer(buffer);
  const normAcc = doc.createAccessor(`${nodeName}_NORM`).setType("VEC3").setArray(new Float32Array(builder.normals)).setBuffer(buffer);
  const idxArr = builder.positions.length / 3 <= 65_535 ? new Uint16Array(builder.indices) : new Uint32Array(builder.indices);
  const idxAcc = doc.createAccessor(`${nodeName}_IDX`).setType("SCALAR").setArray(idxArr).setBuffer(buffer);

  const prim = doc
    .createPrimitive()
    .setMode(4)
    .setMaterial(mat)
    .setAttribute("POSITION", posAcc)
    .setAttribute("NORMAL", normAcc)
    .setIndices(idxAcc);
  const mesh = doc.createMesh(nodeName).addPrimitive(prim);
  const node = doc.createNode(nodeName).setMesh(mesh);
  scene.addChild(node);

  return {
    attached: true,
    nodeName,
    materialName,
    addedTriangles: builder.triangleCount,
    bridgedSlots,
  };
}
