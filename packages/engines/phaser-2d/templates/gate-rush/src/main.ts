import Phaser from "phaser";
import { createVitalityBarController } from "@pressmake/game-sdk/ui-surface";
import assetsManifest from "./assets.manifest.json";
import configFile from "./config.json";
import { GateAudio } from "./game/audio.js";
import { GateRushScene, type GateRushAssetUrls } from "./game/phaserScene.js";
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

const findAssetUrl = (slotId: string): string | undefined => {
  const slot = assetsManifest.slots.find((s) => s.slotId === slotId);
  return slot ? `./${slot.adoptedPath}` : undefined;
};

const assetUrls: GateRushAssetUrls = {
  skybridgeBg: findAssetUrl("skybridge-bg"),
  heroTrooper: findAssetUrl("hero-trooper"),
  enemyTrooper: findAssetUrl("enemy-trooper"),
  titanBoss: findAssetUrl("titan-boss"),
  tacticalBarrel: findAssetUrl("tactical-barrel"),
};

const sim = new GateRushSim(initialValues, initialSeed);
const audio = new GateAudio();
const input: SimInput = { left: false, right: false, boost: false, dragTargetX: null };

const shellEl = document.getElementById("game-shell")!;
const menuEl = document.getElementById("overlay-menu")!;
const hudEl = document.getElementById("hud")!;
const endEl = document.getElementById("overlay-end")!;
const touchEl = document.getElementById("touch-controls")!;
const scrimTopEl = document.getElementById("scrim-top")!;
const scrimBottomEl = document.getElementById("scrim-bottom")!;
const gestureHintEl = document.getElementById("gesture-hint")!;

const squadEl = document.getElementById("hud-squad")!;
const scoreEl = document.getElementById("hud-score")!;
const weaponEl = document.getElementById("hud-weapon")!;
const progressFillEl = document.getElementById("hud-progress-fill")!;
const bossLabelEl = document.getElementById("hud-boss-label")!;
const bossTrackEl = document.getElementById("hud-boss-track")!;
const bossTrailEl = document.getElementById("hud-boss-trail")!;
const bossFillEl = document.getElementById("hud-boss-fill")!;
const boostBtnEl = document.getElementById("touch-boost")!;
const boostRingEl = document.getElementById("hud-boost-ring") as unknown as SVGCircleElement;
const muteBtnEl = document.getElementById("btn-hud-mute")!;
const toastEl = document.getElementById("hud-toast")!;
const endEyebrowEl = document.getElementById("end-eyebrow")!;
const endTitleEl = document.getElementById("end-title")!;
const endStatScoreEl = document.getElementById("end-stat-score")!;
const endStatSquadEl = document.getElementById("end-stat-squad")!;
const endStatPeakEl = document.getElementById("end-stat-peak")!;
const endStatWeaponEl = document.getElementById("end-stat-weapon")!;
const endStatsEl = document.getElementById("end-stats")!;

const RING_CIRCUMFERENCE = 2 * Math.PI * 26;
const BOSS_REVEAL_DIST = 960;

// Official 120ms-hold + 300ms-ease delayed damage trail controller for Obsidian Titan vitality bar
let bossBarMaxHp = Math.max(1, initialValues.bossHp);
let bossBarCtrl = createVitalityBarController({ maxHp: bossBarMaxHp, initialHp: bossBarMaxHp, holdMs: 120, easeMs: 300 });
let lastHudRafMs = performance.now();

// 2-second whisper first-action drag hint lifecycle
let hintDismissed = false;
let hintAutoTimer: number | undefined;
let hintHideTimer: number | undefined;
let cleanCoverActive = false;

function armGestureHint(): void {
  hintDismissed = false;
  if (hintAutoTimer) window.clearTimeout(hintAutoTimer);
  if (hintHideTimer) window.clearTimeout(hintHideTimer);
  gestureHintEl.removeAttribute("data-fading");
  const label = gestureHintEl.querySelector<HTMLElement>(".gr-drag-text");
  if (label) {
    label.textContent = isTouchDeviceViewport() ? "左右滑动带领军团" : "A D / 拖动带领军团 · Space 齐射";
  }
  gestureHintEl.hidden = cleanCoverActive || sim.state.phase !== "playing";
  hintAutoTimer = window.setTimeout(() => dismissGestureHint(), 2100);
}

function dismissGestureHint(): void {
  if (hintDismissed) return;
  hintDismissed = true;
  if (hintAutoTimer) {
    window.clearTimeout(hintAutoTimer);
    hintAutoTimer = undefined;
  }
  gestureHintEl.setAttribute("data-fading", "true");
  if (hintHideTimer) window.clearTimeout(hintHideTimer);
  hintHideTimer = window.setTimeout(() => {
    gestureHintEl.hidden = true;
  }, 380);
}

function resetBossVitalityBar(): void {
  const boss = sim.state.barricades.find((b) => b.isBoss);
  bossBarMaxHp = Math.max(1, boss?.maxHp ?? sim.tuning.bossHp);
  bossBarCtrl = createVitalityBarController({
    maxHp: bossBarMaxHp,
    initialHp: boss?.hp ?? bossBarMaxHp,
    holdMs: 120,
    easeMs: 300,
  });
}

let toastTimer: number | undefined;
function showToast(msg: string): void {
  if (cleanCoverActive) return;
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

function isTouchDeviceViewport(): boolean {
  return window.innerWidth <= 768 || navigator.maxTouchPoints > 0;
}

function syncUI(dtMs = 16): void {
  const s = sim.state;
  const playing = s.phase === "playing";
  const showHud = !cleanCoverActive && s.phase !== "menu";
  shellEl.setAttribute("data-phase", s.phase);
  menuEl.hidden = cleanCoverActive || s.phase !== "menu";
  hudEl.hidden = !showHud;
  scrimTopEl.hidden = !showHud;
  scrimBottomEl.hidden = !showHud;
  endEl.hidden = cleanCoverActive || (s.phase !== "cleared" && s.phase !== "failed");
  touchEl.hidden = cleanCoverActive || !(playing && isTouchDeviceViewport());
  if (!playing || cleanCoverActive) {
    gestureHintEl.hidden = true;
  }

  // Frameless left metrics (pure tabular numerals, zero capsule boxes!)
  squadEl.textContent = String(s.squad);
  scoreEl.textContent = `${s.score.toLocaleString("en-US")} PTS`;
  weaponEl.textContent = `LV.${s.weaponTier + 1}`;
  weaponEl.hidden = s.weaponTier <= 0;

  // Stage hairline progress
  const pct = Math.min(100, Math.max(0, (s.player.y / s.finishY) * 100));
  progressFillEl.style.width = `${pct.toFixed(1)}%`;

  // Minimal Obsidian Titan 5px vitality track with 120ms delayed white damage trail
  const boss = s.barricades.find((b) => b.isBoss);
  const bossInSight = Boolean(
    boss &&
      !boss.defeated &&
      s.phase === "playing" &&
      boss.y - s.player.y <= BOSS_REVEAL_DIST,
  );
  if (boss && boss.maxHp !== bossBarMaxHp) {
    bossBarMaxHp = Math.max(1, boss.maxHp);
    bossBarCtrl = createVitalityBarController({
      maxHp: bossBarMaxHp,
      initialHp: boss.hp,
      holdMs: 120,
      easeMs: 300,
    });
  }
  if (boss) {
    bossBarCtrl.setHp(boss.defeated ? 0 : boss.hp);
  }
  const barSnap = bossBarCtrl.step(dtMs);
  bossLabelEl.hidden = !bossInSight;
  bossTrackEl.hidden = !bossInSight;
  if (bossInSight && boss) {
    bossLabelEl.textContent = boss.enraged ? "OBSIDIAN TITAN · ENRAGED" : "OBSIDIAN TITAN";
    bossTrackEl.setAttribute("data-enraged", boss.enraged ? "true" : "false");
    bossFillEl.style.width = `${(barSnap.currentRatio * 100).toFixed(2)}%`;
    bossTrailEl.style.width = `${(barSnap.trailRatio * 100).toFixed(2)}%`;
  }

  // Contextual sculpted brass-amber Overdrive orb state + circular charge ring
  const boostReady = s.boostCharge >= 0.45 && s.boostTicksLeft === 0;
  boostBtnEl.setAttribute("data-ready", boostReady ? "true" : "false");
  const chargeClamped = Math.max(0, Math.min(1, s.boostCharge));
  boostRingEl.style.strokeDashoffset = (RING_CIRCUMFERENCE * (1 - chargeClamped)).toFixed(2);

  if (s.phase === "cleared") {
    const tierName = WEAPON_TIER_NAMES[s.weaponTier] ?? "超载激光";
    endEyebrowEl.textContent = "TITAN FORTRESS BREACHED";
    endTitleEl.textContent = "击破黑曜巨神！";
    endStatScoreEl.textContent = s.score.toLocaleString("en-US");
    endStatSquadEl.textContent = `${s.squad} 人`;
    endStatPeakEl.textContent = `${s.maxSquadSeen} 人`;
    endStatWeaponEl.textContent = `LV.${s.weaponTier + 1}`;
    endStatsEl.textContent = `武器 ${tierName} · 爆破 ${s.barrelsDestroyed} 个炸药桶 · 充能算术门 ${s.gatesCharged} 次`;
  } else if (s.phase === "failed") {
    endEyebrowEl.textContent = "SQUAD ELIMINATED";
    endTitleEl.textContent = "军团全员阵亡";
    endStatScoreEl.textContent = s.score.toLocaleString("en-US");
    endStatSquadEl.textContent = "0 人";
    endStatPeakEl.textContent = `${s.maxSquadSeen} 人`;
    endStatWeaponEl.textContent = `LV.${s.weaponTier + 1}`;
    endStatsEl.textContent = "射击红色减员门可将其反转充能为蓝绿增益门，抢占 ×2 与补给箱再来！";
  }
}

function handleEvents(events: SimEvent[]): void {
  for (const ev of events) {
    audio.playEvent(ev);
    if (ev.event === "game_start" || ev.event === "game_restart") {
      resetBossVitalityBar();
      if (sim.state.phase === "playing") armGestureHint();
    } else if (ev.message) {
      showToast(ev.message);
    }
  }
  syncUI(0);
}

const phaserScene = new GateRushScene(sim, () => input, handleEvents, assetUrls);

// An embedded game can boot before its frame is laid out. Phaser allocates
// both full- and half-size WebGL render targets during boot and resize.
const minRenderSize = 2;
const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: Math.max(minRenderSize, window.innerWidth),
  height: Math.max(minRenderSize, window.innerHeight),
  backgroundColor: "#141926",
  scale: {
    mode: Phaser.Scale.RESIZE,
    autoCenter: Phaser.Scale.CENTER_BOTH,
    min: { width: minRenderSize, height: minRenderSize },
  },
  scene: [phaserScene],
});

function hudRaf(now: number): void {
  const dtMs = Math.min(64, Math.max(0, now - lastHudRafMs));
  lastHudRafMs = now;
  if (sim.state.phase === "playing") syncUI(dtMs);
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

// Seamless full-canvas one-thumb relative drag steering (zero snap on touch-down!)
const phaserRoot = document.getElementById("phaser-root")!;
const steerZoneEl = document.getElementById("touch-right")!;
let activePointerId: number | null = null;
let dragAnchorClientX = 0;
let dragAnchorPlayerX = 0;
let steerZoneTouchActive = false;

function clearDrag(): void {
  activePointerId = null;
  input.dragTargetX = null;
  if (steerZoneTouchActive) {
    steerZoneTouchActive = false;
    input.right = false;
  }
}

function clearInputs(): void {
  input.left = false;
  input.right = false;
  input.boost = false;
  clearDrag();
}

const updateRelativeDrag = (clientX: number) => {
  const rect = phaserRoot.getBoundingClientRect();
  if (rect.width <= 0) return;
  const deltaPx = clientX - dragAnchorClientX;
  if (Math.abs(deltaPx) >= 5) {
    dismissGestureHint();
    if (steerZoneTouchActive) {
      steerZoneTouchActive = false;
      input.right = false;
    }
  }
  const effectiveLanePx = Math.max(115, Math.min(rect.width * 0.42, 185));
  const deltaWorldX = (deltaPx / effectiveLanePx) * PLAYER_CLAMP_X * 1.15;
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

// Invisible right-side one-thumb gesture zone:
// Dragging seamlessly steers 1:1 relative; stationary hold steers right & stops with zero drift on release.
const startSteerZone = (clientX: number, pointerId: number | null) => {
  if (sim.state.phase !== "playing") return;
  void audio.unlock();
  dismissGestureHint();
  dragAnchorClientX = clientX;
  dragAnchorPlayerX = sim.state.player.x;
  if (pointerId !== null) activePointerId = pointerId;
  steerZoneTouchActive = true;
  input.right = true;
  input.dragTargetX = null;
};

const endSteerZone = () => {
  steerZoneTouchActive = false;
  input.right = false;
  input.dragTargetX = null;
  activePointerId = null;
};

steerZoneEl.addEventListener("pointerdown", (e) => {
  if (e.cancelable) e.preventDefault();
  startSteerZone(e.clientX, e.pointerId);
});
steerZoneEl.addEventListener("touchstart", (e) => {
  if (e.cancelable) e.preventDefault();
  const t = e.changedTouches[0];
  startSteerZone(t ? t.clientX : dragAnchorClientX, null);
}, { passive: false });
steerZoneEl.addEventListener("touchmove", (e) => {
  const t = e.changedTouches[0];
  if (t && Math.abs(t.clientX - dragAnchorClientX) >= 5) {
    if (e.cancelable) e.preventDefault();
    updateRelativeDrag(t.clientX);
  }
}, { passive: false });
steerZoneEl.addEventListener("touchend", (e) => {
  if (e.cancelable) e.preventDefault();
  endSteerZone();
}, { passive: false });
steerZoneEl.addEventListener("touchcancel", (e) => {
  if (e.cancelable) e.preventDefault();
  endSteerZone();
}, { passive: false });

window.addEventListener("pointermove", (e) => {
  if (e.pointerId === activePointerId) {
    if (!steerZoneTouchActive || Math.abs(e.clientX - dragAnchorClientX) >= 5) {
      updateRelativeDrag(e.clientX);
    }
  }
});

function finishDrag(e: PointerEvent): void {
  if (e.pointerId === activePointerId) clearDrag();
}
window.addEventListener("pointerup", finishDrag);
window.addEventListener("pointercancel", finishDrag);

window.addEventListener("keydown", (e) => {
  void audio.unlock();
  if (e.code === "ArrowLeft" || e.code === "KeyA") {
    e.preventDefault();
    input.left = true;
    dismissGestureHint();
  }
  if (e.code === "ArrowRight" || e.code === "KeyD") {
    e.preventDefault();
    input.right = true;
    dismissGestureHint();
  }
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

function bindBoostOrb(): void {
  const on = (e: Event) => {
    if (e.cancelable) e.preventDefault();
    void audio.unlock();
    input.boost = true;
  };
  const off = (e: Event) => {
    if (e.cancelable) e.preventDefault();
    input.boost = false;
  };
  boostBtnEl.addEventListener("pointerdown", on);
  boostBtnEl.addEventListener("pointerup", off);
  boostBtnEl.addEventListener("pointercancel", off);
  boostBtnEl.addEventListener("pointerleave", off);
  boostBtnEl.addEventListener("touchstart", on, { passive: false });
  boostBtnEl.addEventListener("touchend", off, { passive: false });
  boostBtnEl.addEventListener("touchcancel", off, { passive: false });
}
bindBoostOrb();

window.addEventListener("pressmake:capture-clean-cover", (ev: Event) => {
  const detail = (ev as CustomEvent<{ active?: boolean }>).detail;
  cleanCoverActive = detail?.active !== false;
  syncUI(0);
});

window.addEventListener("blur", clearInputs);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearInputs();
});
window.addEventListener("resize", () => syncUI(0));
syncMuteButton();
syncUI(0);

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
      getUiLayout?(): unknown[];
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
      objects: phaserScene.projectObjects()
        .filter((object) => object.kind === "player" || object.screenBounds)
        .map(({ sceneId, objectId, label, kind, screenBounds }) => ({
          sceneId, objectId, label, kind, ...(screenBounds ? { screenBounds } : {}),
        })),
    };
  },
  getUiLayout() {
    if (sim.state.phase !== "playing" || !isTouchDeviceViewport()) return [];
    const rect = phaserRoot.getBoundingClientRect();
    return [
      {
        id: "skybridge-drag-steer",
        kind: "gesture-zone",
        paradigm: "one-thumb-drag-steer",
        actionIds: ["steer-left", "steer-right"],
        rectCss: [Math.round(rect.left), Math.round(rect.top + rect.height * 0.45), Math.round(rect.width), Math.round(rect.height * 0.45)],
        visible: true,
      },
    ];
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
    syncUI(16);
  },
  applyConfigPatch(patch: Partial<GateRushTuningValues>) {
    sim.applyTuningPatch(patch);
  },
};

void game;
