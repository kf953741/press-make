import { mkdir, mkdtemp, lstat, rm, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { UnifiedHostToolCallbacks } from "@pressmake/agent";
import type { PlaytestExecutor } from "@pressmake/core";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { makeInitialEmptySessionSnapshot, StudioHost, type StudioProjectSnapshot } from "@pressmake/studio-host";
import { expect, it, vi } from "vitest";
import { attachStudioHost } from "../worker/studio-worker.js";
import type { MainToWorkerRpcRequest } from "../shared/ipc-contract.js";
import type { DesktopAiRuntime, MainAgentTurnRequest } from "./ai-runtime.js";
import { StudioWorkerBridge } from "./worker-bridge.js";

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
      input: { externalStagingBaseDir?: string },
      [port]: [Port],
    ) {
      fixture.attach!(port, undefined, undefined, undefined, input.externalStagingBaseDir);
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
    ) => {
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
    playtest: { suiteVersion: "1.0.0", run: playtest },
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
    }, 10_000, candidateAbort.signal);
    const cancelled = expect(candidate).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(buildSignal).toBeDefined(), { timeout: 5_000 });
    candidateAbort.abort();
    await cancelled;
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
    }, 10_000, playingAbort.signal);
    const stoppedPlaytest = expect(playing).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(playtestSignal).toBeDefined(), { timeout: 5_000 });
    playingAbort.abort();
    await stoppedPlaytest;
    expect(playtestSignal?.aborted).toBe(true);

    const reuse = {
      projectId: project.project.projectId, projectSessionId: project.projectSessionId,
      expectedRevision: 0, expectedCasVersion: 0,
    };
    const first = bridge.call("submitPlanTurn", { ...reuse, prompt: "first plan", turnToken: "plan-one" }, 10_000);
    const firstRejected = expect(first).rejects.toMatchObject({ name: "AbortError" });
    const second = bridge.call("submitPlanTurn", { ...reuse, prompt: "second plan", turnToken: "plan-two" }, 10_000);
    await vi.waitFor(() => expect([...runs.keys()].sort()).toEqual(["plan-one", "plan-two"]), { timeout: 5_000 });
    const stop = await bridge.call("cancelActiveTurn", {
      projectId: project.project.projectId, projectSessionId: project.projectSessionId, turnToken: "plan-one",
    });
    expect(stop).toMatchObject({ outcome: "cancelled" });
    await firstRejected;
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
});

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
    playtest: { suiteVersion: "1.0.0", async run() { throw new Error("Unexpected Playtest"); } },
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
    playtest: { suiteVersion: "1.0.0", async run() { throw new Error("Unexpected Playtest"); } },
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
      workerEntryPath: "fixture", engineOptions: {}, playtest: { suiteVersion: "1.0.0", run: playtest },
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
    playtest: { suiteVersion: "1.0.0", async run() { throw new Error("Unexpected Playtest"); } },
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
      testSuiteVersion: "1.0.0",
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
    playtest: { suiteVersion: "1.0.0", run: playtest },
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
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});
