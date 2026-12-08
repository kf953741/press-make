import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  AssetsManifestSchema,
  CreatorCheckpointResultSchema,
  PersistedEditableDocumentSchema,
  assertSafeRelativePosixPath,
  type CreatorCheckpointResult,
  type CreatorSessionSnapshot,
  type DispatchEditCommandResponse,
  type EditCommand,
  type EditPatchValue,
  type EditableDocumentView,
  type NaturalLanguageEditResolution,
  type PersistedEditableDocument,
  type EditableAssetSlotBinding,
} from "@pressmake/protocol";
import { copyTrackedWorkspace, readRegularFileBounded, type TurnExecutionResult } from "@pressmake/core";
import type { OpenProjectSession } from "../host/types.js";
import {
  AckStageRevisionRequestSchema,
  CreateCreatorCheckpointRequestSchema,
  DispatchEditCommandRequestSchema,
  GetCreatorSessionStateRequestSchema,
  RedoEditCommandRequestSchema,
  ResolveDeclaredNaturalLanguageEditRequestSchema,
  UndoEditCommandRequestSchema,
  type AckStageRevisionRequest,
  type CreateCreatorCheckpointRequest,
  type DispatchEditCommandRequest,
  type GetCreatorSessionStateRequest,
  type RedoEditCommandRequest,
  type ResolveDeclaredNaturalLanguageEditRequest,
  type SubmitTuningSaveRequest,
  type UndoEditCommandRequest,
} from "../rpc.js";
import type { AckStageRevisionResult, CreatorSession } from "./creator-session.js";
import {
  syncStagedAssetsIntoCheckpointDir,
  type HostProjectMediaContext,
} from "./host-asset-adoption.js";
import { resolveDeclaredNaturalLanguageEdit } from "./natural-language-edit-router.js";

function tryParsePersistedEditableDocument(raw: string | null | undefined): PersistedEditableDocument | null {
  if (!raw) return null;
  try {
    const parsed = PersistedEditableDocumentSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function loadBaselineEditableDocument(
  ctx: Pick<OpenProjectSession, "project" | "canonicalWorkspaceDir" | "ledger" | "store">,
  workspaceOverrideDir?: string,
): Promise<PersistedEditableDocument | null> {
  const workspaceDir = workspaceOverrideDir ?? ctx.canonicalWorkspaceDir;
  const rawFromWorkspace = await readRegularFileBounded(path.join(workspaceDir, "src", "editable-document.json"), 2 * 1024 * 1024)
    .catch(() => null);
  const workspaceDoc = tryParsePersistedEditableDocument(rawFromWorkspace?.toString("utf8"));
  // A valid empty source document is authoritative. An older revision may contain deleted entities.
  if (workspaceDoc) return workspaceDoc;
  const previewRev = ctx.ledger.getProject(ctx.project.projectId)?.pointers.previewRev;
  const revision = previewRev == null ? null : ctx.ledger.getRevision(ctx.project.projectId, previewRev);
  if (!revision) return null;
  return tryParsePersistedEditableDocument(await ctx.store
    .readSourceFile(revision.sourceRev, "src/editable-document.json").catch(() => null));
}

export function mergePersistedEditableDocumentForSave(params: {
  readonly documentView: EditableDocumentView;
  readonly entityPatchOverlay: Record<string, Record<string, EditPatchValue>>;
  readonly previousDoc: PersistedEditableDocument | null;
}): PersistedEditableDocument {
  const { documentView, entityPatchOverlay, previousDoc } = params;
  const preservePreviousEntities = documentView.entities.length === 0 && previousDoc !== null;
  const entities = preservePreviousEntities ? previousDoc.entities : documentView.entities;
  const artRecipeId = documentView.artRecipeId || previousDoc?.artRecipeId;
  const cameraEntityId =
    documentView.cameraEntityId ||
    previousDoc?.cameraEntityId ||
    entities.find((e) => e.kind === "camera")?.entityId;
  const assetSlots =
    documentView.assetSlots.length > 0 ? documentView.assetSlots : (previousDoc?.assetSlots ?? []);
  const mergedOverlay = preservePreviousEntities
    ? { ...(previousDoc?.entityPatchOverlay ?? {}), ...entityPatchOverlay }
    : entityPatchOverlay;

  return PersistedEditableDocumentSchema.parse({
    schemaVersion: 1,
    ...(cameraEntityId ? { cameraEntityId } : {}),
    ...(artRecipeId ? { artRecipeId } : {}),
    entities,
    ...(assetSlots.length > 0 ? { assetSlots } : {}),
    ...(documentView.uiSkinDescriptors ? { uiSkinDescriptors: documentView.uiSkinDescriptors } : {}),
    entityPatchOverlay: mergedOverlay,
  });
}

export async function verifyCheckpointAssetBindings(
  ctx: Pick<OpenProjectSession, "store">,
  sourceRev: string,
  slots: readonly EditableAssetSlotBinding[],
  legacySourceRev?: string,
): Promise<void> {
  if (slots.length === 0) return;
  const source = await ctx.store.openSourceSnapshot(sourceRev);
  const byPath = new Map(source.files.map((file) => [file.path, file.sha256Hex]));
  const unmatched = slots.filter((slot) => {
    const file = assertSafeRelativePosixPath(slot.adoptedPath.replace(/^\.\//, ""));
    return byPath.get(file) !== slot.adoptedHash.toLowerCase();
  });
  if (unmatched.length === 0) return;
  // Old manifests may contain placeholder references. Preserve those exact declarations during unrelated edits.
  const legacyRaw = legacySourceRev ? await ctx.store.readSourceFile(legacySourceRev, "src/assets.manifest.json") : null;
  const legacyManifest = legacyRaw ? AssetsManifestSchema.safeParse(JSON.parse(legacyRaw)) : null;
  const legacySlots = new Map(legacyManifest?.success ? legacyManifest.data.slots.map((slot) => [slot.slotId, slot]) : []);
  for (const slot of unmatched) {
    const legacy = legacySlots.get(slot.slotId);
    if (!legacy || legacy.kind !== slot.kind || legacy.adoptedPath !== slot.adoptedPath || legacy.adoptedHash !== slot.adoptedHash) {
      throw new Error(`Checkpoint asset "${slot.slotId}" is missing from the sealed source or its digest differs`);
    }
  }
}

export interface HostCreatorSessionBridge {
  requireProject(): OpenProjectSession;
  assertWritable(ctx: OpenProjectSession): void;
  assertNotClosing(ctx: OpenProjectSession): void;
  assertMatchingProjectId(ctx: OpenProjectSession, projectId: string, sessionId?: string): void;
  requireCreatorSession(): CreatorSession;
  getDegradedSessionSnapshot?(ctx: OpenProjectSession): CreatorSessionSnapshot | null;
  getMediaContext?(): HostProjectMediaContext | null;
  runCheckpoint<T>(ctx: OpenProjectSession, task: () => Promise<T>): Promise<T>;
  submitTuningSave(req: SubmitTuningSaveRequest): Promise<{ committed: boolean; revision?: { revision: number } }>;
  promoteDocumentToRevision(params: {
    session: CreatorSession;
    documentRevision: number;
    ctx: OpenProjectSession;
    tuningPatch: Record<string, number | boolean>;
    editableDocument?: PersistedEditableDocument;
    label?: string;
    turnToken?: string;
  }): Promise<TurnExecutionResult>;
}

function assertSessionHealthyForWrite(session: CreatorSession): void {
  const handoff = session.getSnapshot().postCommitHandoff;
  if (handoff?.status === "reopen_failed") {
    const reason = handoff.reason?.trim();
    throw new Error(
      reason
        ? `CreatorSession is unavailable after commit (${reason})`
        : "CreatorSession is unavailable after commit",
    );
  }
}

export async function getCreatorSessionStateOp(
  bridge: HostCreatorSessionBridge,
  rawReq: GetCreatorSessionStateRequest,
): Promise<CreatorSessionSnapshot> {
  const req = GetCreatorSessionStateRequestSchema.parse(rawReq);
  const ctx = bridge.requireProject();
  bridge.assertNotClosing(ctx);
  bridge.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const degraded = bridge.getDegradedSessionSnapshot?.(ctx);
  if (degraded) return degraded;
  // A projection must pass the host write guard again when it reaches the front
  // of the session queue. Hold the project lease through any journal write.
  const session = bridge.requireCreatorSession();
  if (req.syncEntities?.length) {
    const currentSnap = session.getSnapshot();
    if (currentSnap.postCommitHandoff?.status === "reopen_failed") return currentSnap;
    bridge.assertWritable(ctx);
    return session.syncRuntimeEntities(req.syncEntities, req.projectSessionEpoch ?? -1, (write) => {
      bridge.assertNotClosing(ctx);
      bridge.assertWritable(ctx);
      return bridge.runCheckpoint(ctx, write);
    });
  }
  return session.getSnapshot();
}

export async function dispatchEditCommandOp(
  bridge: HostCreatorSessionBridge,
  rawReq: DispatchEditCommandRequest,
): Promise<DispatchEditCommandResponse> {
  const req = DispatchEditCommandRequestSchema.parse(rawReq);
  const ctx = bridge.requireProject();
  bridge.assertNotClosing(ctx);
  bridge.assertWritable(ctx);
  bridge.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const session = bridge.requireCreatorSession();
  assertSessionHealthyForWrite(session);
  return session.dispatchEditCommand(req.command);
}

export async function ackStageRevisionOp(
  bridge: HostCreatorSessionBridge,
  rawReq: AckStageRevisionRequest,
): Promise<AckStageRevisionResult> {
  const req = AckStageRevisionRequestSchema.parse(rawReq);
  const ctx = bridge.requireProject();
  bridge.assertNotClosing(ctx);
  bridge.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const session = bridge.requireCreatorSession();
  return session.ackStageRevision({
    projectSessionEpoch: req.projectSessionEpoch,
    appliedRevision: req.appliedRevision,
    ok: req.ok,
    ...(req.operationId ? { operationId: req.operationId } : {}),
    ...(req.entityId ? { entityId: req.entityId } : {}),
    ...(req.appliedProps ? { appliedProps: req.appliedProps } : {}),
    ...(req.applyPolicy ? { applyPolicy: req.applyPolicy } : {}),
    ...(req.error ? { error: req.error } : {}),
  });
}

export async function undoEditCommandOp(
  bridge: HostCreatorSessionBridge,
  rawReq: UndoEditCommandRequest,
): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }> {
  const req = UndoEditCommandRequestSchema.parse(rawReq);
  const ctx = bridge.requireProject();
  bridge.assertNotClosing(ctx);
  bridge.assertWritable(ctx);
  bridge.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const session = bridge.requireCreatorSession();
  assertSessionHealthyForWrite(session);
  if (req.discardDraftAtRevision !== undefined) {
    const revision = req.discardDraftAtRevision;
    return bridge.runCheckpoint(ctx, () => session.discardDraft(req.projectSessionEpoch ?? session.getEpoch(), revision));
  }
  return session.undo(req.projectSessionEpoch ?? session.getEpoch(), req.expectedOperationId);
}

export async function redoEditCommandOp(
  bridge: HostCreatorSessionBridge,
  rawReq: RedoEditCommandRequest,
): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }> {
  const req = RedoEditCommandRequestSchema.parse(rawReq);
  const ctx = bridge.requireProject();
  bridge.assertNotClosing(ctx);
  bridge.assertWritable(ctx);
  bridge.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const session = bridge.requireCreatorSession();
  assertSessionHealthyForWrite(session);
  return session.redo(req.projectSessionEpoch ?? session.getEpoch());
}

export async function createCreatorCheckpointOp(
  bridge: HostCreatorSessionBridge,
  rawReq: CreateCreatorCheckpointRequest,
): Promise<CreatorCheckpointResult> {
  const req = CreateCreatorCheckpointRequestSchema.parse(rawReq);
  const ctx = bridge.requireProject();
  bridge.assertNotClosing(ctx);
  bridge.assertWritable(ctx);
  bridge.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const session = bridge.requireCreatorSession();
  assertSessionHealthyForWrite(session);

  if (req.promoteToRevision) {
    const startMs = performance.now();
    if (
      req.projectSessionEpoch !== undefined &&
      req.projectSessionEpoch !== session.getEpoch()
    ) {
      return CreatorCheckpointResultSchema.parse({
        ok: false,
        documentRevision: session.getDocumentRevision(),
        committedRevision: null,
        persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
        snapshot: session.getSnapshot(),
        reason: `Stale projectSessionEpoch=${req.projectSessionEpoch}`,
      });
    }
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj || (proj.pointers.previewRev === null && ctx.project.skeletonId === "blank")) {
      return CreatorCheckpointResultSchema.parse({
        ok: false,
        documentRevision: session.getDocumentRevision(),
        committedRevision: null,
        persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
        snapshot: session.getSnapshot(),
        reason: "Create the first playable version of the blank project before promoting a draft",
      });
    }

    let snap: CreatorSessionSnapshot = session.getSnapshot();
    let turnRes: TurnExecutionResult;
    try {
      const previousEditableDoc = await loadBaselineEditableDocument(ctx);
      const captured = await session.captureForPromotion(({ snapshot, configDraft, baseValues }) => {
        bridge.assertNotClosing(ctx);
        bridge.assertMatchingProjectId(bridge.requireProject(), req.projectId, req.projectSessionId);
        bridge.assertWritable(ctx);
        if (req.expectedSlotPreview) {
          const expected = req.expectedSlotPreview;
          const pointers = ctx.ledger.getProject(ctx.project.projectId)?.pointers;
          const slot = snapshot.documentView.assetSlots.find((entry) => entry.slotId === expected.slotId);
          if (pointers?.previewRev !== expected.revision || pointers.casVersion !== expected.casVersion ||
              slot?.adoptedHash !== expected.adoptedHash || slot.adoptedPath !== expected.adoptedPath) {
            throw new Error("The asset slot or its base revision changed before saving the preview");
          }
        }
        const tuningPatch: Record<string, number | boolean> = {};
        for (const [key, value] of Object.entries(configDraft.values)) {
          if (baseValues[key] !== value) tuningPatch[key] = value;
        }
        const hasEditableDocPayload =
          snapshot.documentView.entities.length > 0 ||
          Boolean(snapshot.documentView.artRecipeId) ||
          snapshot.documentView.assetSlots.length > 0 ||
          previousEditableDoc !== null;
        const editableDocument = hasEditableDocPayload
          ? mergePersistedEditableDocumentForSave({
              documentView: snapshot.documentView,
              entityPatchOverlay: {},
              previousDoc: previousEditableDoc,
            })
          : undefined;
        if (!Object.keys(tuningPatch).length && !editableDocument) throw new Error("No declared parameter or object changes to promote");
        return { snapshot, turn: bridge.promoteDocumentToRevision({ ctx, session, documentRevision: snapshot.documentRevision, tuningPatch,
          ...(editableDocument ? { editableDocument } : {}), ...(req.label ? { label: req.label } : {}),
          ...(req.turnToken ? { turnToken: req.turnToken } : {}) }) };
      });
      snap = captured.snapshot;
      turnRes = await captured.turn;
    } catch (error) {
      return CreatorCheckpointResultSchema.parse({ ok: false, documentRevision: snap.documentRevision,
        committedRevision: null, persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
        snapshot: session.getSnapshot(), reason: error instanceof Error ? error.message : String(error) });
    }

    if (!turnRes.committed || !turnRes.revision) {
      return CreatorCheckpointResultSchema.parse({
        ok: false,
        documentRevision: session.getDocumentRevision(),
        committedRevision: null,
        persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
        snapshot: session.getSnapshot(),
        reason: turnRes.errorMessage ?? "Promotion gate rejected document revision",
      });
    }

    const checkpointId = `chk-v${turnRes.revision.revision}-${randomUUID().slice(0, 8)}`;
    let activeSession: CreatorSession | null = null;
    try {
      if (bridge.requireProject() === ctx) activeSession = bridge.requireCreatorSession();
    } catch { /* The original project may have closed after committing. */ }
    let checkpointWarning: string | undefined;
    try { await (activeSession ?? session).appendCheckpointRecord({
      checkpointId,
      projectId: ctx.project.projectId,
      documentRevision: snap.documentRevision,
      sourceRev: turnRes.revision.sourceRev,
      committedRevision: turnRes.revision.revision,
      ...(req.label ? { label: req.label } : {}),
      createdAt: new Date().toISOString(),
    }); } catch (error) {
      // CAS + SQLite have already committed the complete version. A failed
      // auxiliary index must not be reported as an uncommitted/rejected edit.
      checkpointWarning = `版本已保存；快照记录写入失败：${error instanceof Error ? error.message : String(error)}`;
    }
    return CreatorCheckpointResultSchema.parse({
      ok: true,
      ...(!checkpointWarning ? { checkpointId } : { reason: checkpointWarning }),
      documentRevision: snap.documentRevision,
      committedRevision: turnRes.revision.revision,
      persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
      snapshot: activeSession?.getSnapshot() ?? snap,
    });
  }

  return bridge.runCheckpoint(ctx, () => session.createCheckpoint({
    ...(req.projectSessionEpoch !== undefined ? { projectSessionEpoch: req.projectSessionEpoch } : {}),
    ...(req.label ? { label: req.label } : {}),
    persistToCas: async ({ configDraft, entityPatchOverlay, documentView }) => {
      // Snapshot declarative draft state into immutable CAS WITHOUT modifying sealed live workspace!
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pm-creator-chk-"));
      let sourceRev: string | undefined;
      try {
        await copyTrackedWorkspace(ctx.canonicalWorkspaceDir, tmpDir);
        await writeFile(
          path.join(tmpDir, "src", "config.json"),
          `${JSON.stringify(configDraft, null, 2)}\n`,
          "utf8",
        );
        const previousEditableDoc = await loadBaselineEditableDocument(ctx, tmpDir);
        if (
          Object.keys(entityPatchOverlay).length > 0 ||
          documentView.entities.length > 0 ||
          Boolean(documentView.artRecipeId) ||
          documentView.assetSlots.length > 0 ||
          previousEditableDoc !== null
        ) {
          const mergedEditableDoc = mergePersistedEditableDocumentForSave({
            documentView,
            entityPatchOverlay,
            previousDoc: previousEditableDoc,
          });
          await writeFile(
            path.join(tmpDir, "src", "editable-document.json"),
            `${JSON.stringify(mergedEditableDoc, null, 2)}\n`,
            "utf8",
          );
        }
        await syncStagedAssetsIntoCheckpointDir({
          tmpDir,
          slots: documentView.assetSlots,
          uiSkinDescriptors: documentView.uiSkinDescriptors,
          mediaContext: bridge.getMediaContext?.() ?? null,
        });
        const snap = await ctx.store.snapshotSource(tmpDir);
        const previewRevision = ctx.ledger.getProject(ctx.project.projectId)?.pointers.previewRev;
        const legacySourceRev = previewRevision == null ? undefined : ctx.ledger.getRevision(ctx.project.projectId, previewRevision)?.sourceRev;
        await verifyCheckpointAssetBindings(ctx, snap.sourceRev, documentView.assetSlots, legacySourceRev);
        sourceRev = snap.sourceRev;
      } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }

      return { ...(sourceRev ? { sourceRev } : {}), committedRevision: null };
    },
  }));
}

export async function resolveDeclaredNaturalLanguageEditOp(
  bridge: HostCreatorSessionBridge,
  rawReq: ResolveDeclaredNaturalLanguageEditRequest,
): Promise<NaturalLanguageEditResolution> {
  const req = ResolveDeclaredNaturalLanguageEditRequestSchema.parse(rawReq);
  const ctx = bridge.requireProject();
  bridge.assertNotClosing(ctx);
  bridge.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const session = bridge.requireCreatorSession();
  const snap = session.getSnapshot();
  return resolveDeclaredNaturalLanguageEdit({
    text: req.text,
    documentView: snap.documentView,
    projectSessionEpoch: snap.projectSessionEpoch,
    ...(req.selectedEntityId !== undefined ? { selectedEntityId: req.selectedEntityId } : {}),
    ...(req.operationId ? { operationId: req.operationId } : {}),
  });
}
