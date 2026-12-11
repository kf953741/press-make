import Phaser from "phaser";
import assetsManifest from "./assets.manifest.json";
import configFile from "./config.json";
import { DashAudio } from "./game/audio.js";
import { PixelDashScene, type PixelDashAssetUrls } from "./game/phaserScene.js";
import { initDormantPreviewBridge, type TuningSpecLike } from "./game/previewBridge.js";
import {
  DASH_UPGRADES,
  PixelDashSim,
  getJumpPadVisualState,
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

const findSlot = (slotId: string) => assetsManifest.slots.find((s) => s.slotId === slotId);
const heroSlot = findSlot("hero-fox");
const heroIdle1Slot = findSlot("hero-fox-idle-1");
const heroRunSlots = [0, 1, 2, 3, 4, 5].map((i) => findSlot(`hero-fox-run-${i}`));
const heroJumpSlot = findSlot("hero-fox-jump");
const heroFallSlot = findSlot("hero-fox-fall");
const heroDashSlot = findSlot("hero-fox-dash");
const skylineSlot = findSlot("skyline-bg");
const crystalSlot = findSlot("dash-crystal");
const jumpPadSlot = findSlot("jump-pad");
const jumpPadCompressedSlot = findSlot("jump-pad-compressed");
const jumpPadExtendedSlot = findSlot("jump-pad-extended");
const portalSlot = findSlot("neon-portal");
const backdropSlot = findSlot("title-backdrop");

const sceneAssetUrls: PixelDashAssetUrls = {
  ...(heroSlot ? { heroUrl: `./${heroSlot.adoptedPath}` } : {}),
  ...(heroIdle1Slot ? { heroIdle1Url: `./${heroIdle1Slot.adoptedPath}` } : {}),
  ...(heroRunSlots.every(Boolean)
    ? { heroRunUrls: heroRunSlots.map((slot) => `./${slot!.adoptedPath}`) }
    : {}),
  ...(heroJumpSlot ? { heroJumpUrl: `./${heroJumpSlot.adoptedPath}` } : {}),
  ...(heroFallSlot ? { heroFallUrl: `./${heroFallSlot.adoptedPath}` } : {}),
  ...(heroDashSlot ? { heroDashUrl: `./${heroDashSlot.adoptedPath}` } : {}),
  ...(skylineSlot ? { skylineUrl: `./${skylineSlot.adoptedPath}` } : {}),
  ...(crystalSlot ? { crystalUrl: `./${crystalSlot.adoptedPath}` } : {}),
  ...(jumpPadSlot ? { jumpPadUrl: `./${jumpPadSlot.adoptedPath}` } : {}),
  ...(jumpPadCompressedSlot ? { jumpPadCompressedUrl: `./${jumpPadCompressedSlot.adoptedPath}` } : {}),
  ...(jumpPadExtendedSlot ? { jumpPadExtendedUrl: `./${jumpPadExtendedSlot.adoptedPath}` } : {}),
  ...(portalSlot ? { portalUrl: `./${portalSlot.adoptedPath}` } : {}),
};

const sim = new PixelDashSim(initialValues, initialSeed);
const audio = new DashAudio();

const keyState = {
  left: false,
  right: false,
  up: false,
  down: false,
  space: false,
  touchLeft: false,
  touchRight: false,
  touchJump: false,
  queuedDash: false,
};

function clearInputs(): void {
  keyState.left = false;
  keyState.right = false;
  keyState.up = false;
  keyState.down = false;
  keyState.space = false;
  keyState.touchLeft = false;
  keyState.touchRight = false;
  keyState.touchJump = false;
  keyState.queuedDash = false;
}

function readInputs(): SimInput {
  const dash = keyState.queuedDash;
  if (dash) keyState.queuedDash = false;
  return {
    left: keyState.left || keyState.touchLeft,
    right: keyState.right || keyState.touchRight,
    jump: keyState.space || keyState.up || keyState.touchJump,
    dash,
    up: keyState.up,
    down: keyState.down,
  };
}

function queueDash(): void {
  if (sim.state.phase === "playing") keyState.queuedDash = true;
}

function formatSpeedrunTime(ms: number): string {
  const totalCs = Math.floor(Math.max(0, ms) / 10);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60);
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

const shellEl = document.getElementById("game-shell")!;
const menuEl = document.getElementById("overlay-menu")!;
const hudEl = document.getElementById("hud")!;
const upgradeEl = document.getElementById("overlay-upgrade")!;
const upgradeListEl = document.getElementById("upgrade-list")!;
const endEl = document.getElementById("overlay-end")!;
const touchEl = document.getElementById("touch-controls")!;
const touchHintEl = document.getElementById("touch-hint")!;

const lanternsNumEl = document.getElementById("hud-lanterns-num")!;
const lanternsTotalEl = document.getElementById("hud-lanterns-total")!;
const timerEl = document.getElementById("hud-timer")!;
const comboEl = document.getElementById("hud-combo")!;
const heartEls = Array.from(document.querySelectorAll<SVGElement>("#hud-hull .pd-heart"));
const boostFillEl = document.getElementById("hud-boost-fill")!;
const toastEl = document.getElementById("hud-toast")!;
const muteBtnEl = document.getElementById("btn-mute")!;
const muteWavesEl = document.getElementById("mute-waves") as SVGElement | null;
const muteSlashEl = document.getElementById("mute-slash") as SVGElement | null;

const endEyebrowEl = document.getElementById("end-eyebrow")!;
const endTitleEl = document.getElementById("end-title")!;
const endGradeEl = document.getElementById("end-grade")!;
const endTimeEl = document.getElementById("end-time")!;
const endCoinsEl = document.getElementById("end-coins")!;
const endDeathsEl = document.getElementById("end-deaths")!;
const endStatsEl = document.getElementById("end-stats")!;

let toastTimer: number | undefined;
function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toastEl.hidden = true; }, 1400);
}

let touchHintTimer: number | undefined;
let touchHintDismissed = false;
function dismissTouchHint(): void {
  touchHintDismissed = true;
  if (touchHintTimer) {
    window.clearTimeout(touchHintTimer);
    touchHintTimer = undefined;
  }
  touchHintEl.hidden = true;
  touchHintEl.classList.remove("is-fading");
}

function triggerTouchHint(): void {
  const isTouchViewport = window.innerWidth <= 768 || navigator.maxTouchPoints > 0;
  if (!isTouchViewport) return;
  touchHintDismissed = false;
  touchHintEl.classList.remove("is-fading");
  touchHintEl.hidden = false;
  if (touchHintTimer) window.clearTimeout(touchHintTimer);
  touchHintTimer = window.setTimeout(() => {
    touchHintEl.classList.add("is-fading");
    touchHintTimer = window.setTimeout(() => {
      touchHintEl.hidden = true;
      touchHintEl.classList.remove("is-fading");
    }, 320);
  }, 2000);
}

function syncMuteUI(): void {
  const muted = audio.isMuted();
  muteBtnEl.dataset.muted = String(muted);
  muteBtnEl.setAttribute("aria-pressed", String(muted));
  if (muteWavesEl) muteWavesEl.style.display = muted ? "none" : "";
  if (muteSlashEl) muteSlashEl.style.display = muted ? "" : "none";
}

let lastPhase = sim.state.phase;

function syncUI(): void {
  const s = sim.state;
  const phaseChanged = s.phase !== lastPhase;
  lastPhase = s.phase;

  shellEl.setAttribute("data-phase", s.phase);
  menuEl.hidden = s.phase !== "menu";
  hudEl.hidden = s.phase === "menu";
  upgradeEl.hidden = s.phase !== "upgrade";
  endEl.hidden = s.phase !== "cleared" && s.phase !== "failed";
  const showTouch = s.phase === "playing" && (window.innerWidth <= 768 || navigator.maxTouchPoints > 0);
  touchEl.hidden = !showTouch;

  if (phaseChanged && s.phase === "playing") {
    triggerTouchHint();
  } else if (!showTouch && !touchHintDismissed) {
    touchHintEl.hidden = true;
  }

  lanternsNumEl.textContent = String(s.lanternsCollected);
  lanternsTotalEl.textContent = `/ ${s.totalLanterns}`;
  timerEl.textContent = formatSpeedrunTime(s.speedrunMs);

  if (s.combo > 1) {
    comboEl.textContent = `×${s.combo} CHAIN`;
    comboEl.hidden = false;
  } else {
    comboEl.hidden = true;
  }

  for (let i = 0; i < heartEls.length; i++) {
    heartEls[i]!.classList.toggle("is-empty", i >= s.hull);
  }
  boostFillEl.style.width = `${Math.round(sim.boostCharge * 100)}%`;

  if (s.phase === "cleared") {
    const grade = s.grade ?? "B";
    endEyebrowEl.textContent = "PORTAL BREACHED // SPEEDRUN CLEAR";
    endTitleEl.textContent = "冲破霓虹传送门";
    endGradeEl.textContent = grade;
    endGradeEl.dataset.grade = grade;
    endTimeEl.textContent = formatSpeedrunTime(s.speedrunMs);
    endCoinsEl.textContent = `${s.lanternsCollected} / ${s.totalLanterns}`;
    endDeathsEl.textContent = String(s.deaths);
    endStatsEl.textContent = `最终得分 ${s.score} · 评级 ${grade} 级 — 按 R 立即刷新个人速通纪录。`;
  } else if (s.phase === "failed") {
    endEyebrowEl.textContent = "SIGNAL LOST // RETRY";
    endTitleEl.textContent = "护盾耗尽 · 连接中断";
    endGradeEl.textContent = "F";
    endGradeEl.dataset.grade = "F";
    endTimeEl.textContent = formatSpeedrunTime(s.speedrunMs);
    endCoinsEl.textContent = `${s.lanternsCollected} / ${s.totalLanterns}`;
    endDeathsEl.textContent = String(s.deaths);
    endStatsEl.textContent = `本局得分 ${s.score} · 收集 ${s.lanternsCollected}/${s.totalLanterns} 枚星光，调整冲刺节奏再冲一局。`;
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
  sceneAssetUrls,
);

if (backdropSlot) {
  menuEl.dataset.backdropHash = backdropSlot.adoptedHash;
  // Let the live animated rain-night rooftop world shine on the curated template,
  // while immediately adopting any custom creator-replaced poster from Assets Workshop.
  const isBuiltInCurated =
    backdropSlot.provenance?.source === "procedural" ||
    backdropSlot.provenance?.provider === "pressmake-curated";
  if (!isBuiltInCurated) {
    menuEl.style.backgroundImage = `linear-gradient(96deg, rgba(8, 10, 24, 0.84), rgba(14, 14, 42, 0.25)), url("./${backdropSlot.adoptedPath}")`;
    menuEl.style.backgroundSize = "cover";
    menuEl.style.backgroundPosition = "center";
  }
}

const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: window.innerWidth,
  height: window.innerHeight,
  backgroundColor: "#121329",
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

const toggleMute = () => {
  audio.unlock();
  audio.setMuted(!audio.isMuted());
  syncMuteUI();
};
muteBtnEl.addEventListener("click", (e) => {
  (e.currentTarget as HTMLElement | null)?.blur();
  toggleMute();
});

window.addEventListener("keydown", (e) => {
  audio.unlock();
  if (e.code === "ArrowLeft" || e.code === "KeyA") { e.preventDefault(); keyState.left = true; }
  if (e.code === "ArrowRight" || e.code === "KeyD") { e.preventDefault(); keyState.right = true; }
  if (e.code === "ArrowDown" || e.code === "KeyS") { e.preventDefault(); keyState.down = true; }
  if (e.code === "ArrowUp" || e.code === "KeyW") {
    e.preventDefault();
    keyState.up = true;
    if (sim.state.phase === "menu") handleEvents(sim.start());
  }
  if (e.code === "Space") {
    e.preventDefault();
    keyState.space = true;
    if (sim.state.phase === "menu") handleEvents(sim.start());
  }
  if (e.code === "ShiftLeft" || e.code === "ShiftRight" || e.code === "KeyX" || e.code === "KeyK") {
    e.preventDefault();
    if (!e.repeat) queueDash();
  }
  if (e.code === "KeyM" && !e.repeat) {
    toggleMute();
  }
  if (e.code === "KeyR" && sim.state.phase !== "menu") doRestart();
  if (sim.state.phase === "upgrade") {
    const idx = Number(e.key) - 1;
    if (idx >= 0 && idx < DASH_UPGRADES.length) handleEvents(sim.selectUpgrade(DASH_UPGRADES[idx]!.id));
  }
});

window.addEventListener("keyup", (e) => {
  if (e.code === "ArrowLeft" || e.code === "KeyA") keyState.left = false;
  if (e.code === "ArrowRight" || e.code === "KeyD") keyState.right = false;
  if (e.code === "ArrowDown" || e.code === "KeyS") keyState.down = false;
  if (e.code === "ArrowUp" || e.code === "KeyW") keyState.up = false;
  if (e.code === "Space") keyState.space = false;
});

function bindTouch(id: string, key: "touchLeft" | "touchRight" | "touchJump"): void {
  const el = document.getElementById(id)!;
  const on = (e: Event) => {
    if (e.cancelable) e.preventDefault();
    audio.unlock();
    dismissTouchHint();
    keyState[key] = true;
  };
  const off = (e: Event) => {
    if (e.cancelable) e.preventDefault();
    keyState[key] = false;
  };
  el.addEventListener("pointerdown", on);
  el.addEventListener("pointerup", off);
  el.addEventListener("pointercancel", off);
  el.addEventListener("pointerleave", off);
  el.addEventListener("touchstart", on, { passive: false });
  el.addEventListener("touchend", off, { passive: false });
  el.addEventListener("touchcancel", off, { passive: false });
}
bindTouch("touch-left", "touchLeft");
bindTouch("touch-right", "touchRight");
bindTouch("touch-boost", "touchJump");

document.getElementById("touch-dash")!.addEventListener("pointerdown", (e) => {
  if (e.cancelable) e.preventDefault();
  audio.unlock();
  dismissTouchHint();
  queueDash();
});

// Clean-cover hook for Studio cover captures
window.addEventListener("pressmake:capture-clean-cover", (ev: Event) => {
  const detail = (ev as CustomEvent<{ active?: boolean }>).detail;
  const active = Boolean(detail?.active);
  if (active) {
    shellEl.dataset.cleanCover = "true";
  } else {
    delete shellEl.dataset.cleanCover;
  }
});

window.addEventListener("blur", clearInputs);
window.addEventListener("visibilitychange", () => {
  if (document.hidden) clearInputs();
});
window.addEventListener("resize", () => syncUI());
syncMuteUI();
syncUI();

initDormantPreviewBridge({
  sim,
  specs: configFile.specs as readonly TuningSpecLike[],
  isReady: () => phaserScene.isSceneReady(),
  projectObjects: () => phaserScene.projectObjects(),
  setSelectedObjectId: (objectId) => phaserScene.setSelectedObjectId(objectId),
  onObjectPropPatch: (objectId, patch) => phaserScene.applyObjectPropOverride(objectId, patch),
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
    const heroAnim = phaserScene.getHeroAnimResolution();
    const activePad = s.jumpPads.find((pad) => pad.compressTicks > 0);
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
        playerVy: Math.round(s.player.vy * 10) / 10,
        upgradeCount: s.activeUpgradeIds.length,
        boostCharge: sim.boostCharge,
        speedrunMs: s.speedrunMs,
        deaths: s.deaths,
        wallSliding: s.player.wallSlideDir !== 0,
        heroTextureLoaded: phaserScene.isHeroTextureLoaded(),
        heroAnimState: heroAnim.state,
        heroTextureKey: heroAnim.textureKey,
        heroRotationRad: Math.round(heroAnim.rotationRad * 1000) / 1000,
        activeSpringState: activePad ? getJumpPadVisualState(activePad) : "idle",
        backdropAssetHash: backdropSlot?.adoptedHash ?? "",
        rendererType: game.renderer?.type === Phaser.WEBGL ? "webgl" : "canvas",
      },
      recentEvents: s.recentEvents.map((e) => e.event),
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
      up: simInput?.up ?? held.up,
      down: simInput?.down ?? held.down,
    };
    const count = Math.max(0, Math.min(600, Math.floor(ticks)));
    for (let i = 0; i < count; i++) {
      const evs = sim.step(merged);
      phaserScene.syncAfterExternalStep();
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
