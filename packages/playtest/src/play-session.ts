import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import {
  GameSnapshotSchema,
  isConsoleErrorWaived,
  type BuiltArtifact,
  type GameSnapshot,
  type SceneAuditPolicy,
  type SceneAuditViewportReport,
  type ViewportPreset,
} from "@pressmake/protocol";
import { chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN } from "./core-assertions.js";
import { decodeStandardPngRgba } from "./png.js";
import {
  IN_PAGE_RUN_SCENE_AUDIT_FN,
  IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN,
  analyzePngVisualMetrics,
  computePngMotionDelta,
  parseSceneAuditViewportReport,
  parseUiLayoutAuditReport,
  type UiLayoutAuditReport,
  type VisualFrameMetrics,
} from "./quality-gate.js";
import {
  IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN,
  IN_PAGE_READ_HOST_AUDIO_PROBE_FN,
  parseHostAudioObservation,
  type HostAudioObservation,
} from "./representative-audio.js";
import { startSealedArtifactServer, type SealedArtifactServer } from "./server.js";

export type PlaySessionViewportId = "desktop" | "mobile";

export const PLAY_SESSION_VIEWPORTS: Record<PlaySessionViewportId, ViewportPreset> = {
  desktop: { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
  mobile: { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
};

export const DEFAULT_PLAY_SESSION_MAX_CONCURRENT = 2;
export const DEFAULT_PLAY_SESSION_IDLE_TTL_MS = 5 * 60_000;
export const PLAY_SESSION_MAX_KEY_HOLD_MS = 4000;
export const PLAY_SESSION_DEFAULT_KEY_HOLD_MS = 180;
export const PLAY_SESSION_MAX_WAIT_MS = 5000;
export const PLAY_SESSION_MAX_BURST_COUNT = 4;
export const PLAY_SESSION_MIN_INTERVAL_MS = 100;
export const PLAY_SESSION_MAX_INTERVAL_MS = 1500;
export const PLAY_SESSION_DEFAULT_INTERVAL_MS = 250;

export interface PlaySessionInteractiveElement {
  selector: string;
  label: string;
  role: string;
  tag: string;
  disabled: boolean;
  rect: { x: number; y: number; width: number; height: number };
}

export type PlaySessionDebugCommand = "reset" | "setSeed" | "step" | "warp";

export type PlaySessionAction =
  | {
      type: "click";
      selector?: string;
      label?: string;
      x?: number;
      y?: number;
      button?: "left" | "right" | "middle";
      doubleClick?: boolean;
    }
  | {
      type: "key";
      code: string;
      holdMs?: number;
    }
  | {
      type: "drag";
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      steps?: number;
      holdMs?: number;
    }
  | {
      type: "wait";
      ms: number;
    }
  | {
      type: "viewport";
      viewport: PlaySessionViewportId;
    }
  | {
      type: "debug";
      command: PlaySessionDebugCommand;
      seed?: number;
      ticks?: number;
      input?: Record<string, unknown>;
      target?: string | Record<string, unknown>;
      level?: string | number;
      phase?: string;
      args?: unknown;
    };

export interface PlaySessionActionStepResult {
  index: number;
  type: PlaySessionAction["type"];
  ok: boolean;
  detail?: string;
  error?: string;
  debugSupported?: boolean;
  result?: unknown;
}

export interface OpenPlaytestSessionArgs {
  artifact: BuiltArtifact;
  viewport?: PlaySessionViewportId;
  seed?: number;
  sceneId?: string;
  requiresWebGL?: boolean;
  bootTimeoutMs?: number;
  waivedConsolePatterns?: readonly string[];
  sceneAuditPolicy?: SceneAuditPolicy;
  signal?: AbortSignal;
}

export interface OpenPlaytestSessionResult {
  sessionId: string;
  viewport: PlaySessionViewportId;
  url: string;
  snapshot: GameSnapshot | null;
  interactiveElements: PlaySessionInteractiveElement[];
  consoleErrors: string[];
  pageErrors: string[];
}

export interface ActPlaytestSessionArgs {
  sessionId: string;
  actions: readonly PlaySessionAction[];
  signal?: AbortSignal;
}

export interface ActPlaytestSessionResult {
  sessionId: string;
  viewport: PlaySessionViewportId;
  snapshot: GameSnapshot | null;
  interactiveElements: PlaySessionInteractiveElement[];
  consoleErrors: string[];
  pageErrors: string[];
  hostAudio?: HostAudioObservation;
  actionResults: PlaySessionActionStepResult[];
}

export interface InspectPlaytestSessionArgs {
  sessionId: string;
  signal?: AbortSignal;
}

export interface InspectPlaytestSessionResult {
  sessionId: string;
  viewport: PlaySessionViewportId;
  url: string;
  snapshot: GameSnapshot | null;
  interactiveElements: PlaySessionInteractiveElement[];
  uiLayoutAudit?: UiLayoutAuditReport;
  sceneAudit?: SceneAuditViewportReport;
  hostAudio?: HostAudioObservation;
  consoleErrors: string[];
  pageErrors: string[];
}

export interface CapturePlaytestSessionArgs {
  sessionId: string;
  burstCount?: number;
  intervalMs?: number;
  signal?: AbortSignal;
}

export interface CapturePlaytestSessionFrame {
  index: number;
  timestampMs: number;
  buffer: Buffer;
  dataUrl: string;
  metrics: VisualFrameMetrics;
}

export interface CapturePlaytestSessionResult {
  sessionId: string;
  viewport: PlaySessionViewportId;
  buffer: Buffer;
  dataUrl: string;
  visualMetrics: VisualFrameMetrics;
  frames: CapturePlaytestSessionFrame[];
  motionDeltas: number[];
  snapshot: GameSnapshot | null;
  hostAudio?: HostAudioObservation;
  consoleErrors: string[];
  pageErrors: string[];
}

export interface ClosePlaytestSessionArgs {
  sessionId: string;
}

export interface ClosePlaytestSessionResult {
  sessionId: string;
  closed: boolean;
}

export interface PlaytestSessionManagerOptions {
  maxSessions?: number;
  idleTtlMs?: number;
  executablePath?: string;
  headless?: boolean;
  requireHardware3D?: boolean;
  signal?: AbortSignal;
  now?: () => number;
  onSessionClosed?: (sessionId: string) => void;
}

interface ActivePlaySession {
  readonly sessionId: string;
  readonly artifact: BuiltArtifact;
  readonly server: SealedArtifactServer;
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly allowedOrigin: string;
  readonly url: string;
  readonly waivedConsolePatterns?: readonly string[];
  readonly sceneAuditPolicy?: SceneAuditPolicy;
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  viewport: PlaySessionViewportId;
  hasTouchEmulated: boolean;
  lastActivityAt: number;
  inFlight: number;
  closed: boolean;
  closing?: Promise<void>;
  removeOpenAbortListener?: () => void;
  queue: Promise<void>;
}

const MAX_CAPTURED_ERRORS = 80;
const OPERATION_TIMEOUT_MS = 60_000;

function isSameOrigin(rawUrl: string, origin: string): boolean {
  try {
    return new URL(rawUrl).origin === origin;
  } catch {
    return false;
  }
}

function makeAbortError(message = "Playtest session aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

function pushBounded(target: string[], msg: string): void {
  if (target.length < MAX_CAPTURED_ERRORS) {
    target.push(msg.slice(0, 2048));
  }
}

function clampInt(raw: number | undefined, min: number, max: number, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error(`${name} must be a finite number`);
  }
  return Math.max(min, Math.min(max, Math.round(raw)));
}

function assertNormalizedCoord(raw: number | undefined, name: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    throw new Error(`${name} must be a finite number in [0, 1]`);
  }
  return raw;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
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

/**
 * Browser-evaluated scanner returning visible, interactive DOM controls with deterministic CSS selectors.
 */
export const IN_PAGE_SCAN_INTERACTIVE_ELEMENTS_FN = String.raw`(() => {
  try {
    const doc = typeof document !== "undefined" ? document : null;
    if (!doc || !doc.body) return [];
    const styleOf = typeof getComputedStyle === "function" ? getComputedStyle : null;
    const docEl = doc.documentElement;
    const vw = (docEl && docEl.clientWidth) || (typeof innerWidth === "number" ? innerWidth : 0);
    const vh = (docEl && docEl.clientHeight) || (typeof innerHeight === "number" ? innerHeight : 0);
    const escapeCss = (val) => {
      if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(val);
      return String(val).replace(/([^a-zA-Z0-9_-])/g, "\\$1");
    };
    const isVisible = (el) => {
      let cur = el;
      while (cur && cur !== docEl) {
        if (cur.hidden === true) return false;
        if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return false;
        const st = styleOf ? styleOf(cur) : null;
        if (st && (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse" || Number(st.opacity) <= 0.05)) {
          return false;
        }
        cur = cur.parentElement;
      }
      return true;
    };
    const isUnique = (sel) => {
      try { return doc.querySelectorAll(sel).length === 1; } catch { return false; }
    };
    const buildSelector = (el) => {
      if (el.id) {
        const idSel = "#" + escapeCss(el.id);
        if (isUnique(idSel)) return idSel;
      }
      const tag = String(el.tagName || "div").toLowerCase();
      for (const attr of ["data-pm-action", "data-touch", "data-control", "data-upgrade", "data-dir", "data-direction", "name"]) {
        const val = el.getAttribute ? el.getAttribute(attr) : null;
        if (val) {
          const attrSel = tag + "[" + attr + "=" + JSON.stringify(val) + "]";
          if (isUnique(attrSel)) return attrSel;
        }
      }
      const parts = [];
      let cur = el;
      while (cur && cur !== doc.body && cur !== docEl && parts.length < 6) {
        if (cur.id) {
          const idSel = "#" + escapeCss(cur.id);
          if (isUnique(idSel)) {
            parts.unshift(idSel);
            break;
          }
        }
        const cTag = String(cur.tagName || "div").toLowerCase();
        let idx = 1;
        let sib = cur.previousElementSibling;
        while (sib) {
          if (String(sib.tagName || "").toLowerCase() === cTag) idx += 1;
          sib = sib.previousElementSibling;
        }
        parts.unshift(cTag + ":nth-of-type(" + idx + ")");
        cur = cur.parentElement;
      }
      const joined = parts.join(" > ");
      return joined || tag;
    };
    const labelOf = (el) => {
      const raw =
        (el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder"))) ||
        el.innerText ||
        el.textContent ||
        ("value" in el && typeof el.value === "string" ? el.value : "") ||
        el.id ||
        String(el.tagName || "").toLowerCase();
      return String(raw).replace(/\s+/g, " ").trim().slice(0, 80);
    };
    const candidates = doc.querySelectorAll(
      'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="slider"], [data-touch], [data-control], [data-pm-action], [data-dir], [data-direction], [tabindex]:not([tabindex="-1"]), [onclick]'
    );
    const seen = new Set();
    const out = [];
    for (let i = 0; i < candidates.length && out.length < 60; i += 1) {
      const el = candidates[i];
      if (!el || seen.has(el) || typeof el.getBoundingClientRect !== "function") continue;
      seen.add(el);
      if (!isVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (!rect || rect.width < 1 || rect.height < 1) continue;
      if (vw > 0 && vh > 0 && (rect.right <= 0 || rect.left >= vw || rect.bottom <= 0 || rect.top >= vh)) continue;
      const tag = String(el.tagName || "").toLowerCase();
      const role = String((el.getAttribute && el.getAttribute("role")) || (tag === "a" ? "link" : tag));
      out.push({
        selector: buildSelector(el),
        label: labelOf(el),
        role,
        tag,
        disabled: Boolean(el.disabled || (el.getAttribute && el.getAttribute("aria-disabled") === "true")),
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      });
    }
    return out;
  } catch {
    return [];
  }
})()`;

function parseInteractiveElements(raw: unknown): PlaySessionInteractiveElement[] {
  if (!Array.isArray(raw)) return [];
  const out: PlaySessionInteractiveElement[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rect = rec.rect && typeof rec.rect === "object" ? (rec.rect as Record<string, unknown>) : null;
    if (typeof rec.selector !== "string" || !rec.selector || !rect) continue;
    const x = typeof rect.x === "number" && Number.isFinite(rect.x) ? rect.x : 0;
    const y = typeof rect.y === "number" && Number.isFinite(rect.y) ? rect.y : 0;
    const width = typeof rect.width === "number" && Number.isFinite(rect.width) ? rect.width : 0;
    const height = typeof rect.height === "number" && Number.isFinite(rect.height) ? rect.height : 0;
    out.push({
      selector: rec.selector,
      label: typeof rec.label === "string" ? rec.label : "",
      role: typeof rec.role === "string" ? rec.role : "element",
      tag: typeof rec.tag === "string" ? rec.tag : "div",
      disabled: rec.disabled === true,
      rect: { x, y, width, height },
    });
  }
  return out;
}

function computeMotionDeltaSafe(pngA: Buffer, pngB: Buffer): number {
  const a = decodeStandardPngRgba(pngA);
  const b = decodeStandardPngRgba(pngB);
  if (a.width === b.width && a.height === b.height) {
    return computePngMotionDelta(pngA, pngB);
  }
  const cols = Math.min(96, Math.max(1, Math.min(a.width, b.width)));
  const rows = Math.min(54, Math.max(1, Math.min(a.height, b.height)));
  let sumDiff = 0;
  let count = 0;
  for (let gy = 0; gy < rows; gy += 1) {
    const ay = Math.min(a.height - 1, Math.floor(((gy + 0.5) * a.height) / rows));
    const by = Math.min(b.height - 1, Math.floor(((gy + 0.5) * b.height) / rows));
    for (let gx = 0; gx < cols; gx += 1) {
      const ax = Math.min(a.width - 1, Math.floor(((gx + 0.5) * a.width) / cols));
      const bx = Math.min(b.width - 1, Math.floor(((gx + 0.5) * b.width) / cols));
      const ia = (ay * a.width + ax) * a.channels;
      const ib = (by * b.width + bx) * b.channels;
      const alphaA = a.channels === 4 ? a.pixels[ia + 3]! / 255 : 1;
      const alphaB = b.channels === 4 ? b.pixels[ib + 3]! / 255 : 1;
      for (let c = 0; c < 3; c += 1) {
        sumDiff += Math.abs(a.pixels[ia + c]! * alphaA - b.pixels[ib + c]! * alphaB) / 765;
      }
      count += 1;
    }
  }
  return Number((count > 0 ? sumDiff / count : 0).toFixed(4));
}

async function readSnapshotNullable(page: Page): Promise<GameSnapshot | null> {
  try {
    const raw = await page.evaluate(() => {
      const hook = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => unknown } }).__PRESSMAKE__;
      return hook?.getSnapshot ? hook.getSnapshot() : null;
    });
    if (!raw) return null;
    const parsed = GameSnapshotSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function scanInteractiveElementsSafe(page: Page): Promise<PlaySessionInteractiveElement[]> {
  try {
    const raw = await page.evaluate(IN_PAGE_SCAN_INTERACTIVE_ELEMENTS_FN);
    return parseInteractiveElements(raw);
  } catch {
    return [];
  }
}

async function readHostAudioSafe(page: Page): Promise<HostAudioObservation | undefined> {
  try {
    const raw = await page.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN);
    return parseHostAudioObservation(raw);
  } catch {
    return undefined;
  }
}

async function dispatchTouchTapAtPoint(context: BrowserContext, page: Page, x: number, y: number): Promise<void> {
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y, radiusX: 12, radiusY: 12, force: 1, id: 1 }],
    });
    await page.waitForTimeout(40);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function setTouchEmulationSafe(context: BrowserContext, page: Page, enabled: boolean): Promise<void> {
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send("Emulation.setTouchEmulationEnabled", {
      enabled,
      ...(enabled ? { maxTouchPoints: 5 } : {}),
    });
  } catch {
    // Best-effort when toggling viewport mid-session
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function firstVisibleLocator(locator: Locator, maxScan = 12): Promise<Locator | null> {
  const count = await locator.count().catch(() => 0);
  const limit = Math.min(count, maxScan);
  for (let i = 0; i < limit; i += 1) {
    const item = locator.nth(i);
    if (await item.isVisible().catch(() => false)) {
      return item;
    }
  }
  return null;
}

async function findVisibleLocatorByLabel(page: Page, label: string): Promise<Locator | null> {
  const trimmed = label.trim();
  if (!trimmed) return null;
  const candidates: Locator[] = [
    page.getByRole("button", { name: trimmed, exact: true }),
    page.getByRole("link", { name: trimmed, exact: true }),
    page.getByText(trimmed, { exact: true }),
    page.getByRole("button", { name: trimmed }),
    page.getByRole("link", { name: trimmed }),
    page.getByText(trimmed),
  ];
  for (const cand of candidates) {
    const visible = await firstVisibleLocator(cand);
    if (visible) return visible;
  }
  const interactive = await scanInteractiveElementsSafe(page);
  const lower = trimmed.toLowerCase();
  const matched =
    interactive.find((el) => el.label.trim().toLowerCase() === lower) ??
    interactive.find((el) => el.label.toLowerCase().includes(lower));
  if (matched) {
    const loc = page.locator(matched.selector).first();
    if (await loc.isVisible().catch(() => false)) return loc;
  }
  return null;
}

async function blurActiveButtonSafe(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      if (active && active.tagName === "BUTTON") active.blur();
    })
    .catch(() => {});
}

/**
 * Interactive multi-turn Playwright Chromium session manager for deep gameplay QA.
 * Hosts each session against a sealed `127.0.0.1` artifact server with zero outbound egress,
 * bounds concurrency & idle lifetime, and cleans up all Chromium & HTTP resources on abort or close.
 */
export class PlaytestSessionManager {
  private readonly maxSessions: number;
  private readonly idleTtlMs: number;
  private readonly executablePath?: string;
  private readonly headless: boolean;
  private readonly requireHardware3D: boolean;
  private readonly managerSignal?: AbortSignal;
  private readonly now: () => number;
  private readonly onSessionClosed?: (sessionId: string) => void;
  private readonly sessions = new Map<string, ActivePlaySession>();
  private openLock: Promise<void> = Promise.resolve();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private readonly onManagerAbort = () => {
    void this.closeAll().catch(() => {});
  };

  constructor(options: PlaytestSessionManagerOptions = {}) {
    this.maxSessions = Math.max(1, Math.floor(options.maxSessions ?? DEFAULT_PLAY_SESSION_MAX_CONCURRENT));
    this.idleTtlMs = Math.max(100, Math.floor(options.idleTtlMs ?? DEFAULT_PLAY_SESSION_IDLE_TTL_MS));
    if (options.executablePath) this.executablePath = options.executablePath;
    this.headless = options.headless ?? true;
    this.requireHardware3D = options.requireHardware3D ?? false;
    if (options.signal) {
      this.managerSignal = options.signal;
      if (this.managerSignal.aborted) {
        this.onManagerAbort();
      } else {
        this.managerSignal.addEventListener("abort", this.onManagerAbort, { once: true });
      }
    }
    this.now = options.now ?? (() => Date.now());
    if (options.onSessionClosed) this.onSessionClosed = options.onSessionClosed;
  }

  listSessionIds(): string[] {
    return [...this.sessions.values()].filter((session) => !session.closed).map((session) => session.sessionId);
  }

  async pruneIdleSessions(): Promise<string[]> {
    const cutoff = this.now() - this.idleTtlMs;
    const expiredIds: string[] = [];
    for (const [id, session] of this.sessions) {
      if (!session.closed && session.inFlight === 0 && session.lastActivityAt <= cutoff) {
        expiredIds.push(id);
      }
    }
    const closedIds: string[] = [];
    for (const id of expiredIds) {
      const session = this.sessions.get(id);
      if (!session || session.inFlight !== 0 || session.lastActivityAt > cutoff) continue;
      const res = await this.closeSessionInternal(id);
      if (res.closed) closedIds.push(id);
    }
    return closedIds;
  }

  private ensureIdleTimer(): void {
    if (this.idleTimer || this.sessions.size === 0) return;
    const intervalMs = Math.min(30_000, Math.max(50, Math.floor(this.idleTtlMs / 2)));
    this.idleTimer = setInterval(() => {
      void this.pruneIdleSessions().catch(() => {});
    }, intervalMs);
    this.idleTimer.unref?.();
  }

  private maybeStopIdleTimer(): void {
    if (this.sessions.size === 0 && this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private runWithOpenLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.openLock;
    let release!: () => void;
    this.openLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(fn).finally(() => release());
  }

  private runExclusiveOnSession<T>(
    sessionId: string,
    signal: AbortSignal | undefined,
    fn: (session: ActivePlaySession, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) {
      return Promise.reject(new Error(`Unknown or closed playtest session: ${sessionId}`));
    }
    session.inFlight += 1;
    const next = session.queue.then(async () => {
      if (session.closed) throw new Error(`Playtest session closed: ${sessionId}`);
      if (signal?.aborted) throw makeAbortError();
      const deadline = AbortSignal.timeout(OPERATION_TIMEOUT_MS);
      const operationSignal = combineSignals(signal, deadline)!;
      const closeOnAbort = () => { void this.closeSessionInternal(sessionId).catch(() => {}); };
      operationSignal.addEventListener("abort", closeOnAbort, { once: true });
      try {
        return await fn(session, operationSignal);
      } finally {
        operationSignal.removeEventListener("abort", closeOnAbort);
        if (operationSignal.aborted) {
          await this.closeSessionInternal(sessionId);
          if (deadline.aborted) throw new Error(`Playtest session operation timed out after ${OPERATION_TIMEOUT_MS}ms`);
          throw makeAbortError();
        }
      }
    }).finally(() => {
      session.inFlight -= 1;
      session.lastActivityAt = this.now();
    });
    session.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async open(args: OpenPlaytestSessionArgs): Promise<OpenPlaytestSessionResult> {
    const bootTimeoutMs = clampInt(args.bootTimeoutMs, 1000, 60_000, 15_000, "bootTimeoutMs");
    const deadline = AbortSignal.timeout(bootTimeoutMs + 30_000);
    const combinedSignal = combineSignals(combineSignals(this.managerSignal, args.signal), deadline)!;
    if (combinedSignal.aborted) {
      throw makeAbortError("Playtest session open aborted");
    }
    const viewportId: PlaySessionViewportId = args.viewport ?? "desktop";
    const vp = PLAY_SESSION_VIEWPORTS[viewportId];
    if (!Object.hasOwn(PLAY_SESSION_VIEWPORTS, viewportId) || !vp) {
      throw new Error(`Unsupported viewport: ${String(args.viewport)}`);
    }

    return this.runWithOpenLock(async () => {
      if (combinedSignal?.aborted) {
        throw makeAbortError("Playtest session open aborted");
      }
      await this.pruneIdleSessions();
      while (this.sessions.size >= this.maxSessions) {
        const oldestIdle = [...this.sessions.values()]
          .filter((s) => s.closed || s.inFlight === 0)
          .sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0];
        if (!oldestIdle) {
          throw new Error(
            `Maximum concurrent playtest sessions (${this.maxSessions}) reached and all sessions are currently busy`,
          );
        }
        await this.closeSessionInternal(oldestIdle.sessionId);
      }

      const resolvedBin = await resolveChromiumBinary(this.executablePath);
      if (combinedSignal?.aborted) throw makeAbortError();

      const server = await startSealedArtifactServer(args.artifact, {
        mode: "playtest",
        signal: combinedSignal,
      });
      let browser: Browser | null = null;
      let context: BrowserContext | null = null;
      const onAbortDuringOpen = () => {
        void context?.close().catch(() => {});
        void browser?.close().catch(() => {});
        void server.close().catch(() => {});
      };
      combinedSignal?.addEventListener("abort", onAbortDuringOpen, { once: true });

      try {
        if (combinedSignal?.aborted) throw makeAbortError();
        const requiresWebGL =
          args.requiresWebGL ??
          (args.artifact.manifest.engineId === "three-3d" || args.artifact.manifest.engineId === "godot-4");
        browser = await chromium.launch({
          headless: this.headless,
          chromiumSandbox: true,
          ...(resolvedBin.executablePath ? { executablePath: resolvedBin.executablePath } : {}),
          args: [
            "--no-first-run",
            "--no-default-browser-check",
            "--no-pings",
            "--mute-audio",
            "--disable-extensions",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-domain-reliability",
            "--disable-sync",
            "--disable-client-side-phishing-detection",
            "--disable-preconnect",
            "--disable-features=AutofillServerCommunication,OptimizationHints,MediaRouter,DialMediaRouteProvider,CertificateTransparencyComponentUpdater",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
            "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
            `--proxy-server=http://127.0.0.1:${server.port}`,
            `--proxy-bypass-list=<-loopback>;127.0.0.1:${server.port}`,
            ...chromiumRenderingArgs(requiresWebGL, this.requireHardware3D),
          ],
        });

        const consoleErrors: string[] = [];
        const pageErrors: string[] = [];
        const allowedOrigin = new URL(server.baseUrl).origin;

        context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          isMobile: vp.isMobile,
          hasTouch: vp.hasTouch,
          serviceWorkers: "block",
          acceptDownloads: false,
        });

        await context.route("**/*", async (route) => {
          const reqUrl = route.request().url();
          if (reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) {
            await route.continue();
            return;
          }
          try {
            if (isSameOrigin(reqUrl, allowedOrigin)) {
              await route.continue();
              return;
            }
          } catch {
            // blocked below
          }
          pushBounded(consoleErrors, `[${vp.id}] Blocked external network request: ${reqUrl}`);
          await route.abort("blockedbyclient");
        });

        await context.routeWebSocket(/.*/, (ws) => {
          const wsUrl = ws.url();
          let allowed = false;
          try {
            const parsed = new URL(wsUrl);
            const httpEquivOrigin = `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}`;
            allowed = httpEquivOrigin === allowedOrigin;
          } catch {
            allowed = false;
          }
          if (!allowed) {
            pushBounded(consoleErrors, `[${vp.id}] Blocked external WebSocket egress: ${wsUrl}`);
            ws.close({ code: 1008, reason: "Blocked external WebSocket egress" });
            return;
          }
          ws.connectToServer();
        });

        await context.addInitScript(() => {
          const blocked = function () {
            throw new DOMException("WebRTC is disabled in the offline playtest", "SecurityError");
          };
          for (const key of ["RTCPeerConnection", "webkitRTCPeerConnection"]) {
            Object.defineProperty(globalThis, key, { value: blocked, configurable: false });
          }
        });
        await context.addInitScript(IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN);
        await context.addInitScript(IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN);
        const page = await context.newPage();
        context.on("page", (popup) => { void popup.close().catch(() => {}); });

        const sessionState: ActivePlaySession = {
          sessionId: `ps-${randomUUID().slice(0, 12)}`,
          artifact: args.artifact,
          server,
          browser,
          context,
          page,
          allowedOrigin,
          url: "",
          ...(args.waivedConsolePatterns ? { waivedConsolePatterns: args.waivedConsolePatterns } : {}),
          ...(args.sceneAuditPolicy ? { sceneAuditPolicy: args.sceneAuditPolicy } : {}),
          consoleErrors,
          pageErrors,
          viewport: viewportId,
          hasTouchEmulated: vp.hasTouch,
          lastActivityAt: this.now(),
          inFlight: 0,
          closed: false,
          queue: Promise.resolve(),
        };

        page.on("pageerror", (err) => {
          pushBounded(pageErrors, `[${sessionState.viewport}] ${err.message}`);
        });
        page.on("console", (msg) => {
          if (msg.type() === "error") {
            const text = `[${sessionState.viewport}] ${msg.text()}`;
            if (!isConsoleErrorWaived(text, sessionState.waivedConsolePatterns)) {
              pushBounded(consoleErrors, text);
            }
          }
        });
        page.on("framenavigated", (frame) => {
          if (frame === page.mainFrame()) {
            const u = frame.url();
            if (u !== "about:blank" && !isSameOrigin(u, allowedOrigin)) {
              pushBounded(
                pageErrors,
                `[${sessionState.viewport}] Forbidden main-frame navigation outside sealed origin: ${u}`,
              );
            }
          }
        });

        const targetUrl = new URL(`${server.baseUrl}/`);
        if (args.seed !== undefined) {
          targetUrl.searchParams.set("seed", String(args.seed));
        }
        if (args.sceneId !== undefined && args.sceneId.trim()) {
          targetUrl.searchParams.set("scene", args.sceneId.trim());
        }
        const finalUrl = targetUrl.toString();
        (sessionState as { url: string }).url = finalUrl;

        const response = await page.goto(finalUrl, { waitUntil: "domcontentloaded", timeout: bootTimeoutMs });
        if (!response?.ok() || !isSameOrigin(page.url(), allowedOrigin)) {
          throw new Error("Playtest session failed to load the sealed artifact");
        }

        if (combinedSignal?.aborted) throw makeAbortError();

        await page
          .waitForFunction(
            () =>
              Boolean(
                (window as unknown as { __PRESSMAKE__?: unknown }).__PRESSMAKE__ ||
                  document.querySelector("canvas") ||
                  document.body?.children.length,
              ),
            undefined,
            { timeout: Math.min(bootTimeoutMs, 5000) },
          )
          .catch(() => {});

        await page
          .waitForFunction(
            () => {
              const hook = (window as unknown as { __PRESSMAKE__?: { isReady?: () => boolean } }).__PRESSMAKE__;
              return !hook || typeof hook.isReady !== "function" || hook.isReady();
            },
            undefined,
            { timeout: bootTimeoutMs },
          )
          .catch(() => {});

        await sleepWithAbort(150, combinedSignal);

        if (combinedSignal?.aborted) throw makeAbortError();

        const [snapshot, interactiveElements] = await Promise.all([
          readSnapshotNullable(page),
          scanInteractiveElementsSafe(page),
        ]);

        if (combinedSignal?.aborted) throw makeAbortError();

        this.sessions.set(sessionState.sessionId, sessionState);
        if (args.signal) {
          const callerSignal = args.signal;
          const closeOnAbort = () => { void this.closeSessionInternal(sessionState.sessionId).catch(() => {}); };
          callerSignal.addEventListener("abort", closeOnAbort, { once: true });
          sessionState.removeOpenAbortListener = () => callerSignal.removeEventListener("abort", closeOnAbort);
        }
        this.ensureIdleTimer();

        return {
          sessionId: sessionState.sessionId,
          viewport: sessionState.viewport,
          url: sessionState.url,
          snapshot,
          interactiveElements,
          consoleErrors: [...sessionState.consoleErrors],
          pageErrors: [...sessionState.pageErrors],
        };
      } catch (err) {
        await Promise.allSettled([browser?.close(), server.close()]);
        if (deadline.aborted) throw new Error("Playtest session open timed out");
        throw err;
      } finally {
        combinedSignal?.removeEventListener("abort", onAbortDuringOpen);
      }
    });
  }

  async act(args: ActPlaytestSessionArgs): Promise<ActPlaytestSessionResult> {
    const combinedSignal = combineSignals(this.managerSignal, args.signal);
    if (combinedSignal?.aborted) throw makeAbortError();
    if (!Array.isArray(args.actions)) {
      throw new Error("actions must be an array");
    }

    return this.runExclusiveOnSession(args.sessionId, combinedSignal, async (session, operationSignal) => {
      const actionResults: PlaySessionActionStepResult[] = [];
      for (let i = 0; i < args.actions.length; i += 1) {
        if (operationSignal.aborted) throw makeAbortError();
        const step = args.actions[i]!;
        const stepRes = await this.executeActionStep(session, i, step, operationSignal);
        actionResults.push(stepRes);
      }

      const [snapshot, interactiveElements, hostAudio] = await Promise.all([
        readSnapshotNullable(session.page),
        scanInteractiveElementsSafe(session.page),
        readHostAudioSafe(session.page),
      ]);

      return {
        sessionId: session.sessionId,
        viewport: session.viewport,
        snapshot,
        interactiveElements,
        consoleErrors: [...session.consoleErrors],
        pageErrors: [...session.pageErrors],
        ...(hostAudio ? { hostAudio } : {}),
        actionResults,
      };
    });
  }

  private async executeActionStep(
    session: ActivePlaySession,
    index: number,
    step: PlaySessionAction,
    signal?: AbortSignal,
  ): Promise<PlaySessionActionStepResult> {
    const { page, context } = session;
    try {
      if (step.type === "click") {
        const button = step.button ?? "left";
        const doubleClick = step.doubleClick === true;
        const useTouch = session.viewport === "mobile" && button === "left" && !doubleClick;

        if (typeof step.selector === "string" && step.selector.trim()) {
          const selector = step.selector.trim();
          const loc = await firstVisibleLocator(page.locator(selector));
          if (!loc) {
            return {
              index,
              type: "click",
              ok: false,
              error: `Visible element not found for selector: ${selector}`,
            };
          }
          if (await loc.isDisabled().catch(() => false)) {
            return {
              index,
              type: "click",
              ok: false,
              error: `Element is disabled for selector: ${selector}`,
            };
          }
          if (useTouch) {
            const box = await loc.boundingBox({ timeout: 5000 });
            if (!box) {
              return { index, type: "click", ok: false, error: `Element has no bounding box: ${selector}` };
            }
            await dispatchTouchTapAtPoint(context, page, Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2));
          } else if (doubleClick) {
            await loc.dblclick({ button, timeout: 5000 });
          } else {
            await loc.click({ button, timeout: 5000 });
          }
          await blurActiveButtonSafe(page);
          return { index, type: "click", ok: true, detail: `clicked selector ${selector}` };
        }

        if (typeof step.label === "string" && step.label.trim()) {
          const label = step.label.trim();
          const loc = await findVisibleLocatorByLabel(page, label);
          if (!loc) {
            return {
              index,
              type: "click",
              ok: false,
              error: `Visible element not found for label: ${label}`,
            };
          }
          if (await loc.isDisabled().catch(() => false)) {
            return {
              index,
              type: "click",
              ok: false,
              error: `Element is disabled for label: ${label}`,
            };
          }
          if (useTouch) {
            const box = await loc.boundingBox({ timeout: 5000 });
            if (!box) {
              return { index, type: "click", ok: false, error: `Element has no bounding box: ${label}` };
            }
            await dispatchTouchTapAtPoint(context, page, Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2));
          } else if (doubleClick) {
            await loc.dblclick({ button, timeout: 5000 });
          } else {
            await loc.click({ button, timeout: 5000 });
          }
          await blurActiveButtonSafe(page);
          return { index, type: "click", ok: true, detail: `clicked label ${label}` };
        }

        if (step.x !== undefined || step.y !== undefined) {
          const nx = assertNormalizedCoord(step.x, "click.x");
          const ny = assertNormalizedCoord(step.y, "click.y");
          const vpSize = page.viewportSize() ?? PLAY_SESSION_VIEWPORTS[session.viewport];
          const px = Math.max(0, Math.min(vpSize.width - 1, Math.round(nx * vpSize.width)));
          const py = Math.max(0, Math.min(vpSize.height - 1, Math.round(ny * vpSize.height)));
          if (useTouch) {
            await dispatchTouchTapAtPoint(context, page, px, py);
          } else {
            await page.mouse.click(px, py, { button, clickCount: doubleClick ? 2 : 1 });
          }
          await blurActiveButtonSafe(page);
          return { index, type: "click", ok: true, detail: `clicked (${px}, ${py})` };
        }

        return {
          index,
          type: "click",
          ok: false,
          error: "click action requires selector, label, or normalized x/y coordinates",
        };
      }

      if (step.type === "key") {
        const code = typeof step.code === "string" ? step.code.trim() : "";
        if (!code) {
          return { index, type: "key", ok: false, error: "key action requires non-empty code" };
        }
        const holdMs = clampInt(step.holdMs, 0, PLAY_SESSION_MAX_KEY_HOLD_MS, PLAY_SESSION_DEFAULT_KEY_HOLD_MS, "key.holdMs");
        await page.keyboard.down(code);
        try {
          await sleepWithAbort(holdMs, signal);
        } finally {
          await page.keyboard.up(code).catch(() => {});
        }
        return { index, type: "key", ok: true, detail: `held ${code} for ${holdMs}ms` };
      }

      if (step.type === "drag") {
        const fromX = assertNormalizedCoord(step.fromX, "drag.fromX");
        const fromY = assertNormalizedCoord(step.fromY, "drag.fromY");
        const toX = assertNormalizedCoord(step.toX, "drag.toX");
        const toY = assertNormalizedCoord(step.toY, "drag.toY");
        const steps = clampInt(step.steps, 1, 60, 8, "drag.steps");
        const holdMs = clampInt(step.holdMs, 0, PLAY_SESSION_MAX_KEY_HOLD_MS, 0, "drag.holdMs");
        const vpSize = page.viewportSize() ?? PLAY_SESSION_VIEWPORTS[session.viewport];
        const sx = Math.max(0, Math.min(vpSize.width - 1, Math.round(fromX * vpSize.width)));
        const sy = Math.max(0, Math.min(vpSize.height - 1, Math.round(fromY * vpSize.height)));
        const ex = Math.max(0, Math.min(vpSize.width - 1, Math.round(toX * vpSize.width)));
        const ey = Math.max(0, Math.min(vpSize.height - 1, Math.round(toY * vpSize.height)));

        if (session.viewport === "mobile") {
          const cdp = await context.newCDPSession(page);
          let touchStarted = false;
          try {
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [{ x: sx, y: sy, radiusX: 12, radiusY: 12, force: 1, id: 1 }],
            });
            touchStarted = true;
            for (let s = 1; s <= steps; s += 1) {
              if (signal?.aborted) throw makeAbortError();
              const frac = s / steps;
              await cdp.send("Input.dispatchTouchEvent", {
                type: "touchMove",
                touchPoints: [
                  {
                    x: Math.round(sx + (ex - sx) * frac),
                    y: Math.round(sy + (ey - sy) * frac),
                    radiusX: 12,
                    radiusY: 12,
                    force: 1,
                    id: 1,
                  },
                ],
              });
              await sleepWithAbort(16, signal);
            }
            if (holdMs > 0) await sleepWithAbort(holdMs, signal);
          } finally {
            if (touchStarted) {
              await cdp
                .send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
                .catch(() => {});
            }
            await cdp.detach().catch(() => {});
          }
        } else {
          await page.mouse.move(sx, sy);
          await page.mouse.down();
          try {
            await page.mouse.move(ex, ey, { steps });
            if (holdMs > 0) await sleepWithAbort(holdMs, signal);
          } finally {
            await page.mouse.up().catch(() => {});
          }
        }
        return {
          index,
          type: "drag",
          ok: true,
          detail: `dragged (${sx},${sy}) -> (${ex},${ey}) in ${steps} steps`,
        };
      }

      if (step.type === "wait") {
        const ms = clampInt(step.ms, 0, PLAY_SESSION_MAX_WAIT_MS, 0, "wait.ms");
        await sleepWithAbort(ms, signal);
        return { index, type: "wait", ok: true, detail: `waited ${ms}ms` };
      }

      if (step.type === "viewport") {
        const nextPreset = PLAY_SESSION_VIEWPORTS[step.viewport];
        if (!nextPreset) {
          return {
            index,
            type: "viewport",
            ok: false,
            error: `Unsupported viewport: ${String(step.viewport)}`,
          };
        }
        await page.setViewportSize({ width: nextPreset.width, height: nextPreset.height });
        if (nextPreset.hasTouch !== session.hasTouchEmulated) {
          await setTouchEmulationSafe(context, page, nextPreset.hasTouch);
          session.hasTouchEmulated = nextPreset.hasTouch;
        }
        session.viewport = nextPreset.id;
        await page
          .evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
          .catch(() => {});
        return {
          index,
          type: "viewport",
          ok: true,
          detail: `viewport set to ${nextPreset.id} (${nextPreset.width}x${nextPreset.height})`,
        };
      }

      if (step.type === "debug") {
        if (
          step.command !== "reset" &&
          step.command !== "setSeed" &&
          step.command !== "step" &&
          step.command !== "warp"
        ) {
          return {
            index,
            type: "debug",
            ok: false,
            debugSupported: false,
            error: `Unsupported debug command: ${String((step as { command?: unknown }).command)}`,
          };
        }
        const debugOut = await page.evaluate(
          (cmdSpec) => {
            const w = window as unknown as {
              __PRESSMAKE__?: { debug?: Record<string, unknown> };
            };
            const debug = w.__PRESSMAKE__?.debug;
            if (!debug || typeof debug !== "object") {
              return {
                debugSupported: false,
                ok: false,
                error: "window.__PRESSMAKE__.debug is not exposed",
              };
            }
            const fn = debug[cmdSpec.command];
            if (typeof fn !== "function") {
              return {
                debugSupported: false,
                ok: false,
                error: `window.__PRESSMAKE__.debug.${cmdSpec.command} is not exposed`,
              };
            }
            try {
              let argList: unknown[];
              if (cmdSpec.args !== undefined) {
                argList = Array.isArray(cmdSpec.args) ? cmdSpec.args : [cmdSpec.args];
              } else if (cmdSpec.command === "reset") {
                argList = cmdSpec.seed !== undefined ? [cmdSpec.seed] : [];
              } else if (cmdSpec.command === "setSeed") {
                argList = [cmdSpec.seed];
              } else if (cmdSpec.command === "step") {
                argList =
                  cmdSpec.input !== undefined
                    ? [cmdSpec.ticks ?? 1, cmdSpec.input]
                    : [cmdSpec.ticks ?? 1];
              } else {
                const target =
                  cmdSpec.target !== undefined
                    ? cmdSpec.target
                    : cmdSpec.level !== undefined || cmdSpec.phase !== undefined
                      ? {
                          ...(cmdSpec.level !== undefined ? { level: cmdSpec.level } : {}),
                          ...(cmdSpec.phase !== undefined ? { phase: cmdSpec.phase } : {}),
                        }
                      : undefined;
                argList = target !== undefined ? [target] : [];
              }
              const rawRet = (fn as (...a: unknown[]) => unknown).apply(debug, argList);
              return Promise.resolve(rawRet).then(
                (resolved) => {
                  let safeResult: unknown = null;
                  try {
                    const json = JSON.stringify(resolved);
                    safeResult = json === undefined ? null : json.length <= 64 * 1024
                      ? JSON.parse(json) : "Debug result exceeds the 64 KiB result limit";
                  } catch {
                    safeResult = "Debug result could not be serialized";
                  }
                  return { debugSupported: true, ok: true, result: safeResult };
                },
                (err) => ({
                  debugSupported: true,
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                }),
              );
            } catch (err) {
              return {
                debugSupported: true,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          },
          step,
        );
        return {
          index,
          type: "debug",
          ok: debugOut.ok,
          debugSupported: debugOut.debugSupported,
          ...(debugOut.ok ? { detail: `debug.${step.command} executed` } : {}),
          ...("result" in debugOut && debugOut.result !== undefined ? { result: debugOut.result } : {}),
          ...("error" in debugOut && debugOut.error ? { error: debugOut.error } : {}),
        };
      }

      return {
        index,
        type: (step as { type?: string }).type as PlaySessionAction["type"],
        ok: false,
        error: `Unsupported action type: ${String((step as { type?: unknown }).type)}`,
      };
    } catch (err) {
      if ((err as Error)?.name === "AbortError") throw err;
      return {
        index,
        type: step.type,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async inspect(args: InspectPlaytestSessionArgs): Promise<InspectPlaytestSessionResult> {
    const combinedSignal = combineSignals(this.managerSignal, args.signal);
    if (combinedSignal?.aborted) throw makeAbortError();

    return this.runExclusiveOnSession(args.sessionId, combinedSignal, async (session) => {
      if (combinedSignal?.aborted) throw makeAbortError();
      const [snapshot, interactiveElements, rawUiAudit, hasSceneProbe, hostAudio] = await Promise.all([
        readSnapshotNullable(session.page),
        scanInteractiveElementsSafe(session.page),
        session.page.evaluate(IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN).catch(() => null),
        session.page
          .evaluate(() => Boolean((window as unknown as { __PRESSMAKE_SCENE_PROBE__?: unknown }).__PRESSMAKE_SCENE_PROBE__))
          .catch(() => false),
        readHostAudioSafe(session.page),
      ]);

      const uiLayoutAudit = parseUiLayoutAuditReport(rawUiAudit);
      let sceneAudit: SceneAuditViewportReport | undefined;
      if (hasSceneProbe) {
        const rawScene = await session.page
          .evaluate(`(() => { try { window.__pmMarkGameplayCanvas?.(); } catch {} return ${IN_PAGE_RUN_SCENE_AUDIT_FN}; })()`)
          .catch(() => null);
        const parsedScene = parseSceneAuditViewportReport(
          rawScene,
          session.viewport,
          undefined,
          session.sceneAuditPolicy,
        );
        if (parsedScene?.probeDetected) {
          sceneAudit = parsedScene;
        }
      }

      return {
        sessionId: session.sessionId,
        viewport: session.viewport,
        url: session.url,
        snapshot,
        interactiveElements,
        ...(uiLayoutAudit?.probeDetected ? { uiLayoutAudit } : {}),
        ...(sceneAudit ? { sceneAudit } : {}),
        ...(hostAudio ? { hostAudio } : {}),
        consoleErrors: [...session.consoleErrors],
        pageErrors: [...session.pageErrors],
      };
    });
  }

  async capture(args: CapturePlaytestSessionArgs): Promise<CapturePlaytestSessionResult> {
    const combinedSignal = combineSignals(this.managerSignal, args.signal);
    if (combinedSignal?.aborted) throw makeAbortError();
    const burstCount = clampInt(args.burstCount, 1, PLAY_SESSION_MAX_BURST_COUNT, 1, "burstCount");
    const intervalMs = clampInt(
      args.intervalMs,
      PLAY_SESSION_MIN_INTERVAL_MS,
      PLAY_SESSION_MAX_INTERVAL_MS,
      PLAY_SESSION_DEFAULT_INTERVAL_MS,
      "intervalMs",
    );

    return this.runExclusiveOnSession(args.sessionId, combinedSignal, async (session, operationSignal) => {
      const frames: CapturePlaytestSessionFrame[] = [];
      for (let i = 0; i < burstCount; i += 1) {
        if (i > 0) {
          await sleepWithAbort(intervalMs, operationSignal);
        }
        if (operationSignal.aborted) throw makeAbortError();
        const buffer = await session.page.screenshot({ type: "png" });
        const metrics = analyzePngVisualMetrics(buffer);
        frames.push({
          index: i,
          timestampMs: this.now(),
          buffer,
          dataUrl: `data:image/png;base64,${buffer.toString("base64")}`,
          metrics,
        });
      }

      const motionDeltas: number[] = [];
      for (let i = 1; i < frames.length; i += 1) {
        motionDeltas.push(computeMotionDeltaSafe(frames[i - 1]!.buffer, frames[i]!.buffer));
      }

      const [snapshot, hostAudio] = await Promise.all([
        readSnapshotNullable(session.page),
        readHostAudioSafe(session.page),
      ]);
      const latest = frames[frames.length - 1]!;

      return {
        sessionId: session.sessionId,
        viewport: session.viewport,
        buffer: latest.buffer,
        dataUrl: latest.dataUrl,
        visualMetrics: latest.metrics,
        frames,
        motionDeltas,
        snapshot,
        ...(hostAudio ? { hostAudio } : {}),
        consoleErrors: [...session.consoleErrors],
        pageErrors: [...session.pageErrors],
      };
    });
  }

  async close(args: ClosePlaytestSessionArgs | string): Promise<ClosePlaytestSessionResult> {
    const sessionId = typeof args === "string" ? args : args.sessionId;
    return this.closeSessionInternal(sessionId);
  }

  private async closeSessionInternal(sessionId: string): Promise<ClosePlaytestSessionResult> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { sessionId, closed: false };
    }
    if (!session.closing) {
      session.closed = true;
      session.removeOpenAbortListener?.();
      session.closing = Promise.allSettled([session.browser.close(), session.server.close()]).then(() => {
        this.sessions.delete(sessionId);
        this.maybeStopIdleTimer();
        this.onSessionClosed?.(sessionId);
      });
    }
    await session.closing;
    return { sessionId, closed: true };
  }

  async closeAll(): Promise<void> {
    // Let any open in progress settle before taking the final session inventory.
    await this.runWithOpenLock(async () => {
      await Promise.allSettled([...this.sessions.keys()].map((id) => this.closeSessionInternal(id)));
    });
  }
}
