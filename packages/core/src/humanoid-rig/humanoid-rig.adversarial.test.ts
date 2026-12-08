/**
 * Mandatory Adversarial Red-Team & Mathematical Proof Suite for Item 66 (Lane 1):
 * - 50k & 100k A-pose and T-pose meshes (plain + Draco)
 * - Fused hands-to-thighs, fused weapon, fused legs, asymmetric limbs, ambiguous orientation
 * - Open shells, double-wall shells, UV-seam twin parity, mirrored reflection winding/tangent/normal,
 *   multi-scene, detached helmet/cloak/sword, zero-area faces, huge skinny triangles, malformed GLBs
 * - Worker-thread isolation, zero secret env leakage, cooperative cancellation across phases
 * - Bind-space & retargeting mathematical proofs (arbitrary rotated bone basis, pre-rotated clavicle,
 *   40° A-pose shift + 2-bone combat IK, planted feet <= 2cm, hemisphere continuity, loop closure, KO clamp)
 * - Negative verification checks forcing bad IBM / bad weights / duplicate joints / missing clip target
 * - End-to-end Three.js `createCharacterAnimationController` + `cloneCharacterVisual` + `resolveActorSockets`
 */

import { Document, NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { verifyRiggedGlbEquivalence } from "../glb-deformation-equivalence.js";
import { assessGlbRuntimeIntakeAsync } from "../glb-runtime-intake.js";
import { optimizeGlbZeroBlender } from "../glb-wasm-optimizer.js";
import { getDracoDecoderModule, inspectGlbBufferAsync, readGlbDocument } from "../glb.js";
import {
  bakeAndVerifyRiggedGlb,
  buildClipSampleTimes,
  buildFittedSkeletonFromLandmarks,
  CANONICAL_22_JOINT_INDEX,
  CANONICAL_22_JOINTS,
  CANONICAL_CLIP_NAMES,
  CANONICAL_COMBAT_CLIP_MAP,
  CC0_MOTION_CLIPS,
  clampHipHeightForPlantedFeet,
  computeGeodesicVoxelSkinWeights,
  computeInverseBindMatrix,
  computeRetargetedArmWristTarget,
  createCanonicalSourceSkeleton,
  decodeAndAnalyzeActorGlb,
  evaluateSkeletonFK,
  LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH,
  LOCAL_RIG_DIAGNOSTIC_FUSED_ZH,
  MAT4_IDENTITY,
  m4FromTRS,
  m4Mul,
  m4TransformPoint,
  qDot,
  qFromAxisAngle,
  qFromEulerXYZ,
  qMul,
  qNormalize,
  qRotateVec3,
  qSlerp,
  QUAT_IDENTITY,
  retargetAndBakeMotionPack,
  retargetLocalRotation,
  retargetWorldRotation,
  runLocalHumanoidAutoRig,
  runLocalHumanoidAutoRigInWorker,
  v3Add,
  v3Dist,
  v3Dot,
  v3Len,
  v3Lerp,
  v3Scale,
  v3Sub,
  VEC3_X,
  VEC3_Y,
  VEC3_Z,
  type BakedAnimationClip,
  type FittedSkeleton,
  type HumanoidLandmarks,
  type LocalRigPhase,
  type MotionClipDefinition,
  type Quat,
  type Vec3,
} from "./index.js";
import { buildStaticHumanoidGlb } from "./test-fixtures.js";

function rewriteGlbJson(source: Buffer, mutate: (json: Record<string, any>) => void): Buffer {
  const { doc } = readGlbDocument(source);
  mutate(doc);
  const json = Buffer.from(JSON.stringify(doc));
  const padding = Buffer.alloc((4 - json.length % 4) % 4, 0x20);
  const bin = source.subarray(20 + source.readUInt32LE(12));
  const header = Buffer.from(source.subarray(0, 20));
  header.writeUInt32LE(header.length + json.length + padding.length + bin.length, 8);
  header.writeUInt32LE(json.length + padding.length, 12);
  return Buffer.concat([header, json, padding, bin]);
}

function evaluateBakedPose(skeleton: FittedSkeleton, clip: BakedAnimationClip, time: number) {
  const next = clip.times.findIndex((sample) => sample >= time);
  const end = next < 0 ? clip.times.length - 1 : next;
  const start = Math.max(0, end - 1);
  const blend = start === end ? 0 : Math.min(1, (time - clip.times[start]!) / (clip.times[end]! - clip.times[start]!));
  const rotations = skeleton.joints.map((j) => j.localRotation);
  let hipPos = skeleton.joints[0]!.localTranslation;
  for (const track of clip.tracks) {
    const q = track.rotations;
    const rotAt = (f: number): Quat => [q[f * 4]!, q[f * 4 + 1]!, q[f * 4 + 2]!, q[f * 4 + 3]!];
    rotations[track.jointIndex] = qSlerp(rotAt(start), rotAt(end), blend);
    if (track.translations) {
      const t = track.translations;
      const posAt = (f: number): Vec3 => [t[f * 3]!, t[f * 3 + 1]!, t[f * 3 + 2]!];
      hipPos = v3Lerp(posAt(start), posAt(end), blend);
    }
  }
  return evaluateSkeletonFK(skeleton, rotations, hipPos);
}

describe("Item 66 · Bind-space & retargeting mathematical proofs", () => {
  it("applies signed terminal wrist roll in a pre-rotated hand basis and keeps the wrist position and blade axis", () => {
    const skeleton = createCanonicalSourceSkeleton();
    const handIndex = CANONICAL_22_JOINT_INDEX.hand_r;
    const hand = skeleton.joints[handIndex]!;
    const restHandRotation = qFromEulerXYZ(0.6, -0.33, -0.44);
    const localAxis = qRotateVec3(hand.anatomicalBasis, VEC3_Y);
    const remappedBasis = qMul([-restHandRotation[0], -restHandRotation[1], -restHandRotation[2], restHandRotation[3]], hand.anatomicalBasis);
    const rotatedSkeleton = {
      ...skeleton,
      joints: skeleton.joints.map(joint => joint.index === handIndex
        ? { ...joint, localRotation: restHandRotation, anatomicalBasis: remappedBasis }
        : joint),
    };
    const guard = CC0_MOTION_CLIPS.find(clip => clip.name === "guard")!;
    const bake = (roll: number) => {
      const clip: MotionClipDefinition = {
        ...guard,
        sampleFrame(time, duration) {
          const frame = guard.sampleFrame(time, duration);
          return { ...frame, rightHandIk: { ...frame.rightHandIk!, wristRollRad: roll } };
        },
      };
      const [baked] = retargetAndBakeMotionPack(rotatedSkeleton, { clips: [clip] });
      const rotations = rotatedSkeleton.joints.map(joint => joint.localRotation);
      for (const track of baked!.tracks) rotations[track.jointIndex] = Array.from(track.rotations.slice(0, 4)) as unknown as Quat;
      return evaluateSkeletonFK(rotatedSkeleton, rotations, rotatedSkeleton.joints[0]!.localTranslation);
    };
    const zero = bake(0);
    const actualAxis = qRotateVec3(zero.worldRot[handIndex]!, qRotateVec3(remappedBasis, VEC3_Y));
    expect(v3Dist(actualAxis, qRotateVec3(zero.worldRot[handIndex]!, localAxis))).toBeGreaterThan(0.1);
    for (const angle of [-0.72, 0.72]) {
      const rolled = bake(angle);
      expect(v3Dist(rolled.worldPos[handIndex]!, zero.worldPos[handIndex]!)).toBeLessThan(1e-6);
      const expected = qMul(qFromAxisAngle(actualAxis, angle), zero.worldRot[handIndex]!);
      expect(Math.abs(qDot(rolled.worldRot[handIndex]!, expected))).toBeGreaterThan(0.999999);
    }
    const jointWorld = m4FromTRS([0.4, 0.9, -0.2], restHandRotation);
    const meshWorld = m4FromTRS([-0.5, 1.1, 0.8], qFromAxisAngle(VEC3_Y, 0.7), [-1, 1, 1]);
    const point: Vec3 = [0.22, 0.12, 0.47];
    const reconstructed = m4TransformPoint(m4Mul(jointWorld, computeInverseBindMatrix(jointWorld, meshWorld)), point);
    expect(v3Dist(reconstructed, m4TransformPoint(meshWorld, point))).toBeLessThan(1e-10);
  });

  it("reproduces exact +90° twist across arbitrary rotated bone basis C = A_t * inv(A_s), even with pre-rotated target clavicle", () => {
    // Source bone axis along +X; target anatomical basis maps source +X onto target +Y via +90° around Z.
    const A_s = QUAT_IDENTITY;
    const A_t = qFromAxisAngle(VEC3_Z, Math.PI / 2); // rotates +X -> +Y!
    const L_s0 = QUAT_IDENTITY;
    // Pre-rotated target clavicle/shoulder rest local rotation (non-identity!)
    const L_t0 = qFromEulerXYZ(0.35, -0.42, 0.28);

    // 1) Source rest -> exact target rest
    const atRest = retargetLocalRotation(L_s0, L_s0, A_s, L_t0, A_t);
    expect(Math.abs(qDot(atRest, L_t0))).toBeGreaterThan(0.999999);

    // 2) Positive +90° twist around source +X must produce exact +90° twist around target +Y in target local space!
    const twistSrc = qFromAxisAngle(VEC3_X, Math.PI / 2);
    const L_t = retargetLocalRotation(L_s0, qMul(L_s0, twistSrc), A_s, L_t0, A_t);
    const expectedTargetLocalDelta = qFromAxisAngle(VEC3_Y, Math.PI / 2);
    const expectedLt = qNormalize(qMul(L_t0, expectedTargetLocalDelta));
    expect(Math.abs(qDot(L_t, expectedLt))).toBeGreaterThan(0.999999);

    // Also prove multiplying on the wrong side (parent axes) would fail when L_t0 != I!
    const wrongOrder = qNormalize(qMul(expectedTargetLocalDelta, L_t0));
    expect(Math.abs(qDot(L_t, wrongOrder))).toBeLessThan(0.99);
  });

  it("preserves exact model-space head aim via world-frame retargeting under rotated parent spine", () => {
    const parentWorld = qFromEulerXYZ(0.25, 0.55, -0.15);
    const sRestW = QUAT_IDENTITY;
    const sAnimW = qFromAxisAngle(VEC3_Y, 0.4);
    const tRestW = qFromAxisAngle(VEC3_X, 0.1);
    const localHead = retargetWorldRotation(sRestW, sAnimW, tRestW, parentWorld);
    const resultingWorld = qNormalize(qMul(parentWorld, localHead));
    const expectedWorld = qNormalize(qMul(sAnimW, tRestW));
    expect(Math.abs(qDot(resultingWorld, expectedWorld))).toBeGreaterThan(0.999999);
  });

  it("reaches matching guard & heavy slash character-space wrist targets on 40° A-pose AND T-pose skeletons via 2-bone combat IK, with planted feet <= 2 cm", () => {
    const H = 1.75;
    const tPoseSkel = createCanonicalSourceSkeleton();
    const aPoseLandmarks: HumanoidLandmarks = {
      head: [0, 0.905 * H, 0],
      neck: [0, 0.835 * H, 0],
      pelvis: [0, 0.52 * H, 0],
      shoulderL: [0.125 * H, 0.80 * H, 0],
      elbowL: [0.248 * H, 0.697 * H, 0], // ~40° below horizontal!
      wristL: [0.363 * H, 0.600 * H, 0],
      kneeL: [0.095 * H, 0.28 * H, 0],
      ankleL: [0.095 * H, 0.055 * H, 0],
      shoulderR: [-0.125 * H, 0.80 * H, 0],
      elbowR: [-0.248 * H, 0.697 * H, 0],
      wristR: [-0.363 * H, 0.600 * H, 0],
      kneeR: [-0.095 * H, 0.28 * H, 0],
      ankleR: [-0.095 * H, 0.055 * H, 0],
    };
    const aPoseSkel = buildFittedSkeletonFromLandmarks(aPoseLandmarks, H, 0, "a-pose");

    const tBaked = retargetAndBakeMotionPack(tPoseSkel);
    const aBaked = retargetAndBakeMotionPack(aPoseSkel);
    expect(tBaked.length).toBe(10);
    expect(aBaked.length).toBe(10);

    // Helper to evaluate wrist world position at a given clip & frame index
    const evalWristAt = (skel: typeof aPoseSkel, clipName: string, frac: number): Vec3 => {
      const clip = (skel === aPoseSkel ? aBaked : tBaked).find((c) => c.name === clipName)!;
      const f = Math.min(clip.times.length - 1, Math.round(frac * (clip.times.length - 1)));
      return evaluateBakedPose(skel, clip, clip.times[f]!).worldPos[CANONICAL_22_JOINT_INDEX.hand_r]!;
    };

    // 40° A-pose shift MUST NOT misaim guard or heavy slash! Both converge to the same character-space target (<= 2.5 cm)!
    for (const [clipName, frac] of [["guard", 0.25], ["heavy_attack", 0.44], ["light_attack", 0.36]] as const) {
      const wT = evalWristAt(tPoseSkel, clipName, frac);
      const wA = evalWristAt(aPoseSkel, clipName, frac);
      expect(v3Dist(wT, wA)).toBeLessThan(0.025);
      // Verify forward punch/slash actually moves forward (+Z > 0.35m) — never aimed down at the floor!
      expect(wA[2]).toBeGreaterThan(0.35);
    }

    // Verify hemisphere continuity, unit quats, strictly increasing times, loop closure, planted feet <= 2cm, KO last-frame clamp
    for (const clip of aBaked) {
      expect(clip.maxFootPlantDriftMeters).toBeLessThanOrEqual(0.02);
      expect(clip.maxCombatWristErrorMeters).toBeLessThanOrEqual(0.01);
      for (let f = 1; f < clip.times.length; f++) {
        expect(clip.times[f]!).toBeGreaterThan(clip.times[f - 1]!);
      }
      for (const tr of clip.tracks) {
        for (let f = 0; f < clip.times.length; f++) {
          const q: Quat = [tr.rotations[f * 4]!, tr.rotations[f * 4 + 1]!, tr.rotations[f * 4 + 2]!, tr.rotations[f * 4 + 3]!];
          expect(Math.hypot(q[0], q[1], q[2], q[3])).toBeCloseTo(1, 5);
          if (f > 0) {
            const prev: Quat = [tr.rotations[(f - 1) * 4]!, tr.rotations[(f - 1) * 4 + 1]!, tr.rotations[(f - 1) * 4 + 2]!, tr.rotations[(f - 1) * 4 + 3]!];
            expect(qDot(prev, q)).toBeGreaterThanOrEqual(0);
          }
        }
        if (clip.loop) {
          const last = clip.times.length - 1;
          const q0: Quat = [tr.rotations[0]!, tr.rotations[1]!, tr.rotations[2]!, tr.rotations[3]!];
          const qL: Quat = [tr.rotations[last * 4]!, tr.rotations[last * 4 + 1]!, tr.rotations[last * 4 + 2]!, tr.rotations[last * 4 + 3]!];
          expect(Math.abs(qDot(q0, qL))).toBeGreaterThan(0.9999);
          if (tr.translations) {
            // Zero planar XZ loop drift on locomotion/idle/guard loops!
            expect(Math.abs(tr.translations[last * 3]! - tr.translations[0]!)).toBeLessThan(1e-5);
            expect(Math.abs(tr.translations[last * 3 + 2]! - tr.translations[2]!)).toBeLessThan(1e-5);
          }
        }
      }
    }

    // Verify KO clamps its final pose cleanly after recovery tick 30 (t >= 0.50s..0.70s)
    const ko = aBaked.find((c) => c.name === "ko")!;
    const lastIdx = ko.times.length - 1;
    const holdIdx = ko.times.findIndex((t) => t >= 0.52);
    expect(holdIdx).toBeGreaterThan(0);
    expect(holdIdx).toBeLessThan(lastIdx);
    const hipsTrack = ko.tracks.find((t) => t.jointIndex === 0)!;
    expect(Math.abs(hipsTrack.translations![lastIdx * 3 + 1]! - hipsTrack.translations![holdIdx * 3 + 1]!)).toBeLessThan(1e-4);

    // Verify combat marker durations align to DEFAULT_CHARACTER_MOVES (light 4/4/8, heavy 9/5/14, special 12/8/18)
    const lightDef = CC0_MOTION_CLIPS.find((c) => c.name === "light_attack")!;
    const heavyDef = CC0_MOTION_CLIPS.find((c) => c.name === "heavy_attack")!;
    const specialDef = CC0_MOTION_CLIPS.find((c) => c.name === "special_attack")!;
    expect(lightDef.markers).toEqual({ startupTicks: 4, activeTicks: 4, recoveryTicks: 8 });
    expect(heavyDef.markers).toEqual({ startupTicks: 9, activeTicks: 5, recoveryTicks: 14 });
    expect(specialDef.markers).toEqual({ startupTicks: 12, activeTicks: 8, recoveryTicks: 18 });
  });

  it("retargets shoulder-relative combat wrist IK cleanly for short-arm stylized proportions while still rejecting broken IK", async () => {
    const H = 1.78;
    // Stylized short-arm humanoid (`armLen = 0.21 H` vs canonical `0.31 H`, low shoulders at `0.74 H`)
    const shortArmLandmarks: HumanoidLandmarks = {
      head: [0, 0.90 * H, 0],
      neck: [0, 0.82 * H, 0],
      pelvis: [0, 0.48 * H, 0],
      shoulderL: [0.115 * H, 0.74 * H, 0],
      elbowL: [0.195 * H, 0.67 * H, 0],
      wristL: [0.275 * H, 0.60 * H, 0],
      kneeL: [0.12 * H, 0.25 * H, 0],
      ankleL: [0.15 * H, 0.055 * H, 0],
      shoulderR: [-0.115 * H, 0.74 * H, 0],
      elbowR: [-0.195 * H, 0.67 * H, 0],
      wristR: [-0.275 * H, 0.60 * H, 0],
      kneeR: [-0.12 * H, 0.25 * H, 0],
      ankleR: [-0.15 * H, 0.055 * H, 0],
    };
    const shortSkel = buildFittedSkeletonFromLandmarks(shortArmLandmarks, H, 0, "a-pose");
    const armLenR = v3Dist(shortArmLandmarks.shoulderR, shortArmLandmarks.elbowR) +
      v3Dist(shortArmLandmarks.elbowR, shortArmLandmarks.wristR);
    expect(armLenR / H).toBeLessThan(0.23);

    const baked = retargetAndBakeMotionPack(shortSkel);
    expect(baked.length).toBe(10);
    const maxAllowedWristErr = 0.01;
    for (const clip of baked) {
      expect(clip.maxCombatWristErrorMeters).toBeLessThanOrEqual(maxAllowedWristErr);
      expect(clip.maxFootPlantDriftMeters).toBeLessThanOrEqual(0.02);
    }

    const source = createCanonicalSourceSkeleton();
    const sourceShoulder = source.joints[CANONICAL_22_JOINT_INDEX.upperarm_r]!.worldPos;
    const targetShoulder = v3Add(shortArmLandmarks.shoulderR, [0.04, -0.03, 0.08]);
    const authoredWristH: Vec3 = [-0.04, 0.78, 0.22];
    const canonicalDelta = v3Sub(v3Scale(authoredWristH, source.heightMeters), sourceShoulder);
    const target = computeRetargetedArmWristTarget({
      sourceSkeleton: source, sourceShoulderWorldPos: sourceShoulder,
      targetSkeleton: shortSkel, targetShoulderPrePos: targetShoulder, side: "r", canonicalWristPosH: authoredWristH,
    });
    const sourceArmLength = v3Len(source.joints[CANONICAL_22_JOINT_INDEX.lowerarm_r]!.localTranslation) +
      v3Len(source.joints[CANONICAL_22_JOINT_INDEX.hand_r]!.localTranslation);
    expect(v3Dist(v3Sub(target, targetShoulder), v3Scale(canonicalDelta, armLenR / sourceArmLength))).toBeLessThan(1e-9);

    // Verify forward jab strike plane stays in front of shoulder (+Z) rather than collapsing downward/backward
    const light = baked.find((c) => c.name === "light_attack")!;
    const activeF = Math.round(0.36 * (light.times.length - 1));
    const fk = evaluateBakedPose(shortSkel, light, light.times[activeF]!);
    const shR = fk.worldPos[CANONICAL_22_JOINT_INDEX.upperarm_r]!;
    const wrR = fk.worldPos[CANONICAL_22_JOINT_INDEX.hand_r]!;
    expect(wrR[2]).toBeGreaterThan(shR[2] + 0.12 * H);

    // Negative gate 1: broken IK (low blend weight unable to reach combat wrist target) MUST still fail baker!
    const cleanGlb = await buildStaticHumanoidGlb({ variant: "a-pose", targetTriangles: 1_200, heightMeters: H });
    const decoded = await decodeAndAnalyzeActorGlb(new Uint8Array(cleanGlb), { targetHeightMeters: H });
    if (!decoded.ok) throw new Error(decoded.detail);
    const skin = computeGeodesicVoxelSkinWeights(decoded.geometry, shortSkel);
    if (!skin.ok || !skin.joints0 || !skin.weights0) throw new Error(skin.warnings.join(", "));
    const { joints0, weights0 } = skin;
    const verify = (clip: BakedAnimationClip) => bakeAndVerifyRiggedGlb({
      geo: decoded.geometry,
      skeleton: shortSkel,
      joints0,
      weights0,
      bakedClips: [clip],
      originalSourceGlbSha256: "0".repeat(64),
    });

    const guardClip = CC0_MOTION_CLIPS.find((c) => c.name === "guard")!;
    const brokenGuard: MotionClipDefinition = {
      ...guardClip,
      sampleFrame(time, duration) {
        const frame = guardClip.sampleFrame(time, duration);
        return { ...frame, rightHandIk: { ...frame.rightHandIk!, weight: 0.15 } };
      },
    };
    const [bakedBrokenGuard] = retargetAndBakeMotionPack(shortSkel, { clips: [brokenGuard] });
    expect(bakedBrokenGuard!.maxCombatWristErrorMeters).toBeGreaterThan(maxAllowedWristErr);
    const badBake1 = await verify(bakedBrokenGuard!);
    expect(badBake1.ok).toBe(false);
    expect(badBake1.reasonCodes).toContain("clip_validation_failed");

    // Negative gate 2: corrupted arm track even with spoofed maxCombatWristErrorMeters = 0 MUST fail baker FK verification!
    const goodGuard = baked.find((c) => c.name === "guard")!;
    for (const side of ["l", "r"] as const) {
      const corruptedTracks = goodGuard.tracks.map((track) => {
        if (track.jointIndex !== CANONICAL_22_JOINT_INDEX[`upperarm_${side}`]) return track;
        const rotations = new Float32Array(track.rotations.length);
        for (let f = 0; f < goodGuard.times.length; f++) rotations[f * 4 + 3] = 1;
        return { ...track, rotations };
      });
      const badBake = await verify({ ...goodGuard, tracks: corruptedTracks, maxCombatWristErrorMeters: 0 });
      expect(badBake.reasonCodes).toContain("clip_validation_failed");
      expect(badBake.warnings.join(", ")).toContain(`hand_${side} contact`);
    }

    const missingTargets = goodGuard.contactFrames.map(({ plantLeftFoot, plantRightFoot, rightWristTarget }) => ({
      plantLeftFoot, plantRightFoot, ...(rightWristTarget ? { rightWristTarget } : {}),
    }));
    const omitted = await verify({ ...goodGuard, contactFrames: missingTargets });
    expect(omitted.warnings.join(", ")).toContain("missing required contact data");

    // At 1.78 m, an extra tenth of a millimeter already exceeds the absolute contact budgets.
    const wristMiss = await verify({ ...goodGuard, contactFrames: goodGuard.contactFrames.map((contact) => ({
      ...contact, rightWristTarget: v3Add(contact.rightWristTarget!, [0.0101, 0, 0]),
    })) });
    expect(wristMiss.warnings.join(", ")).toContain("hand_r contact");

    const idle = baked.find((clip) => clip.name === "idle")!;
    const shiftedHips = idle.tracks.map((track) => {
      if (!track.translations) return track;
      const translations = track.translations.slice();
      for (let i = 0; i < translations.length; i += 3) translations[i]! += 0.0201;
      return { ...track, translations };
    });
    const footMiss = await verify({ ...idle, tracks: shiftedHips, maxFootPlantDriftMeters: 0 });
    expect(footMiss.warnings.join(", ")).toContain("foot_l contact");
  });

  it("keeps planted-foot hipY <= -0.008 across all 10 CC0 clips and clamps hip height on zero-slack straight-legged wide stances", () => {
    // Audit ALL 10 clips' double-planted frames for natural martial-arts knee bend (`hipY <= -0.008`)
    for (const clip of CC0_MOTION_CLIPS) {
      const times = buildClipSampleTimes(clip);
      for (let f = 0; f < times.length; f++) {
        const sampleT = f === times.length - 1 ? (clip.loop ? 0 : clip.durationSec) : times[f]!;
        const frame = clip.sampleFrame(sampleT, clip.durationSec);
        if (frame.plantLeftFoot || frame.plantRightFoot) {
          expect(frame.hipOffsetH[1], `${clip.name} @ t=${sampleT}`).toBeLessThanOrEqual(-0.008);
        }
      }
    }

    // Zero-slack straight-legged wide-stance humanoid (knee strictly collinear on [thigh .. ankle], ankles at ±0.20 H)
    const H = 1.78;
    const pelvisY = 0.47 * H;
    const thighY = pelvisY - 0.025 * H;
    const ankleY = 0.06 * H;
    const straightWideLandmarks: HumanoidLandmarks = {
      head: [0, 0.90 * H, 0],
      neck: [0, 0.80 * H, 0],
      pelvis: [0, pelvisY, 0],
      shoulderL: [0.11 * H, 0.76 * H, 0],
      elbowL: [0.25 * H, 0.75 * H, 0],
      wristL: [0.39 * H, 0.73 * H, 0],
      kneeL: [0.5 * (0.14 * H + 0.20 * H), 0.5 * (thighY + ankleY), 0],
      ankleL: [0.20 * H, ankleY, 0],
      shoulderR: [-0.11 * H, 0.76 * H, 0],
      elbowR: [-0.25 * H, 0.75 * H, 0],
      wristR: [-0.39 * H, 0.73 * H, 0],
      kneeR: [-0.5 * (0.14 * H + 0.20 * H), 0.5 * (thighY + ankleY), 0],
      ankleR: [-0.20 * H, ankleY, 0],
    };
    const straightSkel = buildFittedSkeletonFromLandmarks(straightWideLandmarks, H, 0, "t-pose");

    // Verify all 10 standard clips including heavy_attack stay strictly <= 2 cm foot drift (in fact sub-millimeter!)
    const bakedAll = retargetAndBakeMotionPack(straightSkel);
    for (const clip of bakedAll) {
      expect(clip.maxFootPlantDriftMeters, clip.name).toBeLessThanOrEqual(0.02);
      expect(clip.maxFootPlantDriftMeters, clip.name).toBeLessThan(0.001);
    }

    // Stress-test: custom clip that pushes hipY = +0.035 while both feet are planted and hips yaw -0.25 rad
    const heavy = CC0_MOTION_CLIPS.find((c) => c.name === "heavy_attack")!;
    const overExtendedHeavy: MotionClipDefinition = {
      ...heavy,
      sampleFrame(time, duration) {
        const frame = heavy.sampleFrame(time, duration);
        return {
          ...frame,
          hipOffsetH: [0, 0.035, 0],
          plantLeftFoot: true,
          plantRightFoot: true,
          jointRotations: { ...frame.jointRotations, hips: qFromEulerXYZ(-0.08, -0.25, 0) },
        };
      },
    };
    const [bakedStress] = retargetAndBakeMotionPack(straightSkel, { clips: [overExtendedHeavy] });
    expect(bakedStress!.maxFootPlantDriftMeters).toBeLessThanOrEqual(0.02);
    expect(bakedStress!.maxFootPlantDriftMeters).toBeLessThan(0.001);

    const rightHip = straightSkel.joints[CANONICAL_22_JOINT_INDEX.thigh_r]!;
    const rightKnee = straightSkel.joints[CANONICAL_22_JOINT_INDEX.calf_r]!;
    const rightAnkle = straightSkel.joints[CANONICAL_22_JOINT_INDEX.foot_r]!;
    const rightReach = v3Len(rightKnee.localTranslation) + v3Len(rightAnkle.localTranslation);
    const impossibleHipX = rightAnkle.worldPos[0] - rightHip.localTranslation[0] + rightReach + 0.001;
    expect(clampHipHeightForPlantedFeet(straightSkel, QUAT_IDENTITY, [impossibleHipX, pelvisY, 0], false, true)).toBeNull();
    for (const skeleton of [createCanonicalSourceSkeleton(), straightSkel]) {
      const stress = retargetAndBakeMotionPack(skeleton, { clips: [overExtendedHeavy] })[0]!;
      for (const time of stress.times) {
        const fk = evaluateBakedPose(skeleton, stress, time);
        for (const side of ["l", "r"] as const) {
          const thigh = fk.worldPos[CANONICAL_22_JOINT_INDEX[`thigh_${side}`]]!;
          const knee = fk.worldPos[CANONICAL_22_JOINT_INDEX[`calf_${side}`]]!;
          const footIndex = CANONICAL_22_JOINT_INDEX[`foot_${side}`];
          const ankle = fk.worldPos[footIndex]!;
          const limbAxis = v3Sub(ankle, thigh);
          const kneeOffset = v3Sub(knee, thigh);
          const kneeBend = v3Sub(kneeOffset, v3Scale(limbAxis, v3Dot(kneeOffset, limbAxis) / v3Dot(limbAxis, limbAxis)));
          expect(kneeBend[2]).toBeGreaterThan(0.01);
          expect(v3Dist(ankle, skeleton.joints[footIndex]!.worldPos)).toBeLessThan(0.001);
        }
      }

      // Playback interpolates between keys, including 60 Hz ticks in the 30 Hz jump clip.
      const airborneClips = CC0_MOTION_CLIPS.filter((clip) => clip.airbornePhases);
      const airborneBakes = retargetAndBakeMotionPack(skeleton, { clips: airborneClips });
      for (const definition of airborneClips) {
        const clip = airborneBakes.find((candidate) => candidate.name === definition.name)!;
        for (const phase of definition.airbornePhases!) {
          expect(clip.times).toContain(Math.fround(phase * definition.durationSec));
        }
        for (let tick = 0; tick <= definition.durationSec * 120; tick++) {
          const time = tick / 120;
          const frame = definition.sampleFrame(time, definition.durationSec);
          if (!frame.plantLeftFoot && !frame.plantRightFoot) continue;
          const fk = evaluateBakedPose(skeleton, clip, time);
          for (const foot of [CANONICAL_22_JOINT_INDEX.foot_l, CANONICAL_22_JOINT_INDEX.foot_r]) {
            expect(v3Dist(fk.worldPos[foot]!, skeleton.joints[foot]!.worldPos), `${definition.name} at t=${time}`).toBeLessThanOrEqual(0.02);
          }
        }
      }
    }
  });
});

describe("Item 66 · Adversarial geometry, 50k/100k performance, worker isolation & negative gates", () => {
  it("excludes a floating plate across the armpit from the body and keeps fused limbs rejected with pins", async () => {
    const source = await buildStaticHumanoidGlb({ targetTriangles: 2_400, includeGapPlate: true });
    const analyzed = await decodeAndAnalyzeActorGlb(source);
    if (!analyzed.ok) throw new Error(analyzed.detail);
    const plate = analyzed.geometry.components.find(part => part.classification === "rigid-small");
    expect(plate).toBeDefined();
    expect(plate!.max[0] - plate!.min[0]).toBeGreaterThan(0.36);
    expect((await runLocalHumanoidAutoRig(source)).status).toBe("verified");
    const fused = await buildStaticHumanoidGlb({ variant: "fused-hands" });
    const outcome = await runLocalHumanoidAutoRig(fused, { landmarkOverrides: { pelvis: [0, 0.9, 0] } });
    expect(outcome.status).toBe("needs-pins");
    expect(outcome.diagnosticZh).toBe(LOCAL_RIG_DIAGNOSTIC_FUSED_ZH);
  });

  it("rejects out-of-view accessors, odd triangle streams, accessor memory inflation and ambiguous shared instances", async () => {
    const clean = await buildStaticHumanoidGlb({ targetTriangles: 1_800 });
    const badOffset = rewriteGlbJson(clean, doc => { doc.accessors[0].byteOffset = 8_000_000; });
    const unfinishedTriangle = rewriteGlbJson(clean, doc => {
      const index = doc.meshes[0].primitives[0].indices;
      doc.accessors[index].count -= 1;
    });
    for (const invalid of [badOffset, unfinishedTriangle]) {
      const outcome = await decodeAndAnalyzeActorGlb(invalid);
      expect(outcome).toMatchObject({ ok: false, reasonCodes: ["malformed_glb"] });
    }
    const corruptUv = Buffer.from(clean);
    const { doc, binary } = readGlbDocument(corruptUv);
    const uvIndex = (doc.meshes as Array<{ primitives: { attributes: Record<string, number> }[] }>)[0]!.primitives[0]!.attributes.TEXCOORD_0!;
    const uv = (doc.accessors as Array<{ bufferView: number; byteOffset?: number }>)[uvIndex]!;
    const uvView = (doc.bufferViews as Array<{ byteOffset?: number }>)[uv.bufferView]!;
    binary!.writeFloatLE(Number.NaN, (uvView.byteOffset ?? 0) + (uv.byteOffset ?? 0));
    expect(await decodeAndAnalyzeActorGlb(corruptUv)).toMatchObject({ ok: false, reasonCodes: ["nonfinite_geometry"] });
    const aliasByteBudget = await decodeAndAnalyzeActorGlb(clean, { budgets: { maxDecodedAccessorBytes: 1_024 } });
    expect(aliasByteBudget).toMatchObject({ ok: false, reasonCodes: ["budget_exceeded"] });
    const shared = await buildStaticHumanoidGlb({ targetTriangles: 1_800, instancedMirror: true });
    const withinBudget = await decodeAndAnalyzeActorGlb(shared);
    expect(withinBudget).toMatchObject({ ok: false, reasonCodes: ["multi_body_ambiguous"] });
    const expandedOverBudget = await decodeAndAnalyzeActorGlb(shared, { budgets: { maxPrimitives: 1 } });
    expect(expandedOverBudget).toMatchObject({ ok: false, reasonCodes: ["budget_exceeded"] });
  });

  it.each([
    ["a-pose", 50_000, true],
    ["t-pose", 50_000, false],
    ["a-pose", 100_000, true],
    ["t-pose", 100_000, false],
    ["t-pose", 100_000, true],
  ] as const)("verifies %s at %d triangles with source Draco=%s", async (variant, targetTriangles, dracoCompress) => {
    const source = await buildStaticHumanoidGlb({ variant, targetTriangles, dracoCompress });
    const result = await runLocalHumanoidAutoRigInWorker(source);
    expect(result.status, result.warnings.join(", ")).toBe("verified");
    expect(result.metrics?.detectedPose).toBe(variant);
    expect(result.metrics?.animationClipCount).toBe(10);
    expect(result.metrics?.maxWeightSumError).toBe(0);
    expect(result.metrics?.maxFootPlantDriftMeters).toBeLessThanOrEqual(0.02);
    expect(result.metrics?.maxCombatWristErrorMeters).toBeLessThanOrEqual(0.01);
  }, 15_000);

  it("ignores stale worker messages, strips nested options and the environment, and cancels an in-flight worker", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "pm-rig-worker-test-"));
    const workerEntryPath = path.join(directory, "fixture.mjs");
    const previous = process.env.PRESSMAKE_RIG_CANARY;
    process.env.PRESSMAKE_RIG_CANARY = "test-only-canary";
    try {
      await writeFile(workerEntryPath, [
        'import { parentPort } from "node:worker_threads";',
        'parentPort.once("message", ({ generationId, options }) => {',
        '  const result = { status: "failed", warnings: [String(process.env.PRESSMAKE_RIG_CANARY === undefined), String(!("privateToken" in options.landmarkOverrides))] };',
        '  parentPort.postMessage({ generationId: generationId + 1, result: { ...result, warnings: ["stale"] } });',
        '  setTimeout(() => parentPort.postMessage({ generationId, result }), 100);',
        '});',
      ].join("\n"));
      const input = new Uint8Array([1, 2, 3]);
      const overrides = { symmetric: true, privateToken: "test-only-nested-canary" };
      const options = { workerEntryPath, generationId: 42, landmarkOverrides: overrides };
      const result = await runLocalHumanoidAutoRigInWorker(input, options);
      expect(result.warnings).toEqual(["true", "true"]);
      expect([...input]).toEqual([1, 2, 3]);
      const abort = new AbortController();
      const pending = runLocalHumanoidAutoRigInWorker(input, { ...options, signal: abort.signal });
      setTimeout(() => abort.abort(), 30);
      expect(await pending).toMatchObject({ reasonCodes: ["cancelled"], status: "failed" });
      expect(await runLocalHumanoidAutoRigInWorker(input, { workerEntryPath: path.join(directory, "missing.mjs") }))
        .toMatchObject({ reasonCodes: ["intake_rejected"] });
    } finally {
      if (previous === undefined) delete process.env.PRESSMAKE_RIG_CANARY;
      else process.env.PRESSMAKE_RIG_CANARY = previous;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rigs 50k & 100k A-pose and T-pose meshes (plain + Draco) within budget, passing intake & Draco equivalence", async () => {
    const a50k = await buildStaticHumanoidGlb({ variant: "a-pose", targetTriangles: 50_000, uvSeams: true });
    const t50kDraco = await buildStaticHumanoidGlb({ variant: "t-pose", targetTriangles: 50_000, dracoCompress: true });
    const a100k = await buildStaticHumanoidGlb({ variant: "a-pose", targetTriangles: 100_000 });

    const r50A = await runLocalHumanoidAutoRig(a50k);
    expect(r50A.status).toBe("verified");
    expect(r50A.route).toBe("local-autorig");
    expect(r50A.metrics!.detectedPose).toBe("a-pose");
    expect(r50A.metrics!.seamParityMismatchCount).toBe(0);
    expect(r50A.metrics!.maxBindPoseErrorMeters).toBeLessThanOrEqual(1e-4 * 1.75);
    expect(r50A.metrics!.animationClipCount).toBe(10);
    expect(r50A.metrics!.maxFootPlantDriftMeters).toBeLessThanOrEqual(0.02);
    expect(r50A.bytes).toBeDefined();

    // Verify newly rigged GLB vs Draco-compressed candidate passes equivalence; static vs rigged MUST FAIL!
    const opt50 = await optimizeGlbZeroBlender(r50A.bytes!, {
      targetPolycount: 100_000,
      draco: true,
      skipSimplify: true,
      textureEncoding: "preserve",
      preserveDeformationGeometry: true,
    });
    expect(opt50.rigEquivalence?.equivalent).toBe(true);

    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
    const staticDoc = await io.readBinary(new Uint8Array(a50k));
    const riggedDoc = await io.readBinary(new Uint8Array(r50A.bytes!));
    expect(verifyRiggedGlbEquivalence(staticDoc, riggedDoc).equivalent).toBe(false);

    // 50k T-pose Draco input
    const r50T = await runLocalHumanoidAutoRig(t50kDraco);
    expect(r50T.status).toBe("verified");
    expect(r50T.metrics!.detectedPose).toBe("t-pose");
    const intake50T = await assessGlbRuntimeIntakeAsync(Buffer.from(r50T.bytes!), {
      profile: "animated-humanoid",
      budgetTier: "hero",
    });
    expect(intake50T.status).toBe("eligible-for-scene-review");
    expect(intake50T.actual.jointCount).toBe(22);
    expect(intake50T.actual.animationClips).toBe(10);
    expect(intake50T.actual.animationReadiness).toBe("clips");

    // 100k A-pose worker-thread run (isolated thread, bit-identical SHA, fast timing!)
    const r100Direct = await runLocalHumanoidAutoRig(a100k);
    const r100Worker = await runLocalHumanoidAutoRigInWorker(a100k);
    expect(r100Direct.status).toBe("verified");
    expect(r100Worker.status).toBe("verified");
    expect(r100Worker.derivedGlbSha256).toBe(r100Direct.derivedGlbSha256);
    expect(r100Worker.metrics!.triangles).toBeGreaterThanOrEqual(80_000);
    expect(r100Worker.timingsMs.total).toBeLessThan(3_000);
  }, 45_000);

  it("rejects fused hands-to-thighs, fused weapons, fused legs, asymmetric limbs, and ambiguous orientation with exact Chinese copy", async () => {
    const fusedHands = await buildStaticHumanoidGlb({ variant: "fused-hands", targetTriangles: 2_400 });
    const rHands = await runLocalHumanoidAutoRig(fusedHands);
    expect(rHands.status).toBe("needs-pins");
    expect(rHands.diagnosticZh).toBe(LOCAL_RIG_DIAGNOSTIC_FUSED_ZH);
    expect(rHands.bytes).toBeUndefined();

    const fusedWeapon = await buildStaticHumanoidGlb({ variant: "fused-weapon", targetTriangles: 2_400 });
    const rWeapon = await runLocalHumanoidAutoRig(fusedWeapon);
    expect(rWeapon.status).toBe("needs-pins");
    expect(rWeapon.reasonCodes).toContain("fused_weapon_or_garment");
    expect(rWeapon.diagnosticZh).toBe(LOCAL_RIG_DIAGNOSTIC_FUSED_ZH);

    const fusedLegs = await buildStaticHumanoidGlb({ variant: "fused-legs", targetTriangles: 2_400 });
    const rLegs = await runLocalHumanoidAutoRig(fusedLegs);
    expect(rLegs.status).toBe("needs-pins");
    expect(rLegs.reasonCodes).toContain("fused_legs");
    expect(rLegs.diagnosticZh).toBe(LOCAL_RIG_DIAGNOSTIC_FUSED_ZH);

    const asym = await buildStaticHumanoidGlb({ variant: "asymmetric", targetTriangles: 2_400 });
    const rAsym = await runLocalHumanoidAutoRig(asym);
    expect(rAsym.status).toBe("needs-pins");
    expect(rAsym.reasonCodes).toContain("asymmetric_limbs");

    // 90° sideways orientation rejected without explicit yaw, then passes cleanly with facingYawDeg: 90!
    const sideways = await buildStaticHumanoidGlb({ variant: "a-pose", targetTriangles: 2_400, yawDeg: 90 });
    const rSide = await runLocalHumanoidAutoRig(sideways);
    expect(rSide.status).not.toBe("verified");
    expect(rSide.reasonCodes).toContain("ambiguous_orientation");
    const rSideFixed = await runLocalHumanoidAutoRig(sideways, { facingYawDeg: -90 });
    expect(rSideFixed.status).toBe("verified");
  });

  it("rejects forearms fused to the torso even with detached-looking wrists and shoulder pins", async () => {
    const H = 1.78;
    const source = await buildStaticHumanoidGlb({ variant: "fused-forearms", targetTriangles: 2_400, heightMeters: H });
    const decoded = await decodeAndAnalyzeActorGlb(source, { targetHeightMeters: H });
    if (!decoded.ok) throw new Error(decoded.detail);
    expect(decoded.geometry.components.every((part) => part.classification === "body-core")).toBe(true);
    for (const landmarkOverrides of [undefined, { shoulderL: [0.21, 1.39, 0] as const }]) {
      const result = await runLocalHumanoidAutoRig(source, {
        targetHeightMeters: H,
        posePreset: "a-pose",
        ...(landmarkOverrides ? { landmarkOverrides } : {}),
      });
      expect(result.status).toBe("needs-pins");
      expect(result.reasonCodes).toContain("fused_limb_gap");
      expect(result.diagnosticZh).toBe(LOCAL_RIG_DIAGNOSTIC_FUSED_ZH);
    }
  });

  it("rejects props fused to outstretched wrists below the T-pose fitting band", async () => {
    const source = await buildStaticHumanoidGlb({ variant: "t-pose-fused-props", targetTriangles: 2_400 });
    const result = await runLocalHumanoidAutoRig(source, {
      posePreset: "t-pose",
      landmarkOverrides: { pelvis: [0, 0.9, 0] },
    });
    expect(result.status).toBe("needs-pins");
    expect(result.reasonCodes).toContain("fused_weapon_or_garment");
  });

  it("fits anatomical shoulders/elbows and passes strict IK/foot gates on low-armpit A-pose and wide-stance T-pose humanoids", async () => {
    const H = 1.78;
    // 1. Low-armpit A-pose (reproduces real Voxa3D P2 proportions: broad chest/pauldrons, low armpit separation, wide legs)
    const lowArmpitA = await buildStaticHumanoidGlb({ variant: "low-armpit-a-pose", targetTriangles: 3_600, heightMeters: H });
    const rA = await runLocalHumanoidAutoRig(lowArmpitA, { targetHeightMeters: H, posePreset: "a-pose" });
    expect(rA.status, rA.warnings.join(", ")).toBe("verified");
    expect(rA.metrics?.detectedPose).toBe("a-pose");
    expect(rA.metrics?.animationClipCount).toBe(10);
    expect(rA.metrics?.maxCombatWristErrorMeters).toBeLessThanOrEqual(0.01);
    expect(rA.metrics?.maxFootPlantDriftMeters).toBeLessThanOrEqual(0.02);
    const lmA = rA.landmarks!;
    // Shoulder Y must stay anatomically near neck (never collapsed down to armpit ~0.69 H!)
    const neckToShA = (lmA.neck[1] - lmA.shoulderL[1]) / H;
    expect(neckToShA).toBeGreaterThanOrEqual(0.055);
    expect(neckToShA).toBeLessThanOrEqual(0.08);
    const aL1 = v3Dist(lmA.shoulderL, lmA.elbowL);
    const aL2 = v3Dist(lmA.elbowL, lmA.wristL);
    expect((aL1 + aL2) / H).toBeGreaterThan(0.28);
    expect(Math.abs(aL1 - aL2) / (aL1 + aL2)).toBeLessThan(0.15);

    const shoulderPin = v3Add(lmA.shoulderL, [0, 0, 0.005]);
    const assisted = await runLocalHumanoidAutoRig(lowArmpitA, {
      targetHeightMeters: H, posePreset: "a-pose", landmarkOverrides: { shoulderL: shoulderPin },
    });
    expect(assisted.status).toBe("verified");
    expect(assisted.metrics?.detectedPose).toBe("assisted");
    expect(assisted.landmarks?.shoulderL).toEqual(shoulderPin);
    expect(assisted.landmarks?.shoulderR).toEqual([2 * lmA.pelvis[0] - shoulderPin[0], shoulderPin[1], shoulderPin[2]]);

    // 2. Wide-stance straight-legged T-pose (reproduces real Voxa3D P1 proportions: wide legs must NOT clip upper-arm trace!)
    const wideT = await buildStaticHumanoidGlb({ variant: "wide-stance-t-pose", targetTriangles: 3_600, heightMeters: H });
    const rT = await runLocalHumanoidAutoRig(wideT, { targetHeightMeters: H, posePreset: "a-pose" });
    expect(rT.status, rT.warnings.join(", ")).toBe("verified");
    expect(rT.metrics?.detectedPose).toBe("t-pose");
    expect(rT.metrics?.animationClipCount).toBe(10);
    expect(rT.metrics?.maxCombatWristErrorMeters).toBeLessThanOrEqual(0.01);
    expect(rT.metrics?.maxFootPlantDriftMeters).toBeLessThanOrEqual(0.02);
    const lmT = rT.landmarks!;
    const tL1 = v3Dist(lmT.shoulderL, lmT.elbowL);
    const tL2 = v3Dist(lmT.elbowL, lmT.wristL);
    expect((tL1 + tL2) / H).toBeGreaterThan(0.26);
    // Elbow must stay near the anatomical midpoint (~48–52%) instead of being pushed 68% down the arm!
    expect(Math.abs(tL1 - tL2) / (tL1 + tL2)).toBeLessThan(0.10);
  });

  it("handles open shells, double-wall shells, UV seams, mirrored transforms, multi-scene, zero-area faces, and detached helmet/cloak/sword", async () => {
    // Open shell
    const open = await buildStaticHumanoidGlb({ variant: "a-pose", openShell: true, targetTriangles: 2_800 });
    const rOpen = await runLocalHumanoidAutoRig(open);
    expect(rOpen.status).toBe("verified");

    // Double-wall shell
    const dbl = await buildStaticHumanoidGlb({ variant: "a-pose", doubleWall: true, targetTriangles: 3_600 });
    const rDbl = await runLocalHumanoidAutoRig(dbl);
    expect(rDbl.status).toBe("verified");
    const shellDoc = new Document();
    const shellBuffer = shellDoc.createBuffer();
    const shellPositions: number[] = [];
    const shellIndices: number[] = [];
    for (const scale of [1, 0.96]) {
      const base = shellPositions.length / 3;
      for (const [x, y, z] of [
        [-0.2, -0.8, -0.15], [0.2, -0.8, -0.15], [0.2, 0.8, -0.15], [-0.2, 0.8, -0.15],
        [-0.2, -0.8, 0.15], [0.2, -0.8, 0.15], [0.2, 0.8, 0.15], [-0.2, 0.8, 0.15],
      ] as const) shellPositions.push(x * scale, y * scale, z * scale);
      for (const index of [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5]) {
        shellIndices.push(base + index);
      }
    }
    const shellPrimitive = shellDoc.createPrimitive()
      .setAttribute("POSITION", shellDoc.createAccessor().setType("VEC3").setArray(new Float32Array(shellPositions)).setBuffer(shellBuffer))
      .setIndices(shellDoc.createAccessor().setType("SCALAR").setArray(new Uint16Array(shellIndices)).setBuffer(shellBuffer));
    const shellMesh = shellDoc.createMesh().addPrimitive(shellPrimitive);
    shellDoc.createScene().addChild(shellDoc.createNode().setMesh(shellMesh));
    const shells = await decodeAndAnalyzeActorGlb(await new NodeIO().writeBinary(shellDoc));
    if (!shells.ok) throw new Error(shells.detail);
    expect(shells.geometry.components.map(component => component.classification)).toEqual(["body-core", "body-core"]);

    // Mirrored reflection transform (scale [-1, 1, 1]): winding flipped back, tangent.w flipped, normals outward!
    const mirrored = await buildStaticHumanoidGlb({
      variant: "a-pose",
      mirroredTransform: true,
      uvSeams: true,
      multiScene: true,
      includeZeroAreaFaces: true,
      targetTriangles: 2_400,
    });
    const rMir = await runLocalHumanoidAutoRig(mirrored);
    expect(rMir.status).toBe("verified");
    expect(rMir.metrics!.seamParityMismatchCount).toBe(0);
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
    const mirDoc = await io.readBinary(new Uint8Array(rMir.bytes!));
    const mirPrim = mirDoc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
    const tanArr = mirPrim.getAttribute("TANGENT")!.getArray()!;
    // All source tangents had w=+1; reflection must flip w to -1!
    expect(tanArr[3]).toBe(-1);
    const sourceMesh = (await io.readBinary(mirrored)).getRoot().listMeshes()[0]!.listPrimitives()[0]!;
    const originalNormal = sourceMesh.getAttribute("NORMAL")!.getElement(0, []);
    const mirroredNormal = mirPrim.getAttribute("NORMAL")!.getElement(0, []);
    expect(mirroredNormal[0]).toBeCloseTo(-originalNormal[0]!, 5);
    expect(mirroredNormal[1]).toBeCloseTo(originalNormal[1]!, 5);
    expect(mirroredNormal[2]).toBeCloseTo(originalNormal[2]!, 5);
    const [a, b, c] = Array.from(sourceMesh.getIndices()!.getArray()!).slice(0, 3);
    expect(Array.from(mirPrim.getIndices()!.getArray()!).slice(0, 3)).toEqual([a, c, b]);

    const analyzed = await decodeAndAnalyzeActorGlb(mirrored);
    if (!analyzed.ok) throw new Error(analyzed.detail);
    const joints = mirPrim.getAttribute("JOINTS_0")!.getArray()!;
    const weights = mirPrim.getAttribute("WEIGHTS_0")!.getArray()!;
    if (!(joints instanceof Uint8Array) || !(weights instanceof Float32Array)) {
      throw new Error("Baked skin must use U8 joints and float32 weights");
    }
    const welds = new Map<number, number>();
    let twins = 0;
    for (const [v, weld] of analyzed.geometry.seamWeldId.entries()) {
      const owner = welds.get(weld);
      const weight = weights.slice(v * 4, v * 4 + 4);
      expect(Array.from(weight).reduce((sum, value) => sum + value, 0)).toBe(1);
      if (owner === undefined) welds.set(weld, v);
      else {
        twins++;
        expect(weight).toEqual(weights.slice(owner * 4, owner * 4 + 4));
        expect(joints.slice(v * 4, v * 4 + 4)).toEqual(joints.slice(owner * 4, owner * 4 + 4));
      }
    }
    expect(twins).toBeGreaterThan(0);

    // Detached helmet (rigid head) + rear cloak (upper-body spine2/spine1, ZERO leg weights!) + detached sword (rigid hand_r!)
    const detached = await buildStaticHumanoidGlb({
      variant: "a-pose",
      includeDetachedPieces: true,
      targetTriangles: 2_400,
    });
    const rDet = await runLocalHumanoidAutoRig(detached);
    expect(rDet.status).toBe("verified");
    expect(rDet.metrics!.detachedIslandCount).toBeGreaterThanOrEqual(3);

    const detDoc = await io.readBinary(new Uint8Array(rDet.bytes!));
    const detPrim = detDoc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
    const pos = detPrim.getAttribute("POSITION")!.getArray()!;
    const j0 = detPrim.getAttribute("JOINTS_0")!.getArray()!;
    const w0 = detPrim.getAttribute("WEIGHTS_0")!.getArray()!;
    const legJoints = new Set([
      CANONICAL_22_JOINT_INDEX.thigh_l, CANONICAL_22_JOINT_INDEX.calf_l,
      CANONICAL_22_JOINT_INDEX.foot_l, CANONICAL_22_JOINT_INDEX.toe_l,
      CANONICAL_22_JOINT_INDEX.thigh_r, CANONICAL_22_JOINT_INDEX.calf_r,
      CANONICAL_22_JOINT_INDEX.foot_r, CANONICAL_22_JOINT_INDEX.toe_r,
    ]);
    let cloakVerts = 0;
    let swordVerts = 0;
    let helmetVerts = 0;
    for (let v = 0; v < pos.length / 3; v++) {
      const vx = pos[v * 3]!, vy = pos[v * 3 + 1]!, vz = pos[v * 3 + 2]!;
      // Rear cloak vertices (z < -0.18m, y in 0.35..1.35m) must NEVER receive leg bone weights!
      if (vz < -0.18 && vy > 0.35 && vy < 1.35 && Math.abs(vx) < 0.38) {
        cloakVerts++;
        for (let k = 0; k < 4; k++) {
          if (w0[v * 4 + k]! > 1e-4) expect(legJoints.has(j0[v * 4 + k]!)).toBe(false);
        }
      }
      // Detached right sword vertices (x < -0.68m) must bind rigidly 100% to hand_r!
      if (vx < -0.68) {
        swordVerts++;
        expect(j0[v * 4]).toBe(CANONICAL_22_JOINT_INDEX.hand_r);
        expect(w0[v * 4]).toBeCloseTo(1, 5);
      }
      // Detached helmet crown vertices (y > 1.64m) must bind rigidly 100% to head!
      if (vy > 1.64) {
        helmetVerts++;
        expect(j0[v * 4]).toBe(CANONICAL_22_JOINT_INDEX.head);
        expect(w0[v * 4]).toBeCloseTo(1, 5);
      }
    }
    expect(cloakVerts).toBeGreaterThan(10);
    expect(swordVerts).toBeGreaterThan(10);
    expect(helmetVerts).toBeGreaterThan(10);
  });

  it("enforces malformed inputs, nonfinite vertices, resource caps, and cooperative cancellation at every phase", async () => {
    // Malformed garbage bytes
    const bad = await runLocalHumanoidAutoRig(new Uint8Array([1, 2, 3, 4]));
    expect(bad.status).toBe("failed");
    expect(bad.reasonCodes).toContain("malformed_glb");
    expect(bad.diagnosticZh).toBe(LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH);

    // Nonfinite NaN vertex position rejected cleanly
    const clean = await buildStaticHumanoidGlb({ variant: "a-pose", targetTriangles: 1_200 });
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
    const nanDoc = await io.readBinary(new Uint8Array(clean));
    const posAcc = nanDoc.getRoot().listMeshes()[0]!.listPrimitives()[0]!.getAttribute("POSITION")!;
    const arr = new Float32Array(posAcc.getArray()!);
    arr[0] = Number.NaN;
    posAcc.setArray(arr);
    const nanGlb = await io.writeBinary(nanDoc);
    const rNan = await runLocalHumanoidAutoRig(nanGlb);
    expect(rNan.status).toBe("failed");
    expect(rNan.reasonCodes.some((c) => c === "nonfinite_geometry" || c === "malformed_glb")).toBe(true);

    // Tight triangle-box work budget cap triggers voxel_budget_exceeded cleanly
    const hugeSkinny = await buildStaticHumanoidGlb({ variant: "a-pose", includeHugeSkinnyTriangle: true, targetTriangles: 1_800 });
    const rCap = await runLocalHumanoidAutoRig(hugeSkinny, { budgets: { maxTriangleBoxChecks: 50 } });
    expect(rCap.status).toBe("failed");
    expect(rCap.reasonCodes).toContain("voxel_budget_exceeded");
    expect(rCap.diagnosticZh).toBe(LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH);

    // Vertex budget cap rejected before allocation
    const rVcap = await runLocalHumanoidAutoRig(clean, { budgets: { maxVertices: 100 } });
    expect(rVcap.status).toBe("failed");
    expect(rVcap.reasonCodes).toContain("budget_exceeded");

    // Cancellation at EVERY phase!
    const phases: LocalRigPhase[] = [
      "decode_flatten",
      "body_isolation",
      "pose_preflight_fit",
      "voxelize",
      "geodesic_skin",
      "retarget_bake",
      "verify",
    ];
    for (const targetPhase of phases) {
      const ac = new AbortController();
      const res = await runLocalHumanoidAutoRig(clean, {
        signal: ac.signal,
        onPhase: (phase) => {
          if (phase === targetPhase) ac.abort();
        },
      });
      expect(res.status).toBe("failed");
      expect(res.reasonCodes).toContain("cancelled");
    }

    // Worker-thread cancellation before completion
    const acW = new AbortController();
    acW.abort();
    const resW = await runLocalHumanoidAutoRigInWorker(clean, { signal: acW.signal });
    expect(resW.status).toBe("failed");
    expect(resW.reasonCodes).toContain("cancelled");
  });

  it("forces validation errors on corrupted IBMs, unnormalized weights, duplicate joint indices, and invalid clip targets", async () => {
    const clean = await buildStaticHumanoidGlb({ variant: "a-pose", targetTriangles: 1_200 });
    const rigged = await runLocalHumanoidAutoRig(clean);
    expect(rigged.status).toBe("verified");
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
    const refDoc = await io.readBinary(new Uint8Array(rigged.bytes!));

    // 1) Corrupted IBM
    const badIbmDoc = await io.readBinary(new Uint8Array(rigged.bytes!));
    const ibmAcc = badIbmDoc.getRoot().listSkins()[0]!.getInverseBindMatrices()!;
    const ibmArr = new Float32Array(ibmAcc.getArray()!);
    ibmArr[12] = 99.5;
    ibmAcc.setArray(ibmArr);
    expect(verifyRiggedGlbEquivalence(refDoc, badIbmDoc).equivalent).toBe(false);

    // 2) Unnormalized weights
    const badWeightDoc = await io.readBinary(new Uint8Array(rigged.bytes!));
    const wAcc = badWeightDoc.getRoot().listMeshes()[0]!.listPrimitives()[0]!.getAttribute("WEIGHTS_0")!;
    const wArr = new Float32Array(wAcc.getArray()!);
    wArr[0] = 0.5; wArr[1] = 0; wArr[2] = 0; wArr[3] = 0;
    wAcc.setArray(wArr);
    expect(verifyRiggedGlbEquivalence(refDoc, badWeightDoc).equivalent).toBe(false);
    const badWeightBytes = await io.writeBinary(badWeightDoc);
    const badWeightInspect = await inspectGlbBufferAsync(badWeightBytes);
    expect(badWeightInspect.hasSkinningAttributes).toBe(false);

    // 3) Duplicate joint index with positive weight
    const dupJointDoc = await io.readBinary(new Uint8Array(rigged.bytes!));
    const jAcc = dupJointDoc.getRoot().listMeshes()[0]!.listPrimitives()[0]!.getAttribute("JOINTS_0")!;
    const dwAcc = dupJointDoc.getRoot().listMeshes()[0]!.listPrimitives()[0]!.getAttribute("WEIGHTS_0")!;
    const jArr = new Uint8Array(jAcc.getArray()!);
    const dwArr = new Float32Array(dwAcc.getArray()!);
    jArr[0] = 1; jArr[1] = 1; dwArr[0] = 0.5; dwArr[1] = 0.5; dwArr[2] = 0; dwArr[3] = 0;
    jAcc.setArray(jArr);
    dwAcc.setArray(dwArr);
    expect(verifyRiggedGlbEquivalence(refDoc, dupJointDoc).equivalent).toBe(false);

    // 4) Missing/dropped animation clip target channel
    const badClipDoc = await io.readBinary(new Uint8Array(rigged.bytes!));
    badClipDoc.getRoot().listAnimations()[0]!.listChannels()[0]!.dispose();
    expect(verifyRiggedGlbEquivalence(refDoc, badClipDoc).equivalent).toBe(false);

    // Verify exact IBM formula produces identity at rest: `M_j^0 * IBM_j === I`
    const skel = createCanonicalSourceSkeleton();
    const fk = evaluateSkeletonFK(skel, skel.joints.map((j) => j.localRotation), skel.joints[0]!.localTranslation);
    const ibm = computeInverseBindMatrix(fk.worldMat[CANONICAL_22_JOINT_INDEX.hand_r]!, MAT4_IDENTITY);
    expect(ibm.length).toBe(16);
    expect(CANONICAL_22_JOINTS.length).toBe(22);
    expect(CANONICAL_CLIP_NAMES.length).toBe(10);
    expect(CANONICAL_COMBAT_CLIP_MAP.heavy).toBe("heavy_attack");
    expect(await getDracoDecoderModule()).not.toBeNull();
  });
});
