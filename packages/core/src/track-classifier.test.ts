import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  hexToBase32Digest,
  type BuiltArtifact,
  type CodingSession,
  type EngineAdapter,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
  type SessionSnapshot,
} from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import {
  LocalCasStore,
  LocalLedger,
  PromotionGateError,
  TurnOrchestrator,
  classifyTurnTrack,
  type PlaytestExecutor,
} from "./index.js";

describe("classifyTurnTrack", () => {
  const verifiedParentBase = {
    hasPlayableParent: true,
    parentPassedFullGate: true,
    prompt: "Make the sky sunset orange",
  };

  it("forces full_gate when requestedTrack is full_gate or effortMode is deep", () => {
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "full_gate",
        effortMode: "fast",
      }).track,
    ).toBe("full_gate");

    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        effortMode: "deep",
      }).track,
    ).toBe("full_gate");
  });

  it("forces full_gate when there is no playable parent or parent never passed full gate", () => {
    expect(
      classifyTurnTrack({
        hasPlayableParent: false,
        parentPassedFullGate: false,
        requestedTrack: "fast_tweak",
        effortMode: "fast",
        prompt: "Change button color",
      }).track,
    ).toBe("full_gate");

    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: false,
        requestedTrack: "fast_tweak",
        effortMode: "fast",
        prompt: "Change button color",
      }).track,
    ).toBe("full_gate");
  });

  it("forces full_gate when gameplayMode changed even if fast_tweak was explicitly requested", () => {
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        changedGameplayMode: true,
      }).track,
    ).toBe("full_gate");
  });

  it("honors explicit fast_tweak when parent is playable and passed full gate", () => {
    const res = classifyTurnTrack({
      hasPlayableParent: true,
      parentPassedFullGate: true,
      requestedTrack: "fast_tweak",
      prompt: "General polish pass",
    });
    expect(res.track).toBe("fast_tweak");
    expect(res.reason.length).toBeGreaterThan(0);
  });

  it("classifies localized English and Chinese tweaks as fast_tweak under auto/omitted", () => {
    const localizedPrompts = [
      "Warm up the sunset sky lighting and bloom intensity",
      "Make the HUD title font bigger and fix score text color",
      "Increase player speed by 15% and make jump feel snappier",
      "Turn down background music volume and soften button sfx",
      "Swap the hero car skin texture to metallic gold",
      "Adjust camera FOV and difficulty tuning slightly easier",
      "把天空调成暖橙色并提高一点亮度",
      "把标题字体调大，修改 HUD 按钮文案颜色",
      "加快主角移动速度，稍微降低一下难度",
      "换一个赛车皮肤贴图，把背景音乐音量调小",
    ];
    for (const prompt of localizedPrompts) {
      const res = classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        requestedTrack: "auto",
        prompt,
        changedSourceFiles: ["src/config.json", "src/scene.ts"],
      });
      expect(res.track, prompt).toBe("fast_tweak");
    }
  });

  it("classifies effortMode=fast on non-structural prompts as fast_tweak, but escalates structural prompts to full_gate", () => {
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        effortMode: "fast",
        prompt: "Polish the opening presentation",
      }).track,
    ).toBe("fast_tweak");

    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        effortMode: "fast",
        prompt: "Rewrite the game from scratch into a turn-based RPG",
      }).track,
    ).toBe("full_gate");
  });

  it("escalates structural rewrites, new games/levels/mechanics, and >3 changed files to full_gate", () => {
    const structuralPrompts = [
      "Add a new boss fight level with a grappling hook mechanic and red sky",
      "Rewrite the physics engine and collision system",
      "Turn this into a different game with multiplayer co-op",
      "Implement a crafting system and inventory system",
      "加一个新关卡和 Boss 战，同时把天空改成紫色",
      "重写物理引擎并新增双人联机模式",
      "做一款全新的冒险游戏",
    ];
    for (const prompt of structuralPrompts) {
      expect(
        classifyTurnTrack({
          hasPlayableParent: true,
          parentPassedFullGate: true,
          prompt,
          changedSourceFiles: ["src/main.ts"],
        }).track,
        prompt,
      ).toBe("full_gate");
    }

    // >3 changed files escalates even for a localized tweak prompt
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        prompt: "Adjust sky color and lighting",
        changedSourceFiles: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
      }).track,
    ).toBe("full_gate");

    // <=3 changed files stays fast_tweak
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        prompt: "Adjust sky color and lighting",
        changedSourceFiles: ["src/a.ts", "src/b.ts", "src/c.ts"],
      }).track,
    ).toBe("fast_tweak");
  });

  it("defaults ambiguous prompts under auto to full_gate", () => {
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        requestedTrack: "auto",
        prompt: "Make the whole experience much more exciting",
      }).track,
    ).toBe("full_gate");
  });
});

describe("TurnOrchestrator & LocalLedger dual-track execution", () => {
  const tempDirs: string[] = [];
  const ledgers: LocalLedger[] = [];

  afterEach(async () => {
    while (ledgers.length > 0) {
      ledgers.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  function makeDualViewportProfile(): PlaytestProfile {
    return {
      engineId: "phaser-2d",
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      bootTimeoutMs: 5000,
      requiresWebGL: false,
      requiresPressMakeHook: true,
      allowSmokePromotion: false,
      mandatoryAssertions: ["boot_no_errors", "real_input_moves_player", "restart_resets_state_cleanly"],
      defaultSeed: 42,
      defaultSceneId: "cove-main",
    };
  }

  function makeFullEvidence(artifactDigestHex: string, suiteVersion = "1.0.0"): PlaytestEvidence {
    return {
      evidenceId: `ev-full-${Math.random().toString(36).slice(2)}`,
      artifactDigestHex,
      testSuiteVersion: suiteVersion,
      seed: 42,
      startSceneId: "cove-main",
      gameplayMode: "action",
      hookDetected: true,
      smokePromotionAuthorized: false,
      verificationLevel: "gameplay_verified",
      verificationTrack: "full_gate",
      needsFullShipCheck: false,
      promotable: true,
      environments: [
        {
          browserName: "chromium",
          browserVersion: "136",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: "desktop",
          viewportWidth: 1280,
          viewportHeight: 720,
        },
        {
          browserName: "chromium",
          browserVersion: "136",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: "mobile",
          viewportWidth: 390,
          viewportHeight: 844,
        },
      ],
      assertions: [
        { id: "boot_no_errors", viewportId: "desktop", name: "Boot", mandatory: true, passed: true, screenshotPath: "frames/desktop.png" },
        { id: "real_input_moves_player", viewportId: "desktop", name: "Input", mandatory: true, passed: true },
        { id: "restart_resets_state_cleanly", viewportId: "desktop", name: "Restart", mandatory: true, passed: true },
        { id: "boot_no_errors", viewportId: "mobile", name: "Boot", mandatory: true, passed: true, screenshotPath: "frames/mobile.png" },
        { id: "real_input_moves_player", viewportId: "mobile", name: "Input", mandatory: true, passed: true },
        { id: "restart_resets_state_cleanly", viewportId: "mobile", name: "Restart", mandatory: true, passed: true },
      ],
      contactSheetPaths: ["frames/desktop.png", "frames/mobile.png"],
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 4200,
      createdAt: new Date().toISOString(),
    };
  }

  function makeFastSmokeEvidence(artifactDigestHex: string, suiteVersion = "1.0.0"): PlaytestEvidence {
    return {
      evidenceId: `ev-smoke-${Math.random().toString(36).slice(2)}`,
      artifactDigestHex,
      testSuiteVersion: suiteVersion,
      seed: 42,
      startSceneId: "cove-main",
      gameplayMode: "action",
      hookDetected: true,
      smokePromotionAuthorized: true,
      verificationLevel: "boot_smoke_only",
      verificationTrack: "fast_tweak",
      needsFullShipCheck: true,
      promotable: true,
      environments: [
        {
          browserName: "chromium",
          browserVersion: "136",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: "desktop",
          viewportWidth: 1280,
          viewportHeight: 720,
        },
      ],
      assertions: [
        {
          id: "boot_no_errors",
          viewportId: "desktop",
          name: "Boot cleanly",
          mandatory: true,
          passed: true,
          screenshotPath: "frames/01-desktop-smoke.png",
        },
        {
          id: "canvas_renders_non_blank",
          viewportId: "desktop",
          name: "Canvas renders non-blank",
          mandatory: true,
          passed: true,
          screenshotPath: "frames/01-desktop-smoke.png",
        },
      ],
      contactSheetPaths: ["frames/01-desktop-smoke.png"],
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 310,
      createdAt: new Date().toISOString(),
    };
  }

  async function setupHarness(opts?: {
    filesPerEdit?: number;
  }) {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-dual-track-"));
    tempDirs.push(root);
    const workspaceDir = path.join(root, "workspace");
    await mkdir(path.join(workspaceDir, "src"), { recursive: true });
    await writeFile(path.join(workspaceDir, "src", "main.ts"), "export const color = 'blue';\n", "utf8");
    await writeFile(
      path.join(workspaceDir, "src", "config.json"),
      JSON.stringify({ schemaVersion: 1, title: "Demo", parameters: [], values: {} }),
      "utf8",
    );

    const project: ProjectMeta = {
      projectId: "proj-dual-track",
      name: "Dual Track Demo",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    };

    const ledger = new LocalLedger(path.join(root, "ledger.sqlite"));
    ledgers.push(ledger);
    ledger.createProject(project);
    const store = new LocalCasStore(path.join(root, "cas"));
    await store.init();

    const profile = makeDualViewportProfile();
    const engine: EngineAdapter = {
      id: "phaser-2d",
      displayName: "Phaser 2D",
      async scaffold() {},
      async validate() {
        return { ok: true, issues: [], durationMs: 1 };
      },
      async build(stagingDir, outDir): Promise<BuiltArtifact> {
        const code = await readFile(path.join(stagingDir, "src", "main.ts"), "utf8");
        const html = `<!doctype html><script>${code}</script>`;
        await writeFile(path.join(outDir, "index.html"), html, "utf8");
        const bytes = Buffer.byteLength(html, "utf8");
        const hashed = normalizeAndHashManifest({
          schemaVersion: 1,
          engineId: "phaser-2d",
          entry: "index.html",
          servingProfile: "standard-static",
          files: [
            {
              path: "index.html",
              bytes,
              sha256Hex: sha256Hex(html),
              contentType: "text/html; charset=utf-8",
            },
          ],
          totalBytes: bytes,
        });
        return {
          manifest: hashed.canonicalManifest,
          artifactDigestHex: hashed.artifactDigestHex,
          artifactDigestLabel: hashed.artifactDigestLabel,
          outDir,
          durationMs: 4,
          warnings: [],
        };
      },
      playtestProfile: () => profile,
      skillsDir: () => "/tmp/skills",
    };

    let filesToTouch = opts?.filesPerEdit ?? 1;
    let editCounter = 0;
    let leafId: string | null = null;
    const makeSnap = (): SessionSnapshot => ({
      formatVersion: 1,
      adapterKind: "mock",
      provider: "test",
      modelId: "test-model",
      headerJson: "{}",
      entriesJson: "[]",
      activeLeafId: leafId,
      savedAt: new Date().toISOString(),
    });

    const session: CodingSession = {
      adapterKind: "mock",
      async run(req) {
        editCounter += 1;
        await writeFile(
          path.join(req.workspaceDir, "src", "main.ts"),
          `export const color = 'rev-${editCounter}';\n`,
          "utf8",
        );
        for (let i = 1; i < filesToTouch; i++) {
          await writeFile(
            path.join(req.workspaceDir, "src", `extra-${i}.ts`),
            `export const extra${i} = ${editCounter};\n`,
            "utf8",
          );
        }
        leafId = `leaf-${editCounter}`;
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: `Updated rev ${editCounter}`,
          provider: "test",
          modelId: "test-model",
          inputTokens: 10,
          outputTokens: 10,
          costUsd: 0,
          snapshot: makeSnap(),
        };
      },
      async awaitSettled() {},
      async cancel() {},
      async exportSnapshot() {
        return makeSnap();
      },
      async restore(snap) {
        leafId = snap.activeLeafId;
      },
    };

    const recordedPlaytestCalls: Array<{ fastSmoke: boolean | undefined; digest: string }> = [];
    const playtest: PlaytestExecutor = {
      suiteVersion: "1.0.0",
      async run(params) {
        recordedPlaytestCalls.push({
          fastSmoke: params.fastSmoke,
          digest: params.artifact.artifactDigestHex,
        });
        return params.fastSmoke
          ? makeFastSmokeEvidence(params.artifact.artifactDigestHex, "1.0.0")
          : makeFullEvidence(params.artifact.artifactDigestHex, "1.0.0");
      },
    };

    const orchestrator = new TurnOrchestrator({
      project,
      workspaceDir,
      ledger,
      store,
      engine,
      session,
      playtest,
    });

    const baseCmd = (id: string) => ({
      commandId: id,
      projectId: project.projectId,
      workerEpoch: 1,
      createdAt: "2026-12-04T07:50:00.000Z",
      expiresAt: "2026-12-04T08:50:00.000Z",
    });

    return {
      orchestrator,
      ledger,
      store,
      project,
      baseCmd,
      recordedPlaytestCalls,
      setFilesToTouch: (n: number) => {
        filesToTouch = n;
      },
    };
  }

  it("runs full_gate on v1, fast_tweak on follow-up micro-tweaks, escalates >3 files, and upgrades via runFullShipVerification", async () => {
    const h = await setupHarness();

    // v1: create ALWAYS uses full_gate even if fast_tweak requested
    const v1 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-v1"),
      kind: "create",
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: "Create a sunny boat game",
      verificationTrack: "fast_tweak",
    });
    expect(v1.committed).toBe(true);
    expect(v1.verificationTrack).toBe("full_gate");
    expect(v1.needsFullShipCheck).toBe(false);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);
    expect(v1.revision?.verificationTrack).toBe("full_gate");
    expect(v1.revision?.needsFullShipCheck).toBe(false);

    // v2: localized sky/speed tweak on verified parent -> fast_tweak!
    const v2 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-v2"),
      kind: "edit",
      expectedRevision: 1,
      expectedCasVersion: 1,
      prompt: "Warm up sky lighting and increase boat speed by 15%",
    });
    expect(v2.committed).toBe(true);
    expect(v2.verificationTrack).toBe("fast_tweak");
    expect(v2.needsFullShipCheck).toBe(true);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(true);
    expect(v2.evidence?.verificationLevel).toBe("boot_smoke_only");
    expect(v2.revision?.verificationTrack).toBe("fast_tweak");
    expect(v2.revision?.needsFullShipCheck).toBe(true);

    // v3: consecutive localized HUD tweak still uses fast_tweak via SQLite gameplay_verified ancestor v1
    const v3 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-v3"),
      kind: "edit",
      expectedRevision: 2,
      expectedCasVersion: 2,
      prompt: "Adjust HUD title font size and score text color",
    });
    expect(v3.committed).toBe(true);
    expect(v3.verificationTrack).toBe("fast_tweak");
    expect(v3.needsFullShipCheck).toBe(true);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(true);

    // On-demand full ship verification upgrades v3 cleanly to full_gate / needsFullShipCheck=false
    const shipCheck = await h.orchestrator.runFullShipVerification();
    expect(shipCheck.promotable).toBe(true);
    expect(shipCheck.reasons).toEqual([]);
    expect(shipCheck.evidence.verificationLevel).toBe("gameplay_verified");
    expect(shipCheck.revision.verificationTrack).toBe("full_gate");
    expect(shipCheck.revision.needsFullShipCheck).toBe(false);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);

    // Calling runFullShipVerification again with skipIfAlreadyVerified avoids redundant browser run
    const callsBeforeSkip = h.recordedPlaytestCalls.length;
    const skipped = await h.orchestrator.runFullShipVerification({ skipIfAlreadyVerified: true });
    expect(skipped.promotable).toBe(true);
    expect(skipped.alreadyFullVerified).toBe(true);
    expect(h.recordedPlaytestCalls.length).toBe(callsBeforeSkip);

    // v4: touching 4 files under auto escalates to full_gate even with a tweak prompt
    h.setFilesToTouch(4);
    const v4 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-v4"),
      kind: "edit",
      expectedRevision: 3,
      expectedCasVersion: 3,
      prompt: "Adjust sky color palette",
    });
    expect(v4.committed).toBe(true);
    expect(v4.verificationTrack).toBe("full_gate");
    expect(v4.needsFullShipCheck).toBe(false);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);

    // v5: explicit verificationTrack="full_gate" in options always forces full gate
    h.setFilesToTouch(1);
    const v5 = await h.orchestrator.execute(
      {
        ...h.baseCmd("cmd-v5"),
        kind: "edit",
        expectedRevision: 4,
        expectedCasVersion: 4,
        prompt: "Change HUD button color",
      },
      undefined,
      { verificationTrack: "full_gate" },
    );
    expect(v5.committed).toBe(true);
    expect(v5.verificationTrack).toBe("full_gate");
    expect(v5.needsFullShipCheck).toBe(false);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);
  });

  it("blocks DB-level fast-track smoke commit on v1 even when caller sets allowFastTrackSmoke=true", async () => {
    const h = await setupHarness();
    const cmd = {
      ...h.baseCmd("cmd-v1-bypass"),
      kind: "create" as const,
      expectedRevision: 0 as const,
      expectedCasVersion: 0,
      prompt: "Initial build",
    };
    h.ledger.beginAttempt(cmd, "att-bypass");
    const snap = await h.store.snapshotSource(path.join(tempDirs.at(-1)!, "workspace"));
    const digest = "d".repeat(64);
    h.ledger.recordAttemptBuildCandidate({
      projectId: h.project.projectId,
      attemptId: "att-bypass",
      expectedWorkerEpoch: 1,
      sourceRev: snap.sourceRev,
      artifactDigestHex: digest,
      seed: 42,
      startSceneId: "cove-main",
    });

    const smokeEv = makeFastSmokeEvidence(digest, "1.0.0");
    expect(() =>
      h.ledger.commitVerifiedRevision({
        projectId: h.project.projectId,
        attemptId: "att-bypass",
        commandId: cmd.commandId,
        expectedRevision: 0,
        expectedCasVersion: 0,
        expectedWorkerEpoch: 1,
        sourceRev: snap.sourceRev,
        artifactDigestHex: digest,
        artifactDigestLabel: hexToBase32Digest(digest),
        evidence: smokeEv,
        allowFastTrackSmoke: true,
        sessionSnapshot: {
          formatVersion: 1,
          adapterKind: "mock",
          provider: "test",
          modelId: "test",
          headerJson: "{}",
          entriesJson: "[]",
          activeLeafId: null,
          savedAt: new Date().toISOString(),
        },
        summary: "Attempted v1 smoke bypass",
      }),
    ).toThrow(PromotionGateError);
  });
});
