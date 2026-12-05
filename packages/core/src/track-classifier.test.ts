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
  DEFAULT_MAX_CONSECUTIVE_FAST_TWEAKS,
  DEFAULT_MAX_CUMULATIVE_FAST_FILES,
  LocalCasStore,
  LocalLedger,
  PromotionGateError,
  TurnOrchestrator,
  buildSystemPrompt,
  classifyTurnTrack,
  encodePngRgba,
  type PlaytestExecutor,
} from "./index.js";

describe("classifyTurnTrack", () => {
  it("requires full verification for editable documents with unknown behavior dependencies", () => {
    expect(classifyTurnTrack({ hasPlayableParent: true, parentPassedFullGate: true,
      prompt: "Change the color", requestedTrack: "fast_tweak",
      changedSourceFiles: ["src/editable-document.json"] }).track).toBe("full_gate");
  });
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
        changedSourceFiles: ["src/config.json", "src/scene.css"],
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
        changedSourceFiles: ["src/a.css", "src/b.css", "src/c.css", "src/d.css"],
      }).track,
    ).toBe("full_gate");

    // <=3 changed files stays fast_tweak
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        prompt: "Adjust sky color and lighting",
        changedSourceFiles: ["src/a.css", "src/b.css", "src/c.css"],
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

  it("enforces hard eligibility and drift caps BEFORE honoring explicit requestedTrack=fast_tweak", () => {
    expect(DEFAULT_MAX_CONSECUTIVE_FAST_TWEAKS).toBe(5);
    expect(DEFAULT_MAX_CUMULATIVE_FAST_FILES).toBe(6);

    expect(classifyTurnTrack({
      ...verifiedParentBase,
      requestedTrack: "fast_tweak",
      prompt: "Rewrite the collision system",
      changedSourceFiles: ["src/style.css"],
    }).track).toBe("full_gate");

    for (const requestedTrack of ["auto", "fast_tweak"] as const) {
      expect(classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack,
        prompt: "Increase movement speed slightly",
        changedSourceFiles: ["src/main.ts"],
      }).track).toBe("full_gate");
    }

    // changedProbes forces full_gate even when fast_tweak explicitly requested
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        changedProbes: true,
      }).track,
    ).toBe("full_gate");

    // >3 changed files forces full_gate even when fast_tweak explicitly requested
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        changedSourceFiles: ["src/a.css", "src/b.css", "src/c.css", "src/d.css"],
      }).track,
    ).toBe("full_gate");

    // consecutiveFastTweaks >= 5 forces full_gate even when fast_tweak explicitly requested
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        consecutiveFastTweaks: 5,
      }).track,
    ).toBe("full_gate");
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        consecutiveFastTweaks: 4,
      }).track,
    ).toBe("fast_tweak");

    // cumulativeChangedFiles > 6 forces full_gate even when fast_tweak explicitly requested
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        cumulativeChangedFiles: ["src/1.css", "src/2.css", "src/3.css", "src/4.css", "src/5.css", "src/6.css", "src/7.css"],
      }).track,
    ).toBe("full_gate");
    expect(
      classifyTurnTrack({
        ...verifiedParentBase,
        requestedTrack: "fast_tweak",
        cumulativeChangedFiles: ["src/1.css", "src/2.css", "src/3.css", "src/4.css", "src/5.css", "src/6.css"],
      }).track,
    ).toBe("fast_tweak");

    // Core gameplay logic rewrites escalate even when prompt also mentions "速度" / "speed"
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        requestedTrack: "auto",
        prompt: "修改核心玩法逻辑和计分规则，顺便提高移动速度",
        changedSourceFiles: ["src/main.ts"],
      }).track,
    ).toBe("full_gate");
    expect(
      classifyTurnTrack({
        hasPlayableParent: true,
        parentPassedFullGate: true,
        requestedTrack: "auto",
        prompt: "Change core gameplay rules and collision logic while adjusting speed",
        changedSourceFiles: ["src/main.ts"],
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

  function makeFullEvidence(
    artifactDigestHex: string,
    suiteVersion = "1.0.0",
    profile?: PlaytestProfile,
  ): PlaytestEvidence {
    const extraAssertions = [
      ...(profile?.experienceProbe
        ? [
            {
              id: "representative_action_replayed",
              viewportId: "desktop" as const,
              name: "Experience probe",
              mandatory: true,
              passed: true,
              screenshotPath: "frames/desktop.png",
            },
            {
              id: "representative_action_replayed",
              viewportId: "mobile" as const,
              name: "Experience probe",
              mandatory: true,
              passed: true,
              screenshotPath: "frames/mobile.png",
            },
          ]
        : []),
      ...(profile?.regressionProbes?.length
        ? [
            {
              id: "regression_probes_replayed",
              viewportId: "desktop" as const,
              name: "Regression probes",
              mandatory: true,
              passed: true,
              screenshotPath: "frames/desktop.png",
            },
            {
              id: "regression_probes_replayed",
              viewportId: "mobile" as const,
              name: "Regression probes",
              mandatory: true,
              passed: true,
              screenshotPath: "frames/mobile.png",
            },
          ]
        : []),
    ];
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
        ...extraAssertions,
      ],
      contactSheetPaths: ["frames/desktop.png", "frames/mobile.png"],
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 4200,
      ...(profile?.experienceProbe ? { experienceProbe: profile.experienceProbe } : {}),
      ...(profile?.regressionProbes?.length ? { regressionProbes: [...profile.regressionProbes] } : {}),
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
          id: "fast_smoke_render",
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
    await writeFile(path.join(workspaceDir, "src", "style.css"), ":root { --hue: 20deg; }\n", "utf8");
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
        const css = await readFile(path.join(stagingDir, "src", "style.css"), "utf8");
        const html = `<!doctype html><style>${css}</style><script>${code}</script>`;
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
    let customSessionEdit: ((workspaceDir: string, count: number) => Promise<void>) | undefined;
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
        if (customSessionEdit) {
          await customSessionEdit(req.workspaceDir, editCounter);
        } else {
          await writeFile(
            path.join(req.workspaceDir, "src", "style.css"),
            `:root { --hue: ${editCounter}deg; }\n`,
            "utf8",
          );
          for (let i = 1; i < filesToTouch; i++) {
            await writeFile(
              path.join(req.workspaceDir, "src", `${extraFileNamePrefix}-${i}.css`),
              `:root { --extra-${i}: ${editCounter}; }\n`,
              "utf8",
            );
          }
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
    let failNextFullPlaytest = false;
    let onPlaytestRun: ((params: Parameters<PlaytestExecutor["run"]>[0]) => Promise<void> | void) | undefined;
    let extraFileNamePrefix = "extra";
    const playtest: PlaytestExecutor = {
      suiteVersion: "1.0.0",
      async run(params) {
        recordedPlaytestCalls.push({
          fastSmoke: params.fastSmoke,
          digest: params.artifact.artifactDigestHex,
        });
        await onPlaytestRun?.(params);
        if (!params.fastSmoke && failNextFullPlaytest) {
          failNextFullPlaytest = false;
          const ev = makeFullEvidence(params.artifact.artifactDigestHex, "1.0.0");
          return {
            ...ev,
            promotable: false,
            verificationLevel: "failed",
            assertions: ev.assertions.map((a, idx) =>
              idx === 0 ? { ...a, passed: false, message: "Mobile input failed in full ship check" } : a,
            ),
          };
        }
        if (!params.fastSmoke) return makeFullEvidence(params.artifact.artifactDigestHex, "1.0.0", params.profile);
        const smoke = makeFastSmokeEvidence(params.artifact.artifactDigestHex, "1.0.0");
        const frame = path.join(params.evidenceOutputDir, smoke.contactSheetPaths[0]!);
        await mkdir(path.dirname(frame), { recursive: true });
        const image = encodePngRgba({ width: 1280, height: 720, rgba: Buffer.alloc(1280 * 720 * 4, 255) });
        await writeFile(frame, image);
        const relative = path.relative(store.storeRoot, frame).split(path.sep).join("/");
        return {
          ...smoke,
          contactSheetPaths: [relative],
          assertions: smoke.assertions.map((a) => ({ ...a, screenshotPath: relative, screenshotSha256Hex: sha256Hex(image) })),
        };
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

    const baseCmd = (id: string) => {
      const now = Date.now();
      return {
        commandId: id,
        projectId: project.projectId,
        workerEpoch: 1,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 3_600_000).toISOString(),
      };
    };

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
      setExtraFileNamePrefix: (prefix: string) => {
        extraFileNamePrefix = prefix;
      },
      setFailNextFullPlaytest: (fail: boolean) => {
        failNextFullPlaytest = fail;
      },
      setOnPlaytestRun: (fn: typeof onPlaytestRun) => {
        onPlaytestRun = fn;
      },
      setCustomSessionEdit: (fn: typeof customSessionEdit) => {
        customSessionEdit = fn;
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

  it("enforces consecutive fast-tweak drift cap (5) and cumulative changed-files drift cap (6) end-to-end", async () => {
    const h = await setupHarness();
    const v1 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-drift-v1"),
      kind: "create",
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: "Create initial boat game",
    });
    expect(v1.committed).toBe(true);
    expect(h.ledger.getFastTrackDriftStatus(h.project.projectId, 1)).toMatchObject({
      hasVerifiedAncestor: true,
      lastFullRevision: 1,
      consecutiveFastTweaks: 0,
    });

    // 5 consecutive fast tweaks (v2..v6) all succeed on fast_tweak
    for (let i = 1; i <= 5; i++) {
      const res = await h.orchestrator.execute({
        ...h.baseCmd(`cmd-drift-fast-${i}`),
        kind: "edit",
        expectedRevision: i,
        expectedCasVersion: i,
        prompt: `Adjust sky color brightness step ${i}`,
        verificationTrack: "fast_tweak",
      });
      expect(res.committed, `step ${i}`).toBe(true);
      expect(res.verificationTrack, `step ${i}`).toBe("fast_tweak");
      expect(h.ledger.getFastTrackDriftStatus(h.project.projectId, i + 1)).toMatchObject({
        hasVerifiedAncestor: true,
        lastFullRevision: 1,
        consecutiveFastTweaks: i,
      });
    }

    // 6th consecutive tweak (v7) MUST escalate to full_gate even with explicit verificationTrack="fast_tweak"!
    const v7 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-drift-v7"),
      kind: "edit",
      expectedRevision: 6,
      expectedCasVersion: 6,
      prompt: "Adjust HUD text color",
      verificationTrack: "fast_tweak",
    });
    expect(v7.committed).toBe(true);
    expect(v7.verificationTrack).toBe("full_gate");
    expect(v7.needsFullShipCheck).toBe(false);
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);
    expect(h.ledger.getFastTrackDriftStatus(h.project.projectId, 7)).toMatchObject({
      hasVerifiedAncestor: true,
      lastFullRevision: 7,
      consecutiveFastTweaks: 0,
    });

    // Cumulative file drift > 6 across 3 turns (each <=3 files) escalates to full_gate on turn 3
    h.setFilesToTouch(3);
    h.setExtraFileNamePrefix("batchA");
    const v8 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-cum-v8"),
      kind: "edit",
      expectedRevision: 7,
      expectedCasVersion: 7,
      prompt: "Tweak sky palette A",
      verificationTrack: "fast_tweak",
    });
    expect(v8.verificationTrack).toBe("fast_tweak"); // 3 cumulative files

    h.setExtraFileNamePrefix("batchB");
    const v9 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-cum-v9"),
      kind: "edit",
      expectedRevision: 8,
      expectedCasVersion: 8,
      prompt: "Tweak sky palette B",
      verificationTrack: "fast_tweak",
    });
    expect(v9.verificationTrack).toBe("fast_tweak"); // 5 cumulative files (main + batchA-1,2 + batchB-1,2)

    h.setExtraFileNamePrefix("batchC");
    const v10 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-cum-v10"),
      kind: "edit",
      expectedRevision: 9,
      expectedCasVersion: 9,
      prompt: "Tweak sky palette C",
      verificationTrack: "fast_tweak",
    });
    expect(v10.verificationTrack).toBe("full_gate"); // 7 cumulative files > 6!
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);
  });

  it("durably persists failed full ship checks, enforces publish guard, verifies sealed artifact before skip, and respects AbortSignal", async () => {
    const h = await setupHarness();
    const v1 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-ship-v1"),
      kind: "create",
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: "Create boat game",
    });
    expect(v1.committed).toBe(true);

    // v2 fast tweak (boot_smoke_only)
    const v2 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-ship-v2"),
      kind: "edit",
      expectedRevision: 1,
      expectedCasVersion: 1,
      prompt: "Warm up sky lighting",
    });
    expect(v2.committed).toBe(true);
    expect(v2.verificationTrack).toBe("fast_tweak");

    // Official publish refuses boot_smoke_only without explicit preview flag
    expect(() => h.ledger.publishVerifiedRevision(h.project.projectId, 2)).toThrow(PromotionGateError);

    // AbortSignal triggered after playtest.run must prevent SQLite mutation
    const abortCtrl = new AbortController();
    h.setOnPlaytestRun(() => {
      abortCtrl.abort();
    });
    await expect(
      h.orchestrator.runFullShipVerification({ signal: abortCtrl.signal }),
    ).rejects.toThrow(/cancelled/i);
    h.setOnPlaytestRun(undefined);
    const revAfterAbort = h.ledger.getRevision(h.project.projectId, 2)!;
    expect(revAfterAbort.evidenceId).toBe(v2.revision!.evidenceId);
    expect(revAfterAbort.needsFullShipCheck).toBe(true);

    // Failed full ship verification durably updates revision to failed evidence
    h.setFailNextFullPlaytest(true);
    const failedShip = await h.orchestrator.runFullShipVerification();
    expect(failedShip.promotable).toBe(false);
    expect(failedShip.evidence.verificationLevel).toBe("failed");
    expect(failedShip.revision.verificationTrack).toBe("full_gate");
    expect(failedShip.revision.needsFullShipCheck).toBe(true);
    const persistedAfterFail = h.ledger.getRevision(h.project.projectId, 2)!;
    expect(persistedAfterFail.evidenceId).toBe(failedShip.evidence.evidenceId);
    expect(h.ledger.getEvidence(persistedAfterFail.evidenceId)?.verificationLevel).toBe("failed");
    expect(h.ledger.getEvidence(persistedAfterFail.evidenceId)?.promotable).toBe(false);

    // Failed ship check blocks even allowPreviewPublish=true and blocks fast_tweak on top of v2!
    expect(() =>
      h.ledger.publishVerifiedRevision(h.project.projectId, 2, { allowPreviewPublish: true }),
    ).toThrow(PromotionGateError);
    expect(h.ledger.getFastTrackDriftStatus(h.project.projectId, 2).hasVerifiedAncestor).toBe(false);

    // Re-running full ship check when passing upgrades v2 cleanly and unlocks official publish
    const passedShip = await h.orchestrator.runFullShipVerification();
    expect(passedShip.promotable).toBe(true);
    expect(passedShip.revision.needsFullShipCheck).toBe(false);
    expect(h.ledger.publishVerifiedRevision(h.project.projectId, 2).publishedRev).toBe(2);

    // Corrupting the cached artifact AND backing blobs causes skipIfAlreadyVerified to fail closed
    const v2Digest = passedShip.revision.artifactDigestHex;
    const artifactDir = path.join(h.store.artifactsDir, v2Digest);
    await writeFile(path.join(artifactDir, "files", "index.html"), "CORRUPTED", "utf8");
    await rm(path.join(h.store.storeRoot, "blobs"), { recursive: true, force: true });
    await expect(
      h.orchestrator.runFullShipVerification({ skipIfAlreadyVerified: true }),
    ).rejects.toThrow();
  });

  it("aligns buildSystemPrompt tool references when toolSurface=unified while preserving legacy default", () => {
    const threeBlank: ProjectMeta = {
      projectId: "proj-unified",
      name: "Unified 3D",
      engineId: "three-3d",
      skeletonId: "blank",
      archetypeId: "custom-3d-runtime",
      servingProfile: "standard-static",
      createdAt: "2026-12-04T08:00:00.000Z",
    };
    const unified3d = buildSystemPrompt(threeBlank, "## Constraints", [], { toolSurface: "unified" });
    expect(unified3d).toContain('pressmake_verify (action: "playtest_candidate")');
    expect(unified3d).toContain('pressmake_asset (action: "generate_3d_model")');
    expect(unified3d).toContain('pressmake_asset (action: "process_3d_actor")');
    expect(unified3d).toContain('pressmake_asset (action: "materialize_art_kit")');
    expect(unified3d).not.toContain("pressmake_playtest_candidate");
    expect(unified3d).not.toContain("pressmake_generate_3d_model");
    expect(unified3d).not.toContain("pressmake_process_3d_actor");
    expect(unified3d).not.toContain("pressmake_materialize_art_kit");

    const phaser2d: ProjectMeta = {
      ...threeBlank,
      engineId: "phaser-2d",
      archetypeId: "custom-2d-runtime",
    };
    const unified2d = buildSystemPrompt(phaser2d, "## Constraints", [], { toolSurface: "unified" });
    expect(unified2d).toContain('pressmake_asset (action: "process_image")');
    expect(unified2d).toContain('pressmake_audio (action: "sfx")');
    expect(unified2d).not.toContain("pressmake_image_process");
    expect(unified2d).not.toContain("pressmake_generate_sfx");
  });

  it("forces full_gate when design-constraints probes change and blocks DB commitVerifiedRevision beyond drift limits", async () => {
    const h = await setupHarness();
    const baseDesign = {
      schemaVersion: 1,
      gameTitle: "Dual Track Demo",
      engineId: "phaser-2d",
      coreFantasy: "Sail fast",
      coreLoop: "Steer through rings",
      keyChoices: ["Boost vs turn"],
      lockedRules: [],
      visualDirection: {
        palette: ["#0ea5e9", "#f4a261"],
        camera: "Top-down",
        readabilityHierarchy: ["Boat", "Rings"],
        uiSafeZones: "Top bar",
      },
      audioDirection: { mood: "Sunny" },
      experienceProbe: {
        action: "Press Space to boost",
        expected: "Boat speeds up",
        desktop: [{ type: "key", code: "Space", holdMs: 100 }],
        mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }],
      },
    };
    const wsDir = path.join(tempDirs.at(-1)!, "workspace");
    await writeFile(path.join(wsDir, "design-constraints.json"), JSON.stringify(baseDesign, null, 2), "utf8");

    const v1 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-probe-v1"),
      kind: "create",
      expectedRevision: 0,
      expectedCasVersion: 0,
      prompt: "Create boat game",
    });
    expect(v1.committed).toBe(true);

    // Mutate experienceProbe while requesting fast_tweak -> MUST force full_gate!
    h.setCustomSessionEdit(async (workDir, count) => {
      await writeFile(path.join(workDir, "src", "main.ts"), `export const color = 'probe-${count}';\n`, "utf8");
      await writeFile(
        path.join(workDir, "design-constraints.json"),
        JSON.stringify(
          {
            ...baseDesign,
            experienceProbe: {
              ...baseDesign.experienceProbe,
              action: "Hold ArrowRight to steer hard",
            },
          },
          null,
          2,
        ),
        "utf8",
      );
    });
    const v2 = await h.orchestrator.execute({
      ...h.baseCmd("cmd-probe-v2"),
      kind: "edit",
      expectedRevision: 1,
      expectedCasVersion: 1,
      prompt: "Adjust sky color",
      verificationTrack: "fast_tweak",
    });
    expect(v2.committed).toBe(true);
    expect(v2.verificationTrack).toBe("full_gate");
    expect(h.recordedPlaytestCalls.at(-1)?.fastSmoke).toBe(false);

    // Reach five cumulative files, then add two more in a direct DB commit without a caller count.
    h.setCustomSessionEdit(undefined);
    h.setFilesToTouch(3);
    for (let revision = 2; revision <= 3; revision++) {
      h.setExtraFileNamePrefix(`drift-${revision}`);
      const fast = await h.orchestrator.execute({
        ...h.baseCmd(`cmd-probe-drift-${revision}`),
        kind: "edit",
        expectedRevision: revision,
        expectedCasVersion: revision,
        prompt: "Adjust sky color",
        verificationTrack: "fast_tweak",
      });
      expect(fast.verificationTrack).toBe("fast_tweak");
    }
    await writeFile(path.join(wsDir, "src", "last-a.css"), ":root {}\n");
    await writeFile(path.join(wsDir, "src", "last-b.css"), ":root {}\n");
    const cmdBypass = {
      ...h.baseCmd("cmd-cum-bypass"),
      kind: "edit" as const,
      expectedRevision: 4,
      expectedCasVersion: 4,
      prompt: "Tweak color",
    };
    h.ledger.beginAttempt(cmdBypass, "att-cum-bypass");
    const snap = await h.store.snapshotSource(wsDir);
    const digest = "e".repeat(64);
    h.ledger.recordAttemptBuildCandidate({
      projectId: h.project.projectId,
      attemptId: "att-cum-bypass",
      expectedWorkerEpoch: 1,
      sourceRev: snap.sourceRev,
      artifactDigestHex: digest,
      seed: 42,
      startSceneId: "cove-main",
    });
    expect(() =>
      h.ledger.commitVerifiedRevision({
        projectId: h.project.projectId,
        attemptId: "att-cum-bypass",
        commandId: cmdBypass.commandId,
        expectedRevision: 4,
        expectedCasVersion: 4,
        expectedWorkerEpoch: 1,
        sourceRev: snap.sourceRev,
        artifactDigestHex: digest,
        artifactDigestLabel: hexToBase32Digest(digest),
        evidence: makeFastSmokeEvidence(digest, "1.0.0"),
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
        summary: "Bypass attempt over cumulative file drift cap",
      }),
    ).toThrow(/changed source file budget/);
  });
});
