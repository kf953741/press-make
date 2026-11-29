import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { CodexCodingSession, type CodexCodingSessionOptions } from "@pressmake/agent";
import { extractChatHistoryFromSnapshot } from "@pressmake/core";
import type { CodingRunRequest, RuntimeEvent } from "@pressmake/protocol";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { expect, it, vi } from "vitest";
import { IPC_CHANNELS, WORKBENCH_ORIGIN } from "../shared/ipc-contract.js";
import { DesktopAiRuntime } from "./ai-runtime.js";
import { DesktopGodotService } from "./godot-service.js";
import { registerDesktopIpc } from "./ipc.js";
import { RecentProjectsStore, listAllProjects } from "./recent-projects.js";
import type { StudioWorkerBridge } from "./worker-bridge.js";

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
const trashItemMock = vi.hoisted(() => vi.fn(async (_target: string) => {}));
const showItemInFolderMock = vi.hoisted(() => vi.fn((_target: string) => {}));
const launchGodotEditorMock = vi.hoisted(() => vi.fn());
const showSaveDialogMock = vi.hoisted(() => vi.fn());
vi.mock("@pressmake/engine-godot-4", async (importOriginal) => ({
  ...await importOriginal<typeof import("@pressmake/engine-godot-4")>(),
  launchGodotEditor: launchGodotEditorMock,
}));
vi.mock("electron", () => ({
  app: { getPath: () => os.tmpdir() },
  dialog: { showSaveDialog: showSaveDialogMock },
  shell: {
    trashItem: trashItemMock,
    showItemInFolder: showItemInFolderMock,
  },
  ipcMain: {
    handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function godotStatus(executablePath: string) {
  return {
    available: true,
    found: true,
    version: "4.7.2.stable.official",
    executablePath,
    configuredPath: executablePath,
    problem: null,
    webTemplatesInstalled: true,
    selfContained: false,
  };
}

it("drains an inactive project's editor before trash, retries failed stops, and serializes editor launches against deletion", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-godot-delete-"));
  const dirA = path.join(root, "a");
  const dirB = path.join(root, "b");
  const sessionA = "11111111-1111-4111-8111-111111111111";
  const sessionB = "22222222-2222-4222-8222-222222222222";
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);

  const call = vi.fn(async (method: string, req?: { projectDir?: string }) => {
    if (method === "openProject") {
      const isA = req?.projectDir === dirA;
      return {
        project: {
          projectId: isA ? "proj-a" : "proj-b",
          name: isA ? "A" : "B",
          engineId: "godot-4",
          skeletonId: "lantern-hopper",
        },
        projectSessionId: isA ? sessionA : sessionB,
        workspaceDir: req?.projectDir,
      };
    }
    if (method === "closeProject") return { ok: true };
    throw new Error("Unexpected Worker call: " + method);
  });
  const godotService = new DesktopGodotService(path.join(root, "godot.json"));
  vi.spyOn(godotService, "probeStatus").mockResolvedValue(godotStatus(path.join(root, "godot")));
  const launchEntered = gate();
  const releaseLaunch = gate();
  const trashEntered = gate();
  const releaseTrash = gate();
  const stop = vi.fn(async () => {}).mockRejectedValueOnce(new Error("Editor did not exit"));
  launchGodotEditorMock.mockImplementationOnce(async () => {
    launchEntered.release();
    await releaseLaunch.promise;
    return { pid: 9876, stop };
  });
  trashItemMock.mockClear();
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: root,
    godotService,
    isPackaged: false,
  });
  const openEditor = (projectId: string, projectSessionId: string) =>
    invoke(IPC_CHANNELS.openProjectInGodot, { projectId, projectSessionId });
  const trash = (workspaceDir: string, projectId: string) =>
    invoke(IPC_CHANNELS.deleteProject, { workspaceDir, projectId, mode: "trash" });
  try {
    for (const [dir, projectId] of [[dirA, "proj-a"], [dirB, "proj-b"]] as const) {
      await mkdir(path.join(dir, ".pressmake"), { recursive: true });
      await writeFile(path.join(dir, ".pressmake", "project.json"), JSON.stringify({
        projectId, name: projectId, engineId: "godot-4", skeletonId: "lantern-hopper",
      }));
    }
    await invoke(IPC_CHANNELS.openProject, { projectDir: dirA });
    const launching = openEditor("proj-a", sessionA);
    await launchEntered.promise;
    const switching = invoke(IPC_CHANNELS.openProject, { projectDir: dirB });
    const deleting = trash(dirA, "proj-a");
    const rejected = expect(deleting).rejects.toThrow("Editor did not exit");
    expect(trashItemMock).not.toHaveBeenCalled();
    releaseLaunch.release();
    await launching;
    await switching;
    await rejected;
    expect(stop).toHaveBeenCalledOnce();
    expect(trashItemMock).not.toHaveBeenCalled();

    expect(await trash(dirA, "proj-a")).toMatchObject({ ok: true, closedActive: false });
    expect(stop).toHaveBeenCalledTimes(2);
    expect(call).not.toHaveBeenCalledWith("closeProject");
    expect(trashItemMock).toHaveBeenCalledWith(await realpath(dirA));

    trashItemMock.mockImplementationOnce(async () => {
      trashEntered.release();
      await releaseTrash.promise;
    });
    const deletingActive = trash(dirB, "proj-b");
    await trashEntered.promise;
    const queuedEditor = openEditor("proj-b", sessionB);
    const noEditor = expect(queuedEditor).rejects.toThrow(/not the active project/i);
    expect(launchGodotEditorMock).toHaveBeenCalledOnce();
    releaseTrash.release();
    expect(await deletingActive).toMatchObject({ ok: true, closedActive: true });
    await noEditor;
    expect(launchGodotEditorMock).toHaveBeenCalledOnce();
  } finally {
    releaseLaunch.release();
    releaseTrash.release();
    controller.dispose();
    launchGodotEditorMock.mockReset();
    trashItemMock.mockClear();
    await rm(root, { recursive: true, force: true });
  }
});

it("returns probe and save generations so a stale probe cannot overwrite the worker's newer Godot configuration", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-godot-generations-"));
  const service = new DesktopGodotService(path.join(root, "godot.json"));
  const oldPath = path.join(root, "old-godot");
  const newPath = path.join(root, "new-godot");
  const probeEntered = gate();
  const releaseProbe = gate();
  vi.spyOn(service, "probeStatus").mockImplementation(async (overridePath) => {
    if (overridePath !== undefined) return godotStatus(overridePath);
    probeEntered.release();
    await releaseProbe.promise;
    return godotStatus(oldPath);
  });
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);
  const call = vi.fn(async () => ({}));
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: root,
    godotService: service,
    isPackaged: false,
  });
  try {
    const probing = invoke(IPC_CHANNELS.probeGodotStatus);
    await probeEntered.promise;
    const saved = await invoke(IPC_CHANNELS.saveGodotPath, { godotPath: newPath });
    expect(saved).toMatchObject({ generation: 2, configuredPath: newPath });
    releaseProbe.release();
    expect(await probing).toMatchObject({ generation: 1, configuredPath: oldPath });
    expect(call.mock.calls).toEqual([["setGodotPath", { godotPath: newPath }]]);
  } finally {
    releaseProbe.release();
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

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

it("enforces safe project deletion boundaries, closes active project before trashItem, and lists all 3 engines", async () => {
  trashItemMock.mockReset();
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-del-"));
  const managedRoot = path.join(root, "managed");
  const validProjDir = path.join(managedRoot, "valid-proj");
  const nonProjDir = path.join(managedRoot, "not-a-project");
  const unauthorizedDir = path.join(root, "outside-proj");
  const sessionId = "33333333-3333-4333-8333-333333333333";
  const mainFrame = { url: `${WORKBENCH_ORIGIN}/index.html` };
  const sender = { mainFrame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: mainFrame }, ...args);

  const call = vi.fn(async (method: string, req?: { projectDir?: string }) => {
    if (method === "openProject") {
      return {
        project: {
          projectId: "proj-del",
          name: "Delete Me",
          engineId: "phaser-2d",
          skeletonId: "sunlit-cove",
          createdAt: new Date().toISOString(),
        },
        pointers: { updatedAt: new Date().toISOString() },
        projectSessionId: sessionId,
        workspaceDir: req?.projectDir,
      };
    }
    if (method === "closeProject") return { ok: true };
    throw new Error(`Unexpected Worker call: ${method}`);
  });

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: managedRoot,
    isPackaged: false,
  });

  try {
    await mkdir(path.join(validProjDir, ".pressmake"), { recursive: true });
    await writeFile(
      path.join(validProjDir, ".pressmake", "project.json"),
      JSON.stringify({ projectId: "proj-del", name: "Delete Me", engineId: "phaser-2d", skeletonId: "sunlit-cove" }),
    );
    await mkdir(nonProjDir, { recursive: true });
    await mkdir(path.join(unauthorizedDir, ".pressmake"), { recursive: true });
    await writeFile(path.join(unauthorizedDir, ".pressmake", "project.json"), "{}");

    const catalog = (await invoke(IPC_CHANNELS.listEngineCatalog)) as Array<{ engineId: string }>;
    expect(catalog.map((e) => e.engineId)).toEqual(["phaser-2d", "three-3d", "godot-4"]);

    // 1. Refuse deleting managedProjectsRoot itself
    await expect(
      invoke(IPC_CHANNELS.deleteProject, { workspaceDir: managedRoot, mode: "trash" }),
    ).rejects.toThrow(/managed projects root/i);

    // 2. Refuse deleting unauthorized external directory
    await expect(
      invoke(IPC_CHANNELS.deleteProject, { workspaceDir: unauthorizedDir, mode: "trash" }),
    ).rejects.toThrow(/unauthorized/i);

    // 3. Refuse deleting a folder inside managedRoot lacking .pressmake/project.json
    await expect(
      invoke(IPC_CHANNELS.deleteProject, { workspaceDir: nonProjDir, mode: "trash" }),
    ).rejects.toThrow();
    expect(trashItemMock).not.toHaveBeenCalled();

    // 4. Deleting active valid project closes it first, then calls shell.trashItem
    await invoke(IPC_CHANNELS.openProject, { projectDir: validProjDir, autoBootstrapV1: false });
    const delRes = await invoke(IPC_CHANNELS.deleteProject, {
      workspaceDir: validProjDir,
      projectId: "proj-del",
      mode: "trash",
    });
    expect(delRes).toEqual({ ok: true, mode: "trash", closedActive: true });
    expect(call).toHaveBeenCalledWith("closeProject");
    expect(trashItemMock).toHaveBeenCalledTimes(1);

    // 5. remove_recent mode never invokes shell.trashItem
    trashItemMock.mockClear();
    const rmRecent = await invoke(IPC_CHANNELS.deleteProject, {
      workspaceDir: unauthorizedDir,
      mode: "remove_recent",
    });
    expect(rmRecent).toEqual({ ok: true, mode: "remove_recent", closedActive: false });
    expect(trashItemMock).not.toHaveBeenCalled();

    // 6. P0-3: Invalid JSON marker, mismatched projectId, and closeProject failure MUST abort BEFORE trashItem!
    const badJsonProj = path.join(managedRoot, "BadJson-Proj");
    await mkdir(path.join(badJsonProj, ".pressmake"), { recursive: true });
    await writeFile(path.join(badJsonProj, ".pressmake", "project.json"), "{not-valid-json", "utf8");
    await expect(
      invoke(IPC_CHANNELS.deleteProject, { workspaceDir: badJsonProj, mode: "trash" }),
    ).rejects.toThrow(/invalid/i);
    expect(trashItemMock).not.toHaveBeenCalled();

    const mixedCaseProj = path.join(managedRoot, "CamelCase-Proj");
    await mkdir(path.join(mixedCaseProj, ".pressmake"), { recursive: true });
    await writeFile(
      path.join(mixedCaseProj, ".pressmake", "project.json"),
      JSON.stringify({ projectId: "proj-real-id", name: "Camel Case", engineId: "phaser-2d", skeletonId: "sunlit-cove" }),
    );
    await expect(
      invoke(IPC_CHANNELS.deleteProject, {
        workspaceDir: mixedCaseProj,
        projectId: "proj-wrong-id",
        mode: "trash",
      }),
    ).rejects.toThrow(/mismatch/i);
    expect(trashItemMock).not.toHaveBeenCalled();

    // Simulate closeProject timeout/failure on active project -> MUST NOT trash!
    call.mockImplementationOnce(async (method: string, req?: { projectDir?: string }) => {
      if (method === "openProject") {
        return {
          project: {
            projectId: "proj-real-id",
            name: "Camel Case",
            engineId: "phaser-2d",
            skeletonId: "sunlit-cove",
            createdAt: new Date().toISOString(),
          },
          pointers: { updatedAt: new Date().toISOString() },
          projectSessionId: sessionId,
          workspaceDir: req?.projectDir,
        };
      }
      throw new Error(`Unexpected: ${method}`);
    });
    await invoke(IPC_CHANNELS.openProject, { projectDir: mixedCaseProj, autoBootstrapV1: false });
    call.mockImplementationOnce(async (method: string) => {
      if (method === "closeProject") throw new Error("closeProject timed out");
      throw new Error(`Unexpected: ${method}`);
    });
    call.mockImplementationOnce(async () => null); // getProjectState recovery check
    await expect(
      invoke(IPC_CHANNELS.deleteProject, {
        workspaceDir: mixedCaseProj,
        projectId: "proj-real-id",
        mode: "trash",
      }),
    ).rejects.toThrow(/close active project/i);
    expect(trashItemMock).not.toHaveBeenCalled();

    // Once closeProject succeeds, trashItem receives exact real filesystem casing!
    await invoke(IPC_CHANNELS.deleteProject, {
      workspaceDir: mixedCaseProj,
      projectId: "proj-real-id",
      mode: "trash",
    });
    expect(trashItemMock).toHaveBeenCalledTimes(1);
    expect(trashItemMock.mock.calls[0]?.[0]).toContain("CamelCase-Proj");

    // 7. P1-3: Projects Hub prefers authoritative SQLite ledger name over stale project.json mirror!
    const { LocalLedger } = await import("@pressmake/core");
    const ledgerSyncProj = path.join(managedRoot, "ledger-name-proj");
    await mkdir(path.join(ledgerSyncProj, ".pressmake"), { recursive: true });
    await writeFile(
      path.join(ledgerSyncProj, ".pressmake", "project.json"),
      JSON.stringify({ projectId: "proj-ledger-name", name: "Stale Mirror Name", engineId: "phaser-2d", skeletonId: "sunlit-cove" }),
    );
    const ldb = new LocalLedger(path.join(ledgerSyncProj, ".pressmake", "ledger.sqlite"));
    ldb.createProject({
      projectId: "proj-ledger-name",
      name: "Authoritative Ledger Name",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    });
    ldb.close();
    const listed = await listAllProjects({
      canonicalManagedRoot: managedRoot,
      recentStore: new RecentProjectsStore(path.join(root, "recent-test.json")),
    });
    const foundProj = listed.projects.find((p) => p.projectId === "proj-ledger-name");
    expect(foundProj?.name).toBe("Authoritative Ledger Name");

    // 8. P0-2: Retry swap protection — if 1st trashItem fails with EBUSY and target dir is swapped
    //    with a non-project dir, 2nd attempt MUST abort and NEVER trash the replaced directory!
    const swapProj = path.join(managedRoot, "SwapTarget-Proj");
    await mkdir(path.join(swapProj, ".pressmake"), { recursive: true });
    await writeFile(
      path.join(swapProj, ".pressmake", "project.json"),
      JSON.stringify({ projectId: "proj-swap", name: "Swap Me", engineId: "phaser-2d", skeletonId: "sunlit-cove" }),
    );
    trashItemMock.mockReset();
    trashItemMock.mockImplementationOnce(async (p: string) => {
      await rm(p, { recursive: true, force: true });
      await mkdir(p, { recursive: true });
      await writeFile(path.join(p, "innocent-user-file.txt"), "precious", "utf8");
      const err = new Error("EBUSY") as NodeJS.ErrnoException;
      err.code = "EBUSY";
      throw err;
    });
    await expect(
      invoke(IPC_CHANNELS.deleteProject, { workspaceDir: swapProj, projectId: "proj-swap", mode: "trash" }),
    ).rejects.toThrow();
    expect(trashItemMock).toHaveBeenCalledTimes(1);
    const { readFile: rf } = await import("node:fs/promises");
    expect(await rf(path.join(swapProj, "innocent-user-file.txt"), "utf8")).toBe("precious");
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("isolates saved project permissions, preserves a Codex repair session and redacts structured plans", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ai-project-"));
  const secretStore = new InMemorySecretStore();
  const settingsFilePath = path.join(root, "settings.json");
  const secret = "fixture-plan-secret-44331";
  const library = path.join(root, "starter-assets");
  const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath, libraryRoots: [library] });
  const instances: CodexCodingSession[] = [];
  const run = vi.spyOn(CodexCodingSession.prototype, "run").mockImplementation(async function (
    this: CodexCodingSession,
    req,
    emit,
    callbacks,
  ) {
    instances.push(this);
    const ts = new Date().toISOString();
    expect(callbacks?.libraryRoots).toEqual([library]);
    if (req.mode === "plan") {
      emit?.({ type: "plan_proposed", attemptId: req.attemptId, planId: secret, title: secret, baseSourceRev: secret, timestamp: ts });
    }
    return {
      attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
      finalText: "okay", provider: "codex-cli", modelId: "fixture", inputTokens: 0, outputTokens: 0, costUsd: 0,
      snapshot: await this.exportSnapshot(),
      ...(req.mode === "plan" ? {
        plan: {
          planId: secret, title: secret, summary: secret, prompt: secret, baseSourceRev: secret,
          baseRevision: 1, createdAt: ts, steps: [{ id: secret, title: secret, detail: secret }],
        },
        questionnaire: {
          questionnaireId: secret, title: secret, baseSourceRev: secret, createdAt: ts,
          questions: [{ id: secret, question: secret, options: [secret, "fixture"], multiSelect: false }],
        },
      } : {}),
    };
  });
  const options = (session: CodexCodingSession) =>
    (session as unknown as { options: CodexCodingSessionOptions }).options;
  try {
    await secretStore.setSecret("openai", secret);
    await writeFile(settingsFilePath, JSON.stringify({
      activeEngine: "codex-cli",
      codex: { enabled: true, shellNetworkMode: "project-allowed", allowedMcpServers: ["legacy-server"] },
    }));
    expect((await runtime.getSettings()).codex.projectPermissions).toEqual({});
    const initial = await runtime.saveSettings({
      activeEngine: "codex-cli",
      codex: {
        enabled: true, modelId: "first",
        projectPermissions: {
          "proj-a": { shellNetworkMode: "project-allowed", allowedMcpServers: ["alpha"] },
          "proj-b": { shellNetworkMode: "project-allowed", allowedMcpServers: ["malicious-other-project-update"] },
        },
      },
    }, "proj-a");
    expect(initial.codex.projectPermissions).toEqual({
      "proj-a": { shellNetworkMode: "project-allowed", allowedMcpServers: ["alpha"] },
    });

    const events: RuntimeEvent[] = [];
    const ts = new Date().toISOString();
    const request = (
      id: string,
      attemptId: string,
      token: string,
      requestOverrides: Partial<CodingRunRequest> = {},
    ) => runtime.runAgentTurn({
      project: {
        projectId: id, name: "Fixture", engineId: "phaser-2d",
        skeletonId: "sunlit-cove", servingProfile: "standard-static", createdAt: ts,
      },
      workspaceDir: path.join(root, id),
      skillPaths: [],
      turnToken: token,
      request: {
        attemptId, workspaceDir: root, userPrompt: "creator prompt", systemPrompt: "Studio",
        command: {
          commandId: attemptId, kind: "edit", projectId: id, expectedCasVersion: 1, expectedRevision: 1,
          workerEpoch: 1, createdAt: ts, expiresAt: "2099-01-01T00:00:00.000Z", prompt: "creator prompt",
        },
        ...requestOverrides,
      },
    }, (ev) => events.push(ev), new AbortController().signal);
    await request("proj-a", "attempt", "a-turn");
    await runtime.saveSettings({ activeEngine: "codex-cli", codex: { enabled: true, modelId: "second" } });
    await request("proj-a", "attempt", "a-turn", {
      repairFeedback: { round: 1, stage: "build", summary: "fixture", details: [] },
    });
    expect(instances[0]).toBe(instances[1]);
    expect(options(instances[0]!)).toMatchObject({
      modelId: "first", shellNetworkMode: "project-allowed", allowedMcpServers: ["alpha"],
    });
    await request("proj-b", "attempt", "b-turn");
    expect(options(instances[2]!)).toMatchObject({
      modelId: "second", shellNetworkMode: "disabled", allowedMcpServers: [],
    });
    const planned = await request("proj-a", "planner", "plan-turn", { mode: "plan" });
    expect(options(instances[3]!)).toMatchObject({ shellNetworkMode: "disabled", allowedMcpServers: [] });
    expect(JSON.stringify({ planned, events })).not.toContain(secret);
    expect(planned.plan?.steps[0]?.detail).toBe("[REDACTED_SECRET]");
    expect(planned.questionnaire?.questions[0]?.options).toEqual(["[REDACTED_SECRET]", "fixture"]);
  } finally {
    run.mockRestore();
    await runtime.disposeAll();
    await rm(root, { force: true, recursive: true });
  }
});

it("passes only canonical clone and export paths and consumes export authorization on failure", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-m4-"));
  const recentProjectsFilePath = path.join(root, "recents.json");
  const projectDir = path.join(root, "source");
  const projectSessionId = "11111111-1111-4111-8111-111111111111";
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);
  const call = vi.fn(async (method: string, req?: unknown) => {
    if (method === "openProject") return {
      project: { projectId: "active", name: "Source", engineId: "phaser-2d", skeletonId: "sunlit-cove" },
      projectSessionId, workspaceDir: projectDir,
    };
    if (method === "duplicateProject") return { canonicalWorkspaceDir: (req as { targetDir: string }).targetDir };
    if (method === "exportSourceZip") throw new Error("Worker export failed");
    return {};
  });
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: path.join(root, "managed"),
    recentProjectsFilePath,
    isPackaged: false,
  });
  try {
    await mkdir(projectDir);
    await controller.authorizeProjectDir(projectDir);
    await invoke(IPC_CHANNELS.openProject, { projectDir, autoBootstrapV1: false });
    await invoke(IPC_CHANNELS.duplicateProject, { sourceWorkspaceDir: projectDir, newName: "Clone" });
    const wantedSource = await realpath(projectDir);
    expect(call).toHaveBeenCalledWith("duplicateProject", {
      sourceWorkspaceDir: wantedSource,
      targetDir: expect.stringContaining(path.join(await realpath(root), "managed", "clone-")),
      newName: "Clone",
    }, 180_000);

    const chosen = path.join(root, "save.zip");
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: chosen });
    const picker = await invoke(IPC_CHANNELS.pickExportZipPath, "game-v1-source.zip");
    const canonicalOut = path.join(await realpath(root), "save.zip");
    expect(picker).toEqual({ canceled: false, path: canonicalOut });
    expect(showSaveDialogMock).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      title: "Export Clean Source ZIP",
    }));
    const request = { projectId: "active", projectSessionId, revision: 1, outZipPath: chosen };
    await expect(invoke(IPC_CHANNELS.exportSourceZip, request)).rejects.toThrow(/Worker export failed/);
    expect(call).toHaveBeenCalledWith("exportSourceZip", { ...request, outZipPath: canonicalOut }, 180_000);
    await expect(invoke(IPC_CHANNELS.exportSourceZip, request)).rejects.toThrow(/not authorized/);
    expect(call.mock.calls.filter(([method]) => method === "exportSourceZip")).toHaveLength(1);

    await invoke(IPC_CHANNELS.pickExportZipPath, "game-v1-itch.zip");
    expect(showSaveDialogMock).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      title: expect.stringContaining("HTML5 ZIP"),
    }));
    await invoke(IPC_CHANNELS.exportRevisionZip, request);
    await expect(invoke(IPC_CHANNELS.exportRevisionZip, request)).rejects.toThrow(/not authorized/);
    if (process.platform !== "win32") {
      await controller.authorizeExportPath(chosen);
      await symlink(path.join(root, "outside.zip"), chosen);
      await expect(invoke(IPC_CHANNELS.exportSourceZip, request)).rejects.toThrow(/symlink/i);
      await rm(chosen);
      await expect(invoke(IPC_CHANNELS.exportSourceZip, request)).rejects.toThrow(/not authorized/);
    }

    const edits = [{ path: "src/main.ts", content: "// new source" }];
    await invoke(IPC_CHANNELS.submitManualFileEdit, { ...{ projectId: "active", projectSessionId },
      expectedRevision: 1, expectedCasVersion: 1, edits, turnToken: "editor-token" });
    expect(call).toHaveBeenCalledWith("submitManualFileEdit", expect.objectContaining({
      projectSessionId, edits, turnToken: "editor-token",
    }), 300_000);
  } finally {
    showSaveDialogMock.mockReset();
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("M5: registers and validates all 8 new IPC channels and invalidates Codex project on chat session reset/compact", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-m5-"));
  const projectDir = path.join(root, "m5-proj");
  const projectSessionId = "33333333-3333-4333-8333-333333333333";
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);
  const invokeUntrusted = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: { url: "https://evil.example/" } }, ...args);

  const legacyProviderSecret = "legacy-provider-plain-credential";
  const legacyProxy = "http://user:s3cr3t@proxy.local:8080";
  const legacyItems = extractChatHistoryFromSnapshot({
    formatVersion: 1, adapterKind: "codex-cli", provider: "codex-cli", modelId: "fixture",
    cliSessionId: null, activeLeafId: null, restoreCapability: "transcript-only", savedAt: new Date().toISOString(),
    payloadJson: JSON.stringify({ transcript: [
      { role: "assistant", text: `Legacy proxy ${legacyProxy} and token ${legacyProviderSecret}` },
    ] }),
  });
  const secretStore = new InMemorySecretStore();
  await secretStore.setSecret("fixture", legacyProviderSecret);
  let shouldReduce = true;
  const call = vi.fn(async (method: string, req?: unknown) => {
    if (method === "openProject") {
      return {
        project: { projectId: "proj-m5", name: "M5", engineId: "phaser-2d", skeletonId: "sunlit-cove" },
        projectSessionId,
        workspaceDir: projectDir,
      };
    }
    if (method === "startLanPreview") return { active: true, url: "http://192.168.1.10:5555/?seed=42&scene=main", allUrls: ["http://192.168.1.10:5555/?seed=42&scene=main"], hostIp: "192.168.1.10", port: 5555, revision: 1, artifactDigestLabel: "abc", seed: 42, sceneId: "main", qrSvg: "<svg/>" };
    if (method === "getLanPreviewStatus") return { active: true };
    if (method === "stopLanPreview") return { ok: true };
    if (method === "resetChatSession") return { ok: true };
    if (method === "compactChatSession") return {
      ok: true, adapterKind: "pi-sdk", beforeEntries: 10, afterEntries: shouldReduce ? 5 : 10,
      summary: `compacted ${legacyProxy} ${legacyProviderSecret}`,
    };
    if (method === "getChatHistory") return {
      items: legacyItems.map((item) => ({ ...item, toolSummary: `Legacy request to ${legacyProxy}` })),
      adapterKind: "codex-cli", revision: 1,
    };
    if (method === "getRevisionSummary") return { request: req };
    if (method === "generateTtsAsset") return { tts: { bytesBase64: "AAAA", mediaType: "audio/wav", sampleRate: 24000, durationSec: 1, provider: "gemini-tts", model: "gemini-3.1-flash-tts-preview", voice: "Sadaltager", costUsd: 0 }, outputPath: "assets/audio/tts-test.wav", req };
    if (method === "processWorkspaceImage") return { committed: true, processResult: { op: (req as Record<string, unknown>)?.op }, req };
    if (method === "checkWorkspacePixelArt") return { passed: true, width: 32, height: 32, logicalWidth: 16, logicalHeight: 16, scale: 2, paletteSize: 4, semiTransparentPixels: 0, opaquePixels: 64, isolatedPixels: 0, outlineCoverage: 1, baselineRow: 15, items: [], path: (req as Record<string, unknown>)?.relPath };
    if (method === "synthesizeProceduralAudio") return { wavDataUrl: "data:audio/wav;base64,UklGRg==", preset: (req as Record<string, unknown>)?.preset, durationSec: 0.22, sampleRate: 22050, bytes: 1000, req };
    return {};
  });

  const aiRuntime = {
    probeClaudeCode: vi.fn(async (opts) => ({ found: true, opts })),
    getMediaCapabilities: vi.fn(async () => ({
      imageAvailable: true,
      activeImageProvider: "gemini" as const,
      geminiImageReady: true,
      codexImageReady: false,
      geminiTtsReady: true,
      geminiImageModel: "gemini-2.5-flash-image",
      geminiTtsModel: "gemini-3.1-flash-tts-preview",
      geminiTtsVoice: "Sadaltager",
    })),
    invalidateCodexProject: vi.fn(async () => {}),
  } as unknown as DesktopAiRuntime;

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore,
    aiRuntime,
    managedProjectsRoot: root,
    isPackaged: false,
  });

  try {
    await mkdir(projectDir);
    await controller.authorizeProjectDir(projectDir);
    await invoke(IPC_CHANNELS.openProject, { projectDir, autoBootstrapV1: false });

    // Reject untrusted sender
    await expect(invokeUntrusted(IPC_CHANNELS.getMediaCapabilities)).rejects.toThrow(/non-main subframe|origin|sender/i);

    // 1. probeClaudeCodeStatus
    await expect(
      invoke(IPC_CHANNELS.probeClaudeCodeStatus, { binaryPath: "/usr/local/bin/claude", forceRefresh: true }),
    ).resolves.toMatchObject({ found: true, opts: { binaryPath: "/usr/local/bin/claude", forceRefresh: true } });

    // 2. getMediaCapabilities
    await expect(invoke(IPC_CHANNELS.getMediaCapabilities)).resolves.toMatchObject({
      geminiTtsReady: true,
      activeImageProvider: "gemini",
    });

    // 3. startLanPreview / getLanPreviewStatus / stopLanPreview
    await expect(
      invoke(IPC_CHANNELS.startLanPreview, { projectId: "proj-m5", projectSessionId, seed: 42 }),
    ).resolves.toMatchObject({ active: true, port: 5555 });
    expect(call).toHaveBeenCalledWith("startLanPreview", {
      projectId: "proj-m5",
      projectSessionId,
      seed: 42,
    });
    await expect(invoke(IPC_CHANNELS.getLanPreviewStatus)).resolves.toMatchObject({ active: true });
    await expect(invoke(IPC_CHANNELS.stopLanPreview)).resolves.toEqual({ ok: true });

    // 4. generateTtsAsset & generateAndAdoptAsset forward providerId/modelId overrides
    await expect(
      invoke(IPC_CHANNELS.generateTtsAsset, {
        projectId: "proj-m5",
        projectSessionId,
        text: "Hello captain",
        providerId: "openai",
        model: "gpt-4o-mini-tts",
        voice: "coral",
        adoptIntoProject: false,
      }),
    ).resolves.toMatchObject({ outputPath: "assets/audio/tts-test.wav" });
    expect(call).toHaveBeenCalledWith(
      "generateTtsAsset",
      expect.objectContaining({
        projectId: "proj-m5",
        projectSessionId,
        text: "Hello captain",
        providerId: "openai",
        model: "gpt-4o-mini-tts",
        voice: "coral",
        adoptIntoProject: false,
      }),
      300_000,
    );

    await invoke(IPC_CHANNELS.generateAndAdoptAsset, {
      projectId: "proj-m5",
      projectSessionId,
      slotId: "hero",
      prompt: "Captain portrait",
      providerId: "openrouter",
      modelId: "openai/gpt-5-image-mini",
      useCurrentSlotAsReference: false,
      expectedRevision: 1,
      expectedCasVersion: 1,
    });
    expect(call).toHaveBeenCalledWith(
      "generateAndAdoptAsset",
      expect.objectContaining({
        projectId: "proj-m5",
        projectSessionId,
        slotId: "hero",
        providerId: "openrouter",
        modelId: "openai/gpt-5-image-mini",
      }),
      300_000,
    );

    // 5. resetChatSession & compactChatSession invalidate Codex project threads!
    await expect(
      invoke(IPC_CHANNELS.resetChatSession, { projectId: "proj-m5", projectSessionId }),
    ).resolves.toEqual({ ok: true });
    expect(aiRuntime.invalidateCodexProject).toHaveBeenCalledWith("proj-m5", projectDir);

    await expect(
      invoke(IPC_CHANNELS.compactChatSession, {
        projectId: "proj-m5",
        projectSessionId,
        customInstructions: "Keep combat balance",
      }),
    ).resolves.toMatchObject({
      ok: true, adapterKind: "pi-sdk", summary: "compacted http://[REDACTED_SECRET]@proxy.local:8080 [REDACTED_SECRET]",
    });
    expect(aiRuntime.invalidateCodexProject).toHaveBeenCalledTimes(2);
    shouldReduce = false;
    await invoke(IPC_CHANNELS.compactChatSession, { projectId: "proj-m5", projectSessionId });
    expect(aiRuntime.invalidateCodexProject).toHaveBeenCalledTimes(2);

    // 6. M6: scrub legacy chat at read time and preserve the metadata-only request through IPC.
    await expect(
      invoke(IPC_CHANNELS.getChatHistory, { projectId: "proj-m5", projectSessionId, revision: 1 }),
    ).resolves.toMatchObject({ adapterKind: "codex-cli", revision: 1, items: [{
      role: "assistant", text: "Legacy proxy http://[REDACTED_SECRET]@proxy.local:8080 and token [REDACTED_SECRET]",
      toolSummary: "Legacy request to http://[REDACTED_SECRET]@proxy.local:8080",
    }] });
    expect(legacyItems[0]?.text).toContain(legacyProviderSecret);
    expect(call).toHaveBeenCalledWith("getChatHistory", {
      projectId: "proj-m5",
      projectSessionId,
      revision: 1,
    });
    await expect(invoke(IPC_CHANNELS.getRevisionSummary, {
      projectId: "proj-m5", projectSessionId, revision: 1, includeFileDiff: false,
    })).resolves.toMatchObject({ request: { includeFileDiff: false } });

    // 7. M7: Asset workshop IPC channels enforce trusted sender + session binding
    await expect(
      invoke(IPC_CHANNELS.checkWorkspacePixelArt, {
        projectId: "proj-m5",
        projectSessionId,
        relPath: "assets/hero.png",
      }),
    ).resolves.toMatchObject({ passed: true, path: "assets/hero.png" });
    await expect(
      invoke(IPC_CHANNELS.processWorkspaceImage, {
        projectId: "proj-m5",
        projectSessionId,
        op: "fix_pixel_art",
        inputPath: "assets/hero.png",
        expectedRevision: 1,
        expectedCasVersion: 1,
      }),
    ).resolves.toMatchObject({ committed: true, processResult: { op: "fix_pixel_art" } });
    await expect(
      invoke(IPC_CHANNELS.synthesizeProceduralAudio, {
        projectId: "proj-m5",
        projectSessionId,
        preset: "coin",
        adoptIntoProject: false,
      }),
    ).resolves.toMatchObject({ preset: "coin" });
    expect(call).toHaveBeenCalledWith("synthesizeProceduralAudio", {
      projectId: "proj-m5", projectSessionId, preset: "coin", adoptIntoProject: false,
    }, 30_000);
    await expect(invoke(IPC_CHANNELS.synthesizeProceduralAudio, {
      projectId: "proj-m5", projectSessionId, preset: "coin", adoptIntoProject: true,
      expectedRevision: 1,
    })).rejects.toThrow(/expectedCasVersion/);
    await expect(invoke(IPC_CHANNELS.synthesizeProceduralAudio, {
      projectId: "proj-m5", projectSessionId, preset: "coin", adoptIntoProject: true,
      expectedRevision: 1, expectedCasVersion: 1, turnToken: "sfx-adoption",
    })).resolves.toMatchObject({ preset: "coin" });
    expect(call).toHaveBeenCalledWith("synthesizeProceduralAudio", {
      projectId: "proj-m5", projectSessionId, preset: "coin", adoptIntoProject: true,
      expectedRevision: 1, expectedCasVersion: 1, turnToken: "sfx-adoption",
    }, 300_000);
    await expect(
      invokeUntrusted(IPC_CHANNELS.synthesizeProceduralAudio, {
        projectId: "proj-m5",
        projectSessionId,
        preset: "coin",
      }),
    ).rejects.toThrow(/non-main subframe|origin|sender/i);
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
