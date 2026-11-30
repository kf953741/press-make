import { PressMakeGameSdkError } from "./errors.js";

const TWO_PI = Math.PI * 2;

export type SmootherMode = "interpolate" | "damped";

export interface SmootherSample {
  x: number;
  y: number;
  z?: number;
  angle?: number;
  scalars?: Readonly<Record<string, number>>;
  timestampMs: number;
}

export interface SmoothedState {
  x: number;
  y: number;
  z?: number;
  angle?: number;
  scalars?: Record<string, number>;
  timestampMs: number;
  snapped: boolean;
}

export interface SmootherOptions {
  mode?: SmootherMode;
  /** Buffer render delay for "interpolate" mode in ms (default: 100). */
  interpolationDelayMs?: number;
  /** Max linear extrapolation window in ms when packets arrive late (default: 150). */
  maxExtrapolationMs?: number;
  /** Exponential smoothing half-life for "damped" mode in ms (default: 80). */
  halfLifeMs?: number;
  /** Snap directly instead of smoothing if Euclidean jump >= snapDistance (default: Infinity). */
  snapDistance?: number;
  /** Max buffered snapshots in "interpolate" mode (default: 32). */
  maxBufferSize?: number;
}

/** Normalizes any angle in radians into (-PI, PI]. */
export function wrapAngle(rad: number): number {
  let a = ((rad + Math.PI) % TWO_PI + TWO_PI) % TWO_PI - Math.PI;
  if (a <= -Math.PI) a += TWO_PI;
  return a;
}

/** Computes the signed shortest angular delta from `from` to `to` in (-PI, PI]. */
export function wrapAngleDelta(from: number, to: number): number {
  return wrapAngle(to - from);
}

/** Interpolates between two angles along the shortest arc. */
export function lerpAngle(from: number, to: number, t: number): number {
  return wrapAngle(from + wrapAngleDelta(from, to) * t);
}

function distance3d(a: SmootherSample, b: SmootherSample): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = (b.z ?? 0) - (a.z ?? 0);
  return Math.hypot(dx, dy, dz);
}

function cloneSample(s: SmootherSample): SmootherSample {
  return {
    x: s.x,
    y: s.y,
    timestampMs: s.timestampMs,
    ...(s.z !== undefined ? { z: s.z } : {}),
    ...(s.angle !== undefined ? { angle: wrapAngle(s.angle) } : {}),
    ...(s.scalars !== undefined ? { scalars: { ...s.scalars } } : {}),
  };
}

function toState(s: SmootherSample, timestampMs: number, snapped: boolean): SmoothedState {
  return {
    x: s.x,
    y: s.y,
    timestampMs,
    snapped,
    ...(s.z !== undefined ? { z: s.z } : {}),
    ...(s.angle !== undefined ? { angle: wrapAngle(s.angle) } : {}),
    ...(s.scalars !== undefined ? { scalars: { ...s.scalars } } : {}),
  };
}

function interpolatePair(
  a: SmootherSample,
  b: SmootherSample,
  t: number,
  renderTimeMs: number,
): SmoothedState {
  const x = a.x + (b.x - a.x) * t;
  const y = a.y + (b.y - a.y) * t;
  const hasZ = a.z !== undefined || b.z !== undefined;
  const z = hasZ ? (a.z ?? 0) + ((b.z ?? 0) - (a.z ?? 0)) * t : undefined;
  const hasAngle = a.angle !== undefined || b.angle !== undefined;
  const angle = hasAngle ? lerpAngle(a.angle ?? 0, b.angle ?? 0, t) : undefined;

  let scalars: Record<string, number> | undefined;
  if (a.scalars !== undefined || b.scalars !== undefined) {
    scalars = {};
    const keys = new Set<string>([
      ...Object.keys(a.scalars ?? {}),
      ...Object.keys(b.scalars ?? {}),
    ]);
    for (const k of keys) {
      const av = a.scalars?.[k] ?? b.scalars?.[k] ?? 0;
      const bv = b.scalars?.[k] ?? a.scalars?.[k] ?? 0;
      scalars[k] = av + (bv - av) * t;
    }
  }

  return {
    x,
    y,
    timestampMs: renderTimeMs,
    snapped: false,
    ...(z !== undefined ? { z } : {}),
    ...(angle !== undefined ? { angle } : {}),
    ...(scalars !== undefined ? { scalars } : {}),
  };
}

export class Smoother {
  readonly mode: SmootherMode;
  private readonly interpolationDelayMs: number;
  private readonly maxExtrapolationMs: number;
  private readonly halfLifeMs: number;
  private readonly snapDistance: number;
  private readonly maxBufferSize: number;

  private buffer: SmootherSample[] = [];
  private dampedCurrent: SmootherSample | null = null;
  private dampedTarget: SmootherSample | null = null;
  private pendingSnap = false;

  constructor(options?: SmootherOptions) {
    this.mode = options?.mode ?? "interpolate";
    this.interpolationDelayMs = options?.interpolationDelayMs ?? 100;
    this.maxExtrapolationMs = options?.maxExtrapolationMs ?? 150;
    this.halfLifeMs = options?.halfLifeMs ?? 80;
    this.snapDistance = options?.snapDistance ?? Number.POSITIVE_INFINITY;
    this.maxBufferSize = options?.maxBufferSize ?? 32;

    if (!Number.isFinite(this.interpolationDelayMs) || this.interpolationDelayMs < 0) {
      throw new PressMakeGameSdkError("invalid_option", "interpolationDelayMs must be >= 0");
    }
    if (!Number.isFinite(this.halfLifeMs) || this.halfLifeMs <= 0) {
      throw new PressMakeGameSdkError("invalid_option", "halfLifeMs must be > 0");
    }
    if (!Number.isInteger(this.maxBufferSize) || this.maxBufferSize < 2) {
      throw new PressMakeGameSdkError("invalid_option", "maxBufferSize must be an integer >= 2");
    }
  }

  push(sample: SmootherSample): void {
    if (
      !Number.isFinite(sample.x) ||
      !Number.isFinite(sample.y) ||
      !Number.isFinite(sample.timestampMs)
    ) {
      throw new PressMakeGameSdkError("invalid_option", "Smoother sample x, y, timestampMs must be finite");
    }
    const clean = cloneSample(sample);

    if (this.mode === "damped") {
      if (!this.dampedCurrent) {
        this.dampedCurrent = cloneSample(clean);
        this.dampedTarget = cloneSample(clean);
        this.pendingSnap = true;
      } else {
        const dist = distance3d(this.dampedCurrent, clean);
        if (dist >= this.snapDistance) {
          this.dampedCurrent = cloneSample(clean);
          this.dampedTarget = cloneSample(clean);
          this.pendingSnap = true;
        } else {
          this.dampedTarget = clean;
          this.pendingSnap = false;
        }
      }
      return;
    }

    const last = this.buffer[this.buffer.length - 1];
    if (last && clean.timestampMs < last.timestampMs) {
      // Ignore stale out-of-order snapshot older than latest buffer head.
      return;
    }
    if (last && clean.timestampMs === last.timestampMs) {
      this.buffer[this.buffer.length - 1] = clean;
      return;
    }
    if (last && distance3d(last, clean) >= this.snapDistance) {
      this.buffer = [clean];
      this.pendingSnap = true;
      return;
    }
    this.buffer.push(clean);
    if (this.buffer.length > this.maxBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.maxBufferSize);
    }
  }

  sample(nowMs: number): SmoothedState | null {
    if (!Number.isFinite(nowMs)) {
      throw new PressMakeGameSdkError("invalid_option", "nowMs must be finite");
    }
    if (this.mode === "damped") {
      return this.sampleDamped(nowMs);
    }
    return this.sampleInterpolated(nowMs);
  }

  getLatest(): SmootherSample | null {
    if (this.mode === "damped") {
      return this.dampedTarget ? cloneSample(this.dampedTarget) : null;
    }
    const last = this.buffer[this.buffer.length - 1];
    return last ? cloneSample(last) : null;
  }

  reset(initial?: SmootherSample): void {
    this.buffer = [];
    this.dampedCurrent = null;
    this.dampedTarget = null;
    this.pendingSnap = false;
    if (initial) {
      this.push(initial);
    }
  }

  private sampleDamped(nowMs: number): SmoothedState | null {
    if (!this.dampedCurrent || !this.dampedTarget) return null;
    const snapped = this.pendingSnap;
    this.pendingSnap = false;
    const dt = Math.max(0, nowMs - this.dampedCurrent.timestampMs);
    if (dt === 0 || snapped) {
      this.dampedCurrent = { ...this.dampedCurrent, timestampMs: nowMs };
      return toState(this.dampedCurrent, nowMs, snapped);
    }
    const alpha = 1 - Math.pow(0.5, dt / this.halfLifeMs);
    const next = interpolatePair(this.dampedCurrent, this.dampedTarget, alpha, nowMs);
    this.dampedCurrent = {
      x: next.x,
      y: next.y,
      timestampMs: nowMs,
      ...(next.z !== undefined ? { z: next.z } : {}),
      ...(next.angle !== undefined ? { angle: next.angle } : {}),
      ...(next.scalars !== undefined ? { scalars: { ...next.scalars } } : {}),
    };
    return next;
  }

  private sampleInterpolated(nowMs: number): SmoothedState | null {
    if (this.buffer.length === 0) return null;
    const snapped = this.pendingSnap;
    this.pendingSnap = false;
    const renderTime = nowMs - this.interpolationDelayMs;
    const first = this.buffer[0]!;
    if (this.buffer.length === 1 || renderTime <= first.timestampMs) {
      return toState(first, renderTime, snapped);
    }
    const last = this.buffer[this.buffer.length - 1]!;
    if (renderTime >= last.timestampMs) {
      const prev = this.buffer[this.buffer.length - 2]!;
      const span = last.timestampMs - prev.timestampMs;
      const extraMs = Math.min(renderTime - last.timestampMs, this.maxExtrapolationMs);
      if (span > 0 && extraMs > 0 && distance3d(prev, last) < this.snapDistance) {
        const t = 1 + extraMs / span;
        return interpolatePair(prev, last, t, renderTime);
      }
      return toState(last, renderTime, snapped);
    }

    for (let i = 0; i < this.buffer.length - 1; i++) {
      const a = this.buffer[i]!;
      const b = this.buffer[i + 1]!;
      if (renderTime >= a.timestampMs && renderTime <= b.timestampMs) {
        if (distance3d(a, b) >= this.snapDistance) {
          return toState(b, renderTime, true);
        }
        const span = b.timestampMs - a.timestampMs;
        const t = span > 0 ? (renderTime - a.timestampMs) / span : 1;
        return interpolatePair(a, b, t, renderTime);
      }
    }
    return toState(last, renderTime, snapped);
  }
}
