import * as THREE from "three";
import { resolveIndexedHumanoid52BonesInObject3D } from "./voxa-humanoid-three.js";

/**
 * Canonical 36-bone humanoid skeleton contract shared by PressMake's auto-rigging pipeline,
 * AI-generated actors (Voxa/Tripo/Meshy + Blender processor), and procedural articulated rigs.
 */
export const PRESSMAKE_HUMANOID_BONES = [
  "root",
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
  "index1_l",
  "index2_l",
  "thumb1_l",
  "clavicle_r",
  "upperarm_r",
  "lowerarm_r",
  "hand_r",
  "index1_r",
  "index2_r",
  "thumb1_r",
  "thigh_l",
  "calf_l",
  "foot_l",
  "toe_l",
  "thigh_r",
  "calf_r",
  "foot_r",
  "toe_r",
  "backpack_socket",
  "board_socket",
  "hand_item_l",
  "hand_item_r",
  "cape_root",
  "cape_mid",
  "cape_tip",
] as const;

export type HumanoidBoneName = (typeof PRESSMAKE_HUMANOID_BONES)[number];

export type RigVec3Like = THREE.Vector3 | readonly [number, number, number];

export type RigidEquipmentSlot = "hand_item_r" | "hand_item_l" | "lowerarm_l" | "backpack_socket";

export interface RigidEquipmentOffset {
  readonly position?: readonly [number, number, number];
  readonly rotation?: readonly [number, number, number];
}

export interface TwoBoneIkSolution {
  readonly midWorld: THREE.Vector3;
  readonly endWorld: THREE.Vector3;
  readonly upperAngle: number;
  readonly lowerAngle: number;
  readonly reachable: boolean;
}

export interface ActorContract {
  readonly schemaVersion: 1;
  readonly actorId: string;
  readonly role: "humanoid_actor" | "creature_actor" | "vehicle_prop" | "environment_prop";
  readonly heightMeters: number;
  readonly recommendedScale: number;
  readonly pivotOffsetY: number;
  readonly pivotGrounded: boolean;
  /** Optional yaw rotation in degrees to align the asset's front with local +Z forward. */
  readonly facingYawDeg?: number;
  /** Leftward axis in the actor's local fitting space. */
  readonly localLeftAxis?: readonly [number, number, number];
  readonly jointCount: number;
  readonly boneMap: Partial<Record<HumanoidBoneName, string>>;
  readonly socketMap?: Readonly<Partial<Record<string, string>>>;
  readonly rigidAttachments?: ReadonlyArray<{ readonly meshName: string; readonly bone: string }>;
  readonly sockets: {
    readonly footLeft: readonly [number, number, number];
    readonly footRight: readonly [number, number, number];
    readonly backpack: readonly [number, number, number];
    readonly handRight: readonly [number, number, number];
    readonly head: readonly [number, number, number];
  };
}

export interface RiderPoseInput {
  readonly speed: number;
  readonly carveAngle: number; // -1..1
  readonly grounded: boolean;
  readonly airTime: number;
  readonly boosting: boolean;
  readonly landingCompression: number; // 0..1
  readonly time: number;
}

export interface StrideLocomotionInput {
  /** Actual horizontal world distance travelled during this step (meters, >= 0). */
  readonly distanceDelta: number;
  /** Optional instantaneous ground speed (m/s) for walk/run blend; derived from distanceDelta / dt if omitted. */
  readonly speed?: number;
  /** Distance covered by one full left+right stride cycle (meters). Default: 1.55m. */
  readonly strideLengthMeters?: number;
  /** Speed (m/s) corresponding to full sprint blend. Default: 6.0 m/s. */
  readonly maxRunSpeed?: number;
  /** Lateral turn / bank rate (-1..1). Default: 0. */
  readonly turnRate?: number;
  /** Whether feet are grounded. Default: true. */
  readonly grounded?: boolean;
  /** Optional combat stance blend (0..1) raising guard/weapon poise. Default: 0. */
  readonly combatStance?: number;
  /** Optional right-hand melee swing progress (0..1, > 0 while swinging). Default: 0. */
  readonly swingProgress?: number;
  /** Optional local-space foot targets solved via 2-bone IK when grounded. */
  readonly leftFootTargetLocal?: THREE.Vector3;
  readonly rightFootTargetLocal?: THREE.Vector3;
}

export interface PoseTelemetry {
  readonly activeBoneCount: number;
  readonly animatedBoneDelta: number;
  readonly footSlipMeters: number | null;
  readonly stridePhase?: number;
  readonly hitStopped?: boolean;
  readonly flinchIntensity?: number;
}

export interface HumanoidPoseController {
  readonly root: THREE.Group;
  readonly boardMount: THREE.Group;
  readonly backpackMount: THREE.Group;
  readonly bones: ReadonlyMap<HumanoidBoneName, THREE.Object3D>;
  update(input: RiderPoseInput, dt: number): PoseTelemetry;
  updateLocomotion(input: StrideLocomotionInput, dt: number): PoseTelemetry;
  triggerHitFlinch(directionLocalOrWorld: RigVec3Like, intensity?: number, durationSec?: number): void;
  triggerHitStop(durationSec: number): void;
  isHitStopped(): boolean;
  attachRigidEquipment(slot: RigidEquipmentSlot, mesh: THREE.Object3D, offset?: RigidEquipmentOffset): boolean;
  enforceFootLock(leftAnchorLocal: THREE.Vector3, rightAnchorLocal: THREE.Vector3): number | null;
  getTelemetry(): PoseTelemetry;
  reset(): void;
}

export interface WeaponTrailRibbonOptions {
  readonly maxSamples?: number;
  readonly lifetimeSec?: number;
  readonly minSampleDistance?: number;
  readonly color?: number;
  readonly innerColor?: number;
  readonly opacity?: number;
  readonly additive?: boolean;
}

export interface WeaponTrailRibbonHandle {
  readonly mesh: THREE.Mesh;
  update(baseWorld: RigVec3Like, tipWorld: RigVec3Like, active: boolean, dt: number): number;
  getSampleCount(): number;
  getVertexCount(): number;
  clear(): void;
  dispose(): void;
}

const BONE_ALIASES: Readonly<Record<string, HumanoidBoneName>> = {
  hips: "hips",
  hip: "hips",
  pelvis: "hips",
  mixamorighips: "hips",
  spine: "spine",
  mixamorigspine: "spine",
  spine1: "spine1",
  chest: "spine1",
  mixamorigspine1: "spine1",
  spine2: "spine2",
  upperchest: "spine2",
  mixamorigspine2: "spine2",
  neck: "neck",
  mixamorigneck: "neck",
  head: "head",
  mixamorighead: "head",
  upperarm_l: "upperarm_l",
  arm_upperl: "upperarm_l",
  leftarm: "upperarm_l",
  mixamorigleftarm: "upperarm_l",
  lowerarm_l: "lowerarm_l",
  arm_lowerl: "lowerarm_l",
  leftforearm: "lowerarm_l",
  mixamorigleftforearm: "lowerarm_l",
  hand_l: "hand_l",
  handl: "hand_l",
  lefthand: "hand_l",
  mixamoriglefthand: "hand_l",
  upperarm_r: "upperarm_r",
  arm_upperr: "upperarm_r",
  rightarm: "upperarm_r",
  mixamorigrightarm: "upperarm_r",
  lowerarm_r: "lowerarm_r",
  arm_lowerr: "lowerarm_r",
  rightforearm: "lowerarm_r",
  mixamorigrightforearm: "lowerarm_r",
  hand_r: "hand_r",
  handr: "hand_r",
  righthand: "hand_r",
  mixamorigrighthand: "hand_r",
  thigh_l: "thigh_l",
  leg_upperl: "thigh_l",
  leftupleg: "thigh_l",
  mixamorigleftupleg: "thigh_l",
  calf_l: "calf_l",
  leg_lowerl: "calf_l",
  leftleg: "calf_l",
  mixamorigleftleg: "calf_l",
  foot_l: "foot_l",
  footl: "foot_l",
  leftfoot: "foot_l",
  mixamorigleftfoot: "foot_l",
  thigh_r: "thigh_r",
  leg_upperr: "thigh_r",
  rightupleg: "thigh_r",
  mixamorigrightupleg: "thigh_r",
  calf_r: "calf_r",
  leg_lowerr: "calf_r",
  rightleg: "calf_r",
  mixamorigrightleg: "calf_r",
  foot_r: "foot_r",
  footr: "foot_r",
  rightfoot: "foot_r",
  mixamorigrightfoot: "foot_r",
};

function normalizeBoneKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]/g, "");
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function toVector3(v: RigVec3Like): THREE.Vector3 {
  return v instanceof THREE.Vector3 ? v.clone() : new THREE.Vector3(v[0], v[1], v[2]);
}

/**
 * Pure, deterministic analytic 2-bone law-of-cosines IK solver.
 * Preserves exact upper (L1) and lower (L2) bone lengths, clamps unreachable targets cleanly
 * along the target ray, and never mutates caller inputs.
 */
export function solveTwoBoneIk(
  rootPos: RigVec3Like,
  midPos: RigVec3Like,
  endPos: RigVec3Like,
  targetPos: RigVec3Like,
  poleHint?: RigVec3Like,
): TwoBoneIkSolution {
  const root = toVector3(rootPos);
  const mid = toVector3(midPos);
  const end = toVector3(endPos);
  const target = toVector3(targetPos);

  const l1 = root.distanceTo(mid);
  const l2 = mid.distanceTo(end);
  if (l1 <= 1e-6 || l2 <= 1e-6) {
    return {
      midWorld: mid.clone(),
      endWorld: end.clone(),
      upperAngle: 0,
      lowerAngle: 0,
      reachable: false,
    };
  }

  const toTarget = target.clone().sub(root);
  const rawDist = toTarget.length();
  const minReach = Math.abs(l1 - l2);
  const maxReach = l1 + l2;
  const reachable = rawDist >= minReach - 1e-5 && rawDist <= maxReach + 1e-5;
  const dist = clamp(rawDist, Math.max(minReach, 1e-6), maxReach);

  const dir = new THREE.Vector3();
  if (rawDist > 1e-6) {
    dir.copy(toTarget).divideScalar(rawDist);
  } else {
    dir.subVectors(end, root);
    if (dir.lengthSq() > 1e-10) {
      dir.normalize();
    } else {
      dir.subVectors(mid, root);
      if (dir.lengthSq() > 1e-10) dir.normalize();
      else dir.set(0, -1, 0);
    }
  }

  const bendDir = new THREE.Vector3();
  if (poleHint !== undefined) {
    const hint = toVector3(poleHint);
    bendDir.copy(hint).addScaledVector(dir, -hint.dot(dir));
  }
  if (bendDir.lengthSq() < 1e-10) {
    const existingOffset = mid.clone().sub(root);
    bendDir.copy(existingOffset).addScaledVector(dir, -existingOffset.dot(dir));
  }
  if (bendDir.lengthSq() < 1e-10) {
    const fallbackAxis = Math.abs(dir.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
    bendDir.copy(fallbackAxis).addScaledVector(dir, -fallbackAxis.dot(dir));
    if (bendDir.lengthSq() < 1e-10) {
      bendDir.set(1, 0, 0).addScaledVector(dir, -dir.x);
    }
  }
  bendDir.normalize();

  const cosUpper = clamp((l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist), -1, 1);
  const upperAngle = Math.acos(cosUpper);
  const cosInterior = clamp((l1 * l1 + l2 * l2 - dist * dist) / (2 * l1 * l2), -1, 1);
  const lowerAngle = Math.PI - Math.acos(cosInterior);

  const along = l1 * cosUpper;
  const perp = Math.sqrt(Math.max(0, l1 * l1 - along * along));
  const midWorld = root.clone().addScaledVector(dir, along).addScaledVector(bendDir, perp);
  const endWorld = root.clone().addScaledVector(dir, dist);

  return {
    midWorld,
    endWorld,
    upperAngle,
    lowerAngle,
    reachable,
  };
}

/**
 * Builds a clean, stylized, articulated humanoid rig (matching the canonical bone hierarchy)
 * when no external rigged GLB is mounted yet, or wraps a loaded GLB skeleton directly.
 */
export function createStylizedArticulatedRig(palette?: {
  suit?: number;
  accent?: number;
  scarf?: number;
  visor?: number;
}): THREE.Group {
  const suitMat = new THREE.MeshStandardMaterial({
    color: palette?.suit ?? 0x1e2b45,
    roughness: 0.42,
    metalness: 0.28,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: palette?.accent ?? 0xf97316,
    roughness: 0.35,
    metalness: 0.45,
  });
  const scarfMat = new THREE.MeshStandardMaterial({
    color: palette?.scarf ?? 0x38bdf8,
    roughness: 0.55,
    metalness: 0.1,
  });
  const visorMat = new THREE.MeshStandardMaterial({
    color: palette?.visor ?? 0xffd166,
    emissive: palette?.visor ?? 0xffd166,
    emissiveIntensity: 0.45,
    roughness: 0.2,
    metalness: 0.7,
  });

  const root = new THREE.Group();
  root.name = "root";

  const hips = new THREE.Group();
  hips.name = "hips";
  hips.position.set(0, 0.92, 0);
  root.add(hips);

  const pelvisMesh = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.18, 0.22), suitMat);
  pelvisMesh.castShadow = true;
  hips.add(pelvisMesh);

  const spine = new THREE.Group();
  spine.name = "spine";
  spine.position.set(0, 0.14, 0);
  hips.add(spine);

  const torsoMesh = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.46, 0.24), suitMat);
  torsoMesh.position.set(0, 0.23, 0);
  torsoMesh.castShadow = true;
  spine.add(torsoMesh);

  const chestStripe = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.12, 0.26), accentMat);
  chestStripe.position.set(0, 0.32, 0);
  spine.add(chestStripe);

  const spine2 = new THREE.Group();
  spine2.name = "spine2";
  spine2.position.set(0, 0.46, 0);
  spine.add(spine2);

  const neck = new THREE.Group();
  neck.name = "neck";
  neck.position.set(0, 0.06, 0);
  spine2.add(neck);

  const head = new THREE.Group();
  head.name = "head";
  head.position.set(0, 0.12, 0);
  neck.add(head);

  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.16, 16, 12), suitMat);
  helmet.castShadow = true;
  head.add(helmet);

  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.09, 0.12), visorMat);
  visor.position.set(0, 0.01, -0.11);
  head.add(visor);

  const capeRoot = new THREE.Group();
  capeRoot.name = "cape_root";
  capeRoot.position.set(0, 0.42, 0.14);
  spine.add(capeRoot);
  const scarfTail = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.04, 0.62), scarfMat);
  scarfTail.position.set(0, 0, 0.31);
  capeRoot.add(scarfTail);
  const capeMid = new THREE.Group();
  capeMid.name = "cape_mid";
  capeMid.position.set(0, 0, 0.31);
  capeRoot.add(capeMid);
  const capeTip = new THREE.Group();
  capeTip.name = "cape_tip";
  capeTip.position.set(0, 0, 0.31);
  capeMid.add(capeTip);

  const buildArm = (side: -1 | 1, suffix: "l" | "r") => {
    const upper = new THREE.Group();
    upper.name = `upperarm_${suffix}`;
    upper.position.set(side * 0.27, 0.41, 0);
    spine.add(upper);

    const upperMesh = new THREE.Mesh(new THREE.CapsuleGeometry(0.06, 0.22, 6, 8), suitMat);
    upperMesh.position.set(0, -0.14, 0);
    upperMesh.castShadow = true;
    upper.add(upperMesh);

    const lower = new THREE.Group();
    lower.name = `lowerarm_${suffix}`;
    lower.position.set(0, -0.28, 0);
    upper.add(lower);

    const lowerMesh = new THREE.Mesh(new THREE.CapsuleGeometry(0.052, 0.22, 6, 8), accentMat);
    lowerMesh.position.set(0, -0.13, 0);
    lowerMesh.castShadow = true;
    lower.add(lowerMesh);

    const hand = new THREE.Group();
    hand.name = `hand_${suffix}`;
    hand.position.set(0, -0.26, 0);
    lower.add(hand);

    const handItem = new THREE.Group();
    handItem.name = `hand_item_${suffix}`;
    handItem.position.set(0, -0.05, 0);
    hand.add(handItem);
  };
  buildArm(-1, "l");
  buildArm(1, "r");

  const buildLeg = (side: -1 | 1, suffix: "l" | "r") => {
    const thigh = new THREE.Group();
    thigh.name = `thigh_${suffix}`;
    thigh.position.set(side * 0.13, -0.06, 0);
    hips.add(thigh);

    const thighMesh = new THREE.Mesh(new THREE.CapsuleGeometry(0.075, 0.28, 6, 8), suitMat);
    thighMesh.position.set(0, -0.19, 0);
    thighMesh.castShadow = true;
    thigh.add(thighMesh);

    const calf = new THREE.Group();
    calf.name = `calf_${suffix}`;
    calf.position.set(0, -0.4, 0);
    thigh.add(calf);

    const calfMesh = new THREE.Mesh(new THREE.CapsuleGeometry(0.065, 0.28, 6, 8), accentMat);
    calfMesh.position.set(0, -0.19, 0);
    calfMesh.castShadow = true;
    calf.add(calfMesh);

    const foot = new THREE.Group();
    foot.name = `foot_${suffix}`;
    foot.position.set(0, -0.42, -0.04);
    calf.add(foot);

    const boot = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.09, 0.26), suitMat);
    boot.position.set(0, -0.02, -0.02);
    boot.castShadow = true;
    foot.add(boot);
  };
  buildLeg(-1, "l");
  buildLeg(1, "r");

  return root;
}

/**
 * Binds any rigged GLB or stylized articulated hierarchy to canonical humanoid bones,
 * solves responsive athletic riding/gliding poses, and enforces foot-lock against board anchors.
 */
export function createHumanoidPoseController(
  actorObject: THREE.Object3D,
  contract?: Partial<ActorContract>,
): HumanoidPoseController {
  const root = new THREE.Group();
  root.name = "pressmake-actor-root";

  const boardMount = new THREE.Group();
  boardMount.name = "board_socket";
  root.add(boardMount);
  const normalization = new THREE.Group();
  normalization.scale.setScalar(contract?.recommendedScale ?? 1);
  normalization.position.y = contract?.pivotOffsetY ?? 0;
  normalization.add(actorObject);
  root.add(normalization);

  const bones = new Map<HumanoidBoneName, THREE.Object3D>();
  const restRotations = new Map<HumanoidBoneName, THREE.Euler>();
  const restPositions = new Map<HumanoidBoneName, THREE.Vector3>();

  const explicitMap = new Map<string, HumanoidBoneName>();
  if (contract?.boneMap) {
    for (const [canonical, rawName] of Object.entries(contract.boneMap)) {
      if (rawName) explicitMap.set(normalizeBoneKey(rawName), canonical as HumanoidBoneName);
    }
  }

  actorObject.traverse((node) => {
    const key = normalizeBoneKey(node.name);
    const canonical =
      explicitMap.get(key) ??
      (PRESSMAKE_HUMANOID_BONES.includes(node.name as HumanoidBoneName)
        ? (node.name as HumanoidBoneName)
        : BONE_ALIASES[key]);
    if (canonical && !bones.has(canonical)) {
      bones.set(canonical, node);
      restRotations.set(canonical, node.rotation.clone());
      restPositions.set(canonical, node.position.clone());
    }
  });

  const voxa52 = resolveIndexedHumanoid52BonesInObject3D(actorObject);
  if (voxa52) {
    for (const [canonicalName, bone] of voxa52.boneByPressMakeName.entries()) {
      const canonical = canonicalName as HumanoidBoneName;
      if (!bones.has(canonical)) {
        bones.set(canonical, bone);
        restRotations.set(canonical, bone.rotation.clone());
        restPositions.set(canonical, bone.position.clone());
      }
    }
  }

  const backpackMount = new THREE.Group();
  backpackMount.name = "backpack_socket";
  const spineTarget = bones.get("spine2") ?? bones.get("spine") ?? actorObject;
  // The sidecar expresses sockets in grounded, normalized actor-root meters.
  function mountSocket(mount: THREE.Group, parent: THREE.Object3D, offset: readonly [number, number, number]): void {
    mount.position.fromArray(offset);
    parent.worldToLocal(root.localToWorld(mount.position));
    parent.add(mount);
  }
  if (contract?.sockets) {
    mountSocket(backpackMount, spineTarget, contract.sockets.backpack);
    for (const [name, bone] of [["handRight", "hand_r"], ["head", "head"]] as const) {
      const mount = new THREE.Group();
      mount.name = name + "_socket";
      mountSocket(mount, bones.get(bone) ?? actorObject, contract.sockets[name]);
    }
  } else {
    backpackMount.position.set(0, 0.25, 0.18);
    spineTarget.add(backpackMount);
  }

  const leftAnchor = new THREE.Vector3(...(contract?.sockets?.footLeft ?? [-0.14, 0.04, -0.22]));
  const rightAnchor = new THREE.Vector3(...(contract?.sockets?.footRight ?? [0.14, 0.04, 0.22]));

  const basePoseRotations = new Map<HumanoidBoneName, THREE.Euler>();
  for (const [name, rest] of restRotations.entries()) {
    basePoseRotations.set(name, rest.clone());
  }
  const fallbackSockets = new Map<RigidEquipmentSlot, THREE.Object3D>();
  const attachedEquipment = new Map<
    RigidEquipmentSlot,
    { mesh: THREE.Object3D; position: readonly [number, number, number]; rotation: readonly [number, number, number] }
  >();

  let smoothCrouch = 0;
  let smoothLean = 0;
  let smoothMoveBlend = 0;
  let smoothTurnBank = 0;
  let stridePhase = 0;
  let hitStopRemaining = 0;
  let flinchActive = false;
  let flinchElapsed = 0;
  let flinchDuration = 0.24;
  let flinchPeakIntensity = 0;
  let lastFlinchStrength = 0;
  const flinchDirLocal = new THREE.Vector3(0, 0, 1);
  let lastFootSlip: number | null = null;
  let lastAnimatedDelta = 0;

  const hip = new THREE.Vector3(), knee = new THREE.Vector3(), ankle = new THREE.Vector3();
  const target = new THREE.Vector3(), axis = new THREE.Vector3(), bend = new THREE.Vector3();
  const from = new THREE.Vector3(), to = new THREE.Vector3();
  const rotation = new THREE.Quaternion(), parentRotation = new THREE.Quaternion(), local = new THREE.Quaternion();

  function aim(joint: THREE.Object3D, tip: THREE.Vector3, origin: THREE.Vector3, goal: THREE.Vector3): void {
    rotation.setFromUnitVectors(from.subVectors(tip, origin).normalize(), to.subVectors(goal, origin).normalize());
    joint.parent!.getWorldQuaternion(parentRotation);
    joint.quaternion.premultiply(local.copy(parentRotation).invert().multiply(rotation).multiply(parentRotation));
    joint.updateWorldMatrix(false, true);
  }

  function solveLeg(side: "l" | "r", anchor: THREE.Vector3): number | null {
    const thigh = bones.get("thigh_" + side as HumanoidBoneName);
    const calf = bones.get("calf_" + side as HumanoidBoneName);
    const foot = bones.get("foot_" + side as HumanoidBoneName);
    if (!thigh?.parent || !calf?.parent || !foot) return null;
    thigh.getWorldPosition(hip); calf.getWorldPosition(knee); foot.getWorldPosition(ankle);
    boardMount.localToWorld(target.copy(anchor));
    const upper = hip.distanceTo(knee), lower = knee.distanceTo(ankle);
    if (upper < 1e-6 || lower < 1e-6) return null;
    axis.subVectors(target, hip);
    const distance = clamp(axis.length(), Math.max(1e-6, Math.abs(upper-lower)), upper+lower);
    axis.normalize();
    bend.set(0, 0, -1).transformDirection(boardMount.matrixWorld);
    bend.addScaledVector(axis, -bend.dot(axis)).normalize();
    const along = (upper*upper - lower*lower + distance*distance) / (2*distance);
    const goal = bend.multiplyScalar(Math.sqrt(Math.max(0, upper*upper - along*along))).addScaledVector(axis, along).add(hip);
    aim(thigh, knee, hip, goal);
    calf.getWorldPosition(knee); foot.getWorldPosition(ankle);
    aim(calf, ankle, knee, target);
    boardMount.worldToLocal(foot.getWorldPosition(ankle));
    return ankle.distanceTo(anchor);
  }

  function measureAndLockFeet(left: THREE.Vector3, right: THREE.Vector3): number | null {
    root.updateWorldMatrix(true, true);
    const l = solveLeg("l", left), r = solveLeg("r", right);
    lastFootSlip = l === null || r === null ? null : Math.max(l, r);
    return lastFootSlip;
  }

  const FLINCH_BONES: readonly HumanoidBoneName[] = [
    "spine",
    "spine1",
    "spine2",
    "head",
    "clavicle_l",
    "clavicle_r",
    "upperarm_l",
    "upperarm_r",
  ];

  function applyBoneRot(name: HumanoidBoneName, dx: number, dy: number, dz: number): number {
    const bone = bones.get(name);
    const rest = restRotations.get(name);
    if (!bone || !rest) return 0;
    const prevX = bone.rotation.x;
    const prevY = bone.rotation.y;
    const prevZ = bone.rotation.z;
    const base = basePoseRotations.get(name);
    if (base) base.set(rest.x + dx, rest.y + dy, rest.z + dz);
    bone.rotation.set(rest.x + dx, rest.y + dy, rest.z + dz);
    return Math.abs(bone.rotation.x - prevX) + Math.abs(bone.rotation.y - prevY) + Math.abs(bone.rotation.z - prevZ);
  }

  function consumeHitStop(dt: number): { safeDt: number; effectiveDt: number; frozen: boolean } {
    const safeDt = Math.max(0, Number.isFinite(dt) ? dt : 0);
    if (hitStopRemaining > 0) {
      if (safeDt <= hitStopRemaining + 1e-9) {
        hitStopRemaining = Math.max(0, hitStopRemaining - safeDt);
        return { safeDt, effectiveDt: 0, frozen: true };
      }
      const effectiveDt = safeDt - hitStopRemaining;
      hitStopRemaining = 0;
      return { safeDt, effectiveDt, frozen: false };
    }
    return { safeDt, effectiveDt: safeDt, frozen: false };
  }

  function applyAdditiveFlinch(safeDt: number, frozen: boolean): number {
    let deltaAccum = 0;
    let amp = 0;
    let tremor = 0;
    if (flinchActive) {
      flinchElapsed += safeDt;
      const u = flinchDuration > 1e-5 ? flinchElapsed / flinchDuration : 1;
      if (u >= 1) {
        flinchActive = false;
        flinchElapsed = flinchDuration;
        amp = 0;
      } else {
        const rise = Math.min(1, (u + 0.08) / 0.18);
        const spring = Math.pow(1 - u, 1.6) * Math.cos(u * Math.PI * 1.15);
        amp = flinchPeakIntensity * rise * spring;
        if (frozen) {
          tremor = Math.sin(flinchElapsed * 95 + 0.7) * 0.055 * flinchPeakIntensity * (1 - u);
        }
      }
    }
    lastFlinchStrength = Number(Math.abs(amp).toFixed(5));
    const shouldWrite = amp !== 0 || tremor !== 0 || frozen || flinchElapsed > 0;
    if (!shouldWrite) return 0;

    const dx = flinchDirLocal.x;
    const dz = flinchDirLocal.z;
    const pitch = dz * 0.42 * amp + Math.abs(dx) * 0.08 * amp + tremor;
    const roll = -dx * 0.38 * amp + tremor * 0.7;
    const yaw = dx * 0.28 * amp;
    const shoulderKick = Math.abs(amp) * 0.24;

    const offsets: Partial<Record<HumanoidBoneName, readonly [number, number, number]>> = {
      spine: [pitch * 0.55, yaw * 0.45, roll * 0.55],
      spine1: [pitch * 0.35, yaw * 0.3, roll * 0.35],
      spine2: [pitch * 0.45, yaw * 0.4, roll * 0.45],
      head: [pitch * 0.75, -yaw * 0.35, roll * 0.5],
      clavicle_l: [pitch * 0.2, 0, roll * 0.28 + shoulderKick * 0.35],
      clavicle_r: [pitch * 0.2, 0, roll * 0.28 - shoulderKick * 0.35],
      upperarm_l: [-shoulderKick + pitch * 0.32, 0, shoulderKick * 1.1 + roll * 0.35],
      upperarm_r: [-shoulderKick + pitch * 0.32, 0, -shoulderKick * 1.1 + roll * 0.35],
    };

    for (const name of FLINCH_BONES) {
      const bone = bones.get(name);
      const base = basePoseRotations.get(name) ?? restRotations.get(name);
      if (!bone || !base) continue;
      const [ox, oy, oz] = offsets[name] ?? [0, 0, 0];
      const prevX = bone.rotation.x;
      const prevY = bone.rotation.y;
      const prevZ = bone.rotation.z;
      bone.rotation.set(base.x + ox, base.y + oy, base.z + oz);
      deltaAccum +=
        Math.abs(bone.rotation.x - prevX) +
        Math.abs(bone.rotation.y - prevY) +
        Math.abs(bone.rotation.z - prevZ);
    }
    return deltaAccum;
  }

  function triggerHitFlinch(directionLocalOrWorld: RigVec3Like, intensity = 1, durationSec = 0.24): void {
    const dir = toVector3(directionLocalOrWorld);
    if (dir.lengthSq() < 1e-8) {
      dir.set(0, 0, 1);
    } else {
      dir.normalize();
      root.updateWorldMatrix(true, false);
      const rootWorldQuat = root.getWorldQuaternion(new THREE.Quaternion());
      dir.applyQuaternion(rootWorldQuat.invert()).normalize();
    }
    flinchDirLocal.copy(dir);
    flinchPeakIntensity = clamp(Number.isFinite(intensity) ? intensity : 1, 0, 2.5);
    flinchDuration = clamp(Number.isFinite(durationSec) ? durationSec : 0.24, 0.04, 1.5);
    flinchElapsed = 0;
    flinchActive = flinchPeakIntensity > 0;
    lastFlinchStrength = Number(flinchPeakIntensity.toFixed(5));
  }

  function triggerHitStop(durationSec: number): void {
    const duration = clamp(Number.isFinite(durationSec) ? durationSec : 0, 0, 0.5);
    if (duration > hitStopRemaining) {
      hitStopRemaining = duration;
    }
  }

  function isHitStopped(): boolean {
    return hitStopRemaining > 0;
  }

  function resolveEquipmentSocket(slot: RigidEquipmentSlot): THREE.Object3D | null {
    if (slot === "backpack_socket") {
      return bones.get("backpack_socket") ?? backpackMount;
    }
    const direct = bones.get(slot);
    if (direct) return direct;
    const cached = fallbackSockets.get(slot);
    if (cached) return cached;
    if (slot === "hand_item_r") {
      const handR = bones.get("hand_r");
      if (!handR) return null;
      const mount = new THREE.Group();
      mount.name = "hand_item_r";
      mount.position.set(0, -0.05, 0);
      handR.add(mount);
      fallbackSockets.set(slot, mount);
      return mount;
    }
    if (slot === "hand_item_l") {
      const handL = bones.get("hand_l");
      if (!handL) return null;
      const mount = new THREE.Group();
      mount.name = "hand_item_l";
      mount.position.set(0, -0.05, 0);
      handL.add(mount);
      fallbackSockets.set(slot, mount);
      return mount;
    }
    return null;
  }

  function attachRigidEquipment(
    slot: RigidEquipmentSlot,
    mesh: THREE.Object3D,
    offset?: RigidEquipmentOffset,
  ): boolean {
    const socket = resolveEquipmentSocket(slot);
    if (!socket) return false;
    const existing = attachedEquipment.get(slot);
    if (existing && existing.mesh !== mesh) {
      existing.mesh.removeFromParent();
    }
    mesh.removeFromParent();
    const position: readonly [number, number, number] = offset?.position ?? [0, 0, 0];
    const rotation: readonly [number, number, number] = offset?.rotation ?? [0, 0, 0];
    mesh.position.set(position[0], position[1], position[2]);
    mesh.rotation.set(rotation[0], rotation[1], rotation[2]);
    socket.add(mesh);
    attachedEquipment.set(slot, { mesh, position, rotation });
    root.updateWorldMatrix(true, true);
    return true;
  }

  function buildTelemetry(): PoseTelemetry {
    return {
      activeBoneCount: bones.size,
      animatedBoneDelta: lastAnimatedDelta,
      footSlipMeters: lastFootSlip,
      stridePhase,
      hitStopped: hitStopRemaining > 0,
      flinchIntensity: lastFlinchStrength,
    };
  }

  function update(input: RiderPoseInput, dt: number): PoseTelemetry {
    const { safeDt, effectiveDt, frozen } = consumeHitStop(dt);
    let deltaAccum = 0;
    if (!frozen) {
      const speedFactor = clamp(input.speed / 28, 0, 1.2);
      const targetCrouch = clamp(
        0.16 + speedFactor * 0.24 + input.landingCompression * 0.45 + (input.grounded ? 0 : -0.08),
        0.04,
        0.78,
      );
      smoothCrouch += (targetCrouch - smoothCrouch) * clamp(effectiveDt * 11, 0, 1);
      smoothLean += (input.carveAngle - smoothLean) * clamp(effectiveDt * 10, 0, 1);

      const hips = bones.get("hips");
      const hipsRest = restPositions.get("hips");
      if (hips && hipsRest) {
        hips.position.set(
          hipsRest.x + smoothLean * 0.09,
          hipsRest.y - smoothCrouch * 0.22,
          hipsRest.z,
        );
      }

      const breath = Math.sin(input.time * 4.5 + speedFactor * 3) * 0.035;
      deltaAccum += applyBoneRot("hips", smoothCrouch * 0.22, -smoothLean * 0.28, -smoothLean * 0.24);
      deltaAccum += applyBoneRot("spine", smoothCrouch * 0.32 + (input.boosting ? 0.16 : 0), smoothLean * 0.18, -smoothLean * 0.15);
      deltaAccum += applyBoneRot("spine2", breath + (input.boosting ? 0.1 : 0), smoothLean * 0.12, 0);
      deltaAccum += applyBoneRot("head", -smoothCrouch * 0.25, -smoothLean * 0.38, smoothLean * 0.12);

      const armSpread = 0.42 + Math.abs(smoothLean) * 0.35 + (input.grounded ? 0 : 0.42) + (input.boosting ? 0.25 : 0);
      deltaAccum += applyBoneRot("upperarm_l", -0.25 - smoothLean * 0.2, 0, armSpread + breath);
      deltaAccum += applyBoneRot("lowerarm_l", -0.35 - smoothCrouch * 0.25, 0, 0.12);
      deltaAccum += applyBoneRot("upperarm_r", -0.25 + smoothLean * 0.2, 0, -armSpread - breath);
      deltaAccum += applyBoneRot("lowerarm_r", -0.35 - smoothCrouch * 0.25, 0, -0.12);

      const kneeBend = smoothCrouch * 0.95 + (input.grounded ? 0 : 0.35);
      deltaAccum += applyBoneRot("thigh_l", -kneeBend * 0.52, 0.08, 0.06);
      deltaAccum += applyBoneRot("calf_l", kneeBend, 0, 0);
      deltaAccum += applyBoneRot("foot_l", -kneeBend * 0.45, 0, 0);
      deltaAccum += applyBoneRot("thigh_r", -kneeBend * 0.52, -0.08, -0.06);
      deltaAccum += applyBoneRot("calf_r", kneeBend, 0, 0);
      deltaAccum += applyBoneRot("foot_r", -kneeBend * 0.45, 0, 0);

      // Fluttering scarf / cape tail reacts continuously to velocity
      deltaAccum += applyBoneRot(
        "cape_root",
        0.15 + speedFactor * 0.55 + Math.sin(input.time * (8 + speedFactor * 12)) * (0.08 + speedFactor * 0.14),
        smoothLean * 0.32,
        Math.cos(input.time * (6 + speedFactor * 9)) * 0.1,
      );

      deltaAccum += applyAdditiveFlinch(safeDt, false);

      if (input.grounded) {
        measureAndLockFeet(leftAnchor, rightAnchor);
      } else {
        lastFootSlip = null;
      }
    } else {
      deltaAccum += applyAdditiveFlinch(safeDt, true);
    }

    lastAnimatedDelta = Number(deltaAccum.toFixed(5));
    return buildTelemetry();
  }

  function updateLocomotion(input: StrideLocomotionInput, dt: number): PoseTelemetry {
    const { safeDt, effectiveDt, frozen } = consumeHitStop(dt);
    let deltaAccum = 0;

    if (!frozen) {
      const dist = Math.max(0, Number.isFinite(input.distanceDelta) ? input.distanceDelta : 0);
      const strideLen = Math.max(0.25, input.strideLengthMeters ?? 1.55);
      const grounded = input.grounded ?? true;

      // Stride phase advances strictly from real horizontal distance travelled (zero time-only foot sliding).
      if (dist > 0) {
        stridePhase += dist / strideLen;
      }

      const maxRun = Math.max(1.0, input.maxRunSpeed ?? 6.0);
      const derivedSpeed = input.speed ?? (effectiveDt > 1e-6 ? dist / effectiveDt : 0);
      const moving = dist > 1e-6 || derivedSpeed > 0.05;
      const targetMove = moving
        ? clamp(Math.max(derivedSpeed / maxRun, dist > 1e-6 ? 0.38 : 0), 0, 1.25)
        : 0;
      const blendRate = targetMove > smoothMoveBlend ? 16 : 11;
      smoothMoveBlend += (targetMove - smoothMoveBlend) * clamp(effectiveDt * blendRate, 0, 1);
      if (!moving && smoothMoveBlend < 1e-4) {
        smoothMoveBlend = 0;
      }

      const targetTurn = clamp(input.turnRate ?? 0, -1, 1);
      smoothTurnBank += (targetTurn - smoothTurnBank) * clamp(effectiveDt * 10, 0, 1);
      if (Math.abs(targetTurn) < 1e-4 && Math.abs(smoothTurnBank) < 1e-4) {
        smoothTurnBank = 0;
      }

      const move = clamp(smoothMoveBlend, 0, 1.25);
      const runRatio = clamp((move - 0.35) / 0.65, 0, 1);
      const theta = stridePhase * Math.PI * 2;
      const swing = Math.sin(theta);
      const liftL = Math.max(0, swing);
      const liftR = Math.max(0, -swing);
      const bobCycle = Math.sin(theta * 2);

      const combatStance = clamp(input.combatStance ?? 0, 0, 1);
      const swingProg = clamp(input.swingProgress ?? 0, 0, 1);
      const activeSlash = swingProg > 1e-4 ? Math.sin(swingProg * Math.PI) : 0;

      const hips = bones.get("hips");
      const hipsRest = restPositions.get("hips");
      if (hips && hipsRest) {
        const bobAmp = grounded ? (0.032 + runRatio * 0.024) * move : 0;
        const runDrop = grounded ? runRatio * 0.055 * move : 0.04;
        hips.position.set(
          hipsRest.x + smoothTurnBank * 0.05 * move,
          hipsRest.y + bobCycle * bobAmp - runDrop,
          hipsRest.z,
        );
      }

      const hipTwist = swing * (0.11 + runRatio * 0.06) * move;
      const torsoLean = (0.07 + runRatio * 0.22) * move + combatStance * 0.08;
      const slashTwist = activeSlash * 0.55;
      deltaAccum += applyBoneRot("hips", torsoLean * 0.25, hipTwist, -smoothTurnBank * 0.14 * move);
      deltaAccum += applyBoneRot("spine", torsoLean * 0.55, -hipTwist * 0.85 - slashTwist * 0.5, -smoothTurnBank * 0.12 * move);
      deltaAccum += applyBoneRot("spine1", torsoLean * 0.25, -hipTwist * 0.35 - slashTwist * 0.3, 0);
      deltaAccum += applyBoneRot("spine2", torsoLean * 0.2, -hipTwist * 0.3 - slashTwist * 0.4, 0);
      deltaAccum += applyBoneRot("head", -torsoLean * 0.45, -smoothTurnBank * 0.24 * move + slashTwist * 0.25, smoothTurnBank * 0.08 * move);

      // Contralateral leg & arm swing: left/right legs oppose each other; arms oppose same-side legs.
      const legAmp = grounded ? (0.48 + runRatio * 0.36) * move : 0.18;
      const kneeLiftAmp = grounded ? (0.52 + runRatio * 0.45) * move : 0.45;
      const baseKnee = grounded ? 0.06 * move : 0.38;

      deltaAccum += applyBoneRot("thigh_l", swing * legAmp, 0, 0.03 * move);
      deltaAccum += applyBoneRot("calf_l", -(baseKnee + liftL * kneeLiftAmp), 0, 0);
      deltaAccum += applyBoneRot("foot_l", -swing * legAmp * 0.28 + liftL * 0.18 * move, 0, 0);
      deltaAccum += applyBoneRot("thigh_r", -swing * legAmp, 0, -0.03 * move);
      deltaAccum += applyBoneRot("calf_r", -(baseKnee + liftR * kneeLiftAmp), 0, 0);
      deltaAccum += applyBoneRot("foot_r", swing * legAmp * 0.28 + liftR * 0.18 * move, 0, 0);

      const armAmp = (0.42 + runRatio * 0.38) * move;
      const leftArmPitch = -swing * armAmp * (1 - combatStance * 0.55) + combatStance * 0.42;
      const rightArmPitch = swing * armAmp * (1 - Math.max(combatStance * 0.45, activeSlash)) + combatStance * 0.38 + activeSlash * 1.15;
      const armOut = 0.08 + move * 0.1 + (grounded ? 0 : 0.32);

      deltaAccum += applyBoneRot("upperarm_l", leftArmPitch, combatStance * 0.28, armOut + combatStance * 0.2);
      deltaAccum += applyBoneRot("lowerarm_l", 0.16 * move + Math.max(0, -swing) * 0.32 * move + combatStance * 0.55, 0, 0.08 * combatStance);
      deltaAccum += applyBoneRot("upperarm_r", rightArmPitch, -activeSlash * 0.65, -armOut - combatStance * 0.16 - activeSlash * 0.25);
      deltaAccum += applyBoneRot("lowerarm_r", 0.16 * move + Math.max(0, swing) * 0.32 * move + combatStance * 0.42 + activeSlash * 0.35, 0, -0.08 * combatStance);

      // Distance-coupled cape / scarf follow-through (no uncoupled time jitter when idle).
      const capeTrail = (0.18 + runRatio * 0.52) * move;
      const capeBounce = Math.cos(theta * 2) * 0.12 * move;
      deltaAccum += applyBoneRot("cape_root", capeTrail + capeBounce, smoothTurnBank * 0.28 * move, -hipTwist * 0.5);
      deltaAccum += applyBoneRot("cape_mid", capeTrail * 0.45 - capeBounce * 0.6, smoothTurnBank * 0.18 * move, 0);
      deltaAccum += applyBoneRot("cape_tip", capeTrail * 0.35 + capeBounce * 0.5, smoothTurnBank * 0.12 * move, 0);

      deltaAccum += applyAdditiveFlinch(safeDt, false);

      if (grounded && (input.leftFootTargetLocal || input.rightFootTargetLocal)) {
        root.updateWorldMatrix(true, true);
        const lSlip = input.leftFootTargetLocal ? solveLeg("l", input.leftFootTargetLocal) : null;
        const rSlip = input.rightFootTargetLocal ? solveLeg("r", input.rightFootTargetLocal) : null;
        if (lSlip !== null && rSlip !== null) lastFootSlip = Math.max(lSlip, rSlip);
        else lastFootSlip = lSlip ?? rSlip;
      } else {
        lastFootSlip = null;
      }
    } else {
      deltaAccum += applyAdditiveFlinch(safeDt, true);
    }

    lastAnimatedDelta = Number(deltaAccum.toFixed(5));
    return buildTelemetry();
  }

  function reset(): void {
    smoothCrouch = 0;
    smoothLean = 0;
    smoothMoveBlend = 0;
    smoothTurnBank = 0;
    stridePhase = 0;
    hitStopRemaining = 0;
    flinchActive = false;
    flinchElapsed = 0;
    flinchPeakIntensity = 0;
    lastFlinchStrength = 0;
    flinchDirLocal.set(0, 0, 1);
    lastFootSlip = null;
    lastAnimatedDelta = 0;
    for (const [name, bone] of bones.entries()) {
      const restR = restRotations.get(name);
      const restP = restPositions.get(name);
      if (restR) {
        bone.rotation.copy(restR);
        basePoseRotations.get(name)?.copy(restR);
      }
      if (restP) bone.position.copy(restP);
    }
    for (const { mesh, position, rotation } of attachedEquipment.values()) {
      mesh.position.set(position[0], position[1], position[2]);
      mesh.rotation.set(rotation[0], rotation[1], rotation[2]);
    }
    root.updateWorldMatrix(true, true);
  }

  return {
    root,
    boardMount,
    backpackMount,
    bones,
    update,
    updateLocomotion,
    triggerHitFlinch,
    triggerHitStop,
    isHitStopped,
    attachRigidEquipment,
    enforceFootLock: measureAndLockFeet,
    getTelemetry: buildTelemetry,
    reset,
  };
}

interface TrailSample {
  bx: number;
  by: number;
  bz: number;
  tx: number;
  ty: number;
  tz: number;
  age: number;
  breakBefore: boolean;
}

/**
 * Lightweight pooled dynamic BufferGeometry weapon slash trail ribbon.
 * Samples weapon base and tip world positions during active swing windows with zero primitive
 * geometry allocations, smooth age/edge alpha fade, and clean clear/dispose lifecycle.
 */
export function createWeaponTrailRibbon(
  scene: THREE.Scene,
  opts?: WeaponTrailRibbonOptions,
): WeaponTrailRibbonHandle {
  const maxSamples = clamp(Math.floor(opts?.maxSamples ?? 32), 4, 256);
  const lifetimeSec = Math.max(0.03, opts?.lifetimeSec ?? 0.18);
  const minDistSq = Math.max(0, opts?.minSampleDistance ?? 0.02) ** 2;
  const opacity = clamp(opts?.opacity ?? 0.85, 0, 1);
  const outerColor = new THREE.Color(opts?.color ?? 0xfff4d6);
  const innerColor = new THREE.Color(opts?.innerColor ?? 0x38bdf8);

  const positions = new Float32Array(maxSamples * 2 * 3);
  const uvs = new Float32Array(maxSamples * 2 * 2);
  const colors = new Float32Array(maxSamples * 2 * 4);
  const indices = new Uint16Array((maxSamples - 1) * 6);

  const geo = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(positions, 3);
  const uvAttr = new THREE.BufferAttribute(uvs, 2);
  const colorAttr = new THREE.BufferAttribute(colors, 4);
  const indexAttr = new THREE.BufferAttribute(indices, 1);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  uvAttr.setUsage(THREE.DynamicDrawUsage);
  colorAttr.setUsage(THREE.DynamicDrawUsage);
  indexAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute("position", posAttr);
  geo.setAttribute("uv", uvAttr);
  geo.setAttribute("color", colorAttr);
  geo.setIndex(indexAttr);
  geo.setDrawRange(0, 0);

  const mat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    vertexColors: true,
    transparent: true,
    opacity,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: opts?.additive === false ? THREE.NormalBlending : THREE.AdditiveBlending,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "pressmake-weapon-trail-ribbon";
  mesh.frustumCulled = false;
  mesh.renderOrder = 4;
  mesh.visible = false;
  mesh.userData.pressmakeRole = "vfx";
  scene.add(mesh);

  const pool: TrailSample[] = Array.from({ length: maxSamples }, () => ({
    bx: 0,
    by: 0,
    bz: 0,
    tx: 0,
    ty: 0,
    tz: 0,
    age: 0,
    breakBefore: false,
  }));
  let head = 0;
  let liveCount = 0;
  let wasActive = false;
  let activeVertexCount = 0;
  let disposed = false;

  const sampleAt = (i: number): TrailSample => pool[(head + i) % maxSamples]!;

  function readVec3(v: RigVec3Like): readonly [number, number, number] {
    return v instanceof THREE.Vector3 ? [v.x, v.y, v.z] : [v[0], v[1], v[2]];
  }

  function rebuild(): number {
    if (liveCount < 2) {
      geo.setDrawRange(0, 0);
      activeVertexCount = 0;
      mesh.visible = false;
      return 0;
    }

    const denom = Math.max(1, liveCount - 1);
    for (let i = 0; i < liveCount; i++) {
      const s = sampleAt(i);
      const life = clamp(1 - s.age / lifetimeSec, 0, 1);
      const u = i / denom;
      const vBase = i * 2;
      const vTip = vBase + 1;

      positions[vBase * 3] = s.bx;
      positions[vBase * 3 + 1] = s.by;
      positions[vBase * 3 + 2] = s.bz;
      positions[vTip * 3] = s.tx;
      positions[vTip * 3 + 1] = s.ty;
      positions[vTip * 3 + 2] = s.tz;

      uvs[vBase * 2] = u;
      uvs[vBase * 2 + 1] = 0;
      uvs[vTip * 2] = u;
      uvs[vTip * 2 + 1] = 1;

      const alphaTip = life * life;
      const alphaBase = alphaTip * 0.25;
      const cb = vBase * 4;
      colors[cb] = innerColor.r;
      colors[cb + 1] = innerColor.g;
      colors[cb + 2] = innerColor.b;
      colors[cb + 3] = alphaBase;
      const ct = vTip * 4;
      colors[ct] = outerColor.r;
      colors[ct + 1] = outerColor.g;
      colors[ct + 2] = outerColor.b;
      colors[ct + 3] = alphaTip;
    }

    let idxCount = 0;
    let segments = 0;
    for (let i = 1; i < liveCount; i++) {
      if (sampleAt(i).breakBefore) continue;
      const a = (i - 1) * 2;
      const b = a + 1;
      const c = i * 2;
      const d = c + 1;
      indices[idxCount++] = a;
      indices[idxCount++] = b;
      indices[idxCount++] = c;
      indices[idxCount++] = b;
      indices[idxCount++] = d;
      indices[idxCount++] = c;
      segments += 1;
    }

    posAttr.needsUpdate = true;
    uvAttr.needsUpdate = true;
    colorAttr.needsUpdate = true;
    indexAttr.needsUpdate = true;
    geo.setDrawRange(0, idxCount);
    activeVertexCount = segments > 0 ? liveCount * 2 : 0;
    mesh.visible = segments > 0;
    return segments;
  }

  function update(baseWorld: RigVec3Like, tipWorld: RigVec3Like, active: boolean, dt: number): number {
    if (disposed) return 0;
    const safeDt = Math.max(0, Number.isFinite(dt) ? dt : 0);

    for (let i = 0; i < liveCount; i++) {
      sampleAt(i).age += safeDt;
    }
    while (liveCount > 0 && sampleAt(0).age >= lifetimeSec) {
      head = (head + 1) % maxSamples;
      liveCount -= 1;
    }

    if (active) {
      const [bx, by, bz] = readVec3(baseWorld);
      const [tx, ty, tz] = readVec3(tipWorld);
      let shouldEmit = !wasActive || liveCount === 0;
      if (!shouldEmit && liveCount > 0) {
        const prev = sampleAt(liveCount - 1);
        const dTipSq = (tx - prev.tx) ** 2 + (ty - prev.ty) ** 2 + (tz - prev.tz) ** 2;
        const dBaseSq = (bx - prev.bx) ** 2 + (by - prev.by) ** 2 + (bz - prev.bz) ** 2;
        shouldEmit = dTipSq >= minDistSq || dBaseSq >= minDistSq;
      }
      if (shouldEmit) {
        if (liveCount === maxSamples) {
          head = (head + 1) % maxSamples;
          liveCount -= 1;
        }
        const dst = sampleAt(liveCount);
        dst.bx = bx;
        dst.by = by;
        dst.bz = bz;
        dst.tx = tx;
        dst.ty = ty;
        dst.tz = tz;
        dst.age = 0;
        dst.breakBefore = !wasActive;
        liveCount += 1;
      }
      wasActive = true;
    } else {
      wasActive = false;
    }

    return rebuild();
  }

  function clear(): void {
    head = 0;
    liveCount = 0;
    wasActive = false;
    activeVertexCount = 0;
    geo.setDrawRange(0, 0);
    mesh.visible = false;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clear();
    mesh.removeFromParent();
    geo.dispose();
    mat.dispose();
  }

  return {
    mesh,
    update,
    getSampleCount: () => liveCount,
    getVertexCount: () => activeVertexCount,
    clear,
    dispose,
  };
}
