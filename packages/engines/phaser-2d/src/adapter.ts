import { copyFile, lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { z } from "zod";
import {
  AssetsManifestSchema,
  DesignConstraintsSchema,
  GameConfigSchema,
  inferArtifactContentType,
  type ArtifactFileEntry,
  type BuiltArtifact,
  type EngineAdapter,
  type EngineEnvironmentStatus,
  type PlaytestProfile,
  type ProjectMeta,
  type RunLimits,
  type ValidationIssue,
  type ValidationReport,
} from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";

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

const ALLOWED_SKELETONS = new Set(["sunlit-cove"]);
const ALLOWED_ENGINE_PACKAGES = new Set(["phaser"]);
const RESERVED_STATIC_ASSET_NAMES_LOWER = new Set(["main.js", "style.css"]);

/**
 * Versioned Sunlit Cove telemetry schema (lives in the Phaser 2D engine package,
 * keeping `@pressmake/protocol` 100% engine- and game-agnostic).
 */
export const SunlitCoveMetricsSchema = z.object({
  score: z.number().finite(),
  combo: z.number().int().nonnegative(),
  ringsPassed: z.number().int().nonnegative(),
  totalRings: z.number().int().positive(),
  hull: z.number().int().nonnegative(),
  maxHull: z.number().int().positive(),
  playerX: z.number().finite(),
  playerY: z.number().finite(),
  upgradeCount: z.number().int().nonnegative(),
  boostCharge: z.number().finite().min(0).max(1),
});
export type SunlitCoveMetrics = z.infer<typeof SunlitCoveMetricsSchema>;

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
 * When `immutableSourceFiles` is supplied (in `build()`), EVERY user source file is loaded strictly
 * from the immutable in-memory buffer snapshot (eliminating mid-build file-tampering TOCTOU windows!).
 */
function createConstrainedResolverPlugin(
  canonicalSourceRoot: string,
  canonicalPhaserRoot: string,
  engineNodeModulesDir: string,
  resolveBaseDir: string,
  immutableSourceFiles?: ReadonlyMap<string, Buffer>,
): esbuild.Plugin {
  return {
    name: "pressmake-constrained-resolver",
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

        // Allow Phaser's own internal relative imports strictly within canonicalPhaserRoot
        if (args.resolveDir && isInsideDir(args.resolveDir, canonicalPhaserRoot)) {
          if (args.path.startsWith(".") || args.path.startsWith("/")) {
            const candidate = path.resolve(args.resolveDir, args.path);
            const resolved = await resolveExistingModulePath(candidate, canonicalPhaserRoot, false);
            return { path: resolved };
          }
          const realEngineNm = await realpath(engineNodeModulesDir);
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

        // Bare package import: ONLY allow explicit engine package whitelist (`phaser`)
        const pkgName = args.path.split("/")[0]!;
        if (!ALLOWED_ENGINE_PACKAGES.has(pkgName)) {
          return {
            errors: [
              {
                text: `Disallowed package import "${args.path}" (allowed engine packages: ${[...ALLOWED_ENGINE_PACKAGES].join(", ")})`,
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
        if (!isInsideDir(realTarget, canonicalPhaserRoot)) {
          return {
            errors: [{ text: `Whitelisted package resolved outside engine runtime: ${args.path}` }],
          };
        }
        return { path: realTarget };
      });

      if (immutableSourceFiles) {
        build.onLoad({ filter: /.*/, namespace: "pressmake-immutable-src" }, (args) => {
          const rel = path.relative(canonicalSourceRoot, args.path).split(path.sep).join("/");
          const buf = immutableSourceFiles.get(rel);
          if (!buf) {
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
            contents: buf,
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

  async validate(workspaceDir: string, limits: RunLimits): Promise<ValidationReport> {
    const start = Date.now();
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

    if (issues.some((i) => i.severity === "error")) {
      return { ok: false, issues, durationMs: Date.now() - start };
    }

    try {
      const canonicalRoot = await realpath(workspaceDir);
      const canonicalPhaser = await realpath(path.join(this.engineNodeModules, "phaser"));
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
    await mkdir(assetsOut, { recursive: true });

    const canonicalStaging = await realpath(stagingDir);
    const canonicalPhaser = await realpath(path.join(this.engineNodeModules, "phaser"));

    // P0-3: Read ALL tracked staging files ONCE into an immutable in-memory snapshot and compute
    // `builtFromSourceRev` from THESE EXACT BYTES so transient mid-build disk tampering CANNOT
    // smuggle un-committed bytes into the output bundle, HTML, CSS, or static assets!
    const stagedRelFiles = await listTrackedSourceFilesNoSymlinks(canonicalStaging);
    const immutableSourceFiles = new Map<string, Buffer>();
    const sourceIndex: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
    for (const rel of stagedRelFiles) {
      const buf = await readFile(path.join(canonicalStaging, rel));
      immutableSourceFiles.set(rel, buf);
      sourceIndex.push({ path: rel, sha256Hex: sha256Hex(buf), bytes: buf.byteLength });
    }
    const { canonicalJson } = await import("@pressmake/protocol");
    const builtFromSourceRev = sha256Hex(canonicalJson({ schemaVersion: 1, files: sourceIndex }));

    // P0-6: Write optional static assets/ FIRST from immutable snapshot & reject reserved bundle names!
    for (const [rel, buf] of immutableSourceFiles) {
      if (!rel.startsWith("assets/")) continue;
      const assetRel = rel.slice("assets/".length);
      if (RESERVED_STATIC_ASSET_NAMES_LOWER.has(assetRel.toLowerCase())) {
        throw new Error(
          `Static asset "assets/${assetRel}" conflicts with reserved generated bundle filename`,
        );
      }
      const dest = path.join(assetsOut, assetRel);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, buf);
    }

    const indexHtmlBuf = immutableSourceFiles.get("index.html");
    const styleCssBuf = immutableSourceFiles.get("src/style.css");
    if (!indexHtmlBuf || !styleCssBuf) {
      throw new Error("Staging snapshot missing required index.html or src/style.css");
    }

    const warnings: string[] = [];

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
            this.resolveBaseDir,
            immutableSourceFiles,
          ),
        ],
        logLevel: "silent",
      },
      limits,
    );

    if (result.metafile) {
      for (const inputKey of Object.keys(result.metafile.inputs)) {
        if (inputKey.startsWith("pressmake-immutable-src:")) continue;
        // Resolve strictly against fixed `absWorkingDir` (`canonicalStaging`), NEVER ambient `process.cwd()`!
        const realInput = await realpath(path.resolve(canonicalStaging, inputKey));
        if (!isInsideDir(realInput, canonicalStaging) && !isInsideDir(realInput, canonicalPhaser)) {
          throw new Error(`esbuild read unauthorized input outside sealed root: ${inputKey}`);
        }
      }
    }

    for (const w of result.warnings) {
      warnings.push(w.text);
    }

    await writeFile(path.join(outDir, "index.html"), indexHtmlBuf);
    await writeFile(path.join(assetsOut, "style.css"), styleCssBuf);

    const relFiles = await listRelativeFilesNoSymlinks(outDir);
    const files: ArtifactFileEntry[] = [];
    let totalBytes = 0;
    for (const rel of relFiles) {
      const buf = await readFile(path.join(outDir, rel));
      totalBytes += buf.byteLength;
      files.push({
        path: rel,
        bytes: buf.byteLength,
        sha256Hex: sha256Hex(buf),
        contentType: inferArtifactContentType(rel),
      });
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
      warnings,
      builtFromSourceRev,
    };
  }

  playtestProfile(_project: ProjectMeta): PlaytestProfile {
    return {
      engineId: this.id,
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
      defaultSeed: 42,
      defaultSceneId: "cove-main",
    };
  }
}

function resolveImmutableRelativePath(
  candidate: string,
  canonicalRoot: string,
  immutableSourceFiles: ReadonlyMap<string, Buffer>,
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

const IGNORED_TRACKED_DIRS_LOWER = new Set([
  ".git",
  ".pressmake",
  "node_modules",
  "dist",
  "build",
  "out",
]);

async function listTrackedSourceFilesNoSymlinks(rootDir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (depth === 0 && IGNORED_TRACKED_DIRS_LOWER.has(entry.name.toLowerCase())) continue;
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink forbidden inside build source tree: ${full}`);
      }
      if (st.isDirectory()) {
        await walk(full, depth + 1);
      } else if (st.isFile()) {
        out.push(path.relative(rootDir, full).split(path.sep).join("/"));
      }
    }
  }
  await walk(rootDir, 0);
  return out.sort();
}

function isInsideDir(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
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

async function copyRecursiveNoSymlinks(src: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    const st = await lstat(s);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink forbidden while copying: ${s}`);
    }
    if (st.isDirectory()) {
      await copyRecursiveNoSymlinks(s, d);
    } else if (st.isFile()) {
      await copyFile(s, d);
    }
  }
}

async function listRelativeFilesNoSymlinks(rootDir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink forbidden inside build directory: ${full}`);
      }
      if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile()) {
        out.push(path.relative(rootDir, full).split(path.sep).join("/"));
      }
    }
  }
  await walk(rootDir);
  return out.sort();
}

/**
 * Runs esbuild via `esbuild.context()` so timeout or `AbortSignal` genuinely cancels the
 * ENTIRE lifecycle (including `esbuild.context()` creation AND `ctx.rebuild()`) and awaits
 * `ctx.dispose()` BEFORE caller cleans up staging files (critical on Windows!).
 */
async function runEsbuildCancellable(
  options: esbuild.BuildOptions,
  limits: RunLimits,
): Promise<esbuild.BuildResult> {
  if (limits.signal?.aborted) {
    const err = new Error("Build cancelled before start");
    err.name = "AbortError";
    throw err;
  }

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
    // Ensure a late-resolving context after abort/timeout is immediately disposed!
    void contextPromise
      .then((created) => {
        if (cancelled || timedOut) {
          void created.dispose().catch(() => {});
        }
      })
      .catch(() => {});

    ctx = await Promise.race([contextPromise, interruptPromise]);
    if (cancelled) throw makeAbort();
    if (timedOut) throw makeTimeout();

    const result = await Promise.race([ctx.rebuild(), interruptPromise]);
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
      await ctx.dispose().catch(() => {});
    } else if (contextPromise) {
      // Best-effort wait briefly for an in-flight context creation to dispose cleanly before staging cleanup
      const lateCtx = await Promise.race([
        contextPromise.catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), 500)),
      ]);
      if (lateCtx) {
        await lateCtx.dispose().catch(() => {});
      }
    }
  }
}
