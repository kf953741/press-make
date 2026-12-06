import Phaser from "phaser";
import assetsManifest from "./assets.manifest.json";
import configFile from "./config.json";
import { NeonAudio } from "./game/audio.js";
import { NeonSurvivorScene } from "./game/phaserScene.js";
import { initDormantPreviewBridge, type TuningSpecLike } from "./game/previewBridge.js";
import {
  NeonSurvivorSim,
  SURVIVOR_UPGRADES,
  type SimEvent,
  type SimInput,
  type SurvivorTuningValues,
} from "./game/sim.js";

const initialValues = configFile.values as SurvivorTuningValues;
const params = new URLSearchParams(window.location.search);
const rawSeed = params.get("seed");
const parsedSeed = rawSeed !== null && /^-?\d+$/.test(rawSeed.trim()) ? Number.parseInt(rawSeed.trim(), 10) : 42;
const initialSeed = Number.isSafeInteger(parsedSeed) ? parsedSeed : 42;

const requestedScene = params.get("scene");
if (requestedScene !== null && requestedScene !== "neon-arena") {
  throw new Error(`Unknown Neon Survivor scene "${requestedScene}" (expected "neon-arena")`);
}

const heroSlot = assetsManifest.slots.find((s) => s.slotId === "hero-drone");
const backdropSlot = assetsManifest.slots.find((s) => s.slotId === "title-backdrop");

const sim = new NeonSurvivorSim(initialValues, initialSeed);
const audio = new NeonAudio();
const input: SimInput = { left: false, right: false, up: false, down: false, boost: false };

const shellEl = document.getElementById("game-shell")!;
const menuEl = document.getElementById("overlay-menu")!;
const hudEl = document.getElementById("hud")!;
const upgradeEl = document.getElementById("overlay-upgrade")!;
const upgradeListEl = document.getElementById("upgrade-list")!;
const endEl = document.getElementById("overlay-end")!;
const touchEl = document.getElementById("touch-controls")!;

const waveEl = document.getElementById("hud-wave")!;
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

function showOnlyWhen(element: HTMLElement, show: boolean): void {
  if (element.hidden === show) element.hidden = !show;
}

function setHudText(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

function syncUI(): void {
  const s = sim.state;
  if (shellEl.getAttribute("data-phase") !== s.phase) shellEl.setAttribute("data-phase", s.phase);
  showOnlyWhen(menuEl, s.phase === "menu");
  showOnlyWhen(hudEl, s.phase !== "menu");
  showOnlyWhen(upgradeEl, s.phase === "upgrade");
  showOnlyWhen(endEl, s.phase === "cleared" || s.phase === "failed");
  showOnlyWhen(touchEl, s.phase === "playing" && (window.innerWidth <= 768 || navigator.maxTouchPoints > 0));

  setHudText(waveEl, `波次 ${s.wave} · Lv.${s.level}`);
  setHudText(scoreEl, String(s.score));
  setHudText(hullEl, "♥".repeat(s.hull) + "♡".repeat(Math.max(0, s.maxHull - s.hull)));
  const shieldLabel = `护盾 ${s.hull} / ${s.maxHull}`;
  if (hullEl.getAttribute("aria-label") !== shieldLabel) hullEl.setAttribute("aria-label", shieldLabel);
  const boostWidth = `${Math.round(s.boostCharge * 100)}%`;
  if (boostFillEl.style.width !== boostWidth) boostFillEl.style.width = boostWidth;

  if (s.phase === "cleared") {
    setHudText(endEyebrowEl, "MATRIX CLEARED");
    setHudText(endTitleEl, "成功守住霓虹矩阵");
    setHudText(endStatsEl, `最终得分 ${s.score} · 击毁 ${s.kills} 架敌机 · 达到 Lv.${s.level}`);
  } else if (s.phase === "failed") {
    setHudText(endEyebrowEl, "SHIELD DEPLETED");
    setHudText(endTitleEl, "护盾过载击穿");
    setHudText(endStatsEl, `本局得分 ${s.score} · 击毁 ${s.kills} 架敌机，调整走位再来一局！`);
  }
}

function renderUpgradeChoices(): void {
  upgradeListEl.innerHTML = "";
  for (const up of SURVIVOR_UPGRADES) {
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

const phaserScene = new NeonSurvivorScene(
  sim,
  () => input,
  handleEvents,
  heroSlot ? `./${heroSlot.adoptedPath}` : undefined,
);

if (backdropSlot) {
  menuEl.style.backgroundImage = `linear-gradient(90deg, rgba(9, 12, 28, 0.86), rgba(9, 12, 28, 0.24)), url("./${backdropSlot.adoptedPath}")`;
  menuEl.style.backgroundSize = "cover";
  menuEl.style.backgroundPosition = "center";
}

const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: window.innerWidth,
  height: window.innerHeight,
  backgroundColor: "#0b0e1e",
  scale: { mode: Phaser.Scale.RESIZE, autoCenter: Phaser.Scale.CENTER_BOTH },
  scene: [phaserScene],
});

let hudFrame = 0;
function hudRaf(): void {
  if (sim.state.phase === "playing") syncUI();
  hudFrame = window.requestAnimationFrame(hudRaf);
}
hudFrame = window.requestAnimationFrame(hudRaf);

document.getElementById("btn-start")!.addEventListener("click", (e) => {
  (e.currentTarget as HTMLElement | null)?.blur();
  audio.unlock();
  handleEvents(sim.start());
});

const doRestart = () => {
  (document.activeElement as HTMLElement | null)?.blur?.();
  audio.unlock();
  input.left = input.right = input.up = input.down = input.boost = false;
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
  if (e.code === "ArrowUp" || e.code === "KeyW") { e.preventDefault(); input.up = true; }
  if (e.code === "ArrowDown" || e.code === "KeyS") { e.preventDefault(); input.down = true; }
  if (e.code === "Space" || e.code === "ShiftLeft") {
    e.preventDefault();
    input.boost = true;
    if (sim.state.phase === "menu") handleEvents(sim.start());
  }
  if (e.code === "KeyR" && sim.state.phase !== "menu") doRestart();
  if (sim.state.phase === "upgrade") {
    const idx = Number(e.key) - 1;
    if (idx >= 0 && idx < SURVIVOR_UPGRADES.length) handleEvents(sim.selectUpgrade(SURVIVOR_UPGRADES[idx]!.id));
  }
});
window.addEventListener("keyup", (e) => {
  if (e.code === "ArrowLeft" || e.code === "KeyA") input.left = false;
  if (e.code === "ArrowRight" || e.code === "KeyD") input.right = false;
  if (e.code === "ArrowUp" || e.code === "KeyW") input.up = false;
  if (e.code === "ArrowDown" || e.code === "KeyS") input.down = false;
  if (e.code === "Space" || e.code === "ShiftLeft") input.boost = false;
});

function bindTouch(id: string, key: keyof SimInput): void {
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
bindTouch("touch-up", "up");
bindTouch("touch-down", "down");
bindTouch("touch-boost", "boost");

window.addEventListener("blur", () => {
  input.left = input.right = input.up = input.down = input.boost = false;
});
window.addEventListener("resize", () => syncUI());
syncUI();

const disposePreviewBridge = initDormantPreviewBridge({
  sim,
  specs: configFile.specs as readonly TuningSpecLike[],
  isReady: () => phaserScene.isSceneReady(),
  projectObjects: () => phaserScene.projectObjects(),
  setSelectedObjectId: (objectId) => phaserScene.setSelectedObjectId(objectId),
  clearInputs: () => { input.left = input.right = input.up = input.down = input.boost = false; },
  suspendAudio: () => audio.suspendAll(),
  restartRun: (seed, autoPlay = true) => {
    const evs = sim.restart(seed ?? sim.state.seed, autoPlay);
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  },
});

window.addEventListener("pagehide", ({ persisted }) => {
  if (persisted) return;
  window.cancelAnimationFrame(hudFrame);
  window.clearTimeout(toastTimer);
  disposePreviewBridge();
  game.destroy(true);
  void audio.dispose();
});

declare global {
  interface Window {
    __PRESSMAKE__?: {
      schemaVersion: 1;
      getSnapshot(): unknown;
      reset(seed?: number): void;
      step(ticks: number, simInput?: Partial<SimInput>): void;
      applyConfigPatch(patch: Partial<SurvivorTuningValues>): void;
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
        kills: s.kills,
        ringsPassed: s.kills,
        wave: s.wave,
        level: s.level,
        hull: s.hull,
        maxHull: s.maxHull,
        playerX: Math.round(s.player.x * 10) / 10,
        playerY: Math.round(s.player.y * 10) / 10,
        upgradeCount: s.activeUpgradeIds.length,
        boostCharge: Math.round(s.boostCharge * 100) / 100,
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
    const evs = sim.restart(seed ?? initialSeed, false);
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  },
  step(ticks: number, simInput?: Partial<SimInput>) {
    const merged: SimInput = {
      left: simInput?.left ?? input.left,
      right: simInput?.right ?? input.right,
      up: simInput?.up ?? input.up,
      down: simInput?.down ?? input.down,
      boost: simInput?.boost ?? input.boost,
    };
    const count = Math.max(0, Math.min(600, Math.floor(ticks)));
    for (let i = 0; i < count; i++) phaserScene.stepSimulation(merged);
    syncUI();
  },
  applyConfigPatch(patch: Partial<SurvivorTuningValues>) {
    sim.applyTuningPatch(patch);
  },
};
