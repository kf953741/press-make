/**
 * Pipeline integration tests for Tier 2 zero-Blender local auto-rigging inside `processActorGlbInWorkspace`.
 * Proves:
 * - Blender-absent (`discoverBlenderCli` mocked false) & offline execution
 * - `autoRig: true` NO LONGER disables zero-Blender local path!
 * - `art-source/` raw master remains bit-for-bit untouched; `originalSourceGlbSha256` recorded separately
 * - Newly rigged uncompressed GLB vs Draco-decoded candidate equivalence gate
 * - Fused-limb humanoid cleanly returns `needs-pins` diagnostic without falling back to Blender
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import * as blenderTools from "../blender-tools.js";
import { processActorGlbInWorkspace, validateActorContractFile } from "../actor-pipeline.js";
import { assessGlbRuntimeIntakeAsync } from "../glb-runtime-intake.js";
import { readGlbDocument } from "../glb.js";
import {
  CANONICAL_COMBAT_CLIP_MAP,
  LOCAL_RIG_DIAGNOSTIC_FUSED_ZH,
} from "./types.js";
import { buildStaticHumanoidGlb } from "./test-fixtures.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Item 66 · actor-pipeline Tier 2 local auto-rigging integration", () => {
  it("rigs a static A-pose humanoid offline with Blender absent, preserves art-source master, and records separate provenance hashes", async () => {
    const discovery = vi.spyOn(blenderTools, "discoverBlenderCli").mockResolvedValue({
      found: false,
      compatible: false,
      version: null,
      binaryPath: null,
      realPath: null,
      source: "none",
      diagnostic: null,
    });
    try {
      const ws = await mkdtemp(path.join(os.tmpdir(), "pm-local-autorig-pipe-"));
      tempDirs.push(ws);
      await mkdir(path.join(ws, "art-source"), { recursive: true });
      const rawStatic = await buildStaticHumanoidGlb({
        variant: "a-pose",
        targetTriangles: 3_200,
        heightMeters: 0.45,
        rootOffset: [0.8, -0.3, 0.4],
      });
      const rawHash = sha256Hex(rawStatic);
      await writeFile(path.join(ws, "art-source", "voxa-hero_raw.glb"), rawStatic);

      const res = await processActorGlbInWorkspace({
        workspaceDir: ws,
        inputRelPath: "art-source/voxa-hero_raw.glb",
        outputRelPath: "assets/models/hero.glb",
        actorId: "hero-local",
        role: "humanoid_actor",
        targetHeightMeters: 1.75,
        autoRig: true,
        preferWasm: true,
        draco: true,
      });

      // Blender must NEVER be invoked when Tier 2 local auto-rigging succeeds!
      expect(discovery).not.toHaveBeenCalled();
      expect(res.ok).toBe(true);
      expect(res.mode).toBe("local-autorig");
      expect(res.blenderVersion).toBeNull();
      expect(res.readyForAnimation).toBe(true);
      expect(res.originalSourceGlbSha256).toBe(rawHash);
      expect(res.outputSha256).not.toBe(rawHash);
      expect(res.rigResult?.derivedGlbSha256).toBe(res.outputSha256);

      // Raw source master under art-source/ must remain bit-for-bit untouched
      const sourceAfter = await readFile(path.join(ws, "art-source", "voxa-hero_raw.glb"));
      expect(sha256Hex(sourceAfter)).toBe(rawHash);

      // Validated sidecar contains full local auto-rig provenance, clipMap, and socketMap
      const sidecar = validateActorContractFile(
        JSON.parse(await readFile(path.join(ws, res.contractPath), "utf8")),
      );
      expect(sidecar.sourceGlbSha256).toBe(res.outputSha256);
      expect(sidecar.originalSourceGlbSha256).toBe(rawHash);
      expect(sidecar.rigRoute).toBe("local-autorig");
      expect(sidecar.rigOutcome).toBe("verified");
      expect(sidecar.clipMap).toEqual(CANONICAL_COMBAT_CLIP_MAP);
      expect(sidecar.socketMap?.weaponGrip).toBe("Socket_weaponGrip");
      expect(sidecar.socketMap?.portraitAim).toBe("Socket_portraitAim");
      expect(sidecar.jointCount).toBe(22);
      expect(sidecar.humanoidRigCoverage).toBe(1);

      // Runtime intake classifies the output as verified animated-humanoid with 10 playable clips
      const derivedBytes = await readFile(path.join(ws, res.outputPath));
      const intake = await assessGlbRuntimeIntakeAsync(derivedBytes, {
        profile: "animated-humanoid",
        budgetTier: "hero",
      });
      expect(intake.status).toBe("eligible-for-scene-review");
      expect(intake.issues).toEqual([]);
      expect(intake.actual.animationReadiness).toBe("clips");
      expect(intake.actual.animationClips).toBe(10);

      // Reprocessing a verified rig uses the existing skin and clips even if autoRig is still selected.
      const preserved = await processActorGlbInWorkspace({
        workspaceDir: ws, inputRelPath: res.outputPath, autoRig: true, targetHeightMeters: 1.75,
      });
      expect(preserved.rigResult).toBeUndefined();
      expect(preserved.contract.rigRoute).toBe("local-autorig");
      expect(preserved.contract.originalSourceGlbSha256).toBe(rawHash);
      expect(preserved.contract.clipMap).toEqual(CANONICAL_COMBAT_CLIP_MAP);
      expect(preserved.outputSha256).toBe(res.outputSha256);

      const contractBefore = await readFile(path.join(ws, preserved.contractPath));
      const fused = await buildStaticHumanoidGlb({ variant: "fused-hands" });
      await writeFile(path.join(ws, "art-source", "fused_raw.glb"), fused);
      await expect(processActorGlbInWorkspace({
        workspaceDir: ws, inputRelPath: "art-source/fused_raw.glb", outputRelPath: res.outputPath,
        autoRig: true,
      })).rejects.toThrow(LOCAL_RIG_DIAGNOSTIC_FUSED_ZH);
      expect(await readFile(path.join(ws, res.outputPath))).toEqual(derivedBytes);
      expect(await readFile(path.join(ws, res.contractPath))).toEqual(contractBefore);
    } finally {
      discovery.mockRestore();
    }
  });

  it("applies facing yaw once and keeps preprocessing and runtime hashes distinct", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-local-autorig-provenance-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "art-source"), { recursive: true });
    const raw = await buildStaticHumanoidGlb({ targetTriangles: 3_600, yawDeg: 90 });
    await writeFile(path.join(ws, "art-source/raw.glb"), raw);
    const outcome = await processActorGlbInWorkspace({
      workspaceDir: ws, inputRelPath: "art-source/raw.glb", outputRelPath: "assets/models/hero.glb",
      autoRig: true, facingYawDeg: -90, maxTriangles: 3_000,
    });
    const finalBytes = await readFile(path.join(ws, outcome.outputPath));
    expect(outcome.mode).toBe("local-autorig");
    expect(outcome.contract.facingYawDeg).toBeUndefined();
    expect(outcome.rigResult?.facingYawDeg).toBe(-90);
    const originalHash = sha256Hex(raw);
    const prepHash = outcome.rigResult?.rigInputGlbSha256;
    expect(prepHash).toMatch(/^[a-f0-9]{64}$/);
    expect(prepHash).not.toBe(originalHash);
    expect(outcome.contract.originalSourceGlbSha256).toBe(originalHash);
    expect(outcome.contract.sourceGlbSha256).toBe(sha256Hex(finalBytes));
    expect(readGlbDocument(finalBytes).doc.asset).toMatchObject({
      extras: { pressmake: { localAutoRig: { originalSourceGlbSha256: originalHash, rigInputGlbSha256: prepHash } } },
    });
    expect(await readFile(path.join(ws, "art-source/raw.glb"))).toEqual(raw);
  });

  it("refuses to fake-rig a fused-limbs humanoid and surfaces exact Chinese diagnostic without invoking Blender", async () => {
    const discovery = vi.spyOn(blenderTools, "discoverBlenderCli").mockResolvedValue({
      found: true,
      compatible: true,
      version: "4.3.0",
      binaryPath: "/fake/blender-must-not-run",
      realPath: "/fake/blender-must-not-run",
      source: "configured",
      diagnostic: null,
    });
    try {
      const ws = await mkdtemp(path.join(os.tmpdir(), "pm-local-autorig-fused-"));
      tempDirs.push(ws);
      await mkdir(path.join(ws, "art-source"), { recursive: true });
      const fused = await buildStaticHumanoidGlb({ variant: "fused-hands", targetTriangles: 2_400 });
      await writeFile(path.join(ws, "art-source", "fused_raw.glb"), fused);

      const res = await processActorGlbInWorkspace({
        workspaceDir: ws,
        inputRelPath: "art-source/fused_raw.glb",
        outputRelPath: "assets/models/fused.glb",
        role: "humanoid_actor",
        targetHeightMeters: 1.75,
        autoRig: true,
      });

      // Even if Blender is present on disk, fused-limb veto MUST NOT bypass local auto-rigging into Blender!
      expect(discovery).not.toHaveBeenCalled();
      expect(res.mode).not.toBe("local-autorig");
      expect(res.readyForAnimation).toBe(false);
      expect(res.rigResult?.status).toBe("needs-pins");
      expect(res.warnings).toContain(LOCAL_RIG_DIAGNOSTIC_FUSED_ZH);
      expect(res.contract.rigOutcome).toBe("needs-pins");
    } finally {
      discovery.mockRestore();
    }
  });
});
