import { execFile } from "node:child_process";
import { constants as fsConstants, lstatSync, renameSync, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";

export class SandboxViolationError extends Error {
  readonly code = "SANDBOX_VIOLATION" as const;
  constructor(message: string) {
    super(message);
    this.name = "SandboxViolationError";
  }
}

export class WorkspaceFileHashConflictError extends Error {
  constructor(relPath: string) {
    super(`Workspace file changed: ${relPath}`);
    this.name = "WorkspaceFileHashConflictError";
  }
}

/** Case-folded reserved directories blocked on case-insensitive (macOS APFS/Windows) & POSIX FS. */
const FORBIDDEN_TOP_DIRS_LOWER = new Set([".git", ".pressmake", "node_modules"]);
const FORBIDDEN_ANY_SEGMENT_LOWER = new Set([".git", ".pressmake"]);
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB for source/text writes
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = process.platform === "win32" ? 0 : fsConstants.O_NONBLOCK;

/** Per-file async serialization queues keyed by `${canonicalRoot}::${relPosixLower}` */
const fileMutationQueues = new Map<string, Promise<void>>();

async function withFileLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileMutationQueues.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  fileMutationQueues.set(lockKey, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (fileMutationQueues.get(lockKey) === chained) {
      fileMutationQueues.delete(lockKey);
    }
  }
}

/** Use the same locks as regular workspace writes, including manifest read-modify-write. */
export function withWorkspaceFileLocks<T>(root: string, paths: readonly string[], fn: () => Promise<T>): Promise<T> {
  const keys = [...new Set(paths.map(p => p.toLowerCase()))].sort();
  // Asset tools acquire the manifest before writing any adopted file.
  const manifest = keys.indexOf("src/assets.manifest.json");
  if (manifest >= 0) keys.unshift(...keys.splice(manifest, 1));
  const next = (index: number): Promise<T> => index === keys.length ? fn()
    : withFileLock(root + "::" + keys[index], () => next(index + 1));
  return next(0);
}

type WindowsDriveKind = "local" | "remote" | "unknown";

const execFileAsync = promisify(execFile);
const DOS_ABSOLUTE_PATH = /^[a-zA-Z]:[\\/]/;
const DARWIN_SYSTEM_ROOT_LINKS = new Set(["/var", "/tmp", "/etc"]);

function normalizeLocalRootPath(rootPath: string, platform: NodeJS.Platform): string {
  if (/^[\\/]{2}[?.](?:[\\/]|$)/.test(rootPath)) {
    throw new SandboxViolationError(`Windows device namespace is forbidden: ${rootPath}`);
  }
  if (/^[\\/]{2}/.test(rootPath)) {
    throw new SandboxViolationError(`Network/UNC path is not supported: ${rootPath}`);
  }
  if (platform !== "win32") return path.resolve(rootPath);

  const isAbsolute = DOS_ABSOLUTE_PATH.test(rootPath);
  const name = isAbsolute ? rootPath.slice(2) : rootPath;
  // Disallow drive-relative paths, paths relative to an implicit drive root, and NTFS streams.
  if (!rootPath || /[:<>"|?*\x00-\x1f]/.test(name) || (!isAbsolute && /^[\\/]/.test(name))) {
    throw new SandboxViolationError(`Expected an absolute DOS path: ${rootPath}`);
  }
  const abs = isAbsolute ? path.win32.normalize(rootPath) : path.win32.resolve(rootPath);
  if (!DOS_ABSOLUTE_PATH.test(abs)) {
    throw new SandboxViolationError(`Expected an absolute DOS path: ${rootPath}`);
  }
  return abs;
}

function assertDriveKind(rootPath: string, kind: WindowsDriveKind): void {
  const drive = rootPath.slice(0, 2).toUpperCase();
  if (kind === "remote") {
    throw new SandboxViolationError(`Mapped network drive (${drive}) is not supported: ${rootPath}`);
  }
  if (kind !== "local") {
    throw new SandboxViolationError(`Unable to verify local non-network drive type (${drive}): ${rootPath}`);
  }
}

/** Synchronous path syntax guard for already-authorized workspace reads/writes. */
export function assertLocalNonNetworkRoot(
  rootPath: string,
  opts?: {
    platform?: NodeJS.Platform;
    probeDriveType?: (driveLetter: string) => WindowsDriveKind;
  },
): void {
  const platform = opts?.platform ?? process.platform;
  const abs = normalizeLocalRootPath(rootPath, platform);
  if (platform === "win32" && opts?.probeDriveType) {
    assertDriveKind(abs, opts.probeDriveType(abs[0]!.toUpperCase()));
  }
}

/** Authorizes and returns an absolute workspace path before any filesystem traversal. */
export async function assertLocalNonNetworkRootAsync(
  rootPath: string,
  opts?: { driveHelperPath?: string; timeoutMs?: number },
): Promise<string> {
  const abs = normalizeLocalRootPath(rootPath, process.platform);
  if (process.platform !== "win32") return abs;

  const driveRoot = path.win32.parse(abs).root.toUpperCase();
  const exe = opts?.driveHelperPath ??
    fileURLToPath(new URL("../dist/bin/pressmake-drive-type.exe", import.meta.url));
  let kind: WindowsDriveKind = "unknown";
  if (DOS_ABSOLUTE_PATH.test(exe)) {
    const timeout = opts?.timeoutMs ?? 10_000;
    const maxAttempts = opts?.timeoutMs === undefined ? 2 : 1;
    for (let attempt = 0; attempt < maxAttempts && kind === "unknown"; attempt += 1) {
      try {
        const { stdout } = await execFileAsync(exe, [driveRoot], {
          cwd: path.win32.dirname(exe),
          encoding: "utf8",
          env: { SystemRoot: process.env.SystemRoot || "C:\\Windows" },
          maxBuffer: 32,
          shell: false,
          timeout,
          windowsHide: true,
        });
        if (stdout === "2" || stdout === "3" || stdout === "6") kind = "local";
        if (stdout === "4") kind = "remote";
      } catch {
        // Spawn failure, excessive output or timeout leaves the drive unverified.
      }
    }
  }
  assertDriveKind(abs, kind);
  return abs;
}

type PathCheckOptions = { leaf?: "directory" | "file"; allowMissing?: boolean };

function* pathSegments(targetPath: string): Generator<string> {
  assertLocalNonNetworkRoot(targetPath);
  const absolute = path.resolve(targetPath);
  const { root } = path.parse(absolute);
  let current = root;
  yield current;
  for (const name of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, name);
    yield current;
  }
}

function assertPathEntry(
  segment: string,
  stats: Stats,
  isLeaf: boolean,
  kind?: PathCheckOptions["leaf"],
): void {
  if (stats.isSymbolicLink()) {
    const reason = isLeaf ? "Symlink/junction forbidden" : "Symlink ancestor forbidden (symlink/junction)";
    throw new SandboxViolationError(`${reason} at path segment: ${segment}`);
  }
  if ((kind === "directory" && !stats.isDirectory()) || (kind === "file" && !stats.isFile())) {
    throw new SandboxViolationError(`Expected ${kind} at path segment: ${segment}`);
  }
}

function isDarwinRootAlias(segment: string, isLeaf: boolean): boolean {
  return process.platform === "darwin" && !isLeaf && DARWIN_SYSTEM_ROOT_LINKS.has(segment);
}

/** Checks existing segments top-down so a symlink/junction is rejected before its children are accessed. */
export async function assertNoSymlinkPath(
  targetPath: string,
  options?: PathCheckOptions,
): Promise<void> {
  const leaf = path.resolve(targetPath);
  for (const segment of pathSegments(targetPath)) {
    const isLeaf = segment === leaf;
    if (isDarwinRootAlias(segment, isLeaf)) continue;
    try {
      assertPathEntry(segment, await lstat(segment), isLeaf, isLeaf ? options?.leaf : "directory");
    } catch (err) {
      if (options?.allowMissing && (err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
  }
}

/** Synchronous variant for opening the native SQLite handle. */
export function assertNoSymlinkPathSync(targetPath: string, options?: PathCheckOptions): void {
  const leaf = path.resolve(targetPath);
  for (const segment of pathSegments(targetPath)) {
    const isLeaf = segment === leaf;
    if (isDarwinRootAlias(segment, isLeaf)) continue;
    const stats = lstatSync(segment, { throwIfNoEntry: !options?.allowMissing });
    if (!stats) return;
    assertPathEntry(segment, stats, isLeaf, isLeaf ? options?.leaf : "directory");
  }
}

export async function renameWithWindowsRetry(
  src: string,
  dest: string,
  signal?: AbortSignal,
  beforeAttempt?: () => void,
): Promise<void> {
  const maxAttempts = process.platform === "win32" ? 5 : 1;
  let delayMs = 20;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal?.throwIfAborted();
    beforeAttempt?.();
    try {
      // Avoid yielding between a caller's final filesystem checks and publication.
      if (beforeAttempt) renameSync(src, dest);
      else await rename(src, dest);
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

export function isForbiddenWorkspaceSegment(segment: string, isTopLevel: boolean, allowNodeModules = false): boolean {
  const lower = segment.replace(/[. ]+$/, "").toLowerCase();
  if (FORBIDDEN_ANY_SEGMENT_LOWER.has(lower)) return true;
  if (isTopLevel && FORBIDDEN_TOP_DIRS_LOWER.has(lower)) {
    return !(allowNodeModules && lower === "node_modules");
  }
  return false;
}

function assertCleanNormalizedPath(
  relativePosixPath: string,
  opts?: { allowNodeModules?: boolean },
): { normalized: string; segments: string[] } {
  let normalized: string;
  try {
    normalized = assertSafeRelativePosixPath(relativePosixPath);
  } catch (err) {
    throw new SandboxViolationError(
      err instanceof Error ? err.message : `Unsafe workspace path: ${relativePosixPath}`,
    );
  }

  const segments = normalized.split("/");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (isForbiddenWorkspaceSegment(seg, i === 0, opts?.allowNodeModules)) {
      throw new SandboxViolationError(
        `Access to restricted directory/segment "${seg}" is forbidden`,
      );
    }
  }
  return { normalized, segments };
}

export function isOutsideRoot(relativePath: string): boolean {
  return relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath);
}

/**
 * Resolves a workspace-relative POSIX path strictly inside `workspaceRoot`.
 * - Case-folds reserved directory names (`.git`, `.pressmake`, `node_modules`) to defeat APFS bypasses
 * - Walks segment-by-segment from trusted canonical root rejecting ANY symlink (internal or external!)
 * - Re-checks deepest existing realpath against canonical root AND reserved directory names
 */
export async function resolveWorkspacePath(
  workspaceRoot: string,
  relativePosixPath: string,
  opts?: { allowMissingLeaf?: boolean; allowNodeModules?: boolean },
): Promise<string> {
  assertLocalNonNetworkRoot(workspaceRoot);
  const { normalized, segments } = assertCleanNormalizedPath(relativePosixPath, opts);
  await assertNoSymlinkPath(workspaceRoot, { leaf: "directory" });
  const expectedRoot = await lstat(workspaceRoot, { bigint: true });
  const canonicalRoot = await realpath(workspaceRoot);
  assertLocalNonNetworkRoot(canonicalRoot);
  const actualRoot = await lstat(canonicalRoot, { bigint: true });
  if (!expectedRoot.isDirectory() || !actualRoot.isDirectory() ||
      expectedRoot.dev !== actualRoot.dev || expectedRoot.ino !== actualRoot.ino) {
    throw new SandboxViolationError(`Workspace root changed during path resolution: ${workspaceRoot}`);
  }
  const candidate = path.resolve(canonicalRoot, normalized);
  const relFromRoot = path.relative(canonicalRoot, candidate);
  if (isOutsideRoot(relFromRoot)) {
    throw new SandboxViolationError(`Path escapes workspace root: ${relativePosixPath}`);
  }

  // Walk segment-by-segment from trusted canonicalRoot rejecting every symlink along the chain.
  let cur = canonicalRoot;
  let deepestExisting = canonicalRoot;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    cur = path.join(cur, seg);
    const isLeaf = i === segments.length - 1;
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        throw new SandboxViolationError(
          `Symlink forbidden at segment "${seg}" in workspace path: ${relativePosixPath}`,
        );
      }
      if (!isLeaf && !st.isDirectory()) {
        throw new SandboxViolationError(
          `Parent segment "${seg}" is not a directory in path: ${relativePosixPath}`,
        );
      }
      deepestExisting = cur;
    } catch (err) {
      if (err instanceof SandboxViolationError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        if (!opts?.allowMissingLeaf) {
          throw err;
        }
        break;
      }
      throw err;
    }
  }

  const realDeepest = await realpath(deepestExisting);
  const deepestRel = path.relative(canonicalRoot, realDeepest);
  if (isOutsideRoot(deepestRel)) {
    throw new SandboxViolationError(`Resolved path escapes workspace root: ${relativePosixPath}`);
  }
  if (deepestRel) {
    const resolvedSegs = deepestRel.split(path.sep);
    for (let i = 0; i < resolvedSegs.length; i++) {
      if (isForbiddenWorkspaceSegment(resolvedSegs[i]!, i === 0, opts?.allowNodeModules)) {
        throw new SandboxViolationError(
          `Path resolves into restricted directory "${resolvedSegs[i]}"`,
        );
      }
    }
  }

  return candidate;
}

/** Recheck the canonical path and compare its identity with the opened handle before reading. */
export async function openVerifiedRegularFile(filePath: string): Promise<FileHandle> {
  await assertNoSymlinkPath(filePath, { leaf: "file" });
  const expected = await lstat(filePath, { bigint: true });
  const handle = await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    await assertNoSymlinkPath(filePath, { leaf: "file" });
    const current = await lstat(filePath, { bigint: true });
    if (!opened.isFile() || !expected.isFile() || !current.isFile() ||
        opened.dev !== expected.dev || opened.ino !== expected.ino ||
        opened.dev !== current.dev || opened.ino !== current.ino) {
      throw new SandboxViolationError(`File changed while opening: ${filePath}`);
    }
    return handle;
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

export async function readRegularFileBounded(
  filePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid file read limit");
  signal?.throwIfAborted();
  const handle = await openVerifiedRegularFile(filePath);
  const tooLarge = () => new SandboxViolationError(`File exceeds read limit (${maxBytes} bytes): ${filePath}`);
  try {
    const { size } = await handle.stat();
    if (size > maxBytes) throw tooLarge();
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      signal?.throwIfAborted();
      const expected = total === 0 ? size + 1 : 64 * 1024;
      const chunk = Buffer.allocUnsafe(Math.min(expected, 64 * 1024, maxBytes - total + 1));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      signal?.throwIfAborted();
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw tooLarge();
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

export async function ensureParentDirsNoSymlink(
  canonicalRoot: string,
  segments: string[],
  createdParents?: string[],
): Promise<string> {
  let cur = canonicalRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    cur = path.join(cur, seg);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        throw new SandboxViolationError(`Symlink parent directory forbidden: ${seg}`);
      }
      if (!st.isDirectory()) {
        throw new SandboxViolationError(`Parent path segment "${seg}" is not a directory`);
      }
    } catch (err) {
      if (err instanceof SandboxViolationError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        try {
          await mkdir(cur);
          createdParents?.push(cur);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        const st = await lstat(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new SandboxViolationError(`Created parent "${seg}" failed directory check`);
        }
      } else {
        throw err;
      }
    }
  }
  return cur;
}

export interface RestrictedWorkspaceOps {
  readBytes(relPath: string, options?: { maxFileBytes: number; signal?: AbortSignal }): Promise<Buffer>;
  writeBytes(relPath: string, bytes: Uint8Array, options?: {
    maxFileBytes: number;
    signal?: AbortSignal;
    /** Null expects a missing file. An identical result is always safe to collect again. */
    expectedBaseHash?: string | null;
  }): Promise<{ bytes: number }>;
  statFile(relPath: string): Promise<{ bytes: number; identity: string }>;
  readText(relPath: string): Promise<string>;
  writeText(relPath: string, content: string): Promise<{ bytes: number }>;
  editText(
    relPath: string,
    target: string,
    replacement: string,
    opts?: { replaceAll?: boolean },
  ): Promise<{ occurrences: number }>;
  /** Return undefined to leave the file untouched. The transform runs under the file lock. */
  updateJsonFile<T>(relPath: string, transform: (parsed: unknown) => T | Promise<T>): Promise<T>;
  deleteFile(relPath: string, expectedBaseHash?: string): Promise<void>;
  withWriteLocks?<T>(
    paths: readonly string[],
    run: (files: Pick<RestrictedWorkspaceOps, "readBytes" | "writeBytes" | "deleteFile">) => Promise<T>,
  ): Promise<T>;
  listFiles(subDir?: string): Promise<string[]>;
}

export async function workspaceFileIdentity(
  statFile: RestrictedWorkspaceOps["statFile"], relPath: string,
): Promise<string | undefined> {
  try {
    return (await statFile(relPath)).identity;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return undefined;
  }
}

/**
 * Stage 1 restricted workspace tool boundary (no arbitrary shell access).
 * Shared by Pi tools, `LocalCasStore.restoreSource`, and `adoptCandidateIntoSlot`:
 * - Case-folded reserved directory protection
 * - Segment-by-segment symlink rejection + `O_NOFOLLOW` open/write
 * - Per-file serialized read-modify-write queue (prevents parallel edit clobbering)
 * - Unique-match default in `editText`
 */
export function createRestrictedWorkspaceOps(
  workspaceRoot: string,
  options?: { maxFileBytes?: number },
): RestrictedWorkspaceOps {
  const defaultMaxBytes = options?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

  async function readBytesUnlocked(
    relPath: string, maxBytes = defaultMaxBytes, signal?: AbortSignal,
  ): Promise<Buffer> {
    const abs = await resolveWorkspacePath(workspaceRoot, relPath);
    return readRegularFileBounded(abs, maxBytes, signal);
  }

  async function writeBytesUnlocked(
    relPath: string, bytes: Uint8Array, maxBytes = defaultMaxBytes,
    signal?: AbortSignal, expectedBaseHash?: string | null,
  ): Promise<{ bytes: number }> {
    if (bytes.byteLength > maxBytes) {
      throw new SandboxViolationError(`Write exceeds size limit (${maxBytes} bytes): ${relPath}`);
    }
    const { segments } = assertCleanNormalizedPath(relPath);
    const abs = await resolveWorkspacePath(workspaceRoot, relPath, { allowMissingLeaf: true });
    const canonicalRoot = await realpath(workspaceRoot);
    signal?.throwIfAborted();
    const parentDir = await ensureParentDirsNoSymlink(canonicalRoot, segments);

    // Ensure target itself is not a symlink or directory before atomic replacement
    try {
      const existing = await lstat(abs);
      if (existing.isSymbolicLink()) {
        throw new SandboxViolationError(`Refusing to overwrite symlink: ${relPath}`);
      }
      if (existing.isDirectory()) {
        throw new SandboxViolationError(`Refusing to overwrite directory as file: ${relPath}`);
      }
    } catch (err) {
      if (err instanceof SandboxViolationError) throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    signal?.throwIfAborted();
    const tmpPath = path.join(parentDir, `.pm-tmp-${randomUUID()}`);
    const flags =
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW;
    const fh = await open(tmpPath, flags, 0o644);
    try {
      await fh.writeFile(bytes, { signal });
      await fh.sync();
    } catch (err) {
      await fh.close().catch(() => {});
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
    await fh.close();

    try {
      // Re-verify parent and target non-symlink right before rename
      const realParent = await realpath(parentDir);
      const relParent = path.relative(canonicalRoot, realParent);
      if (isOutsideRoot(relParent)) {
        throw new SandboxViolationError(`Parent directory escaped workspace root: ${relPath}`);
      }
      if (expectedBaseHash !== undefined) {
        const before = lstatSync(abs, { bigint: true, throwIfNoEntry: false });
        const assertDestinationUnchanged = () => {
          assertNoSymlinkPathSync(parentDir, { leaf: "directory" });
          const current = lstatSync(abs, { bigint: true, throwIfNoEntry: false });
          if (before?.ino !== current?.ino || before?.dev !== current?.dev || before?.size !== current?.size ||
              before?.mtimeNs !== current?.mtimeNs || before?.ctimeNs !== current?.ctimeNs) {
            throw new WorkspaceFileHashConflictError(relPath);
          }
        };
        let currentHash: string | null = null;
        try {
          if (before) currentHash = sha256Hex(await readBytesUnlocked(relPath, maxBytes, signal));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new WorkspaceFileHashConflictError(relPath);
          throw err;
        }
        if (currentHash !== expectedBaseHash) {
          if (currentHash !== sha256Hex(bytes)) throw new WorkspaceFileHashConflictError(relPath);
          assertDestinationUnchanged();
          await unlink(tmpPath);
          return { bytes: bytes.byteLength };
        }
        await renameWithWindowsRetry(tmpPath, abs, signal, assertDestinationUnchanged);
      } else {
        await renameWithWindowsRetry(tmpPath, abs, signal);
      }
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }

    return { bytes: bytes.byteLength };
  }

  async function lockKeyFor(relPath: string): Promise<string> {
    const { normalized } = assertCleanNormalizedPath(relPath);
    const canonicalRoot = await realpath(workspaceRoot);
    return `${canonicalRoot}::${normalized.toLowerCase()}`;
  }

  async function deleteFileUnlocked(relPath: string, expectedBaseHash?: string): Promise<void> {
    const abs = await resolveWorkspacePath(workspaceRoot, relPath);
    const st = await lstat(abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new SandboxViolationError(`Cannot delete non-regular file or symlink: ${relPath}`);
    }
    if (expectedBaseHash !== undefined && sha256Hex(await readBytesUnlocked(relPath)) !== expectedBaseHash) {
      throw new SandboxViolationError(`File changed before deletion: ${relPath}`);
    }
    await unlink(abs);
  }

  return {
    async readBytes(relPath, opts) {
      return readBytesUnlocked(relPath, opts?.maxFileBytes, opts?.signal);
    },

    async writeBytes(relPath, bytes, opts) {
      const key = await lockKeyFor(relPath);
      return withFileLock(key, () =>
        writeBytesUnlocked(relPath, bytes, opts?.maxFileBytes, opts?.signal, opts?.expectedBaseHash));
    },

    async statFile(relPath) {
      const st = await lstat(await resolveWorkspacePath(workspaceRoot, relPath), { bigint: true });
      if (!st.isFile()) throw new SandboxViolationError(`Expected regular file: ${relPath}`);
      return { bytes: Number(st.size), identity: `${st.dev}:${st.ino}` };
    },

    async readText(relPath: string): Promise<string> {
      const buf = await readBytesUnlocked(relPath);
      return buf.toString("utf8");
    },

    async writeText(relPath: string, content: string): Promise<{ bytes: number }> {
      const buf = Buffer.from(content, "utf8");
      const key = await lockKeyFor(relPath);
      return withFileLock(key, () => writeBytesUnlocked(relPath, buf));
    },

    async editText(
      relPath: string,
      target: string,
      replacement: string,
      opts?: { replaceAll?: boolean },
    ): Promise<{ occurrences: number }> {
      if (!target) {
        throw new Error("editText target must be non-empty");
      }
      const key = await lockKeyFor(relPath);
      return withFileLock(key, async () => {
        const existing = (await readBytesUnlocked(relPath)).toString("utf8");
        const parts = existing.split(target);
        const occurrences = parts.length - 1;
        if (occurrences === 0) {
          throw new Error(`Target text not found in ${relPath}`);
        }
        if (occurrences > 1 && !opts?.replaceAll) {
          throw new Error(
            `Found ${occurrences} occurrences of target text in ${relPath}; provide a more specific unique snippet or pass replaceAll=true`,
          );
        }
        const updated = parts.join(replacement);
        await writeBytesUnlocked(relPath, Buffer.from(updated, "utf8"));
        return { occurrences };
      });
    },

    async updateJsonFile<T>(relPath: string, transform: (parsed: unknown) => T | Promise<T>): Promise<T> {
      const key = await lockKeyFor(relPath);
      return withFileLock(key, async () => {
        const raw = await readBytesUnlocked(relPath);
        const parsed: unknown = JSON.parse(raw.toString("utf8"));
        const updated = await transform(parsed);
        if (updated === undefined) return updated;
        const serialized = `${JSON.stringify(updated, null, 2)}\n`;
        await writeBytesUnlocked(relPath, Buffer.from(serialized, "utf8"), defaultMaxBytes, undefined, sha256Hex(raw));
        return updated;
      });
    },

    async deleteFile(relPath: string, expectedBaseHash?: string): Promise<void> {
      const key = await lockKeyFor(relPath);
      return withFileLock(key, () => deleteFileUnlocked(relPath, expectedBaseHash));
    },

    async withWriteLocks(paths, run) {
      const lockedPaths = paths.map((relative) => assertCleanNormalizedPath(relative).normalized);
      const allowed = new Set(lockedPaths);
      const requireLockedPath = (relative: string): string => {
        const normalized = assertCleanNormalizedPath(relative).normalized;
        if (!allowed.has(normalized)) throw new SandboxViolationError(`File is outside the workspace write batch: ${relative}`);
        return normalized;
      };
      const root = await realpath(workspaceRoot);
      return withWorkspaceFileLocks(root, lockedPaths, () => run({
        readBytes: (relative, opts) => readBytesUnlocked(requireLockedPath(relative), opts?.maxFileBytes, opts?.signal),
        writeBytes: (relative, bytes, opts) =>
          writeBytesUnlocked(requireLockedPath(relative), bytes, opts?.maxFileBytes, opts?.signal, opts?.expectedBaseHash),
        deleteFile: (relative, expectedBaseHash) => deleteFileUnlocked(requireLockedPath(relative), expectedBaseHash),
      }));
    },

    async listFiles(subDir?: string): Promise<string[]> {
      const startAbs = subDir
        ? await resolveWorkspacePath(workspaceRoot, subDir)
        : await realpath(workspaceRoot);
      const canonicalRoot = await realpath(workspaceRoot);
      const out: string[] = [];

      async function walk(dir: string): Promise<void> {
        const entries = await readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const full = path.join(dir, entry.name);
          const relPosix = path.relative(canonicalRoot, full).split(path.sep).join("/");
          const segs = relPosix.split("/");
          if (segs.some((s, idx) => isForbiddenWorkspaceSegment(s, idx === 0))) continue;
          if (entry.isDirectory()) {
            await walk(full);
          } else if (entry.isFile()) {
            out.push(relPosix);
          }
        }
      }

      await walk(startAbs);
      return out.sort();
    },
  };
}

/**
 * Shared hardened boundary for removing tracked workspace files and stale tracked directories
 * during snapshot restoration (never touches case-folded ignored dirs, rejects any symlink,
 * and re-verifies every removed path stays strictly within canonicalRoot).
 */
export async function clearTrackedWorkspaceFiles(
  workspaceRoot: string,
  ignoredTopDirsLower: ReadonlySet<string>,
): Promise<void> {
  const canonicalRoot = await realpath(workspaceRoot);
  const { rmdir } = await import("node:fs/promises");

  async function cleanDir(dir: string, depth: number): Promise<void> {
    const realDir = await realpath(dir);
    const relDir = path.relative(canonicalRoot, realDir);
    if (isOutsideRoot(relDir)) {
      throw new SandboxViolationError(`Directory escaped workspace root during cleanup: ${dir}`);
    }
    const entries = await readdir(realDir, { withFileTypes: true });
    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      if (depth === 0 && ignoredTopDirsLower.has(lower)) {
        continue;
      }
      if (isForbiddenWorkspaceSegment(entry.name, depth === 0)) {
        continue;
      }
      const full = path.join(realDir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new SandboxViolationError(
          `Refusing to restore over symlink inside workspace: ${full}`,
        );
      }
      if (st.isDirectory()) {
        await cleanDir(full, depth + 1);
        await rmdir(full);
      } else {
        await unlink(full);
      }
    }
  }

  await cleanDir(canonicalRoot, 0);
}
