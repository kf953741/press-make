import { describe, expect, it, vi } from "vitest";
import type {
  CreatorSessionSnapshot,
  DispatchEditCommandResponse,
  EditCommand,
  NaturalLanguageEditResolution,
} from "@pressmake/protocol";
import { getSelectedObjectAssetSlot, getSelectedObjectTuningKeys } from "../creator-flow.js";
import type { SingleStageController } from "../stage-controller.js";
import type { PressMakeDesktopBridge, ProjectedStageObject, StudioProjectSnapshot } from "../types.js";
import { CreatorSessionClient } from "./creator-session-client.js";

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

    const patchObjectMock = vi.fn(async (objectId: string, patch: Record<string, unknown>, opts?: { documentRevision?: number }) => ({
      ok: true,
      objectId,
      appliedKeys: Object.keys(patch),
      rejectedKeys: [],
      props: patch,
      appliedRevision: opts?.documentRevision ?? 0,
      applyPolicy: "live" as const,
      ack: {
        ok: true,
        appliedRevision: opts?.documentRevision ?? 0,
        entityId: objectId,
        appliedProps: patch,
        applyPolicy: "live" as const,
      },
    }));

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
    expect(patchObjectMock).toHaveBeenCalledWith(
      "hero-kart",
      { color: "#38bdf8" },
      expect.objectContaining({ documentRevision: 2 }),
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
    expect(patchObjectMock).toHaveBeenLastCalledWith(
      "hero-kart",
      { color: "#ef4444" },
      expect.objectContaining({ documentRevision: 3 }),
    );
    expect(client.getSnapshot()?.lastStageAckRevision).toBe(3);
  });
});
