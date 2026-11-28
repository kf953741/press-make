import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { CodexCodingSession } from "@pressmake/agent";
import type { RuntimeEvent } from "@pressmake/protocol";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { expect, it, vi } from "vitest";
import { IPC_CHANNELS, WORKBENCH_ORIGIN } from "../shared/ipc-contract.js";
import { DesktopAiRuntime } from "./ai-runtime.js";
import { registerDesktopIpc } from "./ipc.js";
import type { StudioWorkerBridge } from "./worker-bridge.js";

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock("electron", () => ({
  app: { getPath: () => os.tmpdir() },
  dialog: {},
  ipcMain: {
    handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

it("redacts desktop assistant deltas across interleaved tool events", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ai-ipc-"));
  const secret = "fixture-other-provider-8910";
  const secretStore = new InMemorySecretStore();
  const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath: path.join(root, "ai.json") });
  const timestamp = new Date().toISOString();
  const attemptId = "att-desktop-redact";
  const run = vi.spyOn(CodexCodingSession.prototype, "run").mockImplementationOnce(async (_req, emit) => {
    const base = { attemptId, timestamp };
    const tool = { ...base, callId: "tool-1", toolName: "fixture-tool" };
    emit?.({ ...base, type: "assistant_delta", text: "before " + secret.slice(0, 7) });
    emit?.({ ...tool, type: "tool_started" });
    emit?.({ ...base, type: "assistant_delta", text: secret.slice(7, 13) });
    emit?.({ ...tool, type: "tool_finished", ok: false, durationMs: 1, errorMessage: secret });
    emit?.({ ...base, type: "assistant_delta", text: secret.slice(13) + " after" });
    return {
      attemptId,
      disposition: "settled",
      settled: true,
      cancelled: false,
      finalText: "before " + secret + " after",
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      provider: "codex-cli",
      modelId: "fixture",
      snapshot: await new CodexCodingSession().exportSnapshot(),
    };
  });
  try {
    await secretStore.setSecret("custom-openai", secret);
    await runtime.saveSettings({ activeEngine: "codex-cli", codex: { enabled: true } });
    const events: RuntimeEvent[] = [];
    const result = await runtime.runAgentTurn({
      project: {
        projectId: "proj-desktop-redact",
        name: "Fixture",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static",
        createdAt: timestamp,
      },
      skillPaths: [],
      request: {
        attemptId,
        command: {
          commandId: "cmd-desktop-redact",
          projectId: "proj-desktop-redact",
          expectedRevision: 1,
          expectedCasVersion: 1,
          workerEpoch: 1,
          kind: "edit",
          prompt: "Check tool output",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: timestamp,
        },
        workspaceDir: root,
        systemPrompt: "Game agent",
        userPrompt: "Check tool output",
      },
    }, (event) => events.push(event), new AbortController().signal);

    expect(events.map((event) => event.type)).toEqual(["tool_started", "tool_finished", "assistant_delta"]);
    expect(events[1]).toMatchObject({ errorMessage: "[REDACTED_SECRET]" });
    expect(events[2]).toMatchObject({ text: "before [REDACTED_SECRET] after" });
    expect(result.finalText).toBe("before [REDACTED_SECRET] after");
  } finally {
    run.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("applies open A, queued close, and open B in IPC invocation order", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-"));
  const dirA = path.join(root, "a");
  const dirB = path.join(root, "b");
  const sessionA = "11111111-1111-4111-8111-111111111111";
  const sessionB = "22222222-2222-4222-8222-222222222222";
  const mainFrame = { url: `${WORKBENCH_ORIGIN}/index.html` };
  const sender = { mainFrame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: mainFrame }, ...args);
  let markOpenAStarted!: () => void;
  const openAStarted = new Promise<void>((resolve) => { markOpenAStarted = resolve; });
  let releaseOpenA!: () => void;
  const openAHeld = new Promise<void>((resolve) => { releaseOpenA = resolve; });
  const call = vi.fn(async (method: string, req?: { projectDir?: string }) => {
    if (method === "openProject") {
      const isA = req?.projectDir === dirA;
      if (isA) {
        markOpenAStarted();
        await openAHeld;
      }
      return {
        project: { projectId: isA ? "proj-a" : "proj-b" },
        projectSessionId: isA ? sessionA : sessionB,
        workspaceDir: req?.projectDir,
      };
    }
    if (method === "closeProject") return { ok: true };
    if (method === "startPreview") return { projectSessionId: sessionB, origin: "http://127.0.0.1:45678" };
    throw new Error(`Unexpected Worker call: ${method}`);
  });
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: root,
    isPackaged: false,
  });
  try {
    await Promise.all([mkdir(dirA), mkdir(dirB)]);
    const openA = invoke(IPC_CHANNELS.openProject, { projectDir: dirA, autoBootstrapV1: false });
    await openAStarted;
    const close = invoke(IPC_CHANNELS.closeProject);
    const openB = invoke(IPC_CHANNELS.openProject, { projectDir: dirB, autoBootstrapV1: false });
    releaseOpenA();

    const [a, closed, b] = await Promise.all([openA, close, openB]);
    expect(a).toMatchObject({ projectSessionId: sessionA });
    expect(closed).toEqual({ ok: true });
    expect(b).toMatchObject({ projectSessionId: sessionB });
    expect(call.mock.calls.map(([method, req]) => [method, req?.projectDir])).toEqual([
      ["openProject", dirA],
      ["closeProject", undefined],
      ["openProject", dirB],
    ]);
    await expect(invoke(IPC_CHANNELS.startPreview, {
      projectId: "proj-b",
      projectSessionId: sessionB,
    })).resolves.toMatchObject({ projectSessionId: sessionB });
    expect(controller.getActivePreviewOrigin()).toBe("http://127.0.0.1:45678");
  } finally {
    releaseOpenA();
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
