import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { afterEach, describe, expect, it } from "vitest";
import {
  stagePayloadTree,
  stagePhaserPackage,
  stageRegularFile,
  stageThreePackage,
  stageThreeTypecheckPayload,
} from "../../scripts/stage-app.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "../..");
const repoRoot = path.resolve(desktopDir, "../..");

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function listFilesRecursive(root: string, relPrefix = ""): Promise<string[]> {
  const results: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...(await listFilesRecursive(path.join(root, entry.name), rel)));
    } else {
      results.push(rel);
    }
  }
  return results.sort();
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Desktop staging whitelist, symlink protection, and smoke extraction", () => {
  it("retains Phaser browser, module and subpath imports while excluding type, map and changelog files", async () => {
    const root = await makeTempDir("pm-stage-phaser-unit-");
    const fakePhaser = path.join(root, "src-phaser");
    const stagedPhaser = path.join(root, "staged-phaser");

    await mkdir(path.join(fakePhaser, "dist"), { recursive: true });
    await mkdir(path.join(fakePhaser, "types"), { recursive: true });
    await mkdir(path.join(fakePhaser, "plugins"), { recursive: true });
    await mkdir(path.join(fakePhaser, "changelog"), { recursive: true });
    await mkdir(path.join(fakePhaser, "src"), { recursive: true });

    await writeFile(
      path.join(fakePhaser, "package.json"),
      JSON.stringify({
        name: "phaser",
        version: "3.90.0",
        main: "./src/phaser.js",
        browser: "./dist/phaser.js",
        module: "./dist/phaser.esm.js",
        types: "./types/phaser.d.ts",
      }),
    );
    await writeFile(path.join(fakePhaser, "LICENSE.md"), "MIT");
    await writeFile(path.join(fakePhaser, "dist", "phaser.js"), "module.exports = {};");
    await writeFile(path.join(fakePhaser, "dist", "phaser.esm.js"), "export const VERSION = '3.90.0';");
    await writeFile(path.join(fakePhaser, "dist", "phaser-arcade-physics.js"), "arcade");
    await writeFile(path.join(fakePhaser, "dist", "phaser.min.js"), "min");
    await writeFile(path.join(fakePhaser, "types", "phaser.d.ts"), "dead-types");
    await writeFile(path.join(fakePhaser, "plugins", "spine.js"), "plugin");
    await writeFile(path.join(fakePhaser, "plugins", "spine.js.map"), "dead-map");
    await writeFile(path.join(fakePhaser, "changelog", "3.90.md"), "dead-changelog");
    await writeFile(path.join(fakePhaser, "src", "phaser.js"), "main");

    await stagePhaserPackage(fakePhaser, stagedPhaser);

    const stagedFiles = await listFilesRecursive(stagedPhaser);
    expect(stagedFiles).toEqual([
      "LICENSE.md",
      "dist/phaser-arcade-physics.js",
      "dist/phaser.esm.js",
      "dist/phaser.js",
      "dist/phaser.min.js",
      "package.json",
      "plugins/spine.js",
      "src/phaser.js",
    ]);
  });

  it("stages Three exports and their shared core without unexported builds", async () => {
    const root = await makeTempDir("pm-stage-three-unit-");
    const fakeThree = path.join(root, "src-three");
    const stagedThree = path.join(root, "staged-three");

    await mkdir(path.join(fakeThree, "build"), { recursive: true });
    await mkdir(path.join(fakeThree, "examples", "jsm", "loaders"), { recursive: true });
    await mkdir(path.join(fakeThree, "examples", "fonts"), { recursive: true });
    await mkdir(path.join(fakeThree, "src"), { recursive: true });

    await writeFile(
      path.join(fakeThree, "package.json"),
      JSON.stringify({
        name: "three",
        version: "0.174.0",
        type: "module",
        main: "./build/three.cjs",
        module: "./build/three.module.js",
        exports: {
          ".": {
            import: "./build/three.module.js",
            require: "./build/three.cjs",
          },
          "./examples/fonts/*": "./examples/fonts/*",
          "./examples/jsm/*": "./examples/jsm/*",
          "./addons": "./examples/jsm/Addons.js",
          "./addons/*": "./examples/jsm/*",
          "./src/*": "./src/*",
          "./webgpu": "./build/three.webgpu.js",
          "./tsl": "./build/three.tsl.js",
        },
      }),
    );
    await writeFile(path.join(fakeThree, "LICENSE"), "MIT");
    await writeFile(path.join(fakeThree, "build", "three.module.js"), "export * from './three.core.js';\n");
    await writeFile(path.join(fakeThree, "build", "three.core.js"), "export const REVISION = '174';\n");
    await writeFile(path.join(fakeThree, "build", "three.module.min.js"), "dead-min");
    await writeFile(path.join(fakeThree, "build", "three.cjs"), "cjs");
    await writeFile(path.join(fakeThree, "build", "three.webgpu.js"), "webgpu");
    await writeFile(path.join(fakeThree, "build", "three.tsl.js"), "tsl");
    await writeFile(path.join(fakeThree, "examples", "jsm", "Addons.js"), "export {};\n");
    await writeFile(path.join(fakeThree, "examples", "jsm", "loaders", "GLTFLoader.js"), "export class GLTFLoader {}\n");
    await writeFile(path.join(fakeThree, "examples", "fonts", "helvetiker.json"), "{}");
    await writeFile(path.join(fakeThree, "src", "Three.js"), "src");

    await stageThreePackage(fakeThree, stagedThree);

    const stagedFiles = await listFilesRecursive(stagedThree);
    expect(stagedFiles).toEqual([
      "LICENSE",
      "build/three.cjs",
      "build/three.core.js",
      "build/three.module.js",
      "build/three.tsl.js",
      "build/three.webgpu.js",
      "examples/fonts/helvetiker.json",
      "examples/jsm/Addons.js",
      "examples/jsm/loaders/GLTFLoader.js",
      "package.json",
      "src/Three.js",
    ]);
  });

  it("rejects symlinks in stagePayloadTree, stageRegularFile, stagePhaserPackage, and stageThreePackage", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir("pm-stage-symlink-");
    const outsideFile = path.join(root, "secret.txt");
    await writeFile(outsideFile, "top-secret");

    const treeSrc = path.join(root, "templates");
    await mkdir(treeSrc, { recursive: true });
    await symlink(outsideFile, path.join(treeSrc, "escape.txt"));
    await expect(stagePayloadTree(treeSrc, path.join(root, "out-tree"))).rejects.toThrow(/symlink/i);

    await expect(
      stageRegularFile(path.join(treeSrc, "escape.txt"), path.join(root, "out-file.txt")),
    ).rejects.toThrow(/symlink/i);

    const fakePhaser = path.join(root, "phaser-symlink");
    await mkdir(path.join(fakePhaser, "dist"), { recursive: true });
    await writeFile(
      path.join(fakePhaser, "package.json"),
      JSON.stringify({ name: "phaser", browser: "./dist/phaser.js" }),
    );
    await writeFile(path.join(fakePhaser, "LICENSE.md"), "MIT");
    await symlink(outsideFile, path.join(fakePhaser, "dist", "phaser.js"));
    await expect(stagePhaserPackage(fakePhaser, path.join(root, "out-phaser"))).rejects.toThrow(/symlink/i);

    const fakeThree = path.join(root, "three-symlink");
    await mkdir(path.join(fakeThree, "build"), { recursive: true });
    await mkdir(path.join(fakeThree, "examples", "jsm"), { recursive: true });
    await writeFile(
      path.join(fakeThree, "package.json"),
      JSON.stringify({ name: "three", exports: { ".": { import: "./build/three.module.js" }, "./addons/*": "./examples/jsm/*" } }),
    );
    await writeFile(path.join(fakeThree, "build", "three.module.js"), "export const A = 1;\n");
    await symlink(outsideFile, path.join(fakeThree, "examples", "jsm", "escape.js"));
    await expect(stageThreePackage(fakeThree, path.join(root, "out-three"))).rejects.toThrow(/symlink/i);
  });

  it("permits a package root link and rejects linked ancestors inside payloads", async () => {
    const root = await makeTempDir("pm-stage-junction-");
    const source = path.join(root, "source");
    const packageLink = path.join(root, "package-link");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await mkdir(path.join(source, "dist"), { recursive: true });
    await writeFile(path.join(source, "package.json"), '{"name":"phaser","browser":"./dist/phaser.js"}');
    await writeFile(path.join(source, "LICENSE.md"), "MIT");
    await writeFile(path.join(source, "dist", "phaser.js"), "phaser");
    await symlink(source, packageLink, linkType);
    await stagePhaserPackage(packageLink, path.join(root, "staged"));
    expect(await readFile(path.join(root, "staged", "dist", "phaser.js"), "utf8")).toBe("phaser");

    const payloadLink = path.join(source, "linked-parent");
    await symlink(source, payloadLink, linkType);
    await expect(stagePayloadTree(path.join(payloadLink, "dist"), path.join(root, "staged-tree"), source))
      .rejects.toThrow(/symlink/i);
    await expect(stageRegularFile(path.join(payloadLink, "dist", "phaser.js"), path.join(root, "staged-file"), source))
      .rejects.toThrow(/symlink/i);
  });

  it("builds real Phaser 2D and Three.js 3D projects cleanly against whitelist-staged engine-libs", async () => {
    const temp = await realpath(await makeTempDir("pm-stage-real-engines-"));
    const engineLibsDir = path.join(temp, "engine-libs");
    await mkdir(engineLibsDir, { recursive: true });

    const phaserPkgDir = path.join(repoRoot, "packages", "engines", "phaser-2d");
    await stagePhaserPackage(path.join(phaserPkgDir, "node_modules", "phaser"), path.join(engineLibsDir, "phaser"));

    const threePkgDir = path.join(repoRoot, "packages", "engines", "three-3d");
    await stageThreePackage(path.join(threePkgDir, "node_modules", "three"), path.join(engineLibsDir, "three"));

    // Stage @pressmake/game-sdk and @pressmake/three-runtime into the same synthetic engine-libs root
    const gameSdkDir = path.join(repoRoot, "packages", "game-sdk");
    await stageRegularFile(path.join(gameSdkDir, "package.json"), path.join(engineLibsDir, "@pressmake", "game-sdk", "package.json"), gameSdkDir);
    await stagePayloadTree(path.join(gameSdkDir, "dist"), path.join(engineLibsDir, "@pressmake", "game-sdk", "dist"), gameSdkDir);
    const threeRuntimeDir = path.join(repoRoot, "packages", "three-runtime");
    await stageRegularFile(path.join(threeRuntimeDir, "package.json"), path.join(engineLibsDir, "@pressmake", "three-runtime", "package.json"), threeRuntimeDir);
    await stagePayloadTree(path.join(threeRuntimeDir, "dist"), path.join(engineLibsDir, "@pressmake", "three-runtime", "dist"), threeRuntimeDir);
    await stageThreeTypecheckPayload(threePkgDir, path.join(temp, "typecheck", "node_modules"));
    for (const rel of [
      "typescript/lib/typescript.js",
      "@types/three/index.d.ts",
      "@types/webxr/package.json",
      "@webgpu/types/package.json",
      "@types/stats.js/package.json",
      "fflate/package.json",
      "meshoptimizer/package.json",
      "@tweenjs/tween.js/package.json",
    ]) {
      const stagedPath = path.join(temp, "typecheck", "node_modules", ...rel.split("/"));
      await expect(readFile(stagedPath, "utf8")).resolves.toBeTruthy();
    }

    const limits = { timeoutMs: 30_000 };

    // 1. Phaser 2D: fingerprint + validate + build (pixel-dash template)
    const phaserAdapter = new Phaser2DEngineAdapter({
      templatesDir: path.join(phaserPkgDir, "templates"),
      nodeModulesDir: engineLibsDir,
    });
    const phaserFingerprint = await phaserAdapter.getCompilationFingerprint();
    expect(phaserFingerprint).toMatch(/^[a-f0-9]{64}$/);
    const phaserWorkspace = path.join(temp, "phaser-pixel-dash");
    await phaserAdapter.scaffold(phaserWorkspace, "pixel-dash", "Staged Phaser Smoke");
    const phaserValidation = await phaserAdapter.validate(phaserWorkspace, limits);
    expect(phaserValidation.ok, JSON.stringify(phaserValidation.issues)).toBe(true);
    const phaserBuilt = await phaserAdapter.build(phaserWorkspace, path.join(temp, "phaser-out"), limits);
    const phaserBundle = await readFile(path.join(phaserBuilt.outDir, "assets", "main.js"), "utf8");
    expect(phaserBundle.length).toBeGreaterThan(50_000);
    const customPhaser = path.join(temp, "custom-phaser");
    await phaserAdapter.scaffold(customPhaser, "blank", "Custom Phaser Imports");
    await writeFile(path.join(customPhaser, "src", "main.ts"), [
      'import Phaser from "phaser/dist/phaser.min.js";',
      'import clamp from "phaser/src/math/Clamp";',
      "export const customGame = { game: Phaser.Game, clamp: clamp(5, 0, 3) };",
    ].join("\n"));
    const customPhaserValidation = await phaserAdapter.validate(customPhaser, limits);
    expect(customPhaserValidation.ok, JSON.stringify(customPhaserValidation.issues)).toBe(true);
    await phaserAdapter.build(customPhaser, path.join(temp, "custom-phaser-out"), limits);

    // 2. Three.js 3D: fingerprint + validate + build (reedlight-post template)
    const threeAdapter = new Three3DEngineAdapter({
      templatesDir: path.join(threePkgDir, "templates"),
      nodeModulesDir: engineLibsDir,
    });
    const threeFingerprint = await threeAdapter.getCompilationFingerprint();
    expect(threeFingerprint).toMatch(/^[a-f0-9]{64}$/);
    const threeWorkspace = path.join(temp, "three-reedlight-post");
    await threeAdapter.scaffold(threeWorkspace, "reedlight-post", "Staged Three Smoke");
    const threeValidation = await threeAdapter.validate(threeWorkspace, limits);
    expect(threeValidation.ok, JSON.stringify(threeValidation.issues)).toBe(true);
    const threeBuilt = await threeAdapter.build(threeWorkspace, path.join(temp, "three-out"), limits);
    const threeBundle = await readFile(path.join(threeBuilt.outDir, "assets", "main.js"), "utf8");
    expect(threeBundle.length).toBeGreaterThan(50_000);

    const customThree = path.join(temp, "custom three 中文");
    await threeAdapter.scaffold(customThree, "blank", "Custom Three Imports");
    await writeFile(path.join(customThree, "src", "main.ts"), [
      'declare const require: (id: "three") => typeof import("three");',
      'const threeCjs = require("three");',
      'import { WaterMesh } from "three/addons/objects/WaterMesh.js";',
      'import { Vector3 } from "three/src/math/Vector3.js";',
      'import font from "three/examples/fonts/helvetiker_regular.typeface.json";',
      'import { loadInlineDracoModule } from "@pressmake/three-runtime";',
      'export const customGame = { revision: threeCjs.REVISION, WaterMesh, Vector3, font };',
      'export async function decodeReady() { return typeof (await loadInlineDracoModule()).Mesh === "function"; }',
    ].join("\n"));
    const customThreeValidation = await threeAdapter.validate(customThree, limits);
    expect(customThreeValidation.ok, JSON.stringify(customThreeValidation.issues)).toBe(true);
    const artifact = await threeAdapter.build(customThree, path.join(temp, "custom-three-out"), limits);
    const bundle = await readFile(path.join(artifact.outDir, "assets", "main.js"));
    const modulePath = path.join(temp, "three-probe.mjs");
    await writeFile(modulePath, bundle);
    const probe = await import(/* @vite-ignore */ pathToFileURL(modulePath).href) as { decodeReady(): Promise<boolean> };
    expect(await probe.decodeReady()).toBe(true);

    // Confirm staged Three typecheck catches hallucinated APIs offline and excludes tsserver/tsc binaries
    const stagedTypecheckFiles = await listFilesRecursive(path.join(temp, "typecheck", "node_modules"));
    expect(stagedTypecheckFiles).toContain("typescript/lib/typescript.js");
    expect(stagedTypecheckFiles).not.toContain("typescript/lib/tsserver.js");
    expect(stagedTypecheckFiles).not.toContain("typescript/lib/tsc.js");

    const badThree = path.join(temp, "bad-three-typecheck");
    await threeAdapter.scaffold(badThree, "blank", "Bad Three API");
    await writeFile(path.join(badThree, "src", "main.ts"), [
      'import { createOriginalThreeGame } from "@pressmake/three-runtime";',
      'createOriginalThreeGame({ title: "Broken", onFixedStep(ctx) { ctx.setResult("win"); } });',
    ].join("\n"));
    const badVal = await threeAdapter.validate(badThree, limits);
    expect(badVal.ok).toBe(false);
    expect(badVal.issues.some((i) => i.code === "TYPECHECK_ERROR" && /TS2339/.test(i.message))).toBe(true);
    await expect(threeAdapter.build(badThree, path.join(temp, "bad-three-out"), limits)).rejects.toThrow(/TS2339/);
  }, 60_000);

  it("keeps apps/desktop/src/main/index.ts lean and loads packaged-smoke lazily", async () => {
    const indexSrc = await readFile(path.join(desktopDir, "src", "main", "index.ts"), "utf8");
    const lineCount = indexSrc.split("\n").length;
    expect(lineCount).toBeLessThan(850);
    expect(indexSrc).toContain('await import("./packaged-smoke.js")');
    expect(indexSrc).not.toMatch(/^import\b.*packaged-smoke/m);
    expect(indexSrc).not.toMatch(/^import\b.*m4-smoke/m);
    expect(indexSrc).not.toMatch(/^import\b.*shared-verification-smoke/m);
    expect(indexSrc).not.toMatch(/^import\b.*smoke-http-server/m);
  });
});
