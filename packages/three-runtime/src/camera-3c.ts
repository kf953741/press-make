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
  /**
   * Scenery that should never sit between the hero and the lens (walls, buildings, cliffs). The camera casts
   * a small ray fan from the hero pivot and snaps in front of the first hit, easing back out once clear.
   */
  occluders?: readonly THREE.Object3D[];
  /** Gap kept between the lens and an occluder hit, meters (default 0.3). */
  occlusionMargin?: number;
  /** Height above the target used as the occlusion ray origin (default 1.2). */
  occlusionPivotHeight?: number;
  /** World AABB of the hero for portrait framing; defaults to a compact box around the target. */
  heroBoundsProvider?: () => THREE.Box3 | null;
  /** CSS safe area (HUD/control insets) for portrait framing; defaults to the full canvas at camera.aspect. */
  safeViewportProvider?: () => ObjectiveGuideViewport | null;
  /** Upper bound for the automatic portrait framing dolly, meters (default 4). */
  maxFramingPullback?: number;
  /** Smoothly dolly back on portrait screens until the hero fits the safe viewport (default false). */
  autoPortraitFraming?: boolean;
  /** Max positional shake in meters at full trauma (default 0.28). */
  traumaMaxOffset?: number;
  /** Max rotational shake in degrees at full trauma (default 3.5). */
  traumaMaxAngleDeg?: number;
  /** Exponential trauma decay rate per second (default 2.4). */
  traumaDecay?: number;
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
  /** Present when `occluders` are configured: true while scenery forces the lens closer. */
  readonly wallOccluded?: boolean;
  /** Present when `autoPortraitFraming` is on: currently applied framing dolly in meters. */
  readonly framingPullback?: number;
  /** Present once trauma was added: current trauma level in [0, 1]. */
  readonly trauma?: number;
}

export interface FollowCamera3C {
  update(target: CameraTargetState, dt: number): Camera3CTelemetry;
  triggerImpulse(amount: number): void;
  setReducedMotion(reduced: boolean): void;
  setFraming(framing: FollowCameraFraming): void;
  setTerrain(sampler: TerrainSampler): void;
  reset(target: CameraTargetState): void;
  getTelemetry(): Camera3CTelemetry;
  /** Add screen-shake trauma (0..1). Shake is trauma² with exponential decay; ignored under reducedMotion. */
  addTrauma(amount: number): void;
  /** Replace the scenery list used for wall occlusion. */
  setOccluders(occluders: readonly THREE.Object3D[]): void;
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

function finiteOr(value: number | undefined, fallback: number, min = -Infinity): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min ? value : fallback;
}

const WORLD_UP = new THREE.Vector3(0, 1, 0);

function isEffectivelyVisible(object: THREE.Object3D): boolean {
  for (let node: THREE.Object3D | null = object; node; node = node.parent) {
    if (!node.visible) return false;
    if (node.userData?.pressmakeCameraIgnore === true || node.userData?.cameraIgnore === true) return false;
  }
  return true;
}

interface OcclusionResult {
  readonly occluded: boolean;
  readonly distance: number;
}

/**
 * Spring-arm style occlusion: casts a 5-ray fan (center + lens-radius cross) from the pivot to the desired lens
 * position, snaps in immediately on a hit (never renders inside a wall) and eases back out when clear.
 */
function createOcclusionSolver(config: {
  occluders: readonly THREE.Object3D[];
  margin: number;
  probeRadius: number;
  recoverRate: number;
}) {
  let occluders = [...config.occluders];
  const raycaster = new THREE.Raycaster();
  const dir = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const origin = new THREE.Vector3();
  const hits: THREE.Intersection[] = [];
  let current = -1;

  function castMinHit(pivot: THREE.Vector3, full: number): number {
    right.crossVectors(dir, WORLD_UP);
    if (right.lengthSq() < 1e-8) right.set(1, 0, 0);
    right.normalize();
    up.crossVectors(right, dir).normalize();
    const r = config.probeRadius;
    const offsets: readonly (readonly [number, number])[] = r > 0
      ? [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]]
      : [[0, 0]];
    let nearest = Infinity;
    for (const [ox, oy] of offsets) {
      origin.copy(pivot).addScaledVector(right, ox).addScaledVector(up, oy);
      raycaster.set(origin, dir);
      raycaster.near = 0;
      raycaster.far = full + config.margin;
      hits.length = 0;
      raycaster.intersectObjects(occluders, true, hits);
      for (const hit of hits) {
        if (!isEffectivelyVisible(hit.object)) continue;
        nearest = Math.min(nearest, hit.distance);
        break;
      }
    }
    return nearest;
  }

  return {
    get enabled() { return occluders.length > 0; },
    setOccluders(next: readonly THREE.Object3D[]) { occluders = [...next]; },
    reset() { current = -1; },
    /** Writes the resolved lens position into `out` (may alias `desired`). */
    resolve(pivot: THREE.Vector3, desired: THREE.Vector3, dt: number, out: THREE.Vector3): OcclusionResult {
      dir.subVectors(desired, pivot);
      const full = dir.length();
      if (full < 1e-5 || occluders.length === 0) {
        current = full;
        out.copy(desired);
        return { occluded: false, distance: full };
      }
      dir.divideScalar(full);
      const nearest = castMinHit(pivot, full);
      const occluded = nearest < full + config.margin;
      const allowed = occluded
        ? clamp(nearest - config.margin, 0, full)
        : full;
      if (current < 0 || dt <= 0 || allowed < current) current = allowed;
      else current += (allowed - current) * (1 - Math.exp(-config.recoverRate * dt));
      current = Math.min(current, full);
      out.copy(pivot).addScaledVector(dir, current);
      return { occluded: occluded || current < full - 1e-3, distance: current };
    },
  };
}

function smoothNoise(seed: number, t: number): number {
  return Math.sin(t * 1.0 + seed * 12.9898) * 0.5
    + Math.sin(t * 2.31 + seed * 78.233) * 0.3
    + Math.sin(t * 4.79 + seed * 37.719) * 0.2;
}

/** Trauma-based shake: intensity = trauma², trauma decays exponentially; fully disabled under reducedMotion. */
function createTraumaShake(config: { maxOffset: number; maxAngleRad: number; decay: number; frequency: number }) {
  let trauma = 0;
  let time = 0;
  let used = false;
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  return {
    get used() { return used; },
    get trauma() { return trauma; },
    add(amount: number, reducedMotion: boolean) {
      if (reducedMotion || !Number.isFinite(amount) || amount <= 0) return;
      used = true;
      trauma = clamp(trauma + amount, 0, 1);
    },
    clear() { trauma = 0; },
    /** Advance and apply to a camera whose base pose is already set. Returns the shake intensity. */
    apply(camera: THREE.Camera, dt: number, reducedMotion: boolean, collisionConstrained = false): number {
      if (reducedMotion) {
        trauma = 0;
        return 0;
      }
      if (trauma <= 0) return 0;
      time += Math.max(0, dt) * config.frequency;
      const shake = trauma * trauma;
      camera.updateMatrixWorld();
      right.setFromMatrixColumn(camera.matrixWorld, 0);
      up.setFromMatrixColumn(camera.matrixWorld, 1);
      if (!collisionConstrained) {
        camera.position
          .addScaledVector(right, config.maxOffset * shake * smoothNoise(1, time))
          .addScaledVector(up, config.maxOffset * shake * smoothNoise(2, time));
      }
      camera.rotateY(config.maxAngleRad * shake * smoothNoise(3, time));
      camera.rotateX(config.maxAngleRad * shake * smoothNoise(4, time));
      camera.rotateZ(config.maxAngleRad * shake * smoothNoise(5, time));
      trauma *= Math.exp(-config.decay * Math.max(0, dt));
      if (trauma < 1e-3) trauma = 0;
      return shake;
    },
  };
}

function traumaConfigFrom(opts: { traumaMaxOffset?: number; traumaMaxAngleDeg?: number; traumaDecay?: number } | undefined) {
  return {
    maxOffset: finiteOr(opts?.traumaMaxOffset, 0.28, 0),
    maxAngleRad: THREE.MathUtils.degToRad(finiteOr(opts?.traumaMaxAngleDeg, 3.5, 0)),
    decay: finiteOr(opts?.traumaDecay, 2.4, 0),
    frequency: 24,
  };
}

/**
 * Portrait hero framing: when camera.aspect < 1, smoothly applies the smallest `createHeroFramingDolly`
 * pullback that keeps the hero AABB inside the CSS safe viewport. Must run with the base pose applied.
 */
function createPortraitFramer(camera: THREE.PerspectiveCamera, config: {
  enabled: boolean;
  maxPullback: number;
  sharpness: number;
  heroBoundsProvider: (() => THREE.Box3 | null) | undefined;
  safeViewportProvider: (() => ObjectiveGuideViewport | null) | undefined;
}) {
  const dolly = createHeroFramingDolly(camera);
  let current = 0;
  return {
    get enabled() { return config.enabled; },
    get current() { return current; },
    reset() { current = 0; },
    update(dt: number, fallbackBounds: () => THREE.Box3, snap: boolean): number {
      let target = 0;
      const aspect = camera.aspect;
      if (config.enabled && Number.isFinite(aspect) && aspect > 0 && aspect < 1) {
        const bounds = config.heroBoundsProvider?.() ?? fallbackBounds();
        const viewport = config.safeViewportProvider?.() ?? { width: 1000 * aspect, height: 1000 };
        camera.updateMatrixWorld();
        const suggestion = bounds && !bounds.isEmpty() ? dolly(bounds, viewport, config.maxPullback) : null;
        target = suggestion ? suggestion.distance : 0;
      }
      if (snap || dt <= 0) current = target;
      else current += (target - current) * (1 - Math.exp(-config.sharpness * dt));
      if (Math.abs(current) < 1e-4) current = 0;
      return current;
    },
  };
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
    const baseFov = clamp(finiteOr(opts?.baseFov, isLowDrift ? 52 : 60), 1, 175);
    const boostKick = clamp(finiteOr(opts?.boostFovKick, 8), 4, 12);
    const maxBoostFov = clamp(finiteOr(opts?.maxBoostFov, isLowDrift ? baseFov + boostKick + 4 : 74), baseFov, 179);
    return {
      isLowDrift,
      distance: finiteOr(opts?.distance, isLowDrift ? 6.1 : 8.2),
      height: finiteOr(opts?.height, isLowDrift ? 2.25 : 3.6),
      lookAhead: finiteOr(opts?.lookAhead, isLowDrift ? 9.5 : 6.5),
      baseFov,
      boostKick,
      maxBoostFov,
      clearance: finiteOr(opts?.terrainClearance, isLowDrift ? 1.25 : 1.45),
      driftLateralOffset: finiteOr(opts?.driftLateralOffset, 2.85),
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

  const occlusionMargin = finiteOr(opts?.occlusionMargin, 0.3, 0);
  const occlusionPivotHeight = finiteOr(opts?.occlusionPivotHeight, 1.2);
  const occlusion = createOcclusionSolver({
    occluders: opts?.occluders ?? [],
    margin: occlusionMargin,
    probeRadius: 0.18,
    recoverRate: 4.5,
  });
  const occlusionConfigured = (opts?.occluders?.length ?? 0) > 0;
  let occlusionEverConfigured = occlusionConfigured;
  const framer = createPortraitFramer(camera, {
    enabled: Boolean(opts?.autoPortraitFraming),
    maxPullback: finiteOr(opts?.maxFramingPullback, 4, 0),
    sharpness: 5,
    heroBoundsProvider: opts?.heroBoundsProvider,
    safeViewportProvider: opts?.safeViewportProvider,
  });
  const shaker = createTraumaShake(traumaConfigFrom(opts));
  const pivot = new THREE.Vector3();
  const lensPos = new THREE.Vector3();
  const viewDir = new THREE.Vector3();
  const defaultHeroBounds = new THREE.Box3();
  let lastWallOccluded = false;

  /**
   * Applies opt-in post-pose layers on top of the smoothed chase pose: portrait framing dolly, wall occlusion
   * pull-in (always wins over framing so the lens never enters scenery), terrain floor, then trauma shake.
   * Returns true when scenery forced the lens forward.
   */
  function applyPostPose(target: CameraTargetState, dt: number, snap: boolean, clearance: number): boolean {
    if (!framer.enabled && !occlusion.enabled) return false;
    lensPos.copy(camera.position);
    if (framer.enabled) {
      const pull = framer.update(dt, () => defaultHeroBounds.set(
        new THREE.Vector3(target.x - 1.2, target.y, target.z - 1.2),
        new THREE.Vector3(target.x + 1.2, target.y + 1.7, target.z + 1.2),
      ), snap);
      if (pull > 0) {
        camera.getWorldDirection(viewDir);
        lensPos.addScaledVector(viewDir, -pull);
      }
    }
    const floor = terrain.heightAt(lensPos.x, lensPos.z) + clearance;
    if (lensPos.y < floor) lensPos.y = floor;
    let wall = false;
    if (occlusion.enabled) {
      pivot.set(target.x, target.y + occlusionPivotHeight, target.z);
      wall = occlusion.resolve(pivot, lensPos, snap ? 0 : dt, lensPos).occluded;
    }
    camera.position.copy(lensPos);
    camera.lookAt(curLook);
    return wall;
  }

  function extraTelemetry(): Partial<Camera3CTelemetry> {
    return {
      ...(occlusionEverConfigured ? { wallOccluded: lastWallOccluded } : {}),
      ...(framer.enabled ? { framingPullback: Number(framer.current.toFixed(3)) } : {}),
      ...(shaker.used ? { trauma: Number(shaker.trauma.toFixed(4)) } : {}),
    };
  }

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
    if (![target.x, target.y, target.z, target.heading, target.speed, target.carveAngle].every(Number.isFinite)) return;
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
    occlusion.reset();
    framer.reset();
    shaker.clear();
    lastWallOccluded = applyPostPose(target, 0, true, p.clearance);
    lastTelemetry = {
      ...lastTelemetry,
      ...(lastWallOccluded ? { occluded: true } : {}),
      fov: Number(camera.fov.toFixed(2)),
      rollRad: 0,
      ...extraTelemetry(),
    };
  }

  function update(target: CameraTargetState, dt: number): Camera3CTelemetry {
    if (!initialized) {
      reset(target);
      return lastTelemetry;
    }

    if (![target.x, target.y, target.z, target.heading, target.speed, target.carveAngle].every(Number.isFinite)) return lastTelemetry;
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
    lastWallOccluded = applyPostPose(target, step, false, p.clearance);
    if (lastWallOccluded) occluded = true;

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
    shaker.apply(camera, step, reducedMotion, occlusion.enabled);

    lastTelemetry = {
      occluded,
      fov: Number(camera.fov.toFixed(2)),
      clearanceMeters: Number((curPos.y - (floorY - p.clearance)).toFixed(3)),
      framing,
      rollRad: Number(curRoll.toFixed(4)),
      portraitPullback: Number(lastPortraitPullback.toFixed(3)),
      lateralOffset: Number(lastLateralOffset.toFixed(3)),
      ...extraTelemetry(),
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
        shaker.clear();
      }
    },
    addTrauma(amount: number) {
      shaker.add(amount, reducedMotion);
    },
    setOccluders(next: readonly THREE.Object3D[]) {
      occlusion.setOccluders(next);
      if (next.length > 0) occlusionEverConfigured = true;
      occlusion.reset();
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

export interface CameraFocusTarget {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

interface SharedRigOptions {
  /** Scenery the lens must never pass behind/through (see `FollowCameraOptions.occluders`). */
  readonly occluders?: readonly THREE.Object3D[];
  readonly occlusionMargin?: number;
  /** Lens probe radius for the 5-ray occlusion fan, meters (default 0.18). */
  readonly probeRadius?: number;
  readonly heroBoundsProvider?: () => THREE.Box3 | null;
  readonly safeViewportProvider?: () => ObjectiveGuideViewport | null;
  /** Smooth portrait framing dolly (default true for these cameras). */
  readonly autoPortraitFraming?: boolean;
  readonly maxFramingPullback?: number;
  /** Optional ground sampler; the lens never dips below `terrainClearance` above it. */
  readonly terrain?: TerrainSampler;
  readonly terrainClearance?: number;
  /** Override camera.fov once at creation. */
  readonly fov?: number;
  readonly reducedMotion?: boolean;
  readonly traumaMaxOffset?: number;
  readonly traumaMaxAngleDeg?: number;
  readonly traumaDecay?: number;
}

export interface ThirdPersonOrbitCameraOptions extends SharedRigOptions {
  /** Boom length in meters (default 5.5). */
  readonly distance?: number;
  readonly minDistance?: number;
  readonly maxDistance?: number;
  /** Pivot height above the target origin (default 1.4). */
  readonly pivotHeight?: number;
  /** Over-the-shoulder lateral pivot offset in meters (+ = right, default 0). */
  readonly shoulderOffset?: number;
  /** Initial yaw (radians). 0 places the camera on +Z looking toward -Z. */
  readonly yaw?: number;
  /** Initial pitch (radians, + looks down from above, default 0.32). */
  readonly pitch?: number;
  readonly minPitch?: number;
  readonly maxPitch?: number;
  readonly followSharpness?: number;
  readonly rotationSharpness?: number;
  readonly zoomSharpness?: number;
  /** Default hero AABB size used for portrait framing when no provider is given. */
  readonly heroHeight?: number;
  readonly heroRadius?: number;
}

export interface ThirdPersonOrbitCameraTelemetry {
  readonly occluded: boolean;
  readonly distance: number;
  readonly desiredDistance: number;
  readonly yaw: number;
  readonly pitch: number;
  readonly framingPullback: number;
  readonly trauma: number;
  readonly fov: number;
}

export interface ThirdPersonOrbitCamera {
  update(target: CameraFocusTarget, dt: number): ThirdPersonOrbitCameraTelemetry;
  /** Add yaw/pitch deltas (radians), e.g. from mouse/touch drag. */
  rotate(deltaYaw: number, deltaPitch: number): void;
  setAngles(yaw: number, pitch: number, snap?: boolean): void;
  /** Change boom length by delta meters (clamped). */
  zoom(delta: number): void;
  setDistance(distance: number): void;
  getYaw(): number;
  getPitch(): number;
  /** Horizontal camera-forward unit vector for camera-relative movement input. */
  getForward(out?: THREE.Vector3): THREE.Vector3;
  /** Horizontal camera-right unit vector for camera-relative movement input. */
  getRight(out?: THREE.Vector3): THREE.Vector3;
  addTrauma(amount: number): void;
  setReducedMotion(reduced: boolean): void;
  setOccluders(occluders: readonly THREE.Object3D[]): void;
  reset(target: CameraFocusTarget): void;
  getTelemetry(): ThirdPersonOrbitCameraTelemetry;
  dispose(): void;
}

function applyFovOverride(camera: THREE.PerspectiveCamera, fov: number | undefined): void {
  if (typeof fov === "number" && Number.isFinite(fov) && fov > 1 && fov < 179) {
    camera.fov = fov;
    camera.updateProjectionMatrix();
  }
}

/**
 * Generic third-person orbit camera (action/adventure/platformer): damped follow, drag/zoom orbit,
 * spring-arm occlusion pull-in, automatic portrait hero framing, and trauma shake.
 */
export function createThirdPersonOrbitCamera(
  camera: THREE.PerspectiveCamera,
  opts: ThirdPersonOrbitCameraOptions = {},
): ThirdPersonOrbitCamera {
  applyFovOverride(camera, opts.fov);
  const minDistance = finiteOr(opts.minDistance, 1.5, 0.05);
  const maxDistance = Math.max(minDistance, finiteOr(opts.maxDistance, 14, 0.05));
  const minPitch = finiteOr(opts.minPitch, -0.6);
  const maxPitch = Math.max(minPitch, finiteOr(opts.maxPitch, 1.25));
  const pivotHeight = finiteOr(opts.pivotHeight, 1.4);
  const shoulder = finiteOr(opts.shoulderOffset, 0);
  const followSharpness = finiteOr(opts.followSharpness, 14, 0);
  const rotationSharpness = finiteOr(opts.rotationSharpness, 16, 0);
  const zoomSharpness = finiteOr(opts.zoomSharpness, 8, 0);
  const heroHeight = finiteOr(opts.heroHeight, 1.8, 0.01);
  const heroRadius = finiteOr(opts.heroRadius, 0.5, 0.01);
  const clearance = finiteOr(opts.terrainClearance, 0.4, 0);
  let reducedMotion = Boolean(opts.reducedMotion);

  let targetYaw = finiteOr(opts.yaw, 0);
  let targetPitch = clamp(finiteOr(opts.pitch, 0.32), minPitch, maxPitch);
  let targetDistance = clamp(finiteOr(opts.distance, 5.5, 0.05), minDistance, maxDistance);
  let yaw = targetYaw;
  let pitch = targetPitch;
  let distance = targetDistance;

  const occlusion = createOcclusionSolver({
    occluders: opts.occluders ?? [],
    margin: finiteOr(opts.occlusionMargin, 0.25, 0),
    probeRadius: finiteOr(opts.probeRadius, 0.18, 0),
    recoverRate: 5,
  });
  const framer = createPortraitFramer(camera, {
    enabled: opts.autoPortraitFraming ?? true,
    maxPullback: finiteOr(opts.maxFramingPullback, 4, 0),
    sharpness: 5,
    heroBoundsProvider: opts.heroBoundsProvider,
    safeViewportProvider: opts.safeViewportProvider,
  });
  const shaker = createTraumaShake(traumaConfigFrom(opts));

  const pivot = new THREE.Vector3();
  const focus = new THREE.Vector3();
  const offsetDir = new THREE.Vector3();
  const lens = new THREE.Vector3();
  const heroBox = new THREE.Box3();
  let initialized = false;
  let lastTelemetry: ThirdPersonOrbitCameraTelemetry = {
    occluded: false, distance, desiredDistance: distance, yaw, pitch, framingPullback: 0, trauma: 0, fov: camera.fov,
  };

  const angleAlpha = (dt: number, sharpness: number) => (dt <= 0 ? 1 : 1 - Math.exp(-sharpness * dt));

  function computePivot(target: CameraFocusTarget, out: THREE.Vector3): THREE.Vector3 {
    out.set(target.x, target.y + pivotHeight, target.z);
    if (shoulder !== 0) out.add(new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw)).multiplyScalar(shoulder));
    return out;
  }

  function solve(target: CameraFocusTarget, dt: number, snap: boolean): ThirdPersonOrbitCameraTelemetry {
    if (![target.x, target.y, target.z].every(Number.isFinite)) return lastTelemetry;
    const step = snap ? 0 : Math.max(0, Number.isFinite(dt) ? dt : 0);
    const rotA = snap ? 1 : angleAlpha(step, rotationSharpness);
    yaw += (targetYaw - yaw) * rotA;
    pitch += (targetPitch - pitch) * rotA;
    distance += (targetDistance - distance) * (snap ? 1 : angleAlpha(step, zoomSharpness));
    computePivot(target, focus);
    if (snap || !initialized) pivot.copy(focus);
    else pivot.lerp(focus, angleAlpha(step, followSharpness));

    offsetDir.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
    lens.copy(pivot).addScaledVector(offsetDir, distance);
    camera.position.copy(lens);
    camera.lookAt(pivot);

    const pull = framer.update(step, () => heroBox.set(
      new THREE.Vector3(target.x - heroRadius, target.y, target.z - heroRadius),
      new THREE.Vector3(target.x + heroRadius, target.y + heroHeight, target.z + heroRadius),
    ), snap);
    lens.copy(pivot).addScaledVector(offsetDir, distance + pull);
    let occluded = false;
    if (opts.terrain) {
      const floor = opts.terrain.heightAt(lens.x, lens.z) + clearance;
      if (lens.y < floor) {
        lens.y = floor;
        occluded = true;
      }
    }
    occluded = occlusion.resolve(pivot, lens, step, lens).occluded || occluded;
    camera.position.copy(lens);
    camera.lookAt(pivot);
    shaker.apply(camera, step, reducedMotion, occlusion.enabled);
    initialized = true;
    lastTelemetry = {
      occluded,
      distance: Number(pivot.distanceTo(lens).toFixed(3)),
      desiredDistance: Number((distance + pull).toFixed(3)),
      yaw: Number(yaw.toFixed(4)),
      pitch: Number(pitch.toFixed(4)),
      framingPullback: Number(pull.toFixed(3)),
      trauma: Number(shaker.trauma.toFixed(4)),
      fov: Number(camera.fov.toFixed(2)),
    };
    return lastTelemetry;
  }

  return {
    update(target, dt) {
      return solve(target, dt, !initialized);
    },
    rotate(deltaYaw, deltaPitch) {
      if (Number.isFinite(deltaYaw)) targetYaw += deltaYaw;
      if (Number.isFinite(deltaPitch)) targetPitch = clamp(targetPitch + deltaPitch, minPitch, maxPitch);
    },
    setAngles(nextYaw, nextPitch, snap = false) {
      if (Number.isFinite(nextYaw)) targetYaw = nextYaw;
      if (Number.isFinite(nextPitch)) targetPitch = clamp(nextPitch, minPitch, maxPitch);
      if (snap) {
        yaw = targetYaw;
        pitch = targetPitch;
      }
    },
    zoom(delta) {
      if (Number.isFinite(delta)) targetDistance = clamp(targetDistance + delta, minDistance, maxDistance);
    },
    setDistance(next) {
      if (Number.isFinite(next)) targetDistance = clamp(next, minDistance, maxDistance);
    },
    getYaw: () => yaw,
    getPitch: () => pitch,
    getForward(out = new THREE.Vector3()) {
      return out.set(-Math.sin(yaw), 0, -Math.cos(yaw));
    },
    getRight(out = new THREE.Vector3()) {
      return out.set(Math.cos(yaw), 0, -Math.sin(yaw));
    },
    addTrauma(amount) {
      shaker.add(amount, reducedMotion);
    },
    setReducedMotion(reduced) {
      reducedMotion = reduced;
      if (reduced) shaker.clear();
    },
    setOccluders(next) {
      occlusion.setOccluders(next);
      occlusion.reset();
    },
    reset(target) {
      occlusion.reset();
      framer.reset();
      shaker.clear();
      initialized = false;
      solve(target, 0, true);
    },
    getTelemetry: () => lastTelemetry,
    dispose() {
      occlusion.setOccluders([]);
    },
  };
}

export interface TopDownCameraBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface TopDownCameraTarget extends CameraFocusTarget {
  /** Optional planar velocity; estimated from position deltas when omitted. */
  readonly vx?: number;
  readonly vz?: number;
}

export interface TopDownCameraOptions extends SharedRigOptions {
  /** Lens distance from the focus point along the view ray (default 18). */
  readonly distance?: number;
  readonly minDistance?: number;
  readonly maxDistance?: number;
  /** Angle below the horizon in degrees (default 58; isometric uses 35.264). */
  readonly pitchDeg?: number;
  /** Azimuth in degrees; 0 places the camera on +Z looking toward -Z (default 0; isometric uses 45). */
  readonly yawDeg?: number;
  /** Classic isometric angles (yaw 45°, pitch 35.264°) unless explicitly overridden. */
  readonly isometric?: boolean;
  /** Seconds of velocity look-ahead (default 0.35). */
  readonly lookAheadTime?: number;
  /** Maximum look-ahead offset in meters (default 4). */
  readonly maxLookAhead?: number;
  readonly followSharpness?: number;
  readonly lookAheadSharpness?: number;
  /** Clamp the focus point to the playable area. */
  readonly bounds?: TopDownCameraBounds | null;
  /** Radius of surroundings kept visible on portrait screens when no hero bounds provider is given (default 3.5). */
  readonly framingRadius?: number;
}

export interface TopDownCameraTelemetry {
  readonly occluded: boolean;
  readonly distance: number;
  readonly framingPullback: number;
  readonly lookAheadX: number;
  readonly lookAheadZ: number;
  readonly clamped: boolean;
  readonly trauma: number;
  readonly fov: number;
}

export interface TopDownCamera {
  update(target: TopDownCameraTarget, dt: number): TopDownCameraTelemetry;
  setYawDeg(yawDeg: number): void;
  zoom(delta: number): void;
  setDistance(distance: number, opts?: { readonly immediate?: boolean }): void;
  setBounds(bounds: TopDownCameraBounds | null): void;
  /** Screen-up direction projected on the ground (for camera-relative input on rotated/isometric views). */
  getForward(out?: THREE.Vector3): THREE.Vector3;
  getRight(out?: THREE.Vector3): THREE.Vector3;
  addTrauma(amount: number): void;
  setReducedMotion(reduced: boolean): void;
  setOccluders(occluders: readonly THREE.Object3D[]): void;
  reset(target: TopDownCameraTarget, opts?: { readonly distance?: number }): void;
  getTelemetry(): TopDownCameraTelemetry;
  dispose(): void;
}

/**
 * Top-down / three-quarter / isometric camera (twin-stick, tactics, management, ARPG): velocity look-ahead,
 * playable-area clamping, occlusion pull-in for tall props, automatic portrait framing, and trauma shake.
 */
export function createTopDownCamera(
  camera: THREE.PerspectiveCamera,
  opts: TopDownCameraOptions = {},
): TopDownCamera {
  applyFovOverride(camera, opts.fov);
  const iso = Boolean(opts.isometric);
  let yawRad = THREE.MathUtils.degToRad(finiteOr(opts.yawDeg, iso ? 45 : 0));
  const pitchRad = THREE.MathUtils.degToRad(clamp(finiteOr(opts.pitchDeg, iso ? 35.264 : 58), 5, 89.5));
  const minDistance = finiteOr(opts.minDistance, 4, 0.1);
  const maxDistance = Math.max(minDistance, finiteOr(opts.maxDistance, 60, 0.1));
  let targetDistance = clamp(finiteOr(opts.distance, 18, 0.1), minDistance, maxDistance);
  let distance = targetDistance;
  const lookAheadTime = finiteOr(opts.lookAheadTime, 0.35, 0);
  const maxLookAhead = finiteOr(opts.maxLookAhead, 4, 0);
  const followSharpness = finiteOr(opts.followSharpness, 8, 0);
  const lookAheadSharpness = finiteOr(opts.lookAheadSharpness, 4, 0);
  const framingRadius = finiteOr(opts.framingRadius, 3.5, 0.1);
  const clearance = finiteOr(opts.terrainClearance, 0.6, 0);
  let bounds: TopDownCameraBounds | null = opts.bounds ?? null;
  let reducedMotion = Boolean(opts.reducedMotion);

  const occlusion = createOcclusionSolver({
    occluders: opts.occluders ?? [],
    margin: finiteOr(opts.occlusionMargin, 0.35, 0),
    probeRadius: finiteOr(opts.probeRadius, 0.18, 0),
    recoverRate: 4,
  });
  const framer = createPortraitFramer(camera, {
    enabled: opts.autoPortraitFraming ?? true,
    maxPullback: finiteOr(opts.maxFramingPullback, 10, 0),
    sharpness: 4,
    heroBoundsProvider: opts.heroBoundsProvider,
    safeViewportProvider: opts.safeViewportProvider,
  });
  const shaker = createTraumaShake(traumaConfigFrom(opts));

  const focus = new THREE.Vector3();
  const desiredFocus = new THREE.Vector3();
  const lookAhead = new THREE.Vector3();
  const lastTarget = new THREE.Vector3();
  const offsetDir = new THREE.Vector3();
  const lens = new THREE.Vector3();
  const heroBox = new THREE.Box3();
  let hasLastTarget = false;
  let initialized = false;
  let lastTelemetry: TopDownCameraTelemetry = {
    occluded: false, distance, framingPullback: 0, lookAheadX: 0, lookAheadZ: 0, clamped: false, trauma: 0, fov: camera.fov,
  };

  function solve(target: TopDownCameraTarget, dt: number, snap: boolean): TopDownCameraTelemetry {
    if (![target.x, target.y, target.z].every(Number.isFinite)) return lastTelemetry;
    const step = snap ? 0 : Math.max(0, Number.isFinite(dt) ? dt : 0);
    let vx = typeof target.vx === "number" && Number.isFinite(target.vx) ? target.vx : NaN;
    let vz = typeof target.vz === "number" && Number.isFinite(target.vz) ? target.vz : NaN;
    if ((Number.isNaN(vx) || Number.isNaN(vz)) && hasLastTarget && step > 1e-5) {
      vx = (target.x - lastTarget.x) / step;
      vz = (target.z - lastTarget.z) / step;
    }
    if (!Number.isFinite(vx) || !Number.isFinite(vz)) { vx = 0; vz = 0; }
    lastTarget.set(target.x, target.y, target.z);
    hasLastTarget = true;

    const wanted = new THREE.Vector3(vx * lookAheadTime, 0, vz * lookAheadTime);
    if (wanted.length() > maxLookAhead) wanted.setLength(maxLookAhead);
    if (snap) lookAhead.copy(wanted);
    else lookAhead.lerp(wanted, 1 - Math.exp(-lookAheadSharpness * step));

    desiredFocus.set(target.x + lookAhead.x, target.y, target.z + lookAhead.z);
    let clamped = false;
    if (bounds) {
      const cx = clamp(desiredFocus.x, Math.min(bounds.minX, bounds.maxX), Math.max(bounds.minX, bounds.maxX));
      const cz = clamp(desiredFocus.z, Math.min(bounds.minZ, bounds.maxZ), Math.max(bounds.minZ, bounds.maxZ));
      clamped = cx !== desiredFocus.x || cz !== desiredFocus.z;
      desiredFocus.x = cx;
      desiredFocus.z = cz;
    }
    if (snap || !initialized) focus.copy(desiredFocus);
    else focus.lerp(desiredFocus, 1 - Math.exp(-followSharpness * step));
    distance += (targetDistance - distance) * (snap ? 1 : 1 - Math.exp(-8 * step));

    offsetDir.set(Math.sin(yawRad) * Math.cos(pitchRad), Math.sin(pitchRad), Math.cos(yawRad) * Math.cos(pitchRad));
    lens.copy(focus).addScaledVector(offsetDir, distance);
    camera.position.copy(lens);
    camera.lookAt(focus);
    const pull = framer.update(step, () => heroBox.set(
      new THREE.Vector3(target.x - framingRadius, target.y, target.z - framingRadius),
      new THREE.Vector3(target.x + framingRadius, target.y + 2, target.z + framingRadius),
    ), snap);
    lens.copy(focus).addScaledVector(offsetDir, distance + pull);
    let occluded = false;
    if (opts.terrain) {
      const floor = opts.terrain.heightAt(lens.x, lens.z) + clearance;
      if (lens.y < floor) {
        lens.y = floor;
        occluded = true;
      }
    }
    occluded = occlusion.resolve(focus, lens, step, lens).occluded || occluded;
    camera.position.copy(lens);
    camera.lookAt(focus);
    shaker.apply(camera, step, reducedMotion, occlusion.enabled);
    camera.updateMatrixWorld();
    initialized = true;
    lastTelemetry = {
      occluded,
      distance: Number(focus.distanceTo(lens).toFixed(3)),
      framingPullback: Number(pull.toFixed(3)),
      lookAheadX: Number(lookAhead.x.toFixed(3)),
      lookAheadZ: Number(lookAhead.z.toFixed(3)),
      clamped,
      trauma: Number(shaker.trauma.toFixed(4)),
      fov: Number(camera.fov.toFixed(2)),
    };
    return lastTelemetry;
  }

  return {
    update(target, dt) {
      return solve(target, dt, !initialized);
    },
    setYawDeg(next) {
      if (Number.isFinite(next)) yawRad = THREE.MathUtils.degToRad(next);
    },
    zoom(delta) {
      if (Number.isFinite(delta)) targetDistance = clamp(targetDistance + delta, minDistance, maxDistance);
    },
    setDistance(next, distanceOpts) {
      if (!Number.isFinite(next)) return;
      targetDistance = clamp(next, minDistance, maxDistance);
      if (distanceOpts?.immediate) {
        distance = targetDistance;
        if (initialized) {
          offsetDir.set(Math.sin(yawRad) * Math.cos(pitchRad), Math.sin(pitchRad), Math.cos(yawRad) * Math.cos(pitchRad));
          lens.copy(focus).addScaledVector(offsetDir, distance + lastTelemetry.framingPullback);
          if (opts.terrain) {
            const floor = opts.terrain.heightAt(lens.x, lens.z) + clearance;
            if (lens.y < floor) lens.y = floor;
          }
          camera.position.copy(lens);
          camera.lookAt(focus);
          camera.updateMatrixWorld();
          lastTelemetry = {
            ...lastTelemetry,
            distance: Number(focus.distanceTo(lens).toFixed(3)),
          };
        }
      }
    },
    setBounds(next) {
      bounds = next;
    },
    getForward(out = new THREE.Vector3()) {
      return out.set(-Math.sin(yawRad), 0, -Math.cos(yawRad));
    },
    getRight(out = new THREE.Vector3()) {
      return out.set(Math.cos(yawRad), 0, -Math.sin(yawRad));
    },
    addTrauma(amount) {
      shaker.add(amount, reducedMotion);
    },
    setReducedMotion(reduced) {
      reducedMotion = reduced;
      if (reduced) shaker.clear();
    },
    setOccluders(next) {
      occlusion.setOccluders(next);
      occlusion.reset();
    },
    reset(target, resetOpts) {
      if (typeof resetOpts?.distance === "number" && Number.isFinite(resetOpts.distance)) {
        targetDistance = clamp(resetOpts.distance, minDistance, maxDistance);
      }
      distance = targetDistance;
      occlusion.reset();
      framer.reset();
      shaker.clear();
      hasLastTarget = false;
      initialized = false;
      lookAhead.set(0, 0, 0);
      solve(target, 0, true);
    },
    getTelemetry: () => lastTelemetry,
    dispose() {
      occlusion.setOccluders([]);
    },
  };
}
