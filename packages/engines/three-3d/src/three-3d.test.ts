import { cp, mkdir, mkdtemp, readFile, realpath, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AssetsManifestSchema,
  DesignConstraintsSchema,
  GameConfigSchema,
  sanitizeVfxRecipe as sanitizeProtocolVfxRecipe,
} from "@pressmake/protocol";
import {
  VFX_PRESET_IDS,
  compileVfxRecipe,
  getVfxPreset,
  sanitizeVfxRecipe as sanitizeRuntimeVfxRecipe,
} from "@pressmake/three-runtime/vfx-presets";
import { computeTrackedSourceDigest, sha256FileStreaming } from "@pressmake/protocol/node";
import { Three3DEngineAdapter } from "./index.js";
import { VoxelArenaSim, type SimInput, type VoxelTuningValues } from "../templates/voxel-arena/src/game/sim.js";
import { VoxelArenaThreeScene } from "../templates/voxel-arena/src/game/threeScene.js";
import { createFixedStepPresentation, lerpPresentationAngle, lerpPresentationValue } from "@pressmake/game-sdk";
import * as THREE from "three";
import { getCircuitTrack } from "../templates/unbound-nightline/src/track.js";
import { StreetRaceSimulation } from "../templates/unbound-nightline/src/race.js";
import { createRaceCameraController } from "../templates/unbound-nightline/src/camera.js";

describe("@pressmake/engine-three-3d — Skyward Drift scaffold, constrained Three.js build & sim propagation", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pressmake-three-3d-test-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("bundles the public RuntimeSession and all capability subpaths through the sealed resolver", async () => {
    const engine = new Three3DEngineAdapter();
    const ws = path.join(root, "capability-imports");
    await engine.scaffold(ws, "skyward-drift", "Capability Imports");
    await writeFile(path.join(ws, "src", "main.ts"), [
      'import { RuntimeSession } from "@pressmake/three-runtime/runtime-session";',
      'import { createDrivingPhysicsCapability } from "@pressmake/three-runtime/capabilities/action-driving";',
      'import { createSurfaceSculptPaintCapability } from "@pressmake/three-runtime/capabilities/tactile-object-studio";',
      'import { createMechanismGraphCapability } from "@pressmake/three-runtime/capabilities/rule-puzzle-mechanics";',
      'import * as capabilities from "@pressmake/three-runtime/capabilities";',
      'import { createCraftMaterial } from "@pressmake/three-runtime/craft";',
      'import { createKitbashDressing } from "@pressmake/three-runtime/capabilities/world-dressing";',
      'import { collectObjectMaterials } from "@pressmake/three-runtime/editable-props";',
      'import { mountSeatedDriver } from "@pressmake/three-runtime/hero-presentation";',
      'import { createVolumetricBeacon, createKitbashDressing as legacyDressing, mergeStaticProps } from "@pressmake/three-runtime/scene-dressing";',
      'import { createCombatJuicePack } from "@pressmake/three-runtime/combat-juice";',
      'import { createGroundSkillIndicators } from "@pressmake/three-runtime/skill-indicators";',
      'import { createWorldHudOverlay } from "@pressmake/three-runtime/world-hud-overlay";',
      'import { createArenaLightingRig, createContactShadowPool } from "@pressmake/three-runtime/render-pipeline";',
      'import { createReactiveWater } from "@pressmake/three-runtime/reactive-water";',
      'import { resolveActorSockets, attachToSocket, getSocket, cloneCharacterVisual, createCharacterAnimationController as createActorController } from "@pressmake/three-runtime/actor-loader";',
      'import { createCharacterAnimationController } from "@pressmake/three-runtime";',
      'console.log(RuntimeSession, createDrivingPhysicsCapability, createSurfaceSculptPaintCapability, createMechanismGraphCapability, capabilities, createCraftMaterial, createKitbashDressing === legacyDressing, collectObjectMaterials, mountSeatedDriver, createVolumetricBeacon, mergeStaticProps, createCombatJuicePack, createGroundSkillIndicators, createWorldHudOverlay, createArenaLightingRig, createContactShadowPool, createReactiveWater, resolveActorSockets, attachToSocket, getSocket, createCharacterAnimationController === createActorController, cloneCharacterVisual);',
    ].join("\n"));
    const validated = await engine.validate(ws, { timeoutMs: 30_000 });
    expect(validated.ok, JSON.stringify(validated.issues)).toBe(true);
    const built = await engine.build(ws, path.join(root, "capability-bundle"), { timeoutMs: 30_000 });
    expect(built.manifest.engineId).toBe("three-3d");
    const js = await readFile(path.join(root, "capability-bundle", "assets", "main.js"), "utf8");
    expect(js).toContain("cap.action-driving.physics");
    expect(js).toContain("cap.tactile-studio.sculpt-paint");
    expect(js).toContain("cap.rule-puzzle.mechanism-graph");
    expect(js).toContain("PressMakeCraft_");
    expect(js).toContain("PressMakeCombatImpactRings");
    expect(js).toContain("PressMakeGroundSkillIndicators");
    expect(js).toContain("pm-world-hud-overlay");
    expect(js).toContain("PressMakeMergedStaticProps");
    expect(js).toContain("PressMakeArenaKeyLight");
    expect(js).toContain("PressMakeReactiveWater");
    expect(js).not.toContain("playwright-core");
    expect(js).not.toMatch(/require\(["'](?:node:|@pressmake\/)/);
    expect(js).not.toMatch(/(?:from|import\s*\()\s*["'](?:node:|@pressmake\/)/);
  });

  it("builds and runs the Three.js creator skill examples through public imports", async () => {
    const engine = new Three3DEngineAdapter();
    const skillDir = path.join(engine.skillsDir(), "three-3d-creator");
    const [skill, reference] = await Promise.all([
      readFile(path.join(skillDir, "SKILL.md"), "utf8"),
      readFile(path.join(skillDir, "references", "three-runtime-api.md"), "utf8"),
    ]);
    const snippets = Array.from(skill.matchAll(/\x60\x60\x60ts\n([\s\S]*?)\x60\x60\x60/g), (match) => match[1]!);
    expect(snippets).toHaveLength(2);
    const clockwork = reference.match(/^### Clockwork RuntimeSession example\n\n\x60\x60\x60ts\n([\s\S]*?)\x60\x60\x60/m)?.[1];
    expect(clockwork).toBeDefined();
    const jsonBlocks = Array.from(skill.matchAll(/\x60\x60\x60json\n([\s\S]*?)\x60\x60\x60/g), (match) => JSON.parse(match[1]!));
    expect(jsonBlocks).toHaveLength(3);
    expect(() => GameConfigSchema.parse(jsonBlocks[0])).not.toThrow();
    expect(() => DesignConstraintsSchema.parse(jsonBlocks[1])).not.toThrow();
    expect(() => AssetsManifestSchema.parse(jsonBlocks[2])).not.toThrow();
    const ws = path.join(root, "skill-example");
    await engine.scaffold(ws, "blank", "Skill Example");
    await writeFile(path.join(ws, "src", "main.ts"), [
      clockwork!,
      ...snippets,
      'import { Scene, PerspectiveCamera } from "three";',
      'const scene = new Scene();',
      'const game = mountClockwork(scene, new PerspectiveCamera());',
      'game.startFromGesture();',
      'const edit = game.setGearColor("#ff0044", "skill-edit");',
      'game.turnGear(); game.stepFrame(1/60);',
      'game.dispose();',
      'export const proof = { edit: edit.ack.ok, remaining: scene.children.length, bookmark: game.bm.milestone, tick: game.session.snapshot().tick };',
    ].join("\n"));
    const out = path.join(root, "built-skill");
    await engine.build(ws, out, { timeoutMs: 30_000 });
    const modulePath = path.join(out, "skill.mjs");
    await writeFile(modulePath, await readFile(path.join(out, "assets", "main.js")));
    const { proof } = await import(pathToFileURL(modulePath).href);
    expect(proof).toEqual({ edit: true, remaining: 0, bookmark: "initial", tick: 1 });
  });

  it("resolves reactive water through the sealed adapter with only packaged runtime files", async () => {
    const nodeModulesDir = path.join(root, "packaged", "node_modules");
    const typecheckNodeModules = path.join(root, "packaged", "typecheck", "node_modules");
    await mkdir(path.join(nodeModulesDir, "@pressmake"), { recursive: true });
    await mkdir(path.join(typecheckNodeModules, "@types"), { recursive: true });
    const developmentModules = fileURLToPath(new URL("../node_modules/", import.meta.url));
    await Promise.all(["three", "@pressmake/three-runtime", "@pressmake/game-sdk"].map(async (name) => {
      const packageDir = await realpath(path.join(developmentModules, name));
      const destination = path.join(nodeModulesDir, name);
      if (name === "three") {
        await cp(packageDir, destination, { recursive: true });
      } else {
        await mkdir(destination);
        await Promise.all([
          cp(path.join(packageDir, "package.json"), path.join(destination, "package.json")),
          cp(path.join(packageDir, "dist"), path.join(destination, "dist"), { recursive: true }),
        ]);
      }
    }));
    // Fail-closed check: staged nodeModulesDir without adjacent typecheck payload MUST fail validation.
    const missingTcEngine = new Three3DEngineAdapter({ nodeModulesDir });
    const project = path.join(root, "packaged-project");
    const out = path.join(root, "packaged-bundle");
    await missingTcEngine.scaffold(project, "blank", "Reactive Water");
    await writeFile(path.join(project, "src", "main.ts"), [
      'import { createReactiveWater } from "@pressmake/three-runtime/reactive-water";',
      'import { createReactiveWater as rootExport } from "@pressmake/three-runtime";',
      'export { createReactiveWater as fromSubpath, rootExport as fromRoot };',
    ].join("\n"));
    const failWithoutTc = await missingTcEngine.validate(project, { timeoutMs: 30_000 });
    expect(failWithoutTc.ok).toBe(false);
    expect(failWithoutTc.issues.some((i) => /typecheck payload missing/i.test(i.message))).toBe(true);

    const stageScript = fileURLToPath(new URL("../../../../apps/desktop/scripts/stage-app.mjs", import.meta.url));
    const { stageThreeTypecheckPayload } = await import(stageScript) as {
      stageThreeTypecheckPayload: (engineDir: string, destination: string) => Promise<void>;
    };
    await stageThreeTypecheckPayload(fileURLToPath(new URL("../", import.meta.url)), typecheckNodeModules);

    const engine = new Three3DEngineAdapter({ nodeModulesDir });
    const validation = await engine.validate(project, { timeoutMs: 30_000 });
    expect(validation.ok, JSON.stringify(validation.issues)).toBe(true);
    await engine.build(project, out, { timeoutMs: 30_000 });
    const bundle = await readFile(path.join(out, "assets", "main.js"), "utf8");
    expect(bundle).toContain("PressMakeReactiveWater");
    expect(bundle).not.toContain("playwright-core");
    expect(bundle).not.toMatch(/(?:require\(|from\s*|import\s*\()\s*["'](?:node:|@pressmake\/)/);
    const module = path.join(out, "comparison.mjs");
    await writeFile(module, bundle);
    const { fromSubpath, fromRoot } = await import(pathToFileURL(module).href);
    expect(typeof fromSubpath).toBe("function");
    expect(fromSubpath).toBe(fromRoot);
  });

  it("scaffolds Skyward Drift 3D, builds sealed Three.js bundle, rejects node:* and unknown packages", async () => {
    const engine = new Three3DEngineAdapter();
    const env = await engine.detectEnvironment();
    expect(env.available).toBe(true);

    const ws = path.join(root, "skyward-proj");
    await engine.scaffold(ws, "skyward-drift", "My Skyward 3D");
    const dc = JSON.parse(await readFile(path.join(ws, "design-constraints.json"), "utf8"));
    expect(dc.gameTitle).toBe("My Skyward 3D");
    expect(dc.engineId).toBe("three-3d");

    const val = await engine.validate(ws, { timeoutMs: 30_000 });
    expect(val.ok, JSON.stringify(val.issues)).toBe(true);

    const out1 = path.join(root, "out-1");
    const built1 = await engine.build(ws, out1, { timeoutMs: 30_000 });
    expect(built1.manifest.engineId).toBe("three-3d");
    expect(built1.manifest.files.some((f) => f.path === "index.html")).toBe(true);
    expect(built1.manifest.files.some((f) => f.path === "assets/main.js")).toBe(true);
    expect(built1.manifest.files.some((f) => f.path === "assets/hero-glider.png")).toBe(true);

    const bigPath = path.join(ws, "assets", "fixture.glb");
    await writeFile(bigPath, "glTF");
    await truncate(bigPath, 65 * 1024 * 1024);
    await mkdir(path.join(ws, "assets", "ART-SOURCE"), { recursive: true });
    await writeFile(path.join(ws, "assets", "ART-SOURCE", "master.glb"), "offline");
    const bigBuilt = await engine.build(ws, path.join(root, "out-large"), { timeoutMs: 30_000 });
    expect(bigBuilt.builtFromSourceRev).toBe(await computeTrackedSourceDigest(ws));
    expect(bigBuilt.manifest.files.some(file => file.path === "assets/ART-SOURCE/master.glb")).toBe(false);
    expect(bigBuilt.manifest.files.find((file) => file.path === "assets/fixture.glb")).toMatchObject(
      await sha256FileStreaming(bigPath),
    );
    await rm(bigPath);

    // Mutating sim.ts MUST propagate into built artifact digest!
    const simPath = path.join(ws, "src", "game", "sim.ts");
    const origSim = await readFile(simPath, "utf8");
    await writeFile(simPath, origSim.replace("const COURSE_LENGTH = 260;", "const COURSE_LENGTH = 300;"), "utf8");
    const out2 = path.join(root, "out-2");
    const built2 = await engine.build(ws, out2, { timeoutMs: 30_000 });
    expect(built2.artifactDigestHex).not.toBe(built1.artifactDigestHex);

    // Disallowed bare package / node:* imports MUST fail validation!
    const mainPath = path.join(ws, "src", "main.ts");
    const origMain = await readFile(mainPath, "utf8");
    await writeFile(mainPath, `import fs from "node:fs"; console.log(fs);\n${origMain}`, "utf8");
    const badNode = await engine.validate(ws, { timeoutMs: 15_000 });
    expect(badNode.ok).toBe(false);
    expect(badNode.issues.some((i) => /Forbidden absolute or node:\*/i.test(i.message))).toBe(true);

    await writeFile(mainPath, `import lodash from "lodash"; console.log(lodash);\n${origMain}`, "utf8");
    const badPkg = await engine.validate(ws, { timeoutMs: 15_000 });
    expect(badPkg.ok).toBe(false);
    expect(badPkg.issues.some((i) => /Disallowed package import/i.test(i.message))).toBe(true);

    // P1-4c: `three/addons/*` internal subpath imports MUST resolve and build cleanly!
    await writeFile(
      mainPath,
      `import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";\nimport { mountUiSkinBundle } from "@pressmake/game-sdk/ui-surface";\nvoid GLTFLoader;\nvoid mountUiSkinBundle;\n${origMain}`,
      "utf8",
    );
    const okAddon = await engine.validate(ws, { timeoutMs: 30_000 });
    expect(okAddon.ok, JSON.stringify(okAddon.issues)).toBe(true);
    const out3 = path.join(root, "out-addon");
    const builtAddon = await engine.build(ws, out3, { timeoutMs: 30_000 });
    expect(builtAddon.manifest.files.some((f) => f.path === "assets/main.js")).toBe(true);

    // P1-4b: Three.js r174 WebGL2-only check & clean fresh-canvas 2D fallback (never poisons canvas with WebGL1)
    const sceneSrc = await readFile(path.join(ws, "src", "game", "threeScene.ts"), "utf8");
    expect(sceneSrc).toContain('getContext("webgl2"');
    expect(sceneSrc).not.toContain('getContext("webgl"');
    expect(sceneSrc).toContain('document.createElement("canvas")');
  });

  it("blank 3D template demonstrates deterministic onFixedStep/onReset(ctx, seed) while preserving lookSpec and world-art-recipe", async () => {
    const engine = new Three3DEngineAdapter();
    const ws = path.join(root, "blank-3d-template");
    await engine.scaffold(ws, "blank", "Blank Deterministic 3D");

    const mainSrc = await readFile(path.join(ws, "src", "main.ts"), "utf8");
    expect(mainSrc).toContain("lookSpec");
    expect(mainSrc).toContain("onFixedStep(ctx, fixedDt)");
    expect(mainSrc).toContain("onReset(ctx, seed)");
    expect(mainSrc).toContain("onFrame(ctx, dt)");
    expect(mainSrc).toContain("createOriginalThreeGame");

    const validated = await engine.validate(ws, { timeoutMs: 30_000 });
    expect(validated.ok, JSON.stringify(validated.issues)).toBe(true);
    const built = await engine.build(ws, path.join(root, "blank-built"), { timeoutMs: 30_000 });
    const bundle = await readFile(path.join(root, "blank-built", "assets", "main.js"), "utf8");
    expect(built.manifest.engineId).toBe("three-3d");
    expect(bundle).toContain("world-art-recipe");
  });

  it("voxel-arena records every fixed simulation tick and resets timing cleanly across slow-frame restarts", async () => {
    const noop = () => {};
    const mockCtx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      createLinearGradient: () => ({ addColorStop: noop }),
      fillRect: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      closePath: noop,
      fill: noop,
      stroke: noop,
      arc: noop,
      ellipse: noop,
    };
    const makeCanvas = () => ({
      width: 1280,
      height: 720,
      setAttribute: noop,
      remove: noop,
      getContext: (kind: string) => (kind === "2d" ? mockCtx : null),
    });
    const container = {
      replaceChildren: noop,
      clientWidth: 1280,
      clientHeight: 720,
    } as unknown as HTMLElement;

    const tuning: VoxelTuningValues = {
      mechSpeed: 12,
      fireRate: 3.5,
      pulseRadius: 9,
      enemySpeed: 2.6,
      reducedMotion: false,
    };

    const recorded: Array<{ tick: number; x: number; z: number }> = [];
    const removeEventListener = vi.fn();
    let currentSim: VoxelArenaSim | null = null;
    vi.stubGlobal("document", { createElement: () => makeCanvas() });
    vi.stubGlobal("window", {
      devicePixelRatio: 1,
      innerWidth: 1280,
      innerHeight: 720,
      addEventListener: noop,
      removeEventListener,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: noop,
    });
    vi.stubGlobal("__pmSampleNow", () => {
      if (!currentSim || currentSim.state.phase !== "playing") return;
      const { tick, player } = currentSim.state;
      if (recorded.at(-1)?.tick !== tick) {
        recorded.push({ tick, x: player.x, z: player.z });
      }
    });

    try {
      const input: SimInput = { left: false, right: false, up: false, down: false, boost: false };
      const sim = new VoxelArenaSim(tuning, 42);
      currentSim = sim;
      const scene = new VoxelArenaThreeScene(container, sim, () => input, noop);
      try {
        const readHeroWorldX = () =>
          scene.projectObjects().find((obj) => obj.objectId === "hero-mech")?.worldPos?.x;

        // Phase A: Cold-start control run under SwiftShader-like slow frames (55ms -> 3 ticks/frame).
        sim.start();
        scene.resetTiming();
        (globalThis as { __pmSampleNow?: () => void }).__pmSampleNow?.();
        let now = 1000;
        for (let frame = 0; frame < 10; frame++) {
          scene.stepFrame(now);
          now += 55;
        }
        const ctrlSamples = recorded.splice(0, recorded.length);
        expect(ctrlSamples.map((s) => s.tick)).toEqual(Array.from({ length: 29 }, (_, i) => i));

        // Phase B: Input run driving the mech far to the right with non-aligned deltas leaving fractional accumulator residue.
        input.right = true;
        input.boost = true;
        for (const deltaMs of [24, 58, 22, 61, 29, 55, 27, 58, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50]) {
          now += deltaMs;
          scene.stepFrame(now);
        }
        expect(sim.state.player.x).toBeGreaterThan(8);
        expect(readHeroWorldX()).toBeGreaterThan(7);
        expect(sim.state.boostCharge).toBeLessThan(0.95);

        // Phase C: Restart (sim.restart BEFORE scene.resetTiming) -> first frame & 120Hz half-step frame must stay at spawn x=0 with zero flash-back!
        recorded.length = 0;
        input.right = false;
        input.boost = false;
        sim.restart(42, true);
        scene.resetTiming(42);
        (globalThis as { __pmSampleNow?: () => void }).__pmSampleNow?.();

        // Immediately after restart (before any stepFrame), rendered mech must already be at spawn x=0.
        expect(readHeroWorldX()).toBe(0);

        let restartNow = now + 180;
        scene.stepFrame(restartNow);
        // First frame after resetTiming() must step exactly 1 tick (no leftover accumulator burst) and render strictly at spawn x=0.
        expect(sim.state.tick).toBe(1);
        expect(readHeroWorldX()).toBe(0);

        // Half-step 120Hz frame (8.333ms -> alpha = 0.5, 0 sim steps) must also render strictly at spawn x=0 (never 6.2!).
        scene.stepFrame(restartNow + 1000 / 120);
        expect(sim.state.tick).toBe(1);
        expect(readHeroWorldX()).toBe(0);

        // Now reset again for the deterministic shifted-cadence parity check (67ms/frame).
        recorded.length = 0;
        sim.restart(42, true);
        scene.resetTiming(42);
        (globalThis as { __pmSampleNow?: () => void }).__pmSampleNow?.();
        restartNow += 100;
        scene.stepFrame(restartNow);
        expect(sim.state.tick).toBe(1);
        expect(readHeroWorldX()).toBe(0);
        for (let frame = 0; frame < 8; frame++) {
          restartNow += 67;
          scene.stepFrame(restartNow);
        }
        const postRestartSamples = recorded.splice(0, recorded.length);
        expect(postRestartSamples.map((s) => s.tick)).toEqual(Array.from({ length: 26 }, (_, i) => i));

        const ctrlByTick = new Map(ctrlSamples.map((s) => [s.tick, s]));
        const matched = postRestartSamples.filter((s) => s.tick >= 8 && s.tick <= 22 && ctrlByTick.has(s.tick));
        expect(matched.map((s) => s.tick)).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
        for (const sample of matched) {
          const baseline = ctrlByTick.get(sample.tick)!;
          expect(sample.x).toBe(baseline.x);
          expect(sample.z).toBe(baseline.z);
        }

        // A presentation freeze cannot change the state for identical replay inputs.
        const headless = new VoxelArenaSim(tuning, 42);
        headless.start();
        sim.restart(42, true);
        scene.resetTiming(42);
        const replayInput = { ...input, right: true, boost: true };
        for (let i = 0; i < 120; i++) {
          scene.stepSimulation(replayInput);
          headless.step(replayInput);
          expect(sim.state).toEqual(headless.state);
        }
      } finally {
        scene.dispose();
        scene.dispose();
        expect(removeEventListener).toHaveBeenCalledOnce();
      }
    } finally {
      vi.unstubAllGlobals();
    }

    // Verify voxel-arena/src/main.ts always resets sim state before threeScene.resetTiming().
    const voxelMainSource = await readFile(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../templates/voxel-arena/src/main.ts"),
      "utf8",
    );
    expect(voxelMainSource).not.toMatch(/threeScene\.resetTiming\([^)]*\);\s*handleEvents\(\s*sim\.(?:restart|start|selectUpgrade)\(/);

    // Also verify voxel-arena scaffolds, validates, and bundles @pressmake/game-sdk cleanly.
    const engine = new Three3DEngineAdapter();
    const ws = path.join(root, "voxel-arena-proj");
    await engine.scaffold(ws, "voxel-arena", "Voxel Arena Slow Frame Test");
    const val = await engine.validate(ws, { timeoutMs: 30_000 });
    expect(val.ok, JSON.stringify(val.issues)).toBe(true);
    const out = path.join(root, "voxel-arena-out");
    const built = await engine.build(ws, out, { timeoutMs: 30_000 });
    const bundle = await readFile(path.join(out, "assets", "main.js"), "utf8");
    expect(built.manifest.engineId).toBe("three-3d");
    expect(bundle).toContain("__pmSampleNow");
    expect(bundle).not.toMatch(/(?:from|import\s*\()\s*["'](?:node:|@pressmake\/)/);
  });

  it("bundles InlineDracoLoader + inline WASM into assets/main.js with zero sidecar .wasm files and builds reedlight-post cleanly", async () => {
    const engine = new Three3DEngineAdapter();

    // 1. Validate & build a project using createConfiguredGltfLoader + InlineDracoLoader
    const ws = path.join(root, "draco-inline-proj");
    await engine.scaffold(ws, "blank", "Inline Draco Bundle Test");
    await writeFile(
      path.join(ws, "src", "main.ts"),
      [
        'import { createConfiguredGltfLoader, InlineDracoLoader, loadInlineDracoModule } from "@pressmake/three-runtime";',
        'export const loader = createConfiguredGltfLoader();',
        'export const draco = new InlineDracoLoader();',
        'export async function decodeReady() {',
        '  const mod = await loadInlineDracoModule();',
        '  const dec = new mod.Decoder();',
        '  const hasMeshEnum = typeof mod.TRIANGULAR_MESH === "number";',
        '  mod.destroy(dec);',
        '  return { hasMeshEnum, hasDracoLoader: Boolean((loader as unknown as { dracoLoader?: unknown }).dracoLoader) };',
        '}',
      ].join("\n"),
      "utf8",
    );

    const validated = await engine.validate(ws, { timeoutMs: 30_000 });
    expect(validated.ok, JSON.stringify(validated.issues)).toBe(true);

    const out = path.join(root, "draco-inline-out");
    const built = await engine.build(ws, out, { timeoutMs: 30_000 });
    expect(built.manifest.engineId).toBe("three-3d");
    // Zero standalone .wasm files emitted into outDir (100% compatible with remix-security.ts)
    expect(built.manifest.files.some((f) => f.path.toLowerCase().endsWith(".wasm"))).toBe(false);

    const bundle = await readFile(path.join(out, "assets", "main.js"), "utf8");
    expect(bundle).toContain("DracoDecoderModule");
    expect(bundle).not.toMatch(/require\s*\(\s*["'](?:fs|path|node:)/);
    expect(bundle).not.toContain("DRACOWorker");

    // Actually execute the built bundle with Worker & fetch blocked to confirm inlined WASM + UMD->ESM wrapper works!
    const workerSpy = vi.fn(() => {
      throw new Error("Worker forbidden under worker-src 'none'");
    });
    const fetchSpy = vi.fn(() => {
      throw new Error("fetch forbidden for inlined Draco WASM");
    });
    vi.stubGlobal("Worker", workerSpy);
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const runnableModulePath = path.join(out, "draco-check.mjs");
      await writeFile(runnableModulePath, bundle, "utf8");
      const mod = (await import(pathToFileURL(runnableModulePath).href)) as {
        decodeReady: () => Promise<{ hasMeshEnum: boolean; hasDracoLoader: boolean }>;
      };
      const proof = await mod.decodeReady();
      expect(proof).toEqual({ hasMeshEnum: true, hasDracoLoader: true });
      expect(workerSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }

    // 2. Also confirm reedlight-post (whose capy.ts uses createConfiguredGltfLoader) validates & builds cleanly
    const reedlightWs = path.join(root, "reedlight-draco-proj");
    await engine.scaffold(reedlightWs, "reedlight-post", "Reedlight Draco Check");
    const reedlightVal = await engine.validate(reedlightWs, { timeoutMs: 30_000 });
    expect(reedlightVal.ok, JSON.stringify(reedlightVal.issues)).toBe(true);
    const reedlightBuilt = await engine.build(reedlightWs, path.join(root, "reedlight-out"), { timeoutMs: 30_000 });
    expect(reedlightBuilt.manifest.files.some((f) => f.path.toLowerCase().endsWith(".wasm"))).toBe(false);

    // 3. Confirm unbound-nightline validates, builds with InlineDracoLoader + zero .wasm sidecars, and seals all 6 manifest assets
    const unboundWs = path.join(root, "unbound-draco-proj");
    await engine.scaffold(unboundWs, "unbound-nightline", "Unbound Draco Check");
    const unboundBuilt = await engine.validateAndBuild(unboundWs, path.join(root, "unbound-out"), { timeoutMs: 30_000 });
    expect(unboundBuilt.validation.ok, JSON.stringify(unboundBuilt.validation.issues)).toBe(true);
    expect(unboundBuilt.artifact).toBeDefined();
    expect(unboundBuilt.artifact!.manifest.files.some((f) => f.path.toLowerCase().endsWith(".wasm"))).toBe(false);
    const unboundManifest = JSON.parse(
      await readFile(path.join(unboundWs, "src", "assets.manifest.json"), "utf8"),
    ) as { slots: Array<{ slotId: string; adoptedPath: string; adoptedHash: string }> };
    expect(unboundManifest.slots).toHaveLength(6);
    for (const slot of unboundManifest.slots) {
      expect(unboundBuilt.artifact!.manifest.files).toContainEqual(
        expect.objectContaining({ path: slot.adoptedPath, sha256Hex: slot.adoptedHash }),
      );
    }
  });

  it("bundles @pressmake/three-runtime/vfx-presets through the sealed esbuild resolver and runs createVfxLabManager", async () => {
    const engine = new Three3DEngineAdapter();
    const ws = path.join(root, "vfx-presets-proj");
    await engine.scaffold(ws, "blank", "VFX Presets Subpath Test");
    await writeFile(
      path.join(ws, "src", "main.ts"),
      [
        'import { Scene } from "three";',
        'import { createVfxLabManager } from "@pressmake/three-runtime/vfx-presets";',
        'export function runVfxCheck() {',
        '  const scene = new Scene();',
        '  const vfx = createVfxLabManager(scene);',
        '  const h = vfx.spawn("crescent-slash", { position: [0, 0, 0], palette: "ember", startTime: 0 });',
        '  vfx.update(0.3);',
        '  const active = vfx.getActiveCount();',
        '  const ignored = h.root.userData.ignoreBounds === true;',
        '  vfx.dispose();',
        '  return { active, ignored, remaining: scene.children.length };',
        '}',
      ].join("\n"),
      "utf8",
    );

    const validated = await engine.validate(ws, { timeoutMs: 30_000 });
    expect(validated.ok, JSON.stringify(validated.issues)).toBe(true);

    const out = path.join(root, "vfx-presets-out");
    const built = await engine.build(ws, out, { timeoutMs: 30_000 });
    expect(built.manifest.engineId).toBe("three-3d");

    const bundle = await readFile(path.join(out, "assets", "main.js"), "utf8");
    expect(bundle).toContain("PressMakeVfxLabRoot");
    const notice = bundle.match(/\/\*![\s\S]*?\*\//g)?.find((comment) =>
      comment.includes("Copyright (c) 2026 Spellbound Labs"),
    );
    expect(notice).toContain("Permission is hereby granted, free of charge");
    expect(notice).toContain("copies or substantial portions of the Software.");
    expect(notice).toContain("THE SOFTWARE IS PROVIDED");
    expect(bundle).not.toMatch(/require\(["'](?:node:|@pressmake\/)/);
    expect(bundle).not.toMatch(/(?:from|import\s*\()\s*["'](?:node:|@pressmake\/)/);

    const modulePath = path.join(out, "vfx-presets-check.mjs");
    await writeFile(modulePath, bundle, "utf8");
    const mod = (await import(pathToFileURL(modulePath).href)) as {
      runVfxCheck: () => { active: number; ignored: boolean; remaining: number };
    };
    expect(mod.runVfxCheck()).toEqual({ active: 1, ignored: true, remaining: 0 });
  });

  it("rejects alternate spellings and deeper imports of the VFX presets subpath", async () => {
    const engine = new Three3DEngineAdapter();
    const ws = path.join(root, "vfx-import-boundary");
    await engine.scaffold(ws, "blank", "VFX Preset Import Boundary");

    for (const specifier of [
      "@pressmake/three-runtime/vfx-presets/internal",
      "@pressmake/three-runtime/vfx-presets/../vfx-presets",
    ]) {
      await writeFile(path.join(ws, "src", "main.ts"), `import ${JSON.stringify(specifier)};\n`);
      const validated = await engine.validate(ws, { timeoutMs: 30_000 });
      expect(validated.ok).toBe(false);
      expect(validated.issues.map((issue) => issue.message)).toEqual(expect.arrayContaining([
        expect.stringContaining(`Disallowed package import "${specifier}"`),
      ]));
    }
  });

  it("bundles static src/vfx/*.vfx.json imports with vfx.registerRecipe through the sealed esbuild resolver and keeps protocol/runtime sanitizer parity", async () => {
    const engine = new Three3DEngineAdapter();
    const ws = path.join(root, "custom-vfx-json-proj");
    await engine.scaffold(ws, "blank", "Custom VFX Recipe Bundle Test");

    const customRecipe = {
      schemaVersion: 1,
      id: "azure-dragon-slash",
      name: "Azure Dragon Slash",
      surfaceMode: "daylight",
      paths: [
        {
          id: "dragon_arc",
          name: "Dragon Sweep",
          points: [
            [-2.0, 1.0, 0.8],
            [0, 1.35, 1.85],
            [2.0, 1.1, -0.35],
          ],
        },
      ],
      layers: [
        {
          type: "ribbon",
          name: "Dragon blade",
          pathId: "dragon_arc",
          mode: "travel",
          width: 1.25,
          noise: "flames",
          grad: ["#081c4f", "#0369a1", "#06b6d4", "#5eead4"],
          sizeCurve: "bell",
          intensity: 2.1,
        },
        {
          type: "particles",
          name: "Dragon shards",
          pathId: "dragon_arc",
          count: 96,
          sprite: "shard",
          grad: ["#67e8f9", "#0891b2", "#0c2d6b"],
          intensity: 2.35,
        },
      ],
    };

    // Cross-package parity: @pressmake/protocol and @pressmake/three-runtime produce identical sanitized output
    for (const sample of [
      customRecipe,
      {
        schemaVersion: 1,
        id: "sakura-remix",
        name: "Sakura Remix",
        basePreset: "petal-storm",
        palette: ["#6b0a32", "#db2777", "#f472b6"],
      },
      {
        schemaVersion: 1,
        id: "plane-guard",
        name: "Plane Guard",
        surfaceMode: "daylight",
        layers: [
          { type: "mesh", prim: "plane", noise: "none", fadeV0: 0, fadeV1: 0, core: 0.95, intensity: 4.5, grad: ["#ffffff", "#ffffff"] },
        ],
      },
      { ...customRecipe, layers: [{ type: "mesh", sizeCurve: "constructor", noise: { toString: false } }] },
      { ...customRecipe, extra: { ["__proto__"]: {} } },
      { ...customRecipe, extra: customRecipe.name.repeat(50_000) },
    ]) {
      expect(sanitizeRuntimeVfxRecipe(sample)).toEqual(sanitizeProtocolVfxRecipe(sample));
    }

    for (const basePreset of VFX_PRESET_IDS) {
      const recipe = { schemaVersion: 1, id: "custom-base", name: "Derived preset", basePreset };
      const parsed = sanitizeProtocolVfxRecipe(recipe);
      expect(parsed).toEqual(sanitizeRuntimeVfxRecipe(recipe));
      if (!parsed.ok) throw new Error(parsed.errors.join("; "));
      expect(parsed.budget.durationSec).toBe(compileVfxRecipe(parsed.recipe).definition.duration);
      const inheritedPaths = getVfxPreset(basePreset).paths;
      for (const { id: pathId } of inheritedPaths) {
        const inherited = { ...recipe, replaceLayers: true, layers: [{ type: "ribbon", pathId, dur: 0.4 }] };
        expect(sanitizeProtocolVfxRecipe(inherited)).toEqual(sanitizeRuntimeVfxRecipe(inherited));
        expect(sanitizeProtocolVfxRecipe(inherited)).toMatchObject({ ok: true, budget: { durationSec: 0.4 } });
      }
      expect(sanitizeProtocolVfxRecipe({
        ...recipe, layers: [{ type: "ribbon", pathId: "unknown-path" }],
      })).toMatchObject({ ok: false, issues: [{ code: "UNKNOWN_PATH_ID" }] });
    }

    await mkdir(path.join(ws, "src", "vfx"), { recursive: true });
    await writeFile(
      path.join(ws, "src", "vfx", "azure-dragon-slash.vfx.json"),
      `${JSON.stringify(customRecipe, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      path.join(ws, "src", "main.ts"),
      [
        'import { Scene } from "three";',
        'import { createVfxLabManager } from "@pressmake/three-runtime/vfx-presets";',
        'import customVfx from "./vfx/azure-dragon-slash.vfx.json";',
        'export function runCustomVfxCheck() {',
        '  const scene = new Scene();',
        '  const vfx = createVfxLabManager(scene, { surfaceMode: "daylight" });',
        '  vfx.registerRecipe(customVfx);',
        '  const has = vfx.hasRecipe("azure-dragon-slash");',
        '  const handle = vfx.spawn("azure-dragon-slash", { position: [0, 0, 0], startTime: 0 });',
        '  vfx.update(0.32);',
        '  const active = vfx.getActiveCount();',
        '  const meshCount = handle.root.children.length;',
        '  const unregistered = vfx.unregisterRecipe("azure-dragon-slash");',
        '  vfx.dispose();',
        '  return { has, active, meshCount, unregistered, remaining: scene.children.length };',
        '}',
      ].join("\n"),
      "utf8",
    );

    const validated = await engine.validate(ws, { timeoutMs: 30_000 });
    expect(validated.ok, JSON.stringify(validated.issues)).toBe(true);

    const out = path.join(root, "custom-vfx-out");
    const built = await engine.build(ws, out, { timeoutMs: 30_000 });
    expect(built.manifest.engineId).toBe("three-3d");

    const bundle = await readFile(path.join(out, "assets", "main.js"), "utf8");
    expect(bundle).toContain("azure-dragon-slash");
    expect(bundle).not.toMatch(/require\(["'](?:node:|@pressmake\/)/);
    expect(bundle).not.toMatch(/(?:from|import\s*\()\s*["'](?:node:|@pressmake\/)/);

    const modulePath = path.join(out, "custom-vfx-check.mjs");
    await writeFile(modulePath, bundle, "utf8");
    const mod = (await import(pathToFileURL(modulePath).href)) as {
      runCustomVfxCheck: () => {
        has: boolean;
        active: number;
        meshCount: number;
        unregistered: boolean;
        remaining: number;
      };
    };
    expect(mod.runCustomVfxCheck()).toEqual({
      has: true,
      active: 1,
      meshCount: 2,
      unregistered: true,
      remaining: 0,
    });
  });

  it("packages generated audio with the declared MIME types and bundles the audio bridge from its public exports", async () => {
    const engine = new Three3DEngineAdapter();
    const ws = path.join(root, "audio-bridge-proj");
    await engine.scaffold(ws, "blank", "3D Audio Bridge Bundle Test");

    const audioDir = path.join(ws, "assets", "audio");
    await mkdir(audioDir, { recursive: true });
    const bgmBytes = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]);
    const wavBytes = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "binary");
    const oggBytes = Buffer.from("OggS\x00\x02\x00\x00\x00\x00", "binary");
    const flacBytes = Buffer.from("fLaC", "ascii");
    const m4aBytes = Buffer.from("M4A ", "ascii");
    await writeFile(path.join(audioDir, "bgm.mp3"), bgmBytes);
    await writeFile(path.join(audioDir, "sfx-hit.wav"), wavBytes);
    await writeFile(path.join(audioDir, "sfx-ult.ogg"), oggBytes);
    await writeFile(path.join(audioDir, "bgm-ambient.flac"), flacBytes);
    await writeFile(path.join(audioDir, "bgm-boss.m4a"), m4aBytes);

    await writeFile(
      path.join(ws, "src", "main.ts"),
      [
        'import { createThreeAudioBridge as createFromRoot } from "@pressmake/three-runtime";',
        'import { createThreeAudioBridge } from "@pressmake/three-runtime/audio-bridge";',
        'export async function runAudioBridgeCheck() {',
        '  const sameExport = createFromRoot === createThreeAudioBridge;',
        '  const bridge = createThreeAudioBridge({',
        '    bgmUrl: "assets/audio/bgm.mp3",',
        '    bgmVolume: 0.34,',
        '    sfxUrls: {',
        '      hit: "assets/audio/sfx-hit.wav",',
        '      ult: "assets/audio/sfx-ult.ogg",',
        '    },',
        '  });',
        '  await bridge.unlock();',
        '  const tel = bridge.getAudioTelemetry();',
        '  const stats = bridge.getStats();',
        '  bridge.setMuted(true);',
        '  const muted = bridge.isMuted();',
        '  bridge.reset();',
        '  bridge.dispose();',
        '  return { sameExport, tel, bgmUrl: stats.bgmUrl, muted };',
        '}',
      ].join("\n"),
      "utf8",
    );

    const validated = await engine.validate(ws, { timeoutMs: 30_000 });
    expect(validated.ok, JSON.stringify(validated.issues)).toBe(true);

    const out = path.join(root, "audio-bridge-out");
    const built = await engine.build(ws, out, { timeoutMs: 30_000 });
    expect(built.manifest.engineId).toBe("three-3d");

    const fileMap = new Map(built.manifest.files.map((f) => [f.path, f]));
    expect(fileMap.get("assets/audio/bgm.mp3")?.bytes).toBe(bgmBytes.length);
    expect(fileMap.get("assets/audio/sfx-hit.wav")?.bytes).toBe(wavBytes.length);
    expect(fileMap.get("assets/audio/sfx-ult.ogg")?.bytes).toBe(oggBytes.length);
    expect(fileMap.get("assets/audio/bgm-ambient.flac")).toMatchObject({ bytes: flacBytes.length, contentType: "audio/flac" });
    expect(fileMap.get("assets/audio/bgm-boss.m4a")).toMatchObject({ bytes: m4aBytes.length, contentType: "audio/mp4" });
    expect(await readFile(path.join(out, "assets", "audio", "bgm.mp3"))).toEqual(bgmBytes);
    expect(await readFile(path.join(out, "assets", "audio", "sfx-hit.wav"))).toEqual(wavBytes);
    expect(await readFile(path.join(out, "assets", "audio", "sfx-ult.ogg"))).toEqual(oggBytes);

    const bundle = await readFile(path.join(out, "assets", "main.js"), "utf8");
    expect(bundle).not.toMatch(/require\(["'](?:node:|@pressmake\/)/);
    expect(bundle).not.toMatch(/(?:from|import\s*\()\s*["'](?:node:|@pressmake\/)/);

    const modulePath = path.join(out, "audio-bridge-check.mjs");
    await writeFile(modulePath, bundle, "utf8");
    const mod = (await import(pathToFileURL(modulePath).href)) as {
      runAudioBridgeCheck: () => Promise<{
        sameExport: boolean;
        tel: Record<string, unknown>;
        bgmUrl: string | null;
        muted: boolean;
      }>;
    };
    const result = await mod.runAudioBridgeCheck();
    expect(result).toEqual({
      sameExport: true,
      bgmUrl: "assets/audio/bgm.mp3",
      muted: true,
      tel: {
        audioMuted: false,
        audioUnlocked: false,
        audioContextState: "unavailable",
        audioCueCount: 0,
        audioPeakDelta: 0,
        audioOutputPeak: 0,
      },
    });
  });

  it("attaches bounded schema hints from @pressmake/protocol on invalid design-constraints.json and src/assets.manifest.json without echoing caller values", async () => {
    const engine = new Three3DEngineAdapter();
    const ws = path.join(root, "schema-hints-3d");
    await engine.scaffold(ws, "blank", "Schema Hints 3D");

    const secretMarker = "SECRET_USER_VALUE_DO_NOT_ECHO_999";
    await writeFile(
      path.join(ws, "design-constraints.json"),
      JSON.stringify({
        schemaVersion: 1,
        gameTitle: "Schema Hints 3D",
        engineId: "three-3d",
        coreFantasy: "Test schema hints",
        coreLoop: "Loop",
        keyChoices: ["Choice"],
        lockedRules: [],
        experienceProbe: {
          action: "Boost",
          expected: "Boost activates",
          metric: { name: "boostActive", value: secretMarker },
          desktop: [{ type: "key", code: "Space", holdMs: 200, until: { condition: { operator: "eq", metric: "boostActive", value: true }, timeoutMs: 500 } }],
          mobile: [{ type: "tap", at: { target: "boost" }, holdMs: 120 }],
        },
      }),
      "utf8",
    );
    await writeFile(
      path.join(ws, "src", "assets.manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        slots: [{ slotId: "car", kind: secretMarker, label: secretMarker, adoptedHash: "not-a-hash", adoptedPath: "assets/car.glb" }],
      }),
      "utf8",
    );

    const validation = await engine.validate(ws, { timeoutMs: 30_000 });
    expect(validation.ok).toBe(false);
    const designIssues = validation.issues.filter((i) => i.file === "design-constraints.json" && i.code === "SCHEMA_INVALID");
    expect(designIssues.length).toBeGreaterThan(0);
    expect(designIssues.some((i) => i.message.includes("metric.equals") && i.message.includes("until.condition.value"))).toBe(true);
    expect(designIssues.every((i) => !i.message.includes(secretMarker))).toBe(true);

    const manifestIssues = validation.issues.filter((i) => i.file === "src/assets.manifest.json" && i.code === "SCHEMA_INVALID");
    expect(manifestIssues.length).toBeGreaterThan(0);
    expect(manifestIssues.some((i) => i.message.includes('"schemaVersion":1') || i.message.includes("adoptedHash"))).toBe(true);
    expect(manifestIssues.every((i) => !i.message.includes(secretMarker))).toBe(true);
  });

  it("unbound-nightline eliminates 120Hz (8.33ms) fixed-step car/camera sawtooth jitter via createFixedStepPresentation", () => {
    const FIXED_DT = 1 / 60;
    const FRAME_DT_120HZ = 1 / 120;
    const track = getCircuitTrack();
    const tuning = {
      laps: 2,
      aiDifficulty: 1,
      driftAssist: true,
      nitroPower: 1.1,
      roadWetness: 0.85,
      reducedMotion: false,
    };

    const run120HzPass = (interpolate: boolean) => {
      const sim = new StreetRaceSimulation(track, tuning, 42);
      sim.reset(42, "cruise");
      const readPose = () => {
        const p = sim.player;
        return {
          x: p.pos.x,
          y: p.pos.y,
          z: p.pos.z,
          heading: p.heading,
          visualYaw: p.visualYaw,
          steer: p.steer,
          nitroAmount: p.nitroAmount,
          s: p.s,
        };
      };
      const presentation = createFixedStepPresentation(
        readPose(),
        (src) => ({ ...src }),
        (a, b, alpha) => ({
          x: lerpPresentationValue(a.x, b.x, alpha),
          y: lerpPresentationValue(a.y, b.y, alpha),
          z: lerpPresentationValue(a.z, b.z, alpha),
          heading: lerpPresentationAngle(a.heading, b.heading, alpha),
          visualYaw: lerpPresentationAngle(a.visualYaw, b.visualYaw, alpha),
          steer: lerpPresentationValue(a.steer, b.steer, alpha),
          nitroAmount: lerpPresentationValue(a.nitroAmount, b.nitroAmount, alpha),
          s: track.wrapS(a.s + track.signedDeltaS(a.s, b.s) * alpha),
        }),
      );

      const camPos = new THREE.Vector3();
      const desiredCamPos = new THREE.Vector3();
      const tmpFwd = new THREE.Vector3();
      const tmpRight = new THREE.Vector3();
      const initialPose = presentation.sample(FIXED_DT, FIXED_DT);
      tmpFwd.set(-Math.sin(initialPose.heading), 0, -Math.cos(initialPose.heading)).normalize();
      tmpRight.set(Math.cos(initialPose.heading), 0, -Math.sin(initialPose.heading)).normalize();
      camPos
        .set(initialPose.x, initialPose.y, initialPose.z)
        .addScaledVector(tmpFwd, -6.15)
        .addScaledVector(tmpRight, 0.45);
      camPos.y = 1.72;

      // Warm up for 3s (180 ticks = 360 frames @ 120Hz) so speed & follow-camera reach steady state
      let accumulator = 0;
      for (let frame = 0; frame < 360; frame++) {
        accumulator += FRAME_DT_120HZ;
        while (accumulator >= FIXED_DT) {
          sim.step(FIXED_DT, { throttle: true, brake: false, left: false, right: false, drift: false, nitro: false });
          presentation.capture(readPose());
          accumulator -= FIXED_DT;
        }
        const warmPose = interpolate ? presentation.sample(accumulator, FIXED_DT) : readPose();
        tmpFwd.set(-Math.sin(warmPose.heading), 0, -Math.cos(warmPose.heading)).normalize();
        tmpRight.set(Math.cos(warmPose.heading), 0, -Math.sin(warmPose.heading)).normalize();
        desiredCamPos
          .set(warmPose.x, warmPose.y, warmPose.z)
          .addScaledVector(tmpFwd, -6.15)
          .addScaledVector(tmpRight, 0.45 + warmPose.steer * 0.45);
        desiredCamPos.y = 1.72;
        camPos.lerp(desiredCamPos, 1 - Math.exp(-FRAME_DT_120HZ * 9.5));
      }

      const carPositions: THREE.Vector3[] = [];
      const camGaps: number[] = [];

      for (let frame = 0; frame < 120; frame++) {
        accumulator += FRAME_DT_120HZ;
        // Gently steer into a clean turn without hitting the barrier (straight + cornering)
        const steerLeft = frame >= 60 && frame < 78;
        while (accumulator >= FIXED_DT) {
          sim.step(FIXED_DT, {
            throttle: true,
            brake: false,
            left: steerLeft,
            right: false,
            drift: false,
            nitro: false,
          });
          presentation.capture(readPose());
          accumulator -= FIXED_DT;
        }
        const pose = interpolate
          ? presentation.sample(accumulator, FIXED_DT)
          : readPose();
        tmpFwd.set(-Math.sin(pose.heading), 0, -Math.cos(pose.heading)).normalize();
        tmpRight.set(Math.cos(pose.heading), 0, -Math.sin(pose.heading)).normalize();
        desiredCamPos
          .set(pose.x, pose.y, pose.z)
          .addScaledVector(tmpFwd, -6.15)
          .addScaledVector(tmpRight, 0.45 + pose.steer * 0.45);
        desiredCamPos.y = 1.72;

        const k = 1 - Math.exp(-FRAME_DT_120HZ * 9.5);
        camPos.lerp(desiredCamPos, k);

        const carVec = new THREE.Vector3(pose.x, pose.y, pose.z);
        carPositions.push(carVec);
        camGaps.push(carVec.distanceTo(camPos));
      }

      const deltaCarDist: number[] = [];
      const deltaCamGap: number[] = [];
      for (let i = 1; i < carPositions.length; i++) {
        deltaCarDist.push(carPositions[i]!.distanceTo(carPositions[i - 1]!));
        deltaCamGap.push(Math.abs(camGaps[i]! - camGaps[i - 1]!));
      }
      const carDeltaSawtooth = deltaCarDist.slice(1).map((d, i) => Math.abs(d - deltaCarDist[i]!));
      const zeroAdvanceFrames = deltaCarDist.filter((d) => d < 1e-4).length;
      return {
        zeroAdvanceFrames,
        minCarDelta: Math.min(...deltaCarDist),
        maxCarDelta: Math.max(...deltaCarDist),
        maxCarDeltaSawtooth: Math.max(...carDeltaSawtooth),
        maxDeltaCamGap: Math.max(...deltaCamGap),
        meanDeltaCamGap: deltaCamGap.reduce((s, v) => s + v, 0) / deltaCamGap.length,
        sampleCarDeltas: deltaCarDist.slice(0, 8).map((v) => Number(v.toFixed(4))),
        sampleCamGapDeltas: deltaCamGap.slice(0, 8).map((v) => Number(v.toFixed(4))),
      };
    };

    const before = run120HzPass(false);
    const after = run120HzPass(true);

    // Before fix: every even frame has 0m advance and odd frames jump >1.1m, shaking camera gap by ~0.5-1.1m
    expect(before.zeroAdvanceFrames).toBeGreaterThanOrEqual(55);
    expect(before.maxCarDelta).toBeGreaterThan(1.1);
    expect(before.maxCarDeltaSawtooth).toBeGreaterThan(1.1);
    expect(before.maxDeltaCamGap).toBeGreaterThan(0.45);

    // After fix: every single 8.33ms frame advances smoothly (~0.59m/frame) with zero sawtooth & <1cm cam-gap delta
    expect(after.zeroAdvanceFrames).toBe(0);
    expect(after.minCarDelta).toBeGreaterThan(0.5);
    expect(after.maxCarDeltaSawtooth).toBeLessThan(0.01);
    expect(after.maxDeltaCamGap).toBeLessThan(0.01);
  });

  it("unbound-nightline maintains smooth visualYaw, driftDir, and body roll continuity across full countersteer, release, braking, and AI cornering", () => {
    const FIXED_DT = 1 / 60;
    const track = getCircuitTrack();
    const tuning = {
      laps: 2,
      aiDifficulty: 1,
      driftAssist: true,
      nitroPower: 1.1,
      roadWetness: 0.85,
      reducedMotion: false,
    };

    const wrapAngleDelta = (a: number): number => {
      let d = a % (Math.PI * 2);
      if (d > Math.PI) d -= Math.PI * 2;
      if (d < -Math.PI) d += Math.PI * 2;
      return d;
    };

    const sim = new StreetRaceSimulation(track, tuning, 42);
    sim.reset(42, "cruise");

    // Warm up straight for 1.0s so the car reaches high speed (~200+ km/h)
    for (let i = 0; i < 60; i++) {
      sim.step(FIXED_DT, { throttle: true, brake: false, left: false, right: false, drift: false, nitro: false });
    }
    expect(sim.player.speed).toBeGreaterThan(45);

    let maxVisualYawDelta = 0;
    let maxHeadingDelta = 0;
    let maxDriftDirDelta = 0;
    let maxBodyRollDelta = 0;
    let maxCamTargetLatDelta = 0;

    const computeChaseTargetLat = (s: StreetRaceSimulation) =>
      s.player.steer * 0.35 - s.player.driftDir * s.player.driftAmount * 0.28;

    const runPhase = (
      targetSim: StreetRaceSimulation,
      ticks: number,
      input: { throttle: boolean; brake: boolean; left: boolean; right: boolean; drift: boolean; nitro: boolean },
    ) => {
      let phaseMaxYawDelta = 0;
      let phaseMaxDriftDirDelta = 0;
      let prevVisualYaw = targetSim.player.visualYaw;
      let prevHeading = targetSim.player.heading;
      let prevDriftDir = targetSim.player.driftDir;
      let prevBodyRoll = targetSim.player.bodyRoll;
      let prevTargetLat = computeChaseTargetLat(targetSim);

      for (let i = 0; i < ticks; i++) {
        targetSim.step(FIXED_DT, input);
        const yawDelta = Math.abs(wrapAngleDelta(targetSim.player.visualYaw - prevVisualYaw));
        const headingDelta = Math.abs(wrapAngleDelta(targetSim.player.heading - prevHeading));
        const driftDirDelta = Math.abs(targetSim.player.driftDir - prevDriftDir);
        const rollDelta = Math.abs(targetSim.player.bodyRoll - prevBodyRoll);
        const targetLat = computeChaseTargetLat(targetSim);
        const targetLatDelta = Math.abs(targetLat - prevTargetLat);

        phaseMaxYawDelta = Math.max(phaseMaxYawDelta, yawDelta);
        phaseMaxDriftDirDelta = Math.max(phaseMaxDriftDirDelta, driftDirDelta);
        maxVisualYawDelta = Math.max(maxVisualYawDelta, yawDelta);
        maxHeadingDelta = Math.max(maxHeadingDelta, headingDelta);
        maxDriftDirDelta = Math.max(maxDriftDirDelta, driftDirDelta);
        maxBodyRollDelta = Math.max(maxBodyRollDelta, rollDelta);
        maxCamTargetLatDelta = Math.max(maxCamTargetLatDelta, targetLatDelta);

        expect(Number.isFinite(targetSim.player.visualYaw)).toBe(true);
        expect(Number.isFinite(targetSim.player.slipAngle)).toBe(true);
        expect(Number.isFinite(targetSim.player.driftDir)).toBe(true);
        expect(targetSim.player.speed).toBeGreaterThanOrEqual(0);

        prevVisualYaw = targetSim.player.visualYaw;
        prevHeading = targetSim.player.heading;
        prevDriftDir = targetSim.player.driftDir;
        prevBodyRoll = targetSim.player.bodyRoll;
        prevTargetLat = targetLat;
      }
      return { phaseMaxYawDelta, phaseMaxDriftDirDelta };
    };

    // 1. High-speed left drift for 1.5s (90 ticks)
    const leftDrift = runPhase(sim, 90, {
      throttle: true,
      brake: false,
      left: true,
      right: false,
      drift: true,
      nitro: false,
    });
    expect(sim.player.slipAngle).toBeGreaterThan(0.32);
    expect(sim.player.driftDir).toBeLessThan(-0.7);
    expect(sim.player.driftAmount).toBeGreaterThan(0.8);

    // 2. Instant full countersteer right + drift for 1.5s (90 ticks)
    const countersteerRight = runPhase(sim, 90, {
      throttle: true,
      brake: false,
      left: false,
      right: true,
      drift: true,
      nitro: false,
    });
    expect(sim.player.slipAngle).toBeLessThan(-0.32);
    expect(sim.player.driftDir).toBeGreaterThan(0.7);
    expect(sim.player.driftAmount).toBeGreaterThan(0.8);
    expect(sim.player.steer).toBeLessThan(-0.4);

    // 3. Instant full key release from right drift for 1.0s (60 ticks) — previously snapped +48 deg when steer -> 0!
    const releaseFromRight = runPhase(sim, 60, {
      throttle: true,
      brake: false,
      left: false,
      right: false,
      drift: false,
      nitro: false,
    });
    expect(Math.abs(sim.player.slipAngle)).toBeLessThan(0.03);
    expect(Math.abs(sim.player.driftDir)).toBeLessThan(0.08);
    expect(sim.player.driftAmount).toBeLessThan(0.08);
    expect(Math.abs(wrapAngleDelta(sim.player.visualYaw - sim.player.heading))).toBeLessThan(0.03);

    // 3b. Dedicated fresh right drift (1.5s) -> instant release (1.0s) verifying driftDir never flips sign on release
    const releaseSim = new StreetRaceSimulation(track, tuning, 42);
    releaseSim.reset(42, "cruise");
    runPhase(releaseSim, 60, { throttle: true, brake: false, left: false, right: false, drift: false, nitro: false });
    const freshRightDrift = runPhase(releaseSim, 90, {
      throttle: true,
      brake: false,
      left: false,
      right: true,
      drift: true,
      nitro: false,
    });
    expect(releaseSim.player.slipAngle).toBeLessThan(-0.32);
    expect(releaseSim.player.driftDir).toBeGreaterThan(0.7);
    let minDriftDirOnRelease = releaseSim.player.driftDir;
    let prevReleaseYaw = releaseSim.player.visualYaw;
    for (let i = 0; i < 60; i++) {
      releaseSim.step(FIXED_DT, { throttle: true, brake: false, left: false, right: false, drift: false, nitro: false });
      const dYaw = Math.abs(wrapAngleDelta(releaseSim.player.visualYaw - prevReleaseYaw));
      expect(dYaw).toBeLessThanOrEqual(0.08);
      maxVisualYawDelta = Math.max(maxVisualYawDelta, dYaw);
      minDriftDirOnRelease = Math.min(minDriftDirOnRelease, releaseSim.player.driftDir);
      prevReleaseYaw = releaseSim.player.visualYaw;
    }
    expect(minDriftDirOnRelease).toBeGreaterThanOrEqual(-0.01);
    expect(Math.abs(releaseSim.player.slipAngle)).toBeLessThan(0.03);
    expect(Math.abs(releaseSim.player.driftDir)).toBeLessThan(0.08);

    // 3c. High-speed open-road S-bend countersteer (left -> right) confirms car smoothly turns into target right direction
    const sBendSim = new StreetRaceSimulation(track, tuning, 42);
    sBendSim.reset(42, "cruise");
    runPhase(sBendSim, 60, { throttle: true, brake: false, left: false, right: false, drift: false, nitro: false });
    runPhase(sBendSim, 21, { throttle: true, brake: false, left: true, right: false, drift: true, nitro: false });
    const headingBeforeCountersteer = sBendSim.player.heading;
    const sBendRight = runPhase(sBendSim, 30, {
      throttle: true,
      brake: false,
      left: false,
      right: true,
      drift: true,
      nitro: false,
    });
    expect(wrapAngleDelta(sBendSim.player.heading - headingBeforeCountersteer)).toBeLessThan(-0.15);
    expect(sBendSim.player.slipAngle).toBeLessThan(-0.25);

    // 4. High-speed left drift followed by sudden full braking (S / ArrowDown) + right countersteer to stop
    runPhase(sim, 60, {
      throttle: true,
      brake: false,
      left: true,
      right: false,
      drift: true,
      nitro: false,
    });
    const brakeCountersteer = runPhase(sim, 120, {
      throttle: false,
      brake: true,
      left: false,
      right: true,
      drift: false,
      nitro: false,
    });
    expect(sim.player.speed).toBeGreaterThanOrEqual(0);
    expect(sim.player.speed).toBeLessThan(5);
    expect(Math.abs(sim.player.slipAngle)).toBeLessThan(0.02);
    expect(Math.abs(sim.player.bodyRoll)).toBeLessThan(0.02);

    // Strict per-tick angular velocity & driftDir continuity invariants (eliminates 0.845 rad / 48.4 deg snap & +-2 driftDir flip)
    expect(leftDrift.phaseMaxYawDelta).toBeLessThanOrEqual(0.08);
    expect(countersteerRight.phaseMaxYawDelta).toBeLessThanOrEqual(0.08);
    expect(releaseFromRight.phaseMaxYawDelta).toBeLessThanOrEqual(0.08);
    expect(freshRightDrift.phaseMaxYawDelta).toBeLessThanOrEqual(0.08);
    expect(sBendRight.phaseMaxYawDelta).toBeLessThanOrEqual(0.08);
    expect(brakeCountersteer.phaseMaxYawDelta).toBeLessThanOrEqual(0.08);
    expect(maxVisualYawDelta).toBeLessThanOrEqual(0.08);
    expect(maxHeadingDelta).toBeLessThanOrEqual(0.08);
    expect(maxDriftDirDelta).toBeLessThanOrEqual(0.25);
    expect(maxBodyRollDelta).toBeLessThanOrEqual(0.05);
    expect(maxCamTargetLatDelta).toBeLessThanOrEqual(0.1);

    // 5. Track recovery resets continuous drift/slip state cleanly
    sim.player.slipAngle = 0.4;
    sim.player.driftDir = -0.9;
    sim.player.driftAmount = 0.9;
    sim.recoverPlayerToTrack();
    expect(sim.player.slipAngle).toBe(0);
    expect(sim.player.driftDir).toBe(0);
    expect(sim.player.driftAmount).toBe(0);
    expect(sim.player.visualYaw).toBe(sim.player.heading);

    // 6. AI rivals also exhibit smooth continuous yaw & driftDir through corners (no Math.sign snaps)
    const raceSim = new StreetRaceSimulation(track, tuning, 42);
    // Advance past countdown (2.1s = 126 ticks) + 12s of racing into corners
    for (let i = 0; i < 140; i++) {
      raceSim.step(FIXED_DT, { throttle: true, brake: false, left: false, right: false, drift: false, nitro: false });
    }
    const prevAiYaws = raceSim.rivals.map((r) => r.visualYaw);
    const prevAiDirs = raceSim.rivals.map((r) => r.driftDir);
    let maxAiYawDelta = 0;
    let maxAiDirDelta = 0;
    for (let i = 0; i < 600; i++) {
      raceSim.step(FIXED_DT, { throttle: true, brake: false, left: false, right: false, drift: false, nitro: false });
      for (let r = 0; r < raceSim.rivals.length; r++) {
        const ai = raceSim.rivals[r]!;
        maxAiYawDelta = Math.max(maxAiYawDelta, Math.abs(wrapAngleDelta(ai.visualYaw - prevAiYaws[r]!)));
        maxAiDirDelta = Math.max(maxAiDirDelta, Math.abs(ai.driftDir - prevAiDirs[r]!));
        prevAiYaws[r] = ai.visualYaw;
        prevAiDirs[r] = ai.driftDir;
      }
    }
    expect(maxAiYawDelta).toBeLessThanOrEqual(0.08);
    expect(maxAiDirDelta).toBeLessThanOrEqual(0.25);
  });

  it("unbound-nightline snaps chase/close camera immediately behind the car when returning from hood after a 180-degree turnaround", () => {
    const FIXED_DT = 1 / 60;
    const track = getCircuitTrack();
    const camera = new THREE.PerspectiveCamera(58, 16 / 9, 0.15, 760);
    const controller = createRaceCameraController(camera, track);
    const tuning = {
      laps: 2,
      aiDifficulty: 1,
      driftAssist: true,
      nitroPower: 1.1,
      roadWetness: 0.85,
      reducedMotion: true,
    };
    const sim = new StreetRaceSimulation(track, tuning, 42);
    sim.reset(42, "cruise");
    const car = sim.player;

    const syncCarDirs = () => {
      car.forward.set(-Math.sin(car.visualYaw), 0, -Math.cos(car.visualYaw)).normalize();
      car.right.set(Math.cos(car.visualYaw), 0, -Math.sin(car.visualYaw)).normalize();
    };
    syncCarDirs();

    // 1. Settle in chase mode facing heading = 0 (-Z)
    let t = 0;
    for (let i = 0; i < 20; i++) {
      t += FIXED_DT;
      controller.update({
        snap: i === 0,
        dt: FIXED_DT,
        renderTime: t,
        car,
        trackS: car.s,
        playMode: "cruise",
        racePhase: "cruise",
        cameraView: "chase",
        activeShot: "chase",
        viewportWidth: 1280,
        reducedMotion: true,
      });
    }
    expect(camera.position.z - car.pos.z).toBeGreaterThan(5.5);

    // 2. Switch to hood camera and turn car 180 degrees (now facing +Z, heading = Math.PI)
    car.heading = Math.PI;
    car.visualYaw = Math.PI;
    syncCarDirs();
    for (let i = 0; i < 15; i++) {
      t += FIXED_DT;
      controller.update({
        snap: false,
        dt: FIXED_DT,
        renderTime: t,
        car,
        trackS: car.s,
        playMode: "cruise",
        racePhase: "cruise",
        cameraView: "hood",
        activeShot: "chase",
        viewportWidth: 1280,
        reducedMotion: true,
      });
    }

    // 3. Switch back from hood -> chase (snap: false) and verify frame 0 + following frames stay strictly behind the tail looking forward
    const carFwd = new THREE.Vector3(-Math.sin(car.heading), 0, -Math.cos(car.heading)).normalize();
    const relPos = new THREE.Vector3();
    const viewDir = new THREE.Vector3();
    for (let frame = 0; frame < 10; frame++) {
      t += FIXED_DT;
      controller.update({
        snap: false,
        dt: FIXED_DT,
        renderTime: t,
        car,
        trackS: car.s,
        playMode: "cruise",
        racePhase: "cruise",
        cameraView: "chase",
        activeShot: "chase",
        viewportWidth: 1280,
        reducedMotion: true,
      });
      relPos.subVectors(camera.position, car.pos);
      viewDir.subVectors(controller.getLookTarget(), camera.position);
      // Camera MUST be behind the car (~-6.5m along carFwd), NEVER in front of the nose!
      expect(relPos.dot(carFwd)).toBeLessThan(-5.5);
      expect(camera.position.y).toBeCloseTo(car.pos.y + 2.55, 2);
      // Camera MUST look forward along carFwd, NEVER backward at the car's nose!
      expect(viewDir.dot(carFwd)).toBeGreaterThan(10);
    }

    // 4. Normal chase -> close transition still interpolates smoothly (no hard snap between car-relative views)
    t += FIXED_DT;
    controller.update({
      snap: false,
      dt: FIXED_DT,
      renderTime: t,
      car,
      trackS: car.s,
      playMode: "cruise",
      racePhase: "cruise",
      cameraView: "close",
      activeShot: "chase",
      viewportWidth: 1280,
      reducedMotion: true,
    });
    expect(camera.position.y).toBeLessThan(car.pos.y + 2.54);
    expect(camera.position.y).toBeGreaterThan(car.pos.y + 2.15);

    // 5. Switch to hood, flip 180 degrees back to heading = 0, then enter close camera -> immediately behind car on frame 0
    car.heading = 0;
    car.visualYaw = 0;
    syncCarDirs();
    t += FIXED_DT;
    controller.update({
      snap: false,
      dt: FIXED_DT,
      renderTime: t,
      car,
      trackS: car.s,
      playMode: "cruise",
      racePhase: "cruise",
      cameraView: "hood",
      activeShot: "chase",
      viewportWidth: 1280,
      reducedMotion: true,
    });
    t += FIXED_DT;
    controller.update({
      snap: false,
      dt: FIXED_DT,
      renderTime: t,
      car,
      trackS: car.s,
      playMode: "cruise",
      racePhase: "cruise",
      cameraView: "close",
      activeShot: "chase",
      viewportWidth: 1280,
      reducedMotion: true,
    });
    carFwd.set(-Math.sin(car.heading), 0, -Math.cos(car.heading)).normalize();
    relPos.subVectors(camera.position, car.pos);
    viewDir.subVectors(controller.getLookTarget(), camera.position);
    expect(relPos.dot(carFwd)).toBeLessThan(-4.2);
    expect(camera.position.y).toBeCloseTo(car.pos.y + 2.05, 2);
    expect(viewDir.dot(carFwd)).toBeGreaterThan(10);

    // 6. Returning from victory-orbit (finished) back to chase after heading change also snaps cleanly behind car
    car.heading = Math.PI * 0.75;
    car.visualYaw = car.heading;
    syncCarDirs();
    t += FIXED_DT;
    controller.update({
      snap: false,
      dt: FIXED_DT,
      renderTime: t,
      car,
      trackS: car.s,
      playMode: "racing",
      racePhase: "finished",
      cameraView: "chase",
      activeShot: "chase",
      viewportWidth: 1280,
      reducedMotion: true,
    });
    t += FIXED_DT;
    controller.update({
      snap: false,
      dt: FIXED_DT,
      renderTime: t,
      car,
      trackS: car.s,
      playMode: "racing",
      racePhase: "racing",
      cameraView: "chase",
      activeShot: "chase",
      viewportWidth: 1280,
      reducedMotion: true,
    });
    carFwd.set(-Math.sin(car.heading), 0, -Math.cos(car.heading)).normalize();
    relPos.subVectors(camera.position, car.pos);
    viewDir.subVectors(controller.getLookTarget(), camera.position);
    expect(relPos.dot(carFwd)).toBeLessThan(-5.5);
    expect(viewDir.dot(carFwd)).toBeGreaterThan(10);
  });

  it("unbound-nightline records accurate later finish times for trailing AI and orders same-tick finishers by exact crossing fraction", () => {
    const FIXED_DT = 1 / 60;
    const track = getCircuitTrack();
    const tuning = {
      laps: 1,
      aiDifficulty: 1,
      driftAssist: true,
      nitroPower: 1.1,
      roadWetness: 0.85,
      reducedMotion: false,
    };

    const placeRacerNearFinish = (
      r: StreetRaceSimulation["player"],
      distBehindFinish: number,
      lateral: number,
      speed: number,
    ) => {
      const targetDist = tuning.laps * track.totalLength;
      const s = track.wrapS(track.totalLength - distBehindFinish);
      const smp = track.sampleAtS(s);
      r.s = s;
      r.lateral = lateral;
      r.aiTargetLateral = lateral;
      r.pos.copy(smp.pos).addScaledVector(smp.right, lateral);
      r.heading = smp.heading;
      r.visualYaw = smp.heading;
      r.speed = speed;
      r.lap = 1;
      r.nextCheckpoint = track.checkpoints.length;
      r.totalProgress = targetDist - distBehindFinish;
      r.finished = false;
      r.finishTime = 0;
    };

    // Part A: Player finishes first, trailing 3 AI finish later and must each record distinct strictly later finish times
    const finishedIds: string[] = [];
    let reportedPlayerRank = -1;
    const simA = new StreetRaceSimulation(track, tuning, 42, {
      onFinish(rank) {
        reportedPlayerRank = rank;
      },
      onRacerFinish(racer) {
        finishedIds.push(racer.id);
      },
    });
    // Advance past 2.1s countdown into active racing
    for (let i = 0; i < 140; i++) {
      simA.step(FIXED_DT, { throttle: true, brake: false, left: false, right: false, drift: false, nitro: false });
    }
    expect(simA.phase).toBe("racing");

    placeRacerNearFinish(simA.player, 6, 0, 62);
    placeRacerNearFinish(simA.rivals[0]!, 45, -3.5, 58);
    placeRacerNearFinish(simA.rivals[1]!, 95, 3.5, 56);
    placeRacerNearFinish(simA.rivals[2]!, 150, -3.5, 54);

    let playerFinishSnapshotTime = 0;
    for (let i = 0; i < 360; i++) {
      simA.step(FIXED_DT, { throttle: true, brake: false, left: false, right: false, drift: false, nitro: false });
      if (simA.player.finished && playerFinishSnapshotTime === 0) {
        playerFinishSnapshotTime = simA.raceTime;
      }
      if (simA.racers.every((r) => r.finished)) break;
    }

    expect(reportedPlayerRank).toBe(1);
    expect(simA.phase).toBe("finished");
    expect(simA.racers.every((r) => r.finished)).toBe(true);
    // Player HUD clock stays frozen at player's exact finishTime while internal elapsedRaceTime keeps ticking for AI
    expect(simA.raceTime).toBe(simA.player.finishTime);
    expect(simA.raceTime).toBe(playerFinishSnapshotTime);
    expect(simA.elapsedRaceTime).toBeGreaterThan(simA.player.finishTime + 1.5);
    // Every trailing AI gets its own strictly later finish time (never clamped to player's finishTime!)
    expect(simA.rivals[0]!.finishTime).toBeGreaterThan(simA.player.finishTime + 0.3);
    expect(simA.rivals[1]!.finishTime).toBeGreaterThan(simA.rivals[0]!.finishTime + 0.3);
    expect(simA.rivals[2]!.finishTime).toBeGreaterThan(simA.rivals[1]!.finishTime + 0.3);
    expect(finishedIds).toEqual(["player", "rival-0", "rival-1", "rival-2"]);

    // Part B: Same-tick finish must rank by exact crossing fraction, independent of racers[] array order (player is index 0!)
    let photoFinishPlayerRank = -1;
    const photoFinishOrder: string[] = [];
    const simB = new StreetRaceSimulation(track, tuning, 42, {
      onFinish(rank) {
        photoFinishPlayerRank = rank;
      },
      onRacerFinish(racer) {
        photoFinishOrder.push(racer.id);
      },
    });
    for (let i = 0; i < 140; i++) {
      simB.step(FIXED_DT, { throttle: true, brake: false, left: false, right: false, drift: false, nitro: false });
    }
    expect(simB.racers[0]!.isPlayer).toBe(true);
    expect(simB.racers[1]!.id).toBe("rival-0");

    // Place rival-0 much closer to the line (0.15m behind @ 66m/s -> ~1.10m/tick -> crossFraction ~0.14)
    // Place player further back (0.85m behind @ 60m/s -> ~1.00m/tick -> crossFraction ~0.85)
    // Both cross on the EXACT SAME 60Hz tick, but rival-0 crosses earlier!
    placeRacerNearFinish(simB.player, 0.85, 3.6, 60);
    placeRacerNearFinish(simB.rivals[0]!, 0.15, -3.6, 66);
    placeRacerNearFinish(simB.rivals[1]!, 80, -3.6, 55);
    placeRacerNearFinish(simB.rivals[2]!, 120, 3.6, 55);

    simB.step(FIXED_DT, { throttle: true, brake: false, left: false, right: false, drift: false, nitro: false });

    expect(simB.player.finished).toBe(true);
    expect(simB.rivals[0]!.finished).toBe(true);
    expect(simB.rivals[0]!.finishTime).toBeLessThan(simB.player.finishTime);
    expect(photoFinishOrder).toEqual(["rival-0", "player"]);
    expect(photoFinishPlayerRank).toBe(2);
    expect(simB.getPlayerPosition()).toBe(2);
    expect(simB.getStandings().slice(0, 2).map((r) => r.id)).toEqual(["rival-0", "player"]);
    expect(simB.raceTime).toBe(simB.player.finishTime);
  });
});
