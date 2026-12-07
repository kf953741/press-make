import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  LocalCasStore,
  LocalLedger,
  TurnOrchestrator,
  encodePngRgba,
  type CodingSession,
  type EngineAdapter,
} from "@pressmake/core";
import {
  evaluatePromotionGate,
  type BuiltArtifact,
  type PlaytestProfile,
  type ProjectMeta,
  type SessionSnapshot,
} from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";

const mockPngBytes = vi.hoisted(() => ({ bytes: Buffer.alloc(0), clamped: undefined as Buffer | undefined }));
const browserWindowInstances = vi.hoisted(() => ({
  count: 0,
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
}));
const mockWebRequestListeners = vi.hoisted(() => ({
  onCompleted: null as null | ((details: { url: string; statusCode: number; responseHeaders?: Record<string, string[]>; resourceType?: string }) => void),
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class MockDebugger extends EventEmitter {
    private attached = false;
    attach() { this.attached = true; }
    detach() { this.attached = false; }
    isAttached() { return this.attached; }
    async sendCommand(method: string, params?: Record<string, unknown>) {
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression ?? "");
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
    debugger = new MockDebugger();
    useClampedSurface = true;
    setFrameRate() {}
    setAudioMuted() {}
    setWebRTCIPHandlingPolicy() {}
    setWindowOpenHandler() {}
    async loadURL(targetUrl?: string) {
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
        const png = this.useClampedSurface ? mockPngBytes.clamped ?? mockPngBytes.bytes : mockPngBytes.bytes;
        this.emit("paint", {}, {}, {
          isEmpty: () => false,
          getSize: () => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) }),
          toPNG: () => png,
        });
      });
    }
    async capturePage() {
      return { isEmpty: () => false, toPNG: () => mockPngBytes.bytes };
    }
  }

  class MockBrowserWindow {
    webContents = new MockWebContents();
    private destroyed = false;
    constructor(private readonly opts: { width: number; height: number; enableLargerThanScreen?: boolean }) {
      browserWindowInstances.count += 1;
      browserWindowInstances.viewports.push({ w: opts.width, h: opts.height });
    }
    setContentSize(w: number, h: number) {
      browserWindowInstances.restoredViewports.push({ w, h });
      if (this.opts.enableLargerThanScreen && w === this.opts.width && h === this.opts.height) {
        this.webContents.useClampedSurface = false;
      }
    }
    loadURL(url?: string) { return this.webContents.loadURL(url); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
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
});
