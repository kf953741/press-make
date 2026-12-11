import { createFixedStepPresentation, lerpPresentationAngle, lerpPresentationValue } from "@pressmake/game-sdk";
import configFile from "./config.json" with { type: "json" };
import { initDormantPreviewBridge, type TuningSpecLike } from "./game/previewBridge.js";
import { SCENE_ID, STEP, SandKiteRescueSim, type Phase, type SandKiteInput, type SandKiteTuning } from "./game/sim.js";
import { createSandKiteView, type SandKiteRenderPose } from "./game/view.js";

declare global {
  interface Window {
    __PRESSMAKE__?: Record<string, unknown>;
  }
}

const query = new URLSearchParams(window.location.search);
const rawSeed = query.get("seed");
const parsedSeed = rawSeed !== null && /^-?\d+$/.test(rawSeed.trim()) ? Number.parseInt(rawSeed.trim(), 10) : 42;
const initialSeed = Number.isSafeInteger(parsedSeed) ? parsedSeed : 42;
const initialSceneId = query.get("scene")?.trim() || SCENE_ID;

const initialTuning: SandKiteTuning = {
  carveSpeed: configFile.values.carveSpeed,
  turnGrip: configFile.values.turnGrip,
  kiteLift: configFile.values.kiteLift,
  vfxIntensity: configFile.values.vfxIntensity,
  reducedMotion: configFile.values.reducedMotion,
};

function find<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing Sand Kite Rescue UI element #${id}`);
  return el as T;
}

const shellEl = find("game-shell");
const stageEl = find("three-root");
const welcomeEl = find("welcome");
const startBtn = find<HTMLButtonElement>("btn-start");
const playingUiEl = find("playing-ui");
const rescuedEl = find("hud-rescued");
const scoreEl = find("hud-score");
const speedEl = find("hud-speed");
const fuelEl = find("hud-fuel");
const hullEl = find("hud-hull");
const pauseBtn = find<HTMLButtonElement>("btn-pause");
const hudRestartBtn = find<HTMLButtonElement>("btn-hud-restart");
const toastEl = find("hud-toast");
const touchPadEl = find("touch-pad");
const endPanelEl = find("end-panel");
const endTitleEl = find("end-title");
const endDescEl = find("end-desc");
const endRestartBtn = find<HTMLButtonElement>("btn-restart");

const sim = new SandKiteRescueSim(initialTuning, initialSeed, initialSceneId);
const view = createSandKiteView(stageEl, sim);

const readPose = (): SandKiteRenderPose => ({
  x: sim.state.x,
  y: sim.state.y,
  z: sim.state.z,
  heading: sim.state.heading,
  carveAngle: sim.state.carveAngle,
  speed: sim.state.speed,
  normal: [sim.state.normal[0], sim.state.normal[1], sim.state.normal[2]],
  grounded: sim.state.grounded,
  boosting: sim.state.boosting,
  airTime: sim.state.airTime,
  lastLandingImpact: sim.state.lastLandingImpact,
});

const presentation = createFixedStepPresentation(
  readPose(),
  (src) => ({ ...src, normal: [src.normal[0], src.normal[1], src.normal[2]] as const }),
  (a, b, alpha) => ({
    x: lerpPresentationValue(a.x, b.x, alpha),
    y: lerpPresentationValue(a.y, b.y, alpha),
    z: lerpPresentationValue(a.z, b.z, alpha),
    heading: lerpPresentationAngle(a.heading, b.heading, alpha),
    carveAngle: lerpPresentationValue(a.carveAngle, b.carveAngle, alpha),
    speed: lerpPresentationValue(a.speed, b.speed, alpha),
    normal: [
      lerpPresentationValue(a.normal[0], b.normal[0], alpha),
      lerpPresentationValue(a.normal[1], b.normal[1], alpha),
      lerpPresentationValue(a.normal[2], b.normal[2], alpha),
    ] as const,
    grounded: alpha >= 0.5 ? b.grounded : a.grounded,
    boosting: alpha >= 0.5 ? b.boosting : a.boosting,
    airTime: lerpPresentationValue(a.airTime, b.airTime, alpha),
    lastLandingImpact: lerpPresentationValue(a.lastLandingImpact, b.lastLandingImpact, alpha),
  }),
);

const pressedCodes = new Set<string>();
const heldPointers = new Map<number, string>();
const neutralInput: SandKiteInput = {
  left: false,
  right: false,
  throttle: false,
  brake: false,
  boost: false,
  jump: false,
};
let scriptedInput: SandKiteInput | null = null;
let automaticStep = true;
let accumulator = 0;
let shownPhase: Phase | null = null;
let lastRescued = 0;
let toastTimer: number | undefined;

function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
    toastEl.textContent = "";
  }, 1600);
}

function clearControls(): void {
  pressedCodes.clear();
  heldPointers.clear();
  scriptedInput = null;
  for (const btn of touchPadEl.querySelectorAll(".is-held")) {
    btn.classList.remove("is-held");
  }
}

function readInput(): SandKiteInput {
  if (scriptedInput) return scriptedInput;
  const held = new Set(heldPointers.values());
  const hasKey = (...codes: string[]) => codes.some((c) => pressedCodes.has(c));
  return {
    left: held.has("left") || hasKey("ArrowLeft", "KeyA"),
    right: held.has("right") || hasKey("ArrowRight", "KeyD"),
    throttle: held.has("throttle") || hasKey("ArrowUp", "KeyW"),
    brake: held.has("brake") || hasKey("ArrowDown", "KeyS"),
    boost: held.has("boost") || hasKey("Space", "ShiftLeft", "ShiftRight"),
    jump: hasKey("KeyJ"),
  };
}

function syncUi(force = false): void {
  if (shownPhase !== sim.phase || force) {
    shellEl.dataset.phase = sim.phase;
    welcomeEl.hidden = sim.phase !== "menu";
    playingUiEl.hidden = sim.phase === "menu";
    endPanelEl.hidden = sim.phase !== "paused" && sim.phase !== "cleared" && sim.phase !== "failed";
    endRestartBtn.textContent = sim.phase === "paused" ? "继续滑行 ▶" : "再来一趟 ↻";
    pauseBtn.textContent = sim.phase === "paused" ? "▶" : "Ⅱ";
    pauseBtn.setAttribute("aria-label", sim.phase === "paused" ? "继续滑行" : "暂停");
    if (sim.phase === "paused") {
      endTitleEl.textContent = "救援暂停";
      endDescEl.textContent = "按 Esc 继续沙海疾驰，或点击下方继续滑行。";
    } else if (sim.phase === "cleared") {
      endTitleEl.textContent = "全员营救成功！";
      endDescEl.textContent = `营救 ${sim.rescuedCount} / ${sim.travelers.length} 位旅人 · 总分 ${sim.score}`;
    } else if (sim.phase === "failed") {
      endTitleEl.textContent = sim.hull <= 0 ? "沙暴损毁滑板" : "本趟救援结束";
      endDescEl.textContent = `已营救 ${sim.rescuedCount} 位旅人 · 积分 ${sim.score} · 拉升风筝可越过沙暴！`;
    }
    shownPhase = sim.phase;
  }

  if (sim.rescuedCount > lastRescued) {
    showToast(`营救成功！连击 ×${sim.combo} · 风能 +35%`);
  }
  lastRescued = sim.rescuedCount;

  rescuedEl.textContent = `${sim.rescuedCount} / ${sim.travelers.length}`;
  scoreEl.textContent = String(sim.score);
  speedEl.textContent = `${Math.round(sim.state.speed * 3.6)} km/h`;
  fuelEl.style.width = `${Math.round(Math.max(0, Math.min(1, sim.state.fuel)) * 100)}%`;
  hullEl.textContent = String(sim.hull);
}

function snapshot() {
  return sim.getSnapshot(view.objects(sim), view.getQualityMetrics());
}

type StartOpt = { seed?: number; sceneId?: string; startSceneId?: string };
function restart(start?: StartOpt | number, autoPlay = true) {
  const opts = typeof start === "number" ? { seed: start } : (start ?? {});
  const nextSeed = typeof opts.seed === "number" && Number.isSafeInteger(opts.seed) ? opts.seed : sim.seed;
  const nextScene = opts.startSceneId || opts.sceneId || sim.sceneId;
  sim.restart(nextSeed, autoPlay, nextScene);
  lastRescued = 0;
  window.clearTimeout(toastTimer);
  toastEl.hidden = true;
  accumulator = 0;
  presentation.reset(readPose());
  clearControls();
  view.reset(sim, automaticStep);
  if (autoPlay) view.audio.unlock(); else view.audio.suspend();
  syncUi(true);
  return snapshot();
}

function applyConfigPatch(patch: Record<string, unknown>): SandKiteTuning {
  const nextPatch: Partial<SandKiteTuning> = {};
  for (const spec of configFile.specs) {
    const val = patch[spec.key];
    if (spec.type === "boolean") {
      if (typeof val === "boolean") nextPatch.reducedMotion = val;
    } else if (
      spec.type === "number" &&
      typeof val === "number" &&
      Number.isFinite(val) &&
      "min" in spec &&
      typeof spec.min === "number" &&
      typeof spec.max === "number" &&
      typeof spec.step === "number" &&
      spec.step > 0
    ) {
      const clamped = Math.max(spec.min, Math.min(spec.max, val));
      const snapped = Number((spec.min + Math.round((clamped - spec.min) / spec.step) * spec.step).toFixed(4));
      const bounded = Math.max(spec.min, Math.min(spec.max, snapped));
      switch (spec.key) {
        case "carveSpeed":
          nextPatch.carveSpeed = bounded;
          break;
        case "turnGrip":
          nextPatch.turnGrip = bounded;
          break;
        case "kiteLift":
          nextPatch.kiteLift = bounded;
          break;
        case "vfxIntensity":
          nextPatch.vfxIntensity = bounded;
          break;
      }
    }
  }
  const tuning = sim.applyTuningPatch(nextPatch);
  view.setTuning(tuning);
  return tuning;
}

startBtn.addEventListener("click", () => {
  view.audio.unlock();
  sim.start();
  accumulator = 0;
  presentation.reset(readPose());
  clearControls();
  syncUi(true);
});

hudRestartBtn.addEventListener("click", () => {
  view.audio.unlock();
  restart(undefined, true);
});

function setPaused(paused: boolean): void {
  if (sim.phase !== "paused" && sim.phase !== "playing") return;
  if (paused !== (sim.phase === "paused")) sim.togglePause();
  clearControls();
  accumulator = 0;
  presentation.reset(readPose());
  if (paused) view.audio.suspend();
  else view.audio.unlock();
  syncUi(true);
}

endRestartBtn.addEventListener("click", () => {
  if (sim.phase === "paused") setPaused(false);
  else restart(undefined, true);
});
pauseBtn.addEventListener("click", () => setPaused(sim.phase !== "paused"));

const GAME_KEYS = new Set([
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
  "KeyA", "KeyD", "KeyW", "KeyS", "Space", "ShiftLeft", "ShiftRight", "KeyJ", "KeyR", "Escape",
]);

window.addEventListener("keydown", (ev) => {
  if (!GAME_KEYS.has(ev.code)) return;
  if (ev.code === "KeyR" && !ev.repeat && sim.phase !== "menu") {
    ev.preventDefault();
    restart(undefined, true);
    return;
  }
  if (ev.code === "Escape" && !ev.repeat && sim.phase !== "menu") {
    ev.preventDefault();
    setPaused(sim.phase !== "paused");
    return;
  }
  if (sim.phase !== "menu") ev.preventDefault();
  pressedCodes.add(ev.code);
});

window.addEventListener("keyup", (ev) => {
  pressedCodes.delete(ev.code);
});
window.addEventListener("blur", clearControls);

for (const btn of touchPadEl.querySelectorAll<HTMLButtonElement>("[data-move]")) {
  const move = btn.dataset.move!;
  const down = (id: number, ev: Event) => {
    if (sim.phase !== "playing") return;
    if (ev.cancelable) ev.preventDefault();
    view.audio.unlock();
    heldPointers.set(id, move);
    btn.classList.add("is-held");
  };
  const up = (id: number) => {
    heldPointers.delete(id);
    if (![...heldPointers.values()].includes(move)) btn.classList.remove("is-held");
  };
  btn.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0) return;
    down(ev.pointerId, ev);
  });
  btn.addEventListener("pointerup", (ev) => up(ev.pointerId));
  btn.addEventListener("pointercancel", (ev) => up(ev.pointerId));
  btn.addEventListener("touchstart", (ev) => {
    for (const t of Array.from(ev.changedTouches)) down(t.identifier + 1000, ev);
  }, { passive: false });
  btn.addEventListener("touchend", (ev) => {
    for (const t of Array.from(ev.changedTouches)) up(t.identifier + 1000);
  });
  btn.addEventListener("touchcancel", (ev) => {
    for (const t of Array.from(ev.changedTouches)) up(t.identifier + 1000);
  });
}

window.__PRESSMAKE__ = {
  schemaVersion: 1,
  isReady: () => true,
  getSnapshot: snapshot,
  getState: snapshot,
  start: (start?: StartOpt | number) => {
    if (start === undefined && sim.phase === "menu") {
      sim.start();
      presentation.reset(readPose());
      syncUi(true);
      return snapshot();
    }
    return restart(start, true);
  },
  restart,
  reset: (start?: StartOpt | number) => restart(start, false),
  setStartConfig: (start: StartOpt) => restart(start, false),
  setSeed: (seed: number) => restart(seed, sim.phase === "playing"),
  setSceneId: (sceneId: string) => restart({ sceneId }, sim.phase === "playing"),
  setAutomaticStep(enabled: boolean) {
    automaticStep = enabled;
    accumulator = 0;
    presentation.reset(readPose());
  },
  applyConfigPatch,
  setConfig: (next: Record<string, unknown>) =>
    applyConfigPatch(next.values && typeof next.values === "object" ? (next.values as Record<string, unknown>) : next),
  step(ticks = 1, input: Partial<SandKiteInput> = {}) {
    const n = Number.isFinite(ticks) ? Math.max(0, Math.min(3600, Math.floor(ticks))) : 0;
    const controls = { ...neutralInput, ...input };
    const tuning = sim.getTuning();
    for (let i = 0; i < n && sim.phase === "playing"; i++) {
      sim.step(controls);
      presentation.capture(readPose());
      view.render(sim, STEP, tuning, i === n - 1 || sim.phase !== "playing", presentation.sample(STEP, STEP));
    }
    syncUi(true);
    return snapshot();
  },
  setInput(input?: Partial<SandKiteInput>) {
    scriptedInput = input ? { ...neutralInput, ...input } : null;
  },
  getProjectionObjects: () => [...view.objects(sim), view.getArtRecipeDescriptor(sim.sceneId)],
  applyObjectPatch: (
    objectId: string,
    patch: Readonly<Record<string, unknown>>,
    meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
  ) => view.applyObjectPatch(objectId, patch, meta),
};

const cleanupBridge = initDormantPreviewBridge({
  sim, applyTuningPatch: applyConfigPatch,
  specs: configFile.specs as readonly TuningSpecLike[],
  isReady: () => true,
  projectObjects: () => [...view.objects(sim), view.getArtRecipeDescriptor(sim.sceneId)],
  applyObjectPatch: (objectId, patch, meta) => view.applyObjectPatch(objectId, patch, meta),
  pickAtNormalized: (nx, ny) => view.pickAtNormalized(nx, ny, sim),
  setSelectedObjectId: (id) => view.setSelectedObjectId(id),
  clearInputs: clearControls,
  suspendAudio: () => setPaused(true),
  restartRun: (seed, autoPlay) => {
    restart(seed, autoPlay ?? true);
  },
});

let animation = 0;
window.addEventListener("pagehide", event => {
  if (event.persisted) return;
  cancelAnimationFrame(animation);
  cleanupBridge();
  view.dispose();
});

let lastNow = 0;
function loop(now: number): void {
  const dt = lastNow ? Math.max(0, Math.min(0.09, (now - lastNow) / 1000)) : STEP;
  lastNow = now;
  if (automaticStep && sim.phase === "playing") {
    accumulator += dt;
    const input = readInput();
    while (accumulator >= STEP && sim.phase === "playing") {
      sim.step(input);
      presentation.capture(readPose());
      (globalThis as typeof globalThis & { __pmSampleNow?: () => void }).__pmSampleNow?.();
      accumulator -= STEP;
    }
  }
  const sampledPose = presentation.sample(automaticStep && sim.phase === "playing" ? accumulator : STEP, STEP);
  if (automaticStep) view.render(sim, dt, sim.getTuning(), true, sampledPose);
  syncUi();
  animation = requestAnimationFrame(loop);
}

view.reset(sim);
syncUi(true);
animation = requestAnimationFrame(loop);
