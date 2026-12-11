import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { BrowserWindow, app, session, type NativeImage, type Session } from "electron";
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
import type { TurnExecutionResult } from "@pressmake/core";
import { WORKBENCH_ORIGIN, type WorkerEnvAudit } from "../shared/ipc-contract.js";
import type { DesktopAiRuntime } from "./ai-runtime.js";
import type { ElectronPlaytestRunner } from "./electron-playtest.js";
import type { DesktopIpcController, registerDesktopIpc } from "./ipc.js";
import { verifyM4Workbench } from "./m4-smoke.js";
import { verifyDesktopSharedShip } from "./shared-verification-smoke.js";
import { closeSmokeHttpServer, listenSmokeHttpServer } from "./smoke-http-server.js";
import type { StudioWorkerBridge } from "./worker-bridge.js";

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
  hasActiveGameServicesBroker: () => boolean,
): Promise<boolean> {
  const request = JSON.stringify(scope);
  const status = await win.webContents.executeJavaScript(`window.pressmakeDesktop.getGameServicesConfig(${request})`);
  if (status.enabled || hasActiveGameServicesBroker() || "token" in status) return false;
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

export async function runGpuPathProbeSmoke(params: {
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
        const api = window.__PM_WORKBENCH_TEST__;
        if (!api?.waitForInit) throw new Error("GPU probe workbench test hook did not load");
        await api.waitForInit();
      })()`,
    );
    const created = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.createManagedProject({ name: "GPU Probe Cove", skeletonId: "sunlit-cove", autoBootstrapV1: false })`,
    )) as StudioProjectSnapshot;
    const workspaceReady = (await params.win.webContents.executeJavaScript(
      `(async () => {
        const api = window.__PM_WORKBENCH_TEST__;
        const snapshot = await api.syncFromHost();
        api.enterWorkspace("game");
        const state = api.getState();
        const frame = document.getElementById("stage-frame");
        if (!frame) throw new Error("GPU probe workspace stage iframe is missing");
        // Read layout directly so a hidden CI window need not deliver a paint callback.
        const deadline = performance.now() + 15000;
        let rect = frame.getBoundingClientRect();
        while ((rect.width < 16 || rect.height < 16) && performance.now() < deadline) {
          await new Promise((r) => setTimeout(r, 30));
          rect = frame.getBoundingClientRect();
        }
        return {
          projectSessionId: snapshot?.projectSessionId ?? null,
          surface: state.surface,
          activeTab: state.activeTab,
          width: rect.width,
          height: rect.height,
        };
      })()`,
    )) as { projectSessionId: string | null; surface?: string; activeTab?: string; width: number; height: number };
    if (
      workspaceReady.projectSessionId !== created.projectSessionId ||
      workspaceReady.surface !== "workspace" ||
      workspaceReady.activeTab !== "game" ||
      workspaceReady.width < 16 ||
      workspaceReady.height < 16
    ) {
      throw new Error(`GPU probe workspace stage did not become visible: ${JSON.stringify(workspaceReady)}`);
    }
    const preview = (await params.win.webContents.executeJavaScript(
      `window.pressmakeDesktop.startPreview({ projectId: ${JSON.stringify(created.project.projectId)}, projectSessionId: ${JSON.stringify(created.projectSessionId)} })`,
    )) as PreviewSessionInfo;
    const mounted = (await params.win.webContents.executeJavaScript(
      `window.__PM_WORKBENCH_TEST__.mountPreview(${JSON.stringify(preview)}, true)`,
    )) as { mounted?: boolean; bridge?: { mode?: string } };
    const gameFrame = params.win.webContents.mainFrame.frames.find((f) =>
      f.origin === preview.origin,
    );
    const gpuProbe = gameFrame
      ? ((await gameFrame.executeJavaScript(`(async () => {
          document.getElementById("btn-start")?.click();
          let snap = window.__PRESSMAKE__?.getSnapshot?.();
          const deadline = performance.now() + 15000;
          while (performance.now() < deadline && (!snap || snap.phase !== "playing" || (snap.tick ?? 0) < 4)) {
            await new Promise((r) => setTimeout(r, 80));
            snap = window.__PRESSMAKE__?.getSnapshot?.();
          }
          const c = document.querySelector("#phaser-root canvas");
          const running = snap?.phase === "playing" && snap.tick >= 4;
          // Phaser must acquire the canvas context before the probe inspects it.
          const actualCanvasIs2d = Boolean(running && c?.getContext("2d"));
          const gl = running ? (c?.getContext("webgl2") ?? c?.getContext("webgl")) : null;
          const debug = gl?.getExtension("WEBGL_debug_renderer_info");
          const webglRenderer = gl?.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER) ?? null;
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
      JSON.stringify({
        mounted: mounted?.bridge?.mode,
        surface: workspaceReady.surface,
        stageWidth: workspaceReady.width,
        stageHeight: workspaceReady.height,
        ...gpuProbe,
      }),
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

export interface PackagedSmokeVerificationParams {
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
  forceCanvas2d: boolean;
  hasActiveGameServicesBroker: () => boolean;
  redactSensitiveText: (message: string, secrets: readonly string[]) => string;
  lockWorkbenchSession: (workbench: Session, getActivePreviewOrigin: () => string | null) => void;
  registerWorkbenchProtocol: (workbench: Session, rendererDir: string) => void;
  registerDesktopIpc: typeof registerDesktopIpc;
}

interface Item95TimingSample {
  label: string;
  tier: "cold" | "warm" | "after_previous";
  connected: boolean;
  hasImage: boolean;
  engineId: string;
  workspaceMs: number;
  projectId: string;
  workspaceDir: string;
  name: string;
}

interface Item95Phase1Report {
  ok: boolean;
  error?: string;
  samples: Item95TimingSample[];
  enhancePromptCalls: number;
  agentTurnCalls: number;
  receivedAttachmentNames: string[];
  activeRenameChecks: {
    escapeCancelled: boolean;
    imeEnterIgnored: boolean;
    doubleTriggerSingleRename: boolean;
    literalImgZeroNodes: boolean;
    topNameMatches: boolean;
    documentTitleMatches: boolean;
    nativeTitleMatches: boolean;
    survivedTurnCancel: boolean;
    abortSignalFired: boolean;
    sameDevIno: boolean;
    ledgerNameMatches: boolean;
    markerNameMatches: boolean;
    recentNameMatches: boolean;
  };
  inactiveRenameChecks: {
    hubCardUpdated: boolean;
    activePreservedDuringInactiveRename: boolean;
    ledgerNameMatches: boolean;
    markerNameMatches: boolean;
  };
  activeProject: {
    projectId: string;
    workspaceDir: string;
    expectedName: string;
    dev: number;
    ino: number;
  };
  inactiveProject: {
    projectId: string;
    workspaceDir: string;
    expectedName: string;
  };
  keylessWithImageProject: {
    projectId: string;
    workspaceDir: string;
    expectedPrompt: string;
    expectedName: string;
    composerAttachmentRestoredInPhase1: boolean;
  };
}

interface Item95Phase2Report {
  ok: boolean;
  error?: string;
  bootEnhanceCalls: number;
  bootAgentTurnCalls: number;
  ledgerNameMatches: boolean;
  markerNameMatches: boolean;
  sameDevIno: boolean;
  recentListsRenamedActive: boolean;
  recentListsRenamedInactive: boolean;
  hubActiveNameMatches: boolean;
  hubActiveLiteralImgZeroNodes: boolean;
  hubInactiveNameMatches: boolean;
  reopenedSameIdentity: boolean;
  reopenedTopNameMatches: boolean;
  reopenedDocumentTitleMatches: boolean;
  reopenedNativeTitleMatches: boolean;
  keylessImageRestoredAcrossRestart: boolean;
  keylessPromptRestoredAcrossRestart: boolean;
  zeroAutoAiCallsAfterReopen: boolean;
}

function computeSmokePercentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx]!;
}

async function waitForWorkbenchReady(win: BrowserWindow): Promise<void> {
  await win.webContents.executeJavaScript(`(async () => {
    const deadline = Date.now() + 15000;
    while (!window.__PM_WORKBENCH_TEST__?.waitForInit && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await window.__PM_WORKBENCH_TEST__?.waitForInit?.();
  })()`);
}

async function waitForNativeWindowTitle(win: BrowserWindow, expected: string, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (win.getTitle() === expected) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return win.getTitle() === expected;
}

function readLedgerProjectRow(workspaceDir: string): { project_id: string; name: string } | null {
  const db = new DatabaseSync(path.join(workspaceDir, ".pressmake", "ledger.sqlite"), { readOnly: true });
  try {
    return (db.prepare("SELECT project_id, name FROM projects LIMIT 1").get() as { project_id: string; name: string } | undefined) ?? null;
  } finally {
    db.close();
  }
}

async function readMarkerProjectJson(workspaceDir: string): Promise<{ projectId?: string; name?: string } | null> {
  try {
    const raw = await readFile(path.join(workspaceDir, ".pressmake", "project.json"), "utf8");
    return JSON.parse(raw) as { projectId?: string; name?: string };
  } catch {
    return null;
  }
}

async function dispatchTrustedClick(win: BrowserWindow, x: number, y: number): Promise<void> {
  const devtools = win.webContents.debugger;
  await devtools.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await devtools.sendCommand("Input.dispatchMouseEvent", {
    type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1,
  });
  await devtools.sendCommand("Input.dispatchMouseEvent", {
    type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1,
  });
}

function workspaceFrameHasMarker(image: NativeImage, cssWidth: number, markerLeft: number, markerTop = 8): boolean {
  const scale = image.getSize().width / cssWidth;
  if (image.isEmpty() || scale <= 0) return false;
  const y = Math.floor((markerTop + 6) * scale);
  const magenta = image.crop({ x: Math.floor((markerLeft + 6) * scale), y, width: 1, height: 1 }).toBitmap();
  const green = image.crop({ x: Math.floor((markerLeft + 18) * scale), y, width: 1, height: 1 }).toBitmap();
  // Accept the display profile's conversion of the two marker colors.
  return magenta[0]! > 150 && magenta[1]! < 120 && magenta[2]! > 150 &&
    green[0]! < 130 && green[1]! > 160 && green[2]! < 150;
}

let nextWorkspaceMarkerLeft = 8;

async function measureInstantEntryInWindow(
  win: BrowserWindow,
  opts: {
    label: string;
    prompt: string;
    expectedTitle: string;
    returnHomeFirst: boolean;
    submitWithEnter?: boolean;
    attachPngBase64?: string;
    attachFileName?: string;
    previousProjectId?: string | null;
  },
): Promise<{
  workspaceMs: number;
  projectId: string;
  projectSessionId: string;
  workspaceDir: string;
  engineId: string;
  name: string;
  previewRev: number | null;
}> {
  win.focus();
  const contents = win.webContents;
  const verifyOffscreenPaint = process.platform === "darwin" && contents.isOffscreen();
  const verifyColdHomeBitmap = verifyOffscreenPaint && opts.label === "cold-keyless-2d";
  const homeMarkerRect = { x: 12, y: 36, width: 24, height: 12 };
  // Retain a distinct marker location even when a sample reloads the Workbench.
  const markerLeft = nextWorkspaceMarkerLeft;
  nextWorkspaceMarkerLeft += 32;
  const inputPoint = (await win.webContents.executeJavaScript(`(async () => {
    const opts = ${JSON.stringify(opts)};
    const markerLeft = ${markerLeft};
    const appWin = document.getElementById("appWindow");
    if (opts.returnHomeFirst && appWin?.getAttribute("data-surface") !== "home") {
      document.getElementById("btn-rail-home")?.click();
      const homeDeadline = performance.now() + 5000;
      while (appWin?.getAttribute("data-surface") !== "home" && performance.now() < homeDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      if (appWin?.getAttribute("data-surface") !== "home") {
        throw new Error("Item 95 " + opts.label + ": failed to return to Home, surface=" + appWin?.getAttribute("data-surface"));
      }
    }
    const input = document.getElementById("inp-welcome-hero-idea");
    if (!(input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement)) {
      throw new Error("Missing #inp-welcome-hero-idea");
    }
    const createBtn = document.getElementById("btn-welcome-hero-create");
    if (!(createBtn instanceof HTMLButtonElement)) throw new Error("Missing #btn-welcome-hero-create");
    if (opts.attachPngBase64) {
      const fileInput = document.querySelector("#home-composer-tools-slot #inp-composer-file");
      if (!(fileInput instanceof HTMLInputElement)) throw new Error("Missing Home #inp-composer-file");
      const bin = atob(opts.attachPngBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], opts.attachFileName || "smoke-ref.png", { type: "image/png" });
      const dt = new DataTransfer();
      dt.items.add(file);
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      const attDeadline = performance.now() + 4000;
      while (!document.querySelector("#home-attachments-slot .composer-att-chip") && performance.now() < attDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      if (!document.querySelector("#home-attachments-slot .composer-att-chip")) {
        throw new Error("Home reference attachment chip did not render");
      }
    }
    input.value = opts.prompt;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const targetEl = opts.submitWithEnter ? input : createBtn;
    const isHomeSubmitReady = () => {
      const rect = targetEl.getBoundingClientRect();
      return appWin?.getAttribute("data-surface") === "home" && !createBtn.disabled && rect.width > 10 && rect.height > 10;
    };
    const readyDeadline = performance.now() + 4000;
    while (!isHomeSubmitReady() && performance.now() < readyDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    if (!isHomeSubmitReady()) {
      throw new Error("Item 95 " + opts.label + ": Home submit control unavailable, surface=" +
        appWin?.getAttribute("data-surface") + " buttonDisabled=" + createBtn.disabled);
    }
    targetEl.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    if (opts.submitWithEnter) input.focus();
    // Start with a presented Home form. On macOS two rAF callbacks can run
    // before the offscreen compositor has delivered its first frame.
    const homePaintStartedAt = performance.now();
    const homePainted = await new Promise((resolve) => {
      let frame;
      let observer;
      let marker;
      const finish = (ready) => {
        clearTimeout(timer);
        if (frame !== undefined) cancelAnimationFrame(frame);
        observer?.disconnect();
        if (!ready || !${verifyColdHomeBitmap}) marker?.remove();
        resolve(ready);
      };
      const timer = setTimeout(() => finish(false), Math.max(0, readyDeadline - performance.now()));
      if (${process.platform === "darwin"}) {
        marker = document.createElement("span");
        marker.setAttribute("aria-hidden", "true");
        marker.setAttribute("elementtiming", "pm-smoke-home-ready");
        marker.textContent = "PM";
        if (${verifyColdHomeBitmap}) {
          marker.id = "pm-smoke-home-presented";
          marker.style.cssText = "position:fixed;left:${homeMarkerRect.x}px;top:${homeMarkerRect.y}px;" +
            "width:${homeMarkerRect.width}px;height:${homeMarkerRect.height}px;" +
            "background:linear-gradient(90deg,#ff00ff 50%,#00ff00 50%);pointer-events:none;z-index:2147483646;" +
            "font:4px/4px sans-serif;color:#111";
        } else {
          marker.style.cssText = "position:fixed;left:12px;top:8px;pointer-events:none;z-index:2147483646;color:white;font:6px sans-serif";
        }
        observer = new PerformanceObserver((list) => {
          if (list.getEntries().some((entry) => entry.element === marker && entry.presentationTime > 0)) finish(true);
        });
        observer.observe({ type: "element" });
        document.body.append(marker);
      } else {
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(() => finish(true));
        });
      }
    });
    if (!homePainted || !isHomeSubmitReady()) {
      throw new Error("Item 95 " + opts.label + ": Home form did not paint before the trusted input");
    }
    const homePaintWaitMs = Math.round((performance.now() - homePaintStartedAt) * 100) / 100;
    const previous = window.__PM_WORKBENCH_TEST__?.getState()?.projectIdentity;
    const rect = createBtn.getBoundingClientRect();
    const clickPoint = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    const trigger = opts.submitWithEnter ? input : createBtn;
    const triggerType = opts.submitWithEnter ? "keydown" : "click";
    const heroForm = document.getElementById("welcome-hero-form");
    window.__pmItem95WorkspaceFrame = new Promise((resolve, reject) => {
      const setupAt = performance.now();
      let t0 = null;
      let trustedEventFired = false;
      let formSubmitFired = false;
      let rafCount = 0;
      let lastError = null;
      let settled = false;
      let workspacePaintTimeout = null;
      let workspaceFrame = null;
      let workspaceObserver = null;
      let elementObserver = null;
      let marker = null;
      const onError = (ev) => {
        lastError = String(ev?.error?.message || ev?.message || "window error");
      };
      const onRejection = (ev) => {
        lastError = String(ev?.reason?.message || ev?.reason || "unhandledrejection");
      };
      const onFormSubmit = () => {
        formSubmitFired = true;
      };
      const describeEl = (el) => {
        if (!el) return null;
        return (el.tagName || "").toLowerCase() + (el.id ? "#" + el.id : "") + (typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".") : "");
      };
      const buildDiag = () => {
        const ws = document.getElementById("creator-workspace");
        const btnRect = createBtn.getBoundingClientRect();
        const chatRect = document.querySelector("#creator-workspace .chat-pane")?.getBoundingClientRect();
        const stageRect = document.getElementById("stage-pane")?.getBoundingClientRect();
        const toastEl = document.getElementById("toast");
        const statusEl = document.getElementById("welcome-original-status");
        const hitEl = btnRect.width > 0 && btnRect.height > 0
          ? document.elementFromPoint(btnRect.x + btnRect.width / 2, btnRect.y + btnRect.height / 2)
          : null;
        return JSON.stringify({
          label: opts.label,
          mode: opts.submitWithEnter ? "enter" : "click",
          elapsedSinceSetupMs: Math.round((performance.now() - setupAt) * 100) / 100,
          elapsedSinceSubmitMs: t0 === null ? null : Math.round((performance.now() - t0) * 100) / 100,
          trustedEventFired,
          formSubmitFired,
          rafCount,
          hasFocus: document.hasFocus(),
          visibilityState: document.visibilityState,
          surface: appWin?.getAttribute("data-surface") ?? null,
          activeElement: describeEl(document.activeElement),
          inputValueLen: input.value.length,
          buttonDisabled: createBtn.disabled,
          buttonRect: { x: Math.round(btnRect.x), y: Math.round(btnRect.y), w: Math.round(btnRect.width), h: Math.round(btnRect.height) },
          hitTarget: describeEl(hitEl),
          topName: document.getElementById("top-project-name")?.textContent?.trim() ?? null,
          expectedTitle: opts.expectedTitle,
          previousProjectId: previous?.id ?? null,
          projectIdentity: window.__PM_WORKBENCH_TEST__?.getState()?.projectIdentity ?? null,
          wsHidden: ws ? ws.hidden : null,
          wsInert: ws ? ws.hasAttribute("inert") : null,
          chatRect: chatRect ? { w: Math.round(chatRect.width), h: Math.round(chatRect.height) } : null,
          stageRect: stageRect ? { w: Math.round(stageRect.width), h: Math.round(stageRect.height) } : null,
          toast: toastEl?.classList.contains("visible") ? toastEl.textContent?.trim() ?? null : null,
          welcomeStatus: statusEl && !statusEl.classList.contains("hidden") ? statusEl.textContent?.trim() ?? null : null,
          lastError,
        });
      };
      const cleanup = () => {
        clearTimeout(trustedInputTimeout);
        if (workspacePaintTimeout !== null) clearTimeout(workspacePaintTimeout);
        if (workspaceFrame !== null) cancelAnimationFrame(workspaceFrame);
        workspaceObserver?.disconnect();
        elementObserver?.disconnect();
        trigger.removeEventListener(triggerType, start, true);
        heroForm?.removeEventListener("submit", onFormSubmit, true);
        window.removeEventListener("error", onError);
        window.removeEventListener("unhandledrejection", onRejection);
      };
      const fail = (prefix) => {
        if (settled) return;
        settled = true;
        const diag = buildDiag();
        cleanup();
        reject(new Error(prefix + " " + diag));
      };
      const succeed = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const trustedInputTimeout = setTimeout(() => fail("No trusted Item 95 submit/workspace frame:"), 5000);
      const start = (event) => {
        if (settled || !event.isTrusted || (opts.submitWithEnter && event.key !== "Enter")) return;
        trustedEventFired = true;
        clearTimeout(trustedInputTimeout);
        trigger.removeEventListener(triggerType, start, true);
        t0 = performance.now();
        let lastFrameAtMs = t0;
        let longestFrameGapMs = 0;
        const deadline = t0 + 5000;
        workspacePaintTimeout = setTimeout(() => fail("Timed out waiting for instant workspace paint:"), 5000);
        const inspectWorkspace = () => {
          if (settled || marker) return;
          const ws = document.getElementById("creator-workspace");
          const topName = document.getElementById("top-project-name")?.textContent?.trim();
          if (
            appWin?.getAttribute("data-surface") === "workspace" &&
            ws &&
            !ws.hidden &&
            !ws.hasAttribute("inert") &&
            topName === opts.expectedTitle
          ) {
            // Avoid forcing layout or cloning the Workbench state while the form
            // is still creating the project. Check both panes on the candidate frame.
            const chatRect = ws.querySelector(".chat-pane")?.getBoundingClientRect();
            const stageRect = document.getElementById("stage-pane")?.getBoundingClientRect();
            const identity = window.__PM_WORKBENCH_TEST__?.getState()?.projectIdentity;
            if (
              identity?.id && identity.id !== previous?.id &&
              identity.name === opts.expectedTitle && identity.previewRev === null &&
              (chatRect?.width ?? 0) > 100 &&
              (chatRect?.height ?? 0) > 100 &&
              (stageRect?.width ?? 0) > 100 &&
              (stageRect?.height ?? 0) > 100
            ) {
              // Only a frame of the verified workspace can display this marker.
              const domReadyMs = performance.now() - t0;
              marker = document.createElement("div");
              marker.id = "pm-smoke-workspace-presented";
              marker.setAttribute("aria-hidden", "true");
              marker.setAttribute("elementtiming", "pm-workspace-" + markerLeft);
              marker.textContent = "PM";
              marker.style.cssText = "position:fixed;left:" + markerLeft + "px;top:8px;width:24px;height:12px;" +
                "background:linear-gradient(90deg,#ff00ff 50%,#00ff00 50%);pointer-events:none;z-index:2147483646;" +
                "font:4px/4px sans-serif;color:#111";
              // Chromium timestamps the presentation itself. Read the raster
              // afterward to avoid copying every compositor frame during the gate.
              elementObserver = new PerformanceObserver((list) => {
                const entry = list.getEntries().find((item) => item.element === marker);
                if (!entry || !(entry.presentationTime > 0)) return;
                const presentedMs = entry.presentationTime - t0;
                if (presentedMs + 1 < domReadyMs) {
                  fail("Workspace presentation preceded verified layout:");
                  return;
                }
                // The first read can reach the compositor before this frame.
                window.__pmRequestSmokeWorkspaceFrame?.("readback");
                succeed({ presentedMs, paintMs: entry.paintTime > 0 ? entry.paintTime - t0 : null,
                  domReadyMs, inputAtMs: performance.timeOrigin + t0,
                  identity, rafCount, longestFrameGapMs });
              });
              elementObserver.observe({ type: "element" });
              document.body.append(marker);
              const requestSmokeFrame = window.__pmRequestSmokeWorkspaceFrame;
              if (requestSmokeFrame) {
                requestSmokeFrame("ready");
                requestAnimationFrame(() => {
                  if (marker.isConnected) requestSmokeFrame("readback");
                });
              }
              return;
            }
          }
          if (performance.now() > deadline) {
            fail("Timed out waiting for instant workspace paint:");
            return;
          }
        };
        const pollFrame = () => {
          if (settled) return;
          rafCount += 1;
          const now = performance.now();
          longestFrameGapMs = Math.max(longestFrameGapMs, now - lastFrameAtMs);
          lastFrameAtMs = now;
          inspectWorkspace();
          if (!settled && !marker) workspaceFrame = requestAnimationFrame(pollFrame);
        };
        if (appWin) {
          workspaceObserver = new MutationObserver(inspectWorkspace);
          workspaceObserver.observe(appWin, { attributes: true, childList: true, characterData: true, subtree: true });
        }
        workspaceFrame = requestAnimationFrame(pollFrame);
      };
      window.addEventListener("error", onError);
      window.addEventListener("unhandledrejection", onRejection);
      heroForm?.addEventListener("submit", onFormSubmit, true);
      trigger.addEventListener(triggerType, start, true);
    });
    window.__pmItem95WorkspaceFrame.catch(() => {});
    return { ...clickPoint, viewportWidth: innerWidth, homePaintWaitMs };
  })()`)) as { x: number; y: number; viewportWidth: number; homePaintWaitMs: number };

  let homeBitmapWaitMs: number | undefined;
  if (verifyColdHomeBitmap) {
    // Start from the Home bitmap the compositor actually delivered on a fresh launch.
    const started = performance.now();
    try {
      const image = await contents.capturePage(homeMarkerRect, { stayHidden: true });
      if (!workspaceFrameHasMarker(image, homeMarkerRect.width, 0, 0)) {
        throw new Error("Item 95 cold launch did not deliver a bitmap of the visible Home form");
      }
      homeBitmapWaitMs = Math.round((performance.now() - started) * 100) / 100;
    } finally {
      await contents.executeJavaScript('document.getElementById("pm-smoke-home-presented")?.remove()').catch(() => {});
    }
  }
  const devtools = contents.debugger;
  devtools.attach("1.3");
  type WorkspaceBitmap = { timestamp: number; source: "offscreen-paint" | "offscreen-readback" };
  let paintTimeout: NodeJS.Timeout | undefined;
  let finishPaint: ((bitmap: WorkspaceBitmap) => void) | undefined;
  const paintedAt = verifyOffscreenPaint ? new Promise<WorkspaceBitmap>((resolve, reject) => {
    finishPaint = resolve;
    paintTimeout = setTimeout(() => reject(new Error("No verified offscreen Workspace bitmap within the smoke deadline")), 5000);
  }) : undefined;
  void paintedAt?.catch(() => {});
  const markerRect = { x: markerLeft, y: 8, width: 24, height: 12 };
  const observeWorkspaceBitmap = (image: NativeImage, source: WorkspaceBitmap["source"]) => {
    const timestamp = performance.timeOrigin + performance.now();
    if (!finishPaint) return;
    const hasMarker = source === "offscreen-paint"
      ? workspaceFrameHasMarker(image, inputPoint.viewportWidth, markerLeft)
      : workspaceFrameHasMarker(image, markerRect.width, 0, 0);
    if (!hasMarker) return;
    contents.off("paint", onWorkspacePaint);
    clearTimeout(paintTimeout);
    finishPaint({ timestamp, source });
    finishPaint = undefined;
  };
  const onWorkspacePaint = (_event: unknown, _dirty: unknown, image: NativeImage) => {
    observeWorkspaceBitmap(image, "offscreen-paint");
  };
  const requestWorkspaceFrame = (_event: unknown, method: string, params: { name?: string; payload?: string }) => {
    if (method !== "Runtime.bindingCalled" || params.name !== "__pmRequestSmokeWorkspaceFrame" ||
        win.isDestroyed() || !finishPaint) return;
    if (params.payload === "ready") {
      // The newly laid out Workspace and its marker already invalidate the surface.
      contents.on("paint", onWorkspacePaint);
    } else if (params.payload === "readback") {
      // Read only the marked region to avoid another full-surface copy. A
      // stale read still contains Home and is rejected by the pixel check.
      void contents.capturePage(markerRect, { stayHidden: true })
        .then((image) => observeWorkspaceBitmap(image, "offscreen-readback"), () => {});
    }
  };
  try {
    if (verifyOffscreenPaint) {
      devtools.on("message", requestWorkspaceFrame);
      await devtools.sendCommand("Runtime.addBinding", { name: "__pmRequestSmokeWorkspaceFrame" });
    }
    await devtools.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    if (opts.submitWithEnter) {
      const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      await devtools.sendCommand("Input.dispatchKeyEvent", { ...enter, type: "rawKeyDown" });
      await devtools.sendCommand("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
    } else {
      await dispatchTrustedClick(win, Math.round(inputPoint.x), Math.round(inputPoint.y));
    }
    const resultPromise = win.webContents.executeJavaScript(`(async () => {
      const pendingFrame = window.__pmItem95WorkspaceFrame;
      delete window.__pmItem95WorkspaceFrame;
      const { presentedMs, paintMs, domReadyMs, inputAtMs, identity, rafCount, longestFrameGapMs } = await pendingFrame;
      const phases = window.__PM_WORKBENCH_TEST__?.getState()?.instantCreateTimings?.latest;
      const snap = await window.pressmakeDesktop.getProjectState();
      if (!snap) throw new Error("Expected active project snapshot after instant workspace paint");
      if (snap.project.projectId !== identity.id || snap.projectSessionId !== identity.sessionId ||
          snap.project.projectId === ${JSON.stringify(opts.previousProjectId ?? null)} || snap.pointers.previewRev !== null) {
        throw new Error("Active project does not match the v0 shown in the first Workspace frame");
      }
      return {
        workspaceMs: Math.round(presentedMs * 100) / 100,
        inputAtMs,
        timings: { plannerMs: phases?.plannerMs, createIpcMs: phases?.createIpcMs,
          paintMs: paintMs === null ? null : Math.round(paintMs * 100) / 100,
          rafCount, longestFrameGapMs: Math.round(longestFrameGapMs * 100) / 100,
          domReadyMs: Math.round(domReadyMs * 100) / 100 },
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        workspaceDir: snap.workspaceDir,
        engineId: snap.project.engineId,
        name: snap.project.name,
        previewRev: snap.pointers.previewRev,
      };
    })()`) as Promise<{
      workspaceMs: number;
      inputAtMs: number;
      projectId: string;
      projectSessionId: string;
      workspaceDir: string;
      engineId: string;
      name: string;
      previewRev: number | null;
      timings: { plannerMs?: number; createIpcMs?: number; paintMs: number | null; rafCount: number; longestFrameGapMs: number; domReadyMs: number };
    }>;
    const [{ inputAtMs, ...result }, offscreenBitmap] = await Promise.all([resultPromise, paintedAt]);
    if (offscreenBitmap !== undefined) {
      const workspaceMs = Math.round((offscreenBitmap.timestamp - inputAtMs) * 100) / 100;
      if (workspaceMs + 1 < result.timings.domReadyMs) {
        throw new Error(`Item 95 ${opts.label}: offscreen Workspace bitmap preceded verified layout`);
      }
      console.log(`[item95] ${opts.label}: ${workspaceMs}ms ${JSON.stringify({
        homePaintWaitMs: inputPoint.homePaintWaitMs, homeBitmapWaitMs, ...result.timings,
        bitmapSource: offscreenBitmap.source, chromiumPresentationMs: result.workspaceMs,
      })}`);
      return { ...result, workspaceMs };
    }
    const bitmap = await win.webContents.capturePage(undefined, { stayHidden: true });
    if (!workspaceFrameHasMarker(bitmap, inputPoint.viewportWidth, markerLeft)) {
      throw new Error(`Item 95 ${opts.label}: the presented workspace marker was missing from the renderer bitmap`);
    }
    const bitmapAtMs = Math.round((performance.timeOrigin + performance.now() - inputAtMs) * 100) / 100;
    console.log(`[item95] ${opts.label}: ${result.workspaceMs}ms ${JSON.stringify({
      homePaintWaitMs: inputPoint.homePaintWaitMs, ...result.timings, bitmapAtMs,
    })}`);
    return result;
  } finally {
    finishPaint = undefined;
    clearTimeout(paintTimeout);
    if (!contents.isDestroyed()) contents.off("paint", onWorkspacePaint);
    devtools.removeListener("message", requestWorkspaceFrame);
    if (!win.isDestroyed()) {
      await win.webContents.executeJavaScript('document.getElementById("pm-smoke-workspace-presented")?.remove()').catch(() => {});
    }
    if (devtools.isAttached()) {
      await devtools.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
      if (devtools.isAttached()) devtools.detach();
    }
  }
}

async function openItem95PersistentWindow(params: PackagedSmokeVerificationParams): Promise<{
  win: BrowserWindow;
  sess: Session;
  dispose: () => Promise<void>;
}> {
  const sess = session.fromPartition("persist:pressmake-workbench-item95");
  params.lockWorkbenchSession(sess, () => null);
  params.registerWorkbenchProtocol(sess, params.rendererDir);
  // Exercise Chromium's installed Workbench compositor at the original
  // offscreen test viewport and cadence. A virtual native display can delay
  // acknowledging an already-rendered frame by seconds.
  const win = new BrowserWindow({
    show: false,
    width: 1360,
    height: 860,
    useContentSize: true,
    enableLargerThanScreen: true,
    paintWhenInitiallyHidden: true,
    title: "Press Make",
    backgroundColor: "#121212",
    webPreferences: {
      session: sess,
      preload: params.preloadPath,
      offscreen: { useSharedTexture: false, deviceScaleFactor: 1 },
      webgl: !params.forceCanvas2d,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });
  win.setContentSize(1360, 860);
  win.webContents.setFrameRate(60);
  win.webContents.setAudioMuted(true);
  // The child's default window stays open without loading the Workbench.
  // The offscreen window is the only Workbench renderer in this process.
  params.ipc.dispose();
  const ipc = params.registerDesktopIpc({
    mainWindow: win,
    worker: params.worker,
    secretStore: params.secretStore,
    aiRuntime: params.aiRuntime,
    managedProjectsRoot: params.managedProjectsRoot,
    isPackaged: params.isPackaged,
    ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
  });
  const dispose = async () => {
    ipc.dispose();
    if (!win.isDestroyed()) win.destroy();
    sess.flushStorageData();
    await new Promise((r) => setTimeout(r, 150));
  };
  try {
    await win.loadURL(`${WORKBENCH_ORIGIN}/index.html`);
    await waitForWorkbenchReady(win);
  } catch (err) {
    await dispose();
    throw err;
  }
  return {
    win,
    sess,
    dispose,
  };
}

async function runItem95Phase1Smoke(params: PackagedSmokeVerificationParams): Promise<void> {
  const outPath = process.env.PRESSMAKE_SMOKE_OUT;
  const origWorkerCall = params.worker.call.bind(params.worker);
  const origRunAgentTurn = params.aiRuntime.runAgentTurn.bind(params.aiRuntime);
  let enhancePromptCalls = 0;
  let agentTurnCalls = 0;
  let receivedAttachmentNames: string[] = [];
  let turnStartedResolve: (() => void) | null = null;
  const turnStartedPromise = new Promise<void>((r) => { turnStartedResolve = r; });
  const liveTurnCtrl: { release: (() => void) | null } = { release: null };
  let abortSignalFired = false;

  params.worker.call = (async <T = unknown>(
    method: Parameters<StudioWorkerBridge["call"]>[0],
    reqParams?: unknown,
    timeoutMs?: number,
  ): Promise<T> => {
    if (method === "enhancePrompt") {
      enhancePromptCalls += 1;
      throw new Error("Item 95 instant original must NEVER call enhancePrompt");
    }
    if (method === "createProject") {
      const startedAt = performance.now();
      try {
        return await origWorkerCall<T>(method, reqParams, timeoutMs);
      } finally {
        console.log(`[item95] project creation worker: ${Math.round((performance.now() - startedAt) * 100) / 100}ms`);
      }
    }
    return origWorkerCall<T>(method, reqParams, timeoutMs);
  }) as typeof params.worker.call;
  params.aiRuntime.runAgentTurn = async (turn) => {
    agentTurnCalls += 1;
    throw new Error(`Unexpected keyless runAgentTurn before connected sample (attempt=${turn.request.attemptId})`);
  };

  let persistHandle: { win: BrowserWindow; sess: Session; dispose: () => Promise<void> } | null = null;
  try {
    persistHandle = await openItem95PersistentWindow(params);
    const win = persistHandle.win;
    const pngBase64 = makeSmokePng(4, 4, [220, 48, 38]).toString("base64");
    const samples: Item95TimingSample[] = [];

    // Sample 1: Cold keyless 2D
    const s1 = await measureInstantEntryInWindow(win, {
      label: "cold-keyless-2d",
      prompt: "做一个 2D 像素风霓虹屋顶跳跃游戏",
      expectedTitle: "2D 像素风霓虹屋顶跳跃游戏",
      returnHomeFirst: false,
    });
    samples.push({
      label: "cold-keyless-2d",
      tier: "cold",
      connected: false,
      hasImage: false,
      engineId: s1.engineId,
      workspaceMs: s1.workspaceMs,
      projectId: s1.projectId,
      workspaceDir: s1.workspaceDir,
      name: s1.name,
    });

    // Sample 2: Warm keyless F1 3D (after previous project)
    const s2 = await measureInstantEntryInWindow(win, {
      label: "warm-keyless-f1-3d",
      prompt: "帮我做个写实f1赛车游戏",
      expectedTitle: "写实 F1 赛车游戏",
      submitWithEnter: true,
      returnHomeFirst: true,
      previousProjectId: s1.projectId,
    });
    samples.push({
      label: "warm-keyless-f1-3d",
      tier: "after_previous",
      connected: false,
      hasImage: false,
      engineId: s2.engineId,
      workspaceMs: s2.workspaceMs,
      projectId: s2.projectId,
      workspaceDir: s2.workspaceDir,
      name: s2.name,
    });

    // Sample 3: Warm keyless 2D with real PNG attachment (persisted to IDB for Phase 2 restart verification)
    const keylessImgPrompt = "做一个 2D 海岛送货冒险游戏";
    const s3 = await measureInstantEntryInWindow(win, {
      label: "warm-keyless-2d-image",
      prompt: keylessImgPrompt,
      expectedTitle: "2D 海岛送货冒险游戏",
      returnHomeFirst: true,
      attachPngBase64: pngBase64,
      attachFileName: "item95-keyless-ref.png",
      previousProjectId: s2.projectId,
    });
    const keylessImgState = (await win.webContents.executeJavaScript(`(async () => {
      const deadline = Date.now() + 4000;
      let ready = false;
      while (Date.now() < deadline) {
        const chip = document.querySelector("#composer-attachments-row .composer-att-chip");
        const rawDrafts = localStorage.getItem("pressmake.instantOriginalDrafts.v2");
        const parsed = rawDrafts ? JSON.parse(rawDrafts) : null;
        const matched = parsed?.records?.find?.((r) => r.projectId === ${JSON.stringify(s3.projectId)});
        if (chip && matched && matched.attachmentState === "ready") {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      return {
        ready,
        composerValue: document.getElementById("composer-input")?.value ?? "",
        chipCount: document.querySelectorAll("#composer-attachments-row .composer-att-chip").length,
      };
    })()`)) as { ready: boolean; composerValue: string; chipCount: number };
    samples.push({
      label: "warm-keyless-2d-image",
      tier: "after_previous",
      connected: false,
      hasImage: true,
      engineId: s3.engineId,
      workspaceMs: s3.workspaceMs,
      projectId: s3.projectId,
      workspaceDir: s3.workspaceDir,
      name: s3.name,
    });

    // Sample 4 & 5: Additional warm after-previous-project samples (2D & 3D)
    const s4 = await measureInstantEntryInWindow(win, {
      label: "warm-keyless-2d-2",
      prompt: "做一个横版像素跑酷游戏",
      expectedTitle: "横版像素跑酷游戏",
      returnHomeFirst: true,
      previousProjectId: s3.projectId,
    });
    samples.push({
      label: "warm-keyless-2d-2",
      tier: "warm",
      connected: false,
      hasImage: false,
      engineId: s4.engineId,
      workspaceMs: s4.workspaceMs,
      projectId: s4.projectId,
      workspaceDir: s4.workspaceDir,
      name: s4.name,
    });

    const s5 = await measureInstantEntryInWindow(win, {
      label: "warm-keyless-3d-2",
      prompt: "做一个 3D 雪山滑雪竞速游戏",
      expectedTitle: "3D 雪山滑雪竞速游戏",
      returnHomeFirst: true,
      previousProjectId: s4.projectId,
    });
    samples.push({
      label: "warm-keyless-3d-2",
      tier: "warm",
      connected: false,
      hasImage: false,
      engineId: s5.engineId,
      workspaceMs: s5.workspaceMs,
      projectId: s5.projectId,
      workspaceDir: s5.workspaceDir,
      name: s5.name,
    });

    // Configure local BYOK credentials + reload workbench so isAiReady() is genuinely true without external network!
    await win.webContents.executeJavaScript(`(async () => {
      await window.pressmakeDesktop.setProviderSecret({
        providerId: "custom-openai",
        secret: "sk-item95-smoke-local-only",
      });
      const settings = await window.pressmakeDesktop.getAiSettings();
      await window.pressmakeDesktop.saveAiSettings({
        ...settings,
        activeEngine: "pi-byok",
        byok: {
          presetId: "custom-openai",
          providerId: "custom-openai",
          modelId: "gpt-4o-mini",
          baseUrl: "http://127.0.0.1:9/v1",
          apiProtocol: "openai-completions",
        },
      });
      await window.pressmakeDesktop.closeProject();
    })()`);
    await win.loadURL(`${WORKBENCH_ORIGIN}/index.html`);
    await waitForWorkbenchReady(win);

    // Intercept runAgentTurn in-process (zero network) and hold the real SQLite activeAttemptId lease open while we rename!
    params.aiRuntime.runAgentTurn = async (turn, onEvent, signal) => {
      agentTurnCalls += 1;
      receivedAttachmentNames = (turn.request.userAttachments ?? [])
        .map((a) => a.name)
        .filter((name): name is string => typeof name === "string");
      onEvent({
        type: "assistant_delta",
        attemptId: turn.request.attemptId,
        text: "正在搭建写实 F1 赛车原型…",
        timestamp: new Date().toISOString(),
      });
      turnStartedResolve?.();
      await new Promise<void>((resolve) => {
        if (signal?.aborted) {
          abortSignalFired = true;
          resolve();
          return;
        }
        const onAbort = () => {
          abortSignalFired = true;
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        liveTurnCtrl.release = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
      });
      return {
        attemptId: turn.request.attemptId,
        disposition: "cancelled",
        settled: false,
        cancelled: true,
        finalText: "",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        provider: "smoke",
        modelId: "smoke",
        snapshot: turn.initialSnapshot ?? {
          provider: "smoke",
          modelId: "smoke",
          adapterKind: "pi-sdk",
          formatVersion: 1,
          headerJson: "{}",
          entriesJson: "[]",
          activeLeafId: null,
          savedAt: new Date().toISOString(),
        },
      };
    };

    // Sample 6: Connected AI + real PNG image + F1 prompt -> instant workspace entry -> live Agent turn!
    const s6 = await measureInstantEntryInWindow(win, {
      label: "connected-f1-3d-image",
      prompt: "帮我做个写实f1赛车游戏",
      expectedTitle: "写实 F1 赛车游戏",
      returnHomeFirst: false,
      attachPngBase64: pngBase64,
      attachFileName: "item95-connected-ref.png",
    });
    samples.push({
      label: "connected-f1-3d-image",
      tier: "warm",
      connected: true,
      hasImage: true,
      engineId: s6.engineId,
      workspaceMs: s6.workspaceMs,
      projectId: s6.projectId,
      workspaceDir: s6.workspaceDir,
      name: s6.name,
    });

    await Promise.race([
      turnStartedPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Connected first turn did not start in time")), 8000)),
    ]);

    const statBeforeRename = await stat(s6.workspaceDir);
    const complexName = "摩纳哥夜赛 F1 🏎️ <img>  特辑";
    // Per HTML spec, document.title getter (and Electron page-title-updated) collapses consecutive ASCII spaces.
    const expectedTitle = `${complexName.replace(/\s+/g, " ")} — Press Make`;
    const inactiveNewName = "霓虹屋顶 2D 改名版";

    // Exercise Titlebar rename DURING live Agent turn (Escape cancel, IME Enter ignored, double-trigger dedup, literal <img>)
    const activeRenameUi = (await win.webContents.executeJavaScript(`(async () => {
      const complexName = ${JSON.stringify(complexName)};
      const btn = document.getElementById("btn-rename-project-top");
      const editor = document.getElementById("tb-rename-editor");
      const inp = document.getElementById("inp-rename-project-top");
      const saveBtn = document.getElementById("btn-rename-project-save");
      const topName = document.getElementById("top-project-name");
      if (!btn || !editor || !(inp instanceof HTMLInputElement) || !saveBtn || !topName) {
        throw new Error("Missing titlebar rename elements");
      }

      // 1. Escape cancels without saving
      btn.click();
      inp.value = "临时放弃名";
      inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      const escapeCancelled = editor.hidden && topName.textContent?.trim() === "写实 F1 赛车游戏";

      // 2. IME Enter (keyCode 229) must be ignored
      btn.click();
      inp.value = complexName;
      inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 40));
      const imeEnterIgnored = !editor.hidden && topName.textContent?.trim() === "写实 F1 赛车游戏";

      // 3. Rapid double-trigger (Enter + Save click in same tick)
      inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      saveBtn.click();
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && topName.textContent !== complexName) {
        await new Promise((r) => setTimeout(r, 25));
      }
      return {
        escapeCancelled,
        imeEnterIgnored,
        doubleTriggerSingleRename: topName.textContent === complexName && editor.hidden,
        literalImgZeroNodes: topName.querySelectorAll("img").length === 0,
        topNameMatches: topName.textContent === complexName,
        documentTitleMatches: document.title === ${JSON.stringify(expectedTitle)},
      };
    })()`)) as {
      escapeCancelled: boolean;
      imeEnterIgnored: boolean;
      doubleTriggerSingleRename: boolean;
      literalImgZeroNodes: boolean;
      topNameMatches: boolean;
      documentTitleMatches: boolean;
    };
    const nativeTitleMatches = await waitForNativeWindowTitle(win, expectedTitle, 2000);

    // Rename INACTIVE project (s1) inside Projects Hub while active F1 project & live Agent turn stay open and running!
    const inactiveRenameUi = (await win.webContents.executeJavaScript(`(async () => {
      const inactiveDir = ${JSON.stringify(s1.workspaceDir)};
      const inactiveNewName = ${JSON.stringify(inactiveNewName)};
      const activeExpectedName = ${JSON.stringify(complexName)};
      document.getElementById("btn-open-project-top")?.click();
      const deadline = Date.now() + 4000;
      let card = null;
      while (Date.now() < deadline) {
        const cards = Array.from(document.querySelectorAll("#hub-project-grid .proj-card"));
        card = cards.find((el) => el.dataset.hubProjectDir === inactiveDir) || null;
        if (card) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      if (!card) throw new Error("Inactive project card not found in Hub");
      const renameBtn = Array.from(card.querySelectorAll("button")).find((b) => b.textContent?.trim() === "重命名");
      if (!renameBtn) throw new Error("Rename button missing on inactive Hub card");
      renameBtn.click();
      await new Promise((r) => requestAnimationFrame(r));
      const freshCard = Array.from(document.querySelectorAll("#hub-project-grid .proj-card"))
        .find((el) => el.dataset.hubProjectDir === inactiveDir);
      const inp = freshCard?.querySelector(".proj-rename-row input");
      if (!(inp instanceof HTMLInputElement)) throw new Error("Hub rename input missing");
      inp.value = inactiveNewName;
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      const saveDeadline = Date.now() + 4000;
      let updatedTitle = "";
      while (Date.now() < saveDeadline) {
        const curCard = Array.from(document.querySelectorAll("#hub-project-grid .proj-card"))
          .find((el) => el.dataset.hubProjectDir === inactiveDir);
        updatedTitle = curCard?.querySelector(".proj-card-title")?.textContent ?? "";
        if (updatedTitle === inactiveNewName) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      document.getElementById("btn-close-hub-modal")?.click();
      const cancelBtn = document.getElementById("btn-cancel-turn");
      return {
        hubCardUpdated: updatedTitle === inactiveNewName,
        activePreservedDuringInactiveRename:
          document.getElementById("top-project-name")?.textContent === activeExpectedName &&
          Boolean(cancelBtn && !cancelBtn.classList.contains("hidden")),
      };
    })()`)) as { hubCardUpdated: boolean; activePreservedDuringInactiveRename: boolean };

    // Cancel the running live Agent turn via real #btn-cancel-turn button and confirm AbortSignal + name preserved!
    const survivedTurnCancel = (await win.webContents.executeJavaScript(`(async () => {
      const cancelBtn = document.getElementById("btn-cancel-turn");
      cancelBtn?.click();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && cancelBtn && !cancelBtn.classList.contains("hidden")) {
        await new Promise((r) => setTimeout(r, 30));
      }
      await new Promise((r) => setTimeout(r, 80));
      return document.getElementById("top-project-name")?.textContent === ${JSON.stringify(complexName)};
    })()`)) as boolean;

    // Close active project cleanly so SQLite WAL checkpoints cleanly before Phase 2 process launches.
    await win.webContents.executeJavaScript(`window.pressmakeDesktop.closeProject()`);

    const statAfterRename = await stat(s6.workspaceDir);
    const activeLedger = readLedgerProjectRow(s6.workspaceDir);
    const activeMarker = await readMarkerProjectJson(s6.workspaceDir);
    const inactiveLedger = readLedgerProjectRow(s1.workspaceDir);
    const inactiveMarker = await readMarkerProjectJson(s1.workspaceDir);
    const recentAfterPhase1 = (await win.webContents.executeJavaScript(
      `window.pressmakeDesktop.listManagedProjects()`,
    )) as Array<{ projectId: string; workspaceDir: string; name: string }>;

    const report: Item95Phase1Report = {
      ok: true,
      samples,
      enhancePromptCalls,
      agentTurnCalls,
      receivedAttachmentNames,
      activeRenameChecks: {
        ...activeRenameUi,
        nativeTitleMatches,
        survivedTurnCancel,
        abortSignalFired,
        sameDevIno: statBeforeRename.dev === statAfterRename.dev && statBeforeRename.ino === statAfterRename.ino,
        ledgerNameMatches: activeLedger?.name === complexName && activeLedger?.project_id === s6.projectId,
        markerNameMatches: activeMarker?.name === complexName && activeMarker?.projectId === s6.projectId,
        recentNameMatches: recentAfterPhase1.some((p) => p.projectId === s6.projectId && p.name === complexName),
      },
      inactiveRenameChecks: {
        ...inactiveRenameUi,
        ledgerNameMatches: inactiveLedger?.name === inactiveNewName && inactiveLedger?.project_id === s1.projectId,
        markerNameMatches: inactiveMarker?.name === inactiveNewName && inactiveMarker?.projectId === s1.projectId,
      },
      activeProject: {
        projectId: s6.projectId,
        workspaceDir: s6.workspaceDir,
        expectedName: complexName,
        dev: Number(statBeforeRename.dev),
        ino: Number(statBeforeRename.ino),
      },
      inactiveProject: {
        projectId: s1.projectId,
        workspaceDir: s1.workspaceDir,
        expectedName: inactiveNewName,
      },
      keylessWithImageProject: {
        projectId: s3.projectId,
        workspaceDir: s3.workspaceDir,
        expectedPrompt: keylessImgPrompt,
        expectedName: s3.name,
        composerAttachmentRestoredInPhase1:
          keylessImgState.ready && keylessImgState.composerValue === keylessImgPrompt && keylessImgState.chipCount === 1,
      },
    };
    if (outPath) {
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
  } catch (err) {
    liveTurnCtrl.release?.();
    const report = { ok: false, error: err instanceof Error ? err.stack || err.message : String(err) };
    if (outPath) {
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    process.exitCode = 1;
  } finally {
    if (persistHandle) await persistHandle.dispose();
    params.worker.call = origWorkerCall;
    params.aiRuntime.runAgentTurn = origRunAgentTurn;
  }
}

async function runItem95Phase2Smoke(params: PackagedSmokeVerificationParams): Promise<void> {
  const outPath = process.env.PRESSMAKE_SMOKE_OUT;
  const expectPath = process.env.PRESSMAKE_SMOKE_ITEM95_EXPECT;
  const origWorkerCall = params.worker.call.bind(params.worker);
  const origRunAgentTurn = params.aiRuntime.runAgentTurn.bind(params.aiRuntime);
  let bootEnhanceCalls = 0;
  let bootAgentTurnCalls = 0;
  params.worker.call = (async <T = unknown>(
    method: Parameters<StudioWorkerBridge["call"]>[0],
    reqParams?: unknown,
    timeoutMs?: number,
  ): Promise<T> => {
    if (method === "enhancePrompt") {
      bootEnhanceCalls += 1;
      throw new Error("Phase 2 restart must NEVER auto-call enhancePrompt");
    }
    return origWorkerCall<T>(method, reqParams, timeoutMs);
  }) as typeof params.worker.call;
  params.aiRuntime.runAgentTurn = async () => {
    bootAgentTurnCalls += 1;
    throw new Error("Phase 2 restart must NEVER auto-call runAgentTurn");
  };
  let persistHandle: { win: BrowserWindow; sess: Session; dispose: () => Promise<void> } | null = null;
  try {
    if (!expectPath) throw new Error("Missing PRESSMAKE_SMOKE_ITEM95_EXPECT");
    const phase1 = JSON.parse(await readFile(expectPath, "utf8")) as Item95Phase1Report;
    persistHandle = await openItem95PersistentWindow(params);
    const win = persistHandle.win;
    // Give boot a moment to confirm 0 automatic outbound calls.
    await new Promise((r) => setTimeout(r, 150));

    const st = await stat(phase1.activeProject.workspaceDir);
    const ledgerRow = readLedgerProjectRow(phase1.activeProject.workspaceDir);
    const markerJson = await readMarkerProjectJson(phase1.activeProject.workspaceDir);
    const recentList = (await win.webContents.executeJavaScript(
      `window.pressmakeDesktop.listManagedProjects()`,
    )) as Array<{ projectId: string; workspaceDir: string; name: string }>;

    const expectedTitle = `${phase1.activeProject.expectedName.replace(/\s+/g, " ")} — Press Make`;
    const uiReopen = (await win.webContents.executeJavaScript(`(async () => {
      const activeDir = ${JSON.stringify(phase1.activeProject.workspaceDir)};
      const activeId = ${JSON.stringify(phase1.activeProject.projectId)};
      const activeExpectedName = ${JSON.stringify(phase1.activeProject.expectedName)};
      const inactiveDir = ${JSON.stringify(phase1.inactiveProject.workspaceDir)};
      const inactiveExpectedName = ${JSON.stringify(phase1.inactiveProject.expectedName)};
      const expectedTitle = ${JSON.stringify(expectedTitle)};

      window.__PM_WORKBENCH_TEST__?.openProjectsHub?.();
      const hubDeadline = Date.now() + 5000;
      let activeCard = null;
      let inactiveCard = null;
      while (Date.now() < hubDeadline) {
        const cards = Array.from(document.querySelectorAll("#hub-project-grid .proj-card"));
        activeCard = cards.find((el) => el.dataset.hubProjectDir === activeDir) || null;
        inactiveCard = cards.find((el) => el.dataset.hubProjectDir === inactiveDir) || null;
        if (activeCard && inactiveCard) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      if (!activeCard || !inactiveCard) {
        throw new Error("Expected renamed active & inactive cards in Hub after restart");
      }
      const activeTitleEl = activeCard.querySelector(".proj-card-title");
      const inactiveTitleEl = inactiveCard.querySelector(".proj-card-title");
      const hubActiveNameMatches = activeTitleEl?.textContent === activeExpectedName;
      const hubActiveLiteralImgZeroNodes = (activeTitleEl?.querySelectorAll("img").length ?? 0) === 0;
      const hubInactiveNameMatches = inactiveTitleEl?.textContent === inactiveExpectedName;

      // Open the renamed active project from Hub
      const openBtn = Array.from(activeCard.querySelectorAll("button")).find((b) => b.textContent?.trim() === "打开");
      if (!openBtn) throw new Error("Open button missing on Hub card");
      openBtn.click();
      const wsDeadline = Date.now() + 5000;
      while (Date.now() < wsDeadline && document.getElementById("appWindow")?.getAttribute("data-surface") !== "workspace") {
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 120));
      const snap = await window.pressmakeDesktop.getProjectState();
      return {
        hubActiveNameMatches,
        hubActiveLiteralImgZeroNodes,
        hubInactiveNameMatches,
        reopenedSameIdentity: Boolean(snap && snap.project.projectId === activeId && snap.workspaceDir === activeDir),
        reopenedTopNameMatches: document.getElementById("top-project-name")?.textContent === activeExpectedName,
        reopenedDocumentTitleMatches: document.title === expectedTitle,
      };
    })()`)) as {
      hubActiveNameMatches: boolean;
      hubActiveLiteralImgZeroNodes: boolean;
      hubInactiveNameMatches: boolean;
      reopenedSameIdentity: boolean;
      reopenedTopNameMatches: boolean;
      reopenedDocumentTitleMatches: boolean;
    };
    const reopenedNativeTitleMatches = await waitForNativeWindowTitle(win, expectedTitle, 2000);

    // Also reopen the keyless-with-image v0 project across process restart and verify IDB PNG attachment recovery!
    const keylessReopen = (await win.webContents.executeJavaScript(`(async () => {
      const targetDir = ${JSON.stringify(phase1.keylessWithImageProject.workspaceDir)};
      const expectedPrompt = ${JSON.stringify(phase1.keylessWithImageProject.expectedPrompt)};
      window.__PM_WORKBENCH_TEST__?.openProjectsHub?.();
      const deadline = Date.now() + 5000;
      let card = null;
      while (Date.now() < deadline) {
        card = Array.from(document.querySelectorAll("#hub-project-grid .proj-card"))
          .find((el) => el.dataset.hubProjectDir === targetDir) || null;
        if (card) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      if (!card) throw new Error("Keyless-with-image project card not found after restart");
      const openBtn = Array.from(card.querySelectorAll("button")).find((b) => b.textContent?.trim() === "打开");
      openBtn?.click();
      const restoreDeadline = Date.now() + 5000;
      let restoredImgSrc = "";
      let composerVal = "";
      while (Date.now() < restoreDeadline) {
        composerVal = document.getElementById("composer-input")?.value ?? "";
        restoredImgSrc = document.querySelector("#composer-attachments-row .composer-att-chip img")?.getAttribute("src") ?? "";
        if (composerVal === expectedPrompt && restoredImgSrc.startsWith("data:image/png;base64,")) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      return {
        promptRestored: composerVal === expectedPrompt,
        imageRestored: restoredImgSrc.startsWith("data:image/png;base64,"),
      };
    })()`)) as { promptRestored: boolean; imageRestored: boolean };

    await win.webContents.executeJavaScript(`window.pressmakeDesktop.closeProject()`);

    const report: Item95Phase2Report = {
      ok: true,
      bootEnhanceCalls,
      bootAgentTurnCalls,
      ledgerNameMatches: ledgerRow?.name === phase1.activeProject.expectedName && ledgerRow?.project_id === phase1.activeProject.projectId,
      markerNameMatches: markerJson?.name === phase1.activeProject.expectedName && markerJson?.projectId === phase1.activeProject.projectId,
      sameDevIno: Number(st.dev) === phase1.activeProject.dev && Number(st.ino) === phase1.activeProject.ino,
      recentListsRenamedActive: recentList.some(
        (p) => p.projectId === phase1.activeProject.projectId && p.name === phase1.activeProject.expectedName,
      ),
      recentListsRenamedInactive: recentList.some(
        (p) => p.projectId === phase1.inactiveProject.projectId && p.name === phase1.inactiveProject.expectedName,
      ),
      ...uiReopen,
      reopenedNativeTitleMatches,
      keylessImageRestoredAcrossRestart: keylessReopen.imageRestored,
      keylessPromptRestoredAcrossRestart: keylessReopen.promptRestored,
      zeroAutoAiCallsAfterReopen: bootEnhanceCalls === 0 && bootAgentTurnCalls === 0,
    };
    if (outPath) {
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
  } catch (err) {
    const report = { ok: false, error: err instanceof Error ? err.stack || err.message : String(err) };
    if (outPath) {
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    process.exitCode = 1;
  } finally {
    if (persistHandle) await persistHandle.dispose();
    params.worker.call = origWorkerCall;
    params.aiRuntime.runAgentTurn = origRunAgentTurn;
  }
}

async function spawnItem95SmokeChild(opts: {
  isPackaged: boolean;
  phase: "phase1" | "phase2";
  userDataDir: string;
  projectsRoot: string;
  reportPath: string;
  expectPath?: string;
}): Promise<number> {
  const args = opts.isPackaged
    ? (process.platform === "darwin" ? ["--use-mock-keychain"] : [])
    : [app.getAppPath(), ...(process.platform === "darwin" ? ["--use-mock-keychain"] : [])];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PRESSMAKE_SMOKE_TEST: "1",
    PRESSMAKE_SMOKE_ITEM95_PHASE: opts.phase,
    PRESSMAKE_USER_DATA_DIR: opts.userDataDir,
    PRESSMAKE_MANAGED_PROJECTS_ROOT: opts.projectsRoot,
    PRESSMAKE_SMOKE_OUT: opts.reportPath,
    ...(opts.expectPath ? { PRESSMAKE_SMOKE_ITEM95_EXPECT: opts.expectPath } : {}),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  return await new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env,
      stdio: "inherit",
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`Item 95 smoke child (${opts.phase}) timed out after 60s`));
    }, 60_000);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });
}

export async function runPackagedSmokeVerification(
  params: PackagedSmokeVerificationParams,
): Promise<void> {
  if (process.env.PRESSMAKE_SMOKE_ITEM95_PHASE === "phase1") {
    await runItem95Phase1Smoke(params);
    return;
  }
  if (process.env.PRESSMAKE_SMOKE_ITEM95_PHASE === "phase2") {
    await runItem95Phase2Smoke(params);
    return;
  }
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
  const redactSmokeError = (message: string) => params.redactSensitiveText(message, smokeSecrets);

  const checks: Record<string, { ok: boolean; detail: string }> = {};
  const record = (name: string, ok: boolean, detail: string, abortOnFailure = true) => {
    checks[name] = { ok, detail };
    traceStep(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
    if (!ok && abortOnFailure) {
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

    // The macOS launcher runs these phases before it starts this process so
    // the timed renderer has its own Electron compositor. Other platforms
    // also support launching the phases from this smoke entry point.
    const item95Check = startCheck("item95_instant_workspace_and_rename_persistence");
    const isolatedReports = process.platform === "darwin" ? process.env.PRESSMAKE_SMOKE_ITEM95_REPORT_DIR : undefined;
    const workbenchUrl = isolatedReports ? undefined : params.win.webContents.getURL();
    const item95Root = isolatedReports ?? path.join(smokeTempRoot, "item95-e2e");
    const item95UserData = path.join(item95Root, "userData");
    const item95Projects = path.join(item95Root, "projects");
    const phase1Out = path.join(item95Root, "phase1-report.json");
    const phase2Out = path.join(item95Root, "phase2-report.json");
    let phase1Exit = 0;
    if (!isolatedReports) {
      await params.win.loadURL("about:blank");
      await Promise.all([
        mkdir(item95UserData, { recursive: true }),
        mkdir(item95Projects, { recursive: true }),
      ]);
      phase1Exit = await spawnItem95SmokeChild({
        isPackaged: params.isPackaged,
        phase: "phase1",
        userDataDir: item95UserData,
        projectsRoot: item95Projects,
        reportPath: phase1Out,
      });
    }
    const phase1Report = JSON.parse(await readFile(phase1Out, "utf8")) as Item95Phase1Report;
    if (phase1Exit !== 0 || !phase1Report.ok) {
      throw new Error(`Item 95 phase1 failed (exit=${phase1Exit}): ${phase1Report.error ?? "unknown"}`);
    }
    const phase2Exit = isolatedReports ? 0 : await spawnItem95SmokeChild({
      isPackaged: params.isPackaged,
      phase: "phase2",
      userDataDir: item95UserData,
      projectsRoot: item95Projects,
      reportPath: phase2Out,
      expectPath: phase1Out,
    });
    const phase2Report = JSON.parse(await readFile(phase2Out, "utf8")) as Item95Phase2Report;
    if (phase2Exit !== 0 || !phase2Report.ok) {
      throw new Error(`Item 95 phase2 failed (exit=${phase2Exit}): ${phase2Report.error ?? "unknown"}`);
    }
    const rawMs = phase1Report.samples.map((s) => s.workspaceMs);
    const sortedMs = [...rawMs].sort((a, b) => a - b);
    const maxMs = sortedMs.at(-1) ?? Infinity;
    const p50Ms = computeSmokePercentile(sortedMs, 0.5);
    const p95Ms = computeSmokePercentile(sortedMs, 0.95);
    const allUnder1000ms = rawMs.length >= 6 && rawMs.every((ms) => ms > 0 && ms < 1000);
    const f1Samples = phase1Report.samples.filter((s) => s.label.includes("f1"));
    const f1RoutingOk = f1Samples.length >= 2 && f1Samples.every((s) => s.engineId === "three-3d" && s.name === "写实 F1 赛车游戏");
    const activeRenameAllOk = Object.values(phase1Report.activeRenameChecks).every(Boolean);
    const inactiveRenameAllOk = Object.values(phase1Report.inactiveRenameChecks).every(Boolean);
    const phase2AllOk =
      phase2Report.bootEnhanceCalls === 0 &&
      phase2Report.bootAgentTurnCalls === 0 &&
      phase2Report.ledgerNameMatches &&
      phase2Report.markerNameMatches &&
      phase2Report.sameDevIno &&
      phase2Report.recentListsRenamedActive &&
      phase2Report.recentListsRenamedInactive &&
      phase2Report.hubActiveNameMatches &&
      phase2Report.hubActiveLiteralImgZeroNodes &&
      phase2Report.hubInactiveNameMatches &&
      phase2Report.reopenedSameIdentity &&
      phase2Report.reopenedTopNameMatches &&
      phase2Report.reopenedDocumentTitleMatches &&
      phase2Report.reopenedNativeTitleMatches &&
      phase2Report.keylessImageRestoredAcrossRestart &&
      phase2Report.keylessPromptRestoredAcrossRestart &&
      phase2Report.zeroAutoAiCallsAfterReopen;
    const item95Summary = {
      samples: phase1Report.samples.map((s) => ({
        label: s.label,
        tier: s.tier,
        connected: s.connected,
        hasImage: s.hasImage,
        engineId: s.engineId,
        workspaceMs: s.workspaceMs,
      })),
      maxMs,
      p50Ms,
      p95Ms,
      enhancePromptCalls: phase1Report.enhancePromptCalls,
      agentTurnCalls: phase1Report.agentTurnCalls,
      receivedAttachmentNames: phase1Report.receivedAttachmentNames,
      f1RoutingOk,
      keylessPhase1Ok: phase1Report.keylessWithImageProject.composerAttachmentRestoredInPhase1,
      activeRenameChecks: phase1Report.activeRenameChecks,
      inactiveRenameChecks: phase1Report.inactiveRenameChecks,
      phase2Report,
    };
    record(
      item95Check,
      allUnder1000ms &&
        f1RoutingOk &&
        phase1Report.enhancePromptCalls === 0 &&
        phase1Report.agentTurnCalls === 1 &&
        phase1Report.receivedAttachmentNames.includes("item95-connected-ref.png") &&
        phase1Report.keylessWithImageProject.composerAttachmentRestoredInPhase1 &&
        activeRenameAllOk &&
        inactiveRenameAllOk &&
        phase2AllOk,
      JSON.stringify(item95Summary),
      // Keep the performance failure and collect the remaining installation evidence.
      false,
    );
    if (workbenchUrl) await params.win.loadURL(workbenchUrl);
    await waitForWorkbenchReady(params.win);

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

    // 3b. Exercise Home CSS load, titlebar safe bounds, and both theme transitions via Settings -> Diagnostics.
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
      const homeCssLoaded = Array.from(document.styleSheets).some((sheet) => {
        try {
          return typeof sheet.href === "string" && sheet.href.includes("styles/home-lobby.css") && sheet.cssRules.length > 0;
        } catch {
          return false;
        }
      });
      const buttons = ["nav-mode-create", "nav-mode-community", "btn-welcome-open", "btn-rail-ai-settings"].map((id) => {
        const r = document.getElementById(id)?.getBoundingClientRect();
        return r
          ? { id, w: r.width, h: r.height, inBounds: r.left >= safeLeft && r.right <= safeRight && r.top >= 0 }
          : null;
      });
      // Open Settings -> Diagnostics to exercise the migrated theme toggle button with real native clicks.
      document.getElementById("btn-rail-ai-settings")?.click();
      await new Promise((r) => setTimeout(r, 120));
      const diagTab = document.querySelector('#ai-modal-tabs [data-settings-tab="diagnostics"]');
      if (diagTab instanceof HTMLElement) diagTab.click();
      await new Promise((r) => setTimeout(r, 80));
      const button = document.getElementById("btn-theme-toggle");
      button?.scrollIntoView?.({ block: "center", inline: "center" });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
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
        ok: Boolean(
          initial?.platform &&
            initial?.surface === "home" &&
            homeCssLoaded &&
            !document.getElementById("rail-projects") &&
            !document.getElementById("btn-welcome-ai-pill") &&
            document.getElementById("quick-turnRate") &&
            document.getElementById("quick-boostMultiplier"),
        ),
        homeCssLoaded,
        iframeCount: initial?.iframeCount,
        initialTheme: initial?.theme,
        safeLeft,
        safeRight,
        buttons,
        center: hit ? center : null,
      };
    })()`)) as {
      ok: boolean;
      homeCssLoaded: boolean;
      iframeCount: number;
      initialTheme: string;
      safeLeft: number;
      safeRight: number;
      buttons: Array<{ id: string; w: number; h: number; inBounds: boolean } | null>;
      center: { x: number; y: number } | null;
    };
    const clickTheme = async (theme: "light" | "dark", trustedClicks: number) => {
      if (!uiThemeProbe.center) return { ok: false, theme: null, trustedClicks: 0 };
      const center = (await contents.executeJavaScript(`(() => {
        const button = document.getElementById("btn-theme-toggle");
        const appWindow = document.getElementById("appWindow");
        if (!button || !appWindow) return null;
        const rect = button.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        if (!document.elementFromPoint(x, y)?.closest("#btn-theme-toggle")) return null;
        // Register before input. Renderer timer polling can lag behind the
        // native theme IPC when the compositor and the main thread are busy.
        window.__pmSmokeThemeChange = new Promise((resolve) => {
          const read = () => ({
            theme: window.__PM_WORKBENCH_TEST__?.getState().theme ?? null,
            trustedClicks: Number(button.dataset.trustedClicks),
          });
          const finish = (ok) => {
            clearTimeout(timer);
            observer.disconnect();
            resolve({ ok, ...read() });
          };
          const observer = new MutationObserver(() => {
            const current = read();
            if (current.theme === ${JSON.stringify(theme)} && current.trustedClicks === ${trustedClicks}) finish(true);
          });
          observer.observe(appWindow, { attributes: true, attributeFilter: ["data-theme"] });
          observer.observe(button, { attributes: true, attributeFilter: ["data-trusted-clicks"] });
          const timer = setTimeout(() => finish(false), 1500);
        });
        return { x, y };
      })()`)) as { x: number; y: number } | null;
      if (!center) return { ok: false, theme: null, trustedClicks: 0 };
      await dispatchTrustedClick(params.win, center.x, center.y);
      return await contents.executeJavaScript(`(() => {
        const transition = window.__pmSmokeThemeChange;
        delete window.__pmSmokeThemeChange;
        return transition;
      })()`) as { ok: boolean; theme: string | null; trustedClicks: number };
    };
    const debuggerSession = contents.debugger;
    debuggerSession.attach("1.3");
    let lightTransition: Awaited<ReturnType<typeof clickTheme>>;
    let darkTransition: Awaited<ReturnType<typeof clickTheme>> | null;
    let nativeLightBg: string;
    let nativeDarkBg: string;
    try {
      await debuggerSession.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
      lightTransition = await clickTheme("light", 1);
      nativeLightBg = params.win.getBackgroundColor().toLowerCase();
      darkTransition = lightTransition.ok ? await clickTheme("dark", 2) : null;
      nativeDarkBg = params.win.getBackgroundColor().toLowerCase();
    } finally {
      if (debuggerSession.isAttached()) {
        await debuggerSession.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
        if (debuggerSession.isAttached()) debuggerSession.detach();
      }
    }
    const lightClicked = lightTransition.ok;
    const darkClicked = darkTransition?.ok === true;
    await contents.executeJavaScript(`window.__PM_WORKBENCH_TEST__?.closeAiSettings?.()`);
    record(
      "quiet_workbench_ui_and_theme_switch",
      uiThemeProbe.ok &&
        uiThemeProbe.homeCssLoaded &&
        uiThemeProbe.iframeCount === 1 &&
        uiThemeProbe.initialTheme === "dark" &&
        lightClicked &&
        nativeLightBg === "#efefed" &&
        darkClicked &&
        nativeDarkBg === "#121212" &&
        uiThemeProbe.buttons.every((b) => Boolean(b && b.w > 10 && b.h > 10 && b.inBounds)),
      JSON.stringify({ ...uiThemeProbe, lightClicked, darkClicked, lightTransition, darkTransition, nativeLightBg, nativeDarkBg }),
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
    const gameServicesScoped = await probeDesktopGameServices(
      params.win,
      preview,
      { projectId: createdSnap.project.projectId, projectSessionId: createdSnap.projectSessionId },
      params.hasActiveGameServicesBroker,
    );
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
          (!params.forceCanvas2d || subframeProbe.actualCanvasIs2d) &&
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

    const realClickMatrix: Array<{
      zoom: number; mobile: boolean; clearedBefore: boolean; hitId: string | null; trustedClick: boolean;
      target: { ok: boolean; ratioOk: boolean; zoomOk: boolean; cssX: number; cssY: number };
    }> = [];
    const baseDpr = (await params.win.webContents.executeJavaScript("window.devicePixelRatio")) as number;
    const pickDebugger = params.win.webContents.debugger;
    pickDebugger.attach("1.3");
    try {
      await pickDebugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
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
            const overlay = document.getElementById("pick-overlay");
            const deadline = Date.now() + 4000;
            let ratioOk = false;
            let zoomOk = false;
            let layout = "";
            let requestedProjection = false;
            let previousProjection = null;
            window.__pmSmokeStageClick?.abort();
            window.__pmSmokeTrustedStageClick = false;
            while (Date.now() < deadline) {
              const dpr = window.devicePixelRatio;
              zoomOk = Math.abs(dpr - ${baseDpr * zoom}) < 0.02;
              const rect = api.getStageBoxRect();
              const ratio = rect.height > 0 ? rect.width / rect.height : 0;
              ratioOk = Math.abs(ratio - (${mobile} ? 9 / 16 : 16 / 9)) <= 0.03;
              const proj = api.getLastProjection();
              const nextLayout = zoomOk && ratioOk && !frameBox.getAnimations().some((a) => a.playState === "running")
                ? JSON.stringify([rect.left, rect.top, rect.width, rect.height, frame.clientWidth, frame.clientHeight, dpr])
                : "";
              if (layout !== nextLayout) {
                layout = nextLayout;
                requestedProjection = false;
              } else if (layout && !requestedProjection) {
                // Matching iframe dimensions alone does not guarantee that Phaser has projected its resized canvas.
                previousProjection = proj;
                requestedProjection = true;
                await api.requestStageProjection();
              } else if (layout && proj !== previousProjection && proj?.viewport &&
                Math.abs(proj.viewport.cssWidth - frame.clientWidth) <= 2 &&
                Math.abs(proj.viewport.cssHeight - frame.clientHeight) <= 2 && Math.abs(proj.viewport.dpr - dpr) < 0.02) {
                const boat = proj.objects.find((o) => o.objectId === "hero-sailboat" && o.screenBounds);
                if (boat) {
                  const cssX = rect.left + (boat.screenBounds.x + boat.screenBounds.w / 2) * rect.width;
                  const cssY = rect.top + (boat.screenBounds.y + boat.screenBounds.h / 2) * rect.height;
                  if (document.elementFromPoint(cssX, cssY) === overlay) {
                    const click = new AbortController();
                    window.__pmSmokeStageClick = click;
                    overlay.addEventListener("click", (event) => {
                      window.__pmSmokeTrustedStageClick = event.isTrusted;
                    }, { once: true, signal: click.signal });
                    return { ok: true, ratioOk, zoomOk, cssX, cssY };
                  }
                }
              }
              await new Promise((r) => setTimeout(r, 40));
            }
            return { ok: false, ratioOk, zoomOk, cssX: 0, cssY: 0 };
          })()`)) as (typeof realClickMatrix)[number]["target"];

          let hitId: string | null = null;
          let trustedClick = false;
          if (clearedBefore && targetCoords.ok) {
            // CDP takes CSS viewport coordinates and acknowledges each input event.
            await dispatchTrustedClick(params.win, targetCoords.cssX, targetCoords.cssY);
            const pickDeadline = Date.now() + 1200;
            while (Date.now() < pickDeadline && !hitId) {
              await new Promise((r) => setTimeout(r, 60));
              ({ hitId, trustedClick } = (await params.win.webContents.executeJavaScript(`({
                hitId: window.__PM_WORKBENCH_TEST__.getState().selectedObject?.objectId ?? null,
                trustedClick: window.__pmSmokeTrustedStageClick === true,
              })`)) as { hitId: string | null; trustedClick: boolean });
            }
          }
          realClickMatrix.push({ zoom, mobile, clearedBefore, target: targetCoords, hitId, trustedClick });
        }
      }
    } finally {
      if (pickDebugger.isAttached()) {
        await pickDebugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
        if (pickDebugger.isAttached()) pickDebugger.detach();
      }
      params.win.webContents.setZoomFactor(1);
      await params.win.webContents.executeJavaScript(`(() => {
        const api = window.__PM_WORKBENCH_TEST__;
        window.__pmSmokeStageClick?.abort();
        delete window.__pmSmokeStageClick;
        delete window.__pmSmokeTrustedStageClick;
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
        realClickMatrix.every((c) => c.clearedBefore && c.target.ok && c.target.ratioOk && c.target.zoomOk &&
          c.trustedClick && c.hitId === "hero-sailboat"),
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
          webgl: !params.forceCanvas2d,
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
            (!params.forceCanvas2d || itchProbe.actualCanvasIs2d) &&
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
    params.lockWorkbenchSession(subframeSession, () => `http://127.0.0.1:${sfPort}`);
    params.registerWorkbenchProtocol(subframeSession, params.rendererDir);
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
    const subframeIpc = params.registerDesktopIpc({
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
    params.lockWorkbenchSession(legacySession, () => legacyOrigin);
    params.registerWorkbenchProtocol(legacySession, params.rendererDir);
    const legacyWin = new BrowserWindow({
      show: false,
      width: 960,
      height: 600,
      webPreferences: {
        session: legacySession,
        preload: params.preloadPath,
        webgl: !params.forceCanvas2d,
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

    const neonDraftCheck = startCheck("neon_survivor_draft_build");
    try {
      const neon = await params.worker.call<StudioProjectSnapshot>("createProject", {
        targetDir: path.join(smokeTempRoot, "smoke-neon-survivor"),
        name: "Neon Survivor Smoke",
        engineId: "phaser-2d",
        skeletonId: "neon-survivor",
        autoBootstrapV1: false,
      });
      const draft = await params.worker.call<BuildDraftPreviewResult>("startDraftPreview", {
        projectId: neon.project.projectId,
        projectSessionId: neon.projectSessionId,
        frameAncestorsOrigin: WORKBENCH_ORIGIN,
        seed: 43,
      });
      if (draft.superseded) throw new Error("Neon Survivor draft build was superseded");
      const bundle = await fetch(`${draft.baseUrl}/assets/main.js`);
      const bytes = (await bundle.arrayBuffer()).byteLength;
      record(neonDraftCheck, bundle.ok && bytes > 0, `HTTP ${bundle.status}, ${bytes} bytes`);
    } finally {
      await params.worker.call("closeProject").catch(() => {});
    }

    const sharedShipCheck = startCheck("desktop_shared_ship_verification");
    const sharedShip = await verifyDesktopSharedShip(params.worker, path.join(smokeTempRoot, "shared-ship"));
    record(sharedShipCheck, true, sharedShip);

    const failedCheck = Object.entries(checks).find(([, check]) => !check.ok);
    if (failedCheck) throw new Error(`Smoke check "${failedCheck[0]}" failed: ${failedCheck[1].detail}`);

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
