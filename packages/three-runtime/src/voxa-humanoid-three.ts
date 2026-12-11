import * as THREE from "three";
import {
  resolveIndexedHumanoid52BoneMap,
  VOXA_HUMANOID_52_BONE_COUNT,
  VOXA_ROLE_TO_PRESSMAKE_BONE,
  type IndexedHumanoidBoneNodeInput,
  type IndexedHumanoidCanonicalRole,
} from "./voxa-humanoid-skeleton.js";

export interface ResolvedThreeIndexedHumanoid52 {
  /** Raw bone name -> Voxa canonical role (`hips`, `spine2`, `upleg_l`, `leg_l`, ...). */
  readonly roleByName: ReadonlyMap<string, IndexedHumanoidCanonicalRole>;
  /** Voxa canonical role -> Three.js `Object3D` bone node. */
  readonly boneByRole: ReadonlyMap<IndexedHumanoidCanonicalRole, THREE.Object3D>;
  /** PressMake canonical bone name (`hips`, `spine2`, `clavicle_l`, `thigh_l`, `calf_l`, ...) -> `Object3D`. */
  readonly boneByPressMakeName: ReadonlyMap<string, THREE.Object3D>;
}

function isDescendantOf(node: THREE.Object3D, ancestor: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = node; cur; cur = cur.parent) {
    if (cur === ancestor) return true;
  }
  return false;
}

/**
 * Resolves Voxa3D's strict 52-bone humanoid skeleton (`bone_0..bone_51`) directly on a Three.js
 * scene hierarchy, preferring inverse-bind pose matrices (`skeleton.boneInverses`) when present
 * so left/right handedness stays invariant even if the character is currently in an animated pose.
 *
 * Returns `null` (fail-closed) whenever the hierarchy does not strictly match the 52-bone topology.
 */
export function resolveIndexedHumanoid52BonesInObject3D(
  root: THREE.Object3D,
): ResolvedThreeIndexedHumanoid52 | null {
  root.updateWorldMatrix(true, true);

  // Prefer exact bind-pose matrices inverted from `SkinnedMesh.skeleton.boneInverses` when valid.
  const bindMatrices = new Map<THREE.Object3D, readonly number[]>();
  const skeletonJointSet = new Set<THREE.Object3D>();
  const allThreeBones = new Set<THREE.Object3D>();
  const allObjects: THREE.Object3D[] = [];
  const indexByObject = new Map<THREE.Object3D, number>();

  const visit = (obj: THREE.Object3D): void => {
    if (obj.userData?.pmResolverSocket) return;
    indexByObject.set(obj, allObjects.length);
    allObjects.push(obj);
    if ((obj as THREE.Bone).isBone) {
      allThreeBones.add(obj);
    }
    const skinned = obj as THREE.SkinnedMesh;
    if (skinned.isSkinnedMesh === true && skinned.skeleton) {
      const { bones, boneInverses } = skinned.skeleton;
      let validBindCount = 0;
      const tempEntries: Array<[THREE.Bone, readonly number[]]> = [];
      let distinctBindPositions = 0;
      let firstX = NaN;
      let firstY = NaN;
      let firstZ = NaN;
      for (let i = 0; i < bones.length; i++) {
        const bone = bones[i];
        if (!bone || !isDescendantOf(bone, root)) continue;
        skeletonJointSet.add(bone);
        const inv = boneInverses?.[i];
        if (inv && Math.abs(inv.determinant()) > 1e-12) {
          const bindMat = new THREE.Matrix4().copy(inv).invert();
          if (bindMat.elements.every(Number.isFinite)) {
            validBindCount += 1;
            const e = bindMat.elements;
            if (Number.isNaN(firstX)) {
              firstX = e[12]!;
              firstY = e[13]!;
              firstZ = e[14]!;
              distinctBindPositions = 1;
            } else if (
              Math.hypot(e[12]! - firstX, e[13]! - firstY, e[14]! - firstZ) > 1e-6
            ) {
              distinctBindPositions += 1;
            }
            tempEntries.push([bone, Array.from(e)]);
          }
        }
      }
      if (validBindCount === bones.length && distinctBindPositions >= 2) {
        for (const [bone, mat] of tempEntries) {
          if (!bindMatrices.has(bone)) bindMatrices.set(bone, mat);
        }
      }
    }
    for (const child of obj.children) visit(child);
  };
  visit(root);

  const jointSet =
    skeletonJointSet.size > 0
      ? skeletonJointSet
      : allThreeBones.size > 0
        ? allThreeBones
        : new Set(
            allObjects.filter(
              (obj) =>
                obj !== root &&
                !(obj as THREE.Mesh).isMesh &&
                typeof obj.name === "string" &&
                obj.name.trim().length > 0,
            ),
          );

  if (jointSet.size !== VOXA_HUMANOID_52_BONE_COUNT) {
    return null;
  }

  const inputs: IndexedHumanoidBoneNodeInput[] = allObjects.map((obj) => {
    const parentIndex = obj.parent && indexByObject.has(obj.parent) ? indexByObject.get(obj.parent)! : null;
    const bindMat = bindMatrices.get(obj);
    const worldMatrix = bindMat ?? Array.from(obj.matrixWorld.elements);
    return {
      name: obj.name,
      parentIndex,
      worldMatrix,
      isJoint: jointSet.has(obj),
    };
  });

  const roleByName = resolveIndexedHumanoid52BoneMap(inputs);
  if (roleByName.size === 0) {
    return null;
  }

  const boneByRole = new Map<IndexedHumanoidCanonicalRole, THREE.Object3D>();
  const boneByPressMakeName = new Map<string, THREE.Object3D>();
  for (const joint of jointSet) {
    const role = roleByName.get(joint.name);
    if (!role) continue;
    boneByRole.set(role, joint);
    boneByPressMakeName.set(VOXA_ROLE_TO_PRESSMAKE_BONE[role], joint);
  }

  if (boneByRole.size === 0) {
    return null;
  }

  return {
    roleByName,
    boneByRole,
    boneByPressMakeName,
  };
}
