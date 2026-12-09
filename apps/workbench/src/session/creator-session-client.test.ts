import { describe, expect, it, vi } from "vitest";
import type {
  CreatorSessionSnapshot,
  DispatchEditCommandResponse,
  EditCommand,
  NaturalLanguageEditResolution,
} from "@pressmake/protocol";
import { getSelectedObjectAssetSlot, getSelectedObjectTuningKeys } from "../creator-flow.js";
import { projectPostCommitDraftHandoff } from "../turns.js";
import type { SingleStageController } from "../stage-controller.js";
import type { PressMakeDesktopBridge, ProjectedStageObject, StageProjectionSnapshot, StudioProjectSnapshot } from "../types.js";
import {
  CreatorSessionClient,
  buildStageProjectionDeclarationSignature,
  isMatchingStageAck,
} from "./creator-session-client.js";

function makeSessionSnapshot(overrides?: Partial<CreatorSessionSnapshot>): CreatorSessionSnapshot {
  return {
    projectId: "proj-1",
    projectSessionId: "sess-1",
    projectSessionEpoch: 3,
    documentRevision: 1,
    activeRuntimeRevision: 1,
    lastStageAckRevision: 1,
    dirty: false,
    canUndo: false,
    canRedo: false,
    undoCount: 0,
    redoCount: 0,
    lastCheckpointId: null,
    documentView: {
      schemaVersion: 1,
      projectId: "proj-1",
      engineId: "three-3d",
      skeletonId: "skyward-drift",
      documentRevision: 1,
      specs: [
        {
          key: "turnRate",
          label: "转向灵敏度",
          type: "number",
          min: 1,
          max: 5,
          step: 0.25,
          defaultValue: 3,
          category: "feel",
        },
      ],
      values: { turnRate: 3 },
      entities: [
        {
          entityId: "hero-kart",
          sceneId: "main",
          label: "主角卡丁车",
          kind: "vehicle",
          tuningKeys: ["turnRate"],
          assetSlotId: "hero-kart-slot",
          editableProps: [
            { key: "color", label: "颜色", group: "material", type: "color", applyPolicy: "live" },
          ],
          props: { color: "#ef4444" },
        },
      ],
      assetSlots: [],
      cameraEntityId: "main-camera",
    },
    ...overrides,
  };
}

describe("Workbench Phase 1 CreatorSessionClient & explicit stage bindings", () => {
  it("queues saving after pending edits and returns an explicit checkpoint failure", async () => {
    const snapshot = makeSessionSnapshot();
    let finish!: () => void;
    const heldEdit = new Promise<void>(resolve => { finish = resolve; });
    const desktop = {
      getCreatorSessionState: vi.fn(async () => snapshot),
      dispatchEditCommand: vi.fn(async () => { await heldEdit; return { snapshot, result: {
        status: "accepted", operationId: "one", normalizedPatch: { turnRate: 4 }, documentRevision: 1,
        impactScope: "declared_param", requiresBuild: false, applyPolicy: "live",
      } }; }),
      createCreatorCheckpoint: vi.fn(async () => { throw new Error("read-only project"); }),
    } as unknown as PressMakeDesktopBridge;
    const project = { project: { projectId: "proj-1" }, projectSessionId: "sess-1" } as StudioProjectSnapshot;
    const client = new CreatorSessionClient({ desktop, stage: { getBridgeMode: () => "legacy" } as unknown as SingleStageController,
      getProjectSnapshot: () => project });
    await client.syncFromProject(project);
    const edit = client.dispatchEdit({ target: { kind: "param", key: "turnRate" }, patch: { turnRate: 4 }, source: "slider" });
    const save = client.createCheckpoint({ promoteToRevision: true, turnToken: "save-token" });
    await Promise.resolve();
    expect(desktop.createCreatorCheckpoint).not.toHaveBeenCalled();
    finish();
    await edit;
    expect(await save).toMatchObject({ ok: false, reason: "read-only project" });
    expect(desktop.createCreatorCheckpoint).toHaveBeenCalledWith(expect.objectContaining({ turnToken: "save-token" }));
  });
  it("does not dispatch a resolved old-project intent into the newly opened project", async () => {
    let project = { project: { projectId: "proj-1" }, projectSessionId: "sess-1" } as StudioProjectSnapshot;
    let finish!: (resolution: NaturalLanguageEditResolution) => void;
    const desktop = {
      getCreatorSessionState: vi.fn(async () => makeSessionSnapshot()),
      resolveDeclaredNaturalLanguageEdit: vi.fn(() => new Promise<NaturalLanguageEditResolution>(resolve => { finish = resolve; })),
      dispatchEditCommand: vi.fn(),
    } as unknown as PressMakeDesktopBridge;
    const stage = { getBridgeMode: () => "connected", bridge: { patchObject: vi.fn() } } as unknown as SingleStageController;
    const client = new CreatorSessionClient({ desktop, stage, getProjectSnapshot: () => project });
    await client.syncFromProject(project);
    const pending = client.resolveAndDispatchNaturalLanguage("把卡丁车改成天蓝色");
    project = { project: { projectId: "proj-2" }, projectSessionId: "sess-2" } as StudioProjectSnapshot;
    client.reset();
    finish({ kind: "edit_command", command: { operationId: "late", projectSessionEpoch: 3,
      expectedDocumentRevision: 1, target: { kind: "material", entityId: "hero-kart" },
      patch: { color: "#38bdf8" }, source: "chat", applyPolicy: "live" },
      summary: "late", matchedField: "hero-kart.color", confidence: "exact", usedRemoteModel: false });
    expect((await pending).handled).toBe(true);
    expect(desktop.dispatchEditCommand).not.toHaveBeenCalled();
    expect(client.getSnapshot()).toBeNull();
  });

  it("serializes slider input and does not overwrite a revision conflict", async () => {
    let snap = makeSessionSnapshot();
    const revisions: number[] = [];
    let conflict = false;
    const desktop = {
      getCreatorSessionState: vi.fn(async () => snap),
      dispatchEditCommand: vi.fn(async ({ command }: { command: EditCommand }) => {
        revisions.push(command.expectedDocumentRevision);
        await Promise.resolve();
        if (conflict) return { result: { status: "rejected", operationId: command.operationId,
          rejectionCode: "REVISION_CONFLICT", reason: "Concurrent edit", impactScope: "declared_param",
          documentRevision: snap.documentRevision, requiresBuild: false, applyPolicy: "live" }, snapshot: snap };
        snap = { ...snap, documentRevision: snap.documentRevision + 1 };
        return { result: { status: "accepted", operationId: command.operationId, normalizedPatch: command.patch,
          impactScope: "declared_param", documentRevision: snap.documentRevision, requiresBuild: false,
          applyPolicy: "live" }, snapshot: snap };
      }),
    } as unknown as PressMakeDesktopBridge;
    const project = { project: { projectId: "proj-1" }, projectSessionId: "sess-1" } as StudioProjectSnapshot;
    const client = new CreatorSessionClient({ desktop, stage: { getBridgeMode: () => "disconnected" } as unknown as SingleStageController,
      getProjectSnapshot: () => project });
    await client.syncFromProject(project);
    const options = { target: { kind: "param" as const, key: "turnRate" }, source: "slider" as const, coalesceKey: "one-drag" };
    await Promise.all([client.dispatchEdit({ ...options, patch: { turnRate: 3.5 } }), client.dispatchEdit({ ...options, patch: { turnRate: 4 } })]);
    expect(revisions).toEqual([1, 2]);
    conflict = true;
    expect((await client.dispatchEdit({ ...options, patch: { turnRate: 4.5 } })).ok).toBe(false);
    expect(desktop.dispatchEditCommand).toHaveBeenCalledTimes(3);
  });
  it("prefers explicit stage-bridge tuningKeys and assetSlotId over name-similarity guessing", () => {
    const annotatedObj: ProjectedStageObject = {
      objectId: "opaque-node-42",
      label: "Custom Widget",
      kind: "prop",
      tuningKeys: ["turnRate"],
      assetSlotId: "hero-kart-slot",
    };

    const keys = getSelectedObjectTuningKeys(annotatedObj, [
      { key: "widgetSpeed", label: "Widget Speed", type: "number", min: 1, max: 10, step: 1, defaultValue: 5, category: "feel" },
      { key: "turnRate", label: "转向灵敏度", type: "number", min: 1, max: 5, step: 0.25, defaultValue: 3, category: "feel" },
    ]);
    expect(keys).toEqual(["turnRate"]);

    const slot = getSelectedObjectAssetSlot(annotatedObj, [
      {
        slotId: "custom-widget-decoy",
        kind: "sprite",
        label: "Custom Widget",
        adoptedPath: "assets/widget.png",
        adoptedHash: "a".repeat(64),
        expectedWidth: 64,
        expectedHeight: 64,
        maxAspectDelta: 0.2,
        provenance: { source: "procedural", license: "MIT" },
      },
      {
        slotId: "hero-kart-slot",
        kind: "sprite",
        label: "Kart",
        adoptedPath: "assets/kart.png",
        adoptedHash: "b".repeat(64),
        expectedWidth: 64,
        expectedHeight: 64,
        maxAspectDelta: 0.2,
        provenance: { source: "procedural", license: "MIT" },
      },
    ]);
    expect(slot).toBe("hero-kart-slot");
  });

  it("dispatches EditCommand, applies patch to stage bridge, acknowledges Stage ACK, and routes NL edits without AI turn", async () => {
    let currentSnap = makeSessionSnapshot();
    const ackCalls: unknown[] = [];

    const desktop = {
      getCreatorSessionState: vi.fn(async () => currentSnap),
      dispatchEditCommand: vi.fn(async ({ command }): Promise<DispatchEditCommandResponse> => {
        const nextRev = currentSnap.documentRevision + 1;
        currentSnap = makeSessionSnapshot({
          documentRevision: nextRev,
          dirty: true,
          canUndo: true,
          undoCount: currentSnap.undoCount + 1,
        });
        return {
          result: {
            status: "accepted",
            operationId: command.operationId,
            normalizedPatch: command.patch,
            impactScope: "object_prop",
            documentRevision: nextRev,
            requiresBuild: false,
            applyPolicy: "live",
          },
          snapshot: currentSnap,
        };
      }),
      ackStageRevision: vi.fn(async (req) => {
        ackCalls.push(req);
        currentSnap = makeSessionSnapshot({
          ...currentSnap,
          lastStageAckRevision: req.appliedRevision,
          activeRuntimeRevision: req.appliedRevision,
        });
        return {
          accepted: true,
          ack: {
            ok: req.ok,
            appliedRevision: req.appliedRevision,
            entityId: req.entityId,
            appliedProps: req.appliedProps ?? {},
            applyPolicy: req.applyPolicy ?? "live",
          },
          snapshot: currentSnap,
        };
      }),
      undoEditCommand: vi.fn(async () => {
        const nextRev = currentSnap.documentRevision + 1;
        const appliedCommand: EditCommand = {
          operationId: "undo-1",
          projectSessionEpoch: 3,
          expectedDocumentRevision: currentSnap.documentRevision,
          target: { kind: "material", entityId: "hero-kart" },
          patch: { color: "#ef4444" },
          applyPolicy: "live",
          source: "undo_redo",
        };
        currentSnap = makeSessionSnapshot({
          documentRevision: nextRev,
          canUndo: false,
          canRedo: true,
          undoCount: 0,
          redoCount: 1,
        });
        return {
          result: {
            status: "accepted" as const,
            operationId: "undo-1",
            normalizedPatch: { color: "#ef4444" },
            impactScope: "object_prop" as const,
            documentRevision: nextRev,
            requiresBuild: false,
            applyPolicy: "live" as const,
          },
          snapshot: currentSnap,
          appliedCommand,
        };
      }),
      resolveDeclaredNaturalLanguageEdit: vi.fn(async ({ text }): Promise<NaturalLanguageEditResolution> => {
        if (text.includes("天蓝色")) {
          return {
            kind: "edit_command",
            command: {
              operationId: "nl-color-1",
              projectSessionEpoch: 3,
              expectedDocumentRevision: currentSnap.documentRevision,
              target: { kind: "material", entityId: "hero-kart" },
              patch: { color: "#38bdf8" },
              applyPolicy: "live",
              source: "chat",
            },
            summary: "已将主角卡丁车颜色改为天蓝色",
            matchedField: "hero-kart.color",
            confidence: "exact",
            usedRemoteModel: false,
          };
        }
        return {
          kind: "not_declared",
          reason: "Requires behavior code changes",
          impactScope: "behavior_code",
          suggestedPath: "coding_agent",
        };
      }),
    } as unknown as PressMakeDesktopBridge;

    const patchObjectMock = vi.fn(
      async (
        objectId: string,
        patch: Record<string, unknown>,
        opts?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
      ) => ({
        ok: true,
        objectId,
        appliedKeys: Object.keys(patch),
        rejectedKeys: [],
        props: patch,
        appliedRevision: opts?.documentRevision ?? 0,
        applyPolicy: opts?.applyPolicy ?? ("live" as const),
        ack: {
          ok: true,
          ...(opts?.operationId ? { operationId: opts.operationId } : {}),
          appliedRevision: opts?.documentRevision ?? 0,
          entityId: objectId,
          appliedProps: patch,
          applyPolicy: opts?.applyPolicy ?? ("live" as const),
        },
      }),
    );

    const stage = {
      getBridgeMode: () => "connected",
      bridge: {
        tune: vi.fn(),
        patchObject: patchObjectMock,
      },
    } as unknown as SingleStageController;

    const projectSnap = {
      project: { projectId: "proj-1" },
      projectSessionId: "sess-1",
    } as unknown as StudioProjectSnapshot;

    const client = new CreatorSessionClient({
      desktop,
      stage,
      getProjectSnapshot: () => projectSnap,
    });

    await client.syncFromProject(projectSnap);
    expect(client.getSnapshot()?.projectSessionEpoch).toBe(3);

    // 1. Natural language declared edit -> handled locally with Stage ACK
    const nlHit = await client.resolveAndDispatchNaturalLanguage("把主角卡丁车改成天蓝色");
    expect(nlHit.handled).toBe(true);
    expect(nlHit.outcome?.stageAckConfirmed).toBe(true);
    expect(patchObjectMock).toHaveBeenCalledWith(
      "hero-kart",
      { color: "#38bdf8" },
      expect.objectContaining({ documentRevision: 2, operationId: "nl-color-1" }),
    );
    expect(ackCalls).toHaveLength(1);
    expect(client.getSnapshot()?.lastStageAckRevision).toBe(2);

    // 2. Undeclared behavior change -> honestly returns handled=false for coding-agent fallback
    const nlMiss = await client.resolveAndDispatchNaturalLanguage("新增一个二段跳连击机制");
    expect(nlMiss.handled).toBe(false);
    expect(nlMiss.kind).toBe("not_declared");

    // 3. Undo drives stage hot-sync + ACK
    const undoOut = await client.undo();
    expect(undoOut.ok).toBe(true);
    expect(undoOut.stageAckConfirmed).toBe(true);
    expect(patchObjectMock).toHaveBeenLastCalledWith(
      "hero-kart",
      { color: "#ef4444" },
      expect.objectContaining({ documentRevision: 3, operationId: "undo-1" }),
    );
    expect(client.getSnapshot()?.lastStageAckRevision).toBe(3);
  });

  it("enforces honest Stage + Host ACK matching, rejects forged/missing/ACK_COMMAND_MISMATCH/post-remount ACKs, and re-verifies beforeDispatch inside mutation chain", async () => {
    let currentSnap = makeSessionSnapshot({ documentRevision: 1 });
    let mountGeneration = 7;
    let stageColor = "#38bdf8";
    let ackMode:
      | "ok"
      | "no_op"
      | "missing_stage_ack"
      | "forged_op"
      | "wrong_entity"
      | "wrong_revision"
      | "wrong_value"
      | "wrong_policy"
      | "contradictory_stage_status"
      | "host_mismatch"
      | "remount_during_dispatch"
      | "remount_during_patch"
      | "remount_during_host_ack" = "ok";

    const desktop = {
      getCreatorSessionState: vi.fn(async () => currentSnap),
      dispatchEditCommand: vi.fn(async ({ command }): Promise<DispatchEditCommandResponse> => {
        const nextRev = currentSnap.documentRevision + 1;
        currentSnap = makeSessionSnapshot({
          documentRevision: nextRev,
          dirty: true,
          canUndo: true,
          undoCount: currentSnap.undoCount + 1,
        });
        if (ackMode === "remount_during_dispatch") mountGeneration += 1;
        return {
          result: {
            status: "accepted",
            operationId: command.operationId,
            normalizedPatch: command.patch,
            impactScope: "object_prop",
            documentRevision: nextRev,
            requiresBuild: false,
            applyPolicy: "live",
          },
          snapshot: currentSnap,
        };
      }),
      ackStageRevision: vi.fn(async (req) => {
        if (ackMode === "host_mismatch") {
          return {
            accepted: false,
            reason: "ACK_COMMAND_MISMATCH",
            ack: {
              ok: req.ok,
              ...(req.operationId ? { operationId: req.operationId } : {}),
              appliedRevision: req.appliedRevision,
              ...(req.entityId ? { entityId: req.entityId } : {}),
              appliedProps: req.appliedProps ?? {},
              applyPolicy: req.applyPolicy ?? "live",
            },
            snapshot: currentSnap,
          };
        }
        if (ackMode === "remount_during_host_ack") {
          mountGeneration += 1;
        }
        currentSnap = makeSessionSnapshot({
          ...currentSnap,
          lastStageAckRevision: req.appliedRevision,
          activeRuntimeRevision: req.appliedRevision,
        });
        return {
          accepted: true,
          ack: {
            ok: req.ok,
            ...(req.operationId ? { operationId: req.operationId } : {}),
            appliedRevision: req.appliedRevision,
            ...(req.entityId ? { entityId: req.entityId } : {}),
            appliedProps: req.appliedProps ?? {},
            applyPolicy: req.applyPolicy ?? "live",
          },
          snapshot: currentSnap,
        };
      }),
    } as unknown as PressMakeDesktopBridge;

    const patchObject = vi.fn(
      async (
        entityId: string,
        patch: Record<string, unknown>,
        meta: { documentRevision: number; operationId: string; applyPolicy: "live" | "next_restart" },
      ) => {
        if (ackMode === "missing_stage_ack") return null;
        if (ackMode === "remount_during_patch") {
          mountGeneration += 1;
        }
        if (ackMode === "ok" && typeof patch.color === "string") stageColor = patch.color;
        return {
          ok: ackMode !== "contradictory_stage_status",
          objectId: entityId,
          appliedKeys: Object.keys(patch),
          rejectedKeys: [],
          props: patch,
          appliedRevision: meta.documentRevision,
          applyPolicy: meta.applyPolicy,
          ack: {
            ok: true,
            operationId: ackMode === "forged_op" ? "forged-op" : meta.operationId,
            appliedRevision: ackMode === "wrong_revision" ? meta.documentRevision + 1 : meta.documentRevision,
            entityId: ackMode === "wrong_entity" ? "other-entity" : entityId,
            appliedProps: ackMode === "wrong_value" ? { color: "#000000" } : patch,
            applyPolicy: ackMode === "wrong_policy" ? ("next_restart" as const) : meta.applyPolicy,
          },
        };
      },
    );

    const readPointEditFrame = vi.fn(async () => ({
      appliedRevision: currentSnap.documentRevision,
      objects: [{ objectId: "hero-kart", props: { color: stageColor } }],
    }));
    const stage = {
      getBridgeMode: () => "connected",
      getMountGeneration: () => mountGeneration,
      isCandidatePreview: () => false,
      bridge: { tune: vi.fn(), patchObject, readPointEditFrame },
    } as unknown as SingleStageController;

    const project = {
      project: { projectId: "proj-1" },
      projectSessionId: "sess-1",
    } as unknown as StudioProjectSnapshot;

    const client = new CreatorSessionClient({
      desktop,
      stage,
      getProjectSnapshot: () => project,
    });
    await client.syncFromProject(project);

    // Helper unit check
    expect(
      isMatchingStageAck(
        { ok: true, operationId: "op-1", appliedRevision: 2, entityId: "hero-kart", appliedProps: { color: "#ef4444" }, applyPolicy: "live" },
        { documentRevision: 2, operationId: "op-1", applyPolicy: "live", entityId: "hero-kart", normalizedPatch: { color: "#ef4444" } },
      ),
    ).toBe(true);
    expect(
      isMatchingStageAck(
        { ok: true, operationId: "op-1", appliedRevision: 2, entityId: "hero-kart", appliedProps: { color: "#000000" }, applyPolicy: "live" },
        { documentRevision: 2, operationId: "op-1", applyPolicy: "live", entityId: "hero-kart", normalizedPatch: { color: "#ef4444" } },
      ),
    ).toBe(false);

    // 1. Clean matching Stage ACK + Host accepted=true => confirmed!
    ackMode = "ok";
    const okRes = await client.dispatchEdit({
      target: { kind: "material", entityId: "hero-kart" },
      patch: { color: "#0ea5e9" },
      source: "chat",
      verifyRuntimeValue: true,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.stageAckConfirmed).toBe(true);
    expect(okRes.stageAck?.ok).toBe(true);

    // Matching echoes and revision are insufficient when the setter is a no-op.
    (desktop.ackStageRevision as ReturnType<typeof vi.fn>).mockClear();
    ackMode = "no_op";
    const noOpRes = await client.dispatchEdit({
      target: { kind: "material", entityId: "hero-kart" },
      patch: { color: "#ef4444" },
      source: "chat",
      verifyRuntimeValue: true,
    });
    expect(noOpRes).toMatchObject({ ok: true, stageAckConfirmed: false, stageAckReason: "STAGE_VALUE_MISMATCH" });
    expect(desktop.ackStageRevision).not.toHaveBeenCalled();

    // 2. Missing Stage ACK => journal persisted (ok: true), NOT confirmed, Host ackStageRevision NOT called
    (desktop.ackStageRevision as ReturnType<typeof vi.fn>).mockClear();
    ackMode = "missing_stage_ack";
    const missingRes = await client.dispatchEdit({
      target: { kind: "material", entityId: "hero-kart" },
      patch: { color: "#22c55e" },
      source: "chat",
    });
    expect(missingRes.ok).toBe(true);
    expect(missingRes.stageAckConfirmed).toBe(false);
    expect(missingRes.stageAck).toBeNull();
    expect(desktop.ackStageRevision).not.toHaveBeenCalled();

    // 3. Forged operationId / wrong entity / wrong value / wrong policy => NOT confirmed, Host ackStageRevision NOT called
    for (const badMode of ["forged_op", "wrong_entity", "wrong_revision", "wrong_value", "wrong_policy", "contradictory_stage_status"] as const) {
      (desktop.ackStageRevision as ReturnType<typeof vi.fn>).mockClear();
      ackMode = badMode;
      const res = await client.dispatchEdit({
        target: { kind: "material", entityId: "hero-kart" },
        patch: { color: "#facc15" },
        source: "chat",
      });
      expect(res.ok, badMode).toBe(true);
      expect(res.stageAckConfirmed, badMode).toBe(false);
      expect(res.stageAck, badMode).toBeNull();
      expect(desktop.ackStageRevision, badMode).not.toHaveBeenCalled();
    }

    // 4. Host returns ACK_COMMAND_MISMATCH => NOT confirmed even though Stage returned ok=true!
    ackMode = "host_mismatch";
    const mismatchRes = await client.dispatchEdit({
      target: { kind: "material", entityId: "hero-kart" },
      patch: { color: "#a855f7" },
      source: "chat",
    });
    expect(mismatchRes.ok).toBe(true);
    expect(mismatchRes.stageAckConfirmed).toBe(false);
    expect(mismatchRes.stageAck).toBeNull();
    expect(mismatchRes.stageAckReason).toBe("ACK_COMMAND_MISMATCH");

    // 5. Remount during patchObject => NOT confirmed, Host ackStageRevision NOT called
    (desktop.ackStageRevision as ReturnType<typeof vi.fn>).mockClear();
    ackMode = "remount_during_patch";
    const remountPatchRes = await client.dispatchEdit({
      target: { kind: "material", entityId: "hero-kart" },
      patch: { color: "#ec4899" },
      source: "chat",
    });
    expect(remountPatchRes.ok).toBe(true);
    expect(remountPatchRes.stageAckConfirmed).toBe(false);
    expect(remountPatchRes.stageAck).toBeNull();
    expect(remountPatchRes.stageAckReason).toBe("STAGE_REMOUNTED");
    expect(desktop.ackStageRevision).not.toHaveBeenCalled();

    // 6. Remount during ackStageRevision => NOT confirmed (post-remount ACK rejected!)
    ackMode = "remount_during_host_ack";
    const remountAckRes = await client.dispatchEdit({
      target: { kind: "material", entityId: "hero-kart" },
      patch: { color: "#f97316" },
      source: "chat",
    });
    expect(remountAckRes.ok).toBe(true);
    expect(remountAckRes.stageAckConfirmed).toBe(false);
    expect(remountAckRes.stageAck).toBeNull();
    expect(remountAckRes.stageAckReason).toBe("STAGE_REMOUNTED");

    ackMode = "remount_during_dispatch";
    patchObject.mockClear();
    (desktop.ackStageRevision as ReturnType<typeof vi.fn>).mockClear();
    const remountBeforePatch = await client.dispatchEdit({
      target: { kind: "material", entityId: "hero-kart" },
      patch: { color: "#cbd5e1" },
      source: "chat",
    });
    expect(remountBeforePatch).toMatchObject({ ok: true, stageAckConfirmed: false, stageAckReason: "STAGE_REMOUNTED" });
    expect(patchObject).not.toHaveBeenCalled();
    expect(desktop.ackStageRevision).not.toHaveBeenCalled();

    // 7. beforeDispatch failure inside mutation chain aborts with ZERO writes!
    (desktop.dispatchEditCommand as ReturnType<typeof vi.fn>).mockClear();
    const blocked = await client.dispatchEdit({
      target: { kind: "material", entityId: "hero-kart" },
      patch: { color: "#ef4444" },
      source: "chat",
      beforeDispatch: async () => ({ ok: false, reason: "Target entity changed before dispatch" }),
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe("Target entity changed before dispatch");
    expect(desktop.dispatchEditCommand).not.toHaveBeenCalled();
  });

  it("replays both dirty tuning params and entityPatchOverlay onto a remounted stage iframe and verifies real ACKs", async () => {
    const remountSnap = makeSessionSnapshot({
      documentRevision: 4,
      dirty: true,
      documentView: {
        ...makeSessionSnapshot().documentView,
        documentRevision: 4,
        values: { turnRate: 4.5 },
      },
      entityPatchOverlay: {
        "hero-kart": { color: "#10b981" },
        "main-camera": { fov: 56 },
      },
    });

    const tuneMock = vi.fn(async (patch: Record<string, number | boolean>, meta: { documentRevision: number; operationId: string }) => ({
      appliedKeys: Object.keys(patch),
      tuning: patch,
      appliedRevision: meta.documentRevision,
      ack: {
        ok: true,
        operationId: meta.operationId,
        appliedRevision: meta.documentRevision,
        entityId: "__tuning__",
        appliedProps: patch,
        applyPolicy: "live" as const,
      },
    }));
    const patchObjectMock = vi.fn(async (entityId: string, patch: Record<string, unknown>, meta: { documentRevision: number; operationId: string }) => ({
      ok: true,
      objectId: entityId,
      appliedKeys: Object.keys(patch),
      rejectedKeys: [],
      props: patch,
      appliedRevision: meta.documentRevision,
      applyPolicy: "live" as const,
      ack: {
        ok: true,
        operationId: meta.operationId,
        appliedRevision: meta.documentRevision,
        entityId,
        appliedProps: patch,
        applyPolicy: "live" as const,
      },
    }));

    const desktop = {
      getCreatorSessionState: vi.fn(async () => remountSnap),
      dispatchEditCommand: vi.fn(async ({ command }: { command: EditCommand }) => ({
        result: { status: "accepted", operationId: command.operationId, normalizedPatch: command.patch,
          documentRevision: 4, applyPolicy: "live", impactScope: "object_prop", requiresBuild: false }, snapshot: remountSnap,
      })),
      ackStageRevision: vi.fn(async () => ({ accepted: true, snapshot: remountSnap })),
    } as unknown as PressMakeDesktopBridge;

    const stage = {
      getBridgeMode: () => "connected",
      bridge: { tune: tuneMock, patchObject: patchObjectMock },
    } as unknown as SingleStageController;

    const projectSnap = {
      project: { projectId: "proj-1" },
      projectSessionId: "sess-1",
      config: { schemaVersion: 1, specs: [], values: { turnRate: 3.25 } },
    } as unknown as StudioProjectSnapshot;

    const client = new CreatorSessionClient({
      desktop,
      stage,
      getProjectSnapshot: () => projectSnap,
    });

    const replay = await client.replayDraftStateToStage(projectSnap);
    expect(client.hasEntityOverlayChanges()).toBe(true);
    expect(replay.allAcked).toBe(true);
    expect(replay.replayedParams).toBe(1);
    expect(replay.replayedEntities).toBe(2);
    expect(tuneMock).toHaveBeenCalledWith({ turnRate: 4.5 }, expect.objectContaining({ documentRevision: 4, operationId: expect.any(String) }));
    expect(patchObjectMock).toHaveBeenNthCalledWith(1, "hero-kart", { color: "#10b981" }, expect.objectContaining({ applyPolicy: "live", documentRevision: 4 }));
    expect(patchObjectMock).toHaveBeenNthCalledWith(2, "main-camera", { fov: 56 }, expect.objectContaining({ applyPolicy: "live", documentRevision: 4 }));
    expect(desktop.ackStageRevision).toHaveBeenCalledTimes(3);

    // Missing or forged ACKs cannot pass restoration via appliedKeys or matching values alone.
    (desktop.ackStageRevision as ReturnType<typeof vi.fn>).mockClear();
    tuneMock.mockImplementationOnce(async (patch, meta) => ({ appliedKeys: Object.keys(patch), tuning: patch,
      appliedRevision: meta.documentRevision, ack: { ok: true, operationId: "forged",
        appliedRevision: meta.documentRevision, entityId: "__tuning__", appliedProps: patch, applyPolicy: "live" } }));
    expect((await client.replayDraftStateToStage(projectSnap)).allAcked).toBe(false);
    expect(desktop.ackStageRevision).not.toHaveBeenCalled();
  });

  it("clears stale snapshots and exposes honest sync_failed / archived_conflict / reopen_failed recovery state", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let mode: "initial" | "fail" | "conflict" | "reopen_failed" = "initial";
      const initialSnap = makeSessionSnapshot({
        projectSessionEpoch: 3,
        dirty: true,
        documentView: {
          ...makeSessionSnapshot().documentView,
          values: { turnRate: 4.5 },
        },
      });
      const conflictSnap = makeSessionSnapshot({
        projectSessionEpoch: 4,
        documentRevision: 0,
        dirty: false,
        documentView: {
          ...makeSessionSnapshot().documentView,
          documentRevision: 0,
          values: { turnRate: 2.5 },
        },
        postCommitHandoff: {
          status: "archived_conflict",
          committedRevision: 2,
          replayedParamKeys: [],
          replayedStepCount: 0,
          conflicts: [
            {
              kind: "same_field_edited",
              key: "turnRate",
              previousValue: 4.5,
              reason: 'Declared parameter "turnRate" was edited by the committed revision (3 -> 2.5)',
            },
          ],
          archivedJournalFile: "journal-before-source-change-abc.json",
          reason: "Archived conflicting draft changes (turnRate) instead of overwriting the committed revision",
          recordedAt: "2026-12-09T00:00:00.000Z",
        },
      });
      const reopenFailedSnap = makeSessionSnapshot({
        projectSessionEpoch: 5,
        documentRevision: 0,
        dirty: false,
        postCommitHandoff: {
          status: "reopen_failed",
          committedRevision: 3,
          replayedParamKeys: [],
          replayedStepCount: 0,
          conflicts: [],
          archivedJournalFile: "journal-before-source-change-def.json",
          reason: "Committed revision is playable, but creator session recovery failed (EACCES)",
          recordedAt: "2026-12-09T00:01:00.000Z",
        },
      });

      const desktop = {
        getCreatorSessionState: vi.fn(async () => {
          if (mode === "fail") throw new Error("IPC session recovery timeout");
          if (mode === "conflict") return conflictSnap;
          if (mode === "reopen_failed") return reopenFailedSnap;
          return initialSnap;
        }),
        dispatchEditCommand: vi.fn(),
      } as unknown as PressMakeDesktopBridge;

      const projectSnap = {
        project: { projectId: "proj-1" },
        projectSessionId: "sess-1",
        config: {
          schemaVersion: 1,
          specs: initialSnap.documentView.specs,
          values: { turnRate: 3 },
        },
      } as unknown as StudioProjectSnapshot;

      const client = new CreatorSessionClient({
        desktop,
        stage: { getBridgeMode: () => "disconnected" } as unknown as SingleStageController,
        getProjectSnapshot: () => projectSnap,
      });

      await client.syncFromProject(projectSnap);
      expect(client.getDirtyParamPatch()).toEqual({ turnRate: 4.5 });
      expect(client.getRecoveryState().status).toBe("healthy");

      // 1. Sync failure clears stale snapshot instead of pretending old draft is still active
      mode = "fail";
      const failed = await client.syncFromProject(projectSnap);
      expect(failed).toBeNull();
      expect(client.getSnapshot()).toBeNull();
      expect(client.canEditLive()).toBe(false);
      expect(client.getDirtyParamPatch()).toEqual({});
      expect(client.getRecoveryState()).toMatchObject({
        status: "sync_failed",
        degraded: true,
        reason: "IPC session recovery timeout",
      });
      expect(warnSpy).toHaveBeenCalled();

      // 2. Archived conflict is projected honestly to Workbench turns notice (never claiming sliders preserved!)
      mode = "conflict";
      const syncedConflict = await client.syncFromProject(projectSnap);
      expect(syncedConflict?.postCommitHandoff?.status).toBe("archived_conflict");
      expect(client.getRecoveryState()).toMatchObject({
        status: "archived_conflict",
        degraded: false,
        archivedJournalFile: "journal-before-source-change-abc.json",
      });
      const conflictNotice = projectPostCommitDraftHandoff({
        revision: 2,
        sessionSnapshot: syncedConflict,
        dirtyParamPatch: {},
        previousSpecs: initialSnap.documentView.specs,
      });
      expect(conflictNotice.draftToSync).toEqual({});
      expect(conflictNotice.unapplied).toEqual({ turnRate: 4.5 });
      expect(conflictNotice.notices.join(" ")).toContain("已归档保护");
      expect(conflictNotice.notices.join(" ")).toContain("journal-before-source-change-abc.json");
      expect(conflictNotice.notices.join(" ")).not.toContain("已保留滑条草稿");

      // 3. Reopen failure surfaces actionable recovery failure while keeping game playable messaging
      mode = "reopen_failed";
      const syncedFailed = await client.syncFromProject(projectSnap);
      expect(client.getRecoveryState()).toMatchObject({
        status: "reopen_failed",
        degraded: true,
        archivedJournalFile: "journal-before-source-change-def.json",
      });
      const reopenNotice = projectPostCommitDraftHandoff({
        revision: 3,
        sessionSnapshot: syncedFailed,
        dirtyParamPatch: {},
        previousSpecs: initialSnap.documentView.specs,
      });
      expect(reopenNotice.draftToSync).toEqual({});
      expect(reopenNotice.notices.join(" ")).toContain("可正常试玩");
      expect(reopenNotice.notices.join(" ")).toContain("未能恢复");
      expect(reopenNotice.notices.join(" ")).toContain("journal-before-source-change-def.json");

      // 4. Clean replay notice reflects honest migrated draft
      const replayedNotice = projectPostCommitDraftHandoff({
        revision: 4,
        sessionSnapshot: makeSessionSnapshot({
          documentView: { ...initialSnap.documentView, values: { turnRate: 4.5 } },
          postCommitHandoff: {
            status: "replayed",
            committedRevision: 4,
            replayedParamKeys: ["turnRate"],
            replayedStepCount: 1,
            conflicts: [],
            recordedAt: "2026-12-09T00:02:00.000Z",
          },
        }),
        dirtyParamPatch: { turnRate: 4.5, unverified: true },
        previousSpecs: initialSnap.documentView.specs,
      });
      expect(replayedNotice.draftToSync).toEqual({ turnRate: 4.5 });
      expect(replayedNotice.unapplied).toEqual({});
      expect(replayedNotice.notices.join(" ")).toContain("已保留并迁移独立滑条草稿");

      const staleNotice = projectPostCommitDraftHandoff({
        revision: 5,
        sessionSnapshot: syncedConflict,
        dirtyParamPatch: { turnRate: 4.5 },
        previousSpecs: initialSnap.documentView.specs,
      });
      expect(staleNotice).toEqual({ draftToSync: {}, unapplied: {}, notices: [] });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("canonicalizes declaration identity, protects runtime-vs-doc prop boundaries, coalesces concurrent syncs, and emits zero steady-state writes", async () => {
    const baseProj = (overrides?: Partial<ProjectedStageObject>): StageProjectionSnapshot => ({
      sceneId: "arena-main",
      seed: 1,
      phase: "playing",
      tick: 12,
      score: 0,
      ringsPassed: 0,
      totalRings: 0,
      hull: 100,
      maxHull: 100,
      boostCharge: 0,
      selectedObjectId: null,
      viewport: { cssWidth: 800, cssHeight: 450, dpr: 2 },
      objects: [
        {
          objectId: "hero-actor",
          label: "主角",
          kind: "player",
          aliases: ["hero", "player"],
          tuningKeys: ["moveSpeed"],
          screenBounds: { x: 0.4, y: 0.4, w: 0.12, h: 0.16 },
          editableProps: [
            { key: "color", label: "颜色", group: "material", type: "color", applyPolicy: "live", aliases: ["tint"] },
            { key: "scale", label: "大小", group: "transform", type: "number", min: 0.5, max: 2.5, step: 0.1, applyPolicy: "live" },
          ],
          props: { color: "#38bdf8", scale: 1, frameTick: 12, liveVelocityX: 140 },
          ...overrides,
        },
      ],
    });

    // Canonical signature ignores per-frame tick, screenBounds, and runtime prop values,
    // but detects any semantic declaration change (label, aliases, min/max/step, type, policy).
    const sigBase = buildStageProjectionDeclarationSignature(baseProj());
    const sigSameDeclDifferentRuntime = buildStageProjectionDeclarationSignature({
      sceneId: "arena-main",
      objects: [
        {
          ...baseProj().objects[0]!,
          screenBounds: { x: 0.1, y: 0.2, w: 0.3, h: 0.3 },
          props: { color: "#ef4444", scale: 1.8, frameTick: 999 },
        },
      ],
    });
    expect(sigSameDeclDifferentRuntime).toBe(sigBase);

    const sigChangedMax = buildStageProjectionDeclarationSignature(
      baseProj({
        editableProps: [
          { key: "color", label: "颜色", group: "material", type: "color", applyPolicy: "live", aliases: ["tint"] },
          { key: "scale", label: "大小", group: "transform", type: "number", min: 0.5, max: 3.0, step: 0.1, applyPolicy: "live" },
        ],
      }),
    );
    const sigChangedAlias = buildStageProjectionDeclarationSignature(baseProj({ aliases: ["hero", "runner"] }));
    const sigChangedPolicy = buildStageProjectionDeclarationSignature(
      baseProj({
        editableProps: [
          { key: "color", label: "颜色", group: "material", type: "color", applyPolicy: "next_restart", aliases: ["tint"] },
          { key: "scale", label: "大小", group: "transform", type: "number", min: 0.5, max: 2.5, step: 0.1, applyPolicy: "live" },
        ],
      }),
    );
    expect(sigChangedMax).not.toBe(sigBase);
    expect(sigChangedAlias).not.toBe(sigBase);
    expect(sigChangedPolicy).not.toBe(sigBase);

    // Build client with empty doc initially so first sync persists once, and subsequent steady-state
    // projections or remounts with matching doc produce ZERO extra sync calls.
    let epoch = 4;
    let mountGeneration = 1;
    let candidatePreview = false;
    let persistedEntities: CreatorSessionSnapshot["documentView"]["entities"] = [];
    let releaseSync!: () => void;
    let holdSync = false;
    const syncCalls: Array<unknown> = [];

    const buildSnap = (): CreatorSessionSnapshot =>
      makeSessionSnapshot({
        projectId: "proj-orig-1",
        projectSessionId: "sess-orig-1",
        projectSessionEpoch: epoch,
        documentRevision: persistedEntities.length > 0 ? 2 : 1,
        documentView: {
          ...makeSessionSnapshot().documentView,
          projectId: "proj-orig-1",
          documentRevision: persistedEntities.length > 0 ? 2 : 1,
          entities: persistedEntities,
          cameraEntityId: undefined,
        },
      });

    const desktop = {
      dispatchEditCommand: vi.fn(),
      getCreatorSessionState: vi.fn(async (req: { syncEntities?: Array<Record<string, unknown>> }) => {
        if (req.syncEntities) {
          syncCalls.push(req.syncEntities);
          if (holdSync) {
            await new Promise<void>((resolve) => {
              releaseSync = resolve;
            });
          }
          // Preserve existing persisted props on re-sync just like Host does
          const existingById = new Map(persistedEntities.map((e) => [e.entityId, e]));
          persistedEntities = req.syncEntities.map((raw) => {
            const entityId = String(raw.objectId ?? raw.entityId ?? "");
            return {
              entityId,
              sceneId: String(raw.sceneId ?? "arena-main"),
              label: String(raw.label ?? entityId),
              kind: String(raw.kind ?? "actor"),
              aliases: Array.isArray(raw.aliases) ? (raw.aliases as string[]) : undefined,
              tuningKeys: Array.isArray(raw.tuningKeys) ? (raw.tuningKeys as string[]) : [],
              assetSlotId: typeof raw.assetSlotId === "string" ? raw.assetSlotId : null,
              editableProps: Array.isArray(raw.editableProps)
                ? (raw.editableProps as CreatorSessionSnapshot["documentView"]["entities"][number]["editableProps"])
                : [],
              props: {
                ...((raw.props as Record<string, string | number | boolean | null> | undefined) ?? {}),
                ...(existingById.get(entityId)?.props ?? {}),
              },
            };
          });
        }
        return buildSnap();
      }),
    } as unknown as PressMakeDesktopBridge;

    const project = {
      project: { projectId: "proj-orig-1" },
      projectSessionId: "sess-orig-1",
    } as unknown as StudioProjectSnapshot;

    const stage = {
      getBridgeMode: () => "connected",
      getMountGeneration: () => mountGeneration,
      isCandidatePreview: () => candidatePreview,
    } as unknown as SingleStageController;

    const client = new CreatorSessionClient({
      desktop,
      stage,
      getProjectSnapshot: () => project,
    });

    await client.syncFromProject(project);
    expect(syncCalls).toHaveLength(0);

    // 1. Concurrent cold on-demand sync calls (5x) coalesce into ONE single in-flight Host call
    holdSync = true;
    const pAll = Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        client.syncStageProjection({ ...baseProj(), tick: 20 + idx }, { expectedEpoch: epoch, expectedMountGeneration: mountGeneration }),
      ),
    );
    await vi.waitFor(() => expect(syncCalls).toHaveLength(1));
    holdSync = false;
    releaseSync();
    const results = await pAll;
    expect(results.every((snap) => snap?.documentView.entities.length === 1)).toBe(true);
    expect(syncCalls).toHaveLength(1);

    // Verify runtime-vs-doc prop boundary: only declared editableProps keys are seeded; telemetry stripped!
    const syncedEntity = (syncCalls[0] as Array<Record<string, unknown>>)[0]!;
    expect(syncedEntity.objectId).toBe("hero-actor");
    expect(syncedEntity.props).toEqual({ color: "#38bdf8", scale: 1 });
    expect(syncedEntity.props).not.toHaveProperty("frameTick");
    expect(syncedEntity.props).not.toHaveProperty("liveVelocityX");

    // 2. Steady-state projections (10 ticks with changing telemetry/bounds/values) => 0 extra persisted writes
    for (let tick = 30; tick < 40; tick += 1) {
      await client.syncStageProjection({
        ...baseProj(),
        tick,
        objects: [
          {
            ...baseProj().objects[0]!,
            screenBounds: { x: 0.4 + tick * 0.001, y: 0.4, w: 0.12, h: 0.16 },
            props: { color: "#22c55e", scale: 1.5, frameTick: tick },
          },
        ],
      });
    }
    expect(syncCalls).toHaveLength(1);

    // 3. Remount (mountGeneration++) with identical already-persisted declarations => 0 redundant writes!
    mountGeneration = 2;
    await client.syncStageProjection(baseProj());
    expect(syncCalls).toHaveLength(1);

    // 4. Same-key declaration schema change (e.g., max 2.5 -> 3.0) => triggers exactly 1 new sync,
    // and never overwrites already-persisted doc values with transient runtime values.
    persistedEntities = persistedEntities.map((e) => ({ ...e, props: { color: "#ef4444", scale: 1.4 } }));
    await client.syncFromProject(project);
    await client.syncStageProjection(
      baseProj({
        editableProps: [
          { key: "color", label: "颜色", group: "material", type: "color", applyPolicy: "live", aliases: ["tint"] },
          { key: "scale", label: "大小", group: "transform", type: "number", min: 0.5, max: 3.0, step: 0.1, applyPolicy: "live" },
        ],
        props: { color: "#000000", scale: 0.5 },
      }),
    );
    expect(syncCalls).toHaveLength(2);
    const resyncedEntity = (syncCalls[1] as Array<Record<string, unknown>>)[0]!;
    // Persisted doc already had color & scale, so runtime values (#000000 / 0.5) must NOT overwrite persisted values (#ef4444 / 1.4)
    expect(resyncedEntity).not.toHaveProperty("props");
    expect(client.getSnapshot()?.documentView.entities[0]?.props).toEqual({ color: "#ef4444", scale: 1.4 });

    // 5. Candidate preview mode blocks any projection sync writes
    candidatePreview = true;
    await client.syncStageProjection(baseProj({ aliases: ["hero", "candidate-only"] }));
    expect(syncCalls).toHaveLength(2);
    candidatePreview = false;

    // 6. Stale expectedMountGeneration or expectedEpoch blocks writes cleanly
    await client.syncStageProjection(baseProj({ aliases: ["hero", "stale-mount"] }), {
      expectedMountGeneration: mountGeneration - 1,
    });
    await client.syncStageProjection(baseProj({ aliases: ["hero", "stale-epoch"] }), {
      expectedEpoch: epoch + 1,
    });
    expect(syncCalls).toHaveLength(2);

    // An in-flight merge may finish, but queued declaration changes cannot race
    // each other or overwrite the latest projection within the same mount.
    holdSync = true;
    const first = client.syncStageProjection(baseProj({ label: "First" }));
    await vi.waitFor(() => expect(syncCalls).toHaveLength(3));
    const superseded = client.syncStageProjection(baseProj({ label: "Superseded" }));
    const latest = client.syncStageProjection(baseProj({ label: "Current" }));
    const duplicate = client.syncStageProjection(baseProj({ label: "Current" }));
    holdSync = false;
    releaseSync();
    await Promise.all([first, superseded, latest, duplicate]);
    expect(syncCalls).toHaveLength(4);
    expect(syncCalls[3]).toMatchObject([{ label: "Current" }]);
    expect(client.getSnapshot()?.documentView.entities[0]?.label).toBe("Current");
  });
});
