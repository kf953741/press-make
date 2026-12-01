import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalCasStore } from "@pressmake/core";
import { PlaywrightPlaytestRunner, resolveChromiumBinary, startSealedArtifactServer } from "@pressmake/playtest";
import { AssetsManifestSchema, type GameSnapshot } from "@pressmake/protocol";
import { chromium, type Page } from "playwright-core";
import {
  STUDIO_ENGINE_CATALOG,
  STUDIO_TEMPLATE_CATALOG,
  createStudioEngineAdapter,
  exportSealedArtifactToSingleHtml,
  findStudioTemplate,
  inferEngineIdForSkeleton,
  initStudioProject,
} from "./index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function readGameSnapshot(): GameSnapshot {
  return (globalThis as unknown as { __PRESSMAKE__: { getSnapshot(): GameSnapshot } })
    .__PRESSMAKE__.getSnapshot();
}

async function exercisePixelDashControls(artifact: Parameters<typeof startSealedArtifactServer>[0]) {
  const server = await startSealedArtifactServer(artifact);
  try {
    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      chromiumSandbox: true,
      args: ["--disable-webgl", "--disable-webgl2"],
    });
    try {
      async function checkDash(page: Page, trigger: () => Promise<void>) {
        const before = await page.evaluate(readGameSnapshot);
        expect(before.metrics.boostCharge).toBe(1);
        await trigger();
        await expect.poll(async () => Number((await page.evaluate(readGameSnapshot)).metrics.boostCharge))
          .toBeLessThan(0.8);
        const after = await page.evaluate(readGameSnapshot);
        expect(Number(after.metrics.playerX)).toBeGreaterThan(Number(before.metrics.playerX) + 5);
        await page.locator("#btn-hud-restart").click();
        const restarted = await page.evaluate(readGameSnapshot);
        expect(restarted.metrics.boostCharge).toBe(1);
        expect(restarted.metrics.playerX).toBe(90);
      }

      const url = `${server.baseUrl}/?seed=42&scene=rooftop-run`;
      const desktop = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      await desktop.goto(url);
      await desktop.locator("#btn-start").click();
      await desktop.keyboard.down("Space");
      await expect.poll(async () => Number((await desktop.evaluate(readGameSnapshot)).metrics.playerY))
        .toBeLessThan(310);
      await checkDash(desktop, () => desktop.keyboard.press("ShiftLeft"));
      await desktop.keyboard.up("Space");
      await checkDash(desktop, () => desktop.keyboard.press("ShiftRight"));
      await desktop.close();

      const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      await mobile.goto(url);
      await mobile.locator("#btn-start").tap();
      await checkDash(mobile, () => mobile.locator("#touch-dash").tap());
      await mobile.close();
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
}

describe("M9 — Multi-Genre Curated Playable Template Gallery", () => {
  it("exposes the curated playable templates across Phaser 2D, Three.js 3D, and Godot 4", () => {
    const ids = STUDIO_TEMPLATE_CATALOG.map((t) => t.skeletonId);
    expect(ids).toEqual([
      "sunlit-cove",
      "neon-survivor",
      "pixel-dash",
      "gate-rush",
      "cozy-garden",
      "skyward-drift",
      "voxel-arena",
      "reedlight-post",
      "alpine-drift",
      "lantern-hopper",
      "puzzle-room-3d",
    ]);

    expect(inferEngineIdForSkeleton("neon-survivor")).toBe("phaser-2d");
    expect(inferEngineIdForSkeleton("pixel-dash")).toBe("phaser-2d");
    expect(inferEngineIdForSkeleton("gate-rush")).toBe("phaser-2d");
    expect(inferEngineIdForSkeleton("cozy-garden")).toBe("phaser-2d");
    expect(inferEngineIdForSkeleton("voxel-arena")).toBe("three-3d");
    expect(inferEngineIdForSkeleton("reedlight-post")).toBe("three-3d");
    expect(inferEngineIdForSkeleton("alpine-drift")).toBe("three-3d");
    expect(inferEngineIdForSkeleton("skyward-drift")).toBe("three-3d");
    expect(inferEngineIdForSkeleton("lantern-hopper")).toBe("godot-4");
    expect(inferEngineIdForSkeleton("puzzle-room-3d")).toBe("godot-4");

    const gateRush = findStudioTemplate("gate-rush");
    expect(gateRush?.aspect).toBe("9:16");
    expect(gateRush?.defaultSceneId).toBe("gate-highway");
    expect(findStudioTemplate("reedlight-post")).toMatchObject({
      defaultSceneId: "main",
      coverImage: "./media/tpl-reedlight-post.webp",
    });
    expect(findStudioTemplate("alpine-drift")).toMatchObject({
      defaultSceneId: "alpine-ridge",
      coverImage: "./media/tpl-alpine-drift.webp",
    });

    const phaserCatalog = STUDIO_ENGINE_CATALOG.find((e) => e.engineId === "phaser-2d");
    const threeCatalog = STUDIO_ENGINE_CATALOG.find((e) => e.engineId === "three-3d");
    const godotCatalog = STUDIO_ENGINE_CATALOG.find((e) => e.engineId === "godot-4");
    expect(phaserCatalog?.templates.length).toBe(5);
    expect(threeCatalog?.templates.length).toBe(4);
    expect(godotCatalog?.templates.length).toBe(2);
    for (const tpl of STUDIO_TEMPLATE_CATALOG) {
      expect(tpl.starterPromptRecipes.length).toBeGreaterThanOrEqual(3);
      expect(tpl.palette.length).toBe(3);
    }
  });

  it(
    "scaffolds, validates, builds, playtests, and exports the selected web templates",
    async () => {
      const playtest = new PlaywrightPlaytestRunner();
      const targets: Array<{ skeletonId: string; expectedEngine: "phaser-2d" | "three-3d"; expectedSceneId: string }> = [
        { skeletonId: "neon-survivor", expectedEngine: "phaser-2d", expectedSceneId: "neon-arena" },
        { skeletonId: "pixel-dash", expectedEngine: "phaser-2d", expectedSceneId: "rooftop-run" },
        { skeletonId: "gate-rush", expectedEngine: "phaser-2d", expectedSceneId: "gate-highway" },
        { skeletonId: "voxel-arena", expectedEngine: "three-3d", expectedSceneId: "voxel-bastion" },
        { skeletonId: "reedlight-post", expectedEngine: "three-3d", expectedSceneId: "main" },
        { skeletonId: "alpine-drift", expectedEngine: "three-3d", expectedSceneId: "alpine-ridge" },
      ];

      for (const target of targets) {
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
          if (target.skeletonId === "reedlight-post") {
            const assets = AssetsManifestSchema.parse(JSON.parse(
              await readFile(path.join(staging.stagingWorkspace, "src/assets.manifest.json"), "utf8"),
            ));
            const capybara = assets.slots.find((slot) => slot.slotId === "capybara-model");
            expect(capybara).toMatchObject({ kind: "model3d", adoptedPath: "assets/models/capybara.glb" });
            expect(built.manifest.files).toContainEqual(expect.objectContaining({
              path: capybara?.adoptedPath,
              sha256Hex: capybara?.adoptedHash,
            }));
          }
          if (target.skeletonId === "alpine-drift") {
            const assets = AssetsManifestSchema.parse(JSON.parse(
              await readFile(path.join(staging.stagingWorkspace, "src/assets.manifest.json"), "utf8"),
            ));
            const modelSlots = assets.slots.filter((slot) => slot.kind === "model3d");
            expect(modelSlots.length).toBeGreaterThanOrEqual(12);
            const rider = assets.slots.find((slot) => slot.slotId === "rider-corvus-x");
            const board = assets.slots.find((slot) => slot.slotId === "board-corvus-x");
            expect(rider).toMatchObject({ kind: "model3d", adoptedPath: "assets/fb/riders/corvus-x/drifter.glb" });
            expect(board).toMatchObject({ kind: "model3d", adoptedPath: "assets/fb/riders/corvus-x/board.glb" });
            expect(built.manifest.files).toContainEqual(expect.objectContaining({
              path: rider?.adoptedPath,
              sha256Hex: rider?.adoptedHash,
            }));
            expect(built.manifest.files).toContainEqual(expect.objectContaining({
              path: board?.adoptedPath,
              sha256Hex: board?.adoptedHash,
            }));
          }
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
        });

        const failures = evidence.assertions.filter((a) => !a.passed);
        expect(
          evidence.promotable,
          `${target.skeletonId} playtest failures: ${JSON.stringify(failures)}`,
        ).toBe(true);
        expect(evidence.verificationLevel).toBe("gameplay_verified");
        expect(failures).toEqual([]);

        if (target.skeletonId === "pixel-dash") await exercisePixelDashControls(sealed);

        if (["gate-rush", "voxel-arena", "reedlight-post"].includes(target.skeletonId)) {
          const htmlOut = path.join(root, `${target.skeletonId}-offline.html`);
          const exported = await exportSealedArtifactToSingleHtml(sealed, htmlOut);
          expect(exported.htmlBytes).toBeGreaterThan(50_000);
          const minimumAssets = target.skeletonId === "reedlight-post" ? 1 : 2;
          expect(exported.embeddedAssetCount).toBeGreaterThanOrEqual(minimumAssets);
        }
      }
    },
    240_000,
  );
});
