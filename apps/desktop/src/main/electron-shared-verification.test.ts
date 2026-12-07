import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodePngRgba } from "@pressmake/core";
import type { BuiltArtifact } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import type { SharedBrowserVerificationTransportRequest } from "@pressmake/studio-host/main";
import {
  createElectronSharedVerificationTransport,
  ELECTRON_SHARED_VERIFICATION_DRIVER_VERSION,
  type ElectronSharedVerificationPageLike,
} from "./electron-shared-verification.js";

vi.mock("electron", () => ({
  BrowserWindow: class {},
  session: { fromPartition: () => ({}) },
}));

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeMinimalArtifact(root: string): Promise<BuiltArtifact> {
  const html = Buffer.from("<!doctype html><html><body>ok</body></html>", "utf8");
  await writeFile(path.join(root, "index.html"), html);
  const fileHash = sha256Hex(html);
  const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
    schemaVersion: 1,
    engineId: "phaser-2d",
    servingProfile: "standard-static",
    entry: "index.html",
    totalBytes: html.byteLength,
    files: [
      {
        path: "index.html",
        bytes: html.byteLength,
        sha256Hex: fileHash,
        contentType: "text/html; charset=utf-8",
      },
    ],
  });
  return {
    artifactDigestHex,
    artifactDigestLabel,
    outDir: root,
    manifest: canonicalManifest,
    durationMs: 1,
    warnings: [],
  };
}

describe("createElectronSharedVerificationTransport", () => {
  it("runs dual-viewport milestones with idle baseline, bookmark restore, real key/touch dispatch, and egress enforcement without Playwright", async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), "pm-electron-shared-verify-"));
    tempDirs.push(outDir);
    const artifact = await makeMinimalArtifact(outDir);

    const dispatchedKeys: string[] = [];
    const dispatchedTaps: Array<{ x: number; y: number }> = [];
    const visitedUrls: string[] = [];
    let closedCount = 0;

    const transport = createElectronSharedVerificationTransport({
      createPage: async ({ viewport, callbacks }) => {
        let tick = 0;
        let score = 0;
        let inputPending = false;
        let inputTick = 0;
        let deterministicFrozen = false;
        let bookmarkRestored = false;

        const page: ElectronSharedVerificationPageLike = {
          async goto(url) {
            visitedUrls.push(`${viewport.id}:${url}`);
            // Verify the sealed artifact server is actually serving index.html over HTTP
            const res = await fetch(url);
            expect(res.status).toBe(200);
          },
          async evaluate<T>(expr: string): Promise<T> {
            if (expr.includes("WEBGL_debug_renderer_info")) {
              return { webgl2Available: true, renderer: "Apple GPU", vendor: "Apple" } as T;
            }
            if (expr.includes("typeof hook.isReady")) return true as T;
            if (expr.includes("beginDeterministicVerification")) {
              deterministicFrozen = true;
              return undefined as T;
            }
            if (expr.includes("restoreBookmark")) {
              bookmarkRestored = true;
              tick = 12;
              return undefined as T;
            }
            if (expr.includes("game.step(")) {
              const match = /let remaining = (\d+);/.exec(expr);
              const delta = match ? Number(match[1]) : 0;
              if (delta > 0 && inputPending) {
                score += 25;
                inputTick = tick + 1;
                inputPending = false;
              }
              tick += delta;
              return true as T;
            }
            if (expr.includes("document.querySelector")) {
              return { visible: true, x: 195, y: 700 } as T;
            }
            return {
              tick,
              elapsedSec: tick / 60,
              phase: "playing",
              metrics: {
                score,
                inputTick,
                deterministicFrozen,
                bookmarkRestored,
                viewportId: viewport.id,
              },
              events: score > 0 ? [{ kind: "scored", tick }] : [],
            } as T;
          },
          async dispatchKey(key) {
            dispatchedKeys.push(key);
            inputPending = true;
          },
          async dispatchMouseClick() {
            score += 10;
          },
          async dispatchTouchTap(x, y) {
            dispatchedTaps.push({ x, y });
            inputPending = true;
          },
          async close() {
            closedCount += 1;
          },
        };

        // Ensure callback plumbing works cleanly without spurious errors on valid runs
        expect(typeof callbacks.onOfflineBlocked).toBe("function");
        return page;
      },
    });

    expect(transport.driverKind).toBe("browser_electron");
    expect(transport.driverVersion).toBe(ELECTRON_SHARED_VERIFICATION_DRIVER_VERSION);

    const env = await transport.resolveEnvironmentProfile({ requiresWebGL: false });
    expect(env.driverKind).toBe("browser_electron");
    expect(env.isRealTargetDevice).toBe(false);
    expect(env.deviceClass).toBe("desktop_viewport_emulation");
    expect(env.viewport).toBe("desktop_and_mobile");
    expect(env.renderMode).toBe("hardware");
    expect(env.gpuRenderer).toMatch(/^Apple GPU;[0-9a-f]{64}$/);

    const observations = await transport.runMilestones({
      artifact,
      startSceneId: "main",
      requiresWebGL: false,
      seed: 42,
      bookmarksByMilestone: {
        core_action: { bookmarkId: "bm-start", tick: 12 },
      },
      suite: {
        schemaVersion: 1,
        suiteId: "electron-unit-suite",
        suiteVersion: "1.0.0",
        projectId: "proj-1",
        milestones: [
          {
            milestone: "core_action",
            label: "Core action",
            applicable: true,
            bookmarkId: "bm-start",
            entityIds: [],
            requirementIds: ["REQ-1"],
            actionTrace: {
              schemaVersion: 1,
              seed: 42,
              fixedDt: 1 / 60,
              totalTicks: 20,
              events: [{ tick: 18, actionId: "act", value: 1, sourceDevice: "keyboard" }],
            },
            assertions: [
              {
                assertionId: "score_changed",
                milestone: "core_action",
                label: "Score diverged from idle",
                metricPath: "metrics.score",
                operator: "changed_from_idle",
                severity: "requirement",
              },
            ],
          },
        ],
      },
      milestones: [
        {
          milestone: "core_action",
          label: "Core action",
          applicable: true,
          bookmarkId: "bm-start",
          entityIds: [],
          requirementIds: ["REQ-1"],
          actionTrace: {
            schemaVersion: 1,
            seed: 42,
            fixedDt: 1 / 60,
            totalTicks: 20,
            events: [{ tick: 18, actionId: "act", value: 1, sourceDevice: "keyboard" }],
          },
          assertions: [
            {
              assertionId: "score_changed",
              milestone: "core_action",
              label: "Score diverged from idle",
              metricPath: "metrics.score",
              operator: "changed_from_idle",
              severity: "requirement",
            },
          ],
        },
      ],
    });

    expect(observations).toHaveLength(1);
    const obs = observations[0]!;
    expect(obs.driverKind).toBe("browser_electron");
    expect(obs.tick).toBe(32);
    expect(obs.idleMetrics).toMatchObject({ score: 0 });
    expect(obs.metrics).toMatchObject({
      score: 25,
      inputTick: 18,
      deterministicFrozen: true,
      bookmarkRestored: true,
      mobileViewportVerified: true,
      mobileTick: 32,
      viewportsVerified: 2,
    });
    expect(obs.mobileObservation?.driverKind).toBe("browser_electron");
    expect(obs.mobileObservation?.metrics).toMatchObject({ score: 25, inputTick: 18, viewportId: "mobile" });
    expect(obs.mobileObservation?.idleMetrics).toMatchObject({ score: 0 });
    expect(dispatchedKeys).toEqual(["Space"]);
    expect(dispatchedTaps).toEqual([{ x: 195, y: 700 }]);
    // 2 passes (idle + active) x 2 viewports = 4 isolated pages opened & closed
    expect(visitedUrls).toHaveLength(4);
    expect(closedCount).toBe(5); // Includes the rendering environment probe.
  });

  it("propagates offline egress blocks and aborts cleanly", async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), "pm-electron-shared-egress-"));
    tempDirs.push(outDir);
    const artifact = await makeMinimalArtifact(outDir);

    const transport = createElectronSharedVerificationTransport({
      createPage: async ({ callbacks }) => {
        let tick = 0;
        return {
          async goto() {
            callbacks.onOfflineBlocked("blocked external request: https://evil.example/leak");
          },
          async evaluate<T>(expr: string): Promise<T> {
            if (expr.includes("typeof hook.isReady")) return true as T;
            if (expr.includes("game.step(")) {
              tick += Number(/let remaining = (\d+);/.exec(expr)?.[1] ?? 0);
              return true as T;
            }
            return { tick, elapsedSec: tick / 60, metrics: { ok: true }, events: [] } as T;
          },
          async dispatchKey() {},
          async dispatchMouseClick() {},
          async dispatchTouchTap() {},
          async close() {},
        };
      },
    });

    const request = {
      artifact,
      startSceneId: "main",
      requiresWebGL: false,
      seed: 1,
      suite: {
        schemaVersion: 1,
        suiteId: "egress-suite",
        suiteVersion: "1.0.0",
        projectId: "proj-1",
        milestones: [
          {
            milestone: "first_impression",
            label: "Boot",
            applicable: true,
            entityIds: [],
            requirementIds: [],
            actionTrace: { schemaVersion: 1, seed: 1, fixedDt: 1 / 60, totalTicks: 5, events: [] },
            assertions: [],
          },
        ],
      },
      milestones: [
        {
          milestone: "first_impression",
          label: "Boot",
          applicable: true,
          entityIds: [],
          requirementIds: [],
          actionTrace: { schemaVersion: 1, seed: 1, fixedDt: 1 / 60, totalTicks: 5, events: [] },
          assertions: [],
        },
      ],
    } satisfies SharedBrowserVerificationTransportRequest;
    const [obs] = await transport.runMilestones(request);
    expect(obs?.offlineBlocked).toBe(true);
    expect(obs?.consoleErrors?.some((e) => e.includes("blocked external request"))).toBe(true);

    const ac = new AbortController();
    ac.abort();
    await expect(transport.resolveEnvironmentProfile({ requiresWebGL: false }, ac.signal)).rejects.toThrow();

    const controller = new AbortController();
    let verificationUrl: string | undefined;
    let closed = false;
    const aborting = createElectronSharedVerificationTransport({
      createPage: async () => ({
        async goto(url) {
          verificationUrl = url;
          expect((await fetch(url)).ok).toBe(true);
          controller.abort();
          controller.signal.throwIfAborted();
        },
        async evaluate<T>(): Promise<T> { throw new Error("Cancelled page must not evaluate"); },
        async dispatchKey() {},
        async dispatchMouseClick() {},
        async dispatchTouchTap() {},
        async close() { closed = true; },
      }),
    });
    await expect(aborting.runMilestones(request, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(closed).toBe(true);
    expect(verificationUrl).toBeDefined();
    await expect(fetch(verificationUrl!)).rejects.toThrow();
  });

  it("enforces delivery health checks: rejects blank black/white frames, WebGL context loss, and broken assets while passing legitimate dark-scene games", async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), "pm-electron-shared-health-"));
    tempDirs.push(outDir);
    const artifact = await makeMinimalArtifact(outDir);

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

    const makeDarkScenePng = (w: number, h: number) => {
      const rgba = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = 5;
          rgba[idx + 1] = 10;
          rgba[idx + 2] = 22;
          rgba[idx + 3] = 255;
        }
      }
      // Neon hero + warm lantern on dark midnight sky (very low average luminance)
      for (let y = Math.floor(h * 0.5); y < Math.floor(h * 0.62); y++) {
        for (let x = Math.floor(w * 0.44); x < Math.floor(w * 0.54); x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = 0;
          rgba[idx + 1] = 245;
          rgba[idx + 2] = 212;
        }
      }
      for (let y = Math.floor(h * 0.25); y < Math.floor(h * 0.32); y++) {
        for (let x = Math.floor(w * 0.72); x < Math.floor(w * 0.78); x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = 255;
          rgba[idx + 1] = 183;
          rgba[idx + 2] = 3;
        }
      }
      return encodePngRgba({ width: w, height: h, rgba });
    };

    const makeRequest = (): SharedBrowserVerificationTransportRequest => ({
      artifact,
      startSceneId: "main",
      requiresWebGL: false,
      seed: 7,
      suite: {
        schemaVersion: 1,
        suiteId: "health-suite",
        suiteVersion: "1.0.0",
        projectId: "proj-health",
        milestones: [
          {
            milestone: "first_impression",
            label: "Boot render health",
            applicable: true,
            entityIds: [],
            requirementIds: [],
            actionTrace: { schemaVersion: 1, seed: 7, fixedDt: 1 / 60, totalTicks: 2, events: [] },
            assertions: [],
          },
        ],
      },
      milestones: [
        {
          milestone: "first_impression",
          label: "Boot render health",
          applicable: true,
          entityIds: [],
          requirementIds: [],
          actionTrace: { schemaVersion: 1, seed: 7, fixedDt: 1 / 60, totalTicks: 2, events: [] },
          assertions: [],
        },
      ],
    });

    const runScenario = async (cfg: {
      frame: "dark-scene" | "blank-black" | "blank-white";
      webglContextLost?: boolean;
      brokenImage?: string;
      audioDecodeError?: string;
      unhandledRejection?: string;
    }) => {
      const transport = createElectronSharedVerificationTransport({
        createPage: async ({ viewport }) => {
          let tick = 0;
          const png =
            cfg.frame === "blank-black"
              ? makeSolidPng(128, 72, 0, 0, 0)
              : cfg.frame === "blank-white"
                ? makeSolidPng(128, 72, 255, 255, 255)
                : makeDarkScenePng(128, 72);
          return {
            async goto() {},
            async evaluate<T>(expr: string): Promise<T> {
              if (expr.includes("typeof hook.isReady")) return true as T;
              if (expr.includes("game.step(")) {
                tick += Number(/let remaining = (\d+);/.exec(expr)?.[1] ?? 0);
                return true as T;
              }
              if (expr.includes("backingWidth")) {
                return {
                  x: 0,
                  y: 0,
                  width: viewport.width,
                  height: viewport.height,
                  backingWidth: viewport.width,
                  backingHeight: viewport.height,
                } as T;
              }
              if (expr.includes("__pmReadDeliveryHealth")) {
                return {
                  __pmDeliveryHealthProbe: true,
                  webglContextLost: Boolean(cfg.webglContextLost),
                  webglContextLostCount: cfg.webglContextLost ? 1 : 0,
                  webglContextRestored: false,
                  hasCanvasContext: true,
                  webglDrawCalls: 4,
                  canvas2dDrawCalls: 4,
                  rafFrames: 6,
                  resourceErrors: [],
                  runtimeErrors: cfg.unhandledRejection
                    ? [{ kind: "unhandledrejection", name: "TypeError", message: cfg.unhandledRejection }]
                    : [],
                  audioDecodeErrors: cfg.audioDecodeError
                    ? [{ name: "EncodingError", message: cfg.audioDecodeError }]
                    : [],
                  brokenImages: cfg.brokenImage ? [cfg.brokenImage] : [],
                  brokenMedia: [],
                } as T;
              }
              return { tick, elapsedSec: tick / 60, metrics: { ok: true }, events: [] } as T;
            },
            async dispatchKey() {},
            async dispatchMouseClick() {},
            async dispatchTouchTap() {},
            async captureFramePng() {
              return png;
            },
            async close() {},
          };
        },
      });
      const [obs] = await transport.runMilestones(makeRequest());
      return obs!;
    };

    // 1. Dark nocturnal scene passes with ZERO errors or missing assets!
    const darkObs = await runScenario({ frame: "dark-scene" });
    expect(darkObs.pageErrors).toBeUndefined();
    expect(darkObs.consoleErrors).toBeUndefined();
    expect(darkObs.missingAssets).toBeUndefined();

    // 2. Pure black canvas rejected with structured BLANK_BLACK
    const blackObs = await runScenario({ frame: "blank-black" });
    expect(blackObs.pageErrors?.join("\n")).toContain("[BLANK_FRAME:BLANK_BLACK]");

    // 3. Pure white canvas rejected with structured BLANK_WHITE
    const whiteObs = await runScenario({ frame: "blank-white" });
    expect(whiteObs.pageErrors?.join("\n")).toContain("[BLANK_FRAME:BLANK_WHITE]");

    // 4. WebGL context loss rejected even on a colorful frame
    const lostObs = await runScenario({ frame: "dark-scene", webglContextLost: true });
    expect(lostObs.pageErrors?.join("\n")).toContain("[BLANK_FRAME:CONTEXT_LOST]");

    // 5. Broken texture + audio decode error + unhandled rejection all surfaced structurally
    const brokenAssetsObs = await runScenario({
      frame: "dark-scene",
      brokenImage: "http://127.0.0.1:41234/assets/hero.png",
      audioDecodeError: "Unable to decode audio data",
      unhandledRejection: "Cannot read properties of null (reading 'mesh')",
    });
    expect(brokenAssetsObs.missingAssets?.join("\n")).toContain("/assets/hero.png");
    expect(brokenAssetsObs.missingAssets?.join("\n")).toContain("AudioContext.decodeAudioData failed");
    expect(brokenAssetsObs.pageErrors?.join("\n")).toContain("UnhandledPromiseRejection");
  });

  it("surfaces dual-viewport uiLayoutAudit and top structured uiLayoutFixHints in Electron shared verification", async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), "pm-electron-shared-uilayout-"));
    tempDirs.push(outDir);
    const artifact = await makeMinimalArtifact(outDir);

    const transport = createElectronSharedVerificationTransport({
      createPage: async ({ viewport }) => {
        let tick = 0;
        return {
          async goto() {},
          async evaluate<T>(expr: string): Promise<T> {
            if (expr.includes("typeof hook.isReady")) return true as T;
            if (expr.includes("game.step(")) {
              tick += Number(/let remaining = (\d+);/.exec(expr)?.[1] ?? 0);
              return true as T;
            }
            if (expr.includes("safeAreaViolations")) {
              if (viewport.id === "desktop") {
                return {
                  probeDetected: true,
                  clientWidth: 1280,
                  clientHeight: 720,
                  scrollWidth: 1280,
                  horizontalOverflowPx: 0,
                  elementsFromPointAvailable: true,
                  hasExplicitAuditMarkers: true,
                  undersizedTouchButtons: [],
                  sub44TouchButtons: [],
                  clippedHudElements: [],
                  overlappingControls: [],
                  offscreenElements: [],
                  safeAreaViolations: [],
                  controls: [],
                  hudElements: [],
                  issues: [],
                  passed: true,
                } as T;
              }
              return {
                probeDetected: true,
                clientWidth: 390,
                clientHeight: 844,
                scrollWidth: 390,
                horizontalOverflowPx: 0,
                safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 },
                safeAreaSource: "injected",
                safeRectCss: [0, 47, 390, 763],
                elementsFromPointAvailable: true,
                hasExplicitAuditMarkers: true,
                undersizedTouchButtons: [],
                sub44TouchButtons: [],
                clippedHudElements: [],
                overlappingControls: [
                  {
                    a: "button#attack-heavy.touch-btn",
                    b: "div#round-hud",
                    target: "attack-heavy",
                    blocker: "round-hud",
                    rectCss: [298, 713, 48, 48],
                    overlapRatio: 0.62,
                    hitConfirmed: true,
                    isTouchTarget: true,
                  },
                ],
                offscreenElements: [],
                safeAreaViolations: [],
                controls: [],
                hudElements: [],
                issues: ["Overlapping touch/HUD controls: button#attack-heavy.touch-btn<->div#round-hud"],
                passed: false,
              } as T;
            }
            return { tick, elapsedSec: tick / 60, phase: "playing", metrics: {
              ok: true, uiLayoutFixHints: [{ hint: "GAME_AUTHORED_HINT" }], uiLayoutRepairGuidance: "GAME_AUTHORED_GUIDANCE",
            }, events: [] } as T;
          },
          async dispatchKey() {},
          async dispatchMouseClick() {},
          async dispatchTouchTap() {},
          async close() {},
        };
      },
    });

    const [obs] = await transport.runMilestones({
      artifact,
      startSceneId: "main",
      requiresWebGL: false,
      seed: 11,
      suite: {
        schemaVersion: 1,
        suiteId: "ui-layout-suite",
        suiteVersion: "1.0.0",
        projectId: "proj-ui",
        milestones: [
          {
            milestone: "core_action",
            label: "Dual-viewport UI layout",
            applicable: true,
            entityIds: [],
            requirementIds: [],
            actionTrace: { schemaVersion: 1, seed: 11, fixedDt: 1 / 60, totalTicks: 4, events: [] },
            assertions: [],
          },
        ],
      },
      milestones: [
        {
          milestone: "core_action",
          label: "Dual-viewport UI layout",
          applicable: true,
          entityIds: [],
          requirementIds: [],
          actionTrace: { schemaVersion: 1, seed: 11, fixedDt: 1 / 60, totalTicks: 4, events: [] },
          assertions: [],
        },
      ],
    });

    expect(obs?.pageErrors?.join("\n")).toContain("[mobile] [UI_LAYOUT:TOUCH_CONTROL_OCCLUDED]");
    expect(obs?.pageErrors?.join("\n")).toContain("target=attack-heavy blocker=round-hud");
    expect(obs?.metrics.uiLayoutFixHints).toEqual([
      expect.objectContaining({
        code: "TOUCH_CONTROL_OCCLUDED",
        viewport: "mobile",
        artifactDigestHex: artifact.artifactDigestHex,
        target: "attack-heavy",
        blocker: "round-hud",
        safeRectCss: [0, 47, 390, 763],
      }),
    ]);
    expect(typeof obs?.metrics.uiLayoutRepairGuidance).toBe("string");
    expect(String(obs?.metrics.uiLayoutRepairGuidance)).toContain("Do NOT hide");
    expect(obs?.metrics.viewportsVerified).toBe(2);
    expect(obs?.mobileObservation?.metrics.uiLayoutAudit).toMatchObject({ viewport: "mobile", passed: false });
    expect(JSON.stringify(obs)).not.toContain("GAME_AUTHORED_");
  });
});
