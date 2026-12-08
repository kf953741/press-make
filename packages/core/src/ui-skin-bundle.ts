import { randomUUID } from "node:crypto";
import {
  AssetsManifestSchema,
  assertSafeRelativePosixPath,
  buildTransparentAssetPrompt,
  type AssetProvenance,
  type AssetsManifest,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { RestrictedWorkspaceOps } from "./sandbox.js";
import {
  buildUiSkinDescriptor,
  prepareTransparentUiAsset,
  type NineSliceAnalysisResult,
  type PrepareTransparentUiAssetOptions,
  type UiAssetRejectionCode,
  type UiAlphaInspection,
  type UiNineSliceRejectReason,
  type UiSkinAlphaMode,
  type UiSkinDescriptor,
  type UiSkinEdgeMode,
  type UiSkinInsets,
} from "./ui-skin-processor.js";

export const DEFAULT_UI_SKIN_EMBLEM_SLOT_ID = "ui-skin-emblem";
export const DEFAULT_UI_SKIN_FRAME_SLOT_ID = "ui-skin-frame";
export const DEFAULT_UI_SKIN_EMBLEM_PATH = "assets/ui/skin-emblem.png";
export const DEFAULT_UI_SKIN_FRAME_PATH = "assets/ui/skin-frame.png";
export const DEFAULT_UI_SKIN_DESCRIPTOR_PATH = "assets/ui/ui-skin.descriptor.json";

export interface UiSkinPromptInput {
  readonly themePrompt: string;
  readonly palette?: string;
  readonly motif?: string;
  readonly projectName?: string;
  readonly supportsNativeAlpha?: boolean;
  readonly chromaKeyLabel?: string;
}

export interface UiSkinPromptPair {
  readonly emblemPrompt: string;
  readonly framePrompt: string;
}

/**
 * Builds the cohesive 2-asset UI skin prompt pair defined in `game-ui-frontend/SKILL.md`:
 * - Call 1: Signature Emblem / Title Mark with generous exterior margin and zero baked HUD text.
 * - Call 2: Reusable Front-On 9-Slice Frame with corner detail, even straight sides, and a quiet center.
 */
export function buildUiSkinPrompts(input: UiSkinPromptInput): UiSkinPromptPair {
  const theme = input.themePrompt.trim();
  if (!theme) {
    throw new Error("UI skin themePrompt is required");
  }
  const projectPrefix = input.projectName?.trim() ? `for the game "${input.projectName.trim()}" ` : "";
  const styleClauses = [
    theme,
    input.palette?.trim() ? `color palette: ${input.palette.trim()}` : "",
    input.motif?.trim() ? `shape motif: ${input.motif.trim()}` : "",
  ].filter(Boolean).join("; ");

  const rawEmblem = [
    `One isolated signature game UI crest/emblem ornament ${projectPrefix}matching: ${styleClauses}.`,
    "Centered silhouette with generous clean exterior margin on all four sides, crisp edges, iconic readable form.",
    "Exclude letters, words, numbers, watermarks, perspective floor shadows, or full scene backgrounds.",
  ].join(" ");

  const rawFrame = [
    `One empty front-facing 9-slice UI panel frame ${projectPrefix}matching the emblem's exact material, color palette, and style: ${styleClauses}.`,
    "Use flat directional light with a clean margin around the outer silhouette.",
    "Detail belongs strictly in the four corners; keep top, right, bottom, and left borders straight and visually even so they stretch cleanly.",
    "Keep the interior center calm, flat, and quiet enough for live localized HUD text with strong contrast.",
    "Exclude letters, symbols, center crests, perspective tilt, and external drop shadows.",
  ].join(" ");

  const promptOpts = {
    ...(input.supportsNativeAlpha !== undefined ? { supportsNativeAlpha: input.supportsNativeAlpha } : {}),
    ...(input.chromaKeyLabel?.trim() ? { chromaKeyLabel: input.chromaKeyLabel.trim() } : {}),
  };

  return {
    emblemPrompt: buildTransparentAssetPrompt(rawEmblem, promptOpts),
    framePrompt: buildTransparentAssetPrompt(rawFrame, promptOpts),
  };
}

export interface UiSkinFallbackContract {
  /** True when the frame failed 9-slice validation and the offline base frame must remain intact. */
  readonly preserveOfflineBaseFrame: boolean;
  readonly ornamentPlacement: "header-crest" | "none";
  readonly minTouchHitboxPx: 44;
  readonly preserveLiveTextContrast: true;
  readonly preserveFocusRings: true;
  readonly reasons: readonly UiNineSliceRejectReason[];
}

export interface UiSkinBundleDescriptor {
  readonly schemaVersion: 1;
  readonly kind: "pressmake.ui-skin.bundle";
  readonly bundleId: string;
  readonly createdAt: string;
  readonly themePrompt?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly descriptorPath: string;
  readonly emblemSlotId: string;
  readonly frameSlotId: string;
  readonly emblem: UiSkinDescriptor;
  readonly frame: UiSkinDescriptor;
  readonly frameRenderMode: "nine-slice" | "ornament-only";
  readonly fallbackContract: UiSkinFallbackContract;
  readonly bundleSha256: string;
}

export interface ProcessTwoAssetUiSkinInput {
  readonly rawEmblemBytes: Buffer;
  readonly rawFrameBytes: Buffer;
  readonly bundleId?: string;
  readonly createdAt?: string;
  readonly themePrompt?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly emblemSlotId?: string;
  readonly frameSlotId?: string;
  readonly emblemPath?: string;
  readonly framePath?: string;
  readonly descriptorPath?: string;
  readonly dpr?: number;
  readonly insets?: UiSkinInsets;
  readonly edgeMode?: UiSkinEdgeMode;
  readonly emblemAlphaOptions?: PrepareTransparentUiAssetOptions;
  readonly frameAlphaOptions?: PrepareTransparentUiAssetOptions;
}

export interface ProcessedTwoAssetUiSkin {
  readonly ok: true;
  readonly bundleId: string;
  readonly emblemPath: string;
  readonly framePath: string;
  readonly descriptorPath: string;
  readonly emblemSlotId: string;
  readonly frameSlotId: string;
  readonly emblemPngBuffer: Buffer;
  readonly framePngBuffer: Buffer;
  readonly descriptorJsonBuffer: Buffer;
  readonly emblemSha256: string;
  readonly frameSha256: string;
  readonly descriptorSha256: string;
  readonly emblemAlphaMode: Exclude<UiSkinAlphaMode, "opaque">;
  readonly frameAlphaMode: Exclude<UiSkinAlphaMode, "opaque">;
  readonly emblemBackgroundRemoved: boolean;
  readonly frameBackgroundRemoved: boolean;
  readonly emblemPreservedNativeAlpha: boolean;
  readonly framePreservedNativeAlpha: boolean;
  readonly descriptor: UiSkinBundleDescriptor;
  readonly frameAnalysis: NineSliceAnalysisResult;
}

export interface FailedTwoAssetUiSkin {
  readonly ok: false;
  readonly failedAsset: "emblem" | "frame";
  readonly code: UiAssetRejectionCode;
  readonly reason: string;
  readonly inspection?: UiAlphaInspection;
}

export type ProcessTwoAssetUiSkinResult = ProcessedTwoAssetUiSkin | FailedTwoAssetUiSkin;

function assertSafeUiAssetPath(rawPath: string, expectedExt: ".png" | ".json", label: string): string {
  const safe = assertSafeRelativePosixPath(rawPath.trim().replace(/^\.\//, ""));
  if (!safe.startsWith("assets/")) {
    throw new Error(`${label} must reside under assets/ (got "${safe}")`);
  }
  if (!safe.toLowerCase().endsWith(expectedExt)) {
    throw new Error(`${label} must end with ${expectedExt} (got "${safe}")`);
  }
  return safe;
}

function computeUiSkinBundleSha256(parts: {
  readonly emblemPath: string;
  readonly emblemSha256: string;
  readonly framePath: string;
  readonly frameSha256: string;
  readonly frameConfidence: UiSkinDescriptor["confidence"];
  readonly frameInsets: UiSkinInsets;
  readonly frameContentPadding: UiSkinDescriptor["contentPadding"];
  readonly frameEdgeMode: UiSkinEdgeMode;
  readonly emblemSlotId: string;
  readonly frameSlotId: string;
}): string {
  return sha256Hex(JSON.stringify([
    "pressmake.ui-skin.bundle.v1",
    parts.emblemSlotId,
    parts.emblemPath,
    parts.emblemSha256.toLowerCase(),
    parts.frameSlotId,
    parts.framePath,
    parts.frameSha256.toLowerCase(),
    parts.frameConfidence,
    parts.frameEdgeMode,
    parts.frameInsets.top,
    parts.frameInsets.right,
    parts.frameInsets.bottom,
    parts.frameInsets.left,
    parts.frameContentPadding.top,
    parts.frameContentPadding.right,
    parts.frameContentPadding.bottom,
    parts.frameContentPadding.left,
  ]));
}

export function serializeUiSkinBundleDescriptor(descriptor: UiSkinBundleDescriptor): {
  readonly descriptorJsonBuffer: Buffer;
  readonly descriptorSha256: string;
} {
  const descriptorJsonBuffer = Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
  return {
    descriptorJsonBuffer,
    descriptorSha256: sha256Hex(descriptorJsonBuffer),
  };
}

/**
 * Shared 2-asset UI skin processor used identically by both the Agent tool layer
 * (`packages/agent/src/host-tools.ts`) and Studio Host (`packages/studio-host/src/host/ui-skin-ops.ts`).
 *
 * Pipeline:
 * 1. Runs `prepareTransparentUiAsset` on both raw emblem & frame PNGs (preserving native alpha
 *    verbatim or cleanly keying/despilling uniform chroma backdrops).
 * 2. Computes SHA-256 strictly from the final kept PNG buffers (NEVER pre-cleanup raw bytes).
 * 3. Runs `buildUiSkinDescriptor` on both assets (full 9-slice scan & stretch verification on frame).
 * 4. Packages both PNGs + validated descriptor JSON + explicit `ornament-only` fallback contract
 *    as one atomic verified bundle.
 */
export function processTwoAssetUiSkin(input: ProcessTwoAssetUiSkinInput): ProcessTwoAssetUiSkinResult {
  const emblemPath = assertSafeUiAssetPath(
    input.emblemPath ?? DEFAULT_UI_SKIN_EMBLEM_PATH,
    ".png",
    "emblemPath",
  );
  const framePath = assertSafeUiAssetPath(
    input.framePath ?? DEFAULT_UI_SKIN_FRAME_PATH,
    ".png",
    "framePath",
  );
  const descriptorPath = assertSafeUiAssetPath(
    input.descriptorPath ?? DEFAULT_UI_SKIN_DESCRIPTOR_PATH,
    ".json",
    "descriptorPath",
  );
  if (emblemPath.toLowerCase() === framePath.toLowerCase()) {
    throw new Error("emblemPath and framePath must be distinct files");
  }

  const emblemSlotId = (input.emblemSlotId?.trim() || DEFAULT_UI_SKIN_EMBLEM_SLOT_ID);
  const frameSlotId = (input.frameSlotId?.trim() || DEFAULT_UI_SKIN_FRAME_SLOT_ID);
  if (emblemSlotId === frameSlotId) {
    throw new Error("emblemSlotId and frameSlotId must be distinct");
  }

  const emblemPrepared = prepareTransparentUiAsset(input.rawEmblemBytes, {
    trimChroma: true,
    guardMarginPx: 2,
    ...(input.emblemAlphaOptions ?? {}),
  });
  if (!emblemPrepared.ok) {
    return {
      ok: false,
      failedAsset: "emblem",
      code: emblemPrepared.code,
      reason: emblemPrepared.reason,
      ...(emblemPrepared.inspection ? { inspection: emblemPrepared.inspection } : {}),
    };
  }

  const framePrepared = prepareTransparentUiAsset(input.rawFrameBytes, {
    trimChroma: true,
    guardMarginPx: 2,
    ...(input.frameAlphaOptions ?? {}),
  });
  if (!framePrepared.ok) {
    return {
      ok: false,
      failedAsset: "frame",
      code: framePrepared.code,
      reason: framePrepared.reason,
      ...(framePrepared.inspection ? { inspection: framePrepared.inspection } : {}),
    };
  }

  // Exact SHA-256 of the FINAL kept PNG bytes on disk (never raw pre-cleanup provider bytes).
  const emblemSha256 = sha256Hex(emblemPrepared.pngBuffer);
  const frameSha256 = sha256Hex(framePrepared.pngBuffer);
  const dpr = Math.max(1, Math.min(4, Number.isFinite(input.dpr) ? Number(input.dpr) : 2));

  const emblemBuilt = buildUiSkinDescriptor(emblemPrepared.image, {
    role: "emblem",
    path: emblemPath,
    dpr,
    alphaMode: emblemPrepared.alphaMode,
    sha256: emblemSha256,
  });

  const frameBuilt = buildUiSkinDescriptor(framePrepared.image, {
    role: "frame",
    path: framePath,
    dpr,
    alphaMode: framePrepared.alphaMode,
    sha256: frameSha256,
    ...(input.insets ? { insets: input.insets } : {}),
    ...(input.edgeMode ? { edgeMode: input.edgeMode } : {}),
  });

  const frameAnalysis = frameBuilt.analysis!;
  const frameRenderMode: "nine-slice" | "ornament-only" =
    frameBuilt.descriptor.confidence === "validated" ? "nine-slice" : "ornament-only";
  const fallbackContract: UiSkinFallbackContract = {
    preserveOfflineBaseFrame: frameRenderMode === "ornament-only",
    ornamentPlacement: frameRenderMode === "ornament-only" ? "header-crest" : "none",
    minTouchHitboxPx: 44,
    preserveLiveTextContrast: true,
    preserveFocusRings: true,
    reasons: [...frameAnalysis.reasons],
  };

  const bundleId = input.bundleId?.trim() || `uiskin-${randomUUID()}`;
  const createdAt = input.createdAt ?? new Date().toISOString();
  const bundleSha256 = computeUiSkinBundleSha256({
    emblemPath,
    emblemSha256,
    framePath,
    frameSha256,
    frameConfidence: frameBuilt.descriptor.confidence,
    frameInsets: frameBuilt.descriptor.insets,
    frameContentPadding: frameBuilt.descriptor.contentPadding,
    frameEdgeMode: frameBuilt.descriptor.edgeMode,
    emblemSlotId,
    frameSlotId,
  });

  const descriptor: UiSkinBundleDescriptor = {
    schemaVersion: 1,
    kind: "pressmake.ui-skin.bundle",
    bundleId,
    createdAt,
    ...(input.themePrompt?.trim() ? { themePrompt: input.themePrompt.trim() } : {}),
    ...(input.provider?.trim() ? { provider: input.provider.trim() } : {}),
    ...(input.model?.trim() ? { model: input.model.trim() } : {}),
    descriptorPath,
    emblemSlotId,
    frameSlotId,
    emblem: emblemBuilt.descriptor,
    frame: frameBuilt.descriptor,
    frameRenderMode,
    fallbackContract,
    bundleSha256,
  };

  const { descriptorJsonBuffer, descriptorSha256 } = serializeUiSkinBundleDescriptor(descriptor);

  return {
    ok: true,
    bundleId,
    emblemPath,
    framePath,
    descriptorPath,
    emblemSlotId,
    frameSlotId,
    emblemPngBuffer: emblemPrepared.pngBuffer,
    framePngBuffer: framePrepared.pngBuffer,
    descriptorJsonBuffer,
    emblemSha256,
    frameSha256,
    descriptorSha256,
    emblemAlphaMode: emblemPrepared.alphaMode,
    frameAlphaMode: framePrepared.alphaMode,
    emblemBackgroundRemoved: emblemPrepared.backgroundRemoved,
    frameBackgroundRemoved: framePrepared.backgroundRemoved,
    emblemPreservedNativeAlpha: emblemPrepared.preservedNativeAlpha,
    framePreservedNativeAlpha: framePrepared.preservedNativeAlpha,
    descriptor,
    frameAnalysis,
  };
}

/**
 * Re-targets descriptor asset paths (e.g., hash-suffixed CreatorSession slot destinations)
 * while preserving exact final-PNG SHA-256 digests and updating `bundleSha256`.
 */
export function retargetUiSkinBundleDescriptor(
  descriptor: UiSkinBundleDescriptor,
  next: {
    readonly emblemPath?: string;
    readonly framePath?: string;
    readonly descriptorPath?: string;
  },
): {
  readonly descriptor: UiSkinBundleDescriptor;
  readonly descriptorJsonBuffer: Buffer;
  readonly descriptorSha256: string;
} {
  const emblemPath = next.emblemPath
    ? assertSafeUiAssetPath(next.emblemPath, ".png", "emblemPath")
    : descriptor.emblem.path;
  const framePath = next.framePath
    ? assertSafeUiAssetPath(next.framePath, ".png", "framePath")
    : descriptor.frame.path;
  const descriptorPath = next.descriptorPath
    ? assertSafeUiAssetPath(next.descriptorPath, ".json", "descriptorPath")
    : descriptor.descriptorPath;

  const updated: UiSkinBundleDescriptor = {
    ...descriptor,
    descriptorPath,
    emblem: { ...descriptor.emblem, path: emblemPath },
    frame: { ...descriptor.frame, path: framePath },
    bundleSha256: computeUiSkinBundleSha256({
      emblemPath,
      emblemSha256: descriptor.emblem.sha256,
      framePath,
      frameSha256: descriptor.frame.sha256,
      frameConfidence: descriptor.frame.confidence,
      frameInsets: descriptor.frame.insets,
      frameContentPadding: descriptor.frame.contentPadding,
      frameEdgeMode: descriptor.frame.edgeMode,
      emblemSlotId: descriptor.emblemSlotId,
      frameSlotId: descriptor.frameSlotId,
    }),
  };
  const { descriptorJsonBuffer, descriptorSha256 } = serializeUiSkinBundleDescriptor(updated);
  return { descriptor: updated, descriptorJsonBuffer, descriptorSha256 };
}

export interface WriteTwoAssetUiSkinOptions {
  readonly updateManifest?: boolean;
  readonly provenance?: AssetProvenance;
  readonly emblemLabel?: string;
  readonly frameLabel?: string;
  readonly signal?: AbortSignal;
}

export interface WriteTwoAssetUiSkinResult {
  readonly emblemPath: string;
  readonly framePath: string;
  readonly descriptorPath: string;
  readonly emblemSha256: string;
  readonly frameSha256: string;
  readonly descriptorSha256: string;
  readonly manifestUpdated: boolean;
}

/**
 * Atomically writes the final cleaned emblem PNG, final cleaned frame PNG, validated bundle
 * descriptor JSON, and optional `src/assets.manifest.json` dual-slot registration with rollback
 * on mid-batch error so partial skin states never land on disk.
 */
export async function writeTwoAssetUiSkinToWorkspace(
  ops: Pick<RestrictedWorkspaceOps, "readBytes" | "readText" | "writeBytes" | "writeText"> &
    Partial<Pick<RestrictedWorkspaceOps, "deleteFile">>,
  processed: Pick<
    ProcessedTwoAssetUiSkin,
    | "emblemPath"
    | "framePath"
    | "descriptorPath"
    | "emblemSlotId"
    | "frameSlotId"
    | "emblemPngBuffer"
    | "framePngBuffer"
    | "descriptorJsonBuffer"
    | "emblemSha256"
    | "frameSha256"
    | "descriptorSha256"
    | "descriptor"
  >,
  opts: WriteTwoAssetUiSkinOptions = {},
): Promise<WriteTwoAssetUiSkinResult> {
  // Defensive SHA-256 parity check before touching the workspace
  if (sha256Hex(processed.emblemPngBuffer) !== processed.emblemSha256.toLowerCase()) {
    throw new Error("UI skin emblem PNG bytes do not match descriptor SHA-256");
  }
  if (sha256Hex(processed.framePngBuffer) !== processed.frameSha256.toLowerCase()) {
    throw new Error("UI skin frame PNG bytes do not match descriptor SHA-256");
  }
  if (sha256Hex(processed.descriptorJsonBuffer) !== processed.descriptorSha256.toLowerCase()) {
    throw new Error("UI skin descriptor JSON bytes do not match descriptor SHA-256");
  }

  const backups: Array<{ path: string; prevBytes: Buffer | null; writtenSha: string }> = [];
  const capturePrev = async (relPath: string): Promise<Buffer | null> => {
    try {
      return await ops.readBytes(relPath, {
        maxFileBytes: 16 * 1024 * 1024,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw err;
    }
  };

  const writeTracked = async (relPath: string, bytes: Buffer): Promise<void> => {
    const prevBytes = await capturePrev(relPath);
    await ops.writeBytes(relPath, bytes, {
      maxFileBytes: 16 * 1024 * 1024,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    backups.push({ path: relPath, prevBytes, writtenSha: sha256Hex(bytes) });
  };

  let manifestUpdated = false;
  try {
    opts.signal?.throwIfAborted();
    await writeTracked(processed.emblemPath, processed.emblemPngBuffer);
    opts.signal?.throwIfAborted();
    await writeTracked(processed.framePath, processed.framePngBuffer);
    opts.signal?.throwIfAborted();
    await writeTracked(processed.descriptorPath, processed.descriptorJsonBuffer);

    if (opts.updateManifest !== false) {
      let rawManifest: string | null = null;
      try {
        rawManifest = await ops.readText("src/assets.manifest.json");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }
      if (rawManifest !== null) {
        const parsed = AssetsManifestSchema.safeParse(JSON.parse(rawManifest));
        if (parsed.success) {
          const provenance: AssetProvenance = opts.provenance ?? {
            source: "generated",
            license: "ai-generated",
            ...(processed.descriptor.provider ? { provider: processed.descriptor.provider } : {}),
            ...(processed.descriptor.model ? { model: processed.descriptor.model } : {}),
            ...(processed.descriptor.themePrompt ? { prompt: processed.descriptor.themePrompt } : {}),
          };

          const upsertSlot = (
            slots: AssetsManifest["slots"],
            entry: AssetsManifest["slots"][number],
          ): AssetsManifest["slots"] => {
            const idx = slots.findIndex((s) => s.slotId === entry.slotId);
            if (idx >= 0) {
              const copy = [...slots];
              copy[idx] = { ...slots[idx]!, ...entry };
              return copy;
            }
            return [...slots, entry];
          };

          let nextSlots = parsed.data.slots;
          nextSlots = upsertSlot(nextSlots, {
            slotId: processed.emblemSlotId,
            kind: "sprite",
            label: opts.emblemLabel ?? "UI 皮肤徽章 (Emblem)",
            adoptedPath: processed.emblemPath,
            adoptedHash: processed.emblemSha256,
            expectedWidth: processed.descriptor.emblem.width,
            expectedHeight: processed.descriptor.emblem.height,
            maxAspectDelta: 0.5,
            provenance,
          });
          nextSlots = upsertSlot(nextSlots, {
            slotId: processed.frameSlotId,
            kind: "sprite",
            label: opts.frameLabel ?? "UI 皮肤九宫格框 (Frame)",
            adoptedPath: processed.framePath,
            adoptedHash: processed.frameSha256,
            expectedWidth: processed.descriptor.frame.width,
            expectedHeight: processed.descriptor.frame.height,
            maxAspectDelta: 0.5,
            provenance,
          });

          const nextManifest = AssetsManifestSchema.parse({
            ...parsed.data,
            slots: nextSlots,
          });
          await writeTracked(
            "src/assets.manifest.json",
            Buffer.from(`${JSON.stringify(nextManifest, null, 2)}\n`, "utf8"),
          );
          manifestUpdated = true;
        }
      }
    }

    return {
      emblemPath: processed.emblemPath,
      framePath: processed.framePath,
      descriptorPath: processed.descriptorPath,
      emblemSha256: processed.emblemSha256,
      frameSha256: processed.frameSha256,
      descriptorSha256: processed.descriptorSha256,
      manifestUpdated,
    };
  } catch (err) {
    // Best-effort atomic rollback of anything written during this batch
    for (let i = backups.length - 1; i >= 0; i--) {
      const b = backups[i]!;
      try {
        if (b.prevBytes !== null) {
          await ops.writeBytes(b.path, b.prevBytes, { maxFileBytes: 16 * 1024 * 1024 });
        } else if (ops.deleteFile) {
          await ops.deleteFile(b.path, b.writtenSha);
        }
      } catch {
        // Continue restoring remaining files
      }
    }
    throw err;
  }
}
