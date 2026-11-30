import Phaser from "phaser";
import assetsManifest from "./assets.manifest.json";
import configFile from "./config.json";
import { DashAudio } from "./game/audio.js";
import { PixelDashScene } from "./game/phaserScene.js";
import { initDormantPreviewBridge, type TuningSpecLike } from "./game/previewBridge.js";
import {
  DASH_UPGRADES,
  PixelDashSim,
  type DashTuningValues,
  type SimEvent,
  type SimInput,
} from "./game/sim.js";

const initialValues = configFile.values as DashTuningValues;
const params = new URLSearchParams(window.location.search);
const rawSeed = params.get("seed");
const parsedSeed = rawSeed !== null && /^-?\d+$/.test(rawSeed.trim()) ? Number.parseInt(rawSeed.trim(), 10) : 42;
const initialSeed = Number.isSafeInteger(parsedSeed) ? parsedSeed : 42;

const requestedScene = params.get("scene");
if (requestedScene !== null && requestedScene !== "rooftop-run") {
  throw new Error(`Unknown Pixel Dash scene "${requestedScene}" (expected "rooftop-run")`);
}

const heroSlot = assetsManifest.slots.find((s) => s.slotId === "hero-fox");
const backdropSlot = assetsManifest.slots.find((s) => s.slotId === "title-backdrop");

const sim = new PixelDashSim(initialValues, initialSeed);
const audio = new DashAudio();
const input: SimInput = { left: false, right: false, jump: false, dash: false };

function clearInputs(): void {
  input.left = input.right = input.jump = input.dash = false;
}

function readInputs(): SimInput {
  if (!input.dash) return input;
  input.dash = false;
  return { ...input, dash: true };
}

function queueDash(): void {
  if (sim.state.phase === "playing") input.dash = true;
}

const shellEl = document.getElementById("game-shell")!;
const menuEl = document.getElementById("overlay-menu")!;
const hudEl = document.getElementById("hud")!;
const upgradeEl = document.getElementById("overlay-upgrade")!;
const upgradeListEl = document.getElementById("upgrade-list")!;
const endEl = document.getElementById("overlay-end")!;
const touchEl = document.getElementById("touch-controls")!;

const lanternsEl = document.getElementById("hud-lanterns")!;
const scoreEl = document.getElementById("hud-score")!;
const hullEl = document.getElementById("hud-hull")!;
const boostFillEl = document.getElementById("hud-boost-fill")!;
const toastEl = document.getElementById("hud-toast")!;
const endEyebrowEl = document.getElementById("end-eyebrow")!;
const endTitleEl = document.getElementById("end-title")!;
const endStatsEl = document.getElementById("end-stats")!;

let toastTimer: number | undefined;
function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toastEl.hidden = true; }, 1400);
}

function syncUI(): void {
  const s = sim.state;
  shellEl.setAttribute("data-phase", s.phase);
  menuEl.hidden = s.phase !== "menu";
  hudEl.hidden = s.phase === "menu";
  upgradeEl.hidden = s.phase !== "upgrade";
  endEl.hidden = s.phase !== "cleared" && s.phase !== "failed";
  touchEl.hidden = !(s.phase === "playing" && (window.innerWidth <= 768 || navigator.maxTouchPoints > 0));

  lanternsEl.textContent = `${s.lanternsCollected} / ${s.totalLanterns}`;
  scoreEl.textContent = String(s.score);
  hullEl.textContent = "♥".repeat(s.hull) + "♡".repeat(Math.max(0, s.maxHull - s.hull));
  boostFillEl.style.width = `${sim.boostCharge * 100}%`;

  if (s.phase === "cleared") {
    endEyebrowEl.textContent = "BELL TOWER REACHED";
    endTitleEl.textContent = "敲响月光钟楼";
    endStatsEl.textContent = `最终得分 ${s.score} · 收集 ${s.lanternsCollected}/${s.totalLanterns} 盏纸灯笼`;
  } else if (s.phase === "failed") {
    endEyebrowEl.textContent = "ROOFTOP FALL";
    endTitleEl.textContent = "夜跑体力耗尽";
    endStatsEl.textContent = `本局得分 ${s.score} · 收集 ${s.lanternsCollected}/${s.totalLanterns} 盏纸灯笼，调整节奏再来！`;
  }
}

function renderUpgradeChoices(): void {
  upgradeListEl.innerHTML = "";
  for (const up of DASH_UPGRADES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "upgrade-btn";
    btn.dataset.upgradeId = up.id;
    const title = document.createElement("strong");
    title.textContent = up.title;
    const desc = document.createElement("span");
    desc.textContent = up.desc;
    btn.append(title, desc);
    btn.addEventListener("click", () => {
      audio.unlock();
      handleEvents(sim.selectUpgrade(up.id));
    });
    upgradeListEl.appendChild(btn);
  }
}

function handleEvents(events: SimEvent[]): void {
  for (const ev of events) {
    audio.playEvent(ev);
    if (ev.message && ev.event !== "game_start") showToast(ev.message);
    if (ev.event === "upgrade_offered") renderUpgradeChoices();
  }
  syncUI();
}

const phaserScene = new PixelDashScene(
  sim,
  readInputs,
  handleEvents,
  heroSlot ? `./${heroSlot.adoptedPath}` : undefined,
);

if (backdropSlot) {
  menuEl.style.backgroundImage = `linear-gradient(90deg, rgba(16, 18, 38, 0.85), rgba(16, 18, 38, 0.22)), url("./${backdropSlot.adoptedPath}")`;
  menuEl.style.backgroundSize = "cover";
  menuEl.style.backgroundPosition = "center";
}

const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: window.innerWidth,
  height: window.innerHeight,
  backgroundColor: "#14182e",
  pixelArt: true,
  scale: { mode: Phaser.Scale.RESIZE, autoCenter: Phaser.Scale.CENTER_BOTH },
  scene: [phaserScene],
});

function hudRaf(): void {
  if (sim.state.phase === "playing") syncUI();
  window.requestAnimationFrame(hudRaf);
}
window.requestAnimationFrame(hudRaf);

document.getElementById("btn-start")!.addEventListener("click", (e) => {
  (e.currentTarget as HTMLElement | null)?.blur();
  audio.unlock();
  handleEvents(sim.start());
});

const doRestart = () => {
  (document.activeElement as HTMLElement | null)?.blur?.();
  audio.unlock();
  clearInputs();
  const evs = sim.restart(sim.state.seed, true);
  phaserScene.handleJuiceEvents(evs);
  handleEvents(evs);
};
document.getElementById("btn-restart")!.addEventListener("click", doRestart);
document.getElementById("btn-hud-restart")!.addEventListener("click", doRestart);

window.addEventListener("keydown", (e) => {
  audio.unlock();
  if (e.code === "ArrowLeft" || e.code === "KeyA") { e.preventDefault(); input.left = true; }
  if (e.code === "ArrowRight" || e.code === "KeyD") { e.preventDefault(); input.right = true; }
  if (e.code === "Space" || e.code === "ArrowUp" || e.code === "KeyW") {
    e.preventDefault();
    input.jump = true;
    if (sim.state.phase === "menu") handleEvents(sim.start());
  }
  if (e.code === "ShiftLeft" || e.code === "ShiftRight") {
    e.preventDefault();
    if (!e.repeat) queueDash();
  }
  if (e.code === "KeyR" && sim.state.phase !== "menu") doRestart();
  if (sim.state.phase === "upgrade") {
    const idx = Number(e.key) - 1;
    if (idx >= 0 && idx < DASH_UPGRADES.length) handleEvents(sim.selectUpgrade(DASH_UPGRADES[idx]!.id));
  }
});
window.addEventListener("keyup", (e) => {
  if (e.code === "ArrowLeft" || e.code === "KeyA") input.left = false;
  if (e.code === "ArrowRight" || e.code === "KeyD") input.right = false;
  if (e.code === "Space" || e.code === "ArrowUp" || e.code === "KeyW") input.jump = false;
});

function bindTouch(id: string, key: "left" | "right" | "jump"): void {
  const el = document.getElementById(id)!;
  const on = (e: Event) => { if (e.cancelable) e.preventDefault(); audio.unlock(); input[key] = true; };
  const off = (e: Event) => { if (e.cancelable) e.preventDefault(); input[key] = false; };
  el.addEventListener("pointerdown", on);
  el.addEventListener("pointerup", off);
  el.addEventListener("pointercancel", off);
  el.addEventListener("pointerleave", off);
  el.addEventListener("touchstart", on, { passive: false });
  el.addEventListener("touchend", off, { passive: false });
  el.addEventListener("touchcancel", off, { passive: false });
}
bindTouch("touch-left", "left");
bindTouch("touch-right", "right");
bindTouch("touch-boost", "jump");
document.getElementById("touch-dash")!.addEventListener("pointerdown", (e) => {
  if (e.cancelable) e.preventDefault();
  audio.unlock();
  queueDash();
});

window.addEventListener("blur", clearInputs);
window.addEventListener("resize", () => syncUI());
syncUI();

initDormantPreviewBridge({
  sim,
  specs: configFile.specs as readonly TuningSpecLike[],
  isReady: () => phaserScene.isSceneReady(),
  projectObjects: () => phaserScene.projectObjects(),
  setSelectedObjectId: (objectId) => phaserScene.setSelectedObjectId(objectId),
  clearInputs,
  suspendAudio: () => audio.suspendAll(),
  restartRun: (seed, autoPlay = true) => {
    const evs = sim.restart(seed ?? sim.state.seed, autoPlay);
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  },
});

declare global {
  interface Window {
    __PRESSMAKE__?: {
      schemaVersion: 1;
      getSnapshot(): unknown;
      reset(seed?: number): void;
      step(ticks: number, simInput?: Partial<SimInput>): void;
      applyConfigPatch(patch: Partial<DashTuningValues>): void;
    };
  }
}

window.__PRESSMAKE__ = {
  schemaVersion: 1,
  getSnapshot() {
    const s = sim.state;
    return {
      schemaVersion: 1,
      phase: s.phase,
      sceneId: s.sceneId,
      tick: s.tick,
      seed: s.seed,
      metrics: {
        score: s.score,
        ringsPassed: s.lanternsCollected,
        lanternsCollected: s.lanternsCollected,
        totalLanterns: s.totalLanterns,
        hull: s.hull,
        maxHull: s.maxHull,
        playerX: Math.round(s.player.x * 10) / 10,
        playerY: Math.round(s.player.y * 10) / 10,
        upgradeCount: s.activeUpgradeIds.length,
        boostCharge: sim.boostCharge,
        heroTextureLoaded: phaserScene.isHeroTextureLoaded(),
        rendererType: game.renderer?.type === Phaser.WEBGL ? "webgl" : "canvas",
      },
      recentEvents: s.recentEvents.map((e) => e.event),
      // Keep the v1 playtest hook compatible with existing runners.
      objects: phaserScene.projectObjects()
        .filter((object) => object.kind === "player" || object.screenBounds)
        .map(({ sceneId, objectId, label, kind, screenBounds }) => ({
          sceneId, objectId, label, kind, ...(screenBounds ? { screenBounds } : {}),
        })),
    };
  },
  reset(seed?: number) {
    clearInputs();
    const evs = sim.restart(seed ?? initialSeed, false);
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  },
  step(ticks: number, simInput?: Partial<SimInput>) {
    const held = readInputs();
    const merged: SimInput = {
      left: simInput?.left ?? held.left,
      right: simInput?.right ?? held.right,
      jump: simInput?.jump ?? held.jump,
      dash: simInput?.dash ?? held.dash,
    };
    const count = Math.max(0, Math.min(600, Math.floor(ticks)));
    for (let i = 0; i < count; i++) {
      const evs = sim.step(merged);
      if (evs.length) {
        phaserScene.handleJuiceEvents(evs);
        handleEvents(evs);
      }
    }
    syncUI();
  },
  applyConfigPatch(patch: Partial<DashTuningValues>) {
    sim.applyTuningPatch(patch);
  },
};

void game;
