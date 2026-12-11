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
    ).rejects.toThrow(/0 channels matching/);
  });
});
