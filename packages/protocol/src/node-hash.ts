import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  ArtifactManifestSchema,
  BuiltArtifactSchema,
  type ArtifactManifest,
  type BuiltArtifact,
} from "./artifact.js";
import {
  assertSafeRelativePosixPath,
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
