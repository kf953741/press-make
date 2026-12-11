import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalCasStore,
  assessGlbRuntimeIntakeAsync,
  inspectGlbDracoCoverage,
} from "@pressmake/core";
import {
  PlaywrightPlaytestRunner,
  chromiumPlatformArgs,
  chromiumRenderingArgs,
  resolveChromiumBinary,
  startSealedArtifactServer,
} from "@pressmake/playtest";
import { AssetsManifestSchema, type GameSnapshot } from "@pressmake/protocol";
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

function readGameSnapshot(): GameSnapshot {
  return (globalThis as unknown as { __PRESSMAKE__: { getSnapshot(): GameSnapshot } })
    .__PRESSMAKE__.getSnapshot();
}

function readDriverPoseSample(): { boneCount: number; poseDelta: number; poseChecksum: number } {
  return (
    globalThis as unknown as {
      __PRESSMAKE__: {
        getDriverPoseSample(): { boneCount: number; poseDelta: number; poseChecksum: number };
      };
    }
  ).__PRESSMAKE__.getDriverPoseSample();
}

async function verifyVoxaHeroRuntime(artifact: Parameters<typeof startSealedArtifactServer>[0]) {
  const server = await startSealedArtifactServer(artifact);
  try {
    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      chromiumSandbox: true,
      args: [...chromiumPlatformArgs(), ...chromiumRenderingArgs(true, process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1")],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      const bootStart = performance.now();
      await page.goto(`${server.baseUrl}/?seed=42&scene=main`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForFunction(
        () => {
          const btn = document.getElementById("btn-start") as HTMLButtonElement | null;
          const hook = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => unknown } }).__PRESSMAKE__;
          return Boolean(btn && !btn.disabled && typeof hook?.getSnapshot === "function");
        },
        undefined,
        { timeout: 25_000 },
      );
      const bootMs = performance.now() - bootStart;
      expect(bootMs, `Expected snappy first-open boot, got ${bootMs.toFixed(0)}ms`).toBeLessThan(
        process.env.CI === "true" ? 20_000 : 10_000,
      );

      // Verify Voxa3D 4-wheel articulated kart + 52-bone animated driver on menu
      const menuSnap = await page.evaluate(readGameSnapshot);
      const menuPose1 = await page.evaluate(readDriverPoseSample);
      expect(menuSnap.phase).toBe("menu");
      expect(menuSnap.metrics).toMatchObject({
        heroAssetKind: "glb-hero",
        articulatedWheels: true,
        frontWheelCount: 2,
        rearWheelCount: 2,
        driverArticulation: "skinned-animated-driver",
        driverBoneCount: 52,
      });
      expect(menuPose1.boneCount).toBe(52);

      await page.waitForTimeout(300);
      const menuPose2 = await page.evaluate(readDriverPoseSample);
      expect(menuPose2.poseChecksum).not.toBe(menuPose1.poseChecksum);
      expect(Math.max(menuPose1.poseDelta, menuPose2.poseDelta)).toBeGreaterThan(0.001);

      // Click Start and verify instant phase transition + live bone playback while accelerating
      const startClickAt = performance.now();
      await page.locator("#btn-start").click();
      await expect
        .poll(async () => (await page.evaluate(readGameSnapshot)).phase, { timeout: 5_000 })
        .toBe("playing");
      const startClickMs = performance.now() - startClickAt;
      expect(startClickMs, `Expected snappy start click, got ${startClickMs.toFixed(0)}ms`).toBeLessThan(
        process.env.CI === "true" ? 3_000 : 1_500,
      );

      // Verify 3-2-1 countdown starts cleanly on the 3-lap format, then hold throttle across 1 -> GO for Rocket Start!
      const startSnap = await page.evaluate(readGameSnapshot);
      expect(startSnap.metrics).toMatchObject({
        totalLaps: 3,
        countdownDone: false,
        raceStarted: false,
      });

      await expect
        .poll(async () => Number((await page.evaluate(readGameSnapshot)).metrics.countdownStage), { timeout: 3_500 })
        .toBeLessThanOrEqual(1);
      await page.keyboard.down("ArrowUp");
      await expect
        .poll(async () => (await page.evaluate(readGameSnapshot)).metrics.countdownDone, { timeout: 3_500 })
        .toBe(true);
      await page.waitForTimeout(350);
      const playPose1 = await page.evaluate(readDriverPoseSample);
      await page.waitForTimeout(300);
      const playSnap2 = await page.evaluate(readGameSnapshot);
      const playPose2 = await page.evaluate(readDriverPoseSample);
      await page.keyboard.up("ArrowUp");

      expect(playSnap2.metrics).toMatchObject({
        raceStarted: true,
        countdownDone: true,
        totalLaps: 3,
        perfectStart: true,
        articulatedWheels: true,
        frontWheelCount: 2,
        rearWheelCount: 2,
        driverArticulation: "skinned-animated-driver",
        driverBoneCount: 52,
      });
      expect(Number(playSnap2.metrics.speed)).toBeGreaterThan(0);
      expect(playPose2.poseChecksum).not.toBe(playPose1.poseChecksum);
      expect(Math.max(playPose1.poseDelta, playPose2.poseDelta)).toBeGreaterThan(0.001);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      await page.close();
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
}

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
        expect(built.manifest.files.some((file) => file.path.toLowerCase().endsWith(".wasm"))).toBe(false);

        const assetsManifest = AssetsManifestSchema.parse(
          JSON.parse(await readFile(path.join(staging.stagingWorkspace, "src/assets.manifest.json"), "utf8")),
        );
        expect(assetsManifest.slots.map((slot) => slot.slotId)).toEqual(
          expect.arrayContaining(["voxa-kart", "voxa-driver", "driver-ace", "driver-nova", "kart-dart", "kart-manta"]),
        );
        const voxaKartSlot = assetsManifest.slots.find((slot) => slot.slotId === "voxa-kart");
        const voxaDriverSlot = assetsManifest.slots.find((slot) => slot.slotId === "voxa-driver");
        expect(voxaKartSlot).toMatchObject({
          kind: "model3d",
          adoptedPath: "assets/models/voxa_kart.glb",
          provenance: { source: "generated", license: "pressmake-original", provider: "Voxa3D" },
        });
        expect(voxaDriverSlot).toMatchObject({
          kind: "model3d",
          adoptedPath: "assets/models/voxa_driver.glb",
          provenance: { source: "generated", license: "pressmake-original", provider: "Voxa3D" },
        });
        for (const slot of assetsManifest.slots) {
          expect(built.manifest.files).toContainEqual(
            expect.objectContaining({ path: slot.adoptedPath, sha256Hex: slot.adoptedHash }),
          );
        }

        const kartGlb = await readFile(path.join(staging.stagingWorkspace, voxaKartSlot!.adoptedPath));
        const driverGlb = await readFile(path.join(staging.stagingWorkspace, voxaDriverSlot!.adoptedPath));
        expect(inspectGlbDracoCoverage(kartGlb).fullCoverage).toBe(true);
        expect(inspectGlbDracoCoverage(driverGlb).fullCoverage).toBe(true);
        const kartIntake = await assessGlbRuntimeIntakeAsync(kartGlb, {
          profile: "articulated-vehicle",
          role: "vehicle_prop",
          budgetTier: "hero",
        });
        expect(kartIntake.status).toBe("eligible-for-scene-review");
        expect(kartIntake.issues).toEqual([]);
        expect(kartIntake.actual.wheelNodes).toBe(4);
        const driverIntake = await assessGlbRuntimeIntakeAsync(driverGlb, {
          profile: "animated-humanoid",
          role: "humanoid_actor",
          budgetTier: "hero",
        });
        expect(driverIntake.status).toBe("eligible-for-scene-review");
        expect(driverIntake.issues).toEqual([]);
        expect(driverIntake.actual).toMatchObject({
          jointCount: 52,
          mappedHumanoidCoverage: 1,
          hasUsableHumanoidRig: true,
          animationClips: 3,
          animationReadiness: "clips",
        });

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

      await verifyVoxaHeroRuntime(sealed);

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
