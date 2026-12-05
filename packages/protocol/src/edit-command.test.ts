import { describe, expect, it } from "vitest";
import {
  CompilationReceiptSchema,
  CreatorSessionSnapshotSchema,
  EditCommandResultSchema,
  EditCommandSchema,
  EditableDocumentViewSchema,
  NaturalLanguageEditResolutionSchema,
  StagePatchAckSchema,
  canonicalCompilationInputIdentity,
} from "./edit-command.js";

const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const HEX_C = "c".repeat(64);
const HEX_D = "d".repeat(64);

describe("Phase 1 EditCommand & CreatorSession protocol contracts", () => {
  it("validates EditCommand across all 6 target kinds and rejects empty or prototype-polluting patches", () => {
    const valid = EditCommandSchema.parse({
      operationId: "op-1",
      projectSessionEpoch: 2,
      expectedDocumentRevision: 0,
      target: { kind: "camera", entityId: "main-camera" },
      patch: { chaseDistance: 5.4, fov: 62 },
      applyPolicy: "live",
      coalesceKey: "slider:camera:chaseDistance",
      source: "slider",
    });
    expect(valid.applyPolicy).toBe("live");
    expect(valid.target.kind).toBe("camera");

    for (const target of [
      { kind: "param" as const, key: "turnRate" },
      { kind: "entity_prop" as const, entityId: "hero-kart" },
      { kind: "asset_slot" as const, slotId: "hero-model", entityId: "hero-kart" },
      { kind: "material" as const, entityId: "pottery-vase" },
      { kind: "transform" as const, entityId: "puzzle-cube" },
    ]) {
      const parsed = EditCommandSchema.parse({
        operationId: `op-${target.kind}`,
        projectSessionEpoch: 1,
        expectedDocumentRevision: 1,
        target,
        patch: { value: 1 },
        source: "inspector",
      });
      expect(parsed.target.kind).toBe(target.kind);
      expect(parsed.applyPolicy).toBe("live");
    }

    expect(() =>
      EditCommandSchema.parse({
        operationId: "op-empty",
        projectSessionEpoch: 1,
        expectedDocumentRevision: 0,
        target: { kind: "param" },
        patch: {},
        source: "slider",
      }),
    ).toThrow(/at least one field/);

    expect(() =>
      EditCommandSchema.parse({
        operationId: "op-proto",
        projectSessionEpoch: 1,
        expectedDocumentRevision: 0,
        target: { kind: "entity_prop", entityId: "hero" },
        patch: JSON.parse('{"__proto__": 1}'),
        source: "stage_direct",
      }),
    ).toThrow(/Forbidden patch key/);
  });

  it("validates EditableDocumentView, CreatorSessionSnapshot, EditCommandResult, and StagePatchAck", () => {
    const docView = EditableDocumentViewSchema.parse({
      schemaVersion: 1,
      projectId: "pm-test1234",
      engineId: "three-3d",
      skeletonId: "skyward-drift",
      documentRevision: 3,
      specs: [
        {
          key: "turnRate",
          label: "转向灵敏度",
          type: "number",
          unit: "rad/s",
          min: 1,
          max: 5,
          step: 0.25,
          defaultValue: 3,
          category: "feel",
        },
      ],
      values: { turnRate: 3.25 },
      entities: [
        {
          entityId: "hero-kart",
          sceneId: "main",
          label: "主角卡丁车",
          kind: "vehicle",
          tuningKeys: ["turnRate"],
          assetSlotId: "hero-kart-model",
          editableProps: [
            { key: "color", label: "车身颜色", group: "material", type: "color", applyPolicy: "live" },
            { key: "scale", label: "缩放", group: "transform", type: "number", min: 0.5, max: 2, step: 0.1 },
          ],
          props: { color: "#ff5533", scale: 1 },
        },
      ],
      cameraEntityId: "main-camera",
    });

    const snapshot = CreatorSessionSnapshotSchema.parse({
      projectId: "pm-test1234",
      projectSessionEpoch: 4,
      documentRevision: 3,
      activeRuntimeRevision: 3,
      lastStageAckRevision: 3,
      dirty: true,
      canUndo: true,
      canRedo: false,
      undoCount: 2,
      redoCount: 0,
      lastCheckpointId: "chk-1",
      documentView: docView,
    });
    expect(snapshot.documentView.entities[0]?.editableProps[0]?.group).toBe("material");

    const res = EditCommandResultSchema.parse({
      status: "accepted",
      operationId: "op-2",
      normalizedPatch: { color: "#22aaff" },
      inverseCommand: {
        operationId: "inv-op-2",
        projectSessionEpoch: 4,
        expectedDocumentRevision: 3,
        target: { kind: "material", entityId: "hero-kart" },
        patch: { color: "#ff5533" },
        applyPolicy: "live",
        source: "undo_redo",
      },
      impactScope: "object_prop",
      documentRevision: 3,
      requiresBuild: false,
      applyPolicy: "live",
    });
    expect(res.requiresBuild).toBe(false);

    const ack = StagePatchAckSchema.parse({
      ok: true,
      operationId: "op-2",
      appliedRevision: 3,
      entityId: "hero-kart",
      appliedProps: { color: "#22aaff" },
      applyPolicy: "live",
    });
    expect(ack.appliedRevision).toBe(3);

    const nlNotDeclared = NaturalLanguageEditResolutionSchema.parse({
      kind: "not_declared",
      reason: "Adding double-jump combo scoring requires gameplay behavior code changes",
      impactScope: "behavior_code",
      suggestedPath: "coding_agent",
    });
    expect(nlNotDeclared.kind).toBe("not_declared");
    if (nlNotDeclared.kind === "not_declared") {
      expect(nlNotDeclared.suggestedPath).toBe("coding_agent");
    }
  });

  it("canonicalizes CompilationReceipt input identity deterministically", () => {
    const idA = canonicalCompilationInputIdentity({
      engineId: "three-3d",
      documentHash: HEX_A,
      codeHash: HEX_B,
      runtimePackVersion: "three-runtime@0.1.0",
      assetSetHash: HEX_C,
      compilerVersion: "esbuild@0.25.12",
    });
    const idB = canonicalCompilationInputIdentity({
      compilerVersion: "esbuild@0.25.12",
      assetSetHash: HEX_C,
      runtimePackVersion: "three-runtime@0.1.0",
      codeHash: HEX_B,
      documentHash: HEX_A,
      engineId: "three-3d",
    });
    expect(idA).toBe(idB);

    const receipt = CompilationReceiptSchema.parse({
      schemaVersion: 1,
      receiptId: HEX_D,
      inputIdentity: {
        engineId: "three-3d",
        documentHash: HEX_A,
        codeHash: HEX_B,
        runtimePackVersion: "three-runtime@0.1.0",
        assetSetHash: HEX_C,
        compilerVersion: "esbuild@0.25.12",
      },
      validation: { ok: true, issues: [], durationMs: 14 },
      buildDurationMs: 42,
      warnings: [],
      diagnostics: [],
      createdAt: new Date().toISOString(),
    });
    expect(receipt.validation.ok).toBe(true);
  });
});
