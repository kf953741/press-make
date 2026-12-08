import {
  DEFAULT_UI_SKIN_DESCRIPTOR_PATH,
  DEFAULT_UI_SKIN_EMBLEM_PATH,
  DEFAULT_UI_SKIN_EMBLEM_SLOT_ID,
  DEFAULT_UI_SKIN_FRAME_PATH,
  DEFAULT_UI_SKIN_FRAME_SLOT_ID,
  buildUiSkinPrompts,
  prepareTransparentUiAsset,
  processTwoAssetUiSkin,
  writeTwoAssetUiSkinToWorkspace,
  type UiSkinEdgeMode,
  type UiSkinInsets,
} from "@pressmake/core";
import {
  DesignConstraintsSchema,
  enrichImagePrompt,
  resolveImageModelCapability,
  type ImageAssetGenerationOutcome,
  type MediaJobCollectionOptions,
} from "@pressmake/protocol";
import { computeCanonicalFingerprint } from "@pressmake/protocol/node";
import { downscalePngDataUrlForAi } from "./media-tools.js";
import { redactMediaProviderText } from "./media-network.js";
import type {
  UnifiedHostGenerateImageOutput,
  UnifiedHostToolContext,
  UnifiedHostToolResult,
} from "./host-tools.js";

function normalizeImageOutcome(
  raw: UnifiedHostGenerateImageOutput | ImageAssetGenerationOutcome,
): ImageAssetGenerationOutcome {
  if ("outcome" in raw) return raw;
  return { outcome: "completed", ...raw };
}

function parseDataUrl(
  raw: string,
): { dataUrl: string; mediaType: "image/png" | "image/jpeg" | "image/webp" } | null {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw.trim());
  if (!m) return null;
  const mediaType = m[1]!.toLowerCase() as "image/png" | "image/jpeg" | "image/webp";
  return { dataUrl: `data:${mediaType};base64,${m[2]!.replace(/\s+/g, "")}`, mediaType };
}

function parseOptionalInsets(raw: unknown): UiSkinInsets | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const top = Number(r.top);
  const right = Number(r.right);
  const bottom = Number(r.bottom);
  const left = Number(r.left);
  if (![top, right, bottom, left].every((v) => Number.isInteger(v) && v >= 1)) {
    throw new Error("insets must provide positive integer top, right, bottom, and left values");
  }
  return { top, right, bottom, left };
}

function deriveUiSkinOperationId(
  ctx: UnifiedHostToolContext,
  base: string,
  explicit?: unknown,
): string {
  if (typeof explicit === "string" && explicit.trim()) {
    const clean = explicit.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(clean)) {
      throw new Error("operationId contains invalid characters");
    }
    return clean;
  }
  const digest = computeCanonicalFingerprint({
    kind: "ui_skin",
    workspaceDir: ctx.workspaceDir,
    base,
  });
  return `uiskin-${digest.slice(0, 20)}`;
}

/**
 * Shared Agent tool executor for `pressmake_asset(action: "generate_ui_skin")`.
 *
 * Produces the 2-asset UI skin pair (Crest/Emblem + Front-on 9-Slice Frame) using the EXACT
 * same `@pressmake/core` processor (`buildUiSkinPrompts`, `prepareTransparentUiAsset`,
 * `processTwoAssetUiSkin`, `writeTwoAssetUiSkinToWorkspace`) as Studio Host, guaranteeing
 * exact final-PNG SHA-256 parity and safe `ornament-only` fallback classification.
 */
export async function executeGenerateUiSkinOperation(
  ctx: UnifiedHostToolContext,
  rawArgs: Record<string, unknown>,
  opts: { readonly waitBudgetMs?: number } = {},
): Promise<UnifiedHostToolResult> {
  const generateImage = ctx.callbacks?.generateImage;
  if (!generateImage) {
    throw new Error("Image generation is not configured for this session");
  }

  const prompt = String(rawArgs.prompt ?? "").trim();
  if (!prompt) {
    throw new Error("prompt is required");
  }

  const emblemPath =
    typeof rawArgs.emblemPath === "string" && rawArgs.emblemPath.trim()
      ? rawArgs.emblemPath.trim()
      : DEFAULT_UI_SKIN_EMBLEM_PATH;
  const framePath =
    typeof rawArgs.framePath === "string" && rawArgs.framePath.trim()
      ? rawArgs.framePath.trim()
      : DEFAULT_UI_SKIN_FRAME_PATH;
  const descriptorPath =
    typeof rawArgs.descriptorPath === "string" && rawArgs.descriptorPath.trim()
      ? rawArgs.descriptorPath.trim()
      : DEFAULT_UI_SKIN_DESCRIPTOR_PATH;
  const emblemSlotId =
    typeof rawArgs.emblemSlotId === "string" && rawArgs.emblemSlotId.trim()
      ? rawArgs.emblemSlotId.trim()
      : DEFAULT_UI_SKIN_EMBLEM_SLOT_ID;
  const frameSlotId =
    typeof rawArgs.frameSlotId === "string" && rawArgs.frameSlotId.trim()
      ? rawArgs.frameSlotId.trim()
      : DEFAULT_UI_SKIN_FRAME_SLOT_ID;

  const palette = typeof rawArgs.palette === "string" && rawArgs.palette.trim() ? rawArgs.palette.trim() : undefined;
  const motif = typeof rawArgs.motif === "string" && rawArgs.motif.trim() ? rawArgs.motif.trim() : undefined;
  const providerId =
    typeof rawArgs.providerId === "string" && rawArgs.providerId.trim() ? rawArgs.providerId.trim() : undefined;
  const modelId =
    typeof rawArgs.modelId === "string" && rawArgs.modelId.trim() ? rawArgs.modelId.trim() : undefined;
  const dpr = typeof rawArgs.dpr === "number" && Number.isFinite(rawArgs.dpr) ? rawArgs.dpr : 2;
  const insets = parseOptionalInsets(rawArgs.insets);
  const edgeMode =
    rawArgs.edgeMode === "stretch" || rawArgs.edgeMode === "repeat" || rawArgs.edgeMode === "round"
      ? (rawArgs.edgeMode as UiSkinEdgeMode)
      : undefined;
  const updateManifest = rawArgs.updateManifest !== false;
  const ignoreArtDirection = rawArgs.ignoreArtDirection === true;

  let artDirection = ignoreArtDirection ? null : ctx.baselineArtDirection;
  if (!ignoreArtDirection && artDirection === undefined) {
    const rawConstraints = await ctx.ops.readText("design-constraints.json").catch(() => undefined);
    if (rawConstraints) {
      artDirection = DesignConstraintsSchema.safeParse(JSON.parse(rawConstraints)).data?.artDirection ?? null;
    }
  }

  const capability =
    providerId || modelId
      ? resolveImageModelCapability(providerId ?? "custom", modelId ?? "unknown")
      : undefined;
  const prompts = buildUiSkinPrompts({
    themePrompt: prompt,
    ...(palette ? { palette } : {}),
    ...(motif ? { motif } : {}),
    ...(capability ? { supportsNativeAlpha: capability.supportsNativeAlpha } : {}),
  });

  const emblemEnriched = enrichImagePrompt(prompts.emblemPrompt, artDirection);
  const frameEnriched = enrichImagePrompt(prompts.framePrompt, artDirection);
  const baseOperationId = deriveUiSkinOperationId(
    ctx,
    `${emblemPath}:${framePath}:${descriptorPath}:${prompt}`,
    rawArgs.operationId,
  );
  const emblemOpId = `${baseOperationId}:emblem`;
  const frameOpId = `${baseOperationId}:frame`;

  ctx.signal?.throwIfAborted();

  // Call 1 — Signature Emblem / Crest
  const emblemCollection: MediaJobCollectionOptions = {
    outputPath: emblemPath,
    transparentBackground: true,
    appliedArtDirection: emblemEnriched.appliedArtDirection,
  };
  const emblemRaw = normalizeImageOutcome(
    await generateImage({
      operationId: emblemOpId,
      prompt: emblemEnriched.prompt,
      ...(providerId ? { providerId } : {}),
      ...(modelId ? { modelId } : {}),
      aspectRatio: "1:1",
      transparentBackground: true,
      collectionOptions: emblemCollection,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(opts.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
    }),
  );

  if (emblemRaw.outcome !== "completed") {
    const summary = {
      operationId: baseOperationId,
      assetOperationId: emblemOpId,
      stage: "emblem",
      outcome: emblemRaw.outcome,
      provider: redactMediaProviderText(emblemRaw.provider),
      model: redactMediaProviderText(emblemRaw.model),
      workspaceFilesWritten: false,
      ...("errorMessage" in emblemRaw && emblemRaw.errorMessage
        ? { errorMessage: redactMediaProviderText(emblemRaw.errorMessage) }
        : {}),
    };
    return {
      ok: emblemRaw.outcome === "pending",
      text: JSON.stringify(summary, null, 2),
      details: summary,
    };
  }

  const rawEmblemBytes = Buffer.from(emblemRaw.bytesBase64, "base64");
  if (!rawEmblemBytes.byteLength) {
    throw new Error("Emblem image generator returned empty bytes");
  }
  const emblemAlphaPreview = prepareTransparentUiAsset(rawEmblemBytes, {
    trimChroma: true,
    guardMarginPx: 2,
  });
  if (!emblemAlphaPreview.ok) {
    const rejection = {
      operationId: baseOperationId,
      outcome: "rejected",
      failedAsset: "emblem",
      code: emblemAlphaPreview.code,
      reason: emblemAlphaPreview.reason,
      workspaceFilesWritten: false,
    };
    return { ok: false, text: JSON.stringify(rejection, null, 2), details: rejection };
  }

  ctx.signal?.throwIfAborted();

  // Call 2 — Reusable Front-On 9-Slice Frame referencing the cleaned emblem for palette/material coherence
  const frameCollection: MediaJobCollectionOptions = {
    outputPath: framePath,
    transparentBackground: true,
    appliedArtDirection: frameEnriched.appliedArtDirection,
  };
  const frameRaw = normalizeImageOutcome(
    await generateImage({
      operationId: frameOpId,
      prompt: frameEnriched.prompt,
      ...(providerId ? { providerId } : {}),
      ...(modelId ? { modelId } : {}),
      aspectRatio: "4:3",
      transparentBackground: true,
      referenceImages: [
        {
          dataBase64: emblemAlphaPreview.pngBuffer.toString("base64"),
          mediaType: "image/png",
          role: "style-reference",
        },
      ],
      collectionOptions: frameCollection,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(opts.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
    }),
  );

  if (frameRaw.outcome !== "completed") {
    const summary = {
      operationId: baseOperationId,
      assetOperationId: frameOpId,
      stage: "frame",
      outcome: frameRaw.outcome,
      provider: redactMediaProviderText(frameRaw.provider),
      model: redactMediaProviderText(frameRaw.model),
      workspaceFilesWritten: false,
      ...("errorMessage" in frameRaw && frameRaw.errorMessage
        ? { errorMessage: redactMediaProviderText(frameRaw.errorMessage) }
        : {}),
    };
    return {
      ok: frameRaw.outcome === "pending",
      text: JSON.stringify(summary, null, 2),
      details: summary,
    };
  }

  const rawFrameBytes = Buffer.from(frameRaw.bytesBase64, "base64");
  if (!rawFrameBytes.byteLength) {
    throw new Error("Frame image generator returned empty bytes");
  }

  // Shared 2-asset skin processor: native-alpha preservation / chroma cleanup + buildUiSkinDescriptor
  const processed = processTwoAssetUiSkin({
    rawEmblemBytes,
    rawFrameBytes,
    themePrompt: prompt,
    provider: redactMediaProviderText(frameRaw.provider || emblemRaw.provider),
    model: redactMediaProviderText(frameRaw.model || emblemRaw.model),
    emblemPath,
    framePath,
    descriptorPath,
    emblemSlotId,
    frameSlotId,
    dpr,
    ...(insets ? { insets } : {}),
    ...(edgeMode ? { edgeMode } : {}),
  });

  if (!processed.ok) {
    const rejection = {
      operationId: baseOperationId,
      outcome: "rejected",
      failedAsset: processed.failedAsset,
      code: processed.code,
      reason: processed.reason,
      workspaceFilesWritten: false,
    };
    return { ok: false, text: JSON.stringify(rejection, null, 2), details: rejection };
  }

  // Atomically persist both final PNGs + validated descriptor JSON + optional assets.manifest.json slots
  const written = await writeTwoAssetUiSkinToWorkspace(ctx.ops, processed, {
    updateManifest,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });

  const images: Array<{ dataUrl: string; mediaType: "image/png" | "image/jpeg" | "image/webp" }> = [];
  for (const buf of [processed.emblemPngBuffer, processed.framePngBuffer]) {
    const compact = downscalePngDataUrlForAi(`data:image/png;base64,${buf.toString("base64")}`, 512);
    const parsed = parseDataUrl(compact);
    if (parsed) images.push(parsed);
  }

  const summary = {
    operationId: baseOperationId,
    outcome: "completed" as const,
    bundleId: processed.bundleId,
    emblemPath: written.emblemPath,
    framePath: written.framePath,
    descriptorPath: written.descriptorPath,
    emblemSlotId: processed.emblemSlotId,
    frameSlotId: processed.frameSlotId,
    emblemSha256: written.emblemSha256,
    frameSha256: written.frameSha256,
    descriptorSha256: written.descriptorSha256,
    emblemAlphaMode: processed.emblemAlphaMode,
    frameAlphaMode: processed.frameAlphaMode,
    emblemBackgroundRemoved: processed.emblemBackgroundRemoved,
    frameBackgroundRemoved: processed.frameBackgroundRemoved,
    frameRenderMode: processed.descriptor.frameRenderMode,
    fallbackContract: processed.descriptor.fallbackContract,
    manifestUpdated: written.manifestUpdated,
    provider: redactMediaProviderText(frameRaw.provider || emblemRaw.provider),
    model: redactMediaProviderText(frameRaw.model || emblemRaw.model),
    descriptor: processed.descriptor,
    frameAnalysis: {
      confidence: processed.frameAnalysis.confidence,
      reasons: processed.frameAnalysis.reasons,
      insets: processed.frameAnalysis.insets,
      contentPadding: processed.frameAnalysis.contentPadding,
      edgeMode: processed.frameAnalysis.edgeMode,
    },
  };

  return {
    ok: true,
    text: JSON.stringify(summary, null, 2),
    ...(images.length > 0 ? { images } : {}),
    details: summary,
  };
}
