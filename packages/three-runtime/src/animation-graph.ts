import * as THREE from "three";
import type { ContactBus, ContactEvent, ContactEventKind, SurfaceMaterial, Vec3Tuple } from "./contact-bus.js";

/** Semantic locomotion/action slots auto-bound from authored GLB clip names. */
export type ActorAnimationSlot =
  | "idle"
  | "walk"
  | "run"
  | "jump"
  | "fall"
  | "attack"
  | "hit"
  | "die"
  | "interact";

export const ACTOR_ANIMATION_SLOTS: readonly ActorAnimationSlot[] = [
  "idle", "walk", "run", "jump", "fall", "attack", "hit", "die", "interact",
];

/** Any semantic slot, or the exact name of an authored clip. */
export type ActorAnimationState = ActorAnimationSlot | (string & {});

const LOOPING_SLOTS = new Set<string>(["idle", "walk", "run", "fall"]);

/** Ordered keyword vocabulary per slot. Earlier keywords score higher. */
const DEFAULT_SLOT_KEYWORDS: Readonly<Record<ActorAnimationSlot, readonly string[]>> = {
  idle: ["idle", "breathing", "breath", "stand", "standing", "rest", "wait"],
  walk: ["walk", "walking", "stroll", "move"],
  run: ["run", "running", "sprint", "jog", "dash"],
  jump: ["jump", "jumping", "hop", "leap"],
  fall: ["fall", "falling", "inair", "air", "airborne", "glide"],
  attack: ["attack", "punch", "kick", "slash", "swing", "strike", "shoot", "melee", "combo"],
  hit: ["hit", "hurt", "damage", "damaged", "impact", "react", "reaction", "flinch", "stagger"],
  die: ["die", "death", "dead", "dying", "ko", "defeat", "defeated"],
  interact: ["interact", "interaction", "pickup", "pick", "use", "open", "grab", "wave", "gesture", "talk"],
};

/** Tokens that carry no semantic meaning in exported clip names (Mixamo, Blender NLA, loop suffixes). */
const NEUTRAL_TOKENS = new Set([
  "loop", "looping", "cycle", "anim", "animation", "action", "armature", "mixamo", "com", "inplace", "in",
  "place", "root", "rootmotion", "default", "take", "layer", "baselayer", "base", "clip", "char", "character",
  "rig", "skeleton", "the", "a", "fwd", "forward",
]);

/** Tokens that indicate a directional or transitional variant; deprioritized versus the canonical clip. */
const VARIANT_TOKENS = new Set([
  "back", "backward", "backwards", "left", "right", "start", "end", "stop", "begin", "to", "from", "turn",
  "strafe", "crouch", "injured", "carry", "up", "down",
]);

function tokenizeClipName(name: string): string[] {
  const tail = name.includes("|") ? name.slice(name.lastIndexOf("|") + 1) : name;
  return tail
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z])(\d)/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Score how well a clip name matches a semantic slot (0 = no match). Exported for diagnostics/tests.
 * Handles Mixamo `mixamo.com|Run`, Blender `Armature|Walk_Loop`, CamelCase `RunFast`, and `Idle01`.
 */
export function scoreClipForSlot(
  clipName: string,
  slot: ActorAnimationSlot,
  keywords: readonly string[] = DEFAULT_SLOT_KEYWORDS[slot],
): number {
  const tokens = tokenizeClipName(clipName);
  if (tokens.length === 0) return 0;
  const joined = tokens.join("");
  let best = 0;
  keywords.forEach((keyword, index) => {
    const rankBonus = Math.max(0, 10 - index);
    for (const token of tokens) {
      if (token === keyword) best = Math.max(best, 100 + rankBonus);
      else if (token.startsWith(keyword) && keyword.length >= 3) best = Math.max(best, 70 + rankBonus);
    }
    if (best < 50 && keyword.length >= 4 && joined.includes(keyword)) best = Math.max(best, 45 + rankBonus);
  });
  if (best === 0) return 0;
  let penalty = 0;
  for (const token of tokens) {
    if (/^\d+$/.test(token) || NEUTRAL_TOKENS.has(token)) continue;
    if (keywords.includes(token)) continue;
    penalty += VARIANT_TOKENS.has(token) ? 18 : 6;
  }
  return Math.max(1, best - penalty);
}

export interface ActorAnimationEvent {
  /** Normalized clip time in [0, 1] at which the event fires once per playback. */
  readonly at: number;
  readonly name: string;
  readonly callback?: (event: ActorAnimationFiredEvent) => void;
  /** Optional canonical contact event emitted on `options.bus` (e.g. melee `hazard_hit`, footstep `land`). */
  readonly contact?: {
    readonly kind: ContactEventKind;
    readonly intensity?: number;
    readonly surface?: SurfaceMaterial;
    readonly position?: Vec3Tuple;
    readonly normal?: Vec3Tuple;
    readonly velocity?: Vec3Tuple;
    readonly speed?: number;
    readonly objectId?: string;
    readonly tag?: string;
  };
}

export interface ActorAnimationFiredEvent {
  readonly name: string;
  readonly state: string;
  readonly clipName: string;
  readonly at: number;
}

export interface ActorAnimationGraphOptions {
  /** Explicit slot/state -> clip name overrides (exact clip names), applied before fuzzy matching. */
  readonly clipMap?: Readonly<Partial<Record<string, string>>>;
  /** Extra keywords per slot, tried before the defaults. */
  readonly keywords?: Readonly<Partial<Record<ActorAnimationSlot, readonly string[]>>>;
  /** State entered immediately (default `idle` when bound, otherwise none). Pass null to stay in bind pose. */
  readonly initialState?: ActorAnimationState | null;
  /** Default crossfade duration for `transitionTo` (default 0.2s). */
  readonly defaultFadeSec?: number;
  /** Shared bus used by event `contact` payloads. */
  readonly bus?: ContactBus;
  /** Called for every fired clip event. */
  readonly onEvent?: (event: ActorAnimationFiredEvent) => void;
  /** Allow `run`<->`walk` and `fall`->`jump` substitution when a slot is missing (default true). */
  readonly slotFallbacks?: boolean;
}

export interface ActorTransitionOptions {
  readonly fadeSec?: number;
  readonly loop?: boolean;
  readonly timeScale?: number;
  /** Restart the clip even if already active. */
  readonly restart?: boolean;
  /** Interrupt an active one-shot instead of queueing this state as its return target. */
  readonly interrupt?: boolean;
}

export interface ActorOneShotOptions {
  readonly fadeIn?: number;
  readonly fadeOut?: number;
  readonly timeScale?: number;
  readonly events?: readonly ActorAnimationEvent[];
  readonly onComplete?: (state: string) => void;
  /** State to blend back into near the end. Defaults to the current base state; null holds the last frame (e.g. `die`). */
  readonly returnTo?: ActorAnimationState | null;
}

export interface ActorAnimationGraphTelemetry {
  readonly activeState: string | null;
  readonly activeClipName: string | null;
  readonly baseState: string | null;
  readonly clipCount: number;
  readonly boundSlotCount: number;
  readonly isOneShotActive: boolean;
  readonly normalizedTime: number;
  readonly firedEventCount: number;
}

export interface ActorAnimationGraph {
  readonly mixer: THREE.AnimationMixer;
  readonly root: THREE.Object3D;
  /** Resolved slot/state -> clip name bindings. */
  readonly bindings: Readonly<Record<string, string>>;
  has(state: ActorAnimationState): boolean;
  getClip(state: ActorAnimationState): THREE.AnimationClip | null;
  getAction(state: ActorAnimationState): THREE.AnimationAction | null;
  transitionTo(state: ActorAnimationState, options?: ActorTransitionOptions): boolean;
  playOneShot(state: ActorAnimationState, options?: ActorOneShotOptions): boolean;
  /** Cancel an active one-shot and blend back to the base state. */
  cancelOneShot(fadeSec?: number): void;
  setTimeScale(scale: number): void;
  /**
   * Advance the mixer. Call before any procedural IK/pose layer (e.g. `HumanoidPoseController` foot lock
   * or `solveTwoBoneIk`) so post-mixer corrections are layered on top of the sampled clip pose.
   */
  update(dt: number): ActorAnimationGraphTelemetry;
  getTelemetry(): ActorAnimationGraphTelemetry;
  stopAll(): void;
  dispose(): void;
}

interface OneShotState {
  readonly state: string;
  readonly action: THREE.AnimationAction;
  readonly clip: THREE.AnimationClip;
  readonly events: readonly ActorAnimationEvent[];
  readonly fired: Set<number>;
  readonly fadeOut: number;
  /** undefined = follow the (possibly re-queued) base state; null = hold the final frame. */
  readonly returnTo: string | null | undefined;
  readonly onComplete: ((state: string) => void) | undefined;
  lastNormalized: number;
  returning: boolean;
}

function isLoopingState(state: string): boolean {
  return LOOPING_SLOTS.has(state) || !ACTOR_ANIMATION_SLOTS.includes(state as ActorAnimationSlot);
}

function finitePositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Build a semantic animation graph around a single `THREE.AnimationMixer` for a loaded GLB actor.
 * Auto-binds idle/walk/run/jump/fall/attack/hit/die/interact from clip names, crossfades base locomotion,
 * plays one-shot actions with normalized-time events (optionally emitted on a `ContactBus`), and
 * blends back to the base state automatically.
 */
export function createActorAnimationGraph(
  root: THREE.Object3D,
  clips: readonly THREE.AnimationClip[],
  options: ActorAnimationGraphOptions = {},
): ActorAnimationGraph {
  const mixer = new THREE.AnimationMixer(root);
  const usableClips = clips.filter((clip): clip is THREE.AnimationClip =>
    Boolean(clip) && clip.tracks.length > 0 && Number.isFinite(clip.duration) && clip.duration > 0);
  const clipsByName = new Map<string, THREE.AnimationClip>();
  for (const clip of usableClips) if (!clipsByName.has(clip.name)) clipsByName.set(clip.name, clip);

  const bindings: Record<string, string> = {};
  const clipFor = new Map<string, THREE.AnimationClip>();

  for (const [state, clipName] of Object.entries(options.clipMap ?? {})) {
    const clip = clipName ? clipsByName.get(clipName) : undefined;
    if (clip) {
      clipFor.set(state, clip);
      bindings[state] = clip.name;
    }
  }
  for (const slot of ACTOR_ANIMATION_SLOTS) {
    if (clipFor.has(slot)) continue;
    const keywords = [...(options.keywords?.[slot] ?? []), ...DEFAULT_SLOT_KEYWORDS[slot]];
    let best: THREE.AnimationClip | null = null;
    let bestScore = 0;
    for (const clip of usableClips) {
      const score = scoreClipForSlot(clip.name, slot, keywords);
      if (score > bestScore || (score === bestScore && score > 0 && best && clip.name.length < best.name.length)) {
        best = clip;
        bestScore = score;
      }
    }
    if (best) {
      clipFor.set(slot, best);
      bindings[slot] = best.name;
    }
  }
  if (options.slotFallbacks !== false) {
    const substitute = (slot: string, from: string): void => {
      const clip = clipFor.get(from);
      if (!clipFor.has(slot) && clip) {
        clipFor.set(slot, clip);
        bindings[slot] = clip.name;
      }
    };
    substitute("run", "walk");
    substitute("walk", "run");
    substitute("fall", "jump");
    if (!clipFor.has("idle") && usableClips.length === 1) {
      clipFor.set("idle", usableClips[0]!);
      bindings.idle = usableClips[0]!.name;
    }
  }

  const boundSlotCount = ACTOR_ANIMATION_SLOTS.filter(slot => clipFor.has(slot)).length;
  const defaultFade = finitePositive(options.defaultFadeSec, 0.2);

  const resolveClip = (state: string): THREE.AnimationClip | null =>
    clipFor.get(state) ?? clipsByName.get(state) ?? null;

  let disposed = false;
  let baseState: string | null = null;
  let baseAction: THREE.AnimationAction | null = null;
  let baseLoop = true;
  let baseTimeScale = 1;
  let oneShot: OneShotState | null = null;
  let finishedShot: OneShotState | null = null;
  let heldState: string | null = null;
  let heldAction: THREE.AnimationAction | null = null;
  let firedEventCount = 0;
  const scratch = new THREE.Vector3();

  const actionFor = (clip: THREE.AnimationClip): THREE.AnimationAction => mixer.clipAction(clip);

  const startAction = (
    action: THREE.AnimationAction,
    loop: boolean,
    timeScale: number,
    fadeSec: number,
    restart: boolean,
  ): void => {
    action.stopFading();
    if (restart || !action.isRunning()) action.reset();
    action.enabled = true;
    action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
    action.clampWhenFinished = !loop;
    action.setEffectiveTimeScale(timeScale);
    action.setEffectiveWeight(1);
    if (fadeSec > 0) action.fadeIn(fadeSec);
    action.play();
  };

  const fadeOutAction = (action: THREE.AnimationAction | null, fadeSec: number): void => {
    if (!action) return;
    action.stopFading();
    // A clamped (paused) finished one-shot is still scheduled and can fade its held pose out smoothly.
    if (fadeSec > 0 && action.enabled && action.isScheduled()) action.fadeOut(fadeSec);
    else action.stop();
  };

  const emitEvent = (shot: OneShotState, index: number): void => {
    const event = shot.events[index]!;
    shot.fired.add(index);
    firedEventCount += 1;
    const fired: ActorAnimationFiredEvent = { name: event.name, state: shot.state, clipName: shot.clip.name, at: event.at };
    try { event.callback?.(fired); } catch { /* user callback errors must not break the mixer */ }
    try { options.onEvent?.(fired); } catch { /* ignore */ }
    if (event.contact && options.bus) {
      root.updateWorldMatrix(true, false);
      root.getWorldPosition(scratch);
      const contact: ContactEvent = {
        kind: event.contact.kind,
        tick: Math.round(mixer.time * 60),
        position: event.contact.position ?? [scratch.x, scratch.y, scratch.z],
        normal: event.contact.normal ?? [0, 1, 0],
        velocity: event.contact.velocity ?? [0, 0, 0],
        speed: event.contact.speed ?? 0,
        surface: event.contact.surface ?? "stone",
        intensity: event.contact.intensity ?? 1,
        ...(event.contact.objectId !== undefined ? { objectId: event.contact.objectId } : {}),
        tag: event.contact.tag ?? event.name,
      };
      options.bus.emit(contact);
    }
  };

  const fireCrossedEvents = (shot: OneShotState, from: number, to: number): void => {
    shot.events.forEach((event, index) => {
      if (shot.fired.has(index)) return;
      const at = Math.min(1, Math.max(0, event.at));
      if ((at > from || (from === 0 && at === 0)) && at <= to) emitEvent(shot, index);
    });
  };

  const finishOneShot = (shot: OneShotState): void => {
    if (oneShot !== shot) return;
    fireCrossedEvents(shot, shot.lastNormalized, 1);
    if (oneShot !== shot) return;
    oneShot = null;
    if (shot.returnTo === null) {
      heldState = shot.state;
      heldAction = shot.action;
    } else if (!shot.returning) {
      returnToBase(shot, shot.fadeOut);
    }
    try { shot.onComplete?.(shot.state); } catch { /* ignore */ }
  };

  const returnToBase = (shot: OneShotState, fadeSec: number): void => {
    shot.returning = true;
    const target = shot.returnTo ?? baseState;
    if (target) {
      const clip = resolveClip(target);
      if (clip) {
        const action = actionFor(clip);
        const loop = target === baseState ? baseLoop : isLoopingState(target);
        const timeScale = target === baseState ? baseTimeScale : 1;
        baseState = target;
        baseAction = action;
        baseLoop = loop;
        baseTimeScale = timeScale;
        const sameAction = action === shot.action;
        startAction(action, loop, timeScale, sameAction ? 0 : fadeSec, sameAction);
        if (sameAction) return;
      }
    }
    fadeOutAction(shot.action, fadeSec);
  };

  const onFinished = (event: { action: THREE.AnimationAction }): void => {
    if (oneShot && event.action === oneShot.action) finishedShot = oneShot;
  };
  mixer.addEventListener("finished", onFinished as never);

  const transitionTo = (state: ActorAnimationState, opts: ActorTransitionOptions = {}): boolean => {
    if (disposed) return false;
    const clip = resolveClip(state);
    if (!clip) return false;
    const loop = opts.loop ?? isLoopingState(state);
    const timeScale = typeof opts.timeScale === "number" && Number.isFinite(opts.timeScale) ? opts.timeScale : 1;
    const fade = finitePositive(opts.fadeSec, defaultFade);
    const action = actionFor(clip);

    if (oneShot && !opts.interrupt) {
      // Queue as the post-one-shot return target without interrupting the action.
      baseState = state;
      baseLoop = loop;
      baseTimeScale = timeScale;
      baseAction = action;
      return true;
    }
    if (oneShot && opts.interrupt) {
      const shot = oneShot;
      oneShot = null;
      if (shot.action !== action) fadeOutAction(shot.action, fade);
    }
    if (heldAction && heldAction !== action) {
      fadeOutAction(heldAction, fade);
    }
    heldAction = null;
    heldState = null;

    const sameAction = baseAction === action && action.isRunning() && action.getEffectiveWeight() > 0;
    baseState = state;
    baseLoop = loop;
    baseTimeScale = timeScale;
    if (sameAction && !opts.restart) {
      action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
      action.clampWhenFinished = !loop;
      action.setEffectiveTimeScale(timeScale);
      return true;
    }
    const previous = baseAction;
    baseAction = action;
    if (previous && previous !== action) fadeOutAction(previous, fade);
    startAction(action, loop, timeScale, previous && previous !== action ? fade : 0, Boolean(opts.restart));
    return true;
  };

  const playOneShot = (state: ActorAnimationState, opts: ActorOneShotOptions = {}): boolean => {
    if (disposed) return false;
    const clip = resolveClip(state);
    if (!clip) return false;
    const fadeIn = finitePositive(opts.fadeIn, 0.12);
    const fadeOut = finitePositive(opts.fadeOut, 0.18);
    const timeScale = typeof opts.timeScale === "number" && Number.isFinite(opts.timeScale) && opts.timeScale > 0
      ? opts.timeScale : 1;
    const action = actionFor(clip);

    const previousShot = oneShot;
    oneShot = null;
    if (previousShot && previousShot.action !== action) fadeOutAction(previousShot.action, fadeIn);
    if (heldAction && heldAction !== action) fadeOutAction(heldAction, fadeIn);
    heldAction = null;
    heldState = null;
    if (baseAction && baseAction !== action) fadeOutAction(baseAction, fadeIn);

    startAction(action, false, timeScale, fadeIn, true);
    const returnTo = opts.returnTo === undefined
      ? (state === "die" ? null : undefined)
      : opts.returnTo;
    oneShot = {
      state,
      action,
      clip,
      events: [...(opts.events ?? [])].sort((a, b) => a.at - b.at),
      fired: new Set(),
      fadeOut,
      returnTo,
      onComplete: opts.onComplete,
      lastNormalized: 0,
      returning: false,
    };
    return true;
  };

  const getTelemetry = (): ActorAnimationGraphTelemetry => {
    const activeState = oneShot?.state ?? heldState ?? baseState;
    const activeAction = oneShot?.action ?? heldAction ?? baseAction;
    const activeClip = activeAction?.getClip() ?? null;
    const normalizedTime = activeAction && activeClip && activeClip.duration > 0
      ? Math.min(1, Math.max(0, (activeAction.time % (activeClip.duration + 1e-9)) / activeClip.duration))
      : 0;
    return {
      activeState: activeState ?? null,
      activeClipName: activeClip?.name ?? null,
      baseState,
      clipCount: usableClips.length,
      boundSlotCount,
      isOneShotActive: oneShot !== null,
      normalizedTime: Number(normalizedTime.toFixed(4)),
      firedEventCount,
    };
  };

  const update = (dt: number): ActorAnimationGraphTelemetry => {
    if (disposed) return getTelemetry();
    const step = Math.min(0.5, Math.max(0, Number.isFinite(dt) ? dt : 0));
    mixer.update(step);
    const completed = finishedShot;
    finishedShot = null;
    if (completed) finishOneShot(completed);
    const shot = oneShot;
    if (shot) {
      const duration = shot.clip.duration;
      const normalized = Math.min(1, Math.max(0, shot.action.time / duration));
      fireCrossedEvents(shot, shot.lastNormalized, normalized);
      if (oneShot !== shot) return getTelemetry();
      shot.lastNormalized = normalized;
      const scale = Math.abs(shot.action.getEffectiveTimeScale()) || 1;
      const remainingSec = (duration - shot.action.time) / scale;
      const returnState = shot.returnTo ?? baseState;
      if (!shot.returning && shot.returnTo !== null && returnState &&
        resolveClip(returnState) !== shot.clip && remainingSec <= shot.fadeOut) {
        returnToBase(shot, Math.max(0.01, Math.min(shot.fadeOut, remainingSec)));
      }
      if (normalized >= 1 && oneShot === shot) finishOneShot(shot);
    }
    return getTelemetry();
  };

  const graph: ActorAnimationGraph = {
    mixer,
    root,
    bindings,
    has: state => resolveClip(state) !== null,
    getClip: state => resolveClip(state),
    getAction: state => {
      if (disposed) return null;
      const clip = resolveClip(state);
      return clip ? actionFor(clip) : null;
    },
    transitionTo,
    playOneShot,
    cancelOneShot(fadeSec?: number) {
      const shot = oneShot;
      if (!shot) return;
      oneShot = null;
      returnToBase({ ...shot, returnTo: shot.returnTo ?? baseState }, finitePositive(fadeSec, shot.fadeOut));
    },
    setTimeScale(scale: number) {
      if (Number.isFinite(scale) && scale >= 0) mixer.timeScale = scale;
    },
    update,
    getTelemetry,
    stopAll() {
      mixer.stopAllAction();
      oneShot = null;
      heldAction = null;
      heldState = null;
      baseAction = null;
      baseState = null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      mixer.removeEventListener("finished", onFinished as never);
      mixer.stopAllAction();
      for (const clip of usableClips) mixer.uncacheClip(clip);
      mixer.uncacheRoot(root);
      oneShot = null;
      finishedShot = null;
      heldAction = null;
      heldState = null;
      baseAction = null;
      baseState = null;
    },
  };

  const initial = options.initialState === undefined ? "idle" : options.initialState;
  if (initial) transitionTo(initial, { fadeSec: 0 });
  return graph;
}
