import {
  generateProceduralGlbBuffer,
  inspectGlbBuffer,
  optimizeGlbZeroBlender,
  type GlbInspectionReport,
} from "@pressmake/core";
import { describe, expect, it } from "vitest";
import {
  MAX_SLOT_MODEL_TRIANGLES,
  ModelSlotFitError,
  assertModelSlotFit,
  evaluateModelSlotFit,
  evaluateModelSlotFitFromBuffers,
  inferModelSlotFitCategory,
} from "./model-slot-fit.js";

function prop(scale: number, primaryHex = "#338899"): GlbInspectionReport {
  return inspectGlbBuffer(generateProceduralGlbBuffer({ preset: "crate", scale, primaryHex }).glbBuffer);
}

describe("local static GLB slot preflight", () => {
  it("accepts an actual GLB with matching dimensions and a different surface", () => {
    expect(() => assertModelSlotFit(prop(1), prop(1, "#FF9933"))).not.toThrow();
  });

  it("rejects an actual oversize GLB and a same-size GLB that's far from its intended origin", () => {
    const old = prop(1);
    expect(() => assertModelSlotFit(old, prop(3))).toThrow(/尺寸或原点/);
    const shifted = { ...old, bounds: structuredClone(old.bounds)! };
    shifted.bounds.min[0] += 30;
    shifted.bounds.max[0] += 30;
    expect(() => assertModelSlotFit(old, shifted)).toThrow(/尺寸或原点/);
  });

  it("keeps rigged and externally referenced files out of the static swap path", () => {
    const old = prop(1);
    expect(() => assertModelSlotFit(old, { ...old, selfContained: false })).toThrow(/自包含/);
    expect(() => assertModelSlotFit({ ...old, skinCount: 1 }, old)).toThrow(/骨骼/);
    expect(() => assertModelSlotFit(old, { ...old, animationCount: 1 })).toThrow(/动画/);
  });

  it("rejects vertical floating or minor-axis inflation on wide flat props", () => {
    const base = prop(1);
    const flatBefore: GlbInspectionReport = {
      ...base,
      bounds: { min: [-5, 0, -1], max: [5, 0.2, 1], size: [10, 0.2, 2] },
    };
    const floatingAfter: GlbInspectionReport = {
      ...base,
      bounds: { min: [-5, 1.0, -1], max: [5, 1.2, 1], size: [10, 0.2, 2] },
    };
    const inflatedAfter: GlbInspectionReport = {
      ...base,
      bounds: { min: [-5, 0, -1], max: [5, 0.8, 1], size: [10, 0.8, 2] },
    };
    expect(() => assertModelSlotFit(flatBefore, floatingAfter)).toThrow(/尺寸或原点/);
    expect(() => assertModelSlotFit(flatBefore, inflatedAfter)).toThrow(/尺寸或原点/);
  });
});

describe("character vs static-prop slot fit and adaptable normalization/rig routing (P1-4)", () => {
  const base = prop(1);

  // Exact real measurements from Starfall Rift Voxa 3D heroes:
  const normBlue: GlbInspectionReport = {
    ...base,
    heightMeters: 2.35,
    pivotGrounded: true,
    bounds: { min: [-0.83, 0, -0.614], max: [0.83, 2.35, 0.614], size: [1.66, 2.35, 1.228] },
  };
  const normRedWideWingspan: GlbInspectionReport = {
    ...base,
    heightMeters: 2.35,
    pivotGrounded: true,
    bounds: { min: [-1.066, 0, -0.554], max: [1.066, 2.35, 0.554], size: [2.132, 2.35, 1.108] },
  };
  const rawVoxaBlue: GlbInspectionReport = {
    ...base,
    heightMeters: 0.1497,
    pivotGrounded: false,
    bounds: { min: [-0.0528, -0.0751, -0.0391], max: [0.0529, 0.0746, 0.0391], size: [0.1057, 0.1497, 0.0782] },
  };
  const riggedBlue: GlbInspectionReport = {
    ...normBlue,
    skinCount: 1,
    jointCount: 36,
    hasSkinningAttributes: true,
    humanoidRigCoverage: 1,
  };

  it("classifies character slots vs rigid static-prop slots accurately", () => {
    expect(inferModelSlotFitCategory({ slotId: "hero-astral-blade" })).toBe("character");
    expect(inferModelSlotFitCategory({ slotId: "enemy-crimson-valkyrie" })).toBe("character");
    expect(inferModelSlotFitCategory({ slotId: "boss-guardian" })).toBe("character");
    expect(inferModelSlotFitCategory({ slotId: "slot-01", slotLabel: "主角英雄模型" })).toBe("character");
    expect(inferModelSlotFitCategory({ slotId: "hero-prop" })).toBe("static-prop");
    expect(inferModelSlotFitCategory({ slotId: "crate-collider" })).toBe("static-prop");
    expect(inferModelSlotFitCategory({ slotId: "crate-collider", category: "character" })).toBe("character");
  });

  it("allows same-height character swaps with >25% wider X/Z weapon/cloak wingspan (normBlue -> normRed)", () => {
    const report = evaluateModelSlotFit(normBlue, normRedWideWingspan, { slotId: "hero-astral-blade" });
    expect(report).toMatchObject({
      ok: true,
      status: "ok",
      category: "character",
      needsNormalization: false,
      needsActorRigAdapt: false,
    });
    expect(() => assertModelSlotFit(normBlue, normRedWideWingspan, { slotId: "hero-astral-blade" })).not.toThrow();
    expect(() => assertModelSlotFit(normBlue, normRedWideWingspan, { category: "character" })).not.toThrow();
  });

  it("marks raw small ungrounded Voxa GLB as adaptable with needsNormalization instead of a dead-end hard rejection", () => {
    const report = evaluateModelSlotFit(normBlue, rawVoxaBlue, { slotId: "hero-astral-blade" });
    expect(report).toMatchObject({
      ok: false,
      status: "adaptable",
      category: "character",
      needsNormalization: true,
      needsActorRigAdapt: false,
      targetHeightMeters: 2.35,
      recommendedActorRole: "humanoid_actor",
    });

    // Callers supporting automatic normalization can opt into allowAdaptable and receive the structured plan.
    expect(
      assertModelSlotFit(normBlue, rawVoxaBlue, { slotId: "hero-astral-blade", allowAdaptable: true }),
    ).toEqual(report);

    // Default strict call throws a structured ModelSlotFitError carrying needsNormalization=true.
    let caught: unknown;
    try {
      assertModelSlotFit(normBlue, rawVoxaBlue, { slotId: "hero-astral-blade" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ModelSlotFitError);
    expect((caught as ModelSlotFitError).report.needsNormalization).toBe(true);
    expect((caught as ModelSlotFitError).report.status).toBe("adaptable");
  });

  it("returns structured needsActorRigAdapt guidance for rigged/animated GLBs instead of opaque hard rejection", () => {
    const report = evaluateModelSlotFit(normBlue, riggedBlue, { slotId: "hero-astral-blade" });
    expect(report).toMatchObject({
      ok: false,
      status: "adaptable",
      category: "character",
      needsNormalization: false,
      needsActorRigAdapt: true,
      targetHeightMeters: 2.35,
      recommendedActorRole: "humanoid_actor",
    });
    expect(report.reason).toContain("包含骨骼或动画");
    expect(report.reasons).toContain("rigged_actor_requires_adapt");

    expect(
      assertModelSlotFit(normBlue, riggedBlue, { slotId: "hero-astral-blade", allowAdaptable: true }),
    ).toEqual(report);
  });

  it("still hard-rejects corrupt, empty, non-self-contained, or extremely malformed models even with allowAdaptable=true", () => {
    const broken: GlbInspectionReport = { ...normBlue, valid: false };
    const emptyMesh: GlbInspectionReport = { ...normBlue, triangleCount: 0 };
    const externalRefs: GlbInspectionReport = { ...normBlue, selfContained: false };
    const pancakeMalformed: GlbInspectionReport = {
      ...normBlue,
      heightMeters: 0.1,
      bounds: { min: [-5, 0, -5], max: [5, 0.1, 5], size: [10, 0.1, 10] },
    };
    const zeroHeight: GlbInspectionReport = {
      ...normBlue,
      heightMeters: 0,
      bounds: { min: [-1, 0, -1], max: [1, 0, 1], size: [2, 0, 2] },
    };

    for (const bad of [broken, emptyMesh, externalRefs, pancakeMalformed, zeroHeight]) {
      const res = evaluateModelSlotFit(normBlue, bad, { slotId: "hero-astral-blade" });
      expect(res.status).toBe("rejected");
      expect(res.needsNormalization).toBe(false);
      expect(res.needsActorRigAdapt).toBe(false);
      expect(() =>
        assertModelSlotFit(normBlue, bad, { slotId: "hero-astral-blade", allowAdaptable: true }),
      ).toThrow(ModelSlotFitError);
    }
  });

  it("verifies real Draco-compressed GLBs via evaluateModelSlotFitFromBuffers with strictGeometry", async () => {
    const beforeBuf = generateProceduralGlbBuffer({ preset: "crate", scale: 1 }).glbBuffer;
    const rawAfter = generateProceduralGlbBuffer({ preset: "crate", scale: 1, primaryHex: "#FF9933" }).glbBuffer;
    const dracoAfter = await optimizeGlbZeroBlender(rawAfter, { targetPolycount: 50_000, draco: true });
    expect(dracoAfter.dracoEncoded).toBe(true);

    const direct = await evaluateModelSlotFitFromBuffers(beforeBuf, dracoAfter.bytes, {
      slotId: "hero-astral-blade",
      strictGeometry: { maxTriangles: MAX_SLOT_MODEL_TRIANGLES, maxVertices: MAX_SLOT_MODEL_TRIANGLES * 3 },
    });
    expect(direct.after.geometryVerified).toBe(true);
    expect(direct.after.extensionsUsed).toContain("KHR_draco_mesh_compression");
    expect(direct.report.status).toBe("ok");

    // Small Draco model (0.2m) against 1m hero slot -> adaptable with needsNormalization=true (NOT rejected!)
    const smallDraco = await optimizeGlbZeroBlender(
      generateProceduralGlbBuffer({ preset: "crate", scale: 0.2 }).glbBuffer,
      { targetPolycount: 50_000, draco: true },
    );
    const adaptable = await evaluateModelSlotFitFromBuffers(beforeBuf, smallDraco.bytes, {
      slotId: "hero-astral-blade",
      strictGeometry: { maxTriangles: MAX_SLOT_MODEL_TRIANGLES, maxVertices: MAX_SLOT_MODEL_TRIANGLES * 3 },
    });
    expect(adaptable.after.geometryVerified).toBe(true);
    expect(adaptable.report.status).toBe("adaptable");
    expect(adaptable.report.needsNormalization).toBe(true);
  });
});
