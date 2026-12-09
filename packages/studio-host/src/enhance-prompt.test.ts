import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { startDirectorArtwork } from "./host/director-artwork.js";
import { initStudioProject, openStudioProject } from "./project-lifecycle.js";
import type { StudioHostOpsContext } from "./host/types.js";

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
  it("routes one planned image through media storage and applies it only to staged copies", async () => {
    const playtest = makeStubPlaytest();
    const projectDir = await makeTempDir("pressmake-director-artwork-");
    const workspace = await makeTempDir("pressmake-director-artwork-candidate-");
    await initStudioProject({
      targetDir: projectDir, name: "Original Art", engineId: "phaser-2d", skeletonId: "blank",
      playtestSuiteVersion: playtest.suiteVersion,
    });
    const opened = await openStudioProject({ projectDir, playtest });
    const manifestPath = "src/assets.manifest.json";
    const directorPath = "assets/director/track.png";
    await mkdir(path.join(workspace, "src"));
    const emptyManifest = await readFile(path.join(projectDir, manifestPath));
    await writeFile(path.join(workspace, manifestPath), emptyManifest);
    const png = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([46, 143, 185, 255]) });
    const generateImage = vi.fn(async () => ({
      outcome: "completed" as const, bytes: png, mediaType: "image/png" as const,
      provider: "art-mock", model: "art-mock",
    }));
    const mediaProviderFactory: NonNullable<StudioHostOpsContext["mediaProviderFactory"]> = () => ({
      providerAccountId: "test-artwork-account", modelName: "art-mock",
      provider: {
        id: "art-mock", displayName: "ArtMock", kind: "local-library", guaranteesIdempotencyKeyDedup: true,
        async isAvailable() { return true; },
        generateImage,
      },
    });
    const constraints = DesignConstraintsSchema.parse({
      ...JSON.parse(await readFile(path.join(projectDir, "design-constraints.json"), "utf8")),
      creatorRequest: "原创海滨卡丁车",
      directorSpec: { assetPlan: [{ id: "track", kind: "image", role: "circuit backdrop", targetPath: directorPath, fallback: "Procedural coastline" }] },
    });
    const arm = new AbortController();
    const artwork = startDirectorArtwork({
      host: { mediaProviderFactory } as StudioHostOpsContext,
      ctx: { ...opened, projectSessionId: "test-artwork-session" },
      constraints, turnToken: "test-artwork", signal: arm.signal,
    });
    const extraPath = "assets/director/sky.png";
    const extraArtwork = startDirectorArtwork({
      host: { mediaProviderFactory } as StudioHostOpsContext,
      ctx: { ...opened, projectSessionId: "test-artwork-session" },
      constraints: DesignConstraintsSchema.parse({
        ...constraints,
        directorSpec: { assetPlan: [{ id: "sky", kind: "image", role: "sky", targetPath: extraPath, fallback: "Flat sky" }] },
      }),
      turnToken: "test-artwork", signal: arm.signal,
    });
    try {
      expect(artwork?.guidance).toContain(directorPath);
      await vi.waitFor(async () => {
        await Promise.all([artwork?.apply(workspace), extraArtwork?.apply(workspace)]);
        expect(await readFile(path.join(workspace, directorPath))).toEqual(Buffer.from(png));
        expect(await readFile(path.join(workspace, extraPath))).toEqual(Buffer.from(png));
      });
      expect(generateImage).toHaveBeenCalledTimes(2);
      expect(JSON.parse(await readFile(path.join(workspace, manifestPath), "utf8")).slots).toEqual(expect.arrayContaining([
        expect.objectContaining({ adoptedPath: directorPath, provenance: expect.objectContaining({ source: "generated" }) }),
        expect.objectContaining({ adoptedPath: extraPath }),
      ]));
      await expect(readFile(path.join(projectDir, directorPath))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      artwork?.close();
      extraArtwork?.close();
      await artwork?.bridge.close();
      await extraArtwork?.bridge.close();
      opened.ledger.close();
    }
  });

  it.each([
    ["3D 第一人称修钟，墙上贴着卡丁车海报，使用 $playable-ad-9x16", "other", "custom-3d-runtime", "unified"],
    ["3D 海底摄影，明确不要水翼竞速", "other", "custom-3d-runtime", "legacy"],
    ["制作原创3D卡丁车竞速，漂移加速后完成一圈", "kart-racing", "street-racer-3d", "unified"],
    ["制作原创 3D 海滨卡丁车竞速，有车手，单圈计时不要车队", "kart-racing", "street-racer-3d", "unified"],
  ] as const)("uses actual player intent before scaffolding %s", async (prompt, gameplay, archetypeId, toolSurface) => {
    const projectDir = await makeTempDir("pressmake-prepared-original-");
    const expandedPrompt = "让玩家早早完成一次有反馈的互动。保留开场镜头、光照、操作和结果。";
    let textRuns = 0;
    let editingPrompt = "";
    let editingSystemPrompt = "";
    const host = new StudioHost({
      playtest: makeStubPlaytest(),
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(req) {
          if (req.mode !== "text") {
            editingPrompt = req.userPrompt;
            editingSystemPrompt = req.systemPrompt;
            throw new Error("Inspected the resumed brief");
          }
          textRuns++;
          expect(req.systemPrompt).toContain("before a runtime is selected");
          expect(req.userPrompt).not.toContain("Engine: three-3d");
          return {
            attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
            finalText: JSON.stringify({
              expandedPrompt,
              direction: {
                title: "原创试玩", dimension: "3d", gameplay, playerAction: "perform primary action",
                outcome: "see the result", requirements: [], references: [],
                directorSpec: {
                  openingShot: "Frame the control and the subject",
                  paletteAndLighting: "Crisp cel shading and clear daylight",
                  extraModelNotes: ["This must not invalidate the classification"],
                  assetPlan: [
                    { id: "main", kind: "image", role: "Backdrop", path: "assets/hero.png", fallback: "Procedural backdrop" },
                    { id: "bad", kind: "image", role: "Reject an invalid path", targetPath: "../x.png" },
                  ],
                },
              },
            }),
            snapshot: makeMockSnapshot(), inputTokens: 1, outputTokens: 1, costUsd: 0,
            provider: "mock", modelId: "director",
          };
        },
        async cancel() {}, async awaitSettled() {}, async restore() {},
        async exportSnapshot() { return makeMockSnapshot(); },
      }),
    });
    hosts.push(host);
    const prepared = await host.enhancePrompt({ prompt, scope: "prepare-original" });
    const request = {
      targetDir: projectDir, name: "原创试玩", engineId: "three-3d" as const, skeletonId: "blank",
      initialPrompt: prompt, preparationId: prepared.preparationId!, autoBootstrapV1: false,
    };
    await expect(host.createProject({ ...request, initialPrompt: "other input" })).rejects.toThrow(/不匹配/);
    const created = await host.createProject(request);
    expect(created.project).toMatchObject({ archetypeId, preparedOriginal: true });
    if (gameplay === "other") expect(created.project.sceneAuditPolicy?.briefFidelity?.requiresVisibleDriver).toBeFalsy();
    if (prompt.includes("海滨卡丁车")) {
      expect(created.project.sceneAuditPolicy?.briefFidelity).toMatchObject({
        worldTheme: "coastal", requiresVisibleDriver: true, requiresCohesiveFleet: false,
      });
    }
    expect(created.constraints).toMatchObject({ creatorRequest: prompt, firstPlayablePrompt: expandedPrompt });
    expect(created.constraints?.directorSpec?.assetPlan?.map(item => item.id)).toEqual(["main"]);
    expect((await host.createProject(request)).project.projectId).toBe(created.project.projectId);
    await host.closeProject();
    const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
    await expect(host.submitAgentTurn({
      projectId: reopened.project.projectId, projectSessionId: reopened.projectSessionId,
      expectedRevision: 0, expectedCasVersion: reopened.pointers.casVersion, prompt,
    }, { toolSurface })).resolves.toMatchObject({ committed: false, errorMessage: "Inspected the resumed brief" });
    expect(editingPrompt).toContain(expandedPrompt);
    if (prompt.includes("$playable-ad-9x16")) {
      expect(editingSystemPrompt).toContain("### $playable-ad-9x16");
    }
    if (toolSurface === "legacy") {
      expect(editingSystemPrompt).toContain('pressmake_play_session (action: "open")');
      expect(editingSystemPrompt).not.toContain('pressmake_verify (action: "play_session"');
    } else {
      expect(editingSystemPrompt).toContain('pressmake_verify (action: "play_session", sessionAction: "open")');
      expect(editingSystemPrompt).not.toContain("pressmake_play_session");
    }
    expect(textRuns).toBe(1);
  });

  it("rejects clearly when codingSessionFactory is not configured", async () => {
    const host = new StudioHost({ playtest: makeStubPlaytest() });
    hosts.push(host);
    await expect(host.enhancePrompt({ prompt: "做一个像素风网球游戏" })).rejects.toThrow(/未配置 AI 引擎/);
  });

  it("enhances prompts without an active project (New Project Modal flow), infers lookPreset/worldTheme, strips outer fence, and preserves >12k chars", async () => {
    const capturedRuns: Array<{ project: ProjectMeta; workspaceDir: string; req: CodingRunRequest }> = [];
    let completed = true;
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
              disposition: completed ? "settled" : "failed",
              settled: completed,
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
    expect(firstRun.req.systemPrompt).not.toContain("FIRST PLAYABLE SCOPE");
    // Temp workspace directory must be cleaned up after completion
    expect(existsSync(firstRun.workspaceDir)).toBe(false);

    // 2. Cartoon kart circuit cue (no engineId supplied -> defaults to three-3d, infers cartoon-circuit)
    const kartRes = await host.enhancePrompt({
      prompt: "做一个3D卡通卡丁车赛道漂移游戏，不要海边",
      scope: "first-playable",
    });
    expect(kartRes.enhancedPrompt).toBe(hugeEnhancedBody);
    const secondRun = capturedRuns[1]!;
    expect(secondRun.project.engineId).toBe("three-3d");
    expect(secondRun.project.worldTheme).toBe("cartoon-circuit");
    expect(secondRun.req.userPrompt).toContain("Detected World Theme: cartoon-circuit");
    expect(secondRun.req.systemPrompt).toContain("KART FIRST PLAYABLE");
    expect(secondRun.req.systemPrompt).toContain("drift → charge → exit boost");
    expect(secondRun.req.userPrompt).toContain("不要海边");

    completed = false;
    await expect(host.enhancePrompt({ prompt: "做个卡丁车小游戏", scope: "first-playable" }))
      .rejects.toThrow(/扩写未完整结束/);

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

  it("R5-A: verifies deterministic targetDir on disk inside lifecycle lock (opens complete project across restart without duplicating, pauses on half-finished/mismatched/unverifiable dirs, and preserves v0/v1 state)", async () => {
    const playtest = makeStubPlaytest();
    const prompt = "做一个在雨夜屋顶跳跃躲避激光的 2D 跑酷游戏";
    const expandedPrompt = "雨夜屋顶 2D 跑酷首版方案：一跳即过激光陷阱并有清晰失败重试闭环。";

    const makeHostWithDirector = () => {
      let prepareRuns = 0;
      let agentRuns = 0;
      let seenEditingPrompt = "";
      const host = new StudioHost({
        playtest,
        codingSessionFactory: () => ({
          adapterKind: "mock",
          async run(req) {
            if (req.mode === "text") {
              prepareRuns += 1;
              return {
                attemptId: req.attemptId,
                disposition: "settled",
                settled: true,
                cancelled: false,
                finalText: JSON.stringify({
                  expandedPrompt,
                  direction: {
                    title: "雨夜屋顶跑酷",
                    dimension: "2d",
                    gameplay: "platformer",
                    playerAction: "跳跃越过屋顶激光",
                    outcome: "到达终点或碰激光重开",
                    requirements: [],
                    references: [],
                    directorSpec: {
                      openingShot: "霓虹雨夜屋顶横版镜头",
                      paletteAndLighting: "深蓝雨夜与高对比霓虹橙激光",
                    },
                  },
                }),
                snapshot: makeMockSnapshot(),
                inputTokens: 10,
                outputTokens: 20,
                costUsd: 0,
                provider: "mock",
                modelId: "mock-director",
              };
            }
            agentRuns += 1;
            seenEditingPrompt = req.userPrompt;
            throw new Error("Stop after verifying resumed firstPlayablePrompt");
          },
          async cancel() {},
          async awaitSettled() {},
          async restore() {},
          async exportSnapshot() {
            return makeMockSnapshot();
          },
        }),
      });
      hosts.push(host);
      return {
        host,
        getPrepareRuns: () => prepareRuns,
        getAgentRuns: () => agentRuns,
        getSeenEditingPrompt: () => seenEditingPrompt,
      };
    };

    const first = makeHostWithDirector();
    const status1 = await first.host.getHostStatus();
    expect(status1.hostInstanceId).toBeTruthy();

    // 1. Prepare and create deterministic project (simulated lost response afterwards)
    const prepared = await first.host.enhancePrompt({ prompt, scope: "prepare-original" });
    expect(prepared.engineId).toBe("phaser-2d");
    expect(prepared.preparationId).toBeTruthy();

    const baseRoot = await makeTempDir("pressmake-r5a-disk-recovery-");
    const targetDir = path.join(baseRoot, `game-${prepared.preparationId}`);
    const createReq = {
      targetDir,
      name: "雨夜屋顶跑酷",
      engineId: "phaser-2d" as const,
      skeletonId: "blank",
      initialPrompt: prompt,
      preparationId: prepared.preparationId!,
      autoBootstrapV1: false,
    };

    const created = await first.host.createProject(createReq);
    expect(created.project.preparedOriginal).toBe(true);
    expect(created.project.engineId).toBe("phaser-2d");
    expect(created.constraints?.creatorRequest).toBe(prompt);
    expect(created.constraints?.firstPlayablePrompt).toBe(expandedPrompt);
    expect(created.pointers.previewRev).toBeNull();
    const unusedDir = path.join(baseRoot, "verify-only");
    await expect(first.host.createProject({ ...createReq, targetDir: unusedDir })).rejects
      .toMatchObject({ code: "PREPARED_PROJECT_MISSING" });
    expect(existsSync(unusedDir)).toBe(false);

    // Retry while ANOTHER project is active on same host -> opens existing complete project cleanly without duplicating!
    const otherDir = path.join(baseRoot, "other-project");
    await first.host.createProject({
      targetDir: otherDir,
      name: "Other",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    const recoveredSameHost = await first.host.createProject(createReq);
    expect(recoveredSameHost.project.projectId).toBe(created.project.projectId);
    expect(recoveredSameHost.workspaceDir).toBe(created.workspaceDir);
    await first.host.closeProject();

    // 2. Simulate full Host restart (brand-new StudioHost instance, empty preparedIdeas cache, distinct hostInstanceId!)
    const restarted = makeHostWithDirector();
    const status2 = await restarted.host.getHostStatus();
    expect(status2.hostInstanceId).not.toBe(status1.hostInstanceId);

    // Restore from sealed constraints even if the live working copy has a local edit.
    const constraintsPath = path.join(targetDir, "design-constraints.json");
    const originalConstraints = await readFile(constraintsPath, "utf8");
    await writeFile(constraintsPath, JSON.stringify({
      ...JSON.parse(originalConstraints),
      creatorRequest: "Unsealed local edit",
      firstPlayablePrompt: "Unsealed local plan",
    }));
    const recoveredAfterRestart = await restarted.host.createProject({
      ...createReq,
      preparedRecovery: { verifyOnly: true, projectId: created.project.projectId },
    });
    expect(recoveredAfterRestart.project.projectId).toBe(created.project.projectId);
    expect(recoveredAfterRestart.project.preparedOriginal).toBe(true);
    expect(recoveredAfterRestart.pointers.previewRev).toBeNull();
    expect(recoveredAfterRestart.constraints).toMatchObject({
      creatorRequest: prompt, firstPlayablePrompt: expandedPrompt,
    });
    await writeFile(constraintsPath, originalConstraints);

    // Resuming v0 first turn uses sealed firstPlayablePrompt without re-preparing!
    await expect(
      restarted.host.submitAgentTurn({
        projectId: recoveredAfterRestart.project.projectId,
        projectSessionId: recoveredAfterRestart.projectSessionId,
        expectedRevision: 0,
        expectedCasVersion: recoveredAfterRestart.pointers.casVersion,
        prompt,
      }),
    ).resolves.toMatchObject({ committed: false, errorMessage: "Stop after verifying resumed firstPlayablePrompt" });
    expect(restarted.getSeenEditingPrompt()).toContain(expandedPrompt);
    expect(restarted.getPrepareRuns()).toBe(0);
    expect(restarted.getAgentRuns()).toBe(1);

    // Strict mismatch checks MUST reject without overwriting
    await expect(
      restarted.host.createProject({ ...createReq, engineId: "three-3d" }),
    ).rejects.toMatchObject({ code: "PREPARED_PROJECT_MISMATCH" });
    await expect(
      restarted.host.createProject({ ...createReq, initialPrompt: "完全不同的另一个创意" }),
    ).rejects.toMatchObject({ code: "PREPARED_PROJECT_MISMATCH" });
    await expect(restarted.host.createProject({
      ...createReq, preparedRecovery: { verifyOnly: true, projectId: "another-project" },
    })).rejects.toMatchObject({ code: "PREPARED_PROJECT_MISMATCH" });

    // 3. Confirmed absent directory on restarted host (empty cache) -> explicit PREPARATION_EXPIRED!
    const absentDir = path.join(baseRoot, `game-absent-${prepared.preparationId}`);
    await expect(
      restarted.host.createProject({ ...createReq, targetDir: absentDir }),
    ).rejects.toMatchObject({ code: "PREPARATION_EXPIRED" });
    expect(existsSync(absentDir)).toBe(false);

    // 4. Half-finished directory (.pressmake exists without project.json / ledger.sqlite) -> explicit PREPARED_PROJECT_INCOMPLETE!
    const halfDir = path.join(baseRoot, `game-half-${prepared.preparationId}`);
    await mkdir(path.join(halfDir, ".pressmake"), { recursive: true });
    await writeFile(path.join(halfDir, ".pressmake", "partial.tmp"), "incomplete", "utf8");
    await expect(
      restarted.host.createProject({ ...createReq, targetDir: halfDir }),
    ).rejects.toMatchObject({ code: "PREPARED_PROJECT_INCOMPLETE" });
    // Partial directory is preserved intact (never blindly overwritten or deleted)
    expect(existsSync(path.join(halfDir, ".pressmake", "partial.tmp"))).toBe(true);
    expect(existsSync(path.join(halfDir, ".pressmake", "project.json"))).toBe(false);

    // 5. Non-empty non-project directory -> explicit PREPARED_PROJECT_INCOMPLETE!
    const strayDir = path.join(baseRoot, `game-stray-${prepared.preparationId}`);
    await mkdir(strayDir, { recursive: true });
    await writeFile(path.join(strayDir, "stray.txt"), "user data", "utf8");
    await expect(
      restarted.host.createProject({ ...createReq, targetDir: strayDir }),
    ).rejects.toMatchObject({ code: "PREPARED_PROJECT_INCOMPLETE" });
    expect(existsSync(path.join(strayDir, "stray.txt"))).toBe(true);

    const corruptDir = path.join(baseRoot, "corrupt-ledger");
    const corruptMeta = path.join(corruptDir, ".pressmake");
    await mkdir(corruptMeta, { recursive: true });
    await writeFile(path.join(corruptMeta, "project.json"), await readFile(path.join(targetDir, ".pressmake", "project.json")));
    await writeFile(path.join(corruptMeta, "ledger.sqlite"), "not sqlite");
    await expect(restarted.host.createProject({ ...createReq, targetDir: corruptDir }))
      .rejects.toMatchObject({ code: "PREPARED_PROJECT_INCOMPLETE" });
    expect((await restarted.host.getProjectState()).projectSessionId).toBe(recoveredAfterRestart.projectSessionId);
    expect(await readFile(path.join(corruptMeta, "ledger.sqlite"), "utf8")).toBe("not sqlite");
  });
});
