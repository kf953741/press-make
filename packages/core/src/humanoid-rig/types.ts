/**
 * Canonical 22-joint humanoid local auto-rigging contracts and constants.
 * Pure TypeScript, zero external native dependencies, DOM-free.
 */

export const LOCAL_AUTORIG_ALGORITHM_VERSION = "pressmake-local-autorig-v1";
export const CC0_MOTION_PACK_VERSION = "pressmake-cc0-combat-pack-v1";

/** Exact Chinese diagnostics required by the Item 66 specification. */
export const LOCAL_RIG_DIAGNOSTIC_FUSED_ZH =
  "姿势或肢体粘连较严重，建议微调关节点或重新生成 A-Pose";
export const LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH =
  "绑骨未通过变形检查，已保留原模型";

/**
 * Canonical 22 deformation joints in parent-before-child topological order.
 * Every joint name is a member of `PRESSMAKE_HUMANOID_BONES` (the 36-name contract).
 * `root` is exported as a transform-only parent node above `hips` (index 0).
 */
export const CANONICAL_22_JOINTS = [
  "hips",
  "spine",
  "spine1",
  "spine2",
  "neck",
  "head",
  "clavicle_l",
  "upperarm_l",
  "lowerarm_l",
  "hand_l",
  "clavicle_r",
  "upperarm_r",
  "lowerarm_r",
  "hand_r",
  "thigh_l",
  "calf_l",
  "foot_l",
  "toe_l",
  "thigh_r",
  "calf_r",
  "foot_r",
  "toe_r",
] as const;

export type Canonical22JointName = (typeof CANONICAL_22_JOINTS)[number];

export const CANONICAL_22_JOINT_INDEX: Readonly<Record<Canonical22JointName, number>> =
  Object.fromEntries(CANONICAL_22_JOINTS.map((name, idx) => [name, idx])) as Record<
    Canonical22JointName,
    number
  >;

/** Parent index in `CANONICAL_22_JOINTS` (`-1` means child of transform-only `root`). */
export const CANONICAL_22_PARENTS: readonly number[] = [
  -1, // 0: hips -> root
  0, // 1: spine -> hips
  1, // 2: spine1 -> spine
  2, // 3: spine2 -> spine1
  3, // 4: neck -> spine2
  4, // 5: head -> neck
  3, // 6: clavicle_l -> spine2
  6, // 7: upperarm_l -> clavicle_l
  7, // 8: lowerarm_l -> upperarm_l
  8, // 9: hand_l -> lowerarm_l
  3, // 10: clavicle_r -> spine2
  10, // 11: upperarm_r -> clavicle_r
  11, // 12: lowerarm_r -> upperarm_r
  12, // 13: hand_r -> lowerarm_r
  0, // 14: thigh_l -> hips
  14, // 15: calf_l -> thigh_l
  15, // 16: foot_l -> calf_l
  16, // 17: toe_l -> foot_l
  0, // 18: thigh_r -> hips
  18, // 19: calf_r -> thigh_r
  19, // 20: foot_r -> calf_r
  20, // 21: toe_r -> foot_r
];

/** Canonical semantic socket nodes attached as ordinary child nodes (never in skin.joints). */
export const CANONICAL_SOCKET_NODES = {
  head: { nodeName: "Socket_head", parentJoint: "head" as Canonical22JointName },
  portraitAim: { nodeName: "Socket_portraitAim", parentJoint: "head" as Canonical22JointName },
  chest: { nodeName: "Socket_chest", parentJoint: "spine2" as Canonical22JointName },
  leftHand: { nodeName: "Socket_leftHand", parentJoint: "hand_l" as Canonical22JointName },
  rightHand: { nodeName: "Socket_rightHand", parentJoint: "hand_r" as Canonical22JointName },
  weaponGrip: { nodeName: "Socket_weaponGrip", parentJoint: "hand_r" as Canonical22JointName },
  leftFoot: { nodeName: "Socket_leftFoot", parentJoint: "foot_l" as Canonical22JointName },
  rightFoot: { nodeName: "Socket_rightFoot", parentJoint: "foot_r" as Canonical22JointName },
} as const;

export type CanonicalSocketKey = keyof typeof CANONICAL_SOCKET_NODES;

export const CANONICAL_CLIP_NAMES = [
  "idle",
  "walk",
  "run",
  "jump",
  "guard",
  "light_attack",
  "heavy_attack",
  "special_attack",
  "hit",
  "ko",
] as const;

export type CanonicalClipName = (typeof CANONICAL_CLIP_NAMES)[number];

/** Explicit mapping from runtime character-controller slots (+ jump) to CC0 pack clip names. */
export const CANONICAL_COMBAT_CLIP_MAP: Readonly<Record<string, CanonicalClipName>> = {
  idle: "idle",
  move: "walk",
  run: "run",
  block: "guard",
  light: "light_attack",
  heavy: "heavy_attack",
  special: "special_attack",
  hit: "hit",
  ko: "ko",
  jump: "jump",
};

export type Vec3 = readonly [number, number, number];
export type Quat = readonly [number, number, number, number]; // [x, y, z, w] active Hamilton unit quaternion
export type Mat4 = readonly [
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
]; // column-major glTF 4x4 matrix

/**
 * 13-pin landmark model in canonical actor space (+Y up, +Z front, +X actor-left, meters, minY=0).
 * 3 midline pins (`head`, `neck`, `pelvis`) + 5 bilateral pairs (`shoulder`, `elbow`, `wrist`, `knee`, `ankle`).
 */
export interface HumanoidLandmarks {
  readonly head: Vec3;
  readonly neck: Vec3;
  readonly pelvis: Vec3;
  readonly shoulderL: Vec3;
  readonly elbowL: Vec3;
  readonly wristL: Vec3;
  readonly kneeL: Vec3;
  readonly ankleL: Vec3;
  readonly shoulderR: Vec3;
  readonly elbowR: Vec3;
  readonly wristR: Vec3;
  readonly kneeR: Vec3;
  readonly ankleR: Vec3;
}

export type HumanoidLandmarkKey = keyof HumanoidLandmarks;

/**
 * Optional user / Workshop pin overrides.
 * When `symmetric` is true (default), overriding a single side mirrors X across the sagittal plane to the partner pin
 * unless the partner pin is also explicitly supplied.
 */
export interface LandmarkOverrides {
  readonly symmetric?: boolean;
  readonly facingYawDeg?: number;
  readonly head?: Vec3;
  readonly chin?: Vec3;
  readonly neck?: Vec3;
  readonly pelvis?: Vec3;
  readonly shoulderL?: Vec3;
  readonly elbowL?: Vec3;
  readonly wristL?: Vec3;
  readonly kneeL?: Vec3;
  readonly ankleL?: Vec3;
  readonly shoulderR?: Vec3;
  readonly elbowR?: Vec3;
  readonly wristR?: Vec3;
  readonly kneeR?: Vec3;
  readonly ankleR?: Vec3;
}

export type LocalRigOutcomeStatus = "verified" | "needs-pins" | "static-preview" | "failed";

export type LocalRigRoute = "local-autorig" | "existing-rig" | "static-preview";

export type LocalRigReasonCode =
  | "malformed_glb"
  | "not_self_contained"
  | "no_drawable_geometry"
  | "nonfinite_geometry"
  | "unsupported_primitive_mode"
  | "budget_exceeded"
  | "unsupported_skin_inheritance"
  | "multi_body_ambiguous"
  | "aspect_out_of_band"
  | "ambiguous_orientation"
  | "missing_arm_branch"
  | "missing_leg_branch"
  | "fused_arm_torso"
  | "fused_legs"
  | "fused_limb_gap"
  | "fused_weapon_or_garment"
  | "asymmetric_limbs"
  | "unsupported_seed"
  | "detached_large_island"
  | "voxel_budget_exceeded"
  | "voxel_leak_unrecoverable"
  | "skin_weight_error"
  | "bind_pose_error"
  | "clip_validation_failed"
  | "intake_rejected"
  | "cancelled";

export type DetectedPoseKind = "a-pose" | "t-pose" | "assisted" | "unknown";

export interface LocalHumanoidRigBudgets {
  readonly maxFileBytes?: number;
  readonly maxVertices?: number;
  readonly maxTriangles?: number;
  readonly maxPrimitives?: number;
  readonly maxNodes?: number;
  readonly maxDecodedAccessorBytes?: number;
  readonly maxVoxelResolution?: 64 | 96;
  readonly maxTriangleBoxChecks?: number;
  readonly maxFallbackVertexRatio?: number;
}

export interface LocalHumanoidRigOptions {
  /** Raw parent hash when the rig input was derived by static geometry preprocessing. */
  readonly originalSourceGlbSha256?: string;
  /** Target canonical actor height in meters (default 1.75). */
  readonly targetHeightMeters?: number;
  /** Optional explicit front-facing yaw override in degrees applied before fitting. */
  readonly facingYawDeg?: number;
  /** Optional 13-pin overrides from Workshop or caller. */
  readonly landmarkOverrides?: LandmarkOverrides;
  /** Expected pose preset hint ("a-pose" default or "t-pose"). */
  readonly posePreset?: "a-pose" | "t-pose";
  /** Resource & safety caps. */
  readonly budgets?: LocalHumanoidRigBudgets;
  /** Optional AbortSignal for cooperative cancellation between phases and batches. */
  readonly signal?: AbortSignal;
  /** Optional shared atomic cancellation view (used inside worker threads). */
  readonly cancelFlag?: Int32Array;
  /** Optional callback for phase-level telemetry / testing cancellation points. */
  readonly onPhase?: (phase: LocalRigPhase) => void;
}

export type LocalRigPhase =
  | "decode_flatten"
  | "body_isolation"
  | "pose_preflight_fit"
  | "voxelize"
  | "geodesic_skin"
  | "retarget_bake"
  | "verify";

export interface LocalHumanoidRigTimingsMs {
  readonly decodeFlatten: number;
  readonly preflightFit: number;
  readonly voxelSkin: number;
  readonly retargetBake: number;
  readonly verify: number;
  readonly total: number;
}

export interface LocalHumanoidRigMetrics {
  readonly triangles: number;
  readonly vertices: number;
  readonly weldedVertices: number;
  readonly preWeldComponents: number;
  readonly postWeldComponents: number;
  readonly detachedIslandCount: number;
  readonly detectedPose: DetectedPoseKind;
  readonly armAngleDegLeft: number | null;
  readonly armAngleDegRight: number | null;
  readonly voxelResolution: number;
  readonly occupiedVoxels: number;
  readonly interiorVoxels: number;
  readonly fallbackVertices: number;
  readonly fallbackRatio: number;
  readonly seamParityMismatchCount: number;
  readonly maxBindPoseErrorMeters: number;
  readonly maxWeightSumError: number;
  readonly animationClipCount: number;
  readonly animationPackBytes: number;
  readonly maxFootPlantDriftMeters: number;
  readonly maxCombatWristErrorMeters: number;
}

export interface LocalHumanoidRigResult {
  readonly status: LocalRigOutcomeStatus;
  readonly route: LocalRigRoute;
  readonly reasonCodes: readonly LocalRigReasonCode[];
  readonly diagnosticZh?: string;
  readonly warnings: readonly string[];
  readonly originalSourceGlbSha256: string;
  readonly rigInputGlbSha256?: string;
  readonly derivedGlbSha256?: string;
  readonly algorithmVersion: string;
  readonly motionPackVersion: string;
  readonly landmarkRevision: string;
  readonly facingYawDeg: number;
  readonly landmarks?: HumanoidLandmarks;
  readonly clipMap?: Readonly<Record<string, CanonicalClipName>>;
  readonly socketMap?: Readonly<Record<CanonicalSocketKey, string>>;
  readonly perSlotClipSource?: Readonly<Record<string, "local-cc0-pack" | "none">>;
  readonly timingsMs: LocalHumanoidRigTimingsMs;
  readonly metrics?: LocalHumanoidRigMetrics;
  /** Verified self-contained rigged & animated GLB bytes (present iff `status === "verified"`). */
  readonly bytes?: Uint8Array;
}

/** Fitted 22-joint skeleton in canonical actor space. */
export interface FittedJoint {
  readonly index: number;
  readonly name: Canonical22JointName;
  readonly parentIndex: number;
  /** World-space position in canonical actor frame (+Y up, +Z face, +X actor-left, minY=0). */
  readonly worldPos: Vec3;
  /** World-space tail tip used to define the bone segment and anatomical basis. */
  readonly worldTail: Vec3;
  /** Local translation relative to parent joint (in parent's rest frame; identity rotations => delta). */
  readonly localTranslation: Vec3;
  /** Rest local rotation quaternion `L_t^0` (active Hamilton unit quat `[x, y, z, w]`). */
  readonly localRotation: Quat;
  /** Rest world rotation quaternion `G_t^0`. */
  readonly worldRotation: Quat;
  /**
   * Right-handed anatomical basis `A_t` (3x3 column-major stored as unit quat mapping
   * common anatomical frame [X=lateral/hinge, Y=along bone, Z=anterior/pole] into joint local space).
   */
  readonly anatomicalBasis: Quat;
  /** Limb radius estimate around this bone segment in meters. */
  readonly segmentRadius: number;
}

export interface FittedSkeleton {
  readonly heightMeters: number;
  readonly hipHeightMeters: number;
  readonly facingYawDeg: number;
  readonly detectedPose: DetectedPoseKind;
  readonly landmarks: HumanoidLandmarks;
  readonly landmarkRevision: string;
  readonly joints: readonly FittedJoint[];
  readonly sockets: Readonly<Record<CanonicalSocketKey, { readonly parentJoint: Canonical22JointName; readonly localTranslation: Vec3; readonly localRotation: Quat }>>;
}

export class LocalRigCancelledError extends Error {
  constructor(message = "Local humanoid auto-rigging was cancelled") {
    super(message);
    this.name = "AbortError";
  }
}

export function checkRigCancelled(signal?: AbortSignal, cancelFlag?: Int32Array): void {
  if (signal?.aborted) {
    throw new LocalRigCancelledError();
  }
  if (cancelFlag && Atomics.load(cancelFlag, 0) !== 0) {
    throw new LocalRigCancelledError();
  }
}
