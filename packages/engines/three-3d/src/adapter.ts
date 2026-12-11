import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { z } from "zod";
import {
  AssetsManifestSchema,
  LOCAL_PLAYABLE_PILOTS,
  LOCAL_PLAYABLE_PILOT_SKELETON_IDS,
  PersistedEditableDocumentSchema,
  STUDIO_ENGINE_CATALOG,
  DesignConstraintsSchema,
  GameConfigSchema,
  formatCreatorJsonFileSchemaHint,
  isLocalPlayablePilotSkeleton,
  isOfflineArtSourcePath,
  type BuiltArtifact,
  type EngineAdapter,
  type EngineCompileResult,
  type EngineEnvironmentStatus,
  type PlaytestProfile,
  type ProjectMeta,
  type RunLimits,
  type ValidationIssue,
  type ValidationReport,
} from "@pressmake/protocol";
import {
  normalizeAndHashManifest,
  computeTrackedSourceDigest,
  listTrackedSourceFiles,
  sha256FileStreaming,
  sha256Hex,
  captureBuildSourceSinglePass,
  assertNoPortablePathCollisions,
  listCapturedBuildOutputs,
  runBoundedParallel,
  writeFileExclusiveTracked,
  readVerifiedBuildSource,
  type BuildSourceEntry,
} from "@pressmake/protocol/node";
import {
  CANDIDATE_TYPECHECK_RULE_VERSION,
  CANDIDATE_TYPESCRIPT_VERSION,
  candidateModulePaths,
  CandidateTypecheckError,
  getTypecheckToolchainFingerprint,
  typecheckThreeCandidate,
} from "./candidate-typecheck.js";

const RAW_PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG_ROOT =
  RAW_PKG_ROOT.includes("app.asar") && !RAW_PKG_ROOT.includes("app.asar.unpacked")
    ? RAW_PKG_ROOT.replace("app.asar", "app.asar.unpacked")
    : RAW_PKG_ROOT;
const DEFAULT_TEMPLATES_DIR = path.join(PKG_ROOT, "templates");
const DEFAULT_SKILLS_DIR = path.join(PKG_ROOT, "skills");
const DEFAULT_ENGINE_NODE_MODULES = path.join(PKG_ROOT, "node_modules");

export interface Three3DEngineOptions {
  templatesDir?: string;
  skillsDir?: string;
  nodeModulesDir?: string;
}

const ALLOWED_SKELETONS = new Set<string>([
  "blank",
  "skyward-drift",
  "voxel-arena",
  "reedlight-post",
  "alpine-drift",
  "sand-kite-rescue",
  "toy-warehouse-night-race",
  "unbound-nightline",
  ...LOCAL_PLAYABLE_PILOT_SKELETON_IDS,
]);

const fingerprintFileCache = new Map<string, { sig: string; sha256Hex: string }>();
const fingerprintImmutableTreeCache = new Map<string, { sig: string; promise: Promise<string> }>();

async function statSignature(targetPath: string): Promise<string> {
  const st = await stat(targetPath);
  return `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

async function cachedFileSha256(filePath: string): Promise<string> {
  const sig = await statSignature(filePath);
  const hit = fingerprintFileCache.get(filePath);
  if (hit && hit.sig === sig) return hit.sha256Hex;
  const { sha256Hex: digest } = await sha256FileStreaming(filePath);
  fingerprintFileCache.set(filePath, { sig, sha256Hex: digest });
  return digest;
}

async function cachedImmutableTreeSha256(rootDir: string, markerPaths: readonly string[]): Promise<string> {
  const sig = (await Promise.all(markerPaths.map((p) => statSignature(p)))).join("|");
  const hit = fingerprintImmutableTreeCache.get(rootDir);
  if (hit && hit.sig === sig) return hit.promise;
  const promise = computeTrackedSourceDigest(rootDir).catch((err) => {
    if (fingerprintImmutableTreeCache.get(rootDir)?.promise === promise) {
      fingerprintImmutableTreeCache.delete(rootDir);
    }
    throw err;
  });
  fingerprintImmutableTreeCache.set(rootDir, { sig, promise });
  return promise;
}

async function cachedWorkspaceTreeSha256(rootDir: string): Promise<string> {
  const files = await listTrackedSourceFiles(rootDir);
  const entries = new Array<string>(files.length);
  await runBoundedParallel(
    files.map((rel, idx) => ({ rel, idx })),
    16,
    async ({ rel, idx }) => {
      entries[idx] = `${rel}:${await cachedFileSha256(path.join(rootDir, rel))}`;
    },
  );
  return sha256Hex(JSON.stringify(entries));
}
const DEFAULT_SCENE_BY_SKELETON: Record<string, string> = {
  blank: "main",
  "skyward-drift": "sky-archipelago",
  "voxel-arena": "voxel-bastion",
  "reedlight-post": "main",
  "alpine-drift": "alpine-ridge",
  "sand-kite-rescue": "dune-basin",
  "toy-warehouse-night-race": "main",
  "unbound-nightline": "nightline",
  ...Object.fromEntries(
    LOCAL_PLAYABLE_PILOT_SKELETON_IDS.map((skeletonId) => [
      skeletonId,
      LOCAL_PLAYABLE_PILOTS[skeletonId].defaultSceneId,
    ]),
  ),
};
const GAME_SDK_PACKAGE = "@pressmake/game-sdk";
const GAME_SDK_IMPORTS = new Set([
  GAME_SDK_PACKAGE, `${GAME_SDK_PACKAGE}/multiplayer`, `${GAME_SDK_PACKAGE}/testing`, `${GAME_SDK_PACKAGE}/ui-surface`,
]);
const THREE_RUNTIME_PACKAGE = "@pressmake/three-runtime";
const THREE_RUNTIME_IMPORTS = new Set([
  THREE_RUNTIME_PACKAGE,
  `${THREE_RUNTIME_PACKAGE}/contact-bus`,
  `${THREE_RUNTIME_PACKAGE}/physics`,
  `${THREE_RUNTIME_PACKAGE}/atmosphere`,
  `${THREE_RUNTIME_PACKAGE}/rig`,
  `${THREE_RUNTIME_PACKAGE}/camera`,
  `${THREE_RUNTIME_PACKAGE}/vfx-audio`,
  `${THREE_RUNTIME_PACKAGE}/telemetry`,
  `${THREE_RUNTIME_PACKAGE}/ocean-physics`,
  `${THREE_RUNTIME_PACKAGE}/ocean-surface`,
  `${THREE_RUNTIME_PACKAGE}/actor-loader`,
  `${THREE_RUNTIME_PACKAGE}/scene-dressing`,
  `${THREE_RUNTIME_PACKAGE}/arcade-car-physics`,
  `${THREE_RUNTIME_PACKAGE}/street-track`,
  `${THREE_RUNTIME_PACKAGE}/render-pipeline`,
  `${THREE_RUNTIME_PACKAGE}/combat-juice`,
  `${THREE_RUNTIME_PACKAGE}/audio-bridge`,
  `${THREE_RUNTIME_PACKAGE}/skill-indicators`,
  `${THREE_RUNTIME_PACKAGE}/world-hud-overlay`,
  `${THREE_RUNTIME_PACKAGE}/studio-ibl`,
  `${THREE_RUNTIME_PACKAGE}/cel-material`,
  `${THREE_RUNTIME_PACKAGE}/planar-wet-road`,
  `${THREE_RUNTIME_PACKAGE}/stylized-vfx`,
  `${THREE_RUNTIME_PACKAGE}/vfx-presets`,
  `${THREE_RUNTIME_PACKAGE}/scene-probe`,
  `${THREE_RUNTIME_PACKAGE}/world-presentation`,
  `${THREE_RUNTIME_PACKAGE}/terrain-surface`,
  `${THREE_RUNTIME_PACKAGE}/path-surface`,
  `${THREE_RUNTIME_PACKAGE}/facade-material`,
  `${THREE_RUNTIME_PACKAGE}/hero-presentation`,
  `${THREE_RUNTIME_PACKAGE}/kart-fleet-art`,
  `${THREE_RUNTIME_PACKAGE}/kart-drift-physics`,
  `${THREE_RUNTIME_PACKAGE}/pixel-diorama`,
  `${THREE_RUNTIME_PACKAGE}/mirror-water`,
  `${THREE_RUNTIME_PACKAGE}/reactive-water`,
  `${THREE_RUNTIME_PACKAGE}/look-spec-adapter`,
  `${THREE_RUNTIME_PACKAGE}/live-art-recipe`,
  `${THREE_RUNTIME_PACKAGE}/original-game`,
  `${THREE_RUNTIME_PACKAGE}/runtime-session`,
  `${THREE_RUNTIME_PACKAGE}/editable-props`,
  `${THREE_RUNTIME_PACKAGE}/craft`,
  `${THREE_RUNTIME_PACKAGE}/capabilities`,
  `${THREE_RUNTIME_PACKAGE}/capabilities/action-driving`,
  `${THREE_RUNTIME_PACKAGE}/capabilities/tactile-object-studio`,
  `${THREE_RUNTIME_PACKAGE}/capabilities/rule-puzzle-mechanics`,
  `${THREE_RUNTIME_PACKAGE}/capabilities/world-dressing`,
]);
const RESERVED_STATIC_ASSET_NAMES_LOWER = new Set(["main.js", "style.css"]);
const DRACO_ASSET_RE = /[\\/]draco[\\/]gltf[\\/](?:draco_wasm_wrapper\.js|draco_decoder\.wasm)$/;
const BUILD_IO_CONCURRENCY = 8;
const REQUIRED_FILES = [
  "index.html",
  "src/main.ts",
  "src/style.css",
  "src/config.json",
  "design-constraints.json",
  "src/assets.manifest.json",
] as const;

function createConstrainedResolverPlugin(
  canonicalSourceRoot: string,
  canonicalThreeRoot: string,
  canonicalSdkRoot: string | null,
  canonicalRuntimeRoot: string | null,
  resolveBaseDir: string,
  immutableSourceFiles?: ReadonlyMap<string, BuildSourceEntry>,
): esbuild.Plugin {
  return {
    name: "pressmake-three-constrained-resolver",
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if ((args.pluginData as { __pmInternalResolve?: boolean } | undefined)?.__pmInternalResolve) {
          return null;
        }
        if (args.kind === "entry-point") {
          const resolved = await verifyInsideRootNoSymlink(args.path, canonicalSourceRoot);
          if (immutableSourceFiles) {
            const rel = path.relative(canonicalSourceRoot, resolved).split(path.sep).join("/");
            if (!immutableSourceFiles.has(rel)) {
              return { errors: [{ text: `Entry point not present in immutable source snapshot: ${rel}` }] };
            }
            return { path: resolved, namespace: "pressmake-immutable-src" };
          }
          return { path: resolved };
        }

        if (canonicalSdkRoot && args.resolveDir && isInsideDir(args.resolveDir, canonicalSdkRoot)) {
          if (!args.path.startsWith("./") && !args.path.startsWith("../")) {
            return { errors: [{ text: `Disallowed Game SDK dependency: ${args.path}` }] };
          }
          const candidate = path.resolve(args.resolveDir, args.path);
          return { path: await resolveExistingModulePath(candidate, canonicalSdkRoot, false) };
        }

        if (canonicalRuntimeRoot && args.resolveDir && isInsideDir(args.resolveDir, canonicalRuntimeRoot)) {
          if (args.path.startsWith("./") || args.path.startsWith("../")) {
            const candidate = path.resolve(args.resolveDir, args.path);
            return { path: await resolveExistingModulePath(candidate, canonicalRuntimeRoot, false) };
          }
          if (args.path === "three" || args.path.startsWith("three/")) {
            const result = await build.resolve(args.path, {
              resolveDir: resolveBaseDir,
              kind: args.kind,
              pluginData: { __pmInternalResolve: true },
            });
            if (result.errors.length > 0) return { errors: result.errors };
            const realTarget = await realpath(result.path);
            if (!isInsideDir(realTarget, canonicalThreeRoot)) {
              return { errors: [{ text: `Runtime three import escaped three package root: ${args.path}` }] };
            }
            return { path: realTarget };
          }
          return { errors: [{ text: `Disallowed @pressmake/three-runtime dependency: ${args.path}` }] };
        }

        // Allow Three.js internal imports strictly within canonicalThreeRoot (works identically in pnpm dev & packaged layouts!)
        if (args.resolveDir && isInsideDir(args.resolveDir, canonicalThreeRoot)) {
          if (args.path.startsWith(".") || args.path.startsWith("/")) {
            const candidate = path.resolve(args.resolveDir, args.path);
            const resolved = await resolveExistingModulePath(candidate, canonicalThreeRoot, false);
            return { path: resolved };
          }
          const result = await build.resolve(args.path, {
            resolveDir: resolveBaseDir,
            kind: args.kind,
            pluginData: { __pmInternalResolve: true },
          });
          if (result.errors.length > 0) return { errors: result.errors };
          const realTarget = await realpath(result.path);
          if (!isInsideDir(realTarget, canonicalThreeRoot)) {
            return {
              errors: [{ text: `Three.js internal import escaped three package root: ${args.path}` }],
            };
          }
          return { path: realTarget };
        }

        if (args.path.startsWith("node:") || path.isAbsolute(args.path)) {
          return {
            errors: [{ text: `Forbidden absolute or node:* import in 3D game source: ${args.path}` }],
          };
        }

        if (args.path.startsWith("./") || args.path.startsWith("../")) {
          const baseDir = args.resolveDir || canonicalSourceRoot;
          const candidate = path.resolve(baseDir, args.path);
          if (isOfflineArtSourcePath(path.relative(canonicalSourceRoot, candidate).split(path.sep).join("/"))) {
            return { errors: [{ text: "Runtime imports must use a derived asset outside art-source/" }] };
          }
          try {
            if (immutableSourceFiles) {
              const rel = resolveImmutableRelativePath(candidate, canonicalSourceRoot, immutableSourceFiles);
              return {
                path: path.join(canonicalSourceRoot, rel),
                namespace: "pressmake-immutable-src",
              };
            }
            const resolved = await resolveExistingModulePath(candidate, canonicalSourceRoot, true);
            return { path: resolved };
          } catch (err) {
            return {
              errors: [
                {
                  text: err instanceof Error ? err.message : `Import boundary violation: ${args.path}`,
                },
              ],
            };
          }
        }

        const allowedRoot = GAME_SDK_IMPORTS.has(args.path)
          ? canonicalSdkRoot
          : THREE_RUNTIME_IMPORTS.has(args.path)
            ? canonicalRuntimeRoot
            : args.path.split("/")[0] === "three"
              ? canonicalThreeRoot
              : null;
        if (!allowedRoot) {
          return {
            errors: [
              {
                text: `Disallowed package import "${args.path}" (allowed engine packages: three, ${THREE_RUNTIME_PACKAGE}, ${[...GAME_SDK_IMPORTS].join(", ")})`,
              },
            ],
          };
        }

        const result = await build.resolve(args.path, {
          resolveDir: resolveBaseDir,
          kind: args.kind,
          pluginData: { __pmInternalResolve: true },
        });
        if (result.errors.length > 0) return { errors: result.errors };
        const realTarget = await realpath(result.path);
        if (!isInsideDir(realTarget, allowedRoot)) {
          return {
            errors: [{ text: `Whitelisted package resolved outside engine runtime: ${args.path}` }],
          };
        }
        return { path: realTarget };
      });

      build.onLoad({ filter: DRACO_ASSET_RE }, async (args) => {
        const file = path.basename(args.path);
        const expected = path.join(canonicalThreeRoot, "examples", "jsm", "libs", "draco", "gltf", file);
        if (path.relative(expected, args.path) !== "") return;
        const realTarget = await verifyInsideRootNoSymlink(expected, canonicalThreeRoot);
        if (file === "draco_decoder.wasm") {
          return { contents: await readFile(realTarget), loader: "binary" };
        }
        const rawSource = await readFile(realTarget, "utf8");
        const browserSource = rawSource
          .replace(/\brequire\s*\(\s*["']fs["']\s*\)/g, "void 0")
          .replace(/\brequire\s*\(\s*["']path["']\s*\)/g, "void 0");
        const contents = [
          "const __pmDracoFactory = ((module, exports, define, require, process, __filename, __dirname) => {",
          browserSource,
          "return typeof DracoDecoderModule === 'function' ? DracoDecoderModule : (module.exports && (module.exports.default || module.exports));",
          "})({ exports: {} }, {}, undefined, undefined, undefined, undefined, undefined);",
          "export default __pmDracoFactory;",
          "export { __pmDracoFactory as DracoDecoderModule };",
        ].join("\n");
        return {
          contents,
          loader: "js",
          resolveDir: path.dirname(realTarget),
        };
      });

      if (immutableSourceFiles) {
        build.onLoad({ filter: /.*/, namespace: "pressmake-immutable-src" }, async (args) => {
          const rel = path.relative(canonicalSourceRoot, args.path).split(path.sep).join("/");
          const entry = immutableSourceFiles.get(rel);
          if (!entry) {
            return { errors: [{ text: `Immutable snapshot missing file: ${rel}` }] };
          }
          const ext = path.extname(rel).toLowerCase();
          const loader: esbuild.Loader =
            ext === ".ts"
              ? "ts"
              : ext === ".tsx"
                ? "tsx"
                : ext === ".json"
                  ? "json"
                  : ext === ".css"
                    ? "css"
                    : "js";
          return {
            contents: await readVerifiedBuildSource(entry),
            loader,
            resolveDir: path.dirname(args.path),
          };
        });
      }
    },
  };
}

export class Three3DEngineAdapter implements EngineAdapter {
  readonly id = "three-3d" as const;
  readonly displayName = "Three.js 3D";
  readonly compilerVersion = `esbuild@${esbuild.version}+ts@${CANDIDATE_TYPESCRIPT_VERSION}+${CANDIDATE_TYPECHECK_RULE_VERSION}`;
  readonly runtimePackVersion = "three-3d@0.1.0+three-runtime@0.1.0+game-sdk@0.1.0";
  private readonly templatesRoot: string;
  private readonly skillsRoot: string;
  private readonly engineNodeModules: string;
  private readonly resolveBaseDir: string;

  constructor(options?: Three3DEngineOptions) {
    this.templatesRoot = options?.templatesDir ?? DEFAULT_TEMPLATES_DIR;
    this.skillsRoot = options?.skillsDir ?? DEFAULT_SKILLS_DIR;
    this.engineNodeModules = path.resolve(options?.nodeModulesDir ?? DEFAULT_ENGINE_NODE_MODULES);
    this.resolveBaseDir = path.dirname(this.engineNodeModules);
  }

  async getCompilationFingerprint(): Promise<string> {
    const threeRoot = path.join(this.engineNodeModules, "three");
    const threePkg = path.join(threeRoot, "package.json");
    const threeBuild = path.join(threeRoot, "build");
    const threeJsm = path.join(threeRoot, "examples", "jsm");
    const gameSdkRoot = path.join(this.engineNodeModules, "@pressmake/game-sdk");
    const threeRuntimeRoot = path.join(this.engineNodeModules, "@pressmake/three-runtime");
    const hasJsm = await stat(threeJsm).then((st) => st.isDirectory(), () => false);
    const canonicalThree = await realpath(threeRoot);
    const canonicalSdkRoot = await realpath(gameSdkRoot).catch(() => null);
    const canonicalRuntimeRoot = await realpath(threeRuntimeRoot).catch(() => null);
    const entries = await Promise.all([
      cachedFileSha256(fileURLToPath(import.meta.url)),
      cachedFileSha256(threePkg),
      cachedImmutableTreeSha256(threeBuild, [threePkg, threeBuild]),
      hasJsm ? cachedImmutableTreeSha256(threeJsm, [threePkg, threeJsm]) : Promise.resolve("no-jsm"),
      cachedFileSha256(path.join(gameSdkRoot, "package.json")),
      cachedWorkspaceTreeSha256(path.join(gameSdkRoot, "dist")),
      cachedFileSha256(path.join(threeRuntimeRoot, "package.json")),
      cachedWorkspaceTreeSha256(path.join(threeRuntimeRoot, "dist")),
      getTypecheckToolchainFingerprint({
        engineNodeModules: this.engineNodeModules,
        defaultEngineNodeModules: DEFAULT_ENGINE_NODE_MODULES,
        canonicalThreeRoot: canonicalThree,
        canonicalRuntimeRoot,
        canonicalSdkRoot,
        allowedRuntimeImports: THREE_RUNTIME_IMPORTS,
        allowedSdkImports: GAME_SDK_IMPORTS,
      }).then((tc) => `${tc.tsVersion}:${tc.fingerprint}`),
    ]);
    return sha256Hex(JSON.stringify(entries));
  }

  async detectEnvironment(): Promise<EngineEnvironmentStatus> {
    return {
      available: true,
      version: `esbuild-${esbuild.version}`,
      details: "Built-in Three.js WebGL + esbuild 3D pipeline ready",
    };
  }

  skillsDir(): string {
    return this.skillsRoot;
  }

  async scaffold(
    targetDir: string,
    skeletonId: string,
    projectName: string,
    opts?: { allowExistingPressMakeDir?: boolean },
  ): Promise<void> {
    const resolvedSkeleton = skeletonId || STUDIO_ENGINE_CATALOG.find(engine => engine.engineId === this.id)!.defaultSkeletonId;
    if (!ALLOWED_SKELETONS.has(resolvedSkeleton)) {
      throw new Error(
        `Unknown or disallowed three-3d skeleton "${resolvedSkeleton}" (allowed: ${[...ALLOWED_SKELETONS].join(", ")})`,
      );
    }

    const templateRoot = path.join(this.templatesRoot, resolvedSkeleton);
    const resolvedTarget = path.resolve(targetDir);

    await assertNoSymlinkAncestors(resolvedTarget);
    try {
      const existing = await lstat(resolvedTarget);
      if (existing.isSymbolicLink()) {
        throw new Error(`Refusing to scaffold into symlink target: ${targetDir}`);
      }
      if (!existing.isDirectory()) {
        throw new Error(`Scaffold target exists and is not a directory: ${targetDir}`);
      }
      const entries = await readdir(resolvedTarget);
      const nonMeta = entries.filter(
        (e) => e !== ".DS_Store" && !(opts?.allowExistingPressMakeDir && e === ".pressmake"),
      );
      if (nonMeta.length > 0) {
        throw new Error(
          `Refusing to scaffold into non-empty directory "${targetDir}" (found ${nonMeta.length} existing entry/entries)`,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    await copyRecursiveNoSymlinks(templateRoot, resolvedTarget);

    if (projectName.trim()) {
      const dcPath = path.join(resolvedTarget, "design-constraints.json");
      const dc = DesignConstraintsSchema.parse(JSON.parse(await readFile(dcPath, "utf8")));
      dc.gameTitle = projectName.trim();
      await writeFile(dcPath, `${JSON.stringify(dc, null, 2)}\n`, "utf8");
    }
  }

  private async validateStructure(workspaceDir: string): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];

    for (const rel of REQUIRED_FILES) {
      try {
        const st = await lstat(path.join(workspaceDir, rel));
        if (st.isSymbolicLink() || !st.isFile()) {
          issues.push({
            severity: "error",
            code: "MISSING_FILE",
            message: `Required file is not a regular file (or is a symlink): ${rel}`,
            file: rel,
          });
        }
      } catch {
        issues.push({
          severity: "error",
          code: "MISSING_FILE",
          message: `Missing required project file: ${rel}`,
          file: rel,
        });
      }
    }

    await validateJsonSchema(
      path.join(workspaceDir, "src/config.json"),
      "src/config.json",
      GameConfigSchema,
      issues,
    );
    await validateJsonSchema(
      path.join(workspaceDir, "design-constraints.json"),
      "design-constraints.json",
      DesignConstraintsSchema,
      issues,
    );
    await validateJsonSchema(
      path.join(workspaceDir, "src/assets.manifest.json"),
      "src/assets.manifest.json",
      AssetsManifestSchema,
      issues,
    );
    const editableDocAbs = path.join(workspaceDir, "src/editable-document.json");
    try {
      const st = await lstat(editableDocAbs);
      if (st.isSymbolicLink() || !st.isFile()) {
        issues.push({
          severity: "error",
          code: "SCHEMA_INVALID",
          message: "src/editable-document.json must be a regular file",
          file: "src/editable-document.json",
        });
      } else {
        await validateJsonSchema(
          editableDocAbs,
          "src/editable-document.json",
          PersistedEditableDocumentSchema.passthrough(),
          issues,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        issues.push({
          severity: "error",
          code: "JSON_INVALID",
          message: err instanceof Error ? err.message : String(err),
          file: "src/editable-document.json",
        });
      }
    }

    return issues;
  }

  async validate(workspaceDir: string, limits: RunLimits): Promise<ValidationReport> {
    const start = Date.now();
    const issues = await this.validateStructure(workspaceDir);

    if (issues.some((i) => i.severity === "error")) {
      return { ok: false, issues, durationMs: Date.now() - start };
    }

    try {
      const canonicalRoot = await realpath(workspaceDir);
      const canonicalThree = await realpath(path.join(this.engineNodeModules, "three"));
      const canonicalSdkRoot = await realpath(path.join(this.engineNodeModules, GAME_SDK_PACKAGE)).catch(() => null);
      const canonicalRuntimeRoot = await realpath(path.join(this.engineNodeModules, THREE_RUNTIME_PACKAGE)).catch(() => null);
      await runEsbuildCancellable(
        {
          absWorkingDir: canonicalRoot,
          entryPoints: [path.join(canonicalRoot, "src/main.ts")],
          bundle: true,
          write: false,
          format: "esm",
          platform: "browser",
          target: ["es2022"],
          tsconfigRaw: {},
          nodePaths: [this.engineNodeModules],
          plugins: [
            createConstrainedResolverPlugin(
              canonicalRoot,
              canonicalThree,
              canonicalSdkRoot,
              canonicalRuntimeRoot,
              this.resolveBaseDir,
            ),
          ],
          logLevel: "silent",
        },
        limits,
      );
      const tc = await typecheckThreeCandidate({
        canonicalSourceRoot: canonicalRoot,
        engineNodeModules: this.engineNodeModules,
        defaultEngineNodeModules: DEFAULT_ENGINE_NODE_MODULES,
        canonicalThreeRoot: canonicalThree,
        canonicalRuntimeRoot,
        canonicalSdkRoot,
        allowedRuntimeImports: THREE_RUNTIME_IMPORTS,
        allowedSdkImports: GAME_SDK_IMPORTS,
        limits: { ...limits, timeoutMs: Math.max(0, limits.timeoutMs - (Date.now() - start)) },
      });
      issues.push(...tc.issues);
    } catch (err) {
      if (limits.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw err;
      }
      if (err instanceof CandidateTypecheckError) {
        issues.push(...err.issues);
      } else {
        const esbErr = err as {
          errors?: Array<{ text: string; location?: { file?: string; line?: number } }>;
        };
        if (Array.isArray(esbErr.errors) && esbErr.errors.length > 0) {
          for (const e of esbErr.errors) {
            issues.push({
              severity: "error",
              code: "BUNDLE_ERROR",
              message: e.text,
              ...(e.location?.file ? { file: e.location.file } : {}),
              ...(e.location?.line ? { line: e.location.line } : {}),
            });
          }
        } else {
          issues.push({
            severity: "error",
            code: "BUNDLE_ERROR",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return {
      ok: !issues.some((i) => i.severity === "error"),
      issues,
      durationMs: Date.now() - start,
    };
  }

  async build(stagingDir: string, outDir: string, limits: RunLimits): Promise<BuiltArtifact> {
    const start = Date.now();
    const assetsOut = path.join(outDir, "assets");
    await mkdir(outDir, { recursive: true });

    const canonicalStaging = await realpath(stagingDir);
    const canonicalOutDir = await realpath(outDir);
    const canonicalThree = await realpath(path.join(this.engineNodeModules, "three"));
    const canonicalSdkRoot = await realpath(path.join(this.engineNodeModules, GAME_SDK_PACKAGE)).catch(() => null);
    const canonicalRuntimeRoot = await realpath(path.join(this.engineNodeModules, THREE_RUNTIME_PACKAGE)).catch(() => null);

    const {
      entries: immutableSourceFiles,
      sourceRev: builtFromSourceRev,
      writtenOutputs,
    } = await captureBuildSourceSinglePass(
      canonicalStaging,
      canonicalOutDir,
      (relative) => {
        if (!relative.startsWith("assets/") || isOfflineArtSourcePath(relative)) return undefined;
        const assetRel = relative.slice("assets/".length);
        if (RESERVED_STATIC_ASSET_NAMES_LOWER.has(assetRel.toLowerCase())) {
          throw new Error(`Static asset "assets/${assetRel}" conflicts with reserved generated bundle filename`);
        }
        return `assets/${assetRel}`;
      },
      limits.signal,
    );

    const indexHtml = immutableSourceFiles.get("index.html");
    const styleCss = immutableSourceFiles.get("src/style.css");
    if (!indexHtml || !styleCss) {
      throw new Error("Staging snapshot missing required index.html or src/style.css");
    }

    const warnings: string[] = [];
    const bundleStartedAt = performance.now();
    const bundle = runEsbuildCancellable(
      {
        absWorkingDir: canonicalStaging,
        entryPoints: [path.join(canonicalStaging, "src/main.ts")],
        outfile: path.join(assetsOut, "main.js"),
        bundle: true,
        write: false,
        minify: true,
        metafile: true,
        format: "esm",
        platform: "browser",
        target: ["es2022"],
        tsconfigRaw: {},
        nodePaths: [this.engineNodeModules],
        plugins: [
          createConstrainedResolverPlugin(
            canonicalStaging,
            canonicalThree,
            canonicalSdkRoot,
            canonicalRuntimeRoot,
            this.resolveBaseDir,
            immutableSourceFiles,
          ),
        ],
        logLevel: "silent",
      },
      limits,
    );
    // Both consumers read the same captured source. TypeScript can prepare its
    // declarations while esbuild is working in its native subprocess.
    const typecheck = typecheckThreeCandidate({
      canonicalSourceRoot: canonicalStaging,
      engineNodeModules: this.engineNodeModules,
      defaultEngineNodeModules: DEFAULT_ENGINE_NODE_MODULES,
      canonicalThreeRoot: canonicalThree,
      canonicalRuntimeRoot,
      canonicalSdkRoot,
      allowedRuntimeImports: THREE_RUNTIME_IMPORTS,
      allowedSdkImports: GAME_SDK_IMPORTS,
      immutableSourceFiles,
      limits: { ...limits, timeoutMs: Math.max(0, limits.timeoutMs - (Date.now() - start)) },
    });
    const [bundleOutcome, typecheckOutcome] = await Promise.allSettled([
      bundle.then((result) => ({ result, durationMs: Math.round(performance.now() - bundleStartedAt) })),
      typecheck,
    ]);
    if (bundleOutcome.status === "rejected") throw bundleOutcome.reason;
    const { result, durationMs: bundleDurationMs } = bundleOutcome.value;

    if (result.metafile) {
      const externalInputs = Object.keys(result.metafile.inputs).filter(
        (inputKey) => !inputKey.startsWith("pressmake-immutable-src:"),
      );
      await runBoundedParallel(
        externalInputs,
        BUILD_IO_CONCURRENCY,
        async (inputKey) => {
          limits.signal?.throwIfAborted();
          const realInput = await realpath(path.resolve(canonicalStaging, inputKey));
          if (
            !isInsideDir(realInput, canonicalStaging) &&
            !isInsideDir(realInput, canonicalThree) &&
            (!canonicalSdkRoot || !isInsideDir(realInput, canonicalSdkRoot)) &&
            (!canonicalRuntimeRoot || !isInsideDir(realInput, canonicalRuntimeRoot))
          ) {
            throw new Error(`esbuild read unauthorized input outside sealed root: ${inputKey}`);
          }
        },
        limits.signal,
      );
    }

    if (typecheckOutcome.status === "rejected") throw typecheckOutcome.reason;
    const typecheckResult = typecheckOutcome.value;
    if (!typecheckResult.ok) {
      throw new CandidateTypecheckError(typecheckResult.issues);
    }

    const mainOutputFile = result.outputFiles?.find(
      (f) => path.resolve(f.path) === path.resolve(assetsOut, "main.js"),
    ) ?? result.outputFiles?.[0];
    if (!mainOutputFile) {
      throw new Error("esbuild did not produce assets/main.js output");
    }
    const mainBundleBytes = Buffer.from(mainOutputFile.contents);
    const mainBundleDigest = sha256Hex(mainBundleBytes);

    for (const w of result.warnings) {
      warnings.push(w.text);
    }

    const [rawIndexBytes, styleBytes] = await Promise.all([
      readVerifiedBuildSource(indexHtml),
      readVerifiedBuildSource(styleCss),
    ]);
    let indexBytes = rawIndexBytes;
    let indexDigest = indexHtml.sha256Hex;
    const editableDocEntry = immutableSourceFiles.get("src/editable-document.json");
    if (editableDocEntry) {
      const parsedEditableDoc = JSON.parse((await readVerifiedBuildSource(editableDocEntry)).toString("utf8")) as unknown;
      const injectedHtml = embedEditableDocumentInHtml(rawIndexBytes.toString("utf8"), parsedEditableDoc);
      indexBytes = Buffer.from(injectedHtml, "utf8");
      indexDigest = sha256Hex(indexBytes);
    }
    const generated = [
      { relative: "assets/main.js", data: mainBundleBytes, digest: mainBundleDigest },
      { relative: "index.html", data: indexBytes, digest: indexDigest },
      { relative: "assets/style.css", data: styleBytes, digest: styleCss.sha256Hex },
    ];
    await runBoundedParallel(generated, 3, async ({ relative, data, digest }) => {
      writtenOutputs.set(relative, await writeFileExclusiveTracked(path.join(canonicalOutDir, relative), data, digest));
    }, limits.signal);

    const files = await listCapturedBuildOutputs(canonicalOutDir, writtenOutputs, limits.signal);
    let totalBytes = 0;
    for (const file of files) {
      totalBytes += file.bytes;
    }

    const hashed = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: this.id,
      entry: "index.html",
      servingProfile: "standard-static",
      files,
      totalBytes,
    });

    return {
      manifest: hashed.canonicalManifest,
      artifactDigestHex: hashed.artifactDigestHex,
      artifactDigestLabel: hashed.artifactDigestLabel,
      outDir,
      durationMs: Date.now() - start,
      bundleDurationMs,
      warnings,
      builtFromSourceRev,
    };
  }

  async validateAndBuild(
    stagingDir: string,
    outDir: string,
    limits: RunLimits,
  ): Promise<EngineCompileResult> {
    const start = Date.now();
    const issues = await this.validateStructure(stagingDir);
    if (issues.some((i) => i.severity === "error")) {
      return {
        validation: { ok: false, issues, durationMs: Date.now() - start },
        compilerVersion: this.compilerVersion,
        runtimePackVersion: this.runtimePackVersion,
      };
    }

    try {
      const artifact = await this.build(stagingDir, outDir, limits);
      return {
        validation: { ok: true, issues, durationMs: Date.now() - start },
        artifact,
        compilerVersion: this.compilerVersion,
        runtimePackVersion: this.runtimePackVersion,
      };
    } catch (err) {
      if (limits.signal?.aborted || (err instanceof Error && err.name === "AbortError")) throw err;
      if (err instanceof CandidateTypecheckError) {
        issues.push(...err.issues);
      } else {
        const esbErr = err as {
          errors?: Array<{ text: string; location?: { file?: string; line?: number } }>;
        };
        if (Array.isArray(esbErr.errors) && esbErr.errors.length > 0) {
          for (const e of esbErr.errors) {
            issues.push({
              severity: "error",
              code: "BUNDLE_ERROR",
              message: e.text,
              ...(e.location?.file ? { file: e.location.file } : {}),
              ...(e.location?.line ? { line: e.location.line } : {}),
            });
          }
        } else {
          issues.push({
            severity: "error",
            code: "BUNDLE_ERROR",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return {
        validation: { ok: false, issues, durationMs: Date.now() - start },
        compilerVersion: this.compilerVersion,
        runtimePackVersion: this.runtimePackVersion,
      };
    }
  }

  playtestProfile(project: ProjectMeta): PlaytestProfile {
    const isDrivingDemo = project.skeletonId === "unbound-nightline";
    return {
      engineId: this.id,
      skeletonId: project.skeletonId,
      ...(project.archetypeId ? { archetypeId: project.archetypeId } : {}),
      ...(project.lookPreset ? { lookPreset: project.lookPreset } : {}),
      ...(project.worldTheme ? { worldTheme: project.worldTheme } : {}),
      ...(project.sceneAuditPolicy ? { sceneAuditPolicy: project.sceneAuditPolicy } : {}),
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      bootTimeoutMs: 14_000,
      requiresWebGL:
        project.skeletonId === "toy-warehouse-night-race" ||
        isDrivingDemo ||
        isLocalPlayablePilotSkeleton(project.skeletonId),
      requiresPressMakeHook: true,
      allowSmokePromotion: false,
      mandatoryAssertions: [
        "boot_no_errors",
        "seed_and_scene_bound",
        "start_transitions_to_playing",
        "real_input_moves_player",
        "restart_resets_state_cleanly",
        "no_horizontal_overflow",
      ],
      ...((project.skeletonId === "blank" && project.archetypeId) ||
      project.skeletonId === "toy-warehouse-night-race" ||
      isDrivingDemo ||
      isLocalPlayablePilotSkeleton(project.skeletonId)
        ? { gameplayMode: "generic-interactive" as const }
        : {}),
      ...(project.skeletonId === "toy-warehouse-night-race" ? { experienceProbe: {
        action: "3-2-1-GO 发车后踩油门冲出起跑格",
        expected: "发车绿灯亮起后玩家卡丁车离开发车格，3 圈比赛开始计时",
        desktop: [
          { type: "wait" as const, until: { condition: { metric: "countdownDone", operator: "eq" as const, value: true }, timeoutMs: 3600 } },
          { type: "key" as const, code: "ArrowUp", holdMs: 850 },
        ],
        mobile: [
          { type: "wait" as const, until: { condition: { metric: "countdownDone", operator: "eq" as const, value: true }, timeoutMs: 3600 } },
          { type: "multiTap" as const, points: [{ target: "move-forward" }], holdMs: 850 },
        ],
        metric: { name: "raceStarted", equals: true },
        settleMs: 100,
      } } : {}),
      defaultSeed: 42,
      defaultSceneId: DEFAULT_SCENE_BY_SKELETON[project.skeletonId] ?? "sky-archipelago",
    };
  }
}

function resolveImmutableRelativePath(
  candidate: string,
  canonicalRoot: string,
  immutableSourceFiles: ReadonlyMap<string, BuildSourceEntry>,
): string {
  const resolved = path.resolve(candidate);
  if (!isInsideDir(resolved, canonicalRoot)) {
    throw new Error(`Import path escapes immutable source snapshot root: ${candidate}`);
  }
  const baseRel = path.relative(canonicalRoot, resolved).split(path.sep).join("/");
  for (const rel of candidateModulePaths(baseRel)) {
    if (immutableSourceFiles.has(rel)) {
      return rel;
    }
  }
  throw new Error(`Cannot resolve module "${baseRel}" inside immutable source snapshot`);
}

function isInsideDir(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function verifyInsideRootNoSymlink(filePath: string, canonicalRoot: string): Promise<string> {
  const resolved = path.resolve(filePath);
  if (!isInsideDir(resolved, canonicalRoot)) {
    throw new Error(`Import path escapes project root: ${filePath}`);
  }
  const rel = path.relative(canonicalRoot, resolved);
  let cur = canonicalRoot;
  for (const part of rel.split(path.sep)) {
    if (!part || part === ".") continue;
    cur = path.join(cur, part);
    const st = await lstat(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink forbidden in import path: ${cur}`);
    }
  }
  const real = await realpath(resolved);
  if (!isInsideDir(real, canonicalRoot)) {
    throw new Error(`Resolved realpath escapes project root: ${filePath}`);
  }
  return real;
}

async function resolveExistingModulePath(
  baseCandidate: string,
  canonicalRoot: string,
  forbidSymlinks: boolean,
): Promise<string> {
  for (const c of candidateModulePaths(baseCandidate)) {
    try {
      const st = await stat(c);
      if (!st.isFile()) continue;
      if (forbidSymlinks) {
        return await verifyInsideRootNoSymlink(c, canonicalRoot);
      }
      const real = await realpath(c);
      if (!isInsideDir(real, canonicalRoot)) {
        throw new Error(`Module resolved outside allowed root: ${c}`);
      }
      return real;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
  }
  throw new Error(`Cannot resolve module "${baseCandidate}" inside sealed project`);
}

const DARWIN_SYSTEM_ROOT_LINKS = new Set(["/var", "/tmp", "/etc"]);

async function assertNoSymlinkAncestors(targetPath: string): Promise<void> {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        if (!(process.platform === "darwin" && DARWIN_SYSTEM_ROOT_LINKS.has(cur))) {
          throw new Error(`Symlink ancestor forbidden for scaffold target: ${cur}`);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return;
    cur = parent;
  }
}

function embedEditableDocumentInHtml(htmlText: string, parsedEditableDoc: unknown): string {
  const safeJson = JSON.stringify(parsedEditableDoc).replace(/</g, "\\u003c");
  const scriptTag = `<script id="pm-editable-document" type="application/json">${safeJson}</script>`;
  if (/<\/head>/i.test(htmlText)) {
    return htmlText.replace(/<\/head>/i, () => `  ${scriptTag}\n</head>`);
  }
  if (/<body[^>]*>/i.test(htmlText)) {
    return htmlText.replace(/<body[^>]*>/i, (match) => `${match}\n  ${scriptTag}`);
  }
  return `${scriptTag}\n${htmlText}`;
}

async function validateJsonSchema(
  absPath: string,
  relPath: string,
  schema: z.ZodTypeAny,
  issues: ValidationIssue[],
): Promise<void> {
  try {
    const raw = await readFile(absPath, "utf8");
    const parsed = JSON.parse(raw);
    const res = schema.safeParse(parsed);
    if (!res.success) {
      const seenHints = new Set<string>();
      for (const issue of res.error.issues) {
        const hint = formatCreatorJsonFileSchemaHint(relPath, issue.path);
        const includeHint = hint !== null && !seenHints.has(hint);
        if (includeHint) seenHints.add(hint);
        // Zod's literal/enum/custom diagnostics can include the original values, and
        // record paths can include caller-defined keys. The example formatter handles paths safely.
        const explanation = issue.code === "invalid_enum_value" ? `Expected one of ${issue.options.join(", ")}`
          : issue.code === "invalid_literal" ? `Expected ${JSON.stringify(issue.expected)}`
          : issue.code === "unrecognized_keys" ? "Object contains unrecognized fields"
          : issue.code === "custom" ? "Value does not satisfy a file schema constraint"
          : issue.message;
        const [first] = issue.path;
        const field = typeof first === "string" ? `${first}: ` : "";
        issues.push({
          severity: "error",
          code: "SCHEMA_INVALID",
          message: `${field}${explanation}${includeHint ? ` — ${hint}` : ""}`,
          file: relPath,
        });
      }
    }
  } catch (err) {
    issues.push({
      severity: "error",
      code: "JSON_INVALID",
      message: err instanceof SyntaxError ? "Invalid JSON syntax" : "Unable to read the JSON file",
      file: relPath,
    });
  }
}

async function copyRecursiveNoSymlinks(src: string, dest: string, signal?: AbortSignal): Promise<void> {
  const relDirs: string[] = [];
  const relFiles: string[] = [];
  async function walk(dir: string): Promise<void> {
    signal?.throwIfAborted();
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink forbidden while copying: ${full}`);
      }
      const rel = path.relative(src, full).split(path.sep).join("/");
      if (st.isDirectory()) {
        relDirs.push(rel);
        await walk(full);
      } else if (st.isFile()) {
        relFiles.push(rel);
      }
    }
  }
  await walk(src);
  assertNoPortablePathCollisions(relFiles);
  await mkdir(dest, { recursive: true });
  for (const relDir of relDirs.sort()) {
    signal?.throwIfAborted();
    await mkdir(path.join(dest, relDir), { recursive: true });
  }
  await runBoundedParallel(
    relFiles,
    BUILD_IO_CONCURRENCY,
    async (rel) => {
      signal?.throwIfAborted();
      await copyFile(path.join(src, rel), path.join(dest, rel), fsConstants.COPYFILE_EXCL);
    },
    signal,
  );
}

async function runEsbuildCancellable(
  options: esbuild.BuildOptions,
  limits: RunLimits,
): Promise<esbuild.BuildResult> {
  if (limits.signal?.aborted) {
    const err = new Error("Build cancelled before start");
    err.name = "AbortError";
    throw err;
  }

  const dispose = async (context: esbuild.BuildContext): Promise<void> => {
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        context.dispose().catch(() => {}),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, 3000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };

  let ctx: esbuild.BuildContext | null = null;
  let cancelled = false;
  let timedOut = false;
  let rejectInterrupt!: (err: Error) => void;
  const interruptPromise = new Promise<never>((_resolve, reject) => {
    rejectInterrupt = reject;
  });
  interruptPromise.catch(() => {});

  const makeAbort = () => {
    const err = new Error("Build cancelled by AbortSignal");
    err.name = "AbortError";
    return err;
  };
  const makeTimeout = () => new Error(`Operation timed out after ${limits.timeoutMs}ms`);

  const onAbort = () => {
    cancelled = true;
    void ctx?.cancel().catch(() => {});
    rejectInterrupt(makeAbort());
  };

  limits.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    void ctx?.cancel().catch(() => {});
    rejectInterrupt(makeTimeout());
  }, limits.timeoutMs);

  let contextPromise: Promise<esbuild.BuildContext> | null = null;
  try {
    contextPromise = esbuild.context(options);
    contextPromise.catch(() => {});
    ctx = await Promise.race([contextPromise, interruptPromise]);
    if (cancelled) throw makeAbort();
    if (timedOut) throw makeTimeout();

    const rebuildPromise = ctx.rebuild();
    rebuildPromise.catch(() => {});
    const result = await Promise.race([rebuildPromise, interruptPromise]);
    if (cancelled) throw makeAbort();
    if (timedOut) throw makeTimeout();
    return result;
  } catch (err) {
    if (cancelled) throw makeAbort();
    if (timedOut) throw makeTimeout();
    throw err;
  } finally {
    clearTimeout(timer);
    limits.signal?.removeEventListener("abort", onAbort);
    if (ctx) {
      await dispose(ctx);
    } else if (contextPromise) {
      const cleanup = contextPromise.then(dispose).catch(() => {});
      let disposeTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          cleanup,
          new Promise<void>((resolve) => {
            disposeTimer = setTimeout(resolve, 500);
            disposeTimer.unref?.();
          }),
        ]);
      } finally {
        if (disposeTimer) clearTimeout(disposeTimer);
      }
    }
  }
}
