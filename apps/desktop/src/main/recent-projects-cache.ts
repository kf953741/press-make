import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assertNoSymlinkPath,
  probeImageBytes,
  readRegularFileBounded,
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
}

export interface DirectoryRegularFiles {
  readonly names: ReadonlySet<string>;
  readonly lowerToActual: ReadonlyMap<string, string>;
  readonly entries: readonly { name: string }[];
}

export const DEFAULT_COVER_MEM_CACHE_MAX_ENTRIES = 128;
export const DEFAULT_LEDGER_MEM_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_DISK_CACHE_MAX_FILES = 128;
export const DEFAULT_DISK_CACHE_MAX_BYTES = 16 * 1024 * 1024;

interface CachedLedgerEntry {
  ledgerMtimeNs: bigint;
  ledgerSize: bigint;
  walMtimeNs: bigint | null;
  walSize: bigint | null;
  stats: LedgerQuickStats;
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

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

export function computeCoverCacheKey(stat: CoverFileStat, bundledInAsar = false): string {
  return `${bundledInAsar ? "asar" : "fs"}\0${stat.canonicalPath}\0${stat.mtimeKey}\0${stat.size}`;
}

export function computeCoverDiskHash(stat: CoverFileStat): string {
  return createHash("sha256")
    .update(`${stat.canonicalPath}:${stat.mtimeKey}:${stat.size}`)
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
      if (ent.isSymbolicLink() || ent.isDirectory()) continue;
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
  private readonly maxDiskFiles: number;
  private readonly maxDiskBytes: number;

  constructor(opts?: {
    maxCoverEntries?: number;
    maxLedgerEntries?: number;
    maxDiskFiles?: number;
    maxDiskBytes?: number;
  }) {
    this.coverMemCache = new BoundedLruCache(
      opts?.maxCoverEntries ?? DEFAULT_COVER_MEM_CACHE_MAX_ENTRIES,
    );
    this.ledgerMemCache = new BoundedLruCache(
      opts?.maxLedgerEntries ?? DEFAULT_LEDGER_MEM_CACHE_MAX_ENTRIES,
    );
    this.maxDiskFiles = opts?.maxDiskFiles ?? DEFAULT_DISK_CACHE_MAX_FILES;
    this.maxDiskBytes = opts?.maxDiskBytes ?? DEFAULT_DISK_CACHE_MAX_BYTES;
  }

  clear(): void {
    this.coverMemCache.clear();
    this.ledgerMemCache.clear();
  }

  get coverMemorySize(): number {
    return this.coverMemCache.size;
  }

  get ledgerMemorySize(): number {
    return this.ledgerMemCache.size;
  }

  getMemoryCover(stat: CoverFileStat, bundledInAsar = false): CachedCoverEntry | undefined {
    return this.coverMemCache.get(computeCoverCacheKey(stat, bundledInAsar));
  }

  setMemoryCover(stat: CoverFileStat, entry: CachedCoverEntry, bundledInAsar = false): void {
    this.coverMemCache.set(computeCoverCacheKey(stat, bundledInAsar), entry);
  }

  async readDiskThumbnail(
    cacheDir: string,
    stat: CoverFileStat,
    maxBytes: number,
    probeOptions: CoverProbeOptions,
  ): Promise<CachedCoverEntry | null> {
    if (!cacheDir) return null;
    try {
      const destPath = path.join(cacheDir, `${computeCoverDiskHash(stat)}.png`);
      await assertNoSymlinkPath(destPath, { leaf: "file" });
      const buf = await readRegularFileBounded(destPath, maxBytes);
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

  async writeDiskThumbnail(
    cacheDir: string,
    stat: CoverFileStat,
    pngBuffer: Buffer,
  ): Promise<void> {
    if (!cacheDir || pngBuffer.byteLength === 0) return;
    let tmpPath: string | null = null;
    try {
      await mkdir(cacheDir, { recursive: true });
      await assertNoSymlinkPath(cacheDir, { leaf: "directory" });
      const destPath = path.join(cacheDir, `${computeCoverDiskHash(stat)}.png`);
      tmpPath = `${destPath}.tmp-${randomUUID()}`;
      await writeFile(tmpPath, pngBuffer);
      await rename(tmpPath, destPath);
      tmpPath = null;
      await this.pruneDiskCache(cacheDir);
    } catch {
      if (tmpPath) {
        await unlink(tmpPath).catch(() => {});
      }
      // Disk thumbnail cache failures degrade silently to in-memory caching only.
    }
  }

  async pruneDiskCache(cacheDir: string): Promise<void> {
    if (!cacheDir) return;
    try {
      await assertNoSymlinkPath(cacheDir, { leaf: "directory" });
      const dirents = await readdir(cacheDir, { withFileTypes: true });
      const files: Array<{ fullPath: string; mtimeMs: number; size: number }> = [];
      let totalBytes = 0;
      for (const ent of dirents) {
        if (ent.isSymbolicLink() || ent.isDirectory()) continue;
        if (!ent.name.endsWith(".png")) continue;
        const fullPath = path.join(cacheDir, ent.name);
        const st = await lstat(fullPath).catch(() => null);
        if (!st || !st.isFile() || st.isSymbolicLink()) continue;
        totalBytes += st.size;
        files.push({ fullPath, mtimeMs: st.mtimeMs, size: st.size });
      }
      if (files.length <= this.maxDiskFiles && totalBytes <= this.maxDiskBytes) return;
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let remainingCount = files.length;
      let remainingBytes = totalBytes;
      for (const file of files) {
        if (remainingCount <= this.maxDiskFiles && remainingBytes <= this.maxDiskBytes) break;
        await unlink(file.fullPath).catch(() => {});
        remainingCount -= 1;
        remainingBytes -= file.size;
      }
    } catch {
      // Ignore cleanup errors.
    }
  }

  async readLedgerStatsCached(
    ledgerPath: string,
    projectId: string,
    readFresh: (ledgerPath: string, projectId: string) => LedgerQuickStats,
  ): Promise<LedgerQuickStats> {
    await assertNoSymlinkPath(ledgerPath, { leaf: "file" });
    const ledgerSt = await lstat(ledgerPath, { bigint: true });
    if (!ledgerSt.isFile() || ledgerSt.isSymbolicLink()) {
      return { previewRev: null, revisionCount: 0 };
    }
    const walSt = await lstat(`${ledgerPath}-wal`, { bigint: true }).catch(() => null);
    const walMtimeNs = walSt && walSt.isFile() && !walSt.isSymbolicLink() ? walSt.mtimeNs : null;
    const walSize = walSt && walSt.isFile() && !walSt.isSymbolicLink() ? walSt.size : null;

    const cacheKey = `${path.resolve(ledgerPath)}\0${projectId}`;
    const cached = this.ledgerMemCache.get(cacheKey);
    if (
      cached &&
      cached.ledgerMtimeNs === ledgerSt.mtimeNs &&
      cached.ledgerSize === ledgerSt.size &&
      cached.walMtimeNs === walMtimeNs &&
      cached.walSize === walSize
    ) {
      return { ...cached.stats };
    }

    const stats = readFresh(ledgerPath, projectId);
    this.ledgerMemCache.set(cacheKey, {
      ledgerMtimeNs: ledgerSt.mtimeNs,
      ledgerSize: ledgerSt.size,
      walMtimeNs,
      walSize,
      stats,
    });
    return { ...stats };
  }
}

export const sharedRecentProjectsCache = new RecentProjectsCache();
