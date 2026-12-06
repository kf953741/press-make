import { cp, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire, isBuiltin } from "node:module";
import { build } from "esbuild";
import { runDesktopReleaseCheck } from "../dist/main/release-check.js";
import { buildWindowsDriveHelper } from "../../../packages/core/scripts/build-win-drive-helper.mjs";
import { buildWindowsGodotSandbox } from "../../../packages/engines/godot-4/scripts/build-win-godot-sandbox.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopDir, "../..");
const stageDir = path.join(desktopDir, "build-stage");
const extraRuntimeDir = path.join(stageDir, "extra-runtime");
const workerStageDir = path.join(extraRuntimeDir, "worker");

const cliArgs = process.argv.slice(2);
const readArg = (flag) => {
  const idx = cliArgs.indexOf(flag);
  return idx >= 0 && cliArgs[idx + 1] ? cliArgs[idx + 1] : undefined;
};

const targetPlatform = readArg("--platform") || process.env.PRESSMAKE_TARGET_PLATFORM || process.platform;
const targetArch = readArg("--arch") || process.env.PRESSMAKE_TARGET_ARCH || process.arch;

function resolveTargetEsbuildSubpkg() {
  const map = {
    "darwin-arm64": "@esbuild/darwin-arm64",
    "darwin-x64": "@esbuild/darwin-x64",
    "win32-x64": "@esbuild/win32-x64",
    "win32-arm64": "@esbuild/win32-arm64",
    "linux-x64": "@esbuild/linux-x64",
    "linux-arm64": "@esbuild/linux-arm64",
  };
  const pkg = map[`${targetPlatform}-${targetArch}`];
  if (!pkg) {
    throw new Error(`Unsupported target platform/arch for esbuild staging: ${targetPlatform}-${targetArch}`);
  }
  return pkg;
}

await rm(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
await mkdir(path.join(stageDir, "dist"), { recursive: true });
await mkdir(workerStageDir, { recursive: true });

// 1. Bundle Main (ESM) & Preload (CJS) into ASAR app, and Studio UtilityProcess Worker (ESM)
//    into unpacked `extra-runtime/worker/` so esbuild's native binary NEVER lives inside `app.asar`!
const [mainBuild, preloadBuild, workerBuild, mcpBuild, acpRelayBuild] = await Promise.all([
  build({
    entryPoints: [path.join(desktopDir, "src", "main", "index.ts")],
    outfile: path.join(stageDir, "dist", "main.mjs"),
    bundle: true,
    metafile: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["electron", "bufferutil", "utf-8-validate"],
    banner: {
      js: 'import { createRequire as __pmCreateRequire } from "node:module"; const require = __pmCreateRequire(import.meta.url);',
    },
  }),
  build({
    entryPoints: [path.join(desktopDir, "src", "preload", "index.ts")],
    outfile: path.join(stageDir, "dist", "preload.cjs"),
    bundle: true,
    metafile: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
  }),
  build({
    entryPoints: [path.join(desktopDir, "src", "worker", "studio-worker.ts")],
    outfile: path.join(workerStageDir, "studio-worker.mjs"),
    bundle: true,
    metafile: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["esbuild"],
    banner: {
      js: 'import { createRequire as __pmCreateRequire } from "node:module"; const require = __pmCreateRequire(import.meta.url);',
    },
  }),
  build({
    entryPoints: [path.join(repoRoot, "cli", "src", "mcp-entry.ts")],
    outfile: path.join(workerStageDir, "pressmake-mcp.mjs"),
    bundle: true,
    metafile: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["esbuild"],
    banner: {
      js: 'import { createRequire as __pmCreateRequire } from "node:module"; const require = __pmCreateRequire(import.meta.url);',
    },
  }),
  build({
    entryPoints: [path.join(repoRoot, "packages", "agent", "src", "mcp", "stdio-relay.ts")],
    outfile: path.join(workerStageDir, "acp-stdio-relay.mjs"),
    bundle: true,
    metafile: true,
    platform: "node",
    format: "esm",
    target: "node22",
  }),
]);

// Check the dependency graph esbuild can resolve at bundle time. Installed-app smoke checks
// also inspect the shipped files and exercise the resolved runtime paths.
function assertAllowedMetafileBundle(
  bundleName,
  buildResult,
  allowedExternals,
  options = {},
) {
  const metafile = buildResult.metafile;
  if (!metafile) {
    throw new Error(`Missing esbuild metafile for ${bundleName}`);
  }
  const externalImports = new Set();
  for (const outMeta of Object.values(metafile.outputs)) {
    for (const imp of outMeta.imports) {
      if (!imp.external) continue;
      if (imp.path.startsWith("node:") || isBuiltin(imp.path)) continue;
      externalImports.add(imp.path);
    }
  }
  const unexpected = [...externalImports].filter((spec) => !allowedExternals.has(spec));
  if (unexpected.length > 0) {
    throw new Error(
      `Bundle ${bundleName} contains unexpected external imports: ${unexpected.join(", ")} (allowed: ${[...allowedExternals].join(", ")})`,
    );
  }
  const inputPaths = Object.keys(metafile.inputs);
  const forbiddenInputs = inputPaths.filter((inputPath) =>
    /(^|[\\/])playwright(-core)?([\\/]|$)/i.test(inputPath) ||
    (bundleName === "main.mjs" && /(^|[\\/])(?:esbuild|@esbuild)([\\/]|$)/i.test(inputPath)),
  );
  if (forbiddenInputs.length > 0) {
    throw new Error(
      `Bundle ${bundleName} pulled forbidden input(s): ${forbiddenInputs.join(", ")}`,
    );
  }
  for (const requiredSubstr of options.requiredInputSubstrings ?? []) {
    if (!inputPaths.some((inputPath) => inputPath.replace(/\\/g, "/").includes(requiredSubstr))) {
      throw new Error(
        `Bundle ${bundleName} is missing required input matching "${requiredSubstr}"`,
      );
    }
  }
}

assertAllowedMetafileBundle(
  "main.mjs",
  mainBuild,
  new Set(["electron", "bufferutil", "utf-8-validate"]),
  { requiredInputSubstrings: ["electron-shared-verification"] },
);
assertAllowedMetafileBundle("preload.cjs", preloadBuild, new Set(["electron"]));
assertAllowedMetafileBundle(
  "studio-worker.mjs",
  workerBuild,
  new Set(["esbuild"]),
  { requiredInputSubstrings: ["desktop-browser-transport"] },
);
assertAllowedMetafileBundle("pressmake-mcp.mjs", mcpBuild, new Set(["esbuild"]));
assertAllowedMetafileBundle("acp-stdio-relay.mjs", acpRelayBuild, new Set());

if (targetPlatform === "win32") {
  const helper = buildWindowsDriveHelper(targetArch);
  if (!helper) throw new Error("Windows drive helper staging requires a Windows build host");
  const godotSandbox = buildWindowsGodotSandbox(targetArch);
  if (!godotSandbox) throw new Error("Windows Godot sandbox helper staging requires a Windows build host");
  const binDir = path.join(extraRuntimeDir, "bin");
  await mkdir(binDir, { recursive: true });
  await cp(helper, path.join(binDir, path.basename(helper)), { dereference: true });
  await cp(godotSandbox, path.join(binDir, path.basename(godotSandbox)), { dereference: true });
}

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

// The isolated behavior compiler uses bundled QuickJS glue with an explicit WASM
// resource. Keep it adjacent to either bundled host entry instead of relying on
// repository node_modules at runtime.
const hostRequire = createRequire(path.join(repoRoot, "packages", "studio-host", "package.json"));
const behaviorWasm = hostRequire.resolve("quickjs-wasi/quickjs.wasm");
await Promise.all([
  cp(behaviorWasm, path.join(workerStageDir, "behavior-module-quickjs.wasm")),
  cp(behaviorWasm, path.join(stageDir, "dist", "behavior-module-quickjs.wasm")),
]);

// 2. Copy static Quiet Workbench renderer (`apps/workbench/dist`)
const workbenchDistDir = path.join(repoRoot, "apps", "workbench", "dist");
if (!existsSync(path.join(workbenchDistDir, "index.html")) || !existsSync(path.join(workbenchDistDir, "glb-webgl.js"))) {
  throw new Error(`Missing built Quiet Workbench renderer (index.html / glb-webgl.js) at ${workbenchDistDir}; run pnpm build first`);
}
await cp(workbenchDistDir, path.join(stageDir, "renderer"), {
  recursive: true,
  dereference: true,
});

// 3. Stage unpacked `pressmake-runtime` resources (Phaser 2D, Three.js 3D, Godot 4 templates/skills/libs — ZERO symlinks!)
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
const threePkgDir = path.join(repoRoot, "packages", "engines", "three-3d");
const threeRequire = createRequire(path.join(threePkgDir, "package.json"));
await cp(path.join(threePkgDir, "templates"), path.join(extraRuntimeDir, "three-templates"), {
  recursive: true,
  dereference: true,
});
if (existsSync(path.join(threePkgDir, "skills"))) {
  await cp(path.join(threePkgDir, "skills"), path.join(extraRuntimeDir, "three-skills"), {
    recursive: true,
    dereference: true,
  });
}
const godotPkgDir = path.join(repoRoot, "packages", "engines", "godot-4");
await cp(path.join(godotPkgDir, "templates"), path.join(extraRuntimeDir, "godot-templates"), {
  recursive: true,
  dereference: true,
});
if (existsSync(path.join(godotPkgDir, "skills"))) {
  await cp(path.join(godotPkgDir, "skills"), path.join(extraRuntimeDir, "godot-skills"), {
    recursive: true,
    dereference: true,
  });
}
const studioSkillsSrc = path.join(repoRoot, "packages", "agent", "skills");
if (existsSync(studioSkillsSrc)) {
  await cp(studioSkillsSrc, path.join(extraRuntimeDir, "studio-skills"), {
    recursive: true,
    dereference: true,
  });
}

const phaserRealDir = path.dirname(await realpath(engineRequire.resolve("phaser/package.json")));
let threeRealDir = path.dirname(await realpath(threeRequire.resolve("three")));
while (threeRealDir !== path.dirname(threeRealDir) && !existsSync(path.join(threeRealDir, "package.json"))) {
  threeRealDir = path.dirname(threeRealDir);
}
if (!existsSync(path.join(threeRealDir, "package.json"))) {
  throw new Error("Could not resolve three package directory for staging");
}
await mkdir(path.join(extraRuntimeDir, "engine-libs"), { recursive: true });
await cp(phaserRealDir, path.join(extraRuntimeDir, "engine-libs", "phaser"), {
  recursive: true,
  dereference: true,
});
await cp(threeRealDir, path.join(extraRuntimeDir, "engine-libs", "three"), {
  recursive: true,
  dereference: true,
});
const gameSdkDir = path.join(repoRoot, "packages", "game-sdk");
const gameSdkDistDir = path.join(gameSdkDir, "dist");
const gameSdkEntry = path.join(gameSdkDistDir, "index.js");
if (!existsSync(gameSdkEntry)) {
  throw new Error(
    `Missing built @pressmake/game-sdk dist/index.js at ${gameSdkEntry}; run pnpm --filter @pressmake/game-sdk build first`,
  );
}
const gameSdkStageDir = path.join(extraRuntimeDir, "engine-libs", "@pressmake", "game-sdk");
await mkdir(gameSdkStageDir, { recursive: true });
await cp(path.join(gameSdkDir, "package.json"), path.join(gameSdkStageDir, "package.json"), {
  dereference: true,
});
await cp(path.join(gameSdkDir, "AGENT_GUIDE.md"), path.join(gameSdkStageDir, "AGENT_GUIDE.md"), {
  dereference: true,
});
await cp(gameSdkDistDir, path.join(gameSdkStageDir, "dist"), {
  recursive: true,
  dereference: true,
});
const threeRuntimeDir = path.join(repoRoot, "packages", "three-runtime");
const threeRuntimeDistDir = path.join(threeRuntimeDir, "dist");
const threeRuntimeEntry = path.join(threeRuntimeDistDir, "index.js");
if (!existsSync(threeRuntimeEntry)) {
  throw new Error(
    `Missing built @pressmake/three-runtime dist/index.js at ${threeRuntimeEntry}; run pnpm --filter @pressmake/three-runtime build first`,
  );
}
const threeRuntimeStageDir = path.join(extraRuntimeDir, "engine-libs", "@pressmake", "three-runtime");
await mkdir(threeRuntimeStageDir, { recursive: true });
await cp(path.join(threeRuntimeDir, "package.json"), path.join(threeRuntimeStageDir, "package.json"), {
  dereference: true,
});
await cp(threeRuntimeDistDir, path.join(threeRuntimeStageDir, "dist"), {
  recursive: true,
  dereference: true,
});

const actorScriptsDir = path.join(extraRuntimeDir, "scripts");
await mkdir(actorScriptsDir, { recursive: true });
await cp(path.join(repoRoot, "packages/core/scripts/process_actor_glb.py"), path.join(actorScriptsDir, "process_actor_glb.py"));

async function assertRegularPayloadTree(root) {
  const entry = await lstat(root);
  if (entry.isSymbolicLink()) throw new Error(`Symlink forbidden in staged runtime payload: ${root}`);
  if (entry.isDirectory()) {
    for (const name of await readdir(root)) await assertRegularPayloadTree(path.join(root, name));
  } else if (!entry.isFile()) {
    throw new Error(`Expected a regular runtime payload file: ${root}`);
  }
}

async function stagePayloadTree(source, destination) {
  await assertRegularPayloadTree(source);
  await cp(source, destination, {
    recursive: true,
    dereference: false,
    filter: async (file) => {
      if ((await lstat(file)).isSymbolicLink()) {
        throw new Error(`Symlink forbidden in staged runtime payload: ${file}`);
      }
      return true;
    },
  });
  await assertRegularPayloadTree(destination);
}

const artKitSrcDir = path.join(repoRoot, "packages", "core", "assets", "art-kit");
const artKitManifestSrc = path.join(artKitSrcDir, "manifest.json");
if (!existsSync(artKitManifestSrc)) {
  throw new Error(
    `Missing offline art-kit manifest at ${artKitManifestSrc}; ensure packages/core/assets/art-kit is built`,
  );
}
await stagePayloadTree(artKitSrcDir, path.join(extraRuntimeDir, "art-kit"));

const kitbashSrcDir = path.join(repoRoot, "packages", "core", "scripts", "kitbash");
const kitbashScriptSrc = path.join(kitbashSrcDir, "build_kitbash.py");
if (!existsSync(kitbashScriptSrc)) {
  throw new Error(
    `Missing Blender kitbash script at ${kitbashScriptSrc}; ensure packages/core/scripts/kitbash is present`,
  );
}
await stagePayloadTree(kitbashSrcDir, path.join(extraRuntimeDir, "kitbash"));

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
await writeFile(
  path.join(stageDir, "stage-meta.json"),
  `${JSON.stringify({ platform: targetPlatform, arch: targetArch, esbuildSubPkg: subPkgName }, null, 2)}\n`,
  "utf8",
);
await cp(path.join(desktopDir, "electron-builder.yml"), path.join(stageDir, "electron-builder.yml"));
const buildAssetsDir = path.join(desktopDir, "build");
if (existsSync(buildAssetsDir)) {
  await cp(buildAssetsDir, path.join(stageDir, "build"), { recursive: true });
}
await mkdir(path.join(stageDir, "packaging"), { recursive: true });
await cp(
  path.join(desktopDir, "packaging", "entitlements.mac.plist"),
  path.join(stageDir, "packaging", "entitlements.mac.plist"),
);
await mkdir(path.join(stageDir, "scripts"), { recursive: true });
await cp(
  path.join(desktopDir, "scripts", "notarize-mac.mjs"),
  path.join(stageDir, "scripts", "notarize-mac.mjs"),
);

const releaseCheck = await runDesktopReleaseCheck({
  appVersion: stagedPkg.version,
  desktopDir,
  repoRoot,
  stageDir,
  platform: targetPlatform,
  verifySharedVerificationBundle: true,
});
if (!releaseCheck.ok) {
  throw new Error(`Desktop release check failed:\n${releaseCheck.errors.join("\n")}`);
}
for (const warning of releaseCheck.warnings) console.warn(warning);

console.log(
  `Staged self-contained Press Make Desktop app in ${stageDir} (target=${targetPlatform}/${targetArch}, esbuild=${subPkgName})`,
);
