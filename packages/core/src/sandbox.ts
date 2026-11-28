import { execFileSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";

export class SandboxViolationError extends Error {
  readonly code = "SANDBOX_VIOLATION" as const;
  constructor(message: string) {
    super(message);
    this.name = "SandboxViolationError";
  }
}

/** Case-folded reserved directories blocked on case-insensitive (macOS APFS/Windows) & POSIX FS. */
const FORBIDDEN_TOP_DIRS_LOWER = new Set([".git", ".pressmake", "node_modules"]);
const FORBIDDEN_ANY_SEGMENT_LOWER = new Set([".git", ".pressmake"]);
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB for source/text writes
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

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

const winDriveTypeCache = new Map<string, "local" | "remote">();

function parseWindowsDriveTypeCode(raw: string): "local" | "remote" | "unknown" {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return "unknown";
  const code = Number.parseInt(trimmed, 10);
  // .NET System.IO.DriveType (matches Win32 GetDriveTypeW):
  // 2 = Removable, 3 = Fixed, 4 = Network, 6 = Ram
  if (code === 3 || code === 2 || code === 6) return "local";
  if (code === 4) return "remote";
  return "unknown";
}

function probeWindowsDriveType(driveLetter: string): "local" | "remote" | "unknown" {
  const key = driveLetter.toUpperCase();
  if (!/^[A-Z]$/.test(key)) return "unknown";
  const cached = winDriveTypeCache.get(key);
  if (cached) return cached;

  const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
  const psCandidates = [
    path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    "powershell.exe",
    "pwsh.exe",
  ];
  const psCommand = `(New-Object System.IO.DriveInfo '${key}').DriveType.value__`;

  for (const exe of psCandidates) {
    try {
      // CRITICAL on Windows GUI-subsystem processes (e.g. Electron UtilityProcess):
      // PowerShell 5.1 hangs waiting for stdin unless BOTH `-InputFormat None` AND
      // `stdio: ["ignore", "pipe", "pipe"]` are explicitly passed!
      const out = execFileSync(
        exe,
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-InputFormat",
          "None",
          "-OutputFormat",
          "Text",
          "-Command",
          psCommand,
        ],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 8000,
          windowsHide: true,
        },
      );
      const kind = parseWindowsDriveTypeCode(out);
      if (kind === "local" || kind === "remote") {
        winDriveTypeCache.set(key, kind);
        return kind;
      }
      return "unknown";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        continue;
      }
      // Binary existed but failed/timed out; try next candidate only if another binary exists
    }
  }
  return "unknown";
}

/**
 * Rejects Windows UNC network shares, Windows mapped network drives (`DRIVE_REMOTE`),
 * and unverifiable Windows drive types (fail-closed) where SQLite WAL & local atomic
 * rename guarantees do not hold.
 */
export function assertLocalNonNetworkRoot(
  rootPath: string,
  opts?: {
    platform?: NodeJS.Platform;
    probeDriveType?: (driveLetter: string) => "local" | "remote" | "unknown";
  },
): void {
  if (
    rootPath.startsWith("\\\\") ||
    rootPath.startsWith("//") ||
    /^\\\\\?\\UNC\\/i.test(rootPath)
  ) {
    throw new SandboxViolationError(
      `Network/UNC path is not supported for active Press Make workspace or ledger: ${rootPath}`,
    );
  }
  const platform = opts?.platform ?? process.platform;
  if (platform === "win32") {
    const driveMatch = /^(?:\\\\\?\\)?([a-zA-Z]):[\\/]/.exec(rootPath);
    if (driveMatch?.[1]) {
      const probe = opts?.probeDriveType ?? probeWindowsDriveType;
      const driveKind = probe(driveMatch[1]);
      if (driveKind === "remote") {
        throw new SandboxViolationError(
          `Mapped network drive (${driveMatch[1].toUpperCase()}:) is not supported for active Press Make workspace or ledger: ${rootPath}`,
        );
      }
      if (driveKind !== "local") {
        throw new SandboxViolationError(
          `Unable to verify local non-network drive type (${driveMatch[1].toUpperCase()}:) for active Press Make workspace or ledger: ${rootPath}`,
        );
      }
    }
  }
}

async function renameWithWindowsRetry(src: string, dest: string): Promise<void> {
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
  const canonicalRoot = await realpath(workspaceRoot);
  assertLocalNonNetworkRoot(canonicalRoot);
  const candidate = path.resolve(canonicalRoot, normalized);
  const relFromRoot = path.relative(canonicalRoot, candidate);
  if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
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
  if (deepestRel.startsWith("..") || path.isAbsolute(deepestRel)) {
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

async function ensureParentDirsNoSymlink(
  canonicalRoot: string,
  segments: string[],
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
        await mkdir(cur);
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
  readBytes(relPath: string): Promise<Buffer>;
  writeBytes(relPath: string, bytes: Uint8Array): Promise<{ bytes: number }>;
  readText(relPath: string): Promise<string>;
  writeText(relPath: string, content: string): Promise<{ bytes: number }>;
  editText(
    relPath: string,
    target: string,
    replacement: string,
    opts?: { replaceAll?: boolean },
  ): Promise<{ occurrences: number }>;
  updateJsonFile<T>(relPath: string, transform: (parsed: unknown) => T): Promise<T>;
  deleteFile(relPath: string): Promise<void>;
  listFiles(subDir?: string): Promise<string[]>;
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
  const maxBytes = options?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

  async function readBytesUnlocked(relPath: string): Promise<Buffer> {
    const abs = await resolveWorkspacePath(workspaceRoot, relPath);
    const fh = await open(abs, fsConstants.O_RDONLY | O_NOFOLLOW);
    try {
      const st = await fh.stat();
      if (!st.isFile()) {
        throw new SandboxViolationError(`Path is not a regular file: ${relPath}`);
      }
      if (st.size > maxBytes) {
        throw new SandboxViolationError(`File exceeds read limit (${maxBytes} bytes): ${relPath}`);
      }
      return await fh.readFile();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        throw new SandboxViolationError(`Symlink open refused (O_NOFOLLOW): ${relPath}`);
      }
      throw err;
    } finally {
      await fh.close();
    }
  }

  async function writeBytesUnlocked(relPath: string, bytes: Uint8Array): Promise<{ bytes: number }> {
    if (bytes.byteLength > maxBytes) {
      throw new SandboxViolationError(`Write exceeds size limit (${maxBytes} bytes): ${relPath}`);
    }
    const { segments } = assertCleanNormalizedPath(relPath);
    const abs = await resolveWorkspacePath(workspaceRoot, relPath, { allowMissingLeaf: true });
    const canonicalRoot = await realpath(workspaceRoot);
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

    const tmpPath = path.join(parentDir, `.pm-tmp-${randomUUID()}`);
    const flags =
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW;
    const fh = await open(tmpPath, flags, 0o644);
    try {
      await fh.writeFile(bytes);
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
      if (relParent.startsWith("..") || path.isAbsolute(relParent)) {
        throw new SandboxViolationError(`Parent directory escaped workspace root: ${relPath}`);
      }
      await renameWithWindowsRetry(tmpPath, abs);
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

  return {
    async readBytes(relPath: string): Promise<Buffer> {
      return readBytesUnlocked(relPath);
    },

    async writeBytes(relPath: string, bytes: Uint8Array): Promise<{ bytes: number }> {
      const key = await lockKeyFor(relPath);
      return withFileLock(key, () => writeBytesUnlocked(relPath, bytes));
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

    async updateJsonFile<T>(relPath: string, transform: (parsed: unknown) => T): Promise<T> {
      const key = await lockKeyFor(relPath);
      return withFileLock(key, async () => {
        const raw = (await readBytesUnlocked(relPath)).toString("utf8");
        const parsed: unknown = JSON.parse(raw);
        const updated = transform(parsed);
        const serialized = `${JSON.stringify(updated, null, 2)}\n`;
        await writeBytesUnlocked(relPath, Buffer.from(serialized, "utf8"));
        return updated;
      });
    },

    async deleteFile(relPath: string): Promise<void> {
      const key = await lockKeyFor(relPath);
      await withFileLock(key, async () => {
        const abs = await resolveWorkspacePath(workspaceRoot, relPath);
        const st = await lstat(abs);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new SandboxViolationError(`Cannot delete non-regular file or symlink: ${relPath}`);
        }
        await unlink(abs);
      });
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
    if (relDir.startsWith("..") || path.isAbsolute(relDir)) {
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
