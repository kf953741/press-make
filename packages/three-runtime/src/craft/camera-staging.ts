import * as THREE from "three";
import {
  getBoundArtRecipeCameraShot,
  RUNTIME_ART_RECIPE_BINDINGS,
  type BoundArtRecipe,
  type BoundArtRecipeCameraShot,
  type BoundArtRecipeFamilyId,
} from "../look-spec-adapter.js";

export type CraftCameraShotId = "opening" | "core_action" | "climax" | "climax_result";
export type CraftCanonicalShotId = "opening" | "core_action" | "climax_result";
export type CraftCameraEasing = "cubic-in-out" | "expo-out" | "snappy-detent" | "quint-in-out" | "linear";

export interface CraftHudSafeInsets {
  readonly topRatio: number;
  readonly bottomRatio: number;
  readonly leftRatio: number;
  readonly rightRatio: number;
}

export interface CraftViewportSpec {
  readonly width: number;
  readonly height: number;
  readonly safeInsets?: Partial<CraftHudSafeInsets>;
}

export interface CraftCameraAnchor {
  readonly position: readonly [number, number, number];
  readonly headingRad?: number;
  readonly subjectRadius?: number;
}

export interface CraftSafeFrameRect {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly widthRatio: number;
  readonly heightRatio: number;
}

export interface CraftSafeFrameSolution {
  readonly aspect: number;
  readonly isPortrait: boolean;
  readonly safeInsets: CraftHudSafeInsets;
  readonly safeRect: CraftSafeFrameRect;
  readonly baseDistance: number;
  readonly effectiveDistance: number;
  readonly portraitPullbackApplied: number;
  readonly effectiveFov: number;
  readonly horizontalLookBiasMeters: number;
  readonly verticalLookBiasMeters: number;
  readonly projectedWidthRatio: number;
  readonly projectedHeightRatio: number;
  readonly subjectNdcX: number;
  readonly subjectNdcY: number;
  readonly insideSafeFrame: boolean;
}

export interface CraftCameraPose {
  readonly shot: CraftCanonicalShotId;
  readonly position: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly fov: number;
  readonly rollRad: number;
  readonly transitionProgress: number;
  readonly safeFrame: CraftSafeFrameSolution;
}

export interface CraftCameraStagerState {
  readonly fromShot: CraftCanonicalShotId;
  readonly targetShot: CraftCanonicalShotId;
  readonly easing: CraftCameraEasing;
  readonly transitionDurationSec: number;
  readonly transitionElapsedSec: number;
  readonly transitionSource?: BoundArtRecipeCameraShot;
  readonly trauma: number;
  readonly elapsedSec: number;
  readonly anchorPosition: readonly [number, number, number];
  readonly anchorHeadingRad: number;
  readonly subjectRadius: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly safeInsets: CraftHudSafeInsets;
  readonly reducedMotion: boolean;
}

export interface CraftCameraStagerOptions {
  readonly recipe: BoundArtRecipe | BoundArtRecipeFamilyId;
  readonly initialShot?: CraftCameraShotId;
  readonly viewport?: CraftViewportSpec;
  readonly anchor?: CraftCameraAnchor;
  readonly reducedMotion?: boolean;
  readonly maxSubjectOccupancy?: number;
}

export interface CraftCameraStagerHandle {
  setShot(
    shotId: CraftCameraShotId,
    opts?: { readonly durationSec?: number; readonly immediate?: boolean; readonly easing?: CraftCameraEasing },
  ): void;
  setViewport(width: number, height: number, safeInsets?: Partial<CraftHudSafeInsets>): void;
  setAnchor(anchor: CraftCameraAnchor): void;
  setRecipe(recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId): void;
  setReducedMotion(reduced: boolean): void;
  addTrauma(amount: number): void;
  step(dt: number): CraftCameraPose;
  evaluatePose(): CraftCameraPose;
  applyToCamera(camera: THREE.PerspectiveCamera, pose?: CraftCameraPose): CraftCameraPose;
  getSafeFrameReport(shotId?: CraftCameraShotId): CraftSafeFrameSolution;
  getState(): CraftCameraStagerState;
  restoreState(state: CraftCameraStagerState): void;
}

const DEFAULT_LANDSCAPE_INSETS: CraftHudSafeInsets = {
  topRatio: 0.11,
  bottomRatio: 0.08,
  leftRatio: 0.05,
  rightRatio: 0.05,
};

const DEFAULT_PORTRAIT_INSETS: CraftHudSafeInsets = {
  topRatio: 0.14,
  bottomRatio: 0.24,
  leftRatio: 0.07,
  rightRatio: 0.07,
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function viewportAspect(width: number, height: number): number {
  return clamp(Math.max(1, finiteOr(width, 1280)) / Math.max(1, finiteOr(height, 720)), 0.05, 20);
}

export function normalizeCraftShotId(shotId: CraftCameraShotId): CraftCanonicalShotId {
  if (shotId === "climax" || shotId === "climax_result") return "climax_result";
  if (shotId === "opening") return "opening";
  return "core_action";
}

function resolveRecipe(recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId): BoundArtRecipe {
  return typeof recipeOrFamily === "string" ? RUNTIME_ART_RECIPE_BINDINGS[recipeOrFamily] : recipeOrFamily;
}

export function resolveRecipeCameraShot(
  recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId,
  shotId: CraftCameraShotId,
): BoundArtRecipeCameraShot {
  return getBoundArtRecipeCameraShot(recipeOrFamily, shotId);
}

function defaultEasingForRecipe(recipe: BoundArtRecipe): CraftCameraEasing {
  switch (recipe.motionAndAudioCues.primaryImpulseCurve) {
    case "snappy-arcade":
      return "expo-out";
    case "escapement-step":
      return "snappy-detent";
    case "cinematic-swell":
      return "quint-in-out";
    default:
      return "cubic-in-out";
  }
}

export function evaluateCraftEasing(easing: CraftCameraEasing, rawT: number): number {
  const t = clamp(finiteOr(rawT, 0), 0, 1);
  switch (easing) {
    case "linear":
      return t;
    case "expo-out":
      return t >= 1 ? 1 : 1 - Math.pow(2, -9 * t);
    case "snappy-detent": {
      const p = 1 - Math.pow(1 - t, 3);
      return clamp(p + Math.sin(t * Math.PI) * 0.04 * (1 - t), 0, 1);
    }
    case "quint-in-out":
      return t < 0.5 ? 16 * t * t * t * t * t : 1 - Math.pow(-2 * t + 2, 5) / 2;
    default:
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }
}

function resolveSafeInsets(aspect: number, overrides?: Partial<CraftHudSafeInsets>): CraftHudSafeInsets {
  const base = aspect < 1 ? DEFAULT_PORTRAIT_INSETS : DEFAULT_LANDSCAPE_INSETS;
  return {
    topRatio: clamp(finiteOr(overrides?.topRatio, base.topRatio), 0, 0.4),
    bottomRatio: clamp(finiteOr(overrides?.bottomRatio, base.bottomRatio), 0, 0.45),
    leftRatio: clamp(finiteOr(overrides?.leftRatio, base.leftRatio), 0, 0.3),
    rightRatio: clamp(finiteOr(overrides?.rightRatio, base.rightRatio), 0, 0.3),
  };
}

/**
 * Pure deterministic desktop (16:9) & portrait mobile (9:16) safe-frame framing solver.
 * Automatically computes portrait pullback and vertical look-target bias so the focal subject
 * stays unclipped and unobstructed between top HUD bars and bottom mobile touch controls.
 */
export function computeCraftCameraSafeFrame(
  shot: BoundArtRecipeCameraShot,
  viewport: CraftViewportSpec,
  opts?: { readonly subjectRadius?: number; readonly maxSubjectOccupancy?: number },
): CraftSafeFrameSolution {
  const aspect = viewportAspect(viewport.width, viewport.height);
  const isPortrait = aspect < 1;
  const safeInsets = resolveSafeInsets(aspect, viewport.safeInsets);
  const minX = safeInsets.leftRatio;
  const maxX = 1 - safeInsets.rightRatio;
  const minY = safeInsets.topRatio;
  const maxY = 1 - safeInsets.bottomRatio;
  const widthRatio = maxX - minX;
  const heightRatio = maxY - minY;
  const subjectNdcX = minX + maxX - 1;
  const subjectNdcY = 1 - minY - maxY;

  const baseDistance = clamp(finiteOr(shot.distance, 4), 0.1, 1e6);
  const radius = clamp(finiteOr(opts?.subjectRadius, Math.max(0.55, baseDistance * 0.16)), 0.15, 12);
  const occupancy = clamp(finiteOr(opts?.maxSubjectOccupancy, 0.68), 0.3, 0.92);
  const portraitWeight = clamp((1 - aspect) / 0.45, 0, 1);
  const effectiveFov = clamp(finiteOr(shot.fov, 50) + portraitWeight * 5, 24, 102);
  const tanV = Math.tan(effectiveFov * Math.PI / 360);
  const tanH = tanV * aspect;

  // The subject is a sphere. Each inset defines a plane through the camera, and
  // its perpendicular distance from the subject center must be at least one radius.
  const minDepth = (centerNdc: number, span: number, tangent: number): number => {
    const halfSpan = span * occupancy;
    return radius * Math.hypot(1, (Math.abs(centerNdc) + halfSpan) * tangent) / (halfSpan * tangent);
  };
  const portraitDistance = baseDistance + clamp(finiteOr(shot.portraitPullback, 0), 0, 1e6) * portraitWeight;
  const effectiveDistance = Math.max(
    portraitDistance,
    minDepth(subjectNdcX, widthRatio, tanH),
    minDepth(subjectNdcY, heightRatio, tanV),
  );
  const centerX = subjectNdcX * effectiveDistance * tanH;
  const centerY = subjectNdcY * effectiveDistance * tanV;

  const projectedExtent = (offset: number, tangent: number): readonly [number, number] => {
    const denominator = (effectiveDistance ** 2 - radius ** 2) * tangent;
    const center = offset * effectiveDistance;
    const extent = radius * Math.sqrt(effectiveDistance ** 2 + offset ** 2 - radius ** 2);
    return [(center - extent) / denominator, (center + extent) / denominator];
  };
  const [left, right] = projectedExtent(centerX, tanH);
  const [bottom, top] = projectedExtent(centerY, tanV);

  return {
    aspect,
    isPortrait,
    safeInsets,
    safeRect: { minX, maxX, minY, maxY, widthRatio, heightRatio },
    baseDistance,
    effectiveDistance,
    portraitPullbackApplied: effectiveDistance - baseDistance,
    effectiveFov,
    horizontalLookBiasMeters: -centerX,
    verticalLookBiasMeters: -centerY,
    projectedWidthRatio: (right - left) / 2,
    projectedHeightRatio: (top - bottom) / 2,
    subjectNdcX,
    subjectNdcY,
    insideSafeFrame: (left + 1) / 2 >= minX && (right + 1) / 2 <= maxX &&
      (1 - top) / 2 >= minY && (1 - bottom) / 2 <= maxY,
  };
}

function blendShots(
  from: BoundArtRecipeCameraShot,
  to: BoundArtRecipeCameraShot,
  t: number,
): BoundArtRecipeCameraShot {
  if (t <= 0) return from;
  if (t >= 1) return to;
  const yaw = finiteOr(from.yawOffsetDeg, 0) % 360;
  const targetYaw = finiteOr(to.yawOffsetDeg, 0) % 360;
  const dyaw = ((targetYaw - yaw + 540) % 360 + 360) % 360 - 180;
  return {
    ...to,
    yawOffsetDeg: yaw + dyaw * t,
    distance: lerp(finiteOr(from.distance, 4), finiteOr(to.distance, 4), t),
    height: lerp(finiteOr(from.height, 0), finiteOr(to.height, 0), t),
    pitchDeg: lerp(finiteOr(from.pitchDeg, 0), finiteOr(to.pitchDeg, 0), t),
    fov: lerp(finiteOr(from.fov, 50), finiteOr(to.fov, 50), t),
    portraitPullback: lerp(finiteOr(from.portraitPullback, 0), finiteOr(to.portraitPullback, 0), t),
  };
}

function evaluateShotWorldPose(
  shot: BoundArtRecipeCameraShot,
  anchor: readonly [number, number, number],
  yawRad: number,
  pitchShake: number,
  rollRad: number,
  safeFrame: CraftSafeFrameSolution,
): Pick<CraftCameraPose, "position" | "lookAt"> {
  const yaw = yawRad + (finiteOr(shot.yawOffsetDeg, 0) % 360) * Math.PI / 180;
  const pitch = finiteOr(shot.pitchDeg, 0) * Math.PI / 180;
  const height = clamp(finiteOr(shot.height, 0), -safeFrame.baseDistance, safeFrame.baseDistance);
  const authoredPitch = Math.max(pitch, Math.atan2(height, safeFrame.baseDistance));
  const elevation = clamp(authoredPitch + pitchShake, -1.35, 1.35);
  const backward = new THREE.Vector3(
    Math.sin(yaw) * Math.cos(elevation),
    Math.sin(elevation),
    Math.cos(yaw) * Math.cos(elevation),
  );
  return frameCraftCameraAtAnchor(anchor, backward, safeFrame, rollRad);
}

/** Positions a camera along an existing viewing direction while preserving the solved safe frame. */
export function frameCraftCameraAtAnchor(
  anchor: readonly [number, number, number],
  backward: THREE.Vector3,
  safeFrame: CraftSafeFrameSolution,
  rollRad = 0,
): Pick<CraftCameraPose, "position" | "lookAt"> {
  if (backward.lengthSq() === 0) backward.set(0, 0, 1);
  backward.normalize();
  const right = new THREE.Vector3(backward.z, 0, -backward.x).normalize();
  if (right.lengthSq() === 0) right.set(1, 0, 0);
  const up = backward.clone().cross(right);
  right.applyAxisAngle(backward, rollRad);
  up.applyAxisAngle(backward, rollRad);

  // Translate the full camera rig in its screen plane. Tilting just the look
  // target changes the subject depth and invalidates the computed bounds.
  const lookAt = new THREE.Vector3(...anchor)
    .addScaledVector(right, safeFrame.horizontalLookBiasMeters)
    .addScaledVector(up, safeFrame.verticalLookBiasMeters);
  const position = lookAt.clone().addScaledVector(backward, safeFrame.effectiveDistance);
  return { position: position.toArray(), lookAt: lookAt.toArray() };
}

/**
 * Deterministic 3-shot cinematic camera stager directly powered by `ArtRecipe.cameraComposition`
 * (`opening`, `core_action`, `climax_result`) with automatic desktop 16:9 / portrait 9:16 safe-frame adaptation,
 * smooth recipe-matched transition curves, micro-shake trauma, and snapshot/restore determinism.
 */
export function createCraftCameraStager(options: CraftCameraStagerOptions): CraftCameraStagerHandle {
  let recipe = resolveRecipe(options.recipe);
  const initialShot = normalizeCraftShotId(options.initialShot ?? "opening");
  const initWidth = Math.max(1, finiteOr(options.viewport?.width, 1280));
  const initHeight = Math.max(1, finiteOr(options.viewport?.height, 720));
  const maxOccupancy = options.maxSubjectOccupancy ?? 0.68;

  let state: CraftCameraStagerState = {
    fromShot: initialShot,
    targetShot: initialShot,
    easing: defaultEasingForRecipe(recipe),
    transitionDurationSec: 0.75,
    transitionElapsedSec: 0.75,
    trauma: 0,
    elapsedSec: 0,
    anchorPosition: options.anchor?.position
      ? options.anchor.position.map((value) => clamp(finiteOr(value, 0), -1e9, 1e9)) as [number, number, number]
      : [0, 0, 0],
    anchorHeadingRad: finiteOr(options.anchor?.headingRad, 0),
    subjectRadius: options.anchor?.subjectRadius ?? Math.max(0.65, recipe.assetFamilyConstraints.scaleUnitMeters * 0.9),
    viewportWidth: initWidth,
    viewportHeight: initHeight,
    safeInsets: resolveSafeInsets(viewportAspect(initWidth, initHeight), options.viewport?.safeInsets),
    reducedMotion: Boolean(options.reducedMotion),
  };

  const transitionProgress = () => state.transitionDurationSec <= 1e-5
    ? 1
    : clamp(state.transitionElapsedSec / state.transitionDurationSec, 0, 1);

  const currentShot = (progress: number): BoundArtRecipeCameraShot => blendShots(
    state.transitionSource ?? resolveRecipeCameraShot(recipe, state.fromShot),
    resolveRecipeCameraShot(recipe, state.targetShot),
    state.reducedMotion ? Number(progress >= 0.5) : evaluateCraftEasing(state.easing, progress),
  );

  const evaluatePose = (): CraftCameraPose => {
    const progress = transitionProgress();
    const shot = currentShot(progress);
    const safeFrame = computeCraftCameraSafeFrame(shot, {
      width: state.viewportWidth,
      height: state.viewportHeight,
      safeInsets: state.safeInsets,
    }, { subjectRadius: state.subjectRadius, maxSubjectOccupancy: maxOccupancy });

    const shakePower = state.reducedMotion ? 0 : state.trauma * state.trauma;
    const yawShake = Math.sin(state.elapsedSec * 47.3) * shakePower * 0.035;
    const pitchShake = Math.cos(state.elapsedSec * 53.7) * shakePower * 0.028;
    const rollRad = shakePower > 0 ? Math.sin(state.elapsedSec * 39.1) * shakePower * 0.032 : 0;
    const yaw = state.anchorHeadingRad % (Math.PI * 2) + yawShake;
    const pose = evaluateShotWorldPose(shot, state.anchorPosition, yaw, pitchShake, rollRad, safeFrame);
    return {
      ...pose,
      shot: state.targetShot,
      fov: safeFrame.effectiveFov,
      rollRad,
      transitionProgress: progress,
      safeFrame,
    };
  };

  return {
    setShot(shotId, opts) {
      const next = normalizeCraftShotId(shotId);
      const immediate = Boolean(opts?.immediate) || state.reducedMotion;
      if (next === state.targetShot && !immediate) return;
      const durationSec = immediate ? 0 : Math.max(0.05, finiteOr(opts?.durationSec, 0.75));
      const progress = transitionProgress();
      const transitionSource = !immediate && progress < 1 ? currentShot(progress) : undefined;
      const { transitionSource: _previousSource, ...baseState } = state;
      state = {
        ...baseState,
        ...(transitionSource ? { transitionSource } : {}),
        fromShot: immediate ? next : state.targetShot,
        targetShot: next,
        easing: opts?.easing ?? defaultEasingForRecipe(recipe),
        transitionDurationSec: durationSec,
        transitionElapsedSec: immediate ? durationSec : 0,
      };
    },
    setViewport(width, height, safeInsets) {
      const w = Math.max(1, Number.isFinite(width) ? width : state.viewportWidth);
      const h = Math.max(1, Number.isFinite(height) ? height : state.viewportHeight);
      state = {
        ...state,
        viewportWidth: w,
        viewportHeight: h,
        safeInsets: resolveSafeInsets(viewportAspect(w, h), safeInsets),
      };
    },
    setAnchor(anchor) {
      state = {
        ...state,
        anchorPosition: anchor.position.map((value, index) =>
          clamp(finiteOr(value, state.anchorPosition[index]!), -1e9, 1e9),
        ) as [number, number, number],
        anchorHeadingRad: finiteOr(anchor.headingRad, state.anchorHeadingRad),
        subjectRadius: finiteOr(anchor.subjectRadius, state.subjectRadius),
      };
    },
    setRecipe(nextRecipeOrFamily) {
      recipe = resolveRecipe(nextRecipeOrFamily);
    },
    setReducedMotion(reduced) {
      state = {
        ...state,
        reducedMotion: Boolean(reduced),
        ...(reduced ? { trauma: 0 } : {}),
      };
    },
    addTrauma(amount) {
      if (!Number.isFinite(amount) || amount <= 0) return;
      if (state.reducedMotion) return;
      state = {
        ...state,
        trauma: clamp(state.trauma + amount, 0, 1),
      };
    },
    step(dt) {
      const clampedDt = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.25);
      state = {
        ...state,
        elapsedSec: state.elapsedSec + clampedDt,
        transitionElapsedSec: Math.min(state.transitionDurationSec, state.transitionElapsedSec + clampedDt),
        trauma: Math.max(0, state.trauma - clampedDt * 1.65),
      };
      return evaluatePose();
    },
    evaluatePose,
    applyToCamera(camera, precomputedPose) {
      const pose = precomputedPose ?? evaluatePose();
      const targetAspect = pose.safeFrame.aspect;
      let projDirty = false;
      if (camera.aspect !== targetAspect) {
        camera.aspect = targetAspect;
        projDirty = true;
      }
      if (camera.fov !== pose.fov) {
        camera.fov = pose.fov;
        projDirty = true;
      }
      if (projDirty) camera.updateProjectionMatrix();
      camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
      camera.lookAt(pose.lookAt[0], pose.lookAt[1], pose.lookAt[2]);
      if (pose.rollRad !== 0) {
        camera.rotateZ(pose.rollRad);
      }
      camera.updateMatrixWorld();
      return pose;
    },
    getSafeFrameReport(shotId) {
      const shot = resolveRecipeCameraShot(recipe, shotId ?? state.targetShot);
      return computeCraftCameraSafeFrame(
        shot,
        {
          width: state.viewportWidth,
          height: state.viewportHeight,
          safeInsets: state.safeInsets,
        },
        {
          subjectRadius: state.subjectRadius,
          maxSubjectOccupancy: maxOccupancy,
        },
      );
    },
    getState() {
      return structuredClone(state);
    },
    restoreState(nextState) {
      state = structuredClone(nextState);
      state = {
        ...state,
        elapsedSec: Math.max(0, finiteOr(state.elapsedSec, 0)),
        trauma: clamp(finiteOr(state.trauma, 0), 0, 1),
        transitionDurationSec: Math.max(0, finiteOr(state.transitionDurationSec, 0)),
        transitionElapsedSec: Math.max(0, finiteOr(state.transitionElapsedSec, 0)),
        anchorPosition: state.anchorPosition.map((value) => clamp(finiteOr(value, 0), -1e9, 1e9)) as [number, number, number],
        anchorHeadingRad: finiteOr(state.anchorHeadingRad, 0),
      };
    },
  };
}
