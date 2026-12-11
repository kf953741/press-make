import { NodeIO } from "@gltf-transform/core";
import { KHRDracoMeshCompression } from "@gltf-transform/extensions";
import { sha256Hex } from "@pressmake/protocol/node";
import { describe, expect, it } from "vitest";
import { inspectGlbBufferAsync, readGlbDocument, visitGltfPositionBounds } from "./glb.js";
import { createAccessorReader } from "./gltf-accessors.js";
import {
  createConfiguredNodeIO,
  inspectGlbDracoCoverage,
  inspectGlbTextureAudit,
  scopeDracoEncoder,
} from "./glb-wasm-optimizer.js";
import { buildSkinnedHumanoidGlb } from "./humanoid-glb.fixture.js";
import {
  buildFourWheelGlb,
  buildFusedWeldedVehicleGlb,
  buildRealisticF1ArticulatedGlb,
  buildSingleMeshDiscreteWheelVehicleGlb,
  buildWheellessChassisGlb,
} from "./vehicle-glb.fixture.js";
import {
  attachStationaryAxleBridgesToDocument,
  findGlbWheelNodes,
  inspectVehicleWheelAxleConnectivity,
  separateVehicleWheelsZeroBlender,
} from "./vehicle-wheel-separation.js";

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

  it("preserves directed triangles and sampled PBR attributes when baking a mirrored donor into local wheel pivots", async () => {
    const { io } = await createConfiguredNodeIO(false);
    const doc = await io.readBinary(await buildSingleMeshDiscreteWheelVehicleGlb({
      includeTangent: true, includeVertexColor: true, includeTextures: true,
    }));
    const source = doc.getRoot().listNodes().find(node => node.getMesh())!;
    source.setScale([-1, 1, 1]);
    const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0]!;
    scene.addChild(doc.createNode("Wheel_FL"));
    const separated = await separateVehicleWheelsZeroBlender(await io.writeBinary(doc), { draco: true, requireDraco: true });
    expect(separated.status).toBe("separated");
    const after = await io.readBinary(separated.bytes);
    const outputNodes = after.getRoot().listNodes();
    const namesake = outputNodes.find(node => node.getName() === "Wheel_FL")!;
    expect(namesake.getMesh()).toBeNull();
    const attrs = ["POSITION", "TEXCOORD_0", "NORMAL", "TANGENT", "COLOR_0"] as const;
    const sourcePrimitive = source.getMesh()!.listPrimitives()[0]!;
    const expectedAttributes = Array.from({ length: sourcePrimitive.getAttribute("POSITION")!.getCount() }, (_, i) =>
      attrs.flatMap(semantic => {
        const elements: number[] = sourcePrimitive.getAttribute(semantic)!.getElement(i, []);
        if (semantic === "POSITION" || semantic === "NORMAL" || semantic === "TANGENT") elements[0]! *= -1;
        if (semantic === "TANGENT") elements[3]! *= -1;
        return elements;
      }),
    );
    const canonicalTriangle = (a: number, b: number, c: number) => [
      `${a},${b},${c}`, `${b},${c},${a}`, `${c},${a},${b}`,
    ].sort()[0]!;
    const sourceIndices = sourcePrimitive.getIndices()!;
    const expectedTriangles = new Set<string>();
    for (let i = 0; i < sourceIndices.getCount(); i += 3) {
      expectedTriangles.add(canonicalTriangle(sourceIndices.getScalar(i), sourceIndices.getScalar(i + 2), sourceIndices.getScalar(i + 1)));
    }
    for (const index of separated.wheelNodeIndices) {
      const wheel = outputNodes[index]!;
      const [x, y, z] = wheel.getTranslation();
      for (const prim of wheel.getMesh()!.listPrimitives()) {
        const vertexMap = Array.from({ length: prim.getAttribute("POSITION")!.getCount() }, (_, i) => {
          const decoded = attrs.flatMap(semantic => {
            const elements: number[] = prim.getAttribute(semantic)!.getElement(i, []);
            if (semantic === "POSITION") {
              elements[0]! += x;
              elements[1]! += y;
              elements[2]! += z;
            }
            return elements;
          });
          return expectedAttributes.findIndex(candidate => candidate.every((value, j) => Math.abs(value - decoded[j]!) < 0.002));
        });
        expect(vertexMap).not.toContain(-1);
        const index = prim.getIndices()!;
        for (let i = 0; i < index.getCount(); i += 3) {
          const ids = [0, 1, 2].map(delta => vertexMap[index.getScalar(i + delta)]!);
          expect(expectedTriangles.has(canonicalTriangle(ids[0]!, ids[1]!, ids[2]!))).toBe(true);
        }
      }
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

  it("finds non-collapsed wheel bounds on Draco-compressed vehicles with 180-degree Y rotation on parent or wheel nodes", async () => {
    const dracoGlb = await buildRealisticF1ArticulatedGlb({
      draco: true,
      includeTextures: false,
    });
    expect(inspectGlbDracoCoverage(dracoGlb).fullCoverage).toBe(true);

    const { io, dracoEncoder } = await createConfiguredNodeIO(true);
    const encScope = scopeDracoEncoder(dracoEncoder as object);
    io.registerDependencies({ "draco3d.encoder": encScope.binding });
    try {
      // Quaternion with realistic Math.sin(Math.PI/2) / Math.cos(Math.PI/2) float residual (~6.12e-17)
      // that triggers rotated-matrix handling in visitGltfPositionBounds.
      const rotY180: [number, number, number, number] = [0, Math.sin(Math.PI / 2), 0, Math.cos(Math.PI / 2)];

      // Case A: Parent wrapper node rotated 180 deg around Y (facing normalization)
      const parentDoc = await io.readBinary(dracoGlb);
      const parentScene = parentDoc.getRoot().getDefaultScene() ?? parentDoc.getRoot().listScenes()[0]!;
      const rotRoot = parentDoc.createNode("VehicleTurn180").setRotation(rotY180);
      for (const child of [...parentScene.listChildren()]) {
        parentScene.removeChild(child);
        rotRoot.addChild(child);
      }
      parentScene.addChild(rotRoot);
      const parentRotBytes = Buffer.from(await io.writeBinary(parentDoc));
      expect(inspectGlbDracoCoverage(parentRotBytes).fullCoverage).toBe(true);
      const parentInspect = await inspectGlbBufferAsync(parentRotBytes);
      expect(parentInspect.geometryVerified).toBe(true);
      const parentParsed = readGlbDocument(parentRotBytes);
      const parentWheels = findGlbWheelNodes(parentParsed.doc, parentParsed.binary, parentInspect, true);
      expect(parentWheels).toHaveLength(4);
      expect(new Set(parentWheels.map((w) => w.name))).toEqual(new Set(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]));
      for (const w of parentWheels) {
        expect(w.box.max[0] - w.box.min[0]).toBeGreaterThan(0.15);
        expect(w.box.max[1] - w.box.min[1]).toBeGreaterThan(0.25);
        expect(w.box.max[2] - w.box.min[2]).toBeGreaterThan(0.25);
      }

      // Case B: Individual wheel nodes rotated 180 deg around Y (e.g. mirrored hubcaps)
      const wheelDoc = await io.readBinary(dracoGlb);
      for (const name of ["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]) {
        const node = wheelDoc.getRoot().listNodes().find((n) => n.getName() === name)!;
        node.setRotation(rotY180);
      }
      const wheelRotBytes = Buffer.from(await io.writeBinary(wheelDoc));
      expect(inspectGlbDracoCoverage(wheelRotBytes).fullCoverage).toBe(true);
      const wheelInspect = await inspectGlbBufferAsync(wheelRotBytes);
      expect(wheelInspect.geometryVerified).toBe(true);
      const wheelParsed = readGlbDocument(wheelRotBytes);
      const rotatedWheels = findGlbWheelNodes(wheelParsed.doc, wheelParsed.binary, wheelInspect, true);
      expect(rotatedWheels.map((w) => w.name)).toEqual(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]);
      for (const w of rotatedWheels) {
        expect(w.box.max[0] - w.box.min[0]).toBeGreaterThan(0.15);
        expect(w.box.max[1] - w.box.min[1]).toBeGreaterThan(0.25);
        expect(w.box.max[2] - w.box.min[2]).toBeGreaterThan(0.25);
      }
    } finally {
      encScope.release();
    }

    // Case C: createAccessorReader returns undefined for bufferView-less non-sparse (Draco) accessors,
    // and visitGltfPositionBounds falls back to transforming the 8 accessor min/max corners cleanly.
    const dracoOnlyAcc = { type: "VEC3", componentType: 5126, count: 8, min: [-0.15, -0.3, -0.3], max: [0.15, 0.3, 0.3] };
    const reader = createAccessorReader([dracoOnlyAcc], [], [], undefined);
    expect(reader(0, "VEC3")).toBeUndefined();
    const fallbackMin = [Infinity, Infinity, Infinity];
    const fallbackMax = [-Infinity, -Infinity, -Infinity];
    const rotMatrixWithResidual = [-1, 0, -1.2246467991473532e-16, 0, 0, 1, 0, 0, 1.2246467991473532e-16, 0, -1, 0, -0.8, 0.3, -1.2, 1];
    visitGltfPositionBounds(dracoOnlyAcc, rotMatrixWithResidual, () => reader(0, "VEC3"), (x, y, z) => {
      fallbackMin[0] = Math.min(fallbackMin[0]!, x);
      fallbackMin[1] = Math.min(fallbackMin[1]!, y);
      fallbackMin[2] = Math.min(fallbackMin[2]!, z);
      fallbackMax[0] = Math.max(fallbackMax[0]!, x);
      fallbackMax[1] = Math.max(fallbackMax[1]!, y);
      fallbackMax[2] = Math.max(fallbackMax[2]!, z);
    });
    expect(fallbackMax[0]! - fallbackMin[0]!).toBeCloseTo(0.3, 4);
    expect(fallbackMax[1]! - fallbackMin[1]!).toBeCloseTo(0.6, 4);
    expect(fallbackMax[2]! - fallbackMin[2]!).toBeCloseTo(0.6, 4);
  }, 30_000);

  it("detects floating wheel gaps and synthesizes stationary axle + caliper bridges extending into every wheel hub center", async () => {
    const input = await buildSingleMeshDiscreteWheelVehicleGlb({
      draco: true,
      includeTextures: true,
    });
    const { io } = await createConfiguredNodeIO(false);
    // Narrow the chassis mesh in X so separated wheels have an exposed air gap between body and inner tire face.
    const rawDoc = await io.readBinary(input);
    const sepBase = await separateVehicleWheelsZeroBlender(input, { draco: false });
    expect(sepBase.status).toBe("separated");

    const narrowDoc = await io.readBinary(sepBase.bytes);
    const wheelNameSet = new Set(sepBase.wheelNodes);
    for (const node of narrowDoc.getRoot().listNodes()) {
      if (wheelNameSet.has(node.getName()) || !node.getMesh()) continue;
      for (const prim of node.getMesh()!.listPrimitives()) {
        const pos = prim.getAttribute("POSITION");
        if (!pos) continue;
        const arr = pos.getArray() as Float32Array;
        for (let i = 0; i < arr.length; i += 3) {
          arr[i] = arr[i]! * 0.45;
        }
        pos.setArray(arr);
      }
    }

    const wheelSpecs = sepBase.wheelFit.wheels.map((w) => ({
      slot: w.slot as "FL" | "FR" | "RL" | "RR",
      center: w.center,
      radius: w.radius,
      width: w.width,
    }));

    const beforeConn = inspectVehicleWheelAxleConnectivity(narrowDoc, wheelSpecs);
    expect(beforeConn.hasFloatingWheels).toBe(true);
    expect(beforeConn.floatingSlots).toEqual(expect.arrayContaining(["FL", "FR", "RL", "RR"]));
    for (const entry of beforeConn.wheels) {
      expect(entry.floating).toBe(true);
      expect(entry.gapMeters).toBeGreaterThan(0.05);
    }

    const bridge = attachStationaryAxleBridgesToDocument(narrowDoc, { wheels: wheelSpecs });
    expect(bridge.attached).toBe(true);
    expect(bridge.addedTriangles).toBeGreaterThan(100);
    expect(bridge.bridgedSlots).toEqual(expect.arrayContaining(["FL", "FR", "RL", "RR"]));

    // After attaching stationary axle bridges, every wheel hub center is solidly connected with 0 air gap.
    const afterConn = inspectVehicleWheelAxleConnectivity(narrowDoc, wheelSpecs);
    expect(afterConn.hasFloatingWheels).toBe(false);
    expect(afterConn.floatingSlots).toEqual([]);
    for (const entry of afterConn.wheels) {
      expect(entry.floating).toBe(false);
      expect(entry.gapMeters).toBe(0);
      // Verify the stationary through-axle reaches all the way to the wheel hub center
      expect(Math.abs(entry.nearestChassisX!)).toBeGreaterThanOrEqual(Math.abs(entry.hubCenterX) - 0.01);
    }

    // Verify Draco round-trip and that findGlbWheelNodes still detects exactly the 4 wheel nodes (bridges stay stationary).
    const bridgedGlb = Buffer.from(await io.writeBinary(narrowDoc));
    const inspectBridged = await inspectGlbBufferAsync(bridgedGlb);
    const parsedBridged = readGlbDocument(bridgedGlb);
    const detectedWheels = findGlbWheelNodes(parsedBridged.doc, parsedBridged.binary, inspectBridged, true);
    expect(detectedWheels).toHaveLength(4);
    expect(new Set(detectedWheels.map((w) => w.name))).toEqual(new Set(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]));

    // Also test end-to-end separateVehicleWheelsZeroBlender({ bridgeDisconnectedAxles: true }) on a narrow-chassis single-mesh vehicle.
    const singleMeshNarrow = rawDoc;
    const singleNode = singleMeshNarrow.getRoot().listNodes().find((n) => n.getMesh())!;
    const singlePos = singleNode.getMesh()!.listPrimitives()[0]!.getAttribute("POSITION")!;
    const singleArr = singlePos.getArray() as Float32Array;
    for (let i = 0; i < singleArr.length; i += 3) {
      // Narrow only body vertices near center (leave outer wheels untouched)
      if (Math.abs(singleArr[i]!) < 0.72) singleArr[i] = singleArr[i]! * 0.5;
    }
    singlePos.setArray(singleArr);
    singleMeshNarrow.disposeExtension("KHR_draco_mesh_compression");
    const singleNarrowBytes = Buffer.from(await io.writeBinary(singleMeshNarrow));
    const autoBridged = await separateVehicleWheelsZeroBlender(singleNarrowBytes, {
      draco: true,
      requireDraco: true,
      bridgeDisconnectedAxles: true,
    });
    expect(autoBridged.status).toBe("separated");
    expect(autoBridged.separated).toBe(true);
    expect(autoBridged.addedBridgeTriangles ?? 0).toBeGreaterThan(100);
    expect(autoBridged.bridgedWheelSlots).toEqual(expect.arrayContaining(["FL", "FR", "RL", "RR"]));
    expect(autoBridged.outputTriangles).toBe(autoBridged.inputTriangles + (autoBridged.addedBridgeTriangles ?? 0));
    expect(inspectGlbDracoCoverage(autoBridged.bytes).fullCoverage).toBe(true);
    const finalDoc = await io.readBinary(autoBridged.bytes);
    const finalConn = inspectVehicleWheelAxleConnectivity(
      finalDoc,
      autoBridged.wheelFit.wheels.map((w) => ({
        slot: w.slot as "FL" | "FR" | "RL" | "RR",
        center: w.center,
        radius: w.radius,
        width: w.width,
      })),
    );
    expect(finalConn.hasFloatingWheels).toBe(false);
  }, 30_000);
});
