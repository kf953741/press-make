import { NodeIO } from "@gltf-transform/core";
import { KHRDracoMeshCompression } from "@gltf-transform/extensions";
import { sha256Hex } from "@pressmake/protocol/node";
import { describe, expect, it } from "vitest";
import { inspectGlbBufferAsync } from "./glb.js";
import {
  createConfiguredNodeIO,
  inspectGlbDracoCoverage,
  inspectGlbTextureAudit,
} from "./glb-wasm-optimizer.js";
import { buildSkinnedHumanoidGlb } from "./humanoid-glb.fixture.js";
import {
  buildFourWheelGlb,
  buildFusedWeldedVehicleGlb,
  buildSingleMeshDiscreteWheelVehicleGlb,
  buildWheellessChassisGlb,
} from "./vehicle-glb.fixture.js";
import { separateVehicleWheelsZeroBlender } from "./vehicle-wheel-separation.js";

describe("Zero-Blender discrete connected-component four-wheel vehicle separation", () => {
  it("separates 4 discrete wheels from a single-mesh Draco vehicle while preserving attributes, textures, triangles, and centered pivots", async () => {
    const input = await buildSingleMeshDiscreteWheelVehicleGlb({
      draco: true,
      includeTextures: true,
      includeTangent: true,
      includeVertexColor: true,
    });
    const beforeInspect = await inspectGlbBufferAsync(input, {
      strictGeometry: { maxTriangles: 200_000, maxVertices: 600_000 },
    });
    const beforeTextures = inspectGlbTextureAudit(input);
    expect(beforeInspect.meshCount).toBe(1);
    expect(inspectGlbDracoCoverage(input).fullCoverage).toBe(true);
    expect(beforeTextures.length).toBeGreaterThanOrEqual(1);

    const result = await separateVehicleWheelsZeroBlender(input, { draco: true });
    expect(result.status).toBe("separated");
    expect(result.separated).toBe(true);
    expect(result.wheelNodes).toEqual(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]);
    expect(result.wheelFit.articulated).toBe(true);
    expect(result.wheelFit.source).toBe("separated-wheel-nodes");
    expect(result.wheelFit.confidence).toBeGreaterThanOrEqual(0.7);
    expect(result.wheelFit.wheels).toHaveLength(4);
    expect(result.outputTriangles).toBe(beforeInspect.triangleCount);
    expect(result.maxSurfaceDeviation).toBeLessThan(0.005);

    const outBytes = result.bytes;
    expect(result.wheelFit.glbSha256).toBe(sha256Hex(outBytes));

    // Verify full Draco coverage and identical embedded texture SHA-256
    const afterDraco = inspectGlbDracoCoverage(outBytes);
    expect(afterDraco.fullCoverage).toBe(true);
    const afterTextures = inspectGlbTextureAudit(outBytes);
    expect(afterTextures.map((t) => t.sha256)).toEqual(beforeTextures.map((t) => t.sha256));

    // Verify decoded scene graph: 4 named wheel nodes with centered local pivots & preserved attributes
    const { io } = await createConfiguredNodeIO(false);
    const outDoc = await io.readBinary(outBytes);
    const nodesByName = new Map(outDoc.getRoot().listNodes().map((n) => [n.getName(), n]));
    for (const slot of ["FL", "FR", "RL", "RR"] as const) {
      const wheelName = `Wheel_${slot}`;
      const wheelNode = nodesByName.get(wheelName);
      expect(wheelNode, `Missing separated wheel node ${wheelName}`).toBeDefined();
      const mesh = wheelNode!.getMesh();
      expect(mesh).not.toBeNull();
      const prim = mesh!.listPrimitives()[0]!;
      expect(prim.getAttribute("POSITION")).not.toBeNull();
      expect(prim.getAttribute("NORMAL")).not.toBeNull();
      expect(prim.getAttribute("TEXCOORD_0")).not.toBeNull();
      expect(prim.getAttribute("TANGENT")).not.toBeNull();
      expect(prim.getAttribute("COLOR_0")).not.toBeNull();
      expect(prim.getMaterial()).not.toBeNull();

      // Local vertex positions should be centered around (0, 0, 0) for true axle spin/steer pivots
      const pos = prim.getAttribute("POSITION")!;
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      const v = [0, 0, 0];
      for (let i = 0; i < pos.getCount(); i++) {
        pos.getElement(i, v);
        minX = Math.min(minX, v[0]!); maxX = Math.max(maxX, v[0]!);
        minY = Math.min(minY, v[1]!); maxY = Math.max(maxY, v[1]!);
        minZ = Math.min(minZ, v[2]!); maxZ = Math.max(maxZ, v[2]!);
      }
      expect(Math.abs((minX + maxX) * 0.5)).toBeLessThan(0.02);
      expect(Math.abs((minY + maxY) * 0.5)).toBeLessThan(0.02);
      expect(Math.abs((minZ + maxZ) * 0.5)).toBeLessThan(0.02);

      // Node translation matches actor-local wheelFit center
      const fit = result.wheelFit.wheels.find((w) => w.slot === slot)!;
      const t = wheelNode!.getTranslation();
      expect(t[0]).toBeCloseTo(fit.center[0], 2);
      expect(t[1]).toBeCloseTo(fit.center[1], 2);
      expect(t[2]).toBeCloseTo(fit.center[2], 2);
    }
  }, 30_000);

  it("honestly stops without cutting a welded single-component vehicle and emits actor-local wheelFit", async () => {
    const welded = await buildFusedWeldedVehicleGlb();
    const res = await separateVehicleWheelsZeroBlender(welded);
    expect(res.status).toBe("fused-unseparable");
    expect(res.separated).toBe(false);
    expect(res.bytes.equals(welded)).toBe(true);
    expect(res.wheelNodes).toEqual([]);
    expect(res.wheelFit.articulated).toBe(false);
    expect(res.wheelFit.source).toBe("lower-quadrant-estimate");
    expect(res.wheelFit.glbSha256).toBe(sha256Hex(welded));
    expect(res.wheelFit.wheels).toHaveLength(4);
    for (const w of res.wheelFit.wheels) {
      expect(w.radius).toBeGreaterThan(0.1);
      expect(w.width).toBeGreaterThan(0.1);
      expect(w.axis).toEqual([1, 0, 0]);
    }
  });

  it("honestly rejects irregular non-circular parts or wheel-less chassis without modifying geometry", async () => {
    const chassis = await buildWheellessChassisGlb();
    const res = await separateVehicleWheelsZeroBlender(chassis);
    expect(["fused-unseparable", "rejected-geometry"]).toContain(res.status);
    expect(res.separated).toBe(false);
    expect(res.bytes.equals(chassis)).toBe(true);
    expect(res.wheelFit.articulated).toBe(false);
    expect(res.wheelFit.wheels).toHaveLength(4);
  });

  it("reports already-articulated for an existing four-wheel vehicle and skips skinned meshes", async () => {
    const fourWheel = buildFourWheelGlb();
    const art = await separateVehicleWheelsZeroBlender(fourWheel);
    expect(art.status).toBe("already-articulated");
    expect(art.separated).toBe(false);
    expect(art.bytes.equals(fourWheel)).toBe(true);
    expect(art.wheelNodes).toHaveLength(4);
    expect(art.wheelFit.articulated).toBe(true);
    expect(art.wheelFit.source).toBe("glb-wheel-nodes");
    expect(art.wheelFit.wheels).toHaveLength(4);

    const skinned = buildSkinnedHumanoidGlb();
    const skRes = await separateVehicleWheelsZeroBlender(skinned);
    expect(skRes.status).toBe("skipped-deforming");
    expect(skRes.separated).toBe(false);
    expect(skRes.bytes.equals(skinned)).toBe(true);
    expect(skRes.wheelFit.articulated).toBe(false);

    const io = new NodeIO().registerExtensions([KHRDracoMeshCompression]);
    expect(io).toBeDefined();
  });
});
