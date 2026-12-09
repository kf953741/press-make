import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BrowserWindow,
  app,
  session,
  shell,
  type NativeImage,
  type Session,
  type WebFrameMain,
} from "electron";
import {
  buildRenderBackendInfo,
  installNoviceNodeOfflineGuard,
  isLoopbackHostOrUrl,
  roundMs,
  summarizeOutboundAudit,
  summarizeZeroCallAudit,
  type ClockworkJourneyPresetId,
  type CreateFlowSampleRecord,
  type HarborJourneyPresetId,
  type JourneyPresetVerification,
  type NoviceJourneyPresetId,
  type OutboundRequestAttempt,
  type PointEditCheckResult,
  type RenderBackendInfo,
  type ReopenVerificationResult,
  type WarmEditSampleRecord,
} from "./novice-journey-metrics.js";
import type { DesktopAiRuntime } from "./ai-runtime.js";
import type { StudioWorkerBridge } from "./worker-bridge.js";

export const NOVICE_JOURNEY_PROMPTS: Readonly<Record<ClockworkJourneyPresetId, string>> = {
  "puzzle-box": "make a game where you rotate gears to open a puzzle box",
  "brass-clock": "做个转动齿轮修好黄铜座钟的游戏",
};

export const NOVICE_HARBOR_PROMPT =
  "做一个 3D 港湾送信小游戏，开小艇过浮标，把信送到码头";

export interface NoviceOfflineGuard {
  markSubmitted(): void;
  getAttempts(): readonly OutboundRequestAttempt[];
  dispose(): void;
}

export interface NoviceJourneySmokeParams {
  readonly win: BrowserWindow;
  readonly worker: StudioWorkerBridge;
  readonly aiRuntime: DesktopAiRuntime;
  readonly outboundGuard: NoviceOfflineGuard;
}

interface PersistedPresetJourneyState {
  readonly presetId: ClockworkJourneyPresetId;
  readonly prompt: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly projectSessionId: string;
  readonly projectSessionEpoch: number;
  readonly workspaceDir: string;
  readonly v1ArtifactDigestHex: string;
  readonly expectedDocumentRevision: number;
  readonly expectedGearAColor: string;
  readonly expectedGearAScale: number;
  readonly expectedCameraZoom: number;
  readonly expectedGearBColor: string;
}

interface PersistedHarborJourneyState {
  readonly presetId: HarborJourneyPresetId;
  readonly prompt: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly projectSessionId: string;
  readonly projectSessionEpoch: number;
  readonly workspaceDir: string;
  readonly v1ArtifactDigestHex: string;
  readonly expectedDocumentRevision: number;
  readonly expectedBoatColor: string;
  readonly expectedChaseDistance: number;
  readonly expectedBuoy1Color: string;
}

interface PersistedJourneyStateFile {
  readonly presets: readonly PersistedPresetJourneyState[];
  readonly harbor?: PersistedHarborJourneyState;
}

interface CapturedFrameBitmap {
  readonly width: number;
  readonly height: number;
  readonly bgra: Buffer;
}

interface NormalizedRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface ProjectedEntityState {
  readonly objectId: string;
  readonly label: string;
  readonly kind: string;
  readonly screenBounds?: NormalizedRect;
  readonly props?: Record<string, string | number | boolean | null>;
}

interface CreatorSessionView {
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly projectSessionEpoch: number;
  readonly documentRevision: number;
  readonly activeRuntimeRevision: number;
  readonly lastStageAckRevision: number;
  readonly dirty: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly entityPatchOverlay?: Record<string, Record<string, unknown>>;
}

interface ProjectSnapshotView {
  readonly project: {
    readonly projectId: string;
    readonly name: string;
    readonly engineId: string;
    readonly skeletonId: string;
  };
  readonly projectSessionId: string;
  readonly workspaceDir: string;
  readonly pointers: {
    readonly previewRev: number | null;
    readonly casVersion: number;
  };
  readonly revisions: readonly Array<{
    readonly revision: number;
    readonly artifactDigestHex: string;
  }>[number][];
}

interface PreviewInfoView {
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly origin: string;
  readonly baseUrl: string;
  readonly revision: number | null;
  readonly isPrebuiltSample?: boolean;
  readonly isDraft?: boolean;
  readonly artifactDigestHex: string;
  readonly seed: number;
  readonly sceneId: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const postSubmitMarker = new URL("novice-post-submit", import.meta.url);
const workerAuditFile = new URL("novice-worker-outbound.jsonl", import.meta.url);

export async function prepareNoviceWorkerEntry(originalWorkerPath: string): Promise<string> {
  await writeFile(new URL("novice-worker-entry-url", import.meta.url), pathToFileURL(originalWorkerPath).href);
  return fileURLToPath(new URL("novice-worker.mjs", import.meta.url));
}

/**
 * Installs a fail-closed non-loopback outbound blocker & auditor across Electron
 * sessions, Node `globalThis.fetch`, and Node `net.Socket.prototype.connect`.
 * Distinguishes boot discovery probes (`phase: "boot"`) from post-submit
 * traffic (`phase: "post_submit"`).
 */
export function installNoviceOfflineGuard(): NoviceOfflineGuard {
  let phase: "boot" | "post_submit" = "boot";
  const attempts: OutboundRequestAttempt[] = [];
  const restoreSessions = new Map<Session, () => void>();

  const record = (
    transport: OutboundRequestAttempt["transport"],
    target: string,
    resourceType?: string,
  ): void => {
    attempts.push({
      timestampMs: Date.now(),
      phase,
      transport,
      target,
      blocked: true,
      ...(resourceType ? { resourceType } : {}),
    });
  };

  const guardSession = (targetSession: Session): void => {
    if (restoreSessions.has(targetSession)) return;
    const webRequest = targetSession.webRequest;
    const register = webRequest.onBeforeRequest;
    type Listener = Parameters<typeof register>[0];
    let appListener: Listener = null;
    // Electron keeps one listener per event. Compose with the Workbench and
    // playtest handlers, which register (and clear) their own policies later.
    register.call(webRequest, (details, callback) => {
      if (!isLoopbackHostOrUrl(details.url)) {
        const url = URL.parse(details.url);
        record("electron_session", url?.origin ?? "invalid URL", details.resourceType);
        callback({ cancel: true });
        return;
      }
      if (appListener) appListener(details, callback);
      else callback({ cancel: false });
    });
    webRequest.onBeforeRequest = ((listener: Listener, ...args: unknown[]) => {
      if (args.length || (listener !== null && typeof listener !== "function")) {
        throw new Error("The novice journey requires an unfiltered Electron request policy");
      }
      appListener = listener;
    }) as typeof register;
    restoreSessions.set(targetSession, () => {
      webRequest.onBeforeRequest = register;
      register.call(webRequest, appListener);
    });
  };

  const onSessionCreated = (created: Session) => guardSession(created);
  app.on("session-created", onSessionCreated);
  guardSession(session.defaultSession);
  const restoreNode = installNoviceNodeOfflineGuard(record);
  const originalOpenExternal = shell.openExternal;
  shell.openExternal = async (url, options) => {
    if (!isLoopbackHostOrUrl(url)) {
      const target = URL.parse(url)?.origin ?? "invalid URL";
      record("electron_session", target, "openExternal");
      throw new Error(`Offline novice journey blocked external navigation to ${target}`);
    }
    return originalOpenExternal(url, options);
  };

  return {
    markSubmitted() {
      if (phase === "post_submit") return;
      writeFileSync(postSubmitMarker, "");
      phase = "post_submit";
    },
    getAttempts() {
      const workerAttempts = existsSync(workerAuditFile)
        ? readFileSync(workerAuditFile, "utf8").trimEnd().split("\n").filter(Boolean)
          .map((entry) => JSON.parse(entry) as OutboundRequestAttempt)
        : [];
      return [...attempts, ...workerAttempts].sort((a, b) => a.timestampMs - b.timestampMs);
    },
    dispose() {
      app.off("session-created", onSessionCreated);
      restoreNode();
      shell.openExternal = originalOpenExternal;
      for (const restore of restoreSessions.values()) restore();
      restoreSessions.clear();
    },
  };
}

export function writeNoviceReport(
  payload: Record<string, unknown>,
  outboundGuard: NoviceOfflineGuard,
): boolean {
  const outboundAttempts = outboundGuard.getAttempts();
  const outboundAudit = summarizeOutboundAudit(outboundAttempts);
  const ok = payload.ok === true && outboundAudit.passed;
  const outPath = process.env.PRESSMAKE_SMOKE_OUT;
  if (!outPath) throw new Error("PRESSMAKE_SMOKE_OUT is required for the novice journey");
  writeFileSync(outPath, `${JSON.stringify({
    platform: process.platform,
    arch: process.arch,
    electronVersion: process.versions.electron,
    nodeVersion: process.versions.node,
    appVersion: app.getVersion(),
    ...payload,
    ok,
    outboundAttempts,
    ...(!outboundAudit.passed && !payload.error ? { error: "Novice journey outbound audit failed" } : {}),
  }, null, 2)}\n`, "utf8");
  return ok;
}

async function waitForCondition<T>(
  label: string,
  check: () => Promise<T | null | false | undefined>,
  timeoutMs = 20_000,
  intervalMs = 35,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let lastError: unknown;
  while (performance.now() < deadline) {
    try {
      const val = await check();
      if (val !== null && val !== false && val !== undefined) return val;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const suffix = lastError ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})` : "";
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${suffix}`);
}

async function probeRenderBackend(win: BrowserWindow, gameFrame?: WebFrameMain | null): Promise<RenderBackendInfo> {
  const gpuFeatureStatus = { ...app.getGPUFeatureStatus() } as unknown as Record<string, string>;
  const targetFrame = gameFrame ?? win.webContents.mainFrame;
  try {
    const probed = (await targetFrame.executeJavaScript(`(() => {
      const existing = document.querySelector("canvas");
      const probeCanvas = existing ?? document.createElement("canvas");
      const gl = probeCanvas.getContext("webgl2") ?? probeCanvas.getContext("webgl");
      if (!gl) {
        return { backend: existing && existing.getContext("2d") ? "canvas2d" : "unknown", renderer: null, vendor: null };
      }
      const isWebgl2 = typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext;
      const debug = gl.getExtension("WEBGL_debug_renderer_info");
      const renderer = debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) ?? "") : String(gl.getParameter(gl.RENDERER) ?? "");
      const vendor = debug ? String(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) ?? "") : String(gl.getParameter(gl.VENDOR) ?? "");
      return { backend: isWebgl2 ? "webgl2" : "webgl", renderer: renderer || null, vendor: vendor || null };
    })()`)) as { backend: string; renderer: string | null; vendor: string | null };
    return buildRenderBackendInfo({
      backend: probed.backend,
      renderer: probed.renderer,
      vendor: probed.vendor,
      gpuFeatureStatus,
    });
  } catch {
    return buildRenderBackendInfo({
      backend: "unknown",
      renderer: null,
      vendor: null,
      gpuFeatureStatus,
    });
  }
}

async function waitForWelcomeInteractive(win: BrowserWindow, requireVisibleWindow: boolean): Promise<{
  windowVisible: boolean;
  inputFocusable: boolean;
}> {
  return waitForCondition(
    "welcome screen interactive",
    async () => {
      if (requireVisibleWindow && !win.isVisible()) return null;
      const ready = (await win.webContents.executeJavaScript(`(async () => {
        const api = window.__PM_WORKBENCH_TEST__;
        if (!api || typeof api.waitForInit !== "function") return null;
        await api.waitForInit();
        const appWindow = document.getElementById("appWindow");
        const overlay = document.getElementById("welcome-overlay");
        const input = document.getElementById("inp-welcome-hero-idea");
        const submit = document.getElementById("btn-welcome-hero-create");
        if (!appWindow || appWindow.getAttribute("data-surface") !== "home") return null;
        if (!overlay || overlay.hidden || overlay.classList.contains("hidden")) return null;
        if (!input || !submit || input.disabled || submit.disabled) return null;
        const wsLeft = document.getElementById("tb-ws-left");
        const wsRight = document.getElementById("tb-ws-right");
        if ((wsLeft && !wsLeft.hidden) || (wsRight && !wsRight.hidden)) return null;
        const oRect = overlay.getBoundingClientRect();
        const iRect = input.getBoundingClientRect();
        const sRect = submit.getBoundingClientRect();
        if (oRect.width < 100 || oRect.height < 100 || iRect.width < 50 || iRect.height < 16 || sRect.width < 20) {
          return null;
        }
        input.focus();
        const focused = document.activeElement === input;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { focused };
      })()`)) as { focused: boolean } | null;
      if (!ready?.focused) return null;
      return { windowVisible: win.isVisible(), inputFocusable: ready.focused };
    },
    30_000,
    30,
  );
}

/**
 * Normal-window startup readiness probe (separate from isolated smoke mode).
 * Emits a single `PRESSMAKE_NOVICE_READY <json>` line on stdout as soon as the
 * Welcome hero input is visible, focusable, hydrated, and painted.
 */
export async function runNoviceStartupProbe(params: {
  readonly win: BrowserWindow;
}): Promise<Record<string, unknown>> {
  try {
    const readiness = await waitForWelcomeInteractive(params.win, true);
    const readyWallMs = Date.now();
    // Emit ready marker immediately before GPU/backend metadata queries so runner timing is exact.
    const markerPayload = {
      ok: true,
      readyWallMs,
      windowVisible: readiness.windowVisible,
      inputFocusable: readiness.inputFocusable,
    };
    console.log(`PRESSMAKE_NOVICE_READY ${JSON.stringify(markerPayload)}`);

    const renderBackend = await probeRenderBackend(params.win);
    return {
      ok: true,
      mode: "novice-startup-probe",
      readyWallMs,
      windowVisible: readiness.windowVisible,
      inputFocusable: readiness.inputFocusable,
      renderBackend,
    };
  } catch (err) {
    return {
      ok: false,
      mode: "novice-startup-probe",
      error: err instanceof Error ? err.stack || err.message : String(err),
    };
  }
}

async function ensureCdpAttached(win: BrowserWindow): Promise<void> {
  if (!win.webContents.debugger.isAttached()) {
    win.webContents.debugger.attach("1.3");
  }
}

async function detachCdpSafe(win: BrowserWindow): Promise<void> {
  try {
    if (!win.isDestroyed() && win.webContents.debugger.isAttached()) {
      win.webContents.debugger.detach();
    }
  } catch {
    // ignore
  }
}

async function ensureCapturableWindow(win: BrowserWindow): Promise<void> {
  if (!win.isVisible()) {
    // Show without stealing OS focus so macOS/Windows compositors activate
    // real WebGL rendering, capturePage bitmaps, and OOPIF input hit-testing.
    win.showInactive();
  }
  await win.webContents.executeJavaScript(
    `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`,
  );
  win.webContents.focus();
  await ensureCdpAttached(win);
}

async function clickViewportCss(win: BrowserWindow, cssX: number, cssY: number): Promise<void> {
  await ensureCdpAttached(win);
  const zoom = win.webContents.getZoomFactor();
  const x = Math.round(cssX * zoom);
  const y = Math.round(cssY * zoom);
  await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
  });
  await sleep(10);
  await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await sleep(15);
  await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
}

async function clickElementAndTimeReleaseNative(
  win: BrowserWindow,
  selector: string,
  beforeRelease?: () => void,
): Promise<number> {
  await ensureCdpAttached(win);
  const center = await waitForCondition(
    `visible clickable ${selector}`,
    () => getElementCenterCss(win, selector),
    10_000,
    25,
  );
  const zoom = win.webContents.getZoomFactor();
  const x = Math.round(center.x * zoom);
  const y = Math.round(center.y * zoom);
  await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
  });
  await sleep(10);
  await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await sleep(15);
  beforeRelease?.();
  const tRelease = performance.now();
  await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
  return tRelease;
}

function submitLatencyMs(submittedAt: number, observedAt: number): number {
  if (observedAt < submittedAt) throw new Error("Benchmark observation preceded the measured submit");
  return roundMs(observedAt - submittedAt);
}

async function getElementCenterCss(
  win: BrowserWindow,
  selector: string,
): Promise<{ x: number; y: number; width: number; height: number } | null> {
  return (await win.webContents.executeJavaScript(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return null;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
  })()`)) as { x: number; y: number; width: number; height: number } | null;
}

async function clickWorkbenchElementNative(win: BrowserWindow, selector: string): Promise<void> {
  const center = await waitForCondition(
    `visible element ${selector}`,
    () => getElementCenterCss(win, selector),
    10_000,
    25,
  );
  await clickViewportCss(win, center.x, center.y);
}

async function getStageFrameRectCss(
  win: BrowserWindow,
): Promise<{ left: number; top: number; width: number; height: number; borderLeft: number; borderTop: number }> {
  return waitForCondition(
    "visible #stage-frame rect",
    async () => {
      const rect = (await win.webContents.executeJavaScript(`(() => {
        const el = document.getElementById("stage-frame");
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 40) return null;
        const style = window.getComputedStyle(el);
        return { left: r.left, top: r.top, width: r.width, height: r.height,
          borderLeft: parseFloat(style.borderLeftWidth), borderTop: parseFloat(style.borderTopWidth) };
      })()`)) as Awaited<ReturnType<typeof getStageFrameRectCss>> | null;
      return rect;
    },
    10_000,
    25,
  );
}

async function getGameCanvasRectCss(win: BrowserWindow, gameFrame: WebFrameMain) {
  const frame = await getStageFrameRectCss(win);
  const canvas = (await gameFrame.executeJavaScript(`(() => {
    const canvas = document.querySelector("canvas");
    if (!canvas) return null;
    const { left, top, width, height } = canvas.getBoundingClientRect();
    return { left, top, width, height };
  })()`)) as { left: number; top: number; width: number; height: number } | null;
  if (!canvas || canvas.width <= 1 || canvas.height <= 1) throw new Error("Game canvas has no visible bounds");
  return {
    left: frame.left + frame.borderLeft + canvas.left,
    top: frame.top + frame.borderTop + canvas.top,
    width: canvas.width,
    height: canvas.height,
  };
}

async function clickIframeElementNative(
  win: BrowserWindow,
  gameFrame: WebFrameMain,
  selector: string,
): Promise<void> {
  const stageRect = await getStageFrameRectCss(win);
  const local = await waitForCondition(
    `visible iframe element ${selector}`,
    async () => {
      return (await gameFrame.executeJavaScript(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.hidden || el.disabled) return null;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return null;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`)) as { x: number; y: number } | null;
    },
    10_000,
    25,
  );
  const absX = stageRect.left + stageRect.borderLeft + local.x;
  const absY = stageRect.top + stageRect.borderTop + local.y;
  await clickViewportCss(win, absX, absY);
}

async function sendKeyNative(
  win: BrowserWindow,
  keyCode: string,
  modifiers: Array<"shift" | "control" | "alt" | "meta"> = [],
): Promise<void> {
  win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  if (keyCode === "Return" && modifiers.length === 0) {
    win.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
  }
  await sleep(12);
  win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
}

async function clearFocusedInputNative(win: BrowserWindow): Promise<void> {
  win.webContents.selectAll();
  await sleep(10);
  win.webContents.delete();
  await sendKeyNative(win, "Backspace");
  await sleep(15);
}

async function fillInputNative(win: BrowserWindow, selector: string, text: string): Promise<void> {
  await clickWorkbenchElementNative(win, selector);
  await waitForCondition(
    `focus on ${selector}`,
    async () =>
      (await win.webContents.executeJavaScript(
        `document.activeElement === document.querySelector(${JSON.stringify(selector)})`,
      )) as boolean,
    5_000,
    20,
  );
  await clearFocusedInputNative(win);
  await win.webContents.insertText(text);
  await waitForCondition(
    `value inserted into ${selector}`,
    async () => {
      const value = (await win.webContents.executeJavaScript(
        `document.querySelector(${JSON.stringify(selector)})?.value ?? ""`,
      )) as string;
      return value === text ? true : null;
    },
    5_000,
    20,
  );
}

function decodeNativeImageBgra(img: NativeImage): CapturedFrameBitmap {
  const size = img.getSize();
  const raw = img.toBitmap({ scaleFactor: 1 });
  const expected = size.width * size.height * 4;
  if (raw.byteLength === expected) {
    return { width: size.width, height: size.height, bgra: raw };
  }
  // Fallback when HiDPI bitmap is returned at integer scale factor
  const ratio = Math.round(Math.sqrt(raw.byteLength / Math.max(1, expected)));
  if (ratio > 1 && raw.byteLength === size.width * ratio * size.height * ratio * 4) {
    return { width: size.width * ratio, height: size.height * ratio, bgra: raw };
  }
  throw new Error(
    `Unexpected NativeImage bitmap length ${raw.byteLength} for size ${size.width}x${size.height}`,
  );
}

async function captureStagePixels(win: BrowserWindow, gameFrame: WebFrameMain): Promise<CapturedFrameBitmap> {
  const canvasRect = await getGameCanvasRectCss(win, gameFrame);
  const zoom = win.webContents.getZoomFactor();
  const x = Math.max(0, Math.round(canvasRect.left * zoom));
  const y = Math.max(0, Math.round(canvasRect.top * zoom));
  const rect = {
    x,
    y,
    width: Math.round((canvasRect.left + canvasRect.width) * zoom) - x,
    height: Math.round((canvasRect.top + canvasRect.height) * zoom) - y,
  };
  const img = await win.webContents.capturePage(rect);
  if (img.isEmpty()) {
    throw new Error(`capturePage returned empty image for stage rect ${JSON.stringify(rect)}`);
  }
  return decodeNativeImageBgra(img);
}

function sampleRegionRgbStats(
  frame: CapturedFrameBitmap,
  bounds: NormalizedRect,
  insetRatio = 0.2,
): { meanR: number; meanG: number; meanB: number; redMinusGreen: number; pixelCount: number } {
  const ix = bounds.x + bounds.w * insetRatio;
  const iy = bounds.y + bounds.h * insetRatio;
  const iw = Math.max(0.01, bounds.w * (1 - insetRatio * 2));
  const ih = Math.max(0.01, bounds.h * (1 - insetRatio * 2));
  const x0 = Math.max(0, Math.min(frame.width - 1, Math.floor(ix * frame.width)));
  const y0 = Math.max(0, Math.min(frame.height - 1, Math.floor(iy * frame.height)));
  const x1 = Math.max(x0 + 1, Math.min(frame.width, Math.ceil((ix + iw) * frame.width)));
  const y1 = Math.max(y0 + 1, Math.min(frame.height, Math.ceil((iy + ih) * frame.height)));

  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const off = (y * frame.width + x) * 4;
      bSum += frame.bgra[off]!;
      gSum += frame.bgra[off + 1]!;
      rSum += frame.bgra[off + 2]!;
      count += 1;
    }
  }
  const meanR = rSum / Math.max(1, count);
  const meanG = gSum / Math.max(1, count);
  const meanB = bSum / Math.max(1, count);
  return {
    meanR: roundMs(meanR),
    meanG: roundMs(meanG),
    meanB: roundMs(meanB),
    redMinusGreen: roundMs(meanR - meanG),
    pixelCount: count,
  };
}

function computeRegionDiffRatio(
  frameA: CapturedFrameBitmap,
  frameB: CapturedFrameBitmap,
  bounds: NormalizedRect,
  colorDiffThreshold = 24,
): number {
  const w = Math.min(frameA.width, frameB.width);
  const h = Math.min(frameA.height, frameB.height);
  const x0 = Math.max(0, Math.min(w - 1, Math.floor(bounds.x * w)));
  const y0 = Math.max(0, Math.min(h - 1, Math.floor(bounds.y * h)));
  const x1 = Math.max(x0 + 1, Math.min(w, Math.ceil((bounds.x + bounds.w) * w)));
  const y1 = Math.max(y0 + 1, Math.min(h, Math.ceil((bounds.y + bounds.h) * h)));
  let changed = 0;
  let total = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const offA = (y * frameA.width + x) * 4;
      const offB = (y * frameB.width + x) * 4;
      const diff =
        Math.abs(frameA.bgra[offA]! - frameB.bgra[offB]!) +
        Math.abs(frameA.bgra[offA + 1]! - frameB.bgra[offB + 1]!) +
        Math.abs(frameA.bgra[offA + 2]! - frameB.bgra[offB + 2]!);
      if (diff > colorDiffThreshold) changed += 1;
      total += 1;
    }
  }
  return changed / Math.max(1, total);
}

function padNormalizedBounds(bounds: NormalizedRect, pad: number): NormalizedRect {
  const x = Math.max(0, bounds.x - pad);
  const y = Math.max(0, bounds.y - pad);
  const x2 = Math.min(1, bounds.x + bounds.w + pad);
  const y2 = Math.min(1, bounds.y + bounds.h + pad);
  return { x, y, w: Math.max(0.01, x2 - x), h: Math.max(0.01, y2 - y) };
}

function findGameFrame(win: BrowserWindow, previewOrigin: string): WebFrameMain | null {
  for (const frame of win.webContents.mainFrame.frames) {
    try {
      if (new URL(frame.url).origin === previewOrigin) return frame;
    } catch {
      // ignore invalid URLs like about:blank
    }
  }
  return null;
}

async function readGameSnapshot(gameFrame: WebFrameMain): Promise<{
  sceneId: string;
  seed: number;
  phase: string;
  tick: number;
  metrics: Record<string, unknown>;
} | null> {
  return (await gameFrame.executeJavaScript(`window.__PRESSMAKE__?.getSnapshot?.() ?? null`)) as {
    sceneId: string;
    seed: number;
    phase: string;
    tick: number;
    metrics: Record<string, unknown>;
  } | null;
}

async function readGameEntities(gameFrame: WebFrameMain): Promise<ProjectedEntityState[]> {
  return (await gameFrame.executeJavaScript(
    `window.__PRESSMAKE__?.getProjectionObjects?.() ?? []`,
  )) as ProjectedEntityState[];
}

async function waitTwoGameFrames(gameFrame: WebFrameMain): Promise<void> {
  await gameFrame.executeJavaScript(
    `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`,
  );
}

function inspectV1LedgerReadOnly(
  workspaceDir: string,
  expectedDigestHex: string,
): {
  ledgerRevisionCount: number;
  v1Revision: number;
  digestMatches: boolean;
  dualViewportMandatoryGatesPassed: boolean;
  detail: string;
} {
  const db = new DatabaseSync(path.join(workspaceDir, ".pressmake", "ledger.sqlite"), {
    readOnly: true,
  });
  try {
    const revRows = db
      .prepare("SELECT revision, artifact_digest_hex, evidence_id FROM revisions ORDER BY revision ASC")
      .all() as Array<{ revision: number; artifact_digest_hex: string; evidence_id: string }>;
    const v1 = revRows[0];
    if (revRows.length !== 1 || !v1 || v1.revision !== 1) {
      return {
        ledgerRevisionCount: revRows.length,
        v1Revision: v1?.revision ?? 0,
        digestMatches: false,
        dualViewportMandatoryGatesPassed: false,
        detail: `Expected strictly 1 v1 revision in ledger, found ${revRows.length}`,
      };
    }
    const digestMatches =
      /^[a-f0-9]{64}$/i.test(v1.artifact_digest_hex) &&
      v1.artifact_digest_hex.toLowerCase() === expectedDigestHex.toLowerCase();
    const evRow = db
      .prepare("SELECT promotable, evidence_json FROM playtest_evidence WHERE evidence_id = ?")
      .get(v1.evidence_id) as { promotable: number; evidence_json: string } | undefined;
    if (!evRow || evRow.promotable !== 1) {
      return {
        ledgerRevisionCount: 1,
        v1Revision: 1,
        digestMatches,
        dualViewportMandatoryGatesPassed: false,
        detail: "Missing or non-promotable playtest_evidence row for v1",
      };
    }
    const evidence = JSON.parse(evRow.evidence_json) as {
      artifactDigestHex?: string;
      promotable?: boolean;
      pageErrors?: unknown[];
      environments?: Array<{ viewportId?: string }>;
      assertions?: Array<{ viewportId?: string; mandatory?: boolean; passed?: boolean; id?: string }>;
    };
    const envViewports = new Set((evidence.environments ?? []).map((e) => e.viewportId));
    const mandatory = (evidence.assertions ?? []).filter((a) => a.mandatory !== false);
    const desktopMandatory = mandatory.filter((a) => a.viewportId === "desktop");
    const mobileMandatory = mandatory.filter((a) => a.viewportId === "mobile");
    const failedMandatory = mandatory.filter((a) => a.passed !== true);
    const dualViewportOk = Boolean(
      evidence.promotable === true &&
        evidence.artifactDigestHex?.toLowerCase() === v1.artifact_digest_hex.toLowerCase() &&
        envViewports.has("desktop") &&
        envViewports.has("mobile") &&
        desktopMandatory.length > 0 &&
        mobileMandatory.length > 0 &&
        failedMandatory.length === 0 &&
        (evidence.pageErrors?.length ?? 0) === 0,
    );
    return {
      ledgerRevisionCount: 1,
      v1Revision: 1,
      digestMatches,
      dualViewportMandatoryGatesPassed: dualViewportOk,
      detail: `viewports=[${[...envViewports].join(",")}], desktopMandatory=${desktopMandatory.length}, mobileMandatory=${mobileMandatory.length}, failedMandatory=${failedMandatory.length}`,
    };
  } finally {
    db.close();
  }
}

interface HostObservationBridge {
  armZeroCallAudit(): void;
  disarmZeroCallAudit(): void;
  getZeroCallCounts(): { builds: number; agentCalls: number; remoteMediaCalls: number; modelCalls: number };
  resetPlanningTimestamp(): void;
  getLastPlanCompletedPerfMs(): number | null;
  getLastV1SealedPerfMs(): number | null;
  waitForHostAck(expectedDocRev: number, timeoutMs?: number): Promise<{
    completedAtPerfMs: number;
    operationId: string | null;
    appliedRevision: number;
    snapshot: CreatorSessionView;
  }>;
  dispose(): void;
}

/**
 * Installs 100% pass-through read-only timing & side-call observers on the real
 * Main->Worker bridge and `DesktopAiRuntime`. Never mocks or alters results.
 */
function attachReadOnlyHostObserver(
  worker: StudioWorkerBridge,
  aiRuntime: DesktopAiRuntime,
): HostObservationBridge {
  let auditArmed = false;
  const counts = { builds: 0, agentCalls: 0, remoteMediaCalls: 0, modelCalls: 0 };
  let lastPlanCompletedPerfMs: number | null = null;
  let lastV1SealedPerfMs: number | null = null;

  interface AckWaiter {
    readonly expectedDocRev: number;
    readonly resolve: (val: {
      completedAtPerfMs: number;
      operationId: string | null;
      appliedRevision: number;
      snapshot: CreatorSessionView;
    }) => void;
    readonly reject: (err: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }
  const ackWaiters: AckWaiter[] = [];

  const origWorkerCall = worker.call.bind(worker) as <R = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ) => Promise<R>;
  const patchedWorkerCall = async function observedWorkerCall<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (auditArmed) {
      if (
        method === "buildDraftPreview" ||
        method === "startDraftPreview" ||
        method === "commitWorkspaceChanges" ||
        method === "ensureV1Bootstrapped"
      ) {
        counts.builds += 1;
      } else if (method === "createCreatorCheckpoint") {
        const req = params as { promoteToRevision?: boolean } | undefined;
        if (req?.promoteToRevision) counts.builds += 1;
      } else if (method === "submitAgentTurn" || method === "submitPlanTurn") {
        counts.agentCalls += 1;
      } else if (method === "enhancePrompt") {
        counts.modelCalls += 1;
      } else if (method === "generateTtsAsset" || method === "applyUiSkinOperationAssets") {
        counts.remoteMediaCalls += 1;
      }
    }

    const result = await origWorkerCall<T>(method, params, timeoutMs, signal);
    const completedAtPerfMs = performance.now();

    if (method === "planFastFirstPlayable") {
      lastPlanCompletedPerfMs = completedAtPerfMs;
    } else if (method === "ensureV1Bootstrapped") {
      const turnRes = result as { committed?: boolean } | undefined;
      if (turnRes?.committed) {
        lastV1SealedPerfMs = completedAtPerfMs;
      }
    } else if (method === "ackStageRevision") {
      const ackRes = result as {
        accepted?: boolean;
        ack?: { operationId?: string; appliedRevision?: number };
        snapshot?: CreatorSessionView;
      } | undefined;
      const appliedRev = ackRes?.ack?.appliedRevision;
      const operationId = ackRes?.ack?.operationId;
      const snapshot = ackRes?.snapshot;
      if (ackRes?.accepted && operationId && snapshot && snapshot.lastStageAckRevision === appliedRev && appliedRev !== undefined) {
        for (let i = ackWaiters.length - 1; i >= 0; i--) {
          const waiter = ackWaiters[i]!;
          if (appliedRev === waiter.expectedDocRev) {
            ackWaiters.splice(i, 1);
            clearTimeout(waiter.timer);
            waiter.resolve({
              completedAtPerfMs,
              operationId,
              appliedRevision: appliedRev,
              snapshot,
            });
          }
        }
      }
    }
    return result;
  };
  (worker as unknown as { call: typeof worker.call }).call = patchedWorkerCall;

  const unsubEvents = worker.onEvent(({ event }) => {
    if (!auditArmed) return;
    const evType: string = event.type;
    if (
      evType === "build_started" ||
      evType === "playtest_started" ||
      evType === "turn_committed" ||
      evType === "revision_committed"
    ) {
      counts.builds += 1;
    }
  });

  // Transparently wrap AI runtime methods to guarantee 0 agent, model, or remote media calls
  const runtimeRecord = aiRuntime as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>;
  const restoredRuntimeMethods: Array<[string, (...args: unknown[]) => unknown]> = [];
  const wrapRuntimeMethod = (name: keyof DesktopAiRuntime, bucket: keyof typeof counts) => {
    const fn = runtimeRecord[name];
    if (typeof fn !== "function") return;
    restoredRuntimeMethods.push([name, fn]);
    runtimeRecord[name] = function wrappedRuntimeMethod(...args: unknown[]) {
      if (auditArmed) {
        counts[bucket] += 1;
        if (bucket === "agentCalls") counts.modelCalls += 1;
      }
      return fn.apply(aiRuntime, args);
    };
  };
  wrapRuntimeMethod("runAgentTurn", "agentCalls");
  wrapRuntimeMethod("testByok", "modelCalls");
  wrapRuntimeMethod("listByokModels", "modelCalls");
  wrapRuntimeMethod("generateImage", "remoteMediaCalls");
  wrapRuntimeMethod("generateImageOperation", "remoteMediaCalls");
  wrapRuntimeMethod("generateTts", "remoteMediaCalls");
  wrapRuntimeMethod("generateTtsOperation", "remoteMediaCalls");
  wrapRuntimeMethod("generateSfx", "remoteMediaCalls");
  wrapRuntimeMethod("generateMusic", "remoteMediaCalls");
  wrapRuntimeMethod("generateModel3d", "remoteMediaCalls");

  return {
    armZeroCallAudit() {
      counts.builds = 0;
      counts.agentCalls = 0;
      counts.remoteMediaCalls = 0;
      counts.modelCalls = 0;
      auditArmed = true;
    },
    disarmZeroCallAudit() {
      auditArmed = false;
    },
    getZeroCallCounts() {
      return { ...counts };
    },
    resetPlanningTimestamp() {
      lastPlanCompletedPerfMs = null;
      lastV1SealedPerfMs = null;
    },
    getLastPlanCompletedPerfMs() {
      return lastPlanCompletedPerfMs;
    },
    getLastV1SealedPerfMs() {
      return lastV1SealedPerfMs;
    },
    waitForHostAck(expectedDocRev: number, timeoutMs = 10_000) {
      return new Promise((resolve, reject) => {
        const waiter: AckWaiter = {
          expectedDocRev,
          resolve,
          reject,
          timer: setTimeout(() => {
            const idx = ackWaiters.indexOf(waiter);
            if (idx >= 0) ackWaiters.splice(idx, 1);
            reject(new Error(`Timed out waiting for Host ACK at revision ${expectedDocRev}`));
          }, timeoutMs),
        };
        ackWaiters.push(waiter);
      });
    },
    dispose() {
      auditArmed = false;
      (worker as unknown as { call: typeof worker.call }).call = origWorkerCall;
      unsubEvents();
      for (const [name, orig] of restoredRuntimeMethods) {
        runtimeRecord[name] = orig;
      }
      for (const waiter of ackWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Host observer disposed"));
      }
    },
  };
}

async function readWorkbenchState(win: BrowserWindow): Promise<{
  bridgeMode: string;
  currentPreview: PreviewInfoView | null;
  stateText: string;
}> {
  return (await win.webContents.executeJavaScript(`window.__PM_WORKBENCH_TEST__.getState()`)) as {
    bridgeMode: string;
    currentPreview: PreviewInfoView | null;
    stateText: string;
  };
}

async function readProjectSnapshot(win: BrowserWindow): Promise<ProjectSnapshotView | null> {
  return (await win.webContents.executeJavaScript(
    `window.pressmakeDesktop.getProjectState()`,
  )) as ProjectSnapshotView | null;
}

async function readCreatorSessionState(
  win: BrowserWindow,
  snap: ProjectSnapshotView,
): Promise<CreatorSessionView> {
  return (await win.webContents.executeJavaScript(
    `window.pressmakeDesktop.getCreatorSessionState(${JSON.stringify({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
    })})`,
  )) as CreatorSessionView;
}

async function countStageEditConfirmations(win: BrowserWindow): Promise<number> {
  return (await win.webContents.executeJavaScript(`Array.from(document.querySelectorAll("#chat-scroll > .msg-agent"))
    .filter((el) => el.getClientRects().length && el.textContent?.includes("舞台已更新")).length`)) as number;
}

async function readToastText(win: BrowserWindow): Promise<string> {
  return (await win.webContents.executeJavaScript(
    `(document.getElementById("toast")?.textContent ?? document.querySelector(".toast")?.textContent ?? "").trim()`,
  )) as string;
}

async function waitForStableGearBounds(
  gameFrame: WebFrameMain,
  entityId: string,
  timeoutMs = 8_000,
): Promise<NormalizedRect> {
  let previousSig = "";
  let stableStreak = 0;
  return waitForCondition(
    `stable screenBounds for ${entityId}`,
    async () => {
      const entities = await readGameEntities(gameFrame);
      const target = entities.find((e) => e.objectId === entityId);
      if (!target?.screenBounds) return null;
      const sig = JSON.stringify(entities.map((e) => [e.objectId, e.screenBounds ?? null]));
      if (sig === previousSig) {
        stableStreak += 1;
        if (stableStreak >= 4) return target.screenBounds;
      } else {
        previousSig = sig;
        stableStreak = 0;
      }
      return null;
    },
    timeoutMs,
    60,
  );
}

/**
 * Performs a real user Point-to-Edit selection on `#btn-stage-point-edit` +
 * native click on the target entity's visible screenBounds (NO RAF freezing!).
 */
async function performRealPointEditSelection(
  win: BrowserWindow,
  gameFrame: WebFrameMain,
  targetEntityId: string,
): Promise<void> {
  const gearBounds = await waitForStableGearBounds(gameFrame, targetEntityId);
  await waitForCondition(
    "#btn-stage-point-edit enabled",
    async () => {
      const enabled = (await win.webContents.executeJavaScript(`(() => {
        const btn = document.getElementById("btn-stage-point-edit");
        return Boolean(btn && !btn.disabled);
      })()`)) as boolean;
      return enabled ? true : null;
    },
    10_000,
    25,
  );

  await clickWorkbenchElementNative(win, "#btn-stage-point-edit");

  // Wait for point-edit overlay capture to complete and prompt the user to click
  await waitForCondition(
    "#point-edit-overlay ready",
    async () => {
      return (await win.webContents.executeJavaScript(`(() => {
        const overlay = document.getElementById("point-edit-overlay");
        const hint = document.getElementById("point-edit-hint-text");
        if (!overlay || overlay.classList.contains("hidden")) return false;
        const text = (hint?.textContent || "").trim();
        return text.includes("单击") || text.includes("Esc");
      })()`)) as boolean;
    },
    10_000,
    25,
  );

  const canvas = await getGameCanvasRectCss(win, gameFrame);
  const clickCssX = canvas.left + (gearBounds.x + gearBounds.w * 0.5) * canvas.width;
  const clickCssY = canvas.top + (gearBounds.y + gearBounds.h * 0.5) * canvas.height;
  await clickViewportCss(win, clickCssX, clickCssY);

  // Wait for overlay to dismiss, attachment chip to appear, and composer input to focus
  await waitForCondition(
    "point-edit attachment chip attached",
    async () => {
      return (await win.webContents.executeJavaScript(`(() => {
        const overlay = document.getElementById("point-edit-overlay");
        const chips = document.querySelectorAll("#composer-attachments-row .composer-att-chip");
        return Boolean(overlay?.classList.contains("hidden") && chips.length >= 1);
      })()`)) as boolean;
    },
    10_000,
    25,
  );
}

/**
 * Executes a real create-from-welcome flow for a Clockwork prompt, returning
 * all create timings, sealed v1 verification details, and live handles.
 */
async function executeWelcomeCreateAndStart(params: {
  readonly win: BrowserWindow;
  readonly observer: HostObservationBridge;
  readonly outboundGuard: NoviceOfflineGuard;
  readonly presetId: ClockworkJourneyPresetId;
  readonly prompt: string;
}): Promise<{
  readonly snap: ProjectSnapshotView;
  readonly preview: PreviewInfoView;
  readonly gameFrame: WebFrameMain;
  readonly renderBackend: RenderBackendInfo;
  readonly ledgerAudit: ReturnType<typeof inspectV1LedgerReadOnly>;
  readonly submitToPlanningMs: number;
  readonly submitToHostSealedV1Ms: number;
  readonly submitToFirstFrameMs: number;
  readonly submitToFirstEffectiveInputMs: number;
  readonly playStartVerified: boolean;
  readonly gearInputChangedState: boolean;
}> {
  const { win, observer, outboundGuard, prompt } = params;
  await waitForWelcomeInteractive(win, false);
  await fillInputNative(win, "#inp-welcome-hero-idea", prompt);

  observer.resetPlanningTimestamp();

  // Submit #welcome-hero-form via native click on #btn-welcome-hero-create, timing exact mouseUp release
  console.log(`[novice-journey] Submitting welcome prompt (${params.presetId}): ${prompt}`);
  const tSubmit = await clickElementAndTimeReleaseNative(win, "#btn-welcome-hero-create", () => outboundGuard.markSubmitted());

  // Wait for planning to complete via real IPC
  const planCompletedPerfMs = await waitForCondition(
    "planFastFirstPlayable completion",
    async () => observer.getLastPlanCompletedPerfMs(),
    15_000,
    10,
  );
  const submitToPlanningMs = submitLatencyMs(tSubmit, planCompletedPerfMs);
  console.log(`[novice-journey] Planning completed (${params.presetId}) in ${submitToPlanningMs}ms`);

  // Wait for Host sealed v1 + active preview mounted with connected bridge
  const mounted = await waitForCondition(
    "sealed v1 mounted with connected bridge",
    async () => {
      const wb = await readWorkbenchState(win);
      const preview = wb.currentPreview;
      if (
        !preview ||
        preview.revision !== 1 ||
        preview.isPrebuiltSample ||
        preview.isDraft ||
        wb.bridgeMode !== "connected"
      ) {
        return null;
      }
      const snap = await readProjectSnapshot(win);
      if (!snap || snap.pointers.previewRev !== 1 || preview.projectSessionId !== snap.projectSessionId) return null;
      const frame = findGameFrame(win, preview.origin);
      if (!frame) return null;
      const ready = (await frame.executeJavaScript(`(async () => {
        const canvas = document.querySelector("canvas");
        if (!canvas || canvas.width <= 0 || canvas.height <= 0) return false;
        const snap = window.__PRESSMAKE__?.getSnapshot?.();
        if (!snap || !window.__PRESSMAKE__?.isReady?.()) return false;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return true;
      })()`)) as boolean;
      if (!ready) return null;
      return { snap, preview, gameFrame: frame };
    },
    180_000,
    40,
  );
  const submitToFirstFrameMs = submitLatencyMs(tSubmit, performance.now());
  const v1SealedPerfMs = observer.getLastV1SealedPerfMs();
  if (v1SealedPerfMs === null) throw new Error("Sealed v1 is missing its Host commit observation");
  const submitToHostSealedV1Ms = submitLatencyMs(tSubmit, v1SealedPerfMs);

  // Start game via native Electron click on #btn-start inside the cross-origin iframe
  await clickIframeElementNative(win, mounted.gameFrame, "#btn-start");
  const playingSnap = await waitForCondition(
    "game phase === playing",
    async () => {
      const s = await readGameSnapshot(mounted.gameFrame);
      return s && s.phase === "playing" ? s : null;
    },
    10_000,
    25,
  );
  const initialGearAStep = Number(playingSnap.metrics.gearAStep ?? 0);
  const initialMovesUsed = Number(playingSnap.metrics.movesUsed ?? 0);

  // Perform representative gear input via native click on #btn-gear-a
  await clickIframeElementNative(win, mounted.gameFrame, "#btn-gear-a");
  const afterGearInput = await waitForCondition(
    "first effective gear input state change",
    async () => {
      const s = await readGameSnapshot(mounted.gameFrame);
      if (!s) return null;
      const moves = Number(s.metrics.movesUsed ?? 0);
      const stepA = Number(s.metrics.gearAStep ?? 0);
      return moves > initialMovesUsed && stepA !== initialGearAStep ? s : null;
    },
    10_000,
    25,
  );
  const submitToFirstEffectiveInputMs = submitLatencyMs(tSubmit, performance.now());
  const ledgerAudit = inspectV1LedgerReadOnly(mounted.snap.workspaceDir, mounted.preview.artifactDigestHex);
  const renderBackend = await probeRenderBackend(win, mounted.gameFrame);
  console.log(
    `[novice-journey] Sealed v1 + first effective input (${params.presetId}): v1=${submitToHostSealedV1Ms}ms frame=${submitToFirstFrameMs}ms input=${submitToFirstEffectiveInputMs}ms`,
  );

  return {
    snap: mounted.snap,
    preview: mounted.preview,
    gameFrame: mounted.gameFrame,
    renderBackend,
    ledgerAudit,
    submitToPlanningMs,
    submitToHostSealedV1Ms,
    submitToFirstFrameMs,
    submitToFirstEffectiveInputMs,
    playStartVerified: playingSnap.phase === "playing",
    gearInputChangedState: Number(afterGearInput.metrics.movesUsed ?? 0) > initialMovesUsed,
  };
}

async function runPresetFullJourney(params: {
  readonly win: BrowserWindow;
  readonly observer: HostObservationBridge;
  readonly outboundGuard: NoviceOfflineGuard;
  readonly presetId: ClockworkJourneyPresetId;
  readonly runWarmBenchmark: boolean;
  readonly warmBenchmarkCount: number;
  readonly previousPresetSession: {
    readonly projectId: string;
    readonly projectSessionId: string;
    readonly projectSessionEpoch: number;
  } | null;
}): Promise<{
  readonly verification: JourneyPresetVerification;
  readonly persistedState: PersistedPresetJourneyState;
  readonly createSample: CreateFlowSampleRecord;
  readonly warmEditSamples: WarmEditSampleRecord[];
  readonly renderBackend: RenderBackendInfo;
}> {
  const { win, observer, outboundGuard, presetId } = params;
  const prompt = NOVICE_JOURNEY_PROMPTS[presetId];
  const failures: string[] = [];

  const created = await executeWelcomeCreateAndStart({
    win,
    observer,
    outboundGuard,
    presetId,
    prompt,
  });

  if (!created.ledgerAudit.digestMatches || created.ledgerAudit.ledgerRevisionCount !== 1) {
    failures.push(`Ledger v1 check failed: ${created.ledgerAudit.detail}`);
  }
  if (!created.ledgerAudit.dualViewportMandatoryGatesPassed) {
    failures.push(`Dual-viewport mandatory gates check failed: ${created.ledgerAudit.detail}`);
  }

  // Wait for gear rotation animation to settle before capturing baseline pixels & selecting
  await sleep(650);
  const baseEntities = await readGameEntities(created.gameFrame);
  const baseGearA = baseEntities.find((e) => e.objectId === "gear-a");
  const baseGearB = baseEntities.find((e) => e.objectId === "gear-b");
  const baseGearBColor = String(baseGearB?.props?.color ?? "");
  const baseGearBScale = Number(baseGearB?.props?.scale ?? 1);
  if (!baseGearA?.screenBounds || !baseGearB?.screenBounds) {
    throw new Error(`Missing projected screenBounds for gear-a or gear-b in ${presetId}`);
  }

  // Arm zero-call audit window BEFORE any local point-to-edit mutations!
  observer.armZeroCallAudit();

  const pointEdits: PointEditCheckResult[] = [];
  const submitPointEditAndVerify = async (spec: {
    readonly kind: "color" | "scale" | "camera_zoom";
    readonly editPrompt: string;
    readonly targetEntityId: string;
    readonly expectedPropKey: string;
    readonly expectedValue: string | number;
  }): Promise<void> => {
    const beforeSession = await readCreatorSessionState(win, created.snap);
    const beforeEntities = await readGameEntities(created.gameFrame);
    const beforeGearABounds = beforeEntities.find((e) => e.objectId === "gear-a")?.screenBounds ?? baseGearA.screenBounds!;
    const beforeGearBBounds = beforeEntities.find((e) => e.objectId === "gear-b")?.screenBounds ?? baseGearB.screenBounds!;
    const beforeBitmap = await captureStagePixels(win, created.gameFrame);
    const beforeConfirmations = await countStageEditConfirmations(win);

    await performRealPointEditSelection(win, created.gameFrame, "gear-a");
    await fillInputNative(win, "#composer-input", spec.editPrompt);

    let tEditSubmit: number;
    let acked: Awaited<ReturnType<typeof observer.waitForHostAck>>;
    try {
      [acked, tEditSubmit] = await Promise.all([
        observer.waitForHostAck(beforeSession.documentRevision + 1, 10_000),
        clickElementAndTimeReleaseNative(win, "#btn-composer-send"),
      ]);
    } catch (err) {
      const diag = await win.webContents.executeJavaScript(`({
        toast: (document.getElementById("toast")?.textContent ?? "").trim(),
        input: document.getElementById("composer-input")?.value ?? "",
        chips: document.querySelectorAll("#composer-attachments-row .composer-att-chip").length,
        modeExecuteActive: document.getElementById("btn-mode-execute")?.classList.contains("active"),
        modePlanActive: document.getElementById("btn-mode-plan")?.classList.contains("active"),
        wbState: window.__PM_WORKBENCH_TEST__?.getState?.(),
        lastNotes: Array.from(document.querySelectorAll("#chat-scroll > *")).slice(-3).map((e) => (e.textContent || "").trim().slice(0, 120)),
      })`).catch(() => ({}));
      const canvasRect = await created.gameFrame.executeJavaScript(`(() => {
        const c = document.querySelector("canvas");
        const r = c?.getBoundingClientRect();
        return r ? { x: r.left, y: r.top, w: r.width, h: r.height, iw: window.innerWidth, ih: window.innerHeight } : null;
      })()`).catch(() => null);
      const liveEntities = await readGameEntities(created.gameFrame).catch(() => []);
      const afterSession = await readCreatorSessionState(win, created.snap).catch(() => null);
      throw new Error(
        `${err instanceof Error ? err.message : String(err)} [point-edit ${spec.kind} diag=${JSON.stringify({ diag, canvasRect, entities: liveEntities.map((e) => ({ id: e.objectId, b: e.screenBounds })), beforeRev: beforeSession.documentRevision, afterRev: afterSession?.documentRevision, lastAckRev: afterSession?.lastStageAckRevision })}]`,
      );
    }
    const latencyMs = submitLatencyMs(tEditSubmit, acked.completedAtPerfMs);
    console.log(`[novice-journey] Point-edit ${spec.kind} (${presetId}) ACK rev=${acked.appliedRevision} in ${latencyMs}ms`);

    // Wait for visible chat confirmation & composer clear + two rendered WebGL frames
    const visibleFeedbackVerified = await waitForCondition(
      `visible feedback for ${spec.editPrompt}`,
      async () => {
        const inputVal = (await win.webContents.executeJavaScript(
          `document.getElementById("composer-input")?.value ?? ""`,
        )) as string;
        return inputVal === "" && await countStageEditConfirmations(win) > beforeConfirmations;
      },
      8_000,
      25,
    );
    await waitTwoGameFrames(created.gameFrame);

    const afterBitmap = await captureStagePixels(win, created.gameFrame);
    const afterEntities = await readGameEntities(created.gameFrame);
    const targetEnt = afterEntities.find((e) => e.objectId === spec.targetEntityId);
    const siblingGearB = afterEntities.find((e) => e.objectId === "gear-b");
    const observedValue = (targetEnt?.props?.[spec.expectedPropKey] ?? null) as string | number | null;

    const valueMatches =
      typeof spec.expectedValue === "number"
        ? typeof observedValue === "number" && Math.abs(observedValue - spec.expectedValue) < 0.02
        : String(observedValue ?? "").toLowerCase() === spec.expectedValue.toLowerCase();

    const siblingUntouched =
      String(siblingGearB?.props?.color ?? "").toLowerCase() === baseGearBColor.toLowerCase() &&
      Math.abs(Number(siblingGearB?.props?.scale ?? 1) - baseGearBScale) < 0.01;

    let pixelDeltaVerified = false;
    let pixelDetail = "";
    if (spec.kind === "color") {
      const beforeRgb = sampleRegionRgbStats(beforeBitmap, beforeGearABounds);
      const afterRgb = sampleRegionRgbStats(afterBitmap, beforeGearABounds);
      const gearADiff = computeRegionDiffRatio(beforeBitmap, afterBitmap, beforeGearABounds);
      const gearBDiff = computeRegionDiffRatio(beforeBitmap, afterBitmap, beforeGearBBounds);
      pixelDeltaVerified =
        gearADiff >= 0.08 &&
        afterRgb.redMinusGreen > beforeRgb.redMinusGreen + 15 &&
        afterRgb.meanR > afterRgb.meanG + 25 &&
        gearBDiff < 0.12;
      pixelDetail = `gearADiff=${gearADiff}, gearBDiff=${gearBDiff}, R-G ${beforeRgb.redMinusGreen}->${afterRgb.redMinusGreen}`;
    } else if (spec.kind === "scale") {
      const paddedA = padNormalizedBounds(beforeGearABounds, 0.05);
      const gearADiff = computeRegionDiffRatio(beforeBitmap, afterBitmap, paddedA);
      pixelDeltaVerified = gearADiff >= 0.04;
      pixelDetail = `expandedGearADiff=${gearADiff}`;
    } else {
      const viewportDiff = computeRegionDiffRatio(beforeBitmap, afterBitmap, {
        x: 0.05,
        y: 0.14,
        w: 0.9,
        h: 0.72,
      });
      pixelDeltaVerified = viewportDiff >= 0.08;
      pixelDetail = `cameraViewportDiff=${viewportDiff}`;
    }

    const hostAckConfirmed =
      acked.snapshot.lastStageAckRevision === acked.snapshot.documentRevision &&
      acked.snapshot.activeRuntimeRevision === acked.snapshot.documentRevision &&
      acked.appliedRevision === acked.snapshot.documentRevision;

    if (!valueMatches) failures.push(`Point-edit ${spec.kind} value mismatch: expected ${spec.expectedValue}, got ${String(observedValue)}`);
    if (!hostAckConfirmed) failures.push(`Point-edit ${spec.kind} Host ACK not confirmed`);
    if (!pixelDeltaVerified) failures.push(`Point-edit ${spec.kind} pixel delta failed (${pixelDetail})`);
    if (!siblingUntouched) failures.push(`Point-edit ${spec.kind} unexpectedly mutated sibling gear-b`);
    if (!visibleFeedbackVerified) failures.push(`Point-edit ${spec.kind} missing visible feedback`);

    pointEdits.push({
      kind: spec.kind,
      prompt: spec.editPrompt,
      targetEntityId: spec.targetEntityId,
      expectedValue: spec.expectedValue,
      observedValue,
      operationId: acked.operationId,
      documentRevision: acked.appliedRevision,
      hostAckConfirmed,
      pixelDeltaVerified,
      siblingUntouched,
      visibleFeedbackVerified,
      latencyMs,
      detail: pixelDetail,
    });
  };

  // 1. Color edit on gear-a
  await submitPointEditAndVerify({
    kind: "color",
    editPrompt: "把这个改成红色",
    targetEntityId: "gear-a",
    expectedPropKey: "color",
    expectedValue: "#ef4444",
  });

  // 2. Scale edit on gear-a
  await submitPointEditAndVerify({
    kind: "scale",
    editPrompt: "把这个尺寸调到 1.25",
    targetEntityId: "gear-a",
    expectedPropKey: "scale",
    expectedValue: 1.25,
  });

  // 3. Camera zoom edit (hits declared main-camera)
  await submitPointEditAndVerify({
    kind: "camera_zoom",
    editPrompt: "镜头拉近一点",
    targetEntityId: "main-camera",
    expectedPropKey: "zoom",
    expectedValue: 1.1,
  });

  // 4. Native Undo (Cmd/Ctrl+Z) & Native Redo (Cmd/Ctrl+Shift+Z)
  const modKey: "meta" | "control" = process.platform === "darwin" ? "meta" : "control";
  const beforeUndoSession = await readCreatorSessionState(win, created.snap);
  // Click already-active non-editable stage tab button so document keydown receives Cmd/Ctrl+Z
  await clickWorkbenchElementNative(win, '#stage-tabs .tab[data-tab="game"]');
  const [undoAck] = await Promise.all([
    observer.waitForHostAck(beforeUndoSession.documentRevision + 1, 8_000),
    sendKeyNative(win, "z", [modKey]),
  ]);
  await waitTwoGameFrames(created.gameFrame);
  const afterUndoCam = (await readGameEntities(created.gameFrame)).find(
    (e) => e.objectId === "main-camera",
  );
  const undoVerified =
    Math.abs(Number(afterUndoCam?.props?.zoom ?? 0) - 1) < 0.02 &&
    undoAck.snapshot.activeRuntimeRevision === undoAck.snapshot.documentRevision;
  if (!undoVerified) failures.push(`Native undo did not revert main-camera.zoom to 1 (got ${String(afterUndoCam?.props?.zoom)})`);

  const [redoAck] = await Promise.all([
    observer.waitForHostAck(undoAck.snapshot.documentRevision + 1, 8_000),
    sendKeyNative(win, "z", [modKey, "shift"]),
  ]);
  await waitTwoGameFrames(created.gameFrame);
  const afterRedoCam = (await readGameEntities(created.gameFrame)).find(
    (e) => e.objectId === "main-camera",
  );
  const redoVerified =
    Math.abs(Number(afterRedoCam?.props?.zoom ?? 0) - 1.1) < 0.02 &&
    redoAck.snapshot.activeRuntimeRevision === redoAck.snapshot.documentRevision;
  if (!redoVerified) failures.push(`Native redo did not restore main-camera.zoom to 1.1 (got ${String(afterRedoCam?.props?.zoom)})`);
  console.log(
    `[novice-journey] Undo/Redo (${presetId}): undo=${undoVerified} (rev=${undoAck.appliedRevision}), redo=${redoVerified} (rev=${redoAck.appliedRevision})`,
  );

  // 5. Select gear-a BEFORE in-game restart, then click #btn-stage-restart, verify draft preserved AND stale selection rejected!
  await performRealPointEditSelection(win, created.gameFrame, "gear-a");
  await clickWorkbenchElementNative(win, "#btn-stage-restart");
  const restartedSnap = await waitForCondition(
    "in-game restart reset movesUsed to 0",
    async () => {
      const s = await readGameSnapshot(created.gameFrame);
      return s && s.phase === "playing" && Number(s.metrics.movesUsed ?? -1) === 0 ? s : null;
    },
    10_000,
    25,
  );
  await sleep(300);
  const entitiesAfterRestart = await readGameEntities(created.gameFrame);
  const gearAAfterRestart = entitiesAfterRestart.find((e) => e.objectId === "gear-a");
  const camAfterRestart = entitiesAfterRestart.find((e) => e.objectId === "main-camera");
  const inGameRestartVerified =
    restartedSnap.phase === "playing" &&
    Number(restartedSnap.metrics.movesUsed ?? -1) === 0 &&
    String(gearAAfterRestart?.props?.color ?? "").toLowerCase() === "#ef4444" &&
    Math.abs(Number(gearAAfterRestart?.props?.scale ?? 0) - 1.25) < 0.02 &&
    Math.abs(Number(camAfterRestart?.props?.zoom ?? 0) - 1.1) < 0.02;
  if (!inGameRestartVerified) failures.push("In-game restart failed to reset run or preserve live draft edits");

  // Try submitting with the pre-restart stale point selection -> MUST reject cleanly with zero writes!
  const revBeforeStale = (await readCreatorSessionState(win, created.snap)).documentRevision;
  await fillInputNative(win, "#composer-input", "把这个改成金色");
  await clickElementAndTimeReleaseNative(win, "#btn-composer-send");
  await sleep(250);
  const revAfterStale = (await readCreatorSessionState(win, created.snap)).documentRevision;
  const staleInputRemaining = (await win.webContents.executeJavaScript(
    `document.getElementById("composer-input")?.value ?? ""`,
  )) as string;
  const staleToast = await readToastText(win);
  const gearAColorAfterStale = String(
    (await readGameEntities(created.gameFrame)).find((e) => e.objectId === "gear-a")?.props?.color ?? "",
  ).toLowerCase();
  const staleSelectionRejected =
    revAfterStale === revBeforeStale &&
    staleInputRemaining === "把这个改成金色" &&
    gearAColorAfterStale === "#ef4444" &&
    (staleToast.includes("重新") || staleToast.includes("失效"));
  if (!staleSelectionRejected) {
    failures.push(
      `Stale pre-restart selection was not cleanly rejected (rev ${revBeforeStale}->${revAfterStale}, color=${gearAColorAfterStale}, toast=${staleToast})`,
    );
  }
  // Clean up the rejected stale attachment & composer draft
  await clickWorkbenchElementNative(win, "#composer-attachments-row .composer-att-remove");
  await clickWorkbenchElementNative(win, "#composer-input");
  await clearFocusedInputNative(win);

  // 6. Optional 30+ warm 2nd-sentence Point-to-Edit latency benchmark
  const warmEditSamples: WarmEditSampleRecord[] = [];
  if (params.runWarmBenchmark) {
    // Cycle exclusively through colors & scales distinct from the final reopen target
    // (#ef4444 / 1.25) so every sample is guaranteed to mutate state for any N >= 30.
    const warmPrompts = [
      "把这个改成天蓝色",
      "把这个尺寸调到 1.2",
      "把这个改成翠绿色",
      "把这个尺寸调到 1.3",
      "把这个改成金色",
      "把这个尺寸调到 1.15",
    ];
    const totalWarmRuns = Math.max(30, params.warmBenchmarkCount);
    // Warm-up run (not counted in measured samples)
    {
      const pre = await readCreatorSessionState(win, created.snap);
      await performRealPointEditSelection(win, created.gameFrame, "gear-a");
      await fillInputNative(win, "#composer-input", "把这个改成金色");
      await Promise.all([
        observer.waitForHostAck(pre.documentRevision + 1, 10_000),
        clickElementAndTimeReleaseNative(win, "#btn-composer-send"),
      ]);
      await waitForCondition(
        "warmup composer cleared",
        async () =>
          ((await win.webContents.executeJavaScript(
            `document.getElementById("composer-input")?.value === ""`,
          )) as boolean) || null,
        5_000,
        20,
      );
    }

    for (let i = 0; i < totalWarmRuns; i++) {
      // Finish the last 2 samples on exact final values (#ef4444 + scale 1.25) for reopen verification!
      const editPrompt =
        i === totalWarmRuns - 2
          ? "把这个改成红色"
          : i === totalWarmRuns - 1
            ? "把这个尺寸调到 1.25"
            : warmPrompts[i % warmPrompts.length]!;
      try {
        const pre = await readCreatorSessionState(win, created.snap);
        await performRealPointEditSelection(win, created.gameFrame, "gear-a");
        await fillInputNative(win, "#composer-input", editPrompt);
        const [acked, tWarmSubmit] = await Promise.all([
          observer.waitForHostAck(pre.documentRevision + 1, 10_000),
          clickElementAndTimeReleaseNative(win, "#btn-composer-send"),
        ]);
        const submitToHostAckMs = submitLatencyMs(tWarmSubmit, acked.completedAtPerfMs);
        await waitForCondition(
          `warm edit #${i + 1} composer cleared`,
          async () =>
            ((await win.webContents.executeJavaScript(
              `document.getElementById("composer-input")?.value === ""`,
            )) as boolean) || null,
          5_000,
          15,
        );
        warmEditSamples.push({
          sampleIndex: i + 1,
          prompt: editPrompt,
          entityId: "gear-a",
          ok: true,
          submitToHostAckMs,
          documentRevision: acked.appliedRevision,
          ...(acked.operationId ? { operationId: acked.operationId } : {}),
          renderBackend: created.renderBackend,
        });
      } catch (err) {
        warmEditSamples.push({
          sampleIndex: i + 1,
          prompt: editPrompt,
          entityId: "gear-a",
          ok: false,
          submitToHostAckMs: null,
          renderBackend: created.renderBackend,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 7. Post-switch / stale-epoch & forged-command late ACK rejection verification
  const sessionBeforeLateAck = await readCreatorSessionState(win, created.snap);
  const lateAckProbe = (await win.webContents.executeJavaScript(`(async () => {
    const active = ${JSON.stringify({
      projectId: created.snap.project.projectId,
      projectSessionId: created.snap.projectSessionId,
      activeEpoch: sessionBeforeLateAck.projectSessionEpoch,
      activeDocRev: sessionBeforeLateAck.documentRevision,
    })};
    const prev = ${JSON.stringify(params.previousPresetSession)};
    let crossSessionRejected = true;
    if (prev) {
      try {
        const res = await window.pressmakeDesktop.ackStageRevision({
          projectId: prev.projectId,
          projectSessionId: prev.projectSessionId,
          projectSessionEpoch: prev.projectSessionEpoch,
          appliedRevision: 1,
          ok: true,
          operationId: "late-ack-from-switched-project",
          entityId: "gear-a",
          appliedProps: { color: "#00ff00" },
          applyPolicy: "live",
        });
        crossSessionRejected = res?.accepted === false;
      } catch {
        crossSessionRejected = true;
      }
    }
    const staleEpochRes = await window.pressmakeDesktop.ackStageRevision({
      projectId: active.projectId,
      projectSessionId: active.projectSessionId,
      projectSessionEpoch: active.activeEpoch + 999,
      appliedRevision: active.activeDocRev,
      ok: true,
      operationId: "late-ack-stale-epoch",
      entityId: "gear-a",
      appliedProps: { color: "#00ff00" },
      applyPolicy: "live",
    });
    const forgedOpRes = await window.pressmakeDesktop.ackStageRevision({
      projectId: active.projectId,
      projectSessionId: active.projectSessionId,
      projectSessionEpoch: active.activeEpoch,
      appliedRevision: active.activeDocRev,
      ok: true,
      operationId: "forged-op-never-dispatched",
      entityId: "gear-a",
      appliedProps: { color: "#00ff00" },
      applyPolicy: "live",
    });
    return {
      crossSessionRejected,
      staleEpochRejected: staleEpochRes?.accepted === false && staleEpochRes?.reason === "STALE_EPOCH",
      forgedOpRejected: forgedOpRes?.accepted === false && forgedOpRes?.reason === "ACK_COMMAND_MISMATCH",
    };
  })()`)) as { crossSessionRejected: boolean; staleEpochRejected: boolean; forgedOpRejected: boolean };

  const sessionAfterLateAck = await readCreatorSessionState(win, created.snap);
  const postSwitchLateAckRejected =
    lateAckProbe.crossSessionRejected &&
    lateAckProbe.staleEpochRejected &&
    lateAckProbe.forgedOpRejected &&
    sessionAfterLateAck.documentRevision === sessionBeforeLateAck.documentRevision &&
    sessionAfterLateAck.activeRuntimeRevision === sessionBeforeLateAck.activeRuntimeRevision &&
    sessionAfterLateAck.lastStageAckRevision === sessionBeforeLateAck.lastStageAckRevision;
  if (!postSwitchLateAckRejected) {
    failures.push(`Late/forged ACK rejection failed: ${JSON.stringify(lateAckProbe)}`);
  }

  // Disarm zero-call audit window and verify strictly zero side calls during local edits!
  const zeroCallsRaw = observer.getZeroCallCounts();
  observer.disarmZeroCallAudit();
  const zeroCallAudit = summarizeZeroCallAudit(zeroCallsRaw);
  if (!zeroCallAudit.passed) {
    failures.push(`Non-zero side calls during local edits: ${JSON.stringify(zeroCallAudit)}`);
  }

  // Re-verify ledger still has strictly 1 v1 revision after all local point-edits
  const postEditLedger = inspectV1LedgerReadOnly(
    created.snap.workspaceDir,
    created.preview.artifactDigestHex,
  );
  if (postEditLedger.ledgerRevisionCount !== 1 || !postEditLedger.digestMatches) {
    failures.push(`Post-edit ledger check failed: ${postEditLedger.detail}`);
  }

  const finalSession = await readCreatorSessionState(win, created.snap);
  const persistedState: PersistedPresetJourneyState = {
    presetId,
    prompt,
    projectId: created.snap.project.projectId,
    projectName: created.snap.project.name,
    projectSessionId: created.snap.projectSessionId,
    projectSessionEpoch: finalSession.projectSessionEpoch,
    workspaceDir: created.snap.workspaceDir,
    v1ArtifactDigestHex: created.preview.artifactDigestHex,
    expectedDocumentRevision: finalSession.documentRevision,
    expectedGearAColor: "#ef4444",
    expectedGearAScale: 1.25,
    expectedCameraZoom: 1.1,
    expectedGearBColor: baseGearBColor,
  };

  const verification: JourneyPresetVerification = {
    presetId,
    prompt,
    projectId: created.snap.project.projectId,
    projectSessionId: created.snap.projectSessionId,
    workspaceDir: created.snap.workspaceDir,
    v1Revision: postEditLedger.v1Revision,
    ledgerRevisionCount: postEditLedger.ledgerRevisionCount,
    v1ArtifactDigestHex: created.preview.artifactDigestHex,
    seed: created.preview.seed,
    sceneId: created.preview.sceneId,
    bridgeMode: "connected",
    frameReady: true,
    dualViewportMandatoryGatesPassed: created.ledgerAudit.dualViewportMandatoryGatesPassed,
    playStartVerified: created.playStartVerified,
    gearInputChangedState: created.gearInputChangedState,
    pointEdits,
    undoVerified,
    redoVerified,
    inGameRestartVerified,
    staleSelectionRejected,
    postSwitchLateAckRejected,
    reopenVerification: null,
    zeroCallAudit,
    passed: failures.length === 0,
    failures,
  };

  const createSample: CreateFlowSampleRecord = {
    sampleIndex: presetId === "puzzle-box" ? 1 : 2,
    presetId,
    prompt,
    ok: created.ledgerAudit.digestMatches && created.ledgerAudit.ledgerRevisionCount === 1 &&
      created.ledgerAudit.dualViewportMandatoryGatesPassed && created.playStartVerified && created.gearInputChangedState,
    submitToPlanningMs: created.submitToPlanningMs,
    submitToHostSealedV1Ms: created.submitToHostSealedV1Ms,
    submitToFirstFrameMs: created.submitToFirstFrameMs,
    submitToFirstEffectiveInputMs: created.submitToFirstEffectiveInputMs,
    renderBackend: created.renderBackend,
  };

  return {
    verification,
    persistedState,
    createSample,
    warmEditSamples,
    renderBackend: created.renderBackend,
  };
}

async function holdIframeElementUntil(
  win: BrowserWindow,
  gameFrame: WebFrameMain,
  selector: string,
  predicate: () => Promise<boolean>,
  timeoutMs = 10_000,
): Promise<boolean> {
  const stageRect = await getStageFrameRectCss(win);
  const local = await waitForCondition(
    `visible iframe element ${selector}`,
    async () => {
      return (await gameFrame.executeJavaScript(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.hidden || el.disabled) return null;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return null;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`)) as { x: number; y: number } | null;
    },
    10_000,
    25,
  );
  await ensureCdpAttached(win);
  const zoom = win.webContents.getZoomFactor();
  const x = Math.round((stageRect.left + stageRect.borderLeft + local.x) * zoom);
  const y = Math.round((stageRect.top + stageRect.borderTop + local.y) * zoom);
  await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await sleep(10);
  await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  try {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (await predicate()) return true;
      await sleep(30);
    }
    return false;
  } finally {
    await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
  }
}

async function driveHarborDeliveryWithNativeKeys(
  win: BrowserWindow,
  gameFrame: WebFrameMain,
  timeoutMs = 35_000,
): Promise<{ buoysPassed: number; delivered: boolean }> {
  const waypoints = [
    { x: -12, z: 0, maxSpeed: 8.5, radius: 2.4 },
    { x: -11.5, z: -13, maxSpeed: 5.2, radius: 2.4 },
    { x: 5.2, z: -13, maxSpeed: 7.2, radius: 2.4 },
    { x: 14.8, z: -4.0, maxSpeed: 3.0, radius: 3.0 },
  ];
  await clickIframeElementNative(win, gameFrame, "canvas");
  await waitForCondition("Harbor Stage keyboard focus", async () =>
    (await gameFrame.executeJavaScript("document.hasFocus()")) as boolean,
  );
  const keyCodes = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 } as const;
  type ArrowKey = keyof typeof keyCodes;
  const held = new Set<ArrowKey>();
  const setKey = async (code: ArrowKey, down: boolean): Promise<void> => {
    if (held.has(code) === down) return;
    // CDP routes trusted keyboard input to the focused cross-origin iframe
    // even when the smoke window was shown inactive by the native runner.
    await win.webContents.debugger.sendCommand("Input.dispatchKeyEvent", {
      type: down ? "rawKeyDown" : "keyUp",
      key: code,
      code,
      windowsVirtualKeyCode: keyCodes[code],
      nativeVirtualKeyCode: keyCodes[code],
    });
    if (down) held.add(code);
    else held.delete(code);
  };

  let wpIdx = 0;
  const deadline = performance.now() + timeoutMs;
  try {
    while (performance.now() < deadline) {
      const snap = await readGameSnapshot(gameFrame);
      if (!snap) break;
      const buoys = Number(snap.metrics.buoysPassed ?? 0);
      const delivered = Boolean(snap.metrics.delivered);
      if (delivered || snap.phase === "cleared") {
        return { buoysPassed: buoys, delivered: true };
      }
      if (buoys >= 1 && wpIdx < 1) wpIdx = 1;
      if (buoys >= 2 && wpIdx < 3) wpIdx = 3;

      const x = Number(snap.metrics.boatX ?? -12);
      const z = Number(snap.metrics.boatZ ?? 14);
      const heading = Number(snap.metrics.boatHeading ?? 0);
      const speed = Number(snap.metrics.speed ?? 0);
      const target = waypoints[Math.min(wpIdx, waypoints.length - 1)]!;
      const dx = target.x - x;
      const dz = target.z - z;
      const dist = Math.hypot(dx, dz);
      if (wpIdx === 1 && dist < target.radius) {
        wpIdx = 2;
      }

      const desiredHeading = Math.atan2(dx, -dz);
      let angleErr = desiredHeading - heading;
      while (angleErr > Math.PI) angleErr -= Math.PI * 2;
      while (angleErr < -Math.PI) angleErr += Math.PI * 2;

      const wantLeft = angleErr < -0.14;
      const wantRight = angleErr > 0.14;
      const isDockApproach = wpIdx === 3 && dist < 6.0;
      const speedCap = isDockApproach ? 2.4 : Math.abs(angleErr) > 0.65 ? 3.5 : target.maxSpeed;
      const wantBrake = speed > speedCap + 0.6;
      const wantThrottle = !wantBrake && speed < speedCap;

      await setKey("ArrowLeft", wantLeft);
      await setKey("ArrowRight", wantRight);
      await setKey("ArrowDown", wantBrake);
      await setKey("ArrowUp", wantThrottle);
      await sleep(50);
    }
    const finalSnap = await readGameSnapshot(gameFrame);
    return {
      buoysPassed: Number(finalSnap?.metrics.buoysPassed ?? 0),
      delivered: Boolean(finalSnap?.metrics.delivered),
    };
  } finally {
    await Promise.allSettled([...held].map((code) => setKey(code, false)));
  }
}

async function executeHarborCreateAndStart(params: {
  readonly win: BrowserWindow;
  readonly observer: HostObservationBridge;
  readonly outboundGuard: NoviceOfflineGuard;
  readonly prompt: string;
}): Promise<{
  readonly snap: ProjectSnapshotView;
  readonly preview: PreviewInfoView;
  readonly gameFrame: WebFrameMain;
  readonly renderBackend: RenderBackendInfo;
  readonly ledgerAudit: ReturnType<typeof inspectV1LedgerReadOnly>;
  readonly submitToPlanningMs: number;
  readonly submitToHostSealedV1Ms: number;
  readonly submitToFirstFrameMs: number;
  readonly submitToFirstEffectiveInputMs: number;
  readonly playStartVerified: boolean;
  readonly launchInputChangedState: boolean;
}> {
  const { win, observer, outboundGuard, prompt } = params;
  await waitForWelcomeInteractive(win, false);
  await fillInputNative(win, "#inp-welcome-hero-idea", prompt);
  observer.resetPlanningTimestamp();

  console.log(`[novice-journey] Submitting harbor welcome prompt: ${prompt}`);
  const tSubmit = await clickElementAndTimeReleaseNative(win, "#btn-welcome-hero-create", () => outboundGuard.markSubmitted());
  const planCompletedPerfMs = await waitForCondition(
    "harbor planFastFirstPlayable completion",
    async () => observer.getLastPlanCompletedPerfMs(),
    15_000,
    10,
  );
  const submitToPlanningMs = submitLatencyMs(tSubmit, planCompletedPerfMs);

  const mounted = await waitForCondition(
    "harbor sealed v1 mounted with connected bridge",
    async () => {
      const wb = await readWorkbenchState(win);
      const preview = wb.currentPreview;
      if (!preview || preview.revision !== 1 || preview.isPrebuiltSample || preview.isDraft || wb.bridgeMode !== "connected") {
        return null;
      }
      const snap = await readProjectSnapshot(win);
      if (!snap || snap.pointers.previewRev !== 1 || preview.projectSessionId !== snap.projectSessionId) return null;
      const frame = findGameFrame(win, preview.origin);
      if (!frame) return null;
      const ready = (await frame.executeJavaScript(`(async () => {
        const canvas = document.querySelector("canvas");
        if (!canvas || canvas.width <= 0 || canvas.height <= 0) return false;
        const snap = window.__PRESSMAKE__?.getSnapshot?.();
        if (!snap || !window.__PRESSMAKE__?.isReady?.()) return false;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return true;
      })()`)) as boolean;
      if (!ready) return null;
      return { snap, preview, gameFrame: frame };
    },
    180_000,
    40,
  );
  const submitToFirstFrameMs = submitLatencyMs(tSubmit, performance.now());
  const v1SealedPerfMs = observer.getLastV1SealedPerfMs();
  if (v1SealedPerfMs === null) throw new Error("Harbor sealed v1 is missing its Host commit observation");
  const submitToHostSealedV1Ms = submitLatencyMs(tSubmit, v1SealedPerfMs);

  await clickIframeElementNative(win, mounted.gameFrame, "#btn-start");
  const playingSnap = await waitForCondition(
    "harbor game phase === playing",
    async () => {
      const s = await readGameSnapshot(mounted.gameFrame);
      return s && s.phase === "playing" ? s : null;
    },
    10_000,
    25,
  );

  const launchInputChangedState = await holdIframeElementUntil(
    win,
    mounted.gameFrame,
    "#btn-throttle",
    async () => {
      const s = await readGameSnapshot(mounted.gameFrame);
      return Boolean(s && s.metrics.departedBerth === true);
    },
    10_000,
  );
  const submitToFirstEffectiveInputMs = submitLatencyMs(tSubmit, performance.now());
  const ledgerAudit = inspectV1LedgerReadOnly(mounted.snap.workspaceDir, mounted.preview.artifactDigestHex);
  const renderBackend = await probeRenderBackend(win, mounted.gameFrame);

  return {
    snap: mounted.snap,
    preview: mounted.preview,
    gameFrame: mounted.gameFrame,
    renderBackend,
    ledgerAudit,
    submitToPlanningMs,
    submitToHostSealedV1Ms,
    submitToFirstFrameMs,
    submitToFirstEffectiveInputMs,
    playStartVerified: playingSnap.phase === "playing",
    launchInputChangedState,
  };
}

async function runHarborFullJourney(params: {
  readonly win: BrowserWindow;
  readonly observer: HostObservationBridge;
  readonly outboundGuard: NoviceOfflineGuard;
  readonly warmBenchmarkCount: number;
  readonly previousPresetSession: {
    readonly projectId: string;
    readonly projectSessionId: string;
    readonly projectSessionEpoch: number;
  } | null;
}): Promise<{
  readonly verification: JourneyPresetVerification;
  readonly persistedState: PersistedHarborJourneyState;
  readonly createSample: CreateFlowSampleRecord;
  readonly warmEditSamples: WarmEditSampleRecord[];
  readonly renderBackend: RenderBackendInfo;
}> {
  const { win, observer, outboundGuard } = params;
  const prompt = NOVICE_HARBOR_PROMPT;
  const failures: string[] = [];

  const created = await executeHarborCreateAndStart({ win, observer, outboundGuard, prompt });
  if (!created.ledgerAudit.digestMatches || created.ledgerAudit.ledgerRevisionCount !== 1) {
    failures.push(`Ledger v1 check failed: ${created.ledgerAudit.detail}`);
  }
  if (!created.ledgerAudit.dualViewportMandatoryGatesPassed) {
    failures.push(`Dual-viewport mandatory gates check failed: ${created.ledgerAudit.detail}`);
  }
  if (!created.launchInputChangedState) {
    failures.push("Harbor throttle input did not move boat out of start berth");
  }

  // Steer through both buoy gates and deliver to dock with real native keyboard inputs
  const deliveryRun = await driveHarborDeliveryWithNativeKeys(win, created.gameFrame, 35_000);
  const buoysPassedVerified = deliveryRun.buoysPassed >= 2;
  const deliveryVerified = deliveryRun.delivered;
  if (!buoysPassedVerified) failures.push(`Harbor delivery passed only ${deliveryRun.buoysPassed}/2 buoys`);
  if (!deliveryVerified) failures.push("Harbor boat did not complete dock delivery");

  // Restart to stationary start berth for deterministic point-to-edit verification
  await clickWorkbenchElementNative(win, "#btn-stage-restart");
  await waitForCondition(
    "harbor restarted at stationary berth",
    async () => {
      const s = await readGameSnapshot(created.gameFrame);
      return s && s.phase === "playing" && Number(s.metrics.buoysPassed ?? -1) === 0 && Number(s.metrics.speed ?? 1) === 0 ? s : null;
    },
    10_000,
    25,
  );
  await sleep(350);

  const baseEntities = await readGameEntities(created.gameFrame);
  const baseBoat = baseEntities.find((e) => e.objectId === "boat-hull");
  const baseBuoy1 = baseEntities.find((e) => e.objectId === "buoy-gate-1");
  const baseBuoy1Color = String(baseBuoy1?.props?.color ?? "#f59e0b");
  if (!baseBoat?.screenBounds) {
    throw new Error("Missing projected screenBounds for boat-hull in harbor-delivery");
  }

  observer.armZeroCallAudit();
  const pointEdits: PointEditCheckResult[] = [];
  const submitHarborPointEdit = async (spec: {
    readonly kind: "color" | "camera_distance";
    readonly editPrompt: string;
    readonly targetEntityId: string;
    readonly expectedPropKey: string;
    readonly expectedValue: string | number;
  }): Promise<void> => {
    const beforeSession = await readCreatorSessionState(win, created.snap);
    const beforeEntities = await readGameEntities(created.gameFrame);
    const beforeBoatBounds = beforeEntities.find((e) => e.objectId === "boat-hull")?.screenBounds ?? baseBoat.screenBounds!;
    const beforeBitmap = await captureStagePixels(win, created.gameFrame);
    const beforeConfirmations = await countStageEditConfirmations(win);

    await performRealPointEditSelection(win, created.gameFrame, "boat-hull");
    await fillInputNative(win, "#composer-input", spec.editPrompt);

    const [acked, tEditSubmit] = await Promise.all([
      observer.waitForHostAck(beforeSession.documentRevision + 1, 10_000),
      clickElementAndTimeReleaseNative(win, "#btn-composer-send"),
    ]);
    const latencyMs = submitLatencyMs(tEditSubmit, acked.completedAtPerfMs);

    const visibleFeedbackVerified = await waitForCondition(
      `harbor visible feedback for ${spec.editPrompt}`,
      async () => {
        const inputVal = (await win.webContents.executeJavaScript(
          `document.getElementById("composer-input")?.value ?? ""`,
        )) as string;
        return inputVal === "" && await countStageEditConfirmations(win) > beforeConfirmations;
      },
      8_000,
      25,
    );
    await waitTwoGameFrames(created.gameFrame);

    const afterBitmap = await captureStagePixels(win, created.gameFrame);
    const afterEntities = await readGameEntities(created.gameFrame);
    const targetEnt = afterEntities.find((e) => e.objectId === spec.targetEntityId);
    const siblingBuoy1 = afterEntities.find((e) => e.objectId === "buoy-gate-1");
    const observedValue = (targetEnt?.props?.[spec.expectedPropKey] ?? null) as string | number | null;
    const valueMatches =
      typeof spec.expectedValue === "number"
        ? typeof observedValue === "number" && Math.abs(observedValue - spec.expectedValue) < 0.05
        : String(observedValue ?? "").toLowerCase() === spec.expectedValue.toLowerCase();
    const siblingUntouched =
      String(siblingBuoy1?.props?.color ?? "").toLowerCase() === baseBuoy1Color.toLowerCase();

    let pixelDeltaVerified = false;
    let pixelDetail = "";
    if (spec.kind === "color") {
      const beforeRgb = sampleRegionRgbStats(beforeBitmap, beforeBoatBounds);
      const afterRgb = sampleRegionRgbStats(afterBitmap, beforeBoatBounds);
      const boatDiff = computeRegionDiffRatio(beforeBitmap, afterBitmap, beforeBoatBounds);
      pixelDeltaVerified = boatDiff >= 0.04 && afterRgb.meanB > beforeRgb.meanB + 12;
      pixelDetail = `boatDiff=${boatDiff}, B ${beforeRgb.meanB}->${afterRgb.meanB}`;
    } else {
      const viewportDiff = computeRegionDiffRatio(beforeBitmap, afterBitmap, { x: 0.05, y: 0.14, w: 0.9, h: 0.72 });
      pixelDeltaVerified = viewportDiff >= 0.05;
      pixelDetail = `cameraViewportDiff=${viewportDiff}`;
    }

    const hostAckConfirmed =
      acked.snapshot.lastStageAckRevision === acked.snapshot.documentRevision &&
      acked.snapshot.activeRuntimeRevision === acked.snapshot.documentRevision &&
      acked.appliedRevision === acked.snapshot.documentRevision;

    if (!valueMatches) failures.push(`Harbor point-edit ${spec.kind} value mismatch: expected ${spec.expectedValue}, got ${String(observedValue)}`);
    if (!hostAckConfirmed) failures.push(`Harbor point-edit ${spec.kind} Host ACK not confirmed`);
    if (!pixelDeltaVerified) failures.push(`Harbor point-edit ${spec.kind} pixel delta failed (${pixelDetail})`);
    if (!siblingUntouched) failures.push(`Harbor point-edit ${spec.kind} mutated sibling buoy-gate-1`);
    if (!visibleFeedbackVerified) failures.push(`Harbor point-edit ${spec.kind} missing visible feedback`);

    pointEdits.push({
      kind: spec.kind,
      prompt: spec.editPrompt,
      targetEntityId: spec.targetEntityId,
      expectedValue: spec.expectedValue,
      observedValue,
      operationId: acked.operationId,
      documentRevision: acked.appliedRevision,
      hostAckConfirmed,
      pixelDeltaVerified,
      siblingUntouched,
      visibleFeedbackVerified,
      latencyMs,
      detail: pixelDetail,
    });
  };

  // 1. Hull color edit ("把这个改成蓝色")
  await submitHarborPointEdit({
    kind: "color",
    editPrompt: "把这个改成蓝色",
    targetEntityId: "boat-hull",
    expectedPropKey: "color",
    expectedValue: "#3b82f6",
  });

  // 2. Main camera chaseDistance edit ("把镜头拉远一点" -> 9.5 + 1.5 = 11.0)
  await submitHarborPointEdit({
    kind: "camera_distance",
    editPrompt: "把镜头拉远一点",
    targetEntityId: "main-camera",
    expectedPropKey: "chaseDistance",
    expectedValue: 11,
  });

  // 3. Native Undo & Redo
  const modKey: "meta" | "control" = process.platform === "darwin" ? "meta" : "control";
  const beforeUndoSession = await readCreatorSessionState(win, created.snap);
  await clickWorkbenchElementNative(win, '#stage-tabs .tab[data-tab="game"]');
  const [undoAck] = await Promise.all([
    observer.waitForHostAck(beforeUndoSession.documentRevision + 1, 8_000),
    sendKeyNative(win, "z", [modKey]),
  ]);
  await waitTwoGameFrames(created.gameFrame);
  const afterUndoCam = (await readGameEntities(created.gameFrame)).find((e) => e.objectId === "main-camera");
  const undoVerified =
    Math.abs(Number(afterUndoCam?.props?.chaseDistance ?? 0) - 9.5) < 0.05 &&
    undoAck.snapshot.activeRuntimeRevision === undoAck.snapshot.documentRevision;
  if (!undoVerified) failures.push(`Harbor undo did not revert chaseDistance to 9.5 (got ${String(afterUndoCam?.props?.chaseDistance)})`);

  const [redoAck] = await Promise.all([
    observer.waitForHostAck(undoAck.snapshot.documentRevision + 1, 8_000),
    sendKeyNative(win, "z", [modKey, "shift"]),
  ]);
  await waitTwoGameFrames(created.gameFrame);
  const afterRedoCam = (await readGameEntities(created.gameFrame)).find((e) => e.objectId === "main-camera");
  const redoVerified =
    Math.abs(Number(afterRedoCam?.props?.chaseDistance ?? 0) - 11) < 0.05 &&
    redoAck.snapshot.activeRuntimeRevision === redoAck.snapshot.documentRevision;
  if (!redoVerified) failures.push(`Harbor redo did not restore chaseDistance to 11 (got ${String(afterRedoCam?.props?.chaseDistance)})`);

  // 4. In-game restart preserves boat color & chaseDistance AND rejects stale selection
  await performRealPointEditSelection(win, created.gameFrame, "boat-hull");
  await clickWorkbenchElementNative(win, "#btn-stage-restart");
  const restartedSnap = await waitForCondition(
    "harbor restart reset buoysPassed to 0",
    async () => {
      const s = await readGameSnapshot(created.gameFrame);
      return s && s.phase === "playing" && Number(s.metrics.buoysPassed ?? -1) === 0 ? s : null;
    },
    10_000,
    25,
  );
  await sleep(300);
  const entitiesAfterRestart = await readGameEntities(created.gameFrame);
  const boatAfterRestart = entitiesAfterRestart.find((e) => e.objectId === "boat-hull");
  const camAfterRestart = entitiesAfterRestart.find((e) => e.objectId === "main-camera");
  const inGameRestartVerified =
    restartedSnap.phase === "playing" &&
    String(boatAfterRestart?.props?.color ?? "").toLowerCase() === "#3b82f6" &&
    Math.abs(Number(camAfterRestart?.props?.chaseDistance ?? 0) - 11) < 0.05;
  if (!inGameRestartVerified) failures.push("Harbor in-game restart failed to preserve live draft edits");

  const revBeforeStale = (await readCreatorSessionState(win, created.snap)).documentRevision;
  await fillInputNative(win, "#composer-input", "把这个改成金色");
  await clickElementAndTimeReleaseNative(win, "#btn-composer-send");
  await sleep(250);
  const revAfterStale = (await readCreatorSessionState(win, created.snap)).documentRevision;
  const staleToast = await readToastText(win);
  const staleSelectionRejected =
    revAfterStale === revBeforeStale &&
    (staleToast.includes("重新") || staleToast.includes("失效"));
  if (!staleSelectionRejected) failures.push("Harbor stale pre-restart selection was not cleanly rejected");
  await clickWorkbenchElementNative(win, "#composer-attachments-row .composer-att-remove");
  await clickWorkbenchElementNative(win, "#composer-input");
  await clearFocusedInputNative(win);

  // 5. 30+ Warm point-to-edit samples on boat-hull (ending on "#3b82f6" for reopen check!)
  const warmEditSamples: WarmEditSampleRecord[] = [];
  const totalWarmRuns = Math.max(30, params.warmBenchmarkCount);
  const warmPrompts = ["把这个改成翠绿色", "把这个改成金色", "把这个改成橙色", "把这个改成紫色"];
  for (let i = 0; i < totalWarmRuns; i += 1) {
    const editPrompt = i === totalWarmRuns - 1 ? "把这个改成蓝色" : warmPrompts[i % warmPrompts.length]!;
    try {
      const pre = await readCreatorSessionState(win, created.snap);
      await performRealPointEditSelection(win, created.gameFrame, "boat-hull");
      await fillInputNative(win, "#composer-input", editPrompt);
      const [acked, tWarmSubmit] = await Promise.all([
        observer.waitForHostAck(pre.documentRevision + 1, 10_000),
        clickElementAndTimeReleaseNative(win, "#btn-composer-send"),
      ]);
      const submitToHostAckMs = submitLatencyMs(tWarmSubmit, acked.completedAtPerfMs);
      await waitForCondition(
        `harbor warm edit #${i + 1} cleared`,
        async () => ((await win.webContents.executeJavaScript(`document.getElementById("composer-input")?.value === ""`)) as boolean) || null,
        5_000,
        15,
      );
      warmEditSamples.push({
        sampleIndex: i + 1,
        prompt: editPrompt,
        entityId: "boat-hull",
        ok: true,
        submitToHostAckMs,
        documentRevision: acked.appliedRevision,
        ...(acked.operationId ? { operationId: acked.operationId } : {}),
        renderBackend: created.renderBackend,
      });
    } catch (err) {
      warmEditSamples.push({
        sampleIndex: i + 1,
        prompt: editPrompt,
        entityId: "boat-hull",
        ok: false,
        submitToHostAckMs: null,
        renderBackend: created.renderBackend,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 6. Late/forged ACK guard + Zero-call audit + Ledger v1 invariant
  const sessionBeforeLateAck = await readCreatorSessionState(win, created.snap);
  const lateAckProbe = (await win.webContents.executeJavaScript(`(async () => {
    const active = ${JSON.stringify({
      projectId: created.snap.project.projectId,
      projectSessionId: created.snap.projectSessionId,
      activeEpoch: sessionBeforeLateAck.projectSessionEpoch,
      activeDocRev: sessionBeforeLateAck.documentRevision,
    })};
    const prev = ${JSON.stringify(params.previousPresetSession)};
    let crossSessionRejected = true;
    if (prev) {
      try {
        const res = await window.pressmakeDesktop.ackStageRevision({
          projectId: prev.projectId,
          projectSessionId: prev.projectSessionId,
          projectSessionEpoch: prev.projectSessionEpoch,
          appliedRevision: 1,
          ok: true,
          operationId: "late-ack-from-switched-project-harbor",
          entityId: "boat-hull",
          appliedProps: { color: "#00ff00" },
          applyPolicy: "live",
        });
        crossSessionRejected = res?.accepted === false;
      } catch {
        crossSessionRejected = true;
      }
    }
    const staleEpochRes = await window.pressmakeDesktop.ackStageRevision({
      projectId: active.projectId,
      projectSessionId: active.projectSessionId,
      projectSessionEpoch: active.activeEpoch + 999,
      appliedRevision: active.activeDocRev,
      ok: true,
      operationId: "late-ack-stale-epoch-harbor",
      entityId: "boat-hull",
      appliedProps: { color: "#00ff00" },
      applyPolicy: "live",
    });
    return {
      crossSessionRejected,
      staleEpochRejected: staleEpochRes?.accepted === false && staleEpochRes?.reason === "STALE_EPOCH",
    };
  })()`)) as { crossSessionRejected: boolean; staleEpochRejected: boolean };
  const postSwitchLateAckRejected = lateAckProbe.crossSessionRejected && lateAckProbe.staleEpochRejected;
  if (!postSwitchLateAckRejected) failures.push("Harbor late/stale ACK rejection failed");

  const zeroCallsRaw = observer.getZeroCallCounts();
  observer.disarmZeroCallAudit();
  const zeroCallAudit = summarizeZeroCallAudit(zeroCallsRaw);
  if (!zeroCallAudit.passed) failures.push(`Harbor non-zero side calls: ${JSON.stringify(zeroCallAudit)}`);

  const postEditLedger = inspectV1LedgerReadOnly(created.snap.workspaceDir, created.preview.artifactDigestHex);
  if (postEditLedger.ledgerRevisionCount !== 1 || !postEditLedger.digestMatches) {
    failures.push(`Harbor post-edit ledger check failed: ${postEditLedger.detail}`);
  }

  const finalSession = await readCreatorSessionState(win, created.snap);
  const persistedState: PersistedHarborJourneyState = {
    presetId: "harbor-delivery",
    prompt,
    projectId: created.snap.project.projectId,
    projectName: created.snap.project.name,
    projectSessionId: created.snap.projectSessionId,
    projectSessionEpoch: finalSession.projectSessionEpoch,
    workspaceDir: created.snap.workspaceDir,
    v1ArtifactDigestHex: created.preview.artifactDigestHex,
    expectedDocumentRevision: finalSession.documentRevision,
    expectedBoatColor: "#3b82f6",
    expectedChaseDistance: 11,
    expectedBuoy1Color: baseBuoy1Color,
  };

  const verification: JourneyPresetVerification = {
    presetId: "harbor-delivery",
    skeletonId: "harbor-post-pilot",
    prompt,
    projectId: created.snap.project.projectId,
    projectSessionId: created.snap.projectSessionId,
    workspaceDir: created.snap.workspaceDir,
    v1Revision: postEditLedger.v1Revision,
    ledgerRevisionCount: postEditLedger.ledgerRevisionCount,
    v1ArtifactDigestHex: created.preview.artifactDigestHex,
    seed: created.preview.seed,
    sceneId: created.preview.sceneId,
    bridgeMode: "connected",
    frameReady: true,
    dualViewportMandatoryGatesPassed: created.ledgerAudit.dualViewportMandatoryGatesPassed,
    playStartVerified: created.playStartVerified,
    gearInputChangedState: created.launchInputChangedState,
    buoysPassedVerified,
    deliveryVerified,
    pointEdits,
    undoVerified,
    redoVerified,
    inGameRestartVerified,
    staleSelectionRejected,
    postSwitchLateAckRejected,
    reopenVerification: null,
    zeroCallAudit,
    passed: failures.length === 0,
    failures,
  };

  const createSample: CreateFlowSampleRecord = {
    sampleIndex: 1,
    presetId: "harbor-delivery",
    prompt,
    ok:
      created.ledgerAudit.digestMatches &&
      created.ledgerAudit.ledgerRevisionCount === 1 &&
      created.ledgerAudit.dualViewportMandatoryGatesPassed &&
      created.playStartVerified &&
      created.launchInputChangedState,
    submitToPlanningMs: created.submitToPlanningMs,
    submitToHostSealedV1Ms: created.submitToHostSealedV1Ms,
    submitToFirstFrameMs: created.submitToFirstFrameMs,
    submitToFirstEffectiveInputMs: created.submitToFirstEffectiveInputMs,
    renderBackend: created.renderBackend,
  };

  return {
    verification,
    persistedState,
    createSample,
    warmEditSamples,
    renderBackend: created.renderBackend,
  };
}

async function runReopenPhase(params: NoviceJourneySmokeParams): Promise<Record<string, unknown>> {
  const statePath = process.env.PRESSMAKE_NOVICE_STATE_PATH;
  if (!statePath) {
    throw new Error("PRESSMAKE_NOVICE_STATE_PATH is required for reopen phase");
  }
  const persisted = JSON.parse(await readFile(statePath, "utf8")) as PersistedJourneyStateFile;
  await ensureCapturableWindow(params.win);
  await waitForWelcomeInteractive(params.win, false);

  const reopenByPreset: Record<string, ReopenVerificationResult> = {};
  let renderBackend: RenderBackendInfo = await probeRenderBackend(params.win);

  for (let idx = 0; idx < persisted.presets.length; idx++) {
    const saved = persisted.presets[idx]!;
    if (idx > 0) {
      await clickWorkbenchElementNative(params.win, "#btn-rail-home");
      await waitForWelcomeInteractive(params.win, false);
    }

    // Wait for Recent Projects list on Welcome page to contain this saved project
    const recentBtnCenter = await waitForCondition(
      `recent project button for ${saved.projectName}`,
      async () => {
        return (await params.win.webContents.executeJavaScript(`(() => {
          const items = Array.from(document.querySelectorAll("#welcome-recents-list .welcome-recent-item"));
          const match = items.find((btn) => {
            if (btn.dataset.projectId && btn.dataset.projectId === ${JSON.stringify(saved.projectId)}) return true;
            const name = btn.querySelector(".welcome-recent-name")?.textContent?.trim();
            return name === ${JSON.stringify(saved.projectName)};
          });
          if (!match) return null;
          match.scrollIntoView({ block: "center", inline: "center" });
          const r = match.getBoundingClientRect();
          if (r.width < 10 || r.height < 10) return null;
          const x = r.left + r.width / 2;
          const y = r.top + r.height / 2;
          const hit = document.elementFromPoint(x, y)?.closest(".welcome-recent-item");
          if (hit !== match) return null;
          return { x, y };
        })()`)) as { x: number; y: number } | null;
      },
      15_000,
      40,
    );

    params.outboundGuard.markSubmitted();
    await clickViewportCss(params.win, recentBtnCenter.x, recentBtnCenter.y);

    // Wait for project opened, Stage mounted, bridge connected, AND draft replayed + ACKed in the new session!
    const reopened = await waitForCondition(
      `reopened ${saved.presetId} mounted and draft replayed`,
      async () => {
        const wb = await readWorkbenchState(params.win);
        if (!wb.currentPreview || wb.currentPreview.revision !== 1 || wb.bridgeMode !== "connected") return null;
        const snap = await readProjectSnapshot(params.win);
        if (
          !snap ||
          snap.project.projectId !== saved.projectId ||
          wb.currentPreview.projectSessionId !== snap.projectSessionId
        ) {
          return null;
        }
        const cs = await readCreatorSessionState(params.win, snap);
        if (
          cs.documentRevision < saved.expectedDocumentRevision ||
          cs.activeRuntimeRevision !== cs.documentRevision ||
          cs.lastStageAckRevision !== cs.documentRevision
        ) {
          return null;
        }
        const frame = findGameFrame(params.win, wb.currentPreview.origin);
        if (!frame) return null;
        const entities = await readGameEntities(frame);
        const gearA = entities.find((e) => e.objectId === "gear-a");
        if (!gearA?.screenBounds) return null;
        return { snap, preview: wb.currentPreview, cs, frame, entities };
      },
      30_000,
      50,
    );

    await waitTwoGameFrames(reopened.frame);
    await sleep(250);
    renderBackend = await probeRenderBackend(params.win, reopened.frame);

    const ledgerAudit = inspectV1LedgerReadOnly(
      reopened.snap.workspaceDir,
      reopened.preview.artifactDigestHex,
    );

    const entities = await readGameEntities(reopened.frame);
    const gearA = entities.find((e) => e.objectId === "gear-a");
    const gearB = entities.find((e) => e.objectId === "gear-b");
    const cam = entities.find((e) => e.objectId === "main-camera");
    const editedPropsPreserved =
      String(gearA?.props?.color ?? "").toLowerCase() === saved.expectedGearAColor.toLowerCase() &&
      Math.abs(Number(gearA?.props?.scale ?? 0) - saved.expectedGearAScale) < 0.02 &&
      Math.abs(Number(cam?.props?.zoom ?? 0) - saved.expectedCameraZoom) < 0.02 &&
      String(gearB?.props?.color ?? "").toLowerCase() === saved.expectedGearBColor.toLowerCase() &&
      Math.abs(Number(gearB?.props?.scale ?? 1) - 1) < 0.01;

    // Start the reopened game first so the title-menu overlay dismisses and the live 3D gears are unobstructed
    await clickIframeElementNative(params.win, reopened.frame, "#btn-start");
    await waitForCondition(
      `reopened ${saved.presetId} phase === playing`,
      async () => {
        const s = await readGameSnapshot(reopened.frame);
        return s?.phase === "playing" ? s : null;
      },
      10_000,
      25,
    );
    await waitTwoGameFrames(reopened.frame);
    await sleep(150);

    // Verify actual rendered pixels over gear-a reflect the replayed red edit
    const playingEntities = await readGameEntities(reopened.frame);
    const playingGearA = playingEntities.find((e) => e.objectId === "gear-a");
    const captured = await captureStagePixels(params.win, reopened.frame);
    const gearARgb = playingGearA?.screenBounds
      ? sampleRegionRgbStats(captured, playingGearA.screenBounds)
      : { meanR: 0, meanG: 0, meanB: 0, redMinusGreen: 0, pixelCount: 0 };
    const renderedPixelsVerified = gearARgb.meanR > gearARgb.meanG + 25;

    // Verify reopened game remains playable via native Gear A input
    await clickIframeElementNative(params.win, reopened.frame, "#btn-gear-a");
    const playableAfter = await waitForCondition(
      `reopened ${saved.presetId} gear input movesUsed >= 1`,
      async () => {
        const s = await readGameSnapshot(reopened.frame);
        return s && Number(s.metrics.movesUsed ?? 0) >= 1 ? s : null;
      },
      10_000,
      25,
    );

    const sameV1Digest =
      reopened.preview.artifactDigestHex.toLowerCase() === saved.v1ArtifactDigestHex.toLowerCase() &&
      ledgerAudit.digestMatches;

    reopenByPreset[saved.presetId] = {
      relaunchedProcess: true,
      reopenedFromRecentProjects: true,
      previousProjectSessionId: saved.projectSessionId,
      reopenedProjectSessionId: reopened.snap.projectSessionId,
      newSessionIdConfirmed: reopened.snap.projectSessionId !== saved.projectSessionId,
      previousV1DigestHex: saved.v1ArtifactDigestHex,
      reopenedV1DigestHex: reopened.preview.artifactDigestHex,
      sameV1Digest,
      ledgerRevisionCount: ledgerAudit.ledgerRevisionCount,
      draftReplayedAllAcked:
        reopened.cs.activeRuntimeRevision === reopened.cs.documentRevision &&
        reopened.cs.lastStageAckRevision === reopened.cs.documentRevision,
      activeRuntimeRevision: reopened.cs.activeRuntimeRevision,
      lastStageAckRevision: reopened.cs.lastStageAckRevision,
      documentRevision: reopened.cs.documentRevision,
      editedPropsPreserved,
      renderedPixelsVerified,
      stillPlayableAfterReopen: Number(playableAfter.metrics.movesUsed ?? 0) >= 1,
      detail: `gearARgb=${JSON.stringify(gearARgb)}, ledger=${ledgerAudit.detail}`,
    };
  }

  let reopenHarbor: ReopenVerificationResult | null = null;
  let harborReopenError: string | undefined;
  if (persisted.harbor) {
    try {
      const saved = persisted.harbor;
      await clickWorkbenchElementNative(params.win, "#btn-rail-home");
      await waitForWelcomeInteractive(params.win, false);
      const recentBtnCenter = await waitForCondition(
        `recent project button for harbor ${saved.projectName}`,
        async () => {
          return (await params.win.webContents.executeJavaScript(`(() => {
            const items = Array.from(document.querySelectorAll("#welcome-recents-list .welcome-recent-item"));
            const match = items.find((btn) => {
              if (btn.dataset.projectId && btn.dataset.projectId === ${JSON.stringify(saved.projectId)}) return true;
              const name = btn.querySelector(".welcome-recent-name")?.textContent?.trim();
              return name === ${JSON.stringify(saved.projectName)};
            });
            if (!match) return null;
            match.scrollIntoView({ block: "center", inline: "center" });
            const r = match.getBoundingClientRect();
            if (r.width < 10 || r.height < 10) return null;
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            const hit = document.elementFromPoint(x, y)?.closest(".welcome-recent-item");
            if (hit !== match) return null;
            return { x, y };
          })()`)) as { x: number; y: number } | null;
        },
        15_000,
        40,
      );
      params.outboundGuard.markSubmitted();
      await clickViewportCss(params.win, recentBtnCenter.x, recentBtnCenter.y);

      const reopened = await waitForCondition(
        "reopened harbor-delivery mounted and draft replayed",
        async () => {
          const wb = await readWorkbenchState(params.win);
          if (!wb.currentPreview || wb.currentPreview.revision !== 1 || wb.bridgeMode !== "connected") return null;
          const snap = await readProjectSnapshot(params.win);
          if (!snap || snap.project.projectId !== saved.projectId || wb.currentPreview.projectSessionId !== snap.projectSessionId) {
            return null;
          }
          const cs = await readCreatorSessionState(params.win, snap);
          if (
            cs.documentRevision < saved.expectedDocumentRevision ||
            cs.activeRuntimeRevision !== cs.documentRevision ||
            cs.lastStageAckRevision !== cs.documentRevision
          ) {
            return null;
          }
          const frame = findGameFrame(params.win, wb.currentPreview.origin);
          if (!frame) return null;
          const entities = await readGameEntities(frame);
          const boat = entities.find((e) => e.objectId === "boat-hull");
          if (!boat?.screenBounds) return null;
          return { snap, preview: wb.currentPreview, cs, frame, entities };
        },
        30_000,
        50,
      );
      await waitTwoGameFrames(reopened.frame);
      await sleep(250);
      renderBackend = await probeRenderBackend(params.win, reopened.frame);
      const ledgerAudit = inspectV1LedgerReadOnly(reopened.snap.workspaceDir, reopened.preview.artifactDigestHex);
      const entities = await readGameEntities(reopened.frame);
      const boat = entities.find((e) => e.objectId === "boat-hull");
      const buoy1 = entities.find((e) => e.objectId === "buoy-gate-1");
      const cam = entities.find((e) => e.objectId === "main-camera");
      const editedPropsPreserved =
        String(boat?.props?.color ?? "").toLowerCase() === saved.expectedBoatColor.toLowerCase() &&
        Math.abs(Number(cam?.props?.chaseDistance ?? 0) - saved.expectedChaseDistance) < 0.05 &&
        String(buoy1?.props?.color ?? "").toLowerCase() === saved.expectedBuoy1Color.toLowerCase();

      await clickIframeElementNative(params.win, reopened.frame, "#btn-start");
      await waitForCondition(
        "reopened harbor phase === playing",
        async () => {
          const s = await readGameSnapshot(reopened.frame);
          return s?.phase === "playing" ? s : null;
        },
        10_000,
        25,
      );
      await waitTwoGameFrames(reopened.frame);
      await sleep(150);

      const playingBoat = (await readGameEntities(reopened.frame)).find((e) => e.objectId === "boat-hull");
      const captured = await captureStagePixels(params.win, reopened.frame);
      const boatRgb = playingBoat?.screenBounds
        ? sampleRegionRgbStats(captured, playingBoat.screenBounds)
        : { meanR: 0, meanG: 0, meanB: 0, redMinusGreen: 0, pixelCount: 0 };
      const renderedPixelsVerified = boatRgb.meanB > boatRgb.meanR + 12;

      const stillPlayableAfterReopen = await holdIframeElementUntil(
        params.win,
        reopened.frame,
        "#btn-throttle",
        async () => {
          const s = await readGameSnapshot(reopened.frame);
          return Boolean(s && s.metrics.departedBerth === true);
        },
        10_000,
      );

      reopenHarbor = {
        relaunchedProcess: true,
        reopenedFromRecentProjects: true,
        previousProjectSessionId: saved.projectSessionId,
        reopenedProjectSessionId: reopened.snap.projectSessionId,
        newSessionIdConfirmed: reopened.snap.projectSessionId !== saved.projectSessionId,
        previousV1DigestHex: saved.v1ArtifactDigestHex,
        reopenedV1DigestHex: reopened.preview.artifactDigestHex,
        sameV1Digest:
          reopened.preview.artifactDigestHex.toLowerCase() === saved.v1ArtifactDigestHex.toLowerCase() &&
          ledgerAudit.digestMatches,
        ledgerRevisionCount: ledgerAudit.ledgerRevisionCount,
        draftReplayedAllAcked:
          reopened.cs.activeRuntimeRevision === reopened.cs.documentRevision &&
          reopened.cs.lastStageAckRevision === reopened.cs.documentRevision,
        activeRuntimeRevision: reopened.cs.activeRuntimeRevision,
        lastStageAckRevision: reopened.cs.lastStageAckRevision,
        documentRevision: reopened.cs.documentRevision,
        editedPropsPreserved,
        renderedPixelsVerified,
        stillPlayableAfterReopen,
        detail: `boatRgb=${JSON.stringify(boatRgb)}, ledger=${ledgerAudit.detail}`,
      };
    } catch (err) {
      harborReopenError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    ok: true,
    phase: "reopen",
    renderBackend,
    reopenByPreset,
    ...(reopenHarbor ? { reopenHarbor } : {}),
    ...(harborReopenError ? { harborReopenError } : {}),
  };
}

async function runCreateSamplePhase(
  params: NoviceJourneySmokeParams,
  observer: HostObservationBridge,
): Promise<Record<string, unknown>> {
  const rawPreset = process.env.PRESSMAKE_NOVICE_PRESET;
  const sampleIndex = Number.parseInt(process.env.PRESSMAKE_NOVICE_SAMPLE_INDEX ?? "1", 10) || 1;
  await ensureCapturableWindow(params.win);
  if (rawPreset === "harbor-delivery") {
    const prompt = NOVICE_HARBOR_PROMPT;
    const created = await executeHarborCreateAndStart({
      win: params.win,
      observer,
      outboundGuard: params.outboundGuard,
      prompt,
    });
    const ok =
      created.ledgerAudit.ledgerRevisionCount === 1 &&
      created.ledgerAudit.digestMatches &&
      created.ledgerAudit.dualViewportMandatoryGatesPassed &&
      created.playStartVerified &&
      created.launchInputChangedState;
    const sample: CreateFlowSampleRecord = {
      sampleIndex,
      presetId: "harbor-delivery",
      prompt,
      ok,
      submitToPlanningMs: created.submitToPlanningMs,
      submitToHostSealedV1Ms: created.submitToHostSealedV1Ms,
      submitToFirstFrameMs: created.submitToFirstFrameMs,
      submitToFirstEffectiveInputMs: created.submitToFirstEffectiveInputMs,
      renderBackend: created.renderBackend,
      ...(ok ? {} : { error: `harbor v1/play check failed: ${created.ledgerAudit.detail}` }),
    };
    return {
      ok,
      phase: "create-sample",
      sample,
      renderBackend: created.renderBackend,
    };
  }
  const presetId: NoviceJourneyPresetId =
    rawPreset === "brass-clock" ? "brass-clock" : "puzzle-box";
  const prompt = NOVICE_JOURNEY_PROMPTS[presetId];
  const created = await executeWelcomeCreateAndStart({
    win: params.win,
    observer,
    outboundGuard: params.outboundGuard,
    presetId,
    prompt,
  });
  const ok =
    created.ledgerAudit.ledgerRevisionCount === 1 &&
    created.ledgerAudit.digestMatches &&
    created.ledgerAudit.dualViewportMandatoryGatesPassed &&
    created.playStartVerified &&
    created.gearInputChangedState;
  const sample: CreateFlowSampleRecord = {
    sampleIndex,
    presetId,
    prompt,
    ok,
    submitToPlanningMs: created.submitToPlanningMs,
    submitToHostSealedV1Ms: created.submitToHostSealedV1Ms,
    submitToFirstFrameMs: created.submitToFirstFrameMs,
    submitToFirstEffectiveInputMs: created.submitToFirstEffectiveInputMs,
    renderBackend: created.renderBackend,
    ...(ok ? {} : { error: `v1/play check failed: ${created.ledgerAudit.detail}` }),
  };
  return {
    ok,
    phase: "create-sample",
    sample,
    renderBackend: created.renderBackend,
  };
}

export async function runNoviceJourneySmoke(params: NoviceJourneySmokeParams): Promise<Record<string, unknown>> {
  const phase = process.env.PRESSMAKE_NOVICE_JOURNEY_PHASE ?? "journey";
  const observer = attachReadOnlyHostObserver(params.worker, params.aiRuntime);

  try {
    if (phase === "reopen") {
      return await runReopenPhase(params);
    } else if (phase === "create-sample") {
      return await runCreateSamplePhase(params, observer);
    } else {
      await ensureCapturableWindow(params.win);
      const warmBenchmarkCount =
        Number.parseInt(process.env.PRESSMAKE_NOVICE_WARM_EDIT_SAMPLES ?? "32", 10) || 32;

      // Preset 1: puzzle-box (+ 32 warm point-to-edit latency benchmark runs)
      const preset1 = await runPresetFullJourney({
        win: params.win,
        observer,
        outboundGuard: params.outboundGuard,
        presetId: "puzzle-box",
        runWarmBenchmark: true,
        warmBenchmarkCount,
        previousPresetSession: null,
      });

      // Return to Welcome screen via native click on #btn-rail-home
      await clickWorkbenchElementNative(params.win, "#btn-rail-home");
      await waitForWelcomeInteractive(params.win, false);

      // Preset 2: brass-clock (+ cross-project post-switch late ACK rejection against Preset 1!)
      const preset2 = await runPresetFullJourney({
        win: params.win,
        observer,
        outboundGuard: params.outboundGuard,
        presetId: "brass-clock",
        runWarmBenchmark: false,
        warmBenchmarkCount: 0,
        previousPresetSession: {
          projectId: preset1.persistedState.projectId,
          projectSessionId: preset1.persistedState.projectSessionId,
          projectSessionEpoch: preset1.persistedState.projectSessionEpoch,
        },
      });

      const includeHarbor = process.env.PRESSMAKE_NOVICE_INCLUDE_HARBOR === "1";
      let harborResult: Awaited<ReturnType<typeof runHarborFullJourney>> | null = null;
      let harborJourneyError: string | undefined;
      if (includeHarbor) {
        try {
          await clickWorkbenchElementNative(params.win, "#btn-rail-home");
          await waitForWelcomeInteractive(params.win, false);
          harborResult = await runHarborFullJourney({
            win: params.win,
            observer,
            outboundGuard: params.outboundGuard,
            warmBenchmarkCount,
            previousPresetSession: {
              projectId: preset2.persistedState.projectId,
              projectSessionId: preset2.persistedState.projectSessionId,
              projectSessionEpoch: preset2.persistedState.projectSessionEpoch,
            },
          });
        } catch (err) {
          harborJourneyError = err instanceof Error ? err.message : String(err);
        }
      }

      const statePath = process.env.PRESSMAKE_NOVICE_STATE_PATH;
      if (statePath) {
        const persistedFile: PersistedJourneyStateFile = {
          presets: [preset1.persistedState, preset2.persistedState],
          ...(harborResult ? { harbor: harborResult.persistedState } : {}),
        };
        await mkdir(path.dirname(path.resolve(statePath)), { recursive: true });
        await writeFile(statePath, `${JSON.stringify(persistedFile, null, 2)}\n`, "utf8");
      }

      const sumCalls = (left: number | null, right: number | null) =>
        left === null || right === null ? null : left + right;
      const firstAudit = preset1.verification.zeroCallAudit;
      const secondAudit = preset2.verification.zeroCallAudit;
      const combinedZeroCalls = summarizeZeroCallAudit({
        builds: sumCalls(firstAudit.builds, secondAudit.builds),
        agentCalls: sumCalls(firstAudit.agentCalls, secondAudit.agentCalls),
        remoteMediaCalls: sumCalls(firstAudit.remoteMediaCalls, secondAudit.remoteMediaCalls),
        modelCalls: sumCalls(firstAudit.modelCalls, secondAudit.modelCalls),
      });

      return {
        ok: preset1.verification.passed && preset2.verification.passed && combinedZeroCalls.passed,
        phase: "journey",
        renderBackend: preset1.renderBackend,
        journeyVerifications: [preset1.verification, preset2.verification],
        createSamples: [preset1.createSample, preset2.createSample],
        warmEditSamples: preset1.warmEditSamples,
        zeroCallAudit: combinedZeroCalls,
        ...(harborJourneyError ? { harborJourneyError } : {}),
        ...(harborResult
          ? {
              harborJourneyVerification: harborResult.verification,
              harborCreateSamples: [harborResult.createSample],
              harborWarmEditSamples: harborResult.warmEditSamples,
              harborZeroCallAudit: harborResult.verification.zeroCallAudit,
            }
          : {}),
      };
    }
  } catch (err) {
    return {
      ok: false,
      phase,
      error: err instanceof Error ? err.stack || err.message : String(err),
    };
  } finally {
    await detachCdpSafe(params.win);
    observer.dispose();
  }
}
