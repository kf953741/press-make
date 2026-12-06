import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  createFollowCamera3C,
  createHeroFramingDolly,
  createObjectiveScreenGuide,
  createThirdPersonOrbitCamera,
  createTopDownCamera,
  measureObjectiveGuideViewport,
  type CameraTargetState,
} from "./camera-3c.js";
import { ContactBus } from "./contact-bus.js";
import type { TerrainSampler } from "./physics.js";

const flatTerrain = {
  heightAt: () => 0,
  sample: () => ({ height: 0, normal: [0, 1, 0], slope: 0, surface: "stone" }),
} as unknown as TerrainSampler;

function wallAt(z: number, width = 30, height = 20): THREE.Mesh {
  const wall = new THREE.Mesh(new THREE.BoxGeometry(width, height, 0.4), new THREE.MeshStandardMaterial());
  wall.position.set(0, height / 2 - 1, z);
  wall.updateMatrixWorld(true);
  return wall;
}

function projectedCornersInside(camera: THREE.PerspectiveCamera, bounds: THREE.Box3, width: number, height: number): boolean {
  camera.updateMatrixWorld();
  for (let i = 0; i < 8; i++) {
    const p = new THREE.Vector3(i & 1 ? bounds.max.x : bounds.min.x, i & 2 ? bounds.max.y : bounds.min.y,
      i & 4 ? bounds.max.z : bounds.min.z).project(camera);
    const px = (p.x + 1) * width / 2, py = (1 - p.y) * height / 2;
    if (px < -1e-3 || px > width + 1e-3 || py < -1e-3 || py > height + 1e-3 || p.z > 1) return false;
  }
  return true;
}

const chaseTarget: CameraTargetState = { x: 0, y: 0, z: 0, heading: 0, speed: 0, carveAngle: 0, boosting: false };

describe("3D objective position and direction", () => {
  const view = { width: 390, height: 844, insets: { left: 30, right: 46, top: 118, bottom: 210 } };
  const camera = new THREE.PerspectiveCamera(58, view.width / view.height, 0.1, 200);
  const guide = createObjectiveScreenGuide(camera);

  it("leaves an already visible target at its actual projected position", () => {
    expect(guide(new THREE.Vector3(0, 0, -20), view)).toEqual({
      x: 195, y: 422, onScreen: true, behindCamera: false, directionX: 0, directionY: 0,
    });
  });

  it("routes offscreen objectives to safe edges horizontally or vertically, clear of HUD/controls", () => {
    expect(guide(new THREE.Vector3(7, 0, -4), view)).toMatchObject({ x: 344, onScreen: false, behindCamera: false });
    expect(guide(new THREE.Vector3(0, 9, -8), view)).toMatchObject({ y: 118, onScreen: false });
    expect(guide(new THREE.Vector3(0, -9, -8), view)).toMatchObject({ y: 634, onScreen: false });
  });

  it("does not mirror a behind-camera target or depend on a stale camera transform", () => {
    const behindRight = guide(new THREE.Vector3(6, 0, 8), view)!;
    expect(behindRight).toMatchObject({ x: 344, directionX: 1, behindCamera: true, onScreen: false });
    expect(guide(new THREE.Vector3(0, 0, 0), view)).toMatchObject({ y: 634, directionY: 1, behindCamera: true });
    camera.position.z = 10;
    try {
      expect(guide(new THREE.Vector3(0, 0, 8), view)).toMatchObject({ onScreen: true, behindCamera: false });
    } finally {
      camera.position.z = 0;
    }
  });

  it("honors a large one-sided control inset in a short embedded portrait canvas", () => {
    const short = { ...view, height: 300, insets: { top: 46, bottom: 180 } };
    expect(guide(new THREE.Vector3(0, -9, -8), short)).toMatchObject({
      y: 120, onScreen: false, directionY: 1,
    });
    expect(guide(new THREE.Vector3(0, 0, -20), short)).toMatchObject({ y: 120, onScreen: false });
  });

  it("does not place an arrow where opposing controls leave no usable space", () => {
    expect(guide(new THREE.Vector3(0, 0, -20), {
      ...view, height: 240, insets: { top: 54, bottom: 188 },
    })).toBeNull();
    expect(guide(new THREE.Vector3(0, 0, -20), {
      ...view, insets: { left: 220, right: 170 },
    })).toBeNull();
  });
});

describe("live objective guide layout measurement", () => {
  function box(left: number, top: number, width: number, height: number) {
    return { getBoundingClientRect: () => ({
      left, top, width, height, x: left, y: top, right: left + width, bottom: top + height,
      toJSON: () => ({}),
    }) };
  }

  it("combines the current HUD, prompt and control coverage relative to an offset canvas", () => {
    const canvas = box(40, 80, 360, 300);
    const viewport = measureObjectiveGuideViewport(canvas, {
      top: [box(50, 90, 340, 30)],
      bottom: [box(46, 203, 348, 54), box(60, 301, 100, 90)],
      left: [box(-200, 100, 220, 80)],
    }, { top: 16, bottom: 16, left: 46, right: 46 });
    expect(viewport).toEqual({ width: 360, height: 300, insets: { top: 56, bottom: 193, left: 46, right: 46 } });
    const camera = new THREE.PerspectiveCamera(58, 360 / 300, 0.1, 200);
    const result = createObjectiveScreenGuide(camera)(new THREE.Vector3(0, -9, -8), viewport);
    expect(result).toMatchObject({ onScreen: false, y: 107 });
    expect(80 + result!.y + 16).toBe(203);
  });

  it("ignores hidden/nonoverlapping overlays and leaves no marker when visible HUD consumes all available height", () => {
    const canvas = box(0, 0, 360, 300);
    const bottom = [box(0, 121, 360, 58), box(0, 0, 0, 0)];
    const top = [box(0, 0, 360, 110), box(500, 0, 120, 300)];
    const marker = { top: 16, bottom: 16 };
    const camera = new THREE.PerspectiveCamera(58, 360 / 300, 0.1, 200);
    const guide = createObjectiveScreenGuide(camera);
    const target = new THREE.Vector3(0, 0, -10);
    expect(guide(target, measureObjectiveGuideViewport(canvas, { top, bottom }, marker))).toBeNull();
    const compactLayout = { top: [box(0, 0, 360, 60)], bottom };
    expect(guide(target, measureObjectiveGuideViewport(canvas, compactLayout, marker))).toMatchObject({ y: 105 });
  });
});

describe("opt-in hero framing for portrait pursuit cameras", () => {
  const viewport = { width: 390, height: 720, insets: { left: 14, right: 34, top: 65, bottom: 140 } };
  const bounds = new THREE.Box3(new THREE.Vector3(1.0, -0.7, -3.1), new THREE.Vector3(2.0, 0.4, -2.8));

  it("suggests the smallest pullback for actual projected corners without changing FOV, rotation, or bounds", () => {
    const camera = new THREE.PerspectiveCamera(55, viewport.width / viewport.height, 0.1, 50);
    camera.rotation.y = 0.015;
    const originalQuaternion = camera.quaternion.clone();
    const originalHero = bounds.clone();
    const direction = camera.getWorldDirection(new THREE.Vector3());
    const estimate = createHeroFramingDolly(camera)(bounds, viewport, 8)!;
    expect(estimate.distance).toBeGreaterThan(1);
    expect(estimate.fullyFits).toBe(true);
    expect(camera.position.length()).toBe(0);
    camera.position.addScaledVector(direction, -estimate.distance);
    camera.updateMatrixWorld();
    const seenRight = [];
    for (const x of [bounds.min.x, bounds.max.x]) for (const y of [bounds.min.y, bounds.max.y]) {
      for (const z of [bounds.min.z, bounds.max.z]) {
        const p = new THREE.Vector3(x, y, z).project(camera);
        const px = (p.x + 1) * viewport.width / 2, py = (1 - p.y) * viewport.height / 2;
        expect(px).toBeGreaterThanOrEqual(viewport.insets.left - 1e-7);
        expect(px).toBeLessThanOrEqual(viewport.width - viewport.insets.right + 1e-7);
        expect(py).toBeGreaterThanOrEqual(viewport.insets.top - 1e-7);
        expect(py).toBeLessThanOrEqual(viewport.height - viewport.insets.bottom + 1e-7);
        seenRight.push(px);
      }
    }
    expect(Math.max(...seenRight)).toBeCloseTo(viewport.width - viewport.insets.right, 8);
    expect(camera.fov).toBe(55);
    expect(camera.quaternion.equals(originalQuaternion)).toBe(true);
    expect(bounds.equals(originalHero)).toBe(true);
  });

  it("does not alter centered composition and exposes insufficient budget or unusable safe area", () => {
    const camera = new THREE.PerspectiveCamera(55, viewport.width / viewport.height, 0.1, 50);
    const centered = new THREE.Box3(new THREE.Vector3(-0.3, -0.6, -10), new THREE.Vector3(0.3, 0.6, -9.5));
    const estimate = createHeroFramingDolly(camera);
    expect(estimate(centered, viewport, 8)).toEqual({ distance: 0, requiredDistance: 0, fullyFits: true });
    expect(estimate(bounds, viewport, 1)).toMatchObject({ distance: 1, fullyFits: false });
    expect(estimate(bounds, { ...viewport, insets: { bottom: 500 } }, 8)).toBeNull();
    camera.far = 3.6;
    camera.updateProjectionMatrix();
    expect(estimate(bounds, viewport, 8)).toMatchObject({ distance: 0.5, fullyFits: false });
  });
});

describe("follow camera wall occlusion, portrait framing and trauma (real Three.js raycasts)", () => {
  it("keeps legacy behavior by default and snaps in front of a wall between hero and lens", () => {
    const legacyCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);
    const legacy = createFollowCamera3C(legacyCam, flatTerrain, new ContactBus());
    legacy.reset(chaseTarget);
    expect(legacyCam.position.z).toBeGreaterThan(7.5);
    expect(legacy.getTelemetry()).not.toHaveProperty("wallOccluded");
    expect(legacy.getTelemetry()).not.toHaveProperty("framingPullback");

    const wall = wallAt(4);
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);
    const cam3c = createFollowCamera3C(camera, flatTerrain, new ContactBus(), { occluders: [wall], occlusionMargin: 0.3 });
    cam3c.reset(chaseTarget);
    expect(camera.position.z).toBeLessThan(4 - 0.2 - 0.25);
    expect(camera.position.z).toBeGreaterThan(0.5);
    expect(cam3c.getTelemetry()).toMatchObject({ occluded: true, wallOccluded: true });
    for (let i = 0; i < 30; i++) cam3c.update(chaseTarget, 1 / 60);
    expect(camera.position.z).toBeLessThan(3.6);
    expect(cam3c.getTelemetry()).toMatchObject({ occluded: true, wallOccluded: true });

    // Hidden or camera-ignored scenery never pulls the lens in; recovery eases back out smoothly.
    wall.visible = false;
    cam3c.update(chaseTarget, 1 / 60);
    const firstFrameZ = camera.position.z;
    expect(firstFrameZ).toBeLessThan(5);
    for (let i = 0; i < 120; i++) cam3c.update(chaseTarget, 1 / 60);
    expect(camera.position.z).toBeGreaterThan(7.5);
    expect(cam3c.getTelemetry()).toMatchObject({ occluded: false, wallOccluded: false });
    cam3c.dispose();
    legacy.dispose();
  });

  it("keeps the lens in front of a wall inside its former minimum distance, even during trauma", () => {
    const camera = new THREE.PerspectiveCamera(60, 390 / 844, 0.1, 500);
    const camera3c = createFollowCamera3C(camera, flatTerrain, new ContactBus(), {
      occluders: [wallAt(0.45)], occlusionMargin: 0.1, autoPortraitFraming: true,
    });
    camera3c.reset(chaseTarget);
    camera3c.addTrauma(1);
    for (let i = 0; i < 10; i++) camera3c.update(chaseTarget, 1 / 60);
    expect(camera.position.z).toBeLessThan(0.25);
    const lastPosition = camera.position.clone();
    camera3c.update({ ...chaseTarget, speed: Number.NaN }, 1 / 60);
    expect(camera.position).toEqual(lastPosition);
    camera3c.dispose();
  });

  it("dollies back on portrait screens to fit the hero, but never through an occluder", () => {
    const hero = new THREE.Box3(new THREE.Vector3(-2.4, 0, -2.4), new THREE.Vector3(2.4, 2.2, 2.4));
    const viewport = { width: 390, height: 844 };
    const make = (occluders?: THREE.Object3D[]) => {
      const camera = new THREE.PerspectiveCamera(60, 390 / 844, 0.1, 500);
      const cam3c = createFollowCamera3C(camera, flatTerrain, new ContactBus(), {
        autoPortraitFraming: true, heroBoundsProvider: () => hero, safeViewportProvider: () => viewport,
        maxFramingPullback: 12, ...(occluders ? { occluders } : {}),
      });
      return { camera, cam3c };
    };
    const plainCam = new THREE.PerspectiveCamera(60, 390 / 844, 0.1, 500);
    createFollowCamera3C(plainCam, flatTerrain, new ContactBus()).reset(chaseTarget);

    const framed = make();
    framed.cam3c.reset(chaseTarget);
    expect(framed.cam3c.getTelemetry().framingPullback).toBeGreaterThan(0.5);
    expect(framed.camera.position.length()).toBeGreaterThan(plainCam.position.length() + 0.5);
    expect(projectedCornersInside(framed.camera, hero, 390, 844)).toBe(true);
    expect(projectedCornersInside(plainCam, hero, 390, 844)).toBe(false);
    for (let i = 0; i < 60; i++) framed.cam3c.update(chaseTarget, 1 / 60);
    expect(projectedCornersInside(framed.camera, hero, 390, 844)).toBe(true);

    const walled = make([wallAt(9.5)]);
    walled.cam3c.reset(chaseTarget);
    for (let i = 0; i < 30; i++) walled.cam3c.update(chaseTarget, 1 / 60);
    expect(walled.camera.position.z).toBeLessThan(9.5 - 0.2);
    expect(walled.cam3c.getTelemetry()).toMatchObject({ wallOccluded: true });

    framed.camera.aspect = 16 / 9;
    framed.camera.updateProjectionMatrix();
    for (let i = 0; i < 120; i++) framed.cam3c.update(chaseTarget, 1 / 60);
    expect(framed.cam3c.getTelemetry().framingPullback).toBeLessThan(0.05);
  });

  it("applies squared trauma shake with exponential decay and honors reducedMotion", () => {
    const steadyCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);
    const shakyCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);
    const steady = createFollowCamera3C(steadyCam, flatTerrain, new ContactBus());
    const shaky = createFollowCamera3C(shakyCam, flatTerrain, new ContactBus());
    steady.reset(chaseTarget);
    shaky.reset(chaseTarget);
    shaky.addTrauma(1);
    steady.update(chaseTarget, 1 / 60);
    shaky.update(chaseTarget, 1 / 60);
    expect(shakyCam.quaternion.angleTo(steadyCam.quaternion)).toBeGreaterThan(0.001);
    const trauma0 = shaky.getTelemetry().trauma!;
    expect(trauma0).toBeGreaterThan(0.9);
    for (let i = 0; i < 30; i++) {
      steady.update(chaseTarget, 1 / 60);
      shaky.update(chaseTarget, 1 / 60);
    }
    const trauma1 = shaky.getTelemetry().trauma!;
    expect(trauma1).toBeLessThan(trauma0 * 0.5);
    expect(trauma1).toBeGreaterThan(0);
    for (let i = 0; i < 400; i++) {
      steady.update(chaseTarget, 1 / 60);
      shaky.update(chaseTarget, 1 / 60);
    }
    expect(shaky.getTelemetry().trauma).toBe(0);
    expect(shakyCam.quaternion.angleTo(steadyCam.quaternion)).toBeLessThan(1e-6);

    shaky.addTrauma(0.8);
    shaky.setReducedMotion(true);
    steady.setReducedMotion(true);
    shaky.addTrauma(1);
    steady.update(chaseTarget, 1 / 60);
    shaky.update(chaseTarget, 1 / 60);
    expect(shaky.getTelemetry().trauma).toBe(0);
    expect(shakyCam.position.distanceTo(steadyCam.position)).toBeLessThan(1e-9);
  });
});

describe("third-person orbit camera", () => {
  it("orbits with drag input, pulls in on walls, and frames the hero on portrait screens", () => {
    const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.1, 300);
    const orbit = createThirdPersonOrbitCamera(camera);
    const target = { x: 0, y: 0, z: 0 };
    const tel = orbit.update(target, 1 / 60);
    expect(tel).toMatchObject({ occluded: false, framingPullback: 0, trauma: 0 });
    expect(camera.position.z).toBeGreaterThan(4);
    expect(Math.abs(camera.position.x)).toBeLessThan(1e-6);
    expect(orbit.getForward().toArray().map(v => Math.round(v * 1000) / 1000)).toEqual([-0, 0, -1]);

    orbit.rotate(Math.PI / 2, 0);
    for (let i = 0; i < 90; i++) orbit.update(target, 1 / 60);
    expect(camera.position.x).toBeGreaterThan(4);
    expect(orbit.getRight().z).toBeCloseTo(-1, 3);
    orbit.setAngles(0, 0.3, true);
    orbit.zoom(100);
    for (let i = 0; i < 90; i++) orbit.update(target, 1 / 60);
    expect(orbit.getTelemetry().desiredDistance).toBeCloseTo(14, 1);

    orbit.setOccluders([wallAt(3)]);
    orbit.update(target, 1 / 60);
    expect(camera.position.z).toBeLessThan(3 - 0.2);
    expect(orbit.getTelemetry().occluded).toBe(true);
    expect(orbit.getTelemetry().distance).toBeLessThan(orbit.getTelemetry().desiredDistance);

    const portrait = new THREE.PerspectiveCamera(55, 390 / 844, 0.1, 300);
    const hero = new THREE.Box3(new THREE.Vector3(-2, 0, -2), new THREE.Vector3(2, 2.4, 2));
    const framed = createThirdPersonOrbitCamera(portrait, { distance: 4, heroBoundsProvider: () => hero, maxFramingPullback: 10 });
    framed.reset(target);
    expect(framed.getTelemetry().framingPullback).toBeGreaterThan(0.5);
    expect(projectedCornersInside(portrait, hero, 390, 844)).toBe(true);
    orbit.dispose();
    framed.dispose();
  });

  it("shakes with trauma only when motion is allowed", () => {
    const a = new THREE.PerspectiveCamera(55, 16 / 9, 0.1, 300);
    const b = new THREE.PerspectiveCamera(55, 16 / 9, 0.1, 300);
    const steady = createThirdPersonOrbitCamera(a);
    const shaky = createThirdPersonOrbitCamera(b);
    const target = { x: 1, y: 0, z: -2 };
    steady.reset(target);
    shaky.reset(target);
    shaky.addTrauma(0.9);
    steady.update(target, 1 / 60);
    expect(shaky.update(target, 1 / 60).trauma).toBeGreaterThan(0.5);
    expect(b.quaternion.angleTo(a.quaternion)).toBeGreaterThan(1e-4);
    shaky.setReducedMotion(true);
    shaky.addTrauma(1);
    steady.update(target, 1 / 60);
    expect(shaky.update(target, 1 / 60).trauma).toBe(0);
    expect(b.position.distanceTo(a.position)).toBeLessThan(1e-9);
  });
});

describe("top-down / isometric camera", () => {
  it("looks ahead along velocity, clamps to the playable area, and frames surroundings on portrait", () => {
    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 400);
    const top = createTopDownCamera(camera, { maxLookAhead: 3, bounds: { minX: -10, maxX: 10, minZ: -10, maxZ: 10 } });
    top.reset({ x: 0, y: 0, z: 0 });
    expect(camera.position.y).toBeGreaterThan(10);
    expect(camera.position.z).toBeGreaterThan(5);
    for (let i = 0; i < 120; i++) top.update({ x: 0, y: 0, z: 0, vx: 20, vz: 0 }, 1 / 60);
    const tel = top.getTelemetry();
    expect(tel.lookAheadX).toBeGreaterThan(2.5);
    expect(tel.lookAheadX).toBeLessThanOrEqual(3 + 1e-6);
    expect(tel.clamped).toBe(false);

    // Estimated velocity from deltas + bounds clamp at the arena edge
    let x = 9;
    for (let i = 0; i < 120; i++) {
      x += 0.15;
      top.update({ x: Math.min(x, 10), y: 0, z: 0 }, 1 / 60);
    }
    expect(top.getTelemetry().clamped).toBe(true);
    const dir = camera.getWorldDirection(new THREE.Vector3());
    const t = -camera.position.y / dir.y;
    const groundHit = camera.position.clone().addScaledVector(dir, t);
    expect(groundHit.x).toBeLessThanOrEqual(10 + 1e-3);

    const iso = createTopDownCamera(new THREE.PerspectiveCamera(40, 16 / 9, 0.1, 400), { isometric: true });
    iso.reset({ x: 0, y: 0, z: 0 });
    const isoRight = iso.getRight();
    expect(isoRight.x).toBeCloseTo(Math.SQRT1_2, 4);
    expect(isoRight.z).toBeCloseTo(-Math.SQRT1_2, 4);

    const portrait = new THREE.PerspectiveCamera(50, 390 / 844, 0.1, 400);
    const framed = createTopDownCamera(portrait, { distance: 10, framingRadius: 6, maxFramingPullback: 30 });
    framed.reset({ x: 0, y: 0, z: 0 });
    expect(framed.getTelemetry().framingPullback).toBeGreaterThan(1);
    const area = new THREE.Box3(new THREE.Vector3(-6, 0, -6), new THREE.Vector3(6, 2, 6));
    expect(projectedCornersInside(portrait, area, 390, 844)).toBe(true);
  });

  it("pulls in under tall occluders and respects reducedMotion trauma", () => {
    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 400);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(40, 0.5, 40), new THREE.MeshStandardMaterial());
    roof.position.set(0, 8, 0);
    roof.updateMatrixWorld(true);
    const top = createTopDownCamera(camera, { occluders: [roof], reducedMotion: true });
    top.reset({ x: 0, y: 0, z: 0 });
    expect(top.getTelemetry().occluded).toBe(true);
    expect(camera.position.y).toBeLessThan(8);
    top.addTrauma(1);
    expect(top.update({ x: 0, y: 0, z: 0 }, 1 / 60).trauma).toBe(0);
    top.setReducedMotion(false);
    top.addTrauma(0.5);
    expect(top.update({ x: 0, y: 0, z: 0 }, 1 / 60).trauma).toBeGreaterThan(0.4);
    top.dispose();
  });

  it("supports immediate setDistance snapping and reset(target, { distance }) with zero cold-start drift", () => {
    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 400);
    const top = createTopDownCamera(camera, { distance: 17.5, autoPortraitFraming: false });
    const origin = { x: 0, y: 0, z: 0 };

    top.reset(origin);
    expect(top.getTelemetry().distance).toBeCloseTo(17.5, 3);

    // Non-immediate setDistance still smoothly interpolates over frames
    top.setDistance(22);
    const lerped = top.update(origin, 1 / 60);
    expect(lerped.distance).toBeGreaterThan(17.5);
    expect(lerped.distance).toBeLessThan(21.5);

    // Immediate setDistance snaps camera position & telemetry on the same call with zero drift across next frames
    top.setDistance(18.8, { immediate: true });
    expect(top.getTelemetry().distance).toBeCloseTo(18.8, 3);
    const snapPos = camera.position.clone();
    for (let i = 0; i < 4; i++) {
      const tel = top.update(origin, 1 / 60);
      expect(tel.distance).toBeCloseTo(18.8, 3);
      expect(camera.position.distanceTo(snapPos)).toBeLessThan(1e-6);
    }

    // reset(target, { distance }) aligns targetDistance & distance in one deterministic frame
    top.reset({ x: 4, y: 0, z: -3 }, { distance: 16.2 });
    expect(top.getTelemetry().distance).toBeCloseTo(16.2, 3);
    const resetPos = camera.position.clone();
    for (let i = 0; i < 4; i++) {
      const tel = top.update({ x: 4, y: 0, z: -3 }, 1 / 60);
      expect(tel.distance).toBeCloseTo(16.2, 3);
      expect(camera.position.distanceTo(resetPos)).toBeLessThan(1e-6);
    }

    top.dispose();
  });

  it("applies collision checks immediately and replays the same shake after reset", () => {
    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 400);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(40, 0.5, 40), new THREE.MeshStandardMaterial());
    roof.position.y = 8;
    roof.updateMatrixWorld(true);
    const top = createTopDownCamera(camera, { distance: 6, occluders: [roof], autoPortraitFraming: false });
    const target = { x: 0, y: 0, z: 0 };
    try {
      top.reset(target);
      expect(top.getTelemetry().occluded).toBe(false);
      top.setDistance(30, { immediate: true });
      expect(top.getTelemetry().occluded).toBe(true);
      expect(camera.position.y).toBeLessThan(8);
      const snapped = camera.position.clone();
      top.update(target, 1 / 60);
      expect(camera.position.toArray()).toEqual(snapped.toArray());

      const firstShake = () => {
        top.reset(target, { distance: 30 });
        top.addTrauma(0.6);
        top.update(target, 1 / 60);
        return camera.quaternion.toArray();
      };
      const first = firstShake();
      for (let i = 0; i < 12; i++) top.update(target, 1 / 60);
      expect(firstShake()).toEqual(first);
    } finally {
      top.dispose();
      roof.geometry.dispose();
      roof.material.dispose();
    }
  });
});
