/**
 * Top-level Zero-Blender Local Auto-Rigging orchestrator (runs either directly or inside `rig-worker`).
 */

import { sha256Hex } from "@pressmake/protocol/node";
import { decodeAndAnalyzeActorGlb, resolveRigBudgets } from "./glb-geometry.js";
import { bakeAndVerifyRiggedGlb } from "./glb-baker.js";
import { computeLandmarkRevision, preflightAndFitHumanoidPose } from "./pose-fitter.js";
import { retargetAndBakeMotionPack } from "./retarget-ik.js";
import { computeGeodesicVoxelSkinWeights } from "./voxel-skinner.js";
import {
  CANONICAL_COMBAT_CLIP_MAP,
  CC0_MOTION_PACK_VERSION,
  checkRigCancelled,
  LOCAL_AUTORIG_ALGORITHM_VERSION,
  LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH,
  LOCAL_RIG_DIAGNOSTIC_FUSED_ZH,
  LocalRigCancelledError,
  type LocalHumanoidRigOptions,
  type LocalHumanoidRigResult,
} from "./types.js";

function elapsedSince(t0: number): number {
  return Number((performance.now() - t0).toFixed(2));
}

/**
 * Run the complete zero-Blender deterministic local humanoid auto-rigging pipeline:
 *   decode/flatten -> body isolation -> 3D pose preflight & 13-pin fit ->
 *   geodesic voxel skinning (64/96) -> bind-space retarget + 2-bone combat IK ->
 *   GLB baking & structural/bind-pose verification.
 */
export async function runLocalHumanoidAutoRig(
  inputBytes: Uint8Array,
  options: LocalHumanoidRigOptions = {},
): Promise<LocalHumanoidRigResult> {
  const tStart = performance.now();
  const inputHash = sha256Hex(inputBytes);
  const originalSourceGlbSha256 = options.originalSourceGlbSha256 && /^[a-f0-9]{64}$/.test(options.originalSourceGlbSha256)
    ? options.originalSourceGlbSha256 : inputHash;
  const provenance = {
    originalSourceGlbSha256,
    ...(originalSourceGlbSha256 !== inputHash ? { rigInputGlbSha256: inputHash } : {}),
  };
  const facingYawDeg = options.landmarkOverrides?.facingYawDeg ?? options.facingYawDeg ?? 0;
  const facingYawExplicit =
    options.landmarkOverrides?.facingYawDeg !== undefined || options.facingYawDeg !== undefined;
  const defaultRev = sha256Hex(Buffer.from("none", "utf8"));

  const makeEmptyTimings = (
    decodeFlatten = 0,
    preflightFit = 0,
    voxelSkin = 0,
    retargetBake = 0,
    verify = 0,
  ) => ({
    decodeFlatten,
    preflightFit,
    voxelSkin,
    retargetBake,
    verify,
    total: elapsedSince(tStart),
  });

  try {
    checkRigCancelled(options.signal, options.cancelFlag);

    // Phase 1: Decode, enforce budgets, canonicalize transforms/reflections, weld & isolate body
    options.onPhase?.("decode_flatten");
    const tDecode = performance.now();
    const decoded = await decodeAndAnalyzeActorGlb(inputBytes, {
      ...(options.targetHeightMeters !== undefined ? { targetHeightMeters: options.targetHeightMeters } : {}),
      facingYawDeg,
      ...(options.budgets ? { budgets: options.budgets } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.cancelFlag ? { cancelFlag: options.cancelFlag } : {}),
    });
    const decodeMs = elapsedSince(tDecode);

    if (!decoded.ok) {
      return {
        status: "failed",
        route: "static-preview",
        reasonCodes: decoded.reasonCodes,
        diagnosticZh: LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH,
        warnings: [decoded.detail],
        ...provenance,
        algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
        motionPackVersion: CC0_MOTION_PACK_VERSION,
        landmarkRevision: defaultRev,
        facingYawDeg,
        timingsMs: makeEmptyTimings(decodeMs),
      };
    }

    const geo = decoded.geometry;
    options.onPhase?.("body_isolation");
    checkRigCancelled(options.signal, options.cancelFlag);

    // Phase 2: 3D planar clearance pre-check & 13-pin / 22-joint fitting
    options.onPhase?.("pose_preflight_fit");
    const tFit = performance.now();
    const fitOptions = {
      ...(options.landmarkOverrides ? { landmarkOverrides: options.landmarkOverrides } : {}),
      facingYawExplicit,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.cancelFlag ? { cancelFlag: options.cancelFlag } : {}),
    };
    let resolution: 64 | 96 = 64;
    let fit = preflightAndFitHumanoidPose(geo, fitOptions);
    const clearanceAmbiguous = fit.needsFineVoxelGrid ||
      fit.reasonCodes.some(code => code === "fused_legs" || code === "fused_limb_gap");
    if (clearanceAmbiguous && !fit.reasonCodes.includes("fused_weapon_or_garment") &&
        resolveRigBudgets(options.budgets).maxVoxelResolution === 96) {
      resolution = 96;
      fit = preflightAndFitHumanoidPose(geo, { ...fitOptions, resolution });
    }
    const fitMs = elapsedSince(tFit);
    const warnings = [...geo.warnings, ...fit.warnings];

    if (!fit.ok || !fit.skeleton || fit.needsFineVoxelGrid) {
      const overBudget = fit.reasonCodes.includes("budget_exceeded");
      return {
        status: overBudget ? "failed" : fit.status === "static-preview" ? "static-preview" : "needs-pins",
        route: "static-preview",
        reasonCodes: fit.reasonCodes.length ? fit.reasonCodes : ["fused_limb_gap"],
        diagnosticZh: overBudget ? LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH : LOCAL_RIG_DIAGNOSTIC_FUSED_ZH,
        warnings,
        ...provenance,
        algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
        motionPackVersion: CC0_MOTION_PACK_VERSION,
        landmarkRevision: fit.landmarks ? computeLandmarkRevision(fit.landmarks) : defaultRev,
        facingYawDeg,
        ...(fit.landmarks ? { landmarks: fit.landmarks } : {}),
        timingsMs: makeEmptyTimings(decodeMs, fitMs),
      };
    }

    const skeleton = fit.skeleton;
    if (options.posePreset && fit.detectedPose !== options.posePreset && fit.detectedPose !== "assisted") {
      warnings.push(`Detected ${fit.detectedPose} for the supported ${options.posePreset} request.`);
    }
    checkRigCancelled(options.signal, options.cancelFlag);

    // Phase 3: Conservative voxelization + 3/4 chamfer geodesic skinning
    options.onPhase?.("voxelize");
    const tVoxel = performance.now();
    options.onPhase?.("geodesic_skin");
    const skinRes = computeGeodesicVoxelSkinWeights(geo, skeleton, {
      resolution,
      ...(options.budgets ? { budgets: options.budgets } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.cancelFlag ? { cancelFlag: options.cancelFlag } : {}),
    });
    const voxelMs = elapsedSince(tVoxel);
    warnings.push(...skinRes.warnings);

    if (!skinRes.ok || !skinRes.joints0 || !skinRes.weights0) {
      return {
        status: "failed",
        route: "static-preview",
        reasonCodes: skinRes.reasonCodes,
        diagnosticZh: LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH,
        warnings,
        ...provenance,
        algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
        motionPackVersion: CC0_MOTION_PACK_VERSION,
        landmarkRevision: skeleton.landmarkRevision,
        facingYawDeg,
        landmarks: skeleton.landmarks,
        timingsMs: makeEmptyTimings(decodeMs, fitMs, voxelMs),
      };
    }

    checkRigCancelled(options.signal, options.cancelFlag);

    // Phase 4: Bind-space retargeting + 2-bone combat IK + 10 CC0 fighting clips
    options.onPhase?.("retarget_bake");
    const tBake = performance.now();
    const bakedClips = retargetAndBakeMotionPack(skeleton, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.cancelFlag ? { cancelFlag: options.cancelFlag } : {}),
    });

    // Phase 5: GLB baking & strict bind-pose / structural verification
    options.onPhase?.("verify");
    const tVerify = performance.now();
    const bakedGlb = await bakeAndVerifyRiggedGlb({
      geo,
      skeleton,
      joints0: skinRes.joints0,
      weights0: skinRes.weights0,
      bakedClips,
      ...provenance,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.cancelFlag ? { cancelFlag: options.cancelFlag } : {}),
    });
    const verifyMs = elapsedSince(tVerify);
    const bakeMs = Number(Math.max(0, tVerify - tBake).toFixed(2));
    warnings.push(...bakedGlb.warnings);

    if (!bakedGlb.ok || !bakedGlb.bytes) {
      return {
        status: "failed",
        route: "static-preview",
        reasonCodes: bakedGlb.reasonCodes,
        diagnosticZh: LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH,
        warnings,
        ...provenance,
        algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
        motionPackVersion: CC0_MOTION_PACK_VERSION,
        landmarkRevision: skeleton.landmarkRevision,
        facingYawDeg,
        landmarks: skeleton.landmarks,
        timingsMs: makeEmptyTimings(decodeMs, fitMs, voxelMs, bakeMs, verifyMs),
      };
    }

    const derivedGlbSha256 = sha256Hex(bakedGlb.bytes);
    const maxFootPlantDriftMeters = bakedClips.reduce(
      (maxD, c) => Math.max(maxD, c.maxFootPlantDriftMeters),
      0,
    );
    const perSlotClipSource: Record<string, "local-cc0-pack" | "none"> = {};
    for (const slot of Object.keys(CANONICAL_COMBAT_CLIP_MAP)) {
      perSlotClipSource[slot] = "local-cc0-pack";
    }
    const detachedIslandCount = geo.components.filter((c) => c.classification !== "body-core").length;

    return {
      status: "verified",
      route: "local-autorig",
      reasonCodes: [],
      warnings,
      ...provenance,
      derivedGlbSha256,
      algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
      motionPackVersion: CC0_MOTION_PACK_VERSION,
      landmarkRevision: skeleton.landmarkRevision,
      facingYawDeg,
      landmarks: skeleton.landmarks,
      clipMap: { ...CANONICAL_COMBAT_CLIP_MAP },
      socketMap: bakedGlb.socketMap,
      perSlotClipSource,
      timingsMs: makeEmptyTimings(decodeMs, fitMs, voxelMs, bakeMs, verifyMs),
      metrics: {
        triangles: geo.triangleCount,
        vertices: geo.vertexCount,
        weldedVertices: geo.seamWeldCount,
        preWeldComponents: geo.preWeldComponentCount,
        postWeldComponents: geo.postWeldComponentCount,
        detachedIslandCount,
        detectedPose: fit.detectedPose,
        armAngleDegLeft: fit.armAngleDegLeft,
        armAngleDegRight: fit.armAngleDegRight,
        voxelResolution: skinRes.voxelResolution,
        occupiedVoxels: skinRes.occupiedVoxels,
        interiorVoxels: skinRes.interiorVoxels,
        fallbackVertices: skinRes.fallbackVertices,
        fallbackRatio: skinRes.fallbackRatio,
        seamParityMismatchCount: skinRes.seamParityMismatchCount,
        maxBindPoseErrorMeters: bakedGlb.maxBindPoseErrorMeters,
        maxWeightSumError: skinRes.maxWeightSumError,
        animationClipCount: bakedClips.length,
        animationPackBytes: bakedGlb.animationPackBytes,
        maxFootPlantDriftMeters,
        maxCombatWristErrorMeters: Math.max(...bakedClips.map(clip => clip.maxCombatWristErrorMeters)),
      },
      bytes: bakedGlb.bytes,
    };
  } catch (err) {
    if (err instanceof LocalRigCancelledError || (err instanceof Error && err.name === "AbortError")) {
      return {
        status: "failed",
        route: "static-preview",
        reasonCodes: ["cancelled"],
        warnings: ["Local humanoid auto-rigging was cancelled."],
        ...provenance,
        algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
        motionPackVersion: CC0_MOTION_PACK_VERSION,
        landmarkRevision: defaultRev,
        facingYawDeg,
        timingsMs: makeEmptyTimings(),
      };
    }
    return {
      status: "failed",
      route: "static-preview",
      reasonCodes: ["malformed_glb"],
      diagnosticZh: LOCAL_RIG_DIAGNOSTIC_DEFORM_FAIL_ZH,
      warnings: [err instanceof Error ? err.message : String(err)],
      ...provenance,
      algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
      motionPackVersion: CC0_MOTION_PACK_VERSION,
      landmarkRevision: defaultRev,
      facingYawDeg,
      timingsMs: makeEmptyTimings(),
    };
  }
}
