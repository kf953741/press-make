import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildMinimalValidGlb, discoverBlenderCli, inspectGlbFile, processActorGlbInWorkspace } from "@pressmake/core";
import { withGlbFixtureDocument } from "@pressmake/core/test-fixtures";
import { PRESSMAKE_HUMANOID_BONES } from "@pressmake/three-runtime/rig";
import { expect, it } from "vitest";

it("normalizes a parented actor with Blender and preserves the Three runtime bone contract", async ({ skip }) => {
  const bytes = withGlbFixtureDocument(buildMinimalValidGlb(), (doc) => {
    doc.nodes = [
      { translation: [0, 10, 0], children: [1] },
      { mesh: 0, matrix: [1, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
      { mesh: 0, translation: [0, 100, 0] },
    ];
  });
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pm-actor-fixture-"));
  try {
    const inputRelPath = "actor.glb";
    const file = path.join(workspaceDir, inputRelPath);
    await writeFile(file, bytes);
    const bounds = await inspectGlbFile(file);
    expect(bounds).toMatchObject({ heightMeters: 3, pivotGrounded: false, bounds: { min: [0, 10, 0], max: [1, 13, 0] } });
    const blender = await discoverBlenderCli();
    if (!blender.compatible || !blender.binaryPath) return skip();

    const actor = { workspaceDir, inputRelPath, role: "humanoid_actor" as const };
    const normalized = await processActorGlbInWorkspace({
      ...actor, autoRig: true, targetHeightMeters: 1.75, configuredBlenderPath: blender.binaryPath,
    });
    expect(normalized.mode).toBe("blender-normalized");
    expect(normalized.inspection.bounds!.min[1]).toBeCloseTo(0, 3);
    expect(normalized.inspection.bounds!.max[1]).toBeCloseTo(1.75, 3);
    expect(normalized.contract.readyForAnimation).toBe(true);
    expect(Object.keys(normalized.contract.boneMap).sort()).toEqual([...PRESSMAKE_HUMANOID_BONES].sort());
    expect(new Set(Object.values(normalized.contract.boneMap)).size).toBe(36);

    const skinned = await processActorGlbInWorkspace({ ...actor, targetHeightMeters: 2.25 });
    expect(skinned.inspection.bounds!.max[1]).toBeCloseTo(2.25, 3);
    expect(skinned.contract.boneMap).toEqual(normalized.contract.boneMap);
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
  }
}, 60_000);
