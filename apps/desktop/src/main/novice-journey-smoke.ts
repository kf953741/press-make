import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import {
  BrowserWindow,
  app,
  session,
  type NativeImage,
  type Session,
  type WebFrameMain,
} from "electron";
import {
  buildRenderBackendInfo,
  isLoopbackHostOrUrl,
  roundMs,
  summarizeZeroCallAudit,
  type ClockworkJourneyPresetId,
  type CreateFlowSampleRecord,
  type JourneyPresetVerification,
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

export interface NoviceOfflineGuard {
  setPhase(phase: "boot" | "post_submit"): void;
  getPhase(): "boot" | "post_submit";
  recordWorkbenchBlocked(url: string): void;
  getAttempts(): OutboundRequestAttempt[];
  dispose(): void;
}

export interface NoviceJourneySmokeParams {
  readonly win: BrowserWindow;
  readonly worker: StudioWorkerBridge;
  readonly aiRuntime: DesktopAiRuntime;
  readonly managedProjectsRoot: string;
  readonly isPackaged: boolean;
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

interface PersistedJourneyStateFile {
  readonly presets: readonly PersistedPresetJourneyState[];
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

function extractFetchUrl(input: Parameters<typeof globalThis.fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  if (input && typeof input === "object" && "url" in input && typeof input.url === "string") {
    return input.url;
  }
  return String(input);
}

/**
 * Installs a fail-closed non-loopback outbound blocker & auditor across Electron
 * sessions, Node `globalThis.fetch`, and Node `net.Socket.prototype.connect`.
 * Distinguishes boot discovery probes (`phase: "boot"`) from post-submit
 * traffic (`phase: "post_submit"`).
 */
export function installNoviceOfflineGuard(workbenchSession: Session): NoviceOfflineGuard {
  let phase: "boot" | "post_submit" = "boot";
  const attempts: OutboundRequestAttempt[] = [];
  const guardedSessions = new Set<Session>();

  const record = (
    transport: OutboundRequestAttempt["transport"],
    target: string,
    blocked: boolean,
    resourceType?: string,
  ): void => {
    attempts.push({
      timestampMs: Date.now(),
      phase,
      transport,
      target,
      blocked,
      ...(resourceType ? { resourceType } : {}),
    });
  };

  const guardSession = (targetSession: Session): void => {
    if (targetSession === workbenchSession || guardedSessions.has(targetSession)) return;
    guardedSessions.add(targetSession);
    try {
      targetSession.webRequest.onBeforeRequest((details, callback) => {
        if (isLoopbackHostOrUrl(details.url)) {
          callback({ cancel: false });
          return;
        }
        record("electron_session", details.url, true, details.resourceType);
        callback({ cancel: true });
      });
    } catch {
      // Ignore disposed or unsupported session objects
    }
  };

  guardSession(session.defaultSession);
  const onSessionCreated = (created: Session) => guardSession(created);
  app.on("session-created", onSessionCreated);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const url = extractFetchUrl(input);
    if (!isLoopbackHostOrUrl(url)) {
      record("node_fetch", url, true);
      throw new Error(`Offline novice-journey guard blocked non-loopback fetch: ${url}`);
    }
    return originalFetch(input, init);
  }) as typeof globalThis.fetch;

  const originalSocketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedSocketConnect(
    this: net.Socket,
    ...rawArgs: unknown[]
  ): net.Socket {
    let host: string | undefined;
    let port: number | string | undefined;
    let isPipe = false;
    const first = rawArgs[0];
    if (typeof first === "string") {
      if (first.includes("/") || first.includes("\\") || first.startsWith("\\\\.\\pipe\\")) {
        isPipe = true;
      } else {
        port = first;
        if (typeof rawArgs[1] === "string") host = rawArgs[1];
      }
    } else if (typeof first === "number") {
      port = first;
      if (typeof rawArgs[1] === "string") host = rawArgs[1];
    } else if (first && typeof first === "object") {
      const opts = first as { path?: unknown; host?: unknown; port?: unknown };
      if (typeof opts.path === "string" && opts.path.length > 0) {
        isPipe = true;
      } else {
        if (typeof opts.host === "string") host = opts.host;
        if (typeof opts.port === "number" || typeof opts.port === "string") port = opts.port;
      }
    } else if (Array.isArray(first)) {
      const inner = first[0] as { path?: unknown; host?: unknown; port?: unknown } | undefined;
      if (inner && typeof inner === "object") {
        if (typeof inner.path === "string" && inner.path.length > 0) {
          isPipe = true;
        } else {
          if (typeof inner.host === "string") host = inner.host;
          if (typeof inner.port === "number" || typeof inner.port === "string") port = inner.port;
        }
      }
    }

    if (!isPipe && host && !isLoopbackHostOrUrl(host)) {
      const target = port !== undefined ? `${host}:${String(port)}` : host;
      record("node_net", target, true);
      queueMicrotask(() => {
        if (!this.destroyed) {
          this.destroy(new Error(`Offline novice-journey guard blocked non-loopback socket: ${target}`));
        }
      });
      return this;
    }
    return (originalSocketConnect as (...args: unknown[]) => net.Socket).apply(this, rawArgs);
  } as typeof net.Socket.prototype.connect;

  return {
    setPhase(next) {
      phase = next;
    },
    getPhase() {
      return phase;
    },
    recordWorkbenchBlocked(url: string) {
      if (!isLoopbackHostOrUrl(url)) {
        record("electron_session", url, true, "workbench");
      }
    },
    getAttempts() {
      return [...attempts];
    },
    dispose() {
      app.off("session-created", onSessionCreated);
      globalThis.fetch = originalFetch;
      net.Socket.prototype.connect = originalSocketConnect;
      for (const s of guardedSessions) {
        try {
          s.webRequest.onBeforeRequest(null);
        } catch {
          // ignore
        }
      }
      guardedSessions.clear();
    },
  };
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
        const overlay = document.getElementById("welcome-overlay");
        const input = document.getElementById("inp-welcome-hero-idea");
        const submit = document.getElementById("btn-welcome-hero-create");
        if (!overlay || overlay.classList.contains("hidden")) return null;
        if (!input || !submit || input.disabled || submit.disabled) return null;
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
  readonly outboundGuard: NoviceOfflineGuard;
}): Promise<void> {
  const outPath = process.env.PRESSMAKE_SMOKE_OUT;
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
    const report = {
      ok: true,
      mode: "novice-startup-probe",
      readyWallMs,
      platform: process.platform,
      arch: process.arch,
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      appVersion: app.getVersion(),
      windowVisible: readiness.windowVisible,
      inputFocusable: readiness.inputFocusable,
      renderBackend,
      outboundAttempts: params.outboundGuard.getAttempts(),
    };
    if (outPath) {
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
  } catch (err) {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    const report = {
      ok: false,
      mode: "novice-startup-probe",
      error: message,
      outboundAttempts: params.outboundGuard.getAttempts(),
    };
    if (outPath) {
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    console.error("PRESSMAKE_NOVICE_FAIL", JSON.stringify(report));
    process.exitCode = 1;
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

async function clickElementAndTimeReleaseNative(win: BrowserWindow, selector: string): Promise<number> {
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
): Promise<{ left: number; top: number; width: number; height: number }> {
  return waitForCondition(
    "visible #stage-frame rect",
    async () => {
      const rect = (await win.webContents.executeJavaScript(`(() => {
        const el = document.getElementById("stage-frame");
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 40) return null;
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      })()`)) as { left: number; top: number; width: number; height: number } | null;
      return rect;
    },
    10_000,
    25,
  );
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
        if (!el || el.hidden) return null;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return null;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, disabled: Boolean(el.disabled) };
      })()`)) as { x: number; y: number; disabled: boolean } | null;
    },
    10_000,
    25,
  );
  const absX = stageRect.left + local.x;
  const absY = stageRect.top + local.y;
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

async function captureStagePixels(win: BrowserWindow): Promise<CapturedFrameBitmap> {
  const stageRect = await getStageFrameRectCss(win);
  const zoom = win.webContents.getZoomFactor();
  const rect = {
    x: Math.max(0, Math.round(stageRect.left * zoom)),
    y: Math.max(0, Math.round(stageRect.top * zoom)),
    width: Math.max(2, Math.round(stageRect.width * zoom)),
    height: Math.max(2, Math.round(stageRect.height * zoom)),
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
  return roundMs(changed / Math.max(1, total));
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
      if (ackRes?.accepted && ackRes.snapshot) {
        const appliedRev = ackRes.ack?.appliedRevision ?? ackRes.snapshot.lastStageAckRevision;
        for (let i = ackWaiters.length - 1; i >= 0; i--) {
          const waiter = ackWaiters[i]!;
          if (appliedRev >= waiter.expectedDocRev) {
            ackWaiters.splice(i, 1);
            clearTimeout(waiter.timer);
            waiter.resolve({
              completedAtPerfMs,
              operationId: ackRes.ack?.operationId ?? null,
              appliedRevision: appliedRev,
              snapshot: ackRes.snapshot,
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
  const wrapRuntimeMethod = (name: string, bucket: keyof typeof counts) => {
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
  wrapRuntimeMethod("runPlanTurn", "agentCalls");
  wrapRuntimeMethod("enhancePrompt", "modelCalls");
  wrapRuntimeMethod("testByokConnection", "modelCalls");
  wrapRuntimeMethod("listByokModels", "modelCalls");
  wrapRuntimeMethod("generateImage", "remoteMediaCalls");
  wrapRuntimeMethod("generateAudio", "remoteMediaCalls");
  wrapRuntimeMethod("generateTts", "remoteMediaCalls");
  wrapRuntimeMethod("generate3dModel", "remoteMediaCalls");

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
            reject(new Error(`Timed out waiting for Host ACK rev >= ${expectedDocRev}`));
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

async function readVisibleChatTexts(win: BrowserWindow): Promise<string[]> {
  return (await win.webContents.executeJavaScript(`Array.from(document.querySelectorAll("#chat-scroll .msg, #chat-scroll .chat-msg, #chat-scroll [class*='msg'], #chat-scroll > *")).map((el) => (el.textContent || "").trim()).filter(Boolean)`)) as string[];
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
): Promise<{ clickedBounds: NormalizedRect }> {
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

  const stageRect = await getStageFrameRectCss(win);
  const clickCssX = stageRect.left + (gearBounds.x + gearBounds.w * 0.5) * stageRect.width;
  const clickCssY = stageRect.top + (gearBounds.y + gearBounds.h * 0.5) * stageRect.height;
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
  return { clickedBounds: gearBounds };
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
  outboundGuard.setPhase("post_submit");

  // Submit #welcome-hero-form via native click on #btn-welcome-hero-create, timing exact mouseUp release
  console.log(`[novice-journey] Submitting welcome prompt (${params.presetId}): ${prompt}`);
  const tSubmit = await clickElementAndTimeReleaseNative(win, "#btn-welcome-hero-create");

  // Wait for planning to complete via real IPC
  const planCompletedPerfMs = await waitForCondition(
    "planFastFirstPlayable completion",
    async () => observer.getLastPlanCompletedPerfMs(),
    15_000,
    10,
  );
  const submitToPlanningMs = roundMs(Math.max(0, planCompletedPerfMs - tSubmit));
  console.log(`[novice-journey] Planning completed (${params.presetId}) in ${submitToPlanningMs}ms`);

  // Wait for Host sealed v1 + active preview mounted with connected bridge
  const mounted = await waitForCondition(
    "sealed v1 mounted with connected bridge",
    async () => {
      const wb = await readWorkbenchState(win);
      const snap = await readProjectSnapshot(win);
      const preview = wb.currentPreview;
      if (
        !snap ||
        !preview ||
        snap.pointers.previewRev !== 1 ||
        preview.revision !== 1 ||
        preview.isPrebuiltSample ||
        preview.isDraft ||
        preview.projectSessionId !== snap.projectSessionId ||
        wb.bridgeMode !== "connected"
      ) {
        return null;
      }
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
  const submitToFirstFrameMs = roundMs(Math.max(0, performance.now() - tSubmit));
  const v1SealedPerfMs = observer.getLastV1SealedPerfMs();
  const submitToHostSealedV1Ms = roundMs(
    Math.max(0, (v1SealedPerfMs ?? performance.now()) - tSubmit),
  );

  const ledgerAudit = inspectV1LedgerReadOnly(
    mounted.snap.workspaceDir,
    mounted.preview.artifactDigestHex,
  );
  const renderBackend = await probeRenderBackend(win, mounted.gameFrame);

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
  const submitToFirstEffectiveInputMs = roundMs(Math.max(0, performance.now() - tSubmit));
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
  readonly worker: StudioWorkerBridge;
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
  }): Promise<{ ackedDocRev: number; operationId: string | null; latencyMs: number }> => {
    const beforeSession = await readCreatorSessionState(win, created.snap);
    const beforeEntities = await readGameEntities(created.gameFrame);
    const beforeGearABounds = beforeEntities.find((e) => e.objectId === "gear-a")?.screenBounds ?? baseGearA.screenBounds!;
    const beforeGearBBounds = beforeEntities.find((e) => e.objectId === "gear-b")?.screenBounds ?? baseGearB.screenBounds!;
    const beforeBitmap = await captureStagePixels(win);
    const beforeNotesCount = (await readVisibleChatTexts(win)).length;

    await performRealPointEditSelection(win, created.gameFrame, "gear-a");
    await fillInputNative(win, "#composer-input", spec.editPrompt);

    const ackPromise = observer.waitForHostAck(beforeSession.documentRevision + 1, 10_000);
    const tEditSubmit = await clickElementAndTimeReleaseNative(win, "#btn-composer-send");
    let acked: Awaited<typeof ackPromise>;
    try {
      acked = await ackPromise;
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
    const latencyMs = roundMs(Math.max(0, acked.completedAtPerfMs - tEditSubmit));
    console.log(`[novice-journey] Point-edit ${spec.kind} (${presetId}) ACK rev=${acked.appliedRevision} in ${latencyMs}ms`);

    // Wait for visible chat confirmation & composer clear + two rendered WebGL frames
    await waitForCondition(
      `visible feedback for ${spec.editPrompt}`,
      async () => {
        const inputVal = (await win.webContents.executeJavaScript(
          `document.getElementById("composer-input")?.value ?? ""`,
        )) as string;
        const notes = await readVisibleChatTexts(win);
        return inputVal === "" && notes.length > beforeNotesCount && notes.some((t) => t.includes("舞台已更新"))
          ? true
          : null;
      },
      8_000,
      25,
    );
    await waitTwoGameFrames(created.gameFrame);

    const afterBitmap = await captureStagePixels(win);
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

    const visibleFeedbackVerified = (await readVisibleChatTexts(win)).some((t) =>
      t.includes("舞台已更新"),
    );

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
    return { ackedDocRev: acked.appliedRevision, operationId: acked.operationId, latencyMs };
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
  const undoAckPromise = observer.waitForHostAck(beforeUndoSession.documentRevision + 1, 8_000);
  await sendKeyNative(win, "z", [modKey]);
  const undoAck = await undoAckPromise;
  await waitTwoGameFrames(created.gameFrame);
  const afterUndoCam = (await readGameEntities(created.gameFrame)).find(
    (e) => e.objectId === "main-camera",
  );
  const undoVerified =
    Math.abs(Number(afterUndoCam?.props?.zoom ?? 0) - 1) < 0.02 &&
    undoAck.snapshot.activeRuntimeRevision === undoAck.snapshot.documentRevision;
  if (!undoVerified) failures.push(`Native undo did not revert main-camera.zoom to 1 (got ${String(afterUndoCam?.props?.zoom)})`);

  const redoAckPromise = observer.waitForHostAck(undoAck.snapshot.documentRevision + 1, 8_000);
  await sendKeyNative(win, "z", [modKey, "shift"]);
  const redoAck = await redoAckPromise;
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
      const ackWait = observer.waitForHostAck(pre.documentRevision + 1, 10_000);
      await clickElementAndTimeReleaseNative(win, "#btn-composer-send");
      await ackWait;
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
        const ackWait = observer.waitForHostAck(pre.documentRevision + 1, 10_000);
        const tWarmSubmit = await clickElementAndTimeReleaseNative(win, "#btn-composer-send");
        const acked = await ackWait;
        const submitToHostAckMs = roundMs(Math.max(0, acked.completedAtPerfMs - tWarmSubmit));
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
    ok: failures.length === 0,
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

  params.outboundGuard.setPhase("post_submit");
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
            const name = btn.querySelector(".welcome-recent-name")?.textContent?.trim();
            return name === ${JSON.stringify(saved.projectName)};
          });
          if (!match) return null;
          const r = match.getBoundingClientRect();
          if (r.width < 10 || r.height < 10) return null;
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`)) as { x: number; y: number } | null;
      },
      15_000,
      40,
    );

    await clickViewportCss(params.win, recentBtnCenter.x, recentBtnCenter.y);

    // Wait for project opened, Stage mounted, bridge connected, AND draft replayed + ACKed in the new session!
    const reopened = await waitForCondition(
      `reopened ${saved.presetId} mounted and draft replayed`,
      async () => {
        const snap = await readProjectSnapshot(params.win);
        const wb = await readWorkbenchState(params.win);
        if (
          !snap ||
          snap.project.projectId !== saved.projectId ||
          !wb.currentPreview ||
          wb.currentPreview.projectSessionId !== snap.projectSessionId ||
          wb.currentPreview.revision !== 1 ||
          wb.bridgeMode !== "connected"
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
    const captured = await captureStagePixels(params.win);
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

  return {
    ok: true,
    phase: "reopen",
    renderBackend,
    reopenByPreset,
    outboundAttempts: params.outboundGuard.getAttempts(),
  };
}

async function runCreateSamplePhase(
  params: NoviceJourneySmokeParams,
  observer: HostObservationBridge,
): Promise<Record<string, unknown>> {
  const presetId: ClockworkJourneyPresetId =
    process.env.PRESSMAKE_NOVICE_PRESET === "brass-clock" ? "brass-clock" : "puzzle-box";
  const prompt = NOVICE_JOURNEY_PROMPTS[presetId];
  const sampleIndex = Number.parseInt(process.env.PRESSMAKE_NOVICE_SAMPLE_INDEX ?? "1", 10) || 1;
  await ensureCapturableWindow(params.win);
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
    outboundAttempts: params.outboundGuard.getAttempts(),
  };
}

export async function runNoviceJourneySmoke(params: NoviceJourneySmokeParams): Promise<void> {
  const outPath = process.env.PRESSMAKE_SMOKE_OUT;
  const phase = process.env.PRESSMAKE_NOVICE_JOURNEY_PHASE ?? "journey";
  const observer = attachReadOnlyHostObserver(params.worker, params.aiRuntime);

  try {
    let payload: Record<string, unknown>;
    if (phase === "reopen") {
      payload = await runReopenPhase(params);
    } else if (phase === "create-sample") {
      payload = await runCreateSamplePhase(params, observer);
    } else {
      await ensureCapturableWindow(params.win);
      const warmBenchmarkCount =
        Number.parseInt(process.env.PRESSMAKE_NOVICE_WARM_EDIT_SAMPLES ?? "32", 10) || 32;

      // Preset 1: puzzle-box (+ 32 warm point-to-edit latency benchmark runs)
      const preset1 = await runPresetFullJourney({
        win: params.win,
        worker: params.worker,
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
        worker: params.worker,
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

      const statePath = process.env.PRESSMAKE_NOVICE_STATE_PATH;
      if (statePath) {
        const persistedFile: PersistedJourneyStateFile = {
          presets: [preset1.persistedState, preset2.persistedState],
        };
        await mkdir(path.dirname(path.resolve(statePath)), { recursive: true });
        await writeFile(statePath, `${JSON.stringify(persistedFile, null, 2)}\n`, "utf8");
      }

      const combinedZeroCalls = summarizeZeroCallAudit({
        builds: preset1.verification.zeroCallAudit.builds + preset2.verification.zeroCallAudit.builds,
        agentCalls: preset1.verification.zeroCallAudit.agentCalls + preset2.verification.zeroCallAudit.agentCalls,
        remoteMediaCalls:
          preset1.verification.zeroCallAudit.remoteMediaCalls + preset2.verification.zeroCallAudit.remoteMediaCalls,
        modelCalls: preset1.verification.zeroCallAudit.modelCalls + preset2.verification.zeroCallAudit.modelCalls,
      });

      payload = {
        ok: preset1.verification.passed && preset2.verification.passed && combinedZeroCalls.passed,
        phase: "journey",
        platform: process.platform,
        arch: process.arch,
        electronVersion: process.versions.electron,
        nodeVersion: process.versions.node,
        appVersion: app.getVersion(),
        renderBackend: preset1.renderBackend,
        journeyVerifications: [preset1.verification, preset2.verification],
        createSamples: [preset1.createSample, preset2.createSample],
        warmEditSamples: preset1.warmEditSamples,
        zeroCallAudit: combinedZeroCalls,
        outboundAttempts: params.outboundGuard.getAttempts(),
      };
    }

    if (outPath) {
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    }
    if (payload.ok !== true) {
      process.exitCode = 1;
    }
  } catch (err) {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    const errorPayload = {
      ok: false,
      phase,
      error: message,
      outboundAttempts: params.outboundGuard.getAttempts(),
    };
    if (outPath) {
      await mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(errorPayload, null, 2)}\n`, "utf8");
    }
    console.error("PRESSMAKE_NOVICE_FAIL", JSON.stringify(errorPayload));
    process.exitCode = 1;
  } finally {
    await detachCdpSafe(params.win);
    observer.dispose();
  }
}
