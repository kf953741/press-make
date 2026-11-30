import Phaser from "phaser";
import assetsManifest from "./assets.manifest.json";
import configFile from "./config.json";
import { GardenAudio } from "./game/audio.js";
import { CozyGardenScene } from "./game/phaserScene.js";
import { initDormantPreviewBridge, type TuningSpecLike } from "./game/previewBridge.js";
import {
  CozyGardenSim,
  SCENE_ID,
  type CozyGardenTuningValues,
  type GardenTool,
  type SimEvent,
} from "./game/sim.js";

const initialValues = configFile.values as CozyGardenTuningValues;
const params = new URLSearchParams(window.location.search);

// Strict seed parser preserving seed=0
const rawSeed = params.get("seed");
const parsedSeed =
  rawSeed !== null && /^-?\d+$/.test(rawSeed.trim()) ? Number.parseInt(rawSeed.trim(), 10) : (configFile.defaultSeed ?? 42);
const initialSeed = Number.isSafeInteger(parsedSeed) ? parsedSeed : 42;

const requestedScene = params.get("scene");
if (requestedScene !== null && requestedScene !== SCENE_ID) {
  throw new Error(`Unknown Cozy Garden scene "${requestedScene}" (expected "${SCENE_ID}")`);
}

const gardenTileSlot = assetsManifest.slots.find((s) => s.slotId === "garden-tile");
const backdropSlot = assetsManifest.slots.find((s) => s.slotId === "title-backdrop");

const sim = new CozyGardenSim(initialValues, initialSeed);
const audio = new GardenAudio();

const shellEl = document.getElementById("game-shell")!;
const menuEl = document.getElementById("overlay-menu")!;
const hudEl = document.getElementById("hud")!;
const toolDockEl = document.getElementById("tool-dock")!;
const wallsEl = document.getElementById("hud-walls")!;
const cottagesEl = document.getElementById("hud-cottages")!;
const flowersEl = document.getElementById("hud-flowers")!;
const toastEl = document.getElementById("hud-toast")!;
const toolButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("#tool-dock .tool-btn"));

let toastTimer: number | undefined;
function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
  }, 1500);
}

function syncUI(): void {
  const s = sim.state;
  shellEl.setAttribute("data-phase", s.phase);
  menuEl.hidden = s.phase !== "menu";
  hudEl.hidden = s.phase === "menu";
  toolDockEl.hidden = s.phase !== "playing";

  wallsEl.textContent = String(s.wallCount);
  cottagesEl.textContent = String(s.cottageCount);
  flowersEl.textContent = String(s.flowerCount);

  for (const btn of toolButtons) {
    const active = btn.dataset.tool === s.activeTool;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
}

function handleEvents(events: SimEvent[]): void {
  for (const ev of events) {
    audio.playEvent(ev);
    if (ev.message && ev.event !== "game_start") {
      showToast(ev.message);
    }
  }
  syncUI();
}

const phaserScene = new CozyGardenScene(
  sim,
  handleEvents,
  gardenTileSlot ? `./${gardenTileSlot.adoptedPath}` : undefined,
);

if (backdropSlot) {
  menuEl.style.backgroundImage = `linear-gradient(90deg, rgba(24, 42, 30, 0.84), rgba(24, 42, 30, 0.22)), url("./${backdropSlot.adoptedPath}")`;
  menuEl.style.backgroundSize = "cover";
  menuEl.style.backgroundPosition = "center";
  menuEl.dataset.backdropHash = backdropSlot.adoptedHash;
}

const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: window.innerWidth,
  height: window.innerHeight,
  backgroundColor: "#38633f",
  scale: {
    mode: Phaser.Scale.RESIZE,
    autoCenter: Phaser.Scale.CENTER_BOTH,
  },
  scene: [phaserScene],
});

function hudRaf(): void {
  if (sim.state.phase === "playing") {
    syncUI();
  }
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
  phaserScene.clearPointerState();
  const evs = sim.restart(sim.state.seed, true);
  phaserScene.handleJuiceEvents(evs);
  handleEvents(evs);
};
document.getElementById("btn-restart")!.addEventListener("click", doRestart);

for (const btn of toolButtons) {
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    (btn as HTMLElement).blur();
    const tool = btn.dataset.tool as GardenTool | undefined;
    if (!tool) return;
    audio.unlock();
    handleEvents(sim.setTool(tool));
  });
}

window.addEventListener("keydown", (e) => {
  if (sim.state.phase === "menu" && (e.code === "Space" || e.code === "Enter")) {
    e.preventDefault();
    audio.unlock();
    handleEvents(sim.start());
    return;
  }
  if (sim.state.phase !== "playing") return;
  if (e.code === "Digit1") handleEvents(sim.setTool("wall"));
  if (e.code === "Digit2") handleEvents(sim.setTool("path"));
  if (e.code === "Digit3") handleEvents(sim.setTool("cottage"));
  if (e.code === "Digit4") handleEvents(sim.setTool("flower"));
  if (e.code === "KeyR") doRestart();
});

window.addEventListener("blur", () => {
  phaserScene.clearPointerState();
});

window.addEventListener("resize", () => syncUI());
syncUI();

initDormantPreviewBridge({
  sim,
  specs: configFile.specs as readonly TuningSpecLike[],
  isReady: () => phaserScene.isSceneReady(),
  projectObjects: () => phaserScene.projectObjects(),
  setSelectedObjectId: (objectId) => phaserScene.setSelectedObjectId(objectId),
  clearInputs: () => phaserScene.clearPointerState(),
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
      step(ticks: number): void;
      applyConfigPatch(patch: Partial<CozyGardenTuningValues>): void;
    };
  }
}

window.__PRESSMAKE__ = {
  schemaVersion: 1,
  getSnapshot() {
    const s = sim.state;
    const tuning = sim.getTuning();
    return {
      schemaVersion: 1,
      phase: s.phase,
      sceneId: s.sceneId,
      tick: s.tick,
      seed: s.seed,
      metrics: {
        wallCount: s.wallCount,
        flowerCount: s.flowerCount,
        cottageCount: s.cottageCount,
        pathCount: s.pathCount,
        structureCount: s.structureCount,
        score: s.score,
        brushRadius: tuning.brushRadius,
        windStrength: tuning.windStrength,
        sunWarmth: tuning.sunWarmth,
        gardenTileHash: gardenTileSlot?.adoptedHash ?? "",
        backdropAssetHash: backdropSlot?.adoptedHash ?? "",
        gardenTileLoaded: phaserScene.isGardenTileLoaded(),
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
    phaserScene.clearPointerState();
    const evs = sim.restart(seed ?? initialSeed, false);
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  },
  step(ticks: number) {
    const count = Math.max(0, Math.min(600, Math.floor(ticks)));
    for (let i = 0; i < count; i++) {
      const evs = sim.step();
      if (evs.length) {
        phaserScene.handleJuiceEvents(evs);
        handleEvents(evs);
      }
    }
    syncUI();
  },
  applyConfigPatch(patch: Partial<CozyGardenTuningValues>) {
    sim.applyTuningPatch(patch);
  },
};

void game;
