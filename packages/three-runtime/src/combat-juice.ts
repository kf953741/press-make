import * as THREE from "three";

/* -------------------------------------------------------------------------- */
/*  Shared helpers & deterministic PRNG                                       */
/* -------------------------------------------------------------------------- */

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export function detectReducedMotionPreference(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

interface LcgRng {
  next(): number;
  reset(seed: number): void;
}

function createFastRng(initialSeed: number): LcgRng {
  let state = (initialSeed >>> 0) || 0x6d2b79f5;
  return {
    next(): number {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    },
    reset(seed: number): void {
      state = (seed >>> 0) || 0x6d2b79f5;
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  Combat Feedback Tiers & Presets                                           */
/* -------------------------------------------------------------------------- */

export const COMBAT_FEEDBACK_TIERS = ["normal", "heavy", "ko"] as const;
export type CombatFeedbackTier = (typeof COMBAT_FEEDBACK_TIERS)[number];

export const COMBAT_AUDIO_CUE_IDS = [
  "swing",
  "hit",
  "heavy_skill",
  "kill_announce",
] as const;
export type CombatAudioCueId = (typeof COMBAT_AUDIO_CUE_IDS)[number];

export interface CombatFeedbackTierPreset {
  readonly tier: CombatFeedbackTier;
  readonly hitStopSec: number;
  readonly cameraTrauma: number;
  readonly flashDurationSec: number;
  readonly flashIntensity: number;
  readonly squashScale: readonly [number, number, number];
  readonly knockbackImpulse: number;
  readonly knockbackLift: number;
  readonly ringMaxRadius: number;
  readonly ringDurationSec: number;
  readonly secondaryRing: boolean;
  readonly sparkCount: number;
  readonly sparkSpeed: number;
  readonly sparkLifeSec: number;
  readonly sparkSize: number;
  readonly colorHex: number;
  readonly accentHex: number;
  readonly audioCue: CombatAudioCueId;
}

export const COMBAT_FEEDBACK_TIER_PRESETS: Readonly<Record<CombatFeedbackTier, CombatFeedbackTierPreset>> = Object.freeze({
  normal: Object.freeze({
    tier: "normal",
    hitStopSec: 0.034,
    cameraTrauma: 0.16,
    flashDurationSec: 0.085,
    flashIntensity: 0.9,
    squashScale: Object.freeze([1.18, 0.82, 1.18] as const),
    knockbackImpulse: 2.2,
    knockbackLift: 0.35,
    ringMaxRadius: 1.45,
    ringDurationSec: 0.22,
    secondaryRing: false,
    sparkCount: 8,
    sparkSpeed: 6.2,
    sparkLifeSec: 0.28,
    sparkSize: 0.85,
    colorHex: 0x38bdf8,
    accentHex: 0xfef08a,
    audioCue: "hit",
  }),
  heavy: Object.freeze({
    tier: "heavy",
    hitStopSec: 0.068,
    cameraTrauma: 0.38,
    flashDurationSec: 0.125,
    flashIntensity: 1.35,
    squashScale: Object.freeze([1.3, 0.72, 1.3] as const),
    knockbackImpulse: 4.6,
    knockbackLift: 0.95,
    ringMaxRadius: 2.65,
    ringDurationSec: 0.34,
    secondaryRing: true,
    sparkCount: 16,
    sparkSpeed: 9.2,
    sparkLifeSec: 0.38,
    sparkSize: 1.15,
    colorHex: 0xfbbf24,
    accentHex: 0xf97316,
    audioCue: "heavy_skill",
  }),
  ko: Object.freeze({
    tier: "ko",
    hitStopSec: 0.102,
    cameraTrauma: 0.56,
    flashDurationSec: 0.16,
    flashIntensity: 1.65,
    squashScale: Object.freeze([1.38, 0.64, 1.38] as const),
    knockbackImpulse: 6.8,
    knockbackLift: 1.65,
    ringMaxRadius: 3.9,
    ringDurationSec: 0.48,
    secondaryRing: true,
    sparkCount: 24,
    sparkSpeed: 12.2,
    sparkLifeSec: 0.52,
    sparkSize: 1.4,
    colorHex: 0xfde047,
    accentHex: 0x38bdf8,
    audioCue: "kill_announce",
  }),
});

/* -------------------------------------------------------------------------- */
/*  1. Fixed-Step Safe Hit-Stop Controller                                    */
/* -------------------------------------------------------------------------- */

export interface CombatHitStopOptions {
  /** Fixed simulation timestep in seconds (default 1/60). */
  readonly fixedDt?: number;
  /** Maximum permitted single hit-stop duration in seconds (default 0.14). */
  readonly maxDurationSec?: number;
  /** Multiplier applied when reduced motion is active (default 0 = disabled). */
  readonly reducedMotionScale?: number;
  /** Explicit reduced motion override; auto-detects prefers-reduced-motion if omitted. */
  readonly reducedMotion?: boolean;
  /** Max inputs buffered while frozen (default 12). */
  readonly maxBufferedInputs?: number;
}

export interface CombatHitStopStepResult<TInput = unknown> {
  readonly simDt: number;
  readonly vfxDt: number;
  readonly frozen: boolean;
  readonly remainingSec: number;
  readonly remainingFixedSteps: number;
  readonly justEnded: boolean;
  readonly replayedInputs: readonly TInput[];
}

export interface CombatHitStopState {
  readonly frozen: boolean;
  readonly remainingSec: number;
  readonly remainingFixedSteps: number;
  readonly reducedMotion: boolean;
  readonly bufferedCount: number;
  readonly triggerCount: number;
}

export interface CombatHitStopController<TInput = unknown> {
  trigger(durationSec: number, opts?: { readonly maxDurationSec?: number }): boolean;
  stepFixed(fixedDt?: number): CombatHitStopStepResult<TInput>;
  step(rawDt: number): CombatHitStopStepResult<TInput>;
  bufferInput(input: TInput): boolean;
  drainBufferedInputs(): TInput[];
  setReducedMotion(reduced: boolean): void;
  getState(): CombatHitStopState;
  reset(): void;
}

const EMPTY_INPUTS: readonly never[] = Object.freeze([]);

/**
 * Fixed-step safe hit-stop controller that preserves physics determinism and replay alignment:
 * - `stepFixed(fixedDt)` quantizes hit-stop into whole fixed steps so `simDt` is strictly `0` or exact `fixedDt`
 *   (never emits warped fractional dt into rigid-body/combat integration).
 * - Buffers combat inputs during freeze frames and replays them atomically upon resume.
 * - Automatically respects `prefers-reduced-motion`.
 */
export function createCombatHitStopController<TInput = unknown>(
  options: CombatHitStopOptions = {},
): CombatHitStopController<TInput> {
  const defaultFixedDt = clamp(finiteOr(options.fixedDt, 1 / 60), 1 / 240, 0.1);
  const defaultMaxSec = clamp(finiteOr(options.maxDurationSec, 0.14), 0.01, 0.5);
  const reducedMotionScale = clamp(finiteOr(options.reducedMotionScale, 0), 0, 1);
  const maxBuffered = Math.max(1, Math.floor(finiteOr(options.maxBufferedInputs, 12)));

  let reducedMotion = options.reducedMotion ?? detectReducedMotionPreference();
  let remainingFixedSteps = 0;
  let remainingSec = 0;
  let triggerCount = 0;
  const inputBuffer: TInput[] = [];

  // Pre-allocated mutable step result reused when no inputs are replayed (zero per-frame GC).
  const reusableStep = {
    simDt: 0,
    vfxDt: 0,
    frozen: false,
    remainingSec: 0,
    remainingFixedSteps: 0,
    justEnded: false,
    replayedInputs: EMPTY_INPUTS as readonly TInput[],
  };

  function drainBufferedInputs(): TInput[] {
    if (inputBuffer.length === 0) return [];
    const drained = inputBuffer.slice();
    inputBuffer.length = 0;
    return drained;
  }

  return {
    trigger(durationSec: number, opts?: { readonly maxDurationSec?: number }): boolean {
      const cap = clamp(finiteOr(opts?.maxDurationSec, defaultMaxSec), 0.01, 0.5);
      const raw = clamp(finiteOr(durationSec, 0), 0, cap);
      const effective = reducedMotion ? raw * reducedMotionScale : raw;
      if (effective < 0.004) return false;
      const steps = Math.max(1, Math.round(effective / defaultFixedDt));
      const quantizedSec = steps * defaultFixedDt;
      if (steps > remainingFixedSteps) {
        remainingFixedSteps = steps;
      }
      if (quantizedSec > remainingSec) {
        remainingSec = quantizedSec;
      }
      triggerCount += 1;
      return true;
    },

    stepFixed(stepDt = defaultFixedDt): CombatHitStopStepResult<TInput> {
      const dt = clamp(finiteOr(stepDt, defaultFixedDt), 1 / 240, 0.1);
      if (remainingFixedSteps > 0) {
        remainingFixedSteps -= 1;
        remainingSec = remainingFixedSteps * dt;
        const justEnded = remainingFixedSteps === 0;
        reusableStep.simDt = 0;
        reusableStep.vfxDt = dt;
        reusableStep.frozen = true;
        reusableStep.remainingSec = remainingSec;
        reusableStep.remainingFixedSteps = remainingFixedSteps;
        reusableStep.justEnded = justEnded;
        reusableStep.replayedInputs = justEnded && inputBuffer.length > 0 ? drainBufferedInputs() : EMPTY_INPUTS;
        return reusableStep;
      }

      reusableStep.simDt = dt;
      reusableStep.vfxDt = dt;
      reusableStep.frozen = false;
      reusableStep.remainingSec = 0;
      reusableStep.remainingFixedSteps = 0;
      reusableStep.justEnded = false;
      reusableStep.replayedInputs = inputBuffer.length > 0 ? drainBufferedInputs() : EMPTY_INPUTS;
      return reusableStep;
    },

    step(rawDt: number): CombatHitStopStepResult<TInput> {
      const dt = clamp(finiteOr(rawDt, 0), 0, 0.1);
      if (dt <= 0) {
        const frozen = remainingSec > 0 || remainingFixedSteps > 0;
        reusableStep.simDt = 0;
        reusableStep.vfxDt = 0;
        reusableStep.frozen = frozen;
        reusableStep.remainingSec = remainingSec;
        reusableStep.remainingFixedSteps = remainingFixedSteps;
        reusableStep.justEnded = false;
        reusableStep.replayedInputs = EMPTY_INPUTS;
        return reusableStep;
      }

      if (remainingSec > 0) {
        remainingSec = Math.max(0, remainingSec - dt);
        remainingFixedSteps = remainingSec > 1e-6 ? Math.max(1, Math.ceil(remainingSec / defaultFixedDt)) : 0;
        const justEnded = remainingSec <= 1e-6;
        if (justEnded) {
          remainingSec = 0;
          remainingFixedSteps = 0;
        }
        reusableStep.simDt = 0;
        reusableStep.vfxDt = dt;
        reusableStep.frozen = true;
        reusableStep.remainingSec = remainingSec;
        reusableStep.remainingFixedSteps = remainingFixedSteps;
        reusableStep.justEnded = justEnded;
        reusableStep.replayedInputs = justEnded && inputBuffer.length > 0 ? drainBufferedInputs() : EMPTY_INPUTS;
        return reusableStep;
      }

      reusableStep.simDt = dt;
      reusableStep.vfxDt = dt;
      reusableStep.frozen = false;
      reusableStep.remainingSec = 0;
      reusableStep.remainingFixedSteps = 0;
      reusableStep.justEnded = false;
      reusableStep.replayedInputs = inputBuffer.length > 0 ? drainBufferedInputs() : EMPTY_INPUTS;
      return reusableStep;
    },

    bufferInput(input: TInput): boolean {
      if (remainingSec <= 0 && remainingFixedSteps <= 0) return false;
      if (inputBuffer.length >= maxBuffered) {
        inputBuffer.shift();
      }
      inputBuffer.push(input);
      return true;
    },

    drainBufferedInputs,

    setReducedMotion(reduced: boolean): void {
      reducedMotion = Boolean(reduced);
      if (reducedMotion && reducedMotionScale === 0) {
        remainingSec = 0;
        remainingFixedSteps = 0;
      }
    },

    getState(): CombatHitStopState {
      return {
        frozen: remainingSec > 0 || remainingFixedSteps > 0,
        remainingSec,
        remainingFixedSteps,
        reducedMotion,
        bufferedCount: inputBuffer.length,
        triggerCount,
      };
    },

    reset(): void {
      remainingSec = 0;
      remainingFixedSteps = 0;
      inputBuffer.length = 0;
      triggerCount = 0;
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  2. Hit-Flash, Elastic Squash-Stretch & Directional Knockback Pool         */
/* -------------------------------------------------------------------------- */

type FlashableMaterial = THREE.Material & {
  emissive?: THREE.Color;
  emissiveIntensity?: number;
  color?: THREE.Color;
};

interface FlashMaterialEntry {
  material: FlashableMaterial;
  hasEmissive: boolean;
  baseEmissiveR: number;
  baseEmissiveG: number;
  baseEmissiveB: number;
  baseEmissiveIntensity: number;
  baseColorR: number;
  baseColorG: number;
  baseColorB: number;
}

interface FlashMeshMaterials {
  mesh: THREE.Mesh;
  original: THREE.Material | THREE.Material[];
  installed: THREE.Material | THREE.Material[];
}

interface ActorFeedbackSlot {
  inUse: boolean;
  active: boolean;
  actor: THREE.Object3D | null;
  baseScaleX: number;
  baseScaleY: number;
  baseScaleZ: number;
  scaleX: number;
  scaleY: number;
  scaleZ: number;
  velX: number;
  velY: number;
  velZ: number;
  flashRemainingSec: number;
  flashDurationSec: number;
  flashIntensity: number;
  flashColorR: number;
  flashColorG: number;
  flashColorB: number;
  flashingMaterials: boolean;
  materials: FlashMaterialEntry[];
  flashMeshes: FlashMeshMaterials[];
  knockX: number;
  knockY: number;
  knockZ: number;
  knockVx: number;
  knockVy: number;
  knockVz: number;
}

export interface CombatActorFeedbackOptions {
  readonly maxActors?: number;
  readonly stiffness?: number;
  readonly damping?: number;
  readonly knockbackReturnStiffness?: number;
  readonly knockbackDamping?: number;
  readonly reducedMotion?: boolean;
}

export interface ActorHitTriggerOptions {
  readonly tier?: CombatFeedbackTier;
  readonly flashDurationSec?: number;
  readonly flashColor?: number;
  readonly flashIntensity?: number;
  readonly squashScale?: readonly [number, number, number];
  readonly direction?: readonly [number, number, number];
  readonly knockbackImpulse?: number;
  readonly knockbackLift?: number;
}

export interface CombatActorFeedbackController {
  registerActor(actor: THREE.Object3D): void;
  triggerHit(actor: THREE.Object3D, opts?: ActorHitTriggerOptions): boolean;
  getKnockbackOffset(actor: THREE.Object3D, out?: THREE.Vector3): THREE.Vector3;
  update(dt: number): number;
  setReducedMotion(reduced: boolean): void;
  activeCount(): number;
  restoreActor(actor: THREE.Object3D): void;
  reset(): void;
  dispose(): void;
}

function isFlashableMaterial(mat: THREE.Material | null | undefined): mat is FlashableMaterial {
  if (!mat) return false;
  return (
    mat instanceof THREE.MeshStandardMaterial ||
    mat instanceof THREE.MeshPhysicalMaterial ||
    mat instanceof THREE.MeshLambertMaterial ||
    mat instanceof THREE.MeshPhongMaterial ||
    mat instanceof THREE.MeshToonMaterial ||
    mat instanceof THREE.MeshBasicMaterial
  );
}

const SPRING_SUBSTEP = 1 / 120;
const SETTLE_EPS = 0.0015;

/**
 * Pooled per-actor hit-flash (emissive white-out), elastic 3D squash-stretch spring,
 * and damped directional knockback impulse controller with zero steady-state allocations.
 */
export function createCombatActorFeedbackController(
  options: CombatActorFeedbackOptions = {},
): CombatActorFeedbackController {
  const maxActors = clamp(Math.floor(finiteOr(options.maxActors, 64)), 4, 256);
  const stiffness = clamp(finiteOr(options.stiffness, 360), 40, 2000);
  const damping = clamp(finiteOr(options.damping, 20), 2, 120);
  const knockReturn = clamp(finiteOr(options.knockbackReturnStiffness, 90), 10, 600);
  const knockDamp = clamp(finiteOr(options.knockbackDamping, 14), 2, 80);
  let reducedMotion = options.reducedMotion ?? detectReducedMotionPreference();

  const slots: ActorFeedbackSlot[] = Array.from({ length: maxActors }, () => ({
    inUse: false,
    active: false,
    actor: null,
    baseScaleX: 1,
    baseScaleY: 1,
    baseScaleZ: 1,
    scaleX: 1,
    scaleY: 1,
    scaleZ: 1,
    velX: 0,
    velY: 0,
    velZ: 0,
    flashRemainingSec: 0,
    flashDurationSec: 0,
    flashIntensity: 1,
    flashColorR: 1,
    flashColorG: 1,
    flashColorB: 1,
    flashingMaterials: false,
    materials: [],
    flashMeshes: [],
    knockX: 0,
    knockY: 0,
    knockZ: 0,
    knockVx: 0,
    knockVy: 0,
    knockVz: 0,
  }));

  const actorToSlot = new Map<THREE.Object3D, ActorFeedbackSlot>();
  const scratchColor = new THREE.Color();
  const scratchOffset = new THREE.Vector3();
  let disposed = false;
  let recycleCursor = 0;

  function captureMaterials(slot: ActorFeedbackSlot, actor: THREE.Object3D): void {
    slot.materials.length = 0;
    const clones = new Map<FlashableMaterial, FlashableMaterial>();
    actor.traverse((node) => {
      const role = node.userData?.pressmakeRole;
      if (role === "contact-shadow" || role === "vfx" || role === "sky") return;
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh || !mesh.material) return;
      const original = mesh.material;
      const copyForFlash = (mat: THREE.Material): THREE.Material => {
        if (!isFlashableMaterial(mat)) return mat;
        const existing = clones.get(mat);
        if (existing) return existing;
        const material = mat.clone();
        material.onBeforeCompile = mat.onBeforeCompile;
        material.customProgramCacheKey = mat.customProgramCacheKey;
        clones.set(mat, material);
        const hasEmissive = mat.emissive instanceof THREE.Color;
        slot.materials.push({
          material,
          hasEmissive,
          baseEmissiveR: hasEmissive ? mat.emissive!.r : 0,
          baseEmissiveG: hasEmissive ? mat.emissive!.g : 0,
          baseEmissiveB: hasEmissive ? mat.emissive!.b : 0,
          baseEmissiveIntensity: typeof mat.emissiveIntensity === "number" ? mat.emissiveIntensity : 1,
          baseColorR: mat.color instanceof THREE.Color ? mat.color.r : 1,
          baseColorG: mat.color instanceof THREE.Color ? mat.color.g : 1,
          baseColorB: mat.color instanceof THREE.Color ? mat.color.b : 1,
        });
        return material;
      };
      const installed = Array.isArray(original)
        ? original.some(isFlashableMaterial) ? original.map(copyForFlash) : original
        : copyForFlash(original);
      if (installed !== original) {
        slot.flashMeshes.push({ mesh, original, installed });
        mesh.material = installed;
      }
    });
  }

  function restoreSlotMaterials(slot: ActorFeedbackSlot): void {
    if (!slot.flashingMaterials) return;
    slot.flashingMaterials = false;
    for (const { mesh, original, installed } of slot.flashMeshes) {
      if (mesh.material === installed) mesh.material = original;
    }
    for (const { material } of slot.materials) material.dispose();
    slot.flashMeshes.length = 0;
    slot.materials.length = 0;
  }

  function applySlotFlash(slot: ActorFeedbackSlot, alpha: number): void {
    const a = clamp(alpha, 0, 1);
    for (let i = 0; i < slot.materials.length; i++) {
      const entry = slot.materials[i]!;
      if (entry.hasEmissive && entry.material.emissive) {
        entry.material.emissive.setRGB(
          entry.baseEmissiveR + (slot.flashColorR - entry.baseEmissiveR) * a,
          entry.baseEmissiveG + (slot.flashColorG - entry.baseEmissiveG) * a,
          entry.baseEmissiveB + (slot.flashColorB - entry.baseEmissiveB) * a,
        );
        if (typeof entry.material.emissiveIntensity === "number") {
          const targetIntensity = Math.max(entry.baseEmissiveIntensity, slot.flashIntensity);
          entry.material.emissiveIntensity =
            entry.baseEmissiveIntensity + (targetIntensity - entry.baseEmissiveIntensity) * a;
        }
      } else if (entry.material.color) {
        entry.material.color.setRGB(
          entry.baseColorR + (slot.flashColorR - entry.baseColorR) * a,
          entry.baseColorG + (slot.flashColorG - entry.baseColorG) * a,
          entry.baseColorB + (slot.flashColorB - entry.baseColorB) * a,
        );
      }
    }
  }

  function resetSlotVisuals(slot: ActorFeedbackSlot): void {
    restoreSlotMaterials(slot);
    if (slot.actor && slot.active && !reducedMotion) {
      slot.actor.scale.set(slot.baseScaleX, slot.baseScaleY, slot.baseScaleZ);
    }
    slot.scaleX = 1;
    slot.scaleY = 1;
    slot.scaleZ = 1;
    slot.velX = 0;
    slot.velY = 0;
    slot.velZ = 0;
    slot.flashRemainingSec = 0;
    slot.flashDurationSec = 0;
    slot.knockX = 0;
    slot.knockY = 0;
    slot.knockZ = 0;
    slot.knockVx = 0;
    slot.knockVy = 0;
    slot.knockVz = 0;
    slot.active = false;
  }

  function acquireSlot(actor: THREE.Object3D): ActorFeedbackSlot {
    const existing = actorToSlot.get(actor);
    if (existing) return existing;

    let slot: ActorFeedbackSlot | null = null;
    for (let i = 0; i < slots.length; i++) {
      const cand = slots[i]!;
      if (!cand.inUse) {
        slot = cand;
        break;
      }
    }
    if (!slot) {
      // Recycle an idle slot first, otherwise round-robin
      for (let i = 0; i < slots.length; i++) {
        const idx = (recycleCursor + i) % slots.length;
        const cand = slots[idx]!;
        if (!cand.active) {
          slot = cand;
          recycleCursor = (idx + 1) % slots.length;
          break;
        }
      }
      if (!slot) {
        slot = slots[recycleCursor]!;
        recycleCursor = (recycleCursor + 1) % slots.length;
      }
      resetSlotVisuals(slot);
      if (slot.actor) actorToSlot.delete(slot.actor);
    }

    slot.inUse = true;
    slot.active = false;
    slot.actor = actor;
    slot.baseScaleX = actor.scale.x;
    slot.baseScaleY = actor.scale.y;
    slot.baseScaleZ = actor.scale.z;
    slot.scaleX = 1;
    slot.scaleY = 1;
    slot.scaleZ = 1;
    slot.velX = 0;
    slot.velY = 0;
    slot.velZ = 0;
    slot.knockX = 0;
    slot.knockY = 0;
    slot.knockZ = 0;
    slot.knockVx = 0;
    slot.knockVy = 0;
    slot.knockVz = 0;
    slot.flashRemainingSec = 0;
    slot.flashDurationSec = 0;
    slot.flashingMaterials = false;
    slot.materials.length = 0;
    actorToSlot.set(actor, slot);
    return slot;
  }

  return {
    registerActor(actor: THREE.Object3D): void {
      if (!disposed) acquireSlot(actor);
    },

    triggerHit(actor: THREE.Object3D, opts: ActorHitTriggerOptions = {}): boolean {
      if (disposed) return false;
      const slot = acquireSlot(actor);
      if (!slot.active) {
        slot.baseScaleX = actor.scale.x;
        slot.baseScaleY = actor.scale.y;
        slot.baseScaleZ = actor.scale.z;
      }
      const preset = COMBAT_FEEDBACK_TIER_PRESETS[opts.tier ?? "normal"];
      const flashDur = clamp(finiteOr(opts.flashDurationSec, preset.flashDurationSec), 0, 0.5);
      const flashColorHex = opts.flashColor ?? 0xffffff;
      scratchColor.setHex(flashColorHex);
      slot.flashColorR = scratchColor.r;
      slot.flashColorG = scratchColor.g;
      slot.flashColorB = scratchColor.b;
      slot.flashIntensity = clamp(finiteOr(opts.flashIntensity, preset.flashIntensity), 0.2, 3.0);

      if (flashDur > 0.002) {
        if (!slot.flashingMaterials) {
          captureMaterials(slot, actor);
          slot.flashingMaterials = true;
        }
        slot.flashDurationSec = Math.max(slot.flashDurationSec, flashDur);
        slot.flashRemainingSec = Math.max(slot.flashRemainingSec, flashDur);
        applySlotFlash(slot, reducedMotion ? 0.65 : 1);
      }

      if (!reducedMotion) {
        const sq = opts.squashScale ?? preset.squashScale;
        slot.scaleX = clamp(finiteOr(sq[0], 1), 0.45, 1.85);
        slot.scaleY = clamp(finiteOr(sq[1], 1), 0.45, 1.85);
        slot.scaleZ = clamp(finiteOr(sq[2], 1), 0.45, 1.85);
        actor.scale.set(
          slot.baseScaleX * slot.scaleX,
          slot.baseScaleY * slot.scaleY,
          slot.baseScaleZ * slot.scaleZ,
        );

        const dir = opts.direction;
        const impulse = clamp(finiteOr(opts.knockbackImpulse, preset.knockbackImpulse), 0, 20);
        const lift = clamp(finiteOr(opts.knockbackLift, preset.knockbackLift), 0, 8);
        if (dir && impulse > 0) {
          const dx = finiteOr(dir[0], 0);
          const dy = finiteOr(dir[1], 0);
          const dz = finiteOr(dir[2], 0);
          const len = Math.hypot(dx, dy, dz);
          if (len > 1e-4) {
            slot.knockVx += (dx / len) * impulse;
            slot.knockVy += (dy / len) * impulse + lift;
            slot.knockVz += (dz / len) * impulse;
          }
        }
      }

      slot.active = true;
      return true;
    },

    getKnockbackOffset(actor: THREE.Object3D, out = scratchOffset): THREE.Vector3 {
      const slot = actorToSlot.get(actor);
      if (!slot || !slot.active || reducedMotion) {
        return out.set(0, 0, 0);
      }
      return out.set(slot.knockX, slot.knockY, slot.knockZ);
    },

    update(rawDt: number): number {
      const dt = clamp(finiteOr(rawDt, 0), 0, 0.1);
      let activeTotal = 0;

      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i]!;
        if (!slot.inUse || !slot.active || !slot.actor) continue;

        let stillActive = false;

        // 1. Hit-flash decay
        if (slot.flashRemainingSec > 0) {
          slot.flashRemainingSec = Math.max(0, slot.flashRemainingSec - dt);
          if (slot.flashRemainingSec <= 1e-5) {
            slot.flashRemainingSec = 0;
            slot.flashDurationSec = 0;
            restoreSlotMaterials(slot);
          } else {
            const alpha = (slot.flashRemainingSec / Math.max(0.001, slot.flashDurationSec)) * (reducedMotion ? 0.65 : 1);
            applySlotFlash(slot, alpha);
            stillActive = true;
          }
        }

        // 2. Elastic squash-stretch spring & knockback recoil (substepped for stability)
        if (!reducedMotion && dt > 0) {
          let rem = dt;
          while (rem > 0) {
            const h = rem > SPRING_SUBSTEP ? SPRING_SUBSTEP : rem;
            rem -= h;

            const ax = (1 - slot.scaleX) * stiffness - slot.velX * damping;
            const ay = (1 - slot.scaleY) * stiffness - slot.velY * damping;
            const az = (1 - slot.scaleZ) * stiffness - slot.velZ * damping;
            slot.velX += ax * h;
            slot.velY += ay * h;
            slot.velZ += az * h;
            slot.scaleX = clamp(slot.scaleX + slot.velX * h, 0.45, 1.85);
            slot.scaleY = clamp(slot.scaleY + slot.velY * h, 0.45, 1.85);
            slot.scaleZ = clamp(slot.scaleZ + slot.velZ * h, 0.45, 1.85);

            const kax = -slot.knockX * knockReturn - slot.knockVx * knockDamp;
            const kay = -slot.knockY * knockReturn - slot.knockVy * knockDamp;
            const kaz = -slot.knockZ * knockReturn - slot.knockVz * knockDamp;
            slot.knockVx += kax * h;
            slot.knockVy += kay * h;
            slot.knockVz += kaz * h;
            slot.knockX = clamp(slot.knockX + slot.knockVx * h, -2.5, 2.5);
            slot.knockY = clamp(slot.knockY + slot.knockVy * h, 0, 2.2);
            slot.knockZ = clamp(slot.knockZ + slot.knockVz * h, -2.5, 2.5);
          }

          const scaleSettled =
            Math.abs(slot.scaleX - 1) < SETTLE_EPS &&
            Math.abs(slot.scaleY - 1) < SETTLE_EPS &&
            Math.abs(slot.scaleZ - 1) < SETTLE_EPS &&
            Math.abs(slot.velX) < SETTLE_EPS &&
            Math.abs(slot.velY) < SETTLE_EPS &&
            Math.abs(slot.velZ) < SETTLE_EPS;
          if (scaleSettled) {
            slot.scaleX = 1;
            slot.scaleY = 1;
            slot.scaleZ = 1;
            slot.velX = 0;
            slot.velY = 0;
            slot.velZ = 0;
          } else {
            stillActive = true;
          }
          slot.actor.scale.set(
            slot.baseScaleX * slot.scaleX,
            slot.baseScaleY * slot.scaleY,
            slot.baseScaleZ * slot.scaleZ,
          );

          const knockSettled =
            Math.abs(slot.knockX) < SETTLE_EPS &&
            Math.abs(slot.knockY) < SETTLE_EPS &&
            Math.abs(slot.knockZ) < SETTLE_EPS &&
            Math.abs(slot.knockVx) < SETTLE_EPS &&
            Math.abs(slot.knockVy) < SETTLE_EPS &&
            Math.abs(slot.knockVz) < SETTLE_EPS;
          if (knockSettled) {
            slot.knockX = 0;
            slot.knockY = 0;
            slot.knockZ = 0;
            slot.knockVx = 0;
            slot.knockVy = 0;
            slot.knockVz = 0;
          } else {
            stillActive = true;
          }
        } else if (reducedMotion) {
          slot.scaleX = 1;
          slot.scaleY = 1;
          slot.scaleZ = 1;
          slot.velX = slot.velY = slot.velZ = 0;
          slot.knockX = slot.knockY = slot.knockZ = 0;
          slot.knockVx = slot.knockVy = slot.knockVz = 0;
          slot.actor.scale.set(slot.baseScaleX, slot.baseScaleY, slot.baseScaleZ);
        } else if (slot.flashRemainingSec > 0) {
          stillActive = true;
        }

        slot.active = stillActive;
        if (stillActive) activeTotal += 1;
      }

      return activeTotal;
    },

    setReducedMotion(reduced: boolean): void {
      if (reducedMotion === reduced) return;
      reducedMotion = Boolean(reduced);
      if (reducedMotion) {
        for (let i = 0; i < slots.length; i++) {
          const slot = slots[i]!;
          if (!slot.active || !slot.actor) continue;
          slot.scaleX = slot.scaleY = slot.scaleZ = 1;
          slot.velX = slot.velY = slot.velZ = 0;
          slot.knockX = slot.knockY = slot.knockZ = 0;
          slot.knockVx = slot.knockVy = slot.knockVz = 0;
          slot.actor.scale.set(slot.baseScaleX, slot.baseScaleY, slot.baseScaleZ);
          if (slot.flashingMaterials) applySlotFlash(slot, 0.65 * slot.flashRemainingSec / slot.flashDurationSec);
        }
      }
    },

    activeCount(): number {
      let c = 0;
      for (let i = 0; i < slots.length; i++) {
        if (slots[i]!.active) c += 1;
      }
      return c;
    },

    restoreActor(actor: THREE.Object3D): void {
      const slot = actorToSlot.get(actor);
      if (!slot) return;
      resetSlotVisuals(slot);
      slot.inUse = false;
      slot.actor = null;
      slot.materials.length = 0;
      actorToSlot.delete(actor);
    },

    reset(): void {
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i]!;
        if (slot.inUse) {
          resetSlotVisuals(slot);
        }
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i]!;
        if (slot.inUse) {
          resetSlotVisuals(slot);
          slot.inUse = false;
          slot.actor = null;
          slot.materials.length = 0;
        }
      }
      actorToSlot.clear();
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  3. Ground Impact Shockwave Ring, Spark Pool & Floating Feedback Queue     */
/* -------------------------------------------------------------------------- */

interface RingSlot {
  active: boolean;
  ageSec: number;
  durationSec: number;
  x: number;
  y: number;
  z: number;
  startRadius: number;
  maxRadius: number;
  color: THREE.Color;
  peakAlpha: number;
}

interface SparkSlot {
  active: boolean;
  ageSec: number;
  lifeSec: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  size: number;
  gravity: number;
  color: THREE.Color;
}

export interface CombatFloatingFeedbackItem {
  readonly id: number;
  readonly text: string;
  readonly tier: CombatFeedbackTier;
  readonly position: readonly [number, number, number];
  readonly colorHex: number;
  readonly critical: boolean;
  readonly ageSec: number;
  readonly durationSec: number;
  readonly riseY: number;
  readonly progress: number;
}

interface FloatingFeedbackSlot {
  active: boolean;
  id: number;
  text: string;
  tier: CombatFeedbackTier;
  pos: [number, number, number];
  colorHex: number;
  critical: boolean;
  ageSec: number;
  durationSec: number;
  riseSpeed: number;
  riseY: number;
}

export interface CombatImpactVfxOptions {
  readonly maxRings?: number;
  readonly maxSparks?: number;
  readonly maxFloating?: number;
  readonly seed?: number;
  readonly reducedMotion?: boolean;
  readonly groundY?: number;
  readonly onFloatingFeedback?: (item: CombatFloatingFeedbackItem) => void;
}

export interface EmitImpactVfxOptions {
  readonly tier?: CombatFeedbackTier;
  readonly position: readonly [number, number, number];
  readonly direction?: readonly [number, number, number];
  readonly colorHex?: number;
  readonly accentHex?: number;
  readonly intensity?: number;
  readonly groundY?: number;
  readonly damageText?: string;
  readonly label?: string;
  readonly critical?: boolean;
}

export interface CombatImpactVfxStats {
  readonly activeRings: number;
  readonly activeSparks: number;
  readonly activeFloating: number;
  readonly totalRingsSpawned: number;
  readonly totalSparksSpawned: number;
  readonly totalFloatingSpawned: number;
  readonly ringCapacity: number;
  readonly sparkCapacity: number;
}

export interface CombatImpactVfxPool {
  readonly ringMesh: THREE.InstancedMesh | null;
  readonly sparkMesh: THREE.InstancedMesh | null;
  emitImpact(opts: EmitImpactVfxOptions): void;
  emitFloatingFeedback(opts: {
    readonly text: string;
    readonly position: readonly [number, number, number];
    readonly tier?: CombatFeedbackTier;
    readonly colorHex?: number;
    readonly critical?: boolean;
    readonly durationSec?: number;
  }): CombatFloatingFeedbackItem | null;
  update(dt: number): void;
  getActiveFloatingFeedback(): readonly CombatFloatingFeedbackItem[];
  setReducedMotion(reduced: boolean): void;
  getStats(): CombatImpactVfxStats;
  reset(seed?: number): void;
  dispose(): void;
}

function attachPerInstanceAlpha(
  geo: THREE.BufferGeometry,
  mat: THREE.MeshBasicMaterial,
  capacity: number,
  attrName: string,
): THREE.InstancedBufferAttribute {
  const attr = new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1);
  geo.setAttribute(attrName, attr);
  mat.customProgramCacheKey = () => `pressmake-combat-alpha:${attrName}`;
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader =
      `attribute float ${attrName}; varying float vPmInstAlpha;\n` +
      shader.vertexShader.replace("#include <begin_vertex>", `#include <begin_vertex>\nvPmInstAlpha = ${attrName};`);
    shader.fragmentShader =
      "varying float vPmInstAlpha;\n" +
      shader.fragmentShader.replace(
        "#include <color_fragment>",
        "#include <color_fragment>\ndiffuseColor.a *= vPmInstAlpha;",
      );
  };
  return attr;
}

/**
 * Zero-GC pooled 3D combat VFX system:
 * - Instanced ground shockwave rings (single draw call, 3 visual tiers: normal / heavy / ko)
 * - Instanced high-energy spark bursts (single draw call, gravity + velocity elongation)
 * - Pooled floating damage/KO text feedback stream for HUD/billboard projection
 */
export function createCombatImpactVfxPool(
  scene?: THREE.Scene | null,
  options: CombatImpactVfxOptions = {},
): CombatImpactVfxPool {
  const maxRings = clamp(Math.floor(finiteOr(options.maxRings, 32)), 4, 128);
  const maxSparks = clamp(Math.floor(finiteOr(options.maxSparks, 256)), 16, 1024);
  const maxFloating = clamp(Math.floor(finiteOr(options.maxFloating, 24)), 4, 128);
  const initialSeed = options.seed ?? 0x4c0ba7;
  const defaultGroundY = finiteOr(options.groundY, 0.06);
  let reducedMotion = options.reducedMotion ?? detectReducedMotionPreference();
  const rng = createFastRng(initialSeed);

  const rings: RingSlot[] = Array.from({ length: maxRings }, () => ({
    active: false,
    ageSec: 0,
    durationSec: 0.25,
    x: 0,
    y: defaultGroundY,
    z: 0,
    startRadius: 0.35,
    maxRadius: 1.5,
    color: new THREE.Color(0xffffff),
    peakAlpha: 0.9,
  }));

  const sparks: SparkSlot[] = Array.from({ length: maxSparks }, () => ({
    active: false,
    ageSec: 0,
    lifeSec: 0.3,
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    size: 1,
    gravity: 12,
    color: new THREE.Color(0xffffff),
  }));

  const floating: FloatingFeedbackSlot[] = Array.from({ length: maxFloating }, () => ({
    active: false,
    id: 0,
    text: "",
    tier: "normal",
    pos: [0, 0, 0],
    colorHex: 0xffffff,
    critical: false,
    ageSec: 0,
    durationSec: 0.75,
    riseSpeed: 2.2,
    riseY: 0,
  }));

  let ringCursor = 0;
  let sparkCursor = 0;
  let floatingCursor = 0;
  let nextFloatingId = 1;
  let activeRings = 0;
  let activeSparks = 0;
  let activeFloating = 0;
  let totalRingsSpawned = 0;
  let totalSparksSpawned = 0;
  let totalFloatingSpawned = 0;
  let disposed = false;

  let ringGeo: THREE.RingGeometry | null = null;
  let ringMat: THREE.MeshBasicMaterial | null = null;
  let ringAlphas: THREE.InstancedBufferAttribute | null = null;
  let ringMesh: THREE.InstancedMesh | null = null;

  let sparkGeo: THREE.OctahedronGeometry | null = null;
  let sparkMat: THREE.MeshBasicMaterial | null = null;
  let sparkAlphas: THREE.InstancedBufferAttribute | null = null;
  let sparkMesh: THREE.InstancedMesh | null = null;

  if (scene) {
    ringGeo = new THREE.RingGeometry(0.72, 1.0, 28);
    ringGeo.rotateX(-Math.PI / 2);
    ringMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.95,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
    ringMat.userData.pmIgnoreArtRecipe = true;
    ringAlphas = attachPerInstanceAlpha(ringGeo, ringMat, maxRings, "aRingAlpha");
    ringMesh = new THREE.InstancedMesh(ringGeo, ringMat, maxRings);
    ringMesh.name = "PressMakeCombatImpactRings";
    ringMesh.userData.pressmakeRole = "vfx";
    ringMesh.userData.pmIgnoreArtRecipe = true;
    ringMesh.frustumCulled = false;
    ringMesh.renderOrder = 4;
    ringMesh.count = 0;
    scene.add(ringMesh);

    sparkGeo = new THREE.OctahedronGeometry(0.16, 0);
    sparkMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
    });
    sparkMat.userData.pmIgnoreArtRecipe = true;
    sparkAlphas = attachPerInstanceAlpha(sparkGeo, sparkMat, maxSparks, "aSparkAlpha");
    sparkMesh = new THREE.InstancedMesh(sparkGeo, sparkMat, maxSparks);
    sparkMesh.name = "PressMakeCombatImpactSparks";
    sparkMesh.userData.pressmakeRole = "vfx";
    sparkMesh.userData.pmIgnoreArtRecipe = true;
    sparkMesh.frustumCulled = false;
    sparkMesh.renderOrder = 5;
    sparkMesh.count = 0;
    scene.add(sparkMesh);
  }

  const dummy = new THREE.Object3D();
  const primaryColor = new THREE.Color();
  const accentColor = new THREE.Color();
  const floatingView: CombatFloatingFeedbackItem[] = [];

  function syncMeshes(): void {
    let visibleRings = 0;
    for (let i = 0; i < rings.length; i++) {
      const r = rings[i]!;
      if (!r.active) continue;
      if (ringMesh && ringAlphas) {
        const t = clamp(r.ageSec / Math.max(0.01, r.durationSec), 0, 1);
        const eased = 1 - (1 - t) * (1 - t);
        const radius = r.startRadius + (r.maxRadius - r.startRadius) * eased;
        dummy.position.set(r.x, r.y, r.z);
        dummy.rotation.set(0, 0, 0);
        dummy.scale.set(radius, 1, radius);
        dummy.updateMatrix();
        ringMesh.setMatrixAt(visibleRings, dummy.matrix);
        ringMesh.setColorAt(visibleRings, r.color);
        ringAlphas.setX(visibleRings, (1 - t) * (1 - t * 0.35) * r.peakAlpha);
      }
      visibleRings += 1;
    }
    activeRings = visibleRings;
    if (ringMesh && ringAlphas) {
      ringMesh.count = visibleRings;
      ringMesh.instanceMatrix.needsUpdate = true;
      ringAlphas.needsUpdate = true;
      if (ringMesh.instanceColor) ringMesh.instanceColor.needsUpdate = true;
    }

    let visibleSparks = 0;
    for (let i = 0; i < sparks.length; i++) {
      const s = sparks[i]!;
      if (!s.active) continue;
      if (sparkMesh && sparkAlphas) {
        const t = clamp(s.ageSec / Math.max(0.01, s.lifeSec), 0, 1);
        const fade = 1 - t;
        const speed = Math.hypot(s.vx, s.vy, s.vz);
        const stretch = clamp(1 + speed * 0.14, 1, 3.2);
        const sc = Math.max(0.02, s.size * fade);
        dummy.position.set(s.x, s.y, s.z);
        dummy.rotation.set(s.ageSec * 8, Math.atan2(s.vx, s.vz), 0);
        dummy.scale.set(sc * 0.85, sc * 0.85, sc * stretch);
        dummy.updateMatrix();
        sparkMesh.setMatrixAt(visibleSparks, dummy.matrix);
        sparkMesh.setColorAt(visibleSparks, s.color);
        sparkAlphas.setX(visibleSparks, fade);
      }
      visibleSparks += 1;
    }
    activeSparks = visibleSparks;
    if (sparkMesh && sparkAlphas) {
      sparkMesh.count = visibleSparks;
      sparkMesh.instanceMatrix.needsUpdate = true;
      sparkAlphas.needsUpdate = true;
      if (sparkMesh.instanceColor) sparkMesh.instanceColor.needsUpdate = true;
    }
  }

  function spawnRing(
    x: number,
    y: number,
    z: number,
    startRadius: number,
    maxRadius: number,
    durationSec: number,
    color: THREE.Color,
    peakAlpha: number,
  ): void {
    const slot = rings[ringCursor]!;
    ringCursor = (ringCursor + 1) % maxRings;
    slot.active = true;
    slot.ageSec = 0;
    slot.durationSec = durationSec;
    slot.x = x;
    slot.y = y;
    slot.z = z;
    slot.startRadius = startRadius;
    slot.maxRadius = maxRadius;
    slot.color.copy(color);
    slot.peakAlpha = peakAlpha;
    totalRingsSpawned += 1;
  }

  function spawnSpark(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    lifeSec: number,
    size: number,
    gravity: number,
    color: THREE.Color,
  ): void {
    const slot = sparks[sparkCursor]!;
    sparkCursor = (sparkCursor + 1) % maxSparks;
    slot.active = true;
    slot.ageSec = 0;
    slot.lifeSec = lifeSec;
    slot.x = x;
    slot.y = y;
    slot.z = z;
    slot.vx = vx;
    slot.vy = vy;
    slot.vz = vz;
    slot.size = size;
    slot.gravity = gravity;
    slot.color.copy(color);
    totalSparksSpawned += 1;
  }

  function emitFloatingFeedback(opts: {
    readonly text: string;
    readonly position: readonly [number, number, number];
    readonly tier?: CombatFeedbackTier;
    readonly colorHex?: number;
    readonly critical?: boolean;
    readonly durationSec?: number;
  }): CombatFloatingFeedbackItem | null {
    if (disposed) return null;
    const text = opts.text.trim();
    if (!text) return null;
    const tier = opts.tier ?? "normal";
    const preset = COMBAT_FEEDBACK_TIER_PRESETS[tier];
    const slot = floating[floatingCursor]!;
    floatingCursor = (floatingCursor + 1) % maxFloating;
    slot.active = true;
    slot.id = nextFloatingId++;
    slot.text = text;
    slot.tier = tier;
    slot.pos[0] = finiteOr(opts.position[0], 0);
    slot.pos[1] = finiteOr(opts.position[1], 1.2);
    slot.pos[2] = finiteOr(opts.position[2], 0);
    slot.colorHex = opts.colorHex ?? preset.colorHex;
    slot.critical = opts.critical ?? tier !== "normal";
    slot.ageSec = 0;
    slot.durationSec = clamp(finiteOr(opts.durationSec, tier === "ko" ? 1.05 : tier === "heavy" ? 0.82 : 0.65), 0.15, 3.0);
    slot.riseSpeed = reducedMotion ? 0.45 : tier === "ko" ? 2.6 : 1.9;
    slot.riseY = 0;
    totalFloatingSpawned += 1;

    const item: CombatFloatingFeedbackItem = {
      id: slot.id,
      text: slot.text,
      tier: slot.tier,
      position: [slot.pos[0], slot.pos[1], slot.pos[2]],
      colorHex: slot.colorHex,
      critical: slot.critical,
      ageSec: 0,
      durationSec: slot.durationSec,
      riseY: 0,
      progress: 0,
    };
    options.onFloatingFeedback?.(item);
    return item;
  }

  return {
    get ringMesh() {
      return ringMesh;
    },
    get sparkMesh() {
      return sparkMesh;
    },

    emitImpact(opts: EmitImpactVfxOptions): void {
      if (disposed) return;
      const tier = opts.tier ?? "normal";
      const preset = COMBAT_FEEDBACK_TIER_PRESETS[tier];
      const intensity = clamp(finiteOr(opts.intensity, 1.0), 0.2, 2.0);
      const px = finiteOr(opts.position[0], 0);
      const py = finiteOr(opts.position[1], 0.8);
      const pz = finiteOr(opts.position[2], 0);
      const gy = finiteOr(opts.groundY, defaultGroundY);

      primaryColor.setHex(opts.colorHex ?? preset.colorHex);
      accentColor.setHex(opts.accentHex ?? preset.accentHex);

      const motionScale = reducedMotion ? 0.55 : 1.0;
      const maxRadius = preset.ringMaxRadius * (0.75 + 0.25 * intensity) * motionScale;
      spawnRing(px, gy, pz, Math.min(0.35, maxRadius * 0.22), maxRadius, preset.ringDurationSec, primaryColor, 0.92);

      if (preset.secondaryRing && !reducedMotion) {
        spawnRing(
          px,
          gy + 0.02,
          pz,
          0.2,
          maxRadius * 0.68,
          preset.ringDurationSec * 0.76,
          accentColor,
          0.85,
        );
      }

      const sparkCount = Math.max(
        2,
        Math.round(preset.sparkCount * intensity * (reducedMotion ? 0.4 : 1.0)),
      );
      const hasDir = Boolean(opts.direction);
      const dirX = hasDir ? finiteOr(opts.direction![0], 0) : 0;
      const dirZ = hasDir ? finiteOr(opts.direction![2], 0) : 0;
      const dirLen = Math.hypot(dirX, dirZ);
      const ndx = dirLen > 1e-4 ? dirX / dirLen : 0;
      const ndz = dirLen > 1e-4 ? dirZ / dirLen : 0;

      for (let i = 0; i < sparkCount; i++) {
        const angle = (i / sparkCount) * Math.PI * 2 + (rng.next() - 0.5) * 0.45;
        const spd = preset.sparkSpeed * (0.55 + rng.next() * 0.75) * motionScale;
        const bias = hasDir && dirLen > 1e-4 ? spd * 0.38 : 0;
        const isAccent = i % 3 === 0;
        const isKoPillar = tier === "ko" && i % 4 === 0;
        spawnSpark(
          px + (rng.next() - 0.5) * 0.28,
          Math.max(gy + 0.15, py + (rng.next() - 0.35) * 0.4),
          pz + (rng.next() - 0.5) * 0.28,
          Math.cos(angle) * spd + ndx * bias,
          (isKoPillar ? 5.2 + rng.next() * 4.5 : 2.1 + rng.next() * (preset.sparkSpeed * 0.48)) * motionScale,
          Math.sin(angle) * spd + ndz * bias,
          preset.sparkLifeSec * (0.72 + rng.next() * 0.52),
          preset.sparkSize * (isAccent ? 1.18 : 0.85 + rng.next() * 0.35),
          tier === "ko" ? 11.5 : 14.0,
          isAccent ? accentColor : primaryColor,
        );
      }

      const text = opts.label ?? opts.damageText;
      if (text) {
        emitFloatingFeedback({
          text,
          position: [px, py + 0.75, pz],
          tier,
          colorHex: opts.colorHex ?? preset.colorHex,
          critical: opts.critical ?? tier !== "normal",
        });
      }

      syncMeshes();
    },

    emitFloatingFeedback,

    update(rawDt: number): void {
      if (disposed) return;
      const dt = clamp(finiteOr(rawDt, 0), 0, 0.1);
      if (dt <= 0) return;

      if (activeRings > 0) {
        for (let i = 0; i < rings.length; i++) {
          const r = rings[i]!;
          if (!r.active) continue;
          r.ageSec += dt;
          if (r.ageSec >= r.durationSec) {
            r.active = false;
          }
        }
      }

      if (activeSparks > 0) {
        for (let i = 0; i < sparks.length; i++) {
          const s = sparks[i]!;
          if (!s.active) continue;
          s.ageSec += dt;
          if (s.ageSec >= s.lifeSec) {
            s.active = false;
            continue;
          }
          s.vy -= s.gravity * dt;
          s.x += s.vx * dt;
          s.y += s.vy * dt;
          s.z += s.vz * dt;
          if (s.y < defaultGroundY) {
            s.y = defaultGroundY;
            s.vy = Math.abs(s.vy) * 0.35;
            s.vx *= 0.78;
            s.vz *= 0.78;
          }
        }
      }

      if (activeRings > 0 || activeSparks > 0) {
        syncMeshes();
      }

      let liveFloating = 0;
      for (let i = 0; i < floating.length; i++) {
        const f = floating[i]!;
        if (!f.active) continue;
        f.ageSec += dt;
        if (f.ageSec >= f.durationSec) {
          f.active = false;
          continue;
        }
        f.riseY += f.riseSpeed * dt;
        liveFloating += 1;
      }
      activeFloating = liveFloating;
    },

    getActiveFloatingFeedback(): readonly CombatFloatingFeedbackItem[] {
      floatingView.length = 0;
      for (let i = 0; i < floating.length; i++) {
        const f = floating[i]!;
        if (!f.active) continue;
        floatingView.push({
          id: f.id,
          text: f.text,
          tier: f.tier,
          position: [f.pos[0], f.pos[1] + f.riseY, f.pos[2]],
          colorHex: f.colorHex,
          critical: f.critical,
          ageSec: f.ageSec,
          durationSec: f.durationSec,
          riseY: f.riseY,
          progress: clamp(f.ageSec / Math.max(0.01, f.durationSec), 0, 1),
        });
      }
      return floatingView;
    },

    setReducedMotion(reduced: boolean): void {
      if (reducedMotion === reduced || disposed) return;
      reducedMotion = Boolean(reduced);
      if (reducedMotion) {
        for (const ring of rings) ring.active = false;
        for (const spark of sparks) spark.active = false;
        for (const item of floating) item.riseSpeed = 0;
        syncMeshes();
      }
    },

    getStats(): CombatImpactVfxStats {
      return {
        activeRings,
        activeSparks,
        activeFloating,
        totalRingsSpawned,
        totalSparksSpawned,
        totalFloatingSpawned,
        ringCapacity: maxRings,
        sparkCapacity: maxSparks,
      };
    },

    reset(seed?: number): void {
      rng.reset(seed ?? initialSeed);
      ringCursor = 0;
      sparkCursor = 0;
      floatingCursor = 0;
      nextFloatingId = 1;
      totalRingsSpawned = 0;
      totalSparksSpawned = 0;
      totalFloatingSpawned = 0;
      for (let i = 0; i < rings.length; i++) rings[i]!.active = false;
      for (let i = 0; i < sparks.length; i++) sparks[i]!.active = false;
      for (let i = 0; i < floating.length; i++) floating[i]!.active = false;
      activeFloating = 0;
      syncMeshes();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (let i = 0; i < rings.length; i++) rings[i]!.active = false;
      for (let i = 0; i < sparks.length; i++) sparks[i]!.active = false;
      for (let i = 0; i < floating.length; i++) floating[i]!.active = false;
      activeRings = activeSparks = activeFloating = 0;
      if (ringMesh) {
        ringMesh.removeFromParent();
        ringMesh.dispose();
        ringMesh = null;
      }
      ringGeo?.dispose();
      ringMat?.dispose();
      ringGeo = null;
      ringMat = null;
      ringAlphas = null;
      if (sparkMesh) {
        sparkMesh.removeFromParent();
        sparkMesh.dispose();
        sparkMesh = null;
      }
      sparkGeo?.dispose();
      sparkMat?.dispose();
      sparkGeo = null;
      sparkMat = null;
      sparkAlphas = null;
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  4. Damped Trauma Camera Shake (Anti-Motion-Sickness Clamped)              */
/* -------------------------------------------------------------------------- */

export interface CombatCameraShakeOptions {
  readonly maxOffsetX?: number;
  readonly maxOffsetY?: number;
  readonly maxOffsetZ?: number;
  readonly maxPitchRad?: number;
  readonly maxRollRad?: number;
  readonly decayPerSec?: number;
  readonly frequencyHz?: number;
  readonly reducedMotion?: boolean;
  readonly seed?: number;
}

export interface CombatCameraShakeState {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly offsetZ: number;
  readonly pitchRad: number;
  readonly rollRad: number;
  readonly trauma: number;
  readonly shake: number;
}

export interface CombatCameraShake {
  addTrauma(amount: number): number;
  update(dt: number): CombatCameraShakeState;
  getState(): CombatCameraShakeState;
  applyOffset(camera: THREE.Camera, basePosition: readonly [number, number, number]): void;
  setReducedMotion(reduced: boolean): void;
  reset(): void;
}

/**
 * Smooth quadratic trauma camera micro-shake with strict amplitude caps to prevent motion sickness,
 * deterministic dual-harmonic motion, zero per-frame allocations, and automatic reduced-motion gating.
 */
export function createCombatCameraShake(options: CombatCameraShakeOptions = {}): CombatCameraShake {
  // Hard safety ceilings protect isometric / MOBA / action cameras from nausea-inducing swings.
  const maxOffsetX = clamp(finiteOr(options.maxOffsetX, 0.32), 0, 0.75);
  const maxOffsetY = clamp(finiteOr(options.maxOffsetY, 0.24), 0, 0.6);
  const maxOffsetZ = clamp(finiteOr(options.maxOffsetZ, 0.16), 0, 0.45);
  const maxPitchRad = clamp(finiteOr(options.maxPitchRad, 0.012), 0, 0.035);
  const maxRollRad = clamp(finiteOr(options.maxRollRad, 0.015), 0, 0.04);
  const decayPerSec = clamp(finiteOr(options.decayPerSec, 2.45), 0.35, 10);
  const frequencyHz = clamp(finiteOr(options.frequencyHz, 26), 4, 60);
  const seed = finiteOr(options.seed, 1.73);

  let reducedMotion = options.reducedMotion ?? detectReducedMotionPreference();
  let trauma = 0;
  let elapsedSec = 0;

  const state = {
    offsetX: 0,
    offsetY: 0,
    offsetZ: 0,
    pitchRad: 0,
    rollRad: 0,
    trauma: 0,
    shake: 0,
  };

  function sampleIntoState(): CombatCameraShakeState {
    if (reducedMotion || trauma <= 1e-5) {
      state.offsetX = 0;
      state.offsetY = 0;
      state.offsetZ = 0;
      state.pitchRad = 0;
      state.rollRad = 0;
      state.trauma = reducedMotion ? 0 : trauma;
      state.shake = 0;
      return state;
    }
    const shake = trauma * trauma;
    const w = elapsedSec * frequencyHz * Math.PI * 2 + seed;
    const nx = Math.sin(w * 1.0) * 0.65 + Math.cos(w * 1.71 + 0.8) * 0.35;
    const ny = Math.cos(w * 1.19 + 2.0) * 0.65 + Math.sin(w * 2.07 + 0.4) * 0.35;
    const nz = Math.sin(w * 0.87 + 3.4) * 0.6 + Math.cos(w * 1.53 + 1.1) * 0.4;
    const np = Math.sin(w * 0.93 + 1.6) * 0.6 + Math.cos(w * 1.61 + 2.7) * 0.4;
    const nr = Math.cos(w * 0.81 + 4.1) * 0.6 + Math.sin(w * 1.43 + 0.6) * 0.4;

    state.offsetX = clamp(maxOffsetX * shake * nx, -maxOffsetX, maxOffsetX);
    state.offsetY = clamp(maxOffsetY * shake * ny, -maxOffsetY, maxOffsetY);
    state.offsetZ = clamp(maxOffsetZ * shake * nz, -maxOffsetZ, maxOffsetZ);
    state.pitchRad = clamp(maxPitchRad * shake * np, -maxPitchRad, maxPitchRad);
    state.rollRad = clamp(maxRollRad * shake * nr, -maxRollRad, maxRollRad);
    state.trauma = trauma;
    state.shake = shake;
    return state;
  }

  return {
    addTrauma(amount: number): number {
      const delta = finiteOr(amount, 0);
      if (reducedMotion || delta <= 0) return trauma;
      trauma = clamp(trauma + delta, 0, 1);
      sampleIntoState();
      return trauma;
    },

    update(rawDt: number): CombatCameraShakeState {
      const dt = clamp(finiteOr(rawDt, 0), 0, 0.1);
      if (dt > 0) {
        elapsedSec += dt;
        if (trauma > 0) {
          trauma = Math.max(0, trauma - decayPerSec * dt);
        }
      }
      return sampleIntoState();
    },

    getState(): CombatCameraShakeState {
      return state;
    },

    applyOffset(camera: THREE.Camera, basePosition: readonly [number, number, number]): void {
      camera.position.set(
        basePosition[0] + state.offsetX,
        basePosition[1] + state.offsetY,
        basePosition[2] + state.offsetZ,
      );
    },

    setReducedMotion(reduced: boolean): void {
      reducedMotion = Boolean(reduced);
      if (reducedMotion) {
        trauma = 0;
      }
      sampleIntoState();
    },

    reset(): void {
      trauma = 0;
      elapsedSec = 0;
      sampleIntoState();
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  5. Procedural WebAudio Combat SFX Synthesizer (4 Distinct Cues)           */
/* -------------------------------------------------------------------------- */

export interface CombatAudioParamLike {
  value: number;
  setValueAtTime(value: number, startTime: number): unknown;
  linearRampToValueAtTime?(value: number, endTime: number): unknown;
  exponentialRampToValueAtTime(value: number, endTime: number): unknown;
}

export interface CombatAudioNodeLike {
  connect(destination: CombatAudioNodeLike): unknown;
  disconnect(): void;
}

export interface CombatOscillatorLike extends CombatAudioNodeLike {
  type: OscillatorType;
  frequency: CombatAudioParamLike;
  onended: (() => void) | null;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface CombatBufferSourceLike extends CombatAudioNodeLike {
  buffer: AudioBuffer | null;
  onended: (() => void) | null;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface CombatBiquadFilterLike extends CombatAudioNodeLike {
  type: BiquadFilterType;
  frequency: CombatAudioParamLike;
  Q: CombatAudioParamLike;
}

export interface CombatGainNodeLike extends CombatAudioNodeLike {
  gain: CombatAudioParamLike;
}

export interface CombatAnalyserNodeLike extends CombatAudioNodeLike {
  fftSize: number;
  getFloatTimeDomainData(array: Float32Array<ArrayBuffer>): void;
}

export interface CombatAudioContextLike {
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly state: AudioContextState;
  readonly destination: CombatAudioNodeLike;
  resume(): Promise<void>;
  suspend?(): Promise<void>;
  close(): Promise<void>;
  createOscillator(): CombatOscillatorLike;
  createGain(): CombatGainNodeLike;
  createBiquadFilter(): CombatBiquadFilterLike;
  createBuffer(numberOfChannels: number, length: number, sampleRate: number): AudioBuffer;
  createBufferSource(): CombatBufferSourceLike;
  createDynamicsCompressor?(): CombatAudioNodeLike;
  createAnalyser?(): CombatAnalyserNodeLike;
}

export interface CombatAudioTelemetry {
  readonly audioMuted: boolean;
  readonly audioUnlocked: boolean;
  readonly audioContextState: AudioContextState | "unavailable";
  readonly audioCueCount: number;
  readonly audioPeakDelta: number;
  readonly audioOutputPeak: number;
}

export interface CombatAudioSynthOptions {
  readonly seed?: number;
  readonly masterVolume?: number;
  readonly maxVoices?: number;
  readonly muted?: boolean;
  readonly audioContext?: CombatAudioContextLike;
  readonly audioContextFactory?: () => CombatAudioContextLike | null;
}

export interface CombatAudioSynthStats {
  readonly available: boolean;
  readonly unlocked: boolean;
  readonly muted: boolean;
  readonly contextState: AudioContextState | "unavailable";
  readonly cueCount: number;
  readonly playedCount: number;
  readonly activeVoiceCount: number;
  readonly lastCue: CombatAudioCueId | null;
}

export interface CombatAudioSynth {
  unlock(): void;
  suspend(): void;
  setMuted(muted: boolean): void;
  isMuted(): boolean;
  setVolume(volume: number): void;
  play(cue: CombatAudioCueId, opts?: { readonly intensity?: number; readonly pitchScale?: number }): boolean;
  getStats(): CombatAudioSynthStats;
  getAudioTelemetry(): CombatAudioTelemetry;
  reset(seed?: number): void;
  dispose(): void;
}

interface CombatVoiceRecord {
  readonly nodes: CombatAudioNodeLike[];
  readonly sources: Array<CombatOscillatorLike | CombatBufferSourceLike>;
  remainingSources: number;
  cleaned: boolean;
}

function getGlobalAudioCtor(): (new () => CombatAudioContextLike) | undefined {
  const g = globalThis as unknown as {
    AudioContext?: new () => CombatAudioContextLike;
    webkitAudioContext?: new () => CombatAudioContextLike;
  };
  return g.AudioContext ?? g.webkitAudioContext;
}

/**
 * Pure zero-asset procedural WebAudio combat SFX synthesizer with 4 unmistakably distinct voices:
 * - `swing`: nimble high-mid air whoosh + light whip transient
 * - `hit`: crisp high-frequency metallic/crystal impact snap
 * - `heavy_skill`: weighty sub-bass slam + resonant harmonic discharge
 * - `kill_announce`: triumphant 3-note rising bell fanfare + shimmer
 *
 * Strictly autoplay-safe (never creates/runs AudioContext before `unlock()`),
 * respects mute toggle, and degrades cleanly with zero errors in Node/headless runtimes.
 */
export function createCombatAudioSynth(options: CombatAudioSynthOptions = {}): CombatAudioSynth {
  const initialSeed = options.seed ?? 0x77c0ba;
  const maxVoices = clamp(Math.floor(finiteOr(options.maxVoices, 16)), 1, 32);
  const rng = createFastRng(initialSeed);

  let masterVolume = clamp(finiteOr(options.masterVolume, 0.55), 0, 1.2);
  let muted = Boolean(options.muted);
  let disposed = false;
  let resumePending = false;
  let wantsAudio = true;
  let audioTransition = 0;
  let ctx: CombatAudioContextLike | null = options.audioContext ?? null;
  const ownsContext = !options.audioContext;
  let masterGain: CombatGainNodeLike | null = null;
  let analyser: CombatAnalyserNodeLike | null = null;
  const analyserSamples = new Float32Array(256);
  let noiseBuffer: AudioBuffer | null = null;
  const busNodes: CombatAudioNodeLike[] = [];
  const activeVoices: CombatVoiceRecord[] = [];
  const lastCueTime = new Map<CombatAudioCueId, number>();

  let cueCount = 0;
  let playedCount = 0;
  let lastCue: CombatAudioCueId | null = null;
  let peakDelta = 0;
  let previousPeak = 0;
  let resetQuietUntilAudioTime = 0;

  function cleanupVoice(voice: CombatVoiceRecord, forceStop: boolean): void {
    if (voice.cleaned) return;
    voice.cleaned = true;
    for (let i = 0; i < voice.sources.length; i++) {
      const src = voice.sources[i]!;
      src.onended = null;
      if (forceStop) {
        try {
          src.stop();
        } catch {
          // Ignore already-stopped sources
        }
      }
    }
    for (let i = 0; i < voice.nodes.length; i++) {
      try {
        voice.nodes[i]!.disconnect();
      } catch {
        // Ignore already-disconnected nodes
      }
    }
    const idx = activeVoices.indexOf(voice);
    if (idx >= 0) activeVoices.splice(idx, 1);
  }

  function ensureBus(audio: CombatAudioContextLike): CombatGainNodeLike | null {
    if (masterGain) return masterGain;
    try {
      const gain = audio.createGain();
      gain.gain.value = muted ? 0 : masterVolume;
      busNodes.push(gain);
      let outputTail: CombatAudioNodeLike = gain;
      if (audio.createDynamicsCompressor) {
        const comp = audio.createDynamicsCompressor();
        busNodes.push(comp);
        outputTail.connect(comp);
        outputTail = comp;
      }
      outputTail.connect(audio.destination);
      const sr = Math.max(8000, audio.sampleRate || 44100);
      const len = Math.max(1, Math.floor(sr * 0.4));
      const buf = audio.createBuffer(1, len, sr);
      const ch = buf.getChannelData(0);
      const noiseRng = createFastRng(initialSeed ^ 0x55aa);
      for (let i = 0; i < len; i++) {
        ch[i] = noiseRng.next() * 2 - 1;
      }
      noiseBuffer = buf;
      masterGain = gain;
      // Meter the output on a side connection so optional telemetry cannot disable playback.
      try {
        const meter = audio.createAnalyser?.();
        if (meter) {
          busNodes.push(meter);
          meter.fftSize = analyserSamples.length;
          outputTail.connect(meter);
          analyser = meter;
        }
      } catch {
        // Contexts without an analyser still play audio through the destination.
      }
      return gain;
    } catch {
      for (let i = 0; i < busNodes.length; i++) {
        try {
          busNodes[i]!.disconnect();
        } catch {
          // Ignore
        }
      }
      busNodes.length = 0;
      analyser = null;
      return null;
    }
  }

  function play(
    cue: CombatAudioCueId,
    opts?: { readonly intensity?: number; readonly pitchScale?: number },
  ): boolean {
    if (disposed) return false;
    if (!COMBAT_AUDIO_CUE_IDS.includes(cue)) return false;

    cueCount += 1;
    lastCue = cue;

    const audio = ctx;
    if (muted || !wantsAudio || !audio || audio.state !== "running") return false;
    const now = audio.currentTime;
    if (!Number.isFinite(now)) return false;

    // Gentle per-cue rate limiter prevents clipping during multi-hit AoE bursts.
    const minInterval = cue === "kill_announce" ? 0.08 : 0.032;
    if (now - (lastCueTime.get(cue) ?? -Infinity) < minInterval) return false;
    lastCueTime.set(cue, now);

    const bus = ensureBus(audio);
    if (!bus) return false;

    while (activeVoices.length >= maxVoices) {
      const oldest = activeVoices[0];
      if (oldest) cleanupVoice(oldest, true);
      else break;
    }

    const intensity = clamp(finiteOr(opts?.intensity, 1.0), 0.1, 1.5);
    const jitter = 1 + (rng.next() * 2 - 1) * (cue === "kill_announce" ? 0.015 : 0.06);
    const pitch = clamp(finiteOr(opts?.pitchScale, 1.0) * jitter, 0.5, 2.0);
    const voice: CombatVoiceRecord = { nodes: [], sources: [], remainingSources: 0, cleaned: false };

    const bindSource = (src: CombatOscillatorLike | CombatBufferSourceLike): void => {
      voice.sources.push(src);
      voice.remainingSources += 1;
      src.onended = () => {
        if (voice.cleaned) return;
        voice.remainingSources -= 1;
        if (voice.remainingSources <= 0) cleanupVoice(voice, false);
      };
    };

    const addTone = (
      type: OscillatorType,
      fStart: number,
      fEnd: number,
      dur: number,
      peak: number,
      offset = 0,
      lpHz?: number,
    ): void => {
      const t0 = now + offset;
      const t1 = t0 + Math.max(0.025, dur);
      const osc = audio.createOscillator();
      const env = audio.createGain();
      voice.nodes.push(osc, env);
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(30, fStart * pitch), t0);
      osc.frequency.exponentialRampToValueAtTime(Math.max(30, fEnd * pitch), t1);
      env.gain.setValueAtTime(0.0001, t0);
      env.gain.exponentialRampToValueAtTime(Math.max(0.001, peak * intensity), t0 + Math.min(0.01, dur * 0.2));
      env.gain.exponentialRampToValueAtTime(0.0001, t1);
      if (lpHz !== undefined) {
        const flt = audio.createBiquadFilter();
        voice.nodes.push(flt);
        flt.type = "lowpass";
        flt.frequency.setValueAtTime(lpHz, t0);
        flt.Q.setValueAtTime(1.1, t0);
        osc.connect(flt);
        flt.connect(env);
      } else {
        osc.connect(env);
      }
      env.connect(bus);
      bindSource(osc);
      osc.start(t0);
      osc.stop(t1 + 0.008);
    };

    const addNoise = (
      filterType: BiquadFilterType,
      fStart: number,
      fEnd: number,
      q: number,
      dur: number,
      peak: number,
      offset = 0,
    ): void => {
      if (!noiseBuffer) return;
      const t0 = now + offset;
      const t1 = t0 + Math.max(0.02, dur);
      const src = audio.createBufferSource();
      const flt = audio.createBiquadFilter();
      const env = audio.createGain();
      voice.nodes.push(src, flt, env);
      src.buffer = noiseBuffer;
      flt.type = filterType;
      flt.frequency.setValueAtTime(Math.max(60, fStart * pitch), t0);
      flt.frequency.exponentialRampToValueAtTime(Math.max(60, fEnd * pitch), t1);
      flt.Q.setValueAtTime(q, t0);
      env.gain.setValueAtTime(0.0001, t0);
      env.gain.exponentialRampToValueAtTime(Math.max(0.001, peak * intensity), t0 + Math.min(0.008, dur * 0.2));
      env.gain.exponentialRampToValueAtTime(0.0001, t1);
      src.connect(flt);
      flt.connect(env);
      env.connect(bus);
      bindSource(src);
      src.start(t0);
      src.stop(t1 + 0.008);
    };

    try {
      switch (cue) {
        case "swing":
          // Nimble airy whoosh + brief pitch whip
          addNoise("bandpass", 1850, 520, 1.9, 0.11, 0.22);
          addTone("sine", 390, 195, 0.085, 0.09);
          break;
        case "hit":
          // Crisp high-transient contact snap + subtle tactile punch
          addTone("triangle", 1360, 690, 0.085, 0.22, 0, 3800);
          addNoise("highpass", 2400, 1500, 1.1, 0.06, 0.2);
          addTone("sine", 240, 95, 0.07, 0.16);
          break;
        case "heavy_skill":
          // Deep sub-bass drop + harmonic resonant sweep + burst crunch
          addTone("sine", 165, 46, 0.25, 0.36);
          addTone("sawtooth", 310, 660, 0.19, 0.15, 0.01, 1650);
          addNoise("bandpass", 920, 240, 1.2, 0.2, 0.26);
          break;
        case "kill_announce":
          // Triumphant 3-note rising bell chime (C5 -> E5 -> C6) + warm impact anchor
          addTone("sine", 180, 68, 0.15, 0.18, 0);
          addTone("triangle", 523.25, 523.25, 0.2, 0.2, 0.0, 4200);
          addTone("triangle", 659.25, 659.25, 0.24, 0.2, 0.065, 4600);
          addTone("sine", 1046.5, 1046.5, 0.36, 0.22, 0.13);
          addTone("sine", 1567.98, 1567.98, 0.28, 0.1, 0.145);
          break;
      }
    } catch {
      cleanupVoice(voice, true);
      return false;
    }

    activeVoices.push(voice);
    playedCount += 1;
    resetQuietUntilAudioTime = 0;
    return true;
  }

  return {
    unlock(): void {
      if (disposed || resumePending) return;
      const afterSuspend = !wantsAudio;
      wantsAudio = true;
      try {
        if (!ctx) {
          const Ctor = getGlobalAudioCtor();
          ctx = options.audioContextFactory ? options.audioContextFactory() : Ctor ? new Ctor() : null;
        }
        if (ctx && (afterSuspend || ctx.state !== "running") && ctx.state !== "closed") {
          resumePending = true;
          const transition = ++audioTransition;
          void ctx
            .resume()
            .then(() => {
              if (!disposed && wantsAudio && transition === audioTransition && ctx?.state === "running") {
                ensureBus(ctx);
              }
            })
            .catch(() => {})
            .finally(() => {
              if (transition === audioTransition) resumePending = false;
            });
        } else if (ctx && ctx.state === "running") {
          ensureBus(ctx);
        }
      } catch {
        resumePending = false;
      }
    },

    suspend(): void {
      if (disposed || !wantsAudio) return;
      wantsAudio = false;
      previousPeak = 0;
      audioTransition += 1;
      resumePending = false;
      for (const voice of [...activeVoices]) cleanupVoice(voice, true);
      lastCueTime.clear();
      if (!ownsContext || !ctx || ctx.state === "closed") return;
      try { void ctx.suspend?.().catch(() => {}); } catch { /* The context may already be closing. */ }
    },

    setMuted(nextMuted: boolean): void {
      muted = Boolean(nextMuted);
      if (muted) {
        previousPeak = 0;
        for (const voice of [...activeVoices]) cleanupVoice(voice, true);
        lastCueTime.clear();
      }
      if (masterGain) {
        masterGain.gain.value = muted ? 0 : masterVolume;
      }
    },

    isMuted(): boolean {
      return muted;
    },

    setVolume(volume: number): void {
      if (!Number.isFinite(volume)) return;
      masterVolume = clamp(volume, 0, 1.2);
      if (masterGain && !muted) {
        masterGain.gain.value = masterVolume;
      }
    },

    play,

    getStats(): CombatAudioSynthStats {
      return {
        available: !disposed && Boolean(ctx ? ctx.state !== "closed" : options.audioContextFactory || getGlobalAudioCtor()),
        unlocked: wantsAudio && ctx?.state === "running",
        muted,
        contextState: ctx?.state ?? "unavailable",
        cueCount,
        playedCount,
        activeVoiceCount: activeVoices.length,
        lastCue,
      };
    },

    getAudioTelemetry(): CombatAudioTelemetry {
      const audio = ctx;
      const unlocked = !disposed && wantsAudio && audio?.state === "running";
      let outputPeak = 0;
      if (unlocked && !muted && analyser && audio && audio.currentTime >= resetQuietUntilAudioTime) {
        try {
          analyser.getFloatTimeDomainData(analyserSamples);
          for (let i = 0; i < analyserSamples.length; i++) {
            const abs = Math.abs(analyserSamples[i]!);
            if (Number.isFinite(abs) && abs > outputPeak) outputPeak = abs;
          }
          peakDelta = Math.max(peakDelta, Math.abs(outputPeak - previousPeak));
          previousPeak = outputPeak;
        } catch {
          previousPeak = 0;
        }
      }
      return {
        audioMuted: muted,
        audioUnlocked: unlocked,
        audioContextState: audio?.state ?? "unavailable",
        audioCueCount: playedCount,
        audioPeakDelta: Number(peakDelta.toFixed(6)),
        audioOutputPeak: Number(outputPeak.toFixed(6)),
      };
    },

    reset(seed?: number): void {
      rng.reset(seed ?? initialSeed);
      lastCueTime.clear();
      for (const voice of [...activeVoices]) {
        cleanupVoice(voice, true);
      }
      cueCount = 0;
      playedCount = 0;
      lastCue = null;
      peakDelta = 0;
      previousPeak = 0;
      resetQuietUntilAudioTime = ctx ? ctx.currentTime + 0.12 : 0;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      wantsAudio = false;
      for (const voice of [...activeVoices]) {
        cleanupVoice(voice, true);
      }
      for (let i = 0; i < busNodes.length; i++) {
        try {
          busNodes[i]!.disconnect();
        } catch {
          // Ignore
        }
      }
      busNodes.length = 0;
      masterGain = null;
      analyser = null;
      noiseBuffer = null;
      peakDelta = 0;
      previousPeak = 0;
      lastCueTime.clear();
      if (ctx && ownsContext) {
        try {
          void ctx.close().catch(() => {});
        } catch {
          // Ignore
        }
      }
      ctx = null;
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  6. Unified 3D Combat Juice Capability Pack Facade                         */
/* -------------------------------------------------------------------------- */

export interface CombatJuicePackOptions {
  readonly scene?: THREE.Scene | null;
  readonly fixedDt?: number;
  readonly seed?: number;
  readonly groundY?: number;
  readonly reducedMotion?: boolean;
  readonly hitStop?: Omit<CombatHitStopOptions, "fixedDt" | "reducedMotion">;
  readonly actorFeedback?: Omit<CombatActorFeedbackOptions, "reducedMotion">;
  readonly vfx?: Omit<CombatImpactVfxOptions, "seed" | "reducedMotion" | "groundY">;
  readonly cameraShake?: Omit<CombatCameraShakeOptions, "seed" | "reducedMotion">;
  readonly audio?: Omit<CombatAudioSynthOptions, "seed">;
}

export interface CombatTriggerHitOptions {
  readonly tier?: CombatFeedbackTier;
  readonly position: readonly [number, number, number];
  readonly target?: THREE.Object3D | null;
  readonly direction?: readonly [number, number, number];
  readonly damageText?: string;
  readonly label?: string;
  readonly critical?: boolean;
  readonly colorHex?: number;
  readonly accentHex?: number;
  readonly intensity?: number;
  readonly groundY?: number;
  readonly skipHitStop?: boolean;
  readonly skipCameraShake?: boolean;
  readonly skipAudio?: boolean;
  readonly audioCue?: CombatAudioCueId;
}

export interface CombatJuiceStepSnapshot<TInput = unknown> {
  readonly simDt: number;
  readonly vfxDt: number;
  readonly frozen: boolean;
  readonly remainingHitStopSec: number;
  readonly shake: CombatCameraShakeState;
  readonly replayedInputs: readonly TInput[];
}

export interface CombatJuicePackStats {
  readonly reducedMotion: boolean;
  readonly hitStop: CombatHitStopState;
  readonly activeActorCount: number;
  readonly vfx: CombatImpactVfxStats;
  readonly shake: CombatCameraShakeState;
  readonly audio: CombatAudioSynthStats;
}

export interface CombatJuicePack<TInput = unknown> {
  readonly hitStop: CombatHitStopController<TInput>;
  readonly actors: CombatActorFeedbackController;
  readonly vfx: CombatImpactVfxPool;
  readonly cameraShake: CombatCameraShake;
  readonly audio: CombatAudioSynth;
  triggerSwing(opts?: { readonly intensity?: number; readonly pitchScale?: number }): void;
  triggerHit(opts: CombatTriggerHitOptions): void;
  triggerSkill(opts: Omit<CombatTriggerHitOptions, "tier"> & { readonly tier?: CombatFeedbackTier }): void;
  triggerKill(opts: Omit<CombatTriggerHitOptions, "tier"> & { readonly firstBlood?: boolean }): void;
  emitFloatingFeedback: CombatImpactVfxPool["emitFloatingFeedback"];
  getActiveFloatingFeedback(): readonly CombatFloatingFeedbackItem[];
  stepFixed(fixedDt?: number): CombatJuiceStepSnapshot<TInput>;
  step(rawDt: number): CombatJuiceStepSnapshot<TInput>;
  unlockAudio(): void;
  suspendAudio(): void;
  setMuted(muted: boolean): void;
  setReducedMotion(reduced: boolean): void;
  getAudioTelemetry(): CombatAudioTelemetry;
  getStats(): CombatJuicePackStats;
  reset(seed?: number): void;
  dispose(): void;
}

/**
 * Turnkey 3D combat juice & skill audiovisual feedback pack for action / party / MOBA games:
 * - Fixed-step safe Hit-Stop (`hitStop`)
 * - Pooled emissive hit-flash + elastic squash-stretch + directional knockback (`actors`)
 * - Pooled ground shockwave rings + spark bursts + floating KO/damage stream (`vfx`)
 * - Clamped quadratic trauma camera shake (`cameraShake`)
 * - 4-voice procedural WebAudio combat SFX (`audio`)
 */
export function createCombatJuicePack<TInput = unknown>(
  options: CombatJuicePackOptions = {},
): CombatJuicePack<TInput> {
  const initialSeed = options.seed ?? 0x51a7c0b;
  let reducedMotion = options.reducedMotion ?? detectReducedMotionPreference();

  const hitStop = createCombatHitStopController<TInput>({
    ...(options.hitStop ?? {}),
    ...(options.fixedDt !== undefined ? { fixedDt: options.fixedDt } : {}),
    reducedMotion,
  });
  const actors = createCombatActorFeedbackController({
    ...(options.actorFeedback ?? {}),
    reducedMotion,
  });
  const vfx = createCombatImpactVfxPool(options.scene, {
    ...(options.vfx ?? {}),
    ...(options.groundY !== undefined ? { groundY: options.groundY } : {}),
    seed: initialSeed ^ 0x1357,
    reducedMotion,
  });
  const cameraShake = createCombatCameraShake({
    ...(options.cameraShake ?? {}),
    seed: (initialSeed % 97) + 1.37,
    reducedMotion,
  });
  const audio = createCombatAudioSynth({
    ...(options.audio ?? {}),
    seed: initialSeed ^ 0x2468,
  });

  const reusableSnap = {
    simDt: 0,
    vfxDt: 0,
    frozen: false,
    remainingHitStopSec: 0,
    shake: cameraShake.getState(),
    replayedInputs: EMPTY_INPUTS as readonly TInput[],
  };

  function triggerHit(opts: CombatTriggerHitOptions): void {
    const tier = opts.tier ?? "normal";
    const preset = COMBAT_FEEDBACK_TIER_PRESETS[tier];
    const intensity = clamp(finiteOr(opts.intensity, 1.0), 0.2, 2.0);

    if (!opts.skipHitStop) {
      hitStop.trigger(preset.hitStopSec * clamp(0.75 + intensity * 0.25, 0.5, 1.25));
    }
    if (!opts.skipCameraShake) {
      cameraShake.addTrauma(preset.cameraTrauma * clamp(intensity, 0.35, 1.25));
    }
    if (opts.target) {
      actors.triggerHit(opts.target, {
        tier,
        ...(opts.direction ? { direction: opts.direction } : {}),
        ...(opts.colorHex !== undefined ? { flashColor: tier === "normal" ? 0xffffff : opts.colorHex } : {}),
      });
    }
    vfx.emitImpact({
      tier,
      position: opts.position,
      intensity,
      ...(opts.direction ? { direction: opts.direction } : {}),
      ...(opts.colorHex !== undefined ? { colorHex: opts.colorHex } : {}),
      ...(opts.accentHex !== undefined ? { accentHex: opts.accentHex } : {}),
      ...(opts.groundY !== undefined ? { groundY: opts.groundY } : {}),
      ...(opts.damageText !== undefined ? { damageText: opts.damageText } : {}),
      ...(opts.label !== undefined ? { label: opts.label } : {}),
      ...(opts.critical !== undefined ? { critical: opts.critical } : {}),
    });
    if (!opts.skipAudio) {
      audio.play(opts.audioCue ?? preset.audioCue, { intensity });
    }
  }

  return {
    hitStop,
    actors,
    vfx,
    cameraShake,
    audio,

    triggerSwing(opts?: { readonly intensity?: number; readonly pitchScale?: number }): void {
      audio.play("swing", opts);
    },

    triggerHit,

    triggerSkill(opts): void {
      triggerHit({
        ...opts,
        tier: opts.tier ?? "heavy",
        audioCue: opts.audioCue ?? "heavy_skill",
      });
    },

    triggerKill(opts): void {
      const label = opts.label ?? (opts.firstBlood ? "FIRST BLOOD" : "KO!");
      triggerHit({
        ...opts,
        tier: "ko",
        label,
        critical: true,
        audioCue: opts.audioCue ?? "kill_announce",
      });
    },

    emitFloatingFeedback: vfx.emitFloatingFeedback,

    getActiveFloatingFeedback(): readonly CombatFloatingFeedbackItem[] {
      return vfx.getActiveFloatingFeedback();
    },

    stepFixed(fixedDt?: number): CombatJuiceStepSnapshot<TInput> {
      const hs = hitStop.stepFixed(fixedDt);
      const shake = cameraShake.update(hs.vfxDt);
      actors.update(hs.vfxDt);
      vfx.update(hs.vfxDt);
      reusableSnap.simDt = hs.simDt;
      reusableSnap.vfxDt = hs.vfxDt;
      reusableSnap.frozen = hs.frozen;
      reusableSnap.remainingHitStopSec = hs.remainingSec;
      reusableSnap.shake = shake;
      reusableSnap.replayedInputs = hs.replayedInputs;
      return reusableSnap;
    },

    step(rawDt: number): CombatJuiceStepSnapshot<TInput> {
      const hs = hitStop.step(rawDt);
      const shake = cameraShake.update(hs.vfxDt);
      actors.update(hs.vfxDt);
      vfx.update(hs.vfxDt);
      reusableSnap.simDt = hs.simDt;
      reusableSnap.vfxDt = hs.vfxDt;
      reusableSnap.frozen = hs.frozen;
      reusableSnap.remainingHitStopSec = hs.remainingSec;
      reusableSnap.shake = shake;
      reusableSnap.replayedInputs = hs.replayedInputs;
      return reusableSnap;
    },

    unlockAudio(): void {
      audio.unlock();
    },

    suspendAudio(): void {
      audio.suspend();
    },

    setMuted(muted: boolean): void {
      audio.setMuted(muted);
    },

    setReducedMotion(reduced: boolean): void {
      if (reducedMotion === reduced) return;
      reducedMotion = Boolean(reduced);
      hitStop.setReducedMotion(reducedMotion);
      actors.setReducedMotion(reducedMotion);
      vfx.setReducedMotion(reducedMotion);
      cameraShake.setReducedMotion(reducedMotion);
    },

    getAudioTelemetry(): CombatAudioTelemetry {
      return audio.getAudioTelemetry();
    },

    getStats(): CombatJuicePackStats {
      return {
        reducedMotion,
        hitStop: hitStop.getState(),
        activeActorCount: actors.activeCount(),
        vfx: vfx.getStats(),
        shake: cameraShake.getState(),
        audio: audio.getStats(),
      };
    },

    reset(seed?: number): void {
      const nextSeed = seed ?? initialSeed;
      hitStop.reset();
      actors.reset();
      vfx.reset(nextSeed ^ 0x1357);
      cameraShake.reset();
      audio.reset(nextSeed ^ 0x2468);
    },

    dispose(): void {
      hitStop.reset();
      actors.dispose();
      vfx.dispose();
      cameraShake.reset();
      audio.dispose();
    },
  };
}
