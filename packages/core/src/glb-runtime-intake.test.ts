import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { assessGlbRuntimeIntake } from "./glb-runtime-intake.js";
import { buildMinimalValidGlb } from "./glb.js";

it("classifies the same GLB by intended use rather than equating a successful download with a rig", () => {
  const glb = buildMinimalValidGlb({ triangles: 120 });
  expect(assessGlbRuntimeIntake(glb)).toMatchObject({
    status: "eligible-for-scene-review", issues: [], sceneReviewRequired: true,
  });
  expect(assessGlbRuntimeIntake(glb, { profile: "animated-humanoid" })).toMatchObject({
    status: "source-only", issues: ["missing-humanoid-rig"],
  });
  expect(assessGlbRuntimeIntake(glb, { profile: "articulated-vehicle", maxTriangles: 100 })).toMatchObject({
    status: "source-only", issues: ["triangle-budget", "missing-independent-wheels"],
  });
});

it("admits the actual articulated kart and a separate skinned Alpine rider for scene review", async () => {
  const kart = await readFile(new URL("../assets/art-kit/models/kart-fleet/kart_manta.glb", import.meta.url));
  const alpine = await readFile(new URL("../../engines/three-3d/templates/alpine-drift/assets/fb/riders/corvus-x/drifter.glb", import.meta.url));
  expect(assessGlbRuntimeIntake(kart, { profile: "articulated-vehicle" })).toMatchObject({
    status: "eligible-for-scene-review", actual: { wheelNodes: 4 }, sceneReviewRequired: true,
  });
  const result = assessGlbRuntimeIntake(alpine, { profile: "animated-humanoid" });
  expect(result.actual).toMatchObject({ hasUsableHumanoidRig: true, jointCount: 36 });
  expect(result.issues).not.toContain("missing-humanoid-rig");
  expect(result.sceneReviewRequired).toBe(true);
});
