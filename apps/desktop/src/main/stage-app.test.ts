import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { afterEach, describe, expect, it } from "vitest";
import {
  stagePayloadTree,
  stagePhaserPackage,
  stageRegularFile,
  stageThreePackage,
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
  it("stages only whitelisted runtime files for phaser and excludes dead weight", async () => {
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
    await writeFile(path.join(fakePhaser, "dist", "phaser-ie9.js"), "dead-ie9");
    await writeFile(path.join(fakePhaser, "dist", "phaser-arcade-physics.js"), "dead-arcade");
    await writeFile(path.join(fakePhaser, "dist", "phaser.min.js"), "dead-min");
    await writeFile(path.join(fakePhaser, "types", "phaser.d.ts"), "dead-types");
    await writeFile(path.join(fakePhaser, "plugins", "spine.js"), "dead-plugin");
    await writeFile(path.join(fakePhaser, "changelog", "3.90.md"), "dead-changelog");
    await writeFile(path.join(fakePhaser, "src", "phaser.js"), "dead-src");

    await stagePhaserPackage(fakePhaser, stagedPhaser);

    const stagedFiles = await listFilesRecursive(stagedPhaser);
    expect(stagedFiles).toEqual([
      "LICENSE.md",
      "dist/phaser.esm.js",
      "dist/phaser.js",
      "package.json",
    ]);
  });

  it("stages only whitelisted runtime files for three and excludes src/fonts/cjs/webgpu/tsl", async () => {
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
    await writeFile(path.join(fakeThree, "build", "three.cjs"), "dead-cjs");
    await writeFile(path.join(fakeThree, "build", "three.webgpu.js"), "dead-webgpu");
    await writeFile(path.join(fakeThree, "build", "three.tsl.js"), "dead-tsl");
    await writeFile(path.join(fakeThree, "examples", "jsm", "loaders", "GLTFLoader.js"), "export class GLTFLoader {}\n");
    await writeFile(path.join(fakeThree, "examples", "fonts", "helvetiker.json"), "{}");
    await writeFile(path.join(fakeThree, "src", "Three.js"), "dead-src");

    await stageThreePackage(fakeThree, stagedThree);

    const stagedFiles = await listFilesRecursive(stagedThree);
    expect(stagedFiles).toEqual([
      "LICENSE",
      "build/three.core.js",
      "build/three.module.js",
      "examples/jsm/loaders/GLTFLoader.js",
      "package.json",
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
    await symlink(outsideFile, path.join(fakePhaser, "dist", "phaser.js"));
    await expect(stagePhaserPackage(fakePhaser, path.join(root, "out-phaser"))).rejects.toThrow(/symlink/i);

    const fakeThree = path.join(root, "three-symlink");
    await mkdir(path.join(fakeThree, "build"), { recursive: true });
    await mkdir(path.join(fakeThree, "examples", "jsm"), { recursive: true });
    await writeFile(
      path.join(fakeThree, "package.json"),
      JSON.stringify({ name: "three", exports: { ".": { import: "./build/three.module.js" } } }),
    );
    await writeFile(path.join(fakeThree, "build", "three.module.js"), "export const A = 1;\n");
    await symlink(outsideFile, path.join(fakeThree, "examples", "jsm", "escape.js"));
    await expect(stageThreePackage(fakeThree, path.join(root, "out-three"))).rejects.toThrow(/symlink/i);
  });

  it("builds real Phaser 2D and Three.js 3D projects cleanly against whitelist-staged engine-libs", async () => {
    const temp = await realpath(await makeTempDir("pm-stage-real-engines-"));
    const engineLibsDir = path.join(temp, "engine-libs");
    await mkdir(engineLibsDir, { recursive: true });

    const phaserPkgDir = path.join(repoRoot, "packages", "engines", "phaser-2d");
    const phaserReq = createRequire(path.join(phaserPkgDir, "package.json"));
    const phaserRealDir = path.dirname(await realpath(phaserReq.resolve("phaser/package.json")));
    await stagePhaserPackage(phaserRealDir, path.join(engineLibsDir, "phaser"));

    const threePkgDir = path.join(repoRoot, "packages", "engines", "three-3d");
    const threeReq = createRequire(path.join(threePkgDir, "package.json"));
    let threeRealDir = path.dirname(await realpath(threeReq.resolve("three")));
    while (threeRealDir !== path.dirname(threeRealDir) && !existsSync(path.join(threeRealDir, "package.json"))) {
      threeRealDir = path.dirname(threeRealDir);
    }
    await stageThreePackage(threeRealDir, path.join(engineLibsDir, "three"));

    // Stage @pressmake/game-sdk and @pressmake/three-runtime into the same synthetic engine-libs root
    const gameSdkDir = path.join(repoRoot, "packages", "game-sdk");
    await stageRegularFile(path.join(gameSdkDir, "package.json"), path.join(engineLibsDir, "@pressmake", "game-sdk", "package.json"), gameSdkDir);
    await stagePayloadTree(path.join(gameSdkDir, "dist"), path.join(engineLibsDir, "@pressmake", "game-sdk", "dist"), gameSdkDir);
    const threeRuntimeDir = path.join(repoRoot, "packages", "three-runtime");
    await stageRegularFile(path.join(threeRuntimeDir, "package.json"), path.join(engineLibsDir, "@pressmake", "three-runtime", "package.json"), threeRuntimeDir);
    await stagePayloadTree(path.join(threeRuntimeDir, "dist"), path.join(engineLibsDir, "@pressmake", "three-runtime", "dist"), threeRuntimeDir);

    const limits = { timeoutMs: 30_000 };

    // 1. Phaser 2D: fingerprint + validate + build (sunlit-cove template)
    const phaserAdapter = new Phaser2DEngineAdapter({
      templatesDir: path.join(phaserPkgDir, "templates"),
      nodeModulesDir: engineLibsDir,
    });
    const phaserFingerprint = await phaserAdapter.getCompilationFingerprint();
    expect(phaserFingerprint).toMatch(/^[a-f0-9]{64}$/);
    const phaserWorkspace = path.join(temp, "phaser-sunlit-cove");
    await phaserAdapter.scaffold(phaserWorkspace, "sunlit-cove", "Staged Phaser Smoke");
    const phaserValidation = await phaserAdapter.validate(phaserWorkspace, limits);
    expect(phaserValidation.ok, JSON.stringify(phaserValidation.issues)).toBe(true);
    const phaserBuilt = await phaserAdapter.build(phaserWorkspace, path.join(temp, "phaser-out"), limits);
    const phaserBundle = await readFile(path.join(phaserBuilt.outDir, "assets", "main.js"), "utf8");
    expect(phaserBundle.length).toBeGreaterThan(50_000);

    // 2. Three.js 3D: fingerprint + validate + build (skyward-drift template + addons/Draco import)
    const threeAdapter = new Three3DEngineAdapter({
      templatesDir: path.join(threePkgDir, "templates"),
      nodeModulesDir: engineLibsDir,
    });
    const threeFingerprint = await threeAdapter.getCompilationFingerprint();
    expect(threeFingerprint).toMatch(/^[a-f0-9]{64}$/);
    const threeWorkspace = path.join(temp, "three-skyward-drift");
    await threeAdapter.scaffold(threeWorkspace, "skyward-drift", "Staged Three Smoke");
    const origMain = await readFile(path.join(threeWorkspace, "src", "main.ts"), "utf8");
    await writeFile(
      path.join(threeWorkspace, "src", "main.ts"),
      [
        'import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";',
        'import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";',
        'import { createConfiguredGltfLoader } from "@pressmake/three-runtime/actor-loader";',
        "void GLTFLoader; void EffectComposer; void createConfiguredGltfLoader;",
        origMain,
      ].join("\n"),
      "utf8",
    );
    const threeValidation = await threeAdapter.validate(threeWorkspace, limits);
    expect(threeValidation.ok, JSON.stringify(threeValidation.issues)).toBe(true);
    const threeBuilt = await threeAdapter.build(threeWorkspace, path.join(temp, "three-out"), limits);
    const threeBundle = await readFile(path.join(threeBuilt.outDir, "assets", "main.js"), "utf8");
    expect(threeBundle.length).toBeGreaterThan(50_000);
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
