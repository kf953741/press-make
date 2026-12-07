import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { BrowserWindow, app, dialog, protocol, session, type Session } from "electron";
import { redactMediaProviderText, resolveHealthyTempDir } from "@pressmake/agent";
import {
  buildDesktopWorkbenchCloudCspSources,
  isAllowedDesktopCloudRequest,
  isDesktopCloudDocumentOrigin,
  resolveDesktopCloudOriginConfigFromEnv,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";
import { inferArtifactContentType, type BuiltArtifact, type PlaytestProfile } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import {
  extractZipEntries,
  verifyItchHtml5Zip,
  type BuildDraftPreviewResult,
  type PreviewSessionInfo,
  type SecretStore,
  type StudioProjectSnapshot,
  type StudioRollbackResult,
} from "@pressmake/studio-host/main";
import { decodeStandardPngRgba, startSealedArtifactServer } from "@pressmake/playtest/kernel";
import { exportGodotWeb, runGodotHeadless } from "@pressmake/engine-godot-4";
import type { TurnExecutionResult } from "@pressmake/core";
import {
  IPC_CHANNELS,
  WORKBENCH_HOST,
  WORKBENCH_ORIGIN,
  WORKBENCH_SCHEME,
  isTrustedWorkbenchUrl,
  type WorkerEnvAudit,
} from "../shared/ipc-contract.js";
import { resolveDesktopRuntimePaths } from "../shared/runtime-paths.js";
import { DesktopAiRuntime } from "./ai-runtime.js";
import { ElectronPlaytestRunner } from "./electron-playtest.js";
import { createElectronSharedVerificationTransport } from "./electron-shared-verification.js";
import { GameServicesBroker } from "./game-services.js";
import { DesktopGodotService } from "./godot-service.js";
import { registerDesktopIpc, type DesktopIpcController } from "./ipc.js";
import { CLOUD_SESSION_STORAGE_FILENAME } from "./cloud-auth-manager.js";
import { verifyM4Workbench } from "./m4-smoke.js";
import { createElectronSecretStore } from "./secrets.js";
import { verifyDesktopSharedShip } from "./shared-verification-smoke.js";
import { closeSmokeHttpServer, listenSmokeHttpServer } from "./smoke-http-server.js";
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
const IS_GPU_PROBE_SMOKE = process.env.PRESSMAKE_SMOKE_GPU_PROBE === "1";
const FORCE_CANVAS2D = IS_SMOKE_TEST && !IS_GPU_PROBE_SMOKE && process.env.PRESSMAKE_FORCE_CANVAS2D === "1";

if (IS_SMOKE_TEST || IS_GPU_PROBE_SMOKE) {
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
  app.commandLine.appendSwitch("mute-audio");
  app.commandLine.appendSwitch("disable-audio-output");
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
if (!IS_SMOKE_TEST && !IS_GPU_PROBE_SMOKE) {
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
}): BrowserWindow {
  const cloudOrigins = params.cloudOrigins ?? DESKTOP_CLOUD_ORIGINS;
  const platformChrome =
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
    minWidth: 960,
    minHeight: 620,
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
      ...(IS_SMOKE_TEST || IS_GPU_PROBE_SMOKE ? { backgroundThrottling: false } : {}),
    },
  });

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

  return win;
}

async function checkRealServiceWorkerRegistration(artifact: BuiltArtifact): Promise<{
  rejected: boolean;
  serverBlocked: boolean;
}> {
  const server = await startSealedArtifactServer(artifact, { mode: "playtest" });
  let win: BrowserWindow | undefined;
  try {
    const script = await fetch(`${server.baseUrl}/sw.js`);
    if (!script.ok) throw new Error(`Same-origin smoke worker script returned ${script.status}`);
    await script.arrayBuffer();

    win = new BrowserWindow({
      show: false,
      webPreferences: {
        session: session.fromPartition("pm-smoke-service-worker", { cache: false }),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    await win.loadURL(`${server.baseUrl}/sw-probe.html`);
    const rejected = await win.webContents.executeJavaScript(`(async () => {
      if (!navigator.serviceWorker) return false;
      return Promise.race([
        navigator.serviceWorker.register("/sw.js").then(() => false, () => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
      ]);
    })()`) as boolean;
    return {
      rejected,
      serverBlocked: server.getBlockedEgress().includes("Blocked ServiceWorker script fetch: /sw.js"),
    };
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    await server.close();
  }
}

async function probeDesktopGameServices(
  win: BrowserWindow,
  preview: PreviewSessionInfo,
  scope: { projectId: string; projectSessionId: string },
): Promise<boolean> {
  const request = JSON.stringify(scope);
  const status = await win.webContents.executeJavaScript(`window.pressmakeDesktop.getGameServicesConfig(${request})`);
  if (status.enabled || gameServicesBroker?.address || "token" in status) return false;
  const probePage = `${preview.baseUrl}/?seed=${preview.seed}&scene=${encodeURIComponent(preview.sceneId)}&local-services-smoke=1`;
  const set = (enabled: boolean) => win.webContents.executeJavaScript(
    `window.pressmakeDesktop.setGameServicesOptIn({ ...${request}, enabled: ${enabled} })`,
  );
  let enabled: { httpUrl: string; wsUrl: string; enabled: boolean } | undefined;
  try {
    enabled = await set(true);
    if (!enabled?.enabled || "token" in enabled) return false;
    const csp = (await fetch(probePage)).headers.get("content-security-policy") ?? "";
    if (!csp.includes(enabled.httpUrl) || !csp.includes(new URL(enabled.wsUrl).origin)) return false;
    await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const iframe = document.getElementById("stage-frame");
      const timer = setTimeout(() => reject(new Error("Game Services preview load timeout")), 10000);
      iframe.addEventListener("load", () => { clearTimeout(timer); resolve(true); }, { once: true });
      iframe.src = ${JSON.stringify(probePage)};
    })`);
    const iframe = win.webContents.mainFrame.frames.find((f) => f.url === probePage);
    if (!iframe) return false;
    const result = await iframe.executeJavaScript(`(async () => {
      const config = globalThis.__PRESSMAKE_GAME_SERVICES__;
      if (!config || !Object.isFrozen(config) || "token" in config) return { configured: false };
      const accepted = await fetch(config.httpUrl + "/v1/saves", { signal: AbortSignal.timeout(3000) })
        .then((response) => response.ok, () => false);
      const socket = await new Promise((resolve) => {
        const ws = new WebSocket(config.wsUrl);
        const timer = setTimeout(() => { ws.close(); resolve(false); }, 3000);
        ws.onopen = () => { clearTimeout(timer); ws.close(); resolve(true); };
        ws.onerror = () => { clearTimeout(timer); resolve(false); };
      });
      return { configured: true, accepted, socket };
    })()`) as { configured: boolean; accepted?: boolean; socket?: boolean };
    if (!result.configured || !result.accepted || !result.socket) {
      throw new Error(`Game Services preview did not connect: ${JSON.stringify(result)}`);
    }
    await set(false);
    const revoked = await iframe.executeJavaScript(`fetch(globalThis.__PRESSMAKE_GAME_SERVICES__.httpUrl + "/v1/saves", {
      signal: AbortSignal.timeout(3000)
    }).then(() => false, () => true)`);
    const locked = (await fetch(probePage)).headers.get("content-security-policy") ?? "";
    return Boolean(revoked && !locked.includes(enabled.httpUrl));
  } finally {
    if (enabled) await set(false).catch(() => {});
    await win.webContents.executeJavaScript('document.getElementById("stage-frame").src = "about:blank"');
  }
}

async function probeWorkbenchSessionEgress(
  workbench: Session,
  preview: PreviewSessionInfo,
  trapOrigin: string,
): Promise<string[]> {
  const workbenchPage = `${WORKBENCH_ORIGIN}/index.html?egress-smoke=1`;
  const previewPage = `${preview.baseUrl}/?seed=${preview.seed}&scene=${encodeURIComponent(preview.sceneId)}&egress-smoke=1`;
  const targets = [`${trapOrigin}/workbench-session`, `${trapOrigin}/preview-session`];
  const win = new BrowserWindow({
    show: false,
    webPreferences: { session: workbench, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  try {
    // Permit these two test documents to attempt the fetch past CSP. They still use
    // the production Workbench session and its unmodified onBeforeRequest guard.
    workbench.webRequest.onHeadersReceived((details, callback) => {
      const headers = details.responseHeaders;
      if (details.webContentsId !== win.webContents.id ||
          (details.url !== workbenchPage && details.url !== previewPage) || !headers) {
        callback({});
        return;
      }
      const responseHeaders = { ...headers };
      for (const [name, values] of Object.entries(responseHeaders)) {
        if (name.toLowerCase() === "content-security-policy") {
          responseHeaders[name] = values.map((value) =>
            value.replace(/connect-src[^;]*/, `connect-src ${trapOrigin}`),
          );
        }
      }
      callback({ responseHeaders });
    });

    await win.loadURL(workbenchPage);
    await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const frame = document.getElementById("stage-frame");
      if (!frame) return reject(new Error("Missing preview frame"));
      const timer = setTimeout(() => reject(new Error("Egress probe preview load timeout")), 10000);
      frame.onload = () => { clearTimeout(timer); resolve(true); };
      frame.src = ${JSON.stringify(previewPage)};
    })`);
    const frame = win.webContents.mainFrame.frames.find((child) => child.url === previewPage);
    if (!frame) throw new Error("Egress probe preview frame did not load");

    const fetchProbe = (url: string) => `fetch(${JSON.stringify(url)}, {
      mode: "no-cors", signal: AbortSignal.timeout(3000)
    }).then(() => false, () => true)`;
    const [workbenchRejected, previewRejected] = await Promise.all([
      win.webContents.executeJavaScript(fetchProbe(targets[0]!)),
      frame.executeJavaScript(fetchProbe(targets[1]!)),
    ]);
    if (!workbenchRejected || !previewRejected) throw new Error("Workbench session egress probe escaped");
    return targets;
  } finally {
    workbench.webRequest.onHeadersReceived(null);
    if (!win.isDestroyed()) win.destroy();
  }
}

function makeSmokePng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i]!;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 4);
    for (let x = 0; x < width; x++) {
      const off = 1 + x * 4;
      row[off] = rgb[0];
      row[off + 1] = rgb[1];
      row[off + 2] = rgb[2];
      row[off + 3] = 255;
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function runGpuPathProbeSmoke(params: {
  win: BrowserWindow;
  worker: StudioWorkerBridge;
}): Promise<void> {
  const outPath = process.env.PRESSMAKE_SMOKE_OUT;
  const checks: Record<string, { ok: boolean; detail: string }> = {};
  const record = (name: string, ok: boolean, detail: string) => {
    checks[name] = { ok, detail };
    if (!ok) throw new Error(`GPU probe smoke "${name}" failed: ${detail}`);
  };
  try {
    // Wait for workbench initial startup probe (`init()`) to finish so it cannot race `startPreview`!
    await params.win.webContents.executeJavaScript(
      `(async () => {
        const deadline = Date.now() + 15000;
        while (!window.__PM_WORKBENCH_TEST__?.waitForInit && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 30));
        }
        await window.__PM_WORKBENCH_TEST__?.waitForInit?.();
      })()`,
    );
    const created = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.createManagedProject({ name: "GPU Probe Cove", skeletonId: "sunlit-cove", autoBootstrapV1: false })`,
    )) as StudioProjectSnapshot;
    const preview = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.startPreview({ projectId: ${JSON.stringify(created.project.projectId)}, projectSessionId: ${JSON.stringify(created.projectSessionId)} })`,
    )) as PreviewSessionInfo;
    const mounted = (await params.win.webContents.executeJavaScript(
      `window.__PM_WORKBENCH_TEST__.mountPreview(${JSON.stringify(preview)}, true)`,
    )) as { mounted?: boolean; bridge?: { mode?: string } };
    const gameFrame = params.win.webContents.mainFrame.frames.find((f) =>
      f.url.startsWith(preview.origin),
    );
    const gpuProbe = gameFrame
      ? ((await gameFrame.executeJavaScript(`(async () => {
          const c = document.querySelector("canvas");
          const actualCanvasIs2d = Boolean(c && c.getContext && c.getContext("2d"));
          const gl = c?.getContext("webgl2") ?? c?.getContext("webgl");
          const debug = gl?.getExtension("WEBGL_debug_renderer_info");
          const webglRenderer = gl?.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER) ?? null;
          document.getElementById("btn-start")?.click();
          let snap = window.__PRESSMAKE__?.getSnapshot?.();
          const deadline = Date.now() + 15000;
          while (Date.now() < deadline && (!snap || snap.phase !== "playing" || (snap.tick ?? 0) < 4)) {
            await new Promise((r) => setTimeout(r, 80));
            snap = window.__PRESSMAKE__?.getSnapshot?.();
          }
          return {
            hasCanvas: Boolean(c && c.width > 0 && c.height > 0),
            actualCanvasIs2d,
            webglRenderer,
            rendererType: snap?.metrics?.rendererType ?? "unknown",
            phase: snap?.phase ?? null,
            tick: snap?.tick ?? 0,
          };
        })()`)) as {
          hasCanvas: boolean;
          actualCanvasIs2d: boolean;
          webglRenderer: string | null;
          rendererType: string;
          phase: string | null;
          tick: number;
        })
      : null;
    await params.win.webContents.executeJavaScript(`window.pressmakeDesktop.closeProject()`);
    record(
      "gpu_webgl_enabled_preview_boot",
      Boolean(
        mounted?.mounted &&
          mounted?.bridge?.mode === "connected" &&
          gpuProbe?.hasCanvas &&
          gpuProbe.rendererType === "webgl" &&
          !gpuProbe.actualCanvasIs2d &&
          gpuProbe.webglRenderer &&
          gpuProbe.phase === "playing" &&
          gpuProbe.tick >= 4,
      ),
      JSON.stringify({ mounted: mounted?.bridge?.mode, ...gpuProbe }),
    );
    const summary = {
      ok: true,
      mode: "gpu-probe",
      platform: process.platform,
      arch: process.arch,
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      checks,
    };
    if (outPath) {
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }
    console.log("PRESSMAKE_SMOKE_PASS", JSON.stringify(summary));
  } catch (err) {
    const summary = {
      ok: false,
      mode: "gpu-probe",
      platform: process.platform,
      arch: process.arch,
      error: err instanceof Error ? err.stack || err.message : String(err),
      checks,
    };
    if (outPath) {
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }
    console.error("PRESSMAKE_SMOKE_FAIL", JSON.stringify(summary));
    process.exitCode = 1;
  }
}

async function runPackagedSmokeVerification(params: {
  win: BrowserWindow;
  worker: StudioWorkerBridge;
  ipc: DesktopIpcController;
  secretStore: SecretStore;
  isPackaged: boolean;
  playtest: ElectronPlaytestRunner;
  aiRuntime: DesktopAiRuntime;
  preloadPath: string;
  rendererDir: string;
  driveHelperPath?: string;
  managedProjectsRoot: string;
  blockedWorkbenchRequests: ReadonlySet<string>;
}): Promise<void> {
  const outPath = process.env.PRESSMAKE_SMOKE_OUT;
  const smokeTempRoot = path.join(os.tmpdir(), `pressmake-desktop-smoke-${Date.now().toString(36)}`);
  await mkdir(smokeTempRoot, { recursive: true });
  const smokeStartMs = Date.now();
  const traceStep = (msg: string) => {
    console.log(`[smoke +${Date.now() - smokeStartMs}ms] ${msg}`);
  };
  const startCheck = (name: string) => {
    traceStep(`START ${name}`);
    return name;
  };
  const smokeSecrets = Object.entries(process.env)
    .filter(([name]) => /key|token|secret|password|credential/i.test(name))
    .flatMap(([, value]) => value ? [value] : []);
  const redactSmokeError = (message: string) => redactMediaProviderText(message, smokeSecrets);

  const checks: Record<string, { ok: boolean; detail: string }> = {};
  const record = (name: string, ok: boolean, detail: string) => {
    checks[name] = { ok, detail };
    traceStep(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
    if (!ok) {
      throw new Error(`Smoke check "${name}" failed: ${detail}`);
    }
  };

  const unsubSmokeEvents = params.worker.onEvent(({ event }) => {
    const detail = event.type === "turn_failed"
      ? ` ${JSON.stringify({ code: redactSmokeError(event.code), message: redactSmokeError(event.message) })}`
      : "";
    traceStep(`[worker-event] ${event.type}${detail}`);
  });

  try {
    traceStep("Starting M0 desktop smoke suite");
    // 1. UtilityProcess environment isolation & native `node:sqlite` WAL health
    const envAudit = await params.worker.call<WorkerEnvAudit>("auditEnvironment");
    record(
      "worker_env_and_sqlite",
      !envAudit.hasLeakedVars && envAudit.sqliteNativeWorking && envAudit.sqliteDiskJournalMode === "wal",
      `leaked=${JSON.stringify(envAudit.leakedKeys)}, sqlite=${envAudit.sqliteNativeWorking}, diskJournalMode=${envAudit.sqliteDiskJournalMode}, node=${envAudit.nodeVersion}`,
    );

    // 2. Real Electron OS renderer sandbox verification via app.getAppMetrics()
    const metrics = app.getAppMetrics();
    const renderers = metrics.filter((m) => m.type === "Tab");
    const allSandboxed = renderers.length > 0 && renderers.every((m) => m.sandboxed === true);
    record(
      "renderer_os_sandbox",
      allSandboxed,
      `renderers=${renderers.length}, sandboxed=${renderers.map((r) => r.sandboxed).join(",")}`,
    );

    // 3. Renderer origin + preload exposure + zero Node APIs
    const rendererProbe = (await params.win.webContents.executeJavaScript(`({
      origin: window.location.origin,
      hasBridge: Boolean(window.pressmakeDesktop && typeof window.pressmakeDesktop.createManagedProject === "function"),
      hasRequire: typeof window.require !== "undefined",
      hasProcess: typeof window.process !== "undefined",
    })`)) as { origin: string; hasBridge: boolean; hasRequire: boolean; hasProcess: boolean };
    record(
      "workbench_origin_and_preload",
      rendererProbe.origin === WORKBENCH_ORIGIN &&
        rendererProbe.hasBridge &&
        !rendererProbe.hasRequire &&
        !rendererProbe.hasProcess,
      JSON.stringify(rendererProbe),
    );

    // Fail a real IPC create request before it can allocate a project. The renderer
    // must retain the draft and make the still-open dialog actionable after rejection.
    const newProjectDraftProbe = (await params.win.webContents.executeJavaScript(`(async () => {
      const api = window.__PM_WORKBENCH_TEST__;
      await api?.waitForInit?.();
      await api?.openNewProjectModal?.("phaser-2d", "blank");
      const modal = document.getElementById("new-project-modal");
      const name = document.getElementById("inp-new-proj-name");
      const idea = document.getElementById("inp-new-proj-prompt");
      const confirm = document.getElementById("btn-confirm-new-proj");
      const cancel = document.getElementById("btn-cancel-new-proj");
      const alert = document.getElementById("new-proj-create-error");
      // Set programmatically to exceed the native maxlength and exercise real
      // server-side validation rather than the eager empty-name check.
      const invalidName = "x".repeat(160);
      const draft = "Make a seaside bicycle game";
      name.value = invalidName;
      idea.value = draft;
      confirm.click();
      const wasPending = confirm.disabled && cancel.disabled && modal.classList.contains("open");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      const pendingEscapeStayedOpen = modal.classList.contains("open");
      const deadline = Date.now() + 5000;
      while (!alert?.textContent && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const result = {
        wasPending,
        pendingEscapeStayedOpen,
        retained: name.value === invalidName && idea.value === draft,
        recoverable: modal.classList.contains("open") && !confirm.disabled && !cancel.disabled &&
          !alert?.classList.contains("hidden") && Boolean(alert?.textContent),
        alertIsFocused: document.activeElement === alert,
      };
      api?.closeNewProjectModal?.();
      return result;
    })()`)) as Record<string, boolean>;
    record(
      "new_project_create_failure_keeps_draft",
      Object.values(newProjectDraftProbe).every(Boolean),
      JSON.stringify(newProjectDraftProbe),
    );

    // 3b. Exercise both theme transitions through the native titlebar hit region.
    const contents = params.win.webContents;
    const uiThemeProbe = (await contents.executeJavaScript(`(async () => {
      const api = window.__PM_WORKBENCH_TEST__;
      const deadline = Date.now() + 3000;
      while (api && !api.getState().platform && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      const initial = api?.getState();
      const overlayRect = navigator.windowControlsOverlay?.getTitlebarAreaRect?.();
      const safeLeft = initial?.platform === "darwin" ? 80 : 0;
      const safeRight =
        overlayRect && overlayRect.width > 0
          ? overlayRect.x + overlayRect.width
          : initial?.platform === "win32"
            ? window.innerWidth - 138
            : window.innerWidth;
      const buttons = ["verBtn", "btn-theme-toggle", "btn-export-zip"].map((id) => {
        const r = document.getElementById(id)?.getBoundingClientRect();
        return r
          ? { id, w: r.width, h: r.height, inBounds: r.left >= safeLeft && r.right <= safeRight && r.top >= 0 }
          : null;
      });
      const button = document.getElementById("btn-theme-toggle");
      const rect = button?.getBoundingClientRect();
      const center = rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;
      const hit = Boolean(center && document.elementFromPoint(center.x, center.y)?.closest("#btn-theme-toggle"));
      if (button) {
        button.dataset.trustedClicks = "0";
        button.addEventListener("click", (event) => {
          if (event.isTrusted) button.dataset.trustedClicks = String(Number(button.dataset.trustedClicks) + 1);
        });
      }
      return {
        ok: Boolean(initial?.platform && document.getElementById("quick-turnRate") && document.getElementById("quick-boostMultiplier")),
        iframeCount: initial?.iframeCount,
        initialTheme: initial?.theme,
        safeLeft,
        safeRight,
        buttons,
        center: hit ? center : null,
      };
    })()`)) as {
      ok: boolean;
      iframeCount: number;
      initialTheme: string;
      safeLeft: number;
      safeRight: number;
      buttons: Array<{ id: string; w: number; h: number; inBounds: boolean } | null>;
      center: { x: number; y: number } | null;
    };
    const clickTheme = async (theme: "light" | "dark", trustedClicks: number) => {
      if (!uiThemeProbe.center) return false;
      const zoom = contents.getZoomFactor();
      const x = Math.round(uiThemeProbe.center.x * zoom);
      const y = Math.round(uiThemeProbe.center.y * zoom);
      contents.sendInputEvent({ type: "mouseMove", x, y });
      contents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      contents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
      return (await contents.executeJavaScript(`(async () => {
        const api = window.__PM_WORKBENCH_TEST__;
        const button = document.getElementById("btn-theme-toggle");
        const deadline = Date.now() + 1500;
        while (Date.now() < deadline) {
          if (api.getState().theme === ${JSON.stringify(theme)} && Number(button.dataset.trustedClicks) === ${trustedClicks}) return true;
          await new Promise((r) => setTimeout(r, 40));
        }
        return false;
      })()`)) as boolean;
    };
    const lightClicked = await clickTheme("light", 1);
    const nativeLightBg = params.win.getBackgroundColor().toLowerCase();
    const darkClicked = lightClicked && await clickTheme("dark", 2);
    const nativeDarkBg = params.win.getBackgroundColor().toLowerCase();
    record(
      "quiet_workbench_ui_and_theme_switch",
      uiThemeProbe.ok &&
        uiThemeProbe.iframeCount === 1 &&
        uiThemeProbe.initialTheme === "dark" &&
        lightClicked &&
        nativeLightBg === "#efefed" &&
        darkClicked &&
        nativeDarkBg === "#121212" &&
        uiThemeProbe.buttons.every((b) => Boolean(b && b.w > 10 && b.h > 10 && b.inBounds)),
      JSON.stringify({ ...uiThemeProbe, lightClicked, darkClicked, nativeLightBg, nativeDarkBg }),
    );

    // 4. Zero-key managed Sunlit Cove creation -> instant draft preview BEFORE v1 -> v1 bootstrap via REAL ElectronPlaytestRunner!
    const createdSnap = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.createManagedProject({ name: "Smoke Cove", skeletonId: "sunlit-cove", autoBootstrapV1: false })`,
    )) as StudioProjectSnapshot;
    const missingSessionPreviewBlocked = (await params.win.webContents.executeJavaScript(`(async () => {
      try {
        await window.pressmakeDesktop.startPreview({ projectId: ${JSON.stringify(createdSnap.project.projectId)} });
        return false;
      } catch (e) {
        return /projectSessionId/i.test(String(e));
      }
    })()`)) as boolean;
    const draftPreview = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.startPreview({ projectId: ${JSON.stringify(createdSnap.project.projectId)}, projectSessionId: ${JSON.stringify(createdSnap.projectSessionId)} })`,
    )) as PreviewSessionInfo;
    const draftNonceResp = await fetch(`${draftPreview.baseUrl}/__pm_bridge_nonce`);
    const draftNonceJson = draftNonceResp.ok
      ? ((await draftNonceResp.json()) as { protocolVersion?: number; nonce?: string; parentOrigin?: string })
      : null;
    const draftScope = { projectId: createdSnap.project.projectId, projectSessionId: createdSnap.projectSessionId };
    const sourceRecords = path.join(createdSnap.workspaceDir, ".pressmake", "cas", "sources");
    const sourcesBeforeDraft = (await readdir(sourceRecords)).sort();
    const isolatedDraft = (await contents.executeJavaScript(
      `window.pressmakeDesktop.startDraftPreview(${JSON.stringify({
        ...draftScope, expectedBaseRevision: 0, expectedBaseCasVersion: 0, tuningPatch: { turnRate: 4.1 },
      })})`,
    )) as BuildDraftPreviewResult;
    let isolatedDraftOk = false;
    if (!isolatedDraft.superseded) {
      const response = await fetch(`${isolatedDraft.baseUrl}/`);
      const csp = response.headers.get("content-security-policy") ?? "";
      await response.arrayBuffer();
      const stopped = (await contents.executeJavaScript(
        `window.pressmakeDesktop.stopDraftPreview(${JSON.stringify(draftScope)})`,
      )) as { stoppedActiveDraft: boolean };
      const stoppedServing = await fetch(isolatedDraft.baseUrl).then(() => false, () => true);
      const sourcesAfterDraft = (await readdir(sourceRecords)).sort();
      isolatedDraftOk = response.ok && csp.includes("connect-src 'self' data: blob:") &&
        csp.includes(`frame-ancestors ${WORKBENCH_ORIGIN}`) &&
        isolatedDraft.isDraft && isolatedDraft.baseRevision === null &&
        isolatedDraft.origin !== draftPreview.origin &&
        isolatedDraft.artifactDigestHex !== draftPreview.artifactDigestHex &&
        stopped.stoppedActiveDraft && stoppedServing &&
        JSON.stringify(sourcesBeforeDraft) === JSON.stringify(sourcesAfterDraft);
    }
    record(
      "instant_draft_preview_before_v1",
      missingSessionPreviewBlocked &&
        isolatedDraftOk &&
        draftPreview.revision === null &&
        draftPreview.isPrebuiltSample === true &&
        draftPreview.bridgeNonce.length >= 16 &&
        draftNonceJson?.protocolVersion === 1 &&
        draftNonceJson?.nonce === draftPreview.bridgeNonce &&
        draftNonceJson?.parentOrigin === WORKBENCH_ORIGIN,
      `missingSessionBlocked=${missingSessionPreviewBlocked}, rev=${String(draftPreview.revision)}, sample=${draftPreview.isPrebuiltSample}, nonceOk=${draftNonceJson?.nonce === draftPreview.bridgeNonce}, isolatedDraftOk=${isolatedDraftOk}`,
    );

    const projectDb = new DatabaseSync(path.join(createdSnap.workspaceDir, ".pressmake", "ledger.sqlite"), {
      readOnly: true,
    });
    let projectJournalMode;
    try {
      projectJournalMode = projectDb.prepare("PRAGMA journal_mode").get()?.journal_mode;
    } finally {
      projectDb.close();
    }
    const v1Res = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.ensureV1Bootstrapped({ projectId: ${JSON.stringify(createdSnap.project.projectId)}, projectSessionId: ${JSON.stringify(createdSnap.projectSessionId)} })`,
    )) as TurnExecutionResult;
    const stateAfterV1 = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.getProjectState()`,
    )) as StudioProjectSnapshot;
    record(
      "zero_key_v1_electron_playtest",
      Boolean(v1Res.committed && v1Res.revision?.revision === 1 && v1Res.evidence?.gameplayMode === "action" &&
        stateAfterV1.pointers.previewRev === 1 && projectJournalMode === "wal"),
      `committed=${v1Res.committed}, rev=${v1Res.revision?.revision}, projectJournalMode=${projectJournalMode}, err=${v1Res.errorMessage ?? "none"}, assertions=${JSON.stringify(v1Res.evidence?.assertions.filter((a) => !a.passed) ?? [])}`,
    );

    // Use the real editing-turn RPC and browser sandbox without invoking an external model.
    const originalRunAgentTurn = params.aiRuntime.runAgentTurn;
    let interactiveSmokePassed = false;
    try {
      params.aiRuntime.runAgentTurn = async (turn, _onEvent, signal, playSession) => {
        if (!playSession || !turn.initialSnapshot) throw new Error("Interactive playtest callback is unavailable");
        const opened = await playSession({ action: "open", viewport: "mobile", signal });
        const sessionId = opened.sessionId;
        if (!opened.ok || !sessionId) throw new Error(opened.errorMessage ?? "Interactive playtest did not open");
        let acted;
        let captured;
        let closed;
        try {
          acted = await playSession({ action: "act", sessionId, actions: [
            { type: "click", selector: "#btn-start" }, { type: "wait", ms: 180 },
          ], signal });
          captured = await playSession({ action: "capture", sessionId, signal });
        } finally {
          closed = await playSession({ action: "close", sessionId, signal });
        }
        interactiveSmokePassed = opened.snapshot?.phase === "menu" && acted.ok && acted.snapshot?.phase === "playing" &&
          captured.ok && captured.viewport === "mobile" &&
          captured.screenshotDataUrls?.[0]?.startsWith("data:image/png;base64,") === true && closed.closed === true;
        return {
          attemptId: turn.request.attemptId, disposition: "cancelled", settled: false, cancelled: true,
          finalText: "", inputTokens: 0, outputTokens: 0, costUsd: 0,
          provider: "smoke", modelId: "smoke", snapshot: turn.initialSnapshot,
        };
      };
      const interactiveTurn = await params.worker.call<TurnExecutionResult>("submitAgentTurn", {
        projectId: stateAfterV1.project.projectId,
        projectSessionId: stateAfterV1.projectSessionId,
        expectedRevision: 1,
        expectedCasVersion: stateAfterV1.pointers.casVersion,
        prompt: "Verify the mobile Start control in an interactive play session.",
      });
      record("native_interactive_play_session", interactiveSmokePassed && !interactiveTurn.committed,
        interactiveSmokePassed ? "Mobile touch opened Start, captured a PNG, and closed the session" : interactiveTurn.errorMessage ?? "Failed to capture the playing state");
    } finally {
      params.aiRuntime.runAgentTurn = originalRunAgentTurn;
    }

    // 5. Desktop preview server (`frame-ancestors pressmake://workbench`) + real cross-origin iframe mount + subframe IPC & WebRTC isolation!
    const preview = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.startPreview({ projectId: ${JSON.stringify(createdSnap.project.projectId)}, projectSessionId: ${JSON.stringify(createdSnap.projectSessionId)} })`,
    )) as PreviewSessionInfo;
    const htmlResp = await fetch(`${preview.baseUrl}/`);
    const jsResp = await fetch(`${preview.baseUrl}/assets/main.js`);
    const swScriptResp = await fetch(`${preview.baseUrl}/assets/main.js`, {
      headers: { "Service-Worker": "script" },
    });
    const htmlCsp = htmlResp.headers.get("content-security-policy") ?? "";
    const jsCsp = jsResp.headers.get("content-security-policy") ?? "";
    const gameServicesScoped = await probeDesktopGameServices(params.win, preview, {
      projectId: createdSnap.project.projectId, projectSessionId: createdSnap.projectSessionId,
    });
    record(
      "desktop_preview_csp",
      htmlCsp.includes(`frame-ancestors ${WORKBENCH_ORIGIN}`) &&
        jsCsp.includes("frame-ancestors 'none'") &&
        swScriptResp.status === 403 && gameServicesScoped,
      `htmlCsp=${htmlCsp.slice(0, 90)} | jsCsp=${jsCsp.slice(0, 90)} | swFetchStatus=${swScriptResp.status} | gameServicesScoped=${gameServicesScoped}`,
    );

    await params.win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const iframe = document.getElementById("stage-frame");
      if (!iframe) return reject(new Error("Missing #stage-frame"));
      const timer = setTimeout(() => reject(new Error("Preview iframe load timeout")), 15000);
      iframe.onload = () => { iframe.onload = null; clearTimeout(timer); resolve(true); };
      iframe.src = ${JSON.stringify(`${preview.baseUrl}/?seed=${preview.seed}&scene=${encodeURIComponent(preview.sceneId)}`)};
    })`);

    await new Promise((r) => setTimeout(r, 350));
    const childFrames = params.win.webContents.mainFrame.frames;
    const gameFrame = childFrames.find((f) => {
      try {
        return new URL(f.url).origin === preview.origin;
      } catch {
        return false;
      }
    });
    const workbenchWebRtcPolicy = params.win.webContents.getWebRTCIPHandlingPolicy();
    const subframeProbe = gameFrame
      ? ((await gameFrame.executeJavaScript(`(async () => {
          let rtcBlocked = false;
          try { new RTCPeerConnection(); } catch (e) { rtcBlocked = /WebRTC is blocked/i.test(String(e)); }
          let swBlocked = false;
          try { await navigator.serviceWorker.register("/sw.js"); } catch { swBlocked = true; }
          return {
            origin: window.location.origin,
            hasCanvas: Boolean(document.querySelector("canvas")),
            actualCanvasIs2d: Boolean(document.querySelector("canvas")?.getContext("2d")),
            hasHook: Boolean(window.__PRESSMAKE__),
            hasDesktopBridge: typeof window.pressmakeDesktop !== "undefined",
            hasRequire: typeof window.require !== "undefined",
            rtcBlocked,
            swBlocked,
          };
        })()`)) as {
          origin: string;
          hasCanvas: boolean;
          actualCanvasIs2d: boolean;
          hasHook: boolean;
          hasDesktopBridge: boolean;
          hasRequire: boolean;
          rtcBlocked: boolean;
          swBlocked: boolean;
        })
      : null;
    record(
      "cross_origin_iframe_and_subframe_ipc_isolation",
      Boolean(
        workbenchWebRtcPolicy === "disable_non_proxied_udp" &&
          subframeProbe &&
          subframeProbe.origin === preview.origin &&
          subframeProbe.hasCanvas &&
          (!FORCE_CANVAS2D || subframeProbe.actualCanvasIs2d) &&
          subframeProbe.hasHook &&
          !subframeProbe.hasDesktopBridge &&
          !subframeProbe.hasRequire &&
          subframeProbe.rtcBlocked &&
          subframeProbe.swBlocked,
      ),
      JSON.stringify({ workbenchWebRtcPolicy, ...subframeProbe }),
    );

    // 5b. M1 MessageChannel + Nonce security, live tuning, AND REAL pointer-click Click-to-Select across 100%/125%/150% DPI (Desktop & 9:16 Mobile)!
    const bridgeSetup = (await params.win.webContents.executeJavaScript(`(async () => {
      const iframe = document.getElementById("stage-frame");
      const preview = ${JSON.stringify(preview)};
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Bridge iframe load timeout")), 15000);
        iframe.onload = () => {
          iframe.onload = null;
          clearTimeout(timer);
          resolve(true);
        };
        iframe.src = preview.baseUrl + "/?seed=" + preview.seed + "&scene=" + encodeURIComponent(preview.sceneId) + "&pm_bridge=1";
      });
      await new Promise((r) => setTimeout(r, 220));
      const wrongNonceRejected = await new Promise((resolve) => {
        const ch = new MessageChannel();
        let gotReady = false;
        ch.port1.onmessage = () => { gotReady = true; };
        ch.port1.start();
        iframe.contentWindow.postMessage(
          { type: "pm:bridge:connect", protocolVersion: 1, nonce: "wrong-nonce-00000000000000000000" },
          preview.origin,
          [ch.port2],
        );
        setTimeout(() => { ch.port1.close(); resolve(!gotReady); }, 280);
      });

      const api = window.__PM_WORKBENCH_TEST__;
      await api.syncFromHost();
      const mountRes = await api.mountPreview(preview, true);
      const tuneRes = await api.tuneLive({ turnRate: 4.3, boostMultiplier: 2.05 });
      return {
        wrongNonceRejected,
        bridgeMode: mountRes?.bridge?.mode ?? "unknown",
        appliedKeys: tuneRes?.appliedKeys ?? [],
        tunedTurnRate: tuneRes?.tuning?.turnRate ?? null,
        tunedBoost: tuneRes?.tuning?.boostMultiplier ?? null,
        iframeCount: document.querySelectorAll("iframe").length,
      };
    })()`)) as {
      wrongNonceRejected: boolean;
      bridgeMode: string;
      appliedKeys: string[];
      tunedTurnRate: number | null;
      tunedBoost: number | null;
      iframeCount: number;
    };

    const realClickMatrix: Array<{ zoom: number; mobile: boolean; clearedBefore: boolean; ratioOk: boolean; hitId: string | null }> = [];
    try {
      for (const zoom of [1, 1.25, 1.5]) {
        params.win.webContents.setZoomFactor(zoom);
        for (const mobile of [false, true]) {
          // Strictly clear prior selection & assert null BEFORE sending mouseDown/mouseUp so stale hits can NEVER carry over!
          const clearedBefore = (await params.win.webContents.executeJavaScript(`(() => {
            const api = window.__PM_WORKBENCH_TEST__;
            api.clearSelection();
            api.setMobileAspect(${mobile});
            api.setPickMode(true);
            return api.getState().selectedObject === null;
          })()`)) as boolean;
          const targetCoords = (await params.win.webContents.executeJavaScript(`(async () => {
            const api = window.__PM_WORKBENCH_TEST__;
            const frame = document.getElementById("stage-frame");
            const frameBox = frame.parentElement;
            const deadline = Date.now() + 4000;
            let ratioOk = false;
            while (Date.now() < deadline) {
              const rect = api.getStageBoxRect();
              const ratio = rect.height > 0 ? rect.width / rect.height : 0;
              ratioOk = Math.abs(ratio - (${mobile} ? 9 / 16 : 16 / 9)) <= 0.03;
              const proj = api.getLastProjection();
              const viewportMatches = proj?.viewport &&
                Math.abs(proj.viewport.cssWidth - frame.clientWidth) <= 2 &&
                Math.abs(proj.viewport.cssHeight - frame.clientHeight) <= 2;
              // Read the projection after the iframe has resized and its width transition has settled.
              if (ratioOk && viewportMatches && !frameBox.getAnimations().some((a) => a.playState === "running")) {
                const boat = proj.objects.find((o) => o.objectId === "hero-sailboat" && o.screenBounds);
                if (boat) {
                  const cssX = rect.left + (boat.screenBounds.x + boat.screenBounds.w / 2) * rect.width;
                  const cssY = rect.top + (boat.screenBounds.y + boat.screenBounds.h / 2) * rect.height;
                  return { ok: true, ratioOk, cssX, cssY };
                }
              }
              await new Promise((r) => setTimeout(r, 40));
            }
            return { ok: false, ratioOk, cssX: 0, cssY: 0 };
          })()`)) as { ok: boolean; ratioOk: boolean; cssX: number; cssY: number };

          let hitId: string | null = null;
          if (clearedBefore && targetCoords.ok) {
            const dipX = Math.round(targetCoords.cssX * zoom);
            const dipY = Math.round(targetCoords.cssY * zoom);
            params.win.webContents.sendInputEvent({
              type: "mouseDown",
              x: dipX,
              y: dipY,
              button: "left",
              clickCount: 1,
            });
            params.win.webContents.sendInputEvent({
              type: "mouseUp",
              x: dipX,
              y: dipY,
              button: "left",
              clickCount: 1,
            });
            const pickDeadline = Date.now() + 1200;
            while (Date.now() < pickDeadline && !hitId) {
              await new Promise((r) => setTimeout(r, 60));
              hitId = (await params.win.webContents.executeJavaScript(
                `window.__PM_WORKBENCH_TEST__.getState().selectedObject?.objectId ?? null`,
              )) as string | null;
            }
          }
          realClickMatrix.push({ zoom, mobile, clearedBefore, ratioOk: targetCoords.ratioOk, hitId });
        }
      }
    } finally {
      params.win.webContents.setZoomFactor(1);
      await params.win.webContents.executeJavaScript(`(() => {
        const api = window.__PM_WORKBENCH_TEST__;
        api.clearSelection();
        api.setMobileAspect(false);
        api.setPickMode(false);
      })()`);
    }

    record(
      "messagechannel_bridge_live_tune_and_click_to_select",
      bridgeSetup.wrongNonceRejected &&
        bridgeSetup.bridgeMode === "connected" &&
        bridgeSetup.appliedKeys.includes("turnRate") &&
        bridgeSetup.appliedKeys.includes("boostMultiplier") &&
        bridgeSetup.tunedTurnRate === 4.3 &&
        bridgeSetup.tunedBoost === 2.05 &&
        bridgeSetup.iframeCount === 1 &&
        realClickMatrix.length === 6 &&
        realClickMatrix.every((c) => c.clearedBefore && c.ratioOk && c.hitId === "hero-sailboat"),
      JSON.stringify({ ...bridgeSetup, realClickMatrix }),
    );

    // 5c. M1 Real IME composition guard & held-key blur focus hygiene!
    const imeAndBlurProbe = (await params.win.webContents.executeJavaScript(`(async () => {
      const api = window.__PM_WORKBENCH_TEST__;
      const input = document.getElementById("composer-input");
      const beforeCount = api.getState().streamCount;
      input.focus();
      input.value = "转向轻一点";
      input.dispatchEvent(new Event("compositionstart"));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 60));
      const duringComposingCount = api.getState().streamCount;
      input.dispatchEvent(new Event("compositionend"));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: false, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 120));
      const afterCommitCount = api.getState().streamCount;
      return {
        blockedDuringIme: duringComposingCount === beforeCount,
        submittedAfterIme: afterCommitCount > beforeCount,
      };
    })()`)) as { blockedDuringIme: boolean; submittedAfterIme: boolean };
    const blurFrame = params.win.webContents.mainFrame.frames.find((f) =>
      f.url.startsWith(preview.origin),
    );
    const focusBlurCleared = blurFrame
      ? ((await blurFrame.executeJavaScript(`(() => {
          window.__PRESSMAKE__.reset(42);
          document.getElementById("btn-start")?.click();
          window.dispatchEvent(new KeyboardEvent("keydown", { code: "ArrowRight", bubbles: true }));
          window.__PRESSMAKE__.step(5);
          window.dispatchEvent(new Event("blur"));
          const xBefore = window.__PRESSMAKE__.getSnapshot().metrics.playerX;
          window.__PRESSMAKE__.step(12);
          const xAfter = window.__PRESSMAKE__.getSnapshot().metrics.playerX;
          return { xBefore, xAfter, stoppedSteering: Math.abs(xAfter - xBefore) < 25 };
        })()`)) as { xBefore: number; xAfter: number; stoppedSteering: boolean })
      : null;
    record(
      "ime_composition_and_focus_blur_hygiene",
      Boolean(
        imeAndBlurProbe.blockedDuringIme &&
          imeAndBlurProbe.submittedAfterIme &&
          focusBlurCleared?.stoppedSteering,
      ),
      JSON.stringify({ ...imeAndBlurProbe, focusBlurCleared }),
    );

    // 6. Live tuning save v1 -> v2 via real ElectronPlaytestRunner, read-only single-stage A/B, Assets-tab adopt, warm rollback (<100ms SQL), and itch.io ZIP export!
    const missingProjectBlocked = (await params.win.webContents.executeJavaScript(`(async () => {
      try {
        await window.pressmakeDesktop.submitTuningSave({
          expectedRevision: 1,
          expectedCasVersion: ${stateAfterV1.pointers.casVersion},
          tuningPatch: { cruiseSpeed: 260 }
        });
        return false;
      } catch (e) {
        return /projectId|Required/i.test(String(e));
      }
    })()`)) as boolean;

    const wrongProjectBlocked = (await params.win.webContents.executeJavaScript(`(async () => {
      try {
        await window.pressmakeDesktop.submitTuningSave({
          projectId: "pm-wrong-project-handle",
          projectSessionId: ${JSON.stringify(stateAfterV1.projectSessionId)},
          expectedRevision: 1,
          expectedCasVersion: ${stateAfterV1.pointers.casVersion},
          tuningPatch: { cruiseSpeed: 260 }
        });
        return false;
      } catch (e) {
        return /Project handle mismatch/i.test(String(e));
      }
    })()`)) as boolean;

    const tuneRes = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.submitTuningSave({
        projectId: ${JSON.stringify(stateAfterV1.project.projectId)},
        projectSessionId: ${JSON.stringify(stateAfterV1.projectSessionId)},
        expectedRevision: 1,
        expectedCasVersion: ${stateAfterV1.pointers.casVersion},
        tuningPatch: { turnRate: 4.1, cruiseSpeed: 260, boostMultiplier: 1.75 }
      })`,
    )) as TurnExecutionResult;
    if (!tuneRes.committed || tuneRes.revision?.revision !== 2) {
      throw new Error(redactSmokeError(
        `submitTuningSave failed to commit v2 (${tuneRes.errorCode ?? "unknown"}): ${tuneRes.errorMessage ?? "no error returned"}`,
      ));
    }
    const stateAfterV2 = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.getProjectState()`,
    )) as StudioProjectSnapshot;

    // Hold a real Worker response so the tab changes on each side of startPreview.
    const verifyDeferredAbMount = async (heldMethod: "getRevisionSummary" | "startPreview") => {
      const readSide = `(() => {
        const api = window.__PM_WORKBENCH_TEST__;
        const state = api.getState();
        const rect = api.getStageBoxRect();
        return {
          tab: state.activeTab,
          rev: state.currentPreview?.revision,
          session: state.currentPreview?.projectSessionId,
          side: state.abState?.showing,
          turnRate: Number(document.getElementById("quick-turnRate").value),
          locked: state.slidersDisabled,
          mode: state.bridgeMode,
          count: state.iframeCount,
          src: document.getElementById("stage-frame").src,
          sized: rect.width >= 16 && rect.height >= 16,
        };
      })()`;
      type SideProbe = {
        tab: string; rev?: number; session?: string; side?: string; turnRate: number;
        locked: boolean; mode: string; count: number; src: string; sized: boolean;
      };
      const prior = (await contents.executeJavaScript(readSide)) as SideProbe;
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => { enter = resolve; });
      const held = new Promise<void>((resolve) => { release = resolve; });
      const originalCall = params.worker.call;
      const callWorker = originalCall.bind(params.worker);
      let startCalls = 0;
      let paused = false;
      params.worker.call = async <T>(
        method: Parameters<StudioWorkerBridge["call"]>[0],
        request?: unknown,
        timeoutMs?: number,
      ): Promise<T> => {
        if (method === "startPreview") startCalls++;
        const result = await callWorker<T>(method, request, timeoutMs);
        if (!paused && method === heldMethod) {
          paused = true;
          enter();
          await held;
        }
        return result;
      };
      const swap = contents.executeJavaScript(`window.__PM_WORKBENCH_TEST__.switchAbSide("B")`);
      try {
        await Promise.race([entered, swap.then(() => {
          throw new Error(`A/B swap finished without reaching ${heldMethod}`);
        })]);
        await contents.executeJavaScript(`window.__PM_WORKBENCH_TEST__.setActiveTab("tuning")`);
        release();
        await swap;

        const hidden = (await contents.executeJavaScript(readSide)) as SideProbe;
        const startsWhileHidden = startCalls;
        const resumed = (await contents.executeJavaScript(`(async () => {
          window.__PM_WORKBENCH_TEST__.setActiveTab("game");
          const deadline = Date.now() + 7000;
          let side = ${readSide};
          while (Date.now() < deadline && (side.rev !== 2 || side.side !== "B" || side.turnRate !== 4.1)) {
            await new Promise((r) => setTimeout(r, 50));
            side = ${readSide};
          }
          return side;
        })()`)) as SideProbe;
        return {
          heldMethod,
          ok: hidden.tab === "tuning" && !hidden.sized && hidden.src === prior.src &&
            hidden.rev === 1 && hidden.side === "A" && hidden.turnRate === 3.1 &&
            hidden.locked && hidden.count === 1 &&
            startsWhileHidden === (heldMethod === "startPreview" ? 1 : 0) &&
            resumed.tab === "game" && resumed.sized && resumed.src !== prior.src &&
            resumed.session === stateAfterV2.projectSessionId && resumed.rev === 2 &&
            resumed.side === "B" && resumed.turnRate === 4.1 && resumed.locked &&
            resumed.mode === "connected" && resumed.count === 1 && startCalls === 1,
          hidden,
          resumed,
          startsWhileHidden,
          startCalls,
        };
      } finally {
        release();
        await swap.catch(() => {});
        params.worker.call = originalCall;
      }
    };

    // 6b. M1 Single-Stage, Single-Iframe Read-Only A/B compare (v1=3.1 <-> v2=4.1, locked sliders & aspect!)
    const abSwapProbe = (await params.win.webContents.executeJavaScript(`(async () => {
      const api = window.__PM_WORKBENCH_TEST__;
      await api.syncFromHost();
      await api.startAbCompare(1, 2);
      const stateA = api.getState();
      const valA = Number(document.getElementById("quick-turnRate").value);
      const aspectLockedA = document.getElementById("btn-aspect-toggle").disabled;
      await api.switchAbSide("B");
      const stateB = api.getState();
      const valB = Number(document.getElementById("quick-turnRate").value);
      await api.exitAbCompare();
      const afterExit = api.getState();
      return {
        revA: stateA.currentPreview?.revision,
        revB: stateB.currentPreview?.revision,
        valA,
        valB,
        slidersLockedInAb: stateA.slidersDisabled && stateB.slidersDisabled,
        aspectLockedA,
        slidersUnlockedAfterExit: !afterExit.slidersDisabled,
        seedMatch: stateA.currentPreview?.seed === stateB.currentPreview?.seed && stateA.currentPreview?.sceneId === "cove-main" && stateB.currentPreview?.sceneId === "cove-main",
        modeA: stateA.bridgeMode,
        modeB: stateB.bridgeMode,
        countA: stateA.iframeCount,
        countB: stateB.iframeCount,
      };
    })()`)) as {
      revA: number | null;
      revB: number | null;
      valA: number;
      valB: number;
      slidersLockedInAb: boolean;
      aspectLockedA: boolean;
      slidersUnlockedAfterExit: boolean;
      seedMatch: boolean;
      modeA: string;
      modeB: string;
      countA: number;
      countB: number;
    };
    await contents.executeJavaScript(`window.__PM_WORKBENCH_TEST__.startAbCompare(1, 2)`);
    const beforeStart = await verifyDeferredAbMount("getRevisionSummary");
    await contents.executeJavaScript(`window.__PM_WORKBENCH_TEST__.switchAbSide("A")`);
    const afterStart = await verifyDeferredAbMount("startPreview");
    await contents.executeJavaScript(`window.__PM_WORKBENCH_TEST__.exitAbCompare()`);
    record(
      "single_stage_single_iframe_ab_compare",
      abSwapProbe.revA === 1 &&
        abSwapProbe.revB === 2 &&
        abSwapProbe.valA === 3.1 &&
        abSwapProbe.valB === 4.1 &&
        abSwapProbe.slidersLockedInAb &&
        abSwapProbe.aspectLockedA &&
        abSwapProbe.slidersUnlockedAfterExit &&
        abSwapProbe.seedMatch &&
        abSwapProbe.modeA === "connected" &&
        abSwapProbe.modeB === "connected" &&
        abSwapProbe.countA === 1 &&
        abSwapProbe.countB === 1 &&
        beforeStart.ok &&
        afterStart.ok,
      JSON.stringify({ ...abSwapProbe, beforeStart, afterStart }),
    );

    // 6c. M1 Assets-tab local PNG import & adopt -> return to Game tab -> live Phaser cameras.main + heroTextureLoaded!
    const customBoatPngPath = path.join(smokeTempRoot, "custom-hero-boat.png");
    await writeFile(customBoatPngPath, makeSmokePng(64, 64, [242, 132, 92]));
    await params.ipc.authorizeImportFile(customBoatPngPath);
    await params.win.webContents.executeJavaScript(`window.__PM_WORKBENCH_TEST__.setActiveTab("assets")`);
    const adoptRes = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.importAndAdoptLocalAsset({
        projectId: ${JSON.stringify(stateAfterV2.project.projectId)},
        projectSessionId: ${JSON.stringify(stateAfterV2.projectSessionId)},
        slotId: "hero-boat",
        sourceFilePath: ${JSON.stringify(customBoatPngPath)},
        expectedRevision: 2,
        expectedCasVersion: ${stateAfterV2.pointers.casVersion}
      })`,
    )) as TurnExecutionResult;
    const stateAfterV3 = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.getProjectState()`,
    )) as StudioProjectSnapshot;
    const afterAdoptGame = (await params.win.webContents.executeJavaScript(`(async () => {
      const api = window.__PM_WORKBENCH_TEST__;
      await api.syncFromHost();
      api.setActiveTab("game");
      await new Promise((r) => requestAnimationFrame(() => r()));
      const p3 = await window.pressmakeDesktop.startPreview({
        projectId: ${JSON.stringify(stateAfterV3.project.projectId)},
        projectSessionId: ${JSON.stringify(stateAfterV3.projectSessionId)},
        revision: 3,
      });
      const m3 = await api.mountPreview(p3, true);
      await new Promise((r) => setTimeout(r, 250));
      const proj = api.getLastProjection();
      const boat = proj?.objects?.find((o) => o.objectId === "hero-sailboat" && o.screenBounds);
      return {
        bridgeMode: m3?.bridge?.mode,
        origin: p3.origin,
        hasBoatBounds: Boolean(boat?.screenBounds),
        objectCount: proj?.objects?.length ?? 0,
      };
    })()`)) as { bridgeMode: string; origin: string; hasBoatBounds: boolean; objectCount: number };
    const v3Frame = params.win.webContents.mainFrame.frames.find((f) =>
      f.url.startsWith(afterAdoptGame.origin),
    );
    const v3Inner = v3Frame
      ? ((await v3Frame.executeJavaScript(`(() => {
          const snap = window.__PRESSMAKE__?.getSnapshot?.();
          return {
            heroTextureLoaded: Boolean(snap?.metrics?.heroTextureLoaded),
            heroAssetHash: snap?.metrics?.heroAssetHash ?? "",
          };
        })()`)) as { heroTextureLoaded: boolean; heroAssetHash: string })
      : null;
    const expectedBoatSlot = stateAfterV3.assetsManifest?.slots.find((s) => s.slotId === "hero-boat");
    record(
      "assets_tab_adopt_and_return_to_game",
      Boolean(
        adoptRes.committed &&
          adoptRes.revision?.revision === 3 &&
          expectedBoatSlot?.provenance.source === "user-upload" &&
          afterAdoptGame.bridgeMode === "connected" &&
          afterAdoptGame.hasBoatBounds &&
          afterAdoptGame.objectCount > 0 &&
          v3Inner?.heroTextureLoaded &&
          v3Inner.heroAssetHash === expectedBoatSlot?.adoptedHash,
      ),
      JSON.stringify({ rev: adoptRes.revision?.revision, source: expectedBoatSlot?.provenance.source, afterAdoptGame, v3Inner }),
    );

    const rbStart = Date.now();
    const rbRes = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.submitRollback({
        projectId: ${JSON.stringify(stateAfterV3.project.projectId)},
        projectSessionId: ${JSON.stringify(stateAfterV3.projectSessionId)},
        targetRevision: 1,
        expectedRevision: 3,
        expectedCasVersion: ${stateAfterV3.pointers.casVersion}
      })`,
    )) as StudioRollbackResult;
    const rbElapsedMs = Date.now() - rbStart;

    const outZip = path.join(smokeTempRoot, "smoke-export.zip");
    await params.ipc.authorizeExportPath(outZip);
    await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.exportRevisionZip({ projectId: ${JSON.stringify(stateAfterV3.project.projectId)}, projectSessionId: ${JSON.stringify(stateAfterV3.projectSessionId)}, revision: 3, outZipPath: ${JSON.stringify(outZip)} })`,
    );
    const outZipBuf = await readFile(outZip);
    const zipEntries = extractZipEntries(outZipBuf);
    const itchZipCheck = verifyItchHtml5Zip(outZipBuf);
    record(
      "tuning_rollback_and_zip_export",
      Boolean(
        missingProjectBlocked &&
          wrongProjectBlocked &&
          tuneRes.committed &&
          tuneRes.revision?.revision === 2 &&
          rbRes.committed &&
          typeof rbRes.rollbackTimingMs?.sqlCommitMs === "number" &&
          rbRes.rollbackTimingMs.sqlCommitMs < 100 &&
          itchZipCheck.entry === "index.html" &&
          itchZipCheck.referencedLocalAssets.includes("assets/main.js") &&
          zipEntries.has("index.html") &&
          zipEntries.has("assets/main.js"),
      ),
      `missingProjectBlocked=${missingProjectBlocked}, wrongProjectBlocked=${wrongProjectBlocked}, v2=${tuneRes.revision?.revision}, rollbackSqlMs=${rbRes.rollbackTimingMs?.sqlCommitMs}, rollbackTotalMs=${rbElapsedMs}, zipFiles=${zipEntries.size}, itchAssets=${itchZipCheck.referencedLocalAssets.join(",")}`,
    );

    // 6d. M1 itch.io HTML5 ZIP cross-origin parent + case-sensitive `/subpath/game/` iframe live gameplay verification!
    const itchCheck = startCheck("itch_zip_subpath_iframe_live_boot");
    const itchNotFoundUrls: string[] = [];
    const itchNonceRequests: string[] = [];
    const itchFailedNetwork: string[] = [];
    let itchServedCount = 0;
    const itchGameServer = createServer((req, res) => {
      const reqPath = new URL(req.url || "/", "http://127.0.0.1").pathname;
      if (reqPath.includes("__pm_bridge_nonce")) {
        itchNonceRequests.push(reqPath);
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      const prefix = "/subpath/game/";
      if (!reqPath.startsWith(prefix)) {
        itchNotFoundUrls.push(reqPath);
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      // Strict case-sensitive Map lookup (even on Windows NTFS / macOS APFS!)
      const rel = decodeURIComponent(reqPath.slice(prefix.length));
      const body = zipEntries.get(rel);
      if (!body) {
        itchNotFoundUrls.push(reqPath);
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      itchServedCount++;
      res.writeHead(200, { "content-type": inferArtifactContentType(rel), "cache-control": "no-store" });
      res.end(body);
    });
    let itchGamePort: number;
    const itchParentServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body><iframe id="itch-frame" sandbox="allow-scripts allow-same-origin" src="http://127.0.0.1:${itchGamePort}/subpath/game/index.html" style="width:960px;height:540px;border:0"></iframe></body></html>`,
      );
    });
    let itchWin: BrowserWindow | undefined;
    try {
      itchGamePort = await listenSmokeHttpServer(itchGameServer);
      const itchParentPort = await listenSmokeHttpServer(itchParentServer);
      const itchSession = session.fromPartition("pm-smoke-itch", { cache: false });
      itchSession.webRequest.onErrorOccurred((details) => {
        itchFailedNetwork.push(`${details.error}:${details.url}`);
      });
      itchWin = new BrowserWindow({
        show: false,
        width: 1024,
        height: 640,
        webPreferences: {
          session: itchSession,
          webgl: !FORCE_CANVAS2D,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      await itchWin.loadURL(`http://127.0.0.1:${itchParentPort}/host.html`);
      await new Promise((r) => setTimeout(r, 600));
      const itchChild = itchWin.webContents.mainFrame.frames.find((f) =>
        f.url.includes("/subpath/game/index.html"),
      );
      const itchProbe = itchChild
        ? ((await itchChild.executeJavaScript(`(async () => {
            let clickedStart = false;
            let snap = window.__PRESSMAKE__?.getSnapshot?.();
            const deadline = Date.now() + 8000;
            while (Date.now() < deadline && (!snap || snap.phase !== "playing" || (snap.tick ?? 0) < 3)) {
              const start = document.getElementById("btn-start");
              if (!clickedStart && snap?.phase === "menu" && start && !start.disabled) {
                clickedStart = true;
                start.click();
              }
              await new Promise((r) => setTimeout(r, 80));
              snap = window.__PRESSMAKE__?.getSnapshot?.();
            }
            return {
              hasCanvas: Boolean(document.querySelector("canvas")),
              actualCanvasIs2d: Boolean(document.querySelector("canvas")?.getContext("2d")),
              hasHook: Boolean(window.__PRESSMAKE__),
              path: window.location.pathname,
              phase: snap?.phase ?? null,
              tick: snap?.tick ?? 0,
              heroTextureLoaded: Boolean(snap?.metrics?.heroTextureLoaded),
            };
          })()`)) as {
            hasCanvas: boolean;
            actualCanvasIs2d: boolean;
            hasHook: boolean;
            path: string;
            phase: string | null;
            tick: number;
            heroTextureLoaded: boolean;
          })
        : null;
      record(
        itchCheck,
        Boolean(
          itchProbe &&
            itchProbe.hasCanvas &&
            (!FORCE_CANVAS2D || itchProbe.actualCanvasIs2d) &&
            itchProbe.hasHook &&
            itchProbe.path === "/subpath/game/index.html" &&
            itchProbe.phase === "playing" &&
            itchProbe.tick >= 3 &&
            itchProbe.heroTextureLoaded &&
            itchNotFoundUrls.length === 0 &&
            itchNonceRequests.length === 0 &&
            itchFailedNetwork.length === 0 &&
            itchServedCount >= 4,
        ),
        `probe=${JSON.stringify(itchProbe)}, served=${itchServedCount}, notFound=${JSON.stringify(itchNotFoundUrls)}, nonceReqs=${JSON.stringify(itchNonceRequests)}, netErrs=${JSON.stringify(itchFailedNetwork)}`,
      );
    } finally {
      traceStep(`CLEANUP ${itchCheck}: destroy window`);
      try {
        if (itchWin && !itchWin.isDestroyed()) itchWin.destroy();
      } finally {
        traceStep(`CLEANUP ${itchCheck}: close HTTP listeners`);
        await Promise.all([closeSmokeHttpServer(itchParentServer), closeSmokeHttpServer(itchGameServer)]);
      }
    }

    // 7. Evidence frames readable via IPC data URLs (zero `file://`) AND all 8 PNGs decode cleanly with non-zero dimensions!
    const evidenceCheck = startCheck("evidence_frames_ipc_data_urls");
    const evPayload = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.getRevisionEvidence({ projectId: ${JSON.stringify(stateAfterV1.project.projectId)}, projectSessionId: ${JSON.stringify(stateAfterV1.projectSessionId)}, revision: 1 })`,
    )) as { frames: Array<{ name: string; dataUrl: string }> };
    const decodedDims: string[] = [];
    let allFramesDecoded = evPayload.frames.length === 8;
    for (const frame of evPayload.frames) {
      if (!frame.dataUrl.startsWith("data:image/png;base64,")) {
        allFramesDecoded = false;
        break;
      }
      try {
        const pngBuf = Buffer.from(frame.dataUrl.slice("data:image/png;base64,".length), "base64");
        const decoded = decodeStandardPngRgba(pngBuf);
        decodedDims.push(`${frame.name}:${decoded.width}x${decoded.height}`);
      } catch {
        allFramesDecoded = false;
        break;
      }
    }
    record(
      evidenceCheck,
      allFramesDecoded,
      `frames=${evPayload.frames.length}, decoded=[${decodedDims.join(", ")}]`,
    );

    // 8. ElectronPlaytestRunner MUST block external HTTP, WebSocket, WebRTC, and ServiceWorker egress!
    const offlinePlaytestCheck = startCheck("electron_playtest_blocks_external_http_ws_webrtc_sw");
    let trapHits = 0;
    const trapServer = createServer((_req, res) => {
      trapHits++;
      res.writeHead(200);
      res.end("leaked");
    });
    trapServer.on("upgrade", (req, socket) => {
      trapHits++;
      socket.destroy();
      void req;
    });
    const trapPort = await listenSmokeHttpServer(trapServer);
    try {
      const badOutDir = path.join(smokeTempRoot, "bad-egress-out");
      await mkdir(path.join(badOutDir, "assets"), { recursive: true });
      const badFiles = {
        "index.html": `<!doctype html><html><body><canvas width="320" height="240"></canvas><script src="./assets/main.js"></script></body></html>`,
        "assets/main.js":
          `fetch("http://127.0.0.1:${trapPort}/leak").catch(() => {});\n` +
          `try { new WebSocket("ws://127.0.0.1:${trapPort}/ws"); } catch {}\n` +
          `try { new RTCPeerConnection(); } catch {}\n` +
          `try { navigator.serviceWorker?.register("/sw.js")?.catch(() => {}); } catch {}\n`,
        "sw-probe.html": "<!doctype html><title>Service Worker smoke probe</title>",
        "sw.js": 'self.addEventListener("install", () => self.skipWaiting());',
      };
      const files = await Promise.all(Object.entries(badFiles).map(async ([file, content]) => {
        const bytes = Buffer.from(content, "utf8");
        await writeFile(path.join(badOutDir, file), bytes);
        return { path: file, bytes: bytes.length, sha256Hex: sha256Hex(bytes), contentType: inferArtifactContentType(file) };
      }));
      const hashed = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files,
        totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
      });
      const badBuilt: BuiltArtifact = {
        manifest: hashed.canonicalManifest,
        artifactDigestHex: hashed.artifactDigestHex,
        artifactDigestLabel: hashed.artifactDigestLabel,
        outDir: badOutDir,
        durationMs: 1,
        warnings: [],
      };
      const badProfile: PlaytestProfile = {
        engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        bootTimeoutMs: 10_000,
        requiresWebGL: false,
        requiresPressMakeHook: true,
        allowSmokePromotion: false,
        mandatoryAssertions: ["boot_no_errors"],
        defaultSeed: 42,
        defaultSceneId: "harbor",
      };
      const badEv = await params.playtest.run({
        artifact: badBuilt,
        profile: badProfile,
        seed: 42,
        startSceneId: "harbor",
        evidenceOutputDir: path.join(smokeTempRoot, "bad-egress-ev"),
      });
      const sawRtcBlock = badEv.consoleErrors.some((e) => /WebRTC/i.test(e));
      const sawSwBlock = badEv.consoleErrors.some((e) => /ServiceWorker/i.test(e));
      record(
        offlinePlaytestCheck,
        !badEv.promotable && trapHits === 0 && sawRtcBlock && sawSwBlock,
        `promotable=${badEv.promotable}, trapHits=${trapHits}, rtcBlocked=${sawRtcBlock}, swBlocked=${sawSwBlock}, consoleErrors=${badEv.consoleErrors.length}`,
      );
      const serviceWorkerCheck = startCheck("real_same_origin_service_worker_blocked");
      const swProbe = await checkRealServiceWorkerRegistration(badBuilt);
      record(
        serviceWorkerCheck,
        swProbe.rejected && swProbe.serverBlocked,
        `registerRejected=${swProbe.rejected}, scriptRequestBlockedByServer=${swProbe.serverBlocked}`,
      );

      const workbenchEgressCheck = startCheck("workbench_and_preview_session_egress_blocked");
      const trapOrigin = `http://127.0.0.1:${trapPort}`;
      const guardTargets = await probeWorkbenchSessionEgress(params.win.webContents.session, preview, trapOrigin);
      const guardBlocked = guardTargets.every((target) => params.blockedWorkbenchRequests.has(target));
      record(
        workbenchEgressCheck,
        guardBlocked && trapHits === 0,
        `sessionBlocked=${guardTargets.filter((url) => params.blockedWorkbenchRequests.has(url)).length}/${guardTargets.length}, trapHits=${trapHits}`,
      );
    } finally {
      await closeSmokeHttpServer(trapServer);
    }

    // 9. Packaged negative checks: untrusted parent origin framing CSP rejection & unauthorized WebContents IPC rejection!
    const wrongOriginCheck = startCheck("negative_wrong_origin_csp_and_ipc_rejection");
    const untrustedParentServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body><iframe id="evil-embed" src="${preview.baseUrl}/"></iframe></body></html>`,
      );
    });
    const evilParentPort = await listenSmokeHttpServer(untrustedParentServer);
    const rogueWin = new BrowserWindow({
      show: false,
      width: 640,
      height: 480,
      webPreferences: {
        preload: params.preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    try {
      let cspFrameFailedCode: number | null = null;
      rogueWin.webContents.on("did-fail-load", (_ev, errorCode, _desc, validatedURL, isMainFrame) => {
        if (!isMainFrame && validatedURL.startsWith(preview.origin)) {
          cspFrameFailedCode = errorCode;
        }
      });
      await rogueWin.loadURL(`http://127.0.0.1:${evilParentPort}/`);
      await new Promise((r) => setTimeout(r, 400));
      const rogueIpcRejected = (await rogueWin.webContents.executeJavaScript(`(async () => {
        try {
          await window.pressmakeDesktop.getHostStatus();
          return false;
        } catch (e) {
          return /Rejected IPC call/i.test(String(e));
        }
      })()`)) as boolean;
      let evilEmbedExecutedGame = false;
      for (const f of rogueWin.webContents.mainFrame.frames) {
        const ran = await f
          .executeJavaScript(`Boolean(window.__PRESSMAKE__ || document.querySelector("canvas"))`)
          .catch(() => false);
        if (ran) evilEmbedExecutedGame = true;
      }
      const evilEmbedBlocked = cspFrameFailedCode !== null && !evilEmbedExecutedGame;
      record(
        wrongOriginCheck,
        rogueIpcRejected && evilEmbedBlocked,
        `rogueIpcRejected=${rogueIpcRejected}, evilEmbedBlocked=${evilEmbedBlocked}, failCode=${cspFrameFailedCode}`,
      );
    } finally {
      if (!rogueWin.isDestroyed()) rogueWin.destroy();
      await closeSmokeHttpServer(untrustedParentServer);
    }

    // 9b. M2 Credential Leak Canary (live 401 echo + cross-preset isolation + SQLite attempts audit!):
    // Stores BYOK canary via OS safeStorage (Keychain/DPAPI), hits a local HTTP 401 server echoing
    // the raw canary key via BOTH testByokConnection AND submitAgentTurn, verifies preset switching
    // NEVER forwards a new preset's key to a stale custom Base URL, and proves 0 canary leaks in
    // IPC responses, SQLite attempts.error_message, credentials.enc.json, ai-settings.json, worker env, & ZIP!
    const byokCanaryCheck = startCheck("safe_storage_byok_canary_zero_leak");
    const canarySecret = `sk-pressmake-canary-${Date.now().toString(36)}-DO-NOT-LEAK`;
    const crossPresetCanary = `sk-ant-cross-preset-${Date.now().toString(36)}-NEVER-FORWARD`;
    smokeSecrets.push(canarySecret, crossPresetCanary);
    let echo401SawCrossPresetKey = false;
    let echo401HitCount = 0;
    const echo401Server = createServer((req, res) => {
      echo401HitCount++;
      const authHeader = String(req.headers.authorization ?? "");
      const apiKeyHeader = String(req.headers["x-api-key"] ?? "");
      if (authHeader.includes(crossPresetCanary) || apiKeyHeader.includes(crossPresetCanary)) {
        echo401SawCrossPresetKey = true;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${canarySecret}` } }));
    });
    const echo401Port = await listenSmokeHttpServer(echo401Server);
    const echo401BaseUrl = `http://127.0.0.1:${echo401Port}/v1`;
    let canaryRes: {
      savedJson: string;
      listedJson: string;
      settingsJson: string;
      byokTestJson: string;
      agentTurnJson: string;
      crossPresetTestJson: string;
      hasCustomConfigured: boolean;
      presetCount: number;
    };
    try {
      const stateForCanary = (await params.win.webContents.executeJavaScript(
        `window.pressmakeDesktop.getProjectState()`,
      )) as StudioProjectSnapshot;
      canaryRes = (await params.win.webContents.executeJavaScript(`(async () => {
        const saved = await window.pressmakeDesktop.setProviderSecret({
          providerId: "custom-openai",
          secret: ${JSON.stringify(canarySecret)},
        });
        await window.pressmakeDesktop.setProviderSecret({
          providerId: "anthropic",
          secret: ${JSON.stringify(crossPresetCanary)},
        });
        const listed = await window.pressmakeDesktop.listConfiguredProviders();
        const presets = await window.pressmakeDesktop.getByokPresets();
        const settings = await window.pressmakeDesktop.getAiSettings();
        const updated = await window.pressmakeDesktop.saveAiSettings({
          ...settings,
          activeEngine: "pi-byok",
          byok: {
            presetId: "custom-openai",
            providerId: "custom-openai",
            modelId: "gpt-4o-mini",
            baseUrl: ${JSON.stringify(echo401BaseUrl)},
            apiProtocol: "openai-completions",
          },
        });
        const byokTest = await window.pressmakeDesktop.testByokConnection({
          presetId: "custom-openai",
          providerId: "custom-openai",
          modelId: "gpt-4o-mini",
          baseUrl: ${JSON.stringify(echo401BaseUrl)},
          apiProtocol: "openai-completions",
        });
        const agentTurn = await window.pressmakeDesktop.submitAgentTurn({
          projectId: ${JSON.stringify(stateForCanary.project.projectId)},
          projectSessionId: ${JSON.stringify(stateForCanary.projectSessionId)},
          prompt: "canary 401 redaction probe",
          expectedRevision: ${stateForCanary.pointers.previewRev!},
          expectedCasVersion: ${stateForCanary.pointers.casVersion},
          maxAiRepairRounds: 0,
        });
        // Switching to built-in preset while saved settings still point to custom-openai MUST NOT send anthropic key to echo401Server!
        const crossPresetTest = await window.pressmakeDesktop.testByokConnection({
          presetId: "anthropic",
          providerId: "anthropic",
          modelId: "claude-sonnet-4-20250514",
        }).catch((e) => ({ ok: false, errorMessage: String(e) }));
        return {
          savedJson: JSON.stringify(saved),
          listedJson: JSON.stringify(listed),
          settingsJson: JSON.stringify(updated),
          byokTestJson: JSON.stringify(byokTest),
          agentTurnJson: JSON.stringify(agentTurn),
          crossPresetTestJson: JSON.stringify(crossPresetTest),
          hasCustomConfigured: Array.isArray(listed) && listed.includes("custom-openai"),
          presetCount: Array.isArray(presets) ? presets.length : 0,
        };
      })()`)) as typeof canaryRes;
    } finally {
      await closeSmokeHttpServer(echo401Server);
    }
    const encFileRaw = await readFile(
      path.join(app.getPath("userData"), "credentials.enc.json"),
      "utf8",
    ).catch(() => "");
    const aiSettingsRaw = await readFile(
      path.join(app.getPath("userData"), "ai-settings.json"),
      "utf8",
    ).catch(() => "");
    // Close the only ledger connection so SQLite checkpoints the audited attempts out of WAL.
    await params.win.webContents.executeJavaScript(`window.pressmakeDesktop.closeProject()`);
    const sqliteRawBytes = await readFile(
      path.join(createdSnap.workspaceDir, ".pressmake", "ledger.sqlite"),
    );
    const sqliteText = sqliteRawBytes.toString("latin1");
    const workerAuditAfterSecret = await params.worker.call<WorkerEnvAudit>("auditEnvironment");
    const zipTextAfter = (await readFile(outZip)).toString("latin1");
    await params.win.webContents.executeJavaScript(`(async () => {
      await window.pressmakeDesktop.deleteProviderSecret({ providerId: "custom-openai" });
      await window.pressmakeDesktop.deleteProviderSecret({ providerId: "anthropic" });
    })()`);
    const listedAfterDelete = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.listConfiguredProviders()`,
    )) as string[];
    const allOutputText = [
      canaryRes.savedJson,
      canaryRes.listedJson,
      canaryRes.settingsJson,
      canaryRes.byokTestJson,
      canaryRes.agentTurnJson,
      canaryRes.crossPresetTestJson,
      encFileRaw,
      aiSettingsRaw,
      sqliteText,
      zipTextAfter,
    ].join("\n");
    const canaryLeaked =
      allOutputText.includes(canarySecret) ||
      allOutputText.includes(crossPresetCanary) ||
      echo401SawCrossPresetKey ||
      workerAuditAfterSecret.hasLeakedVars;
    record(
      byokCanaryCheck,
      canaryRes.hasCustomConfigured &&
        canaryRes.presetCount >= 5 &&
        echo401HitCount >= 2 &&
        encFileRaw.length > 0 &&
        !canaryLeaked &&
        !listedAfterDelete.includes("custom-openai") &&
        !listedAfterDelete.includes("anthropic"),
      JSON.stringify({
        hasCustomConfigured: canaryRes.hasCustomConfigured,
        presetCount: canaryRes.presetCount,
        echo401HitCount,
        echo401SawCrossPresetKey,
        encryptedFilePresent: encFileRaw.length > 0,
        canaryLeaked,
        deletedCleanly:
          !listedAfterDelete.includes("custom-openai") && !listedAfterDelete.includes("anthropic"),
      }),
    );

    await verifyM4Workbench(contents, params.worker, startCheck, record);

    // 10. Unauthorized path rejection + authorized reopen + managed canonical reopen + corrupted CAS `needs_repair` detection!
    const projectAuthCheck = startCheck("existing_project_auth_and_repair_detection");
    const existingCliProj = path.join(smokeTempRoot, "existing-stage1-proj");
    await params.worker.call("createProject", {
      targetDir: existingCliProj,
      name: "Stage1 CLI Project",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    await params.worker.call("closeProject");

    // First confirm unauthorized path is REJECTED before picker authorization!
    const unauthBlocked = (await params.win.webContents.executeJavaScript(`(async () => {
      try {
        await window.pressmakeDesktop.openProject({ projectDir: ${JSON.stringify(existingCliProj)}, autoBootstrapV1: false });
        return false;
      } catch (e) {
        return /not authorized/i.test(String(e));
      }
    })()`)) as boolean;
    await params.ipc.authorizeProjectDir(existingCliProj);
    const openedExisting = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.openProject({ projectDir: ${JSON.stringify(existingCliProj)}, autoBootstrapV1: false })`,
    )) as StudioProjectSnapshot;

    // Now reopen Smoke Cove (under managedProjectsRoot, testing canonical `/private/var` vs `/var`!) after corrupting v1 -> MUST enter `needs_repair`!
    await params.win.webContents.executeJavaScript(`window.pressmakeDesktop.closeProject()`);
    const v1Digest = v1Res.revision!.artifactDigestHex;
    // Remove BOTH sealed artifact manifest & index.html so startup check detects unrecoverable corruption!
    await rm(
      path.join(
        createdSnap.workspaceDir,
        ".pressmake",
        "cas",
        "artifacts",
        v1Digest,
        "manifest.json",
      ),
    );
    await rm(
      path.join(
        createdSnap.workspaceDir,
        ".pressmake",
        "cas",
        "artifacts",
        v1Digest,
        "files",
        "index.html",
      ),
    );
    const repairSnap = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.openProject({ projectDir: ${JSON.stringify(createdSnap.workspaceDir)}, autoBootstrapV1: false })`,
    )) as StudioProjectSnapshot;
    record(
      projectAuthCheck,
      unauthBlocked && !openedExisting.needsRepair && repairSnap.needsRepair && repairSnap.bootstrapState === "needs_repair",
      `unauthBlocked=${unauthBlocked}, existingOk=${!openedExisting.needsRepair}, repair=${repairSnap.bootstrapState}`,
    );

    // 11. Same-WebContents subframe `senderFrame !== mainFrame` real IPC negative test!
    // Uses a smoke-only BrowserWindow with `nodeIntegrationInSubFrames: true` wired to the EXACT
    // production `registerDesktopIpc(...)` so a real child iframe on the SAME WebContents invokes
    // `window.pressmakeDesktop.getHostStatus()` and exercises Main's `senderFrame !== mainFrame` guard!
    const sameWebContentsCheck = startCheck("same_webcontents_subframe_ipc_rejection");
    params.ipc.dispose();
    const subframeServer = createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'self'; frame-ancestors ${WORKBENCH_ORIGIN}`,
      });
      res.end("<!doctype html><html><body>subframe-ipc-probe</body></html>");
    });
    const sfPort = await listenSmokeHttpServer(subframeServer);
    const subframeSession = session.fromPartition("pm-smoke-subframe", { cache: false });
    lockWorkbenchSession(subframeSession, () => `http://127.0.0.1:${sfPort}`);
    registerWorkbenchProtocol(subframeSession, params.rendererDir);
    const subframeWin = new BrowserWindow({
      show: false,
      width: 640,
      height: 480,
      webPreferences: {
        session: subframeSession,
        preload: params.preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: true,
      },
    });
    const subframeIpc = registerDesktopIpc({
      mainWindow: subframeWin,
      worker: params.worker,
      secretStore: params.secretStore,
      managedProjectsRoot: params.managedProjectsRoot,
      isPackaged: params.isPackaged,
      ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
    });
    try {
      await subframeWin.loadURL(`${WORKBENCH_ORIGIN}/index.html`);
      const mainFrameOk = (await subframeWin.webContents.executeJavaScript(`(async () => {
        const st = await window.pressmakeDesktop.getHostStatus();
        return Boolean(st && typeof st.hasActiveProject === "boolean");
      })()`)) as boolean;

      await subframeWin.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const iframe = document.getElementById("stage-frame");
        if (!iframe) return reject(new Error("Missing #stage-frame"));
        const timer = setTimeout(() => reject(new Error("Subframe load timeout")), 10000);
        iframe.onload = () => { clearTimeout(timer); resolve(true); };
        iframe.src = ${JSON.stringify(`http://127.0.0.1:${sfPort}/`)};
      })`);

      const childFrame = subframeWin.webContents.mainFrame.frames.find((f) =>
        f.url.startsWith(`http://127.0.0.1:${sfPort}`),
      );
      const subframeRejection = childFrame
        ? ((await childFrame.executeJavaScript(`(async () => {
            if (!window.pressmakeDesktop) return "missing_bridge";
            try {
              await window.pressmakeDesktop.getHostStatus();
              return "unexpected_success";
            } catch (e) {
              return String(e);
            }
          })()`)) as string)
        : "missing_child_frame";
      record(
        sameWebContentsCheck,
        mainFrameOk && /Rejected IPC call from non-main subframe/i.test(subframeRejection),
        `mainFrameOk=${mainFrameOk}, subframeRejection=${subframeRejection}`,
      );
    } finally {
      subframeIpc.dispose();
      if (!subframeWin.isDestroyed()) subframeWin.destroy();
      await closeSmokeHttpServer(subframeServer);
    }

    // 12. M1 Legacy Stage 1 artifact backward compatibility (artifact WITHOUT `previewBridge.ts` renders cleanly & degrades bridge to "legacy")
    const legacyArtifactCheck = startCheck("legacy_stage1_artifact_compat");
    const legacyDir = path.join(smokeTempRoot, "legacy-stage1-artifact");
    await mkdir(path.join(legacyDir, "assets"), { recursive: true });
    const legacyHtml = Buffer.from(
      `<!doctype html><html><body><canvas width="320" height="240"></canvas><script src="./assets/main.js"></script></body></html>`,
      "utf8",
    );
    const legacyJs = Buffer.from(
      `window.__PRESSMAKE__={schemaVersion:1,getSnapshot:()=>({schemaVersion:1,phase:"playing",sceneId:"harbor",tick:1,seed:42,metrics:{score:0},recentEvents:[],objects:[]})};`,
      "utf8",
    );
    await writeFile(path.join(legacyDir, "index.html"), legacyHtml);
    await writeFile(path.join(legacyDir, "assets", "main.js"), legacyJs);
    const legacyHashed = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: "phaser-2d",
      entry: "index.html",
      servingProfile: "standard-static",
      files: [
        {
          path: "index.html",
          bytes: legacyHtml.byteLength,
          sha256Hex: sha256Hex(legacyHtml),
          contentType: "text/html; charset=utf-8",
        },
        {
          path: "assets/main.js",
          bytes: legacyJs.byteLength,
          sha256Hex: sha256Hex(legacyJs),
          contentType: "text/javascript; charset=utf-8",
        },
      ],
      totalBytes: legacyHtml.byteLength + legacyJs.byteLength,
    });
    const legacyNonce = "legacy0123456789abcdef0123456789";
    const legacySrv = await startSealedArtifactServer(
      {
        manifest: legacyHashed.canonicalManifest,
        artifactDigestHex: legacyHashed.artifactDigestHex,
        artifactDigestLabel: legacyHashed.artifactDigestLabel,
        outDir: legacyDir,
        durationMs: 1,
        warnings: [],
      },
      {
        mode: "desktop-preview",
        frameAncestorsOrigin: WORKBENCH_ORIGIN,
        bridgeNonce: legacyNonce,
      },
    );
    const legacyOrigin = new URL(legacySrv.baseUrl).origin;
    const legacySession = session.fromPartition("pm-smoke-legacy", { cache: false });
    lockWorkbenchSession(legacySession, () => legacyOrigin);
    registerWorkbenchProtocol(legacySession, params.rendererDir);
    const legacyWin = new BrowserWindow({
      show: false,
      width: 960,
      height: 600,
      webPreferences: {
        session: legacySession,
        preload: params.preloadPath,
        webgl: !FORCE_CANVAS2D,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    try {
      await legacyWin.loadURL(`${WORKBENCH_ORIGIN}/index.html`);
      const legacyPreviewInfo: PreviewSessionInfo = {
        projectSessionId: "legacy-session",
        baseUrl: legacySrv.baseUrl,
        origin: legacyOrigin,
        revision: 1,
        isPrebuiltSample: false,
        artifactDigestHex: legacyHashed.artifactDigestHex,
        artifactDigestLabel: legacyHashed.artifactDigestLabel,
        bridgeNonce: legacyNonce,
        frameAncestorsOrigin: WORKBENCH_ORIGIN,
        seed: 42,
        sceneId: "harbor",
      };
      const legacyMount = (await legacyWin.webContents.executeJavaScript(
        `window.__PM_WORKBENCH_TEST__.mountPreview(${JSON.stringify(legacyPreviewInfo)}, true)`,
      )) as { bridge?: { mode?: string }; mounted?: boolean };
      const legacyFrame = legacyWin.webContents.mainFrame.frames.find((f) =>
        f.url.startsWith(legacyOrigin),
      );
      const legacyInner = legacyFrame
        ? ((await legacyFrame.executeJavaScript(
            `({ hasCanvas: Boolean(document.querySelector("canvas")), hasHook: Boolean(window.__PRESSMAKE__) })`,
          )) as { hasCanvas: boolean; hasHook: boolean })
        : null;
      record(
        legacyArtifactCheck,
        Boolean(
          legacyMount?.mounted &&
            legacyMount?.bridge?.mode === "legacy" &&
            legacyInner?.hasCanvas &&
            legacyInner?.hasHook,
        ),
        `mount=${JSON.stringify(legacyMount)}, inner=${JSON.stringify(legacyInner)}`,
      );
    } finally {
      if (!legacyWin.isDestroyed()) legacyWin.destroy();
      await legacySrv.close();
    }

    // 24. M3.1 packaged verification: Projects Hub UI + Three.js 3D (`skyward-drift`) build, Playtest, rename & CAS storage stats
    const projectsHubCheck = startCheck("m3_projects_hub_and_three_3d_preview");
    const threeDir = path.join(smokeTempRoot, "smoke-three-3d");
    try {
      await params.worker.call("closeProject").catch(() => {});
      const threeSnap = await params.worker.call<StudioProjectSnapshot>("createProject", {
        targetDir: threeDir,
        name: "Skyward Smoke 3D",
        engineId: "three-3d",
        skeletonId: "skyward-drift",
        autoBootstrapV1: false,
      });
      const threeV1 = await params.worker.call<TurnExecutionResult | null>("ensureV1Bootstrapped", {
        projectId: threeSnap.project.projectId,
        projectSessionId: threeSnap.projectSessionId,
      });
      const renamedThree = await params.worker.call<StudioProjectSnapshot>("renameProject", {
        projectId: threeSnap.project.projectId,
        projectSessionId: threeSnap.projectSessionId,
        name: "Skyward Renamed 3D",
      });
      const threeStats = await params.worker.call<{ blobCount: number; totalBytes: number }>(
        "getProjectStorageStats",
        {
          projectId: threeSnap.project.projectId,
          projectSessionId: threeSnap.projectSessionId,
        },
      );
      const hubProbe = (await params.win.webContents.executeJavaScript(`(async () => {
        const api = window.__PM_WORKBENCH_TEST__;
        api?.openProjectsHub?.();
        const hubOpen = document.getElementById("projects-hub-modal")?.classList.contains("open") ?? false;
        api?.closeProjectsHub?.();
        api?.openNewProjectModal?.("three-3d");
        const newOpen = document.getElementById("new-project-modal")?.classList.contains("open") ?? false;
        api?.closeNewProjectModal?.();
        return { hubOpen, newOpen };
      })()`)) as { hubOpen: boolean; newOpen: boolean };
      record(
        projectsHubCheck,
        Boolean(
          threeV1?.committed &&
            threeV1.revision?.revision === 1 &&
            renamedThree.project.name === "Skyward Renamed 3D" &&
            threeStats.blobCount > 0 &&
            hubProbe.hubOpen &&
            hubProbe.newOpen,
        ),
        `v1=${threeV1?.committed}, err=${threeV1?.errorMessage ?? "none"}, blobs=${threeStats.blobCount}, hub=${JSON.stringify(hubProbe)}`,
      );
    } finally {
      await params.worker.call("closeProject").catch(() => {});
    }

    const sharedShipCheck = startCheck("desktop_shared_ship_verification");
    const sharedShip = await verifyDesktopSharedShip(params.worker, path.join(smokeTempRoot, "shared-ship"));
    record(sharedShipCheck, true, sharedShip);

    const summary = {
      ok: true,
      platform: process.platform,
      arch: process.arch,
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      checks,
    };
    if (outPath) {
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }
    console.log("PRESSMAKE_SMOKE_PASS", JSON.stringify(summary));
  } catch (err) {
    const summary = {
      ok: false,
      platform: process.platform,
      arch: process.arch,
      error: redactSmokeError(err instanceof Error ? err.stack || err.message : String(err)),
      checks,
    };
    if (outPath) {
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }
    console.error("PRESSMAKE_SMOKE_FAIL", JSON.stringify(summary));
    process.exitCode = 1;
  } finally {
    unsubSmokeEvents();
    await rm(smokeTempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function bootstrapDesktopApp(): Promise<void> {
  const paths = resolveDesktopRuntimePaths({ moduleUrl: import.meta.url });
  if (paths.artKitDir && !process.env.PRESSMAKE_ART_KIT_DIR) {
    process.env.PRESSMAKE_ART_KIT_DIR = paths.artKitDir;
  }
  if (paths.kitbashScriptPath && !process.env.PRESSMAKE_KITBASH_SCRIPT) {
    process.env.PRESSMAKE_KITBASH_SCRIPT = paths.kitbashScriptPath;
  }

  const workbenchPartition =
    IS_SMOKE_TEST || IS_GPU_PROBE_SMOKE
      ? "pressmake-workbench-smoke"
      : "persist:pressmake-workbench";
  const workbench = session.fromPartition(workbenchPartition, { cache: false });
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
    workerEntryPath: paths.workerEntryPath,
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

  const win = createWorkbenchWindow({
    session: workbench,
    preloadPath: paths.preloadPath,
    showWindow: !IS_SMOKE_TEST && !IS_GPU_PROBE_SMOKE,
    getAllowedPreviewOrigin: () => ipcController?.getActivePreviewOrigin() ?? null,
    getPendingPreviewOrigin: () => ipcController?.getPendingPreviewOrigin() ?? null,
    cloudOrigins,
  });
  mainWindow = win;

  // Ensure closing the main window on macOS deterministically closes any open project,
  // shuts down its preview server, stops any launched Godot editor, and cleans up draft staging!
  let cleaningUpClose = false;
  win.on("close", (ev) => {
    if (quittingAppConfirmed || IS_SMOKE_TEST || IS_GPU_PROBE_SMOKE) return;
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

  await win.loadURL(`${WORKBENCH_ORIGIN}/index.html`);

  if (!IS_SMOKE_TEST && !IS_GPU_PROBE_SMOKE) {
    void ipcController.probeGodotOnStartup().catch(() => {});
  }

  if (!IS_SMOKE_TEST && !IS_GPU_PROBE_SMOKE) {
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

  if (IS_GPU_PROBE_SMOKE) {
    await runGpuPathProbeSmoke({ win, worker });
    await stopGameServicesBroker();
    await worker.stop();
    app.exit(process.exitCode ? 1 : 0);
    return;
  }

  if (IS_SMOKE_TEST) {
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
  if (quittingAppConfirmed || IS_SMOKE_TEST || IS_GPU_PROBE_SMOKE) {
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
    if ((IS_SMOKE_TEST || IS_GPU_PROBE_SMOKE) && process.env.PRESSMAKE_SMOKE_OUT) {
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
