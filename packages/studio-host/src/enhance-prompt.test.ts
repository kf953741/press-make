import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DesignConstraintsSchema,
  PlaytestEvidenceSchema,
  formatDirectorSpecPromptBlock,
  type CodingRunRequest,
  type CodingSession,
  type DirectorSpec,
  type PlaytestProfile,
  type ProjectMeta,
  type SessionSnapshot,
} from "@pressmake/protocol";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { StudioHost, type StudioCandidatePlaytestResult } from "./host.js";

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
    modelId: "mock-director",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}

function makeStubPlaytest(): PlaytestExecutor {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([40, 180, 255, 255]) });
  return {
    suiteVersion: "2.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-enhance-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "2.0.0",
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
            screenshotPath: frameFor(vp.id),
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 18,
        createdAt: new Date().toISOString(),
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

describe("StudioHost.enhancePrompt & Plan Mode directorSpec wiring", () => {
  it("rejects clearly when codingSessionFactory is not configured", async () => {
    const host = new StudioHost({ playtest: makeStubPlaytest() });
    hosts.push(host);
    await expect(host.enhancePrompt({ prompt: "做一个像素风网球游戏" })).rejects.toThrow(/未配置 AI 引擎/);
  });

  it("enhances prompts without an active project (New Project Modal flow), infers lookPreset/worldTheme, strips outer fence, and preserves >12k chars", async () => {
    const capturedRuns: Array<{ project: ProjectMeta; workspaceDir: string; req: CodingRunRequest }> = [];
    const hugeEnhancedBody = [
      "# 导演级制作规格：像素微缩 3D 网球场",
      "## 首帧镜头与活世界开场",
      "开场 2 秒呈现 3/4 俯视微缩球场切面，背景火车缓缓驶过。",
      "## 详细场景与手感参数",
      "细节规格：" + "微缩像素球场灯光与物理手感参数表。\n".repeat(800).trim(),
    ].join("\n\n");
    expect(hugeEnhancedBody.length).toBeGreaterThan(12_000);

    const host = new StudioHost({
      playtest: makeStubPlaytest(),
      codingSessionFactory: ({ project, workspaceDir }) => {
        const session: CodingSession = {
          adapterKind: "mock",
          async run(req, onEvent) {
            capturedRuns.push({ project, workspaceDir, req });
            // Verify the isolated staging workspace exists during the call and uses isolated pure-text mode
            expect(existsSync(req.workspaceDir)).toBe(true);
            expect(req.mode).toBe("text");
            onEvent?.({
              type: "assistant_delta",
              attemptId: req.attemptId,
              text: "# 首帧镜头",
              timestamp: new Date().toISOString(),
            });
            onEvent?.({
              type: "assistant_delta",
              attemptId: req.attemptId,
              text: "\n像素微缩网球场",
              timestamp: new Date().toISOString(),
            });
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: `\`\`\`markdown\n${hugeEnhancedBody}\n\`\`\``,
              inputTokens: 420,
              outputTokens: 3800,
              costUsd: 0.0125,
              provider: "openai",
              modelId: "gpt-5",
              snapshot: makeMockSnapshot(),
            };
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

    // 1. Pixel diorama 3D cue -> infers pixel-diorama-3d AND emits enhance_prompt_delta streaming events
    const streamedDeltas: Array<{ requestId: string; delta: string; totalChars: number }> = [];
    const unsubscribe = host.subscribe((seqEv) => {
      if (seqEv.event.type === "enhance_prompt_delta") {
        streamedDeltas.push({
          requestId: seqEv.event.requestId,
          delta: seqEv.event.delta,
          totalChars: seqEv.event.totalChars,
        });
      }
    });
    const dioramaRes = await host.enhancePrompt({
      prompt: "做一个像素微缩 3D 网球竞技场，带娃娃屋切面看台",
      requestId: "req-stream-1",
      engineId: "three-3d",
      projectName: "Pixel Court",
    });
    unsubscribe();
    expect(streamedDeltas).toEqual([
      { requestId: "req-stream-1", delta: "# 首帧镜头", totalChars: 6 },
      { requestId: "req-stream-1", delta: "\n像素微缩网球场", totalChars: 14 },
    ]);
    expect(dioramaRes.originalPrompt).toBe("做一个像素微缩 3D 网球竞技场，带娃娃屋切面看台");
    expect(dioramaRes.enhancedPrompt).toBe(hugeEnhancedBody);
    expect(dioramaRes.enhancedPrompt.length).toBeGreaterThan(12_000);
    expect(dioramaRes.enhancedPrompt.startsWith("```")).toBe(false);
    expect(dioramaRes.provider).toBe("openai");
    expect(dioramaRes.modelId).toBe("gpt-5");
    expect(dioramaRes.inputTokens).toBe(420);
    expect(dioramaRes.outputTokens).toBe(3800);
    expect(dioramaRes.costUsd).toBe(0.0125);

    expect(capturedRuns).toHaveLength(1);
    const firstRun = capturedRuns[0]!;
    expect(firstRun.project.lookPreset).toBe("pixel-diorama-3d");
    expect(firstRun.req.userPrompt).toContain("Bound Look Preset: pixel-diorama-3d");
    expect(firstRun.req.userPrompt).toContain("Project Name: Pixel Court");
    expect(firstRun.req.systemPrompt).toContain("NO ARTIFICIAL LENGTH LIMIT");
    // Temp workspace directory must be cleaned up after completion
    expect(existsSync(firstRun.workspaceDir)).toBe(false);

    // 2. Cartoon kart circuit cue (no engineId supplied -> defaults to three-3d, infers cartoon-circuit)
    const kartRes = await host.enhancePrompt({
      prompt: "做一个3D卡通卡丁车赛道漂移游戏，不要海边",
    });
    expect(kartRes.enhancedPrompt).toBe(hugeEnhancedBody);
    const secondRun = capturedRuns[1]!;
    expect(secondRun.project.engineId).toBe("three-3d");
    expect(secondRun.project.worldTheme).toBe("cartoon-circuit");
    expect(secondRun.req.userPrompt).toContain("Detected World Theme: cartoon-circuit");

    // 3. AbortSignal cancellation works cleanly
    const ac = new AbortController();
    ac.abort();
    await expect(
      host.enhancePrompt({ prompt: "Cancel me" }, { signal: ac.signal }),
    ).rejects.toThrow();
  });

  it("injects active project artDirection/lookPreset/worldTheme/summary without mutating CAS, ledger, or workspace, and keeps New Project Modal isolated", async () => {
    const projectDir = await makeTempDir("pm-enhance-active-");
    const capturedRuns: Array<{ project: ProjectMeta; req: CodingRunRequest }> = [];

    const host = new StudioHost({
      playtest: makeStubPlaytest(),
      codingSessionFactory: ({ project }) => {
        const session: CodingSession = {
          adapterKind: "mock",
          async run(req) {
            capturedRuns.push({ project, req });
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: `Expanded for ${project.name}: ${"A".repeat(11_000)}`,
              inputTokens: 150,
              outputTokens: 2200,
              costUsd: 0.008,
              provider: "anthropic",
              modelId: "claude-sonnet-4-5",
              snapshot: makeMockSnapshot(),
            };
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

    // Also verify createProject accepts an arbitrarily long (>10k) initialPrompt with no artificial 8000 cap
    const longInitialPrompt = "做一个3D卡通卡丁车漂移游戏，不要海边。" + "赛道地标细节。".repeat(1500);
    expect(longInitialPrompt.length).toBeGreaterThan(10_000);
    const created = await host.createProject({
      targetDir: projectDir,
      name: "Kart Star",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: longInitialPrompt,
      autoBootstrapV1: false,
    });

    // Apply a sealed Art Direction via updateArtDirection so sealed constraints carry artDirection
    await host.updateArtDirection({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: created.pointers.previewRev ?? 0,
      expectedCasVersion: created.pointers.casVersion,
      artDirection: {
        presetId: "custom",
        stylePrompt: "Crisp warm cel-shaded anime circuit with painted alpine clouds",
        paletteHex: ["#38BDF8", "#FACC15", "#F97316"],
        lighting: "High sun warm key light with cobalt shadow bounce",
        cameraStyle: "Low 3/4 dynamic chase cam",
        avoidList: ["muddy black shadows"],
      },
    });
    const before = await host.getProjectState();
    const beforeConstraintsText = await readFile(
      path.join(projectDir, "design-constraints.json"),
      "utf8",
    );

    // Call enhancePrompt WITH active project binding
    const enhanced = await host.enhancePrompt({
      prompt: "加入加速弯道与终点烟花拱门",
      projectId: before.project.projectId,
      projectSessionId: before.projectSessionId,
    });
    expect(enhanced.enhancedPrompt.length).toBeGreaterThan(10_500);
    expect(capturedRuns).toHaveLength(1);
    const projectRun = capturedRuns[0]!;
    expect(projectRun.project.engineId).toBe("three-3d");
    expect(projectRun.req.userPrompt).toContain("Project Name: Kart Star");
    expect(projectRun.req.userPrompt).toContain("Bound Look Preset: stylized-cel");
    expect(projectRun.req.userPrompt).toContain("Detected World Theme: cartoon-circuit");
    expect(projectRun.req.userPrompt).toContain("Crisp warm cel-shaded anime circuit");
    expect(projectRun.req.userPrompt).toContain("Current Project Context:");
    expect(projectRun.req.userPrompt).toContain("Core Fantasy:");

    // Verify ZERO mutation of CAS, SQLite ledger, revisions, or workspace files
    const after = await host.getProjectState();
    expect(after.pointers.casVersion).toBe(before.pointers.casVersion);
    expect(after.pointers.previewRev).toBe(before.pointers.previewRev);
    expect(after.revisions).toHaveLength(before.revisions.length);
    const afterConstraintsText = await readFile(
      path.join(projectDir, "design-constraints.json"),
      "utf8",
    );
    expect(afterConstraintsText).toBe(beforeConstraintsText);

    // Call enhancePrompt WITHOUT projectId/projectSessionId while Kart Star is open (New Project Modal)
    // Must NOT leak Kart Star's art direction or core fantasy!
    await host.enhancePrompt({
      prompt: "3D pixel-art diorama of a medieval bakery",
      engineId: "three-3d",
      projectName: "Voxel Bakery",
    });
    const modalRun = capturedRuns[1]!;
    expect(modalRun.req.userPrompt).toContain("Project Name: Voxel Bakery");
    expect(modalRun.req.userPrompt).toContain("Bound Look Preset: pixel-diorama-3d");
    expect(modalRun.req.userPrompt).not.toContain("Crisp warm cel-shaded anime circuit");
    expect(modalRun.req.userPrompt).not.toContain("Kart Star");
  });

  it("wires directorSpec through submitPlanTurn -> approvedPlanContext -> submitAgentTurn and appends verificationChecklist to candidate reviewContext", async () => {
    const projectDir = await makeTempDir("pm-plan-director-spec-");
    let planSystemPrompt = "";
    let executeUserPrompt = "";
    let candidateReviewContext: StudioCandidatePlaytestResult["reviewContext"];

    const directorSpec: DirectorSpec = {
      openingShot:
        "Low 3/4 rear chase behind the vermilion drift kart on a sunlit hilltop viaduct, red tram crossing mid-ground bridge, snow-capped peak on horizon, crisp portrait crop for 9:16 mobile.",
      paletteAndLighting:
        "Sky #6EC6FF -> #E9F7FF, warm sunlit key #FFF1CC, luminous cobalt shadows #3A5BA0, cel-shaded 3-step ramp with crisp ink outlines.",
      landmarksAndLife: [
        "Animated red viaduct tram crossing every 14 seconds",
        "Rotating wooden hilltop windmill with fluttering pennant bunting",
        "Cheering spectator bleachers along the hairpin chicane",
      ],
      distinctSilhouettes: [
        "Hero: open-cockpit vermilion kart with visible chibi driver, white visor helmet, and billowing gold scarf seen from behind",
        "Rival A: wide teal twin-spoiler bruiser kart",
        "Rival B: sleek lemon open-wheel needle racer",
      ],
      feelAndSecondaryMotion:
        "Top speed 34 u/s, drift slip 0.24 rad, 3-tier mini-turbo charges at 0.7s / 1.6s / 2.8s, body roll 11 deg, scarf spring lag, FOV +7 deg on boost.",
      moduleContract:
        "Single shared surface-physics table in src/game/surfaces.ts driving traction, skidmarks, tire smoke, and WebAudio tire screech via ContactBus.",
      verificationChecklist: [
        "Driver helmet clears rollbar cleanly with zero clipping in rear chase camera",
        "Viaduct archway clearance >= 3.2x kart height during jump boost",
        "Lap counter increments strictly once per full closed circuit loop",
      ],
    };

    const host = new StudioHost({
      playtest: makeStubPlaytest(),
      codingSessionFactory: ({ playtestCandidate }) => {
        const session: CodingSession = {
          adapterKind: "mock",
          async run(req) {
            if (req.mode === "plan") {
              planSystemPrompt = req.systemPrompt;
              return {
                attemptId: req.attemptId,
                disposition: "settled",
                settled: true,
                cancelled: false,
                finalText: "已制定完整导演级规划方案。",
                plan: {
                  planId: "temp-plan-id",
                  title: "Hilltop Viaduct Drift Circuit",
                  summary: "Build the complete sunlit viaduct kart racer following the Director Production Spec.",
                  directorSpec,
                  steps: [
                    { id: "s1", title: "Lock Director Spec & Surfaces", detail: "Persist directorSpec in design-constraints.json and create surfaces.ts." },
                    { id: "s2", title: "Build Track, Landmarks & Hero", detail: "Assemble viaduct, moving tram, hero kart with scarf inertia, and 2 distinct rivals." },
                  ],
                  prompt: req.userPrompt,
                  baseSourceRev: req.baseSourceRev ?? "0".repeat(64),
                  baseRevision: req.baseRevision ?? 0,
                  createdAt: new Date().toISOString(),
                },
                inputTokens: 200,
                outputTokens: 600,
                costUsd: 0.005,
                provider: "mock",
                modelId: "mock-planner",
                snapshot: makeMockSnapshot(),
              };
            }

            executeUserPrompt = req.userPrompt;

            // Persist directorSpec into candidate workspace's design-constraints.json and invoke candidate playtest
            const constraintsPath = path.join(req.workspaceDir, "design-constraints.json");
            const parsedConstraints = DesignConstraintsSchema.parse(
              JSON.parse(await readFile(constraintsPath, "utf8")),
            );
            await writeFile(
              constraintsPath,
              JSON.stringify({ ...parsedConstraints, directorSpec }, null, 2),
              "utf8",
            );

            if (playtestCandidate) {
              const candidateRes = await playtestCandidate({ candidateWorkspaceDir: req.workspaceDir });
              candidateReviewContext = candidateRes.reviewContext;
            }

            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "Done",
              inputTokens: 300,
              outputTokens: 900,
              costUsd: 0.01,
              provider: "mock",
              modelId: "mock-builder",
              snapshot: makeMockSnapshot(),
            };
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

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Viaduct Drift",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });

    // 1. Submit a Plan Mode turn with a >12,000-character prompt (verifies lifted SubmitPlanTurnRequestSchema cap!)
    const longPlanPrompt = "规划一个山顶高架桥漂移赛车玩法升级。" + "细节要求与物理参数。".repeat(1400);
    expect(longPlanPrompt.length).toBeGreaterThan(12_000);
    const planRes = await host.submitPlanTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: created.pointers.previewRev ?? 0,
      expectedCasVersion: created.pointers.casVersion,
      prompt: longPlanPrompt,
    });

    expect(planRes.ok).toBe(true);
    expect(planRes.plan?.directorSpec).toEqual(directorSpec);
    expect(planSystemPrompt).toContain("directorSpec");
    expect(planSystemPrompt).toContain("openingShot");
    expect(planSystemPrompt).toContain("verificationChecklist");
    expect(planSystemPrompt).toContain("NO artificial low word/character limit");

    // 2. Approve and execute the plan via submitAgentTurn
    await host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: created.pointers.previewRev ?? 0,
      expectedCasVersion: created.pointers.casVersion,
      prompt: longPlanPrompt,
      approvedPlanId: planRes.plan!.planId,
      maxAiRepairRounds: 0,
    });

    // Full approved Director Spec block MUST be forwarded verbatim into execution turn's approvedPlanContext
    const expectedBlock = formatDirectorSpecPromptBlock(directorSpec);
    expect(expectedBlock).toContain("[Director Production Specification — MUST HONOR]");
    expect(executeUserPrompt).toContain(expectedBlock);
    expect(executeUserPrompt).toContain(directorSpec.openingShot!);
    expect(executeUserPrompt).toContain(directorSpec.moduleContract!);
    expect(executeUserPrompt).toContain("Animated red viaduct tram crossing every 14 seconds");

    // Candidate playtest reviewContext.briefFidelityChecklist MUST include every game-specific verificationChecklist entry!
    const checklist = candidateReviewContext?.briefFidelityChecklist ?? [];
    expect(checklist.some((line) => line.includes("Driver helmet clears rollbar cleanly"))).toBe(true);
    expect(checklist.some((line) => line.includes("Viaduct archway clearance >= 3.2x kart height"))).toBe(true);
    expect(checklist.some((line) => line.includes("Lap counter increments strictly once per full closed circuit loop"))).toBe(true);
  });
});
