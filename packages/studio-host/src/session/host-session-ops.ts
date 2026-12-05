import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type CreatorCheckpointResult,
  type CreatorSessionSnapshot,
  type DispatchEditCommandResponse,
  type EditCommand,
  type NaturalLanguageEditResolution,
} from "@pressmake/protocol";
import { copyTrackedWorkspace } from "@pressmake/core";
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
  assertNotClosing(ctx: OpenProjectSession): void;
  assertMatchingProjectId(ctx: OpenProjectSession, projectId: string, sessionId?: string): void;
  requireCreatorSession(): CreatorSession;
  submitTuningSave(req: SubmitTuningSaveRequest): Promise<{ committed: boolean; revision?: { revision: number } }>;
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
    return session.syncRuntimeEntities(req.syncEntities, session.getEpoch());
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
  bridge.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const session = bridge.requireCreatorSession();

  return session.createCheckpoint({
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

      let committedRevision: number | null = null;
      if (req.promoteToRevision) {
        const proj = ctx.ledger.getProject(ctx.project.projectId);
        if (proj && Object.keys(configDraft.values).length > 0) {
          const turnRes = await bridge.submitTuningSave({
            projectId: ctx.project.projectId,
            projectSessionId: ctx.projectSessionId,
            expectedRevision: proj.pointers.previewRev ?? 0,
            expectedCasVersion: proj.pointers.casVersion,
            tuningPatch: configDraft.values,
          });
          if (turnRes.committed && turnRes.revision) {
            committedRevision = turnRes.revision.revision;
          }
        }
      }
      return { ...(sourceRev ? { sourceRev } : {}), committedRevision };
    },
  });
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
