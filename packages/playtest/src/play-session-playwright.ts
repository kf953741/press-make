import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import { chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN } from "./core-assertions.js";
import { IN_PAGE_INSTALL_DELIVERY_HEALTH_PROBE_FN } from "./delivery-health-gate.js";
import { IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN } from "./representative-audio.js";
import {
  IN_PAGE_SCAN_INTERACTIVE_ELEMENTS_FN,
  PlaytestSessionLifecycle,
  parseInteractiveElements,
  sleepWithAbort,
  type OpenInteractivePageParams,
  type PlaySessionPage,
  type PlaytestSessionLifecycleOptions,
} from "./play-session.js";

export interface PlaytestSessionManagerOptions extends Omit<PlaytestSessionLifecycleOptions, "openPage"> {
  executablePath?: string;
  headless?: boolean;
  requireHardware3D?: boolean;
}

function isSameOrigin(rawUrl: string, origin: string): boolean {
  try {
    return new URL(rawUrl).origin === origin;
  } catch {
    return false;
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
  const interactive = parseInteractiveElements(await page.evaluate(IN_PAGE_SCAN_INTERACTIVE_ELEMENTS_FN));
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

async function openPlaywrightSessionPage(
  options: PlaytestSessionManagerOptions,
  params: OpenInteractivePageParams,
): Promise<PlaySessionPage> {
  const { viewport: vp, signal } = params;
  const allowedOrigin = new URL(params.url).origin;
  let browser: Browser | undefined;
  const onAbort = () => { void browser?.close().catch(() => {}); };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const resolvedBin = await resolveChromiumBinary(options.executablePath);
    signal.throwIfAborted();
    browser = await chromium.launch({
      headless: options.headless ?? true,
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
        `--proxy-server=http://127.0.0.1:${params.port}`,
        `--proxy-bypass-list=<-loopback>;127.0.0.1:${params.port}`,
        ...chromiumPlatformArgs(),
        ...chromiumRenderingArgs(params.requiresWebGL, options.requireHardware3D),
      ],
    });
    signal.throwIfAborted();

    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      isMobile: vp.isMobile,
      hasTouch: vp.hasTouch,
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    signal.throwIfAborted();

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
      params.onConsoleError(`Blocked external network request: ${reqUrl}`);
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
        params.onConsoleError(`Blocked external WebSocket egress: ${wsUrl}`);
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
    await context.addInitScript(IN_PAGE_INSTALL_DELIVERY_HEALTH_PROBE_FN);
    const page = await context.newPage();
    context.on("page", (popup) => { void popup.close().catch(() => {}); });
    page.on("pageerror", (err) => params.onPageError(err.message));
    page.on("console", (msg) => { if (msg.type() === "error") params.onConsoleError(msg.text()); });
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame() && frame.url() !== "about:blank" && !isSameOrigin(frame.url(), allowedOrigin)) {
        params.onPageError(`Forbidden main-frame navigation outside sealed origin: ${frame.url()}`);
      }
    });
    const response = await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: params.bootTimeoutMs });
    if (!response?.ok() || !isSameOrigin(page.url(), allowedOrigin)) {
      throw new Error("Playtest session failed to load the sealed artifact");
    }
    signal.throwIfAborted();
    return {
      evaluate: page.evaluate.bind(page) as PlaySessionPage["evaluate"],
      async clickTarget(target, options) {
        const loc = "selector" in target
          ? await firstVisibleLocator(page.locator(target.selector))
          : await findVisibleLocatorByLabel(page, target.label);
        const identifier = "selector" in target ? target.selector : target.label;
        if (!loc) throw new Error(`Visible element not found: ${identifier}`);
        if (await loc.isDisabled()) throw new Error(`Element is disabled: ${identifier}`);
        if (options.touch) {
          const box = await loc.boundingBox({ timeout: 5000 });
          if (!box) throw new Error(`Element has no bounding box: ${identifier}`);
          await dispatchTouchTapAtPoint(context, page, Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2));
        } else if (options.doubleClick) {
          await loc.dblclick({ button: options.button, timeout: 5000 });
        } else {
          await loc.click({ button: options.button, timeout: 5000 });
        }
      },
      async click({ x, y }, opts) {
        if (opts.touch) await dispatchTouchTapAtPoint(context, page, x, y);
        else await page.mouse.click(x, y, { button: opts.button, clickCount: opts.doubleClick ? 2 : 1 });
      },
      async drag({ x: sx, y: sy }, { x: ex, y: ey }, { steps, holdMs, touch, signal }) {
        if (touch) {
          const cdp = await context.newCDPSession(page);
          let touchStarted = false;
          try {
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [{ x: sx, y: sy, radiusX: 12, radiusY: 12, force: 1, id: 1 }],
            });
            touchStarted = true;
            for (let s = 1; s <= steps; s += 1) {
              signal?.throwIfAborted();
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
      },
      key: (code, down) => down ? page.keyboard.down(code) : page.keyboard.up(code),
      async setViewport(viewport) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await setTouchEmulationSafe(context, page, viewport.hasTouch);
      },
      capture: () => page.screenshot({ type: "png" }),
      close: () => browser!.close(),
    };
  } catch (err) {
    await browser?.close().catch(() => {});
    throw err;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export class PlaytestSessionManager extends PlaytestSessionLifecycle {
  constructor(options: PlaytestSessionManagerOptions = {}) {
    super({ ...options, openPage: (params) => openPlaywrightSessionPage(options, params) });
  }
}
