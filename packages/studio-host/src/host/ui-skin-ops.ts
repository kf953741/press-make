import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  PersistedEditableDocumentSchema,
  enrichImagePrompt,
  resolveImageModelCapability,
  type CodingSession,
  type CreatorSessionSnapshot,
  type PersistedEditableDocument,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  DEFAULT_UI_SKIN_DESCRIPTOR_PATH,
  DEFAULT_UI_SKIN_EMBLEM_PATH,
  DEFAULT_UI_SKIN_EMBLEM_SLOT_ID,
  DEFAULT_UI_SKIN_FRAME_PATH,
  DEFAULT_UI_SKIN_FRAME_SLOT_ID,
  LedgerConflictError,
  buildUiSkinPrompts,
  createRestrictedWorkspaceOps,
  prepareTransparentUiAsset,
  probeImageBytes,
  processTwoAssetUiSkin,
  readDesignConstraintsFromSourceRev,
  retargetUiSkinBundleDescriptor,
  writeTwoAssetUiSkinToWorkspace,
  type ProcessedTwoAssetUiSkin,
  type TurnExecutionResult,
  type UiSkinBundleDescriptor,
} from "@pressmake/core";
import { makeInitialEmptySessionSnapshot } from "../project-lifecycle.js";
import { ProduceUiSkinRequestSchema, type ProduceUiSkinRequest } from "../rpc.js";
import { preparePromotedAssetSlotSync } from "../session/host-asset-adoption.js";
import { mergePersistedEditableDocumentForSave } from "../session/host-session-ops.js";
import {
  prepareVerifiedRasterSlotTarget,
  resolveEligibleSessionAssetSlot,
  stageBaselineSlotBytesForUndo,
} from "../session/session-asset-adoption-router.js";
import {
  IMAGE_PREVIEW_TTL_MS,
  MAX_IMAGE_PREVIEW_CANDIDATES,
  MAX_LOCAL_IMPORT_BYTES,
  type OpenProjectSession,
  type StudioHostOpsContext,
  type StudioUiSkinProduceResult,
  type UiSkinPreviewCandidateRecord,
} from "./types.js";

function pruneUiSkinPreviewCandidates(host: StudioHostOpsContext): void {
  const now = Date.now();
  for (const [id, pin] of host.uiSkinPreviewCandidates) {
    if (pin.expiresAt <= now) host.uiSkinPreviewCandidates.delete(id);
  }
  while (host.uiSkinPreviewCandidates.size > MAX_IMAGE_PREVIEW_CANDIDATES) {
    const oldest = host.uiSkinPreviewCandidates.keys().next().value;
    if (!oldest) break;
    host.uiSkinPreviewCandidates.delete(oldest);
  }
}

async function readPreviousEditableDocument(
  ctx: OpenProjectSession,
  baselineSourceRev: string,
): Promise<PersistedEditableDocument | null> {
  try {
    const raw = await createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir).readText(
      "src/editable-document.json",
    );
    const parsed = PersistedEditableDocumentSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // Fall back to sealed source snapshot
  }
  try {
    const raw = await ctx.store.readSourceFile(baselineSourceRev, "src/editable-document.json");
    if (raw) {
      const parsed = PersistedEditableDocumentSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    }
  } catch {
    // No editable document present
  }
  return null;
}

async function readVerifiedBundleCandidateFiles(
  ctx: OpenProjectSession,
  pin: UiSkinPreviewCandidateRecord,
  signal?: AbortSignal,
): Promise<{
  readonly emblemPngBuffer: Buffer;
  readonly framePngBuffer: Buffer;
  readonly descriptorJsonBuffer: Buffer;
}> {
  const ops = createRestrictedWorkspaceOps(ctx.store.candidatesDir);
  const [emblemPngBuffer, framePngBuffer, descriptorJsonBuffer] = await Promise.all([
    ops.readBytes(pin.emblemFileName, { maxFileBytes: MAX_LOCAL_IMPORT_BYTES, ...(signal ? { signal } : {}) }),
    ops.readBytes(pin.frameFileName, { maxFileBytes: MAX_LOCAL_IMPORT_BYTES, ...(signal ? { signal } : {}) }),
    ops.readBytes(pin.descriptorFileName, { maxFileBytes: MAX_LOCAL_IMPORT_BYTES, ...(signal ? { signal } : {}) }),
  ]);

  if (sha256Hex(emblemPngBuffer) !== pin.emblemSha256.toLowerCase()) {
    throw new Error(`UI skin candidate "${pin.candidateId}" emblem PNG SHA-256 verification failed on disk`);
  }
  if (sha256Hex(framePngBuffer) !== pin.frameSha256.toLowerCase()) {
    throw new Error(`UI skin candidate "${pin.candidateId}" frame PNG SHA-256 verification failed on disk`);
  }
  if (sha256Hex(descriptorJsonBuffer) !== pin.descriptorSha256.toLowerCase()) {
    throw new Error(`UI skin candidate "${pin.candidateId}" descriptor JSON SHA-256 verification failed on disk`);
  }
  if (
    pin.descriptor.emblem.sha256.toLowerCase() !== pin.emblemSha256.toLowerCase() ||
    pin.descriptor.frame.sha256.toLowerCase() !== pin.frameSha256.toLowerCase()
  ) {
    throw new Error(`UI skin candidate "${pin.candidateId}" descriptor hashes do not match final PNG digests`);
  }

  return { emblemPngBuffer, framePngBuffer, descriptorJsonBuffer };
}

async function persistAtomicBundleCandidateFiles(params: {
  readonly ctx: OpenProjectSession;
  readonly processed: ProcessedTwoAssetUiSkin;
  readonly idempotencyKey: string;
  readonly expectedRevision: number;
  readonly expectedCasVersion: number;
  readonly provider: string;
  readonly model: string;
  readonly costUsd: number;
  readonly signal?: AbortSignal;
}): Promise<UiSkinPreviewCandidateRecord> {
  const { ctx, processed, idempotencyKey, expectedRevision, expectedCasVersion, provider, model, costUsd, signal } = params;
  const candidateId = processed.bundleId;
  const safeId = candidateId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const emblemFileName = `${safeId}-emblem.png`;
  const frameFileName = `${safeId}-frame.png`;
  const descriptorFileName = `${safeId}-descriptor.json`;
  const bundleMetaFileName = `${safeId}.ui-skin.bundle.json`;

  const ops = createRestrictedWorkspaceOps(ctx.store.candidatesDir);
  await ops.writeBytes(emblemFileName, processed.emblemPngBuffer, {
    maxFileBytes: MAX_LOCAL_IMPORT_BYTES,
    ...(signal ? { signal } : {}),
  });
  await ops.writeBytes(frameFileName, processed.framePngBuffer, {
    maxFileBytes: MAX_LOCAL_IMPORT_BYTES,
    ...(signal ? { signal } : {}),
  });
  await ops.writeBytes(descriptorFileName, processed.descriptorJsonBuffer, {
    maxFileBytes: MAX_LOCAL_IMPORT_BYTES,
    ...(signal ? { signal } : {}),
  });
  const bundleMeta = {
    schemaVersion: 1,
    kind: "pressmake.ui-skin.atomic-candidate",
    candidateId,
    projectId: ctx.project.projectId,
    idempotencyKey,
    provider,
    model,
    costUsd,
    files: {
      emblem: { fileName: emblemFileName, sha256: processed.emblemSha256, bytes: processed.emblemPngBuffer.byteLength },
      frame: { fileName: frameFileName, sha256: processed.frameSha256, bytes: processed.framePngBuffer.byteLength },
      descriptor: {
        fileName: descriptorFileName,
        sha256: processed.descriptorSha256,
        bytes: processed.descriptorJsonBuffer.byteLength,
      },
    },
    descriptor: processed.descriptor,
  };
  await ops.writeBytes(
    bundleMetaFileName,
    Buffer.from(`${JSON.stringify(bundleMeta, null, 2)}\n`, "utf8"),
    { maxFileBytes: MAX_LOCAL_IMPORT_BYTES, ...(signal ? { signal } : {}) },
  );

  return {
    candidateId,
    projectId: ctx.project.projectId,
    projectSessionId: ctx.projectSessionId,
    idempotencyKey,
    expectedRevision,
    expectedCasVersion,
    expiresAt: Date.now() + IMAGE_PREVIEW_TTL_MS,
    emblemFileName,
    frameFileName,
    descriptorFileName,
    bundleMetaFileName,
    emblemSha256: processed.emblemSha256,
    frameSha256: processed.frameSha256,
    descriptorSha256: processed.descriptorSha256,
    emblemAlphaMode: processed.emblemAlphaMode,
    frameAlphaMode: processed.frameAlphaMode,
    emblemBackgroundRemoved: processed.emblemBackgroundRemoved,
    frameBackgroundRemoved: processed.frameBackgroundRemoved,
    provider,
    model,
    costUsd,
    descriptor: processed.descriptor,
    frameAnalysis: processed.frameAnalysis,
  };
}

async function adoptUiSkinCandidateOp(params: {
  readonly host: StudioHostOpsContext;
  readonly ctx: OpenProjectSession;
  readonly pin: UiSkinPreviewCandidateRecord;
  readonly expectedRevision: number;
  readonly expectedCasVersion: number;
  readonly promoteToRevision?: boolean;
  readonly turnToken: string | undefined;
  readonly abortController: AbortController;
}): Promise<StudioUiSkinProduceResult> {
  const {
    host,
    ctx,
    pin,
    expectedRevision,
    expectedCasVersion,
    promoteToRevision,
    turnToken,
    abortController,
  } = params;
  const { signal } = abortController;
  const projectId = ctx.project.projectId;

  const latestProj = ctx.ledger.getProject(projectId);
  if (!latestProj) throw new Error("Project missing from ledger");
  const currentRev = latestProj.pointers.previewRev ?? 0;
  if (currentRev !== expectedRevision || latestProj.pointers.casVersion !== expectedCasVersion) {
    throw new LedgerConflictError(
      `Stale revision/CAS before UI skin adoption (expected rev=${expectedRevision}/cas=${expectedCasVersion}, current rev=${currentRev}/cas=${latestProj.pointers.casVersion})`,
    );
  }

  const { emblemPngBuffer, framePngBuffer, descriptorJsonBuffer } = await readVerifiedBundleCandidateFiles(
    ctx,
    pin,
    signal,
  );
  signal.throwIfAborted();

  const emblemSlotId = pin.descriptor.emblemSlotId;
  const frameSlotId = pin.descriptor.frameSlotId;
  const eligibleEmblem = resolveEligibleSessionAssetSlot(host, emblemSlotId, expectedRevision);
  const eligibleFrame = resolveEligibleSessionAssetSlot(host, frameSlotId, expectedRevision);
  const useCreatorSession = Boolean(
    eligibleEmblem && eligibleFrame && eligibleEmblem.session === eligibleFrame.session,
  );

  if (promoteToRevision === false && !useCreatorSession) {
    throw new Error(
      `UI skin draft preview adoption requires declared "${emblemSlotId}" and "${frameSlotId}" slots in the active CreatorSession`,
    );
  }

  // Path A: Active CreatorSession with both UI skin slots declared -> atomic dual-slot adoption + undoable history
  if (useCreatorSession && eligibleEmblem && eligibleFrame) {
    const session = eligibleEmblem.session;
    const mediaContext = eligibleEmblem.mediaContext;
    const baselineRev = ctx.ledger.getRevision(projectId, expectedRevision);
    if (!baselineRev) {
      throw new Error(`Cannot resolve baseline revision v${expectedRevision} for UI skin adoption`);
    }

    await stageBaselineSlotBytesForUndo({
      ctx,
      mediaContext,
      baselineSourceRev: baselineRev.sourceRev,
      declaredSlot: eligibleEmblem.declaredSlot,
      signal,
    });
    await stageBaselineSlotBytesForUndo({
      ctx,
      mediaContext,
      baselineSourceRev: baselineRev.sourceRev,
      declaredSlot: eligibleFrame.declaredSlot,
      signal,
    });

    const emblemTarget = await prepareVerifiedRasterSlotTarget({
      ctx,
      baselineSourceRev: baselineRev.sourceRev,
      slotId: emblemSlotId,
      declaredSlot: eligibleEmblem.declaredSlot,
      bytes: emblemPngBuffer,
    });
    const frameTarget = await prepareVerifiedRasterSlotTarget({
      ctx,
      baselineSourceRev: baselineRev.sourceRev,
      slotId: frameSlotId,
      declaredSlot: eligibleFrame.declaredSlot,
      bytes: framePngBuffer,
    });

    const retargeted = retargetUiSkinBundleDescriptor(pin.descriptor, {
      emblemPath: emblemTarget.adoptedPath,
      framePath: frameTarget.adoptedPath,
    });
    const adoptedDescriptor = retargeted.descriptor;
    const adoptedDescriptorBytes = retargeted.descriptorJsonBuffer;

    const provenance = {
      source: "generated" as const,
      license: "ai-generated",
      provider: pin.provider,
      model: pin.model,
      ...(pin.descriptor.themePrompt ? { prompt: pin.descriptor.themePrompt } : {}),
    };
    const stagedEmblem = await mediaContext.stageVerifiedAssetBytes(
      emblemTarget.adoptedPath,
      emblemPngBuffer,
      provenance,
    );
    const stagedFrame = await mediaContext.stageVerifiedAssetBytes(
      frameTarget.adoptedPath,
      framePngBuffer,
      provenance,
    );
    const emblemAssetId = mediaContext.recordCompletedMediaJob({
      kind: "image",
      providerId: pin.provider,
      providerAccountId: pin.provider,
      model: pin.model,
      idempotencyKey: `${pin.idempotencyKey}:emblem`,
      requestFingerprint: sha256Hex(`${projectId}:${emblemSlotId}:${pin.candidateId}:${pin.emblemSha256}`),
      contentHash: stagedEmblem.contentHash,
      mediaType: "image/png",
      localPath: path.join(ctx.store.candidatesDir, pin.emblemFileName),
      outputPath: emblemTarget.adoptedPath,
      costUsd: pin.costUsd / 2,
    });
    const frameAssetId = mediaContext.recordCompletedMediaJob({
      kind: "image",
      providerId: pin.provider,
      providerAccountId: pin.provider,
      model: pin.model,
      idempotencyKey: `${pin.idempotencyKey}:frame`,
      requestFingerprint: sha256Hex(`${projectId}:${frameSlotId}:${pin.candidateId}:${pin.frameSha256}`),
      contentHash: stagedFrame.contentHash,
      mediaType: "image/png",
      localPath: path.join(ctx.store.candidatesDir, pin.frameFileName),
      outputPath: frameTarget.adoptedPath,
      costUsd: pin.costUsd / 2,
    });

    const snap0 = session.getSnapshot();
    const emblemOpId = `uiskin-adopt-emblem-${randomUUID().slice(0, 8)}`;
    const emblemAdopt = await session.dispatchVerifiedAssetAdoption({
      operationId: emblemOpId,
      projectSessionEpoch: snap0.projectSessionEpoch,
      expectedDocumentRevision: snap0.documentRevision,
      slotId: emblemSlotId,
      assetId: emblemAssetId,
      adoptedPath: emblemTarget.adoptedPath,
      contentHash: stagedEmblem.contentHash,
      verificationSource: "media_job_journal",
      applyPolicy: "live",
      source: "inspector",
      label: `采用 UI 皮肤徽章 ${emblemSlotId}`,
    });
    if (emblemAdopt.result.status !== "accepted") {
      return {
        attemptId: emblemOpId,
        committed: false,
        keptRevision: expectedRevision,
        candidateId: pin.candidateId,
        idempotencyKey: pin.idempotencyKey,
        adoptedVia: "creator-session",
        descriptor: adoptedDescriptor,
        frameAnalysis: pin.frameAnalysis,
        ...(emblemAdopt.result.rejectionCode ? { errorCode: emblemAdopt.result.rejectionCode } : {}),
        ...(emblemAdopt.result.reason ? { errorMessage: emblemAdopt.result.reason } : {}),
        sessionSnapshot: emblemAdopt.snapshot,
      };
    }

    const frameOpId = `uiskin-adopt-frame-${randomUUID().slice(0, 8)}`;
    const frameAdopt = await session.dispatchVerifiedAssetAdoption({
      operationId: frameOpId,
      projectSessionEpoch: emblemAdopt.snapshot.projectSessionEpoch,
      expectedDocumentRevision: emblemAdopt.snapshot.documentRevision,
      slotId: frameSlotId,
      assetId: frameAssetId,
      adoptedPath: frameTarget.adoptedPath,
      contentHash: stagedFrame.contentHash,
      verificationSource: "media_job_journal",
      applyPolicy: "live",
      source: "inspector",
      label: `采用 UI 皮肤框体 ${frameSlotId}`,
    });
    if (frameAdopt.result.status !== "accepted") {
      await session.undoIfCurrent(emblemOpId, emblemAdopt.snapshot.documentRevision).catch(() => {});
      return {
        attemptId: frameOpId,
        committed: false,
        keptRevision: expectedRevision,
        candidateId: pin.candidateId,
        idempotencyKey: pin.idempotencyKey,
        adoptedVia: "creator-session",
        descriptor: adoptedDescriptor,
        frameAnalysis: pin.frameAnalysis,
        ...(frameAdopt.result.rejectionCode ? { errorCode: frameAdopt.result.rejectionCode } : {}),
        ...(frameAdopt.result.reason ? { errorMessage: frameAdopt.result.reason } : {}),
        sessionSnapshot: session.getSnapshot(),
      };
    }

    const undoSteps = [
      { operationId: emblemOpId, documentRevision: emblemAdopt.snapshot.documentRevision },
      { operationId: frameOpId, documentRevision: frameAdopt.snapshot.documentRevision },
    ] as const;

    const rollbackSessionSteps = async (): Promise<void> => {
      if (session.isClosed()) return;
      const epoch = session.getSnapshot().projectSessionEpoch;
      for (let i = undoSteps.length - 1; i >= 0; i--) {
        const step = undoSteps[i]!;
        const res = await session.undo(epoch, step.operationId).catch(() => null);
        if (!res || res.result.status !== "accepted") break;
      }
    };

    if (promoteToRevision === false) {
      host.uiSkinRollbackRecords.set(pin.candidateId, {
        candidateId: pin.candidateId,
        projectId,
        projectSessionId: ctx.projectSessionId,
        adoptedVia: "creator-session",
        promoted: false,
        rollbackTargetRevision: expectedRevision,
        sessionUndoSteps: undoSteps,
      });
      return {
        attemptId: frameOpId,
        committed: false,
        keptRevision: expectedRevision,
        adopted: true,
        adoptedVia: "creator-session",
        candidateId: pin.candidateId,
        idempotencyKey: pin.idempotencyKey,
        emblemAlphaMode: pin.emblemAlphaMode,
        frameAlphaMode: pin.frameAlphaMode,
        emblemBackgroundRemoved: pin.emblemBackgroundRemoved,
        frameBackgroundRemoved: pin.frameBackgroundRemoved,
        descriptor: adoptedDescriptor,
        frameAnalysis: pin.frameAnalysis,
        rollbackTargetRevision: expectedRevision,
        sessionSnapshot: frameAdopt.snapshot,
      };
    }

    let promotedTurn: TurnExecutionResult;
    let capturedDocRevision = frameAdopt.snapshot.documentRevision;
    try {
      const previousEditableDoc = await readPreviousEditableDocument(ctx, baselineRev.sourceRev);
      const captured = await session.captureForPromotion(async ({ snapshot, configDraft, baseValues }) => {
        const tuningPatch: Record<string, number | boolean> = {};
        for (const [key, value] of Object.entries(configDraft.values)) {
          if (baseValues[key] !== value) tuningPatch[key] = value;
        }
        const editableDocument = mergePersistedEditableDocumentForSave({
          documentView: snapshot.documentView,
          entityPatchOverlay: {},
          previousDoc: previousEditableDoc,
        });
        const { applyVerifiedAssets } = await preparePromotedAssetSlotSync({
          ctx,
          baselineSourceRev: baselineRev.sourceRev,
          slots: editableDocument.assetSlots ?? [],
          mediaContext,
        });
        const applySkinBundle = async (workDir: string): Promise<void> => {
          if (applyVerifiedAssets) await applyVerifiedAssets(workDir);
          const workOps = createRestrictedWorkspaceOps(workDir);
          await workOps.writeBytes(adoptedDescriptor.descriptorPath, adoptedDescriptorBytes, {
            maxFileBytes: MAX_LOCAL_IMPORT_BYTES,
            signal,
          });
        };
        return {
          snapshot,
          turn: host.runOrchestratedTurn({
            ctx,
            kind: "tune_apply",
            turnToken,
            abortController,
            creatorPromotion: { session, documentRevision: snapshot.documentRevision },
            applyReadyDirectorArtwork: applySkinBundle,
            command: {
              commandId: `studio-uiskin-${randomUUID().slice(0, 8)}`,
              projectId,
              expectedRevision,
              expectedCasVersion,
              workerEpoch: latestProj.pointers.workerEpoch,
              kind: "tune_apply",
              tuningPatch,
              editableDocument,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            },
          }),
        };
      });
      capturedDocRevision = captured.snapshot.documentRevision;
      promotedTurn = await captured.turn;
    } catch (err) {
      await rollbackSessionSteps();
      throw err;
    }

    if (!promotedTurn.committed || !promotedTurn.revision) {
      await rollbackSessionSteps();
      return {
        ...promotedTurn,
        adopted: false,
        adoptedVia: "creator-session",
        candidateId: pin.candidateId,
        idempotencyKey: pin.idempotencyKey,
        descriptor: adoptedDescriptor,
        frameAnalysis: pin.frameAnalysis,
        sessionSnapshot: session.getSnapshot(),
      };
    }

    host.uiSkinPreviewCandidates.delete(pin.candidateId);
    host.uiSkinRollbackRecords.set(pin.candidateId, {
      candidateId: pin.candidateId,
      projectId,
      projectSessionId: ctx.projectSessionId,
      adoptedVia: "creator-session",
      promoted: true,
      rollbackTargetRevision: expectedRevision,
      committedRevision: promotedTurn.revision.revision,
    });
    await session
      .appendCheckpointRecord({
        checkpointId: `chk-v${promotedTurn.revision.revision}-${randomUUID().slice(0, 8)}`,
        projectId,
        documentRevision: capturedDocRevision,
        sourceRev: promotedTurn.revision.sourceRev,
        committedRevision: promotedTurn.revision.revision,
        label: "采用 2 资产 UI 皮肤",
        createdAt: new Date().toISOString(),
      })
      .catch(() => {});

    return {
      ...promotedTurn,
      adopted: true,
      adoptedVia: "creator-session",
      candidateId: pin.candidateId,
      idempotencyKey: pin.idempotencyKey,
      emblemAlphaMode: pin.emblemAlphaMode,
      frameAlphaMode: pin.frameAlphaMode,
      emblemBackgroundRemoved: pin.emblemBackgroundRemoved,
      frameBackgroundRemoved: pin.frameBackgroundRemoved,
      descriptor: adoptedDescriptor,
      frameAnalysis: pin.frameAnalysis,
      rollbackTargetRevision: expectedRevision,
      sessionSnapshot: session.getSnapshot(),
    };
  }

  // Path B: Compatibility path (projects without pre-declared UI skin slots, including empty projects)
  const sync = ctx.ledger.getProjectSyncState(projectId);
  const preservedSnap =
    (sync && sync.previewRev !== null
      ? ctx.ledger.getSessionSnapshot(projectId, sync.previewRev)
      : null) ?? makeInitialEmptySessionSnapshot();
  const summary = `工坊采用 2 资产 UI 皮肤 (${pin.descriptor.emblem.path} + ${pin.descriptor.frame.path})`;

  const uiSkinSession: CodingSession = {
    adapterKind: preservedSnap.adapterKind,
    async run(runReq) {
      const ops = createRestrictedWorkspaceOps(runReq.workspaceDir);
      signal.throwIfAborted();
      await writeTwoAssetUiSkinToWorkspace(
        ops,
        {
          emblemPath: pin.descriptor.emblem.path,
          framePath: pin.descriptor.frame.path,
          descriptorPath: pin.descriptor.descriptorPath,
          emblemSlotId: pin.descriptor.emblemSlotId,
          frameSlotId: pin.descriptor.frameSlotId,
          emblemPngBuffer,
          framePngBuffer,
          descriptorJsonBuffer,
          emblemSha256: pin.emblemSha256,
          frameSha256: pin.frameSha256,
          descriptorSha256: pin.descriptorSha256,
          descriptor: pin.descriptor,
        },
        {
          updateManifest: true,
          provenance: {
            source: "generated",
            license: "ai-generated",
            provider: pin.provider,
            model: pin.model,
            ...(pin.descriptor.themePrompt ? { prompt: pin.descriptor.themePrompt } : {}),
          },
          signal,
        },
      );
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
    sessionOverride: uiSkinSession,
    maxAiRepairRounds: 0,
    command: isInitialCreate
      ? {
          commandId: `studio-uiskin-${randomUUID().slice(0, 8)}`,
          projectId,
          expectedRevision: 0,
          expectedCasVersion,
          workerEpoch: latestProj.pointers.workerEpoch,
          kind: "create",
          prompt: summary,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        }
      : {
          commandId: `studio-uiskin-${randomUUID().slice(0, 8)}`,
          projectId,
          expectedRevision,
          expectedCasVersion,
          workerEpoch: latestProj.pointers.workerEpoch,
          kind: "edit",
          prompt: summary,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        },
  });

  if (turnResult.committed && turnResult.revision) {
    host.uiSkinPreviewCandidates.delete(pin.candidateId);
    host.uiSkinRollbackRecords.set(pin.candidateId, {
      candidateId: pin.candidateId,
      projectId,
      projectSessionId: ctx.projectSessionId,
      adoptedVia: "workspace-turn",
      promoted: true,
      rollbackTargetRevision: expectedRevision,
      committedRevision: turnResult.revision.revision,
    });
  }

  return {
    ...turnResult,
    adopted: Boolean(turnResult.committed),
    adoptedVia: "workspace-turn",
    candidateId: pin.candidateId,
    idempotencyKey: pin.idempotencyKey,
    emblemAlphaMode: pin.emblemAlphaMode,
    frameAlphaMode: pin.frameAlphaMode,
    emblemBackgroundRemoved: pin.emblemBackgroundRemoved,
    frameBackgroundRemoved: pin.frameBackgroundRemoved,
    descriptor: pin.descriptor,
    frameAnalysis: pin.frameAnalysis,
    ...(expectedRevision > 0 ? { rollbackTargetRevision: expectedRevision } : {}),
  };
}

/**
 * Shared Studio Host production operation for 2-Asset 9-Slice UI Skins:
 * - `preview`: generates Emblem + Frame, runs shared `processTwoAssetUiSkin` (`prepareTransparentUiAsset`
 *   + `buildUiSkinDescriptor`), verifies exact final-PNG SHA-256 parity, and packages both PNGs +
 *   validated descriptor JSON as ONE atomic candidate without mutating the workspace.
 * - `adopt` / `generate_and_adopt`: verifies candidate SHA-256 on disk and adopts atomically via
 *   `CreatorSession` (when active & slots declared) or atomic `runOrchestratedTurn` compatibility path.
 * - `discard`: removes an un-adopted preview candidate cleanly.
 * - `rollback`: restores prior state via `CreatorSession` undo (when unpromoted) or CAS revision rollback.
 */
export async function produceUiSkinOp(
  host: StudioHostOpsContext,
  rawReq: ProduceUiSkinRequest,
  turnOpts?: { turnToken?: string },
): Promise<StudioUiSkinProduceResult> {
  const req = ProduceUiSkinRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  if (ctx.needsRepair) {
    throw new Error(`Project needs repair before producing UI skin: ${ctx.repairReason ?? "unknown"}`);
  }

  // 1. Discard preview candidate
  if (req.action === "discard") {
    const existing = host.uiSkinPreviewCandidates.get(req.previewCandidateId);
    if (existing && existing.projectSessionId === ctx.projectSessionId) {
      host.uiSkinPreviewCandidates.delete(req.previewCandidateId);
    }
    const latest = ctx.ledger.getProject(ctx.project.projectId);
    return {
      attemptId: req.previewCandidateId,
      committed: false,
      keptRevision: latest?.pointers.previewRev ?? 0,
      candidateId: req.previewCandidateId,
      discarded: true,
    };
  }

  // 2. Rollback adopted UI skin (CreatorSession undo when unpromoted, or CAS revision rollback)
  if (req.action === "rollback") {
    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    const record =
      (req.candidateId ? host.uiSkinRollbackRecords.get(req.candidateId) : undefined) ??
      [...host.uiSkinRollbackRecords.values()]
        .reverse()
        .find((entry) => entry.projectSessionId === ctx.projectSessionId);

    if (record && record.adoptedVia === "creator-session" && !record.promoted && record.sessionUndoSteps) {
      const session = host.getCreatorSession?.();
      if (!session || session.isClosed()) {
        throw new Error("Active CreatorSession is unavailable to undo unpromoted UI skin adoption");
      }
      return host.trackProjectWrite(ctx, turnToken, async () => {
        const epoch = session.getSnapshot().projectSessionEpoch;
        for (let i = record.sessionUndoSteps!.length - 1; i >= 0; i--) {
          const step = record.sessionUndoSteps![i]!;
          const undoRes = await session.undo(epoch, step.operationId);
          if (undoRes.result.status !== "accepted") {
            throw new LedgerConflictError(
              `无法撤销 UI 皮肤草稿（${undoRes.result.reason ?? "会话历史已变更"}）`,
            );
          }
        }
        host.uiSkinRollbackRecords.delete(record.candidateId);
        const snap: CreatorSessionSnapshot = session.getSnapshot();
        return {
          attemptId: `uiskin-undo-${randomUUID().slice(0, 8)}`,
          committed: false,
          keptRevision: req.expectedRevision,
          candidateId: record.candidateId,
          rolledBack: true,
          restoredRevision: record.rollbackTargetRevision,
          restoredVia: "creator-session-undo",
          sessionSnapshot: snap,
        };
      });
    }

    const targetRevision = req.targetRevision ?? record?.rollbackTargetRevision;
    if (!targetRevision || targetRevision <= 0) {
      throw new Error("Rollback targetRevision must be a positive revision number");
    }

    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) throw new Error("Project missing from ledger");

    return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const rb = await host.runOrchestratedTurn({
        ctx,
        kind: "rollback",
        turnToken,
        abortController,
        command: {
          commandId: `studio-uiskin-rb-${randomUUID().slice(0, 8)}`,
          projectId: ctx.project.projectId,
          expectedRevision: req.expectedRevision,
          expectedCasVersion: req.expectedCasVersion,
          workerEpoch: proj.pointers.workerEpoch,
          kind: "rollback",
          rollbackTargetRevision: targetRevision,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        },
      });
      if (record && rb.committed) {
        host.uiSkinRollbackRecords.delete(record.candidateId);
      }
      return {
        ...rb,
        ...(record ? { candidateId: record.candidateId } : {}),
        rolledBack: Boolean(rb.committed),
        restoredRevision: targetRevision,
        restoredVia: "revision-rollback",
      };
    });
  }

  // 3. Adopt existing atomic preview candidate
  if (req.action === "adopt") {
    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
      pruneUiSkinPreviewCandidates(host);
      const pin = host.uiSkinPreviewCandidates.get(req.previewCandidateId);
      if (
        !pin ||
        pin.expiresAt <= Date.now() ||
        pin.projectId !== ctx.project.projectId ||
        pin.projectSessionId !== ctx.projectSessionId ||
        pin.expectedRevision !== req.expectedRevision ||
        pin.expectedCasVersion !== req.expectedCasVersion
      ) {
        throw new LedgerConflictError("UI 皮肤候选已过期或项目版本已变更，请重新生成");
      }
      return adoptUiSkinCandidateOp({
        host,
        ctx,
        pin,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        ...(req.promoteToRevision !== undefined ? { promoteToRevision: req.promoteToRevision } : {}),
        turnToken,
        abortController,
      });
    });
  }

  // 4. Generate 2-asset UI skin candidate (preview OR generate_and_adopt)
  if (!host.mediaProviderFactory) {
    throw new Error("未配置生图引擎：请先在「设置 → 服务商」连接支持图片能力的服务商，即可一键生成 2 资产 UI 皮肤。");
  }
  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  const idempotencyKey = req.idempotencyKey ?? `uiskin-${randomUUID().slice(0, 12)}`;

  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const { signal } = abortController;
    const latestProj = ctx.ledger.getProject(ctx.project.projectId);
    if (!latestProj) throw new Error("Project missing from ledger");
    const currentRev = latestProj.pointers.previewRev ?? 0;
    if (currentRev !== req.expectedRevision || latestProj.pointers.casVersion !== req.expectedCasVersion) {
      throw new LedgerConflictError(
        `Stale revision/CAS before UI skin generation (expected rev=${req.expectedRevision}/cas=${req.expectedCasVersion}, current rev=${currentRev}/cas=${latestProj.pointers.casVersion})`,
      );
    }

    // Reuse active pinned candidate when idempotencyKey matches on the exact same baseline!
    pruneUiSkinPreviewCandidates(host);
    const existingPin = [...host.uiSkinPreviewCandidates.values()].find(
      (pin) =>
        pin.idempotencyKey === idempotencyKey &&
        pin.projectSessionId === ctx.projectSessionId &&
        pin.expectedRevision === req.expectedRevision &&
        pin.expectedCasVersion === req.expectedCasVersion,
    );
    if (existingPin) {
      const files = await readVerifiedBundleCandidateFiles(ctx, existingPin, signal);
      if (req.action === "preview") {
        return {
          attemptId: existingPin.candidateId,
          committed: false,
          keptRevision: req.expectedRevision,
          candidateId: existingPin.candidateId,
          idempotencyKey,
          emblemPreviewDataUrl: `data:image/png;base64,${files.emblemPngBuffer.toString("base64")}`,
          framePreviewDataUrl: `data:image/png;base64,${files.framePngBuffer.toString("base64")}`,
          emblemAlphaMode: existingPin.emblemAlphaMode,
          frameAlphaMode: existingPin.frameAlphaMode,
          emblemBackgroundRemoved: existingPin.emblemBackgroundRemoved,
          frameBackgroundRemoved: existingPin.frameBackgroundRemoved,
          descriptor: existingPin.descriptor,
          frameAnalysis: existingPin.frameAnalysis,
        };
      }
      return adoptUiSkinCandidateOp({
        host,
        ctx,
        pin: existingPin,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        ...(req.promoteToRevision !== undefined ? { promoteToRevision: req.promoteToRevision } : {}),
        turnToken,
        abortController,
      });
    }

    const handle = await host.mediaProviderFactory!({ turnToken, projectId: ctx.project.projectId });
    if (!handle) {
      throw new Error("当前未启用生图引擎：请先在「设置 → 服务商」连接支持图片能力的服务商。");
    }
    signal.throwIfAborted();

    let constraints = null;
    try {
      const { sourceRev } = host.resolveCurrentSourceRev(ctx);
      constraints = await readDesignConstraintsFromSourceRev(ctx.store, sourceRev);
    } catch {
      constraints = null;
    }

    const effectiveProviderId = req.providerId ?? handle.provider.id;
    const effectiveModelId = req.modelId ?? handle.modelName;
    const capability = resolveImageModelCapability(effectiveProviderId, effectiveModelId);
    const prompts = buildUiSkinPrompts({
      themePrompt: req.themePrompt,
      ...(req.palette ? { palette: req.palette } : {}),
      ...(req.motif ? { motif: req.motif } : {}),
      projectName: ctx.project.name,
      supportsNativeAlpha: capability.supportsNativeAlpha,
    });
    const emblemPrompt = enrichImagePrompt(prompts.emblemPrompt, constraints?.artDirection ?? null).prompt;
    const framePrompt = enrichImagePrompt(prompts.framePrompt, constraints?.artDirection ?? null).prompt;

    const emblemSlotId = req.emblemSlotId ?? DEFAULT_UI_SKIN_EMBLEM_SLOT_ID;
    const frameSlotId = req.frameSlotId ?? DEFAULT_UI_SKIN_FRAME_SLOT_ID;
    const emblemPath = req.emblemPath ?? DEFAULT_UI_SKIN_EMBLEM_PATH;
    const framePath = req.framePath ?? DEFAULT_UI_SKIN_FRAME_PATH;
    const descriptorPath = req.descriptorPath ?? DEFAULT_UI_SKIN_DESCRIPTOR_PATH;

    // Call 1 — Crest / Emblem
    const emblemOutcome = await handle.provider.generateImage(
      {
        slotId: emblemSlotId,
        prompt: emblemPrompt,
        ...(req.providerId ? { providerId: req.providerId } : {}),
        ...(req.modelId ? { modelId: req.modelId } : {}),
        aspectRatio: "1:1",
        transparentBackground: true,
        references: [],
        providerAccountId: handle.providerAccountId,
        idempotencyKey: `${idempotencyKey}:emblem`,
      },
      signal,
    );
    signal.throwIfAborted();
    if (emblemOutcome.outcome !== "completed") {
      const msg = "errorMessage" in emblemOutcome ? emblemOutcome.errorMessage : `outcome="${emblemOutcome.outcome}"`;
      throw new Error(`UI 皮肤徽章生成未完成：${msg}`);
    }
    if (!emblemOutcome.bytes || emblemOutcome.bytes.byteLength === 0) {
      throw new Error("UI 皮肤徽章生成返回空字节");
    }
    const rawEmblemBytes = Buffer.from(emblemOutcome.bytes);
    probeImageBytes(rawEmblemBytes, { stillOnly: true });

    const emblemCleanPreview = prepareTransparentUiAsset(rawEmblemBytes, {
      trimChroma: true,
      guardMarginPx: 2,
    });
    if (!emblemCleanPreview.ok) {
      throw new Error(`UI 皮肤徽章透明化验收未通过 (${emblemCleanPreview.code}): ${emblemCleanPreview.reason}`);
    }

    // Call 2 — Front-On 9-Slice Frame referencing the cleaned emblem for palette/material coherence
    const frameOutcome = await handle.provider.generateImage(
      {
        slotId: frameSlotId,
        prompt: framePrompt,
        ...(req.providerId ? { providerId: req.providerId } : {}),
        ...(req.modelId ? { modelId: req.modelId } : {}),
        aspectRatio: "4:3",
        transparentBackground: true,
        references: [
          {
            role: "style-reference",
            mediaType: "image/png",
            bytesBase64: emblemCleanPreview.pngBuffer.toString("base64"),
          },
        ],
        providerAccountId: handle.providerAccountId,
        idempotencyKey: `${idempotencyKey}:frame`,
      },
      signal,
    );
    signal.throwIfAborted();
    if (frameOutcome.outcome !== "completed") {
      const msg = "errorMessage" in frameOutcome ? frameOutcome.errorMessage : `outcome="${frameOutcome.outcome}"`;
      throw new Error(`UI 皮肤九宫格框生成未完成：${msg}`);
    }
    if (!frameOutcome.bytes || frameOutcome.bytes.byteLength === 0) {
      throw new Error("UI 皮肤九宫格框生成返回空字节");
    }
    const rawFrameBytes = Buffer.from(frameOutcome.bytes);
    probeImageBytes(rawFrameBytes, { stillOnly: true });

    const providerUsed = frameOutcome.provider || emblemOutcome.provider || effectiveProviderId;
    const modelUsed = frameOutcome.model || emblemOutcome.model || effectiveModelId;
    const totalCostUsd = (emblemOutcome.costUsd ?? 0) + (frameOutcome.costUsd ?? 0);

    // Shared 2-asset skin processor: native-alpha preservation / chroma cleanup + buildUiSkinDescriptor
    const processed = processTwoAssetUiSkin({
      rawEmblemBytes,
      rawFrameBytes,
      themePrompt: req.themePrompt,
      provider: providerUsed,
      model: modelUsed,
      emblemSlotId,
      frameSlotId,
      emblemPath,
      framePath,
      descriptorPath,
      ...(req.dpr !== undefined ? { dpr: req.dpr } : {}),
      ...(req.insets ? { insets: req.insets } : {}),
      ...(req.edgeMode ? { edgeMode: req.edgeMode } : {}),
    });
    if (!processed.ok) {
      throw new Error(
        `UI 皮肤 ${processed.failedAsset === "emblem" ? "徽章" : "九宫格框"} 校验未通过 (${processed.code}): ${processed.reason}`,
      );
    }

    const postGenProj = ctx.ledger.getProject(ctx.project.projectId);
    const postGenRev = postGenProj?.pointers.previewRev ?? 0;
    if (!postGenProj || postGenRev !== req.expectedRevision || postGenProj.pointers.casVersion !== req.expectedCasVersion) {
      throw new LedgerConflictError("生成期间项目版本已变更，请在当前版本重新生成 UI 皮肤");
    }

    const pin = await persistAtomicBundleCandidateFiles({
      ctx,
      processed,
      idempotencyKey,
      expectedRevision: req.expectedRevision,
      expectedCasVersion: req.expectedCasVersion,
      provider: providerUsed,
      model: modelUsed,
      costUsd: totalCostUsd,
      signal,
    });
    pruneUiSkinPreviewCandidates(host);
    host.uiSkinPreviewCandidates.set(pin.candidateId, pin);

    if (req.action === "preview") {
      return {
        attemptId: pin.candidateId,
        committed: false,
        keptRevision: req.expectedRevision,
        candidateId: pin.candidateId,
        idempotencyKey,
        emblemPreviewDataUrl: `data:image/png;base64,${processed.emblemPngBuffer.toString("base64")}`,
        framePreviewDataUrl: `data:image/png;base64,${processed.framePngBuffer.toString("base64")}`,
        emblemAlphaMode: processed.emblemAlphaMode,
        frameAlphaMode: processed.frameAlphaMode,
        emblemBackgroundRemoved: processed.emblemBackgroundRemoved,
        frameBackgroundRemoved: processed.frameBackgroundRemoved,
        descriptor: processed.descriptor,
        frameAnalysis: processed.frameAnalysis,
      };
    }

    return adoptUiSkinCandidateOp({
      host,
      ctx,
      pin,
      expectedRevision: req.expectedRevision,
      expectedCasVersion: req.expectedCasVersion,
      ...(req.promoteToRevision !== undefined ? { promoteToRevision: req.promoteToRevision } : {}),
      turnToken,
      abortController,
    });
  });
}

export type { UiSkinBundleDescriptor };
