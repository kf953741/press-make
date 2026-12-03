import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  createHumanoidPoseController,
  createStylizedArticulatedRig,
  createWeaponTrailRibbon,
  solveTwoBoneIk,
} from "./rig-ik.js";

describe("Humanoid combat rig, 2-bone IK, stride-locked locomotion, flinch/hit-stop & weapon ribbon", () => {
  describe("solveTwoBoneIk", () => {
    it("solves reachable targets exactly while preserving both bone lengths and law-of-cosines angles", () => {
      const root = new THREE.Vector3(0, 1, 0);
      const mid = new THREE.Vector3(0, 0.5, 0);
      const end = new THREE.Vector3(0, 0, 0);
      // L1 = 0.5, L2 = 0.5 -> right triangle when target is at distance sqrt(0.5)
      const dist = Math.SQRT1_2;
      const target = new THREE.Vector3(0, 1 - dist, 0);
      const pole = new THREE.Vector3(0, 0, -1);

      const sol = solveTwoBoneIk(root, mid, end, target, pole);
      expect(sol.reachable).toBe(true);
      expect(sol.endWorld.distanceTo(target)).toBeLessThan(1e-5);
      expect(sol.midWorld.distanceTo(root)).toBeCloseTo(0.5, 5);
      expect(sol.endWorld.distanceTo(sol.midWorld)).toBeCloseTo(0.5, 5);
      expect(sol.upperAngle).toBeCloseTo(Math.PI / 4, 5);
      expect(sol.lowerAngle).toBeCloseTo(Math.PI / 2, 5);
      expect(sol.midWorld.z).toBeLessThan(-0.3);

      // Flipping poleHint flips bend direction while keeping exact lengths and endpoint.
      const flipped = solveTwoBoneIk(root, mid, end, target, [0, 0, 1]);
      expect(flipped.reachable).toBe(true);
      expect(flipped.midWorld.z).toBeGreaterThan(0.3);
      expect(flipped.midWorld.distanceTo(root)).toBeCloseTo(0.5, 5);
      expect(flipped.endWorld.distanceTo(flipped.midWorld)).toBeCloseTo(0.5, 5);
      expect(flipped.endWorld.distanceTo(target)).toBeLessThan(1e-5);

      // Inputs must never be mutated and repeated calls are bit-for-bit deterministic.
      expect(root).toEqual(new THREE.Vector3(0, 1, 0));
      expect(target).toEqual(new THREE.Vector3(0, 1 - dist, 0));
      expect(solveTwoBoneIk(root, mid, end, target, pole)).toEqual(sol);
    });

    it("preserves asymmetric bone triangle lengths for arbitrary 3D targets", () => {
      const root: readonly [number, number, number] = [1, 2, -0.5];
      const mid: readonly [number, number, number] = [1.45, 2, -0.5]; // L1 = 0.45
      const end: readonly [number, number, number] = [1.45, 1.65, -0.5]; // L2 = 0.35
      const target = new THREE.Vector3(1.3, 1.55, -0.15);

      const sol = solveTwoBoneIk(root, mid, end, target, [0, 1, 0]);
      expect(sol.reachable).toBe(true);
      expect(sol.endWorld.distanceTo(target)).toBeLessThan(1e-5);
      expect(sol.midWorld.distanceTo(new THREE.Vector3(...root))).toBeCloseTo(0.45, 5);
      expect(sol.endWorld.distanceTo(sol.midWorld)).toBeCloseTo(0.35, 5);
    });

    it("clamps out-of-reach targets cleanly along target ray (too far and too close)", () => {
      const root = new THREE.Vector3(0, 2, 0);
      const mid = new THREE.Vector3(0, 1.4, 0); // L1 = 0.6
      const end = new THREE.Vector3(0, 1.0, 0); // L2 = 0.4 -> maxReach = 1.0, minReach = 0.2

      const farTarget = new THREE.Vector3(0, 2, -5);
      const farSol = solveTwoBoneIk(root, mid, end, farTarget, [0, 1, 0]);
      expect(farSol.reachable).toBe(false);
      expect(farSol.endWorld.distanceTo(root)).toBeCloseTo(1.0, 5);
      expect(farSol.endWorld.z).toBeCloseTo(-1.0, 5);
      expect(farSol.midWorld.distanceTo(root)).toBeCloseTo(0.6, 5);
      expect(farSol.endWorld.distanceTo(farSol.midWorld)).toBeCloseTo(0.4, 5);
      expect(farSol.upperAngle).toBeCloseTo(0, 5);
      expect(farSol.lowerAngle).toBeCloseTo(0, 5);

      const closeTarget = new THREE.Vector3(0, 1.95, 0); // dist = 0.05 < minReach 0.2
      const closeSol = solveTwoBoneIk(root, mid, end, closeTarget, [0, 0, -1]);
      expect(closeSol.reachable).toBe(false);
      expect(closeSol.endWorld.distanceTo(root)).toBeCloseTo(0.2, 5);
      expect(closeSol.midWorld.distanceTo(root)).toBeCloseTo(0.6, 5);
      expect(closeSol.endWorld.distanceTo(closeSol.midWorld)).toBeCloseTo(0.4, 5);
    });
  });

  describe("updateLocomotion (stride-locked gait)", () => {
    it("advances stride phase strictly with distanceDelta with zero drift when stationary", () => {
      const rig = createStylizedArticulatedRig();
      const ctrl = createHumanoidPoseController(rig);

      // Stationary frames must NEVER advance stridePhase (zero foot sliding).
      for (let i = 0; i < 45; i++) {
        const tel = ctrl.updateLocomotion({ distanceDelta: 0, strideLengthMeters: 1.6 }, 1 / 60);
        expect(tel.stridePhase).toBe(0);
      }

      // Advance exactly 0.4m of a 1.6m stride -> 0.25 cycle.
      const step1 = ctrl.updateLocomotion({ distanceDelta: 0.4, strideLengthMeters: 1.6 }, 1 / 60);
      expect(step1.stridePhase).toBeCloseTo(0.25, 6);

      // Standing still again freezes stridePhase at exact 0.25 while blending back to idle.
      for (let i = 0; i < 60; i++) {
        const idleTel = ctrl.updateLocomotion({ distanceDelta: 0, strideLengthMeters: 1.6 }, 1 / 60);
        expect(idleTel.stridePhase).toBeCloseTo(0.25, 6);
      }

      // After decaying to idle, legs and arms return near rest rotation.
      expect(Math.abs(ctrl.bones.get("thigh_l")!.rotation.x)).toBeLessThan(0.01);
      expect(Math.abs(ctrl.bones.get("thigh_r")!.rotation.x)).toBeLessThan(0.01);
      expect(Math.abs(ctrl.bones.get("upperarm_l")!.rotation.x)).toBeLessThan(0.01);
      expect(Math.abs(ctrl.bones.get("upperarm_r")!.rotation.x)).toBeLessThan(0.01);

      // Reset clears stridePhase and restores exact rest transforms.
      ctrl.reset();
      expect(ctrl.getTelemetry().stridePhase).toBe(0);
      expect(ctrl.bones.get("thigh_l")!.rotation.x).toBe(0);
    });

    it("swings legs and arms in opposite contralateral phases and supports 2-bone foot locking", () => {
      const rig = createStylizedArticulatedRig();
      const ctrl = createHumanoidPoseController(rig);

      // Build gait velocity over 10 frames reaching phase = 0.25 (sin = +1).
      const strideLen = 2.0;
      const perFrameDist = (strideLen * 0.25) / 10;
      for (let i = 0; i < 10; i++) {
        ctrl.updateLocomotion({ distanceDelta: perFrameDist, strideLengthMeters: strideLen, speed: 5.0 }, 1 / 60);
      }

      const thighL1 = ctrl.bones.get("thigh_l")!.rotation.x;
      const thighR1 = ctrl.bones.get("thigh_r")!.rotation.x;
      const armL1 = ctrl.bones.get("upperarm_l")!.rotation.x;
      const armR1 = ctrl.bones.get("upperarm_r")!.rotation.x;

      // Left/right thighs oppose each other; arms oppose same-side legs.
      expect(thighL1).toBeGreaterThan(0.15);
      expect(thighR1).toBeLessThan(-0.15);
      expect(armL1).toBeLessThan(-0.1);
      expect(armR1).toBeGreaterThan(0.1);
      expect(thighL1 * thighR1).toBeLessThan(0);
      expect(armL1 * armR1).toBeLessThan(0);
      expect(thighL1 * armL1).toBeLessThan(0);

      // Half a stride later (phase = 0.75, sin = -1) all signs invert cleanly.
      const halfStrideDist = (strideLen * 0.5) / 10;
      for (let i = 0; i < 10; i++) {
        ctrl.updateLocomotion({ distanceDelta: halfStrideDist, strideLengthMeters: strideLen, speed: 5.0 }, 1 / 60);
      }
      expect(ctrl.bones.get("thigh_l")!.rotation.x).toBeLessThan(-0.15);
      expect(ctrl.bones.get("thigh_r")!.rotation.x).toBeGreaterThan(0.15);
      expect(ctrl.bones.get("upperarm_l")!.rotation.x).toBeGreaterThan(0.1);
      expect(ctrl.bones.get("upperarm_r")!.rotation.x).toBeLessThan(-0.1);

      // Foot target IK stays accurate during locomotion.
      const ikTel = ctrl.updateLocomotion(
        {
          distanceDelta: 0.05,
          strideLengthMeters: strideLen,
          leftFootTargetLocal: new THREE.Vector3(-0.14, 0.04, -0.1),
          rightFootTargetLocal: new THREE.Vector3(0.14, 0.04, 0.1),
        },
        1 / 60,
      );
      expect(ikTel.footSlipMeters).not.toBeNull();
      expect(ikTel.footSlipMeters!).toBeLessThan(0.05);
    });
  });

  describe("triggerHitStop and triggerHitFlinch", () => {
    it("freezes stride/base pose during hit-stop, allows additive flinch shake, and resumes cleanly", () => {
      const rig = createStylizedArticulatedRig();
      const ctrl = createHumanoidPoseController(rig);

      // Advance into an active stride pose.
      for (let i = 0; i < 6; i++) {
        ctrl.updateLocomotion({ distanceDelta: 0.08, strideLengthMeters: 1.6, speed: 4.8 }, 1 / 60);
      }
      const phaseBefore = ctrl.getTelemetry().stridePhase!;
      const thighBefore = ctrl.bones.get("thigh_l")!.rotation.x;
      const spineBefore = ctrl.bones.get("spine")!.rotation.clone();

      // Trigger 60ms hit-stop (without flinch first -> complete freeze).
      ctrl.triggerHitStop(0.06);
      expect(ctrl.isHitStopped()).toBe(true);
      const frozen1 = ctrl.updateLocomotion({ distanceDelta: 0.3, strideLengthMeters: 1.6, speed: 5 }, 0.02);
      expect(ctrl.isHitStopped()).toBe(true);
      expect(frozen1.hitStopped).toBe(true);
      expect(frozen1.stridePhase).toBeCloseTo(phaseBefore, 6);
      expect(ctrl.bones.get("thigh_l")!.rotation.x).toBeCloseTo(thighBefore, 6);
      expect(frozen1.animatedBoneDelta).toBe(0);

      // Now trigger directional hit flinch WHILE still hit-stopped: stride stays frozen, upper body recoils!
      ctrl.triggerHitFlinch([0, 0, 1], 1.2, 0.24);
      const frozenWithFlinch = ctrl.updateLocomotion({ distanceDelta: 0.3, strideLengthMeters: 1.6, speed: 5 }, 0.02);
      expect(ctrl.isHitStopped()).toBe(true);
      expect(frozenWithFlinch.stridePhase).toBeCloseTo(phaseBefore, 6);
      expect(ctrl.bones.get("thigh_l")!.rotation.x).toBeCloseTo(thighBefore, 6);
      expect(ctrl.bones.get("spine")!.rotation.x).toBeGreaterThan(spineBefore.x + 0.1);
      expect(ctrl.bones.get("head")!.rotation.x).toBeGreaterThan(0.1);

      // Consume final 20ms of hit-stop.
      ctrl.updateLocomotion({ distanceDelta: 0.3, strideLengthMeters: 1.6, speed: 5 }, 0.02);
      expect(ctrl.isHitStopped()).toBe(false);

      // Next frame resumes stride progression cleanly.
      const resumed = ctrl.updateLocomotion({ distanceDelta: 0.16, strideLengthMeters: 1.6, speed: 5 }, 0.02);
      expect(resumed.hitStopped).toBe(false);
      expect(resumed.stridePhase).toBeCloseTo(phaseBefore + 0.1, 6);
    });

    it("produces opposite directional recoil for opposite hit vectors and springs back to neutral", () => {
      const runFlinch = (dir: readonly [number, number, number]) => {
        const ctrl = createHumanoidPoseController(createStylizedArticulatedRig());
        ctrl.triggerHitFlinch(dir, 1.0, 0.2);
        ctrl.updateLocomotion({ distanceDelta: 0 }, 0.016);
        const peakSpineZ = ctrl.bones.get("spine")!.rotation.z;
        const peakHeadZ = ctrl.bones.get("head")!.rotation.z;
        const peakArmL = ctrl.bones.get("upperarm_l")!.rotation.z;
        // Advance past durationSec -> must settle cleanly back to 0.
        for (let i = 0; i < 20; i++) {
          ctrl.updateLocomotion({ distanceDelta: 0 }, 0.016);
        }
        return {
          peakSpineZ,
          peakHeadZ,
          peakArmL,
          settledSpineZ: ctrl.bones.get("spine")!.rotation.z,
          settledHeadZ: ctrl.bones.get("head")!.rotation.z,
          flinchAfter: ctrl.getTelemetry().flinchIntensity,
        };
      };

      const hitRight = runFlinch([1, 0, 0]);
      const hitLeft = runFlinch([-1, 0, 0]);
      expect(hitRight.peakSpineZ * hitLeft.peakSpineZ).toBeLessThan(0);
      expect(hitRight.peakHeadZ * hitLeft.peakHeadZ).toBeLessThan(0);
      expect(Math.abs(hitRight.peakSpineZ)).toBeGreaterThan(0.08);
      expect(hitRight.peakArmL).not.toBe(0);
      expect(hitRight.settledSpineZ).toBeCloseTo(0, 5);
      expect(hitRight.settledHeadZ).toBeCloseTo(0, 5);
      expect(hitRight.flinchAfter).toBe(0);
    });
  });

  describe("attachRigidEquipment & createWeaponTrailRibbon", () => {
    it("rigidly mounts weapons and shields to bones/sockets with clean reset and rejects missing slots", () => {
      const rig = createStylizedArticulatedRig();
      const ctrl = createHumanoidPoseController(rig);

      const sword = new THREE.Group();
      sword.name = "HeroSword";
      const shield = new THREE.Group();
      shield.name = "HeroShield";
      const pack = new THREE.Group();
      pack.name = "HeroBackpack";

      expect(ctrl.attachRigidEquipment("hand_item_r", sword, { position: [0, -0.1, 0], rotation: [0.2, 0, 0] })).toBe(true);
      expect(ctrl.attachRigidEquipment("lowerarm_l", shield, { position: [-0.05, 0, 0.06] })).toBe(true);
      expect(ctrl.attachRigidEquipment("backpack_socket", pack)).toBe(true);

      expect(sword.parent).toBe(ctrl.bones.get("hand_item_r"));
      expect(shield.parent).toBe(ctrl.bones.get("lowerarm_l"));
      expect(pack.parent).toBe(ctrl.backpackMount);

      const restSwordWorld = sword.getWorldPosition(new THREE.Vector3());
      // Swing arm: sword world position moves rigidly with right arm bone without bending.
      ctrl.updateLocomotion({ distanceDelta: 0.4, speed: 5, swingProgress: 0.5 }, 1 / 60);
      ctrl.root.updateWorldMatrix(true, true);
      const swungSwordWorld = sword.getWorldPosition(new THREE.Vector3());
      expect(swungSwordWorld.distanceTo(restSwordWorld)).toBeGreaterThan(0.05);

      // Perturb local transform and call reset -> returns cleanly to registered offset and rest world position.
      sword.position.set(9, 9, 9);
      ctrl.reset();
      expect(sword.position.toArray()).toEqual([0, -0.1, 0]);
      expect(sword.rotation.x).toBeCloseTo(0.2, 6);
      expect(sword.getWorldPosition(new THREE.Vector3()).distanceTo(restSwordWorld)).toBeLessThan(1e-5);

      // Empty actor without arm bones rejects arm/hand slots cleanly.
      const emptyCtrl = createHumanoidPoseController(new THREE.Group());
      expect(emptyCtrl.attachRigidEquipment("hand_item_r", new THREE.Group())).toBe(false);
      expect(emptyCtrl.attachRigidEquipment("lowerarm_l", new THREE.Group())).toBe(false);
    });

    it("generates pooled BufferGeometry ribbon vertices during active swings, separates swings, and clears/disposes cleanly", () => {
      const scene = new THREE.Scene();
      const ribbon = createWeaponTrailRibbon(scene, { maxSamples: 16, lifetimeSec: 0.15, color: 0xffd166 });
      expect(scene.children).toContain(ribbon.mesh);
      expect(ribbon.mesh.geometry.type).toBe("BufferGeometry");
      expect(ribbon.getSampleCount()).toBe(0);
      expect(ribbon.getVertexCount()).toBe(0);

      // Inactive updates emit nothing.
      expect(ribbon.update([0, 1, 0], [0, 2, 0], false, 1 / 60)).toBe(0);
      expect(ribbon.getSampleCount()).toBe(0);

      // Active slash arc over 6 frames generates 5 connected ribbon quads (12 vertices, 30 indices).
      let segments = 0;
      for (let i = 0; i < 6; i++) {
        const a = (i / 5) * Math.PI * 0.7;
        const base = new THREE.Vector3(Math.cos(a) * 0.4, 1.1, Math.sin(a) * 0.4);
        const tip = new THREE.Vector3(Math.cos(a) * 1.4, 1.3, Math.sin(a) * 1.4);
        segments = ribbon.update(base, tip, true, 1 / 60);
      }
      expect(segments).toBe(5);
      expect(ribbon.getSampleCount()).toBe(6);
      expect(ribbon.getVertexCount()).toBe(12);
      expect(ribbon.mesh.geometry.drawRange.count).toBe(30);
      expect(ribbon.mesh.visible).toBe(true);

      // Break swing, start second swing -> breakBefore prevents bridging quad between swings.
      ribbon.update([0, 1, 0], [0, 2, 0], false, 1 / 60);
      const afterFirstNew = ribbon.update([2, 1, 0], [2, 2, 0], true, 1 / 60);
      expect(afterFirstNew).toBe(5); // still 5 quads, no bridge across gap
      const afterSecondNew = ribbon.update([2.3, 1, 0.2], [2.6, 2, 0.4], true, 1 / 60);
      expect(afterSecondNew).toBe(6);

      // Clear collapses immediately.
      ribbon.clear();
      expect(ribbon.getSampleCount()).toBe(0);
      expect(ribbon.getVertexCount()).toBe(0);
      expect(ribbon.mesh.geometry.drawRange.count).toBe(0);
      expect(ribbon.mesh.visible).toBe(false);

      // Samples expire naturally after lifetimeSec.
      ribbon.update([0, 1, 0], [0, 2, 0], true, 1 / 60);
      ribbon.update([0.2, 1, 0], [0.4, 2, 0], true, 1 / 60);
      expect(ribbon.getSampleCount()).toBe(2);
      ribbon.update([0.2, 1, 0], [0.4, 2, 0], false, 0.2);
      expect(ribbon.getSampleCount()).toBe(0);
      expect(ribbon.mesh.visible).toBe(false);

      // Dispose removes from scene cleanly and is idempotent.
      ribbon.dispose();
      ribbon.dispose();
      expect(scene.children).not.toContain(ribbon.mesh);
      expect(ribbon.update([0, 1, 0], [0, 2, 0], true, 1 / 60)).toBe(0);
    });
  });

  it("preserves backwards compatibility with legacy RiderPoseInput update() and enforceFootLock()", () => {
    const rig = createStylizedArticulatedRig();
    const ctrl = createHumanoidPoseController(rig);
    const tel = ctrl.update(
      {
        speed: 18,
        carveAngle: 0.4,
        grounded: true,
        airTime: 0,
        boosting: true,
        landingCompression: 0.2,
        time: 1.2,
      },
      1 / 60,
    );
    expect(tel.activeBoneCount).toBeGreaterThanOrEqual(12);
    expect(tel.animatedBoneDelta).toBeGreaterThan(0);
    expect(tel.footSlipMeters).not.toBeNull();
    expect(tel.footSlipMeters!).toBeLessThan(0.1);
  });
});
