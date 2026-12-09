import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { describe, expect, it } from "vitest";
import {
  evaluatePromotionGate,
  type BuiltArtifact,
  type PlaytestProfile,
  type TerminalPlaytest,
} from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { PlaywrightPlaytestRunner } from "./runner.js";
import { IN_PAGE_INSPECT_OUTCOME_UI_FN } from "./terminal-probe.js";
import { IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN, evaluateUiLayoutAudit } from "./ui-layout-audit.js";

async function buildSealedHtmlArtifact(rootDir: string, name: string, html: string): Promise<BuiltArtifact> {
  const distDir = path.join(rootDir, name, "dist");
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
  return {
    manifest: hashed.canonicalManifest,
    artifactDigestHex: hashed.artifactDigestHex,
    artifactDigestLabel: hashed.artifactDigestLabel,
    outDir: distDir,
    durationMs: 4,
    warnings: [],
  };
}

function makeThreeGameArtifactHtml(opts: {
  leakTouchOnDesktop?: boolean;
  throwShellFrameErrorAtTick?: number;
  terminalMode?: "healthy" | "error-on-finish" | "duplicate-dialog" | "broken-restart" | "fake-setup-phase";
  wheelRigMode?: "valid" | "static" | "fallback" | "rear-steer" | "spinning-caliper";
}): string {
  const leakTouch = Boolean(opts.leakTouchOnDesktop);
  const frameErrTick = opts.throwShellFrameErrorAtTick ?? 0;
  const terminalMode = opts.terminalMode ?? "healthy";
  const wheelMode = opts.wheelRigMode ?? "valid";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <link rel="icon" href="data:," />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; height: 100%; overflow: hidden; background: #102034; color: #f8fafc; font-family: system-ui, sans-serif; }
    canvas { display: block; width: 100vw; height: 100vh; }
    #btn-start { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 148px; height: 48px; z-index: 20; font-size: 16px; border-radius: 10px; background: #22d3ee; color: #04131c; border: none; font-weight: 700; }
    #btn-hud-restart { position: fixed; top: 14px; right: 14px; min-width: 78px; height: 38px; z-index: 20; border-radius: 8px; background: rgba(15, 23, 42, 0.85); color: #f8fafc; border: 1px solid rgba(148, 163, 184, 0.4); }
    .pm-orig-touch { position: fixed; left: 16px; right: 16px; bottom: 20px; display: flex; justify-content: space-between; pointer-events: none; z-index: 18; }
    .pm-orig-touch[hidden] { display: none !important; }
    .touch-btn { pointer-events: auto; min-width: 56px; min-height: 52px; border-radius: 12px; background: rgba(15, 23, 42, 0.85); color: #f8fafc; border: 1px solid rgba(56, 189, 248, 0.55); touch-action: none; font-weight: 700; }
    .pm-orig-outcome, .custom-outcome-modal { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(4, 9, 20, 0.72); z-index: 40; }
    .pm-orig-outcome[hidden], .custom-outcome-modal[hidden] { display: none !important; }
    .outcome-card { background: #0f172a; border: 1px solid rgba(56, 189, 248, 0.5); border-radius: 14px; padding: 24px 28px; text-align: center; min-width: 240px; }
    .outcome-card button { margin-top: 14px; min-width: 120px; height: 44px; border-radius: 10px; background: #38bdf8; color: #04131c; border: none; font-weight: 700; cursor: pointer; }
    .pm-orig-error { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(12, 10, 22, 0.88); z-index: 60; }
    .pm-orig-error[hidden] { display: none !important; }
  </style>
</head>
<body>
  <canvas id="game" width="640" height="360"></canvas>
  <button id="btn-start" type="button">Start</button>
  <button id="btn-hud-restart" type="button" hidden>Restart</button>
  <div id="touch-controls" class="pm-orig-touch" hidden>
    <button id="touch-right" type="button" class="touch-btn right" data-pm-action="move-right" data-pm-control="move-right">RIGHT</button>
    <button id="touch-gas" type="button" class="touch-btn" data-pm-action="touch-gas" data-pm-control="throttle">GAS</button>
  </div>
  <div id="shell-outcome" class="pm-orig-outcome" role="dialog" aria-modal="true" data-pm-outcome-owner="shell" hidden>
    <div class="outcome-card">
      <h2 id="outcome-title">Checkered Flag</h2>
      <p id="outcome-summary">Lap completed</p>
      <button id="btn-restart" type="button">Play Again</button>
    </div>
  </div>
  <div id="custom-outcome" class="custom-outcome-modal" role="dialog" aria-modal="true" data-pm-outcome-owner="custom" hidden>
    <div class="outcome-card">
      <h2>Duplicate Custom Modal</h2>
      <button id="btn-custom-restart" type="button">Restart</button>
    </div>
  </div>
  <div id="shell-error" class="pm-orig-error" role="alert" data-pm-error="true" hidden>
    <div class="outcome-card">
      <h2>Runtime Error</h2>
      <button id="btn-error-restart" type="button">Restart</button>
    </div>
  </div>
  <script>
    const qs = new URLSearchParams(location.search);
    const initialSeed = Number.parseInt(qs.get("seed") ?? "42", 10) || 42;
    const sceneId = qs.get("scene") || "circuit";
    const LEAK_TOUCH = ${JSON.stringify(leakTouch)};
    const FRAME_ERR_TICK = ${JSON.stringify(frameErrTick)};
    const TERMINAL_MODE = ${JSON.stringify(terminalMode)};
    const WHEEL_MODE = ${JSON.stringify(wheelMode)};

    const canvas = document.getElementById("game");
    const ctx = canvas.getContext("2d");
    const btnStart = document.getElementById("btn-start");
    const btnHudRestart = document.getElementById("btn-hud-restart");
    const touchBar = document.getElementById("touch-controls");
    const btnTouchSteer = document.getElementById("touch-right");
    const btnTouchGas = document.getElementById("touch-gas");
    const shellOutcome = document.getElementById("shell-outcome");
    const customOutcome = document.getElementById("custom-outcome");
    const btnOutcomeRestart = document.getElementById("btn-restart");
    const shellError = document.getElementById("shell-error");

    const hasTouchCapability = () =>
      (navigator.maxTouchPoints || 0) > 0 ||
      (typeof window.matchMedia === "function" &&
        (window.matchMedia("(pointer: coarse)").matches || window.matchMedia("(any-pointer: coarse)").matches));

    const updateTouchVisibility = () => {
      if (state.phase !== "playing") {
        touchBar.hidden = true;
        return;
      }
      touchBar.hidden = LEAK_TOUCH ? false : !hasTouchCapability();
    };

    const state = {
      phase: "menu",
      tick: 0,
      seed: initialSeed,
      sceneId,
      score: 0,
      hull: 3,
      maxHull: 3,
      ringsPassed: 0,
      upgradeCount: 0,
      boostCharge: 1,
      playerX: 160,
      playerY: 220,
      carZ: 0,
      finishZ: -50,
      wheelSpinRad: 0,
      steerRad: 0,
      simLocked: false,
      frameErrorLogged: false,
      recentEvents: [],
    };
    const input = { gas: false, right: false };

    // Live quaternion & scene-graph wheel rig for IN_PAGE_SAMPLE_WHEEL_RIG_FN
    const quatAxisAngle = (axis, rad) => {
      const s = Math.sin(rad / 2), c = Math.cos(rad / 2);
      return axis === "x" ? { x: s, y: 0, z: 0, w: c } : { x: 0, y: s, z: 0, w: c };
    };
    const quatMul = (a, b) => ({
      x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
      y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
      z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
      w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    });
    const matFromQuatPos = (q, tx, ty, tz) => {
      const { x, y, z, w } = q;
      const x2 = x + x, y2 = y + y, z2 = z + z;
      const xx = x * x2, xy = x * y2, xz = x * z2;
      const yy = y * y2, yz = y * z2, zz = z * z2;
      const wx = w * x2, wy = w * y2, wz = w * z2;
      return {
        elements: [
          1 - (yy + zz), xy + wz, xz - wy, 0,
          xy - wz, 1 - (xx + zz), yz + wx, 0,
          xz + wy, yz - wx, 1 - (xx + yy), 0,
          tx, ty, tz, 1,
        ],
      };
    };

    const wheelNodes = {};
    const makeWheel = (role, ox, oz) => {
      const isFallback = WHEEL_MODE === "fallback";
      const tireMesh = {
        type: "Mesh", isMesh: true, name: isFallback ? ("fallback_wheel_" + role + "_mesh") : ("tire_" + role), visible: true,
        geometry: { attributes: { position: { count: 160 } }, boundingBox: { min: { x: -0.2, y: -0.35, z: -0.35 }, max: { x: 0.2, y: 0.35, z: 0.35 } } },
        material: { type: "MeshStandardMaterial" },
        children: [],
      };
      const spinPivot = {
        type: "Group", name: isFallback ? ("fallback_wheel_" + role + "_spin_pivot") : ("wheel_" + role + "_spin_pivot"), visible: true,
        userData: isFallback ? { pressmakeWheelMode: "rim-accent-only", pressmakeWheelSpinPivot: true, pressmakeWheelRole: role } : { pressmakeWheelSpinPivot: true, pressmakeWheelRole: role },
        quaternion: { x: 0, y: 0, z: 0, w: 1 },
        matrixWorld: matFromQuatPos({ x: 0, y: 0, z: 0, w: 1 }, ox, 0.35, oz),
        children: [tireMesh],
      };
      const caliper = {
        type: "Mesh", isMesh: true, name: "brake_caliper_" + role, visible: true,
        userData: { pressmakeBrakeCaliper: true, pressmakeWheelRole: role },
        quaternion: { x: 0, y: 0, z: 0, w: 1 },
        matrixWorld: matFromQuatPos({ x: 0, y: 0, z: 0, w: 1 }, ox, 0.35, oz),
        geometry: { attributes: { position: { count: 48 } }, boundingBox: { min: { x: -0.06, y: -0.1, z: -0.1 }, max: { x: 0.06, y: 0.1, z: 0.1 } } },
        children: [],
      };
      const steerPivot = {
        type: "Group", name: isFallback ? ("fallback_wheel_" + role + "_steer_pivot") : ("wheel_" + role + "_steer_pivot"), visible: true,
        userData: { pressmakeWheelSteerPivot: true, pressmakeWheelRole: role },
        quaternion: { x: 0, y: 0, z: 0, w: 1 },
        matrixWorld: matFromQuatPos({ x: 0, y: 0, z: 0, w: 1 }, ox, 0.35, oz),
        children: WHEEL_MODE === "spinning-caliper" ? [spinPivot] : [spinPivot, caliper],
      };
      if (WHEEL_MODE === "spinning-caliper") {
        spinPivot.children.push(caliper);
        caliper.parent = spinPivot;
      } else {
        caliper.parent = steerPivot;
      }
      tireMesh.parent = spinPivot;
      spinPivot.parent = steerPivot;
      wheelNodes[role] = { steerPivot, spinPivot, caliper, ox, oz };
      return steerPivot;
    };

    const heroCar = {
      type: "Group",
      name: "F1HeroCar",
      visible: true,
      quaternion: { x: 0, y: 0, z: 0, w: 1 },
      matrixWorld: matFromQuatPos({ x: 0, y: 0, z: 0, w: 1 }, 0, 0, 0),
      children: [
        makeWheel("fl", -0.85, -1.5),
        makeWheel("fr", 0.85, -1.5),
        makeWheel("rl", -0.88, 1.45),
        makeWheel("rr", 0.88, 1.45),
      ],
    };
    const scene = { type: "Scene", visible: true, children: [heroCar] };
    heroCar.parent = scene;
    for (const c of heroCar.children) c.parent = heroCar;

    const syncWheelSceneGraph = () => {
      heroCar.matrixWorld = matFromQuatPos({ x: 0, y: 0, z: 0, w: 1 }, 0, 0, state.carZ);
      for (const role of ["fl", "fr", "rl", "rr"]) {
        const w = wheelNodes[role];
        const isFront = role === "fl" || role === "fr";
        const steerAngle = isFront || WHEEL_MODE === "rear-steer" ? state.steerRad : 0;
        const spinAngle = WHEEL_MODE === "static" ? 0 : state.wheelSpinRad;
        const steerQ = quatAxisAngle("y", steerAngle);
        const spinQ = quatAxisAngle("x", spinAngle);
        const spinWorldQ = quatMul(steerQ, spinQ);
        w.steerPivot.quaternion = steerQ;
        w.steerPivot.matrixWorld = matFromQuatPos(steerQ, w.ox, 0.35, state.carZ + w.oz);
        w.spinPivot.quaternion = spinQ;
        w.spinPivot.matrixWorld = matFromQuatPos(spinWorldQ, w.ox, 0.35, state.carZ + w.oz);
        if (WHEEL_MODE === "spinning-caliper") {
          w.caliper.quaternion = spinQ;
          w.caliper.matrixWorld = matFromQuatPos(spinWorldQ, w.ox, 0.35, state.carZ + w.oz);
        } else {
          w.caliper.quaternion = { x: 0, y: 0, z: 0, w: 1 };
          w.caliper.matrixWorld = matFromQuatPos(steerQ, w.ox, 0.35, state.carZ + w.oz);
        }
      }
    };
    window.__PRESSMAKE_SCENE_PROBE__ = { scene, getHeroObject: () => heroCar };

    const showOutcome = () => {
      shellOutcome.hidden = false;
      if (TERMINAL_MODE === "duplicate-dialog") {
        customOutcome.hidden = false;
      }
      updateTouchVisibility();
    };

    const resetRun = () => {
      state.phase = "playing";
      state.tick = 0;
      state.score = 0;
      state.hull = 3;
      state.ringsPassed = 0;
      state.upgradeCount = 0;
      state.boostCharge = 1;
      state.playerX = 160;
      state.playerY = 220;
      state.carZ = 0;
      state.wheelSpinRad = 0;
      state.steerRad = 0;
      state.simLocked = false;
      state.recentEvents = ["game_restart"];
      input.gas = false;
      input.right = false;
      btnStart.hidden = true;
      btnHudRestart.hidden = false;
      shellOutcome.hidden = true;
      customOutcome.hidden = true;
      shellError.hidden = true;
      syncWheelSceneGraph();
      updateTouchVisibility();
    };

    btnStart.addEventListener("click", () => {
      state.phase = "playing";
      btnStart.hidden = true;
      btnHudRestart.hidden = false;
      updateTouchVisibility();
    });
    btnHudRestart.addEventListener("click", resetRun);
    btnOutcomeRestart.addEventListener("click", () => {
      if (TERMINAL_MODE === "broken-restart") {
        // Broken restart: hides dialog but fails to reset tick / phase cleanly
        shellOutcome.hidden = true;
        return;
      }
      resetRun();
    });

    window.addEventListener("keydown", (e) => {
      if (e.code === "KeyW" || e.code === "ArrowUp" || e.code === "Space") input.gas = true;
      if (e.code === "KeyD" || e.code === "ArrowRight") input.right = true;
    });
    window.addEventListener("keyup", (e) => {
      if (e.code === "KeyW" || e.code === "ArrowUp" || e.code === "Space") input.gas = false;
      if (e.code === "KeyD" || e.code === "ArrowRight") input.right = false;
    });
    const bindHold = (el, key) => {
      el.addEventListener("pointerdown", (e) => { e.preventDefault(); input[key] = true; });
      el.addEventListener("pointerup", () => { input[key] = false; });
      el.addEventListener("pointercancel", () => { input[key] = false; });
      el.addEventListener("touchstart", (e) => { e.preventDefault(); input[key] = true; }, { passive: false });
      el.addEventListener("touchend", () => { input[key] = false; });
    };
    bindHold(btnTouchGas, "gas");
    bindHold(btnTouchSteer, "right");

    const loop = () => {
      if (state.phase === "playing" && !state.simLocked) {
        state.tick += 1;
        if (FRAME_ERR_TICK > 0 && state.tick >= FRAME_ERR_TICK) {
          state.simLocked = true;
          if (!state.frameErrorLogged) {
            state.frameErrorLogged = true;
            console.error("[PM_SHELL_FRAME_ERROR] TypeError: ctx.setResult is not a function");
          }
          shellError.hidden = false;
        } else {
          if (input.gas) {
            state.carZ -= 0.28;
            state.playerY -= 1.2;
            state.wheelSpinRad += 0.28 / 0.34;
            state.score += 5;
          }
          if (input.right) {
            state.playerX += 3.2;
            state.steerRad = Math.min(0.36, state.steerRad + 0.08);
          } else {
            state.steerRad *= 0.85;
          }
          syncWheelSceneGraph();
          if (state.carZ <= state.finishZ) {
            if (TERMINAL_MODE === "error-on-finish") {
              state.simLocked = true;
              console.error("[PM_SHELL_FRAME_ERROR] TypeError: ctx.setResult is not a function");
              shellError.hidden = false;
            } else {
              state.phase = "cleared";
              state.ringsPassed = 3;
              state.recentEvents = ["finish_crossed"];
              showOutcome();
            }
          }
        }
      }
      ctx.fillStyle = "#102840";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#22d3ee";
      ctx.fillRect(Math.max(0, Math.min(600, state.playerX)), Math.max(0, Math.min(330, state.playerY)), 28, 28);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);

    window.__PRESSMAKE__ = {
      schemaVersion: 1,
      prepareTerminalScenario(hookId) {
        if (hookId !== "near_finish") return false;
        if (TERMINAL_MODE === "fake-setup-phase") {
          state.phase = "cleared";
          showOutcome();
          return true;
        }
        state.carZ = state.finishZ + 1.4;
        syncWheelSceneGraph();
        return true;
      },
      getSnapshot() {
        return {
          schemaVersion: 1,
          phase: state.phase,
          tick: state.tick,
          seed: state.seed,
          sceneId: state.sceneId,
          recentEvents: [...state.recentEvents],
          metrics: {
            score: state.score,
            hull: state.hull,
            maxHull: state.maxHull,
            ringsPassed: state.ringsPassed,
            upgradeCount: state.upgradeCount,
            boostCharge: state.boostCharge,
            playerX: state.playerX,
            playerY: state.playerY,
            carZ: state.carZ,
          },
          objects: [],
        };
      },
    };
  </script>
</body>
</html>`;
}

function makeBaseProfile(overrides?: Partial<PlaytestProfile>): PlaytestProfile {
  return {
    engineId: "three-3d",
    viewports: [
      { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
    ],
    bootTimeoutMs: 12_000,
    requiresWebGL: false,
    requiresPressMakeHook: true,
    allowSmokePromotion: false,
    enforceDesktopNoTouchControls: true,
    mandatoryAssertions: [
      "boot_no_errors",
      "seed_and_scene_bound",
      "start_transitions_to_playing",
      "real_input_moves_player",
      "restart_resets_state_cleanly",
      "no_horizontal_overflow",
    ],
    defaultSeed: 42,
    defaultSceneId: "circuit",
    ...overrides,
  };
}

describe("Item 99 Lane A — Real Chromium Browser Gates", () => {
  it("verifies real createOriginalThreeGame runtime: capability-gated touch visibility, frame-error recovery, and single outcome owner", async () => {
    const { executablePath } = await resolveChromiumBinary();
    const runtimeDir = new URL("../../three-runtime/dist/", import.meta.url);
    const requireThree = createRequire(new URL("../../three-runtime/package.json", import.meta.url));
    const threeDir = path.dirname(path.dirname(requireThree.resolve("three")));
    const origin = "http://pressmake-f1-runtime.test";

    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      ...(executablePath ? { executablePath } : {}),
      args: chromiumRenderingArgs(true, false),
    });

    const mountRuntimePage = async (opts: {
      width: number;
      height: number;
      isMobile: boolean;
      hasTouch: boolean;
      outcomePresentation: "shell" | "custom";
    }) => {
      const context = await browser.newContext({
        viewport: { width: opts.width, height: opts.height },
        isMobile: opts.isMobile,
        hasTouch: opts.hasTouch,
      });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => {
        pageErrors.push(err.message);
      });
      await page.route(origin + "/**", async (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname.startsWith("/three/")) {
          await route.fulfill({ path: path.join(threeDir, pathname.slice("/three/".length)), contentType: "text/javascript" });
        } else if (pathname.startsWith("/runtime/")) {
          await route.fulfill({ body: await readFile(new URL(pathname.slice("/runtime/".length), runtimeDir)), contentType: "text/javascript" });
        } else {
          await route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
              <style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#08101c;}#custom-modal[hidden]{display:none !important;}</style>
              <script type="importmap">{"imports":{"three":"/three/build/three.module.js","three/addons/":"/three/examples/jsm/"}}</script>
            </head><body>
              <div id="app" style="position:fixed;inset:0;width:100%;height:100%;"></div>
              <div id="custom-modal" role="dialog" aria-modal="true" data-pm-outcome-owner="custom" hidden style="position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.7);z-index:50;">
                <div style="background:#111827;color:#fff;padding:24px;border-radius:12px;">
                  <h2>Custom Victory</h2>
                  <button id="btn-custom-restart" type="button" style="width:120px;height:44px;">Restart</button>
                </div>
              </div>
              <script type="module">
                import * as THREE from "three";
                import { createOriginalThreeGame } from "/runtime/original-game.js";

                window.__FAIL_NEXT_TICK__ = false;
                let gameCtx = null;
                const customModal = document.getElementById("custom-modal");
                const customRestart = document.getElementById("btn-custom-restart");

                const game = createOriginalThreeGame({
                  container: document.getElementById("app"),
                  title: "F1 Gate Test",
                  subtitle: "Runtime verification",
                  defaultSceneId: "circuit",
                  outcomePresentation: ${JSON.stringify(opts.outcomePresentation)},
                  touchActions: [
                    { id: "steer-left", label: "L", kind: "hold", side: "left" },
                    { id: "boost", label: "NITRO", kind: "button", side: "right" },
                  ],
                  customOutcome: ${opts.outcomePresentation === "custom" ? `{
                    getRootElement: () => customModal,
                    getRestartButton: () => customRestart,
                    sync({ phase }) { customModal.hidden = phase !== "cleared" && phase !== "failed"; },
                  }` : "undefined"},
                  onInit(ctx) {
                    gameCtx = ctx;
                    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x38bdf8 }));
                    ctx.scene.add(mesh);
                  },
                  onReset() { customModal.hidden = true; },
                  onFixedStep() {
                    if (window.__FAIL_NEXT_TICK__) {
                      throw new TypeError("ctx.setResult is not a function");
                    }
                  },
                  getMetrics: (ctx) => ({ score: ctx.tick }),
                  getObjects: () => [],
                });
                customRestart.addEventListener("click", () => gameCtx?.restart());
                window.__TEST_TRIGGER_OUTCOME__ = (phase) => gameCtx?.setPhase(phase);
                window.__TEST_GAME__ = game;
              </script>
            </body></html>`,
          });
        }
      });
      await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
      await page.waitForSelector("#btn-start", { state: "visible", timeout: 8000 }).catch((e) => {
        throw new Error(`${e instanceof Error ? e.message : String(e)} | pageErrors=${JSON.stringify(pageErrors)} | consoleErrors=${JSON.stringify(consoleErrors)}`);
      });
      await page.click("#btn-start");
      await page.waitForTimeout(160);
      return { context, page, consoleErrors, pageErrors };
    };

    try {
      // 1. Desktop 1280x720 (hasTouch: false) & narrow 720x600 (hasTouch: false): touch controls MUST stay hidden!
      for (const [w, h] of [[1280, 720], [720, 600]] as const) {
        const { context, page, consoleErrors } = await mountRuntimePage({
          width: w, height: h, isMobile: false, hasTouch: false, outcomePresentation: "shell",
        });
        try {
          const touchVisible = await page.locator(".pm-orig-touchbar").isVisible();
          expect(touchVisible, `touch bar hidden at ${w}x${h} non-touch`).toBe(false);
          const rawAudit = await page.evaluate(IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN);
          const layout = evaluateUiLayoutAudit(rawAudit, {
            viewport: "desktop",
            hasTouch: false,
            enforceDesktopNoTouchControls: true,
            phase: "playing",
          });
          expect(layout?.findings?.some((f) => f.code === "DESKTOP_TOUCH_CONTROLS_LEAKED")).toBe(false);

          // Test frame error catch -> single console.error + accessible alert + clean recovery on restart!
          if (w === 1280) {
            await page.evaluate("window.__FAIL_NEXT_TICK__ = true");
            await page.waitForTimeout(220);
            const shellErrs = consoleErrors.filter((m) => m.includes("PM_SHELL_FRAME_ERROR"));
            expect(shellErrs).toHaveLength(1);
            expect(await page.locator('.pm-orig-error[role="alert"]').isVisible()).toBe(true);
            const lockedTick1 = await page.evaluate(() => (window as unknown as { __PRESSMAKE__: { getSnapshot: () => { tick: number } } }).__PRESSMAKE__.getSnapshot().tick);
            await page.waitForTimeout(120);
            const lockedTick2 = await page.evaluate(() => (window as unknown as { __PRESSMAKE__: { getSnapshot: () => { tick: number } } }).__PRESSMAKE__.getSnapshot().tick);
            expect(lockedTick2).toBe(lockedTick1);

            await page.evaluate("window.__FAIL_NEXT_TICK__ = false");
            await page.click("#btn-error-restart");
            await page.waitForTimeout(180);
            expect(await page.locator('.pm-orig-error[role="alert"]').isVisible()).toBe(false);
            const recoveredTick = await page.evaluate(() => (window as unknown as { __PRESSMAKE__: { getSnapshot: () => { tick: number } } }).__PRESSMAKE__.getSnapshot().tick);
            expect(recoveredTick).toBeGreaterThan(0);

            // Shell outcome owner: exactly 1 visible outcome dialog
            await page.evaluate("window.__TEST_TRIGGER_OUTCOME__('cleared')");
            await page.waitForTimeout(80);
            const shellInspect = await page.evaluate(IN_PAGE_INSPECT_OUTCOME_UI_FN) as {
              visibleOutcomeDialogCount: number;
              outcomeOwner: string;
              restartButton: { clickable: boolean } | null;
            };
            expect(shellInspect.visibleOutcomeDialogCount).toBe(1);
            expect(shellInspect.outcomeOwner).toBe("shell");
            expect(shellInspect.restartButton?.clickable).toBe(true);
          }
        } finally {
          await context.close();
        }
      }

      // 2. Mobile 390x844 (hasTouch: true) & Hybrid 1280x720 (hasTouch: true): touch controls visible + custom outcome owner hides shell modal!
      for (const vp of [
        { width: 390, height: 844, isMobile: true, hasTouch: true },
        { width: 1280, height: 720, isMobile: false, hasTouch: true },
      ]) {
        const { context, page } = await mountRuntimePage({ ...vp, outcomePresentation: "custom" });
        try {
          expect(await page.locator(".pm-orig-touchbar").isVisible()).toBe(true);
          await page.evaluate("window.__TEST_TRIGGER_OUTCOME__('cleared')");
          await page.waitForTimeout(80);
          const customInspect = await page.evaluate(IN_PAGE_INSPECT_OUTCOME_UI_FN) as {
            visibleOutcomeDialogCount: number;
            outcomeOwner: string;
            restartButton: { clickable: boolean } | null;
          };
          expect(customInspect.visibleOutcomeDialogCount).toBe(1);
          expect(customInspect.outcomeOwner).toBe("custom");
          expect(customInspect.restartButton?.clickable).toBe(true);
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("PlaywrightPlaytestRunner fails on [PM_SHELL_FRAME_ERROR] even when waivedConsolePatterns tries to waive everything", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pm-f1-frame-err-"));
    try {
      const art = await buildSealedHtmlArtifact(tmpDir, "err", makeThreeGameArtifactHtml({ throwShellFrameErrorAtTick: 6 }));
      const profile = makeBaseProfile({ waivedConsolePatterns: [".*", "PM_SHELL_FRAME_ERROR"] });
      const runner = new PlaywrightPlaytestRunner();
      const ev = await runner.run({
        artifact: art,
        profile,
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(tmpDir, "ev"),
      });
      expect(ev.consoleErrors.some((m) => m.includes("PM_SHELL_FRAME_ERROR"))).toBe(true);
      expect(ev.promotable).toBe(false);
      const gate = evaluatePromotionGate(ev, profile, {
        artifactDigestHex: art.artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: 42,
        startSceneId: "circuit",
      });
      expect(gate.promotable).toBe(false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 45_000);

  it("PlaywrightPlaytestRunner blocks DESKTOP_TOUCH_CONTROLS_LEAKED on 1280x720 and narrow 720x600 non-touch, while passing capability-gated desktop + mobile", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pm-f1-touch-leak-"));
    try {
      const runner = new PlaywrightPlaytestRunner();
      const leakedArt = await buildSealedHtmlArtifact(tmpDir, "leaked", makeThreeGameArtifactHtml({ leakTouchOnDesktop: true }));

      // 1. Standard 1280x720 non-touch desktop leak -> BLOCKED
      const desktopProfile = makeBaseProfile();
      const leakedDesktopEv = await runner.run({
        artifact: leakedArt,
        profile: desktopProfile,
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(tmpDir, "ev-leaked-1280"),
      });
      expect(leakedDesktopEv.promotable).toBe(false);
      const desktopUiAssertion = leakedDesktopEv.assertions.find((a) => a.id === "ui_layout_audit" && a.viewportId === "desktop");
      expect(desktopUiAssertion?.passed).toBe(false);
      expect(desktopUiAssertion?.message).toContain("DESKTOP_TOUCH_CONTROLS_LEAKED");
      expect(leakedDesktopEv.uiLayoutAudit?.[0]?.dimensions.touchErgonomics).toBe("failed");

      // 2. Narrow 720x600 non-touch desktop leak -> STILL BLOCKED
      const narrowProfile = makeBaseProfile({
        viewports: [{ id: "desktop", width: 720, height: 600, isMobile: false, hasTouch: false }],
      });
      const leakedNarrowEv = await runner.run({
        artifact: leakedArt,
        profile: narrowProfile,
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(tmpDir, "ev-leaked-720"),
      });
      expect(leakedNarrowEv.promotable).toBe(false);
      const narrowUiAssertion = leakedNarrowEv.assertions.find((a) => a.id === "ui_layout_audit" && a.viewportId === "desktop");
      expect(narrowUiAssertion?.passed).toBe(false);
      expect(narrowUiAssertion?.message).toContain("DESKTOP_TOUCH_CONTROLS_LEAKED");

      // 3. Capability-gated clean artifact on desktop + mobile -> PASSES!
      const cleanArt = await buildSealedHtmlArtifact(tmpDir, "clean", makeThreeGameArtifactHtml({ leakTouchOnDesktop: false }));
      const dualProfile = makeBaseProfile({
        viewports: [
          { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
          { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
        ],
      });
      const cleanEv = await runner.run({
        artifact: cleanArt,
        profile: dualProfile,
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(tmpDir, "ev-clean"),
      });
      const cleanGate = evaluatePromotionGate(cleanEv, dualProfile, {
        artifactDigestHex: cleanArt.artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: 42,
        startSceneId: "circuit",
      });
      expect(cleanGate.promotable, cleanGate.reasons.join(" | ")).toBe(true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 90_000);

  it("PlaywrightPlaytestRunner finite terminalPlaytest passes real finish-cross + single dialog + restart, and blocks error/duplicate-dialog/broken-restart/fake-setup", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pm-f1-terminal-"));
    try {
      const runner = new PlaywrightPlaytestRunner();
      const finiteContract: TerminalPlaytest = {
        kind: "finite",
        requireRestartAfterOutcome: true,
        outcomes: [
          {
            outcome: "cleared",
            action: "Drive forward across the checkered finish line",
            expected: "Enter cleared phase with single outcome dialog and restart cleanly",
            setup: { hookId: "near_finish" },
            settleMs: 600,
            desktop: [{ type: "key", code: "KeyW", holdMs: 550 }],
            mobile: [{ type: "tap", at: { target: "touch-gas" }, holdMs: 550 }],
          },
        ],
      };

      // 1. Happy path across desktop + mobile
      const healthyArt = await buildSealedHtmlArtifact(tmpDir, "healthy", makeThreeGameArtifactHtml({ terminalMode: "healthy" }));
      const dualTerminalProfile = makeBaseProfile({
        viewports: [
          { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
          { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
        ],
        terminalPlaytest: finiteContract,
      });
      const healthyEv = await runner.run({
        artifact: healthyArt,
        profile: dualTerminalProfile,
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(tmpDir, "ev-healthy"),
      });
      const healthyGate = evaluatePromotionGate(healthyEv, dualTerminalProfile, {
        artifactDigestHex: healthyArt.artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: 42,
        startSceneId: "circuit",
      });
      expect(healthyGate.promotable, healthyGate.reasons.join(" | ")).toBe(true);
      expect(healthyEv.terminalEvidence).toHaveLength(2);
      for (const run of healthyEv.terminalEvidence ?? []) {
        expect(run.passed).toBe(true);
        expect(run.visibleOutcomeDialogCount).toBe(1);
        expect(run.restartedCleanly).toBe(true);
        expect(run.consoleErrorCount).toBe(0);
        expect(run.pageErrorCount).toBe(0);
      }

      // 2. All 4 negative failure modes MUST FAIL gate!
      const singleTerminalProfile = makeBaseProfile({ terminalPlaytest: finiteContract });
      for (const mode of ["error-on-finish", "duplicate-dialog", "broken-restart", "fake-setup-phase"] as const) {
        const badArt = await buildSealedHtmlArtifact(tmpDir, mode, makeThreeGameArtifactHtml({ terminalMode: mode }));
        const badEv = await runner.run({
          artifact: badArt,
          profile: singleTerminalProfile,
          seed: 42,
          startSceneId: "circuit",
          evidenceOutputDir: path.join(tmpDir, `ev-${mode}`),
        });
        const badGate = evaluatePromotionGate(badEv, singleTerminalProfile, {
          artifactDigestHex: badArt.artifactDigestHex,
          testSuiteVersion: runner.suiteVersion,
          seed: 42,
          startSceneId: "circuit",
        });
        expect(badGate.promotable, `terminal failure mode ${mode} must be rejected`).toBe(false);
        const termRun = badEv.terminalEvidence?.[0];
        expect(termRun?.passed, `terminal run for ${mode} must fail`).toBe(false);
        if (mode === "duplicate-dialog") {
          expect(termRun?.visibleOutcomeDialogCount).toBe(2);
        }
        if (mode === "broken-restart") {
          expect(termRun?.restartedCleanly).toBe(false);
        }
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("PlaywrightPlaytestRunner requiresFourWheelRotation passes real 4-wheel spin/steer/stationary-caliper rig and rejects static/fallback/rear-steer/spinning-caliper", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pm-f1-wheels-"));
    try {
      const runner = new PlaywrightPlaytestRunner();
      const wheelProfile = makeBaseProfile({ requiresFourWheelRotation: true });

      // 1. Positive articulated 4-wheel rig
      const goodArt = await buildSealedHtmlArtifact(tmpDir, "valid-wheels", makeThreeGameArtifactHtml({ wheelRigMode: "valid" }));
      const goodEv = await runner.run({
        artifact: goodArt,
        profile: wheelProfile,
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(tmpDir, "ev-valid-wheels"),
      });
      const goodGate = evaluatePromotionGate(goodEv, wheelProfile, {
        artifactDigestHex: goodArt.artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: 42,
        startSceneId: "circuit",
      });
      expect(goodGate.promotable, goodGate.reasons.join(" | ")).toBe(true);
      expect(goodEv.wheelRotationEvidence?.[0]).toMatchObject({
        viewportId: "desktop",
        wheelCount: 4,
        usedFallbackOrAccentOnly: false,
        caliperSteerFollowsFront: true,
        passed: true,
      });

      // 2. All 4 negative wheel rigs MUST FAIL
      for (const badMode of ["static", "fallback", "rear-steer", "spinning-caliper"] as const) {
        const badArt = await buildSealedHtmlArtifact(tmpDir, badMode, makeThreeGameArtifactHtml({ wheelRigMode: badMode }));
        const badEv = await runner.run({
          artifact: badArt,
          profile: wheelProfile,
          seed: 42,
          startSceneId: "circuit",
          evidenceOutputDir: path.join(tmpDir, `ev-${badMode}`),
        });
        const badGate = evaluatePromotionGate(badEv, wheelProfile, {
          artifactDigestHex: badArt.artifactDigestHex,
          testSuiteVersion: runner.suiteVersion,
          seed: 42,
          startSceneId: "circuit",
        });
        expect(badGate.promotable, `wheel mode ${badMode} must be rejected`).toBe(false);
        expect(badEv.wheelRotationEvidence?.[0]?.passed, `wheel evidence for ${badMode} must fail`).toBe(false);
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 120_000);
});
