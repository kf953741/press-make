import { mkdir, mkdtemp, lstat, rm, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PlaytestExecutor } from "@pressmake/core";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { makeInitialEmptySessionSnapshot, type StudioProjectSnapshot } from "@pressmake/studio-host";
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

it("cancels a timed-out manual edit using the same turn token sent to the Worker", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-manual-timeout-"));
  const received: MainToWorkerRpcRequest[] = [];
  fixture.attach = (port) => {
    port.on("message", ({ data }) => {
      const req = data as MainToWorkerRpcRequest;
      if (req.type !== "rpc_request") return;
      received.push(req);
      if (req.method !== "submitManualFileEdit") {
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
    await expect(bridge.call("submitManualFileEdit", { turnToken: "manual-editor" }, 25)).rejects.toThrow(/timed out/);
    await expect(bridge.call("submitManualFileEdit", {}, 25)).rejects.toThrow(/timed out/);
    expect(received.map(({ method }) => method)).toEqual([
      "submitManualFileEdit", "cancelActiveTurn", "submitManualFileEdit", "cancelActiveTurn",
    ]);
    expect(received[0]?.params).toEqual({ turnToken: "manual-editor" });
    expect(received[1]?.params).toEqual(received[0]?.params);
    expect(received[2]?.params).toEqual({ turnToken: received[2]?.id });
    expect(received[3]?.params).toEqual(received[2]?.params);
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});
