import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import {
  AUDIO_PRESETS,
  MAX_MEDIA_FILE_BYTES,
  assertNoSymlinkPath,
  checkPixelArtInWorkspace,
  checkPixelArtRgba,
  cropRgba,
  decodePngRgba,
  downscalePngDataUrlForAi,
  encodePngRgba,
  fixPixelArtRgba,
  generateProceduralWavAudio,
  parseRgbHexColor,
  processImageInWorkspace,
  removeBackgroundRgba,
  resizeRgba,
  synthesizeProceduralWavBuffer,
  trimTransparentRgba,
  type AudioPresetId,
  type DecodedRgbaImage,
  type FixPixelArtOptions,
  type FixPixelArtResult,
  type GenerateAudioArgs,
  type ImageProcessArgs,
  type PixelArtCheckExpectations,
  type PixelArtCheckItem,
  type PixelArtCheckReport,
  type RestrictedWorkspaceOps,
  type SynthesizeWavParams,
} from "@pressmake/core";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";

export {
  AUDIO_PRESETS,
  MAX_MEDIA_FILE_BYTES,
  checkPixelArtInWorkspace,
  checkPixelArtRgba,
  cropRgba,
  decodePngRgba,
  downscalePngDataUrlForAi,
  encodePngRgba,
  fixPixelArtRgba,
  generateProceduralWavAudio,
  parseRgbHexColor,
  processImageInWorkspace,
  removeBackgroundRgba,
  resizeRgba,
  synthesizeProceduralWavBuffer,
  trimTransparentRgba,
  type AudioPresetId,
  type DecodedRgbaImage,
  type FixPixelArtOptions,
  type FixPixelArtResult,
  type GenerateAudioArgs,
  type ImageProcessArgs,
  type PixelArtCheckExpectations,
  type PixelArtCheckItem,
  type PixelArtCheckReport,
  type SynthesizeWavParams,
};

const MEDIA_FILE_LIMIT = { maxFileBytes: MAX_MEDIA_FILE_BYTES };
const ASSET_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".svg", ".wav", ".ogg", ".mp3", ".glb", ".gltf"]);

export interface LibraryAssetEntry {
  id: string;
  path: string;
  source: "workspace" | "library";
  kind: "image" | "audio" | "model3d";
  bytes: number;
}

function classifyAssetKind(relPath: string): "image" | "audio" | "model3d" | null {
  const ext = path.extname(relPath).toLowerCase();
  if (!ASSET_EXTS.has(ext)) return null;
  if (ext === ".wav" || ext === ".ogg" || ext === ".mp3") return "audio";
  if (ext === ".glb" || ext === ".gltf") return "model3d";
  return "image";
}

export async function searchAssetLibrary(
  ops: RestrictedWorkspaceOps,
  opts: { query?: string; kind?: "image" | "audio" | "model3d" | "all"; libraryRoots?: readonly string[] },
): Promise<LibraryAssetEntry[]> {
  const q = (opts.query ?? "").trim().toLowerCase();
  const kindFilter = opts.kind ?? "all";
  const out: LibraryAssetEntry[] = [];

  const wsFiles = await ops.listFiles();
  for (const rel of wsFiles) {
    const kind = classifyAssetKind(rel);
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

  for (let rootIdx = 0; rootIdx < (opts.libraryRoots ?? []).length; rootIdx++) {
    const rootDir = path.resolve(opts.libraryRoots![rootIdx]!);
    const safeRoot = await assertNoSymlinkPath(rootDir, { leaf: "directory" }).then(() => true, () => false);
    if (!safeRoot) continue;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 4 || out.length >= 100) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (out.length >= 100) break;
        if (ent.name.startsWith(".")) continue;
        const full = path.join(dir, ent.name);
        const st = await lstat(full).catch(() => null);
        if (!st || st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          await walk(full, depth + 1);
        } else if (st.isFile()) {
          const rel = path.relative(rootDir, full).split(path.sep).join("/");
          const kind = classifyAssetKind(rel);
          if (!kind) continue;
          if (kindFilter !== "all" && kind !== kindFilter) continue;
          if (q && !rel.toLowerCase().includes(q)) continue;
          out.push({ id: `lib${rootIdx}:${rel}`, path: rel, source: "library", kind, bytes: st.size });
        }
      }
    };
    await walk(rootDir, 0);
  }

  return out.slice(0, 100);
}

export async function useAssetFromLibrary(
  ops: RestrictedWorkspaceOps,
  opts: { assetId: string; targetPath: string; libraryRoots?: readonly string[] },
  signal?: AbortSignal,
): Promise<{ assetId: string; targetPath: string; bytes: number }> {
  let bytes: Buffer;
  if (opts.assetId.startsWith("ws:")) {
    const rel = opts.assetId.slice(3);
    bytes = await ops.readBytes(rel, MEDIA_FILE_LIMIT);
  } else {
    const m = /^lib(\d+):(.+)$/.exec(opts.assetId);
    if (!m) {
      throw new Error(`Invalid library assetId "${opts.assetId}" (use pressmake_library_search first)`);
    }
    const rootIdx = Number(m[1]);
    const rel = m[2]!;
    const rootDir = opts.libraryRoots?.[rootIdx];
    if (!rootDir) {
      throw new Error(`Unknown asset library root index ${rootIdx}`);
    }
    const safe = assertSafeRelativePosixPath(rel);
    if (!classifyAssetKind(safe)) throw new Error(`Unsupported library asset: ${safe}`);
    const full = path.resolve(rootDir, safe);
    await assertNoSymlinkPath(full, { leaf: "file" });
    const handle = await open(full, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size > MAX_MEDIA_FILE_BYTES) throw new Error(`Invalid library file: ${rel}`);
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
  }
  signal?.throwIfAborted();
  const written = await ops.writeBytes(opts.targetPath, bytes, { ...MEDIA_FILE_LIMIT, ...(signal ? { signal } : {}) });
  return { assetId: opts.assetId, targetPath: opts.targetPath, bytes: written.bytes };
}
