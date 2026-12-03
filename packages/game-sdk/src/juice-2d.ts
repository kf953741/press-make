/**
 * 2D Game Feel ("Juice") toolkit:
 * - Quantified `FEEL_PRESETS` (`light` / `medium` / `heavy`)
 * - Selective `HitStopController` (freezes combat entities only, never UI/camera, buffers & replays inputs)
 * - Nonlinear `CameraShake2D` (squared trauma decay, respects `reducedMotion`)
 * - Area-preserving `SquashStretchSpring`, `HitFlashTimer`, and `createParticleBurst`
 * - Composite `createJuice2D` orchestrator optionally integrated with `AudioDirector`
 */

import type { AudioDirector } from "./audio-director.js";

export type FeelIntensity = "light" | "medium" | "heavy";

export interface FeelPreset {
  readonly intensity: FeelIntensity;
  readonly trauma: number;
  readonly hitStopMs: number;
  readonly particleCount: number;
  readonly squash: { readonly x: number; readonly y: number };
  readonly flashMs: number;
  readonly audioDuckDb: number;
  readonly audioDuckHoldSec: number;
  readonly audioDuckReleaseSec: number;
  readonly particleSpeed: { readonly min: number; readonly max: number };
  readonly particleLifetimeSec: { readonly min: number; readonly max: number };
  readonly particleRadius: { readonly min: number; readonly max: number };
}

export const FEEL_PRESETS: Readonly<Record<FeelIntensity, FeelPreset>> = Object.freeze({
  light: Object.freeze({
    intensity: "light",
    trauma: 0.12,
    hitStopMs: 40,
    particleCount: 6,
    squash: Object.freeze({ x: 1.12, y: 0.89 }),
    flashMs: 45,
    audioDuckDb: 2,
    audioDuckHoldSec: 0.06,
    audioDuckReleaseSec: 0.14,
    particleSpeed: Object.freeze({ min: 60, max: 140 }),
    particleLifetimeSec: Object.freeze({ min: 0.16, max: 0.32 }),
    particleRadius: Object.freeze({ min: 2, max: 4 }),
  }),
  medium: Object.freeze({
    intensity: "medium",
    trauma: 0.36,
    hitStopMs: 70,
    particleCount: 14,
    squash: Object.freeze({ x: 1.24, y: 0.78 }),
    flashMs: 75,
    audioDuckDb: 5,
    audioDuckHoldSec: 0.12,
    audioDuckReleaseSec: 0.24,
    particleSpeed: Object.freeze({ min: 110, max: 240 }),
    particleLifetimeSec: Object.freeze({ min: 0.24, max: 0.48 }),
    particleRadius: Object.freeze({ min: 2.5, max: 5.5 }),
  }),
  heavy: Object.freeze({
    intensity: "heavy",
    trauma: 0.75,
    hitStopMs: 110,
    particleCount: 24,
    squash: Object.freeze({ x: 1.4, y: 0.65 }),
    flashMs: 115,
    audioDuckDb: 10,
    audioDuckHoldSec: 0.2,
    audioDuckReleaseSec: 0.38,
    particleSpeed: Object.freeze({ min: 160, max: 380 }),
    particleLifetimeSec: Object.freeze({ min: 0.32, max: 0.68 }),
    particleRadius: Object.freeze({ min: 3, max: 7.5 }),
  }),
});

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export function getFeelPreset(intensity: FeelIntensity): FeelPreset {
  const preset = FEEL_PRESETS[intensity];
  if (!preset) {
    throw new Error(`Unknown feel intensity: ${String(intensity)}`);
  }
  return preset;
}

/* ---------- Selective Hit-Stop & Input Buffer ---------- */

const DEFAULT_FREEZE_ROLES = [
  "combat",
  "attacker",
  "defender",
  "actor",
  "enemy",
  "player",
  "hitbox",
  "projectile",
] as const;

const DEFAULT_EXEMPT_ROLES = ["ui", "camera", "hud", "audio", "particle", "particles", "fx"] as const;

export interface HitStopControllerOptions {
  /** Maximum inputs buffered during a hit-stop window (oldest dropped on overflow). Default 16. */
  maxBufferedInputs?: number;
  /** Roles frozen by hit-stop when no explicit override is passed to trigger(). */
  freezeRoles?: readonly string[];
  /** Roles guaranteed never to freeze (UI & camera are always exempt). */
  exemptRoles?: readonly string[];
}

export interface HitStopStepResult<TInput> {
  readonly frozen: boolean;
  readonly combatFrozen: boolean;
  readonly uiFrozen: false;
  readonly cameraFrozen: false;
  readonly remainingMs: number;
  readonly justEnded: boolean;
  readonly replayedInputs: TInput[];
  /** Remaining un-frozen simulation seconds on this tick (0 while frozen, remainder on recovery). */
  readonly effectiveCombatDtSec: number;
}

export class HitStopController<TInput = unknown> {
  private readonly maxBufferedInputs: number;
  private readonly defaultFreezeRoles: Set<string>;
  private readonly exemptRoles: Set<string>;
  private activeFreezeRoles: Set<string>;
  private _remainingMs = 0;
  private buffer: TInput[] = [];

  constructor(options: HitStopControllerOptions = {}) {
    this.maxBufferedInputs = Math.max(1, Math.floor(finiteOr(options.maxBufferedInputs, 16)));
    this.defaultFreezeRoles = new Set(
      (options.freezeRoles ?? DEFAULT_FREEZE_ROLES).map((r) => r.trim().toLowerCase()).filter(Boolean),
    );
    this.exemptRoles = new Set(
      [...DEFAULT_EXEMPT_ROLES, ...(options.exemptRoles ?? [])].map((r) => r.trim().toLowerCase()).filter(Boolean),
    );
    this.activeFreezeRoles = new Set(this.defaultFreezeRoles);
  }

  get active(): boolean {
    return this._remainingMs > 0;
  }

  get remainingMs(): number {
    return this._remainingMs;
  }

  get bufferedCount(): number {
    return this.buffer.length;
  }

  trigger(durationMs: number, opts?: { freezeRoles?: readonly string[] }): void {
    const ms = clamp(finiteOr(durationMs, 0), 0, 2000);
    if (ms <= 0) return;
    if (opts?.freezeRoles) {
      const next = opts.freezeRoles.map((r) => r.trim().toLowerCase()).filter((r) => r && !this.exemptRoles.has(r));
      this.activeFreezeRoles = new Set(next.length > 0 ? next : this.defaultFreezeRoles);
    } else if (this._remainingMs <= 0) {
      this.activeFreezeRoles = new Set(this.defaultFreezeRoles);
    }
    this._remainingMs = Math.max(this._remainingMs, ms);
  }

  isFrozen(role?: string | readonly string[]): boolean {
    if (this._remainingMs <= 0) return false;
    if (role === undefined) return true;
    const list = Array.isArray(role) ? role : [role];
    let matchedFreeze = false;
    for (const raw of list) {
      const key = String(raw).trim().toLowerCase();
      if (!key) continue;
      if (this.exemptRoles.has(key)) return false;
      if (this.activeFreezeRoles.has(key)) matchedFreeze = true;
    }
    return matchedFreeze;
  }

  shouldAdvance(role: string): boolean {
    return !this.isFrozen(role);
  }

  /**
   * Queues player input while hit-stop is active so it can be replayed on the exact resume frame.
   * Returns `true` when buffered (caller should defer execution), or `false` when not frozen.
   */
  bufferInput(input: TInput): boolean {
    if (this._remainingMs <= 0) return false;
    if (this.buffer.length >= this.maxBufferedInputs) {
      this.buffer.shift();
    }
    this.buffer.push(input);
    return true;
  }

  peekBufferedInputs(): readonly TInput[] {
    return [...this.buffer];
  }

  drainBufferedInputs(): TInput[] {
    if (this.buffer.length === 0) return [];
    const out = this.buffer;
    this.buffer = [];
    return out;
  }

  step(dtSec: number): HitStopStepResult<TInput> {
    const dt = finiteOr(dtSec, 0);
    if (dt <= 0) {
      const frozen = this._remainingMs > 0;
      return {
        frozen,
        combatFrozen: frozen,
        uiFrozen: false,
        cameraFrozen: false,
        remainingMs: this._remainingMs,
        justEnded: false,
        replayedInputs: [],
        effectiveCombatDtSec: 0,
      };
    }

    if (this._remainingMs <= 0) {
      return {
        frozen: false,
        combatFrozen: false,
        uiFrozen: false,
        cameraFrozen: false,
        remainingMs: 0,
        justEnded: false,
        replayedInputs: this.drainBufferedInputs(),
        effectiveCombatDtSec: dt,
      };
    }

    const dtMs = dt * 1000;
    if (dtMs < this._remainingMs) {
      this._remainingMs -= dtMs;
      return {
        frozen: true,
        combatFrozen: true,
        uiFrozen: false,
        cameraFrozen: false,
        remainingMs: this._remainingMs,
        justEnded: false,
        replayedInputs: [],
        effectiveCombatDtSec: 0,
      };
    }

    const leftoverSec = (dtMs - this._remainingMs) / 1000;
    this._remainingMs = 0;
    this.activeFreezeRoles = new Set(this.defaultFreezeRoles);
    const replayedInputs = this.drainBufferedInputs();
    return {
      frozen: false,
      combatFrozen: false,
      uiFrozen: false,
      cameraFrozen: false,
      remainingMs: 0,
      justEnded: true,
      replayedInputs,
      effectiveCombatDtSec: Math.max(0, leftoverSec),
    };
  }

  reset(): void {
    this._remainingMs = 0;
    this.buffer = [];
    this.activeFreezeRoles = new Set(this.defaultFreezeRoles);
  }
}

/* ---------- Trauma 2D Camera Shake ---------- */

export interface CameraShake2DOptions {
  maxOffsetX?: number;
  maxOffsetY?: number;
  maxAngleRad?: number;
  /** Linear trauma drain per second (shake = trauma^2 decays nonlinearly). Default 1.8. */
  decayPerSec?: number;
  frequencyHz?: number;
  traumaPower?: number;
  reducedMotion?: boolean;
  seed?: number;
}

export interface CameraShakeSample {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly angleRad: number;
  readonly trauma: number;
  readonly shake: number;
}

export class CameraShake2D {
  private readonly maxOffsetX: number;
  private readonly maxOffsetY: number;
  private readonly maxAngleRad: number;
  private readonly decayPerSec: number;
  private readonly frequencyHz: number;
  private readonly traumaPower: number;
  private readonly seed: number;
  private _trauma = 0;
  private _reducedMotion: boolean;
  private timeSec = 0;

  constructor(options: CameraShake2DOptions = {}) {
    this.maxOffsetX = Math.max(0, finiteOr(options.maxOffsetX, 18));
    this.maxOffsetY = Math.max(0, finiteOr(options.maxOffsetY, 18));
    this.maxAngleRad = Math.max(0, finiteOr(options.maxAngleRad, 0.06));
    this.decayPerSec = Math.max(0.05, finiteOr(options.decayPerSec, 1.8));
    this.frequencyHz = Math.max(0.5, finiteOr(options.frequencyHz, 28));
    this.traumaPower = clamp(finiteOr(options.traumaPower, 2), 1, 4);
    this._reducedMotion = options.reducedMotion === true;
    this.seed = finiteOr(options.seed, 1.37);
  }

  get trauma(): number {
    return this._trauma;
  }

  get reducedMotion(): boolean {
    return this._reducedMotion;
  }

  get shake(): number {
    if (this._reducedMotion || this._trauma <= 0) return 0;
    return Math.pow(this._trauma, this.traumaPower);
  }

  setReducedMotion(enabled: boolean): void {
    this._reducedMotion = enabled === true;
    if (this._reducedMotion) {
      this._trauma = 0;
    }
  }

  addTrauma(amount: number): number {
    const delta = finiteOr(amount, 0);
    if (this._reducedMotion || delta <= 0) {
      return this._trauma;
    }
    this._trauma = clamp(this._trauma + delta, 0, 1);
    return this._trauma;
  }

  setTrauma(value: number): void {
    if (this._reducedMotion) {
      this._trauma = 0;
      return;
    }
    this._trauma = clamp(finiteOr(value, 0), 0, 1);
  }

  sample(): CameraShakeSample {
    const s = this.shake;
    if (s <= 0) {
      return { offsetX: 0, offsetY: 0, angleRad: 0, trauma: this._trauma, shake: 0 };
    }
    // Dual-harmonic pseudo-noise avoids both axis correlation and frame-rate aliasing.
    const w = this.timeSec * this.frequencyHz * Math.PI * 2 + this.seed;
    const nx = Math.sin(w * 1.0) * 0.65 + Math.cos(w * 1.73 + 0.9) * 0.35;
    const ny = Math.cos(w * 1.17 + 2.1) * 0.65 + Math.sin(w * 2.09 + 0.4) * 0.35;
    const na = Math.sin(w * 0.83 + 4.2) * 0.6 + Math.cos(w * 1.49 + 1.5) * 0.4;
    return {
      offsetX: this.maxOffsetX * s * nx,
      offsetY: this.maxOffsetY * s * ny,
      angleRad: this.maxAngleRad * s * na,
      trauma: this._trauma,
      shake: s,
    };
  }

  step(dtSec: number): CameraShakeSample {
    const dt = Math.max(0, finiteOr(dtSec, 0));
    if (dt > 0) {
      this.timeSec += dt;
      if (this._trauma > 0) {
        this._trauma = Math.max(0, this._trauma - this.decayPerSec * dt);
      }
    }
    return this.sample();
  }

  reset(): void {
    this._trauma = 0;
    this.timeSec = 0;
  }
}

/* ---------- Squash & Stretch Damped Spring ---------- */

export interface SquashStretchSpringOptions {
  stiffness?: number;
  damping?: number;
  minScale?: number;
  maxScale?: number;
  reducedMotion?: boolean;
}

export interface SquashStretchState {
  readonly scaleX: number;
  readonly scaleY: number;
  readonly settled: boolean;
}

const SPRING_MAX_SUBSTEP_SEC = 1 / 120;
const SPRING_EPSILON = 0.001;

export class SquashStretchSpring {
  private readonly stiffness: number;
  private readonly damping: number;
  private readonly minScale: number;
  private readonly maxScale: number;
  private _reducedMotion: boolean;
  private scaleX = 1;
  private scaleY = 1;
  private velX = 0;
  private velY = 0;

  constructor(options: SquashStretchSpringOptions = {}) {
    this.stiffness = clamp(finiteOr(options.stiffness, 260), 10, 4000);
    this.damping = clamp(finiteOr(options.damping, 16), 1, 200);
    this.minScale = clamp(finiteOr(options.minScale, 0.35), 0.1, 1);
    this.maxScale = clamp(finiteOr(options.maxScale, 2.5), 1, 5);
    this._reducedMotion = options.reducedMotion === true;
  }

  get reducedMotion(): boolean {
    return this._reducedMotion;
  }

  setReducedMotion(enabled: boolean): void {
    this._reducedMotion = enabled === true;
    if (this._reducedMotion) this.reset();
  }

  /**
   * Applies an immediate deformation around unit scale (area-preserving if `scaleY` is omitted).
   */
  impulse(targetScaleX: number, targetScaleY?: number): void {
    if (this._reducedMotion) return;
    const sx = clamp(finiteOr(targetScaleX, 1), this.minScale, this.maxScale);
    const sy = clamp(finiteOr(targetScaleY, 1 / sx), this.minScale, this.maxScale);
    this.scaleX = sx;
    this.scaleY = sy;
  }

  /** Adds velocity without snapping scale immediately (useful for landing/jump kick). */
  addVelocity(vx: number, vy?: number): void {
    if (this._reducedMotion) return;
    const dvx = finiteOr(vx, 0);
    this.velX += dvx;
    this.velY += finiteOr(vy, -dvx);
  }

  getState(): SquashStretchState {
    if (this._reducedMotion) {
      return { scaleX: 1, scaleY: 1, settled: true };
    }
    const settled =
      Math.abs(this.scaleX - 1) < SPRING_EPSILON &&
      Math.abs(this.scaleY - 1) < SPRING_EPSILON &&
      Math.abs(this.velX) < SPRING_EPSILON &&
      Math.abs(this.velY) < SPRING_EPSILON;
    return { scaleX: this.scaleX, scaleY: this.scaleY, settled };
  }

  step(dtSec: number): SquashStretchState {
    if (this._reducedMotion) {
      return { scaleX: 1, scaleY: 1, settled: true };
    }
    let remaining = Math.max(0, finiteOr(dtSec, 0));
    while (remaining > 0) {
      const h = Math.min(remaining, SPRING_MAX_SUBSTEP_SEC);
      remaining -= h;
      const ax = (1 - this.scaleX) * this.stiffness - this.velX * this.damping;
      const ay = (1 - this.scaleY) * this.stiffness - this.velY * this.damping;
      this.velX += ax * h;
      this.velY += ay * h;
      this.scaleX = clamp(this.scaleX + this.velX * h, this.minScale, this.maxScale);
      this.scaleY = clamp(this.scaleY + this.velY * h, this.minScale, this.maxScale);
    }
    const state = this.getState();
    if (state.settled) {
      this.scaleX = 1;
      this.scaleY = 1;
      this.velX = 0;
      this.velY = 0;
      return { scaleX: 1, scaleY: 1, settled: true };
    }
    return state;
  }

  reset(): void {
    this.scaleX = 1;
    this.scaleY = 1;
    this.velX = 0;
    this.velY = 0;
  }
}

/* ---------- Hit Flash Timer ---------- */

export interface HitFlashState {
  readonly active: boolean;
  readonly alpha: number;
  readonly remainingMs: number;
  readonly color: string;
}

export class HitFlashTimer {
  private durationMs = 0;
  private remainingMs = 0;
  private color: string;

  constructor(defaultColor = "#ffffff") {
    this.color = defaultColor;
  }

  trigger(durationMs = 75, color?: string): void {
    const ms = clamp(finiteOr(durationMs, 75), 0, 2000);
    if (ms <= 0) return;
    if (typeof color === "string" && color.trim()) this.color = color.trim();
    this.durationMs = Math.max(this.durationMs, ms);
    this.remainingMs = Math.max(this.remainingMs, ms);
  }

  getState(): HitFlashState {
    if (this.remainingMs <= 0 || this.durationMs <= 0) {
      return { active: false, alpha: 0, remainingMs: 0, color: this.color };
    }
    return {
      active: true,
      alpha: clamp(this.remainingMs / this.durationMs, 0, 1),
      remainingMs: this.remainingMs,
      color: this.color,
    };
  }

  step(dtSec: number): HitFlashState {
    const dtMs = Math.max(0, finiteOr(dtSec, 0)) * 1000;
    if (dtMs > 0 && this.remainingMs > 0) {
      this.remainingMs = Math.max(0, this.remainingMs - dtMs);
      if (this.remainingMs === 0) this.durationMs = 0;
    }
    return this.getState();
  }

  reset(): void {
    this.remainingMs = 0;
    this.durationMs = 0;
  }
}

/* ---------- Particle Burst Descriptor Generator ---------- */

const DEFAULT_PARTICLE_COLORS = ["#ffffff", "#ffd166", "#ff6b6b"] as const;

export interface ParticleBurstOptions {
  x: number;
  y: number;
  intensity?: FeelIntensity;
  count?: number;
  /** Center angle in radians. Default 0. */
  directionRad?: number;
  /** Angular spread in radians. Default 2*PI (full radial burst). */
  spreadRad?: number;
  speedMin?: number;
  speedMax?: number;
  lifetimeMinSec?: number;
  lifetimeMaxSec?: number;
  radiusMin?: number;
  radiusMax?: number;
  colors?: readonly string[];
  gravity?: number;
  drag?: number;
  reducedMotion?: boolean;
  random?: () => number;
}

export interface ParticleDescriptor {
  readonly x: number;
  readonly y: number;
  readonly vx: number;
  readonly vy: number;
  readonly radius: number;
  readonly lifetimeSec: number;
  readonly color: string;
  readonly alpha: number;
  readonly gravity: number;
  readonly drag: number;
}

export interface ParticleBurstDescriptor {
  readonly origin: { readonly x: number; readonly y: number };
  readonly intensity: FeelIntensity;
  readonly count: number;
  readonly particles: ParticleDescriptor[];
}

export function createParticleBurst(options: ParticleBurstOptions): ParticleBurstDescriptor {
  const intensity = options.intensity ?? "medium";
  const preset = getFeelPreset(intensity);
  const ox = finiteOr(options.x, 0);
  const oy = finiteOr(options.y, 0);
  if (options.reducedMotion) {
    return { origin: { x: ox, y: oy }, intensity, count: 0, particles: [] };
  }
  const rng = options.random ?? Math.random;
  const count = Math.max(0, Math.round(finiteOr(options.count, preset.particleCount)));
  const dir = finiteOr(options.directionRad, 0);
  const spread = clamp(finiteOr(options.spreadRad, Math.PI * 2), 0, Math.PI * 2);
  const speedMin = Math.max(0, finiteOr(options.speedMin, preset.particleSpeed.min));
  const speedMax = Math.max(speedMin, finiteOr(options.speedMax, preset.particleSpeed.max));
  const lifeMin = Math.max(0.02, finiteOr(options.lifetimeMinSec, preset.particleLifetimeSec.min));
  const lifeMax = Math.max(lifeMin, finiteOr(options.lifetimeMaxSec, preset.particleLifetimeSec.max));
  const radMin = Math.max(0.5, finiteOr(options.radiusMin, preset.particleRadius.min));
  const radMax = Math.max(radMin, finiteOr(options.radiusMax, preset.particleRadius.max));
  const colors = options.colors && options.colors.length > 0 ? options.colors : DEFAULT_PARTICLE_COLORS;
  const gravity = finiteOr(options.gravity, 220);
  const drag = clamp(finiteOr(options.drag, 0.92), 0, 1);

  const particles: ParticleDescriptor[] = [];
  for (let i = 0; i < count; i++) {
    const jitter = (rng() - 0.5) * spread;
    // Stratified base angle ensures full-circle coverage even on small counts like 6.
    const base = spread >= Math.PI * 2 - 1e-6 ? dir + (i / Math.max(1, count)) * spread : dir;
    const angle = spread >= Math.PI * 2 - 1e-6 ? base + (rng() - 0.5) * (spread / Math.max(1, count)) : dir + jitter;
    const speed = speedMin + rng() * (speedMax - speedMin);
    const lifetimeSec = lifeMin + rng() * (lifeMax - lifeMin);
    const radius = radMin + rng() * (radMax - radMin);
    const color = colors[Math.floor(rng() * colors.length) % colors.length]!;
    particles.push({
      x: ox,
      y: oy,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      radius,
      lifetimeSec,
      color,
      alpha: 1,
      gravity,
      drag,
    });
  }
  return { origin: { x: ox, y: oy }, intensity, count: particles.length, particles };
}

/* ---------- Composite Juice2D Coordinator ---------- */

export interface Juice2DOptions {
  audio?: AudioDirector;
  reducedMotion?: boolean;
  shake?: CameraShake2DOptions;
  hitStop?: HitStopControllerOptions;
  squash?: SquashStretchSpringOptions;
  flashColor?: string;
  random?: () => number;
}

export interface TriggerImpactOptions {
  x?: number;
  y?: number;
  directionRad?: number;
  spreadRad?: number;
  colors?: readonly string[];
  flash?: boolean;
  squash?: boolean;
  duckAudio?: boolean;
  particles?: boolean;
  freezeRoles?: readonly string[];
}

export interface ImpactTriggerResult {
  readonly preset: FeelPreset;
  readonly burst: ParticleBurstDescriptor | null;
}

export interface Juice2DStepSnapshot<TInput> {
  readonly hitStop: HitStopStepResult<TInput>;
  readonly camera: CameraShakeSample;
  readonly squash: SquashStretchState;
  readonly flash: HitFlashState;
  readonly reducedMotion: boolean;
}

export interface Juice2D<TInput = unknown> {
  readonly hitStop: HitStopController<TInput>;
  readonly shake: CameraShake2D;
  readonly squash: SquashStretchSpring;
  readonly flash: HitFlashTimer;
  readonly reducedMotion: boolean;
  setReducedMotion(enabled: boolean): void;
  triggerImpact(intensity: FeelIntensity, options?: TriggerImpactOptions): ImpactTriggerResult;
  step(dtSec: number): Juice2DStepSnapshot<TInput>;
  reset(): void;
}

export function createJuice2D<TInput = unknown>(options: Juice2DOptions = {}): Juice2D<TInput> {
  let reducedMotion = options.reducedMotion === true;
  const hitStop = new HitStopController<TInput>(options.hitStop);
  const shake = new CameraShake2D({ ...options.shake, reducedMotion });
  const squash = new SquashStretchSpring({ ...options.squash, reducedMotion });
  const flash = new HitFlashTimer(options.flashColor);

  return {
    hitStop,
    shake,
    squash,
    flash,
    get reducedMotion() {
      return reducedMotion;
    },
    setReducedMotion(enabled) {
      reducedMotion = enabled === true;
      shake.setReducedMotion(reducedMotion);
      squash.setReducedMotion(reducedMotion);
    },
    triggerImpact(intensity, opts = {}) {
      const preset = getFeelPreset(intensity);
      hitStop.trigger(
        preset.hitStopMs,
        opts.freezeRoles ? { freezeRoles: opts.freezeRoles } : undefined,
      );
      shake.addTrauma(preset.trauma);
      if (opts.squash !== false) {
        squash.impulse(preset.squash.x, preset.squash.y);
      }
      if (opts.flash !== false) {
        flash.trigger(preset.flashMs);
      }
      if (opts.duckAudio !== false && options.audio) {
        options.audio.duckMusic(preset.audioDuckDb, preset.audioDuckHoldSec, preset.audioDuckReleaseSec);
      }
      const burst =
        opts.particles === false
          ? null
          : createParticleBurst({
              x: opts.x ?? 0,
              y: opts.y ?? 0,
              intensity,
              reducedMotion,
              ...(opts.directionRad !== undefined ? { directionRad: opts.directionRad } : {}),
              ...(opts.spreadRad !== undefined ? { spreadRad: opts.spreadRad } : {}),
              ...(opts.colors !== undefined ? { colors: opts.colors } : {}),
              ...(options.random !== undefined ? { random: options.random } : {}),
            });
      return { preset, burst };
    },
    step(dtSec) {
      const hs = hitStop.step(dtSec);
      // Camera shake and hit flash belong to presentation/UI and always advance even during hit-stop.
      const cam = shake.step(dtSec);
      const fl = flash.step(dtSec);
      // Combat squash holds its frozen peak pose during hit-stop and springs back once combat resumes.
      const sq = hs.combatFrozen
        ? squash.getState()
        : squash.step(hs.justEnded ? hs.effectiveCombatDtSec : dtSec);
      return {
        hitStop: hs,
        camera: cam,
        squash: sq,
        flash: fl,
        reducedMotion,
      };
    },
    reset() {
      hitStop.reset();
      shake.reset();
      squash.reset();
      flash.reset();
    },
  };
}
