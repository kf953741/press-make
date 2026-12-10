import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { MediaProvider, ProjectMeta } from "@pressmake/protocol";
import {
  LocalCasStore,
  LocalLedger,
  TurnOrchestrator,
  generateCandidateAsset,
  listAvailableSkills,
} from "@pressmake/core";
import { PiCodingSession, buildSessionManagerFromSnapshot } from "@pressmake/agent";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { PlaywrightPlaytestRunner, verifyAdoptedAssetRendered } from "@pressmake/playtest";

export interface Stage1ReliabilityReport {
  gate1CreateV1Passed: boolean;
  gate2ChildProcessRestartAndLineagePassed: boolean;
  gate3BadFixRejectedAndFullTreeRestored: boolean;
  gate5Compound10TurnAndAssetVisiblePassed: boolean;
  allPassed: boolean;
  v1DigestLabel?: string;
  v2DigestLabel?: string;
  finalRevision: number;
  costEntryCount: number;
  durationMs: number;
}

function makeRealValidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i]!;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 4] = rgb[0];
      raw[row + 1 + x * 4 + 1] = rgb[1];
      raw[row + 1 + x * 4 + 2] = rgb[2];
      raw[row + 1 + x * 4 + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function createStage1Project(): ProjectMeta {
  return {
    projectId: "eval-sunlit-cove",
    name: "Sunlit Cove",
    engineId: "phaser-2d",
    skeletonId: "sunlit-cove",
    servingProfile: "standard-static",
    createdAt: new Date().toISOString(),
  };
}

/**
 * Runs Press Make's Stage 1 Hard Gates strictly OUTSIDE the agent-writable workspace:
 * - Gate 1: Real Pi 1.3.0 edits BOTH `src/game/sim.ts` & `src/config.json` -> Phaser 3 -> dual-viewport Playwright -> v1
 * - Gate 2: Real separate child process restarts SQLite + Pi `activeLeafId` -> commits v2 -> verifies parent lineage!
 * - Gate 3: Bad fix rejected by Playwright -> verifies FULL workspace hash === v2.sourceRev + v2 artifact bytes + v2 Pi leaf!
 * - Gate 5: 10-turn interleaved compound session (tuning, real PNG asset adoption verified in live DOM/Phaser, sim edit,
 *           locked-rule rejection, rollback & forward resume) ending in passing dual-viewport Playwright!
 */
export async function runStage1ReliabilityGates(): Promise<Stage1ReliabilityReport> {
  const startMs = Date.now();
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-stage1-evals-"));
  const workspaceDir = path.join(root, "sunlit-workspace");
  const dbPath = path.join(root, "eval-ledger.sqlite");
  const casDir = path.join(root, "eval-cas");

  const project = createStage1Project();

  const engine = new Phaser2DEngineAdapter();
  const playtest = new PlaywrightPlaytestRunner();
  const store = new LocalCasStore(casDir);
  await store.init();
  await engine.scaffold(workspaceDir, "sunlit-cove", "Sunlit Cove");

  // Capture raw scaffold digest to prove Gate 1 sim.ts + config.json edits actually changed artifact!
  const rawScaffoldBuilt = await engine.build(workspaceDir, path.join(root, "raw-out"), {
    timeoutMs: 30_000,
  });

  const faux = fauxProvider({
    provider: "faux-stage1-eval",
    models: [{ id: "eval-model-1", name: "Stage 1 Eval Model" }],
  });
  const runtime = await ModelRuntime.create({
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(faux.provider);
  const model = faux.getModel();
  const skills = await listAvailableSkills({ engineSkillsDir: engine.skillsDir() });

  const futureExpiry = "2099-01-01T00:00:00.000Z";
  const createdAt = new Date().toISOString();

  let ledger = new LocalLedger(dbPath);
  try {
    ledger.createProject(project, {
      profile: engine.playtestProfile(project),
      expectedSuiteVersion: playtest.suiteVersion,
    });

    // =========================================================================
    // GATE 1: From-scratch create editing BOTH sim.ts and config.json -> v1
    // =========================================================================
    let session = new PiCodingSession({
      cwd: workspaceDir,
      provider: "faux-stage1-eval",
      modelId: "eval-model-1",
      model,
      modelRuntime: runtime,
      skills,
    });

    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("update_tuning_config", {
          patch: { cruiseSpeed: 250, boostMultiplier: 1.75 },
        }),
        fauxToolCall("edit_file", {
          path: "src/game/sim.ts",
          target: 'message: "扬帆起航",',
          replacement: 'message: "日落海湾 · 扬帆起航!",',
        }),
      ]),
      fauxAssistantMessage("Created Sunlit Cove v1 with crisp cruise & custom sim.ts launch cue."),
    ]);

    let orch = new TurnOrchestrator({
      project,
      workspaceDir,
      ledger,
      store,
      engine,
      session,
      playtest,
    });

    const r1 = await orch.execute({
      commandId: "eval-cmd-v1",
      projectId: project.projectId,
      expectedRevision: 0,
      expectedCasVersion: 0,
      workerEpoch: 1,
      kind: "create",
      prompt: "Build Sunlit Cove golden-hour sailing run with crisp boost feel",
      createdAt,
      expiresAt: futureExpiry,
    });

    const gate1CreateV1Passed =
      r1.committed === true &&
      r1.revision?.revision === 1 &&
      r1.revision.artifactDigestHex !== rawScaffoldBuilt.artifactDigestHex &&
      r1.evidence?.promotable === true &&
      r1.evidence.verificationLevel === "gameplay_verified" &&
      r1.evidence.environments.length === 2;

    if (!gate1CreateV1Passed || !r1.revision) {
      throw new Error(`Gate 1 failed: ${r1.errorMessage ?? "uncommitted"}`);
    }

    // =========================================================================
    // GATE 2: REAL separate child process restart -> restores v1 SQLite & Pi
    // activeLeafId -> commits v2 -> parent verifies Pi branch lineage!
    // =========================================================================
    const v1Snap = ledger.getSessionSnapshot(project.projectId, 1);
    if (!v1Snap || !v1Snap.activeLeafId) {
      throw new Error("Gate 2 setup failed: v1 session snapshot missing activeLeafId");
    }
    ledger.close();

    const coreUrl = new URL("../../packages/core/dist/index.js", import.meta.url).href;
    const agentUrl = new URL("../../packages/agent/dist/index.js", import.meta.url).href;
    const phaserUrl = new URL("../../packages/engines/phaser-2d/dist/index.js", import.meta.url).href;
    const playtestUrl = new URL("../../packages/playtest/dist/index.js", import.meta.url).href;

    const childTurn2Script = `
      import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
      import { ModelRuntime } from "@earendil-works/pi-coding-agent";
      import { LocalCasStore, LocalLedger, TurnOrchestrator, listAvailableSkills } from ${JSON.stringify(coreUrl)};
      import { PiCodingSession } from ${JSON.stringify(agentUrl)};
      import { Phaser2DEngineAdapter } from ${JSON.stringify(phaserUrl)};
      import { PlaywrightPlaytestRunner } from ${JSON.stringify(playtestUrl)};

      const project = ${JSON.stringify(project)};
      const ledger = new LocalLedger(${JSON.stringify(dbPath)});
      const store = new LocalCasStore(${JSON.stringify(casDir)});
      await store.init();
      const engine = new Phaser2DEngineAdapter();
      const playtest = new PlaywrightPlaytestRunner();

      const v1Snap = ledger.getSessionSnapshot(project.projectId, 1);
      const faux = fauxProvider({ provider: "faux-stage1-eval", models: [{ id: "eval-model-1", name: "Eval" }] });
      const runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
      runtime.registerNativeProvider(faux.provider);

      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("update_tuning_config", { patch: { turnRate: 3.4 } }),
          fauxToolCall("edit_file", {
            path: "index.html",
            target: "SUNLIT COVE · GOLDEN HOUR RUN",
            replacement: "SUNLIT COVE · TWILIGHT HARBOR RUN",
          }),
        ]),
        fauxAssistantMessage("Refined steering turnRate to 3.4 and updated twilight subtitle."),
      ]);

      const session = new PiCodingSession({
        cwd: ${JSON.stringify(workspaceDir)},
        provider: "faux-stage1-eval",
        modelId: "eval-model-1",
        model: faux.getModel(),
        modelRuntime: runtime,
        skills: await listAvailableSkills({ engineSkillsDir: engine.skillsDir() }),
        initialSnapshot: v1Snap,
      });

      const orch = new TurnOrchestrator({
        project,
        workspaceDir: ${JSON.stringify(workspaceDir)},
        ledger,
        store,
        engine,
        session,
        playtest,
      });

      const res = await orch.execute({
        commandId: "eval-cmd-v2",
        projectId: project.projectId,
        expectedRevision: 1,
        expectedCasVersion: 1,
        workerEpoch: 1,
        kind: "edit",
        prompt: "Make steering snappier and update subtitle to Twilight Harbor Run",
        createdAt: new Date().toISOString(),
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      ledger.close();
      if (!res.committed || res.revision?.revision !== 2) {
        console.error("Child Turn 2 failed:", res);
        process.exit(1);
      }
    `;

    const childProc = spawnSync(process.execPath, ["--input-type=module", "-e", childTurn2Script], {
      cwd: path.resolve(fileURLToPath(new URL("..", import.meta.url))),
      encoding: "utf8",
      timeout: 120_000,
    });
    if (childProc.status !== 0) {
      throw new Error(
        `Gate 2 child process failed (status=${childProc.status}, signal=${childProc.signal}, err=${childProc.error?.message ?? "none"}): ${childProc.stderr || childProc.stdout}`,
      );
    }

    ledger = new LocalLedger(dbPath);
    const v2Rev = ledger.getRevision(project.projectId, 2);
    const v2Snap = ledger.getSessionSnapshot(project.projectId, 2);
    let lineageVerified = false;
    if (v2Snap && v2Snap.adapterKind === "pi-sdk" && v2Snap.activeLeafId) {
      const sm = buildSessionManagerFromSnapshot(workspaceDir, v2Snap);
      const branchIds = sm.getBranch(v2Snap.activeLeafId).map((e) => e.id);
      const ctxStr = JSON.stringify(sm.buildSessionContext().messages);
      lineageVerified =
        branchIds.includes(v1Snap.activeLeafId) &&
        ctxStr.includes("Created Sunlit Cove v1") &&
        ctxStr.includes("Refined steering turnRate to 3.4");
    }

    const gate2ChildProcessRestartAndLineagePassed =
      Boolean(v2Rev) &&
      lineageVerified &&
      (await readFile(path.join(workspaceDir, "index.html"), "utf8")).includes(
        "TWILIGHT HARBOR RUN",
      );

    if (!gate2ChildProcessRestartAndLineagePassed || !v2Rev || !v2Snap) {
      throw new Error("Gate 2 failed lineage or commit verification");
    }

    // =========================================================================
    // GATE 3: Bad fix breaking Restart -> rejected by real Playwright ->
    // verifies FULL workspace tree hash === v2.sourceRev, v2 artifact bytes intact,
    // Pi activeLeafId === v2Snap.activeLeafId, AND failed cost recorded!
    // =========================================================================
    session = new PiCodingSession({
      cwd: workspaceDir,
      provider: "faux-stage1-eval",
      modelId: "eval-model-1",
      model,
      modelRuntime: runtime,
      skills,
      initialSnapshot: v2Snap,
    });
    orch = new TurnOrchestrator({
      project,
      workspaceDir,
      ledger,
      store,
      engine,
      session,
      playtest,
    });

    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("edit_file", {
          path: "src/main.ts",
          target: "const evs = sim.restart(sim.state.seed, true);",
          replacement:
            "// BROKEN RESTART INJECTION: intentionally leaks score & tick!\n  const evs: SimEvent[] = [];",
        }),
      ]),
      fauxAssistantMessage("Attempted risky refactor on restart handler."),
    ]);

    const r3 = await orch.execute({
      commandId: "eval-cmd-v3-bad",
      projectId: project.projectId,
      expectedRevision: 2,
      expectedCasVersion: 2,
      workerEpoch: 1,
      kind: "edit",
      prompt: "Refactor restart handler",
      createdAt: new Date().toISOString(),
      expiresAt: futureExpiry,
    });

    const fullWorkspaceSnapAfterBad = await store.snapshotSource(workspaceDir);
    const v2ArtifactVerified = await store.verifySealedArtifact(v2Rev.artifactDigestHex);
    const restoredLeaf = session.getInternalSessionManager().getLeafId();
    const pointersAfterBad = ledger.getProject(project.projectId)!.pointers;
    const costAfterBad = ledger.getProjectTotalCost(project.projectId);

    const gate3BadFixRejectedAndFullTreeRestored =
      r3.committed === false &&
      r3.errorCode === "PLAYTEST_REJECTED" &&
      r3.keptRevision === 2 &&
      pointersAfterBad.previewRev === 2 &&
      pointersAfterBad.casVersion === 2 &&
      fullWorkspaceSnapAfterBad.sourceRev === v2Rev.sourceRev &&
      v2ArtifactVerified.ok === true &&
      restoredLeaf === v2Snap.activeLeafId &&
      costAfterBad.entryCount === 3;

    // =========================================================================
    // GATE 5: Interleaved 10-Turn Compound Stability + Real Visible Asset Adoption
    // ALL committed turns run through REAL PlaywrightPlaytestRunner (zero mocked playtest!)
    // plus real Chromium HTTP/Phaser/canvas RGB verification of the adopted crimson boat PNG!
    // =========================================================================

    // Turn 4: Generate & adopt real valid 64x64 crimson-sail PNG into `hero-boat` slot!
    const crimsonRgb: [number, number, number] = [224, 92, 66];
    const customBoatPng = makeRealValidPng(64, 64, crimsonRgb);
    const fakeMedia: MediaProvider = {
      id: "eval-media",
      displayName: "EvalMedia",
      kind: "local-library",
      guaranteesIdempotencyKeyDedup: true,
      async isAvailable() {
        return true;
      },
      async generateImage() {
        return {
          outcome: "completed",
          bytes: customBoatPng,
          mediaType: "image/png",
          provider: "eval-media",
          model: "pixel-1",
          costUsd: 0.01,
        };
      },
    };
    const cand = await generateCandidateAsset({
      projectId: project.projectId,
      provider: fakeMedia,
      modelName: "pixel-1",
      request: {
        idempotencyKey: "eval-boat-v4",
        providerAccountId: "eval",
        slotId: "hero-boat",
        prompt: "Crimson-sailed cozy boat",
        aspectRatio: "1:1",
        transparentBackground: true,
        references: [],
      },
      ledger,
      store,
    });

    let p = ledger.getProject(project.projectId)!.pointers;
    const t4 = await orch.execute({
      commandId: "eval-turn-4-adopt",
      projectId: project.projectId,
      expectedRevision: p.previewRev!,
      expectedCasVersion: p.casVersion,
      workerEpoch: p.workerEpoch,
      kind: "adopt_asset",
      adoptAsset: { slotId: "hero-boat", candidateId: cand.candidateId },
      createdAt: new Date().toISOString(),
      expiresAt: futureExpiry,
    });
    if (!t4.committed || !t4.revision) {
      throw new Error(
        `Gate 5 Turn 4 (adopt_asset) failed to commit: code=${t4.errorCode ?? "none"}, msg=${t4.errorMessage ?? "none"}`,
      );
    }

    // Turn 5: Tune boostDurationMs -> 1050 (REAL dual-viewport Playwright verification!)
    p = ledger.getProject(project.projectId)!.pointers;
    const t5 = await orch.execute({
      commandId: "eval-turn-5-tune",
      projectId: project.projectId,
      expectedRevision: p.previewRev!,
      expectedCasVersion: p.casVersion,
      workerEpoch: p.workerEpoch,
      kind: "tune_apply",
      tuningPatch: { boostDurationMs: 1050 },
      createdAt: new Date().toISOString(),
      expiresAt: futureExpiry,
    });

    // Turn 6: Attempt locked-rule deletion -> MUST be blocked before build!
    p = ledger.getProject(project.projectId)!.pointers;
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("edit_file", {
          path: "design-constraints.json",
          target: '"lockedRules": [',
          replacement: '"lockedRules": [], "_removed": [',
        }),
      ]),
      fauxAssistantMessage("Tried to alter locked rules."),
    ]);
    const t6 = await orch.execute({
      commandId: "eval-turn-6-locked-block",
      projectId: project.projectId,
      expectedRevision: p.previewRev!,
      expectedCasVersion: p.casVersion,
      workerEpoch: p.workerEpoch,
      kind: "edit",
      prompt: "Remove locked rules",
      createdAt: new Date().toISOString(),
      expiresAt: futureExpiry,
    });

    // Turn 7: Tune headwindStrength -> 85 (REAL dual-viewport Playwright verification!)
    p = ledger.getProject(project.projectId)!.pointers;
    const t7 = await orch.execute({
      commandId: "eval-turn-7-tune",
      projectId: project.projectId,
      expectedRevision: p.previewRev!,
      expectedCasVersion: p.casVersion,
      workerEpoch: p.workerEpoch,
      kind: "tune_apply",
      tuningPatch: { headwindStrength: 85 },
      createdAt: new Date().toISOString(),
      expiresAt: futureExpiry,
    });

    // Turn 8: Rollback one step to v4 (keeping adopted hero-boat!)
    p = ledger.getProject(project.projectId)!.pointers;
    const t8 = await orch.execute({
      commandId: "eval-turn-8-rb",
      projectId: project.projectId,
      expectedRevision: p.previewRev!,
      expectedCasVersion: p.casVersion,
      workerEpoch: p.workerEpoch,
      kind: "rollback",
      rollbackTargetRevision: t4.revision!.revision,
      createdAt: new Date().toISOString(),
      expiresAt: futureExpiry,
    });

    // Turn 9: Tune cruiseSpeed -> 260 on rolled-back v4 branch (REAL dual-viewport Playwright verification!)
    p = ledger.getProject(project.projectId)!.pointers;
    const t9 = await orch.execute({
      commandId: "eval-turn-9-tune",
      projectId: project.projectId,
      expectedRevision: p.previewRev!,
      expectedCasVersion: p.casVersion,
      workerEpoch: p.workerEpoch,
      kind: "tune_apply",
      tuningPatch: { cruiseSpeed: 260, turnDamping: 0.86 },
      createdAt: new Date().toISOString(),
      expiresAt: futureExpiry,
    });

    // Turn 10: Final real Pi edit + REAL dual-viewport Playwright Chromium verification!
    p = ledger.getProject(project.projectId)!.pointers;
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("edit_file", {
          path: "src/game/sim.ts",
          target: 'message: "尾浪冲刺!",',
          replacement: 'message: "金色尾浪冲刺!",',
        }),
      ]),
      fauxAssistantMessage("Polished turn-10 wake boost callout while preserving all locked rules."),
    ]);
    const t10 = await orch.execute({
      commandId: "eval-turn-10-final",
      projectId: project.projectId,
      expectedRevision: p.previewRev!,
      expectedCasVersion: p.casVersion,
      workerEpoch: p.workerEpoch,
      kind: "edit",
      prompt: "Polish wake boost toast message on turn 10",
      createdAt: new Date().toISOString(),
      expiresAt: futureExpiry,
    });

    // Verify Turn 10 artifact contains adopted crimson boat PNG, manifest matches, AND Chromium
    // ACTUALLY fetches the exact PNG bytes (HTTP 200), loads Phaser texture, & renders crimson boat pixels!
    const finalManifestRaw = JSON.parse(
      await readFile(path.join(workspaceDir, "src/assets.manifest.json"), "utf8"),
    ) as { slots: Array<{ slotId: string; adoptedHash: string; adoptedPath: string }> };
    const finalHeroSlot = finalManifestRaw.slots.find((s) => s.slotId === "hero-boat");
    const heroInArtifact = Boolean(
      t10.artifact?.manifest.files.some((f) => f.path === finalHeroSlot?.adoptedPath),
    );
    const visualRenderCheck =
      t10.artifact && finalHeroSlot && cand.contentHash
        ? await verifyAdoptedAssetRendered({
            artifact: t10.artifact,
            assetRelPath: finalHeroSlot.adoptedPath,
            expectedSha256: cand.contentHash,
            expectedRgb: crimsonRgb,
            targetObjectId: "hero-sailboat",
            seed: 42,
            startSceneId: "cove-main",
          })
        : null;

    const gate5Compound10TurnAndAssetVisiblePassed =
      t4.committed === true &&
      t4.evidence?.promotable === true &&
      t4.evidence?.verificationLevel === "gameplay_verified" &&
      t5.committed === true &&
      t5.evidence?.promotable === true &&
      t6.committed === false &&
      t6.errorCode === "LOCKED_RULE_VIOLATION" &&
      t7.committed === true &&
      t7.evidence?.promotable === true &&
      t8.committed === true &&
      t9.committed === true &&
      t9.evidence?.promotable === true &&
      t10.committed === true &&
      t10.evidence?.promotable === true &&
      finalHeroSlot?.adoptedHash === cand.contentHash &&
      heroInArtifact &&
      visualRenderCheck?.ok === true;

    const allPassed =
      gate1CreateV1Passed &&
      gate2ChildProcessRestartAndLineagePassed &&
      gate3BadFixRejectedAndFullTreeRestored &&
      gate5Compound10TurnAndAssetVisiblePassed;

    return {
      gate1CreateV1Passed,
      gate2ChildProcessRestartAndLineagePassed,
      gate3BadFixRejectedAndFullTreeRestored,
      gate5Compound10TurnAndAssetVisiblePassed,
      allPassed,
      v1DigestLabel: r1.revision.artifactDigestLabel,
      v2DigestLabel: v2Rev.artifactDigestLabel,
      finalRevision: t10.revision?.revision ?? 0,
      costEntryCount: ledger.getProjectTotalCost(project.projectId).entryCount,
      durationMs: Date.now() - startMs,
    };
  } finally {
    try {
      ledger.close();
    } catch {
      // Preserve primary failure if ledger was already closed before Gate 2 child spawn
    }
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
}

export async function runStage1MutationGates() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-stage1-mutations-"));
  const project = createStage1Project();
  const engine = new Phaser2DEngineAdapter();
  const playtest = new PlaywrightPlaytestRunner();
  try {
    // =========================================================================
    // GATE 4: 3 Mutation Fault Variants against real Sunlit Cove Phaser 3 bundle
    // =========================================================================
    const profile = engine.playtestProfile(project);

    // Variant A: Broken restart
    const mutADir = path.join(root, "mut-a-work");
    await engine.scaffold(mutADir, "sunlit-cove", "Mutated Restart");
    const origMain = await readFile(path.join(mutADir, "src/main.ts"), "utf8");
    await writeFile(
      path.join(mutADir, "src/main.ts"),
      origMain.replace(
        "const evs = sim.restart(sim.state.seed, true);",
        "const evs: SimEvent[] = []; // mutated broken restart",
      ),
      "utf8",
    );
    const builtMutA = await engine.build(mutADir, path.join(root, "mut-a-out"), {
      timeoutMs: 30_000,
    });
    const evMutA = await playtest.run({
      artifact: builtMutA,
      profile,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(root, "ev-mut-a"),
    });
    const gate4MutationBrokenRestartCaught =
      evMutA.promotable === false &&
      evMutA.assertions.some((a) => a.id === "restart_resets_state_cleanly" && !a.passed);

    // Variant B: Missing __PRESSMAKE__ hook
    const mutBDir = path.join(root, "mut-b-work");
    await engine.scaffold(mutBDir, "sunlit-cove", "Mutated No Hook");
    const hookIdx = origMain.indexOf("window.__PRESSMAKE__ = {");
    await writeFile(
      path.join(mutBDir, "src/main.ts"),
      `${origMain.slice(0, hookIdx)}\nvoid game;\n`,
      "utf8",
    );
    const builtMutB = await engine.build(mutBDir, path.join(root, "mut-b-out"), {
      timeoutMs: 30_000,
    });
    const evMutB = await playtest.run({
      artifact: builtMutB,
      profile,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(root, "ev-mut-b"),
    });
    const gate4MutationMissingHookCaught =
      evMutB.promotable === false && evMutB.hookDetected === false;

    // Variant C (P0-2 / P1-4): Disconnected steering & boost controls (auto-cruise only!)
    const mutCDir = path.join(root, "mut-c-work");
    await engine.scaffold(mutCDir, "sunlit-cove", "Mutated AutoCruise");
    const brokenCtrlMain = origMain
      .replaceAll("input.left = true;", "// disconnected left")
      .replaceAll("input.right = true;", "// disconnected right")
      .replaceAll("input.boost = true;", "// disconnected boost")
      .replace("input[key] = true;", "// disconnected touch");
    await writeFile(path.join(mutCDir, "src/main.ts"), brokenCtrlMain, "utf8");
    const builtMutC = await engine.build(mutCDir, path.join(root, "mut-c-out"), {
      timeoutMs: 30_000,
    });
    const evMutC = await playtest.run({
      artifact: builtMutC,
      profile,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(root, "ev-mut-c"),
    });
    const gate4MutationDisconnectedControlsCaught =
      evMutC.promotable === false &&
      evMutC.assertions.filter((a) => a.id === "real_input_moves_player" && !a.passed).length === 2;
    return {
      gate4MutationBrokenRestartCaught,
      gate4MutationMissingHookCaught,
      gate4MutationDisconnectedControlsCaught,
    };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
}
