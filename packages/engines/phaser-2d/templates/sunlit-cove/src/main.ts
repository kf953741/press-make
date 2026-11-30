import Phaser from "phaser";
import assetsManifest from "./assets.manifest.json";
import configFile from "./config.json";
import levelData from "./levels/cove-routes.json";
import { CoastalAudio } from "./game/audio.js";
import { SunlitCoveScene } from "./game/phaserScene.js";
import { initDormantPreviewBridge, type TuningSpecLike } from "./game/previewBridge.js";
import {
  SunlitCoveSim,
  type CoveLevelData,
  type SimEvent,
  type SimInput,
  type SunlitTuningValues,
} from "./game/sim.js";

const initialValues = configFile.values as SunlitTuningValues;
const params = new URLSearchParams(window.location.search);

// Strict seed parser: preserves seed=0 (never falls back to 42 on 0!)
const rawSeed = params.get("seed");
const parsedSeed =
  rawSeed !== null && /^-?\d+$/.test(rawSeed.trim()) ? Number.parseInt(rawSeed.trim(), 10) : 42;
const initialSeed = Number.isSafeInteger(parsedSeed) ? parsedSeed : 42;

// Strict scene validation: fail loudly on unknown sceneId rather than silently ignoring it
const requestedScene = params.get("scene");
if (requestedScene !== null && requestedScene !== levelData.sceneId) {
  throw new Error(`Unknown Sunlit Cove scene "${requestedScene}" (expected "${levelData.sceneId}")`);
}

const heroBoatSlot = assetsManifest.slots.find((s) => s.slotId === "hero-boat");
const backdropSlot = assetsManifest.slots.find((s) => s.slotId === "title-backdrop");

const sim = new SunlitCoveSim(levelData as CoveLevelData, initialValues, initialSeed);
const audio = new CoastalAudio();

const input: SimInput = { left: false, right: false, boost: false };

const shellEl = document.getElementById("game-shell")!;
const menuEl = document.getElementById("overlay-menu")!;
const hudEl = document.getElementById("hud")!;
const upgradeEl = document.getElementById("overlay-upgrade")!;
const upgradeListEl = document.getElementById("upgrade-list")!;
const endEl = document.getElementById("overlay-end")!;
const touchEl = document.getElementById("touch-controls")!;

const ringsEl = document.getElementById("hud-rings")!;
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
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
  }, 1400);
}

function syncUI(): void {
  const s = sim.state;
  shellEl.setAttribute("data-phase", s.phase);
  menuEl.hidden = s.phase !== "menu";
  hudEl.hidden = s.phase === "menu";
  upgradeEl.hidden = s.phase !== "upgrade";
  endEl.hidden = s.phase !== "cleared" && s.phase !== "failed";

  const showTouch =
    s.phase === "playing" && (window.innerWidth <= 768 || navigator.maxTouchPoints > 0);
  touchEl.hidden = !showTouch;

  ringsEl.textContent = `${s.passedRingIds.length} / ${sim.level.rings.length}`;
  scoreEl.textContent = String(s.score);
  hullEl.textContent = "♥".repeat(s.hull) + "♡".repeat(Math.max(0, s.maxHull - s.hull));
  boostFillEl.style.width = `${Math.round(s.boostCharge * 100)}%`;

  if (s.phase === "cleared") {
    endEyebrowEl.textContent = "LIGHTHOUSE REACHED";
    endTitleEl.textContent = "抵达日落灯塔";
    endStatsEl.textContent = `最终得分 ${s.score} · 穿过 ${s.passedRingIds.length}/${sim.level.rings.length} 航标圈 · 剩余耐久 ${s.hull}/${s.maxHull}`;
  } else if (s.phase === "failed") {
    endEyebrowEl.textContent = "HULL DAMAGED";
    endTitleEl.textContent = "暗礁搁浅";
    endStatsEl.textContent = `本局得分 ${s.score} · 穿过 ${s.passedRingIds.length}/${sim.level.rings.length} 航标圈，调整航线再来一局！`;
  }
}

function renderUpgradeChoices(): void {
  upgradeListEl.innerHTML = "";
  for (const up of sim.level.upgrades) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "upgrade-btn";
    btn.dataset.upgradeId = up.id;
    btn.innerHTML = `<strong>${up.title}</strong><span>${up.desc}</span>`;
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
    if (ev.message && ev.event !== "game_start") {
      showToast(ev.message);
    }
    if (ev.event === "upgrade_offered") {
      renderUpgradeChoices();
    }
  }
  syncUI();
}

const phaserScene = new SunlitCoveScene(
  sim,
  () => input,
  handleEvents,
  heroBoatSlot ? `./${heroBoatSlot.adoptedPath}` : undefined,
);

if (backdropSlot) {
  menuEl.style.backgroundImage = `linear-gradient(90deg, rgba(16, 36, 48, 0.78), rgba(16, 36, 48, 0.2)), url("./${backdropSlot.adoptedPath}")`;
  menuEl.style.backgroundSize = "cover";
  menuEl.style.backgroundPosition = "center";
  menuEl.dataset.backdropHash = backdropSlot.adoptedHash;
}

const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: window.innerWidth,
  height: window.innerHeight,
  backgroundColor: "#163d52",
  scale: {
    mode: Phaser.Scale.RESIZE,
    autoCenter: Phaser.Scale.CENTER_BOTH,
  },
  scene: [phaserScene],
});

// Sync HUD every animation frame smoothly
function hudRaf(): void {
  if (sim.state.phase === "playing") {
    syncUI();
  }
  window.requestAnimationFrame(hudRaf);
}
window.requestAnimationFrame(hudRaf);

// Controls
document.getElementById("btn-start")!.addEventListener("click", (e) => {
  (e.currentTarget as HTMLElement | null)?.blur();
  audio.unlock();
  handleEvents(sim.start());
});

const doRestart = () => {
  (document.activeElement as HTMLElement | null)?.blur?.();
  audio.unlock();
  input.left = false;
  input.right = false;
  input.boost = false;
  const evs = sim.restart(sim.state.seed, true);
  phaserScene.handleJuiceEvents(evs);
  handleEvents(evs);
};
document.getElementById("btn-restart")!.addEventListener("click", doRestart);
document.getElementById("btn-hud-restart")!.addEventListener("click", doRestart);

window.addEventListener("keydown", (e) => {
  if (e.code === "ArrowLeft" || e.code === "KeyA") {
    e.preventDefault();
    input.left = true;
  }
  if (e.code === "ArrowRight" || e.code === "KeyD") {
    e.preventDefault();
    input.right = true;
  }
  if (e.code === "Space" || e.code === "ShiftLeft") {
    e.preventDefault();
    input.boost = true;
    if (sim.state.phase === "menu") {
      audio.unlock();
      handleEvents(sim.start());
    }
  }
  if (e.code === "KeyR" && sim.state.phase !== "menu") {
    doRestart();
  }
  if (sim.state.phase === "upgrade") {
    if (e.key === "1" && sim.level.upgrades[0]) {
      handleEvents(sim.selectUpgrade(sim.level.upgrades[0].id));
    }
    if (e.key === "2" && sim.level.upgrades[1]) {
      handleEvents(sim.selectUpgrade(sim.level.upgrades[1].id));
    }
  }
});

window.addEventListener("keyup", (e) => {
  if (e.code === "ArrowLeft" || e.code === "KeyA") input.left = false;
  if (e.code === "ArrowRight" || e.code === "KeyD") input.right = false;
  if (e.code === "Space" || e.code === "ShiftLeft") input.boost = false;
});

function bindTouch(id: string, key: keyof SimInput): void {
  const el = document.getElementById(id)!;
  const on = (e: Event) => {
    if (e.cancelable) e.preventDefault();
    audio.unlock();
    input[key] = true;
  };
  const off = (e: Event) => {
    if (e.cancelable) e.preventDefault();
    input[key] = false;
  };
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
bindTouch("touch-boost", "boost");

window.addEventListener("blur", () => {
  input.left = false;
  input.right = false;
  input.boost = false;
});

window.addEventListener("resize", () => syncUI());
syncUI();

initDormantPreviewBridge({
  sim,
  specs: configFile.specs as readonly TuningSpecLike[],
  isReady: () => phaserScene.isSceneReady(),
  projectObjects: () => phaserScene.projectObjects(),
  setSelectedObjectId: (objectId) => phaserScene.setSelectedObjectId(objectId),
  clearInputs: () => {
    input.left = false;
    input.right = false;
    input.boost = false;
  },
  suspendAudio: () => audio.suspendAll(),
  restartRun: (seed, autoPlay = true) => {
    const evs = sim.restart(seed ?? sim.state.seed, autoPlay);
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  },
});

/**
 * Optional Press Make diagnostic hook (`window.__PRESSMAKE__`).
 * Normal gameplay NEVER depends on this object.
 */
declare global {
  interface Window {
    __PRESSMAKE__?: {
      schemaVersion: 1;
      getSnapshot(): unknown;
      reset(seed?: number): void;
      step(ticks: number, simInput?: Partial<SimInput>): void;
      applyConfigPatch(patch: Partial<SunlitTuningValues>): void;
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
        combo: s.combo,
        ringsPassed: s.passedRingIds.length,
        totalRings: sim.level.rings.length,
        hull: s.hull,
        maxHull: s.maxHull,
        playerX: Math.round(s.player.x * 10) / 10,
        playerY: Math.round(s.player.y * 10) / 10,
        upgradeCount: s.activeUpgradeIds.length,
        boostCharge: Math.round(s.boostCharge * 100) / 100,
        heroAssetHash: heroBoatSlot?.adoptedHash ?? "",
        backdropAssetHash: backdropSlot?.adoptedHash ?? "",
        heroTextureLoaded: phaserScene.isHeroTextureLoaded(),
        rendererType: game.renderer?.type === Phaser.WEBGL ? "webgl" : "canvas",
      },
      recentEvents: [...s.recentEvents],
      // Keep the v1 playtest hook compatible with existing runners.
      objects: phaserScene.projectObjects()
        .filter((object) => object.kind !== "scene")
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
      boost: simInput?.boost ?? input.boost,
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
  applyConfigPatch(patch: Partial<SunlitTuningValues>) {
    sim.applyTuningPatch(patch);
  },
};

void game;
