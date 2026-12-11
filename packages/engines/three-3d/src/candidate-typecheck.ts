import { existsSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type * as ts from "typescript";
import {
  auditProjectFixedStepInterpolation,
  isOfflineArtSourcePath,
  type RunLimits,
  type ValidationIssue,
} from "@pressmake/protocol";
import {
  readVerifiedBuildSource,
  runBoundedParallel,
  sha256FileStreaming,
  sha256Hex,
  type BuildSourceEntry,
} from "@pressmake/protocol/node";

export const CANDIDATE_TYPECHECK_RULE_VERSION = "tc-v2" as const;
export const CANDIDATE_TYPESCRIPT_VERSION = "5.9.3" as const;

const RAW_PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG_ROOT =
  RAW_PKG_ROOT.includes("app.asar") && !RAW_PKG_ROOT.includes("app.asar.unpacked")
    ? RAW_PKG_ROOT.replace("app.asar", "app.asar.unpacked")
    : RAW_PKG_ROOT;

const CANDIDATE_SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".json"]);
const TRUSTED_DECL_EXTS = new Set([".d.ts", ".d.mts", ".d.cts", ".json"]);
const MAX_REPORTED_ISSUES = 50;
const MAX_DECL_SOURCEFILE_CACHE = 4096;
const MAX_RESULT_CACHE = 32;
const MAX_OLD_PROGRAMS = 4;

const TS_NOCHECK_LINE_RE = /\/\/[ \t]*@ts-nocheck\b|\/\*[\s\S]*?@ts-nocheck\b[\s\S]*?\*\//i;

export class CandidateTypecheckError extends Error {
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[], message?: string) {
    super(
      message ??
        (issues.length > 0
          ? `Three.js TypeScript semantic check failed (${issues.length} error${issues.length === 1 ? "" : "s"}): ${issues[0]!.file ? `${issues[0]!.file}:${issues[0]!.line ?? 1} ` : ""}${issues[0]!.message}`
          : "Three.js TypeScript semantic check failed"),
    );
    this.name = "CandidateTypecheckError";
    this.issues = issues;
  }
}

export interface CandidateTypecheckOptions {
  readonly canonicalSourceRoot: string;
  readonly engineNodeModules: string;
  readonly defaultEngineNodeModules: string;
  readonly canonicalThreeRoot: string;
  readonly canonicalRuntimeRoot: string | null;
  readonly canonicalSdkRoot: string | null;
  readonly allowedRuntimeImports: ReadonlySet<string>;
  readonly allowedSdkImports: ReadonlySet<string>;
  readonly immutableSourceFiles?: ReadonlyMap<string, BuildSourceEntry>;
  readonly limits: RunLimits;
}

export interface CandidateTypecheckResult {
  readonly ok: boolean;
  readonly issues: ValidationIssue[];
  readonly durationMs: number;
  readonly cached: boolean;
  readonly tsVersion: string;
  readonly toolchainFingerprint: string;
}

interface PackageExportsTarget {
  readonly types?: string;
  readonly import?: string;
  readonly default?: string;
}

interface ResolvedToolchain {
  readonly mode: "staged" | "dev";
  readonly tsModule: typeof ts;
  readonly tsVersion: string;
  readonly tsRoot: string;
  readonly tsLibDir: string;
  readonly typesThreeRoot: string;
  readonly typesThreeDeps: ReadonlyMap<string, string>;
  readonly threeRoot: string;
  readonly runtimeRoot: string | null;
  readonly sdkRoot: string | null;
  readonly runtimeExports: ReadonlyMap<string, string>;
  readonly sdkExports: ReadonlyMap<string, string>;
  readonly fingerprint: string;
}

const requireFromHere = createRequire(import.meta.url);
const loadedTsModules = new Map<string, typeof ts>();
const declSourceFileCache = new Map<string, ts.SourceFile>();
const declFileTextCache = new Map<string, string>();
const trustedDigestCache = new Map<string, { stat: string; digest: string }>();
const oldProgramCache = new Map<string, ts.Program>();
const resultCache = new Map<string, { ok: boolean; issues: ValidationIssue[] }>();

function toTsPath(absPath: string): string {
  return path.resolve(absPath).replace(/\\/g, "/");
}

function isInsideDir(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isInsideTsDir(targetTsPath: string, rootTsPath: string): boolean {
  if (targetTsPath === rootTsPath) return true;
  const prefix = rootTsPath.endsWith("/") ? rootTsPath : `${rootTsPath}/`;
  return targetTsPath.startsWith(prefix);
}

async function assertRegularPathNoSymlinks(target: string, root: string): Promise<string> {
  const resolved = path.resolve(target);
  if (!isInsideDir(resolved, root)) {
    throw new Error(`Path escapes allowed root: ${target}`);
  }
  const rel = path.relative(root, resolved);
  let cur = root;
  for (const part of rel.split(path.sep)) {
    if (!part || part === ".") continue;
    cur = path.join(cur, part);
    const st = await lstat(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink forbidden inside sealed root: ${cur}`);
    }
  }
  const real = await realpath(resolved);
  if (!isInsideDir(real, root)) {
    throw new Error(`Resolved path escapes allowed root: ${target}`);
  }
  return real;
}

async function trustedFileDigest(filePath: string): Promise<string> {
  const st = await lstat(filePath);
  if (!st.isFile()) throw new Error(`Trusted typecheck file is not a regular file: ${filePath}`);
  const signature = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  const cached = trustedDigestCache.get(filePath);
  if (cached?.stat === signature) return cached.digest;
  const digest = sha256Hex(await readFile(filePath));
  if (trustedDigestCache.size >= MAX_DECL_SOURCEFILE_CACHE) {
    const oldest = trustedDigestCache.keys().next().value;
    if (oldest !== undefined) trustedDigestCache.delete(oldest);
  }
  trustedDigestCache.set(filePath, { stat: signature, digest });
  return digest;
}

async function declarationTreeDigest(root: string): Promise<string> {
  const files: string[] = [];
  const entries: string[] = [];
  for (const item of await readdir(root, { withFileTypes: true, recursive: true })) {
    const full = path.join(item.parentPath, item.name);
    if (item.isSymbolicLink()) throw new Error(`Symlink forbidden in trusted declarations: ${full}`);
    if (item.isFile() && [...TRUSTED_DECL_EXTS].some((ext) => item.name.endsWith(ext))) {
      files.push(full);
    }
  }
  await runBoundedParallel(files, 24, async (file) => {
    entries.push(`${path.relative(root, file).split(path.sep).join("/")}:${await trustedFileDigest(file)}`);
  });
  entries.sort();
  return sha256Hex(JSON.stringify(entries));
}

async function verifyStagedDeclarationFiles(nodeModulesDir: string): Promise<string> {
  const manifestPath = path.join(nodeModulesDir, "..", "manifest.json");
  const contents = await readFile(manifestPath);
  const manifest = JSON.parse(contents.toString("utf8")) as {
    schemaVersion?: number;
    files?: Record<string, string>;
  };
  if (manifest.schemaVersion !== 1 || !manifest.files?.["typescript/lib/typescript.js"] || !manifest.files["@types/three/index.d.ts"]) {
    throw new Error(`Missing or invalid staged Three.js typecheck manifest: ${manifestPath}`);
  }
  const entries = await readdir(nodeModulesDir, { withFileTypes: true, recursive: true });
  const files = entries.filter((entry) => entry.isFile());
  if (entries.some((entry) => entry.isSymbolicLink()) || files.length !== Object.keys(manifest.files).length) {
    throw new Error(`Staged Three.js typecheck file inventory does not match the manifest: ${manifestPath}`);
  }
  const expectedFiles = manifest.files;
  await runBoundedParallel(files, 24, async (entry) => {
    const file = path.join(entry.parentPath, entry.name);
    const relative = path.relative(nodeModulesDir, file).split(path.sep).join("/");
    if (!Object.hasOwn(expectedFiles, relative) || await trustedFileDigest(file) !== expectedFiles[relative]) {
      throw new Error(`Staged Three.js typecheck file does not match the manifest: ${relative}`);
    }
  });
  return sha256Hex(contents);
}

async function resolvePackageRootFromRequire(
  req: NodeJS.Require,
  pkgName: string,
  parentPkgRoot?: string,
): Promise<string> {
  try {
    const pkgJsonPath = req.resolve(`${pkgName}/package.json`);
    return path.dirname(await realpath(pkgJsonPath));
  } catch {
    // Some packages (e.g. @tweenjs/tween.js) define "exports" without "./package.json".
  }
  try {
    let dir = path.dirname(await realpath(req.resolve(pkgName)));
    while (dir !== path.dirname(dir) && !existsSync(path.join(dir, "package.json"))) {
      dir = path.dirname(dir);
    }
    if (existsSync(path.join(dir, "package.json"))) {
      return dir;
    }
  } catch {
    // Types-only packages may lack a JS main entry.
  }
  if (parentPkgRoot) {
    let searchDir = parentPkgRoot;
    for (let depth = 0; depth < 6; depth += 1) {
      const candidate = path.join(searchDir, "node_modules", ...pkgName.split("/"), "package.json");
      if (existsSync(candidate)) {
        return path.dirname(await realpath(candidate));
      }
      const parent = path.dirname(searchDir);
      if (parent === searchDir) break;
      searchDir = parent;
    }
  }
  throw new Error(`Could not resolve package root for "${pkgName}"`);
}

function extractTypesTarget(entry: unknown): string | null {
  if (typeof entry === "string") {
    return entry.endsWith(".d.ts") || entry.endsWith(".d.mts") || entry.endsWith(".d.cts") ? entry : null;
  }
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const rec = entry as PackageExportsTarget;
    if (typeof rec.types === "string") return rec.types;
    for (const key of ["import", "default"] as const) {
      const nested = (rec as Record<string, unknown>)[key];
      const found = extractTypesTarget(nested);
      if (found) return found;
    }
  }
  return null;
}

async function loadPackageTypesExportMap(
  pkgRoot: string | null,
  pkgName: string,
  allowedSpecifiers: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!pkgRoot) return map;
  const pkgJsonPath = path.join(pkgRoot, "package.json");
  const raw = JSON.parse(await readFile(pkgJsonPath, "utf8")) as {
    exports?: Record<string, unknown>;
    types?: string;
  };
  const exportsMap = raw.exports ?? {};
  for (const spec of allowedSpecifiers) {
    if (spec !== pkgName && !spec.startsWith(`${pkgName}/`)) continue;
    const subpath = spec === pkgName ? "." : `./${spec.slice(pkgName.length + 1)}`;
    const exportEntry = exportsMap[subpath];
    const relTypes =
      extractTypesTarget(exportEntry) ??
      (subpath === "." && typeof raw.types === "string" ? raw.types : null);
    if (!relTypes) continue;
    const absTarget = path.resolve(pkgRoot, relTypes);
    if (!isInsideDir(absTarget, pkgRoot)) {
      throw new Error(`Trusted declaration export "${spec}" escaped package root ${pkgRoot}`);
    }
    if (existsSync(absTarget)) {
      map.set(spec, toTsPath(absTarget));
    }
  }
  return map;
}

function loadTsRuntime(tsJsPath: string, compilerDigest: string): typeof ts {
  const canonical = toTsPath(tsJsPath);
  const cached = loadedTsModules.get(compilerDigest);
  if (cached) return cached;
  delete requireFromHere.cache[requireFromHere.resolve(tsJsPath)];
  const mod = requireFromHere(tsJsPath) as typeof ts & { default?: typeof ts };
  const resolved = (mod && typeof mod.createProgram === "function" ? mod : mod?.default) as typeof ts | undefined;
  if (!resolved || typeof resolved.createProgram !== "function") {
    throw new Error(`Loaded TypeScript module at ${tsJsPath} does not expose Compiler API`);
  }
  if (resolved.version !== CANDIDATE_TYPESCRIPT_VERSION) {
    throw new Error(`Unexpected TypeScript compiler version at ${canonical}: ${resolved.version}`);
  }
  // One locked compiler is needed. Do not retain modules for every staged path.
  loadedTsModules.clear();
  loadedTsModules.set(compilerDigest, resolved);
  return resolved;
}

async function resolveThreeTypesDeps(
  typesThreeRoot: string,
  stagedTypecheckNodeModules: string | null,
): Promise<Map<string, string>> {
  const pkgJsonPath = path.join(typesThreeRoot, "package.json");
  const pkg = JSON.parse(await readFile(pkgJsonPath, "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const depNames = Object.keys(pkg.dependencies ?? {}).sort();
  const resolved = new Map<string, string>();

  if (stagedTypecheckNodeModules) {
    const canonicalStage = await realpath(stagedTypecheckNodeModules);
    for (const depName of depNames) {
      const candidate = path.join(canonicalStage, ...depName.split("/"));
      const verified = await assertRegularPathNoSymlinks(candidate, canonicalStage);
      resolved.set(depName, verified);
    }
    return resolved;
  }

  const typesThreeRequire = createRequire(pkgJsonPath);
  for (const depName of depNames) {
    const depRoot = await resolvePackageRootFromRequire(typesThreeRequire, depName, typesThreeRoot);
    resolved.set(depName, depRoot);
  }
  return resolved;
}

export async function resolveTypecheckToolchain(params: {
  readonly engineNodeModules: string;
  readonly defaultEngineNodeModules: string;
  readonly canonicalThreeRoot: string;
  readonly canonicalRuntimeRoot: string | null;
  readonly canonicalSdkRoot: string | null;
  readonly allowedRuntimeImports: ReadonlySet<string>;
  readonly allowedSdkImports: ReadonlySet<string>;
}): Promise<ResolvedToolchain> {
  const adjacentStagedDir = path.resolve(params.engineNodeModules, "../typecheck/node_modules");
  const stagedTsJs = path.join(adjacentStagedDir, "typescript", "lib", "typescript.js");
  const stagedTypesThreePkg = path.join(adjacentStagedDir, "@types", "three", "package.json");

  let mode: "staged" | "dev";
  let tsRoot: string;
  let typesThreeRoot: string;
  let stagedRootForDeps: string | null = null;
  let stagedTypecheckDigest: string | null = null;

  if (existsSync(stagedTsJs) && existsSync(stagedTypesThreePkg)) {
    mode = "staged";
    const canonicalStage = await realpath(adjacentStagedDir);
    await assertRegularPathNoSymlinks(path.join(canonicalStage, "typescript", "lib", "typescript.js"), canonicalStage);
    await assertRegularPathNoSymlinks(path.join(canonicalStage, "@types", "three", "package.json"), canonicalStage);
    tsRoot = path.join(canonicalStage, "typescript");
    typesThreeRoot = path.join(canonicalStage, "@types", "three");
    stagedRootForDeps = canonicalStage;
    stagedTypecheckDigest = await verifyStagedDeclarationFiles(canonicalStage);
  } else if (!existsSync(adjacentStagedDir) && path.basename(params.engineNodeModules) !== "engine-libs") {
    const localTsPkg = path.join(params.engineNodeModules, "typescript", "package.json");
    const localTypesThreePkg = path.join(params.engineNodeModules, "@types", "three", "package.json");
    if (existsSync(localTsPkg) && existsSync(localTypesThreePkg)) {
      mode = "dev";
      tsRoot = path.dirname(await realpath(localTsPkg));
      typesThreeRoot = path.dirname(await realpath(localTypesThreePkg));
    } else if (path.resolve(params.engineNodeModules) === path.resolve(params.defaultEngineNodeModules)) {
      mode = "dev";
      const pkgReq = createRequire(path.join(PKG_ROOT, "package.json"));
      try {
        tsRoot = await resolvePackageRootFromRequire(pkgReq, "typescript");
        typesThreeRoot = await resolvePackageRootFromRequire(pkgReq, "@types/three");
      } catch (err) {
        const msg = `Three.js candidate typecheck dependencies (typescript, @types/three) unavailable in dev workspace: ${err instanceof Error ? err.message : String(err)}`;
        throw new CandidateTypecheckError([{ severity: "error", code: "TYPECHECK_ERROR", message: msg }], msg);
      }
    } else {
      throw new Error(`Three.js candidate typecheck payload missing adjacent to engine nodeModulesDir (${adjacentStagedDir}); refusing to fall back outside staged runtime`);
    }
  } else {
    throw new Error(`Three.js candidate typecheck payload missing or incomplete at ${adjacentStagedDir}`);
  }

  const tsJsPath = path.join(tsRoot, "lib", "typescript.js");
  const tsLibDir = path.join(tsRoot, "lib");
  if (!existsSync(tsJsPath) || !existsSync(path.join(tsLibDir, "lib.es2022.d.ts")) || !existsSync(path.join(tsLibDir, "lib.dom.d.ts"))) {
    const msg = `Incomplete TypeScript compiler payload at ${tsRoot} (missing lib/typescript.js or ES2022/DOM libs)`;
    throw new CandidateTypecheckError([{ severity: "error", code: "TYPECHECK_ERROR", message: msg }], msg);
  }

  const compilerDigest = await trustedFileDigest(tsJsPath);
  const tsModule = loadTsRuntime(tsJsPath, compilerDigest);
  const tsVersion = tsModule.version;
  const typesThreeDeps = await resolveThreeTypesDeps(typesThreeRoot, stagedRootForDeps);
  const [runtimeExports, sdkExports] = await Promise.all([
    loadPackageTypesExportMap(params.canonicalRuntimeRoot, "@pressmake/three-runtime", params.allowedRuntimeImports),
    loadPackageTypesExportMap(params.canonicalSdkRoot, "@pressmake/game-sdk", params.allowedSdkImports),
  ]);

  const declarationRoots = [
    ...(!stagedTypecheckDigest ? [
      ["typescript", tsLibDir] as const,
      ["@types/three", typesThreeRoot] as const,
      ...typesThreeDeps.entries(),
    ] : []),
    ["three-fonts", path.join(params.canonicalThreeRoot, "examples", "fonts")] as const,
    ...(params.canonicalRuntimeRoot ? [["runtime-dist", path.join(params.canonicalRuntimeRoot, "dist")] as const] : []),
    ...(params.canonicalSdkRoot ? [["sdk-dist", path.join(params.canonicalSdkRoot, "dist")] as const] : []),
  ];
  const declarationDigests = await Promise.all(declarationRoots.map(async ([name, root]) =>
    [name, await declarationTreeDigest(root)] as const,
  ));
  const fingerprint = sha256Hex(JSON.stringify([
    CANDIDATE_TYPECHECK_RULE_VERSION,
    mode,
    `ts@${tsVersion}`,
    compilerDigest,
    stagedTypecheckDigest,
    declarationDigests,
    params.canonicalRuntimeRoot && await trustedFileDigest(path.join(params.canonicalRuntimeRoot, "package.json")),
    params.canonicalSdkRoot && await trustedFileDigest(path.join(params.canonicalSdkRoot, "package.json")),
    [...params.allowedRuntimeImports].sort(),
    [...params.allowedSdkImports].sort(),
  ]));

  return {
    mode,
    tsModule,
    tsVersion,
    tsRoot,
    tsLibDir,
    typesThreeRoot,
    typesThreeDeps,
    threeRoot: params.canonicalThreeRoot,
    runtimeRoot: params.canonicalRuntimeRoot,
    sdkRoot: params.canonicalSdkRoot,
    runtimeExports,
    sdkExports,
    fingerprint,
  };
}

export async function getTypecheckToolchainFingerprint(params: {
  readonly engineNodeModules: string;
  readonly defaultEngineNodeModules: string;
  readonly canonicalThreeRoot: string;
  readonly canonicalRuntimeRoot: string | null;
  readonly canonicalSdkRoot: string | null;
  readonly allowedRuntimeImports: ReadonlySet<string>;
  readonly allowedSdkImports: ReadonlySet<string>;
}): Promise<{ tsVersion: string; fingerprint: string }> {
  const tc = await resolveTypecheckToolchain(params);
  const selfHash = (await sha256FileStreaming(fileURLToPath(import.meta.url))).sha256Hex;
  return {
    tsVersion: tc.tsVersion,
    fingerprint: sha256Hex(`${tc.fingerprint}:${selfHash}`),
  };
}

function isAllowedCandidateRelPath(rel: string): boolean {
  if (!rel || rel.startsWith(".pressmake/") || rel.startsWith("node_modules/") || rel.includes("/node_modules/")) {
    return false;
  }
  if (isOfflineArtSourcePath(rel)) return false;
  const lower = rel.toLowerCase();
  if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) {
    return false;
  }
  return CANDIDATE_SOURCE_EXTS.has(path.extname(lower));
}

async function loadCandidateSourceMap(
  canonicalSourceRoot: string,
  immutableSourceFiles: ReadonlyMap<string, BuildSourceEntry> | undefined,
  signal: AbortSignal | undefined,
): Promise<{ files: Map<string, string>; contentDigest: string }> {
  const files = new Map<string, string>();
  const digestEntries: string[] = [];

  if (immutableSourceFiles) {
    const sortedRels = [...immutableSourceFiles.keys()].filter(isAllowedCandidateRelPath).sort();
    for (const rel of sortedRels) {
      signal?.throwIfAborted();
      const entry = immutableSourceFiles.get(rel)!;
      const bytes = await readVerifiedBuildSource(entry);
      const text = bytes.toString("utf8");
      const tsPath = toTsPath(path.join(canonicalSourceRoot, rel));
      files.set(tsPath, text);
      digestEntries.push(`${rel}:${entry.sha256Hex}`);
    }
    return { files, contentDigest: sha256Hex(JSON.stringify(digestEntries)) };
  }

  const relList: string[] = [];
  async function walk(dir: string): Promise<void> {
    signal?.throwIfAborted();
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (entry.name === ".pressmake" || entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) continue;
      const rel = path.relative(canonicalSourceRoot, full).split(path.sep).join("/");
      if (isOfflineArtSourcePath(rel)) continue;
      if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile() && isAllowedCandidateRelPath(rel)) {
        relList.push(rel);
      }
    }
  }
  await walk(canonicalSourceRoot);
  relList.sort();

  for (const rel of relList) {
    signal?.throwIfAborted();
    const abs = await assertRegularPathNoSymlinks(path.join(canonicalSourceRoot, rel), canonicalSourceRoot);
    const bytes = await readFile(abs);
    const text = bytes.toString("utf8");
    const tsPath = toTsPath(abs);
    files.set(tsPath, text);
    digestEntries.push(`${rel}:${sha256Hex(bytes)}`);
  }

  return { files, contentDigest: sha256Hex(JSON.stringify(digestEntries)) };
}

function readTrustedDeclFileSync(
  tsFilePath: string,
  allowedDeclRootsTs: readonly string[],
  cachePrefix: string,
): string | undefined {
  const normalized = toTsPath(tsFilePath);
  if (!allowedDeclRootsTs.some((root) => isInsideTsDir(normalized, root))) {
    return undefined;
  }
  const lower = normalized.toLowerCase();
  if (![...TRUSTED_DECL_EXTS].some((ext) => lower.endsWith(ext))) {
    return undefined;
  }
  const cacheKey = `${cachePrefix}\0${normalized}`;
  const cached = declFileTextCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const nativePath = path.resolve(normalized);
  if (!existsSync(nativePath)) return undefined;
  try {
    const text = readFileSync(nativePath, "utf8");
    if (declFileTextCache.size >= MAX_DECL_SOURCEFILE_CACHE) {
      const oldest = declFileTextCache.keys().next().value;
      if (oldest !== undefined) declFileTextCache.delete(oldest);
    }
    declFileTextCache.set(cacheKey, text);
    return text;
  } catch {
    return undefined;
  }
}

/** Candidate import order shared with esbuild for both validation and immutable builds. */
export function candidateModulePaths(base: string): string[] {
  if (base.endsWith(".js")) {
    return [`${base.slice(0, -3)}.ts`, base, `${base.slice(0, -3)}.tsx`];
  }
  if (!path.extname(base)) {
    return [base, `${base}.ts`, `${base}.js`, `${base}.json`, `${base}/index.ts`, `${base}/index.js`];
  }
  return [base];
}

function resolveCandidateRelative(
  specifier: string,
  containingTsFile: string,
  candidateRootTs: string,
  candidateFiles: ReadonlyMap<string, string>,
): string | undefined {
  const baseDir = path.posix.dirname(containingTsFile);
  const joined = toTsPath(path.resolve(baseDir, specifier));
  if (!isInsideTsDir(joined, candidateRootTs)) {
    return undefined;
  }
  const relFromRoot = candidateRootTs.endsWith("/")
    ? joined.slice(candidateRootTs.length)
    : joined.slice(candidateRootTs.length + 1);
  if (isOfflineArtSourcePath(relFromRoot)) {
    return undefined;
  }

  return candidateModulePaths(joined).find((candidate) => candidateFiles.has(candidate));
}

function resolveDeclRelative(
  specifier: string,
  containingTsFile: string,
  packageRootTs: string,
  allowedDeclRootsTs: readonly string[],
  cachePrefix: string,
): string | undefined {
  const baseDir = path.posix.dirname(containingTsFile);
  const joined = path.posix.normalize(path.posix.join(baseDir, specifier));
  if (!isInsideTsDir(joined, packageRootTs)) {
    return undefined;
  }

  const candidates: string[] = [];
  if (joined.endsWith(".js")) {
    const stem = joined.slice(0, -3);
    candidates.push(`${stem}.d.ts`, `${stem}.d.mts`, `${stem}/index.d.ts`);
  } else if (joined.endsWith(".mjs")) {
    const stem = joined.slice(0, -4);
    candidates.push(`${stem}.d.mts`, `${stem}.d.ts`);
  } else if (joined.endsWith(".cjs")) {
    const stem = joined.slice(0, -4);
    candidates.push(`${stem}.d.cts`, `${stem}.d.ts`);
  } else if (joined.endsWith(".d.ts") || joined.endsWith(".d.mts") || joined.endsWith(".d.cts") || joined.endsWith(".json")) {
    candidates.push(joined);
  } else {
    candidates.push(`${joined}.d.ts`, `${joined}.d.mts`, `${joined}/index.d.ts`, `${joined}/index.d.mts`, `${joined}.json`);
  }

  for (const c of candidates) {
    if (readTrustedDeclFileSync(c, allowedDeclRootsTs, cachePrefix) !== undefined) {
      return c;
    }
  }
  return undefined;
}

function resolveThreeSpecifier(
  specifier: string,
  typesThreeRootTs: string,
  threeRootTs: string,
  allowedDeclRootsTs: readonly string[],
  cachePrefix: string,
): string | undefined {
  const check = (candidateTsPath: string): string | undefined =>
    readTrustedDeclFileSync(candidateTsPath, allowedDeclRootsTs, cachePrefix) !== undefined
      ? candidateTsPath
      : undefined;

  if (specifier === "three") {
    return check(`${typesThreeRootTs}/index.d.ts`) ?? check(`${typesThreeRootTs}/build/three.module.d.ts`);
  }
  if (specifier === "three/addons") {
    return check(`${typesThreeRootTs}/examples/jsm/Addons.d.ts`);
  }
  if (specifier === "three/webgpu") {
    return check(`${typesThreeRootTs}/build/three.webgpu.d.ts`);
  }
  if (specifier === "three/tsl") {
    return check(`${typesThreeRootTs}/build/three.tsl.d.ts`);
  }
  if (specifier.startsWith("three/addons/") || specifier.startsWith("three/examples/jsm/")) {
    const sub = specifier.startsWith("three/addons/")
      ? specifier.slice("three/addons/".length)
      : specifier.slice("three/examples/jsm/".length);
    if (sub.includes("..")) return undefined;
    return resolveDeclRelative(`./examples/jsm/${sub}`, `${typesThreeRootTs}/index.d.ts`, typesThreeRootTs, allowedDeclRootsTs, cachePrefix);
  }
  if (specifier.startsWith("three/src/")) {
    const sub = specifier.slice("three/src/".length);
    if (sub.includes("..")) return undefined;
    return resolveDeclRelative(`./src/${sub}`, `${typesThreeRootTs}/index.d.ts`, typesThreeRootTs, allowedDeclRootsTs, cachePrefix);
  }
  if (specifier.startsWith("three/examples/fonts/") && specifier.toLowerCase().endsWith(".json")) {
    const sub = specifier.slice("three/examples/fonts/".length);
    if (sub.includes("..") || sub.includes("\\")) return undefined;
    const jsonTarget = path.posix.normalize(`${threeRootTs}/examples/fonts/${sub}`);
    if (isInsideTsDir(jsonTarget, `${threeRootTs}/examples/fonts`)) {
      return check(jsonTarget);
    }
  }
  return undefined;
}

function resolveThreeTransitiveDepSpecifier(
  specifier: string,
  toolchain: ResolvedToolchain,
  allowedDeclRootsTs: readonly string[],
): string | undefined {
  const lookupDep = (depKey: string, subpath: string): string | undefined => {
    const depRoot = toolchain.typesThreeDeps.get(depKey);
    if (!depRoot) return undefined;
    const depRootTs = toTsPath(depRoot);
    if (subpath) {
      return resolveDeclRelative(`./${subpath}`, `${depRootTs}/package.json`, depRootTs, allowedDeclRootsTs, toolchain.fingerprint);
    }
    const pkgText = readTrustedDeclFileSync(`${depRootTs}/package.json`, allowedDeclRootsTs, toolchain.fingerprint);
    if (pkgText) {
      try {
        const pkg = JSON.parse(pkgText) as { types?: string; typings?: string; exports?: Record<string, unknown> };
        const fromExports = extractTypesTarget(pkg.exports?.["."]);
        const targetRel = fromExports ?? pkg.types ?? pkg.typings;
        if (targetRel) {
          const candidate = path.posix.normalize(path.posix.join(depRootTs, targetRel));
          if (isInsideTsDir(candidate, depRootTs) && readTrustedDeclFileSync(candidate, allowedDeclRootsTs, toolchain.fingerprint) !== undefined) {
            return candidate;
          }
        }
      } catch {
        // Fall back to index.d.ts
      }
    }
    for (const fallback of ["index.d.ts", "dist/index.d.ts", "lib/index.d.ts"]) {
      const c = `${depRootTs}/${fallback}`;
      if (readTrustedDeclFileSync(c, allowedDeclRootsTs, toolchain.fingerprint) !== undefined) {
        return c;
      }
    }
    return undefined;
  };

  if (specifier === "webxr" || specifier === "@types/webxr") return lookupDep("@types/webxr", "");
  if (specifier === "stats.js" || specifier === "@types/stats.js") return lookupDep("@types/stats.js", "");
  if (specifier === "@webgpu/types") return lookupDep("@webgpu/types", "");

  for (const depName of toolchain.typesThreeDeps.keys()) {
    if (specifier === depName) return lookupDep(depName, "");
    if (specifier.startsWith(`${depName}/`)) {
      const sub = specifier.slice(depName.length + 1);
      if (sub.includes("..")) return undefined;
      return lookupDep(depName, sub);
    }
  }
  return undefined;
}

function extensionForResolvedTsPath(tsModule: typeof ts, resolvedTsPath: string): ts.Extension {
  const lower = resolvedTsPath.toLowerCase();
  if (lower.endsWith(".d.mts")) return tsModule.Extension.Dmts;
  if (lower.endsWith(".d.cts")) return tsModule.Extension.Dcts;
  if (lower.endsWith(".d.ts")) return tsModule.Extension.Dts;
  if (lower.endsWith(".tsx")) return tsModule.Extension.Tsx;
  if (lower.endsWith(".ts")) return tsModule.Extension.Ts;
  if (lower.endsWith(".mts")) return tsModule.Extension.Mts;
  if (lower.endsWith(".cts")) return tsModule.Extension.Cts;
  if (lower.endsWith(".json")) return tsModule.Extension.Json;
  if (lower.endsWith(".mjs")) return tsModule.Extension.Mjs;
  if (lower.endsWith(".cjs")) return tsModule.Extension.Cjs;
  return tsModule.Extension.Js;
}

function scanCandidateForForbiddenDirectives(
  tsMod: typeof ts,
  candidateRootTs: string,
  programFiles: readonly ts.SourceFile[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const rootPrefixLen = candidateRootTs.endsWith("/") ? candidateRootTs.length : candidateRootTs.length + 1;
  for (const sf of programFiles) {
    if (!isInsideTsDir(sf.fileName, candidateRootTs)) continue;
    if (sf.fileName.toLowerCase().endsWith(".json")) continue;
    const rel = sf.fileName.slice(rootPrefixLen);
    const text = sf.text;

    if (sf.referencedFiles.length || sf.typeReferenceDirectives.length || sf.libReferenceDirectives.length || sf.hasNoDefaultLib) {
      issues.push({
        severity: "error",
        code: "TYPECHECK_ERROR",
        file: rel,
        line: 1,
        message: "TS9003: Candidate triple-slash references cannot alter the sealed declaration graph",
      });
    }

    // Inspect comment trivia (not string literals) for @ts-nocheck pragmas.
    const seenComments = new Set<number>();
    const checkCommentRanges = (ranges: readonly ts.CommentRange[] | undefined) => {
      if (!ranges) return;
      for (const r of ranges) {
        if (seenComments.has(r.pos)) continue;
        seenComments.add(r.pos);
        const slice = text.slice(r.pos, r.end);
        if (TS_NOCHECK_LINE_RE.test(slice)) {
          const pos = sf.getLineAndCharacterOfPosition(r.pos);
          issues.push({
            severity: "error",
            code: "TYPECHECK_ERROR",
            file: rel,
            line: pos.line + 1,
            message: `TS9001 (col ${pos.character + 1}): Forbidden @ts-nocheck directive in candidate Three.js source`,
          });
        }
      }
    };
    const firstStmtPos = sf.statements.length > 0 ? sf.statements[0]!.pos : text.length;
    checkCommentRanges(tsMod.getLeadingCommentRanges(text, 0));
    if (firstStmtPos > 0) checkCommentRanges(tsMod.getLeadingCommentRanges(text, firstStmtPos));
    for (const stmt of sf.statements) {
      checkCommentRanges(tsMod.getLeadingCommentRanges(text, stmt.pos));
    }
    // Reject ambient declarations, including wildcard modules and nested augmentations.
    const inspectModuleDeclarations = (node: ts.Node): void => {
      if (tsMod.isModuleDeclaration(node) && tsMod.isStringLiteral(node.name)) {
        const modName = node.name.text;
        if (
          modName.includes("*") ||
          modName === "three" ||
          modName.startsWith("three/") ||
          modName === "@pressmake/three-runtime" ||
          modName.startsWith("@pressmake/three-runtime/") ||
          modName === "@pressmake/game-sdk" ||
          modName.startsWith("@pressmake/game-sdk/")
        ) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          issues.push({
            severity: "error",
            code: "TYPECHECK_ERROR",
            file: rel,
            line: pos.line + 1,
            message: `TS9002 (col ${pos.character + 1}): Forbidden ambient module declaration "${modName}" overriding trusted imports`,
          });
        }
      }
      tsMod.forEachChild(node, inspectModuleDeclarations);
    };
    tsMod.forEachChild(sf, inspectModuleDeclarations);
  }
  return issues;
}

export function clearCandidateTypecheckCaches(): void {
  declSourceFileCache.clear();
  declFileTextCache.clear();
  oldProgramCache.clear();
  resultCache.clear();
  trustedDigestCache.clear();
}

export async function typecheckThreeCandidate(
  options: CandidateTypecheckOptions,
): Promise<CandidateTypecheckResult> {
  try {
    return await runTypecheck(options);
  } catch (err) {
    if (options.limits.signal?.aborted || err instanceof CandidateTypecheckError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new CandidateTypecheckError([{ severity: "error", code: "TYPECHECK_ERROR", message }], message);
  }
}

async function runTypecheck(options: CandidateTypecheckOptions): Promise<CandidateTypecheckResult> {
  const startedAt = performance.now();
  const { limits } = options;
  if (limits.signal?.aborted) {
    const err = new Error("Typecheck cancelled before start");
    err.name = "AbortError";
    throw err;
  }

  const deadlineMs = Date.now() + limits.timeoutMs;
  const toolchain = await resolveTypecheckToolchain({
    engineNodeModules: options.engineNodeModules,
    defaultEngineNodeModules: options.defaultEngineNodeModules,
    canonicalThreeRoot: options.canonicalThreeRoot,
    canonicalRuntimeRoot: options.canonicalRuntimeRoot,
    canonicalSdkRoot: options.canonicalSdkRoot,
    allowedRuntimeImports: options.allowedRuntimeImports,
    allowedSdkImports: options.allowedSdkImports,
  });

  const { files: candidateFiles, contentDigest } = await loadCandidateSourceMap(
    options.canonicalSourceRoot,
    options.immutableSourceFiles,
    limits.signal,
  );
  limits.signal?.throwIfAborted();
  if (Date.now() >= deadlineMs) throw new Error(`Typecheck timed out after ${limits.timeoutMs}ms`);

  const cacheKey = `${toolchain.fingerprint}\0${contentDigest}`;
  const cachedResult = resultCache.get(cacheKey);
  if (cachedResult) {
    resultCache.delete(cacheKey);
    resultCache.set(cacheKey, cachedResult);
    return {
      ok: cachedResult.ok,
      issues: cachedResult.issues.map((i) => ({ ...i })),
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      cached: true,
      tsVersion: toolchain.tsVersion,
      toolchainFingerprint: toolchain.fingerprint,
    };
  }

  const tsMod = toolchain.tsModule;
  const candidateRootTs = toTsPath(options.canonicalSourceRoot);
  const entryTsPath = toTsPath(path.join(options.canonicalSourceRoot, "src", "main.ts"));
  if (!candidateFiles.has(entryTsPath)) {
    const issues: ValidationIssue[] = [{
      severity: "error",
      code: "TYPECHECK_ERROR",
      file: "src/main.ts",
      line: 1,
      message: "Missing entry point src/main.ts for Three.js semantic typecheck",
    }];
    return {
      ok: false,
      issues,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      cached: false,
      tsVersion: toolchain.tsVersion,
      toolchainFingerprint: toolchain.fingerprint,
    };
  }

  const tsLibDirTs = toTsPath(toolchain.tsLibDir);
  const typesThreeRootTs = toTsPath(toolchain.typesThreeRoot);
  const threeRootTs = toTsPath(toolchain.threeRoot);
  const runtimeRootTs = toolchain.runtimeRoot ? toTsPath(toolchain.runtimeRoot) : null;
  const sdkRootTs = toolchain.sdkRoot ? toTsPath(toolchain.sdkRoot) : null;

  const allowedDeclRootsTs: string[] = [
    tsLibDirTs,
    typesThreeRootTs,
    `${threeRootTs}/examples/fonts`,
    ...[...toolchain.typesThreeDeps.values()].map(toTsPath),
  ];
  if (runtimeRootTs) allowedDeclRootsTs.push(runtimeRootTs);
  if (sdkRootTs) allowedDeclRootsTs.push(sdkRootTs);

  const compilerOptions: ts.CompilerOptions = {
    noEmit: true,
    types: [],
    typeRoots: [],
    target: tsMod.ScriptTarget.ES2022,
    module: tsMod.ModuleKind.ESNext,
    moduleResolution: tsMod.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    resolveJsonModule: true,
    isolatedModules: true,
    strict: true,
    allowJs: true,
    checkJs: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    allowSyntheticDefaultImports: true,
    esModuleInterop: true,
    exactOptionalPropertyTypes: false,
    noUncheckedIndexedAccess: false,
    forceConsistentCasingInFileNames: true,
  };

  const findOwningDeclRoot = (tsFile: string): string | null => {
    for (const root of allowedDeclRootsTs) {
      if (isInsideTsDir(tsFile, root)) return root;
    }
    return null;
  };

  const resolveOneModule = (specifier: string, containingFile: string): ts.ResolvedModuleFull | undefined => {
    const isCandidateCaller = isInsideTsDir(containingFile, candidateRootTs);

    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      if (isCandidateCaller) {
        const resolved = resolveCandidateRelative(specifier, containingFile, candidateRootTs, candidateFiles);
        if (!resolved) return undefined;
        return {
          resolvedFileName: resolved,
          extension: extensionForResolvedTsPath(tsMod, resolved),
          isExternalLibraryImport: false,
        };
      }
      const owningRoot = findOwningDeclRoot(containingFile);
      if (!owningRoot) return undefined;
      const resolved = resolveDeclRelative(specifier, containingFile, owningRoot, allowedDeclRootsTs, toolchain.fingerprint);
      if (!resolved) return undefined;
      return {
        resolvedFileName: resolved,
        extension: extensionForResolvedTsPath(tsMod, resolved),
        isExternalLibraryImport: true,
      };
    }

    if (specifier.startsWith("node:") || path.isAbsolute(specifier) || path.win32.isAbsolute(specifier)) {
      return undefined;
    }

    if (toolchain.runtimeExports.has(specifier)) {
      const target = toolchain.runtimeExports.get(specifier)!;
      return {
        resolvedFileName: target,
        extension: extensionForResolvedTsPath(tsMod, target),
        isExternalLibraryImport: true,
      };
    }
    if (toolchain.sdkExports.has(specifier)) {
      const target = toolchain.sdkExports.get(specifier)!;
      return {
        resolvedFileName: target,
        extension: extensionForResolvedTsPath(tsMod, target),
        isExternalLibraryImport: true,
      };
    }
    if (specifier === "three" || specifier.startsWith("three/")) {
      const target = resolveThreeSpecifier(specifier, typesThreeRootTs, threeRootTs, allowedDeclRootsTs, toolchain.fingerprint);
      if (!target) return undefined;
      return {
        resolvedFileName: target,
        extension: extensionForResolvedTsPath(tsMod, target),
        isExternalLibraryImport: true,
      };
    }

    // Transitive declaration packages of @types/three are ONLY resolvable from inside trusted declarations, NEVER directly by candidate code!
    if (!isCandidateCaller) {
      const target = resolveThreeTransitiveDepSpecifier(specifier, toolchain, allowedDeclRootsTs);
      if (!target) return undefined;
      return {
        resolvedFileName: target,
        extension: extensionForResolvedTsPath(tsMod, target),
        isExternalLibraryImport: true,
      };
    }

    return undefined;
  };

  const host: ts.CompilerHost = {
    getSourceFile(fileName, languageVersionOrOptions) {
      const normalized = fileName.replace(/\\/g, "/");
      const candidateText = candidateFiles.get(normalized);
      if (candidateText !== undefined) {
        return tsMod.createSourceFile(normalized, candidateText, languageVersionOrOptions, true);
      }
      const cacheKeyDecl = `${toolchain.fingerprint}\0${normalized}`;
      const cachedSf = declSourceFileCache.get(cacheKeyDecl);
      if (cachedSf) return cachedSf;

      const declText = readTrustedDeclFileSync(normalized, allowedDeclRootsTs, toolchain.fingerprint);
      if (declText === undefined) return undefined;
      const sf = tsMod.createSourceFile(normalized, declText, languageVersionOrOptions, true);
      if (declSourceFileCache.size >= MAX_DECL_SOURCEFILE_CACHE) {
        const oldest = declSourceFileCache.keys().next().value;
        if (oldest !== undefined) declSourceFileCache.delete(oldest);
      }
      declSourceFileCache.set(cacheKeyDecl, sf);
      return sf;
    },
    getDefaultLibFileName(opts) {
      return `${tsLibDirTs}/${tsMod.getDefaultLibFileName(opts)}`;
    },
    getDefaultLibLocation() {
      return tsLibDirTs;
    },
    writeFile() {
      throw new Error("writeFile is disabled during Three.js candidate typechecking");
    },
    getCurrentDirectory() {
      return candidateRootTs;
    },
    getDirectories() {
      return [];
    },
    fileExists(fileName) {
      const normalized = fileName.replace(/\\/g, "/");
      if (candidateFiles.has(normalized)) return true;
      return readTrustedDeclFileSync(normalized, allowedDeclRootsTs, toolchain.fingerprint) !== undefined;
    },
    readFile(fileName) {
      const normalized = fileName.replace(/\\/g, "/");
      const candidateText = candidateFiles.get(normalized);
      if (candidateText !== undefined) return candidateText;
      return readTrustedDeclFileSync(normalized, allowedDeclRootsTs, toolchain.fingerprint);
    },
    getCanonicalFileName(fileName) {
      return fileName.replace(/\\/g, "/");
    },
    useCaseSensitiveFileNames() {
      return true;
    },
    getNewLine() {
      return "\n";
    },
    realpath(p) {
      return p.replace(/\\/g, "/");
    },
    directoryExists(dirName) {
      const normalized = dirName.replace(/\\/g, "/");
      if (isInsideTsDir(normalized, candidateRootTs)) return true;
      return allowedDeclRootsTs.some((root) => isInsideTsDir(normalized, root));
    },
    resolveModuleNameLiterals(moduleLiterals, containingFile) {
      const normContaining = containingFile.replace(/\\/g, "/");
      return moduleLiterals.map((literal) => ({
        resolvedModule: resolveOneModule(literal.text, normContaining),
      }));
    },
    resolveTypeReferenceDirectiveReferences(typeDirectiveReferences, containingFile) {
      const normContaining = containingFile.replace(/\\/g, "/");
      const isCandidateCaller = isInsideTsDir(normContaining, candidateRootTs);
      return typeDirectiveReferences.map((ref) => {
        if (isCandidateCaller) {
          return { resolvedTypeReferenceDirective: undefined };
        }
        const name = typeof ref === "string" ? ref : ref.fileName;
        const resolvedPath = resolveThreeTransitiveDepSpecifier(name, toolchain, allowedDeclRootsTs);
        if (!resolvedPath) {
          return { resolvedTypeReferenceDirective: undefined };
        }
        return {
          resolvedTypeReferenceDirective: {
            primary: true,
            resolvedFileName: resolvedPath,
            isExternalLibraryImport: true,
          },
        };
      });
    },
  };

  const cancellationToken: ts.CancellationToken = {
    isCancellationRequested() {
      return Boolean(limits.signal?.aborted) || Date.now() >= deadlineMs;
    },
    throwIfCancellationRequested() {
      if (limits.signal?.aborted) {
        const err = new Error("Typecheck cancelled by AbortSignal");
        err.name = "AbortError";
        throw err;
      }
      if (Date.now() >= deadlineMs) {
        throw new Error(`Typecheck timed out after ${limits.timeoutMs}ms`);
      }
    },
  };

  const prevProgram = oldProgramCache.get(toolchain.fingerprint);
  const program = tsMod.createProgram({
    rootNames: [entryTsPath],
    options: compilerOptions,
    host,
    ...(prevProgram ? { oldProgram: prevProgram } : {}),
  });

  if (oldProgramCache.size >= MAX_OLD_PROGRAMS && !oldProgramCache.has(toolchain.fingerprint)) {
    const oldest = oldProgramCache.keys().next().value;
    if (oldest !== undefined) oldProgramCache.delete(oldest);
  }
  oldProgramCache.set(toolchain.fingerprint, program);

  const diagnostics = tsMod.getPreEmitDiagnostics(program, undefined, cancellationToken);
  cancellationToken.throwIfCancellationRequested();
  const forbiddenIssues = scanCandidateForForbiddenDirectives(tsMod, candidateRootTs, program.getSourceFiles());
  const rootPrefixLen = candidateRootTs.endsWith("/") ? candidateRootTs.length : candidateRootTs.length + 1;
  const relSourceFiles = new Map<string, string>();
  for (const [absTsPath, sourceText] of candidateFiles) {
    if (isInsideTsDir(absTsPath, candidateRootTs)) {
      relSourceFiles.set(absTsPath.slice(rootPrefixLen), sourceText);
    }
  }
  const fixedStepIssues = auditProjectFixedStepInterpolation(relSourceFiles);

  const issues: ValidationIssue[] = [...forbiddenIssues, ...fixedStepIssues];
  for (const diag of diagnostics) {
    if (diag.category !== tsMod.DiagnosticCategory.Error) continue;
    const flatText = tsMod.flattenDiagnosticMessageText(diag.messageText, " ").trim();
    let relFile: string | undefined;
    let line: number | undefined;
    let col: number | undefined;
    if (diag.file && typeof diag.start === "number") {
      const pos = diag.file.getLineAndCharacterOfPosition(diag.start);
      line = pos.line + 1;
      col = pos.character + 1;
      if (isInsideTsDir(diag.file.fileName, candidateRootTs)) {
        const rootPrefixLen = candidateRootTs.endsWith("/") ? candidateRootTs.length : candidateRootTs.length + 1;
        relFile = diag.file.fileName.slice(rootPrefixLen);
      } else {
        relFile = path.posix.basename(diag.file.fileName);
      }
    }
    issues.push({
      severity: "error",
      code: "TYPECHECK_ERROR",
      message: `TS${diag.code}${col !== undefined ? ` (col ${col})` : ""}: ${flatText}`,
      ...(relFile ? { file: relFile } : {}),
      ...(line ? { line } : {}),
    });
  }

  const compareIssues = (a: ValidationIssue, b: ValidationIssue): number =>
    (a.file ?? "").localeCompare(b.file ?? "") ||
    (a.line ?? 0) - (b.line ?? 0) ||
    a.message.localeCompare(b.message);

  const errorIssues = issues.filter((i) => i.severity === "error").sort(compareIssues);
  const warningIssues = issues.filter((i) => i.severity !== "error").sort(compareIssues);
  const ok = errorIssues.length === 0;

  let capped: ValidationIssue[];
  if (errorIssues.length + warningIssues.length <= MAX_REPORTED_ISSUES) {
    capped = [...errorIssues, ...warningIssues];
  } else if (errorIssues.length > MAX_REPORTED_ISSUES) {
    const keptErrors = Math.max(0, MAX_REPORTED_ISSUES - 1);
    const omittedErrors = errorIssues.length - keptErrors;
    capped = [
      ...errorIssues.slice(0, keptErrors),
      {
        severity: "error" as const,
        code: "TYPECHECK_ERROR",
        message:
          warningIssues.length > 0
            ? `Additional ${omittedErrors} TypeScript error(s) and ${warningIssues.length} warning(s) omitted`
            : `Additional ${omittedErrors} TypeScript diagnostic(s) omitted`,
      },
    ];
  } else if (errorIssues.length === MAX_REPORTED_ISSUES) {
    capped = [...errorIssues];
  } else {
    const remainingSlots = MAX_REPORTED_ISSUES - errorIssues.length;
    const keptWarnings = Math.max(0, remainingSlots - 1);
    const omittedWarnings = warningIssues.length - keptWarnings;
    capped = [
      ...errorIssues,
      ...warningIssues.slice(0, keptWarnings),
      {
        severity: "warning" as const,
        code: "TYPECHECK_WARNINGS_OMITTED",
        message: `Additional ${omittedWarnings} warning(s) omitted`,
      },
    ];
  }

  if (resultCache.size >= MAX_RESULT_CACHE) {
    const oldest = resultCache.keys().next().value;
    if (oldest !== undefined) resultCache.delete(oldest);
  }
  resultCache.set(cacheKey, { ok, issues: capped });

  return {
    ok,
    issues: capped.map((i) => ({ ...i })),
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    cached: false,
    tsVersion: toolchain.tsVersion,
    toolchainFingerprint: toolchain.fingerprint,
  };
}
