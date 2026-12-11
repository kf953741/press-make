import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LocalCasStore,
  LocalLedger,
  TurnOrchestrator,
  encodePngRgba,
  type CodingSession,
  type EngineAdapter,
} from "@pressmake/core";
import {
  PLAYTEST_SUITE_VERSION,
  evaluatePromotionGate,
  type BuiltArtifact,
  type PlaytestProfile,
  type ProjectMeta,
  type SessionSnapshot,
  type TerminalPlaytest,
} from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";

const mockPngBytes = vi.hoisted(() => ({ bytes: Buffer.alloc(0), clamped: undefined as Buffer | undefined }));
const browserWindowInstances = vi.hoisted(() => ({
  count: 0,
  destroyedCount: 0,
  viewports: [] as Array<{ w: number; h: number }>,
  restoredViewports: [] as Array<{ w: number; h: number }>,
}));
const mockBehavior = vi.hoisted(() => ({
  phase: "playing" as "menu" | "playing",
  bootReady: true,
  startVisible: false,
  webglContextLost: false,
  completedRequests: [] as Array<{ url: string; statusCode: number; contentType?: string }>,
  cdpException: null as null | {
    text: string;
    url: string;
    lineNumber: number;
    columnNumber: number;
    exception: { className?: string; description?: string; value?: unknown };
  },
  customHarness: null as null | {
    evaluate?: (expr: string, win: { id: number; url: string; width: number; height: number; state: Record<string, unknown> }) => { handled: boolean; value?: unknown };
    cdp?: (method: string, params: Record<string, unknown> | undefined, win: { id: number; url: string; width: number; height: number; state: Record<string, unknown> }) => void;
    paintOverride?: (win: { id: number; url: string; width: number; height: number; state: Record<string, unknown> }) => Buffer | null | undefined;
    onWindowCreated?: (win: { id: number; width: number; height: number }) => void;
    navigate?: (url: string, contents: Pick<EventEmitter, "emit" | "listenerCount">) => Promise<void>;
  },
}));
const mockWebRequestListeners = vi.hoisted(() => ({
  onCompleted: null as null | ((details: { url: string; statusCode: number; responseHeaders?: Record<string, string[]>; resourceType?: string }) => void),
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class MockDebugger extends EventEmitter {
    private attached = false;
    constructor(private readonly owner: { id: number; url: string; width: number; height: number; state: Record<string, unknown> }) {
      super();
    }
    attach() { this.attached = true; }
    detach() { this.attached = false; }
    isAttached() { return this.attached; }
    async sendCommand(method: string, params?: Record<string, unknown>) {
      mockBehavior.customHarness?.cdp?.(method, params, this.owner);
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression ?? "");
        const custom = mockBehavior.customHarness?.evaluate?.(expr, this.owner);
        if (custom?.handled) {
          return { result: { value: custom.value } };
        }
        if (expr.includes("webgl2Available")) {
          return { result: { value: { webgl2Available: true, vendor: "MockGPU", renderer: "MockGL", scrollW: 64, clientW: 64, hasCanvas: true, hasHook: true } } };
        }
        if (expr.includes("getBoundingClientRect") && expr.includes("backingWidth")) {
          return { result: { value: { x: 0, y: 0, width: 64, height: 64, backingWidth: 64, backingHeight: 64 } } };
        }
        if (expr.includes("__pmReadDeliveryHealth")) {
          return {
            result: {
              value: {
                __pmDeliveryHealthProbe: true,
                webglContextLost: mockBehavior.webglContextLost,
                webglContextLostCount: mockBehavior.webglContextLost ? 1 : 0,
                webglContextRestored: false,
                hasCanvasContext: true,
                webglDrawCalls: 5,
                canvas2dDrawCalls: 5,
                rafFrames: 6,
                resourceErrors: [],
                runtimeErrors: [],
                audioDecodeErrors: [],
                brokenImages: [],
                brokenMedia: [],
              },
            },
          };
        }
        if (expr.includes("elementFromPoint")) {
          return {
            result: {
              value: mockBehavior.startVisible
                ? { found: true, visible: true, enabled: true, x: 20, y: 20 }
                : { found: false, visible: false, enabled: false, x: 0, y: 0 },
            },
          };
        }
        if (expr.includes("await h.isReady()")) return { result: { value: mockBehavior.bootReady } };
        if (expr.includes("getSnapshot")) {
          return {
            result: {
              value: {
                schemaVersion: 1,
                tick: 3,
                seed: 42,
                sceneId: "main",
                phase: mockBehavior.phase,
                metrics: { score: 0 },
                recentEvents: [],
                objects: [],
              },
            },
          };
        }
        return { result: { value: true } };
      }
      return {};
    }
  }

  class MockWebContents extends EventEmitter {
    debugger: MockDebugger;
    useClampedSurface = true;
    constructor(private readonly owner: { id: number; url: string; width: number; height: number; state: Record<string, unknown> }) {
      super();
      this.debugger = new MockDebugger(owner);
    }
    setFrameRate() {}
    setAudioMuted() {}
    setWebRTCIPHandlingPolicy() {}
    setWindowOpenHandler() {}
    async loadURL(targetUrl?: string) {
      if (targetUrl) {
        this.owner.url = targetUrl;
        if (mockBehavior.customHarness?.navigate) {
          await mockBehavior.customHarness.navigate(targetUrl, this);
        } else {
          this.emit("did-navigate", {}, targetUrl);
        }
      }
      if (targetUrl && targetUrl !== "about:blank") {
        let origin = "http://127.0.0.1:40000";
        try {
          origin = new URL(targetUrl).origin;
        } catch {
          // ignore
        }
        for (const req of mockBehavior.completedRequests) {
          const fullUrl = req.url.startsWith("http") ? req.url : `${origin}${req.url}`;
          mockWebRequestListeners.onCompleted?.({
            url: fullUrl,
            statusCode: req.statusCode,
            ...(req.contentType ? { responseHeaders: { "content-type": [req.contentType] } } : {}),
          });
        }
        if (mockBehavior.cdpException) {
          this.debugger.emit("message", {}, "Runtime.exceptionThrown", {
            exceptionDetails: {
              ...mockBehavior.cdpException,
              url: mockBehavior.cdpException.url.startsWith("http")
                ? mockBehavior.cdpException.url
                : `${origin}${mockBehavior.cdpException.url}`,
            },
          });
        }
      }
      this.invalidate();
    }
    invalidate() {
      queueMicrotask(() => {
        const overridden = mockBehavior.customHarness?.paintOverride?.(this.owner);
        if (overridden === null) return;
        const png = overridden ?? (this.useClampedSurface ? mockPngBytes.clamped ?? mockPngBytes.bytes : mockPngBytes.bytes);
        this.emit("paint", {}, {}, {
          isEmpty: () => png.byteLength === 0,
          getSize: () => (png.byteLength >= 24 ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : { width: 0, height: 0 }),
          toPNG: () => png,
        });
      });
    }
    async capturePage() {
      const overridden = mockBehavior.customHarness?.paintOverride?.(this.owner);
      if (overridden === null) {
        return { isEmpty: () => true, toPNG: () => Buffer.alloc(0) };
      }
      const png = overridden ?? mockPngBytes.bytes;
      return { isEmpty: () => png.byteLength === 0, toPNG: () => png };
    }
  }

  class MockBrowserWindow {
    webContents: MockWebContents;
    private destroyed = false;
    private readonly owner: { id: number; url: string; width: number; height: number; state: Record<string, unknown> };
    constructor(private readonly opts: { width: number; height: number; enableLargerThanScreen?: boolean }) {
      browserWindowInstances.count += 1;
      this.owner = { id: browserWindowInstances.count, url: "", width: opts.width, height: opts.height, state: {} };
      this.webContents = new MockWebContents(this.owner);
      browserWindowInstances.viewports.push({ w: opts.width, h: opts.height });
      mockBehavior.customHarness?.onWindowCreated?.({ id: this.owner.id, width: opts.width, height: opts.height });
    }
    setContentSize(w: number, h: number) {
      browserWindowInstances.restoredViewports.push({ w, h });
      if (this.opts.enableLargerThanScreen && w === this.opts.width && h === this.opts.height) {
        this.webContents.useClampedSurface = false;
      }
    }
    loadURL(url?: string) { return this.webContents.loadURL(url); }
    isDestroyed() { return this.destroyed; }
    destroy() {
      if (!this.destroyed) {
        this.destroyed = true;
        browserWindowInstances.destroyedCount += 1;
      }
    }
  }

  return {
    BrowserWindow: MockBrowserWindow,
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        webRequest: {
          onBeforeRequest() {},
          onBeforeSendHeaders() {},
          onCompleted(cb: ((details: { url: string; statusCode: number; responseHeaders?: Record<string, string[]>; resourceType?: string }) => void) | null) {
            mockWebRequestListeners.onCompleted = cb;
          },
          onErrorOccurred() {},
        },
        clearStorageData: async () => {},
        clearCache: async () => {},
      }),
    },
  };
});

import { ElectronPlaytestRunner, assessFastSmokeCanvasFrame } from "./electron-playtest.js";

function makeRichPng(width = 64, height = 64): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = (x * 4) & 255;
      rgba[idx + 1] = (y * 4) & 255;
      rgba[idx + 2] = 180;
      rgba[idx + 3] = 255;
    }
  }
  return encodePngRgba({ width, height, rgba });
}

describe("ElectronPlaytestRunner initial navigation", () => {
  let root: string;
  let artifact: BuiltArtifact;
  let manager: ReturnType<ElectronPlaytestRunner["createPlaySessionManager"]>;

  beforeEach(async () => {
    manager = new ElectronPlaytestRunner().createPlaySessionManager();
    root = await mkdtemp(path.join(os.tmpdir(), "pressmake-electron-navigation-"));
    const html = Buffer.from("<!doctype html><html><body><canvas></canvas></body></html>");
    await writeFile(path.join(root, "index.html"), html);
    const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: "phaser-2d",
      entry: "index.html",
      servingProfile: "standard-static",
      files: [{ path: "index.html", bytes: html.byteLength, sha256Hex: sha256Hex(html), contentType: "text/html" }],
      totalBytes: html.byteLength,
    });
    artifact = { manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel, outDir: root, durationMs: 1, warnings: [] };
  });

  afterEach(async () => {
    vi.useRealTimers();
    mockBehavior.customHarness = null;
    await manager.closeAll();
    await rm(root, { recursive: true, force: true });
  });

  it("attaches CDP at blank commit and still waits for the game document to finish loading", async () => {
    const blankLoad = Promise.withResolvers<void>();
    const gameNavigationStarted = Promise.withResolvers<void>();
    const gameLoad = Promise.withResolvers<void>();
    let offlineGuardInstalled = false;
    const evaluated = vi.fn();
    mockBehavior.customHarness = {
      navigate: async (url, contents) => {
        contents.emit("did-navigate", {}, url);
        if (url === "about:blank") return blankLoad.promise;
        expect(contents.listenerCount("did-navigate")).toBe(0);
        expect(offlineGuardInstalled).toBe(true);
        gameNavigationStarted.resolve();
        return gameLoad.promise;
      },
      cdp(method, params) {
        if (method === "Page.addScriptToEvaluateOnNewDocument" &&
            String(params?.source).includes("Blocked external WebRTC peer connection")) {
          offlineGuardInstalled = true;
        }
        if (method === "Runtime.evaluate") evaluated();
      },
    };
    const opened = manager.open({ artifact });
    try {
      await Promise.race([gameNavigationStarted.promise, opened]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(evaluated).not.toHaveBeenCalled();
      gameLoad.resolve();
      await expect(opened).resolves.toMatchObject({ viewport: "desktop" });
      expect(evaluated).toHaveBeenCalled();
    } finally {
      blankLoad.resolve();
      gameLoad.resolve();
      await opened.catch(() => {});
    }
  }, 12_000);

  it("keeps the eight-second deadline when only an iframe or the wrong URL commits", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const abort = new AbortController();
    const cdp = vi.fn();
    const blankNavigationStarted = Promise.withResolvers<Pick<EventEmitter, "listenerCount">>();
    const blankLoad = Promise.withResolvers<void>();
    mockBehavior.customHarness = {
      cdp,
      navigate: async (_url, contents) => {
        contents.emit("did-frame-navigate", {}, "about:blank", -1, "", false);
        contents.emit("did-navigate", {}, "about:blank#other");
        blankNavigationStarted.resolve(contents);
        return blankLoad.promise;
      },
    };
    const opened = manager.open({ artifact, signal: abort.signal });
    const error = opened.then(() => null, (reason: Error) => reason);
    try {
      const contents = await blankNavigationStarted.promise;
      await vi.advanceTimersByTimeAsync(7_999);
      expect(cdp).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect((await error)?.message).toBe("Navigation timeout after 8000ms");
      expect(cdp).not.toHaveBeenCalled();
      expect(contents.listenerCount("did-navigate")).toBe(0);
    } finally {
      abort.abort();
      blankLoad.resolve();
      await opened.catch(() => {});
    }
  });
});

describe("ElectronPlaytestRunner fastSmoke mode", () => {
  it("assesses blank vs rendered canvas frames accurately", () => {
    const w = 32;
    const h = 32;
    const blank = new Uint8Array(w * h * 4).fill(20);
    const blankRes = assessFastSmokeCanvasFrame(
      { width: w, height: h, channels: 4, pixels: blank },
      { x: 0, y: 0, width: w, height: h, backingWidth: w, backingHeight: h },
      { width: w, height: h },
    );
    expect(blankRes.nonBlank).toBe(false);

    const rich = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rich[i * 4] = (i * 11) & 255;
      rich[i * 4 + 1] = (i * 5) & 255;
      rich[i * 4 + 2] = 200;
      rich[i * 4 + 3] = 255;
    }
    const richRes = assessFastSmokeCanvasFrame(
      { width: w, height: h, channels: 4, pixels: rich },
      { x: 0, y: 0, width: w, height: h, backingWidth: w, backingHeight: h },
      { width: w, height: h },
    );
    expect(richRes.nonBlank).toBe(true);
    expect(richRes.distinctColorBins).toBeGreaterThanOrEqual(2);
  });

  it("restores a clamped Windows surface and emits exact-size, digest-bound evidence for the first viewport", async () => {
    mockPngBytes.bytes = makeRichPng(1280, 720);
    mockPngBytes.clamped = makeRichPng(1024, 720);
    browserWindowInstances.count = 0;
    browserWindowInstances.viewports = [];
    browserWindowInstances.restoredViewports = [];
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-electron-smoke-"));
    const outDir = path.join(root, "artifact");
    const evidenceDir = path.join(root, "evidence");
    try {
      const html = "<!doctype html><html><body><canvas></canvas></body></html>";
      const htmlBytes = Buffer.from(html, "utf8");
      const fileHash = sha256Hex(htmlBytes);
      const { mkdir } = await import("node:fs/promises");
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "index.html"), htmlBytes);
      const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes: htmlBytes.byteLength,
            sha256Hex: fileHash,
            contentType: "text/html; charset=utf-8",
          },
        ],
        totalBytes: htmlBytes.byteLength,
      });
      const artifact: BuiltArtifact = {
        manifest: canonicalManifest,
        artifactDigestHex,
        artifactDigestLabel,
        outDir,
        durationMs: 1,
        warnings: [],
      };
      const profile: PlaytestProfile = {
        engineId: "phaser-2d",
        gameplayMode: "action",
        requiresPressMakeHook: true,
        requiresWebGL: false,
        requireHardware3D: false,
        requireAudioResponse: false,
        allowSmokePromotion: false,
        bootTimeoutMs: 5000,
        defaultSeed: 42,
        defaultSceneId: "main",
        viewports: [
          { id: "desktop", width: 1280, height: 720, hasTouch: false, deviceScaleFactor: 1 },
          { id: "mobile", width: 390, height: 844, hasTouch: true, deviceScaleFactor: 1 },
        ],
        mandatoryAssertions: ["boot_no_errors", "start_enters_playing"],
        waivedConsolePatterns: [],
      };

      const runner = new ElectronPlaytestRunner();
      const run = (evidenceOutputDir: string) => runner.run({
        artifact,
        profile,
        seed: 42,
        startSceneId: "main",
        evidenceOutputDir,
        evidenceBaseDir: root,
        fastSmoke: true,
      });
      const evidence = await run(evidenceDir);

      expect(browserWindowInstances.count).toBe(1);
      expect(browserWindowInstances.viewports).toEqual([{ w: 1280, h: 720 }]);
      expect(browserWindowInstances.restoredViewports).toEqual([{ w: 1280, h: 720 }]);
      expect(evidence.verificationLevel).toBe("boot_smoke_only");
      expect(evidence.smokePromotionAuthorized).toBe(true);
      expect(evidence.verificationTrack).toBe("fast_tweak");
      expect(evidence.needsFullShipCheck).toBe(true);
      expect(evidence.promotable).toBe(true);
      expect(evidence.assertions.map((a) => a.id)).toEqual(["boot_no_errors", "fast_smoke_render"]);
      expect(evidence.contactSheetPaths).toEqual(["evidence/frames/01-desktop-smoke.png"]);
      const frame = await readFile(path.join(root, evidence.contactSheetPaths[0]!));
      expect(frame.equals(mockPngBytes.bytes)).toBe(true);
      expect(evidence.assertions.find((a) => a.id === "fast_smoke_render")?.screenshotSha256Hex).toBe(sha256Hex(frame));
      const gate = evaluatePromotionGate(evidence, profile, {
        artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: 42,
        startSceneId: "main",
        allowFastTrackSmoke: true,
      });
      expect(gate.promotable).toBe(true);
      const saved = JSON.parse(await readFile(path.join(evidenceDir, "evidence.json"), "utf8")) as { needsFullShipCheck?: boolean };
      expect(saved.needsFullShipCheck).toBe(true);

      // A wrongly sized compositor frame must fail before the ledger can see it.
      mockPngBytes.bytes = mockPngBytes.clamped;
      const clipped = await run(path.join(root, "evidence-clipped"));
      expect(clipped.promotable).toBe(false);
      expect(clipped.contactSheetPaths).toEqual([]);
      expect(clipped.pageErrors.join("\n")).toContain("PNG dimensions 1024x720 do not match 1280x720");
    } finally {
      mockPngBytes.clamped = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("selects mobile viewport for 9:16 portrait templates and rejects inert Start buttons stuck on menu", async () => {
    mockPngBytes.bytes = makeRichPng(390, 844);
    browserWindowInstances.count = 0;
    browserWindowInstances.viewports = [];
    mockBehavior.phase = "playing";
    mockBehavior.startVisible = false;
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-electron-portrait-"));
    const outDir = path.join(root, "artifact");
    const evidenceDir = path.join(root, "evidence");
    try {
      const html = "<!doctype html><html><body><canvas></canvas></body></html>";
      const htmlBytes = Buffer.from(html, "utf8");
      const fileHash = sha256Hex(htmlBytes);
      const { mkdir } = await import("node:fs/promises");
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "index.html"), htmlBytes);
      const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes: htmlBytes.byteLength,
            sha256Hex: fileHash,
            contentType: "text/html; charset=utf-8",
          },
        ],
        totalBytes: htmlBytes.byteLength,
      });
      const artifact: BuiltArtifact = {
        manifest: canonicalManifest,
        artifactDigestHex,
        artifactDigestLabel,
        outDir,
        durationMs: 1,
        warnings: [],
      };
      const portraitProfile: PlaytestProfile = {
        engineId: "phaser-2d",
        skeletonId: "gate-rush",
        gameplayMode: "action",
        requiresPressMakeHook: true,
        requiresWebGL: false,
        requireHardware3D: false,
        requireAudioResponse: false,
        allowSmokePromotion: false,
        bootTimeoutMs: 5000,
        defaultSeed: 42,
        defaultSceneId: "main",
        viewports: [
          { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
          { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
        ],
        mandatoryAssertions: ["boot_no_errors"],
        waivedConsolePatterns: [],
      };

      const runner = new ElectronPlaytestRunner();
      const portraitEvidence = await runner.run({
        artifact,
        profile: portraitProfile,
        seed: 42,
        startSceneId: "main",
        evidenceOutputDir: evidenceDir,
        evidenceBaseDir: root,
        fastSmoke: true,
      });
      expect(browserWindowInstances.count).toBe(1);
      expect(browserWindowInstances.viewports).toEqual([{ w: 390, h: 844 }]);
      expect(portraitEvidence.promotable).toBe(true);
      expect(portraitEvidence.environments[0]?.viewportId).toBe("mobile");
      expect(portraitEvidence.contactSheetPaths).toEqual(["evidence/frames/01-mobile-smoke.png"]);

      // Inert Start button that stays on "menu" MUST fail fastSmoke!
      mockBehavior.phase = "menu";
      mockBehavior.startVisible = true;
      const inertEvidence = await runner.run({
        artifact,
        profile: portraitProfile,
        seed: 42,
        startSceneId: "main",
        evidenceOutputDir: path.join(root, "evidence-inert"),
        evidenceBaseDir: root,
        fastSmoke: true,
      });
      expect(inertEvidence.promotable).toBe(false);
      expect(inertEvidence.verificationLevel).toBe("failed");
      expect(inertEvidence.assertions.find((a) => a.id === "boot_no_errors")?.passed).toBe(false);
      expect(inertEvidence.assertions.find((a) => a.id === "boot_no_errors")?.message).toMatch(
        /did not transition game out of 'menu'/i,
      );
    } finally {
      mockBehavior.phase = "playing";
      mockBehavior.startVisible = false;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("blocks blank white frame, WebGL context loss, and critical 404 texture while passing dark-scene nocturnal games and harmless .map 404s", async () => {
    const makeSolidPng = (w: number, h: number, r: number, g: number, b: number) => {
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = r;
        rgba[i * 4 + 1] = g;
        rgba[i * 4 + 2] = b;
        rgba[i * 4 + 3] = 255;
      }
      return encodePngRgba({ width: w, height: h, rgba });
    };
    const makeDarkNocturnalPng = (w: number, h: number) => {
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = 4;
        rgba[i * 4 + 1] = 8;
        rgba[i * 4 + 2] = 18;
        rgba[i * 4 + 3] = 255;
      }
      for (let y = 26; y < 44; y++) {
        for (let x = 22; x < 38; x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = 0;
          rgba[idx + 1] = 245;
          rgba[idx + 2] = 212;
        }
      }
      for (let y = 14; y < 22; y++) {
        for (let x = 48; x < 56; x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = 255;
          rgba[idx + 1] = 183;
          rgba[idx + 2] = 3;
        }
      }
      return encodePngRgba({ width: w, height: h, rgba });
    };

    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-electron-health-"));
    const outDir = path.join(root, "artifact");
    try {
      const html = "<!doctype html><html><body><canvas></canvas></body></html>";
      const htmlBytes = Buffer.from(html, "utf8");
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "index.html"), htmlBytes);
      const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [{ path: "index.html", bytes: htmlBytes.byteLength, sha256Hex: sha256Hex(htmlBytes), contentType: "text/html; charset=utf-8" }],
        totalBytes: htmlBytes.byteLength,
      });
      const artifact: BuiltArtifact = { manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel, outDir, durationMs: 1, warnings: [] };
      const profile: PlaytestProfile = {
        engineId: "phaser-2d",
        gameplayMode: "action",
        requiresPressMakeHook: true,
        requiresWebGL: false,
        requireHardware3D: false,
        requireAudioResponse: false,
        allowSmokePromotion: false,
        bootTimeoutMs: 5000,
        defaultSeed: 42,
        defaultSceneId: "main",
        viewports: [{ id: "desktop", width: 64, height: 64, hasTouch: false, deviceScaleFactor: 1 }],
        mandatoryAssertions: ["boot_no_errors"],
        waivedConsolePatterns: [],
      };
      const runner = new ElectronPlaytestRunner();

      // 1. Legitimate dark-scene nocturnal game + harmless .map 404 -> 100% PASS!
      mockPngBytes.bytes = makeDarkNocturnalPng(64, 64);
      mockBehavior.webglContextLost = false;
      mockBehavior.completedRequests = [{ url: "/assets/main.js.map", statusCode: 404 }];
      mockBehavior.cdpException = null;
      const darkEv = await runner.run({
        artifact, profile, seed: 42, startSceneId: "main",
        evidenceOutputDir: path.join(root, "ev-dark"), evidenceBaseDir: root, fastSmoke: true,
      });
      expect(darkEv.promotable).toBe(true);
      expect(darkEv.assertions.find((a) => a.id === "fast_smoke_render")?.message).toContain("valid dark scene");

      mockBehavior.bootReady = false;
      const unready = await runner.run({
        artifact, profile: { ...profile, bootTimeoutMs: 80 }, seed: 42, startSceneId: "main",
        evidenceOutputDir: path.join(root, "ev-unready"), evidenceBaseDir: root, fastSmoke: true,
      });
      expect(unready.promotable).toBe(false);
      expect(unready.pageErrors.join("\n")).toContain("Game did not become ready");
      mockBehavior.bootReady = true;

      // 2. Pure white blank canvas -> REJECTED!
      mockPngBytes.bytes = makeSolidPng(64, 64, 255, 255, 255);
      mockBehavior.completedRequests = [];
      const whiteEv = await runner.run({
        artifact, profile, seed: 42, startSceneId: "main",
        evidenceOutputDir: path.join(root, "ev-white"), evidenceBaseDir: root, fastSmoke: true,
      });
      expect(whiteEv.promotable).toBe(false);
      expect(whiteEv.assertions.find((a) => a.id === "fast_smoke_render")?.message).toContain("BLANK_WHITE");

      // 3. WebGL context lost -> REJECTED!
      mockPngBytes.bytes = makeDarkNocturnalPng(64, 64);
      mockBehavior.webglContextLost = true;
      const lostEv = await runner.run({
        artifact, profile, seed: 42, startSceneId: "main",
        evidenceOutputDir: path.join(root, "ev-lost"), evidenceBaseDir: root, fastSmoke: true,
      });
      expect(lostEv.promotable).toBe(false);
      expect(lostEv.assertions.find((a) => a.id === "fast_smoke_render")?.message).toContain("CONTEXT_LOST");

      // 4. Critical missing texture 404 -> REJECTED with exact URL!
      mockBehavior.webglContextLost = false;
      mockBehavior.completedRequests = [{ url: "/assets/hero-atlas.png", statusCode: 404 }];
      const missingEv = await runner.run({
        artifact, profile, seed: 42, startSceneId: "main",
        evidenceOutputDir: path.join(root, "ev-missing"), evidenceBaseDir: root, fastSmoke: true,
      });
      expect(missingEv.promotable).toBe(false);
      expect(missingEv.consoleErrors.join("\n")).toContain("/assets/hero-atlas.png");
    } finally {
      mockBehavior.bootReady = true;
      mockBehavior.webglContextLost = false;
      mockBehavior.completedRequests = [];
      mockBehavior.cdpException = null;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("integrates with TurnOrchestrator to keep playable v1 intact on bad candidates, promote on round-1 self-repair, and abort cleanly after 2 failed repair rounds", async () => {
    const makeSolidPng = (w: number, h: number, r: number, g: number, b: number) => {
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = 255;
      }
      return encodePngRgba({ width: w, height: h, rgba });
    };
    const makeDarkPlayablePng = (w: number, h: number) => {
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = 5; rgba[i * 4 + 1] = 10; rgba[i * 4 + 2] = 20; rgba[i * 4 + 3] = 255;
      }
      for (let y = 20; y < 44; y++) {
        for (let x = 20; x < 44; x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = 0; rgba[idx + 1] = 245; rgba[idx + 2] = 212;
        }
      }
      return encodePngRgba({ width: w, height: h, rgba });
    };

    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-orch-crash-guard-"));
    const ws = path.join(root, "workspace");
    const metaDir = path.join(ws, ".pressmake");
    await mkdir(path.join(ws, "src"), { recursive: true });

    const profile: PlaytestProfile = {
      engineId: "phaser-2d",
      gameplayMode: "action",
      requiresPressMakeHook: true,
      requiresWebGL: false,
      requireHardware3D: false,
      allowSmokePromotion: false,
      bootTimeoutMs: 5000,
      defaultSeed: 42,
      defaultSceneId: "main",
      viewports: [{ id: "desktop", width: 64, height: 64, hasTouch: false, deviceScaleFactor: 1 }],
      mandatoryAssertions: ["boot_no_errors"],
      waivedConsolePatterns: [],
    };

    const fakeEngine: EngineAdapter = {
      id: "phaser-2d",
      displayName: "Phaser 2D",
      servingProfile: "standard-static",
      skeletons: () => [{ id: "sunlit-cove", name: "Sunlit Cove", description: "fixture" }],
      async scaffold(targetDir) {
        await mkdir(path.join(targetDir, "src"), { recursive: true });
        await writeFile(path.join(targetDir, "src", "main.ts"), "export const mode = 'playable-dark-v1';\n", "utf8");
      },
      async validate() {
        return { ok: true, issues: [], durationMs: 1 };
      },
      async build(workspaceDir, outDir) {
        const src = await readFile(path.join(workspaceDir, "src", "main.ts"), "utf8");
        const html = `<!doctype html><html><body data-mode="${src.trim()}"><canvas></canvas></body></html>`;
        const buf = Buffer.from(html, "utf8");
        await mkdir(outDir, { recursive: true });
        await writeFile(path.join(outDir, "index.html"), buf);
        const hashed = normalizeAndHashManifest({
          schemaVersion: 1,
          engineId: "phaser-2d",
          entry: "index.html",
          servingProfile: "standard-static",
          files: [{ path: "index.html", bytes: buf.byteLength, sha256Hex: sha256Hex(buf), contentType: "text/html; charset=utf-8" }],
          totalBytes: buf.byteLength,
        });
        return {
          manifest: hashed.canonicalManifest,
          artifactDigestHex: hashed.artifactDigestHex,
          artifactDigestLabel: hashed.artifactDigestLabel,
          outDir,
          durationMs: 1,
          warnings: [],
        };
      },
      playtestProfile: () => profile,
      systemPromptGuidance: () => "fixture",
    };

    const runner = new ElectronPlaytestRunner();
    const store = new LocalCasStore(path.join(metaDir, "cas"));
    await store.init();
    const ledger = new LocalLedger(path.join(metaDir, "ledger.sqlite"));
    const project: ProjectMeta = {
      projectId: "proj-crash-guard",
      name: "Crash Guard E2E",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      servingProfile: "standard-static",
      createdAt: "2026-12-07T00:00:00.000Z",
    };
    ledger.createProject(project);
    await fakeEngine.scaffold(ws, "sunlit-cove", "Crash Guard E2E");

    let snap: SessionSnapshot = {
      formatVersion: 1,
      adapterKind: "mock",
      provider: "openai",
      modelId: "stub-model",
      headerJson: "{}",
      entriesJson: "[]",
      activeLeafId: null,
      savedAt: "2026-12-07T00:00:00.000Z",
    };
    const receivedRepairDetails: string[][] = [];

    const stubSession: CodingSession = {
      adapterKind: "mock",
      async run(req) {
        if (req.repairFeedback) {
          receivedRepairDetails.push([...req.repairFeedback.details]);
        }
        if (req.command.kind === "edit" && req.command.prompt.includes("round1-fix")) {
          const nextMode = !req.repairFeedback ? "broken-blank-frame" : "repaired-dark-v2";
          await writeFile(path.join(req.workspaceDir, "src", "main.ts"), `export const mode = '${nextMode}';\n`, "utf8");
        } else if (req.command.kind === "edit" && req.command.prompt.includes("always-fail-2-rounds")) {
          const roundIdx = req.repairFeedback?.round ?? 0;
          const brokenModes = ["broken-startup-crash", "broken-missing-texture", "broken-webgl-lost"];
          await writeFile(
            path.join(req.workspaceDir, "src", "main.ts"),
            `export const mode = '${brokenModes[roundIdx] ?? "broken-blank-frame"}';\n`,
            "utf8",
          );
        }
        return {
          attemptId: req.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: req.repairFeedback ? `Self-repair round ${req.repairFeedback.round}` : "Initial candidate",
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0.001,
          provider: "openai",
          modelId: "stub-model",
          snapshot: snap,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() { return snap; },
      async restore(s) { snap = s; },
    };

    const orch = new TurnOrchestrator({
      project,
      workspaceDir: ws,
      ledger,
      store,
      engine: fakeEngine,
      session: stubSession,
      playtest: {
        suiteVersion: runner.suiteVersion,
        async run(runParams) {
          const html = await readFile(path.join(runParams.artifact.outDir, "index.html"), "utf8");
          mockBehavior.webglContextLost = false;
          mockBehavior.completedRequests = [];
          mockBehavior.cdpException = null;
          mockPngBytes.bytes = makeDarkPlayablePng(64, 64);

          if (html.includes("broken-blank-frame")) {
            mockPngBytes.bytes = makeSolidPng(64, 64, 255, 255, 255);
          } else if (html.includes("broken-startup-crash")) {
            mockBehavior.cdpException = {
              text: "Uncaught",
              url: "/src/main.js",
              lineNumber: 11,
              columnNumber: 4,
              exception: { className: "TypeError", description: "TypeError: hero is undefined\n    at boot (/src/main.js:12:5)" },
            };
          } else if (html.includes("broken-missing-texture")) {
            mockBehavior.completedRequests = [{ url: "/assets/missing-boss.png", statusCode: 404 }];
          } else if (html.includes("broken-webgl-lost")) {
            mockBehavior.webglContextLost = true;
          }

          const smokeEv = await runner.run({ ...runParams, fastSmoke: true });
          if (!runParams.fastSmoke && smokeEv.promotable) {
            return {
              ...smokeEv,
              verificationLevel: "gameplay_verified",
              verificationTrack: "full_gate",
              needsFullShipCheck: false,
              smokePromotionAuthorized: false,
            };
          }
          return smokeEv;
        },
      },
    });

    try {
      // 1. Commit playable dark-scene v1 (full_gate lineage)
      mockPngBytes.bytes = makeDarkPlayablePng(64, 64);
      const v1 = await orch.execute(
        {
          commandId: "cmd-guard-v1",
          projectId: project.projectId,
          expectedRevision: 0,
          expectedCasVersion: 0,
          workerEpoch: 1,
          kind: "create",
          prompt: "Bootstrap playable dark-scene v1",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-07T00:00:01.000Z",
        },
      );
      expect(v1.committed, v1.errorMessage).toBe(true);
      expect(v1.revision?.revision).toBe(1);

      // 2. Path A: Round 0 emits blank white frame -> blocked -> Round 1 self-repairs and promotes v2!
      const p1 = ledger.getProject(project.projectId)!.pointers;
      const v2 = await orch.execute(
        {
          commandId: "cmd-guard-v2",
          projectId: project.projectId,
          expectedRevision: p1.previewRev!,
          expectedCasVersion: p1.casVersion,
          workerEpoch: p1.workerEpoch,
          kind: "edit",
          prompt: "round1-fix",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-07T00:00:02.000Z",
        },
        undefined,
        { verificationTrack: "fast_tweak", maxAiRepairRounds: 2 },
      );
      expect(v2.committed, v2.errorMessage).toBe(true);
      expect(v2.revision?.revision).toBe(2);
      expect(v2.repairAttempts).toBe(1);
      expect(receivedRepairDetails[0]?.join("\n")).toContain("BLANK_WHITE");
      expect(await readFile(path.join(ws, "src", "main.ts"), "utf8")).toContain("repaired-dark-v2");

      // 3. Path B: 2 consecutive repair rounds still fail (startup crash -> missing texture -> WebGL lost)
      //    MUST abort safely (PLAYTEST_REJECTED, repairAttempts=2) and keep v2 intact on disk & ledger!
      const p2 = ledger.getProject(project.projectId)!.pointers;
      const failedTurn = await orch.execute(
        {
          commandId: "cmd-guard-v3-fail",
          projectId: project.projectId,
          expectedRevision: p2.previewRev!,
          expectedCasVersion: p2.casVersion,
          workerEpoch: p2.workerEpoch,
          kind: "edit",
          prompt: "always-fail-2-rounds",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-07T00:00:03.000Z",
        },
        undefined,
        { verificationTrack: "fast_tweak", maxAiRepairRounds: 2 },
      );
      expect(failedTurn.committed).toBe(false);
      expect(failedTurn.errorCode).toBe("PLAYTEST_REJECTED");
      expect(failedTurn.repairAttempts).toBe(2);
      expect(failedTurn.keptRevision).toBe(2);
      expect(failedTurn.failedDiagnosis?.stage).toBe("playtest");
      // Repair round 1 received startup crash with /src/main.js:12:5; round 2 received /assets/missing-boss.png!
      expect(receivedRepairDetails[1]?.join("\n")).toContain("/src/main.js:12:5");
      expect(receivedRepairDetails[2]?.join("\n")).toContain("/assets/missing-boss.png");
      // Playable v2 on disk & ledger was NEVER overwritten!
      expect(ledger.getProject(project.projectId)!.pointers.previewRev).toBe(2);
      expect(await readFile(path.join(ws, "src", "main.ts"), "utf8")).toBe(
        "export const mode = 'repaired-dark-v2';\n",
      );
    } finally {
      ledger.close();
      mockBehavior.webglContextLost = false;
      mockBehavior.completedRequests = [];
      mockBehavior.cdpException = null;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Suite 1.1.0: routes finite terminal/wheel profiles away from fastSmoke, aggregates 1.1.0 terminal+wheel evidence, fails on missing checkpoint PNGs, and cleans up all windows on cancellation", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-electron-110-"));
    const outDir = path.join(root, "artifact");
    try {
      const html = "<!doctype html><html><body><canvas></canvas></body></html>";
      const htmlBytes = Buffer.from(html, "utf8");
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, "index.html"), htmlBytes);
      const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "three-3d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [{ path: "index.html", bytes: htmlBytes.byteLength, sha256Hex: sha256Hex(htmlBytes), contentType: "text/html; charset=utf-8" }],
        totalBytes: htmlBytes.byteLength,
      });
      const artifact: BuiltArtifact = { manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel, outDir, durationMs: 1, warnings: [] };

      const finiteContract: TerminalPlaytest = {
        kind: "finite",
        requireRestartAfterOutcome: true,
        outcomes: [
          {
            outcome: "cleared",
            action: "Accelerate across finish line",
            expected: "Crosses finish line and opens outcome dialog",
            setup: { hookId: "near_finish" },
            desktop: [{ type: "key", code: "KeyW", holdMs: 60 }],
            mobile: [{ type: "tap", at: { target: "throttle" }, holdMs: 60 }],
            metric: { name: "ringsPassed", equals: 3 },
            settleMs: 50,
          },
        ],
      };

      const runner = new ElectronPlaytestRunner();
      expect(runner.suiteVersion).toBe(PLAYTEST_SUITE_VERSION);
      expect(runner.suiteVersion).toBe("1.1.0");

      // 1. Endless terminalPlaytest STILL allows fastSmoke!
      mockPngBytes.bytes = makeRichPng(1280, 720);
      browserWindowInstances.count = 0;
      browserWindowInstances.destroyedCount = 0;
      const endlessProfile: PlaytestProfile = {
        engineId: "three-3d",
        gameplayMode: "action",
        requiresPressMakeHook: true,
        requiresWebGL: false,
        requireHardware3D: false,
        requireAudioResponse: false,
        allowSmokePromotion: false,
        bootTimeoutMs: 5000,
        defaultSeed: 42,
        defaultSceneId: "main",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        mandatoryAssertions: ["boot_no_errors"],
        terminalPlaytest: { kind: "endless" },
        waivedConsolePatterns: [],
      };
      const endlessSmoke = await runner.run({
        artifact,
        profile: endlessProfile,
        seed: 42,
        startSceneId: "main",
        evidenceOutputDir: path.join(root, "ev-endless-smoke"),
        evidenceBaseDir: root,
        fastSmoke: true,
      });
      expect(endlessSmoke.testSuiteVersion).toBe("1.1.0");
      expect(endlessSmoke.verificationLevel).toBe("boot_smoke_only");
      expect(browserWindowInstances.count).toBe(1);

      // Helper harness simulating full-gate control + input + terminal active/idle + wheel windows
      const makeFullGateHarness = (opts: {
        failOutcomeCapture?: boolean;
        abortOnWindowCount?: { count: number; ac: AbortController };
      }) => {
        const frameA = makeRichPng(1280, 720);
        const frameB = (() => {
          const rgba = new Uint8Array(1280 * 720 * 4);
          for (let y = 0; y < 720; y++) {
            for (let x = 0; x < 1280; x++) {
              const idx = (y * 1280 + x) * 4;
              rgba[idx] = ((x + 90) * 5) & 255;
              rgba[idx + 1] = ((y + 60) * 3) & 255;
              rgba[idx + 2] = 60;
              rgba[idx + 3] = 255;
            }
          }
          return encodePngRgba({ width: 1280, height: 720, rgba });
        })();
        let paintFlip = 0;
        const quatFromAxis = (axis: "x" | "y", angle: number): [number, number, number, number] => {
          const half = angle / 2;
          const s = Math.sin(half);
          const c = Math.cos(half);
          return axis === "x" ? [s, 0, 0, c] : [0, s, 0, c];
        };
        const getWinState = (win: { state: Record<string, unknown> }) => {
          if (!win.state.init) {
            win.state.init = true;
            win.state.phase = "menu";
            win.state.tick = 0;
            win.state.playerX = 160;
            win.state.playerY = 220;
            win.state.ringsPassed = 0;
            win.state.carZ = 0;
            win.state.spinRad = 0;
            win.state.steerRad = 0;
            win.state.gasHeld = false;
            win.state.rightHeld = false;
            win.state.setupDone = false;
            win.state.outcomeDialogOpen = false;
            win.state.recentEvents = [] as string[];
            win.state.deliveryTick = null as number | null;
          }
          return win.state as {
            phase: "menu" | "playing" | "cleared";
            tick: number;
            playerX: number;
            playerY: number;
            ringsPassed: number;
            carZ: number;
            spinRad: number;
            steerRad: number;
            gasHeld: boolean;
            rightHeld: boolean;
            setupDone: boolean;
            outcomeDialogOpen: boolean;
            recentEvents: string[];
            deliveryTick: number | null;
          };
        };
        const stepWin = (st: ReturnType<typeof getWinState>, ticks = 1) => {
          if (st.phase !== "playing") return;
          for (let i = 0; i < ticks; i++) {
            st.tick += 1;
            if (st.gasHeld) {
              st.carZ -= 0.25;
              st.spinRad += 0.35;
              st.playerY -= 1.2;
            }
            if (st.rightHeld) {
              st.playerX += 3.5;
              st.steerRad = 0.32;
            }
            if (st.setupDone && st.gasHeld && st.tick >= 6) {
              st.phase = "cleared";
              st.ringsPassed = 3;
              st.recentEvents = ["finish_crossed"];
              st.outcomeDialogOpen = true;
              break;
            }
          }
        };
        const makeSnap = (st: ReturnType<typeof getWinState>) => ({
          schemaVersion: 1,
          phase: st.phase,
          tick: st.tick,
          seed: 42,
          sceneId: "circuit",
          metrics: {
            score: st.gasHeld ? 10 : 0,
            hull: 3,
            maxHull: 3,
            ringsPassed: st.ringsPassed,
            upgradeCount: 0,
            boostCharge: 1,
            playerX: st.playerX,
            playerY: st.playerY,
            audioMuted: false,
            audioUnlocked: true,
            audioContextState: "running",
            audioCueCount: 1,
            audioPeakDelta: 0.2,
          },
          recentEvents: [...st.recentEvents],
          objects: [],
        });

        return {
          onWindowCreated: (w: { id: number }) => {
            if (opts.abortOnWindowCount && w.id >= opts.abortOnWindowCount.count) {
              opts.abortOnWindowCount.ac.abort();
            }
          },
          paintOverride: (win: { state: Record<string, unknown> }) => {
            const st = getWinState(win);
            if (opts.failOutcomeCapture && st.outcomeDialogOpen) {
              return null;
            }
            if (st.setupDone || st.recentEvents.includes("game_restart")) {
              return st.outcomeDialogOpen ? frameB : frameA;
            }
            paintFlip += 1;
            return paintFlip % 2 === 0 ? frameB : frameA;
          },
          cdp: (method: string, params: Record<string, unknown> | undefined, win: { state: Record<string, unknown> }) => {
            const st = getWinState(win);
            if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") {
              const x = Number(params.x ?? 0);
              const y = Number(params.y ?? 0);
              if (st.phase === "menu") {
                st.phase = "playing";
                st.tick = 1;
              } else if (st.outcomeDialogOpen && x === 640 && y === 420) {
                st.phase = "playing";
                st.tick = 1;
                st.ringsPassed = 0;
                st.carZ = 0;
                st.setupDone = false;
                st.gasHeld = false;
                st.rightHeld = false;
                st.outcomeDialogOpen = false;
                st.recentEvents = ["game_restart"];
              }
            }
            if (method === "Input.dispatchKeyEvent") {
              const code = String(params?.code ?? "");
              const down = params?.type === "rawKeyDown";
              if (down && st.phase === "playing" && st.deliveryTick === null) {
                st.deliveryTick = st.tick;
              }
              if (code === "KeyW" || code === "ArrowUp" || code === "Space") {
                st.gasHeld = down;
                if (down && st.setupDone) stepWin(st, 6);
              }
              if (code === "KeyD" || code === "ArrowRight") st.rightHeld = down;
              if (code === "KeyR" && down) {
                st.phase = "playing";
                st.tick = 1;
                st.playerX = 160;
                st.playerY = 220;
                st.gasHeld = false;
                st.rightHeld = false;
                st.deliveryTick = null;
                st.recentEvents = [];
              }
            }
          },
          evaluate: (expr: string, win: { state: Record<string, unknown> }) => {
            const st = getWinState(win);
            if (expr.includes("webgl2Available") || expr.includes("__pmReadDeliveryHealth") || expr.includes("await h.isReady()")) {
              return { handled: false };
            }
            if (expr.includes("prepareTerminalScenario")) {
              st.setupDone = true;
              return { handled: true, value: { invoked: true, snapshot: makeSnap(st) } };
            }
            if (expr.includes("visibleOutcomeDialogCount")) {
              return {
                handled: true,
                value: {
                  visibleOutcomeDialogCount: st.outcomeDialogOpen ? 1 : 0,
                  outcomeOwner: st.outcomeDialogOpen ? "shell" : "unknown",
                  visibleErrorOverlay: false,
                  restartButton: st.outcomeDialogOpen
                    ? { found: true, clickable: true, x: 640, y: 420, selectorHint: "#btn-restart" }
                    : { found: false, clickable: false, x: 0, y: 0, selectorHint: "" },
                  dialogTags: st.outcomeDialogOpen ? ["#shell-outcome"] : [],
                },
              };
            }
            if (expr.includes("__PRESSMAKE_VEHICLE_WHEEL_RIGS__")) {
              const positions: Record<string, [number, number, number]> = {
                fl: [-0.85, 0.35, st.carZ - 1.5],
                fr: [0.85, 0.35, st.carZ - 1.5],
                rl: [-0.88, 0.35, st.carZ + 1.45],
                rr: [0.88, 0.35, st.carZ + 1.45],
              };
              return {
                handled: true,
                value: {
                  probeDetected: true,
                  heroDetected: true,
                  heroWorldPos: [0, 0, st.carZ],
                  heroWorldQuat: [0, 0, 0, 1],
                  usedFallbackOrAccentOnly: false,
                  wheels: (["fl", "fr", "rl", "rr"] as const).map((role) => {
                    const isFront = role.startsWith("f");
                    const steerQ = isFront ? quatFromAxis("y", st.steerRad) : [0, 0, 0, 1];
                    const spinQ = quatFromAxis("x", st.spinRad);
                    return {
                      role,
                      spinNodeName: `Wheel_${role}_spin_pivot`,
                      steerNodeName: `Wheel_${role}_steer_pivot`,
                      spinNodeId: `spin-${role}`,
                      steerNodeId: `steer-${role}`,
                      hasVisibleGeometry: true,
                      isFallbackOrAccent: false,
                      spinLocalQuat: spinQ,
                      steerLocalQuat: steerQ,
                      spinWorldQuat: spinQ,
                      steerWorldQuat: steerQ,
                      spinWorldPos: positions[role],
                      caliper: {
                        id: `caliper-${role}`,
                        name: `caliper_${role}`,
                        hasVisibleGeometry: true,
                        localQuat: [0, 0, 0, 1],
                        worldQuat: steerQ,
                      },
                    };
                  }),
                },
              };
            }
            if (expr.includes("__pmSamples?.at(-1)")) {
              stepWin(st, 35);
              return { handled: true, value: { tick: st.tick, phase: st.phase } };
            }
            if (expr.includes("__pmSampleNow")) {
              const pts = Array.from({ length: 30 }, (_, idx) => {
                const tick = idx + 1;
                const moved = st.deliveryTick !== null && tick > st.deliveryTick;
                return {
                  schemaVersion: 1,
                  phase: "playing",
                  tick,
                  seed: 42,
                  sceneId: "circuit",
                  metrics: {
                    score: moved ? 15 : 0,
                    hull: 3,
                    maxHull: 3,
                    ringsPassed: 0,
                    upgradeCount: 0,
                    boostCharge: 1,
                    playerX: moved ? 160 + (tick - st.deliveryTick!) * 4 : 160,
                    playerY: 220,
                  },
                  recentEvents: [],
                  objects: [],
                };
              });
              return { handled: true, value: { samples: pts, errors: [] } };
            }
            if (expr.includes("window.__pmInputDelivery")) {
              return {
                handled: true,
                value: st.deliveryTick !== null ? { tick: st.deliveryTick, recentEvents: [], snapshot: makeSnap(st) } : null,
              };
            }
            if (expr.includes("elementFromPoint")) {
              if (expr.includes("#btn-start")) {
                return { handled: true, value: { found: true, visible: st.phase === "menu", enabled: true, x: 640, y: 360 } };
              }
              return { handled: true, value: { found: false, visible: false, enabled: false, x: 0, y: 0 } };
            }
            if (expr.includes("window.__pmInputDelivery = null") || expr.includes("window.__pmRecActive") || expr.includes("__pmStopQualityWindow") || expr.includes("window.__pmSamples = []")) {
              return { handled: true, value: undefined };
            }
            if (expr.includes("typeof window.__PRESSMAKE__.step") || expr.includes("typeof window.__pmCaptureGameplayAuditFrame")) {
              return { handled: true, value: false };
            }
            if (expr.includes("window.__PRESSMAKE__ && window.__PRESSMAKE__.getSnapshot") || expr.includes("window.__PRESSMAKE__?.getSnapshot?.()")) {
              stepWin(st, 2);
              return { handled: true, value: makeSnap(st) };
            }
            return { handled: false };
          },
        };
      };

      // 2. Finite terminalPlaytest + requiresFourWheelRotation routes away from fastSmoke into full_gate and aggregates 1.1.0 evidence!
      mockPngBytes.bytes = makeRichPng(1280, 720);
      browserWindowInstances.count = 0;
      browserWindowInstances.destroyedCount = 0;
      mockBehavior.customHarness = makeFullGateHarness({});
      const strictProfile: PlaytestProfile = {
        engineId: "three-3d",
        gameplayMode: "action",
        requiresPressMakeHook: true,
        requiresWebGL: false,
        requireHardware3D: false,
        requireAudioResponse: false,
        allowSmokePromotion: false,
        bootTimeoutMs: 5000,
        defaultSeed: 42,
        defaultSceneId: "circuit",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        mandatoryAssertions: [
          "boot_no_errors",
          "seed_and_scene_bound",
          "start_transitions_to_playing",
          "real_input_moves_player",
          "restart_resets_state_cleanly",
          "no_horizontal_overflow",
        ],
        terminalPlaytest: finiteContract,
        requiresFourWheelRotation: true,
        waivedConsolePatterns: [],
      };
      const fullEvidence = await runner.run({
        artifact,
        profile: strictProfile,
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(root, "ev-full-110"),
        evidenceBaseDir: root,
        // Even when caller requests fastSmoke: true, finite terminal + wheel profile MUST route to full_gate!
        fastSmoke: true,
      });
      expect(fullEvidence.testSuiteVersion).toBe("1.1.0");
      expect(
        fullEvidence.verificationLevel,
        JSON.stringify({
          assertions: fullEvidence.assertions,
          terminal: fullEvidence.terminalEvidence,
          wheel: fullEvidence.wheelRotationEvidence,
          consoleErrors: fullEvidence.consoleErrors,
          pageErrors: fullEvidence.pageErrors,
        }),
      ).toBe("gameplay_verified");
      expect(fullEvidence.promotable).toBe(true);
      expect(fullEvidence.terminalEvidence).toHaveLength(1);
      expect(fullEvidence.terminalEvidence?.[0]).toMatchObject({
        viewportId: "desktop",
        outcome: "cleared",
        passed: true,
        restartedCleanly: true,
        visibleOutcomeDialogCount: 1,
      });
      expect(fullEvidence.wheelRotationEvidence).toHaveLength(1);
      expect(fullEvidence.wheelRotationEvidence?.[0]).toMatchObject({
        viewportId: "desktop",
        wheelCount: 4,
        passed: true,
        usedFallbackOrAccentOnly: false,
      });
      expect(fullEvidence.assertions.find((a) => a.id === "terminal_outcome_reachable")?.passed).toBe(true);
      expect(fullEvidence.assertions.find((a) => a.id === "vehicle_wheel_rotation")?.passed).toBe(true);
      expect(browserWindowInstances.destroyedCount).toBe(browserWindowInstances.count);

      // 3. Missing outcome PNG capture MUST fail terminal run and MUST NOT append missing frame to contactSheetPaths!
      browserWindowInstances.count = 0;
      browserWindowInstances.destroyedCount = 0;
      mockBehavior.customHarness = makeFullGateHarness({ failOutcomeCapture: true });
      const missingPngEv = await runner.run({
        artifact,
        profile: strictProfile,
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(root, "ev-missing-png"),
        evidenceBaseDir: root,
      });
      expect(missingPngEv.promotable).toBe(false);
      expect(missingPngEv.terminalEvidence?.[0]?.passed).toBe(false);
      expect(missingPngEv.terminalEvidence?.[0]?.outcomeScreenshotPath).toBeUndefined();
      expect(missingPngEv.contactSheetPaths.some((p) => p.includes("terminal-cleared-outcome.png"))).toBe(false);
      expect(browserWindowInstances.destroyedCount).toBe(browserWindowInstances.count);

      // 4. Mid-run AbortSignal cancellation MUST reject with AbortError and destroy EVERY opened BrowserWindow!
      browserWindowInstances.count = 0;
      browserWindowInstances.destroyedCount = 0;
      const cancelAc = new AbortController();
      mockBehavior.customHarness = makeFullGateHarness({ abortOnWindowCount: { count: 3, ac: cancelAc } });
      await expect(
        runner.run({
          artifact,
          profile: strictProfile,
          seed: 42,
          startSceneId: "circuit",
          evidenceOutputDir: path.join(root, "ev-cancel"),
          evidenceBaseDir: root,
          signal: cancelAc.signal,
        }),
      ).rejects.toThrow(/cancelled/i);
      expect(browserWindowInstances.count).toBeGreaterThanOrEqual(3);
      expect(browserWindowInstances.destroyedCount).toBe(browserWindowInstances.count);
    } finally {
      mockBehavior.customHarness = null;
      await rm(root, { recursive: true, force: true });
    }
  });
});
