import * as THREE from "three";
import * as SkeletonUtils from "three/addons/utils/SkeletonUtils.js";
import { createActorAnimationGraph, type ActorAnimationGraph } from "./animation-graph.js";
import type { ContactBus, ContactEvent, ContactEventKind, SurfaceMaterial, Vec3Tuple } from "./contact-bus.js";
import { PRESSMAKE_HUMANOID_BONES, type HumanoidBoneName } from "./rig-ik.js";
import { resolveIndexedHumanoid52BonesInObject3D } from "./voxa-humanoid-three.js";
import {
  resolveActorSockets,
  STANDARD_ACTOR_SOCKETS,
  type ActorContractWithSocketMap,
  type ActorSocketName,
  type ActorSocketResolver,
  type ResolveActorSocketsOptions,
  type SocketAttachmentHandle,
  type SocketGripTransform,
  type SocketResolutionSource,
  type StandardActorSocketName,
} from "./socket-resolver.js";

export type CharacterLocomotionState = "idle" | "move" | "run" | "block";
export type CharacterActionKind = "light" | "heavy" | "special" | "hit" | "ko";
export type CharacterStateName = CharacterLocomotionState | CharacterActionKind;
export type CharacterAnimationSource = "clip" | "procedural-rig" | "procedural-root";
export type CharacterActionPhase = "none" | "startup" | "active" | "recovery" | "ko-hold";

export const CHARACTER_ANIMATION_SLOTS: readonly CharacterStateName[] = [
  "idle",
  "move",
  "run",
  "block",
  "light",
  "heavy",
  "special",
  "hit",
  "ko",
];

export interface CharacterMoveMarkerSpec {
  readonly tickOffset: number;
  readonly name: string;
}

export interface CharacterMoveTiming {
  readonly startupTicks: number;
  readonly activeTicks: number;
  readonly recoveryTicks: number;
  readonly cancelFromTick?: number;
  /** Optional explicit clip name override for this move. */
  readonly clip?: string;
  /** Optional fixed-tick custom markers emitted deterministically relative to move start. */
  readonly markers?: readonly CharacterMoveMarkerSpec[];
}

export const DEFAULT_CHARACTER_MOVES: Readonly<Record<CharacterActionKind, CharacterMoveTiming>> = {
  light: { startupTicks: 4, activeTicks: 4, recoveryTicks: 8, cancelFromTick: 8 },
  heavy: { startupTicks: 9, activeTicks: 5, recoveryTicks: 14, cancelFromTick: 16 },
  special: { startupTicks: 12, activeTicks: 8, recoveryTicks: 18, cancelFromTick: 24 },
  hit: { startupTicks: 0, activeTicks: 0, recoveryTicks: 14 },
  ko: { startupTicks: 0, activeTicks: 0, recoveryTicks: 30 },
};

export interface CharacterLocomotionInput {
  readonly speed: number;
  readonly guarding?: boolean;
}

export interface CharacterPlayActionInput {
  readonly kind: CharacterActionKind;
  readonly actionId?: string;
  /** Force cancel even before `cancelFromTick` (never overrides KO). */
  readonly force?: boolean;
}

export interface CharacterStepFixedInput {
  readonly tick: number;
  readonly dt: number;
  readonly hitStopped?: boolean;
}

export type CharacterMarkerType =
  | "action_start"
  | "active_window_open"
  | "active_window_close"
  | "action_complete"
  | "action_cancelled"
  | "hit_confirmed"
  | "custom";

export interface CharacterAnimationMarkerEvent {
  readonly type: CharacterMarkerType;
  readonly name: string;
  readonly kind: CharacterActionKind;
  readonly actionId: string;
  readonly simTick: number;
  readonly elapsedTicks: number;
  readonly reason?: "natural" | "cancelled" | "interrupted" | "reset";
  readonly targetId?: string;
}

export type CharacterMarkerListener = (event: CharacterAnimationMarkerEvent) => void;

export interface CharacterConfirmHitInput {
  readonly actionId?: string;
  readonly targetId: string;
  readonly simTick?: number;
  readonly kind?: ContactEventKind;
  readonly intensity?: number;
  readonly surface?: SurfaceMaterial;
  readonly position?: Vec3Tuple;
  readonly normal?: Vec3Tuple;
  readonly velocity?: Vec3Tuple;
  readonly speed?: number;
  readonly socket?: ActorSocketName;
  readonly tag?: string;
}

export interface CharacterAnimationDiagnostics {
  readonly actorId: string | null;
  readonly activeState: CharacterStateName;
  readonly activeSource: CharacterAnimationSource;
  readonly activeClipName: string | null;
  readonly actionId: string | null;
  readonly actionPhase: CharacterActionPhase;
  readonly actionElapsedTicks: number;
  readonly activeWindowOpen: boolean;
  readonly hitStopped: boolean;
  readonly isKo: boolean;
  readonly strictClipBinding: boolean;
  readonly hasRiggedBones: boolean;
  readonly mappedBoneCount: number;
  readonly clipCount: number;
  readonly simplifiedMotion: boolean;
  readonly slotSources: Readonly<Record<CharacterStateName, CharacterAnimationSource>>;
  readonly clipBindings: Readonly<Partial<Record<CharacterStateName, string>>>;
  readonly socketSources: Readonly<Record<StandardActorSocketName, SocketResolutionSource>>;
  readonly firedMarkerCount: number;
  readonly confirmedHitCount: number;
}

export interface CharacterAnimationControllerOptions {
  readonly visualRoot: THREE.Object3D;
  /**
   * Optional simulation root owning gameplay position/collider/knockback.
   * Procedural-root motion animates a child `presentationPivot` so `simulationRoot` is NEVER mutated.
   */
  readonly simulationRoot?: THREE.Object3D;
  readonly actorId?: string;
  readonly clips?: readonly THREE.AnimationClip[];
  readonly contract?: ActorContractWithSocketMap | null;
  readonly clipMap?: Readonly<Partial<Record<string, string>>>;
  readonly moves?: Readonly<Partial<Record<CharacterActionKind, Partial<CharacterMoveTiming>>>>;
  readonly contactBus?: ContactBus;
  /** When true, disables guessing an arbitrary unrelated single clip as `idle` or fuzzy cross-slot substitutions. */
  readonly strictClipBinding?: boolean;
  /** Clone `visualRoot` via `SkeletonUtils.clone` for multi-instance isolation (default false). */
  readonly cloneVisual?: boolean;
  readonly moveSpeedThreshold?: number;
  readonly runSpeedThreshold?: number;
  readonly defaultFadeSec?: number;
  /** Strip horizontal XZ root-motion travel from hips/root position tracks while keeping vertical bob (default true). */
  readonly stripLocomotionRootMotion?: boolean;
  readonly socketOptions?: ResolveActorSocketsOptions;
}

export interface CharacterRebindVisualOptions {
  readonly clips?: readonly THREE.AnimationClip[];
  readonly contract?: ActorContractWithSocketMap | null;
  readonly clipMap?: Readonly<Partial<Record<string, string>>>;
  readonly cloneVisual?: boolean;
  readonly socketOptions?: ResolveActorSocketsOptions;
}

export interface CharacterAnimationController {
  readonly simulationRoot: THREE.Object3D;
  readonly presentationPivot: THREE.Group;
  readonly visualRoot: THREE.Object3D;
  setLocomotion(input: CharacterLocomotionInput): void;
  playAction(input: CharacterPlayActionInput): boolean;
  stepFixed(input: CharacterStepFixedInput): CharacterAnimationDiagnostics;
  onMarker(listener: CharacterMarkerListener): () => void;
  /**
   * Publish a deduplicated confirmed combat hit onto `contactBus` using deterministic `simTick`
   * (never derived from `mixer.time * 60`). Returns `true` if published, `false` if duplicate or disposed.
   */
  confirmHit(input: CharacterConfirmHitInput): boolean;
  attachToSocket(
    socketName: ActorSocketName,
    object: THREE.Object3D,
    localGrip?: SocketGripTransform,
  ): SocketAttachmentHandle;
  getSocket(socketName: ActorSocketName): THREE.Object3D | null;
  getAnimationDiagnostics(): CharacterAnimationDiagnostics;
  /** Hot-swap the visual root (e.g. when async GLB finishes loading) while preserving combat tick & active attachments. */
  rebindVisual(nextVisualRoot: THREE.Object3D, options?: CharacterRebindVisualOptions): void;
  reset(): void;
  dispose(): void;
}

const SLOT_KEYWORDS: Readonly<Record<CharacterStateName, readonly string[]>> = {
  idle: ["idle", "breathing", "breath", "stand", "standing", "stance", "ready", "wait", "rest"],
  move: ["walk", "walking", "move", "moving", "stroll", "strafe"],
  run: ["run", "running", "sprint", "dash", "jog"],
  block: ["block", "blocking", "guard", "guarding", "defend", "parry", "shield"],
  light: ["light", "jab", "quick", "punch", "slash", "swing", "strike", "attack", "melee", "combo"],
  heavy: ["heavy", "strong", "smash", "cleave", "power", "kick", "overhead", "crush"],
  special: ["special", "ultimate", "ult", "super", "skill", "finisher", "burst", "spin"],
  hit: ["hit", "hurt", "damage", "damaged", "impact", "react", "reaction", "flinch", "stagger"],
  ko: ["ko", "knockout", "die", "death", "dead", "dying", "defeat", "defeated", "knockdown"],
};

const NEUTRAL_CLIP_TOKENS = new Set([
  "loop", "looping", "cycle", "anim", "animation", "action", "armature", "mixamo", "com",
  "inplace", "in", "place", "root", "rootmotion", "default", "take", "layer", "baselayer",
  "base", "clip", "char", "character", "rig", "skeleton", "the", "a", "fwd", "forward",
]);

const VARIANT_CLIP_TOKENS = new Set([
  "back", "backward", "backwards", "left", "right", "start", "end", "stop", "begin",
  "to", "from", "turn", "crouch", "injured", "carry", "up", "down",
]);

const PROCEDURAL_BONE_ALIASES: Readonly<Record<string, HumanoidBoneName>> = {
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
  upperarml: "upperarm_l",
  leftarm: "upperarm_l",
  leftupperarm: "upperarm_l",
  mixamorigleftarm: "upperarm_l",
  lowerarm_l: "lowerarm_l",
  lowerarml: "lowerarm_l",
  leftforearm: "lowerarm_l",
  leftlowerarm: "lowerarm_l",
  mixamorigleftforearm: "lowerarm_l",
  hand_l: "hand_l",
  handl: "hand_l",
  lefthand: "hand_l",
  mixamoriglefthand: "hand_l",
  upperarm_r: "upperarm_r",
  upperarmr: "upperarm_r",
  rightarm: "upperarm_r",
  rightupperarm: "upperarm_r",
  mixamorigrightarm: "upperarm_r",
  lowerarm_r: "lowerarm_r",
  lowerarmr: "lowerarm_r",
  rightforearm: "lowerarm_r",
  rightlowerarm: "lowerarm_r",
  mixamorigrightforearm: "lowerarm_r",
  hand_r: "hand_r",
  handr: "hand_r",
  righthand: "hand_r",
  mixamorigrighthand: "hand_r",
  thigh_l: "thigh_l",
  thighl: "thigh_l",
  leftupleg: "thigh_l",
  leftupperleg: "thigh_l",
  mixamorigleftupleg: "thigh_l",
  calf_l: "calf_l",
  calfl: "calf_l",
  leftleg: "calf_l",
  leftlowerleg: "calf_l",
  mixamorigleftleg: "calf_l",
  foot_l: "foot_l",
  footl: "foot_l",
  leftfoot: "foot_l",
  mixamorigleftfoot: "foot_l",
  thigh_r: "thigh_r",
  thighr: "thigh_r",
  rightupleg: "thigh_r",
  rightupperleg: "thigh_r",
  mixamorigrightupleg: "thigh_r",
  calf_r: "calf_r",
  calfr: "calf_r",
  rightleg: "calf_r",
  rightlowerleg: "calf_r",
  mixamorigrightleg: "calf_r",
  foot_r: "foot_r",
  footr: "foot_r",
  rightfoot: "foot_r",
  mixamorigrightfoot: "foot_r",
};

const ROOT_MOTION_NODE_RE = /(?:^|[._:/| -])(hips?|pelvis|root|armature|bip01|mixamorighips)$/i;
const clonedNodeIds = new WeakMap<THREE.Object3D, ReadonlyMap<string, string>>();
const controlledVisuals = new WeakSet<THREE.Object3D>();

/**
 * Safely clone a visual actor hierarchy using `SkeletonUtils.clone` when skinned meshes are present
 * so multiple fighters sharing the same loaded GLB template and `AnimationClip[]` own independent skeletons.
 */
export function cloneCharacterVisual(source: THREE.Object3D): THREE.Object3D {
  const originals: THREE.Object3D[] = [];
  source.traverse((obj) => {
    originals.push(obj);
  });
  const members = new Set(originals);
  const meshes = originals.filter((obj): obj is THREE.SkinnedMesh => (obj as THREE.SkinnedMesh).isSkinnedMesh === true);
  if (meshes.some((mesh) => !mesh.skeleton || mesh.skeleton.bones.some((bone) => !members.has(bone)))) {
    throw new Error("Clone the visual hierarchy containing both the skinned mesh and its skeleton");
  }
  const copy = meshes.length ? SkeletonUtils.clone(source) : source.clone(true);
  const ids = new Map<string, string>();
  let index = 0;
  copy.traverse((node) => ids.set(originals[index++]!.uuid, node.uuid));
  for (const [original, intermediate] of clonedNodeIds.get(source) ?? []) {
    const uuid = ids.get(intermediate);
    if (uuid) ids.set(original, uuid);
  }
  clonedNodeIds.set(copy, ids);
  return copy;
}

function releaseClonedSkeletons(root: THREE.Object3D): void {
  const skeletons = new Set<THREE.Skeleton>();
  root.traverse((node) => {
    if ((node as THREE.SkinnedMesh).isSkinnedMesh) skeletons.add((node as THREE.SkinnedMesh).skeleton);
  });
  for (const skeleton of skeletons) skeleton.dispose();
}

function isAncestorOf(ancestor: THREE.Object3D, node: THREE.Object3D): boolean {
  for (let current: THREE.Object3D | null = node; current; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function normalizeKey(raw: string): string {
  const tail = raw.includes(":") ? raw.slice(raw.lastIndexOf(":") + 1) : raw;
  return tail.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function tokenizeClipName(name: string): string[] {
  const tail = name.includes("|") ? name.slice(name.lastIndexOf("|") + 1) : name;
  return tail
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z])(\d)/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function scoreClipForCharacterSlot(clipName: string, slot: CharacterStateName, strict: boolean): number {
  const tokens = tokenizeClipName(clipName);
  if (tokens.length === 0) return 0;
  const keywords = SLOT_KEYWORDS[slot];
  const joined = tokens.join("");
  let best = 0;
  keywords.forEach((keyword, index) => {
    const rankBonus = Math.max(0, 12 - index);
    for (const token of tokens) {
      if (token === keyword) best = Math.max(best, 100 + rankBonus);
      else if (!strict && token.startsWith(keyword) && keyword.length >= 3) best = Math.max(best, 72 + rankBonus);
    }
    if (!strict && best < 50 && keyword.length >= 4 && joined.includes(keyword)) {
      best = Math.max(best, 46 + rankBonus);
    }
  });
  if (best === 0) return 0;
  let penalty = 0;
  for (const token of tokens) {
    if (/^\d+$/.test(token) || NEUTRAL_CLIP_TOKENS.has(token)) continue;
    if (keywords.includes(token)) continue;
    penalty += VARIANT_CLIP_TOKENS.has(token) ? 18 : 6;
  }
  return Math.max(1, best - penalty);
}

function bindVisualClips(
  clips: readonly THREE.AnimationClip[],
  visual: THREE.Object3D,
  mixerRoot: THREE.Object3D,
): THREE.AnimationClip[] {
  const ids = clonedNodeIds.get(visual);
  const result: THREE.AnimationClip[] = [];
  for (const clip of clips) {
    if (!clip?.tracks.length || !Number.isFinite(clip.duration) || clip.duration <= 0) continue;
    const trackNames: string[] = [];
    for (const track of clip.tracks) {
      try {
        const { nodeName, propertyName, propertyIndex, objectName, objectIndex } = THREE.PropertyBinding.parseTrackName(track.name);
        const name = ids?.get(nodeName) ?? nodeName;
        const targetsVisual = name === visual.name || name === visual.uuid;
        const remapped = targetsVisual && visual !== mixerRoot ? mixerRoot.uuid : name;
        if (!THREE.PropertyBinding.findNode(mixerRoot, remapped)) break;
        if (remapped === nodeName) {
          trackNames.push(track.name);
        } else {
          const key = (index: string | undefined) => index === undefined ? "" : "[" + index + "]";
          const objectPath = objectName ? "." + objectName + key(objectIndex) : "";
          trackNames.push(remapped + objectPath + "." + propertyName + key(propertyIndex));
        }
      } catch {
        break;
      }
    }
    if (trackNames.length !== clip.tracks.length) continue;
    if (trackNames.every((name, i) => name === clip.tracks[i]!.name)) {
      result.push(clip);
    } else {
      const copy = clip.clone();
      copy.tracks.forEach((track, i) => { track.name = trackNames[i]!; });
      result.push(copy);
    }
  }
  return result;
}

function makeLocomotionInPlace(
  clip: THREE.AnimationClip,
  root: THREE.Object3D,
  hipsBone?: THREE.Object3D | null,
): THREE.AnimationClip {
  let copy: THREE.AnimationClip | undefined;
  for (const [index, track] of clip.tracks.entries()) {
    const { nodeName, objectName, propertyName } = THREE.PropertyBinding.parseTrackName(track.name);
    if (objectName || propertyName !== "position") continue;
    const node = THREE.PropertyBinding.findNode(root, nodeName);
    if (!node || (node !== root && node !== hipsBone && !ROOT_MOTION_NODE_RE.test(node.name))) continue;
    const factory = track.createInterpolant as typeof track.createInterpolant & { isInterpolantFactoryMethodGLTFCubicSpline?: boolean };
    const cubic = factory.isInterpolantFactoryMethodGLTFCubicSpline === true;
    const stride = cubic ? 9 : 3;
    if (track.getValueSize() !== stride || track.times.length < 2) continue;
    const first = cubic ? 3 : 0;
    const x = track.values[first]!;
    const z = track.values[first + 2]!;
    if (!track.times.some((_, i) => Math.abs(track.values[i * stride + first]! - x) > 0.05 ||
        Math.abs(track.values[i * stride + first + 2]! - z) > 0.05)) continue;

    copy ??= clip.clone();
    const values = copy.tracks[index]!.values;
    for (let i = 0; i < values.length; i += stride) {
      values[i + first] = x;
      values[i + first + 2] = z;
      if (cubic) {
        values[i] = values[i + 2] = values[i + 6] = values[i + 8] = 0;
      }
    }
  }
  return copy ?? clip;
}

function sanitizeTiming(
  base: CharacterMoveTiming,
  override?: Partial<CharacterMoveTiming>,
): CharacterMoveTiming {
  const toNonNegInt = (v: number | undefined, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
  const startupTicks = toNonNegInt(override?.startupTicks, base.startupTicks);
  const activeTicks = toNonNegInt(override?.activeTicks, base.activeTicks);
  const recoveryTicks = Math.max(1, toNonNegInt(override?.recoveryTicks, base.recoveryTicks));
  const cancelFromTick =
    override?.cancelFromTick !== undefined
      ? toNonNegInt(override.cancelFromTick, startupTicks + activeTicks)
      : base.cancelFromTick;
  const markers = override?.markers
    ? override.markers
        .filter((m) => Number.isFinite(m.tickOffset) && m.tickOffset >= 0 && m.name.trim().length > 0)
        .map((m) => ({ tickOffset: Math.floor(m.tickOffset), name: m.name.trim() }))
        .sort((a, b) => a.tickOffset - b.tickOffset)
    : base.markers;
  return {
    startupTicks,
    activeTicks,
    recoveryTicks,
    ...(cancelFromTick !== undefined ? { cancelFromTick } : {}),
    ...(override?.clip ? { clip: override.clip } : base.clip ? { clip: base.clip } : {}),
    ...(markers ? { markers } : {}),
  };
}

interface ActiveActionState {
  readonly generation: number;
  readonly kind: CharacterActionKind;
  readonly actionId: string;
  readonly timing: CharacterMoveTiming;
  readonly startTick: number;
  hitStopOffsetTicks: number;
  elapsedTicks: number;
  windowOpened: boolean;
  windowClosed: boolean;
  readonly markers: readonly ActionTimelineMarker[];
  nextMarker: number;
}

interface ActionTimelineMarker {
  readonly offset: number;
  readonly type: "active_window_open" | "custom" | "active_window_close" | "action_complete";
  readonly name: string;
}

function actionTimeline(timing: CharacterMoveTiming): ActionTimelineMarker[] {
  const marker = (offset: number, type: ActionTimelineMarker["type"], name = type as string): ActionTimelineMarker =>
    ({ offset, type, name });
  const activeEnd = timing.startupTicks + timing.activeTicks;
  const end = activeEnd + timing.recoveryTicks;
  return [
    ...(timing.activeTicks ? [marker(timing.startupTicks, "active_window_open")] : []),
    ...(timing.markers ?? []).filter((item) => item.tickOffset <= end).map((item) => marker(item.tickOffset, "custom", item.name)),
    ...(timing.activeTicks ? [marker(activeEnd, "active_window_close")] : []),
    marker(end, "action_complete"),
  ].sort((a, b) => a.offset - b.offset);
}

interface MappedBonesState {
  readonly bones: Map<HumanoidBoneName, THREE.Object3D>;
  readonly restRotations: Map<HumanoidBoneName, THREE.Euler>;
  readonly restPositions: Map<HumanoidBoneName, THREE.Vector3>;
}

function collectRigBones(
  root: THREE.Object3D,
  contract?: ActorContractWithSocketMap | null,
): MappedBonesState {
  const bones = new Map<HumanoidBoneName, THREE.Object3D>();
  const restRotations = new Map<HumanoidBoneName, THREE.Euler>();
  const restPositions = new Map<HumanoidBoneName, THREE.Vector3>();

  const explicitMap = new Map<string, HumanoidBoneName>();
  if (contract?.boneMap) {
    for (const [canonical, rawName] of Object.entries(contract.boneMap)) {
      if (rawName) explicitMap.set(normalizeKey(rawName), canonical as HumanoidBoneName);
    }
  }

  let hasAnyThreeBone = false;
  root.traverse((node) => {
    if ((node as THREE.Bone).isBone) hasAnyThreeBone = true;
  });

  root.traverse((node) => {
    if (!node.name) return;
    if ((node as THREE.Mesh).isMesh) return;
    // If the hierarchy has real THREE.Bone nodes, restrict alias matching to Bone or explicitly mapped contract nodes.
    const key = normalizeKey(node.name);
    const fromContract = explicitMap.get(key);
    const isBone = Boolean((node as THREE.Bone).isBone);
    if (hasAnyThreeBone && !isBone && !fromContract) return;

    const canonical =
      fromContract ??
      (PRESSMAKE_HUMANOID_BONES.includes(node.name as HumanoidBoneName)
        ? (node.name as HumanoidBoneName)
        : PROCEDURAL_BONE_ALIASES[key]);
    if (canonical && !bones.has(canonical)) {
      bones.set(canonical, node);
      restRotations.set(canonical, node.rotation.clone());
      restPositions.set(canonical, node.position.clone());
    }
  });

  const voxa52 = resolveIndexedHumanoid52BonesInObject3D(root);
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

  return { bones, restRotations, restPositions };
}

function resolveClipBindings(params: {
  usableClips: readonly THREE.AnimationClip[];
  clipMap?: Readonly<Partial<Record<string, string>>>;
  moves: Readonly<Record<CharacterActionKind, CharacterMoveTiming>>;
  strictClipBinding: boolean;
}): Partial<Record<CharacterStateName, string>> {
  const clipsByName = new Map<string, THREE.AnimationClip>();
  for (const clip of params.usableClips) {
    if (!clipsByName.has(clip.name)) clipsByName.set(clip.name, clip);
  }

  const bindings: Partial<Record<CharacterStateName, string>> = {};
  const assign = (slot: CharacterStateName, name: string | undefined): void => {
    if (!name || bindings[slot]) return;
    const clip = clipsByName.get(name);
    if (clip) bindings[slot] = clip.name;
  };

  // 1. Explicit clipMap & move.clip overrides (also support legacy alias walk -> move, die -> ko, attack -> light)
  const rawClipMap = params.clipMap ?? {};
  for (const slot of CHARACTER_ANIMATION_SLOTS) {
    assign(slot, rawClipMap[slot]);
  }
  if (!bindings.move && rawClipMap.walk) assign("move", rawClipMap.walk);
  if (!bindings.ko && rawClipMap.die) assign("ko", rawClipMap.die);
  if (!bindings.light && rawClipMap.attack) assign("light", rawClipMap.attack);
  for (const kind of ["light", "heavy", "special", "hit", "ko"] as const) {
    assign(kind, params.moves[kind].clip);
  }

  // 2. Semantic clip-name scoring
  for (const slot of CHARACTER_ANIMATION_SLOTS) {
    if (bindings[slot]) continue;
    let best: THREE.AnimationClip | null = null;
    let bestScore = 0;
    for (const clip of params.usableClips) {
      const score = scoreClipForCharacterSlot(clip.name, slot, params.strictClipBinding);
      if (score > bestScore || (score === bestScore && score > 0 && best && clip.name.length < best.name.length)) {
        best = clip;
        bestScore = score;
      }
    }
    if (best) bindings[slot] = best.name;
  }

  // 3. Relaxed fallbacks ONLY when strictClipBinding is false
  if (!params.strictClipBinding) {
    if (!bindings.run && bindings.move) bindings.run = bindings.move;
    if (!bindings.move && bindings.run) bindings.move = bindings.run;
    if (!bindings.idle && params.usableClips.length === 1) {
      const only = params.usableClips[0]!;
      const alreadyCombatBound = Boolean(
        bindings.light === only.name ||
        bindings.heavy === only.name ||
        bindings.special === only.name ||
        bindings.hit === only.name ||
        bindings.ko === only.name,
      );
      if (!alreadyCombatBound) {
        bindings.idle = only.name;
      }
    }
  }

  return bindings;
}

/**
 * Unified 3D character animation controller for fighting, action, ARPG, and MOBA games.
 *
 * Features:
 * - Deterministic fixed-tick combat state machine (`ko` > `hit` > cancel-gated attacks > `block` > `idle/move/run`)
 * - Active hit windows and markers driven strictly by fixed `tick` (immune to fps jitter, hit-stop, crossfade, or clip drift)
 * - Deduplicated `ContactBus` emission keyed by `(actionId, targetId)` with exact `simTick` (never `mixer.time * 60`)
 * - Three-tier animation fidelity per slot: `"clip"` -> `"procedural-rig"` (bounded bone poses without overwriting active clips) -> `"procedural-root"` (animated solely on `presentationPivot`, keeping `simulationRoot` physics/colliders untouched)
 * - Unified semantic bone & anchor socket resolver (`attachToSocket`, `getSocket`)
 */
export function createCharacterAnimationController(
  options: CharacterAnimationControllerOptions,
): CharacterAnimationController {
  const strictClipBinding = options.strictClipBinding === true;
  const moveSpeedThreshold = Math.max(0.01, options.moveSpeedThreshold ?? 0.15);
  const runSpeedThreshold = Math.max(moveSpeedThreshold + 0.1, options.runSpeedThreshold ?? 3.2);
  const defaultFadeSec = Math.max(0, options.defaultFadeSec ?? 0.12);
  const stripLocomotionRootMotion = options.stripLocomotionRootMotion !== false;
  const actorId = options.actorId?.trim() || null;

  const moves: Record<CharacterActionKind, CharacterMoveTiming> = {
    light: sanitizeTiming(DEFAULT_CHARACTER_MOVES.light, options.moves?.light),
    heavy: sanitizeTiming(DEFAULT_CHARACTER_MOVES.heavy, options.moves?.heavy),
    special: sanitizeTiming(DEFAULT_CHARACTER_MOVES.special, options.moves?.special),
    hit: sanitizeTiming(DEFAULT_CHARACTER_MOVES.hit, options.moves?.hit),
    ko: sanitizeTiming(DEFAULT_CHARACTER_MOVES.ko, options.moves?.ko),
  };

  // Mount `presentationPivot` cleanly under `simulationRoot` so procedural-root motion NEVER mutates simulationRoot!
  let ownsVisualClone = options.cloneVisual === true;
  let activeVisualRoot = ownsVisualClone ? cloneCharacterVisual(options.visualRoot) : options.visualRoot;
  let originalVisualParent = activeVisualRoot.parent;
  if (controlledVisuals.has(activeVisualRoot)) throw new Error("This visual already has a character controller. Clone it to create another fighter.");
  if (options.simulationRoot && isAncestorOf(activeVisualRoot, options.simulationRoot)) {
    throw new Error("The simulation root must sit outside the visual hierarchy");
  }
  controlledVisuals.add(activeVisualRoot);
  const presentationPivot = new THREE.Group();
  presentationPivot.name = "pm_presentation_pivot";

  let simulationRoot: THREE.Object3D;
  let wrappedChildrenMode = false;
  let wrappedChildrenList: THREE.Object3D[] = [];

  if (options.simulationRoot) {
    simulationRoot = options.simulationRoot;
    activeVisualRoot.removeFromParent();
    presentationPivot.add(activeVisualRoot);
    simulationRoot.add(presentationPivot);
  } else if (activeVisualRoot.parent) {
    simulationRoot = activeVisualRoot.parent;
    activeVisualRoot.removeFromParent();
    presentationPivot.add(activeVisualRoot);
    simulationRoot.add(presentationPivot);
  } else if (!(activeVisualRoot as THREE.Mesh).isMesh) {
    // Caller owns `visualRoot` as their top-level node (will move it or add it to scene later).
    // Reparent its children inside `presentationPivot` so `visualRoot`'s transform stays 100% caller-owned!
    simulationRoot = activeVisualRoot;
    wrappedChildrenMode = true;
    wrappedChildrenList = [...activeVisualRoot.children];
    for (const child of wrappedChildrenList) {
      presentationPivot.add(child);
    }
    activeVisualRoot.add(presentationPivot);
  } else {
    // Bare unparented Mesh: create a simulationRoot wrapper.
    simulationRoot = new THREE.Group();
    simulationRoot.name = "pm_simulation_root";
    presentationPivot.add(activeVisualRoot);
    simulationRoot.add(presentationPivot);
  }

  let clipBindings: Partial<Record<CharacterStateName, string>> = {};
  let slotSources = {} as Record<CharacterStateName, CharacterAnimationSource>;
  let rigState: MappedBonesState = {
    bones: new Map(),
    restRotations: new Map(),
    restPositions: new Map(),
  };
  let hasRiggedBones = false;
  let graph: ActorAnimationGraph | null = null;
  let socketResolver: ActorSocketResolver;
  let currentClipCount = 0;

  // Track active socket attachments so rebindVisual can re-mount them cleanly.
  const trackedAttachments = new Map<
    SocketAttachmentHandle,
    {
      socketName: ActorSocketName;
      object: THREE.Object3D;
      localGrip?: SocketGripTransform;
      inner: SocketAttachmentHandle;
    }
  >();

  const setupVisualBindings = (
    targetRoot: THREE.Object3D,
    rawClips: readonly THREE.AnimationClip[],
    contract?: ActorContractWithSocketMap | null,
    explicitClipMap?: Readonly<Partial<Record<string, string>>>,
    socketOpts?: ResolveActorSocketsOptions,
  ): void => {
    const mixerRoot = wrappedChildrenMode ? targetRoot : activeVisualRoot;
    const boundClips = bindVisualClips(rawClips, activeVisualRoot, mixerRoot);
    currentClipCount = boundClips.length;

    rigState = collectRigBones(mixerRoot, contract);
    hasRiggedBones = rigState.bones.size >= 2;

    clipBindings = resolveClipBindings({
      usableClips: boundClips,
      ...(explicitClipMap ? { clipMap: explicitClipMap } : {}),
      moves,
      strictClipBinding,
    });

    const fallbackSource: CharacterAnimationSource = hasRiggedBones ? "procedural-rig" : "procedural-root";
    const nextSlotSources = {} as Record<CharacterStateName, CharacterAnimationSource>;
    for (const slot of CHARACTER_ANIMATION_SLOTS) {
      nextSlotSources[slot] = clipBindings[slot] ? "clip" : fallbackSource;
    }
    slotSources = nextSlotSources;

    // Build dedicated per-instance AnimationGraph (NEVER pass contactBus so mixer.time*60 is never used!).
    const graphClipMap: Record<string, string> = {};
    for (const [slot, clipName] of Object.entries(clipBindings)) {
      if (clipName) graphClipMap[slot] = clipName;
    }
    const locomotionClips = new Set([clipBindings.move, clipBindings.run]);
    const hipsBone = rigState.bones.get("hips") ?? null;
    const preparedClips = stripLocomotionRootMotion
      ? boundClips.map((clip) => locomotionClips.has(clip.name) ? makeLocomotionInPlace(clip, mixerRoot, hipsBone) : clip)
      : boundClips;
    graph = preparedClips.length > 0
      ? createActorAnimationGraph(mixerRoot, preparedClips, {
          clipMap: graphClipMap,
          initialState: null,
          defaultFadeSec,
          slotFallbacks: false,
        })
      : null;

    const cloneIds = clonedNodeIds.get(activeVisualRoot);
    const explicitSockets = socketOpts?.explicitSockets;
    const mountedSockets = cloneIds && explicitSockets ? Object.fromEntries(Object.entries(explicitSockets).map(([name, node]) => {
      const id = node && cloneIds.get(node.uuid);
      const clone = id && activeVisualRoot.getObjectByProperty("uuid", id);
      return [name, clone || node];
    })) : explicitSockets;
    socketResolver = resolveActorSockets(targetRoot, {
      ...(socketOpts ?? {}),
      contract: socketOpts?.contract ?? contract ?? null,
      ...(mountedSockets ? { explicitSockets: mountedSockets } : {}),
    });
  };

  setupVisualBindings(
    presentationPivot,
    options.clips ?? [],
    options.contract,
    options.clipMap,
    options.socketOptions,
  );

  // Mutable controller state
  let disposed = false;
  let locomotionSpeed = 0;
  let guarding = false;
  let activeAction: ActiveActionState | null = null;
  let koHeld = false;
  let koActionId: string | null = null;
  let lastSimTick: number | null = null;
  let markerTick: number | null = null;
  let stepping = false;
  let resetting = false;
  let transitionPriority = 0;
  let lastHitStopped = false;
  let actionSequence = 0;
  let actionGeneration = 0;
  let firedMarkerCount = 0;
  let confirmedHitCount = 0;
  let proceduralClockSec = 0;
  let stridePhase = 0;
  let lastVisualState: CharacterStateName | null = null;
  let lastVisualSource: CharacterAnimationSource | null = null;
  let lastVisualActionGen = -1;

  const markerListeners = new Set<CharacterMarkerListener>();
  const confirmedHits = new Set<string>();
  const scratchWorldPos = new THREE.Vector3();

  const computeBaseLocomotionState = (): CharacterLocomotionState => {
    if (guarding) return "block";
    if (locomotionSpeed >= runSpeedThreshold) return "run";
    if (locomotionSpeed >= moveSpeedThreshold) return "move";
    return "idle";
  };

  const getActiveState = (): CharacterStateName => {
    if (koHeld) return "ko";
    if (activeAction) return activeAction.kind;
    return computeBaseLocomotionState();
  };

  const getActionPhase = (): CharacterActionPhase => {
    if (koHeld) return "ko-hold";
    if (!activeAction) return "none";
    const { startupTicks, activeTicks } = activeAction.timing;
    if (activeAction.elapsedTicks < startupTicks) return "startup";
    if (activeTicks > 0 && activeAction.elapsedTicks < startupTicks + activeTicks) return "active";
    return "recovery";
  };

  const emitMarker = (event: CharacterAnimationMarkerEvent): void => {
    firedMarkerCount += 1;
    const previous = markerTick;
    markerTick = event.simTick;
    try {
      for (const listener of Array.from(markerListeners)) {
        try {
          listener(event);
        } catch {
          // Listener errors must never corrupt deterministic state advancement.
        }
      }
    } finally {
      markerTick = previous;
    }
  };

  const currentSimTick = () => markerTick ?? lastSimTick ?? 0;

  const advanceActionTimeline = (tick: number): void => {
    while (activeAction && !disposed) {
      const act = activeAction;
      const baseTick = act.startTick + act.hitStopOffsetTicks;
      const item = act.markers[act.nextMarker];
      if (!item || baseTick + item.offset > tick) {
        act.elapsedTicks = Math.max(act.elapsedTicks, tick - baseTick);
        break;
      }
      act.nextMarker += 1;
      act.elapsedTicks = item.offset;
      if (item.type === "active_window_open") act.windowOpened = true;
      if (item.type === "active_window_close") act.windowClosed = true;
      if (item.type === "action_complete") {
        koHeld = act.kind === "ko";
        activeAction = null;
      }
      emitMarker({
        type: item.type,
        name: item.name,
        kind: act.kind,
        actionId: act.actionId,
        simTick: baseTick + item.offset,
        elapsedTicks: item.offset,
        ...(item.type === "action_complete" || item.type === "active_window_close" ? { reason: "natural" } : {}),
      });
    }
  };

  const restoreProceduralRigBones = (): void => {
    for (const [boneName, bone] of rigState.bones.entries()) {
      const restR = rigState.restRotations.get(boneName);
      const restP = rigState.restPositions.get(boneName);
      if (restR) bone.rotation.copy(restR);
      if (restP) bone.position.copy(restP);
    }
  };

  const resetPresentationPivot = (): void => {
    presentationPivot.position.set(0, 0, 0);
    presentationPivot.rotation.set(0, 0, 0);
    presentationPivot.scale.set(1, 1, 1);
  };

  const closeCurrentActionIfActive = (
    reason: "cancelled" | "interrupted" | "reset",
    simTick: number,
  ): void => {
    const prev = activeAction;
    if (!prev) return;
    activeAction = null;
    if (prev.windowOpened && !prev.windowClosed) {
      prev.windowClosed = true;
      emitMarker({
        type: "active_window_close",
        name: "active_window_close",
        kind: prev.kind,
        actionId: prev.actionId,
        simTick,
        elapsedTicks: prev.elapsedTicks,
        reason,
      });
    }
    if (reason === "cancelled") {
      emitMarker({
        type: "action_cancelled",
        name: "action_cancelled",
        kind: prev.kind,
        actionId: prev.actionId,
        simTick,
        elapsedTicks: prev.elapsedTicks,
        reason,
      });
    }
  };

  const applyProceduralRigPose = (
    state: CharacterStateName,
    dt: number,
    hitStopped: boolean,
  ): void => {
    if (!hitStopped) {
      proceduralClockSec += dt;
      if (state === "move" || state === "run") {
        const cycleRate = state === "run" ? 2.6 : 1.7;
        stridePhase += dt * cycleRate * Math.PI * 2;
      }
    }

    const setBoneRot = (name: HumanoidBoneName, dx: number, dy: number, dz: number): void => {
      const bone = rigState.bones.get(name);
      const rest = rigState.restRotations.get(name);
      if (!bone || !rest) return;
      bone.rotation.set(
        rest.x + clamp(dx, -2.2, 2.2),
        rest.y + clamp(dy, -2.2, 2.2),
        rest.z + clamp(dz, -2.2, 2.2),
      );
    };
    const setBonePosOffset = (name: HumanoidBoneName, dx: number, dy: number, dz: number): void => {
      const bone = rigState.bones.get(name);
      const rest = rigState.restPositions.get(name);
      if (!bone || !rest) return;
      bone.position.set(rest.x + dx, rest.y + dy, rest.z + dz);
    };

    restoreProceduralRigBones();

    const act = activeAction;
    const totalTicks = act
      ? Math.max(1, act.timing.startupTicks + act.timing.activeTicks + act.timing.recoveryTicks)
      : 1;
    const u = act ? clamp(act.elapsedTicks / totalTicks, 0, 1) : 0;

    if (state === "ko") {
      const fallU = koHeld ? 1 : clamp(u * 1.15, 0, 1);
      const eased = 1 - Math.pow(1 - fallU, 2);
      setBonePosOffset("hips", 0, -0.68 * eased, -0.25 * eased);
      setBoneRot("hips", -1.35 * eased, 0.12 * eased, 0.28 * eased);
      setBoneRot("spine", -0.22 * eased, 0, 0.1 * eased);
      setBoneRot("head", 0.3 * eased, -0.2 * eased, 0.15 * eased);
      setBoneRot("upperarm_l", -0.4 * eased, 0, 0.9 * eased);
      setBoneRot("upperarm_r", -0.35 * eased, 0, -0.85 * eased);
      setBoneRot("thigh_l", 0.25 * eased, 0, 0.15 * eased);
      setBoneRot("thigh_r", 0.18 * eased, 0, -0.18 * eased);
      return;
    }

    if (state === "hit") {
      const recoil = Math.sin(clamp(u, 0, 1) * Math.PI) * (1 - u * 0.35);
      const tremor = hitStopped ? Math.sin(proceduralClockSec * 85) * 0.04 : 0;
      setBoneRot("spine", -0.34 * recoil + tremor, 0.18 * recoil, -0.14 * recoil);
      setBoneRot("spine2", -0.26 * recoil, 0.15 * recoil, 0);
      setBoneRot("head", -0.38 * recoil, -0.16 * recoil, 0.12 * recoil);
      setBoneRot("upperarm_l", -0.25 * recoil, 0, 0.45 * recoil);
      setBoneRot("upperarm_r", -0.25 * recoil, 0, -0.45 * recoil);
      return;
    }

    if (state === "light" || state === "heavy" || state === "special") {
      const startup = Math.max(1, act?.timing.startupTicks ?? 4);
      const active = Math.max(1, act?.timing.activeTicks ?? 4);
      const recovery = Math.max(1, act?.timing.recoveryTicks ?? 8);
      const elapsed = act?.elapsedTicks ?? 0;

      let windup = 0;
      let strike = 0;
      if (elapsed < startup) {
        windup = clamp(elapsed / startup, 0, 1);
      } else if (elapsed < startup + active) {
        const aU = clamp((elapsed - startup) / active, 0, 1);
        windup = 1 - aU;
        strike = Math.sin(aU * Math.PI * 0.5);
      } else {
        const rU = clamp((elapsed - startup - active) / recovery, 0, 1);
        strike = 1 - rU;
      }

      const power = state === "special" ? 1.35 : state === "heavy" ? 1.15 : 0.85;
      const twist = (-0.52 * windup + 0.78 * strike) * power;
      const lean = (-0.12 * windup + 0.28 * strike) * power;
      setBonePosOffset("hips", 0, -0.06 * windup - 0.04 * strike, 0.08 * strike * power);
      setBoneRot("hips", lean * 0.3, twist * 0.4, 0);
      setBoneRot("spine", lean * 0.55, twist * 0.65, 0);
      setBoneRot("spine2", lean * 0.4, twist * 0.5, 0);
      setBoneRot("head", -lean * 0.35, -twist * 0.35, 0);
      setBoneRot(
        "upperarm_r",
        (-0.55 * windup + 1.35 * strike) * power,
        -0.45 * strike * power,
        -0.32 - 0.28 * windup,
      );
      setBoneRot("lowerarm_r", 0.55 * windup + 0.25 * strike, 0, 0);
      setBoneRot("upperarm_l", 0.28 + 0.35 * windup - 0.4 * strike, 0.2, 0.35);
      setBoneRot("lowerarm_l", 0.65, 0, 0);
      return;
    }

    if (state === "block") {
      const breath = Math.sin(proceduralClockSec * 3.0) * 0.025;
      setBonePosOffset("hips", 0, -0.07, -0.03);
      setBoneRot("spine", 0.14 + breath, 0.22, 0);
      setBoneRot("spine2", 0.1, 0.16, 0);
      setBoneRot("head", -0.1, -0.25, 0);
      setBoneRot("upperarm_l", 0.95, 0.55, 0.32);
      setBoneRot("lowerarm_l", 1.15, 0.2, 0);
      setBoneRot("upperarm_r", 0.88, -0.52, -0.32);
      setBoneRot("lowerarm_r", 1.05, -0.2, 0);
      setBoneRot("thigh_l", -0.26, 0.12, 0.08);
      setBoneRot("calf_l", 0.42, 0, 0);
      setBoneRot("thigh_r", -0.22, -0.12, -0.08);
      setBoneRot("calf_r", 0.36, 0, 0);
      return;
    }

    if (state === "move" || state === "run") {
      const isRun = state === "run";
      const s = Math.sin(stridePhase);
      const c = Math.cos(stridePhase);
      const amp = isRun ? 0.85 : 0.48;
      const lean = isRun ? 0.24 : 0.1;
      setBonePosOffset("hips", 0, Math.abs(c) * (isRun ? 0.055 : 0.028) - (isRun ? 0.04 : 0.01), 0);
      setBoneRot("hips", lean * 0.25, s * 0.12, 0);
      setBoneRot("spine", lean * 0.5, -s * 0.12, 0);
      setBoneRot("spine2", lean * 0.3, -s * 0.1, 0);
      setBoneRot("head", -lean * 0.4, 0, 0);
      setBoneRot("thigh_l", s * amp, 0, 0);
      setBoneRot("calf_l", Math.max(0, s) * amp * 0.85 + 0.1, 0, 0);
      setBoneRot("thigh_r", -s * amp, 0, 0);
      setBoneRot("calf_r", Math.max(0, -s) * amp * 0.85 + 0.1, 0, 0);
      setBoneRot("upperarm_l", -s * amp * 0.75 + 0.15, 0, 0.16);
      setBoneRot("lowerarm_l", 0.45 + Math.max(0, -s) * 0.35, 0, 0);
      setBoneRot("upperarm_r", s * amp * 0.75 + 0.15, 0, -0.16);
      setBoneRot("lowerarm_r", 0.45 + Math.max(0, s) * 0.35, 0, 0);
      return;
    }

    // idle breathing & ready guard posture
    const breath = Math.sin(proceduralClockSec * 2.8);
    setBonePosOffset("hips", 0, breath * 0.012, 0);
    setBoneRot("spine", 0.04 + breath * 0.025, 0, 0);
    setBoneRot("spine2", breath * 0.03, 0, 0);
    setBoneRot("head", -breath * 0.02, 0, 0);
    setBoneRot("upperarm_l", 0.22, 0.15, 0.24 + breath * 0.02);
    setBoneRot("lowerarm_l", 0.55, 0, 0);
    setBoneRot("upperarm_r", 0.22, -0.15, -0.24 - breath * 0.02);
    setBoneRot("lowerarm_r", 0.55, 0, 0);
  };

  const applyProceduralRootPose = (
    state: CharacterStateName,
    dt: number,
    hitStopped: boolean,
  ): void => {
    if (!hitStopped) {
      proceduralClockSec += dt;
      if (state === "move" || state === "run") {
        stridePhase += dt * (state === "run" ? 14 : 9);
      }
    }

    resetPresentationPivot();

    const act = activeAction;
    const totalTicks = act
      ? Math.max(1, act.timing.startupTicks + act.timing.activeTicks + act.timing.recoveryTicks)
      : 1;
    const u = act ? clamp(act.elapsedTicks / totalTicks, 0, 1) : 0;

    if (state === "ko") {
      const fallU = koHeld ? 1 : clamp(u * 1.15, 0, 1);
      const eased = 1 - Math.pow(1 - fallU, 2);
      presentationPivot.position.set(0, 0.08 * Math.sin(fallU * Math.PI) - 0.12 * eased, -0.32 * eased);
      presentationPivot.rotation.set(-Math.PI * 0.47 * eased, 0.12 * eased, 0.18 * eased);
      return;
    }

    if (state === "hit") {
      const recoil = Math.sin(u * Math.PI) * (1 - u * 0.3);
      const tremor = hitStopped ? Math.sin(proceduralClockSec * 90) * 0.025 : 0;
      presentationPivot.position.set(tremor, 0.03 * recoil, -0.22 * recoil);
      presentationPivot.rotation.set(-0.28 * recoil, 0.14 * recoil, -0.12 * recoil);
      return;
    }

    if (state === "light" || state === "heavy" || state === "special") {
      const startup = Math.max(1, act?.timing.startupTicks ?? 4);
      const active = Math.max(1, act?.timing.activeTicks ?? 4);
      const recovery = Math.max(1, act?.timing.recoveryTicks ?? 8);
      const elapsed = act?.elapsedTicks ?? 0;

      let windup = 0;
      let lunge = 0;
      if (elapsed < startup) {
        windup = clamp(elapsed / startup, 0, 1);
      } else if (elapsed < startup + active) {
        const aU = clamp((elapsed - startup) / active, 0, 1);
        windup = 1 - aU;
        lunge = Math.sin(aU * Math.PI * 0.5);
      } else {
        const rU = clamp((elapsed - startup - active) / recovery, 0, 1);
        lunge = 1 - rU;
      }

      const scale = state === "special" ? 1.45 : state === "heavy" ? 1.2 : 0.85;
      presentationPivot.position.set(
        0,
        (-0.04 * windup + 0.045 * lunge) * scale,
        (-0.14 * windup + 0.30 * lunge) * scale,
      );
      presentationPivot.rotation.set(
        (-0.14 * windup + 0.24 * lunge) * scale,
        (-0.28 * windup + 0.38 * lunge) * scale,
        0,
      );
      if (state === "special") {
        const pulse = 1 + 0.06 * lunge;
        presentationPivot.scale.set(pulse, 1 / Math.sqrt(pulse), pulse);
      }
      return;
    }

    if (state === "block") {
      const brace = Math.sin(proceduralClockSec * 3.0) * 0.01;
      presentationPivot.position.set(0, -0.075 + brace, -0.05);
      presentationPivot.rotation.set(0.08, 0.24, -0.06);
      presentationPivot.scale.set(1.03, 0.94, 1.03);
      return;
    }

    if (state === "move" || state === "run") {
      const isRun = state === "run";
      const bob = Math.abs(Math.sin(stridePhase)) * (isRun ? 0.075 : 0.04);
      const sway = Math.cos(stridePhase) * (isRun ? 0.095 : 0.055);
      const lean = isRun ? 0.16 : 0.07;
      presentationPivot.position.set(0, bob, 0);
      presentationPivot.rotation.set(lean, sway * 0.45, sway);
      return;
    }

    // idle natural breathing
    const breath = Math.sin(proceduralClockSec * 2.6);
    presentationPivot.position.set(0, Math.max(0, breath * 0.014), 0);
    presentationPivot.rotation.set(breath * 0.018, 0, 0);
    presentationPivot.scale.set(1 - breath * 0.01, 1 + breath * 0.022, 1 - breath * 0.01);
  };

  const syncVisualPresentation = (dt: number, hitStopped: boolean): void => {
    const state = getActiveState();
    const source = slotSources[state];
    const currentGen = koHeld ? actionGeneration : activeAction?.generation ?? -1;
    const stateChanged = state !== lastVisualState || currentGen !== lastVisualActionGen;
    const sourceChanged = source !== lastVisualSource;

    if (source === "clip" && graph) {
      if (sourceChanged && lastVisualSource === "procedural-rig") {
        restoreProceduralRigBones();
      }
      if (sourceChanged && lastVisualSource === "procedural-root") {
        resetPresentationPivot();
      }
      const isAction = !!activeAction || koHeld;
      if (stateChanged || sourceChanged) {
        if (isAction) {
          graph.playOneShot(state, {
            fadeIn: sourceChanged ? 0 : Math.min(defaultFadeSec, state === "hit" || state === "ko" ? 0.04 : 0.08),
            returnTo: null,
          });
        } else {
          graph.transitionTo(state, {
            fadeSec: sourceChanged ? 0 : defaultFadeSec,
            loop: true,
            interrupt: true,
          });
        }
      }
      if (isAction) {
        const action = graph.getAction(state);
        if (action) {
          const timing = activeAction?.timing;
          const elapsed = activeAction?.elapsedTicks ?? 0;
          const phase = timing ? elapsed / (timing.startupTicks + timing.activeTicks + timing.recoveryTicks) : 1;
          action.paused = true;
          action.time = action.getClip().duration * phase;
        }
      }
      graph.update(hitStopped ? 0 : dt);
    } else if (source === "procedural-rig") {
      if (sourceChanged && lastVisualSource === "clip" && graph) {
        graph.stopAll();
        restoreProceduralRigBones();
      }
      if (sourceChanged && lastVisualSource === "procedural-root") {
        resetPresentationPivot();
      }
      applyProceduralRigPose(state, dt, hitStopped);
    } else {
      if (sourceChanged && lastVisualSource === "clip" && graph) {
        graph.stopAll();
      }
      applyProceduralRootPose(state, dt, hitStopped);
    }

    lastVisualState = state;
    lastVisualSource = source;
    lastVisualActionGen = currentGen;
  };

  const getAnimationDiagnostics = (): CharacterAnimationDiagnostics => {
    const activeState = getActiveState();
    const activeSource = slotSources[activeState];
    const socketSources = {} as Record<StandardActorSocketName, SocketResolutionSource>;
    for (const s of STANDARD_ACTOR_SOCKETS) {
      socketSources[s] = socketResolver.getSocketInfo(s)?.source ?? "aabb-anchor";
    }
    const simplifiedMotion =
      activeSource !== "clip" ||
      CHARACTER_ANIMATION_SLOTS.some((slot) => slotSources[slot] !== "clip");

    return {
      actorId,
      activeState,
      activeSource,
      activeClipName: activeSource === "clip" ? (clipBindings[activeState] ?? null) : null,
      actionId: activeAction?.actionId ?? (koHeld ? koActionId : null),
      actionPhase: getActionPhase(),
      actionElapsedTicks: activeAction?.elapsedTicks ?? (koHeld ? moves.ko.recoveryTicks : 0),
      activeWindowOpen: Boolean(activeAction && activeAction.windowOpened && !activeAction.windowClosed),
      hitStopped: lastHitStopped,
      isKo: koHeld || activeAction?.kind === "ko",
      strictClipBinding,
      hasRiggedBones,
      mappedBoneCount: rigState.bones.size,
      clipCount: currentClipCount,
      simplifiedMotion,
      slotSources: Object.freeze({ ...slotSources }),
      clipBindings: Object.freeze({ ...clipBindings }),
      socketSources: Object.freeze(socketSources),
      firedMarkerCount,
      confirmedHitCount,
    };
  };

  const setLocomotion = (input: CharacterLocomotionInput): void => {
    if (disposed) return;
    locomotionSpeed = typeof input.speed === "number" && Number.isFinite(input.speed) && input.speed >= 0
      ? input.speed
      : 0;
    guarding = input.guarding === true;
  };

  const playAction = (input: CharacterPlayActionInput): boolean => {
    if (disposed || resetting || koHeld || activeAction?.kind === "ko") return false;
    const { kind } = input;
    if (!Object.hasOwn(moves, kind)) return false;
    const timing = moves[kind];
    const priority = kind === "ko" ? 3 : kind === "hit" ? 2 : 1;
    if (priority <= transitionPriority) return false;

    const currentTick = currentSimTick();
    const previous = activeAction;
    if (previous) {
      if (input.actionId?.trim() === previous.actionId) return false;
      const attack = priority === 1;
      if (attack && (previous.kind === "hit" || (!input.force &&
          (previous.timing.cancelFromTick === undefined || previous.elapsedTicks < previous.timing.cancelFromTick)))) {
        return false;
      }
      const generation = actionGeneration;
      const outerPriority = transitionPriority;
      transitionPriority = priority;
      try {
        closeCurrentActionIfActive(attack ? "cancelled" : "interrupted", currentTick);
      } finally {
        transitionPriority = outerPriority;
      }
      if (disposed || generation !== actionGeneration) return false;
    }

    actionSequence += 1;
    actionGeneration += 1;
    const actionId = input.actionId?.trim() || `${kind}:${actionSequence}`;

    const nextAction: ActiveActionState = {
      generation: actionGeneration,
      kind,
      actionId,
      timing,
      startTick: currentTick,
      hitStopOffsetTicks: 0,
      elapsedTicks: 0,
      windowOpened: false,
      windowClosed: false,
      markers: actionTimeline(timing),
      nextMarker: 0,
    };
    activeAction = nextAction;
    if (kind === "ko") koActionId = actionId;

    emitMarker({
      type: "action_start",
      name: "action_start",
      kind,
      actionId,
      simTick: currentTick,
      elapsedTicks: 0,
    });

    if (activeAction === nextAction) advanceActionTimeline(currentTick);
    return true;
  };

  const stepFixed = (input: CharacterStepFixedInput): CharacterAnimationDiagnostics => {
    if (disposed || stepping || resetting || !Number.isSafeInteger(input.tick) || input.tick < 0 ||
        (lastSimTick !== null && input.tick <= lastSimTick)) return getAnimationDiagnostics();

    const safeDt = typeof input.dt === "number" && Number.isFinite(input.dt) && input.dt >= 0
      ? Math.min(0.5, input.dt)
      : 1 / 60;
    const hitStopped = input.hitStopped === true;
    const tickDelta = input.tick - (lastSimTick ?? 0);
    lastSimTick = input.tick;
    lastHitStopped = hitStopped;

    stepping = true;
    try {
      if (hitStopped && activeAction) activeAction.hitStopOffsetTicks += tickDelta;
      if (!hitStopped) advanceActionTimeline(input.tick);
      if (!disposed && lastSimTick === input.tick) {
        syncVisualPresentation(safeDt, hitStopped);
        simulationRoot.updateWorldMatrix(true, true);
      }
      return getAnimationDiagnostics();
    } finally {
      stepping = false;
    }
  };

  const confirmHit = (input: CharacterConfirmHitInput): boolean => {
    if (disposed) return false;
    const actionId = input.actionId?.trim() || activeAction?.actionId || "";
    const targetId = input.targetId.trim();
    if (!actionId || !targetId) return false;

    const dedupeKey = JSON.stringify([actionId, targetId]);
    if (confirmedHits.has(dedupeKey)) return false;
    confirmedHits.add(dedupeKey);
    confirmedHitCount += 1;

    const simTick = typeof input.simTick === "number" && Number.isSafeInteger(input.simTick) && input.simTick >= 0
      ? input.simTick : currentSimTick();
    const kind = activeAction?.kind ?? "light";
    const elapsedTicks = activeAction?.elapsedTicks ?? 0;

    let position: Vec3Tuple = input.position ?? [0, 0, 0];
    if (!input.position) {
      const socketPos = socketResolver.getSocketWorldPosition(input.socket ?? "rightHand", scratchWorldPos);
      if (socketPos) {
        position = [socketPos.x, socketPos.y, socketPos.z];
      } else {
        simulationRoot.updateWorldMatrix(true, false);
        simulationRoot.getWorldPosition(scratchWorldPos);
        position = [scratchWorldPos.x, scratchWorldPos.y, scratchWorldPos.z];
      }
    }

    if (options.contactBus) {
      const event: ContactEvent = {
        kind: input.kind ?? "hazard_hit",
        tick: simTick,
        position,
        normal: input.normal ?? [0, 1, 0],
        velocity: input.velocity ?? [0, 0, 0],
        speed: input.speed ?? 0,
        surface: input.surface ?? "stone",
        intensity: input.intensity ?? 1,
        objectId: targetId,
        actionId,
        targetId,
        simTick,
        tag: input.tag ?? `${actionId}:${targetId}`,
      };
      options.contactBus.emit(event);
    }

    emitMarker({
      type: "hit_confirmed",
      name: "hit_confirmed",
      kind,
      actionId,
      simTick,
      elapsedTicks,
      targetId,
    });

    return true;
  };

  const onMarker = (listener: CharacterMarkerListener): (() => void) => {
    if (disposed) return () => {};
    markerListeners.add(listener);
    return () => {
      markerListeners.delete(listener);
    };
  };

  const attachToSocket = (
    socketName: ActorSocketName,
    object: THREE.Object3D,
    localGrip?: SocketGripTransform,
  ): SocketAttachmentHandle => {
    if (disposed) {
      throw new Error("Cannot attach to a disposed CharacterAnimationController");
    }
    const inner = socketResolver.attachToSocket(socketName, object, localGrip);
    let record: {
      socketName: ActorSocketName;
      object: THREE.Object3D;
      localGrip?: SocketGripTransform;
      inner: SocketAttachmentHandle;
    };
    const wrapped: SocketAttachmentHandle = {
      get socketName() {
        return record.inner.socketName;
      },
      get socket() {
        return record.inner.socket;
      },
      object,
      get attached() {
        return record.inner.attached;
      },
      detach() {
        trackedAttachments.delete(wrapped);
        record.inner.detach();
      },
    };
    record = {
      socketName,
      object,
      ...(localGrip ? { localGrip } : {}),
      inner,
    };
    trackedAttachments.set(wrapped, record);
    return wrapped;
  };

  const getSocket = (socketName: ActorSocketName): THREE.Object3D | null => {
    if (disposed) return null;
    return socketResolver.getSocket(socketName);
  };

  const rebindVisual = (
    nextVisualRoot: THREE.Object3D,
    rebindOpts: CharacterRebindVisualOptions = {},
  ): void => {
    if (disposed) return;
    const useClone = rebindOpts.cloneVisual ?? options.cloneVisual ?? false;
    const nextVisual = useClone ? cloneCharacterVisual(nextVisualRoot) : nextVisualRoot;
    if (isAncestorOf(nextVisual, presentationPivot) ||
        (nextVisual !== activeVisualRoot && controlledVisuals.has(nextVisual))) {
      throw new Error("The replacement visual must be independent of the simulation root and other controllers");
    }

    // Preserve currently attached weapons/objects before disposing old sockets.
    const preserved = Array.from(trackedAttachments.entries())
      .filter(([, entry]) => entry.inner.attached)
      .map(([wrapped, entry]) => ({ wrapped, entry }));

    graph?.dispose();
    graph = null;
    socketResolver.dispose();
    restoreProceduralRigBones();
    resetPresentationPivot();
    controlledVisuals.delete(activeVisualRoot);
    if (ownsVisualClone && nextVisual !== activeVisualRoot) releaseClonedSkeletons(activeVisualRoot);

    // Swap visual nodes inside presentationPivot cleanly without losing active combat tick/state.
    if (wrappedChildrenMode) {
      for (const child of wrappedChildrenList) {
        child.removeFromParent();
      }
      wrappedChildrenMode = false;
    } else {
      activeVisualRoot.removeFromParent();
    }

    if (nextVisual !== activeVisualRoot) originalVisualParent = nextVisual.parent;
    activeVisualRoot = nextVisual;
    ownsVisualClone = useClone;
    controlledVisuals.add(activeVisualRoot);
    presentationPivot.add(activeVisualRoot);
    trackedAttachments.clear();

    setupVisualBindings(
      presentationPivot,
      rebindOpts.clips ?? [],
      rebindOpts.contract === undefined ? options.contract : rebindOpts.contract,
      rebindOpts.clipMap ?? options.clipMap,
      rebindOpts.socketOptions ?? options.socketOptions,
    );

    // Re-attach preserved weapons onto the new visual's resolved sockets.
    for (const { wrapped, entry } of preserved) {
      if (socketResolver.getSocket(entry.socketName)) {
        entry.inner = socketResolver.attachToSocket(entry.socketName, entry.object, entry.localGrip);
        trackedAttachments.set(wrapped, entry);
      }
    }

    lastVisualState = null;
    lastVisualSource = null;
    lastVisualActionGen = -1;
    syncVisualPresentation(0, lastHitStopped);
    simulationRoot.updateWorldMatrix(true, true);
  };

  const reset = (): void => {
    if (disposed || resetting) return;
    resetting = true;
    actionGeneration += 1;
    try {
      closeCurrentActionIfActive("reset", currentSimTick());
    } finally {
      resetting = false;
    }
    if (disposed) return;
    koHeld = false;
    koActionId = null;
    locomotionSpeed = 0;
    guarding = false;
    lastSimTick = null;
    lastHitStopped = false;
    proceduralClockSec = 0;
    stridePhase = 0;
    confirmedHits.clear();
    lastVisualState = null;
    lastVisualSource = null;
    lastVisualActionGen = -1;

    graph?.stopAll();
    restoreProceduralRigBones();
    resetPresentationPivot();
    syncVisualPresentation(0, false);
    simulationRoot.updateWorldMatrix(true, true);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    activeAction = null;
    koHeld = false;
    markerListeners.clear();
    confirmedHits.clear();
    for (const handle of Array.from(trackedAttachments.keys())) {
      handle.detach();
    }
    trackedAttachments.clear();

    graph?.dispose();
    graph = null;
    socketResolver.dispose();
    restoreProceduralRigBones();
    resetPresentationPivot();

    controlledVisuals.delete(activeVisualRoot);
    if (ownsVisualClone) releaseClonedSkeletons(activeVisualRoot);
    if (!wrappedChildrenMode && activeVisualRoot.parent === presentationPivot) {
      if (originalVisualParent && !ownsVisualClone) originalVisualParent.add(activeVisualRoot);
      else activeVisualRoot.removeFromParent();
    }
    for (const child of wrappedChildrenList) {
      if (!child.parent || child.parent === presentationPivot) simulationRoot.add(child);
    }
    wrappedChildrenList = [];
    presentationPivot.removeFromParent();
  };

  // Initialize neutral presentation cleanly
  syncVisualPresentation(0, false);
  simulationRoot.updateWorldMatrix(true, true);

  return {
    get simulationRoot() {
      return simulationRoot;
    },
    presentationPivot,
    get visualRoot() {
      return activeVisualRoot;
    },
    setLocomotion,
    playAction,
    stepFixed,
    onMarker,
    confirmHit,
    attachToSocket,
    getSocket,
    getAnimationDiagnostics,
    rebindVisual,
    reset,
    dispose,
  };
}
