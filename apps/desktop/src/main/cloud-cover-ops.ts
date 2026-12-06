import { randomUUID } from "node:crypto";
import { lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import {
  CLOUD_LIMITS,
  assessCoverForCloudPublish,
  validateCoverImageBytes,
  type CloudCoverCaptureMode,
  type CloudCoverExtension,
  type CloudDesktopSaveCoverResult,
  type ValidatedCoverImage,
} from "@pressmake/cloud-contract";
import {
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  renameWithWindowsRetry,
} from "@pressmake/core";
import { PressMakeCloudApiError } from "@pressmake/studio-host/main";
import { processProjectCoverPng, writeProjectCoverAtomic } from "./diagnostics.js";

export const CLOUD_COVER_BASE_NAME = "cloud-cover" as const;
export const CLOUD_COVER_EXTENSIONS: readonly CloudCoverExtension[] = [
  "webp",
  "png",
  "jpg",
] as const;

const COVER_DATA_URL_RE = /^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/=\s]+)$/i;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_COVER_BASE64_CHARS = Math.ceil((CLOUD_LIMITS.maxCoverBytes + 3) / 3) * 4;
const pendingCoverSaves = new Map<string, Promise<void>>();

export interface DecodedCloudCoverPayload {
  readonly bytes: Buffer;
  readonly validated: ValidatedCoverImage;
  readonly coverDataUrl: string;
}

/**
 * Decodes and strictly validates a base64 PNG/JPEG/WebP Data URL for PressMake Cloud HD 16:9 covers.
 * Rejects SVG, HTML, GIF, MIME/magic mismatches, malformed base64, invalid dimensions, and >2 MiB payloads.
 */
export function decodeAndValidateCloudCoverDataUrl(
  imageDataUrl: string,
): DecodedCloudCoverPayload {
  if (typeof imageDataUrl !== "string") {
    throw new PressMakeCloudApiError(
      "COVER_INVALID",
      "Cover image must be a PNG, JPEG, or WebP base64 Data URL",
    );
  }
  const trimmed = imageDataUrl.trim();
  const match = COVER_DATA_URL_RE.exec(trimmed);
  if (!match) {
    throw new PressMakeCloudApiError(
      "COVER_INVALID",
      "Cover image must be a valid PNG, JPEG, or WebP base64 Data URL (SVG/HTML payloads are rejected)",
    );
  }

  const declaredMime = match[1]!.toLowerCase();
  const cleanBase64 = match[2]!.replace(/\s+/g, "");
  if (!cleanBase64 || cleanBase64.length > MAX_COVER_BASE64_CHARS || !STRICT_BASE64_RE.test(cleanBase64)) {
    throw new PressMakeCloudApiError(
      "COVER_INVALID",
      "Cover image base64 payload is malformed or exceeds maximum 2 MiB size limit",
    );
  }

  const raw = Buffer.from(cleanBase64, "base64");
  const validated = validateCoverImageBytes(
    new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
  );
  if (!validated.ok) {
    throw new PressMakeCloudApiError(validated.error.code, validated.error.message, {
      ...(validated.error.details ? { details: validated.error.details } : {}),
    });
  }

  if (declaredMime !== validated.value.mimeType) {
    throw new PressMakeCloudApiError(
      "COVER_INVALID",
      `Cover image Data URL MIME "${declaredMime}" does not match binary magic header "${validated.value.mimeType}"`,
    );
  }

  return {
    bytes: raw,
    validated: validated.value,
    coverDataUrl: `data:${validated.value.mimeType};base64,${raw.toString("base64")}`,
  };
}

async function tryTranscodeCoverToPngBuffer(raw: Buffer): Promise<Buffer | null> {
  try {
    const electronMod = (await import("electron")) as {
      nativeImage?: {
        createFromBuffer(buffer: Buffer): {
          isEmpty(): boolean;
          toPNG(): Buffer;
        };
      };
    };
    const nativeImage = electronMod?.nativeImage;
    if (!nativeImage || typeof nativeImage.createFromBuffer !== "function") {
      return null;
    }
    const image = nativeImage.createFromBuffer(raw);
    if (!image || image.isEmpty()) {
      return null;
    }
    const png = image.toPNG();
    return png && png.byteLength > 0 ? png : null;
  } catch {
    return null;
  }
}

async function bestEffortSyncProjectHubCoverThumbnail(params: {
  readonly canonicalWorkspaceDir: string;
  readonly decoded: DecodedCloudCoverPayload;
  readonly verifyActiveWorkspace?: () => void;
}): Promise<void> {
  try {
    let pngDataUrl: string | null = null;
    if (params.decoded.validated.mimeType === "image/png") {
      pngDataUrl = params.decoded.coverDataUrl;
    } else {
      const pngBuf = await tryTranscodeCoverToPngBuffer(params.decoded.bytes);
      if (pngBuf) {
        pngDataUrl = `data:image/png;base64,${pngBuf.toString("base64")}`;
      }
    }
    if (!pngDataUrl) return;
    const processed = processProjectCoverPng(pngDataUrl);
    params.verifyActiveWorkspace?.();
    await writeProjectCoverAtomic(params.canonicalWorkspaceDir, processed.pngBuffer);
  } catch {
    // Best-effort thumbnail sync MUST NEVER fail or block saving `.pressmake/cloud-cover.<ext>`
  }
}

export interface SaveProjectCloudCoverAtomicParams {
  readonly workspaceDir: string;
  readonly imageDataUrl: string;
  readonly captureMode?: CloudCoverCaptureMode;
  readonly driveHelperPath?: string;
  readonly verifyActiveWorkspace?: () => void;
}

/**
 * Validates and atomically writes an HD 16:9 cloud cover to `.pressmake/cloud-cover.<ext>`,
 * cleans up any stale sibling `.pressmake/cloud-cover.*` extensions, and best-effort updates
 * `.pressmake/cover.png` for the local project hub.
 */
export async function saveProjectCloudCoverAtomic(
  params: SaveProjectCloudCoverAtomicParams,
): Promise<CloudDesktopSaveCoverResult> {
  const decoded = decodeAndValidateCloudCoverDataUrl(params.imageDataUrl);
  const captureMode: CloudCoverCaptureMode = params.captureMode ?? "stage_fallback";
  if (params.captureMode && captureMode !== "custom_upload" && !assessCoverForCloudPublish(decoded.validated).isWidescreen16x9) {
    throw new PressMakeCloudApiError("COVER_INVALID", "Captured cloud covers must have a 16:9 aspect ratio");
  }

  const requestedWorkspace = await assertLocalNonNetworkRootAsync(
    params.workspaceDir,
    params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : undefined,
  );
  await assertNoSymlinkPath(requestedWorkspace, { leaf: "directory" });
  const canonicalWorkspaceDir = await realpath(requestedWorkspace);
  const workspaceIdentity = lstatSync(canonicalWorkspaceDir, { bigint: true });
  const previousSave = pendingCoverSaves.get(canonicalWorkspaceDir);
  let finishSave!: () => void;
  const pendingSave = new Promise<void>((resolve) => { finishSave = resolve; });
  pendingCoverSaves.set(canonicalWorkspaceDir, pendingSave);
  try {
    await previousSave;
    await writeCloudCoverFiles(canonicalWorkspaceDir, workspaceIdentity, decoded, params.verifyActiveWorkspace);
  } finally {
    if (pendingCoverSaves.get(canonicalWorkspaceDir) === pendingSave) pendingCoverSaves.delete(canonicalWorkspaceDir);
    finishSave();
  }

  return {
    ok: true,
    mimeType: decoded.validated.mimeType,
    extension: decoded.validated.extension,
    width: decoded.validated.width,
    height: decoded.validated.height,
    bytes: decoded.validated.bytes,
    captureMode,
    coverDataUrl: decoded.coverDataUrl,
  };
}

async function writeCloudCoverFiles(
  canonicalWorkspaceDir: string,
  workspaceIdentity: BigIntStats,
  decoded: DecodedCloudCoverPayload,
  verifyActiveWorkspace?: () => void,
): Promise<void> {

  const metaDir = path.join(canonicalWorkspaceDir, ".pressmake");
  await assertNoSymlinkPath(metaDir, { leaf: "directory" });
  const realMetaDir = await realpath(metaDir);
  const relMeta = path.relative(canonicalWorkspaceDir, realMetaDir);
  if (relMeta.toLowerCase() !== ".pressmake") {
    throw new PressMakeCloudApiError("PATH_UNSAFE", "Project metadata directory escapes workspace root");
  }

  const dirIdentity = lstatSync(realMetaDir, { bigint: true });
  const targetFilename = `${CLOUD_COVER_BASE_NAME}.${decoded.validated.extension}`;
  const targetPath = path.join(realMetaDir, targetFilename);
  const tmpPath = path.join(realMetaDir, `.${CLOUD_COVER_BASE_NAME}-${randomUUID()}.tmp`);
  const checkDirectory = () => {
    assertNoSymlinkPathSync(realMetaDir, { leaf: "directory" });
    const currentWorkspace = lstatSync(canonicalWorkspaceDir, { bigint: true });
    const currentDir = lstatSync(realMetaDir, { bigint: true });
    if (
      currentWorkspace.dev !== workspaceIdentity.dev || currentWorkspace.ino !== workspaceIdentity.ino ||
      currentDir.dev !== dirIdentity.dev ||
      currentDir.ino !== dirIdentity.ino
    ) {
      throw new Error("Project metadata directory changed while saving cloud cover");
    }
  };
  const checkTarget = () => {
    verifyActiveWorkspace?.();
    checkDirectory();
    assertNoSymlinkPathSync(targetPath, { leaf: "file", allowMissing: true });
  };
  checkTarget();

  const fh = await open(tmpPath, "wx", 0o644);
  let temporary: BigIntStats | undefined;
  const checkTemporary = () => {
    checkDirectory();
    const current = lstatSync(tmpPath, { bigint: true });
    if (!current.isFile() || !temporary || temporary.dev !== current.dev || temporary.ino !== current.ino) {
      throw new Error("Temporary cloud cover changed while saving");
    }
  };

  try {
    try {
      temporary = await fh.stat({ bigint: true });
      checkTemporary();
      await fh.writeFile(decoded.bytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await renameWithWindowsRetry(tmpPath, targetPath, undefined, () => {
      checkTarget();
      checkTemporary();
    });

    checkDirectory();
    for (const ext of CLOUD_COVER_EXTENSIONS) {
      if (ext === decoded.validated.extension) continue;
      const stalePath = path.join(realMetaDir, `${CLOUD_COVER_BASE_NAME}.${ext}`);
      try {
        const stale = lstatSync(stalePath, { throwIfNoEntry: false });
        if (stale && !stale.isDirectory()) unlinkSync(stalePath);
      } catch {
        // A stale sibling may already have been removed.
      }
    }

    if (process.platform !== "win32") {
      try {
        const dirFh = await open(realMetaDir, "r");
        try {
          await dirFh.sync();
        } finally {
          await dirFh.close();
        }
      } catch {
        // Ignore unsupported directory fsync on virtual/special filesystems
      }
    }
  } finally {
    try {
      checkTemporary();
      unlinkSync(tmpPath);
    } catch {
      // An already published or replaced temporary path needs no cleanup here.
    }
  }

  await bestEffortSyncProjectHubCoverThumbnail({
    canonicalWorkspaceDir,
    decoded,
    ...(verifyActiveWorkspace ? { verifyActiveWorkspace } : {}),
  });
}
