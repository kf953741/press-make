import { inspectGlbRigMetadata } from "./actor-pipeline.js";
import { inspectGlbBuffer, type GlbInspectionReport } from "./glb.js";

import { GLB_RUNTIME_PROFILES, type GlbRuntimeProfile, type GlbRuntimeIntake } from "@pressmake/protocol";
export const GLB_RUNTIME_MAX_BYTES = 12 * 1024 * 1024;
export const GLB_RUNTIME_DEFAULT_TRIANGLES = 60_000;

/** Identical structural/size checks for generator results, recovered receipts, and local art. */
export function assessGlbRuntimeIntake(
  bytes: Buffer,
  opts: { profile?: GlbRuntimeProfile; maxTriangles?: number; inspection?: GlbInspectionReport } = {},
): GlbRuntimeIntake {
  const profile = opts.profile ?? "static";
  if (!GLB_RUNTIME_PROFILES.includes(profile)) throw new Error("Unknown GLB runtime profile");
  const limit = opts.maxTriangles ?? GLB_RUNTIME_DEFAULT_TRIANGLES;
  if (!Number.isSafeInteger(limit) || limit < 100 || limit > 300_000) {
    throw new Error("Runtime triangle budget must be an integer from 100 through 300000");
  }
  const report = opts.inspection ?? inspectGlbBuffer(bytes);
  const issues: GlbRuntimeIntake["issues"][number][] = [];
  if (!report.valid || !report.selfContained) issues.push("not-self-contained");
  if (report.triangleCount < 1) issues.push("no-drawable-geometry");
  if (report.triangleCount > limit) issues.push("triangle-budget");
  if (bytes.byteLength > GLB_RUNTIME_MAX_BYTES) issues.push("byte-budget");

  const hasUsableHumanoidRig = report.hasSkinningAttributes && report.skinCount > 0 &&
    report.jointCount >= 12 && report.humanoidRigCoverage >= .65 && (report.heightMeters ?? 0) > 0;
  const wheels = profile === "articulated-vehicle"
    ? inspectGlbRigMetadata(bytes, "vehicle_prop", report).wheelNodes.length : 0;
  if (profile === "animated-humanoid" && !hasUsableHumanoidRig) issues.push("missing-humanoid-rig");
  if (profile === "articulated-vehicle" && wheels !== 4) issues.push("missing-independent-wheels");

  return {
    profile,
    status: issues.length ? "source-only" : "eligible-for-scene-review",
    issues,
    actual: {
      triangles: report.triangleCount, bytes: bytes.byteLength, textures: report.textureCount,
      mappedHumanoidCoverage: report.humanoidRigCoverage, jointCount: report.jointCount,
      animationClips: report.animationCount, wheelNodes: wheels,
      hasUsableHumanoidRig,
    },
    budget: { triangles: limit, bytes: GLB_RUNTIME_MAX_BYTES },
    sceneReviewRequired: true,
  };
}
