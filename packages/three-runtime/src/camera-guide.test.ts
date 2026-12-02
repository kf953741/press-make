import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { createObjectiveScreenGuide } from "./camera-3c.js";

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
