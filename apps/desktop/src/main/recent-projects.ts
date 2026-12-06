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
const MIN_CUSTOM_BACKDROP_WIDTH = 240;
const COVER_PROBE_OPTIONS = { maxDimension: 4096, maxPixels: 4 * 1024 * 1024, stillOnly: true };
const PERSISTED_COVER_FILENAMES = [
  "cloud-cover.png",
  "cloud-cover.jpg",
  ...PROJECT_COVER_EXTENSIONS.map((extension) => `cover${extension}`),
] as const;

interface CoverCandidate {
  extension: ProbedImageInfo["extension"];
  buffer: Buffer;
  dataUrl: string;
  width: number;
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
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<RecentProjectsFile>;
      if (!Array.isArray(parsed.entries)) return [];
      return parsed.entries.filter(
        (e): e is RecentProjectRecord =>
          Boolean(e && typeof e.workspaceDir === "string" && typeof e.projectId === "string" && typeof e.name === "string"),
      );
    } catch {
      return [];
    }
  }

  private async writeEntries(entries: RecentProjectRecord[]): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const payload: RecentProjectsFile = { schemaVersion: 1, entries: entries.slice(0, 64) };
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

async function measureDedupDirBytes(rootDir: string, maxFiles = 2500): Promise<number> {
  let bytes = 0;
  let count = 0;
  const seen = new Set<string>();
  const walk = async (dir: string): Promise<void> => {
    if (count >= maxFiles) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (count >= maxFiles) return;
      const full = path.join(dir, ent.name);
      const st = await lstat(full, { bigint: true }).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (ent.name === "node_modules") continue;
        await walk(full);
      } else if (st.isFile()) {
        count++;
        const key = st.ino > 0n ? `${st.dev}:${st.ino}` : full;
        if (!seen.has(key)) {
          seen.add(key);
          bytes += Number(st.size);
        }
      }
    }
  };
  await walk(rootDir);
  return bytes;
}

function readLedgerQuickStats(
  ledgerPath: string,
  projectId: string,
): { name?: string; previewRev: number | null; revisionCount: number; updatedAt?: string } {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true });
    const proj = db
      .prepare("SELECT name, preview_rev, updated_at FROM projects WHERE project_id = ?")
      .get(projectId) as { name?: string; preview_rev: number | null; updated_at?: string } | undefined;
    const cnt = db
      .prepare("SELECT COUNT(*) AS c FROM revisions WHERE project_id = ?")
      .get(projectId) as { c: number } | undefined;
    return {
      ...(typeof proj?.name === "string" && proj.name.trim().length > 0 ? { name: proj.name } : {}),
      previewRev: proj?.preview_rev ?? null,
      revisionCount: Number(cnt?.c ?? 0),
      ...(typeof proj?.updated_at === "string" ? { updatedAt: proj.updated_at } : {}),
    };
  } catch {
    return { previewRev: null, revisionCount: 0 };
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

async function readSafeImageCandidate(file: string, bundledInAsar = false): Promise<CoverCandidate | null> {
  try {
    let buf: Buffer;
    if (bundledInAsar) {
      // Electron's virtual ASAR entries have no matching real file-handle identity.
      await assertNoSymlinkPath(file, { leaf: "file" });
      const st = await lstat(file);
      if (!st.isFile() || st.size > MAX_IMAGE_BYTES) return null;
      buf = await readFile(file);
    } else {
      buf = await readRegularFileBounded(file, MAX_IMAGE_BYTES);
    }
    const meta = probeImageBytes(buf, COVER_PROBE_OPTIONS);
    let { extension, mediaType } = meta;
    if (buf.byteLength > (extension === ".png" ? MAX_PERSISTED_PNG_BYTES : MAX_INLINE_COVER_BYTES)) {
      const thumbnail = await tryEncodeCoverThumbnail(buf, meta);
      if (!thumbnail) return null;
      buf = thumbnail;
      extension = ".png";
      mediaType = "image/png";
    } else if (extension === ".jpg") {
      // The JPEG probe checks the container. The decoder also checks the scan data.
      decodeImageRgba(buf);
    }
    return { extension, buffer: buf, dataUrl: `data:${mediaType};base64,${buf.toString("base64")}`, width: meta.width };
  } catch {
    return null;
  }
}

async function readInlineCloudWebp(projectDir: string): Promise<string | null> {
  try {
    const buffer = await readRegularFileBounded(path.join(projectDir, ".pressmake", "cloud-cover.webp"), MAX_INLINE_COVER_BYTES);
    if (buffer.toString("latin1", 0, 4) !== "RIFF" || buffer.toString("latin1", 8, 12) !== "WEBP") return null;
    const image = probeImageBytes(buffer, COVER_PROBE_OPTIONS);
    return image.extension === ".webp" ? `data:image/webp;base64,${buffer.toString("base64")}` : null;
  } catch {
    return null;
  }
}

async function persistCoverThumbnail(projectDir: string, candidate: CoverCandidate): Promise<void> {
  try {
    let { extension, buffer } = candidate;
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
): Promise<CoverCandidate | null> {
  const key = typeof skeletonId === "string" ? skeletonId.trim() : "";
  if (!Object.hasOwn(KNOWN_TEMPLATE_COVER_FILES, key)) return null;
  const filename = KNOWN_TEMPLATE_COVER_FILES[key];
  if (!filename) return null;
  for (const dir of templateMediaDirs) {
    const candidate = await readSafeImageCandidate(path.join(dir, filename), IN_APP_ASAR && dir === BUNDLED_MEDIA_DIR);
    if (candidate) return candidate;
  }
  return null;
}

async function findGenericAssetCover(assetsDir: string): Promise<CoverCandidate | null> {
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
    const found = await readSafeImageCandidate(path.join(assetsDir, name));
    if (found) return found;
  }

  try {
    await assertNoSymlinkPath(assetsDir, { leaf: "directory" });
    const entries = await readdir(assetsDir, { withFileTypes: true });
    const imageFiles: Array<{ full: string; size: number }> = [];
    for (const ent of entries.slice(0, 32)) {
      if (!ent.isFile() || ent.isSymbolicLink()) continue;
      if (!/\.(png|webp|jpe?g)$/i.test(ent.name)) continue;
      const full = path.join(assetsDir, ent.name);
      const st = await lstat(full).catch(() => null);
      if (st && st.isFile() && st.size > 0 && st.size <= MAX_IMAGE_BYTES) {
        imageFiles.push({ full, size: st.size });
      }
    }
    imageFiles.sort((a, b) => b.size - a.size);
    for (const item of imageFiles.slice(0, 6)) {
      const found = await readSafeImageCandidate(item.full);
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
  // 1. Persisted cover inside `.pressmake/` always takes absolute priority.
  // Prefer `.pressmake/cloud-cover.webp` first so compact (<= 192 KiB) HD WebP covers
  // inline directly without decoding/resizing a larger `.pressmake/cover.png`.
  const cloudWebp = await readInlineCloudWebp(projectDir);
  if (cloudWebp) return cloudWebp;
  for (const filename of PERSISTED_COVER_FILENAMES) {
    const found = await readSafeImageCandidate(path.join(projectDir, ".pressmake", filename));
    if (found) return found.dataUrl;
  }

  const persist = options.persistThumbnail !== false;
  const knownTemplateKey = Object.hasOwn(KNOWN_TEMPLATE_COVER_FILES, options.skeletonId?.trim() ?? "");
  const assetsDir = path.join(projectDir, "assets");
  const hasLocalAssets = await assertNoSymlinkPath(assetsDir, { leaf: "directory" }).then(() => true, () => false);

  // 2. Custom / high-res cover or title backdrop artwork inside `assets/`.
  if (hasLocalAssets) {
    for (const stem of ["cover", "poster", "title-backdrop", "backdrop", "thumbnail", "key-art"]) {
      for (const extension of PROJECT_COVER_EXTENSIONS) {
        const found = await readSafeImageCandidate(path.join(assetsDir, stem + extension));
        if (!found) continue;
        // Prefer the bundled cover over an engine's low-resolution placeholder.
        if (knownTemplateKey && stem === "title-backdrop" && found.width < MIN_CUSTOM_BACKDROP_WIDTH) continue;
        if (persist) await persistCoverThumbnail(projectDir, found);
        return found.dataUrl;
      }
    }
  }

  // 3. Built-in known template 16:9 artwork matched by `skeletonId` (never applied to blank projects).
  const mediaDirs = options.templateMediaDirs ?? getDefaultTemplateMediaDirs();
  const templateCover = await findTemplateCoverCandidate(options.skeletonId, mediaDirs);
  if (templateCover) {
    if (persist) await persistCoverThumbnail(projectDir, templateCover);
    return templateCover.dataUrl;
  }

  // 4. Fallback to any remaining project hero/asset cover image inside `assets/`.
  const assetFallback = hasLocalAssets ? await findGenericAssetCover(assetsDir) : null;
  if (assetFallback) {
    if (persist) await persistCoverThumbnail(projectDir, assetFallback);
    return assetFallback.dataUrl;
  }

  return null;
}

async function inspectProjectDir(
  dir: string,
  isExternal: boolean,
  coverOptions?: { templateMediaDirs?: readonly string[]; persistCoverThumbnails?: boolean },
): Promise<ManagedProjectSummary | null> {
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
    let ledgerStats: { name?: string; previewRev: number | null; revisionCount: number; updatedAt?: string } = {
      previewRev: null,
      revisionCount: 0,
    };
    try {
      await assertNoSymlinkPath(ledgerPath, { leaf: "file" });
      ledgerStats = readLedgerQuickStats(ledgerPath, parsed.projectId);
    } catch {
      // missing or symlinked ledger -> skip read
    }
    const explicitSkeletonId = typeof parsed.skeletonId === "string" ? parsed.skeletonId.trim() : undefined;
    const [diskBytes, coverDataUrl] = await Promise.all([
      measureDedupDirBytes(canonicalDir),
      resolveProjectCoverDataUrl(canonicalDir, {
        ...(explicitSkeletonId ? { skeletonId: explicitSkeletonId } : {}),
        ...(coverOptions?.templateMediaDirs ? { templateMediaDirs: coverOptions.templateMediaDirs } : {}),
        ...(coverOptions?.persistCoverThumbnails !== undefined
          ? { persistThumbnail: coverOptions.persistCoverThumbnails }
          : {}),
      }),
    ]);
    return {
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
      diskBytes,
      isExternal,
      missing: false,
      coverDataUrl,
    };
  } catch {
    return null;
  }
}

export async function listAllProjects(params: {
  canonicalManagedRoot: string;
  recentStore: RecentProjectsStore;
  templateMediaDirs?: readonly string[];
  persistCoverThumbnails?: boolean;
}): Promise<{ projects: ManagedProjectSummary[]; validExternalDirs: string[] }> {
  const byDir = new Map<string, ManagedProjectSummary>();
  const validExternalDirs: string[] = [];
  const coverOptions = {
    ...(params.templateMediaDirs ? { templateMediaDirs: params.templateMediaDirs } : {}),
    ...(params.persistCoverThumbnails !== undefined
      ? { persistCoverThumbnails: params.persistCoverThumbnails }
      : {}),
  };

  // 1. Scan all managed projects with bounded concurrency
  const managedEntries = await readdir(params.canonicalManagedRoot, { withFileTypes: true }).catch(
    () => [],
  );
  const candidateDirs = managedEntries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => path.join(params.canonicalManagedRoot, entry.name));
  const managedSummaries: Array<ManagedProjectSummary | null> = new Array(candidateDirs.length).fill(null);
  const SCAN_CONCURRENCY = 6;
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(SCAN_CONCURRENCY, candidateDirs.length) }, async () => {
      while (nextIdx < candidateDirs.length) {
        const idx = nextIdx++;
        managedSummaries[idx] = await inspectProjectDir(candidateDirs[idx]!, false, coverOptions);
      }
    }),
  );
  for (const summary of managedSummaries) {
    if (summary) {
      byDir.set(normKey(summary.workspaceDir), summary);
    }
  }

  // 2. Merge persisted recent projects (including external directories outside managedProjectsRoot!)
  const recents = await params.recentStore.readEntries();
  for (const rec of recents) {
    const k = normKey(rec.workspaceDir);
    if (byDir.has(k)) continue;
    const isExt = !isInsideDir(params.canonicalManagedRoot, rec.workspaceDir);
    const inspected = await inspectProjectDir(rec.workspaceDir, isExt, coverOptions);
    if (inspected) {
      const canonKey = normKey(inspected.workspaceDir);
      if (!byDir.has(canonKey)) {
        byDir.set(canonKey, inspected);
        if (isExt) validExternalDirs.push(inspected.workspaceDir);
      }
    } else if (isExt) {
      byDir.set(k, {
        projectId: rec.projectId,
        name: rec.name,
        engineId: rec.engineId,
        skeletonId: rec.skeletonId,
        workspaceDir: rec.workspaceDir,
        updatedAt: rec.updatedAt,
        previewRev: null,
        revisionCount: 0,
        diskBytes: 0,
        isExternal: true,
        missing: true,
        coverDataUrl: null,
      });
    }
  }

  const projects = [...byDir.values()].sort((a, b) =>
    a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0,
  );
  return { projects: projects.slice(0, 64), validExternalDirs };
}
