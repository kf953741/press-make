import { execFile } from "node:child_process";
import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  copyFile,
  link,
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
import { createHash, randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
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
  sha256FileStreaming,
  sha256Hex,
  verifyBuiltArtifactOnDisk,
} from "@pressmake/protocol/node";
import {
  SandboxViolationError,
  assertLocalNonNetworkRoot,
  assertNoSymlinkPath,
  clearTrackedWorkspaceFiles,
  ensureParentDirsNoSymlink,
  isForbiddenWorkspaceSegment,
  renameWithWindowsRetry,
  resolveWorkspacePath,
} from "./sandbox.js";

const IGNORED_SOURCE_DIRS_LOWER = new Set([
  ".git",
  ".godot",
  ".pressmake",
  "node_modules",
  "dist",
  "build",
  "out",
  // Unity / Blender / native engine derived caches (preserves .uid, .meta & source assets!)
  "library",
  "temp",
  "obj",
  "logs",
]);
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

interface SourceSnapshotManifest {
  schemaVersion: 1;
  files: Array<{ path: string; sha256Hex: string; bytes: number }>;
}

export interface CasStorageUsage {
  totalBytes: number;
  blobsBytes: number;
  sourcesBytes: number;
  artifactsBytes: number;
  evidenceBytes: number;
  candidatesBytes: number;
  stagingBytes: number;
  blobCount: number;
  sourceSnapshotCount: number;
  artifactCount: number;
  evidenceCount: number;
  reclaimableBytes: number;
}

export interface CasPrunePolicy {
  protectedSourceRevs: ReadonlySet<string>;
  keepArtifactDigests: ReadonlySet<string>;
  keepEvidenceIds: ReadonlySet<string>;
  keepCandidateBasenames?: ReadonlySet<string>;
  /** Active staging directory basenames (e.g., live draft preview) that MUST NOT be deleted. */
  keepStagingBasenames?: ReadonlySet<string>;
  /** Minimum age (ms) before unreferenced objects are pruned; default 0 for explicit user cleanup. */
  minAgeMs?: number;
}

export interface CasPruneResult {
  freedBytes: number;
  removedSources: number;
  removedArtifacts: number;
  removedEvidence: number;
  removedCandidates: number;
  removedBlobs: number;
  usageAfter: CasStorageUsage;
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

/**
 * Streams a regular non-symlink file into SHA-256 without loading >64 MiB binary assets into RAM.
 */
async function hashRegularFileStreamingNoFollow(
  filePath: string,
): Promise<{ sha256Hex: string; bytes: number }> {
  const fh = await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const hash = createHash("sha256");
    let bytes = 0;
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    while (true) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.byteLength, null);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      bytes += bytesRead;
    }
    return { sha256Hex: hash.digest("hex"), bytes };
  } finally {
    await fh.close();
  }
}

/**
 * Materializes an independent writable copy of `srcPath` into `destPath`:
 * - On macOS APFS same-volume for files >= 1 MiB (or unknown size), uses `/bin/cp -c` (kernel `clonefile(2)`
 *   instant Copy-on-Write with 0 extra disk blocks!)
 * - On Linux Btrfs/XFS, uses `COPYFILE_FICLONE_FORCE` in-process ioctl
 * - Cleanly falls back to `copyFile` when cross-volume or unsupported
 * - Ensures destination file is writable on POSIX (`0o644`) and NEVER hardlinks immutable CAS blobs!
 */
export async function copyFileCowOrStream(
  srcPath: string,
  destPath: string,
  bytesHint?: number,
): Promise<"cow" | "copy"> {
  await mkdir(path.dirname(destPath), { recursive: true });
  if (process.platform === "darwin" && (bytesHint === undefined || bytesHint >= 1024 * 1024)) {
    try {
      await execFileAsync("/bin/cp", ["-c", "--", srcPath, destPath], { timeout: 15_000 });
      await chmod(destPath, 0o644).catch(() => {});
      return "cow";
    } catch {
      await rm(destPath, { force: true }).catch(() => {});
    }
  } else if (process.platform === "linux") {
    const ficloneForce = fsConstants.COPYFILE_FICLONE_FORCE;
    if (typeof ficloneForce === "number" && ficloneForce > 0) {
      try {
        await copyFile(srcPath, destPath, ficloneForce);
        await chmod(destPath, 0o644).catch(() => {});
        return "cow";
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (
          code !== "EXDEV" &&
          code !== "ENOTSUP" &&
          code !== "EOPNOTSUPP" &&
          code !== "EPERM" &&
          code !== "EINVAL" &&
          code !== "ENOSYS"
        ) {
          throw err;
        }
      }
    }
  }
  await copyFile(srcPath, destPath);
  if (process.platform !== "win32") {
    await chmod(destPath, 0o644).catch(() => {});
  }
  return "copy";
}

/**
 * Streams `srcPath` into `destPath` while verifying exact SHA-256 and byte length on the fly,
 * fsyncing `destPath` so >64 MiB binary blobs store durably with O(1) memory overhead.
 */
async function streamVerifiedCopyDurable(
  srcPath: string,
  destPath: string,
  expectedDigestHex: string,
  expectedBytes: number,
): Promise<void> {
  const hash = createHash("sha256");
  let written = 0;
  const srcFh = await open(srcPath, fsConstants.O_RDONLY | O_NOFOLLOW);
  const dstFh = await open(
    destPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | O_NOFOLLOW,
    0o644,
  );
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    while (true) {
      const { bytesRead } = await srcFh.read(buf, 0, buf.byteLength, null);
      if (bytesRead === 0) break;
      const slice = buf.subarray(0, bytesRead);
      hash.update(slice);
      let offset = 0;
      while (offset < slice.byteLength) {
        const res = await dstFh.write(slice, offset, slice.byteLength - offset);
        offset += res.bytesWritten;
      }
      written += bytesRead;
    }
    await dstFh.sync();
  } finally {
    await srcFh.close();
    await dstFh.close();
  }
  const actualHex = hash.digest("hex");
  if (written !== expectedBytes || actualHex !== expectedDigestHex) {
    await rm(destPath, { force: true }).catch(() => {});
    throw new Error(
      `Source file changed during streaming CAS copy (expected ${expectedDigestHex}/${expectedBytes}B, got ${actualHex}/${written}B)`,
    );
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
  readonly blobsDir: string;
  readonly sourcesDir: string;
  readonly artifactsDir: string;
  readonly evidenceDir: string;
  readonly stagingDir: string;
  readonly candidatesDir: string;
  readonly locksDir: string;

  constructor(storeRoot: string) {
    assertLocalNonNetworkRoot(storeRoot);
    this.storeRoot = path.resolve(storeRoot);
    this.blobsDir = path.join(this.storeRoot, "blobs");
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
      [
        this.blobsDir,
        this.sourcesDir,
        this.artifactsDir,
        this.evidenceDir,
        this.stagingDir,
        this.candidatesDir,
        this.locksDir,
      ].map(async (dir) => {
        const safe = await this.checkStorePath(dir, "directory", true);
        await mkdir(safe, { recursive: true });
        await assertNoSymlinkPath(safe, { leaf: "directory" });
      }),
    );
  }

  private blobPathFor(digestHex: string): string {
    if (!isValidSha256Hex(digestHex)) {
      throw new Error(`Invalid CAS blob digest: ${digestHex}`);
    }
    return path.join(this.blobsDir, digestHex.slice(0, 2), digestHex);
  }

  /**
   * Streaming blob publisher: stores immutable file content once under `blobs/<aa>/<sha256>`
   * without buffering large (>64 MiB) binary assets in memory, always verifying existing blobs
   * via streaming SHA-256 and self-healing corrupted same-length blobs atomically!
   */
  private async ensureBlobFromFile(
    digestHex: string,
    srcPath: string,
    expectedBytes: number,
  ): Promise<string> {
    const target = await this.checkStorePath(this.blobPathFor(digestHex), "file", true);
    if (await this.exists(target)) {
      const st = await lstat(target);
      if (st.isFile() && !st.isSymbolicLink() && st.size === expectedBytes) {
        const existing = await sha256FileStreaming(target).catch(() => null);
        if (existing && existing.bytes === expectedBytes && existing.sha256Hex === digestHex) {
          return target;
        }
      }
    }
    const shardDir = path.dirname(target);
    await mkdir(shardDir, { recursive: true });
    const tmp = path.join(shardDir, `.tmp-blob-${randomUUID()}`);
    try {
      await streamVerifiedCopyDurable(srcPath, tmp, digestHex, expectedBytes);
      try {
        await renameWithWindowsBackoff(tmp, target);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (
          (code === "EEXIST" || code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
          (await this.exists(target))
        ) {
          const existing = await sha256FileStreaming(target).catch(() => null);
          if (existing && existing.bytes === expectedBytes && existing.sha256Hex === digestHex) {
            await rm(tmp, { force: true }).catch(() => {});
            return target;
          }
          await rm(target, { force: true }).catch(() => {});
          await renameWithWindowsBackoff(tmp, target);
        } else {
          throw err;
        }
      }
      await syncDir(shardDir);
      return target;
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  private async verifyBlobFileStreaming(
    digestHex: string,
    expectedBytes: number,
    label: string,
  ): Promise<string> {
    const target = await this.checkStorePath(this.blobPathFor(digestHex), "file");
    const st = await lstat(target);
    if (!st.isFile() || st.isSymbolicLink() || st.size !== expectedBytes) {
      throw new Error(`CAS blob size mismatch for ${label} (${digestHex})`);
    }
    const actual = await sha256FileStreaming(target);
    if (actual.bytes !== expectedBytes || actual.sha256Hex !== digestHex) {
      throw new Error(`CAS blob integrity mismatch for ${label} (${digestHex})`);
    }
    return target;
  }

  private async readVerifiedBlob(digestHex: string, expectedBytes: number, label: string): Promise<Buffer> {
    const target = await this.verifyBlobFileStreaming(digestHex, expectedBytes, label);
    return readFile(target);
  }

  private async linkBlobIntoArtifact(blobPath: string, destPath: string): Promise<void> {
    await mkdir(path.dirname(destPath), { recursive: true });
    try {
      await link(blobPath, destPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EXDEV" || code === "EPERM" || code === "EACCES" || code === "EMLINK" || code === "ENOTSUP") {
        await pipeline(createReadStream(blobPath), createWriteStream(destPath, { mode: 0o644 }));
        return;
      }
      throw err;
    }
  }

  private async checkStorePath(
    target: string,
    leaf: "file" | "directory",
    allowMissing = false,
  ): Promise<string> {
    const canonicalRoot = this.canonicalStoreRoot ?? this.storeRoot;
    const relativeChild = (root: string): string | undefined => {
      const rel = path.relative(root, target);
      if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        return undefined;
      }
      return rel;
    };
    // Paths from directory fields use the configured root. Children of checked paths are
    // already real paths, which differ on macOS under /var/folders and /var/tmp.
    const rel = relativeChild(canonicalRoot) ?? relativeChild(this.storeRoot);
    if (!rel) {
      throw new SandboxViolationError(`Path escapes CAS store root: ${target}`);
    }
    const canonical = path.join(canonicalRoot, rel);
    await assertNoSymlinkPath(canonical, { leaf, allowMissing });
    return canonical;
  }

  /**
   * Computes canonical sourceRev digest of a directory via streaming SHA-256 without buffering files in RAM!
   */
  async computeSourceDigest(workspaceDir: string): Promise<string> {
    const relFiles = await collectTrackedFilesStrict(workspaceDir, true, true);
    const index: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
    for (const rel of relFiles) {
      const { sha256Hex: digest, bytes } = await hashRegularFileStreamingNoFollow(path.join(workspaceDir, rel));
      index.push({ path: rel, sha256Hex: digest, bytes });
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
   * keyed by `sourceRev` via streaming SHA-256 & streaming blob dedup (handles >64 MiB .glb/.blend cleanly!).
   */
  async snapshotSource(workspaceDir: string): Promise<{ sourceRev: string; fileCount: number }> {
    const relFiles = await collectTrackedFilesStrict(workspaceDir, true, true);
    const index: Array<{ path: string; sha256Hex: string; bytes: number }> = [];

    for (const rel of relFiles) {
      const fullPath = path.join(workspaceDir, rel);
      const { sha256Hex: digest, bytes } = await hashRegularFileStreamingNoFollow(fullPath);
      index.push({ path: rel, sha256Hex: digest, bytes });
    }

    const manifestObj: SourceSnapshotManifest = { schemaVersion: 1, files: index };
    const manifestBytes = Buffer.from(canonicalJson(manifestObj), "utf8");
    const sourceRev = sha256Hex(manifestBytes);
    const destDir = await this.checkStorePath(path.join(this.sourcesDir, sourceRev), "directory", true);

    const sourcesDir = path.dirname(destDir);

    // If destination already exists, verify integrity AND self-heal any corrupted blobs directly from workspace files!
    if (await this.exists(destDir)) {
      try {
        await this.verifySealedSource(sourceRev);
      } catch {
        for (const entry of index) {
          await this.ensureBlobFromFile(entry.sha256Hex, path.join(workspaceDir, entry.path), entry.bytes);
        }
        await this.verifySealedSource(sourceRev);
      }
      await syncDir(sourcesDir);
      return { sourceRev, fileCount: relFiles.length };
    }

    // Persist every unique file ONCE into `blobs/<aa>/<sha256>` via streaming O(1) memory copy!
    for (const entry of index) {
      await this.ensureBlobFromFile(entry.sha256Hex, path.join(workspaceDir, entry.path), entry.bytes);
    }

    await mkdir(sourcesDir, { recursive: true });
    const tmpDir = path.join(sourcesDir, `.tmp-src-${randomUUID()}`);
    try {
      await mkdir(tmpDir, { recursive: true });
      await writeFileDurable(path.join(tmpDir, "source-manifest.json"), manifestBytes);
      await writeFileDurable(
        path.join(tmpDir, "sealed.json"),
        canonicalJson({ schemaVersion: 2, storageMode: "blobs", sourceRev }),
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
   * Supports BOTH v2 blob-backed snapshots (`storageMode === "blobs"`) AND legacy v1 `tree/` snapshots!
   */
  async verifySealedSource(sourceRev: string): Promise<SourceSnapshotManifest> {
    if (!isValidSha256Hex(sourceRev)) throw new Error(`Invalid source revision digest: ${sourceRev}`);
    const srcDir = path.join(this.sourcesDir, sourceRev);
    const sealedPath = await this.checkStorePath(path.join(srcDir, "sealed.json"), "file");
    const sealedRaw = await readFile(sealedPath, "utf8");
    const sealed = JSON.parse(sealedRaw) as {
      schemaVersion?: number;
      storageMode?: string;
      sourceRev?: string;
    };
    const isBlobBacked = sealed.schemaVersion === 2 && sealed.storageMode === "blobs";
    if ((!isBlobBacked && sealed.schemaVersion !== 1) || sealed.sourceRev !== sourceRev) {
      throw new Error(`Corrupted sealed.json for sourceRev ${sourceRev}`);
    }

    const manifestPath = await this.checkStorePath(path.join(srcDir, "source-manifest.json"), "file");
    const manifestRaw = await readFile(manifestPath, "utf8");
    const manifest = JSON.parse(manifestRaw) as SourceSnapshotManifest;
    if (sha256Hex(canonicalJson(manifest)) !== sourceRev) {
      throw new Error(`Source manifest digest mismatch for sourceRev ${sourceRev}`);
    }

    if (isBlobBacked) {
      for (const entry of manifest.files) {
        assertSafeRelativePosixPath(entry.path);
        await this.verifyBlobFileStreaming(entry.sha256Hex, entry.bytes, `${sourceRev}:${entry.path}`);
      }
      return manifest;
    }

    const treeDir = path.join(srcDir, "tree");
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
      const checked = await this.checkStorePath(path.join(treeDir, entry.path), "file");
      const actual = await sha256FileStreaming(checked);
      if (actual.bytes !== entry.bytes || actual.sha256Hex !== entry.sha256Hex) {
        throw new Error(`Source snapshot integrity mismatch for ${entry.path} in ${sourceRev}`);
      }
    }

    return manifest;
  }

  /**
   * Pre-commit recoverability gate: verifies that `sourceRev` and EVERY referenced blob/entry
   * is intact on disk and materializable before SQLite commits a new revision pointer!
   */
  async assertSourceRecoverable(sourceRev: string): Promise<void> {
    await this.verifySealedSource(sourceRev);
  }

  private async isBlobBackedSource(sourceRev: string): Promise<boolean> {
    const sealedPath = await this.checkStorePath(path.join(this.sourcesDir, sourceRev, "sealed.json"), "file");
    const sealed = JSON.parse(await readFile(sealedPath, "utf8")) as {
      schemaVersion?: number;
      storageMode?: string;
    };
    return sealed.schemaVersion === 2 && sealed.storageMode === "blobs";
  }

  private async readSourceEntryBytes(
    sourceRev: string,
    isBlobBacked: boolean,
    entry: { path: string; sha256Hex: string; bytes: number },
  ): Promise<Buffer> {
    if (isBlobBacked) {
      return this.readVerifiedBlob(entry.sha256Hex, entry.bytes, `${sourceRev}:${entry.path}`);
    }
    const file = await this.checkStorePath(
      path.join(this.sourcesDir, sourceRev, "tree", entry.path),
      "file",
    );
    const buf = await readFile(file);
    if (buf.byteLength !== entry.bytes || sha256Hex(buf) !== entry.sha256Hex) {
      throw new Error(`Snapshot verification failed before read: ${entry.path}`);
    }
    return buf;
  }

  /**
   * Safely reads a single UTF-8 file from a verified sealed `sourceRev` snapshot (or returns null if absent).
   */
  async readSourceFile(sourceRev: string, relPath: string): Promise<string | null> {
    const safe = assertSafeRelativePosixPath(relPath);
    const manifest = await this.verifySealedSource(sourceRev);
    const entry = manifest.files.find((f) => f.path === safe);
    if (!entry) {
      return null;
    }
    const blobBacked = await this.isBlobBackedSource(sourceRev);
    const buf = await this.readSourceEntryBytes(sourceRev, blobBacked, entry);
    return buf.toString("utf8");
  }

  /**
   * Restores a workspace directory to match a previously sealed `sourceRev` cleanly via streaming/CoW:
   * - Verifies complete sealed snapshot integrity via streaming SHA-256 BEFORE touching workspace
   * - Cleans stale tracked files AND stale/conflicting tracked directories while preserving ignored dirs
   * - Materializes independent writable copies (APFS CoW on macOS, streaming copy elsewhere — NEVER
   *   hardlinking CAS blobs into workspace and with ZERO 64 MiB single-file cap for large .glb/.blend!)
   */
  async restoreSource(sourceRev: string, targetWorkspaceDir: string): Promise<void> {
    const manifest = await this.verifySealedSource(sourceRev);
    const blobBacked = await this.isBlobBackedSource(sourceRev);
    const treeDir = path.join(this.sourcesDir, sourceRev, "tree");

    const sourceFiles: Array<{ rel: string; srcPath: string; bytes: number }> = [];
    for (const entry of manifest.files) {
      assertSafeRelativePosixPath(entry.path);
      const srcPath = blobBacked
        ? await this.checkStorePath(this.blobPathFor(entry.sha256Hex), "file")
        : await this.checkStorePath(path.join(treeDir, entry.path), "file");
      sourceFiles.push({ rel: entry.path, srcPath, bytes: entry.bytes });
    }

    await mkdir(targetWorkspaceDir, { recursive: true });
    await clearTrackedWorkspaceFiles(targetWorkspaceDir, IGNORED_SOURCE_DIRS_LOWER);
    const canonicalTarget = await realpath(targetWorkspaceDir);

    for (const { rel, srcPath, bytes } of sourceFiles) {
      const dest = await resolveWorkspacePath(canonicalTarget, rel, { allowMissingLeaf: true });
      await ensureParentDirsNoSymlink(canonicalTarget, rel.split("/"));
      const tmp = path.join(path.dirname(dest), `.pm-restore-${randomUUID()}`);
      try {
        await copyFileCowOrStream(srcPath, tmp, bytes);
        await renameWithWindowsRetry(tmp, dest);
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    }
  }

  /**
   * Creates an isolated staging/candidate working copy directly from an immutable sealed `sourceRev`
   * using APFS CoW cloning when supported. When `opts.externalBaseDir` is supplied (outside `.pressmake/`
   * and outside shared `/tmp`), materializes the candidate ONCE with a sibling private `tmp/` so Codex
   * can edit directly in place with ZERO double-copy overhead!
   */
  async createIsolatedStagingFromSourceRev(
    sourceRev: string,
    opts?: { externalBaseDir?: string },
  ): Promise<{
    stagingWorkspace: string;
    stagingOutDir: string;
    privateTmpDir: string;
    materializationMode: "cow" | "copy";
    cleanup: () => Promise<void>;
  }> {
    const manifest = await this.verifySealedSource(sourceRev);
    const blobBacked = await this.isBlobBackedSource(sourceRev);
    const treeDir = path.join(this.sourcesDir, sourceRev, "tree");

    const id = randomUUID();
    let base: string;
    if (opts?.externalBaseDir) {
      const extRoot = path.resolve(opts.externalBaseDir);
      assertLocalNonNetworkRoot(extRoot);
      await assertNoSymlinkPath(extRoot, { leaf: "directory", allowMissing: true });
      await mkdir(extRoot, { recursive: true });
      base = path.join(await realpath(extRoot), `run-${id}`);
    } else {
      base = await this.checkStorePath(path.join(this.stagingDir, `build-${id}`), "directory", true);
    }
    const stagingWorkspace = path.join(base, "work");
    const stagingOutDir = path.join(base, "out");
    const privateTmpDir = path.join(base, "tmp");
    await mkdir(stagingWorkspace, { recursive: true });
    await mkdir(stagingOutDir, { recursive: true });
    await mkdir(privateTmpDir, { recursive: true });

    let usedCow = false;
    for (const entry of manifest.files) {
      const dest = path.join(stagingWorkspace, entry.path);
      await mkdir(path.dirname(dest), { recursive: true });
      const src = blobBacked
        ? await this.checkStorePath(this.blobPathFor(entry.sha256Hex), "file")
        : await this.checkStorePath(path.join(treeDir, entry.path), "file");
      const mode = await copyFileCowOrStream(src, dest, entry.bytes);
      if (mode === "cow") usedCow = true;
    }

    return {
      stagingWorkspace,
      stagingOutDir,
      privateTmpDir,
      materializationMode: usedCow ? "cow" : "copy",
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
    let totalBytes = 0;

    for (const rel of relFiles) {
      const { sha256Hex: digest, bytes } = await hashRegularFileStreamingNoFollow(path.join(params.rawOutDir, rel));
      totalBytes += bytes;
      files.push({
        path: rel,
        bytes,
        sha256Hex: digest,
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

    let replacingCorruptArtifact = false;
    if (await this.exists(sealedDir)) {
      try {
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
      } catch {
        // Existing sealed artifact has a corrupted file or stale bad hardlink — atomically self-heal!
        replacingCorruptArtifact = true;
      }
    }

    await mkdir(artifactsDir, { recursive: true });
    const tmpDir = path.join(artifactsDir, `.tmp-art-${randomUUID()}`);
    const tmpFilesDir = path.join(tmpDir, "files");
    try {
      await mkdir(tmpFilesDir, { recursive: true });
      // Store each artifact file once in `blobs/` via streaming copy and hardlink into `files/`!
      for (const entry of canonicalManifest.files) {
        const blobPath = await this.ensureBlobFromFile(
          entry.sha256Hex,
          path.join(params.rawOutDir, entry.path),
          entry.bytes,
        );
        await this.linkBlobIntoArtifact(blobPath, path.join(tmpFilesDir, entry.path));
      }
      await writeFileDurable(path.join(tmpDir, "manifest.json"), canonicalBytes);
      await writeFileDurable(
        path.join(tmpDir, "sealed.json"),
        canonicalJson({ schemaVersion: 1, artifactDigestHex }),
      );
      await syncDirTree(tmpDir);

      if (replacingCorruptArtifact && (await this.exists(sealedDir))) {
        const corruptBackup = path.join(artifactsDir, `.tmp-corrupt-${randomUUID()}`);
        await renameWithWindowsBackoff(sealedDir, corruptBackup);
        try {
          await renameWithWindowsBackoff(tmpDir, sealedDir);
          await rm(corruptBackup, { recursive: true, force: true }).catch(() => {});
        } catch (swapErr) {
          await renameWithWindowsBackoff(corruptBackup, sealedDir).catch(() => {});
          throw swapErr;
        }
      } else {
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

  /**
   * Attempts atomic self-heal of a sealed artifact whose hardlinked files inside `artifacts/<digest>/files`
   * were corrupted on disk while `manifest.json` and the content-addressed `blobs/` remain valid and intact.
   * Returns verified `{ manifest, filesDir }` on success, or throws if manifest or any blob is corrupted/missing.
   */
  async repairSealedArtifactFromBlobs(
    artifactDigestHex: string,
  ): Promise<{ manifest: ArtifactManifest; filesDir: string }> {
    if (!isValidSha256Hex(artifactDigestHex)) {
      throw new Error(`Invalid artifact digest: ${artifactDigestHex}`);
    }
    const artDir = await this.checkStorePath(path.join(this.artifactsDir, artifactDigestHex), "directory");
    const manifestPath = await this.checkStorePath(path.join(artDir, "manifest.json"), "file");
    const manifestBytes = await readFile(manifestPath);
    const parsedManifest = ArtifactManifestSchema.parse(JSON.parse(manifestBytes.toString("utf8")));
    const { canonicalManifest, canonicalBytes, artifactDigestHex: recomputed } =
      normalizeAndHashManifest(parsedManifest);
    if (recomputed !== artifactDigestHex) {
      throw new Error(
        `Cannot self-heal artifact ${artifactDigestHex}: manifest digest mismatch (${recomputed})`,
      );
    }

    // Verify EVERY referenced blob hash & size via streaming SHA-256 before mutating sealed dir!
    const verifiedEntries: Array<{ entry: ArtifactFileEntry; blobPath: string }> = [];
    for (const entry of canonicalManifest.files) {
      assertSafeRelativePosixPath(entry.path);
      const blobPath = await this.verifyBlobFileStreaming(
        entry.sha256Hex,
        entry.bytes,
        `repair:${artifactDigestHex}:${entry.path}`,
      );
      verifiedEntries.push({ entry, blobPath });
    }

    const artifactsDir = path.dirname(artDir);
    const tmpDir = path.join(artifactsDir, `.tmp-heal-${randomUUID()}`);
    const tmpFilesDir = path.join(tmpDir, "files");
    try {
      await mkdir(tmpFilesDir, { recursive: true });
      for (const { entry, blobPath } of verifiedEntries) {
        await this.linkBlobIntoArtifact(blobPath, path.join(tmpFilesDir, entry.path));
      }
      await writeFileDurable(path.join(tmpDir, "manifest.json"), canonicalBytes);
      await writeFileDurable(
        path.join(tmpDir, "sealed.json"),
        canonicalJson({ schemaVersion: 1, artifactDigestHex }),
      );
      await syncDirTree(tmpDir);

      const corruptBackup = path.join(artifactsDir, `.tmp-corrupt-${randomUUID()}`);
      await renameWithWindowsBackoff(artDir, corruptBackup);
      try {
        await renameWithWindowsBackoff(tmpDir, artDir);
        await rm(corruptBackup, { recursive: true, force: true }).catch(() => {});
      } catch (swapErr) {
        await renameWithWindowsBackoff(corruptBackup, artDir).catch(() => {});
        throw swapErr;
      }
      await syncDir(artifactsDir);
    } catch (err) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    return this.verifySealedArtifact(artifactDigestHex);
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

  async hasSealedArtifact(artifactDigestHex: string): Promise<boolean> {
    if (!isValidSha256Hex(artifactDigestHex)) return false;
    return this.exists(path.join(this.artifactsDir, artifactDigestHex, "sealed.json"));
  }

  /** A damaged artifact directory may still be repaired from its manifest and blobs. */
  async hasCachedArtifact(artifactDigestHex: string): Promise<boolean> {
    if (!isValidSha256Hex(artifactDigestHex)) return false;
    const dir = await this.checkStorePath(path.join(this.artifactsDir, artifactDigestHex), "directory", true);
    return this.exists(dir);
  }

  /**
   * Computes physical disk usage across the CAS store (deduplicating same-inode hardlinks!)
   * and estimates bytes reclaimable under an optional retention policy.
   */
  async getStorageUsage(policy?: CasPrunePolicy): Promise<CasStorageUsage> {
    const seenInodes = new Set<string>();
    const measureTree = async (root: string, dedupGlobal = true): Promise<{ bytes: number; files: number }> => {
      let bytes = 0;
      let files = 0;
      const localSeen = new Set<string>();
      const walk = async (dir: string): Promise<void> => {
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const ent of entries) {
          const full = path.join(dir, ent.name);
          const st = await lstat(full, { bigint: true }).catch(() => null);
          if (!st || st.isSymbolicLink()) continue;
          if (st.isDirectory()) {
            await walk(full);
          } else if (st.isFile()) {
            files++;
            const key = st.ino > 0n ? `${st.dev}:${st.ino}` : full;
            if (!localSeen.has(key)) {
              localSeen.add(key);
              bytes += Number(st.size);
            }
            if (dedupGlobal) seenInodes.add(key);
          }
        }
      };
      await walk(root);
      return { bytes, files };
    };

    const [blobs, sources, artifacts, evidence, candidates, staging] = await Promise.all([
      measureTree(this.blobsDir),
      measureTree(this.sourcesDir),
      measureTree(this.artifactsDir),
      measureTree(this.evidenceDir),
      measureTree(this.candidatesDir),
      measureTree(this.stagingDir),
    ]);

    // Compute exact global deduplicated bytes across all subtrees
    const globalSeen = new Set<string>();
    let totalBytes = 0;
    const walkTotal = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        const st = await lstat(full, { bigint: true }).catch(() => null);
        if (!st || st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          await walkTotal(full);
        } else if (st.isFile()) {
          const key = st.ino > 0n ? `${st.dev}:${st.ino}` : full;
          if (!globalSeen.has(key)) {
            globalSeen.add(key);
            totalBytes += Number(st.size);
          }
        }
      }
    };
    await walkTotal(this.storeRoot);

    const sourceEntries = (await readdir(this.sourcesDir).catch(() => [])).filter((n) => isValidSha256Hex(n));
    const artifactEntries = (await readdir(this.artifactsDir).catch(() => [])).filter((n) => isValidSha256Hex(n));
    const evidenceEntries = (await readdir(this.evidenceDir).catch(() => [])).filter((n) => !n.startsWith("."));

    let reclaimableBytes = 0;
    const stagingDirs = await readdir(this.stagingDir).catch(() => []);
    for (const name of stagingDirs) {
      if (policy?.keepStagingBasenames?.has(name)) continue;
      reclaimableBytes += (await measureTree(path.join(this.stagingDir, name), false)).bytes;
    }
    if (policy) {
      const now = Date.now();
      const minAge = policy.minAgeMs ?? 0;
      const isOldEnough = async (p: string): Promise<boolean> => {
        if (minAge <= 0) return true;
        const st = await lstat(p).catch(() => null);
        return Boolean(st && now - st.mtimeMs >= minAge);
      };

      const keptBlobDigests = new Set<string>();
      for (const rev of sourceEntries) {
        const dir = path.join(this.sourcesDir, rev);
        if (policy.protectedSourceRevs.has(rev) || !(await isOldEnough(dir))) {
          const mf = await readFile(path.join(dir, "source-manifest.json"), "utf8").catch(() => null);
          if (mf) {
            try {
              const parsed = JSON.parse(mf) as SourceSnapshotManifest;
              for (const f of parsed.files ?? []) keptBlobDigests.add(f.sha256Hex);
            } catch {
              // ignore
            }
          }
        } else {
          reclaimableBytes += (await measureTree(dir, false)).bytes;
        }
      }

      for (const dig of artifactEntries) {
        const dir = path.join(this.artifactsDir, dig);
        if (policy.keepArtifactDigests.has(dig) || !(await isOldEnough(dir))) {
          const mf = await readFile(path.join(dir, "manifest.json"), "utf8").catch(() => null);
          if (mf) {
            try {
              const parsed = JSON.parse(mf) as ArtifactManifest;
              for (const f of parsed.files ?? []) keptBlobDigests.add(f.sha256Hex);
            } catch {
              // ignore
            }
          }
        } else {
          // Only count non-blob metadata bytes here; orphaned blobs are counted below
          const mfStat = await lstat(path.join(dir, "manifest.json")).catch(() => null);
          if (mfStat) reclaimableBytes += mfStat.size;
        }
      }

      for (const evId of evidenceEntries) {
        const dir = path.join(this.evidenceDir, evId);
        if (!policy.keepEvidenceIds.has(evId) && (await isOldEnough(dir))) {
          reclaimableBytes += (await measureTree(dir, false)).bytes;
        }
      }

      const candEntries = await readdir(this.candidatesDir).catch(() => []);
      for (const name of candEntries) {
        if (name.startsWith(".")) continue;
        const full = path.join(this.candidatesDir, name);
        if (!policy.keepCandidateBasenames?.has(name) && (await isOldEnough(full))) {
          const st = await lstat(full).catch(() => null);
          if (st?.isFile()) reclaimableBytes += st.size;
        }
      }

      const shards = await readdir(this.blobsDir).catch(() => []);
      for (const shard of shards) {
        if (shard.length !== 2) continue;
        const files = await readdir(path.join(this.blobsDir, shard)).catch(() => []);
        for (const dig of files) {
          if (!isValidSha256Hex(dig) || keptBlobDigests.has(dig)) continue;
          const full = path.join(this.blobsDir, shard, dig);
          if (await isOldEnough(full)) {
            const st = await lstat(full).catch(() => null);
            if (st?.isFile()) reclaimableBytes += st.size;
          }
        }
      }
    }

    return {
      totalBytes,
      blobsBytes: blobs.bytes,
      sourcesBytes: sources.bytes,
      artifactsBytes: artifacts.bytes,
      evidenceBytes: evidence.bytes,
      candidatesBytes: candidates.bytes,
      stagingBytes: staging.bytes,
      blobCount: blobs.files,
      sourceSnapshotCount: sourceEntries.length,
      artifactCount: artifactEntries.length,
      evidenceCount: evidenceEntries.length,
      reclaimableBytes: Math.min(totalBytes, reclaimableBytes),
    };
  }

  /**
   * Verifies every component from `canonicalStoreRoot` down to `targetPath` has ZERO symlinks/junctions
   * and resolves strictly inside `canonicalStoreRoot`. Throws `SandboxViolationError` on any violation!
   */
  private async assertSafeCasDescendant(
    targetPath: string,
    expectedKind?: "file" | "directory",
  ): Promise<string> {
    if (!this.canonicalStoreRoot) {
      await this.init();
    }
    const root = this.canonicalStoreRoot!;
    const absTarget = path.resolve(targetPath);
    const rel = path.relative(root, absTarget);
    const rawRel = path.relative(this.storeRoot, absTarget);
    const effectiveRel =
      rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
        ? rel
        : rawRel;
    if (
      !effectiveRel ||
      effectiveRel === ".." ||
      effectiveRel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(effectiveRel)
    ) {
      throw new SandboxViolationError(`Path escapes CAS store root: ${targetPath}`);
    }
    const segments = effectiveRel.split(path.sep).filter(Boolean);
    let cur = root;
    for (let i = 0; i < segments.length; i++) {
      cur = path.join(cur, segments[i]!);
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        throw new SandboxViolationError(`Symlink or junction forbidden inside CAS store: ${cur}`);
      }
      const isLast = i === segments.length - 1;
      if (!isLast && !st.isDirectory()) {
        throw new SandboxViolationError(`Expected directory segment inside CAS store: ${cur}`);
      }
      if (isLast && expectedKind === "directory" && !st.isDirectory()) {
        throw new SandboxViolationError(`Expected directory inside CAS store: ${cur}`);
      }
      if (isLast && expectedKind === "file" && !st.isFile()) {
        throw new SandboxViolationError(`Expected regular file inside CAS store: ${cur}`);
      }
    }
    const real = await realpath(cur);
    const realRel = path.relative(root, real);
    if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
      throw new SandboxViolationError(`Real path escapes CAS store root: ${cur} -> ${real}`);
    }
    return real;
  }

  /**
   * Safe reachability-based CAS garbage collector:
   * 1) NEVER removes any sourceRev in `protectedSourceRevs` (committed history stays 100% restorable)
   * 2) Rejects ANY symlink/junction anywhere inside CAS before deleting a single file
   * 3) Prunes cold artifacts & evidence outside `keepArtifactDigests` / `keepEvidenceIds` and orphan staging/candidates
   * 4) Sweeps unreferenced `blobs/` ONLY when 100% of surviving manifests & protectedSourceRevs verify cleanly (fail-closed!)
   */
  async pruneCache(policy: CasPrunePolicy): Promise<CasPruneResult> {
    if (!this.canonicalStoreRoot) {
      await this.init();
    }
    // Upfront recursive structural symlink/junction scan of the ENTIRE CAS tree BEFORE deleting a single file!
    const assertTreeNoSymlinks = async (dirPath: string): Promise<void> => {
      const safeDir = await this.assertSafeCasDescendant(dirPath, "directory");
      const entries = await readdir(safeDir, { withFileTypes: true });
      for (const ent of entries) {
        const full = path.join(safeDir, ent.name);
        const st = await lstat(full);
        if (st.isSymbolicLink()) {
          throw new SandboxViolationError(`Symlink or junction forbidden inside CAS store: ${full}`);
        }
        if (st.isDirectory()) {
          await assertTreeNoSymlinks(full);
        } else if (st.isFile()) {
          await this.assertSafeCasDescendant(full, "file");
        }
      }
    };
    for (const sub of [
      this.stagingDir,
      this.sourcesDir,
      this.artifactsDir,
      this.evidenceDir,
      this.candidatesDir,
      this.blobsDir,
    ]) {
      if (await this.exists(sub)) {
        await assertTreeNoSymlinks(sub);
      }
    }

    const before = await this.getStorageUsage();
    const now = Date.now();
    const minAge = policy.minAgeMs ?? 0;
    const isOldEnough = async (p: string): Promise<boolean> => {
      if (minAge <= 0) return true;
      const st = await lstat(p).catch(() => null);
      return Boolean(st && now - st.mtimeMs >= minAge);
    };

    const safeRmInsideCas = async (targetPath: string, recursive: boolean): Promise<void> => {
      const safe = await this.assertSafeCasDescendant(targetPath);
      await rm(safe, { recursive, force: true });
    };

    let removedSources = 0;
    let removedArtifacts = 0;
    let removedEvidence = 0;
    let removedCandidates = 0;
    let removedBlobs = 0;

    // 1. Clean abandoned staging dirs (preserving any active staging entries such as live draft preview)
    const stagingEntries = await readdir(this.stagingDir).catch(() => []);
    for (const name of stagingEntries) {
      if (policy.keepStagingBasenames?.has(name)) continue;
      const full = path.join(this.stagingDir, name);
      if (await isOldEnough(full)) {
        await safeRmInsideCas(full, true);
      }
    }

    // 2. Remove unreferenced source snapshots (failed/cancelled attempts)
    const sourceEntries = await readdir(this.sourcesDir).catch(() => []);
    for (const rev of sourceEntries) {
      if (rev.startsWith(".tmp-")) {
        const full = path.join(this.sourcesDir, rev);
        if (await isOldEnough(full)) await safeRmInsideCas(full, true);
        continue;
      }
      if (!isValidSha256Hex(rev) || policy.protectedSourceRevs.has(rev)) continue;
      const full = path.join(this.sourcesDir, rev);
      if (await isOldEnough(full)) {
        await safeRmInsideCas(full, true);
        removedSources++;
      }
    }

    // 3. Prune cold / unreferenced built artifacts
    const artifactEntries = await readdir(this.artifactsDir).catch(() => []);
    for (const dig of artifactEntries) {
      if (dig.startsWith(".tmp-")) {
        const full = path.join(this.artifactsDir, dig);
        if (await isOldEnough(full)) await safeRmInsideCas(full, true);
        continue;
      }
      if (!isValidSha256Hex(dig) || policy.keepArtifactDigests.has(dig)) continue;
      const full = path.join(this.artifactsDir, dig);
      if (await isOldEnough(full)) {
        await safeRmInsideCas(full, true);
        removedArtifacts++;
      }
    }

    // 4. Prune cold / unreferenced evidence bundles
    const evidenceEntries = await readdir(this.evidenceDir).catch(() => []);
    for (const evId of evidenceEntries) {
      if (evId.startsWith(".") || policy.keepEvidenceIds.has(evId)) continue;
      const full = path.join(this.evidenceDir, evId);
      if (await isOldEnough(full)) {
        await safeRmInsideCas(full, true);
        removedEvidence++;
      }
    }

    // 5. Prune orphan unadopted asset candidates
    const candEntries = await readdir(this.candidatesDir).catch(() => []);
    for (const name of candEntries) {
      if (name.startsWith(".") || policy.keepCandidateBasenames?.has(name)) continue;
      const full = path.join(this.candidatesDir, name);
      if (await isOldEnough(full)) {
        await safeRmInsideCas(full, false);
        removedCandidates++;
      }
    }

    // 6. Fail-closed authoritative blob reachability sweep:
    //    NEVER delete a single blob if ANY surviving source/artifact manifest or protectedSourceRev
    //    is missing, unreadable, malformed, or digest-mismatched!
    const abortBlobSweep = async (): Promise<CasPruneResult> => {
      const usageAfter = await this.getStorageUsage(policy);
      return {
        freedBytes: Math.max(0, before.totalBytes - usageAfter.totalBytes),
        removedSources,
        removedArtifacts,
        removedEvidence,
        removedCandidates,
        removedBlobs: 0,
        usageAfter,
      };
    };

    const readDirOrFailClosed = async (dir: string): Promise<string[] | null> => {
      try {
        return await readdir(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        return null;
      }
    };

    const liveBlobs = new Set<string>();
    const verifiedSurvivingSources = new Set<string>();
    const survivingSources = await readDirOrFailClosed(this.sourcesDir);
    if (!survivingSources) return abortBlobSweep();
    for (const rev of survivingSources) {
      if (rev.startsWith(".tmp-")) return abortBlobSweep();
      if (!isValidSha256Hex(rev)) continue;
      const manifestPath = path.join(this.sourcesDir, rev, "source-manifest.json");
      let raw: string;
      try {
        const safeManifest = await this.assertSafeCasDescendant(manifestPath, "file");
        raw = await readFile(safeManifest, "utf8");
      } catch {
        return abortBlobSweep();
      }
      try {
        const parsed = JSON.parse(raw) as SourceSnapshotManifest;
        if (
          !parsed ||
          parsed.schemaVersion !== 1 ||
          !Array.isArray(parsed.files) ||
          sha256Hex(canonicalJson(parsed)) !== rev
        ) {
          return abortBlobSweep();
        }
        for (const f of parsed.files) {
          if (!f || !isValidSha256Hex(f.sha256Hex)) return abortBlobSweep();
          liveBlobs.add(f.sha256Hex);
        }
        verifiedSurvivingSources.add(rev);
      } catch {
        return abortBlobSweep();
      }
    }
    for (const protectedRev of policy.protectedSourceRevs) {
      if (!verifiedSurvivingSources.has(protectedRev)) {
        return abortBlobSweep();
      }
    }

    const survivingArtifacts = await readDirOrFailClosed(this.artifactsDir);
    if (!survivingArtifacts) return abortBlobSweep();
    for (const dig of survivingArtifacts) {
      if (dig.startsWith(".tmp-")) return abortBlobSweep();
      if (!isValidSha256Hex(dig)) continue;
      const manifestPath = path.join(this.artifactsDir, dig, "manifest.json");
      let raw: string;
      try {
        const safeManifest = await this.assertSafeCasDescendant(manifestPath, "file");
        raw = await readFile(safeManifest, "utf8");
      } catch {
        return abortBlobSweep();
      }
      try {
        const parsed = JSON.parse(raw) as ArtifactManifest;
        if (!parsed || !Array.isArray(parsed.files)) {
          return abortBlobSweep();
        }
        const hashed = normalizeAndHashManifest(parsed);
        if (hashed.artifactDigestHex !== dig) {
          return abortBlobSweep();
        }
        for (const f of hashed.canonicalManifest.files) {
          if (!isValidSha256Hex(f.sha256Hex)) return abortBlobSweep();
          liveBlobs.add(f.sha256Hex);
        }
      } catch {
        return abortBlobSweep();
      }
    }

    const shards = await readdir(this.blobsDir).catch(() => []);
    for (const shard of shards) {
      if (shard.length !== 2) continue;
      const shardDir = await this.assertSafeCasDescendant(path.join(this.blobsDir, shard), "directory");
      const files = await readdir(shardDir).catch(() => []);
      for (const dig of files) {
        if (dig.startsWith(".tmp-")) {
          const full = path.join(shardDir, dig);
          if (await isOldEnough(full)) await safeRmInsideCas(full, false);
          continue;
        }
        if (!isValidSha256Hex(dig) || liveBlobs.has(dig)) continue;
        const full = path.join(shardDir, dig);
        if (await isOldEnough(full)) {
          const safeFile = await this.assertSafeCasDescendant(full, "file");
          await rm(safeFile, { force: true });
          removedBlobs++;
        }
      }
    }

    const usageAfter = await this.getStorageUsage(policy);
    return {
      freedBytes: Math.max(0, before.totalBytes - usageAfter.totalBytes),
      removedSources,
      removedArtifacts,
      removedEvidence,
      removedCandidates,
      removedBlobs,
      usageAfter,
    };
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
