import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { getCodexHomeDir } from "./discovery.js";

export const MAX_CODEX_IMAGE_BYTES = 32 * 1024 * 1024;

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
 * - savedPath MUST resolve via realpath strictly inside `$CODEX_HOME/generated_images/<threadId>`
 * - Max 32 MiB bounded read
 * - Magic-byte sniffed PNG / JPEG / WebP
 */
export async function readCodexImage(
  item: Record<string, unknown>,
  threadId: string,
  env: Record<string, string>,
): Promise<DecodedCodexImage> {
  let bytes: Buffer;
  if (typeof item.result === "string" && item.result.trim()) {
    const encoded = item.result
      .trim()
      .replace(/^data:image\/(?:png|jpeg|webp);base64,/i, "");
    if (
      encoded.length > Math.ceil(MAX_CODEX_IMAGE_BYTES / 3) * 4 ||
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
    const expectedRoot = path.join(realCodexHome, "generated_images", threadId);
    const realRoot = await realpath(expectedRoot);
    if (realRoot !== expectedRoot) {
      throw new Error("Codex generated_images thread directory resolved via symlink outside home");
    }
    const realFile = await realpath(item.savedPath);
    if (!isPathInsideRoot(realFile, realRoot)) {
      throw new Error("Codex saved image escapes the active thread's generated_images directory");
    }
    const handle = await open(realFile, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size <= 0 || info.size > MAX_CODEX_IMAGE_BYTES) {
        throw new Error("Codex generated image file is invalid or exceeds 32 MiB");
      }
      const buffer = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== info.size) {
        throw new Error("Codex image file changed during bounded import read");
      }
      bytes = buffer.subarray(0, length);
    } finally {
      await handle.close();
    }
  }

  const mediaType = sniffImageMediaType(bytes);
  if (!mediaType || bytes.length > MAX_CODEX_IMAGE_BYTES) {
    throw new Error("Codex returned an unsupported or corrupted image format");
  }
  return { bytes, mediaType };
}
