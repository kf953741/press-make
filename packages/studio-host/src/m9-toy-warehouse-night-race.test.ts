import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalCasStore } from "@pressmake/core";
import { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import { createStudioEngineAdapter, initStudioProject } from "./index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}, 60_000);

describe("M9 — Toy Warehouse Night Race Curated 3D Template", () => {
  it(
    "scaffolds, validates, builds, playtests and exports 'toy-warehouse-night-race'",
    async () => {
      const target = {
        skeletonId: "toy-warehouse-night-race",
        expectedEngine: "three-3d" as const,
        expectedSceneId: "main",
      };
      const playtest = new PlaywrightPlaytestRunner();
      const root = await makeTempDir(`pm-m9-${target.skeletonId}-`);
      const projectDir = path.join(root, target.skeletonId);
      const { project, canonicalWorkspaceDir } = await initStudioProject({
        targetDir: projectDir,
        name: `Test ${target.skeletonId}`,
        skeletonId: target.skeletonId,
        playtestSuiteVersion: playtest.suiteVersion,
      });
      expect(project.engineId).toBe(target.expectedEngine);
      expect(project.skeletonId).toBe(target.skeletonId);

      const engine = createStudioEngineAdapter(project.engineId);
      const profile = engine.playtestProfile(project);
      expect(profile.defaultSceneId).toBe(target.expectedSceneId);

      const store = new LocalCasStore(path.join(canonicalWorkspaceDir, ".pressmake", "cas"));
      await store.init();
      const { sourceRev } = await store.snapshotSource(canonicalWorkspaceDir);
      const staging = await store.createIsolatedStagingFromSourceRev(sourceRev);

      let sealed;
      try {
        const val = await engine.validate(staging.stagingWorkspace, { timeoutMs: 45_000 });
        expect(val.ok, `${target.skeletonId} validation issues: ${JSON.stringify(val.issues)}`).toBe(true);

        const built = await engine.build(staging.stagingWorkspace, staging.stagingOutDir, { timeoutMs: 45_000 });
        expect(built.builtFromSourceRev).toBe(sourceRev);
        sealed = await store.sealBuiltOutput({
          rawOutDir: built.outDir,
          engineId: engine.id,
          entry: built.manifest.entry,
          servingProfile: built.manifest.servingProfile,
          durationMs: built.durationMs,
          warnings: built.warnings,
          expectedArtifactDigestHex: built.artifactDigestHex,
        });
      } finally {
        await staging.cleanup();
      }

      const evidenceDir = path.join(store.evidenceDir, `m9-${target.skeletonId}`);
      const evidence = await playtest.run({
        artifact: sealed,
        profile,
        seed: 42,
        startSceneId: profile.defaultSceneId,
        evidenceOutputDir: evidenceDir,
        evidenceBaseDir: store.storeRoot,
        signal: AbortSignal.timeout(720_000),
      });

      const failures = evidence.assertions.filter((a) => !a.passed);
      expect(
        evidence.promotable,
        `${target.skeletonId} playtest failures: ${JSON.stringify({
          failures,
          console: evidence.consoleErrors,
          page: evidence.pageErrors,
          quality: evidence.qualityAssessment?.rejectionReasons,
        })}`,
      ).toBe(true);
      expect(evidence.verificationLevel).toBe("gameplay_verified");
      expect(failures).toEqual([]);
    },
    780_000,
  );
});
