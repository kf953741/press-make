import { createServer } from "node:http";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BrowserWindow, app, protocol, session } from "electron";
import type { BuiltArtifact, PlaytestProfile } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import {
  extractZipEntries,
  type PreviewSessionInfo,
  type SecretStore,
  type StudioProjectSnapshot,
} from "@pressmake/studio-host/main";
import { decodeStandardPngRgba } from "@pressmake/playtest/kernel";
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

function registerWorkbenchProtocol(rendererDir: string): void {
  const canonicalRendererDir = path.resolve(rendererDir);
  protocol.handle(WORKBENCH_SCHEME, async (request) => {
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
              color: "#15171c",
              symbolColor: "#e6e8ec",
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
    backgroundColor: "#15171c",
    ...platformChrome,
    webPreferences: {
      preload: params.preloadPath,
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

async function runPackagedSmokeVerification(params: {
  win: BrowserWindow;
  worker: StudioWorkerBridge;
  ipc: DesktopIpcController;
  secretStore: SecretStore;
  isPackaged: boolean;
  playtest: ElectronPlaytestRunner;
  preloadPath: string;
  engineOptions: ReturnType<typeof resolveDesktopRuntimePaths>["engineOptions"];
  managedProjectsRoot: string;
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
      !envAudit.hasLeakedVars && envAudit.sqliteNativeWorking,
      `leaked=${JSON.stringify(envAudit.leakedKeys)}, sqlite=${envAudit.sqliteNativeWorking}, node=${envAudit.nodeVersion}`,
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

    // 4. Zero-key managed Sunlit Cove creation + v1 bootstrap via REAL ElectronPlaytestRunner!
    const createdSnap = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.createManagedProject({ name: "Smoke Cove", skeletonId: "sunlit-cove", autoBootstrapV1: false })`,
    )) as StudioProjectSnapshot;
    const v1Res = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.ensureV1Bootstrapped({ projectId: ${JSON.stringify(createdSnap.project.projectId)} })`,
    )) as TurnExecutionResult;
    const stateAfterV1 = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.getProjectState()`,
    )) as StudioProjectSnapshot;
    record(
      "zero_key_v1_electron_playtest",
      Boolean(v1Res.committed && v1Res.revision?.revision === 1 && stateAfterV1.pointers.previewRev === 1),
      `committed=${v1Res.committed}, rev=${v1Res.revision?.revision}, err=${v1Res.errorMessage ?? "none"}, consoleErrors=${JSON.stringify(v1Res.evidence?.consoleErrors ?? [])}`,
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

    // 6. Live tuning save v1 -> v2 via real ElectronPlaytestRunner, fast rollback v2 -> v1, required+matching projectId guard, and itch.io ZIP export!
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
    const rbStart = Date.now();
    const rbRes = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.submitRollback({
        projectId: ${JSON.stringify(stateAfterV2.project.projectId)},
        targetRevision: 1,
        expectedRevision: 2,
        expectedCasVersion: ${stateAfterV2.pointers.casVersion}
      })`,
    )) as TurnExecutionResult;
    const rbElapsedMs = Date.now() - rbStart;

    const outZip = path.join(smokeTempRoot, "smoke-export.zip");
    await params.ipc.authorizeExportPath(outZip);
    await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.exportRevisionZip({ projectId: ${JSON.stringify(stateAfterV2.project.projectId)}, revision: 2, outZipPath: ${JSON.stringify(outZip)} })`,
    );
    const zipEntries = extractZipEntries(await readFile(outZip));
    record(
      "tuning_rollback_and_zip_export",
      Boolean(
        missingProjectBlocked &&
          wrongProjectBlocked &&
          tuneRes.committed &&
          tuneRes.revision?.revision === 2 &&
          rbRes.committed &&
          zipEntries.has("index.html") &&
          zipEntries.has("assets/main.js"),
      ),
      `missingProjectBlocked=${missingProjectBlocked}, wrongProjectBlocked=${wrongProjectBlocked}, v2=${tuneRes.revision?.revision}, rollbackMs=${rbElapsedMs}, zipFiles=${zipEntries.size}`,
    );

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
        if (decoded.width <= 0 || decoded.height <= 0 || decoded.pixels.byteLength === 0) {
          allFramesDecoded = false;
          break;
        }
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
      const htmlBuf = Buffer.from(
        `<!doctype html><html><body><canvas width="320" height="240"></canvas><script src="./assets/main.js"></script></body></html>`,
        "utf8",
      );
      const jsBuf = Buffer.from(
        `fetch("http://127.0.0.1:${trapPort}/leak").catch(() => {});\n` +
          `try { new WebSocket("ws://127.0.0.1:${trapPort}/ws"); } catch {}\n` +
          `try { new RTCPeerConnection(); } catch {}\n` +
          `try { navigator.serviceWorker?.register("/sw.js")?.catch(() => {}); } catch {}\n`,
        "utf8",
      );
      await writeFile(path.join(badOutDir, "index.html"), htmlBuf);
      await writeFile(path.join(badOutDir, "assets", "main.js"), jsBuf);
      const hashed = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes: htmlBuf.byteLength,
            sha256Hex: sha256Hex(htmlBuf),
            contentType: "text/html; charset=utf-8",
          },
          {
            path: "assets/main.js",
            bytes: jsBuf.byteLength,
            sha256Hex: sha256Hex(jsBuf),
            contentType: "text/javascript; charset=utf-8",
          },
        ],
        totalBytes: htmlBuf.byteLength + jsBuf.byteLength,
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
    const subframeWin = new BrowserWindow({
      show: false,
      width: 640,
      height: 480,
      webPreferences: {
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

  // Deny all browser permissions globally on defaultSession
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);

  registerWorkbenchProtocol(paths.rendererDir);

  const playtest = new ElectronPlaytestRunner();
  const worker = new StudioWorkerBridge({
    workerEntryPath: paths.workerEntryPath,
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
      engineOptions: paths.engineOptions,
      managedProjectsRoot,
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
