import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { expect, it, vi } from "vitest";
import { IPC_CHANNELS, WORKBENCH_ORIGIN } from "../shared/ipc-contract.js";
import { registerDesktopIpc } from "./ipc.js";
import type { StudioWorkerBridge } from "./worker-bridge.js";

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock("electron", () => ({
  app: {},
  dialog: {},
  ipcMain: {
    handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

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
