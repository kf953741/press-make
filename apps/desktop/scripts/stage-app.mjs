import { cp, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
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
const signedMacStage = process.argv.includes("--signed-mac");
const stageDir = path.join(desktopDir, signedMacStage ? "build-stage-signed" : "build-stage");
const extraRuntimeDir = path.join(stageDir, "extra-runtime");
const workerStageDir = path.join(extraRuntimeDir, "worker");

async function statRegularPayloadEntry(file) {
  const entry = await lstat(file);
  if (entry.isSymbolicLink()) throw new Error(`Symlink forbidden in staged runtime payload: ${file}`);
  if (!entry.isDirectory() && !entry.isFile()) {
    throw new Error(`Expected a regular runtime payload file or directory: ${file}`);
  }
  return entry;
}

async function assertRegularPayloadTree(root) {
  if ((await statRegularPayloadEntry(root)).isDirectory()) {
    for (const name of await readdir(root)) await assertRegularPayloadTree(path.join(root, name));
  }
}

async function statPayloadSource(source, sourceRoot) {
  const relative = path.relative(sourceRoot, source);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Staged runtime payload escapes source root: ${source}`);
  }
  // lstat on the leaf alone follows symlinks (including Windows junctions) in its parents.
  let current = sourceRoot;
  let entry = await statRegularPayloadEntry(current);
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    entry = await statRegularPayloadEntry(current);
  }
  return entry;
}

export async function stageRegularFile(source, destination, sourceRoot = path.dirname(source)) {
  if (!(await statPayloadSource(source, sourceRoot)).isFile()) {
    throw new Error(`Expected a regular runtime payload file: ${source}`);
  }
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(source, destination, { dereference: false });
  if (!(await statRegularPayloadEntry(destination)).isFile()) {
    throw new Error(`Expected staged regular runtime payload file: ${destination}`);
  }
}

export async function stagePayloadTree(source, destination, sourceRoot = path.dirname(source), include = () => true) {
  if (!(await statPayloadSource(source, sourceRoot)).isDirectory()) {
    throw new Error(`Expected a runtime payload directory: ${source}`);
  }
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(source, destination, {
    recursive: true,
    dereference: false,
    filter: async (file) => {
      const entry = await statRegularPayloadEntry(file);
      return entry.isDirectory() || include(file);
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

export async function stagePhaserPackage(sourceDir, destinationDir, { publicDistribution = false } = {}) {
  // Resolve the pnpm package link once. Paths inside the package must be regular.
  const canonicalRoot = await realpath(sourceDir);
  for (const file of ["package.json", "LICENSE.md"]) {
    await stageRegularFile(path.join(canonicalRoot, file), path.join(destinationDir, file), canonicalRoot);
  }
  // Phaser has no exports map. The browser and module fields serve bare `phaser`
  // imports. Existing projects can also import alternate builds, source modules and plugins.
  const entries = new Set(await readdir(canonicalRoot));
  for (const dir of ["dist", "src", "plugins", "config", "scripts"]) {
    if (!entries.has(dir)) continue;
    await stagePayloadTree(
      path.join(canonicalRoot, dir),
      path.join(destinationDir, dir),
      canonicalRoot,
      (file) => {
        const relative = path.relative(canonicalRoot, file).split(path.sep);
        const restrictedPlugin = relative[0] === "plugins" && /^spine/i.test(relative[1]);
        return path.extname(file) !== ".map" && !(publicDistribution && restrictedPlugin);
      },
    );
  }
}

export async function stageThreePackage(sourceDir, destinationDir) {
  const canonicalRoot = await realpath(sourceDir);
  const stagedManifest = path.join(destinationDir, "package.json");
  await stageRegularFile(path.join(canonicalRoot, "package.json"), stagedManifest, canonicalRoot);
  const pkgJson = JSON.parse(await readFile(stagedManifest, "utf8"));
  const targets = [];
  collectExportStringTargets(pkgJson.exports, targets);
  if (targets.length === 0) throw new Error("Missing runtime exports in three/package.json");

  // The exports cover both module formats as well as addons, source imports and fonts.
  // three.core.js is a relative dependency of the ESM builds, outside the exports map.
  const files = new Set(["LICENSE", "build/three.core.js"]);
  const directories = new Set();
  for (const target of targets) {
    const wildcard = target.endsWith("/*");
    const relative = target.slice(2, wildcard ? -2 : undefined);
    if (!target.startsWith("./") || relative.split("/").some((part) =>
      !part || part === "." || part === ".." || /[\\*:]/.test(part)
    )) {
      throw new Error(`Unexpected Three.js export target: ${target}`);
    }
    (wildcard ? directories : files).add(relative);
  }
  for (const dir of directories) {
    await stagePayloadTree(path.join(canonicalRoot, dir), path.join(destinationDir, dir), canonicalRoot);
  }
  for (const file of files) {
    if ([...directories].some((dir) => file.startsWith(`${dir}/`))) continue;
    await stageRegularFile(path.join(canonicalRoot, file), path.join(destinationDir, file), canonicalRoot);
  }
}

function isDeclarationPayloadFile(filePath) {
  const base = path.basename(filePath);
  const lower = base.toLowerCase();
  return (
    base === "package.json" ||
    lower === "license" ||
    lower === "license.txt" ||
    lower === "license.md" ||
    lower.endsWith(".d.ts") ||
    lower.endsWith(".d.mts") ||
    lower.endsWith(".d.cts")
  );
}

async function resolveDependencyPackageRoot(req, parentPkgRoot, depName) {
  try {
    return path.dirname(await realpath(req.resolve(`${depName}/package.json`)));
  } catch {
    // Package may define "exports" without "./package.json" (e.g. @tweenjs/tween.js).
  }
  try {
    let dir = path.dirname(await realpath(req.resolve(depName)));
    while (dir !== path.dirname(dir) && !existsSync(path.join(dir, "package.json"))) {
      dir = path.dirname(dir);
    }
    if (existsSync(path.join(dir, "package.json"))) {
      return dir;
    }
  } catch {
    // Types-only packages may have no JS entry point.
  }
  let searchDir = parentPkgRoot;
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(searchDir, "node_modules", ...depName.split("/"), "package.json");
    if (existsSync(candidate)) {
      return path.dirname(await realpath(candidate));
    }
    const parent = path.dirname(searchDir);
    if (parent === searchDir) break;
    searchDir = parent;
  }
  throw new Error(`Could not locate package root for type dependency "${depName}" from ${parentPkgRoot}`);
}

export async function stageThreeTypecheckPayload(threePkgDir, destinationNodeModulesDir) {
  const threeRequire = createRequire(path.join(threePkgDir, "package.json"));
  const tsCanonicalRoot = path.dirname(await realpath(threeRequire.resolve("typescript/package.json")));
  const typesThreePkgJsonPath = await realpath(threeRequire.resolve("@types/three/package.json"));
  const typesThreeCanonicalRoot = path.dirname(typesThreePkgJsonPath);

  // 1. Minimal TypeScript Compiler API + standard lib.*.d.ts only (exclude tsc/tsserver/locales).
  const tsDest = path.join(destinationNodeModulesDir, "typescript");
  await stageRegularFile(path.join(tsCanonicalRoot, "package.json"), path.join(tsDest, "package.json"), tsCanonicalRoot);
  for (const licenseName of ["LICENSE.txt", "ThirdPartyNoticeText.txt"]) {
    const srcLicense = path.join(tsCanonicalRoot, licenseName);
    if (existsSync(srcLicense)) {
      await stageRegularFile(srcLicense, path.join(tsDest, licenseName), tsCanonicalRoot);
    }
  }
  await stagePayloadTree(
    path.join(tsCanonicalRoot, "lib"),
    path.join(tsDest, "lib"),
    tsCanonicalRoot,
    (file) => {
      const base = path.basename(file);
      return base === "typescript.js" || /^lib(?:\.[^/\\]+)?\.d\.ts$/.test(base);
    },
  );

  // 2. Locked @types/three declaration tree.
  const typesThreeDest = path.join(destinationNodeModulesDir, "@types", "three");
  await stagePayloadTree(typesThreeCanonicalRoot, typesThreeDest, typesThreeCanonicalRoot);

  // 3. Transitive declaration closure referenced by @types/three (declarations + package.json + license only).
  const typesThreePkg = JSON.parse(await readFile(typesThreePkgJsonPath, "utf8"));
  const typesThreeRequire = createRequire(typesThreePkgJsonPath);
  const depNames = Object.keys(typesThreePkg.dependencies ?? {}).sort();
  for (const depName of depNames) {
    const depCanonicalRoot = await resolveDependencyPackageRoot(typesThreeRequire, typesThreeCanonicalRoot, depName);
    const depDest = path.join(destinationNodeModulesDir, ...depName.split("/"));
    await stagePayloadTree(
      depCanonicalRoot,
      depDest,
      depCanonicalRoot,
      (file) => {
        const rel = path.relative(depCanonicalRoot, file);
        return isDeclarationPayloadFile(file) && !rel.split(path.sep).includes("node_modules");
      },
    );
  }

  await assertRegularPayloadTree(destinationNodeModulesDir);
  const files = {};
  const entries = await readdir(destinationNodeModulesDir, { recursive: true, withFileTypes: true });
  const stagedFiles = entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  for (const file of stagedFiles.sort()) {
    const rel = path.relative(destinationNodeModulesDir, file).split(path.sep).join("/");
    files[rel] = createHash("sha256").update(await readFile(file)).digest("hex");
  }
  await writeFile(path.join(destinationNodeModulesDir, "..", "manifest.json"), JSON.stringify({ schemaVersion: 1, files }) + "\n");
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
    build.onResolve({ filter: /^\.\/packaged-smoke\.js$/ }, (args) => {
      if (args.kind !== "dynamic-import") {
        return { errors: [{ text: "The packaged smoke harness must be loaded with import()" }] };
      }
      return { path: "./packaged-smoke.mjs", external: true };
    });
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
    /(^|[\\/])typescript([\\/]|$)/i.test(inputPath) ||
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
      "/isolated-behavior-module.js",
    ],
  },
);
if (!Object.values(mainBuild.metafile.outputs).some((output) => output.imports.some((imported) =>
  imported.path === "./packaged-smoke.mjs" && imported.kind === "dynamic-import" && imported.external
))) {
  throw new Error("Missing lazy ./packaged-smoke.mjs import in staged main.mjs");
}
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

// The Studio Worker and packaged MCP entry resolve the target esbuild binary from this directory.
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
await stagePayloadTree(path.join(phaserPkgDir, "templates"), path.join(extraRuntimeDir, "templates"), repoRoot);
if (existsSync(path.join(phaserPkgDir, "skills"))) {
  await stagePayloadTree(path.join(phaserPkgDir, "skills"), path.join(extraRuntimeDir, "skills"), repoRoot);
}
const threePkgDir = path.join(repoRoot, "packages", "engines", "three-3d");
await stagePayloadTree(path.join(threePkgDir, "templates"), path.join(extraRuntimeDir, "three-templates"), repoRoot);
if (existsSync(path.join(threePkgDir, "skills"))) {
  await stagePayloadTree(path.join(threePkgDir, "skills"), path.join(extraRuntimeDir, "three-skills"), repoRoot);
}
const godotPkgDir = path.join(repoRoot, "packages", "engines", "godot-4");
await stagePayloadTree(path.join(godotPkgDir, "templates"), path.join(extraRuntimeDir, "godot-templates"), repoRoot);
if (existsSync(path.join(godotPkgDir, "skills"))) {
  await stagePayloadTree(path.join(godotPkgDir, "skills"), path.join(extraRuntimeDir, "godot-skills"), repoRoot);
}
const studioSkillsSrc = path.join(repoRoot, "packages", "agent", "skills");
if (existsSync(studioSkillsSrc)) {
  await stagePayloadTree(studioSkillsSrc, path.join(extraRuntimeDir, "studio-skills"), repoRoot);
}

const engineLibsStageDir = path.join(extraRuntimeDir, "engine-libs");
await mkdir(engineLibsStageDir, { recursive: true });
await stagePhaserPackage(path.join(phaserPkgDir, "node_modules", "phaser"), path.join(engineLibsStageDir, "phaser"), {
  publicDistribution: process.env.PRESSMAKE_PUBLIC_DISTRIBUTION === "1",
});
await stageThreePackage(path.join(threePkgDir, "node_modules", "three"), path.join(engineLibsStageDir, "three"));

// The bundled Phaser adapter locates this game import at ../dist/ relative to either worker entry.
const combatFeelPath = path.join("dist", "combat-feel-2d.js");
await stageRegularFile(path.join(phaserPkgDir, combatFeelPath), path.join(extraRuntimeDir, combatFeelPath), repoRoot);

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
await stageRegularFile(path.join(gameSdkDir, "package.json"), path.join(gameSdkStageDir, "package.json"), repoRoot);
await stageRegularFile(path.join(gameSdkDir, "AGENT_GUIDE.md"), path.join(gameSdkStageDir, "AGENT_GUIDE.md"), repoRoot);
await stagePayloadTree(gameSdkDistDir, path.join(gameSdkStageDir, "dist"), repoRoot);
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
  repoRoot,
);
await stagePayloadTree(threeRuntimeDistDir, path.join(threeRuntimeStageDir, "dist"), repoRoot);
await assertRegularPayloadTree(engineLibsStageDir);

const typecheckStageDir = path.join(extraRuntimeDir, "typecheck", "node_modules");
await mkdir(typecheckStageDir, { recursive: true });
await stageThreeTypecheckPayload(threePkgDir, typecheckStageDir);

const actorScriptsDir = path.join(extraRuntimeDir, "scripts");
await mkdir(actorScriptsDir, { recursive: true });
await stageRegularFile(
  path.join(repoRoot, "packages/core/scripts/process_actor_glb.py"),
  path.join(actorScriptsDir, "process_actor_glb.py"),
  repoRoot,
);

const artKitSrcDir = path.join(repoRoot, "packages", "core", "assets", "art-kit");
const artKitManifestSrc = path.join(artKitSrcDir, "manifest.json");
if (!existsSync(artKitManifestSrc)) {
  throw new Error(
    `Missing offline art-kit manifest at ${artKitManifestSrc}; ensure packages/core/assets/art-kit is built`,
  );
}
await stagePayloadTree(artKitSrcDir, path.join(extraRuntimeDir, "art-kit"), repoRoot);

const kitbashSrcDir = path.join(repoRoot, "packages", "core", "scripts", "kitbash");
const kitbashScriptSrc = path.join(kitbashSrcDir, "build_kitbash.py");
if (!existsSync(kitbashScriptSrc)) {
  throw new Error(
    `Missing Blender kitbash script at ${kitbashScriptSrc}; ensure packages/core/scripts/kitbash is present`,
  );
}
await stagePayloadTree(kitbashSrcDir, path.join(extraRuntimeDir, "kitbash"), repoRoot);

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
  license: "Apache-2.0",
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
  `${JSON.stringify({ platform: targetPlatform, arch: targetArch, esbuildSubPkg: subPkgName, sharpNativePkg: sharpTarget.native, dracoWasmStaged: true, threeTypecheckStaged: true }, null, 2)}\n`,
  "utf8",
);
await cp(path.join(desktopDir, "electron-builder.yml"), path.join(stageDir, "electron-builder.yml"));
for (const notice of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"]) {
  await stageRegularFile(path.join(repoRoot, notice), path.join(extraRuntimeDir, "licenses", notice), repoRoot);
}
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
for (const script of ["notarize-mac.mjs", "verify-mac-app.mjs"]) {
  await cp(path.join(desktopDir, "scripts", script), path.join(stageDir, "scripts", script));
}

const { runDesktopReleaseCheck } = await import("../dist/main/release-check.js");
const releaseCheck = await runDesktopReleaseCheck({
  appVersion: stagedPkg.version,
  desktopDir,
  repoRoot,
  stageDir,
  platform: targetPlatform,
  ...(signedMacStage ? { env: { ...process.env, CSC_NAME: "configured" } } : {}),
  verifySharedVerificationBundle: true,
});
if (!releaseCheck.ok) {
  throw new Error(`Desktop release check failed:\n${releaseCheck.errors.join("\n")}`);
}
for (const warning of releaseCheck.warnings) console.warn(warning);
const engineLibsCheck = releaseCheck.checks.find((c) => c.id === "staged_budget:engine-libs");
if (engineLibsCheck) console.log(engineLibsCheck.message);
const typecheckCheck = releaseCheck.checks.find((c) => c.id === "staged_budget:typecheck");
if (typecheckCheck) console.log(typecheckCheck.message);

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
