import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const desktopDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopDir, "../..");
const require = createRequire(import.meta.url);

if (process.env.PRESSMAKE_ELECTRON_110_INNER !== "1") {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-electron-110-osr-"));
  const userDataDir = path.join(tempRoot, "userData");
  const reportPath = path.join(tempRoot, "report.json");
  const bootstrapDir = path.join(tempRoot, "electron-bootstrap");
  try {
    await mkdir(bootstrapDir, { recursive: true });
    await writeFile(
      path.join(bootstrapDir, "package.json"),
      JSON.stringify({ name: "pressmake-electron-110-verify", version: "1.0.0", main: "main.cjs" }),
      "utf8",
    );
    await writeFile(
      path.join(bootstrapDir, "main.cjs"),
      `const { app } = require("electron");
const { pathToFileURL } = require("node:url");
if (process.env.PRESSMAKE_USER_DATA_DIR) {
  app.setPath("userData", process.env.PRESSMAKE_USER_DATA_DIR);
}
if (process.platform === "darwin" && app.dock && typeof app.dock.hide === "function") {
  app.dock.hide();
}
app.on("window-all-closed", (event) => {
  event.preventDefault();
});
app.whenReady().then(async () => {
  try {
    const mod = await import(pathToFileURL(process.env.PRESSMAKE_ELECTRON_110_SCRIPT).href);
    await mod.runElectron110Verification();
  } catch (err) {
    console.error("[verify-electron-110] bootstrap error:", err);
    app.exit(1);
  }
});
`,
      "utf8",
    );
    const electronBin = require("electron");
    const env = {
      ...process.env,
      PRESSMAKE_ELECTRON_110_INNER: "1",
      PRESSMAKE_ELECTRON_110_SCRIPT: __filename,
      PRESSMAKE_ELECTRON_110_REPORT: reportPath,
      PRESSMAKE_ELECTRON_110_WORK: tempRoot,
      PRESSMAKE_USER_DATA_DIR: userDataDir,
    };
    delete env.ELECTRON_RUN_AS_NODE;

    const spawnArgs = [
      bootstrapDir,
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
    ];
    const child = spawn(electronBin, spawnArgs, {
      cwd: desktopDir,
      env,
      stdio: "inherit",
    });

    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error("Real Electron 1.1.0 OSR verification timed out after 300s"));
      }, 300_000);
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code ?? 1);
      });
    });

    if (!existsSync(reportPath)) {
      throw new Error(`Electron 1.1.0 verification exited with code ${exitCode} without writing report`);
    }
    const report = JSON.parse(await readFile(reportPath, "utf8"));
    if (exitCode !== 0 || !report.ok) {
      throw new Error(`Electron 1.1.0 OSR verification FAILED:\n${JSON.stringify(report, null, 2)}`);
    }
    console.log(
      `PASS Electron 1.1.0 OSR (${report.electronVersion} ${report.platform}/${report.arch}): ${report.passedChecks.length} checks verified: ${report.passedChecks.join(", ")}`,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
  process.exit(0);
}

// ============================================================================
// Inner real Electron main-process verification
// ============================================================================
export async function runElectron110Verification() {
const { app } = await import("electron");
const workRoot = process.env.PRESSMAKE_ELECTRON_110_WORK || (await mkdtemp(path.join(os.tmpdir(), "pm-e110-inner-")));
const reportPath = process.env.PRESSMAKE_ELECTRON_110_REPORT || path.join(workRoot, "report.json");

const [
  { ElectronPlaytestRunner },
  protocolMod,
  protocolNodeMod,
  coreMod,
  vehicleFixturesMod,
  threeEngineMod,
  studioHostMod,
] = await Promise.all([
  import(new URL("../dist/main/electron-playtest.js", import.meta.url).href),
  import("@pressmake/protocol"),
  import("@pressmake/protocol/node"),
  import("@pressmake/core"),
  import(new URL("../../../packages/core/dist/vehicle-glb.fixture.js", import.meta.url).href),
  import("@pressmake/engine-three-3d"),
  import("@pressmake/studio-host"),
]);

const { PLAYTEST_SUITE_VERSION, evaluatePromotionGate } = protocolMod;
const { normalizeAndHashManifest, sha256Hex } = protocolNodeMod;
const { LocalLedger, processActorGlbInWorkspace } = coreMod;
const { buildRealisticF1ArticulatedGlb } = vehicleFixturesMod;
const { Three3DEngineAdapter } = threeEngineMod;
const { initStudioProject } = studioHostMod;

function assert(cond, message) {
  if (!cond) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function buildSealedHtmlArtifact(rootDir, name, html, includeThree = false, engineId = "three-3d") {
  const distDir = path.join(rootDir, name, "dist");
  await mkdir(distDir, { recursive: true });
  const files = [["index.html", Buffer.from(html, "utf8"), "text/html; charset=utf-8"]];
  if (includeThree) {
    const requireThree = createRequire(path.join(repoRoot, "packages/three-runtime/package.json"));
    const threeRoot = path.resolve(path.dirname(requireThree.resolve("three")), "..");
    for (const file of ["three.module.js", "three.core.js"]) {
      files.push([file, await readFile(path.join(threeRoot, "build", file)), "text/javascript"]);
    }
  }
  for (const [file, bytes] of files) await writeFile(path.join(distDir, file), bytes);
  const hashed = normalizeAndHashManifest({
    schemaVersion: 1,
    engineId,
    entry: "index.html",
    servingProfile: "standard-static",
    files: files.map(([file, bytes, contentType]) => ({
      path: file,
      bytes: bytes.byteLength,
      sha256Hex: sha256Hex(bytes),
      contentType,
    })),
    totalBytes: files.reduce((total, [, bytes]) => total + bytes.byteLength, 0),
  });
  return {
    manifest: hashed.canonicalManifest,
    artifactDigestHex: hashed.artifactDigestHex,
    artifactDigestLabel: hashed.artifactDigestLabel,
    outDir: distDir,
    durationMs: 2,
    warnings: [],
  };
}

function makeFixtureHtml(opts) {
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
    .obscure-shield { position: fixed; inset: 0; z-index: 50; background: rgba(0, 0, 0, 0.02); pointer-events: auto; }
    .obscure-shield[hidden] { display: none !important; }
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
    <button id="touch-gas" type="button" class="touch-btn" data-pm-action="move-forward" data-pm-control="throttle">GAS</button>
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
  <div id="obscure-shield" class="obscure-shield" hidden></div>
  <div id="shell-error" class="pm-orig-error" role="alert" data-pm-error="true" hidden>
    <div class="outcome-card">
      <h2>Runtime Error</h2>
      <button id="btn-error-restart" type="button">Restart</button>
    </div>
  </div>
  <script type="module">
    ${opts.wheelRigMode ? 'import * as THREE from "./three.module.js";' : ""}
    const qs = new URLSearchParams(location.search);
    const initialSeed = Number.parseInt(qs.get("seed") ?? "42", 10) || 42;
    const sceneId = qs.get("scene") || "circuit";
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
    const obscureShield = document.getElementById("obscure-shield");
    const btnOutcomeRestart = document.getElementById("btn-restart");
    const shellError = document.getElementById("shell-error");

    const hasTouchCapability = () =>
      (navigator.maxTouchPoints || 0) > 0 ||
      (typeof window.matchMedia === "function" &&
        (window.matchMedia("(pointer: coarse)").matches || window.matchMedia("(any-pointer: coarse)").matches));

    const updateTouchVisibility = () => {
      touchBar.hidden = state.phase !== "playing" || !hasTouchCapability();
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
      autoFinishAfterTick: Infinity,
      wheelSpinRad: 0,
      steerRad: 0,
      simLocked: false,
      recentEvents: [],
    };
    const input = { gas: false, right: false };

    let syncWheelSceneGraph = () => {};
    ${opts.wheelRigMode ? `
      const heroCar = new THREE.Group();
      const scene = new THREE.Scene();
      const wheelGroundGroup = new THREE.Group();
      scene.add(heroCar, wheelGroundGroup);
      const rig = { wheelGroundGroup, modelRoot: heroCar, mode: WHEEL_MODE === "fallback" ? "rim-accent-only" : "glb-wheels" };
      wheelGroundGroup.userData.pressmakeWheelRig = rig;
      window.__PRESSMAKE_VEHICLE_WHEEL_RIGS__ = [rig];
      const wheelPivots = [];
      const tireGeometry = new THREE.CylinderGeometry(0.35, 0.35, 0.4, 16).rotateZ(Math.PI / 2);
      const tireMaterial = new THREE.MeshStandardMaterial({ color: 0x262b32 });
      const caliperGeometry = new THREE.BoxGeometry(0.12, 0.2, 0.2);
      const caliperMaterial = new THREE.MeshStandardMaterial({ color: 0xdf4545 });
      for (const [role, x, z] of [["fl", -0.85, -1.5], ["fr", 0.85, -1.5], ["rl", -0.88, 1.45], ["rr", 0.88, 1.45]]) {
        const steer = new THREE.Group();
        const spin = new THREE.Group();
        steer.position.set(x, 0.35, z);
        steer.userData = { pressmakeWheelRole: "steer-pivot", pressmakeWheelSlot: role.toUpperCase() };
        spin.userData = { pressmakeWheelRole: "spin-pivot", pressmakeWheelSlot: role.toUpperCase() };
        const tire = new THREE.Mesh(tireGeometry, tireMaterial);
        if (WHEEL_MODE === "hidden-tires") tire.material.colorWrite = false;
        spin.add(tire);
        const caliper = new THREE.Mesh(caliperGeometry, caliperMaterial);
        caliper.userData = { pressmakeWheelRole: "caliper", pressmakeWheelSlot: role.toUpperCase() };
        (WHEEL_MODE === "spinning-caliper" ? spin : steer).add(caliper);
        steer.add(spin);
        wheelGroundGroup.add(steer);
        wheelPivots.push({ steer, spin, front: role.startsWith("f") });
      }
      syncWheelSceneGraph = () => {
        heroCar.position.z = state.carZ;
        wheelGroundGroup.position.z = state.carZ;
        for (const { steer, spin, front } of wheelPivots) {
          steer.rotation.y = front || WHEEL_MODE === "rear-steer" ? state.steerRad : 0;
          spin.rotation.x = WHEEL_MODE === "static" ? 0 : state.wheelSpinRad;
        }
      };
      window.__PRESSMAKE_SCENE_PROBE__ = { scene, getHeroObject: () => heroCar };
    ` : ""}

    const showOutcome = () => {
      shellOutcome.hidden = false;
      if (TERMINAL_MODE === "duplicate-dialog") customOutcome.hidden = false;
      if (TERMINAL_MODE === "obscured-restart") obscureShield.hidden = false;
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
      state.autoFinishAfterTick = Infinity;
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
      obscureShield.hidden = true;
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
        if (state.carZ <= state.finishZ || state.tick >= state.autoFinishAfterTick) {
          if (TERMINAL_MODE === "error-on-finish" || TERMINAL_MODE === "render-error-on-finish") {
            state.simLocked = true;
            console.error(TERMINAL_MODE === "error-on-finish"
              ? "[PM_SHELL_FRAME_ERROR] TypeError: ctx.setResult is not a function"
              : "[PM_SHELL_RENDER_ERROR] Scene rendering failed");
            shellError.hidden = false;
          } else {
            state.phase = "cleared";
            state.ringsPassed = 3;
            state.recentEvents = ["finish_crossed"];
            showOutcome();
          }
        }
      }
      const sky = ctx.createLinearGradient(0, 0, 0, canvas.height);
      sky.addColorStop(0, "#1d4ed8");
      sky.addColorStop(0.42, "#38bdf8");
      sky.addColorStop(0.5, "#f59e0b");
      sky.addColorStop(0.52, "#1f2937");
      sky.addColorStop(1, "#0f172a");
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const stripeOffset = (state.tick * 9 + Math.round(-state.carZ * 16)) % 48;
      for (let i = 0; i < 8; i++) {
        const y = 185 + i * 22 + (stripeOffset % 22);
        ctx.fillStyle = i % 2 === 0 ? "#ef4444" : "#f8fafc";
        ctx.fillRect(40 + i * 6, y, 28, 12);
        ctx.fillRect(canvas.width - 68 - i * 6, y, 28, 12);
        ctx.fillStyle = "#fde047";
        ctx.fillRect(canvas.width / 2 - 5, y, 10, 10);
      }
      const carX = Math.max(40, Math.min(canvas.width - 140, state.playerX * 1.4));
      const carY = Math.max(120, Math.min(canvas.height - 90, state.playerY));
      ctx.fillStyle = "#dc2626";
      ctx.fillRect(carX, carY, 96, 42);
      ctx.fillStyle = "#22d3ee";
      ctx.fillRect(carX + 18, carY + 8, 56, 20);
      ctx.fillStyle = "#10b981";
      ctx.fillRect(36 + ((state.tick * 4) % 180), 36, 110, 48);
      ctx.fillStyle = "#a855f7";
      ctx.fillRect(canvas.width - 180 - ((state.tick * 3) % 140), 48, 100, 42);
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
        if (TERMINAL_MODE === "setup-arms-auto-finish") {
          state.autoFinishAfterTick = state.tick + 18;
        } else {
          state.carZ = state.finishZ + 1.4;
        }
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

async function buildRealLaneCF1Artifact(rootDir) {
  const projectDir = path.join(rootDir, "real-c-f1-project");
  const init = await initStudioProject({
    targetDir: projectDir,
    name: "Electron Real C Wheel Rig",
    engineId: "three-3d",
    skeletonId: "blank",
    initialPrompt: "3D F1 racing car with articulated four-wheel rig",
    playtestSuiteVersion: PLAYTEST_SUITE_VERSION,
  });
  const modelsDir = path.join(init.workspaceDir, "assets", "models");
  await mkdir(modelsDir, { recursive: true });
  const rawArticulated = await buildRealisticF1ArticulatedGlb({ includeCalipers: true });
  await writeFile(path.join(modelsDir, "f1-source.glb"), rawArticulated);
  await processActorGlbInWorkspace({
    workspaceDir: init.workspaceDir,
    inputRelPath: "assets/models/f1-source.glb",
    outputRelPath: "assets/models/f1-hero.glb",
    role: "vehicle_prop",
    budgetTier: "hero",
    targetHeightMeters: 1.25,
    useBlender: false,
    separateDiscreteWheels: true,
  });

  const mainTs = `
import * as THREE from "three";
import { loadActorWithContract, type RuntimeActorContract } from "@pressmake/three-runtime/actor-loader";
import {
  createVehicleWheelRigController,
  type VehicleWheelRigController,
} from "@pressmake/three-runtime/capabilities/action-driving";

const qs = new URLSearchParams(location.search);
const initialSeed = Number.parseInt(qs.get("seed") ?? "42", 10) || 42;
const sceneId = qs.get("scene") || "circuit";

const style = document.createElement("style");
style.textContent = \`
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: #102034; }
  canvas { display: block; width: 100vw; height: 100vh; }
  #btn-start { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 140px; height: 48px; z-index: 20; background: #22d3ee; color: #04131c; border: none; border-radius: 10px; font-weight: 700; }
  #btn-hud-restart { position: fixed; top: 14px; right: 14px; min-width: 78px; height: 38px; z-index: 20; border-radius: 8px; background: #0f172a; color: #f8fafc; border: 1px solid #64748b; }
  .pm-orig-touch { position: fixed; left: 16px; right: 16px; bottom: 20px; display: flex; justify-content: space-between; pointer-events: none; z-index: 18; }
  .pm-orig-touch[hidden] { display: none !important; }
  .touch-btn { pointer-events: auto; min-width: 58px; min-height: 54px; border-radius: 12px; background: #0f172a; color: #f8fafc; border: 1px solid #38bdf8; touch-action: none; font-weight: 700; }
\`;
document.head.appendChild(style);

const canvas = document.createElement("canvas");
(document.getElementById("three-root") ?? document.body).appendChild(canvas);
const btnStart = document.createElement("button");
btnStart.id = "btn-start";
btnStart.type = "button";
btnStart.textContent = "Start";
document.body.appendChild(btnStart);
const btnRestart = document.createElement("button");
btnRestart.id = "btn-hud-restart";
btnRestart.type = "button";
btnRestart.textContent = "Restart";
btnRestart.hidden = true;
document.body.appendChild(btnRestart);

const touchBar = document.createElement("div");
touchBar.id = "touch-controls";
touchBar.className = "pm-orig-touch";
touchBar.hidden = true;
const btnSteerRight = document.createElement("button");
btnSteerRight.id = "touch-right";
btnSteerRight.type = "button";
btnSteerRight.className = "touch-btn";
btnSteerRight.dataset.pmAction = "move-right";
btnSteerRight.textContent = "RIGHT";
const btnGas = document.createElement("button");
btnGas.id = "touch-gas";
btnGas.type = "button";
btnGas.className = "touch-btn";
btnGas.dataset.pmAction = "move-forward";
btnGas.dataset.pmControl = "throttle";
btnGas.textContent = "GAS";
touchBar.append(btnSteerRight, btnGas);
document.body.appendChild(touchBar);

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
renderer.setSize(window.innerWidth || 1280, window.innerHeight || 720, false);
renderer.setClearColor(0x162b44, 1);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, (window.innerWidth || 1280) / (window.innerHeight || 720), 0.1, 200);
camera.position.set(0, 3.8, 7.5);
scene.add(new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.5));
const key = new THREE.DirectionalLight(0xfff5e6, 2.2);
key.position.set(6, 10, 5);
scene.add(key);

const road = new THREE.Mesh(
  new THREE.PlaneGeometry(40, 260),
  new THREE.MeshStandardMaterial({ color: 0x2a3444, roughness: 0.78 }),
);
road.rotation.x = -Math.PI / 2;
scene.add(road);

const ambientTrackMarkers: THREE.Mesh[] = [];
const curbColors = [0xef4444, 0xf8fafc, 0xf59e0b, 0x10b981, 0x38bdf8, 0xa855f7];
for (let i = 0; i < 16; i++) {
  const matL = new THREE.MeshStandardMaterial({ color: curbColors[i % curbColors.length], roughness: 0.45 });
  const matR = new THREE.MeshStandardMaterial({ color: curbColors[(i + 2) % curbColors.length], roughness: 0.45 });
  const curbL = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.35, 3.2), matL);
  curbL.position.set(-5.8, 0.18, 4 - i * 4.5);
  const curbR = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.35, 3.2), matR);
  curbR.position.set(5.8, 0.18, 4 - i * 4.5);
  scene.add(curbL, curbR);
  const banner = new THREE.Mesh(
    new THREE.BoxGeometry(2.6, 1.4, 0.3),
    new THREE.MeshStandardMaterial({ color: curbColors[(i + 3) % curbColors.length], emissive: curbColors[(i + 1) % curbColors.length], emissiveIntensity: 0.25 }),
  );
  banner.position.set((i % 2 === 0 ? -1 : 1) * 4.2, 2.2 + (i % 3) * 0.7, -2 - i * 3.8);
  scene.add(banner);
  ambientTrackMarkers.push(banner);
}
const skySun = new THREE.Mesh(
  new THREE.SphereGeometry(2.2, 20, 16),
  new THREE.MeshBasicMaterial({ color: 0xfde047 }),
);
skySun.position.set(-4.5, 6.2, -32);
scene.add(skySun);

const heroGroup = new THREE.Group();
scene.add(heroGroup);

let wheelController: VehicleWheelRigController | null = null;
let rigReady = false;

const actor = loadActorWithContract({
  glbUrl: "./assets/models/f1-hero.glb",
  contractUrl: "./assets/models/f1-hero.actor.json",
  draco: true,
  meshopt: true,
});
heroGroup.add(actor.container);
void actor.ready.then((loaded) => {
  wheelController = createVehicleWheelRigController({
    modelRoot: loaded.root,
    contract: loaded.contract as RuntimeActorContract | null,
    wheelMode: "auto",
    attachStationaryCalipers: true,
  });
  rigReady = true;
});

(window as unknown as Record<string, unknown>).__PRESSMAKE_SCENE_PROBE__ = {
  scene,
  camera,
  renderer,
  getHeroObject: () => heroGroup,
};

const state = {
  phase: "menu" as "menu" | "playing",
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
  steerRad: 0,
  recentEvents: [] as string[],
};
const input = { gas: false, right: false };

const hasTouch = () =>
  (navigator.maxTouchPoints || 0) > 0 ||
  (typeof window.matchMedia === "function" &&
    (window.matchMedia("(pointer: coarse)").matches || window.matchMedia("(any-pointer: coarse)").matches));
const syncTouchVisibility = () => {
  touchBar.hidden = state.phase !== "playing" || !hasTouch();
};

const resetState = () => {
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
  state.steerRad = 0;
  state.recentEvents = ["game_restart"];
  input.gas = false;
  input.right = false;
  heroGroup.position.set(0, 0, 0);
  wheelController?.reset();
  btnStart.hidden = true;
  btnRestart.hidden = false;
  syncTouchVisibility();
};

btnStart.addEventListener("click", () => {
  state.phase = "playing";
  btnStart.hidden = true;
  btnRestart.hidden = false;
  syncTouchVisibility();
});
btnRestart.addEventListener("click", resetState);

window.addEventListener("keydown", (e) => {
  if (e.code === "KeyW" || e.code === "ArrowUp" || e.code === "Space") input.gas = true;
  if (e.code === "KeyD" || e.code === "ArrowRight") input.right = true;
});
window.addEventListener("keyup", (e) => {
  if (e.code === "KeyW" || e.code === "ArrowUp" || e.code === "Space") input.gas = false;
  if (e.code === "KeyD" || e.code === "ArrowRight") input.right = false;
});
const bindHold = (el: HTMLElement, keyName: "gas" | "right") => {
  el.addEventListener("pointerdown", (e) => { e.preventDefault(); input[keyName] = true; });
  el.addEventListener("pointerup", () => { input[keyName] = false; });
  el.addEventListener("pointercancel", () => { input[keyName] = false; });
  el.addEventListener("touchstart", (e) => { e.preventDefault(); input[keyName] = true; }, { passive: false });
  el.addEventListener("touchend", () => { input[keyName] = false; });
};
bindHold(btnGas, "gas");
bindHold(btnSteerRight, "right");

const loop = () => {
  if (state.phase === "playing") {
    state.tick += 1;
    let deltaDist = 0;
    if (input.gas) {
      deltaDist = 0.28;
      state.carZ -= deltaDist;
      state.playerY -= 1.2;
      state.score += 5;
    }
    if (input.right) {
      state.playerX += 3.2;
      state.steerRad = Math.min(0.36, state.steerRad + 0.08);
    } else {
      state.steerRad *= 0.85;
    }
    heroGroup.position.set((state.playerX - 160) * 0.02, 0, state.carZ);
    wheelController?.step({ deltaDistance: deltaDist, steerAngle: state.steerRad });
    for (let i = 0; i < ambientTrackMarkers.length; i++) {
      const m = ambientTrackMarkers[i]!;
      m.position.x = Math.sin(state.tick * 0.14 + i) * 4.5;
      m.rotation.y = state.tick * 0.09 + i * 0.5;
    }
    skySun.position.x = Math.sin(state.tick * 0.08) * 6;
    camera.position.set(heroGroup.position.x, 3.8, heroGroup.position.z + 7.5);
    camera.lookAt(heroGroup.position.x, 0.5, heroGroup.position.z);
  }
  renderer.render(scene, camera);
  requestAnimationFrame(loop);
};
requestAnimationFrame(loop);

(window as unknown as Record<string, unknown>).__PRESSMAKE__ = {
  schemaVersion: 1,
  isReady: () => rigReady,
  getSnapshot: () => ({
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
  }),
};
`;
  await writeFile(path.join(init.workspaceDir, "src", "main.ts"), mainTs, "utf8");
  const adapter = new Three3DEngineAdapter();
  const val = await adapter.validate(init.workspaceDir, { timeoutMs: 60_000 });
  assert(val.ok, `Real Lane C F1 fixture failed validation: ${JSON.stringify(val.issues)}`);
  return adapter.build(init.workspaceDir, path.join(rootDir, "real-c-f1-dist"), { timeoutMs: 60_000 });
}

function makeBaseProfile(overrides = {}) {
  return {
    engineId: "three-3d",
    viewports: [
      { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
    ],
    bootTimeoutMs: 14_000,
    requiresWebGL: false,
    requireHardware3D: false,
    requireAudioResponse: false,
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

  const passedChecks = [];
  try {
    const runner = new ElectronPlaytestRunner();
    assert(runner.suiteVersion === "1.1.0" && runner.suiteVersion === PLAYTEST_SUITE_VERSION, "Expected suiteVersion 1.1.0");

    const finiteContract = {
      kind: "finite",
      outcomes: [
        {
          outcome: "cleared",
          action: "Accelerate from near-finish across the finish line",
          expected: "Crosses finish line via real input, renders single dialog, and restarts cleanly",
          setup: { hookId: "near_finish" },
          desktop: [{ type: "key", code: "KeyW", holdMs: 420 }],
          mobile: [{ type: "tap", at: { target: "move-forward" }, holdMs: 420 }],
          metric: { name: "ringsPassed", equals: 3 },
          settleMs: 350,
        },
      ],
    };

    // 1. Healthy finite terminal in BOTH desktop (mouse) and mobile (hasTouch) + fastSmoke routing check!
    const healthyArt = await buildSealedHtmlArtifact(workRoot, "term-healthy", makeFixtureHtml({ terminalMode: "healthy" }));
    const dualTermProfile = makeBaseProfile({
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      terminalPlaytest: finiteContract,
    });
    const healthyEv = await runner.run({
      artifact: healthyArt,
      profile: dualTermProfile,
      seed: 42,
      startSceneId: "circuit",
      evidenceOutputDir: path.join(workRoot, "ev-term-healthy"),
      evidenceBaseDir: workRoot,
      fastSmoke: true,
    });
    assert(healthyEv.testSuiteVersion === "1.1.0", `Expected 1.1.0, got ${healthyEv.testSuiteVersion}`);
    assert(
      healthyEv.verificationLevel === "gameplay_verified",
      `Expected full_gate gameplay_verified, got ${healthyEv.verificationLevel}: ${JSON.stringify({ assertions: healthyEv.assertions, terminal: healthyEv.terminalEvidence, quality: healthyEv.qualityAssessment, pageErrors: healthyEv.pageErrors, consoleErrors: healthyEv.consoleErrors })}`,
    );
    assert(healthyEv.promotable === true, `Healthy dual-viewport terminal failed: ${JSON.stringify({ assertions: healthyEv.assertions, terminal: healthyEv.terminalEvidence, pageErrors: healthyEv.pageErrors, consoleErrors: healthyEv.consoleErrors })}`);
    assert(healthyEv.terminalEvidence?.length === 2, "Expected 2 terminal evidence runs (desktop + mobile)");
    for (const run of healthyEv.terminalEvidence) {
      assert(run.passed && run.restartedCleanly && run.visibleOutcomeDialogCount === 1 && run.outcomeRestartClickable, `Invalid terminal run: ${JSON.stringify(run)}`);
      for (const [p, digest] of [
        [run.beforeScreenshotPath, run.beforeScreenshotSha256Hex],
        [run.outcomeScreenshotPath, run.outcomeScreenshotSha256Hex],
        [run.postRestartScreenshotPath, run.postRestartScreenshotSha256Hex],
      ]) {
        assert(Boolean(p && digest), `Missing terminal PNG/hash on ${run.viewportId}`);
        const bytes = await readFile(path.join(workRoot, p));
        assert(sha256Hex(bytes) === digest, `PNG hash mismatch for ${p}`);
      }
    }
    passedChecks.push("terminal_healthy_desktop_and_mobile");

    // 2. Rejects stale 1.0.0 evidence against 1.1.0 policy & upgrades ledger 1.0.0 -> 1.1.0 cleanly
    const staleGate = evaluatePromotionGate(
      { ...healthyEv, testSuiteVersion: "1.0.0", qualityAssessment: healthyEv.qualityAssessment ? { ...healthyEv.qualityAssessment, suiteVersion: "1.0.0" } : undefined },
      dualTermProfile,
      { artifactDigestHex: healthyArt.artifactDigestHex, testSuiteVersion: "1.1.0", seed: 42, startSceneId: "circuit" },
    );
    assert(staleGate.promotable === false, "Stale 1.0.0 evidence MUST be rejected against 1.1.0");
    const ledger = new LocalLedger(path.join(workRoot, "upgrade-check.sqlite"));
    try {
      ledger.createProject(
        {
          projectId: "proj-e110-upgrade",
          name: "Upgrade Check",
          engineId: "three-3d",
          skeletonId: "blank",
          servingProfile: "standard-static",
          createdAt: "2026-12-01T00:00:00.000Z",
        },
        { profile: dualTermProfile, expectedSuiteVersion: "1.0.0" },
      );
      ledger.registerProjectPolicy("proj-e110-upgrade", dualTermProfile, PLAYTEST_SUITE_VERSION);
      assert(ledger.getProjectPolicy("proj-e110-upgrade")?.expectedSuiteVersion === "1.1.0", "Ledger policy did not upgrade to 1.1.0");
    } finally {
      ledger.close();
    }
    passedChecks.push("stale_1_0_0_rejected_and_ledger_upgraded");

    // 3. Finite terminal negative controls (real Electron OSR!)
    const negativeTerminalProfile = {
      ...dualTermProfile,
      waivedConsolePatterns: ["PM_SHELL_FRAME_ERROR", "PM_SHELL_RENDER_ERROR", "setResult"],
    };
    for (const [badMode, expectedReason, errorCode] of [
      ["fake-setup-phase", /setup must leave/i],
      ["setup-arms-auto-finish", /without real gameplay input|also changed without input/i],
      ["duplicate-dialog", /dialog/i],
      ["obscured-restart", /obstructed/i],
      ["broken-restart", /did not return to playing/i],
      ["error-on-finish", /terminal real input replay failed/i, "PM_SHELL_FRAME_ERROR"],
      ["render-error-on-finish", /terminal real input replay failed/i, "PM_SHELL_RENDER_ERROR"],
    ]) {
      const badArt = await buildSealedHtmlArtifact(workRoot, `term-${badMode}`, makeFixtureHtml({ terminalMode: badMode }));
      const badEv = await runner.run({
        artifact: badArt,
        profile: negativeTerminalProfile,
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(workRoot, `ev-term-${badMode}`),
        evidenceBaseDir: workRoot,
      });
      assert(badEv.promotable === false, `Terminal negative control "${badMode}" MUST fail!`);
      assert(badEv.terminalEvidence?.length === 2 && badEv.terminalEvidence.every((run) =>
        !run.passed && expectedReason.test(run.failureReason ?? "")),
      `Wrong terminal failure for ${badMode}: ${JSON.stringify(badEv.terminalEvidence)}`);
      if (errorCode) {
        assert(dualTermProfile.viewports.every(({ id }) => badEv.consoleErrors.some((error) =>
          error.startsWith(`[${id}]`) && error.includes(errorCode))),
        `${errorCode} from both viewports must remain unwaived`);
      }
      passedChecks.push(`terminal_rejects_${badMode}`);
    }

    const missingPngDir = path.join(workRoot, "ev-term-unwritable");
    for (const vp of dualTermProfile.viewports) {
      await mkdir(path.join(missingPngDir, "frames", `06-${vp.id}-terminal-cleared-outcome.png`), { recursive: true });
    }
    const missingPngEv = await runner.run({
      artifact: healthyArt,
      profile: dualTermProfile,
      seed: 42,
      startSceneId: "circuit",
      evidenceOutputDir: missingPngDir,
      evidenceBaseDir: workRoot,
    });
    assert(!missingPngEv.promotable && missingPngEv.terminalEvidence?.length === 2 &&
      missingPngEv.terminalEvidence.every((run) => !run.passed && !run.outcomeScreenshotPath &&
        !run.outcomeScreenshotSha256Hex && /missing terminal.*screenshot/i.test(run.failureReason ?? "")) &&
      !missingPngEv.contactSheetPaths.some((file) => file.endsWith("terminal-cleared-outcome.png")),
    `Unwritable terminal PNG did not fail closed: ${JSON.stringify(missingPngEv.terminalEvidence)}`);
    passedChecks.push("terminal_rejects_unwritable_png");

    // 4. Real Lane C four-wheel rig end-to-end in BOTH desktop (keyboard) and mobile (hasTouch CDP) + fastSmoke routing!
    const realCArtifact = await buildRealLaneCF1Artifact(workRoot);
    const dualWheelProfile = makeBaseProfile({
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      requiresFourWheelRotation: true,
    });
    const realCEv = await runner.run({
      artifact: realCArtifact,
      profile: dualWheelProfile,
      seed: 42,
      startSceneId: "circuit",
      evidenceOutputDir: path.join(workRoot, "ev-wheel-real-c"),
      evidenceBaseDir: workRoot,
      fastSmoke: true,
    });
    assert(realCEv.testSuiteVersion === "1.1.0", "Expected 1.1.0 for real C wheel evidence");
    assert(
      realCEv.verificationLevel === "gameplay_verified",
      `Expected wheel profile to route fastSmoke to full_gate, got ${realCEv.verificationLevel}: ${JSON.stringify({ assertions: realCEv.assertions, wheel: realCEv.wheelRotationEvidence, quality: realCEv.qualityAssessment, consoleErrors: realCEv.consoleErrors, pageErrors: realCEv.pageErrors })}`,
    );
    assert(realCEv.promotable === true, `Real Lane C wheel rig failed on Electron OSR: ${JSON.stringify({ assertions: realCEv.assertions, wheel: realCEv.wheelRotationEvidence, consoleErrors: realCEv.consoleErrors, pageErrors: realCEv.pageErrors })}`);
    assert(realCEv.wheelRotationEvidence?.length === 2, "Expected 2 wheelRotationEvidence runs (desktop + mobile)");
    for (const vpId of ["desktop", "mobile"]) {
      const w = realCEv.wheelRotationEvidence.find((entry) => entry.viewportId === vpId);
      assert(Boolean(w && w.passed && w.wheelCount === 4 && !w.usedFallbackOrAccentOnly), `Invalid wheel evidence on ${vpId}: ${JSON.stringify(w)}`);
    }
    const missingMobileWheelGate = evaluatePromotionGate(
      { ...realCEv, wheelRotationEvidence: realCEv.wheelRotationEvidence.filter((w) => w.viewportId === "desktop") },
      dualWheelProfile,
      { artifactDigestHex: realCArtifact.artifactDigestHex, testSuiteVersion: "1.1.0", seed: 42, startSceneId: "circuit" },
    );
    assert(missingMobileWheelGate.promotable === false, "Missing mobile viewport wheel evidence MUST be rejected!");
    passedChecks.push("wheel_real_c_desktop_and_mobile");

    // 5. Four-wheel negative controls (real Electron OSR!)
    for (const badWheel of ["static", "fallback", "rear-steer", "spinning-caliper", "hidden-tires"]) {
      const badWheelArt = await buildSealedHtmlArtifact(
        workRoot,
        `wheel-${badWheel}`,
        makeFixtureHtml({ wheelRigMode: badWheel }),
        true,
      );
      const badWheelEv = await runner.run({
        artifact: badWheelArt,
        profile: dualWheelProfile,
        seed: 42,
        startSceneId: "circuit",
        evidenceOutputDir: path.join(workRoot, `ev-wheel-${badWheel}`),
        evidenceBaseDir: workRoot,
      });
      assert(badWheelEv.promotable === false, `Wheel negative control "${badWheel}" MUST fail!`);
      assert(badWheelEv.wheelRotationEvidence?.length === 2 && badWheelEv.wheelRotationEvidence.every((wheel) => !wheel.passed),
        `Wheel evidence for "${badWheel}" MUST fail on both viewports: ${JSON.stringify(badWheelEv.wheelRotationEvidence)}`);
      passedChecks.push(`wheel_rejects_${badWheel}`);
    }

    // 6. Legitimate Phaser 2D fastSmoke still works cleanly!
    const phaserHtml = `<!doctype html><html><body style="margin:0;background:#102034"><canvas id="c" width="640" height="360" style="width:100vw;height:100vh;display:block"></canvas><script>
      const c = document.getElementById("c"), ctx = c.getContext("2d");
      let tick = 0;
      const draw = () => { tick++; ctx.fillStyle = "#102840"; ctx.fillRect(0,0,640,360); ctx.fillStyle = "#38bdf8"; ctx.fillRect(40 + (tick % 80), 80, 120, 80); ctx.fillStyle = "#f59e0b"; ctx.fillRect(260, 120, 120, 90); requestAnimationFrame(draw); };
      requestAnimationFrame(draw);
      window.__PRESSMAKE__ = { schemaVersion: 1, getSnapshot: () => ({ schemaVersion: 1, phase: "playing", tick, seed: 42, sceneId: "main", metrics: { score: 0 }, recentEvents: [], objects: [] }) };
    </script></body></html>`;
    const phaserArt = await buildSealedHtmlArtifact(workRoot, "phaser-smoke", phaserHtml, false, "phaser-2d");
    const phaserSmokeEv = await runner.run({
      artifact: phaserArt,
      profile: {
        engineId: "phaser-2d",
        gameplayMode: "action",
        requiresPressMakeHook: true,
        requiresWebGL: false,
        requireHardware3D: false,
        allowSmokePromotion: false,
        bootTimeoutMs: 8_000,
        defaultSeed: 42,
        defaultSceneId: "main",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        mandatoryAssertions: ["boot_no_errors"],
        waivedConsolePatterns: [],
      },
      seed: 42,
      startSceneId: "main",
      evidenceOutputDir: path.join(workRoot, "ev-phaser-smoke"),
      evidenceBaseDir: workRoot,
      fastSmoke: true,
    });
    assert(phaserSmokeEv.testSuiteVersion === "1.1.0", "Expected 1.1.0 on Phaser fastSmoke");
    assert(phaserSmokeEv.verificationLevel === "boot_smoke_only" && phaserSmokeEv.promotable === true, `Phaser fastSmoke failed: ${JSON.stringify(phaserSmokeEv.assertions)}`);
    passedChecks.push("phaser_fast_smoke_preserved");

    await writeFile(
      reportPath,
      JSON.stringify(
        {
          ok: true,
          electronVersion: process.versions.electron,
          chromeVersion: process.versions.chrome,
          platform: process.platform,
          arch: process.arch,
          suiteVersion: runner.suiteVersion,
          passedChecks,
        },
        null,
        2,
      ),
      "utf8",
    );
    app.exit(0);
  } catch (err) {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    await writeFile(
      reportPath,
      JSON.stringify({ ok: false, error: message, passedChecks }, null, 2),
      "utf8",
    ).catch(() => {});
    console.error(message);
    app.exit(1);
  }
}
