import * as THREE from "three";
import {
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
  readonly verticalLookBiasMeters: number;
  readonly projectedWidthRatio: number;
  readonly projectedHeightRatio: number;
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
  const recipe = resolveRecipe(recipeOrFamily);
  const canonical = normalizeCraftShotId(shotId);
  if (canonical === "opening") return recipe.cameraComposition.opening;
  if (canonical === "climax_result") return recipe.cameraComposition.climax;
  return recipe.cameraComposition.coreAction;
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
  const t = clamp(rawT, 0, 1);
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
    topRatio: clamp(overrides?.topRatio ?? base.topRatio, 0, 0.4),
    bottomRatio: clamp(overrides?.bottomRatio ?? base.bottomRatio, 0, 0.45),
    leftRatio: clamp(overrides?.leftRatio ?? base.leftRatio, 0, 0.3),
    rightRatio: clamp(overrides?.rightRatio ?? base.rightRatio, 0, 0.3),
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
  const width = Math.max(1, Number.isFinite(viewport.width) ? viewport.width : 1280);
  const height = Math.max(1, Number.isFinite(viewport.height) ? viewport.height : 720);
  const aspect = width / height;
  const isPortrait = aspect < 1;
  const safeInsets = resolveSafeInsets(aspect, viewport.safeInsets);

  const safeMinX = safeInsets.leftRatio;
  const safeMaxX = 1 - safeInsets.rightRatio;
  const safeMinY = safeInsets.topRatio;
  const safeMaxY = 1 - safeInsets.bottomRatio;
  const safeWidthRatio = Math.max(0.25, safeMaxX - safeMinX);
  const safeHeightRatio = Math.max(0.25, safeMaxY - safeMinY);

  const subjectRadius = clamp(opts?.subjectRadius ?? Math.max(0.55, shot.distance * 0.16), 0.15, 12);
  const maxOccupancy = clamp(opts?.maxSubjectOccupancy ?? 0.68, 0.3, 0.92);

  // Subtle vertical FOV comfort widening on tall portrait screens without fisheye distortion
  const portraitWeight = isPortrait ? clamp((1 - aspect) / 0.45, 0, 1) : 0;
  const effectiveFov = clamp(shot.fov + portraitWeight * 5.0, 24, 102);
  const vFovRad = (effectiveFov * Math.PI) / 180;
  const tanHalfV = Math.tan(vFovRad * 0.5);
  const tanHalfH = tanHalfV * aspect;

  // Compute exact geometric distance required so the subject diameter fits strictly inside safe box width & height
  const minDistH = (subjectRadius * 2) / Math.max(1e-4, 2 * tanHalfH * safeWidthRatio * maxOccupancy);
  const minDistV = (subjectRadius * 2) / Math.max(1e-4, 2 * tanHalfV * safeHeightRatio * maxOccupancy);
  const recipePortraitDist = shot.distance + shot.portraitPullback * portraitWeight;
  const effectiveDistance = Math.max(shot.distance, recipePortraitDist, minDistH, minDistV);
  const portraitPullbackApplied = Math.max(0, effectiveDistance - shot.distance);

  // Place subject centered vertically inside the unobstructed safe window (top HUD vs bottom touch pads)
  // Screen Y: 0=top, 1=bottom -> NDC Y: +1=top, -1=bottom
  const safeCenterScreenY = (safeMinY + safeMaxY) * 0.5;
  const targetNdcY = 1 - safeCenterScreenY * 2;
  const halfViewHeightAtSubject = effectiveDistance * tanHalfV;
  // Shifting look-target downward (negative bias) lifts the subject upward into positive NDC (above bottom controls)
  const verticalLookBiasMeters = -targetNdcY * halfViewHeightAtSubject;

  const projectedHeightRatio = clamp((subjectRadius * 2) / Math.max(1e-4, 2 * halfViewHeightAtSubject), 0, 2);
  const projectedWidthRatio = clamp(
    (subjectRadius * 2) / Math.max(1e-4, 2 * effectiveDistance * tanHalfH),
    0,
    2,
  );
  const subjectTopScreenY = safeCenterScreenY - projectedHeightRatio * 0.5;
  const subjectBottomScreenY = safeCenterScreenY + projectedHeightRatio * 0.5;
  const subjectLeftScreenX = 0.5 - projectedWidthRatio * 0.5;
  const subjectRightScreenX = 0.5 + projectedWidthRatio * 0.5;

  const insideSafeFrame =
    subjectLeftScreenX >= safeMinX - 0.005 &&
    subjectRightScreenX <= safeMaxX + 0.005 &&
    subjectTopScreenY >= safeMinY - 0.005 &&
    subjectBottomScreenY <= safeMaxY + 0.005;

  return {
    aspect: Number(aspect.toFixed(4)),
    isPortrait,
    safeInsets,
    safeRect: {
      minX: Number(safeMinX.toFixed(4)),
      maxX: Number(safeMaxX.toFixed(4)),
      minY: Number(safeMinY.toFixed(4)),
      maxY: Number(safeMaxY.toFixed(4)),
      widthRatio: Number(safeWidthRatio.toFixed(4)),
      heightRatio: Number(safeHeightRatio.toFixed(4)),
    },
    baseDistance: shot.distance,
    effectiveDistance: Number(effectiveDistance.toFixed(4)),
    portraitPullbackApplied: Number(portraitPullbackApplied.toFixed(4)),
    effectiveFov: Number(effectiveFov.toFixed(2)),
    verticalLookBiasMeters: Number(verticalLookBiasMeters.toFixed(4)),
    projectedWidthRatio: Number(projectedWidthRatio.toFixed(4)),
    projectedHeightRatio: Number(projectedHeightRatio.toFixed(4)),
    subjectNdcY: Number(targetNdcY.toFixed(4)),
    insideSafeFrame,
  };
}

function evaluateShotWorldPose(
  shot: BoundArtRecipeCameraShot,
  anchorPos: readonly [number, number, number],
  anchorHeadingRad: number,
  safeFrame: CraftSafeFrameSolution,
): {
  readonly position: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly fov: number;
} {
  const yawRad = anchorHeadingRad + (shot.yawOffsetDeg * Math.PI) / 180;
  const pitchRad = clamp((shot.pitchDeg * Math.PI) / 180, -1.35, 1.35);
  const dist = safeFrame.effectiveDistance;
  const horizDist = Math.cos(pitchRad) * dist;
  const heightScale = safeFrame.baseDistance > 1e-4 ? dist / safeFrame.baseDistance : 1;
  const camYOffset = Math.max(Math.sin(pitchRad) * dist, shot.height * (0.75 + 0.25 * heightScale));

  // Game forward is -Z at heading = 0; chase/showcase camera sits behind along +Z rotated by yawRad
  const camX = anchorPos[0] + Math.sin(yawRad) * horizDist;
  const camY = anchorPos[1] + camYOffset;
  const camZ = anchorPos[2] + Math.cos(yawRad) * horizDist;

  const lookX = anchorPos[0];
  const lookY = anchorPos[1] + Math.min(1.1, shot.height * 0.35) + safeFrame.verticalLookBiasMeters;
  const lookZ = anchorPos[2];

  return {
    position: [camX, camY, camZ],
    lookAt: [lookX, lookY, lookZ],
    fov: safeFrame.effectiveFov,
  };
}

/**
 * Deterministic 3-shot cinematic camera stager directly powered by `ArtRecipe.cameraComposition`
 * (`opening`, `core_action`, `climax_result`) with automatic desktop 16:9 / portrait 9:16 safe-frame adaptation,
 * smooth recipe-matched transition curves, micro-shake trauma, and snapshot/restore determinism.
 */
export function createCraftCameraStager(options: CraftCameraStagerOptions): CraftCameraStagerHandle {
  let recipe = resolveRecipe(options.recipe);
  const initialShot = normalizeCraftShotId(options.initialShot ?? "opening");
  const initWidth = Math.max(1, options.viewport?.width ?? 1280);
  const initHeight = Math.max(1, options.viewport?.height ?? 720);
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
      ? [options.anchor.position[0], options.anchor.position[1], options.anchor.position[2]]
      : [0, 0, 0],
    anchorHeadingRad: options.anchor?.headingRad ?? 0,
    subjectRadius: options.anchor?.subjectRadius ?? Math.max(0.65, recipe.assetFamilyConstraints.scaleUnitMeters * 0.9),
    viewportWidth: initWidth,
    viewportHeight: initHeight,
    safeInsets: resolveSafeInsets(initWidth / initHeight, options.viewport?.safeInsets),
    reducedMotion: Boolean(options.reducedMotion),
  };

  const evaluatePose = (): CraftCameraPose => {
    const rawT =
      state.transitionDurationSec <= 1e-5
        ? 1
        : clamp(state.transitionElapsedSec / state.transitionDurationSec, 0, 1);
    const blend = state.reducedMotion ? (rawT >= 0.5 ? 1 : 0) : evaluateCraftEasing(state.easing, rawT);

    const fromShotDef = resolveRecipeCameraShot(recipe, state.fromShot);
    const toShotDef = resolveRecipeCameraShot(recipe, state.targetShot);

    const vp: CraftViewportSpec = {
      width: state.viewportWidth,
      height: state.viewportHeight,
      safeInsets: state.safeInsets,
    };
    const fromSafe = computeCraftCameraSafeFrame(fromShotDef, vp, {
      subjectRadius: state.subjectRadius,
      maxSubjectOccupancy: maxOccupancy,
    });
    const toSafe = computeCraftCameraSafeFrame(toShotDef, vp, {
      subjectRadius: state.subjectRadius,
      maxSubjectOccupancy: maxOccupancy,
    });

    const fromPose = evaluateShotWorldPose(fromShotDef, state.anchorPosition, state.anchorHeadingRad, fromSafe);
    const toPose = evaluateShotWorldPose(toShotDef, state.anchorPosition, state.anchorHeadingRad, toSafe);

    const shakePower = state.reducedMotion ? 0 : state.trauma * state.trauma;
    const shakeX = shakePower > 1e-5 ? Math.sin(state.elapsedSec * 47.3) * shakePower * 0.28 : 0;
    const shakeY = shakePower > 1e-5 ? Math.cos(state.elapsedSec * 53.7) * shakePower * 0.22 : 0;
    const rollRad = shakePower > 1e-5 ? Math.sin(state.elapsedSec * 39.1) * shakePower * 0.032 : 0;

    return {
      shot: state.targetShot,
      position: [
        lerp(fromPose.position[0], toPose.position[0], blend) + shakeX,
        lerp(fromPose.position[1], toPose.position[1], blend) + shakeY,
        lerp(fromPose.position[2], toPose.position[2], blend),
      ],
      lookAt: [
        lerp(fromPose.lookAt[0], toPose.lookAt[0], blend),
        lerp(fromPose.lookAt[1], toPose.lookAt[1], blend),
        lerp(fromPose.lookAt[2], toPose.lookAt[2], blend),
      ],
      fov: lerp(fromPose.fov, toPose.fov, blend),
      rollRad,
      transitionProgress: Number(rawT.toFixed(4)),
      safeFrame: rawT >= 0.5 ? toSafe : fromSafe,
    };
  };

  return {
    setShot(shotId, opts) {
      const next = normalizeCraftShotId(shotId);
      const immediate = Boolean(opts?.immediate) || state.reducedMotion;
      const durationSec = immediate ? 0 : Math.max(0.05, opts?.durationSec ?? 0.75);
      state = {
        ...state,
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
        safeInsets: resolveSafeInsets(w / h, safeInsets),
      };
    },
    setAnchor(anchor) {
      state = {
        ...state,
        anchorPosition: [anchor.position[0], anchor.position[1], anchor.position[2]],
        anchorHeadingRad: anchor.headingRad ?? state.anchorHeadingRad,
        subjectRadius: anchor.subjectRadius ?? state.subjectRadius,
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
      const targetAspect = state.viewportWidth / state.viewportHeight;
      let projDirty = false;
      if (Math.abs(camera.aspect - targetAspect) > 1e-4) {
        camera.aspect = targetAspect;
        projDirty = true;
      }
      if (Math.abs(camera.fov - pose.fov) > 1e-3) {
        camera.fov = pose.fov;
        projDirty = true;
      }
      if (projDirty) camera.updateProjectionMatrix();
      camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
      camera.lookAt(pose.lookAt[0], pose.lookAt[1], pose.lookAt[2]);
      if (Math.abs(pose.rollRad) > 1e-5) {
        camera.rotateZ(pose.rollRad);
      }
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
    },
  };
}
