import { generateProceduralGlbBuffer, inspectGlbBuffer, type GlbInspectionReport } from "@pressmake/core";
import { describe, expect, it } from "vitest";
import { assertModelSlotFit } from "./model-slot-fit.js";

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
