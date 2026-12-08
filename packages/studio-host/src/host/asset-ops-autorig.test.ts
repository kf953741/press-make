/**
 * Item 66 · Studio Host slot adoption tests for `adaptLocalModelForSlotIfNeeded`.
 * Proves:
 * 1. Replacing an animated, rigged fighter slot with a static A-pose humanoid GLB now SUCCEEDS
 *    through zero-Blender Tier 2 local auto-rigging (no longer rejected pre-rig on animationCount=0,
 *    never suggests installing Blender).
 * 2. Replacing with a fused-limb static humanoid is rejected with exact Chinese copy (`姿势或肢体粘连较严重...`),
 *    never suggesting Blender.
 * 3. Non-humanoid / rigged-without-clips / static-prop slots strictly preserve no-downgrade guards.
 */

import { describe, expect, it } from "vitest";
import {
  generateProceduralGlbBuffer,
  inspectGlbBufferAsync,
  LOCAL_RIG_DIAGNOSTIC_FUSED_ZH,
  type ActorContractFile,
} from "@pressmake/core";
import { buildAnimatedSkinnedHumanoidGlb } from "../../../core/src/humanoid-glb.fixture.js";
import { buildStaticHumanoidGlb } from "../../../core/src/humanoid-rig/test-fixtures.js";
import { sha256Hex } from "@pressmake/protocol/node";
import { adaptLocalModelForSlotIfNeeded } from "./asset-ops.js";

describe("Item 66 · asset-ops static humanoid replacement via Tier 2 local auto-rigging", () => {
  it("adapts a static A-pose humanoid replacing a rigged animated fighter slot without Blender", async () => {
    const beforeRigged = buildAnimatedSkinnedHumanoidGlb({ includeMorphTarget: false });
    const beforeInspect = await inspectGlbBufferAsync(beforeRigged);
    expect(beforeInspect.hasSkinningAttributes).toBe(true);
    expect(beforeInspect.animationCount).toBeGreaterThanOrEqual(2);

    // Static A-pose replacement (0 skins, 0 animations, off-scale & ungrounded)
    const afterStatic = await buildStaticHumanoidGlb({
      variant: "a-pose",
      targetTriangles: 2_800,
      heightMeters: 0.42,
      rootOffset: [0.5, -0.2, 0.2],
    });
    const afterInspect = await inspectGlbBufferAsync(afterStatic);
    expect(afterInspect.hasSkinningAttributes).toBe(false);
    expect(afterInspect.animationCount).toBe(0);

    const previousContract: ActorContractFile = {
      schemaVersion: 1,
      actorId: "hero-astral-blade",
      role: "humanoid_actor",
      stylePreset: "pbr",
      sourceGlbPath: "assets/models/hero.glb",
      sourceGlbSha256: sha256Hex(beforeRigged),
      heightMeters: 1.75,
      recommendedScale: 1,
      pivotOffsetY: 0,
      pivotGrounded: true,
      skinCount: 1,
      jointCount: 36,
      hasSkinningAttributes: true,
      humanoidRigCoverage: 1,
      readyForAnimation: true,
      boneMap: { hips: "hips" },
      sockets: {
        footLeft: [0.1, 0, 0],
        footRight: [-0.1, 0, 0],
        backpack: [0, 1.2, -0.15],
        handRight: [-0.35, 0.9, 0],
        head: [0, 1.6, 0],
      },
      collider: { kind: "capsule", radius: 0.25, height: 1.75, width: 0.6, depth: 0.4 },
      pipelineVersion: "pressmake-actor-v1",
      warnings: [],
    };

    const result = await adaptLocalModelForSlotIfNeeded({
      slot: {
        slotId: "hero-astral-blade",
        label: "主角剑客",
        adoptedPath: "assets/models/hero.glb",
      },
      beforeBytes: beforeRigged,
      afterBytes: afterStatic,
      maxFileBytes: 25 * 1024 * 1024,
      previousContract,
    });

    expect(result.contract).not.toBeNull();
    expect(result.contract!.rigRoute).toBe("local-autorig");
    expect(result.contract!.rigOutcome).toBe("verified");
    expect(result.contract!.readyForAnimation).toBe(true);
    expect(result.contract!.originalSourceGlbSha256).toBe(sha256Hex(afterStatic));

    const adaptedInspect = await inspectGlbBufferAsync(result.bytes);
    expect(adaptedInspect.hasSkinningAttributes).toBe(true);
    expect(adaptedInspect.jointCount).toBe(22);
    expect(adaptedInspect.humanoidRigCoverage).toBe(1);
    expect(adaptedInspect.playableAnimationCount).toBe(10);
    expect(adaptedInspect.bounds!.min[1]).toBeCloseTo(0, 2);
    expect(adaptedInspect.bounds!.max[1]).toBeCloseTo(1.75, 2);

    await expect(adaptLocalModelForSlotIfNeeded({
      slot: { slotId: "hero-astral-blade", adoptedPath: "assets/models/hero.glb" },
      beforeBytes: beforeRigged,
      afterBytes: afterStatic,
      maxFileBytes: 25 * 1024 * 1024,
      previousContract: { ...previousContract, clipMap: { light: "Attack" } },
    })).rejects.toThrow("调整后的角色缺少原槽位指定的动画");
  });

  it("rejects a fused static humanoid replacement with exact Chinese copy and NEVER suggests installing Blender", async () => {
    const beforeRigged = buildAnimatedSkinnedHumanoidGlb({ includeMorphTarget: false });
    const fusedStatic = await buildStaticHumanoidGlb({ variant: "fused-hands", targetTriangles: 2_400 });

    let caughtError: Error | null = null;
    try {
      await adaptLocalModelForSlotIfNeeded({
        slot: {
          slotId: "hero-fighter",
          label: "格斗主角",
          adoptedPath: "assets/models/hero.glb",
        },
        beforeBytes: beforeRigged,
        afterBytes: fusedStatic,
        maxFileBytes: 25 * 1024 * 1024,
      });
    } catch (err) {
      caughtError = err as Error;
    }

    expect(caughtError).not.toBeNull();
    expect(caughtError!.message).toContain(LOCAL_RIG_DIAGNOSTIC_FUSED_ZH);
    expect(caughtError!.message).not.toMatch(/Blender/i);
  });

  it("preserves strict no-downgrade rules when a static crate tries to replace a static prop with wildly mismatched aspect or an already-rigged actor with 0 clips replaces an animated fighter", async () => {
    const beforeRigged = buildAnimatedSkinnedHumanoidGlb({ includeMorphTarget: false });
    // Static prop with completely mismatched aspect (tall pillar replacing wide crate)
    const crateBefore = generateProceduralGlbBuffer({ preset: "crate", scale: 1.0 }).glbBuffer;
    const treeAfter = generateProceduralGlbBuffer({ preset: "tree", scale: 1.0 }).glbBuffer;
    await expect(
      adaptLocalModelForSlotIfNeeded({
        slot: { slotId: "prop-crate-01", adoptedPath: "assets/models/crate.glb" },
        beforeBytes: crateBefore,
        afterBytes: treeAfter,
        maxFileBytes: 25 * 1024 * 1024,
      }),
    ).rejects.toThrow();

    // Non-humanoid creature role cannot auto-rig a static mesh into a rigged slot
    const creatureContract: ActorContractFile = {
      schemaVersion: 1,
      actorId: "boss-dragon",
      role: "creature_actor",
      stylePreset: "pbr",
      sourceGlbPath: "assets/models/boss.glb",
      sourceGlbSha256: sha256Hex(beforeRigged),
      heightMeters: 1.75,
      recommendedScale: 1,
      pivotOffsetY: 0,
      pivotGrounded: true,
      skinCount: 1,
      jointCount: 36,
      hasSkinningAttributes: true,
      humanoidRigCoverage: 1,
      readyForAnimation: true,
      boneMap: { hips: "hips" },
      sockets: {
        footLeft: [0.1, 0, 0],
        footRight: [-0.1, 0, 0],
        backpack: [0, 1.2, -0.15],
        handRight: [-0.35, 0.9, 0],
        head: [0, 1.6, 0],
      },
      collider: { kind: "capsule", radius: 0.25, height: 1.75, width: 0.6, depth: 0.4 },
      pipelineVersion: "pressmake-actor-v1",
      warnings: [],
    };
    const staticHumanoid = await buildStaticHumanoidGlb({ variant: "a-pose", targetTriangles: 1_400 });
    await expect(
      adaptLocalModelForSlotIfNeeded({
        slot: { slotId: "boss-dragon", adoptedPath: "assets/models/boss.glb" },
        beforeBytes: beforeRigged,
        afterBytes: staticHumanoid,
        maxFileBytes: 25 * 1024 * 1024,
        previousContract: creatureContract,
      }),
    ).rejects.toThrow(/缺少原模型所需的动画|缺少原模型所需的骨骼/);
  });
});
