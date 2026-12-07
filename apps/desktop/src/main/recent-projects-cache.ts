import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, unlinkSync, type BigIntStats } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import {
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  probeImageBytes,
  readRegularFileBounded,
  renameWithWindowsRetry,
  type ProbedImageInfo,
} from "@pressmake/core";

export type CoverProbeOptions = NonNullable<Parameters<typeof probeImageBytes>[1]>;

export interface LedgerQuickStats {
  name?: string;
  previewRev: number | null;
  revisionCount: number;
  updatedAt?: string;
}

export interface CachedCoverEntry {
  extension: ProbedImageInfo["extension"];
  dataUrl: string;
  width: number;
}

export interface CoverFileStat {
  canonicalPath: string;
  mtimeKey: string;
  size: number;
  fileIdentity?: string;
}

export interface DirectoryRegularFiles {
  readonly names: ReadonlySet<string>;
  readonly lowerToActual: ReadonlyMap<string, string>;
  readonly entries: readonly { name: string }[];
}

export const DEFAULT_COVER_MEM_CACHE_MAX_ENTRIES = 128;
export const DEFAULT_LEDGER_MEM_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_DISK_BYTES_MEM_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_DISK_BYTES_TTL_MS = 30_000;
export const DEFAULT_DISK_CACHE_MAX_FILES = 128;
export const DEFAULT_DISK_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const MAX_DISK_BYTES_WATCHED_FILES = 16;

export interface MeasuredProjectDiskBytes {
  readonly bytes: number;
  readonly watchedFiles?: readonly string[];
}

interface CachedLedgerEntry {
  signature: string;
  stats: LedgerQuickStats;
}

interface CachedDiskBytesEntry {
  fingerprint: string;
  watchedFiles: readonly string[];
  bytes: number;
  cachedAtMs: number;
}

export const COVER_THUMBNAIL_CACHE_DIRNAME = "cover-thumb-cache";
const THUMBNAIL_FILENAME = /^[a-f0-9]{64}\.png$/;
const THUMBNAIL_TEMP_FILENAME = /^[a-f0-9]{64}\.png\.tmp-[a-f0-9-]{36}$/;

function fileSignature(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.ctimeNs}:${st.mtimeNs}:${st.size}`;
}

async function optionalPathSignature(targetPath: string): Promise<string> {
  try {
    const st = await lstat(targetPath, { bigint: true });
    if (st.isSymbolicLink()) return "S";
    const kind = st.isDirectory() ? "D" : st.isFile() ? "F" : "O";
    return `${kind}:${fileSignature(st)}`;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return "-";
    return `E:${code ?? "unknown"}`;
  }
}

/**
 * Computes a fast O(1) metadata fingerprint for a project directory's disk usage:
 * project root, `.pressmake/`, `project.json`, `ledger.sqlite` + WAL, `assets/`, `src/`,
 * CAS subdirs, plus a small bounded sample of observed non-CAS regular files (to catch
 * in-place file overwrites without walking thousands of files).
 */
export async function computeProjectDiskBytesFingerprint(
  projectDir: string,
  watchedFiles: readonly string[] = [],
): Promise<string> {
  const metaDir = path.join(projectDir, ".pressmake");
  const casDir = path.join(metaDir, "cas");
  const basePaths = [
    projectDir,
    metaDir,
    path.join(metaDir, "project.json"),
    path.join(metaDir, "ledger.sqlite"),
    path.join(metaDir, "ledger.sqlite-wal"),
    path.join(projectDir, "assets"),
    path.join(projectDir, "src"),
    casDir,
    path.join(casDir, "blobs"),
    path.join(casDir, "artifacts"),
    path.join(casDir, "sources"),
  ];
  const boundedWatched = watchedFiles.slice(0, MAX_DISK_BYTES_WATCHED_FILES);
  const allTargets = [...basePaths, ...boundedWatched];
  const sigs = await Promise.all(allTargets.map((p) => optionalPathSignature(p)));
  return sigs.join("\0");
}

function ledgerSignature(ledgerPath: string): string {
  // SQLite also opens the WAL/SHM by name, so validate them even on a cache hit.
  assertNoSymlinkPathSync(ledgerPath, { leaf: "file" });
  const ledger = lstatSync(ledgerPath, { bigint: true });
  const wal = lstatSync(`${ledgerPath}-wal`, { bigint: true, throwIfNoEntry: false });
  const shm = lstatSync(`${ledgerPath}-shm`, { throwIfNoEntry: false });
  if (!ledger.isFile() || (wal && !wal.isFile()) || (shm && !shm.isFile())) {
    throw new Error("Ledger and its sidecars must be regular files");
  }
  return `${fileSignature(ledger)}\0${wal ? fileSignature(wal) : ""}`;
}

class BoundedLruCache<K, V> {
  private readonly map = new Map<K, V>();

  constructor(private readonly maxEntries: number) {}

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.maxEntries <= 0) return;
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next();
      if (!oldest.done) {
        this.map.delete(oldest.value);
      }
    }
    this.map.set(key, value);
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

export function computeCoverCacheKey(stat: CoverFileStat, bundledInAsar = false): string {
  return `${bundledInAsar ? "asar" : "fs"}\0${stat.canonicalPath}\0${stat.mtimeKey}\0${stat.size}\0${stat.fileIdentity ?? ""}`;
}

export function computeCoverDiskHash(stat: CoverFileStat): string {
  return createHash("sha256")
    .update(computeCoverCacheKey(stat))
    .digest("hex");
}

export async function listRegularFilesInVerifiedDir(
  dirPath: string,
): Promise<DirectoryRegularFiles | null> {
  try {
    await assertNoSymlinkPath(dirPath, { leaf: "directory" });
    const dirents = await readdir(dirPath, { withFileTypes: true });
    const names = new Set<string>();
    const lowerToActual = new Map<string, string>();
    const entries: Array<{ name: string }> = [];
    for (const ent of dirents) {
      if (!ent.isFile()) continue;
      names.add(ent.name);
      const lower = ent.name.toLowerCase();
      if (!lowerToActual.has(lower)) {
        lowerToActual.set(lower, ent.name);
      }
      entries.push({ name: ent.name });
    }
    return { names, lowerToActual, entries };
  } catch {
    return null;
  }
}

export function resolveExistingFilename(
  listing: DirectoryRegularFiles | null,
  wantedName: string,
): string | null {
  if (!listing) return null;
  if (listing.names.has(wantedName)) return wantedName;
  if (process.platform === "win32" || process.platform === "darwin") {
    return listing.lowerToActual.get(wantedName.toLowerCase()) ?? null;
  }
  return null;
}

export class RecentProjectsCache {
  private readonly coverMemCache: BoundedLruCache<string, CachedCoverEntry>;
  private readonly ledgerMemCache: BoundedLruCache<string, CachedLedgerEntry>;
  private readonly diskBytesMemCache: BoundedLruCache<string, CachedDiskBytesEntry>;
  private readonly diskBytesTtlMs: number;
  private readonly now: () => number;
  private readonly maxDiskFiles: number;
  private readonly maxDiskBytes: number;
  private diskWrites: Promise<void> = Promise.resolve();

  constructor(opts?: {
    maxCoverEntries?: number;
    maxLedgerEntries?: number;
    maxDiskBytesEntries?: number;
    diskBytesTtlMs?: number;
    now?: () => number;
    maxDiskFiles?: number;
    maxDiskBytes?: number;
  }) {
    this.coverMemCache = new BoundedLruCache(
      opts?.maxCoverEntries ?? DEFAULT_COVER_MEM_CACHE_MAX_ENTRIES,
    );
    this.ledgerMemCache = new BoundedLruCache(
      opts?.maxLedgerEntries ?? DEFAULT_LEDGER_MEM_CACHE_MAX_ENTRIES,
    );
    this.diskBytesMemCache = new BoundedLruCache(
      opts?.maxDiskBytesEntries ?? DEFAULT_DISK_BYTES_MEM_CACHE_MAX_ENTRIES,
    );
    this.diskBytesTtlMs = Math.max(0, opts?.diskBytesTtlMs ?? DEFAULT_DISK_BYTES_TTL_MS);
    this.now = opts?.now ?? (() => Date.now());
    this.maxDiskFiles = opts?.maxDiskFiles ?? DEFAULT_DISK_CACHE_MAX_FILES;
    this.maxDiskBytes = opts?.maxDiskBytes ?? DEFAULT_DISK_CACHE_MAX_BYTES;
  }

  clear(): void {
    this.coverMemCache.clear();
    this.ledgerMemCache.clear();
    this.diskBytesMemCache.clear();
  }

  get coverMemorySize(): number {
    return this.coverMemCache.size;
  }

  get ledgerMemorySize(): number {
    return this.ledgerMemCache.size;
  }

  get diskBytesMemorySize(): number {
    return this.diskBytesMemCache.size;
  }

  invalidateDiskBytes(projectDir?: string): void {
    if (projectDir === undefined) {
      this.diskBytesMemCache.clear();
      return;
    }
    this.diskBytesMemCache.delete(path.resolve(projectDir));
  }

  async readDiskBytesCached(
    projectDir: string,
    measureFresh: (projectDir: string) => Promise<number | MeasuredProjectDiskBytes>,
    opts?: { readonly bypassCache?: boolean },
  ): Promise<number> {
    const cacheKey = path.resolve(projectDir);
    const bypass = opts?.bypassCache === true || this.diskBytesTtlMs === 0;
    const nowMs = this.now();

    if (!bypass) {
      const cached = this.diskBytesMemCache.get(cacheKey);
      if (cached && nowMs - cached.cachedAtMs < this.diskBytesTtlMs) {
        const currentFp = await computeProjectDiskBytesFingerprint(cacheKey, cached.watchedFiles);
        if (currentFp === cached.fingerprint) {
          return cached.bytes;
        }
      }
    }

    const preBaseFp = await computeProjectDiskBytesFingerprint(cacheKey);
    const rawResult = await measureFresh(cacheKey);
    const bytes = typeof rawResult === "number" ? rawResult : rawResult.bytes;
    const watchedFiles =
      typeof rawResult === "number"
        ? []
        : (rawResult.watchedFiles ?? []).slice(0, MAX_DISK_BYTES_WATCHED_FILES);

    const postBaseFp = await computeProjectDiskBytesFingerprint(cacheKey);
    if (postBaseFp === preBaseFp && this.diskBytesTtlMs > 0) {
      const fullFp =
        watchedFiles.length > 0
          ? await computeProjectDiskBytesFingerprint(cacheKey, watchedFiles)
          : postBaseFp;
      this.diskBytesMemCache.set(cacheKey, {
        fingerprint: fullFp,
        watchedFiles,
        bytes,
        cachedAtMs: this.now(),
      });
    } else {
      this.diskBytesMemCache.delete(cacheKey);
    }

    return bytes;
  }

  getMemoryCover(stat: CoverFileStat, bundledInAsar = false): CachedCoverEntry | undefined {
    return this.coverMemCache.get(computeCoverCacheKey(stat, bundledInAsar));
  }

  setMemoryCover(stat: CoverFileStat, entry: CachedCoverEntry, bundledInAsar = false): void {
    this.coverMemCache.set(computeCoverCacheKey(stat, bundledInAsar), entry);
  }

  async readDiskThumbnail(
    userDataDir: string,
    stat: CoverFileStat,
    maxBytes: number,
    probeOptions: CoverProbeOptions,
  ): Promise<CachedCoverEntry | null> {
    if (!path.isAbsolute(userDataDir) || this.maxDiskFiles <= 0 || this.maxDiskBytes <= 0) return null;
    try {
      const destPath = path.join(userDataDir, COVER_THUMBNAIL_CACHE_DIRNAME, `${computeCoverDiskHash(stat)}.png`);
      const buf = await readRegularFileBounded(destPath, Math.min(maxBytes, this.maxDiskBytes));
      const probed = probeImageBytes(buf, probeOptions);
      if (probed.extension !== ".png") return null;
      return {
        extension: ".png",
        dataUrl: `data:image/png;base64,${buf.toString("base64")}`,
        width: probed.width,
      };
    } catch {
      return null;
    }
  }

  writeDiskThumbnail(
    userDataDir: string,
    stat: CoverFileStat,
    pngBuffer: Buffer,
  ): Promise<void> {
    if (!path.isAbsolute(userDataDir) || this.maxDiskFiles <= 0 ||
        pngBuffer.byteLength === 0 || pngBuffer.byteLength > this.maxDiskBytes) {
      return Promise.resolve();
    }
    const cacheDir = path.join(userDataDir, COVER_THUMBNAIL_CACHE_DIRNAME);
    const destPath = path.join(cacheDir, `${computeCoverDiskHash(stat)}.png`);
    // Reserve room and publish serially so two covers cannot evict from the same stale snapshot.
    this.diskWrites = this.diskWrites.then(async () => {
      assertNoSymlinkPathSync(cacheDir, { leaf: "directory", allowMissing: true });
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      assertNoSymlinkPathSync(cacheDir, { leaf: "directory" });
      const directory = lstatSync(cacheDir, { bigint: true });
      const verifyDirectory = () => {
        assertNoSymlinkPathSync(cacheDir, { leaf: "directory" });
        const current = lstatSync(cacheDir, { bigint: true });
        if (current.dev !== directory.dev || current.ino !== directory.ino) {
          throw new Error("Thumbnail directory changed");
        }
      };
      assertNoSymlinkPathSync(destPath, { leaf: "file", allowMissing: true });
      if (!await this.reserveDiskSpace(cacheDir, destPath, pngBuffer.byteLength, verifyDirectory)) return;

      verifyDirectory();
      const tmpPath = `${destPath}.tmp-${randomUUID()}`;
      const handle = await open(tmpPath, "wx", 0o600);
      let temp: BigIntStats | undefined;
      let published = false;
      const verifyTemp = () => {
        verifyDirectory();
        const current = lstatSync(tmpPath, { bigint: true });
        if (!temp || !current.isFile() || current.dev !== temp.dev || current.ino !== temp.ino) {
          throw new Error("Temporary thumbnail changed");
        }
      };
      try {
        try {
          temp = await handle.stat({ bigint: true });
          verifyTemp();
          await handle.writeFile(pngBuffer);
        } finally {
          await handle.close();
        }
        await renameWithWindowsRetry(tmpPath, destPath, undefined, () => {
          verifyTemp();
          assertNoSymlinkPathSync(destPath, { leaf: "file", allowMissing: true });
        });
        published = true;
      } finally {
        if (!published) {
          try {
            verifyTemp();
            unlinkSync(tmpPath);
          } catch {
            // Unsafe to clean up after a directory or file swap.
          }
        }
      }
    }).catch(() => {
      // Optional disk cache falls back to the already-available memory result.
    });
    return this.diskWrites;
  }

  private async reserveDiskSpace(
    cacheDir: string,
    destPath: string,
    bytes: number,
    verifyDirectory: () => void,
  ): Promise<boolean> {
    const dirents = await readdir(cacheDir, { withFileTypes: true });
    const files: Array<{ path: string; stat: BigIntStats }> = [];
    let totalBytes = bytes;
    let fileCount = 1;
    for (const ent of dirents) {
      if (!ent.isFile() || !(THUMBNAIL_FILENAME.test(ent.name) || THUMBNAIL_TEMP_FILENAME.test(ent.name))) continue;
      const file = path.join(cacheDir, ent.name);
      if (file === destPath) continue;
      const stat = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!stat?.isFile()) continue;
      totalBytes += Number(stat.size);
      fileCount++;
      files.push({ path: file, stat });
    }
    files.sort((a, b) => a.stat.mtimeMs < b.stat.mtimeMs ? -1 : a.stat.mtimeMs > b.stat.mtimeMs ? 1 : 0);
    for (const file of files) {
      if (fileCount <= this.maxDiskFiles && totalBytes <= this.maxDiskBytes) return true;
      verifyDirectory();
      const current = lstatSync(file.path, { bigint: true, throwIfNoEntry: false });
      if (current && (!current.isFile() || fileSignature(current) !== fileSignature(file.stat))) continue;
      try {
        if (current) unlinkSync(file.path);
        fileCount--;
        totalBytes -= Number(file.stat.size);
      } catch {
        // A busy Windows file still occupies space. Try a different entry.
      }
    }
    return fileCount <= this.maxDiskFiles && totalBytes <= this.maxDiskBytes;
  }

  readLedgerStatsCached(
    ledgerPath: string,
    projectId: string,
    readFresh: (ledgerPath: string, projectId: string) => LedgerQuickStats,
  ): LedgerQuickStats {
    const signature = ledgerSignature(ledgerPath);
    const cacheKey = `${path.resolve(ledgerPath)}\0${projectId}`;
    const cached = this.ledgerMemCache.get(cacheKey);
    if (cached?.signature === signature) {
      return { ...cached.stats };
    }

    const stats = readFresh(ledgerPath, projectId);
    if (signature === ledgerSignature(ledgerPath)) {
      this.ledgerMemCache.set(cacheKey, { signature, stats });
    }
    return { ...stats };
  }
}

export const sharedRecentProjectsCache = new RecentProjectsCache();
