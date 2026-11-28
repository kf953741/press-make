import { cp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopDir, "../..");
const stageDir = path.join(desktopDir, "build-stage");
const extraRuntimeDir = path.join(stageDir, "extra-runtime");
const workerStageDir = path.join(extraRuntimeDir, "worker");

function resolveTargetEsbuildSubpkg() {
  const platform = process.env.PRESSMAKE_TARGET_PLATFORM || process.platform;
  const arch = process.env.PRESSMAKE_TARGET_ARCH || process.arch;
  const map = {
    "darwin-arm64": "@esbuild/darwin-arm64",
    "darwin-x64": "@esbuild/darwin-x64",
    "win32-x64": "@esbuild/win32-x64",
    "win32-arm64": "@esbuild/win32-arm64",
    "linux-x64": "@esbuild/linux-x64",
    "linux-arm64": "@esbuild/linux-arm64",
  };
  const pkg = map[`${platform}-${arch}`];
  if (!pkg) {
    throw new Error(`Unsupported target platform/arch for esbuild staging: ${platform}-${arch}`);
  }
  return pkg;
}

await rm(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
await mkdir(path.join(stageDir, "dist"), { recursive: true });
await mkdir(workerStageDir, { recursive: true });

// 1. Bundle Main (ESM) & Preload (CJS) into ASAR app, and Studio UtilityProcess Worker (ESM)
//    into unpacked `extra-runtime/worker/` so esbuild's native binary NEVER lives inside `app.asar`!
await Promise.all([
  build({
    entryPoints: [path.join(desktopDir, "src", "main", "index.ts")],
    outfile: path.join(stageDir, "dist", "main.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["electron", "esbuild", "playwright-core"],
    banner: {
      js: 'import { createRequire as __pmCreateRequire } from "node:module"; const require = __pmCreateRequire(import.meta.url);',
    },
  }),
  build({
    entryPoints: [path.join(desktopDir, "src", "preload", "index.ts")],
    outfile: path.join(stageDir, "dist", "preload.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
  }),
  build({
    entryPoints: [path.join(desktopDir, "src", "worker", "studio-worker.ts")],
    outfile: path.join(workerStageDir, "studio-worker.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["esbuild", "playwright-core"],
    banner: {
      js: 'import { createRequire as __pmCreateRequire } from "node:module"; const require = __pmCreateRequire(import.meta.url);',
    },
  }),
]);

// Also include `esbuild` alongside Main for smoke-test bad-artifact build helper in unpacked runtime:
// Actually Main uses `Phaser2DEngineAdapter` ONLY inside smoke test — let's bundle `esbuild` cleanly for
// worker AND copy dereferenced `esbuild` + `@esbuild/<platform>-<arch>` into `extra-runtime/worker/node_modules`!
const phaserPkgDir = path.join(repoRoot, "packages", "engines", "phaser-2d");
const engineRequire = createRequire(path.join(phaserPkgDir, "package.json"));
const esbuildPkgJsonPath = await realpath(engineRequire.resolve("esbuild/package.json"));
const esbuildPkgDir = path.dirname(esbuildPkgJsonPath);
const esbuildRequire = createRequire(esbuildPkgJsonPath);
const subPkgName = resolveTargetEsbuildSubpkg();
const subPkgDir = path.dirname(await realpath(esbuildRequire.resolve(`${subPkgName}/package.json`)));

await mkdir(path.join(workerStageDir, "node_modules", "@esbuild"), { recursive: true });
await cp(esbuildPkgDir, path.join(workerStageDir, "node_modules", "esbuild"), {
  recursive: true,
  dereference: true,
});
await cp(subPkgDir, path.join(workerStageDir, "node_modules", subPkgName), {
  recursive: true,
  dereference: true,
});

// 2. Copy static Workbench renderer
await cp(path.join(desktopDir, "renderer"), path.join(stageDir, "renderer"), {
  recursive: true,
  dereference: true,
});

// 3. Stage unpacked `pressmake-runtime` resources (templates, skills, phaser — ZERO symlinks!)
await cp(path.join(phaserPkgDir, "templates"), path.join(extraRuntimeDir, "templates"), {
  recursive: true,
  dereference: true,
});
if (existsSync(path.join(phaserPkgDir, "skills"))) {
  await cp(path.join(phaserPkgDir, "skills"), path.join(extraRuntimeDir, "skills"), {
    recursive: true,
    dereference: true,
  });
}
const phaserRealDir = path.dirname(await realpath(engineRequire.resolve("phaser/package.json")));
await mkdir(path.join(extraRuntimeDir, "engine-libs"), { recursive: true });
await cp(phaserRealDir, path.join(extraRuntimeDir, "engine-libs", "phaser"), {
  recursive: true,
  dereference: true,
});

// 4. Write clean self-contained package.json + copy electron-builder.yml into `build-stage/`
//    so `electron-builder` runs with `cwd: build-stage` and NEVER pulls workspace dev deps / playwright-core!
const rootDesktopPkg = JSON.parse(await readFile(path.join(desktopDir, "package.json"), "utf8"));
const stagedPkg = {
  name: "press-make",
  productName: "Press Make",
  version: rootDesktopPkg.version,
  description: rootDesktopPkg.description,
  type: "module",
  main: "./dist/main.mjs",
  author: "Press Make",
  license: "MIT",
  dependencies: {},
  devDependencies: {
    electron: rootDesktopPkg.devDependencies.electron,
  },
};
await writeFile(
  path.join(stageDir, "package.json"),
  `${JSON.stringify(stagedPkg, null, 2)}\n`,
  "utf8",
);
await cp(path.join(desktopDir, "electron-builder.yml"), path.join(stageDir, "electron-builder.yml"));

console.log(`Staged self-contained Press Make Desktop app in ${stageDir} (esbuild=${subPkgName})`);
