import { mkdir, mkdtemp, lstat, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { UnifiedHostToolCallbacks } from "@pressmake/agent";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { PLAYTEST_SUITE_VERSION, PlaytestEvidenceSchema } from "@pressmake/protocol";
import {
  CasVerificationEvidenceStore,
  makeInitialEmptySessionSnapshot,
  StudioHost,
  VERIFICATION_SUITE_REL_PATH,
  type SharedBrowserVerificationTransport,
  type StudioProjectSnapshot,
} from "@pressmake/studio-host";
import { LocalCasStore } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { expect, it, vi } from "vitest";
import { attachStudioHost } from "../worker/studio-worker.js";
import type { MainToWorkerRpcRequest } from "../shared/ipc-contract.js";
import type { DesktopAiRuntime, MainAgentTurnRequest } from "./ai-runtime.js";
import { StudioWorkerBridge, resolveExternalStagingBaseDir } from "./worker-bridge.js";

const fixture = vi.hoisted(() => ({
  root: "",
  attach: undefined as typeof attachStudioHost | undefined,
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class Port extends EventEmitter {
    peer?: Port;
    postMessage(message: unknown) {
      queueMicrotask(() => this.peer?.emit("message", { data: structuredClone(message) }));
    }
    start() {}
    close() { this.removeAllListeners(); }
  }
  class Channel {
    port1 = new Port();
    port2 = new Port();
    constructor() {
      this.port1.peer = this.port2;
      this.port2.peer = this.port1;
    }
  }
  class Process extends EventEmitter {
    pid = process.pid;
    postMessage(
      input: {
        externalStagingBaseDir?: string;
        mediaJobsDbPath?: string;
        sharedVerification?: {
          driverKind: "browser_electron" | "browser_playwright";
          driverVersion: string;
        };
      },
      [port]: [Port],
    ) {
      fixture.attach!(
        port,
        undefined,
        undefined,
        undefined,
        input.externalStagingBaseDir,
        undefined,
        undefined,
        undefined,
        input.sharedVerification,
        input.mediaJobsDbPath,
      );
    }
    kill() { this.emit("exit", 0); }
  }
  return {
    app: { getPath: () => fixture.root },
    utilityProcess: { fork: () => new Process() },
    MessageChannelMain: Channel,
  };
});

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

it("cancels the Worker build by candidate run ID and binds concurrent planning RPCs to their own token", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-worker-cancel-"));
  fixture.attach = attachStudioHost;
  const runs = new Map<string, AbortSignal>();
  let finishSecondPlan!: () => void;
  const holdSecondPlan = new Promise<void>((resolve) => { finishSecondPlan = resolve; });
  const playtest = vi.fn<PlaytestExecutor["run"]>(async () => { throw new Error("Unexpected Playtest"); });
  const runtime = {
    releaseTurnPin: vi.fn(),
    disposeAll: vi.fn(async () => {}),
    runAgentTurn: async (
      params: MainAgentTurnRequest, _emit: unknown, signal: AbortSignal,
      _playSession?: UnifiedHostToolCallbacks["playSession"],
      playtestCandidate?: UnifiedHostToolCallbacks["playtestCandidate"],
    ) => {
      expect(playtestCandidate).toBeUndefined();
      runs.set(params.turnToken!, signal);
      if (params.request.userPrompt === "first plan") await untilAborted(signal);
      else await holdSecondPlan;
      signal.throwIfAborted();
      return {
        attemptId: params.request.attemptId, disposition: "settled", settled: true, cancelled: false,
        finalText: "Finished", provider: "mock", modelId: "mock", inputTokens: 0, outputTokens: 0,
        costUsd: 0, snapshot: makeInitialEmptySessionSnapshot(),
      };
    },
  } as unknown as DesktopAiRuntime;
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {}, aiRuntime: runtime,
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, run: playtest },
  });
  const orphan = path.join(fixture.root, "candidate-staging", "run-old");
  let buildSignal: AbortSignal | undefined;
  const build = vi.spyOn(Phaser2DEngineAdapter.prototype, "build");
  try {
    await mkdir(orphan, { recursive: true });
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(orphan, old, old);
    await bridge.start();
    await expect(lstat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
    const workspaceDir = path.join(fixture.root, "project");
    const project = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: workspaceDir, name: "Worker fixture", engineId: "phaser-2d", autoBootstrapV1: false,
    });
    build.mockImplementationOnce(async (_work, _out, limits) => {
      buildSignal = limits.signal;
      return untilAborted(limits.signal!);
    });
    const candidateAbort = new AbortController();
    const candidate = bridge.call("playtestCandidateWorkspace", {
      candidateWorkspaceDir: workspaceDir, turnToken: "candidate",
    }, 60_000, candidateAbort.signal);
    const cancelled = candidate.catch(error => error);
    await vi.waitFor(() => expect(buildSignal).toBeDefined(), { timeout: 30_000 });
    candidateAbort.abort();
    expect(await cancelled).toMatchObject({ name: "AbortError" });
    expect(buildSignal?.aborted).toBe(true);
    expect(playtest).not.toHaveBeenCalled();

    let playtestSignal: AbortSignal | undefined;
    playtest.mockImplementationOnce(async (params) => {
      playtestSignal = params.signal;
      return untilAborted(params.signal!);
    });
    const playingAbort = new AbortController();
    const playing = bridge.call("playtestCandidateWorkspace", {
      candidateWorkspaceDir: workspaceDir, turnToken: "candidate-playing",
    }, 60_000, playingAbort.signal);
    const stoppedPlaytest = playing.catch(error => error);
    await vi.waitFor(() => expect(playtestSignal).toBeDefined(), { timeout: 30_000 });
    playingAbort.abort();
    expect(await stoppedPlaytest).toMatchObject({ name: "AbortError" });
    expect(playtestSignal?.aborted).toBe(true);

    const reuse = {
      projectId: project.project.projectId, projectSessionId: project.projectSessionId,
      expectedRevision: 0, expectedCasVersion: 0,
    };
    const first = bridge.call("submitPlanTurn", { ...reuse, prompt: "first plan", turnToken: "plan-one" }, 10_000);
    const firstRejected = first.catch(error => error);
    const second = bridge.call("submitPlanTurn", { ...reuse, prompt: "second plan", turnToken: "plan-two" }, 10_000);
    await vi.waitFor(() => expect([...runs.keys()].sort()).toEqual(["plan-one", "plan-two"]), { timeout: 5_000 });
    const stop = await bridge.call("cancelActiveTurn", {
      projectId: project.project.projectId, projectSessionId: project.projectSessionId, turnToken: "plan-one",
    });
    expect(stop).toMatchObject({ outcome: "cancelled" });
    expect(await firstRejected).toMatchObject({ name: "AbortError" });
    expect(runs.get("plan-one")?.aborted).toBe(true);
    expect(runs.get("plan-two")?.aborted).toBe(false);
    finishSecondPlan();
    await expect(second).resolves.toMatchObject({ ok: true, baseRevision: 0 });
  } finally {
    finishSecondPlan();
    build.mockRestore();
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
}, 120_000);

it("routes an editing agent's play session through the worker using its staging workspace", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-worker-play-session-"));
  fixture.attach = attachStudioHost;
  const handle = vi.spyOn(StudioHost.prototype, "handlePlaySessionAction").mockResolvedValue({
    ok: true, action: "open", sessionId: "ps-worker",
  });
  const run = vi.fn(async (
    params: MainAgentTurnRequest, _emit: unknown, _signal: AbortSignal, playSession?: UnifiedHostToolCallbacks["playSession"],
  ) => {
    expect(playSession).toBeTypeOf("function");
    const result = await playSession!({ action: "open", candidateWorkspaceDir: "/outside-the-staging-workspace" });
    expect(result).toMatchObject({ ok: true, sessionId: "ps-worker" });
    expect(handle.mock.calls[0]?.[0].candidateWorkspaceDir).toBe(params.request.workspaceDir);
    expect(handle.mock.calls[0]?.[1]?.sessionIds).toBeInstanceOf(Set);
    throw new Error("stop after exercising play session");
  });
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {},
    aiRuntime: { releaseTurnPin: vi.fn(), disposeAll: vi.fn(async () => {}), runAgentTurn: run } as unknown as DesktopAiRuntime,
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected Playtest"); } },
  });
  try {
    await bridge.start();
    const project = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: path.join(fixture.root, "project"), name: "Session fixture", engineId: "phaser-2d", autoBootstrapV1: false,
    });
    await expect(bridge.call("submitAgentTurn", {
      projectId: project.project.projectId, projectSessionId: project.projectSessionId,
      expectedRevision: 0, expectedCasVersion: 0, prompt: "Test interaction",
    })).resolves.toMatchObject({ committed: false, errorMessage: "stop after exercising play session" });
    expect(run).toHaveBeenCalledOnce();
    expect(handle).toHaveBeenCalledOnce();
  } finally {
    handle.mockRestore();
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it("reuses the desktop agent's full candidate playtest when committing the same artifact", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-worker-verify-reuse-"));
  fixture.attach = attachStudioHost;
  const playtest = vi.fn<PlaytestExecutor["run"]>(async (params) => {
    await mkdir(params.evidenceOutputDir, { recursive: true });
    const tracePath = path.join(params.evidenceOutputDir, "trace.json");
    await writeFile(tracePath, "{}");
    const relative = (file: string) => path.relative(params.evidenceBaseDir!, file).split(path.sep).join("/");
    const frame = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([30, 170, 240, 255]) });
    const frames = await Promise.all(params.profile.viewports.map(async ({ id }) => {
      const file = path.join(params.evidenceOutputDir, `${id}-frame.png`);
      await writeFile(file, frame);
      return relative(file);
    }));
    return PlaytestEvidenceSchema.parse({
      evidenceId: "ev-desktop-fixture",
      artifactDigestHex: params.artifact.artifactDigestHex,
      testSuiteVersion: PLAYTEST_SUITE_VERSION,
      seed: params.seed,
      startSceneId: params.startSceneId,
      gameplayMode: params.profile.gameplayMode ?? "action",
      hookDetected: true,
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
      assertions: params.profile.viewports.flatMap((vp, index) => params.profile.mandatoryAssertions.map((id) => ({
        id, viewportId: vp.id, name: id, mandatory: true, passed: true, screenshotPath: frames[index]!,
      }))),
      contactSheetPaths: frames,
      tracePath: relative(tracePath),
      consoleErrors: [],
      pageErrors: [],
      durationMs: 25,
      createdAt: new Date().toISOString(),
    });
  });
  const run = vi.fn(async (
    params: MainAgentTurnRequest, _emit: unknown, _signal: AbortSignal,
    _playSession?: UnifiedHostToolCallbacks["playSession"],
    playtestCandidate?: UnifiedHostToolCallbacks["playtestCandidate"],
  ) => {
    const evidence = await playtestCandidate?.({
      candidateWorkspaceDir: path.join(fixture.root, "nonexistent"),
      viewports: ["desktop", "mobile"],
    });
    expect(evidence?.promotable, evidence?.gateReasons?.join("\n") || evidence?.summary).toBe(true);
    return {
      attemptId: params.request.attemptId, disposition: "settled", settled: true, cancelled: false,
      finalText: "Verified", provider: "mock", modelId: "mock", inputTokens: 0, outputTokens: 0,
      costUsd: 0, snapshot: makeInitialEmptySessionSnapshot(),
    };
  });
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {},
    aiRuntime: { releaseTurnPin: vi.fn(), disposeAll: vi.fn(async () => {}), runAgentTurn: run } as unknown as DesktopAiRuntime,
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, run: playtest },
  });
  try {
    await bridge.start();
    const project = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: path.join(fixture.root, "project"), name: "Desktop evidence", engineId: "phaser-2d",
      skeletonId: "sunlit-cove", autoBootstrapV1: false,
    });
    const result = await bridge.call<{ committed: boolean; errorMessage?: string; reusedCandidatePlaytest?: boolean }>("submitAgentTurn", {
      projectId: project.project.projectId, projectSessionId: project.projectSessionId,
      expectedRevision: 0, expectedCasVersion: 0, prompt: "Verify the game and save the first version",
    });
    expect(result.committed, result.errorMessage).toBe(true);
    expect(result.reusedCandidatePlaytest).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    expect(playtest).toHaveBeenCalledOnce();
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it.each([
  { method: "submitManualFileEdit", payload: {} },
  { method: "processWorkspaceImage", payload: {} },
  { method: "convertBlendToGlb", payload: {} },
  { method: "useAssetFromLibrary", payload: {} },
  { method: "synthesizeProceduralAudio", payload: { adoptIntoProject: true } },
  { method: "generateProcedural3DProp", payload: { adoptIntoProject: true } },
] as const)("cancels a timed-out $method using its own turn token", async ({ method, payload }) => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-write-timeout-"));
  const received: MainToWorkerRpcRequest[] = [];
  fixture.attach = (port) => {
    port.on("message", ({ data }) => {
      const req = data as MainToWorkerRpcRequest;
      if (req.type !== "rpc_request") return;
      received.push(req);
      if (req.method !== method) {
        port.postMessage({ type: "rpc_response", id: req.id, ok: true, result: {} });
      }
    });
    port.start();
    port.postMessage({ type: "worker_ready", pid: process.pid });
  };
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected Playtest"); } },
  });
  try {
    await bridge.start();
    await expect(bridge.call(method, { ...payload, turnToken: "explicit-token" }, 25)).rejects.toThrow(/timed out/);
    await expect(bridge.call(method, payload, 25)).rejects.toThrow(/timed out/);
    expect(received.map((req) => req.method)).toEqual([
      method, "cancelActiveTurn", method, "cancelActiveTurn",
    ]);
    expect(received[0]?.params).toEqual({ ...payload, turnToken: "explicit-token" });
    expect(received[1]?.params).toEqual({ turnToken: "explicit-token" });
    expect(received[2]?.params).toEqual({ ...payload, turnToken: received[2]?.id });
    expect(received[3]?.params).toEqual({ turnToken: received[2]?.id });
    if (method === "synthesizeProceduralAudio" || method === "generateProcedural3DProp") {
      await expect(bridge.call(method, { adoptIntoProject: false, turnToken: "unrelated-write-token" }, 25))
        .rejects.toThrow(/timed out/);
      expect(received.slice(4).map((req) => req.method)).toEqual([method]);
    }
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it.each(["processWorkspaceImage", "synthesizeProceduralAudio"] as const)(
  "stops the real Worker build on a $method timeout before any promotion",
  async (method) => {
    fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-workshop-timeout-"));
    fixture.attach = attachStudioHost;
    const playtest = vi.fn<PlaytestExecutor["run"]>(async () => { throw new Error("Unexpected Playtest"); });
    const bridge = new StudioWorkerBridge({
      workerEntryPath: "fixture", engineOptions: {}, playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, run: playtest },
    });
    const build = vi.spyOn(Phaser2DEngineAdapter.prototype, "build");
    try {
      await bridge.start();
      const workspaceDir = path.join(fixture.root, "project");
      const project = await bridge.call<StudioProjectSnapshot>("createProject", {
        targetDir: workspaceDir, name: "Workshop timeout", skeletonId: "sunlit-cove", autoBootstrapV1: false,
      });
      let reportBuild!: (signal: AbortSignal) => void;
      const building = new Promise<AbortSignal>((resolve) => { reportBuild = resolve; });
      build.mockImplementationOnce(async (_work, _out, limits) => {
        reportBuild(limits.signal!);
        return untilAborted(limits.signal!);
      });
      const op = method === "processWorkspaceImage"
        ? { op: "trim", inputPath: "assets/hero-boat.png", outputPath: "assets/new.png" }
        : { adoptIntoProject: true, preset: "coin", outputPath: "assets/new.wav" };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const call = bridge.call(method, {
        ...op, projectId: project.project.projectId, projectSessionId: project.projectSessionId,
        expectedRevision: 0, expectedCasVersion: project.pointers.casVersion,
      }, 300_000);
      const signal = await Promise.race([
        building,
        call.then(() => { throw new Error("Workshop RPC settled before the build started"); }),
      ]);
      const rejected = expect(call).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(300_000);
      await rejected;
      vi.useRealTimers();
      expect(signal.aborted).toBe(true);
      await vi.waitFor(async () => {
        const latest = await bridge.call<StudioProjectSnapshot>("getProjectState");
        expect(latest.activeTurn).toBeNull();
        expect(latest.pointers).toMatchObject({ previewRev: null, casVersion: project.pointers.casVersion });
      });
      expect(playtest).not.toHaveBeenCalled();
      await expect(lstat(path.join(workspaceDir, op.outputPath))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      vi.useRealTimers();
      build.mockRestore();
      await bridge.stop();
      await rm(fixture.root, { recursive: true, force: true });
    }
  },
);

it("M5: bridges run_tts_gen, LAN preview RPCs, and chat session reset/compact between Worker and Main", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-worker-m5-"));
  fixture.attach = attachStudioHost;
  const generateTts = vi.fn(async (params: { text: string; voice?: string }, _signal: AbortSignal) => {
    const buf = Buffer.alloc(44 + 480);
    buf.write("RIFF", 0, "ascii");
    buf.writeUInt32LE(36 + 480, 4);
    buf.write("WAVE", 8, "ascii");
    buf.write("fmt ", 12, "ascii");
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(24_000, 24);
    buf.writeUInt32LE(48_000, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write("data", 36, "ascii");
    buf.writeUInt32LE(480, 40);
    return {
      bytesBase64: buf.toString("base64"),
      mediaType: "audio/wav" as const,
      sampleRate: 24_000,
      durationSec: 0.01,
      provider: "gemini-tts",
      model: "gemini-3.1-flash-tts-preview",
      voice: params.voice ?? "Sadaltager",
      costUsd: 0.001,
    };
  });
  const runtime = {
    releaseTurnPin: vi.fn(),
    disposeAll: vi.fn(async () => {}),
    generateTts,
    generateImage: vi.fn(async (params: {
      prompt: string;
      aspectRatio?: string;
      transparentBackground?: boolean;
    }) => {
      void params;
      throw new Error("expected-image-call-observed");
    }),
  } as unknown as DesktopAiRuntime;
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture",
    engineOptions: {},
    aiRuntime: runtime,
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected Playtest"); } },
  });
  try {
    await bridge.start();
    const workspaceDir = path.join(fixture.root, "proj");
    const project = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: workspaceDir,
      name: "M5 Bridge",
      engineId: "phaser-2d",
      autoBootstrapV1: false,
    });
    const ids = {
      projectId: project.project.projectId,
      projectSessionId: project.projectSessionId,
    };

    const ttsRes = await bridge.call<{ tts: { voice: string; mediaType: string } }>("generateTtsAsset", {
      ...ids,
      text: "Bridge voice test",
      providerId: "openai",
      model: "gpt-4o-mini-tts",
      voice: "coral",
      stylePrompt: "Calm narrator",
      adoptIntoProject: false,
    });
    expect(ttsRes.tts).toMatchObject({ voice: "coral", mediaType: "audio/wav" });
    expect(generateTts).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Bridge voice test",
        providerId: "openai",
        model: "gpt-4o-mini-tts",
        voice: "coral",
        stylePrompt: "Calm narrator",
      }),
      expect.any(AbortSignal),
    );

    const lan = await bridge.call<{ active: boolean; qrSvg: string; port: number }>("startLanPreview", ids);
    expect(lan.active).toBe(true);
    expect(lan.qrSvg).toContain("<svg");
    expect(await bridge.call("getLanPreviewStatus")).toMatchObject({ active: true, port: lan.port });
    expect(await bridge.call("stopLanPreview")).toEqual({ ok: true });
    expect(await bridge.call("getLanPreviewStatus")).toBeNull();

    expect(await bridge.call("resetChatSession", ids)).toEqual({ ok: true });
    expect(await bridge.call("compactChatSession", ids)).toMatchObject({ ok: true });
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it("Wave B: forwards fastSmoke across Worker<->Main playtest bridge and handles engine plugins, share summary, onboarding, and full ship verification RPCs", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-worker-waveb-"));
  fixture.attach = attachStudioHost;
  const recordedFastSmoke: Array<boolean | undefined> = [];
  const generateImage = vi.fn(async () => { throw new Error("Image response timed out"); });
  const png = encodePngRgba({ width: 1, height: 1, rgba: Uint8Array.of(255, 120, 22, 255) });
  const recoverWorkerImage = vi.fn(async () => ({
    outcome: "completed", mediaType: "image/png", bytesBase64: png.toString("base64"),
    provider: "original-provider", model: "original-model", costUsd: 0.01,
  }));
  const playtest = vi.fn<PlaytestExecutor["run"]>(async (params) => {
    recordedFastSmoke.push(params.fastSmoke);
    const framesDir = path.join(params.evidenceOutputDir, "frames");
    await mkdir(framesDir, { recursive: true });
    const { writeFile } = await import("node:fs/promises");
    const tracePath = path.join(params.evidenceOutputDir, "trace.json");
    await writeFile(tracePath, "{}", "utf8");
    const vp0 = params.profile.viewports[0]!;
    const frames: string[] = [];
    const environments = [];
    const assertions = [];
    const vps = params.fastSmoke ? [vp0] : params.profile.viewports;
    for (const vp of vps) {
      const framePath = path.join(framesDir, params.fastSmoke ? `01-${vp.id}-smoke.png` : `01-${vp.id}-action.png`);
      await writeFile(framePath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      frames.push(framePath);
      environments.push({
        browserName: "chromium", browserVersion: "130", gpuBackend: "canvas2d", renderMode: "software" as const,
        webgl2Available: true, viewportId: vp.id, viewportWidth: vp.width, viewportHeight: vp.height,
      });
      const ids = params.fastSmoke ? ["boot_no_errors", "canvas_renders_non_blank"] : params.profile.mandatoryAssertions;
      for (const id of ids) {
        assertions.push({ id, viewportId: vp.id, name: id, mandatory: true, passed: true, screenshotPath: framePath });
      }
    }
    return {
      evidenceId: `ev-${recordedFastSmoke.length}`,
      artifactDigestHex: params.artifact.artifactDigestHex,
      testSuiteVersion: PLAYTEST_SUITE_VERSION,
      seed: params.seed,
      startSceneId: params.startSceneId,
      gameplayMode: params.profile.gameplayMode ?? "action",
      hookDetected: true,
      smokePromotionAuthorized: Boolean(params.fastSmoke),
      verificationLevel: params.fastSmoke ? "boot_smoke_only" : "gameplay_verified",
      verificationTrack: params.fastSmoke ? "fast_tweak" : "full_gate",
      needsFullShipCheck: Boolean(params.fastSmoke),
      promotable: true,
      environments,
      assertions,
      contactSheetPaths: frames,
      tracePath,
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 20,
      createdAt: new Date().toISOString(),
    };
  });
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture",
    engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, run: playtest },
    aiRuntime: { generateImage, recoverWorkerImage, releaseTurnPin: vi.fn(), disposeAll: vi.fn(async () => {}) } as unknown as DesktopAiRuntime,
  });
  try {
    await bridge.start();
    expect(await bridge.call("getEnginePlugins")).toMatchObject({ enabledPlugins: [] });
    expect(await bridge.call("setEnginePluginEnabled", { pluginId: "godot-4", enabled: true }))
      .toMatchObject({ enabledPlugins: ["godot-4"] });
    expect(await bridge.call("getOnboardingCapabilities")).toMatchObject({
      optionalPlugins: { godotEnabled: true },
      threeDAssetPipeline: { ready: true, needsSetup: false },
    });

    const project = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: path.join(fixture.root, "project"),
      name: "Wave B Bridge",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    const ids = { projectId: project.project.projectId, projectSessionId: project.projectSessionId };
    await bridge.call("ensureV1Bootstrapped", ids);
    expect(recordedFastSmoke.at(-1)).toBe(false);

    const share = await bridge.call("getShareSummary", {
      ...ids,
      configuredDeployProviders: ["cloudflare-pages"],
    });
    expect(share).toMatchObject({
      revision: 1,
      readiness: { readyForInstantShare: true, recommendsFullShipCheck: false, status: "gameplay_verified" },
      options: { configuredProviders: ["cloudflare-pages"], oneClickCloudReady: true },
    });

    const ship = await bridge.call("runFullShipVerification", { ...ids, skipIfAlreadyVerified: true });
    expect(ship).toMatchObject({ ok: true, revision: 1, alreadyFullVerified: true, needsFullShipCheck: false });

    const afterBootstrap = await bridge.call<StudioProjectSnapshot>("getProjectState");
    const request = {
      ...ids, slotId: "hero-boat", expectedRevision: 1, expectedCasVersion: afterBootstrap.syncState!.casVersion,
      prompt: "an orange sailboat", previewOnly: true, idempotencyKey: "recover-workshop-image",
    };
    await expect(bridge.call("generateAndAdoptAsset", request)).rejects.toThrow(/timed out/);
    const preview = await bridge.call<{ candidateId: string; previewDataUrl: string }>("generateAndAdoptAsset", request);
    expect(preview).toMatchObject({
      previewDataUrl: `data:image/png;base64,${png.toString("base64")}`,
    });
    expect(generateImage).toHaveBeenCalledOnce();
    expect(recoverWorkerImage).toHaveBeenCalledWith(ids.projectId, request.idempotencyKey, expect.any(AbortSignal));
    const originalSlot = afterBootstrap.assetsManifest?.slots.find((slot) => slot.slotId === "hero-boat");
    expect(originalSlot).toBeDefined();
    await expect(bridge.call("generateAndAdoptAsset", {
      ...ids, slotId: request.slotId, expectedRevision: 1, expectedCasVersion: request.expectedCasVersion,
      previewCandidateId: preview.candidateId,
    })).resolves.toMatchObject({
      committed: true,
      sessionAdoption: { result: { status: "accepted" }, contentHash: sha256Hex(png), snapshot: { canUndo: true } },
    });
    await expect(bridge.call("undoEditCommand", ids)).resolves.toMatchObject({ result: { status: "accepted" } });
    await expect(bridge.call("createCreatorCheckpoint", { ...ids, promoteToRevision: true }))
      .resolves.toMatchObject({ ok: true, committedRevision: 3 });
    const undone = await bridge.call<StudioProjectSnapshot>("getProjectState");
    expect(undone.assetsManifest?.slots.find((slot) => slot.slotId === "hero-boat")).toEqual(originalSlot);
    expect(sha256Hex(await readFile(path.join(undone.workspaceDir, originalSlot!.adoptedPath))))
      .toBe(originalSlot!.adoptedHash);
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it("redirects desktop candidate-staging outside OS user-config folders blocked by CLI sandboxes", async () => {
  await expect(
    resolveExternalStagingBaseDir("/Users/alice/Library/Application Support/Press Make", {
      platform: "darwin",
      homeDir: "/Users/alice",
      tmpDir: "/private/var/folders/ab/cd/T",
    }),
  ).resolves.toBe("/private/var/folders/ab/cd/T/pressmake-staging");

  await expect(
    resolveExternalStagingBaseDir("/Users/alice/Library/Application Support/Press Make", {
      platform: "darwin",
      homeDir: "/Users/alice",
      tmpDir: "/tmp",
    }),
  ).resolves.toBe("/Users/alice/.pressmake-runtime/candidate-staging");

  await expect(
    resolveExternalStagingBaseDir("/var/folders/ab/cd/T/pressmake-test-123", {
      platform: "darwin",
      homeDir: "/Users/alice",
      tmpDir: "/private/var/folders/ab/cd/T",
    }),
  ).resolves.toBe("/var/folders/ab/cd/T/pressmake-test-123/candidate-staging");

  await expect(
    resolveExternalStagingBaseDir("C:\\Users\\alice\\AppData\\Roaming\\Press Make", {
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: {
        APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      },
    }),
  ).resolves.toBe("C:\\Users\\alice\\AppData\\Local\\PressMake\\candidate-staging");

  await expect(
    resolveExternalStagingBaseDir("/home/alice/.config/Press Make", {
      platform: "linux",
      homeDir: "/home/alice",
      env: {},
    }),
  ).resolves.toBe("/home/alice/.cache/pressmake/candidate-staging");
});

it("wires Electron shared verification transport and CreatorSession verified asset adoption end-to-end through StudioWorkerBridge and studio-worker", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-worker-phase3-e2e-"));
  fixture.attach = attachStudioHost;
  const projectDir = path.join(fixture.root, "desktop-e2e-project");

  const playtestRun: PlaytestExecutor["run"] = async (params) => {
    const frameDir = path.join(params.evidenceOutputDir, "frames");
    await mkdir(frameDir, { recursive: true });
    const png = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(180) });
    const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
    await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png)));
    return PlaytestEvidenceSchema.parse({
      evidenceId: `ev-${Math.random().toString(36).slice(2)}`,
      artifactDigestHex: params.artifact.artifactDigestHex,
      testSuiteVersion: PLAYTEST_SUITE_VERSION,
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
          screenshotPath: frameFor(vp.id),
        })),
      ),
      contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 12,
      createdAt: new Date().toISOString(),
    });
  };

  const resolveEnvSpy = vi.fn(async () => ({
    driverKind: "browser_electron" as const,
    os: process.platform,
    browserVersion: "electron-35/chromium-134",
    deviceClass: "desktop_viewport_emulation" as const,
    viewport: "desktop_and_mobile" as const,
    renderMode: "unknown" as const,
    gpuRenderer: "electron-osr;worker-e2e",
    inputMode: "keyboard_mouse_and_touch" as const,
    isRealTargetDevice: false,
  }));
  const runMilestonesSpy = vi.fn(async (req: Parameters<SharedBrowserVerificationTransport["runMilestones"]>[0]) =>
    req.milestones
      .filter((m) => m.applicable)
      .map((m) => ({
        driverKind: "browser_electron" as const,
        milestone: m.milestone,
        tick: m.actionTrace.totalTicks,
        elapsedSec: m.actionTrace.totalTicks / 60,
        metrics: { mobileViewportVerified: true, score: 42, viewportsVerified: 2 },
        events: [],
        mobileObservation: {
          driverKind: "browser_electron" as const,
          milestone: m.milestone,
          tick: m.actionTrace.totalTicks,
          elapsedSec: m.actionTrace.totalTicks / 60,
          metrics: { mobileViewportVerified: true, score: 42 },
          events: [],
        },
      })),
  );

  const sharedVerificationTransport: SharedBrowserVerificationTransport = {
    driverKind: "browser_electron",
    driverVersion: "electron-shared-verification@1.0.0",
    resolveEnvironmentProfile: resolveEnvSpy,
    runMilestones: runMilestonesSpy,
  };

  const bridge = new StudioWorkerBridge({
    workerEntryPath: "unused-in-mock",
    engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, run: playtestRun },
    sharedVerificationTransport,
  });

  try {
    await bridge.start();
    const created = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: projectDir,
      name: "Worker Phase3 E2E",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };

    const v1 = await bridge.call<{ committed: boolean }>("ensureV1Bootstrapped", ids);
    expect(v1.committed).toBe(true);

    const snapAfterV1 = await bridge.call<StudioProjectSnapshot>("getProjectState");
    const v2Suite = await bridge.call<{ committed: boolean; errorMessage?: string }>("submitManualFileEdit", {
      ...ids,
      expectedRevision: 1,
      expectedCasVersion: snapAfterV1.pointers.casVersion,
      summary: "Declare shared verification suite",
      edits: [
        {
          path: VERIFICATION_SUITE_REL_PATH,
          content: JSON.stringify(
            {
              schemaVersion: 1,
              requirementVersion: "req-worker-e2e",
              suite: {
                schemaVersion: 1,
                suiteId: "worker-shared-suite",
                suiteVersion: "1.0.0",
                projectId: ids.projectId,
                milestones: [
                  {
                    milestone: "first_impression",
                    label: "Dual viewport ready",
                    applicable: true,
                    entityIds: [],
                    requirementIds: ["REQ-BOOT"],
                    actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 8, events: [] },
                    assertions: [
                      {
                        assertionId: "dual_vp",
                        milestone: "first_impression",
                        label: "Mobile viewport verified",
                        requirementId: "REQ-BOOT",
                        metricPath: "metrics.mobileViewportVerified",
                        operator: "eq",
                        expected: true,
                        severity: "hard_defect",
                      },
                    ],
                  },
                  {
                    milestone: "core_action",
                    label: "Core action",
                    applicable: false,
                    notApplicableReason: "Boot-only worker fixture",
                    entityIds: [],
                    requirementIds: [],
                    actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
                    assertions: [],
                  },
                  {
                    milestone: "intentional_error",
                    label: "Intentional error",
                    applicable: false,
                    notApplicableReason: "Boot-only worker fixture",
                    entityIds: [],
                    requirementIds: [],
                    actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
                    assertions: [],
                  },
                  {
                    milestone: "success",
                    label: "Success",
                    applicable: false,
                    notApplicableReason: "Boot-only worker fixture",
                    entityIds: [],
                    requirementIds: [],
                    actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
                    assertions: [],
                  },
                  {
                    milestone: "failure_recovery",
                    label: "Failure recovery",
                    applicable: false,
                    notApplicableReason: "Boot-only worker fixture",
                    entityIds: [],
                    requirementIds: [],
                    actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
                    assertions: [],
                  },
                  {
                    milestone: "restart_continue",
                    label: "Restart continue",
                    applicable: false,
                    notApplicableReason: "Boot-only worker fixture",
                    entityIds: [],
                    requirementIds: [],
                    actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
                    assertions: [],
                  },
                ],
              },
            },
            null,
            2,
          ),
        },
      ],
    });
    expect(v2Suite.committed, v2Suite.errorMessage).toBe(true);

    // 1. runFullShipVerification routes through StudioWorkerBridge -> sharedVerificationTransport (browser_electron)
    const ship = await bridge.call<{ ok: boolean; promotable: boolean; revision: number }>(
      "runFullShipVerification",
      { ...ids, revision: 2 },
    );
    expect(ship).toMatchObject({ ok: true, promotable: true, revision: 2 });
    expect(resolveEnvSpy).toHaveBeenCalledTimes(1);
    expect(runMilestonesSpy).toHaveBeenCalledTimes(1);

    const evSummary = await bridge.call<{ evidence: { assertions: Array<{ id: string; passed: boolean; message?: string }> } }>(
      "getRevisionEvidence",
      { ...ids, revision: 2 },
    );
    const sharedAssertion = evSummary.evidence.assertions.find((a) => a.id === "pressmake.shared-ship-verification");
    expect(sharedAssertion?.passed).toBe(true);
    const cas = new LocalCasStore(path.join(projectDir, ".pressmake", "cas"));
    await cas.init();
    const evStore = new CasVerificationEvidenceStore({ store: cas, projectId: ids.projectId });
    const verifiedCas = await evStore.loadAndVerifyEvidence(sharedAssertion!.message!);
    expect(verifiedCas.valid).toBe(true);
    expect(verifiedCas.evidence?.driverKind).toBe("browser_electron");

    // 2. Desktop asset adoption routes through CreatorSession undo stack & matches promoteToRevision CAS sealing!
    const snapV2 = await bridge.call<StudioProjectSnapshot>("getProjectState");
    const v2BoatHash = snapV2.assetsManifest!.slots.find((s) => s.slotId === "hero-boat")!.adoptedHash;

    // Raw hash patch via dispatchEditCommand MUST still be rejected!
    const creatorBefore = await bridge.call<{
      projectSessionEpoch: number;
      documentRevision: number;
      undoCount: number;
    }>("getCreatorSessionState", ids);
    const forged = await bridge.call<{ result: { status: string; rejectionCode?: string } }>(
      "dispatchEditCommand",
      {
        ...ids,
        command: {
          operationId: "forged-asset-hash",
          projectSessionEpoch: creatorBefore.projectSessionEpoch,
          expectedDocumentRevision: creatorBefore.documentRevision,
          target: { kind: "asset_slot", slotId: "hero-boat" },
          patch: { adoptedHash: sha256Hex("forged"), adoptedPath: "assets/hero-boat.png" },
          applyPolicy: "live",
          source: "inspector",
        },
      },
    );
    expect(forged.result.status).toBe("rejected");
    expect(forged.result.rejectionCode).toBe("UNDECLARED_TARGET");

    // Local desktop upload routed via importAndAdoptLocalAsset(promoteToRevision: false) enters unified undo stack
    const crimsonBoat = encodePngRgba({ width: 64, height: 64, rgba: new Uint8Array(64 * 64 * 4).fill(210) });
    const crimsonHash = sha256Hex(crimsonBoat);
    const crimsonFile = path.join(fixture.root, "boat-crimson.png");
    await writeFile(crimsonFile, crimsonBoat);

    const stagedAdopt = await bridge.call<{
      committed: boolean;
      sessionAdoption?: {
        result: { status: string };
        contentHash: string;
        snapshot: { canUndo: boolean; undoCount: number; documentView: { assetSlots: Array<{ slotId: string; adoptedHash: string }> } };
      };
    }>("importAndAdoptLocalAsset", {
      ...ids,
      slotId: "hero-boat",
      sourceFilePath: crimsonFile,
      expectedRevision: 2,
      expectedCasVersion: snapV2.pointers.casVersion,
      promoteToRevision: false,
    });
    expect(stagedAdopt.committed).toBe(false);
    expect(stagedAdopt.sessionAdoption?.result.status).toBe("accepted");
    expect(stagedAdopt.sessionAdoption?.contentHash).toBe(crimsonHash);
    expect(stagedAdopt.sessionAdoption?.snapshot.canUndo).toBe(true);
    expect(stagedAdopt.sessionAdoption?.snapshot.undoCount).toBe(1);

    // Undo restores v2 verified boat hash; Redo restores crimson boat hash
    const undone = await bridge.call<{
      result: { status: string };
      snapshot: { undoCount: number; documentView: { assetSlots: Array<{ slotId: string; adoptedHash: string }> } };
    }>("undoEditCommand", ids);
    expect(undone.result.status).toBe("accepted");
    expect(undone.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-boat")?.adoptedHash).toBe(v2BoatHash);

    const redone = await bridge.call<{
      result: { status: string };
      snapshot: { documentView: { assetSlots: Array<{ slotId: string; adoptedHash: string }> } };
    }>("redoEditCommand", ids);
    expect(redone.result.status).toBe("accepted");
    expect(redone.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-boat")?.adoptedHash).toBe(crimsonHash);

    // promoteToRevision seals the verified crimson boat atomically into CAS revision v3
    const promoted = await bridge.call<{ ok: boolean; committedRevision: number | null }>(
      "createCreatorCheckpoint",
      { ...ids, promoteToRevision: true, label: "Promote desktop verified boat" },
    );
    expect(promoted).toMatchObject({ ok: true, committedRevision: 3 });

    // Direct desktop adoptVerifiedAssetToSession RPC also works over studio-worker
    const emeraldBoat = encodePngRgba({ width: 64, height: 64, rgba: new Uint8Array(64 * 64 * 4).fill(90) });
    const emeraldHash = sha256Hex(emeraldBoat);
    const emeraldFile = path.join(fixture.root, "boat-emerald.png");
    await writeFile(emeraldFile, emeraldBoat);
    const directAdopt = await bridge.call<{
      result: { status: string };
      contentHash: string;
      snapshot: { canUndo: boolean; undoCount: number };
    }>("adoptVerifiedAssetToSession", {
      ...ids,
      slotId: "hero-boat",
      sourceFilePath: emeraldFile,
      label: "Direct session verified adoption",
    });
    expect(directAdopt.result.status).toBe("accepted");
    expect(directAdopt.contentHash).toBe(emeraldHash);
    expect(directAdopt.snapshot.canUndo).toBe(true);
    expect(directAdopt.snapshot.undoCount).toBe(2);

    // Undo restores v3 crimson boat cleanly
    const undoneToV3 = await bridge.call<{
      result: { status: string };
      snapshot: { documentView: { assetSlots: Array<{ slotId: string; adoptedHash: string }> } };
    }>("undoEditCommand", ids);
    expect(undoneToV3.result.status).toBe("accepted");
    expect(undoneToV3.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-boat")?.adoptedHash).toBe(crimsonHash);

    // P2-1: Desktop worker injects shared `<userData>/media-jobs.sqlite` and NEVER creates a project-local ghost DB!
    await expect(lstat(path.join(projectDir, ".pressmake", "media-jobs.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(path.join(fixture.root, "media-jobs.sqlite"))).isFile()).toBe(true);
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
}, 60_000);
