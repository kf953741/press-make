import { cp, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire, isBuiltin } from "node:module";
import { build } from "esbuild";
import { buildWindowsDriveHelper } from "../../../packages/core/scripts/build-win-drive-helper.mjs";
import { buildWindowsGodotSandbox } from "../../../packages/engines/godot-4/scripts/build-win-godot-sandbox.mjs";
import { assertBuiltWorkbenchAssets } from "../../workbench/scripts/build.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopDir, "../..");
const stageDir = path.join(desktopDir, "build-stage");
const extraRuntimeDir = path.join(stageDir, "extra-runtime");
const workerStageDir = path.join(extraRuntimeDir, "worker");

const LICENSE_FILE_RE = /^LICENSE(?:\.[A-Za-z0-9_-]+)?$/i;
const FORBIDDEN_THREE_BUILD_RE = /(?:^|\/)(?:three\.cjs|three\.webgpu(?:\..*)?\.js|three\.tsl(?:\..*)?\.js)$/i;

export function isInsideDir(targetPath, rootDir) {
  const rel = path.relative(rootDir, targetPath);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export async function assertRegularPayloadTree(root) {
  const entry = await lstat(root);
  if (entry.isSymbolicLink()) throw new Error(`Symlink forbidden in staged runtime payload: ${root}`);
  if (entry.isDirectory()) {
    for (const name of await readdir(root)) await assertRegularPayloadTree(path.join(root, name));
  } else if (!entry.isFile()) {
    throw new Error(`Expected a regular runtime payload file: ${root}`);
  }
}

export async function stageRegularFile(source, destination, canonicalSourceRoot) {
  const st = await lstat(source);
  if (st.isSymbolicLink()) throw new Error(`Symlink forbidden in staged runtime payload: ${source}`);
  if (!st.isFile()) throw new Error(`Expected a regular runtime payload file: ${source}`);
  if (canonicalSourceRoot) {
    const [realSrc, realRoot] = await Promise.all([realpath(source), realpath(canonicalSourceRoot)]);
    if (!isInsideDir(realSrc, realRoot)) {
      throw new Error(`Staged runtime payload escapes source root: ${source}`);
    }
  }
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(source, destination, { dereference: false });
  const dstStat = await lstat(destination);
  if (dstStat.isSymbolicLink() || !dstStat.isFile()) {
    throw new Error(`Expected staged regular runtime payload file: ${destination}`);
  }
}

export async function stagePayloadTree(source, destination, canonicalSourceRoot) {
  await assertRegularPayloadTree(source);
  if (canonicalSourceRoot) {
    const [realSrc, realRoot] = await Promise.all([realpath(source), realpath(canonicalSourceRoot)]);
    if (!isInsideDir(realSrc, realRoot)) {
      throw new Error(`Staged runtime payload escapes source root: ${source}`);
    }
  }
  await mkdir(path.dirname(destination), { recursive: true });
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

function collectExportStringTargets(value, out) {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectExportStringTargets(item, out);
  } else if (value && typeof value === "object") {
    for (const nested of Object.values(value)) collectExportStringTargets(nested, out);
  }
}

function normalizePackageRelativePath(rawTarget) {
  const normalized = path.posix.normalize(rawTarget.replace(/\\/g, "/")).replace(/^\.\//, "");
  if (!normalized || normalized === "." || normalized.startsWith("..") || path.posix.isAbsolute(normalized)) {
    throw new Error(`Invalid package relative entry path: ${rawTarget}`);
  }
  return normalized;
}

export function resolvePhaserRuntimeEntries(pkgJson) {
  const rawTargets = [];
  for (const field of ["browser", "module", "main"]) {
    const value = pkgJson?.[field];
    if (typeof value === "string") rawTargets.push(value);
  }
  if (pkgJson?.exports) {
    collectExportStringTargets(pkgJson.exports, rawTargets);
  }
  const distEntries = new Set();
  for (const rawTarget of rawTargets) {
    if (rawTarget.includes("*")) continue;
    const rel = normalizePackageRelativePath(rawTarget);
    if (!rel.startsWith("dist/")) continue;
    distEntries.add(rel);
  }
  if (distEntries.size === 0) {
    throw new Error("Could not resolve any runtime dist/ entry from phaser/package.json");
  }
  return [...distEntries].sort();
}

export async function stagePhaserPackage(sourceDir, destinationDir) {
  const canonicalRoot = await realpath(sourceDir);
  const pkgPath = path.join(canonicalRoot, "package.json");
  await stageRegularFile(pkgPath, path.join(destinationDir, "package.json"), canonicalRoot);
  const pkgJson = JSON.parse(await readFile(pkgPath, "utf8"));
  const stagedFiles = ["package.json"];

  for (const entry of await readdir(canonicalRoot)) {
    if (!LICENSE_FILE_RE.test(entry)) continue;
    await stageRegularFile(
      path.join(canonicalRoot, entry),
      path.join(destinationDir, entry),
      canonicalRoot,
    );
    stagedFiles.push(entry);
  }

  const distEntries = resolvePhaserRuntimeEntries(pkgJson);
  for (const rel of distEntries) {
    await stageRegularFile(
      path.join(canonicalRoot, rel),
      path.join(destinationDir, rel),
      canonicalRoot,
    );
    stagedFiles.push(rel);
  }

  await assertRegularPayloadTree(destinationDir);
  return { stagedFiles: stagedFiles.sort() };
}

export async function resolveThreeBuildEntries(pkgJson, canonicalRoot) {
  const rootExport = pkgJson?.exports?.["."];
  const importTarget =
    typeof rootExport === "string"
      ? rootExport
      : typeof rootExport?.import === "string"
        ? rootExport.import
        : typeof pkgJson?.module === "string"
          ? pkgJson.module
          : null;
  if (!importTarget) {
    throw new Error("Could not resolve ESM entry point from three/package.json");
  }
  const normalizedImport = normalizePackageRelativePath(importTarget);
  if (!normalizedImport.startsWith("build/") || FORBIDDEN_THREE_BUILD_RE.test(normalizedImport)) {
    throw new Error(`Unexpected three ESM entry target: ${importTarget}`);
  }

  const buildEntries = new Set([normalizedImport]);
  const coreRel = "build/three.core.js";
  if (existsSync(path.join(canonicalRoot, coreRel))) {
    buildEntries.add(coreRel);
  }

  // Only include minified module if explicitly referenced in package.json exports.
  const allExportTargets = [];
  if (pkgJson?.exports) collectExportStringTargets(pkgJson.exports, allExportTargets);
  for (const rawTarget of allExportTargets) {
    if (rawTarget.includes("*")) continue;
    const rel = normalizePackageRelativePath(rawTarget);
    if (rel === "build/three.module.min.js") {
      buildEntries.add(rel);
    }
  }

  // Follow any relative static imports/re-exports inside the ESM entry (e.g. `./three.core.js`).
  const entrySource = await readFile(path.join(canonicalRoot, normalizedImport), "utf8");
  const entryDirPosix = path.posix.dirname(normalizedImport);
  for (const match of entrySource.matchAll(/(?:import|export)\b[^"']*?\bfrom\s*["'](\.[^"']+)["']/g)) {
    const depRel = normalizePackageRelativePath(path.posix.join(entryDirPosix, match[1]));
    if (!depRel.startsWith("build/") || FORBIDDEN_THREE_BUILD_RE.test(depRel)) {
      throw new Error(`Unexpected relative dependency from ${normalizedImport}: ${match[1]}`);
    }
    buildEntries.add(depRel);
  }

  return [...buildEntries].sort();
}

export async function stageThreePackage(sourceDir, destinationDir) {
  const canonicalRoot = await realpath(sourceDir);
  const pkgPath = path.join(canonicalRoot, "package.json");
  await stageRegularFile(pkgPath, path.join(destinationDir, "package.json"), canonicalRoot);
  const pkgJson = JSON.parse(await readFile(pkgPath, "utf8"));
  const stagedFiles = ["package.json"];

  for (const entry of await readdir(canonicalRoot)) {
    if (!LICENSE_FILE_RE.test(entry)) continue;
    await stageRegularFile(
      path.join(canonicalRoot, entry),
      path.join(destinationDir, entry),
      canonicalRoot,
    );
    stagedFiles.push(entry);
  }

  const buildEntries = await resolveThreeBuildEntries(pkgJson, canonicalRoot);
  for (const rel of buildEntries) {
    await stageRegularFile(
      path.join(canonicalRoot, rel),
      path.join(destinationDir, rel),
      canonicalRoot,
    );
    stagedFiles.push(rel);
  }

  const jsmSrc = path.join(canonicalRoot, "examples", "jsm");
  if (!existsSync(jsmSrc)) {
    throw new Error(`Missing Three.js examples/jsm directory at ${jsmSrc}`);
  }
  await stagePayloadTree(jsmSrc, path.join(destinationDir, "examples", "jsm"), canonicalRoot);

  await assertRegularPayloadTree(destinationDir);
  return { stagedBuildFiles: buildEntries, stagedFiles: stagedFiles.sort() };
}

async function runStageApp() {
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

function resolveTargetSharpPackages() {
  const map = {
    "darwin-arm64": { native: "@img/sharp-darwin-arm64", libvips: "@img/sharp-libvips-darwin-arm64" },
    "darwin-x64": { native: "@img/sharp-darwin-x64", libvips: "@img/sharp-libvips-darwin-x64" },
    "win32-x64": { native: "@img/sharp-win32-x64", libvips: null },
    "win32-arm64": { native: "@img/sharp-win32-arm64", libvips: null },
    "linux-x64": { native: "@img/sharp-linux-x64", libvips: "@img/sharp-libvips-linux-x64" },
    "linux-arm64": { native: "@img/sharp-linux-arm64", libvips: "@img/sharp-libvips-linux-arm64" },
  };
  const target = map[`${targetPlatform}-${targetArch}`];
  if (!target) throw new Error(`Unsupported Sharp target: ${targetPlatform}-${targetArch}`);
  return target;
}

async function resolvePackageRootFromEntry(req, spec) {
  let dir = path.dirname(await realpath(req.resolve(spec)));
  while (dir !== path.dirname(dir) && !existsSync(path.join(dir, "package.json"))) {
    dir = path.dirname(dir);
  }
  if (!existsSync(path.join(dir, "package.json"))) {
    throw new Error(`Could not locate package.json for resolved specifier "${spec}"`);
  }
  return dir;
}

await rm(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
await mkdir(path.join(stageDir, "dist"), { recursive: true });
await mkdir(workerStageDir, { recursive: true });

const stagedSharpPlugin = {
  name: "pressmake-staged-sharp",
  setup(build) {
    build.onResolve({ filter: /^sharp$/ }, () => ({
      path: "sharp",
      namespace: "pressmake-staged-sharp",
    }));
    build.onLoad({ filter: /.*/, namespace: "pressmake-staged-sharp" }, () => ({
      loader: "js",
      contents: `
        import { existsSync } from "node:fs";
        import { createRequire } from "node:module";
        import path from "node:path";
        import { fileURLToPath } from "node:url";
        const _req = createRequire(import.meta.url);
        let _cached;
        function _load() {
          if (_cached !== undefined) return _cached;
          const candidates = [];
          const resPath = process.resourcesPath;
          if (resPath) {
            candidates.push(path.join(resPath, "pressmake-runtime", "sharp", "node_modules", "sharp"));
          }
          try {
            const here = path.dirname(fileURLToPath(import.meta.url));
            candidates.push(path.resolve(here, "../sharp/node_modules/sharp"));
            candidates.push(path.resolve(here, "../extra-runtime/sharp/node_modules/sharp"));
            candidates.push(path.resolve(here, "../../extra-runtime/sharp/node_modules/sharp"));
          } catch {}
          candidates.push("sharp");
          for (const c of candidates) {
            if (c !== "sharp" && !existsSync(c)) continue;
            try {
              const mod = _req(c);
              const fn = typeof mod === "function" ? mod : mod?.default;
              if (typeof fn === "function") {
                _cached = fn;
                return fn;
              }
            } catch {}
          }
          _cached = null;
          return null;
        }
        const sharpProxy = new Proxy(
          function sharpLazy(...args) {
            const fn = _load();
            if (!fn) throw new Error("sharp native module is unavailable");
            return fn(...args);
          },
          {
            get(_target, prop) {
              const fn = _load();
              return fn ? Reflect.get(fn, prop) : undefined;
            },
          },
        );
        export default sharpProxy;
      `,
    }));
  },
};

const externalizePackagedSmokePlugin = {
  name: "pressmake-externalize-packaged-smoke",
  setup(build) {
    build.onResolve({ filter: /^\.\/packaged-smoke\.js$/ }, () => ({
      path: "./packaged-smoke.mjs",
      external: true,
    }));
  },
};

// 1. Bundle Main (ESM), lazy Packaged Smoke harness (ESM), & Preload (CJS) into ASAR app, and
//    Studio UtilityProcess Worker (ESM) into unpacked `extra-runtime/worker/` so esbuild's native
//    binary NEVER lives inside `app.asar`!
const [mainBuild, packagedSmokeBuild, preloadBuild, workerBuild, rigWorkerBuild, mcpBuild, acpRelayBuild] = await Promise.all([
  build({
    entryPoints: [path.join(desktopDir, "src", "main", "index.ts")],
    outfile: path.join(stageDir, "dist", "main.mjs"),
    bundle: true,
    metafile: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["electron", "bufferutil", "utf-8-validate"],
    plugins: [stagedSharpPlugin, externalizePackagedSmokePlugin],
    banner: {
      js: 'import { createRequire as __pmCreateRequire } from "node:module"; const require = __pmCreateRequire(import.meta.url);',
    },
  }),
  build({
    entryPoints: [path.join(desktopDir, "src", "main", "packaged-smoke.ts")],
    outfile: path.join(stageDir, "dist", "packaged-smoke.mjs"),
    bundle: true,
    metafile: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["electron", "bufferutil", "utf-8-validate"],
    plugins: [stagedSharpPlugin],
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
    plugins: [stagedSharpPlugin],
    banner: {
      js: 'import { createRequire as __pmCreateRequire } from "node:module"; const require = __pmCreateRequire(import.meta.url);',
    },
  }),
  build({
    entryPoints: [path.join(repoRoot, "packages", "core", "src", "humanoid-rig", "rig-worker.ts")],
    outfile: path.join(workerStageDir, "rig-worker.mjs"),
    bundle: true,
    metafile: true,
    platform: "node",
    format: "esm",
    target: "node22",
    plugins: [stagedSharpPlugin],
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
    plugins: [stagedSharpPlugin],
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
    ((bundleName === "main.mjs" || bundleName === "packaged-smoke.mjs") &&
      /(^|[\\/])(?:esbuild|@esbuild)([\\/]|$)/i.test(inputPath)) ||
    (options.forbiddenInputSubstrings ?? []).some((forbiddenSubstr) =>
      inputPath.replace(/\\/g, "/").includes(forbiddenSubstr),
    ),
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
  new Set(["electron", "bufferutil", "utf-8-validate", "./packaged-smoke.mjs"]),
  {
    requiredInputSubstrings: ["electron-shared-verification", "glb-wasm-optimizer"],
    forbiddenInputSubstrings: [
      "packaged-smoke.ts",
      "m4-smoke.ts",
      "shared-verification-smoke.ts",
      "smoke-http-server.ts",
    ],
  },
);
assertAllowedMetafileBundle(
  "packaged-smoke.mjs",
  packagedSmokeBuild,
  new Set(["electron", "bufferutil", "utf-8-validate"]),
  {
    requiredInputSubstrings: [
      "packaged-smoke.ts",
      "m4-smoke.ts",
      "shared-verification-smoke.ts",
    ],
  },
);
assertAllowedMetafileBundle("preload.cjs", preloadBuild, new Set(["electron"]));
assertAllowedMetafileBundle(
  "studio-worker.mjs",
  workerBuild,
  new Set(["esbuild"]),
  { requiredInputSubstrings: ["desktop-browser-transport", "glb-wasm-optimizer"] },
);
assertAllowedMetafileBundle(
  "rig-worker.mjs",
  rigWorkerBuild,
  new Set(),
  { requiredInputSubstrings: ["humanoid-rig/engine"] },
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

// The isolated behavior compiler runs strictly inside Studio Worker and pressmake-mcp
// (`extra-runtime/worker/`), never in Main or Renderer. Stage one regular copy adjacent to them.
const hostRequire = createRequire(path.join(repoRoot, "packages", "studio-host", "package.json"));
const behaviorWasm = await realpath(hostRequire.resolve("quickjs-wasi/quickjs.wasm"));
await stageRegularFile(behaviorWasm, path.join(workerStageDir, "behavior-module-quickjs.wasm"));

// Ship Draco glue and WASM together. Its CommonJS factory uses __dirname while
// initializing and must run in Node's module loader outside the ESM bundles.
const coreRequire = createRequire(path.join(repoRoot, "packages", "core", "package.json"));
const dracoSourceDir = await resolvePackageRootFromEntry(coreRequire, "draco3dgltf");
const dracoStageDir = path.join(extraRuntimeDir, "draco", "node_modules", "draco3dgltf");
await mkdir(dracoStageDir, { recursive: true });
await Promise.all([
  "package.json", "README.md", "draco3dgltf.js",
  "draco_decoder_gltf_nodejs.js", "draco_decoder_gltf.wasm",
  "draco_encoder_gltf_nodejs.js", "draco_encoder.wasm",
].map((file) => cp(path.join(dracoSourceDir, file), path.join(dracoStageDir, file), { dereference: true })));
const stagedDraco = createRequire(path.join(dracoStageDir, "package.json"))(dracoStageDir);
const [dracoDecoder, dracoEncoder] = await Promise.all([
  stagedDraco.createDecoderModule(),
  stagedDraco.createEncoderModule(),
]);
if (typeof dracoDecoder.Decoder !== "function" || typeof dracoEncoder.Encoder !== "function") {
  throw new Error("Staged Draco encoder or decoder could not initialize");
}

// Keep native Sharp and all of its dependencies in extraResources. Windows loads
// the .node and its adjacent DLLs directly from disk, just as macOS/Linux load libvips.
const sharpTarget = resolveTargetSharpPackages();
const sharpStageNodeModules = path.join(extraRuntimeDir, "sharp", "node_modules");
const sharpPkgDir = await resolvePackageRootFromEntry(coreRequire, "sharp");
const sharpRequire = createRequire(path.join(sharpPkgDir, "package.json"));
const skipNestedNodeModules = (src) => path.basename(src) !== "node_modules";
const copySharpPackage = async (source, name) => cp(source, path.join(sharpStageNodeModules, name), {
  recursive: true,
  dereference: true,
  filter: skipNestedNodeModules,
});

await mkdir(path.join(sharpStageNodeModules, "@img"), { recursive: true });
await copySharpPackage(sharpPkgDir, "sharp");
for (const dep of ["detect-libc", "semver", "@img/colour"]) {
  await copySharpPackage(await resolvePackageRootFromEntry(sharpRequire, dep), dep);
}
const nativeSpecifier = `${sharpTarget.native}/sharp.node`;
const nativeDir = await resolvePackageRootFromEntry(sharpRequire, nativeSpecifier);
await copySharpPackage(nativeDir, sharpTarget.native);
if (sharpTarget.libvips) {
  const nativeRequire = createRequire(path.join(nativeDir, "package.json"));
  const libvipsDir = await resolvePackageRootFromEntry(nativeRequire, `${sharpTarget.libvips}/package`);
  await copySharpPackage(libvipsDir, sharpTarget.libvips);
}
const stagedSharpDir = path.join(sharpStageNodeModules, "sharp");
const stagedSharpRequire = createRequire(path.join(stagedSharpDir, "package.json"));
for (const spec of [nativeSpecifier, "detect-libc", "semver", "@img/colour"]) {
  const resolved = await realpath(stagedSharpRequire.resolve(spec));
  const relative = path.relative(await realpath(sharpStageNodeModules), resolved);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw new Error(`Sharp dependency did not resolve from staged resources: ${spec}`);
  }
}
const nativeFiles = await readdir(path.join(sharpStageNodeModules, sharpTarget.native, "lib"));
if (!nativeFiles.some((file) => file.endsWith(".node")) ||
    (targetPlatform === "win32" && !nativeFiles.some((file) => file.toLowerCase().endsWith(".dll")))) {
  throw new Error(`Missing native Sharp payload for ${targetPlatform}-${targetArch}`);
}
if (targetPlatform === process.platform && targetArch === process.arch) {
  const sharp = stagedSharpRequire(stagedSharpDir);
  // Force the target binary and libvips to load, and run a real conversion.
  await sharp({ create: { width: 2, height: 2, channels: 3, background: "#808080" } }).webp().toBuffer();
}

// 2. Copy static Quiet Workbench renderer (`apps/workbench/dist`)
const workbenchDistDir = path.join(repoRoot, "apps", "workbench", "dist");
const rendererDir = path.join(stageDir, "renderer");
await assertBuiltWorkbenchAssets(workbenchDistDir);
await cp(workbenchDistDir, rendererDir, {
  recursive: true,
  dereference: true,
});
await assertBuiltWorkbenchAssets(rendererDir);

// 3. Stage unpacked `pressmake-runtime` resources (Phaser 2D, Three.js 3D, Godot 4 templates/skills/libs — ZERO symlinks!)
await stagePayloadTree(path.join(phaserPkgDir, "templates"), path.join(extraRuntimeDir, "templates"));
if (existsSync(path.join(phaserPkgDir, "skills"))) {
  await stagePayloadTree(path.join(phaserPkgDir, "skills"), path.join(extraRuntimeDir, "skills"));
}
const threePkgDir = path.join(repoRoot, "packages", "engines", "three-3d");
const threeRequire = createRequire(path.join(threePkgDir, "package.json"));
await stagePayloadTree(path.join(threePkgDir, "templates"), path.join(extraRuntimeDir, "three-templates"));
if (existsSync(path.join(threePkgDir, "skills"))) {
  await stagePayloadTree(path.join(threePkgDir, "skills"), path.join(extraRuntimeDir, "three-skills"));
}
const godotPkgDir = path.join(repoRoot, "packages", "engines", "godot-4");
await stagePayloadTree(path.join(godotPkgDir, "templates"), path.join(extraRuntimeDir, "godot-templates"));
if (existsSync(path.join(godotPkgDir, "skills"))) {
  await stagePayloadTree(path.join(godotPkgDir, "skills"), path.join(extraRuntimeDir, "godot-skills"));
}
const studioSkillsSrc = path.join(repoRoot, "packages", "agent", "skills");
if (existsSync(studioSkillsSrc)) {
  await stagePayloadTree(studioSkillsSrc, path.join(extraRuntimeDir, "studio-skills"));
}

const phaserRealDir = path.dirname(await realpath(engineRequire.resolve("phaser/package.json")));
let threeRealDir = path.dirname(await realpath(threeRequire.resolve("three")));
while (threeRealDir !== path.dirname(threeRealDir) && !existsSync(path.join(threeRealDir, "package.json"))) {
  threeRealDir = path.dirname(threeRealDir);
}
if (!existsSync(path.join(threeRealDir, "package.json"))) {
  throw new Error("Could not resolve three package directory for staging");
}
const engineLibsStageDir = path.join(extraRuntimeDir, "engine-libs");
await mkdir(engineLibsStageDir, { recursive: true });
await stagePhaserPackage(phaserRealDir, path.join(engineLibsStageDir, "phaser"));
await stageThreePackage(threeRealDir, path.join(engineLibsStageDir, "three"));
const gameSdkDir = path.join(repoRoot, "packages", "game-sdk");
const gameSdkDistDir = path.join(gameSdkDir, "dist");
const gameSdkEntry = path.join(gameSdkDistDir, "index.js");
if (!existsSync(gameSdkEntry)) {
  throw new Error(
    `Missing built @pressmake/game-sdk dist/index.js at ${gameSdkEntry}; run pnpm --filter @pressmake/game-sdk build first`,
  );
}
const gameSdkStageDir = path.join(engineLibsStageDir, "@pressmake", "game-sdk");
await mkdir(gameSdkStageDir, { recursive: true });
await stageRegularFile(path.join(gameSdkDir, "package.json"), path.join(gameSdkStageDir, "package.json"), gameSdkDir);
await stageRegularFile(path.join(gameSdkDir, "AGENT_GUIDE.md"), path.join(gameSdkStageDir, "AGENT_GUIDE.md"), gameSdkDir);
await stagePayloadTree(gameSdkDistDir, path.join(gameSdkStageDir, "dist"), gameSdkDir);
const threeRuntimeDir = path.join(repoRoot, "packages", "three-runtime");
const threeRuntimeDistDir = path.join(threeRuntimeDir, "dist");
const threeRuntimeEntry = path.join(threeRuntimeDistDir, "index.js");
if (!existsSync(threeRuntimeEntry)) {
  throw new Error(
    `Missing built @pressmake/three-runtime dist/index.js at ${threeRuntimeEntry}; run pnpm --filter @pressmake/three-runtime build first`,
  );
}
const threeRuntimeStageDir = path.join(engineLibsStageDir, "@pressmake", "three-runtime");
await mkdir(threeRuntimeStageDir, { recursive: true });
await stageRegularFile(
  path.join(threeRuntimeDir, "package.json"),
  path.join(threeRuntimeStageDir, "package.json"),
  threeRuntimeDir,
);
await stagePayloadTree(threeRuntimeDistDir, path.join(threeRuntimeStageDir, "dist"), threeRuntimeDir);
await assertRegularPayloadTree(engineLibsStageDir);

const actorScriptsDir = path.join(extraRuntimeDir, "scripts");
await mkdir(actorScriptsDir, { recursive: true });
await stageRegularFile(
  path.join(repoRoot, "packages/core/scripts/process_actor_glb.py"),
  path.join(actorScriptsDir, "process_actor_glb.py"),
);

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
  `${JSON.stringify({ platform: targetPlatform, arch: targetArch, esbuildSubPkg: subPkgName, sharpNativePkg: sharpTarget.native, dracoWasmStaged: true }, null, 2)}\n`,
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

const { runDesktopReleaseCheck } = await import("../dist/main/release-check.js");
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
const engineLibsCheck = releaseCheck.checks.find((c) => c.id === "staged_budget:engine-libs");
if (engineLibsCheck) console.log(engineLibsCheck.message);

console.log(
  `Staged self-contained Press Make Desktop app in ${stageDir} (target=${targetPlatform}/${targetArch}, esbuild=${subPkgName})`,
);
}

async function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return (await realpath(process.argv[1])) === (await realpath(fileURLToPath(import.meta.url)));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (await isMainModule()) {
  await runStageApp();
}
