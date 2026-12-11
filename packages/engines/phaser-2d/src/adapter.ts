import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { z } from "zod";
import {
  AssetsManifestSchema,
  PersistedEditableDocumentSchema,
  DesignConstraintsSchema,
  GameConfigSchema,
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

const RAW_PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** When running inside packaged Electron ASAR, prefer unpacked resources for templates, skills & phaser. */
const PKG_ROOT = RAW_PKG_ROOT.includes("app.asar") && !RAW_PKG_ROOT.includes("app.asar.unpacked")
  ? RAW_PKG_ROOT.replace("app.asar", "app.asar.unpacked")
  : RAW_PKG_ROOT;
const DEFAULT_TEMPLATES_DIR = path.join(PKG_ROOT, "templates");
const DEFAULT_SKILLS_DIR = path.join(PKG_ROOT, "skills");
const DEFAULT_ENGINE_NODE_MODULES = path.join(PKG_ROOT, "node_modules");

export interface Phaser2DEngineOptions {
  templatesDir?: string;
  skillsDir?: string;
  nodeModulesDir?: string;
}

const ALLOWED_SKELETONS = new Set(["blank", "sunlit-cove", "neon-survivor", "pixel-dash", "gate-rush", "cozy-garden"]);
const DEFAULT_SCENE_BY_SKELETON: Record<string, string> = {
  blank: "main",
  "sunlit-cove": "cove-main",
  "neon-survivor": "neon-arena",
  "pixel-dash": "rooftop-run",
  "gate-rush": "gate-highway",
  "cozy-garden": "garden-glade",
};
const GAME_SDK_PACKAGE = "@pressmake/game-sdk";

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
const GAME_SDK_IMPORTS = new Set([
  GAME_SDK_PACKAGE, `${GAME_SDK_PACKAGE}/multiplayer`, `${GAME_SDK_PACKAGE}/testing`, `${GAME_SDK_PACKAGE}/ui-surface`,
]);
const ENGINE_RUNTIME_DIST_BY_IMPORT: Readonly<Record<string, string>> = {
  "@pressmake/engine-phaser-2d/combat-feel": path.join("dist", "combat-feel-2d.js"),
  "@pressmake/engine-phaser-2d/campaign-kit": path.join("dist", "campaign-kit.js"),
};
const ENGINE_RUNTIME_IMPORTS = new Set(Object.keys(ENGINE_RUNTIME_DIST_BY_IMPORT));
const RESERVED_STATIC_ASSET_NAMES_LOWER = new Set(["main.js", "style.css"]);
const PHASER_SHIM_NAMESPACE = "pressmake-phaser-shim";
const PHASER_RAW_IMPORT = "__pressmake_raw_phaser__";
const PHASER_DIST_RUNTIME = /^dist\/phaser(?:-arcade-physics|-ie9)?(?:\.esm)?(?:\.min)?\.js$/;
const PHASER_SAFE_FOCUS_SHIM_SOURCE = `function allowsUnactivatedFocus(win) {
  const policy = win.document.permissionsPolicy ?? win.document.featurePolicy;
  const feature = "focus-without-user-activation";
  if (policy?.features().includes(feature)) {
    return policy.allowsFeature(feature);
  }
  // Older browsers may not expose this policy. Keep ordinary same-origin embeds working.
  const frame = win.frameElement;
  return win.top === win || Boolean(frame && !frame.hasAttribute("sandbox"));
}

const gameProto = Phaser && Phaser.Game && Phaser.Game.prototype;
const origBoot = gameProto && gameProto.boot;
if (typeof origBoot === "function" && !origBoot.__pmSafeFocusGuarded) {
  const safeBoot = function pressmakeSafeBoot() {
    const win = typeof window !== "undefined" ? window : undefined;
    if (!win || !this.config.autoFocus || allowsUnactivatedFocus(win)) {
      return origBoot.apply(this, arguments);
    }

    // The input managers snapshot autoFocus at boot, and VisibilityHandler reads it at start.
    this.config.autoFocus = false;
    const result = origBoot.apply(this, arguments);

    // Phaser may route input to elements other than its canvas. Touch activation starts on release.
    const mouseTarget = this.input.mouse?.target;
    const touchTarget = this.input.touch?.target;
    const tryUserActivatedFocus = () => {
      if (win.navigator.userActivation?.isActive && !win.document.hasFocus()) {
        win.focus();
      }
    };
    const listenerOptions = { capture: true, passive: true };
    mouseTarget?.addEventListener("mousedown", tryUserActivatedFocus, listenerOptions);
    touchTarget?.addEventListener("touchend", tryUserActivatedFocus, listenerOptions);
    this.events.once("destroy", () => {
      mouseTarget?.removeEventListener("mousedown", tryUserActivatedFocus, listenerOptions);
      touchTarget?.removeEventListener("touchend", tryUserActivatedFocus, listenerOptions);
    });
    return result;
  };
  safeBoot.__pmSafeFocusGuarded = true;
  gameProto.boot = safeBoot;
}
`;
const BUILD_IO_CONCURRENCY = 8;
const REQUIRED_FILES = [
  "index.html",
  "src/main.ts",
  "src/style.css",
  "src/config.json",
  "design-constraints.json",
  "src/assets.manifest.json",
] as const;

/**
 * Restricts esbuild module resolution strictly to:
 * 1) Relative source files inside the canonical build/workspace root (rejecting symlinks & escapes!)
 * 2) Explicitly whitelisted engine runtime packages (`phaser`) inside the adapter's fixed node_modules!
 * When the source index is supplied, each loaded module's bytes must match its captured digest.
 */
function createConstrainedResolverPlugin(
  canonicalSourceRoot: string,
  canonicalPhaserRoot: string,
  engineNodeModulesDir: string,
  canonicalSdkRoot: string | null,
  canonicalRuntimeFiles: ReadonlyMap<string, string>,
  resolveBaseDir: string,
  immutableSourceFiles?: ReadonlyMap<string, BuildSourceEntry>,
): esbuild.Plugin {
  let realEngineNmPromise: Promise<string> | undefined;
  return {
    name: "pressmake-constrained-resolver",
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if ((args.pluginData as { __pmInternalResolve?: boolean } | undefined)?.__pmInternalResolve) {
          return null;
        }
        if (args.namespace === PHASER_SHIM_NAMESPACE && args.path === PHASER_RAW_IMPORT) {
          const rawTarget = (args.pluginData as { __pmRawPhaserTarget?: unknown } | undefined)?.__pmRawPhaserTarget;
          if (typeof rawTarget !== "string" || !isInsideDir(rawTarget, canonicalPhaserRoot)) {
            return { errors: [{ text: "Invalid raw Phaser shim target" }] };
          }
          return { path: rawTarget };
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

        // Allow Phaser's own internal relative imports strictly within canonicalPhaserRoot
        if (args.resolveDir && isInsideDir(args.resolveDir, canonicalPhaserRoot)) {
          if (args.path.startsWith(".") || args.path.startsWith("/")) {
            const candidate = path.resolve(args.resolveDir, args.path);
            const resolved = await resolveExistingModulePath(candidate, canonicalPhaserRoot, false);
            return { path: resolved };
          }
          const realEngineNm = await (realEngineNmPromise ??= realpath(engineNodeModulesDir));
          const result = await build.resolve(args.path, {
            resolveDir: args.resolveDir,
            kind: args.kind,
            pluginData: { __pmInternalResolve: true },
          });
          if (result.errors.length > 0) return { errors: result.errors };
          const realTarget = await realpath(result.path);
          if (!isInsideDir(realTarget, realEngineNm)) {
            return {
              errors: [{ text: `Phaser internal import escaped engine node_modules: ${args.path}` }],
            };
          }
          return { path: realTarget };
        }

        // From user source files: strictly forbid node:* and absolute paths
        if (args.path.startsWith("node:") || path.isAbsolute(args.path)) {
          return {
            errors: [{ text: `Forbidden absolute or node:* import in game source: ${args.path}` }],
          };
        }

        // Relative import inside sealed game source tree
        if (args.path.startsWith("./") || args.path.startsWith("../")) {
          const baseDir = args.resolveDir || canonicalSourceRoot;
          const candidate = path.resolve(baseDir, args.path);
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

        // Bare package import: ONLY allow explicit engine package whitelist (`phaser`, `@pressmake/game-sdk`, `@pressmake/engine-phaser-2d/*`)
        if (ENGINE_RUNTIME_IMPORTS.has(args.path)) {
          const runtimeFile = canonicalRuntimeFiles.get(args.path);
          if (!runtimeFile) {
            return { errors: [{ text: `Engine runtime module unavailable: ${args.path}` }] };
          }
          return { path: runtimeFile };
        }
        const isPhaserImport = args.path.split("/")[0] === "phaser";
        const allowedRoot = GAME_SDK_IMPORTS.has(args.path)
          ? canonicalSdkRoot
          : isPhaserImport ? canonicalPhaserRoot : null;
        if (!allowedRoot) {
          return {
            errors: [
              {
                text: `Disallowed package import "${args.path}" (allowed engine packages: phaser, ${[...GAME_SDK_IMPORTS, ...ENGINE_RUNTIME_IMPORTS].join(", ")})`,
              },
            ],
          };
        }

        // Resolve whitelisted package strictly from fixed engine node_modules (not workspace!)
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
        if (isPhaserImport) {
          const runtimePath = path.relative(canonicalPhaserRoot, realTarget).split(path.sep).join("/");
          if (args.path === "phaser" || PHASER_DIST_RUNTIME.test(runtimePath)) {
            // Both entry aliases share one virtual module when they resolve to the same file.
            return {
              path: runtimePath,
              namespace: PHASER_SHIM_NAMESPACE,
              pluginData: { __pmRawPhaserTarget: realTarget },
            };
          }
        }
        return { path: realTarget };
      });

      build.onLoad({ filter: /.*/, namespace: PHASER_SHIM_NAMESPACE }, (args) => {
        const nativeEsm = /\.esm(?:\.min)?\.js$/.test(args.path);
        const raw = JSON.stringify(PHASER_RAW_IMPORT);
        return {
          contents: nativeEsm
            ? `import * as Phaser from ${raw};\n${PHASER_SAFE_FOCUS_SHIM_SOURCE}\nexport * from ${raw};\n`
            : `const Phaser = require(${raw});\n${PHASER_SAFE_FOCUS_SHIM_SOURCE}\nmodule.exports = Phaser;\n`,
          loader: "js",
          pluginData: args.pluginData,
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

export class Phaser2DEngineAdapter implements EngineAdapter {
  readonly id = "phaser-2d" as const;
  readonly displayName = "Phaser 2D";
  readonly compilerVersion = `esbuild@${esbuild.version}`;
  readonly runtimePackVersion = "phaser-2d@0.1.0+game-sdk@0.1.0";
  private readonly templatesRoot: string;
  private readonly skillsRoot: string;
  private readonly engineNodeModules: string;
  private readonly resolveBaseDir: string;

  constructor(options?: Phaser2DEngineOptions) {
    this.templatesRoot = options?.templatesDir ?? DEFAULT_TEMPLATES_DIR;
    this.skillsRoot = options?.skillsDir ?? DEFAULT_SKILLS_DIR;
    this.engineNodeModules = options?.nodeModulesDir ?? DEFAULT_ENGINE_NODE_MODULES;
    this.resolveBaseDir = path.dirname(this.engineNodeModules);
  }

  async getCompilationFingerprint(): Promise<string> {
    const phaserRoot = path.join(this.engineNodeModules, "phaser");
    const phaserDist = path.join(phaserRoot, "dist");
    const gameSdkRoot = path.join(this.engineNodeModules, "@pressmake/game-sdk");
    const runtimeDigests = await Promise.all(
      Object.entries(ENGINE_RUNTIME_DIST_BY_IMPORT).map(async ([spec, rel]) => {
        const abs = path.join(PKG_ROOT, rel);
        const exists = await stat(abs).then((st) => st.isFile(), () => false);
        return exists ? cachedFileSha256(abs) : `missing:${spec}`;
      }),
    );
    const entries = await Promise.all([
      cachedFileSha256(fileURLToPath(import.meta.url)),
      ...runtimeDigests,
      cachedFileSha256(path.join(phaserRoot, "package.json")),
      cachedImmutableTreeSha256(phaserDist, [path.join(phaserRoot, "package.json"), phaserDist]),
      cachedFileSha256(path.join(gameSdkRoot, "package.json")),
      cachedWorkspaceTreeSha256(path.join(gameSdkRoot, "dist")),
    ]);
    return sha256Hex(JSON.stringify(entries));
  }

  private async resolveCanonicalEngineRuntimeFiles(): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    await Promise.all(
      Object.entries(ENGINE_RUNTIME_DIST_BY_IMPORT).map(async ([spec, rel]) => {
        const resolved = await realpath(path.join(PKG_ROOT, rel)).catch(() => null);
        if (resolved) map.set(spec, resolved);
      }),
    );
    return map;
  }

  async detectEnvironment(): Promise<EngineEnvironmentStatus> {
    return {
      available: true,
      version: `esbuild-${esbuild.version}`,
      details: "Built-in Phaser 3 + esbuild 2D pipeline ready",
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
    const resolvedSkeleton = skeletonId || "sunlit-cove";
    if (!ALLOWED_SKELETONS.has(resolvedSkeleton)) {
      throw new Error(
        `Unknown or disallowed phaser-2d skeleton "${resolvedSkeleton}" (allowed: ${[...ALLOWED_SKELETONS].join(", ")})`,
      );
    }

    const templateRoot = path.join(this.templatesRoot, resolvedSkeleton);
    const resolvedTarget = path.resolve(targetDir);

    // Reject symlinks on ALL existing ancestors up to root & refuse non-empty conflicting target dirs!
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
      const canonicalPhaser = await realpath(path.join(this.engineNodeModules, "phaser"));
      const canonicalSdkRoot = await realpath(path.join(this.engineNodeModules, GAME_SDK_PACKAGE)).catch(() => null);
      const canonicalRuntimeFiles = await this.resolveCanonicalEngineRuntimeFiles();
      await runEsbuildCancellable(
        {
          absWorkingDir: canonicalRoot,
          entryPoints: [path.join(canonicalRoot, "src/main.ts")],
          bundle: true,
          write: false,
          format: "esm",
          platform: "browser",
          target: ["es2022"],
          nodePaths: [this.engineNodeModules],
          plugins: [
            createConstrainedResolverPlugin(
              canonicalRoot,
              canonicalPhaser,
              this.engineNodeModules,
              canonicalSdkRoot,
              canonicalRuntimeFiles,
              this.resolveBaseDir,
            ),
          ],
          logLevel: "silent",
        },
        limits,
      );
    } catch (err) {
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
    const canonicalPhaser = await realpath(path.join(this.engineNodeModules, "phaser"));
    const canonicalSdkRoot = await realpath(path.join(this.engineNodeModules, GAME_SDK_PACKAGE)).catch(() => null);
    const canonicalRuntimeFiles = await this.resolveCanonicalEngineRuntimeFiles();
    const allowedRuntimeFileSet = new Set(canonicalRuntimeFiles.values());

    const {
      entries: immutableSourceFiles,
      sourceRev: builtFromSourceRev,
      writtenOutputs,
    } = await captureBuildSourceSinglePass(
      canonicalStaging,
      canonicalOutDir,
      (relative) => {
        if (!relative.startsWith("assets/")) return undefined;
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
    const result = await runEsbuildCancellable(
      {
        absWorkingDir: canonicalStaging,
        entryPoints: [path.join(canonicalStaging, "src/main.ts")],
        outfile: path.join(assetsOut, "main.js"),
        bundle: true,
        minify: true,
        metafile: true,
        format: "esm",
        platform: "browser",
        target: ["es2022"],
        nodePaths: [this.engineNodeModules],
        plugins: [
          createConstrainedResolverPlugin(
            canonicalStaging,
            canonicalPhaser,
            this.engineNodeModules,
            canonicalSdkRoot,
            canonicalRuntimeFiles,
            this.resolveBaseDir,
            immutableSourceFiles,
          ),
        ],
        logLevel: "silent",
      },
      limits,
    );

    const bundleDurationMs = Math.round(performance.now() - bundleStartedAt);
    if (result.metafile) {
      const externalInputs = Object.keys(result.metafile.inputs).filter(
        (inputKey) =>
          !inputKey.startsWith("pressmake-immutable-src:") &&
          !inputKey.startsWith(`${PHASER_SHIM_NAMESPACE}:`),
      );
      await runBoundedParallel(
        externalInputs,
        BUILD_IO_CONCURRENCY,
        async (inputKey) => {
          limits.signal?.throwIfAborted();
          // Resolve strictly against fixed `absWorkingDir` (`canonicalStaging`), NEVER ambient `process.cwd()`!
          const realInput = await realpath(path.resolve(canonicalStaging, inputKey));
          if (
            !isInsideDir(realInput, canonicalStaging) &&
            !isInsideDir(realInput, canonicalPhaser) &&
            (!canonicalSdkRoot || !isInsideDir(realInput, canonicalSdkRoot)) &&
            !allowedRuntimeFileSet.has(realInput)
          ) {
            throw new Error(`esbuild read unauthorized input outside sealed root: ${inputKey}`);
          }
        },
        limits.signal,
      );
    }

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
      { relative: "index.html", data: indexBytes, digest: indexDigest },
      { relative: "assets/style.css", data: styleBytes, digest: styleCss.sha256Hex },
    ];
    await runBoundedParallel(generated, 2, async ({ relative, data, digest }) => {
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
      if (limits.signal?.aborted) throw err;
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
      return {
        validation: { ok: false, issues, durationMs: Date.now() - start },
        compilerVersion: this.compilerVersion,
        runtimePackVersion: this.runtimePackVersion,
      };
    }
  }

  playtestProfile(project: ProjectMeta): PlaytestProfile {
    return {
      engineId: this.id,
      skeletonId: project.skeletonId,
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      bootTimeoutMs: 12_000,
      requiresWebGL: false,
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
      ...(project.skeletonId === "cozy-garden" ? { gameplayMode: "sandbox-pointer" as const } : {}),
      ...(project.skeletonId === "blank" && project.archetypeId ? { gameplayMode: "generic-interactive" as const } : {}),
      defaultSeed: 42,
      defaultSceneId: DEFAULT_SCENE_BY_SKELETON[project.skeletonId] ?? "cove-main",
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
  const candidates: string[] = [baseRel];
  if (baseRel.endsWith(".js")) {
    candidates.unshift(`${baseRel.slice(0, -3)}.ts`);
    candidates.push(`${baseRel.slice(0, -3)}.tsx`);
  } else if (!path.extname(baseRel)) {
    candidates.push(
      `${baseRel}.ts`,
      `${baseRel}.js`,
      `${baseRel}.json`,
      `${baseRel}/index.ts`,
      `${baseRel}/index.js`,
    );
  }
  for (const rel of candidates) {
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
    throw new Error(`Import path escapes build root: ${filePath}`);
  }
  const rel = path.relative(canonicalRoot, resolved);
  const segs = rel ? rel.split(path.sep) : [];
  let cur = canonicalRoot;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const st = await lstat(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink import forbidden inside source tree: ${rel}`);
    }
  }
  const real = await realpath(resolved);
  if (!isInsideDir(real, canonicalRoot)) {
    throw new Error(`Resolved import escapes build root: ${filePath}`);
  }
  return real;
}

async function resolveExistingModulePath(
  candidate: string,
  canonicalRoot: string,
  forbidSymlinks: boolean,
): Promise<string> {
  const candidates: string[] = [candidate];
  if (candidate.endsWith(".js")) {
    candidates.unshift(`${candidate.slice(0, -3)}.ts`);
    candidates.push(`${candidate.slice(0, -3)}.tsx`);
  } else if (!path.extname(candidate)) {
    candidates.push(`${candidate}.ts`, `${candidate}.js`, `${candidate}.json`, path.join(candidate, "index.ts"), path.join(candidate, "index.js"));
  }

  for (const c of candidates) {
    try {
      const st = await stat(c);
      if (st.isFile()) {
        if (forbidSymlinks) {
          return await verifyInsideRootNoSymlink(c, canonicalRoot);
        }
        const real = await realpath(c);
        if (!isInsideDir(real, canonicalRoot)) {
          throw new Error(`Resolved module escapes allowed root: ${c}`);
        }
        return real;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
  }
  throw new Error(`Cannot resolve module "${candidate}" within allowed root`);
}

const DARWIN_SYSTEM_ROOT_LINKS = new Set(["/var", "/tmp", "/etc"]);

async function assertNoSymlinkAncestors(targetPath: string): Promise<void> {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        if (!(process.platform === "darwin" && DARWIN_SYSTEM_ROOT_LINKS.has(cur))) {
          throw new Error(`Symlink ancestor forbidden for target path: ${cur}`);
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
      for (const issue of res.error.issues) {
        issues.push({
          severity: "error",
          code: "SCHEMA_INVALID",
          message: `${issue.path.join(".") || "(root)"}: ${issue.message}`,
          file: relPath,
        });
      }
    }
  } catch (err) {
    issues.push({
      severity: "error",
      code: "JSON_INVALID",
      message: err instanceof Error ? err.message : String(err),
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
        new Promise<void>((resolve) => { timeout = setTimeout(resolve, 3000); }),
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
  // Attach noop catch so interruptPromise never triggers unhandledRejection if build finishes first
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
      // Dispose a late context as soon as it exists, even after staging cleanup has begun.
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
