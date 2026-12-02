import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { createObjectiveScreenGuide, measureObjectiveGuideViewport } from "./camera-3c.js";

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
