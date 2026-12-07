import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import {
  AUDIO_ASSET_EXTENSIONS,
  assertSafeRelativePosixPath,
  assertTrackedSourcePath,
  isValidSha256Hex,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { MAX_MEDIA_FILE_BYTES, MAX_MODEL3D_FILE_BYTES } from "./media-workshop.js";
import {
  SandboxViolationError,
  assertLocalNonNetworkRoot,
  assertNoSymlinkPath,
  ensureParentDirsNoSymlink,
  isOutsideRoot,
  readRegularFileBounded,
  renameWithWindowsRetry,
  type RestrictedWorkspaceOps,
} from "./sandbox.js";

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_CREDITS_BYTES = 1024 * 1024;
const LIBRARY_MANIFEST_FILENAME = "library.manifest.json";
const CREDITS_FILENAME = "CREDITS.md";
const CREDITS_START_MARKER = "<!-- pressmake:credits:start -->";
const CREDITS_END_MARKER = "<!-- pressmake:credits:end -->";

const AUDIO_EXTS = new Set<string>(Object.values(AUDIO_ASSET_EXTENSIONS));
const ASSET_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".svg", ...AUDIO_EXTS, ".glb", ".gltf"]);
const VALID_KINDS = new Set<AssetLibraryKind>(["image", "audio", "model3d"]);

export type AssetLibraryKind = "image" | "audio" | "model3d";

function maxBytesForLibraryKind(kind: AssetLibraryKind): number {
  return kind === "model3d" ? MAX_MODEL3D_FILE_BYTES : MAX_MEDIA_FILE_BYTES;
}

export interface AssetAttribution {
  license: string;
  author?: string;
  sourceUrl?: string;
  title?: string;
  notes?: string;
}

export interface LibraryAssetMetadata {
  id: string;
  sha256: string;
  relPath: string;
  blobRelPath: string;
  kind: AssetLibraryKind;
  bytes: number;
  tags: string[];
  createdAt: string;
  attribution?: AssetAttribution;
}

export interface LibraryManifest {
  schemaVersion: 1;
  updatedAt: string;
  entries: LibraryAssetMetadata[];
}

export interface LibraryAssetEntry {
  id: string;
  path: string;
  source: "workspace" | "library";
  kind: AssetLibraryKind;
  bytes: number;
  sha256?: string;
  blobRelPath?: string;
  tags?: string[];
  createdAt?: string;
  attribution?: AssetAttribution;
}

type SafeParseResult<T> = { success: true; data: T } | { success: false; error: Error };

function makeSchema<T>(parser: (input: unknown) => T): {
  parse(input: unknown): T;
  safeParse(input: unknown): SafeParseResult<T>;
} {
  return {
    parse: parser,
    safeParse(input: unknown): SafeParseResult<T> {
      try {
        return { success: true, data: parser(input) };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    },
  };
}

function assertPlainRecord(input: unknown, label: string, allowedKeys: ReadonlySet<string>): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${label} must be a plain object`);
  }
  const rec = input as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unexpected property "${key}" in ${label}`);
    }
  }
  return rec;
}

function parseRequiredTrimmedString(val: unknown, label: string, maxLen: number): string {
  if (typeof val !== "string") throw new Error(`${label} must be a string`);
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw new Error(`${label} must be 1..${maxLen} non-empty characters`);
  }
  return trimmed;
}

function parseOptionalTrimmedString(val: unknown, label: string, maxLen: number): string | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== "string") throw new Error(`${label} must be a string`);
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLen) {
    throw new Error(`${label} exceeds max length ${maxLen}`);
  }
  return trimmed;
}

function parseOptionalHttpUrl(val: unknown, label: string): string | undefined {
  const str = parseOptionalTrimmedString(val, label, 500);
  if (str === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(str);
  } catch {
    throw new Error(`${label} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http: or https: protocol`);
  }
  return str;
}

function normalizeTags(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("tags must be an array of strings");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") throw new Error("Each tag must be a string");
    const clean = item.trim().toLowerCase();
    if (!clean) continue;
    if (clean.length > 64) throw new Error(`Tag exceeds max length 64: ${clean}`);
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
    if (out.length > 64) throw new Error("Asset cannot exceed 64 tags");
  }
  return out;
}

export function classifyLibraryAssetKind(relPath: string): AssetLibraryKind | null {
  const ext = path.posix.extname(relPath.replace(/\\/g, "/")).toLowerCase();
  if (!ASSET_EXTS.has(ext)) return null;
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (ext === ".glb" || ext === ".gltf") return "model3d";
  return "image";
}

export const AssetLibraryKindSchema = makeSchema<AssetLibraryKind>((input) => {
  if (typeof input !== "string" || !VALID_KINDS.has(input as AssetLibraryKind)) {
    throw new Error(`Invalid AssetLibraryKind: ${String(input)}`);
  }
  return input as AssetLibraryKind;
});

const ATTRIBUTION_KEYS = new Set(["license", "author", "sourceUrl", "title", "notes"]);
export const AssetAttributionSchema = makeSchema<AssetAttribution>((input) => {
  const rec = assertPlainRecord(input, "AssetAttribution", ATTRIBUTION_KEYS);
  const license = parseRequiredTrimmedString(rec.license, "attribution.license", 160);
  const author = parseOptionalTrimmedString(rec.author, "attribution.author", 200);
  const sourceUrl = parseOptionalHttpUrl(rec.sourceUrl, "attribution.sourceUrl");
  const title = parseOptionalTrimmedString(rec.title, "attribution.title", 200);
  const notes = parseOptionalTrimmedString(rec.notes, "attribution.notes", 500);
  return {
    license,
    ...(author !== undefined ? { author } : {}),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };
});

const METADATA_KEYS = new Set([
  "id",
  "sha256",
  "relPath",
  "blobRelPath",
  "kind",
  "bytes",
  "tags",
  "createdAt",
  "attribution",
]);
export const LibraryAssetMetadataSchema = makeSchema<LibraryAssetMetadata>((input) => {
  const rec = assertPlainRecord(input, "LibraryAssetMetadata", METADATA_KEYS);
  const id = parseRequiredTrimmedString(rec.id, "entry.id", 256);
  if (typeof rec.sha256 !== "string" || !isValidSha256Hex(rec.sha256)) {
    throw new Error("entry.sha256 must be a 64-character lowercase SHA-256 hex digest");
  }
  if (typeof rec.relPath !== "string") throw new Error("entry.relPath must be a string");
  const relPath = assertSafeRelativePosixPath(rec.relPath);
  const inferredKind = classifyLibraryAssetKind(relPath);
  if (!inferredKind) throw new Error(`Unsupported library asset extension in relPath: ${relPath}`);
  const kind = AssetLibraryKindSchema.parse(rec.kind);
  if (kind !== inferredKind) {
    throw new Error(`Library asset kind "${kind}" does not match extension of "${relPath}" (expected "${inferredKind}")`);
  }
  if (typeof rec.blobRelPath !== "string") throw new Error("entry.blobRelPath must be a string");
  const blobRelPath = assertSafeRelativePosixPath(rec.blobRelPath);
  if (!blobRelPath.startsWith("blobs/") || blobRelPath.split("/").length !== 2) {
    throw new Error(`Invalid blobRelPath (expected blobs/<sha256><ext>): ${blobRelPath}`);
  }
  const ext = path.posix.extname(relPath).toLowerCase();
  if (blobRelPath !== `blobs/${rec.sha256}${ext}`) {
    throw new Error(`blobRelPath "${blobRelPath}" does not match content hash/extension "blobs/${rec.sha256}${ext}"`);
  }
  const maxBytes = maxBytesForLibraryKind(kind);
  if (typeof rec.bytes !== "number" || !Number.isSafeInteger(rec.bytes) || rec.bytes < 1 || rec.bytes > maxBytes) {
    throw new Error(`entry.bytes must be an integer in 1..${maxBytes}`);
  }
  const tags = normalizeTags(rec.tags);
  const createdAt = parseRequiredTrimmedString(rec.createdAt, "entry.createdAt", 64);
  const attribution = rec.attribution !== undefined ? AssetAttributionSchema.parse(rec.attribution) : undefined;
  return {
    id,
    sha256: rec.sha256,
    relPath,
    blobRelPath,
    kind,
    bytes: rec.bytes,
    tags,
    createdAt,
    ...(attribution !== undefined ? { attribution } : {}),
  };
});

const MANIFEST_KEYS = new Set(["schemaVersion", "updatedAt", "entries"]);
export const LibraryManifestSchema = makeSchema<LibraryManifest>((input) => {
  const rec = assertPlainRecord(input, "LibraryManifest", MANIFEST_KEYS);
  if (rec.schemaVersion !== 1) {
    throw new Error(`Unsupported LibraryManifest schemaVersion: ${String(rec.schemaVersion)}`);
  }
  const updatedAt = parseRequiredTrimmedString(rec.updatedAt, "manifest.updatedAt", 64);
  if (!Array.isArray(rec.entries)) {
    throw new Error("manifest.entries must be an array");
  }
  const entries = rec.entries.map((item) => LibraryAssetMetadataSchema.parse(item));
  return { schemaVersion: 1, updatedAt, entries };
});

const libraryMutationQueues = new Map<string, Promise<void>>();

async function withLibraryLock<T>(canonicalRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = canonicalRoot.toLowerCase();
  const prev = libraryMutationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  libraryMutationQueues.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (libraryMutationQueues.get(key) === chained) {
      libraryMutationQueues.delete(key);
    }
  }
}

async function ensureDirectoryNoSymlink(targetDir: string): Promise<string> {
  const abs = path.resolve(targetDir);
  assertLocalNonNetworkRoot(abs);
  await assertNoSymlinkPath(abs, { leaf: "directory", allowMissing: true });
  const { root } = path.parse(abs);
  const relSegments = abs.slice(root.length).split(path.sep).filter(Boolean);
  let cur = root;
  for (const seg of relSegments) {
    cur = path.join(cur, seg);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) {
        if (!(process.platform === "darwin" && (cur === "/var" || cur === "/tmp" || cur === "/etc"))) {
          throw new SandboxViolationError(`Symlink directory forbidden at: ${cur}`);
        }
      } else if (!st.isDirectory()) {
        throw new SandboxViolationError(`Expected directory at: ${cur}`);
      }
    } catch (err) {
      if (err instanceof SandboxViolationError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        await mkdir(cur).catch((mkErr: NodeJS.ErrnoException) => {
          if (mkErr.code !== "EEXIST") throw mkErr;
        });
        const st = await lstat(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new SandboxViolationError(`Created directory failed safety check: ${cur}`);
        }
      } else {
        throw err;
      }
    }
  }
  await assertNoSymlinkPath(abs, { leaf: "directory" });
  return realpath(abs);
}

async function writeFileAtomicNoFollow(targetPath: string, data: Uint8Array, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const dir = path.dirname(targetPath);
  await assertNoSymlinkPath(dir, { leaf: "directory" });
  await assertNoSymlinkPath(targetPath, { leaf: "file", allowMissing: true });
  const tmpPath = path.join(dir, `.tmp-${randomUUID()}`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW;
  const fh = await open(tmpPath, flags, 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  await fh.close();
  try {
    await assertNoSymlinkPath(targetPath, { leaf: "file", allowMissing: true });
    await renameWithWindowsRetry(tmpPath, targetPath, signal);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function loadLibraryManifest(rootDir: string): Promise<LibraryManifest | null> {
  const absRoot = path.resolve(rootDir);
  assertLocalNonNetworkRoot(absRoot);
  await assertNoSymlinkPath(absRoot, { leaf: "directory", allowMissing: true });
  let rootStats;
  try {
    rootStats = await lstat(absRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new SandboxViolationError(`Library root must be a non-symlink directory: ${absRoot}`);
  }
  const canonicalRoot = await realpath(absRoot);
  const manifestPath = path.join(canonicalRoot, LIBRARY_MANIFEST_FILENAME);
  let manifestStats;
  try {
    manifestStats = await lstat(manifestPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (manifestStats.isSymbolicLink() || !manifestStats.isFile()) {
    throw new SandboxViolationError(`Library manifest must be a regular non-symlink file: ${manifestPath}`);
  }
  const raw = await readRegularFileBounded(manifestPath, MAX_MANIFEST_BYTES);
  const parsed: unknown = JSON.parse(raw.toString("utf8"));
  return LibraryManifestSchema.parse(parsed);
}

export interface ImportAssetToUserLibraryOptions {
  libraryDir: string;
  sourcePath?: string;
  bytes?: Uint8Array;
  targetRelPath: string;
  tags?: readonly string[];
  attribution?: AssetAttribution;
  signal?: AbortSignal;
}

export async function importAssetToUserLibrary(opts: ImportAssetToUserLibraryOptions): Promise<LibraryAssetEntry> {
  opts.signal?.throwIfAborted();
  if (opts.sourcePath === undefined && opts.bytes === undefined) {
    throw new Error("importAssetToUserLibrary requires either sourcePath or bytes");
  }
  if (opts.sourcePath !== undefined && opts.bytes !== undefined) {
    throw new Error("importAssetToUserLibrary accepts either sourcePath or bytes, not both");
  }
  const safeRelPath = assertSafeRelativePosixPath(opts.targetRelPath.trim());
  const kind = classifyLibraryAssetKind(safeRelPath);
  if (!kind) {
    throw new Error(`Unsupported library asset file extension: ${safeRelPath}`);
  }
  const ext = path.posix.extname(safeRelPath).toLowerCase();
  const tags = normalizeTags(opts.tags);
  const attribution = opts.attribution !== undefined ? AssetAttributionSchema.parse(opts.attribution) : undefined;

  const maxBytes = maxBytesForLibraryKind(kind);
  let rawBytes: Uint8Array;
  if (opts.bytes !== undefined) {
    if (opts.bytes.byteLength === 0 || opts.bytes.byteLength > maxBytes) {
      throw new Error(`Asset byte size (${opts.bytes.byteLength}) out of allowed bounds (1..${maxBytes})`);
    }
    rawBytes = opts.bytes;
  } else {
    const absSource = path.resolve(opts.sourcePath!);
    assertLocalNonNetworkRoot(absSource);
    rawBytes = await readRegularFileBounded(absSource, maxBytes, opts.signal);
    if (rawBytes.byteLength === 0) {
      throw new Error(`Source asset file is empty: ${opts.sourcePath}`);
    }
  }

  const canonicalRoot = await ensureDirectoryNoSymlink(opts.libraryDir);
  return withLibraryLock(canonicalRoot, async () => {
    opts.signal?.throwIfAborted();
    const sha256 = sha256Hex(rawBytes);
    const blobName = `${sha256}${ext}`;
    const blobRelPath = assertSafeRelativePosixPath(`blobs/${blobName}`);
    const blobsDir = await ensureParentDirsNoSymlink(canonicalRoot, ["blobs", blobName]);
    const blobAbsPath = path.join(blobsDir, blobName);
    if (isOutsideRoot(path.relative(canonicalRoot, blobAbsPath))) {
      throw new SandboxViolationError(`Blob path escapes library root: ${blobRelPath}`);
    }

    let needWriteBlob = true;
    try {
      const st = await lstat(blobAbsPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new SandboxViolationError(`Existing blob path is not a regular file: ${blobAbsPath}`);
      }
      const existing = await readRegularFileBounded(blobAbsPath, maxBytes, opts.signal);
      if (sha256Hex(existing) === sha256) {
        needWriteBlob = false;
      }
    } catch (err) {
      if (err instanceof SandboxViolationError) throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (needWriteBlob) {
      await writeFileAtomicNoFollow(blobAbsPath, rawBytes, opts.signal);
    }

    const existingManifest = await loadLibraryManifest(canonicalRoot);
    const now = new Date().toISOString();
    const entries = [...(existingManifest?.entries ?? [])];
    const prevIdx = entries.findIndex((e) => e.relPath === safeRelPath);
    const prev = prevIdx >= 0 ? entries[prevIdx] : undefined;
    const mergedTags = tags.length > 0 ? tags : (prev?.tags ?? []);
    const mergedAttribution = attribution ?? prev?.attribution;
    const metadata: LibraryAssetMetadata = LibraryAssetMetadataSchema.parse({
      id: safeRelPath,
      sha256,
      relPath: safeRelPath,
      blobRelPath,
      kind,
      bytes: rawBytes.byteLength,
      tags: mergedTags,
      createdAt: prev && prev.sha256 === sha256 ? prev.createdAt : now,
      ...(mergedAttribution !== undefined ? { attribution: mergedAttribution } : {}),
    });
    if (prevIdx >= 0) {
      entries[prevIdx] = metadata;
    } else {
      entries.push(metadata);
    }
    entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

    const nextManifest: LibraryManifest = LibraryManifestSchema.parse({
      schemaVersion: 1,
      updatedAt: now,
      entries,
    });
    const manifestAbsPath = path.join(canonicalRoot, LIBRARY_MANIFEST_FILENAME);
    await writeFileAtomicNoFollow(
      manifestAbsPath,
      Buffer.from(`${JSON.stringify(nextManifest, null, 2)}\n`, "utf8"),
      opts.signal,
    );

    return {
      id: metadata.id,
      path: metadata.relPath,
      source: "library",
      kind: metadata.kind,
      bytes: metadata.bytes,
      sha256: metadata.sha256,
      blobRelPath: metadata.blobRelPath,
      tags: [...metadata.tags],
      createdAt: metadata.createdAt,
      ...(metadata.attribution !== undefined ? { attribution: metadata.attribution } : {}),
    };
  });
}

interface CreditsRow {
  targetPath: string;
  title: string;
  license: string;
  author: string;
  sourceUrl: string;
  sourceId: string;
  notes: string;
}

const CREDITS_MARKDOWN_SYNTAX = new Set(Array.from('&<>\\`*_[]!()~:@#'));
const CREDITS_MARKER_LINES = /^<!-- pressmake:credits:(start|end) -->$/gm;

function escapeMdCell(value: string | undefined): string {
  if (!value || !value.trim()) return "—";
  const text = value.trim().replace(/[\r\n]+/g, " ");
  return Array.from(text, (char) => {
    if (char === "|") return "\\|";
    if (CREDITS_MARKDOWN_SYNTAX.has(char)) return `&#${char.charCodeAt(0)};`;
    return char;
  }).join("").replace(/\bwww\./gi, (prefix) => `${prefix.slice(0, -1)}&#46;`);
}

function unescapeMdCell(cell: string): string {
  const trimmed = cell.trim();
  if (trimmed === "—") return "";
  return trimmed.replace(/\\\||&#(\d{1,3});/g, (encoded, code: string | undefined) => {
    if (code === undefined) return "|";
    const char = String.fromCharCode(Number(code));
    return CREDITS_MARKDOWN_SYNTAX.has(char) || char === "." ? char : encoded;
  });
}

function formatCodeCell(value: string): string {
  return /[`|\\<>\r\n]/.test(value) ? escapeMdCell(value) : `\`${value}\``;
}

function parseCodeCell(cell: string): string {
  const text = cell.trim();
  if (text.startsWith("`") && text.endsWith("`")) return text.slice(1, -1).replace(/\\\|/g, "|");
  return unescapeMdCell(text);
}

function splitMdTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return null;
  const inner = trimmed.slice(1, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "\\" && inner[i + 1] === "|") {
      cur += "\\|";
      i++;
    } else if (ch === "|") {
      cells.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

function formatCreditsTable(rows: readonly CreditsRow[]): string {
  const sorted = [...rows].sort((a, b) => (a.targetPath < b.targetPath ? -1 : a.targetPath > b.targetPath ? 1 : 0));
  const lines = [
    CREDITS_START_MARKER,
    "| Asset Path | Title | License | Author | Source | Library ID | Notes |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...sorted.map(
      (r) =>
        `| ${formatCodeCell(r.targetPath)} | ${escapeMdCell(r.title)} | ${escapeMdCell(r.license)} | ${escapeMdCell(r.author)} | ${escapeMdCell(r.sourceUrl)} | ${formatCodeCell(r.sourceId)} | ${escapeMdCell(r.notes)} |`,
    ),
    CREDITS_END_MARKER,
  ];
  return lines.join("\n");
}

function parseCreditsRows(block: string): CreditsRow[] {
  const rows: CreditsRow[] = [];
  for (const line of block.split(/\r?\n/)) {
    const cells = splitMdTableRow(line);
    if (!cells || cells.length !== 7) continue;
    const first = cells[0]!.trim();
    if (first === "Asset Path" || /^-{3,}$/.test(first)) continue;
    const targetPath = parseCodeCell(cells[0]!);
    if (!targetPath) continue;
    rows.push({
      targetPath,
      title: unescapeMdCell(cells[1]!),
      license: unescapeMdCell(cells[2]!),
      author: unescapeMdCell(cells[3]!),
      sourceUrl: unescapeMdCell(cells[4]!),
      sourceId: parseCodeCell(cells[5]!),
      notes: unescapeMdCell(cells[6]!),
    });
  }
  return rows;
}

export function upsertCreditsMarkdown(
  existingContent: string | null,
  entry: { targetPath: string; sourceId: string; attribution: AssetAttribution },
): string {
  const safeTarget = assertSafeRelativePosixPath(entry.targetPath.trim());
  const sourceId = parseRequiredTrimmedString(entry.sourceId, "credits.sourceId", 512);
  const attr = AssetAttributionSchema.parse(entry.attribution);
  const nextRow: CreditsRow = {
    targetPath: safeTarget,
    title: attr.title ?? "",
    license: attr.license,
    author: attr.author ?? "",
    sourceUrl: attr.sourceUrl ?? "",
    sourceId,
    notes: attr.notes ?? "",
  };

  const normalizedExisting = existingContent?.replace(/\r\n/g, "\n") ?? "";
  if (!normalizedExisting.trim()) {
    return `# Asset Credits\n\n${formatCreditsTable([nextRow])}\n`;
  }

  const markers = Array.from(normalizedExisting.matchAll(CREDITS_MARKER_LINES));
  const start = markers.findIndex((marker, index) => marker[1] === "start" && markers[index + 1]?.[1] === "end");
  if (start >= 0) {
    const startIdx = markers[start]!.index;
    const endIdx = markers[start + 1]!.index;
    const inner = normalizedExisting.slice(startIdx + CREDITS_START_MARKER.length, endIdx);
    const rows = parseCreditsRows(inner).filter((r) => r.targetPath !== safeTarget);
    rows.push(nextRow);
    const before = normalizedExisting.slice(0, startIdx);
    const after = normalizedExisting.slice(endIdx + CREDITS_END_MARKER.length);
    const rebuilt = `${before}${formatCreditsTable(rows)}${after}`;
    return rebuilt.endsWith("\n") ? rebuilt : `${rebuilt}\n`;
  }

  const trimmed = normalizedExisting.replace(/\n+$/, "");
  return `${trimmed}\n\n${formatCreditsTable([nextRow])}\n`;
}

export type AssetLibrarySearchOps = Pick<RestrictedWorkspaceOps, "listFiles" | "statFile">;
export type AssetLibraryUseOps = Pick<RestrictedWorkspaceOps, "readBytes" | "writeBytes">;

export interface SearchAssetLibraryOptions {
  query?: string;
  kind?: AssetLibraryKind | "all";
  tag?: string;
  libraryRoots?: readonly string[];
  limit?: number;
}

export async function searchAssetLibrary(
  ops: AssetLibrarySearchOps,
  opts: SearchAssetLibraryOptions = {},
): Promise<LibraryAssetEntry[]> {
  const q = (opts.query ?? "").trim().toLowerCase();
  const kindFilter = opts.kind ?? "all";
  const tagFilter = (opts.tag ?? "").trim().toLowerCase();
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));
  const out: LibraryAssetEntry[] = [];

  if (!tagFilter) {
    const wsFiles = await ops.listFiles();
    for (const rel of wsFiles) {
      if (out.length >= limit) break;
      const kind = classifyLibraryAssetKind(rel);
      if (!kind) continue;
      if (kindFilter !== "all" && kind !== kindFilter) continue;
      if (q && !rel.toLowerCase().includes(q)) continue;
      try {
        const { bytes } = await ops.statFile(rel);
        out.push({ id: `ws:${rel}`, path: rel, source: "workspace", kind, bytes });
      } catch {
        // skip unreadable
      }
    }
  }

  for (let rootIdx = 0; rootIdx < (opts.libraryRoots ?? []).length; rootIdx++) {
    if (out.length >= limit) break;
    const rootDir = path.resolve(opts.libraryRoots![rootIdx]!);
    const safeRoot = await assertNoSymlinkPath(rootDir, { leaf: "directory" }).then(() => true, () => false);
    if (!safeRoot) continue;

    const manifest = await loadLibraryManifest(rootDir).catch(() => null);
    if (manifest) {
      for (const entry of manifest.entries) {
        if (out.length >= limit) break;
        if (kindFilter !== "all" && entry.kind !== kindFilter) continue;
        if (tagFilter && !entry.tags.some((t) => t.toLowerCase() === tagFilter)) continue;
        if (q) {
          const haystack = [
            entry.relPath,
            entry.id,
            ...entry.tags,
            entry.attribution?.title ?? "",
            entry.attribution?.author ?? "",
            entry.attribution?.license ?? "",
            entry.attribution?.notes ?? "",
          ]
            .join(" ")
            .toLowerCase();
          if (!haystack.includes(q)) continue;
        }
        out.push({
          id: `lib${rootIdx}:${entry.relPath}`,
          path: entry.relPath,
          source: "library",
          kind: entry.kind,
          bytes: entry.bytes,
          sha256: entry.sha256,
          blobRelPath: entry.blobRelPath,
          tags: [...entry.tags],
          createdAt: entry.createdAt,
          ...(entry.attribution !== undefined ? { attribution: entry.attribution } : {}),
        });
      }
      continue;
    }

    if (tagFilter) continue;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 4 || out.length >= limit) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (out.length >= limit) break;
        if (ent.name.startsWith(".")) continue;
        const full = path.join(dir, ent.name);
        const st = await lstat(full).catch(() => null);
        if (!st || st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          await walk(full, depth + 1);
        } else if (st.isFile()) {
          const rel = path.relative(rootDir, full).split(path.sep).join("/");
          const kind = classifyLibraryAssetKind(rel);
          if (!kind) continue;
          if (kindFilter !== "all" && kind !== kindFilter) continue;
          if (q && !rel.toLowerCase().includes(q)) continue;
          out.push({ id: `lib${rootIdx}:${rel}`, path: rel, source: "library", kind, bytes: st.size });
        }
      }
    };
    await walk(rootDir, 0);
  }

  return out.slice(0, limit);
}

export interface UseAssetFromLibraryOptions {
  assetId: string;
  targetPath: string;
  libraryRoots?: readonly string[];
  writeCredits?: boolean;
  defaultAttribution?: AssetAttribution;
}

export type UseAssetFromLibraryResult = {
  assetId: string;
  targetPath: string;
  bytes: number;
  creditsUpdated: boolean;
  attribution?: AssetAttribution;
};

export async function useAssetFromLibrary(
  ops: AssetLibraryUseOps,
  opts: UseAssetFromLibraryOptions,
  signal?: AbortSignal,
): Promise<UseAssetFromLibraryResult> {
  signal?.throwIfAborted();
  const safeTargetPath = assertTrackedSourcePath(assertSafeRelativePosixPath(opts.targetPath.trim()));
  let bytes: Buffer | undefined;
  let attribution: AssetAttribution | undefined;

  if (opts.assetId.startsWith("ws:")) {
    const rel = assertSafeRelativePosixPath(opts.assetId.slice(3));
    const srcKind = classifyLibraryAssetKind(rel);
    const readMaxBytes = srcKind ? maxBytesForLibraryKind(srcKind) : MAX_MEDIA_FILE_BYTES;
    bytes = await ops.readBytes(rel, { maxFileBytes: readMaxBytes, ...(signal ? { signal } : {}) });
  } else {
    const m = /^lib(\d+):(.+)$/.exec(opts.assetId);
    if (!m) {
      throw new Error(`Invalid library assetId "${opts.assetId}" (use pressmake_library_search first)`);
    }
    const rootIdx = Number(m[1]);
    const key = m[2]!;
    const rootDir = opts.libraryRoots?.[rootIdx];
    if (!rootDir) {
      throw new Error(`Unknown asset library root index ${rootIdx}`);
    }
    const absRoot = path.resolve(rootDir);
    assertLocalNonNetworkRoot(absRoot);
    await assertNoSymlinkPath(absRoot, { leaf: "directory" });
    const canonicalRoot = await realpath(absRoot);
    const manifest = await loadLibraryManifest(canonicalRoot);
    const manifestEntry = manifest?.entries.find((e) => e.relPath === key || e.id === key);
    if (manifestEntry) {
      const safeBlobRel = assertSafeRelativePosixPath(manifestEntry.blobRelPath);
      const blobFull = path.resolve(canonicalRoot, safeBlobRel);
      if (isOutsideRoot(path.relative(canonicalRoot, blobFull))) {
        throw new SandboxViolationError(`Library blob escapes root: ${safeBlobRel}`);
      }
      bytes = await readRegularFileBounded(blobFull, maxBytesForLibraryKind(manifestEntry.kind), signal);
      if (sha256Hex(bytes) !== manifestEntry.sha256) {
        throw new Error(`Library asset integrity mismatch for "${opts.assetId}" (SHA-256 verification failed)`);
      }
      attribution = manifestEntry.attribution;
    } else {
      const safe = assertSafeRelativePosixPath(key);
      const srcKind = classifyLibraryAssetKind(safe);
      if (!srcKind) throw new Error(`Unsupported library asset: ${safe}`);
      const full = path.resolve(canonicalRoot, safe);
      if (isOutsideRoot(path.relative(canonicalRoot, full))) {
        throw new SandboxViolationError(`Library path escapes root: ${safe}`);
      }
      bytes = await readRegularFileBounded(full, maxBytesForLibraryKind(srcKind), signal);
    }
  }

  signal?.throwIfAborted();
  const targetKind = classifyLibraryAssetKind(safeTargetPath);
  const writeMaxBytes = targetKind ? maxBytesForLibraryKind(targetKind) : MAX_MEDIA_FILE_BYTES;
  const written = await ops.writeBytes(safeTargetPath, bytes, {
    maxFileBytes: writeMaxBytes,
    ...(signal ? { signal } : {}),
  });

  let creditsUpdated = false;
  const creditsAttribution = attribution ?? opts.defaultAttribution;
  if (creditsAttribution && opts.writeCredits !== false) {
    signal?.throwIfAborted();
    let existingCredits: string | null = null;
    try {
      const cur = await ops.readBytes(CREDITS_FILENAME, {
        maxFileBytes: MAX_CREDITS_BYTES,
        ...(signal ? { signal } : {}),
      });
      existingCredits = cur.toString("utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const nextCredits = upsertCreditsMarkdown(existingCredits, {
      targetPath: safeTargetPath,
      sourceId: opts.assetId,
      attribution: creditsAttribution,
    });
    if (nextCredits !== existingCredits) {
      await ops.writeBytes(CREDITS_FILENAME, Buffer.from(nextCredits, "utf8"), {
        maxFileBytes: MAX_CREDITS_BYTES,
        ...(signal ? { signal } : {}),
      });
      creditsUpdated = true;
    }
  }

  return {
    assetId: opts.assetId,
    targetPath: safeTargetPath,
    bytes: written.bytes,
    creditsUpdated,
    ...(attribution !== undefined ? { attribution } : {}),
  };
}
