export interface FixedStepPresentation<T> {
  /** Advance once per completed local simulation step, not once per rendered frame. */
  capture(source: T): void;
  /** Discard the old pose when spawning, teleporting, pausing, or restoring state. */
  reset(source: T): void;
  /** Sample both the visible actor and camera from the same accumulator remainder. */
  sample(remainderSeconds: number, stepSeconds: number): Readonly<T>;
}

export function lerpPresentationValue(from: number, to: number, alpha: number): number {
  return from + (to - from) * alpha;
}

/** Blend across ±π on the short arc. Does not change simulation heading. */
export function lerpPresentationAngle(from: number, to: number, alpha: number): number {
  const delta = Math.atan2(Math.sin(to - from), Math.cos(to - from));
  return from + delta * alpha;
}

/**
 * Two detached fixed-step snapshots. No clock, simulation writes, prediction, or
 * network buffering. A render frame paints between the last two known poses.
 * Sample once per frame and share that pose across mesh, camera and linked visual effects.
 */
export function createFixedStepPresentation<T>(
  initial: T,
  snapshot: (source: T) => T,
  blend: (previous: Readonly<T>, latest: Readonly<T>, alpha: number) => T,
): FixedStepPresentation<T> {
  let latest = snapshot(initial);
  let previous = latest;
  return {
    capture(source) {
      const captured = snapshot(source);
      previous = latest;
      latest = captured;
    },
    reset(source) {
      latest = snapshot(source);
      previous = latest;
    },
    sample(remainderSeconds, stepSeconds) {
      if (!Number.isFinite(stepSeconds) || stepSeconds <= 0) {
        throw new RangeError("Fixed simulation step must be a positive finite number");
      }
      if (previous === latest) return latest;
      const alpha = Number.isFinite(remainderSeconds) ? Math.max(0, Math.min(1, remainderSeconds / stepSeconds)) : 1;
      if (alpha === 1) return latest;
      return blend(previous, latest, alpha);
    },
  };
}
