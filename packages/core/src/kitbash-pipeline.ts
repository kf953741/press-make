import { constants, copyFileSync, existsSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { createAccessorReader } from "./gltf-accessors.js";
import {
  buildBlenderChildEnv,
  discoverBlenderCli,
  runProcessCollect,
  type BlenderSpawnSpec,
} from "./blender-tools.js";
import {
  DEFAULT_MAX_GLB_FILE_BYTES,
  inspectGlbBuffer,
  type GlbBounds,
  type GlbInspectionReport,
} from "./glb.js";
import {
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  isOutsideRoot,
  ensureParentDirsNoSymlink,
  readRegularFileBounded,
  renameWithWindowsRetry,
  resolveWorkspacePath,
  withWorkspaceFileLocks,
} from "./sandbox.js";

const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const MAX_OFFLINE_ART_KIT_BYTES = 8 * 1024 * 1024;
export const KITBASH_RECIPES = ["city-pack", "coastal-pack", "hero-coupe", "landmark-arch"] as const;
export type KitbashRecipe = (typeof KITBASH_RECIPES)[number];

export type OfflineArtKitEntryKind = "hdri" | "pbr-texture" | "model3d";

export interface OfflineArtKitEntry {
  id: string;
  kind: OfflineArtKitEntryKind;
  relativePath: string;
  bytes: number;
  sha256: string;
  format: string;
  license?: string;
  width?: number;
  height?: number;
  materialGroup?: string;
  channel?: string;
  triangles?: number;
  vertices?: number;
  materials?: string[];
  nodes?: string[];
  hasSmoothNormals?: boolean;
  bounds?: GlbBounds;
}

export interface OfflineArtKitManifest {
  schemaVersion: 1;
  generator: string;
  maxBudgetBytes: number;
  totalBytes: number;
  entries: OfflineArtKitEntry[];
}

export interface MaterializeArtKitOptions {
  projectDir: string;
  assetIds: readonly string[];
  artKitDir?: string;
  targetSubdir?: string;
  signal?: AbortSignal;
}

export interface MaterializedArtKitFile {
  id: string;
  kind: OfflineArtKitEntryKind;
  relativePath: string;
  destinationRelPath: string;
  bytes: number;
  sha256: string;
}

export interface MaterializeArtKitResult {
  ok: true;
  artKitDir: string;
  targetSubdir: string;
  copied: MaterializedArtKitFile[];
}

export interface GenerateParametricKitbashOptions {
  recipe: KitbashRecipe;
  seed?: number;
  palette?: string;
  outputPath: string;
  workspaceDir?: string;
  configuredBlenderPath?: string;
  scriptPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional test hook to invoke a controlled helper instead of system Blender. */
  spawnSpec?: BlenderSpawnSpec;
}

export interface GenerateParametricKitbashResult {
  ok: true;
  recipe: KitbashRecipe;
  seed: number;
  palette: string;
  outputPath: string;
  sha256: string;
  fileBytes: number;
  blenderVersion: string | null;
  durationMs: number;
  hasSmoothNormals: boolean;
  inspection: GlbInspectionReport;
}

function hasAsarSegment(candidate: string): boolean {
  return candidate.split(/[\\/]/).some((part) => part.toLowerCase() === "app.asar");
}

function isUnpackedRegularFile(candidate: string | undefined): candidate is string {
  if (!candidate || !path.isAbsolute(candidate) || hasAsarSegment(candidate)) return false;
  if (!existsSync(candidate)) return false;
  try {
    const st = lstatSync(candidate);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isUnpackedArtKitDir(candidate: string | undefined): candidate is string {
  if (!candidate || !path.isAbsolute(candidate) || hasAsarSegment(candidate)) return false;
  if (!existsSync(candidate)) return false;
  try {
    const st = lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    return isUnpackedRegularFile(path.join(candidate, "manifest.json"));
  } catch {
    return false;
  }
}

/**
 * Resolves the bundled offline PressMake Art Kit directory across both monorepo dev
 * and packaged desktop (`Press Make.app` -> `resources/pressmake-runtime/art-kit`).
 */
export function resolveOfflineArtKitDir(configuredDir?: string): string {
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const argvDir = path.dirname(process.argv[1] ?? process.execPath);
  const candidates = [
    configuredDir,
    process.env.PRESSMAKE_ART_KIT_DIR,
    resources ? path.join(resources, "pressmake-runtime", "art-kit") : undefined,
    path.resolve(argvDir, "../art-kit"),
    path.resolve(argvDir, "../pressmake-runtime/art-kit"),
    path.join(CORE_ROOT, "assets", "art-kit"),
  ];
  for (const candidate of candidates) {
    if (isUnpackedArtKitDir(candidate)) return candidate;
  }
  throw new Error("Cannot locate the unpacked PressMake offline art-kit directory (manifest.json missing)");
}

/**
 * Resolves the unpacked `build_kitbash.py` Blender script across monorepo dev and packaged builds.
 */
export function resolveKitbashScriptPath(configuredScriptPath?: string): string {
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const argvDir = path.dirname(process.argv[1] ?? process.execPath);
  const rel = path.join("kitbash", "build_kitbash.py");
  const candidates = [
    configuredScriptPath,
    process.env.PRESSMAKE_KITBASH_SCRIPT,
    resources ? path.join(resources, "pressmake-runtime", rel) : undefined,
    path.resolve(argvDir, "..", rel),
    path.join(CORE_ROOT, "scripts", rel),
  ];
  for (const candidate of candidates) {
    if (isUnpackedRegularFile(candidate)) return candidate;
  }
  throw new Error("Cannot locate the unpacked PressMake kitbash builder script (build_kitbash.py)");
}

/**
 * Inspects a glTF 2.0 binary buffer to verify that every triangle mesh primitive carries
 * a valid `_SMOOTH_NORMAL` (VEC3 FLOAT) vertex attribute matching `POSITION.count`.
 */
export function inspectGlbSmoothNormals(bytes: Buffer, signal?: AbortSignal): boolean {
  if (bytes.length < 28 || bytes.readUInt32LE(0) !== 0x46546c67 || bytes.readUInt32LE(4) !== 2 ||
      bytes.readUInt32LE(8) !== bytes.length) return false;
  const jsonLen = bytes.readUInt32LE(12);
  const binHeader = 20 + jsonLen;
  if (bytes.readUInt32LE(16) !== 0x4e4f534a || binHeader + 8 > bytes.length ||
      bytes.readUInt32LE(binHeader + 4) !== 0x004e4942) return false;
  const binStart = binHeader + 8;
  const binEnd = binStart + bytes.readUInt32LE(binHeader);
  if (binEnd > bytes.length) return false;
  try {
    const doc = JSON.parse(bytes.toString("utf8", 20, binHeader));
    if (!Array.isArray(doc.meshes) || !Array.isArray(doc.accessors) ||
        !Array.isArray(doc.bufferViews) || !Array.isArray(doc.buffers)) return false;
    const readAccessor = createAccessorReader(doc.accessors, doc.bufferViews, doc.buffers, bytes.subarray(binStart, binEnd));
    const validated = new Set<number>();
    let trianglePrimitives = 0;
    for (const mesh of doc.meshes) {
      for (const prim of mesh.primitives) {
        signal?.throwIfAborted();
        if (![4, 5, 6].includes(prim.mode ?? 4)) continue;
        trianglePrimitives++;
        const position = doc.accessors[prim.attributes?.POSITION];
        const index = prim.attributes?._SMOOTH_NORMAL;
        const attr = doc.accessors[index];
        if (!Number.isSafeInteger(index) || !position || !attr || attr.count !== position.count ||
            attr.componentType !== 5126 || attr.normalized) return false;
        if (validated.has(index)) continue;
        const normals = readAccessor(index, "VEC3");
        if (!normals) return false;
        for (let vertex = 0; vertex < normals.count; vertex++) {
          if (vertex % 4096 === 0) signal?.throwIfAborted();
          const length = Math.hypot(normals.read(vertex, 0), normals.read(vertex, 1), normals.read(vertex, 2));
          if (!Number.isFinite(length) || Math.abs(length - 1) > 0.001) return false;
        }
        validated.add(index);
      }
    }
    return trianglePrimitives > 0;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

function validateArtKitManifest(raw: unknown): OfflineArtKitManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid art-kit manifest: expected JSON object");
  }
  const m = raw as Record<string, unknown>;
  if (m.schemaVersion !== 1) {
    throw new Error(`Unsupported art-kit manifest schemaVersion: ${String(m.schemaVersion)}`);
  }
  if (typeof m.generator !== "string" || !m.generator.trim()) {
    throw new Error("Invalid art-kit manifest: missing generator");
  }
  if (
    typeof m.totalBytes !== "number" ||
    !Number.isSafeInteger(m.totalBytes) ||
    m.totalBytes <= 0 ||
    m.totalBytes > MAX_OFFLINE_ART_KIT_BYTES
  ) {
    throw new Error(
      `Invalid art-kit manifest totalBytes (${String(m.totalBytes)}): must be within 1..${MAX_OFFLINE_ART_KIT_BYTES}`,
    );
  }
  if (!Array.isArray(m.entries) || m.entries.length === 0) {
    throw new Error("Invalid art-kit manifest: entries must be a non-empty array");
  }
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  let summedBytes = 0;
  for (const item of m.entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Invalid art-kit manifest entry");
    }
    const e = item as Record<string, unknown>;
    if (typeof e.id !== "string" || !e.id.trim()) {
      throw new Error("Invalid art-kit manifest entry id");
    }
    if (e.kind !== "hdri" && e.kind !== "pbr-texture" && e.kind !== "model3d") {
      throw new Error(`Invalid art-kit entry kind for ${e.id}: ${String(e.kind)}`);
    }
    if (typeof e.relativePath !== "string") {
      throw new Error(`Invalid art-kit entry relativePath for ${e.id}`);
    }
    const safeRel = assertSafeRelativePosixPath(e.relativePath);
    if (safeRel !== e.relativePath) {
      throw new Error(`Non-normalized relativePath in art-kit manifest: ${e.relativePath}`);
    }
    if (typeof e.bytes !== "number" || !Number.isSafeInteger(e.bytes) || e.bytes <= 0) {
      throw new Error(`Invalid byte size in art-kit manifest for ${e.id}`);
    }
    if (typeof e.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(e.sha256)) {
      throw new Error(`Invalid sha256 in art-kit manifest for ${e.id}`);
    }
    const foldedPath = safeRel.toLowerCase();
    if (seenIds.has(e.id) || seenPaths.has(foldedPath)) {
      throw new Error(`Duplicate art-kit manifest id/path: ${e.id} (${safeRel})`);
    }
    seenIds.add(e.id);
    seenPaths.add(foldedPath);
    summedBytes += e.bytes;
  }
  if (summedBytes !== m.totalBytes) {
    throw new Error(`Art-kit manifest totalBytes mismatch: declared ${m.totalBytes}, summed ${summedBytes}`);
  }
  return m as unknown as OfflineArtKitManifest;
}

/**
 * Loads and validates the offline PressMake Art Kit `manifest.json`.
 */
export async function loadOfflineArtKitManifest(opts?: {
  artKitDir?: string;
  signal?: AbortSignal;
}): Promise<{ artKitDir: string; manifest: OfflineArtKitManifest }> {
  const configured = opts?.artKitDir ?? resolveOfflineArtKitDir();
  if (hasAsarSegment(configured)) throw new Error("Offline art-kit must be unpacked");
  await assertNoSymlinkPath(configured, { leaf: "directory" });
  const artKitDir = await realpath(configured);
  const manifestPath = await resolveWorkspacePath(artKitDir, "manifest.json");
  const raw = await readRegularFileBounded(manifestPath, 512 * 1024, opts?.signal);
  const manifest = validateArtKitManifest(JSON.parse(raw.toString("utf8")));
  return { artKitDir, manifest };
}

async function readVerifiedArtKitEntry(artKitDir: string, entry: OfflineArtKitEntry, signal?: AbortSignal): Promise<Buffer> {
  const source = await resolveWorkspacePath(artKitDir, entry.relativePath);
  const bytes = await readRegularFileBounded(source, MAX_OFFLINE_ART_KIT_BYTES, signal);
  const actualHash = sha256Hex(bytes);
  if (bytes.length !== entry.bytes || actualHash !== entry.sha256) {
    throw new Error(
      `Offline art-kit integrity check failed for ${entry.id}: expected sha256=${entry.sha256} (${entry.bytes}B), got ${actualHash} (${bytes.length}B)`,
    );
  }
  return bytes;
}

export async function verifyOfflineArtKit(artKitDir: string, signal?: AbortSignal): Promise<OfflineArtKitManifest> {
  const loaded = await loadOfflineArtKitManifest({ artKitDir, ...(signal ? { signal } : {}) });
  for (const entry of loaded.manifest.entries) {
    await readVerifiedArtKitEntry(loaded.artKitDir, entry, signal);
  }
  return loaded.manifest;
}

function captureDirectoryIdentity(dir: string, root: string) {
  assertNoSymlinkPathSync(dir, { leaf: "directory" });
  const canonical = realpathSync(dir);
  if (isOutsideRoot(path.relative(root, canonical))) throw new Error(`Asset destination is outside the workspace: ${dir}`);
  const { dev, ino } = lstatSync(dir, { bigint: true });
  return () => {
    assertNoSymlinkPathSync(dir, { leaf: "directory" });
    const current = lstatSync(dir, { bigint: true });
    if (realpathSync(dir) !== canonical || current.dev !== dev || current.ino !== ino) {
      throw new Error(`Asset destination directory changed: ${dir}`);
    }
  };
}

async function publishAssetFiles(
  root: string, files: readonly { relative: string; bytes: Buffer }[], signal?: AbortSignal,
): Promise<void> {
  const checkRoot = captureDirectoryIdentity(root, root);
  const staged: Array<{
    destination: string;
    next: string;
    backup?: string;
    checkDestination: () => void;
    checkOriginal: () => void;
    published: boolean;
  }> = [];
  const createdParents: string[] = [];
  const stageDir = await mkdtemp(path.join(root, ".pm-assets-"));
  const checkStage = captureDirectoryIdentity(stageDir, root);
  let preserveBackups = false;
  try {
    for (const [index, file] of files.entries()) {
      signal?.throwIfAborted();
      const destination = path.resolve(root, file.relative);
      if (destination === root || isOutsideRoot(path.relative(root, destination))) {
        throw new Error(`Asset destination is outside the workspace: ${file.relative}`);
      }
      const next = path.join(stageDir, `${index}.next`);
      checkStage();
      await writeFile(next, file.bytes, { flag: "wx", mode: 0o644, signal });

      checkRoot();
      const parent = await ensureParentDirsNoSymlink(root, file.relative.split("/"), createdParents);
      const checkParent = captureDirectoryIdentity(parent, root);
      checkRoot();
      checkStage();
      assertNoSymlinkPathSync(destination, { leaf: "file", allowMissing: true });
      const original = lstatSync(destination, { bigint: true, throwIfNoEntry: false });
      const backup = original ? path.join(stageDir, `${index}.previous`) : undefined;
      if (backup) copyFileSync(destination, backup, constants.COPYFILE_EXCL);
      const checkDestination = () => {
        checkRoot();
        checkParent();
        assertNoSymlinkPathSync(destination, { leaf: "file", allowMissing: true });
      };
      staged.push({
        destination, next, ...(backup ? { backup } : {}), published: false, checkDestination,
        checkOriginal: () => {
          checkDestination();
          const current = lstatSync(destination, { bigint: true, throwIfNoEntry: false });
          if (current?.dev !== original?.dev || current?.ino !== original?.ino ||
              current?.size !== original?.size || current?.mtimeNs !== original?.mtimeNs) {
            throw new Error(`Asset destination changed during publication: ${destination}`);
          }
        },
      });
    }
    for (const entry of staged) {
      await renameWithWindowsRetry(entry.next, entry.destination, signal, () => {
        checkStage();
        assertNoSymlinkPathSync(entry.next, { leaf: "file" });
        entry.checkOriginal();
      });
      entry.published = true;
    }
    signal?.throwIfAborted();
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const entry of staged.reverse()) {
      if (!entry.published) continue;
      try {
        if (entry.backup) {
          const backup = entry.backup;
          await renameWithWindowsRetry(backup, entry.destination, undefined, () => {
            checkStage();
            assertNoSymlinkPathSync(backup, { leaf: "file" });
            entry.checkDestination();
          });
        } else {
          entry.checkDestination();
          unlinkSync(entry.destination);
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    for (const dir of createdParents.reverse()) {
      try {
        checkRoot();
        assertNoSymlinkPathSync(dir, { leaf: "directory" });
        await rmdir(dir);
      } catch { /* A concurrent operation can keep a directory in use. */ }
    }
    if (rollbackErrors.length) {
      preserveBackups = true;
      throw new AggregateError([error, ...rollbackErrors], `Asset publication rollback failed; recovery files are in ${stageDir}`);
    }
    throw error;
  } finally {
    if (!preserveBackups) {
      checkStage();
      await rm(stageDir, { recursive: true, force: true });
    }
  }
}

function assertSafeAssetLookupToken(token: string): string {
  if (
    typeof token !== "string" ||
    !token.trim() ||
    token.includes("\0") ||
    token.includes("\\") ||
    token.startsWith("/") ||
    /^[a-zA-Z]:/.test(token)
  ) {
    throw new Error(`Invalid art-kit assetId (possible path traversal): ${String(token)}`);
  }
  const segments = token.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`Invalid art-kit assetId (traversal segment forbidden): ${token}`);
  }
  return token;
}

/**
 * Securely copies ONLY requested verified files from the offline PressMake Art Kit
 * into `<projectDir>/<targetSubdir>/...` (default `assets/art-kit`) with strict
 * path-traversal guards and SHA-256 verification. Works 100% offline with zero Blender dependency.
 */
export async function materializeArtKitFiles(
  options: MaterializeArtKitOptions,
): Promise<MaterializeArtKitResult> {
  options.signal?.throwIfAborted();
  if (!Array.isArray(options.assetIds) || options.assetIds.length === 0) {
    throw new Error("materializeArtKitFiles requires at least one assetId");
  }
  const targetSubdir = assertSafeRelativePosixPath(options.targetSubdir ?? "assets/art-kit");
  const { artKitDir, manifest } = await loadOfflineArtKitManifest({
    ...(options.artKitDir ? { artKitDir: options.artKitDir } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  const byId = new Map<string, OfflineArtKitEntry>();
  const byRel = new Map<string, OfflineArtKitEntry>();
  for (const entry of manifest.entries) {
    byId.set(entry.id, entry);
    byRel.set(entry.relativePath, entry);
  }

  const selected: OfflineArtKitEntry[] = [];
  const dedup = new Set<string>();
  for (const rawId of options.assetIds) {
    const token = assertSafeAssetLookupToken(rawId);
    const entry = byId.get(token) ?? byRel.get(token);
    if (!entry) {
      throw new Error(`Unknown offline art-kit assetId: ${token}`);
    }
    if (!dedup.has(entry.id)) {
      dedup.add(entry.id);
      selected.push(entry);
    }
  }

  const projectRoot = await realpath(options.projectDir);
  await assertNoSymlinkPath(projectRoot, { leaf: "directory" });

  const stagedPayloads: Array<{ entry: OfflineArtKitEntry; relative: string; bytes: Buffer }> = [];
  for (const entry of selected) {
    options.signal?.throwIfAborted();
    const bytes = await readVerifiedArtKitEntry(artKitDir, entry, options.signal);
    const relative = assertSafeRelativePosixPath(`${targetSubdir}/${entry.relativePath}`);
    await resolveWorkspacePath(projectRoot, relative, { allowMissingLeaf: true });
    stagedPayloads.push({ entry, relative, bytes });
  }

  await withWorkspaceFileLocks(projectRoot, stagedPayloads.map(file => file.relative),
    () => publishAssetFiles(projectRoot, stagedPayloads, options.signal));

  return {
    ok: true,
    artKitDir,
    targetSubdir,
    copied: stagedPayloads.map(({ entry, relative: destinationRelPath }) => ({
      id: entry.id,
      kind: entry.kind,
      relativePath: entry.relativePath,
      destinationRelPath,
      bytes: entry.bytes,
      sha256: entry.sha256,
    })),
  };
}

/**
 * Generates a parametric kitbash GLB using local Blender 4.0+/5.2+ via `build_kitbash.py`,
 * validates glTF 2.0 self-containment & baked `_SMOOTH_NORMAL`, and atomically publishes it.
 */
export async function generateParametricKitbash(
  options: GenerateParametricKitbashOptions,
): Promise<GenerateParametricKitbashResult> {
  const startedAt = Date.now();
  options.signal?.throwIfAborted();

  if (!KITBASH_RECIPES.includes(options.recipe)) {
    throw new Error(`Unsupported kitbash recipe "${String(options.recipe)}" (expected ${KITBASH_RECIPES.join(" | ")})`);
  }
  const seed = options.seed ?? 1;
  if (!Number.isSafeInteger(seed)) {
    throw new Error(`Kitbash seed must be a safe integer (got ${String(options.seed)})`);
  }
  const palette = (options.palette ?? "default").trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(palette)) {
    throw new Error(`Invalid kitbash palette slug: "${palette}"`);
  }
  if (!options.outputPath || !options.outputPath.trim().toLowerCase().endsWith(".glb")) {
    throw new Error(`Kitbash outputPath must end with .glb (got "${String(options.outputPath)}")`);
  }

  let resolvedOutput: string;
  let canonicalWs: string | null = null;
  let relOut: string | null = null;

  if (options.workspaceDir) {
    canonicalWs = await realpath(options.workspaceDir);
    await assertNoSymlinkPath(canonicalWs, { leaf: "directory" });
    relOut = assertSafeRelativePosixPath(options.outputPath.trim());
    resolvedOutput = await resolveWorkspacePath(canonicalWs, relOut, { allowMissingLeaf: true });
    await assertNoSymlinkPath(resolvedOutput, { leaf: "file", allowMissing: true });
  } else {
    resolvedOutput = path.resolve(options.outputPath.trim());
    await assertNoSymlinkPath(resolvedOutput, { leaf: "file", allowMissing: true });
  }

  const blender = options.spawnSpec
    ? { found: true, compatible: true, realPath: options.spawnSpec.command, version: "test-helper", diagnostic: null }
    : await discoverBlenderCli({
        ...(options.configuredBlenderPath ? { configuredPath: options.configuredBlenderPath } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
  if (!blender.found || !blender.compatible || !blender.realPath) {
    throw new Error(blender.diagnostic ?? "Blender 4.0+ CLI is required for parametric kitbash generation");
  }

  const scriptPath = resolveKitbashScriptPath(options.scriptPath);
  const tempDir = await mkdtemp(path.join(await realpath(os.tmpdir()), "pm-kitbash-"));
  const tempOut = path.join(tempDir, "kitbash.glb");

  try {
    const baseArgs = options.spawnSpec?.args ?? [
      "--background",
      "--factory-startup",
      "--disable-autoexec",
      "--python-exit-code",
      "1",
      "--python",
      scriptPath,
    ];
    const runArgs = [
      ...baseArgs,
      "--",
      "--recipe",
      options.recipe,
      "--seed",
      String(seed),
      "--palette",
      palette,
      "--output",
      tempOut,
    ];
    const res = await runProcessCollect(blender.realPath, runArgs, {
      cwd: tempDir,
      env: buildBlenderChildEnv(),
      timeoutMs: Math.max(5_000, Math.min(300_000, options.timeoutMs ?? 120_000)),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (res.aborted) {
      const err = new Error("Parametric kitbash generation cancelled");
      err.name = "AbortError";
      throw err;
    }
    if (res.timedOut) {
      throw new Error("Parametric kitbash generation timed out");
    }
    if (res.code !== 0) {
      throw new Error(
        `Blender kitbash builder exited with code ${res.code}: ${(res.stderr || res.stdout).slice(-1200)}`,
      );
    }

    options.signal?.throwIfAborted();
    const bytes = await readRegularFileBounded(tempOut, DEFAULT_MAX_GLB_FILE_BYTES, options.signal);
    const inspection = inspectGlbBuffer(bytes, options.signal ? { signal: options.signal } : undefined);
    if (!inspection.valid || !inspection.selfContained) {
      throw new Error("Generated kitbash GLB must be valid and self-contained");
    }
    if (!inspectGlbSmoothNormals(bytes, options.signal)) {
      throw new Error("Generated kitbash GLB is missing valid unit-length _SMOOTH_NORMAL attributes");
    }
    const sha256 = sha256Hex(bytes);

    if (!canonicalWs || !relOut) {
      const parent = path.dirname(resolvedOutput);
      await assertNoSymlinkPath(resolvedOutput, { leaf: "file", allowMissing: true });
      await mkdir(parent, { recursive: true });
      await assertNoSymlinkPath(resolvedOutput, { leaf: "file", allowMissing: true });
      canonicalWs = await realpath(parent);
      relOut = path.basename(resolvedOutput);
    }
    const root = canonicalWs;
    const relative = relOut;
    await withWorkspaceFileLocks(root, [relative],
      () => publishAssetFiles(root, [{ relative, bytes }], options.signal));

    return {
      ok: true,
      recipe: options.recipe,
      seed,
      palette,
      outputPath: options.workspaceDir ? relative : resolvedOutput,
      sha256,
      fileBytes: bytes.length,
      blenderVersion: blender.version,
      durationMs: Date.now() - startedAt,
      hasSmoothNormals: true,
      inspection,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
