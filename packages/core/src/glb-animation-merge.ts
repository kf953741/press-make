import {
  Accessor,
  Document,
  Logger,
  PropertyType,
  type Node as GltfNode,
} from "@gltf-transform/core";
import { prune, unpartition } from "@gltf-transform/functions";
import { DRACO_EXTENSION } from "./glb.js";
import {
  createConfiguredNodeIO,
  readOptimizationDocument,
  validateOptimizationGeometry,
} from "./glb-wasm-optimizer.js";
import { MESHOPT_EXTENSIONS } from "./gltf-accessors.js";

export interface GlbAnimationClipDonor {
  readonly clipName: string;
  readonly bytes: Uint8Array;
}

export interface CloudRigGlbMetadata {
  readonly provider?: string | undefined;
  readonly rigTaskId?: string | undefined;
  readonly rigVersionId?: string | undefined;
  readonly clipMap?: Readonly<Record<string, string>> | undefined;
}

export interface MergeGlbAnimationsOptions {
  readonly baseRiggedBytes: Uint8Array;
  readonly donors: readonly GlbAnimationClipDonor[];
  readonly replaceExistingAnimations?: boolean | undefined;
  /**
   * When true, locks horizontal X/Z translation on skeleton root / hips animation tracks
   * to the base bind-pose horizontal origin `(baseRootRestX, baseRootRestZ)` after `donor -> base`
   * Armature similarity conversion, while preserving vertical Y motion (bob/crouch/jump) and all limb rotations.
   * Defaults to `false` for backward compatibility.
   */
  readonly lockHorizontalRootMotion?: boolean | undefined;
  readonly cloudRigMetadata?: CloudRigGlbMetadata | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface MergeGlbAnimationsResult {
  readonly bytes: Uint8Array;
  readonly clipNames: readonly string[];
  readonly mergedCount: number;
}

const HIPS_BONE_KEYS = new Set([
  "hips",
  "hip",
  "pelvis",
  "mixamorighips",
  "ccbasepelvis",
  "bip01pelvis",
  "jbipchips",
]);

function isHipsBoneName(name: string): boolean {
  return HIPS_BONE_KEYS.has(cleanBoneKey(name));
}

function cleanBoneKey(name: string): string {
  const withoutNs = name.includes(":")
    ? name.slice(name.lastIndexOf(":") + 1)
    : name.includes("|")
      ? name.slice(name.lastIndexOf("|") + 1)
      : name;
  return withoutNs.toLowerCase().replace(/[^a-z0-9]/g, "");
}

type Vec3 = [number, number, number];
type Quat = [number, number, number, number];

function quatNormalize(q: Quat): Quat {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (len < 1e-12) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

function quatMultiplyRaw(a: Quat, b: Quat): Quat {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

function quatMultiply(a: Quat, b: Quat): Quat {
  return quatNormalize(quatMultiplyRaw(a, b));
}

function quatConjugate(q: Quat): Quat {
  return [-q[0], -q[1], -q[2], q[3]];
}

function rotateVecByQuat(v: Vec3, q: Quat): Vec3 {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const ix = qw * v[0] + qy * v[2] - qz * v[1];
  const iy = qw * v[1] + qz * v[0] - qx * v[2];
  const iz = qw * v[2] + qx * v[1] - qy * v[0];
  const iw = -qx * v[0] - qy * v[1] - qz * v[2];
  return [
    ix * qw + iw * -qx + iy * -qz - iz * -qy,
    iy * qw + iw * -qy + iz * -qx - ix * -qz,
    iz * qw + iw * -qz + ix * -qy - iy * -qx,
  ];
}

function quatToMat4(q: Quat, t: Vec3, scale: number): Float32Array {
  const [x, y, z, w] = quatNormalize(q);
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;
  const m = new Float32Array(16);
  m[0] = (1 - 2 * (yy + zz)) * scale;
  m[1] = 2 * (xy + wz) * scale;
  m[2] = 2 * (xz - wy) * scale;
  m[4] = 2 * (xy - wz) * scale;
  m[5] = (1 - 2 * (xx + zz)) * scale;
  m[6] = 2 * (yz + wx) * scale;
  m[8] = 2 * (xz + wy) * scale;
  m[9] = 2 * (yz - wx) * scale;
  m[10] = (1 - 2 * (xx + yy)) * scale;
  m[12] = t[0];
  m[13] = t[1];
  m[14] = t[2];
  m[15] = 1;
  return m;
}

function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]!, b1 = b[col * 4 + 1]!, b2 = b[col * 4 + 2]!, b3 = b[col * 4 + 3]!;
    out[col * 4] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

function isUniformScale(s: readonly [number, number, number]): boolean {
  const maxAbs = Math.max(Math.abs(s[0]), Math.abs(s[1]), Math.abs(s[2]));
  const minAbs = Math.min(Math.abs(s[0]), Math.abs(s[1]), Math.abs(s[2]));
  return (maxAbs - minAbs) <= 1e-3 * Math.max(1, maxAbs) && s[0] > 0 && s[1] > 0 && s[2] > 0;
}

interface AncestorSimilarityTransform {
  readonly translation: Vec3;
  readonly rotation: Quat;
  readonly scale: number;
  readonly uniformScale: boolean;
}

function getAncestorSimilarityTransform(
  node: GltfNode,
  parentMap: Map<GltfNode, GltfNode | null>,
): AncestorSimilarityTransform {
  const chain: GltfNode[] = [];
  const seen = new Set<GltfNode>();
  for (let cur = parentMap.get(node) ?? null; cur && !seen.has(cur); cur = parentMap.get(cur) ?? null) {
    seen.add(cur);
    chain.push(cur);
  }
  chain.reverse();
  let t: Vec3 = [0, 0, 0];
  let r: Quat = [0, 0, 0, 1];
  let s = 1;
  let uniformScale = true;
  for (const anc of chain) {
    const at = anc.getTranslation();
    const ar = quatNormalize(anc.getRotation() as Quat);
    const as = anc.getScale();
    if (!isUniformScale(as)) uniformScale = false;
    const avgScale = (Math.abs(as[0]) + Math.abs(as[1]) + Math.abs(as[2])) / 3;
    const scaledT = rotateVecByQuat([at[0] * s, at[1] * s, at[2] * s], r);
    t = [t[0] + scaledT[0], t[1] + scaledT[1], t[2] + scaledT[2]];
    r = quatMultiply(r, ar);
    s *= avgScale > 1e-8 ? avgScale : 1;
  }
  return { translation: t, rotation: r, scale: s, uniformScale };
}

function findSkeletonRootNodes(
  doc: Document,
  parentMap: Map<GltfNode, GltfNode | null>,
): Set<GltfNode> {
  const joints = new Set<GltfNode>();
  for (const skin of doc.getRoot().listSkins()) {
    for (const joint of skin.listJoints()) joints.add(joint);
  }
  const roots = new Set<GltfNode>();
  for (const joint of joints) {
    const parent = parentMap.get(joint) ?? null;
    if (!parent || !joints.has(parent)) {
      roots.add(joint);
    }
  }
  return roots;
}

function buildParentMap(doc: Document): Map<GltfNode, GltfNode | null> {
  const parentMap = new Map<GltfNode, GltfNode | null>();
  for (const node of doc.getRoot().listNodes()) {
    if (!parentMap.has(node)) parentMap.set(node, null);
    for (const child of node.listChildren()) {
      parentMap.set(child, node);
    }
  }
  return parentMap;
}

function getAncestorNormChain(node: GltfNode, parentMap: Map<GltfNode, GltfNode | null>): string[] {
  const chain: string[] = [];
  let cur = parentMap.get(node) ?? null;
  const seen = new Set<GltfNode>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const norm = cleanBoneKey(cur.getName().trim());
    if (norm) chain.push(norm);
    cur = parentMap.get(cur) ?? null;
  }
  return chain;
}

function isNodeAncestor(
  candidateAncestor: GltfNode,
  node: GltfNode,
  parentMap: Map<GltfNode, GltfNode | null>,
): boolean {
  let cur = parentMap.get(node) ?? null;
  const seen = new Set<GltfNode>();
  while (cur && !seen.has(cur)) {
    if (cur === candidateAncestor) return true;
    seen.add(cur);
    cur = parentMap.get(cur) ?? null;
  }
  return false;
}

function buildSkinIbmByNode(doc: Document): Map<GltfNode, Float32Array> {
  const byNode = new Map<GltfNode, Float32Array>();
  for (const skin of doc.getRoot().listSkins()) {
    const joints = skin.listJoints();
    const ibmArr = skin.getInverseBindMatrices()?.getArray();
    if (!ibmArr || ibmArr.length < joints.length * 16) continue;
    for (let i = 0; i < joints.length; i++) {
      const joint = joints[i];
      if (!joint || byNode.has(joint)) continue;
      const mat = new Float32Array(16);
      for (let k = 0; k < 16; k++) {
        mat[k] = Number(ibmArr[i * 16 + k]);
      }
      byNode.set(joint, mat);
    }
  }
  return byNode;
}

function quatAngleDiff(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): number {
  const lenA = Math.hypot(a[0], a[1], a[2], a[3]) || 1;
  const lenB = Math.hypot(b[0], b[1], b[2], b[3]) || 1;
  const dot = Math.min(
    1,
    Math.abs(
      (a[0] / lenA) * (b[0] / lenB) +
        (a[1] / lenA) * (b[1] / lenB) +
        (a[2] / lenA) * (b[2] / lenB) +
        (a[3] / lenA) * (b[3] / lenB),
    ),
  );
  return 2 * Math.acos(dot);
}

function assertNodeLocalRotationScaleCompatible(
  donorNode: GltfNode,
  baseNode: GltfNode,
  label: string,
  clipLabel: string,
): void {
  const dq = donorNode.getRotation();
  const bq = baseNode.getRotation();
  if (quatAngleDiff(dq, bq) > 0.05) {
    throw new Error(
      `Donor clip "${clipLabel}" bind-pose rotation/axis mismatch on ${label} "${donorNode.getName()}"`,
    );
  }
  const ds = donorNode.getScale();
  const bs = baseNode.getScale();
  for (let k = 0; k < 3; k++) {
    const dv = ds[k]!;
    const bv = bs[k]!;
    if (Math.abs(dv - bv) > 1e-3 * Math.max(1, Math.abs(dv), Math.abs(bv))) {
      throw new Error(
        `Donor clip "${clipLabel}" bind-pose scale mismatch on ${label} "${donorNode.getName()}"`,
      );
    }
  }
}

function ibmMatricesCompatible(
  donorIbm: Float32Array,
  expectedIbm: Float32Array,
): boolean {
  for (let i = 0; i < 16; i++) {
    const a = donorIbm[i]!;
    const b = expectedIbm[i]!;
    const isTranslationCol = i === 12 || i === 13 || i === 14;
    const tol = isTranslationCol
      ? Math.max(0.01, 0.02 * Math.max(Math.abs(a), Math.abs(b)))
      : 0.02;
    if (Math.abs(a - b) > tol) return false;
  }
  return true;
}

interface SkeletonRootTransform {
  readonly rootBase: GltfNode;
  readonly rootDonor: GltfNode;
  readonly hasRootMismatch: boolean;
  readonly hasAncestorUniformTransform: boolean;
  readonly relRot: Quat;
  readonly relScale: number;
  readonly relTrans: Vec3;
  readonly hasRootTranslationChannel: boolean;
}

function assertBindPoseSpatialCompatibility(
  donorNode: GltfNode,
  baseNode: GltfNode,
  donorIbm: Float32Array | undefined,
  baseIbm: Float32Array | undefined,
  clipLabel: string,
  rootTransform: SkeletonRootTransform,
  isRootTarget: boolean,
): void {
  if (!rootTransform.hasRootMismatch) {
    assertNodeLocalRotationScaleCompatible(donorNode, baseNode, "node", clipLabel);
    const dt = donorNode.getTranslation();
    const bt = baseNode.getTranslation();
    const dist = Math.hypot(dt[0] - bt[0], dt[1] - bt[1], dt[2] - bt[2]);
    const transTol = Math.max(
      1e-3,
      1e-2 * Math.max(Math.hypot(dt[0], dt[1], dt[2]), Math.hypot(bt[0], bt[1], bt[2])),
    );
    if (dist > transTol) {
      throw new Error(
        `Donor clip "${clipLabel}" bind-pose local translation mismatch on node "${donorNode.getName()}"`,
      );
    }
    if (donorIbm && baseIbm && !ibmMatricesCompatible(donorIbm, baseIbm)) {
      throw new Error(
        `Donor clip "${clipLabel}" inverseBindMatrices space mismatch on node "${donorNode.getName()}"`,
      );
    }
    return;
  }

  const dq = donorNode.getRotation() as Quat;
  const bq = baseNode.getRotation() as Quat;
  const effectiveDonorRot = isRootTarget ? quatMultiply(rootTransform.relRot, dq) : dq;
  if (quatAngleDiff(effectiveDonorRot, bq) > 0.05) {
    throw new Error(
      `Donor clip "${clipLabel}" bind-pose rotation/axis mismatch on node "${donorNode.getName()}"`,
    );
  }
  const ds = donorNode.getScale();
  const bs = baseNode.getScale();
  for (let k = 0; k < 3; k++) {
    const dv = ds[k]!;
    const bv = bs[k]!;
    if (Math.abs(dv - bv) > 1e-3 * Math.max(1, Math.abs(dv), Math.abs(bv))) {
      throw new Error(
        `Donor clip "${clipLabel}" bind-pose scale mismatch on node "${donorNode.getName()}"`,
      );
    }
  }

  if (!isRootTarget || !rootTransform.hasRootTranslationChannel) {
    const dt = donorNode.getTranslation();
    const bt = baseNode.getTranslation();
    const scaledT: Vec3 = [
      dt[0] * rootTransform.relScale,
      dt[1] * rootTransform.relScale,
      dt[2] * rootTransform.relScale,
    ];
    const mappedDt: Vec3 = isRootTarget
      ? (() => {
          const rv = rotateVecByQuat(scaledT, rootTransform.relRot);
          return [
            rv[0] + rootTransform.relTrans[0],
            rv[1] + rootTransform.relTrans[1],
            rv[2] + rootTransform.relTrans[2],
          ];
        })()
      : scaledT;
    const dist = Math.hypot(mappedDt[0] - bt[0], mappedDt[1] - bt[1], mappedDt[2] - bt[2]);
    const transTol = Math.max(
      1e-3,
      1e-2 * Math.max(Math.hypot(mappedDt[0], mappedDt[1], mappedDt[2]), Math.hypot(bt[0], bt[1], bt[2])),
    );
    if (dist > transTol) {
      throw new Error(
        `Donor clip "${clipLabel}" bind-pose local translation mismatch on node "${donorNode.getName()}"`,
      );
    }
  }

  if (donorIbm && baseIbm) {
    const invScale = rootTransform.relScale > 1e-8 ? 1 / rootTransform.relScale : 1;
    const relMat = quatToMat4(rootTransform.relRot, rootTransform.relTrans, rootTransform.relScale);
    const invScaleMat = quatToMat4([0, 0, 0, 1], [0, 0, 0], invScale);
    const expectedArmatureLocalIbm = mat4Multiply(invScaleMat, mat4Multiply(baseIbm, relMat));
    if (!ibmMatricesCompatible(donorIbm, baseIbm) && !ibmMatricesCompatible(donorIbm, expectedArmatureLocalIbm)) {
      throw new Error(
        `Donor clip "${clipLabel}" inverseBindMatrices space mismatch on node "${donorNode.getName()}"`,
      );
    }
  }
}

interface ResolvedDonorMapping {
  readonly nodeMap: Map<GltfNode, GltfNode>;
  readonly rootTransformByBaseNode: ReadonlyMap<GltfNode, SkeletonRootTransform>;
  readonly baseSkeletonRoots: ReadonlySet<GltfNode>;
  readonly baseParentMap: ReadonlyMap<GltfNode, GltfNode | null>;
}

function buildStrictBaseNodeResolver(baseDoc: Document) {
  const baseNodes = baseDoc.getRoot().listNodes();
  const baseParentMap = buildParentMap(baseDoc);
  const baseSkeletonRoots = findSkeletonRootNodes(baseDoc, baseParentMap);
  const baseSkinJointSet = new Set<GltfNode>();
  for (const skin of baseDoc.getRoot().listSkins()) {
    for (const joint of skin.listJoints()) baseSkinJointSet.add(joint);
  }
  const baseSkinIbmByNode = buildSkinIbmByNode(baseDoc);

  const byExact = new Map<string, GltfNode[]>();
  const byNorm = new Map<string, GltfNode[]>();
  const baseIndex = new Map<GltfNode, number>();

  baseNodes.forEach((node, idx) => {
    baseIndex.set(node, idx);
    const raw = node.getName().trim();
    if (!raw) return;
    const exactList = byExact.get(raw);
    if (exactList) exactList.push(node);
    else byExact.set(raw, [node]);

    const norm = cleanBoneKey(raw);
    if (!norm) return;
    const normList = byNorm.get(norm);
    if (normList) normList.push(node);
    else byNorm.set(norm, [node]);
  });

  return (
    donorDoc: Document,
    donorTargets: ReadonlySet<GltfNode>,
    sourceChannels: readonly ReturnType<ReturnType<Document["createAnimation"]>["listChannels"]>[number][],
    clipLabel: string,
  ): ResolvedDonorMapping => {
    const donorParentMap = buildParentMap(donorDoc);
    const donorSkeletonRoots = findSkeletonRootNodes(donorDoc, donorParentMap);
    const donorSkinJointSet = new Set<GltfNode>();
    for (const skin of donorDoc.getRoot().listSkins()) {
      for (const joint of skin.listJoints()) donorSkinJointSet.add(joint);
    }
    const donorSkinIbmByNode = buildSkinIbmByNode(donorDoc);

    const map = new Map<GltfNode, GltfNode>();
    const reverseMap = new Map<GltfNode, GltfNode>();

    for (const donorNode of donorTargets) {
      const raw = donorNode.getName().trim();
      const norm = cleanBoneKey(raw);
      if (!raw || !norm) {
        throw new Error(`Donor clip "${clipLabel}" targets an unnamed node`);
      }

      const exactCandidates = byExact.get(raw) ?? [];
      let candidates = exactCandidates.length > 0 ? exactCandidates : (byNorm.get(norm) ?? []);
      if (candidates.length === 0) {
        throw new Error(
          `Donor clip "${clipLabel}" references unmappable target node "${raw}"`,
        );
      }

      if (donorSkinJointSet.size > 0 && baseSkinJointSet.size > 0) {
        const donorIsJoint = donorSkinJointSet.has(donorNode);
        candidates = candidates.filter((c) => baseSkinJointSet.has(c) === donorIsJoint);
        if (candidates.length === 0) {
          throw new Error(
            `Donor clip "${clipLabel}" target node "${raw}" has incompatible joint role with base skeleton`,
          );
        }
      } else if (candidates.length > 1 && baseSkinJointSet.size > 0) {
        const jointsOnly = candidates.filter((c) => baseSkinJointSet.has(c));
        if (jointsOnly.length > 0) candidates = jointsOnly;
      }

      if (candidates.length > 1) {
        const donorChain = getAncestorNormChain(donorNode, donorParentMap);
        for (let depth = 0; depth < donorChain.length && candidates.length > 1; depth++) {
          const expectedAnc = donorChain[depth]!;
          const narrowed = candidates.filter(
            (c) => getAncestorNormChain(c, baseParentMap)[depth] === expectedAnc,
          );
          if (narrowed.length > 0) candidates = narrowed;
        }
      }

      if (candidates.length !== 1) {
        throw new Error(
          `Donor clip "${clipLabel}" has ambiguous target node "${raw}" (${candidates.length} candidates)`,
        );
      }

      const chosen = candidates[0]!;
      const existingDonor = reverseMap.get(chosen);
      if (existingDonor && existingDonor !== donorNode) {
        throw new Error(
          `Donor clip "${clipLabel}" maps multiple nodes ("${existingDonor.getName()}" and "${raw}") onto base node "${chosen.getName()}"`,
        );
      }
      map.set(donorNode, chosen);
      reverseMap.set(chosen, donorNode);
    }

    // Resolve each mapped node's owning skeleton/subtree root independently so multiple skeletons or
    // animated root hierarchies under distinct parent containers never contaminate each other's scale/rotation.
    const findOwningRootPair = (
      donorNode: GltfNode,
      baseNode: GltfNode,
    ): { rootBase: GltfNode; rootDonor: GltfNode } => {
      let curBase = baseNode;
      let curDonor: GltfNode | null = donorNode;
      const seenBase = new Set<GltfNode>();

      if (baseSkinJointSet.has(baseNode)) {
        while (!seenBase.has(curBase) && !baseSkeletonRoots.has(curBase)) {
          seenBase.add(curBase);
          const nextBase = baseParentMap.get(curBase) ?? null;
          if (!nextBase || !baseSkinJointSet.has(nextBase)) break;
          curBase = nextBase;
          curDonor = reverseMap.get(curBase) ?? (curDonor ? (donorParentMap.get(curDonor) ?? null) : null);
        }
      } else {
        while (!seenBase.has(curBase)) {
          seenBase.add(curBase);
          const nextBase = baseParentMap.get(curBase) ?? null;
          if (!nextBase) break;
          if (baseSkinJointSet.has(nextBase)) {
            curBase = nextBase;
            curDonor = reverseMap.get(curBase) ?? (curDonor ? (donorParentMap.get(curDonor) ?? null) : null);
            while (!seenBase.has(curBase) && !baseSkeletonRoots.has(curBase)) {
              seenBase.add(curBase);
              const jointParent = baseParentMap.get(curBase) ?? null;
              if (!jointParent || !baseSkinJointSet.has(jointParent)) break;
              curBase = jointParent;
              curDonor = reverseMap.get(curBase) ?? (curDonor ? (donorParentMap.get(curDonor) ?? null) : null);
            }
            break;
          }
          if (!reverseMap.has(nextBase)) break;
          curBase = nextBase;
          curDonor = reverseMap.get(curBase) ?? (curDonor ? (donorParentMap.get(curDonor) ?? null) : null);
        }
      }

      let rootDonor = reverseMap.get(curBase) ?? curDonor;
      const rootBaseNorm = cleanBoneKey(curBase.getName().trim());
      if (
        !rootDonor ||
        (rootBaseNorm && cleanBoneKey(rootDonor.getName().trim()) !== rootBaseNorm)
      ) {
        let walkDonor: GltfNode | null = donorNode;
        const seenDonor = new Set<GltfNode>();
        let matchedByName: GltfNode | null = null;
        let matchedBySkeletonRoot: GltfNode | null = null;
        while (walkDonor && !seenDonor.has(walkDonor)) {
          seenDonor.add(walkDonor);
          if (rootBaseNorm && cleanBoneKey(walkDonor.getName().trim()) === rootBaseNorm) {
            matchedByName = walkDonor;
            break;
          }
          if (donorSkeletonRoots.has(walkDonor)) {
            matchedBySkeletonRoot = walkDonor;
          }
          walkDonor = donorParentMap.get(walkDonor) ?? null;
        }
        rootDonor = matchedByName ?? matchedBySkeletonRoot ?? rootDonor ?? donorNode;
      }

      return { rootBase: curBase, rootDonor };
    };

    const rootPairByBaseNode = new Map<GltfNode, { rootBase: GltfNode; rootDonor: GltfNode }>();
    const membersByRootBase = new Map<GltfNode, { rootDonor: GltfNode; members: Array<[GltfNode, GltfNode]> }>();
    for (const [dNode, bNode] of map.entries()) {
      const pair = findOwningRootPair(dNode, bNode);
      rootPairByBaseNode.set(bNode, pair);
      let group = membersByRootBase.get(pair.rootBase);
      if (!group) {
        group = { rootDonor: pair.rootDonor, members: [] };
        membersByRootBase.set(pair.rootBase, group);
      }
      group.members.push([dNode, bNode]);
    }

    const rootsWithTranslationChannel = new Set<GltfNode>();
    for (const ch of sourceChannels) {
      if (ch.getTargetPath() !== "translation") continue;
      const dNode = ch.getTargetNode();
      const bNode = dNode ? map.get(dNode) : undefined;
      if (!bNode) continue;
      const owner = rootPairByBaseNode.get(bNode);
      if (owner && bNode === owner.rootBase) {
        rootsWithTranslationChannel.add(owner.rootBase);
      }
    }

    // Compute per-skeleton relative similarity transform strictly from ancestor world transforms
    // and bind-pose/IBM evidence (NEVER from animation keyframe values!).
    const transformByRootBase = new Map<GltfNode, SkeletonRootTransform>();
    for (const [rootBase, group] of membersByRootBase.entries()) {
      const { rootDonor, members } = group;
      const baseAnc = getAncestorSimilarityTransform(rootBase, baseParentMap);
      const donorAnc = getAncestorSimilarityTransform(rootDonor, donorParentMap);
      const uniformAncestors = baseAnc.uniformScale && donorAnc.uniformScale;
      if (!uniformAncestors) {
        const baseChainNodes: GltfNode[] = [];
        for (let c = baseParentMap.get(rootBase) ?? null; c; c = baseParentMap.get(c) ?? null) {
          baseChainNodes.push(c);
        }
        const donorChainNodes: GltfNode[] = [];
        for (let c = donorParentMap.get(rootDonor) ?? null; c; c = donorParentMap.get(c) ?? null) {
          donorChainNodes.push(c);
        }
        if (baseChainNodes.length !== donorChainNodes.length) {
          throw new Error(
            `Donor clip "${clipLabel}" non-uniform ancestor scale mismatch for root "${rootDonor.getName()}"`,
          );
        }
        for (let i = 0; i < baseChainNodes.length; i++) {
          assertNodeLocalRotationScaleCompatible(donorChainNodes[i]!, baseChainNodes[i]!, "parent", clipLabel);
        }
      }
      const invBaseRot = quatConjugate(baseAnc.rotation);
      const relRot: Quat = uniformAncestors ? quatMultiply(invBaseRot, donorAnc.rotation) : [0, 0, 0, 1];
      let relScale = uniformAncestors
        ? donorAnc.scale / (baseAnc.scale > 1e-8 ? baseAnc.scale : 1)
        : 1;
      const baseScaleSafe = baseAnc.scale > 1e-8 ? baseAnc.scale : 1;
      const diffT: Vec3 = [
        donorAnc.translation[0] - baseAnc.translation[0],
        donorAnc.translation[1] - baseAnc.translation[1],
        donorAnc.translation[2] - baseAnc.translation[2],
      ];
      const relTrans: Vec3 = uniformAncestors
        ? rotateVecByQuat(
            [
              diffT[0] / baseScaleSafe,
              diffT[1] / baseScaleSafe,
              diffT[2] / baseScaleSafe,
            ],
            invBaseRot,
          )
        : [0, 0, 0];
      const ancMismatch =
        uniformAncestors &&
        (Math.abs(relScale - 1) > 1e-3 ||
          quatAngleDiff(relRot, [0, 0, 0, 1]) > 1e-3 ||
          Math.hypot(...relTrans) > 1e-4);
      let hasRootMismatch = ancMismatch;
      const hasAncestorUniformTransform = uniformAncestors;

      // Fallback ONLY when ancestor scales match (relScale ~ 1) and donor baked a uniform scale
      // directly into bind-pose rest bone translations (never derived from animation keyframe offsets!).
      if (Math.abs(relScale - 1) <= 1e-3) {
        const bindChildScaleRatios: number[] = [];
        for (const [dNode, bNode] of members) {
          if (bNode === rootBase) continue;
          const bt = bNode.getTranslation();
          const dt = dNode.getTranslation();
          const lenBase = Math.hypot(bt[0], bt[1], bt[2]);
          const lenDonor = Math.hypot(dt[0], dt[1], dt[2]);
          if (lenBase > 1e-5 && lenDonor > 1e-5) {
            bindChildScaleRatios.push(lenBase / lenDonor);
          }
        }
        if (bindChildScaleRatios.length >= 2) {
          bindChildScaleRatios.sort((a, b) => a - b);
          const minRatio = bindChildScaleRatios[0]!;
          const maxRatio = bindChildScaleRatios[bindChildScaleRatios.length - 1]!;
          const medianRatio = bindChildScaleRatios[Math.floor(bindChildScaleRatios.length / 2)]!;
          if (
            minRatio > 1e-6 &&
            maxRatio / minRatio <= 1.04 &&
            Math.abs(medianRatio - 1) > 0.02
          ) {
            // Confirm against IBMs when present so a genuine mismatch is never masked.
            let ibmContradicts = false;
            const candidateRelMat = quatToMat4(relRot, relTrans, medianRatio);
            const candidateInvScaleMat = quatToMat4([0, 0, 0, 1], [0, 0, 0], 1 / medianRatio);
            for (const [dNode, bNode] of members) {
              const dIbm = donorSkinIbmByNode.get(dNode);
              const bIbm = baseSkinIbmByNode.get(bNode);
              if (!dIbm || !bIbm) continue;
              const expectedIbm = mat4Multiply(candidateInvScaleMat, mat4Multiply(bIbm, candidateRelMat));
              if (!ibmMatricesCompatible(dIbm, bIbm) && !ibmMatricesCompatible(dIbm, expectedIbm)) {
                ibmContradicts = true;
                break;
              }
            }
            if (!ibmContradicts) {
              relScale = medianRatio;
              hasRootMismatch = true;
            }
          }
        }
      }

      transformByRootBase.set(rootBase, {
        rootBase,
        rootDonor,
        hasRootMismatch,
        hasAncestorUniformTransform,
        relRot,
        relScale,
        relTrans,
        hasRootTranslationChannel: rootsWithTranslationChannel.has(rootBase),
      });
    }

    const rootTransformByBaseNode = new Map<GltfNode, SkeletonRootTransform>();
    for (const [bNode, pair] of rootPairByBaseNode.entries()) {
      rootTransformByBaseNode.set(bNode, transformByRootBase.get(pair.rootBase)!);
    }

    // Verify direct-parent hierarchy, ancestor consistency, and bind-pose local TRS / IBM spatial compatibility.
    for (const [donorNode, baseNode] of map.entries()) {
      const donorParent = donorParentMap.get(donorNode) ?? null;
      const baseParent = baseParentMap.get(baseNode) ?? null;
      const nodeTransform = rootTransformByBaseNode.get(baseNode)!;
      const isRootTarget = baseNode === nodeTransform.rootBase;
      if (donorParent && map.has(donorParent)) {
        const mappedParent = map.get(donorParent)!;
        if (mappedParent !== baseParent) {
          throw new Error(
            `Donor clip "${clipLabel}" hierarchy mismatch: "${donorNode.getName()}" direct parent "${donorParent.getName()}" mapped to "${mappedParent.getName()}", expected "${baseParent?.getName() ?? "(root)"}"`,
          );
        }
      } else if (donorParent !== null && baseParent !== null) {
        const donorParentNorm = cleanBoneKey(donorParent.getName().trim());
        const baseParentNorm = cleanBoneKey(baseParent.getName().trim());
        const parentIsBone =
          donorSkinJointSet.has(donorParent) ||
          baseSkinJointSet.has(baseParent) ||
          (Boolean(donorParentNorm) && (byNorm.get(donorParentNorm)?.some((n) => baseSkinJointSet.has(n)) ?? false));
        if (parentIsBone && donorParentNorm !== baseParentNorm) {
          throw new Error(
            `Donor clip "${clipLabel}" hierarchy mismatch: "${donorNode.getName()}" direct parent is "${donorParent.getName()}" in donor, but "${baseParent.getName()}" in base`,
          );
        }
        const parentIsCompensatedRoot =
          nodeTransform.hasRootMismatch &&
          baseParent === nodeTransform.rootBase &&
          donorParent === nodeTransform.rootDonor;
        if (parentIsCompensatedRoot) {
          assertBindPoseSpatialCompatibility(
            donorParent,
            baseParent,
            donorSkinIbmByNode.get(donorParent),
            baseSkinIbmByNode.get(baseParent),
            clipLabel,
            nodeTransform,
            true,
          );
        } else if (parentIsBone || !(isRootTarget && nodeTransform.hasAncestorUniformTransform)) {
          assertNodeLocalRotationScaleCompatible(donorParent, baseParent, "parent", clipLabel);
        }
      } else if ((donorParent === null) !== (baseParent === null)) {
        const nonNullParent = donorParent ?? baseParent!;
        const nonNullNorm = cleanBoneKey(nonNullParent.getName().trim());
        const parentIsBone =
          (baseParent !== null && baseSkinJointSet.has(baseParent)) ||
          (donorParent !== null && donorSkinJointSet.has(donorParent)) ||
          (Boolean(nonNullNorm) && (byNorm.get(nonNullNorm)?.some((n) => baseSkinJointSet.has(n)) ?? false));
        if (parentIsBone) {
          throw new Error(
            `Donor clip "${clipLabel}" hierarchy mismatch: "${donorNode.getName()}" parent "${nonNullParent.getName()}" is absent in ${donorParent === null ? "donor" : "base"}`,
          );
        }
        const pq = nonNullParent.getRotation();
        const ps = nonNullParent.getScale();
        if (
          !(isRootTarget && nodeTransform.hasAncestorUniformTransform) &&
          (quatAngleDiff(pq, [0, 0, 0, 1]) > 0.05 ||
            ps.some((v) => Math.abs(v - 1) > 1e-3))
        ) {
          throw new Error(
            `Donor clip "${clipLabel}" parent space mismatch on "${nonNullParent.getName()}" for "${donorNode.getName()}"`,
          );
        }
      }

      assertBindPoseSpatialCompatibility(
        donorNode,
        baseNode,
        donorSkinIbmByNode.get(donorNode),
        baseSkinIbmByNode.get(baseNode),
        clipLabel,
        nodeTransform,
        isRootTarget,
      );

      const baseChain = getAncestorNormChain(baseNode, baseParentMap);
      let curDonorParent = donorParent;
      const seen = new Set<GltfNode>();
      while (curDonorParent && !seen.has(curDonorParent)) {
        seen.add(curDonorParent);
        const mappedParent = map.get(curDonorParent);
        if (mappedParent) {
          if (!isNodeAncestor(mappedParent, baseNode, baseParentMap)) {
            throw new Error(
              `Donor clip "${clipLabel}" hierarchy mismatch: "${donorNode.getName()}" is under "${curDonorParent.getName()}" in donor, but "${baseNode.getName()}" is not under "${mappedParent.getName()}" in base`,
            );
          }
          break;
        }
        const donorParentNorm = cleanBoneKey(curDonorParent.getName().trim());
        if (
          donorParentNorm &&
          donorSkinJointSet.has(curDonorParent) &&
          byNorm.has(donorParentNorm) &&
          !baseChain.includes(donorParentNorm)
        ) {
          throw new Error(
            `Donor clip "${clipLabel}" hierarchy mismatch: "${donorNode.getName()}" is under skeleton joint "${curDonorParent.getName()}" in donor, which is not an ancestor of "${baseNode.getName()}" in base`,
          );
        }
        curDonorParent = donorParentMap.get(curDonorParent) ?? null;
      }
    }

    return {
      nodeMap: map,
      rootTransformByBaseNode,
      baseSkeletonRoots,
      baseParentMap,
    };
  };
}

/**
 * Merges animation clips from one or more single-clip GLB artifacts into a base rigged GLB
 * in pure JS/WASM (zero Blender), preserving original mesh, materials, textures, skin, and IBMs.
 * Uses strict 1-to-1 semantic/hierarchy node mapping and fails closed on any unmappable or dropped track.
 */
export async function mergeGlbAnimations(
  options: MergeGlbAnimationsOptions,
): Promise<MergeGlbAnimationsResult> {
  options.signal?.throwIfAborted();
  if (options.donors.length === 0) {
    throw new Error("mergeGlbAnimations requires at least one animation donor GLB");
  }

  const { io } = await createConfiguredNodeIO(false);
  options.signal?.throwIfAborted();
  const baseDoc = await readOptimizationDocument(io, options.baseRiggedBytes);
  validateOptimizationGeometry(baseDoc);
  baseDoc.setLogger(new Logger(Logger.Verbosity.SILENT));

  const root = baseDoc.getRoot();
  const buffer = root.listBuffers()[0] ?? baseDoc.createBuffer("buffer");
  if (options.replaceExistingAnimations !== false) {
    for (const existingAnim of [...root.listAnimations()]) {
      existingAnim.dispose();
    }
  }

  const resolveNodeMap = buildStrictBaseNodeResolver(baseDoc);
  const clipNames: string[] = [];
  const usedClipNames = new Set<string>(
    root.listAnimations().map((anim) => anim.getName()).filter(Boolean),
  );

  for (const donor of options.donors) {
    options.signal?.throwIfAborted();
    const desiredName = donor.clipName.trim();
    if (!desiredName) {
      throw new Error("mergeGlbAnimations donor clipName must be non-empty");
    }
    if (usedClipNames.has(desiredName)) {
      throw new Error(`Duplicate clipName "${desiredName}" in mergeGlbAnimations`);
    }

    const donorDoc = await readOptimizationDocument(io, donor.bytes);
    validateOptimizationGeometry(donorDoc);
    const donorAnims = donorDoc.getRoot().listAnimations();
    const sourceAnim =
      donorAnims.find((anim) => anim.listChannels().length > 0) ?? donorAnims[0];
    if (!sourceAnim || sourceAnim.listChannels().length === 0) {
      throw new Error(`Donor GLB for clip "${desiredName}" contains no animation channels`);
    }

    const channels = sourceAnim.listChannels();
    const donorTargets = new Set<GltfNode>();
    for (const channel of channels) {
      const donorTarget = channel.getTargetNode();
      const targetPath = channel.getTargetPath();
      const sampler = channel.getSampler();
      if (!donorTarget || !targetPath || !sampler) {
        throw new Error(`Donor clip "${desiredName}" contains an incomplete animation channel`);
      }
      donorTargets.add(donorTarget);
    }

    const { nodeMap, rootTransformByBaseNode, baseSkeletonRoots, baseParentMap } = resolveNodeMap(
      donorDoc,
      donorTargets,
      channels,
      desiredName,
    );
    const clonedAccessors = new Map<Accessor, Accessor>();
    const cloneAccessor = (src: Accessor, label: string, checkTimestamps = false): Accessor => {
      const cached = clonedAccessors.get(src);
      if (cached) return cached;
      const arr = src.getArray();
      if (!arr || arr.length === 0) {
        throw new Error(`Donor clip "${desiredName}" has empty animation accessor (${label})`);
      }
      if (arr instanceof Float32Array && arr.some((v) => !Number.isFinite(v))) {
        throw new Error(`Donor clip "${desiredName}" has non-finite animation values (${label})`);
      }
      if (checkTimestamps) {
        let last = -1;
        for (let i = 0; i < arr.length; i++) {
          const t = Number(arr[i]);
          if (!Number.isFinite(t) || t < 0 || t <= last) {
            throw new Error(`Donor clip "${desiredName}" has non-monotonic animation timestamps`);
          }
          last = t;
        }
        if (last <= 0) {
          throw new Error(`Donor clip "${desiredName}" has zero animation duration`);
        }
      }
      const copy = baseDoc
        .createAccessor(label)
        .setType(src.getType())
        .setNormalized(src.getNormalized())
        .setArray(arr.slice())
        .setBuffer(buffer);
      clonedAccessors.set(src, copy);
      return copy;
    };

    const destAnim = baseDoc.createAnimation(desiredName);
    const seenTargets = new Set<string>();
    const baseNodeList = baseDoc.getRoot().listNodes();
    let boundChannels = 0;

    try {
      for (const channel of channels) {
        const donorTarget = channel.getTargetNode()!;
        const targetPath = channel.getTargetPath()!;
        const sampler = channel.getSampler()!;
        const baseTarget = nodeMap.get(donorTarget);
        if (!baseTarget) {
          throw new Error(
            `Donor clip "${desiredName}" references unmappable target node "${donorTarget.getName() || "(unnamed)"}"`,
          );
        }

        const targetKey = `${baseNodeList.indexOf(baseTarget)}:${targetPath}`;
        if (seenTargets.has(targetKey)) {
          throw new Error(
            `Donor clip "${desiredName}" has duplicate animation channel for "${baseTarget.getName()}:${targetPath}"`,
          );
        }

        const srcInput = sampler.getInput();
        const srcOutput = sampler.getOutput();
        if (!srcInput || !srcOutput) {
          throw new Error(`Donor clip "${desiredName}" sampler is missing input or output accessor`);
        }
        const interpolation = sampler.getInterpolation();
        const expectedOutputType =
          targetPath === "rotation"
            ? "VEC4"
            : targetPath === "translation" || targetPath === "scale"
              ? "VEC3"
              : "SCALAR";
        if (srcInput.getType() !== "SCALAR" || srcOutput.getType() !== expectedOutputType) {
          throw new Error(
            `Donor clip "${desiredName}" sampler accessor type mismatch for "${baseTarget.getName()}:${targetPath}"`,
          );
        }
        const expectedCount =
          interpolation === "CUBICSPLINE" && targetPath !== "weights"
            ? srcInput.getCount() * 3
            : srcInput.getCount();
        if (targetPath !== "weights" && srcOutput.getCount() !== expectedCount) {
          throw new Error(
            `Donor clip "${desiredName}" sampler keyframe count mismatch (${srcOutput.getCount()} vs ${expectedCount}) for "${baseTarget.getName()}:${targetPath}"`,
          );
        }

        const inputCopy = cloneAccessor(srcInput, `${desiredName}_times`, true);
        const nodeTransform = rootTransformByBaseNode.get(baseTarget);
        const isRootTarget =
          baseTarget === nodeTransform?.rootBase || baseSkeletonRoots.has(baseTarget);
        const hasNodeRootMismatch = nodeTransform?.hasRootMismatch === true;
        const shouldLockHorizontalRoot =
          options.lockHorizontalRootMotion === true &&
          targetPath === "translation" &&
          (isRootTarget || isHipsBoneName(baseTarget.getName()));
        const needsOutputTransform =
          shouldLockHorizontalRoot ||
          (hasNodeRootMismatch &&
            (targetPath === "translation" || (isRootTarget && targetPath === "rotation")));
        let outputCopy: Accessor;
        if (needsOutputTransform) {
          const srcArr = srcOutput.getArray();
          if (!srcArr || srcArr.length === 0) {
            throw new Error(`Donor clip "${desiredName}" has empty animation accessor (${desiredName}_${targetPath})`);
          }
          if (srcArr instanceof Float32Array && srcArr.some((v) => !Number.isFinite(v))) {
            throw new Error(`Donor clip "${desiredName}" has non-finite animation values (${desiredName}_${targetPath})`);
          }
          const transformed = new Float32Array(srcArr.length);
          const isCubic = interpolation === "CUBICSPLINE";
          if (targetPath === "translation") {
            if (hasNodeRootMismatch && nodeTransform) {
              for (let i = 0, idx = 0; i < srcArr.length; i += 3, idx++) {
                const sx = Number(srcArr[i]!) * nodeTransform.relScale;
                const sy = Number(srcArr[i + 1]!) * nodeTransform.relScale;
                const sz = Number(srcArr[i + 2]!) * nodeTransform.relScale;
                if (isRootTarget) {
                  const rv = rotateVecByQuat([sx, sy, sz], nodeTransform.relRot);
                  const applyTrans = !isCubic || idx % 3 === 1;
                  transformed[i] = rv[0] + (applyTrans ? nodeTransform.relTrans[0] : 0);
                  transformed[i + 1] = rv[1] + (applyTrans ? nodeTransform.relTrans[1] : 0);
                  transformed[i + 2] = rv[2] + (applyTrans ? nodeTransform.relTrans[2] : 0);
                } else {
                  transformed[i] = sx;
                  transformed[i + 1] = sy;
                  transformed[i + 2] = sz;
                }
              }
            } else {
              for (let i = 0; i < srcArr.length; i++) {
                transformed[i] = Number(srcArr[i]!);
              }
            }

            if (shouldLockHorizontalRoot) {
              const baseRestT = baseTarget.getTranslation();
              const baseAnc = getAncestorSimilarityTransform(
                baseTarget,
                baseParentMap as Map<GltfNode, GltfNode | null>,
              );
              const isWorldYUp = quatAngleDiff(baseAnc.rotation, [0, 0, 0, 1]) <= 1e-4;
              if (isWorldYUp) {
                for (let i = 0, idx = 0; i < transformed.length; i += 3, idx++) {
                  const isValue = !isCubic || idx % 3 === 1;
                  transformed[i] = isValue ? baseRestT[0]! : 0;
                  // Preserve transformed[i + 1] (vertical Y bob / crouch / jump).
                  transformed[i + 2] = isValue ? baseRestT[2]! : 0;
                }
              } else {
                const localUp = rotateVecByQuat([0, 1, 0], quatConjugate(baseAnc.rotation));
                for (let i = 0, idx = 0; i < transformed.length; i += 3, idx++) {
                  const isValue = !isCubic || idx % 3 === 1;
                  if (isValue) {
                    const dx = transformed[i]! - baseRestT[0]!;
                    const dy = transformed[i + 1]! - baseRestT[1]!;
                    const dz = transformed[i + 2]! - baseRestT[2]!;
                    const upProj = dx * localUp[0] + dy * localUp[1] + dz * localUp[2];
                    transformed[i] = baseRestT[0]! + localUp[0] * upProj;
                    transformed[i + 1] = baseRestT[1]! + localUp[1] * upProj;
                    transformed[i + 2] = baseRestT[2]! + localUp[2] * upProj;
                  } else {
                    const upProj =
                      transformed[i]! * localUp[0] +
                      transformed[i + 1]! * localUp[1] +
                      transformed[i + 2]! * localUp[2];
                    transformed[i] = localUp[0] * upProj;
                    transformed[i + 1] = localUp[1] * upProj;
                    transformed[i + 2] = localUp[2] * upProj;
                  }
                }
              }
            }
          } else if (targetPath === "rotation" && isRootTarget && nodeTransform) {
            const relRotUnit = quatNormalize(nodeTransform.relRot);
            for (let i = 0, idx = 0; i < srcArr.length; i += 4, idx++) {
              const rawQuat: Quat = [
                Number(srcArr[i]!),
                Number(srcArr[i + 1]!),
                Number(srcArr[i + 2]!),
                Number(srcArr[i + 3]!),
              ];
              // In CUBICSPLINE rotation tracks, only the keyframe value (triplet middle entry) is a unit quaternion;
              // in/out tangents (derivatives dq/dt) transform linearly via left-multiplication without normalization!
              const isValue = !isCubic || idx % 3 === 1;
              const rq = isValue
                ? quatMultiply(relRotUnit, rawQuat)
                : quatMultiplyRaw(relRotUnit, rawQuat);
              transformed[i] = rq[0];
              transformed[i + 1] = rq[1];
              transformed[i + 2] = rq[2];
              transformed[i + 3] = rq[3];
            }
          }
          outputCopy = baseDoc
            .createAccessor(`${desiredName}_${targetPath}`)
            .setType(srcOutput.getType())
            .setNormalized(srcOutput.getNormalized())
            .setArray(transformed)
            .setBuffer(buffer);
        } else {
          outputCopy = cloneAccessor(srcOutput, `${desiredName}_${targetPath}`, false);
        }

        const destSampler = baseDoc
          .createAnimationSampler()
          .setInput(inputCopy)
          .setOutput(outputCopy)
          .setInterpolation(interpolation);
        const destChannel = baseDoc
          .createAnimationChannel()
          .setTargetNode(baseTarget)
          .setTargetPath(targetPath)
          .setSampler(destSampler);
        destAnim.addSampler(destSampler).addChannel(destChannel);
        seenTargets.add(targetKey);
        boundChannels += 1;
      }

      if (boundChannels !== channels.length) {
        throw new Error(
          `Donor clip "${desiredName}" dropped channels (${boundChannels}/${channels.length})`,
        );
      }
    } catch (err) {
      destAnim.dispose();
      throw err;
    }

    usedClipNames.add(desiredName);
    clipNames.push(desiredName);
  }

  if (options.cloudRigMetadata) {
    const asset = root.getAsset();
    const prevExtras =
      asset.extras && typeof asset.extras === "object"
        ? (asset.extras as Record<string, unknown>)
        : {};
    const prevPm =
      prevExtras.pressmake && typeof prevExtras.pressmake === "object"
        ? (prevExtras.pressmake as Record<string, unknown>)
        : {};
    asset.extras = {
      ...prevExtras,
      pressmake: {
        ...prevPm,
        cloudRig: {
          ...(options.cloudRigMetadata.provider ? { provider: options.cloudRigMetadata.provider } : {}),
          ...(options.cloudRigMetadata.rigTaskId ? { rigTaskId: options.cloudRigMetadata.rigTaskId } : {}),
          ...(options.cloudRigMetadata.rigVersionId ? { rigVersionId: options.cloudRigMetadata.rigVersionId } : {}),
          ...(options.cloudRigMetadata.clipMap ? { clipMap: options.cloudRigMetadata.clipMap } : {}),
        },
      },
    };
  }

  for (const name of [...MESHOPT_EXTENSIONS, DRACO_EXTENSION]) {
    baseDoc.disposeExtension(name);
  }
  await baseDoc.transform(
    prune({
      keepAttributes: true,
      keepSolidTextures: true,
      keepLeaves: true,
      propertyTypes: [PropertyType.ACCESSOR, PropertyType.BUFFER],
    }),
  );
  if (root.listBuffers().length > 1) {
    await baseDoc.transform(unpartition());
  }

  options.signal?.throwIfAborted();
  const outBytes = await io.writeBinary(baseDoc);
  return {
    bytes: new Uint8Array(outBytes.buffer, outBytes.byteOffset, outBytes.byteLength),
    clipNames,
    mergedCount: clipNames.length,
  };
}
