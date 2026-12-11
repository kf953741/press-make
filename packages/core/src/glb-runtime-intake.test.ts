import { buildFourWheelGlb, buildRealisticF1ArticulatedGlb } from "./vehicle-glb.fixture.js";
import { NodeIO } from "@gltf-transform/core";
import { buildAnimatedSkinnedHumanoidGlb, buildSkinnedHumanoidGlb, buildVoxa52BoneHumanoidGlb } from "./humanoid-glb.fixture.js";
import { expect, it } from "vitest";
import { assessGlbRuntimeIntake, resolveActorPipelineBudget } from "./glb-runtime-intake.js";
import { buildMinimalValidGlb, readGlbDocument } from "./glb.js";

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

it("admits an articulated test platform and a separate skinned humanoid fixture for scene review", () => {
  const kart = buildFourWheelGlb();
  const humanoid = buildSkinnedHumanoidGlb();
  expect(assessGlbRuntimeIntake(kart, { profile: "articulated-vehicle" })).toMatchObject({
    status: "eligible-for-scene-review", actual: { wheelNodes: 4 }, sceneReviewRequired: true,
  });
  const result = assessGlbRuntimeIntake(humanoid, { profile: "animated-humanoid" });
  expect(result.actual).toMatchObject({ hasUsableHumanoidRig: true, jointCount: 36 });
  expect(result.issues).not.toContain("missing-humanoid-rig");
  expect(result.sceneReviewRequired).toBe(true);
});

function buildSymmetricVehicleGlb(wheels: ReadonlyArray<{ name: string; x: number; z: number }>): Buffer {
  const base = buildFourWheelGlb();
  const { doc, binary } = readGlbDocument(base);
  const bodyNode = (doc.nodes as Array<Record<string, unknown>>)[0]!;
  const wheelNodeTemplate = (doc.nodes as Array<Record<string, unknown>>)[1]!;
  const nodes: Array<Record<string, unknown>> = [
    bodyNode,
    ...wheels.map((w) => ({
      ...wheelNodeTemplate,
      name: w.name,
      translation: [w.x, 0.22, w.z],
    })),
  ];
  doc.nodes = nodes;
  doc.scenes = [{ nodes: nodes.map((_, i) => i) }];
  const jsonBuf = Buffer.from(JSON.stringify(doc), "utf8");
  const jsonPad = Buffer.alloc((4 - (jsonBuf.length % 4)) % 4, 0x20);
  const jsonChunk = Buffer.concat([jsonBuf, jsonPad]);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + jsonChunk.length + 8 + binary!.length, 8);
  header.writeUInt32LE(jsonChunk.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binary!.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonChunk, binHeader, binary!]);
}

it("accepts 2-wheel motorcycles and 6/8-wheel trucks while rejecting 1-wheel and 3-wheel rigs", () => {
  const moto = buildSymmetricVehicleGlb([
    { name: "wheel_front", x: 0, z: -0.95 },
    { name: "wheel_rear", x: 0, z: 0.95 },
  ]);
  expect(assessGlbRuntimeIntake(moto, { profile: "articulated-vehicle" })).toMatchObject({
    status: "eligible-for-scene-review",
    issues: [],
    actual: { wheelNodes: 2 },
  });

  const truck6 = buildSymmetricVehicleGlb([
    { name: "wheel_fl", x: -0.92, z: -1.1 },
    { name: "wheel_fr", x: 0.92, z: -1.1 },
    { name: "wheel_ml", x: -0.92, z: 0.0 },
    { name: "wheel_mr", x: 0.92, z: 0.0 },
    { name: "wheel_rl", x: -0.92, z: 1.1 },
    { name: "wheel_rr", x: 0.92, z: 1.1 },
  ]);
  expect(assessGlbRuntimeIntake(truck6, { profile: "articulated-vehicle" })).toMatchObject({
    status: "eligible-for-scene-review",
    issues: [],
    actual: { wheelNodes: 6 },
  });

  const truck8 = buildSymmetricVehicleGlb([
    { name: "wheel_1l", x: -0.92, z: -1.2 },
    { name: "wheel_1r", x: 0.92, z: -1.2 },
    { name: "wheel_2l", x: -0.92, z: -0.4 },
    { name: "wheel_2r", x: 0.92, z: -0.4 },
    { name: "wheel_3l", x: -0.92, z: 0.4 },
    { name: "wheel_3r", x: 0.92, z: 0.4 },
    { name: "wheel_4l", x: -0.92, z: 1.2 },
    { name: "wheel_4r", x: 0.92, z: 1.2 },
  ]);
  expect(assessGlbRuntimeIntake(truck8, { profile: "articulated-vehicle" })).toMatchObject({
    status: "eligible-for-scene-review",
    issues: [],
    actual: { wheelNodes: 8 },
  });

  const oneWheel = buildSymmetricVehicleGlb([{ name: "wheel_front", x: 0, z: -0.95 }]);
  expect(assessGlbRuntimeIntake(oneWheel, { profile: "articulated-vehicle" })).toMatchObject({
    status: "source-only",
    issues: ["missing-independent-wheels"],
  });

  const threeWheels = buildSymmetricVehicleGlb([
    { name: "wheel_fl", x: -0.92, z: -0.99 },
    { name: "wheel_fr", x: 0.92, z: -0.99 },
    { name: "wheel_rl", x: -0.92, z: 0.99 },
  ]);
  expect(assessGlbRuntimeIntake(threeWheels, { profile: "articulated-vehicle" })).toMatchObject({
    status: "source-only",
    issues: ["missing-independent-wheels"],
  });
});

it("reports animationReadiness diagnostics distinguishing static, rigged-no-clips, and clips-ready GLBs", () => {
  const staticGlb = buildMinimalValidGlb({ triangles: 120 });
  expect(assessGlbRuntimeIntake(staticGlb).actual.animationReadiness).toBe("static");

  const riggedNoClips = buildSkinnedHumanoidGlb();
  expect(assessGlbRuntimeIntake(riggedNoClips, { profile: "animated-humanoid" }).actual).toMatchObject({
    hasUsableHumanoidRig: true,
    animationClips: 0,
    animationReadiness: "rigged-no-clips",
  });

  const animatedHumanoid = buildAnimatedSkinnedHumanoidGlb();
  expect(assessGlbRuntimeIntake(animatedHumanoid, { profile: "animated-humanoid" })).toMatchObject({
    status: "eligible-for-scene-review",
    issues: [],
    actual: {
      hasUsableHumanoidRig: true,
      animationClips: 2,
      animationReadiness: "clips",
    },
  });
});

it("does not advertise empty clips or accept skin weights the renderer would silently ignore", async () => {
  const io = new NodeIO();
  const source = buildAnimatedSkinnedHumanoidGlb();
  const withoutClips = await io.readBinary(source);
  for (const animation of withoutClips.getRoot().listAnimations()) {
    for (const channel of animation.listChannels()) channel.getSampler()!.getInput()!.setArray(new Float32Array([0]));
  }
  const invalidClips = assessGlbRuntimeIntake(Buffer.from(await io.writeBinary(withoutClips)), { profile: "animated-humanoid" });
  expect(invalidClips.actual.animationReadiness).toBe("rigged-no-clips");

  const doc = await io.readBinary(source);
  const primitive = doc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
  const weights = primitive.getAttribute("WEIGHTS_0")!;
  const extraWeights = new Float32Array(weights.getCount() * 4);
  for (let i = 0; i < weights.getCount(); i++) {
    weights.setElement(i, weights.getElement(i, []).map((value) => value * 0.8));
    extraWeights[4 * i] = 0.2;
  }
  const buffer = doc.getRoot().listBuffers()[0]!;
  primitive.setAttribute("JOINTS_1", doc.createAccessor("extra joints", buffer).setType("VEC4").setArray(new Uint16Array(extraWeights.length)));
  primitive.setAttribute("WEIGHTS_1", doc.createAccessor("extra weights", buffer).setType("VEC4").setArray(extraWeights));
  const result = assessGlbRuntimeIntake(Buffer.from(await io.writeBinary(doc)), { profile: "animated-humanoid" });
  expect(result.status).toBe("source-only");
  expect(result.issues).toContain("unsupported-skinning-influences");

  for (const node of doc.getRoot().listNodes()) node.setSkin(null);
  const unbound = assessGlbRuntimeIntake(Buffer.from(await io.writeBinary(doc)));
  expect(unbound.status).toBe("source-only");
  expect(unbound.issues).toContain("invalid-skinning");
});

it("resolves unified 50K standard / 100K hero / 2K texture budgets without overriding explicit user caps", async () => {
  const heroVehicle = resolveActorPipelineBudget({
    role: "vehicle_prop",
    budgetTier: "hero",
    outputPath: "assets/models/f1_car.glb",
  });
  expect(heroVehicle).toMatchObject({
    role: "vehicle_prop",
    budgetTier: "hero",
    assetTier: "hero",
    maxTriangles: 100_000,
    maxTextureDimension: 2048,
    maxBytes: 12 * 1024 * 1024,
    draco: true,
    textureEncoding: "preserve",
  });

  const standardProp = resolveActorPipelineBudget({
    role: "environment_prop",
    outputPath: "assets/models/tire_barrier.glb",
  });
  expect(standardProp).toMatchObject({
    role: "environment_prop",
    budgetTier: "environment_prop",
    assetTier: "standard",
    maxTriangles: 50_000,
    maxTextureDimension: 2048,
    maxBytes: 8 * 1024 * 1024,
    draco: true,
  });

  const explicitCap = resolveActorPipelineBudget({
    role: "vehicle_prop",
    budgetTier: "hero",
    maxTriangles: 22_000,
    maxTextureDimension: 1024,
    draco: false,
  });
  expect(explicitCap).toMatchObject({
    maxTriangles: 22_000,
    maxTextureDimension: 1024,
    draco: false,
    explicitTriangles: true,
    explicitTextureDimension: true,
    explicitDraco: true,
  });

  const f1Ok = await buildRealisticF1ArticulatedGlb({
    targetTriangles: 6_000,
    textureSize: 2048,
    includeTextures: true,
    draco: false,
  });
  const intakeHeroOk = assessGlbRuntimeIntake(Buffer.from(f1Ok), {
    profile: "articulated-vehicle",
    role: "vehicle_prop",
    budgetTier: "hero",
  });
  expect(intakeHeroOk.status).toBe("eligible-for-scene-review");
  expect(intakeHeroOk.budget).toEqual({
    triangles: 100_000,
    bytes: 12 * 1024 * 1024,
    maxTextureDimension: 2048,
  });

  const intake1kCap = assessGlbRuntimeIntake(Buffer.from(f1Ok), {
    profile: "articulated-vehicle",
    role: "vehicle_prop",
    budgetTier: "hero",
    maxTextureDimension: 1024,
  });
  expect(intake1kCap.status).toBe("source-only");
  expect(intake1kCap.issues).toContain("texture-dimension-budget");
});

it("admits valid Voxa3D 52-bone (`bone_0..bone_51`) animated humanoids with coverage=1 and rejects broken 52-bone topology", () => {
  const voxaValid = buildVoxa52BoneHumanoidGlb({ includeAnimations: true });
  const admitted = assessGlbRuntimeIntake(voxaValid, {
    profile: "animated-humanoid",
    role: "humanoid_actor",
    budgetTier: "hero",
  });
  expect(admitted).toMatchObject({
    status: "eligible-for-scene-review",
    issues: [],
    actual: {
      hasUsableHumanoidRig: true,
      mappedHumanoidCoverage: 1,
      jointCount: 52,
      animationClips: 2,
      animationReadiness: "clips",
    },
  });

  const voxaCorrupt = buildVoxa52BoneHumanoidGlb({ corruptParentEdge: true });
  const rejected = assessGlbRuntimeIntake(voxaCorrupt, {
    profile: "animated-humanoid",
    role: "humanoid_actor",
  });
  expect(rejected).toMatchObject({
    status: "source-only",
    issues: ["missing-humanoid-rig"],
    actual: {
      hasUsableHumanoidRig: false,
      mappedHumanoidCoverage: 0,
    },
  });
});
