import { lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  assertNoSymlinkPath,
  decodeImageRgba,
  decodePngRgba,
  encodePngRgba,
  isOutsideRoot,
  MAX_IMAGE_BYTES,
  probeImageBytes,
  readRegularFileBounded,
  resizeRgba,
  type DecodedRgbaImage,
  type ProbedImageInfo,
} from "@pressmake/core";
import type { ManagedProjectSummary } from "../shared/ipc-contract.js";
import { PROJECT_COVER_EXTENSIONS, writeProjectCoverFile } from "./project-cover-files.js";
import {
  computeCoverCacheKey,
  COVER_THUMBNAIL_CACHE_DIRNAME,
  MAX_DISK_BYTES_WATCHED_FILES,
  listRegularFilesInVerifiedDir,
  resolveExistingFilename,
  sharedRecentProjectsCache,
  type CachedCoverEntry,
  type CoverFileStat,
  type DirectoryRegularFiles,
  type LedgerQuickStats,
  type MeasuredProjectDiskBytes,
  type RecentProjectsCache,
} from "./recent-projects-cache.js";

export const KNOWN_TEMPLATE_COVER_FILES: Readonly<Record<string, string>> = {
  "sunlit-cove": "tpl-sunlit-cove.png",
  "neon-survivor": "tpl-neon-survivor.png",
  "pixel-dash": "tpl-pixel-dash.webp",
  "gate-rush": "tpl-gate-rush.webp",
  "cozy-garden": "tpl-cozy-garden.webp",
  "skyward-drift": "tpl-skyward-drift.webp",
  "voxel-arena": "tpl-voxel-arena.png",
  "reedlight-post": "tpl-reedlight-post.webp",
  "sand-kite-rescue": "tpl-sand-kite-rescue.webp",
  "toy-warehouse-night-race": "tpl-toy-warehouse-night-race.webp",
  "lantern-hopper": "tpl-lantern-hopper.webp",
  "puzzle-room-3d": "tpl-puzzle-room-3d.webp",
  "forward-plus-3d": "tpl-forward-plus-3d.webp",
};

const MAX_INLINE_COVER_BYTES = 192 * 1024;
const MAX_PERSISTED_PNG_BYTES = 190 * 1024;
const MAX_RECENT_PROJECTS = 64;
const MIN_CUSTOM_BACKDROP_WIDTH = 240;
const COVER_PROBE_OPTIONS = { maxDimension: 4096, maxPixels: 4 * 1024 * 1024, stillOnly: true };
const PERSISTED_COVER_FILENAMES = [
  "cloud-cover.png",
  "cloud-cover.jpg",
  ...PROJECT_COVER_EXTENSIONS.map((extension) => `cover${extension}`),
] as const;

interface CoverCandidate {
  extension: ProbedImageInfo["extension"];
  buffer?: Buffer;
  dataUrl: string;
  width: number;
}

interface ReadSafeImageOptions {
  bundledInAsar?: boolean;
  cache?: RecentProjectsCache;
  coverCacheUserDataDir?: string;
  minSourceWidth?: number;
  needBuffer?: boolean;
}

function decodeDataUrlBuffer(dataUrl: string): Buffer {
  const comma = dataUrl.indexOf(",");
  return Buffer.from(comma >= 0 ? dataUrl.slice(comma + 1) : "", "base64");
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        results[idx] = await worker(items[idx]!, idx);
      }
    }),
  );
  return results;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_MEDIA_DIR = path.resolve(THIS_DIR, "../renderer/media");
const IN_APP_ASAR = Boolean(process.versions.electron) && path.basename(path.dirname(THIS_DIR)) === "app.asar";

function getDefaultTemplateMediaDirs(): string[] {
  const dirs = [
    BUNDLED_MEDIA_DIR,
    path.resolve(THIS_DIR, "../../../workbench/dist/media"),
    path.resolve(THIS_DIR, "../../../workbench/src/media"),
    path.resolve(THIS_DIR, "../../../workbench/src/rail-templates-craft/covers"),
  ];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === "string" && resourcesPath.trim().length > 0) {
    dirs.unshift(path.join(resourcesPath, "renderer", "media"));
  }
  return dirs;
}

function encodeCoverThumbnail(decoded: DecodedRgbaImage): Buffer | null {
  const longestSide = Math.max(decoded.width, decoded.height);
  let previousRatio = 0;
  for (const side of [480, 384, 320, 240, 192]) {
    const ratio = Math.min(1, side / longestSide);
    if (ratio === previousRatio) continue;
    previousRatio = ratio;
    const width = Math.max(1, Math.round(decoded.width * ratio));
    const height = Math.max(1, Math.round(decoded.height * ratio));
    const png = encodePngRgba(ratio === 1 ? decoded : resizeRgba(decoded, width, height, "bilinear"));
    if (png.byteLength <= MAX_PERSISTED_PNG_BYTES) return png;
  }
  return null;
}

export interface RecentProjectRecord {
  workspaceDir: string;
  projectId: string;
  name: string;
  engineId: string;
  skeletonId: string;
  updatedAt: string;
}

interface RecentProjectsFile {
  schemaVersion: 1;
  entries: RecentProjectRecord[];
}

function normKey(p: string): string {
  const abs = path.resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function isInsideDir(parent: string, child: string): boolean {
  const rel = path.relative(normKey(parent), normKey(child));
  return rel !== "" && !isOutsideRoot(rel);
}

function projectContainsCoverCache(projectDir: string, userDataDir: string): boolean {
  const cacheDir = path.join(userDataDir, COVER_THUMBNAIL_CACHE_DIRNAME);
  return normKey(projectDir) === normKey(cacheDir) || isInsideDir(projectDir, cacheDir);
}

export class RecentProjectsStore {
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  private serializeWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async readEntries(): Promise<RecentProjectRecord[]> {
    try {
      const raw = await readRegularFileBounded(this.filePath, 1024 * 1024);
      const parsed = JSON.parse(raw.toString("utf8")) as Partial<RecentProjectsFile>;
      if (!Array.isArray(parsed.entries)) return [];
      return parsed.entries.filter(
        (e): e is RecentProjectRecord =>
          Boolean(e && typeof e.workspaceDir === "string" && typeof e.projectId === "string" && typeof e.name === "string"),
      ).slice(0, MAX_RECENT_PROJECTS);
    } catch {
      return [];
    }
  }

  private async writeEntries(entries: RecentProjectRecord[]): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const payload: RecentProjectsFile = { schemaVersion: 1, entries: entries.slice(0, MAX_RECENT_PROJECTS) };
    const tmp = `${this.filePath}.tmp-${randomUUID()}`;
    try {
      await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      await rename(tmp, this.filePath);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  record(entry: RecentProjectRecord): Promise<void> {
    return this.serializeWrite(async () => {
      const existing = await this.readEntries();
      const key = normKey(entry.workspaceDir);
      const filtered = existing.filter((e) => normKey(e.workspaceDir) !== key);
      filtered.unshift(entry);
      await this.writeEntries(filtered);
    });
  }

  remove(workspaceDir: string): Promise<void> {
    return this.serializeWrite(async () => {
      const existing = await this.readEntries();
      const key = normKey(workspaceDir);
      const next = existing.filter((e) => normKey(e.workspaceDir) !== key);
      if (next.length !== existing.length) {
        await this.writeEntries(next);
      }
    });
  }
}

async function measureDedupDirBytes(rootDir: string): Promise<MeasuredProjectDiskBytes> {
  let bytes = 0;
  const seen = new Set<string>();
  const casRoot = path.join(rootDir, ".pressmake", "cas");
  const watchedCandidates: Array<{ filePath: string; mtimeNs: bigint }> = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const st = await lstat(full, { bigint: true }).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      const key = st.ino > 0n ? `${st.dev}:${st.ino}` : full;
      if (seen.has(key)) continue;
      seen.add(key);
      if (st.isDirectory()) {
        if (ent.name === "node_modules") continue;
        await walk(full);
      } else if (st.isFile()) {
        bytes += Number(st.size);
        if (!isInsideDir(casRoot, full)) {
          if (watchedCandidates.length < MAX_DISK_BYTES_WATCHED_FILES * 4) {
            watchedCandidates.push({ filePath: full, mtimeNs: st.mtimeNs });
          } else {
            // Keep the newest non-CAS files under a tight bound to detect in-place edits cheaply.
            let oldestIdx = 0;
            for (let i = 1; i < watchedCandidates.length; i += 1) {
              if (watchedCandidates[i]!.mtimeNs < watchedCandidates[oldestIdx]!.mtimeNs) {
                oldestIdx = i;
              }
            }
            if (st.mtimeNs > watchedCandidates[oldestIdx]!.mtimeNs) {
              watchedCandidates[oldestIdx] = { filePath: full, mtimeNs: st.mtimeNs };
            }
          }
        }
      }
    }
  };
  await walk(rootDir);
  watchedCandidates.sort((a, b) => (a.mtimeNs > b.mtimeNs ? -1 : a.mtimeNs < b.mtimeNs ? 1 : 0));
  return {
    bytes,
    watchedFiles: watchedCandidates
      .slice(0, MAX_DISK_BYTES_WATCHED_FILES)
      .map((item) => item.filePath),
  };
}

function readLedgerQuickStats(
  ledgerPath: string,
  projectId: string,
): LedgerQuickStats {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true });
    const proj = db.prepare(`
      SELECT name, preview_rev, updated_at,
        (SELECT COUNT(*) FROM revisions WHERE project_id = projects.project_id) AS revision_count
      FROM projects WHERE project_id = ?
    `).get(projectId) as { name?: string; preview_rev: number | null; updated_at?: string; revision_count: number } | undefined;
    return {
      ...(typeof proj?.name === "string" && proj.name.trim().length > 0 ? { name: proj.name } : {}),
      previewRev: proj?.preview_rev ?? null,
      revisionCount: Number(proj?.revision_count ?? 0),
      ...(typeof proj?.updated_at === "string" ? { updatedAt: proj.updated_at } : {}),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

async function tryResizeCoverWithElectron(buf: Buffer): Promise<Buffer | null> {
  if (!process.versions.electron) return null;
  try {
    const { nativeImage } = await import("electron");
    const image = nativeImage.createFromBuffer(buf);
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize();
    for (const side of [360, 240, 192]) {
      const ratio = Math.min(1, side / Math.max(width, height));
      const resized = ratio === 1 ? image : image.resize({
        width: Math.max(1, Math.round(width * ratio)),
        height: Math.max(1, Math.round(height * ratio)),
        quality: "better",
      });
      const png = resized.toPNG();
      if (png.length > 0 && png.length <= MAX_PERSISTED_PNG_BYTES) return png;
    }
    return null;
  } catch {
    return null;
  }
}

async function tryEncodeCoverThumbnail(buf: Buffer, meta: ProbedImageInfo): Promise<Buffer | null> {
  try {
    const image = meta.extension === ".png" ? decodePngRgba(buf) : decodeImageRgba(buf);
    const thumbnail = encodeCoverThumbnail(image);
    if (thumbnail) return thumbnail;
  } catch {
    // Interlaced or 16-bit PNGs require Electron's raster decoder.
  }
  return meta.extension === ".png" ? tryResizeCoverWithElectron(buf) : null;
}

async function statSafeCoverFile(
  file: string,
  maxBytes: number,
  bundledInAsar = false,
): Promise<CoverFileStat | null> {
  try {
    await assertNoSymlinkPath(file, { leaf: "file" });
    if (bundledInAsar) {
      // Electron's virtual ASAR stats do not have native BigInt file metadata.
      const st = await lstat(file);
      return st.isFile() && st.size > 0 && st.size <= maxBytes
        ? { canonicalPath: path.resolve(file), mtimeKey: String(st.mtimeMs), size: st.size }
        : null;
    }
    const st = await lstat(file, { bigint: true });
    if (!st.isFile() || st.size <= 0n || st.size > BigInt(maxBytes)) return null;
    const canonicalPath = await realpath(file);
    if (canonicalPath !== path.resolve(file)) {
      await assertNoSymlinkPath(file, { leaf: "file" });
    }
    return {
      canonicalPath,
      mtimeKey: st.mtimeNs.toString(),
      size: Number(st.size),
      fileIdentity: `${st.dev}:${st.ino}:${st.ctimeNs}`,
    };
  } catch {
    return null;
  }
}

async function readSafeImageCandidate(
  file: string,
  options: ReadSafeImageOptions = {},
): Promise<CoverCandidate | null> {
  const bundledInAsar = options.bundledInAsar === true;
  const cache = options.cache ?? sharedRecentProjectsCache;
  const minWidth = options.minSourceWidth ?? 0;
  try {
    const fileStat = await statSafeCoverFile(file, MAX_IMAGE_BYTES, bundledInAsar);
    if (!fileStat) return null;

    const memHit = cache.getMemoryCover(fileStat, bundledInAsar);
    if (memHit && memHit.width >= minWidth) {
      return {
        ...memHit,
        ...(options.needBuffer ? { buffer: decodeDataUrlBuffer(memHit.dataUrl) } : {}),
      };
    }

    if (!bundledInAsar && options.coverCacheUserDataDir && fileStat.size > MAX_PERSISTED_PNG_BYTES) {
      const diskHit = await cache.readDiskThumbnail(
        options.coverCacheUserDataDir,
        fileStat,
        MAX_PERSISTED_PNG_BYTES,
        COVER_PROBE_OPTIONS,
      );
      // Downscaling can take a valid full-size backdrop below the source-width threshold.
      if (diskHit && diskHit.width >= minWidth) {
        cache.setMemoryCover(fileStat, diskHit, false);
        return {
          ...diskHit,
          ...(options.needBuffer ? { buffer: decodeDataUrlBuffer(diskHit.dataUrl) } : {}),
        };
      }
    }

    let buf: Buffer;
    if (bundledInAsar) {
      // Electron's virtual ASAR entries have no matching real file-handle identity.
      buf = await readFile(file);
    } else {
      buf = await readRegularFileBounded(file, MAX_IMAGE_BYTES);
      const current = await statSafeCoverFile(file, MAX_IMAGE_BYTES);
      if (!current || computeCoverCacheKey(current) !== computeCoverCacheKey(fileStat) || buf.length !== fileStat.size) {
        return null;
      }
    }
    const meta = probeImageBytes(buf, COVER_PROBE_OPTIONS);
    if (meta.width < minWidth) return null;
    let { extension, mediaType } = meta;
    let wasResized = false;
    if (buf.byteLength > (extension === ".png" ? MAX_PERSISTED_PNG_BYTES : MAX_INLINE_COVER_BYTES)) {
      const thumbnail = await tryEncodeCoverThumbnail(buf, meta);
      if (!thumbnail) return null;
      buf = thumbnail;
      extension = ".png";
      mediaType = "image/png";
      wasResized = true;
    } else if (extension === ".jpg") {
      // The JPEG probe checks the container. The decoder also checks the scan data.
      decodeImageRgba(buf);
    }
    const entry: CachedCoverEntry = {
      extension,
      dataUrl: `data:${mediaType};base64,${buf.toString("base64")}`,
      width: meta.width,
    };
    cache.setMemoryCover(fileStat, entry, bundledInAsar);
    if (wasResized && !bundledInAsar && options.coverCacheUserDataDir) {
      await cache.writeDiskThumbnail(options.coverCacheUserDataDir, fileStat, buf);
    }
    return { ...entry, ...(options.needBuffer ? { buffer: buf } : {}) };
  } catch {
    return null;
  }
}

async function readInlineCloudWebp(
  filePath: string,
  cache: RecentProjectsCache = sharedRecentProjectsCache,
): Promise<string | null> {
  try {
    const fileStat = await statSafeCoverFile(filePath, MAX_INLINE_COVER_BYTES, false);
    if (!fileStat) return null;
    const memHit = cache.getMemoryCover(fileStat, false);
    if (memHit && memHit.extension === ".webp") return memHit.dataUrl;
    const buffer = await readRegularFileBounded(filePath, MAX_INLINE_COVER_BYTES);
    const current = await statSafeCoverFile(filePath, MAX_INLINE_COVER_BYTES);
    if (!current || computeCoverCacheKey(current) !== computeCoverCacheKey(fileStat) || buffer.length !== fileStat.size) {
      return null;
    }
    if (buffer.toString("latin1", 0, 4) !== "RIFF" || buffer.toString("latin1", 8, 12) !== "WEBP") return null;
    const image = probeImageBytes(buffer, COVER_PROBE_OPTIONS);
    if (image.extension !== ".webp") return null;
    const dataUrl = `data:image/webp;base64,${buffer.toString("base64")}`;
    cache.setMemoryCover(fileStat, { extension: ".webp", dataUrl, width: image.width }, false);
    return dataUrl;
  } catch {
    return null;
  }
}

async function persistCoverThumbnail(projectDir: string, candidate: CoverCandidate): Promise<void> {
  try {
    let { extension } = candidate;
    let buffer = candidate.buffer ?? decodeDataUrlBuffer(candidate.dataUrl);
    if (extension === ".jpg") {
      // Also make custom JPEG artwork available to the publisher, which consumes cover.png.
      const png = await tryResizeCoverWithElectron(buffer);
      if (png) {
        buffer = png;
        extension = ".png";
      }
    }
    await writeProjectCoverFile(projectDir, extension, buffer, { onlyIfMissing: true });
  } catch {
    // A cache failure must not prevent the project from appearing in the rail.
  }
}

async function findTemplateCoverCandidate(
  skeletonId: string | undefined,
  templateMediaDirs: readonly string[],
  readOpts: Omit<ReadSafeImageOptions, "bundledInAsar">,
): Promise<CoverCandidate | null> {
  const key = typeof skeletonId === "string" ? skeletonId.trim() : "";
  if (!Object.hasOwn(KNOWN_TEMPLATE_COVER_FILES, key)) return null;
  const filename = KNOWN_TEMPLATE_COVER_FILES[key];
  if (!filename) return null;
  for (const dir of templateMediaDirs) {
    const candidate = await readSafeImageCandidate(path.join(dir, filename), {
      ...readOpts,
      bundledInAsar: IN_APP_ASAR && dir === BUNDLED_MEDIA_DIR,
    });
    if (candidate) return candidate;
  }
  return null;
}

async function findGenericAssetCover(
  assetsDir: string,
  assetsListing: DirectoryRegularFiles,
  readOpts: Omit<ReadSafeImageOptions, "bundledInAsar">,
): Promise<CoverCandidate | null> {
  const namedFallbacks = [
    "title-backdrop.png",
    "title-backdrop.webp",
    "title-backdrop.jpg",
    "hero-boat.png",
    "hero-glider.png",
    "hero-lantern.png",
    "hero-drone.png",
    "hero-fox.png",
    "hero-trooper.png",
    "hero-mech.png",
    "hero-cube.png",
    "garden-tile.png",
  ];
  for (const name of namedFallbacks) {
    const actual = resolveExistingFilename(assetsListing, name);
    if (!actual) continue;
    const found = await readSafeImageCandidate(path.join(assetsDir, actual), readOpts);
    if (found) return found;
  }

  try {
    const imageFiles: Array<{ full: string; size: number }> = [];
    for (const ent of assetsListing.entries.slice(0, 32)) {
      if (!/\.(png|webp|jpe?g)$/i.test(ent.name)) continue;
      const full = path.join(assetsDir, ent.name);
      const st = await lstat(full).catch(() => null);
      if (st && st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= MAX_IMAGE_BYTES) {
        imageFiles.push({ full, size: st.size });
      }
    }
    imageFiles.sort((a, b) => b.size - a.size);
    for (const item of imageFiles.slice(0, 6)) {
      const found = await readSafeImageCandidate(item.full, readOpts);
      if (found) return found;
    }
  } catch {
    // assets dir absent or unreadable
  }
  return null;
}

export interface ResolveProjectCoverOptions {
  skeletonId?: string;
  templateMediaDirs?: readonly string[];
  persistThumbnail?: boolean;
  coverCacheUserDataDir?: string;
  cache?: RecentProjectsCache;
}

export async function resolveProjectCoverDataUrl(
  projectDir: string,
  options: ResolveProjectCoverOptions = {},
): Promise<string | null> {
  projectDir = path.resolve(projectDir);
  try {
    await assertNoSymlinkPath(projectDir, { leaf: "directory" });
  } catch {
    return null;
  }
  const cache = options.cache ?? sharedRecentProjectsCache;
  const persist = options.persistThumbnail !== false;
  const userDataDir = options.coverCacheUserDataDir;
  const readOpts: Omit<ReadSafeImageOptions, "bundledInAsar"> = {
    cache,
    ...(userDataDir && !projectContainsCoverCache(projectDir, userDataDir) ? { coverCacheUserDataDir: userDataDir } : {}),
    needBuffer: persist,
  };

  // 1. Persisted cover inside `.pressmake/` always takes absolute priority (single `readdir`).
  // Prefer `.pressmake/cloud-cover.webp` first so compact (<= 192 KiB) HD WebP covers
  // inline directly without decoding/resizing a larger `.pressmake/cover.png`.
  const metaDir = path.join(projectDir, ".pressmake");
  const metaListing = await listRegularFilesInVerifiedDir(metaDir);
  if (metaListing) {
    const cloudWebpName = resolveExistingFilename(metaListing, "cloud-cover.webp");
    if (cloudWebpName) {
      const cloudWebp = await readInlineCloudWebp(path.join(metaDir, cloudWebpName), cache);
      if (cloudWebp) return cloudWebp;
    }
    for (const filename of PERSISTED_COVER_FILENAMES) {
      const actual = resolveExistingFilename(metaListing, filename);
      if (!actual) continue;
      const found = await readSafeImageCandidate(path.join(metaDir, actual), {
        ...readOpts,
        needBuffer: false,
      });
      if (found) return found.dataUrl;
    }
  }

  const knownTemplateKey = Object.hasOwn(KNOWN_TEMPLATE_COVER_FILES, options.skeletonId?.trim() ?? "");
  const assetsDir = path.join(projectDir, "assets");
  // Single `readdir(assets)` reused for both priority stems and generic fallback.
  const assetsListing = await listRegularFilesInVerifiedDir(assetsDir);

  // 2. Custom / high-res cover or title backdrop artwork inside `assets/`.
  if (assetsListing) {
    for (const stem of ["cover", "poster", "title-backdrop", "backdrop", "thumbnail", "key-art"]) {
      for (const extension of PROJECT_COVER_EXTENSIONS) {
        const actual = resolveExistingFilename(assetsListing, stem + extension);
        if (!actual) continue;
        const found = await readSafeImageCandidate(path.join(assetsDir, actual), {
          ...readOpts,
          // Give bundled art priority over a low-resolution engine placeholder.
          ...(knownTemplateKey && stem === "title-backdrop" ? { minSourceWidth: MIN_CUSTOM_BACKDROP_WIDTH } : {}),
        });
        if (!found) continue;
        if (persist) await persistCoverThumbnail(projectDir, found);
        return found.dataUrl;
      }
    }
  }

  // 3. Built-in known template 16:9 artwork matched by `skeletonId` (never applied to blank projects).
  const mediaDirs = options.templateMediaDirs ?? getDefaultTemplateMediaDirs();
  const templateCover = await findTemplateCoverCandidate(options.skeletonId, mediaDirs, readOpts);
  if (templateCover) {
    if (persist) await persistCoverThumbnail(projectDir, templateCover);
    return templateCover.dataUrl;
  }

  // 4. Fallback to any remaining project hero/asset cover image inside `assets/`.
  const assetFallback = assetsListing ? await findGenericAssetCover(assetsDir, assetsListing, readOpts) : null;
  if (assetFallback) {
    if (persist) await persistCoverThumbnail(projectDir, assetFallback);
    return assetFallback.dataUrl;
  }

  return null;
}

interface InspectedProjectRecord {
  summary: ManagedProjectSummary;
  explicitSkeletonId?: string;
}

async function inspectProjectDir(
  dir: string,
  isExternal: boolean,
  cache: RecentProjectsCache,
): Promise<InspectedProjectRecord | null> {
  const projJsonPath = path.join(dir, ".pressmake", "project.json");
  try {
    await assertNoSymlinkPath(dir, { leaf: "directory" });
    const directory = await lstat(dir, { bigint: true });
    const canonicalDir = await realpath(dir);
    const canonical = await lstat(canonicalDir, { bigint: true });
    if (!directory.isDirectory() || canonical.dev !== directory.dev || canonical.ino !== directory.ino) return null;
    const raw = await readRegularFileBounded(projJsonPath, 256 * 1024);
    const st = await lstat(projJsonPath);
    const parsed = JSON.parse(raw.toString("utf8")) as {
      projectId?: string;
      name?: string;
      engineId?: string;
      skeletonId?: string;
      updatedAt?: string;
      createdAt?: string;
    };
    if (typeof parsed.projectId !== "string" || typeof parsed.name !== "string") return null;
    const ledgerPath = path.join(canonicalDir, ".pressmake", "ledger.sqlite");
    let ledgerStats: LedgerQuickStats = {
      previewRev: null,
      revisionCount: 0,
    };
    try {
      ledgerStats = cache.readLedgerStatsCached(
        ledgerPath,
        parsed.projectId,
        readLedgerQuickStats,
      );
    } catch {
      // missing or symlinked ledger -> skip read
    }
    const explicitSkeletonId = typeof parsed.skeletonId === "string" ? parsed.skeletonId.trim() : undefined;
    return {
      summary: {
        projectId: parsed.projectId,
        name: ledgerStats.name ?? parsed.name,
        engineId: parsed.engineId ?? "phaser-2d",
        skeletonId: parsed.skeletonId ?? "sunlit-cove",
        workspaceDir: canonicalDir,
        updatedAt:
          ledgerStats.updatedAt ??
          parsed.updatedAt ??
          parsed.createdAt ??
          new Date(st.mtimeMs).toISOString(),
        previewRev: ledgerStats.previewRev,
        revisionCount: ledgerStats.revisionCount,
        isExternal,
        missing: false,
        coverDataUrl: null,
      },
      ...(explicitSkeletonId ? { explicitSkeletonId } : {}),
    };
  } catch {
    return null;
  }
}

export interface ListAllProjectsParams {
  canonicalManagedRoot: string;
  recentStore: RecentProjectsStore;
  templateMediaDirs?: readonly string[];
  persistCoverThumbnails?: boolean;
  includeDiskBytes?: boolean;
  bypassDiskBytesCache?: boolean;
  coverLimit?: number;
  coverCacheUserDataDir?: string;
  cache?: RecentProjectsCache;
}

export async function listAllProjects(
  params: ListAllProjectsParams,
): Promise<{ projects: ManagedProjectSummary[]; validExternalDirs: string[] }> {
  const byDir = new Map<string, InspectedProjectRecord>();
  const validExternalDirs: string[] = [];
  const includeDiskBytes = params.includeDiskBytes !== false;
  const persistCoverThumbnails = params.persistCoverThumbnails === true;
  const cache = params.cache ?? sharedRecentProjectsCache;
  const SCAN_CONCURRENCY = 6;

  // 1. Scan managed project metadata with bounded concurrency.
  const managedEntries = await readdir(params.canonicalManagedRoot, { withFileTypes: true }).catch(
    () => [],
  );
  const candidateDirs = managedEntries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => path.join(params.canonicalManagedRoot, entry.name));
  const managedRecords = await runWithConcurrency(
    candidateDirs,
    SCAN_CONCURRENCY,
    (dir) => inspectProjectDir(dir, false, cache),
  );
  for (const record of managedRecords) {
    if (record) {
      byDir.set(normKey(record.summary.workspaceDir), record);
    }
  }

  // 2. Merge persisted recent projects (including external directories) with bounded concurrency.
  const recents = await params.recentStore.readEntries();
  const seenRecentKeys = new Set<string>();
  const pendingRecents: Array<{ rec: RecentProjectRecord; key: string; isExt: boolean }> = [];
  for (const rec of recents) {
    const key = normKey(rec.workspaceDir);
    if (byDir.has(key) || seenRecentKeys.has(key)) continue;
    seenRecentKeys.add(key);
    const isExt = !isInsideDir(params.canonicalManagedRoot, rec.workspaceDir);
    pendingRecents.push({ rec, key, isExt });
  }
  const recentResults = await runWithConcurrency(
    pendingRecents,
    SCAN_CONCURRENCY,
    ({ rec, isExt }) => inspectProjectDir(rec.workspaceDir, isExt, cache),
  );
  for (let i = 0; i < pendingRecents.length; i++) {
    const { rec, key, isExt } = pendingRecents[i]!;
    const inspected = recentResults[i];
    if (inspected) {
      const canonKey = normKey(inspected.summary.workspaceDir);
      if (!byDir.has(canonKey)) {
        byDir.set(canonKey, inspected);
        if (isExt) validExternalDirs.push(inspected.summary.workspaceDir);
      }
    } else if (isExt) {
      byDir.set(key, {
        summary: {
          projectId: rec.projectId,
          name: rec.name,
          engineId: rec.engineId,
          skeletonId: rec.skeletonId,
          workspaceDir: rec.workspaceDir,
          updatedAt: rec.updatedAt,
          previewRev: null,
          revisionCount: 0,
          ...(includeDiskBytes ? { diskBytes: 0 } : {}),
          isExternal: true,
          missing: true,
          coverDataUrl: null,
        },
      });
    }
  }

  // 3. Sort by recency first, then resolve covers only for the top `coverLimit` non-missing projects.
  const sorted = [...byDir.values()]
    .sort((a, b) =>
      a.summary.updatedAt < b.summary.updatedAt ? 1 : a.summary.updatedAt > b.summary.updatedAt ? -1 : 0,
    )
    .slice(0, MAX_RECENT_PROJECTS);

  const nonMissing = sorted.filter((record) => !record.summary.missing);
  const coverTargets =
    params.coverLimit !== undefined ? nonMissing.slice(0, Math.max(0, params.coverLimit)) : nonMissing;

  const coverTargetSet = new Set(coverTargets);
  const userDataDir = params.coverCacheUserDataDir;
  const cacheIsInsideProject = userDataDir && [...byDir.values()].some(({ summary }) =>
    !summary.missing && projectContainsCoverCache(summary.workspaceDir, userDataDir),
  );
  const projects = await runWithConcurrency(sorted, SCAN_CONCURRENCY, async (record) => {
    const { summary } = record;
    if (summary.missing) return summary;
    const cover = coverTargetSet.has(record) ? resolveProjectCoverDataUrl(summary.workspaceDir, {
      ...(record.explicitSkeletonId ? { skeletonId: record.explicitSkeletonId } : {}),
      ...(params.templateMediaDirs ? { templateMediaDirs: params.templateMediaDirs } : {}),
      persistThumbnail: persistCoverThumbnails,
      ...(userDataDir && !cacheIsInsideProject ? { coverCacheUserDataDir: userDataDir } : {}),
      cache,
    }) : null;
    const [coverDataUrl, diskBytes] = await Promise.all([
      cover,
      includeDiskBytes
        ? cache.readDiskBytesCached(summary.workspaceDir, measureDedupDirBytes, {
            bypassCache: params.bypassDiskBytesCache === true,
          })
        : undefined,
    ]);
    return { ...summary, coverDataUrl, ...(diskBytes !== undefined ? { diskBytes } : {}) };
  });

  return { projects, validExternalDirs };
}
