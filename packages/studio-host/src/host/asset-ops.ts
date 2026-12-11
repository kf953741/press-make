import path from "node:path";
import os from "node:os";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  ModelSlotFitError,
  MAX_SLOT_MODEL_TRIANGLES,
  assertModelSlotFit,
  evaluateModelSlotFit,
  type ModelSlotFitOptions,
} from "../model-slot-fit.js";
import {
  AUDIO_ASSET_EXTENSIONS,
  AssetsManifestSchema,
  INFLATE_3D_LIMITS,
  MAX_MEDIA_FILE_BYTES,
  MAX_MODEL3D_FILE_BYTES,
  TtsGenerationResultSchema,
  VFX_RECIPE_LIMITS,
  assertInflate3DModelsOutputPath,
  assertSafeRelativePosixPath,
  assertTrackedSourcePath,
  buildSlotImagePrompt,
  inferSlotAspectRatio,
  sanitizeVfxRecipe,
  type AssetCandidate,
  type AssetsManifest,
  type AudioPresetId,
  type BuiltArtifact,
  type CodingSession,
  type DispatchEditCommandResponse,
  type Inflate3DPresetId,
  type InflateImageTo3DConfig,
  type MediaReferenceImage,
  type PixelArtCheckReport,
  type Prop3DPresetId,
  type TtsGenerationRequest,
  type TtsGenerationResult,
  type VfxPaletteId,
} from "@pressmake/protocol";
import {
  CANONICAL_COMBAT_CLIP_MAP,
  CommandPayloadMismatchError,
  LedgerConflictError,
  MAX_IMAGE_BYTES,
  checkPixelArtInWorkspace,
  classifyLibraryAssetKind,
  convertBlendToGlb,
  createRestrictedWorkspaceOps,
  fetchAmbientCgAsset,
  findModel3dSlotsAtPath,
  generateCandidateAsset,
  generateProceduralGlbBuffer,
  importLocalCandidateAsset,
  inflateImageToGlb,
  inspectGlbBufferAsync,
  inspectGlbInWorkspace,
  inspectGlbRigMetadata,
  probeImageBytes,
  processActorGlbInWorkspace,
  proceduralGlbProvenance,
  processImageInWorkspace,
  readDesignConstraintsFromSourceRev,
  readGlbDocument,
  readRegularFileBounded,
  resolveActorPipelineBudget,
  searchAmbientCgAssets,
  synthesizeProceduralWavBuffer,
  useAssetFromLibrary,
  upsertCreditsMarkdown,
  validateActorContractFile,
  writeInflated3DPropToWorkspace,
  type ActorContractFile,
  type AmbientCgSearchResult,
  type AssetGenerationInput,
  type ConvertBlendToGlbResult,
  type FetchAmbientCgAssetResult,
  type InflateImageTo3DResult,
  type TurnExecutionResult,
  type UseAssetFromLibraryResult,
} from "@pressmake/core";
import { listTrackedSourceFiles, probeAudioAsset, sha256Hex } from "@pressmake/protocol/node";
import { makeInitialEmptySessionSnapshot } from "../project-lifecycle.js";
import {
  AdoptInlineGeneratedImageRequestSchema,
  AdoptVerifiedAssetToSessionRequestSchema,
  CheckWorkspacePixelArtRequestSchema,
  ConvertBlendToGlbRequestSchema,
  FetchAmbientCgPbrRequestSchema,
  GenerateAndAdoptAssetRequestSchema,
  GenerateProcedural3DPropRequestSchema,
  GenerateTtsAssetRequestSchema,
  ImportLocalAssetRequestSchema,
  InflateImageTo3DRequestSchema,
  MAX_MANUAL_EDIT_BYTES,
  ProcessWorkspaceImageRequestSchema,
  ReadWorkspaceMediaAssetRequestSchema,
  SearchAmbientCgPbrRequestSchema,
  SynthesizeProceduralAudioRequestSchema,
  UseAssetFromLibraryRequestSchema,
  type AdoptInlineGeneratedImageRequest,
  type AdoptVerifiedAssetToSessionRequest,
  type CheckWorkspacePixelArtRequest,
  type ConvertBlendToGlbRequest,
  type FetchAmbientCgPbrRequest,
  type GenerateAndAdoptAssetRequest,
  type GenerateProcedural3DPropRequest,
  type GenerateTtsAssetRequest,
  type ImportLocalAssetRequest,
  type InflateImageTo3DRequest,
  type ProcessWorkspaceImageRequest,
  type ReadWorkspaceMediaAssetRequest,
  type SearchAmbientCgPbrRequest,
  type SynthesizeProceduralAudioRequest,
  type UseAssetFromLibraryRequest,
} from "../rpc.js";
import {
  adoptAndPromoteViaCreatorSessionOp,
  decodeRasterSlotReference,
  prepareVerifiedRasterSlotTarget,
  resolveEligibleSessionAssetSlot,
  stageBaselineSlotBytesForUndo,
  type SessionAssetAdoptionOutcome,
} from "../session/session-asset-adoption-router.js";
import {
  AUDIO_EXTS,
  CODE_EXTS,
  IMAGE_EXTS,
  IMAGE_PREVIEW_TTL_MS,
  MAX_AUDIO_PREVIEW_BYTES,
  MAX_GLB_PREVIEW_BYTES,
  MAX_IMAGE_PREVIEW_BYTES,
  MAX_IMAGE_PREVIEW_CANDIDATES,
  MAX_LOCAL_IMPORT_BYTES,
  MAX_TTS_AUDIO_BYTES,
  MAX_TTS_PREVIEW_BASE64_CHARS,
  MAX_TTS_PREVIEW_CANDIDATES,
  MODEL3D_EXTS,
  TTS_PREVIEW_TTL_MS,
  type OpenProjectSession,
  type StudioAssetWriteResult,
  type StudioHostOpsContext,
  type StudioImageProcessResult,
  type StudioInflateImageTo3DResult,
  type StudioProcedural3DPropResult,
  type StudioProceduralAudioResult,
  type StudioTtsAssetResult,
  type WorkspaceFileKind,
  type WorkspaceMediaAssetPreview,
  type WorkspaceMediaAssetVfxSummary,
} from "./types.js";

const NAMED_VFX_PALETTE_SWATCHES: Readonly<Record<VfxPaletteId, readonly string[]>> = {
  blood: ["#4a0410", "#d91c36", "#ff99a8"],
  ember: ["#4d1204", "#ff621f", "#ffe39c"],
  gold: ["#4d3200", "#f5b81d", "#fff5b8"],
  toxic: ["#1c3d05", "#76e026", "#d9ff99"],
  jade: ["#063b29", "#1cd995", "#a8ffe0"],
  frost: ["#0c3147", "#38bdf8", "#d6f5ff"],
  azure: ["#0b2259", "#2575ff", "#a8d4ff"],
  arcane: ["#2b0d59", "#9b4dff", "#e8c7ff"],
  rose: ["#4d0b30", "#f43f8e", "#ffc2df"],
  ash: ["#2b303a", "#8d96a8", "#e2e6ef"],
};

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

function pushUniqueHexColors(target: string[], seen: Set<string>, candidates: readonly unknown[]): void {
  for (const item of candidates) {
    if (target.length >= 6) return;
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!HEX_COLOR_RE.test(trimmed) || trimmed.length > 16) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(trimmed);
  }
}

export function summarizeVfxRecipeJson(
  relPath: string,
  rawText: string,
): WorkspaceMediaAssetVfxSummary | null {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const fallbackId = path.posix.basename(relPath).replace(/\.vfx\.json$/i, "") || "vfx";
  const parsed = sanitizeVfxRecipe(raw);
  if (!parsed.ok) return null;
  const palette: string[] = [];
  const seen = new Set<string>();
  const { recipe, budget } = parsed;
  if (Array.isArray(recipe.palette)) {
    pushUniqueHexColors(palette, seen, recipe.palette);
  } else if (typeof recipe.palette === "string" && Object.hasOwn(NAMED_VFX_PALETTE_SWATCHES, recipe.palette)) {
    pushUniqueHexColors(palette, seen, NAMED_VFX_PALETTE_SWATCHES[recipe.palette as VfxPaletteId]);
  }
  if (recipe.swatch) {
    pushUniqueHexColors(palette, seen, recipe.swatch);
  }
  for (const layer of recipe.layers) {
    if (palette.length >= 6) break;
    if ("grad" in layer && Array.isArray(layer.grad)) {
      pushUniqueHexColors(
        palette,
        seen,
        layer.grad.map((stop) => stop.c),
      );
    }
  }
  const recipeId = (recipe.id || fallbackId).slice(0, 64);
  const name = typeof recipe.name === "string" && recipe.name.trim()
    ? recipe.name.trim().slice(0, 80)
    : undefined;
  return {
    recipeId,
    ...(name ? { name } : {}),
    surfaceMode: recipe.surfaceMode ?? budget.effectiveSurfaceMode,
    layerCount: recipe.layers.length,
    palette,
  };
}

export function classifyWorkspaceFileKind(relPath: string): WorkspaceFileKind {
  const ext = path.posix.extname(relPath).toLowerCase();
  if (ext === ".json") return "json";
  if (CODE_EXTS.has(ext)) return "code";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (MODEL3D_EXTS.has(ext)) return "model3d";
  return "other";
}

export function parseWavDurationSec(bytes: Buffer): number | undefined {
  if (bytes.length < 44 || bytes.toString("latin1", 0, 4) !== "RIFF" ||
      bytes.toString("latin1", 8, 12) !== "WAVE") return undefined;
  const end = Math.min(bytes.length, bytes.readUInt32LE(4) + 8);
  let byteRate = 0;
  let dataSize = 0;
  let offset = 12;
  while (offset + 8 <= end) {
    const type = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const nextOffset = bodyStart + size + (size % 2);
    if (nextOffset > end) return undefined;
    if (type === "fmt " && size >= 16) {
      byteRate = bytes.readUInt32LE(bodyStart + 8);
    } else if (type === "data" && size > 0) {
      dataSize = size;
    }
    offset = nextOffset;
  }
  if (byteRate > 0 && dataSize > 0) {
    return Math.round((dataSize / byteRate) * 1000) / 1000;
  }
  return undefined;
}

export function hasWavChunks(bytes: Buffer): boolean {
  if (bytes.length < 12 || bytes.toString("latin1", 0, 4) !== "RIFF" ||
      bytes.toString("latin1", 8, 12) !== "WAVE") return false;
  const end = bytes.readUInt32LE(4) + 8;
  if (end > bytes.length) return false;
  let hasFormat = false;
  let hasData = false;
  let offset = 12;
  while (offset + 8 <= end) {
    const type = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8 + size + (size % 2);
    if (offset > end) return false;
    if (type === "fmt " && size >= 16) hasFormat = true;
    if (type === "data" && size > 0) hasData = true;
  }
  return offset === end && hasFormat && hasData;
}

export function hasOggPage(bytes: Buffer): boolean {
  if (bytes.length < 27 || bytes.toString("latin1", 0, 4) !== "OggS" || bytes[4] !== 0) return false;
  const pageHeaderBytes = 27 + bytes[26]!;
  if (pageHeaderBytes > bytes.length) return false;
  let pageBytes = pageHeaderBytes;
  for (let i = 27; i < pageHeaderBytes; i++) pageBytes += bytes[i]!;
  return pageBytes <= bytes.length;
}

export function hasMp3Header(bytes: Buffer): boolean {
  if (bytes.toString("latin1", 0, 3) !== "ID3") {
    return bytes.length >= 4 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0;
  }
  if (bytes.length < 10 || ![2, 3, 4].includes(bytes[3]!) || bytes[4] === 0xff) return false;
  let tagBytes = 0;
  for (let i = 6; i < 10; i++) {
    const octet = bytes[i]!;
    if (octet >= 0x80) return false;
    tagBytes = tagBytes * 128 + octet;
  }
  const footerBytes = bytes[3] === 4 && (bytes[5]! & 0x10) !== 0 ? 10 : 0;
  return bytes.length > 10 + tagBytes + footerBytes;
}

export function resolveSafeTtsOutputPath(
  requestedPath: string | undefined,
  slotId: string | undefined,
  text: string,
  voice: string,
  mediaType: "audio/wav" | "audio/mpeg" = "audio/wav",
): string {
  const expectedExt = mediaType === "audio/mpeg" ? ".mp3" : ".wav";
  if (requestedPath && requestedPath.trim()) {
    const cleaned = requestedPath.trim();
    assertSafeRelativePosixPath(cleaned);
    const lower = cleaned.toLowerCase();
    if (!lower.endsWith(".wav") && !lower.endsWith(".mp3")) {
      throw new Error(`TTS outputPath must end with .wav or .mp3 (got "${cleaned}")`);
    }
    if (lower.startsWith(".pressmake/") || lower === ".pressmake" || lower.startsWith("node_modules/")) {
      throw new Error(`TTS outputPath targets a protected directory: "${cleaned}"`);
    }
    if (!lower.endsWith(expectedExt)) {
      const normalized = cleaned.replace(/\.(?:wav|mp3)$/i, expectedExt);
      assertSafeRelativePosixPath(normalized);
      return normalized;
    }
    return cleaned;
  }
  const rawBase = (slotId?.trim() || text.trim() || voice.trim())
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  const slug = rawBase || `${voice.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "voice"}-${Date.now().toString(36)}`;
  const candidate = `assets/audio/tts-${slug}${expectedExt}`;
  assertSafeRelativePosixPath(candidate);
  return candidate;
}

export function resolveSafeProceduralAudioOutputPath(
  requestedPath: string | undefined,
  preset: AudioPresetId,
): string {
  if (requestedPath && requestedPath.trim()) {
    const cleaned = requestedPath.trim();
    const withExt = cleaned.toLowerCase().endsWith(".wav") ? cleaned : `${cleaned}.wav`;
    return assertTrackedSourcePath(withExt);
  }
  return assertTrackedSourcePath(`assets/audio/sfx-${preset}.wav`);
}

export function resolveSafeProcedural3DPropOutputPath(
  requestedPath: string | undefined,
  preset: Prop3DPresetId,
): string {
  if (requestedPath && requestedPath.trim()) {
    const cleaned = requestedPath.trim();
    const ext = path.posix.extname(cleaned).toLowerCase();
    if (ext && ext !== ".glb") {
      throw new Error(`3D prop outputPath must end with .glb (got "${cleaned}")`);
    }
    const withExt = ext === ".glb" ? cleaned : `${cleaned}.glb`;
    return assertTrackedSourcePath(withExt);
  }
  return assertTrackedSourcePath(`assets/models/prop-${preset}.glb`);
}

export function resolveSafeInflate3DOutputPath(
  requestedPath: string | undefined,
  inputPath: string,
  preset: Inflate3DPresetId = INFLATE_3D_LIMITS.defaultPreset,
): string {
  if (requestedPath && requestedPath.trim()) {
    const cleaned = requestedPath.trim();
    const ext = path.posix.extname(cleaned).toLowerCase();
    if (ext && ext !== ".glb") {
      throw new Error(`Inflated 3D outputPath must end with .glb (got "${cleaned}")`);
    }
    const withExt = ext === ".glb" ? cleaned : `${cleaned}.glb`;
    return assertTrackedSourcePath(assertInflate3DModelsOutputPath(withExt));
  }
  const stem = path.posix
    .basename(inputPath.trim().replace(/\\/g, "/"), path.posix.extname(inputPath.trim()))
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return assertTrackedSourcePath(assertInflate3DModelsOutputPath(`assets/models/${stem || `inflated-${preset}`}.glb`));
}

export async function runVerifiedAssetWriteOp<T>(
  host: StudioHostOpsContext,
  req: Pick<ConvertBlendToGlbRequest, "projectId" | "projectSessionId" | "expectedRevision" | "expectedCasVersion" | "turnToken">,
  summary: string,
  stage: (workspaceDir: string, signal: AbortSignal) => Promise<T>,
  verifyArtifact?: (result: T, artifact: BuiltArtifact) => void,
): Promise<StudioAssetWriteResult<T>> {
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) throw new Error(`Project needs repair before editing assets: ${ctx.repairReason ?? "unknown"}`);
  if (host.getActiveTurnCtx() || [...host.pendingWrites].some((write) => write.writesProject)) {
    throw new Error("Another project write is already in progress");
  }
  return host.trackProjectWrite(ctx, req.turnToken, async (abortController) => {
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const latest = ctx.ledger.getProject(ctx.project.projectId);
    if (!latest || !sync) throw new Error("Project missing from ledger");
    if ((sync.previewRev ?? 0) !== req.expectedRevision || sync.casVersion !== req.expectedCasVersion) {
      throw new LedgerConflictError(
        `Stale revision/CAS before asset edit (expected rev=${req.expectedRevision}/cas=${req.expectedCasVersion}, current rev=${sync.previewRev ?? 0}/cas=${sync.casVersion})`,
      );
    }
    const snapshot = (sync.previewRev === null ? null : ctx.ledger.getSessionSnapshot(req.projectId, sync.previewRev))
      ?? makeInitialEmptySessionSnapshot();
    let assetResult: T | undefined;
    const sessionOverride: CodingSession = {
      adapterKind: snapshot.adapterKind,
      async run(runReq) {
        const signal = abortController.signal;
        signal.throwIfAborted();
        assetResult = await stage(runReq.workspaceDir, signal);
        return {
          attemptId: runReq.attemptId, disposition: "settled", settled: true, cancelled: false,
          finalText: summary, inputTokens: 0, outputTokens: 0, costUsd: 0,
          provider: snapshot.provider, modelId: snapshot.modelId, snapshot,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() { return snapshot; },
      async restore() {},
    };
    const command = {
      commandId: `studio-asset-${randomUUID()}`,
      projectId: req.projectId,
      expectedCasVersion: req.expectedCasVersion,
      workerEpoch: latest.pointers.workerEpoch,
      prompt: summary,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    };
    const kind = req.expectedRevision === 0 ? "create" : "edit";
    const result = await host.runOrchestratedTurn({
      ctx, kind, turnToken: req.turnToken, abortController, sessionOverride, maxAiRepairRounds: 0,
      ...(verifyArtifact ? { verifyCandidateArtifact: (artifact: BuiltArtifact) => {
        if (assetResult === undefined) throw new Error("Missing staged asset evidence");
        verifyArtifact(assetResult, artifact);
      } } : {}),
      command: kind === "create" ? { ...command, kind, expectedRevision: 0 }
        : { ...command, kind, expectedRevision: req.expectedRevision },
    });
    return { ...result, ...(result.committed && assetResult !== undefined ? { assetResult } : {}) };
  });
}

function modelClipNames(bytes: Buffer): string[] {
  const { doc } = readGlbDocument(bytes);
  return Array.isArray(doc.animations)
    ? doc.animations.flatMap(clip => typeof clip?.name === "string" && clip.name.trim() ? [clip.name] : [])
    : [];
}

function standardHumanoidClipName(name: string): string {
  const key = name.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (key === "attack") return "light_attack";
  if (key === "die" || key === "death") return "ko";
  return Object.hasOwn(CANONICAL_COMBAT_CLIP_MAP, key) ? CANONICAL_COMBAT_CLIP_MAP[key]! : key;
}

export async function adaptLocalModelForSlotIfNeeded(params: {
  slot: { slotId: string; label?: string; adoptedPath: string };
  beforeBytes: Buffer;
  afterBytes: Buffer;
  maxFileBytes: number;
  signal?: AbortSignal | undefined;
  previousContract?: ActorContractFile | null | undefined;
}): Promise<{ bytes: Buffer; contract: ActorContractFile | null }> {
  const { slot, beforeBytes, afterBytes, maxFileBytes, signal, previousContract } = params;
  const beforeInspection = await inspectGlbBufferAsync(beforeBytes, signal ? { signal } : {});
  const inspectionOpts = {
    maxFileBytes,
    ...(signal ? { signal } : {}),
    strictGeometry: { maxTriangles: MAX_SLOT_MODEL_TRIANGLES, maxVertices: MAX_SLOT_MODEL_TRIANGLES * 3 },
  };
  let afterInspection;
  try {
    afterInspection = await inspectGlbBufferAsync(afterBytes, inspectionOpts);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && /budget/.test(error.message)) {
      throw new Error("新模型面数或顶点数过多，请简化后再使用");
    }
    throw new Error("无法读取新模型的网格、骨骼或尺寸，请重新导出为自包含的 GLB 文件");
  }
  // Stage 1: validate raw geometry & slot proportions BEFORE auto-rigging.
  const fitOpts: ModelSlotFitOptions = {
    slotId: slot.slotId,
    ...(slot.label ? { slotLabel: slot.label } : {}),
    adoptedPath: slot.adoptedPath,
  };
  const fit = evaluateModelSlotFit(beforeInspection, afterInspection, fitOpts);
  if (fit.status === "rejected" || (fit.category === "static-prop" && fit.status !== "ok" && (!fit.needsNormalization || fit.needsActorRigAdapt))) {
    throw new ModelSlotFitError(fit);
  }
  const inferredVehicleFromBefore =
    !previousContract &&
    inspectGlbRigMetadata(beforeBytes, "vehicle_prop", beforeInspection).wheelNodes.length >= 2;
  const role = previousContract?.role ?? (inferredVehicleFromBefore ? "vehicle_prop" : (fit.recommendedActorRole ?? "humanoid_actor"));
  const previousWheels =
    role === "vehicle_prop"
      ? inspectGlbRigMetadata(beforeBytes, role, beforeInspection).wheelNodes.length
      : 0;
  const nextWheels =
    role === "vehicle_prop"
      ? inspectGlbRigMetadata(afterBytes, role, afterInspection).wheelNodes.length
      : 0;
  const needsVehicleWheelSeparation = role === "vehicle_prop" && previousWheels >= 2 && nextWheels < previousWheels;
  if (fit.status === "ok" && !previousContract && !needsVehicleWheelSeparation) {
    return { bytes: afterBytes, contract: null };
  }
  const mustPreserveRig = beforeInspection.hasSkinningAttributes ||
    (previousContract?.readyForAnimation === true && previousContract.hasSkinningAttributes);
  const autoRig =
    role === "humanoid_actor" &&
    !afterInspection.hasSkinningAttributes && afterInspection.skinCount === 0 &&
    afterInspection.animationCount === 0 && !afterInspection.hasMorphTargets &&
    (mustPreserveRig || beforeInspection.animationCount > 0);
  // Only enforce raw pre-rig animation-count guard when NOT running Tier 2 local auto-rigging
  // (which binds a 22-joint skeleton and bakes the 10-clip CC0 combat pack onto static humanoids).
  if (!autoRig && afterInspection.animationCount < beforeInspection.animationCount) {
    throw new Error("新角色缺少原模型所需的动画，请选择带有对应动画的模型");
  }
  if (mustPreserveRig && !autoRig && !afterInspection.hasSkinningAttributes) {
    throw new Error("新角色缺少原模型所需的骨骼，请选择已绑定骨骼的模型");
  }
  // Preparing a live preview must never publish model, manifest, or sidecar bytes in the project.
  const workspaceDir = await mkdtemp(path.join(await realpath(os.tmpdir()), "pm-slot-model-"));
  const stagedRelPath = "art-source/replacement.glb";
  const ops = createRestrictedWorkspaceOps(workspaceDir);
  try {
    await ops.writeBytes(stagedRelPath, afterBytes, { maxFileBytes, ...(signal ? { signal } : {}) });
    const resolvedBudget = resolveActorPipelineBudget({
      role,
      slotId: slot.slotId,
      slotLabel: slot.label,
      outputPath: slot.adoptedPath,
      preserveOriginalGeometry: true,
      textureEncoding: "preserve",
    });
    const processed = await processActorGlbInWorkspace({
      workspaceDir,
      inputRelPath: stagedRelPath,
      outputRelPath: slot.adoptedPath,
      actorId: slot.slotId,
      role,
      budgetTier: resolvedBudget.budgetTier,
      targetHeightMeters: fit.targetHeightMeters ?? beforeInspection.heightMeters ?? 1.75,
      autoRig,
      preferWasm: true,
      ...(role === "vehicle_prop" ? { detachWheels: true } : {}),
      centerOnOrigin: fit.needsNormalization,
      preserveOriginalGeometry: true,
      textureEncoding: "preserve",
      ...(signal ? { signal } : {}),
    });
    const validNormalizedMode =
      processed.mode === "local-autorig" ||
      processed.mode === "blender-normalized" ||
      processed.mode === "wasm-normalized";
    if (autoRig && processed.mode !== "local-autorig" && !processed.inspection.hasSkinningAttributes) {
      throw new ModelSlotFitError(
        fit,
        processed.rigResult?.diagnosticZh ?? "姿势或肢体粘连较严重，建议微调关节点或重新生成 A-Pose",
      );
    }
    if (fit.needsNormalization && !validNormalizedMode) {
      throw new ModelSlotFitError(
        fit,
        "新模型自动调整尺寸和原点失败，请检查 GLB 文件是否完整",
      );
    }
    // Stage 2: enforce final semantic slot, rig, and clip requirements on the adapted GLB bytes.
    const adaptedBytes = await ops.readBytes(slot.adoptedPath, { maxFileBytes, ...(signal ? { signal } : {}) });
    const adapted = await inspectGlbBufferAsync(adaptedBytes, inspectionOpts);
    if (role === "vehicle_prop" && previousWheels >= 2) {
      const adaptedWheels = inspectGlbRigMetadata(adaptedBytes, role, adapted).wheelNodes.length;
      if (adaptedWheels < previousWheels) {
        throw new Error("新模型缺少原车辆所需的独立车轮");
      }
    }
    const adaptedClipCount = adapted.playableAnimationCount ?? adapted.animationCount;
    const requiresAnimation = previousContract?.readyForAnimation && (role !== "vehicle_prop" || previousWheels > 0);
    if (adaptedClipCount < (beforeInspection.playableAnimationCount ?? beforeInspection.animationCount) ||
        (mustPreserveRig && !adapted.hasSkinningAttributes) ||
        (requiresAnimation && !processed.readyForAnimation)) {
      throw new Error(
        autoRig
          ? (processed.rigResult?.diagnosticZh ?? "绑骨未通过变形检查，已保留原模型")
          : "调整后的角色无法保留原槽位所需的骨骼或动画",
      );
    }
    if (beforeInspection.animationCount > 0 || previousContract?.clipMap) {
      const currentNames = new Set(modelClipNames(adaptedBytes));
      const previousNames = modelClipNames(beforeBytes);
      const explicitNames = Object.values(previousContract?.clipMap ?? {});
      const semanticNames = new Set([...currentNames].map(standardHumanoidClipName));
      if (explicitNames.some(name => !currentNames.has(name)) ||
          previousNames.some(name => !currentNames.has(name) &&
            (processed.mode !== "local-autorig" || !semanticNames.has(standardHumanoidClipName(name))))) {
        throw new Error("调整后的角色缺少原槽位指定的动画");
      }
    }
    const recheck = evaluateModelSlotFit(beforeInspection, adapted, fitOpts);
    const unresolvedNormalization =
      recheck.needsNormalization &&
      (processed.mode !== "local-autorig" || recheck.reasons.some((reason) =>
        reason !== "character_wingspan_mismatch" && reason !== "rigged_actor_requires_adapt" && reason !== "animated_actor_requires_adapt"));
    if (recheck.status === "rejected" || unresolvedNormalization) {
      throw new ModelSlotFitError(recheck);
    }
    return { bytes: adaptedBytes, contract: processed.contract };
  } finally {
    await rm(workspaceDir, { recursive: true, force: true });
  }
}

async function readSlotActorContract(ops: ReturnType<typeof createRestrictedWorkspaceOps>, modelPath: string, hash: string) {
  try {
    const raw = await ops.readText(modelPath.replace(/\.glb$/i, ".actor.json"));
    const contract = validateActorContractFile(JSON.parse(raw));
    if (contract.sourceGlbPath !== modelPath || contract.sourceGlbSha256.toLowerCase() !== hash.toLowerCase()) {
      throw new Error("原角色资料与模型文件不匹配，请先同步项目文件");
    }
    return contract;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function importLocalModelForSlotOp(
  host: StudioHostOpsContext,
  req: ImportLocalAssetRequest & { sourceFilePath: string },
  turnToken?: string,
): Promise<TurnExecutionResult> {
  return runVerifiedAssetWriteOp<{ targetPath: string; sha256: string }>(
    host,
    {
      ...req,
      projectSessionId: req.projectSessionId ?? host.requireProject().projectSessionId,
      turnToken: turnToken ?? `local-model-${randomUUID()}`,
    },
    `替换 3D 模型槽位 ${req.slotId}`,
    async (workspaceDir, signal) => {
      const ops = createRestrictedWorkspaceOps(workspaceDir);
      const manifestPath = "src/assets.manifest.json";
      const manifest = AssetsManifestSchema.parse(JSON.parse(await ops.readText(manifestPath)));
      const slot = manifest.slots.find((s) => s.slotId === req.slotId && s.kind === "model3d");
      if (!slot || !/^assets\/.+\.glb$/i.test(slot.adoptedPath)) {
        throw new Error("请选择已经接入当前游戏的 GLB 模型槽位");
      }
      const targetPath = slot.adoptedPath;
      if (manifest.slots.filter((s) => s.adoptedPath.toLowerCase() === targetPath.toLowerCase()).length !== 1) {
        throw new Error("此模型文件被多个素材槽位共用，不能从单个槽位替换");
      }
      const maxFileBytes = MAX_LOCAL_IMPORT_BYTES;
      const bytes = await readRegularFileBounded(path.resolve(req.sourceFilePath), maxFileBytes, signal);
      signal.throwIfAborted();
      const old = await ops.readBytes(targetPath, { maxFileBytes, signal });
      if (sha256Hex(old) !== slot.adoptedHash) throw new Error("原模型与槽位记录不一致，请先同步模型文件和素材清单");
      const prepared = await adaptLocalModelForSlotIfNeeded({
        slot,
        beforeBytes: old,
        afterBytes: bytes,
        maxFileBytes,
        signal,
        previousContract: await readSlotActorContract(ops, targetPath, slot.adoptedHash),
      });
      const finalBytes = prepared.bytes;
      const sha256 = sha256Hex(finalBytes);
      const license = "Unspecified; user-supplied model";
      await ops.writeBytes(targetPath, finalBytes, { maxFileBytes, signal });
      if (prepared.contract) {
        await ops.writeText(targetPath.replace(/\.glb$/i, ".actor.json"), `${JSON.stringify(prepared.contract, null, 2)}\n`);
      }
      const slots = manifest.slots.map((s) => s.slotId === req.slotId
        ? { ...s, adoptedHash: sha256, provenance: { source: "user-upload" as const, license } } : s);
      await ops.writeText(manifestPath, `${JSON.stringify({ ...manifest, slots }, null, 2)}\n`);
      let credits: string | null = null;
      try { credits = await ops.readText("CREDITS.md"); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
      await ops.writeBytes("CREDITS.md", Buffer.from(upsertCreditsMarkdown(credits, {
        targetPath, sourceId: `local-model:${sha256.slice(0, 12)}`, attribution: { license },
      })), { maxFileBytes: MAX_MANUAL_EDIT_BYTES, signal });
      return { targetPath, sha256 };
    },
    ({ targetPath, sha256 }, artifact) => {
      if (artifact.manifest.files.find((f) => f.path === targetPath)?.sha256Hex !== sha256) {
        throw new Error(`构建结果没有包含新模型 ${targetPath}，原版本不变`);
      }
    },
  );
}

export async function importAndAdoptLocalAssetOp(
  host: StudioHostOpsContext,
  rawReq: ImportLocalAssetRequest,
  turnOpts?: { turnToken?: string },
): Promise<SessionAssetAdoptionOutcome> {
  const req = ImportLocalAssetRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before adopting asset: ${ctx.repairReason ?? "unknown"}`);
  }
  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  const eligible = resolveEligibleSessionAssetSlot(host, req.slotId, req.expectedRevision);
  if (req.promoteToRevision === false && !eligible) {
    throw new Error("Asset preview requires a declared slot in the active CreatorSession");
  }
  if ("sourceFilePath" in req && /\.glb$/i.test(req.sourceFilePath)) {
    const sourceFilePath = req.sourceFilePath;
    if (
      eligible?.declaredSlot.kind === "model3d" &&
      /^assets\/.+\.glb$/i.test(eligible.declaredSlot.adoptedPath)
    ) {
      return host.trackProjectWrite(ctx, turnToken, async (abortController) =>
        adoptAndPromoteViaCreatorSessionOp({
          host,
          ctx,
          eligible,
          expectedRevision: req.expectedRevision,
          expectedCasVersion: req.expectedCasVersion,
          turnToken,
          abortController,
          ...(req.promoteToRevision !== undefined ? { promoteToRevision: req.promoteToRevision } : {}),
          label: `替换 3D 模型槽位 ${req.slotId}`,
          adoptRequest: {
            projectId: ctx.project.projectId,
            projectSessionId: ctx.projectSessionId,
            slotId: req.slotId,
            sourceFilePath,
            adoptedPath: eligible.declaredSlot.adoptedPath,
            source: "inspector",
            label: `替换 3D 模型槽位 ${req.slotId}`,
          },
          adoptViaSession: (adoptReq, sig) => adoptVerifiedAssetToSessionOp(host, adoptReq, sig),
          verifyCandidateArtifact: (artifact, targetPath, sha256) => {
            if (artifact.manifest.files.find((f) => f.path === targetPath)?.sha256Hex !== sha256) {
              throw new Error(`构建结果没有包含新模型 ${targetPath}，原版本不变`);
            }
          },
        }),
      );
    }
    if (req.promoteToRevision === false) throw new Error("Asset preview requires a declared GLB slot");
    return importLocalModelForSlotOp(host, req, turnToken);
  }
  const proj = ctx.ledger.getProject(ctx.project.projectId);
  if (!proj) throw new Error("Project missing from ledger");

  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const { signal } = abortController;
    if ("referenceImageDataUrl" in req && !eligible) {
      throw new Error("Reference import requires a declared raster slot in the active CreatorSession");
    }
    const { bytes, mediaType: referenceType } = "referenceImageDataUrl" in req
      ? decodeRasterSlotReference(req.referenceImageDataUrl)
      : { bytes: await readRegularFileBounded(path.resolve(req.sourceFilePath), MAX_IMAGE_BYTES, signal), mediaType: undefined };
    signal.throwIfAborted();
    host.assertNotClosing(ctx);
    const importCandidate = () => importLocalCandidateAsset({
      projectId: ctx.project.projectId,
      slotId: req.slotId,
      bytes,
      ledger: ctx.ledger,
      store: ctx.store,
    });
    if (eligible) {
      const latestProj = ctx.ledger.getProject(ctx.project.projectId);
      if (!latestProj) throw new Error("Project missing from ledger");
      if (
        latestProj.pointers.previewRev !== req.expectedRevision ||
        latestProj.pointers.casVersion !== req.expectedCasVersion
      ) {
        throw new LedgerConflictError(
          `Stale revision/CAS before asset adoption (expected rev=${req.expectedRevision}/cas=${req.expectedCasVersion}, current rev=${String(latestProj.pointers.previewRev)}/cas=${latestProj.pointers.casVersion})`,
        );
      }
      const baselineSourceRev =
        ctx.ledger.getRevision(ctx.project.projectId, req.expectedRevision)?.sourceRev ??
        host.resolveCurrentSourceRev(ctx).sourceRev;
      const target = referenceType || eligible.declaredSlot.kind !== "audio"
        ? await prepareVerifiedRasterSlotTarget({ ctx, baselineSourceRev, slotId: req.slotId, declaredSlot: eligible.declaredSlot, bytes })
        : null;
      if (referenceType && target?.mediaType !== referenceType) {
        throw new Error("Reference image format does not match the data URL media type");
      }
      signal.throwIfAborted();
      const candidate = await importCandidate();
      signal.throwIfAborted();
      return adoptAndPromoteViaCreatorSessionOp({
        host,
        ctx,
        eligible,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        turnToken,
        abortController,
        ...(req.promoteToRevision !== undefined ? { promoteToRevision: req.promoteToRevision } : {}),
        label: `采用本地资产 ${req.slotId}`,
        adoptRequest: {
          projectId: ctx.project.projectId,
          projectSessionId: ctx.projectSessionId,
          slotId: req.slotId,
          candidateId: candidate.candidateId,
          adoptedPath: target?.adoptedPath ?? eligible.declaredSlot.adoptedPath,
          source: "inspector",
          label: `采用本地资产 ${req.slotId}`,
        },
        adoptViaSession: (adoptReq, sig) => adoptVerifiedAssetToSessionOp(host, adoptReq, sig),
      });
    }

    const candidate = await importCandidate();
    signal.throwIfAborted();
    const res = await host.runOrchestratedTurn({
      ctx,
      kind: "adopt_asset",
      turnToken,
      abortController,
      command: {
        commandId: `studio-adopt-${randomUUID().slice(0, 8)}`,
        projectId: ctx.project.projectId,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch: proj.pointers.workerEpoch,
        kind: "adopt_asset",
        adoptAsset: {
          slotId: req.slotId,
          candidateId: candidate.candidateId,
        },
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    });
    if (res.committed && !res.workspaceSyncPending) {
      await recordCommittedSlotIntoMediaContext(host, ctx, req.slotId, candidate, "user-upload");
    }
    return res;
  });
}

export async function readWorkspaceMediaAssetOp(
  host: StudioHostOpsContext,
  rawReq: ReadWorkspaceMediaAssetRequest,
): Promise<WorkspaceMediaAssetPreview> {
  const req = ReadWorkspaceMediaAssetRequestSchema.parse(rawReq);
  if (req.turnToken !== undefined) {
    const ctx = host.getActiveProject();
    const lease = ctx && req.mediaRef && ctx.project.projectId === req.projectId &&
      ctx.projectSessionId === req.projectSessionId
      ? host.acquireTurnMedia(ctx, req.turnToken, req.relPath, req.mediaRef)
      : null;
    if (!lease) throw new Error("这段预览已结束");
    try {
      const preview = await readPreviewMedia(req, async (limit) => {
        if (lease.bytes.length > limit) throw new Error(`File exceeds read limit (${limit} bytes)`);
        return lease.bytes;
      }, () => inspectGlbBufferAsync(lease.bytes));
      if (!lease.isActive()) throw new Error("这段预览已结束");
      return preview;
    } catch (error) {
      if (!lease.isActive()) throw new Error("这段预览已结束");
      throw error;
    } finally {
      lease.release();
    }
  }
  if (req.mediaRef) throw new Error("这段预览已结束");
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const ops = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir);
  return readPreviewMedia(req, (maxFileBytes) => ops.readBytes(req.relPath, { maxFileBytes }),
    () => inspectGlbInWorkspace(ctx.canonicalWorkspaceDir, req.relPath));
}

async function readPreviewMedia(
  req: ReadWorkspaceMediaAssetRequest,
  readBytes: (limit: number) => Promise<Buffer>,
  inspectGlb: () => Promise<NonNullable<WorkspaceMediaAssetPreview["glb"]>>,
): Promise<WorkspaceMediaAssetPreview> {
  const rel = req.relPath;
  const ext = path.posix.extname(rel).toLowerCase();
  if (ext === ".glb") {
    if (req.metadataOnly) {
      const glb = await inspectGlb();
      return { path: rel, kind: "model3d", bytes: glb.fileBytes, glb };
    }
    let buf: Buffer | null = null;
    try {
      buf = await readBytes(req.allowLargeGlb ? MAX_MODEL3D_FILE_BYTES : MAX_GLB_PREVIEW_BYTES);
    } catch (err) {
      if (!(err instanceof Error) || !err.message.startsWith("File exceeds read limit (")) {
        throw err;
      }
    }
    if (buf !== null) {
      const glb = await inspectGlbBufferAsync(buf);
      return {
        path: rel,
        kind: "model3d",
        bytes: buf.byteLength,
        mimeType: "model/gltf-binary",
        dataUrl: `data:model/gltf-binary;base64,${buf.toString("base64")}`,
        glb,
      };
    }
    const glb = await inspectGlb();
    return { path: rel, kind: "model3d", bytes: glb.fileBytes, glb };
  }

  if (AUDIO_EXTS.has(ext)) {
    const buf = await readBytes(MAX_AUDIO_PREVIEW_BYTES);
    const info = ext === ".flac" || ext === ".m4a" ? probeAudioAsset(buf) : undefined;
    const valid = ext === ".wav" ? hasWavChunks(buf)
      : ext === ".ogg" ? hasOggPage(buf)
        : ext === ".mp3" ? hasMp3Header(buf)
          : info && AUDIO_ASSET_EXTENSIONS[info.mediaType] === ext;
    if (!valid) throw new Error(`Invalid ${ext.slice(1).toUpperCase()} audio header in "${rel}"`);
    const mimeType = inferMediaTypeFromPath(rel);
    const durationSec = ext === ".wav" ? parseWavDurationSec(buf) : info?.durationSec;
    return {
      path: rel,
      kind: "audio",
      bytes: buf.byteLength,
      mimeType,
      ...(durationSec !== undefined ? { durationSec } : {}),
      dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`,
    };
  }

  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp") {
    const buf = await readBytes(MAX_IMAGE_PREVIEW_BYTES);
    const probed = probeImageBytes(buf);
    return {
      path: rel,
      kind: "image",
      bytes: buf.byteLength,
      mimeType: probed.mediaType,
      dataUrl: `data:${probed.mediaType};base64,${buf.toString("base64")}`,
      width: probed.width,
      height: probed.height,
    };
  }

  if (rel.toLowerCase().endsWith(".vfx.json")) {
    const buf = await readBytes(VFX_RECIPE_LIMITS.maxJsonBytes);
    const vfxSummary = summarizeVfxRecipeJson(rel, buf.toString("utf8"));
    if (!vfxSummary) {
      throw new Error(`Invalid VFX recipe JSON in "${rel}"`);
    }
    return {
      path: rel,
      kind: "vfx",
      bytes: buf.byteLength,
      mimeType: "application/json",
      vfxSummary,
    };
  }
  throw new Error(`Unsupported preview asset extension "${ext}" for "${rel}"`);
}

async function synthesizeTtsOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  request: TtsGenerationRequest,
  turnToken: string | undefined,
  signal: AbortSignal,
): Promise<TtsGenerationResult> {
  const provider = await host.ttsProviderFactory?.({ turnToken, projectId: ctx.project.projectId });
  if (!provider) {
    throw new Error("当前未启用语音合成引擎：请先在「设置 → 服务商」连接支持配音能力的服务商。");
  }
  signal.throwIfAborted();
  const tts = TtsGenerationResultSchema.parse(await provider.generateTts(request, signal));
  signal.throwIfAborted();
  host.assertNotClosing(ctx);
  const isMp3 = tts.mediaType === "audio/mpeg";
  if (tts.bytesBase64.length <= MAX_TTS_PREVIEW_BASE64_CHARS) {
    const bytes = Buffer.from(tts.bytesBase64, "base64");
    if (bytes.byteLength <= MAX_TTS_AUDIO_BYTES && (isMp3 ? hasMp3Header(bytes) : hasWavChunks(bytes))) return tts;
  }
  throw new Error(`TTS provider returned invalid or oversized ${isMp3 ? "MP3" : "WAV"} audio payload`);
}

function pruneTtsPreviewCandidates(host: StudioHostOpsContext, now: number): void {
  let totalChars = 0;
  for (const [id, entry] of host.ttsPreviewCandidates) {
    if (entry.expiresAt <= now) host.ttsPreviewCandidates.delete(id);
    else totalChars += entry.tts.bytesBase64.length;
  }
  for (const [id, entry] of host.ttsPreviewCandidates) {
    if (host.ttsPreviewCandidates.size <= MAX_TTS_PREVIEW_CANDIDATES && totalChars <= MAX_TTS_PREVIEW_BASE64_CHARS) break;
    host.ttsPreviewCandidates.delete(id);
    totalChars -= entry.tts.bytesBase64.length;
  }
}

export async function generateTtsAssetOp(
  host: StudioHostOpsContext,
  rawReq: GenerateTtsAssetRequest,
  turnOpts?: { turnToken?: string },
): Promise<StudioTtsAssetResult> {
  const req = GenerateTtsAssetRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  const ttsRequest: TtsGenerationRequest = {
    text: req.text,
    ...(req.providerId ? { providerId: req.providerId } : {}),
    ...(req.voice ? { voice: req.voice } : {}),
    ...(req.stylePrompt ? { stylePrompt: req.stylePrompt } : {}),
    ...(req.model ? { model: req.model } : {}),
    ...(req.speakers?.length ? { speakers: req.speakers } : {}),
  };
  const requestKey = sha256Hex(JSON.stringify([ttsRequest, req.idempotencyKey ?? null]));
  const journaledTtsRequest: TtsGenerationRequest = {
    ...ttsRequest,
    idempotencyKey: req.idempotencyKey ?? `tts-${sha256Hex(JSON.stringify(ttsRequest)).slice(0, 48)}`,
  };

  if (!req.adoptIntoProject) {
    return host.trackMaintenanceOp(ctx, async ({ signal }) => {
      const tts = await synthesizeTtsOp(host, ctx, journaledTtsRequest, turnToken, signal);
      const previewCandidateId = randomUUID();
      const now = Date.now();
      host.ttsPreviewCandidates.set(previewCandidateId, {
        projectSessionId: ctx.projectSessionId,
        requestKey,
        expiresAt: now + TTS_PREVIEW_TTL_MS,
        tts: { ...tts },
      });
      pruneTtsPreviewCandidates(host, now);
      return { tts, previewCandidateId };
    });
  }

  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before adopting TTS asset: ${ctx.repairReason ?? "unknown"}`);
  }
  // Pre-validate requested outputPath BEFORE calling any external speech provider
  resolveSafeTtsOutputPath(
    req.outputPath,
    req.slotId,
    req.text,
    req.voice ?? "speech",
    "audio/wav",
  );

  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const latestProj = ctx.ledger.getProject(ctx.project.projectId);
    if (!latestProj) throw new Error("Project missing from ledger");
    const currentRev = latestProj.pointers.previewRev;
    const currentCas = latestProj.pointers.casVersion;
    if (req.expectedRevision !== undefined && (currentRev ?? 0) !== req.expectedRevision) {
      throw new LedgerConflictError(
        `Stale revision before TTS adoption (expected rev=${req.expectedRevision}, current rev=${String(currentRev)})`,
      );
    }
    if (req.expectedCasVersion !== undefined && currentCas !== req.expectedCasVersion) {
      throw new LedgerConflictError(
        `Stale CAS version before TTS adoption (expected cas=${req.expectedCasVersion}, current cas=${currentCas})`,
      );
    }

    pruneTtsPreviewCandidates(host, Date.now());
    const id = req.previewCandidateId;
    const cached = id ? host.ttsPreviewCandidates.get(id) : undefined;
    const reusePreview = id !== undefined && cached !== undefined &&
      cached.projectSessionId === ctx.projectSessionId && cached.requestKey === requestKey;
    if (req.idempotencyKey && id && !reusePreview) {
      throw new Error("The selected speech preview has expired");
    }
    if (reusePreview) {
      host.ttsPreviewCandidates.delete(id);
      host.ttsPreviewCandidates.set(id, cached);
    }
    const tts = reusePreview ? { ...cached.tts }
      : await synthesizeTtsOp(host, ctx, journaledTtsRequest, turnToken, abortController.signal);
    const audioBytes = Buffer.from(tts.bytesBase64, "base64");

    const outputPath = resolveSafeTtsOutputPath(
      req.outputPath,
      req.slotId,
      req.text,
      req.voice ?? tts.voice ?? "speech",
      tts.mediaType,
    );

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const preservedSnap =
      (sync && sync.previewRev !== null
        ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev)
        : null) ?? makeInitialEmptySessionSnapshot();
    const audioHash = sha256Hex(audioBytes);
    const summary = `合成语音素材 ${outputPath} (${tts.voice}, ${tts.durationSec.toFixed(1)}s)`;

    const ttsAdoptSession: CodingSession = {
      adapterKind: preservedSnap.adapterKind,
      async run(runReq, onEvent) {
        const ops = createRestrictedWorkspaceOps(runReq.workspaceDir);
        abortController.signal.throwIfAborted();
        await ops.writeBytes(outputPath, audioBytes, { maxFileBytes: MAX_TTS_AUDIO_BYTES });

        if (req.slotId) {
          let manifestExists = true;
          try {
            await ops.readText("src/assets.manifest.json");
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              manifestExists = false;
            } else {
              throw err;
            }
          }
          if (manifestExists) {
            await ops.updateJsonFile("src/assets.manifest.json", (parsed) => {
              const manifest = AssetsManifestSchema.parse(parsed);
              const idx = manifest.slots.findIndex(
                (slot) => slot.slotId === req.slotId && slot.kind === "audio",
              );
              if (idx < 0) return manifest;
              const prev = manifest.slots[idx]!;
              const nextSlots = [...manifest.slots];
              nextSlots[idx] = {
                ...prev,
                adoptedPath: outputPath,
                adoptedHash: audioHash,
                provenance: {
                  source: "generated",
                  license: "ai-generated",
                  provider: tts.provider,
                  model: tts.model,
                  prompt: req.text.slice(0, 400),
                },
              };
              return AssetsManifestSchema.parse({
                ...manifest,
                slots: nextSlots,
              });
            });
          }
        }

        onEvent?.({
          type: "asset_generated",
          attemptId: runReq.attemptId,
          assetId: req.slotId ?? path.posix.basename(outputPath),
          filename: outputPath,
          mediaType: tts.mediaType,
          source: tts.provider === "google" || tts.provider === "gemini-tts" ? "gemini-tts" : "ai-speech",
          prompt: req.text.slice(0, 240),
          timestamp: new Date().toISOString(),
        });

        return {
          attemptId: runReq.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: summary,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: tts.costUsd,
          provider: tts.provider,
          modelId: tts.model,
          snapshot: preservedSnap,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() {
        return preservedSnap;
      },
      async restore() {},
    };

    const expectedRevision = req.expectedRevision ?? (currentRev ?? 0);
    const expectedCasVersion = req.expectedCasVersion ?? currentCas;
    const isInitialCreate = expectedRevision === 0;
    const turnResult = await host.runOrchestratedTurn({
      ctx,
      kind: isInitialCreate ? "create" : "edit",
      turnToken,
      abortController,
      sessionOverride: ttsAdoptSession,
      maxAiRepairRounds: 0,
      command: isInitialCreate
        ? {
            commandId: `studio-tts-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision: 0,
            expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "create",
            prompt: summary,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          }
        : {
            commandId: `studio-tts-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision,
            expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "edit",
            prompt: summary,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          },
    });
    return { tts, outputPath, turnResult, ...(reusePreview ? { previewCandidateId: id } : {}) };
  });
}

export async function checkWorkspacePixelArtOp(
  host: StudioHostOpsContext,
  rawReq: CheckWorkspacePixelArtRequest,
): Promise<PixelArtCheckReport & { path: string }> {
  const req = CheckWorkspacePixelArtRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const safePath = assertSafeRelativePosixPath(req.relPath);
  if (!safePath.toLowerCase().endsWith(".png")) {
    throw new Error(`Pixel-art inspection supports PNG files only (got "${safePath}")`);
  }
  if (safePath.startsWith(".pressmake/") || safePath === ".pressmake" || safePath.startsWith("node_modules/")) {
    throw new Error(`Pixel-art inspection targets a protected directory: "${safePath}"`);
  }
  return host.trackMaintenanceOp(ctx, async (abortController) => {
    abortController.signal.throwIfAborted();
    const ops = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir);
    return checkPixelArtInWorkspace(ops, safePath, {
      ...(req.expectedWidth !== undefined ? { width: req.expectedWidth } : {}),
      ...(req.expectedHeight !== undefined ? { height: req.expectedHeight } : {}),
      ...(req.maxColors !== undefined ? { maxColors: req.maxColors } : {}),
      ...(req.outlineHex !== undefined ? { outlineHex: req.outlineHex } : {}),
      ...(req.baselineRow !== undefined ? { baselineRow: req.baselineRow } : {}),
    });
  });
}

export async function processWorkspaceImageOp(
  host: StudioHostOpsContext,
  rawReq: ProcessWorkspaceImageRequest,
  turnOpts?: { turnToken?: string },
): Promise<StudioImageProcessResult> {
  const req = ProcessWorkspaceImageRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before processing image: ${ctx.repairReason ?? "unknown"}`);
  }
  const safeInput = assertSafeRelativePosixPath(req.inputPath);
  if (!/\.(?:png|jpe?g|webp)$/i.test(safeInput)) {
    throw new Error(`Image workshop inputPath must end with .png, .jpg, .jpeg, or .webp (got "${safeInput}")`);
  }
  if (safeInput.startsWith(".pressmake/") || safeInput === ".pressmake" || safeInput.startsWith("node_modules/")) {
    throw new Error(`Image workshop inputPath targets a protected directory: "${safeInput}"`);
  }
  const safeOutput = req.outputPath !== undefined ? assertTrackedSourcePath(req.outputPath) : undefined;
  if (safeOutput !== undefined && !safeOutput.toLowerCase().endsWith(".png")) {
    throw new Error(`Image workshop outputPath must end with .png (got "${safeOutput}")`);
  }
  const safeOutputDir = req.outputDir !== undefined ? assertTrackedSourcePath(req.outputDir) : undefined;
  const safeAtlasPath = req.atlasPath !== undefined ? assertTrackedSourcePath(req.atlasPath) : undefined;
  if (safeAtlasPath !== undefined && !safeAtlasPath.toLowerCase().endsWith(".json")) {
    throw new Error(`Image workshop atlasPath must end with .json (got "${safeAtlasPath}")`);
  }
  if (req.op === "grid_split") {
    const dir = safeOutputDir ?? path.posix.dirname(safeInput);
    if (dir !== ".") assertTrackedSourcePath(dir);
  } else if (safeOutput === undefined) {
    const effectiveOut = safeInput.toLowerCase().endsWith(".png")
      ? safeInput
      : safeInput.replace(/\.(?:jpe?g|webp)$/i, ".png");
    assertTrackedSourcePath(effectiveOut);
  }

  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  const opLabels: Record<ProcessWorkspaceImageRequest["op"], string> = {
    bg_remove: "抠图去背景",
    trim: "自动裁边",
    crop: "裁切图片",
    resize: "调整尺寸",
    grid_split: "雪碧图切帧",
    fix_pixel_art: "像素画修复",
  };
  const summary = `工坊${opLabels[req.op]} ${safeOutput ?? safeInput}`;

  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const latestProj = ctx.ledger.getProject(ctx.project.projectId);
    if (!latestProj) throw new Error("Project missing from ledger");
    const currentRev = latestProj.pointers.previewRev;
    const currentCas = latestProj.pointers.casVersion;
    if ((currentRev ?? 0) !== req.expectedRevision) {
      throw new LedgerConflictError(
        `Stale revision before image workshop op (expected rev=${req.expectedRevision}, current rev=${String(currentRev)})`,
      );
    }
    if (currentCas !== req.expectedCasVersion) {
      throw new LedgerConflictError(
        `Stale CAS version before image workshop op (expected cas=${req.expectedCasVersion}, current cas=${currentCas})`,
      );
    }

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const preservedSnap =
      (sync && sync.previewRev !== null
        ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev)
        : null) ?? makeInitialEmptySessionSnapshot();

    let processResult: Record<string, unknown> | undefined;
    const workshopSession: CodingSession = {
      adapterKind: preservedSnap.adapterKind,
      async run(runReq) {
        const ops = createRestrictedWorkspaceOps(runReq.workspaceDir);
        abortController.signal.throwIfAborted();
        const res = await processImageInWorkspace(ops, {
          op: req.op,
          inputPath: safeInput,
          ...(safeOutput !== undefined ? { outputPath: safeOutput } : {}),
          ...(safeOutputDir !== undefined ? { outputDir: safeOutputDir } : {}),
          ...(req.prefix !== undefined ? { prefix: req.prefix } : {}),
          ...(req.tolerance !== undefined ? { tolerance: req.tolerance } : {}),
          ...(req.keyColorHex !== undefined ? { keyColorHex: req.keyColorHex } : {}),
          ...(req.feather !== undefined ? { feather: req.feather } : {}),
          ...(req.padding !== undefined ? { padding: req.padding } : {}),
          ...(req.x !== undefined ? { x: req.x } : {}),
          ...(req.y !== undefined ? { y: req.y } : {}),
          ...(req.width !== undefined ? { width: req.width } : {}),
          ...(req.height !== undefined ? { height: req.height } : {}),
          ...(req.interpolation !== undefined ? { interpolation: req.interpolation } : {}),
          ...(req.cols !== undefined ? { cols: req.cols } : {}),
          ...(req.rows !== undefined ? { rows: req.rows } : {}),
          ...(req.skipEmpty !== undefined ? { skipEmpty: req.skipEmpty } : {}),
          ...(req.emitAtlasJson !== undefined ? { emitAtlasJson: req.emitAtlasJson } : {}),
          ...(safeAtlasPath !== undefined ? { atlasPath: safeAtlasPath } : {}),
          ...(req.targetWidth !== undefined ? { targetWidth: req.targetWidth } : {}),
          ...(req.targetHeight !== undefined ? { targetHeight: req.targetHeight } : {}),
          ...(req.mergeDistance !== undefined ? { mergeDistance: req.mergeDistance } : {}),
          ...(req.preserveScale !== undefined ? { preserveScale: req.preserveScale } : {}),
        }, abortController.signal);
        processResult = res;

        return {
          attemptId: runReq.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: summary,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: preservedSnap.provider,
          modelId: preservedSnap.modelId,
          snapshot: preservedSnap,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() {
        return preservedSnap;
      },
      async restore() {},
    };

    const isInitialCreate = req.expectedRevision === 0;
    const turnResult = await host.runOrchestratedTurn({
      ctx,
      kind: isInitialCreate ? "create" : "edit",
      turnToken,
      abortController,
      sessionOverride: workshopSession,
      maxAiRepairRounds: 0,
      command: isInitialCreate
        ? {
            commandId: `studio-img-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision: 0,
            expectedCasVersion: req.expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "create",
            prompt: summary,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          }
        : {
            commandId: `studio-img-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision: req.expectedRevision,
            expectedCasVersion: req.expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "edit",
            prompt: summary,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          },
    });
    return {
      ...turnResult,
      ...(processResult ? { processResult } : {}),
    };
  });
}

export async function synthesizeProceduralAudioOp(
  host: StudioHostOpsContext,
  rawReq: SynthesizeProceduralAudioRequest,
  turnOpts?: { turnToken?: string },
): Promise<StudioProceduralAudioResult> {
  const req = SynthesizeProceduralAudioRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const synthParams = {
    preset: req.preset,
    ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}),
    ...(req.frequencyHz !== undefined ? { frequencyHz: req.frequencyHz } : {}),
    ...(req.volume !== undefined ? { volume: req.volume } : {}),
    ...(req.seed !== undefined ? { seed: req.seed } : {}),
  };

  if (!req.adoptIntoProject) {
    return host.trackMaintenanceOp(ctx, async (abortController) => {
      abortController.signal.throwIfAborted();
      const synth = synthesizeProceduralWavBuffer(synthParams);
      return {
        wavDataUrl: `data:audio/wav;base64,${synth.wavBuffer.toString("base64")}`,
        preset: synth.preset,
        durationSec: synth.durationSec,
        sampleRate: synth.sampleRate,
        bytes: synth.bytes,
      };
    });
  }

  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before adopting procedural audio: ${ctx.repairReason ?? "unknown"}`);
  }
  const { expectedRevision, expectedCasVersion } = req;
  if (expectedRevision === undefined || expectedCasVersion === undefined) {
    throw new Error("Procedural audio adoption requires expectedRevision and expectedCasVersion");
  }
  const outputPath = resolveSafeProceduralAudioOutputPath(req.outputPath, req.preset);
  const turnToken = req.turnToken ?? turnOpts?.turnToken;

  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const latestProj = ctx.ledger.getProject(ctx.project.projectId);
    if (!latestProj) throw new Error("Project missing from ledger");
    const currentRev = latestProj.pointers.previewRev;
    const currentCas = latestProj.pointers.casVersion;
    if ((currentRev ?? 0) !== expectedRevision) {
      throw new LedgerConflictError(
        `Stale revision before procedural audio adoption (expected rev=${req.expectedRevision}, current rev=${String(currentRev)})`,
      );
    }
    if (currentCas !== expectedCasVersion) {
      throw new LedgerConflictError(
        `Stale CAS version before procedural audio adoption (expected cas=${req.expectedCasVersion}, current cas=${currentCas})`,
      );
    }

    abortController.signal.throwIfAborted();
    const synth = synthesizeProceduralWavBuffer(synthParams);
    const audioHash = sha256Hex(synth.wavBuffer);
    const wavDataUrl = `data:audio/wav;base64,${synth.wavBuffer.toString("base64")}`;

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const preservedSnap =
      (sync && sync.previewRev !== null
        ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev)
        : null) ?? makeInitialEmptySessionSnapshot();
    const summary = `合成程序化音效 ${outputPath} (${synth.preset}, ${synth.durationSec.toFixed(2)}s)`;

    const synthSession: CodingSession = {
      adapterKind: preservedSnap.adapterKind,
      async run(runReq) {
        const ops = createRestrictedWorkspaceOps(runReq.workspaceDir);
        abortController.signal.throwIfAborted();
        const manifestPath = "src/assets.manifest.json";
        let manifest: AssetsManifest | undefined;
        try {
          manifest = AssetsManifestSchema.parse(JSON.parse(await ops.readText(manifestPath)));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        if (req.slotId !== undefined && !manifest?.slots.some((slot) => slot.slotId === req.slotId && slot.kind === "audio")) {
          throw new Error(`Slot "${req.slotId}" must identify an existing audio slot in ${manifestPath}`);
        }

        abortController.signal.throwIfAborted();
        await ops.writeBytes(outputPath, synth.wavBuffer, { maxFileBytes: 16 * 1024 * 1024 });
        if (manifest) {
          let changed = false;
          const slots = manifest.slots.map((slot) => {
            if (slot.kind !== "audio" || (slot.slotId !== req.slotId && slot.adoptedPath !== outputPath)) return slot;
            changed = true;
            return {
              ...slot,
              adoptedPath: outputPath,
              adoptedHash: audioHash,
              provenance: {
                source: "procedural" as const,
                license: "cc0-procedural",
                provider: "pressmake-synth",
                prompt: `preset:${synth.preset}`,
              },
            };
          });
          if (changed) {
            await ops.writeText(manifestPath, `${JSON.stringify({ ...manifest, slots }, null, 2)}\n`);
          }
        }

        return {
          attemptId: runReq.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: summary,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: preservedSnap.provider,
          modelId: preservedSnap.modelId,
          snapshot: preservedSnap,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() {
        return preservedSnap;
      },
      async restore() {},
    };

    const isInitialCreate = expectedRevision === 0;
    const turnResult = await host.runOrchestratedTurn({
      ctx,
      kind: isInitialCreate ? "create" : "edit",
      turnToken,
      abortController,
      sessionOverride: synthSession,
      maxAiRepairRounds: 0,
      command: isInitialCreate
        ? {
            commandId: `studio-sfx-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision: 0,
            expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "create",
            prompt: summary,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          }
        : {
            commandId: `studio-sfx-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision,
            expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "edit",
            prompt: summary,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          },
    });
    return {
      wavDataUrl,
      preset: synth.preset,
      durationSec: synth.durationSec,
      sampleRate: synth.sampleRate,
      bytes: synth.bytes,
      outputPath,
      committed: turnResult.committed,
      ...(turnResult.revision ? { revision: turnResult.revision } : {}),
      ...(turnResult.workspaceSyncPending ? { workspaceSyncPending: true } : {}),
      turnResult,
      ...(turnResult.errorMessage ? { errorMessage: turnResult.errorMessage } : {}),
    };
  });
}

export async function convertBlendToGlbOp(
  host: StudioHostOpsContext,
  rawReq: ConvertBlendToGlbRequest,
): Promise<StudioAssetWriteResult<ConvertBlendToGlbResult>> {
  const req = ConvertBlendToGlbRequestSchema.parse(rawReq);
  const inputRelPath = assertTrackedSourcePath(req.inputRelPath);
  const outputRelPath = assertTrackedSourcePath(req.outputRelPath);
  if (!/\.blend$/i.test(inputRelPath) || !/\.glb$/i.test(outputRelPath)) {
    throw new Error("Blender conversion requires a tracked .blend input and .glb output");
  }
  return runVerifiedAssetWriteOp(host, req, `Convert ${inputRelPath} to ${outputRelPath}`, async (workspaceDir, signal) => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const manifestPath = "src/assets.manifest.json";
    let manifest: AssetsManifest | null = null;
    let matchingModelSlots: AssetsManifest["slots"] = [];
    let previousGlbBytes: Buffer | null = null;
    try {
      manifest = AssetsManifestSchema.parse(JSON.parse(await ops.readText(manifestPath)));
      matchingModelSlots = manifest.slots.filter(
        (slot) => slot.kind === "model3d" && slot.adoptedPath.toLowerCase() === outputRelPath.toLowerCase(),
      );
      if (matchingModelSlots.length > 0) {
        previousGlbBytes = await ops.readBytes(outputRelPath, { maxFileBytes: MAX_MODEL3D_FILE_BYTES, signal }).catch(() => null);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const result = await convertBlendToGlb({
      workspaceDir, inputRelPath, outputRelPath, signal,
      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    });
    if (result.inspection.fileBytes > MAX_MODEL3D_FILE_BYTES) {
      throw new Error(`Converted GLB exceeds the ${MAX_MODEL3D_FILE_BYTES}-byte 3D model limit`);
    }
    if (manifest && matchingModelSlots.length > 0) {
      if (previousGlbBytes) {
        const beforeInspection = await inspectGlbBufferAsync(previousGlbBytes, { maxFileBytes: MAX_MODEL3D_FILE_BYTES, signal });
        if (beforeInspection.valid && !beforeInspection.skinCount && !beforeInspection.animationCount && !beforeInspection.jointCount) {
          const primarySlot = matchingModelSlots[0];
          assertModelSlotFit(beforeInspection, result.inspection, {
            ...(primarySlot?.slotId ? { slotId: primarySlot.slotId } : {}),
            ...(primarySlot?.label ? { slotLabel: primarySlot.label } : {}),
            adoptedPath: outputRelPath,
          });
        }
      }
      const nextBytes = await ops.readBytes(outputRelPath, { maxFileBytes: MAX_MODEL3D_FILE_BYTES, signal });
      const nextHash = sha256Hex(nextBytes);
      const matchIds = new Set(matchingModelSlots.map((slot) => slot.slotId));
      const slots = manifest.slots.map((slot) =>
        matchIds.has(slot.slotId)
          ? {
              ...slot,
              adoptedHash: nextHash,
              provenance: { source: "user-upload" as const, license: "See the source .blend file" },
            }
          : slot,
      );
      await ops.writeText(manifestPath, `${JSON.stringify({ ...manifest, slots }, null, 2)}\n`);
    }
    let credits: string | null = null;
    try {
      credits = (await ops.readBytes("CREDITS.md", { maxFileBytes: MAX_MANUAL_EDIT_BYTES, signal })).toString("utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const updated = upsertCreditsMarkdown(credits, {
      targetPath: outputRelPath, sourceId: `blend:${inputRelPath}`,
      attribution: { license: "See the source .blend file" },
    });
    if (updated !== credits) await ops.writeBytes("CREDITS.md", Buffer.from(updated, "utf8"), { maxFileBytes: MAX_MANUAL_EDIT_BYTES, signal });
    return result;
  });
}

export async function useAssetFromLibraryOp(
  host: StudioHostOpsContext,
  rawReq: UseAssetFromLibraryRequest,
): Promise<StudioAssetWriteResult<UseAssetFromLibraryResult>> {
  const req = UseAssetFromLibraryRequestSchema.parse(rawReq);
  const targetPath = assertTrackedSourcePath(req.targetPath);
  const sourcePath = req.assetId.slice(req.assetId.indexOf(":") + 1);
  const kind = classifyLibraryAssetKind(sourcePath);
  if (!kind || path.posix.extname(sourcePath).toLowerCase() !== path.posix.extname(targetPath).toLowerCase()) {
    throw new Error("Library adoption requires a media destination with the source file extension");
  }
  return runVerifiedAssetWriteOp(host, req, `Adopt library asset at ${targetPath}`, async (workspaceDir, signal) => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    if (kind === "model3d") {
      try {
        const modelSlots = AssetsManifestSchema.parse(JSON.parse(await ops.readText("src/assets.manifest.json"))).slots;
        if (modelSlots.some((slot) => slot.kind === "model3d" && slot.adoptedPath.toLowerCase() === targetPath.toLowerCase())) {
          throw new Error("素材库导入不能覆盖已经接入游戏的模型，请使用该模型的替换入口");
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    return useAssetFromLibrary(ops, {
      assetId: req.assetId, targetPath, libraryRoots: host.libraryRoots,
      writeCredits: true, defaultAttribution: { license: "Unspecified" },
    }, signal);
  });
}

export async function searchAmbientCgPbrOp(
  host: StudioHostOpsContext,
  rawReq: SearchAmbientCgPbrRequest,
  signal?: AbortSignal,
): Promise<AmbientCgSearchResult> {
  const req = SearchAmbientCgPbrRequestSchema.parse(rawReq);
  return searchAmbientCgAssets({
    ...(req.query !== undefined ? { query: req.query } : {}),
    ...(req.ids !== undefined ? { ids: req.ids } : {}),
    ...(req.type !== undefined ? { type: req.type } : {}),
    ...(req.sort !== undefined ? { sort: req.sort } : {}),
    ...(req.limit !== undefined ? { limit: req.limit } : {}),
    ...(req.offset !== undefined ? { offset: req.offset } : {}),
    ...(host.ambientCgFetch ? { fetchImpl: host.ambientCgFetch } : {}),
    ...(signal ? { signal } : {}),
  });
}

export async function fetchAmbientCgPbrOp(
  host: StudioHostOpsContext,
  rawReq: FetchAmbientCgPbrRequest,
): Promise<StudioAssetWriteResult<FetchAmbientCgAssetResult>> {
  const req = FetchAmbientCgPbrRequestSchema.parse(rawReq);
  return runVerifiedAssetWriteOp<FetchAmbientCgAssetResult>(
    host,
    req,
    `Adopt CC0 ambientCG PBR asset ${req.assetId}`,
    async (workspaceDir, signal) => {
      const ops = createRestrictedWorkspaceOps(workspaceDir, { maxFileBytes: 32 * 1024 * 1024 });
      return fetchAmbientCgAsset({
        assetId: req.assetId,
        ...(req.resolution !== undefined ? { resolution: req.resolution } : {}),
        ...(req.format !== undefined ? { format: req.format } : {}),
        ...(req.outputDir !== undefined ? { outputDir: req.outputDir } : {}),
        ...(req.updateManifest !== undefined ? { updateManifest: req.updateManifest } : {}),
        ...(req.writeCredits !== undefined ? { writeCredits: req.writeCredits } : {}),
        ...(req.slotPrefix !== undefined ? { slotPrefix: req.slotPrefix } : {}),
        ops,
        ...(host.ambientCgCacheDir ? { cacheDir: host.ambientCgCacheDir } : {}),
        ...(host.ambientCgFetch ? { fetchImpl: host.ambientCgFetch } : {}),
        signal,
      });
    },
    (fetched, artifact) => {
      for (const [role, relPath] of Object.entries(fetched.workspaceMaps ?? {})) {
        if (!relPath) continue;
        const expectedHash = fetched.sha256s[role as keyof typeof fetched.sha256s];
        const builtEntry = artifact.manifest.files.find((f) => f.path === relPath);
        if (!builtEntry || (expectedHash && builtEntry.sha256Hex !== expectedHash)) {
          throw new Error(`Built artifact missing verified ambientCG asset map ${relPath}`);
        }
      }
      if (fetched.materialJsonPath && !artifact.manifest.files.some((f) => f.path === fetched.materialJsonPath)) {
        throw new Error(`Built artifact missing ambientCG material descriptor ${fetched.materialJsonPath}`);
      }
    },
  );
}

export async function generateProcedural3DPropOp(
  host: StudioHostOpsContext,
  rawReq: GenerateProcedural3DPropRequest,
  turnOpts?: { turnToken?: string },
): Promise<StudioProcedural3DPropResult> {
  const req = GenerateProcedural3DPropRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const propParams = {
    preset: req.preset,
    ...(req.primaryHex !== undefined ? { primaryHex: req.primaryHex } : {}),
    ...(req.accentHex !== undefined ? { accentHex: req.accentHex } : {}),
    ...(req.scale !== undefined ? { scale: req.scale } : {}),
    ...(req.seed !== undefined ? { seed: req.seed } : {}),
  };

  if (!req.adoptIntoProject) {
    return host.trackMaintenanceOp(ctx, async (abortController) => {
      abortController.signal.throwIfAborted();
      const prop = generateProceduralGlbBuffer(propParams);
      return {
        glbDataUrl: `data:model/gltf-binary;base64,${prop.glbBuffer.toString("base64")}`,
        preset: prop.preset,
        primaryHex: prop.primaryHex,
        accentHex: prop.accentHex,
        scale: prop.scale,
        seed: prop.seed,
        bytes: prop.bytes,
        report: prop.report,
      };
    });
  }

  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before adopting procedural 3D prop: ${ctx.repairReason ?? "unknown"}`);
  }
  const { expectedRevision, expectedCasVersion } = req;
  if (expectedRevision === undefined || expectedCasVersion === undefined) {
    throw new Error("Procedural 3D prop adoption requires expectedRevision and expectedCasVersion");
  }
  const outputPath = resolveSafeProcedural3DPropOutputPath(req.outputPath, req.preset);
  const turnToken = req.turnToken ?? turnOpts?.turnToken;

  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const latestProj = ctx.ledger.getProject(ctx.project.projectId);
    if (!latestProj) throw new Error("Project missing from ledger");
    const currentRev = latestProj.pointers.previewRev;
    const currentCas = latestProj.pointers.casVersion;
    if ((currentRev ?? 0) !== expectedRevision) {
      throw new LedgerConflictError(
        `Stale revision before procedural 3D prop adoption (expected rev=${req.expectedRevision}, current rev=${String(currentRev)})`,
      );
    }
    if (currentCas !== expectedCasVersion) {
      throw new LedgerConflictError(
        `Stale CAS version before procedural 3D prop adoption (expected cas=${req.expectedCasVersion}, current cas=${currentCas})`,
      );
    }

    abortController.signal.throwIfAborted();
    const prop = generateProceduralGlbBuffer(propParams);
    const glbHash = sha256Hex(prop.glbBuffer);
    const glbDataUrl = `data:model/gltf-binary;base64,${prop.glbBuffer.toString("base64")}`;

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const preservedSnap =
      (sync && sync.previewRev !== null
        ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev)
        : null) ?? makeInitialEmptySessionSnapshot();
    const summary = `生成程序化 3D 模型 ${outputPath} (${prop.preset}, ${prop.report.triangleCount} tris)`;
    let adoptedSlotPath: string | undefined;

    const propSession: CodingSession = {
      adapterKind: preservedSnap.adapterKind,
      async run(runReq) {
        const ops = createRestrictedWorkspaceOps(runReq.workspaceDir);
        abortController.signal.throwIfAborted();
        const manifestPath = "src/assets.manifest.json";
        let manifest: AssetsManifest | undefined;
        try {
          manifest = AssetsManifestSchema.parse(JSON.parse(await ops.readText(manifestPath)));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        const requestedSlot = manifest?.slots.find((slot) => slot.slotId === req.slotId && slot.kind === "model3d");
        if (req.slotId !== undefined && !requestedSlot) {
          throw new Error(`Slot "${req.slotId}" must identify an existing model3d slot in ${manifestPath}`);
        }

        abortController.signal.throwIfAborted();
        await ops.writeBytes(outputPath, prop.glbBuffer, { maxFileBytes: 16 * 1024 * 1024 });
        if (manifest) {
          const matches = new Set(await findModel3dSlotsAtPath(ops, manifest.slots, outputPath));
          if (requestedSlot) matches.add(requestedSlot);
          if (matches.size > 0) {
            const files = await listTrackedSourceFiles(runReq.workspaceDir, abortController.signal);
            const foldedPath = outputPath.toLowerCase();
            const adoptedPath = files.includes(outputPath)
              ? outputPath
              : files.find((file) => file.toLowerCase() === foldedPath);
            if (!adoptedPath) throw new Error(`Written 3D model "${outputPath}" is missing from tracked source`);
            const engineId = ctx.project.engineId;
            if ((engineId === "phaser-2d" || engineId === "three-3d") && !adoptedPath.startsWith("assets/")) {
              throw new Error(`Model slot path "${adoptedPath}" must be under the engine's served assets/ directory`);
            }
            const provenance = proceduralGlbProvenance(prop);
            const slots = manifest.slots.map((slot) => matches.has(slot)
              ? { ...slot, adoptedPath, adoptedHash: glbHash, provenance }
              : slot);
            await ops.writeText(manifestPath, `${JSON.stringify({ ...manifest, slots }, null, 2)}\n`);
            adoptedSlotPath = adoptedPath;
          }
        }

        return {
          attemptId: runReq.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: summary,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: preservedSnap.provider,
          modelId: preservedSnap.modelId,
          snapshot: preservedSnap,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() {
        return preservedSnap;
      },
      async restore() {},
    };

    const isInitialCreate = expectedRevision === 0;
    const turnResult = await host.runOrchestratedTurn({
      ctx,
      kind: isInitialCreate ? "create" : "edit",
      turnToken,
      abortController,
      sessionOverride: propSession,
      verifyCandidateArtifact: (artifact) => {
        if (adoptedSlotPath === undefined) return;
        const candidateFile = artifact.manifest.files.find((file) => file.path === adoptedSlotPath);
        if (candidateFile?.sha256Hex !== glbHash) {
          throw new Error(`Model slot asset "${adoptedSlotPath}" must be present with the generated bytes in the built candidate artifact`);
        }
      },
      maxAiRepairRounds: 0,
      command: isInitialCreate
        ? {
            commandId: `studio-3d-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision: 0,
            expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "create",
            prompt: summary,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          }
        : {
            commandId: `studio-3d-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision,
            expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "edit",
            prompt: summary,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          },
    });
    return {
      glbDataUrl,
      preset: prop.preset,
      primaryHex: prop.primaryHex,
      accentHex: prop.accentHex,
      scale: prop.scale,
      seed: prop.seed,
      bytes: prop.bytes,
      report: prop.report,
      outputPath: adoptedSlotPath ?? outputPath,
      committed: turnResult.committed,
      ...(turnResult.revision ? { revision: turnResult.revision } : {}),
      ...(turnResult.workspaceSyncPending ? { workspaceSyncPending: true } : {}),
      turnResult,
      ...(turnResult.errorMessage ? { errorMessage: turnResult.errorMessage } : {}),
    };
  });
}

export async function inflateImageTo3DOp(
  host: StudioHostOpsContext,
  rawReq: InflateImageTo3DRequest,
  turnOpts?: { turnToken?: string },
): Promise<StudioInflateImageTo3DResult> {
  const req = InflateImageTo3DRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const safeInputPath = assertSafeRelativePosixPath(req.inputPath);
  const preset = req.preset ?? INFLATE_3D_LIMITS.defaultPreset;
  const inflateConfig: InflateImageTo3DConfig = {
    preset,
    ...(req.widthMeters !== undefined ? { widthMeters: req.widthMeters } : {}),
    ...(req.heightMeters !== undefined ? { heightMeters: req.heightMeters } : {}),
    ...(req.maxTriangles !== undefined ? { maxTriangles: req.maxTriangles } : {}),
    ...(req.profile !== undefined ? { profile: req.profile } : {}),
    ...(req.thicknessMeters !== undefined ? { thicknessMeters: req.thicknessMeters } : {}),
    ...(req.relativeThickness !== undefined ? { relativeThickness: req.relativeThickness } : {}),
    ...(req.back !== undefined ? { back: req.back } : {}),
    ...(req.backColorHex !== undefined ? { backColorHex: req.backColorHex } : {}),
    ...(req.backScale !== undefined ? { backScale: req.backScale } : {}),
    ...(req.orient !== undefined ? { orient: req.orient } : {}),
    ...(req.backgroundMode !== undefined ? { backgroundMode: req.backgroundMode } : {}),
    ...(req.textureSize !== undefined ? { textureSize: req.textureSize } : {}),
    ...(req.name !== undefined ? { name: req.name } : {}),
  };

  if (!req.adoptIntoProject) {
    return host.trackMaintenanceOp(ctx, async (abortController) => {
      abortController.signal.throwIfAborted();
      const ops = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir);
      const imageBytes = await ops.readBytes(safeInputPath, {
        maxFileBytes: MAX_MEDIA_FILE_BYTES,
        signal: abortController.signal,
      });
      const inflated = await inflateImageToGlb(imageBytes, {
        ...inflateConfig,
        signal: abortController.signal,
      });
      return {
        glbDataUrl: `data:model/gltf-binary;base64,${inflated.glbBuffer.toString("base64")}`,
        inputPath: safeInputPath,
        preset: inflated.preset,
        profile: inflated.profile,
        orient: inflated.orient,
        back: inflated.back,
        backScale: inflated.backScale,
        backgroundModeResolved: inflated.backgroundModeResolved,
        dimensionsMeters: inflated.dimensionsMeters,
        triangleCount: inflated.triangleCount,
        vertexCount: inflated.vertexCount,
        bytes: inflated.bytes,
        adoptedHash: sha256Hex(inflated.glbBuffer),
        report: inflated.report,
        intake: inflated.intake,
      };
    });
  }

  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before adopting inflated 3D prop: ${ctx.repairReason ?? "unknown"}`);
  }
  const { expectedRevision, expectedCasVersion } = req;
  if (expectedRevision === undefined || expectedCasVersion === undefined) {
    throw new Error("Inflated 3D prop adoption requires expectedRevision and expectedCasVersion");
  }
  const outputPath = resolveSafeInflate3DOutputPath(req.outputPath, safeInputPath, preset);
  const turnToken = req.turnToken ?? turnOpts?.turnToken;

  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const latestProj = ctx.ledger.getProject(ctx.project.projectId);
    if (!latestProj) throw new Error("Project missing from ledger");
    const currentRev = latestProj.pointers.previewRev;
    const currentCas = latestProj.pointers.casVersion;
    if ((currentRev ?? 0) !== expectedRevision) {
      throw new LedgerConflictError(
        `Stale revision before inflated 3D prop adoption (expected rev=${req.expectedRevision}, current rev=${String(currentRev)})`,
      );
    }
    if (currentCas !== expectedCasVersion) {
      throw new LedgerConflictError(
        `Stale CAS version before inflated 3D prop adoption (expected cas=${req.expectedCasVersion}, current cas=${currentCas})`,
      );
    }

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const preservedSnap =
      (sync && sync.previewRev !== null
        ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev)
        : null) ?? makeInitialEmptySessionSnapshot();

    let inflatedResult: InflateImageTo3DResult | undefined;
    let writtenPath = outputPath;
    let writtenHash = "";
    let writtenSlotId: string | undefined;
    let manifestUpdated = false;
    let glbDataUrl = "";

    const inflateSession: CodingSession = {
      adapterKind: preservedSnap.adapterKind,
      async run(runReq) {
        const ops = createRestrictedWorkspaceOps(runReq.workspaceDir);
        abortController.signal.throwIfAborted();
        const imageBytes = await ops.readBytes(safeInputPath, {
          maxFileBytes: MAX_MEDIA_FILE_BYTES,
          signal: abortController.signal,
        });
        const inputSha256 = sha256Hex(imageBytes);
        const inflated = await inflateImageToGlb(imageBytes, {
          ...inflateConfig,
          signal: abortController.signal,
        });
        const written = await writeInflated3DPropToWorkspace(ops, inflated, {
          outputPath,
          inputPath: safeInputPath,
          inputSha256,
          ...(req.slotId ? { slotId: req.slotId } : {}),
          ...(req.label ? { label: req.label } : {}),
          updateManifest: req.updateManifest,
          signal: abortController.signal,
        });
        inflatedResult = inflated;
        writtenPath = written.outputPath;
        writtenHash = written.adoptedHash;
        writtenSlotId = written.slotId;
        manifestUpdated = written.manifestUpdated;
        glbDataUrl = `data:model/gltf-binary;base64,${inflated.glbBuffer.toString("base64")}`;

        return {
          attemptId: runReq.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: `从 2D 图片 ${safeInputPath} 膨胀生成 3D 道具 ${writtenPath} (${inflated.preset}, ${inflated.triangleCount} tris)`,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: preservedSnap.provider,
          modelId: preservedSnap.modelId,
          snapshot: preservedSnap,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() {
        return preservedSnap;
      },
      async restore() {},
    };

    const isInitialCreate = expectedRevision === 0;
    const summary = `从 2D 图片 ${safeInputPath} 膨胀生成 3D 道具 ${outputPath} (${preset})`;
    const turnResult = await host.runOrchestratedTurn({
      ctx,
      kind: isInitialCreate ? "create" : "edit",
      turnToken,
      abortController,
      sessionOverride: inflateSession,
      verifyCandidateArtifact: (artifact) => {
        if (!writtenHash) return;
        const candidateFile = artifact.manifest.files.find((file) => file.path === writtenPath);
        if (candidateFile?.sha256Hex !== writtenHash) {
          throw new Error(`Inflated 3D model "${writtenPath}" must be present with the generated bytes in the built candidate artifact`);
        }
      },
      maxAiRepairRounds: 0,
      command: isInitialCreate
        ? {
            commandId: `studio-inflate-3d-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision: 0,
            expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "create",
            prompt: summary,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          }
        : {
            commandId: `studio-inflate-3d-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision,
            expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "edit",
            prompt: summary,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          },
    });
    if (!inflatedResult) {
      throw new Error(turnResult.errorMessage ?? "Inflated 3D prop session did not produce an artifact");
    }
    return {
      glbDataUrl,
      inputPath: safeInputPath,
      preset: inflatedResult.preset,
      profile: inflatedResult.profile,
      orient: inflatedResult.orient,
      back: inflatedResult.back,
      backScale: inflatedResult.backScale,
      backgroundModeResolved: inflatedResult.backgroundModeResolved,
      dimensionsMeters: inflatedResult.dimensionsMeters,
      triangleCount: inflatedResult.triangleCount,
      vertexCount: inflatedResult.vertexCount,
      bytes: inflatedResult.bytes,
      adoptedHash: writtenHash,
      report: inflatedResult.report,
      intake: inflatedResult.intake,
      outputPath: writtenPath,
      ...(writtenSlotId ? { slotId: writtenSlotId } : {}),
      manifestUpdated,
      committed: turnResult.committed,
      ...(turnResult.revision ? { revision: turnResult.revision } : {}),
      ...(turnResult.workspaceSyncPending ? { workspaceSyncPending: true } : {}),
      turnResult,
      ...(turnResult.errorMessage ? { errorMessage: turnResult.errorMessage } : {}),
    };
  });
}

async function readAssetGenerationReferencesOp(
  ctx: OpenProjectSession,
  sourceReference: AssetGenerationInput["sourceReference"],
  explicitReference: string | null,
  expectedDigest: string | null,
): Promise<MediaReferenceImage[]> {
  let bytes: Buffer | null = explicitReference ? Buffer.from(explicitReference, "base64") : null;
  if (sourceReference) {
    const originalSource = await ctx.store.openSourceSnapshot(sourceReference.sourceRev);
    bytes = await originalSource.readFile(sourceReference.path, MAX_LOCAL_IMPORT_BYTES);
  }
  if ((bytes ? sha256Hex(bytes) : null) !== expectedDigest) {
    throw new Error("Original image reference no longer matches the registered generation input");
  }
  if (!bytes) return [];
  const { mediaType } = probeImageBytes(bytes);
  return [{ role: "edit-source", mediaType, bytesBase64: bytes.toString("base64") }];
}

async function commitGeneratedSlotCandidateOp(
  host: StudioHostOpsContext,
  params: {
    ctx: OpenProjectSession;
    req: Pick<GenerateAndAdoptAssetRequest, "slotId" | "expectedRevision" | "expectedCasVersion" | "promoteToRevision">;
    candidate: AssetCandidate;
    logicalFingerprint: string;
    turnToken: string | undefined;
    abortController: AbortController;
    workerEpoch: number;
  },
): Promise<SessionAssetAdoptionOutcome> {
  const { ctx, req, candidate, turnToken, abortController, workerEpoch, logicalFingerprint } = params;
  const projectId = ctx.project.projectId;
  const { providerAccountId, idempotencyKey, candidateId, provider, model } = candidate;
  const adoptCommandBase = `studio-genadopt-${sha256Hex(`${projectId}:${providerAccountId}:${idempotencyKey}`).slice(0, 24)}`;
  const commandId = ctx.ledger.getAttemptByCommandId(adoptCommandBase)
    ? `${adoptCommandBase}-r${randomUUID().slice(0, 8)}`
    : adoptCommandBase;

  const eligible = resolveEligibleSessionAssetSlot(host, req.slotId, req.expectedRevision);
  if (req.promoteToRevision === false && !eligible) {
    throw new Error("Asset preview requires a declared slot in the active CreatorSession");
  }
  let res: SessionAssetAdoptionOutcome;
  if (eligible) {
    if (!candidate.localPath || path.dirname(candidate.localPath) !== ctx.store.candidatesDir || !candidate.contentHash) {
      throw new Error(`Verified asset candidate "${candidateId}" has no valid local payload`);
    }
    const bytes = await createRestrictedWorkspaceOps(ctx.store.candidatesDir).readBytes(
      path.basename(candidate.localPath),
      { maxFileBytes: MAX_LOCAL_IMPORT_BYTES, signal: abortController.signal },
    );
    if (sha256Hex(bytes) !== candidate.contentHash.toLowerCase()) {
      throw new Error(`Candidate "${candidateId}" SHA-256 verification failed on disk`);
    }
    const baselineSourceRev =
      ctx.ledger.getRevision(projectId, req.expectedRevision)?.sourceRev ??
      host.resolveCurrentSourceRev(ctx).sourceRev;
    const { adoptedPath } = await prepareVerifiedRasterSlotTarget({
      ctx,
      baselineSourceRev,
      slotId: req.slotId,
      declaredSlot: eligible.declaredSlot,
      bytes,
    });
    res = await adoptAndPromoteViaCreatorSessionOp({
      host,
      ctx,
      eligible,
      expectedRevision: req.expectedRevision,
      expectedCasVersion: req.expectedCasVersion,
      turnToken,
      abortController,
      commandId,
      ...(req.promoteToRevision !== undefined ? { promoteToRevision: req.promoteToRevision } : {}),
      label: `采用生成贴图 ${req.slotId}`,
      adoptRequest: {
        projectId,
        projectSessionId: ctx.projectSessionId,
        slotId: req.slotId,
        candidateId,
        adoptedPath,
        source: "inspector",
        label: `采用生成贴图 ${req.slotId}`,
      },
      adoptViaSession: (adoptReq, sig) => adoptVerifiedAssetToSessionOp(host, adoptReq, sig),
    });
    if (req.promoteToRevision === false || res.sessionAdoption?.result.status !== "accepted") {
      return res;
    }
  } else {
    res = await host.runOrchestratedTurn({
      ctx, kind: "adopt_asset", turnToken, abortController,
      command: {
        commandId,
        projectId,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch,
        kind: "adopt_asset",
        adoptAsset: { slotId: req.slotId, candidateId },
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    });
    if (res.committed && !res.workspaceSyncPending) {
      await recordCommittedSlotIntoMediaContext(host, ctx, req.slotId, candidate, "generated");
    }
  }

  ctx.ledger.recordAssetOpCompletion({
    projectId, providerAccountId, idempotencyKey, logicalFingerprint,
    slotId: req.slotId, candidateId, provider, model, costUsd: candidate.costUsd ?? 0,
    costEntry: {
      entryId: randomUUID(),
      projectId,
      attemptId: res.attemptId,
      category: "image",
      provider,
      model,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: candidate.costUsd ?? 0,
      succeeded: res.committed,
      createdAt: new Date().toISOString(),
    },
    completedResultJson: res.committed ? JSON.stringify(res) : null,
  });
  return res;
}

export async function generateAndAdoptAssetOp(
  host: StudioHostOpsContext,
  rawReq: GenerateAndAdoptAssetRequest,
  turnOpts?: { turnToken?: string },
): Promise<TurnExecutionResult & { candidateId: string; idempotencyKey: string; previewDataUrl?: string }> {
  const req = GenerateAndAdoptAssetRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before generating asset: ${ctx.repairReason ?? "unknown"}`);
  }
  if ("previewCandidateId" in req) {
    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const pin = host.imagePreviewCandidates.get(req.previewCandidateId);
      if (!pin || pin.expiresAt <= Date.now() || pin.projectSessionId !== ctx.projectSessionId ||
          pin.expectedRevision !== req.expectedRevision || pin.expectedCasVersion !== req.expectedCasVersion) {
        throw new LedgerConflictError("贴图候选已过期或项目版本已变更，请重新生成");
      }
      const candidate = ctx.ledger.getAssetCandidate(req.previewCandidateId);
      if (!candidate || candidate.projectId !== ctx.project.projectId || candidate.slotId !== req.slotId ||
          candidate.status !== "ready") {
        throw new Error("贴图候选不属于这个素材槽，或已不可用");
      }
      const op = ctx.ledger.getAssetGenerationOp(ctx.project.projectId, candidate.providerAccountId, candidate.idempotencyKey);
      const project = ctx.ledger.getProject(ctx.project.projectId);
      if (!project || op?.candidateId !== candidate.candidateId) throw new Error("找不到贴图生成记录");
      const result = await commitGeneratedSlotCandidateOp(host, {
        ctx, req, candidate, turnToken, abortController,
        logicalFingerprint: op.logicalFingerprint,
        workerEpoch: project.pointers.workerEpoch,
      });
      if (result.committed) host.imagePreviewCandidates.delete(candidate.candidateId);
      return { ...result, candidateId: candidate.candidateId, idempotencyKey: candidate.idempotencyKey };
    });
  }
  if (!host.mediaProviderFactory) {
    throw new Error("未配置生图引擎：请先在「设置 → 服务商」连接支持图片能力的服务商，即可一键生成游戏贴图。");
  }
  const proj = ctx.ledger.getProject(ctx.project.projectId);
  if (!proj) throw new Error("Project missing from ledger");

  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  const idempotencyKey = req.idempotencyKey ?? `gen-${randomUUID().slice(0, 12)}`;
  let candidateId = "";
  let previewDataUrl: string | undefined;

  const turnRes = await host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const { signal } = abortController;
    const handle = await host.mediaProviderFactory!({ turnToken, projectId: ctx.project.projectId });
    if (!handle) {
      throw new Error("当前未启用生图引擎：请先在「设置 → 服务商」连接支持图片能力的服务商。");
    }
    signal.throwIfAborted();

    const explicitRefClean = req.referenceImageBase64
      ? req.referenceImageBase64.trim().replace(/^data:image\/(?:png|jpeg|webp);base64,/i, "")
      : null;
    const explicitRefHash = explicitRefClean ? sha256Hex(Buffer.from(explicitRefClean, "base64")) : null;
    const logicalFingerprint = sha256Hex(
      JSON.stringify({
        projectId: ctx.project.projectId,
        slotId: req.slotId,
        prompt: req.prompt,
        ...(req.providerId ? { providerId: req.providerId } : {}),
        ...(req.modelId ? { modelId: req.modelId } : {}),
        useCurrentSlotAsReference: req.useCurrentSlotAsReference,
        explicitRefHash,
        ...(req.previewOnly ? {
          previewOnly: true,
          expectedRevision: req.expectedRevision,
          expectedCasVersion: req.expectedCasVersion,
        } : {}),
      }),
    );

    const adoptCommandBase = `studio-genadopt-${sha256Hex(
      `${ctx.project.projectId}:${handle.providerAccountId}:${idempotencyKey}`,
    ).slice(0, 24)}`;

    // 1. Check persisted idempotent operation record BEFORE calling external provider or re-reading mutated slot!
    const existingOp = ctx.ledger.getAssetGenerationOp(
      ctx.project.projectId,
      handle.providerAccountId,
      idempotencyKey,
    );
    if (existingOp) {
      if (existingOp.logicalFingerprint !== logicalFingerprint) {
        throw new CommandPayloadMismatchError(
          `Asset generation idempotencyKey "${idempotencyKey}" already registered with different payload fingerprint`,
        );
      }
      if (existingOp.completedResultJson && existingOp.candidateId) {
        candidateId = existingOp.candidateId;
        return JSON.parse(existingOp.completedResultJson) as TurnExecutionResult;
      }
    }

    // 1b. Crash-recovery guard: backfill cost_ledger + completed_result_json if adopt already committed.
    const priorCommittedAdopt = ctx.ledger.getCommittedAttemptByCommandBase(
      ctx.project.projectId,
      adoptCommandBase,
    );
    if (priorCommittedAdopt && priorCommittedAdopt.committedRevision !== undefined) {
      const rev = ctx.ledger.getRevision(ctx.project.projectId, priorCommittedAdopt.committedRevision);
      const cand =
        (existingOp?.candidateId ? ctx.ledger.getAssetCandidate(existingOp.candidateId) : null) ??
        ctx.ledger.getAssetCandidateByKey(
          ctx.project.projectId,
          handle.providerAccountId,
          idempotencyKey,
        );
      candidateId = cand?.candidateId ?? existingOp?.candidateId ?? "";
      const recoveredRes: TurnExecutionResult = {
        attemptId: priorCommittedAdopt.attemptId,
        committed: true,
        replayed: true,
        keptRevision: priorCommittedAdopt.committedRevision,
        ...(rev ? { revision: rev } : {}),
      };
      if (candidateId) {
        const recoveredProvider = cand?.provider ?? existingOp?.provider ?? handle.provider.id;
        const recoveredModel = cand?.model ?? existingOp?.model ?? handle.modelName;
        ctx.ledger.recordAssetOpCompletion({
          projectId: ctx.project.projectId,
          providerAccountId: handle.providerAccountId,
          idempotencyKey,
          logicalFingerprint,
          slotId: req.slotId,
          candidateId,
          provider: recoveredProvider,
          model: recoveredModel,
          costUsd: existingOp?.costUsd ?? cand?.costUsd ?? 0,
          costEntry: {
            entryId: randomUUID(),
            projectId: ctx.project.projectId,
            attemptId: priorCommittedAdopt.attemptId,
            category: "image",
            provider: recoveredProvider,
            model: recoveredModel,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: existingOp?.costUsd ?? cand?.costUsd ?? 0,
            succeeded: true,
            createdAt: new Date().toISOString(),
          },
          completedResultJson: JSON.stringify(recoveredRes),
        });
      }
      return recoveredRes;
    }

    // 2. Pre-validate CAS version, expected revision, and target slot BEFORE invoking any billed provider!
    const latestProj = ctx.ledger.getProject(ctx.project.projectId);
    if (!latestProj) throw new Error("Project missing from ledger");
    if (
      latestProj.pointers.previewRev !== req.expectedRevision ||
      latestProj.pointers.casVersion !== req.expectedCasVersion
    ) {
      throw new LedgerConflictError(
        `Stale revision/CAS before asset generation (expected rev=${req.expectedRevision}/cas=${req.expectedCasVersion}, current rev=${String(latestProj.pointers.previewRev)}/cas=${latestProj.pointers.casVersion})`,
      );
    }
    const { sourceRev } = host.resolveCurrentSourceRev(ctx);
    if (req.previewOnly) await host.verifyActiveWorkspace(ctx, sourceRev, signal);
    const source = await ctx.store.openSourceSnapshot(sourceRev);
    const manifestData = await source.readFile("src/assets.manifest.json", 16 * 1024 * 1024);
    const slot = manifestData && AssetsManifestSchema.parse(JSON.parse(manifestData.toString("utf8")))
      .slots.find((s) => s.slotId === req.slotId);
    if (!slot) {
      throw new Error(`Unknown asset slot "${req.slotId}" in src/assets.manifest.json`);
    }

    // 3. Reuse existing ready candidate if already generated for this idempotencyKey, else generate once!
    const opKey = {
      projectId: ctx.project.projectId,
      providerAccountId: handle.providerAccountId,
      idempotencyKey,
    };
    let candidate = existingOp ? ctx.ledger.getAssetCandidateByKey(
      opKey.projectId, opKey.providerAccountId, opKey.idempotencyKey,
    ) : null;
    if (!candidate || candidate.status !== "ready") {
      let op = existingOp;
      const recoverOnlyFingerprint = candidate && !op?.generationInput ? candidate.requestFingerprint : undefined;
      const slotAspectRatio = inferSlotAspectRatio(slot);
      const slotTransparentBackground = slot.kind !== "poster" && slot.kind !== "background";
      if (!op?.generationInput && !recoverOnlyFingerprint) {
        const constraints = await readDesignConstraintsFromSourceRev(ctx.store, sourceRev);
        const sourceReference = !explicitRefClean && req.useCurrentSlotAsReference && slot.adoptedPath
          ? { sourceRev, path: slot.adoptedPath }
          : undefined;
        const referenceDigest = sourceReference
          ? source.files.find((file) => file.path === sourceReference.path)?.sha256Hex
          : explicitRefHash;
        if (referenceDigest === undefined) throw new Error("Slot reference is missing from the committed source");
        signal.throwIfAborted();
        ctx.ledger.upsertAssetGenerationOp({
          ...opKey,
          logicalFingerprint,
          slotId: req.slotId,
          referenceDigest,
          generationInput: {
            effectivePrompt: buildSlotImagePrompt({
              basePrompt: req.prompt,
              slot,
              constraints,
              projectName: ctx.project.name,
            }),
            provider: handle.provider.id,
            model: handle.modelName,
            aspectRatio: slotAspectRatio,
            transparentBackground: slotTransparentBackground,
            ...(req.previewOnly ? { previewOnly: true } : {}),
            ...(sourceReference ? { sourceReference } : {}),
          },
          provider: handle.provider.id,
          model: handle.modelName,
        });
        op = ctx.ledger.getAssetGenerationOp(opKey.projectId, opKey.providerAccountId, opKey.idempotencyKey);
      }
      const input = op?.generationInput;
      if (!input && !recoverOnlyFingerprint) throw new Error("Missing registered image generation input");
      if (input && input.provider !== handle.provider.id) {
        throw new Error(`Resume this image job with its original provider (${input.provider})`);
      }
      const references = input ? await readAssetGenerationReferencesOp(
        ctx, input.sourceReference, explicitRefClean, op!.referenceDigest,
      ) : [];
      signal.throwIfAborted();
      candidate = await generateCandidateAsset({
        projectId: opKey.projectId,
        provider: handle.provider,
        modelName: input?.model ?? handle.modelName,
        request: {
          slotId: req.slotId,
          prompt: input?.effectivePrompt ?? req.prompt,
          ...(req.providerId ? { providerId: req.providerId } : {}),
          ...(req.modelId ? { modelId: req.modelId } : {}),
          aspectRatio: input?.aspectRatio ?? slotAspectRatio,
          transparentBackground: input?.transparentBackground ?? slotTransparentBackground,
          references,
          providerAccountId: handle.providerAccountId,
          idempotencyKey,
        },
        ledger: ctx.ledger,
        store: ctx.store,
        signal,
        ...(recoverOnlyFingerprint ? { recoverOnlyFingerprint } : {}),
      });
      signal.throwIfAborted();
      if (candidate.status !== "ready") {
        throw new Error(candidate.errorMessage ?? `Asset generation ended with status="${candidate.status}"`);
      }
      ctx.ledger.upsertAssetGenerationOp({
        ...opKey,
        logicalFingerprint,
        slotId: req.slotId,
        candidateId: candidate.candidateId,
        provider: candidate.provider,
        model: candidate.model,
        costUsd: candidate.costUsd ?? 0,
      });
    }
    candidateId = candidate.candidateId;
    if (req.previewOnly) {
      const current = ctx.ledger.getProject(ctx.project.projectId);
      if (current?.pointers.previewRev !== req.expectedRevision || current.pointers.casVersion !== req.expectedCasVersion) {
        throw new LedgerConflictError("生成期间项目版本已变更，请在当前版本重新生成贴图");
      }
      if (!candidate.localPath || path.dirname(candidate.localPath) !== ctx.store.candidatesDir) {
        throw new Error("贴图候选路径无效");
      }
      const bytes = await createRestrictedWorkspaceOps(ctx.store.candidatesDir).readBytes(path.basename(candidate.localPath), {
        maxFileBytes: MAX_LOCAL_IMPORT_BYTES, signal,
      });
      if (sha256Hex(bytes) !== candidate.contentHash) throw new Error("贴图候选内容校验失败");
      const { mediaType } = probeImageBytes(bytes);
      previewDataUrl = `data:${mediaType};base64,${bytes.toString("base64")}`;
      const now = Date.now();
      for (const [id, pin] of host.imagePreviewCandidates) {
        if (pin.expiresAt <= now) host.imagePreviewCandidates.delete(id);
      }
      host.imagePreviewCandidates.delete(candidateId);
      host.imagePreviewCandidates.set(candidateId, {
        projectSessionId: ctx.projectSessionId, expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion, expiresAt: now + IMAGE_PREVIEW_TTL_MS,
      });
      while (host.imagePreviewCandidates.size > MAX_IMAGE_PREVIEW_CANDIDATES) {
        host.imagePreviewCandidates.delete(host.imagePreviewCandidates.keys().next().value!);
      }
      return { attemptId: candidateId, committed: false, keptRevision: req.expectedRevision };
    }
    return commitGeneratedSlotCandidateOp(host, {
      ctx, req, candidate, turnToken, abortController, logicalFingerprint,
      workerEpoch: latestProj.pointers.workerEpoch,
    });
  });

  return { ...turnRes, candidateId, idempotencyKey, ...(previewDataUrl ? { previewDataUrl } : {}) };
}

export async function adoptInlineGeneratedImageOp(
  host: StudioHostOpsContext,
  rawReq: AdoptInlineGeneratedImageRequest,
  turnOpts?: { turnToken?: string },
): Promise<SessionAssetAdoptionOutcome> {
  const req = AdoptInlineGeneratedImageRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before adopting image: ${ctx.repairReason ?? "unknown"}`);
  }
  const proj = ctx.ledger.getProject(ctx.project.projectId);
  if (!proj) throw new Error("Project missing from ledger");

  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  const eligible = resolveEligibleSessionAssetSlot(host, req.slotId, req.expectedRevision);
  if (req.promoteToRevision === false && !eligible) {
    throw new Error("Asset preview requires a declared slot in the active CreatorSession");
  }
  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const { signal } = abortController;
    const cleanB64 = req.dataBase64.trim().replace(/^data:image\/(?:png|jpeg|webp);base64,/i, "");
    const bytes = Buffer.from(cleanB64, "base64");
    if (bytes.length <= 0 || bytes.length > MAX_LOCAL_IMPORT_BYTES) {
      throw new Error(`Generated image size (${bytes.length}B) outside allowed 1B..${MAX_LOCAL_IMPORT_BYTES}B`);
    }
    signal.throwIfAborted();
    const verified = host.verifiedInlineImages.get(sha256Hex(bytes));
    if (!verified) {
      throw new Error(
        "Inline image digest was not produced by a verified AI turn in this session; use local asset import for user-supplied files",
      );
    }
    const candidate = await importLocalCandidateAsset({
      projectId: ctx.project.projectId,
      slotId: req.slotId,
      bytes,
      provenanceSource: {
        providerAccountId: "codex-inline",
        provider: verified.provider,
        model: verified.model,
      },
      ledger: ctx.ledger,
      store: ctx.store,
    });
    signal.throwIfAborted();

    if (eligible) {
      const latestProj = ctx.ledger.getProject(ctx.project.projectId);
      if (!latestProj) throw new Error("Project missing from ledger");
      if (
        latestProj.pointers.previewRev !== req.expectedRevision ||
        latestProj.pointers.casVersion !== req.expectedCasVersion
      ) {
        throw new LedgerConflictError(
          `Stale revision/CAS before asset adoption (expected rev=${req.expectedRevision}/cas=${req.expectedCasVersion}, current rev=${String(latestProj.pointers.previewRev)}/cas=${latestProj.pointers.casVersion})`,
        );
      }
      const baselineSourceRev =
        ctx.ledger.getRevision(ctx.project.projectId, req.expectedRevision)?.sourceRev ??
        host.resolveCurrentSourceRev(ctx).sourceRev;
      const { adoptedPath } = await prepareVerifiedRasterSlotTarget({
        ctx,
        baselineSourceRev,
        slotId: req.slotId,
        declaredSlot: eligible.declaredSlot,
        bytes,
      });
      return adoptAndPromoteViaCreatorSessionOp({
        host,
        ctx,
        eligible,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        turnToken,
        abortController,
        ...(req.promoteToRevision !== undefined ? { promoteToRevision: req.promoteToRevision } : {}),
        label: `采用对话生成贴图 ${req.slotId}`,
        adoptRequest: {
          projectId: ctx.project.projectId,
          projectSessionId: ctx.projectSessionId,
          slotId: req.slotId,
          candidateId: candidate.candidateId,
          adoptedPath,
          source: "chat",
          label: `采用对话生成贴图 ${req.slotId}`,
        },
        adoptViaSession: (adoptReq, sig) => adoptVerifiedAssetToSessionOp(host, adoptReq, sig),
      });
    }

    const res = await host.runOrchestratedTurn({
      ctx,
      kind: "adopt_asset",
      turnToken,
      abortController,
      command: {
        commandId: `studio-inline-adopt-${randomUUID().slice(0, 8)}`,
        projectId: ctx.project.projectId,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch: proj.pointers.workerEpoch,
        kind: "adopt_asset",
        adoptAsset: {
          slotId: req.slotId,
          candidateId: candidate.candidateId,
        },
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    });
    if (res.committed && !res.workspaceSyncPending) {
      await recordCommittedSlotIntoMediaContext(host, ctx, req.slotId, candidate, "generated");
    }
    return res;
  });
}

function inferMediaTypeFromPath(filePath: string): string {
  switch (path.posix.extname(filePath).toLowerCase()) {
    case ".webp":
      return "image/webp";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".svg":
      return "image/svg+xml";
    case ".glb":
      return "model/gltf-binary";
    case ".wav":
      return "audio/wav";
    case ".mp3":
      return "audio/mpeg";
    case ".ogg":
      return "audio/ogg";
    case ".flac":
      return "audio/flac";
    case ".m4a":
      return "audio/mp4";
    default:
      return "image/png";
  }
}

async function recordCommittedSlotIntoMediaContext(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  slotId: string,
  candidate: AssetCandidate,
  provenanceSource: "user-upload" | "generated",
): Promise<void> {
  const mediaContext = host.getMediaContext?.();
  if (!mediaContext || mediaContext.projectId !== ctx.project.projectId) return;
  try {
    const manifestRaw = await createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir).readText("src/assets.manifest.json");
    const manifest = AssetsManifestSchema.safeParse(JSON.parse(manifestRaw));
    const slot = manifest.success ? manifest.data.slots.find((s) => s.slotId === slotId) : undefined;
    if (!slot || !candidate.contentHash) return;
    if (provenanceSource === "generated") {
      mediaContext.recordCompletedMediaJob({
        kind: slot.kind === "model3d" ? "model3d" : slot.kind === "audio" ? "sfx" : "image",
        providerId: candidate.provider,
        providerAccountId: candidate.providerAccountId,
        model: candidate.model,
        idempotencyKey: candidate.idempotencyKey,
        requestFingerprint: sha256Hex(`${candidate.projectId}:${candidate.slotId}:${candidate.idempotencyKey}:${candidate.contentHash}`),
        contentHash: candidate.contentHash,
        mediaType: inferMediaTypeFromPath(slot.adoptedPath),
        ...(candidate.localPath ? { localPath: candidate.localPath } : {}),
        outputPath: slot.adoptedPath,
        ...(candidate.costUsd !== undefined ? { costUsd: candidate.costUsd } : {}),
      });
    } else {
      mediaContext.registerIntakeRecord({
        assetId: candidate.candidateId,
        projectId: ctx.project.projectId,
        slotId,
        adoptedPath: slot.adoptedPath,
        contentHash: candidate.contentHash,
      });
    }
  } catch {
    // Best-effort provenance mirror; never fail an already-committed revision.
  }
}

export { produceUiSkinOp } from "./ui-skin-ops.js";
export type { AdoptVerifiedAssetToSessionRequest } from "../rpc.js";

/**
 * Production media adoption path wired directly into `CreatorSession.dispatchVerifiedAssetAdoption`:
 * - Validates and stages verified bytes (local file, completed `MediaJobJournal` job, or ready ledger `AssetCandidate`)
 *   into `.pressmake/staged-assets/<sha256>/<adoptedPath>` without dirtying the sealed live workspace.
 * - Verifies via the project's injected `createMediaJobAndIntakeAssetVerifier`, pushes a real undoable
 *   history entry on `CreatorSession`, and promotes cleanly into CAS via `createCreatorCheckpoint({ promoteToRevision: true })`.
 */
export async function adoptVerifiedAssetToSessionOp(
  host: StudioHostOpsContext,
  rawReq: AdoptVerifiedAssetToSessionRequest,
  signal?: AbortSignal,
): Promise<DispatchEditCommandResponse & { readonly assetId: string; readonly adoptedPath: string; readonly contentHash: string }> {
  const req = AdoptVerifiedAssetToSessionRequestSchema.parse(rawReq);
  signal?.throwIfAborted();
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (host.refreshBusyFlag(ctx)) throw new Error("The active project is busy in another process");
  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before adopting asset: ${ctx.repairReason ?? "unknown"}`);
  }
  const session = host.getCreatorSession?.();
  if (!session || session.isClosed()) {
    throw new Error("No active CreatorSession is currently open");
  }
  const mediaContext = host.getMediaContext?.();
  if (!mediaContext) {
    throw new Error("Media adoption verifier context is unavailable for the active project");
  }

  const snap = session.getSnapshot();
  const declaredSlot = snap.documentView.assetSlots.find((s) => s.slotId === req.slotId);
  if (declaredSlot) {
    const baselineSourceRev = host.resolveCurrentSourceRev(ctx).sourceRev;
    await stageBaselineSlotBytesForUndo({
      ctx,
      mediaContext,
      baselineSourceRev,
      declaredSlot,
      ...(signal ? { signal } : {}),
    });
  }
  const operationId = req.operationId ?? `adopt-slot-${req.slotId}-${randomUUID().slice(0, 8)}`;
  const expectedDocumentRevision = req.expectedDocumentRevision ?? snap.documentRevision;
  const projectSessionEpoch = req.projectSessionEpoch ?? snap.projectSessionEpoch;
  const applyPolicy = req.applyPolicy ?? "live";
  const source = req.source ?? "inspector";
  const defaultTargetPath = assertSafeRelativePosixPath(
    (req.adoptedPath ?? declaredSlot?.adoptedPath ?? `assets/${req.slotId}.bin`).replace(/^\.\//, ""),
  );
  const checkDestination = (target: string) => {
    if (!target.startsWith("assets/")) throw new Error("Asset slot destinations must be under assets/");
    if (snap.documentView.assetSlots.some((item) => item.slotId !== req.slotId &&
      item.adoptedPath.replace(/^\.\//, "").toLowerCase() === target.toLowerCase())) {
      throw new Error("Asset destination is used by another slot");
    }
  };
  checkDestination(defaultTargetPath);
  const prepareBytes = async (bytes: Buffer, targetPath: string): Promise<{
    bytes: Buffer;
    contract?: ActorContractFile | null;
  }> => {
    signal?.throwIfAborted();
    if (!declaredSlot) return { bytes };
    checkDestination(targetPath);
    if (declaredSlot.kind === "model3d") {
      if (!/\.glb$/i.test(targetPath)) throw new Error("A 3D asset slot requires a GLB destination");
      const old = await mediaContext.readVerifiedSlotBytes(declaredSlot.adoptedPath, declaredSlot.adoptedHash);
      const previousContract = await mediaContext.getStagedActorContract(declaredSlot.adoptedPath, declaredSlot.adoptedHash);
      return adaptLocalModelForSlotIfNeeded({
        slot: { ...declaredSlot, adoptedPath: targetPath },
        beforeBytes: old,
        afterBytes: bytes,
        maxFileBytes: MAX_LOCAL_IMPORT_BYTES,
        previousContract,
        signal,
      });
    } else if (["sprite", "spritesheet", "background", "poster"].includes(declaredSlot.kind)) {
      if (probeImageBytes(bytes).mediaType !== inferMediaTypeFromPath(targetPath)) {
        throw new Error("Verified image format does not match the destination extension");
      }
    } else if (declaredSlot.kind === "audio") {
      const extension = path.posix.extname(targetPath).toLowerCase();
      const info = probeAudioAsset(bytes);
      const matching = extension === ".wav" ? hasWavChunks(bytes) : extension === ".mp3" ? hasMp3Header(bytes)
        : info && AUDIO_ASSET_EXTENSIONS[info.mediaType] === extension;
      if (!matching) {
        throw new Error("Verified audio format does not match the destination extension");
      }
    } else {
      throw new Error(`Verified adoption is unsupported for slot kind or media format: ${declaredSlot.kind}`);
    }
    signal?.throwIfAborted();
    return { bytes };
  };

  if (req.mediaJobId) {
    const job = mediaContext.mediaJobJournal.getJob(req.mediaJobId);
    const effectivePath = job?.collectionOptions?.outputPath
      ? assertSafeRelativePosixPath(job.collectionOptions.outputPath.replace(/^\.\//, ""))
      : defaultTargetPath;
    const expectedHash = job?.contentHash?.toLowerCase() ?? "0".repeat(64);
    let contentHash = expectedHash;
    let assetId = req.mediaJobId;
    let verificationSource: "media_job_journal" | "asset_service_intake" = "media_job_journal";
    checkDestination(effectivePath);
    if (declaredSlot && job && job.projectId === ctx.project.projectId && job.status === "completed" && job.contentHash) {
      const bytes = await mediaContext.readVerifiedSlotBytes(effectivePath, expectedHash).catch(async (error) => {
        if (!job.localPath) throw error;
        return readRegularFileBounded(path.resolve(job.localPath), MAX_LOCAL_IMPORT_BYTES, signal);
      });
      if (sha256Hex(bytes) !== expectedHash) throw new Error("Media job asset SHA-256 does not match its receipt");
      if (declaredSlot.kind === "model3d" && job.kind !== "model3d") throw new Error("请选择一个已生成的 3D 模型");
      const prepared = await prepareBytes(bytes, effectivePath);
      contentHash = sha256Hex(prepared.bytes);
      if (job.localPath || prepared.contract !== undefined) {
        await mediaContext.stageVerifiedAssetBytes(effectivePath, prepared.bytes, {
          source: "generated",
          provider: job.providerId,
          model: job.model,
        }, prepared.contract);
      }
      if (contentHash !== expectedHash) {
        // The provider receipt identifies the original bytes. Register the verified local derivative on its own.
        assetId = `intake-model-${randomUUID().slice(0, 12)}`;
        verificationSource = "asset_service_intake";
        mediaContext.registerIntakeRecord({ assetId, projectId: ctx.project.projectId, slotId: req.slotId,
          adoptedPath: effectivePath, contentHash });
      }
    }
    signal?.throwIfAborted();
    const response = await session.dispatchVerifiedAssetAdoption({
      operationId,
      projectSessionEpoch,
      expectedDocumentRevision,
      slotId: req.slotId,
      ...(req.entityId ? { entityId: req.entityId } : {}),
      assetId,
      adoptedPath: effectivePath,
      contentHash,
      verificationSource,
      applyPolicy,
      source,
      ...(req.label ? { label: req.label } : {}),
    });
    return { ...response, assetId, adoptedPath: effectivePath, contentHash };
  }

  if (req.sourceFilePath) {
    const rawBytes = declaredSlot ? await readRegularFileBounded(path.resolve(req.sourceFilePath), MAX_LOCAL_IMPORT_BYTES, signal) : Buffer.alloc(0);
    const { bytes, contract } = await prepareBytes(rawBytes, defaultTargetPath);
    const contentHash = sha256Hex(bytes);
    const assetId = `intake-local-${randomUUID().slice(0, 12)}`;
    if (declaredSlot) {
      await mediaContext.stageVerifiedAssetBytes(defaultTargetPath, bytes, {
        source: "user-upload",
        license: declaredSlot.kind === "model3d" ? "Unspecified; user-supplied model" : "user-supplied",
      }, contract);
      mediaContext.registerIntakeRecord({
        assetId,
        projectId: ctx.project.projectId,
        slotId: req.slotId,
        adoptedPath: defaultTargetPath,
        contentHash,
      });
    }
    signal?.throwIfAborted();
    const response = await session.dispatchVerifiedAssetAdoption({
      operationId,
      projectSessionEpoch,
      expectedDocumentRevision,
      slotId: req.slotId,
      ...(req.entityId ? { entityId: req.entityId } : {}),
      assetId,
      adoptedPath: defaultTargetPath,
      contentHash,
      verificationSource: "asset_service_intake",
      applyPolicy,
      source,
      ...(req.label ? { label: req.label } : {}),
    });
    return { ...response, assetId, adoptedPath: defaultTargetPath, contentHash };
  }

  const candidateId = req.candidateId!;
  const candidate = ctx.ledger.getAssetCandidate(candidateId);
  if (
    !candidate ||
    candidate.projectId !== ctx.project.projectId ||
    candidate.slotId !== req.slotId ||
    candidate.status !== "ready" ||
    !candidate.localPath ||
    path.dirname(candidate.localPath) !== ctx.store.candidatesDir ||
    !candidate.contentHash
  ) {
    throw new Error(`Verified asset candidate "${candidateId}" is unavailable for slot "${req.slotId}"`);
  }
  const originalBytes = await createRestrictedWorkspaceOps(ctx.store.candidatesDir).readBytes(
    path.basename(candidate.localPath),
    { maxFileBytes: MAX_LOCAL_IMPORT_BYTES, ...(signal ? { signal } : {}) },
  );
  if (sha256Hex(originalBytes) !== candidate.contentHash.toLowerCase()) {
    throw new Error(`Candidate "${candidateId}" SHA-256 verification failed on disk`);
  }
  const { bytes, contract } = await prepareBytes(originalBytes, defaultTargetPath);
  const contentHash = sha256Hex(bytes);
  let assetId = candidate.candidateId;
  let verificationSource: "media_job_journal" | "asset_service_intake" = "asset_service_intake";
  if (declaredSlot) {
    const isGenerated = candidate.provider !== "local-upload" && candidate.provider !== "local-import";
    await mediaContext.stageVerifiedAssetBytes(defaultTargetPath, bytes, {
      source: isGenerated ? "generated" : "user-upload",
      ...(isGenerated
        ? { license: "ai-generated", provider: candidate.provider, model: candidate.model }
        : { license: "user-supplied" }),
    }, contract);
    if (isGenerated && contentHash === candidate.contentHash.toLowerCase()) {
      assetId = mediaContext.recordCompletedMediaJob({
        kind: declaredSlot.kind === "model3d" ? "model3d" : declaredSlot.kind === "audio" ? "sfx" : "image",
        providerId: candidate.provider,
        providerAccountId: candidate.providerAccountId,
        model: candidate.model,
        idempotencyKey: candidate.idempotencyKey,
        requestFingerprint: sha256Hex(`${candidate.projectId}:${candidate.slotId}:${candidate.idempotencyKey}:${contentHash}`),
        contentHash,
        mediaType: inferMediaTypeFromPath(defaultTargetPath),
        localPath: candidate.localPath,
        outputPath: defaultTargetPath,
        ...(candidate.costUsd !== undefined ? { costUsd: candidate.costUsd } : {}),
      });
      verificationSource = "media_job_journal";
    } else {
      mediaContext.registerIntakeRecord({
        assetId,
        projectId: ctx.project.projectId,
        slotId: req.slotId,
        adoptedPath: defaultTargetPath,
        contentHash,
      });
    }
  }
  signal?.throwIfAborted();
  const response = await session.dispatchVerifiedAssetAdoption({
    operationId,
    projectSessionEpoch,
    expectedDocumentRevision,
    slotId: req.slotId,
    ...(req.entityId ? { entityId: req.entityId } : {}),
    assetId,
    adoptedPath: defaultTargetPath,
    contentHash,
    verificationSource,
    applyPolicy,
    source,
    ...(req.label ? { label: req.label } : {}),
  });
  return { ...response, assetId, adoptedPath: defaultTargetPath, contentHash };
}
