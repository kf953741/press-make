import { randomUUID } from "node:crypto";
import {
  PersistedEditableDocumentSchema,
  enrichImagePrompt,
  resolveImageModelCapability,
  resolveUiSkinOutputs,
  type CodingSession,
  type PersistedEditableDocument,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  LedgerConflictError,
  buildUiSkinPrompts,
  createRestrictedWorkspaceOps,
  prepareUiSkinImage,
  processUiSkinWithPreparedEmblem,
  readDesignConstraintsFromSourceRev,
  readUiSkinBundleBinding,
  retargetUiSkinBundleDescriptor,
  writeTwoAssetUiSkinToWorkspace,
  type ProcessedTwoAssetUiSkin,
  type UiSkinBundleDescriptor,
} from "@pressmake/core";
import { makeInitialEmptySessionSnapshot } from "../project-lifecycle.js";
import { ProduceUiSkinRequestSchema, type ProduceUiSkinRequest } from "../rpc.js";
import { preparePromotedAssetSlotSync } from "../session/host-asset-adoption.js";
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

const activeUiSkinOperations = new WeakSet<OpenProjectSession>();

function getDraftStamp(host: StudioHostOpsContext): UiSkinPreviewCandidateRecord["draft"] {
  const session = host.getCreatorSession?.();
  return session && !session.isClosed() ? { epoch: session.getEpoch(), revision: session.getDocumentRevision() } : null;
}

function matchesDraft(pin: UiSkinPreviewCandidateRecord, host: StudioHostOpsContext): boolean {
  const current = getDraftStamp(host);
  return pin.draft?.epoch === current?.epoch && pin.draft?.revision === current?.revision;
}

async function removeCandidateFiles(ctx: OpenProjectSession, fileNames: readonly string[]): Promise<void> {
  const ops = createRestrictedWorkspaceOps(ctx.store.candidatesDir);
  const results = await Promise.allSettled(fileNames.map(async (filename) => {
    try {
      await ops.deleteFile(filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }));
  const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (failures.length) throw new AggregateError(failures, "Could not remove UI skin preview files");
}

async function releaseUiSkinPreview(host: StudioHostOpsContext, ctx: OpenProjectSession, pin: UiSkinPreviewCandidateRecord): Promise<void> {
  await removeCandidateFiles(ctx, [pin.emblemFileName, pin.frameFileName, pin.descriptorFileName, pin.bundleMetaFileName]);
  host.uiSkinPreviewCandidates.delete(pin.candidateId);
}

export async function clearUiSkinPreviews(host: StudioHostOpsContext, ctx: OpenProjectSession): Promise<void> {
  await Promise.allSettled([...host.uiSkinPreviewCandidates.values()]
    .filter((pin) => pin.projectSessionId === ctx.projectSessionId)
    .map((pin) => releaseUiSkinPreview(host, ctx, pin)));
  host.uiSkinPreviewCandidates.clear();
  host.uiSkinRollbackRecords.clear();
}

async function pruneUiSkinPreviewCandidates(host: StudioHostOpsContext, ctx: OpenProjectSession): Promise<void> {
  const now = Date.now();
  const pins = [...host.uiSkinPreviewCandidates.values()].filter((pin) => pin.projectSessionId === ctx.projectSessionId);
  const expired = pins.filter((pin) => pin.expiresAt <= now);
  const live = pins.filter((pin) => pin.expiresAt > now);
  await Promise.allSettled([...expired, ...live.slice(0, Math.max(0, live.length - MAX_IMAGE_PREVIEW_CANDIDATES))]
    .map((pin) => releaseUiSkinPreview(host, ctx, pin)));
}

async function readPreviousEditableDocument(
  ctx: OpenProjectSession,
  baselineSourceRev: string,
): Promise<PersistedEditableDocument | null> {
  const raw = await ctx.store.readSourceFile(baselineSourceRev, "src/editable-document.json");
  return raw ? PersistedEditableDocumentSchema.parse(JSON.parse(raw)) : null;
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
  readonly requestFingerprint: string;
  readonly draft: UiSkinPreviewCandidateRecord["draft"];
  readonly expectedRevision: number;
  readonly expectedCasVersion: number;
  readonly provider: string;
  readonly model: string;
  readonly costUsd: number;
  readonly signal?: AbortSignal;
}): Promise<UiSkinPreviewCandidateRecord> {
  const { ctx, processed, idempotencyKey, requestFingerprint, draft, expectedRevision, expectedCasVersion, provider, model, costUsd, signal } = params;
  const candidateId = processed.bundleId;
  const safeId = candidateId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const emblemFileName = `${safeId}-emblem.png`;
  const frameFileName = `${safeId}-frame.png`;
  const descriptorFileName = `${safeId}-descriptor.json`;
  const bundleMetaFileName = `${safeId}.ui-skin.bundle.json`;

  const ops = createRestrictedWorkspaceOps(ctx.store.candidatesDir);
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
  const files = [
    [emblemFileName, processed.emblemPngBuffer],
    [frameFileName, processed.framePngBuffer],
    [descriptorFileName, processed.descriptorJsonBuffer],
    [bundleMetaFileName, Buffer.from(`${JSON.stringify(bundleMeta, null, 2)}\n`)],
  ] as const;
  const written: string[] = [];
  try {
    for (const [name, bytes] of files) {
      await ops.writeBytes(name, bytes, {
        maxFileBytes: MAX_LOCAL_IMPORT_BYTES, expectedBaseHash: null, ...(signal ? { signal } : {}),
      });
      written.push(name);
    }
    signal?.throwIfAborted();
  } catch (error) {
    await removeCandidateFiles(ctx, written);
    throw error;
  }

  return {
    candidateId,
    projectId: ctx.project.projectId,
    projectSessionId: ctx.projectSessionId,
    idempotencyKey,
    requestFingerprint,
    draft,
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
  await host.getCreatorSession?.()?.drain();
  if (!matchesDraft(pin, host)) {
    throw new LedgerConflictError("创作草稿已变更，请重新预览 UI 皮肤");
  }
  if (promoteToRevision !== false && host.getCreatorSession?.()?.getSnapshot().dirty) {
    throw new LedgerConflictError("请先保存当前创作草稿，再采用 UI 皮肤到版本");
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

    const hasEmblemBaseline = await stageBaselineSlotBytesForUndo({
      ctx,
      mediaContext,
      baselineSourceRev: baselineRev.sourceRev,
      declaredSlot: eligibleEmblem.declaredSlot,
      signal,
    });
    const hasFrameBaseline = await stageBaselineSlotBytesForUndo({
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
    const { descriptor, descriptorJsonBuffer, descriptorSha256 } = retargeted;
    const adoptedSnapshot = session.getSnapshot();
    const source = await ctx.store.openSourceSnapshot(baselineRev.sourceRev);
    let previousDescriptorHash = adoptedSnapshot.documentView.uiSkinDescriptors?.[descriptor.descriptorPath] ?? null;
    const previousDescriptorBytes = previousDescriptorHash
      ? await mediaContext.readVerifiedSlotBytes(descriptor.descriptorPath, previousDescriptorHash, 128 * 1024)
      : await source.readFile(descriptor.descriptorPath, 128 * 1024);
    if (previousDescriptorBytes) {
      const previous = readUiSkinBundleBinding(previousDescriptorBytes);
      if (previous.descriptorPath !== descriptor.descriptorPath || previous.emblemSlotId !== emblemSlotId ||
          previous.frameSlotId !== frameSlotId) {
        throw new Error("UI skin descriptor destination already belongs to another skin");
      }
      if (!Object.hasOwn(adoptedSnapshot.documentView.uiSkinDescriptors ?? {}, descriptor.descriptorPath)) {
        previousDescriptorHash = (await mediaContext.stageVerifiedAssetBytes(descriptor.descriptorPath, previousDescriptorBytes)).contentHash;
      } else if (previousDescriptorHash) {
        // Preserve the old descriptor even when promoting overwrites the sealed copy at this path.
        await mediaContext.stageVerifiedAssetBytes(descriptor.descriptorPath, previousDescriptorBytes);
      }
    }
    const provenance = {
      source: "generated" as const,
      license: "ai-generated",
      provider: pin.provider,
      model: pin.model,
      ...(pin.descriptor.themePrompt ? { prompt: pin.descriptor.themePrompt } : {}),
    };
    const [emblem, frame] = await Promise.all([
      mediaContext.stageVerifiedAssetBytes(emblemTarget.adoptedPath, emblemPngBuffer, provenance).then((staged) => ({
        assetId: `${pin.candidateId}-emblem`, slotId: emblemSlotId, adoptedPath: staged.safePath, contentHash: staged.contentHash,
      })),
      mediaContext.stageVerifiedAssetBytes(frameTarget.adoptedPath, framePngBuffer, provenance).then((staged) => ({
        assetId: `${pin.candidateId}-frame`, slotId: frameSlotId, adoptedPath: staged.safePath, contentHash: staged.contentHash,
      })),
      mediaContext.stageVerifiedAssetBytes(descriptor.descriptorPath, descriptorJsonBuffer),
    ]);
    signal.throwIfAborted();
    for (const asset of [emblem, frame]) mediaContext.registerIntakeRecord({ projectId, ...asset });
    const operationId = `uiskin-adopt-${randomUUID()}`;
    const draft = pin.draft;
    if (!draft) throw new LedgerConflictError("UI skin candidate has no active CreatorSession baseline");
    const adoption = await session.dispatchVerifiedUiSkinAdoption({
      operationId,
      projectSessionEpoch: draft.epoch,
      expectedDocumentRevision: draft.revision,
      emblem,
      frame,
      descriptorPath: descriptor.descriptorPath,
      descriptorHash: descriptorSha256,
      previousDescriptorHash,
      unmaterializedSlots: [
        ...(!hasEmblemBaseline && eligibleEmblem.declaredSlot.adoptedPath.replace(/^\.\//, "").startsWith("assets/") ? [emblemSlotId] : []),
        ...(!hasFrameBaseline && eligibleFrame.declaredSlot.adoptedPath.replace(/^\.\//, "").startsWith("assets/") ? [frameSlotId] : []),
      ],
      signal,
    }, promoteToRevision === false ? undefined : async (snapshot) => {
      const previousEditableDoc = await readPreviousEditableDocument(ctx, baselineRev.sourceRev);
      const editableDocument = PersistedEditableDocumentSchema.parse({
        schemaVersion: 1,
        ...previousEditableDoc,
        assetSlots: snapshot.documentView.assetSlots,
        uiSkinDescriptors: snapshot.documentView.uiSkinDescriptors,
      });
      const { applyVerifiedAssets } = await preparePromotedAssetSlotSync({
        ctx, baselineSourceRev: baselineRev.sourceRev, slots: editableDocument.assetSlots ?? [],
        uiSkinDescriptors: editableDocument.uiSkinDescriptors, mediaContext,
      });
      return {
        turn: host.runOrchestratedTurn({
          ctx,
          kind: "tune_apply",
          turnToken,
          abortController,
          creatorPromotion: { session, documentRevision: snapshot.documentRevision },
          ...(applyVerifiedAssets ? { applyReadyDirectorArtwork: applyVerifiedAssets } : {}),
          command: {
            commandId: `studio-uiskin-${randomUUID()}`,
            projectId,
            expectedRevision,
            expectedCasVersion,
            workerEpoch: latestProj.pointers.workerEpoch,
            kind: "tune_apply",
            tuningPatch: {},
            editableDocument,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          },
        }),
      };
    }).finally(() => {
      mediaContext.verifiedIntakeRegistry.delete(emblem.assetId);
      mediaContext.verifiedIntakeRegistry.delete(frame.assetId);
    });
    const promotion = adoption.promotion ? await adoption.promotion : undefined;
    const adopted = adoption.result.status === "accepted" && (!promotion || promotion.committed);
    if (adopted) {
      await releaseUiSkinPreview(host, ctx, pin).catch(() => {});
      host.uiSkinRollbackRecords.set(pin.candidateId, {
        candidateId: pin.candidateId,
        projectId,
        projectSessionId: ctx.projectSessionId,
        adoptedVia: "creator-session",
        promoted: Boolean(promotion),
        rollbackTargetRevision: expectedRevision,
        ...(promotion?.revision ? { committedRevision: promotion.revision.revision } : { sessionUndoOperationId: operationId }),
      });
      if (promotion?.revision) {
        await host.getCreatorSession?.()?.appendCheckpointRecord({
          checkpointId: `chk-v${promotion.revision.revision}-${randomUUID().slice(0, 8)}`,
          projectId,
          documentRevision: adoption.snapshot.documentRevision,
          sourceRev: promotion.revision.sourceRev,
          committedRevision: promotion.revision.revision,
          label: "采用 2 资产 UI 皮肤",
          createdAt: new Date().toISOString(),
        }).catch(() => {});
      }
    }
    return {
      attemptId: operationId,
      committed: false,
      keptRevision: expectedRevision,
      ...(adoption.result.rejectionCode ? { errorCode: adoption.result.rejectionCode } : {}),
      ...(adoption.result.reason ? { errorMessage: adoption.result.reason } : {}),
      ...promotion,
      adopted,
      adoptedVia: "creator-session",
      candidateId: pin.candidateId,
      idempotencyKey: pin.idempotencyKey,
      emblemAlphaMode: pin.emblemAlphaMode,
      frameAlphaMode: pin.frameAlphaMode,
      emblemBackgroundRemoved: pin.emblemBackgroundRemoved,
      frameBackgroundRemoved: pin.frameBackgroundRemoved,
      descriptor,
      frameAnalysis: pin.frameAnalysis,
      rollbackTargetRevision: expectedRevision,
      sessionSnapshot: host.getCreatorSession?.()?.getSnapshot() ?? session.getSnapshot(),
    };
  }

  // Path B: Compatibility path for saved projects without both declared UI skin slots.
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

  const turnResult = await host.runOrchestratedTurn({
    ctx,
    kind: "edit",
    turnToken,
    abortController,
    sessionOverride: uiSkinSession,
    maxAiRepairRounds: 0,
    command: {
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
    await releaseUiSkinPreview(host, ctx, pin).catch(() => {});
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
    rollbackTargetRevision: expectedRevision,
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
  if ((req.action === "adopt" || req.action === "generate_and_adopt") && req.expectedRevision === 0) {
    throw new LedgerConflictError("请先保存一个可玩的版本，为采用 UI 皮肤保留回退目标");
  }
  if (activeUiSkinOperations.has(ctx)) throw new LedgerConflictError("Another UI skin operation is in progress");
  activeUiSkinOperations.add(ctx);
  try {
    return await runUiSkinAction(host, ctx, req, req.action === "discard" ? undefined : req.turnToken ?? turnOpts?.turnToken);
  } finally {
    activeUiSkinOperations.delete(ctx);
  }
}

async function runUiSkinAction(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  req: ProduceUiSkinRequest,
  turnToken: string | undefined,
): Promise<StudioUiSkinProduceResult> {
  // 1. Discard preview candidate
  if (req.action === "discard") {
    return host.trackProjectWrite(ctx, undefined, async () => {
      const existing = host.uiSkinPreviewCandidates.get(req.previewCandidateId);
      if (existing?.projectSessionId === ctx.projectSessionId) await releaseUiSkinPreview(host, ctx, existing);
      return {
        attemptId: req.previewCandidateId,
        committed: false,
        keptRevision: ctx.ledger.getProject(ctx.project.projectId)?.pointers.previewRev ?? 0,
        candidateId: req.previewCandidateId,
        discarded: true,
      };
    });
  }

  // 2. Rollback adopted UI skin (CreatorSession undo when unpromoted, or CAS revision rollback)
  if (req.action === "rollback") {
    const record = req.candidateId
      ? host.uiSkinRollbackRecords.get(req.candidateId)
      : [...host.uiSkinRollbackRecords.values()]
        .reverse()
        .find((entry) => entry.projectSessionId === ctx.projectSessionId);
    if ((!record && req.candidateId) || (record && (record.projectId !== ctx.project.projectId ||
        record.projectSessionId !== ctx.projectSessionId))) {
      throw new LedgerConflictError("UI 皮肤采用记录已过期或不属于当前项目会话");
    }

    return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const proj = ctx.ledger.getProject(ctx.project.projectId);
      if (!proj || (proj.pointers.previewRev ?? 0) !== req.expectedRevision || proj.pointers.casVersion !== req.expectedCasVersion) {
        throw new LedgerConflictError("项目版本已变更，无法回退 UI 皮肤");
      }
      const session = host.getCreatorSession?.();
      await session?.drain();
      abortController.signal.throwIfAborted();
      if (record && !record.promoted && record.sessionUndoOperationId) {
        if (!session || session.isClosed()) throw new Error("Active CreatorSession is unavailable to undo UI skin adoption");
        const undoRes = await session.undo(session.getEpoch(), record.sessionUndoOperationId);
        if (undoRes.result.status !== "accepted") {
          throw new LedgerConflictError(`无法撤销 UI 皮肤草稿（${undoRes.result.reason ?? "会话历史已变更"}）`);
        }
        host.uiSkinRollbackRecords.delete(record.candidateId);
        return {
          attemptId: undoRes.result.operationId,
          committed: false,
          keptRevision: req.expectedRevision,
          candidateId: record.candidateId,
          rolledBack: true,
          restoredRevision: record.rollbackTargetRevision,
          restoredVia: "creator-session-undo",
          sessionSnapshot: undoRes.snapshot,
        };
      }
      if (session?.getSnapshot().dirty) throw new LedgerConflictError("请先保存当前创作草稿，再回退 UI 皮肤版本");
      if (record && (record.committedRevision !== req.expectedRevision ||
          (req.targetRevision !== undefined && req.targetRevision !== record.rollbackTargetRevision))) {
        throw new LedgerConflictError("当前版本与 UI 皮肤采用记录不符，无法回退");
      }
      const targetRevision = req.targetRevision ?? record?.rollbackTargetRevision;
      if (!targetRevision || targetRevision <= 0) throw new Error("Rollback targetRevision must be a positive revision number");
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
    return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
      await pruneUiSkinPreviewCandidates(host, ctx);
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
  const providerFactory = host.mediaProviderFactory;
  if (!providerFactory) {
    throw new Error("未配置生图引擎：请先在「设置 → 服务商」连接支持图片能力的服务商，即可一键生成 2 资产 UI 皮肤。");
  }
  const outputs = resolveUiSkinOutputs(req);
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

    await host.getCreatorSession?.()?.drain();
    const draft = getDraftStamp(host);
    const requestFingerprint = sha256Hex(JSON.stringify({
      outputs, draft, theme: req.themePrompt, palette: req.palette, motif: req.motif, dpr: req.dpr,
      insets: req.insets, edgeMode: req.edgeMode, provider: req.providerId, model: req.modelId,
    }));
    const mediaId = `uiskin-${sha256Hex(JSON.stringify([
      ctx.projectSessionId, req.expectedRevision, req.expectedCasVersion, draft, idempotencyKey,
    ])).slice(0, 32)}`;
    await pruneUiSkinPreviewCandidates(host, ctx);
    const existingPin = [...host.uiSkinPreviewCandidates.values()].find(
      (pin) =>
        pin.idempotencyKey === idempotencyKey &&
        pin.projectSessionId === ctx.projectSessionId &&
        pin.expectedRevision === req.expectedRevision &&
        pin.expectedCasVersion === req.expectedCasVersion &&
        matchesDraft(pin, host),
    );
    if (existingPin) {
      if (existingPin.requestFingerprint !== requestFingerprint) {
        throw new LedgerConflictError("同一个 UI 皮肤请求标识不能用于不同的生成参数");
      }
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

    const handle = await providerFactory({ turnToken, projectId: ctx.project.projectId });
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
    const promptInputs = {
      themePrompt: req.themePrompt,
      ...(req.palette ? { palette: req.palette } : {}),
      ...(req.motif ? { motif: req.motif } : {}),
      projectName: ctx.project.name,
    };
    const prompts = buildUiSkinPrompts({ ...promptInputs, supportsNativeAlpha: capability.supportsNativeAlpha });
    const emblemPrompt = enrichImagePrompt(prompts.emblemPrompt, constraints?.artDirection ?? null).prompt;

    // Call 1 — Crest / Emblem
    const emblemOutcome = await handle.provider.generateImage(
      {
        slotId: outputs.emblemSlotId,
        prompt: emblemPrompt,
        ...(req.providerId ? { providerId: req.providerId } : {}),
        ...(req.modelId ? { modelId: req.modelId } : {}),
        aspectRatio: "1:1",
        transparentBackground: true,
        references: [],
        providerAccountId: handle.providerAccountId,
        idempotencyKey: `${mediaId}-emblem`,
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
    const emblemCleanPreview = prepareUiSkinImage(rawEmblemBytes);
    if (!emblemCleanPreview.ok) {
      throw new Error(`UI 皮肤徽章透明化验收未通过 (${emblemCleanPreview.code}): ${emblemCleanPreview.reason}`);
    }

    const frameProvider = emblemOutcome.provider || effectiveProviderId;
    const frameModel = emblemOutcome.model || effectiveModelId;
    const frameCapability = resolveImageModelCapability(frameProvider, frameModel);
    const framePrompt = enrichImagePrompt(buildUiSkinPrompts({
      ...promptInputs, supportsNativeAlpha: frameCapability.supportsNativeAlpha,
    }).framePrompt, constraints?.artDirection ?? null).prompt;

    // Call 2 — Front-On 9-Slice Frame referencing the cleaned emblem for palette/material coherence
    const frameOutcome = await handle.provider.generateImage(
      {
        slotId: outputs.frameSlotId,
        prompt: framePrompt,
        providerId: frameProvider,
        modelId: frameModel,
        aspectRatio: "4:3",
        transparentBackground: true,
        references: frameCapability.supportsInlineReferences ? [
          {
            role: "style-reference",
            mediaType: "image/png",
            bytesBase64: emblemCleanPreview.pngBuffer.toString("base64"),
          },
        ] : [],
        providerAccountId: handle.providerAccountId,
        idempotencyKey: `${mediaId}-frame`,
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

    const providerUsed = frameOutcome.provider || emblemOutcome.provider || effectiveProviderId;
    const modelUsed = frameOutcome.model || emblemOutcome.model || effectiveModelId;
    const totalCostUsd = (emblemOutcome.costUsd ?? 0) + (frameOutcome.costUsd ?? 0);

    // Shared 2-asset skin processor: native-alpha preservation / chroma cleanup + buildUiSkinDescriptor
    const processed = processUiSkinWithPreparedEmblem(emblemCleanPreview, {
      rawFrameBytes,
      themePrompt: req.themePrompt,
      provider: providerUsed,
      model: modelUsed,
      ...outputs,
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
      requestFingerprint,
      draft,
      expectedRevision: req.expectedRevision,
      expectedCasVersion: req.expectedCasVersion,
      provider: providerUsed,
      model: modelUsed,
      costUsd: totalCostUsd,
      signal,
    });
    host.uiSkinPreviewCandidates.set(pin.candidateId, pin);
    await pruneUiSkinPreviewCandidates(host, ctx);
    signal.throwIfAborted();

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
