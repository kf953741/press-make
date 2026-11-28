import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BrowserWindow, app, protocol, session, type Session } from "electron";
import { inferArtifactContentType, type BuiltArtifact, type PlaytestProfile } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import {
  extractZipEntries,
  verifyItchHtml5Zip,
  type PreviewSessionInfo,
  type SecretStore,
  type StudioProjectSnapshot,
  type StudioRollbackResult,
} from "@pressmake/studio-host/main";
import { decodeStandardPngRgba, startSealedArtifactServer } from "@pressmake/playtest/kernel";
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
import { ElectronPlaytestRunner } from "./electron-playtest.js";
import { registerDesktopIpc, type DesktopIpcController } from "./ipc.js";
import { createElectronSecretStore } from "./secrets.js";
import { StudioWorkerBridge } from "./worker-bridge.js";

const APP_USER_MODEL_ID = "com.pressmake.desktop";
const IS_SMOKE_TEST = process.env.PRESSMAKE_SMOKE_TEST === "1";

if (IS_SMOKE_TEST) {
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
  // Keep hardware compositor active (do NOT call `app.disableHardwareAcceleration()`, which
  // forces Electron 45 Windows onto a broken software OSR path that rejects `CreateFrameSink`!).
  // Disable WebGL only on Windows CI smoke so Phaser.AUTO picks 60 FPS Canvas2D cleanly.
  if (process.platform === "win32" && process.env.CI === "true") {
    app.commandLine.appendSwitch("disable-webgl");
    app.commandLine.appendSwitch("disable-webgl2");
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
if (!IS_SMOKE_TEST) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  }
}

const RENDERER_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

const WORKBENCH_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'none'",
  "frame-src http://127.0.0.1:*",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

let mainWindow: BrowserWindow | null = null;
let workerBridge: StudioWorkerBridge | null = null;
let ipcController: DesktopIpcController | null = null;

function lockWorkbenchSession(
  workbench: Session,
  getActivePreviewOrigin: () => string | null,
  onBlocked?: (url: string) => void,
): void {
  workbench.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  workbench.setPermissionCheckHandler(() => false);
  workbench.webRequest.onBeforeRequest(({ url }, callback) => {
    let allowed = isTrustedWorkbenchUrl(url) ||
      url.startsWith("devtools://") || url.startsWith("data:") || url.startsWith("blob:");
    if (!allowed) {
      const previewOrigin = getActivePreviewOrigin();
      allowed = previewOrigin !== null && URL.parse(url)?.origin === previewOrigin;
    }
    if (!allowed) onBlocked?.(url);
    callback({ cancel: !allowed });
  });
}

function registerWorkbenchProtocol(workbench: Session, rendererDir: string): void {
  const canonicalRendererDir = path.resolve(rendererDir);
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
          "content-security-policy": WORKBENCH_CSP,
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
}): BrowserWindow {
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
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  });

  // Strict popup, webview, and navigation lockdown
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-attach-webview", (ev) => ev.preventDefault());
  win.webContents.on("will-navigate", (ev, navUrl) => {
    if (!isTrustedWorkbenchUrl(navUrl)) {
      ev.preventDefault();
    }
  });
  win.webContents.on("will-frame-navigate", (details) => {
    if (details.isMainFrame) {
      if (!isTrustedWorkbenchUrl(details.url)) {
        details.preventDefault();
      }
      return;
    }
    try {
      const targetOrigin = new URL(details.url).origin;
      const allowedPreview = params.getAllowedPreviewOrigin();
      if (!allowedPreview || targetOrigin !== allowedPreview) {
        details.preventDefault();
      }
    } catch {
      details.preventDefault();
    }
  });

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

async function runPackagedSmokeVerification(params: {
  win: BrowserWindow;
  worker: StudioWorkerBridge;
  ipc: DesktopIpcController;
  secretStore: SecretStore;
  isPackaged: boolean;
  playtest: ElectronPlaytestRunner;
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

  const checks: Record<string, { ok: boolean; detail: string }> = {};
  const record = (name: string, ok: boolean, detail: string) => {
    checks[name] = { ok, detail };
    traceStep(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
    if (!ok) {
      throw new Error(`Smoke check "${name}" failed: ${detail}`);
    }
  };

  const unsubSmokeEvents = params.worker.onEvent((ev) => {
    traceStep(`[worker-event] ${ev.event.type}`);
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

    // 3b. M1 Quiet Workbench UI chrome + dark/warm-light native theme toggle
    const uiThemeProbe = (await params.win.webContents.executeJavaScript(`(async () => {
      const api = window.__PM_WORKBENCH_TEST__;
      if (!api) return { ok: false, reason: "missing_workbench_hook" };
      const initial = api.getState();
      await api.setTheme("light");
      const lightTheme = api.getState().theme;
      await api.setTheme("dark");
      const darkTheme = api.getState().theme;
      return {
        ok: Boolean(document.getElementById("quick-turnRate") && document.getElementById("quick-boostMultiplier")),
        iframeCount: initial.iframeCount,
        lightTheme,
        darkTheme,
      };
    })()`)) as { ok: boolean; iframeCount: number; lightTheme: string; darkTheme: string };
    record(
      "quiet_workbench_ui_and_theme_switch",
      uiThemeProbe.ok &&
        uiThemeProbe.iframeCount === 1 &&
        uiThemeProbe.lightTheme === "light" &&
        uiThemeProbe.darkTheme === "dark",
      JSON.stringify(uiThemeProbe),
    );

    // 4. Zero-key managed Sunlit Cove creation -> instant draft preview BEFORE v1 -> v1 bootstrap via REAL ElectronPlaytestRunner!
    const createdSnap = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.createManagedProject({ name: "Smoke Cove", skeletonId: "sunlit-cove", autoBootstrapV1: false })`,
    )) as StudioProjectSnapshot;
    const draftPreview = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.startPreview({ projectId: ${JSON.stringify(createdSnap.project.projectId)}, projectSessionId: ${JSON.stringify(createdSnap.projectSessionId)} })`,
    )) as PreviewSessionInfo;
    const draftNonceResp = await fetch(`${draftPreview.baseUrl}/__pm_bridge_nonce`);
    const draftNonceJson = draftNonceResp.ok
      ? ((await draftNonceResp.json()) as { protocolVersion?: number; nonce?: string; parentOrigin?: string })
      : null;
    record(
      "instant_draft_preview_before_v1",
      draftPreview.revision === null &&
        draftPreview.isPrebuiltSample === true &&
        draftPreview.bridgeNonce.length >= 16 &&
        draftNonceJson?.protocolVersion === 1 &&
        draftNonceJson?.nonce === draftPreview.bridgeNonce &&
        draftNonceJson?.parentOrigin === WORKBENCH_ORIGIN,
      `rev=${String(draftPreview.revision)}, sample=${draftPreview.isPrebuiltSample}, nonceOk=${draftNonceJson?.nonce === draftPreview.bridgeNonce}`,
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
      `window.pressmakeDesktop.ensureV1Bootstrapped({ projectId: ${JSON.stringify(createdSnap.project.projectId)} })`,
    )) as TurnExecutionResult;
    const stateAfterV1 = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.getProjectState()`,
    )) as StudioProjectSnapshot;
    record(
      "zero_key_v1_electron_playtest",
      Boolean(v1Res.committed && v1Res.revision?.revision === 1 &&
        stateAfterV1.pointers.previewRev === 1 && projectJournalMode === "wal"),
      `committed=${v1Res.committed}, rev=${v1Res.revision?.revision}, projectJournalMode=${projectJournalMode}, err=${v1Res.errorMessage ?? "none"}, assertions=${JSON.stringify(v1Res.evidence?.assertions.filter((a) => !a.passed) ?? [])}`,
    );

    // 5. Desktop preview server (`frame-ancestors pressmake://workbench`) + real cross-origin iframe mount + subframe IPC isolation!
    const preview = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.startPreview({ projectId: ${JSON.stringify(createdSnap.project.projectId)} })`,
    )) as PreviewSessionInfo;
    const htmlResp = await fetch(`${preview.baseUrl}/`);
    const jsResp = await fetch(`${preview.baseUrl}/assets/main.js`);
    const swScriptResp = await fetch(`${preview.baseUrl}/assets/main.js`, {
      headers: { "Service-Worker": "script" },
    });
    const htmlCsp = htmlResp.headers.get("content-security-policy") ?? "";
    const jsCsp = jsResp.headers.get("content-security-policy") ?? "";
    record(
      "desktop_preview_csp",
      htmlCsp.includes(`frame-ancestors ${WORKBENCH_ORIGIN}`) &&
        jsCsp.includes("frame-ancestors 'none'") &&
        swScriptResp.status === 403,
      `htmlCsp=${htmlCsp.slice(0, 90)} | jsCsp=${jsCsp.slice(0, 90)} | swFetchStatus=${swScriptResp.status}`,
    );

    await params.win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const iframe = document.getElementById("stage-frame");
      if (!iframe) return reject(new Error("Missing #stage-frame"));
      const timer = setTimeout(() => reject(new Error("Preview iframe load timeout")), 15000);
      iframe.onload = () => { clearTimeout(timer); resolve(true); };
      iframe.src = ${JSON.stringify(`${preview.baseUrl}/?seed=${preview.seed}&scene=${encodeURIComponent(preview.sceneId)}`)};
    })`);

    // Wait briefly for Phaser canvas inside iframe, then verify iframe has ZERO desktop bridge access!
    await new Promise((r) => setTimeout(r, 350));
    const childFrames = params.win.webContents.mainFrame.frames;
    const gameFrame = childFrames.find((f) => {
      try {
        return new URL(f.url).origin === preview.origin;
      } catch {
        return false;
      }
    });
    const subframeProbe = gameFrame
      ? ((await gameFrame.executeJavaScript(`({
          origin: window.location.origin,
          hasCanvas: Boolean(document.querySelector("canvas")),
          hasHook: Boolean(window.__PRESSMAKE__),
          hasDesktopBridge: typeof window.pressmakeDesktop !== "undefined",
          hasRequire: typeof window.require !== "undefined",
        })`)) as {
          origin: string;
          hasCanvas: boolean;
          hasHook: boolean;
          hasDesktopBridge: boolean;
          hasRequire: boolean;
        })
      : null;
    record(
      "cross_origin_iframe_and_subframe_ipc_isolation",
      Boolean(
        subframeProbe &&
          subframeProbe.origin === preview.origin &&
          subframeProbe.hasCanvas &&
          subframeProbe.hasHook &&
          !subframeProbe.hasDesktopBridge &&
          !subframeProbe.hasRequire,
      ),
      JSON.stringify(subframeProbe),
    );

    // 5b. M1 MessageChannel + Nonce security (wrong-nonce rejected, valid handshake connects, live tuning + real Click-to-Select!)
    const bridgeProbe = (await params.win.webContents.executeJavaScript(`(async () => {
      const iframe = document.getElementById("stage-frame");
      const preview = ${JSON.stringify(preview)};
      // Load with ?pm_bridge=1 and first send a WRONG nonce to verify strict rejection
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

      // Now mount cleanly via Workbench PreviewBridgeClient with the REAL nonce
      const api = window.__PM_WORKBENCH_TEST__;
      const mountRes = await api.mountPreview(preview, true);
      const tuneRes = await api.tuneLive({ turnRate: 4.3, boostMultiplier: 2.05 });
      let boat = null;
      for (let i = 0; i < 20; i++) {
        const proj = api.getLastProjection();
        const found = proj?.objects?.find((o) => o.objectId === "hero-sailboat" && o.screenBounds);
        if (found) {
          boat = found;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      const picked = boat?.screenBounds
        ? await api.pickAtNormalized(boat.screenBounds.x + boat.screenBounds.w / 2, boat.screenBounds.y + boat.screenBounds.h / 2)
        : null;
      return {
        wrongNonceRejected,
        bridgeMode: mountRes?.bridge?.mode ?? "unknown",
        appliedKeys: tuneRes?.appliedKeys ?? [],
        tunedTurnRate: tuneRes?.tuning?.turnRate ?? null,
        tunedBoost: tuneRes?.tuning?.boostMultiplier ?? null,
        pickedObjectId: picked?.objectId ?? null,
        iframeCount: document.querySelectorAll("iframe").length,
      };
    })()`)) as {
      wrongNonceRejected: boolean;
      bridgeMode: string;
      appliedKeys: string[];
      tunedTurnRate: number | null;
      tunedBoost: number | null;
      pickedObjectId: string | null;
      iframeCount: number;
    };
    record(
      "messagechannel_bridge_live_tune_and_click_to_select",
      bridgeProbe.wrongNonceRejected &&
        bridgeProbe.bridgeMode === "connected" &&
        bridgeProbe.appliedKeys.includes("turnRate") &&
        bridgeProbe.appliedKeys.includes("boostMultiplier") &&
        bridgeProbe.tunedTurnRate === 4.3 &&
        bridgeProbe.tunedBoost === 2.05 &&
        bridgeProbe.pickedObjectId === "hero-sailboat" &&
        bridgeProbe.iframeCount === 1,
      JSON.stringify(bridgeProbe),
    );

    // 6. Live tuning save v1 -> v2 via real ElectronPlaytestRunner, single-stage A/B swap, warm rollback (<100ms SQL), and itch.io ZIP export!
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
        expectedRevision: 1,
        expectedCasVersion: ${stateAfterV1.pointers.casVersion},
        tuningPatch: { cruiseSpeed: 260, boostMultiplier: 1.75 }
      })`,
    )) as TurnExecutionResult;
    const stateAfterV2 = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.getProjectState()`,
    )) as StudioProjectSnapshot;

    // 6b. M1 Single-Stage, Single-Iframe A/B compare (v1 <-> v2 with identical seed & sceneId)
    const abSwapProbe = (await params.win.webContents.executeJavaScript(`(async () => {
      const api = window.__PM_WORKBENCH_TEST__;
      const pA = await window.pressmakeDesktop.startPreview({
        projectId: ${JSON.stringify(stateAfterV2.project.projectId)},
        projectSessionId: ${JSON.stringify(stateAfterV2.projectSessionId)},
        revision: 1,
        seed: 42,
        sceneId: "cove-main",
      });
      const mA = await api.swapAb(pA);
      const countA = document.querySelectorAll("iframe").length;
      const pB = await window.pressmakeDesktop.startPreview({
        projectId: ${JSON.stringify(stateAfterV2.project.projectId)},
        projectSessionId: ${JSON.stringify(stateAfterV2.projectSessionId)},
        revision: 2,
        seed: 42,
        sceneId: "cove-main",
      });
      const mB = await api.swapAb(pB);
      const countB = document.querySelectorAll("iframe").length;
      return {
        revA: pA.revision,
        revB: pB.revision,
        seedMatch: pA.seed === 42 && pB.seed === 42 && pA.sceneId === "cove-main" && pB.sceneId === "cove-main",
        modeA: mA?.bridge?.mode,
        modeB: mB?.bridge?.mode,
        countA,
        countB,
      };
    })()`)) as {
      revA: number | null;
      revB: number | null;
      seedMatch: boolean;
      modeA: string;
      modeB: string;
      countA: number;
      countB: number;
    };
    record(
      "single_stage_single_iframe_ab_compare",
      abSwapProbe.revA === 1 &&
        abSwapProbe.revB === 2 &&
        abSwapProbe.seedMatch &&
        abSwapProbe.modeA === "connected" &&
        abSwapProbe.modeB === "connected" &&
        abSwapProbe.countA === 1 &&
        abSwapProbe.countB === 1,
      JSON.stringify(abSwapProbe),
    );

    const rbStart = Date.now();
    const rbRes = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.submitRollback({
        projectId: ${JSON.stringify(stateAfterV2.project.projectId)},
        targetRevision: 1,
        expectedRevision: 2,
        expectedCasVersion: ${stateAfterV2.pointers.casVersion}
      })`,
    )) as StudioRollbackResult;
    const rbElapsedMs = Date.now() - rbStart;

    const outZip = path.join(smokeTempRoot, "smoke-export.zip");
    await params.ipc.authorizeExportPath(outZip);
    await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.exportRevisionZip({ projectId: ${JSON.stringify(stateAfterV2.project.projectId)}, revision: 2, outZipPath: ${JSON.stringify(outZip)} })`,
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

    // 6c. M1 itch.io HTML5 ZIP live subpath (`/subpath/game/`) & iframe verification (ZERO 404s, bridge dormant!)
    const itchSubpathDir = path.join(smokeTempRoot, "itch-unpacked", "subpath", "game");
    for (const [entryName, entryData] of zipEntries.entries()) {
      const dest = path.join(itchSubpathDir, entryName);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, entryData);
    }
    const itchRootDir = path.join(smokeTempRoot, "itch-unpacked");
    const itchNotFoundUrls: string[] = [];
    let itchServedCount = 0;
    const itchServer = createServer(async (req, res) => {
      const reqPath = new URL(req.url || "/", "http://127.0.0.1").pathname;
      if (reqPath === "/host.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><iframe id="itch-frame" src="/subpath/game/index.html" style="width:960px;height:540px;border:0"></iframe></body></html>`);
        return;
      }
      const rel = decodeURIComponent(reqPath).replace(/^\/+/, "");
      const candidate = path.resolve(itchRootDir, rel);
      if (!candidate.startsWith(itchRootDir + path.sep)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      try {
        const body = await readFile(candidate);
        itchServedCount++;
        res.writeHead(200, { "content-type": inferArtifactContentType(rel), "cache-control": "no-store" });
        res.end(body);
      } catch {
        itchNotFoundUrls.push(reqPath);
        res.writeHead(404);
        res.end("Not Found");
      }
    });
    await new Promise<void>((resolve) => itchServer.listen(0, "127.0.0.1", resolve));
    const itchAddr = itchServer.address();
    const itchPort = typeof itchAddr === "object" && itchAddr ? itchAddr.port : 0;
    const itchWin = new BrowserWindow({
      show: false,
      width: 1024,
      height: 640,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    try {
      await itchWin.loadURL(`http://127.0.0.1:${itchPort}/host.html`);
      await new Promise((r) => setTimeout(r, 500));
      const itchChild = itchWin.webContents.mainFrame.frames.find((f) =>
        f.url.includes("/subpath/game/index.html"),
      );
      const itchProbe = itchChild
        ? ((await itchChild.executeJavaScript(`({
            hasCanvas: Boolean(document.querySelector("canvas")),
            hasHook: Boolean(window.__PRESSMAKE__),
            path: window.location.pathname,
          })`)) as { hasCanvas: boolean; hasHook: boolean; path: string })
        : null;
      record(
        "itch_zip_subpath_iframe_live_boot",
        Boolean(
          itchProbe &&
            itchProbe.hasCanvas &&
            itchProbe.hasHook &&
            itchProbe.path === "/subpath/game/index.html" &&
            itchNotFoundUrls.length === 0 &&
            itchServedCount >= 4,
        ),
        `probe=${JSON.stringify(itchProbe)}, served=${itchServedCount}, notFound=${JSON.stringify(itchNotFoundUrls)}`,
      );
    } finally {
      if (!itchWin.isDestroyed()) itchWin.destroy();
      await new Promise<void>((resolve) => itchServer.close(() => resolve()));
    }

    // 7. Evidence frames readable via IPC data URLs (zero `file://`) AND all 8 PNGs decode cleanly with non-zero dimensions!
    const evPayload = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.getRevisionEvidence({ projectId: ${JSON.stringify(stateAfterV1.project.projectId)}, revision: 1 })`,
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
      "evidence_frames_ipc_data_urls",
      allFramesDecoded,
      `frames=${evPayload.frames.length}, decoded=[${decodedDims.join(", ")}]`,
    );

    // 8. ElectronPlaytestRunner MUST block external HTTP, WebSocket, WebRTC, and ServiceWorker egress!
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
    await new Promise<void>((resolve) => trapServer.listen(0, "127.0.0.1", resolve));
    const trapAddr = trapServer.address();
    const trapPort = typeof trapAddr === "object" && trapAddr ? trapAddr.port : 0;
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
        "electron_playtest_blocks_external_http_ws_webrtc_sw",
        !badEv.promotable && trapHits === 0 && sawRtcBlock && sawSwBlock,
        `promotable=${badEv.promotable}, trapHits=${trapHits}, rtcBlocked=${sawRtcBlock}, swBlocked=${sawSwBlock}, consoleErrors=${badEv.consoleErrors.length}`,
      );
      const swProbe = await checkRealServiceWorkerRegistration(badBuilt);
      record(
        "real_same_origin_service_worker_blocked",
        swProbe.rejected && swProbe.serverBlocked,
        `registerRejected=${swProbe.rejected}, scriptRequestBlockedByServer=${swProbe.serverBlocked}`,
      );

      const trapOrigin = `http://127.0.0.1:${trapPort}`;
      const guardTargets = await probeWorkbenchSessionEgress(params.win.webContents.session, preview, trapOrigin);
      const guardBlocked = guardTargets.every((target) => params.blockedWorkbenchRequests.has(target));
      record(
        "workbench_and_preview_session_egress_blocked",
        guardBlocked && trapHits === 0,
        `sessionBlocked=${guardTargets.filter((url) => params.blockedWorkbenchRequests.has(url)).length}/${guardTargets.length}, trapHits=${trapHits}`,
      );
    } finally {
      await new Promise<void>((resolve) => trapServer.close(() => resolve()));
    }

    // 9. Packaged negative checks: untrusted parent origin framing CSP rejection & unauthorized WebContents IPC rejection!
    const untrustedParentServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body><iframe id="evil-embed" src="${preview.baseUrl}/"></iframe></body></html>`,
      );
    });
    await new Promise<void>((resolve) => untrustedParentServer.listen(0, "127.0.0.1", resolve));
    const evilParentAddr = untrustedParentServer.address();
    const evilParentPort = typeof evilParentAddr === "object" && evilParentAddr ? evilParentAddr.port : 0;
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
        "negative_wrong_origin_csp_and_ipc_rejection",
        rogueIpcRejected && evilEmbedBlocked,
        `rogueIpcRejected=${rogueIpcRejected}, evilEmbedBlocked=${evilEmbedBlocked}, failCode=${cspFrameFailedCode}`,
      );
    } finally {
      if (!rogueWin.isDestroyed()) rogueWin.destroy();
      await new Promise<void>((resolve) => untrustedParentServer.close(() => resolve()));
    }

    // 10. Unauthorized path rejection + authorized reopen + managed canonical reopen + corrupted CAS `needs_repair` detection!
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
      "existing_project_auth_and_repair_detection",
      unauthBlocked && !openedExisting.needsRepair && repairSnap.needsRepair && repairSnap.bootstrapState === "needs_repair",
      `unauthBlocked=${unauthBlocked}, existingOk=${!openedExisting.needsRepair}, repair=${repairSnap.bootstrapState}`,
    );

    // 11. Same-WebContents subframe `senderFrame !== mainFrame` real IPC negative test!
    // Uses a smoke-only BrowserWindow with `nodeIntegrationInSubFrames: true` wired to the EXACT
    // production `registerDesktopIpc(...)` so a real child iframe on the SAME WebContents invokes
    // `window.pressmakeDesktop.getHostStatus()` and exercises Main's `senderFrame !== mainFrame` guard!
    params.ipc.dispose();
    const subframeServer = createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'self'; frame-ancestors ${WORKBENCH_ORIGIN}`,
      });
      res.end("<!doctype html><html><body>subframe-ipc-probe</body></html>");
    });
    await new Promise<void>((resolve) => subframeServer.listen(0, "127.0.0.1", resolve));
    const sfAddr = subframeServer.address();
    const sfPort = typeof sfAddr === "object" && sfAddr ? sfAddr.port : 0;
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
        "same_webcontents_subframe_ipc_rejection",
        mainFrameOk && /Rejected IPC call from non-main subframe/i.test(subframeRejection),
        `mainFrameOk=${mainFrameOk}, subframeRejection=${subframeRejection}`,
      );
    } finally {
      subframeIpc.dispose();
      if (!subframeWin.isDestroyed()) subframeWin.destroy();
      await new Promise<void>((resolve) => subframeServer.close(() => resolve()));
    }

    // 12. M1 Legacy Stage 1 artifact backward compatibility (artifact WITHOUT `previewBridge.ts` renders cleanly & degrades bridge to "legacy")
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
        "legacy_stage1_artifact_compat",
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
      error: err instanceof Error ? err.stack || err.message : String(err),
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

  const workbench = session.fromPartition("pressmake-workbench", { cache: false });
  const blockedWorkbenchRequests = new Set<string>();
  lockWorkbenchSession(
    workbench,
    () => ipcController?.getActivePreviewOrigin() ?? null,
    IS_SMOKE_TEST ? (url) => { blockedWorkbenchRequests.add(url); } : undefined,
  );
  registerWorkbenchProtocol(workbench, paths.rendererDir);

  const playtest = new ElectronPlaytestRunner();
  const worker = new StudioWorkerBridge({
    workerEntryPath: paths.workerEntryPath,
    ...(paths.driveHelperPath ? { driveHelperPath: paths.driveHelperPath } : {}),
    engineOptions: paths.engineOptions,
    playtest,
  });
  workerBridge = worker;
  await worker.start();

  const secretStore = createElectronSecretStore();
  const managedProjectsRoot = process.env.PRESSMAKE_MANAGED_PROJECTS_ROOT
    ? path.resolve(process.env.PRESSMAKE_MANAGED_PROJECTS_ROOT)
    : path.join(app.getPath("documents"), "PressMakeProjects");

  const win = createWorkbenchWindow({
    session: workbench,
    preloadPath: paths.preloadPath,
    showWindow: !IS_SMOKE_TEST,
    getAllowedPreviewOrigin: () => ipcController?.getActivePreviewOrigin() ?? null,
  });
  mainWindow = win;

  ipcController = registerDesktopIpc({
    mainWindow: win,
    worker,
    secretStore,
    managedProjectsRoot,
    isPackaged: paths.isPackaged,
    ...(paths.driveHelperPath ? { driveHelperPath: paths.driveHelperPath } : {}),
  });

  await win.loadURL(`${WORKBENCH_ORIGIN}/index.html`);

  if (IS_SMOKE_TEST) {
    await runPackagedSmokeVerification({
      win,
      worker,
      ipc: ipcController,
      secretStore,
      isPackaged: paths.isPackaged,
      playtest,
      preloadPath: paths.preloadPath,
      rendererDir: paths.rendererDir,
      ...(paths.driveHelperPath ? { driveHelperPath: paths.driveHelperPath } : {}),
      managedProjectsRoot,
      blockedWorkbenchRequests,
    });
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

app.on("before-quit", () => {
  ipcController?.dispose();
  void workerBridge?.stop().catch(() => {});
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

void app.whenReady().then(async () => {
  try {
    await bootstrapDesktopApp();
  } catch (err) {
    console.error("Press Make Desktop fatal startup error:", err);
    if (IS_SMOKE_TEST && process.env.PRESSMAKE_SMOKE_OUT) {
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
