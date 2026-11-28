import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { getCodexHomeDir } from "./discovery.js";

export const MAX_CODEX_IMAGE_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;

export type CodexImageMediaType = "image/png" | "image/jpeg" | "image/webp";

export interface DecodedCodexImage {
  bytes: Buffer;
  mediaType: CodexImageMediaType;
}

export function sniffImageMediaType(bytes: Buffer): CodexImageMediaType | null {
  if (bytes.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function isPathInsideRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Safely reads a Codex `imageGeneration` output (inline base64 or thread-scoped savedPath).
 * Strictly enforces:
 * - Never fetches remote URLs
 * - Anchors inside `$CODEX_HOME/generated_images/<threadId>` with zero symlink segments
 * - Opens leaf with `O_RDONLY | O_NOFOLLOW` (where available) + verifies inode/dev & regular file on the open fd
 * - Bounded chunked read capped at 32 MiB and abortable via `signal`
 * - Magic-byte sniffed PNG / JPEG / WebP
 */
export async function readCodexImage(
  item: Record<string, unknown>,
  threadId: string,
  env: Record<string, string>,
  opts?: { signal?: AbortSignal; maxBytes?: number },
): Promise<DecodedCodexImage> {
  const signal = opts?.signal;
  const maxBytes = Math.min(MAX_CODEX_IMAGE_BYTES, Math.max(1024, opts?.maxBytes ?? MAX_CODEX_IMAGE_BYTES));
  signal?.throwIfAborted();

  let bytes: Buffer;
  if (typeof item.result === "string" && item.result.trim()) {
    const encoded = item.result
      .trim()
      .replace(/^data:image\/(?:png|jpeg|webp);base64,/i, "");
    if (
      encoded.length > Math.ceil(maxBytes / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
    ) {
      throw new Error("Codex returned invalid or oversized base64 image data");
    }
    bytes = Buffer.from(encoded, "base64");
  } else {
    if (!/^[A-Za-z0-9_-]+$/.test(threadId) || typeof item.savedPath !== "string") {
      throw new Error("Codex returned no usable generated image payload");
    }
    const codexHome = getCodexHomeDir(env);
    const realCodexHome = await realpath(codexHome);
    const genDir = path.join(realCodexHome, "generated_images");
    const genSt = await lstat(genDir);
    if (genSt.isSymbolicLink() || !genSt.isDirectory()) {
      throw new Error("Codex generated_images directory is invalid or a symlink");
    }
    const expectedRoot = path.join(genDir, threadId);
    const rootSt = await lstat(expectedRoot);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      throw new Error("Codex generated_images thread directory is invalid or a symlink");
    }
    const realRoot = await realpath(expectedRoot);
    if (realRoot !== expectedRoot) {
      throw new Error("Codex generated_images thread directory resolved via symlink outside home");
    }

    // Resolve savedPath relative to realRoot WITHOUT following ANY symlink under realRoot!
    // Only normalize the codexHome ancestor prefix (e.g. macOS /var -> /private/var).
    const rawCodexHome = path.resolve(codexHome);
    const rawCandidate = path.resolve(item.savedPath);
    const candidateNormalized =
      rawCodexHome !== realCodexHome && isPathInsideRoot(rawCandidate, rawCodexHome)
        ? path.join(realCodexHome, path.relative(rawCodexHome, rawCandidate))
        : rawCandidate;
    if (!isPathInsideRoot(candidateNormalized, realRoot)) {
      throw new Error("Codex saved image escapes the active thread's generated_images directory");
    }

    // Verify every path segment under realRoot is NOT a symlink before opening leaf
    const relSegments = path.relative(realRoot, candidateNormalized).split(path.sep).filter(Boolean);
    let walkPath = realRoot;
    for (let i = 0; i < relSegments.length; i++) {
      signal?.throwIfAborted();
      walkPath = path.join(walkPath, relSegments[i]!);
      const segSt = await lstat(walkPath);
      if (segSt.isSymbolicLink()) {
        throw new Error("Codex saved image escapes via symlink");
      }
      if (i < relSegments.length - 1 && !segSt.isDirectory()) {
        throw new Error("Codex saved image path contains non-directory component");
      }
    }
    const leafLstat = await lstat(walkPath);
    if (leafLstat.isSymbolicLink() || !leafLstat.isFile()) {
      throw new Error("Codex saved image must be a regular non-symlink file");
    }

    const openFlags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
    const handle = await open(walkPath, openFlags);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size <= 0 || info.size > maxBytes) {
        throw new Error("Codex generated image file is invalid or exceeds size limit");
      }
      if (
        typeof leafLstat.ino === "number" &&
        leafLstat.ino !== 0 &&
        (info.ino !== leafLstat.ino || info.dev !== leafLstat.dev)
      ) {
        throw new Error("Codex image file identity changed between validation and open");
      }
      // Verify canonical path still stays inside realRoot while fd is held open
      const realPostOpen = await realpath(walkPath);
      if (!isPathInsideRoot(realPostOpen, realRoot)) {
        throw new Error("Codex saved image escapes the active thread's generated_images directory");
      }

      const chunks: Buffer[] = [];
      let totalRead = 0;
      const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1));
      while (true) {
        signal?.throwIfAborted();
        const remaining = maxBytes + 1 - totalRead;
        if (remaining <= 0) {
          throw new Error("Codex generated image file exceeds maximum byte budget");
        }
        const toRead = Math.min(scratch.length, remaining);
        const { bytesRead } = await handle.read(scratch, 0, toRead, null);
        if (!bytesRead) break;
        totalRead += bytesRead;
        if (totalRead > maxBytes) {
          throw new Error("Codex generated image file exceeds maximum byte budget");
        }
        chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
      }
      if (totalRead <= 0) {
        throw new Error("Codex generated image file is empty");
      }
      bytes = Buffer.concat(chunks, totalRead);
    } finally {
      await handle.close();
    }
  }

  const mediaType = sniffImageMediaType(bytes);
  if (!mediaType || bytes.length > maxBytes) {
    throw new Error("Codex returned an unsupported or corrupted image format");
  }
  return { bytes, mediaType };
}
