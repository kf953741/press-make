import { samplePlaytestSimulationTick } from "@pressmake/game-sdk";
import assetsManifest from "./assets.manifest.json";
import configFile from "./config.json";
import { VoxelArenaAudio } from "./game/audio.js";
import { initDormantPreviewBridge, type TuningSpecLike } from "./game/previewBridge.js";
import { VoxelArenaSim, type SimEvent, type SimInput, type VoxelTuningValues } from "./game/sim.js";
import { VoxelArenaThreeScene } from "./game/threeScene.js";

const initialValues = configFile.values as VoxelTuningValues;
const params = new URLSearchParams(window.location.search);

const rawSeed = params.get("seed");
const parsedSeed =
  rawSeed !== null && /^-?\d+$/.test(rawSeed.trim()) ? Number.parseInt(rawSeed.trim(), 10) : 42;
const initialSeed = Number.isSafeInteger(parsedSeed) ? parsedSeed : 42;

const requestedScene = params.get("scene");
if (requestedScene !== null && requestedScene !== "voxel-bastion") {
  throw new Error(`Unknown Voxel Arena scene "${requestedScene}" (expected "voxel-bastion")`);
}

const heroMechSlot = assetsManifest.slots.find((s) => s.slotId === "hero-mech");
const backdropSlot = assetsManifest.slots.find((s) => s.slotId === "title-backdrop");

const sim = new VoxelArenaSim(initialValues, initialSeed);
const audio = new VoxelArenaAudio();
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
const coreEl = document.getElementById("hud-core")!;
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

  const hasTouchCap =
    navigator.maxTouchPoints > 0 ||
    window.matchMedia?.("(pointer: coarse)")?.matches ||
    window.matchMedia?.("(any-pointer: coarse)")?.matches;
  const showTouch = s.phase === "playing" && Boolean(hasTouchCap);
  touchEl.hidden = !showTouch;

  waveEl.textContent = `波次 ${s.wave} / ${s.totalWaves}`;
  scoreEl.textContent = String(s.score);
  coreEl.textContent = "♥".repeat(s.coreHp) + "♡".repeat(Math.max(0, s.maxCoreHp - s.coreHp));
  boostFillEl.style.width = `${Math.round(s.boostCharge * 100)}%`;

  if (s.phase === "cleared") {
    endEyebrowEl.textContent = "BASTION SECURED";
    endTitleEl.textContent = "防线守卫成功";
    endStatsEl.textContent = `最终得分 ${s.score} · 击毁 ${s.kills} 架无人机 · 剩余星核 ${s.coreHp}/${s.maxCoreHp}`;
  } else if (s.phase === "failed") {
    endEyebrowEl.textContent = "CORE BREACHED";
    endTitleEl.textContent = "星核防线失守";
    endStatsEl.textContent = `本局得分 ${s.score} · 共击毁 ${s.kills} 架无人机，调整战术再守一局！`;
  }
}

function renderUpgradeChoices(): void {
  upgradeListEl.innerHTML = "";
  for (const up of sim.upgrades) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "upgrade-btn";
    btn.dataset.upgradeId = up.id;
    btn.innerHTML = `<strong>${up.title}</strong><span>${up.desc}</span>`;
    btn.addEventListener("click", () => {
      audio.unlock();
      const events = sim.selectUpgrade(up.id);
      threeScene.resetTiming();
      handleEvents(events);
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

if (backdropSlot) {
  menuEl.style.backgroundImage = `linear-gradient(90deg, rgba(7, 11, 20, 0.86), rgba(15, 23, 42, 0.25)), url("./${backdropSlot.adoptedPath}")`;
  menuEl.style.backgroundSize = "cover";
  menuEl.style.backgroundPosition = "center";
}

const threeScene = new VoxelArenaThreeScene(
  document.getElementById("three-root")!,
  sim,
  () => input,
  handleEvents,
  heroMechSlot ? `./${heroMechSlot.adoptedPath}` : undefined,
);

let hudFrame = 0;
function hudRaf(): void {
  if (sim.state.phase === "playing") syncUI();
  hudFrame = window.requestAnimationFrame(hudRaf);
}
hudFrame = window.requestAnimationFrame(hudRaf);

function clearInputs(): void {
  input.left = false;
  input.right = false;
  input.up = false;
  input.down = false;
  input.boost = false;
}

document.getElementById("btn-start")!.addEventListener("click", (e) => {
  (e.currentTarget as HTMLElement | null)?.blur();
  audio.unlock();
  const events = sim.start();
  threeScene.resetTiming();
  handleEvents(events);
  samplePlaytestSimulationTick();
});

const doRestart = () => {
  (document.activeElement as HTMLElement | null)?.blur?.();
  audio.unlock();
  clearInputs();
  const events = sim.restart(sim.state.seed, true);
  threeScene.resetTiming(sim.state.seed);
  handleEvents(events);
  samplePlaytestSimulationTick();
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
    if (sim.state.phase === "menu") {
      const events = sim.start();
      threeScene.resetTiming();
      handleEvents(events);
      samplePlaytestSimulationTick();
    }
  }
  if (e.code === "KeyR" && sim.state.phase !== "menu") doRestart();
  if (sim.state.phase === "upgrade") {
    if (e.key === "1" && sim.upgrades[0]) {
      const events = sim.selectUpgrade(sim.upgrades[0].id);
      threeScene.resetTiming();
      handleEvents(events);
    }
    if (e.key === "2" && sim.upgrades[1]) {
      const events = sim.selectUpgrade(sim.upgrades[1].id);
      threeScene.resetTiming();
      handleEvents(events);
    }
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
bindTouch("touch-up", "up");
bindTouch("touch-down", "down");
bindTouch("touch-boost", "boost");

window.addEventListener("blur", clearInputs);
window.addEventListener("resize", () => syncUI());
syncUI();

const disposePreviewBridge = initDormantPreviewBridge({
  sim,
  specs: configFile.specs as readonly TuningSpecLike[],
  isReady: () => threeScene.isSceneReady(),
  projectObjects: () => threeScene.projectObjects(),
  applyObjectPatch: (objectId, patch, meta) => threeScene.applyObjectPatch(objectId, patch, meta),
  pickAtNormalized: (nx, ny) => threeScene.pickAtNormalized(nx, ny),
  setSelectedObjectId: (objectId) => threeScene.setSelectedObjectId(objectId),
  clearInputs,
  suspendAudio: () => audio.suspendAll(),
  restartRun: (seed, autoPlay = true) => {
    clearInputs();
    const targetSeed = seed ?? sim.state.seed;
    const events = sim.restart(targetSeed, autoPlay);
    threeScene.resetTiming(targetSeed);
    handleEvents(events);
    if (autoPlay) samplePlaytestSimulationTick();
  },
});

window.addEventListener("pagehide", ({ persisted }) => {
  if (persisted) return;
  window.cancelAnimationFrame(hudFrame);
  window.clearTimeout(toastTimer);
  disposePreviewBridge();
  threeScene.dispose();
  audio.dispose();
});

declare global {
  interface Window {
    __PRESSMAKE__?: {
      schemaVersion: 1;
      getSnapshot(): unknown;
      reset(seed?: number): void;
      step(ticks: number, simInput?: Partial<SimInput>): void;
      applyConfigPatch(patch: Partial<VoxelTuningValues>): void;
      getProjectionObjects?(): unknown[];
      applyObjectPatch?(
        objectId: string,
        patch: Readonly<Record<string, unknown>>,
        meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
      ): unknown;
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
        wave: s.wave,
        kills: s.kills,
        ringsPassed: s.kills,
        hull: s.coreHp,
        maxHull: s.maxCoreHp,
        coreHp: s.coreHp,
        maxCoreHp: s.maxCoreHp,
        playerX: Math.round(s.player.x * 20 * 10) / 10,
        playerY: Math.round(s.player.z * 20 * 10) / 10,
        playerZ: Math.round(s.player.z * 10) / 10,
        upgradeCount: s.activeUpgradeIds.length,
        boostCharge: Math.round(s.boostCharge * 100) / 100,
        heroAssetHash: heroMechSlot?.adoptedHash ?? "",
        backdropAssetHash: backdropSlot?.adoptedHash ?? "",
        heroTextureLoaded: threeScene.isHeroTextureLoaded(),
        rendererType: threeScene.getRendererType(),
      },
      recentEvents: [...s.recentEvents],
      // Keep the v1 playtest hook compatible with existing runners.
      objects: threeScene.projectObjects()
        .filter((object) => object.screenBounds)
        .map(({ sceneId, objectId, label, kind, screenBounds }) => ({
          sceneId, objectId, label, kind, ...(screenBounds ? { screenBounds } : {}),
        })),
    };
  },
  reset(seed?: number) {
    clearInputs();
    audio.suspendAll();
    const targetSeed = seed ?? initialSeed;
    const events = sim.restart(targetSeed, false);
    threeScene.resetTiming(targetSeed);
    handleEvents(events);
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
    for (let i = 0; i < count; i++) threeScene.stepSimulation(merged);
    syncUI();
  },
  applyConfigPatch(patch: Partial<VoxelTuningValues>) {
    sim.applyTuningPatch(patch);
  },
  getProjectionObjects() {
    return threeScene.projectObjects();
  },
  applyObjectPatch(objectId, patch, meta) {
    return threeScene.applyObjectPatch(objectId, patch, meta);
  },
};
