import { randomUUID } from "node:crypto";
import { release } from "node:os";
import { BrowserWindow, session } from "electron";
import { canonicalJson, type BuiltArtifact } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  IN_PAGE_FIND_LARGEST_CANVAS_RECT_FN,
  IN_PAGE_INSTALL_DELIVERY_HEALTH_PROBE_FN,
  IN_PAGE_PROBE_RUNTIME_FN,
  IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN,
  IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN,
  IN_PAGE_SAMPLE_PURE_CANVAS_FN,
  UI_LAYOUT_REPAIR_GUARDRAIL,
  assessNonBlankCanvasFrame,
  classifyAssetUrlKind,
  classifyHttpResponseAssetFailure,
  classifyRenderMode,
  collectInPageHealthFailures,
  decodeStandardPngRgba,
  evaluateUiLayoutAudit,
  formatCdpExceptionDetails,
  inspectSealedArtifactBinaryAsset,
  isHarmlessAssetPath,
  parseCanvasFrameRect,
  parseInPageDeliveryHealthSnapshot,
  parsePureCanvasSample,
  rankAndCapUiLayoutFixHints,
  sanitizeDiagnosticUrl,
  startSealedArtifactServer,
  type CanvasCredibilitySample,
  type RuntimeProbeResult,
  type SealedArtifactServer,
  type UiLayoutAuditIssue,
} from "@pressmake/playtest/kernel";
import {
  VerificationEnvironmentProfileSchema,
  type BrowserActionBinding,
  type SharedBrowserVerificationTransport,
  type SharedBrowserVerificationTransportRequest,
  type VerificationEnvironmentProfile,
  type VerificationMilestoneObservation,
  type VerificationObservedEvent,
} from "@pressmake/studio-host/main";
import { ELECTRON_OFFLINE_SCRIPT } from "./electron-offline-script.js";

export const ELECTRON_SHARED_VERIFICATION_DRIVER_VERSION =
  "electron-shared-verification@1.2.0";

// Electron keeps named in-memory sessions for the lifetime of the app.
// Reuse scrubbed sessions so successive milestone pages do not accumulate them.
const idlePartitions: string[] = [];

const DUAL_VIEWPORTS = [
  { id: "desktop" as const, width: 1280, height: 720, isMobile: false, hasTouch: false, dpr: 1 },
  { id: "mobile" as const, width: 390, height: 844, isMobile: true, hasTouch: true, dpr: 2 },
] as const;

const DEFAULT_ACTION_KEYS: Readonly<Record<string, string>> = {
  act: "Space",
  action: "Space",
  primary: "Space",
  jump: "Space",
  boost: "Space",
  fire: "Space",
  steer_left: "ArrowLeft",
  left: "ArrowLeft",
  steer_right: "ArrowRight",
  right: "ArrowRight",
  up: "ArrowUp",
  down: "ArrowDown",
  wrong: "KeyX",
  error: "KeyX",
  recover: "KeyR",
  reset_run: "KeyN",
  restart: "KeyN",
};

const PAGE_LEVEL_PROXY_EGRESS =
  /Blocked WebSocket\/protocol upgrade|\b(?:127\.0\.0\.1|localhost|\[::1\])\b/i;

export interface ElectronSharedVerificationViewport {
  readonly id: "desktop" | "mobile";
  readonly width: number;
  readonly height: number;
  readonly isMobile: boolean;
  readonly hasTouch: boolean;
  readonly dpr: number;
}

export interface ElectronSharedVerificationPageCallbacks {
  readonly onConsoleError: (message: string) => void;
  readonly onPageError: (message: string) => void;
  readonly onMissingAsset: (message: string) => void;
  readonly onOfflineBlocked: (message: string) => void;
}

export interface ElectronSharedVerificationPageLike {
  goto(url: string, timeoutMs: number, signal?: AbortSignal): Promise<void>;
  evaluate<T>(expression: string, timeoutMs?: number, signal?: AbortSignal): Promise<T>;
  dispatchKey(key: string, signal?: AbortSignal): Promise<void>;
  dispatchMouseClick(x: number, y: number, signal?: AbortSignal): Promise<void>;
  dispatchTouchTap(x: number, y: number, signal?: AbortSignal): Promise<void>;
  captureFramePng?(signal?: AbortSignal): Promise<Buffer | null>;
  drainPendingChecks?(): Promise<void>;
  close(): Promise<void>;
}

export interface ElectronSharedVerificationOptions {
  readonly forceCanvas2d?: boolean;
  readonly createPage?: (params: {
    readonly viewport: ElectronSharedVerificationViewport;
    readonly allowedOrigin: string;
    readonly requiresWebGL: boolean;
    readonly requireHardware3D?: boolean;
    readonly artifact?: Pick<BuiltArtifact, "outDir" | "manifest">;
    readonly callbacks: ElectronSharedVerificationPageCallbacks;
    readonly signal?: AbortSignal;
  }) => Promise<ElectronSharedVerificationPageLike>;
}

interface InPageObservationPayload {
  readonly tick: number;
  readonly elapsedSec: number;
  readonly phase?: string;
  readonly metrics: Record<string, unknown>;
  readonly events: VerificationObservedEvent[];
  readonly paramValues?: Record<string, unknown>;
  readonly entityProps?: Record<string, Record<string, unknown>>;
  readonly assetSlots?: Record<string, Record<string, unknown>>;
}

function makeAbortError(): Error {
  const err = new Error("Shared Electron browser verification cancelled");
  err.name = "AbortError";
  return err;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isSameOriginUrl(rawUrl: string, allowedOrigin: string): boolean {
  if (rawUrl.startsWith("data:") || rawUrl.startsWith("blob:") || rawUrl.startsWith("about:")) {
    return true;
  }
  try {
    return new URL(rawUrl).origin === allowedOrigin;
  } catch {
    return false;
  }
}

function resolveCdpKeySpec(rawKey: string): {
  readonly key: string;
  readonly code: string;
  readonly windowsVirtualKeyCode: number;
  readonly text?: string;
} {
  switch (rawKey) {
    case "Space":
    case " ":
      return { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " };
    case "Enter":
      return { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };
    case "Escape":
      return { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
    case "Tab":
      return { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 };
    case "ArrowLeft":
      return { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 };
    case "ArrowUp":
      return { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 };
    case "ArrowRight":
      return { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 };
    case "ArrowDown":
      return { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 };
    default: {
      const keyMatch = /^Key([A-Z])$/.exec(rawKey);
      if (keyMatch) {
        const ch = keyMatch[1]!;
        return {
          key: ch.toLowerCase(),
          code: rawKey,
          windowsVirtualKeyCode: ch.charCodeAt(0),
          text: ch.toLowerCase(),
        };
      }
      const digitMatch = /^Digit([0-9])$/.exec(rawKey);
      if (digitMatch) {
        const digit = digitMatch[1]!;
        return {
          key: digit,
          code: rawKey,
          windowsVirtualKeyCode: digit.charCodeAt(0),
          text: digit,
        };
      }
      const single = rawKey.length === 1 ? rawKey : rawKey.slice(0, 1);
      return {
        key: rawKey,
        code: rawKey,
        windowsVirtualKeyCode: single ? single.toUpperCase().charCodeAt(0) : 0,
        ...(rawKey.length === 1 ? { text: rawKey } : {}),
      };
    }
  }
}

const IN_PAGE_BOOT_READY_EXPR = `(async () => {
  const hook = globalThis.__PRESSMAKE__;
  if (!hook || typeof hook.getSnapshot !== "function") return false;
  if (typeof hook.isReady === "function" && !(await hook.isReady())) return false;
  return true;
})()`;

const IN_PAGE_READ_OBSERVATION_EXPR = `(() => {
  const hook = globalThis.__PRESSMAKE__;
  const snap = (hook && typeof hook.getSnapshot === "function" ? hook.getSnapshot() : {}) || {};
  const diag = (hook && typeof hook.getDiagnostics === "function" ? hook.getDiagnostics() : {}) || {};
  const rawEvents =
    hook && typeof hook.getEvents === "function"
      ? hook.getEvents()
      : Array.isArray(snap.events)
        ? snap.events
        : [];
  const metricsBase =
    snap.metrics && typeof snap.metrics === "object" && !Array.isArray(snap.metrics)
      ? Object.assign({}, snap.metrics)
      : {};
  for (const [k, v] of Object.entries(diag)) {
    if (!(k in metricsBase)) metricsBase[k] = v;
  }
  const tick = typeof snap.tick === "number" && Number.isFinite(snap.tick) ? Math.max(0, Math.floor(snap.tick)) : 0;
  const elapsedSec =
    typeof snap.elapsedSec === "number" && Number.isFinite(snap.elapsedSec)
      ? Math.max(0, snap.elapsedSec)
      : tick / 60;
  const events = [];
  for (const ev of rawEvents) {
    if (ev && typeof ev === "object" && typeof ev.kind === "string") {
      const entry = {
        kind: String(ev.kind),
        tick: typeof ev.tick === "number" && Number.isFinite(ev.tick) ? Math.max(0, Math.floor(ev.tick)) : tick,
      };
      if (typeof ev.channel === "string") entry.channel = ev.channel;
      if (typeof ev.sourceModuleId === "string") entry.sourceModuleId = ev.sourceModuleId;
      events.push(entry);
    }
  }
  const out = { tick, elapsedSec, metrics: metricsBase, events };
  if (typeof snap.phase === "string") out.phase = snap.phase;
  if (snap.paramValues && typeof snap.paramValues === "object") out.paramValues = snap.paramValues;
  if (snap.entityProps && typeof snap.entityProps === "object") out.entityProps = snap.entityProps;
  if (snap.assetSlots && typeof snap.assetSlots === "object") out.assetSlots = snap.assetSlots;
  return out;
})()`;

async function createElectronOffscreenPage(params: {
  readonly viewport: ElectronSharedVerificationViewport;
  readonly allowedOrigin: string;
  readonly requiresWebGL: boolean;
  readonly requireHardware3D?: boolean;
  readonly forceCanvas2d?: boolean;
  readonly artifact?: Pick<BuiltArtifact, "outDir" | "manifest">;
  readonly callbacks: ElectronSharedVerificationPageCallbacks;
  readonly signal?: AbortSignal;
}): Promise<ElectronSharedVerificationPageLike> {
  params.signal?.throwIfAborted();
  const { viewport, allowedOrigin, callbacks } = params;
  const partition = idlePartitions.pop() ?? `pm-shared-verify-${randomUUID()}`;
  const sess = session.fromPartition(partition, { cache: false });
  const pendingAssetChecks: Promise<void>[] = [];
  const checkedAssetPaths = new Set<string>();
  const seenHarmlessFailedUrls = new Set<string>();
  const seenCriticalFailedUrls = new Set<string>();
  const readHeaderValue = (
    headers: Record<string, string[]> | undefined,
    name: string,
  ): string | undefined => {
    if (!headers) return undefined;
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) {
        return Array.isArray(v) ? v[0] : String(v);
      }
    }
    return undefined;
  };

  sess.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  sess.setPermissionCheckHandler(() => false);

  sess.webRequest.onBeforeRequest((details, callback) => {
    if (isSameOriginUrl(details.url, allowedOrigin)) {
      callback({ cancel: false });
      return;
    }
    callbacks.onOfflineBlocked(`blocked external request: ${details.url}`);
    callback({ cancel: true });
  });

  sess.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = details.requestHeaders ?? {};
    const isSwScript = Object.entries(headers).some(
      ([k, v]) => k.toLowerCase() === "service-worker" && String(v).toLowerCase() === "script",
    );
    if (isSwScript) {
      callbacks.onOfflineBlocked(`blocked ServiceWorker script fetch: ${details.url}`);
      callback({ cancel: true });
      return;
    }
    callback({ cancel: false });
  });

  sess.webRequest.onCompleted((details) => {
    if (
      !details.url ||
      details.url.startsWith("data:") ||
      details.url.startsWith("blob:") ||
      details.url.startsWith("about:") ||
      !isSameOriginUrl(details.url, allowedOrigin)
    ) {
      return;
    }
    if (isHarmlessAssetPath(details.url)) {
      if (details.statusCode >= 400) seenHarmlessFailedUrls.add(details.url);
      return;
    }
    const contentType = readHeaderValue(details.responseHeaders, "content-type");
    const rawLen = readHeaderValue(details.responseHeaders, "content-length");
    const contentLength = rawLen !== undefined && /^\d+$/.test(rawLen) ? Number(rawLen) : undefined;
    const httpFailure = classifyHttpResponseAssetFailure({
      url: details.url,
      statusCode: details.statusCode,
      contentType,
      contentLength,
      resourceType: details.resourceType,
      allowedOrigin,
    });
    if (httpFailure?.blocking) {
      seenCriticalFailedUrls.add(details.url);
      callbacks.onMissingAsset(httpFailure.formatted);
      return;
    }
    if (details.statusCode >= 200 && details.statusCode < 300 && params.artifact) {
      const assetPath = new URL(details.url).pathname;
      if (checkedAssetPaths.has(assetPath)) return;
      checkedAssetPaths.add(assetPath);
      const checkPromise = inspectSealedArtifactBinaryAsset(params.artifact, details.url, allowedOrigin)
        .then((corrupt) => {
          if (corrupt?.blocking) {
            seenCriticalFailedUrls.add(details.url);
            callbacks.onMissingAsset(corrupt.formatted);
          }
        })
        .catch(() => {});
      pendingAssetChecks.push(checkPromise);
    }
  });

  sess.webRequest.onErrorOccurred?.((details) => {
    if (
      !details.url ||
      details.url.startsWith("data:") ||
      details.url.startsWith("blob:") ||
      details.url.startsWith("about:") ||
      !isSameOriginUrl(details.url, allowedOrigin)
    ) {
      return;
    }
    if (/ERR_ABORTED|ERR_BLOCKED_BY_CLIENT|NS_BINDING_ABORTED/i.test(details.error)) return;
    if (isHarmlessAssetPath(details.url)) {
      seenHarmlessFailedUrls.add(details.url);
      return;
    }
    const kind = classifyAssetUrlKind(details.url);
    if (kind === "harmless") return;
    seenCriticalFailedUrls.add(details.url);
    callbacks.onMissingAsset(
      `[MISSING_ASSET:${kind}] Network failure (${details.error}) loading ${sanitizeDiagnosticUrl(details.url, allowedOrigin)}`,
    );
  });

  const disableWebgl =
    !params.requiresWebGL &&
    !params.requireHardware3D &&
    (Boolean(params.forceCanvas2d) || (process.platform === "win32" && process.env.CI === "true"));

  const win = new BrowserWindow({
    show: false,
    width: viewport.width,
    height: viewport.height,
    useContentSize: true,
    enableLargerThanScreen: true,
    paintWhenInitiallyHidden: true,
    backgroundColor: "#0c131d",
    webPreferences: {
      session: sess,
      offscreen: {
        useSharedTexture: false,
        deviceScaleFactor: viewport.dpr,
      },
      webgl: !disableWebgl,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      backgroundThrottling: false,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  });
  win.webContents.setFrameRate(60);
  win.webContents.setAudioMuted(true);
  win.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-attach-webview", (ev) => ev.preventDefault());
  win.webContents.on("will-navigate", (ev, navUrl) => {
    if (!isSameOriginUrl(navUrl, allowedOrigin)) {
      ev.preventDefault();
      callbacks.onOfflineBlocked(`blocked navigation outside sealed origin: ${navUrl}`);
    }
  });
  win.webContents.on("console-message", ({ level, message, lineNumber, sourceId }) => {
    if (level === "error") {
      if (
        /Failed to load resource/i.test(message) &&
        ((sourceId && isHarmlessAssetPath(sourceId)) ||
          (seenHarmlessFailedUrls.size > 0 &&
            seenCriticalFailedUrls.size === 0 &&
            (!sourceId || seenHarmlessFailedUrls.has(sourceId))))
      ) {
        return;
      }
      const locSuffix =
        sourceId && lineNumber > 0 && !/Failed to load resource/i.test(message)
          ? ` @ ${sanitizeDiagnosticUrl(sourceId, allowedOrigin)}:${lineNumber}`
          : "";
      callbacks.onConsoleError(`${message}${locSuffix}`);
    }
  });

  let latestPaintImage: Electron.NativeImage | null = null;
  const getLatestPaint = () => latestPaintImage;
  win.webContents.on("paint", (_ev, _dirty, image) => {
    if (image && !image.isEmpty()) {
      latestPaintImage = image;
    }
  });

  const cdp = win.webContents.debugger;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= Promise.resolve().then(async () => {
    try {
      if (cdp.isAttached()) cdp.detach();
    } catch {
      // ignore detach errors during close
    }
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch {
      // ignore destroy errors
    }
    sess.webRequest.onBeforeRequest(null);
    sess.webRequest.onBeforeSendHeaders(null);
    sess.webRequest.onCompleted(null);
    sess.webRequest.onErrorOccurred?.(null);
    await Promise.allSettled(pendingAssetChecks);
    await sess.closeAllConnections();
    await sess.clearStorageData();
    await sess.clearData();
    idlePartitions.push(partition);
  });

  const cdpSend = async <T = unknown>(
    method: string,
    cdpParams?: Record<string, unknown>,
    timeoutMs = 10_000,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (signal?.aborted) throw makeAbortError();
    if (closing || win.isDestroyed()) throw new Error(`CDP "${method}" aborted: verification window closed`);
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (err: Error | null, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(value as T);
      };
      const timer = setTimeout(
        () => finish(new Error(`CDP "${method}" timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
      const onAbort = () => finish(makeAbortError());
      signal?.addEventListener("abort", onAbort, { once: true });
      Promise.resolve()
        .then(() => cdp.sendCommand(method, cdpParams))
        .then((res) => finish(null, res as T))
        .catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
    });
  };

  const goto: ElectronSharedVerificationPageLike["goto"] = async (url, timeoutMs, signal) => {
    if (signal?.aborted) throw makeAbortError();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(
        () => finish(new Error(`Electron shared verification navigation timeout after ${timeoutMs}ms`)),
        timeoutMs,
      );
      const onAbort = () => finish(makeAbortError());
      signal?.addEventListener("abort", onAbort, { once: true });
      Promise.resolve()
        .then(() => win.loadURL(url))
        .then(() => finish())
        .catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
    });
  };

  try {
    // Restore the offscreen viewport after Electron centers and clamps the native window.
    win.setContentSize(viewport.width, viewport.height);
    // The sandboxed render frame must exist before attaching the debugger.
    await goto("about:blank", 8_000, params.signal);
    cdp.attach("1.3");
    cdp.on("message", (_ev, method, payload) => {
      if (method === "Runtime.exceptionThrown") {
        callbacks.onPageError(formatCdpExceptionDetails(payload?.exceptionDetails, allowedOrigin));
      }
    });
    await cdpSend("Page.enable", undefined, 8_000, params.signal);
    await cdpSend("Runtime.enable", undefined, 8_000, params.signal);
    await cdpSend(
      "Page.addScriptToEvaluateOnNewDocument",
      { source: IN_PAGE_INSTALL_DELIVERY_HEALTH_PROBE_FN },
      8_000,
      params.signal,
    );
    await cdpSend("Page.addScriptToEvaluateOnNewDocument", { source: ELECTRON_OFFLINE_SCRIPT }, 8_000, params.signal);
    if (viewport.isMobile) {
      await cdpSend(
        "Emulation.setDeviceMetricsOverride",
        {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: viewport.dpr,
          mobile: true,
        },
        8_000,
        params.signal,
      );
      await cdpSend(
        "Emulation.setTouchEmulationEnabled",
        { enabled: true, maxTouchPoints: 5 },
        8_000,
        params.signal,
      );
    }
  } catch (err) {
    await close().catch(() => {});
    throw err;
  }

  return {
    goto,
    async evaluate<T>(expression: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<T> {
      const res = await cdpSend<{
        exceptionDetails?: { exception?: { description?: string }; text?: string };
        result?: { value?: unknown };
      }>(
        "Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true },
        timeoutMs,
        signal,
      );
      if (res?.exceptionDetails) {
        throw new Error(
          res.exceptionDetails.exception?.description ||
            res.exceptionDetails.text ||
            "Runtime.evaluate exception",
        );
      }
      return res?.result?.value as T;
    },
    async dispatchKey(rawKey, signal) {
      const spec = resolveCdpKeySpec(rawKey);
      await cdpSend(
        "Input.dispatchKeyEvent",
        {
          type: "rawKeyDown",
          key: spec.key,
          code: spec.code,
          windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
          nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
          ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
        },
        8_000,
        signal,
      );
      await sleep(20, signal);
      await cdpSend(
        "Input.dispatchKeyEvent",
        {
          type: "keyUp",
          key: spec.key,
          code: spec.code,
          windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
          nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
        },
        8_000,
        signal,
      );
    },
    async dispatchMouseClick(x, y, signal) {
      await cdpSend("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, 8_000, signal);
      await cdpSend(
        "Input.dispatchMouseEvent",
        { type: "mousePressed", x, y, button: "left", clickCount: 1 },
        8_000,
        signal,
      );
      await cdpSend(
        "Input.dispatchMouseEvent",
        { type: "mouseReleased", x, y, button: "left", clickCount: 1 },
        8_000,
        signal,
      );
    },
    async dispatchTouchTap(x, y, signal) {
      await cdpSend(
        "Input.dispatchTouchEvent",
        {
          type: "touchStart",
          touchPoints: [{ x, y, radiusX: 10, radiusY: 10, force: 1, id: 1 }],
        },
        8_000,
        signal,
      );
      await sleep(25, signal);
      await cdpSend(
        "Input.dispatchTouchEvent",
        { type: "touchEnd", touchPoints: [] },
        8_000,
        signal,
      );
    },
    async captureFramePng(signal) {
      if (signal?.aborted) throw makeAbortError();
      if (closing || win.isDestroyed()) return null;
      latestPaintImage = null;
      try {
        win.webContents.invalidate();
      } catch {
        // ignore invalidate errors
      }
      await sleep(20, signal);
      const deadline = Date.now() + 2_500;
      while (Date.now() < deadline) {
        if (signal?.aborted) throw makeAbortError();
        if (closing || win.isDestroyed()) return null;
        const paint = getLatestPaint();
        if (paint && !paint.isEmpty()) {
          const buf = paint.toPNG();
          if (buf.byteLength > 0) return buf;
        }
        try {
          const captured = await Promise.race([
            win.webContents.capturePage(),
            sleep(400, signal).then(() => null),
          ]);
          if (captured && !captured.isEmpty()) {
            const buf = captured.toPNG();
            if (buf.byteLength > 0) return buf;
          }
        } catch (err) {
          if ((err as Error).name === "AbortError") throw err;
        }
        await sleep(40, signal);
      }
      return null;
    },
    async drainPendingChecks() {
      await Promise.allSettled(pendingAssetChecks);
    },
    close,
  };
}

async function waitForPageReady(
  page: ElectronSharedVerificationPageLike,
  bootTimeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + bootTimeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const ready = await page
      .evaluate<boolean>(IN_PAGE_BOOT_READY_EXPR, Math.min(3_000, Math.max(250, deadline - Date.now())), signal)
      .catch((err) => {
        if ((err as Error).name === "AbortError") throw err;
        return false;
      });
    if (ready) return;
    await sleep(30, signal);
  }
  throw new Error(`Timed out waiting ${bootTimeoutMs}ms for window.__PRESSMAKE__ boot readiness`);
}

async function advanceElectronPageTicks(
  page: ElectronSharedVerificationPageLike,
  count: number,
  signal?: AbortSignal,
): Promise<void> {
  const advanced = await page.evaluate<boolean>(
    `(async () => {
      const game = globalThis.__PRESSMAKE__;
      if (!game || typeof game.step !== "function" || typeof game.getSnapshot !== "function") return false;
      const before = game.getSnapshot().tick;
      let remaining = ${JSON.stringify(count)};
      while (remaining > 0) {
        const batch = Math.min(remaining, 240);
        await game.step(batch);
        remaining -= batch;
      }
      return typeof before === "number" && game.getSnapshot().tick === before + ${JSON.stringify(count)};
    })()`,
    15_000,
    signal,
  );
  if (!advanced) {
    throw new Error("Game did not acknowledge deterministic tick advancement");
  }
}

async function locateSelectorCenter(
  page: ElectronSharedVerificationPageLike,
  selector: string,
  signal?: AbortSignal,
): Promise<{ readonly visible: boolean; readonly x: number; readonly y: number }> {
  return page.evaluate<{ readonly visible: boolean; readonly x: number; readonly y: number }>(
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { visible: false, x: 0, y: 0 };
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const visible =
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity) > 0 &&
        rect.width > 0 &&
        rect.height > 0;
      return {
        visible,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      };
    })()`,
    5_000,
    signal,
  );
}

async function dispatchRealElectronAction(params: {
  readonly page: ElectronSharedVerificationPageLike;
  readonly viewport: ElectronSharedVerificationViewport;
  readonly actionId: string;
  readonly binding?: BrowserActionBinding;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { page, viewport, actionId, binding, signal } = params;
  const selector = binding?.selector ?? `[data-action="${actionId}"]`;
  const loc = await locateSelectorCenter(page, selector, signal).catch(() => ({
    visible: false,
    x: 0,
    y: 0,
  }));

  if (viewport.isMobile) {
    let tapPoint: { x: number; y: number } | null = loc.visible ? { x: loc.x, y: loc.y } : null;
    if (!tapPoint && binding?.normalizedPoint) {
      tapPoint = {
        x: Math.round(binding.normalizedPoint[0] * viewport.width),
        y: Math.round(binding.normalizedPoint[1] * viewport.height),
      };
    }
    if (tapPoint) {
      await page.dispatchTouchTap(tapPoint.x, tapPoint.y, signal);
      return;
    }
    throw new Error(`No touch target for browser action "${actionId}"`);
  }

  const explicitKey = binding?.key ?? DEFAULT_ACTION_KEYS[actionId];
  if (explicitKey) {
    await page.dispatchKey(explicitKey, signal);
    return;
  }
  if (loc.visible) {
    await page.dispatchMouseClick(loc.x, loc.y, signal);
    return;
  }
  if (binding?.normalizedPoint) {
    await page.dispatchMouseClick(
      Math.round(binding.normalizedPoint[0] * viewport.width),
      Math.round(binding.normalizedPoint[1] * viewport.height),
      signal,
    );
    return;
  }
  throw new Error(`No desktop binding for browser action "${actionId}"`);
}

/**
 * Production shared browser verification transport backed directly by Electron's
 * offscreen `BrowserWindow` + CDP (ZERO `playwright-core` dependency), wired into
 * `StudioWorkerBridge` -> `StudioHost.runFullShipVerification` for packaged Desktop builds.
 */
export function createElectronSharedVerificationTransport(
  options: ElectronSharedVerificationOptions = {},
): SharedBrowserVerificationTransport {
  const createPage =
    options.createPage ??
    ((params) =>
      createElectronOffscreenPage({
        ...params,
        ...(options.forceCanvas2d !== undefined ? { forceCanvas2d: options.forceCanvas2d } : {}),
      }));

  return {
    driverKind: "browser_electron",
    driverVersion: ELECTRON_SHARED_VERIFICATION_DRIVER_VERSION,

    async resolveEnvironmentProfile(input, signal): Promise<VerificationEnvironmentProfile> {
      signal?.throwIfAborted();
      const electronVer = process.versions.electron || "unknown";
      const chromeVer = process.versions.chrome || "unknown";
      const page = await createPage({
        ...input,
        viewport: DUAL_VIEWPORTS[0],
        allowedOrigin: "about:blank",
        callbacks: {
          onConsoleError: () => {},
          onPageError: () => {},
          onMissingAsset: () => {},
          onOfflineBlocked: () => {},
        },
        ...(signal ? { signal } : {}),
      });
      let probe: RuntimeProbeResult;
      try {
        probe = await page.evaluate<RuntimeProbeResult>(IN_PAGE_PROBE_RUNTIME_FN, 5_000, signal);
      } finally {
        await page.close();
      }
      signal?.throwIfAborted();
      const renderMode = probe.renderer ? classifyRenderMode(probe.renderer) : probe.webgl2Available ? "unknown" : "none";
      if (input.requiresWebGL && !probe.renderer && !probe.webgl2Available) {
        throw new Error("Shared browser verification requires an available WebGL context");
      }
      if (input.requireHardware3D && renderMode !== "hardware") {
        throw new Error("Shared browser verification requires hardware-accelerated WebGL");
      }
      const fingerprint = sha256Hex(
        canonicalJson({
          arch: process.arch,
          osRelease: release(),
          electron: electronVer,
          chrome: chromeVer,
          renderer: probe.renderer ?? null,
          vendor: probe.vendor ?? null,
          webgl2: Boolean(probe.webgl2Available),
          forceCanvas2d: Boolean(options.forceCanvas2d),
          requiresWebGL: input.requiresWebGL,
          requireHardware3D: Boolean(input.requireHardware3D),
        }),
      );
      return VerificationEnvironmentProfileSchema.parse({
        driverKind: "browser_electron",
        os: process.platform,
        browserVersion: `electron-${electronVer}/chromium-${chromeVer}`,
        deviceClass: "desktop_viewport_emulation",
        viewport: "desktop_and_mobile",
        renderMode,
        gpuRenderer: `${probe.renderer?.slice(0, 90) || "electron-osr"};${fingerprint}`,
        inputMode: "keyboard_mouse_and_touch",
        isRealTargetDevice: false,
      });
    },

    async runMilestones(
      request: SharedBrowserVerificationTransportRequest,
      signal?: AbortSignal,
    ): Promise<readonly VerificationMilestoneObservation[]> {
      signal?.throwIfAborted();
      const bootTimeoutMs = Math.max(2_000, request.bootTimeoutMs ?? 12_000);
      let server: SealedArtifactServer | null = null;
      const activePages = new Set<ElectronSharedVerificationPageLike>();
      const onAbort = () => {
        for (const p of activePages) {
          void p.close().catch(() => {});
        }
        void server?.close().catch(() => {});
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        server = await startSealedArtifactServer(request.artifact, {
          mode: "playtest",
          ...(signal ? { signal } : {}),
        });
        signal?.throwIfAborted();

        const allowedOrigin = new URL(server.baseUrl).origin;
        const observations: VerificationMilestoneObservation[] = [];

        for (const spec of request.milestones) {
          signal?.throwIfAborted();
          if (!spec.applicable) continue;

          const consoleErrors: string[] = [];
          const pageErrors: string[] = [];
          const missingAssets: string[] = [];
          let offlineBlocked = false;
          let primaryObs: InPageObservationPayload | null = null;
          let idleMetrics: Record<string, unknown> | undefined;
          let mobileObservation: VerificationMilestoneObservation | undefined;
          let viewportCountOk = 0;

          for (const vp of DUAL_VIEWPORTS) {
            signal?.throwIfAborted();
            const runSinglePass = async (replayEvents: boolean): Promise<InPageObservationPayload> => {
              const page = await createPage({
                viewport: vp,
                allowedOrigin,
                requiresWebGL: request.requiresWebGL,
                ...(request.requireHardware3D !== undefined
                  ? { requireHardware3D: request.requireHardware3D }
                  : {}),
                artifact: request.artifact,
                callbacks: {
                  onConsoleError: (msg) => consoleErrors.push(`[${vp.id}] ${msg}`),
                  onPageError: (msg) => pageErrors.push(`[${vp.id}] ${msg}`),
                  onMissingAsset: (msg) => missingAssets.push(`[${vp.id}] ${msg}`),
                  onOfflineBlocked: (msg) => {
                    offlineBlocked = true;
                    consoleErrors.push(`[${vp.id}] ${msg}`);
                  },
                },
                ...(signal ? { signal } : {}),
              });
              activePages.add(page);
              try {
                signal?.throwIfAborted();
                const scene = spec.sceneId ?? request.startSceneId;
                const navUrl = `${server!.baseUrl}/?seed=${request.seed}&scene=${encodeURIComponent(scene)}`;
                await page.goto(navUrl, bootTimeoutMs, signal);
                await waitForPageReady(page, bootTimeoutMs, signal);
                await page.evaluate(
                  `(() => { globalThis.__PRESSMAKE__?.beginDeterministicVerification?.(); })()`,
                  5_000,
                  signal,
                );

                const bookmarkPayload = request.bookmarksByMilestone?.[spec.milestone];
                if (spec.bookmarkId && bookmarkPayload?.bookmarkId !== spec.bookmarkId) {
                  throw new Error(`Missing browser bookmark "${spec.bookmarkId}"`);
                }
                if (bookmarkPayload) {
                  await page.evaluate(
                    `(async () => {
                      const bm = ${JSON.stringify(bookmarkPayload)};
                      const game = globalThis.__PRESSMAKE__;
                      if (!game || typeof game.restoreBookmark !== "function" || !Number.isSafeInteger(bm.tick)) {
                        throw new Error("Browser bookmark restore is unavailable");
                      }
                      const ok = await game.restoreBookmark(bm);
                      if (ok === false || game.getSnapshot?.().tick !== bm.tick) {
                        throw new Error("Browser bookmark restore failed");
                      }
                    })()`,
                    8_000,
                    signal,
                  );
                }

                const sortedEvents = replayEvents
                  ? [...spec.actionTrace.events].sort((a, b) => a.tick - b.tick)
                  : [];
                const initialObs = await page.evaluate<InPageObservationPayload>(
                  IN_PAGE_READ_OBSERVATION_EXPR,
                  8_000,
                  signal,
                );
                const pureCanvasSamples: CanvasCredibilitySample[] = [];
                if (replayEvents) {
                  const rawInitialCanvas = await page
                    .evaluate<unknown>(IN_PAGE_SAMPLE_PURE_CANVAS_FN, 3_000, signal)
                    .catch((err) => {
                      if ((err as Error).name === "AbortError") throw err;
                      return null;
                    });
                  const parsedInitialCanvas = parsePureCanvasSample(rawInitialCanvas);
                  if (parsedInitialCanvas?.readable) {
                    pureCanvasSamples.push({
                      ...parsedInitialCanvas,
                      phase: initialObs.phase ?? parsedInitialCanvas.phase,
                      tick: initialObs.tick,
                      inputExercised: false,
                    });
                  }
                }
                const startTick = initialObs.tick;
                const endTick = startTick + spec.actionTrace.totalTicks;
                let currentTick = startTick;
                for (const ev of sortedEvents) {
                  if (ev.tick <= startTick || ev.tick > endTick || ev.released || ev.value !== 1) {
                    throw new Error(
                      `Unsupported browser action or action outside replay window: "${ev.actionId}" at tick ${ev.tick}`,
                    );
                  }
                  const beforeActionTick = ev.tick - 1;
                  if (beforeActionTick > currentTick) {
                    await advanceElectronPageTicks(page, beforeActionTick - currentTick, signal);
                    currentTick = beforeActionTick;
                  }
                  const binding = request.actionBindings?.[ev.actionId];
                  await dispatchRealElectronAction({
                    page,
                    viewport: vp,
                    actionId: ev.actionId,
                    ...(binding ? { binding } : {}),
                    ...(signal ? { signal } : {}),
                  });
                }

                const remainingTicks = endTick - currentTick;
                if (remainingTicks > 0) {
                  await advanceElectronPageTicks(page, remainingTicks, signal);
                }
                const final = await page.evaluate<InPageObservationPayload>(
                  IN_PAGE_READ_OBSERVATION_EXPR,
                  8_000,
                  signal,
                );
                if (final.tick !== endTick) throw new Error("Game advanced outside the verification clock");

                if (replayEvents) {
                  let canvasRect: ReturnType<typeof parseCanvasFrameRect> = null;
                  let pngBytes: Buffer | null = null;
                  if (page.captureFramePng) {
                    const rawRect = await page.evaluate<unknown>(IN_PAGE_FIND_LARGEST_CANVAS_RECT_FN, 3_000, signal)
                      .catch((err) => {
                        if ((err as Error).name === "AbortError") throw err;
                        return null;
                      });
                    canvasRect = parseCanvasFrameRect(rawRect);
                    pngBytes = await page.captureFramePng(signal).catch((err) => {
                      if ((err as Error).name === "AbortError") throw err;
                      return null;
                    });
                  }
                  const rawHealth = await page
                    .evaluate<unknown>(IN_PAGE_READ_DELIVERY_HEALTH_PROBE_FN, 3_000, signal)
                    .catch((err) => {
                      if ((err as Error).name === "AbortError") throw err;
                      return null;
                    });
                  const runtimeHealth = parseInPageDeliveryHealthSnapshot(rawHealth);
                  await page.drainPendingChecks?.();
                  const extraHealth = collectInPageHealthFailures({
                    snapshot: runtimeHealth,
                    viewportId: vp.id,
                    allowedOrigin,
                    existingPageErrors: pageErrors,
                    existingConsoleErrors: consoleErrors,
                    existingMissingAssets: missingAssets,
                  });
                  for (const pe of extraHealth.extraPageErrors) pageErrors.push(pe);
                  for (const ma of extraHealth.extraMissingAssets) missingAssets.push(ma);

                  if (page.captureFramePng) {
                    if (!pngBytes) {
                      pageErrors.push(
                        `[${vp.id}] [BLANK_FRAME:NEVER_DRAWN] Failed to capture rendered frame for blank-canvas check`,
                      );
                    } else {
                      const decoded = decodeStandardPngRgba(pngBytes);
                      const canvasCheck = assessNonBlankCanvasFrame(decoded, canvasRect, vp, runtimeHealth);
                      if (!canvasCheck.nonBlank) {
                        pageErrors.push(
                          `[${vp.id}] [BLANK_FRAME:${canvasCheck.classification.toUpperCase()}] ${canvasCheck.reason ?? "Canvas appears blank or uniform"}`,
                        );
                      }
                    }
                  } else if (runtimeHealth?.webglContextLost) {
                    pageErrors.push(
                      `[${vp.id}] [BLANK_FRAME:CONTEXT_LOST] WebGL rendering context lost during shared verification`,
                    );
                  }

                  const [rawUiAudit, rawFinalCanvas] = await Promise.all([
                    page.evaluate<unknown>(IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN, 3_000, signal).catch((err) => {
                      if ((err as Error).name === "AbortError") throw err;
                      return null;
                    }),
                    page.evaluate<unknown>(IN_PAGE_SAMPLE_PURE_CANVAS_FN, 3_000, signal).catch((err) => {
                      if ((err as Error).name === "AbortError") throw err;
                      return null;
                    }),
                  ]);
                  const parsedFinalCanvas = parsePureCanvasSample(rawFinalCanvas);
                  if (parsedFinalCanvas?.readable) {
                    pureCanvasSamples.push({
                      ...parsedFinalCanvas,
                      phase: final.phase ?? parsedFinalCanvas.phase,
                      tick: final.tick,
                      inputExercised: sortedEvents.length > 0,
                      ...(runtimeHealth?.webglContextLost ? { webglContextLost: true } : {}),
                    });
                  }
                  const uiLayoutAudit = evaluateUiLayoutAudit(rawUiAudit, {
                    viewport: vp.id,
                    phase: final.phase ?? "playing",
                    tick: final.tick,
                    artifactDigestHex: request.artifact.artifactDigestHex,
                    pureCanvasSamples,
                    inputExercised: sortedEvents.length > 0,
                  });
                  if (uiLayoutAudit?.probeDetected) {
                    const fixHints = uiLayoutAudit.fixHints ?? [];
                    const blockingFindings = (uiLayoutAudit.findings ?? []).filter((f) => f.severity === "blocking");
                    for (const finding of blockingFindings.slice(0, 5)) {
                      pageErrors.push(
                        `[${vp.id}] [UI_LAYOUT:${finding.code}] target=${finding.target}` +
                          (finding.blocker ? ` blocker=${finding.blocker}` : "") +
                          ` rect=[${finding.rectCss.join(",")}] safeRect=[${finding.safeRectCss.join(",")}] hint=${finding.hint}`,
                      );
                    }
                    return {
                      ...final,
                      metrics: {
                        ...final.metrics,
                        uiLayoutAudit,
                        ...(fixHints.length > 0
                          ? { uiLayoutFixHints: fixHints, uiLayoutRepairGuidance: UI_LAYOUT_REPAIR_GUARDRAIL }
                          : {}),
                      },
                    };
                  }
                }
                return final;
              } finally {
                try {
                  await page.close();
                } finally {
                  activePages.delete(page);
                }
              }
            };

            const baseline = spec.assertions.some((a) => a.operator === "changed_from_idle")
              ? await runSinglePass(false)
              : undefined;
            const obs = await runSinglePass(true);
            viewportCountOk += 1;
            const existingPrimary = primaryObs as InPageObservationPayload | null;
            if (vp.id === "desktop") {
              primaryObs = obs;
              idleMetrics = baseline?.metrics;
            } else if (existingPrimary) {
              mobileObservation = {
                ...obs,
                driverKind: "browser_electron",
                milestone: spec.milestone,
                ...(baseline ? { idleMetrics: baseline.metrics } : {}),
              };
              const desktopHints = Array.isArray(existingPrimary.metrics.uiLayoutFixHints)
                ? (existingPrimary.metrics.uiLayoutFixHints as readonly UiLayoutAuditIssue[])
                : [];
              const mobileHints = Array.isArray(obs.metrics.uiLayoutFixHints)
                ? (obs.metrics.uiLayoutFixHints as readonly UiLayoutAuditIssue[])
                : [];
              const combinedUiLayoutFixHints = rankAndCapUiLayoutFixHints([...desktopHints, ...mobileHints], 5);
              primaryObs = {
                ...existingPrimary,
                metrics: {
                  ...existingPrimary.metrics,
                  mobileViewportVerified: true,
                  mobileTick: obs.tick,
                  mobileMetrics: obs.metrics,
                  viewportsVerified: viewportCountOk,
                  ...(combinedUiLayoutFixHints.length > 0
                    ? {
                        uiLayoutFixHints: combinedUiLayoutFixHints,
                        uiLayoutRepairGuidance: UI_LAYOUT_REPAIR_GUARDRAIL,
                      }
                    : {}),
                },
              };
            }
          }

          const blockedProxyEgress = server
            .getBlockedEgress()
            .filter((entry) => PAGE_LEVEL_PROXY_EGRESS.test(entry));
          if (blockedProxyEgress.length > 0) {
            offlineBlocked = true;
            for (const entry of blockedProxyEgress) {
              consoleErrors.push(`[egress-proxy] ${entry}`);
            }
          }

          const obsData = primaryObs ?? {
            tick: 0,
            elapsedSec: 0,
            metrics: {},
            events: [],
          };
          observations.push({
            driverKind: "browser_electron",
            milestone: spec.milestone,
            tick: obsData.tick,
            elapsedSec: obsData.elapsedSec,
            ...(obsData.phase ? { phase: obsData.phase } : {}),
            metrics: obsData.metrics,
            ...(idleMetrics ? { idleMetrics } : {}),
            events: obsData.events,
            ...(obsData.paramValues ? { paramValues: obsData.paramValues } : {}),
            ...(obsData.entityProps ? { entityProps: obsData.entityProps } : {}),
            ...(obsData.assetSlots ? { assetSlots: obsData.assetSlots } : {}),
            ...(consoleErrors.length > 0 ? { consoleErrors } : {}),
            ...(pageErrors.length > 0 ? { pageErrors } : {}),
            ...(missingAssets.length > 0 ? { missingAssets } : {}),
            ...(offlineBlocked ? { offlineBlocked: true } : {}),
            ...(mobileObservation ? { mobileObservation } : {}),
          });
        }

        return observations;
      } finally {
        signal?.removeEventListener("abort", onAbort);
        await Promise.allSettled([...activePages].map((p) => p.close()));
        await server?.close().catch(() => {});
      }
    },
  };
}
