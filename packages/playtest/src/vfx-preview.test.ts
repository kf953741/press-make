import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { Server } from "node:http";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeStandardPngRgba } from "./png.js";
import { renderVfxRecipePreview } from "./vfx-preview.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("WebGL2 custom VFX recipe preview & pixel health validator", () => {
  const validRecipe = {
    schemaVersion: 1, id: "preview-cleanup", name: "Preview Cleanup", layers: [{ type: "mesh" }],
  };

  it("closes a late-launched browser and the real listener when cancelled during launch", async () => {
    const listen = vi.spyOn(Server.prototype, "listen");
    let enteredLaunch!: () => void;
    const launchStarted = new Promise<void>((resolve) => { enteredLaunch = resolve; });
    let releaseLaunch!: () => void;
    const launchGate = new Promise<void>((resolve) => { releaseLaunch = resolve; });
    const browser = { close: vi.fn(async () => {}), newContext: vi.fn() };
    vi.spyOn(chromium, "launch").mockImplementationOnce(async () => {
      enteredLaunch();
      await launchGate;
      return browser as unknown as Browser;
    });

    const controller = new AbortController();
    const cancel = new Error("Preview cancelled during launch");
    const result = renderVfxRecipePreview(validRecipe, { signal: controller.signal });
    const finished = result.catch((err: unknown) => err);
    try {
      await Promise.race([launchStarted, result]);
      const server = listen.mock.contexts[0] as Server;
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No preview listener");
      const connected = once(server, "connection");
      const socket = createConnection(address.port, "127.0.0.1");
      try {
        const closed = once(socket, "close");
        await connected;
        controller.abort(cancel);
        releaseLaunch();
        expect(await finished).toBe(cancel);
        await closed;
        expect(server.listening).toBe(false);
        expect(browser.newContext).not.toHaveBeenCalled();
        expect(browser.close).toHaveBeenCalledTimes(1);
      } finally {
        socket.destroy();
      }
    } finally {
      releaseLaunch();
      await finished;
    }
  });

  it.each(["evaluation error", "clipped frame"])("closes every resource on %s", async (scenario) => {
    const listen = vi.spyOn(Server.prototype, "listen");
    const page = {
      on: vi.fn(),
      goto: vi.fn(async () => {}),
      waitForFunction: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      evaluate: vi.fn(),
    };
    const context = { newPage: vi.fn(async () => page), close: vi.fn(async () => {}) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => {}) };
    vi.spyOn(chromium, "launch").mockResolvedValueOnce(browser as unknown as Browser);
    if (scenario === "evaluation error") {
      page.evaluate.mockRejectedValueOnce(new Error("Renderer failed"));
      await expect(renderVfxRecipePreview(validRecipe)).rejects.toThrow("Renderer failed");
    } else {
      page.evaluate.mockResolvedValueOnce({
        isWebGL2: true,
        hasVisibleVfx: true,
        clippedWhiteRatio: 0.1,
        nonBgPixels: 10_000,
        totalNonBgPixels: 11_000,
        disposedResources: 0,
        rendererInfo: "WebGL2",
        glErrors: [],
        perFrameMetrics: [
          { fraction: 0.2, simTime: 0.15, nonBgPixels: 1_000, clippedWhitePixels: 1_000, clippedWhiteRatio: 1 },
          { fraction: 0.5, simTime: 0.375, nonBgPixels: 10_000, clippedWhitePixels: 0, clippedWhiteRatio: 0 },
        ],
        pngDataUrl: "data:image/png;base64,iVBORw0KGgo=",
      });
      const result = await renderVfxRecipePreview(validRecipe);
      expect(result).toMatchObject({ ok: false, hasVisibleVfx: true, clippedWhiteRatio: 0.1 });
    }
    expect(page.close).toHaveBeenCalledTimes(1);
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect((listen.mock.contexts[0] as Server).listening).toBe(false);
  });

  it("renders an original custom VFX recipe on bright 84.5% daylight stone tiles with crisp contrast and zero VRAM leak", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-vfx-preview-"));
    tempDirs.push(dir);
    const outPng = path.join(dir, "azure-dragon-daylight.png");

    const result = await renderVfxRecipePreview(
      {
        schemaVersion: 1,
        id: "preview-azure-slash",
        name: "Preview Azure Slash",
        surfaceMode: "daylight",
        durationSec: 1.4,
        paths: [
          {
            id: "arc",
            name: "Arc",
            points: [
              [-2.1, 0.9, 0.8],
              [-0.8, 1.35, 1.85],
              [0.8, 1.35, 1.85],
              [2.1, 0.9, 0.6],
            ],
          },
        ],
        layers: [
          {
            type: "ribbon",
            name: "Blade body",
            pathId: "arc",
            mode: "travel",
            dur: 0.95,
            travel: 0.45,
            tailDelay: 0.48,
            width: 1.3,
            face: "flat",
            noise: "clouds",
            cut: 0.14,
            fill: 0.65,
            core: 0.55,
            grad: ["#071847", "#0284c7", "#38bdf8", "#cffafe"],
            sizeCurve: [
              { t: 0, v: 0 },
              { t: 0.25, v: 1 },
              { t: 1, v: 0 },
            ],
            intensity: 2.1,
            additive: 0.5,
          },
          {
            type: "mesh",
            name: "Ground shock ring",
            prim: "ring",
            inner: 0.68,
            pos: [0, 0.06, 0],
            dur: 0.9,
            size: [3.2, 1, 3.2],
            noise: "streaks",
            grad: ["#0a1d4f", "#0891b2", "#67e8f9"],
            intensity: 2.0,
            additive: 0.4,
          },
          {
            type: "particles",
            name: "Azure shards",
            pathId: "arc",
            emitMode: "along",
            emit: "burst",
            burstSpread: 0.2,
            count: 140,
            life: [0.4, 0.9],
            radial: [0.8, 3.4],
            size: [0.08, 0.2],
            sprite: "shard",
            grad: ["#082f49", "#06b6d4", "#a5f3fc"],
            intensity: 2.6,
          },
        ],
      },
      {
        surfaceMode: "daylight",
        sampleFractions: [0.22, 0.5, 0.78],
        outputPngPath: outPng,
        frameSize: 224,
      },
    );

    expect(result.ok).toBe(true);
    expect(result.isWebGL2).toBe(true);
    expect(result.hasVisibleVfx).toBe(true);
    expect(result.nonBgPixels).toBeGreaterThan(500);
    expect(result.clippedWhiteRatio).toBeLessThan(0.25);
    expect(result.consoleErrors).toEqual([]);
    expect(result.glErrors).toEqual([]);
    expect(result.disposedResources).toBe(0);
    expect(result.perFrameMetrics).toHaveLength(3);
    expect(result.outputPngPath).toBe(outPng);

    const diskBytes = await readFile(outPng);
    const decoded = decodeStandardPngRgba(diskBytes);
    expect(decoded.width).toBeGreaterThan(600);
    expect(decoded.height).toBeGreaterThan(224);
  }, 45_000);

  it("renders a basePreset remix recipe in dark mode and detects invisible recipes cleanly", async () => {
    const darkRemix = await renderVfxRecipePreview(
      {
        schemaVersion: 1,
        id: "preview-dark-remix",
        name: "Preview Dark Remix",
        basePreset: "frost-nova",
        palette: ["#1e0542", "#9333ea", "#38bdf8"],
        surfaceMode: "dark",
      },
      {
        sampleFractions: [0.25, 0.55],
        frameSize: 192,
      },
    );
    expect(darkRemix.ok).toBe(true);
    expect(darkRemix.surfaceMode).toBe("dark");
    expect(darkRemix.hasVisibleVfx).toBe(true);
    expect(darkRemix.consoleErrors).toEqual([]);
    expect(darkRemix.glErrors).toEqual([]);
    expect(darkRemix.disposedResources).toBe(0);

    // Invisible recipe (alpha: 0) is caught by hasVisibleVfx === false
    const invisible = await renderVfxRecipePreview(
      {
        schemaVersion: 1,
        id: "preview-invisible",
        name: "Invisible Test",
        layers: [
          {
            type: "mesh",
            prim: "ring",
            alpha: 0,
            grad: ["#112266", "#22d3ee"],
          },
        ],
      },
      {
        surfaceMode: "daylight",
        sampleFractions: [0.3, 0.6],
        frameSize: 160,
      },
    );
    expect(invisible.hasVisibleVfx).toBe(false);
    expect(invisible.ok).toBe(false);
    expect(invisible.disposedResources).toBe(0);

    // Invalid recipe fails closed without launching browser
    await expect(
      renderVfxRecipePreview({ schemaVersion: 1, id: "../bad", name: "Bad", layers: [] }),
    ).rejects.toThrow(/Invalid VFX recipe/);
  }, 45_000);
});
