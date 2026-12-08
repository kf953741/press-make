import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluatePromotionGate,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
} from "@pressmake/protocol";
import { chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { decodeStandardPngRgba } from "./png.js";
import {
  HOST_AUDIO_SILENCE_PEAK,
  IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN,
  IN_PAGE_READ_HOST_AUDIO_PROBE_FN,
  parseHostAudioObservation,
} from "./representative-audio.js";
import { PlaywrightPlaytestRunner } from "./runner.js";

interface StudioHostLike {
  planFastFirstPlayable(req: { prompt: string }): {
    localPlayable?: {
      eligible: boolean;
      engineId: string;
      skeletonId: string;
      presetId: "puzzle-box" | "brass-clock";
      title: string;
    };
  };
  createProject(req: {
    targetDir: string;
    name: string;
    engineId: string;
    skeletonId: string;
    initialPrompt?: string;
    autoBootstrapV1?: boolean;
  }): Promise<{
    project: ProjectMeta;
    projectSessionId: string;
    pointers: { previewRev: number | null };
    constraints?: { creatorRequest?: string };
  }>;
  ensureV1Bootstrapped(req: {
    projectId: string;
    projectSessionId: string;
  }): Promise<{
    committed: boolean;
    revision?: { revision: number; artifactDigestHex: string };
    evidence?: PlaytestEvidence;
    errorMessage?: string;
  } | null>;
  startPreview(req: {
    projectId: string;
    projectSessionId: string;
    revision?: number;
    frameAncestorsOrigin: string;
  }): Promise<{
    baseUrl: string;
    origin: string;
    revision: number | null;
    isPrebuiltSample: boolean;
    artifactDigestHex: string;
    bridgeNonce: string;
    seed: number;
    sceneId: string;
  }>;
  getCreatorSessionState(req: {
    projectId: string;
    projectSessionId: string;
  }): Promise<{
    projectSessionEpoch: number;
    documentRevision: number;
    documentView: {
      cameraEntityId: string;
      entities: Array<{ entityId: string; props: Record<string, unknown> }>;
    };
  }>;
  dispatchEditCommand(req: {
    projectId: string;
    projectSessionId: string;
    command: Record<string, unknown>;
  }): Promise<{ result: { status: string } }>;
  closeProject(): Promise<void>;
  openProject(req: {
    projectDir: string;
    autoBootstrapV1?: boolean;
  }): Promise<{
    project: ProjectMeta;
    projectSessionId: string;
    pointers: { previewRev: number | null };
    constraints?: { creatorRequest?: string };
  }>;
}

interface StudioHostModuleLike {
  StudioHost: new (opts?: { playtest?: PlaywrightPlaytestRunner }) => StudioHostLike;
}

interface ThreeEngineModuleLike {
  Three3DEngineAdapter: new () => {
    playtestProfile(project: ProjectMeta): PlaytestProfile;
  };
}

interface GameSnap {
  seed: number;
  sceneId: string;
  phase: "menu" | "playing" | "cleared" | "failed";
  tick: number;
  metrics: {
    presetId: string;
    puzzleOutcome: string;
    gearAStep: number;
    gearBStep: number;
    lockLStep: number;
    movesUsed: number;
    movesRemaining: number;
    moveBudget: number;
    cooldownTicksRemaining: number;
    jammed: boolean;
    jamCount: number;
    undoCount: number;
    recoveryCount: number;
    solved: boolean;
    starsEarned: number;
    cameraZoom: number;
    audioContextState: string;
    audioUnlocked: boolean;
    audioMuted: boolean;
    audioCueCount: number;
    audioOutputPeak: number;
  };
  objects: Array<{
    objectId: string;
    screenBounds?: { x: number; y: number; w: number; h: number };
    props?: Record<string, unknown>;
  }>;
}

interface PresetScenario {
  readonly presetId: "puzzle-box" | "brass-clock";
  readonly prompt: string;
  readonly expectedTitle: string;
  readonly expectedSolvedHeadline: string;
  readonly startSteps: readonly [number, number, number];
  readonly afterASteps: readonly [number, number, number];
  readonly deadlockAction: "gear-a" | "gear-b";
  readonly deadlockKey: "Digit1" | "Digit2";
  readonly deadlockSteps: readonly [number, number, number];
  readonly winAfterAAction: "gear-a" | "gear-b";
  readonly winAfterAKey: "Digit1" | "Digit2";
  readonly goalSteps: readonly [number, number, number];
}

const SCENARIOS: readonly PresetScenario[] = [
  {
    presetId: "puzzle-box",
    prompt: "做个旋转齿轮打开机关盒的游戏",
    expectedTitle: "黄铜机关盒",
    expectedSolvedHeadline: "机关盒已打开",
    startSteps: [0, 0, 0],
    afterASteps: [1, 1, 0],
    deadlockAction: "gear-a",
    deadlockKey: "Digit1",
    deadlockSteps: [2, 2, 1],
    winAfterAAction: "gear-b",
    winAfterAKey: "Digit2",
    goalSteps: [1, 2, 1],
  },
  {
    presetId: "brass-clock",
    prompt: "做个转动齿轮修好黄铜座钟的游戏",
    expectedTitle: "黄铜座钟",
    expectedSolvedHeadline: "黄铜座钟已修好",
    startSteps: [0, 1, 0],
    afterASteps: [1, 2, 0],
    deadlockAction: "gear-b",
    deadlockKey: "Digit2",
    deadlockSteps: [1, 3, 1],
    winAfterAAction: "gear-a",
    winAfterAKey: "Digit1",
    goalSteps: [2, 3, 1],
  },
];

const tempDirs: string[] = [];

async function loadStudioHostModule(): Promise<StudioHostModuleLike> {
  const modUrl = new URL("../../studio-host/dist/index.js", import.meta.url).href;
  return (await import(modUrl)) as StudioHostModuleLike;
}

async function loadThreeEngineModule(): Promise<ThreeEngineModuleLike> {
  const modUrl = new URL("../../engines/three-3d/dist/index.js", import.meta.url).href;
  return (await import(modUrl)) as ThreeEngineModuleLike;
}

function measureNonBlankPng(png: Buffer): { uniqueBuckets: number; nonBackgroundRatio: number } {
  const { width, height, pixels, channels } = decodeStandardPngRgba(png);
  const buckets = new Set<number>();
  const bgR = pixels[0] ?? 0;
  const bgG = pixels[1] ?? 0;
  const bgB = pixels[2] ?? 0;
  let diff = 0;
  let total = 0;
  const stepY = Math.max(1, Math.floor(height / 64));
  const stepX = Math.max(1, Math.floor(width / 64));
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * channels;
      const r = pixels[idx] ?? 0;
      const g = pixels[idx + 1] ?? 0;
      const b = pixels[idx + 2] ?? 0;
      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
      if (Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB) > 24) {
        diff += 1;
      }
      total += 1;
    }
  }
  return { uniqueBuckets: buckets.size, nonBackgroundRatio: total > 0 ? diff / total : 0 };
}

function computePngDiffRatio(pngA: Buffer, pngB: Buffer): number {
  const a = decodeStandardPngRgba(pngA);
  const b = decodeStandardPngRgba(pngB);
  expect(a.width).toBe(b.width);
  expect(a.height).toBe(b.height);
  let changed = 0;
  const total = a.width * a.height;
  for (let i = 0; i < total; i += 1) {
    const ia = i * a.channels;
    const ib = i * b.channels;
    const delta =
      Math.abs((a.pixels[ia] ?? 0) - (b.pixels[ib] ?? 0)) +
      Math.abs((a.pixels[ia + 1] ?? 0) - (b.pixels[ib + 1] ?? 0)) +
      Math.abs((a.pixels[ia + 2] ?? 0) - (b.pixels[ib + 2] ?? 0));
    if (delta > 18) changed += 1;
  }
  return total > 0 ? changed / total : 0;
}

function readSnap(page: Page): Promise<GameSnap> {
  return page.evaluate(() =>
    (window as unknown as { __PRESSMAKE__: { getSnapshot: () => GameSnap } }).__PRESSMAKE__.getSnapshot(),
  );
}

async function verifyStageBridgeAndMute(
  browser: Browser,
  startPreview: (parentOrigin: string) => ReturnType<StudioHostLike["startPreview"]>,
): Promise<{ preview: Awaited<ReturnType<StudioHostLike["startPreview"]>>; mountPreviewMs: number }> {
  let stageUrl = "";
  const parent = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><iframe title="Stage" src="${stageUrl}" width="1100" height="620" sandbox="allow-scripts allow-same-origin"></iframe>`);
  });
  await new Promise<void>((resolve, reject) => {
    parent.once("error", reject);
    parent.listen(0, "127.0.0.1", () => resolve());
  });

  let page: Page | undefined;
  try {
    const address = parent.address();
    if (!address || typeof address === "string") throw new Error("Missing Stage fixture address");
    const parentOrigin = `http://127.0.0.1:${address.port}`;
    const started = performance.now();
    const preview = await startPreview(parentOrigin);
    const mountPreviewMs = performance.now() - started;
    expect(preview).toMatchObject({ revision: 1, isPrebuiltSample: false });
    stageUrl = `${preview.baseUrl}/?pm_bridge=1&amp;pm_muted=1`;
    page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    // Use the desktop origin envelope for the Stage SDK, as in the Wave 3
    // fixture. The preview guard receives real messages from the HTTP parent.
    await page.route(`${preview.origin}/__pm_bridge_nonce`, (route) => route.fulfill({
      json: { protocolVersion: 1, nonce: preview.bridgeNonce, parentOrigin: "pressmake://workbench" },
    }));
    const consoleMessages: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleMessages.push(message.text());
    });
    await page.goto(parentOrigin, { waitUntil: "load" });
    const frame = page.frames().find((candidate) => candidate.url().startsWith(preview.origin));
    expect(frame, JSON.stringify({ frames: page.frames().map((candidate) => candidate.url()), consoleMessages })).toBeDefined();
    await frame!.locator("#btn-start:enabled").waitFor();

    const digest = await page.evaluate(({ origin, nonce }) => new Promise<string>((resolve, reject) => {
      const target = document.querySelector("iframe")!.contentWindow!;
      const timeout = window.setTimeout(() => {
        window.removeEventListener("message", onMessage);
        reject(new Error("Stage did not draw a verified frame"));
      }, 9_000);
      function onMessage(event: MessageEvent) {
        if (event.source !== target || event.origin !== origin ||
            event.data?.type !== "pm:preview:frameReady" || event.data?.nonce !== nonce) return;
        window.clearTimeout(timeout);
        window.removeEventListener("message", onMessage);
        resolve(event.data.artifactDigestHex);
      }
      window.addEventListener("message", onMessage);
      target.postMessage({ type: "pm:preview:checkFrame", protocolVersion: 1, nonce }, origin);
    }), { origin: preview.origin, nonce: preview.bridgeNonce });
    expect(digest).toBe(preview.artifactDigestHex);

    const projection = await frame!.evaluate((nonce) => new Promise<{
      objects: Array<{ objectId: string }>;
    }>((resolve, reject) => {
      let port: MessagePort | undefined;
      const connect = () => {
        port?.close();
        const channel = new MessageChannel();
        port = channel.port1;
        port.onmessage = ({ data }) => {
          if (data?.type === "pm:bridge:ready" && data.nonce === nonce && data.pointEditFrame) {
            port?.postMessage({ type: "pm:bridge:point_edit_frame", reqId: "pilot-edit-frame" });
          } else if (data?.type === "pm:bridge:point_edit_frame" && data.reqId === "pilot-edit-frame") {
            cleanup();
            resolve(data);
          }
        };
        window.dispatchEvent(new MessageEvent("message", {
          data: { type: "pm:bridge:connect", protocolVersion: 1, nonce },
          origin: "pressmake://workbench", source: window.parent, ports: [channel.port2],
        }));
      };
      const cleanup = () => {
        window.clearInterval(retry);
        window.clearTimeout(timeout);
        port?.close();
      };
      const retry = window.setInterval(connect, 250);
      const timeout = window.setTimeout(() => {
        cleanup();
        reject(new Error("No Stage point-edit frame"));
      }, 10_000);
      connect();
    }), preview.bridgeNonce);
    expect(projection).toMatchObject({ phase: "menu", sceneId: "main", seed: 42 });
    for (const gearId of ["gear-a", "gear-b", "lock-l"]) {
      expect(projection.objects.find((object) => object.objectId === gearId)).toMatchObject({
        pickable: true,
        screenBounds: { w: expect.any(Number), h: expect.any(Number) },
        editableProps: expect.arrayContaining(["color", "roughness", "scale"].map((key) =>
          expect.objectContaining({ key, applyPolicy: "live" }),
        )),
      });
    }
    expect(projection.objects.find((object) => object.objectId === "main-camera")).toMatchObject({
      editableProps: [expect.objectContaining({ key: "zoom", applyPolicy: "live" })],
    });

    await frame!.locator("#btn-start").click();
    await frame!.locator("#btn-gear-a").click();
    await frame!.waitForFunction(() => {
      const snap = (window as unknown as { __PRESSMAKE__: { getSnapshot: () => GameSnap } }).__PRESSMAKE__.getSnapshot();
      return snap.metrics.movesUsed === 1 && snap.metrics.cooldownTicksRemaining === 0;
    });
    expect(await frame!.evaluate(() => {
      const snap = (window as unknown as { __PRESSMAKE__: { getSnapshot: () => GameSnap } }).__PRESSMAKE__.getSnapshot();
      return snap.metrics.audioOutputPeak;
    })).toBe(0);

    await page.evaluate(({ origin, nonce }) => new Promise<void>((resolve, reject) => {
      const target = document.querySelector("iframe")!.contentWindow!;
      const timeout = window.setTimeout(() => {
        window.removeEventListener("message", onMessage);
        reject(new Error("Stage did not acknowledge unmute"));
      }, 5_000);
      function onMessage(event: MessageEvent) {
        if (event.source !== target || event.origin !== origin ||
            event.data?.type !== "pm:preview:muteAck" || event.data?.nonce !== nonce ||
            event.data?.requestSeq !== 1 || event.data?.muted !== false) return;
        window.clearTimeout(timeout);
        window.removeEventListener("message", onMessage);
        resolve();
      }
      window.addEventListener("message", onMessage);
      target.postMessage({ type: "pm:preview:setMuted", protocolVersion: 1, nonce, requestSeq: 1, muted: false }, origin);
    }), { origin: preview.origin, nonce: preview.bridgeNonce });
    await frame!.locator("#btn-gear-b").click();
    await frame!.waitForFunction(() => {
      const snap = (window as unknown as { __PRESSMAKE__: { getSnapshot: () => GameSnap } }).__PRESSMAKE__.getSnapshot();
      return snap.metrics.audioOutputPeak > 0.001;
    }, undefined, { polling: 10, timeout: 5_000 });
    return { preview, mountPreviewMs };
  } finally {
    await page?.close().catch(() => {});
    await new Promise<void>((resolve) => {
      parent.close(() => resolve());
      parent.closeAllConnections();
    });
  }
}

async function waitForCooldownClear(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const snap = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => GameSnap } }).__PRESSMAKE__?.getSnapshot?.();
      return snap && snap.phase === "playing" && snap.metrics.cooldownTicksRemaining === 0;
    },
    undefined,
    { timeout: 10_000, polling: 20 },
  );
}

async function waitForMovesUsed(page: Page, expectedMoves: number): Promise<GameSnap> {
  await page.waitForFunction(
    (target: number) => {
      const snap = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => GameSnap } }).__PRESSMAKE__?.getSnapshot?.();
      return snap && snap.metrics.movesUsed >= target;
    },
    expectedMoves,
    { timeout: 10_000, polling: 20 },
  );
  return readSnap(page);
}

async function triggerGearAction(
  page: Page,
  mode: "desktop" | "mobile",
  action: "gear-a" | "gear-b" | "undo",
): Promise<void> {
  if (mode === "desktop") {
    const key = action === "gear-a" ? "Digit1" : action === "gear-b" ? "Digit2" : "KeyZ";
    await page.keyboard.press(key);
    return;
  }
  const selector = `[data-pm-action="${action}"]`;
  await page.locator(selector).tap({ timeout: 10_000 });
}

async function runFullPlaythroughOnViewport(opts: {
  browser: Browser;
  baseUrl: string;
  origin: string;
  scenario: PresetScenario;
  mode: "desktop" | "mobile";
}): Promise<{
  firstFrameMs: number;
  firstInputMs: number;
  startScreenshot: Buffer;
  liveEditChecked: boolean;
}> {
  const isMobile = opts.mode === "mobile";
  const viewport = isMobile ? { width: 390, height: 844 } : { width: 1280, height: 720 };
  const context = await opts.browser.newContext({
    viewport,
    isMobile,
    hasTouch: isMobile,
    deviceScaleFactor: isMobile ? 2 : 1,
  });

  const blockedExternalRequests: string[] = [];
  await context.route("**/*", (route) => {
    const reqUrl = route.request().url();
    if (reqUrl.startsWith(opts.origin) || reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) {
      return route.continue();
    }
    blockedExternalRequests.push(reqUrl);
    return route.abort();
  });
  await context.addInitScript(IN_PAGE_INSTALL_HOST_AUDIO_PROBE_FN);

  const page = await context.newPage();
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  try {
    const tNavStart = performance.now();
    await page.goto(`${opts.baseUrl}/?seed=42&scene=main`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => Boolean((window as unknown as { __PRESSMAKE__?: { isReady?: () => boolean } }).__PRESSMAKE__?.isReady?.()),
      undefined,
      { timeout: 30_000 },
    );
    const firstFrameMs = performance.now() - tNavStart;

    const menuSnap = await readSnap(page);
    expect(menuSnap.phase).toBe("menu");
    expect(menuSnap.seed).toBe(42);
    expect(menuSnap.metrics.presetId).toBe(opts.scenario.presetId);
    expect([menuSnap.metrics.gearAStep, menuSnap.metrics.gearBStep, menuSnap.metrics.lockLStep]).toEqual([
      ...opts.scenario.startSteps,
    ]);
    expect(await page.locator("#menu-title").textContent()).toBe(opts.scenario.expectedTitle);

    // Zero horizontal overflow on menu
    const menuOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(menuOverflow.scrollWidth).toBeLessThanOrEqual(menuOverflow.clientWidth);

    // Start game via real user click / touch tap
    const tInputStart = performance.now();
    if (isMobile) {
      await page.locator("#btn-start").tap({ timeout: 10_000 });
    } else {
      await page.locator("#btn-start").click({ timeout: 10_000 });
    }
    await page.waitForFunction(
      () => (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => GameSnap } }).__PRESSMAKE__?.getSnapshot?.()?.phase === "playing",
      undefined,
      { timeout: 10_000 },
    );
    const firstInputMs = performance.now() - tInputStart;

    // Wait briefly for AudioContext resume + initial playing render
    await page.waitForFunction(
      () => {
        const snap = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => GameSnap } }).__PRESSMAKE__?.getSnapshot?.();
        return snap && snap.tick >= 2 && snap.metrics.audioUnlocked && snap.metrics.audioContextState === "running";
      },
      undefined,
      { timeout: 10_000, polling: 20 },
    );

    const startScreenshot = await page.screenshot({ type: "png" });
    const visualStats = measureNonBlankPng(startScreenshot);
    expect(visualStats.uniqueBuckets).toBeGreaterThanOrEqual(16);
    expect(visualStats.nonBackgroundRatio).toBeGreaterThan(0.15);

    // Verify control buttons have zero overflow, adequate touch size (>=44px), and zero overlap
    const controlsLayout = await page.evaluate(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const ids = ["btn-gear-a", "btn-gear-b", "btn-undo"];
      const rects = ids.map((id) => {
        const el = document.getElementById(id)!;
        const r = el.getBoundingClientRect();
        return { id, x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
      });
      return {
        vw,
        vh,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        rects,
      };
    });
    expect(controlsLayout.scrollWidth).toBeLessThanOrEqual(controlsLayout.clientWidth);
    for (const r of controlsLayout.rects) {
      expect(r.w, `${opts.mode} ${r.id} width`).toBeGreaterThanOrEqual(44);
      expect(r.h, `${opts.mode} ${r.id} height`).toBeGreaterThanOrEqual(44);
      expect(r.x, `${opts.mode} ${r.id} left`).toBeGreaterThanOrEqual(0);
      expect(r.right, `${opts.mode} ${r.id} right`).toBeLessThanOrEqual(controlsLayout.vw + 1);
      expect(r.bottom, `${opts.mode} ${r.id} bottom`).toBeLessThanOrEqual(controlsLayout.vh + 1);
    }
    for (let i = 0; i < controlsLayout.rects.length; i += 1) {
      for (let j = i + 1; j < controlsLayout.rects.length; j += 1) {
        const a = controlsLayout.rects[i]!;
        const b = controlsLayout.rects[j]!;
        const overlaps = a.x < b.right && a.right > b.x && a.y < b.bottom && a.bottom > b.y;
        expect(overlaps, `${opts.mode} ${a.id} vs ${b.id} overlap`).toBe(false);
      }
    }

    // === LOOP 1: Start -> Move A -> Deadlock -> Undo Recovery -> Win (over REAL cooldown windows) ===
    await triggerGearAction(page, opts.mode, "gear-a");
    const afterMove1 = await waitForMovesUsed(page, 1);
    expect([afterMove1.metrics.gearAStep, afterMove1.metrics.gearBStep, afterMove1.metrics.lockLStep]).toEqual([
      ...opts.scenario.afterASteps,
    ]);
    expect(afterMove1.metrics.audioCueCount).toBeGreaterThanOrEqual(1);

    await waitForCooldownClear(page);

    // Trigger preset-specific deadlock
    await triggerGearAction(page, opts.mode, opts.scenario.deadlockAction);
    await page.waitForFunction(
      () => (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => GameSnap } }).__PRESSMAKE__?.getSnapshot?.()?.metrics.jammed === true,
      undefined,
      { timeout: 10_000, polling: 20 },
    );
    const jammedSnap = await readSnap(page);
    expect([jammedSnap.metrics.gearAStep, jammedSnap.metrics.gearBStep, jammedSnap.metrics.lockLStep]).toEqual([
      ...opts.scenario.deadlockSteps,
    ]);
    expect(jammedSnap.metrics.jammed).toBe(true);
    expect(jammedSnap.metrics.jamCount).toBe(1);
    expect(jammedSnap.metrics.movesUsed).toBe(2);
    expect(await page.locator("#status-banner").isVisible()).toBe(true);

    // Undo restores exact pre-jam state
    await triggerGearAction(page, opts.mode, "undo");
    await page.waitForFunction(
      () => {
        const s = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => GameSnap } }).__PRESSMAKE__?.getSnapshot?.();
        return s && s.metrics.jammed === false && s.metrics.undoCount === 1;
      },
      undefined,
      { timeout: 10_000, polling: 20 },
    );
    const afterUndo = await readSnap(page);
    expect([afterUndo.metrics.gearAStep, afterUndo.metrics.gearBStep, afterUndo.metrics.lockLStep]).toEqual([
      ...opts.scenario.afterASteps,
    ]);
    expect(afterUndo.metrics.recoveryCount).toBe(1);

    // Complete winning path after undo
    await waitForCooldownClear(page);
    await triggerGearAction(page, opts.mode, opts.scenario.winAfterAAction);
    await page.waitForFunction(
      () => (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => GameSnap } }).__PRESSMAKE__?.getSnapshot?.()?.phase === "cleared",
      undefined,
      { timeout: 10_000, polling: 20 },
    );
    const winAfterUndo = await readSnap(page);
    expect(winAfterUndo.metrics.solved).toBe(true);
    expect([winAfterUndo.metrics.gearAStep, winAfterUndo.metrics.gearBStep, winAfterUndo.metrics.lockLStep]).toEqual([
      ...opts.scenario.goalSteps,
    ]);
    expect(winAfterUndo.metrics.movesUsed).toBe(3);
    expect(await page.locator("#result-title").textContent()).toBe(opts.scenario.expectedSolvedHeadline);

    // Verify Host Audio Probe actually heard real non-silent Web Audio waveform during play!
    await page.waitForTimeout(120);
    const hostAudio = parseHostAudioObservation(await page.evaluate(IN_PAGE_READ_HOST_AUDIO_PROBE_FN));
    expect(hostAudio).toBeDefined();
    expect(hostAudio!.contextsCreated).toBeGreaterThanOrEqual(1);
    expect(hostAudio!.peak).toBeGreaterThanOrEqual(HOST_AUDIO_SILENCE_PEAK);
    expect(hostAudio!.activeTriggers).toBeGreaterThanOrEqual(1);

    // === LOOP 2: Same-Seed Restart -> Exhaust 4 Moves on Gear B -> Lose ===
    if (isMobile) {
      await page.locator("#btn-restart").tap({ timeout: 10_000 });
    } else {
      await page.locator("#btn-restart").click({ timeout: 10_000 });
    }
    await page.waitForFunction(
      () => {
        const s = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => GameSnap } }).__PRESSMAKE__?.getSnapshot?.();
        return s && s.phase === "playing" && s.metrics.movesUsed === 0;
      },
      undefined,
      { timeout: 10_000, polling: 20 },
    );
    const restarted = await readSnap(page);
    expect(restarted.seed).toBe(42);
    expect([restarted.metrics.gearAStep, restarted.metrics.gearBStep, restarted.metrics.lockLStep]).toEqual([
      ...opts.scenario.startSteps,
    ]);

    for (let move = 1; move <= 4; move += 1) {
      await waitForCooldownClear(page);
      await triggerGearAction(page, opts.mode, "gear-b");
      await waitForMovesUsed(page, move);
    }
    await page.waitForFunction(
      () => (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => GameSnap } }).__PRESSMAKE__?.getSnapshot?.()?.phase === "failed",
      undefined,
      { timeout: 10_000, polling: 20 },
    );
    const failedSnap = await readSnap(page);
    expect(failedSnap.metrics.movesUsed).toBe(4);
    expect(failedSnap.metrics.movesRemaining).toBe(0);
    expect(failedSnap.metrics.solved).toBe(false);
    expect(await page.locator("#result").isVisible()).toBe(true);

    // === LOOP 3: Restart -> Mute Toggle Check -> Optimal 2-Move Win ===
    if (isMobile) {
      await page.locator("#btn-restart").tap({ timeout: 10_000 });
    } else {
      await page.locator("#btn-restart").click({ timeout: 10_000 });
    }
    await page.waitForFunction(
      () => {
        const s = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => GameSnap } }).__PRESSMAKE__?.getSnapshot?.();
        return s && s.phase === "playing" && s.metrics.movesUsed === 0;
      },
      undefined,
      { timeout: 10_000, polling: 20 },
    );

    // Mute toggle silences audio output cleanly
    if (isMobile) {
      await page.locator("#btn-mute").tap({ timeout: 10_000 });
    } else {
      await page.locator("#btn-mute").click({ timeout: 10_000 });
    }
    const mutedSnap = await readSnap(page);
    expect(mutedSnap.metrics.audioMuted).toBe(true);
    await triggerGearAction(page, opts.mode, "gear-a");
    const afterMutedMove = await waitForMovesUsed(page, 1);
    expect(afterMutedMove.metrics.audioMuted).toBe(true);
    expect(afterMutedMove.metrics.audioOutputPeak).toBe(0);

    // Unmute & finish optimal 2-move win
    if (isMobile) {
      await page.locator("#btn-mute").tap({ timeout: 10_000 });
    } else {
      await page.locator("#btn-mute").click({ timeout: 10_000 });
    }
    expect((await readSnap(page)).metrics.audioMuted).toBe(false);

    await waitForCooldownClear(page);
    await triggerGearAction(page, opts.mode, opts.scenario.winAfterAAction);
    await page.waitForFunction(
      () => (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => GameSnap } }).__PRESSMAKE__?.getSnapshot?.()?.phase === "cleared",
      undefined,
      { timeout: 10_000, polling: 20 },
    );
    const optimalWin = await readSnap(page);
    expect(optimalWin.metrics.movesUsed).toBe(2);
    expect(optimalWin.metrics.starsEarned).toBe(3);

    // === Live Entity Color/Scale & Camera Zoom Verification (desktop) ===
    let liveEditChecked = false;
    if (!isMobile) {
      await page.locator("#btn-restart").click({ timeout: 10_000 });
      await page.waitForFunction(
        () => {
          const s = (window as unknown as { __PRESSMAKE__?: { getSnapshot?: () => GameSnap } }).__PRESSMAKE__?.getSnapshot?.();
          return s && s.phase === "playing" && s.metrics.movesUsed === 0;
        },
        undefined,
        { timeout: 10_000, polling: 20 },
      );
      await page.waitForTimeout(80);
      const beforeObjects = await page.evaluate(() =>
        (window as unknown as {
          __PRESSMAKE__: {
            getProjectionObjects: () => Array<{
              objectId: string;
              screenBounds?: { x: number; y: number; w: number; h: number };
              props?: Record<string, unknown>;
            }>;
          };
        }).__PRESSMAKE__.getProjectionObjects(),
      );
      const beforeGearA = beforeObjects.find((o) => o.objectId === "gear-a");
      const beforeGearB = beforeObjects.find((o) => o.objectId === "gear-b");
      expect(beforeGearA?.screenBounds).toBeDefined();
      expect(beforeGearB?.screenBounds).toBeDefined();
      const beforeEditPng = await page.screenshot({ type: "png" });

      const gearPatchRes = await page.evaluate(() =>
        (window as unknown as {
          __PRESSMAKE__: {
            applyObjectPatch: (
              id: string,
              patch: Record<string, unknown>,
              meta?: Record<string, unknown>,
            ) => { ok: boolean; appliedKeys: string[]; ack?: { ok: boolean } };
          };
        }).__PRESSMAKE__.applyObjectPatch(
          "gear-a",
          { color: "#1d4ed8", roughness: 0.84, scale: 1.3 },
          { documentRevision: 1, operationId: "op-live-gear-a", applyPolicy: "live" },
        ),
      );
      expect(gearPatchRes.ok).toBe(true);
      expect(gearPatchRes.ack?.ok).toBe(true);
      expect(gearPatchRes.appliedKeys).toEqual(expect.arrayContaining(["color", "roughness", "scale"]));
      await page.waitForTimeout(60);

      const afterGearObjects = await page.evaluate(() =>
        (window as unknown as {
          __PRESSMAKE__: {
            getProjectionObjects: () => Array<{
              objectId: string;
              screenBounds?: { x: number; y: number; w: number; h: number };
              props?: Record<string, unknown>;
            }>;
          };
        }).__PRESSMAKE__.getProjectionObjects(),
      );
      const afterGearA = afterGearObjects.find((o) => o.objectId === "gear-a");
      const afterGearB = afterGearObjects.find((o) => o.objectId === "gear-b");
      expect(afterGearA!.screenBounds!.w).toBeGreaterThan(beforeGearA!.screenBounds!.w * 1.15);
      expect(Math.abs(afterGearB!.screenBounds!.w - beforeGearB!.screenBounds!.w)).toBeLessThan(0.01);
      expect(afterGearB!.props?.color).toBe(beforeGearB!.props?.color);

      const afterGearPng = await page.screenshot({ type: "png" });
      expect(computePngDiffRatio(beforeEditPng, afterGearPng)).toBeGreaterThan(0.002);

      const camPatchRes = await page.evaluate(() =>
        (window as unknown as {
          __PRESSMAKE__: {
            applyObjectPatch: (
              id: string,
              patch: Record<string, unknown>,
              meta?: Record<string, unknown>,
            ) => { ok: boolean; appliedKeys: string[] };
          };
        }).__PRESSMAKE__.applyObjectPatch(
          "main-camera",
          { zoom: 1.35 },
          { documentRevision: 2, operationId: "op-live-camera", applyPolicy: "live" },
        ),
      );
      expect(camPatchRes.ok).toBe(true);
      expect(camPatchRes.appliedKeys).toEqual(["zoom"]);
      await page.waitForTimeout(60);
      const afterCamPng = await page.screenshot({ type: "png" });
      expect((await readSnap(page)).metrics.cameraZoom).toBeCloseTo(1.35, 2);
      expect(computePngDiffRatio(afterGearPng, afterCamPng)).toBeGreaterThan(0.02);
      liveEditChecked = true;
    }

    expect(blockedExternalRequests).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);

    return { firstFrameMs, firstInputMs, startScreenshot, liveEditChecked };
  } finally {
    await context.close().catch(() => {});
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Local Rule-Puzzle Pilot — Real Zero-Key StudioHost v1 Promotion & Dual-Viewport Chromium E2E", () => {
  it("promotes both puzzle-box and brass-clock offline to sealed v1, passes dual-viewport full loops, audio/mute, live edits, and persists params across reopen", async () => {
    const { StudioHost } = await loadStudioHostModule();
    const { Three3DEngineAdapter } = await loadThreeEngineModule();
    const runner = new PlaywrightPlaytestRunner();
    const adapter = new Three3DEngineAdapter();

    // Measure planning p50 / p95 over 25 offline calls (target p95 <= 25ms)
    const planHost = new StudioHost({ playtest: runner });
    const planLatenciesMs: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      const prompt = SCENARIOS[i % SCENARIOS.length]!.prompt;
      const t0 = performance.now();
      const res = planHost.planFastFirstPlayable({ prompt });
      planLatenciesMs.push(performance.now() - t0);
      expect(res.localPlayable?.eligible).toBe(true);
    }
    const sortedPlan = [...planLatenciesMs].sort((a, b) => a - b);
    const planP50 = sortedPlan[Math.floor(sortedPlan.length * 0.5)]!;
    const planP95 = sortedPlan[Math.min(sortedPlan.length - 1, Math.ceil(sortedPlan.length * 0.95) - 1)]!;
    expect(planP95).toBeLessThanOrEqual(25);

    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: [
        ...chromiumPlatformArgs(),
        ...chromiumRenderingArgs(true, process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1"),
      ],
    });

    const presetStartScreenshots: Buffer[] = [];
    try {
      for (const scenario of SCENARIOS) {
        const root = await mkdtemp(path.join(os.tmpdir(), `pm-r3a-e2e-${scenario.presetId}-`));
        tempDirs.push(root);
        const projectDir = path.join(root, scenario.presetId);
        const host = new StudioHost({ playtest: runner });

        try {
          const plan = host.planFastFirstPlayable({ prompt: scenario.prompt });
          expect(plan.localPlayable).toMatchObject({
            eligible: true,
            engineId: "three-3d",
            skeletonId: "clockwork-puzzle-pilot",
            presetId: scenario.presetId,
            title: scenario.expectedTitle,
          });

          const tCreate = performance.now();
          const created = await host.createProject({
            targetDir: projectDir,
            name: plan.localPlayable!.title,
            engineId: "three-3d",
            skeletonId: "clockwork-puzzle-pilot",
            initialPrompt: scenario.prompt,
            autoBootstrapV1: false,
          });
          const createMs = performance.now() - tCreate;
          expect(created.pointers.previewRev).toBeNull();
          expect(created.constraints?.creatorRequest).toBe(scenario.prompt);

          // Real zero-key build + real dual-viewport Chromium playtest + CAS/ledger seal to v1
          const tBootstrap = performance.now();
          const v1Res = await host.ensureV1Bootstrapped({
            projectId: created.project.projectId,
            projectSessionId: created.projectSessionId,
          });
          const bootstrapV1Ms = performance.now() - tBootstrap;

          const diag = JSON.stringify(
            {
              preset: scenario.presetId,
              committed: v1Res?.committed,
              errorMessage: v1Res?.errorMessage,
              revision: v1Res?.revision,
              promotable: v1Res?.evidence?.promotable,
              verificationLevel: v1Res?.evidence?.verificationLevel,
              pageErrors: v1Res?.evidence?.pageErrors,
              consoleErrors: v1Res?.evidence?.consoleErrors,
              failedAssertions: v1Res?.evidence?.assertions.filter((a) => !a.passed),
              quality: v1Res?.evidence?.qualityAssessment,
            },
            null,
            2,
          );

          expect(v1Res?.committed, diag).toBe(true);
          expect(v1Res?.revision?.revision, diag).toBe(1);
          expect(v1Res?.evidence, diag).toBeDefined();
          const evidence = v1Res!.evidence!;

          const baseProfile = adapter.playtestProfile(created.project);
          expect(baseProfile.requiresWebGL, diag).toBe(true);
          const effectiveProfile: PlaytestProfile = {
            ...baseProfile,
            ...(evidence.experienceProbe ? { experienceProbe: evidence.experienceProbe } : {}),
            ...(evidence.regressionProbes ? { regressionProbes: evidence.regressionProbes } : {}),
          };
          const gate = evaluatePromotionGate(evidence, effectiveProfile, {
            artifactDigestHex: v1Res!.revision!.artifactDigestHex,
            testSuiteVersion: runner.suiteVersion,
            seed: baseProfile.defaultSeed,
            startSceneId: baseProfile.defaultSceneId,
          });
          expect(gate, diag).toEqual({ promotable: true, reasons: [] });
          expect(evidence.promotable, diag).toBe(true);
          expect(evidence.verificationLevel, diag).toBe("gameplay_verified");
          expect(evidence.qualityAssessment?.tier, diag).toBe("deliverable");
          expect(evidence.pageErrors, diag).toEqual([]);
          expect(evidence.consoleErrors, diag).toEqual([]);
          expect(evidence.environments.map((e) => e.viewportId), diag).toEqual(["desktop", "mobile"]);
          expect(
            evidence.assertions.filter((a) => a.id === "representative_action_replayed" && a.passed),
            diag,
          ).toHaveLength(2);
          expect(
            evidence.assertions.filter((a) => a.id === "regression_probes_replayed" && a.passed),
            diag,
          ).toHaveLength(2);

          // Mount sealed v1 via real StudioHost preview server (never prebuilt sample!)
          const { preview: previewInfo, mountPreviewMs } = await verifyStageBridgeAndMute(browser, (frameAncestorsOrigin) =>
            host.startPreview({
              projectId: created.project.projectId,
              projectSessionId: created.projectSessionId,
              revision: 1,
              frameAncestorsOrigin,
            }),
          );

          // Real Chromium full loop on Desktop (keyboard/mouse) AND Mobile Portrait (touch taps)
          const desktopRun = await runFullPlaythroughOnViewport({
            browser,
            baseUrl: previewInfo.baseUrl,
            origin: previewInfo.origin,
            scenario,
            mode: "desktop",
          });
          expect(desktopRun.liveEditChecked).toBe(true);
          presetStartScreenshots.push(desktopRun.startScreenshot);

          const mobileRun = await runFullPlaythroughOnViewport({
            browser,
            baseUrl: previewInfo.baseUrl,
            origin: previewInfo.origin,
            scenario,
            mode: "mobile",
          });

          // Persist node edits via CreatorSession, cold-reopen same v1 offline, verify params + original prompt survive
          const creatorBefore = await host.getCreatorSessionState({
            projectId: created.project.projectId,
            projectSessionId: created.projectSessionId,
          });
          const editRes = await host.dispatchEditCommand({
            projectId: created.project.projectId,
            projectSessionId: created.projectSessionId,
            command: {
              operationId: `op-persist-${scenario.presetId}`,
              projectSessionEpoch: creatorBefore.projectSessionEpoch,
              expectedDocumentRevision: creatorBefore.documentRevision,
              target: { kind: "material", entityId: "gear-a" },
              patch: { color: "#1d4ed8", scale: 1.25 },
              applyPolicy: "live",
              source: "inspector",
            },
          });
          expect(editRes.result.status).toBe("accepted");

          await host.closeProject();
          const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
          expect(reopened.pointers.previewRev).toBe(1);
          expect(reopened.constraints?.creatorRequest).toBe(scenario.prompt);
          const creatorAfter = await host.getCreatorSessionState({
            projectId: reopened.project.projectId,
            projectSessionId: reopened.projectSessionId,
          });
          const persistedGearA = creatorAfter.documentView.entities.find((e) => e.entityId === "gear-a");
          expect(persistedGearA?.props.color).toBe("#1d4ed8");
          expect(persistedGearA?.props.scale).toBe(1.25);

          console.info(
            `[R3-A ${scenario.presetId}] planP50=${planP50.toFixed(2)}ms planP95=${planP95.toFixed(2)}ms create=${Math.round(createMs)}ms v1Bootstrap=${Math.round(bootstrapV1Ms)}ms mount=${Math.round(mountPreviewMs)}ms desktopFirstFrame=${Math.round(desktopRun.firstFrameMs)}ms desktopFirstInput=${Math.round(desktopRun.firstInputMs)}ms mobileFirstFrame=${Math.round(mobileRun.firstFrameMs)}ms mobileFirstInput=${Math.round(mobileRun.firstInputMs)}ms quality=${evidence.qualityAssessment?.tier ?? "n/a"}(${evidence.qualityAssessment?.score0to10 ?? "n/a"}/10)`,
          );
        } finally {
          await host.closeProject().catch(() => {});
        }
      }

      // The two presets MUST look visually distinct on the very first playing frame!
      expect(presetStartScreenshots).toHaveLength(2);
      expect(computePngDiffRatio(presetStartScreenshots[0]!, presetStartScreenshots[1]!)).toBeGreaterThan(0.08);
    } finally {
      await browser.close().catch(() => {});
    }
  }, 420_000);
});
