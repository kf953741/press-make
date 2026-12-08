/**
 * Exact Bind-Space Retargeting + Character-Space Analytic 2-Bone Combat & Foot-Plant IK.
 *
 * Active Hamilton unit quaternion convention (`ab` applies `b` first):
 * - Basis conversion: `C = A_t * inv(A_s)`
 * - Local retarget:   `D_s(t) = inv(L_s^0) * L_s(t)`, `D_t(t) = C * D_s(t) * inv(C)`, `L_t(t) = normalize(L_t^0 * D_t(t))`
 * - World retarget:   `G*_t,j = H * (G_s,j(t) * inv(G_s,j^0)) * inv(H) * G_t,j^0`, `L*_t,j = normalize(inv(G*_{t,parent}) * G*_t,j)`
 */

import {
  buildClipSampleTimes,
  CC0_MOTION_CLIPS,
  createCanonicalSourceSkeleton,
  type CombatIkHandTarget,
  type MotionClipDefinition,
} from "./cc0-motion-pack.js";
import {
  clamp,
  m4FromTRS,
  m4Mul,
  m4TransformPoint,
  MAT4_IDENTITY,
  qAlignHemisphere,
  qClampSwingTwist,
  qDot,
  qFromAxisAngle,
  qFromTwoVectors,
  qInv,
  qMul,
  qNormalize,
  qRotateVec3,
  qSlerp,
  QUAT_IDENTITY,
  v3Add,
  v3Cross,
  v3Dist,
  v3Dot,
  v3Len,
  v3Normalize,
  v3Scale,
  v3Sub,
  VEC3_Y,
} from "./math.js";
import {
  CANONICAL_22_JOINT_INDEX,
  CANONICAL_22_JOINTS,
  CANONICAL_22_PARENTS,
  checkRigCancelled,
  type CanonicalClipName,
  type FittedSkeleton,
  type Mat4,
  type Quat,
  type Vec3,
} from "./types.js";

export interface BakedJointTrack {
  readonly jointIndex: number;
  /** Flattened unit quaternions `[x, y, z, w, ...]` aligned in hemisphere sign continuity. */
  readonly rotations: Float32Array;
  /** Optional flattened translations `[x, y, z, ...]` (for `hips`). */
  readonly translations?: Float32Array;
}

export interface CombatWristTargetCheck {
  readonly frameIndex: number;
  readonly side: "l" | "r";
  /** Retargeted reachable target wrist position in canonical actor space (meters). */
  readonly targetWorldPos: Vec3;
}

export interface BakedAnimationClip {
  readonly name: CanonicalClipName;
  readonly runtimeSlot: string;
  readonly durationSec: number;
  readonly loop: boolean;
  readonly clampLastFrame: boolean;
  readonly inPlace: boolean;
  readonly referenceSpeedMps: number;
  readonly markers?: NonNullable<MotionClipDefinition["markers"]>;
  readonly times: Float32Array;
  readonly tracks: readonly BakedJointTrack[];
  readonly maxFootPlantDriftMeters: number;
  readonly maxCombatWristErrorMeters: number;
  readonly combatWristTargets?: readonly CombatWristTargetCheck[];
}

/**
 * Exact bind-space local rotation transfer with explicit anatomical joint bases (`A_s`, `A_t`).
 *
 * `C = A_t * inv(A_s)` maps source anatomical coordinates into target anatomical coordinates.
 * `D_s(t) = inv(L_s^0) * L_s(t)` is the source delta in source local axes.
 * `D_t(t) = C * D_s(t) * inv(C)` conjugates the delta into target local axes.
 * `L_t(t) = normalize(L_t^0 * D_t(t))` composes cleanly onto target rest (even with arbitrary rotated `L_t^0`!).
 */
export function retargetLocalRotation(
  sourceRestLocal: Quat,
  sourceAnimLocal: Quat,
  sourceAnatomicalBasis: Quat,
  targetRestLocal: Quat,
  targetAnatomicalBasis: Quat,
): Quat {
  const C = qNormalize(qMul(targetAnatomicalBasis, qInv(sourceAnatomicalBasis)));
  const Ds = qNormalize(qMul(qInv(sourceRestLocal), sourceAnimLocal));
  const Dt = qNormalize(qMul(qMul(C, Ds), qInv(C)));
  return qNormalize(qMul(targetRestLocal, Dt));
}

/**
 * World-frame model-space alternative for gaze / head-aim tracks:
 * `G*_t,j = H * (G_s,j(t) * inv(G_s,j^0)) * inv(H) * G_t,j^0`
 * `L*_t,j = normalize(inv(G*_{t,parent}) * G*_t,j)`
 */
export function retargetWorldRotation(
  sourceRestWorld: Quat,
  sourceAnimWorld: Quat,
  targetRestWorld: Quat,
  evaluatedTargetParentWorld: Quat,
  sourceToTargetModelRot: Quat = QUAT_IDENTITY,
): Quat {
  const deltaWorldS = qNormalize(qMul(sourceAnimWorld, qInv(sourceRestWorld)));
  const deltaWorldT = qNormalize(qMul(qMul(sourceToTargetModelRot, deltaWorldS), qInv(sourceToTargetModelRot)));
  const desiredWorldT = qNormalize(qMul(deltaWorldT, targetRestWorld));
  return qNormalize(qMul(qInv(evaluatedTargetParentWorld), desiredWorldT));
}

/** Forward kinematics evaluator in canonical actor space for the 22-joint skeleton. */
export function evaluateSkeletonFK(
  skeleton: FittedSkeleton,
  localRotations: readonly Quat[],
  hipsLocalTranslation: Vec3,
): { worldPos: Vec3[]; worldRot: Quat[]; worldMat: Mat4[] } {
  const n = skeleton.joints.length;
  const worldPos = new Array<Vec3>(n);
  const worldRot = new Array<Quat>(n);
  const worldMat = new Array<Mat4>(n);

  for (let i = 0; i < n; i++) {
    const jt = skeleton.joints[i]!;
    const pIdx = jt.parentIndex;
    const localT = i === 0 ? hipsLocalTranslation : jt.localTranslation;
    const localR = localRotations[i] ?? jt.localRotation;
    if (pIdx < 0) {
      worldPos[i] = localT;
      worldRot[i] = localR;
      worldMat[i] = m4FromTRS(localT, localR);
    } else {
      const pPos = worldPos[pIdx]!;
      const pRot = worldRot[pIdx]!;
      const pMat = worldMat[pIdx]!;
      worldPos[i] = v3Add(pPos, qRotateVec3(pRot, localT));
      worldRot[i] = qNormalize(qMul(pRot, localR));
      worldMat[i] = m4Mul(pMat, m4FromTRS(localT, localR));
    }
  }
  return { worldPos, worldRot, worldMat };
}

/**
 * Analytic 2-bone IK solver in character space.
 * Computes desired mid-joint world position and upper/lower bone local rotations so the distal joint
 * reaches `targetWorld` while keeping the hinge in the `(root->target, poleWorldDir)` plane.
 */
export function solveTwoBoneChainLocalRotations(params: {
  readonly parentWorldRot: Quat;
  readonly rootWorldPos: Vec3;
  readonly upperRestLocalVec: Vec3; // lowerPos - upperPos in upper's rest local frame
  readonly lowerRestLocalVec: Vec3; // endPos - lowerPos in lower's rest local frame
  readonly upperRestLocalRot: Quat;
  readonly lowerRestLocalRot: Quat;
  readonly targetWorldPos: Vec3;
  readonly poleWorldDir: Vec3;
  readonly upperAnatomicalBasis?: Quat;
  readonly maxUpperSwingRad?: number;
}): { readonly upperLocalRot: Quat; readonly lowerLocalRot: Quat; readonly solvedEndWorldPos: Vec3 } {
  const {
    parentWorldRot,
    rootWorldPos,
    upperRestLocalVec,
    lowerRestLocalVec,
    upperRestLocalRot,
    lowerRestLocalRot,
    targetWorldPos,
    poleWorldDir,
  } = params;

  const L1 = Math.max(1e-4, v3Len(upperRestLocalVec));
  const L2 = Math.max(1e-4, v3Len(lowerRestLocalVec));
  const toTarget = v3Sub(targetWorldPos, rootWorldPos);
  const rawDist = v3Len(toTarget);
  const reachPadding = 0.004 * Math.min(L1, L2);
  const minDist = Math.abs(L1 - L2) + reachPadding;
  const maxDist = L1 + L2 - reachPadding;
  const d = clamp(rawDist, minDist, maxDist);

  const dir = rawDist > 1e-6 ? v3Scale(toTarget, 1 / rawDist) : [0, -1, 0] as Vec3;
  // Project pole direction perpendicular to root->target axis
  let bendAxis = v3Sub(poleWorldDir, v3Scale(dir, v3Dot(poleWorldDir, dir)));
  if (v3Len(bendAxis) < 1e-4) {
    const fallback: Vec3 = Math.abs(dir[2]) < 0.9 ? [0, 0, -1] : [0, 1, 0];
    bendAxis = v3Sub(fallback, v3Scale(dir, v3Dot(fallback, dir)));
  }
  bendAxis = v3Normalize(bendAxis, [0, 0, -1]);

  // Law of cosines: distance along `dir` and height along `bendAxis` to the mid joint
  const cosAlpha = clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1);
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));
  const desiredUpperDir = v3Normalize(
    v3Add(v3Scale(dir, cosAlpha), v3Scale(bendAxis, sinAlpha)),
    dir,
  );
  const midWorldPos = v3Add(rootWorldPos, v3Scale(desiredUpperDir, L1));
  const clampedTargetWorld = v3Add(rootWorldPos, v3Scale(dir, d));
  const desiredLowerDir = v3Normalize(v3Sub(clampedTargetWorld, midWorldPos), dir);

  // Align upper bone rest direction (in world under parentWorldRot * upperRestLocalRot) to desiredUpperDir
  const upperRestWorldRot = qNormalize(qMul(parentWorldRot, upperRestLocalRot));
  const upperRestWorldDir = v3Normalize(qRotateVec3(upperRestWorldRot, upperRestLocalVec));
  const qAlignUpper = qFromTwoVectors(upperRestWorldDir, desiredUpperDir, bendAxis);
  let upperWorldRot = qNormalize(qMul(qAlignUpper, upperRestWorldRot));

  // Twist upper bone around desiredUpperDir so its natural bend plane aligns with `bendAxis`
  // (avoids sudden shoulder/hip roll flips near singularities)
  const hingeNormal = v3Normalize(v3Cross(desiredUpperDir, bendAxis), [0, 1, 0]);
  const curRef = qRotateVec3(upperWorldRot, qRotateVec3(params.upperAnatomicalBasis ?? QUAT_IDENTITY, [0, 0, 1]));
  const curRefProj = v3Sub(curRef, v3Scale(desiredUpperDir, v3Dot(curRef, desiredUpperDir)));
  if (v3Len(curRefProj) > 1e-4 && v3Len(hingeNormal) > 1e-4) {
    // Keep slight natural pole twist alignment without over-twisting
    const desiredRef = v3Normalize(v3Cross(hingeNormal, desiredUpperDir), bendAxis);
    const twistAngle = Math.atan2(
      v3Dot(v3Cross(v3Normalize(curRefProj), desiredRef), desiredUpperDir),
      clamp(v3Dot(v3Normalize(curRefProj), desiredRef), -1, 1),
    );
    const boundedTwist = clamp(twistAngle * 0.35, -0.65, 0.65);
    upperWorldRot = qNormalize(qMul(qFromAxisAngle(desiredUpperDir, boundedTwist), upperWorldRot));
  }

  let upperLocalRot = qNormalize(qMul(qInv(parentWorldRot), upperWorldRot));
  if (params.upperAnatomicalBasis && params.maxUpperSwingRad !== undefined) {
    // Express local delta in anatomical basis, apply swing/twist limits, convert back
    const A = params.upperAnatomicalBasis;
    const localDelta = qNormalize(qMul(qInv(upperRestLocalRot), upperLocalRot));
    const anatDelta = qNormalize(qMul(qMul(qInv(A), localDelta), A));
    const clampedAnat = qClampSwingTwist(anatDelta, VEC3_Y, params.maxUpperSwingRad, -1.35, 1.35);
    const clampedLocal = qNormalize(qMul(qMul(A, clampedAnat), qInv(A)));
    upperLocalRot = qNormalize(qMul(upperRestLocalRot, clampedLocal));
    upperWorldRot = qNormalize(qMul(parentWorldRot, upperLocalRot));
  }

  // Solve lower bone rotation relative to evaluated upperWorldRot
  const lowerRestWorldRot = qNormalize(qMul(upperWorldRot, lowerRestLocalRot));
  const actualMidWorldPos = v3Add(rootWorldPos, qRotateVec3(upperWorldRot, upperRestLocalVec));
  const lowerRestWorldDir = v3Normalize(qRotateVec3(lowerRestWorldRot, lowerRestLocalVec));
  const desiredLowerFromMid = v3Normalize(v3Sub(clampedTargetWorld, actualMidWorldPos), desiredLowerDir);
  const qAlignLower = qFromTwoVectors(lowerRestWorldDir, desiredLowerFromMid, bendAxis);
  const lowerWorldRot = qNormalize(qMul(qAlignLower, lowerRestWorldRot));
  const lowerLocalRot = qNormalize(qMul(qInv(upperWorldRot), lowerWorldRot));

  const solvedEndWorldPos = v3Add(actualMidWorldPos, qRotateVec3(lowerWorldRot, lowerRestLocalVec));
  return { upperLocalRot, lowerLocalRot, solvedEndWorldPos };
}

/**
 * Retarget a canonical combat wrist target relative to the animated canonical source shoulder,
 * scaled proportionally to the target character's arm reach and anchored at the target's animated shoulder.
 */
export function computeRetargetedArmWristTarget(params: {
  readonly sourceSkeleton: FittedSkeleton;
  readonly sourceShoulderWorldPos: Vec3;
  readonly targetSkeleton: FittedSkeleton;
  readonly targetShoulderPrePos: Vec3;
  readonly side: "l" | "r";
  readonly canonicalWristPosH: Vec3;
}): Vec3 {
  const lowerIdx = params.side === "l" ? CANONICAL_22_JOINT_INDEX.lowerarm_l : CANONICAL_22_JOINT_INDEX.lowerarm_r;
  const handIdx = params.side === "l" ? CANONICAL_22_JOINT_INDEX.hand_l : CANONICAL_22_JOINT_INDEX.hand_r;
  const Hs = params.sourceSkeleton.heightMeters;
  const Ht = params.targetSkeleton.heightMeters;

  const sourceArmLen =
    v3Len(params.sourceSkeleton.joints[lowerIdx]!.localTranslation) +
    v3Len(params.sourceSkeleton.joints[handIdx]!.localTranslation);
  const targetArmLen =
    v3Len(params.targetSkeleton.joints[lowerIdx]!.localTranslation) +
    v3Len(params.targetSkeleton.joints[handIdx]!.localTranslation);

  const sourceArmLenH = sourceArmLen / Math.max(1e-4, Hs);
  const targetArmLenH = targetArmLen / Math.max(1e-4, Ht);
  const reachRatio = clamp(targetArmLenH / Math.max(1e-4, sourceArmLenH), 0.50, 1.40);
  const metricScale = (Ht / Math.max(1e-4, Hs)) * reachRatio;

  const canonicalWristWorld: Vec3 = [
    params.canonicalWristPosH[0] * Hs,
    params.canonicalWristPosH[1] * Hs,
    params.canonicalWristPosH[2] * Hs,
  ];
  const deltaSource = v3Sub(canonicalWristWorld, params.sourceShoulderWorldPos);
  return v3Add(params.targetShoulderPrePos, v3Scale(deltaSource, metricScale));
}

/**
 * Clamp a desired wrist world target smoothly inside the physical 2-bone arm reachable envelope
 * around the post-clavicle animated shoulder position.
 */
export function clampPointToArmReachEnvelope(
  shoulderWorldPos: Vec3,
  desiredTargetWorldPos: Vec3,
  L1: number,
  L2: number,
): Vec3 {
  const safeL1 = Math.max(1e-4, L1);
  const safeL2 = Math.max(1e-4, L2);
  const reachMargin = 0.006 * Math.min(safeL1, safeL2);
  const maxReach = Math.min((safeL1 + safeL2) * 0.985, safeL1 + safeL2 - reachMargin);
  const minReach = Math.min(maxReach, Math.abs(safeL1 - safeL2) + 0.008 * Math.min(safeL1, safeL2));
  const toTarget = v3Sub(desiredTargetWorldPos, shoulderWorldPos);
  const dist = v3Len(toTarget);
  const clampedDist = clamp(dist, minReach, maxReach);
  if (dist <= 1e-6) {
    return v3Add(shoulderWorldPos, [0, -clampedDist, 0]);
  }
  return v3Add(shoulderWorldPos, v3Scale(toTarget, clampedDist / dist));
}

/**
 * Clamp hips Y smoothly downward whenever one or both feet are planted so each planted
 * hip-to-ankle distance stays strictly inside physical 2-bone leg reach (`L1 + L2 - reachPadding`),
 * accounting for hip yaw/rotation and lateral stance offset.
 */
export function clampHipHeightForPlantedFeet(
  skeleton: FittedSkeleton,
  hipsWorldRot: Quat,
  hipPos: Vec3,
  plantLeft: boolean,
  plantRight: boolean,
): Vec3 {
  if (!plantLeft && !plantRight) return hipPos;
  let maxAllowedHipY = hipPos[1];
  const sides: Array<"l" | "r"> = [];
  if (plantLeft) sides.push("l");
  if (plantRight) sides.push("r");

  for (const side of sides) {
    const thighIdx = side === "l" ? CANONICAL_22_JOINT_INDEX.thigh_l : CANONICAL_22_JOINT_INDEX.thigh_r;
    const calfIdx = side === "l" ? CANONICAL_22_JOINT_INDEX.calf_l : CANONICAL_22_JOINT_INDEX.calf_r;
    const footIdx = side === "l" ? CANONICAL_22_JOINT_INDEX.foot_l : CANONICAL_22_JOINT_INDEX.foot_r;
    const thighJoint = skeleton.joints[thighIdx]!;
    const calfJoint = skeleton.joints[calfIdx]!;
    const footJoint = skeleton.joints[footIdx]!;

    const L1 = Math.max(1e-4, v3Len(calfJoint.localTranslation));
    const L2 = Math.max(1e-4, v3Len(footJoint.localTranslation));
    // Strictly inside solveTwoBoneChainLocalRotations's maxDist (`L1 + L2 - 0.004 * min(L1, L2)`)
    const legReachPadding = 0.008 * Math.min(L1, L2);
    const maxLegReach = Math.max(1e-4, L1 + L2 - legReachPadding);

    const rotOff = qRotateVec3(hipsWorldRot, thighJoint.localTranslation);
    const anchor = footJoint.worldPos;
    const dx = hipPos[0] + rotOff[0] - anchor[0];
    const dz = hipPos[2] + rotOff[2] - anchor[2];
    const horizSq = dx * dx + dz * dz;
    const maxVert = horizSq < maxLegReach * maxLegReach
      ? Math.sqrt(maxLegReach * maxLegReach - horizSq)
      : 0;
    const sideMaxHipY = anchor[1] + maxVert - rotOff[1];
    if (sideMaxHipY < maxAllowedHipY) {
      maxAllowedHipY = sideMaxHipY;
    }
  }
  const clampedY = Math.max(0.10 * skeleton.heightMeters, maxAllowedHipY);
  return clampedY < hipPos[1] ? [hipPos[0], clampedY, hipPos[2]] : hipPos;
}

function applyArmCombatIk(
  sourceSkeleton: FittedSkeleton,
  sourceShoulderWorldPos: Vec3,
  skeleton: FittedSkeleton,
  localRots: Quat[],
  hipsLocalPos: Vec3,
  side: "l" | "r",
  ik: CombatIkHandTarget,
): { readonly wristError: number; readonly targetWorld: Vec3 } {
  const clavIdx = side === "l" ? CANONICAL_22_JOINT_INDEX.clavicle_l : CANONICAL_22_JOINT_INDEX.clavicle_r;
  const upperIdx = side === "l" ? CANONICAL_22_JOINT_INDEX.upperarm_l : CANONICAL_22_JOINT_INDEX.upperarm_r;
  const lowerIdx = side === "l" ? CANONICAL_22_JOINT_INDEX.lowerarm_l : CANONICAL_22_JOINT_INDEX.lowerarm_r;
  const handIdx = side === "l" ? CANONICAL_22_JOINT_INDEX.hand_l : CANONICAL_22_JOINT_INDEX.hand_r;

  const fkPre = evaluateSkeletonFK(skeleton, localRots, hipsLocalPos);
  const targetShoulderPrePos = fkPre.worldPos[upperIdx]!;
  const desiredTargetPre = computeRetargetedArmWristTarget({
    sourceSkeleton,
    sourceShoulderWorldPos,
    targetSkeleton: skeleton,
    targetShoulderPrePos,
    side,
    canonicalWristPosH: ik.wristPosH,
  });

  if (ik.weight <= 1e-4) {
    return { wristError: 0, targetWorld: desiredTargetPre };
  }

  // 1. Optional clavicle assist rotating clavicle slightly toward elevated/forward combat targets
  const clavAssist = clamp(ik.clavicleAssist ?? 0.2, 0, 0.5);
  if (clavAssist > 1e-3) {
    const clavPos = fkPre.worldPos[clavIdx]!;
    const spine2Rot = fkPre.worldRot[skeleton.joints[clavIdx]!.parentIndex]!;
    const clavRestWorld = qNormalize(qMul(spine2Rot, skeleton.joints[clavIdx]!.localRotation));
    const clavRestDir = v3Normalize(qRotateVec3(clavRestWorld, skeleton.joints[upperIdx]!.localTranslation));
    const toTargetDir = v3Normalize(v3Sub(desiredTargetPre, clavPos));
    const fullClavDelta = qFromTwoVectors(clavRestDir, toTargetDir);
    const partialClav = qSlerp(QUAT_IDENTITY, fullClavDelta, clavAssist * ik.weight);
    const clavWorldNew = qNormalize(qMul(partialClav, clavRestWorld));
    const clavLocal = qNormalize(qMul(qInv(spine2Rot), clavWorldNew));
    localRots[clavIdx] = clavLocal;
  }

  // 2. Re-evaluate FK after clavicle assist to obtain exact shoulder world transform & clamp target into physical reach
  const fk = evaluateSkeletonFK(skeleton, localRots, hipsLocalPos);
  const clavWorldRot = fk.worldRot[clavIdx]!;
  const shoulderWorldPos = fk.worldPos[upperIdx]!;
  const upperJoint = skeleton.joints[upperIdx]!;
  const lowerJoint = skeleton.joints[lowerIdx]!;
  const handJoint = skeleton.joints[handIdx]!;
  const L1 = v3Len(lowerJoint.localTranslation);
  const L2 = v3Len(handJoint.localTranslation);
  const targetWorld = clampPointToArmReachEnvelope(shoulderWorldPos, desiredTargetPre, L1, L2);

  const sol = solveTwoBoneChainLocalRotations({
    parentWorldRot: clavWorldRot,
    rootWorldPos: shoulderWorldPos,
    upperRestLocalVec: lowerJoint.localTranslation,
    lowerRestLocalVec: handJoint.localTranslation,
    upperRestLocalRot: upperJoint.localRotation,
    lowerRestLocalRot: lowerJoint.localRotation,
    targetWorldPos: targetWorld,
    poleWorldDir: ik.poleDir,
    upperAnatomicalBasis: upperJoint.anatomicalBasis,
    maxUpperSwingRad: 2.85, // allow full overhead uppercut & slash from steep A-poses while staying non-singular
  });

  localRots[upperIdx] = ik.weight >= 0.999 ? sol.upperLocalRot : qSlerp(localRots[upperIdx]!, sol.upperLocalRot, ik.weight);
  localRots[lowerIdx] = ik.weight >= 0.999 ? sol.lowerLocalRot : qSlerp(localRots[lowerIdx]!, sol.lowerLocalRot, ik.weight);

  const rollAxisLocal = qRotateVec3(handJoint.anatomicalBasis, VEC3_Y);
  if (ik.aimDir && v3Len(ik.aimDir) > 1e-4) {
    const lowerWorld = qNormalize(qMul(qMul(clavWorldRot, localRots[upperIdx]!), localRots[lowerIdx]!));
    const handWorld = qNormalize(qMul(lowerWorld, localRots[handIdx]!));
    const palmAxis = qRotateVec3(handWorld, rollAxisLocal);
    const aim = v3Normalize(ik.aimDir);
    const swing = Math.acos(clamp(v3Dot(palmAxis, aim), -1, 1));
    const align = qFromTwoVectors(palmAxis, aim, ik.poleDir);
    const limited = qSlerp(QUAT_IDENTITY, align, ik.weight * Math.min(1, 1.15 / Math.max(1e-4, swing)));
    localRots[handIdx] = qNormalize(qMul(qInv(lowerWorld), qMul(limited, handWorld)));
  }
  // Roll the palm and weapon edge around the hand's anatomical axis after aiming.
  if (ik.wristRollRad !== undefined && Math.abs(ik.wristRollRad) > 1e-4) {
    const wristDelta = qFromAxisAngle(rollAxisLocal, clamp(ik.wristRollRad, -1.45, 1.45) * ik.weight);
    localRots[handIdx] = qNormalize(qMul(localRots[handIdx]!, wristDelta));
  }
  if (ik.weight >= 0.999) {
    return { wristError: v3Dist(sol.solvedEndWorldPos, targetWorld), targetWorld };
  }
  const upperWorld = qMul(clavWorldRot, localRots[upperIdx]!);
  const lowerWorld = qMul(upperWorld, localRots[lowerIdx]!);
  const elbow = v3Add(shoulderWorldPos, qRotateVec3(upperWorld, lowerJoint.localTranslation));
  const wrist = v3Add(elbow, qRotateVec3(lowerWorld, handJoint.localTranslation));
  return { wristError: v3Dist(wrist, targetWorld), targetWorld };
}

function applyPlantedFootIk(
  skeleton: FittedSkeleton,
  localRots: Quat[],
  hipsLocalPos: Vec3,
  side: "l" | "r",
): number {
  const thighIdx = side === "l" ? CANONICAL_22_JOINT_INDEX.thigh_l : CANONICAL_22_JOINT_INDEX.thigh_r;
  const calfIdx = side === "l" ? CANONICAL_22_JOINT_INDEX.calf_l : CANONICAL_22_JOINT_INDEX.calf_r;
  const footIdx = side === "l" ? CANONICAL_22_JOINT_INDEX.foot_l : CANONICAL_22_JOINT_INDEX.foot_r;

  const fk = evaluateSkeletonFK(skeleton, localRots, hipsLocalPos);
  const hipsWorldRot = fk.worldRot[0]!;
  const thighWorldPos = fk.worldPos[thighIdx]!;
  const thighJoint = skeleton.joints[thighIdx]!;
  const calfJoint = skeleton.joints[calfIdx]!;
  const footJoint = skeleton.joints[footIdx]!;

  // Anchor target is the fitted rest ankle position (keeps feet flat on ground, zero sliding!)
  const restFootAnchor = footJoint.worldPos;
  const sol = solveTwoBoneChainLocalRotations({
    parentWorldRot: hipsWorldRot,
    rootWorldPos: thighWorldPos,
    upperRestLocalVec: calfJoint.localTranslation,
    lowerRestLocalVec: footJoint.localTranslation,
    upperRestLocalRot: thighJoint.localRotation,
    lowerRestLocalRot: calfJoint.localRotation,
    targetWorldPos: restFootAnchor,
    poleWorldDir: [side === "l" ? 0.12 : -0.12, 0.05, 1.0], // knee bends forward (+Z)
  });

  localRots[thighIdx] = sol.upperLocalRot;
  localRots[calfIdx] = sol.lowerLocalRot;

  // Counter-rotate foot to stay flat/level with rest ground orientation!
  const fkAfter = evaluateSkeletonFK(skeleton, localRots, hipsLocalPos);
  const calfWorldRot = fkAfter.worldRot[calfIdx]!;
  const flatFootLocal = qNormalize(qMul(qInv(calfWorldRot), footJoint.worldRotation));
  localRots[footIdx] = flatFootLocal;

  const actualFootPos = fkAfter.worldPos[footIdx]!;
  return v3Dist(actualFootPos, restFootAnchor);
}

/**
 * Retarget and bake all 10 CC0 fighting & locomotion clips onto the fitted 22-joint target skeleton.
 * Guarantees:
 * - Parent-to-child evaluation with exact bind-space conversion + combat 2-bone IK + planted feet
 * - Height-scaled hip displacement (`k = targetRestHipHeight / sourceRestHipHeight`) with zero planar loop drift
 * - Unit quaternions with strict hemisphere sign continuity (`dot(q_prev, q) >= 0`)
 * - Strictly increasing timestamps and exact loop closure
 */
export function retargetAndBakeMotionPack(
  targetSkeleton: FittedSkeleton,
  options: {
    readonly clips?: readonly MotionClipDefinition[];
    readonly signal?: AbortSignal;
    readonly cancelFlag?: Int32Array;
  } = {},
): readonly BakedAnimationClip[] {
  const sourceSkeleton = createCanonicalSourceSkeleton();
  const clips = options.clips ?? CC0_MOTION_CLIPS;
  const jointCount = CANONICAL_22_JOINTS.length;
  const hipScale = targetSkeleton.hipHeightMeters / Math.max(1e-4, sourceSkeleton.hipHeightMeters);
  const targetH = targetSkeleton.heightMeters;
  const targetHipsRestPos = targetSkeleton.joints[0]!.localTranslation;
  const sourceH = sourceSkeleton.heightMeters;
  const sourceHipsRestPos = sourceSkeleton.joints[0]!.localTranslation;

  const bakedClips: BakedAnimationClip[] = [];

  for (const clip of clips) {
    checkRigCancelled(options.signal, options.cancelFlag);
    const times = buildClipSampleTimes(clip);
    const frameCount = times.length;
    const rotBuffers = Array.from({ length: jointCount }, () => new Float32Array(frameCount * 4));
    const hipsTransBuffer = new Float32Array(frameCount * 3);
    const combatWristTargets: CombatWristTargetCheck[] = [];
    let maxFootPlantDriftMeters = 0;
    let maxCombatWristErrorMeters = 0;

    for (let f = 0; f < frameCount; f++) {
      const t = times[f]!;
      // For looping clips, make the last frame identical to frame 0 for exact loop closure!
      const sampleTime = f === frameCount - 1 ? (clip.loop ? 0 : clip.durationSec) : t;
      const frame = clip.sampleFrame(sampleTime, clip.durationSec);

      // 1. Retarget base rotations from canonical source skeleton into target bind space
      const sourceLocalRots: Quat[] = new Array<Quat>(jointCount);
      const localRots: Quat[] = new Array<Quat>(jointCount);
      for (let j = 0; j < jointCount; j++) {
        const sJoint = sourceSkeleton.joints[j]!;
        const tJoint = targetSkeleton.joints[j]!;
        const sourceAnimLocal = frame.jointRotations[sJoint.name] ?? sJoint.localRotation;
        sourceLocalRots[j] = sourceAnimLocal;
        localRots[j] = retargetLocalRotation(
          sJoint.localRotation,
          sourceAnimLocal,
          sJoint.anatomicalBasis,
          tJoint.localRotation,
          tJoint.anatomicalBasis,
        );
      }

      // 2. Scale source hip displacement `d_t = k * d_s` (stripping planar XZ drift on locomotion loops)
      const dx = clip.inPlace && clip.loop ? 0 : frame.hipOffsetH[0] * sourceH * hipScale;
      const dy = frame.hipOffsetH[1] * sourceH * hipScale;
      const dz = clip.inPlace && clip.loop ? 0 : frame.hipOffsetH[2] * sourceH * hipScale;
      // Keep hip height above floor (`>= 0.10 H`) and within physical planted-foot reach BEFORE arm/head/foot IK!
      const rawHipPos: Vec3 = [
        targetHipsRestPos[0] + dx,
        Math.max(0.10 * targetH, targetHipsRestPos[1] + dy),
        targetHipsRestPos[2] + dz,
      ];
      const hipPos = clampHipHeightForPlantedFeet(
        targetSkeleton,
        localRots[0]!,
        rawHipPos,
        frame.plantLeftFoot,
        frame.plantRightFoot,
      );

      // 3. Optional model-space head aim track (world-frame retargeting)
      if (frame.headWorldAim) {
        const headIdx = CANONICAL_22_JOINT_INDEX.head;
        const neckIdx = CANONICAL_22_JOINT_INDEX.neck;
        const fkNow = evaluateSkeletonFK(targetSkeleton, localRots, hipPos);
        localRots[headIdx] = retargetWorldRotation(
          sourceSkeleton.joints[headIdx]!.worldRotation,
          frame.headWorldAim,
          targetSkeleton.joints[headIdx]!.worldRotation,
          fkNow.worldRot[neckIdx]!,
        );
      }

      // 4. Solve character-space shoulder-relative 2-bone combat IK for hands
      let contactTargetWorldR: Vec3 | null = null;
      if (frame.leftHandIk || frame.rightHandIk) {
        const sDx = clip.inPlace && clip.loop ? 0 : frame.hipOffsetH[0] * sourceH;
        const sDy = frame.hipOffsetH[1] * sourceH;
        const sDz = clip.inPlace && clip.loop ? 0 : frame.hipOffsetH[2] * sourceH;
        const rawSourceHipPos: Vec3 = [
          sourceHipsRestPos[0] + sDx,
          Math.max(0.10 * sourceH, sourceHipsRestPos[1] + sDy),
          sourceHipsRestPos[2] + sDz,
        ];
        const sourceHipPos = clampHipHeightForPlantedFeet(
          sourceSkeleton,
          sourceLocalRots[0]!,
          rawSourceHipPos,
          frame.plantLeftFoot,
          frame.plantRightFoot,
        );
        const sourceFk = evaluateSkeletonFK(sourceSkeleton, sourceLocalRots, sourceHipPos);
        if (frame.leftHandIk) {
          applyArmCombatIk(
            sourceSkeleton,
            sourceFk.worldPos[CANONICAL_22_JOINT_INDEX.upperarm_l]!,
            targetSkeleton,
            localRots,
            hipPos,
            "l",
            frame.leftHandIk,
          );
        }
        if (frame.rightHandIk) {
          const rightRes = applyArmCombatIk(
            sourceSkeleton,
            sourceFk.worldPos[CANONICAL_22_JOINT_INDEX.upperarm_r]!,
            targetSkeleton,
            localRots,
            hipPos,
            "r",
            frame.rightHandIk,
          );
          const contactStart = (clip.markers?.startupTicks ?? 0) / 60;
          const contactEnd = ((clip.markers?.startupTicks ?? 0) + (clip.markers?.activeTicks ?? 0)) / 60;
          const contact = clip.name === "guard" ||
            (clip.name.endsWith("_attack") && sampleTime >= contactStart - 1e-6 && sampleTime < contactEnd - 1e-6);
          if (contact) {
            contactTargetWorldR = rightRes.targetWorld;
            combatWristTargets.push({ frameIndex: f, side: "r", targetWorldPos: rightRes.targetWorld });
            maxCombatWristErrorMeters = Math.max(maxCombatWristErrorMeters, rightRes.wristError);
          }
        }
      }

      // 5. Solve planted support feet via 2-bone leg IK so feet stay anchored (`<= 2 cm` drift on 1.75m fixture!)
      if (frame.plantLeftFoot) {
        const driftL = applyPlantedFootIk(targetSkeleton, localRots, hipPos, "l");
        if (driftL > maxFootPlantDriftMeters) maxFootPlantDriftMeters = driftL;
      }
      if (frame.plantRightFoot) {
        const driftR = applyPlantedFootIk(targetSkeleton, localRots, hipPos, "r");
        if (driftR > maxFootPlantDriftMeters) maxFootPlantDriftMeters = driftR;
      }

      // 6. Store normalized quaternions with strict hemisphere sign continuity (`dot(q_prev, q) >= 0`)
      const qHipPos: Vec3 = [Math.fround(hipPos[0]), Math.fround(hipPos[1]), Math.fround(hipPos[2])];
      hipsTransBuffer[f * 3] = qHipPos[0];
      hipsTransBuffer[f * 3 + 1] = qHipPos[1];
      hipsTransBuffer[f * 3 + 2] = qHipPos[2];

      const quantizedRots: Quat[] = new Array<Quat>(jointCount);
      for (let j = 0; j < jointCount; j++) {
        const buf = rotBuffers[j]!;
        const normalized = qNormalize(localRots[j]!);
        let q: Quat = [Math.fround(normalized[0]), Math.fround(normalized[1]), Math.fround(normalized[2]), Math.fround(normalized[3])];
        if (f > 0) {
          const prev: Quat = [buf[(f - 1) * 4]!, buf[(f - 1) * 4 + 1]!, buf[(f - 1) * 4 + 2]!, buf[(f - 1) * 4 + 3]!];
          q = qAlignHemisphere(prev, q);
        }
        buf[f * 4] = q[0];
        buf[f * 4 + 1] = q[1];
        buf[f * 4 + 2] = q[2];
        buf[f * 4 + 3] = q[3];
        quantizedRots[j] = q;
      }

      // Verify exact post-quantization FK residuals against the retargeted wrist target and planted ankle anchors
      if (contactTargetWorldR || frame.plantLeftFoot || frame.plantRightFoot) {
        const fkBaked = evaluateSkeletonFK(targetSkeleton, quantizedRots, qHipPos);
        if (contactTargetWorldR) {
          const bakedWristErr = v3Dist(fkBaked.worldPos[CANONICAL_22_JOINT_INDEX.hand_r]!, contactTargetWorldR);
          if (bakedWristErr > maxCombatWristErrorMeters) maxCombatWristErrorMeters = bakedWristErr;
        }
        if (frame.plantLeftFoot) {
          const bakedDriftL = v3Dist(
            fkBaked.worldPos[CANONICAL_22_JOINT_INDEX.foot_l]!,
            targetSkeleton.joints[CANONICAL_22_JOINT_INDEX.foot_l]!.worldPos,
          );
          if (bakedDriftL > maxFootPlantDriftMeters) maxFootPlantDriftMeters = bakedDriftL;
        }
        if (frame.plantRightFoot) {
          const bakedDriftR = v3Dist(
            fkBaked.worldPos[CANONICAL_22_JOINT_INDEX.foot_r]!,
            targetSkeleton.joints[CANONICAL_22_JOINT_INDEX.foot_r]!.worldPos,
          );
          if (bakedDriftR > maxFootPlantDriftMeters) maxFootPlantDriftMeters = bakedDriftR;
        }
      }
    }

    // Build compact track list (pruning strictly constant identity/rest tracks except hips)
    const tracks: BakedJointTrack[] = [];
    for (let j = 0; j < jointCount; j++) {
      const buf = rotBuffers[j]!;
      const restR = targetSkeleton.joints[j]!.localRotation;
      let differsFromRest = j === 0;
      for (let f = 0; !differsFromRest && f < frameCount; f++) {
        const q: Quat = [buf[f * 4]!, buf[f * 4 + 1]!, buf[f * 4 + 2]!, buf[f * 4 + 3]!];
        if (Math.abs(qDot(q, restR)) < 0.999999) differsFromRest = true;
      }
      if (differsFromRest) {
        tracks.push({
          jointIndex: j,
          rotations: buf,
          ...(j === 0 ? { translations: hipsTransBuffer } : {}),
        });
      }
    }

    bakedClips.push({
      name: clip.name,
      runtimeSlot: clip.runtimeSlot,
      durationSec: clip.durationSec,
      loop: clip.loop,
      clampLastFrame: clip.clampLastFrame,
      inPlace: clip.inPlace,
      referenceSpeedMps: clip.referenceSpeedMps,
      ...(clip.markers ? { markers: clip.markers } : {}),
      times,
      tracks,
      maxFootPlantDriftMeters,
      maxCombatWristErrorMeters,
      ...(combatWristTargets.length > 0 ? { combatWristTargets } : {}),
    });
  }

  return bakedClips;
}

/**
 * Evaluate exact skinned vertex position at rest or animated pose for offline mathematical proofs:
 * `v_skinned = sum_k w_k * (M_j(t) * IBM_j) * v_mesh` (identity mesh node `M_m = I`).
 */
export function evaluateSkinnedVertex(
  restPos: Vec3,
  joints4: readonly [number, number, number, number],
  weights4: readonly [number, number, number, number],
  jointWorldMats: readonly Mat4[],
  ibms: readonly Mat4[],
): Vec3 {
  let sx = 0, sy = 0, sz = 0;
  for (let k = 0; k < 4; k++) {
    const w = weights4[k]!;
    if (w === 0) continue;
    const j = joints4[k]!;
    const skinMat = m4Mul(jointWorldMats[j]!, ibms[j]!);
    const p = m4TransformPoint(skinMat, restPos);
    sx += w * p[0];
    sy += w * p[1];
    sz += w * p[2];
  }
  return [sx, sy, sz];
}

export { CANONICAL_22_PARENTS, MAT4_IDENTITY };
