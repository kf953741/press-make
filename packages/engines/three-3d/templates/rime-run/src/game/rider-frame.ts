import * as THREE from "three";
import { clamp, heightAt, LENGTH, RADIUS, worldPoint } from "./terrain";
import type { Motion } from "./ride";

const Z_AXIS = new THREE.Vector3(0, 0, 1);

export interface RiderKinematics {
  readonly foot: THREE.Vector3;
  readonly ground: THREE.Vector3;
  readonly radialAcross: THREE.Vector3;
  readonly radialUp: THREE.Vector3;
  readonly groundUp: THREE.Vector3;
  readonly forward: THREE.Vector3;
  readonly rootPos: THREE.Vector3;
  readonly rootRotation: THREE.Quaternion;
  readonly boardRight: THREE.Vector3;
  readonly boardUp: THREE.Vector3;
  readonly boardBack: THREE.Vector3;
  readonly tailWorld: THREE.Vector3;
  readonly tailGround: THREE.Vector3;
  readonly railContact: THREE.Vector3;
  readonly nozzleLeft: THREE.Vector3;
  readonly nozzleRight: THREE.Vector3;
  readonly nozzleDir: THREE.Vector3;
  boardTilt: number;
  tailU: number;
  tailS: number;
  tailClearance: number;
  update(motion: Motion, onRail: boolean): void;
  boardPoint(out: THREE.Vector3, x: number, y: number, z: number): THREE.Vector3;
  projectToGround(out: THREE.Vector3, worldPos: THREE.Vector3, offsetAlongUp: number): number;
}

export function createRiderKinematics(): RiderKinematics {
  const foot = new THREE.Vector3();
  const ground = new THREE.Vector3();
  const radialAcross = new THREE.Vector3();
  const radialUp = new THREE.Vector3();
  const groundUp = new THREE.Vector3();
  const forward = new THREE.Vector3();
  const rootPos = new THREE.Vector3();
  const boardRight = new THREE.Vector3();
  const boardUp = new THREE.Vector3();
  const boardBack = new THREE.Vector3();
  const tailWorld = new THREE.Vector3();
  const tailGround = new THREE.Vector3();
  const railContact = new THREE.Vector3();
  const nozzleLeft = new THREE.Vector3();
  const nozzleRight = new THREE.Vector3();
  const nozzleDir = new THREE.Vector3(0, -1, 0);

  const x1 = new THREE.Vector3();
  const x2 = new THREE.Vector3();
  const z1 = new THREE.Vector3();
  const z2 = new THREE.Vector3();
  const baseUp = new THREE.Vector3();
  const baseBack = new THREE.Vector3();
  const baseSide = new THREE.Vector3();
  const basisMatrix = new THREE.Matrix4();
  const rootRotation = new THREE.Quaternion();
  const tiltQuat = new THREE.Quaternion();

  const kin: RiderKinematics = {
    foot,
    ground,
    radialAcross,
    radialUp,
    groundUp,
    forward,
    rootPos,
    rootRotation,
    boardRight,
    boardUp,
    boardBack,
    tailWorld,
    tailGround,
    railContact,
    nozzleLeft,
    nozzleRight,
    nozzleDir,
    boardTilt: 0,
    tailU: 0,
    tailS: 0,
    tailClearance: 0,

    boardPoint(out: THREE.Vector3, x: number, y: number, z: number) {
      return out
        .copy(rootPos)
        .addScaledVector(boardRight, x)
        .addScaledVector(boardUp, y)
        .addScaledVector(boardBack, z);
    },

    projectToGround(out: THREE.Vector3, worldPos: THREE.Vector3, offsetAlongUp: number) {
      const u = Math.atan2(worldPos.x, RADIUS - worldPos.y) * RADIUS;
      const s = clamp(-worldPos.z, 0, LENGTH);
      const h = RADIUS - Math.hypot(worldPos.x, RADIUS - worldPos.y);
      const gh = heightAt(u, s);
      const [gx, gy, gz] = worldPoint(u, s, gh);
      out.set(gx, gy, gz).addScaledVector(groundUp, offsetAlongUp);
      return h - gh;
    },

    update(m: Motion, onRail: boolean) {
      const angle = m.lane / RADIUS;
      radialAcross.set(Math.cos(angle), Math.sin(angle), 0);
      radialUp.set(-Math.sin(angle), Math.cos(angle), 0);

      ground.set(...worldPoint(m.lane, m.s, heightAt(m.lane, m.s)));
      x1.set(...worldPoint(m.lane - 0.31, m.s, heightAt(m.lane - 0.31, m.s)));
      x2.set(...worldPoint(m.lane + 0.31, m.s, heightAt(m.lane + 0.31, m.s)));
      z1.set(...worldPoint(m.lane, m.s - 0.31, heightAt(m.lane, m.s - 0.31)));
      z2.set(...worldPoint(m.lane, m.s + 0.31, heightAt(m.lane, m.s + 0.31)));
      groundUp.crossVectors(x2.sub(x1), z2.sub(z1)).normalize();

      forward
        .copy(radialAcross)
        .multiplyScalar(Math.sin(m.heading))
        .addScaledVector(Z_AXIS, -Math.cos(m.heading))
        .normalize();
      foot.set(...worldPoint(m.lane, m.s, m.y));

      baseUp.copy(groundUp).lerp(radialUp, 0.39 + 0.59 * m.lift).normalize();
      baseBack.copy(forward).negate().addScaledVector(baseUp, forward.dot(baseUp)).normalize();
      baseSide.crossVectors(baseUp, baseBack).normalize();
      basisMatrix.makeBasis(baseSide, baseUp, baseBack);

      kin.boardTilt = clamp(m.lean, -1, 1) * (onRail ? 0.18 : 0.47);
      const contactLift = 0.028 + 0.15 * Math.abs(Math.sin(kin.boardTilt)) * (1 - m.lift);
      rootPos.copy(foot).addScaledVector(baseUp, contactLift);
      rootRotation.setFromRotationMatrix(basisMatrix);
      tiltQuat.setFromAxisAngle(Z_AXIS, -kin.boardTilt);
      rootRotation.multiply(tiltQuat);
      if (!onRail && m.lift > 0.02) {
        tiltQuat.setFromAxisAngle(baseSide, -0.21 * m.lift);
        rootRotation.premultiply(tiltQuat);
      }

      boardRight.set(1, 0, 0).applyQuaternion(rootRotation);
      boardUp.set(0, 1, 0).applyQuaternion(rootRotation);
      boardBack.set(0, 0, 1).applyQuaternion(rootRotation);

      // True board tail emission point converted back into terrain (u, s, h) space.
      kin.boardPoint(tailWorld, 0, 0.032, 0.72);
      const tailU = Math.atan2(tailWorld.x, RADIUS - tailWorld.y) * RADIUS;
      const tailS = clamp(-tailWorld.z, 0, LENGTH);
      const tailH = RADIUS - Math.hypot(tailWorld.x, RADIUS - tailWorld.y);
      const tailGroundH = heightAt(tailU, tailS);
      kin.tailU = tailU;
      kin.tailS = tailS;
      kin.tailClearance = tailH - tailGroundH;
      tailGround.set(...worldPoint(tailU, tailS, tailGroundH));

      // Board underside center for rail contact sparks.
      kin.boardPoint(railContact, 0, 0.015, 0.04);
    },
  };

  return kin;
}
