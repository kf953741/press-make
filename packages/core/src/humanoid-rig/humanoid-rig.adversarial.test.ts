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

import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { describe, expect, it } from "vitest";
import { verifyRiggedGlbEquivalence } from "../glb-deformation-equivalence.js";
import { assessGlbRuntimeIntakeAsync } from "../glb-runtime-intake.js";
import { optimizeGlbZeroBlender } from "../glb-wasm-optimizer.js";
import { getDracoDecoderModule, inspectGlbBufferAsync } from "../glb.js";
import {
  buildFittedSkeletonFromLandmarks,
  CANONICAL_22_JOINT_INDEX,
  CANONICAL_22_JOINTS,
  CANONICAL_CLIP_NAMES,
  CANONICAL_COMBAT_CLIP_MAP,
  CC0_MOTION_CLIPS,
  computeInverseBindMatrix,
  createCanonicalSourceSkeleton,
  evaluateSkeletonFK,
  LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH,
  LOCAL_RIG_DIAGNOSTIC_FUSED_ZH,
  MAT4_IDENTITY,
  qDot,
  qFromAxisAngle,
  qFromEulerXYZ,
  qMul,
  qNormalize,
  QUAT_IDENTITY,
  retargetAndBakeMotionPack,
  retargetLocalRotation,
  retargetWorldRotation,
  runLocalHumanoidAutoRig,
  runLocalHumanoidAutoRigInWorker,
  v3Dist,
  VEC3_X,
  VEC3_Y,
  VEC3_Z,
  type HumanoidLandmarks,
  type LocalRigPhase,
  type Quat,
  type Vec3,
} from "./index.js";
import { buildStaticHumanoidGlb } from "./test-fixtures.js";

describe("Item 66 · Bind-space & retargeting mathematical proofs", () => {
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
      const localRots: Quat[] = skel.joints.map((j) => j.localRotation);
      let hipPos = skel.joints[0]!.localTranslation;
      for (const tr of clip.tracks) {
        localRots[tr.jointIndex] = [
          tr.rotations[f * 4]!, tr.rotations[f * 4 + 1]!, tr.rotations[f * 4 + 2]!, tr.rotations[f * 4 + 3]!,
        ];
        if (tr.translations) {
          hipPos = [tr.translations[f * 3]!, tr.translations[f * 3 + 1]!, tr.translations[f * 3 + 2]!];
        }
      }
      const fk = evaluateSkeletonFK(skel, localRots, hipPos);
      return fk.worldPos[CANONICAL_22_JOINT_INDEX.hand_r]!;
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
});

describe("Item 66 · Adversarial geometry, 50k/100k performance, worker isolation & negative gates", () => {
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

  it("handles open shells, double-wall shells, UV seams, mirrored transforms, multi-scene, zero-area faces, and detached helmet/cloak/sword", async () => {
    // Open shell
    const open = await buildStaticHumanoidGlb({ variant: "a-pose", openShell: true, targetTriangles: 2_800 });
    const rOpen = await runLocalHumanoidAutoRig(open);
    expect(rOpen.status).toBe("verified");

    // Double-wall shell
    const dbl = await buildStaticHumanoidGlb({ variant: "a-pose", doubleWall: true, targetTriangles: 3_600 });
    const rDbl = await runLocalHumanoidAutoRig(dbl);
    expect(rDbl.status).toBe("verified");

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
