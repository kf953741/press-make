import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { EventEmitter } from "node:events";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BrowserWindow } from "electron";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { StudioHost } from "@pressmake/studio-host";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import type { DesktopAiRuntime } from "./ai-runtime.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckGodotDesktopTemplatesIpcRequestSchema, ExportGodotDesktopIpcRequestSchema, IPC_CHANNELS, WORKBENCH_ORIGIN } from "../shared/ipc-contract.js";
import { resolveDesktopRuntimePaths } from "../shared/runtime-paths.js";
import { GameServicesBroker } from "./game-services.js";
import { registerDesktopIpc } from "./ipc.js";
import type { StudioWorkerBridge } from "./worker-bridge.js";

type IpcHandler = (event: unknown, ...args: unknown[]) => Promise<unknown> | unknown;
const handlers = vi.hoisted(() => new Map<string, IpcHandler>());
const getAppPathMock = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => getAppPathMock(name) ?? os.tmpdir(),
    getVersion: () => "0.1.0-test",
  },
  dialog: {
    showSaveDialog: vi.fn(),
    showOpenDialog: vi.fn(),
  },
  clipboard: { writeText: vi.fn() },
  shell: {
    trashItem: vi.fn(async () => {}),
    showItemInFolder: vi.fn(),
    openExternal: vi.fn(async () => {}),
  },
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  Notification: {
    isSupported: () => false,
  },
}));

const tempDirs: string[] = [];
const activeBrokers: GameServicesBroker[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  handlers.clear();
  getAppPathMock.mockReset();
  for (const broker of activeBrokers.splice(0)) {
    await broker.stop().catch(() => {});
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Wave 4 Desktop packaging & GameServicesBroker wiring", () => {
  it("resolves packaged mcpCliPath to pressmake-runtime/worker/pressmake-mcp.mjs when bundled", async () => {
    const resourcesPath = await makeTempDir("pm-packaged-res-");
    const runtimeWorkerDir = path.join(resourcesPath, "pressmake-runtime", "worker");
    const expectedMcpPath = path.join(runtimeWorkerDir, "pressmake-mcp.mjs");
    await mkdir(runtimeWorkerDir, { recursive: true });
    await mkdir(path.join(resourcesPath, "pressmake-runtime", "templates"), { recursive: true });
    await writeFile(expectedMcpPath, "export {};\n", "utf8");

    const fakeMainUrl = pathToFileURL(path.join(resourcesPath, "app.asar", "dist", "main.mjs")).href;
    const paths = resolveDesktopRuntimePaths({
      moduleUrl: fakeMainUrl,
      isPackaged: true,
      resourcesPath,
    });

    expect(paths.isPackaged).toBe(true);
    expect(paths.mcpCliPath).toBe(expectedMcpPath);
    expect(paths.workerEntryPath).toBe(path.join(runtimeWorkerDir, "studio-worker.mjs"));
    expect(paths.engineOptions.nodeModulesDir).toBe(
      path.join(resourcesPath, "pressmake-runtime", "engine-libs"),
    );

    // When pressmake-mcp.mjs is not staged, packaged resolution degrades cleanly to undefined
    const emptyResourcesPath = await makeTempDir("pm-packaged-empty-");
    const withoutMcp = resolveDesktopRuntimePaths({
      moduleUrl: fakeMainUrl,
      isPackaged: true,
      resourcesPath: emptyResourcesPath,
    });
    expect(withoutMcp.mcpCliPath).toBeUndefined();
  });

  it("keeps GameServicesBroker default-off until explicitly started and isolates project session grants", async () => {
    const storageDir = await makeTempDir("pm-gs-broker-");
    const broker = new GameServicesBroker({ storageDir });
    activeBrokers.push(broker);

    // Default-off: zero bound server and grant attempts rejected prior to opt-in start
    expect(broker.address).toBeNull();
    expect(broker.hasProjectAccess("sess-a")).toBe(false);
    expect(() => broker.grantProjectAccess("proj-a", "sess-a")).toThrow(/Start GameServicesBroker/i);

    // Explicit opt-in: binds strictly to 127.0.0.1 loopback and grants scoped bearer token
    const addr = await broker.start();
    expect(addr.host).toBe("127.0.0.1");
    expect(addr.port).toBeGreaterThan(0);
    expect(addr.baseUrl).toBe(`http://127.0.0.1:${addr.port}`);
    expect(addr.wsUrl).toBe(`ws://127.0.0.1:${addr.port}/ws`);

    const grant = broker.grantProjectAccess("proj-a", "sess-a");
    expect(broker.hasProjectAccess("sess-a")).toBe(true);
    expect(broker.hasProjectAccess("sess-b")).toBe(false);

    const authed = await fetch(`${grant.baseUrl}/v1/saves`, {
      headers: { Authorization: `Bearer ${grant.token}` },
    });
    expect(authed.status).toBe(200);

    const unauthed = await fetch(`${grant.baseUrl}/v1/saves`, {
      headers: { Authorization: "Bearer invalid-token-000000000000" },
    });
    expect(unauthed.status).toBe(401);

    // Revocation immediately invalidates prior token; stop tears down loopback listener
    expect(broker.revokeProjectAccess("sess-a")).toBe(true);
    expect(broker.hasProjectAccess("sess-a")).toBe(false);
    const afterRevoke = await fetch(`${grant.baseUrl}/v1/saves`, {
      headers: { Authorization: `Bearer ${grant.token}` },
    });
    expect(afterRevoke.status).toBe(401);

    await broker.stop();
    expect(broker.address).toBeNull();
  });

  it("isolates deployment credentials, rejects AI lookups, and binds S3/R2 to the approved endpoint", async () => {
    const root = await makeTempDir("pm-deploy-ipc-");
    getAppPathMock.mockReturnValue(root);
    const frame = { url: `${WORKBENCH_ORIGIN}/index.html` };
    const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false, send: vi.fn() });
    const mainWindow = Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents: sender });
    const projectId = "deployment-test";
    const projectSessionId = "22222222-2222-4222-8222-222222222222";
    const store = new InMemorySecretStore();
    await store.setSecret("s3-r2", "legacy-deploy-fixture");
    const models = vi.fn();
    const testConnection = vi.fn();
    const worker = {
      onEvent: () => () => {},
      call: async (method: string) => {
        if (method === "openProject") return {
          project: { projectId, name: "Fixture", engineId: "phaser-2d", skeletonId: "blank", createdAt: new Date().toISOString() },
          workspaceDir: root, projectSessionId,
        };
        if (method === "readSealedArtifactEntries") return {
          artifactDigestHex: "a".repeat(64), sourceRev: "b".repeat(64), projectName: "Fixture", entry: "index.html",
          files: [{ relPath: "index.html", bytesBase64: Buffer.from("<h1>Fixture</h1>").toString("base64") }],
        };
        throw new Error(`Unexpected worker method ${method}`);
      },
    };
    const ipc = registerDesktopIpc({
      mainWindow: mainWindow as unknown as BrowserWindow,
      worker: worker as unknown as StudioWorkerBridge,
      secretStore: store,
      aiRuntime: {
        listByokModels: models, testByok: testConnection,
        invalidateCodexProject: async () => {},
      } as unknown as DesktopAiRuntime,
      managedProjectsRoot: root,
      isPackaged: false,
    });
    const invoke = async (channel: string, args?: unknown) =>
      handlers.get(channel)!({ sender, senderFrame: frame }, args);
    try {
      await ipc.authorizeProjectDir(root);
      await invoke(IPC_CHANNELS.openProject, { projectDir: root });
      await invoke(IPC_CHANNELS.setDeploySecret, {
        providerId: "s3-r2", accessKeyId: "fixture-key", secret: "fixture-value",
        endpoint: "https://approved.example/storage/",
      });
      expect(await invoke(IPC_CHANNELS.listDeploySecrets)).toEqual(["s3-r2"]);
      expect(await invoke(IPC_CHANNELS.listConfiguredProviders)).toEqual([]);
      expect(await store.getSecret("deploy:s3-r2")).toContain('"endpoint":"https://approved.example/storage"');

      for (const providerId of ["cloudflare-pages", "s3-r2", "github-pages", "DePloY:s3-r2"]) {
        await expect(invoke(IPC_CHANNELS.setProviderSecret, { providerId, secret: "incorrect" })).rejects.toThrow();
        for (const channel of [IPC_CHANNELS.listByokModels, IPC_CHANNELS.testByokConnection]) {
          await expect(invoke(channel, { providerId, baseUrl: "https://unrelated.example" })).rejects.toThrow(/reserved/i);
        }
      }
      expect(models).not.toHaveBeenCalled();
      expect(testConnection).not.toHaveBeenCalled();
      await expect(invoke(IPC_CHANNELS.publishProjectToCloud, {
        projectId, projectSessionId, revision: 1, providerId: "s3-r2",
        config: { endpoint: "https://unrelated.example/storage", bucket: "fixture", publicBaseUrl: "https://fixture.example" },
      })).rejects.toThrow(/bound to a different endpoint/i);
    } finally {
      ipc.dispose();
    }
  });

  it("rejects renderer-supplied executable paths in both Godot desktop requests", () => {
    const scope = { projectId: "fixture", projectSessionId: "22222222-2222-4222-8222-222222222222" };
    const check = { ...scope, platform: "Linux", arch: "arm64" };
    expect(CheckGodotDesktopTemplatesIpcRequestSchema.safeParse(check).success).toBe(true);
    expect(CheckGodotDesktopTemplatesIpcRequestSchema.safeParse({ ...check, godotPath: "/tmp/tool" }).success).toBe(false);
    expect(ExportGodotDesktopIpcRequestSchema.safeParse({
      ...check, revision: 1, outPath: "/tmp/game.zip", godotPath: "/tmp/tool",
    }).success).toBe(false);
  });

  it("wires lazy opt-in GameServicesBroker IPC with default-off origin isolation and clean revocation", async () => {
    const root = await makeTempDir("pm-gs-ipc-");
    const storageDir = path.join(root, "game-services");
    getAppPathMock.mockReturnValue(root);

    const frame = { url: `${WORKBENCH_ORIGIN}/index.html` };
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: frame,
      isDestroyed: () => false,
      send: vi.fn(),
    });
    const mainWindow = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      webContents: sender,
    });

    const projectId = "proj-wave4-gs";
    const projectSessionId = "22222222-2222-4222-8222-222222222222";
    const call = vi.fn(async (method: string) => {
      if (method === "openProject") {
        return {
          project: {
            projectId,
            name: "Wave 4 Game",
            engineId: "phaser-2d",
            skeletonId: "sunlit-cove",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          projectSessionId,
          workspaceDir: root,
        };
      }
      if (method === "startPreview") {
        return { projectSessionId, origin: "http://127.0.0.1:43101" };
      }
      if (method === "setPreviewGameServicesOrigin") return;
      if (method === "closeProject") {
        return { ok: true };
      }
      throw new Error(`Unexpected worker RPC: ${method}`);
    });

    let lazyBroker: GameServicesBroker | null = null;
    let waitForBroker: Promise<void> | undefined;
    const getGameServicesBroker = vi.fn(async () => {
      await waitForBroker;
      if (!lazyBroker) {
        lazyBroker = new GameServicesBroker({ storageDir });
        activeBrokers.push(lazyBroker);
        await lazyBroker.start();
      }
      return lazyBroker;
    });

    const originHistory: Array<string | null> = [];
    let currentAllowedOrigin: string | null = null;
    const controller = registerDesktopIpc({
      mainWindow: mainWindow as unknown as BrowserWindow,
      worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
      secretStore: new InMemorySecretStore(),
      managedProjectsRoot: root,
      isPackaged: false,
      getGameServicesBroker,
      onGameServicesOriginChanged: (origin) => {
        currentAllowedOrigin = origin;
        originHistory.push(origin);
      },
    });

    const invoke = (channel: string, args: unknown) =>
      handlers.get(channel)!({ sender, senderFrame: frame }, args);

    try {
      await controller.authorizeProjectDir(root);
      await invoke(IPC_CHANNELS.openProject, { projectDir: root });
      await invoke(IPC_CHANNELS.startPreview, { projectId, projectSessionId });
      const previewOrigin = "http://127.0.0.1:43101";

      // 1. Default-off: broker never starts and allowed origin remains null
      const initial = (await invoke(IPC_CHANNELS.getGameServicesConfig, {
        projectId,
        projectSessionId,
      })) as { enabled: boolean; origin: string | null; wsUrl: string | null; httpUrl: string | null };
      expect(initial).toEqual({
        enabled: false,
        origin: null,
        wsUrl: null,
        httpUrl: null,
      });
      expect(getGameServicesBroker).not.toHaveBeenCalled();
      expect(currentAllowedOrigin).toBeNull();

      // 2. Explicit opt-in lazily starts loopback broker and authorizes only its origin
      const enabledCfg = (await invoke(IPC_CHANNELS.setGameServicesOptIn, {
        projectId,
        projectSessionId,
        enabled: true,
      })) as { enabled: boolean; origin: string | null; wsUrl: string | null; httpUrl: string | null };
      expect(getGameServicesBroker).toHaveBeenCalledTimes(1);
      expect(enabledCfg.enabled).toBe(true);
      expect(enabledCfg.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(enabledCfg.httpUrl).toBe(enabledCfg.origin);
      expect(enabledCfg.wsUrl).toBe(`${enabledCfg.origin!.replace("http://", "ws://")}/ws`);
      expect(enabledCfg).not.toHaveProperty("token");
      expect(controller.getPreviewGameServicesGrant(WORKBENCH_ORIGIN)).toBeNull();
      const grant = controller.getPreviewGameServicesGrant(previewOrigin)!;
      expect(grant.token).toBeTruthy();
      expect(currentAllowedOrigin).toBe(enabledCfg.origin);

      const resOk = await fetch(`${enabledCfg.httpUrl}/v1/saves`, {
        headers: { Authorization: `Bearer ${grant.token}` },
      });
      expect(resOk.status).toBe(200);

      // 3. Explicit opt-out revokes token and immediately clears allowed egress origin
      const disabledCfg = (await invoke(IPC_CHANNELS.setGameServicesOptIn, {
        projectId,
        projectSessionId,
        enabled: false,
      })) as { enabled: boolean; origin: string | null; wsUrl: string | null; httpUrl: string | null };
      expect(disabledCfg).toEqual({
        enabled: false,
        origin: null,
        wsUrl: null,
        httpUrl: null,
      });
      expect(currentAllowedOrigin).toBeNull();
      expect(originHistory).toEqual([enabledCfg.origin, null]);

      const resRevoked = await fetch(`${enabledCfg.httpUrl}/v1/saves`, {
        headers: { Authorization: `Bearer ${grant.token}` },
      });
      expect(resRevoked.status).toBe(401);

      // A broker lookup completing after opt-out must not resurrect the grant.
      let releaseEnable!: () => void;
      waitForBroker = new Promise<void>((resolve) => { releaseEnable = resolve; });
      const staleEnable = invoke(IPC_CHANNELS.setGameServicesOptIn, { projectId, projectSessionId, enabled: true });
      await invoke(IPC_CHANNELS.setGameServicesOptIn, { projectId, projectSessionId, enabled: false });
      releaseEnable();
      expect(await staleEnable).toMatchObject({ enabled: false });
      expect(currentAllowedOrigin).toBeNull();

      // Re-opt-in followed by dispose() also revokes access and resets origin to null.
      const reEnabled = (await invoke(IPC_CHANNELS.setGameServicesOptIn, {
        projectId,
        projectSessionId,
        enabled: true,
      })) as { httpUrl: string };
      expect(currentAllowedOrigin).toBe(reEnabled.httpUrl);
      const resumed = controller.getPreviewGameServicesGrant(previewOrigin)!;

      controller.dispose();
      expect(currentAllowedOrigin).toBeNull();
      const resAfterDispose = await fetch(`${reEnabled.httpUrl}/v1/saves`, {
        headers: { Authorization: `Bearer ${resumed.token}` },
      });
      expect(resAfterDispose.status).toBe(401);
    } finally {
      controller.dispose();
    }
  });
});

const stagedRuntime = fileURLToPath(new URL("../../build-stage/extra-runtime/", import.meta.url));

it.skipIf(!existsSync(path.join(stagedRuntime, "worker", "pressmake-mcp.mjs")))(
  "serves all bundled studio and active-engine skills from staged MCP outside the checkout",
  async () => {
    const outside = await realpath(await makeTempDir("pm-staged-mcp-"));
    const runtime = path.join(outside, "pressmake-runtime");
    for (const name of ["worker", "studio-skills", "skills", "three-skills", "godot-skills"]) {
      await cp(path.join(stagedRuntime, name), path.join(runtime, name), { recursive: true });
    }
    const mcp = path.join(runtime, "worker", "pressmake-mcp.mjs");
    const host = new StudioHost({
      playtest: { suiteVersion: "test", run: async () => { throw new Error("Unexpected playtest"); } },
    });
    const studioSlugs = (await readdir(path.join(runtime, "studio-skills"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    expect(studioSlugs.length).toBeGreaterThan(0);
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_PATH;
    delete cleanEnv.ELECTRON_RUN_AS_NODE;

    try {
      for (const [engineId, engineDir] of [
        ["phaser-2d", "skills"], ["three-3d", "three-skills"], ["godot-4", "godot-skills"],
      ] as const) {
        const workspace = path.join(outside, engineId);
        await host.createProject({ name: engineId, targetDir: workspace, engineId, skeletonId: "blank", autoBootstrapV1: false });
        await host.closeProject();
        const child = spawn(process.execPath, [mcp, "--workspace", workspace], { cwd: outside, env: cleanEnv });
        let out = "";
        let errors = "";
        child.stdout.setEncoding("utf8").on("data", (data: string) => { out += data; });
        child.stderr.setEncoding("utf8").on("data", (data: string) => { errors += data; });
        const exited = new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        child.stdin.end(JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pressmake_list_skills", arguments: {} },
        }) + "\n");
        expect(await exited, errors).toBe(0);
        const response = JSON.parse(out.trim()) as { result: { isError: boolean; content: Array<{ text: string }> } };
        expect(response.result.isError, out).toBe(false);
        const skills = JSON.parse(response.result.content[0]!.text) as { skills: Array<{ slug: string }> };
        const engineSlugs = (await readdir(path.join(runtime, engineDir), { withFileTypes: true }))
          .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
        expect(skills.skills.map((skill) => skill.slug).sort()).toEqual([...studioSlugs, ...engineSlugs].sort());
      }
    } finally {
      await host.closeProject().catch(() => {});
    }
  }, 30_000,
);

it.skipIf(!existsSync(path.join(stagedRuntime, "engine-libs", "@pressmake", "game-sdk", "dist", "index.js")))(
  "bundles the SDK and both supported subpaths in Phaser and Three for development and staged layouts",
  async () => {
    const temp = await realpath(await makeTempDir("pm-game-sdk-engine-"));
    const source = [
      'import { createGameSdk, getPreviewGameServicesConfig } from "@pressmake/game-sdk";',
      'import { Smoother } from "@pressmake/game-sdk/multiplayer";',
      'import { simulateRoom } from "@pressmake/game-sdk/testing";',
      'console.log(createGameSdk().mode, getPreviewGameServicesConfig(), Smoother, simulateRoom);',
    ].join("\n");
    for (const [name, Adapter, templates] of [
      ["phaser", Phaser2DEngineAdapter, "templates"],
      ["three", Three3DEngineAdapter, "three-templates"],
    ] as const) {
      for (const layout of ["dev", "staged"] as const) {
        const workspace = path.join(temp, `${name}-${layout}`);
        const adapter = new Adapter(layout === "staged" ? {
          templatesDir: path.join(stagedRuntime, templates),
          nodeModulesDir: path.join(stagedRuntime, "engine-libs"),
        } : undefined);
        await adapter.scaffold(workspace, "blank", "SDK fixture");
        await writeFile(path.join(workspace, "src", "main.ts"), source, "utf8");
        const limits = { timeoutMs: 30_000 };
        const valid = await adapter.validate(workspace, limits);
        expect(valid.ok, JSON.stringify(valid.issues)).toBe(true);
        const built = await adapter.build(workspace, path.join(temp, `out-${name}-${layout}`), limits);
        const js = await readFile(path.join(built.outDir, "assets", "main.js"), "utf8");
        expect(js).toContain("__PRESSMAKE_GAME_SERVICES__");
        expect(js).not.toContain('from "@pressmake/game-sdk');
      }
    }
  }, 30_000,
);
