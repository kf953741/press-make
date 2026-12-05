import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Godot4EngineAdapter, probeGodotEnvironment } from "@pressmake/engine-godot-4";
import { LocalCasStore } from "@pressmake/core";
import { PlaywrightPlaytestRunner, chromiumRenderingArgs, resolveChromiumBinary, startSealedArtifactServer } from "@pressmake/playtest";
import { AssetsManifestSchema, DesignConstraintsSchema, type GameSnapshot } from "@pressmake/protocol";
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
import { openStudioProject } from "./project-lifecycle.js";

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
}, 30_000);

function readGameSnapshot(): GameSnapshot {
  return (globalThis as unknown as { __PRESSMAKE__: { getSnapshot(): GameSnapshot } })
    .__PRESSMAKE__.getSnapshot();
}

it.each([
  ["A 3D hydrofoil game racing through sea arches", "ocean-skiff-3d", "daylight", "open-water"],
  ["A midnight street racer with drift and nitro", "street-racer-3d", "nocturnal", "land"],
] as const)("persists the routed studio archetype and scene policy for %s", async (prompt, archetypeId, lighting, setting) => {
  const projectDir = path.join(await makeTempDir("pm-vehicle-route-"), "project");
  const playtest = new PlaywrightPlaytestRunner();
  await initStudioProject({ targetDir: projectDir, name: "Vehicle", initialPrompt: prompt, playtestSuiteVersion: playtest.suiteVersion });
  const opened = await openStudioProject({ projectDir, playtest });
  try {
    expect(opened.project).toMatchObject({ engineId: "three-3d", skeletonId: "blank", archetypeId });
    expect(opened.ledger.getProjectPolicy(opened.project.projectId)?.profile).toMatchObject({
      archetypeId, gameplayMode: "generic-interactive", defaultSceneId: "main",
      sceneAuditPolicy: { lighting, setting },
    });
    const design = JSON.parse(await readFile(path.join(projectDir, "design-constraints.json"), "utf8"));
    expect(design.creatorRequest).toBe(prompt);
    expect(design.lockedRules).toEqual([]);
    expect(opened.engine.playtestProfile(opened.project)).toMatchObject({ archetypeId });
    expect(opened.ledger.renameProject(opened.project.projectId, "Renamed").archetypeId).toBe(archetypeId);
  } finally { opened.ledger.close(); }
});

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

async function exerciseSandFallback(artifact: Parameters<typeof startSealedArtifactServer>[0]) {
  const server = await startSealedArtifactServer(artifact);
  try {
    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), chromiumSandbox: true,
      args: ["--disable-webgl", "--disable-webgl2"] });
    try {
      const page = await browser.newPage();
      await page.goto(server.baseUrl + "/?seed=42");
      await page.locator("#btn-start").waitFor();
      const emeraldPixels = await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>("#three-root canvas")!;
        const rgba = canvas.getContext("2d")!.getImageData(0,0,canvas.width,canvas.height).data;
        let count = 0;
        for (let i=0;i<rgba.length;i+=4) if (rgba[i] === 33 && rgba[i+1] === 230 && rgba[i+2] === 161) count++;
        return count;
      });
      expect(emeraldPixels).toBeGreaterThan(4);
      await page.locator("#btn-start").click();
      await page.keyboard.press("Escape");
      expect(await page.locator("#btn-restart").textContent()).toBe("继续滑行 ▶");
      await expect.poll(async () => (await page.evaluate(readGameSnapshot)).metrics.audioContextState).toBe("suspended");
      await page.locator("#btn-restart").click();
      await expect.poll(async () => (await page.evaluate(readGameSnapshot)).metrics.audioContextState).toBe("running");
      const state = await page.evaluate(() => {
        const hook = (window as unknown as { __PRESSMAKE__: { setAutomaticStep(on:boolean): void;
          restart(seed:number): void; step(n:number,input:Record<string,boolean>): GameSnapshot } }).__PRESSMAKE__;
        hook.setAutomaticStep(false);
        hook.restart(42);
        return hook.step(50,{throttle:true});
      });
      expect(state.metrics).toMatchObject({ renderer:"canvas2d", activeBoneCount:0, vfxSpawnedCount:0 });
      expect(state.metrics).not.toHaveProperty("footSlipMeters");
      expect(Number(state.metrics.surfaceTrailPoints)).toBeGreaterThan(0);
    } finally { await browser.close(); }
  } finally { await server.close(); }
}

async function exerciseAlpineControls(artifact: Parameters<typeof startSealedArtifactServer>[0]) {
  const server = await startSealedArtifactServer(artifact);
  try {
    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), chromiumSandbox: true });
    try {
      const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
      await page.goto(server.baseUrl + "/?seed=42&scene=alpine-ridge");
      await page.waitForFunction(() => (window as unknown as { __PRESSMAKE__?: { isReady(): boolean } }).__PRESSMAKE__?.isReady(), undefined, { timeout: 30_000 });
      const live = await page.evaluate("!!window.__fb?.ready");
      if (!live) {
        expect(process.env.PRESSMAKE_REQUIRE_HARDWARE_3D).not.toBe("1");
        return;
      }
      const sample = await page.evaluate(async () => {
        type State = { x: number; z: number; seed: number; sceneId: string; started: boolean; playTick: number; surfaceTrailPoints: number };
        const { __fb: fb, __PRESSMAKE__: hook } = window as unknown as {
          __fb: { state(): State; down(key: string): void; up(key: string): void;
            sim: { tuning: Record<string,number>; setJetHold(on: boolean): void; debug: { fastForward(seconds: number): Promise<void> } } };
          __PRESSMAKE__: { restart(seed: number, play: boolean): void; setSceneId(scene: string): void;
            applyConfigPatch(patch: Record<string,number>): void };
        };
        const defaults = { ...fb.sim.tuning };
        const fly = async (carveSpeed: number, turnGrip: number, jetpackThrust: number) => {
          hook.restart(17, true);
          hook.applyConfigPatch({ carveSpeed, turnGrip, jetpackThrust });
          fb.down("ArrowRight");
          fb.sim.setJetHold(true);
          await fb.sim.debug.fastForward(0.75);
          fb.up("ArrowRight");
          fb.sim.setJetHold(false);
          return { state:fb.state(), caps:{ ...fb.sim.tuning } };
        };
        const slow = await fly(18, .6, .6), fast = await fly(52, 2, 2.2);
        hook.restart(0, false);
        hook.setSceneId("changed-scene");
        return { defaults, slow, fast, menu: fb.state() };
      });
      expect(sample.defaults).toMatchObject({ speedCapFlat:27, speedCapDescent:42, jetYawRate:150, jetAccel:46 });
      expect(sample.slow.caps.speedCapFlat).toBeCloseTo(27 * 18 / 32);
      expect(sample.fast.caps.speedCapDescent).toBeCloseTo(42 * 52 / 32);
      expect(sample.fast.caps.jetYawRate).toBe(300);
      expect(Math.hypot(sample.fast.state.x-sample.slow.state.x, sample.fast.state.z-sample.slow.state.z)).toBeGreaterThan(0.25);
      expect(sample.menu).toMatchObject({ started:false, playTick:0, seed:0, sceneId:"changed-scene", surfaceTrailPoints:0 });
    } finally { await browser.close(); }
  } finally { await server.close(); }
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
      "sand-kite-rescue",
      "toy-warehouse-night-race",
      "lantern-hopper",
      "puzzle-room-3d",
      "forward-plus-3d",
    ]);

    expect(inferEngineIdForSkeleton("neon-survivor")).toBe("phaser-2d");
    expect(inferEngineIdForSkeleton("pixel-dash")).toBe("phaser-2d");
    expect(inferEngineIdForSkeleton("gate-rush")).toBe("phaser-2d");
    expect(inferEngineIdForSkeleton("cozy-garden")).toBe("phaser-2d");
    expect(inferEngineIdForSkeleton("voxel-arena")).toBe("three-3d");
    expect(inferEngineIdForSkeleton("reedlight-post")).toBe("three-3d");
    expect(inferEngineIdForSkeleton("alpine-drift")).toBe("three-3d");
    expect(inferEngineIdForSkeleton("sand-kite-rescue")).toBe("three-3d");
    expect(inferEngineIdForSkeleton("skyward-drift")).toBe("three-3d");
    expect(inferEngineIdForSkeleton("lantern-hopper")).toBe("godot-4");
    expect(inferEngineIdForSkeleton("puzzle-room-3d")).toBe("godot-4");
    expect(inferEngineIdForSkeleton("forward-plus-3d")).toBe("godot-4");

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
    expect(findStudioTemplate("sand-kite-rescue")).toMatchObject({
      defaultSceneId: "dune-basin",
      archetypeId: "slope-glide-3d",
    });

    const phaserCatalog = STUDIO_ENGINE_CATALOG.find((e) => e.engineId === "phaser-2d");
    const threeCatalog = STUDIO_ENGINE_CATALOG.find((e) => e.engineId === "three-3d");
    const godotCatalog = STUDIO_ENGINE_CATALOG.find((e) => e.engineId === "godot-4");
    expect(phaserCatalog?.templates.length).toBe(5);
    expect(threeCatalog?.templates.length).toBe(6);
    expect(godotCatalog?.templates.map(template => template.skeletonId)).toEqual(["lantern-hopper", "puzzle-room-3d", "forward-plus-3d"]);
    for (const tpl of STUDIO_TEMPLATE_CATALOG) {
      expect(tpl.starterPromptRecipes.length).toBeGreaterThanOrEqual(3);
      expect(tpl.palette.length).toBe(3);
    }
  });

  it("uses the engine catalog default when a 3D creation request omits the skeleton", async () => {
    const root = await makeTempDir("pm-default-3d-");
    const { project } = await initStudioProject({ targetDir: path.join(root, "project"), name: "Default 3D",
      engineId: "three-3d", playtestSuiteVersion: "1.0.0" });
    expect(project.skeletonId).toBe(STUDIO_ENGINE_CATALOG.find(engine => engine.engineId === "three-3d")!.defaultSkeletonId);
  });

  it.each([
        { skeletonId: "neon-survivor", expectedEngine: "phaser-2d", expectedSceneId: "neon-arena" },
        { skeletonId: "pixel-dash", expectedEngine: "phaser-2d", expectedSceneId: "rooftop-run" },
        { skeletonId: "gate-rush", expectedEngine: "phaser-2d", expectedSceneId: "gate-highway" },
        { skeletonId: "voxel-arena", expectedEngine: "three-3d", expectedSceneId: "voxel-bastion" },
        { skeletonId: "reedlight-post", expectedEngine: "three-3d", expectedSceneId: "main" },
        { skeletonId: "alpine-drift", expectedEngine: "three-3d", expectedSceneId: "alpine-ridge" },
        { skeletonId: "sand-kite-rescue", expectedEngine: "three-3d", expectedSceneId: "dune-basin" },
        { skeletonId: "toy-warehouse-night-race", expectedEngine: "three-3d", expectedSceneId: "main" },
      ])("scaffolds, validates, builds, playtests and exports $skeletonId", async (target) => {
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
          signal: AbortSignal.timeout(450_000),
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

        if (target.skeletonId === "sand-kite-rescue") await exerciseSandFallback(sealed);
        if (target.skeletonId === "alpine-drift") await exerciseAlpineControls(sealed);
        if (target.skeletonId === "pixel-dash") await exercisePixelDashControls(sealed);

        if (["gate-rush", "voxel-arena", "reedlight-post"].includes(target.skeletonId)) {
          const htmlOut = path.join(root, `${target.skeletonId}-offline.html`);
          const exported = await exportSealedArtifactToSingleHtml(sealed, htmlOut);
          expect(exported.htmlBytes).toBeGreaterThan(50_000);
          const minimumAssets = target.skeletonId === "reedlight-post" ? 1 : 2;
          expect(exported.embeddedAssetCount).toBeGreaterThanOrEqual(minimumAssets);
        }
    },
    480_000,
  );

  it(
    "builds and gates the explicitly requested Sand Kite Rescue template without Frostburn files",
    async () => {
      const playtest = new PlaywrightPlaytestRunner();
      const root = await makeTempDir("pm-one-sentence-kite-");
      const projectDir = path.join(root, "desert-kite");
      const { project, canonicalWorkspaceDir } = await initStudioProject({
        targetDir: projectDir,
        name: "沙海风筝救援",
        initialPrompt: "使用沙海风筝救援模板",
        playtestSuiteVersion: playtest.suiteVersion,
      });

      expect(project.engineId).toBe("three-3d");
      expect(project.skeletonId).toBe("sand-kite-rescue");

      const engine = createStudioEngineAdapter(project.engineId);
      const profile = { ...engine.playtestProfile(project), requiresWebGL: true, requireHardware3D: process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1" };
      const store = new LocalCasStore(path.join(canonicalWorkspaceDir, ".pressmake", "cas"));
      await store.init();
      const { sourceRev } = await store.snapshotSource(canonicalWorkspaceDir);
      const staging = await store.createIsolatedStagingFromSourceRev(sourceRev);

      let sealed;
      try {
        const val = await engine.validate(staging.stagingWorkspace, { timeoutMs: 45_000 });
        expect(val.ok, `validation issues: ${JSON.stringify(val.issues)}`).toBe(true);
        const built = await engine.build(staging.stagingWorkspace, staging.stagingOutDir, { timeoutMs: 45_000 });
        // Prove 100% independent of Frostburn / Shopify reference files
        expect(built.manifest.files.some((f) => f.path.includes("fb/play.js") || f.path.includes("shopifycloud"))).toBe(false);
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

      const evidenceDir = path.join(store.evidenceDir, "sand-kite-quality");
      const evidence = await playtest.run({
        artifact: sealed,
        profile,
        seed: 42,
        startSceneId: profile.defaultSceneId,
        evidenceOutputDir: evidenceDir,
        evidenceBaseDir: store.storeRoot,
        signal: AbortSignal.timeout(450_000),
      });
      expect(evidence.promotable, JSON.stringify({ failed: evidence.assertions.filter(a => !a.passed), console: evidence.consoleErrors, page: evidence.pageErrors })).toBe(true);
      expect(evidence.verificationLevel).toBe("gameplay_verified");

      const quality = evidence.qualityAssessment!;
      expect(quality.artifactDigestHex).toBe(sealed.artifactDigestHex);
      expect(quality.suiteVersion).toBe(playtest.suiteVersion);
      expect(quality.tier, JSON.stringify(quality.rejectionReasons)).toBe("deliverable");
      expect(quality.checks.filter(check => check.required).every(check => check.passed)).toBe(true);
    },
    480_000,
  );
});


it("replays Forward+ nitro and verifies a clean restart in both real Web viewports", async ctx => {
  const env = await probeGodotEnvironment();
  if (!env.available || !env.executablePath || !env.templatesFolder || !env.build || env.build.major !== 4 || env.build.minor < 7) return ctx.skip();
  const root = await makeTempDir("pm-forward-plus-web-");
  const projectDir = path.join(root, "project");
  const engine = new Godot4EngineAdapter({ godotPath: env.executablePath, templatesFolder: env.templatesFolder });
  await engine.scaffold(projectDir, "forward-plus-3d", "Forward+ Web Replay");
  const design = DesignConstraintsSchema.parse(JSON.parse(await readFile(path.join(projectDir, "design-constraints.json"), "utf8")));
  const baseProfile = engine.playtestProfile({
    projectId: "forward-plus", name: "Forward+ Web Replay", engineId: "godot-4", skeletonId: "forward-plus-3d",
    servingProfile: "standard-static", createdAt: new Date().toISOString(),
  });
  const profile = { ...baseProfile, experienceProbe: design.experienceProbe! };
  expect(profile.gameplayMode).toBe("generic-interactive");
  expect(profile.experienceProbe.metric).toEqual({ name: "nitroTriggered", equals: true });
  const artifact = await engine.build(projectDir, path.join(root, "web"), { timeoutMs: 45_000 });
  const result = await new PlaywrightPlaytestRunner().run({
    artifact, profile, seed: 42, startSceneId: profile.defaultSceneId, evidenceOutputDir: path.join(root, "evidence"),
  });
  expect(result.promotable, JSON.stringify({ assertions: result.assertions.filter(assertion => !assertion.passed),
    console: result.consoleErrors, page: result.pageErrors, quality: result.qualityAssessment?.rejectionReasons })).toBe(true);
  expect(result.assertions.filter(assertion => assertion.id === "representative_action_replayed"))
    .toEqual(["desktop", "mobile"].map(viewportId => expect.objectContaining({ viewportId, passed: true })));
  expect(result.assertions.filter(assertion => assertion.id === "restart_resets_state_cleanly"))
    .toEqual(["desktop", "mobile"].map(viewportId => expect.objectContaining({ viewportId, passed: true })));
}, 120_000);


it("renders cel point and spot lights with real WebGL attenuation", async () => {
  const root = await makeTempDir("pm-cel-lighting-");
  const projectDir = path.join(root, "project");
  const engine = createStudioEngineAdapter("three-3d");
  await engine.scaffold(projectDir, "blank", "Cel light fixture");
  await writeFile(path.join(projectDir, "src", "main.ts"), `
    import * as THREE from "three";
    import { createStylizedCelMaterial } from "@pressmake/three-runtime/cel-material";
    const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true });
    renderer.setSize(64, 64);
    document.body.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 8);
    camera.position.z = 4;
    const material = createStylizedCelMaterial({ color: 0xffffff, scene });
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material));
    const gl = renderer.getContext();
    const pixel = new Uint8Array(4);
    function red() {
      renderer.render(scene, camera);
      gl.readPixels(32, 32, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return pixel[0];
    }
    function sample(light) {
      scene.add(light);
      light.position.z = 1;
      const near = red();
      light.position.z = 2.4;
      const far = red();
      light.distance = 0.25;
      const outOfRange = red();
      light.distance = 8;
      light.intensity = 0;
      const extinguished = red();
      scene.remove(light);
      return { near, far, outOfRange, extinguished };
    }
    window.__celLightResult = [
      sample(new THREE.PointLight(0xffffff, 1.2, 8, 2)),
      sample(new THREE.SpotLight(0xffffff, 1.2, 8, Math.PI / 4, 0.2, 2)),
    ];
  `);
  const artifact = await engine.build(projectDir, path.join(root, "web"), { timeoutMs: 60_000 });
  const server = await startSealedArtifactServer(artifact);
  try {
    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      chromiumSandbox: true,
      args: chromiumRenderingArgs(true, process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1"),
    });
    try {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
      await page.goto(server.baseUrl);
      const readout = await page.evaluate("window.__celLightResult") as
        Array<{ near: number; far: number; outOfRange: number; extinguished: number }> | undefined;
      expect(errors).toEqual([]);
      expect(readout).toHaveLength(2);
      for (const light of readout!) {
        expect(light.near).toBeGreaterThan(light.far + 10);
        expect(light.far).toBeGreaterThan(0);
        expect(light.outOfRange).toBe(0);
        expect(light.extinguished).toBe(0);
      }
    } finally { await browser.close(); }
  } finally { await server.close(); }
}, 90_000);
