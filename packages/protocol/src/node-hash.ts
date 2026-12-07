import { createHash } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import {
  ArtifactManifestSchema,
  BuiltArtifactSchema,
  inferArtifactContentType,
  type ArtifactFileEntry,
  type ArtifactManifest,
  type BuiltArtifact,
} from "./artifact.js";
import {
  assertSafeRelativePosixPath,
  assertTrackedSourcePath,
  isIgnoredSourceEntry,
  canonicalJson,
  encodeBase32Lower,
  hexToBase32Digest,
} from "./codec.js";

export * from "./glb-layout.js";
export * from "./audio-layout.js";

export function sha256Bytes(data: Uint8Array | string): Uint8Array {
  return createHash("sha256").update(data).digest();
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Preserve a UTF-8 BOM so an editor round trip retains the exact original bytes. */
export function decodeUtf8(data: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
}

export function sha256Base32(data: Uint8Array | string): string {
  return encodeBase32Lower(sha256Bytes(data));
}

/**
 * Streams a file on disk into SHA-256 in 1 MiB chunks so large >64 MiB binary assets
 * (`.glb`, `.blend`, textures, audio) verify with O(1) memory overhead.
 */
export async function sha256FileStreaming(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ sha256Hex: string; bytes: number }> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let bytes = 0;
    const stream = createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    const onAbort = () => {
      stream.destroy(new Error("Hashing aborted"));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytes += buf.byteLength;
      hash.update(buf);
    });
    stream.on("error", (err) => {
      cleanup();
      reject(err);
    });
    stream.on("end", () => {
      cleanup();
      resolve({ sha256Hex: hash.digest("hex"), bytes });
    });
  });
}

/** Walks the same tracked tree used for building, snapshotting and verification. */
export async function listTrackedSourceFiles(
  rootDir: string,
  signal?: AbortSignal,
  options?: { skipInvalidEntries?: boolean; ignoreNestedNodeModules?: boolean },
): Promise<string[]> {
  const paths: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    signal?.throwIfAborted();
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (isIgnoredSourceEntry(entry.name, depth)) continue;
      if (options?.ignoreNestedNodeModules && entry.name.replace(/[. ]+$/, "").toLowerCase() === "node_modules") {
        continue;
      }
      const full = path.join(dir, entry.name);
      const st = await lstat(full).catch((err: unknown) => {
        if (!options?.skipInvalidEntries) throw err;
        return null;
      });
      if (!st) continue;
      if (st.isDirectory()) {
        await walk(full, depth + 1);
      } else if (st.isFile()) {
        const relative = path.relative(rootDir, full).split(path.sep).join("/");
        try {
          paths.push(assertTrackedSourcePath(relative));
        } catch (err) {
          if (!options?.skipInvalidEntries) throw err;
        }
      } else if (!options?.skipInvalidEntries) {
        throw new Error(`Symlink or special file forbidden inside tracked tree: ${full}`);
      }
    }
  }
  await walk(rootDir, 0);
  return paths.sort();
}

export async function computeTrackedSourceDigest(
  rootDir: string,
  signal?: AbortSignal,
): Promise<string> {
  const files = [];
  for (const relative of await listTrackedSourceFiles(rootDir, signal)) {
    files.push({ path: relative, ...(await sha256FileStreaming(path.join(rootDir, relative), signal)) });
  }
  return sha256Hex(canonicalJson({ schemaVersion: 1, files }));
}

export interface BuildSourceEntry {
  filePath: string;
  sha256Hex: string;
  bytes: number;
}

/**
 * Capture a source index without retaining binary assets in memory. The hash for
 * a copied asset comes from the installed output, i.e. the exact bytes the game serves.
 */
export async function captureBuildSource(
  rootDir: string,
  outputPathFor: (relative: string) => string | undefined,
  signal?: AbortSignal,
): Promise<{ entries: ReadonlyMap<string, BuildSourceEntry>; sourceRev: string }> {
  const entries = new Map<string, BuildSourceEntry>();
  const files = [];
  for (const relative of await listTrackedSourceFiles(rootDir, signal)) {
    signal?.throwIfAborted();
    const source = path.join(rootDir, relative);
    const output = outputPathFor(relative);
    if (output) {
      await mkdir(path.dirname(output), { recursive: true });
      await copyFile(source, output);
    }
    const filePath = output ?? source;
    const hash = await sha256FileStreaming(filePath, signal);
    entries.set(relative, { filePath, ...hash });
    files.push({ path: relative, ...hash });
  }
  return { entries, sourceRev: sha256Hex(canonicalJson({ schemaVersion: 1, files })) };
}

/** esbuild consumes code on demand. Verify these exact bytes against the captured source index. */
export async function readVerifiedBuildSource(entry: BuildSourceEntry): Promise<Buffer> {
  const handle = await open(entry.filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size !== entry.bytes) {
      throw new Error(`Build source changed after capture: ${entry.filePath}`);
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength !== entry.bytes || sha256Hex(bytes) !== entry.sha256Hex) {
      throw new Error(`Build source changed after capture: ${entry.filePath}`);
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

/**
 * Normalizes manifest file order (lexicographic by path) and computes immutable SHA-256 digest
 * in both 64-char hex and 52-char RFC 1035-legal lowercase Base32 forms.
 * Excludes timestamps so identical build outputs always hash identically.
 */
export function normalizeAndHashManifest(manifest: ArtifactManifest): {
  canonicalManifest: ArtifactManifest;
  canonicalBytes: Buffer;
  artifactDigestHex: string;
  artifactDigestLabel: string;
} {
  const parsed = ArtifactManifestSchema.parse(manifest);
  const sortedFiles = [...parsed.files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const canonicalManifest: ArtifactManifest = {
    schemaVersion: 1,
    engineId: parsed.engineId,
    entry: parsed.entry,
    servingProfile: parsed.servingProfile,
    files: sortedFiles,
    totalBytes: parsed.totalBytes,
  };
  const canonicalBytes = Buffer.from(canonicalJson(canonicalManifest), "utf8");
  const artifactDigestHex = sha256Hex(canonicalBytes);
  const artifactDigestLabel = hexToBase32Digest(artifactDigestHex);
  return {
    canonicalManifest,
    canonicalBytes,
    artifactDigestHex,
    artifactDigestLabel,
  };
}

/**
 * Authoritative Node-side cryptographic verification of a `BuiltArtifact`'s identity:
 * recomputes manifest SHA-256 digest and Base32 label and verifies exact match.
 */
export function verifyBuiltArtifactIdentity(artifact: BuiltArtifact): {
  canonicalManifest: ArtifactManifest;
  artifactDigestHex: string;
  artifactDigestLabel: string;
} {
  const parsed = BuiltArtifactSchema.parse(artifact);
  const rehashed = normalizeAndHashManifest(parsed.manifest);
  if (parsed.artifactDigestHex !== rehashed.artifactDigestHex) {
    throw new Error(
      `Artifact digest mismatch vs manifest: declared=${parsed.artifactDigestHex}, computed=${rehashed.artifactDigestHex}`,
    );
  }
  if (parsed.artifactDigestLabel !== rehashed.artifactDigestLabel) {
    throw new Error(
      `Artifact Base32 label mismatch vs manifest: declared=${parsed.artifactDigestLabel}, computed=${rehashed.artifactDigestLabel}`,
    );
  }
  return {
    canonicalManifest: rehashed.canonicalManifest,
    artifactDigestHex: rehashed.artifactDigestHex,
    artifactDigestLabel: rehashed.artifactDigestLabel,
  };
}

/**
 * Authoritative Node-side on-disk verification of a sealed `BuiltArtifact`.
 * Recomputes manifest digest + label, walks `outDir` rejecting symlinks, verifies exact
 * file set equality (no missing or un-manifested extra files), and verifies every file's
 * byte length and SHA-256 hash.
 */
export async function verifyBuiltArtifactOnDisk(
  artifact: BuiltArtifact,
  signal?: AbortSignal,
): Promise<{
  canonicalManifest: ArtifactManifest;
  artifactDigestHex: string;
  artifactDigestLabel: string;
  canonicalOutDir: string;
}> {
  signal?.throwIfAborted();
  const identity = verifyBuiltArtifactIdentity(artifact);
  const canonicalOutDir = await realpath(artifact.outDir);

  const diskFiles = new Set<string>();
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink forbidden inside sealed artifact directory: ${full}`);
      }
      if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile()) {
        const rel = path.relative(canonicalOutDir, full).split(path.sep).join("/");
        assertSafeRelativePosixPath(rel);
        diskFiles.add(rel);
      } else {
        throw new Error(`Unsupported special file inside sealed artifact directory: ${full}`);
      }
    }
  }
  await walk(canonicalOutDir);

  if (diskFiles.size !== identity.canonicalManifest.files.length) {
    throw new Error(
      `Sealed artifact file count mismatch on disk: found ${diskFiles.size}, manifest declares ${identity.canonicalManifest.files.length}`,
    );
  }

  for (const entry of identity.canonicalManifest.files) {
    signal?.throwIfAborted();
    if (!diskFiles.has(entry.path)) {
      throw new Error(`Manifest file missing on disk: ${entry.path}`);
    }
    const full = path.join(canonicalOutDir, entry.path);
    const st = await lstat(full);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`Manifest entry is not a regular file: ${entry.path}`);
    }
    if (st.size !== entry.bytes) {
      throw new Error(
        `Artifact file size mismatch for ${entry.path}: disk=${st.size}, manifest=${entry.bytes}`,
      );
    }
    const { sha256Hex: actualHex, bytes: streamedBytes } = await sha256FileStreaming(full, signal);
    if (streamedBytes !== entry.bytes) {
      throw new Error(
        `Artifact file size mismatch for ${entry.path}: disk=${streamedBytes}, manifest=${entry.bytes}`,
      );
    }
    if (actualHex !== entry.sha256Hex) {
      throw new Error(
        `Artifact file SHA-256 mismatch for ${entry.path}: disk=${actualHex}, manifest=${entry.sha256Hex}`,
      );
    }
  }

  signal?.throwIfAborted();
  return {
    ...identity,
    canonicalOutDir,
  };
}

/**
 * Computes canonical SHA-256 fingerprint for idempotent commands or paid media requests.
 */
export function computeCanonicalFingerprint(payload: unknown): string {
  return sha256Hex(canonicalJson(payload));
}

export { decodeStandardPngRgba } from "./png.js";

const BUILD_IO_CONCURRENCY = 8;
const STREAM_CHUNK_BYTES = 1024 * 1024;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;

interface WrittenBuildOutput {
  sha256Hex: string;
  bytes: number;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

export function assertNoPortablePathCollisions(relPaths: readonly string[]): void {
  const seenFiles = new Map<string, string>();
  const seenDirs = new Map<string, string>();
  for (const rel of relPaths) {
    const lower = rel.toLowerCase();
    const existingFile = seenFiles.get(lower);
    if (existingFile !== undefined) {
      throw new Error(`Case-equivalent duplicate destination path rejected: "${rel}" conflicts with "${existingFile}"`);
    }
    const existingDir = seenDirs.get(lower);
    if (existingDir !== undefined) {
      throw new Error(`Case-equivalent file/directory destination conflict rejected: "${rel}" conflicts with "${existingDir}"`);
    }
    seenFiles.set(lower, rel);
    for (let end = lower.indexOf("/"); end !== -1; end = lower.indexOf("/", end + 1)) {
      const dirLower = lower.slice(0, end);
      const fileConflict = seenFiles.get(dirLower);
      if (fileConflict !== undefined) {
        throw new Error(`Case-equivalent file/directory destination conflict rejected: "${rel}" conflicts with "${fileConflict}"`);
      }
      const dir = rel.slice(0, end);
      const existing = seenDirs.get(dirLower);
      if (existing !== undefined && existing !== dir) {
        throw new Error(`Case-equivalent directory paths rejected: "${dir}" conflicts with "${existing}"`);
      }
      seenDirs.set(dirLower, dir);
    }
  }
}

export async function runBoundedParallel<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  signal?.throwIfAborted();
  if (items.length === 0) return [];
  const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), items.length);
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;

  const worker = async (): Promise<void> => {
    while (!hasError && !signal?.aborted) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index]!, index);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  };

  const workers = Array.from({ length: workerCount }, () => worker());
  await Promise.allSettled(workers);
  if (hasError) {
    throw firstError;
  }
  signal?.throwIfAborted();
  return results;
}

async function ensureParentDirsSorted(
  canonicalRoot: string,
  relPaths: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  const uniqueDirs = new Set<string>();
  for (const rel of relPaths) {
    const segments = rel.split("/");
    for (let i = 1; i < segments.length; i++) {
      uniqueDirs.add(segments.slice(0, i).join("/"));
    }
  }
  for (const relDir of [...uniqueDirs].sort()) {
    signal?.throwIfAborted();
    const absDir = path.join(canonicalRoot, relDir);
    try {
      const st = await lstat(absDir);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink forbidden inside build directory: ${absDir}`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Build output parent is not a directory: ${absDir}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        await mkdir(absDir);
      } else {
        throw err;
      }
    }
  }
}

async function streamCopyAndHashExclusive(
  srcPath: string,
  destPath: string,
  signal?: AbortSignal,
): Promise<WrittenBuildOutput> {
  signal?.throwIfAborted();
  const srcLstat = await lstat(srcPath, { bigint: true });
  if (srcLstat.isSymbolicLink() || !srcLstat.isFile()) {
    throw new Error(`Symlink or non-regular file forbidden in build source: ${srcPath}`);
  }
  const srcFh = await open(srcPath, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  let createdDest = false;
  try {
    const srcStat = await srcFh.stat({ bigint: true });
    if (!srcStat.isFile() || srcStat.dev !== srcLstat.dev || srcStat.ino !== srcLstat.ino) {
      throw new Error(`Symlink or non-regular file forbidden in build source: ${srcPath}`);
    }
    const dstFh = await open(
      destPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
      0o644,
    );
    createdDest = true;
    try {
      const hash = createHash("sha256");
      const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      let written = 0;
      while (true) {
        signal?.throwIfAborted();
        const remaining = srcStat.size - BigInt(written);
        const { bytesRead } = await srcFh.read(chunk, 0, Math.min(chunk.byteLength, Number(remaining) + 1), null);
        if (bytesRead === 0) break;
        if (BigInt(bytesRead) > remaining) throw new Error(`Build source changed during capture: ${srcPath}`);
        const slice = chunk.subarray(0, bytesRead);
        hash.update(slice);
        let offset = 0;
        while (offset < slice.byteLength) {
          const res = await dstFh.write(slice, offset, slice.byteLength - offset);
          if (!res.bytesWritten) throw new Error(`Failed to write build output: ${destPath}`);
          offset += res.bytesWritten;
        }
        written += bytesRead;
      }
      const srcAfter = await srcFh.stat({ bigint: true });
      if (BigInt(written) !== srcStat.size || srcAfter.mtimeNs !== srcStat.mtimeNs || srcAfter.ctimeNs !== srcStat.ctimeNs) {
        throw new Error(`Build source changed during capture: ${srcPath}`);
      }
      const dstStat = await dstFh.stat({ bigint: true });
      return {
        sha256Hex: hash.digest("hex"),
        bytes: written,
        dev: dstStat.dev,
        ino: dstStat.ino,
        mtimeNs: dstStat.mtimeNs,
        ctimeNs: dstStat.ctimeNs,
      };
    } finally {
      await dstFh.close();
    }
  } catch (err) {
    if (createdDest) {
      await rm(destPath, { force: true }).catch(() => {});
    }
    throw err;
  } finally {
    await srcFh.close();
  }
}

export async function writeFileExclusiveTracked(
  destPath: string,
  data: Buffer,
  expectedSha256Hex: string,
): Promise<WrittenBuildOutput> {
  const fh = await open(
    destPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
    0o644,
  );
  try {
    await fh.writeFile(data);
    const st = await fh.stat({ bigint: true });
    return {
      sha256Hex: expectedSha256Hex,
      bytes: data.byteLength,
      dev: st.dev,
      ino: st.ino,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
  } catch (err) {
    await fh.close().catch(() => {});
    await rm(destPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    await fh.close().catch(() => {});
  }
}

export async function captureBuildSourceSinglePass(
  canonicalStaging: string,
  canonicalOutDir: string,
  outputRelFor: (relative: string) => string | undefined,
  signal?: AbortSignal,
): Promise<{
  entries: ReadonlyMap<string, BuildSourceEntry>;
  sourceRev: string;
  writtenOutputs: Map<string, WrittenBuildOutput>;
}> {
  const relFiles = await listTrackedSourceFiles(canonicalStaging, signal);
  const plan = relFiles.map((relative) => {
    const outputRel = outputRelFor(relative);
    return {
      relative,
      source: path.join(canonicalStaging, relative),
      outputRel,
      outputAbs: outputRel ? path.join(canonicalOutDir, outputRel) : undefined,
    };
  });

  const copiedOutputRels = plan
    .map((item) => item.outputRel)
    .filter((rel): rel is string => rel !== undefined);
  assertNoPortablePathCollisions(relFiles);
  assertNoPortablePathCollisions(copiedOutputRels);
  await ensureParentDirsSorted(canonicalOutDir, ["assets/main.js", ...copiedOutputRels], signal);

  const writtenOutputs = new Map<string, WrittenBuildOutput>();
  const computed = await runBoundedParallel(
    plan,
    BUILD_IO_CONCURRENCY,
    async (item) => {
      signal?.throwIfAborted();
      if (item.outputAbs && item.outputRel) {
        const written = await streamCopyAndHashExclusive(item.source, item.outputAbs, signal);
        writtenOutputs.set(item.outputRel, written);
        return {
          relative: item.relative,
          entry: {
            filePath: item.outputAbs,
            sha256Hex: written.sha256Hex,
            bytes: written.bytes,
          } satisfies BuildSourceEntry,
        };
      }
      const st = await lstat(item.source);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Symlink or non-regular file forbidden in build source: ${item.source}`);
      }
      const hash = await sha256FileStreaming(item.source, signal);
      return {
        relative: item.relative,
        entry: {
          filePath: item.source,
          sha256Hex: hash.sha256Hex,
          bytes: hash.bytes,
        } satisfies BuildSourceEntry,
      };
    },
    signal,
  );

  const entries = new Map<string, BuildSourceEntry>();
  const files: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
  for (const { relative, entry } of computed) {
    entries.set(relative, entry);
    files.push({ path: relative, sha256Hex: entry.sha256Hex, bytes: entry.bytes });
  }
  return {
    entries,
    sourceRev: sha256Hex(canonicalJson({ schemaVersion: 1, files })),
    writtenOutputs,
  };
}

async function listRelativeFilesNoSymlinks(rootDir: string, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      const full = path.join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink forbidden inside build directory: ${full}`);
      }
      if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile()) {
        out.push(assertSafeRelativePosixPath(path.relative(rootDir, full).split(path.sep).join("/")));
      } else {
        throw new Error(`Unsupported special file inside build directory: ${full}`);
      }
    }
  }
  await walk(rootDir);
  return out.sort();
}

export async function listCapturedBuildOutputs(
  canonicalOutDir: string,
  writtenOutputs: ReadonlyMap<string, WrittenBuildOutput>,
  signal?: AbortSignal,
): Promise<ArtifactFileEntry[]> {
  const files = await listRelativeFilesNoSymlinks(canonicalOutDir, signal);
  const names = new Set(files);
  for (const written of writtenOutputs.keys()) {
    if (!names.has(written)) throw new Error(`Captured build output disappeared: ${written}`);
  }
  return runBoundedParallel(files, BUILD_IO_CONCURRENCY, async (relative) => {
    const full = path.join(canonicalOutDir, relative);
    const contentType = inferArtifactContentType(relative);
    const written = writtenOutputs.get(relative);
    if (!written) return { path: relative, contentType, ...await sha256FileStreaming(full, signal) };
    const st = await lstat(full, { bigint: true });
    if (!st.isFile() || st.size !== BigInt(written.bytes) || st.dev !== written.dev || st.ino !== written.ino) {
      throw new Error(`Captured build output changed: ${relative}`);
    }
    // A filesystem can finalize write timestamps when the writer closes. Confirm the bytes if its stamps changed.
    if (st.mtimeNs !== written.mtimeNs || st.ctimeNs !== written.ctimeNs) {
      const checked = await sha256FileStreaming(full, signal);
      if (checked.bytes !== written.bytes || checked.sha256Hex !== written.sha256Hex) {
        throw new Error(`Captured build output changed: ${relative}`);
      }
    }
    return { path: relative, contentType, sha256Hex: written.sha256Hex, bytes: written.bytes };
  }, signal);
}
