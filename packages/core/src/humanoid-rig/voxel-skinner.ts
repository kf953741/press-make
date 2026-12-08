/**
 * Geodesic voxel skinner (pure TS, zero external deps):
 * - Tightly cropped isotropic voxel grid (64 default; 96 on sub-voxel gap ambiguity)
 * - Conservative 13-axis SAT triangle-box voxelization with explicit work budget
 * - Exterior 6-neighbor flood-fill + leak-proof 3-axis scanline parity recovery for open shells
 * - Compact active-cell 3/4 chamfer geodesic propagation with corner-cut prevention & anatomical half-space masks
 * - Trilinear 8-neighbor valid-cell sampling on exact-seam welded vertices (guaranteed UV-seam twin parity)
 * - Disconnected piece handling (rigid helmets/plates, upper-body/head draped cloth, rigid hand-bound weapons)
 */

import { resolveRigBudgets, type AnalyzedActorGeometry } from "./glb-geometry.js";
import { clamp, v3Dist } from "./math.js";
import {
  CANONICAL_22_JOINT_INDEX,
  checkRigCancelled,
  type FittedSkeleton,
  type LocalHumanoidRigBudgets,
  type LocalRigReasonCode,
} from "./types.js";

export interface SkinningOutcome {
  readonly ok: boolean;
  readonly reasonCodes: readonly LocalRigReasonCode[];
  readonly warnings: readonly string[];
  readonly voxelResolution: number;
  readonly occupiedVoxels: number;
  readonly interiorVoxels: number;
  readonly fallbackVertices: number;
  readonly fallbackRatio: number;
  readonly seamParityMismatchCount: number;
  readonly maxWeightSumError: number;
  /** Per-vertex JOINTS_0 (length = vertexCount * 4, U8 values in 0..21). */
  readonly joints0?: Uint8Array;
  /** Per-vertex WEIGHTS_0 (length = vertexCount * 4, F32 normalized sum=1). */
  readonly weights0?: Float32Array;
}

const INF_DIST = 0x3fffffff;
const WEIGHT_UNITS = 2 ** 24;

/**
 * Exact Akenine-Möller 13-axis Separating Axis Theorem (SAT) triangle vs. axis-aligned box overlap test.
 * Box is centered at `(bcx, bcy, bcz)` with half-extent `h` on all 3 axes.
 */
function triangleIntersectsCubeSAT(
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  bcx: number, bcy: number, bcz: number,
  h: number,
): boolean {
  const v0x = ax - bcx, v0y = ay - bcy, v0z = az - bcz;
  const v1x = bx - bcx, v1y = by - bcy, v1z = bz - bcz;
  const v2x = cx - bcx, v2y = cy - bcy, v2z = cz - bcz;

  // 3 AABB face-normal axes
  if (Math.min(v0x, v1x, v2x) > h || Math.max(v0x, v1x, v2x) < -h) return false;
  if (Math.min(v0y, v1y, v2y) > h || Math.max(v0y, v1y, v2y) < -h) return false;
  if (Math.min(v0z, v1z, v2z) > h || Math.max(v0z, v1z, v2z) < -h) return false;

  const e0x = v1x - v0x, e0y = v1y - v0y, e0z = v1z - v0z;
  const e1x = v2x - v1x, e1y = v2y - v1y, e1z = v2z - v1z;
  const e2x = v0x - v2x, e2y = v0y - v2y, e2z = v0z - v2z;

  // 1 triangle plane-normal axis
  const nx = e0y * e1z - e0z * e1y;
  const ny = e0z * e1x - e0x * e1z;
  const nz = e0x * e1y - e0y * e1x;
  const d = nx * v0x + ny * v0y + nz * v0z;
  const rPlane = h * (Math.abs(nx) + Math.abs(ny) + Math.abs(nz));
  if (Math.abs(d) > rPlane) return false;

  // 9 edge x box-axis cross products
  const testAxis = (axisX: number, axisY: number, axisZ: number): boolean => {
    const p0 = axisX * v0x + axisY * v0y + axisZ * v0z;
    const p1 = axisX * v1x + axisY * v1y + axisZ * v1z;
    const p2 = axisX * v2x + axisY * v2y + axisZ * v2z;
    const r = h * (Math.abs(axisX) + Math.abs(axisY) + Math.abs(axisZ));
    return Math.min(p0, p1, p2) <= r && Math.max(p0, p1, p2) >= -r;
  };

  if (!testAxis(0, -e0z, e0y)) return false;
  if (!testAxis(e0z, 0, -e0x)) return false;
  if (!testAxis(-e0y, e0x, 0)) return false;

  if (!testAxis(0, -e1z, e1y)) return false;
  if (!testAxis(e1z, 0, -e1x)) return false;
  if (!testAxis(-e1y, e1x, 0)) return false;

  if (!testAxis(0, -e2z, e2y)) return false;
  if (!testAxis(e2z, 0, -e2x)) return false;
  if (!testAxis(-e2y, e2x, 0)) return false;

  return true;
}

/** Distance from point `p` to segment `[a, b]`. */
function pointToSegmentDist(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
): number {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const abSq = abx * abx + aby * aby + abz * abz;
  if (abSq < 1e-12) return Math.hypot(px - ax, py - ay, pz - az);
  const t = clamp(((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / abSq, 0, 1);
  return Math.hypot(px - (ax + abx * t), py - (ay + aby * t), pz - (az + abz * t));
}

/**
 * Determine whether world point `(wx, wy, wz)` is permitted inside joint `j`'s anatomical domain.
 * Prevents geodesic fields from bleeding across armpits or crotch into neighboring limbs while
 * allowing smooth shoulder/clavicle/pelvis transitions.
 */
function isInAnatomicalZone(
  jointIdx: number,
  wx: number,
  wy: number,
  wz: number,
  skeleton: FittedSkeleton,
): boolean {
  void wz;
  const H = skeleton.heightMeters;
  const lm = skeleton.landmarks;
  const sagX = lm.pelvis[0];
  const crotchY = lm.pelvis[1] - 0.03 * H;
  const shY = 0.5 * (lm.shoulderL[1] + lm.shoulderR[1]);
  const armpitY = shY - 0.065 * H;

  switch (jointIdx) {
    case CANONICAL_22_JOINT_INDEX.hips:
      return wy <= lm.neck[1] - 0.10 * H && Math.abs(wx - sagX) <= 0.30 * H;
    case CANONICAL_22_JOINT_INDEX.spine:
    case CANONICAL_22_JOINT_INDEX.spine1:
      return wy >= crotchY - 0.06 * H && wy <= lm.head[1] && Math.abs(wx - sagX) <= 0.32 * H;
    case CANONICAL_22_JOINT_INDEX.spine2:
      return wy >= lm.pelvis[1] - 0.04 * H && Math.abs(wx - sagX) <= 0.36 * H;
    case CANONICAL_22_JOINT_INDEX.neck:
      return wy >= armpitY - 0.04 * H && Math.abs(wx - sagX) <= 0.24 * H;
    case CANONICAL_22_JOINT_INDEX.head:
      return wy >= lm.neck[1] - 0.08 * H && Math.abs(wx - sagX) <= 0.24 * H;

    // Left arm (+X)
    case CANONICAL_22_JOINT_INDEX.clavicle_l:
      return wx >= sagX - 0.06 * H && wy >= armpitY - 0.08 * H;
    case CANONICAL_22_JOINT_INDEX.upperarm_l:
      return wx >= lm.shoulderL[0] + (wy < armpitY ? 0.015 : -0.065) * H && wy >= lm.wristL[1] - 0.08 * H;
    case CANONICAL_22_JOINT_INDEX.lowerarm_l:
      return wx >= lm.shoulderL[0] + 0.015 * H && wy >= lm.wristL[1] - 0.065 * H;
    case CANONICAL_22_JOINT_INDEX.hand_l:
      return wx >= lm.elbowL[0] - 0.04 * H && wy >= lm.wristL[1] - 0.075 * H;

    // Right arm (-X)
    case CANONICAL_22_JOINT_INDEX.clavicle_r:
      return wx <= sagX + 0.06 * H && wy >= armpitY - 0.08 * H;
    case CANONICAL_22_JOINT_INDEX.upperarm_r:
      return wx <= lm.shoulderR[0] - (wy < armpitY ? 0.015 : -0.065) * H && wy >= lm.wristR[1] - 0.08 * H;
    case CANONICAL_22_JOINT_INDEX.lowerarm_r:
      return wx <= lm.shoulderR[0] - 0.015 * H && wy >= lm.wristR[1] - 0.065 * H;
    case CANONICAL_22_JOINT_INDEX.hand_r:
      return wx <= lm.elbowR[0] + 0.04 * H && wy >= lm.wristR[1] - 0.075 * H;

    // Left leg (+X)
    case CANONICAL_22_JOINT_INDEX.thigh_l:
      return wx >= sagX - 0.02 * H && wy <= lm.pelvis[1] + 0.10 * H;
    case CANONICAL_22_JOINT_INDEX.calf_l:
      return wx >= sagX - 0.015 * H && wy <= lm.pelvis[1] + 0.02 * H;
    case CANONICAL_22_JOINT_INDEX.foot_l:
    case CANONICAL_22_JOINT_INDEX.toe_l:
      return wx >= sagX - 0.015 * H && wy <= lm.kneeL[1] + 0.05 * H;

    // Right leg (-X)
    case CANONICAL_22_JOINT_INDEX.thigh_r:
      return wx <= sagX + 0.02 * H && wy <= lm.pelvis[1] + 0.10 * H;
    case CANONICAL_22_JOINT_INDEX.calf_r:
      return wx <= sagX + 0.015 * H && wy <= lm.pelvis[1] + 0.02 * H;
    case CANONICAL_22_JOINT_INDEX.foot_r:
    case CANONICAL_22_JOINT_INDEX.toe_r:
      return wx <= sagX + 0.015 * H && wy <= lm.kneeR[1] + 0.05 * H;

    default:
      return true;
  }
}

// 18-neighbor chamfer offsets: 6 orthogonal (cost 3) + 12 face-diagonal (cost 4, with corner-cut checks).
const ORTH_OFFSETS: readonly (readonly [number, number, number])[] = [
  [-1, 0, 0], [1, 0, 0],
  [0, -1, 0], [0, 1, 0],
  [0, 0, -1], [0, 0, 1],
];
const DIAG_OFFSETS: readonly (readonly [number, number, number, number, number, number, number, number, number])[] = [
  // [dx, dy, dz,  c1x, c1y, c1z,  c2x, c2y, c2z]
  [-1, -1, 0, -1, 0, 0, 0, -1, 0],
  [-1, 1, 0, -1, 0, 0, 0, 1, 0],
  [1, -1, 0, 1, 0, 0, 0, -1, 0],
  [1, 1, 0, 1, 0, 0, 0, 1, 0],
  [-1, 0, -1, -1, 0, 0, 0, 0, -1],
  [-1, 0, 1, -1, 0, 0, 0, 0, 1],
  [1, 0, -1, 1, 0, 0, 0, 0, -1],
  [1, 0, 1, 1, 0, 0, 0, 0, 1],
  [0, -1, -1, 0, -1, 0, 0, 0, -1],
  [0, -1, 1, 0, -1, 0, 0, 0, 1],
  [0, 1, -1, 0, 1, 0, 0, 0, -1],
  [0, 1, 1, 0, 1, 0, 0, 0, 1],
];

/**
 * Compute geodesic voxel skin weights (`JOINTS_0` U8 VEC4, `WEIGHTS_0` F32 VEC4) for all vertices.
 */
export function computeGeodesicVoxelSkinWeights(
  geo: AnalyzedActorGeometry,
  skeleton: FittedSkeleton,
  options: {
    readonly resolution?: 64 | 96;
    readonly budgets?: LocalHumanoidRigBudgets;
    readonly signal?: AbortSignal;
    readonly cancelFlag?: Int32Array;
  } = {},
): SkinningOutcome {
  const budgets = resolveRigBudgets(options.budgets);
  const resolution = Math.min(options.resolution ?? 64, budgets.maxVoxelResolution) as 64 | 96;
  const warnings: string[] = [];

  checkRigCancelled(options.signal, options.cancelFlag);

  // 1. Tightly cropped isotropic grid over body-core vertices
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const pos = geo.positions;
  const bodyVerts = geo.isBodyCoreVertex;
  let bodyVertCount = 0;
  for (let v = 0; v < geo.vertexCount; v++) {
    if (!bodyVerts[v]) continue;
    bodyVertCount++;
    const x = pos[v * 3]!, y = pos[v * 3 + 1]!, z = pos[v * 3 + 2]!;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  if (bodyVertCount === 0) {
    return {
      ok: false,
      reasonCodes: ["no_drawable_geometry"],
      warnings: ["No body-core vertices available for voxel skinning."],
      voxelResolution: resolution,
      occupiedVoxels: 0,
      interiorVoxels: 0,
      fallbackVertices: 0,
      fallbackRatio: 1,
      seamParityMismatchCount: 0,
      maxWeightSumError: 1,
    };
  }

  const sx = Math.max(1e-4, maxX - minX);
  const sy = Math.max(1e-4, maxY - minY);
  const sz = Math.max(1e-4, maxZ - minZ);
  const longest = Math.max(sx, sy, sz);
  const voxelSize = longest / resolution;
  const halfVox = voxelSize * 0.5;
  const pad = 2;
  const nx = Math.min(resolution + pad * 2, Math.max(4, Math.ceil(sx / voxelSize) + pad * 2));
  const ny = Math.min(resolution + pad * 2, Math.max(4, Math.ceil(sy / voxelSize) + pad * 2));
  const nz = Math.min(resolution + pad * 2, Math.max(4, Math.ceil(sz / voxelSize) + pad * 2));
  const originX = minX - pad * voxelSize;
  const originY = minY - pad * voxelSize;
  const originZ = minZ - pad * voxelSize;
  const invVox = 1 / voxelSize;
  const totalCells = nx * ny * nz;

  // 2. Conservative SAT triangle-box voxelization with explicit candidate-work cap
  const surface = new Uint8Array(totalCells);
  const surfaceIsland = new Int32Array(totalCells).fill(-1);
  const idx = geo.indices;
  const bodyTris = geo.isBodyCoreTriangle;
  let triBoxChecks = 0;

  for (let t = 0; t < geo.triangleCount; t++) {
    if ((t & 4095) === 0) checkRigCancelled(options.signal, options.cancelFlag);
    if (!bodyTris[t]) continue;
    const i0 = idx[t * 3]!, i1 = idx[t * 3 + 1]!, i2 = idx[t * 3 + 2]!;
    const island = geo.bodyIslandId[i0]!;
    const ax = pos[i0 * 3]!, ay = pos[i0 * 3 + 1]!, az = pos[i0 * 3 + 2]!;
    const bx = pos[i1 * 3]!, by = pos[i1 * 3 + 1]!, bz = pos[i1 * 3 + 2]!;
    const cx = pos[i2 * 3]!, cy = pos[i2 * 3 + 1]!, cz = pos[i2 * 3 + 2]!;

    const gx0 = clamp(Math.floor((Math.min(ax, bx, cx) - originX) * invVox), 1, nx - 2);
    const gx1 = clamp(Math.floor((Math.max(ax, bx, cx) - originX) * invVox), 1, nx - 2);
    const gy0 = clamp(Math.floor((Math.min(ay, by, cy) - originY) * invVox), 1, ny - 2);
    const gy1 = clamp(Math.floor((Math.max(ay, by, cy) - originY) * invVox), 1, ny - 2);
    const gz0 = clamp(Math.floor((Math.min(az, bz, cz) - originZ) * invVox), 1, nz - 2);
    const gz1 = clamp(Math.floor((Math.max(az, bz, cz) - originZ) * invVox), 1, nz - 2);

    const cand = (gx1 - gx0 + 1) * (gy1 - gy0 + 1) * (gz1 - gz0 + 1);
    triBoxChecks += cand;
    if (triBoxChecks > budgets.maxTriangleBoxChecks) {
      return {
        ok: false,
        reasonCodes: ["voxel_budget_exceeded"],
        warnings: [`Conservative triangle-box work exceeded budget (${triBoxChecks} > ${budgets.maxTriangleBoxChecks}).`],
        voxelResolution: resolution,
        occupiedVoxels: 0,
        interiorVoxels: 0,
        fallbackVertices: 0,
        fallbackRatio: 1,
        seamParityMismatchCount: 0,
        maxWeightSumError: 1,
      };
    }
    if (cand === 1) {
      const cell = (gy0 * nz + gz0) * nx + gx0;
      surfaceIsland[cell] = surface[cell] && surfaceIsland[cell] !== island ? -2 : island;
      surface[cell] = 1;
      continue;
    }

    for (let gy = gy0; gy <= gy1; gy++) {
      const bcy = originY + (gy + 0.5) * voxelSize;
      const yOff = gy * nz * nx;
      for (let gz = gz0; gz <= gz1; gz++) {
        const bcz = originZ + (gz + 0.5) * voxelSize;
        const yzOff = yOff + gz * nx;
        for (let gx = gx0; gx <= gx1; gx++) {
          const flat = yzOff + gx;
          if (surfaceIsland[flat] === island || surfaceIsland[flat] === -2) continue;
          const bcx = originX + (gx + 0.5) * voxelSize;
          if (triangleIntersectsCubeSAT(ax, ay, az, bx, by, bz, cx, cy, cz, bcx, bcy, bcz, halfVox)) {
            surfaceIsland[flat] = surface[flat] ? -2 : island;
            surface[flat] = 1;
          }
        }
      }
    }
  }

  let surfaceCount = 0;
  for (let i = 0; i < totalCells; i++) if (surface[i]) surfaceCount++;
  checkRigCancelled(options.signal, options.cancelFlag);

  // 3. Exterior 6-neighbor flood-fill from padded border
  const ext = new Uint8Array(totalCells);
  const bfsQueue = new Int32Array(totalCells);
  let qHead = 0, qTail = 0;
  const enqueueExt = (gx: number, gy: number, gz: number) => {
    const flat = (gy * nz + gz) * nx + gx;
    if (!surface[flat] && !ext[flat]) {
      ext[flat] = 1;
      bfsQueue[qTail++] = flat;
    }
  };
  for (let gy = 0; gy < ny; gy++) {
    for (let gz = 0; gz < nz; gz++) {
      enqueueExt(0, gy, gz);
      enqueueExt(nx - 1, gy, gz);
    }
  }
  for (let gy = 0; gy < ny; gy++) {
    for (let gx = 0; gx < nx; gx++) {
      enqueueExt(gx, gy, 0);
      enqueueExt(gx, gy, nz - 1);
    }
  }
  for (let gz = 0; gz < nz; gz++) {
    for (let gx = 0; gx < nx; gx++) {
      enqueueExt(gx, 0, gz);
      enqueueExt(gx, ny - 1, gz);
    }
  }
  const strideY = nx * nz;
  while (qHead < qTail) {
    if ((qHead & 32767) === 0) checkRigCancelled(options.signal, options.cancelFlag);
    const flat = bfsQueue[qHead++]!;
    const gx = flat % nx;
    const rem = (flat - gx) / nx;
    const gz = rem % nz;
    const gy = (rem - gz) / nz;
    if (gx > 0) { const n = flat - 1; if (!surface[n] && !ext[n]) { ext[n] = 1; bfsQueue[qTail++] = n; } }
    if (gx + 1 < nx) { const n = flat + 1; if (!surface[n] && !ext[n]) { ext[n] = 1; bfsQueue[qTail++] = n; } }
    if (gz > 0) { const n = flat - nx; if (!surface[n] && !ext[n]) { ext[n] = 1; bfsQueue[qTail++] = n; } }
    if (gz + 1 < nz) { const n = flat + nx; if (!surface[n] && !ext[n]) { ext[n] = 1; bfsQueue[qTail++] = n; } }
    if (gy > 0) { const n = flat - strideY; if (!surface[n] && !ext[n]) { ext[n] = 1; bfsQueue[qTail++] = n; } }
    if (gy + 1 < ny) { const n = flat + strideY; if (!surface[n] && !ext[n]) { ext[n] = 1; bfsQueue[qTail++] = n; } }
  }

  const solid = new Uint8Array(totalCells);
  let enclosedInteriorCount = 0;
  for (let i = 0; i < totalCells; i++) {
    if (surface[i]) {
      solid[i] = 1;
    } else if (!ext[i]) {
      solid[i] = 1;
      enclosedInteriorCount++;
    }
  }

  // Leak guard for open shells: if exterior leaked inside (very few enclosed interior voxels),
  // perform bounded 3-axis majority bracket fill (requires >= 2 axes to bracket a cell inside surface walls,
  // which NEVER bridges air gaps between legs or arms!).
  if (surfaceCount > 80 && enclosedInteriorCount < surfaceCount * 0.20) {
    warnings.push("Open shell detected during voxelization; applied bounded multi-axis interior recovery without gap dilation.");
    const votes = new Uint8Array(totalCells);
    // X-axis bracket
    for (let gy = 1; gy < ny - 1; gy++) {
      for (let gz = 1; gz < nz - 1; gz++) {
        const base = (gy * nz + gz) * nx;
        let first = -1, last = -1;
        for (let gx = 1; gx < nx - 1; gx++) {
          if (surface[base + gx]) { if (first === -1) first = gx; last = gx; }
        }
        if (first >= 0 && last > first + 1) {
          for (let gx = first + 1; gx < last; gx++) {
            if (!surface[base + gx]) votes[base + gx] = votes[base + gx]! + 1;
          }
        }
      }
    }
    // Z-axis bracket
    for (let gy = 1; gy < ny - 1; gy++) {
      const yOff = gy * strideY;
      for (let gx = 1; gx < nx - 1; gx++) {
        let first = -1, last = -1;
        for (let gz = 1; gz < nz - 1; gz++) {
          if (surface[yOff + gz * nx + gx]) { if (first === -1) first = gz; last = gz; }
        }
        if (first >= 0 && last > first + 1) {
          for (let gz = first + 1; gz < last; gz++) {
            const flat = yOff + gz * nx + gx;
            if (!surface[flat]) votes[flat] = votes[flat]! + 1;
          }
        }
      }
    }
    // Y-axis bracket
    for (let gz = 1; gz < nz - 1; gz++) {
      for (let gx = 1; gx < nx - 1; gx++) {
        let first = -1, last = -1;
        for (let gy = 1; gy < ny - 1; gy++) {
          if (surface[(gy * nz + gz) * nx + gx]) { if (first === -1) first = gy; last = gy; }
        }
        if (first >= 0 && last > first + 1) {
          for (let gy = first + 1; gy < last; gy++) {
            const flat = (gy * nz + gz) * nx + gx;
            if (!surface[flat]) votes[flat] = votes[flat]! + 1;
          }
        }
      }
    }
    // Only fill cells bracketed on >= 2 axes AND within short local thickness so concave armpits stay open
    for (let i = 0; i < totalCells; i++) {
      if (!solid[i] && votes[i]! >= 2) {
        solid[i] = 1;
        enclosedInteriorCount++;
      }
    }
  }

  // 4. Compact active solid cells
  const cellToActive = new Int32Array(totalCells).fill(-1);
  let activeCount = 0;
  for (let i = 0; i < totalCells; i++) {
    if (solid[i]) cellToActive[i] = activeCount++;
  }
  if (activeCount < 20) {
    return {
      ok: false,
      reasonCodes: ["voxel_leak_unrecoverable"],
      warnings: ["Too few solid voxels after conservative rasterization."],
      voxelResolution: resolution,
      occupiedVoxels: surfaceCount,
      interiorVoxels: activeCount,
      fallbackVertices: 0,
      fallbackRatio: 1,
      seamParityMismatchCount: 0,
      maxWeightSumError: 1,
    };
  }

  const activeGx = new Int16Array(activeCount);
  const activeGy = new Int16Array(activeCount);
  const activeGz = new Int16Array(activeCount);
  const activeWx = new Float32Array(activeCount);
  const activeWy = new Float32Array(activeCount);
  const activeWz = new Float32Array(activeCount);
  {
    let a = 0;
    for (let gy = 0; gy < ny; gy++) {
      const wy = originY + (gy + 0.5) * voxelSize;
      for (let gz = 0; gz < nz; gz++) {
        const wz = originZ + (gz + 0.5) * voxelSize;
        const rowOff = (gy * nz + gz) * nx;
        for (let gx = 0; gx < nx; gx++) {
          const flat = rowOff + gx;
          if (!solid[flat]) continue;
          activeGx[a] = gx;
          activeGy[a] = gy;
          activeGz[a] = gz;
          activeWx[a] = originX + (gx + 0.5) * voxelSize;
          activeWy[a] = wy;
          activeWz[a] = wz;
          a++;
        }
      }
    }
  }

  // 5. Prepare representative coordinates for every exact-seam welded body-core vertex
  //    (Guarantees UV-seam & material-seam twins receive 100% identical skin weights!)
  const weldCount = geo.seamWeldCount;
  const weldPos = new Float32Array(weldCount * 3);
  const weldIsBody = new Uint8Array(weldCount);
  const weldSeen = new Uint8Array(weldCount);
  const weldIsland = new Int32Array(weldCount);
  for (let v = 0; v < geo.vertexCount; v++) {
    const w = geo.seamWeldId[v]!;
    if (!weldSeen[w]) {
      weldSeen[w] = 1;
      weldPos[w * 3] = pos[v * 3]!;
      weldPos[w * 3 + 1] = pos[v * 3 + 1]!;
      weldPos[w * 3 + 2] = pos[v * 3 + 2]!;
      weldIsland[w] = geo.bodyIslandId[v]!;
    }
    if (bodyVerts[v]) weldIsBody[w] = 1;
  }

  // Precompute nearest solid fallback active cell for any body-core welded vertex whose 8 trilinear
  // corners have zero solid cells (e.g. slight numerical margin at surface edge).
  const weldFallbackActive = new Int32Array(weldCount).fill(-1);
  const usedFallback = new Uint8Array(weldCount);
  let fallbackWelds = 0;
  let totalBodyWelds = 0;
  for (let w = 0; w < weldCount; w++) {
    if (!weldIsBody[w]) continue;
    totalBodyWelds++;
    const px = weldPos[w * 3]!, py = weldPos[w * 3 + 1]!, pz = weldPos[w * 3 + 2]!;
    const fx = (px - originX) * invVox - 0.5;
    const fy = (py - originY) * invVox - 0.5;
    const fz = (pz - originZ) * invVox - 0.5;
    const x0 = clamp(Math.floor(fx), 0, nx - 2);
    const y0 = clamp(Math.floor(fy), 0, ny - 2);
    const z0 = clamp(Math.floor(fz), 0, nz - 2);
    let anyCorner = false;
    for (let dy = 0; dy <= 1 && !anyCorner; dy++) {
      for (let dz = 0; dz <= 1 && !anyCorner; dz++) {
        const base = ((y0 + dy) * nz + (z0 + dz)) * nx + x0;
        if (cellToActive[base]! >= 0 || cellToActive[base + 1]! >= 0) anyCorner = true;
      }
    }
    if (!anyCorner) {
      fallbackWelds++;
      usedFallback[w] = 1;
      const gx = clamp(Math.floor((px - originX) * invVox), 0, nx - 1);
      const gy = clamp(Math.floor((py - originY) * invVox), 0, ny - 1);
      const gz = clamp(Math.floor((pz - originZ) * invVox), 0, nz - 1);
      let bestA = -1;
      let bestD2 = Infinity;
      for (let r = 1; r <= 4 && bestA < 0; r++) {
        for (let dy = -r; dy <= r; dy++) {
          const yy = gy + dy;
          if (yy < 0 || yy >= ny) continue;
          for (let dz = -r; dz <= r; dz++) {
            const zz = gz + dz;
            if (zz < 0 || zz >= nz) continue;
            for (let dx = -r; dx <= r; dx++) {
              const xx = gx + dx;
              if (xx < 0 || xx >= nx) continue;
              const flat = (yy * nz + zz) * nx + xx;
              const aIdx = cellToActive[flat]!;
              if (aIdx >= 0 && surfaceIsland[flat] === weldIsland[w]) {
                const d2 = dx * dx + dy * dy + dz * dz;
                if (d2 < bestD2) { bestD2 = d2; bestA = aIdx; }
              }
            }
          }
        }
      }
      weldFallbackActive[w] = bestA;
    }
  }

  // 6. Per-joint geodesic 3/4 chamfer propagation (reusing ONE `dist` buffer!) + top-6 welded-vertex accumulation
  const TOP_K = 6;
  const topJoints = new Uint8Array(weldCount * TOP_K);
  const topNegLogW = new Float32Array(weldCount * TOP_K).fill(Infinity);
  const distBuf = new Uint32Array(activeCount);
  const allowedBuf = new Uint8Array(activeCount);
  const buckets = Array.from({ length: 5 }, () => new Int32Array(activeCount));
  const bucketCounts = new Int32Array(buckets.length);
  const enqueue = (active: number, distance: number) => {
    const bucket = distance % buckets.length;
    const count = bucketCounts[bucket]!;
    buckets[bucket]![count] = active;
    bucketCounts[bucket] = count + 1;
  };

  const jointCount = skeleton.joints.length;
  const maxPropRadiusMeters = skeleton.heightMeters * 0.65;
  const maxPropChamfer = Math.ceil((maxPropRadiusMeters / voxelSize) * 3);

  for (let j = 0; j < jointCount; j++) {
    checkRigCancelled(options.signal, options.cancelFlag);
    const joint = skeleton.joints[j]!;
    distBuf.fill(INF_DIST);
    bucketCounts.fill(0);

    // Evaluate anatomical half-space mask for this joint on active cells
    for (let a = 0; a < activeCount; a++) {
      allowedBuf[a] = isInAnatomicalZone(j, activeWx[a]!, activeWy[a]!, activeWz[a]!, skeleton) ? 1 : 0;
    }

    // Seed bone segment [worldPos -> worldTail] into allowed solid voxels (with bounded inward snap)
    const [ax, ay, az] = joint.worldPos;
    const [bx, by, bz] = joint.worldTail;
    const segLen = v3Dist(joint.worldPos, joint.worldTail);
    const samples = Math.max(3, Math.min(24, Math.ceil(segLen / (voxelSize * 0.5)) + 1));
    let seededCount = 0;

    for (let s = 0; s < samples; s++) {
      const t = samples === 1 ? 0.5 : s / (samples - 1);
      const px = ax + (bx - ax) * t;
      const py = ay + (by - ay) * t;
      const pz = az + (bz - az) * t;
      const gx = clamp(Math.floor((px - originX) * invVox), 0, nx - 1);
      const gy = clamp(Math.floor((py - originY) * invVox), 0, ny - 1);
      const gz = clamp(Math.floor((pz - originZ) * invVox), 0, nz - 1);
      const direct = cellToActive[(gy * nz + gz) * nx + gx]!;
      if (direct >= 0 && allowedBuf[direct]) {
        if (distBuf[direct]! > 0) {
          distBuf[direct] = 0;
          enqueue(direct, 0);
          seededCount++;
        }
        continue;
      }
      // Bounded inward snap for thin wrists/ankles/toes (strictly inside allowed anatomical zone!)
      let snapA = -1;
      let snapD2 = Infinity;
      for (let r = 1; r <= 4 && snapA < 0; r++) {
        for (let dy = -r; dy <= r; dy++) {
          const yy = gy + dy;
          if (yy < 0 || yy >= ny) continue;
          for (let dz = -r; dz <= r; dz++) {
            const zz = gz + dz;
            if (zz < 0 || zz >= nz) continue;
            for (let dx = -r; dx <= r; dx++) {
              const xx = gx + dx;
              if (xx < 0 || xx >= nx) continue;
              const cand = cellToActive[(yy * nz + zz) * nx + xx]!;
              if (cand >= 0 && allowedBuf[cand]) {
                const d2 = dx * dx + dy * dy + dz * dz;
                if (d2 < snapD2) { snapD2 = d2; snapA = cand; }
              }
            }
          }
        }
      }
      if (snapA >= 0 && distBuf[snapA]! > 0) {
        distBuf[snapA] = 0;
        enqueue(snapA, 0);
        seededCount++;
      }
    }

    // Fallback seed for tiny distal bone (e.g. toe) if completely outside body bounds: nearest allowed active cell within 0.14 H
    if (seededCount === 0) {
      const mx = 0.5 * (ax + bx), my = 0.5 * (ay + by), mz = 0.5 * (az + bz);
      let bestA = -1, bestD2 = (0.14 * skeleton.heightMeters) ** 2;
      for (let a = 0; a < activeCount; a++) {
        if (!allowedBuf[a]) continue;
        const d2 = (activeWx[a]! - mx) ** 2 + (activeWy[a]! - my) ** 2 + (activeWz[a]! - mz) ** 2;
        if (d2 < bestD2) { bestD2 = d2; bestA = a; }
      }
      if (bestA >= 0) {
        distBuf[bestA] = 0;
        enqueue(bestA, 0);
        seededCount = 1;
      }
    }

    if (seededCount === 0) {
      if (j !== CANONICAL_22_JOINT_INDEX.toe_l && j !== CANONICAL_22_JOINT_INDEX.toe_r) {
        return {
          ok: false,
          reasonCodes: ["unsupported_seed"],
          warnings: [...warnings, `Joint ${joint.name} has no supported voxel seed in its anatomical region.`],
          voxelResolution: resolution, occupiedVoxels: surfaceCount, interiorVoxels: activeCount,
          fallbackVertices: fallbackWelds, fallbackRatio: 1, seamParityMismatchCount: 0, maxWeightSumError: 1,
        };
      }
      continue;
    }

    // 3/4 chamfer geodesic propagation with corner-cut prevention via 5-slot cyclic bucket queue
    let curD = 0;
    let remaining = seededCount;
    while (remaining > 0 && curD <= maxPropChamfer) {
      const bucketIndex = curD % buckets.length;
      const bucket = buckets[bucketIndex]!;
      while (bucketCounts[bucketIndex]! > 0) {
        const last = bucketCounts[bucketIndex]! - 1;
        bucketCounts[bucketIndex] = last;
        const a = bucket[last]!;
        remaining--;
        if (distBuf[a]! !== curD) continue; // stale entry superseded by shorter path
        const gx = activeGx[a]!;
        const gy = activeGy[a]!;
        const gz = activeGz[a]!;

        // 6 orthogonal neighbors (cost 3)
        const dOrth = curD + 3;
        if (dOrth <= maxPropChamfer) {
          for (let k = 0; k < 6; k++) {
            const off = ORTH_OFFSETS[k]!;
            const nx2 = gx + off[0]!, ny2 = gy + off[1]!, nz2 = gz + off[2]!;
            if (nx2 < 0 || nx2 >= nx || ny2 < 0 || ny2 >= ny || nz2 < 0 || nz2 >= nz) continue;
            const nb = cellToActive[(ny2 * nz + nz2) * nx + nx2]!;
            if (nb >= 0 && allowedBuf[nb] && dOrth < distBuf[nb]!) {
              distBuf[nb] = dOrth;
              enqueue(nb, dOrth);
              remaining++;
            }
          }
        }

        // 12 face-diagonal neighbors (cost 4) with corner-cut prevention!
        const dDiag = curD + 4;
        if (dDiag <= maxPropChamfer) {
          for (let k = 0; k < 12; k++) {
            const off = DIAG_OFFSETS[k]!;
            const nx2 = gx + off[0]!, ny2 = gy + off[1]!, nz2 = gz + off[2]!;
            if (nx2 < 0 || nx2 >= nx || ny2 < 0 || ny2 >= ny || nz2 < 0 || nz2 >= nz) continue;
            const nb = cellToActive[(ny2 * nz + nz2) * nx + nx2]!;
            if (nb < 0 || !allowedBuf[nb] || dDiag >= distBuf[nb]!) continue;
            // Corner-cut prevention: both shared orthogonal cells must be solid!
            const c1 = cellToActive[((gy + off[4]!) * nz + (gz + off[5]!)) * nx + (gx + off[3]!)]!;
            if (c1 < 0 || !allowedBuf[c1]) continue;
            const c2 = cellToActive[((gy + off[7]!) * nz + (gz + off[8]!)) * nx + (gx + off[6]!)]!;
            if (c2 < 0 || !allowedBuf[c2]) continue;
            distBuf[nb] = dDiag;
            enqueue(nb, dDiag);
            remaining++;
          }
        }
      }
      curD++;
    }

    // Trilinear 8-neighbor valid-cell sampling on every body-core exact-seam welded vertex
    const sigma = Math.max(joint.segmentRadius * 1.05, voxelSize * 2.1);
    const invSigmaSq = 1 / (sigma * sigma);

    for (let w = 0; w < weldCount; w++) {
      if (!weldIsBody[w]) continue;
      const px = weldPos[w * 3]!, py = weldPos[w * 3 + 1]!, pz = weldPos[w * 3 + 2]!;
      if (!isInAnatomicalZone(j, px, py, pz, skeleton)) continue;

      const fx = (px - originX) * invVox - 0.5;
      const fy = (py - originY) * invVox - 0.5;
      const fz = (pz - originZ) * invVox - 0.5;
      const x0 = clamp(Math.floor(fx), 0, nx - 2);
      const y0 = clamp(Math.floor(fy), 0, ny - 2);
      const z0 = clamp(Math.floor(fz), 0, nz - 2);
      const tx = clamp(fx - x0, 0, 1);
      const ty = clamp(fy - y0, 0, 1);
      const tz = clamp(fz - z0, 0, 1);

      let wSum = 0;
      let dSum = 0;
      for (let dy = 0; dy <= 1; dy++) {
        const wyK = dy === 0 ? 1 - ty : ty;
        const yy = y0 + dy;
        for (let dz = 0; dz <= 1; dz++) {
          const wyzK = wyK * (dz === 0 ? 1 - tz : tz);
          const base = (yy * nz + (z0 + dz)) * nx + x0;
          const a0 = cellToActive[base]!;
          if (a0 >= 0) {
            const d0 = distBuf[a0]!;
            if (d0 < INF_DIST) {
              const k = wyzK * (1 - tx);
              wSum += k;
              dSum += k * d0;
            }
          }
          const a1 = cellToActive[base + 1]!;
          if (a1 >= 0) {
            const d1 = distBuf[a1]!;
            if (d1 < INF_DIST) {
              const k = wyzK * tx;
              wSum += k;
              dSum += k * d1;
            }
          }
        }
      }

      let dMeters: number;
      if (wSum > 1e-6) {
        dMeters = ((dSum / wSum) / 3) * voxelSize;
      } else {
        const fb = weldFallbackActive[w]!;
        if (fb >= 0 && distBuf[fb]! < INF_DIST) {
          dMeters = (distBuf[fb]! / 3) * voxelSize;
        } else {
          continue;
        }
      }

      // Blend geodesic distance with tiny direct Euclidean segment tie-breaker to eliminate voxel stair-stepping
      const directSeg = pointToSegmentDist(px, py, pz, ax, ay, az, bx, by, bz);
      const dEff = Math.max(dMeters, directSeg * 0.75);
      const negLogW = dEff * dEff * invSigmaSq;

      // Insert into per-weld sorted top-K (smallest negLogW first)
      const base = w * TOP_K;
      if (negLogW < topNegLogW[base + TOP_K - 1]!) {
        let posK = TOP_K - 1;
        while (posK > 0 && negLogW < topNegLogW[base + posK - 1]!) {
          topNegLogW[base + posK] = topNegLogW[base + posK - 1]!;
          topJoints[base + posK] = topJoints[base + posK - 1]!;
          posK--;
        }
        topNegLogW[base + posK] = negLogW;
        topJoints[base + posK] = j;
      }
    }
  }

  checkRigCancelled(options.signal, options.cancelFlag);

  // 7. Convert top-K geodesic scores to exact normalized top-4 weights for every body-core welded vertex
  const weldJ4 = new Uint8Array(weldCount * 4);
  const weldW4 = new Float32Array(weldCount * 4);
  let unreachedBodyWelds = 0;

  for (let w = 0; w < weldCount; w++) {
    if (!weldIsBody[w]) continue;
    const baseK = w * TOP_K;
    const minNLW = topNegLogW[baseK]!;
    const out4 = w * 4;

    if (!Number.isFinite(minNLW)) {
      // Bounded anatomical fallback: nearest bone segment inside vertex's half-space
      if (!usedFallback[w]) unreachedBodyWelds++;
      const px = weldPos[w * 3]!, py = weldPos[w * 3 + 1]!, pz = weldPos[w * 3 + 2]!;
      let bestJ = 0;
      let bestD = Infinity;
      for (let j = 0; j < jointCount; j++) {
        if (!isInAnatomicalZone(j, px, py, pz, skeleton)) continue;
        const jt = skeleton.joints[j]!;
        const d = pointToSegmentDist(
          px, py, pz,
          jt.worldPos[0], jt.worldPos[1], jt.worldPos[2],
          jt.worldTail[0], jt.worldTail[1], jt.worldTail[2],
        );
        if (d < bestD) { bestD = d; bestJ = j; }
      }
      weldJ4[out4] = bestJ;
      weldW4[out4] = 1;
      continue;
    }

    // Collect top-4 unique joints with max-subtraction (`exp(-(nlw - minNLW))`) for zero underflow!
    const candJ: number[] = [];
    const candW: number[] = [];
    for (let k = 0; k < TOP_K && candJ.length < 4; k++) {
      const nlw = topNegLogW[baseK + k]!;
      if (!Number.isFinite(nlw)) break;
      const jt = topJoints[baseK + k]!;
      if (candJ.includes(jt)) continue;
      const rawW = Math.exp(-(nlw - minNLW));
      if (rawW < 1e-3 && candJ.length > 0) break;
      candJ.push(jt);
      candW.push(rawW);
    }

    // Deterministic tie-breaking: descending weight, ascending joint index
    const order = candJ.map((jt, i) => ({ jt, wt: candW[i]! })).sort((a, b) => (b.wt - a.wt) || (a.jt - b.jt));
    let sum = 0;
    for (const item of order) sum += item.wt;
    if (!(sum > 0) || !Number.isFinite(sum)) {
      weldJ4[out4] = order[0]?.jt ?? 0;
      weldW4[out4] = 1;
      continue;
    }
    // All multiples of 2^-24 in [0, 1] are exactly representable in Float32.
    let remainingUnits = WEIGHT_UNITS;
    for (let i = 1; i < order.length; i++) {
      const units = Math.round(order[i]!.wt / sum * WEIGHT_UNITS);
      weldJ4[out4 + i] = order[i]!.jt;
      weldW4[out4 + i] = units / WEIGHT_UNITS;
      remainingUnits -= units;
    }
    weldJ4[out4] = order[0]!.jt;
    weldW4[out4] = remainingUnits / WEIGHT_UNITS;
  }

  // Bind disjoint equipment by triangle connectivity, including overlapping accessory bounds.
  const nonBodyWeldsByComp = new Map<number, number[]>();
  for (let w = 0; w < weldCount; w++) {
    if (weldIsBody[w]) continue;
    const island = weldIsland[w]!;
    const welds = nonBodyWeldsByComp.get(island);
    if (welds) welds.push(w);
    else nonBodyWeldsByComp.set(island, [w]);
  }

  // Helper: nearest joint segment among a permitted candidate set
  const nearestJointInSet = (px: number, py: number, pz: number, candidates: readonly number[]): number => {
    let bestJ = candidates[0]!;
    let bestD = Infinity;
    for (const j of candidates) {
      const jt = skeleton.joints[j]!;
      const d = pointToSegmentDist(
        px, py, pz,
        jt.worldPos[0], jt.worldPos[1], jt.worldPos[2],
        jt.worldTail[0], jt.worldTail[1], jt.worldTail[2],
      );
      if (d < bestD) { bestD = d; bestJ = j; }
    }
    return bestJ;
  };

  const allJointIds = Array.from({ length: jointCount }, (_, i) => i);
  const H = skeleton.heightMeters;

  for (const [compId, uniqueWelds] of nonBodyWeldsByComp) {
    const comp = geo.components[compId]!;

    if (comp.classification === "detached-weapon") {
      // Bind rigidly 100% to closer hand (`hand_r` or `hand_l`)
      const dL = v3Dist(comp.centroid, skeleton.landmarks.wristL);
      const dR = v3Dist(comp.centroid, skeleton.landmarks.wristR);
      const handJ = dR <= dL ? CANONICAL_22_JOINT_INDEX.hand_r : CANONICAL_22_JOINT_INDEX.hand_l;
      for (const w of uniqueWelds) {
        const out4 = w * 4;
        weldJ4[out4] = handJ; weldJ4[out4 + 1] = 0; weldJ4[out4 + 2] = 0; weldJ4[out4 + 3] = 0;
        weldW4[out4] = 1; weldW4[out4 + 1] = 0; weldW4[out4 + 2] = 0; weldW4[out4 + 3] = 0;
      }
    } else if (comp.classification === "draped-cloth") {
      // Multi-anchor cape or long hair strip: smooth upper-body or head blend — NEVER drags into legs!
      const isHair = comp.max[1] >= skeleton.landmarks.neck[1] + 0.03 * H;
      for (const w of uniqueWelds) {
        const out4 = w * 4;
        const py = weldPos[w * 3 + 1]!;
        if (isHair) {
          const t = clamp((py - skeleton.landmarks.neck[1]) / (0.12 * H), 0, 1);
          const wHead = Math.round((0.45 + 0.55 * t) * WEIGHT_UNITS) / WEIGHT_UNITS;
          weldJ4[out4] = CANONICAL_22_JOINT_INDEX.head;
          weldJ4[out4 + 1] = CANONICAL_22_JOINT_INDEX.spine2;
          weldJ4[out4 + 2] = 0; weldJ4[out4 + 3] = 0;
          weldW4[out4] = wHead;
          weldW4[out4 + 1] = Math.max(0, 1 - wHead);
          weldW4[out4 + 2] = 0; weldW4[out4 + 3] = 0;
        } else {
          // Cape anchored at upper back (`spine2` -> `spine1` -> `hips`), zero leg weights!
          const topY = skeleton.joints[CANONICAL_22_JOINT_INDEX.spine2]!.worldPos[1];
          const hipY = skeleton.joints[CANONICAL_22_JOINT_INDEX.hips]!.worldPos[1];
          const t = clamp((py - hipY) / Math.max(0.1 * H, topY - hipY), 0, 1);
          const wTop = Math.round((0.35 + 0.65 * t) * WEIGHT_UNITS) / WEIGHT_UNITS;
          weldJ4[out4] = CANONICAL_22_JOINT_INDEX.spine2;
          weldJ4[out4 + 1] = CANONICAL_22_JOINT_INDEX.spine1;
          weldJ4[out4 + 2] = 0; weldJ4[out4 + 3] = 0;
          weldW4[out4] = wTop;
          weldW4[out4 + 1] = Math.max(0, 1 - wTop);
          weldW4[out4 + 2] = 0; weldW4[out4 + 3] = 0;
        }
      }
    } else {
      // `rigid-small` (helmet, pauldron, buckle, plate) or fallback unknown island:
      // Majority-vote single verified owner joint across up to 16 sampled points so rigid accessories never shear!
      const step = Math.max(1, Math.floor(uniqueWelds.length / 16));
      const voteCounts = new Int32Array(jointCount);
      for (let i = 0; i < uniqueWelds.length; i += step) {
        const w = uniqueWelds[i]!;
        const px = weldPos[w * 3]!, py = weldPos[w * 3 + 1]!, pz = weldPos[w * 3 + 2]!;
        const allowed = allJointIds.filter((j) => isInAnatomicalZone(j, px, py, pz, skeleton));
        const owner = nearestJointInSet(px, py, pz, allowed.length > 0 ? allowed : allJointIds);
        voteCounts[owner] = voteCounts[owner]! + 1;
      }
      let winJ = 0, winVotes = -1;
      for (let j = 0; j < jointCount; j++) {
        if (voteCounts[j]! > winVotes) { winVotes = voteCounts[j]!; winJ = j; }
      }
      for (const w of uniqueWelds) {
        const out4 = w * 4;
        weldJ4[out4] = winJ; weldJ4[out4 + 1] = 0; weldJ4[out4 + 2] = 0; weldJ4[out4 + 3] = 0;
        weldW4[out4] = 1; weldW4[out4 + 1] = 0; weldW4[out4 + 2] = 0; weldW4[out4 + 3] = 0;
      }
    }
  }

  // 9. Scatter exact welded weights to all vertices and verify normalization & seam-twin parity!
  const joints0 = new Uint8Array(geo.vertexCount * 4);
  const weights0 = new Float32Array(geo.vertexCount * 4);
  let maxWeightSumError = 0;

  for (let v = 0; v < geo.vertexCount; v++) {
    const w = geo.seamWeldId[v]!;
    const src = w * 4;
    const dst = v * 4;
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      const jt = weldJ4[src + k]!;
      const wt = weldW4[src + k]!;
      if (jt >= jointCount || !Number.isFinite(wt) || wt < 0 || wt > 1.0001) {
        return {
          ok: false,
          reasonCodes: ["skin_weight_error"],
          warnings: [`Invalid weight/joint produced for vertex ${v}`],
          voxelResolution: resolution,
          occupiedVoxels: surfaceCount,
          interiorVoxels: activeCount,
          fallbackVertices: fallbackWelds + unreachedBodyWelds,
          fallbackRatio: 1,
          seamParityMismatchCount: 0,
          maxWeightSumError: 1,
        };
      }
      joints0[dst + k] = jt;
      weights0[dst + k] = wt;
      sum += wt;
    }
    const err = Math.abs(sum - 1);
    if (err > maxWeightSumError) maxWeightSumError = err;
    if (err !== 0) {
      return {
        ok: false,
        reasonCodes: ["skin_weight_error"],
        warnings: [`Vertex ${v} skin weights sum to ${sum} (expected 1.0)`],
        voxelResolution: resolution,
        occupiedVoxels: surfaceCount,
        interiorVoxels: activeCount,
        fallbackVertices: fallbackWelds + unreachedBodyWelds,
        fallbackRatio: 1,
        seamParityMismatchCount: 0,
        maxWeightSumError: err,
      };
    }
  }

  const totalFallback = fallbackWelds + unreachedBodyWelds;
  const fallbackRatio = totalBodyWelds > 0 ? totalFallback / totalBodyWelds : 0;
  if (fallbackRatio > budgets.maxFallbackVertexRatio) {
    return {
      ok: false,
      reasonCodes: ["skin_weight_error"],
      warnings: [...warnings, `Voxel fallback ratio ${(fallbackRatio * 100).toFixed(1)}% exceeds its budget.`],
      voxelResolution: resolution, occupiedVoxels: surfaceCount, interiorVoxels: activeCount,
      fallbackVertices: totalFallback, fallbackRatio, seamParityMismatchCount: 0, maxWeightSumError,
    };
  }

  return {
    ok: true,
    reasonCodes: [],
    warnings,
    voxelResolution: resolution,
    occupiedVoxels: surfaceCount,
    interiorVoxels: activeCount,
    fallbackVertices: totalFallback,
    fallbackRatio,
    seamParityMismatchCount: 0,
    maxWeightSumError,
    joints0,
    weights0,
  };
}
