import { describe, expect, it } from "vitest";
import {
  assessGlbRuntimeIntakeAsync,
  buildActorContractFromInspection,
  inspectGlbBufferAsync,
  inspectGlbRigMetadata,
  optimizeGlbZeroBlender,
  resolveIndexedHumanoid52BoneMap,
  VOXA_HUMANOID_52_BONE_COUNT,
  VOXA_HUMANOID_52_EXPECTED_PARENT,
  type IndexedHumanoidBoneNodeInput,
} from "./index.js";
import { buildVoxa52BoneHumanoidGlb } from "./humanoid-glb.fixture.js";

function makeVoxa52NodeInputs(opts?: {
  mirrorSides?: boolean;
  facingNegZ?: boolean;
  rotate180Y?: boolean;
  zUp?: boolean;
  zeroToesZ?: boolean;
}): IndexedHumanoidBoneNodeInput[] {
  const sx = opts?.mirrorSides ? -1 : 1;
  const toeDz = opts?.zeroToesZ ? 0 : (opts?.facingNegZ ? -0.14 : 0.14);

  const worldPos: Array<[number, number, number]> = new Array(VOXA_HUMANOID_52_BONE_COUNT);
  worldPos[0] = [0, 0.92, 0];
  worldPos[1] = [0, 1.05, 0];
  worldPos[2] = [0, 1.20, 0];
  worldPos[3] = [0, 1.36, 0];
  worldPos[4] = [0, 1.50, 0];
  worldPos[5] = [0, 1.64, 0];

  const fillArm = (base: number, sign: number) => {
    worldPos[base] = [sign * 0.09, 1.42, 0];
    worldPos[base + 1] = [sign * 0.20, 1.40, 0];
    worldPos[base + 2] = [sign * 0.44, 1.38, 0];
    worldPos[base + 3] = [sign * 0.68, 1.36, 0];
    for (let f = 0; f < 5; f++) {
      const b = base + 4 + f * 3;
      const z = 0.03 - f * 0.015;
      worldPos[b] = [sign * 0.72, 1.36, z];
      worldPos[b + 1] = [sign * 0.75, 1.355, z];
      worldPos[b + 2] = [sign * 0.78, 1.35, z];
    }
  };
  fillArm(6, sx);
  fillArm(25, -sx);

  const fillLeg = (base: number, sign: number) => {
    worldPos[base] = [sign * 0.11, 0.88, 0];
    worldPos[base + 1] = [sign * 0.11, 0.48, 0];
    worldPos[base + 2] = [sign * 0.11, 0.08, 0];
    worldPos[base + 3] = [sign * 0.11, 0.02, toeDz];
  };
  fillLeg(44, sx);
  fillLeg(48, -sx);

  const nodes: IndexedHumanoidBoneNodeInput[] = [];
  // Optional Armature root at index 0
  const rootRot: [number, number, number, number] = opts?.rotate180Y
    ? [0, 1, 0, 0]
    : opts?.zUp
      ? [Math.SQRT1_2, 0, 0, Math.SQRT1_2]
      : [0, 0, 0, 1];
  nodes.push({
    name: "Armature",
    parentIndex: null,
    rotation: rootRot,
    isJoint: false,
  });

  for (let i = 0; i < VOXA_HUMANOID_52_BONE_COUNT; i++) {
    const p = VOXA_HUMANOID_52_EXPECTED_PARENT[i]!;
    const pos = worldPos[i]!;
    const parentPos = p >= 0 ? worldPos[p]! : [0, 0, 0];
    nodes.push({
      name: `bone_${i}`,
      parentIndex: p >= 0 ? p + 1 : 0,
      translation: [pos[0] - parentPos[0]!, pos[1] - parentPos[1]!, pos[2] - parentPos[2]!],
      isJoint: true,
    });
  }
  return nodes;
}

describe("Voxa3D 52-bone (`bone_0..bone_51`) strict topology recognizer & GLB pipeline integration", () => {
  it("maps all 22 core humanoid roles accurately and resolves left/right across +Z, mirrored, 180deg-rotated, -Z-facing, and Z-up orientations", () => {
    // 1. Standard glTF (+Y up, +Z forward, Side A at +X = Left, Side B at -X = Right)
    const std = resolveIndexedHumanoid52BoneMap(makeVoxa52NodeInputs());
    expect(std.size).toBe(22);
    expect(std.get("bone_0")).toBe("hips");
    expect(std.get("bone_1")).toBe("spine");
    expect(std.get("bone_2")).toBe("spine1");
    expect(std.get("bone_3")).toBe("spine2");
    expect(std.get("bone_4")).toBe("neck");
    expect(std.get("bone_5")).toBe("head");
    expect(std.get("bone_6")).toBe("shoulder_l");
    expect(std.get("bone_7")).toBe("upperarm_l");
    expect(std.get("bone_8")).toBe("lowerarm_l");
    expect(std.get("bone_9")).toBe("hand_l");
    expect(std.get("bone_25")).toBe("shoulder_r");
    expect(std.get("bone_26")).toBe("upperarm_r");
    expect(std.get("bone_27")).toBe("lowerarm_r");
    expect(std.get("bone_28")).toBe("hand_r");
    expect(std.get("bone_44")).toBe("upleg_l");
    expect(std.get("bone_45")).toBe("leg_l");
    expect(std.get("bone_46")).toBe("foot_l");
    expect(std.get("bone_47")).toBe("toe_l");
    expect(std.get("bone_48")).toBe("upleg_r");
    expect(std.get("bone_49")).toBe("leg_r");
    expect(std.get("bone_50")).toBe("foot_r");
    expect(std.get("bone_51")).toBe("toe_r");

    // 2. Mirrored bind coordinates (Side A at -X, Side B at +X, facing +Z) -> Side A = Right, Side B = Left
    const mirrored = resolveIndexedHumanoid52BoneMap(makeVoxa52NodeInputs({ mirrorSides: true }));
    expect(mirrored.size).toBe(22);
    expect(mirrored.get("bone_6")).toBe("shoulder_r");
    expect(mirrored.get("bone_9")).toBe("hand_r");
    expect(mirrored.get("bone_25")).toBe("shoulder_l");
    expect(mirrored.get("bone_28")).toBe("hand_l");
    expect(mirrored.get("bone_44")).toBe("upleg_r");
    expect(mirrored.get("bone_46")).toBe("foot_r");
    expect(mirrored.get("bone_48")).toBe("upleg_l");
    expect(mirrored.get("bone_50")).toBe("foot_l");

    // 3. Whole Armature rotated 180deg around Y (facing -Z, Side A moved to -X) -> Side A stays Left!
    const rot180 = resolveIndexedHumanoid52BoneMap(makeVoxa52NodeInputs({ rotate180Y: true }));
    expect(rot180.get("bone_6")).toBe("shoulder_l");
    expect(rot180.get("bone_9")).toBe("hand_l");
    expect(rot180.get("bone_28")).toBe("hand_r");
    expect(rot180.get("bone_46")).toBe("foot_l");
    expect(rot180.get("bone_50")).toBe("foot_r");

    // 4. Facing -Z in root space (toes point -Z while Side A sits at +X) -> +X is Right when facing -Z!
    const facingNegZ = resolveIndexedHumanoid52BoneMap(makeVoxa52NodeInputs({ facingNegZ: true }));
    expect(facingNegZ.get("bone_6")).toBe("shoulder_r");
    expect(facingNegZ.get("bone_9")).toBe("hand_r");
    expect(facingNegZ.get("bone_25")).toBe("shoulder_l");
    expect(facingNegZ.get("bone_44")).toBe("upleg_r");
    expect(facingNegZ.get("bone_48")).toBe("upleg_l");

    // 5. Degenerate zero-Z toes rotated 180deg around Y falls back to root basis +Z -> still resolves Side A = Left!
    const zeroToesRot = resolveIndexedHumanoid52BoneMap(makeVoxa52NodeInputs({ rotate180Y: true, zeroToesZ: true }));
    expect(zeroToesRot.get("bone_6")).toBe("shoulder_l");
    expect(zeroToesRot.get("bone_25")).toBe("shoulder_r");

    // 6. Z-up rotated Armature (+90deg X) -> rotation-equivariant cross product keeps Side A = Left!
    const zUp = resolveIndexedHumanoid52BoneMap(makeVoxa52NodeInputs({ zUp: true }));
    expect(zUp.get("bone_6")).toBe("shoulder_l");
    expect(zUp.get("bone_44")).toBe("upleg_l");
    expect(zUp.get("bone_25")).toBe("shoulder_r");
    expect(zUp.get("bone_48")).toBe("upleg_r");
  });

  it("fails closed (empty Map) on any missing bone, extra joint, wrong parent chain, duplicate index, or collapsed pose", () => {
    // Missing 1 bone (51 joints)
    const missing = makeVoxa52NodeInputs().slice(0, -1);
    expect(resolveIndexedHumanoid52BoneMap(missing).size).toBe(0);

    // Extra 53rd joint
    const extra = [
      ...makeVoxa52NodeInputs(),
      { name: "bone_52", parentIndex: 1, translation: [0, 0.1, 0] as const, isJoint: true },
    ];
    expect(resolveIndexedHumanoid52BoneMap(extra).size).toBe(0);

    // Corrupt arm parent (bone_6 under bone_0 instead of bone_3)
    const badArmParent = makeVoxa52NodeInputs();
    badArmParent[7] = { ...badArmParent[7]!, parentIndex: 1 }; // bone_6 -> bone_0
    expect(resolveIndexedHumanoid52BoneMap(badArmParent).size).toBe(0);

    // Corrupt finger chain (bone_10 under bone_28 instead of bone_9)
    const badFingerParent = makeVoxa52NodeInputs();
    badFingerParent[11] = { ...badFingerParent[11]!, parentIndex: 29 }; // bone_10 -> bone_28
    expect(resolveIndexedHumanoid52BoneMap(badFingerParent).size).toBe(0);

    // Duplicate bone index (two bone_5, missing bone_4)
    const dupIndex = makeVoxa52NodeInputs();
    dupIndex[5] = { ...dupIndex[5]!, name: "bone_5" };
    expect(resolveIndexedHumanoid52BoneMap(dupIndex).size).toBe(0);

    // Non-Voxa generic 22-bone indexed skeleton (`bone_0..bone_21`)
    const generic22: IndexedHumanoidBoneNodeInput[] = Array.from({ length: 22 }, (_, i) => ({
      name: `bone_${i}`,
      parentIndex: i === 0 ? null : i - 1,
      translation: [0, 0.08, 0] as const,
      isJoint: true,
    }));
    expect(resolveIndexedHumanoid52BoneMap(generic22).size).toBe(0);

    // Collapsed zero-coordinate 52-bone skeleton (cannot infer left/right laterally)
    const collapsed: IndexedHumanoidBoneNodeInput[] = VOXA_HUMANOID_52_EXPECTED_PARENT.map((p, i) => ({
      name: `bone_${i}`,
      parentIndex: p >= 0 ? p : null,
      translation: [0, i === 5 ? 1.6 : 0, 0] as const,
      isJoint: true,
    }));
    expect(resolveIndexedHumanoid52BoneMap(collapsed).size).toBe(0);
  });

  it("recognizes Voxa 52-bone GLBs end-to-end across inspect, actor contract, runtime intake, and zero-Blender Draco equivalence (including UV/tangent seams)", async () => {
    const validGlb = buildVoxa52BoneHumanoidGlb({
      includeAnimations: true,
      includeUvTangentSeams: true,
    });
    const inspected = await inspectGlbBufferAsync(validGlb);
    expect(inspected.valid).toBe(true);
    expect(inspected.jointCount).toBe(52);
    expect(inspected.hasSkinningAttributes).toBe(true);
    expect(inspected.humanoidRigCoverage).toBe(1);
    expect(inspected.indexedHumanoidBoneMap?.bone_0).toBe("hips");
    expect(inspected.indexedHumanoidBoneMap?.bone_9).toBe("hand_l");
    expect(inspected.indexedHumanoidBoneMap?.bone_28).toBe("hand_r");

    const rigMeta = inspectGlbRigMetadata(validGlb, "humanoid_actor", inspected);
    expect(rigMeta.rigStatus).toBe("skinned-rig");
    expect(rigMeta.indexedHumanoidBoneMap?.bone_0).toBe("hips");
    expect(rigMeta.indexedHumanoidBoneMap?.bone_46).toBe("foot_l");

    const contract = buildActorContractFromInspection({
      actorId: "voxa-hero-52",
      role: "humanoid_actor",
      stylePreset: "pbr",
      sourceGlbPath: "assets/models/voxa_hero.glb",
      sourceGlbSha256: "b".repeat(64),
      inspection: inspected,
    });
    expect(contract.readyForAnimation).toBe(true);
    expect(contract.humanoidRigCoverage).toBe(1);
    expect(contract.boneMap.hips).toBe("bone_0");
    expect(contract.boneMap.spine2).toBe("bone_3");
    expect(contract.boneMap.head).toBe("bone_5");
    expect(contract.boneMap.hand_l).toBe("bone_9");
    expect(contract.boneMap.hand_r).toBe("bone_28");
    expect(contract.boneMap.thigh_l).toBe("bone_44");
    expect(contract.boneMap.calf_l).toBe("bone_45");
    expect(contract.boneMap.foot_l).toBe("bone_46");
    expect(contract.boneMap.foot_r).toBe("bone_50");

    const intake = await assessGlbRuntimeIntakeAsync(validGlb, {
      profile: "animated-humanoid",
      role: "humanoid_actor",
      budgetTier: "hero",
    });
    expect(intake.status).toBe("eligible-for-scene-review");
    expect(intake.issues).toEqual([]);
    expect(intake.actual.hasUsableHumanoidRig).toBe(true);
    expect(intake.actual.mappedHumanoidCoverage).toBe(1);
    expect(intake.actual.animationReadiness).toBe("clips");

    // Zero-Blender Draco compression MUST pass strict rigged/animated equivalence gate even with coincident UV/tangent seams!
    const optimized = await optimizeGlbZeroBlender(validGlb, {
      targetPolycount: 100_000,
      maxTextureDimension: 2048,
      draco: true,
      skipSimplify: true,
      textureEncoding: "preserve",
      preserveDeformationGeometry: true,
    });
    expect(optimized.dracoEncoded).toBe(true);
    expect(optimized.dracoCoverage.fullCoverage).toBe(true);
    expect(optimized.rigEquivalence?.equivalent).toBe(true);
    expect(optimized.rigEquivalence?.reasons).toEqual([]);

    const dracoIntake = await assessGlbRuntimeIntakeAsync(Buffer.from(optimized.bytes), {
      profile: "animated-humanoid",
      role: "humanoid_actor",
      budgetTier: "hero",
    });
    expect(dracoIntake.status).toBe("eligible-for-scene-review");
    expect(dracoIntake.issues).toEqual([]);
    expect(dracoIntake.actual.hasUsableHumanoidRig).toBe(true);
    expect(dracoIntake.actual.mappedHumanoidCoverage).toBe(1);

    // Corrupted 52-bone topology MUST fail closed at inspection & intake!
    const corruptGlb = buildVoxa52BoneHumanoidGlb({ corruptParentEdge: true });
    const corruptIntake = await assessGlbRuntimeIntakeAsync(corruptGlb, {
      profile: "animated-humanoid",
      role: "humanoid_actor",
    });
    expect(corruptIntake.status).toBe("source-only");
    expect(corruptIntake.issues).toContain("missing-humanoid-rig");
    expect(corruptIntake.actual.hasUsableHumanoidRig).toBe(false);
    expect(corruptIntake.actual.mappedHumanoidCoverage).toBe(0);
  });
});
