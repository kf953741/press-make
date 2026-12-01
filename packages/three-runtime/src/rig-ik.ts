import * as THREE from "three";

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

export interface ActorContract {
  readonly schemaVersion: 1;
  readonly actorId: string;
  readonly role: "humanoid_actor" | "vehicle_prop" | "environment_prop";
  readonly heightMeters: number;
  readonly recommendedScale: number;
  readonly pivotOffsetY: number;
  readonly pivotGrounded: boolean;
  readonly jointCount: number;
  readonly boneMap: Partial<Record<HumanoidBoneName, string>>;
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

export interface PoseTelemetry {
  readonly activeBoneCount: number;
  readonly animatedBoneDelta: number;
  readonly footSlipMeters: number | null;
}

export interface HumanoidPoseController {
  readonly root: THREE.Group;
  readonly boardMount: THREE.Group;
  readonly backpackMount: THREE.Group;
  readonly bones: ReadonlyMap<HumanoidBoneName, THREE.Object3D>;
  update(input: RiderPoseInput, dt: number): PoseTelemetry;
  enforceFootLock(leftAnchorLocal: THREE.Vector3, rightAnchorLocal: THREE.Vector3): number | null;
  getTelemetry(): PoseTelemetry;
  reset(): void;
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

  let smoothCrouch = 0;
  let smoothLean = 0;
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

  function applyBoneRot(name: HumanoidBoneName, dx: number, dy: number, dz: number): number {
    const bone = bones.get(name);
    const rest = restRotations.get(name);
    if (!bone || !rest) return 0;
    const prevX = bone.rotation.x;
    const prevY = bone.rotation.y;
    const prevZ = bone.rotation.z;
    bone.rotation.set(rest.x + dx, rest.y + dy, rest.z + dz);
    return Math.abs(bone.rotation.x - prevX) + Math.abs(bone.rotation.y - prevY) + Math.abs(bone.rotation.z - prevZ);
  }

  function update(input: RiderPoseInput, dt: number): PoseTelemetry {
    const speedFactor = clamp(input.speed / 28, 0, 1.2);
    const targetCrouch = clamp(
      0.16 + speedFactor * 0.24 + input.landingCompression * 0.45 + (input.grounded ? 0 : -0.08),
      0.04,
      0.78,
    );
    smoothCrouch += (targetCrouch - smoothCrouch) * clamp(dt * 11, 0, 1);
    smoothLean += (input.carveAngle - smoothLean) * clamp(dt * 10, 0, 1);

    const hips = bones.get("hips");
    const hipsRest = restPositions.get("hips");
    if (hips && hipsRest) {
      hips.position.set(
        hipsRest.x + smoothLean * 0.09,
        hipsRest.y - smoothCrouch * 0.22,
        hipsRest.z,
      );
    }

    let deltaAccum = 0;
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

    if (input.grounded) {
      measureAndLockFeet(leftAnchor, rightAnchor);
    } else {
      lastFootSlip = null;
    }

    lastAnimatedDelta = Number(deltaAccum.toFixed(5));
    return {
      activeBoneCount: bones.size,
      animatedBoneDelta: lastAnimatedDelta,
      footSlipMeters: lastFootSlip,
    };
  }

  function reset(): void {
    smoothCrouch = 0;
    smoothLean = 0;
    lastFootSlip = null;
    lastAnimatedDelta = 0;
    for (const [name, bone] of bones.entries()) {
      const restR = restRotations.get(name);
      const restP = restPositions.get(name);
      if (restR) bone.rotation.copy(restR);
      if (restP) bone.position.copy(restP);
    }
  }

  return {
    root,
    boardMount,
    backpackMount,
    bones,
    update,
    enforceFootLock: measureAndLockFeet,
    getTelemetry() {
      return {
        activeBoneCount: bones.size,
        animatedBoneDelta: lastAnimatedDelta,
        footSlipMeters: lastFootSlip,
      };
    },
    reset,
  };
}
