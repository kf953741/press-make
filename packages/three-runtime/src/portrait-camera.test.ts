import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_PORTRAIT_FOV_DEG,
  applyPortraitAwareFov,
  computeAspectFittedCameraDistance,
  computePortraitAwareFov,
} from "./portrait-camera.js";

describe("portrait-camera horizontal framing utilities", () => {
  const LANDSCAPE_ASPECT = 1280 / 720;
  const PORTRAIT_ASPECT = 390 / 844;

  it("keeps base FOV and base distance unchanged on 16:9 landscape viewports", () => {
    const cam = new THREE.PerspectiveCamera(45, LANDSCAPE_ASPECT, 0.1, 200);
    const fovResult = applyPortraitAwareFov(cam, {
      baseFovDeg: 45,
      width: 1280,
      height: 720,
    });
    expect(fovResult.fovDeg).toBeCloseTo(45, 5);
    expect(fovResult.recommendedDistanceMultiplier).toBe(1);
    expect(fovResult.isPortrait).toBe(false);
    expect(cam.fov).toBeCloseTo(45, 5);
    expect(cam.aspect).toBeCloseTo(LANDSCAPE_ASPECT, 6);

    const dist = computeAspectFittedCameraDistance({
      aspect: LANDSCAPE_ASPECT,
      fovDeg: 45,
      baseDistance: 10,
      targetHorizontalSpan: 8,
      margin: 1.1,
    });
    expect(dist).toBe(10);
  });

  it("applies portrait FOV limits only below the authored reference aspect", () => {
    const camera = new THREE.PerspectiveCamera();
    const baseFovDeg = 57.125;
    for (const aspect of [LANDSCAPE_ASPECT, 3]) {
      const result = applyPortraitAwareFov(camera, {
        baseFovDeg, aspect, minFovDeg: 65, maxFovDeg: 75,
      });
      expect(result.fovDeg).toBe(baseFovDeg);
      expect(result.recommendedDistanceMultiplier).toBe(1);
      expect(camera.fov).toBe(baseFovDeg);
    }
    expect(computePortraitAwareFov({ baseFovDeg, aspect: 2, minFovDeg: 30, maxFovDeg: 50 }).fovDeg)
      .toBe(baseFovDeg);
    expect(computePortraitAwareFov({ baseFovDeg, aspect: 0.06, referenceAspect: 0.05 }).fovDeg)
      .toBe(baseFovDeg);
  });

  it("bounds extreme framing math and uses the camera aspect for unusable viewport sizes", () => {
    expect(computeAspectFittedCameraDistance({
      aspect: NaN, fovDeg: 0, baseDistance: 7, referenceAspect: 0, margin: NaN,
    })).toBe(7);
    expect(computeAspectFittedCameraDistance({
      aspect: Number.MIN_VALUE, fovDeg: 0, baseDistance: 0, referenceAspect: Number.MAX_VALUE,
    })).toBe(0);
    const distance = computeAspectFittedCameraDistance({
      aspect: Number.MIN_VALUE, fovDeg: 0, baseDistance: 2, targetHorizontalSpan: Number.MAX_VALUE,
    });
    expect(distance).toBe(Number.MAX_VALUE);

    const camera = new THREE.PerspectiveCamera(45, 1.25, 0.1, 200);
    expect(applyPortraitAwareFov(camera, { baseFovDeg: NaN, width: 390, height: 0 }).aspect).toBe(1.25);
    expect(applyPortraitAwareFov(camera, {
      baseFovDeg: 0, aspect: NaN, width: Number.MAX_VALUE, height: Number.MIN_VALUE,
    })).toMatchObject({ baseFovDeg: 45, aspect: 1.25 });
    const extreme = applyPortraitAwareFov(camera, { baseFovDeg: 45, aspect: Number.MIN_VALUE });
    expect(extreme.fovDeg).toBeCloseTo(DEFAULT_MAX_PORTRAIT_FOV_DEG);
    expect(Number.isFinite(extreme.recommendedDistanceMultiplier)).toBe(true);
    expect(camera.projectionMatrix.elements.every(Number.isFinite)).toBe(true);
  });

  it("expands camera distance mathematically on 390x844 portrait so horizontal arena span stays inside NDC [-1, 1]", () => {
    const targetHorizontalSpan = 8.0; // Two fighters + combat spacing
    const baseDistance = 10;
    const fovDeg = 45;
    const portraitDist = computeAspectFittedCameraDistance({
      aspect: PORTRAIT_ASPECT,
      fovDeg,
      baseDistance,
      targetHorizontalSpan,
      margin: 1.1,
    });

    expect(portraitDist).toBeGreaterThan(baseDistance);

    const cam = new THREE.PerspectiveCamera(fovDeg, PORTRAIT_ASPECT, 0.1, 200);
    cam.position.set(0, 2, portraitDist);
    cam.lookAt(0, 2, 0);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    // Left and right arena edges (-4m and +4m) must project strictly inside [-1, 1] with ~10% margin.
    const leftEdge = new THREE.Vector3(-targetHorizontalSpan / 2, 2, 0).project(cam);
    const rightEdge = new THREE.Vector3(targetHorizontalSpan / 2, 2, 0).project(cam);
    expect(Math.abs(leftEdge.x)).toBeLessThanOrEqual(1 / 1.1 + 1e-4);
    expect(Math.abs(rightEdge.x)).toBeLessThanOrEqual(1 / 1.1 + 1e-4);
    expect(leftEdge.x).toBeCloseTo(-1 / 1.1, 4);
    expect(rightEdge.x).toBeCloseTo(1 / 1.1, 4);
  });

  it("expands vertical FOV on 390x844 portrait up to maxFovDeg and supplies exact distance multiplier for remaining span", () => {
    const baseFovDeg = 45;
    const baseDistance = 10;
    const cam = new THREE.PerspectiveCamera(baseFovDeg, LANDSCAPE_ASPECT, 0.1, 200);

    // Measure reference horizontal half-width visible at baseDistance on 16:9 landscape
    const refHalfWidth =
      baseDistance * Math.tan(THREE.MathUtils.degToRad(baseFovDeg) * 0.5) * LANDSCAPE_ASPECT;

    // 1. Default anti-fisheye cap (maxFovDeg=78): expands FOV to 78 and reports exact pullback multiplier
    const capped = applyPortraitAwareFov(cam, {
      baseFovDeg,
      aspect: PORTRAIT_ASPECT,
    });
    expect(capped.isPortrait).toBe(true);
    expect(capped.fovDeg).toBeCloseTo(DEFAULT_MAX_PORTRAIT_FOV_DEG, 5);
    expect(cam.fov).toBeCloseTo(DEFAULT_MAX_PORTRAIT_FOV_DEG, 5);
    expect(capped.recommendedDistanceMultiplier).toBeGreaterThan(1);

    const combinedDistance = baseDistance * capped.recommendedDistanceMultiplier;
    const combinedHalfWidth =
      combinedDistance * Math.tan(THREE.MathUtils.degToRad(cam.fov) * 0.5) * PORTRAIT_ASPECT;
    expect(combinedHalfWidth).toBeCloseTo(refHalfWidth, 5);

    // 2. High FOV cap allows matching full horizontal FOV purely via vertical FOV expansion
    const uncapped = computePortraitAwareFov({
      baseFovDeg,
      aspect: PORTRAIT_ASPECT,
      maxFovDeg: 130,
    });
    expect(uncapped.fovDeg).toBeGreaterThan(100);
    expect(uncapped.recommendedDistanceMultiplier).toBeCloseTo(1, 5);
    const pureFovHalfWidth =
      baseDistance * Math.tan(THREE.MathUtils.degToRad(uncapped.fovDeg) * 0.5) * PORTRAIT_ASPECT;
    expect(pureFovHalfWidth).toBeCloseTo(refHalfWidth, 5);
  });
});
