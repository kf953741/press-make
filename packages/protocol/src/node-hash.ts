import { createHash } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  ArtifactManifestSchema,
  BuiltArtifactSchema,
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
