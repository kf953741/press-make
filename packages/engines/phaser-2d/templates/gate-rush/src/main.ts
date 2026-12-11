import Phaser from "phaser";
import assetsManifest from "./assets.manifest.json";
import configFile from "./config.json";
import { GateAudio } from "./game/audio.js";
import { GateRushScene } from "./game/phaserScene.js";
import { initDormantPreviewBridge, type TuningSpecLike } from "./game/previewBridge.js";
import {
  GateRushSim,
  PLAYER_CLAMP_X,
  WEAPON_TIER_NAMES,
  type GateRushTuningValues,
  type SimEvent,
  type SimInput,
} from "./game/sim.js";

const initialValues = configFile.values as GateRushTuningValues;
const params = new URLSearchParams(window.location.search);
const rawSeed = params.get("seed");
const parsedSeed = rawSeed !== null && /^-?\d+$/.test(rawSeed.trim()) ? Number.parseInt(rawSeed.trim(), 10) : 42;
const initialSeed = Number.isSafeInteger(parsedSeed) ? parsedSeed : 42;

const requestedScene = params.get("scene");
if (requestedScene !== null && requestedScene !== "gate-highway") {
  throw new Error(`Unknown Gate Rush scene "${requestedScene}" (expected "gate-highway")`);
}

const heroSlot = assetsManifest.slots.find((s) => s.slotId === "hero-trooper");
const backdropSlot = assetsManifest.slots.find((s) => s.slotId === "title-backdrop");

const sim = new GateRushSim(initialValues, initialSeed);
const audio = new GateAudio();
const input: SimInput = { left: false, right: false, boost: false, dragTargetX: null };

const shellEl = document.getElementById("game-shell")!;
const menuEl = document.getElementById("overlay-menu")!;
const hudEl = document.getElementById("hud")!;
const endEl = document.getElementById("overlay-end")!;
const touchEl = document.getElementById("touch-controls")!;

const squadEl = document.getElementById("hud-squad")!;
const scoreEl = document.getElementById("hud-score")!;
const weaponEl = document.getElementById("hud-weapon")!;
const progressEl = document.getElementById("hud-progress")!;
const progressFillEl = document.getElementById("hud-progress-fill")!;
const boostFillEl = document.getElementById("hud-boost-fill")!;
const muteBtnEl = document.getElementById("btn-hud-mute")!;
const toastEl = document.getElementById("hud-toast")!;
const endEyebrowEl = document.getElementById("end-eyebrow")!;
const endTitleEl = document.getElementById("end-title")!;
const endStatScoreEl = document.getElementById("end-stat-score")!;
const endStatSquadEl = document.getElementById("end-stat-squad")!;
const endStatPeakEl = document.getElementById("end-stat-peak")!;
const endStatWeaponEl = document.getElementById("end-stat-weapon")!;
const endStatsEl = document.getElementById("end-stats")!;

let toastTimer: number | undefined;
function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toastEl.hidden = true; }, 1350);
}

function syncMuteButton(): void {
  const muted = audio.isMuted();
  const onIcon = muteBtnEl.querySelector<SVGElement>(".icon-sound-on");
  const offIcon = muteBtnEl.querySelector<SVGElement>(".icon-sound-off");
  if (onIcon) onIcon.toggleAttribute("hidden", muted);
  if (offIcon) offIcon.toggleAttribute("hidden", !muted);
  muteBtnEl.setAttribute("aria-pressed", muted ? "true" : "false");
}

function syncUI(): void {
  const s = sim.state;
  shellEl.setAttribute("data-phase", s.phase);
  menuEl.hidden = s.phase !== "menu";
  hudEl.hidden = s.phase === "menu";
  endEl.hidden = s.phase !== "cleared" && s.phase !== "failed";
  touchEl.hidden = !(s.phase === "playing" && (window.innerWidth <= 768 || navigator.maxTouchPoints > 0));

  const pct = Math.min(100, Math.max(0, Math.round((s.player.y / s.finishY) * 100)));
  squadEl.textContent = `军团 ${s.squad}`;
  scoreEl.textContent = String(s.score);
  weaponEl.textContent = `LV.${s.weaponTier + 1}`;
  progressEl.textContent = `${pct}%`;
  progressFillEl.style.width = `${pct}%`;
  boostFillEl.style.width = `${Math.round(s.boostCharge * 100)}%`;

  if (s.phase === "cleared") {
    const tierName = WEAPON_TIER_NAMES[s.weaponTier] ?? "超载激光";
    endEyebrowEl.textContent = "TITAN FORTRESS BREACHED";
    endTitleEl.textContent = "击破巨型机甲 Boss！";
    endStatScoreEl.textContent = String(s.score);
    endStatSquadEl.textContent = `${s.squad} 人`;
    endStatPeakEl.textContent = `${s.maxSquadSeen} 人`;
    endStatWeaponEl.textContent = `LV.${s.weaponTier + 1}`;
    endStatsEl.textContent = `武器 ${tierName} · 爆破 ${s.barrelsDestroyed} 个炸药桶 · 充能算术门 ${s.gatesCharged} 次`;
  } else if (s.phase === "failed") {
    endEyebrowEl.textContent = "SQUAD ELIMINATED";
    endTitleEl.textContent = "军团全员阵亡";
    endStatScoreEl.textContent = String(s.score);
    endStatSquadEl.textContent = "0 人";
    endStatPeakEl.textContent = `${s.maxSquadSeen} 人`;
    endStatWeaponEl.textContent = `LV.${s.weaponTier + 1}`;
    endStatsEl.textContent = `射击红色减员门可将其反转充能为蓝绿增益门，抢占 ×2 与武器箱再来！`;
  }
}

function handleEvents(events: SimEvent[]): void {
  for (const ev of events) {
    audio.playEvent(ev);
    if (ev.message && ev.event !== "game_start") showToast(ev.message);
  }
  syncUI();
}

const phaserScene = new GateRushScene(
  sim,
  () => input,
  handleEvents,
  heroSlot ? `./${heroSlot.adoptedPath}` : undefined,
);

if (backdropSlot) {
  menuEl.style.backgroundImage = `radial-gradient(circle at 50% 35%, rgba(16, 36, 78, 0.42), rgba(7, 15, 38, 0.86)), url("./${backdropSlot.adoptedPath}")`;
  menuEl.style.backgroundSize = "cover";
  menuEl.style.backgroundPosition = "center";
}

// An embedded game can boot before its frame is laid out. Phaser allocates
// both full- and half-size WebGL render targets during boot and resize.
const minRenderSize = 2;
const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: Math.max(minRenderSize, window.innerWidth),
  height: Math.max(minRenderSize, window.innerHeight),
  backgroundColor: "#070f26",
  scale: {
    mode: Phaser.Scale.RESIZE,
    autoCenter: Phaser.Scale.CENTER_BOTH,
    min: { width: minRenderSize, height: minRenderSize },
  },
  scene: [phaserScene],
});

function hudRaf(): void {
  if (sim.state.phase === "playing") syncUI();
  window.requestAnimationFrame(hudRaf);
}
window.requestAnimationFrame(hudRaf);

document.getElementById("btn-start")!.addEventListener("click", (e) => {
  (e.currentTarget as HTMLElement | null)?.blur();
  void audio.unlock();
  const evs = sim.start();
  phaserScene.handleJuiceEvents(evs);
  handleEvents(evs);
});

const doRestart = () => {
  (document.activeElement as HTMLElement | null)?.blur?.();
  void audio.unlock();
  clearInputs();
  const evs = sim.restart(sim.state.seed, true);
  phaserScene.handleJuiceEvents(evs);
  handleEvents(evs);
};
document.getElementById("btn-restart")!.addEventListener("click", doRestart);
document.getElementById("btn-hud-restart")!.addEventListener("click", doRestart);
muteBtnEl.addEventListener("click", (e) => {
  (e.currentTarget as HTMLElement | null)?.blur();
  void audio.unlock();
  audio.toggleMute();
  syncMuteButton();
});

// Effortless 1-finger relative slide drag anywhere on canvas (never snaps on touch-down!)
const phaserRoot = document.getElementById("phaser-root")!;
let activePointerId: number | null = null;
let dragAnchorClientX = 0;
let dragAnchorPlayerX = 0;

function clearDrag(): void {
  activePointerId = null;
  input.dragTargetX = null;
}
function clearInputs(): void {
  input.left = input.right = input.boost = false;
  clearDrag();
}

const updateRelativeDrag = (clientX: number) => {
  const rect = phaserRoot.getBoundingClientRect();
  if (rect.width <= 0) return;
  const effectiveLanePx = Math.max(115, Math.min(rect.width * 0.42, 185));
  const deltaWorldX = ((clientX - dragAnchorClientX) / effectiveLanePx) * PLAYER_CLAMP_X * 1.15;
  input.dragTargetX = Math.max(-PLAYER_CLAMP_X, Math.min(PLAYER_CLAMP_X, dragAnchorPlayerX + deltaWorldX));
};

phaserRoot.addEventListener("pointerdown", (e) => {
  if (sim.state.phase !== "playing" || activePointerId !== null || e.button !== 0) return;
  activePointerId = e.pointerId;
  dragAnchorClientX = e.clientX;
  dragAnchorPlayerX = sim.state.player.x;
  void audio.unlock();
  input.dragTargetX = dragAnchorPlayerX;
});
window.addEventListener("pointermove", (e) => {
  if (e.pointerId === activePointerId) updateRelativeDrag(e.clientX);
});
function finishDrag(e: PointerEvent): void {
  if (e.pointerId === activePointerId) clearDrag();
}
window.addEventListener("pointerup", finishDrag);
window.addEventListener("pointercancel", finishDrag);

window.addEventListener("keydown", (e) => {
  void audio.unlock();
  if (e.code === "ArrowLeft" || e.code === "KeyA") { e.preventDefault(); input.left = true; }
  if (e.code === "ArrowRight" || e.code === "KeyD") { e.preventDefault(); input.right = true; }
  if (e.code === "Space" || e.code === "ShiftLeft" || e.code === "ShiftRight") {
    e.preventDefault();
    input.boost = true;
    if (sim.state.phase === "menu") {
      const evs = sim.start();
      phaserScene.handleJuiceEvents(evs);
      handleEvents(evs);
    }
  }
  if (e.code === "KeyR" && sim.state.phase !== "menu") doRestart();
  if (e.code === "KeyM") {
    audio.toggleMute();
    syncMuteButton();
  }
});
window.addEventListener("keyup", (e) => {
  if (e.code === "ArrowLeft" || e.code === "KeyA") input.left = false;
  if (e.code === "ArrowRight" || e.code === "KeyD") input.right = false;
  if (e.code === "Space" || e.code === "ShiftLeft" || e.code === "ShiftRight") input.boost = false;
});

function bindTouch(id: string, key: "left" | "right" | "boost"): void {
  const el = document.getElementById(id)!;
  const on = (e: Event) => {
    if (e.cancelable) e.preventDefault();
    void audio.unlock();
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

window.addEventListener("blur", clearInputs);
window.addEventListener("resize", () => syncUI());
syncMuteButton();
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
      isReady(): boolean;
      getSnapshot(): unknown;
      reset(seed?: number): void;
      step(ticks: number, simInput?: Partial<SimInput>): void;
      applyConfigPatch(patch: Partial<GateRushTuningValues>): void;
    };
  }
}

window.__PRESSMAKE__ = {
  schemaVersion: 1,
  isReady() {
    return phaserScene.isSceneReady();
  },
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
        squad: s.squad,
        ringsPassed: s.gates.filter((g) => g.triggered).length,
        hull: s.squad,
        maxHull: s.maxSquadSeen,
        playerX: Math.round(s.player.x * 10) / 10,
        playerY: Math.round(s.player.y * 10) / 10,
        upgradeCount: s.weaponTier,
        weaponTier: s.weaponTier,
        barrelsDestroyed: s.barrelsDestroyed,
        gatesCharged: s.gatesCharged,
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
    clearInputs();
    const evs = sim.restart(seed ?? initialSeed, false);
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  },
  step(ticks: number, simInput?: Partial<SimInput>) {
    const merged: SimInput = {
      left: simInput?.left ?? input.left,
      right: simInput?.right ?? input.right,
      boost: simInput?.boost ?? input.boost,
      dragTargetX: simInput?.dragTargetX ?? input.dragTargetX,
    };
    const count = Math.max(0, Math.min(600, Math.floor(ticks)));
    for (let i = 0; i < count; i++) {
      const evs = sim.step(merged);
      if (evs.length) {
        phaserScene.handleJuiceEvents(evs);
        handleEvents(evs);
      }
    }
    phaserScene.syncPresentationToSim();
    syncUI();
  },
  applyConfigPatch(patch: Partial<GateRushTuningValues>) {
    sim.applyTuningPatch(patch);
  },
};

void game;
