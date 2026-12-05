import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalCasStore } from "@pressmake/core";
import {
  CreatorSession,
  createPhase1LiveStageMirror,
  materializePhase1FixtureWorkspace,
  resolveDeclaredNaturalLanguageEdit,
  type Phase1FixtureId,
} from "./index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("CreatorSession journal model: 100 mixed operations with an in-process stage mirror", () => {
  it("persists document and history across close/open and rejects injected conflicts (stage is an in-process model)", async () => {
    const dirA = await makeTempDir("pm-fault-a-");
    const dirB = await makeTempDir("pm-fault-b-");
    const casRootA = await makeTempDir("pm-fault-cas-a-");

    const { fixture: fixA } = await materializePhase1FixtureWorkspace("coastal-kart-3d", dirA);
    const { fixture: fixB } = await materializePhase1FixtureWorkspace("ceramic-studio-3d", dirB);

    // Seal baseline source in CAS BEFORE running 100 draft edits to verify sealed older version is NEVER polluted!
    const casStoreA = new LocalCasStore(casRootA);
    await casStoreA.init();
    const sealedBaseline = await casStoreA.snapshotSource(dirA);

    let epochCounter = 1;
    let sessionA = await CreatorSession.open({
      workspaceDir: dirA,
      projectId: "proj-fault-a",
      projectSessionEpoch: epochCounter,
      engineId: fixA.engineId,
      skeletonId: fixA.baselineSkeletonId,
      syncWorkspaceConfig: false,
    });
    const stageA = createPhase1LiveStageMirror("coastal-kart-3d");

    const colors = ["#ef4444", "#38bdf8", "#22c55e", "#facc15", "#a855f7", "#f97316"];
    let staleEpochRejections = 0;
    let revisionConflictRejections = 0;
    let lateAckIgnores = 0;
    let failedAckIgnores = 0;
    let projectSwitchCount = 0;
    let processRestartCount = 0;
    let coalescedDragOps = 0;
    let undoOps = 0;
    let redoOps = 0;
    let nlOps = 0;

    for (let i = 1; i <= 100; i++) {
      const snap = sessionA.getSnapshot();
      const activeEpoch = snap.projectSessionEpoch;

      // Fault 1: Every 17th op -> simulate switching to project B, sending stale-epoch command & ACK to A, then switching back!
      if (i % 17 === 0) {
        projectSwitchCount += 1;
        const staleEpoch = activeEpoch;
        sessionA.close();

        const sessionB = await CreatorSession.open({
          workspaceDir: dirB,
          projectId: "proj-fault-b",
          projectSessionEpoch: ++epochCounter,
          engineId: fixB.engineId,
          skeletonId: fixB.baselineSkeletonId,
          syncWorkspaceConfig: false,
        });
        const resB = await sessionB.dispatchEditCommand({
          operationId: `proj-b-op-${i}`,
          projectSessionEpoch: sessionB.getEpoch(),
          expectedDocumentRevision: sessionB.getDocumentRevision(),
          target: { kind: "param", key: "wheelSpinSpeed" },
          patch: { wheelSpinSpeed: 55 },
          source: "slider",
        });
        expect(resB.result.status).toBe("accepted");
        sessionB.close();

        // Reopen project A with brand-new monotonic epoch!
        sessionA = await CreatorSession.open({
          workspaceDir: dirA,
          projectId: "proj-fault-a",
          projectSessionEpoch: ++epochCounter,
          engineId: fixA.engineId,
          skeletonId: fixA.baselineSkeletonId,
          syncWorkspaceConfig: false,
        });

        // Inject stale-epoch command + stale-epoch Stage ACK from pre-switch epoch
        const staleCmdRes = await sessionA.dispatchEditCommand({
          operationId: `stale-cmd-${i}`,
          projectSessionEpoch: staleEpoch,
          expectedDocumentRevision: sessionA.getDocumentRevision(),
          target: { kind: "param", key: "topSpeed" },
          patch: { topSpeed: 59 },
          source: "slider",
        });
        expect(staleCmdRes.result.status).toBe("rejected");
        expect(staleCmdRes.result.rejectionCode).toBe("STALE_EPOCH");
        staleEpochRejections += 1;

        const staleAckRes = await sessionA.ackStageRevision({
          projectSessionEpoch: staleEpoch,
          appliedRevision: sessionA.getDocumentRevision(),
          ok: true,
        });
        expect(staleAckRes.accepted).toBe(false);
        expect(staleAckRes.reason).toBe("STALE_EPOCH");
        continue;
      }

      // Fault 2: Every 23rd op -> simulate full process restart (close + reload from disk journal)
      if (i % 23 === 0) {
        processRestartCount += 1;
        const beforeRestart = sessionA.getSnapshot();
        sessionA.close();
        sessionA = await CreatorSession.open({
          workspaceDir: dirA,
          projectId: "proj-fault-a",
          projectSessionEpoch: ++epochCounter,
          engineId: fixA.engineId,
          skeletonId: fixA.baselineSkeletonId,
          syncWorkspaceConfig: false,
        });
        const afterRestart = sessionA.getSnapshot();
        expect(afterRestart.documentRevision).toBe(beforeRestart.documentRevision);
        expect(afterRestart.lastStageAckRevision).toBe(0);
        expect(afterRestart.undoCount).toBe(beforeRestart.undoCount);
        expect(afterRestart.redoCount).toBe(beforeRestart.redoCount);
        expect(afterRestart.documentView.values).toEqual(beforeRestart.documentView.values);
        expect(afterRestart.documentView.entities).toEqual(beforeRestart.documentView.entities);
        continue;
      }

      // Fault 3: Every 19th op -> inject revision conflict (cancelled / stale client revision)
      if (i % 19 === 0 && snap.documentRevision > 0) {
        const conflict = await sessionA.dispatchEditCommand({
          operationId: `conflict-${i}`,
          projectSessionEpoch: activeEpoch,
          expectedDocumentRevision: snap.documentRevision - 1,
          target: { kind: "param", key: "turnRate" },
          patch: { turnRate: 5.0 },
          source: "slider",
        });
        expect(conflict.result.status).toBe("rejected");
        expect(conflict.result.rejectionCode).toBe("REVISION_CONFLICT");
        revisionConflictRejections += 1;
        continue;
      }

      // Fault 4: Every 13th op -> inject failed + late/out-of-order Stage ACKs
      if (i % 13 === 0 && snap.lastStageAckRevision > 1) {
        const prevAck = snap.lastStageAckRevision;
        const lateAck = await sessionA.ackStageRevision({
          projectSessionEpoch: activeEpoch,
          appliedRevision: prevAck - 1,
          ok: true,
        });
        expect(lateAck.accepted).toBe(false);
        expect(lateAck.snapshot.lastStageAckRevision).toBe(prevAck);
        lateAckIgnores += 1;

        const failedAck = await sessionA.ackStageRevision({
          projectSessionEpoch: activeEpoch,
          appliedRevision: snap.documentRevision,
          ok: false,
          error: "Simulated transient stage port drop",
        });
        expect(failedAck.accepted).toBe(false);
        expect(failedAck.snapshot.lastStageAckRevision).toBe(prevAck);
        failedAckIgnores += 1;
        continue;
      }

      // Mixed valid operations:
      const mod = i % 7;
      if (mod === 0 && snap.canUndo) {
        // Undo
        const undone = await sessionA.undo(activeEpoch);
        expect(undone.result.status).toBe("accepted");
        const ack = stageA.applyEditCommand(undone.appliedCommand!, undone.result.documentRevision);
        const ackRes = await sessionA.ackStageRevision({
          projectSessionEpoch: activeEpoch,
          appliedRevision: ack.appliedRevision,
          operationId: ack.operationId,
          entityId: ack.entityId,
          ok: ack.ok,
          appliedProps: ack.appliedProps,
          applyPolicy: ack.applyPolicy,
        });
        expect(ackRes.accepted).toBe(true);
        undoOps += 1;
      } else if (mod === 1 && snap.canRedo) {
        // Redo
        const redone = await sessionA.redo(activeEpoch);
        expect(redone.result.status).toBe("accepted");
        const ack = stageA.applyEditCommand(redone.appliedCommand!, redone.result.documentRevision);
        const ackRes = await sessionA.ackStageRevision({
          projectSessionEpoch: activeEpoch,
          appliedRevision: ack.appliedRevision,
          operationId: ack.operationId,
          entityId: ack.entityId,
          ok: ack.ok,
          appliedProps: ack.appliedProps,
          applyPolicy: ack.applyPolicy,
        });
        expect(ackRes.accepted).toBe(true);
        redoOps += 1;
      } else if (mod === 2 || mod === 3) {
        // Coalesced rapid slider drag (two consecutive steps sharing one coalesceKey)
        const dragGroup = `slider:topSpeed:drag-${Math.floor(i / 7)}`;
        const nextSpeed = 24 + ((i * 3) % 34);
        const res = await sessionA.dispatchEditCommand({
          operationId: `slider-${i}`,
          projectSessionEpoch: activeEpoch,
          expectedDocumentRevision: snap.documentRevision,
          target: { kind: "param", key: "topSpeed" },
          patch: { topSpeed: nextSpeed },
          coalesceKey: dragGroup,
          source: "slider",
        });
        expect(res.result.status).toBe("accepted");
        if (res.result.coalesced) coalescedDragOps += 1;
        const ack = stageA.applyEditCommand(
          {
            operationId: res.result.operationId,
            projectSessionEpoch: activeEpoch,
            expectedDocumentRevision: snap.documentRevision,
            target: { kind: "param", key: "topSpeed" },
            patch: res.result.normalizedPatch!,
            applyPolicy: res.result.applyPolicy,
            source: "slider",
          },
          res.result.documentRevision,
        );
        await sessionA.ackStageRevision({
          projectSessionEpoch: activeEpoch,
          appliedRevision: ack.appliedRevision,
          operationId: ack.operationId,
          entityId: ack.entityId,
          ok: ack.ok,
          appliedProps: ack.appliedProps,
          applyPolicy: ack.applyPolicy,
        });
      } else if (mod === 4) {
        // Direct object material + transform edit
        const color = colors[i % colors.length]!;
        const scale = Number((0.8 + ((i % 10) * 0.1)).toFixed(2));
        const res = await sessionA.dispatchEditCommand({
          operationId: `obj-${i}`,
          projectSessionEpoch: activeEpoch,
          expectedDocumentRevision: snap.documentRevision,
          target: { kind: "entity_prop", entityId: "hero-kart" },
          patch: { color, scale },
          source: "stage_direct",
        });
        expect(res.result.status).toBe("accepted");
        const ack = stageA.applyEditCommand(
          {
            operationId: res.result.operationId,
            projectSessionEpoch: activeEpoch,
            expectedDocumentRevision: snap.documentRevision,
            target: { kind: "entity_prop", entityId: "hero-kart" },
            patch: res.result.normalizedPatch!,
            applyPolicy: res.result.applyPolicy,
            source: "stage_direct",
          },
          res.result.documentRevision,
        );
        await sessionA.ackStageRevision({
          projectSessionEpoch: activeEpoch,
          appliedRevision: ack.appliedRevision,
          operationId: ack.operationId,
          ok: ack.ok,
          entityId: "hero-kart",
          appliedProps: ack.appliedProps,
          applyPolicy: ack.applyPolicy,
        });
      } else if (mod === 5) {
        // Natural-language direct edit
        const phrase = i % 2 === 0 ? "把追尾镜头拉近一点" : "把追尾镜头拉远一点";
        const resolved = resolveDeclaredNaturalLanguageEdit({
          text: phrase,
          documentView: snap.documentView,
          projectSessionEpoch: activeEpoch,
          operationId: `nl-${i}`,
        });
        expect(resolved.kind).toBe("edit_command");
        if (resolved.kind === "edit_command") {
          const res = await sessionA.dispatchEditCommand(resolved.command);
          expect(res.result.status).toBe("accepted");
          const ack = stageA.applyEditCommand(
            { ...resolved.command, patch: res.result.normalizedPatch! },
            res.result.documentRevision,
          );
          await sessionA.ackStageRevision({
            projectSessionEpoch: activeEpoch,
            appliedRevision: ack.appliedRevision,
          operationId: ack.operationId,
            ok: ack.ok,
            entityId: ack.entityId,
            appliedProps: ack.appliedProps,
            applyPolicy: ack.applyPolicy,
          });
          nlOps += 1;
        }
      } else {
        // Camera FOV edit
        const fov = 50 + (i % 35);
        const res = await sessionA.dispatchEditCommand({
          operationId: `cam-${i}`,
          projectSessionEpoch: activeEpoch,
          expectedDocumentRevision: snap.documentRevision,
          target: { kind: "camera", entityId: "main-camera" },
          patch: { fov },
          source: "inspector",
        });
        expect(res.result.status).toBe("accepted");
        const ack = stageA.applyEditCommand(
          {
            operationId: res.result.operationId,
            projectSessionEpoch: activeEpoch,
            expectedDocumentRevision: snap.documentRevision,
            target: { kind: "camera", entityId: "main-camera" },
            patch: res.result.normalizedPatch!,
            applyPolicy: res.result.applyPolicy,
            source: "inspector",
          },
          res.result.documentRevision,
        );
        await sessionA.ackStageRevision({
          projectSessionEpoch: activeEpoch,
          appliedRevision: ack.appliedRevision,
          operationId: ack.operationId,
          ok: ack.ok,
          entityId: "main-camera",
          appliedProps: ack.appliedProps,
          applyPolicy: ack.applyPolicy,
        });
      }
    }

    // Final snapshot before cold process restart reload
    const finalBeforeReload = sessionA.getSnapshot();
    expect(finalBeforeReload.lastStageAckRevision).toBe(finalBeforeReload.documentRevision);
    expect(finalBeforeReload.lastStageAckRevision).toBe(stageA.getAppliedRevision());
    expect(stageA.restartCount).toBe(0);

    // Check every value in stage mirror matches authoritative CreatorSession documentView 100%
    expect(stageA.getTuningValues()).toEqual(finalBeforeReload.documentView.values);
    for (const ent of finalBeforeReload.documentView.entities) {
      expect(stageA.getEntityProps(ent.entityId)).toEqual(ent.props);
    }

    // Cold process restart: close and reopen from disk journal
    sessionA.close();
    const reloaded = await CreatorSession.open({
      workspaceDir: dirA,
      projectId: "proj-fault-a",
      projectSessionEpoch: ++epochCounter,
      engineId: fixA.engineId,
      skeletonId: fixA.baselineSkeletonId,
      syncWorkspaceConfig: false,
    });
    const afterReload = reloaded.getSnapshot();

    expect(afterReload.documentRevision).toBe(finalBeforeReload.documentRevision);
    expect(afterReload.activeRuntimeRevision).toBe(0);
    expect(afterReload.lastStageAckRevision).toBe(0);
    expect(afterReload.undoCount).toBe(finalBeforeReload.undoCount);
    expect(afterReload.redoCount).toBe(finalBeforeReload.redoCount);
    expect(afterReload.documentView.values).toEqual(finalBeforeReload.documentView.values);
    expect(afterReload.documentView.entities).toEqual(finalBeforeReload.documentView.entities);

    // Verify undo/redo still works identically after reload!
    if (afterReload.canUndo) {
      const postReloadUndo = await reloaded.undo(afterReload.projectSessionEpoch);
      expect(postReloadUndo.result.status).toBe("accepted");
      const postReloadRedo = await reloaded.redo(afterReload.projectSessionEpoch);
      expect(postReloadRedo.result.status).toBe("accepted");
      expect(postReloadRedo.snapshot.documentView.values).toEqual(finalBeforeReload.documentView.values);
      expect(postReloadRedo.snapshot.documentView.entities).toEqual(finalBeforeReload.documentView.entities);
    }

    // Verify the sealed older baseline in CAS/workspace was NEVER corrupted by 100 draft edits!
    const workspaceChanges = await casStoreA.getWorkspaceSourceChanges(dirA, sealedBaseline.sourceRev);
    expect(workspaceChanges).toBeNull();

    // Verify all fault categories actually fired!
    expect(staleEpochRejections).toBeGreaterThanOrEqual(5);
    expect(revisionConflictRejections).toBeGreaterThanOrEqual(4);
    expect(lateAckIgnores).toBeGreaterThanOrEqual(6);
    expect(failedAckIgnores).toBeGreaterThanOrEqual(6);
    expect(projectSwitchCount).toBeGreaterThanOrEqual(5);
    expect(processRestartCount).toBeGreaterThanOrEqual(4);
    expect(coalescedDragOps).toBeGreaterThanOrEqual(5);
    expect(undoOps).toBeGreaterThanOrEqual(5);
    expect(redoOps).toBeGreaterThanOrEqual(5);
    expect(nlOps).toBeGreaterThanOrEqual(5);

    console.info(
      `[Phase1-FaultInjection] 100 ops completed | rev=${afterReload.documentRevision} | ` +
        `staleEpochBlocked=${staleEpochRejections} revConflictsBlocked=${revisionConflictRejections} ` +
        `lateAcksIgnored=${lateAckIgnores} failedAcksIgnored=${failedAckIgnores} ` +
        `switches=${projectSwitchCount} restarts=${processRestartCount} ` +
        `coalesced=${coalescedDragOps} undo=${undoOps} redo=${redoOps} nl=${nlOps} | ` +
        `sealedBaselineIntact=true`,
    );

    reloaded.close();
  });
});
