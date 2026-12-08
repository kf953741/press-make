/**
 * Item 66 · Three.js Runtime Integration Proof:
 * Loads a locally auto-rigged 22-joint + 10-clip CC0 humanoid GLB into Three.js,
 * proves `cloneCharacterVisual` isolation between P1 & P2, verifies `createCharacterAnimationController`
 * (`strictClipBinding: true`, all 9 combat slots bound with `simplifiedMotion: false`),
 * fixed-tick active hit windows, hit-stop, KO hold, and `resolveActorSockets` (`weaponGrip`, `portraitAim`, etc.).
 */

import { describe, expect, it } from "vitest";
import {
  CANONICAL_COMBAT_CLIP_MAP,
  runLocalHumanoidAutoRig,
} from "../../core/dist/humanoid-rig/index.js";
import { buildStaticHumanoidGlb } from "../../core/dist/humanoid-rig/test-fixtures.js";
import { optimizeGlbZeroBlender } from "../../core/dist/glb-wasm-optimizer.js";
import { createConfiguredGltfLoader } from "./actor-loader.js";
import { cloneCharacterVisual, createCharacterAnimationController } from "./character-controller.js";
import { resolveActorSockets } from "./socket-resolver.js";

describe("Item 66 · Three-runtime local auto-rigged character controller & socket integration", () => {
  it.each([false, true])("loads the baked GLB with production decoders (Draco=%s) and binds all combat slots", async (draco) => {
    const rawGlb = await buildStaticHumanoidGlb({ variant: "a-pose", targetTriangles: 1_800 });
    const rigged = await runLocalHumanoidAutoRig(rawGlb);
    expect(rigged.status).toBe("verified");
    expect(rigged.bytes).toBeDefined();

    let bytes = rigged.bytes!;
    if (draco) {
      const optimized = await optimizeGlbZeroBlender(bytes, {
        targetPolycount: 100_000, draco: true, skipSimplify: true, textureEncoding: "preserve",
      });
      expect(optimized.dracoEncoded).toBe(true);
      expect(optimized.rigEquivalence?.equivalent).toBe(true);
      bytes = optimized.bytes;
    }
    const loaded = await createConfiguredGltfLoader().parseAsync(Uint8Array.from(bytes).buffer, "");
    expect(loaded.animations.length).toBe(10);

    const p1Visual = cloneCharacterVisual(loaded.scene);
    const p2Visual = cloneCharacterVisual(loaded.scene);

    const p1 = createCharacterAnimationController({
      visualRoot: p1Visual,
      actorId: "p1-fighter",
      clips: loaded.animations,
      clipMap: CANONICAL_COMBAT_CLIP_MAP,
      strictClipBinding: true,
    });
    const p2 = createCharacterAnimationController({
      visualRoot: p2Visual,
      actorId: "p2-fighter",
      clips: loaded.animations,
      clipMap: CANONICAL_COMBAT_CLIP_MAP,
      strictClipBinding: true,
    });

    const diag = p1.getAnimationDiagnostics();
    expect(diag.simplifiedMotion).toBe(false);
    expect(diag.hasRiggedBones).toBe(true);
    expect(diag.clipCount).toBe(10);
    for (const slot of ["idle", "move", "run", "block", "light", "heavy", "special", "hit", "ko"] as const) {
      expect(diag.slotSources[slot]).toBe("clip");
    }

    // All 8 semantic sockets resolve (even without passing explicit socketMap!)
    const p1Sockets = resolveActorSockets(p1Visual);
    const p2Sockets = resolveActorSockets(p2Visual);
    for (const key of ["head", "leftHand", "rightHand", "leftFoot", "rightFoot", "chest", "weaponGrip", "portraitAim"] as const) {
      expect(p1Sockets.getSocket(key)).not.toBeNull();
    }

    const restGrip = p1Sockets.getSocketWorldPosition("weaponGrip")!.clone();
    expect(p1.playAction({ kind: "heavy" })).toBe(true);
    p2.setLocomotion({ speed: 0, guarding: true });

    let activeOpened = -1;
    let activeClosed = -1;
    for (let tick = 1; tick <= 28; tick++) {
      const d1 = p1.stepFixed({ tick, dt: 1 / 60 });
      p2.stepFixed({ tick, dt: 1 / 60 });
      if (d1.activeWindowOpen && activeOpened === -1) activeOpened = tick;
      if (!d1.activeWindowOpen && activeOpened !== -1 && activeClosed === -1) activeClosed = tick;
      if (tick === 12) {
        p1Visual.updateMatrixWorld(true);
        p2Visual.updateMatrixWorld(true);
        const p1Grip = p1Sockets.getSocketWorldPosition("weaponGrip")!;
        const p2Grip = p2Sockets.getSocketWorldPosition("weaponGrip")!;
        // Heavy slash drives real wrist/grip motion and P1/P2 skeletons remain completely isolated!
        expect(p1Grip.distanceTo(restGrip)).toBeGreaterThan(0.15);
        expect(p1Grip.distanceTo(p2Grip)).toBeGreaterThan(0.10);
      }
    }
    expect(activeOpened).toBeGreaterThanOrEqual(9);
    expect(activeClosed).toBeGreaterThan(activeOpened);

    // Hit-stop freezes visual playback deterministically
    expect(p1.playAction({ kind: "light", force: true })).toBe(true);
    expect(p1.stepFixed({ tick: 40, dt: 1 / 60, hitStopped: true }).hitStopped).toBe(true);

    // KO clamps into ko-hold
    expect(p1.playAction({ kind: "ko", force: true })).toBe(true);
    let koDiag = p1.getAnimationDiagnostics();
    for (let tick = 41; tick <= 80; tick++) {
      koDiag = p1.stepFixed({ tick, dt: 1 / 60 });
    }
    expect(koDiag.isKo).toBe(true);
    expect(koDiag.actionPhase).toBe("ko-hold");

    p1.dispose();
    p2.dispose();
  });
});
