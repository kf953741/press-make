import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  CreatorCheckpointResultSchema,
  PersistedEditableDocumentSchema,
  type CreatorCheckpointResult,
  type CreatorSessionSnapshot,
  type DispatchEditCommandResponse,
  type EditCommand,
  type NaturalLanguageEditResolution,
  type PersistedEditableDocument,
} from "@pressmake/protocol";
import { copyTrackedWorkspace, type TurnExecutionResult } from "@pressmake/core";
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
import { resolveDeclaredNaturalLanguageEdit } from "./natural-language-edit-router.js";

export interface HostCreatorSessionBridge {
  requireProject(): OpenProjectSession;
  assertWritable(ctx: OpenProjectSession): void;
  assertNotClosing(ctx: OpenProjectSession): void;
  assertMatchingProjectId(ctx: OpenProjectSession, projectId: string, sessionId?: string): void;
  requireCreatorSession(): CreatorSession;
  runCheckpoint(ctx: OpenProjectSession, task: () => Promise<CreatorCheckpointResult>): Promise<CreatorCheckpointResult>;
  submitTuningSave(req: SubmitTuningSaveRequest): Promise<{ committed: boolean; revision?: { revision: number } }>;
  promoteDocumentToRevision(params: {
    ctx: OpenProjectSession;
    tuningPatch: Record<string, number | boolean>;
    editableDocument?: PersistedEditableDocument;
    label?: string;
  }): Promise<TurnExecutionResult>;
}

export async function getCreatorSessionStateOp(
  bridge: HostCreatorSessionBridge,
  rawReq: GetCreatorSessionStateRequest,
): Promise<CreatorSessionSnapshot> {
  const req = GetCreatorSessionStateRequestSchema.parse(rawReq);
  const ctx = bridge.requireProject();
  bridge.assertNotClosing(ctx);
  bridge.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const session = bridge.requireCreatorSession();
  if (req.syncEntities && req.syncEntities.length > 0) {
    return session.syncRuntimeEntities(req.syncEntities, req.projectSessionEpoch ?? -1);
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
  return session.undo(req.projectSessionEpoch ?? session.getEpoch());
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
    if (!proj || proj.pointers.previewRev === null) {
      return CreatorCheckpointResultSchema.parse({
        ok: false,
        documentRevision: session.getDocumentRevision(),
        committedRevision: null,
        persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
        snapshot: session.getSnapshot(),
        reason: "Cannot promote revision before initial v1 exists; save a draft checkpoint first",
      });
    }

    const snap = session.getSnapshot();
    const baseValues = session.getBaseConfigValues();
    const configDraft = session.getConfigDraft();
    const overlay = session.getEntityPatchOverlay();
    const tuningPatch: Record<string, number | boolean> = {};
    for (const [k, v] of Object.entries(configDraft.values)) {
      if (baseValues[k] !== v) tuningPatch[k] = v;
    }
    const hasEntities = snap.documentView.entities.length > 0 || Object.keys(overlay).length > 0;
    const editableDocument = hasEntities
      ? PersistedEditableDocumentSchema.parse({
          schemaVersion: 1,
          ...(snap.documentView.cameraEntityId ? { cameraEntityId: snap.documentView.cameraEntityId } : {}),
          entities: snap.documentView.entities,
          entityPatchOverlay: {},
        })
      : undefined;

    if (Object.keys(tuningPatch).length === 0 && !editableDocument) {
      return CreatorCheckpointResultSchema.parse({
        ok: false,
        documentRevision: session.getDocumentRevision(),
        committedRevision: null,
        persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
        snapshot: snap,
        reason: "No declared parameter or object changes to promote",
      });
    }

    let turnRes: TurnExecutionResult;
    try {
      turnRes = await bridge.promoteDocumentToRevision({
        ctx,
        tuningPatch,
        ...(editableDocument ? { editableDocument } : {}),
        ...(req.label ? { label: req.label } : {}),
      });
    } catch (err) {
      return CreatorCheckpointResultSchema.parse({
        ok: false,
        documentRevision: session.getDocumentRevision(),
        committedRevision: null,
        persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
        snapshot: session.getSnapshot(),
        reason: err instanceof Error ? err.message : String(err),
      });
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
    const activeSession = bridge.requireCreatorSession();
    await activeSession.appendCheckpointRecord({
      checkpointId,
      projectId: ctx.project.projectId,
      documentRevision: snap.documentRevision,
      sourceRev: turnRes.revision.sourceRev,
      committedRevision: turnRes.revision.revision,
      ...(req.label ? { label: req.label } : {}),
      createdAt: new Date().toISOString(),
    });
    return CreatorCheckpointResultSchema.parse({
      ok: true,
      checkpointId,
      documentRevision: snap.documentRevision,
      committedRevision: turnRes.revision.revision,
      persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
      snapshot: activeSession.getSnapshot(),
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
        if (Object.keys(entityPatchOverlay).length > 0 || documentView.entities.length > 0) {
          await writeFile(
            path.join(tmpDir, "src", "editable-document.json"),
            `${JSON.stringify(
              {
                schemaVersion: 1,
                cameraEntityId: documentView.cameraEntityId,
                entities: documentView.entities,
                entityPatchOverlay,
              },
              null,
              2,
            )}\n`,
            "utf8",
          );
        }
        const snap = await ctx.store.snapshotSource(tmpDir);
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
