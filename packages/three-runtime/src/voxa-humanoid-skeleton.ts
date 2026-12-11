/*
 * Browser-safe Voxa3D 52-bone humanoid skeleton topology recognizer for `@pressmake/three-runtime`.
 * Zero external dependencies so standalone game bundles and staged Desktop runtime compile cleanly.
 * Kept in strict byte-for-byte parity with `@pressmake/core`'s `voxa-humanoid-skeleton.ts`
 * (enforced by cross-package parity unit tests).
 */

/**
 * Strict topological & bind-pose recognizer for Voxa3D's 52-bone humanoid skeleton (`bone_0..bone_51`).
 *
 * Pure TypeScript with zero runtime dependencies so it can be shared in exact parity between
 * `@pressmake/core` (GLB inspection / intake / actor contract) and `@pressmake/three-runtime`
 * (SocketResolver / CharacterAnimationController / KartFleetArt / HumanoidPoseController).
 */

export const VOXA_HUMANOID_52_BONE_COUNT = 52;

/**
 * Exact parent bone index for each joint `bone_0..bone_51` in Voxa3D's rigged humanoid hierarchy.
 * `-1` marks the pelvis root (`bone_0`), whose scene-graph parent must lie outside `bone_0..bone_51`.
 *
 * - Spine/Head (6): `bone_0` (Hips) -> `1` (Spine) -> `2` (Spine1) -> `3` (Spine2/Chest) -> `4` (Neck) -> `5` (Head)
 * - Side A Arm + 5x3 Fingers (19): `bone_3` -> `6` (Shoulder) -> `7` (UpperArm) -> `8` (LowerArm) -> `9` (Hand)
 *   -> finger chains `10->11->12`, `13->14->15`, `16->17->18`, `19->20->21`, `22->23->24`
 * - Side B Arm + 5x3 Fingers (19): `bone_3` -> `25` (Shoulder) -> `26` (UpperArm) -> `27` (LowerArm) -> `28` (Hand)
 *   -> finger chains `29->30->31`, `32->33->34`, `35->36->37`, `38->39->40`, `41->42->43`
 * - Side A Leg (4): `bone_0` -> `44` (UpLeg) -> `45` (Leg) -> `46` (Foot) -> `47` (ToeBase)
 * - Side B Leg (4): `bone_0` -> `48` (UpLeg) -> `49` (Leg) -> `50` (Foot) -> `51` (ToeBase)
 */
export const VOXA_HUMANOID_52_EXPECTED_PARENT: readonly number[] = [
  // Spine / Head: 0..5
  -1, 0, 1, 2, 3, 4,
  // Side A Arm (6..9) + 5x3 fingers (10..24)
  3, 6, 7, 8,
  9, 10, 11,
  9, 13, 14,
  9, 16, 17,
  9, 19, 20,
  9, 22, 23,
  // Side B Arm (25..28) + 5x3 fingers (29..43)
  3, 25, 26, 27,
  28, 29, 30,
  28, 32, 33,
  28, 35, 36,
  28, 38, 39,
  28, 41, 42,
  // Side A Leg: 44..47
  0, 44, 45, 46,
  // Side B Leg: 48..51
  0, 48, 49, 50,
];

export type IndexedHumanoidCanonicalRole =
  | "hips"
  | "spine"
  | "spine1"
  | "spine2"
  | "neck"
  | "head"
  | "shoulder_l"
  | "upperarm_l"
  | "lowerarm_l"
  | "hand_l"
  | "shoulder_r"
  | "upperarm_r"
  | "lowerarm_r"
  | "hand_r"
  | "upleg_l"
  | "leg_l"
  | "foot_l"
  | "toe_l"
  | "upleg_r"
  | "leg_r"
  | "foot_r"
  | "toe_r";

/**
 * Maps each `IndexedHumanoidCanonicalRole` onto PressMake's canonical 36-bone humanoid naming
 * (`clavicle_l/r`, `thigh_l/r`, `calf_l/r`, etc.) used across `ActorContract.boneMap`,
 * `CharacterAnimationController`, and `HumanoidPoseController`.
 */
export const VOXA_ROLE_TO_PRESSMAKE_BONE: Readonly<Record<IndexedHumanoidCanonicalRole, string>> = {
  hips: "hips",
  spine: "spine",
  spine1: "spine1",
  spine2: "spine2",
  neck: "neck",
  head: "head",
  shoulder_l: "clavicle_l",
  upperarm_l: "upperarm_l",
  lowerarm_l: "lowerarm_l",
  hand_l: "hand_l",
  shoulder_r: "clavicle_r",
  upperarm_r: "upperarm_r",
  lowerarm_r: "lowerarm_r",
  hand_r: "hand_r",
  upleg_l: "thigh_l",
  leg_l: "calf_l",
  foot_l: "foot_l",
  toe_l: "toe_l",
  upleg_r: "thigh_r",
  leg_r: "calf_r",
  foot_r: "foot_r",
  toe_r: "toe_r",
};

export interface IndexedHumanoidBoneNodeInput {
  readonly name: string;
  /** Parent index into the same input array, or `null` / `-1` if root or outside this array. */
  readonly parentIndex: number | null;
  /** Optional local translation `[x, y, z]` (used when `worldMatrix` and `worldPosition` are omitted). */
  readonly translation?: readonly [number, number, number] | undefined;
  /** Optional local rotation quaternion `[x, y, z, w]` (used when `worldMatrix` is omitted). */
  readonly rotation?: readonly [number, number, number, number] | undefined;
  /** Optional local scale `[x, y, z]` (used when `worldMatrix` is omitted). */
  readonly scale?: readonly [number, number, number] | undefined;
  /** Optional precomputed skeleton-root or world-space position `[x, y, z]`. */
  readonly worldPosition?: readonly [number, number, number] | undefined;
  /** Optional precomputed 4x4 column-major world/skeleton-root matrix (16 finite numbers). */
  readonly worldMatrix?: readonly number[] | undefined;
  /**
   * Optional marker distinguishing skin joints from auxiliary scene nodes (e.g. `Armature`, meshes).
   * When any entry has `isJoint === true`, strict 52-bone membership is validated over the `isJoint === true` subset.
   */
  readonly isJoint?: boolean | undefined;
}

type Vec3 = [number, number, number];
type Mat4 = number[];

const IDENTITY_MAT4: readonly number[] = [
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
];

const INDEXED_BONE_RE = /^bone_(0|[1-9]\d*)$/i;

function parseIndexedBoneNumber(rawName: string): number | null {
  if (typeof rawName !== "string") return null;
  const trimmed = rawName.trim();
  const tail = trimmed.includes(":") ? trimmed.slice(trimmed.lastIndexOf(":") + 1).trim() : trimmed;
  const match = INDEXED_BONE_RE.exec(tail);
  if (!match) return null;
  const index = Number(match[1]);
  return Number.isSafeInteger(index) ? index : null;
}

function isFiniteVec3(v: readonly number[] | undefined): v is readonly [number, number, number] {
  return Boolean(
    v &&
    v.length >= 3 &&
    Number.isFinite(v[0]) &&
    Number.isFinite(v[1]) &&
    Number.isFinite(v[2]),
  );
}

function isFiniteQuat(q: readonly number[] | undefined): q is readonly [number, number, number, number] {
  return Boolean(
    q &&
    q.length >= 4 &&
    Number.isFinite(q[0]) &&
    Number.isFinite(q[1]) &&
    Number.isFinite(q[2]) &&
    Number.isFinite(q[3]),
  );
}

function isFiniteMat4(m: readonly number[] | undefined): m is readonly number[] {
  return Boolean(m && m.length === 16 && m.every(Number.isFinite));
}

function localMatrixFromTrs(node: IndexedHumanoidBoneNodeInput): Mat4 {
  const t = isFiniteVec3(node.translation) ? node.translation : ([0, 0, 0] as const);
  const rawQ = isFiniteQuat(node.rotation) ? node.rotation : ([0, 0, 0, 1] as const);
  const qLen = Math.hypot(rawQ[0], rawQ[1], rawQ[2], rawQ[3]);
  const [x, y, z, w] = qLen > 1e-12
    ? [rawQ[0] / qLen, rawQ[1] / qLen, rawQ[2] / qLen, rawQ[3] / qLen]
    : [0, 0, 0, 1];
  const [a, b, c] = isFiniteVec3(node.scale) ? node.scale : ([1, 1, 1] as const);
  return [
    a * (1 - 2 * (y * y + z * z)), a * 2 * (x * y + w * z), a * 2 * (x * z - w * y), 0,
    b * 2 * (x * y - w * z), b * (1 - 2 * (x * x + z * z)), b * 2 * (y * z + w * x), 0,
    c * 2 * (x * z + w * y), c * 2 * (y * z - w * x), c * (1 - 2 * (x * x + y * y)), 0,
    t[0], t[1], t[2], 1,
  ];
}

function multiplyMat4(parent: readonly number[], local: readonly number[]): Mat4 {
  const out = new Array<number>(16);
  for (let i = 0; i < 16; i++) {
    const row = i % 4;
    const col = i - row;
    out[i] =
      parent[row]! * local[col]! +
      parent[row + 4]! * local[col + 1]! +
      parent[row + 8]! * local[col + 2]! +
      parent[row + 12]! * local[col + 3]!;
  }
  return out;
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function add3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function len3(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

function normalize3(v: Vec3): Vec3 | null {
  const len = len3(v);
  if (!Number.isFinite(len) || len <= 1e-10) return null;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function projectOrthogonal(v: Vec3, axisUnit: Vec3): Vec3 {
  const d = dot3(v, axisUnit);
  return [v[0] - d * axisUnit[0], v[1] - d * axisUnit[1], v[2] - d * axisUnit[2]];
}

/**
 * Strictly validates that a bone list matches Voxa3D's exact 52-bone humanoid topology
 * (`bone_0..bone_51` with exact parent-child chains for spine/head, 2 arms + 10x3 finger chains,
 * and 2 legs), then determines left vs right handedness from bind-pose coordinates and facing
 * orientation (`up x forward = left` in right-handed coordinates).
 *
 * Fail-closed: returns an empty `Map` on any missing bone, extra joint, wrong parent edge,
 * duplicate bone index, non-finite transform, or degenerate lateral layout.
 */
export function resolveIndexedHumanoid52BoneMap(
  nodes: readonly IndexedHumanoidBoneNodeInput[],
): Map<string, IndexedHumanoidCanonicalRole> {
  const empty = new Map<string, IndexedHumanoidCanonicalRole>();
  if (!Array.isArray(nodes) || nodes.length < VOXA_HUMANOID_52_BONE_COUNT) {
    return empty;
  }

  const hasJointFlags = nodes.some((n) => n.isJoint === true);
  const jointInputIndices: number[] = [];
  for (let i = 0; i < nodes.length; i++) {
    if (!hasJointFlags || nodes[i]!.isJoint === true) {
      jointInputIndices.push(i);
    }
  }
  if (jointInputIndices.length !== VOXA_HUMANOID_52_BONE_COUNT) {
    return empty;
  }

  // 1. Validate exact 1-to-1 coverage of `bone_0..bone_51`.
  const inputIndexByBoneNum = new Int32Array(VOXA_HUMANOID_52_BONE_COUNT).fill(-1);
  const boneNumByInputIndex = new Map<number, number>();
  for (const inputIdx of jointInputIndices) {
    const boneNum = parseIndexedBoneNumber(nodes[inputIdx]!.name);
    if (boneNum === null || boneNum < 0 || boneNum >= VOXA_HUMANOID_52_BONE_COUNT) {
      return empty;
    }
    if (inputIndexByBoneNum[boneNum] !== -1) {
      return empty;
    }
    inputIndexByBoneNum[boneNum] = inputIdx;
    boneNumByInputIndex.set(inputIdx, boneNum);
  }
  for (let boneNum = 0; boneNum < VOXA_HUMANOID_52_BONE_COUNT; boneNum++) {
    if (inputIndexByBoneNum[boneNum] === -1) return empty;
  }

  // 2. Strictly validate all 52 parent-child hierarchy edges.
  for (let boneNum = 0; boneNum < VOXA_HUMANOID_52_BONE_COUNT; boneNum++) {
    const inputIdx = inputIndexByBoneNum[boneNum]!;
    const rawParent = nodes[inputIdx]!.parentIndex;
    const parentInputIdx =
      typeof rawParent === "number" && Number.isSafeInteger(rawParent) && rawParent >= 0 && rawParent < nodes.length
        ? rawParent
        : null;
    const expectedParentBone = VOXA_HUMANOID_52_EXPECTED_PARENT[boneNum]!;
    if (expectedParentBone === -1) {
      // Root `bone_0` must NOT be parented under any joint in `bone_0..bone_51`.
      if (parentInputIdx !== null && boneNumByInputIndex.has(parentInputIdx)) {
        return empty;
      }
    } else {
      if (parentInputIdx === null) return empty;
      if (boneNumByInputIndex.get(parentInputIdx) !== expectedParentBone) {
        return empty;
      }
    }
  }

  // 3. Resolve world / skeleton-root positions and root basis matrix for bind-pose handedness.
  const worldMatCache = new Map<number, Mat4>();
  const visiting = new Set<number>();
  const computeWorldMatrix = (idx: number): Mat4 | null => {
    const cached = worldMatCache.get(idx);
    if (cached) return cached;
    if (visiting.has(idx)) return null;
    const node = nodes[idx];
    if (!node) return null;
    if (isFiniteMat4(node.worldMatrix)) {
      const copy: Mat4 = [...node.worldMatrix];
      worldMatCache.set(idx, copy);
      return copy;
    }
    visiting.add(idx);
    const rawParent = node.parentIndex;
    const parentIdx =
      typeof rawParent === "number" && Number.isSafeInteger(rawParent) && rawParent >= 0 && rawParent < nodes.length
        ? rawParent
        : null;
    let parentMat: readonly number[] = IDENTITY_MAT4;
    if (parentIdx !== null) {
      const resolvedParent = computeWorldMatrix(parentIdx);
      if (!resolvedParent) {
        visiting.delete(idx);
        return null;
      }
      parentMat = resolvedParent;
    }
    visiting.delete(idx);
    const mat = multiplyMat4(parentMat, localMatrixFromTrs(node));
    if (!mat.every(Number.isFinite)) return null;
    worldMatCache.set(idx, mat);
    return mat;
  };

  const positions: Vec3[] = new Array(VOXA_HUMANOID_52_BONE_COUNT);
  let rootForwardFallback: Vec3 = [0, 0, 1];
  for (let boneNum = 0; boneNum < VOXA_HUMANOID_52_BONE_COUNT; boneNum++) {
    const inputIdx = inputIndexByBoneNum[boneNum]!;
    const node = nodes[inputIdx]!;
    if (isFiniteMat4(node.worldMatrix)) {
      positions[boneNum] = [node.worldMatrix[12]!, node.worldMatrix[13]!, node.worldMatrix[14]!];
      if (boneNum === 0) {
        rootForwardFallback = [node.worldMatrix[8]!, node.worldMatrix[9]!, node.worldMatrix[10]!];
      }
    } else if (isFiniteVec3(node.worldPosition)) {
      positions[boneNum] = [node.worldPosition[0], node.worldPosition[1], node.worldPosition[2]];
      if (boneNum === 0 && isFiniteQuat(node.rotation)) {
        const m = localMatrixFromTrs(node);
        rootForwardFallback = [m[8]!, m[9]!, m[10]!];
      }
    } else {
      const mat = computeWorldMatrix(inputIdx);
      if (!mat) return empty;
      positions[boneNum] = [mat[12]!, mat[13]!, mat[14]!];
      if (boneNum === 0) {
        rootForwardFallback = [mat[8]!, mat[9]!, mat[10]!];
      }
    }
  }

  const p0 = positions[0]!;
  const p3 = positions[3]!;
  const p5 = positions[5]!;
  const p6 = positions[6]!;
  const p7 = positions[7]!;
  const p25 = positions[25]!;
  const p26 = positions[26]!;
  const p44 = positions[44]!;
  const p45 = positions[45]!;
  const p46 = positions[46]!;
  const p47 = positions[47]!;
  const p48 = positions[48]!;
  const p49 = positions[49]!;
  const p50 = positions[50]!;
  const p51 = positions[51]!;

  const bodyScale = Math.max(
    len3(sub3(p5, p0)),
    len3(sub3(p3, p0)),
    len3(sub3(p7, p26)),
    len3(sub3(p6, p25)),
    len3(sub3(p44, p48)),
  );
  if (!Number.isFinite(bodyScale) || bodyScale <= 1e-6) {
    return empty;
  }

  // 4. Determine right-handed `(up, forward, left)` frame in bind coordinates.
  const up =
    normalize3(sub3(p5, p0)) ??
    normalize3(sub3(p3, p0)) ??
    ([0, 1, 0] as Vec3);

  // Primary forward signal: average anatomical foot -> toe direction orthogonalized against `up`.
  const footToToeSum = add3(sub3(p47, p46), sub3(p51, p50));
  const footFwdOrtho = projectOrthogonal(footToToeSum, up);
  let forward: Vec3 | null = null;
  if (len3(footFwdOrtho) > bodyScale * 0.02) {
    forward = normalize3(footFwdOrtho);
  }
  if (!forward) {
    forward = normalize3(projectOrthogonal(rootForwardFallback, up));
  }
  if (!forward) {
    forward =
      normalize3(projectOrthogonal([0, 0, 1], up)) ??
      normalize3(projectOrthogonal([0, -1, 0], up));
  }
  if (!forward) return empty;

  // In right-handed coordinates (+Y up, +Z forward), `up x forward = (+1, 0, 0)` = character LEFT.
  const leftAxis = normalize3(cross3(up, forward));
  if (!leftAxis) return empty;

  const lateralEps = bodyScale * 1e-4;
  let armLateral = dot3(sub3(p6, p25), leftAxis);
  if (Math.abs(armLateral) <= lateralEps) {
    armLateral = dot3(sub3(p7, p26), leftAxis);
  }
  let legLateral = dot3(sub3(p44, p48), leftAxis);
  if (Math.abs(legLateral) <= lateralEps) {
    legLateral = dot3(sub3(p45, p49), leftAxis);
  }

  const hasArmSignal = Math.abs(armLateral) > lateralEps;
  const hasLegSignal = Math.abs(legLateral) > lateralEps;
  if (!hasArmSignal && !hasLegSignal) {
    return empty;
  }

  const armASide: "l" | "r" = hasArmSignal ? (armLateral > 0 ? "l" : "r") : (legLateral > 0 ? "l" : "r");
  const armBSide: "l" | "r" = armASide === "l" ? "r" : "l";
  const legASide: "l" | "r" = hasLegSignal ? (legLateral > 0 ? "l" : "r") : armASide;
  const legBSide: "l" | "r" = legASide === "l" ? "r" : "l";

  const out = new Map<string, IndexedHumanoidCanonicalRole>();
  const assign = (boneNum: number, role: IndexedHumanoidCanonicalRole): void => {
    const rawName = nodes[inputIndexByBoneNum[boneNum]!]!.name;
    out.set(rawName, role);
  };

  assign(0, "hips");
  assign(1, "spine");
  assign(2, "spine1");
  assign(3, "spine2");
  assign(4, "neck");
  assign(5, "head");

  assign(6, `shoulder_${armASide}`);
  assign(7, `upperarm_${armASide}`);
  assign(8, `lowerarm_${armASide}`);
  assign(9, `hand_${armASide}`);

  assign(25, `shoulder_${armBSide}`);
  assign(26, `upperarm_${armBSide}`);
  assign(27, `lowerarm_${armBSide}`);
  assign(28, `hand_${armBSide}`);

  assign(44, `upleg_${legASide}`);
  assign(45, `leg_${legASide}`);
  assign(46, `foot_${legASide}`);
  assign(47, `toe_${legASide}`);

  assign(48, `upleg_${legBSide}`);
  assign(49, `leg_${legBSide}`);
  assign(50, `foot_${legBSide}`);
  assign(51, `toe_${legBSide}`);

  return out;
}
