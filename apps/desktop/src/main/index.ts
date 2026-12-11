import { randomUUID } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserWindow, app, dialog, protocol, session, type Session } from "electron";
import { redactMediaProviderText, resolveHealthyTempDir } from "@pressmake/agent";
import {
  buildDesktopWorkbenchCloudCspSources,
  isAllowedDesktopCloudRequest,
  isDesktopCloudDocumentOrigin,
  resolveDesktopCloudOriginConfigFromEnv,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";
import { exportGodotWeb, runGodotHeadless } from "@pressmake/engine-godot-4";
import {
  IPC_CHANNELS,
  WORKBENCH_HOST,
  WORKBENCH_ORIGIN,
  WORKBENCH_SCHEME,
  isTrustedWorkbenchUrl,
} from "../shared/ipc-contract.js";
import { resolveDesktopRuntimePaths } from "../shared/runtime-paths.js";
import { DesktopAiRuntime } from "./ai-runtime.js";
import { ElectronPlaytestRunner } from "./electron-playtest.js";
import { createElectronSharedVerificationTransport } from "./electron-shared-verification.js";
import { GameServicesBroker } from "./game-services.js";
import { DesktopGodotService } from "./godot-service.js";
import { registerDesktopIpc, type DesktopIpcController } from "./ipc.js";
import { CLOUD_SESSION_STORAGE_FILENAME } from "./cloud-auth-manager.js";
import { createElectronSecretStore } from "./secrets.js";
import { watchWorkbenchDevReload } from "./workbench-dev-reload.js";
import { StudioWorkerBridge } from "./worker-bridge.js";

const APP_USER_MODEL_ID = "com.pressmake.desktop";

// Self-heal stale/unwritable inherited TMPDIR/TMP/TEMP before any worker, probe, or mkdtemp runs.
(function ensureHealthyProcessTempDir() {
  const healthy = resolveHealthyTempDir(process.env, {
    privateFallbackDir: path.join(os.homedir(), ".pressmake-tmp"),
  });
  process.env.TMPDIR = healthy;
  process.env.TEMP = healthy;
  process.env.TMP = healthy;
})();
const IS_SMOKE_TEST = process.env.PRESSMAKE_SMOKE_TEST === "1";
const ITEM95_SMOKE_PHASE = process.env.PRESSMAKE_SMOKE_ITEM95_PHASE;
const IS_ITEM95_SMOKE_CHILD = IS_SMOKE_TEST && (ITEM95_SMOKE_PHASE === "phase1" || ITEM95_SMOKE_PHASE === "phase2");
const IS_GPU_PROBE_SMOKE = process.env.PRESSMAKE_SMOKE_GPU_PROBE === "1";
const HAS_NOVICE_RUNNER = !IS_SMOKE_TEST && !IS_GPU_PROBE_SMOKE && app.commandLine.hasSwitch("pressmake-novice-smoke");
const IS_NOVICE_JOURNEY = HAS_NOVICE_RUNNER && process.env.PRESSMAKE_NOVICE_JOURNEY === "1";
const IS_NOVICE_STARTUP_PROBE = HAS_NOVICE_RUNNER && process.env.PRESSMAKE_NOVICE_STARTUP_PROBE === "1";
const IS_ISOLATED_SMOKE = IS_SMOKE_TEST || IS_GPU_PROBE_SMOKE || IS_NOVICE_JOURNEY;
const FORCE_CANVAS2D = IS_SMOKE_TEST && !IS_GPU_PROBE_SMOKE && process.env.PRESSMAKE_FORCE_CANVAS2D === "1";

if (IS_ISOLATED_SMOKE || IS_NOVICE_STARTUP_PROBE) {
  const reportFatalSmokeError = (label: string, err: unknown) => {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    console.error(`[smoke-fatal] ${label}: ${message}`);
    const outPath = process.env.PRESSMAKE_SMOKE_OUT;
    if (outPath) {
      void writeFile(
        outPath,
        JSON.stringify({ ok: false, error: `${label}: ${message}` }, null, 2),
        "utf8",
      )
        .catch(() => {})
        .finally(() => app.exit(1));
    } else {
      app.exit(1);
    }
  };
  process.on("uncaughtException", (err) => reportFatalSmokeError("uncaughtException", err));
  process.on("unhandledRejection", (err) => reportFatalSmokeError("unhandledRejection", err));
  if (IS_ISOLATED_SMOKE) {
    app.commandLine.appendSwitch("mute-audio");
    app.commandLine.appendSwitch("disable-audio-output");
  }
}

// Best Practice #1 (Windows): Set AppUserModelId before ready so taskbar grouping & notifications work cleanly!
if (process.platform === "win32") {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

// Allow isolated userData dir for automated smoke/packaged verification runs
if (process.env.PRESSMAKE_USER_DATA_DIR) {
  app.setPath("userData", path.resolve(process.env.PRESSMAKE_USER_DATA_DIR));
}

// Register `pressmake://workbench` privileged custom scheme BEFORE `app.whenReady()`!
protocol.registerSchemesAsPrivileged([
  {
    scheme: WORKBENCH_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: false,
      stream: false,
    },
  },
]);

// Enforce single-instance lock in normal desktop mode (skip in isolated smoke test runs)
if (!IS_ISOLATED_SMOKE) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  }
}

// Enforce strict WebRTC non-proxied UDP lockdown globally on EVERY WebContents (Workbench + Preview + Playtest)!
app.on("web-contents-created", (_ev, contents) => {
  try {
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  } catch {
    // ignore
  }
});

const RENDERER_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

const DESKTOP_CLOUD_ORIGINS: NormalizedCloudOriginConfig = resolveDesktopCloudOriginConfigFromEnv(process.env);

function buildDesktopWorkbenchCsp(
  cloudOrigins: NormalizedCloudOriginConfig = DESKTOP_CLOUD_ORIGINS,
): string {
  const cloudCsp = buildDesktopWorkbenchCloudCspSources(cloudOrigins);
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: ${cloudCsp.imgSrc.join(" ")}`,
    "media-src data: blob:",
    "font-src 'self'",
    "connect-src 'none'",
    `frame-src http://127.0.0.1:* ${cloudCsp.frameSrc.join(" ")}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

const WORKBENCH_CSP = buildDesktopWorkbenchCsp(DESKTOP_CLOUD_ORIGINS);

let mainWindow: BrowserWindow | null = null;
let workerBridge: StudioWorkerBridge | null = null;
let ipcController: DesktopIpcController | null = null;
let activeGodotService: DesktopGodotService | null = null;
let gameServicesBroker: GameServicesBroker | null = null;
let gameServicesBrokerStartPromise: Promise<GameServicesBroker> | null = null;

async function getOrStartGameServicesBroker(): Promise<GameServicesBroker> {
  if (gameServicesBroker?.address) return gameServicesBroker;
  if (!gameServicesBrokerStartPromise) {
    gameServicesBrokerStartPromise = (async () => {
      const storageDir = path.join(app.getPath("userData"), "game-services");
      const broker = new GameServicesBroker({ storageDir });
      try {
        await broker.start();
      } catch (err) {
        await broker.stop().catch(() => {});
        throw err;
      }
      gameServicesBroker = broker;
      return broker;
    })().catch((err) => {
      gameServicesBrokerStartPromise = null;
      throw err;
    });
  }
  return gameServicesBrokerStartPromise;
}

async function stopGameServicesBroker(): Promise<void> {
  const pending = gameServicesBrokerStartPromise;
  gameServicesBrokerStartPromise = null;
  let startedBroker: GameServicesBroker | null = null;
  if (pending) {
    startedBroker = await pending.catch(() => null);
  }
  const broker = gameServicesBroker ?? startedBroker;
  gameServicesBroker = null;
  if (broker) {
    await broker.stop().catch(() => {});
  }
}

function isAllowedGameServicesRequestUrl(
  requestUrl: string,
  allowedOrigin: string | null,
): boolean {
  if (!allowedOrigin) return false;
  const allowed = URL.parse(allowedOrigin);
  if (
    !allowed ||
    (allowed.protocol !== "http:" && allowed.protocol !== "ws:") ||
    allowed.hostname !== "127.0.0.1" ||
    !allowed.port ||
    allowed.username !== "" ||
    allowed.password !== ""
  ) {
    return false;
  }
  const candidate = URL.parse(requestUrl);
  if (
    !candidate ||
    (candidate.protocol !== "http:" && candidate.protocol !== "ws:") ||
    candidate.hostname !== "127.0.0.1" ||
    candidate.port !== allowed.port ||
    candidate.username !== "" ||
    candidate.password !== ""
  ) {
    return false;
  }
  return true;
}

function lockWorkbenchSession(
  workbench: Session,
  getActivePreviewOrigin: () => string | null,
  onBlocked?: (url: string) => void,
  getGameServicesGrant?: DesktopIpcController["getPreviewGameServicesGrant"],
  cloudOrigins: NormalizedCloudOriginConfig = DESKTOP_CLOUD_ORIGINS,
  getPendingPreviewOrigin: () => string | null = () => null,
): void {
  workbench.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  workbench.setPermissionCheckHandler(() => false);
  const getScopedToken = (details: {
    url: string;
    initiatorOrigin?: string;
    resourceType: string;
    webContentsId?: number;
  }): string | null => {
    if (!mainWindow || mainWindow.isDestroyed() || details.webContentsId !== mainWindow.webContents.id) return null;
    if (details.resourceType !== "xhr" && details.resourceType !== "webSocket") return null;
    const grant = getGameServicesGrant?.(details.initiatorOrigin);
    return grant && isAllowedGameServicesRequestUrl(details.url, grant.baseUrl) ? grant.token : null;
  };
  workbench.webRequest.onBeforeRequest((details, callback) => {
    const { url } = details;
    const fromCloud = isDesktopCloudDocumentOrigin(details.initiatorOrigin, cloudOrigins);
    let allowed = url.startsWith("data:") || url.startsWith("blob:");
    if (!allowed && !fromCloud) {
      allowed = isTrustedWorkbenchUrl(url) || url.startsWith("devtools://");
      if (!allowed) {
        const previewOrigin = getActivePreviewOrigin();
        const pendingOrigin = getPendingPreviewOrigin();
        const requestOrigin = URL.parse(url)?.origin;
        allowed = previewOrigin !== null && requestOrigin === previewOrigin;
        if (!allowed && pendingOrigin !== null && requestOrigin === pendingOrigin) {
          allowed = details.initiatorOrigin === pendingOrigin ||
            (details.resourceType === "subFrame" && details.initiatorOrigin === WORKBENCH_ORIGIN);
        }
      }
      if (!allowed) allowed = getScopedToken(details) !== null;
    }
    if (!allowed) {
      allowed = isAllowedDesktopCloudRequest({ ...details, workbenchOrigin: WORKBENCH_ORIGIN, config: cloudOrigins });
    }
    if (!allowed) onBlocked?.(url);
    callback({ cancel: !allowed });
  });
  workbench.webRequest.onBeforeSendHeaders((details, callback) => {
    const token = getScopedToken(details);
    if (!token || details.method === "OPTIONS") {
      callback({});
      return;
    }
    const requestHeaders = Object.fromEntries(
      Object.entries(details.requestHeaders).filter(([name]) => name.toLowerCase() !== "authorization"),
    );
    requestHeaders.Authorization = `Bearer ${token}`;
    callback({ requestHeaders });
  });
}

function registerWorkbenchProtocol(
  workbench: Session,
  rendererDir: string,
  cloudOrigins: NormalizedCloudOriginConfig = DESKTOP_CLOUD_ORIGINS,
): void {
  const canonicalRendererDir = path.resolve(rendererDir);
  const workbenchCsp = cloudOrigins === DESKTOP_CLOUD_ORIGINS ? WORKBENCH_CSP : buildDesktopWorkbenchCsp(cloudOrigins);
  workbench.protocol.handle(WORKBENCH_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== WORKBENCH_HOST || request.method !== "GET") {
        return new Response("Forbidden", { status: 403 });
      }
      const rawRel = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname).replace(
        /^\/+/,
        "",
      );
      if (rawRel.includes("..") || rawRel.includes("\\") || rawRel.includes("\0")) {
        return new Response("Forbidden", { status: 403 });
      }
      const candidate = path.resolve(canonicalRendererDir, rawRel);
      const rel = path.relative(canonicalRendererDir, candidate);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        return new Response("Forbidden", { status: 403 });
      }
      const st = await stat(candidate);
      if (!st.isFile()) {
        return new Response("Not Found", { status: 404 });
      }
      const ext = path.extname(candidate).toLowerCase();
      const contentType = RENDERER_MIME[ext] ?? "application/octet-stream";
      const body = await readFile(candidate);
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": contentType,
          "content-security-policy": workbenchCsp,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      });
    } catch {
      return new Response("Not Found", { status: 404 });
    }
  });
}

function createWorkbenchWindow(params: {
  session: Session;
  preloadPath: string;
  showWindow: boolean;
  getAllowedPreviewOrigin: () => string | null;
  getPendingPreviewOrigin: () => string | null;
  cloudOrigins?: NormalizedCloudOriginConfig;
}): { win: BrowserWindow; titleBarOverlayEnabled: boolean } {
  const cloudOrigins = params.cloudOrigins ?? DESKTOP_CLOUD_ORIGINS;
  const platformChrome = IS_ITEM95_SMOKE_CHILD ? {} :
    process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 18, y: 14 },
        }
      : process.platform === "win32"
        ? {
            titleBarStyle: "hidden" as const,
            titleBarOverlay: {
              color: "#121212",
              symbolColor: "#ECECEC",
              height: 38,
            },
          }
        : {};

  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    ...(IS_ITEM95_SMOKE_CHILD
      ? { useContentSize: true, enableLargerThanScreen: true, paintWhenInitiallyHidden: true }
      : { minWidth: 960, minHeight: 620 }),
    show: params.showWindow,
    title: "Press Make",
    backgroundColor: "#121212",
    ...platformChrome,
    webPreferences: {
      preload: params.preloadPath,
      session: params.session,
      // Preserve the hardware compositor for Windows OSR while exercising Canvas2D.
      webgl: !FORCE_CANVAS2D,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
      spellcheck: false,
      ...(IS_ISOLATED_SMOKE ? { backgroundThrottling: false } : {}),
      ...(IS_ITEM95_SMOKE_CHILD ? { offscreen: { useSharedTexture: false, deviceScaleFactor: 1 } } : {}),
    },
  });
  if (IS_ITEM95_SMOKE_CHILD) {
    win.setContentSize(1360, 860);
    win.webContents.setFrameRate(60);
    win.webContents.setAudioMuted(true);
  }

  // Strict popup, webview, navigation, and WebRTC IP handling lockdown
  win.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-attach-webview", (ev) => ev.preventDefault());
  win.webContents.on("will-navigate", (ev, navUrl) => {
    if (!isTrustedWorkbenchUrl(navUrl)) {
      ev.preventDefault();
    }
  });
  const guardFrameNavigation = (details: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>) => {
    if (details.isMainFrame) {
      if (!isTrustedWorkbenchUrl(details.url)) {
        details.preventDefault();
      }
      return;
    }
    if (details.url === "about:blank") return;
    const initiatorOrigin = details.initiator?.origin;
    const allowedPreview = params.getAllowedPreviewOrigin();
    const requestOrigin = URL.parse(details.url)?.origin;
    if (allowedPreview && requestOrigin === allowedPreview &&
        !isDesktopCloudDocumentOrigin(initiatorOrigin, cloudOrigins)) {
      return;
    }
    const pendingOrigin = params.getPendingPreviewOrigin();
    if (pendingOrigin && requestOrigin === pendingOrigin &&
        (initiatorOrigin === WORKBENCH_ORIGIN || initiatorOrigin === pendingOrigin)) return;
    if (!isAllowedDesktopCloudRequest({
      url: details.url,
      resourceType: "subFrame",
      method: "GET",
      initiatorOrigin,
      workbenchOrigin: WORKBENCH_ORIGIN,
      config: cloudOrigins,
    })) details.preventDefault();
  };
  win.webContents.on("will-frame-navigate", guardFrameNavigation);
  win.webContents.on("will-redirect", guardFrameNavigation);

  return { win, titleBarOverlayEnabled: Boolean(platformChrome.titleBarOverlay) };
}

async function bootstrapDesktopApp(): Promise<void> {
  const paths = resolveDesktopRuntimePaths({ moduleUrl: import.meta.url });
  let noviceHarness: typeof import("./novice-journey-smoke.js") | undefined;
  if (IS_NOVICE_JOURNEY || IS_NOVICE_STARTUP_PROBE) {
    const userData = process.env.PRESSMAKE_USER_DATA_DIR;
    if (!userData || !path.isAbsolute(userData) || path.basename(userData) !== "userData" ||
        !process.env.PRESSMAKE_MANAGED_PROJECTS_ROOT || !process.env.PRESSMAKE_SMOKE_OUT ||
        (IS_NOVICE_JOURNEY && IS_NOVICE_STARTUP_PROBE)) {
      throw new Error("Novice verification requires a single mode and an isolated runner profile");
    }
    // The opt-in runner places its bundle beside the temporary profile. Keep it
    // out of main.mjs and out of the shipped app, including when esbuild bundles Main.
    const harnessUrl = pathToFileURL(path.join(path.dirname(userData), "novice-journey-smoke.mjs")).href;
    noviceHarness = await import(harnessUrl);
  }
  const noviceOutboundGuard = noviceHarness?.installNoviceOfflineGuard();

  if (paths.artKitDir && !process.env.PRESSMAKE_ART_KIT_DIR) {
    process.env.PRESSMAKE_ART_KIT_DIR = paths.artKitDir;
  }
  if (paths.kitbashScriptPath && !process.env.PRESSMAKE_KITBASH_SCRIPT) {
    process.env.PRESSMAKE_KITBASH_SCRIPT = paths.kitbashScriptPath;
  }

  const workbenchPartition = IS_ITEM95_SMOKE_CHILD ? "persist:pressmake-workbench-item95" :
    IS_ISOLATED_SMOKE ? "pressmake-workbench-smoke" : "persist:pressmake-workbench";
  const workbench = session.fromPartition(workbenchPartition, IS_ITEM95_SMOKE_CHILD ? undefined : { cache: false });
  const cloudOrigins = resolveDesktopCloudOriginConfigFromEnv(process.env);
  const blockedWorkbenchRequests = new Set<string>();
  lockWorkbenchSession(
    workbench,
    () => ipcController?.getActivePreviewOrigin() ?? null,
    IS_SMOKE_TEST ? (url) => { blockedWorkbenchRequests.add(url); } : undefined,
    (origin) => ipcController?.getPreviewGameServicesGrant(origin) ?? null,
    cloudOrigins,
    () => ipcController?.getPendingPreviewOrigin() ?? null,
  );
  registerWorkbenchProtocol(workbench, paths.rendererDir, cloudOrigins);

  const secretStore = createElectronSecretStore();
  const cloudSecretStore = createElectronSecretStore(
    path.join(app.getPath("userData"), CLOUD_SESSION_STORAGE_FILENAME),
    true,
  );
  const godotService = new DesktopGodotService(
    path.join(app.getPath("userData"), "engine-settings.json"),
  );
  activeGodotService = godotService;
  const userLibraryDir = path.join(app.getPath("userData"), "library");
  const aiRuntime = new DesktopAiRuntime(secretStore, {
    libraryRoots: [
      userLibraryDir,
      path.join(paths.enginesOptions.phaser!.templatesDir!, "sunlit-cove", "assets"),
      path.join(paths.enginesOptions.three!.templatesDir!, "skyward-drift", "assets"),
      path.join(paths.enginesOptions.godot!.templatesDir!, "lantern-hopper", "assets"),
    ],
    godotToolsProvider: (workspaceDir, signal) => ({
      probeStatus: () => godotService.probeStatus(),
      runHeadless: async (opts) => {
        const status = await godotService.probeStatus();
        if (!status.found || !status.executablePath) {
          return {
            ok: false,
            exitCode: -1,
            errors: [status.details || "Godot 4.3+ executable not found"],
            stdout: "",
            stderr: "",
          };
        }
        return runGodotHeadless(status.executablePath, workspaceDir, {
          ...(opts?.quitAfterFrames !== undefined ? { frames: opts.quitAfterFrames } : {}),
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...(signal ? { signal } : {}),
        });
      },
      exportWeb: async (opts) => {
        const status = await godotService.probeStatus();
        if (!status.found || !status.executablePath || !status.webTemplatesInstalled) {
          return {
            ok: false,
            errors: [status.details || "Godot 4 Web export environment not ready"],
          };
        }
        const tmpOut = path.join(os.tmpdir(), `pm-godot-tool-exp-${randomUUID()}`);
        try {
          const res = await exportGodotWeb(status.executablePath, workspaceDir, tmpOut, {
            ...(status.templatesFolder ? { templatesFolder: status.templatesFolder } : {}),
            ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
            ...(signal ? { signal } : {}),
          });
          return { ok: res.exitCode === 0, exitCode: res.exitCode, errors: res.errors, durationMs: res.durationMs };
        } finally {
          await rm(tmpOut, { recursive: true, force: true }).catch(() => {});
        }
      },
    }),
  });
  const savedGodotPath = await godotService.getSavedGodotPath();
  const effectiveEnginesOptions = {
    ...paths.enginesOptions,
    godot: {
      ...paths.enginesOptions.godot,
      ...(savedGodotPath ? { godotPath: savedGodotPath } : {}),
    },
  };
  const playtest = new ElectronPlaytestRunner({ forceCanvas2d: FORCE_CANVAS2D });
  const sharedVerificationTransport = createElectronSharedVerificationTransport({
    forceCanvas2d: FORCE_CANVAS2D,
  });
  const worker = new StudioWorkerBridge({
    workerEntryPath: IS_NOVICE_JOURNEY && noviceHarness
      ? await noviceHarness.prepareNoviceWorkerEntry(paths.workerEntryPath)
      : paths.workerEntryPath,
    ...(paths.driveHelperPath ? { driveHelperPath: paths.driveHelperPath } : {}),
    ...(paths.studioSkillsDir ? { studioSkillsDir: paths.studioSkillsDir } : {}),
    engineOptions: paths.engineOptions,
    enginesOptions: effectiveEnginesOptions,
    playtest,
    sharedVerificationTransport,
    createPlaySessionManager: (onClosed) => playtest.createPlaySessionManager(onClosed),
    libraryRoots: aiRuntime.getLibraryRoots(),
    aiRuntime,
  });
  workerBridge = worker;
  await worker.start();

  const managedProjectsRoot = process.env.PRESSMAKE_MANAGED_PROJECTS_ROOT
    ? path.resolve(process.env.PRESSMAKE_MANAGED_PROJECTS_ROOT)
    : path.join(app.getPath("documents"), "PressMakeProjects");

  const { win, titleBarOverlayEnabled } = createWorkbenchWindow({
    session: workbench,
    preloadPath: paths.preloadPath,
    showWindow: !IS_ISOLATED_SMOKE,
    getAllowedPreviewOrigin: () => ipcController?.getActivePreviewOrigin() ?? null,
    getPendingPreviewOrigin: () => ipcController?.getPendingPreviewOrigin() ?? null,
    cloudOrigins,
  });
  mainWindow = win;

  // Ensure closing the main window on macOS deterministically closes any open project,
  // shuts down its preview server, stops any launched Godot editor, and cleans up draft staging!
  let cleaningUpClose = false;
  win.on("close", (ev) => {
    if (quittingAppConfirmed || IS_ISOLATED_SMOKE || IS_NOVICE_STARTUP_PROBE) return;
    ev.preventDefault();
    if (cleaningUpClose) return;
    cleaningUpClose = true;
    void (async () => {
      if (ipcController?.hasActiveMutatingTurn() && !win.isDestroyed()) {
        const { response } = await dialog.showMessageBox(win, {
          type: "warning",
          buttons: ["继续等待完成", "中止任务并关闭"],
          defaultId: 0,
          cancelId: 0,
          title: "AI 修改任务仍在运行",
          message: "当前有正在生成的游戏修改任务",
          detail: "现在关闭将中断本轮修改。已保存的版本不会丢失，下次打开项目可一键重试原提示词。",
        });
        if (response !== 1) {
          cleaningUpClose = false;
          return;
        }
      }
      ipcController?.dispose();
      await Promise.allSettled([
        godotService.dispose(),
        worker.call("closeProject"),
        stopGameServicesBroker(),
      ]);
      if (!win.isDestroyed()) win.destroy();
    })().catch(() => { cleaningUpClose = false; });
  });

  ipcController = registerDesktopIpc({
    mainWindow: win,
    titleBarOverlayEnabled,
    worker,
    secretStore,
    cloudSecretStore,
    aiRuntime,
    godotService,
    managedProjectsRoot,
    isPackaged: paths.isPackaged,
    ...(paths.driveHelperPath ? { driveHelperPath: paths.driveHelperPath } : {}),
    ...(paths.mcpCliPath ? { mcpCliPath: paths.mcpCliPath } : {}),
    getGameServicesBroker: getOrStartGameServicesBroker,
  });

  // The Item 95 process installs its test hooks before loading its only Workbench.
  if (!IS_ITEM95_SMOKE_CHILD) await win.loadURL(`${WORKBENCH_ORIGIN}/index.html`);

  if (!IS_ISOLATED_SMOKE) {
    void ipcController.probeGodotOnStartup().catch(() => {});
  }

  if (!IS_ISOLATED_SMOKE && !IS_NOVICE_STARTUP_PROBE) {
    try {
      const stopDevReload = watchWorkbenchDevReload({
        isPackaged: app.isPackaged,
        envFlag: process.env.PRESSMAKE_DEV_UI_WATCH,
        rendererDir: paths.rendererDir,
        onReload: () => {
          if (!cleaningUpClose && !win.isDestroyed() && isTrustedWorkbenchUrl(win.webContents.getURL())) {
            win.webContents.reloadIgnoringCache();
          }
        },
      });
      if (stopDevReload) win.once("closed", stopDevReload);
    } catch (error) {
      console.warn("[workbench] could not start renderer reload watch:", error);
    }
  }

  if (noviceHarness && noviceOutboundGuard) {
    let ok: boolean;
    try {
      const report = IS_NOVICE_STARTUP_PROBE ? await noviceHarness.runNoviceStartupProbe({ win }) : await noviceHarness.runNoviceJourneySmoke({
        win,
        worker,
        aiRuntime,
        outboundGuard: noviceOutboundGuard,
      });
      ipcController.dispose();
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.destroy();
      }
      await Promise.all([stopGameServicesBroker(), godotService.dispose(), worker.stop()]);
      await workbench.closeAllConnections();
      ok = noviceHarness.writeNoviceReport(report, noviceOutboundGuard);
    } finally {
      noviceOutboundGuard.dispose();
    }
    app.exit(ok ? 0 : 1);
    return;
  }

  if (IS_GPU_PROBE_SMOKE) {
    const { runGpuPathProbeSmoke } = await import("./packaged-smoke.js");
    await runGpuPathProbeSmoke({ win, worker });
    await stopGameServicesBroker();
    await worker.stop();
    app.exit(process.exitCode ? 1 : 0);
    return;
  }

  if (IS_SMOKE_TEST) {
    const { runPackagedSmokeVerification } = await import("./packaged-smoke.js");
    await runPackagedSmokeVerification({
      win,
      worker,
      ipc: ipcController,
      secretStore,
      isPackaged: paths.isPackaged,
      playtest,
      aiRuntime,
      preloadPath: paths.preloadPath,
      rendererDir: paths.rendererDir,
      ...(paths.driveHelperPath ? { driveHelperPath: paths.driveHelperPath } : {}),
      managedProjectsRoot,
      blockedWorkbenchRequests,
      forceCanvas2d: FORCE_CANVAS2D,
      hasActiveGameServicesBroker: () => Boolean(gameServicesBroker?.address),
      redactSensitiveText: redactMediaProviderText,
      lockWorkbenchSession,
      registerWorkbenchProtocol,
      registerDesktopIpc,
    });
    await stopGameServicesBroker();
    await worker.stop();
    app.exit(process.exitCode ? 1 : 0);
  }
}

app.on("second-instance", () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

let quittingAppConfirmed = false;
let quittingAppInProgress = false;
app.on("before-quit", (ev) => {
  if (quittingAppConfirmed || IS_ISOLATED_SMOKE || IS_NOVICE_STARTUP_PROBE) {
    ipcController?.dispose();
    void activeGodotService?.dispose().catch(() => {});
    void stopGameServicesBroker();
    void workerBridge?.stop().catch(() => {});
    return;
  }
  ev.preventDefault();
  if (quittingAppInProgress) return;
  quittingAppInProgress = true;
  void (async () => {
    try {
      if (ipcController?.hasActiveMutatingTurn() && mainWindow && !mainWindow.isDestroyed()) {
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: "warning",
          buttons: ["继续等待完成", "中止任务并退出"],
          defaultId: 0,
          cancelId: 0,
          title: "AI 修改任务仍在运行",
          message: "当前有正在生成的游戏修改任务",
          detail: "现在退出将中断本轮修改。已保存的版本不会丢失，下次打开项目可一键重试原提示词。",
        });
        if (response !== 1) {
          quittingAppInProgress = false;
          return;
        }
      }
      ipcController?.dispose();
      let deadline: NodeJS.Timeout | undefined;
      try {
        await Promise.allSettled([
          activeGodotService?.dispose(),
          Promise.race([
            Promise.allSettled([workerBridge?.stop(), stopGameServicesBroker()]),
            new Promise<void>((resolve) => { deadline = setTimeout(resolve, 3_000); }),
          ]),
        ]);
      } finally {
        clearTimeout(deadline);
      }
      quittingAppConfirmed = true;
      app.quit();
    } catch {
      quittingAppConfirmed = true;
      app.quit();
    }
  })();
});

app.on("will-quit", () => {
  ipcController?.dispose();
});

app.on("window-all-closed", () => {
  if (IS_ITEM95_SMOKE_CHILD || IS_NOVICE_JOURNEY || IS_NOVICE_STARTUP_PROBE) return;
  void stopGameServicesBroker();
  if (process.platform !== "darwin") {
    app.quit();
  } else {
    void workerBridge?.call("closeProject").catch(() => {});
  }
});

void app.whenReady().then(async () => {
  try {
    await bootstrapDesktopApp();
  } catch (err) {
    console.error("Press Make Desktop fatal startup error:", err);
    if ((IS_ISOLATED_SMOKE || IS_NOVICE_STARTUP_PROBE) && process.env.PRESSMAKE_SMOKE_OUT) {
      await writeFile(
        process.env.PRESSMAKE_SMOKE_OUT,
        JSON.stringify({ ok: false, error: err instanceof Error ? err.stack || err.message : String(err) }, null, 2),
        "utf8",
      ).catch(() => {});
    }
    app.exit(1);
  }
});

// Keep IPC_CHANNELS referenced for tree-shaking clarity
void IPC_CHANNELS;
