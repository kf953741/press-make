import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DesignConstraintsSchema,
  PlaytestEvidenceSchema,
  evaluatePromotionGate,
  hexToBase32Digest,
  type CodingSession,
  type PlaytestProfile,
  type ProjectMeta,
  type SessionSnapshot,
} from "@pressmake/protocol";
import {
  LocalCasStore,
  LocalLedger,
  PromotionGateError,
  encodePngRgba,
  type PlaytestExecutor,
} from "@pressmake/core";
import { StudioHost } from "./host.js";
import {
  duplicateStudioProject,
  initStudioProject,
  openStudioProject,
  resolveBlank3dProjectPolicyBinding,
} from "./project-lifecycle.js";

const tempDirs: string[] = [];
const hosts: StudioHost[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockSnapshot(): SessionSnapshot {
  return {
    formatVersion: 1,
    adapterKind: "mock",
    provider: "mock",
    modelId: "mock-model",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}

function makeOld6OutOf10Evidence(params: {
  artifactDigestHex: string;
  profile: PlaytestProfile;
  suiteVersion: string;
  seed: number;
  startSceneId: string;
  frameFor: (id: string) => string;
}) {
  return PlaytestEvidenceSchema.parse({
    evidenceId: `ev-old-kart-${Math.random().toString(36).slice(2)}`,
    artifactDigestHex: params.artifactDigestHex,
    testSuiteVersion: params.suiteVersion,
    seed: params.seed,
    startSceneId: params.startSceneId,
    gameplayMode: params.profile.gameplayMode ?? "generic-interactive",
    hookDetected: true,
    smokePromotionAuthorized: false,
    verificationLevel: "gameplay_verified",
    promotable: true,
    environments: params.profile.viewports.map((vp) => ({
      browserName: "chromium",
      browserVersion: "136.0.0.0",
      gpuBackend: "angle-metal",
      renderMode: "hardware",
      webgl2Available: true,
      viewportId: vp.id,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    })),
    assertions: params.profile.viewports.flatMap((vp) =>
      params.profile.mandatoryAssertions.map((id) => ({
        id,
        viewportId: vp.id,
        name: id,
        mandatory: true,
        passed: true,
        screenshotPath: params.frameFor(vp.id),
      })),
    ),
    contactSheetPaths: params.profile.viewports.map((vp) => params.frameFor(vp.id)),
    consoleErrors: [],
    waivedConsoleErrors: [],
    pageErrors: [],
    durationMs: 25,
    createdAt: new Date().toISOString(),
  });
}

function makeStubPlaytest(onRun?: (profile: PlaytestProfile) => void): PlaytestExecutor {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([30, 150, 255, 255]) });
  return {
    suiteVersion: "2.0.0",
    async run(params) {
      onRun?.(params.profile);
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
      return makeOld6OutOf10Evidence({
        artifactDigestHex: params.artifact.artifactDigestHex,
        profile: params.profile,
        suiteVersion: "2.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        frameFor,
      });
    },
  };
}

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.closeProject().catch(() => {});
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Phase 5 — P0 Blank-Project First-Turn Policy Binding & Brief Fidelity", () => {
  const KART_PROMPT =
    "我想要一个类似跑跑卡丁车一样的游戏，Q版卡通赛璐璐画风，漂移攒氮气加速，要有可爱车手和卡通赛道";

  it("pins blank kart policy and creatorRequest to the original brief when executing AI-expanded text", async () => {
    const projectDir = await makeTempDir("pm-kart-original-intent-");
    const expanded = "制作一条卡丁车计时赛道，使用卡通角色。可选后续：写实海岸公路拉力赛。";
    let receivedProject: ProjectMeta | undefined;
    let receivedPrompt: string | undefined;
    let candidateCreatorRequest: string | undefined;
    const host = new StudioHost({
      playtest: makeStubPlaytest(),
      codingSessionFactory: ({ project }) => {
        receivedProject = project;
        return {
          adapterKind: "mock",
          async run(req) {
            receivedPrompt = req.userPrompt;
            const content = await readFile(path.join(req.workspaceDir, "design-constraints.json"), "utf8");
            candidateCreatorRequest = DesignConstraintsSchema.parse(JSON.parse(content)).creatorRequest;
            throw new Error("Stop after inspecting the first-turn inputs");
          },
          async cancel() {},
          async awaitSettled() {},
          async exportSnapshot() { return makeMockSnapshot(); },
          async restore() {},
        };
      },
    });
    hosts.push(host);
    const created = await host.createProject({
      targetDir: projectDir, name: "Original Kart", engineId: "three-3d",
      skeletonId: "blank", autoBootstrapV1: false,
    });
    await expect(host.submitAgentTurn({
      projectId: created.project.projectId, projectSessionId: created.projectSessionId,
      expectedRevision: 0, expectedCasVersion: created.pointers.casVersion,
      originalPrompt: KART_PROMPT, prompt: expanded, maxAiRepairRounds: 0,
    })).resolves.toMatchObject({ committed: false, errorMessage: "Stop after inspecting the first-turn inputs" });
    expect(candidateCreatorRequest).toBe(KART_PROMPT);
    expect(receivedProject).toMatchObject({ lookPreset: "stylized-cel", worldTheme: "cartoon-circuit" });
    expect(receivedPrompt).toContain(expanded);
  });

  it("binds KartRider lookPreset, worldTheme, and briefFidelity on blank three-3d first turn and rejects legacy 6/10 evidence", async () => {
    const root = await makeTempDir("pm-phase5-kart-");
    const projectDir = path.join(root, "kart-blank");
    const observedPlaytestProfiles: PlaytestProfile[] = [];
    let sessionReceivedProject: ProjectMeta | undefined;
    let capturedSystemPrompt = "";
    let candidateReviewContext: Awaited<ReturnType<StudioHost["playtestCandidateWorkspace"]>>["reviewContext"];

    const host = new StudioHost({
      playtest: makeStubPlaytest((p) => observedPlaytestProfiles.push(p)),
      codingSessionFactory: ({ project, playtestCandidate }) => {
        sessionReceivedProject = project;
        const session: CodingSession = {
          adapterKind: "mock",
          async run(req) {
            const result = {
              attemptId: req.attemptId,
              disposition: "settled" as const,
              settled: true,
              cancelled: false,
              finalText: "Attempted KartRider build",
              inputTokens: 10,
              outputTokens: 10,
              costUsd: 0,
              provider: "mock",
              modelId: "mock-model",
              snapshot: makeMockSnapshot(),
            };
            if (req.mode === "plan") {
              return {
                ...result,
                plan: {
                  planId: "kart-plan", title: "Cartoon circuit", summary: "Build a playable kart loop",
                  steps: [{ id: "course", title: "Build a course", detail: "Add a drift turn" }],
                  baseRevision: req.baseRevision!, baseSourceRev: req.baseSourceRev!,
                  prompt: req.userPrompt, createdAt: new Date().toISOString(),
                },
              };
            }
            capturedSystemPrompt = req.systemPrompt;
            expect(JSON.parse(await readFile(path.join(req.workspaceDir, "src/look-spec.json"), "utf8")))
              .toMatchObject({ presetId: "stylized-cel", iblPreset: "alpine-day", worldTheme: "cartoon-circuit" });
            // Stamp creatorRequest + KartRider chord/multiTap experienceProbe into design-constraints.json like an agent turn.
            const designPath = path.join(req.workspaceDir, "design-constraints.json");
            const design = DesignConstraintsSchema.parse(JSON.parse(await readFile(designPath, "utf8")));
            design.creatorRequest = KART_PROMPT;
            design.experienceProbe = {
              action: "Execute ShiftLeft drift chord on desktop and steer+drift multiTap on mobile",
              expected: "Kart drifts and builds mini-turbo boost",
              desktop: [{ type: "chord", codes: ["ArrowUp", "ArrowRight", "ShiftLeft"], holdMs: 180 }],
              mobile: [{ type: "multiTap", points: [{ target: "steer-right" }, { target: "drift" }], holdMs: 180 }],
            };
            await writeFile(designPath, JSON.stringify(design, null, 2) + "\n", "utf8");
            if (playtestCandidate) {
              const candidateRes = await playtestCandidate({ candidateWorkspaceDir: req.workspaceDir });
              candidateReviewContext = candidateRes.reviewContext;
              // Old 6/10 evidence without visualAssessment / V2 sceneAudit MUST be rejected in candidate playtest too!
              expect(candidateRes.promotable).toBe(false);
            }
            return result;
          },
          async cancel() {},
          async awaitSettled() {},
          async exportSnapshot() {
            return makeMockSnapshot();
          },
          async restore() {},
        };
        return session;
      },
    });
    hosts.push(host);

    // 1. Create a blank three-3d project with NO initialPrompt (identical to clicking "New 3D Game" in Press Make.app).
    const created = await host.createProject({
      targetDir: projectDir,
      name: "Blank 3D Kart",
      engineId: "three-3d",
      skeletonId: "blank",
      autoBootstrapV1: false,
    });
    expect(created.project.skeletonId).toBe("blank");
    expect(created.project.lookPreset).toBeUndefined();
    expect(created.project.worldTheme).toBeUndefined();
    expect(created.project.sceneAuditPolicy).toBeUndefined();

    const baseline = {
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: 0,
      expectedCasVersion: created.pointers.casVersion,
      prompt: KART_PROMPT,
    };
    const lookPath = path.join(projectDir, "src/look-spec.json");
    const scaffoldLook = await readFile(lookPath, "utf8");
    const proposal = await host.submitPlanTurn(baseline);
    expect(proposal.plan).toBeDefined();
    const approval = {
      ...baseline,
      approvedPlanId: proposal.plan!.planId,
      expectedBaseSourceRev: proposal.baseSourceRev,
      maxAiRepairRounds: 0,
    };
    const turn = await host.submitAgentTurn(approval);
    // The stub playtest returned old 6/10 evidence without visualAssessment / V2 sceneAudit, so commit MUST be rejected!
    expect(turn.committed).toBe(false);
    expect(turn.errorMessage ?? "").toMatch(/visual-craft-v2|Missing host visual assessment/i);
    expect(await readFile(lookPath, "utf8")).toBe(scaffoldLook);
    expect((await host.getProjectState()).pointers.casVersion).toBe(baseline.expectedCasVersion);
    await expect(host.submitAgentTurn(approval)).resolves.toMatchObject({ committed: false });

    // 3. Verify host bound the exact lookPreset, worldTheme, and briefFidelity policy BEFORE session & playtest.
    expect(sessionReceivedProject).toBeDefined();
    expect(sessionReceivedProject!.lookPreset).toBe("stylized-cel");
    expect(sessionReceivedProject!.worldTheme).toBe("cartoon-circuit");
    expect(sessionReceivedProject!.sceneAuditPolicy?.worldTheme).toBe("cartoon-circuit");
    expect(sessionReceivedProject!.sceneAuditPolicy?.briefFidelity).toEqual({
      worldTheme: "cartoon-circuit",
      excludeCoastalKit: true,
      requiresVisibleDriver: true,
      requiresCohesiveFleet: true,
    });

    // 4. Verify <pressmake-look-spec> injected into system prompt reflects cartoon-circuit and NEVER forces coastal_kit.
    const lookSpecMatch = /<pressmake-look-spec[\s\S]*?<\/pressmake-look-spec>/.exec(capturedSystemPrompt);
    expect(lookSpecMatch).not.toBeNull();
    expect(lookSpecMatch![0]).toContain('<pressmake-look-spec preset="stylized-cel" ibl="alpine-day" theme="cartoon-circuit"');
    expect(lookSpecMatch![0]).toContain('["hdri/alpine-day"]');
    expect(lookSpecMatch![0]).not.toContain('"models/coastal_kit"');

    // 5. Verify reviewContext carries structured brief-fidelity checklist + theme + policy.
    expect(candidateReviewContext?.worldTheme).toBe("cartoon-circuit");
    expect(candidateReviewContext?.briefFidelityPolicy?.excludeCoastalKit).toBe(true);
    expect(candidateReviewContext?.briefFidelityChecklist).toHaveLength(4);
    expect(candidateReviewContext?.briefFidelityChecklist?.[0]).toContain("跑跑卡丁车");

    // 6. Verify BOTH candidate playtest AND TurnOrchestrator playtest ran with the exact same bound profile.
    expect(observedPlaytestProfiles.length).toBeGreaterThanOrEqual(2);
    for (const p of observedPlaytestProfiles) {
      expect(p.lookPreset).toBe("stylized-cel");
      expect(p.sceneAuditPolicy?.briefFidelity?.excludeCoastalKit).toBe(true);
      expect(p.sceneAuditPolicy?.briefFidelity?.requiresVisibleDriver).toBe(true);
    }

    // 7. Verify evaluatePromotionGate against the ledger's trusted policy rejects old 6/10 KartRider evidence.
    await host.closeProject();
    const reopened = await openStudioProject({ projectDir, playtest: makeStubPlaytest() });
    try {
      expect(reopened.project.lookPreset).toBe("stylized-cel");
      expect(reopened.project.worldTheme).toBe("cartoon-circuit");
      expect(reopened.project.sceneAuditPolicy?.briefFidelity?.excludeCoastalKit).toBe(true);
      expect(reopened.project.sceneAuditPolicy?.briefFidelity?.requiresVisibleDriver).toBe(true);

      const ledgerPolicy = reopened.ledger.getProjectPolicy(reopened.project.projectId);
      expect(ledgerPolicy?.profile.lookPreset).toBe("stylized-cel");
      expect(ledgerPolicy?.profile.sceneAuditPolicy?.briefFidelity?.excludeCoastalKit).toBe(true);

      const oldEvidence = makeOld6OutOf10Evidence({
        artifactDigestHex: "a".repeat(64),
        profile: ledgerPolicy!.profile,
        suiteVersion: ledgerPolicy!.expectedSuiteVersion,
        seed: 42,
        startSceneId: ledgerPolicy!.profile.defaultSceneId,
        frameFor: (id) => `frames/${id}.png`,
      });
      const gate = evaluatePromotionGate(oldEvidence, ledgerPolicy!.profile, {
        artifactDigestHex: "a".repeat(64),
        testSuiteVersion: ledgerPolicy!.expectedSuiteVersion,
        seed: 42,
        startSceneId: ledgerPolicy!.profile.defaultSceneId,
      });
      expect(gate.promotable).toBe(false);
      expect(gate.reasons).toContain("Project policy requires a visual-craft-v2 scene audit");
      expect(gate.reasons).toContain("Missing host visual assessment");

      // 8. Monotonicity: once bound, re-binding the uncommitted blank project MUST be refused!
      const lease = reopened.ledger.acquireMaintenanceLease(reopened.project.projectId);
      try {
        const { sceneAuditPolicy: _droppedPolicy, ...withoutScenePolicy } = ledgerPolicy!.profile;
        expect(() =>
          reopened.ledger.bindInitialBlankProjectPolicy({
            projectId: reopened.project.projectId,
            projectPatch: { lookPreset: "standard-pbr", worldTheme: "coastal" },
            policy: {
              profile: { ...withoutScenePolicy, lookPreset: "standard-pbr" },
              expectedSuiteVersion: ledgerPolicy!.expectedSuiteVersion,
            },
            lease,
          }),
        ).toThrow(PromotionGateError);
      } finally {
        reopened.ledger.releaseMaintenanceLease(reopened.project.projectId, lease.leaseId);
      }
    } finally {
      reopened.ledger.close();
    }

    // 9. Rename preserves bound lookPreset, worldTheme, and sceneAuditPolicy on disk and in SQLite.
    const host2 = new StudioHost({ playtest: makeStubPlaytest() });
    hosts.push(host2);
    const openedSnap = await host2.openProject({ projectDir, autoBootstrapV1: false });
    const renamed = await host2.renameProject({
      projectId: openedSnap.project.projectId,
      projectSessionId: openedSnap.projectSessionId,
      name: "Renamed Kart Circuit",
    });
    expect(renamed.project.lookPreset).toBe("stylized-cel");
    expect(renamed.project.worldTheme).toBe("cartoon-circuit");
    expect(renamed.project.sceneAuditPolicy?.briefFidelity?.excludeCoastalKit).toBe(true);
    const diskMeta = JSON.parse(await readFile(path.join(projectDir, ".pressmake", "project.json"), "utf8"));
    expect(diskMeta.worldTheme).toBe("cartoon-circuit");
    expect(diskMeta.sceneAuditPolicy.briefFidelity.requiresVisibleDriver).toBe(true);
  });

  it("keeps a creator-edited LookSpec in the sealed blank baseline and first-turn candidate", async () => {
    const root = await makeTempDir("pm-phase5-creator-look-");
    const projectDir = path.join(root, "creator-look");
    const playtest = makeStubPlaytest();
    await initStudioProject({
      targetDir: projectDir, name: "Creator Look", engineId: "three-3d", skeletonId: "blank",
      playtestSuiteVersion: playtest.suiteVersion,
    });
    const { store, ledger, project } = await openStudioProject({ projectDir, playtest });
    const lookPath = path.join(projectDir, "src/look-spec.json");
    const look = JSON.parse(await readFile(lookPath, "utf8"));
    look.postProcess.bloom = false;
    const creatorLook = JSON.stringify(look, null, 2) + "\n";
    const projectId = project.projectId;
    const { leaseId, workerEpoch } = ledger.acquireMaintenanceLease(projectId);
    try {
      await writeFile(lookPath, creatorLook);
      const baseline = ledger.getProjectSyncState(projectId)!;
      const { sourceRev } = await store.snapshotSource(projectDir);
      const version = ledger.commitUpdatedBaseline({
        projectId, leaseId, workerEpoch, expectedCasVersion: baseline.casVersion,
        previousSourceRev: baseline.baselineSourceRev!, sourceRev,
      });
      ledger.completeWorkspaceSync({ projectId, attemptId: leaseId, expectedWorkerEpoch: workerEpoch, expectedCasVersion: version });
    } finally {
      ledger.releaseMaintenanceLease(projectId, leaseId);
      ledger.close();
    }

    const host = new StudioHost({
      playtest,
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(req) {
          expect(await readFile(path.join(req.workspaceDir, "src/look-spec.json"), "utf8")).toBe(creatorLook);
          return {
            attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
            finalText: "", inputTokens: 0, outputTokens: 0, costUsd: 0, provider: "mock", modelId: "mock-model",
            snapshot: makeMockSnapshot(), errorMessage: "Expected test stop",
          };
        },
        async cancel() {}, async awaitSettled() {},
        async exportSnapshot() { return makeMockSnapshot(); }, async restore() {},
      }),
    });
    hosts.push(host);
    const opened = await host.openProject({ projectDir, autoBootstrapV1: false });
    await expect(host.submitAgentTurn({
      projectId, projectSessionId: opened.projectSessionId, expectedRevision: 0,
      expectedCasVersion: opened.pointers.casVersion, prompt: KART_PROMPT, maxAiRepairRounds: 0,
    })).resolves.toMatchObject({ committed: false, errorMessage: "Expected test stop" });
    expect(await readFile(lookPath, "utf8")).toBe(creatorLook);
  });

  it("matches create-with-prompt and blank-first-turn bindings via shared resolver, including artDirectionHint", async () => {
    const root = await makeTempDir("pm-phase5-create-match-");
    const createdWithPrompt = await initStudioProject({
      targetDir: path.join(root, "created-with-prompt"),
      name: "Prompt Kart",
      engineId: "three-3d",
      initialPrompt: KART_PROMPT,
      playtestSuiteVersion: "2.0.0",
    });
    const firstTurnBinding = resolveBlank3dProjectPolicyBinding({
      project: {
        engineId: "three-3d",
        skeletonId: "blank",
        archetypeId: "custom-3d-runtime",
      },
      prompt: KART_PROMPT,
    });
    expect(createdWithPrompt.project.lookPreset).toBe(firstTurnBinding.lookPreset);
    expect(createdWithPrompt.project.worldTheme).toBe(firstTurnBinding.worldTheme);
    expect(createdWithPrompt.project.sceneAuditPolicy).toEqual(firstTurnBinding.sceneAuditPolicy);

    // Explicit coastal artDirectionHint overrides default non-coastal kart theme.
    const coastalHintBinding = resolveBlank3dProjectPolicyBinding({
      project: { engineId: "three-3d", skeletonId: "blank", archetypeId: "custom-3d-runtime" },
      prompt: "做一个卡通卡丁车漂移赛",
      artDirectionHint: "Mediterranean coastal sunset cliffside bay",
    });
    expect(coastalHintBinding.worldTheme).toBe("coastal");
    expect(coastalHintBinding.sceneAuditPolicy?.briefFidelity?.excludeCoastalKit).toBe(false);
  });

  it("binds a named medium on the same strict visual evidence path as other original Three.js games", async () => {
    const root = await makeTempDir("pm-pbr-create-match-");
    const prompt = "3D 月光下的纸雕解谜，3A 画面";
    const created = await initStudioProject({
      targetDir: path.join(root, "paper-night"),
      name: "Paper Night",
      engineId: "three-3d",
      initialPrompt: prompt,
      playtestSuiteVersion: "2.0.0",
    });
    const firstTurn = resolveBlank3dProjectPolicyBinding({
      project: { engineId: "three-3d", skeletonId: "blank", archetypeId: "custom-3d-runtime" },
      prompt,
    });
    expect(created.project.lookPreset).toBe("standard-pbr");
    expect(created.project.sceneAuditPolicy).toMatchObject({ artMedium: "paper", lighting: "nocturnal" });
    expect(created.project.sceneAuditPolicy).toEqual(firstTurn.sceneAuditPolicy);
  });

  it("preserves legacy pre-existing V1 projects (previewRev >= 1): opens, promotes legacy evidence, and refuses policy overwrite", async () => {
    const root = await makeTempDir("pm-phase5-legacy-v1-");
    const projectDir = path.join(root, "legacy-v1");
    const { project, canonicalWorkspaceDir } = await initStudioProject({
      targetDir: projectDir,
      name: "Legacy Blank 3D",
      engineId: "three-3d",
      skeletonId: "blank",
      playtestSuiteVersion: "2.0.0",
    });
    expect(project.lookPreset).toBeUndefined();
    expect(project.sceneAuditPolicy).toBeUndefined();

    // Commit a real V1 revision directly via ledger using legacy V1 evidence (no visualAssessment / no sceneAudit).
    const metaDir = path.join(canonicalWorkspaceDir, ".pressmake");
    const ledger = new LocalLedger(path.join(metaDir, "ledger.sqlite"));
    const store = new LocalCasStore(path.join(metaDir, "cas"));
    try {
      await store.init();
      const sync = ledger.getProjectSyncState(project.projectId)!;
      const policy = ledger.getProjectPolicy(project.projectId)!;
      const digest = "b".repeat(64);
      const legacyEv = makeOld6OutOf10Evidence({
        artifactDigestHex: digest,
        profile: policy.profile,
        suiteVersion: policy.expectedSuiteVersion,
        seed: 42,
        startSceneId: policy.profile.defaultSceneId,
        frameFor: (id) => `frames/${id}.png`,
      });
      // Legacy V1 evidence passes promotion gate against legacy policy.
      expect(
        evaluatePromotionGate(legacyEv, policy.profile, {
          artifactDigestHex: digest,
          testSuiteVersion: policy.expectedSuiteVersion,
          seed: 42,
          startSceneId: policy.profile.defaultSceneId,
        }).promotable,
      ).toBe(true);

      const begin = ledger.beginOrReplayAttempt(
        {
          commandId: "legacy-v1-cmd",
          projectId: project.projectId,
          expectedRevision: 0,
          expectedCasVersion: sync.casVersion,
          workerEpoch: sync.workerEpoch,
          kind: "create",
          prompt: "legacy v1 build",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        "att-legacy-v1",
      );
      expect(begin.replayed).toBe(false);
      const sourceRev = sync.baselineSourceRev!;
      ledger.recordAttemptBuildCandidate({
        projectId: project.projectId,
        attemptId: begin.attempt.attemptId,
        expectedWorkerEpoch: sync.workerEpoch,
        sourceRev,
        artifactDigestHex: digest,
        seed: 42,
        startSceneId: policy.profile.defaultSceneId,
      });
      const committed = ledger.commitVerifiedRevision({
        projectId: project.projectId,
        attemptId: begin.attempt.attemptId,
        commandId: "legacy-v1-cmd",
        expectedRevision: 0,
        expectedCasVersion: sync.casVersion,
        expectedWorkerEpoch: sync.workerEpoch,
        sourceRev,
        artifactDigestHex: digest,
        artifactDigestLabel: hexToBase32Digest(digest),
        evidence: legacyEv,
        sessionSnapshot: makeMockSnapshot(),
        summary: "Legacy V1 committed revision",
      });
      expect(committed.revision.revision).toBe(1);
      ledger.completeWorkspaceSync({
        projectId: project.projectId,
        attemptId: begin.attempt.attemptId,
        expectedWorkerEpoch: sync.workerEpoch,
        expectedCasVersion: committed.nextCasVersion,
      });
    } finally {
      ledger.close();
    }

    // Reopen legacy V1 project -> still opens cleanly with no lookPreset/sceneAuditPolicy and refuses overwrite.
    const reopened = await openStudioProject({ projectDir, playtest: makeStubPlaytest() });
    try {
      expect(reopened.needsRepair).toBe(false);
      expect(reopened.project.lookPreset).toBeUndefined();
      expect(reopened.project.sceneAuditPolicy).toBeUndefined();
      expect(reopened.ledger.getProject(project.projectId)?.pointers.previewRev).toBe(1);

      const lease = reopened.ledger.acquireMaintenanceLease(project.projectId);
      try {
        const existingPolicy = reopened.ledger.getProjectPolicy(project.projectId)!;
        const kartBinding = resolveBlank3dProjectPolicyBinding({
          project: reopened.project,
          prompt: KART_PROMPT,
        });
        expect(() =>
          reopened.ledger.bindInitialBlankProjectPolicy({
            projectId: project.projectId,
            projectPatch: kartBinding,
            policy: {
              profile: {
                ...existingPolicy.profile,
                ...(kartBinding.lookPreset ? { lookPreset: kartBinding.lookPreset } : {}),
                ...(kartBinding.sceneAuditPolicy ? { sceneAuditPolicy: kartBinding.sceneAuditPolicy } : {}),
              },
              expectedSuiteVersion: existingPolicy.expectedSuiteVersion,
            },
            lease,
          }),
        ).toThrow(PromotionGateError);
      } finally {
        reopened.ledger.releaseMaintenanceLease(project.projectId, lease.leaseId);
      }
    } finally {
      reopened.ledger.close();
    }
  });

  it("rejects inconsistent or downgraded ledger bindings, refuses stale-CAS binding, keeps SQLite authoritative on reopen/duplicate, upgrades blank Godot 3D, and scopes 2D checklists", async () => {
    const root = await makeTempDir("pm-phase5-hardening-");

    // 1. Stale CAS on submitAgentTurn MUST NOT bind the blank project in SQLite or on disk.
    const staleDir = path.join(root, "stale-cas-blank");
    const host = new StudioHost({ playtest: makeStubPlaytest() });
    hosts.push(host);
    const created = await host.createProject({
      targetDir: staleDir,
      name: "Stale CAS Blank",
      engineId: "three-3d",
      skeletonId: "blank",
      autoBootstrapV1: false,
    });
    await expect(
      host.submitAgentTurn({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedRevision: 0,
        expectedCasVersion: created.pointers.casVersion + 99,
        prompt: KART_PROMPT,
        maxAiRepairRounds: 0,
      }),
    ).rejects.toThrow();
    await host.closeProject();
    const reopenedStale = await openStudioProject({ projectDir: staleDir, playtest: makeStubPlaytest() });
    try {
      expect(reopenedStale.project.lookPreset).toBeUndefined();
      expect(reopenedStale.project.worldTheme).toBeUndefined();
      expect(reopenedStale.project.sceneAuditPolicy).toBeUndefined();

      // 2. Ledger MUST reject inconsistent projectPatch vs profile AND monotonicity drops on requireHardware3D!
      const lease = reopenedStale.ledger.acquireMaintenanceLease(created.project.projectId);
      try {
        const existingPolicy = reopenedStale.ledger.getProjectPolicy(created.project.projectId)!;
        const kartBinding = resolveBlank3dProjectPolicyBinding({
          project: reopenedStale.project,
          prompt: KART_PROMPT,
        });
        // Inconsistent metadata (projectPatch claims stylized-cel + sceneAuditPolicy, profile omits them)
        expect(() =>
          reopenedStale.ledger.bindInitialBlankProjectPolicy({
            projectId: created.project.projectId,
            projectPatch: kartBinding,
            policy: {
              profile: existingPolicy.profile,
              expectedSuiteVersion: existingPolicy.expectedSuiteVersion,
            },
            lease,
          }),
        ).toThrow(PromotionGateError);

        // Downgrade requireHardware3D: true -> false
        expect(() =>
          reopenedStale.ledger.bindInitialBlankProjectPolicy({
            projectId: created.project.projectId,
            projectPatch: kartBinding,
            policy: {
              profile: {
                ...existingPolicy.profile,
                requireHardware3D: false,
                ...(kartBinding.lookPreset ? { lookPreset: kartBinding.lookPreset } : {}),
                ...(kartBinding.worldTheme ? { worldTheme: kartBinding.worldTheme } : {}),
                ...(kartBinding.sceneAuditPolicy ? { sceneAuditPolicy: kartBinding.sceneAuditPolicy } : {}),
              },
              expectedSuiteVersion: existingPolicy.expectedSuiteVersion,
            },
            lease,
          }),
        ).toThrow(PromotionGateError);

        // Valid consistent binding succeeds
        reopenedStale.ledger.bindInitialBlankProjectPolicy({
          projectId: created.project.projectId,
          projectPatch: kartBinding,
          policy: {
            profile: {
              ...existingPolicy.profile,
              ...(kartBinding.archetypeId ? { archetypeId: kartBinding.archetypeId } : {}),
              ...(kartBinding.lookPreset ? { lookPreset: kartBinding.lookPreset } : {}),
              ...(kartBinding.worldTheme ? { worldTheme: kartBinding.worldTheme } : {}),
              ...(kartBinding.sceneAuditPolicy ? { sceneAuditPolicy: kartBinding.sceneAuditPolicy } : {}),
            },
            expectedSuiteVersion: existingPolicy.expectedSuiteVersion,
          },
          lease,
        });
      } finally {
        reopenedStale.ledger.releaseMaintenanceLease(created.project.projectId, lease.leaseId);
      }
    } finally {
      reopenedStale.ledger.close();
    }

    // 3. Tamper disk project.json with stale conflicting values -> openStudioProject & duplicateStudioProject MUST trust SQLite!
    const projectJsonPath = path.join(staleDir, ".pressmake", "project.json");
    const tampered = JSON.parse(await readFile(projectJsonPath, "utf8"));
    tampered.lookPreset = "standard-pbr";
    tampered.worldTheme = "coastal";
    delete tampered.sceneAuditPolicy;
    await writeFile(projectJsonPath, JSON.stringify(tampered, null, 2) + "\n", "utf8");

    const reopenedAuth = await openStudioProject({ projectDir: staleDir, playtest: makeStubPlaytest() });
    try {
      expect(reopenedAuth.project.lookPreset).toBe("stylized-cel");
      expect(reopenedAuth.project.worldTheme).toBe("cartoon-circuit");
      expect(reopenedAuth.project.sceneAuditPolicy?.briefFidelity?.excludeCoastalKit).toBe(true);
    } finally {
      reopenedAuth.ledger.close();
    }

    const dupDir = path.join(root, "duplicated-kart");
    const duplicated = await duplicateStudioProject({
      sourceWorkspaceDir: staleDir,
      targetDir: dupDir,
      newName: "Duplicated Kart",
      playtestSuiteVersion: "2.0.0",
    });
    expect(duplicated.project.lookPreset).toBe("stylized-cel");
    expect(duplicated.project.worldTheme).toBe("cartoon-circuit");
    expect(duplicated.project.sceneAuditPolicy?.briefFidelity?.requiresVisibleDriver).toBe(true);
    const dupOpen = await openStudioProject({ projectDir: dupDir, playtest: makeStubPlaytest() });
    try {
      expect(dupOpen.ledger.getProjectPolicy(dupOpen.project.projectId)?.profile.sceneAuditPolicy?.briefFidelity?.excludeCoastalKit).toBe(true);
    } finally {
      dupOpen.ledger.close();
    }

    // 4. Blank Godot project starting as custom-2d-runtime upgrades to custom-3d-runtime on explicit 3D kart prompt!
    const godot3dBinding = resolveBlank3dProjectPolicyBinding({
      project: { engineId: "godot-4", skeletonId: "blank", archetypeId: "custom-2d-runtime" },
      prompt: "做一个3D跑跑卡丁车漂移竞速游戏",
    });
    expect(godot3dBinding.archetypeId).toBe("custom-3d-runtime");
    expect(godot3dBinding.lookPreset).toBe("godot-forward-plus");
    expect(godot3dBinding.worldTheme).toBe("cartoon-circuit");
    expect(godot3dBinding.sceneAuditPolicy).toBeUndefined();

    // 5. Non-kart 2D reviewContext checklist MUST NOT inject irrelevant 3D chase/driver/GLB-rival bullets.
    const twoDDir = path.join(root, "two-d-checklist");
    const host2d = new StudioHost({ playtest: makeStubPlaytest() });
    hosts.push(host2d);
    const created2d = await host2d.createProject({
      targetDir: twoDDir,
      name: "2D Puzzle",
      engineId: "phaser-2d",
      skeletonId: "blank",
      initialPrompt: "Make a cozy 2D match-3 puzzle game",
      autoBootstrapV1: false,
    });
    const cand2d = await host2d.playtestCandidateWorkspace({
      candidateWorkspaceDir: created2d.workspaceDir,
      trustedCreatorRequest: "Make a cozy 2D match-3 puzzle game",
    });
    const joined2d = (cand2d.reviewContext?.briefFidelityChecklist ?? []).join("\n");
    expect(joined2d).toContain("cozy 2D match-3");
    expect(joined2d).not.toMatch(/seated driver|shared-GLB rival|coastal_kit/i);
  });
});
