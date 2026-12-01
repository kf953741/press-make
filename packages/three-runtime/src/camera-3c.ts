import * as THREE from "three";
import { ContactBus } from "./contact-bus.js";
import type { TerrainSampler } from "./physics.js";

export interface FollowCameraOptions {
  distance?: number;
  height?: number;
  lookAhead?: number;
  baseFov?: number;
  maxBoostFov?: number;
  terrainClearance?: number;
  reducedMotion?: boolean;
}

export interface CameraTargetState {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly heading: number;
  readonly speed: number;
  readonly carveAngle: number;
  readonly boosting: boolean;
}

export interface Camera3CTelemetry {
  readonly occluded: boolean;
  readonly fov: number;
  readonly clearanceMeters: number;
}

export interface FollowCamera3C {
  update(target: CameraTargetState, dt: number): Camera3CTelemetry;
  triggerImpulse(amount: number): void;
  setReducedMotion(reduced: boolean): void;
  setTerrain(sampler: TerrainSampler): void;
  reset(target: CameraTargetState): void;
  getTelemetry(): Camera3CTelemetry;
  dispose(): void;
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
  const distance = opts?.distance ?? 8.2;
  const height = opts?.height ?? 3.6;
  const lookAhead = opts?.lookAhead ?? 6.5;
  const baseFov = opts?.baseFov ?? 60;
  const maxBoostFov = opts?.maxBoostFov ?? 74;
  const clearance = opts?.terrainClearance ?? 1.45;
  let reducedMotion = Boolean(opts?.reducedMotion);

  const curPos = new THREE.Vector3();
  const curLook = new THREE.Vector3();
  const desiredPos = new THREE.Vector3();
  const desiredLook = new THREE.Vector3();
  let landingDip = 0;
  let initialized = false;
  let lastTelemetry: Camera3CTelemetry = {
    occluded: false,
    fov: baseFov,
    clearanceMeters: clearance,
  };

  const unsubscribe = bus.subscribe((ev) => {
    if (ev.kind === "land" && !reducedMotion) {
      landingDip = Math.min(0.9, landingDip + ev.intensity * 0.45);
    }
  });

  function computeDesired(target: CameraTargetState): void {
    const fwdX = -Math.sin(target.heading);
    const fwdZ = -Math.cos(target.heading);
    const rightX = Math.cos(target.heading);
    const rightZ = -Math.sin(target.heading);
    const speedRatio = clamp(target.speed / 30, 0, 1.2);
    const dynDist = distance + speedRatio * 1.4 + (target.boosting ? 0.9 : 0);

    desiredPos.set(
      target.x - fwdX * dynDist + rightX * target.carveAngle * 1.35,
      target.y + height - landingDip * 0.55 + speedRatio * 0.45,
      target.z - fwdZ * dynDist + rightZ * target.carveAngle * 1.35,
    );

    const floorY = terrain.heightAt(desiredPos.x, desiredPos.z) + clearance;
    const occluded = desiredPos.y < floorY;
    if (occluded) desiredPos.y = floorY;

    desiredLook.set(
      target.x + fwdX * lookAhead + rightX * target.carveAngle * 2.1,
      target.y + 1.45,
      target.z + fwdZ * lookAhead + rightZ * target.carveAngle * 2.1,
    );

    lastTelemetry = {
      occluded,
      fov: camera.fov,
      clearanceMeters: Number((desiredPos.y - (floorY - clearance)).toFixed(3)),
    };
  }

  function reset(target: CameraTargetState): void {
    landingDip = 0;
    computeDesired(target);
    curPos.copy(desiredPos);
    curLook.copy(desiredLook);
    camera.position.copy(curPos);
    camera.fov = baseFov;
    camera.updateProjectionMatrix();
    camera.lookAt(curLook);
    initialized = true;
  }

  function update(target: CameraTargetState, dt: number): Camera3CTelemetry {
    if (!initialized) {
      reset(target);
      return lastTelemetry;
    }

    landingDip *= Math.exp(-8.5 * dt);
    computeDesired(target);

    const posAlpha = 1 - Math.exp(-7.8 * dt);
    const lookAlpha = 1 - Math.exp(-10.5 * dt);
    curPos.lerp(desiredPos, posAlpha);
    curLook.lerp(desiredLook, lookAlpha);

    const floorY = terrain.heightAt(curPos.x, curPos.z) + clearance;
    let occluded = false;
    if (curPos.y < floorY) {
      curPos.y = floorY;
      occluded = true;
    }

    const speedRatio = clamp(target.speed / 30, 0, 1);
    const targetFov = reducedMotion
      ? baseFov
      : baseFov + speedRatio * (maxBoostFov - baseFov) * (target.boosting ? 1 : 0.65);
    camera.fov += (targetFov - camera.fov) * (1 - Math.exp(-6.5 * dt));
    camera.updateProjectionMatrix();
    camera.position.copy(curPos);
    camera.lookAt(curLook);

    if (!reducedMotion) {
      camera.rotateZ(-target.carveAngle * 0.045);
    }

    lastTelemetry = {
      occluded,
      fov: Number(camera.fov.toFixed(2)),
      clearanceMeters: Number((curPos.y - (floorY - clearance)).toFixed(3)),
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
    },
    reset,
    getTelemetry: () => lastTelemetry,
    dispose() {
      unsubscribe();
    },
  };
}
