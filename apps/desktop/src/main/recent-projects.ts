import { lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { assertNoSymlinkPath, decodePngRgba, encodePngRgba, resizeRgba } from "@pressmake/core";
import type { ManagedProjectSummary } from "../shared/ipc-contract.js";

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

const MAX_COVER_FILE_BYTES = 16 * 1024 * 1024;
const MAX_COVER_DATA_URL_BYTES = 192 * 1024;
const MAX_PERSISTED_PNG_BYTES = 190 * 1024;
const MIN_CUSTOM_BACKDROP_WIDTH = 240;

type CoverFormat = "png" | "jpeg" | "webp";

interface DecodedCoverCandidate {
  format: CoverFormat;
  mime: string;
  buffer: Buffer;
  dataUrl: string;
  width: number | null;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

function getDefaultTemplateMediaDirs(): string[] {
  const dirs = [
    path.resolve(THIS_DIR, "../renderer/media"),
    path.resolve(THIS_DIR, "../../../workbench/dist/media"),
    path.resolve(THIS_DIR, "../../../workbench/src/media"),
    path.resolve(THIS_DIR, "../../../workbench/src/rail-templates-craft/covers"),
  ];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === "string" && resourcesPath.trim().length > 0) {
    dirs.unshift(
      path.join(resourcesPath, "renderer", "media"),
      path.join(resourcesPath, "app.asar", "renderer", "media"),
    );
  }
  return dirs;
}

function detectImageFormat(buf: Buffer): { format: CoverFormat; mime: string; width: number | null } | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const width = buf.length >= 24 ? buf.readUInt32BE(16) : null;
    return { format: "png", mime: "image/png", width };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { format: "jpeg", mime: "image/jpeg", width: null };
  }
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    let width: number | null = null;
    if (buf.length >= 30 && buf.toString("ascii", 12, 16) === "VP8X") {
      width = 1 + buf.readUIntLE(24, 3);
    } else if (buf.length >= 30 && buf.toString("ascii", 12, 16) === "VP8 ") {
      width = buf.readUInt16LE(26) & 0x3fff;
    } else if (buf.length >= 25 && buf.toString("ascii", 12, 16) === "VP8L") {
      const bits = buf.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
    }
    return { format: "webp", mime: "image/webp", width };
  }
  return null;
}

function tryDownscalePngPureNode(buf: Buffer): { buffer: Buffer; format: "png"; mime: "image/png" } | null {
  try {
    const decoded = decodePngRgba(buf);
    for (const side of [480, 384, 320, 240, 192]) {
      const ratio = Math.min(1, side / Math.max(decoded.width, decoded.height));
      const width = Math.max(1, Math.round(decoded.width * ratio));
      const height = Math.max(1, Math.round(decoded.height * ratio));
      const out =
        ratio === 1 && buf.byteLength <= MAX_PERSISTED_PNG_BYTES
          ? buf
          : encodePngRgba(ratio === 1 ? decoded : resizeRgba(decoded, width, height, "bilinear"));
      if (out.byteLength <= MAX_PERSISTED_PNG_BYTES) {
        return { buffer: out, format: "png", mime: "image/png" };
      }
    }
    return null;
  } catch {
    return null;
  }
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
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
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

async function tryDownscaleCoverWithElectron(
  buf: Buffer,
  preferPng = false,
): Promise<{ buffer: Buffer; format: CoverFormat; mime: string } | null> {
  try {
    const electronMod = (await import("electron")) as {
      nativeImage?: {
        createFromBuffer(buffer: Buffer): {
          isEmpty(): boolean;
          getSize(): { width: number; height: number };
          resize(options: { width?: number; height?: number; quality?: "good" | "better" | "best" }): {
            toJPEG(quality: number): Buffer;
            toPNG(): Buffer;
          };
          toJPEG(quality: number): Buffer;
          toPNG(): Buffer;
        };
      };
    };
    const nativeImage = electronMod?.nativeImage;
    if (!nativeImage || typeof nativeImage.createFromBuffer !== "function") return null;
    const img = nativeImage.createFromBuffer(buf);
    if (!img || img.isEmpty()) return null;
    const { width } = img.getSize();
    const resized = width > 360 ? img.resize({ width: 360, quality: "better" }) : img;
    if (preferPng && typeof resized.toPNG === "function") {
      const png = resized.toPNG();
      if (png && png.length > 0 && png.length <= MAX_PERSISTED_PNG_BYTES) {
        return { buffer: png, format: "png", mime: "image/png" };
      }
    }
    const jpeg = resized.toJPEG(82);
    if (!jpeg || jpeg.length === 0 || jpeg.length > MAX_COVER_DATA_URL_BYTES) return null;
    return { buffer: jpeg, format: "jpeg", mime: "image/jpeg" };
  } catch {
    return null;
  }
}

async function readSafeImageCandidate(file: string): Promise<DecodedCoverCandidate | null> {
  try {
    await assertNoSymlinkPath(file, { leaf: "file" });
    const st = await lstat(file);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_COVER_FILE_BYTES) return null;
    const buf = await readFile(file);
    const meta = detectImageFormat(buf);
    if (!meta) return null;
    if (buf.byteLength <= MAX_COVER_DATA_URL_BYTES) {
      return {
        format: meta.format,
        mime: meta.mime,
        buffer: buf,
        dataUrl: `data:${meta.mime};base64,${buf.toString("base64")}`,
        width: meta.width,
      };
    }
    const downscaled =
      (meta.format === "png" ? tryDownscalePngPureNode(buf) : null) ??
      (await tryDownscaleCoverWithElectron(buf, meta.format === "png"));
    if (!downscaled) return null;
    return {
      format: downscaled.format,
      mime: downscaled.mime,
      buffer: downscaled.buffer,
      dataUrl: `data:${downscaled.mime};base64,${downscaled.buffer.toString("base64")}`,
      width: meta.width,
    };
  } catch {
    return null;
  }
}

async function hasExistingPersistedCover(metaDir: string): Promise<boolean> {
  for (const name of ["cover.png", "cover.webp", "cover.jpg"]) {
    try {
      const st = await lstat(path.join(metaDir, name));
      if (st.isFile() && st.size > 0) return true;
    } catch {
      // missing
    }
  }
  return false;
}

async function persistCoverThumbnail(projectDir: string, candidate: DecodedCoverCandidate): Promise<void> {
  try {
    const metaDir = path.join(path.resolve(projectDir), ".pressmake");
    await assertNoSymlinkPath(metaDir, { leaf: "directory" });
    const realMetaDir = await realpath(metaDir);
    if (await hasExistingPersistedCover(realMetaDir)) return;

    let writeBuf = candidate.buffer;
    let ext: "png" | "webp" | "jpg" =
      candidate.format === "png" ? "png" : candidate.format === "webp" ? "webp" : "jpg";

    if (candidate.format !== "png") {
      const pngConverted = await tryDownscaleCoverWithElectron(candidate.buffer, true);
      if (pngConverted && pngConverted.format === "png") {
        writeBuf = pngConverted.buffer;
        ext = "png";
      }
    } else if (writeBuf.byteLength > MAX_PERSISTED_PNG_BYTES) {
      const downscaled = tryDownscalePngPureNode(writeBuf);
      if (!downscaled) return;
      writeBuf = downscaled.buffer;
    }

    const targetPath = path.join(realMetaDir, `cover.${ext}`);
    await assertNoSymlinkPath(targetPath, { leaf: "file", allowMissing: true });
    const tmpPath = path.join(realMetaDir, `.cover-auto-${randomUUID()}.tmp`);
    try {
      await writeFile(tmpPath, writeBuf);
      if (await hasExistingPersistedCover(realMetaDir)) {
        await unlink(tmpPath).catch(() => {});
        return;
      }
      await rename(tmpPath, targetPath);
    } catch {
      await unlink(tmpPath).catch(() => {});
    }
  } catch {
    // Best-effort cache persistence; never fail project listing on read-only or symlinked dirs.
  }
}

async function findTemplateCoverCandidate(
  skeletonId: string | undefined,
  templateMediaDirs: readonly string[],
): Promise<DecodedCoverCandidate | null> {
  const key = typeof skeletonId === "string" ? skeletonId.trim() : "";
  if (!key || key === "blank") return null;
  const filename = KNOWN_TEMPLATE_COVER_FILES[key];
  if (!filename) return null;
  for (const dir of templateMediaDirs) {
    const candidate = await readSafeImageCandidate(path.join(dir, filename));
    if (candidate) return candidate;
  }
  return null;
}

async function findGenericAssetCover(projectDir: string): Promise<DecodedCoverCandidate | null> {
  const assetsDir = path.join(projectDir, "assets");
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
      if (st && st.isFile() && st.size > 0 && st.size <= MAX_COVER_FILE_BYTES) {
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
  // 1. Persisted cover inside `.pressmake/` always takes absolute priority.
  const explicitCovers = [
    path.join(projectDir, ".pressmake", "cover.png"),
    path.join(projectDir, ".pressmake", "cover.webp"),
    path.join(projectDir, ".pressmake", "cover.jpg"),
  ];
  for (const file of explicitCovers) {
    const found = await readSafeImageCandidate(file);
    if (found) return found.dataUrl;
  }

  const persist = options.persistThumbnail !== false;
  const knownTemplateKey =
    typeof options.skeletonId === "string" &&
    options.skeletonId.trim().length > 0 &&
    options.skeletonId.trim() !== "blank" &&
    Object.prototype.hasOwnProperty.call(KNOWN_TEMPLATE_COVER_FILES, options.skeletonId.trim());

  // 2. Custom / high-res cover or title backdrop artwork inside `assets/`.
  const backdropCandidates = [
    path.join(projectDir, "assets", "cover.png"),
    path.join(projectDir, "assets", "cover.webp"),
    path.join(projectDir, "assets", "cover.jpg"),
    path.join(projectDir, "assets", "poster.png"),
    path.join(projectDir, "assets", "poster.webp"),
    path.join(projectDir, "assets", "poster.jpg"),
    path.join(projectDir, "assets", "title-backdrop.png"),
    path.join(projectDir, "assets", "title-backdrop.webp"),
    path.join(projectDir, "assets", "title-backdrop.jpg"),
    path.join(projectDir, "assets", "backdrop.png"),
    path.join(projectDir, "assets", "backdrop.webp"),
    path.join(projectDir, "assets", "backdrop.jpg"),
    path.join(projectDir, "assets", "thumbnail.png"),
    path.join(projectDir, "assets", "thumbnail.webp"),
    path.join(projectDir, "assets", "thumbnail.jpg"),
    path.join(projectDir, "assets", "key-art.png"),
    path.join(projectDir, "assets", "key-art.webp"),
    path.join(projectDir, "assets", "key-art.jpg"),
  ];
  for (const file of backdropCandidates) {
    const found = await readSafeImageCandidate(file);
    if (!found) continue;
    // Skip tiny built-in template placeholder backdrops (128x72 / 160x90) when a crisp 720x405 template cover exists.
    const isTinyTemplatePlaceholder =
      knownTemplateKey &&
      path.basename(file).startsWith("title-backdrop.") &&
      found.width !== null &&
      found.width < MIN_CUSTOM_BACKDROP_WIDTH;
    if (isTinyTemplatePlaceholder) continue;
    if (persist) await persistCoverThumbnail(projectDir, found);
    return found.dataUrl;
  }

  // 3. Built-in known template 16:9 artwork matched by `skeletonId` (never applied to blank projects).
  const mediaDirs = options.templateMediaDirs ?? getDefaultTemplateMediaDirs();
  const templateCover = await findTemplateCoverCandidate(options.skeletonId, mediaDirs);
  if (templateCover) {
    if (persist) await persistCoverThumbnail(projectDir, templateCover);
    return templateCover.dataUrl;
  }

  // 4. Fallback to any remaining project hero/asset cover image inside `assets/`.
  const assetFallback = await findGenericAssetCover(projectDir);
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
    await assertNoSymlinkPath(projJsonPath, { leaf: "file" });
    const st = await lstat(projJsonPath);
    if (!st.isFile() || st.size > 256 * 1024) return null;
    const parsed = JSON.parse(await readFile(projJsonPath, "utf8")) as {
      projectId?: string;
      name?: string;
      engineId?: string;
      skeletonId?: string;
      updatedAt?: string;
      createdAt?: string;
    };
    if (typeof parsed.projectId !== "string" || typeof parsed.name !== "string") return null;
    const canonicalDir = await realpath(dir);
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
