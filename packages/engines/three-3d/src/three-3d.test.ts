import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AssetsManifestSchema, DesignConstraintsSchema, GameConfigSchema } from "@pressmake/protocol";
import { computeTrackedSourceDigest, sha256FileStreaming } from "@pressmake/protocol/node";
import { Three3DEngineAdapter } from "./index.js";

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
      'import { createVolumetricBeacon, createKitbashDressing as legacyDressing } from "@pressmake/three-runtime/scene-dressing";',
      'console.log(RuntimeSession, createDrivingPhysicsCapability, createSurfaceSculptPaintCapability, createMechanismGraphCapability, capabilities, createCraftMaterial, createKitbashDressing === legacyDressing, collectObjectMaterials, mountSeatedDriver, createVolumetricBeacon);',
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
    expect(js).not.toMatch(/require\(["'](?:node:|@pressmake\/)/);
    expect(js).not.toMatch(/(?:from|import\s*\()\s*["'](?:node:|@pressmake\/)/);
  });

  it("builds and runs the Three.js creator skill examples through public imports", async () => {
    const engine = new Three3DEngineAdapter();
    const skill = await readFile(path.join(engine.skillsDir(), "three-3d-creator", "SKILL.md"), "utf8");
    const snippets = Array.from(skill.matchAll(/\x60\x60\x60ts\n([\s\S]*?)\x60\x60\x60/g), (match) => match[1]!);
    expect(snippets).toHaveLength(3);
    const jsonBlocks = Array.from(skill.matchAll(/\x60\x60\x60json\n([\s\S]*?)\x60\x60\x60/g), (match) => JSON.parse(match[1]!));
    expect(jsonBlocks).toHaveLength(3);
    expect(() => GameConfigSchema.parse(jsonBlocks[0])).not.toThrow();
    expect(() => DesignConstraintsSchema.parse(jsonBlocks[1])).not.toThrow();
    expect(() => AssetsManifestSchema.parse(jsonBlocks[2])).not.toThrow();
    const ws = path.join(root, "skill-example");
    await engine.scaffold(ws, "blank", "Skill Example");
    await writeFile(path.join(ws, "src", "main.ts"), [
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
      `import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";\nvoid GLTFLoader;\n${origMain}`,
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
});
