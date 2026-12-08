import { randomUUID } from "node:crypto";
import {
  AssetsManifestSchema,
  UiSkinBundleBindingSchema,
  buildTransparentAssetPrompt,
  resolveUiSkinOutputs,
  type AssetProvenance,
  type AssetsManifest,
  type UiSkinBundleDescriptor,
  type UiSkinFallbackContract,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { RestrictedWorkspaceOps } from "./sandbox.js";
import {
  buildUiSkinDescriptor,
  prepareTransparentUiAsset,
  type NineSliceAnalysisResult,
  type PrepareTransparentUiAssetOptions,
  type PrepareTransparentUiAssetResult,
  type UiAssetRejectionCode,
  type UiAlphaInspection,
  type UiSkinAlphaMode,
  type UiSkinDescriptor,
  type UiSkinEdgeMode,
  type UiSkinInsets,
} from "./ui-skin-processor.js";

export {
  DEFAULT_UI_SKIN_EMBLEM_SLOT_ID,
  DEFAULT_UI_SKIN_FRAME_SLOT_ID,
  DEFAULT_UI_SKIN_EMBLEM_PATH,
  DEFAULT_UI_SKIN_FRAME_PATH,
  DEFAULT_UI_SKIN_DESCRIPTOR_PATH,
  type UiSkinBundleDescriptor,
  type UiSkinFallbackContract,
} from "@pressmake/protocol";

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

export function readUiSkinBundleBinding(bytes: Buffer) {
  return UiSkinBundleBindingSchema.parse(JSON.parse(bytes.toString("utf8")));
}

export function prepareUiSkinImage(raw: Buffer, options?: PrepareTransparentUiAssetOptions): PrepareTransparentUiAssetResult {
  return prepareTransparentUiAsset(raw, { trimChroma: true, guardMarginPx: 2, ...options });
}

function computeUiSkinBundleSha256(parts: {
  readonly emblemPath: string;
  readonly emblemSha256: string;
  readonly framePath: string;
  readonly frameSha256: string;
  readonly frameConfidence: UiSkinDescriptor["confidence"];
  readonly frameDpr: number;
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
    parts.frameDpr,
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
  return processUiSkinWithPreparedEmblem(prepareUiSkinImage(input.rawEmblemBytes, input.emblemAlphaOptions), input);
}

export function processUiSkinWithPreparedEmblem(
  emblemPrepared: PrepareTransparentUiAssetResult,
  input: Omit<ProcessTwoAssetUiSkinInput, "rawEmblemBytes" | "emblemAlphaOptions">,
): ProcessTwoAssetUiSkinResult {
  const { emblemPath, framePath, descriptorPath, emblemSlotId, frameSlotId } = resolveUiSkinOutputs(input);
  if (!emblemPrepared.ok) {
    return {
      ok: false,
      failedAsset: "emblem",
      code: emblemPrepared.code,
      reason: emblemPrepared.reason,
      ...(emblemPrepared.inspection ? { inspection: emblemPrepared.inspection } : {}),
    };
  }

  const framePrepared = prepareUiSkinImage(input.rawFrameBytes, input.frameAlphaOptions);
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
    frameDpr: frameBuilt.descriptor.dpr,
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
  const { emblemPath, framePath, descriptorPath } = resolveUiSkinOutputs({
    emblemPath: next.emblemPath ?? descriptor.emblem.path,
    framePath: next.framePath ?? descriptor.frame.path,
    descriptorPath: next.descriptorPath ?? descriptor.descriptorPath,
    emblemSlotId: descriptor.emblemSlotId,
    frameSlotId: descriptor.frameSlotId,
  });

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
      frameDpr: descriptor.frame.dpr,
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

type UiSkinOutputFiles = Pick<ProcessedTwoAssetUiSkin,
  "emblemPath" | "framePath" | "descriptorPath" | "emblemSlotId" | "frameSlotId" |
  "emblemPngBuffer" | "framePngBuffer" | "descriptorJsonBuffer" |
  "emblemSha256" | "frameSha256" | "descriptorSha256" | "descriptor"
>;
type UiSkinFileOps = Pick<RestrictedWorkspaceOps, "readBytes" | "writeBytes" | "deleteFile">;
const ASSET_MANIFEST_PATH = "src/assets.manifest.json";

/**
 * Atomically writes the final cleaned emblem PNG, final cleaned frame PNG, validated bundle
 * descriptor JSON, and optional `src/assets.manifest.json` dual-slot registration with rollback
 * on mid-batch error so partial skin states never land on disk.
 */
export async function writeTwoAssetUiSkinToWorkspace(
  ops: UiSkinFileOps & Pick<RestrictedWorkspaceOps, "withWriteLocks">,
  processed: UiSkinOutputFiles,
  opts: WriteTwoAssetUiSkinOptions = {},
): Promise<WriteTwoAssetUiSkinResult> {
  const outputs = resolveUiSkinOutputs(processed);
  const { descriptor } = processed;
  if (outputs.emblemPath !== descriptor.emblem.path || outputs.framePath !== descriptor.frame.path ||
      outputs.descriptorPath !== descriptor.descriptorPath || outputs.emblemSlotId !== descriptor.emblemSlotId ||
      outputs.frameSlotId !== descriptor.frameSlotId) {
    throw new Error("UI skin descriptor paths and slot IDs do not match the requested outputs");
  }
  if (sha256Hex(processed.emblemPngBuffer) !== processed.emblemSha256 || descriptor.emblem.sha256 !== processed.emblemSha256 ||
      sha256Hex(processed.framePngBuffer) !== processed.frameSha256 || descriptor.frame.sha256 !== processed.frameSha256 ||
      sha256Hex(processed.descriptorJsonBuffer) !== processed.descriptorSha256 ||
      !serializeUiSkinBundleDescriptor(descriptor).descriptorJsonBuffer.equals(processed.descriptorJsonBuffer)) {
    throw new Error("UI skin files do not match the recorded SHA-256 digests and descriptor");
  }
  const paths = [outputs.emblemPath, outputs.framePath, outputs.descriptorPath, ASSET_MANIFEST_PATH];
  return ops.withWriteLocks
    ? ops.withWriteLocks(paths, (locked) => writePreparedSkin(locked, outputs, processed, opts))
    : writePreparedSkin(ops, outputs, processed, opts);
}

async function writePreparedSkin(
  ops: UiSkinFileOps,
  outputs: ReturnType<typeof resolveUiSkinOutputs>,
  processed: UiSkinOutputFiles,
  opts: WriteTwoAssetUiSkinOptions,
): Promise<WriteTwoAssetUiSkinResult> {
  const { descriptor } = processed;
  const maxFileBytes = 16 * 1024 * 1024;
  const readOptions = { maxFileBytes, ...(opts.signal ? { signal: opts.signal } : {}) };
  const readPrevious = async (relPath: string): Promise<Buffer | null> => {
    try {
      return await ops.readBytes(relPath, readOptions);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const previousManifest = await readPrevious(ASSET_MANIFEST_PATH);
  const manifest = AssetsManifestSchema.parse(previousManifest
    ? JSON.parse(previousManifest.toString("utf8"))
    : { schemaVersion: 1, slots: [] });
  const previousDescriptor = await readPrevious(outputs.descriptorPath);
  const previousSkin = previousDescriptor ? readUiSkinBundleBinding(previousDescriptor) : null;
  if (previousSkin && (previousSkin.descriptorPath !== outputs.descriptorPath ||
      previousSkin.emblemSlotId !== outputs.emblemSlotId || previousSkin.frameSlotId !== outputs.frameSlotId)) {
    throw new Error("UI skin descriptor destination already belongs to another skin");
  }
  const provenance: AssetProvenance = opts.provenance ?? {
    source: "generated",
    license: "ai-generated",
    ...(descriptor.provider ? { provider: descriptor.provider } : {}),
    ...(descriptor.model ? { model: descriptor.model } : {}),
    ...(descriptor.themePrompt ? { prompt: descriptor.themePrompt } : {}),
  };
  const assets = [
    { role: "emblem", slotId: outputs.emblemSlotId, bytes: processed.emblemPngBuffer, label: opts.emblemLabel ?? "UI 皮肤徽章 (Emblem)" },
    { role: "frame", slotId: outputs.frameSlotId, bytes: processed.framePngBuffer, label: opts.frameLabel ?? "UI 皮肤九宫格框 (Frame)" },
  ] as const;
  const files: Array<{ path: string; bytes: Buffer; previous: Buffer | null }> = [];
  const slots: AssetsManifest["slots"] = [...manifest.slots];
  for (const asset of assets) {
    const image = descriptor[asset.role];
    const slotIndex = slots.findIndex((entry) => entry.slotId === asset.slotId);
    const slot = slots[slotIndex];
    const previous = await readPrevious(image.path);
    if (slots.some((entry) => entry.slotId !== asset.slotId &&
        entry.adoptedPath.replace(/^\.\//, "").toLowerCase() === image.path.toLowerCase())) {
      throw new Error(`UI skin ${asset.role} path is used by another asset slot`);
    }
    if (previous) {
      const hash = sha256Hex(previous);
      const oldImage = previousSkin?.[asset.role];
      const ownedBySkin = oldImage?.path === image.path && oldImage.sha256 === hash;
      const ownedBySlot = slot?.adoptedPath.replace(/^\.\//, "") === image.path && slot.adoptedHash.toLowerCase() === hash;
      if (!ownedBySkin && !ownedBySlot) throw new Error(`UI skin ${asset.role} destination is already occupied`);
      if (opts.updateManifest === false && ownedBySlot && hash !== image.sha256) {
        throw new Error(`Replacing manifest-owned slot "${asset.slotId}" requires updating the manifest`);
      }
    }
    files.push({ path: image.path, bytes: asset.bytes, previous });
    if (opts.updateManifest === false) continue;
    const binding = { adoptedPath: image.path, adoptedHash: image.sha256, provenance };
    if (slot) {
      if (slot.kind !== "sprite") {
        throw new Error(`UI skin destination slot "${asset.slotId}" is not a sprite`);
      }
      slots[slotIndex] = { ...slot, ...binding };
    } else {
      slots.push({
        ...binding,
        slotId: asset.slotId,
        kind: "sprite",
        label: asset.label,
        expectedWidth: image.width,
        expectedHeight: image.height,
        maxAspectDelta: 0.5,
      });
    }
  }
  files.push({ path: outputs.descriptorPath, bytes: processed.descriptorJsonBuffer, previous: previousDescriptor });
  const manifestUpdated = opts.updateManifest !== false;
  if (manifestUpdated) {
    const updated = AssetsManifestSchema.parse({ ...manifest, slots });
    files.push({
      path: ASSET_MANIFEST_PATH,
      bytes: Buffer.from(`${JSON.stringify(updated, null, 2)}\n`),
      previous: previousManifest,
    });
  }

  const written: typeof files = [];
  try {
    for (const file of files) {
      opts.signal?.throwIfAborted();
      if (file.previous?.equals(file.bytes)) continue;
      await ops.writeBytes(file.path, file.bytes, {
        ...readOptions,
        expectedBaseHash: file.previous ? sha256Hex(file.previous) : null,
      });
      written.push(file);
    }
    opts.signal?.throwIfAborted();
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const file of written.reverse()) {
      const hash = sha256Hex(file.bytes);
      try {
        if (file.previous) await ops.writeBytes(file.path, file.previous, { maxFileBytes, expectedBaseHash: hash });
        else await ops.deleteFile(file.path, hash);
      } catch (failure) {
        rollbackErrors.push(failure);
      }
    }
    if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], "UI skin write and rollback did not complete");
    throw error;
  }
  return {
    emblemPath: outputs.emblemPath,
    framePath: outputs.framePath,
    descriptorPath: outputs.descriptorPath,
    emblemSha256: processed.emblemSha256,
    frameSha256: processed.frameSha256,
    descriptorSha256: processed.descriptorSha256,
    manifestUpdated,
  };
}
