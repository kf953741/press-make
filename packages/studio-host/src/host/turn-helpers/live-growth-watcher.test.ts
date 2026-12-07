import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  encodePngRgba,
  generateProceduralGlbBuffer,
  LocalCasStore,
  synthesizeProceduralWavBuffer,
  type PlaytestExecutor,
} from "@pressmake/core";
import {
  LiveGrowthEventSchema,
  PlaytestEvidenceSchema,
  type CodingRunRequest,
  type LiveGrowthEvent,
  type RuntimeEvent,
  type SessionSnapshot,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { MAX_IN_TURN_CANDIDATES, StudioHost, type SequencedStudioEvent } from "../../host.js";
import { classifyLiveGrowthChange, LiveGrowthWatcher } from "./live-growth-watcher.js";
import { LiveGrowthMedia } from "./live-growth-media.js";
import { buildCandidateInspectionOp } from "./candidate-build.js";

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
    modelId: "mock-lg",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
}

function makePassingPlaytestExecutor(): PlaytestExecutor {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([40, 180, 250, 255]) });
  return {
    suiteVersion: "2.0.0",
    async run(params) {
      await mkdir(params.evidenceOutputDir, { recursive: true });
      const rel = (abs: string) =>
        params.evidenceBaseDir
          ? path.relative(path.resolve(params.evidenceBaseDir), path.resolve(abs)).split(path.sep).join("/")
          : abs;
      const pathsByVp = new Map<string, string>();
      for (const vp of params.profile.viewports) {
        const abs = path.join(params.evidenceOutputDir, `${vp.id}.png`);
        await writeFile(abs, png1x1);
        pathsByVp.set(vp.id, rel(abs));
      }
      const traceAbs = path.join(params.evidenceOutputDir, "trace.json");
      await writeFile(traceAbs, "{}");
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-lg-${Math.random().toString(36).slice(2, 8)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "2.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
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
            screenshotPath: pathsByVp.get(vp.id)!,
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => pathsByVp.get(vp.id)!),
        tracePath: rel(traceAbs),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 10,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

function makeToolFinishedEvent(attemptId: string, toolName = "write_file"): RuntimeEvent {
  return {
    type: "tool_finished",
    attemptId,
    callId: `call-${Math.random().toString(36).slice(2, 8)}`,
    toolName,
    ok: true,
    durationMs: 12,
    timestamp: new Date().toISOString(),
  };
}

async function waitForCondition<T>(
  predicate: () => T | undefined,
  timeoutMs = 15_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

afterEach(async () => {
  while (hosts.length > 0) {
    await hosts.pop()!.closeProject().catch(() => {});
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("classifyLiveGrowthChange", () => {
  it("classifies milestones without presenting compiled files as verified gameplay", () => {
    expect(
      classifyLiveGrowthChange({
        expectedRevision: 0,
        milestoneIndex: 1,
        changedFiles: ["assets/models/hero.glb", "src/main.ts"],
      }),
    ).toEqual({
      stageKind: "graybox",
      badgeLabel: "✨ 新画面可查看 · 亮屏骨架",
      milestoneLabel: "亮屏骨架",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 0,
        milestoneIndex: 2,
        changedFiles: ["assets/models/hero.glb", "assets/sprites/ui.png"],
      }),
    ).toEqual({
      stageKind: "model3d",
      badgeLabel: "✨ 新 3D 模型已生成 · 可查看",
      milestoneLabel: "3D 模型",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 1,
        milestoneIndex: 1,
        changedFiles: ["assets/sprites/hero.png"],
      }),
    ).toEqual({
      stageKind: "model3d",
      badgeLabel: "✨ 新贴图已生成 · 可查看",
      milestoneLabel: "美术素材",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 1,
        milestoneIndex: 2,
        changedFiles: ["src/vfx/arc-slash.vfx.json"],
      }),
    ).toEqual({
      stageKind: "vfx_audio",
      badgeLabel: "✨ 新特效已生成 · 可查看",
      milestoneLabel: "特效配方",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 1,
        milestoneIndex: 2,
        changedFiles: ["assets/audio/boss_bgm.mp3"],
      }),
    ).toEqual({
      stageKind: "vfx_audio",
      badgeLabel: "✨ 音频已生成 · 可试听",
      milestoneLabel: "音频素材",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 1,
        milestoneIndex: 2,
        changedFiles: ["assets/audio/jump_sfx.wav"],
      }),
    ).toEqual({
      stageKind: "vfx_audio",
      badgeLabel: "✨ 音频已生成 · 可试听",
      milestoneLabel: "音频素材",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 0,
        milestoneIndex: 2,
        changedFiles: ["src/main.ts"],
      }),
    ).toEqual({
      stageKind: "gameplay",
      badgeLabel: "✨ 新画面可查看 · 核心玩法",
      milestoneLabel: "核心玩法",
    });

    expect(
      classifyLiveGrowthChange({
        expectedRevision: 1,
        milestoneIndex: 1,
        changedFiles: ["src/main.ts"],
      }),
    ).toEqual({
      stageKind: "update",
      badgeLabel: "✨ 新画面可查看 · 增量更新",
      milestoneLabel: "增量更新",
    });
  });
});

describe("LiveGrowthWatcher & StudioHost integration", () => {
  it("rejects a mixed-generation explicit play session snapshot before the engine sees it", async () => {
    const workspaceDir = await makeTempDir("pm-lg-changed-workspace-");
    const staging = await makeTempDir("pm-lg-changed-candidate-");
    const source = path.join(workspaceDir, "game.js");
    await writeFile(source, "export const value = 1;");
    const store = new LocalCasStore(path.join(staging, "cas"));
    const fingerprint = store.computeSourceDigest.bind(store);
    let sourceReads = 0;
    vi.spyOn(store, "computeSourceDigest").mockImplementation(async (dir, signal) => {
      if (dir === workspaceDir && ++sourceReads === 2) await writeFile(source, "export const value = 2;");
      return fingerprint(dir, signal);
    });
    const prepareCandidateWorkspace = vi.fn();
    const result = await buildCandidateInspectionOp({
      store,
      engine: { prepareCandidateWorkspace } as unknown as ConstructorParameters<typeof LiveGrowthWatcher>[0]["ctx"]["engine"],
    }, workspaceDir, staging);
    expect(result).toEqual({ errors: ["Workspace changed while preparing the preview snapshot"] });
    expect(prepareCandidateWorkspace).not.toHaveBeenCalled();
    expect(existsSync(path.join(staging, "work"))).toBe(false);
  });

  it("bounds immutable media and drains readers after the turn is fenced", async () => {
    const store = new LiveGrowthMedia("media-attempt");
    const bytes = Buffer.from("first media");
    const first = store.retain("first.wav", bytes, sha256Hex(bytes))!;
    const lease = store.acquire("first.wav", first)!;
    for (let i = 0; i < 13; i++) store.retain(`${i}.wav`, bytes, sha256Hex(bytes));
    expect(store.acquire("0.wav", first)).toBeNull();
    expect(store.acquire("first.wav", { ...first, attemptId: "other" })).toBeNull();
    expect(lease.bytes).toEqual(bytes);
    let drained = false;
    const closed = store.close().then(() => { drained = true; });
    expect(lease.isActive()).toBe(false);
    expect(store.acquire("first.wav", first)).toBeNull();
    await Promise.resolve();
    expect(drained).toBe(false);
    lease.release();
    await closed;
    expect(drained).toBe(true);
  });

  it("probes valid edits, preserves last-known-good across broken multi-file edits, emits all bubble types, and supports turnToken media reads", async () => {
    const projectDir = await makeTempDir("pm-lg-create-");
    const turnToken = "live-growth-turn-1";
    const events: SequencedStudioEvent[] = [];
    const liveEvents = (): LiveGrowthEvent[] =>
      events
        .map((e) => e.event)
        .filter(
          (ev): ev is LiveGrowthEvent =>
            ev.type === "live_preview_building" ||
            ev.type === "live_preview_updated" ||
            ev.type === "live_growth_bubble",
        );

    let stepLatchResolve: (() => void) | null = null;
    const waitForStepRelease = (signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        stepLatchResolve = resolve;
        if (signal?.aborted) {
          resolve();
          return;
        }
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    let sessionWorkspaceDir = "";
    let emitRuntimeEvent: ((ev: RuntimeEvent) => void) | undefined;
    let currentAttemptId = "";
    let playtestFn:
      | ((opts?: { candidateWorkspaceDir?: string }) => Promise<unknown>)
      | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => {
      readyResolve = r;
    });

    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      codingSessionFactory: ({ playtestCandidate }) => {
        playtestFn = playtestCandidate;
        return {
          adapterKind: "mock",
          async run(req: CodingRunRequest, onEvent?: (ev: RuntimeEvent) => void) {
            sessionWorkspaceDir = req.workspaceDir;
            emitRuntimeEvent = onEvent;
            currentAttemptId = req.attemptId;
            readyResolve();
            await waitForStepRelease(req.signal);
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "Built playable game progressively.",
              inputTokens: 120,
              outputTokens: 60,
              costUsd: 0,
              provider: "mock",
              modelId: "mock-lg",
              snapshot: makeMockSnapshot(),
            };
          },
          async cancel() {
            stepLatchResolve?.();
          },
          async awaitSettled() {},
          async exportSnapshot() {
            return makeMockSnapshot();
          },
          async restore() {},
        };
      },
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Live Growth Demo",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    const snap = await host.getProjectState();
    const canonicalMainBefore = await readFile(path.join(projectDir, "src", "main.ts"), "utf8");
    const tmpDirsBefore = (await readdir(os.tmpdir())).filter((n) => n.startsWith("pm-live-growth-"));

    host.subscribe((ev) => events.push(ev));

    const turnPromise = host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: 0,
      expectedCasVersion: snap.pointers.casVersion,
      prompt: "Make a sunlit adventure",
      turnToken,
    });
    await readyPromise;

    // 1. Write first valid edit -> graybox live_preview_updated
    const mainPath = path.join(sessionWorkspaceDir, "src", "main.ts");
    const origMain = await readFile(mainPath, "utf8");
    const edit1 = `${origMain}\nexport const __liveGrowthStep = "step-1-graybox";\n`;
    const writeFinished = makeToolFinishedEvent(currentAttemptId);
    if (writeFinished.type !== "tool_finished") throw new Error("Expected write fixture");
    emitRuntimeEvent?.({ ...writeFinished, type: "tool_started" });
    await writeFile(mainPath, edit1, "utf8");
    // The intermediate tree can already compile, but the multi-file write has not finished.
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(liveEvents().filter((event) => event.type === "live_preview_updated")).toHaveLength(0);
    emitRuntimeEvent?.(writeFinished);

    const updated1 = await waitForCondition(() =>
      liveEvents().find(
        (ev): ev is Extract<LiveGrowthEvent, { type: "live_preview_updated" }> =>
          ev.type === "live_preview_updated" && ev.milestoneIndex === 1,
      ),
    );
    expect(LiveGrowthEventSchema.parse(updated1)).toEqual(updated1);
    expect(updated1.stageKind).toBe("graybox");
    expect(updated1.badgeLabel).toBe("✨ 新画面可查看 · 亮屏骨架");
    expect(updated1.milestoneLabel).toBe("亮屏骨架");
    expect(updated1.muteByDefault).toBe(true);
    expect(updated1.changedFiles).toContain("src/main.ts");
    expect(updated1.buildTiming).toMatchObject({
      sourceRev: expect.stringMatching(/^[0-9a-f]{64}$/), cacheHit: false,
      materializeDurationMs: expect.any(Number), bundleDurationMs: expect.any(Number),
    });

    // Mount candidate #1 via explicit candidateId AND verify default latest works when candidateId is omitted
    const draft1 = await host.startDraftPreview({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedBaseRevision: 0,
      expectedBaseCasVersion: snap.pointers.casVersion,
      frameAncestorsOrigin: "pressmake://workbench",
      candidateId: updated1.candidateId,
    });
    expect(draft1.superseded).toBeUndefined();
    if (draft1.superseded) throw new Error("Expected draft1");
    expect((await fetch(`${draft1.baseUrl}/`)).status).toBe(200);

    const draftDefault = await host.startDraftPreview({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedBaseRevision: 0,
      expectedBaseCasVersion: snap.pointers.casVersion,
      frameAncestorsOrigin: "pressmake://workbench",
    });
    expect(draftDefault.superseded).toBeUndefined();
    if (draftDefault.superseded) throw new Error("Expected default draft");
    expect(draftDefault.candidateId).toBe(updated1.candidateId);

    // Canonical workspace MUST remain 100% untouched mid-turn
    expect(await readFile(path.join(projectDir, "src", "main.ts"), "utf8")).toBe(canonicalMainBefore);

    // 2. Write a broken syntax edit -> emits non-alarming editing_in_progress while keeping candidate #1 servable!
    await writeFile(mainPath, `${origMain}\nexport const broken = (((;\n`, "utf8");
    emitRuntimeEvent?.(makeToolFinishedEvent(currentAttemptId));

    const editingInProgress = await waitForCondition(() =>
      liveEvents().find(
        (ev): ev is Extract<LiveGrowthEvent, { type: "live_preview_building" }> =>
          ev.type === "live_preview_building" && ev.probeState === "editing_in_progress",
      ),
    );
    expect(editingInProgress.message).toBe("正在编写多文件改动...");
    expect(editingInProgress.keepingLastGood).toBe(true);

    // Previous good candidate #1 MUST still be mountable & servable!
    const stillGood = await host.startDraftPreview({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedBaseRevision: 0,
      expectedBaseCasVersion: snap.pointers.casVersion,
      frameAncestorsOrigin: "pressmake://workbench",
      candidateId: updated1.candidateId,
    });
    expect(stillGood.superseded).toBeUndefined();
    if (!stillGood.superseded) {
      expect((await fetch(`${stillGood.baseUrl}/`)).status).toBe(200);
    }

    // 3. Write newly generated assets into attemptWork (small PNG, oversized PNG, GLB, VFX recipe, small SFX, large BGM)
    await mkdir(path.join(sessionWorkspaceDir, "assets", "sprites"), { recursive: true });
    await mkdir(path.join(sessionWorkspaceDir, "assets", "models"), { recursive: true });
    await mkdir(path.join(sessionWorkspaceDir, "assets", "audio"), { recursive: true });
    await mkdir(path.join(sessionWorkspaceDir, "src", "vfx"), { recursive: true });

    const smallPng = encodePngRgba({ width: 8, height: 8, rgba: new Uint8Array(8 * 8 * 4).fill(200) });
    await writeFile(path.join(sessionWorkspaceDir, "assets", "sprites", "hero.png"), smallPng);

    // Oversized incompressible PNG (> 220 KB) -> bubble must omit thumbnailDataUrl
    const bigRgba = new Uint8Array(randomBytes(300 * 300 * 4));
    const bigPng = encodePngRgba({ width: 300, height: 300, rgba: bigRgba });
    expect(bigPng.byteLength).toBeGreaterThan(220 * 1024);
    await writeFile(path.join(sessionWorkspaceDir, "assets", "sprites", "backdrop.png"), bigPng);

    const glbBuf = generateProceduralGlbBuffer({ preset: "crystal", seed: 7 }).glbBuffer;
    await writeFile(path.join(sessionWorkspaceDir, "assets", "models", "hero.glb"), glbBuf);

    await writeFile(
      path.join(sessionWorkspaceDir, "src", "vfx", "arc-slash.vfx.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "arc-slash",
        name: "Arcane Slash",
        surfaceMode: "daylight",
        palette: ["#1e1b4b", "#8b5cf6", "#e0e7ff"],
        paths: [],
        layers: [
          {
            id: "l1",
            name: "ring",
            type: "mesh",
            prim: "ring",
            grad: [{ t: 0, c: "#8b5cf6" }, { t: 1, c: "#e0e7ff" }],
          },
        ],
      }),
      "utf8",
    );

    const smallSfx = synthesizeProceduralWavBuffer({ preset: "jump", durationSec: 0.25, seed: 1 });
    expect(smallSfx.wavBuffer.byteLength).toBeLessThanOrEqual(384 * 1024);
    await writeFile(path.join(sessionWorkspaceDir, "assets", "audio", "jump.wav"), smallSfx.wavBuffer);

    const largeBgm = synthesizeProceduralWavBuffer({ preset: "bgm_chiptune", durationSec: 5.5, seed: 2 });
    expect(largeBgm.wavBuffer.byteLength).toBeGreaterThan(384 * 1024);
    await writeFile(path.join(sessionWorkspaceDir, "assets", "audio", "battle_bgm.wav"), largeBgm.wavBuffer);

    // Fix src/main.ts so milestone 2 compiles cleanly
    await writeFile(mainPath, `${origMain}\nexport const __liveGrowthStep = "step-2-assets";\n`, "utf8");
    emitRuntimeEvent?.(makeToolFinishedEvent(currentAttemptId));

    const bubbles = await waitForCondition(() => {
      const list = liveEvents().filter(
        (ev): ev is Extract<LiveGrowthEvent, { type: "live_growth_bubble" }> =>
          ev.type === "live_growth_bubble",
      );
      return list.length >= 6 ? list : undefined;
    });

    const byPath = new Map(bubbles.map((b) => [b.bubble.relPath, b.bubble]));
    const smallImgBubble = byPath.get("assets/sprites/hero.png");
    expect(smallImgBubble?.kind).toBe("image");
    expect(smallImgBubble?.thumbnailDataUrl).toMatch(/^data:image\/png;base64,/);

    const bigImgBubble = byPath.get("assets/sprites/backdrop.png");
    expect(bigImgBubble?.kind).toBe("image");
    expect(bigImgBubble?.thumbnailDataUrl).toBeUndefined();

    const glbBubble = byPath.get("assets/models/hero.glb");
    expect(glbBubble?.kind).toBe("model3d");
    expect(glbBubble?.model3dSummary?.triangles).toBeGreaterThan(0);
    expect(glbBubble?.model3dSummary?.meshes).toBeGreaterThan(0);
    expect(glbBubble?.model3dSummary?.bytes).toBe(glbBuf.byteLength);

    const vfxBubble = byPath.get("src/vfx/arc-slash.vfx.json");
    expect(vfxBubble?.kind).toBe("vfx");
    expect(vfxBubble?.vfxSummary?.recipeId).toBe("arc-slash");
    expect(vfxBubble?.vfxSummary?.surfaceMode).toBe("daylight");
    expect(vfxBubble?.vfxSummary?.layerCount).toBe(1);
    expect(vfxBubble?.vfxSummary?.palette).toContain("#8b5cf6");

    const sfxBubble = byPath.get("assets/audio/jump.wav");
    expect(sfxBubble?.kind).toBe("audio_sfx");
    expect(sfxBubble?.audioDataUrl).toBeUndefined();
    expect(sfxBubble?.mediaRef).toBeDefined();
    expect(sfxBubble?.durationSec).toBeGreaterThan(0);

    const bgmBubble = byPath.get("assets/audio/battle_bgm.wav");
    expect(bgmBubble?.kind).toBe("audio_music");
    expect(bgmBubble?.audioDataUrl).toBeUndefined();

    const bgmRequest = {
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      relPath: "assets/audio/battle_bgm.wav",
      turnToken,
      mediaRef: bgmBubble!.mediaRef!,
    };
    // Even replacement of the working file cannot change the audio the bubble announced.
    const bgmPath = path.join(sessionWorkspaceDir, bgmRequest.relPath);
    const audioTarget = path.join(projectDir, "audio-target.wav");
    await writeFile(audioTarget, smallSfx.wavBuffer);
    await rm(bgmPath);
    await symlink(audioTarget, bgmPath);
    const bgmAsset = await host.readWorkspaceMediaAsset(bgmRequest);
    await expect(host.readWorkspaceMediaAsset({ ...bgmRequest, relPath: "assets/audio/jump.wav" }))
      .rejects.toThrow("这段预览已结束");
    await expect(host.readWorkspaceMediaAsset({ ...bgmRequest, mediaRef: { ...bgmRequest.mediaRef, sha256Hex: "0".repeat(64) } }))
      .rejects.toThrow("这段预览已结束");
    await expect(host.readWorkspaceMediaAsset({ ...bgmRequest, projectSessionId: "33333333-3333-4333-8333-333333333333" }))
      .rejects.toThrow("这段预览已结束");
    await rm(bgmPath);
    await rm(audioTarget);
    await writeFile(bgmPath, largeBgm.wavBuffer);
    expect(bgmAsset.kind).toBe("audio");
    expect(bgmAsset.dataUrl).toMatch(/^data:audio\/wav;base64,/);
    expect(bgmAsset.bytes).toBe(largeBgm.wavBuffer.byteLength);
    expect(bgmAsset.dataUrl).toBe(`data:audio/wav;base64,${largeBgm.wavBuffer.toString("base64")}`);

    const vfxAsset = await host.readWorkspaceMediaAsset({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      relPath: "src/vfx/arc-slash.vfx.json",
      turnToken,
      mediaRef: vfxBubble!.mediaRef!,
    });
    expect(vfxAsset.kind).toBe("vfx");
    expect(vfxAsset.vfxSummary?.recipeId).toBe("arc-slash");
    expect(vfxAsset.vfxSummary?.palette).toContain("#8b5cf6");

    // Wrong turnToken must reject with "这段预览已结束" and NEVER fall back to canonicalWorkspaceDir
    await mkdir(path.join(projectDir, "assets", "audio"), { recursive: true });
    const canonicalFallbackWav = synthesizeProceduralWavBuffer({ preset: "coin", durationSec: 0.2, seed: 99 });
    await writeFile(path.join(projectDir, "assets", "audio", "battle_bgm.wav"), canonicalFallbackWav.wavBuffer);
    await expect(
      host.readWorkspaceMediaAsset({ ...bgmRequest, turnToken: "wrong-turn-token" }),
    ).rejects.toThrow("这段预览已结束");
    // Remove our temporary canonical test fixture before checking uncommitted isolation below
    await rm(path.join(projectDir, "assets", "audio", "battle_bgm.wav"), { force: true });

    // Path traversal must be rejected even with valid turnToken
    await expect(
      host.readWorkspaceMediaAsset({ ...bgmRequest, relPath: "../escape.png" }),
    ).rejects.toThrow("这段预览已结束");

    // Canonical workspace still has none of the uncommitted files!
    expect(existsSync(path.join(projectDir, "assets", "audio", "battle_bgm.wav"))).toBe(false);

    // 4. Invoke playtestCandidate -> emits playtest_screenshot bubble!
    await playtestFn!({ candidateWorkspaceDir: sessionWorkspaceDir });
    const shotBubble = await waitForCondition(() =>
      liveEvents().find(
        (ev): ev is Extract<LiveGrowthEvent, { type: "live_growth_bubble" }> =>
          ev.type === "live_growth_bubble" && ev.bubble.kind === "playtest_screenshot",
      ),
    );
    expect(shotBubble.bubble.thumbnailDataUrl).toMatch(/^data:image\/png;base64,/);

    // Release turn and confirm commit + clean teardown of all candidates & temp dirs
    stepLatchResolve!();
    const res = await turnPromise;
    expect(res.committed).toBe(true);
    const committed = events.find(({ event }) => event.type === "turn_committed");
    expect(committed).toMatchObject({ turnToken, attemptId: currentAttemptId, projectSessionId: created.projectSessionId });
    expect(events.some((e) => e.seq > committed!.seq && e.event.type.startsWith("live_"))).toBe(false);

    // Expired turnToken MUST fail with "这段预览已结束" and NEVER fall back to committed canonicalWorkspaceDir
    expect(existsSync(path.join(projectDir, "assets", "audio", "battle_bgm.wav"))).toBe(true);
    await expect(
      host.readWorkspaceMediaAsset(bgmRequest),
    ).rejects.toThrow("这段预览已结束");

    // Without turnToken, committed canonicalWorkspaceDir asset is still readable normally
    const committedBgm = await host.readWorkspaceMediaAsset({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      relPath: "assets/audio/battle_bgm.wav",
    });
    expect(committedBgm.kind).toBe("audio");
    expect(committedBgm.bytes).toBe(largeBgm.wavBuffer.byteLength);

    await expect(
      host.startDraftPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedBaseRevision: 1,
        expectedBaseCasVersion: (await host.getProjectState()).pointers.casVersion,
        frameAncestorsOrigin: "pressmake://workbench",
        candidateId: updated1.candidateId,
      }),
    ).rejects.toThrow(/不可用/);

    const leakedLiveDirs = (await readdir(os.tmpdir())).filter(
      (n) => n.startsWith("pm-live-growth-") && !tmpDirsBefore.includes(n),
    );
    expect(leakedLiveDirs).toEqual([]);
    await host.closeProject();
    await expect(host.readWorkspaceMediaAsset(bgmRequest)).rejects.toThrow("这段预览已结束");
    const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
    expect(reopened.projectSessionId).not.toBe(created.projectSessionId);
    await expect(host.readWorkspaceMediaAsset({ ...bgmRequest, projectSessionId: reopened.projectSessionId }))
      .rejects.toThrow("这段预览已结束");
  }, 45_000);

  it("retains a bounded ring buffer of 6 candidates for expectedRevision > 0 edit turns and evicts oldest cleanly", async () => {
    const projectDir = await makeTempDir("pm-lg-ring-");
    const turnToken = "live-growth-ring-turn";
    const updatedEvents: Array<Extract<LiveGrowthEvent, { type: "live_preview_updated" }>> = [];

    let releaseTurn!: () => void;
    const waitTurn = new Promise<void>((r) => {
      releaseTurn = r;
    });
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => {
      readyResolve = r;
    });
    let sessionWorkspaceDir = "";
    let emitRuntimeEvent: ((ev: RuntimeEvent) => void) | undefined;
    let attemptId = "";

    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest, onEvent?: (ev: RuntimeEvent) => void) {
          sessionWorkspaceDir = req.workspaceDir;
          emitRuntimeEvent = onEvent;
          attemptId = req.attemptId;
          readyResolve();
          await waitTurn;
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Ring buffer milestones done.",
            inputTokens: 80,
            outputTokens: 30,
            costUsd: 0,
            provider: "mock",
            modelId: "mock-lg",
            snapshot: makeMockSnapshot(),
          };
        },
        async cancel() {
          releaseTurn();
        },
        async awaitSettled() {},
        async exportSnapshot() {
          return makeMockSnapshot();
        },
        async restore() {},
      }),
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Ring Buffer Demo",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const snap = await host.getProjectState();
    expect(snap.pointers.previewRev).toBe(1);

    const tmpDirsBefore = (await readdir(os.tmpdir())).filter((n) => n.startsWith("pm-live-growth-"));
    host.subscribe(({ event }) => {
      if (event.type === "live_preview_updated") updatedEvents.push(event);
    });

    const turnPromise = host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: 1,
      expectedCasVersion: snap.pointers.casVersion,
      prompt: "Iterate 7 times",
      turnToken,
    });
    await readyPromise;

    const mainPath = path.join(sessionWorkspaceDir, "src", "main.ts");
    const baseMain = await readFile(mainPath, "utf8");

    const totalEdits = MAX_IN_TURN_CANDIDATES + 1;
    for (let i = 1; i <= totalEdits; i++) {
      await writeFile(mainPath, `${baseMain}\nexport const __ringStep = ${i};\n`, "utf8");
      emitRuntimeEvent?.(makeToolFinishedEvent(attemptId));
      await waitForCondition(
        () => updatedEvents.find((ev) => ev.milestoneIndex === i),
        15_000,
        `milestone ${i}`,
      );
    }

    expect(updatedEvents).toHaveLength(totalEdits);
    expect(updatedEvents[0]!.stageKind).toBe("update");
    expect(updatedEvents[1]!.stageKind).toBe("gameplay");

    // Candidate #1 was evicted when candidate #7 arrived
    await expect(
      host.startDraftPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedBaseRevision: 1,
        expectedBaseCasVersion: snap.pointers.casVersion,
        frameAncestorsOrigin: "pressmake://workbench",
        candidateId: updatedEvents[0]!.candidateId,
      }),
    ).rejects.toThrow(/不可用/);

    // Earlier retained candidate (#2) and latest candidate (#7) are both servable during expectedRevision > 0!
    for (const retained of [updatedEvents[1]!, updatedEvents[totalEdits - 1]!]) {
      const preview = await host.startDraftPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedBaseRevision: 1,
        expectedBaseCasVersion: snap.pointers.casVersion,
        frameAncestorsOrigin: "pressmake://workbench",
        candidateId: retained.candidateId,
      });
      expect(preview.superseded).toBeUndefined();
      if (preview.superseded) throw new Error("Expected retained candidate preview");
      expect(preview.baseRevision).toBe(1);
      expect(preview.candidateId).toBe(retained.candidateId);
      expect((await fetch(`${preview.baseUrl}/`)).status).toBe(200);
    }

    releaseTurn();
    const res = await turnPromise;
    expect(res.committed).toBe(true);

    const leakedLiveDirs = (await readdir(os.tmpdir())).filter(
      (n) => n.startsWith("pm-live-growth-") && !tmpDirsBefore.includes(n),
    );
    expect(leakedLiveDirs).toEqual([]);
  }, 60_000);

  it("skips debounced background compile probes for godot-4 while still emitting asset bubbles", async () => {
    const workDir = await makeTempDir("pm-lg-godot-");
    await mkdir(path.join(workDir, "assets", "sprites"), { recursive: true });
    await writeFile(path.join(workDir, "project.godot"), "[application]\n", "utf8");

    const emitted: Array<SequencedStudioEvent["event"]> = [];
    const fakeHost = {
      compilationCache: {
        validateAndBuildWithReceipt: () => {
          throw new Error("godot-4 must never trigger background auto-probe compilation");
        },
      },
      emit: (event: SequencedStudioEvent["event"]) => {
        emitted.push(event);
        return {
          seq: emitted.length,
          projectId: "proj-godot",
          projectSessionId: "sess-godot",
          timestamp: new Date().toISOString(),
          event,
        };
      },
    } as unknown as ConstructorParameters<typeof LiveGrowthWatcher>[0]["host"];

    const fakeCtx = {
      project: { projectId: "proj-godot", engineId: "godot-4" },
      engine: { id: "godot-4" },
      ledger: { getProjectPolicy: () => null },
    } as unknown as ConstructorParameters<typeof LiveGrowthWatcher>[0]["ctx"];

    const watcher = new LiveGrowthWatcher({
      host: fakeHost,
      ctx: fakeCtx,
      workspaceDir: workDir,
      attemptId: "att-godot",
      expectedRevision: 0,
      turnToken: "tok-godot",
      debounceMs: 25,
    });

    await watcher.start();
    try {
      const png = encodePngRgba({ width: 4, height: 4, rgba: new Uint8Array(4 * 4 * 4).fill(120) });
      await writeFile(path.join(workDir, "assets", "sprites", "icon.png"), png);
      await writeFile(path.join(workDir, "main.gd"), "extends Node\n", "utf8");
      watcher.handleRuntimeEvent(makeToolFinishedEvent("att-godot"));

      await waitForCondition(
        () => emitted.find((e) => e.type === "live_growth_bubble"),
        5_000,
        "godot asset bubble",
      );
      await new Promise((r) => setTimeout(r, 120));

      expect(emitted.some((e) => e.type === "live_preview_building")).toBe(false);
      expect(emitted.some((e) => e.type === "live_preview_updated")).toBe(false);
      expect(emitted.some((e) => e.type === "live_growth_bubble")).toBe(true);
    } finally {
      await watcher.stop();
    }
  });

  it("pins mounted candidate in the 6-slot ring buffer so overflow evicts oldest unpinned and preserves pinned tmpDir until unpinned", async () => {
    const projectDir = await makeTempDir("pm-lg-pinned-");
    const turnToken = "live-growth-pinned-turn";
    const updatedEvents: Array<Extract<LiveGrowthEvent, { type: "live_preview_updated" }>> = [];

    let releaseTurn!: () => void;
    const waitTurn = new Promise<void>((r) => {
      releaseTurn = r;
    });
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => {
      readyResolve = r;
    });
    let sessionWorkspaceDir = "";
    let emitRuntimeEvent: ((ev: RuntimeEvent) => void) | undefined;
    let attemptId = "";

    const host = new StudioHost({
      playtest: makePassingPlaytestExecutor(),
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(req: CodingRunRequest, onEvent?: (ev: RuntimeEvent) => void) {
          sessionWorkspaceDir = req.workspaceDir;
          emitRuntimeEvent = onEvent;
          attemptId = req.attemptId;
          readyResolve();
          await waitTurn;
          return {
            attemptId: req.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Pinned candidate test complete.",
            inputTokens: 80,
            outputTokens: 30,
            costUsd: 0,
            provider: "mock",
            modelId: "mock-lg",
            snapshot: makeMockSnapshot(),
          };
        },
        async cancel() {
          releaseTurn();
        },
        async awaitSettled() {},
        async exportSnapshot() {
          return makeMockSnapshot();
        },
        async restore() {},
      }),
    });
    hosts.push(host);

    const created = await host.createProject({
      targetDir: projectDir,
      name: "Pinned Ring Buffer Demo",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    await host.ensureV1Bootstrapped({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
    });
    const snap = await host.getProjectState();
    const tmpDirsBefore = new Set((await readdir(os.tmpdir())).filter((n) => n.startsWith("pm-live-growth-")));
    host.subscribe(({ event }) => {
      if (event.type === "live_preview_updated") updatedEvents.push(event);
    });

    const turnPromise = host.submitAgentTurn({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedRevision: 1,
      expectedCasVersion: snap.pointers.casVersion,
      prompt: "Iterate while candidate #1 stays mounted",
      turnToken,
    });
    await readyPromise;

    const mainPath = path.join(sessionWorkspaceDir, "src", "main.ts");
    const baseMain = await readFile(mainPath, "utf8");

    // Produce milestone #1 and mount it (pinning its candidate & tmpDir!)
    await writeFile(mainPath, `${baseMain}\nexport const __pinnedStep = 1;\n`, "utf8");
    emitRuntimeEvent?.(makeToolFinishedEvent(attemptId));
    const first = await waitForCondition(
      () => updatedEvents.find((ev) => ev.milestoneIndex === 1),
      15_000,
      "milestone 1",
    );

    const dirsAfter1 = (await readdir(os.tmpdir())).filter(
      (n) => n.startsWith("pm-live-growth-") && !tmpDirsBefore.has(n),
    );
    expect(dirsAfter1).toHaveLength(1);
    const pinnedDirPath = path.join(os.tmpdir(), dirsAfter1[0]!);
    expect(existsSync(pinnedDirPath)).toBe(true);

    const mounted1 = await host.startDraftPreview({
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedBaseRevision: 1,
      expectedBaseCasVersion: snap.pointers.casVersion,
      frameAncestorsOrigin: "pressmake://workbench",
      candidateId: first.candidateId,
    });
    expect(mounted1.superseded).toBeUndefined();
    if (mounted1.superseded) throw new Error("Expected mounted1");

    // Produce milestones #2..#7 (overflowing 6-slot buffer while #1 is pinned!)
    for (let i = 2; i <= MAX_IN_TURN_CANDIDATES + 1; i++) {
      await writeFile(mainPath, `${baseMain}\nexport const __pinnedStep = ${i};\n`, "utf8");
      emitRuntimeEvent?.(makeToolFinishedEvent(attemptId));
      await waitForCondition(
        () => updatedEvents.find((ev) => ev.milestoneIndex === i),
        15_000,
        `milestone ${i}`,
      );
    }

    // Pinned candidate #1 MUST still have its tmpDir intact & servable, while oldest UNPINNED #2 was evicted!
    expect(existsSync(pinnedDirPath)).toBe(true);
    expect((await fetch(`${mounted1.baseUrl}/`)).status).toBe(200);
    await expect(
      host.startDraftPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedBaseRevision: 1,
        expectedBaseCasVersion: snap.pointers.casVersion,
        frameAncestorsOrigin: "pressmake://workbench",
        candidateId: updatedEvents[1]!.candidateId,
      }),
    ).rejects.toThrow(/不可用/);

    // Switch to milestone #7 to unpin candidate #1, then trigger milestone #8 so #1 is now oldest unpinned and evicted!
    const latestBefore8 = updatedEvents[MAX_IN_TURN_CANDIDATES]!;
    const pendingRequest = {
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      expectedBaseRevision: 1,
      expectedBaseCasVersion: snap.pointers.casVersion,
      frameAncestorsOrigin: "pressmake://workbench",
      candidateId: latestBefore8.candidateId,
      deferActivation: true,
    };
    const rejected = await host.startDraftPreview(pendingRequest);
    const settleScope = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
    expect(rejected.superseded).toBeUndefined();
    expect((await fetch(mounted1.baseUrl)).status).toBe(200);
    expect(await host.settleDraftPreview({ ...settleScope, draftGeneration: rejected.draftGeneration, accept: false })).toBe(false);
    if (rejected.superseded) throw new Error("Expected staged candidate");
    await expect(fetch(rejected.baseUrl)).rejects.toThrow();
    expect((await fetch(mounted1.baseUrl)).status).toBe(200);

    const mounted7 = await host.startDraftPreview(pendingRequest);
    expect(mounted7.superseded).toBeUndefined();
    expect(await host.settleDraftPreview({ ...settleScope, draftGeneration: rejected.draftGeneration, accept: true })).toBe(false);
    expect(await host.settleDraftPreview({ ...settleScope, draftGeneration: mounted7.draftGeneration, accept: true })).toBe(true);
    await expect(fetch(mounted1.baseUrl)).rejects.toThrow();

    await writeFile(mainPath, `${baseMain}\nexport const __pinnedStep = 8;\n`, "utf8");
    emitRuntimeEvent?.(makeToolFinishedEvent(attemptId));
    await waitForCondition(
      () => updatedEvents.find((ev) => ev.milestoneIndex === MAX_IN_TURN_CANDIDATES + 2),
      15_000,
      "milestone 8",
    );

    // Once unpinned and evicted, candidate #1 is unavailable and its tmpDir is cleaned up!
    await expect(
      host.startDraftPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        expectedBaseRevision: 1,
        expectedBaseCasVersion: snap.pointers.casVersion,
        frameAncestorsOrigin: "pressmake://workbench",
        candidateId: first.candidateId,
      }),
    ).rejects.toThrow(/不可用/);
    await waitForCondition(() => (!existsSync(pinnedDirPath) ? true : undefined), 5_000, "pinned tmpDir cleanup");

    releaseTurn();
    const res = await turnPromise;
    expect(res.committed).toBe(true);

    const leakedLiveDirs = (await readdir(os.tmpdir())).filter(
      (n) => n.startsWith("pm-live-growth-") && !tmpDirsBefore.has(n),
    );
    expect(leakedLiveDirs).toEqual([]);
    if (mounted7.superseded) throw new Error("Expected confirmed candidate");
    expect((await fetch(mounted7.baseUrl)).status).toBe(200);
    await host.closeProject();
    await expect(fetch(mounted7.baseUrl)).rejects.toThrow();
  }, 60_000);

  it("fences LiveGrowthWatcher immediately on fence() or project/turn context change", async () => {
    const workDir = await makeTempDir("pm-lg-fence-");
    const emitted: Array<SequencedStudioEvent["event"]> = [];
    let activeProjectRef: unknown;
    let activeTurnRef: {
      state: { phase: string; sqlCommitted: boolean; attemptId: string };
      turnToken: string;
      abortController: AbortController;
    } | null = {
      state: { phase: "running", sqlCommitted: false, attemptId: "att-fence" },
      turnToken: "tok-fence",
      abortController: new AbortController(),
    };

    const fakeCtx = {
      project: { projectId: "proj-fence", engineId: "godot-4" },
      engine: { id: "godot-4" },
      ledger: { getProjectPolicy: () => null },
    } as unknown as ConstructorParameters<typeof LiveGrowthWatcher>[0]["ctx"];
    activeProjectRef = fakeCtx;

    const fakeHost = {
      closingProjects: new WeakSet(),
      getActiveProject: () => activeProjectRef,
      getActiveTurnCtx: () => activeTurnRef,
      emit: (event: SequencedStudioEvent["event"]) => {
        emitted.push(event);
        return {
          seq: emitted.length,
          projectId: "proj-fence",
          projectSessionId: "sess-fence",
          timestamp: new Date().toISOString(),
          event,
        };
      },
    } as unknown as ConstructorParameters<typeof LiveGrowthWatcher>[0]["host"];

    const watcher = new LiveGrowthWatcher({
      host: fakeHost,
      ctx: fakeCtx,
      workspaceDir: workDir,
      attemptId: "att-fence",
      expectedRevision: 0,
      turnToken: "tok-fence",
      debounceMs: 20,
    });
    await watcher.start();

    const pngUrl = `data:image/png;base64,${encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(255) }).toString("base64")}`;

    // Context mismatch (e.g., sqlCommitted or turnToken changed) MUST block emission
    activeTurnRef = {
      state: { phase: "syncing", sqlCommitted: true, attemptId: "att-fence" },
      turnToken: "tok-fence",
      abortController: new AbortController(),
    };
    watcher.recordPlaytestScreenshots({
      source: "play_session",
      screenshotDataUrls: [pngUrl],
      passed: true,
    });
    expect(emitted).toHaveLength(0);

    // Restore active context -> emits cleanly
    activeTurnRef = {
      state: { phase: "running", sqlCommitted: false, attemptId: "att-fence" },
      turnToken: "tok-fence",
      abortController: new AbortController(),
    };
    watcher.recordPlaytestScreenshots({
      source: "play_session",
      screenshotDataUrls: [pngUrl],
      passed: true,
    });
    expect(emitted).toHaveLength(1);

    // Calling fence() immediately blocks all subsequent emissions
    watcher.fence();
    const pngUrl2 = `data:image/png;base64,${encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(100) }).toString("base64")}`;
    watcher.recordPlaytestScreenshots({
      source: "play_session",
      screenshotDataUrls: [pngUrl2],
      passed: true,
    });
    expect(emitted).toHaveLength(1);
    await watcher.stop();
  });
});
