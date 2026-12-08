import {
  buildUiSkinPrompts,
  prepareUiSkinImage,
  processUiSkinWithPreparedEmblem,
  writeTwoAssetUiSkinToWorkspace,
} from "@pressmake/core";
import {
  DesignConstraintsSchema,
  MediaOperationIdSchema,
  UiSkinGenerationInputSchema,
  enrichImagePrompt,
  resolveImageModelCapability,
  resolveUiSkinOutputs,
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

function deriveUiSkinOperationId(
  ctx: UnifiedHostToolContext,
  base: string,
  explicit?: unknown,
): string {
  if (explicit !== undefined) return MediaOperationIdSchema.parse(explicit);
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

  const input = UiSkinGenerationInputSchema.parse({ ...rawArgs, themePrompt: rawArgs.prompt });
  const { themePrompt: prompt, palette, motif, providerId, modelId, dpr = 2, insets, edgeMode } = input;
  const outputs = resolveUiSkinOutputs(input);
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
  const baseOperationId = deriveUiSkinOperationId(
    ctx,
    computeCanonicalFingerprint({ outputs, prompt, motif: motif ?? null, palette: palette ?? null,
      providerId: providerId ?? null, modelId: modelId ?? null, artDirection: artDirection ?? null }),
    rawArgs.operationId,
  );
  const mediaId = `uiskin-${computeCanonicalFingerprint(baseOperationId).slice(0, 32)}`;
  const emblemOpId = `${mediaId}-emblem`;
  const frameOpId = `${mediaId}-frame`;

  ctx.signal?.throwIfAborted();

  // Call 1 — Signature Emblem / Crest
  const emblemCollection: MediaJobCollectionOptions = {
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
  const emblemAlphaPreview = prepareUiSkinImage(rawEmblemBytes);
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
  const frameProvider = providerId ?? emblemRaw.provider;
  const frameModel = modelId ?? emblemRaw.model;
  const frameCapability = resolveImageModelCapability(frameProvider, frameModel);
  const frameEnriched = enrichImagePrompt(buildUiSkinPrompts({
    themePrompt: prompt,
    ...(palette ? { palette } : {}),
    ...(motif ? { motif } : {}),
    supportsNativeAlpha: frameCapability.supportsNativeAlpha,
  }).framePrompt, artDirection);

  // Call 2 — Reusable Front-On 9-Slice Frame referencing the cleaned emblem for palette/material coherence
  const frameCollection: MediaJobCollectionOptions = {
    transparentBackground: true,
    appliedArtDirection: frameEnriched.appliedArtDirection,
  };
  const frameRaw = normalizeImageOutcome(
    await generateImage({
      operationId: frameOpId,
      prompt: frameEnriched.prompt,
      ...(frameProvider ? { providerId: frameProvider } : {}),
      ...(frameModel ? { modelId: frameModel } : {}),
      aspectRatio: "4:3",
      transparentBackground: true,
      ...(frameCapability.supportsInlineReferences ? { referenceImages: [
        {
          dataBase64: emblemAlphaPreview.pngBuffer.toString("base64"),
          mediaType: "image/png",
          role: "style-reference",
        },
      ] } : {}),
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
  const processed = processUiSkinWithPreparedEmblem(emblemAlphaPreview, {
    rawFrameBytes,
    themePrompt: prompt,
    provider: redactMediaProviderText(frameRaw.provider || emblemRaw.provider),
    model: redactMediaProviderText(frameRaw.model || emblemRaw.model),
    ...outputs,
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
