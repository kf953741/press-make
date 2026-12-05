import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { encodePngRgba } from "@pressmake/core";
import { evaluatePromotionGate, type BuiltArtifact, type PlaytestProfile } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";

const mockPngBytes = vi.hoisted(() => ({ bytes: Buffer.alloc(0), clamped: undefined as Buffer | undefined }));
const browserWindowInstances = vi.hoisted(() => ({
  count: 0,
  viewports: [] as Array<{ w: number; h: number }>,
  restoredViewports: [] as Array<{ w: number; h: number }>,
}));
const mockBehavior = vi.hoisted(() => ({
  phase: "playing" as "menu" | "playing",
  startVisible: false,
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
        if (expr.includes("elementFromPoint")) {
          return {
            result: {
              value: mockBehavior.startVisible
                ? { found: true, visible: true, enabled: true, x: 20, y: 20 }
                : { found: false, visible: false, enabled: false, x: 0, y: 0 },
            },
          };
        }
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
    async loadURL() { this.invalidate(); }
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
    loadURL() { return this.webContents.loadURL(); }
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
});
