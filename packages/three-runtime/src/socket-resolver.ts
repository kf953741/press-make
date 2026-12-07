import * as THREE from "three";
import type { ActorContract } from "./rig-ik.js";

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
  const direct = SOCKET_ALIAS_TO_STANDARD[trimmed.toLowerCase().replace(/[^a-z0-9]+/g, "")];
  if (direct) return direct;
  const cleaned = cleanToken(trimmed);
  return SOCKET_ALIAS_TO_STANDARD[cleaned] ?? null;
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
  if (options.localLeftAxis) {
    const v =
      options.localLeftAxis instanceof THREE.Vector3
        ? options.localLeftAxis.clone()
        : new THREE.Vector3(options.localLeftAxis[0], options.localLeftAxis[1], options.localLeftAxis[2]);
    if (v.lengthSq() > 1e-8) return v.normalize();
  }
  // glTF + Three.js right-handed Y-up, +Z forward => up(0,1,0) x forward(0,0,1) = (+1,0,0) character LEFT.
  const left = new THREE.Vector3(1, 0, 0);
  const yawDeg = options.applyContractFacingYaw ? (options.contract?.facingYawDeg ?? 0) : 0;
  if (Number.isFinite(yawDeg) && Math.abs(yawDeg) > 1e-6) {
    left.applyAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(yawDeg)).normalize();
  }
  return left;
}

function shouldIgnoreForRestBounds(obj: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    if (cur.userData?.ignoreBounds === true || cur.visible === false) return true;
    cur = cur.parent;
  }
  return false;
}

/**
 * Compute normalized rest/fitted AABB in `root`'s local coordinate space ONCE (never per-frame,
 * never calling SkinnedMesh.computeBoundingBox on animated bone poses).
 */
function computeRestLocalBounds(
  root: THREE.Object3D,
  contract?: ActorContractWithSocketMap | null,
): ResolvedSocketBounds {
  root.updateWorldMatrix(true, true);
  const rootInv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const toLocal = new THREE.Matrix4();
  const v = new THREE.Vector3();
  const min = new THREE.Vector3(Infinity, Infinity, Infinity);
  const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  let found = false;

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    if (shouldIgnoreForRestBounds(obj)) return;
    const pos = mesh.geometry.getAttribute("position");
    if (!pos || pos.count === 0) return;

    toLocal.multiplyMatrices(rootInv, mesh.matrixWorld);
    const step = pos.count > 20_000 ? Math.ceil(pos.count / 10_000) : 1;
    for (let i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos, i);
      if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) continue;
      v.applyMatrix4(toLocal);
      if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) continue;
      min.min(v);
      max.max(v);
      found = true;
    }
  });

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
  all: THREE.Object3D[];
  byExactName: Map<string, THREE.Object3D[]>;
  authorNodes: THREE.Object3D[];
  bones: THREE.Object3D[];
  nonMeshRigNodes: THREE.Object3D[];
} {
  const all: THREE.Object3D[] = [];
  const byExactName = new Map<string, THREE.Object3D[]>();
  const authorNodes: THREE.Object3D[] = [];
  const bones: THREE.Object3D[] = [];
  const nonMeshRigNodes: THREE.Object3D[] = [];

  root.traverse((obj) => {
    all.push(obj);
    if (obj.name) {
      const list = byExactName.get(obj.name);
      if (list) list.push(obj);
      else byExactName.set(obj.name, [obj]);
      if (AUTHOR_SOCKET_PREFIX_RE.test(obj.name)) {
        authorNodes.push(obj);
      }
    }
    if ((obj as THREE.Bone).isBone) {
      bones.push(obj);
    } else if (obj !== root && !(obj as THREE.Mesh).isMesh && obj.name && !obj.userData?.pmResolverSocket) {
      nonMeshRigNodes.push(obj);
    }
  });

  return { all, byExactName, authorNodes, bones, nonMeshRigNodes };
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
 * Unified bone & anchor socket resolver for any 3D actor (rigged GLB, articulated procedural rig, or static mesh).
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
  const restBounds = computeRestLocalBounds(root, options.contract);
  const leftAxis = resolveLocalLeftAxis(options);
  const nodes = collectNodes(root);

  // Merge explicit socketMap (options overrides contract).
  const mergedSocketMap = new Map<StandardActorSocketName | string, string>();
  for (const sourceMap of [options.contract?.socketMap, options.socketMap]) {
    if (!sourceMap) continue;
    for (const [rawKey, rawNodeName] of Object.entries(sourceMap)) {
      if (typeof rawNodeName !== "string" || !rawNodeName.trim()) continue;
      const canonical = normalizeActorSocketName(rawKey) ?? rawKey.trim();
      mergedSocketMap.set(canonical, rawNodeName.trim());
    }
  }

  const explicitObjMap = new Map<StandardActorSocketName | string, THREE.Object3D>();
  if (options.explicitSockets) {
    for (const [rawKey, obj] of Object.entries(options.explicitSockets)) {
      if (!obj) continue;
      const canonical = normalizeActorSocketName(rawKey) ?? rawKey.trim();
      explicitObjMap.set(canonical, obj);
    }
  }

  // Group author Socket_/Mount_/Anchor_ nodes by normalized standard socket + exact name.
  const authorByStandard = new Map<StandardActorSocketName, THREE.Object3D[]>();
  const customAuthorNodes = new Map<string, THREE.Object3D>();
  for (const node of nodes.authorNodes) {
    customAuthorNodes.set(node.name, node);
    const std = normalizeActorSocketName(node.name);
    if (std) {
      const list = authorByStandard.get(std);
      if (list) list.push(node);
      else authorByStandard.set(std, [node]);
    }
  }

  const offsetMap = new Map<string, SocketGripTransform>();
  if (options.socketOffsets) {
    for (const [rawKey, grip] of Object.entries(options.socketOffsets)) {
      if (!grip) continue;
      const canonical = normalizeActorSocketName(rawKey) ?? rawKey.trim();
      offsetMap.set(canonical, grip);
    }
  }

  const entries = new Map<string, ResolvedSocketEntry>();
  const standardSockets = {} as Record<StandardActorSocketName, THREE.Object3D>;
  const ownedAnchors: THREE.Object3D[] = [];

  for (const socketName of STANDARD_ACTOR_SOCKETS) {
    let resolved: ResolvedSocketEntry | null = null;

    // Priority 1a: explicit Object3D override
    const directObj = explicitObjMap.get(socketName);
    if (directObj) {
      const grip = offsetMap.get(socketName);
      if (grip) {
        const anchor = createOwnedAnchor(socketName, directObj);
        applyGripTransform(anchor, grip);
        ownedAnchors.push(anchor);
        resolved = {
          name: socketName,
          node: anchor,
          parentNode: directObj,
          source: "socket-map",
          matchedNodeName: directObj.name || null,
          ownedByResolver: true,
        };
      } else {
        resolved = {
          name: socketName,
          node: directObj,
          parentNode: directObj.parent ?? root,
          source: "socket-map",
          matchedNodeName: directObj.name || null,
          ownedByResolver: false,
        };
      }
    }

    // Priority 1b: explicit socketMap node name
    if (!resolved) {
      const mappedNodeName = mergedSocketMap.get(socketName);
      if (mappedNodeName) {
        const matched = findUniqueByExactName(nodes.byExactName, mappedNodeName);
        if (matched) {
          const grip = offsetMap.get(socketName);
          if (grip) {
            const anchor = createOwnedAnchor(socketName, matched);
            applyGripTransform(anchor, grip);
            ownedAnchors.push(anchor);
            resolved = {
              name: socketName,
              node: anchor,
              parentNode: matched,
              source: "socket-map",
              matchedNodeName: matched.name,
              ownedByResolver: true,
            };
          } else {
            resolved = {
              name: socketName,
              node: matched,
              parentNode: matched.parent ?? root,
              source: "socket-map",
              matchedNodeName: matched.name,
              ownedByResolver: false,
            };
          }
        }
      }
    }

    // Priority 1c: explicit author Socket_ / Mount_ / Anchor_ nodes
    if (!resolved) {
      const authorCandidates = authorByStandard.get(socketName);
      if (authorCandidates && authorCandidates.length > 0) {
        // Prefer exact canonical suffix (e.g., Socket_RightHand) before alias (e.g., Anchor_Hand_R).
        const preferred =
          authorCandidates.length === 1
            ? authorCandidates[0]!
            : authorCandidates.find((n) => cleanToken(n.name) === socketName.toLowerCase()) ??
              authorCandidates.find((n) => /^Socket_/i.test(n.name)) ??
              authorCandidates[0]!;
        const grip = offsetMap.get(socketName);
        if (grip) {
          const anchor = createOwnedAnchor(socketName, preferred);
          applyGripTransform(anchor, grip);
          ownedAnchors.push(anchor);
          resolved = {
            name: socketName,
            node: anchor,
            parentNode: preferred,
            source: "author-node",
            matchedNodeName: preferred.name,
            ownedByResolver: true,
          };
        } else {
          resolved = {
            name: socketName,
            node: preferred,
            parentNode: preferred.parent ?? root,
            source: "author-node",
            matchedNodeName: preferred.name,
            ownedByResolver: false,
          };
        }
      }
    }

    // Priority 2: Unique bone node matched from contract.boneMap or standard humanoid bone aliases
    if (!resolved) {
      let matchedBone: THREE.Object3D | null = null;
      const boneMap = options.contract?.boneMap;
      if (boneMap) {
        for (const key of CONTRACT_BONE_KEYS[socketName]) {
          const rawName = (boneMap as Record<string, string | undefined>)[key];
          if (!rawName) continue;
          const unique = findUniqueByExactName(nodes.byExactName, rawName);
          if (unique) {
            matchedBone = unique;
            break;
          }
        }
      }
      if (!matchedBone) {
        const tiers = BONE_ALIAS_TIERS[socketName];
        matchedBone =
          findUniqueBoneByAliases(nodes.bones, tiers) ??
          findUniqueBoneByAliases(nodes.nonMeshRigNodes, tiers);
      }
      if (matchedBone) {
        const anchor = createOwnedAnchor(socketName, matchedBone);
        applyGripTransform(anchor, offsetMap.get(socketName));
        ownedAnchors.push(anchor);
        resolved = {
          name: socketName,
          node: anchor,
          parentNode: matchedBone,
          source: "bone",
          matchedNodeName: matchedBone.name || null,
          ownedByResolver: true,
        };
      }
    }

    // Priority 3: Computed fixed anchor node placed ONCE from normalized rest/fitted local AABB
    if (!resolved) {
      const localPos = computeAabbAnchorPosition(socketName, restBounds, leftAxis);
      const anchor = createOwnedAnchor(socketName, root, localPos);
      const grip = offsetMap.get(socketName);
      if (grip) {
        if (grip.position) {
          const offsetVec =
            grip.position instanceof THREE.Vector3
              ? grip.position
              : new THREE.Vector3(grip.position[0], grip.position[1], grip.position[2]);
          anchor.position.add(offsetVec);
        }
        applyGripTransform(anchor, {
          ...(grip.rotation ? { rotation: grip.rotation } : {}),
          ...(grip.quaternion ? { quaternion: grip.quaternion } : {}),
          ...(grip.scale !== undefined ? { scale: grip.scale } : {}),
        });
      }
      ownedAnchors.push(anchor);
      resolved = {
        name: socketName,
        node: anchor,
        parentNode: root,
        source: "aabb-anchor",
        matchedNodeName: null,
        ownedByResolver: true,
      };
    }

    entries.set(socketName, resolved);
    standardSockets[socketName] = resolved.node;
  }

  // Also register any non-standard custom author sockets or custom socketMap entries.
  for (const [name, node] of customAuthorNodes.entries()) {
    if (!entries.has(name)) {
      entries.set(name, {
        name,
        node,
        parentNode: node.parent ?? root,
        source: "author-node",
        matchedNodeName: node.name,
        ownedByResolver: false,
      });
    }
  }
  for (const [key, nodeName] of mergedSocketMap.entries()) {
    if (entries.has(key)) continue;
    const matched = findUniqueByExactName(nodes.byExactName, nodeName);
    if (matched) {
      entries.set(key, {
        name: key,
        node: matched,
        parentNode: matched.parent ?? root,
        source: "socket-map",
        matchedNodeName: matched.name,
        ownedByResolver: false,
      });
    }
  }
  for (const [key, obj] of explicitObjMap.entries()) {
    if (entries.has(key)) continue;
    entries.set(key, {
      name: key,
      node: obj,
      parentNode: obj.parent ?? root,
      source: "socket-map",
      matchedNodeName: obj.name || null,
      ownedByResolver: false,
    });
  }

  root.updateWorldMatrix(true, true);

  let disposed = false;
  const activeAttachments = new Set<SocketAttachmentHandle>();

  const lookupEntry = (name: ActorSocketName): ResolvedSocketEntry | null => {
    if (disposed || typeof name !== "string") return null;
    const direct = entries.get(name);
    if (direct) return direct;
    const canonical = normalizeActorSocketName(name);
    return canonical ? (entries.get(canonical) ?? null) : null;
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
    object.removeFromParent();
    object.position.set(0, 0, 0);
    object.rotation.set(0, 0, 0);
    object.scale.set(1, 1, 1);
    applyGripTransform(object, localGrip);
    socket.add(object);
    root.updateWorldMatrix(true, true);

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
        if (object.parent === socket) {
          socket.remove(object);
        }
      },
    };
    activeAttachments.add(handle);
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
    for (const anchor of ownedAnchors) {
      anchor.removeFromParent();
    }
    ownedAnchors.length = 0;
  };

  return {
    root,
    sockets: Object.freeze({ ...standardSockets }),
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
