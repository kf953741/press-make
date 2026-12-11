import * as THREE from "three";
import * as SkeletonUtils from "three/addons/utils/SkeletonUtils.js";
import { loadActorWithContract } from "./actor-loader.js";
import { resolveIndexedHumanoid52BonesInObject3D } from "./voxa-humanoid-three.js";
import {
  createHeroPresentation,
  type HeroPresentationHandle,
  type HeroPresentationOptions,
  type SeatedDriverHandle,
} from "./hero-presentation.js";

export type KartFleetDriverPolicy = "articulated" | "posed" | "animated";

/** For pre-posed imported art, supplied landmarks are in the original asset's coordinates. */
export interface PosedKartDriverFit {
  readonly seatedHeightMeters: number;
  readonly pelvisAnchor: readonly [number, number, number];
  /** Rotation needed to make the driver face the kart's -Z axis. */
  readonly yawRadians?: number;
}

/** Skinned + animated GLB driver (e.g. T-pose bind + seated driving AnimationClip). */
export interface AnimatedKartDriverFit {
  readonly seatedHeightMeters: number;
  readonly clipName?: string;
  /** Rotation needed to make the driver face the kart's -Z axis (default 0). */
  readonly yawRadians?: number;
  /** Fine-tuning offset relative to `Socket_Seat` (default [0, 0, 0]). */
  readonly seatOffset?: readonly [number, number, number];
  /** Optional explicit bone name hint for locating the pelvis/hips bone. */
  readonly pelvisBoneHint?: string;
}

export interface AnimatedKartDriverHandle {
  readonly root: THREE.Group;
  readonly driver: THREE.Object3D;
  readonly mixer: THREE.AnimationMixer;
  readonly action: THREE.AnimationAction;
  readonly clip: THREE.AnimationClip;
  readonly pelvisBone: THREE.Object3D | null;
  readonly scale: number;
  update(dt: number, reducedMotion?: boolean): void;
  dispose(): void;
}

const clonedAnimatedDriverNodeIds = new WeakMap<THREE.Object3D, ReadonlyMap<string, string>>();
const clonedAnimatedDriverOwnedSkeletons = new WeakMap<THREE.Object3D, ReadonlySet<THREE.Skeleton>>();

const isDescendantOf = (node: THREE.Object3D, ancestor: THREE.Object3D): boolean => {
  for (let cur: THREE.Object3D | null = node; cur; cur = cur.parent) {
    if (cur === ancestor) return true;
  }
  return false;
};

/** Safely clone a skinned driver hierarchy so each racer owns an independent skeleton & AnimationMixer. */
export function cloneAnimatedKartDriver(source: THREE.Object3D): THREE.Group {
  const originals: THREE.Object3D[] = [];
  source.traverse((obj) => { originals.push(obj); });
  const members = new Set(originals);
  const skinnedMeshes = originals.filter(
    (obj): obj is THREE.SkinnedMesh => (obj as THREE.SkinnedMesh).isSkinnedMesh === true,
  );
  if (skinnedMeshes.some((mesh) => !mesh.skeleton || mesh.skeleton.bones.some((bone) => !members.has(bone)))) {
    throw new Error("Clone the animated driver hierarchy containing both the skinned mesh and its skeleton");
  }
  const sourceSkeletons = new Set<THREE.Skeleton>();
  for (const mesh of skinnedMeshes) {
    if (mesh.skeleton) sourceSkeletons.add(mesh.skeleton);
  }
  const cloned = skinnedMeshes.length ? SkeletonUtils.clone(source) : source.clone(true);
  const ownedSkeletons = new Set<THREE.Skeleton>();
  const ids = new Map<string, string>();
  let index = 0;
  cloned.traverse((node) => {
    const orig = originals[index++];
    if (orig) ids.set(orig.uuid, node.uuid);
    const skinned = node as THREE.SkinnedMesh;
    if (skinned.isSkinnedMesh && skinned.skeleton && !sourceSkeletons.has(skinned.skeleton)) {
      ownedSkeletons.add(skinned.skeleton);
    }
  });
  for (const [originalUuid, intermediateUuid] of clonedAnimatedDriverNodeIds.get(source) ?? []) {
    const mapped = ids.get(intermediateUuid);
    if (mapped) ids.set(originalUuid, mapped);
  }
  if ((cloned as THREE.Group).isGroup) {
    clonedAnimatedDriverNodeIds.set(cloned, ids);
    if (ownedSkeletons.size > 0) clonedAnimatedDriverOwnedSkeletons.set(cloned, ownedSkeletons);
    return cloned as THREE.Group;
  }
  const wrapper = new THREE.Group();
  wrapper.name = cloned.name ? `${cloned.name}_Root` : "AnimatedKartDriverSource";
  wrapper.add(cloned);
  clonedAnimatedDriverNodeIds.set(wrapper, ids);
  if (ownedSkeletons.size > 0) clonedAnimatedDriverOwnedSkeletons.set(wrapper, ownedSkeletons);
  return wrapper;
}

/** Align the source pelvis to the seat; scale by measured seated height, not by source units. */
export function fitPosedKartDriver(driver: THREE.Object3D, fit: PosedKartDriverFit): THREE.Group {
  const { seatedHeightMeters, pelvisAnchor, yawRadians = 0 } = fit;
  if (!Number.isFinite(seatedHeightMeters) || seatedHeightMeters < .15 || seatedHeightMeters > 2.5 ||
      !Number.isFinite(yawRadians) || pelvisAnchor.length !== 3 || !pelvisAnchor.every(Number.isFinite)) {
    throw new Error("Invalid pre-posed kart driver fit");
  }
  if (driver.parent) throw new Error("Pre-posed kart driver source must be a detached asset root");
  const bounds = new THREE.Box3().setFromObject(driver, true);
  const height = bounds.max.y - bounds.min.y;
  const pelvis = new THREE.Vector3(...pelvisAnchor);
  if (!nodeVisibleWithMesh(driver) || !Number.isFinite(height) || height <= 1e-5 ||
      !bounds.clone().expandByScalar(height * .02).containsPoint(pelvis)) {
    throw new Error("Pre-posed kart driver needs visible geometry and a pelvis landmark inside its bounds");
  }
  const fitRoot = new THREE.Group();
  fitRoot.name = "PosedKartDriverFit";
  const scale = seatedHeightMeters / height;
  fitRoot.rotation.y = yawRadians;
  fitRoot.scale.setScalar(scale);
  fitRoot.position.copy(pelvis.applyAxisAngle(new THREE.Vector3(0, 1, 0), yawRadians).multiplyScalar(-scale));
  fitRoot.add(driver);
  const pivot = new THREE.Group();
  pivot.name = "PosedKartDriver";
  pivot.add(fitRoot);
  return pivot;
}

const isUsableDriverClip = (clip: THREE.AnimationClip | null | undefined): clip is THREE.AnimationClip =>
  Boolean(clip) && Array.isArray(clip!.tracks) && clip!.tracks.length > 0 &&
  Number.isFinite(clip!.duration) && clip!.duration >= 0;

function inspectAnimatedDriver(
  driver: THREE.Object3D,
  clips: readonly THREE.AnimationClip[],
): string[] {
  const issues: string[] = [];
  let hasVisibleSkinnedMesh = false;
  let hasValidSkeleton = false;
  driver.traverseVisible((obj) => {
    const skinned = obj as THREE.SkinnedMesh;
    if (skinned.isSkinnedMesh === true) {
      hasVisibleSkinnedMesh = true;
      if (
        skinned.skeleton &&
        Array.isArray(skinned.skeleton.bones) &&
        skinned.skeleton.bones.length > 0 &&
        skinned.skeleton.bones.every((bone) => Boolean(bone) && isDescendantOf(bone, driver))
      ) {
        hasValidSkeleton = true;
      }
    }
  });
  if (!hasVisibleSkinnedMesh) {
    issues.push("missing-animated-driver-skinned-mesh");
  } else if (!hasValidSkeleton) {
    issues.push("missing-animated-driver-skeleton");
  }
  if (!clips.some(isUsableDriverClip)) {
    issues.push("missing-animated-driver-clips");
  }
  return issues;
}

function tokenizeDriverClipName(name: string): string[] {
  const tail = name.includes("|") ? name.slice(name.lastIndexOf("|") + 1) : name;
  return tail
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z])(\d)/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const DRIVER_CLIP_PRIORITY: readonly (readonly [readonly string[], number])[] = [
  [["drive", "driving"], 500],
  [["steer", "steering"], 400],
  [["sit", "seated", "sitting"], 300],
  [["cockpit"], 200],
  [["idle"], 100],
];

function scoreDriverClipName(clipName: string): number {
  const tokens = tokenizeDriverClipName(clipName);
  const lower = clipName.toLowerCase();
  let best = 0;
  for (const [keywords, weight] of DRIVER_CLIP_PRIORITY) {
    for (const kw of keywords) {
      if (tokens.includes(kw)) best = Math.max(best, weight + 50);
      else if (tokens.some((tok) => tok.startsWith(kw)) || lower.includes(kw)) best = Math.max(best, weight);
    }
  }
  return best;
}

function selectAnimatedDriverClip(
  clips: readonly THREE.AnimationClip[],
  clipName?: string,
): THREE.AnimationClip {
  const valid = clips.filter(isUsableDriverClip);
  if (valid.length === 0) {
    throw new Error("Animated kart driver requires at least one valid AnimationClip");
  }
  if (clipName !== undefined) {
    const wanted = clipName.trim();
    if (!wanted) throw new Error("Invalid animated kart driver clipName");
    const exact = valid.find((c) => c.name === wanted) ??
      valid.find((c) => c.name.trim().toLowerCase() === wanted.toLowerCase());
    if (!exact) throw new Error(`Animated kart driver clip not found: ${wanted}`);
    return exact;
  }
  let best = valid[0]!;
  let bestScore = scoreDriverClipName(best.name);
  for (let i = 1; i < valid.length; i++) {
    const candidate = valid[i]!;
    const score = scoreDriverClipName(candidate.name);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

function remapClonedClipTracks(
  clip: THREE.AnimationClip,
  driver: THREE.Object3D,
): THREE.AnimationClip {
  const ids = clonedAnimatedDriverNodeIds.get(driver);
  if (!ids || ids.size === 0) return clip;
  let copy: THREE.AnimationClip | undefined;
  clip.tracks.forEach((track, i) => {
    try {
      const { nodeName, propertyName, propertyIndex, objectName, objectIndex } =
        THREE.PropertyBinding.parseTrackName(track.name);
      const remapped = ids.get(nodeName);
      if (!remapped || remapped === nodeName) return;
      copy ??= clip.clone();
      const key = (idx: string | undefined) => (idx === undefined ? "" : `[${idx}]`);
      const objectPath = objectName ? `.${objectName}${key(objectIndex)}` : "";
      copy.tracks[i]!.name = `${remapped}${objectPath}.${propertyName}${key(propertyIndex)}`;
    } catch {
      // Keep original track name if unparseable.
    }
  });
  return copy ?? clip;
}

const normalizeBoneKey = (name: string): string => {
  const tail = name.includes(":") ? name.slice(name.lastIndexOf(":") + 1) : name;
  return tail.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
};

function findAnimatedDriverPelvisBone(
  driver: THREE.Object3D,
  pelvisBoneHint?: string,
): THREE.Object3D | null {
  const skeletonBones: THREE.Bone[] = [];
  const seenBones = new Set<THREE.Object3D>();
  driver.traverse((obj) => {
    const skinned = obj as THREE.SkinnedMesh;
    if (skinned.isSkinnedMesh && skinned.skeleton) {
      for (const bone of skinned.skeleton.bones) {
        if (bone && !seenBones.has(bone) && isDescendantOf(bone, driver)) {
          seenBones.add(bone);
          skeletonBones.push(bone);
        }
      }
    }
  });
  driver.traverse((obj) => {
    if ((obj as THREE.Bone).isBone && !seenBones.has(obj)) {
      seenBones.add(obj);
      skeletonBones.push(obj as THREE.Bone);
    }
  });
  if (skeletonBones.length === 0) return null;

  const hint = pelvisBoneHint?.trim();
  if (hint) {
    const hintLower = hint.toLowerCase();
    const hintNorm = normalizeBoneKey(hint);
    const byHint =
      skeletonBones.find((b) => b.name.trim().toLowerCase() === hintLower) ??
      skeletonBones.find((b) => normalizeBoneKey(b.name) === hintNorm) ??
      skeletonBones.find((b) => b.name.toLowerCase().includes(hintLower));
    if (byHint) return byHint;
  }

  const exactPelvis = new Set(["hips", "hip", "pelvis", "mixamorighips", "ccbasepelvis", "bip01pelvis"]);
  const exactHit = skeletonBones.find((b) => exactPelvis.has(normalizeBoneKey(b.name)));
  if (exactHit) return exactHit;

  const patternHit = skeletonBones.find((b) => /(?:hips?|pelvis)/i.test(b.name));
  if (patternHit) return patternHit;

  const voxa52Hips = resolveIndexedHumanoid52BonesInObject3D(driver)?.boneByRole.get("hips");
  if (voxa52Hips) return voxa52Hips;

  const exactRoot = new Set(["root", "rootjoint", "armature", "bip01"]);
  return (
    skeletonBones.find((b) => exactRoot.has(normalizeBoneKey(b.name))) ??
    skeletonBones.find((b) => /root/i.test(b.name)) ??
    skeletonBones[0] ??
    null
  );
}

function updateAnimatedSkeletons(driver: THREE.Object3D): void {
  const updatedSkeletons = new Set<THREE.Skeleton>();
  driver.traverseVisible((obj) => {
    const skinned = obj as THREE.SkinnedMesh;
    if (skinned.isSkinnedMesh && skinned.skeleton && !updatedSkeletons.has(skinned.skeleton)) {
      updatedSkeletons.add(skinned.skeleton);
      skinned.skeleton.update();
    }
  });
}

const CONSERVATIVE_BOUNDS_SAMPLE_FRACTIONS = [0.2, 0.4, 0.6, 0.8] as const;

/**
 * Precompute a conservative local boundingBox + boundingSphere once at fit time so Three.js
 * frustum culling never triggers per-frame CPU full-vertex skinning scans during `update()`.
 */
function precomputeConservativeSkinnedBounds(
  driver: THREE.Object3D,
  mixer: THREE.AnimationMixer,
  clip: THREE.AnimationClip,
  pivot: THREE.Group,
): void {
  const entries: Array<{
    skinned: THREE.SkinnedMesh;
    baseBonePositions: THREE.Vector3[];
    maxBoneShift: number;
  }> = [];
  const invMeshMatrix = new THREE.Matrix4();
  const bonePos = new THREE.Vector3();

  driver.traverseVisible((obj) => {
    const skinned = obj as THREE.SkinnedMesh;
    if (!skinned.isSkinnedMesh || !skinned.skeleton) return;
    skinned.computeBoundingBox();
    invMeshMatrix.copy(skinned.matrixWorld).invert();
    const baseBonePositions = skinned.skeleton.bones.map((bone) => {
      const p = new THREE.Vector3();
      bone.getWorldPosition(p);
      p.applyMatrix4(invMeshMatrix);
      return p;
    });
    entries.push({ skinned, baseBonePositions, maxBoneShift: 0 });
  });

  if (entries.length === 0) return;

  if (clip.duration > 0) {
    for (const fraction of CONSERVATIVE_BOUNDS_SAMPLE_FRACTIONS) {
      mixer.setTime(clip.duration * fraction);
      pivot.updateMatrixWorld(true);
      for (const entry of entries) {
        const { skinned, baseBonePositions } = entry;
        invMeshMatrix.copy(skinned.matrixWorld).invert();
        const bones = skinned.skeleton.bones;
        for (let i = 0; i < bones.length; i++) {
          bones[i]!.getWorldPosition(bonePos);
          bonePos.applyMatrix4(invMeshMatrix);
          if (skinned.boundingBox && !skinned.boundingBox.isEmpty()) {
            skinned.boundingBox.expandByPoint(bonePos);
          }
          const shift = bonePos.distanceTo(baseBonePositions[i]!);
          if (shift > entry.maxBoneShift) entry.maxBoneShift = shift;
        }
      }
    }
    mixer.setTime(0);
    pivot.updateMatrixWorld(true);
    updateAnimatedSkeletons(driver);
  }

  const size = new THREE.Vector3();
  for (const { skinned, maxBoneShift } of entries) {
    if (skinned.boundingBox && !skinned.boundingBox.isEmpty()) {
      skinned.boundingBox.getSize(size);
      const margin = Math.max(maxBoneShift * 1.25, size.length() * 0.35, 0.25);
      skinned.boundingBox.expandByScalar(margin);
      skinned.boundingSphere = skinned.boundingBox.getBoundingSphere(
        skinned.boundingSphere ?? new THREE.Sphere(),
      );
    } else {
      skinned.computeBoundingSphere();
    }
  }
}

function computeAnimatedPelvisAnchor(
  fitRoot: THREE.Group,
  animatedBounds: THREE.Box3,
  pelvisBone: THREE.Object3D | null,
): THREE.Vector3 {
  const center = animatedBounds.getCenter(new THREE.Vector3());
  const size = animatedBounds.getSize(new THREE.Vector3());
  const height = size.y;
  if (!pelvisBone) {
    return new THREE.Vector3(center.x, animatedBounds.min.y, center.z);
  }

  const pelvisPos = new THREE.Vector3();
  pelvisBone.getWorldPosition(pelvisPos);
  const expanded = animatedBounds.clone().expandByScalar(height * 0.15);
  const anchorX = expanded.containsPoint(new THREE.Vector3(pelvisPos.x, center.y, center.z))
    ? pelvisPos.x
    : center.x;
  const anchorZ = expanded.containsPoint(new THREE.Vector3(center.x, center.y, pelvisPos.z))
    ? pelvisPos.z
    : center.z;

  // Measure deformed vertices weighted to the pelvis bone or within the pelvis column.
  let weightedMinY = Infinity;
  let columnMinY = Infinity;
  const columnRadiusSq = Math.pow(Math.max(size.x * 0.35, height * 0.15), 2);
  const minColumnY = pelvisPos.y - height * 0.28;
  const maxColumnY = pelvisPos.y + height * 0.08;
  const vertex = new THREE.Vector3();

  fitRoot.traverseVisible((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const posAttr = mesh.geometry.getAttribute("position");
    if (!posAttr) return;
    const skinned = obj as THREE.SkinnedMesh;
    const isSkinned = skinned.isSkinnedMesh === true && Boolean(skinned.skeleton);
    const pelvisIndex = isSkinned ? skinned.skeleton.bones.indexOf(pelvisBone as THREE.Bone) : -1;
    const skinIdxAttr = pelvisIndex >= 0 ? mesh.geometry.getAttribute("skinIndex") : undefined;
    const skinWtAttr = pelvisIndex >= 0 ? mesh.geometry.getAttribute("skinWeight") : undefined;

    for (let i = 0; i < posAttr.count; i++) {
      mesh.getVertexPosition(i, vertex);
      vertex.applyMatrix4(mesh.matrixWorld);
      if (pelvisIndex >= 0 && skinIdxAttr && skinWtAttr) {
        let weight = 0;
        if (skinIdxAttr.getX(i) === pelvisIndex) weight += skinWtAttr.getX(i);
        if (skinIdxAttr.getY(i) === pelvisIndex) weight += skinWtAttr.getY(i);
        if (skinIdxAttr.getZ(i) === pelvisIndex) weight += skinWtAttr.getZ(i);
        if (skinIdxAttr.getW(i) === pelvisIndex) weight += skinWtAttr.getW(i);
        if (weight >= 0.25) {
          weightedMinY = Math.min(weightedMinY, vertex.y);
        }
      }
      if (vertex.y >= minColumnY && vertex.y <= maxColumnY) {
        const dx = vertex.x - pelvisPos.x;
        const dz = vertex.z - pelvisPos.z;
        if (dx * dx + dz * dz <= columnRadiusSq) {
          columnMinY = Math.min(columnMinY, vertex.y);
        }
      }
    }
  });

  let anchorY = animatedBounds.min.y;
  const pelvisInsideVerticalBounds =
    pelvisPos.y >= animatedBounds.min.y - 1e-4 && pelvisPos.y <= animatedBounds.max.y + 1e-4;
  if (Number.isFinite(weightedMinY)) {
    anchorY = weightedMinY;
  } else if (Number.isFinite(columnMinY)) {
    anchorY = columnMinY;
  } else if (pelvisInsideVerticalBounds) {
    anchorY = Math.max(animatedBounds.min.y, pelvisPos.y - height * 0.1);
  }

  anchorY = Math.max(animatedBounds.min.y, Math.min(animatedBounds.max.y, anchorY));
  return new THREE.Vector3(anchorX, anchorY, anchorZ);
}

function validateAnimatedKartDriverFit(fit: AnimatedKartDriverFit): {
  seatedHeightMeters: number;
  yawRadians: number;
  seatOffset: readonly [number, number, number];
} {
  const { seatedHeightMeters, yawRadians = 0, seatOffset = [0, 0, 0] } = fit;
  if (
    !Number.isFinite(seatedHeightMeters) ||
    seatedHeightMeters < 0.15 ||
    seatedHeightMeters > 2.5 ||
    !Number.isFinite(yawRadians) ||
    seatOffset.length !== 3 ||
    !seatOffset.every(Number.isFinite)
  ) {
    throw new Error("Invalid animated kart driver fit");
  }
  return { seatedHeightMeters, yawRadians, seatOffset };
}

/**
 * Evaluate the driving AnimationClip on a skinned GLB driver first, measure its deformed
 * seated bounds (never bind-pose T-pose bounds), scale to `seatedHeightMeters`, and align
 * its pelvis/buttock bottom to the seat origin.
 */
export function fitAnimatedKartDriver(
  driver: THREE.Object3D,
  clips: readonly THREE.AnimationClip[],
  fit: AnimatedKartDriverFit,
): AnimatedKartDriverHandle {
  const { seatedHeightMeters, yawRadians, seatOffset } = validateAnimatedKartDriverFit(fit);
  if (driver.parent) {
    throw new Error("Animated kart driver source must be a detached asset root");
  }
  const driverIssues = inspectAnimatedDriver(driver, clips);
  if (driverIssues.length > 0) {
    throw new Error(`Invalid animated kart driver: ${driverIssues.join(", ")}`);
  }

  const chosenClip = selectAnimatedDriverClip(clips, fit.clipName);
  const boundClip = remapClonedClipTracks(chosenClip, driver);

  const fitRoot = new THREE.Group();
  fitRoot.name = "AnimatedKartDriverFit";
  fitRoot.rotation.y = yawRadians;
  fitRoot.add(driver);

  const pivot = new THREE.Group();
  pivot.name = "AnimatedKartDriver";
  pivot.add(fitRoot);

  const mixer = new THREE.AnimationMixer(driver);
  const action = mixer.clipAction(boundClip);
  action.enabled = true;
  action.setLoop(THREE.LoopRepeat, Infinity);
  action.play();
  mixer.update(0);

  pivot.updateMatrixWorld(true);
  updateAnimatedSkeletons(driver);

  const bounds = new THREE.Box3().setFromObject(fitRoot, true);
  const height = bounds.max.y - bounds.min.y;
  if (!nodeVisibleWithMesh(driver) || bounds.isEmpty() || !Number.isFinite(height) || height <= 1e-5) {
    mixer.stopAllAction();
    mixer.uncacheClip(boundClip);
    mixer.uncacheRoot(driver);
    driver.removeFromParent();
    throw new Error("Animated kart driver has invalid measured animated bounds");
  }

  const pelvisBone = findAnimatedDriverPelvisBone(driver, fit.pelvisBoneHint);
  const anchor = computeAnimatedPelvisAnchor(fitRoot, bounds, pelvisBone);
  const scale = seatedHeightMeters / height;
  const [ox, oy, oz] = seatOffset;

  fitRoot.scale.setScalar(scale);
  fitRoot.position.set(
    -anchor.x * scale + ox,
    -anchor.y * scale + oy,
    -anchor.z * scale + oz,
  );
  pivot.updateMatrixWorld(true);
  updateAnimatedSkeletons(driver);
  precomputeConservativeSkinnedBounds(driver, mixer, boundClip, pivot);

  const ownedSkeletons = clonedAnimatedDriverOwnedSkeletons.get(driver);
  let disposed = false;
  return {
    root: pivot,
    driver,
    mixer,
    action,
    clip: boundClip,
    pelvisBone,
    scale,
    update(dt: number, reducedMotion = false): void {
      if (disposed) return;
      const clampedDt = Number.isFinite(dt) ? Math.max(0, Math.min(0.1, dt)) : 0;
      mixer.update(reducedMotion ? 0 : clampedDt);
      (driver.parent ?? driver).updateMatrixWorld(true);
      updateAnimatedSkeletons(driver);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      mixer.stopAllAction();
      mixer.uncacheClip(boundClip);
      mixer.uncacheRoot(driver);
      if (ownedSkeletons) {
        for (const skeleton of ownedSkeletons) {
          skeleton.dispose();
        }
      }
      pivot.removeFromParent();
    },
  };
}

/** Independently sourced, replaceable visual assets. Does not own physics, rank, or controls. */
export interface KartFleetRacerOptions extends Pick<HeroPresentationOptions,
  "look" | "lighting" | "vehicleLights" | "outline" | "contactShadowOpacity" | "contract"> {
  readonly bodyUrl: string;
  readonly driverUrl: string;
  readonly objectId: string;
  readonly role: "player" | "rival";
  /** Explicit visual-only policy for a pre-posed GLB without independent animation pivots. */
  readonly posedDriver?: PosedKartDriverFit;
  /** Skinned + animated GLB driver driven by an AnimationClip. */
  readonly animatedDriver?: AnimatedKartDriverFit;
  readonly signal?: AbortSignal;
  /** Optional visual-only shell. `bodyUrl` supplies the axle/seat donor, not a second visible body. */
  readonly shell?: {
    readonly glbUrl: string;
    readonly lengthMeters: number;
    readonly yawRadians?: number;
    readonly groundClearanceMeters?: number;
    readonly seatOffset?: readonly [number, number, number];
  };
}

const nodeVisibleWithMesh = (root: THREE.Object3D): boolean => {
  let found = false;
  root.traverseVisible(object => { found ||= (object as THREE.Mesh).isMesh === true; });
  return found;
};

/** Refuse malformed art rather than silently substituting a generic driver or vehicle. */
export function inspectKartFleetPair(
  body: THREE.Object3D,
  driver: THREE.Object3D,
  policy: KartFleetDriverPolicy = "articulated",
  clips?: readonly THREE.AnimationClip[],
): string[] {
  const issues: string[] = [];
  const one = (root: THREE.Object3D, name: string) => {
    const matches: THREE.Object3D[] = [];
    root.traverse(n => { if (n.name.toLowerCase() === name.toLowerCase()) matches.push(n); });
    return matches.length === 1 ? matches[0] : undefined;
  };
  for (const id of ["wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr"]) {
    const wheel = one(body, id);
    if (!wheel || !nodeVisibleWithMesh(wheel)) issues.push(`missing-wheel:${id}`);
  }
  if (!one(body, "Socket_Seat")) issues.push("missing-seat-socket");
  if (policy === "posed") {
    if (!nodeVisibleWithMesh(driver)) issues.push("missing-posed-driver-mesh");
  } else if (policy === "animated") {
    const resolvedClips = clips ?? driver.animations ?? [];
    issues.push(...inspectAnimatedDriver(driver, resolvedClips));
  } else {
    const torso = one(driver, "Driver_torso"), head = one(driver, "Driver_helmet");
    if (!torso || !head || torso === head || !nodeVisibleWithMesh(head)) issues.push("missing-articulated-driver");
  }
  return issues;
}

export async function loadKartFleetRacer(
  scene: THREE.Scene, options: KartFleetRacerOptions,
): Promise<HeroPresentationHandle> {
  options.signal?.throwIfAborted();
  if (options.bodyUrl === options.driverUrl) throw new Error("Kart and driver require separate asset URLs");
  if (options.posedDriver && options.animatedDriver) {
    throw new Error("Kart driver cannot specify both posedDriver and animatedDriver");
  }
  if (options.animatedDriver) validateAnimatedKartDriverFit(options.animatedDriver);
  const body = loadActorWithContract({ glbUrl: options.bodyUrl, bindHumanoidPose: false,
    ...(options.contract ? { contract: options.contract } : {}) });
  const driver = loadActorWithContract({ glbUrl: options.driverUrl, bindHumanoidPose: false });
  const replacement = options.shell ? loadActorWithContract({ glbUrl: options.shell.glbUrl, bindHumanoidPose: false }) : undefined;
  let restoreDonor: (() => void) | undefined;
  let presentation: HeroPresentationHandle | undefined;
  let posedRoot: THREE.Group | undefined;
  let animatedDriverHandle: AnimatedKartDriverHandle | undefined;
  try {
    const [b, d, shell] = await Promise.all([body.ready, driver.ready, replacement?.ready]);
    options.signal?.throwIfAborted();
    if (b.status !== "loaded" || d.status !== "loaded") throw new Error("Kart body or driver GLB failed to load");
    const policy: KartFleetDriverPolicy = options.animatedDriver
      ? "animated"
      : options.posedDriver
        ? "posed"
        : "articulated";
    const issues = inspectKartFleetPair(b.root, d.root, policy, d.animations);
    if (issues.length) throw new Error(`Kart art contract: ${issues.join(", ")}`);
    const { look, lighting, role, objectId, vehicleLights, outline, contactShadowOpacity, contract } = options;
    if (options.shell) {
      if (shell?.status !== "loaded") throw new Error("Replacement kart shell GLB failed to load");
      restoreDonor = mountKartShell(b.root, shell.root, options.shell);
    }
    if (options.posedDriver) {
      // The asset loader owns an identity wrapper until a consumer mounts its visual root.
      driver.container.remove(d.root);
      posedRoot = fitPosedKartDriver(d.root, options.posedDriver);
    } else if (options.animatedDriver) {
      driver.container.remove(d.root);
      animatedDriverHandle = fitAnimatedKartDriver(d.root, d.animations, options.animatedDriver);
    }
    const driverModel = posedRoot ?? animatedDriverHandle?.root ?? d.root;
    const wholeBody = Boolean(posedRoot || animatedDriverHandle);
    const mounted = createHeroPresentation(scene, {
      model: b.root, objectId, assetKind: "vehicle", preserveAuthoredMaterials: true,
      driver: { model: driverModel, autoFit: false, scale: 1, baseLean: 0,
        ...(wholeBody ? { rigPolicy: "whole-body" as const } : {}) },
      wheelFallback: "none",
      ...(contract && !options.shell ? { contract } : {}),
      ...(look ? { look } : {}), ...(lighting ? { lighting } : {}),
      ...(vehicleLights !== undefined ? { vehicleLights } : {}),
      ...(outline !== undefined ? { outline } : {}),
      ...(contactShadowOpacity !== undefined ? { contactShadowOpacity } : {}),
    });
    presentation = mounted;
    if (!mounted.wheelRig.articulated ||
      mounted.wheelRig.frontWheelCount !== 2 || mounted.wheelRig.rearWheelCount !== 2) {
      throw new Error("Kart art contract: wheel nodes did not bind to both axles");
    }
    mounted.root.userData.pressmakeRole = role;
    mounted.root.userData.pressmakeDriverArticulation = animatedDriverHandle
      ? "skinned-animated-driver"
      : posedRoot
        ? "whole-body-only"
        : "named-head-and-torso";
    let disposed = false;
    const innerDriverHandle = mounted.driverHandle;
    const wrappedDriverHandle: SeatedDriverHandle | null =
      innerDriverHandle && animatedDriverHandle
        ? {
            get root() { return innerDriverHandle.root; },
            get driver() { return innerDriverHandle.driver; },
            get headPivot() { return innerDriverHandle.headPivot; },
            get torsoPivot() { return innerDriverHandle.torsoPivot; },
            update(motion) {
              if (disposed) return;
              innerDriverHandle.update(motion);
              animatedDriverHandle!.update(motion.dt, motion.reducedMotion);
            },
            dispose() {
              animatedDriverHandle?.dispose();
              innerDriverHandle.dispose();
            },
          }
        : innerDriverHandle;
    const handle: HeroPresentationHandle = {
      ...mounted,
      get ready() { return Promise.resolve(handle); },
      get wheelRig() { return mounted.wheelRig; },
      get driverHandle() { return wrappedDriverHandle; },
      setMotion(motion) {
        if (disposed) return;
        mounted.setMotion(motion);
        animatedDriverHandle?.update(motion.dt, motion.reducedMotion);
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        animatedDriverHandle?.dispose();
        mounted.dispose();
        // Driver geometries/materials belong to this loader. The mount owns only the wrapper.
        restoreDonor?.();
        replacement?.dispose();
        driver.dispose();
        body.dispose();
      },
    };
    return handle;
  } catch (error) {
    animatedDriverHandle?.dispose();
    presentation?.dispose();
    restoreDonor?.();
    replacement?.dispose();
    driver.dispose();
    body.dispose();
    throw error;
  }
}

/** In-memory mount only: the imported GLB is never rewritten or decimated. */
export function mountKartShell(
  donor: THREE.Group, shell: THREE.Group, opts: NonNullable<KartFleetRacerOptions["shell"]>,
): () => void {
  const clearance = opts.groundClearanceMeters ?? 0.1;
  const yaw = opts.yawRadians ?? 0;
  if (!Number.isFinite(opts.lengthMeters) || opts.lengthMeters <= 0 || opts.lengthMeters > 20 ||
      !Number.isFinite(clearance) || clearance < 0 || clearance > 2 || !Number.isFinite(yaw) ||
      opts.seatOffset?.some(v => !Number.isFinite(v))) throw new Error("Invalid replacement kart shell fit");
  const transform = new THREE.Group();
  transform.rotation.y = yaw;
  transform.add(shell);
  const bounds = new THREE.Box3().setFromObject(transform);
  const length = bounds.max.z - bounds.min.z;
  if (bounds.isEmpty() || !Number.isFinite(length) || length <= 0.00001) {
    shell.removeFromParent();
    throw new Error("Replacement kart shell has invalid measured bounds");
  }
  const scale = opts.lengthMeters / length;
  const center = bounds.getCenter(new THREE.Vector3()).multiplyScalar(scale);
  transform.scale.setScalar(scale);
  transform.position.set(-center.x, clearance - bounds.min.y * scale, -center.z);

  const wheels = new Set<THREE.Object3D>();
  donor.traverse(n => { if (/^wheel_[fr][lr]$/i.test(n.name)) wheels.add(n); });
  const keep = new Set<THREE.Object3D>();
  for (const wheel of wheels) wheel.traverse(n => keep.add(n));
  // A prefix-bearing rim/wheel parent remains valid if a custom GLB has nested parts.
  for (const rotor of wheels) for (let p = rotor.parent; p; p = p.parent) keep.add(p);
  const cuts: Array<{ node: THREE.Object3D; parent: THREE.Object3D }> = [];
  donor.traverse((n) => {
    if ((n as THREE.Mesh).isMesh && !keep.has(n) && n.parent) {
      let nested = false;
      for (let p: THREE.Object3D | null = n.parent; p && p !== donor; p = p.parent) {
        if ((p as THREE.Mesh).isMesh && !keep.has(p)) { nested = true; break; }
      }
      if (!nested) cuts.push({node:n,parent:n.parent});
    }
  });
  let seat: THREE.Object3D | undefined;
  donor.traverse(n => { if (n.name.toLowerCase() === "socket_seat") seat = n; });
  const seatParent = seat?.parent;
  if (seat?.matrixAutoUpdate) seat.updateMatrix();
  const seatMatrix = seat?.matrix.clone();
  if (seat) {
    donor.attach(seat);
    if (opts.seatOffset) seat.position.set(...opts.seatOffset);
  }
  for (const cut of cuts) cut.node.removeFromParent();
  donor.add(transform);
  transform.updateWorldMatrix(true, true);
  return () => {
    shell.removeFromParent();
    transform.removeFromParent();
    for (const cut of cuts) cut.parent.add(cut.node);
    if (seat && seatParent && seatMatrix) {
      seatParent.add(seat);
      seat.matrix.copy(seatMatrix);
      seat.matrix.decompose(seat.position, seat.quaternion, seat.scale);
      seat.matrixWorldNeedsUpdate = true;
    }
  };
}
