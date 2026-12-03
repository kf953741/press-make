import * as THREE from "three";
import { ContactBus } from "./contact-bus.js";
import type { TerrainSampler } from "./physics.js";

export type FollowCameraFraming = "standard" | "low-three-quarter-drift";

export interface FollowCameraOptions {
  distance?: number;
  height?: number;
  lookAhead?: number;
  baseFov?: number;
  maxBoostFov?: number;
  terrainClearance?: number;
  reducedMotion?: boolean;
  /** Camera framing profile: "standard" (default) or Route B style "low-three-quarter-drift". */
  framing?: FollowCameraFraming;
  /** Maximum lateral drift swing in meters for "low-three-quarter-drift" framing. */
  driftLateralOffset?: number;
  /** Boost FOV kick in degrees (+6..10° default 8°) for "low-three-quarter-drift" framing. */
  boostFovKick?: number;
  /** Extra chase pullback in meters applied automatically when camera.aspect < 1. */
  portraitPullback?: number;
}

export type FollowCamera3COptions = FollowCameraOptions;

export interface CameraTargetState {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly heading: number;
  readonly speed: number;
  readonly carveAngle: number;
  readonly boosting: boolean;
  /** Optional signed drift slip (-1..1 or radians); falls back to carveAngle when omitted. */
  readonly slip?: number;
  /** Optional continuous boost intensity (0..1); combines with boosting boolean. */
  readonly boost?: number;
}

export interface Camera3CTelemetry {
  readonly occluded: boolean;
  readonly fov: number;
  readonly clearanceMeters: number;
  readonly framing?: FollowCameraFraming;
  readonly rollRad?: number;
  readonly portraitPullback?: number;
  readonly lateralOffset?: number;
}

export interface FollowCamera3C {
  update(target: CameraTargetState, dt: number): Camera3CTelemetry;
  triggerImpulse(amount: number): void;
  setReducedMotion(reduced: boolean): void;
  setFraming(framing: FollowCameraFraming): void;
  setTerrain(sampler: TerrainSampler): void;
  reset(target: CameraTargetState): void;
  getTelemetry(): Camera3CTelemetry;
  dispose(): void;
}

export type FollowCamera3CHandle = FollowCamera3C;

export interface ObjectiveGuideViewport {
  readonly width: number;
  readonly height: number;
  /** CSS pixels reserved around controls, HUD and device safe areas, including marker half-size. */
  readonly insets?: { left?: number; top?: number; right?: number; bottom?: number };
}

export interface ObjectiveGuidePoint {
  readonly x: number;
  readonly y: number;
  readonly onScreen: boolean;
  readonly behindCamera: boolean;
  /** Screen-space direction (positive y is down), independent of where the marker is clamped. */
  readonly directionX: number;
  readonly directionY: number;
}

export type ObjectiveGuideLayout = Partial<Record<"top" | "bottom" | "left" | "right",
  readonly Pick<Element, "getBoundingClientRect">[]>>;

/**
 * Read a canvas and real HUD/control bounds in CSS pixels, independently of DPR.
 * Register visible overlays by the edge they reserve. Call after layout changes,
 * not on every simulation frame; pass a new layout when overlays show or hide.
 */
export function measureObjectiveGuideViewport(
  canvas: Pick<Element, "getBoundingClientRect">,
  reserved: ObjectiveGuideLayout = {},
  markerPadding: ObjectiveGuideViewport["insets"] = {},
): ObjectiveGuideViewport {
  const rect = canvas.getBoundingClientRect();
  const edges = ["top", "bottom", "left", "right"] as const;
  const insets = { top: 0, bottom: 0, left: 0, right: 0 };
  for (const edge of edges) {
    const padding = markerPadding[edge];
    const markerExtent = typeof padding === "number" && Number.isFinite(padding) ? Math.max(0, padding) : 0;
    let covered = 0;
    for (const element of reserved[edge] ?? []) {
      const bounds = element.getBoundingClientRect();
      if (Math.min(bounds.right, rect.right) <= Math.max(bounds.left, rect.left)
        || Math.min(bounds.bottom, rect.bottom) <= Math.max(bounds.top, rect.top)) continue;
      const depth = edge === "top" ? Math.min(bounds.bottom, rect.bottom) - rect.top
        : edge === "bottom" ? rect.bottom - Math.max(bounds.top, rect.top)
          : edge === "left" ? Math.min(bounds.right, rect.right) - rect.left
            : rect.right - Math.max(bounds.left, rect.left);
      if (Number.isFinite(depth)) covered = Math.max(covered, depth);
    }
    insets[edge] = covered + markerExtent;
  }
  return { width: rect.width, height: rect.height, insets };
}

/** Keep a next-objective marker readable without overriding the chosen gameplay camera. */
export function createObjectiveScreenGuide(camera: THREE.Camera) {
  const view = new THREE.Vector3();
  const ndc = new THREE.Vector3();
  return (target: THREE.Vector3, viewport: ObjectiveGuideViewport): ObjectiveGuidePoint | null => {
    const { width, height, insets } = viewport;
    if (![width, height, target.x, target.y, target.z].every(Number.isFinite) || width < 1 || height < 1) return null;
    const pad = (value: number | undefined) =>
      typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
    const left = pad(insets?.left), right = width - pad(insets?.right);
    const top = pad(insets?.top), bottom = height - pad(insets?.bottom);
    // A short embedded canvas can have controls taking over half its height.
    // Never clamp individual insets and silently put the guide onto those controls.
    if (right - left < 1 || bottom - top < 1) return null;
    const centerX = (left + right) / 2, centerY = (top + bottom) / 2;
    camera.updateWorldMatrix(true, false);
    view.copy(target).applyMatrix4(camera.matrixWorldInverse);
    const behindCamera = view.z >= 0;
    ndc.copy(view).applyMatrix4(camera.projectionMatrix);
    const x = (ndc.x + 1) * width * 0.5;
    const y = (1 - ndc.y) * height * 0.5;
    const nearClip = camera.coordinateSystem === THREE.WebGPUCoordinateSystem ? 0 : -1;
    if (!behindCamera && ndc.z >= nearClip && ndc.z <= 1 && x >= left && x <= right && y >= top && y <= bottom) {
      return { x, y, onScreen: true, behindCamera: false, directionX: 0, directionY: 0 };
    }

    // In perspective, NDC swaps sides when clip-w turns negative. Use view
    // coordinates for a target behind the player so its arrow doesn't flip.
    const dx = behindCamera || !Number.isFinite(x)
      ? view.x * camera.projectionMatrix.elements[0]! * width : x - centerX;
    const dy = behindCamera || !Number.isFinite(y)
      ? -view.y * camera.projectionMatrix.elements[5]! * height : y - centerY;
    const len = Math.hypot(dx, dy);
    if (!Number.isFinite(len)) return null;
    const directionX = len > 1e-8 ? dx / len : 0;
    const directionY = len > 1e-8 ? dy / len : behindCamera ? 1 : -1;
    const reach = Math.min(
      directionX > 0 ? (right - centerX) / directionX : directionX < 0 ? (left - centerX) / directionX : Infinity,
      directionY > 0 ? (bottom - centerY) / directionY : directionY < 0 ? (top - centerY) / directionY : Infinity,
    );
    return { x: centerX + directionX * reach, y: centerY + directionY * reach,
      onScreen: false, behindCamera, directionX, directionY };
  };
}

export interface FramingDollySuggestion {
  /** Positive distance to shift the desired camera pose backwards along its forward axis. */
  readonly distance: number;
  readonly requiredDistance: number;
  /** A geometric fit only, not a guarantee against occlusion by scenery. */
  readonly fullyFits: boolean;
}

/**
 * Suggest the smallest bounded dolly that keeps a hero's world AABB inside the
 * playable CSS area. Keeps orientation, FOV and gameplay untouched. Use after
 * choosing a desired pose; smooth the applied correction and check walls separately.
 * Returns null when a backwards-only move cannot fit the safe area/projection.
 */
export function createHeroFramingDolly(camera: THREE.PerspectiveCamera) {
  const corner = new THREE.Vector3();
  return (bounds: THREE.Box3, viewport: ObjectiveGuideViewport, maxDistance: number): FramingDollySuggestion | null => {
    const { width, height, insets } = viewport;
    if (bounds.isEmpty() || ![width, height, maxDistance].every(Number.isFinite) ||
        width < 1 || height < 1 || maxDistance < 0) return null;
    const pad = (n: number | undefined) => typeof n === "number" && Number.isFinite(n) ? Math.max(0, n) : 0;
    const safeLeft = 2 * pad(insets?.left) / width - 1;
    const safeRight = 1 - 2 * pad(insets?.right) / width;
    const safeBottom = 2 * pad(insets?.bottom) / height - 1;
    const safeTop = 1 - 2 * pad(insets?.top) / height;
    const m = camera.projectionMatrix.elements;
    if (m[11] !== -1 || m[15] !== 0) return null;
    const baseX = -m[8]!, baseY = -m[9]!;
    if (!(safeLeft < baseX && baseX < safeRight && safeBottom < baseY && baseY < safeTop)) return null;

    camera.updateWorldMatrix(true, false);
    let requiredDistance = 0;
    let farthestDepth = -Infinity;
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? bounds.max.x : bounds.min.x, i & 2 ? bounds.max.y : bounds.min.y,
        i & 4 ? bounds.max.z : bounds.min.z).applyMatrix4(camera.matrixWorldInverse);
      const depth = -corner.z;
      const tx = m[0]! * corner.x + m[4]! * corner.y + m[12]!;
      const ty = m[1]! * corner.x + m[5]! * corner.y + m[13]!;
      if (!Number.isFinite(depth) || !Number.isFinite(tx) || !Number.isFinite(ty)) return null;
      const depthX = tx >= 0 ? tx / (safeRight - baseX) : -tx / (baseX - safeLeft);
      const depthY = ty >= 0 ? ty / (safeTop - baseY) : -ty / (baseY - safeBottom);
      requiredDistance = Math.max(requiredDistance, Math.max(depthX, depthY, camera.near * 1.001) - depth);
      farthestDepth = Math.max(farthestDepth, depth);
    }
    const distance = Math.min(requiredDistance, maxDistance, Math.max(0, camera.far - farthestDepth));
    return { distance, requiredDistance, fullyFits: distance >= requiredDistance && farthestDepth + distance <= camera.far };
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Critically-damped 3C follow camera with turn look-ahead, speed FOV ramp, subtle carve bank,
 * landing impact spring compression, and terrain anti-occlusion floor clamping.
 */
export function createFollowCamera3C(
  camera: THREE.PerspectiveCamera,
  terrain: TerrainSampler,
  bus: ContactBus,
  opts?: FollowCameraOptions,
): FollowCamera3C {
  let framing: FollowCameraFraming = opts?.framing ?? "standard";
  let reducedMotion = Boolean(opts?.reducedMotion);

  const getProfile = () => {
    const isLowDrift = framing === "low-three-quarter-drift";
    const baseFov = opts?.baseFov ?? (isLowDrift ? 52 : 60);
    const boostKick = clamp(opts?.boostFovKick ?? 8, 4, 12);
    const maxBoostFov = opts?.maxBoostFov ?? (isLowDrift ? baseFov + boostKick + 4 : 74);
    return {
      isLowDrift,
      distance: opts?.distance ?? (isLowDrift ? 6.1 : 8.2),
      height: opts?.height ?? (isLowDrift ? 2.25 : 3.6),
      lookAhead: opts?.lookAhead ?? (isLowDrift ? 9.5 : 6.5),
      baseFov,
      boostKick,
      maxBoostFov,
      clearance: opts?.terrainClearance ?? (isLowDrift ? 1.25 : 1.45),
      driftLateralOffset: opts?.driftLateralOffset ?? 2.85,
      portraitPullbackMax:
        typeof opts?.portraitPullback === "number" && Number.isFinite(opts.portraitPullback) && opts.portraitPullback >= 0
          ? opts.portraitPullback
          : 2.6,
    };
  };

  const curPos = new THREE.Vector3();
  const curLook = new THREE.Vector3();
  const desiredPos = new THREE.Vector3();
  const desiredLook = new THREE.Vector3();
  let landingDip = 0;
  let curRoll = 0;
  let lastPortraitPullback = 0;
  let lastLateralOffset = 0;
  let initialized = false;
  const initProfile = getProfile();
  let lastTelemetry: Camera3CTelemetry = {
    occluded: false,
    fov: initProfile.baseFov,
    clearanceMeters: initProfile.clearance,
    framing,
    rollRad: 0,
    portraitPullback: 0,
    lateralOffset: 0,
  };

  const unsubscribe = bus.subscribe((ev) => {
    if (ev.kind === "land" && !reducedMotion) {
      landingDip = Math.min(0.9, landingDip + ev.intensity * 0.45);
    }
  });

  function resolveSlip(target: CameraTargetState): number {
    const raw = typeof target.slip === "number" && Number.isFinite(target.slip)
      ? target.slip
      : target.carveAngle;
    return clamp(Number.isFinite(raw) ? raw : 0, -1.25, 1.25);
  }

  function resolveBoost(target: CameraTargetState): number {
    const continuous = typeof target.boost === "number" && Number.isFinite(target.boost)
      ? clamp(target.boost, 0, 1)
      : 0;
    return Math.max(target.boosting ? 1 : 0, continuous);
  }

  function computeDesired(target: CameraTargetState): void {
    const p = getProfile();
    const fwdX = -Math.sin(target.heading);
    const fwdZ = -Math.cos(target.heading);
    const rightX = Math.cos(target.heading);
    const rightZ = -Math.sin(target.heading);
    const speedRatio = clamp(target.speed / 30, 0, 1.2);
    const boostAmt = resolveBoost(target);

    if (p.isLowDrift) {
      const slip = resolveSlip(target);
      const slipAbs = Math.abs(slip);
      const aspect = Number.isFinite(camera.aspect) && camera.aspect > 0.1 ? camera.aspect : 16 / 9;
      const portraitFactor = aspect < 1 ? clamp((1 - aspect) / 0.55, 0, 1) : 0;
      const portraitExtraDist = portraitFactor * p.portraitPullbackMax;
      const portraitExtraHeight = portraitFactor * 0.55;
      lastPortraitPullback = portraitExtraDist;

      // Subtle 3/4 default offset swings into bold side-exposing drift angle as slip builds.
      const baseBias = -0.58 * (1 - clamp(slipAbs * 2.5, 0, 1));
      const rawLateral = (baseBias + slip * p.driftLateralOffset) * (1 - portraitFactor * 0.28);
      const lateralOffset = reducedMotion ? clamp(rawLateral * 0.35, -0.9, 0.9) : rawLateral;
      lastLateralOffset = lateralOffset;

      const dynDist =
        p.distance +
        portraitExtraDist +
        speedRatio * 0.85 +
        slipAbs * 0.65 +
        (reducedMotion ? 0 : boostAmt * 0.55);

      desiredPos.set(
        target.x - fwdX * dynDist + rightX * lateralOffset,
        target.y + p.height + portraitExtraHeight - (reducedMotion ? 0 : landingDip * 0.45) + speedRatio * 0.22,
        target.z - fwdZ * dynDist + rightZ * lateralOffset,
      );

      const floorY = terrain.heightAt(desiredPos.x, desiredPos.z) + p.clearance;
      const occluded = desiredPos.y < floorY;
      if (occluded) desiredPos.y = floorY;

      const lookLat = slip * (reducedMotion ? 0.65 : 1.9);
      desiredLook.set(
        target.x + fwdX * p.lookAhead + rightX * lookLat,
        target.y + 0.95,
        target.z + fwdZ * p.lookAhead + rightZ * lookLat,
      );

      lastTelemetry = {
        occluded,
        fov: camera.fov,
        clearanceMeters: Number((desiredPos.y - (floorY - p.clearance)).toFixed(3)),
        framing,
        rollRad: Number(curRoll.toFixed(4)),
        portraitPullback: Number(portraitExtraDist.toFixed(3)),
        lateralOffset: Number(lateralOffset.toFixed(3)),
      };
      return;
    }

    const dynDist = p.distance + speedRatio * 1.4 + (boostAmt > 0.05 ? 0.9 * boostAmt : 0);
    const lateralOffset = target.carveAngle * 1.35;
    lastPortraitPullback = 0;
    lastLateralOffset = lateralOffset;

    desiredPos.set(
      target.x - fwdX * dynDist + rightX * lateralOffset,
      target.y + p.height - landingDip * 0.55 + speedRatio * 0.45,
      target.z - fwdZ * dynDist + rightZ * lateralOffset,
    );

    const floorY = terrain.heightAt(desiredPos.x, desiredPos.z) + p.clearance;
    const occluded = desiredPos.y < floorY;
    if (occluded) desiredPos.y = floorY;

    desiredLook.set(
      target.x + fwdX * p.lookAhead + rightX * target.carveAngle * 2.1,
      target.y + 1.45,
      target.z + fwdZ * p.lookAhead + rightZ * target.carveAngle * 2.1,
    );

    lastTelemetry = {
      occluded,
      fov: camera.fov,
      clearanceMeters: Number((desiredPos.y - (floorY - p.clearance)).toFixed(3)),
      framing,
      rollRad: Number(curRoll.toFixed(4)),
      portraitPullback: 0,
      lateralOffset: Number(lateralOffset.toFixed(3)),
    };
  }

  function reset(target: CameraTargetState): void {
    const p = getProfile();
    landingDip = 0;
    curRoll = 0;
    computeDesired(target);
    curPos.copy(desiredPos);
    curLook.copy(desiredLook);
    camera.position.copy(curPos);
    camera.fov = p.baseFov;
    camera.updateProjectionMatrix();
    camera.lookAt(curLook);
    initialized = true;
    lastTelemetry = {
      ...lastTelemetry,
      fov: Number(camera.fov.toFixed(2)),
      rollRad: 0,
    };
  }

  function update(target: CameraTargetState, dt: number): Camera3CTelemetry {
    if (!initialized) {
      reset(target);
      return lastTelemetry;
    }

    const p = getProfile();
    const step = Math.max(0, Number.isFinite(dt) ? dt : 0);
    landingDip *= Math.exp(-8.5 * step);
    computeDesired(target);

    const posAlpha = 1 - Math.exp(-(p.isLowDrift ? 8.8 : 7.8) * step);
    const lookAlpha = 1 - Math.exp(-(p.isLowDrift ? 11.2 : 10.5) * step);
    curPos.lerp(desiredPos, posAlpha);
    curLook.lerp(desiredLook, lookAlpha);

    const floorY = terrain.heightAt(curPos.x, curPos.z) + p.clearance;
    let occluded = false;
    if (curPos.y < floorY) {
      curPos.y = floorY;
      occluded = true;
    }

    const speedRatio = clamp(target.speed / 30, 0, 1);
    const boostAmt = resolveBoost(target);
    let targetFov = p.baseFov;
    if (!reducedMotion) {
      if (p.isLowDrift) {
        targetFov = Math.min(
          p.maxBoostFov,
          p.baseFov + speedRatio * 2.6 + boostAmt * p.boostKick,
        );
      } else {
        targetFov = p.baseFov + speedRatio * (p.maxBoostFov - p.baseFov) * (boostAmt > 0.05 ? 1 : 0.65);
      }
    }
    camera.fov += (targetFov - camera.fov) * (1 - Math.exp(-6.5 * step));
    camera.updateProjectionMatrix();
    camera.position.copy(curPos);
    camera.lookAt(curLook);

    if (reducedMotion) {
      curRoll = 0;
    } else if (p.isLowDrift) {
      const slip = resolveSlip(target);
      const targetRoll = clamp(-slip * 0.055 - boostAmt * slip * 0.02, -0.09, 0.09);
      curRoll += (targetRoll - curRoll) * (1 - Math.exp(-9.0 * step));
      camera.rotateZ(curRoll);
    } else {
      curRoll = -target.carveAngle * 0.045;
      camera.rotateZ(curRoll);
    }

    lastTelemetry = {
      occluded,
      fov: Number(camera.fov.toFixed(2)),
      clearanceMeters: Number((curPos.y - (floorY - p.clearance)).toFixed(3)),
      framing,
      rollRad: Number(curRoll.toFixed(4)),
      portraitPullback: Number(lastPortraitPullback.toFixed(3)),
      lateralOffset: Number(lastLateralOffset.toFixed(3)),
    };
    return lastTelemetry;
  }

  return {
    update,
    triggerImpulse(amount: number) {
      if (!reducedMotion && Number.isFinite(amount)) {
        landingDip = Math.min(1.0, landingDip + Math.max(0, amount));
      }
    },
    setTerrain(sampler) { terrain = sampler; },
    setReducedMotion(reduced: boolean) {
      reducedMotion = reduced;
      if (reduced) {
        landingDip = 0;
        curRoll = 0;
      }
    },
    setFraming(next: FollowCameraFraming) {
      framing = next;
    },
    reset,
    getTelemetry: () => lastTelemetry,
    dispose() {
      unsubscribe();
    },
  };
}
