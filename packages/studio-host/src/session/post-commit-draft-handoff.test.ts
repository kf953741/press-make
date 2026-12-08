import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema, type PlaytestEvidence } from "@pressmake/protocol";
import { computeTrackedSourceDigest } from "@pressmake/protocol/node";
import { StudioHost } from "../host.js";
import { createDeterministicStudioSession } from "../project-lifecycle.js";
import { CreatorSession } from "./creator-session.js";
import {
  createCreatorCheckpointOp,
  dispatchEditCommandOp,
  getCreatorSessionStateOp,
  redoEditCommandOp,
  undoEditCommandOp,
  type HostCreatorSessionBridge,
} from "./host-session-ops.js";
import { materializePhase1FixtureWorkspace } from "./phase1-fixtures.js";
import {
  planPostCommitDraftHandoff,
  runPostCommitDraftHandoff,
} from "./post-commit-draft-handoff.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=",
  "base64",
);

const tempDirs: string[] = [];

async function makeTempDir(prefix = "pm-handoff-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makePassingPlaytest(suiteVersion = "handoff-test-v1"): PlaytestExecutor {
  return {
    suiteVersion,
    async run({ artifact, profile, seed, startSceneId, evidenceOutputDir, evidenceBaseDir }): Promise<PlaytestEvidence> {
      await mkdir(evidenceOutputDir, { recursive: true });
      const frames = new Map<string, string>();
      for (const vp of profile.viewports) {
        const abs = path.join(evidenceOutputDir, `${vp.id}-playing.png`);
        await writeFile(abs, TINY_PNG);
        frames.set(
          vp.id,
          evidenceBaseDir ? path.relative(evidenceBaseDir, abs).split(path.sep).join("/") : abs,
        );
      }
      return PlaytestEvidenceSchema.parse({
        schemaVersion: 1,
        evidenceId: `ev-${seed}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        artifactDigestHex: artifact.artifactDigestHex,
        artifactDigestLabel: artifact.artifactDigestLabel,
        seed,
        startSceneId,
        testSuiteVersion: suiteVersion,
        hookDetected: true,
        gameplayMode: profile.gameplayMode ?? "arcade-action",
        verificationLevel: "gameplay_verified",
        verificationTrack: "full_gate",
        promotable: true,
        environments: profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: profile.viewports.flatMap((vp) =>
          [
            ...profile.mandatoryAssertions,
            ...(profile.experienceProbe ? ["representative_action_replayed"] : []),
          ].map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frames.get(vp.id)!,
          })),
        ),
        contactSheetPaths: profile.viewports.map((vp) => frames.get(vp.id)!),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 5,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

describe("Post-AI-commit draft handoff in CreatorSession + StudioHost", () => {
  it(
    "full scenario: tune param -> Agent edits unrelated file & commits -> play new revision -> reopen/restart -> undo",
    async () => {
      const root = await makeTempDir("pm-handoff-e2e-");
      const projectDir = path.join(root, "cove-game");
      const host = new StudioHost({
        playtest: makePassingPlaytest(),
        codingSessionFactory: ({ initialSnapshot }) => {
          const base = createDeterministicStudioSession(initialSnapshot);
          return {
            ...base,
            async run(req) {
              // Simulate a normal AI coding commit touching an UNRELATED source file (leaving config.json untouched).
              await writeFile(
                path.join(req.workspaceDir, "src", "hud-banner-note.ts"),
                "export const HUD_BANNER_VERSION = 'v2-unrelated-feature';\n",
                "utf8",
              );
              return base.run(req);
            },
          };
        },
      });

      try {
        const created = await host.createProject({
          targetDir: projectDir,
          name: "Handoff Full Flow",
          engineId: "phaser-2d",
          skeletonId: "sunlit-cove",
          autoBootstrapV1: false,
        });
        const projectId = created.project.projectId;
        const v1 = await host.ensureV1Bootstrapped({ projectId, projectSessionId: created.projectSessionId });
        expect(v1?.committed).toBe(true);

        const initialSnap = await host.getCreatorSessionState({
          projectId,
          projectSessionId: created.projectSessionId,
        });
        const baseCruiseSpeed = initialSnap.documentView.values.cruiseSpeed as number;
        expect(typeof baseCruiseSpeed).toBe("number");
        const step1Speed = baseCruiseSpeed + 20;
        const step2Speed = baseCruiseSpeed + 40;

        // 1. User tunes declared parameter in two distinct undoable steps
        const edit1 = await host.dispatchEditCommand({
          projectId,
          projectSessionId: created.projectSessionId,
          command: {
            operationId: "tune-speed-step-1",
            projectSessionEpoch: initialSnap.projectSessionEpoch,
            expectedDocumentRevision: initialSnap.documentRevision,
            target: { kind: "param", key: "cruiseSpeed" },
            patch: { cruiseSpeed: step1Speed },
            source: "slider",
            label: "Increase cruise speed (1)",
          },
        });
        expect(edit1.result.status).toBe("accepted");

        const edit2 = await host.dispatchEditCommand({
          projectId,
          projectSessionId: created.projectSessionId,
          command: {
            operationId: "tune-speed-step-2",
            projectSessionEpoch: edit1.snapshot.projectSessionEpoch,
            expectedDocumentRevision: edit1.snapshot.documentRevision,
            target: { kind: "param", key: "cruiseSpeed" },
            patch: { cruiseSpeed: step2Speed },
            source: "slider",
            label: "Increase cruise speed (2)",
          },
        });
        expect(edit2.result.status).toBe("accepted");
        expect(edit2.snapshot.undoCount).toBe(2);

        // 2. Agent edits unrelated file & commits v2
        const stateBeforeTurn = await host.getProjectState();
        const aiTurn = await host.submitAgentTurn({
          projectId,
          projectSessionId: created.projectSessionId,
          prompt: "Add an unrelated HUD banner module",
          expectedRevision: stateBeforeTurn.pointers.previewRev ?? 1,
          expectedCasVersion: stateBeforeTurn.pointers.casVersion,
        });
        expect(aiTurn.committed).toBe(true);
        expect(aiTurn.revision?.revision).toBe(2);

        // Verify post-commit session epoch incremented, param draft replayed cleanly, undo preserved!
        const afterCommit = await host.getCreatorSessionState({
          projectId,
          projectSessionId: created.projectSessionId,
        });
        expect(afterCommit.projectSessionEpoch).toBeGreaterThan(edit2.snapshot.projectSessionEpoch);
        expect(afterCommit.documentView.values.cruiseSpeed).toBe(step2Speed);
        expect(afterCommit.dirty).toBe(true);
        expect(afterCommit.canUndo).toBe(true);
        expect(afterCommit.undoCount).toBe(2);
        expect(afterCommit.postCommitHandoff).toMatchObject({
          status: "replayed",
          committedRevision: 2,
          replayedParamKeys: ["cruiseSpeed"],
          replayedStepCount: 2,
          conflicts: [],
        });

        // 3. Play new revision v2 via real preview server
        const preview = await host.startPreview({
          projectId,
          projectSessionId: created.projectSessionId,
          revision: 2,
          frameAncestorsOrigin: "pressmake://workbench",
        });
        expect(preview.revision).toBe(2);
        const resp = await fetch(preview.baseUrl);
        expect(resp.status).toBe(200);
        await host.stopPreview();

        // Verify unrelated AI commit file is present on disk
        const hudNote = await readFile(path.join(projectDir, "src", "hud-banner-note.ts"), "utf8");
        expect(hudNote).toContain("v2-unrelated-feature");

        // 4. Reopen / restart project -> draft AND undo stack survive restart!
        await host.closeProject();
        const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
        const reopenedSession = await host.getCreatorSessionState({
          projectId: reopened.project.projectId,
          projectSessionId: reopened.projectSessionId,
        });
        expect(reopenedSession.documentView.values.cruiseSpeed).toBe(step2Speed);
        expect(reopenedSession.dirty).toBe(true);
        expect(reopenedSession.canUndo).toBe(true);
        expect(reopenedSession.undoCount).toBe(2);
        expect(reopenedSession.postCommitHandoff?.status).toBe("replayed");

        // 5. Undo step 2 -> step 1 -> base value
        const undo1 = await host.undoEditCommand({
          projectId: reopened.project.projectId,
          projectSessionId: reopened.projectSessionId,
          projectSessionEpoch: reopenedSession.projectSessionEpoch,
        });
        expect(undo1.result.status).toBe("accepted");
        expect(undo1.snapshot.documentView.values.cruiseSpeed).toBe(step1Speed);
        expect(undo1.snapshot.undoCount).toBe(1);
        expect(undo1.snapshot.canRedo).toBe(true);

        const undo2 = await host.undoEditCommand({
          projectId: reopened.project.projectId,
          projectSessionId: reopened.projectSessionId,
          projectSessionEpoch: undo1.snapshot.projectSessionEpoch,
        });
        expect(undo2.result.status).toBe("accepted");
        expect(undo2.snapshot.documentView.values.cruiseSpeed).toBe(baseCruiseSpeed);
        expect(undo2.snapshot.undoCount).toBe(0);
      } finally {
        await host.closeProject();
      }
    },
    60_000,
  );

  it("same-field AI edit preserves new AI commit, archives old draft with recoverable ref, and projects archived_conflict", async () => {
    const root = await makeTempDir("pm-handoff-same-field-");
    const projectDir = path.join(root, "same-field");
    let aiCommittedSpeed = 0;

    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      codingSessionFactory: ({ initialSnapshot }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          async run(req) {
            const cfgPath = path.join(req.workspaceDir, "src", "config.json");
            const cfg = JSON.parse(await readFile(cfgPath, "utf8")) as {
              values: Record<string, number | boolean>;
            };
            aiCommittedSpeed = (cfg.values.cruiseSpeed as number) - 20;
            cfg.values.cruiseSpeed = aiCommittedSpeed;
            await writeFile(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
            return base.run(req);
          },
        };
      },
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Same Field Conflict",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const projectId = created.project.projectId;
      await host.ensureV1Bootstrapped({ projectId, projectSessionId: created.projectSessionId });

      const s1 = await host.getCreatorSessionState({ projectId, projectSessionId: created.projectSessionId });
      const userDraftSpeed = (s1.documentView.values.cruiseSpeed as number) + 30;
      await host.dispatchEditCommand({
        projectId,
        projectSessionId: created.projectSessionId,
        command: {
          operationId: "user-draft-speed",
          projectSessionEpoch: s1.projectSessionEpoch,
          expectedDocumentRevision: s1.documentRevision,
          target: { kind: "param", key: "cruiseSpeed" },
          patch: { cruiseSpeed: userDraftSpeed },
          source: "slider",
        },
      });

      const beforeTurn = await host.getProjectState();
      const turn = await host.submitAgentTurn({
        projectId,
        projectSessionId: created.projectSessionId,
        prompt: "Lower cruiseSpeed for tighter handling",
        expectedRevision: beforeTurn.pointers.previewRev ?? 1,
        expectedCasVersion: beforeTurn.pointers.casVersion,
      });
      expect(turn.committed).toBe(true);

      const afterCommit = await host.getCreatorSessionState({
        projectId,
        projectSessionId: created.projectSessionId,
      });
      // AI's committed value is preserved, never clobbered by stale draft!
      expect(afterCommit.documentView.values.cruiseSpeed).toBe(aiCommittedSpeed);
      expect(afterCommit.dirty).toBe(false);
      expect(afterCommit.canUndo).toBe(false);
      expect(afterCommit.postCommitHandoff).toMatchObject({
        status: "archived_conflict",
        committedRevision: 2,
        replayedParamKeys: [],
        replayedStepCount: 0,
        conflicts: [
          expect.objectContaining({
            kind: "same_field_edited",
            key: "cruiseSpeed",
            previousValue: userDraftSpeed,
          }),
        ],
      });

      const archiveFile = afterCommit.postCommitHandoff?.archivedJournalFile;
      expect(archiveFile).toMatch(/^journal-before-source-change-.*\.json$/);
      const archivedRaw = JSON.parse(
        await readFile(path.join(projectDir, ".pressmake", "creator-session", archiveFile!), "utf8"),
      ) as { documentView: { values: Record<string, number | boolean> } };
      expect(archivedRaw.documentView.values.cruiseSpeed).toBe(userDraftSpeed);
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("deleted param spec preserves new AI commit, archives old draft with recoverable ref, and projects spec_deleted conflict", async () => {
    const root = await makeTempDir("pm-handoff-deleted-spec-");
    const projectDir = path.join(root, "deleted-spec");

    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      codingSessionFactory: ({ initialSnapshot }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          async run(req) {
            const cfgPath = path.join(req.workspaceDir, "src", "config.json");
            const cfg = JSON.parse(await readFile(cfgPath, "utf8")) as {
              specs: Array<{ key: string }>;
              values: Record<string, number | boolean>;
            };
            cfg.specs = cfg.specs.filter((s) => s.key !== "cruiseSpeed");
            delete cfg.values.cruiseSpeed;
            await writeFile(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
            return base.run(req);
          },
        };
      },
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Deleted Spec Conflict",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const projectId = created.project.projectId;
      await host.ensureV1Bootstrapped({ projectId, projectSessionId: created.projectSessionId });

      const s1 = await host.getCreatorSessionState({ projectId, projectSessionId: created.projectSessionId });
      const userDraftSpeed = (s1.documentView.values.cruiseSpeed as number) + 30;
      const draftEdit = await host.dispatchEditCommand({
        projectId,
        projectSessionId: created.projectSessionId,
        command: {
          operationId: "user-draft-deleted-spec",
          projectSessionEpoch: s1.projectSessionEpoch,
          expectedDocumentRevision: s1.documentRevision,
          target: { kind: "param", key: "cruiseSpeed" },
          patch: { cruiseSpeed: userDraftSpeed },
          source: "slider",
        },
      });
      expect(draftEdit.result.status).toBe("accepted");
      const appliedDraftSpeed = draftEdit.result.normalizedPatch?.cruiseSpeed as number;

      const beforeTurn = await host.getProjectState();
      const turn = await host.submitAgentTurn({
        projectId,
        projectSessionId: created.projectSessionId,
        prompt: "Remove legacy cruiseSpeed tuning parameter",
        expectedRevision: beforeTurn.pointers.previewRev ?? 1,
        expectedCasVersion: beforeTurn.pointers.casVersion,
      });
      expect(turn.committed).toBe(true);

      const afterCommit = await host.getCreatorSessionState({
        projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(afterCommit.documentView.specs.some((s) => s.key === "cruiseSpeed")).toBe(false);
      expect(afterCommit.dirty).toBe(false);
      expect(afterCommit.postCommitHandoff).toMatchObject({
        status: "archived_conflict",
        committedRevision: 2,
        replayedParamKeys: [],
        conflicts: [
          expect.objectContaining({
            kind: "spec_deleted",
            key: "cruiseSpeed",
            previousValue: appliedDraftSpeed,
          }),
        ],
      });
      const archiveFile = afterCommit.postCommitHandoff?.archivedJournalFile;
      expect(archiveFile).toMatch(/^journal-before-source-change-.*\.json$/);
      const files = await readdir(path.join(projectDir, ".pressmake", "creator-session"));
      expect(files).toContain(archiveFile);
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("classifies incompatible schema ranges and entity/asset composition drafts as conflicts without blind replay", async () => {
    const dir = await makeTempDir("pm-handoff-plan-");
    await materializePhase1FixtureWorkspace("coastal-kart-3d", dir);
    const session = await CreatorSession.open({
      workspaceDir: dir,
      projectId: "plan-check",
      projectSessionEpoch: 1,
      engineId: "three-3d",
    });
    await session.dispatchEditCommand({
      operationId: "op-speed",
      projectSessionEpoch: 1,
      expectedDocumentRevision: 0,
      target: { kind: "param", key: "topSpeed" },
      patch: { topSpeed: 48 },
      source: "slider",
    });
    await session.dispatchEditCommand({
      operationId: "op-entity-color",
      projectSessionEpoch: 1,
      expectedDocumentRevision: 1,
      target: { kind: "material", entityId: "hero-kart" },
      patch: { color: "#38bdf8" },
      source: "inspector",
    });
    const pending = await session.capturePendingDraftAndClose();
    const newBaseConfig = structuredClone(pending.baseConfig);
    // Narrow topSpeed max so 48 is out of schema bounds even though baseline value is unchanged
    const topSpeedSpec = newBaseConfig.specs.find((s) => s.key === "topSpeed");
    if (topSpeedSpec && topSpeedSpec.type === "number") {
      topSpeedSpec.max = 44;
    }

    const plan = planPostCommitDraftHandoff({
      pendingDraft: pending,
      newBaseRev: "b".repeat(64),
      newBaseConfig,
      newBaseDocument: pending.baseDocument,
      nextEpoch: 2,
      commandKind: "edit",
    });
    expect(plan.hadPendingDraft).toBe(true);
    expect(plan.replayCommands).toHaveLength(0);
    expect(plan.replayedParamKeys).toEqual([]);
    expect(plan.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "spec_incompatible", key: "topSpeed", previousValue: 48 }),
        expect.objectContaining({ kind: "entity_or_asset_draft", key: "hero-kart.color", previousValue: "#38bdf8" }),
      ]),
    );
  });

  it("archives a slider when the AI changes its mirrored entity property without changing config.json", async () => {
    const dir = await makeTempDir();
    await materializePhase1FixtureWorkspace("coastal-kart-3d", dir);
    const opts = { workspaceDir: dir, projectId: "mirror-conflict", projectSessionId: "sess", engineId: "three-3d" };
    const prev = await CreatorSession.open({ ...opts, projectSessionEpoch: 1 });
    const accepted = await prev.dispatchEditCommand({
      operationId: "draft-camera-distance",
      projectSessionEpoch: 1, expectedDocumentRevision: 0,
      target: { kind: "param", key: "chaseDistance" }, patch: { chaseDistance: 7 }, source: "slider",
    });
    expect(accepted.result.status).toBe("accepted");
    const docPath = path.join(dir, "src", "editable-document.json");
    const editable = JSON.parse(await readFile(docPath, "utf8")) as ReturnType<CreatorSession["getBaseDocument"]>;
    editable.entities.find((entity) => entity.entityId === "main-camera")!.props.chaseDistance = 8;
    await writeFile(docPath, JSON.stringify(editable));

    const handoff = await runPostCommitDraftHandoff({
      ...opts, committedRevision: 2, commandKind: "edit", previousSession: prev,
      allocateNextEpoch: () => 2, isStillActive: () => true,
      openNextSession: (epoch, startFromCommittedSource) =>
        CreatorSession.open({ ...opts, projectSessionEpoch: epoch, startFromCommittedSource }),
    });
    expect(handoff.handoff).toMatchObject({
      status: "archived_conflict", replayedParamKeys: [],
      conflicts: [expect.objectContaining({ kind: "entity_or_asset_draft", key: "chaseDistance", previousValue: 7 })],
      archivedJournalFile: expect.any(String),
    });
    expect(handoff.nextSession?.getSnapshot().documentView.entities.find((entity) => entity.entityId === "main-camera")?.props.chaseDistance).toBe(8);
    const reopened = await CreatorSession.open({ ...opts, projectSessionEpoch: 3 });
    expect(reopened.getSnapshot().postCommitHandoff).toEqual(handoff.handoff);
  });

  it("isolates new undo steps from already-promoted history on a same-source commit", async () => {
    const dir = await makeTempDir();
    await materializePhase1FixtureWorkspace("coastal-kart-3d", dir);
    const opts = { workspaceDir: dir, projectId: "same-source", projectSessionId: "sess", engineId: "three-3d" };
    const prev = await CreatorSession.open({ ...opts, projectSessionEpoch: 1 });
    const patchSpeed = (session: CreatorSession, value: number) => session.dispatchEditCommand({
      operationId: `speed-${value}`, projectSessionEpoch: session.getEpoch(),
      expectedDocumentRevision: session.getDocumentRevision(), target: { kind: "param", key: "topSpeed" },
      patch: { topSpeed: value }, source: "slider", coalesceKey: "speed-slider",
    });
    expect((await patchSpeed(prev, 44)).result.status).toBe("accepted");
    await writeFile(path.join(dir, "src/config.json"), JSON.stringify(prev.getConfigDraft()));
    const committedSource = await computeTrackedSourceDigest(dir);
    await prev.rebaseAfterPromotion(committedSource, prev.getDocumentRevision());
    prev.close();
    const previousSession = await CreatorSession.open({ ...opts, projectSessionEpoch: 2 });
    const edit = await patchSpeed(previousSession, 48);
    expect(edit.result.status).toBe("accepted");
    expect(edit.snapshot.undoCount).toBe(2);

    const handoff = await runPostCommitDraftHandoff({
      ...opts, committedRevision: 3, newBaseRev: committedSource, commandKind: "edit", previousSession,
      allocateNextEpoch: () => 3, isStillActive: () => true,
      openNextSession: (epoch, startFromCommittedSource) =>
        CreatorSession.open({ ...opts, projectSessionEpoch: epoch, startFromCommittedSource }),
    });
    expect(handoff.handoff).toMatchObject({ status: "replayed", replayedStepCount: 1 });
    const reopened = await CreatorSession.open({ ...opts, projectSessionEpoch: 4 });
    expect(reopened.getSnapshot()).toMatchObject({ undoCount: 1, documentView: { values: { topSpeed: 48 } } });
    expect((await reopened.undo()).snapshot.documentView.values.topSpeed).toBe(44);
  });

  it("keeps a large conflict archive recoverable while replaying an independent parameter", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "src"));
    const keys = [...Array.from({ length: 70 }, (_, i) => `removed-${i}`), "keep"];
    const config = {
      schemaVersion: 1,
      specs: keys.map((key) => ({ key, label: key, type: "boolean", defaultValue: false, category: "feel" })),
      values: Object.fromEntries(keys.map((key) => [key, false])),
    };
    const configPath = path.join(dir, "src", "config.json");
    await writeFile(configPath, JSON.stringify(config));
    const opts = { workspaceDir: dir, projectId: "many-conflicts", projectSessionId: "sess", engineId: "three-3d" };
    const previousSession = await CreatorSession.open({ ...opts, projectSessionEpoch: 1 });
    for (let offset = 0; offset < keys.length; offset += 32) {
      const edit = await previousSession.dispatchEditCommand({
        operationId: `edit-${offset}`, projectSessionEpoch: 1,
        expectedDocumentRevision: previousSession.getDocumentRevision(), target: { kind: "param" },
        patch: Object.fromEntries(keys.slice(offset, offset + 32).map((key) => [key, true])), source: "chat",
      });
      expect(edit.result.status).toBe("accepted");
    }
    await writeFile(configPath, JSON.stringify({ ...config, specs: config.specs.slice(-1), values: { keep: false } }));

    const handoff = await runPostCommitDraftHandoff({
      ...opts, committedRevision: 2, commandKind: "edit", previousSession,
      allocateNextEpoch: () => 2, isStillActive: () => true,
      openNextSession: (epoch, startFromCommittedSource) =>
        CreatorSession.open({ ...opts, projectSessionEpoch: epoch, startFromCommittedSource }),
    });
    expect(handoff.handoff).toMatchObject({ status: "archived_conflict", conflictCount: 70, replayedParamKeys: ["keep"] });
    expect(handoff.handoff?.conflicts).toHaveLength(64);
    expect(handoff.nextSession?.getSnapshot()).toMatchObject({ undoCount: 1, documentView: { values: { keep: true } } });
    const archived = JSON.parse(await readFile(path.join(previousSession.getSessionDir(), handoff.handoff!.archivedJournalFile!), "utf8"));
    expect(Object.keys(archived.documentView.values)).toHaveLength(71);
  });

  it("edge case: late callback during close aborts cleanly and closes late-opened session", async () => {
    const dir = await makeTempDir("pm-handoff-late-close-");
    await materializePhase1FixtureWorkspace("coastal-kart-3d", dir);
    const prev = await CreatorSession.open({
      workspaceDir: dir,
      projectId: "late-close",
      projectSessionEpoch: 1,
      engineId: "three-3d",
    });

    let active = true;
    const lateOpenedRef: { session: CreatorSession | null } = { session: null };
    const result = await runPostCommitDraftHandoff({
      workspaceDir: dir,
      projectId: "late-close",
      projectSessionId: "sess-1",
      engineId: "three-3d",
      committedRevision: 2,
      commandKind: "edit",
      previousSession: prev,
      allocateNextEpoch: () => 2,
      openNextSession: async (epoch) => {
        const opened = await CreatorSession.open({
          workspaceDir: dir,
          projectId: "late-close",
          projectSessionId: "sess-1",
          projectSessionEpoch: epoch,
          engineId: "three-3d",
        });
        lateOpenedRef.session = opened;
        // Project closes right while openNextSession is resolving!
        active = false;
        return opened;
      },
      isStillActive: () => active,
    });

    expect(result.abortedByClose).toBe(true);
    expect(result.nextSession).toBeNull();
    expect(result.degradedSnapshot).toBeNull();
    expect(lateOpenedRef.session?.isClosed()).toBe(true);
  });

  it("edge case: fast edit right before commit settles cleanly before handoff and post-handoff edits reject with SESSION_CLOSED", async () => {
    const dir = await makeTempDir("pm-handoff-fast-edit-");
    await materializePhase1FixtureWorkspace("coastal-kart-3d", dir);
    const prev = await CreatorSession.open({
      workspaceDir: dir,
      projectId: "fast-edit",
      projectSessionEpoch: 1,
      engineId: "three-3d",
    });

    // Dispatch a fast edit WITHOUT awaiting it before kicking off handoff
    const fastEditPromise = prev.dispatchEditCommand({
      operationId: "fast-before-commit",
      projectSessionEpoch: 1,
      expectedDocumentRevision: 0,
      target: { kind: "param", key: "topSpeed" },
      patch: { topSpeed: 46 },
      source: "slider",
    });

    // Simulate unrelated file edit on disk (changes tracked source digest)
    await writeFile(path.join(dir, "src", "unrelated.ts"), "export const FAST = 1;\n", "utf8");

    const handoffPromise = runPostCommitDraftHandoff({
      workspaceDir: dir,
      projectId: "fast-edit",
      projectSessionId: "sess-fast",
      engineId: "three-3d",
      committedRevision: 2,
      commandKind: "edit",
      previousSession: prev,
      allocateNextEpoch: () => 2,
      openNextSession: (epoch) =>
        CreatorSession.open({
          workspaceDir: dir,
          projectId: "fast-edit",
          projectSessionId: "sess-fast",
          projectSessionEpoch: epoch,
          engineId: "three-3d",
        }),
      isStillActive: () => true,
    });

    // A late edit arriving AFTER handoff queued capturePendingDraftAndClose must be cleanly rejected.
    const lateEditPromise = prev.dispatchEditCommand({
      operationId: "too-late-after-handoff",
      projectSessionEpoch: 1,
      expectedDocumentRevision: 1,
      target: { kind: "param", key: "topSpeed" },
      patch: { topSpeed: 50 },
      source: "slider",
    });

    const [fastRes, lateRes, handoffRes] = await Promise.all([
      fastEditPromise,
      lateEditPromise,
      handoffPromise,
    ]);

    expect(fastRes.result.status).toBe("accepted");
    expect(lateRes.result.status).toBe("rejected");
    expect(lateRes.result.rejectionCode).toBe("SESSION_CLOSED");
    expect(handoffRes.nextSession).not.toBeNull();
    expect(handoffRes.handoff?.status).toBe("replayed");
    expect(handoffRes.nextSession!.getSnapshot().documentView.values.topSpeed).toBe(46);
    expect(handoffRes.nextSession!.getSnapshot().undoCount).toBe(1);
  });

  it("edge case: journal write / reopen failure after commit emits structured warning, keeps committed revision playable, and projects reopen_failed", async () => {
    const dir = await makeTempDir("pm-handoff-journal-fail-");
    await materializePhase1FixtureWorkspace("coastal-kart-3d", dir);
    const prev = await CreatorSession.open({
      workspaceDir: dir,
      projectId: "journal-fail",
      projectSessionEpoch: 1,
      engineId: "three-3d",
    });
    await prev.dispatchEditCommand({
      operationId: "op-before-disk-err",
      projectSessionEpoch: 1,
      expectedDocumentRevision: 0,
      target: { kind: "param", key: "topSpeed" },
      patch: { topSpeed: 44 },
      source: "slider",
    });

    // Simulate unrelated file edit AND block `.pressmake/creator-session` right after openNextSession
    await writeFile(path.join(dir, "src", "unrelated.ts"), "export const X = 1;\n", "utf8");
    const warnings: Array<{ message: string; details: Record<string, unknown> }> = [];

    // Case A: replay journal write fails after openNextSession succeeds
    const resA = await runPostCommitDraftHandoff({
      workspaceDir: dir,
      projectId: "journal-fail",
      projectSessionId: "sess-jf",
      engineId: "three-3d",
      committedRevision: 2,
      commandKind: "edit",
      previousSession: prev,
      allocateNextEpoch: () => 2,
      openNextSession: async (epoch) => {
        const opened = await CreatorSession.open({
          workspaceDir: dir,
          projectId: "journal-fail",
          projectSessionId: "sess-jf",
          projectSessionEpoch: epoch,
          engineId: "three-3d",
        });
        // Corrupt session directory into a regular file so replay atomicWriteJson fails!
        const sessionDir = path.join(dir, ".pressmake", "creator-session");
        await rm(sessionDir, { recursive: true, force: true });
        await writeFile(sessionDir, "blocks journal writes", "utf8");
        return opened;
      },
      isStillActive: () => true,
      onWarning: (message, details) => warnings.push({ message, details }),
    });

    expect(warnings.length).toBeGreaterThan(0);
    expect(resA.nextSession).not.toBeNull();
    expect(resA.handoff?.status).toBe("reopen_failed");
    expect(resA.nextSession!.getSnapshot().postCommitHandoff).toMatchObject({
      status: "reopen_failed",
      committedRevision: 2,
      conflicts: [expect.objectContaining({ kind: "replay_rejected", key: "topSpeed", previousValue: 44 })],
    });
    // Rolled back cleanly to committed base value (never partial in-memory drift)
    expect(resA.nextSession!.getSnapshot().dirty).toBe(false);

    // Case B: rebaseAfterPromotion fails AND openNextSession fails -> degraded read-only reopen_failed snapshot!
    const warningsB: Array<{ message: string; details: Record<string, unknown> }> = [];
    const resB = await runPostCommitDraftHandoff({
      workspaceDir: dir,
      projectId: "journal-fail",
      projectSessionId: "sess-jf",
      engineId: "three-3d",
      committedRevision: 3,
      newBaseRev: "c".repeat(64),
      commandKind: "tune_apply",
      previousSession: resA.nextSession,
      creatorPromotion: { session: resA.nextSession!, documentRevision: 0 },
      allocateNextEpoch: () => 3,
      openNextSession: async () => {
        throw new Error("EACCES: cannot open creator-session journal");
      },
      isStillActive: () => true,
      onWarning: (message, details) => warningsB.push({ message, details }),
    });

    expect(warningsB.length).toBeGreaterThanOrEqual(2); // Both rebaseAfterPromotion failure AND reopen failure logged!
    expect(resB.nextSession).toBeNull();
    expect(resB.degradedSnapshot).not.toBeNull();
    expect(resB.degradedSnapshot!.projectSessionEpoch).toBe(3);
    expect(resB.degradedSnapshot!.postCommitHandoff).toMatchObject({
      status: "reopen_failed",
      committedRevision: 3,
      reason: expect.stringContaining("EACCES"),
    });
  });

  it("keeps the old journal recoverable when a derived draft file blocks replay persistence", async () => {
    const dir = await makeTempDir();
    await materializePhase1FixtureWorkspace("coastal-kart-3d", dir);
    const opts = { workspaceDir: dir, projectId: "recoverable-write-failure", projectSessionId: "sess", engineId: "three-3d" };
    const previousSession = await CreatorSession.open({ ...opts, projectSessionEpoch: 1 });
    expect((await previousSession.dispatchEditCommand({
      operationId: "speed", projectSessionEpoch: 1, expectedDocumentRevision: 0,
      target: { kind: "param", key: "topSpeed" }, patch: { topSpeed: 46 }, source: "slider",
    })).result.status).toBe("accepted");
    const sessionDir = previousSession.getSessionDir();
    const derivedFile = path.join(sessionDir, "config.draft.json");
    await writeFile(path.join(dir, "src", "change.ts"), "export const change = true;\n");
    const warning = vi.fn();
    const result = await runPostCommitDraftHandoff({
      ...opts, committedRevision: 2, commandKind: "edit", previousSession,
      allocateNextEpoch: () => 2, isStillActive: () => true, onWarning: warning,
      openNextSession: async (epoch, startFromCommittedSource) => {
        const next = await CreatorSession.open({ ...opts, projectSessionEpoch: epoch, startFromCommittedSource });
        await rm(derivedFile);
        await mkdir(derivedFile);
        return next;
      },
    });

    expect(result.handoff).toMatchObject({ status: "reopen_failed", replayedParamKeys: [], archivedJournalFile: expect.any(String) });
    expect(result.nextSession?.getSnapshot()).toMatchObject({ dirty: false, undoCount: 0, documentView: { values: { topSpeed: 38 } } });
    const originalJournal = await readFile(path.join(sessionDir, "journal.json"), "utf8");
    const archive = await readFile(path.join(sessionDir, result.handoff!.archivedJournalFile!), "utf8");
    expect(JSON.parse(archive)).toEqual(JSON.parse(originalJournal));
    expect(JSON.parse(archive).documentView.values.topSpeed).toBe(46);
    expect(warning).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ phase: "draft journal persistence" }));
    await rm(derivedFile, { recursive: true });
    const restarted = await CreatorSession.open({ ...opts, projectSessionEpoch: 3 });
    expect(restarted.getSnapshot()).toMatchObject({
      documentView: { values: { topSpeed: 38 } },
      postCommitHandoff: { status: "archived_conflict", archivedJournalFile: expect.any(String) },
    });
  });

  it("rechecks the project write guard after a queued stage projection reaches the session queue", async () => {
    const dir = await makeTempDir();
    await materializePhase1FixtureWorkspace("coastal-kart-3d", dir);
    const opts = { workspaceDir: dir, projectId: "queued-sync", projectSessionId: crypto.randomUUID(), engineId: "three-3d" };
    const session = await CreatorSession.open({ ...opts, projectSessionEpoch: 1 });
    let busy = false;
    const leaseWrite = vi.fn((_context, task: () => Promise<unknown>) => task());
    const bridge = {
      requireProject: () => ({}),
      assertNotClosing: vi.fn(),
      assertMatchingProjectId: vi.fn(),
      assertWritable: () => { if (busy) throw new Error("read-only"); },
      requireCreatorSession: () => session,
      runCheckpoint: leaseWrite,
    } as unknown as HostCreatorSessionBridge;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const earlier = session.captureForPromotion(() => barrier);
    const req = {
      projectId: opts.projectId, projectSessionId: opts.projectSessionId, projectSessionEpoch: 1,
      syncEntities: [{ objectId: "stage-entity", label: "Stage entity", kind: "prop" }],
    };
    const pending = getCreatorSessionStateOp(bridge, req);
    busy = true;
    release();
    await Promise.all([earlier, expect(pending).rejects.toThrow("read-only")]);
    expect(leaseWrite).not.toHaveBeenCalled();

    busy = false;
    const synced = await getCreatorSessionStateOp(bridge, req);
    expect(synced.documentView.entities.some((entity) => entity.entityId === "stage-entity")).toBe(true);
    expect(leaseWrite).toHaveBeenCalledTimes(1);
  });

  it("enforces writable guard on getCreatorSessionState(syncEntities) while allowing pure reads", async () => {
    const root = await makeTempDir("pm-handoff-sync-guard-");
    const projectDir = path.join(root, "sync-guard");
    let releaseTurn!: () => void;
    let enteredTurn!: () => void;
    const turnGate = new Promise<void>((r) => { releaseTurn = r; });
    const turnStarted = new Promise<void>((r) => { enteredTurn = r; });

    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      codingSessionFactory: ({ initialSnapshot }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          async run(req) {
            enteredTurn();
            await turnGate;
            await writeFile(path.join(req.workspaceDir, "src", "guard-note.ts"), "export const G = 1;\n", "utf8");
            return base.run(req);
          },
        };
      },
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Sync Entities Guard",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const projectId = created.project.projectId;
      await host.ensureV1Bootstrapped({ projectId, projectSessionId: created.projectSessionId });
      const snap = await host.getProjectState();
      const s0 = await host.getCreatorSessionState({ projectId, projectSessionId: created.projectSessionId });

      const activeTurn = host.submitAgentTurn({
        projectId,
        projectSessionId: created.projectSessionId,
        prompt: "Add guard note",
        expectedRevision: snap.pointers.previewRev ?? 1,
        expectedCasVersion: snap.pointers.casVersion,
      });
      await turnStarted;

      // Pure read remains allowed during active turn
      const readDuringTurn = await host.getCreatorSessionState({
        projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(readDuringTurn.projectId).toBe(projectId);

      // Journal-writing syncEntities RPC MUST be rejected by writable guard while turn is active!
      await expect(
        host.getCreatorSessionState({
          projectId,
          projectSessionId: created.projectSessionId,
          projectSessionEpoch: s0.projectSessionEpoch,
          syncEntities: [
            {
              objectId: "racing-entity",
              label: "Racing Entity",
              kind: "prop",
              props: { x: 10 },
            },
          ],
        }),
      ).rejects.toThrow(/read-only/i);

      releaseTurn();
      const committed = await activeTurn;
      expect(committed.committed).toBe(true);
    } finally {
      releaseTurn?.();
      await host.closeProject();
    }
  }, 60_000);

  it("StudioHost keeps committed revision playable and surfaces degraded reopen_failed snapshot if session reopen fails after commit", async () => {
    const root = await makeTempDir("pm-handoff-host-reopen-fail-");
    const projectDir = path.join(root, "host-reopen-fail");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      codingSessionFactory: ({ initialSnapshot }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        return {
          ...base,
          async run(req) {
            await writeFile(path.join(req.workspaceDir, "src", "after-fail-note.ts"), "export const OK = true;\n", "utf8");
            // Corrupt live project's .pressmake/creator-session right before commit finishes so reopen throws!
            const liveSessionDir = path.join(projectDir, ".pressmake", "creator-session");
            await rm(liveSessionDir, { recursive: true, force: true });
            await writeFile(liveSessionDir, "corrupt-session-dir-blocker", "utf8");
            return base.run(req);
          },
        };
      },
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Host Reopen Fail",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const projectId = created.project.projectId;
      await host.ensureV1Bootstrapped({ projectId, projectSessionId: created.projectSessionId });

      const s1 = await host.getCreatorSessionState({ projectId, projectSessionId: created.projectSessionId });
      await host.dispatchEditCommand({
        projectId,
        projectSessionId: created.projectSessionId,
        command: {
          operationId: "draft-before-reopen-fail",
          projectSessionEpoch: s1.projectSessionEpoch,
          expectedDocumentRevision: s1.documentRevision,
          target: { kind: "param", key: "cruiseSpeed" },
          patch: { cruiseSpeed: (s1.documentView.values.cruiseSpeed as number) + 20 },
          source: "slider",
        },
      });

      const beforeTurn = await host.getProjectState();
      const turn = await host.submitAgentTurn({
        projectId,
        projectSessionId: created.projectSessionId,
        prompt: "Add feature while creator-session storage breaks",
        expectedRevision: beforeTurn.pointers.previewRev ?? 1,
        expectedCasVersion: beforeTurn.pointers.casVersion,
      });

      // Committed SQLite/CAS revision MUST still succeed and remain playable!
      expect(turn.committed).toBe(true);
      expect(turn.revision?.revision).toBe(2);
      const preview = await host.startPreview({
        projectId,
        projectSessionId: created.projectSessionId,
        revision: 2,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      expect(preview.revision).toBe(2);
      expect((await fetch(preview.baseUrl)).status).toBe(200);
      await host.stopPreview();

      // Session projection MUST expose honest reopen_failed status & incremented epoch (never silent null!)
      const degraded = await host.getCreatorSessionState({
        projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(degraded.projectSessionEpoch).toBeGreaterThan(s1.projectSessionEpoch);
      expect(degraded.postCommitHandoff).toMatchObject({
        status: "reopen_failed",
        committedRevision: 2,
      });
      expect(degraded.postCommitHandoff?.reason).toMatch(/recovery failed/i);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("post-commit CreatorSession reopen failed"),
        expect.objectContaining({ projectId, committedRevision: 2 }),
      );

      // Write commands remain safely rejected with actionable failure reason
      await expect(
        host.dispatchEditCommand({
          projectId,
          projectSessionId: created.projectSessionId,
          command: {
            operationId: "edit-while-degraded",
            projectSessionEpoch: degraded.projectSessionEpoch,
            expectedDocumentRevision: degraded.documentRevision,
            target: { kind: "param", key: "cruiseSpeed" },
            patch: { cruiseSpeed: 260 },
            source: "slider",
          },
        }),
      ).rejects.toThrow(/unavailable after commit/i);
      await host.closeProject();
      const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
      expect(reopened.pointers.previewRev).toBe(2);
      const reopenedDegraded = await host.getCreatorSessionState({ projectId, projectSessionId: reopened.projectSessionId });
      expect(reopenedDegraded).toMatchObject({
        postCommitHandoff: { status: "reopen_failed", committedRevision: 2 },
      });
      await expect(
        host.dispatchEditCommand({
          projectId,
          projectSessionId: reopened.projectSessionId,
          command: {
            operationId: "edit-after-reopen-degraded",
            projectSessionEpoch: reopenedDegraded.projectSessionEpoch,
            expectedDocumentRevision: reopenedDegraded.documentRevision,
            target: { kind: "param", key: "cruiseSpeed" },
            patch: { cruiseSpeed: 260 },
            source: "slider",
          },
        }),
      ).rejects.toThrow(/unavailable after commit/i);
      const reopenedPreview = await host.startPreview({
        projectId, projectSessionId: reopened.projectSessionId, revision: 2,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      expect((await fetch(reopenedPreview.baseUrl)).status).toBe(200);
    } finally {
      warnSpy.mockRestore();
      await host.closeProject();
    }
  }, 60_000);

  it("fails CreatorSession.open with ENOTDIR when session storage is a file and blocks writes on reopen_failed sessions", async () => {
    const dir = await makeTempDir("pm-handoff-dir-guard-");
    await materializePhase1FixtureWorkspace("coastal-kart-3d", dir);
    const sessionId = crypto.randomUUID();
    const opts = { workspaceDir: dir, projectId: "dir-guard", projectSessionId: sessionId, engineId: "three-3d" };

    // 1. Corrupt `.pressmake/creator-session` into a regular file: open MUST throw ENOTDIR on both POSIX and Windows.
    await mkdir(path.join(dir, ".pressmake"), { recursive: true });
    await writeFile(path.join(dir, ".pressmake", "creator-session"), "not-a-directory", "utf8");
    await expect(
      CreatorSession.open({ ...opts, projectSessionEpoch: 1, startFromCommittedSource: true }),
    ).rejects.toMatchObject({ code: "ENOTDIR" });

    // Restore valid storage and put an open session into degraded reopen_failed state (e.g. post-open persistence failure).
    await rm(path.join(dir, ".pressmake", "creator-session"), { force: true });
    const session = await CreatorSession.open({ ...opts, projectSessionEpoch: 2 });
    await session.setPostCommitHandoff({
      status: "reopen_failed",
      committedRevision: 2,
      replayedParamKeys: [],
      replayedStepCount: 0,
      conflicts: [],
      reason: "Creator session recovery failed during draft archive. EEXIST",
      recordedAt: new Date().toISOString(),
    });

    const leaseWrite = vi.fn((_context, task: () => Promise<unknown>) => task());
    const bridge = {
      requireProject: () => ({}),
      assertNotClosing: vi.fn(),
      assertMatchingProjectId: vi.fn(),
      assertWritable: vi.fn(),
      requireCreatorSession: () => session,
      runCheckpoint: leaseWrite,
    } as unknown as HostCreatorSessionBridge;

    // Pure read & passive entity projection return the degraded snapshot without touching disk.
    expect(await getCreatorSessionStateOp(bridge, { projectId: opts.projectId, projectSessionId: sessionId })).toMatchObject({
      postCommitHandoff: { status: "reopen_failed", committedRevision: 2 },
    });
    expect(
      await getCreatorSessionStateOp(bridge, {
        projectId: opts.projectId,
        projectSessionId: sessionId,
        projectSessionEpoch: 2,
        syncEntities: [{ objectId: "blocked-entity", label: "Blocked", kind: "prop" }],
      }),
    ).toMatchObject({ postCommitHandoff: { status: "reopen_failed", committedRevision: 2 } });
    expect(leaseWrite).not.toHaveBeenCalled();

    // All explicit write ops reject cleanly with "unavailable after commit" instead of raw OS errors.
    await expect(
      dispatchEditCommandOp(bridge, {
        projectId: opts.projectId,
        projectSessionId: sessionId,
        command: {
          operationId: "write-while-reopen-failed",
          projectSessionEpoch: 2,
          expectedDocumentRevision: 0,
          target: { kind: "param", key: "topSpeed" },
          patch: { topSpeed: 44 },
          source: "slider",
        },
      }),
    ).rejects.toThrow(/unavailable after commit/i);
    await expect(undoEditCommandOp(bridge, { projectId: opts.projectId, projectSessionId: sessionId })).rejects.toThrow(
      /unavailable after commit/i,
    );
    await expect(redoEditCommandOp(bridge, { projectId: opts.projectId, projectSessionId: sessionId })).rejects.toThrow(
      /unavailable after commit/i,
    );
    await expect(
      createCreatorCheckpointOp(bridge, { projectId: opts.projectId, projectSessionId: sessionId }),
    ).rejects.toThrow(/unavailable after commit/i);
  });
});
