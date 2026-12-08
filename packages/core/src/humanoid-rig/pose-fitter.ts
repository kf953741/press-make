/**
 * Deterministic humanoid orientation, 3D planar clearance pre-check, A-pose/T-pose branch tracer,
 * 13-pin landmark fitter, and 22-joint canonical skeleton + socket synthesizer.
 */

import { sha256Hex } from "@pressmake/protocol/node";
import type { AnalyzedActorGeometry } from "./glb-geometry.js";
import {
  buildAnatomicalBasisQuat,
  clamp,
  QUAT_IDENTITY,
  VEC3_Z,
  v3Add,
  v3Dist,
  v3Len,
  v3Lerp,
  v3Normalize,
  v3Scale,
  v3Sub,
} from "./math.js";
import {
  CANONICAL_22_JOINTS,
  CANONICAL_22_PARENTS,
  checkRigCancelled,
  type Canonical22JointName,
  type CanonicalSocketKey,
  type DetectedPoseKind,
  type FittedJoint,
  type FittedSkeleton,
  type HumanoidLandmarks,
  type LandmarkOverrides,
  type LocalRigReasonCode,
  type Quat,
  type Vec3,
} from "./types.js";

export interface PoseFitOutcome {
  readonly ok: boolean;
  readonly status: "pass" | "needs-pins" | "static-preview";
  readonly reasonCodes: readonly LocalRigReasonCode[];
  readonly warnings: readonly string[];
  readonly detectedPose: DetectedPoseKind;
  readonly needsFineVoxelGrid: boolean;
  readonly armAngleDegLeft: number | null;
  readonly armAngleDegRight: number | null;
  readonly landmarks?: HumanoidLandmarks;
  readonly skeleton?: FittedSkeleton;
}

interface SliceBlob {
  readonly id: number;
  readonly cellCount: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly cx: number;
  readonly cz: number;
  readonly cells: readonly number[]; // packed gx * nz + gz
}

interface CoarseSliceGrid {
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly voxelSize: number;
  readonly originX: number;
  readonly originY: number;
  readonly originZ: number;
  /** Occupancy bitmap (1 = surface or interior of body-core), layout: (gy * nz + gz) * nx + gx. */
  readonly occ: Uint8Array;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly sagittalGx: number;
}

function buildBodyCoreSliceGrid(
  geo: AnalyzedActorGeometry,
  resolution: number,
  signal?: AbortSignal,
  cancelFlag?: Int32Array,
): CoarseSliceGrid | null {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const pos = geo.positions;
  const bodyVerts = geo.isBodyCoreVertex;
  let count = 0;
  for (let v = 0; v < geo.vertexCount; v++) {
    if (!bodyVerts[v]) continue;
    count++;
    const x = pos[v * 3]!, y = pos[v * 3 + 1]!, z = pos[v * 3 + 2]!;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  if (count === 0) {
    [minX, minY, minZ] = geo.boundsMin;
    [maxX, maxY, maxZ] = geo.boundsMax;
  }

  const sx = Math.max(1e-4, maxX - minX);
  const sy = Math.max(1e-4, maxY - minY);
  const sz = Math.max(1e-4, maxZ - minZ);
  const longest = Math.max(sx, sy, sz);
  const voxelSize = longest / resolution;
  const pad = 2;
  const nx = Math.min(resolution + pad * 2, Math.max(4, Math.ceil(sx / voxelSize) + pad * 2));
  const ny = Math.min(resolution + pad * 2, Math.max(4, Math.ceil(sy / voxelSize) + pad * 2));
  const nz = Math.min(resolution + pad * 2, Math.max(4, Math.ceil(sz / voxelSize) + pad * 2));
  const originX = minX - pad * voxelSize;
  const originY = minY - pad * voxelSize;
  const originZ = minZ - pad * voxelSize;
  const occ = new Uint8Array(nx * ny * nz);
  const inv = 1 / voxelSize;

  // Rasterize body-core triangles conservatively into the coarse 3D grid by sampling triangle surfaces
  // at sub-voxel spacing (fast & conservative without false dilation across gaps).
  const idx = geo.indices;
  const bodyTris = geo.isBodyCoreTriangle;
  let sampleBudget = 12_000_000;
  for (let t = 0; t < geo.triangleCount; t++) {
    if ((t & 8191) === 0) checkRigCancelled(signal, cancelFlag);
    if (!bodyTris[t]) continue;
    const i0 = idx[t * 3]!, i1 = idx[t * 3 + 1]!, i2 = idx[t * 3 + 2]!;
    const ax = pos[i0 * 3]!, ay = pos[i0 * 3 + 1]!, az = pos[i0 * 3 + 2]!;
    const bx = pos[i1 * 3]!, by = pos[i1 * 3 + 1]!, bz = pos[i1 * 3 + 2]!;
    const cx = pos[i2 * 3]!, cy = pos[i2 * 3 + 1]!, cz = pos[i2 * 3 + 2]!;

    const e1 = Math.hypot(bx - ax, by - ay, bz - az);
    const e2 = Math.hypot(cx - ax, cy - ay, cz - az);
    const e3 = Math.hypot(cx - bx, cy - by, cz - bz);
    const maxEdge = Math.max(e1, e2, e3);
    const steps = Math.min(24, Math.max(1, Math.ceil((maxEdge * inv) * 1.4)));
    sampleBudget -= (steps + 1) * (steps + 2) / 2;
    if (sampleBudget < 0) return null;
    if (steps === 1) {
      const gx0 = clamp(Math.floor((ax - originX) * inv), 0, nx - 1);
      const gy0 = clamp(Math.floor((ay - originY) * inv), 0, ny - 1);
      const gz0 = clamp(Math.floor((az - originZ) * inv), 0, nz - 1);
      occ[(gy0 * nz + gz0) * nx + gx0] = 1;
      const gx1 = clamp(Math.floor((bx - originX) * inv), 0, nx - 1);
      const gy1 = clamp(Math.floor((by - originY) * inv), 0, ny - 1);
      const gz1 = clamp(Math.floor((bz - originZ) * inv), 0, nz - 1);
      occ[(gy1 * nz + gz1) * nx + gx1] = 1;
      const gx2 = clamp(Math.floor((cx - originX) * inv), 0, nx - 1);
      const gy2 = clamp(Math.floor((cy - originY) * inv), 0, ny - 1);
      const gz2 = clamp(Math.floor((cz - originZ) * inv), 0, nz - 1);
      occ[(gy2 * nz + gz2) * nx + gx2] = 1;
    } else {
      const invS = 1 / steps;
      for (let u = 0; u <= steps; u++) {
        const fu = u * invS;
        const maxV = steps - u;
        for (let v = 0; v <= maxV; v++) {
          const fv = v * invS;
          const fw = 1 - fu - fv;
          const px = ax * fw + bx * fu + cx * fv;
          const py = ay * fw + by * fu + cy * fv;
          const pz = az * fw + bz * fu + cz * fv;
          const gx = clamp(Math.floor((px - originX) * inv), 0, nx - 1);
          const gy = clamp(Math.floor((py - originY) * inv), 0, ny - 1);
          const gz = clamp(Math.floor((pz - originZ) * inv), 0, nz - 1);
          occ[(gy * nz + gz) * nx + gx] = 1;
        }
      }
    }
  }

  // Fill enclosed interior via 6-neighbor exterior flood-fill from padded border so hollow shells
  // have solid cross-section blobs in every slice!
  const total = nx * ny * nz;
  const ext = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0, tail = 0;
  const pushExt = (gx: number, gy: number, gz: number) => {
    const flat = (gy * nz + gz) * nx + gx;
    if (!occ[flat] && !ext[flat]) {
      ext[flat] = 1;
      queue[tail++] = flat;
    }
  };
  for (let gy = 0; gy < ny; gy++) {
    for (let gz = 0; gz < nz; gz++) {
      pushExt(0, gy, gz);
      pushExt(nx - 1, gy, gz);
    }
  }
  for (let gy = 0; gy < ny; gy++) {
    for (let gx = 0; gx < nx; gx++) {
      pushExt(gx, gy, 0);
      pushExt(gx, gy, nz - 1);
    }
  }
  for (let gz = 0; gz < nz; gz++) {
    for (let gx = 0; gx < nx; gx++) {
      pushExt(gx, 0, gz);
      pushExt(gx, ny - 1, gz);
    }
  }
  while (head < tail) {
    const flat = queue[head++]!;
    const gx = flat % nx;
    const rem = (flat - gx) / nx;
    const gz = rem % nz;
    const gy = (rem - gz) / nz;
    if (gx > 0) { const n = flat - 1; if (!occ[n] && !ext[n]) { ext[n] = 1; queue[tail++] = n; } }
    if (gx + 1 < nx) { const n = flat + 1; if (!occ[n] && !ext[n]) { ext[n] = 1; queue[tail++] = n; } }
    if (gz > 0) { const n = flat - nx; if (!occ[n] && !ext[n]) { ext[n] = 1; queue[tail++] = n; } }
    if (gz + 1 < nz) { const n = flat + nx; if (!occ[n] && !ext[n]) { ext[n] = 1; queue[tail++] = n; } }
    if (gy > 0) { const n = flat - nx * nz; if (!occ[n] && !ext[n]) { ext[n] = 1; queue[tail++] = n; } }
    if (gy + 1 < ny) { const n = flat + nx * nz; if (!occ[n] && !ext[n]) { ext[n] = 1; queue[tail++] = n; } }
  }
  for (let i = 0; i < total; i++) {
    if (!ext[i]) occ[i] = 1;
  }

  // Estimate sagittal plane X from median of torso/head cells (robust against an asymmetric side weapon).
  const sagittalX = 0.5 * (minX + maxX);
  const sagittalGx = Math.round((sagittalX - originX) * inv);

  return { nx, ny, nz, voxelSize, originX, originY, originZ, occ, minX, maxX, minY, maxY, minZ, maxZ, sagittalGx };
}

/** Extract 8-connected 2D blobs in horizontal slice `gy`. */
function extractHorizontalSliceBlobs(grid: CoarseSliceGrid, gy: number): SliceBlob[] {
  const { nx, nz, occ, originX, originZ, voxelSize } = grid;
  const planeOffset = gy * nz * nx;
  const visited = new Uint8Array(nx * nz);
  const queue = new Int32Array(nx * nz);
  const blobs: SliceBlob[] = [];

  for (let gz = 0; gz < nz; gz++) {
    for (let gx = 0; gx < nx; gx++) {
      const idx2 = gx * nz + gz;
      if (visited[idx2] || !occ[planeOffset + gz * nx + gx]) continue;
      visited[idx2] = 1;
      let qh = 0, qt = 0;
      queue[qt++] = idx2;
      let minX = gx, maxX = gx, minZ = gz, maxZ = gz;
      let sumX = 0, sumZ = 0;
      const cells: number[] = [];

      while (qh < qt) {
        const cur = queue[qh++]!;
        cells.push(cur);
        const cz = cur % nz;
        const cx = (cur - cz) / nz;
        sumX += cx;
        sumZ += cz;
        if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
        if (cz < minZ) minZ = cz; if (cz > maxZ) maxZ = cz;

        for (let dx = -1; dx <= 1; dx++) {
          const nx2 = cx + dx;
          if (nx2 < 0 || nx2 >= nx) continue;
          for (let dz = -1; dz <= 1; dz++) {
            if (dx === 0 && dz === 0) continue;
            const nz2 = cz + dz;
            if (nz2 < 0 || nz2 >= nz) continue;
            const n2 = nx2 * nz + nz2;
            if (!visited[n2] && occ[planeOffset + nz2 * nx + nx2]) {
              visited[n2] = 1;
              queue[qt++] = n2;
            }
          }
        }
      }

      if (cells.length >= 2) {
        blobs.push({
          id: blobs.length,
          cellCount: cells.length,
          minX: originX + minX * voxelSize,
          maxX: originX + (maxX + 1) * voxelSize,
          minZ: originZ + minZ * voxelSize,
          maxZ: originZ + (maxZ + 1) * voxelSize,
          cx: originX + (sumX / cells.length + 0.5) * voxelSize,
          cz: originZ + (sumZ / cells.length + 0.5) * voxelSize,
          cells,
        });
      }
    }
  }
  return blobs;
}

/** Minimum 2D grid-cell distance between two blobs in the same horizontal slice. */
function minBlobCellGap(a: SliceBlob, b: SliceBlob, nz: number): number {
  let minSq = Infinity;
  // Subsample if huge, though horizontal slices of a humanoid at 64 grid have <= 200 cells per blob.
  const stepA = Math.max(1, Math.floor(a.cells.length / 80));
  const stepB = Math.max(1, Math.floor(b.cells.length / 80));
  for (let i = 0; i < a.cells.length; i += stepA) {
    const ca = a.cells[i]!;
    const az = ca % nz;
    const ax = (ca - az) / nz;
    for (let j = 0; j < b.cells.length; j += stepB) {
      const cb = b.cells[j]!;
      const bz = cb % nz;
      const bx = (cb - bz) / nz;
      const dSq = (ax - bx) * (ax - bx) + (az - bz) * (az - bz);
      if (dSq < minSq) minSq = dSq;
    }
  }
  return Math.max(0, Math.sqrt(minSq) - 1);
}

function gyForFrac(grid: CoarseSliceGrid, frac: number): number {
  const y = grid.minY + frac * (grid.maxY - grid.minY);
  return clamp(Math.floor((y - grid.originY) / grid.voxelSize), 0, grid.ny - 1);
}

function yOfGy(grid: CoarseSliceGrid, gy: number): number {
  return grid.originY + (gy + 0.5) * grid.voxelSize;
}

/** Compute deterministic SHA-256 revision over rounded canonical landmarks. */
export function computeLandmarkRevision(landmarks: HumanoidLandmarks): string {
  const round = (v: Vec3) => [
    Math.round(v[0] * 10_000) / 10_000,
    Math.round(v[1] * 10_000) / 10_000,
    Math.round(v[2] * 10_000) / 10_000,
  ];
  const canonical = {
    head: round(landmarks.head),
    neck: round(landmarks.neck),
    pelvis: round(landmarks.pelvis),
    shoulderL: round(landmarks.shoulderL),
    elbowL: round(landmarks.elbowL),
    wristL: round(landmarks.wristL),
    kneeL: round(landmarks.kneeL),
    ankleL: round(landmarks.ankleL),
    shoulderR: round(landmarks.shoulderR),
    elbowR: round(landmarks.elbowR),
    wristR: round(landmarks.wristR),
    kneeR: round(landmarks.kneeR),
    ankleR: round(landmarks.ankleR),
  };
  return sha256Hex(Buffer.from(JSON.stringify(canonical), "utf8"));
}

/** Build the canonical 22-joint fitted skeleton and semantic sockets from the 13 landmarks. */
export function buildFittedSkeletonFromLandmarks(
  landmarks: HumanoidLandmarks,
  heightMeters: number,
  facingYawDeg: number,
  detectedPose: DetectedPoseKind,
): FittedSkeleton {
  const H = heightMeters;
  const pelvis = landmarks.pelvis;
  const neck = landmarks.neck;
  const head = landmarks.head;

  const spine = v3Lerp(pelvis, neck, 0.24);
  const spine1 = v3Lerp(pelvis, neck, 0.52);
  const spine2 = v3Lerp(pelvis, neck, 0.78);

  const clavicleL = v3Lerp(spine2, landmarks.shoulderL, 0.32);
  const clavicleR = v3Lerp(spine2, landmarks.shoulderR, 0.32);

  // Thigh roots sit laterally below pelvis, aligned toward knees
  const thighL: Vec3 = [
    clamp(landmarks.kneeL[0] * 0.75, 0.04 * H, 0.14 * H),
    pelvis[1] - 0.025 * H,
    pelvis[2] * 0.6 + landmarks.kneeL[2] * 0.4,
  ];
  const thighR: Vec3 = [
    clamp(landmarks.kneeR[0] * 0.75, -0.14 * H, -0.04 * H),
    pelvis[1] - 0.025 * H,
    pelvis[2] * 0.6 + landmarks.kneeR[2] * 0.4,
  ];

  // Hand and toe tips derived from limb directions
  const foreDirL = v3Normalize(v3Sub(landmarks.wristL, landmarks.elbowL), [0.7, -0.7, 0]);
  const foreDirR = v3Normalize(v3Sub(landmarks.wristR, landmarks.elbowR), [-0.7, -0.7, 0]);
  const handTipL = v3Add(landmarks.wristL, v3Scale(foreDirL, 0.075 * H));
  const handTipR = v3Add(landmarks.wristR, v3Scale(foreDirR, 0.075 * H));

  const footL: Vec3 = [landmarks.ankleL[0], Math.max(0.03 * H, landmarks.ankleL[1]), landmarks.ankleL[2]];
  const footR: Vec3 = [landmarks.ankleR[0], Math.max(0.03 * H, landmarks.ankleR[1]), landmarks.ankleR[2]];
  const toeL: Vec3 = [footL[0], Math.max(0.015 * H, footL[1] * 0.35), footL[2] + 0.075 * H];
  const toeR: Vec3 = [footR[0], Math.max(0.015 * H, footR[1] * 0.35), footR[2] + 0.075 * H];
  const toeTipL: Vec3 = [toeL[0], toeL[1], toeL[2] + 0.05 * H];
  const toeTipR: Vec3 = [toeR[0], toeR[1], toeR[2] + 0.05 * H];
  const headTop: Vec3 = [head[0], Math.min(H, head[1] + 0.095 * H), head[2]];

  const worldPositions: Record<Canonical22JointName, Vec3> = {
    hips: pelvis,
    spine,
    spine1,
    spine2,
    neck,
    head,
    clavicle_l: clavicleL,
    upperarm_l: landmarks.shoulderL,
    lowerarm_l: landmarks.elbowL,
    hand_l: landmarks.wristL,
    clavicle_r: clavicleR,
    upperarm_r: landmarks.shoulderR,
    lowerarm_r: landmarks.elbowR,
    hand_r: landmarks.wristR,
    thigh_l: thighL,
    calf_l: landmarks.kneeL,
    foot_l: footL,
    toe_l: toeL,
    thigh_r: thighR,
    calf_r: landmarks.kneeR,
    foot_r: footR,
    toe_r: toeR,
  };

  const worldTails: Record<Canonical22JointName, Vec3> = {
    hips: spine,
    spine: spine1,
    spine1: spine2,
    spine2: neck,
    neck: head,
    head: headTop,
    clavicle_l: landmarks.shoulderL,
    upperarm_l: landmarks.elbowL,
    lowerarm_l: landmarks.wristL,
    hand_l: handTipL,
    clavicle_r: landmarks.shoulderR,
    upperarm_r: landmarks.elbowR,
    lowerarm_r: landmarks.wristR,
    hand_r: handTipR,
    thigh_l: landmarks.kneeL,
    calf_l: footL,
    foot_l: toeL,
    toe_l: toeTipL,
    thigh_r: landmarks.kneeR,
    calf_r: footR,
    foot_r: toeR,
    toe_r: toeTipR,
  };

  const segmentRadii: Record<Canonical22JointName, number> = {
    hips: 0.13 * H,
    spine: 0.12 * H,
    spine1: 0.13 * H,
    spine2: 0.14 * H,
    neck: 0.055 * H,
    head: 0.095 * H,
    clavicle_l: 0.065 * H,
    upperarm_l: 0.055 * H,
    lowerarm_l: 0.045 * H,
    hand_l: 0.045 * H,
    clavicle_r: 0.065 * H,
    upperarm_r: 0.055 * H,
    lowerarm_r: 0.045 * H,
    hand_r: 0.045 * H,
    thigh_l: 0.08 * H,
    calf_l: 0.06 * H,
    foot_l: 0.055 * H,
    toe_l: 0.045 * H,
    thigh_r: 0.08 * H,
    calf_r: 0.06 * H,
    foot_r: 0.055 * H,
    toe_r: 0.045 * H,
  };

  const joints: FittedJoint[] = CANONICAL_22_JOINTS.map((name, index) => {
    const parentIndex = CANONICAL_22_PARENTS[index]!;
    const worldPos = worldPositions[name];
    const worldTail = worldTails[name];
    const parentPos: Vec3 = parentIndex >= 0 ? worldPositions[CANONICAL_22_JOINTS[parentIndex]!] : [0, 0, 0];
    const localTranslation = v3Sub(worldPos, parentPos);
    const boneDir = v3Normalize(v3Sub(worldTail, worldPos), [0, 1, 0]);
    const secondaryZ: Vec3 = name.startsWith("foot") || name.startsWith("toe") ? [0, 1, 0] : VEC3_Z;
    const anatomicalBasis = buildAnatomicalBasisQuat(boneDir, secondaryZ, VEC3_Z);
    return {
      index,
      name,
      parentIndex,
      worldPos,
      worldTail,
      localTranslation,
      localRotation: QUAT_IDENTITY,
      worldRotation: QUAT_IDENTITY,
      anatomicalBasis,
      segmentRadius: segmentRadii[name],
    };
  });

  // Author weapon grip orientation aligned with the forearm-to-hand palm axis (+Y along blade, +Z forward).
  const weaponGripRot: Quat = buildAnatomicalBasisQuat(foreDirR, VEC3_Z, [0, 1, 0]);

  const sockets: Record<
    CanonicalSocketKey,
    { readonly parentJoint: Canonical22JointName; readonly localTranslation: Vec3; readonly localRotation: Quat }
  > = {
    head: { parentJoint: "head", localTranslation: [0, 0.04 * H, 0], localRotation: QUAT_IDENTITY },
    portraitAim: { parentJoint: "head", localTranslation: [0, 0.02 * H, 0.10 * H], localRotation: QUAT_IDENTITY },
    chest: { parentJoint: "spine2", localTranslation: [0, 0.01 * H, 0.04 * H], localRotation: QUAT_IDENTITY },
    leftHand: { parentJoint: "hand_l", localTranslation: v3Scale(foreDirL, 0.045 * H), localRotation: QUAT_IDENTITY },
    rightHand: { parentJoint: "hand_r", localTranslation: v3Scale(foreDirR, 0.045 * H), localRotation: QUAT_IDENTITY },
    weaponGrip: {
      parentJoint: "hand_r",
      localTranslation: v3Scale(foreDirR, 0.05 * H),
      localRotation: weaponGripRot,
    },
    leftFoot: { parentJoint: "foot_l", localTranslation: [0, -footL[1] * 0.7, 0.03 * H], localRotation: QUAT_IDENTITY },
    rightFoot: { parentJoint: "foot_r", localTranslation: [0, -footR[1] * 0.7, 0.03 * H], localRotation: QUAT_IDENTITY },
  };

  return {
    heightMeters: H,
    hipHeightMeters: Math.max(0.2 * H, pelvis[1]),
    facingYawDeg,
    detectedPose,
    landmarks,
    landmarkRevision: computeLandmarkRevision(landmarks),
    joints,
    sockets,
  };
}

/** Check whether a landmark point lies within a bounded distance of occupied body-core geometry. */
function isPointSupportedByGeometry(grid: CoarseSliceGrid, p: Vec3, maxDistMeters: number): boolean {
  const gx = Math.floor((p[0] - grid.originX) / grid.voxelSize);
  const gy = Math.floor((p[1] - grid.originY) / grid.voxelSize);
  const gz = Math.floor((p[2] - grid.originZ) / grid.voxelSize);
  const r = Math.max(1, Math.ceil(maxDistMeters / grid.voxelSize));
  const { nx, ny, nz, occ } = grid;
  for (let dy = -r; dy <= r; dy++) {
    const y = gy + dy;
    if (y < 0 || y >= ny) continue;
    for (let dz = -r; dz <= r; dz++) {
      const z = gz + dz;
      if (z < 0 || z >= nz) continue;
      for (let dx = -r; dx <= r; dx++) {
        const x = gx + dx;
        if (x < 0 || x >= nx) continue;
        if (occ[(y * nz + z) * nx + x]) return true;
      }
    }
  }
  return false;
}

function applyLandmarkOverrides(
  base: HumanoidLandmarks,
  overrides: LandmarkOverrides,
  sagittalX: number,
): HumanoidLandmarks {
  const sym = overrides.symmetric !== false;
  const mirror = (p: Vec3): Vec3 => [2 * sagittalX - p[0], p[1], p[2]];
  const pickPair = (
    leftKey: "shoulderL" | "elbowL" | "wristL" | "kneeL" | "ankleL",
    rightKey: "shoulderR" | "elbowR" | "wristR" | "kneeR" | "ankleR",
  ): [Vec3, Vec3] => {
    const l = overrides[leftKey];
    const r = overrides[rightKey];
    if (l && r) return [l, r];
    if (l && !r) return [l, sym ? mirror(l) : base[rightKey]];
    if (!l && r) return [sym ? mirror(r) : base[leftKey], r];
    return [base[leftKey], base[rightKey]];
  };

  const [shoulderL, shoulderR] = pickPair("shoulderL", "shoulderR");
  const [elbowL, elbowR] = pickPair("elbowL", "elbowR");
  const [wristL, wristR] = pickPair("wristL", "wristR");
  const [kneeL, kneeR] = pickPair("kneeL", "kneeR");
  const [ankleL, ankleR] = pickPair("ankleL", "ankleR");
  const neck = overrides.neck ?? (overrides.chin ? [overrides.chin[0], overrides.chin[1] - 0.03, overrides.chin[2]] : base.neck);

  return {
    head: overrides.head ?? base.head,
    neck,
    pelvis: overrides.pelvis ?? base.pelvis,
    shoulderL,
    elbowL,
    wristL,
    kneeL,
    ankleL,
    shoulderR,
    elbowR,
    wristR,
    kneeR,
    ankleR,
  };
}

/**
 * Analyze body-core geometry, verify A-pose/T-pose 3D limb clearance, and fit the 13 landmarks + 22 joints.
 */
export function preflightAndFitHumanoidPose(
  geo: AnalyzedActorGeometry,
  options: {
    readonly landmarkOverrides?: LandmarkOverrides;
    readonly resolution?: 64 | 96;
    readonly facingYawExplicit?: boolean;
    readonly signal?: AbortSignal;
    readonly cancelFlag?: Int32Array;
  } = {},
): PoseFitOutcome {
  checkRigCancelled(options.signal, options.cancelFlag);
  const warnings: string[] = [];
  const reasonCodes: LocalRigReasonCode[] = [];
  const resolution = options.resolution ?? 64;

  // Flag unknown large detached islands right away unless assisted by explicit pin overrides.
  const unknownLarge = geo.components.filter((c) => c.classification === "unknown-large");
  if (unknownLarge.length > 0) {
    reasonCodes.push("detached_large_island");
    warnings.push(`Detected ${unknownLarge.length} large disconnected island(s) outside the main body.`);
  }

  const grid = buildBodyCoreSliceGrid(geo, resolution, options.signal, options.cancelFlag);
  if (!grid) {
    return {
      ok: false, status: "static-preview", reasonCodes: ["budget_exceeded"],
      warnings: ["Pose preflight exceeded its surface sampling budget."],
      detectedPose: "unknown", needsFineVoxelGrid: false, armAngleDegLeft: null, armAngleDegRight: null,
    };
  }
  const H = Math.max(1e-4, grid.maxY - grid.minY);
  const W = grid.maxX - grid.minX;
  const D = grid.maxZ - grid.minZ;
  const bodyCenterX = 0.5 * (grid.minX + grid.maxX);
  const bodyCenterZ = 0.5 * (grid.minZ + grid.maxZ);
  const aspectW = W / H;
  const aspectD = D / H;

  // --- Automatic preflight checks ---
  // 1. Aspect screening
  if (aspectW < 0.30 || aspectW > 1.38 || aspectD < 0.06 || aspectD > 0.62) {
    reasonCodes.push("aspect_out_of_band");
  }

  // 2. Orientation check (detect sideways rotated character where wingspan/legs lie along Z instead of X).
  if (!options.facingYawExplicit && aspectD > aspectW * 1.12 && aspectD > 0.38) {
    reasonCodes.push("ambiguous_orientation");
  }

  // 3. Bilateral sagittal symmetry check on front silhouette (body-core X-Y projection)
  const silW = grid.nx;
  const silH = grid.ny;
  const frontSil = new Uint8Array(silW * silH);
  for (let gy = 0; gy < grid.ny; gy++) {
    const planeOff = gy * grid.nz * grid.nx;
    for (let gx = 0; gx < grid.nx; gx++) {
      let any = 0;
      for (let gz = 0; gz < grid.nz; gz++) {
        if (grid.occ[planeOff + gz * grid.nx + gx]) { any = 1; break; }
      }
      frontSil[gy * silW + gx] = any;
    }
  }
  let symIntersect = 0, symUnion = 0;
  for (let gy = 0; gy < silH; gy++) {
    for (let gx = 0; gx < silW; gx++) {
      const mirrorGx = clamp(2 * grid.sagittalGx - gx, 0, silW - 1);
      const a = frontSil[gy * silW + gx]!;
      const b = frontSil[gy * silW + mirrorGx]!;
      if (a && b) symIntersect++;
      if (a || b) symUnion++;
    }
  }
  const bilateralIoU = symUnion > 0 ? symIntersect / symUnion : 0;
  if (bilateralIoU < 0.45) {
    warnings.push(`Low bilateral silhouette symmetry (IoU=${bilateralIoU.toFixed(2)}).`);
  }

  // 4. Horizontal slice tracking for LEGS (`y in [0.05..0.52 H]`)
  const legStartGy = gyForFrac(grid, 0.06);
  const legEndGy = gyForFrac(grid, 0.48);
  const legSamplesL: Array<{ y: number; cx: number; cz: number; minX: number; maxX: number }> = [];
  const legSamplesR: Array<{ y: number; cx: number; cz: number; minX: number; maxX: number }> = [];
  let separatedLegSlices = 0;
  let totalLegCheckSlices = 0;
  let minLegGapCells = Infinity;
  let highestSeparatedLegGy = legStartGy;

  for (let gy = legStartGy; gy <= legEndGy; gy++) {
    const frac = (yOfGy(grid, gy) - grid.minY) / H;
    const blobs = extractHorizontalSliceBlobs(grid, gy);
    const inCoreLegBand = frac >= 0.08 && frac <= 0.34;
    if (inCoreLegBand) totalLegCheckSlices++;

    // Once legs merge into a central pelvis/skirt blob straddling bodyCenterX, any remaining
    // lateral blobs are hands/arms/props — never treat them as separated legs!
    const hasCentralMergedBlob = blobs.some(
      (b) => b.cellCount >= 6 && b.minX < bodyCenterX - 0.02 * H && b.maxX > bodyCenterX + 0.02 * H,
    );
    if (hasCentralMergedBlob) continue;

    // Filter out tiny speckle blobs (< 3 cells) and extreme lateral outliers (e.g. a low-hanging weapon blade)
    const legCands = blobs.filter((b) => b.cellCount >= 3 && Math.abs(b.cx - bodyCenterX) <= 0.30 * H);
    const leftBlobs = legCands.filter((b) => b.cx > bodyCenterX + 0.015 * H);
    const rightBlobs = legCands.filter((b) => b.cx < bodyCenterX - 0.015 * H);

    if (leftBlobs.length >= 1 && rightBlobs.length >= 1) {
      // Track the innermost leg column continuously so low-hanging hands outside the thighs are never picked as legs
      const prevL = legSamplesL.length > 0 ? legSamplesL[legSamplesL.length - 1]!.cx : null;
      const prevR = legSamplesR.length > 0 ? legSamplesR[legSamplesR.length - 1]!.cx : null;
      const pickLeg = (cands: typeof leftBlobs, prevCx: number | null) => {
        if (prevCx !== null) {
          const near = cands.filter((b) => Math.abs(b.cx - prevCx) <= 0.08 * H);
          if (near.length > 0) return near.sort((a, b) => b.cellCount - a.cellCount)[0]!;
        }
        return cands.sort((a, b) => Math.abs(a.cx - bodyCenterX) - Math.abs(b.cx - bodyCenterX))[0]!;
      };
      const bestL = pickLeg(leftBlobs, prevL);
      const bestR = pickLeg(rightBlobs, prevR);
      if (bestL.id !== bestR.id) {
        const gap = minBlobCellGap(bestL, bestR, grid.nz);
        if (inCoreLegBand) {
          separatedLegSlices++;
          if (gap < minLegGapCells) minLegGapCells = gap;
        }
        highestSeparatedLegGy = gy;
        legSamplesL.push({ y: yOfGy(grid, gy), cx: bestL.cx, cz: bestL.cz, minX: bestL.minX, maxX: bestL.maxX });
        legSamplesR.push({ y: yOfGy(grid, gy), cx: bestR.cx, cz: bestR.cz, minX: bestR.minX, maxX: bestR.maxX });
      }
    }
  }

  let needsFineVoxelGrid = false;
  const legSepRatio = totalLegCheckSlices > 0 ? separatedLegSlices / totalLegCheckSlices : 0;
  if (legSamplesL.length < 3 || legSamplesR.length < 3) {
    reasonCodes.push(legSepRatio < 0.25 ? "fused_legs" : "missing_leg_branch");
  } else if (legSepRatio < 0.55) {
    reasonCodes.push("fused_legs");
  } else if (minLegGapCells < 1.0 || (resolution === 96 && minLegGapCells < 1.85)) {
    reasonCodes.push("fused_legs");
  } else if (minLegGapCells < 1.85) {
    needsFineVoxelGrid = true;
  }

  // Detect pelvis/crotch height and fit knees & ankles
  const crotchY = Math.max(grid.minY + 0.36 * H, Math.min(grid.minY + 0.54 * H, yOfGy(grid, highestSeparatedLegGy)));
  const pelvisY = Math.min(grid.minY + 0.57 * H, crotchY + 0.055 * H);

  const sampleAtY = (
    samples: readonly { y: number; cx: number; cz: number }[],
    targetY: number,
    fallback: Vec3,
  ): Vec3 => {
    if (samples.length === 0) return fallback;
    let best = samples[0]!;
    let bestD = Math.abs(best.y - targetY);
    for (const s of samples) {
      const d = Math.abs(s.y - targetY);
      if (d < bestD) { best = s; bestD = d; }
    }
    return [best.cx, targetY, best.cz];
  };

  const ankleY = grid.minY + 0.06 * H;
  const kneeY = 0.5 * (ankleY + crotchY);
  const ankleL = sampleAtY(legSamplesL, ankleY, [bodyCenterX + 0.095 * H, ankleY, bodyCenterZ]);
  const ankleR = sampleAtY(legSamplesR, ankleY, [bodyCenterX - 0.095 * H, ankleY, bodyCenterZ]);
  const kneeL = sampleAtY(legSamplesL, kneeY, [bodyCenterX + 0.09 * H, kneeY, bodyCenterZ]);
  const kneeR = sampleAtY(legSamplesR, kneeY, [bodyCenterX - 0.09 * H, kneeY, bodyCenterZ]);

  const footSep = Math.abs(ankleL[0] - ankleR[0]) / H;
  if (legSamplesL.length >= 3 && legSamplesR.length >= 3 && (footSep < 0.06 || footSep > 0.45)) {
    warnings.push(`Foot separation ratio (${footSep.toFixed(2)}H) outside typical standing band.`);
  }

  // Refine sagittal plane X from leg midpoint + torso midline
  const legMidX = 0.5 * (kneeL[0] + kneeR[0]);
  const pelvisSliceBlobs = extractHorizontalSliceBlobs(grid, gyForFrac(grid, (pelvisY - grid.minY) / H));
  const pelvisBlob = pelvisSliceBlobs
    .slice()
    .sort((a, b) => Math.abs(a.cx - legMidX) - Math.abs(b.cx - legMidX))[0];
  const pelvis: Vec3 = pelvisBlob
    ? [0.5 * (pelvisBlob.cx + legMidX), pelvisY, pelvisBlob.cz]
    : [legMidX, pelvisY, bodyCenterZ];

  // 5. Torso, Neck & Head tracking (`y in [pelvisY .. 0.98 H]`)
  let neckY = grid.minY + 0.835 * H;
  let neckX = pelvis[0];
  let neckZ = pelvis[2];
  let bestNeckWidth = Infinity;
  const neckLoGy = gyForFrac(grid, 0.74);
  const neckHiGy = gyForFrac(grid, 0.88);
  for (let gy = neckLoGy; gy <= neckHiGy; gy++) {
    const blobs = extractHorizontalSliceBlobs(grid, gy);
    const center = blobs
      .filter((b) => b.minX <= pelvis[0] + 0.08 * H && b.maxX >= pelvis[0] - 0.08 * H)
      .sort((a, b) => Math.abs(a.cx - pelvis[0]) - Math.abs(b.cx - pelvis[0]))[0];
    if (!center) continue;
    const width = center.maxX - center.minX;
    if (width < bestNeckWidth) {
      bestNeckWidth = width;
      neckY = yOfGy(grid, gy);
      neckX = center.cx;
      neckZ = center.cz;
    }
  }
  const neck: Vec3 = [neckX, neckY, neckZ];
  const headY = clamp(0.5 * (neckY + grid.maxY), neckY + 0.04 * H, grid.maxY - 0.03 * H);
  const headBlobs = extractHorizontalSliceBlobs(grid, gyForFrac(grid, (headY - grid.minY) / H));
  const headBlob = headBlobs.sort((a, b) => Math.abs(a.cx - neckX) - Math.abs(b.cx - neckX))[0];
  const head: Vec3 = headBlob ? [headBlob.cx, headY, headBlob.cz] : [neckX, headY, neckZ];

  // Estimate torso core half-width in mid-chest (`y in [0.56..0.70 H]`) from central component width.
  const torsoHalfWidths: number[] = [];
  for (let frac = 0.56; frac <= 0.70; frac += 0.03) {
    const blobs = extractHorizontalSliceBlobs(grid, gyForFrac(grid, frac));
    const center = blobs
      .filter((b) => b.minX <= pelvis[0] + 0.06 * H && b.maxX >= pelvis[0] - 0.06 * H)
      .sort((a, b) => Math.abs(a.cx - pelvis[0]) - Math.abs(b.cx - pelvis[0]))[0];
    if (center) {
      // Only use slices where torso is isolated (width < 0.34 H)
      const hw = 0.5 * (center.maxX - center.minX);
      if (hw <= 0.18 * H) torsoHalfWidths.push(hw);
    }
  }
  torsoHalfWidths.sort((a, b) => a - b);
  const torsoHalfW = torsoHalfWidths.length > 0
    ? torsoHalfWidths[Math.floor(torsoHalfWidths.length / 2)]!
    : clamp(Math.max(Math.abs(kneeL[0] - pelvis[0]), 0.11 * H), 0.09 * H, 0.16 * H);
  const upperTorsoHalfW = torsoHalfWidths.length > 0
    ? clamp(torsoHalfWidths[torsoHalfWidths.length - 1]!, torsoHalfW, 0.17 * H)
    : torsoHalfW;
  const pelvisHalfW = pelvisBlob
    ? clamp(Math.max(pelvisBlob.maxX - pelvis[0], pelvis[0] - pelvisBlob.minX), torsoHalfW, 0.20 * H)
    : torsoHalfW;

  // 6. ARM TRACING & 3D CLEARANCE CHECK (A-pose AND T-pose)
  // Step 6A: Scan vertical sagittal X-slices moving outward from torso edge on BOTH sides (`+X` left, `-X` right)
  // to trace arm centerline (y, z) vs x, AND detect T-pose vs A-pose!
  interface ArmSlicePoint {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly minY: number;
    readonly maxY: number;
    readonly spanY: number;
    readonly cellCount: number;
  }

  // Compute outer lateral reach of legs below crotch (both global fallback and local-Y lookup)
  // so arm tracing NEVER confuses thighs with arms AND wide-stance ankles never mask upper-body arms!
  let legOuterHalfL = Math.abs(kneeL[0] - pelvis[0]) + 0.055 * H;
  let legOuterHalfR = Math.abs(kneeR[0] - pelvis[0]) + 0.055 * H;
  for (const s of legSamplesL) legOuterHalfL = Math.max(legOuterHalfL, s.maxX - pelvis[0]);
  for (const s of legSamplesR) legOuterHalfR = Math.max(legOuterHalfR, pelvis[0] - s.minX);

  const legOuterHalfAtY = (wy: number, sideSign: 1 | -1): number => {
    const samples = sideSign > 0 ? legSamplesL : legSamplesR;
    if (samples.length === 0) return sideSign > 0 ? legOuterHalfL : legOuterHalfR;
    const band = Math.max(grid.voxelSize * 2.5, 0.04 * H);
    let maxOuter = 0;
    let found = false;
    for (const s of samples) {
      if (Math.abs(s.y - wy) <= band) {
        const outer = sideSign > 0 ? s.maxX - pelvis[0] : pelvis[0] - s.minX;
        if (outer > maxOuter) maxOuter = outer;
        found = true;
      }
    }
    if (found) return maxOuter;
    let nearest = samples[0]!;
    let bestD = Math.abs(nearest.y - wy);
    for (const s of samples) {
      const d = Math.abs(s.y - wy);
      if (d < bestD) { nearest = s; bestD = d; }
    }
    return sideSign > 0 ? nearest.maxX - pelvis[0] : pelvis[0] - nearest.minX;
  };

  const traceArmOutward = (sideSign: 1 | -1): ArmSlicePoint[] => {
    const points: ArmSlicePoint[] = [];
    // Never mask upper-body (`y > pelvisY`) arm scan by wide-stance legClearance:
    // start just outside upper torso half-width and mask only below pelvisY using local thigh/hip clearance.
    const startOffset = upperTorsoHalfW + grid.voxelSize * 1.2;
    const startX = pelvis[0] + sideSign * startOffset;
    const startGx = clamp(Math.floor((startX - grid.originX) / grid.voxelSize), 0, grid.nx - 1);
    const endGx = sideSign > 0 ? grid.nx - 1 : 0;
    const minArmGy = gyForFrac(grid, Math.max(0.36, (pelvisY - grid.minY) / H - 0.14));
    const maxArmGy = gyForFrac(grid, 0.90);
    const upperBodyMinY = pelvisY + 0.05 * H;

    for (let gx = startGx; sideSign > 0 ? gx <= endGx : gx >= endGx; gx += sideSign) {
      const wx = grid.originX + (gx + 0.5) * grid.voxelSize;
      const absFromPelvis = Math.abs(wx - pelvis[0]);
      let sumY = 0, sumZ = 0, cnt = 0;
      let loY = Infinity, hiY = -Infinity;
      for (let gy = minArmGy; gy <= maxArmGy; gy++) {
        const wy = yOfGy(grid, gy);
        if (wy < upperBodyMinY) {
          const localLegClear = Math.max(upperTorsoHalfW, pelvisHalfW, legOuterHalfAtY(wy, sideSign)) + grid.voxelSize * 1.2;
          if (absFromPelvis < localLegClear) continue;
        }
        const planeOff = gy * grid.nz * grid.nx;
        for (let gz = 0; gz < grid.nz; gz++) {
          if (grid.occ[planeOff + gz * grid.nx + gx]) {
            const wz = grid.originZ + (gz + 0.5) * grid.voxelSize;
            sumY += wy;
            sumZ += wz;
            cnt++;
            if (wy < loY) loY = wy;
            if (wy > hiY) hiY = wy;
          }
        }
      }
      if (cnt >= 2) {
        points.push({
          x: wx,
          y: sumY / cnt,
          z: sumZ / cnt,
          minY: loY,
          maxY: hiY,
          spanY: hiY - loY,
          cellCount: cnt,
        });
      } else if (points.length >= 3) {
        // Reached past fingertips
        break;
      }
    }
    return points;
  };

  const armTraceL = traceArmOutward(1);
  const armTraceR = traceArmOutward(-1);

  // Also check horizontal Y-slice arm-torso separation (`y in [0.40..0.76 H]`)!
  const armHorizL: Array<{ y: number; cx: number; cz: number; gap: number }> = [];
  const armHorizR: Array<{ y: number; cx: number; cz: number; gap: number }> = [];
  let fusedHandThighDetected = false;
  let fusedWeaponDetected = false;

  const armYLoGy = gyForFrac(grid, 0.36);
  const armYHiGy = gyForFrac(grid, 0.78);
  let armSepSlicesL = 0;
  let armSepSlicesR = 0;
  let hadSeparatedArmAboveL = false;
  let hadSeparatedArmAboveR = false;
  let remergedAtBottomL = 0;
  let remergedAtBottomR = 0;

  // Scan top-down from armpit toward wrist/thigh to catch fused hands-to-thighs cleanly!
  for (let gy = armYHiGy; gy >= armYLoGy; gy--) {
    const wy = yOfGy(grid, gy);
    const blobs = extractHorizontalSliceBlobs(grid, gy);
    if (blobs.length === 0) continue;
    const centerBlob = blobs
      .filter((b) => b.minX <= pelvis[0] + 0.08 * H && b.maxX >= pelvis[0] - 0.08 * H)
      .sort((a, b) => Math.abs(a.cx - pelvis[0]) - Math.abs(b.cx - pelvis[0]))[0];

    // Below pelvis, require arm blobs to sit clearly outside the LOCAL thigh/pelvis column at height `wy`
    // (never masked by wide-stance ankles far below!) so leg blobs are never mistaken for arms while
    // cleanly separated forearms/wrists beside the thighs stay intact.
    const localLegL = Math.min(legOuterHalfL, Math.max(legOuterHalfAtY(wy, 1), pelvisHalfW * 0.9));
    const localLegR = Math.min(legOuterHalfR, Math.max(legOuterHalfAtY(wy, -1), pelvisHalfW * 0.9));
    const minArmOffsetL = wy < pelvisY ? Math.max(torsoHalfW * 1.05, localLegL + 0.015 * H) : torsoHalfW * 0.9;
    const minArmOffsetR = wy < pelvisY ? Math.max(torsoHalfW * 1.05, localLegR + 0.015 * H) : torsoHalfW * 0.9;
    const sideBlobsL = blobs.filter((b) => b !== centerBlob && b.cx > pelvis[0] + minArmOffsetL);
    const sideBlobsR = blobs.filter((b) => b !== centerBlob && b.cx < pelvis[0] - minArmOffsetR);

    if (sideBlobsL.length >= 1) {
      // Pick the largest lateral arm blob on the left (+X), plus any adjacent finger/cuff sub-blobs
      // belonging to the same arm/hand cluster, and measure gap strictly to NON-ARM blobs (torso/thigh)!
      const primaryL = sideBlobsL.slice().sort((a, b) => b.cellCount - a.cellCount)[0]!;
      const clusterL = sideBlobsL.filter((b) => Math.abs(b.cx - primaryL.cx) <= 0.10 * H);
      const nonArmBlobsL = blobs.filter((b) => !sideBlobsL.includes(b));
      let gap = Infinity;
      for (const armPart of clusterL) {
        for (const other of nonArmBlobsL) {
          if (other.cx < armPart.cx) {
            gap = Math.min(gap, minBlobCellGap(armPart, other, grid.nz));
          }
        }
      }
      let sumW = 0, sumCx = 0, sumCz = 0;
      for (const armPart of clusterL) {
        sumW += armPart.cellCount;
        sumCx += armPart.cx * armPart.cellCount;
        sumCz += armPart.cz * armPart.cellCount;
      }
      armHorizL.push({ y: wy, cx: sumCx / sumW, cz: sumCz / sumW, gap });
      armSepSlicesL++;
      if (armSepSlicesL >= 2) hadSeparatedArmAboveL = true;
    } else if (hadSeparatedArmAboveL && wy >= grid.minY + 0.38 * H) {
      // Check if an existing blob on the left side actually widened into the preceding arm/hand X zone
      // (a normal wide-stance thigh well inward of where clean fingertips ended must not false-trigger!)
      const lastArmCxL = armHorizL[armHorizL.length - 1]!.cx;
      const widenedL = blobs.some(
        (b) =>
          b.maxX > pelvis[0] + torsoHalfW + 0.07 * H &&
          b.minX < pelvis[0] + torsoHalfW * 0.8 &&
          b.maxX >= lastArmCxL - 0.045 * H,
      );
      if (widenedL) remergedAtBottomL++;
    }

    if (sideBlobsR.length >= 1) {
      const primaryR = sideBlobsR.slice().sort((a, b) => b.cellCount - a.cellCount)[0]!;
      const clusterR = sideBlobsR.filter((b) => Math.abs(b.cx - primaryR.cx) <= 0.10 * H);
      const nonArmBlobsR = blobs.filter((b) => !sideBlobsR.includes(b));
      let gap = Infinity;
      for (const armPart of clusterR) {
        for (const other of nonArmBlobsR) {
          if (other.cx > armPart.cx) {
            gap = Math.min(gap, minBlobCellGap(armPart, other, grid.nz));
          }
        }
      }
      let sumW = 0, sumCx = 0, sumCz = 0;
      for (const armPart of clusterR) {
        sumW += armPart.cellCount;
        sumCx += armPart.cx * armPart.cellCount;
        sumCz += armPart.cz * armPart.cellCount;
      }
      armHorizR.push({ y: wy, cx: sumCx / sumW, cz: sumCz / sumW, gap });
      armSepSlicesR++;
      if (armSepSlicesR >= 2) hadSeparatedArmAboveR = true;
    } else if (hadSeparatedArmAboveR && wy >= grid.minY + 0.38 * H) {
      const lastArmCxR = armHorizR[armHorizR.length - 1]!.cx;
      const widenedR = blobs.some(
        (b) =>
          b.minX < pelvis[0] - torsoHalfW - 0.07 * H &&
          b.maxX > pelvis[0] - torsoHalfW * 0.8 &&
          b.minX <= lastArmCxR + 0.045 * H,
      );
      if (widenedR) remergedAtBottomR++;
    }
  }

  if (remergedAtBottomL >= 2 || remergedAtBottomR >= 2) {
    fusedHandThighDetected = true;
  }

  // Check for fused sword/cape/robe protruding outside leg zone below `y < 0.34 H`
  for (const frac of [0.10, 0.18, 0.26]) {
    const blobs = extractHorizontalSliceBlobs(grid, gyForFrac(grid, frac));
    for (const b of blobs) {
      if (Math.abs(b.cx - pelvis[0]) > 0.28 * H || (b.maxX - b.minX) > 0.45 * H) {
        fusedWeaponDetected = true;
      }
    }
  }

  // Determine whether the character is T-pose, A-pose, or fused/invalid!
  let detectedPose: DetectedPoseKind = "unknown";
  let shoulderL: Vec3 = [pelvis[0] + torsoHalfW * 0.95, grid.minY + 0.79 * H, neck[2]];
  let shoulderR: Vec3 = [pelvis[0] - torsoHalfW * 0.95, grid.minY + 0.79 * H, neck[2]];
  let elbowL: Vec3 = [pelvis[0] + 0.25 * H, grid.minY + 0.65 * H, neck[2]];
  let elbowR: Vec3 = [pelvis[0] - 0.25 * H, grid.minY + 0.65 * H, neck[2]];
  let wristL: Vec3 = [pelvis[0] + 0.35 * H, grid.minY + 0.52 * H, neck[2]];
  let wristR: Vec3 = [pelvis[0] - 0.35 * H, grid.minY + 0.52 * H, neck[2]];
  let armAngleDegLeft: number | null = null;
  let armAngleDegRight: number | null = null;

  // Check T-pose candidate: both outward arm traces extend >= 0.22 H horizontally, stay high (`minY > 0.62 H`),
  // and remain compact vertically (`median spanY <= 0.18 H`).
  const isTPoseSide = (trace: readonly ArmSlicePoint[]): boolean => {
    if (trace.length < 5) return false;
    const horizLen = Math.abs(trace[trace.length - 1]!.x - trace[0]!.x);
    if (horizLen < 0.18 * H) return false;
    const minY = Math.min(...trace.map((p) => p.minY));
    const sortedSpans = trace.map((p) => p.spanY).sort((a, b) => a - b);
    const medSpanY = sortedSpans[Math.floor(sortedSpans.length / 2)]!;
    const dy = trace[0]!.y - trace[trace.length - 1]!.y;
    const angleDeg = (Math.atan2(dy, horizLen) * 180) / Math.PI;
    return minY >= grid.minY + 0.60 * H && medSpanY <= 0.19 * H && angleDeg >= -18 && angleDeg <= 22;
  };

  const tPoseL = isTPoseSide(armTraceL);
  const tPoseR = isTPoseSide(armTraceR);

  if (tPoseL && tPoseR) {
    detectedPose = "t-pose";
    const sampleTraceAtX = (trace: readonly ArmSlicePoint[], targetX: number, fallback: Vec3): Vec3 => {
      if (trace.length === 0) return fallback;
      const increasing = trace[trace.length - 1]!.x >= trace[0]!.x;
      if (increasing ? targetX <= trace[0]!.x : targetX >= trace[0]!.x) {
        return [targetX, trace[0]!.y, trace[0]!.z];
      }
      if (increasing ? targetX >= trace[trace.length - 1]!.x : targetX <= trace[trace.length - 1]!.x) {
        const last = trace[trace.length - 1]!;
        return [targetX, last.y, last.z];
      }
      for (let i = 1; i < trace.length; i++) {
        const a = trace[i - 1]!;
        const b = trace[i]!;
        const inSeg = increasing ? (targetX >= a.x && targetX <= b.x) : (targetX <= a.x && targetX >= b.x);
        if (inSeg) {
          const denom = b.x - a.x;
          const u = Math.abs(denom) > 1e-6 ? clamp((targetX - a.x) / denom, 0, 1) : 0;
          return [targetX, a.y + (b.y - a.y) * u, a.z + (b.z - a.z) * u];
        }
      }
      return fallback;
    };
    const fitTPoseSide = (trace: readonly ArmSlicePoint[], sideSign: 1 | -1) => {
      const start = trace[0]!;
      const end = trace[trace.length - 1]!;
      const maxShOffsetX = Math.min(0.145 * H, Math.max(0.095 * H, Math.abs(start.x - pelvis[0])));
      const shOffsetX = clamp(Math.max(torsoHalfW * 0.92, 0.095 * H), 0.09 * H, maxShOffsetX);
      const shY = clamp(start.y, grid.minY + 0.62 * H, neck[1] - 0.03 * H);
      const sh: Vec3 = [pelvis[0] + sideSign * shOffsetX, shY, start.z];
      const wrIdxFallback = Math.max(1, Math.floor(trace.length * 0.84));
      const wrFallback: Vec3 = [trace[wrIdxFallback]!.x, trace[wrIdxFallback]!.y, trace[wrIdxFallback]!.z];
      // Trim outer ~15% of [shoulder .. fingertip] horizontal span to locate wrist cleanly
      const wristTargetX = sh[0] + (end.x - sh[0]) * 0.85;
      const wr = sampleTraceAtX(trace, wristTargetX, wrFallback);
      // Place elbow cleanly at the anatomical midpoint (~49.5%) of [shoulder .. wrist] on the 3D arm centerline
      const elbowTargetX = sh[0] + (wr[0] - sh[0]) * 0.495;
      const el = sampleTraceAtX(trace, elbowTargetX, v3Lerp(sh, wr, 0.495));
      const ang = (Math.atan2(sh[1] - end.y, Math.abs(end.x - sh[0])) * 180) / Math.PI;
      return { sh, el, wr, ang };
    };
    const fl = fitTPoseSide(armTraceL, 1);
    const fr = fitTPoseSide(armTraceR, -1);
    shoulderL = fl.sh; elbowL = fl.el; wristL = fl.wr; armAngleDegLeft = fl.ang;
    shoulderR = fr.sh; elbowR = fr.el; wristR = fr.wr; armAngleDegRight = fr.ang;
  } else if (armHorizL.length >= 4 && armHorizR.length >= 4) {
    // A-pose candidate: distinct separated arm blobs in horizontal Y-slices on both sides!
    // Sort top-to-bottom (shoulder/armpit down to wrist)
    const sortedL = armHorizL.slice().sort((a, b) => b.y - a.y);
    const sortedR = armHorizR.slice().sort((a, b) => b.y - a.y);
    const topL = sortedL[0]!;
    const botL = sortedL[sortedL.length - 1]!;
    const topR = sortedR[0]!;
    const botR = sortedR[sortedR.length - 1]!;

    // Anchor A-pose shoulder Y anatomically near `neck[1] - 0.055..0.08 * H`, verified inside upper-torso /
    // deltoid mesh support so joints stay strictly inside the silhouette instead of collapsing to armpit height!
    const sampleBlobZNearX = (blob: SliceBlob, targetX: number, fallbackZ: number): number => {
      const band = Math.max(grid.voxelSize * 2.2, 0.035 * H);
      let sumZ = 0, cnt = 0;
      for (const cell of blob.cells) {
        const cz = cell % grid.nz;
        const cx = (cell - cz) / grid.nz;
        const wx = grid.originX + (cx + 0.5) * grid.voxelSize;
        if (Math.abs(wx - targetX) <= band) {
          sumZ += grid.originZ + (cz + 0.5) * grid.voxelSize;
          cnt++;
        }
      }
      return cnt > 0 ? sumZ / cnt : fallbackZ;
    };

    const armpitTopY = Math.max(topL.y, topR.y);
    const upperCapShY = neck[1] - 0.035 * H;
    const preferredShY = clamp(
      Math.max(neck[1] - 0.062 * H, armpitTopY + 0.035 * H),
      neck[1] - 0.080 * H,
      upperCapShY,
    );
    const hiShY = Math.min(upperCapShY, Math.max(neck[1] - 0.052 * H, preferredShY + 0.015 * H));
    const loShY = Math.min(hiShY, Math.max(armpitTopY + 0.02 * H, neck[1] - 0.085 * H));
    const minAcromionHalfW = Math.max(torsoHalfW * 1.02, 0.115 * H);
    const minShOffsetX = Math.max(torsoHalfW * 0.92, 0.095 * H);

    let bestShY = preferredShY;
    let bestShOffsetX = minShOffsetX;
    let bestShZL = topL.cz;
    let bestShZR = topR.cz;
    let bestDistToPref = Infinity;

    const tryShoulderSlice = (gy: number, requireFullAcromion: boolean): void => {
      const candY = yOfGy(grid, gy);
      const blobs = extractHorizontalSliceBlobs(grid, gy);
      const center = blobs
        .filter((b) => b.minX <= pelvis[0] + 0.08 * H && b.maxX >= pelvis[0] - 0.08 * H)
        .sort((a, b) => Math.abs(a.cx - pelvis[0]) - Math.abs(b.cx - pelvis[0]))[0];
      if (!center) return;
      const symExt = Math.min(center.maxX - pelvis[0], pelvis[0] - center.minX);
      if (requireFullAcromion && symExt < minAcromionHalfW) return;
      const innerBound = Math.min(minShOffsetX, Math.max(0.065 * H, symExt - 0.015 * H));
      const rawAcromionX = Math.min(symExt - 0.028 * H, Math.max(torsoHalfW * 1.08, 0.125 * H));
      const candOffsetX = clamp(rawAcromionX, innerBound, 0.145 * H);
      const candZL = sampleBlobZNearX(center, pelvis[0] + candOffsetX, 0.5 * (center.cz + topL.cz));
      const candZR = sampleBlobZNearX(center, pelvis[0] - candOffsetX, 0.5 * (center.cz + topR.cz));
      const candL: Vec3 = [pelvis[0] + candOffsetX, candY, candZL];
      const candR: Vec3 = [pelvis[0] - candOffsetX, candY, candZR];
      if (
        !isPointSupportedByGeometry(grid, candL, grid.voxelSize * 1.5) ||
        !isPointSupportedByGeometry(grid, candR, grid.voxelSize * 1.5)
      ) {
        return;
      }
      const dist = Math.abs(candY - preferredShY);
      if (dist < bestDistToPref) {
        bestDistToPref = dist;
        bestShY = candY;
        bestShOffsetX = candOffsetX;
        bestShZL = candZL;
        bestShZR = candZR;
      }
    };

    const hiShGy = gyForFrac(grid, (hiShY - grid.minY) / H);
    const loShGy = gyForFrac(grid, (loShY - grid.minY) / H);
    for (let gy = hiShGy; gy >= loShGy; gy--) {
      tryShoulderSlice(gy, true);
    }
    if (!Number.isFinite(bestDistToPref)) {
      // Fallback for narrow-shouldered / sloping silhouettes: search downward to just above armpit
      const fallbackLoGy = gyForFrac(grid, (Math.min(loShY, Math.max(armpitTopY + 0.02 * H, neck[1] - 0.12 * H)) - grid.minY) / H);
      for (let gy = hiShGy; gy >= fallbackLoGy; gy--) {
        tryShoulderSlice(gy, false);
      }
    }

    shoulderL = [pelvis[0] + bestShOffsetX, bestShY, bestShZL];
    shoulderR = [pelvis[0] - bestShOffsetX, bestShY, bestShZR];

    // Trim last ~18% of separated arm slices (hand/fingers) to locate wrist
    const wrIdxL = Math.min(sortedL.length - 1, Math.max(1, Math.floor(sortedL.length * 0.82)));
    const wrIdxR = Math.min(sortedR.length - 1, Math.max(1, Math.floor(sortedR.length * 0.82)));
    wristL = [sortedL[wrIdxL]!.cx, sortedL[wrIdxL]!.y, sortedL[wrIdxL]!.cz];
    wristR = [sortedR[wrIdxR]!.cx, sortedR[wrIdxR]!.y, sortedR[wrIdxR]!.cz];

    // Interpolate elbow smoothly along [shoulder .. wrist] (~48.5%) projected onto the 3D arm trace
    // so upperarm (L1) and forearm (L2) remain anatomically balanced even with low armpit separation!
    const fitAPoseElbow = (
      sh: Vec3,
      wr: Vec3,
      sorted: readonly { y: number; cx: number; cz: number; gap: number }[],
    ): Vec3 => {
      const midFrac = 0.485;
      const ideal = v3Lerp(sh, wr, midFrac);
      const targetY = ideal[1];
      const top = sorted[0]!;
      const bot = sorted[sorted.length - 1]!;
      let traced: Vec3 = ideal;
      if (targetY <= top.y && targetY >= bot.y) {
        for (let i = 1; i < sorted.length; i++) {
          const a = sorted[i - 1]!;
          const b = sorted[i]!;
          if (targetY <= a.y && targetY >= b.y) {
            const denom = a.y - b.y;
            const u = Math.abs(denom) > 1e-6 ? clamp((a.y - targetY) / denom, 0, 1) : 0;
            traced = [a.cx + (b.cx - a.cx) * u, targetY, a.cz + (b.cz - a.cz) * u];
            break;
          }
        }
      } else {
        const armVec = v3Sub(wr, sh);
        const armLenSq = Math.max(1e-8, armVec[0] * armVec[0] + armVec[1] * armVec[1] + armVec[2] * armVec[2]);
        const topPos: Vec3 = [top.cx, top.y, top.cz];
        const tTop = clamp(
          ((topPos[0] - sh[0]) * armVec[0] + (topPos[1] - sh[1]) * armVec[1] + (topPos[2] - sh[2]) * armVec[2]) / armLenSq,
          0.15,
          0.85,
        );
        const perpOffset = v3Sub(topPos, v3Lerp(sh, wr, tTop));
        const scale = clamp(midFrac / Math.max(tTop, 0.25), 0.35, 0.85);
        traced = v3Add(ideal, v3Scale(perpOffset, scale));
      }
      const armVec = v3Sub(wr, sh);
      const armLenSq = Math.max(1e-8, armVec[0] * armVec[0] + armVec[1] * armVec[1] + armVec[2] * armVec[2]);
      const tAlong = ((traced[0] - sh[0]) * armVec[0] + (traced[1] - sh[1]) * armVec[1] + (traced[2] - sh[2]) * armVec[2]) / armLenSq;
      const tClamped = clamp(tAlong, 0.44, 0.54);
      const perp = v3Sub(traced, v3Lerp(sh, wr, tAlong));
      const candidate = v3Add(v3Lerp(sh, wr, tClamped), perp);
      return isPointSupportedByGeometry(grid, candidate, grid.voxelSize * 2) ? candidate : ideal;
    };

    elbowL = fitAPoseElbow(shoulderL, wristL, sortedL);
    elbowR = fitAPoseElbow(shoulderR, wristR, sortedR);

    armAngleDegLeft = (Math.atan2(shoulderL[1] - wristL[1], Math.max(1e-4, wristL[0] - shoulderL[0])) * 180) / Math.PI;
    armAngleDegRight = (Math.atan2(shoulderR[1] - wristR[1], Math.max(1e-4, shoulderR[0] - wristR[0])) * 180) / Math.PI;

    // The shoulder is a shared attachment. Measure clearance below the armpit, where the arm must be independent.
    const distalGap = (slices: typeof sortedL, wristIndex: number): number =>
      Math.min(...slices.slice(Math.floor(wristIndex * 0.55), wristIndex + 1).map(slice => slice.gap));
    const worstArmGap = Math.min(distalGap(sortedL, wrIdxL), distalGap(sortedR, wrIdxR));
    // Check wrist clearance (hands must stay clear of thighs, not glued!)
    const wristGapL = sortedL[wrIdxL]!.gap;
    const wristGapR = sortedR[wrIdxR]!.gap;
    const minWristGap = Math.min(wristGapL, wristGapR);

    if (fusedHandThighDetected || minWristGap < 1.0 || worstArmGap < 1.0 ||
        (resolution === 96 && Math.min(minWristGap, worstArmGap) < 1.85)) {
      reasonCodes.push("fused_arm_torso");
      reasonCodes.push("fused_limb_gap");
    } else if (worstArmGap < 1.85 || minWristGap < 1.85) {
      needsFineVoxelGrid = true;
    }

    // Check arm angle band for A-pose (canonical 30–45°, allowable 15–74° with strict 3D air-gap clearance)
    if (
      armAngleDegLeft < 15 || armAngleDegLeft > 74 ||
      armAngleDegRight < 15 || armAngleDegRight > 74
    ) {
      reasonCodes.push("fused_arm_torso");
    } else if (botL.y < grid.minY + 0.30 * H || botR.y < grid.minY + 0.30 * H) {
      // Arm branch continues way down toward ankles -> fused sword/cape!
      reasonCodes.push("fused_weapon_or_garment");
    } else {
      detectedPose = "a-pose";
    }
  } else {
    // Neither clean T-pose nor clean separated A-pose arms detected!
    if (armTraceL.length < 3 || armTraceR.length < 3) {
      reasonCodes.push("missing_arm_branch");
    }
    reasonCodes.push("fused_arm_torso");
    reasonCodes.push("fused_limb_gap");
  }

  if (fusedWeaponDetected) {
    reasonCodes.push("fused_weapon_or_garment");
  }
  if (fusedHandThighDetected && !reasonCodes.includes("fused_arm_torso")) {
    reasonCodes.push("fused_arm_torso");
    reasonCodes.push("fused_limb_gap");
  }

  // 7. Bilateral limb length consistency check (~25% tolerance)
  const armLenL = v3Dist(shoulderL, elbowL) + v3Dist(elbowL, wristL);
  const armLenR = v3Dist(shoulderR, elbowR) + v3Dist(elbowR, wristR);
  const legLenL = v3Dist(pelvis, kneeL) + v3Dist(kneeL, ankleL);
  const legLenR = v3Dist(pelvis, kneeR) + v3Dist(kneeR, ankleR);
  const armSymDiff = Math.abs(armLenL - armLenR) / Math.max(armLenL, armLenR, 1e-4);
  const legSymDiff = Math.abs(legLenL - legLenR) / Math.max(legLenL, legLenR, 1e-4);
  const traceCountDiff =
    Math.max(armTraceL.length, armTraceR.length) >= 3
      ? Math.abs(armTraceL.length - armTraceR.length) / Math.max(armTraceL.length, armTraceR.length)
      : 0;
  const horizCountDiff =
    Math.max(armHorizL.length, armHorizR.length) >= 3
      ? Math.abs(armHorizL.length - armHorizR.length) / Math.max(armHorizL.length, armHorizR.length)
      : 0;
  if (armSymDiff > 0.25 || legSymDiff > 0.25 || traceCountDiff > 0.35 || horizCountDiff > 0.40) {
    reasonCodes.push("asymmetric_limbs");
  }
  if (armLenL < 0.16 * H || armLenR < 0.16 * H) {
    reasonCodes.push("missing_arm_branch");
  }
  if (armLenL > 0.56 * H || armLenR > 0.56 * H) {
    reasonCodes.push("fused_weapon_or_garment");
  }

  const landmarks: HumanoidLandmarks = {
    head,
    neck,
    pelvis,
    shoulderL,
    elbowL,
    wristL,
    kneeL,
    ankleL,
    shoulderR,
    elbowR,
    wristR,
    kneeR,
    ankleR,
  };

  const pins = options.landmarkOverrides;
  const canAssist = pins && detectedPose !== "unknown" &&
    reasonCodes.every(code => code === "aspect_out_of_band" || code === "asymmetric_limbs");
  const uniqueReasons = canAssist ? [] : [...new Set(reasonCodes)];
  if (uniqueReasons.length > 0) {
    // Non-humanoid aspect or missing branches => static-preview / needs-pins
    const isNonHumanoidShape =
      uniqueReasons.includes("aspect_out_of_band") &&
      (uniqueReasons.includes("fused_legs") || uniqueReasons.includes("missing_leg_branch")) &&
      (uniqueReasons.includes("fused_arm_torso") || uniqueReasons.includes("missing_arm_branch"));
    return {
      ok: false,
      status: isNonHumanoidShape ? "static-preview" : "needs-pins",
      reasonCodes: uniqueReasons,
      warnings,
      detectedPose: detectedPose === "unknown" ? "unknown" : detectedPose,
      needsFineVoxelGrid,
      armAngleDegLeft,
      armAngleDegRight,
      landmarks,
    };
  }

  // Deterministic bounded refinement: ensure bilateral Z consistency & valid non-crossing joint ordering
  const autoLandmarks: HumanoidLandmarks = {
    head,
    neck,
    pelvis,
    shoulderL: [Math.max(pelvis[0] + 0.06 * H, shoulderL[0]), shoulderL[1], shoulderL[2]],
    elbowL: [Math.max(shoulderL[0] + 0.03 * H, elbowL[0]), elbowL[1], elbowL[2]],
    wristL: [Math.max(elbowL[0] + 0.02 * H, wristL[0]), wristL[1], wristL[2]],
    kneeL: [Math.max(pelvis[0] + 0.03 * H, kneeL[0]), kneeL[1], kneeL[2]],
    ankleL: [Math.max(pelvis[0] + 0.03 * H, ankleL[0]), ankleL[1], ankleL[2]],
    shoulderR: [Math.min(pelvis[0] - 0.06 * H, shoulderR[0]), shoulderR[1], shoulderR[2]],
    elbowR: [Math.min(shoulderR[0] - 0.03 * H, elbowR[0]), elbowR[1], elbowR[2]],
    wristR: [Math.min(elbowR[0] - 0.02 * H, wristR[0]), wristR[1], wristR[2]],
    kneeR: [Math.min(pelvis[0] - 0.03 * H, kneeR[0]), kneeR[1], kneeR[2]],
    ankleR: [Math.min(pelvis[0] - 0.03 * H, ankleR[0]), ankleR[1], ankleR[2]],
  };
  const refined = canAssist ? applyLandmarkOverrides(autoLandmarks, pins, pelvis[0]) : autoLandmarks;

  if (canAssist) {
    const supported = Object.values(refined).every(pin =>
      Array.isArray(pin) && pin.length === 3 && [pin[0], pin[1], pin[2]].every(Number.isFinite) &&
      isPointSupportedByGeometry(grid, [pin[0], pin[1], pin[2]], 0.10 * H));
    const ordered = refined.head[1] > refined.neck[1] && refined.neck[1] > refined.pelvis[1] &&
      refined.kneeL[1] > refined.ankleL[1] && refined.kneeR[1] > refined.ankleR[1] &&
      refined.shoulderL[0] > refined.shoulderR[0] && refined.wristL[0] > refined.wristR[0] &&
      refined.kneeL[0] > refined.kneeR[0] && refined.ankleL[0] > refined.ankleR[0];
    if (!supported || !ordered) {
      return {
        ok: false, status: "needs-pins", reasonCodes: ["unsupported_seed"],
        warnings: [...warnings, "Landmark pins must be finite, ordered, and supported by the body."],
        detectedPose: "assisted", needsFineVoxelGrid, armAngleDegLeft, armAngleDegRight, landmarks: autoLandmarks,
      };
    }
    detectedPose = "assisted";
  }

  // Sanity check that elbow/knee/wrist/ankle segments have positive length
  if (
    v3Len(v3Sub(refined.elbowL, refined.shoulderL)) < 0.04 * H ||
    v3Len(v3Sub(refined.wristL, refined.elbowL)) < 0.04 * H ||
    v3Len(v3Sub(refined.elbowR, refined.shoulderR)) < 0.04 * H ||
    v3Len(v3Sub(refined.wristR, refined.elbowR)) < 0.04 * H ||
    v3Len(v3Sub(refined.kneeL, refined.pelvis)) < 0.08 * H ||
    v3Len(v3Sub(refined.ankleL, refined.kneeL)) < 0.08 * H ||
    v3Len(v3Sub(refined.kneeR, refined.pelvis)) < 0.08 * H ||
    v3Len(v3Sub(refined.ankleR, refined.kneeR)) < 0.08 * H
  ) {
    return {
      ok: false,
      status: "needs-pins",
      reasonCodes: ["unsupported_seed"],
      warnings,
      detectedPose,
      needsFineVoxelGrid,
      armAngleDegLeft,
      armAngleDegRight,
      landmarks: refined,
    };
  }

  const skeleton = buildFittedSkeletonFromLandmarks(refined, geo.heightMeters, geo.facingYawDeg, detectedPose);
  return {
    ok: true,
    status: "pass",
    reasonCodes: [],
    warnings,
    detectedPose,
    needsFineVoxelGrid,
    armAngleDegLeft,
    armAngleDegRight,
    landmarks: refined,
    skeleton,
  };
}
