import * as THREE from 'three';
import { lerpPresentationAngle } from '@pressmake/game-sdk';
import type { ClosedCircuitTrack } from './track';
import type { CameraViewMode, CarState, PlayMode, RacePhase, ShotMode } from './types';

export interface RaceCameraUpdateParams {
  snap: boolean;
  dt: number;
  renderTime: number;
  car: CarState;
  trackS: number;
  playMode: PlayMode;
  racePhase: RacePhase;
  cameraView: CameraViewMode;
  activeShot: ShotMode;
  viewportWidth: number;
  reducedMotion: boolean;
}

export interface RaceCameraController {
  update: (params: RaceCameraUpdateParams) => void;
  resetChaseTracking: () => void;
  getLookTarget: () => THREE.Vector3;
}

export function createRaceCameraController(
  camera: THREE.PerspectiveCamera,
  track: ClosedCircuitTrack,
): RaceCameraController {
  const camPos = new THREE.Vector3();
  const camLook = new THREE.Vector3();
  const desiredCamPos = new THREE.Vector3();
  const desiredCamLook = new THREE.Vector3();
  const tmpFwd = new THREE.Vector3();
  const tmpRight = new THREE.Vector3();
  const tmpOffset = new THREE.Vector3();

  let smoothCamHeading = 0;
  let smoothCamDist = 6.5;
  let smoothCamHeight = 2.55;
  let smoothCamLat = 0;
  const smoothLookRel = new THREE.Vector3(0, 1.18, -15);
  let wasCarRelativeChase = false;

  const resetChaseTracking = () => {
    wasCarRelativeChase = false;
  };

  const update = (params: RaceCameraUpdateParams) => {
    const {
      snap,
      dt,
      renderTime,
      car: p,
      trackS,
      playMode,
      racePhase,
      cameraView,
      activeShot,
      viewportWidth,
      reducedMotion,
    } = params;

    const heading = p.heading;
    tmpFwd.set(-Math.sin(heading), 0, -Math.cos(heading)).normalize();
    tmpRight.set(Math.cos(heading), 0, -Math.sin(heading)).normalize();

    let targetFov = 58;
    let useCarRelativeChase = false;
    let targetDist = 6.5;
    let targetHeight = 2.55;
    let targetLat = 0;

    if (playMode === 'showroom') {
      if (activeShot === 'drift') {
        targetFov = 50;
        desiredCamPos.copy(p.pos).addScaledVector(tmpFwd, -5.15).addScaledVector(tmpRight, -3.55);
        desiredCamPos.y = 1.38;
        desiredCamLook
          .copy(p.pos)
          .addScaledVector(tmpFwd, 1.3)
          .addScaledVector(tmpRight, 0.95)
          .add(tmpOffset.set(0, 0.78, 0));
      } else if (activeShot === 'nitro') {
        targetFov = 68;
        desiredCamPos.copy(p.pos).addScaledVector(tmpFwd, -6.75).addScaledVector(tmpRight, 0.85);
        desiredCamPos.y = 1.64;
        desiredCamLook.copy(p.pos).addScaledVector(tmpFwd, 11.0).add(tmpOffset.set(0, 1.16, 0));
      } else if (activeShot === 'showroom') {
        targetFov = 42;
        const angle = 0.64 + Math.sin(renderTime * 0.25) * 0.08;
        const dist = 5.15;
        desiredCamPos
          .copy(p.pos)
          .addScaledVector(p.forward, Math.cos(angle) * dist)
          .addScaledVector(p.right, -Math.sin(angle) * dist);
        desiredCamPos.y = 0.94;
        desiredCamLook.copy(p.pos).addScaledVector(p.forward, -0.35).add(tmpOffset.set(0, 0.72, 0));
      } else {
        targetFov = 60;
        desiredCamPos.copy(p.pos).addScaledVector(tmpFwd, -6.15).addScaledVector(tmpRight, 0.55);
        desiredCamPos.y = 1.68;
        desiredCamLook.copy(p.pos).addScaledVector(tmpFwd, 12.0).add(tmpOffset.set(0, 1.05, 0));
      }
    } else if (racePhase === 'finished') {
      // Victory slow-orbit camera around the car
      targetFov = 50;
      const orbitAngle = renderTime * 0.45;
      desiredCamPos
        .copy(p.pos)
        .addScaledVector(tmpFwd, Math.cos(orbitAngle) * 5.8)
        .addScaledVector(tmpRight, Math.sin(orbitAngle) * 5.8);
      desiredCamPos.y = 1.55;
      desiredCamLook.copy(p.pos).add(tmpOffset.set(0, 0.78, 0));
    } else if (cameraView === 'hood') {
      targetFov = 66 + Math.min(p.speed / 85, 1) * 7 + p.nitroAmount * 9;
      desiredCamPos.copy(p.pos).addScaledVector(p.forward, 1.15).add(tmpOffset.set(0, 1.04, 0));
      desiredCamLook.copy(p.pos).addScaledVector(p.forward, 18.0).add(tmpOffset.set(0, 0.88, 0));
    } else if (cameraView === 'close') {
      useCarRelativeChase = true;
      const isNarrow = viewportWidth < 600;
      const pullback = isNarrow ? 0.85 : 0;
      targetFov = 62 + Math.min(p.speed / 85, 1) * 7 + p.nitroAmount * 11;
      targetDist = 4.85 + pullback + p.nitroAmount * 0.40;
      targetHeight = 2.05 + (isNarrow ? 0.20 : 0);
      targetLat = p.steer * 0.30 - p.driftDir * p.driftAmount * 0.22;
      desiredCamLook.copy(tmpFwd).multiplyScalar(12.0);
      desiredCamLook.y = 1.05;
    } else {
      // Mainstream arcade racing chase camera: centered straight-line tracking, elevated over-roof sightline + subtle corner look-ahead
      useCarRelativeChase = true;
      const aheadSmp = track.sampleAtS(trackS + 18);
      const isNarrow = viewportWidth < 600;
      const pullback = isNarrow ? 1.05 : 0;
      targetFov = 58 + Math.min(p.speed / 85, 1) * 6 + p.nitroAmount * 8;
      targetDist = 6.50 + pullback + p.nitroAmount * 0.55;
      targetHeight = 2.55 + (isNarrow ? 0.25 : 0);
      targetLat = p.steer * 0.35 - p.driftDir * p.driftAmount * 0.28;
      desiredCamLook
        .copy(aheadSmp.pos)
        .sub(p.pos)
        .multiplyScalar(0.14)
        .addScaledVector(tmpFwd, 12.5);
      desiredCamLook.y = 1.18;
    }

    if (useCarRelativeChase) {
      // Immediately snap chase smoothing state when entering chase/close from a non-car-relative view (hood/showroom/finished)
      const snapChase = snap || !wasCarRelativeChase;
      if (snapChase) {
        smoothCamHeading = heading;
        smoothCamDist = targetDist;
        smoothCamHeight = targetHeight;
        smoothCamLat = targetLat;
        smoothLookRel.copy(desiredCamLook);
        camera.fov = targetFov;
      } else {
        const k = 1 - Math.exp(-dt * 9.5);
        smoothCamHeading = lerpPresentationAngle(smoothCamHeading, heading, k);
        smoothCamDist = THREE.MathUtils.lerp(smoothCamDist, targetDist, k);
        smoothCamHeight = THREE.MathUtils.lerp(smoothCamHeight, targetHeight, k);
        smoothCamLat = THREE.MathUtils.lerp(smoothCamLat, targetLat, k);
        smoothLookRel.lerp(desiredCamLook, k);
        camera.fov = THREE.MathUtils.lerp(camera.fov, targetFov, k);
      }
      tmpFwd.set(-Math.sin(smoothCamHeading), 0, -Math.cos(smoothCamHeading)).normalize();
      tmpRight.set(Math.cos(smoothCamHeading), 0, -Math.sin(smoothCamHeading)).normalize();
      camPos
        .copy(p.pos)
        .addScaledVector(tmpFwd, -smoothCamDist)
        .addScaledVector(tmpRight, smoothCamLat);
      camPos.y = p.pos.y + smoothCamHeight;
      camLook.copy(p.pos).add(smoothLookRel);
    } else if (snap || cameraView === 'hood') {
      camPos.copy(desiredCamPos);
      camLook.copy(desiredCamLook);
      camera.fov = targetFov;
    } else {
      const k = 1 - Math.exp(-dt * 9.5);
      camPos.lerp(desiredCamPos, k);
      camLook.lerp(desiredCamLook, k);
      camera.fov = THREE.MathUtils.lerp(camera.fov, targetFov, k);
    }
    wasCarRelativeChase = useCarRelativeChase;

    const shake =
      playMode === 'showroom' || cameraView === 'hood' || reducedMotion
        ? 0
        : p.nitroAmount * 0.028 + p.driftAmount * 0.012;

    camera.position.set(
      camPos.x + Math.sin(renderTime * 47.0) * shake,
      camPos.y + Math.cos(renderTime * 53.0) * shake * 0.7,
      camPos.z,
    );
    camera.lookAt(camLook);
    camera.updateProjectionMatrix();
  };

  return {
    update,
    resetChaseTracking,
    getLookTarget: () => camLook,
  };
}
