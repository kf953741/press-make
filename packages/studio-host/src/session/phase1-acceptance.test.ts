import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type EditableDocumentView,
  type EditCommand,
  type EditCommandInput,
  type EditCommandTarget,
  type EditPatchValue,
} from "@pressmake/protocol";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import {
  CompilationReceiptCache,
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

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]! * 100) / 100;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

type AcceptanceTask =
  | {
      readonly id: string;
      readonly fixture: Phase1FixtureId;
      readonly mode: "direct_command";
      readonly source: "slider" | "stage_direct" | "inspector";
      readonly target: EditCommandTarget;
      readonly patch: Record<string, EditPatchValue>;
      readonly applyPolicy?: "live" | "next_restart";
      readonly coalesceKey?: string;
      readonly expectValueCheck: (session: CreatorSession) => void;
    }
  | {
      readonly id: string;
      readonly fixture: Phase1FixtureId;
      readonly mode: "natural_language";
      readonly text: string;
      readonly selectedEntityId?: string;
      readonly expectValueCheck: (session: CreatorSession) => void;
    }
  | {
      readonly id: string;
      readonly fixture: Phase1FixtureId;
      readonly mode: "undo" | "redo";
      readonly expectValueCheck: (session: CreatorSession) => void;
    };

describe("Phase 1 contract models: 30 edit commands over 3 document schemas, journal persistence and compiler receipts", () => {
  it("executes 30 declared edits using an in-process stage model (not browser or gameplay acceptance)", async () => {

    const fixtureIds: readonly Phase1FixtureId[] = [
      "coastal-kart-3d",
      "ceramic-studio-3d",
      "clockwork-puzzle-2d",
    ];

    const sessions = new Map<Phase1FixtureId, CreatorSession>();
    const stages = new Map<Phase1FixtureId, ReturnType<typeof createPhase1LiveStageMirror>>();
    const dirs = new Map<Phase1FixtureId, string>();

    for (let i = 0; i < fixtureIds.length; i++) {
      const id = fixtureIds[i]!;
      const dir = await makeTempDir(`pm-p1-fix-${id}-`);
      dirs.set(id, dir);
      const { fixture } = await materializePhase1FixtureWorkspace(id, dir);
      const session = await CreatorSession.open({
        workspaceDir: dir,
        projectId: `proj-${id}`,
        projectSessionEpoch: i + 1,
        engineId: fixture.engineId,
        skeletonId: fixture.baselineSkeletonId,
      });
      sessions.set(id, session);
      stages.set(id, createPhase1LiveStageMirror(id));

      // Verify genuine declared EditableDocumentView without name-similarity guessing
      const view = session.getSnapshot().documentView;
      expect(view.specs.length).toBeGreaterThanOrEqual(5);
      expect(view.entities.length).toBeGreaterThanOrEqual(3);
      expect(view.cameraEntityId).toBe(fixture.cameraEntityId);
      expect(view.entities.some((e) => e.tuningKeys.length > 0)).toBe(true);
      expect(view.entities.some((e) => Boolean(e.assetSlotId))).toBe(true);
      expect(view.entities.some((e) => e.editableProps.some((p) => p.group === "material"))).toBe(true);
      expect(view.entities.some((e) => e.editableProps.some((p) => p.group === "transform"))).toBe(true);
      expect(view.entities.some((e) => e.editableProps.some((p) => p.group === "camera"))).toBe(true);
    }

    const tasks: readonly AcceptanceTask[] = [
      // === Fixture 1: Coastal Kart 3D (10 tasks) ===
      {
        id: "T01-kart-nl-camera-closer",
        fixture: "coastal-kart-3d",
        mode: "natural_language",
        text: "把追尾镜头拉近一点",
        expectValueCheck: (s) => {
          const cam = s.getSnapshot().documentView.entities.find((e) => e.entityId === "main-camera")!;
          expect(Number(cam.props.chaseDistance)).toBeLessThan(5.8);
          expect(s.getSnapshot().documentView.values.chaseDistance).toBe(cam.props.chaseDistance);
        },
      },
      {
        id: "T02-kart-direct-camera-fov",
        fixture: "coastal-kart-3d",
        mode: "direct_command",
        source: "inspector",
        target: { kind: "camera", entityId: "main-camera" },
        patch: { fov: 72, cameraHeight: 3.4 },
        expectValueCheck: (s) => {
          const cam = s.getSnapshot().documentView.entities.find((e) => e.entityId === "main-camera")!;
          expect(cam.props.fov).toBe(72);
          expect(cam.props.cameraHeight).toBe(3.4);
        },
      },
      {
        id: "T03-kart-nl-material-color",
        fixture: "coastal-kart-3d",
        mode: "natural_language",
        text: "把主角卡丁车改成天蓝色",
        expectValueCheck: (s) => {
          const kart = s.getSnapshot().documentView.entities.find((e) => e.entityId === "hero-kart")!;
          expect(kart.props.color).toBe("#38bdf8");
        },
      },
      {
        id: "T04-kart-direct-material-metalness",
        fixture: "coastal-kart-3d",
        mode: "direct_command",
        source: "inspector",
        target: { kind: "material", entityId: "hero-kart" },
        patch: { roughness: 0.2, metalness: 0.75 },
        expectValueCheck: (s) => {
          const kart = s.getSnapshot().documentView.entities.find((e) => e.entityId === "hero-kart")!;
          expect(kart.props.roughness).toBe(0.2);
          expect(kart.props.metalness).toBe(0.75);
        },
      },
      {
        id: "T05-kart-slider-feel-turnRate",
        fixture: "coastal-kart-3d",
        mode: "direct_command",
        source: "slider",
        target: { kind: "param", key: "turnRate" },
        patch: { turnRate: 4.25 },
        coalesceKey: "slider:turnRate:g1",
        expectValueCheck: (s) => {
          expect(s.getSnapshot().documentView.values.turnRate).toBe(4.25);
        },
      },
      {
        id: "T06-kart-nl-feel-speed",
        fixture: "coastal-kart-3d",
        mode: "natural_language",
        text: "最高车速提高一点",
        expectValueCheck: (s) => {
          expect(Number(s.getSnapshot().documentView.values.topSpeed)).toBeGreaterThan(38);
        },
      },
      {
        id: "T07-kart-nl-transform-gate",
        fixture: "coastal-kart-3d",
        mode: "natural_language",
        text: "把海湾拱门往左移一点",
        expectValueCheck: (s) => {
          const gate = s.getSnapshot().documentView.entities.find((e) => e.entityId === "checkpoint-gate")!;
          expect(Number(gate.props.posX)).toBeLessThan(0);
        },
      },
      {
        id: "T08-kart-direct-prop-boostGlow",
        fixture: "coastal-kart-3d",
        mode: "direct_command",
        source: "stage_direct",
        target: { kind: "entity_prop", entityId: "hero-kart" },
        patch: { boostGlow: false },
        expectValueCheck: (s) => {
          const kart = s.getSnapshot().documentView.entities.find((e) => e.entityId === "hero-kart")!;
          expect(kart.props.boostGlow).toBe(false);
        },
      },
      {
        id: "T09-kart-undo-boostGlow",
        fixture: "coastal-kart-3d",
        mode: "undo",
        expectValueCheck: (s) => {
          const kart = s.getSnapshot().documentView.entities.find((e) => e.entityId === "hero-kart")!;
          expect(kart.props.boostGlow).toBe(true);
        },
      },
      {
        id: "T10-kart-redo-boostGlow",
        fixture: "coastal-kart-3d",
        mode: "redo",
        expectValueCheck: (s) => {
          const kart = s.getSnapshot().documentView.entities.find((e) => e.entityId === "hero-kart")!;
          expect(kart.props.boostGlow).toBe(false);
        },
      },

      // === Fixture 2: Ceramic Studio 3D (10 tasks) ===
      {
        id: "T11-ceramic-nl-camera-farther",
        fixture: "ceramic-studio-3d",
        mode: "natural_language",
        text: "move the camera a little back",
        expectValueCheck: (s) => {
          const cam = s.getSnapshot().documentView.entities.find((e) => e.entityId === "studio-camera")!;
          expect(Number(cam.props.orbitDistance)).toBeGreaterThan(4.8);
        },
      },
      {
        id: "T12-ceramic-direct-camera-pitch",
        fixture: "ceramic-studio-3d",
        mode: "direct_command",
        source: "inspector",
        target: { kind: "camera", entityId: "studio-camera" },
        patch: { fov: 40, cameraPitch: -0.4 },
        expectValueCheck: (s) => {
          const cam = s.getSnapshot().documentView.entities.find((e) => e.entityId === "studio-camera")!;
          expect(cam.props.fov).toBe(40);
          expect(cam.props.cameraPitch).toBe(-0.4);
        },
      },
      {
        id: "T13-ceramic-nl-material-matte-celadon",
        fixture: "ceramic-studio-3d",
        mode: "natural_language",
        text: "把陶艺花瓶改成磨砂青瓷",
        expectValueCheck: (s) => {
          const vase = s.getSnapshot().documentView.entities.find((e) => e.entityId === "ceramic-vase")!;
          expect(vase.props.color).toBe("#7fb3a6");
          expect(vase.props.glazeFinish).toBe("matte");
          expect(Number(vase.props.roughness)).toBeGreaterThanOrEqual(0.8);
        },
      },
      {
        id: "T14-ceramic-direct-material-glossy",
        fixture: "ceramic-studio-3d",
        mode: "direct_command",
        source: "inspector",
        target: { kind: "material", entityId: "ceramic-vase" },
        patch: { glazeFinish: "glossy", roughness: 0.15 },
        expectValueCheck: (s) => {
          const vase = s.getSnapshot().documentView.entities.find((e) => e.entityId === "ceramic-vase")!;
          expect(vase.props.glazeFinish).toBe("glossy");
          expect(vase.props.roughness).toBe(0.15);
        },
      },
      {
        id: "T15-ceramic-slider-feel-wheelSpin",
        fixture: "ceramic-studio-3d",
        mode: "direct_command",
        source: "slider",
        target: { kind: "param", key: "wheelSpinSpeed" },
        patch: { wheelSpinSpeed: 75 },
        coalesceKey: "slider:wheelSpin:g1",
        expectValueCheck: (s) => {
          expect(s.getSnapshot().documentView.values.wheelSpinSpeed).toBe(75);
        },
      },
      {
        id: "T16-ceramic-nl-feel-sculpt",
        fixture: "ceramic-studio-3d",
        mode: "natural_language",
        text: "把塑形力度调到 1.4",
        expectValueCheck: (s) => {
          expect(s.getSnapshot().documentView.values.sculptStrength).toBe(1.4);
        },
      },
      {
        id: "T17-ceramic-nl-transform-scale",
        fixture: "ceramic-studio-3d",
        mode: "natural_language",
        text: "把陶艺花瓶放大一点",
        expectValueCheck: (s) => {
          const vase = s.getSnapshot().documentView.entities.find((e) => e.entityId === "ceramic-vase")!;
          expect(Number(vase.props.scale)).toBeGreaterThan(1);
        },
      },
      {
        id: "T18-ceramic-direct-lamp-intensity",
        fixture: "ceramic-studio-3d",
        mode: "direct_command",
        source: "stage_direct",
        target: { kind: "entity_prop", entityId: "key-lamp" },
        patch: { intensity: 2.6 },
        expectValueCheck: (s) => {
          const lamp = s.getSnapshot().documentView.entities.find((e) => e.entityId === "key-lamp")!;
          expect(lamp.props.intensity).toBe(2.6);
        },
      },
      {
        id: "T19-ceramic-nl-undo",
        fixture: "ceramic-studio-3d",
        mode: "natural_language",
        text: "撤销上一步",
        expectValueCheck: (s) => {
          const lamp = s.getSnapshot().documentView.entities.find((e) => e.entityId === "key-lamp")!;
          expect(lamp.props.intensity).toBe(1.6);
        },
      },
      {
        id: "T20-ceramic-redo",
        fixture: "ceramic-studio-3d",
        mode: "redo",
        expectValueCheck: (s) => {
          const lamp = s.getSnapshot().documentView.entities.find((e) => e.entityId === "key-lamp")!;
          expect(lamp.props.intensity).toBe(2.6);
        },
      },

      // === Fixture 3: Clockwork Puzzle 2D (10 tasks) ===
      {
        id: "T21-puzzle-nl-camera-zoom",
        fixture: "clockwork-puzzle-2d",
        mode: "natural_language",
        text: "把镜头拉近一点",
        expectValueCheck: (s) => {
          const cam = s.getSnapshot().documentView.entities.find((e) => e.entityId === "puzzle-camera")!;
          expect(Number(cam.props.cameraZoom)).toBeGreaterThan(1.0);
        },
      },
      {
        id: "T22-puzzle-direct-camera-offset",
        fixture: "clockwork-puzzle-2d",
        mode: "direct_command",
        source: "inspector",
        target: { kind: "camera", entityId: "puzzle-camera" },
        patch: { offsetX: 60, offsetY: -40 },
        expectValueCheck: (s) => {
          const cam = s.getSnapshot().documentView.entities.find((e) => e.entityId === "puzzle-camera")!;
          expect(cam.props.offsetX).toBe(60);
          expect(cam.props.offsetY).toBe(-40);
        },
      },
      {
        id: "T23-puzzle-nl-material-tint",
        fixture: "clockwork-puzzle-2d",
        mode: "natural_language",
        text: "把主驱动齿轮颜色改成金色",
        expectValueCheck: (s) => {
          const gear = s.getSnapshot().documentView.entities.find((e) => e.entityId === "master-gear")!;
          expect(gear.props.tint).toBe("#facc15");
        },
      },
      {
        id: "T24-puzzle-direct-material-opacity",
        fixture: "clockwork-puzzle-2d",
        mode: "direct_command",
        source: "inspector",
        target: { kind: "material", entityId: "master-gear" },
        patch: { opacity: 0.75 },
        expectValueCheck: (s) => {
          const gear = s.getSnapshot().documentView.entities.find((e) => e.entityId === "master-gear")!;
          expect(gear.props.opacity).toBe(0.75);
        },
      },
      {
        id: "T25-puzzle-slider-feel-conveyor",
        fixture: "clockwork-puzzle-2d",
        mode: "direct_command",
        source: "slider",
        target: { kind: "param", key: "conveyorSpeed" },
        patch: { conveyorSpeed: 180 },
        coalesceKey: "slider:conveyor:g1",
        expectValueCheck: (s) => {
          expect(s.getSnapshot().documentView.values.conveyorSpeed).toBe(180);
        },
      },
      {
        id: "T26-puzzle-nl-feel-snapAngle",
        fixture: "clockwork-puzzle-2d",
        mode: "natural_language",
        text: "把齿轮步进角度调到 45",
        expectValueCheck: (s) => {
          expect(s.getSnapshot().documentView.values.gearSnapAngle).toBe(45);
        },
      },
      {
        id: "T27-puzzle-nl-transform-gear-pos",
        fixture: "clockwork-puzzle-2d",
        mode: "natural_language",
        text: "把主驱动齿轮往右移一点",
        expectValueCheck: (s) => {
          const gear = s.getSnapshot().documentView.entities.find((e) => e.entityId === "master-gear")!;
          expect(Number(gear.props.posX)).toBeGreaterThan(320);
        },
      },
      {
        id: "T28-puzzle-direct-nextRestart-toothCount",
        fixture: "clockwork-puzzle-2d",
        mode: "direct_command",
        source: "inspector",
        target: { kind: "entity_prop", entityId: "master-gear" },
        patch: { toothCount: 16 },
        expectValueCheck: (s) => {
          const gear = s.getSnapshot().documentView.entities.find((e) => e.entityId === "master-gear")!;
          expect(gear.props.toothCount).toBe(16);
        },
      },
      {
        id: "T29-puzzle-undo-toothCount",
        fixture: "clockwork-puzzle-2d",
        mode: "undo",
        expectValueCheck: (s) => {
          const gear = s.getSnapshot().documentView.entities.find((e) => e.entityId === "master-gear")!;
          expect(gear.props.toothCount).toBe(12);
        },
      },
      {
        id: "T30-puzzle-redo-toothCount",
        fixture: "clockwork-puzzle-2d",
        mode: "redo",
        expectValueCheck: (s) => {
          const gear = s.getSnapshot().documentView.entities.find((e) => e.entityId === "master-gear")!;
          expect(gear.props.toothCount).toBe(16);
        },
      },
    ];

    expect(tasks).toHaveLength(30);

    const stageAckLatenciesMs: number[] = [];
    const persistLatenciesMs: number[] = [];
    const nlResolveLatenciesMs: number[] = [];
    const checkpointLatenciesMs: number[] = [];

    for (const task of tasks) {
      const session = sessions.get(task.fixture)!;
      const stage = stages.get(task.fixture)!;
      const snapBefore = session.getSnapshot();

      let appliedCmd: EditCommand | undefined;
      let docRev = snapBefore.documentRevision;

      if (task.mode === "direct_command") {
        const cmd: EditCommandInput = {
          operationId: task.id,
          projectSessionEpoch: snapBefore.projectSessionEpoch,
          expectedDocumentRevision: snapBefore.documentRevision,
          target: task.target,
          patch: task.patch,
          ...(task.applyPolicy ? { applyPolicy: task.applyPolicy } : {}),
          ...(task.coalesceKey ? { coalesceKey: task.coalesceKey } : {}),
          source: task.source,
          label: task.id,
        };
        const tPersist0 = performance.now();
        const res = await session.dispatchEditCommand(cmd);
        persistLatenciesMs.push(performance.now() - tPersist0);
        expect(res.result.status).toBe("accepted");
        expect(res.result.requiresBuild).toBe(false);
        docRev = res.result.documentRevision;
        appliedCmd = {
          operationId: res.result.operationId,
          projectSessionEpoch: snapBefore.projectSessionEpoch,
          expectedDocumentRevision: snapBefore.documentRevision,
          target: task.target,
          patch: res.result.normalizedPatch!,
          applyPolicy: res.result.applyPolicy,
          source: task.source,
        };
      } else if (task.mode === "natural_language") {
        const tNl0 = performance.now();
        const resolved = resolveDeclaredNaturalLanguageEdit({
          text: task.text,
          documentView: snapBefore.documentView,
          projectSessionEpoch: snapBefore.projectSessionEpoch,
          ...(task.selectedEntityId ? { selectedEntityId: task.selectedEntityId } : {}),
          operationId: task.id,
        });
        nlResolveLatenciesMs.push(performance.now() - tNl0);
        expect(resolved.kind, task.id).not.toBe("not_declared");
        if (resolved.kind === "undo") {
          const tPersist0 = performance.now();
          const undone = await session.undo(snapBefore.projectSessionEpoch);
          persistLatenciesMs.push(performance.now() - tPersist0);
          expect(undone.result.status).toBe("accepted");
          docRev = undone.result.documentRevision;
          appliedCmd = undone.appliedCommand;
        } else if (resolved.kind === "redo") {
          const tPersist0 = performance.now();
          const redone = await session.redo(snapBefore.projectSessionEpoch);
          persistLatenciesMs.push(performance.now() - tPersist0);
          expect(redone.result.status).toBe("accepted");
          docRev = redone.result.documentRevision;
          appliedCmd = redone.appliedCommand;
        } else if (resolved.kind === "edit_command") {
          expect(resolved.usedRemoteModel).toBe(false);
          const tPersist0 = performance.now();
          const res = await session.dispatchEditCommand(resolved.command);
          persistLatenciesMs.push(performance.now() - tPersist0);
          expect(res.result.status).toBe("accepted");
          expect(res.result.requiresBuild).toBe(false);
          docRev = res.result.documentRevision;
          appliedCmd = { ...resolved.command, patch: res.result.normalizedPatch! };
        }
      } else if (task.mode === "undo") {
        const tPersist0 = performance.now();
        const undone = await session.undo(snapBefore.projectSessionEpoch);
        persistLatenciesMs.push(performance.now() - tPersist0);
        expect(undone.result.status).toBe("accepted");
        docRev = undone.result.documentRevision;
        appliedCmd = undone.appliedCommand;
      } else if (task.mode === "redo") {
        const tPersist0 = performance.now();
        const redone = await session.redo(snapBefore.projectSessionEpoch);
        persistLatenciesMs.push(performance.now() - tPersist0);
        expect(redone.result.status).toBe("accepted");
        docRev = redone.result.documentRevision;
        appliedCmd = redone.appliedCommand;
      }

      expect(appliedCmd).toBeDefined();
      const tStage0 = performance.now();
      const ack = stage.applyEditCommand(appliedCmd!, docRev);
      const ackRes = await session.ackStageRevision({
        projectSessionEpoch: snapBefore.projectSessionEpoch,
        appliedRevision: ack.appliedRevision,
        ok: ack.ok,
        ...(ack.operationId ? { operationId: ack.operationId } : {}),
        ...(ack.entityId ? { entityId: ack.entityId } : {}),
        appliedProps: ack.appliedProps,
        applyPolicy: ack.applyPolicy,
      });
      stageAckLatenciesMs.push(performance.now() - tStage0);

      expect(ack.ok).toBe(true);
      expect(ackRes.accepted).toBe(true);
      expect(ackRes.snapshot.lastStageAckRevision).toBe(docRev);
      // Editing declared props/params NEVER restarts an active playing run!
      expect(stage.restartCount).toBe(0);
      expect(stage.phase).toBe("playing");

      task.expectValueCheck(session);
    }

    // Create fast checkpoints for all 3 fixtures
    for (const id of fixtureIds) {
      const session = sessions.get(id)!;
      const tChk0 = performance.now();
      const chk = await session.createCheckpoint({ label: `phase1-${id}` });
      checkpointLatenciesMs.push(performance.now() - tChk0);
      expect(chk.ok).toBe(true);
      expect(chk.snapshot.dirty).toBe(false);
      expect(chk.snapshot.lastCheckpointId).toBe(chk.checkpointId);
    }

    // === Control Group: Undeclared / Behavior-Code Requests MUST route to coding_agent ===
    const controlPrompts: ReadonlyArray<{ fixture: Phase1FixtureId; text: string }> = [
      { fixture: "coastal-kart-3d", text: "新增一个二段跳连击计分机制和氮气赛道陷阱" },
      { fixture: "coastal-kart-3d", text: "add a new boss enemy AI that shoots homing missiles" },
      { fixture: "ceramic-studio-3d", text: "实现一套窑炉烧制温度物理模拟系统和商城排行榜" },
      { fixture: "clockwork-puzzle-2d", text: "当玩家连续答错三次就触发密室倒计时爆炸规则" },
      { fixture: "clockwork-puzzle-2d", text: "把隐藏成就点数调到 999" },
    ];
    for (const c of controlPrompts) {
      const snap = sessions.get(c.fixture)!.getSnapshot();
      const res = resolveDeclaredNaturalLanguageEdit({
        text: c.text,
        documentView: snap.documentView,
        projectSessionEpoch: snap.projectSessionEpoch,
      });
      expect(res.kind).toBe("not_declared");
      if (res.kind === "not_declared") {
        expect(res.suggestedPath).toBe("coding_agent");
      }
    }

    // === Phase 1 Stop-Line Budget Assertions ===
    // This model suite does not invoke StudioHost/coding agents. It cannot establish end-to-end invocation counts.

    const stageAckP95 = percentile(stageAckLatenciesMs, 95);
    const persistP95 = percentile(persistLatenciesMs, 95);
    const nlResolveP95 = percentile(nlResolveLatenciesMs, 95);
    const checkpointP95 = percentile(checkpointLatenciesMs, 95);

    expect(stageAckP95).toBeLessThan(100);
    expect(persistP95).toBeLessThan(300);
    expect(nlResolveP95).toBeLessThan(2000);
    expect(checkpointP95).toBeLessThan(2000);

    console.info(
      `[Phase1-Acceptance] 30/30 document model tasks passed | end-to-end Agent/build counts unmeasured | ` +
        `modelAck_p95=${stageAckP95}ms (<100ms) | persist_p95=${persistP95}ms (<300ms) | ` +
        `nlResolve_p95=${nlResolveP95}ms (<2000ms) | checkpoint_p95=${checkpointP95}ms (<2000ms) | ` +
        `control_not_declared=${controlPrompts.length}/${controlPrompts.length}`,
    );
  });

  it("merges validate/build under identical inputs via CompilationReceiptCache (100% repeat hit rate) and preserves baseline templates", async () => {
    const cache = new CompilationReceiptCache();
    try {
      // Test both Three 3D (ceramic-studio-3d) and Phaser 2D (clockwork-puzzle-2d) real workspaces
      const threeDir = await makeTempDir("pm-receipt-three-");
      const phaserDir = await makeTempDir("pm-receipt-phaser-");
      const threeOut1 = await makeTempDir("pm-receipt-three-out1-");
      const threeOut2 = await makeTempDir("pm-receipt-three-out2-");
      const threeOut3 = await makeTempDir("pm-receipt-three-out3-");
      const phaserOut1 = await makeTempDir("pm-receipt-phaser-out1-");
      const phaserOut2 = await makeTempDir("pm-receipt-phaser-out2-");

      const { engine: threeEngine } = await materializePhase1FixtureWorkspace("ceramic-studio-3d", threeDir);
      const { engine: phaserEngine } = await materializePhase1FixtureWorkspace("clockwork-puzzle-2d", phaserDir);

      const threeBuildSpy = vi.spyOn(threeEngine, "build");
      const phaserBuildSpy = vi.spyOn(phaserEngine, "build");

      // 1. Cold validate+build (1 single esbuild pass)
      const firstThree = await cache.validateAndBuildWithReceipt(threeEngine, threeDir, threeOut1, { timeoutMs: 60_000 });
      expect(firstThree.cacheHit).toBe(false);
      expect(firstThree.validation.ok).toBe(true);
      expect(firstThree.artifact).toBeDefined();
      expect(threeBuildSpy).toHaveBeenCalledTimes(1);

      // 2. Candidate preview / play_session / formal acceptance with identical input -> 100% cache hits!
      const secondThree = await cache.validateAndBuildWithReceipt(threeEngine, threeDir, threeOut2, { timeoutMs: 60_000 });
      const thirdThree = await cache.validateWithReceipt(threeEngine, threeDir, { timeoutMs: 30_000 });
      const fourthThree = await cache.buildWithReceipt(threeEngine, threeDir, threeOut3, { timeoutMs: 60_000 });

      expect(secondThree.cacheHit).toBe(true);
      expect(thirdThree.cacheHit).toBe(true);
      expect(fourthThree.cacheHit).toBe(true);
      expect(secondThree.receipt.receiptId).toBe(firstThree.receipt.receiptId);
      expect(secondThree.artifact!.artifactDigestHex).toBe(firstThree.artifact!.artifactDigestHex);
      expect(fourthThree.artifact.artifactDigestHex).toBe(firstThree.artifact!.artifactDigestHex);
      // Underlying esbuild build was still called ONLY ONCE across 4 validate/build operations!
      expect(threeBuildSpy).toHaveBeenCalledTimes(1);

      // 3. Mutating any source/config file invalidates receipt immediately (never stale!)
      await writeFile(path.join(threeDir, "src", "note.txt"), "changed", "utf8");
      const afterMutate = await cache.validateAndBuildWithReceipt(threeEngine, threeDir, threeOut2, { timeoutMs: 60_000 });
      expect(afterMutate.cacheHit).toBe(false);
      expect(afterMutate.receipt.receiptId).not.toBe(firstThree.receipt.receiptId);
      expect(threeBuildSpy).toHaveBeenCalledTimes(2);

      // 4. Phaser 2D fixture also hits 100% on repeat compile
      const firstPhaser = await cache.validateAndBuildWithReceipt(phaserEngine, phaserDir, phaserOut1, { timeoutMs: 60_000 });
      const secondPhaser = await cache.validateAndBuildWithReceipt(phaserEngine, phaserDir, phaserOut2, { timeoutMs: 60_000 });
      expect(firstPhaser.cacheHit).toBe(false);
      expect(firstPhaser.validation.ok).toBe(true);
      expect(secondPhaser.cacheHit).toBe(true);
      expect(secondPhaser.artifact!.artifactDigestHex).toBe(firstPhaser.artifact!.artifactDigestHex);
      expect(phaserBuildSpy).toHaveBeenCalledTimes(1);

      // 5. Verify untouched original baseline templates (reedlight-post + pixel-dash) remain valid baselines
      const baselineThreeDir = await makeTempDir("pm-baseline-reedlight-");
      const baselinePhaserDir = await makeTempDir("pm-baseline-pixel-dash-");
      const rawThree = new Three3DEngineAdapter();
      const rawPhaser = new Phaser2DEngineAdapter();
      await rawThree.scaffold(baselineThreeDir, "reedlight-post", "Baseline Reedlight");
      await rawPhaser.scaffold(baselinePhaserDir, "pixel-dash", "Baseline Pixel Dash");
      expect((await rawThree.validate(baselineThreeDir, { timeoutMs: 60_000 })).ok).toBe(true);
      expect((await rawPhaser.validate(baselinePhaserDir, { timeoutMs: 60_000 })).ok).toBe(true);

      const stats = cache.getStats();
      expect(stats.combinedCacheHits).toBe(2);
      expect(stats.validateCacheHits).toBe(1);
      expect(stats.buildCacheHits).toBe(1);
    } finally {
      await cache.dispose();
    }
  }, 60_000);

  it("enforces R6-B bilingual single-field NL coverage (color/scale/speed/camera + volume/difficulty) and strict fail-closed rejection", () => {
    const phaserOriginalDoc: EditableDocumentView = {
      schemaVersion: 1,
      projectId: "proj-phaser-orig",
      engineId: "phaser-2d",
      skeletonId: "blank",
      documentRevision: 2,
      specs: [
        { key: "moveSpeed", label: "主角速度", type: "number", min: 80, max: 520, step: 10, defaultValue: 220, category: "feel" },
        { key: "volume", label: "音量", type: "number", min: 0, max: 1, step: 0.1, defaultValue: 0.7, category: "presentation" },
        { key: "bgmEnabled", label: "背景音乐", type: "boolean", defaultValue: true, category: "presentation" },
        { key: "difficulty", label: "难度", type: "number", min: 1, max: 5, step: 1, defaultValue: 2, category: "difficulty" },
      ],
      values: { moveSpeed: 220, volume: 0.7, bgmEnabled: true, difficulty: 2 },
      entities: [
        {
          entityId: "hero-actor",
          sceneId: "main",
          label: "主角",
          kind: "player",
          aliases: ["hero", "player", "角色"],
          tuningKeys: ["moveSpeed"],
          assetSlotId: null,
          editableProps: [
            { key: "color", label: "颜色", group: "material", type: "color", applyPolicy: "live" },
            { key: "scale", label: "大小", group: "transform", type: "number", min: 0.5, max: 2.5, step: 0.1, applyPolicy: "live" },
            { key: "moveSpeed", label: "移动速度", group: "prop", type: "number", min: 80, max: 520, step: 10, applyPolicy: "live" },
          ],
          props: { color: "#38bdf8", scale: 1, moveSpeed: 220 },
        },
        {
          entityId: "main-camera",
          sceneId: "main",
          label: "主镜头",
          kind: "camera",
          aliases: ["camera", "镜头"],
          tuningKeys: [],
          assetSlotId: null,
          editableProps: [
            { key: "zoom", label: "镜头缩放", group: "camera", type: "number", min: 0.5, max: 2.0, step: 0.1, applyPolicy: "live" },
          ],
          props: { zoom: 1 },
        },
      ],
      assetSlots: [],
      cameraEntityId: "main-camera",
    };

    const threeOriginalDoc: EditableDocumentView = {
      schemaVersion: 1,
      projectId: "proj-three-orig",
      engineId: "three-3d",
      skeletonId: "original",
      documentRevision: 2,
      specs: [
        { key: "moveSpeed", label: "主角速度", type: "number", min: 2, max: 14, step: 0.5, defaultValue: 6, category: "feel" },
      ],
      values: { moveSpeed: 6 },
      entities: [
        {
          entityId: "hero-focus",
          sceneId: "main",
          label: "主角",
          kind: "player",
          aliases: ["hero", "player", "角色"],
          tuningKeys: ["moveSpeed"],
          assetSlotId: null,
          editableProps: [
            { key: "color", label: "颜色", group: "material", type: "color", applyPolicy: "live" },
            { key: "scale", label: "大小", group: "transform", type: "number", min: 0.5, max: 2.5, step: 0.1, applyPolicy: "live" },
          ],
          props: { color: "#38bdf8", scale: 1 },
        },
        {
          entityId: "main-camera",
          sceneId: "main",
          label: "主镜头",
          kind: "camera",
          aliases: ["camera", "镜头"],
          tuningKeys: [],
          assetSlotId: null,
          editableProps: [
            { key: "posZ", label: "镜头距离", group: "camera", type: "number", min: -200, max: 200, step: 0.2, unit: "m", applyPolicy: "live" },
            { key: "fov", label: "视野", group: "camera", type: "number", min: 25, max: 90, step: 1, unit: "deg", applyPolicy: "live" },
          ],
          props: { posZ: 12, fov: 45 },
        },
      ],
      assetSlots: [],
      cameraEntityId: "main-camera",
    };

    // Positive bilingual cases: color, scale, player speed, camera (zoom + wide-range posZ), volume/music/difficulty
    const rColor = resolveDeclaredNaturalLanguageEdit({
      text: "改成红色",
      documentView: phaserOriginalDoc,
      projectSessionEpoch: 2,
      selectedEntityId: "hero-actor",
    });
    expect(rColor).toMatchObject({ kind: "edit_command", command: { target: { kind: "material", entityId: "hero-actor" }, patch: { color: "#ef4444" } } });

    const rScaleEn = resolveDeclaredNaturalLanguageEdit({
      text: "make bigger",
      documentView: phaserOriginalDoc,
      projectSessionEpoch: 2,
      selectedEntityId: "hero-actor",
    });
    expect(rScaleEn.kind).toBe("edit_command");
    if (rScaleEn.kind === "edit_command") {
      expect(Number(rScaleEn.command.patch.scale)).toBeGreaterThan(1);
    }

    const rSpeedZh = resolveDeclaredNaturalLanguageEdit({
      text: "让主角跑快一点",
      documentView: phaserOriginalDoc,
      projectSessionEpoch: 2,
    });
    expect(rSpeedZh.kind).toBe("edit_command");
    if (rSpeedZh.kind === "edit_command") {
      expect(Number(rSpeedZh.command.patch.moveSpeed)).toBeGreaterThan(220);
    }

    const rSpeedEn = resolveDeclaredNaturalLanguageEdit({
      text: "make the player faster",
      documentView: threeOriginalDoc,
      projectSessionEpoch: 2,
    });
    expect(rSpeedEn.kind).toBe("edit_command");
    if (rSpeedEn.kind === "edit_command") {
      expect(rSpeedEn.command.target).toEqual({ kind: "param", key: "moveSpeed" });
      expect(Number(rSpeedEn.command.patch.moveSpeed)).toBeGreaterThan(6);
    }

    const rCamZh = resolveDeclaredNaturalLanguageEdit({
      text: "把主镜头再拉远一点",
      documentView: phaserOriginalDoc,
      projectSessionEpoch: 2,
    });
    expect(rCamZh.kind).toBe("edit_command");
    if (rCamZh.kind === "edit_command") {
      expect(rCamZh.command.target).toMatchObject({ kind: "camera", entityId: "main-camera" });
      expect(Number(rCamZh.command.patch.zoom)).toBeLessThan(1);
    }

    // Wide-range Three 3D camera posZ ([-200, 200]) uses proportional safe step instead of jumping 40m!
    const rCamThreeEn = resolveDeclaredNaturalLanguageEdit({
      text: "pull the camera back a bit",
      documentView: threeOriginalDoc,
      projectSessionEpoch: 2,
    });
    expect(rCamThreeEn.kind).toBe("edit_command");
    if (rCamThreeEn.kind === "edit_command") {
      const nextZ = Number(rCamThreeEn.command.patch.posZ);
      expect(nextZ).toBeGreaterThan(12);
      expect(nextZ).toBeLessThan(18);
    }

    // Volume / music / difficulty compatibility
    expect(
      resolveDeclaredNaturalLanguageEdit({ text: "把音量调小一点", documentView: phaserOriginalDoc, projectSessionEpoch: 2 }).kind,
    ).toBe("edit_command");
    expect(
      resolveDeclaredNaturalLanguageEdit({ text: "关闭背景音乐", documentView: phaserOriginalDoc, projectSessionEpoch: 2 }).kind,
    ).toBe("edit_command");
    expect(
      resolveDeclaredNaturalLanguageEdit({ text: "把难度调高一点", documentView: phaserOriginalDoc, projectSessionEpoch: 2 }).kind,
    ).toBe("edit_command");

    // Strict fail-closed negative corpus (NEVER silently execute the first half!)
    const failClosedInputs: ReadonlyArray<{ text: string; doc?: EditableDocumentView; selectedEntityId?: string }> = [
      { text: "把主角改成红色顺便放大一点", selectedEntityId: "hero-actor" },
      { text: "make the hero red bigger", selectedEntityId: "hero-actor" },
      { text: "make the hero red set", selectedEntityId: "hero-actor" },
      { text: "pull the camera back move the camera back" },
      { text: "set camera zoom to 1.1 move the camera back" },
      { text: "set camera zoom to 1.3 m" },
      { text: "make the player faster make the player faster" },
      { text: "turn music off turn music" },
      { text: "把难度调高难度调高一点" },
      { text: "让主角跑快一点", doc: { ...threeOriginalDoc, values: { ...threeOriginalDoc.values, moveSpeed: 14 } } },
      { text: "除了主角都改成蓝色", selectedEntityId: "hero-actor" },
      { text: "不要把主角改成红色", selectedEntityId: "hero-actor" },
      { text: "让主镜头跟随主角" },
      { text: "让敌人跑快一点" },
      { text: "把主角大小调到 99", selectedEntityId: "hero-actor" },
      { text: "把主角速度调快 20%" },
      { text: "把主镜头拉远一点并把主角改成红色", selectedEntityId: "hero-actor" },
      {
        text: "让主角跑快一点",
        doc: {
          ...phaserOriginalDoc,
          specs: [
            ...phaserOriginalDoc.specs,
            { key: "dashSpeed", label: "冲刺速度", type: "number", min: 80, max: 520, step: 10, defaultValue: 280, category: "feel" },
          ],
        },
      },
      {
        text: "让主角跑快一点",
        doc: {
          ...phaserOriginalDoc,
          specs: [
            ...phaserOriginalDoc.specs,
            { key: "enemySpeed", label: "敌人速度", type: "number" as const, min: 60, max: 400, step: 10, defaultValue: 160, category: "feel" as const },
          ],
          values: { ...phaserOriginalDoc.values, enemySpeed: 160 },
          entities: phaserOriginalDoc.entities.map((e) =>
            e.entityId === "hero-actor"
              ? { ...e, editableProps: e.editableProps.filter((p) => p.key !== "moveSpeed"), tuningKeys: [] }
              : e,
          ),
        },
      },
      {
        text: "把镜头拉远一点",
        doc: {
          ...phaserOriginalDoc,
          entities: [
            ...phaserOriginalDoc.entities,
            {
              entityId: "mini-camera",
              sceneId: "main",
              label: "小地图镜头",
              kind: "camera",
              aliases: ["camera"],
              tuningKeys: [],
              assetSlotId: null,
              editableProps: [{ key: "zoom", label: "缩放", group: "camera", type: "number", min: 0.5, max: 2, step: 0.1, applyPolicy: "live" }],
              props: { zoom: 1 },
            },
          ],
        },
      },
    ];

    for (const item of failClosedInputs) {
      const res = resolveDeclaredNaturalLanguageEdit({
        text: item.text,
        documentView: item.doc ?? phaserOriginalDoc,
        projectSessionEpoch: 2,
        ...(item.selectedEntityId ? { selectedEntityId: item.selectedEntityId } : {}),
      });
      expect(res.kind, `Expected fail-closed for "${item.text}"`).toBe("not_declared");
    }
  });
});
