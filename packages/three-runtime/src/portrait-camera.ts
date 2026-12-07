import * as THREE from "three";

export const DEFAULT_PORTRAIT_REFERENCE_ASPECT = 16 / 9;
export const DEFAULT_MAX_PORTRAIT_FOV_DEG = 78;

export interface AspectFittedCameraDistanceOptions {
  /** Current viewport aspect ratio (`width / height`), e.g. `1280 / 720` or `390 / 844`. */
  readonly aspect: number;
  /** Camera vertical field of view in degrees (e.g. `45`). */
  readonly fovDeg: number;
  /** Base camera distance authored for landscape viewports (meters). */
  readonly baseDistance: number;
  /** Reference landscape aspect ratio where `baseDistance` was authored (default: `16 / 9`). */
  readonly referenceAspect?: number;
  /**
   * Optional explicit horizontal world span (meters) that must fit inside the horizontal frustum.
   * When provided, distance expands only as needed to fit this span (plus `margin`) at `aspect`.
   */
  readonly targetHorizontalSpan?: number;
  /** Optional explicit vertical world span (meters) that must fit inside the vertical frustum. */
  readonly targetVerticalSpan?: number;
  /** Safety margin multiplier applied to span-derived distances (default: `1.0`). */
  readonly margin?: number;
  /** Minimum returned distance in meters (default: `baseDistance`). */
  readonly minDistance?: number;
  /** Maximum returned distance cap in meters (default: `Infinity`). */
  readonly maxDistance?: number;
}

export interface PortraitAwareFovOptions {
  /** Base vertical FOV in degrees authored for landscape viewports. */
  readonly baseFovDeg: number;
  /** Current viewport aspect ratio (`width / height`), e.g. `1280 / 720` or `390 / 844`. */
  readonly aspect: number;
  /** Reference landscape aspect ratio where `baseFovDeg` was authored (default: `16 / 9`). */
  readonly referenceAspect?: number;
  /** Minimum allowed vertical FOV in degrees (default: `baseFovDeg`). */
  readonly minFovDeg?: number;
  /** Maximum allowed vertical FOV in degrees to prevent fisheye distortion (default: `78`). */
  readonly maxFovDeg?: number;
}

export interface ApplyPortraitAwareFovOptions extends Omit<PortraitAwareFovOptions, "aspect"> {
  /** Explicit viewport aspect ratio (`width / height`). Falls back to `width / height` or `camera.aspect`. */
  readonly aspect?: number;
  /** Optional viewport CSS/pixel width used when `aspect` is omitted. */
  readonly width?: number;
  /** Optional viewport CSS/pixel height used when `aspect` is omitted. */
  readonly height?: number;
}

export interface PortraitAwareFovResult {
  /** Resulting vertical FOV in degrees applied to the perspective camera. */
  readonly fovDeg: number;
  /** Effective base vertical FOV in degrees (after clamping). */
  readonly baseFovDeg: number;
  /** Effective viewport aspect ratio (`width / height`). */
  readonly aspect: number;
  /** Resulting horizontal FOV in degrees at `fovDeg` and `aspect`. */
  readonly horizontalFovDeg: number;
  /**
   * Additional distance pullback multiplier (`>= 1`) needed if `maxFovDeg` capped vertical FOV
   * expansion before matching the reference horizontal framing span.
   */
  readonly recommendedDistanceMultiplier: number;
  /** True when `aspect < 1` (portrait viewport). */
  readonly isPortrait: boolean;
}

function clampValue(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function finitePositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function finiteNonNegative(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Computes a perspective camera distance that keeps horizontal framing intact on narrow/portrait
 * viewports (such as `390x844` mobile portrait) without altering landscape (`>= referenceAspect`)
 * framing.
 */
export function computeAspectFittedCameraDistance(options: AspectFittedCameraDistanceOptions): number {
  const refAspect = Math.max(0.1, finitePositive(options.referenceAspect, DEFAULT_PORTRAIT_REFERENCE_ASPECT));
  const aspect = finitePositive(options.aspect, refAspect);
  const fovDeg = clampValue(finitePositive(options.fovDeg, 45), 1, 175);
  const baseDistance = finiteNonNegative(options.baseDistance, 0);
  const margin = finitePositive(options.margin, 1);
  const minDistance = finiteNonNegative(options.minDistance, baseDistance);
  const maxDistance =
    typeof options.maxDistance === "number" && Number.isFinite(options.maxDistance) && options.maxDistance >= minDistance
      ? options.maxDistance
      : Infinity;

  const tanHalfV = Math.tan(THREE.MathUtils.degToRad(fovDeg) * 0.5);
  const tanHalfH = tanHalfV * aspect;

  let required = baseDistance;
  const hasExplicitHorizontalSpan =
    typeof options.targetHorizontalSpan === "number" &&
    Number.isFinite(options.targetHorizontalSpan) &&
    options.targetHorizontalSpan > 0;

  if (hasExplicitHorizontalSpan) {
    const horizontalDist = (options.targetHorizontalSpan! * margin * 0.5) / tanHalfH;
    required = Math.max(required, horizontalDist);
  } else if (aspect < refAspect) {
    required = Math.max(required, baseDistance * (refAspect / aspect) * margin);
  }

  if (
    typeof options.targetVerticalSpan === "number" &&
    Number.isFinite(options.targetVerticalSpan) &&
    options.targetVerticalSpan > 0
  ) {
    const verticalDist = (options.targetVerticalSpan * margin * 0.5) / tanHalfV;
    required = Math.max(required, verticalDist);
  }

  return clampValue(required, minDistance, maxDistance);
}

/**
 * Computes portrait-aware vertical FOV that preserves landscape horizontal framing on narrower
 * viewports while respecting `maxFovDeg` (returning `recommendedDistanceMultiplier >= 1` when
 * capped so callers can combine FOV expansion with dolly pullback without fisheye distortion).
 */
export function computePortraitAwareFov(options: PortraitAwareFovOptions): PortraitAwareFovResult {
  const refAspect = Math.max(0.1, finitePositive(options.referenceAspect, DEFAULT_PORTRAIT_REFERENCE_ASPECT));
  const aspect = finitePositive(options.aspect, refAspect);
  const baseFovDeg = clampValue(finitePositive(options.baseFovDeg, 45), 1, 170);
  const minFovDeg = clampValue(finitePositive(options.minFovDeg, baseFovDeg), 1, 170);
  const maxFovDeg = clampValue(
    finitePositive(options.maxFovDeg, Math.max(minFovDeg, DEFAULT_MAX_PORTRAIT_FOV_DEG)),
    minFovDeg,
    170,
  );

  const baseTanHalfV = Math.tan(THREE.MathUtils.degToRad(baseFovDeg) * 0.5);
  let fovDeg: number;
  let recommendedDistanceMultiplier = 1;

  if (aspect >= refAspect) {
    fovDeg = clampValue(baseFovDeg, minFovDeg, maxFovDeg);
  } else {
    const desiredTanHalfV = baseTanHalfV * (refAspect / aspect);
    const uncappedFovDeg = THREE.MathUtils.radToDeg(2 * Math.atan(desiredTanHalfV));
    fovDeg = clampValue(uncappedFovDeg, minFovDeg, maxFovDeg);
    const actualTanHalfV = Math.tan(THREE.MathUtils.degToRad(fovDeg) * 0.5);
    recommendedDistanceMultiplier = Math.max(1, desiredTanHalfV / actualTanHalfV);
  }

  const appliedTanHalfV = Math.tan(THREE.MathUtils.degToRad(fovDeg) * 0.5);
  const horizontalFovDeg = THREE.MathUtils.radToDeg(2 * Math.atan(appliedTanHalfV * aspect));

  return {
    fovDeg,
    baseFovDeg,
    aspect,
    horizontalFovDeg,
    recommendedDistanceMultiplier,
    isPortrait: aspect < 1,
  };
}

/**
 * Updates a `THREE.PerspectiveCamera`'s `aspect`, portrait-aware vertical `fov`, and projection
 * matrix in one call. Landscape (`>= referenceAspect`) retains `baseFovDeg`; portrait expands
 * vertical FOV smoothly up to `maxFovDeg` and reports any remaining `recommendedDistanceMultiplier`.
 */
export function applyPortraitAwareFov(
  camera: THREE.PerspectiveCamera,
  options: ApplyPortraitAwareFovOptions,
): PortraitAwareFovResult {
  const aspect =
    typeof options.aspect === "number" && Number.isFinite(options.aspect) && options.aspect > 0
      ? options.aspect
      : typeof options.width === "number" &&
          typeof options.height === "number" &&
          Number.isFinite(options.width) &&
          Number.isFinite(options.height) &&
          options.width > 0 &&
          options.height > 0
        ? options.width / options.height
        : finitePositive(camera.aspect, DEFAULT_PORTRAIT_REFERENCE_ASPECT);

  const result = computePortraitAwareFov({
    baseFovDeg: options.baseFovDeg,
    aspect,
    ...(options.referenceAspect !== undefined ? { referenceAspect: options.referenceAspect } : {}),
    ...(options.minFovDeg !== undefined ? { minFovDeg: options.minFovDeg } : {}),
    ...(options.maxFovDeg !== undefined ? { maxFovDeg: options.maxFovDeg } : {}),
  });

  camera.aspect = result.aspect;
  camera.fov = result.fovDeg;
  camera.updateProjectionMatrix();
  return result;
}
