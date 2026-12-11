/**
 * Lane R6-C real dual-origin Chromium E2E test for PressMake Cloud mobile play shell:
 *   - Mounts the real Cloudflare Worker (`createTestCloudHarness`) across TWO independent local
 *     HTTP origins: `http://play.localhost:<portalPort>` (Portal + API) and
 *     `http://g-{releaseId}.localhost:<sandboxPort>` (isolated per-release game sandbox).
 *   - Publishes real built baseline games (`gate-rush` portrait Phaser 2D and
 *     `clockwork-puzzle-pilot` responsive Three.js 3D) through the production publish flow.
 *   - Verifies in real Chromium across mobile portrait `390×844` (real touch), mobile landscape
 *     `844×390`, and desktop `1280×720`:
 *       1) Portrait usable stage height >= 70%, zero scroll to start/play, overflowX = 0,
 *          all interactive web targets >= 44 CSS px;
 *       2) Same-iframe zero-reload fullscreen across native Fullscreen success, iPhone Safari
 *          unavailable Fullscreen API fallback, and rejected Fullscreen Promise fallback
 *          (preserving DOM node identity, 0 extra navigations, live in-game progress, scroll/focus);
 *       3) `/g/:releaseId`, `/p/:slug`, public/unlisted anonymous play, hidden (423) & takedown (451)
 *          fail-closed isolation, `?embed=1` chromeless embed, and Portal gzip delta <= 5 KiB.
 */

import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { chromium, type Browser, type BrowserContext, type Frame, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BuiltArtifact, RunLimits } from "@pressmake/protocol";
import { chromiumPlatformArgs, resolveChromiumBinary, resolveRunnerWebglPolicy } from "./browser.js";
import { decodeStandardPngRgba } from "./png.js";

// Pre-R6-C main baseline gzip sizes (measured on main @ 88024d8: SHARED_STYLES=5613 B,
// PORTAL_CLIENT_JS=5061 B, rendered /g/:id HTML=8876 B for this fixture; total delta budget <= 5 KiB).
const PRE_R6C_PORTAL_JS_GZIP_BYTES = 5061;
const PRE_R6C_PLAY_SHELL_HTML_GZIP_BYTES = 8876;
const MAX_PORTAL_GZIP_DELTA_BYTES = 5 * 1024;
const DEFAULT_LIMITS: RunLimits = { timeoutMs: 60_000, maxOutputBytes: 32 * 1024 * 1024 };
const WEBGL_PROFILE = { engineId: "three-3d", requiresWebGL: true } as const;
// Test the same CSS viewport in the portal and the cross-origin frame.
// Chromium's high-DPR mobile emulation can scale the child viewport twice on Linux.
const MOBILE_CONTEXT = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 };
const PORTRAIT_INSETS = { top: 59, right: 0, bottom: 34, left: 0 };
const LANDSCAPE_INSETS = { top: 0, right: 59, bottom: 21, left: 59 };

interface TestCloudHarnessLike {
  readonly env: { readonly ADMIN_TOKEN: string };
  readonly sentEmails: ReadonlyArray<{ readonly extractedOtp?: string }>;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  close(): void;
}

interface CloudBindingsModuleLike {
  createTestCloudHarness: (opts?: {
    readonly envOverrides?: Readonly<Record<string, string>>;
  }) => TestCloudHarnessLike;
}

interface CloudPkceModuleLike {
  computePkceS256Challenge: (verifier: string) => Promise<string>;
  sha256Hex: (input: string | Uint8Array) => Promise<string>;
}

interface EngineAdapterLike {
  scaffold(targetDir: string, skeletonId: string, projectName: string): Promise<void>;
  build(stagingDir: string, outDir: string, limits: RunLimits): Promise<BuiltArtifact>;
}

interface PhaserEngineModuleLike {
  Phaser2DEngineAdapter: new () => EngineAdapterLike;
}

interface ThreeEngineModuleLike {
  Three3DEngineAdapter: new () => EngineAdapterLike;
}

interface PublishedCloudFixture {
  readonly releaseId: string;
  readonly playUrl: string;
  readonly projectUrl?: string;
  readonly projectSlug?: string;
  readonly sandboxOrigin: string;
}

interface DualOriginCloudServer {
  readonly harness: TestCloudHarnessLike;
  readonly portalPort: number;
  readonly sandboxPort: number;
  readonly portalOrigin: string;
  readonly sandboxHostPattern: string;
  readonly accessToken: string;
  readonly close: () => Promise<void>;
}

interface LayoutAudit {
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly overflowX: number;
  readonly viewportMeta: string | null;
  readonly hasPlayBodyClass: boolean;
  readonly stageRect: { left: number; top: number; width: number; height: number; bottom: number; right: number };
  readonly iframeRect: { left: number; top: number; width: number; height: number; bottom: number; right: number };
  readonly navRect: { left: number; top: number; width: number; height: number; bottom: number; right: number };
  readonly metaRect: { left: number; top: number; width: number; height: number; bottom: number; right: number };
  readonly stageHeightRatio: number;
  readonly iframeHeightRatio: number;
  readonly iframeAttrs: {
    readonly src: string | null;
    readonly sandbox: string | null;
    readonly allow: string | null;
    readonly referrerpolicy: string | null;
    readonly loading: string | null;
  };
  readonly interactiveControls: ReadonlyArray<{
    readonly tag: string;
    readonly label: string;
    readonly width: number;
    readonly height: number;
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  }>;
  readonly minTouchWidth: number;
  readonly minTouchHeight: number;
  readonly crossOriginBlocked: boolean;
}

interface GameSnapshot {
  readonly phase: string;
  readonly tick: number;
  readonly metrics: Record<string, number | boolean | string | undefined>;
}

type GameWindow = Window & { __PRESSMAKE__?: { getSnapshot: () => GameSnapshot } };
type PortalWindow = Window & {
  liveIframe?: { element: HTMLIFrameElement; context: Window | null; src: string; loads: number };
};

interface TimingSummary {
  readonly label: string;
  readonly navigationToFirstFrameMs: number;
  readonly navigationToInteractiveMs: number;
  readonly firstTouchToFeedbackMs: number;
  readonly stageHeightRatio: number;
  readonly iframeHeightRatio: number;
  readonly minTouchPx: number;
  readonly overflowX: number;
}

async function loadCloudBindingsModule(): Promise<CloudBindingsModuleLike> {
  const modUrl = new URL("../../../apps/pressmake-cloud/dist/test-harness/in-memory-bindings.js", import.meta.url).href;
  return (await import(modUrl)) as CloudBindingsModuleLike;
}

async function loadCloudPkceModule(): Promise<CloudPkceModuleLike> {
  const modUrl = new URL("../../../apps/pressmake-cloud/dist/auth/pkce.js", import.meta.url).href;
  return (await import(modUrl)) as CloudPkceModuleLike;
}

async function loadPhaserEngineModule(): Promise<PhaserEngineModuleLike> {
  const modUrl = new URL("../../engines/phaser-2d/dist/index.js", import.meta.url).href;
  return (await import(modUrl)) as PhaserEngineModuleLike;
}

async function loadThreeEngineModule(): Promise<ThreeEngineModuleLike> {
  const modUrl = new URL("../../engines/three-3d/dist/index.js", import.meta.url).href;
  return (await import(modUrl)) as ThreeEngineModuleLike;
}

function guessContentType(relPath: string): string {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".html")) return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".glb")) return "model/gltf-binary";
  if (lower.endsWith(".wasm")) return "application/wasm";
  return "application/octet-stream";
}

async function collectFilesRecursive(rootDir: string, relPrefix = ""): Promise<Array<{ relPath: string; absPath: string }>> {
  const entries = await readdir(rootDir, { withFileTypes: true });
  const out: Array<{ relPath: string; absPath: string }> = [];
  for (const entry of entries) {
    const absPath = path.join(rootDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await collectFilesRecursive(absPath, relPath)));
    } else if (entry.isFile()) {
      out.push({ relPath, absPath });
    }
  }
  return out;
}

function createWorkerBridgeServer(
  getHarness: () => TestCloudHarnessLike,
  fallbackHost: () => string,
): http.Server {
  return http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const host = req.headers.host || fallbackHost();
      const method = (req.method ?? "GET").toUpperCase();
      const requestUrl = `http://${host}${req.url ?? "/"}`;

      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item);
        } else {
          headers.set(key, value);
        }
      }

      const hasBody =
        method !== "GET" &&
        method !== "HEAD" &&
        (req.headers["content-length"] !== undefined ||
          req.headers["transfer-encoding"] !== undefined);

      const init: RequestInit & { duplex?: "half" } = { method, headers };
      if (hasBody) {
        init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
        init.duplex = "half";
      }

      const webRes = await getHarness().fetch(requestUrl, init);
      const outHeaders: Record<string, string | string[]> = {};
      const setCookies =
        typeof (webRes.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie === "function"
          ? (webRes.headers as Headers & { getSetCookie: () => string[] }).getSetCookie()
          : [];
      webRes.headers.forEach((value, key) => {
        if (key.toLowerCase() === "set-cookie") return;
        outHeaders[key] = value;
      });
      if (setCookies.length > 0) {
        outHeaders["set-cookie"] = setCookies;
      }

      const outBuf =
        method === "HEAD" || !webRes.body
          ? Buffer.alloc(0)
          : Buffer.from(await webRes.arrayBuffer());
      if (!res.destroyed) {
        res.writeHead(webRes.status, outHeaders);
        res.end(outBuf);
      }
    })().catch((err) => {
      if (res.destroyed) return;
      const body = Buffer.from(String(err), "utf8");
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      }
      res.end(body);
    });
  });
}

async function listenLoopback(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

async function mountDualOriginCloudHarness(): Promise<DualOriginCloudServer> {
  const { createTestCloudHarness } = await loadCloudBindingsModule();
  const { computePkceS256Challenge } = await loadCloudPkceModule();

  let harness!: TestCloudHarnessLike;
  let portalPort = 0;
  let sandboxPort = 0;

  const portalServer = createWorkerBridgeServer(
    () => harness,
    () => `play.localhost:${portalPort}`,
  );
  const sandboxServer = createWorkerBridgeServer(
    () => harness,
    () => `g-invalid00000000.localhost:${sandboxPort}`,
  );

  portalPort = await listenLoopback(portalServer);
  sandboxPort = await listenLoopback(sandboxServer);

  const portalOrigin = `http://play.localhost:${portalPort}`;
  const sandboxHostPattern = `g-{releaseId}.localhost:${sandboxPort}`;

  harness = createTestCloudHarness({
    envOverrides: {
      PORTAL_ORIGIN: portalOrigin,
      SANDBOX_HOST_PATTERN: sandboxHostPattern,
      ALLOW_LOCALHOST_HTTP: "true",
    },
  });

  // Authenticate author via real Email OTP + PKCE S256
  const verifier = "r6c_mobile_play_shell_verifier_abcdefghijklmnopqrstuvwxyz_012345";
  const challenge = await computePkceS256Challenge(verifier);
  const desktopState = "r6c_mobile_state_token_1234567890";

  const reqOtp = await harness.fetch(`${portalOrigin}/api/v1/auth/email/request-otp`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77" },
    body: JSON.stringify({
      email: "r6c-creator@example.com",
      turnstileToken: "valid-turnstile-token",
      intent: "desktop",
      desktopState,
      codeChallenge: challenge,
      desktopCallbackPort: 41888,
    }),
  });
  expect(reqOtp.status).toBe(200);
  const otp = harness.sentEmails[harness.sentEmails.length - 1]?.extractedOtp;
  expect(otp).toMatch(/^\d{6}$/);

  const verifyOtp = await harness.fetch(`${portalOrigin}/api/v1/auth/email/verify-otp`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77" },
    body: JSON.stringify({
      email: "r6c-creator@example.com",
      code: otp,
      intent: "desktop",
      desktopState,
      codeChallenge: challenge,
      desktopCallbackPort: 41888,
    }),
  });
  expect(verifyOtp.status).toBe(200);
  const verifyJson = (await verifyOtp.json()) as { ok: true; data: { desktopAuthCode: string } };

  const exchange = await harness.fetch(`${portalOrigin}/api/v1/auth/desktop/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77" },
    body: JSON.stringify({ code: verifyJson.data.desktopAuthCode, codeVerifier: verifier }),
  });
  expect(exchange.status).toBe(200);
  const exchangeJson = (await exchange.json()) as { ok: true; data: { accessToken: string } };

  return {
    harness,
    portalPort,
    sandboxPort,
    portalOrigin,
    sandboxHostPattern,
    accessToken: exchangeJson.data.accessToken,
    close: async () => {
      await closeServer(portalServer);
      await closeServer(sandboxServer);
      harness.close();
    },
  };
}

async function publishBuiltGameToCloud(params: {
  readonly cloud: DualOriginCloudServer;
  readonly outDir: string;
  readonly engineId: "phaser-2d" | "three-3d";
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly visibility: "public" | "unlisted";
  readonly projectKey?: string;
  readonly projectSlug?: string;
  readonly revisionNumber?: number;
}): Promise<PublishedCloudFixture> {
  const { sha256Hex } = await loadCloudPkceModule();
  const collected = await collectFilesRecursive(params.outDir);
  const fileEntries = new Map<string, { bytes: Uint8Array<ArrayBuffer>; contentType: string; sha256Hex: string }>();
  const manifestFiles: Array<{ path: string; bytes: number; sha256Hex: string; contentType: string }> = [];
  let totalBytes = 0;

  for (const file of collected.sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    const bytes = new Uint8Array(await readFile(file.absPath));
    const digest = await sha256Hex(bytes);
    const contentType = guessContentType(file.relPath);
    fileEntries.set(file.relPath, { bytes, contentType, sha256Hex: digest });
    manifestFiles.push({
      path: file.relPath,
      bytes: bytes.byteLength,
      sha256Hex: digest,
      contentType,
    });
    totalBytes += bytes.byteLength;
  }

  const artifactDigestHex = await sha256Hex(JSON.stringify(manifestFiles));
  const createResp = await params.cloud.harness.fetch(`${params.cloud.portalOrigin}/api/v1/publish/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${params.cloud.accessToken}`,
      "content-type": "application/json",
      "cf-connecting-ip": "198.51.100.77",
    },
    body: JSON.stringify({
      manifest: {
        schemaVersion: 1,
        engineId: params.engineId,
        servingProfile: "standard-static",
        entry: "index.html",
        artifactDigestHex,
        files: manifestFiles,
        totalBytes,
      },
      metadata: {
        title: params.title,
        description: params.description,
        tags: params.tags,
        visibility: params.visibility,
        ...(params.projectKey ? { projectKey: params.projectKey } : {}),
        ...(params.projectSlug ? { projectSlug: params.projectSlug } : {}),
        ...(params.revisionNumber !== undefined ? { revisionNumber: params.revisionNumber } : {}),
      },
    }),
  });
  expect(createResp.status).toBe(201);
  const created = (await createResp.json()) as {
    ok: true;
    data: {
      commitUrl: string;
      uploadFiles: ReadonlyArray<{ path: string; uploadUrl: string; sha256Hex: string; bytes: number; contentType: string }>;
    };
  };

  for (const upload of created.data.uploadFiles) {
    const entry = fileEntries.get(upload.path)!;
    const putResp = await params.cloud.harness.fetch(upload.uploadUrl, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${params.cloud.accessToken}`,
        "content-type": upload.contentType,
        "x-pm-sha256": upload.sha256Hex,
        "x-pm-content-length": String(upload.bytes),
        "cf-connecting-ip": "198.51.100.77",
      },
      body: entry.bytes,
    });
    expect(putResp.status).toBe(200);
  }

  const commitResp = await params.cloud.harness.fetch(created.data.commitUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${params.cloud.accessToken}`,
      "content-type": "application/json",
      "cf-connecting-ip": "198.51.100.77",
    },
    body: JSON.stringify({}),
  });
  expect(commitResp.status).toBe(201);
  const committed = (await commitResp.json()) as {
    ok: true;
    data: {
      releaseId: string;
      playUrl: string;
      projectUrl?: string;
      projectSlug?: string;
      sandboxOrigin: string;
    };
  };
  return committed.data;
}

interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
  readonly channels: number;
}

/**
 * Captures the `#pm-game-iframe` pixel region by taking an unclipped viewport screenshot
 * and cropping in Node. Playwright's clipped `locator.screenshot()` issues a clipped CDP
 * `Page.captureScreenshot` that can transiently shift Chromium's OOPIF hit-test transform
 * under mobile emulation (`isMobile: true` + safe-area insets) on Linux SwiftShader.
 */
async function captureIframeRgba(page: Page): Promise<DecodedRgbaImage> {
  const rect = await page.locator("#pm-game-iframe").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, dpr: window.devicePixelRatio };
  });
  const shot = await page.screenshot({ type: "png", timeout: 10_000 });
  const decoded = decodeStandardPngRgba(shot);
  const x0 = Math.max(0, Math.ceil(rect.left * rect.dpr));
  const y0 = Math.max(0, Math.ceil(rect.top * rect.dpr));
  const x1 = Math.min(decoded.width, Math.floor(rect.right * rect.dpr));
  const y1 = Math.min(decoded.height, Math.floor(rect.bottom * rect.dpr));
  const cropW = x1 - x0;
  const cropH = y1 - y0;
  expect(cropW, "visible iframe width in the viewport screenshot").toBeGreaterThan(0);
  expect(cropH, "visible iframe height in the viewport screenshot").toBeGreaterThan(0);
  const channels = decoded.channels;
  const out = new Uint8Array(cropW * cropH * channels);
  for (let y = 0; y < cropH; y += 1) {
    const srcStart = ((y0 + y) * decoded.width + x0) * channels;
    out.set(decoded.pixels.subarray(srcStart, srcStart + cropW * channels), y * cropW * channels);
  }
  return { width: cropW, height: cropH, pixels: out, channels };
}

function measureNonBlankRgba(img: DecodedRgbaImage): { uniqueBuckets: number; nonBackgroundRatio: number } {
  const { width, height, pixels, channels } = img;
  const buckets = new Set<number>();
  const bgR = pixels[0] ?? 0;
  const bgG = pixels[1] ?? 0;
  const bgB = pixels[2] ?? 0;
  let diff = 0;
  let total = 0;
  const stepY = Math.max(1, Math.floor(height / 48));
  const stepX = Math.max(1, Math.floor(width / 48));
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * channels;
      const r = pixels[idx] ?? 0;
      const g = pixels[idx + 1] ?? 0;
      const b = pixels[idx + 2] ?? 0;
      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
      if (Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB) > 20) {
        diff += 1;
      }
      total += 1;
    }
  }
  return { uniqueBuckets: buckets.size, nonBackgroundRatio: total > 0 ? diff / total : 0 };
}

function computeRgbaDiffRatio(a: DecodedRgbaImage, b: DecodedRgbaImage): number {
  expect([b.width, b.height]).toEqual([a.width, a.height]);
  const { width: w, height: h } = a;
  let changed = 0;
  const total = w * h;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const ia = (y * a.width + x) * a.channels;
      const ib = (y * b.width + x) * b.channels;
      const delta =
        Math.abs((a.pixels[ia] ?? 0) - (b.pixels[ib] ?? 0)) +
        Math.abs((a.pixels[ia + 1] ?? 0) - (b.pixels[ib + 1] ?? 0)) +
        Math.abs((a.pixels[ia + 2] ?? 0) - (b.pixels[ib + 2] ?? 0));
      if (delta > 16) changed += 1;
    }
  }
  return total > 0 ? changed / total : 0;
}

async function waitForSandboxFrame(page: Page, sandboxOrigin: string): Promise<Frame> {
  const predicate = (frame: Frame) => URL.canParse(frame.url()) && new URL(frame.url()).origin === sandboxOrigin;
  return page.frames().find(predicate) ?? page.waitForEvent("framenavigated", { predicate, timeout: 15_000 });
}

async function trackLiveIframe(page: Page): Promise<() => Promise<void>> {
  await page.locator("#pm-game-iframe").evaluate((el) => {
    const element = el as HTMLIFrameElement;
    const tracker = { element, context: element.contentWindow, src: element.src, loads: 0 };
    (window as PortalWindow).liveIframe = tracker;
    element.addEventListener("load", () => { tracker.loads += 1; });
  });
  return async () => {
    const unchanged = await page.locator("#pm-game-iframe").evaluate((el) => {
      const iframe = el as HTMLIFrameElement;
      const live = (window as PortalWindow).liveIframe;
      return {
        sameElement: iframe === live?.element,
        sameContext: iframe.contentWindow === live?.context,
        sameSrc: iframe.src === live?.src,
        extraLoads: live?.loads,
      };
    });
    expect(unchanged).toEqual({ sameElement: true, sameContext: true, sameSrc: true, extraLoads: 0 });
  };
}

async function readFrameSnapshot(frame: Frame): Promise<GameSnapshot> {
  return frame.evaluate(() =>
    (window as GameWindow).__PRESSMAKE__!.getSnapshot(),
  );
}

async function waitForGamePhase(frame: Frame, phase: "menu" | "playing"): Promise<void> {
  await frame.waitForFunction((expected) => (window as GameWindow).__PRESSMAKE__?.getSnapshot().phase === expected,
    phase, { timeout: 10_000 });
}

async function auditPlayShellLayout(page: Page): Promise<LayoutAudit> {
  return page.evaluate(() => {
    const pickRect = (el: Element | null) => {
      const r = el?.getBoundingClientRect();
      return r
        ? { left: r.left, top: r.top, width: r.width, height: r.height, bottom: r.bottom, right: r.right }
        : { left: 0, top: 0, width: 0, height: 0, bottom: 0, right: 0 };
    };
    const stageEl = document.getElementById("pm-play-stage");
    const iframeEl = document.getElementById("pm-game-iframe") as HTMLIFrameElement | null;
    const navEl = document.querySelector(".pm-play-nav");
    const metaEl = document.querySelector(".pm-cinema-meta");
    const stageRect = pickRect(stageEl);
    const iframeRect = pickRect(iframeEl);
    const navRect = pickRect(navEl);
    const metaRect = pickRect(metaEl);

    const interactiveControls: Array<{
      tag: string;
      label: string;
      width: number;
      height: number;
      left: number;
      top: number;
      right: number;
      bottom: number;
    }> = [];
    for (const node of Array.from(document.querySelectorAll(".pm-page-play a, .pm-page-play button"))) {
      const el = node as HTMLElement;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || el.closest("[hidden]")) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      interactiveControls.push({
        tag: el.tagName.toLowerCase(),
        label: (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " "),
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10,
        left: Math.round(r.left * 10) / 10,
        top: Math.round(r.top * 10) / 10,
        right: Math.round(r.right * 10) / 10,
        bottom: Math.round(r.bottom * 10) / 10,
      });
    }

    let crossOriginBlocked = false;
    try {
      const doc = iframeEl?.contentDocument;
      crossOriginBlocked = doc === null || doc === undefined;
    } catch {
      crossOriginBlocked = true;
    }

    const minTouchWidth = interactiveControls.length > 0
      ? Math.min(...interactiveControls.map((c) => c.width))
      : 0;
    const minTouchHeight = interactiveControls.length > 0
      ? Math.min(...interactiveControls.map((c) => c.height))
      : 0;

    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      overflowX: Math.max(
        0,
        document.documentElement.scrollWidth - window.innerWidth,
        document.body.scrollWidth - window.innerWidth,
      ),
      viewportMeta: document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? null,
      hasPlayBodyClass: document.body.classList.contains("pm-page-play"),
      stageRect,
      iframeRect,
      navRect,
      metaRect,
      stageHeightRatio: window.innerHeight > 0 ? stageRect.height / window.innerHeight : 0,
      iframeHeightRatio: window.innerHeight > 0 ? iframeRect.height / window.innerHeight : 0,
      iframeAttrs: {
        src: iframeEl?.getAttribute("src") ?? null,
        sandbox: iframeEl?.getAttribute("sandbox") ?? null,
        allow: iframeEl?.getAttribute("allow") ?? null,
        referrerpolicy: iframeEl?.getAttribute("referrerpolicy") ?? null,
        loading: iframeEl?.getAttribute("loading") ?? null,
      },
      interactiveControls,
      minTouchWidth,
      minTouchHeight,
      crossOriginBlocked,
    };
  });
}

async function getFrameElementPageCenter(
  page: Page,
  frame: Frame,
  selector: string,
): Promise<{ x: number; y: number; rect: { left: number; top: number; right: number; bottom: number; width: number; height: number } }> {
  const iframe = page.locator("#pm-game-iframe");
  const size = await iframe.evaluate((el) => ({ width: el.clientWidth, height: el.clientHeight }));
  await frame.waitForFunction(({ width, height }) => innerWidth === width && innerHeight === height, size, {
    timeout: 10_000,
  });
  const el = frame.locator(selector);
  await el.waitFor({ state: "visible", timeout: 10_000 });
  // Let both the portal and cross-origin OOPIF commit a compositor frame so Chromium's
  // OOPIF hit-test surface transform is synced before dispatching real touch events.
  const afterFrames = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  await Promise.all([page.evaluate(afterFrames), frame.evaluate(afterFrames)]);
  const box = await el.boundingBox();
  expect(box, `Expected a visible ${selector} inside the sandbox`).not.toBeNull();
  const { x: left, y: top, width, height } = box!;
  const x = left + width / 2;
  const y = top + height / 2;
  expect(await iframe.evaluate((iframe, { x, y }) => document.elementFromPoint(x, y) === iframe, { x, y }), selector).toBe(true);
  expect(await el.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return element.contains(hit);
  }), selector).toBe(true);
  return { x, y, rect: { left, top, right: left + width, bottom: top + height, width, height } };
}

async function observeNativeTouch(frame: Frame, selector: string): Promise<() => Promise<void>> {
  const target = frame.locator(selector);
  await target.evaluate((element) => {
    const node = element as HTMLElement;
    for (const type of ["touchstart", "touchend"]) {
      node.addEventListener(type, (event) => {
        node.dataset[type] = String(event.isTrusted && event instanceof TouchEvent && event.changedTouches.length === 1);
      }, { once: true, passive: true, capture: true });
    }
  });
  return async () => {
    expect(await target.evaluate((node) => {
      const { touchstart, touchend } = (node as HTMLElement).dataset;
      return [touchstart, touchend];
    }), `${selector} receives trusted touch start and release in the sandbox`).toEqual(["true", "true"]);
  };
}

async function holdTouchUntil(page: Page, x: number, y: number, observeMovement: () => Promise<unknown>): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y, id: 1 }],
    });
    try {
      await observeMovement();
    } finally {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
  } finally {
    await cdp.detach();
  }
}

async function waitForNonBlankIframeFirstFrame(page: Page, frame: Frame, navStartMs: number): Promise<number> {
  await frame.waitForFunction(() => {
    const snapshot = (window as GameWindow).__PRESSMAKE__?.getSnapshot();
    return snapshot?.metrics.rendererBackend === "webgl2" || snapshot?.metrics.heroTextureLoaded === true;
  }, undefined, { timeout: 15_000 });
  await frame.locator("canvas").first().waitFor({ state: "visible", timeout: 15_000 });
  let capturedMs = 0;
  await expect.poll(async () => {
    const img = await captureIframeRgba(page);
    capturedMs = Math.round(performance.now() - navStartMs);
    const stats = measureNonBlankRgba(img);
    return stats.uniqueBuckets >= 6 && stats.nonBackgroundRatio >= 0.03;
  }, { timeout: 15_000 }).toBe(true);
  return capturedMs;
}

async function tapStartAndMeasureFeedback(page: Page, frame: Frame, minPixelDifference: number): Promise<number> {
  const before = await captureIframeRgba(page);
  const start = await getFrameElementPageCenter(page, frame, "#btn-start");
  expect(start.rect.top).toBeGreaterThanOrEqual(0);
  expect(start.rect.bottom).toBeLessThanOrEqual(page.viewportSize()!.height);
  const verifyTouch = await observeNativeTouch(frame, "#btn-start");
  const tapTime = performance.now();
  await page.touchscreen.tap(start.x, start.y);
  await waitForGamePhase(frame, "playing");
  let capturedMs = 0;
  await expect.poll(async () => {
    const after = await captureIframeRgba(page);
    capturedMs = Math.round(performance.now() - tapTime);
    return computeRgbaDiffRatio(before, after);
  }, { timeout: 10_000 }).toBeGreaterThan(minPixelDifference);
  await verifyTouch();
  return capturedMs;
}

describe("PressMake Cloud R6-C mobile play shell & same-iframe fullscreen E2E (dual-origin Chromium)", () => {
  const tempDirs: string[] = [];
  const timings: TimingSummary[] = [];
  let browser: Browser;
  let cloud: DualOriginCloudServer;
  let gateRushRelease: PublishedCloudFixture;
  let clockworkRelease: PublishedCloudFixture;
  let unlistedRelease: PublishedCloudFixture;
  let modCheckRelease: PublishedCloudFixture;

  beforeAll(async () => {
    const workRoot = await mkdtemp(path.join(os.tmpdir(), "pm-r6c-cloud-mobile-"));
    tempDirs.push(workRoot);

    // 1. Build real baseline 2D portrait Phaser game (`gate-rush`) & 3D responsive Three.js game (`clockwork-puzzle-pilot`)
    const { Phaser2DEngineAdapter } = await loadPhaserEngineModule();
    const { Three3DEngineAdapter } = await loadThreeEngineModule();

    const phaserAdapter = new Phaser2DEngineAdapter();
    const gateSrc = path.join(workRoot, "gate-rush-src");
    const gateOut = path.join(workRoot, "gate-rush-dist");
    await phaserAdapter.scaffold(gateSrc, "gate-rush", "算术门军团");
    await phaserAdapter.build(gateSrc, gateOut, DEFAULT_LIMITS);

    const threeAdapter = new Three3DEngineAdapter();
    const clockSrc = path.join(workRoot, "clockwork-src");
    const clockOut = path.join(workRoot, "clockwork-dist");
    await threeAdapter.scaffold(clockSrc, "clockwork-puzzle-pilot", "黄铜机关盒");
    await threeAdapter.build(clockSrc, clockOut, DEFAULT_LIMITS);

    // 2. Mount real Cloud Worker on two independent origins (`play.localhost:<P1>` & `g-{id}.localhost:<P2>`)
    cloud = await mountDualOriginCloudHarness();

    gateRushRelease = await publishBuiltGameToCloud({
      cloud,
      outDir: gateOut,
      engineId: "phaser-2d",
      title: "算术门军团 · 竖屏试玩",
      description: "单手触控左右穿梭算术门，测试公网手机端大画幅试玩壳。",
      tags: ["2d", "mobile", "arcade"],
      visibility: "public",
      projectKey: "proj_r6c_gate_rush",
      projectSlug: "gate-rush-mobile",
      revisionNumber: 1,
    });

    clockworkRelease = await publishBuiltGameToCloud({
      cloud,
      outDir: clockOut,
      engineId: "three-3d",
      title: "黄铜机关盒 · 3D 解谜",
      description: "响应式 3D 耦合齿轮解谜，测试同 iframe 全屏回退与进度保留。",
      tags: ["3d", "puzzle"],
      visibility: "public",
      projectKey: "proj_r6c_clockwork",
      projectSlug: "clockwork-box-mobile",
      revisionNumber: 1,
    });

    unlistedRelease = await publishBuiltGameToCloud({
      cloud,
      outDir: gateOut,
      engineId: "phaser-2d",
      title: "私密分享试玩版",
      description: "仅持直链可玩，不进入广场索引。",
      tags: ["unlisted"],
      visibility: "unlisted",
      projectKey: "proj_r6c_unlisted",
      revisionNumber: 1,
    });

    modCheckRelease = await publishBuiltGameToCloud({
      cloud,
      outDir: gateOut,
      engineId: "phaser-2d",
      title: "下架校验测试作品",
      description: "验证隐藏/下架 fail-closed 拦截。",
      tags: ["safety"],
      visibility: "public",
      projectKey: "proj_r6c_mod_check",
      projectSlug: "r6c-mod-check",
      revisionNumber: 1,
    });

    // 3. Launch real Chromium (supports WebGL2 in CI via SwiftShader policy)
    const resolved = await resolveChromiumBinary();
    const webglPolicy = resolveRunnerWebglPolicy(WEBGL_PROFILE);
    browser = await chromium.launch({
      headless: true,
      ...(resolved.executablePath ? { executablePath: resolved.executablePath } : {}),
      // Chrome Headless Shell does not enable site isolation by default on every OS.
      args: [...chromiumPlatformArgs(), ...webglPolicy.renderingArgs, "--site-per-process"],
    });
  }, 120_000);

  afterAll(async () => {
    if (timings.length > 0) {
      console.info("[R6-C metrics]", JSON.stringify(timings));
    }
    if (browser) await browser.close();
    if (cloud) await cloud.close();
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("renders >=70% portrait viewport stage with >=44px controls, zero overflow, and real touch gameplay on 2D Phaser (/g/:id) and 3D Clockwork (/p/:slug) anonymously", async () => {
    const cases = [
      {
        label: "2D Phaser gate-rush (/g/:releaseId) 390x844",
        url: gateRushRelease.playUrl,
        sandboxOrigin: gateRushRelease.sandboxOrigin,
        verifyTouchGameplay: async (page: Page, frame: Frame) => {
          const firstTouchFeedbackMs = await tapStartAndMeasureFeedback(page, frame, 0.05);
          const right = await getFrameElementPageCenter(page, frame, "#touch-right");
          expect(right.rect.bottom).toBeLessThanOrEqual(844 - PORTRAIT_INSETS.bottom);
          expect(await page.evaluate(() => scrollY)).toBe(0);

          const verifyRightTouch = await observeNativeTouch(frame, "#touch-right");
          const beforeMove = await readFrameSnapshot(frame);
          await holdTouchUntil(page, right.x, right.y, () => frame.waitForFunction((before) => {
            const snapshot = (window as GameWindow).__PRESSMAKE__!.getSnapshot();
            return snapshot.tick > before.tick && Number(snapshot.metrics.playerX) > Number(before.metrics.playerX);
          }, beforeMove, { timeout: 10_000 }));
          const released = await readFrameSnapshot(frame);
          const maxReleaseDrift = 8;
          // The lane clamps playerX at 124. Leave room for drift to remain observable.
          expect(Number(released.metrics.playerX)).toBeLessThan(124 - maxReleaseDrift);
          await frame.waitForFunction((tick) => (window as GameWindow).__PRESSMAKE__!.getSnapshot().tick >= tick + 12,
            released.tick, { timeout: 10_000 });
          const settled = await readFrameSnapshot(frame);
          expect(Math.abs(Number(settled.metrics.playerX) - Number(released.metrics.playerX))).toBeLessThan(maxReleaseDrift);
          await verifyRightTouch();
          expect(await page.evaluate(() => scrollY)).toBe(0);

          return firstTouchFeedbackMs;
        },
      },
      {
        label: "3D Clockwork (/p/:slug) 390x844",
        url: clockworkRelease.projectUrl!,
        sandboxOrigin: clockworkRelease.sandboxOrigin,
        verifyTouchGameplay: async (page: Page, frame: Frame) => {
          const firstTouchFeedbackMs = await tapStartAndMeasureFeedback(page, frame, 0.02);
          const renderer = await frame.evaluate(() => {
            const gl = document.querySelector("canvas")?.getContext("webgl2");
            if (!gl) return null;
            const debug = gl.getExtension("WEBGL_debug_renderer_info");
            return String(gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER));
          });
          expect(renderer).toBeTruthy();
          if (process.platform === "linux" && resolveRunnerWebglPolicy(WEBGL_PROFILE).softwareWebgl) {
            expect(renderer).toMatch(/SwiftShader/i);
          }
          console.info("[R6-C renderer]", { platform: process.platform, arch: process.arch, chromium: browser.version(), renderer });

          const gearAPos = await getFrameElementPageCenter(page, frame, "#btn-gear-a");
          expect(gearAPos.rect.bottom).toBeLessThanOrEqual(844 - PORTRAIT_INSETS.bottom);
          expect(await page.evaluate(() => window.scrollY)).toBe(0);

          const verifyGearTouch = await observeNativeTouch(frame, "#btn-gear-a");
          expect((await readFrameSnapshot(frame)).metrics.movesUsed).toBe(0);
          await page.touchscreen.tap(gearAPos.x, gearAPos.y);
          await frame.waitForFunction(
            () => Number((window as GameWindow).__PRESSMAKE__?.getSnapshot().metrics.movesUsed) === 1,
            undefined,
            { timeout: 10_000 },
          );
          const released = await readFrameSnapshot(frame);
          await frame.waitForFunction((tick) => (window as GameWindow).__PRESSMAKE__!.getSnapshot().tick >= tick + 12,
            released.tick, { timeout: 10_000 });
          const settled = await readFrameSnapshot(frame);
          expect(settled.metrics.movesUsed).toBe(1);
          expect(settled.metrics.gearAStep).toBe(1);
          expect(settled.metrics.gearBStep).toBe(1);
          await verifyGearTouch();
          return firstTouchFeedbackMs;
        },
      },
    ];

    for (const c of cases) {
      let context: BrowserContext | undefined;
      try {
        context = await browser.newContext(MOBILE_CONTEXT);
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: PORTRAIT_INSETS });
        const pageErrors: string[] = [];
        const consoleErrors: Array<{ text: string; url: string }> = [];
        const externalRequests: string[] = [];
        const failedResponses: Array<{ url: string; status: number }> = [];

        page.on("pageerror", (err) => pageErrors.push(err.stack ?? err.message));
        page.on("console", (msg) => {
          if (msg.type() === "error") {
            const url = msg.location().url || "";
            if (url === `${cloud.portalOrigin}/favicon.ico`) return;
            consoleErrors.push({ text: msg.text(), url });
          }
        });
        page.on("response", (res) => {
          if (res.status() >= 400) {
            if (res.status() === 404 && res.url() === `${cloud.portalOrigin}/favicon.ico`) {
              return;
            }
            failedResponses.push({ url: res.url(), status: res.status() });
          }
        });
        page.on("request", (req) => {
          const reqUrl = req.url();
          if (
            !([cloud.portalOrigin, c.sandboxOrigin].includes(new URL(reqUrl).origin)) &&
            !reqUrl.startsWith("data:") &&
            !reqUrl.startsWith("blob:")
          ) {
            externalRequests.push(reqUrl);
          }
        });

        const navStart = performance.now();
        const response = await page.goto(c.url, { waitUntil: "domcontentloaded" });
        expect(response?.status()).toBe(200);

        const frame = await waitForSandboxFrame(page, c.sandboxOrigin);
        const [firstFrameMs, interactiveMs] = await Promise.all([
          waitForNonBlankIframeFirstFrame(page, frame, navStart).catch(async (cause) => {
            const snapshot = await readFrameSnapshot(frame).catch(() => null);
            throw new Error(`${c.label} first frame failed: ${JSON.stringify({
              phase: snapshot?.phase, metrics: snapshot?.metrics, pageErrors, consoleErrors, failedResponses,
            })}`, { cause });
          }),
          waitForGamePhase(frame, "menu")
            .then(() => getFrameElementPageCenter(page, frame, "#btn-start:enabled"))
            .then(() => Math.round(performance.now() - navStart)),
        ]);
        await expect.poll(async () => {
          const { targetInfos } = await cdp.send("Target.getTargets");
          return targetInfos.some((target) => target.type === "iframe" && target.url === frame.url());
        }, { message: `${c.label} must render in a cross-process Chromium iframe` }).toBe(true);

        const audit = await auditPlayShellLayout(page);
        expect(audit.hasPlayBodyClass).toBe(true);
        expect(audit.viewportMeta).toContain("viewport-fit=cover");
        expect(audit.overflowX, c.label).toBe(0);
        expect(audit.stageHeightRatio, c.label).toBeGreaterThanOrEqual(0.7);
        expect(audit.iframeHeightRatio, c.label).toBeGreaterThanOrEqual(0.7);
        expect(audit.stageRect.top).toBeLessThan(audit.metaRect.top);
        expect(audit.navRect.bottom).toBeGreaterThanOrEqual(PORTRAIT_INSETS.top + 44);
        expect(audit.iframeRect.top).toBeCloseTo(audit.navRect.bottom);
        expect(audit.iframeRect.bottom).toBeCloseTo(844 - PORTRAIT_INSETS.bottom);
        expect(audit.iframeAttrs.loading).toBe("eager");
        expect(audit.iframeAttrs.sandbox).toBe("allow-scripts allow-same-origin");
        expect(audit.iframeAttrs.referrerpolicy).toBe("no-referrer");
        expect(audit.iframeAttrs.src).toBe(`${c.sandboxOrigin}/index.html`);
        expect(audit.crossOriginBlocked).toBe(true);
        expect(audit.minTouchWidth, JSON.stringify(audit.interactiveControls)).toBeGreaterThanOrEqual(44);
        expect(audit.minTouchHeight, JSON.stringify(audit.interactiveControls)).toBeGreaterThanOrEqual(44);
        expect(externalRequests).toEqual([]);

        const firstTouchFeedbackMs = await c.verifyTouchGameplay(page, frame);

        // Simulate mobile browser toolbar expanding/collapsing (dynamic viewport height 844 -> 664 -> 844)
        await page.setViewportSize({ width: 390, height: 664 });
        const toolbarAudit = await auditPlayShellLayout(page);
        expect(toolbarAudit.overflowX, c.label).toBe(0);
        expect(toolbarAudit.iframeRect.height / (664 - PORTRAIT_INSETS.top - PORTRAIT_INSETS.bottom), c.label)
          .toBeGreaterThanOrEqual(0.7);
        expect(toolbarAudit.iframeRect.bottom, c.label).toBeCloseTo(664 - PORTRAIT_INSETS.bottom);

        // A wrap in the real toolbar must reduce the stage height without pushing its bottom offscreen.
        await page.evaluate(() => {
          for (const el of Array.from(document.querySelectorAll("[data-play-view-count], .pm-like-count"))) {
            el.textContent = String(Number.MAX_SAFE_INTEGER);
          }
        });
        const wrapped = await auditPlayShellLayout(page);
        expect(wrapped.navRect.height).toBeGreaterThan(toolbarAudit.navRect.height);
        expect(wrapped.overflowX).toBe(0);
        expect(wrapped.iframeRect.bottom).toBeCloseTo(664 - PORTRAIT_INSETS.bottom);
        expect(wrapped.iframeRect.height / (664 - PORTRAIT_INSETS.top - PORTRAIT_INSETS.bottom)).toBeGreaterThanOrEqual(0.7);
        await page.setViewportSize({ width: 390, height: 844 });

        expect(pageErrors, c.label).toEqual([]);
        expect(failedResponses, c.label).toEqual([]);
        expect(consoleErrors, c.label).toEqual([]);

        timings.push({
          label: c.label,
          navigationToFirstFrameMs: firstFrameMs,
          navigationToInteractiveMs: interactiveMs,
          firstTouchToFeedbackMs: firstTouchFeedbackMs,
          stageHeightRatio: Math.round(audit.stageHeightRatio * 1000) / 1000,
          iframeHeightRatio: Math.round(audit.iframeHeightRatio * 1000) / 1000,
          minTouchPx: Math.min(audit.minTouchWidth, audit.minTouchHeight),
          overflowX: audit.overflowX,
        });
      } finally {
        await context?.close();
      }
    }
  }, 90_000);

  it("boots Gate Rush in a zero-size cross-origin iframe and presents a playable frame when resized", async () => {
    const context = await browser.newContext(MOBILE_CONTEXT);
    let resumeGameScripts!: () => void;
    const viewportCollapsed = new Promise<void>((resolve) => { resumeGameScripts = resolve; });
    try {
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.stack ?? err.message));
      // Let the iframe navigate, then collapse it before the game initializes WebGL.
      await page.route(`${gateRushRelease.sandboxOrigin}/assets/main.js`, async (route) => {
        await viewportCollapsed;
        await route.continue();
      });

      const response = await page.goto(gateRushRelease.playUrl, { waitUntil: "domcontentloaded" });
      expect(response?.status()).toBe(200);
      const frame = await waitForSandboxFrame(page, gateRushRelease.sandboxOrigin);
      const iframe = page.locator("#pm-game-iframe");
      await iframe.evaluate((el) => {
        el.style.setProperty("width", "0", "important");
        el.style.setProperty("height", "0", "important");
      });
      // A collapsed iframe may throttle RAF. Poll from Chromium until Phaser has booted.
      const polling = { polling: 50, timeout: 15_000 };
      await frame.waitForFunction(() => innerWidth === 0 && innerHeight === 0, undefined, polling);
      resumeGameScripts();
      await frame.waitForFunction(() => {
        const metrics = (window as GameWindow).__PRESSMAKE__?.getSnapshot().metrics;
        return metrics?.rendererType === "webgl" && metrics.heroTextureLoaded === true;
      }, undefined, polling).catch((cause) => {
        throw new Error(`Gate Rush did not boot at a zero-size viewport: ${pageErrors.join("\n")}`, { cause });
      });

      await iframe.evaluate((el) => {
        el.style.removeProperty("width");
        el.style.removeProperty("height");
      });
      await waitForNonBlankIframeFirstFrame(page, frame, performance.now());
      await tapStartAndMeasureFeedback(page, frame, 0.05);
      expect(pageErrors).toEqual([]);
    } finally {
      resumeGameScripts();
      await context.close();
    }
  }, 90_000);

  it("preserves the exact same iframe with zero reloads and zero progress loss across unavailable/rejected Fullscreen fallback, landscape rotation, and native desktop Fullscreen", async () => {
    // 1. Mobile portrait 390x844: Fullscreen API unavailable (iPhone Safari) & rejected Promise fallback + rotation
    const mobileCtx = await browser.newContext(MOBILE_CONTEXT);
    try {
      const page = await mobileCtx.newPage();
      const cdp = await mobileCtx.newCDPSession(page);
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: PORTRAIT_INSETS });
      let sandboxNavCount = 0;
      page.on("framenavigated", (frame) => {
        if (frame !== page.mainFrame() && frame.url().startsWith(clockworkRelease.sandboxOrigin)) {
          sandboxNavCount += 1;
        }
      });

      await page.goto(clockworkRelease.projectUrl!, { waitUntil: "load" });
      const frame = await waitForSandboxFrame(page, clockworkRelease.sandboxOrigin);
      await frame.locator("#btn-start:enabled").waitFor({ state: "visible", timeout: 15_000 });
      expect(sandboxNavCount).toBe(1);

      // Start game and advance live state (movesUsed = 1, gearAStep = 1, gearBStep = 1)
      const startPos = await getFrameElementPageCenter(page, frame, "#btn-start");
      await page.touchscreen.tap(startPos.x, startPos.y);
      await waitForGamePhase(frame, "playing");
      const gearAPos = await getFrameElementPageCenter(page, frame, "#btn-gear-a");
      await page.touchscreen.tap(gearAPos.x, gearAPos.y);
      await frame.waitForFunction(() => {
        const s = (window as GameWindow).__PRESSMAKE__?.getSnapshot();
        return s && Number(s.metrics.movesUsed) === 1 && Number(s.metrics.cooldownTicksRemaining) === 0;
      }, undefined, { timeout: 10_000 });

      const expectSameIframe = await trackLiveIframe(page);
      await page.evaluate(() => {
        const stage = document.getElementById("pm-play-stage")!;
        Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: false });
        Object.defineProperty(stage, "requestFullscreen", { configurable: true, value: undefined });
        Object.defineProperty(stage, "webkitRequestFullscreen", { configurable: true, value: undefined });
        window.scrollTo(0, 36);
      });
      const preExpandScrollY = await page.evaluate(() => scrollY);
      expect(preExpandScrollY).toBe(36);

      const fullscreen = page.locator("[data-fullscreen-target]");
      const exit = page.locator("[data-exit-expanded]");
      await fullscreen.tap();
      expect(await page.locator("#pm-play-stage").getAttribute("data-fullscreen-state")).toBe("expanded");
      const expanded = await auditPlayShellLayout(page);
      expect(expanded.overflowX).toBe(0);
      expect(expanded.iframeRect.height).toBeGreaterThanOrEqual(690);
      expect(expanded.iframeRect.bottom).toBeCloseTo(844 - PORTRAIT_INSETS.bottom);
      expect(expanded.interactiveControls).toHaveLength(1);
      expect(expanded.minTouchWidth).toBeGreaterThanOrEqual(44);
      expect(expanded.minTouchHeight).toBeGreaterThanOrEqual(44);
      const exitBox = await exit.boundingBox();
      expect(exitBox!.y).toBeGreaterThanOrEqual(PORTRAIT_INSETS.top);
      expect(exitBox!.y + exitBox!.height).toBeLessThanOrEqual(expanded.iframeRect.top);
      expect(await exit.evaluate((el) => document.activeElement === el)).toBe(true);
      expect(await page.evaluate(() => {
        window.scrollTo(0, 90);
        return document.querySelector<HTMLElement>(".pm-play-nav")!.inert &&
          getComputedStyle(document.body).position === "fixed" && scrollY === 0;
      })).toBe(true);
      await expectSameIframe();
      expect(sandboxNavCount).toBe(1);

      // In-game progress survived entering expanded mode; complete the puzzle inside expanded mode
      const midSnap = await readFrameSnapshot(frame);
      expect(midSnap.metrics.movesUsed).toBe(1);
      expect(midSnap.metrics.gearAStep).toBe(1);

      const gearBPos = await getFrameElementPageCenter(page, frame, "#btn-gear-b");
      await page.touchscreen.tap(gearBPos.x, gearBPos.y);
      await frame.waitForFunction(
        () => (window as GameWindow).__PRESSMAKE__?.getSnapshot().metrics.solved === true,
        undefined,
        { timeout: 10_000 },
      );

      // Exercise suspension/resumption and rotation without navigating the live game.
      await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
      await cdp.send("Page.setWebLifecycleState", { state: "active" });
      await page.setViewportSize({ width: 844, height: 390 });
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: LANDSCAPE_INSETS });
      const landscape = await auditPlayShellLayout(page);
      expect(landscape.overflowX).toBe(0);
      expect(landscape.iframeRect.height).toBeGreaterThanOrEqual(300);
      expect(landscape.iframeRect.left).toBeCloseTo(LANDSCAPE_INSETS.left);
      expect(landscape.iframeRect.right).toBeCloseTo(844 - LANDSCAPE_INSETS.right);
      expect(landscape.iframeRect.bottom).toBeCloseTo(390 - LANDSCAPE_INSETS.bottom);
      const rotatedExit = await exit.boundingBox();
      expect(rotatedExit!.x + rotatedExit!.width).toBeLessThanOrEqual(844 - LANDSCAPE_INSETS.right);
      await expectSameIframe();
      expect(sandboxNavCount).toBe(1);

      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: PORTRAIT_INSETS });
      await page.setViewportSize(MOBILE_CONTEXT.viewport);
      await exit.tap();
      expect(await page.locator("#pm-play-stage").getAttribute("data-fullscreen-state")).toBe("idle");
      expect(await fullscreen.evaluate((el) => document.activeElement === el)).toBe(true);
      expect(await page.evaluate(() => ({
        scrollY,
        fixed: getComputedStyle(document.body).position === "fixed",
        navInert: document.querySelector<HTMLElement>(".pm-play-nav")!.inert,
      }))).toEqual({ scrollY: preExpandScrollY, fixed: false, navInert: false });
      await expectSameIframe();
      expect(sandboxNavCount).toBe(1);
      expect((await readFrameSnapshot(frame)).metrics.solved).toBe(true);

      // 2. Rejected requestFullscreen() Promise fallback + Escape key exit
      await page.evaluate(() => {
        const stage = document.getElementById("pm-play-stage")!;
        Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
        Object.defineProperty(stage, "requestFullscreen", {
          configurable: true,
          value: () => Promise.reject(new DOMException("Denied", "NotAllowedError")),
        });
      });
      await fullscreen.tap();
      await page.waitForFunction(() => document.getElementById("pm-play-stage")?.getAttribute("data-fullscreen-state") === "expanded");
      expect(sandboxNavCount).toBe(1);
      expect(await exit.evaluate((el) => document.activeElement === el)).toBe(true);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => document.getElementById("pm-play-stage")?.getAttribute("data-fullscreen-state") === "idle");
      expect(sandboxNavCount).toBe(1);
      await expectSameIframe();
      expect(await fullscreen.evaluate((el) => document.activeElement === el)).toBe(true);
      expect(await page.evaluate(() => scrollY)).toBe(preExpandScrollY);
      expect((await readFrameSnapshot(frame)).metrics.solved).toBe(true);

      // Restore the real API and verify that it also works from a trusted mobile touch.
      await page.evaluate(() => {
        const stage = document.getElementById("pm-play-stage")!;
        Reflect.deleteProperty(document, "fullscreenEnabled");
        Reflect.deleteProperty(stage, "requestFullscreen");
        Reflect.deleteProperty(stage, "webkitRequestFullscreen");
      });
      await fullscreen.tap();
      await page.waitForFunction(() =>
        document.fullscreenElement === document.getElementById("pm-play-stage") &&
        document.getElementById("pm-play-stage")?.getAttribute("data-fullscreen-state") === "native");
      const nativeAudit = await auditPlayShellLayout(page);
      expect(nativeAudit.iframeRect.bottom).toBeCloseTo(844 - PORTRAIT_INSETS.bottom);
      const nativeExit = await exit.boundingBox();
      expect(nativeExit!.y).toBeGreaterThanOrEqual(PORTRAIT_INSETS.top);
      expect(nativeExit!.width).toBeGreaterThanOrEqual(44);
      expect(nativeExit!.height).toBeGreaterThanOrEqual(44);
      expect(nativeExit!.y + nativeExit!.height).toBeLessThanOrEqual(nativeAudit.iframeRect.top);
      await expectSameIframe();
      await exit.tap();
      await page.waitForFunction(() => document.getElementById("pm-play-stage")?.getAttribute("data-fullscreen-state") === "idle");
      expect(await fullscreen.evaluate((el) => document.activeElement === el)).toBe(true);
      expect(await page.evaluate(() => scrollY)).toBe(preExpandScrollY);
      await expectSameIframe();
      expect(sandboxNavCount).toBe(1);
      expect((await readFrameSnapshot(frame)).metrics.solved).toBe(true);
    } finally {
      await mobileCtx.close();
    }

    // 3. Normal mobile landscape (844x390) layout & touch check
    const landscapeCtx = await browser.newContext({ ...MOBILE_CONTEXT, viewport: { width: 844, height: 390 } });
    try {
      const page = await landscapeCtx.newPage();
      const cdp = await landscapeCtx.newCDPSession(page);
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: LANDSCAPE_INSETS });
      await page.goto(gateRushRelease.playUrl, { waitUntil: "domcontentloaded" });
      const frame = await waitForSandboxFrame(page, gateRushRelease.sandboxOrigin);
      await frame.locator("#btn-start:enabled").waitFor({ state: "visible", timeout: 15_000 });
      const audit = await auditPlayShellLayout(page);
      expect(audit.overflowX).toBe(0);
      expect(audit.stageHeightRatio).toBeGreaterThanOrEqual(0.7);
      expect(audit.minTouchWidth).toBeGreaterThanOrEqual(44);
      expect(audit.minTouchHeight).toBeGreaterThanOrEqual(44);
      const startPos = await getFrameElementPageCenter(page, frame, "#btn-start");
      expect(startPos.rect.bottom).toBeLessThanOrEqual(390 - LANDSCAPE_INSETS.bottom);
      expect(audit.iframeRect.left).toBeCloseTo(LANDSCAPE_INSETS.left);
      expect(audit.iframeRect.bottom).toBeCloseTo(390 - LANDSCAPE_INSETS.bottom);
      await page.touchscreen.tap(startPos.x, startPos.y);
      await waitForGamePhase(frame, "playing");
      expect(await page.evaluate(() => scrollY)).toBe(0);
    } finally {
      await landscapeCtx.close();
    }

    // 4. Desktop 1280x720 cinema 16:9 preservation + native Chromium requestFullscreen() success path
    const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    try {
      const page = await desktopCtx.newPage();
      let sandboxNavCount = 0;
      page.on("framenavigated", (frame) => {
        if (frame !== page.mainFrame() && frame.url().startsWith(gateRushRelease.sandboxOrigin)) {
          sandboxNavCount += 1;
        }
      });

      await page.goto(gateRushRelease.playUrl, { waitUntil: "load" });
      const frame = await waitForSandboxFrame(page, gateRushRelease.sandboxOrigin);
      await frame.locator("#btn-start:enabled").waitFor({ state: "visible", timeout: 15_000 });
      expect(sandboxNavCount).toBe(1);

      const desktopAudit = await auditPlayShellLayout(page);
      expect(desktopAudit.overflowX).toBe(0);
      expect(desktopAudit.stageRect.height).toBeCloseTo(584, 0);
      expect(desktopAudit.stageRect.width).toBeCloseTo(584 * 16 / 9, 0);
      expect(desktopAudit.stageRect.top).toBe(69);
      const expectSameIframe = await trackLiveIframe(page);

      await frame.locator("#btn-start").click();
      await waitForGamePhase(frame, "playing");

      // Native desktop fullscreen retains the original iframe as the fullscreen element.
      const fullscreen = page.locator("[data-fullscreen-target]");
      await fullscreen.click();
      await page.waitForFunction(() =>
        document.fullscreenElement === document.getElementById("pm-game-iframe") &&
        document.getElementById("pm-play-stage")?.getAttribute("data-fullscreen-state") === "native");
      await expectSameIframe();
      expect(sandboxNavCount).toBe(1);

      await page.evaluate(() => document.exitFullscreen());
      await page.waitForFunction(() => document.fullscreenElement === null && document.getElementById("pm-play-stage")?.getAttribute("data-fullscreen-state") === "idle");
      expect(await fullscreen.evaluate((el) => document.activeElement === el)).toBe(true);
      await expectSameIframe();
      expect(sandboxNavCount).toBe(1);
      expect((await readFrameSnapshot(frame)).phase).toBe("playing");
    } finally {
      await desktopCtx.close();
    }
  }, 90_000);

  it("enforces unlisted anonymous access, hidden/takedown fail-closed, desktop embed shell, and Portal <= 5 KiB gzip budget", async () => {
    // 1. Unlisted link plays anonymously in Chromium, carries noindex, and never leaks into `/`
    const unlistedCtx = await browser.newContext(MOBILE_CONTEXT);
    try {
      const page = await unlistedCtx.newPage();
      const res = await page.goto(unlistedRelease.playUrl, { waitUntil: "domcontentloaded" });
      expect(res?.status()).toBe(200);
      expect(res?.headers()["x-robots-tag"]).toBe("noindex, nofollow");
      const frame = await waitForSandboxFrame(page, unlistedRelease.sandboxOrigin);
      await frame.locator("#btn-start:enabled").waitFor({ state: "visible", timeout: 15_000 });
      const start = await getFrameElementPageCenter(page, frame, "#btn-start");
      await page.touchscreen.tap(start.x, start.y);
      await waitForGamePhase(frame, "playing");
      expect(await page.evaluate(() => scrollY)).toBe(0);
      const galleryHtml = await (await cloud.harness.fetch(`${cloud.portalOrigin}/`)).text();
      expect(galleryHtml).not.toContain(unlistedRelease.releaseId);
    } finally {
      await unlistedCtx.close();
    }

    // 2. Embed shell `/g/:id?embed=1` and `/p/:slug?embed=1` stay chromeless & load game iframe
    const embedCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    try {
      const page = await embedCtx.newPage();
      const embedRes = await page.goto(`${gateRushRelease.playUrl}?embed=1`, { waitUntil: "domcontentloaded" });
      expect(embedRes?.status()).toBe(200);
      expect(embedRes?.headers()["content-security-policy"]).toContain("frame-ancestors pressmake:");
      expect(await page.locator("#pm-embed-iframe").count()).toBe(1);
      expect(await page.locator(".pm-play-nav").count()).toBe(0);
      const frame = await waitForSandboxFrame(page, gateRushRelease.sandboxOrigin);
      await frame.locator("#btn-start:enabled").waitFor({ state: "visible", timeout: 15_000 });
    } finally {
      await embedCtx.close();
    }

    // 3. Hidden (423 via 3 unique reports) and Admin Takedown (451) fail closed on portal & sandbox
    for (let i = 1; i <= 3; i += 1) {
      const rep = await cloud.harness.fetch(`${cloud.portalOrigin}/api/v1/releases/${modCheckRelease.releaseId}/reports`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": `203.0.113.${10 + i}`,
        },
        body: JSON.stringify({
          reason: "spam_or_broken",
          details: `Report ${i}`,
          turnstileToken: "valid-turnstile-token",
        }),
      });
      expect(rep.status).toBe(201);
    }
    for (const hiddenUrl of [modCheckRelease.playUrl, modCheckRelease.projectUrl!, `${modCheckRelease.sandboxOrigin}/index.html`]) {
      const r = await cloud.harness.fetch(hiddenUrl);
      expect(r.status).toBe(423);
    }

    const takedown = await cloud.harness.fetch(`${cloud.portalOrigin}/api/v1/admin/releases/${modCheckRelease.releaseId}/takedown`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cloud.harness.env.ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "safety_violation", purgeAssets: true }),
    });
    expect(takedown.status).toBe(200);
    for (const blockedUrl of [modCheckRelease.playUrl, modCheckRelease.projectUrl!, `${modCheckRelease.sandboxOrigin}/index.html`]) {
      const r = await cloud.harness.fetch(blockedUrl);
      expect(r.status).toBe(451);
      const text = await r.text();
      expect(text).not.toContain("pm-game-iframe");
      expect(text).not.toContain("下架校验测试作品");
    }

    // 4. Portal gzip budget check (play shell HTML + external portal-client.js delta <= 5 KiB gzip)
    const playHtml = await (await cloud.harness.fetch(gateRushRelease.playUrl)).text();
    const portalJs = await (await cloud.harness.fetch(`${cloud.portalOrigin}/assets/portal-client.js?v=3`)).text();
    const playHtmlGz = gzipSync(Buffer.from(playHtml, "utf8")).byteLength;
    const portalJsGz = gzipSync(Buffer.from(portalJs, "utf8")).byteLength;
    const estimatedDeltaGz =
      (playHtmlGz - PRE_R6C_PLAY_SHELL_HTML_GZIP_BYTES) +
      (portalJsGz - PRE_R6C_PORTAL_JS_GZIP_BYTES);

    console.info(
      "[R6-C gzip]",
      JSON.stringify({
        playHtmlGz,
        portalJsGz,
        preR6cBaselineGz: PRE_R6C_PLAY_SHELL_HTML_GZIP_BYTES + PRE_R6C_PORTAL_JS_GZIP_BYTES,
        estimatedDeltaGz,
        budgetBytes: MAX_PORTAL_GZIP_DELTA_BYTES,
      }),
    );
    expect(estimatedDeltaGz).toBeLessThanOrEqual(MAX_PORTAL_GZIP_DELTA_BYTES);
  }, 60_000);
});
