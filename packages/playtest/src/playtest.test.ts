import { runInNewContext } from "node:vm";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, type Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluatePromotionGate,
  formatPlaytestFailureDiagnosisZh,
  type BuiltArtifact,
  type PlaytestProfile,
} from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { assessExperienceResult, replayExperience } from "./experience-replay.js";
import { resolveChromiumBinary } from "./browser.js";
import { IN_PAGE_DRAIN_RECORDER_FN, inPageInstallRecorder, isClockMetricKey } from "./core-assertions.js";
import {
  PlaywrightPlaytestRunner,
  evaluateRestartCleanliness,
  evaluateSameTickDifferential,
  executeGameSelfTests,
  parseGameSelfTestsResult,
  postRestartRecordingEndTick,
  recoverGenericControlCoverage,
  missingRequiredMetrics,
  parseDrainedTrajectory,
  runMultiSeedSimulation,
  startSealedArtifactServer,
  verifyAdoptedAssetRendered,
} from "./index.js";

function makeMiniHtmlGame(opts: {
  includeHook: boolean;
  breakRestart?: boolean;
  restartMutatesSeed?: boolean;
  restartReturnsToMenu?: boolean;
  disconnectControls?: boolean;
  autoAccelerateAtTick?: number;
  speedUpAfterRestart?: boolean;
  omitBoostAndUpgrades?: boolean;
  omitUpgradeTicksRange?: [number, number];
  nullSnapshotTicksRange?: [number, number];
  emptyObjectTicksRange?: [number, number];
  disableStartButton?: boolean;
  externalBeacon?: boolean;
  externalWsPort?: number;
  workerExternalPort?: number;
  ignoreSeedZero?: boolean;
}): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <link rel="icon" href="data:," />
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; background: #163d52; color: #fff; font-family: sans-serif; }
    canvas { display: block; width: 100vw; height: 100vh; }
    #btn-start, #btn-hud-restart, #touch-boost, #touch-right { position: fixed; z-index: 10; padding: 12px 18px; }
    #btn-start { left: 20px; top: 20px; }
    #btn-hud-restart { right: 20px; top: 20px; }
    #touch-right { left: 20px; bottom: 20px; }
    #touch-boost { right: 20px; bottom: 20px; }
  </style>
</head>
<body>
  <canvas id="c" width="640" height="360"></canvas>
  <button id="btn-start"${opts.disableStartButton ? " disabled" : ""}>Start</button>
  <button id="btn-hud-restart" hidden>Restart</button>
  <button id="touch-right" hidden>Right</button>
  <button id="touch-boost" hidden>Boost</button>
  <script>
    ${opts.externalBeacon ? 'fetch("https://example.invalid/leak").catch(() => {});' : ""}
    ${opts.externalWsPort ? `try { new WebSocket("ws://127.0.0.1:${opts.externalWsPort}/"); } catch {}` : ""}
    ${
      opts.workerExternalPort
        ? `try { new Worker("/assets/worker.js"); } catch {} try { navigator.sendBeacon("http://127.0.0.1:${opts.workerExternalPort}/beacon", "x"); } catch {}`
        : ""
    }
    const qs = new URLSearchParams(window.location.search);
    const rawSeed = qs.get("seed");
    const initialSeed = ${
      opts.ignoreSeedZero
        ? 'Number.parseInt(rawSeed ?? "42", 10) || 42'
        : 'rawSeed !== null && /^-?\\d+$/.test(rawSeed) ? Number.parseInt(rawSeed, 10) : 42'
    };
    const requestedScene = qs.get("scene");
    if (requestedScene !== null && requestedScene !== "cove-main") {
      throw new Error("Unknown scene: " + requestedScene);
    }

    const state = {
      phase: "menu",
      tick: 0,
      seed: initialSeed,
      sceneId: "cove-main",
      score: 0,
      hull: 3,
      maxHull: 3,
      ringsPassed: 0,
      upgradeCount: 0,
      boostCharge: 1,
      playerX: 200,
      playerY: 400,
      recentEvents: [],
    };
    const input = { right: false, boost: false };
    const btnStart = document.getElementById("btn-start");
    const btnRestart = document.getElementById("btn-hud-restart");
    const btnRight = document.getElementById("touch-right");
    const btnBoost = document.getElementById("touch-boost");

    btnStart.addEventListener("click", () => {
      state.phase = "playing";
      btnStart.hidden = true;
      btnRestart.hidden = false;
      btnRight.hidden = false;
      btnBoost.hidden = false;
    });

    let restartCount = 0;
    btnRestart.addEventListener("click", () => {
      restartCount += 1;
      ${
        opts.breakRestart
          ? "state.phase = 'playing';"
          : `state.phase = ${opts.restartReturnsToMenu ? "'menu'" : "'playing'"}; state.tick = 0; state.score = 0; state.hull = 3; state.ringsPassed = 0; state.upgradeCount = 0; state.boostCharge = 1; state.playerX = 200; state.playerY = 400; state.recentEvents = ['game_restart']; ${opts.restartMutatesSeed ? "state.seed = state.seed + 1;" : ""} ${opts.restartReturnsToMenu ? "btnStart.hidden = false; btnRestart.hidden = true;" : ""}`
      }
    });

    ${
      opts.disconnectControls
        ? "// Disconnected keyboard & touch controls!"
        : `
    window.addEventListener("keydown", (e) => {
      if (e.code === "ArrowRight") { e.preventDefault(); input.right = true; }
      if (e.code === "Space") { e.preventDefault(); input.boost = true; }
    });
    window.addEventListener("keyup", (e) => {
      if (e.code === "ArrowRight") input.right = false;
      if (e.code === "Space") input.boost = false;
    });
    btnRight.addEventListener("pointerdown", (e) => { e.preventDefault(); input.right = true; });
    btnRight.addEventListener("pointerup", (e) => { e.preventDefault(); input.right = false; });
    btnBoost.addEventListener("pointerdown", (e) => { e.preventDefault(); input.boost = true; });
    btnBoost.addEventListener("pointerup", (e) => { e.preventDefault(); input.boost = false; });
    `
    }

    function loop() {
      if (state.phase === "playing") {
        state.tick += 1;
        let speedY = ${opts.autoAccelerateAtTick ? `state.tick >= ${opts.autoAccelerateAtTick} ? 9.5 : 2.5` : "2.5"};
        ${opts.speedUpAfterRestart ? "if (restartCount > 0) speedY += 4.5;" : ""}
        if (input.boost && state.boostCharge >= 0.45) {
          state.boostCharge = Math.max(0, state.boostCharge - 0.55);
          state.recentEvents.push("boost");
          speedY = 5.5;
        }
        state.playerY -= speedY;
        if (input.right) state.playerX += 3.2;
        if (state.tick >= 20) state.score = 100;
      }
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);

    ${
      opts.includeHook
        ? `window.__PRESSMAKE__ = {
            schemaVersion: 1,
            getSnapshot() {
              ${
                opts.nullSnapshotTicksRange
                  ? `if (state.phase === "playing" && state.tick >= ${opts.nullSnapshotTicksRange[0]} && state.tick <= ${opts.nullSnapshotTicksRange[1]}) return null;`
                  : ""
              }
              ${
                opts.emptyObjectTicksRange
                  ? `if (state.phase === "playing" && state.tick >= ${opts.emptyObjectTicksRange[0]} && state.tick <= ${opts.emptyObjectTicksRange[1]}) return {};`
                  : ""
              }
              const metrics = {
                score: state.score,
                hull: state.hull,
                maxHull: state.maxHull,
                ringsPassed: state.ringsPassed,
                playerX: Math.round(state.playerX * 10) / 10,
                playerY: Math.round(state.playerY * 10) / 10,
                ${opts.omitBoostAndUpgrades ? "" : "boostCharge: Math.round(state.boostCharge * 100) / 100,"}
                ${
                  opts.omitBoostAndUpgrades
                    ? ""
                    : opts.omitUpgradeTicksRange
                      ? `...(state.tick >= ${opts.omitUpgradeTicksRange[0]} && state.tick <= ${opts.omitUpgradeTicksRange[1]} ? {} : { upgradeCount: state.upgradeCount }),`
                      : "upgradeCount: state.upgradeCount,"
                }
              };
              return {
                schemaVersion: 1,
                phase: state.phase,
                sceneId: state.sceneId,
                tick: state.tick,
                seed: state.seed,
                metrics,
                recentEvents: [...state.recentEvents],
                objects: [],
              };
            },
          };`
        : ""
    }
  </script>
</body>
</html>`;
}

async function buildArtifactFromHtml(
  dir: string,
  html: string,
  extraAssets?: Record<string, { content: string; contentType: string }>,
): Promise<BuiltArtifact> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "index.html"), html, "utf8");
  const files = [
    {
      path: "index.html",
      bytes: Buffer.byteLength(html, "utf8"),
      sha256Hex: sha256Hex(html),
      contentType: "text/html; charset=utf-8",
    },
  ];
  let totalBytes = files[0]!.bytes;
  if (extraAssets) {
    for (const [rel, spec] of Object.entries(extraAssets)) {
      const full = path.join(dir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, spec.content, "utf8");
      const bytes = Buffer.byteLength(spec.content, "utf8");
      totalBytes += bytes;
      files.push({
        path: rel,
        bytes,
        sha256Hex: sha256Hex(spec.content),
        contentType: spec.contentType,
      });
    }
  }
  const hashed = normalizeAndHashManifest({
    schemaVersion: 1,
    engineId: "phaser-2d",
    entry: "index.html",
    servingProfile: "standard-static",
    files,
    totalBytes,
  });
  return {
    manifest: hashed.canonicalManifest,
    artifactDigestHex: hashed.artifactDigestHex,
    artifactDigestLabel: hashed.artifactDigestLabel,
    outDir: dir,
    durationMs: 10,
    warnings: [],
  };
}

const DUAL_PROFILE: PlaytestProfile = {
  engineId: "phaser-2d",
  viewports: [
    { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
    { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
  ],
  bootTimeoutMs: 10_000,
  requiresWebGL: false,
  requiresPressMakeHook: true,
  allowSmokePromotion: false,
  mandatoryAssertions: [
    "boot_no_errors",
    "seed_and_scene_bound",
    "start_transitions_to_playing",
    "real_input_moves_player",
    "restart_resets_state_cleanly",
    "no_horizontal_overflow",
  ],
  defaultSeed: 0,
  defaultSceneId: "cove-main",
};

describe("@pressmake/playtest — exact same-tick differential, WS egress block, mandatory telemetry & structured UI failure", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-playtest-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("waits for a slow visual transition without repeating input and stops when it never arrives", async () => {
    const probe = { action: "Open", expected: "A page opens", metric: { name: "open", equals: true },
      desktop: [{ type: "tap" as const, at: { x: 0.5, y: 0.5 } }], mobile: [{ type: "tap" as const, at: { x: 0.5, y: 0.5 } }], settleMs: 150 };
    let elapsed = 0;
    let opensAt = 700;
    let nativeEvents = 0;
    const driver = {
      send: async () => { nativeEvents++; }, evaluate: async () => null,
      pause: async (ms: number) => { elapsed += ms; },
      readSnapshot: async () => ({ schemaVersion: 1 as const, phase: "playing" as const, seed: 42,
        sceneId: "main", tick: Math.floor(elapsed / 30), metrics: { open: elapsed >= opensAt }, objects: [], recentEvents: [] }),
    };
    const desktop = DUAL_PROFILE.viewports[0]!;
    await expect(replayExperience(probe, desktop, driver, [])).resolves.toContain("Observed open");
    expect(nativeEvents).toBe(2);
    elapsed = 0;
    opensAt = Infinity;
    await expect(replayExperience(probe, desktop, driver, [])).rejects.toThrow(/required a transition/);
    expect(elapsed).toBeLessThan(1200);
    expect(nativeEvents).toBe(4);
  });

  it("holds the same native touch at the final drag position and always releases it", async () => {
    const probe = {
      action: "Hold a virtual stick", expected: "Sustained driving", metric: { name: "moving", equals: true },
      desktop: [{ type: "key" as const, code: "KeyW" }],
      mobile: [{ type: "drag" as const, from: { x: 0.20, y: 0.82 }, to: { x: 0.20, y: 0.70 }, holdMs: 600 }],
    };
    const mobile = DUAL_PROFILE.viewports.find((view) => view.id === "mobile")!;
    const events: Array<{ type: string; points: unknown; elapsed: number }> = [];
    let elapsed = 0;
    let moving = false;
    let interrupted = false;
    const driver = {
      send: async (_method: string, params: { type: string; touchPoints?: unknown }) => {
        events.push({ type: params.type, points: params.touchPoints, elapsed });
      },
      evaluate: async () => null,
      pause: async (ms: number) => {
        if (ms === 600) {
          expect(events.at(-1)).toMatchObject({type: "touchMove", points: [{ id: 1 }] });
          if (interrupted) throw new Error("Gesture aborted while held");
          moving = true;
        }
        elapsed += ms;
      },
      readSnapshot: async () => ({ schemaVersion: 1 as const, phase: "playing" as const, seed: 42,
        sceneId: "main", tick: Math.floor(elapsed / 30), metrics: { moving }, objects: [], recentEvents: [] }),
    };
    await expect(replayExperience(probe, mobile, driver, [])).resolves.toContain("Observed moving");
    expect(events.map((event) => event.type)).toEqual(["touchStart", ...Array(8).fill("touchMove"), "touchEnd"]);
    expect(events.at(-1)?.elapsed).toBe(728);
    events.length = 0;
    elapsed = 0;
    moving = false;
    interrupted = true;
    await expect(replayExperience(probe, mobile, driver, [])).rejects.toThrow("Gesture aborted while held");
    expect(events.at(-1)).toMatchObject({ type: "touchEnd", points: [], elapsed: 128 });
  });

  it("replays a game-specific keyboard and touch gesture with a visible result from the same run", async () => {
    const fixture = makeMiniHtmlGame({ includeHook: true, disconnectControls: true }).replace("</body>", `<script>
      let opened = false, startX = 0;
      const paper = document.querySelector("canvas");
      paper.style.touchAction = "none";
      const render = () => {
        paper.style.background = opened ? "#ac4e30" : "#efe6cf";
        paper.getContext("2d").fillText(opened ? "Second page" : "First page", 60, 120);
      };
      render();
      addEventListener("keydown", e => { if (e.isTrusted && e.code === "KeyE") { opened = true; render(); } });
      paper.addEventListener("pointerdown", e => { startX = e.clientX; });
      paper.addEventListener("pointerup", e => { if (e.isTrusted && e.clientX > startX + 50) { opened = true; render(); } });
      document.querySelector("#btn-hud-restart").addEventListener("click", () => { opened = false; render(); });
      const snapshot = window.__PRESSMAKE__.getSnapshot;
      window.__PRESSMAKE__.getSnapshot = () => {
        const s = snapshot();
        return { ...s, metrics: { page: opened ? 2 : 1 } };
      };
    </script></body>`);
    const artifact = await buildArtifactFromHtml(path.join(tmpRoot, "page-turn"), fixture);
    const profile: PlaytestProfile = { ...DUAL_PROFILE, gameplayMode: "generic-interactive", experienceProbe: {
      action: "Turn a page", expected: "The second page appears", metric: { name: "page", equals: 2 },
      desktop: [{ type: "key", code: "KeyE" }],
      mobile: [{ type: "drag", from: { x: 0.3, y: 0.5 }, to: { x: 0.7, y: 0.5 } }],
    } };
    const runner = new PlaywrightPlaytestRunner();
    const evidence = await runner.run({ artifact, profile, seed: 0, startSceneId: "cove-main", evidenceOutputDir: path.join(tmpRoot, "proof") });
    expect(evidence.assertions.filter(a => !a.passed)).toEqual([]);
    expect(evidence.experienceProbe).toEqual(profile.experienceProbe);
    expect(evidence.assertions.filter(a => a.id === "representative_action_replayed" && a.passed)).toHaveLength(2);
    expect(evidence.contactSheetPaths.filter(p => p.endsWith("before-input.png"))).toHaveLength(2);
    const expected = { artifactDigestHex: artifact.artifactDigestHex, testSuiteVersion: runner.suiteVersion, seed: 0, startSceneId: "cove-main" };
    expect(evaluatePromotionGate(evidence, profile, expected).promotable).toBe(true);
    const missing = { ...evidence, assertions: evidence.assertions.filter(a => a.id !== "representative_action_replayed") };
    expect(evaluatePromotionGate(missing, profile, expected).promotable).toBe(false);
    expect(evaluatePromotionGate({ ...evidence, experienceProbe: { ...profile.experienceProbe!, expected: "unrelated" } }, profile, expected).promotable).toBe(false);
    const frame = evidence.contactSheetPaths.find(p => p.endsWith("desktop-before-input.png"))!;
    const idle = { points: [], violations: [] };
    const observation = { probe: profile.experienceProbe!, result: "Delivered", deliveryTick: 4,
      control: idle, active: idle, before: frame, after: frame };
    expect(await assessExperienceResult(observation)).toMatchObject({ passed: false, message: expect.stringMatching(/idle run/) });
    const { metric: _noMetric, ...visualOnly } = profile.experienceProbe!;
    expect(await assessExperienceResult({ ...observation, probe: visualOnly })).toMatchObject({
      passed: false, message: expect.stringMatching(/no comparable change/),
    });
  }, 45_000);

  it("recovers skipped generic control evidence through a fresh Chromium idle replay", async () => {
    const artifact = await buildArtifactFromHtml(path.join(tmpRoot, "coverage-fixture"), makeMiniHtmlGame({ includeHook: true }));
    const profile: PlaytestProfile = { ...DUAL_PROFILE, viewports: [DUAL_PROFILE.viewports[0]!],
      gameplayMode: "generic-interactive", experienceProbe: {
        action: "Boost", expected: "Boost charge falls", desktop: [{ type: "key", code: "Space", holdMs: 160 }],
        mobile: [{ type: "tap", at: { x: 0.6, y: 0.8 } }], settleMs: 100,
      } };
    const runner = new PlaywrightPlaytestRunner();
    const inspectable = runner as unknown as { openObservedPage(params: unknown): Promise<Page> };
    const open = inspectable.openObservedPage.bind(runner);
    let pages = 0;
    const hook = vi.spyOn(inspectable, "openObservedPage").mockImplementation(async params => {
      const page = await open(params);
      if (++pages === 1) {
        // Drop control observations at the instrumentation seam, not in the game. Real browser
        // input and game state remain untouched, and the fresh context must sample them itself.
        const originalEvaluate = page.evaluate.bind(page);
        page.evaluate = (async (script: string, argument?: unknown) => {
          const value = await originalEvaluate(script, argument);
          if (script !== IN_PAGE_DRAIN_RECORDER_FN) return value;
          const result = value as { samples: unknown[]; errors: unknown[] };
          return { ...result, samples: result.samples.slice(0, 1) };
        }) as Page["evaluate"];
      }
      if (pages === 2) {
        const screenshot = page.screenshot.bind(page);
        page.screenshot = async options => {
          if (String(options?.path).endsWith("before-input.png")) await page.waitForTimeout(200);
          return screenshot(options);
        };
      }
      return page;
    });
    try {
      const evidence = await runner.run({ artifact, profile, seed: 42, startSceneId: "cove-main",
        evidenceOutputDir: path.join(tmpRoot, "coverage-proof") });
      const inputCheck = evidence.assertions.find(a => a.id === "real_input_moves_player");
      expect(inputCheck).toMatchObject({ passed: true, message: expect.stringMatching(/independent idle replay/) });
      expect(pages).toBe(3);
    } finally {
      hook.mockRestore();
    }
  }, 25_000);

  it.each([
    { mode: "working", movement: true, restart: true },
    { mode: "disconnected", movement: false, restart: true },
    { mode: "leaked-inventory", movement: true, restart: false },
  ])("sandbox pointer gate measures real desktop/touch input and clean reset ($mode)", async ({ mode, movement, restart }) => {
    const fixture = makeMiniHtmlGame({ includeHook: true, disconnectControls: true }).replace("</body>", `<script>
      let tokens = 0, started = performance.now();
      const canvas = document.querySelector("canvas");
      canvas.style.touchAction = "none";
      canvas.addEventListener("pointerdown", event => {
        if (event.isTrusted && state.phase === "playing" && ${mode !== "disconnected"}) tokens++;
      });
      // The fixture intentionally keeps the secondary action buttons visible.
      // Only a gesture delivered to the canvas can change the sandbox state.
      btnStart.addEventListener("click", () => { started = performance.now(); });
      btnRestart.addEventListener("click", () => {
        if (${mode !== "leaked-inventory"}) tokens = 0;
        started = performance.now();
      });
      const snapshot = window.__PRESSMAKE__.getSnapshot;
      window.__PRESSMAKE__.getSnapshot = () => {
        const s = snapshot();
        return { ...s, metrics: { tokens, elapsedMs: performance.now() - started, ambientProgress: s.tick } };
      };
    </script></body>`);
    const artifact = await buildArtifactFromHtml(path.join(tmpRoot, "sandbox"), fixture);
    const profile: PlaytestProfile = { ...DUAL_PROFILE, gameplayMode: "sandbox-pointer" };
    const runner = new PlaywrightPlaytestRunner();
    const evidence = await runner.run({ artifact, profile, seed: 0, startSceneId: "cove-main", evidenceOutputDir: path.join(tmpRoot, "proof") });
    expect(evidence.pageErrors).toEqual([]);
    const inputChecks = evidence.assertions.filter(a => a.id === "real_input_moves_player");
    const restartChecks = evidence.assertions.filter(a => a.id === "restart_resets_state_cleanly");
    expect(inputChecks.map(a => a.passed), JSON.stringify(inputChecks)).toEqual([movement, movement]);
    expect(restartChecks.map(a => a.passed), JSON.stringify(restartChecks)).toEqual([restart, restart]);
    expect(evidence.promotable).toBe(movement && restart);
    const { traceSteps } = JSON.parse(await readFile(path.join(tmpRoot, "proof", "trace.json"), "utf8"));
    expect(traceSteps.find((visit: { viewportId: string }) => visit.viewportId === "mobile")?.steps).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: "pointer_drag" })]),
    );
  }, 45_000);

  it("runs the desktop preview guard before game script despite comments, doctype, and decoy text", async () => {
    const guard = '<script src="/__pm_preview_guard.js"></script>';
    const check = '<script>window.guardRan = Object.getOwnPropertyDescriptor(window, "RTCPeerConnection")?.configurable === false;</script>';
    const fixtures = [
      {
        before: "<!-- <head> --><html><head>",
        after: `${check}</head><body>OK</body></html>`,
      },
      {
        before: '<!-- <head> --><!DOCTYPE html><!-- <head> --><HTML data-note="<head>"><HEAD data-note=">">',
        after: `${check}</HEAD><body>decoy /__pm_preview_guard.js</body></HTML>`,
      },
      {
        before: "",
        after: `<!doctype html><!-- <head> --><html><body>${check}decoy /__pm_preview_guard.js</body></html>`,
      },
    ];
    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage();
      for (const [i, { before, after }] of fixtures.entries()) {
        const artifact = await buildArtifactFromHtml(path.join(tmpRoot, `guard-${i}`), before + after);
        const server = await startSealedArtifactServer(artifact, {
          mode: "desktop-preview",
          frameAncestorsOrigin: "pressmake://workbench",
        });
        try {
          const response = await page.goto(`${server.baseUrl}/`);
          expect(await response?.text()).toBe(before + guard + after);
          expect(await page.evaluate("window.guardRan")).toBe(true);
        } finally {
          await server.close();
        }
      }
    } finally {
      await browser.close();
    }
  });

  it("passes dual-viewport same-tick differential + native touch + seed=0 and writes PNG frames", async () => {
    const artifact = await buildArtifactFromHtml(
      path.join(tmpRoot, "art-good"),
      makeMiniHtmlGame({ includeHook: true }),
    );

    const runner = new PlaywrightPlaytestRunner();
    const evidence = await runner.run({
      artifact,
      profile: DUAL_PROFILE,
      seed: 0,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-good"),
    });

    expect(evidence.pageErrors).toEqual([]);
    expect(evidence.consoleErrors).toEqual([]);
    expect(evidence.assertions.filter((a) => !a.passed)).toEqual([]);
    expect(evidence.promotable).toBe(true);
    expect(evidence.verificationLevel).toBe("gameplay_verified");
    expect(evidence.gameplayMode).toBe("action");
    expect(evidence.environments).toHaveLength(2);
    expect(evidence.contactSheetPaths.length).toBe(8);
    for (const framePath of evidence.contactSheetPaths) {
      expect((await stat(framePath)).size).toBeGreaterThan(100);
    }

    const gate = evaluatePromotionGate(evidence, DUAL_PROFILE, {
      artifactDigestHex: artifact.artifactDigestHex,
      testSuiteVersion: runner.suiteVersion,
      seed: 0,
      startSceneId: "cove-main",
    });
    expect(gate).toEqual({ promotable: true, reasons: [] });
  }, 45_000);

  it("catches fixed-tick auto-acceleration without controls, missing boost/upgrade metrics, external WebSocket handshake, and disabled Start button", async () => {
    const runner = new PlaywrightPlaytestRunner();

    // Fault 1 (P0-2): Disconnected controls WITH fixed-tick auto-acceleration at tick 18 MUST STILL FAIL!
    const autoAccelArt = await buildArtifactFromHtml(
      path.join(tmpRoot, "art-auto-accel"),
      makeMiniHtmlGame({ includeHook: true, disconnectControls: true, autoAccelerateAtTick: 18 }),
    );
    const autoAccelEv = await runner.run({
      artifact: autoAccelArt,
      profile: DUAL_PROFILE,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-auto-accel"),
    });
    expect(autoAccelEv.promotable).toBe(false);
    expect(
      autoAccelEv.assertions.filter((a) => a.id === "real_input_moves_player" && !a.passed),
    ).toHaveLength(2);

    // Fault 2 (P0-2): Missing boostCharge/upgradeCount fails telemetry assertions!
    const omitMetricsArt = await buildArtifactFromHtml(
      path.join(tmpRoot, "art-omit-metrics"),
      makeMiniHtmlGame({ includeHook: true, omitBoostAndUpgrades: true }),
    );
    const omitMetricsEv = await runner.run({
      artifact: omitMetricsArt,
      profile: DUAL_PROFILE,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-omit-metrics"),
    });
    expect(omitMetricsEv.promotable).toBe(false);
    expect(
      omitMetricsEv.assertions.some((a) => a.id === "restart_resets_state_cleanly" && !a.passed),
    ).toBe(true);

    // Fault 3 (P0-4): External WebSocket listener on another port MUST receive ZERO handshakes!
    let wsUpgradesReceived = 0;
    const wsTrap = createServer();
    wsTrap.on("upgrade", () => {
      wsUpgradesReceived++;
    });
    await new Promise<void>((r) => wsTrap.listen(0, "127.0.0.1", () => r()));
    const trapAddr = wsTrap.address();
    const trapPort = typeof trapAddr === "object" && trapAddr ? trapAddr.port : 0;
    try {
      const wsArt = await buildArtifactFromHtml(
        path.join(tmpRoot, "art-ws-egress"),
        makeMiniHtmlGame({ includeHook: true, externalWsPort: trapPort }),
      );
      const wsEv = await runner.run({
        artifact: wsArt,
        profile: DUAL_PROFILE,
        seed: 42,
        startSceneId: "cove-main",
        evidenceOutputDir: path.join(tmpRoot, "ev-ws-egress"),
      });
      expect(wsUpgradesReceived).toBe(0);
      expect(wsEv.promotable).toBe(false);
    } finally {
      await new Promise<void>((r) => wsTrap.close(() => r()));
    }

    // Fault 4 (P2-1): Disabled #btn-start returns structured failed PlaytestEvidence (NOT uncaught TimeoutError!)
    const disabledBtnArt = await buildArtifactFromHtml(
      path.join(tmpRoot, "art-disabled-start"),
      makeMiniHtmlGame({ includeHook: true, disableStartButton: true }),
    );
    const disabledEv = await runner.run({
      artifact: disabledBtnArt,
      profile: DUAL_PROFILE,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-disabled-start"),
    });
    expect(disabledEv.promotable).toBe(false);
    expect(disabledEv.verificationLevel).toBe("failed");
    expect(
      disabledEv.assertions.filter((a) => a.id === "start_transitions_to_playing" && !a.passed),
    ).toHaveLength(2);

    // Fault 5 (P0-1): Disconnected controls with faster auto-cruise AFTER Restart MUST STILL FAIL!
    const restartSpeedArt = await buildArtifactFromHtml(
      path.join(tmpRoot, "art-restart-speed"),
      makeMiniHtmlGame({ includeHook: true, disconnectControls: true, speedUpAfterRestart: true }),
    );
    const restartSpeedEv = await runner.run({
      artifact: restartSpeedArt,
      profile: DUAL_PROFILE,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-restart-speed"),
    });
    expect(restartSpeedEv.promotable).toBe(false);
    expect(
      restartSpeedEv.assertions.filter((a) => a.id === "real_input_moves_player" && !a.passed),
    ).toHaveLength(2);

    // Fault 6 (P1-2): Intermittent missing `upgradeCount` ONLY on ticks 12..16 MUST NOT be silently dropped!
    const intermittentArt = await buildArtifactFromHtml(
      path.join(tmpRoot, "art-intermittent-metrics"),
      makeMiniHtmlGame({ includeHook: true, omitUpgradeTicksRange: [12, 16] }),
    );
    const intermittentEv = await runner.run({
      artifact: intermittentArt,
      profile: DUAL_PROFILE,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-intermittent-metrics"),
    });
    expect(intermittentEv.promotable).toBe(false);
    expect(
      intermittentEv.assertions.filter((a) => a.id === "real_input_moves_player" && !a.passed),
    ).toHaveLength(2);

    // Fault 7 (P0-4): Dedicated Worker external fetch/WS + sendBeacon blocked AND JS asset serves strict CSP!
    let trapHttpHits = 0;
    let trapWsUpgrades = 0;
    const egressTrap = createServer((_req, res) => {
      trapHttpHits++;
      res.writeHead(200);
      res.end("leaked");
    });
    egressTrap.on("upgrade", () => {
      trapWsUpgrades++;
    });
    await new Promise<void>((r) => egressTrap.listen(0, "127.0.0.1", () => r()));
    const egressAddr = egressTrap.address();
    const egressPort = typeof egressAddr === "object" && egressAddr ? egressAddr.port : 0;
    try {
      const workerCode = `
        try { fetch("http://127.0.0.1:${egressPort}/worker-fetch").catch(() => {}); } catch {}
        try { new WebSocket("ws://127.0.0.1:${egressPort}/worker-ws"); } catch {}
      `;
      const workerArt = await buildArtifactFromHtml(
        path.join(tmpRoot, "art-worker-egress"),
        makeMiniHtmlGame({ includeHook: true, workerExternalPort: egressPort }),
        {
          "assets/worker.js": {
            content: workerCode,
            contentType: "application/javascript; charset=utf-8",
          },
        },
      );
      // Verify server sends CSP on JS worker script responses too (NOT HTML-only!)
      const srv = await startSealedArtifactServer(workerArt);
      try {
        const jsResp = await fetch(`${srv.baseUrl}/assets/worker.js`);
        expect(jsResp.status).toBe(200);
        expect(jsResp.headers.get("content-security-policy")).toContain("connect-src 'self'");
        expect(jsResp.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      } finally {
        await srv.close();
      }

      // Stage 1.5 M0: Verify `desktop-preview` mode opens frame-ancestors ONLY for exact entry HTML origin!
      await expect(
        startSealedArtifactServer(workerArt, {
          mode: "desktop-preview",
          frameAncestorsOrigin: "*",
        }),
      ).rejects.toThrow(/Invalid or wildcard/);
      const previewSrv = await startSealedArtifactServer(workerArt, {
        mode: "desktop-preview",
        frameAncestorsOrigin: "pressmake://workbench",
      });
      try {
        const htmlResp = await fetch(`${previewSrv.baseUrl}/`);
        expect(htmlResp.status).toBe(200);
        expect(htmlResp.headers.get("content-security-policy")).toContain(
          "frame-ancestors pressmake://workbench",
        );
        expect(htmlResp.headers.get("content-security-policy")).toContain("connect-src 'self'");

        const subJsResp = await fetch(`${previewSrv.baseUrl}/assets/worker.js`);
        expect(subJsResp.status).toBe(200);
        expect(subJsResp.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      } finally {
        await previewSrv.close();
      }

      const workerEv = await runner.run({
        artifact: workerArt,
        profile: DUAL_PROFILE,
        seed: 42,
        startSceneId: "cove-main",
        evidenceOutputDir: path.join(tmpRoot, "ev-worker-egress"),
      });
      expect(trapHttpHits).toBe(0);
      expect(trapWsUpgrades).toBe(0);
      expect(workerEv.promotable).toBe(false);
    } finally {
      await new Promise<void>((r) => egressTrap.close(() => r()));
    }

    // Fault 8 (P0-1): Restart mutating seed (42 -> 43) MUST FAIL restart_resets_state_cleanly on both viewports!
    const seedDriftArt = await buildArtifactFromHtml(
      path.join(tmpRoot, "art-seed-drift"),
      makeMiniHtmlGame({ includeHook: true, restartMutatesSeed: true }),
    );
    const seedDriftEv = await runner.run({
      artifact: seedDriftArt,
      profile: DUAL_PROFILE,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-seed-drift"),
    });
    expect(seedDriftEv.promotable).toBe(false);
    expect(
      seedDriftEv.assertions.filter((a) => a.id === "restart_resets_state_cleanly" && !a.passed),
    ).toHaveLength(2);

    // Fault 9 (P0-1): Restart returning to menu WITH leaked speed after re-Start MUST STILL BE CAUGHT!
    const menuRestartLeakArt = await buildArtifactFromHtml(
      path.join(tmpRoot, "art-menu-restart-leak"),
      makeMiniHtmlGame({ includeHook: true, restartReturnsToMenu: true, speedUpAfterRestart: true }),
    );
    const menuRestartLeakEv = await runner.run({
      artifact: menuRestartLeakArt,
      profile: DUAL_PROFILE,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-menu-restart-leak"),
    });
    expect(menuRestartLeakEv.promotable).toBe(false);
    expect(
      menuRestartLeakEv.assertions.filter((a) => a.id === "restart_resets_state_cleanly" && !a.passed),
    ).toHaveLength(2);

    // Fault 10 (P1-2): Whole-frame getSnapshot() === null on ticks 12..16 MUST NOT be silently skipped!
    const nullFrameArt = await buildArtifactFromHtml(
      path.join(tmpRoot, "art-null-frames"),
      makeMiniHtmlGame({ includeHook: true, nullSnapshotTicksRange: [12, 16] }),
    );
    const nullFrameEv = await runner.run({
      artifact: nullFrameArt,
      profile: DUAL_PROFILE,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-null-frames"),
    });
    expect(nullFrameEv.promotable).toBe(false);

    // Fault 11 (P1-6): verifyAdoptedAssetRendered rejects missing target screenBounds even if unrelated corner has matching RGB!
    const fakeDecoyHtml = `<!doctype html><html><body style="margin:0;background:#163d52">
      <div style="position:fixed;top:0;right:0;width:120px;height:120px;background:rgb(224,92,66)"></div>
      <button id="btn-start">Start</button>
      <script>
        window.__PRESSMAKE__ = {
          schemaVersion: 1,
          getSnapshot() {
            return {
              schemaVersion: 1, phase: "playing", sceneId: "cove-main", tick: 5, seed: 42,
              metrics: { heroTextureLoaded: true, heroAssetHash: "${sha256Hex("x")}" },
              recentEvents: [], objects: [],
            };
          }
        };
      </script></body></html>`;
    const decoyArt = await buildArtifactFromHtml(path.join(tmpRoot, "art-decoy"), fakeDecoyHtml);
    const decoyCheck = await verifyAdoptedAssetRendered({
      artifact: decoyArt,
      assetRelPath: "assets/hero-boat.png",
      expectedSha256: sha256Hex("x"),
      expectedRgb: [224, 92, 66],
      targetObjectId: "hero-sailboat",
    });
    expect(decoyCheck.ok).toBe(false);
    expect(decoyCheck.error).toMatch(/screenBounds/);

    // Fault 11b (P1-6): Empty targetObjectId "" MUST also be rejected (NEVER falls back to full-screen scan!)
    const emptyTargetCheck = await verifyAdoptedAssetRendered({
      artifact: decoyArt,
      assetRelPath: "assets/hero-boat.png",
      expectedSha256: sha256Hex("x"),
      expectedRgb: [224, 92, 66],
      targetObjectId: "",
    });
    expect(emptyTargetCheck.ok).toBe(false);
    expect(emptyTargetCheck.error).toMatch(/non-empty/);

    // Fault 12 (P1-2): Returning empty `{}` (missing phase & tick) on ticks 12..16 MUST fail both viewports!
    const emptyObjArt = await buildArtifactFromHtml(
      path.join(tmpRoot, "art-empty-obj-frames"),
      makeMiniHtmlGame({ includeHook: true, emptyObjectTicksRange: [12, 16] }),
    );
    const emptyObjEv = await runner.run({
      artifact: emptyObjArt,
      profile: DUAL_PROFILE,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-empty-obj-frames"),
    });
    expect(emptyObjEv.promotable).toBe(false);
  }, 240_000);

  it("rejects non-deterministic cold-start initial offset in shared evaluateSameTickDifferential (P0-5)", async () => {
    const { evaluateSameTickDifferential } = await import("./core-assertions.js");
    const makeSnap = (tick: number, x: number, y: number) => ({
      schemaVersion: 1 as const,
      phase: "playing" as const,
      sceneId: "cove-main",
      tick,
      seed: 42,
      metrics: {
        score: 0,
        hull: 3,
        maxHull: 3,
        ringsPassed: 0,
        playerX: x,
        playerY: y,
        boostCharge: 1,
        upgradeCount: 0,
      },
      recentEvents: [],
      objects: [],
    });
    const mkPoint = (tick: number, x: number, y: number) => ({
      tick,
      x,
      y,
      boostCharge: 1,
      score: 0,
      recentEvents: [] as string[],
      snapshot: makeSnap(tick, x, y),
    });
    const delivery = (tick: number, recentEvents: string[] = []) => ({ tick, recentEvents });

    // Control starts at x=100; Input starts at x=116 (16px offset BEFORE input!) and input does nothing!
    const ctrl = {
      points: [mkPoint(1, 100, 100), mkPoint(10, 100, 150), mkPoint(15, 100, 180)],
      violations: [],
    };
    const input = {
      points: [mkPoint(1, 116, 100), mkPoint(10, 116, 150), mkPoint(15, 116, 180)],
      violations: [],
    };
    const res = evaluateSameTickDifferential(ctrl, input, makeSnap(1, 100, 100), makeSnap(1, 116, 100), delivery(1));
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/baseline state diverged before input/i);

    // Even with a tiny 2px start offset and zero input effect, relative displacement delta is 0 -> MUST FAIL!
    const inputTinyOffset = {
      points: [mkPoint(1, 102, 100), mkPoint(10, 102, 150), mkPoint(15, 102, 180)],
      violations: [],
    };
    const resTiny = evaluateSameTickDifferential(
      ctrl,
      inputTinyOffset,
      makeSnap(1, 100, 100),
      makeSnap(1, 102, 100),
      delivery(1),
    );
    expect(resTiny.ok).toBe(false);
    expect(resTiny.reason).toMatch(/zero divergence/i);

    // Tick-gap invariance: identical zero-input trajectories with start snapshots captured at
    // different ticks (e.g. ctrl tick=2 vs input tick=9 on slower CI) MUST still report zero divergence!
    const identicalPoints = [
      mkPoint(2, 200, 395),
      mkPoint(5, 200, 387.5),
      mkPoint(9, 200, 377.5),
      mkPoint(15, 200, 362.5),
      mkPoint(20, 200, 334.5),
      mkPoint(25, 200, 287),
    ];
    const resTickGapExact = evaluateSameTickDifferential(
      { points: identicalPoints, violations: [] },
      { points: identicalPoints, violations: [] },
      makeSnap(2, 200, 395),
      makeSnap(9, 200, 377.5),
      delivery(9),
    );
    expect(resTickGapExact.ok).toBe(false);
    expect(resTickGapExact.reason).toMatch(/zero divergence/i);

    // Same even when control trajectory skipped exact tick 9 (captured ticks 5 & 15)
    const resTickGapBracket = evaluateSameTickDifferential(
      { points: identicalPoints.filter((p) => p.tick !== 9), violations: [] },
      { points: identicalPoints, violations: [] },
      makeSnap(2, 200, 395),
      makeSnap(9, 200, 377.5),
      delivery(9),
    );
    expect(resTickGapBracket.ok).toBe(false);
    expect(resTickGapBracket.reason).toMatch(/zero divergence/i);

    // P0-5 Round 2 Repro 1a: Missing pre-input control anchor (`snapInputStart.tick=6` before first
    // control point at tick 8) with constant +16px Y offset & identical +5/tick velocity MUST be rejected!
    const ctrlMissingAnchor = {
      points: [mkPoint(8, 200, 140), mkPoint(12, 200, 160), mkPoint(16, 200, 180)],
      violations: [],
    };
    const inputConst16Offset = {
      points: [mkPoint(8, 200, 156), mkPoint(12, 200, 176), mkPoint(16, 200, 196)],
      violations: [],
    };
    const resMissingAnchor = evaluateSameTickDifferential(
      ctrlMissingAnchor,
      inputConst16Offset,
      makeSnap(8, 200, 140),
      makeSnap(6, 200, 146),
      delivery(6),
    );
    expect(resMissingAnchor.ok).toBe(false);
    expect(resMissingAnchor.reason).toMatch(/control anchor/i);

    // P0-5 Round 2 Repro 1b: Even when bracketed `[1..8]`, constant +16px Y offset with identical
    // +5/tick velocity (`105->140` vs `121->156`, `startDy=41 <= 44`) MUST be rejected by bracket check!
    const resBracket16Offset = evaluateSameTickDifferential(
      ctrlMissingAnchor,
      inputConst16Offset,
      makeSnap(1, 200, 105),
      makeSnap(6, 200, 146),
      delivery(6),
    );
    expect(resBracket16Offset.ok).toBe(false);
    expect(resBracket16Offset.reason).toMatch(/bounded control bracket/i);

    // P0-5 Round 2 Repro 2: Input starts at tick 12, divergence ONLY at pre-input ticks 8 & 9,
    // identical trajectories from tick 12 onward -> MUST be rejected!
    const ctrlPreInput = {
      points: [
        mkPoint(8, 200, 380),
        mkPoint(9, 200, 377.5),
        mkPoint(12, 200, 370),
        mkPoint(16, 200, 360),
        mkPoint(20, 200, 350),
      ],
      violations: [],
    };
    const inputPreInputDrift = {
      points: [
        mkPoint(8, 240, 380), // pre-input divergence before tick 12!
        mkPoint(9, 240, 377.5),
        mkPoint(12, 200, 370),
        mkPoint(16, 200, 360),
        mkPoint(20, 200, 350),
      ],
      violations: [],
    };
    const resPreInputDrift = evaluateSameTickDifferential(
      ctrlPreInput,
      inputPreInputDrift,
      makeSnap(12, 200, 370),
      makeSnap(12, 200, 370),
      delivery(12),
    );
    expect(resPreInputDrift.ok).toBe(false);
    expect(resPreInputDrift.reason).toMatch(/pre-input/i);

    // Even a pre-input event-only "boost" at tick 9 before input starts at tick 12 MUST NOT pass!
    const inputPreInputBoostEvent = {
      points: [
        { ...mkPoint(8, 200, 380), recentEvents: ["boost"] },
        { ...mkPoint(9, 200, 377.5), recentEvents: ["boost"] },
        mkPoint(12, 200, 370),
        mkPoint(16, 200, 360),
        mkPoint(20, 200, 350),
      ],
      violations: [],
    };
    const resPreInputBoostEvent = evaluateSameTickDifferential(
      ctrlPreInput,
      inputPreInputBoostEvent,
      makeSnap(12, 200, 370),
      makeSnap(12, 200, 370),
      delivery(12),
    );
    expect(resPreInputBoostEvent.ok).toBe(false);
    expect(resPreInputBoostEvent.reason).toMatch(/zero divergence/i);
    const start = makeSnap(8, 200, 380);
    const pts = [8, 9, 10, 11, 12, 13].map((tick) => mkPoint(tick, 200, 380));
    const lateControl = { points: pts, violations: [] };
    const lateDrift = {
      points: pts.map((pt) => pt.tick === 9 || pt.tick === 10 ? mkPoint(pt.tick, 240, 380) : pt),
      violations: [],
    };
    const beforeDeliveryDrift = evaluateSameTickDifferential(lateControl, lateDrift, start, start, delivery(11));
    expect(beforeDeliveryDrift.ok).toBe(false);
    expect(beforeDeliveryDrift.reason).toMatch(/pre-input tick 9/i);

    const withBoost = (introducedAt: number) => ({
      points: pts.map((pt) => pt.tick >= introducedAt ? { ...pt, recentEvents: ["boost"] } : pt),
      violations: [],
    });
    expect(evaluateSameTickDifferential(lateControl, withBoost(10), start, start, delivery(11, ["boost"])).ok)
      .toBe(false);
    expect(evaluateSameTickDifferential(lateControl, withBoost(12), start, start, delivery(11)).ok)
      .toBe(true);
    expect(evaluateSameTickDifferential(lateControl, withBoost(13), start, start, delivery(12)).ok)
      .toBe(false);
  });

  it("decodes a complete screenshot PNG and rejects a missing or truncated IEND", async () => {
    const { decodeStandardPngRgba } = await import("./core-assertions.js");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
      "base64",
    );
    expect(decodeStandardPngRgba(png)).toMatchObject({ width: 1, height: 1, channels: 4 });
    expect(() => decodeStandardPngRgba(png.subarray(0, -12))).toThrow(/IEND/i);
    expect(() => decodeStandardPngRgba(png.subarray(0, -1))).toThrow(/truncated/i);
  });

  it("rejects empty contactSheetPaths in finalizeGatedEvidence and blocks Service-Worker: script fetches at sealed server boundary", async () => {
    const { finalizeGatedEvidence } = await import("./core-assertions.js");
    const { startSealedArtifactServer } = await import("./server.js");
    const { normalizeAndHashManifest, sha256Hex } = await import("@pressmake/protocol/node");

    const profile: PlaytestProfile = {
      engineId: "phaser-2d",
      viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
      bootTimeoutMs: 10_000,
      requiresWebGL: false,
      requiresPressMakeHook: true,
      allowSmokePromotion: false,
      mandatoryAssertions: ["boot_no_errors"],
      defaultSeed: 42,
      defaultSceneId: "harbor",
    };

    const emptyFramesEv = finalizeGatedEvidence({
      evidenceId: "ev-empty-frames",
      artifactDigestHex: "a".repeat(64),
      suiteVersion: "1.0.0",
      profile,
      seed: 42,
      startSceneId: "harbor",
      environments: [
        {
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "canvas2d",
          renderMode: "software",
          webgl2Available: false,
          viewportId: "desktop",
          viewportWidth: 1280,
          viewportHeight: 720,
        },
      ],
      assertions: [
        {
          id: "boot_no_errors",
          viewportId: "desktop",
          name: "boot",
          mandatory: true,
          passed: true,
        },
      ],
      contactSheetPaths: [],
      tracePath: "trace.json",
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      allViewportsDetectedHook: true,
      durationMs: 100,
    });
    expect(emptyFramesEv.promotable).toBe(false);
    expect(emptyFramesEv.verificationLevel).toBe("failed");

    // Verify sealed server blocks ServiceWorker script fetches (`Service-Worker: script`) with HTTP 403!
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-sw-server-"));
    try {
      const htmlBuf = Buffer.from("<!doctype html><html><body>ok</body></html>", "utf8");
      const jsBuf = Buffer.from("self.addEventListener('fetch', () => {});", "utf8");
      await writeFile(path.join(tmpDir, "index.html"), htmlBuf);
      await writeFile(path.join(tmpDir, "sw.js"), jsBuf);
      const hashed = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          { path: "index.html", bytes: htmlBuf.byteLength, sha256Hex: sha256Hex(htmlBuf), contentType: "text/html; charset=utf-8" },
          { path: "sw.js", bytes: jsBuf.byteLength, sha256Hex: sha256Hex(jsBuf), contentType: "text/javascript; charset=utf-8" },
        ],
        totalBytes: htmlBuf.byteLength + jsBuf.byteLength,
      });
      const srv = await startSealedArtifactServer({
        manifest: hashed.canonicalManifest,
        artifactDigestHex: hashed.artifactDigestHex,
        artifactDigestLabel: hashed.artifactDigestLabel,
        outDir: tmpDir,
        durationMs: 1,
        warnings: [],
      });
      try {
        const normalRes = await fetch(`${srv.baseUrl}/sw.js`);
        expect(normalRes.status).toBe(200);
        const swRes = await fetch(`${srv.baseUrl}/sw.js`, {
          headers: { "Service-Worker": "script" },
        });
        expect(swRes.status).toBe(403);
        expect(srv.getBlockedEgress().some((m) => /ServiceWorker/i.test(m))).toBe(true);
        // Playtest mode MUST NOT expose `/__pm_bridge_nonce`
        const playtestNonceRes = await fetch(`${srv.baseUrl}/__pm_bridge_nonce`);
        expect(playtestNonceRes.status).toBe(404);
      } finally {
        await srv.close();
      }

      // Desktop preview mode with valid bridgeNonce MUST expose `/__pm_bridge_nonce` with no-store & zero CORS!
      const testNonce = "0123456789abcdef0123456789abcdef";
      const previewSrv = await startSealedArtifactServer(
        {
          manifest: hashed.canonicalManifest,
          artifactDigestHex: hashed.artifactDigestHex,
          artifactDigestLabel: hashed.artifactDigestLabel,
          outDir: tmpDir,
          durationMs: 1,
          warnings: [],
        },
        {
          mode: "desktop-preview",
          frameAncestorsOrigin: "pressmake://workbench",
          bridgeNonce: testNonce,
        },
      );
      try {
        const nonceRes = await fetch(`${previewSrv.baseUrl}/__pm_bridge_nonce`);
        expect(nonceRes.status).toBe(200);
        expect(nonceRes.headers.get("cache-control")).toBe("no-store");
        expect(nonceRes.headers.get("access-control-allow-origin")).toBeNull();
        expect(await nonceRes.json()).toEqual({
          protocolVersion: 1,
          nonce: testNonce,
          parentOrigin: "pressmake://workbench",
        });
      } finally {
        await previewSrv.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("P0-5 regression: emits wasm-unsafe-eval CSP for godot-4 and three-3d artifacts (not phaser-2d) and rejects empty-canvas Godot builds", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-godot-csp-"));
    try {
      const emptyCanvasHtml = "<!doctype html><html><body><canvas width='800' height='600'></canvas></body></html>";
      const htmlBuf = Buffer.from(emptyCanvasHtml, "utf8");
      await writeFile(path.join(tmpDir, "index.html"), htmlBuf);

      const makeArt = (engineId: string): BuiltArtifact => {
        const hashed = normalizeAndHashManifest({
          schemaVersion: 1,
          engineId,
          entry: "index.html",
          servingProfile: "standard-static",
          files: [
            { path: "index.html", bytes: htmlBuf.byteLength, sha256Hex: sha256Hex(htmlBuf), contentType: "text/html; charset=utf-8" },
          ],
          totalBytes: htmlBuf.byteLength,
        });
        return {
          manifest: hashed.canonicalManifest,
          artifactDigestHex: hashed.artifactDigestHex,
          artifactDigestLabel: hashed.artifactDigestLabel,
          outDir: tmpDir,
          durationMs: 1,
          warnings: [],
        };
      };

      const phaserSrv = await startSealedArtifactServer(makeArt("phaser-2d"));
      const threePlaytestSrv = await startSealedArtifactServer(makeArt("three-3d"));
      const threePreviewSrv = await startSealedArtifactServer(makeArt("three-3d"), {
        mode: "desktop-preview",
        frameAncestorsOrigin: "pressmake://workbench",
      });
      const godotPlaytestSrv = await startSealedArtifactServer(makeArt("godot-4"));
      const godotPreviewSrv = await startSealedArtifactServer(makeArt("godot-4"), {
        mode: "desktop-preview",
        frameAncestorsOrigin: "pressmake://workbench",
      });
      try {
        const phaserCsp = (await fetch(`${phaserSrv.baseUrl}/index.html`)).headers.get("content-security-policy") ?? "";
        const threePtCsp = (await fetch(`${threePlaytestSrv.baseUrl}/index.html`)).headers.get("content-security-policy") ?? "";
        const threePvCsp = (await fetch(`${threePreviewSrv.baseUrl}/index.html`)).headers.get("content-security-policy") ?? "";
        const godotPtCsp = (await fetch(`${godotPlaytestSrv.baseUrl}/index.html`)).headers.get("content-security-policy") ?? "";
        const godotPvCsp = (await fetch(`${godotPreviewSrv.baseUrl}/index.html`)).headers.get("content-security-policy") ?? "";
        expect(phaserCsp).not.toContain("wasm-unsafe-eval");
        expect(phaserCsp).not.toContain("unsafe-eval");
        expect(threePtCsp).toContain("'wasm-unsafe-eval'");
        expect(threePtCsp).not.toContain("'unsafe-eval'");
        expect(threePvCsp).toContain("'wasm-unsafe-eval'");
        expect(threePvCsp).not.toContain("'unsafe-eval'");
        expect(godotPtCsp).toContain("'wasm-unsafe-eval'");
        expect(godotPtCsp).not.toContain("'unsafe-eval'");
        expect(godotPvCsp).toContain("'wasm-unsafe-eval'");
        expect(godotPvCsp).not.toContain("'unsafe-eval'");
      } finally {
        await phaserSrv.close();
        await threePlaytestSrv.close();
        await threePreviewSrv.close();
        await godotPlaytestSrv.close();
        await godotPreviewSrv.close();
      }

      // Empty <canvas> Godot build MUST be rejected by strict Godot Playtest profile!
      const strictGodotProfile: PlaytestProfile = {
        engineId: "godot-4",
        viewports: [
          { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
          { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
        ],
        bootTimeoutMs: 10_000,
        requiresWebGL: false,
        requiresPressMakeHook: true,
        allowSmokePromotion: false,
        mandatoryAssertions: [
          "boot_no_errors",
          "seed_and_scene_bound",
          "start_transitions_to_playing",
          "real_input_moves_player",
          "restart_resets_state_cleanly",
          "no_horizontal_overflow",
        ],
        defaultSeed: 42,
        defaultSceneId: "lantern-main",
      };
      const godotArt = makeArt("godot-4");
      const runner = new PlaywrightPlaytestRunner();
      const ev = await runner.run({
        artifact: godotArt,
        profile: strictGodotProfile,
        seed: 42,
        startSceneId: "lantern-main",
        evidenceOutputDir: path.join(tmpDir, "ev-out"),
      });
      const gate = evaluatePromotionGate(ev, strictGodotProfile, {
        artifactDigestHex: godotArt.artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: 42,
        startSceneId: "lantern-main",
      });
      expect(gate.promotable).toBe(false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 45_000);

  it("exercises generic mobile touch controls and canvas touch-drag when #touch-boost/#touch-right are absent", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-mobile-generic-"));
    try {
      const html = `<!doctype html><html><body style="margin:0;overflow:hidden;background:#102030;">
        <canvas id="c" width="360" height="600" style="display:block;width:100vw;height:100vh;"></canvas>
        <button id="btn-start" style="position:fixed;top:40%;left:35%;width:120px;height:44px;z-index:10;">Start</button>
        <button id="btn-hud-restart" hidden style="position:fixed;top:12px;right:12px;width:90px;height:36px;z-index:10;">Restart</button>
        <div class="mobile-controls" style="position:fixed;bottom:24px;left:16px;z-index:10;">
          <div class="touch-pad">
            <button type="button" class="touch-btn right" style="width:64px;height:64px;">→</button>
          </div>
        </div>
        <script>
          const params = new URLSearchParams(location.search);
          const seed = Number(params.get("seed") || 42);
          const sceneId = params.get("scene") || "main";
          const ctx = document.getElementById("c").getContext("2d");
          const state = { phase: "menu", tick: 0, score: 0, hull: 3, maxHull: 3, ringsPassed: 0, upgradeCount: 0, boostCharge: 1, playerX: 180, playerY: 300, recentEvents: [] };
          let moveRight = false;
          const btnStart = document.getElementById("btn-start");
          const btnRestart = document.getElementById("btn-hud-restart");
          const mobileControls = document.querySelector(".mobile-controls");
          const btnPadRight = document.querySelector(".touch-btn.right");
          const hasTouchCap = (navigator.maxTouchPoints || 0) > 0 || (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches);
          if (mobileControls && !hasTouchCap) mobileControls.hidden = true;
          btnStart.addEventListener("click", () => { state.phase = "playing"; btnStart.hidden = true; btnRestart.hidden = false; });
          btnRestart.addEventListener("click", () => {
            state.phase = "playing"; state.tick = 0; state.score = 0; state.hull = 3; state.ringsPassed = 0;
            state.upgradeCount = 0; state.boostCharge = 1; state.playerX = 180; state.playerY = 300;
            state.recentEvents = ["game_restart"]; moveRight = false;
          });
          window.addEventListener("keydown", (e) => { if (e.code === "ArrowRight") moveRight = true; });
          window.addEventListener("keyup", (e) => { if (e.code === "ArrowRight") moveRight = false; });
          btnPadRight.addEventListener("touchstart", () => { moveRight = true; }, { passive: true });
          btnPadRight.addEventListener("touchend", () => { moveRight = false; }, { passive: true });
          function loop() {
            if (state.phase === "playing") {
              state.tick += 1;
              if (moveRight) state.playerX += 3.5;
              if (state.tick >= 20) state.score = 10;
            }
            ctx.fillStyle = "#102030"; ctx.fillRect(0, 0, 360, 600);
            ctx.fillStyle = "#ffd93d"; ctx.fillRect(state.playerX, state.playerY, 24, 24);
            requestAnimationFrame(loop);
          }
          requestAnimationFrame(loop);
          window.__PRESSMAKE__ = {
            schemaVersion: 1,
            getSnapshot() {
              return {
                schemaVersion: 1, phase: state.phase, tick: state.tick, seed, sceneId,
                metrics: {
                  score: state.score, hull: state.hull, maxHull: state.maxHull,
                  ringsPassed: state.ringsPassed, upgradeCount: state.upgradeCount,
                  boostCharge: state.boostCharge, playerX: state.playerX, playerY: state.playerY,
                },
                recentEvents: [...state.recentEvents],
                objects: [],
              };
            },
          };
        </script></body></html>`;
      const distDir = path.join(tmpDir, "dist");
      await mkdir(distDir, { recursive: true });
      const htmlBuf = Buffer.from(html, "utf8");
      await writeFile(path.join(distDir, "index.html"), htmlBuf);
      const hashed = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "three-3d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes: htmlBuf.byteLength,
            sha256Hex: sha256Hex(htmlBuf),
            contentType: "text/html; charset=utf-8",
          },
        ],
        totalBytes: htmlBuf.byteLength,
      });
      const art: BuiltArtifact = {
        manifest: hashed.canonicalManifest,
        artifactDigestHex: hashed.artifactDigestHex,
        artifactDigestLabel: hashed.artifactDigestLabel,
        outDir: distDir,
        durationMs: 5,
        warnings: [],
      };
      const profile: PlaytestProfile = {
        engineId: "three-3d",
        viewports: [
          { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
          { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
        ],
        bootTimeoutMs: 12_000,
        requiresWebGL: false,
        requiresPressMakeHook: true,
        allowSmokePromotion: false,
        mandatoryAssertions: [
          "boot_no_errors",
          "seed_and_scene_bound",
          "start_transitions_to_playing",
          "real_input_moves_player",
          "restart_resets_state_cleanly",
          "no_horizontal_overflow",
        ],
        defaultSeed: 42,
        defaultSceneId: "main",
      };
      const runner = new PlaywrightPlaytestRunner();
      const ev = await runner.run({
        artifact: art,
        profile,
        seed: 42,
        startSceneId: "main",
        evidenceOutputDir: path.join(tmpDir, "ev"),
      });
      const gate = evaluatePromotionGate(ev, profile, {
        artifactDigestHex: art.artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: 42,
        startSceneId: "main",
      });
      expect(gate.promotable, gate.reasons.join(" | ")).toBe(true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 45_000);

  it("M5: isolates lan-preview mode (strict CSP, no guard/nonce, no proxy/POST) and captures live console in desktop-preview mode", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-m5-server-"));
    let lanServer: Awaited<ReturnType<typeof startSealedArtifactServer>> | null = null;
    let desktopServer: Awaited<ReturnType<typeof startSealedArtifactServer>> | null = null;
    let parentServer: ReturnType<typeof createServer> | null = null;
    try {
      const distDir = path.join(tmpDir, "dist");
      await mkdir(distDir, { recursive: true });
      const htmlBuf = Buffer.from(
        `<!doctype html><html><head><meta charset="utf-8"/></head><body>
          <script>
            console.log("hello", { nested: 42 });
            const circ = { a: 1 }; circ.self = circ;
            console.warn("circular", circ);
            console.error("long-err", "x".repeat(2000));
            window.__webrtcBlocked = false;
            try { new RTCPeerConnection(); } catch (e) { window.__webrtcBlocked = /WebRTC/.test(String(e)); }
            Promise.reject(new Error("boom-reject"));
            setTimeout(() => { throw new Error("boom-window"); }, 10);
            setTimeout(() => {
              for (let i = 0; i < 80; i++) console.info("flood-" + i);
            }, 40);
          </script>
        </body></html>`,
        "utf8",
      );
      await writeFile(path.join(distDir, "index.html"), htmlBuf);
      const hashed = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes: htmlBuf.byteLength,
            sha256Hex: sha256Hex(htmlBuf),
            contentType: "text/html; charset=utf-8",
          },
        ],
        totalBytes: htmlBuf.byteLength,
      });
      const artifact: BuiltArtifact = {
        manifest: hashed.canonicalManifest,
        artifactDigestHex: hashed.artifactDigestHex,
        artifactDigestLabel: hashed.artifactDigestLabel,
        outDir: distDir,
        durationMs: 2,
        warnings: [],
      };

      // 1. Verify lan-preview mode isolation
      lanServer = await startSealedArtifactServer(artifact, {
        mode: "lan-preview",
        bindHost: "0.0.0.0",
      });
      expect(lanServer.mode).toBe("lan-preview");
      const lanIndex = await fetch(`${lanServer.baseUrl}/`);
      expect(lanIndex.status).toBe(200);
      expect(lanIndex.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      const lanBody = await lanIndex.text();
      expect(lanBody).not.toContain("/__pm_preview_guard.js");
      expect((await fetch(`${lanServer.baseUrl}/__pm_preview_guard.js`)).status).toBe(404);
      expect((await fetch(`${lanServer.baseUrl}/__pm_bridge_nonce`)).status).toBe(404);
      expect((await fetch(`${lanServer.baseUrl}/`, { method: "POST" })).status).toBe(405);

      // 2. Verify desktop-preview console guard in real Chromium parent -> iframe
      let parentPort = 0;
      parentServer = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <script>
            window.__captured = [];
            window.addEventListener("message", (ev) => {
              if (ev.data && ev.data.type === "pm:preview:console") {
                window.__captured.push(ev.data);
              }
            });
          </script>
          <iframe id="stage" src="${desktopServer!.baseUrl}/"></iframe>
        </body></html>`);
      });
      await new Promise<void>((resolve) => {
        parentServer!.listen(0, "127.0.0.1", () => {
          const addr = parentServer!.address();
          parentPort = typeof addr === "object" && addr ? addr.port : 0;
          resolve();
        });
      });
      const parentOrigin = `http://127.0.0.1:${parentPort}`;

      desktopServer = await startSealedArtifactServer(artifact, {
        mode: "desktop-preview",
        frameAncestorsOrigin: parentOrigin,
        bridgeNonce: "n".repeat(32),
      });
      const guardRes = await fetch(`${desktopServer.baseUrl}/__pm_preview_guard.js`);
      expect(guardRes.status).toBe(200);
      const guardText = await guardRes.text();
      expect(guardText).toContain(JSON.stringify(parentOrigin));
      expect(guardText).toContain("pm:preview:console");

      const { executablePath } = await resolveChromiumBinary();
      const browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
      });
      try {
        const page = await browser.newPage();
        await page.goto(`${parentOrigin}/`, { waitUntil: "load" });
        await page.waitForTimeout(350);
        const captured = await page.evaluate(() => (window as unknown as { __captured: Array<Record<string, unknown>> }).__captured);

        // Rate limit enforced: 80+ logs in <1s must be capped at <= 60 msgs
        expect(captured.length).toBeGreaterThanOrEqual(4);
        expect(captured.length).toBeLessThanOrEqual(60);
        expect(captured.some((m) => m.level === "log" && m.source === "console" && String(m.message).includes("hello"))).toBe(true);
        expect(captured.some((m) => m.level === "warn" && String(m.message).includes("[Circular]"))).toBe(true);
        expect(captured.some((m) => m.level === "error" && m.source === "unhandled_rejection" && String(m.message).includes("boom-reject"))).toBe(true);
        expect(captured.some((m) => m.level === "error" && m.source === "window_error" && String(m.message).includes("boom-window"))).toBe(true);
        const longErr = captured.find((m) => m.level === "error" && String(m.message).includes("long-err"));
        expect(longErr).toBeDefined();
        expect(String(longErr!.message).length).toBeLessThanOrEqual(1200);
        expect(captured.every((m) => m.protocolVersion === 1 && typeof m.timestamp === "string")).toBe(true);
        // Verify WebRTC sandbox remains active alongside console capture
        const iframe = page.frames().find((f) => f.url().startsWith(desktopServer!.baseUrl));
        expect(iframe).toBeDefined();
        expect(await iframe!.evaluate(() => (window as unknown as { __webrtcBlocked: boolean }).__webrtcBlocked)).toBe(true);
      } finally {
        await browser.close();
      }
    } finally {
      if (lanServer) await lanServer.close().catch(() => {});
      if (desktopServer) await desktopServer.close().catch(() => {});
      if (parentServer) await new Promise<void>((r) => parentServer!.close(() => r()));
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 45_000);

  it("supports preferredPort fallback for persistent preview origins and enforces LAN sessionToken paths", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-port-token-"));
    let srv1: Awaited<ReturnType<typeof startSealedArtifactServer>> | null = null;
    let srv2: Awaited<ReturnType<typeof startSealedArtifactServer>> | null = null;
    let lanTokenSrv: Awaited<ReturnType<typeof startSealedArtifactServer>> | null = null;
    try {
      const distDir = path.join(tmpDir, "dist");
      await mkdir(distDir, { recursive: true });
      const htmlBuf = Buffer.from("<!doctype html><html><body><script src=\"./app.js\"></script></body></html>", "utf8");
      const jsBuf = Buffer.from("console.log('ok');", "utf8");
      await writeFile(path.join(distDir, "index.html"), htmlBuf);
      await writeFile(path.join(distDir, "app.js"), jsBuf);
      const hashed = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          { path: "index.html", bytes: htmlBuf.byteLength, sha256Hex: sha256Hex(htmlBuf), contentType: "text/html; charset=utf-8" },
          { path: "app.js", bytes: jsBuf.byteLength, sha256Hex: sha256Hex(jsBuf), contentType: "application/javascript; charset=utf-8" },
        ],
        totalBytes: htmlBuf.byteLength + jsBuf.byteLength,
      });
      const artifact: BuiltArtifact = {
        manifest: hashed.canonicalManifest,
        artifactDigestHex: hashed.artifactDigestHex,
        artifactDigestLabel: hashed.artifactDigestLabel,
        outDir: distDir,
        durationMs: 1,
        warnings: [],
      };

      // 1. preferredPort reuse and EADDRINUSE fallback
      srv1 = await startSealedArtifactServer(artifact, {
        mode: "desktop-preview",
        frameAncestorsOrigin: "pressmake://workbench",
        preferredPort: 46789,
      });
      const boundPort = srv1.port;
      expect(boundPort).toBeGreaterThan(0);
      // Binding a second server to the same occupied preferredPort cleanly falls back to another free port
      srv2 = await startSealedArtifactServer(artifact, {
        mode: "desktop-preview",
        frameAncestorsOrigin: "pressmake://workbench",
        preferredPort: boundPort,
      });
      expect(srv2.port).not.toBe(boundPort);
      await srv1.close();
      srv1 = null;
      await srv2.close();
      srv2 = null;

      // 2. sessionToken enforcement on lan-preview
      const token = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
      lanTokenSrv = await startSealedArtifactServer(artifact, {
        mode: "lan-preview",
        bindHost: "127.0.0.1",
        sessionToken: token,
      });
      expect(lanTokenSrv.baseUrl).toBe(`http://127.0.0.1:${lanTokenSrv.port}/s/${token}`);
      const rawOrigin = `http://127.0.0.1:${lanTokenSrv.port}`;
      expect((await fetch(`${rawOrigin}/`)).status).toBe(403);
      expect((await fetch(`${rawOrigin}/app.js`)).status).toBe(403);
      expect((await fetch(`${rawOrigin}/s/wrongtoken/`)).status).toBe(403);
      const okIndex = await fetch(`${lanTokenSrv.baseUrl}/`);
      expect(okIndex.status).toBe(200);
      const okAsset = await fetch(`${lanTokenSrv.baseUrl}/app.js`);
      expect(okAsset.status).toBe(200);
      expect(await okAsset.text()).toContain("console.log");
    } finally {
      if (srv1) await srv1.close().catch(() => {});
      if (srv2) await srv2.close().catch(() => {});
      if (lanTokenSrv) await lanTokenSrv.close().catch(() => {});
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies sandbox-pointer gameplay divergence and clean restart without requiring action-only telemetry", () => {
    const makeSandboxSnap = (
      tick: number,
      wallCount: number,
      events: string[] = [],
      phase: "menu" | "playing" = "playing",
    ) => ({
      schemaVersion: 1 as const,
      phase,
      sceneId: "glade",
      seed: 42,
      tick,
      metrics: { wallCount, windowCount: wallCount > 0 ? 2 : 0 },
      objects: Array.from({ length: wallCount }, (_, i) => ({
        sceneId: "glade",
        objectId: `wall-${i}`,
        label: `Stone Wall ${i}`,
        kind: "structure",
      })),
      recentEvents: events,
    });

    const startSnap = makeSandboxSnap(1, 0);
    expect(missingRequiredMetrics(startSnap, "action").length).toBeGreaterThan(0);
    expect(missingRequiredMetrics(startSnap, "sandbox-pointer")).toEqual([]);

    const ctrlDrained = parseDrainedTrajectory([makeSandboxSnap(2, 0), makeSandboxSnap(10, 0), makeSandboxSnap(20, 0)], [], "sandbox-pointer");
    const inputDrained = parseDrainedTrajectory([makeSandboxSnap(2, 0), makeSandboxSnap(10, 1, ["wall_placed"]), makeSandboxSnap(20, 2, ["wall_placed"])], [], "sandbox-pointer");
    const unchangedDrained = parseDrainedTrajectory([makeSandboxSnap(2, 0), makeSandboxSnap(10, 0), makeSandboxSnap(20, 0)], [], "sandbox-pointer");

    expect(
      evaluateSameTickDifferential(ctrlDrained, inputDrained, startSnap, startSnap, { tick: 2, recentEvents: [] }, "sandbox-pointer"),
    ).toEqual({ ok: true });

    const noDiff = evaluateSameTickDifferential(
      ctrlDrained,
      unchangedDrained,
      startSnap,
      startSnap,
      { tick: 2, recentEvents: [] },
      "sandbox-pointer",
    );
    expect(noDiff.ok).toBe(false);

    const sandboxWithMetrics = (tick: number, elapsedMs: number) => ({
      ...makeSandboxSnap(tick, 0), metrics: { wallCount: 0, ambientProgress: tick, elapsedMs },
    });
    const clockControl = parseDrainedTrajectory([sandboxWithMetrics(2, 32), sandboxWithMetrics(10, 160)], [], "sandbox-pointer");
    const clockInput = parseDrainedTrajectory([sandboxWithMetrics(2, 35), sandboxWithMetrics(10, 175), sandboxWithMetrics(30, 520)], [], "sandbox-pointer");
    expect(evaluateSameTickDifferential(
      clockControl, clockInput, sandboxWithMetrics(1, 16), sandboxWithMetrics(1, 16),
      { tick: 2, recentEvents: [], snapshot: sandboxWithMetrics(2, 35) }, "sandbox-pointer",
    )).toMatchObject({ ok: false, reason: expect.stringContaining("zero observable") });
    expect(evaluateSameTickDifferential(
      clockControl, { ...clockInput, points: clockInput.points.filter(point => point.tick !== 10) },
      sandboxWithMetrics(1, 16), sandboxWithMetrics(1, 16),
      { tick: 2, recentEvents: [], snapshot: sandboxWithMetrics(2, 35) }, "sandbox-pointer",
    )).toMatchObject({ ok: false, reason: expect.stringContaining("No same-tick control observations") });

    // Clean restart resets walls back to 0 -> PASS
    const cleanPostRestart = parseDrainedTrajectory([makeSandboxSnap(2, 0), makeSandboxSnap(8, 0)], [], "sandbox-pointer");
    expect(
      evaluateRestartCleanliness(
        startSnap,
        makeSandboxSnap(20, 2, ["wall_placed"]),
        makeSandboxSnap(1, 0),
        ctrlDrained.points,
        cleanPostRestart,
        42,
        "glade",
        "sandbox-pointer",
      ),
    ).toEqual({ ok: true });

    // Leaked walls after restart -> FAIL
    const dirtyPostRestart = parseDrainedTrajectory([makeSandboxSnap(2, 2), makeSandboxSnap(8, 2)], [], "sandbox-pointer");
    const dirtyCheck = evaluateRestartCleanliness(
      startSnap,
      makeSandboxSnap(20, 2, ["wall_placed"]),
      makeSandboxSnap(1, 2),
      ctrlDrained.points,
      dirtyPostRestart,
      42,
      "glade",
      "sandbox-pointer",
    );
    expect(dirtyCheck.ok).toBe(false);
  });

  it("records multiple simulation steps inside one rendered frame without guessing their ticks", () => {
    let tick = 0;
    const hooks = {
      __PRESSMAKE__: { getSnapshot: () => ({
        schemaVersion: 1, phase: "playing", sceneId: "test", seed: 7, tick,
        metrics: { playerX: tick }, recentEvents: [], objects: [],
      }) },
      requestAnimationFrame: vi.fn(),
      __pmSampleNow: undefined as (() => void) | undefined,
    };
    const vm = { window: hooks, structuredClone };
    runInNewContext(inPageInstallRecorder("generic-interactive"), vm);
    expect(hooks.requestAnimationFrame).toHaveBeenCalledTimes(1);
    // The OS renderer never calls the queued RAF in this fixture.
    for (tick = 1; tick <= 4; tick++) hooks.__pmSampleNow?.();
    tick = 4;
    const capture = runInNewContext(IN_PAGE_DRAIN_RECORDER_FN, vm);
    expect(capture.samples.map((sample: { tick: number }) => sample.tick)).toEqual([1, 2, 3, 4]);
    expect(capture.errors).toEqual([]);
  });

  it("captures synchronous tick-0 playing transition on start click before the first rAF steps the simulation", () => {
    let phase: "menu" | "playing" = "menu";
    let tick = 0;
    const listeners = new Map<string, Array<() => void>>();
    const hooks = {
      __PRESSMAKE__: {
        getSnapshot: () => ({
          schemaVersion: 1, phase, sceneId: "dune-basin", seed: 42, tick,
          metrics: { playerX: 0, playerY: 0, score: 0, hull: 3, maxHull: 3, ringsPassed: 0, boostCharge: 1, upgradeCount: 0 },
          recentEvents: [], objects: [],
        }),
      },
      addEventListener: (type: string, fn: () => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      requestAnimationFrame: vi.fn(),
      __pmSampleNow: undefined as (() => void) | undefined,
    };
    const vm = { window: hooks, structuredClone };
    runInNewContext(inPageInstallRecorder("action"), vm);
    // Simulate #btn-start click listener switching phase="playing" at tick=0, then bubbling to window click
    phase = "playing";
    for (const fn of listeners.get("click") ?? []) fn();
    // Next rAF advances simulation to tick 1..3
    for (tick = 1; tick <= 3; tick++) hooks.__pmSampleNow?.();
    tick = 3;
    const capture = runInNewContext(IN_PAGE_DRAIN_RECORDER_FN, vm);
    expect(capture.samples.map((sample: { tick: number }) => sample.tick)).toEqual([0, 1, 2, 3]);
    expect(capture.errors).toEqual([]);
  });

  it("keeps exact-tick restart gating strict for out-of-phase slow frames while per-tick sampling and extended windows match cleanly", () => {
    expect(postRestartRecordingEndTick(5, 90)).toBe(22);
    expect(postRestartRecordingEndTick(18, 90)).toBe(30);
    expect(postRestartRecordingEndTick(18, 26)).toBe(26);
    expect(postRestartRecordingEndTick(2, 15)).toBe(22);

    const makeSnap = (tick: number, playerX = 0, boostCharge = 1) => ({
      schemaVersion: 1 as const,
      phase: "playing" as const,
      sceneId: "voxel-bastion",
      seed: 42,
      tick,
      metrics: {
        score: 0,
        hull: 3,
        maxHull: 3,
        ringsPassed: 0,
        playerX,
        playerY: 104,
        boostCharge,
        upgradeCount: 0,
      },
      recentEvents: ["game_start"],
      objects: [],
    });

    const inStart = makeSnap(1, 0, 1);
    const inEnd = makeSnap(36, 96, 0.25);
    const afterRestart = makeSnap(5, 0, 1);

    // Out-of-phase stride-3 slow-frame trajectories only overlap at 1 tick >= 8 (tick 12) -> must still fail!
    const sparseCtrl = parseDrainedTrajectory([0, 3, 6, 9, 12, 15, 18, 21, 24].map((t) => makeSnap(t)), [], "action");
    const sparsePost = parseDrainedTrajectory([5, 8, 12, 16, 19, 22].map((t) => makeSnap(t)), [], "action");
    const sparseResult = evaluateRestartCleanliness(
      inStart,
      inEnd,
      afterRestart,
      sparseCtrl.points,
      sparsePost,
      42,
      "voxel-bastion",
      "action",
    );
    expect(sparseResult.ok).toBe(false);
    expect(sparseResult.reason).toContain("matchedDistinct=1");

    // Recording each fixed simulation step via __pmSampleNow under 3-ticks-per-frame cadence yields dense exact matches.
    const recordSlowRun = (frameStepCounts: number[]) => {
      let tick = 0;
      const hooks = {
        __PRESSMAKE__: { getSnapshot: () => makeSnap(tick) },
        requestAnimationFrame: vi.fn(),
        __pmSampleNow: undefined as (() => void) | undefined,
      };
      const vm = { window: hooks, structuredClone };
      runInNewContext(inPageInstallRecorder("action"), vm);
      hooks.__pmSampleNow?.();
      for (const steps of frameStepCounts) {
        for (let i = 0; i < steps; i++) {
          tick += 1;
          hooks.__pmSampleNow?.();
        }
      }
      const capture = runInNewContext(IN_PAGE_DRAIN_RECORDER_FN, vm);
      return parseDrainedTrajectory(capture.samples, capture.errors, "action");
    };

    const denseCtrl = recordSlowRun([3, 3, 3, 3, 3, 3, 3, 3, 3]); // ticks 0..27
    const densePost = recordSlowRun([1, 3, 3, 3, 3, 3, 3, 3]); // ticks 0..22 (shifted cadence)
    const denseResult = evaluateRestartCleanliness(
      inStart,
      inEnd,
      afterRestart,
      denseCtrl.points,
      densePost,
      42,
      "voxel-bastion",
      "action",
    );
    expect(denseResult.ok).toBe(true);
    expect(denseResult.detail).toContain("matchedDistinct=15");
  });

  it("recovers a generic-interactive sampling gap only with an agreeing independent exact-tick control", async () => {
    const mode = "generic-interactive";
    const snap = (tick: number, moves = 0, phase: "playing" | "cleared" = "playing") => ({
      schemaVersion: 1 as const, phase, sceneId: "test", seed: 42, tick,
      metrics: { moves }, objects: [{ sceneId: "test", objectId: "actor", label: "Actor", kind: "actor" }],
      recentEvents: [],
    });
    const trajectory = (...samples: ReturnType<typeof snap>[]) => parseDrainedTrajectory(samples, [], mode);
    const start = snap(1);
    const delivery = { tick: 13, recentEvents: [], snapshot: snap(13) };
    const sparse = trajectory(start, snap(10), snap(14), snap(17), snap(20));
    const active = trajectory(start, snap(10), snap(13), snap(17, 1), snap(20, 2));
    const previous = evaluateSameTickDifferential(sparse, active, start, start, delivery, mode);
    expect(previous.reason).toContain("No same-tick control observation");
    const recovered = await recoverGenericControlCoverage(previous, mode, sparse, active, start, start, delivery, async target => {
      expect(target).toBe(20);
      return { start, control: trajectory(start, snap(10), snap(13), snap(17), snap(20)) };
    });
    expect(recovered).toMatchObject({ ok: true });
    const stillSparse = await recoverGenericControlCoverage(previous, mode, sparse, active, start, start, delivery,
      async () => ({ start, control: trajectory(start, snap(10), snap(12), snap(14), snap(17)) }));
    expect(stillSparse.ok).toBe(false);
    let retryCount = 0;
    const splitCoverage = await recoverGenericControlCoverage(previous, mode, sparse, active, start, start, delivery,
      async () => {
        retryCount++;
        if (retryCount === 1) return { start, control: trajectory(start, snap(10), snap(14)) };
        // Boundary exists only in replay 2; original retains matching post-input tick.
        return { start, control: trajectory(start, snap(10), snap(13)) };
      });
    expect(retryCount).toBe(2);
    expect(splitCoverage).toMatchObject({ ok: true });
    expect(splitCoverage.recoveredControl?.points.map(point => point.tick)).toContain(17);
    const lateWithoutOverlap = await recoverGenericControlCoverage(previous, mode, sparse, active, start, start, delivery,
      async () => ({ start: snap(12), control: trajectory(snap(12), snap(13), snap(18)) }));
    expect(lateWithoutOverlap.ok).toBe(false);

    const mismatched = await recoverGenericControlCoverage(previous, mode, sparse, active, start, start, delivery,
      async () => ({ start, control: trajectory(start, snap(10, 9), snap(13), snap(17)) }));
    expect(mismatched.reason).toContain("Independent idle replays disagreed");

    const idleActive = trajectory(start, snap(10), snap(13), snap(17), snap(20));
    const idlePrior = evaluateSameTickDifferential(sparse, idleActive, start, start, delivery, mode);
    const disconnected = await recoverGenericControlCoverage(idlePrior, mode, sparse, idleActive, start, start, delivery,
      async () => ({ start, control: trajectory(start, snap(10), snap(13), snap(17), snap(20)) }));
    expect(disconnected.reason).toContain("zero observable");
    const knownMismatch = evaluateSameTickDifferential(sparse, trajectory(start, snap(10, 9), snap(13), snap(17)), start, start, delivery, mode);
    expect(knownMismatch.reason).toContain("diverged before input at tick 10");
    const noRetry = await recoverGenericControlCoverage(knownMismatch, mode, sparse, active, start, start, delivery,
      async () => { throw new Error("must not retry a demonstrated failure"); });
    expect(noRetry).toEqual(knownMismatch);

    // Same-tick terminal phase transition (active ends on delivery.tick with phase="cleared") must still recover.
    const terminalActive = trajectory(start, snap(10), snap(13, 1, "cleared"));
    const terminalPrior = evaluateSameTickDifferential(sparse, terminalActive, start, start, delivery, mode);
    const terminalRecovered = await recoverGenericControlCoverage(
      terminalPrior, mode, sparse, terminalActive, start, start, delivery,
      async target => {
        expect(target).toBe(13);
        return { start, control: trajectory(start, snap(10), snap(13)) };
      },
    );
    expect(terminalRecovered.ok).toBe(true);
    expect(terminalRecovered.recoveredControl?.points.some(p => p.tick === 13)).toBe(true);
  });

  it("verifies generic-interactive differential and restart cleanliness without boat/action metrics", () => {
    const makeGenericSnap = (opts: {
      tick: number;
      phase?: "menu" | "playing" | "cleared" | "failed" | "paused" | "upgrade";
      seed?: number;
      sceneId?: string;
      metrics?: Record<string, number | string | boolean>;
      objectBoundsX?: number;
      extraObjects?: number;
      events?: string[];
    }) => ({
      schemaVersion: 1 as const,
      phase: opts.phase ?? "playing",
      sceneId: opts.sceneId ?? "puzzle-grid",
      seed: opts.seed ?? 7,
      tick: opts.tick,
      metrics: opts.metrics ?? { score: 0, moves: 0, elapsedSec: opts.tick * 0.016 },
      objects: [
        {
          sceneId: opts.sceneId ?? "puzzle-grid",
          objectId: "cursor-0",
          label: "Cursor",
          kind: "cursor",
          screenBounds: { x: opts.objectBoundsX ?? 0.2, y: 0.2, w: 0.1, h: 0.1 },
        },
        ...Array.from({ length: opts.extraObjects ?? 0 }, (_, idx) => ({
          sceneId: opts.sceneId ?? "puzzle-grid",
          objectId: `tile-${idx}`,
          label: `Tile ${idx}`,
          kind: "tile",
        })),
      ],
      recentEvents: opts.events ?? [],
    });

    const startSnap = makeGenericSnap({ tick: 1 });
    expect(missingRequiredMetrics(startSnap, "action").length).toBeGreaterThan(0);
    expect(missingRequiredMetrics(startSnap, "generic-interactive")).toEqual([]);

    const ctrlDrained = parseDrainedTrajectory(
      [makeGenericSnap({ tick: 2 }), makeGenericSnap({ tick: 10 }), makeGenericSnap({ tick: 20 })],
      [],
      "generic-interactive",
    );

    // 1. Metric divergence (score/moves) -> PASS
    const metricInput = parseDrainedTrajectory(
      [
        makeGenericSnap({ tick: 2 }),
        makeGenericSnap({ tick: 10, metrics: { score: 15, moves: 1, elapsedSec: 10 * 0.016 } }),
        makeGenericSnap({ tick: 20, metrics: { score: 30, moves: 2, elapsedSec: 20 * 0.016 } }),
      ],
      [],
      "generic-interactive",
    );
    expect(
      evaluateSameTickDifferential(
        ctrlDrained,
        metricInput,
        startSnap,
        startSnap,
        { tick: 2, recentEvents: [] },
        "generic-interactive",
      ),
    ).toEqual({ ok: true });

    // 2. Object position/bounds divergence -> PASS
    const boundsInput = parseDrainedTrajectory(
      [
        makeGenericSnap({ tick: 2 }),
        makeGenericSnap({ tick: 10, objectBoundsX: 0.35 }),
        makeGenericSnap({ tick: 20, objectBoundsX: 0.45 }),
      ],
      [],
      "generic-interactive",
    );
    expect(
      evaluateSameTickDifferential(
        ctrlDrained,
        boundsInput,
        startSnap,
        startSnap,
        { tick: 2, recentEvents: [] },
        "generic-interactive",
      ),
    ).toEqual({ ok: true });

    // 3. Phase divergence -> PASS
    const phaseInput = parseDrainedTrajectory(
      [makeGenericSnap({ tick: 2 }), makeGenericSnap({ tick: 10, phase: "cleared" })],
      [],
      "generic-interactive",
    );
    expect(
      evaluateSameTickDifferential(
        ctrlDrained,
        phaseInput,
        startSnap,
        startSnap,
        { tick: 2, recentEvents: [] },
        "generic-interactive",
      ),
    ).toEqual({ ok: true });

    // 4. Newly appended event divergence -> PASS
    const eventInput = parseDrainedTrajectory(
      [makeGenericSnap({ tick: 2 }), makeGenericSnap({ tick: 10, events: ["tile_swapped"] })],
      [],
      "generic-interactive",
    );
    expect(
      evaluateSameTickDifferential(
        ctrlDrained,
        eventInput,
        startSnap,
        startSnap,
        { tick: 2, recentEvents: [] },
        "generic-interactive",
      ),
    ).toEqual({ ok: true });

    // 5. Zero divergence (even with ticking elapsedSec) -> FAIL
    const unchangedInput = parseDrainedTrajectory(
      [makeGenericSnap({ tick: 2 }), makeGenericSnap({ tick: 10 }), makeGenericSnap({ tick: 20 })],
      [],
      "generic-interactive",
    );
    expect(
      evaluateSameTickDifferential(
        ctrlDrained,
        unchangedInput,
        startSnap,
        startSnap,
        { tick: 2, recentEvents: [] },
        "generic-interactive",
      ).ok,
    ).toBe(false);

    const checkGeneric = (samples: ReturnType<typeof makeGenericSnap>[]) => evaluateSameTickDifferential(
      ctrlDrained, parseDrainedTrajectory(samples, [], "generic-interactive"),
      startSnap, startSnap, { tick: 2, recentEvents: [] }, "generic-interactive",
    );
    expect(checkGeneric([makeGenericSnap({ tick: 2 }), makeGenericSnap({ tick: 11 })]).ok).toBe(false);
    expect(checkGeneric([
      makeGenericSnap({ tick: 2 }), makeGenericSnap({ tick: 10, metrics: { score: 0, moves: 0, elapsedSec: 9 } }),
    ]).ok).toBe(false);
    expect(checkGeneric([
      makeGenericSnap({ tick: 2, objectBoundsX: 0.5 }), makeGenericSnap({ tick: 10, objectBoundsX: 0.5 }),
    ])).toMatchObject({ ok: false, reason: expect.stringContaining("before input") });
    for (const phase of ["cleared", "failed", "upgrade"] as const) {
      expect(checkGeneric([makeGenericSnap({ tick: 2 }), makeGenericSnap({ tick: 2, phase })])).toEqual({ ok: true });
    }

    // 6. Clean restart resets tick, score, objects, and custom metrics -> PASS
    const inEnd = makeGenericSnap({
      tick: 20,
      metrics: { score: 30, moves: 2, elapsedSec: 20 * 0.016 },
      extraObjects: 2,
      events: ["tile_swapped"],
    });
    const cleanPost = parseDrainedTrajectory(
      [makeGenericSnap({ tick: 2 }), makeGenericSnap({ tick: 10 })],
      [],
      "generic-interactive",
    );
    expect(
      evaluateRestartCleanliness(
        startSnap,
        inEnd,
        makeGenericSnap({ tick: 1, phase: "playing" }),
        ctrlDrained.points,
        cleanPost,
        7,
        "puzzle-grid",
        "generic-interactive",
      ),
    ).toEqual({ ok: true });

    // 7. Leaked score after restart -> FAIL
    expect(
      evaluateRestartCleanliness(
        startSnap,
        inEnd,
        makeGenericSnap({ tick: 1, metrics: { score: 30, moves: 0, elapsedSec: 0.016 } }),
        ctrlDrained.points,
        cleanPost,
        7,
        "puzzle-grid",
        "generic-interactive",
      ).ok,
    ).toBe(false);

    // 8. Leaked object count after restart -> FAIL
    const leakedObjPost = parseDrainedTrajectory(
      [makeGenericSnap({ tick: 2, extraObjects: 2 }), makeGenericSnap({ tick: 10, extraObjects: 2 })],
      [],
      "generic-interactive",
    );
    expect(
      evaluateRestartCleanliness(
        startSnap,
        inEnd,
        makeGenericSnap({ tick: 1 }),
        ctrlDrained.points,
        leakedObjPost,
        7,
        "puzzle-grid",
        "generic-interactive",
      ).ok,
    ).toBe(false);

    const movedObject = makeGenericSnap({ tick: 10, objectBoundsX: 0.45 });
    for (const objects of [
      movedObject.objects,
      movedObject.objects.map(obj => ({ ...obj, objectId: "replacement-cursor" })),
    ]) {
      expect(evaluateRestartCleanliness(
        startSnap, inEnd, startSnap, ctrlDrained.points,
        parseDrainedTrajectory([{ ...makeGenericSnap({ tick: 10 }), objects }], [], "generic-interactive"),
        7, "puzzle-grid", "generic-interactive",
      )).toMatchObject({ ok: false, reason: expect.stringContaining("object identities or state") });
    }

    // 9. Leaked custom metric (moves) without score change -> FAIL
    const leakedMovesPost = parseDrainedTrajectory(
      [
        makeGenericSnap({ tick: 2, metrics: { score: 0, moves: 2, elapsedSec: 2 * 0.016 } }),
        makeGenericSnap({ tick: 10, metrics: { score: 0, moves: 2, elapsedSec: 10 * 0.016 } }),
      ],
      [],
      "generic-interactive",
    );
    expect(
      evaluateRestartCleanliness(
        startSnap,
        inEnd,
        makeGenericSnap({ tick: 1 }),
        ctrlDrained.points,
        leakedMovesPost,
        7,
        "puzzle-grid",
        "generic-interactive",
      ).ok,
    ).toBe(false);

    // 10. Tick failed to reset -> FAIL
    expect(
      evaluateRestartCleanliness(
        startSnap,
        inEnd,
        makeGenericSnap({ tick: 25 }),
        ctrlDrained.points,
        cleanPost,
        7,
        "puzzle-grid",
        "generic-interactive",
      ).ok,
    ).toBe(false);
  });

  it("reports exact diverged metric/object/bounds fields on cold-start & restart failures and recognizes round/countdown clock metrics", () => {
    // 1. Verify clockMetric regex covers round/match/countdown timers without weakening real gameplay metrics
    for (const key of [
      "roundTime", "round_time_sec", "roundTimeMs", "roundTimeSeconds",
      "matchTime", "matchTimeS", "remainingTime", "remaining_time_s",
      "timeLeft", "timeLeftSec", "timeRemaining", "timer", "roundTimer",
      "countdown", "countdownSeconds", "elapsedSec", "deltaTimeMs", "fps", "tick",
    ]) {
      expect(isClockMetricKey(key), `expected clock metric: ${key}`).toBe(true);
    }
    for (const key of [
      "score", "hp", "health", "hull", "playerX", "playerY", "kills",
      "koCount", "round", "roundNumber", "enemiesRemaining", "livesRemaining",
      "dashCooldown", "boostCharge", "stamina", "remainingDistance", "roundProgress",
      "timeBonus", "distance", "raceTimePenalty", "timeTrialBest",
    ]) {
      expect(isClockMetricKey(key), `expected non-clock gameplay metric: ${key}`).toBe(false);
    }

    const makeSnap = (
      tick: number,
      metrics: Record<string, number | string | boolean>,
      boundsX = 0.25,
      events: string[] = [],
    ) => ({
      schemaVersion: 1 as const,
      phase: "playing" as const,
      tick,
      seed: 42,
      sceneId: "arena",
      metrics,
      objects: [
        {
          sceneId: "arena",
          objectId: "hero",
          label: "Hero",
          kind: "actor",
          screenBounds: { x: boundsX, y: 0.4, w: 0.12, h: 0.2 },
        },
      ],
      recentEvents: events,
    });

    // 2. Clock metrics (roundTime, matchTime, remainingTime, timeLeft, timer, countdown) differing at cold-start do NOT cause false baseline divergence!
    const ctrlStart = makeSnap(1, { score: 0, hp: 100, roundTime: 60.0, matchTime: 120.0, remainingTime: 59.9, timeLeft: 59.9, timer: 1.0, countdown: 3.0 });
    const inputStart = makeSnap(1, { score: 0, hp: 100, roundTime: 59.4, matchTime: 119.5, remainingTime: 59.2, timeLeft: 59.1, timer: 1.6, countdown: 2.5 });
    const ctrlTraj = parseDrainedTrajectory(
      [
        makeSnap(2, { score: 0, hp: 100, roundTime: 59.9, matchTime: 119.9, remainingTime: 59.8 }),
        makeSnap(10, { score: 0, hp: 100, roundTime: 59.7, matchTime: 119.7, remainingTime: 59.6 }),
      ],
      [],
      "generic-interactive",
    );
    const inputTrajWithClockJitter = parseDrainedTrajectory(
      [
        makeSnap(2, { score: 0, hp: 100, roundTime: 59.2, matchTime: 119.2, remainingTime: 59.0 }),
        makeSnap(10, { score: 10, hp: 100, roundTime: 59.0, matchTime: 119.0, remainingTime: 58.8 }, 0.42),
      ],
      [],
      "generic-interactive",
    );
    expect(
      evaluateSameTickDifferential(
        ctrlTraj,
        inputTrajWithClockJitter,
        ctrlStart,
        inputStart,
        { tick: 2, recentEvents: [] },
        "generic-interactive",
      ),
    ).toEqual({ ok: true });

    // 3. Cold-start baseline failure reports exact diverged metric key & ctrl/input values
    const metricDivergedInput = parseDrainedTrajectory(
      [
        makeSnap(2, { score: 0, hp: 85, roundTime: 59.9 }),
        makeSnap(10, { score: 10, hp: 85, roundTime: 59.7 }),
      ],
      [],
      "generic-interactive",
    );
    const metricFail = evaluateSameTickDifferential(
      ctrlTraj,
      metricDivergedInput,
      ctrlStart,
      ctrlStart,
      { tick: 2, recentEvents: [] },
      "generic-interactive",
    );
    expect(metricFail.ok).toBe(false);
    expect(metricFail.reason).toContain("Cold-start baseline state diverged before input at tick 2");
    expect(metricFail.reason).toContain("metric.hp");
    expect(metricFail.reason).toContain("ctrl=100");
    expect(metricFail.reason).toContain("input=85");

    // 4. Cold-start baseline failure reports exact diverged object screenBounds field & ctrl/input values
    const boundsDivergedInput = parseDrainedTrajectory(
      [
        makeSnap(2, { score: 0, hp: 100 }, 0.37),
        makeSnap(10, { score: 10, hp: 100 }, 0.45),
      ],
      [],
      "generic-interactive",
    );
    const boundsFail = evaluateSameTickDifferential(
      ctrlTraj,
      boundsDivergedInput,
      ctrlStart,
      ctrlStart,
      { tick: 2, recentEvents: [] },
      "generic-interactive",
    );
    expect(boundsFail.ok).toBe(false);
    expect(boundsFail.reason).toContain("object[arena/hero].screenBounds.x");
    expect(boundsFail.reason).toContain("ctrl=0.2500");
    expect(boundsFail.reason).toContain("input=0.3700");

    // 5. restart_resets_state_cleanly reports exact diverged object/bounds/metric diff details
    const inEnd = makeSnap(20, { score: 25, hp: 70 }, 0.55);
    const dirtyRestartObj = parseDrainedTrajectory(
      [makeSnap(10, { score: 0, hp: 100 }, 0.41)],
      [],
      "generic-interactive",
    );
    const restartObjFail = evaluateRestartCleanliness(
      ctrlStart,
      inEnd,
      ctrlStart,
      ctrlTraj.points,
      dirtyRestartObj,
      42,
      "arena",
      "generic-interactive",
    );
    expect(restartObjFail.ok).toBe(false);
    expect(restartObjFail.reason).toContain("object[arena/hero].screenBounds.x");
    expect(restartObjFail.reason).toContain("ctrl=0.2500");
    expect(restartObjFail.reason).toContain("postRestart=0.4100");

    const dirtySandboxRestart = parseDrainedTrajectory(
      [makeSnap(10, { score: 0, hp: 60 }, 0.25)],
      [],
      "sandbox-pointer",
    );
    const restartSandboxFail = evaluateRestartCleanliness(
      ctrlStart,
      inEnd,
      ctrlStart,
      ctrlTraj.points,
      dirtySandboxRestart,
      42,
      "arena",
      "sandbox-pointer",
    );
    expect(restartSandboxFail.ok).toBe(false);
    expect(restartSandboxFail.reason).toContain("metric.hp");
    expect(restartSandboxFail.reason).toContain("ctrl=100");
    expect(restartSandboxFail.reason).toContain("postRestart=60");

    // Exact ticks can verify changing metrics and catch missing fields before the last sample.
    const changingControl = parseDrainedTrajectory([
      makeSnap(2, { hp: 100, progress: 1 }),
      makeSnap(10, { hp: 80, progress: 2 }),
    ], [], "generic-interactive");
    const missingMetricAfterRestart = parseDrainedTrajectory([
      makeSnap(2, { hp: 100 }),
      makeSnap(10, { hp: 80, progress: 2 }),
    ], [], "generic-interactive");
    expect(evaluateRestartCleanliness(ctrlStart, inEnd, ctrlStart, changingControl.points,
      missingMetricAfterRestart, 42, "arena", "generic-interactive")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("metric.progress (ctrl=1, postRestart=undefined)"),
    });

    // A game can expose state (e.g. an arm/disarm status) under a clock-shaped key.
    const stateNamedTimer = parseDrainedTrajectory([
      makeSnap(2, { score: 0, hp: 100, timer: "armed" }),
    ], [], "generic-interactive");
    expect(evaluateSameTickDifferential(ctrlTraj, stateNamedTimer, ctrlStart, ctrlStart,
      { tick: 2, recentEvents: [] }, "generic-interactive")).toMatchObject({
      ok: false,
      reason: expect.stringContaining('metric.timer (ctrl=undefined, input="armed")'),
    });

    const malformedStart = makeSnap(1, { ...ctrlStart.metrics, hp: NaN }, NaN);
    const invalidBaseline = evaluateSameTickDifferential(ctrlTraj, inputTrajWithClockJitter, ctrlStart,
      malformedStart, { tick: 2, recentEvents: [] }, "generic-interactive");
    expect(invalidBaseline).toMatchObject({ ok: false });
    expect(invalidBaseline.reason).toContain("screenBounds.x (ctrl=0.2500, input=NaN)");
    expect(invalidBaseline.reason).toContain("metric.hp (ctrl=100, input=NaN)");
    expect(parseDrainedTrajectory([malformedStart], [], "generic-interactive").violations).toEqual([
      expect.stringContaining("Malformed recorded snapshot"),
    ]);
  });

  it("runs runMultiSeedSimulation over a minimal HTML fixture and reports multi-seed metrics and divergence", async () => {
    const buildMinimalGenericArtifact = async (opts: {
      disconnectInput?: boolean;
      wrongIdleScenario?: boolean;
      wrongActiveScenario?: boolean;
      immediateClear?: boolean;
    }): Promise<{ tmpDir: string; artifact: BuiltArtifact }> => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-multiseed-"));
      const distDir = path.join(tmpDir, "dist");
      await mkdir(distDir, { recursive: true });
      const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <link rel="icon" href="data:," />
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; background: #102030; }
    canvas { display: block; width: 100vw; height: 100vh; }
    #btn-start { position: fixed; left: 16px; top: 16px; z-index: 10; padding: 10px 16px; }
  </style>
</head>
<body>
  <canvas id="c" width="640" height="360"></canvas>
  <button id="btn-start">Start</button>
  <script>
    const qs = new URLSearchParams(window.location.search);
    const seed = Number.parseInt(qs.get("seed") ?? "1", 10);
    const sceneId = qs.get("scene") || "arena";
    const state = {
      phase: "menu",
      tick: 0,
      seed: ${opts.wrongIdleScenario ? "seed + 1" : "seed"},
      sceneId: ${opts.wrongIdleScenario ? '"wrong-idle-scene"' : "sceneId"},
      score: 0,
      moves: 0,
      cursorX: 0.25,
      recentEvents: [],
    };
    const btnStart = document.getElementById("btn-start");
    btnStart.addEventListener("click", () => {
      state.phase = "playing";
      state.tick = 1;
      btnStart.hidden = true;
    });
    const disconnected = ${opts.disconnectInput ? "true" : "false"};
    window.addEventListener("keydown", (e) => {
      if (disconnected || state.phase !== "playing") return;
      if (e.code === "Space" || e.code === "ArrowRight" || e.code === "KeyD") {
        state.moves += 1;
        state.score += 10 + (state.seed % 5) * 5;
        state.cursorX = Math.min(0.85, state.cursorX + 0.05);
        state.recentEvents.push("key_act");
        if (${Boolean(opts.wrongActiveScenario)}) {
          state.seed++;
          state.sceneId = "wrong-active-scene";
        }
        if (${Boolean(opts.immediateClear)}) state.phase = "cleared";
      }
    });
    document.getElementById("c").addEventListener("pointerdown", () => {
      if (disconnected || state.phase !== "playing") return;
      state.moves += 1;
      state.score += 5;
      state.recentEvents.push("ptr_act");
    });
    window.__PRESSMAKE__ = {
      getSnapshot() {
        return {
          schemaVersion: 1,
          phase: state.phase,
          sceneId: state.sceneId,
          seed: state.seed,
          tick: state.tick,
          metrics: { score: state.score, moves: state.moves },
          objects: [{
            sceneId: state.sceneId,
            objectId: "cursor",
            label: "Cursor",
            kind: "actor",
            screenBounds: { x: state.cursorX, y: 0.4, w: 0.1, h: 0.1 },
          }],
          recentEvents: state.recentEvents.slice(-12),
        };
      },
    };
    function loop() {
      if (state.phase === "playing") {
        state.tick += 1;
      }
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);
  </script>
</body>
</html>`;
      const htmlBuf = Buffer.from(html, "utf8");
      await writeFile(path.join(distDir, "index.html"), htmlBuf);
      const hashed = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes: htmlBuf.byteLength,
            sha256Hex: sha256Hex(htmlBuf),
            contentType: "text/html; charset=utf-8",
          },
        ],
        totalBytes: htmlBuf.byteLength,
      });
      return {
        tmpDir,
        artifact: {
          manifest: hashed.canonicalManifest,
          artifactDigestHex: hashed.artifactDigestHex,
          artifactDigestLabel: hashed.artifactDigestLabel,
          outDir: distDir,
          durationMs: 1,
          warnings: [],
        },
      };
    };

    const good = await buildMinimalGenericArtifact({});
    const broken = await buildMinimalGenericArtifact({ disconnectInput: true });
    const wrongIdle = await buildMinimalGenericArtifact({ wrongIdleScenario: true });
    const wrongActive = await buildMinimalGenericArtifact({ wrongActiveScenario: true });
    const immediate = await buildMinimalGenericArtifact({ immediateClear: true });
    try {
      for (const seeds of [[1, 1], [1.1], [Number.MAX_SAFE_INTEGER + 1], []]) {
        await expect(runMultiSeedSimulation({ artifact: good.artifact, seeds })).rejects.toThrow();
      }

      const report = await runMultiSeedSimulation({
        artifact: good.artifact,
        seeds: [1, 7, 42],
        sceneId: "arena",
        durationMsPerSeed: 350,
        gameplayMode: "generic-interactive",
      });
      expect(report.ok, JSON.stringify({ summary: report.summary, perSeed: report.perSeed })).toBe(true);
      expect(report.seedsRun).toBe(3);
      expect(report.bootPassRate).toBe(1);
      expect(report.startPassRate).toBe(1);
      expect(report.inputDivergenceRate).toBe(1);
      expect(report.meanTicks).toBeGreaterThan(1);
      expect(report.meanScore).not.toBeNull();
      expect(report.minScore!).toBeGreaterThan(0);
      expect(report.maxScore!).toBeGreaterThanOrEqual(report.minScore!);
      expect(report.perSeed.map((s) => s.seed)).toEqual([1, 7, 42]);
      expect(report.perSeed.every((s) => s.bootOk && s.startOk && s.inputDiverged)).toBe(true);
      expect(report.summary).toContain("3 seeds");
      // Verify strictly JSON-serializable
      expect(() => JSON.parse(JSON.stringify(report))).not.toThrow();

      // Disconnected input fixture must report 0 divergence rate & ok=false
      const badReport = await runMultiSeedSimulation({
        artifact: broken.artifact,
        seeds: [1, 2],
        durationMsPerSeed: 300,
        gameplayMode: "generic-interactive",
      });
      expect(badReport.ok).toBe(false);
      expect(badReport.seedsRun).toBe(2);
      expect(badReport.bootPassRate).toBe(1);
      expect(badReport.startPassRate).toBe(1);
      expect(badReport.inputDivergenceRate).toBe(0);
      expect(badReport.perSeed.every((s) => !s.inputDiverged)).toBe(true);
      const immediateReport = await runMultiSeedSimulation({
        artifact: immediate.artifact, seeds: [1], sceneId: "arena", durationMsPerSeed: 350,
      });
      expect(immediateReport.perSeed[0]).toMatchObject({ finalPhase: "cleared", inputDiverged: true, scenarioErrors: [] });

      for (const [artifact, mismatch] of [[wrongIdle.artifact, "Idle pass"], [wrongActive.artifact, "Active pass"]] as const) {
        const rejected = await runMultiSeedSimulation({ artifact, seeds: [7], sceneId: "arena", durationMsPerSeed: 350 });
        expect(rejected).toMatchObject({ ok: false, inputDivergenceRate: 0, meanScore: null });
        expect(rejected.perSeed[0]?.scenarioErrors).toEqual(expect.arrayContaining([
          expect.stringMatching(new RegExp(`${mismatch} scenario mismatch.*expected seed=7, scene=arena`)),
        ]));
      }
    } finally {
      await rm(good.tmpDir, { recursive: true, force: true });
      await rm(broken.tmpDir, { recursive: true, force: true });
      await rm(wrongIdle.tmpDir, { recursive: true, force: true });
      await rm(wrongActive.tmpDir, { recursive: true, force: true });
      await rm(immediate.tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("parses and runs sync/async/failing/timeout window.__PRESSMAKE__.runSelfTests() safely", async () => {
    expect(parseGameSelfTestsResult(null)).toEqual({ present: false, passed: true });
    expect(parseGameSelfTestsResult({ present: false })).toEqual({ present: false, passed: true });
    expect(parseGameSelfTestsResult({ present: true, value: true })).toMatchObject({ present: true, passed: true });
    expect(parseGameSelfTestsResult({ present: true, value: false })).toMatchObject({ present: true, passed: false });
    expect(parseGameSelfTestsResult({ present: true, value: [null, { name: "missing verdict" }] }))
      .toMatchObject({ present: true, passed: false });
    expect(parseGameSelfTestsResult({
      present: true,
      value: [{ name: "collision", passed: true }, { name: "goal", passed: false, message: "missing trigger" }],
    })).toMatchObject({ present: true, passed: false, message: expect.stringContaining("goal: missing trigger") });
    expect(parseGameSelfTestsResult({ present: true, timedOut: true, timeoutMs: 250 })).toMatchObject({
      present: true, passed: false, message: expect.stringContaining("timed out"),
    });
    expect(parseGameSelfTestsResult({ present: true, error: "boom" })).toMatchObject({
      present: true, passed: false, message: expect.stringContaining("boom"),
    });

    expect(await executeGameSelfTests(async () => ({ present: false }), "desktop")).toBeUndefined();
    expect(await executeGameSelfTests(async () => ({ present: false }), "desktop", { required: true })).toMatchObject({
      id: "game_self_tests", mandatory: true, passed: false,
    });
    expect(await executeGameSelfTests(async () => ({ present: true, value: { ok: true, results: [{ name: "a", passed: true }] } }), "mobile")).toMatchObject({
      id: "game_self_tests", viewportId: "mobile", mandatory: true, passed: true,
    });

    // Real Chromium integration: passing async runSelfTests promotes; failing runSelfTests blocks promotion
    const makeSelfTestArtifact = async (dirName: string, mode: "async-pass" | "fail") => {
      const html = makeMiniHtmlGame({ includeHook: true }).replace(
        "recentEvents: [...state.recentEvents],",
        `recentEvents: [...state.recentEvents],`,
      ).replace(
        "objects: [],\n              };\n            },",
        `objects: [],\n              };\n            },\n            runSelfTests() {\n              return Promise.resolve(${
          mode === "async-pass"
            ? '{ ok: true, results: [{ name: "physics-bounds", passed: true }] }'
            : '{ ok: false, message: "wall collision failed", results: [{ name: "wall-collision", passed: false }] }'
        });\n            },`,
      );
      return buildArtifactFromHtml(path.join(tmpRoot, dirName), html);
    };

    const runner = new PlaywrightPlaytestRunner();
    const passArt = await makeSelfTestArtifact("selftest-pass", "async-pass");
    const passEv = await runner.run({
      artifact: passArt, profile: DUAL_PROFILE, seed: 0, startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-selftest-pass"),
    });
    expect(passEv.assertions.filter((a) => a.id === "game_self_tests")).toEqual([
      expect.objectContaining({ viewportId: "desktop", passed: true, mandatory: true }),
      expect.objectContaining({ viewportId: "mobile", passed: true, mandatory: true }),
    ]);
    expect(passEv.promotable).toBe(true);

    const failArt = await makeSelfTestArtifact("selftest-fail", "fail");
    const failEv = await runner.run({
      artifact: failArt, profile: DUAL_PROFILE, seed: 0, startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-selftest-fail"),
    });
    expect(failEv.assertions.filter((a) => a.id === "game_self_tests")).toEqual([
      expect.objectContaining({ viewportId: "desktop", passed: false, message: expect.stringContaining("wall collision failed") }),
      expect.objectContaining({ viewportId: "mobile", passed: false, message: expect.stringContaining("wall collision failed") }),
    ]);
    expect(failEv.promotable).toBe(false);
    expect(failEv.verificationLevel).toBe("failed");
  }, 60_000);

  async function buildRichCustom2d(dirName: string, opts: { audioMode: "real" | "silent-fake"; tinyTouchButton?: boolean }) {
    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <link rel="icon" href="data:," />
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; background: #102030; color: #fff; font-family: sans-serif; }
    canvas { display: block; width: 100vw; height: 100vh; }
    #btn-start, #btn-hud-restart { position: fixed; z-index: 10; padding: 12px 18px; }
    #btn-start { left: 20px; top: 20px; }
    #btn-hud-restart { right: 20px; top: 20px; }
    #touch-right {
      position: fixed; z-index: 10; left: 20px; bottom: 20px; touch-action: none;
      ${opts.tinyTouchButton ? "width: 24px; height: 24px; padding: 0; font-size: 10px;" : "width: 56px; height: 56px;"}
    }
    #touch-boost { position: fixed; z-index: 10; right: 20px; bottom: 20px; width: 64px; height: 64px; touch-action: none; }
  </style>
</head>
<body>
  <canvas id="c" width="640" height="360"></canvas>
  <button id="btn-start">Start</button>
  <button id="btn-hud-restart" hidden>Restart</button>
  <button id="touch-right" hidden>R</button>
  <button id="touch-boost" hidden>Boost</button>
  <script>
    const qs = new URLSearchParams(window.location.search);
    const seed = Number.parseInt(qs.get("seed") ?? "42", 10);
    const sceneId = qs.get("scene") || "custom-2d";
    const state = {
      phase: "menu", tick: 0, seed, sceneId,
      score: 0, hull: 3, maxHull: 3, ringsPassed: 0, upgradeCount: 0, boostCharge: 1,
      playerX: 160, playerY: 180, recentEvents: [], audioCueCount: 0, audioPeakDelta: 0,
    };
    const input = { right: false, boost: false };
    let audioCtx = null;
    let gainNode = null;
    const ensureAudio = () => {
      if (!audioCtx && typeof AudioContext !== "undefined") {
        audioCtx = new AudioContext();
        const osc = audioCtx.createOscillator();
        osc.frequency.value = 330;
        gainNode = audioCtx.createGain();
        gainNode.gain.value = ${opts.audioMode === "real" ? "0.25" : "0"};
        osc.connect(gainNode);
        gainNode.connect(audioCtx.destination);
        osc.start();
      }
      if (audioCtx && audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    };
    const triggerCue = () => {
      ensureAudio();
      state.audioCueCount += 1;
      state.audioPeakDelta = 0.25;
      if (gainNode && audioCtx) {
        gainNode.gain.value = ${opts.audioMode === "real" ? "0.25" : "0"};
      }
    };
    const btnStart = document.getElementById("btn-start");
    const btnRestart = document.getElementById("btn-hud-restart");
    const btnRight = document.getElementById("touch-right");
    const btnBoost = document.getElementById("touch-boost");
    btnStart.addEventListener("click", () => {
      state.phase = "playing";
      btnStart.hidden = true; btnRestart.hidden = false; btnRight.hidden = false; btnBoost.hidden = false;
      ensureAudio();
    });
    btnRestart.addEventListener("click", () => {
      state.phase = "playing"; state.tick = 0; state.score = 0; state.hull = 3;
      state.ringsPassed = 0; state.upgradeCount = 0; state.boostCharge = 1;
      state.playerX = 160; state.playerY = 180; state.recentEvents = ["game_restart"];
    });
    window.addEventListener("keydown", (e) => {
      if (e.code === "ArrowRight" || e.code === "KeyD") { input.right = true; triggerCue(); }
      if (e.code === "Space") { input.boost = true; triggerCue(); }
    });
    window.addEventListener("keyup", (e) => {
      if (e.code === "ArrowRight" || e.code === "KeyD") input.right = false;
      if (e.code === "Space") input.boost = false;
    });
    btnRight.addEventListener("pointerdown", () => { input.right = true; triggerCue(); });
    btnRight.addEventListener("pointerup", () => { input.right = false; });
    btnBoost.addEventListener("pointerdown", () => { input.boost = true; triggerCue(); });
    btnBoost.addEventListener("pointerup", () => { input.boost = false; });

    const ctx = document.getElementById("c").getContext("2d");
    function draw() {
      const grad = ctx.createLinearGradient(0, 0, 0, 360);
      grad.addColorStop(0, "#1d3557");
      grad.addColorStop(0.55, "#457b9d");
      grad.addColorStop(1, "#e9c46a");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 640, 360);
      for (let i = 0; i < 8; i++) {
        ctx.fillStyle = i % 2 === 0 ? "#2a9d8f" : "#264653";
        ctx.fillRect(((i * 95 - state.tick * 3) % 720 + 720) % 720 - 80, 210 + (i % 3) * 25, 64, 48);
      }
      ctx.fillStyle = "#e76f51";
      ctx.fillRect((state.playerX % 520), state.playerY - 30, 84, 56);
    }
    function loop() {
      if (state.phase === "playing") {
        state.tick += 1;
        state.playerY -= input.boost ? 5 : 2;
        if (input.right) { state.playerX += 6; state.score += 10; }
        if (input.boost && state.boostCharge >= 0.4) { state.boostCharge = Math.max(0, state.boostCharge - 0.5); state.recentEvents.push("boost"); }
        draw();
      }
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);
    window.__PRESSMAKE__ = {
      schemaVersion: 1,
      getSnapshot() {
        return {
          schemaVersion: 1, phase: state.phase, sceneId: state.sceneId, tick: state.tick, seed: state.seed,
          metrics: {
            score: state.score, hull: state.hull, maxHull: state.maxHull, ringsPassed: state.ringsPassed,
            upgradeCount: state.upgradeCount, boostCharge: state.boostCharge,
            playerX: Math.round(state.playerX * 10) / 10, playerY: Math.round(state.playerY * 10) / 10,
            audioMuted: false, audioUnlocked: true, audioContextState: audioCtx ? audioCtx.state : "running",
            audioCueCount: state.audioCueCount, audioPeakDelta: state.audioPeakDelta, audioOutputPeak: state.audioPeakDelta,
          },
          recentEvents: [...state.recentEvents], objects: [],
        };
      },
    };
  </script>
</body>
</html>`;
    return buildArtifactFromHtml(path.join(tmpRoot, dirName), html);
  }

  const custom2dProfile: PlaytestProfile = {
    ...DUAL_PROFILE,
    skeletonId: "blank",
    archetypeId: "custom-2d-runtime",
    defaultSeed: 42,
    defaultSceneId: "custom-2d",
  };

  it("verifies real host AnalyserNode audio on a custom 2D game", async () => {
    const runner = new PlaywrightPlaytestRunner();

    const realAudioArt = await buildRichCustom2d("custom-2d-real-audio", { audioMode: "real" });
    const realEv = await runner.run({
      artifact: realAudioArt, profile: custom2dProfile, seed: 42, startSceneId: "custom-2d",
      evidenceOutputDir: path.join(tmpRoot, "ev-custom-2d-real"),
    });
    expect(realEv.promotable).toBe(true);
    expect(realEv.qualityAssessment?.archetypeId).toBe("custom-2d-runtime");
    expect(realEv.qualityAssessment?.tier).toBe("deliverable");
    expect(realEv.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.detail).toContain("hostAudioVerified=true");
  }, 60_000);

  it("rejects custom 2D audio telemetry without audible host AnalyserNode output", async () => {
    const runner = new PlaywrightPlaytestRunner();
    const fakedAudioArt = await buildRichCustom2d("custom-2d-fake-audio", { audioMode: "silent-fake" });
    const fakeEv = await runner.run({
      artifact: fakedAudioArt, profile: custom2dProfile, seed: 42, startSceneId: "custom-2d",
      evidenceOutputDir: path.join(tmpRoot, "ev-custom-2d-fake"),
    });
    const fakeAudioDetail = fakeEv.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness")?.detail ?? "";
    expect(fakeAudioDetail).toContain("hostAudioVerified=false");
    expect(fakeAudioDetail).toMatch(/silent output/i);
    expect(fakeEv.qualityAssessment?.checks.find(c => c.id === "audio_responsiveness")?.passed).toBe(false);
    expect(fakeEv.promotable).toBe(false);
  }, 60_000);

  it("blocks undersized (<36px) touch controls on a custom 2D game", async () => {
    const runner = new PlaywrightPlaytestRunner();
    const tinyTouchArt = await buildRichCustom2d("custom-2d-tiny-touch", { audioMode: "real", tinyTouchButton: true });
    const tinyEv = await runner.run({
      artifact: tinyTouchArt, profile: custom2dProfile, seed: 42, startSceneId: "custom-2d",
      evidenceOutputDir: path.join(tmpRoot, "ev-custom-2d-tiny"),
    });
    expect(tinyEv.qualityAssessment?.tier).toBe("graybox_rejected");
    expect(tinyEv.qualityAssessment?.checks.find((c) => c.id === "visual_scene_craft_audit")).toMatchObject({
      required: true, passed: false,
    });
    expect(tinyEv.promotable).toBe(false);
  }, 60_000);

  it("replays locked regressionProbes per viewport (deduping experienceProbe) and blocks promotion when a secondary mechanic regresses", async () => {
    const buildRegressionFixture = async (dirName: string, opts: { breakShield: boolean }) => {
      const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <link rel="icon" href="data:," />
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; background: #0f172a; color: #fff; font-family: sans-serif; }
    canvas { display: block; width: 100vw; height: 100vh; }
    #btn-start, #btn-hud-restart { position: fixed; z-index: 10; padding: 12px 18px; }
    #btn-start { left: 20px; top: 20px; }
    #btn-hud-restart { right: 20px; top: 20px; }
    .action-btn {
      position: fixed; z-index: 10; bottom: 24px; width: 64px; height: 52px;
      touch-action: none; font-weight: bold;
    }
    [data-pm-action="primary-btn"] { left: 20px; }
    [data-pm-action="shield-btn"] { right: 20px; }
  </style>
</head>
<body>
  <canvas id="c" width="640" height="360"></canvas>
  <button id="btn-start">Start</button>
  <button id="btn-hud-restart" hidden>Restart</button>
  <button class="action-btn" data-pm-action="primary-btn" hidden>Beam</button>
  <button class="action-btn" data-pm-action="shield-btn" hidden>Shield</button>
  <script>
    const qs = new URLSearchParams(window.location.search);
    const seed = Number.parseInt(qs.get("seed") ?? "42", 10);
    const sceneId = qs.get("scene") || "cove-main";
    const state = {
      phase: "menu", tick: 0, seed, sceneId,
      score: 0, primaryActive: false, shieldActive: false, recentEvents: [],
    };
    const btnStart = document.getElementById("btn-start");
    const btnRestart = document.getElementById("btn-hud-restart");
    const btnPrimary = document.querySelector('[data-pm-action="primary-btn"]');
    const btnShield = document.querySelector('[data-pm-action="shield-btn"]');

    btnStart.addEventListener("click", () => {
      state.phase = "playing";
      btnStart.hidden = true;
      btnRestart.hidden = false;
      btnPrimary.hidden = false;
      btnShield.hidden = false;
    });
    btnRestart.addEventListener("click", () => {
      state.phase = "playing";
      state.tick = 0;
      state.score = 0;
      state.primaryActive = false;
      state.shieldActive = false;
      state.recentEvents = ["game_restart"];
    });
    const activatePrimary = () => {
      if (state.phase !== "playing") return;
      state.primaryActive = true;
      state.score += 10;
      state.recentEvents.push("primary_beam");
    };
    const activateShield = () => {
      if (state.phase !== "playing" || ${opts.breakShield}) return;
      state.shieldActive = true;
      state.score += 20;
      state.recentEvents.push("shield_up");
    };

    window.addEventListener("keydown", (e) => {
      if (!e.isTrusted) return;
      if (e.code === "KeyE") activatePrimary();
      if (e.code === "Space") activateShield();
    });
    btnPrimary.addEventListener("pointerdown", (e) => { if (e.isTrusted) activatePrimary(); });
    btnShield.addEventListener("pointerdown", (e) => { if (e.isTrusted) activateShield(); });

    const ctx = document.getElementById("c").getContext("2d");
    function draw() {
      const grad = ctx.createLinearGradient(0, 0, 0, 360);
      grad.addColorStop(0, "#1d3557");
      grad.addColorStop(1, "#e9c46a");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 640, 360);
      ctx.fillStyle = "#264653";
      ctx.fillRect(40, 220, 560, 80);
      if (state.primaryActive) {
        ctx.fillStyle = "#f43f5e";
        ctx.fillRect(100, 60, 240, 140);
      }
      if (state.shieldActive) {
        ctx.fillStyle = "#22d3ee";
        ctx.fillRect(360, 60, 200, 140);
      }
    }
    function loop() {
      if (state.phase === "playing") state.tick += 1;
      draw();
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);

    window.__PRESSMAKE__ = {
      schemaVersion: 1,
      getSnapshot() {
        return {
          schemaVersion: 1,
          phase: state.phase,
          sceneId: state.sceneId,
          tick: state.tick,
          seed: state.seed,
          metrics: {
            score: state.score,
            primaryActive: state.primaryActive,
            shieldActive: state.shieldActive,
          },
          recentEvents: [...state.recentEvents],
          objects: [],
        };
      },
    };
  </script>
</body>
</html>`;
      return buildArtifactFromHtml(path.join(tmpRoot, dirName), html);
    };

    const primaryProbe = {
      action: "Activate primary beam",
      expected: "Red beam panel lights up",
      metric: { name: "primaryActive", equals: true },
      desktop: [{ type: "key" as const, code: "KeyE" }],
      mobile: [{ type: "tap" as const, at: { target: "primary-btn" } }],
    };
    const secondaryProbe = {
      action: "Deploy shield",
      expected: "Cyan shield panel lights up",
      metric: { name: "shieldActive", equals: true },
      desktop: [{ type: "key" as const, code: "Space", holdMs: 120 }],
      mobile: [{ type: "tap" as const, at: { target: "shield-btn" } }],
    };
    const profile: PlaytestProfile = {
      ...DUAL_PROFILE,
      gameplayMode: "generic-interactive",
      experienceProbe: primaryProbe,
      regressionProbes: [primaryProbe, secondaryProbe],
    };
    const runner = new PlaywrightPlaytestRunner();

    // 1. All locked regression probes pass (and primaryProbe is deduplicated without duplicate replay).
    const goodArt = await buildRegressionFixture("reg-probes-good", { breakShield: false });
    const goodOut = path.join(tmpRoot, "ev-reg-good");
    const goodEv = await runner.run({
      artifact: goodArt,
      profile,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: goodOut,
    });
    expect(goodEv.promotable).toBe(true);
    expect(goodEv.regressionProbes).toEqual([primaryProbe, secondaryProbe]);
    const goodRegAssertions = goodEv.assertions.filter((a) => a.id === "regression_probes_replayed");
    expect(goodRegAssertions).toHaveLength(2);
    for (const a of goodRegAssertions) {
      expect(a).toMatchObject({
        mandatory: true,
        passed: true,
        message: "2/2 locked regression probes passed",
      });
      expect(a.screenshotPath).toBeTruthy();
    }
    expect(goodEv.contactSheetPaths.some((p) => p.endsWith("05-desktop-reg-2-action.png"))).toBe(true);
    expect(goodEv.contactSheetPaths.some((p) => p.endsWith("05-desktop-reg-1-action.png"))).toBe(false);
    const goodTrace = JSON.parse(await readFile(path.join(goodOut, "trace.json"), "utf8")) as {
      traceSteps: Array<{ viewportId: string; steps: Array<{ action: string; key?: string }> }>;
    };
    const desktopSteps = goodTrace.traceSteps.find((v) => v.viewportId === "desktop")?.steps ?? [];
    expect(desktopSteps.filter((s) => s.action === "key_down" && s.key === "KeyE")).toHaveLength(1);
    expect(desktopSteps.filter((s) => s.action === "key_down" && s.key === "Space")).toHaveLength(1);
    expect(
      evaluatePromotionGate(goodEv, profile, {
        artifactDigestHex: goodArt.artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: 42,
        startSceneId: "cove-main",
      }),
    ).toEqual({ promotable: true, reasons: [] });

    // 2. When the 2nd regression probe's feature breaks while primary experienceProbe still passes, block promotion!
    const brokenArt = await buildRegressionFixture("reg-probes-broken", { breakShield: true });
    const brokenEv = await runner.run({
      artifact: brokenArt,
      profile,
      seed: 42,
      startSceneId: "cove-main",
      evidenceOutputDir: path.join(tmpRoot, "ev-reg-broken"),
    });
    expect(brokenEv.promotable).toBe(false);
    expect(brokenEv.verificationLevel).toBe("failed");
    expect(brokenEv.assertions.filter((a) => a.id === "representative_action_replayed" && a.passed)).toHaveLength(2);
    const brokenRegAssertions = brokenEv.assertions.filter((a) => a.id === "regression_probes_replayed");
    expect(brokenRegAssertions).toHaveLength(2);
    for (const a of brokenRegAssertions) {
      expect(a.passed).toBe(false);
      expect(a.message).toContain('[#2 "Deploy shield"]');
    }
    const brokenGate = evaluatePromotionGate(brokenEv, profile, {
      artifactDigestHex: brokenArt.artifactDigestHex,
      testSuiteVersion: runner.suiteVersion,
      seed: 42,
      startSceneId: "cove-main",
    });
    expect(brokenGate.promotable).toBe(false);
    const diag = formatPlaytestFailureDiagnosisZh({
      stage: "playtest",
      reasons: brokenGate.reasons,
      evidence: brokenEv,
    });
    expect(diag.itemsZh.some((line) => line.includes("锁定回归探针") && line.includes("Deploy shield"))).toBe(true);
  }, 60_000);
});
