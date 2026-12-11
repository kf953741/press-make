import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Document, NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import {
  getDracoDecoderModule,
  inspectGlbBufferAsync,
  mergeGlbAnimations,
  optimizeGlbZeroBlender,
  processActorGlbInWorkspace,
  readGlbDocument,
  runLocalHumanoidAutoRig,
} from "./index.js";
import { buildStaticHumanoidGlb } from "./humanoid-rig/test-fixtures.js";
import { buildVoxa52BoneHumanoidGlb } from "./humanoid-glb.fixture.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeRiggedWithSingleClip(
  sourceRiggedBytes: Uint8Array,
  keepClipName: string,
  stripMesh = false,
): Promise<Uint8Array> {
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const doc = await io.readBinary(new Uint8Array(sourceRiggedBytes));
  const root = doc.getRoot();
  for (const anim of [...root.listAnimations()]) {
    if (anim.getName() !== keepClipName) {
      anim.dispose();
    }
  }
  if (stripMesh) {
    for (const mesh of [...root.listMeshes()]) {
      for (const prim of [...mesh.listPrimitives()]) prim.dispose();
      mesh.dispose();
    }
    for (const node of root.listNodes()) {
      node.setMesh(null);
      node.setSkin(null);
    }
    for (const skin of [...root.listSkins()]) skin.dispose();
  }
  return io.writeBinary(doc);
}

describe("Zero-Blender multi-clip GLB animation merging & Draco equivalence", () => {
  it("merges single-clip animated GLBs into a rigged base GLB, passes Draco equivalence gate, and preserves cloud-rig contract", async () => {
    const staticTPose = await buildStaticHumanoidGlb({ variant: "t-pose", targetTriangles: 1_800 });
    const riggedBaseFull = await runLocalHumanoidAutoRig(staticTPose, { posePreset: "t-pose" });
    expect(riggedBaseFull.status).toBe("verified");

    // Strip all animations from riggedBase to simulate Voxa3D `rig_model` output
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
    const baseDoc = await io.readBinary(new Uint8Array(riggedBaseFull.bytes!));
    for (const anim of [...baseDoc.getRoot().listAnimations()]) anim.dispose();
    const baseRiggedBytes = await io.writeBinary(baseDoc);

    // Produce 3 separate single-clip GLB donors (simulating 3 `animate_model` responses)
    const idleDonor = await makeRiggedWithSingleClip(riggedBaseFull.bytes!, "idle");
    const walkDonor = await makeRiggedWithSingleClip(riggedBaseFull.bytes!, "walk", true);
    const slashDonor = await makeRiggedWithSingleClip(riggedBaseFull.bytes!, "light_attack");

    const merged = await mergeGlbAnimations({
      baseRiggedBytes,
      donors: [
        { clipName: "idle", bytes: idleDonor },
        { clipName: "walk", bytes: walkDonor },
        { clipName: "light_attack", bytes: slashDonor },
      ],
      cloudRigMetadata: {
        provider: "voxa3d",
        rigTaskId: "voxa_rig_123",
        rigVersionId: "42",
        clipMap: { idle: "idle", move: "walk", light: "light_attack" },
      },
    });

    expect(merged.mergedCount).toBe(3);
    expect(merged.clipNames).toEqual(["idle", "walk", "light_attack"]);

    const inspected = await inspectGlbBufferAsync(merged.bytes);
    expect(inspected.valid).toBe(true);
    expect(inspected.selfContained).toBe(true);
    expect(inspected.hasSkinningAttributes).toBe(true);
    expect(inspected.playableAnimationCount).toBe(3);

    // Run zero-Blender WASM + Draco optimizer with strict rigged equivalence gate
    const dracoMod = await getDracoDecoderModule();
    expect(dracoMod).not.toBeNull();
    const optimized = await optimizeGlbZeroBlender(merged.bytes, {
      targetPolycount: 100_000,
      maxTextureDimension: 2048,
      draco: true,
      skipSimplify: true,
      textureEncoding: "preserve",
      preserveDeformationGeometry: true,
    });
    expect(optimized.dracoEncoded).toBe(true);
    expect(optimized.rigEquivalence?.equivalent).toBe(true);
    expect(optimized.rigEquivalence?.summary.animationCount).toBe(3);

    const optInspected = await inspectGlbBufferAsync(optimized.bytes);
    expect(optInspected.playableAnimationCount).toBe(3);
    expect(optInspected.hasSkinningAttributes).toBe(true);

    // processActorGlbInWorkspace preserves cloud-rig provenance & clipMap into .actor.json
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-merge-cloud-rig-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "art-source"), { recursive: true });
    await writeFile(path.join(ws, "art-source/hero.glb"), optimized.bytes);

    const processed = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "art-source/hero.glb",
      outputRelPath: "assets/models/hero.glb",
      role: "humanoid_actor",
      autoRig: true,
    });
    expect(processed.contract.rigRoute).toBe("cloud-rig");
    expect(processed.contract.readyForAnimation).toBe(true);
    expect(processed.contract.clipMap).toEqual({
      idle: "idle",
      move: "walk",
      light: "light_attack",
    });

    const { doc } = readGlbDocument(Buffer.from(optimized.bytes));
    expect((doc.animations as Array<{ name: string }>).map((a) => a.name)).toEqual([
      "idle",
      "walk",
      "light_attack",
    ]);
  });

  it("rejects a donor GLB whose animation channels cannot bind to the rigged base skeleton", async () => {
    const staticTPose = await buildStaticHumanoidGlb({ variant: "t-pose", targetTriangles: 1_200 });
    const rigged = await runLocalHumanoidAutoRig(staticTPose, { posePreset: "t-pose" });
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
    const badDonorDoc = new Document();
    const buf = badDonorDoc.createBuffer("b");
    const unrelatedNode = badDonorDoc.createNode("UnrelatedForeignBone_XYZ");
    badDonorDoc.createScene("S").addChild(unrelatedNode);
    const anim = badDonorDoc.createAnimation("BadAnim");
    const sampler = badDonorDoc
      .createAnimationSampler()
      .setInput(badDonorDoc.createAccessor().setType("SCALAR").setArray(new Float32Array([0, 1])).setBuffer(buf))
      .setOutput(
        badDonorDoc
          .createAccessor()
          .setType("VEC4")
          .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1]))
          .setBuffer(buf),
      );
    anim.addSampler(sampler).addChannel(badDonorDoc.createAnimationChannel().setTargetNode(unrelatedNode).setTargetPath("rotation").setSampler(sampler));
    const badBytes = await io.writeBinary(badDonorDoc);

    await expect(
      mergeGlbAnimations({
        baseRiggedBytes: rigged.bytes!,
        donors: [{ clipName: "idle", bytes: badBytes }],
      }),
    ).rejects.toThrow(/unmappable target node/);
  });

  it("maps reordered/swapped skin joints strictly by name & hierarchy instead of joint array index, and fails closed on partial missing tracks or hierarchy mismatches", async () => {
    const staticTPose = await buildStaticHumanoidGlb({ variant: "t-pose", targetTriangles: 1_200 });
    const rigged = await runLocalHumanoidAutoRig(staticTPose, { posePreset: "t-pose" });
    expect(rigged.status).toBe("verified");
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);

    // Strip all animations from base
    const baseDoc = await io.readBinary(new Uint8Array(rigged.bytes!));
    for (const anim of [...baseDoc.getRoot().listAnimations()]) anim.dispose();
    const baseRiggedBytes = await io.writeBinary(baseDoc);

    // 1. Donor with swapped skin.joints order (hand_l <-> hand_r, thigh_l <-> thigh_r) and only 1 clip ("light_attack")
    const reorderedDoc = await io.readBinary(new Uint8Array(rigged.bytes!));
    for (const anim of [...reorderedDoc.getRoot().listAnimations()]) {
      if (anim.getName() !== "light_attack") anim.dispose();
    }
    const skin = reorderedDoc.getRoot().listSkins()[0]!;
    const origJoints = skin.listJoints();
    const swappedJoints = [...origJoints];
    const idxHandL = origJoints.findIndex((j) => j.getName() === "hand_l");
    const idxHandR = origJoints.findIndex((j) => j.getName() === "hand_r");
    expect(idxHandL).toBeGreaterThanOrEqual(0);
    expect(idxHandR).toBeGreaterThanOrEqual(0);
    [swappedJoints[idxHandL], swappedJoints[idxHandR]] = [swappedJoints[idxHandR]!, swappedJoints[idxHandL]!];
    for (const j of origJoints) skin.removeJoint(j);
    for (const j of swappedJoints) skin.addJoint(j);
    const ibmAcc = skin.getInverseBindMatrices()!;
    const ibmArr = new Float32Array(ibmAcc.getArray()!);
    for (let k = 0; k < 16; k++) {
      const a = ibmArr[idxHandL * 16 + k]!;
      ibmArr[idxHandL * 16 + k] = ibmArr[idxHandR * 16 + k]!;
      ibmArr[idxHandR * 16 + k] = a;
    }
    ibmAcc.setArray(ibmArr);
    const reorderedDonorBytes = await io.writeBinary(reorderedDoc);

    const merged = await mergeGlbAnimations({
      baseRiggedBytes,
      donors: [{ clipName: "light_attack", bytes: reorderedDonorBytes }],
    });
    const outDoc = await io.readBinary(new Uint8Array(merged.bytes));
    const outAnim = outDoc.getRoot().listAnimations()[0]!;
    const sourceAnim = reorderedDoc.getRoot().listAnimations()[0]!;
    expect(outAnim.listChannels().length).toBe(sourceAnim.listChannels().length);
    // Every channel's target node name in base MUST match the donor channel's target node name (never swapped!)
    const sourceNames = sourceAnim.listChannels().map((c) => `${c.getTargetNode()!.getName()}:${c.getTargetPath()}`).sort();
    const outNames = outAnim.listChannels().map((c) => `${c.getTargetNode()!.getName()}:${c.getTargetPath()}`).sort();
    expect(outNames).toEqual(sourceNames);

    // 2. Donor with 1 unmappable channel alongside valid channels -> MUST fail closed (never silently drop!)
    const partialDropDoc = await io.readBinary(new Uint8Array(reorderedDonorBytes));
    const partialAnim = partialDropDoc.getRoot().listAnimations()[0]!;
    const buf = partialDropDoc.getRoot().listBuffers()[0]!;
    const ghostNode = partialDropDoc.createNode("GhostExtraBone_99");
    partialDropDoc.getRoot().getDefaultScene()!.addChild(ghostNode);
    const ghostSampler = partialDropDoc
      .createAnimationSampler()
      .setInput(partialDropDoc.createAccessor().setType("SCALAR").setArray(new Float32Array([0, 0.5])).setBuffer(buf))
      .setOutput(partialDropDoc.createAccessor().setType("VEC4").setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1])).setBuffer(buf));
    partialAnim.addSampler(ghostSampler).addChannel(
      partialDropDoc.createAnimationChannel().setTargetNode(ghostNode).setTargetPath("rotation").setSampler(ghostSampler),
    );
    const partialDropBytes = await io.writeBinary(partialDropDoc);
    await expect(
      mergeGlbAnimations({
        baseRiggedBytes,
        donors: [{ clipName: "light_attack", bytes: partialDropBytes }],
      }),
    ).rejects.toThrow(/unmappable target node.*GhostExtraBone_99/);

    // 3. Donor with hierarchy mismatch (animated hand_r reparented under thigh_l) -> MUST fail closed!
    const badHierDoc = await io.readBinary(new Uint8Array(reorderedDonorBytes));
    const badHandR = badHierDoc.getRoot().listNodes().find((n) => n.getName() === "hand_r")!;
    const badThighL = badHierDoc.getRoot().listNodes().find((n) => n.getName() === "thigh_l")!;
    badThighL.addChild(badHandR);
    const badHierBytes = await io.writeBinary(badHierDoc);
    await expect(
      mergeGlbAnimations({
        baseRiggedBytes,
        donors: [{ clipName: "light_attack", bytes: badHierBytes }],
      }),
    ).rejects.toThrow(/hierarchy mismatch/i);

    // 4. Donor skipping direct intermediate bone (hand_r directly under hips instead of forearm_r) -> MUST fail closed!
    const skipParentDoc = await io.readBinary(new Uint8Array(reorderedDonorBytes));
    const skipHandR = skipParentDoc.getRoot().listNodes().find((n) => n.getName() === "hand_r")!;
    const skipHips = skipParentDoc.getRoot().listNodes().find((n) => n.getName() === "hips")!;
    skipHips.addChild(skipHandR);
    const skipParentBytes = await io.writeBinary(skipParentDoc);
    await expect(
      mergeGlbAnimations({
        baseRiggedBytes,
        donors: [{ clipName: "light_attack", bytes: skipParentBytes }],
      }),
    ).rejects.toThrow(/hierarchy mismatch/i);

    // 5. Donor with incompatible bind-pose local axis rotation on an animated bone -> MUST fail closed!
    const badBindDoc = await io.readBinary(new Uint8Array(reorderedDonorBytes));
    const badBindHandR = badBindDoc.getRoot().listNodes().find((n) => n.getName() === "hand_r")!;
    badBindHandR.setRotation([0, 0.7071068, 0, 0.7071068]);
    const badBindBytes = await io.writeBinary(badBindDoc);
    await expect(
      mergeGlbAnimations({
        baseRiggedBytes,
        donors: [{ clipName: "light_attack", bytes: badBindBytes }],
      }),
    ).rejects.toThrow(/bind-pose rotation\/axis mismatch/i);

    // 6. Donor with incompatible inverseBindMatrices space -> MUST fail closed!
    const badIbmDoc = await io.readBinary(new Uint8Array(reorderedDonorBytes));
    const badIbmSkin = badIbmDoc.getRoot().listSkins()[0]!;
    const badIbmJoints = badIbmSkin.listJoints();
    const badIbmIdx = badIbmJoints.findIndex((j) => j.getName() === "hand_r");
    const badIbmAcc = badIbmSkin.getInverseBindMatrices()!;
    const badIbmArr = new Float32Array(badIbmAcc.getArray()!);
    badIbmArr[badIbmIdx * 16 + 0] = -1;
    badIbmArr[badIbmIdx * 16 + 5] = -1;
    badIbmAcc.setArray(badIbmArr);
    const badIbmBytes = await io.writeBinary(badIbmDoc);
    await expect(
      mergeGlbAnimations({
        baseRiggedBytes,
        donors: [{ clipName: "light_attack", bytes: badIbmBytes }],
      }),
    ).rejects.toThrow(/inverseBindMatrices space mismatch/i);
  });

  it("compensates for donor Armature parent scale and rotation mismatch (Voxa3D Z-up 0.1x donor -> Y-up 1x base) while still rejecting uncompensated mismatches", async () => {
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
    const baseDoc = new Document();
    const baseBuf = baseDoc.createBuffer("b");
    const basePelvis = baseDoc.createNode("bone_0").setTranslation([0, 0.05, 0]);
    const baseSpine = baseDoc.createNode("bone_1").setTranslation([0, 0.01, 0]);
    basePelvis.addChild(baseSpine);
    const baseArmature = baseDoc.createNode("Armature").addChild(basePelvis);
    const baseSkin = baseDoc.createSkin("Skin").addJoint(basePelvis).addJoint(baseSpine);
    const posAcc = baseDoc.createAccessor().setType("VEC3").setArray(new Float32Array([0, 0, 0, 0.05, 0, 0, 0, 0.1, 0])).setBuffer(baseBuf);
    const jntAcc = baseDoc.createAccessor().setType("VEC4").setArray(new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0])).setBuffer(baseBuf);
    const wtsAcc = baseDoc.createAccessor().setType("VEC4").setArray(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])).setBuffer(baseBuf);
    const meshNode = baseDoc.createNode("mesh").setMesh(
      baseDoc.createMesh("m").addPrimitive(
        baseDoc.createPrimitive().setAttribute("POSITION", posAcc).setAttribute("JOINTS_0", jntAcc).setAttribute("WEIGHTS_0", wtsAcc),
      ),
    ).setSkin(baseSkin);
    baseArmature.addChild(meshNode);
    baseDoc.createScene("S").addChild(baseArmature);
    const baseRiggedBytes = await io.writeBinary(baseDoc);

    // Donor has Armature with +90deg X rotation and 0.1x scale, so bone_0 anim has -90deg X rotation and z=-0.70, and bone_1 has 10x translation [0, 0.1, 0].
    const donorDoc = new Document();
    const dBuf = donorDoc.createBuffer("b");
    const s = Math.SQRT1_2;
    const dPelvis = donorDoc.createNode("bone_0").setTranslation([0, 0, -0.7]).setRotation([-s, 0, 0, s]);
    const dSpine = donorDoc.createNode("bone_1").setTranslation([0, 0.1, 0]);
    dPelvis.addChild(dSpine);
    const dArmature = donorDoc.createNode("Armature").setRotation([s, 0, 0, s]).setScale([0.1, 0.1, 0.1]).addChild(dPelvis);
    donorDoc.createSkin("Skin").addJoint(dPelvis).addJoint(dSpine);
    donorDoc.createScene("S").addChild(dArmature);
    const tAcc = donorDoc.createAccessor().setType("SCALAR").setArray(new Float32Array([0, 1])).setBuffer(dBuf);
    const pTrans = donorDoc.createAccessor().setType("VEC3").setArray(new Float32Array([0, 0, -0.7, 0, 0, -0.7])).setBuffer(dBuf);
    const pRot = donorDoc.createAccessor().setType("VEC4").setArray(new Float32Array([-s, 0, 0, s, -s, 0, 0, s])).setBuffer(dBuf);
    const sTrans = donorDoc.createAccessor().setType("VEC3").setArray(new Float32Array([0, 0.1, 0, 0, 0.1, 0])).setBuffer(dBuf);
    const anim = donorDoc.createAnimation("idle");
    const addCh = (node: ReturnType<Document["createNode"]>, pathName: "translation" | "rotation", out: ReturnType<Document["createAccessor"]>) => {
      const samp = donorDoc.createAnimationSampler().setInput(tAcc).setOutput(out);
      anim.addSampler(samp).addChannel(donorDoc.createAnimationChannel().setTargetNode(node).setTargetPath(pathName).setSampler(samp));
    };
    addCh(dPelvis, "translation", pTrans);
    addCh(dPelvis, "rotation", pRot);
    addCh(dSpine, "translation", sTrans);
    const donorBytes = await io.writeBinary(donorDoc);

    const merged = await mergeGlbAnimations({
      baseRiggedBytes,
      donors: [{ clipName: "idle", bytes: donorBytes }],
    });
    const outDoc = await io.readBinary(merged.bytes);
    const outAnim = outDoc.getRoot().listAnimations()[0]!;
    const outPelvisT = outAnim.listChannels().find((c) => c.getTargetNode()?.getName() === "bone_0" && c.getTargetPath() === "translation")!.getSampler()!.getOutput()!.getArray()!;
    const outPelvisR = outAnim.listChannels().find((c) => c.getTargetNode()?.getName() === "bone_0" && c.getTargetPath() === "rotation")!.getSampler()!.getOutput()!.getArray()!;
    const outSpineT = outAnim.listChannels().find((c) => c.getTargetNode()?.getName() === "bone_1" && c.getTargetPath() === "translation")!.getSampler()!.getOutput()!.getArray()!;

    // bone_0 translation rotated +90X & scaled 0.1 -> [0, +0.07, 0]
    expect(outPelvisT[0]).toBeCloseTo(0, 4);
    expect(outPelvisT[1]).toBeCloseTo(0.07, 4);
    expect(outPelvisT[2]).toBeCloseTo(0, 4);
    // bone_0 rotation multiplied by +90X -> identity [0, 0, 0, 1]
    expect(outPelvisR[0]).toBeCloseTo(0, 4);
    expect(outPelvisR[1]).toBeCloseTo(0, 4);
    expect(outPelvisR[2]).toBeCloseTo(0, 4);
    expect(outPelvisR[3]).toBeCloseTo(1, 4);
    // bone_1 translation scaled 0.1 -> [0, 0.01, 0]
    expect(outSpineT[0]).toBeCloseTo(0, 4);
    expect(outSpineT[1]).toBeCloseTo(0.01, 4);
    expect(outSpineT[2]).toBeCloseTo(0, 4);

    // Uncompensated parent rotation (Armature +90X, bone_0 stays identity instead of -90X) -> MUST fail closed!
    const badDonorDoc = await io.readBinary(donorBytes);
    const badPelvis = badDonorDoc.getRoot().listNodes().find((n) => n.getName() === "bone_0")!;
    badPelvis.setRotation([0, 0, 0, 1]);
    const badDonorBytes = await io.writeBinary(badDonorDoc);
    await expect(
      mergeGlbAnimations({
        baseRiggedBytes,
        donors: [{ clipName: "idle", bytes: badDonorBytes }],
      }),
    ).rejects.toThrow(/bind-pose rotation\/axis mismatch/i);
  });

  it("clamps horizontal X/Z root-motion drift (2.94m) to base bind-pose horizontal origin when lockHorizontalRootMotion=true while preserving vertical Y bob, limb rotations, and accurate min/max", async () => {
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
    const restX = 0.003;
    const restZ = -0.005;
    const baseFull = buildVoxa52BoneHumanoidGlb({
      includeAnimations: false,
      rootRestXZ: [restX, restZ],
    });
    const driftingFull = buildVoxa52BoneHumanoidGlb({
      includeAnimations: true,
      horizontalDriftMeters: 2.94,
      horizontalDriftXMeters: 0.42,
      rootRestXZ: [restX, restZ],
    });
    const driveDonor = await makeRiggedWithSingleClip(driftingFull, "drive");

    // 1. Default (lockHorizontalRootMotion omitted / false) preserves original 2.94m drift for backward compatibility.
    const unlocked = await mergeGlbAnimations({
      baseRiggedBytes: baseFull,
      donors: [{ clipName: "drive", bytes: driveDonor }],
    });
    const unlockedDoc = await io.readBinary(unlocked.bytes);
    const unlockedRootAcc = unlockedDoc
      .getRoot()
      .listAnimations()[0]!
      .listChannels()
      .find((c) => c.getTargetNode()?.getName() === "bone_0" && c.getTargetPath() === "translation")!
      .getSampler()!
      .getOutput()!;
    expect(unlockedRootAcc.getMax([])[2]!).toBeCloseTo(restZ + 2.94, 3);
    expect(unlockedRootAcc.getMax([])[0]!).toBeCloseTo(restX + 0.42, 3);

    // 2. lockHorizontalRootMotion: true clamps X/Z to (restX, restZ) across all frames (< 1e-4 error),
    //    preserves vertical Y bob (0.92 -> 0.84 -> 0.96) and bone_7 limb rotation, and updates min/max accurately.
    const locked = await mergeGlbAnimations({
      baseRiggedBytes: baseFull,
      donors: [{ clipName: "drive", bytes: driveDonor }],
      lockHorizontalRootMotion: true,
    });
    const lockedDoc = await io.readBinary(locked.bytes);
    const lockedAnim = lockedDoc.getRoot().listAnimations()[0]!;
    const lockedRootAcc = lockedAnim
      .listChannels()
      .find((c) => c.getTargetNode()?.getName() === "bone_0" && c.getTargetPath() === "translation")!
      .getSampler()!
      .getOutput()!;
    const lockedArr = lockedRootAcc.getArray()!;
    for (let i = 0; i < lockedArr.length; i += 3) {
      expect(Math.abs(Number(lockedArr[i]!) - restX)).toBeLessThan(1e-4);
      expect(Math.abs(Number(lockedArr[i + 2]!) - restZ)).toBeLessThan(1e-4);
    }
    // Vertical Y bob strictly preserved: [0.92, 0.84, 0.96]
    expect(Number(lockedArr[1]!)).toBeCloseTo(0.92, 4);
    expect(Number(lockedArr[4]!)).toBeCloseTo(0.84, 4);
    expect(Number(lockedArr[7]!)).toBeCloseTo(0.96, 4);

    // Accessor min/max accurately reflects clamped horizontal bounds and true vertical Y bounds
    const min = lockedRootAcc.getMin([]);
    const max = lockedRootAcc.getMax([]);
    expect(Math.abs(min[0]! - restX)).toBeLessThan(1e-4);
    expect(Math.abs(max[0]! - restX)).toBeLessThan(1e-4);
    expect(min[1]!).toBeCloseTo(0.84, 4);
    expect(max[1]!).toBeCloseTo(0.96, 4);
    expect(Math.abs(min[2]! - restZ)).toBeLessThan(1e-4);
    expect(Math.abs(max[2]! - restZ)).toBeLessThan(1e-4);

    // Limb rotation track (bone_7) remains completely untouched!
    const unlockedArmRot = unlockedDoc
      .getRoot()
      .listAnimations()[0]!
      .listChannels()
      .find((c) => c.getTargetNode()?.getName() === "bone_7" && c.getTargetPath() === "rotation")!
      .getSampler()!
      .getOutput()!
      .getArray()!;
    const lockedArmRot = lockedAnim
      .listChannels()
      .find((c) => c.getTargetNode()?.getName() === "bone_7" && c.getTargetPath() === "rotation")!
      .getSampler()!
      .getOutput()!
      .getArray()!;
    expect(Array.from(lockedArmRot)).toEqual(Array.from(unlockedArmRot));

    // 3. Also clamps AFTER Z-up 0.1x Armature similarity conversion AND zeros CUBICSPLINE horizontal tangents!
    const baseDoc = new Document();
    const baseBuf = baseDoc.createBuffer("b");
    const basePelvis = baseDoc.createNode("bone_0").setTranslation([0.01, 0.05, -0.02]);
    const baseSpine = baseDoc.createNode("bone_1").setTranslation([0, 0.01, 0]);
    basePelvis.addChild(baseSpine);
    const baseArmature = baseDoc.createNode("Armature").addChild(basePelvis);
    const baseSkin = baseDoc.createSkin("Skin").addJoint(basePelvis).addJoint(baseSpine);
    const posAcc = baseDoc.createAccessor().setType("VEC3").setArray(new Float32Array([0, 0, 0, 0.05, 0, 0, 0, 0.1, 0])).setBuffer(baseBuf);
    const jntAcc = baseDoc.createAccessor().setType("VEC4").setArray(new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0])).setBuffer(baseBuf);
    const wtsAcc = baseDoc.createAccessor().setType("VEC4").setArray(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])).setBuffer(baseBuf);
    baseArmature.addChild(
      baseDoc.createNode("mesh").setMesh(
        baseDoc.createMesh("m").addPrimitive(
          baseDoc.createPrimitive().setAttribute("POSITION", posAcc).setAttribute("JOINTS_0", jntAcc).setAttribute("WEIGHTS_0", wtsAcc),
        ),
      ).setSkin(baseSkin),
    );
    baseDoc.createScene("S").addChild(baseArmature);
    const zUpBaseBytes = await io.writeBinary(baseDoc);

    const donorDoc = new Document();
    const dBuf = donorDoc.createBuffer("b");
    const s = Math.SQRT1_2;
    const dPelvis = donorDoc.createNode("bone_0").setTranslation([0, 0, -0.7]).setRotation([-s, 0, 0, s]);
    const dSpine = donorDoc.createNode("bone_1").setTranslation([0, 0.1, 0]);
    dPelvis.addChild(dSpine);
    const dArmature = donorDoc.createNode("Armature").setRotation([s, 0, 0, s]).setScale([0.1, 0.1, 0.1]).addChild(dPelvis);
    donorDoc.createSkin("Skin").addJoint(dPelvis).addJoint(dSpine);
    donorDoc.createScene("S").addChild(dArmature);
    // In Z-up 0.1x donor space, +29.4 on donor Y becomes +2.94m on base Z after +90deg X & 0.1x scale!
    const tAcc = donorDoc.createAccessor().setType("SCALAR").setArray(new Float32Array([0, 2])).setBuffer(dBuf);
    const cubicVals = new Float32Array([
      // frame 0: inTangent, value, outTangent
      1.5, 5.0, -0.2,   0, 0, -0.70,   1.5, 5.0, -0.2,
      // frame 1: inTangent, value, outTangent
      1.5, 5.0, -0.2,   4.0, 29.4, -0.82,   1.5, 5.0, -0.2,
    ]);
    const pTrans = donorDoc.createAccessor().setType("VEC3").setArray(cubicVals).setBuffer(dBuf);
    const pRot = donorDoc.createAccessor().setType("VEC4").setArray(new Float32Array([-s, 0, 0, s, -s, 0, 0, s])).setBuffer(dBuf);
    const sTrans = donorDoc.createAccessor().setType("VEC3").setArray(new Float32Array([0, 0.1, 0, 0, 0.1, 0])).setBuffer(dBuf);
    const anim = donorDoc.createAnimation("drive_zup");
    const addCh = (node: ReturnType<Document["createNode"]>, pathName: "translation" | "rotation", out: ReturnType<Document["createAccessor"]>, interp: "LINEAR" | "CUBICSPLINE" = "LINEAR") => {
      const samp = donorDoc.createAnimationSampler().setInput(tAcc).setOutput(out).setInterpolation(interp);
      anim.addSampler(samp).addChannel(donorDoc.createAnimationChannel().setTargetNode(node).setTargetPath(pathName).setSampler(samp));
    };
    addCh(dPelvis, "translation", pTrans, "CUBICSPLINE");
    addCh(dPelvis, "rotation", pRot);
    addCh(dSpine, "translation", sTrans);
    const zUpDonorBytes = await io.writeBinary(donorDoc);

    const zUpLocked = await mergeGlbAnimations({
      baseRiggedBytes: zUpBaseBytes,
      donors: [{ clipName: "drive_zup", bytes: zUpDonorBytes }],
      lockHorizontalRootMotion: true,
    });
    const zUpOutDoc = await io.readBinary(zUpLocked.bytes);
    const zUpOutAcc = zUpOutDoc
      .getRoot()
      .listAnimations()[0]!
      .listChannels()
      .find((c) => c.getTargetNode()?.getName() === "bone_0" && c.getTargetPath() === "translation")!
      .getSampler()!
      .getOutput()!;
    const zUpArr = zUpOutAcc.getArray()!;
    // Frame 0 value (index 1 -> offsets 3,4,5): X=0.01, Y=0.070, Z=-0.02
    expect(Number(zUpArr[3]!)).toBeCloseTo(0.01, 4);
    expect(Number(zUpArr[4]!)).toBeCloseTo(0.07, 4);
    expect(Number(zUpArr[5]!)).toBeCloseTo(-0.02, 4);
    // Frame 1 value (index 4 -> offsets 12,13,14): X=0.01, Y=0.082, Z=-0.02 (2.94m Z drift completely eliminated!)
    expect(Number(zUpArr[12]!)).toBeCloseTo(0.01, 4);
    expect(Number(zUpArr[13]!)).toBeCloseTo(0.082, 4);
    expect(Number(zUpArr[14]!)).toBeCloseTo(-0.02, 4);
    // CUBICSPLINE horizontal tangents (offsets 0,2,6,8,9,11,15,17) zeroed; vertical tangents (1,7,10,16) preserved (+0.02)!
    for (const hIdx of [0, 2, 6, 8, 9, 11, 15, 17]) {
      expect(Math.abs(Number(zUpArr[hIdx]!))).toBeLessThan(1e-5);
    }
    expect(Number(zUpArr[1]!)).toBeCloseTo(0.02, 4);
  });

  it("P1-A: preserves CUBICSPLINE root rotation zero tangents and non-unit tangent norms without normalizing tangents during Armature compensation", async () => {
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
    const s = Math.SQRT1_2;

    // Base: Y-up identity Armature -> bone_0 -> bone_1
    const baseDoc = new Document();
    const baseBuf = baseDoc.createBuffer("b");
    const baseRoot = baseDoc.createNode("bone_0").setTranslation([0, 0.5, 0]);
    const baseChild = baseDoc.createNode("bone_1").setTranslation([0, 0.2, 0]);
    baseRoot.addChild(baseChild);
    const baseArmature = baseDoc.createNode("Armature").addChild(baseRoot);
    const baseSkin = baseDoc.createSkin("Skin").addJoint(baseRoot).addJoint(baseChild);
    const posAcc = baseDoc.createAccessor().setType("VEC3").setArray(new Float32Array([0, 0, 0, 0.1, 0, 0, 0, 0.7, 0])).setBuffer(baseBuf);
    const jntAcc = baseDoc.createAccessor().setType("VEC4").setArray(new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0])).setBuffer(baseBuf);
    const wtsAcc = baseDoc.createAccessor().setType("VEC4").setArray(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])).setBuffer(baseBuf);
    baseArmature.addChild(
      baseDoc.createNode("mesh").setMesh(
        baseDoc.createMesh("m").addPrimitive(
          baseDoc.createPrimitive().setAttribute("POSITION", posAcc).setAttribute("JOINTS_0", jntAcc).setAttribute("WEIGHTS_0", wtsAcc),
        ),
      ).setSkin(baseSkin),
    );
    baseDoc.createScene("S").addChild(baseArmature);
    const baseBytes = await io.writeBinary(baseDoc);

    // Donor: Armature rotated +90deg X, bone_0 has CUBICSPLINE rotation with zero in-tangent [0,0,0,0]
    // and non-unit out-tangent [0.2, 0, 0, 0.2] (norm = sqrt(0.08) ≈ 0.2828427).
    const donorDoc = new Document();
    const dBuf = donorDoc.createBuffer("b");
    const dRoot = donorDoc.createNode("bone_0").setTranslation([0, 0, -0.5]).setRotation([-s, 0, 0, s]);
    const dChild = donorDoc.createNode("bone_1").setTranslation([0, 0.2, 0]);
    dRoot.addChild(dChild);
    const dArmature = donorDoc.createNode("Armature").setRotation([s, 0, 0, s]).addChild(dRoot);
    donorDoc.createSkin("Skin").addJoint(dRoot).addJoint(dChild);
    donorDoc.createScene("S").addChild(dArmature);

    const tAcc = donorDoc.createAccessor().setType("SCALAR").setArray(new Float32Array([0, 1])).setBuffer(dBuf);
    const tangentNorm = Math.hypot(0.2, 0, 0, 0.2); // ≈ 0.2828427
    const cubicRotVals = new Float32Array([
      // frame 0: inTangent (zero), value (-90deg X), outTangent (norm ~0.283)
      0, 0, 0, 0,
      -s, 0, 0, s,
      0.2, 0, 0, 0.2,
      // frame 1: inTangent (norm ~0.283), value (-90deg X), outTangent (zero)
      -0.2, 0, 0, 0.2,
      -s, 0, 0, s,
      0, 0, 0, 0,
    ]);
    const rotAcc = donorDoc.createAccessor().setType("VEC4").setArray(cubicRotVals).setBuffer(dBuf);
    const anim = donorDoc.createAnimation("cubic_spin");
    const samp = donorDoc.createAnimationSampler().setInput(tAcc).setOutput(rotAcc).setInterpolation("CUBICSPLINE");
    anim.addSampler(samp).addChannel(donorDoc.createAnimationChannel().setTargetNode(dRoot).setTargetPath("rotation").setSampler(samp));
    const donorBytes = await io.writeBinary(donorDoc);

    const merged = await mergeGlbAnimations({
      baseRiggedBytes: baseBytes,
      donors: [{ clipName: "cubic_spin", bytes: donorBytes }],
    });

    const outDoc = await io.readBinary(merged.bytes);
    const outArr = outDoc
      .getRoot()
      .listAnimations()[0]!
      .listChannels()
      .find((c) => c.getTargetNode()?.getName() === "bone_0" && c.getTargetPath() === "rotation")!
      .getSampler()!
      .getOutput()!
      .getArray()!;

    // Helper: slice 4-component tuple k
    const q = (idx: number): [number, number, number, number] => [
      Number(outArr[idx * 4]!),
      Number(outArr[idx * 4 + 1]!),
      Number(outArr[idx * 4 + 2]!),
      Number(outArr[idx * 4 + 3]!),
    ];
    const norm4 = (v: readonly [number, number, number, number]) => Math.hypot(v[0], v[1], v[2], v[3]);

    // Frame 0 in-tangent (idx 0) MUST stay exact zero [0, 0, 0, 0] (NEVER normalized to [0,0,0,1]!)
    expect(q(0)).toEqual([0, 0, 0, 0]);
    // Frame 0 value (idx 1): (+90X) * (-90X) = identity unit quaternion [0, 0, 0, 1]
    expect(q(1)[0]).toBeCloseTo(0, 5);
    expect(q(1)[1]).toBeCloseTo(0, 5);
    expect(q(1)[2]).toBeCloseTo(0, 5);
    expect(q(1)[3]).toBeCloseTo(1, 5);
    expect(norm4(q(1))).toBeCloseTo(1, 5);
    // Frame 0 out-tangent (idx 2): (+90X) * [0.2, 0, 0, 0.2] = [0.2*sqrt(2), 0, 0, 0], norm strictly preserved (~0.28284)!
    expect(norm4(q(2))).toBeCloseTo(tangentNorm, 5);
    expect(q(2)[0]).toBeCloseTo(tangentNorm, 5);
    expect(q(2)[1]).toBeCloseTo(0, 5);
    expect(q(2)[2]).toBeCloseTo(0, 5);
    expect(q(2)[3]).toBeCloseTo(0, 5);

    // Frame 1 in-tangent (idx 3): (+90X) * [-0.2, 0, 0, 0.2] = [0, 0, 0, 0.2*sqrt(2)], norm strictly preserved (~0.28284)!
    expect(norm4(q(3))).toBeCloseTo(tangentNorm, 5);
    expect(q(3)[0]).toBeCloseTo(0, 5);
    expect(q(3)[3]).toBeCloseTo(tangentNorm, 5);
    // Frame 1 value (idx 4): unit identity [0, 0, 0, 1]
    expect(norm4(q(4))).toBeCloseTo(1, 5);
    expect(q(4)[3]).toBeCloseTo(1, 5);
    // Frame 1 out-tangent (idx 5): exact zero [0, 0, 0, 0]
    expect(q(5)).toEqual([0, 0, 0, 0]);
  });

  it("P1-B: isolates per-root ancestor similarity transforms across multi-root dual-layer containers and preserves legitimate same-skeleton first-frame child bone translations", async () => {
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);

    // Case 1: Two distinct skeleton roots, each under a dual-layer parent container (Outer -> Inner -> root).
    // Root A donor has cumulative 0.1x scale (OuterA=0.5, InnerA=0.2); Root B donor has cumulative 1.0x scale (OuterB=1, InnerB=1).
    // Both roots must output 1.0m (and children 0.5m) with ZERO cross-root scale contamination!
    const buildMultiRootDoc = (donorMode: boolean, badOuterBNonUniform = false) => {
      const doc = new Document();
      const buf = doc.createBuffer("b");
      const scaleA = donorMode ? 10 : 1;
      const rootA = doc.createNode("root_a").setTranslation([0, 1 * scaleA, 0]);
      const childA = doc.createNode("child_a").setTranslation([0, 0.5 * scaleA, 0]);
      rootA.addChild(childA);
      const innerA = doc.createNode("InnerA").setScale(donorMode ? [0.2, 0.2, 0.2] : [1, 1, 1]).addChild(rootA);
      const outerA = doc.createNode("OuterA").setScale(donorMode ? [0.5, 0.5, 0.5] : [1, 1, 1]).addChild(innerA);

      const rootB = doc.createNode("root_b").setTranslation([0, 1, 0]);
      const childB = doc.createNode("child_b").setTranslation([0, 0.5, 0]);
      rootB.addChild(childB);
      const innerB = doc.createNode("InnerB").setScale([1, 1, 1]).addChild(rootB);
      const outerB = doc.createNode("OuterB")
        .setScale(badOuterBNonUniform ? [1, 2, 1] : [1, 1, 1])
        .addChild(innerB);

      const skinA = doc.createSkin("SkinA").addJoint(rootA).addJoint(childA);
      const skinB = doc.createSkin("SkinB").addJoint(rootB).addJoint(childB);
      const scene = doc.createScene("S").addChild(outerA).addChild(outerB);

      if (!donorMode) {
        const mkMesh = (name: string, skin: ReturnType<Document["createSkin"]>) => {
          const p = doc.createAccessor().setType("VEC3").setArray(new Float32Array([0, 0, 0, 0.1, 0, 0, 0, 1, 0])).setBuffer(buf);
          const j = doc.createAccessor().setType("VEC4").setArray(new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0])).setBuffer(buf);
          const w = doc.createAccessor().setType("VEC4").setArray(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])).setBuffer(buf);
          return doc.createNode(name).setMesh(
            doc.createMesh(name).addPrimitive(
              doc.createPrimitive().setAttribute("POSITION", p).setAttribute("JOINTS_0", j).setAttribute("WEIGHTS_0", w),
            ),
          ).setSkin(skin);
        };
        scene.addChild(mkMesh("mesh_a", skinA));
        scene.addChild(mkMesh("mesh_b", skinB));
      } else {
        const times = doc.createAccessor().setType("SCALAR").setArray(new Float32Array([0, 1])).setBuffer(buf);
        const anim = doc.createAnimation("dual_roots");
        const addT = (node: ReturnType<Document["createNode"]>, y0: number, y1: number) => {
          const out = doc.createAccessor().setType("VEC3").setArray(new Float32Array([0, y0, 0, 0, y1, 0])).setBuffer(buf);
          const s = doc.createAnimationSampler().setInput(times).setOutput(out);
          anim.addSampler(s).addChannel(doc.createAnimationChannel().setTargetNode(node).setTargetPath("translation").setSampler(s));
        };
        // Donor Root A is under 0.1x -> 10m = 1.0m world; Child A 5m = 0.5m world
        addT(rootA, 10, 12);
        addT(childA, 5, 5);
        // Donor Root B is under 1.0x -> 1m = 1.0m world; Child B 0.5m = 0.5m world
        addT(rootB, 1, 1.2);
        addT(childB, 0.5, 0.5);
      }
      return doc;
    };

    const multiBaseBytes = await io.writeBinary(buildMultiRootDoc(false));
    const multiDonorBytes = await io.writeBinary(buildMultiRootDoc(true));

    const mergedMulti = await mergeGlbAnimations({
      baseRiggedBytes: multiBaseBytes,
      donors: [{ clipName: "dual_roots", bytes: multiDonorBytes }],
    });
    const outMultiDoc = await io.readBinary(mergedMulti.bytes);
    const outAnim = outMultiDoc.getRoot().listAnimations()[0]!;
    const readTrans = (name: string) =>
      Array.from(
        outAnim
          .listChannels()
          .find((c) => c.getTargetNode()?.getName() === name && c.getTargetPath() === "translation")!
          .getSampler()!
          .getOutput()!
          .getArray()!,
      );

    // Root A: 10m * 0.1 = 1.0m -> 1.2m; Child A: 5m * 0.1 = 0.5m
    expect(readTrans("root_a")[1]).toBeCloseTo(1.0, 4);
    expect(readTrans("root_a")[4]).toBeCloseTo(1.2, 4);
    expect(readTrans("child_a")[1]).toBeCloseTo(0.5, 4);
    // Root B: MUST stay 1.0m -> 1.2m (NOT 0.1m!); Child B: MUST stay 0.5m (NOT 0.05m!)
    expect(readTrans("root_b")[1]).toBeCloseTo(1.0, 4);
    expect(readTrans("root_b")[4]).toBeCloseTo(1.2, 4);
    expect(readTrans("child_b")[1]).toBeCloseTo(0.5, 4);

    // Non-uniform scale on grandparent OuterB must still fail closed!
    const badNonUniformDonor = await io.writeBinary(buildMultiRootDoc(true, true));
    await expect(
      mergeGlbAnimations({
        baseRiggedBytes: multiBaseBytes,
        donors: [{ clipName: "dual_roots", bytes: badNonUniformDonor }],
      }),
    ).rejects.toThrow(/scale mismatch/i);

    // Case 2: Same skeleton (zero Armature mismatch) with legitimate non-zero first-frame child bone translations
    // on two child bones -> MUST NOT trigger false scale-mismatch rejection or rescale the offsets!
    const sameBaseDoc = new Document();
    const sBuf = sameBaseDoc.createBuffer("b");
    const sRoot = sameBaseDoc.createNode("hips").setTranslation([0, 0.9, 0]);
    const sChild1 = sameBaseDoc.createNode("spine").setTranslation([0, 0.2, 0]);
    const sChild2 = sameBaseDoc.createNode("head").setTranslation([0, 0.15, 0]);
    sRoot.addChild(sChild1);
    sChild1.addChild(sChild2);
    const sSkin = sameBaseDoc.createSkin("Skin").addJoint(sRoot).addJoint(sChild1).addJoint(sChild2);
    const sp = sameBaseDoc.createAccessor().setType("VEC3").setArray(new Float32Array([0, 0, 0, 0.1, 0, 0, 0, 1.3, 0])).setBuffer(sBuf);
    const sj = sameBaseDoc.createAccessor().setType("VEC4").setArray(new Uint16Array([0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0])).setBuffer(sBuf);
    const sw = sameBaseDoc.createAccessor().setType("VEC4").setArray(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])).setBuffer(sBuf);
    sameBaseDoc.createScene("S").addChild(sRoot).addChild(
      sameBaseDoc.createNode("mesh").setMesh(
        sameBaseDoc.createMesh("m").addPrimitive(
          sameBaseDoc.createPrimitive().setAttribute("POSITION", sp).setAttribute("JOINTS_0", sj).setAttribute("WEIGHTS_0", sw),
        ),
      ).setSkin(sSkin),
    );
    const sameBaseBytes = await io.writeBinary(sameBaseDoc);

    const sameDonorDoc = await io.readBinary(sameBaseBytes);
    const sdBuf = sameDonorDoc.getRoot().listBuffers()[0]!;
    const sdChild1 = sameDonorDoc.getRoot().listNodes().find((n) => n.getName() === "spine")!;
    const sdChild2 = sameDonorDoc.getRoot().listNodes().find((n) => n.getName() === "head")!;
    const sdTimes = sameDonorDoc.createAccessor().setType("SCALAR").setArray(new Float32Array([0, 0.5, 1.0])).setBuffer(sdBuf);
    const sdAnim = sameDonorDoc.createAnimation("stretch_pose");
    const c1Vals = new Float32Array([0.05, 0.45, 0.10, 0.0, 0.20, 0.0, 0.05, 0.45, 0.10]);
    const c2Vals = new Float32Array([-0.04, 0.36, 0.08, 0.0, 0.15, 0.0, -0.04, 0.36, 0.08]);
    const s1 = sameDonorDoc.createAnimationSampler().setInput(sdTimes).setOutput(sameDonorDoc.createAccessor().setType("VEC3").setArray(c1Vals).setBuffer(sdBuf));
    const s2 = sameDonorDoc.createAnimationSampler().setInput(sdTimes).setOutput(sameDonorDoc.createAccessor().setType("VEC3").setArray(c2Vals).setBuffer(sdBuf));
    sdAnim
      .addSampler(s1).addChannel(sameDonorDoc.createAnimationChannel().setTargetNode(sdChild1).setTargetPath("translation").setSampler(s1))
      .addSampler(s2).addChannel(sameDonorDoc.createAnimationChannel().setTargetNode(sdChild2).setTargetPath("translation").setSampler(s2));
    const sameDonorBytes = await io.writeBinary(sameDonorDoc);

    const mergedStretch = await mergeGlbAnimations({
      baseRiggedBytes: sameBaseBytes,
      donors: [{ clipName: "stretch_pose", bytes: sameDonorBytes }],
    });
    const outStretchDoc = await io.readBinary(mergedStretch.bytes);
    const outStretchAnim = outStretchDoc.getRoot().listAnimations()[0]!;
    const outC1 = Array.from(
      outStretchAnim.listChannels().find((c) => c.getTargetNode()?.getName() === "spine")!.getSampler()!.getOutput()!.getArray()!,
    );
    const outC2 = Array.from(
      outStretchAnim.listChannels().find((c) => c.getTargetNode()?.getName() === "head")!.getSampler()!.getOutput()!.getArray()!,
    );
    // Exact legitimate first-frame offsets preserved verbatim (NOT rejected or rescaled!)
    for (let i = 0; i < c1Vals.length; i++) {
      expect(outC1[i]).toBeCloseTo(c1Vals[i]!, 5);
      expect(outC2[i]).toBeCloseTo(c2Vals[i]!, 5);
    }
  });
});
