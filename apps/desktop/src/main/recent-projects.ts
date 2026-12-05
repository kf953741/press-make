import { lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { assertNoSymlinkPath } from "@pressmake/core";
import type { ManagedProjectSummary } from "../shared/ipc-contract.js";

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

async function tryDownscaleCoverWithElectron(buf: Buffer): Promise<string | null> {
  try {
    const electronMod = (await import("electron")) as {
      nativeImage?: {
        createFromBuffer(buffer: Buffer): {
          isEmpty(): boolean;
          getSize(): { width: number; height: number };
          resize(options: { width?: number; height?: number; quality?: "good" | "better" | "best" }): {
            toJPEG(quality: number): Buffer;
          };
          toJPEG(quality: number): Buffer;
        };
      };
    };
    const nativeImage = electronMod?.nativeImage;
    if (!nativeImage || typeof nativeImage.createFromBuffer !== "function") return null;
    const img = nativeImage.createFromBuffer(buf);
    if (!img || img.isEmpty()) return null;
    const { width } = img.getSize();
    const resized = width > 360 ? img.resize({ width: 360, quality: "good" }) : img;
    const jpeg = resized.toJPEG(80);
    if (!jpeg || jpeg.length === 0 || jpeg.length > 192 * 1024) return null;
    return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
  } catch {
    return null;
  }
}

async function readCoverDataUrl(projectDir: string): Promise<string | null> {
  // Prefer lightweight backdrop or hero asset thumbnail (< 192 KiB); transparently downscale
  // larger PNG/JPEG/WebP posters (e.g., 3 MiB generated title art) via Electron nativeImage.
  const candidates = [
    path.join(projectDir, ".pressmake", "cover.png"),
    path.join(projectDir, "assets", "title-backdrop.png"),
    path.join(projectDir, "assets", "title-backdrop.jpg"),
    path.join(projectDir, "assets", "title-backdrop.webp"),
    path.join(projectDir, "assets", "hero-boat.png"),
    path.join(projectDir, "assets", "hero-glider.png"),
    path.join(projectDir, "assets", "hero-lantern.png"),
  ];
  for (const file of candidates) {
    try {
      await assertNoSymlinkPath(file, { leaf: "file" });
      const st = await lstat(file);
      if (!st.isFile() || st.size <= 0 || st.size > 16 * 1024 * 1024) continue;
      const buf = await readFile(file);
      const isPng = buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
      const isWebp =
        buf.length >= 12 &&
        buf.toString("ascii", 0, 4) === "RIFF" &&
        buf.toString("ascii", 8, 12) === "WEBP";
      if (!isPng && !isJpeg && !isWebp) continue;
      if (st.size <= 192 * 1024) {
        const mime = isPng ? "image/png" : isJpeg ? "image/jpeg" : "image/webp";
        return `data:${mime};base64,${buf.toString("base64")}`;
      }
      const downscaled = await tryDownscaleCoverWithElectron(buf);
      if (downscaled) return downscaled;
    } catch {
      // try next
    }
  }
  return null;
}

async function inspectProjectDir(
  dir: string,
  isExternal: boolean,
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
    const [diskBytes, coverDataUrl] = await Promise.all([
      measureDedupDirBytes(canonicalDir),
      readCoverDataUrl(canonicalDir),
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
}): Promise<{ projects: ManagedProjectSummary[]; validExternalDirs: string[] }> {
  const byDir = new Map<string, ManagedProjectSummary>();
  const validExternalDirs: string[] = [];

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
        managedSummaries[idx] = await inspectProjectDir(candidateDirs[idx]!, false);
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
    const inspected = await inspectProjectDir(rec.workspaceDir, isExt);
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
