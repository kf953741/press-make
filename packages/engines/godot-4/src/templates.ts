import { closeSync, fstatSync, linkSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { crc32, inflateRawSync } from "node:zlib";
import {
  diagnoseGodotBuild,
  parseGodotVersion,
  type ParsedGodotBuild,
} from "./discovery.js";

/** Single-threaded Web export templates required by Godot 4.3+ (variant/thread_support=false). */
export const GODOT_WEB_TEMPLATE_FILES = [
  "web_nothreads_release.zip",
  "web_nothreads_debug.zip",
] as const;

const TEMPLATE_MANIFEST_FILE = "pressmake-web-templates.json";
const TEMPLATE_TX_JOURNAL_FILE = ".pressmake-install-tx.json";
const TEMPLATE_LOCK_FILE = ".pressmake-install.lock";
const TEMPLATE_TARGETS = [...GODOT_WEB_TEMPLATE_FILES, TEMPLATE_MANIFEST_FILE];
const TEMPLATE_RUN_ID = /^[0-9a-f-]{36}$/i;

interface InstalledTemplateRecord {
  sha256Hex: string;
  bytes: number;
}

interface TemplatePairManifest {
  schemaVersion: 1;
  version: string;
  files: Record<string, InstalledTemplateRecord>;
  installedAt: string;
}

interface LegacyTemplateTxJournal {
  schemaVersion: 1;
  backups: Array<{ dest: string; backup: string }>;
  publishedWithoutBackup: string[];
  stagedTmps: string[];
}

interface TemplateTxTarget {
  dest: string;
  tmp: string;
  backup: string | null;
}

interface TemplateTxJournal {
  schemaVersion: 2;
  runId: string;
  phase: "staging" | "publishing" | "committed";
  targets: TemplateTxTarget[];
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readTemplateLock(lockPath: string): { identity: string; active: boolean } | null {
  let fd: number;
  try {
    fd = openSync(lockPath, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    const raw = readFileSync(fd, "utf8");
    let pid: number | undefined;
    try {
      const record = JSON.parse(raw) as { pid?: unknown } | null;
      if (typeof record?.pid === "number") pid = record.pid;
    } catch {
      // Older installers wrote the owner record after creating the lock.
    }
    return {
      identity: [stat.dev, stat.ino, stat.ctimeNs].join(":"),
      active: pid !== undefined ? isPidAlive(pid) : Date.now() - Number(stat.mtimeMs) < 5_000,
    };
  } finally {
    closeSync(fd);
  }
}

function claimTemplateLock(lockPath: string, readyOwnerPath: string): void {
  for (;;) {
    try {
      linkSync(readyOwnerPath, lockPath);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const owner = readTemplateLock(lockPath);
    if (!owner) continue;
    if (owner.active) {
      throw new Error("Another Godot Web template install is currently active in " + path.dirname(lockPath));
    }

    // All contenders for this dead owner must claim the same guard before unlinking it.
    // If a reaper dies, its guard can be reclaimed by the same protocol.
    const guardId = sha256Hex(Buffer.from(path.basename(lockPath) + ":" + owner.identity));
    const guardPath = path.join(path.dirname(lockPath), ".pressmake-install-reap-" + guardId);
    claimTemplateLock(guardPath, readyOwnerPath);
    try {
      if (readTemplateLock(lockPath)?.identity === owner.identity) unlinkSync(lockPath);
    } finally {
      unlinkSync(guardPath);
    }
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/** The directory lock excludes installers throughout recovery, including cleanup retries. */
async function recoverInterruptedTemplateTxLocked(folder: string): Promise<void> {
  const txPath = path.join(folder, TEMPLATE_TX_JOURNAL_FILE);
  const raw = await readFile(txPath, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (raw === null) return;
  const journal = JSON.parse(raw) as TemplateTxJournal | LegacyTemplateTxJournal;
  if (journal.schemaVersion === 1) {
    // Recover journals already on disk from the previous installer.
    const canonicalFolder = await realpath(folder);
    const insideFolder = async (file: string, allowed: (name: string) => boolean): Promise<string> => {
      const abs = path.resolve(file);
      if (!allowed(path.basename(abs)) || await realpath(path.dirname(abs)) !== canonicalFolder) {
        throw new Error("Invalid path in legacy Godot template installation journal");
      }
      return abs;
    };
    const isTarget = (name: string) => TEMPLATE_TARGETS.some((target) => target === name);
    for (const dest of journal.publishedWithoutBackup) {
      await rm(await insideFolder(dest, isTarget), { force: true });
    }
    for (const { dest, backup } of [...journal.backups].reverse()) {
      const safeDest = await insideFolder(dest, isTarget);
      const safeBackup = await insideFolder(backup, (name) => name.startsWith(".bak-"));
      if (await exists(safeBackup)) await rename(safeBackup, safeDest);
    }
    for (const tmp of journal.stagedTmps) {
      await rm(await insideFolder(tmp, (name) => name.startsWith(".tmp-")), { force: true });
    }
  } else {
    if (
      journal.schemaVersion !== 2 || !TEMPLATE_RUN_ID.test(journal.runId) ||
      !["staging", "publishing", "committed"].includes(journal.phase) ||
      journal.targets.length !== TEMPLATE_TARGETS.length ||
      !TEMPLATE_TARGETS.every((dest, index) => {
        const target = journal.targets[index];
        return target?.dest === dest &&
          target.tmp === ".tmp-" + journal.runId + "-" + dest &&
          (target.backup === null || target.backup === ".bak-" + journal.runId + "-" + dest);
      })
    ) {
      throw new Error("Invalid Godot template installation journal");
    }
    for (const { dest, tmp, backup } of [...journal.targets].reverse()) {
      const backupPath = backup === null ? null : path.join(folder, backup);
      if (journal.phase === "publishing") {
        if (backupPath === null) {
          await rm(path.join(folder, dest), { force: true });
        } else if (await exists(backupPath)) {
          await rename(backupPath, path.join(folder, dest));
        }
      } else if (journal.phase === "committed" && backupPath !== null) {
        await rm(backupPath, { force: true });
      }
      await rm(path.join(folder, tmp), { force: true });
    }
    await rm(txPath + ".w-" + journal.runId, { force: true });
  }
  await rm(txPath, { force: true });
}

async function withTemplatesDirLock<T>(
  folder: string,
  fn: (runId: string) => Promise<T>,
  opts?: { createIfMissing?: boolean },
): Promise<T> {
  if (opts?.createIfMissing !== false) {
    await mkdir(folder, { recursive: true });
  }
  const canonicalFolder = await realpath(folder);
  const runId = randomUUID();
  const lockPath = path.join(canonicalFolder, TEMPLATE_LOCK_FILE);
  const readyOwnerPath = lockPath + "-" + runId;
  let acquired = false;
  try {
    await writeFile(
      readyOwnerPath,
      JSON.stringify({ pid: process.pid, runId, startedAt: new Date().toISOString() }),
      { encoding: "utf8", flag: "wx", mode: 0o600 },
    );
    claimTemplateLock(lockPath, readyOwnerPath);
    acquired = true;
    await rm(readyOwnerPath, { force: true });
    return await fn(runId);
  } finally {
    if (acquired) await rm(lockPath, { force: true });
    await rm(readyOwnerPath, { force: true }).catch(() => {});
  }
}

const MAX_DIRECTORY_BYTES = 4 * 1024 * 1024;
const MAX_TEMPLATE_ENTRY_BYTES = 64 * 1024 * 1024;

export interface TemplatesFolderOptions {
  folder?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  executablePath?: string;
  selfContained?: boolean;
}

export interface InstallWebTemplatesOptions {
  folder: string;
  url?: string;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (progress: { receivedBytes: number; totalBytes: number; currentFile?: string }) => void;
}

export interface InstallWebTemplatesResult {
  folder: string;
  installedFiles: string[];
  totalBytes: number;
}

function absoluteEnv(value: string | undefined): string | undefined {
  return value && path.isAbsolute(value) ? value : undefined;
}

/**
 * Resolves the exact directory where Godot looks for a version's export templates:
 * - Self-contained Windows/Linux editor (`_sc_`): `<exeDir>/editor_data/export_templates/<folder>`
 * - macOS: `~/Library/Application Support/Godot/export_templates/<folder>`
 * - Windows: `%APPDATA%/Godot/export_templates/<folder>`
 * - Linux: `$XDG_DATA_HOME/godot/export_templates/<folder>`
 */
export function getGodotTemplatesFolder(
  version: string,
  opts: TemplatesFolderOptions = {},
): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const id = parseGodotVersion(version)?.folder ?? version.trim();
  if (opts.executablePath && platform !== "darwin" && opts.selfContained) {
    return path.join(path.dirname(opts.executablePath), "editor_data", "export_templates", id);
  }
  const base =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Godot")
      : platform === "win32"
        ? path.join(absoluteEnv(env.APPDATA) ?? path.join(home, "AppData", "Roaming"), "Godot")
        : path.join(absoluteEnv(env.XDG_DATA_HOME) ?? path.join(home, ".local", "share"), "godot");
  return path.join(base, "export_templates", id);
}

export async function hasGodotWebTemplates(
  version: string | null | undefined,
  opts: TemplatesFolderOptions = {},
): Promise<boolean> {
  if (!version && !opts.folder) return false;
  const folder = opts.folder?.trim() || getGodotTemplatesFolder(version!, opts);
  const lockPath = path.join(folder, TEMPLATE_LOCK_FILE);
  try {
    if (readTemplateLock(lockPath)?.active) return false;
  } catch {
    return false;
  }
  const initialEntries = await readdir(folder).catch(() => [] as string[]);
  if (initialEntries.includes(TEMPLATE_TX_JOURNAL_FILE) || initialEntries.includes(TEMPLATE_LOCK_FILE)) {
    try {
      await withTemplatesDirLock(
        folder,
        async () => {
          await recoverInterruptedTemplateTxLocked(folder);
        },
        { createIfMissing: false },
      );
    } catch {
      return false;
    }
  }
  const entries = await readdir(folder).catch(() => []);
  const files = new Set(entries);
  // Interrupted or incomplete pair transaction MUST never report ready!
  if (
    files.has(TEMPLATE_LOCK_FILE) ||
    files.has(TEMPLATE_TX_JOURNAL_FILE) ||
    entries.some((e) => e.startsWith(".bak-") || e.startsWith(".tmp-"))
  ) {
    return false;
  }
  if (!GODOT_WEB_TEMPLATE_FILES.every((required) => files.has(required))) {
    return false;
  }
  // If installed by Press Make (pair manifest present), verify BOTH files match recorded pair metadata!
  if (files.has(TEMPLATE_MANIFEST_FILE)) {
    try {
      const manifest = JSON.parse(
        await readFile(path.join(folder, TEMPLATE_MANIFEST_FILE), "utf8"),
      ) as Partial<TemplatePairManifest>;
      if (manifest.schemaVersion !== 1 || !manifest.files) return false;
      for (const required of GODOT_WEB_TEMPLATE_FILES) {
        const rec = manifest.files[required];
        if (!rec || typeof rec.bytes !== "number" || typeof rec.sha256Hex !== "string") {
          return false;
        }
        const buf = await readFile(path.join(folder, required));
        if (buf.byteLength !== rec.bytes || sha256Hex(buf) !== rec.sha256Hex) {
          return false;
        }
      }
    } catch {
      return false;
    }
  }
  try {
    return readTemplateLock(lockPath) === null;
  } catch {
    return false;
  }
}

/**
 * Builds the official Godot Release `.tpz` archive URL for a parsed official build.
 * Stable releases live on `godotengine/godot`; dev/beta/rc live on `godotengine/godot-builds`.
 */
export function getGodotTemplatesUrl(build: ParsedGodotBuild): string {
  const tag = `${build.number}-${build.status}`;
  const repo = build.status === "stable" ? "godot" : "godot-builds";
  return `https://github.com/godotengine/${repo}/releases/download/${tag}/Godot_v${tag}${build.mono ? "_mono" : ""}_export_templates.tpz`;
}

interface ZipCentralEntry {
  name: string;
  compressionMethod: number;
  expectedCrc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

class HttpRangeReader {
  constructor(
    private readonly url: string,
    private readonly fetcher: typeof fetch,
    private readonly signal?: AbortSignal,
  ) {}

  async size(): Promise<number> {
    const res = await this.fetcher(this.url, {
      method: "HEAD",
      redirect: "follow",
      ...(this.signal ? { signal: this.signal } : {}),
    });
    if (!res.ok) {
      throw new Error(`Godot templates server returned HTTP ${res.status}`);
    }
    const size = Number(res.headers.get("content-length"));
    if (!Number.isSafeInteger(size) || size < 22) {
      throw new Error("Godot templates server did not report a valid Content-Length");
    }
    return size;
  }

  /** Strictly requires `206 Partial Content` + exact `Content-Range` matching `(start, end, totalSize)`! */
  async read(
    start: number,
    end: number,
    expectedTotalSize: number,
    onChunk?: (bytes: number) => void,
  ): Promise<Buffer> {
    if (start < 0 || end < start || end >= expectedTotalSize) {
      throw new Error(`Invalid byte range ${start}-${end} for archive size ${expectedTotalSize}`);
    }
    const res = await this.fetcher(this.url, {
      headers: { range: `bytes=${start}-${end}` },
      redirect: "follow",
      ...(this.signal ? { signal: this.signal } : {}),
    });
    if (res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Godot templates server does not support HTTP Range requests (HTTP ${res.status})`);
    }
    const contentRange = res.headers.get("content-range");
    if (!contentRange) {
      await res.body?.cancel().catch(() => {});
      throw new Error("Godot templates server omitted required Content-Range header on HTTP 206");
    }
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(contentRange.trim());
    if (
      !m ||
      Number(m[1]) !== start ||
      Number(m[2]) !== end ||
      Number(m[3]) !== expectedTotalSize
    ) {
      await res.body?.cancel().catch(() => {});
      throw new Error(
        `Godot templates server returned unexpected Content-Range "${contentRange}" (expected bytes ${start}-${end}/${expectedTotalSize})`,
      );
    }
    const expectedLen = end - start + 1;
    const out = Buffer.alloc(expectedLen);
    let offset = 0;
    if (!res.body) {
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.byteLength !== expectedLen) {
        throw new Error(`Range response length mismatch: got ${buf.byteLength}, expected ${expectedLen}`);
      }
      onChunk?.(buf.byteLength);
      return buf;
    }
    for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
      if (offset + chunk.byteLength > expectedLen) {
        await res.body.cancel().catch(() => {});
        throw new Error("Range response exceeded requested byte length");
      }
      out.set(chunk, offset);
      offset += chunk.byteLength;
      onChunk?.(chunk.byteLength);
    }
    if (offset !== expectedLen) {
      throw new Error(`Range response ended early: got ${offset}, expected ${expectedLen}`);
    }
    return out;
  }
}

async function readZipCentralDirectory(
  reader: HttpRangeReader,
  totalSize: number,
): Promise<ZipCentralEntry[]> {
  const tailStart = Math.max(0, totalSize - 65_557);
  const tail = await reader.read(tailStart, totalSize - 1, totalSize);

  // Find End of Central Directory signature `PK\x05\x06`
  const eocdOffset = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocdOffset < 0 || eocdOffset + 22 > tail.byteLength) {
    throw new Error("Godot templates archive is missing a valid ZIP End of Central Directory");
  }

  let cdCount = tail.readUInt16LE(eocdOffset + 10);
  let cdSize = tail.readUInt32LE(eocdOffset + 12);
  let cdOffset = tail.readUInt32LE(eocdOffset + 16);

  // Support ZIP64 archives (Godot .tpz archives often exceed classic limits or carry ZIP64 locators)
  if (cdCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locOffset = eocdOffset - 20;
    if (locOffset < 0 || tail.readUInt32LE(locOffset) !== 0x07064b50) {
      throw new Error("Godot templates archive uses ZIP64 but is missing ZIP64 locator");
    }
    const zip64EocdOffset = Number(tail.readBigUInt64LE(locOffset + 8));
    if (!Number.isSafeInteger(zip64EocdOffset) || zip64EocdOffset < 0 || zip64EocdOffset + 56 > totalSize) {
      throw new Error("Invalid ZIP64 EOCD offset in Godot templates archive");
    }
    const z64 = await reader.read(zip64EocdOffset, zip64EocdOffset + 55, totalSize);
    if (z64.readUInt32LE(0) !== 0x06064b50) {
      throw new Error("Invalid ZIP64 EOCD signature in Godot templates archive");
    }
    cdCount = Number(z64.readBigUInt64LE(32));
    cdSize = Number(z64.readBigUInt64LE(40));
    cdOffset = Number(z64.readBigUInt64LE(48));
  }

  if (cdSize <= 0 || cdSize > MAX_DIRECTORY_BYTES || cdOffset < 0 || cdOffset + cdSize > totalSize) {
    throw new Error(`Invalid ZIP Central Directory bounds (offset=${cdOffset}, size=${cdSize})`);
  }

  const cd = await reader.read(cdOffset, cdOffset + cdSize - 1, totalSize);
  const entries: ZipCentralEntry[] = [];
  let pos = 0;
  for (let i = 0; i < cdCount; i++) {
    if (pos + 46 > cd.byteLength) {
      throw new Error(`Truncated ZIP Central Directory: expected ${cdCount} entries, stopped at ${i}`);
    }
    if (cd.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Corrupted ZIP Central Directory header at index ${i}`);
    }
    const compressionMethod = cd.readUInt16LE(pos + 10);
    const expectedCrc32 = cd.readUInt32LE(pos + 16);
    let compressedSize = cd.readUInt32LE(pos + 20);
    let uncompressedSize = cd.readUInt32LE(pos + 24);
    const nameLen = cd.readUInt16LE(pos + 28);
    const extraLen = cd.readUInt16LE(pos + 30);
    const commentLen = cd.readUInt16LE(pos + 32);
    let localHeaderOffset = cd.readUInt32LE(pos + 42);

    const nameStart = pos + 46;
    const extraStart = nameStart + nameLen;
    const extraEnd = extraStart + extraLen;
    const nextPos = extraEnd + commentLen;
    if (nextPos > cd.byteLength) {
      throw new Error(`Truncated ZIP Central Directory entry at index ${i}`);
    }
    const name = cd.subarray(nameStart, extraStart).toString("utf8");

    // Parse ZIP64 extra field (header ID 0x0001) when any 32-bit field overflows
    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      let ex = extraStart;
      while (ex + 4 <= extraEnd) {
        const tag = cd.readUInt16LE(ex);
        const len = cd.readUInt16LE(ex + 2);
        ex += 4;
        if (tag === 0x0001 && ex + len <= extraEnd) {
          let cursor = ex;
          if (uncompressedSize === 0xffffffff && cursor + 8 <= ex + len) {
            uncompressedSize = Number(cd.readBigUInt64LE(cursor));
            cursor += 8;
          }
          if (compressedSize === 0xffffffff && cursor + 8 <= ex + len) {
            compressedSize = Number(cd.readBigUInt64LE(cursor));
            cursor += 8;
          }
          if (localHeaderOffset === 0xffffffff && cursor + 8 <= ex + len) {
            localHeaderOffset = Number(cd.readBigUInt64LE(cursor));
          }
          break;
        }
        ex += len;
      }
    }

    entries.push({
      name,
      compressionMethod,
      expectedCrc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    pos = nextPos;
  }

  if (entries.length !== cdCount || pos !== cd.byteLength) {
    throw new Error(
      `ZIP Central Directory structure mismatch: parsed ${entries.length}/${cdCount} entries (${pos}/${cd.byteLength} bytes)`,
    );
  }

  return entries;
}

/**
 * Downloads ONLY Godot's single-threaded Web export templates (~17 MB instead of ~1 GB!)
 * directly from the official `.tpz` archive using HTTP Range requests, verifies each entry's
 * CRC-32 checksum, and atomically installs them into Godot's official templates directory.
 */
export async function installGodotWebTemplates(
  version: string,
  opts: InstallWebTemplatesOptions,
): Promise<InstallWebTemplatesResult> {
  const build = parseGodotVersion(version);
  if (!opts.url) {
    const problem = diagnoseGodotBuild(build);
    if (problem || !build) {
      throw new Error(`Cannot download official Web templates for Godot "${version}" (reason: ${problem ?? "unknown"})`);
    }
  }
  const url = opts.url ?? getGodotTemplatesUrl(build!);
  const fetcher = opts.fetcher ?? fetch;
  const reader = new HttpRangeReader(url, fetcher, opts.signal);

  const totalSize = await reader.size();
  const entries = await readZipCentralDirectory(reader, totalSize);
  const targets: Array<{ basename: string; entry: ZipCentralEntry }> = [];
  for (const wanted of GODOT_WEB_TEMPLATE_FILES) {
    const found = entries.find(
      (e) => e.name === wanted || e.name === `templates/${wanted}` || e.name.endsWith(`/${wanted}`),
    );
    if (!found) {
      throw new Error(`Official Godot templates archive is missing "${wanted}"`);
    }
    if (
      found.compressedSize <= 0 ||
      found.compressedSize > MAX_TEMPLATE_ENTRY_BYTES ||
      found.uncompressedSize <= 0 ||
      found.uncompressedSize > MAX_TEMPLATE_ENTRY_BYTES
    ) {
      throw new Error(`Unexpected template entry size for "${wanted}": ${found.uncompressedSize}B`);
    }
    if (found.compressionMethod !== 0 && found.compressionMethod !== 8) {
      throw new Error(`Unsupported ZIP compression method ${found.compressionMethod} for "${wanted}"`);
    }
    if (
      !Number.isSafeInteger(found.localHeaderOffset) ||
      found.localHeaderOffset < 0 ||
      found.localHeaderOffset + 30 > totalSize
    ) {
      throw new Error(`Invalid ZIP local header offset for "${wanted}": ${found.localHeaderOffset}`);
    }
    targets.push({ basename: wanted, entry: found });
  }

  const totalBytes = targets.reduce((sum, t) => sum + t.entry.compressedSize, 0);
  let receivedBytes = 0;
  opts.onProgress?.({ receivedBytes: 0, totalBytes });

  return withTemplatesDirLock(opts.folder, async (runId) => {
    await recoverInterruptedTemplateTxLocked(opts.folder);
    const staged: Record<string, InstalledTemplateRecord> = {};
    const journal: TemplateTxJournal = {
      schemaVersion: 2,
      runId,
      phase: "staging",
      targets: TEMPLATE_TARGETS.map((dest) => ({
        dest,
        tmp: `.tmp-${runId}-${dest}`,
        backup: null,
      })),
    };
    const txPath = path.join(opts.folder, TEMPLATE_TX_JOURNAL_FILE);
    const tmpTx = `${txPath}.w-${runId}`;
    const targetPath = (name: string) => path.join(opts.folder, name);
    const writeTxJournal = async () => {
      const file = await open(tmpTx, "wx");
      try {
        await file.writeFile(JSON.stringify(journal), "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(tmpTx, txPath);
    };

    try {
      // Record the temporary paths before any download can leave files behind.
      await writeTxJournal();
      for (const [index, { basename, entry }] of targets.entries()) {
        opts.signal?.throwIfAborted();
        const localHeader = await reader.read(
          entry.localHeaderOffset,
          entry.localHeaderOffset + 29,
          totalSize,
        );
        if (localHeader.readUInt32LE(0) !== 0x04034b50) {
          throw new Error(`Corrupted ZIP local header for "${basename}"`);
        }
        const localMethod = localHeader.readUInt16LE(8);
        if (localMethod !== entry.compressionMethod) {
          throw new Error(
            `ZIP local header compression method mismatch for "${basename}": local=${localMethod}, central=${entry.compressionMethod}`,
          );
        }
        const localNameLen = localHeader.readUInt16LE(26);
        const localExtraLen = localHeader.readUInt16LE(28);
        const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
        const dataEnd = dataStart + entry.compressedSize - 1;
        if (dataEnd >= totalSize) {
          throw new Error(`ZIP entry "${basename}" extends beyond archive EOF (${dataEnd} >= ${totalSize})`);
        }

        const compressed = await reader.read(dataStart, dataEnd, totalSize, (n) => {
          receivedBytes += n;
          opts.onProgress?.({ receivedBytes, totalBytes, currentFile: basename });
        });

        const uncompressed =
          entry.compressionMethod === 8
            ? inflateRawSync(compressed, { maxOutputLength: entry.uncompressedSize })
            : compressed;
        if (uncompressed.byteLength !== entry.uncompressedSize) {
          throw new Error(
            `Decompressed size mismatch for "${basename}": got ${uncompressed.byteLength}, expected ${entry.uncompressedSize}`,
          );
        }
        const actualCrc = crc32(uncompressed) >>> 0;
        if (actualCrc !== (entry.expectedCrc32 >>> 0)) {
          throw new Error(
            `CRC-32 mismatch for "${basename}": got 0x${actualCrc.toString(16)}, expected 0x${entry.expectedCrc32.toString(16)}`,
          );
        }

        await writeFile(targetPath(journal.targets[index]!.tmp), uncompressed, { flag: "wx" });
        staged[basename] = {
          sha256Hex: sha256Hex(uncompressed),
          bytes: uncompressed.byteLength,
        };
      }

      const pairManifest: TemplatePairManifest = {
        schemaVersion: 1,
        version: build?.raw ?? version,
        files: staged,
        installedAt: new Date().toISOString(),
      };
      const manifestTarget = journal.targets.at(-1)!;
      await writeFile(targetPath(manifestTarget.tmp), `${JSON.stringify(pairManifest, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
      });

      // Persist all destinations and backup paths, including the old manifest, before the first rename.
      opts.signal?.throwIfAborted();
      for (const item of journal.targets) {
        if (await exists(targetPath(item.dest))) {
          item.backup = `.bak-${runId}-${item.dest}`;
        }
      }
      journal.phase = "publishing";
      await writeTxJournal();
      for (const item of journal.targets) {
        if (item.backup !== null) await rename(targetPath(item.dest), targetPath(item.backup));
        await rename(targetPath(item.tmp), targetPath(item.dest));
      }
      journal.phase = "committed";
      await writeTxJournal();
    } catch (err) {
      try {
        await recoverInterruptedTemplateTxLocked(opts.folder);
      } catch (recoveryErr) {
        throw new AggregateError([err, recoveryErr], "Godot template install failed and rollback needs retry");
      } finally {
        await rm(tmpTx, { force: true }).catch(() => {});
      }
      throw err;
    }
    await recoverInterruptedTemplateTxLocked(opts.folder);
    return {
      folder: opts.folder,
      installedFiles: GODOT_WEB_TEMPLATE_FILES.map(targetPath),
      totalBytes,
    };
  });
}
