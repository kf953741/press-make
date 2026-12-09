import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildMinimalValidGlb,
  discoverBlenderCli,
  inspectGlbBufferAsync,
  inspectGlbFile,
  inspectGlbRigMetadata,
  processActorGlbInWorkspace,
} from "@pressmake/core";
import { withGlbFixtureDocument } from "@pressmake/core/test-fixtures";
import { PRESSMAKE_HUMANOID_BONES } from "@pressmake/three-runtime/rig";
import { expect, it } from "vitest";
import { adaptLocalModelForSlotIfNeeded } from "./host/asset-ops.js";

interface VehicleFixturesModule {
  buildRealisticF1ArticulatedGlb: (opts?: { draco?: boolean; targetTriangles?: number; includeTextures?: boolean }) => Promise<Buffer>;
  buildSingleMeshDiscreteWheelVehicleGlb: (opts?: { draco?: boolean; includeTextures?: boolean; includeTangent?: boolean; includeVertexColor?: boolean }) => Promise<Buffer>;
  buildFusedWeldedVehicleGlb: (opts?: { draco?: boolean }) => Promise<Buffer>;
}

async function loadVehicleFixtures(): Promise<VehicleFixturesModule> {
  const modUrl = new URL("../../core/dist/vehicle-glb.fixture.js", import.meta.url).href;
  return (await import(modUrl)) as VehicleFixturesModule;
}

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

it("adopts vehicle slot replacements zero-Blender via discrete 4-wheel separation and rejects welded replacements honestly", async () => {
  const {
    buildRealisticF1ArticulatedGlb,
    buildSingleMeshDiscreteWheelVehicleGlb,
    buildFusedWeldedVehicleGlb,
  } = await loadVehicleFixtures();

  const beforeArticulated = await buildRealisticF1ArticulatedGlb({
    draco: true,
    targetTriangles: 2_400,
    includeTextures: false,
  });
  const discreteSingleMesh = await buildSingleMeshDiscreteWheelVehicleGlb({
    draco: true,
    includeTextures: true,
    includeTangent: true,
    includeVertexColor: true,
  });

  // Replacing an articulated 4-wheel vehicle slot with a single-mesh GLB containing 4 discrete wheel components
  // runs zero-Blender connected-component separation and succeeds with 4 real wheels + honest contract!
  const adapted = await adaptLocalModelForSlotIfNeeded({
    slot: {
      slotId: "hero-f1-car",
      label: "F1 主角赛车",
      adoptedPath: "assets/models/hero-f1.glb",
    },
    beforeBytes: beforeArticulated,
    afterBytes: discreteSingleMesh,
    maxFileBytes: 12 * 1024 * 1024,
  });
  expect(adapted.contract).not.toBeNull();
  expect(adapted.contract!.role).toBe("vehicle_prop");
  expect(adapted.contract!.readyForAnimation).toBe(true);
  expect(adapted.contract!.rigStatus).toBe("articulated-wheels");
  expect(adapted.contract!.wheelNodes).toEqual(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]);
  const adaptedInspect = await inspectGlbBufferAsync(adapted.bytes);
  expect(inspectGlbRigMetadata(adapted.bytes, "vehicle_prop", adaptedInspect).wheelNodes).toHaveLength(4);

  // Replacing the same 4-wheel slot with a truly welded single-component vehicle MUST still reject honestly!
  const welded = await buildFusedWeldedVehicleGlb({ draco: true });
  await expect(
    adaptLocalModelForSlotIfNeeded({
      slot: {
        slotId: "hero-f1-car",
        label: "F1 主角赛车",
        adoptedPath: "assets/models/hero-f1.glb",
      },
      beforeBytes: beforeArticulated,
      afterBytes: welded,
      maxFileBytes: 12 * 1024 * 1024,
    }),
  ).rejects.toThrow("新模型缺少原车辆所需的独立车轮");
}, 45_000);
