import * as THREE from "three";
import type { ActorContract } from "./rig-ik.js";
import type { IndexedHumanoidCanonicalRole } from "./voxa-humanoid-skeleton.js";
import { resolveIndexedHumanoid52BonesInObject3D } from "./voxa-humanoid-three.js";

/** Canonical semantic sockets exposed uniformly for every 3D actor (rigged or static). */
export const STANDARD_ACTOR_SOCKETS = [
  "rightHand",
  "leftHand",
  "chest",
  "head",
  "leftFoot",
  "rightFoot",
] as const;

export type StandardActorSocketName = (typeof STANDARD_ACTOR_SOCKETS)[number];
export type ActorSocketName = StandardActorSocketName | (string & {});

export type SocketResolutionSource = "socket-map" | "author-node" | "bone" | "aabb-anchor";

export type SocketVec3Like = THREE.Vector3 | readonly [number, number, number];

export interface SocketGripTransform {
  readonly position?: SocketVec3Like;
  /** Local Euler angles `[x, y, z]` in radians. Ignored if `quaternion` is also provided. */
  readonly rotation?: THREE.Euler | readonly [number, number, number];
  readonly quaternion?: THREE.Quaternion | readonly [number, number, number, number];
  readonly scale?: number | SocketVec3Like;
}

export interface ActorContractWithSocketMap extends Partial<ActorContract> {
  /** Optional explicit semantic socket -> scene node name map. */
  readonly socketMap?: Readonly<Partial<Record<string, string>>>;
}

export interface ResolveActorSocketsOptions {
  readonly contract?: ActorContractWithSocketMap | null;
  /** Explicit semantic socket -> scene node name overrides (takes priority over contract.socketMap). */
  readonly socketMap?: Readonly<Partial<Record<string, string>>>;
  /** Explicit semantic socket -> pre-resolved Object3D overrides. */
  readonly explicitSockets?: Readonly<Partial<Record<string, THREE.Object3D>>>;
  /** Optional calibration offsets applied to each resolved socket anchor (e.g. Workshop grip/offset tuning). */
  readonly socketOffsets?: Readonly<Partial<Record<string, SocketGripTransform>>>;
  /**
   * Character-local unit vector pointing toward the character's LEFT side (used only for AABB fallback anchors).
   * Defaults to right-handed glTF `+Z`-forward convention: `[1, 0, 0]` = left, `[-1, 0, 0]` = right.
   * Never inferred from screen space.
   */
  readonly localLeftAxis?: SocketVec3Like;
  /**
   * When true and `localLeftAxis` is omitted, rotates the default `+X` left axis by `contract.facingYawDeg`
   * (useful when `root` has not yet been rotated by `facingYawDeg`). Default false.
   */
  readonly applyContractFacingYaw?: boolean;
}

export interface ResolvedSocketBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly size: readonly [number, number, number];
}

export interface ResolvedSocketEntry {
  readonly name: StandardActorSocketName | string;
  readonly node: THREE.Object3D;
  readonly parentNode: THREE.Object3D;
  readonly source: SocketResolutionSource;
  readonly matchedNodeName: string | null;
  readonly ownedByResolver: boolean;
}

export interface SocketAttachmentHandle {
  readonly socketName: StandardActorSocketName | string;
  readonly socket: THREE.Object3D;
  readonly object: THREE.Object3D;
  readonly attached: boolean;
  /** Idempotent detach handle. Removes `object` from the socket without disposing caller-owned assets. */
  detach(): void;
}

export interface ActorSocketResolver {
  readonly root: THREE.Object3D;
  readonly sockets: Readonly<Record<StandardActorSocketName, THREE.Object3D>>;
  readonly entries: ReadonlyMap<string, ResolvedSocketEntry>;
  readonly restBounds: ResolvedSocketBounds;
  getSocket(name: ActorSocketName): THREE.Object3D | null;
  getSocketInfo(name: ActorSocketName): ResolvedSocketEntry | null;
  attachToSocket(
    name: ActorSocketName,
    object: THREE.Object3D,
    localGrip?: SocketGripTransform,
  ): SocketAttachmentHandle;
  getSocketWorldPosition(name: ActorSocketName, out?: THREE.Vector3): THREE.Vector3 | null;
  getSocketWorldTransform(name: ActorSocketName): {
    readonly position: THREE.Vector3;
    readonly quaternion: THREE.Quaternion;
    readonly scale: THREE.Vector3;
  } | null;
  detachAll(): void;
  /** Detaches all attachments and removes resolver-created anchor nodes without disposing caller assets. */
  dispose(): void;
}

const AUTHOR_SOCKET_PREFIX_RE = /^(?:Socket|Mount|Anchor)[_.-]+/i;
const actorResolvers = new WeakMap<THREE.Object3D, ActorSocketResolver>();
const attachmentOwners = new WeakMap<THREE.Object3D, SocketAttachmentHandle>();

const SOCKET_ALIAS_TO_STANDARD: Readonly<Record<string, StandardActorSocketName>> = {
  // rightHand
  righthand: "rightHand",
  handright: "rightHand",
  handr: "rightHand",
  rhand: "rightHand",
  handitemr: "rightHand",
  righthanditem: "rightHand",
  rightweapon: "rightHand",
  weaponr: "rightHand",
  weaponright: "rightHand",
  weapon: "rightHand",
  // leftHand
  lefthand: "leftHand",
  handleft: "leftHand",
  handl: "leftHand",
  lhand: "leftHand",
  handiteml: "leftHand",
  lefthanditem: "leftHand",
  leftweapon: "leftHand",
  weaponl: "leftHand",
  weaponleft: "leftHand",
  shield: "leftHand",
  offhand: "leftHand",
  // chest
  chest: "chest",
  upperchest: "chest",
  torso: "chest",
  backpack: "chest",
  backpacksocket: "chest",
  spine2: "chest",
  spine1: "chest",
  // head
  head: "head",
  headsocket: "head",
  helmet: "head",
  // leftFoot
  leftfoot: "leftFoot",
  footleft: "leftFoot",
  footl: "leftFoot",
  lfoot: "leftFoot",
  leftankle: "leftFoot",
  anklel: "leftFoot",
  // rightFoot
  rightfoot: "rightFoot",
  footright: "rightFoot",
  footr: "rightFoot",
  rfoot: "rightFoot",
  rightankle: "rightFoot",
  ankler: "rightFoot",
};

/** Ordered canonical boneMap keys (from ActorContract.boneMap) per semantic socket. */
const CONTRACT_BONE_KEYS: Readonly<Record<StandardActorSocketName, readonly string[]>> = {
  rightHand: ["hand_item_r", "hand_r"],
  leftHand: ["hand_item_l", "hand_l"],
  chest: ["spine2", "spine1", "spine"],
  head: ["head"],
  leftFoot: ["foot_l"],
  rightFoot: ["foot_r"],
};

const EXTENDED_BONE_SOCKETS = ["hips", "back"] as const;
type ExtendedBoneSocketName = (typeof EXTENDED_BONE_SOCKETS)[number];
type SemanticBoneSocketName = StandardActorSocketName | ExtendedBoneSocketName;

const EXTENDED_CONTRACT_BONE_KEYS: Readonly<Record<ExtendedBoneSocketName, readonly string[]>> = {
  hips: ["hips"],
  back: ["backpack_socket", "spine2", "spine1", "spine"],
};

const VOXA_52_SOCKET_ROLES: Readonly<Record<SemanticBoneSocketName, readonly IndexedHumanoidCanonicalRole[]>> = {
  hips: ["hips"],
  chest: ["spine2", "spine1", "spine"],
  back: ["spine2", "spine1", "spine"],
  head: ["head"],
  leftHand: ["hand_l"],
  rightHand: ["hand_r"],
  leftFoot: ["foot_l"],
  rightFoot: ["foot_r"],
};

const EXTENDED_BONE_ALIAS_TIERS: Readonly<Record<ExtendedBoneSocketName, readonly (readonly string[])[]>> = {
  hips: [
    [
      "mixamorighips",
      "hips",
      "hip",
      "pelvis",
      "bip01pelvis",
      "jbipchips",
      "defhips",
      "ccbasepelvis",
    ],
  ],
  back: [
    ["backpacksocket", "backpack"],
    [
      "mixamorigspine2",
      "upperchest",
      "chest",
      "spine2",
      "spine02",
      "jbipcupperchest",
      "jbipcchest",
      "defspine002",
      "bip01spine2",
    ],
    ["mixamorigspine1", "spine1", "spine01", "torso", "bip01spine1", "defspine001"],
    ["mixamorigspine", "spine", "bip01spine"],
  ],
};

/**
 * Tiered bone-name aliases (normalized alphanumeric lowercase without separators).
 * Higher tiers are preferred; within a tier, a match must resolve to a single unique bone node.
 */
const BONE_ALIAS_TIERS: Readonly<Record<StandardActorSocketName, readonly (readonly string[])[]>> = {
  rightHand: [
    ["handitemr", "righthanditem", "handitemright"],
    [
      "mixamorigrighthand",
      "righthand",
      "handr",
      "rhand",
      "bip01rhand",
      "jbiprhand",
      "defhandr",
      "wristr",
      "rightwrist",
    ],
  ],
  leftHand: [
    ["handiteml", "lefthanditem", "handitemleft"],
    [
      "mixamoriglefthand",
      "lefthand",
      "handl",
      "lhand",
      "bip01lhand",
      "jbiplhand",
      "defhandl",
      "wristl",
      "leftwrist",
    ],
  ],
  chest: [
    [
      "mixamorigspine2",
      "upperchest",
      "chest",
      "spine2",
      "spine02",
      "jbipcupperchest",
      "jbipcchest",
      "defspine002",
      "bip01spine2",
    ],
    ["mixamorigspine1", "spine1", "spine01", "torso", "bip01spine1", "defspine001"],
    ["mixamorigspine", "spine", "bip01spine"],
  ],
  head: [
    ["mixamorighead", "head", "bip01head", "jbipchead", "defhead"],
  ],
  leftFoot: [
    [
      "mixamorigleftfoot",
      "leftfoot",
      "footl",
      "lfoot",
      "bip01lfoot",
      "jbiplfoot",
      "deffootl",
      "anklel",
      "leftankle",
    ],
  ],
  rightFoot: [
    [
      "mixamorigrightfoot",
      "rightfoot",
      "footr",
      "rfoot",
      "bip01rfoot",
      "jbiprfoot",
      "deffootr",
      "ankler",
      "rightankle",
    ],
  ],
};

function cleanToken(raw: string): string {
  const tail = raw.includes(":") ? raw.slice(raw.lastIndexOf(":") + 1) : raw;
  return tail
    .trim()
    .replace(AUTHOR_SOCKET_PREFIX_RE, "")
    .replace(/(?:_socket|socket)$/i, (match, offset) => (offset > 0 ? "" : match))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function normalizeBoneToken(raw: string): string {
  const tail = raw.includes(":") ? raw.slice(raw.lastIndexOf(":") + 1) : raw;
  return tail.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Normalize a standard socket name or legacy boundary alias (e.g. `"handRight"`, `"footLeft"`,
 * `"Socket_RightHand"`, `"backpack"`) to a canonical `StandardActorSocketName`, or `null` if custom.
 */
export function normalizeActorSocketName(name: string): StandardActorSocketName | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  if ((STANDARD_ACTOR_SOCKETS as readonly string[]).includes(trimmed)) {
    return trimmed as StandardActorSocketName;
  }
  const token = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (Object.hasOwn(SOCKET_ALIAS_TO_STANDARD, token)) return SOCKET_ALIAS_TO_STANDARD[token]!;
  const cleaned = cleanToken(trimmed);
  return Object.hasOwn(SOCKET_ALIAS_TO_STANDARD, cleaned) ? SOCKET_ALIAS_TO_STANDARD[cleaned]! : null;
}

function applyGripTransform(target: THREE.Object3D, grip?: SocketGripTransform): void {
  if (!grip) return;
  if (grip.position) {
    if (grip.position instanceof THREE.Vector3) {
      target.position.copy(grip.position);
    } else {
      target.position.set(grip.position[0], grip.position[1], grip.position[2]);
    }
  }
  if (grip.quaternion) {
    if (grip.quaternion instanceof THREE.Quaternion) {
      target.quaternion.copy(grip.quaternion);
    } else {
      target.quaternion.set(grip.quaternion[0], grip.quaternion[1], grip.quaternion[2], grip.quaternion[3]);
    }
  } else if (grip.rotation) {
    if (grip.rotation instanceof THREE.Euler) {
      target.rotation.copy(grip.rotation);
    } else {
      target.rotation.set(grip.rotation[0], grip.rotation[1], grip.rotation[2]);
    }
  }
  if (grip.scale !== undefined) {
    if (typeof grip.scale === "number") {
      if (Number.isFinite(grip.scale) && grip.scale > 0) target.scale.setScalar(grip.scale);
    } else if (grip.scale instanceof THREE.Vector3) {
      target.scale.copy(grip.scale);
    } else {
      target.scale.set(grip.scale[0], grip.scale[1], grip.scale[2]);
    }
  }
}

function resolveLocalLeftAxis(options: ResolveActorSocketsOptions): THREE.Vector3 {
  const axis = options.localLeftAxis ?? options.contract?.localLeftAxis;
  if (axis) {
    const v =
      axis instanceof THREE.Vector3 ? axis.clone() : new THREE.Vector3(...axis);
    const lengthSq = v.lengthSq();
    if (Number.isFinite(lengthSq) && lengthSq > 1e-8) return v.normalize();
  }
  // glTF + Three.js right-handed Y-up, +Z forward => up(0,1,0) x forward(0,0,1) = (+1,0,0) character LEFT.
  const left = new THREE.Vector3(1, 0, 0);
  const yawDeg = options.applyContractFacingYaw ? (options.contract?.facingYawDeg ?? 0) : 0;
  if (Number.isFinite(yawDeg) && Math.abs(yawDeg) > 1e-6) {
    left.applyAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(yawDeg)).normalize();
  }
  return left;
}

/**
 * Compute normalized rest/fitted AABB in `root`'s local coordinate space ONCE (never per-frame,
 * never calling SkinnedMesh.computeBoundingBox on animated bone poses).
 */
function computeRestLocalBounds(
  root: THREE.Object3D,
  contract?: ActorContractWithSocketMap | null,
): ResolvedSocketBounds {
  const v = new THREE.Vector3();
  const min = new THREE.Vector3(Infinity, Infinity, Infinity);
  const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  let found = false;

  const visit = (obj: THREE.Object3D, toLocal: THREE.Matrix4): void => {
    if (obj.userData.ignoreBounds === true || !obj.visible) return;
    const mesh = obj as THREE.Mesh;
    const pos = mesh.isMesh ? mesh.geometry.getAttribute("position") : undefined;
    if (pos) {
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(toLocal);
        if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) continue;
        min.min(v);
        max.max(v);
        found = true;
      }
    }
    const childToLocal = new THREE.Matrix4();
    for (const child of obj.children) {
      if (child.matrixAutoUpdate) child.updateMatrix();
      visit(child, childToLocal.multiplyMatrices(toLocal, child.matrix));
    }
  };
  visit(root, new THREE.Matrix4());

  if (found && Number.isFinite(min.x) && Number.isFinite(max.x)) {
    const sx = Math.max(0.15, max.x - min.x);
    const sy = Math.max(0.2, max.y - min.y);
    const sz = Math.max(0.15, max.z - min.z);
    return {
      min: [min.x, min.y, min.z],
      max: [max.x, max.y, max.z],
      size: [sx, sy, sz],
    };
  }

  const h = typeof contract?.heightMeters === "number" && Number.isFinite(contract.heightMeters) && contract.heightMeters > 0
    ? contract.heightMeters
    : 1.75;
  const halfW = h * 0.24;
  const halfD = h * 0.17;
  return {
    min: [-halfW, 0, -halfD],
    max: [halfW, h, halfD],
    size: [halfW * 2, h, halfD * 2],
  };
}

function collectNodes(root: THREE.Object3D): {
  byExactName: Map<string, THREE.Object3D[]>;
  authorNodes: THREE.Object3D[];
  bones: THREE.Object3D[];
  nonMeshRigNodes: THREE.Object3D[];
} {
  const byExactName = new Map<string, THREE.Object3D[]>();
  const authorNodes: THREE.Object3D[] = [];
  const bones: THREE.Object3D[] = [];
  const nonMeshRigNodes: THREE.Object3D[] = [];

  function visit(obj: THREE.Object3D): void {
    if (obj.userData.pmResolverSocket || (obj !== root && attachmentOwners.has(obj))) return;
    if (obj.name) {
      const list = byExactName.get(obj.name);
      if (list) list.push(obj);
      else byExactName.set(obj.name, [obj]);
      if (AUTHOR_SOCKET_PREFIX_RE.test(obj.name.slice(obj.name.lastIndexOf(":") + 1))) {
        authorNodes.push(obj);
      }
    }
    if ((obj as THREE.Bone).isBone) {
      bones.push(obj);
    } else if (obj !== root && !(obj as THREE.Mesh).isMesh && obj.name && !obj.userData?.pmResolverSocket) {
      nonMeshRigNodes.push(obj);
    }
    for (const child of obj.children) visit(child);
  }
  visit(root);

  return { byExactName, authorNodes, bones, nonMeshRigNodes };
}

function findUniqueByExactName(
  byExactName: Map<string, THREE.Object3D[]>,
  name: string,
): THREE.Object3D | null {
  const list = byExactName.get(name);
  if (!list || list.length !== 1) return null;
  return list[0]!;
}

function findUniqueBoneByAliases(
  candidates: readonly THREE.Object3D[],
  tiers: readonly (readonly string[])[],
): THREE.Object3D | null {
  for (const aliases of tiers) {
    const aliasSet = new Set(aliases);
    const exactMatches: THREE.Object3D[] = [];
    for (const node of candidates) {
      if (!node.name) continue;
      const norm = normalizeBoneToken(node.name);
      if (aliasSet.has(norm)) exactMatches.push(node);
    }
    if (exactMatches.length === 1) return exactMatches[0]!;
    if (exactMatches.length > 1) return null; // ambiguous at this tier

    // Suffix match (e.g. "Armature_mixamorigRightHand" or "HeroRig_Hand_R")
    const suffixMatches: THREE.Object3D[] = [];
    for (const node of candidates) {
      if (!node.name) continue;
      const norm = normalizeBoneToken(node.name);
      if (aliases.some((alias) => alias.length >= 5 && norm.endsWith(alias))) {
        suffixMatches.push(node);
      }
    }
    if (suffixMatches.length === 1) return suffixMatches[0]!;
    if (suffixMatches.length > 1) return null; // ambiguous
  }
  return null;
}

function computeAabbAnchorPosition(
  socket: StandardActorSocketName,
  bounds: ResolvedSocketBounds,
  leftAxis: THREE.Vector3,
): THREE.Vector3 {
  const cx = (bounds.min[0] + bounds.max[0]) * 0.5;
  const cz = (bounds.min[2] + bounds.max[2]) * 0.5;
  const minY = bounds.min[1];
  const h = bounds.size[1];
  // Span along the character's local left-right axis.
  const lateralExtent =
    Math.abs(leftAxis.x) * bounds.size[0] +
    Math.abs(leftAxis.y) * bounds.size[1] +
    Math.abs(leftAxis.z) * bounds.size[2];
  const w = Math.max(0.25, lateralExtent);

  switch (socket) {
    case "head":
      return new THREE.Vector3(cx, minY + h * 0.90, cz);
    case "chest":
      return new THREE.Vector3(cx, minY + h * 0.68, cz);
    case "leftHand":
      return new THREE.Vector3(
        cx + leftAxis.x * (w * 0.43),
        minY + h * 0.52 + leftAxis.y * (w * 0.43),
        cz + leftAxis.z * (w * 0.43),
      );
    case "rightHand":
      return new THREE.Vector3(
        cx - leftAxis.x * (w * 0.43),
        minY + h * 0.52 - leftAxis.y * (w * 0.43),
        cz - leftAxis.z * (w * 0.43),
      );
    case "leftFoot":
      return new THREE.Vector3(
        cx + leftAxis.x * (w * 0.16),
        minY + h * 0.04 + leftAxis.y * (w * 0.16),
        cz + leftAxis.z * (w * 0.16),
      );
    case "rightFoot":
      return new THREE.Vector3(
        cx - leftAxis.x * (w * 0.16),
        minY + h * 0.04 - leftAxis.y * (w * 0.16),
        cz - leftAxis.z * (w * 0.16),
      );
  }
}

function createOwnedAnchor(name: string, parent: THREE.Object3D, localPos?: THREE.Vector3): THREE.Group {
  const anchor = new THREE.Group();
  anchor.name = `pm_socket_${name}`;
  anchor.userData.ignoreBounds = true;
  anchor.userData.pmResolverSocket = name;
  if (localPos) anchor.position.copy(localPos);
  parent.add(anchor);
  return anchor;
}

/**
 * Unified bone and anchor socket resolver for a rigged or static actor. Each root reuses its resolved
 * sockets until disposal. Dispose the existing resolver before recalibrating the root with new options.
 *
 * Resolution priority per canonical socket (`rightHand`, `leftHand`, `chest`, `head`, `leftFoot`, `rightFoot`):
 *   1. Explicit `options.explicitSockets` / `options.socketMap` / `contract.socketMap` or author `Socket_*` / `Mount_*` / `Anchor_*` nodes;
 *   2. Unique bone node matched via `contract.boneMap` or standard humanoid bone aliases;
 *   3. Computed fixed anchor placed ONCE from normalized rest/fitted local AABB along the character's local left-right axis.
 */
export function resolveActorSockets(
  root: THREE.Object3D,
  options: ResolveActorSocketsOptions = {},
): ActorSocketResolver {
  const previous = actorResolvers.get(root);
  if (previous) return previous;
  const restBounds = computeRestLocalBounds(root, options.contract);
  const leftAxis = resolveLocalLeftAxis(options);
  const nodes = collectNodes(root);
  const voxa52 = resolveIndexedHumanoid52BonesInObject3D(root);
  const normalizeExtendedSocketKey = (raw: string): string => {
    const standard = normalizeActorSocketName(raw);
    if (standard) return standard;
    const cleaned = cleanToken(raw);
    if (cleaned === "hips" || cleaned === "hip" || cleaned === "pelvis") return "hips";
    if (cleaned === "back") return "back";
    return raw.trim();
  };
  const socketKey = normalizeExtendedSocketKey;
  const mappedNames = new Map<string, string>();
  for (const map of [options.contract?.socketMap, options.socketMap]) {
    for (const [key, name] of Object.entries(map ?? {})) {
      if (typeof name === "string" && name.trim()) mappedNames.set(socketKey(key), name.trim());
    }
  }
  const explicit = new Map(Object.entries(options.explicitSockets ?? {}).map(([key, node]) => [socketKey(key), node]));
  const offsets = new Map(Object.entries(options.socketOffsets ?? {}).map(([key, transform]) => [socketKey(key), transform]));
  const entries = new Map<string, ResolvedSocketEntry>();
  const ownedAnchors: THREE.Group[] = [];
  const register = (name: string, target: THREE.Object3D, source: SocketResolutionSource, position?: THREE.Vector3): THREE.Object3D => {
    const grip = offsets.get(name);
    const ownedByResolver = source === "bone" || source === "aabb-anchor" || !!grip;
    const node = ownedByResolver ? createOwnedAnchor(name, target) : target;
    if (ownedByResolver) {
      applyGripTransform(node, grip);
      if (position) node.position.add(position);
      ownedAnchors.push(node as THREE.Group);
    }
    entries.set(name, {
      name, node, source, ownedByResolver,
      parentNode: ownedByResolver ? target : (target.parent ?? root),
      matchedNodeName: source !== "aabb-anchor" ? target.name || null : null,
    });
    return node;
  };
  const mappedSocket = (name: string) => explicit.get(name) ??
    findUniqueByExactName(nodes.byExactName, mappedNames.get(name) ?? "");
  const boneCandidates = nodes.bones.length ? nodes.bones : nodes.nonMeshRigNodes;
  const findVoxa52Bone = (name: SemanticBoneSocketName): THREE.Object3D | null => {
    if (!voxa52) return null;
    for (const role of VOXA_52_SOCKET_ROLES[name]) {
      const bone = voxa52.boneByRole.get(role);
      if (bone) return bone;
    }
    return null;
  };
  const findBone = (name: StandardActorSocketName): THREE.Object3D | null => {
    const map = options.contract?.boneMap as Record<string, string | undefined> | undefined;
    for (const key of CONTRACT_BONE_KEYS[name]) {
      const match = findUniqueByExactName(nodes.byExactName, map?.[key] ?? "");
      if (match) return match;
    }
    return findUniqueBoneByAliases(boneCandidates, BONE_ALIAS_TIERS[name]) ?? findVoxa52Bone(name);
  };
  const findExtendedBone = (name: ExtendedBoneSocketName): THREE.Object3D | null => {
    const map = options.contract?.boneMap as Record<string, string | undefined> | undefined;
    for (const key of EXTENDED_CONTRACT_BONE_KEYS[name]) {
      const match = findUniqueByExactName(nodes.byExactName, map?.[key] ?? "");
      if (match) return match;
    }
    return findUniqueBoneByAliases(boneCandidates, EXTENDED_BONE_ALIAS_TIERS[name]) ?? findVoxa52Bone(name);
  };
  const standardSockets = {} as Record<StandardActorSocketName, THREE.Object3D>;
  for (const name of STANDARD_ACTOR_SOCKETS) {
    const mapped = mappedSocket(name);
    const authors = nodes.authorNodes.filter((node) => normalizeActorSocketName(node.name) === name);
    const canonical = authors.filter((node) => cleanToken(node.name) === name.toLowerCase());
    const preferred = canonical.length ? canonical : authors;
    const author = preferred.length === 1 ? preferred[0] : undefined;
    const bone = mapped || author ? null : findBone(name);
    standardSockets[name] = mapped ? register(name, mapped, "socket-map")
      : author ? register(name, author, "author-node")
      : bone ? register(name, bone, "bone")
      : register(name, root, "aabb-anchor", computeAabbAnchorPosition(name, restBounds, leftAxis));
  }
  for (const name of EXTENDED_BONE_SOCKETS) {
    const mapped = mappedSocket(name);
    const authors = nodes.authorNodes.filter((node) => normalizeExtendedSocketKey(node.name) === name);
    const canonical = authors.filter((node) => cleanToken(node.name) === name.toLowerCase());
    const preferred = canonical.length ? canonical : authors;
    const author = preferred.length === 1 ? preferred[0] : undefined;
    const bone = mapped || author ? null : findExtendedBone(name);
    if (mapped) register(name, mapped, "socket-map");
    else if (author) register(name, author, "author-node");
    else if (bone) register(name, bone, "bone");
  }
  for (const name of new Set([...mappedNames.keys(), ...explicit.keys(), ...nodes.authorNodes.map((node) => node.name)])) {
    if (!name || entries.has(name) || entries.has(socketKey(name))) continue;
    const mapped = mappedSocket(name);
    const author = findUniqueByExactName(nodes.byExactName, name);
    if (mapped) register(name, mapped, "socket-map");
    else if (author && nodes.authorNodes.includes(author)) {
      register(name, author, "author-node");
      const stripped = name.replace(AUTHOR_SOCKET_PREFIX_RE, "").trim();
      if (stripped && stripped !== name && !entries.has(stripped) && !normalizeActorSocketName(stripped)) {
        register(stripped, author, "author-node");
      }
    }
  }

  root.updateWorldMatrix(true, true);

  let disposed = false;
  const activeAttachments = new Set<SocketAttachmentHandle>();

  const lookupEntry = (name: ActorSocketName): ResolvedSocketEntry | null => {
    if (disposed || typeof name !== "string") return null;
    const key = socketKey(name);
    return entries.get(key) ?? (key === "back" ? (entries.get("chest") ?? null) : null);
  };

  const getSocket = (name: ActorSocketName): THREE.Object3D | null => lookupEntry(name)?.node ?? null;

  const getSocketInfo = (name: ActorSocketName): ResolvedSocketEntry | null => lookupEntry(name);

  const attachToSocket = (
    name: ActorSocketName,
    object: THREE.Object3D,
    localGrip?: SocketGripTransform,
  ): SocketAttachmentHandle => {
    if (disposed) {
      throw new Error("Cannot attach to a disposed ActorSocketResolver");
    }
    const entry = lookupEntry(name);
    if (!entry) {
      throw new Error(`Unknown actor socket: "${String(name)}"`);
    }
    const socket = entry.node;
    for (let ancestor: THREE.Object3D | null = socket; ancestor; ancestor = ancestor.parent) {
      if (ancestor === object) throw new Error("Socket attachment would create a scene hierarchy cycle");
    }
    attachmentOwners.get(object)?.detach();
    object.removeFromParent();
    object.position.set(0, 0, 0);
    object.rotation.set(0, 0, 0);
    object.scale.set(1, 1, 1);
    applyGripTransform(object, localGrip);
    socket.add(object);
    object.updateWorldMatrix(true, true);

    let isAttached = true;
    const handle: SocketAttachmentHandle = {
      socketName: entry.name,
      socket,
      object,
      get attached() {
        return isAttached && object.parent === socket;
      },
      detach() {
        if (!isAttached) return;
        isAttached = false;
        activeAttachments.delete(handle);
        if (attachmentOwners.get(object) !== handle) return;
        attachmentOwners.delete(object);
        if (object.parent === socket) {
          socket.remove(object);
        }
      },
    };
    activeAttachments.add(handle);
    attachmentOwners.set(object, handle);
    return handle;
  };

  const getSocketWorldPosition = (
    name: ActorSocketName,
    out = new THREE.Vector3(),
  ): THREE.Vector3 | null => {
    const socket = getSocket(name);
    if (!socket) return null;
    socket.updateWorldMatrix(true, false);
    return socket.getWorldPosition(out);
  };

  const getSocketWorldTransform = (name: ActorSocketName) => {
    const socket = getSocket(name);
    if (!socket) return null;
    socket.updateWorldMatrix(true, false);
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    socket.matrixWorld.decompose(position, quaternion, scale);
    return { position, quaternion, scale };
  };

  const detachAll = (): void => {
    for (const handle of Array.from(activeAttachments)) {
      handle.detach();
    }
    activeAttachments.clear();
  };

  const dispose = (): void => {
    if (disposed) return;
    detachAll();
    disposed = true;
    actorResolvers.delete(root);
    for (const anchor of ownedAnchors) {
      anchor.clear().removeFromParent();
    }
    ownedAnchors.length = 0;
    entries.clear();
  };

  const resolver: ActorSocketResolver = {
    root,
    sockets: Object.freeze(standardSockets),
    entries,
    restBounds,
    getSocket,
    getSocketInfo,
    attachToSocket,
    getSocketWorldPosition,
    getSocketWorldTransform,
    detachAll,
    dispose,
  };
  actorResolvers.set(root, resolver);
  return resolver;
}

function isActorSocketResolver(value: ActorSocketResolver | THREE.Object3D): value is ActorSocketResolver {
  return typeof (value as ActorSocketResolver).attachToSocket === "function" &&
    typeof (value as ActorSocketResolver).getSocket === "function";
}

/** Convenience helper to fetch a semantic socket `Object3D` (passable directly to `VfxLabManager.spawn({ attachTo })`). */
export function getSocket(
  resolverOrRoot: ActorSocketResolver | THREE.Object3D,
  name: ActorSocketName,
  options?: ResolveActorSocketsOptions,
): THREE.Object3D | null {
  const resolver = isActorSocketResolver(resolverOrRoot)
    ? resolverOrRoot
    : resolveActorSockets(resolverOrRoot, options);
  return resolver.getSocket(name);
}

/** Convenience helper to attach an `Object3D` to a semantic socket, returning an idempotent `detach()` handle. */
export function attachToSocket(
  resolverOrRoot: ActorSocketResolver | THREE.Object3D,
  name: ActorSocketName,
  object: THREE.Object3D,
  localGrip?: SocketGripTransform,
  options?: ResolveActorSocketsOptions,
): SocketAttachmentHandle {
  const resolver = isActorSocketResolver(resolverOrRoot)
    ? resolverOrRoot
    : resolveActorSockets(resolverOrRoot, options);
  return resolver.attachToSocket(name, object, localGrip);
}
