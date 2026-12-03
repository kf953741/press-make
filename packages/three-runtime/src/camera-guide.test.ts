import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { createHeroFramingDolly, createObjectiveScreenGuide, measureObjectiveGuideViewport } from "./camera-3c.js";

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
