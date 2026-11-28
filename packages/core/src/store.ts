import { constants as fsConstants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  ArtifactManifestSchema,
  assertSafeRelativePosixPath,
  canonicalJson,
  inferArtifactContentType,
  isValidSha256Hex,
  type ArtifactFileEntry,
  type ArtifactManifest,
  type BuiltArtifact,
  type PlaytestEvidence,
  type ServingProfile,
} from "@pressmake/protocol";
import {
  normalizeAndHashManifest,
  sha256Hex,
  verifyBuiltArtifactOnDisk,
} from "@pressmake/protocol/node";
import {
  SandboxViolationError,
  assertLocalNonNetworkRoot,
  assertNoSymlinkPath,
  clearTrackedWorkspaceFiles,
  createRestrictedWorkspaceOps,
  isForbiddenWorkspaceSegment,
} from "./sandbox.js";

const IGNORED_SOURCE_DIRS_LOWER = new Set([".git", ".pressmake", "node_modules", "dist", "build", "out"]);
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

interface SourceSnapshotManifest {
  schemaVersion: 1;
  files: Array<{ path: string; sha256Hex: string; bytes: number }>;
}

export function inferContentType(filePath: string): string {
  return inferArtifactContentType(filePath);
}

// Only tolerate explicit unsupported-dir-fsync errnos; NEVER swallow EPERM/EACCES/EIO!
const UNSUPPORTED_DIR_FSYNC_CODES = new Set([
  "EINVAL",
  "EISDIR",
  "EBADF",
  "EROFS",
  "ENOTSUP",
  "ENOSYS",
]);

async function syncDir(dirPath: string): Promise<void> {
  // Windows NTFS FlushFileBuffers does not support read-only directory handles opened via libuv.
  // On win32, individual file fsync + atomic same-volume rename + startup reference verification
  // provide process-crash safety; on POSIX (macOS/Linux) NEVER swallow EPERM/EACCES/EIO!
  if (process.platform === "win32") {
    return;
  }
  try {
    const fh = await open(dirPath, fsConstants.O_RDONLY);
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code && UNSUPPORTED_DIR_FSYNC_CODES.has(code)) {
      return;
    }
    throw err;
  }
}

async function syncDirTree(rootDir: string): Promise<void> {
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await syncDirTree(path.join(rootDir, entry.name));
    }
  }
  await syncDir(rootDir);
}

async function renameWithWindowsBackoff(src: string, dest: string): Promise<void> {
  const maxAttempts = process.platform === "win32" ? 5 : 1;
  let delayMs = 20;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const retryable =
        process.platform === "win32" &&
        (code === "EPERM" || code === "EACCES" || code === "EBUSY");
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, delayMs));
      delayMs *= 2;
    }
  }
}

async function writeFileDurable(filePath: string, data: Uint8Array | string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const fh = await open(filePath, "w");
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function writeFileAtomicDurable(filePath: string, data: Uint8Array | string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${randomUUID()}`);
  try {
    await writeFileDurable(tmp, data);
    await renameWithWindowsBackoff(tmp, filePath);
    await syncDir(dir);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function collectTrackedFilesStrict(
  rootDir: string,
  skipIgnored: boolean,
  rejectSymlinks: boolean,
): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      if (skipIgnored && depth === 0 && IGNORED_SOURCE_DIRS_LOWER.has(lower)) {
        continue;
      }
      if (skipIgnored && isForbiddenWorkspaceSegment(entry.name, depth === 0)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        if (rejectSymlinks) {
          throw new SandboxViolationError(`Symlink forbidden inside tracked tree: ${full}`);
        }
        continue;
      }
      if (st.isDirectory()) {
        await walk(full, depth + 1);
      } else if (st.isFile()) {
        const rel = path.relative(rootDir, full).split(path.sep).join("/");
        assertSafeRelativePosixPath(rel);
        results.push(rel);
      }
    }
  }
  await walk(rootDir, 0);
  return results.sort();
}

// Tracked tree cleanup delegated to shared hardened `clearTrackedWorkspaceFiles` in sandbox.ts

/**
 * Local content-addressed store for immutable source snapshots, sealed artifacts, and playtest evidence.
 * Guarantees:
 * - Same-volume temp directory write + file/dir `fsync` + atomic `rename` publish (never exposes half-written objects)
 * - Never overwrites an already-sealed digest; validates manifest & actual disk bytes on reuse
 * - Sealing metadata lives outside user file trees (`sealed.json` / `source-manifest.json` siblings of `tree/` & `files/`)
 */
export class LocalCasStore {
  readonly storeRoot: string;
  private canonicalStoreRoot?: string;
  readonly sourcesDir: string;
  readonly artifactsDir: string;
  readonly evidenceDir: string;
  readonly stagingDir: string;
  readonly candidatesDir: string;
  readonly locksDir: string;

  constructor(storeRoot: string) {
    assertLocalNonNetworkRoot(storeRoot);
    this.storeRoot = path.resolve(storeRoot);
    this.sourcesDir = path.join(this.storeRoot, "sources");
    this.artifactsDir = path.join(this.storeRoot, "artifacts");
    this.evidenceDir = path.join(this.storeRoot, "evidence");
    this.stagingDir = path.join(this.storeRoot, "staging");
    this.candidatesDir = path.join(this.storeRoot, "candidates");
    this.locksDir = path.join(this.storeRoot, "locks");
  }

  async init(): Promise<void> {
    await assertNoSymlinkPath(this.storeRoot, { leaf: "directory", allowMissing: true });
    await mkdir(this.storeRoot, { recursive: true });
    await assertNoSymlinkPath(this.storeRoot, { leaf: "directory" });
    this.canonicalStoreRoot = await realpath(this.storeRoot);
    assertLocalNonNetworkRoot(this.canonicalStoreRoot);
    await Promise.all(
      [this.sourcesDir, this.artifactsDir, this.evidenceDir, this.stagingDir, this.candidatesDir, this.locksDir]
        .map(async (dir) => {
          const safe = await this.checkStorePath(dir, "directory", true);
          await mkdir(safe, { recursive: true });
          await assertNoSymlinkPath(safe, { leaf: "directory" });
        }),
    );
  }

  private async checkStorePath(
    target: string,
    leaf: "file" | "directory",
    allowMissing = false,
  ): Promise<string> {
    const rel = path.relative(this.storeRoot, target);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new SandboxViolationError(`Path escapes CAS store root: ${target}`);
    }
    const canonical = path.join(this.canonicalStoreRoot ?? this.storeRoot, rel);
    await assertNoSymlinkPath(canonical, { leaf, allowMissing });
    return canonical;
  }

  /**
   * Computes canonical sourceRev digest of a directory without writing to CAS,
   * used to verify staging immutability across validate -> build (P0-3)!
   */
  async computeSourceDigest(workspaceDir: string): Promise<string> {
    const relFiles = await collectTrackedFilesStrict(workspaceDir, true, true);
    const index: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
    for (const rel of relFiles) {
      const fh = await open(path.join(workspaceDir, rel), fsConstants.O_RDONLY | O_NOFOLLOW);
      try {
        const buf = await fh.readFile();
        index.push({ path: rel, sha256Hex: sha256Hex(buf), bytes: buf.byteLength });
      } finally {
        await fh.close();
      }
    }
    return sha256Hex(canonicalJson({ schemaVersion: 1, files: index }));
  }

  /**
   * Verifies that a build staging directory matches `expectedSourceRev` byte-for-byte!
   */
  async verifyWorkspaceMatchesSourceRev(
    workspaceDir: string,
    expectedSourceRev: string,
  ): Promise<void> {
    const actual = await this.computeSourceDigest(workspaceDir);
    if (actual !== expectedSourceRev) {
      throw new Error(
        `Staging directory mutated during validate/build: actual=${actual}, expected=${expectedSourceRev}`,
      );
    }
  }

  /**
   * Snapshots tracked workspace source files into an immutable content-addressed directory
   * keyed by `sourceRev` via atomic same-volume `tmpDir -> fsync -> rename`.
   */
  async snapshotSource(workspaceDir: string): Promise<{ sourceRev: string; fileCount: number }> {
    const relFiles = await collectTrackedFilesStrict(workspaceDir, true, true);
    const index: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
    const contents = new Map<string, Buffer>();

    for (const rel of relFiles) {
      const fh = await open(path.join(workspaceDir, rel), fsConstants.O_RDONLY | O_NOFOLLOW);
      try {
        const buf = await fh.readFile();
        contents.set(rel, buf);
        index.push({ path: rel, sha256Hex: sha256Hex(buf), bytes: buf.byteLength });
      } finally {
        await fh.close();
      }
    }

    const manifestObj: SourceSnapshotManifest = { schemaVersion: 1, files: index };
    const manifestBytes = Buffer.from(canonicalJson(manifestObj), "utf8");
    const sourceRev = sha256Hex(manifestBytes);
    const destDir = await this.checkStorePath(path.join(this.sourcesDir, sourceRev), "directory", true);

    const sourcesDir = path.dirname(destDir);

    // If destination already exists, verify integrity AND ensure parent directory is durably synced!
    if (await this.exists(destDir)) {
      await this.verifySealedSource(sourceRev);
      await syncDir(sourcesDir);
      return { sourceRev, fileCount: relFiles.length };
    }

    await mkdir(sourcesDir, { recursive: true });
    const tmpDir = path.join(sourcesDir, `.tmp-src-${randomUUID()}`);
    const treeDir = path.join(tmpDir, "tree");
    try {
      await mkdir(treeDir, { recursive: true });
      for (const [rel, buf] of contents) {
        await writeFileDurable(path.join(treeDir, rel), buf);
      }
      await writeFileDurable(path.join(tmpDir, "source-manifest.json"), manifestBytes);
      await writeFileDurable(
        path.join(tmpDir, "sealed.json"),
        canonicalJson({ schemaVersion: 1, sourceRev }),
      );
      await syncDirTree(tmpDir);

      const maxPublishAttempts = process.platform === "win32" ? 5 : 1;
      let publishDelayMs = 25;
      for (let attempt = 1; attempt <= maxPublishAttempts; attempt++) {
        try {
          await rename(tmpDir, destDir);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (
            (code === "EEXIST" ||
              code === "ENOTEMPTY" ||
              code === "EPERM" ||
              code === "EACCES" ||
              code === "EBUSY") &&
            (await this.exists(destDir))
          ) {
            await rm(tmpDir, { recursive: true, force: true });
            await this.verifySealedSource(sourceRev);
            break;
          }
          const retryableWinLock =
            process.platform === "win32" &&
            (code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
            attempt < maxPublishAttempts;
          if (retryableWinLock) {
            await new Promise((r) => setTimeout(r, publishDelayMs));
            publishDelayMs *= 2;
            continue;
          }
          throw err;
        }
      }
      await syncDir(sourcesDir);
    } catch (err) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    return { sourceRev, fileCount: relFiles.length };
  }

  /**
   * Verifies every file byte, manifest hash, and exact file set of a sealed source snapshot.
   */
  async verifySealedSource(sourceRev: string): Promise<SourceSnapshotManifest> {
    if (!isValidSha256Hex(sourceRev)) throw new Error(`Invalid source revision digest: ${sourceRev}`);
    const srcDir = path.join(this.sourcesDir, sourceRev);
    const treeDir = path.join(srcDir, "tree");
    const sealedPath = await this.checkStorePath(path.join(srcDir, "sealed.json"), "file");
    const sealedRaw = await readFile(sealedPath, "utf8");
    const sealed = JSON.parse(sealedRaw) as { schemaVersion?: number; sourceRev?: string };
    if (sealed.schemaVersion !== 1 || sealed.sourceRev !== sourceRev) {
      throw new Error(`Corrupted sealed.json for sourceRev ${sourceRev}`);
    }

    const manifestPath = await this.checkStorePath(path.join(srcDir, "source-manifest.json"), "file");
    const manifestRaw = await readFile(manifestPath, "utf8");
    const manifest = JSON.parse(manifestRaw) as SourceSnapshotManifest;
    if (sha256Hex(canonicalJson(manifest)) !== sourceRev) {
      throw new Error(`Source manifest digest mismatch for sourceRev ${sourceRev}`);
    }

    const safeTree = await this.checkStorePath(treeDir, "directory");
    const diskFiles = await collectTrackedFilesStrict(safeTree, false, true);
    if (diskFiles.length !== manifest.files.length) {
      throw new Error(
        `Source snapshot file count mismatch for ${sourceRev}: disk=${diskFiles.length}, manifest=${manifest.files.length}`,
      );
    }

    const diskSet = new Set(diskFiles);
    for (const entry of manifest.files) {
      if (!diskSet.has(entry.path)) {
        throw new Error(`Source snapshot missing file ${entry.path} in ${sourceRev}`);
      }
      const buf = await readFile(await this.checkStorePath(path.join(treeDir, entry.path), "file"));
      if (buf.byteLength !== entry.bytes || sha256Hex(buf) !== entry.sha256Hex) {
        throw new Error(`Source snapshot integrity mismatch for ${entry.path} in ${sourceRev}`);
      }
    }

    return manifest;
  }

  /**
   * Safely reads a single UTF-8 file from a verified sealed `sourceRev` snapshot (or returns null if absent).
   */
  async readSourceFile(sourceRev: string, relPath: string): Promise<string | null> {
    const safe = assertSafeRelativePosixPath(relPath);
    const manifest = await this.verifySealedSource(sourceRev);
    if (!manifest.files.some((f) => f.path === safe)) {
      return null;
    }
    const file = await this.checkStorePath(path.join(this.sourcesDir, sourceRev, "tree", safe), "file");
    return readFile(file, "utf8");
  }

  /**
   * Restores a workspace directory to match a previously sealed `sourceRev` cleanly:
   * - Verifies complete sealed snapshot integrity BEFORE touching workspace
   * - Cleans stale tracked files AND stale/conflicting tracked directories while preserving ignored dirs
   * - Writes all restored files through the hardened symlink-free `createRestrictedWorkspaceOps` boundary
   */
  async restoreSource(sourceRev: string, targetWorkspaceDir: string): Promise<void> {
    const manifest = await this.verifySealedSource(sourceRev);
    const treeDir = path.join(this.sourcesDir, sourceRev, "tree");

    // Pre-read & verify all bytes in memory before mutating targetWorkspaceDir
    const payload = new Map<string, Buffer>();
    for (const entry of manifest.files) {
      assertSafeRelativePosixPath(entry.path);
      const buf = await readFile(await this.checkStorePath(path.join(treeDir, entry.path), "file"));
      if (buf.byteLength !== entry.bytes || sha256Hex(buf) !== entry.sha256Hex) {
        throw new Error(`Snapshot verification failed before restore: ${entry.path}`);
      }
      payload.set(entry.path, buf);
    }

    await mkdir(targetWorkspaceDir, { recursive: true });
    await clearTrackedWorkspaceFiles(targetWorkspaceDir, IGNORED_SOURCE_DIRS_LOWER);

    const ops = createRestrictedWorkspaceOps(targetWorkspaceDir, {
      maxFileBytes: 64 * 1024 * 1024,
    });
    for (const [rel, buf] of payload) {
      await ops.writeBytes(rel, buf);
    }
  }

  /**
   * Creates an isolated build staging directory directly from an immutable sealed `sourceRev`
   * so the tested artifact is guaranteed 100% derived from the committed `sourceRev`.
   */
  async createIsolatedStagingFromSourceRev(sourceRev: string): Promise<{
    stagingWorkspace: string;
    stagingOutDir: string;
    cleanup: () => Promise<void>;
  }> {
    const manifest = await this.verifySealedSource(sourceRev);
    const treeDir = path.join(this.sourcesDir, sourceRev, "tree");

    const id = randomUUID();
    const base = await this.checkStorePath(path.join(this.stagingDir, `build-${id}`), "directory", true);
    const stagingWorkspace = path.join(base, "work");
    const stagingOutDir = path.join(base, "out");
    await mkdir(stagingWorkspace, { recursive: true });
    await mkdir(stagingOutDir, { recursive: true });

    for (const entry of manifest.files) {
      const dest = path.join(stagingWorkspace, entry.path);
      await mkdir(path.dirname(dest), { recursive: true });
      const src = await this.checkStorePath(path.join(treeDir, entry.path), "file");
      await copyFile(src, dest);
    }

    return {
      stagingWorkspace,
      stagingOutDir,
      cleanup: async () => {
        await rm(base, { recursive: true, force: true });
      },
    };
  }

  /**
   * Creates an isolated staging copy directly from a live workspace (convenience helper for CLI builds).
   */
  async createIsolatedStaging(workspaceDir: string): Promise<{
    stagingWorkspace: string;
    stagingOutDir: string;
    cleanup: () => Promise<void>;
  }> {
    const { sourceRev } = await this.snapshotSource(workspaceDir);
    return this.createIsolatedStagingFromSourceRev(sourceRev);
  }

  /**
   * Builds a normalized ArtifactManifest from a build output directory and atomically seals
   * all files into `artifacts/<digest>/` via same-volume `tmpDir -> fsync -> rename`.
   */
  async sealBuiltOutput(params: {
    rawOutDir: string;
    engineId: string;
    entry: string;
    servingProfile: ServingProfile;
    durationMs: number;
    warnings?: string[];
    /** When supplied, strictly binds sealed artifact bytes to the digest computed by the engine builder. */
    expectedArtifactDigestHex?: string;
  }): Promise<BuiltArtifact> {
    const relFiles = await collectTrackedFilesStrict(params.rawOutDir, false, true);
    const files: ArtifactFileEntry[] = [];
    const fileBuffers = new Map<string, Buffer>();
    let totalBytes = 0;

    for (const rel of relFiles) {
      const buf = await readFile(path.join(params.rawOutDir, rel));
      fileBuffers.set(rel, buf);
      totalBytes += buf.byteLength;
      files.push({
        path: rel,
        bytes: buf.byteLength,
        sha256Hex: sha256Hex(buf),
        contentType: inferContentType(rel),
      });
    }

    const { canonicalManifest, canonicalBytes, artifactDigestHex, artifactDigestLabel } =
      normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: params.engineId,
        entry: params.entry,
        servingProfile: params.servingProfile,
        files,
        totalBytes,
      });

    if (
      params.expectedArtifactDigestHex !== undefined &&
      artifactDigestHex !== params.expectedArtifactDigestHex
    ) {
      throw new Error(
        `Built output modified before CAS sealing: computed digest ${artifactDigestHex} !== builder digest ${params.expectedArtifactDigestHex}`,
      );
    }

    const sealedDir = await this.checkStorePath(path.join(this.artifactsDir, artifactDigestHex), "directory", true);
    const artifactsDir = path.dirname(sealedDir);
    const filesSubDir = path.join(sealedDir, "files");

    if (await this.exists(sealedDir)) {
      await this.verifySealedArtifact(artifactDigestHex);
      await syncDir(artifactsDir);
      return {
        manifest: canonicalManifest,
        artifactDigestHex,
        artifactDigestLabel,
        outDir: filesSubDir,
        durationMs: params.durationMs,
        warnings: params.warnings ?? [],
      };
    }

    await mkdir(artifactsDir, { recursive: true });
    const tmpDir = path.join(artifactsDir, `.tmp-art-${randomUUID()}`);
    const tmpFilesDir = path.join(tmpDir, "files");
    try {
      await mkdir(tmpFilesDir, { recursive: true });
      for (const [rel, buf] of fileBuffers) {
        await writeFileDurable(path.join(tmpFilesDir, rel), buf);
      }
      await writeFileDurable(path.join(tmpDir, "manifest.json"), canonicalBytes);
      await writeFileDurable(
        path.join(tmpDir, "sealed.json"),
        canonicalJson({ schemaVersion: 1, artifactDigestHex }),
      );
      await syncDirTree(tmpDir);

      const maxPublishAttempts = process.platform === "win32" ? 5 : 1;
      let publishDelayMs = 25;
      for (let attempt = 1; attempt <= maxPublishAttempts; attempt++) {
        try {
          await rename(tmpDir, sealedDir);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (
            (code === "EEXIST" ||
              code === "ENOTEMPTY" ||
              code === "EPERM" ||
              code === "EACCES" ||
              code === "EBUSY") &&
            (await this.exists(sealedDir))
          ) {
            await rm(tmpDir, { recursive: true, force: true });
            await this.verifySealedArtifact(artifactDigestHex);
            break;
          }
          const retryableWinLock =
            process.platform === "win32" &&
            (code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
            attempt < maxPublishAttempts;
          if (retryableWinLock) {
            await new Promise((r) => setTimeout(r, publishDelayMs));
            publishDelayMs *= 2;
            continue;
          }
          throw err;
        }
      }
      await syncDir(artifactsDir);
    } catch (err) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    return {
      manifest: canonicalManifest,
      artifactDigestHex,
      artifactDigestLabel,
      outDir: filesSubDir,
      durationMs: params.durationMs,
      warnings: params.warnings ?? [],
    };
  }

  /**
   * Re-verifies manifest digest, Base32 label, exact file set, byte sizes, and hashes via
   * `@pressmake/protocol/node`'s authoritative `verifyBuiltArtifactOnDisk`.
   */
  async verifySealedArtifact(artifactDigestHex: string): Promise<{
    ok: true;
    manifest: ArtifactManifest;
    filesDir: string;
  }> {
    if (!isValidSha256Hex(artifactDigestHex)) throw new Error(`Invalid artifact digest: ${artifactDigestHex}`);
    const sealedDir = path.join(this.artifactsDir, artifactDigestHex);
    const sealedPath = await this.checkStorePath(path.join(sealedDir, "sealed.json"), "file");
    const sealedRaw = await readFile(sealedPath, "utf8");
    const sealed = JSON.parse(sealedRaw) as { schemaVersion?: number; artifactDigestHex?: string };
    if (sealed.schemaVersion !== 1 || sealed.artifactDigestHex !== artifactDigestHex) {
      throw new Error(`Corrupted sealed.json for artifact ${artifactDigestHex}`);
    }

    const manifestPath = await this.checkStorePath(path.join(sealedDir, "manifest.json"), "file");
    const rawManifest = await readFile(manifestPath, "utf8");
    const parsed = ArtifactManifestSchema.parse(JSON.parse(rawManifest));
    const rehashed = normalizeAndHashManifest(parsed);
    if (rehashed.artifactDigestHex !== artifactDigestHex) {
      throw new Error(
        `Artifact manifest digest mismatch: expected ${artifactDigestHex}, got ${rehashed.artifactDigestHex}`,
      );
    }

    const filesDir = await this.checkStorePath(path.join(sealedDir, "files"), "directory");
    await verifyBuiltArtifactOnDisk({
      manifest: rehashed.canonicalManifest,
      artifactDigestHex: rehashed.artifactDigestHex,
      artifactDigestLabel: rehashed.artifactDigestLabel,
      outDir: filesDir,
      durationMs: 0,
      warnings: [],
    });

    return { ok: true, manifest: rehashed.canonicalManifest, filesDir };
  }

  artifactFilesDir(artifactDigestHex: string): string {
    return path.join(this.artifactsDir, artifactDigestHex, "files");
  }

  async saveEvidenceBundle(evidence: PlaytestEvidence): Promise<string> {
    const dir = path.join(this.evidenceDir, evidence.evidenceId);
    const filePath = await this.checkStorePath(path.join(dir, "evidence.json"), "file", true);
    await writeFileAtomicDurable(filePath, JSON.stringify(evidence, null, 2));
    return filePath;
  }

  async writeCandidateAsset(
    candidateId: string,
    extension: string,
    bytes: Uint8Array,
  ): Promise<{ contentHash: string; localPath: string }> {
    const contentHash = sha256Hex(bytes);
    const ext = extension.startsWith(".") ? extension : `.${extension}`;
    const localPath = await this.checkStorePath(
      path.join(this.candidatesDir, `${candidateId}-${contentHash.slice(0, 12)}${ext}`),
      "file",
      true,
    );
    await writeFileAtomicDurable(localPath, bytes);
    return { contentHash, localPath };
  }

  private async exists(targetPath: string): Promise<boolean> {
    try {
      await lstat(targetPath);
      return true;
    } catch {
      return false;
    }
  }
}
