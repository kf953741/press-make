import configData from "./config.json";
import { createView } from "./game/view";
import { createRideAudio } from "./game/sound";
import { initDormantPreviewBridge } from "./game/previewBridge";
import { clamp, CLIMATES, mix, POSTS, targetBearing, worldPoint, wrapDelta } from "./game/terrain";
import { createRide, getMotion, IDLE, STEP, updateRide, type Controls, type Motion, type Rider, type Tuning } from "./game/ride";

interface StartConfig {
  seed?: number;
  sceneId?: string;
  startSceneId?: string;
}
type MobileControl = "go" | "brake" | "left" | "right" | "jump" | "boost";

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const stage = byId("stage");
const host = byId("world");
const intro = byId("intro");
const hud = byId("hud");
const summary = byId("results");
const summaryTitle = byId("result-title");
const summaryData = byId("result-data");
const startButton = byId<HTMLButtonElement>("btn-start");
const continueButton = byId<HTMLButtonElement>("continue");
const pauseButton = byId<HTMLButtonElement>("pause");
const muteButton = byId<HTMLButtonElement>("mute");
const labels = {
  progress: byId("travel"), posts: byId("post-count"), speed: byId("speed"), energy: byId("energy-number"),
  energyFill: byId("energy-fill"), notice: byId("notice"), zone: byId("zone-name"),
  nextTarget: byId("next-target"), target: byId("target-name"), bearing: byId("target-bearing"),
};
const ticks = [...document.querySelectorAll<HTMLElement>(".record-bar span")];

const query = new URLSearchParams(location.search);
const rawSeed = Number(query.get("seed"));
const seed = query.has("seed") && Number.isSafeInteger(rawSeed) ? rawSeed : 42;
let ride: Rider = createRide(seed, query.get("scene")?.trim() || "main", "menu");
let prior: Motion = getMotion(ride);
const presented: Motion = getMotion(ride);
const tuning: Tuning = { ...configData.values };
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
if (reduced) {
  tuning.cameraMotion = false;
  tuning.snowfall = Math.min(.30, tuning.snowfall);
}
let view: ReturnType<typeof createView> | null = null;
let assetsReady = false;
startButton.disabled = true;
try {
  view = createView(host, seed);
} catch (error) {
  console.error(error);
  byId("unsupported").hidden = false;
  startButton.disabled = true;
}

const keyboard = new Set<string>();
const pointers = new Map<number, MobileControl>();
const touchButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-control]")];
let frameStateAt = -80;
let previousPhase = "";
let simulated: Partial<Controls> | null = null;
let automatic = true;
let accum = 0;
let lastFrame = 0;
let visualTime = 0;
let lastMask = -1;

const audio = createRideAudio();
const getPref = (key: string) => {
  try { return localStorage.getItem("rime-run-" + key); }
  catch { return null; }
};
const setPref = (key: string, value: string) => {
  try { localStorage.setItem("rime-run-" + key, value); }
  catch { /* The game is playable without local preferences. */ }
};
let muted = getPref("muted") === "1";
let fastest = Number(getPref("best-time")) || 0;
audio.setMuted(muted);

function muteLabel() {
  const title = muted ? "打开声音" : "静音";
  muteButton.setAttribute("aria-label", title);
  muteButton.setAttribute("aria-pressed", String(muted));
  muteButton.title = title;
  muteButton.textContent = muted ? "♪" : "♫";
}

function setText(node: HTMLElement, text: string) {
  if (node.textContent !== text) node.textContent = text;
}

function clearInputs() {
  keyboard.clear();
  pointers.clear();
  for (const button of touchButtons) button.classList.remove("is-down");
}

function gameplayInput(): Controls {
  if (simulated) return { ...IDLE, ...simulated };
  const active = new Set(pointers.values());
  const right = keyboard.has("ArrowRight") || keyboard.has("KeyD") || active.has("right");
  const left = keyboard.has("ArrowLeft") || keyboard.has("KeyA") || active.has("left");
  return {
    go: keyboard.has("ArrowUp") || keyboard.has("KeyW") || active.has("go"),
    brake: keyboard.has("ArrowDown") || keyboard.has("KeyS") || active.has("brake"),
    steer: Number(right) - Number(left),
    boost: keyboard.has("ShiftLeft") || keyboard.has("ShiftRight") || active.has("boost"),
    jump: keyboard.has("Space") || active.has("jump"),
  };
}

function updateUi(force = false) {
  const phaseChanged = previousPhase !== ride.phase;
  if (phaseChanged || force) {
    previousPhase = ride.phase;
    stage.dataset.phase = ride.phase;
    intro.hidden = ride.phase !== "menu";
    summary.hidden = ride.phase !== "cleared" && ride.phase !== "paused";
    hud.setAttribute("aria-hidden", String(ride.phase === "menu"));
    pauseButton.textContent = ride.phase === "paused" ? "▶" : "Ⅱ";
    pauseButton.title = ride.phase === "paused" ? "继续" : "暂停";
    pauseButton.setAttribute("aria-label", pauseButton.title);
    pauseButton.disabled = ride.phase === "cleared";
    if (ride.phase === "cleared") {
      summaryTitle.textContent = "三地测风完成";
      summaryData.textContent = ride.lastRun.toFixed(2) + " 秒 · " + ride.passed + " 个测风点" +
        (fastest > 0 ? " · 最佳 " + fastest.toFixed(2) + " 秒" : "");
      continueButton.firstChild!.textContent = "再滑一趟 ";
    } else if (ride.phase === "paused") {
      summaryTitle.textContent = "滑行暂停";
      summaryData.textContent = "已记录 " + ride.passed + " / " + POSTS.length + " 个测风点";
      continueButton.firstChild!.textContent = "继续 ";
    }
  }
  if (!force && !phaseChanged && ride.tick - frameStateAt < 4) return;
  frameStateAt = ride.tick;
  setText(labels.speed, Math.round(ride.speed * 3.6).toString());
  setText(labels.energy, Math.round(ride.energy * 100) + "%");
  labels.energyFill.style.transform = "scaleX(" + ride.energy.toFixed(3) + ")";
  labels.progress.style.transform = "scaleX(" + (ride.passed / POSTS.length).toFixed(3) + ")";
  setText(labels.posts, ride.passed + " / " + POSTS.length);
  if (lastMask !== ride.sampleMask) {
    lastMask = ride.sampleMask;
    ticks.forEach((tick, i) => tick.classList.toggle("done", (ride.sampleMask & (1 << i)) !== 0));
  }
  const climate = CLIMATES.find(({ id }) => id === ride.biome)!;
  setText(labels.zone, climate.name);
  if (stage.dataset.climate !== climate.id) {
    stage.dataset.climate = climate.id;
    stage.style.setProperty("--climate-accent", climate.color);
  }
  const target = targetBearing(ride.lane, ride.s, ride.heading, ride.sampleMask);
  labels.nextTarget.hidden = target.index < 0;
  if (target.index >= 0) {
    setText(labels.target, POSTS[target.index].name + " · " + Math.round(target.distance) + " m");
    labels.bearing.style.transform = "rotate(" + target.bearing.toFixed(3) + "rad)";
  }
  setText(labels.notice, ride.eventTime > 0 ? ride.nearEvent : ride.rail ? "贴轨" : "");
}

function snapshot() {
  const [worldX, worldY, worldZ] = worldPoint(ride.lane, ride.s, ride.y);
  const aboveGround = Math.max(0, ride.y - ride.ground);
  return {
    schemaVersion: 1 as const, phase: ride.phase, seed: ride.seed, sceneId: ride.sceneId, tick: ride.tick,
    metrics: {
      score: ride.passed, hull: 100, maxHull: 100, ringsPassed: ride.passed, boostCharge: ride.energy, upgradeCount: 0,
      playerX: ride.lane * 42, playerY: ride.s * 42, speed: ride.speed, lane: ride.lane,
      wrappedArc: wrapDelta(ride.lane), axisDistance: ride.s, heading: ride.heading,
      lateralVelocity: ride.vLane, axialVelocity: ride.vTrack, edgeLean: ride.lean, sideSlip: ride.slip,
      worldX, worldY, worldZ, height: ride.y, aboveGround, aboveSnow: aboveGround,
      surface: ride.biome, sampleMask: ride.sampleMask, visitedMask: ride.visitedMask, progress: ride.passed / POSTS.length,
      time: ride.tick * STEP, grounded: ride.grounded, boosting: ride.boosting,
      onRail: Boolean(ride.rail), railId: ride.rail?.id ?? "",
      grindSeconds: ride.grindingSeconds, boostSeconds: ride.boostSeconds,
      airborneBoostSeconds: ride.airborneBoostSeconds, maxAirHeight: ride.maxAirHeight,
    },
    recentEvents: [...ride.events],
    objects: view?.getObjects().map((object) => ({ ...object, sceneId: ride.sceneId })) ?? [],
  };
}

function restart(config?: StartConfig | number, autoPlay = true) {
  const next = typeof config === "number" ? { seed: config } : config ?? {};
  const nextSeed = Number.isSafeInteger(next.seed) ? next.seed! : ride.seed;
  const nextScene = (next.sceneId ?? next.startSceneId ?? ride.sceneId).trim() || "main";
  ride = createRide(nextSeed, nextScene, autoPlay ? "playing" : "menu", ride.lastRun);
  prior = getMotion(ride);
  accum = 0;
  frameStateAt = -80;
  clearInputs();
  simulated = null;
  view?.reset();
  updateUi(true);
  return snapshot();
}

function stepFrame(input: Controls) {
  const prevPhase = ride.phase;
  prior = getMotion(ride);
  updateRide(ride, input, tuning);
  if (prevPhase === "playing" && ride.phase === "cleared") {
    clearInputs();
    if (!fastest || ride.lastRun < fastest) {
      fastest = ride.lastRun;
      setPref("best-time", fastest.toFixed(3));
    }
  }
}

function tune(patch: Record<string, unknown>) {
  const applied: string[] = [];
  for (const spec of configData.specs) {
    const value = patch[spec.key];
    if (spec.key === "cameraMotion") {
      if (typeof value !== "boolean") continue;
      tuning.cameraMotion = value;
    } else if (spec.key === "grip" || spec.key === "thrust" || spec.key === "snowfall") {
      if (typeof value !== "number" || !Number.isFinite(value) || spec.min === undefined || spec.max === undefined || spec.step === undefined) continue;
      tuning[spec.key] = Number((spec.min + Math.round((clamp(value,spec.min,spec.max) - spec.min) / spec.step) * spec.step).toFixed(2));
    } else continue;
    applied.push(spec.key);
  }
  return applied;
}

function setConfig(next: Record<string, unknown>) {
  const patch = next.values && typeof next.values === "object" ? next.values as Record<string, unknown> : next;
  tune(patch);
  return { ...tuning };
}

function simulate(ticks = 1, input?: Partial<Controls>) {
  const count = Number.isFinite(ticks) ? clamp(Math.floor(ticks), 0, 3600) : 0;
  const active = input ? { ...IDLE, ...input } : gameplayInput();
  for (let tick = 0; tick < count && ride.phase === "playing"; tick++) stepFrame(active);
  prior = getMotion(ride);
  accum = 0;
  updateUi(true);
  return snapshot();
}

function togglePause() {
  if (ride.phase !== "playing" && ride.phase !== "paused") return;
  ride.phase = ride.phase === "paused" ? "playing" : "paused";
  clearInputs();
  accum = 0;
  if (ride.phase === "playing") audio.engage();
  updateUi(true);
}

muteLabel();
startButton.addEventListener("click", () => { audio.engage(); restart(); });
pauseButton.addEventListener("click", togglePause);
continueButton.addEventListener("click", () => {
  if (ride.phase === "paused") togglePause();
  else if (ride.phase === "cleared") { audio.engage(); restart(); }
});
muteButton.addEventListener("click", () => {
  muted = !muted;
  audio.setMuted(muted);
  setPref("muted", muted ? "1" : "0");
  muteLabel();
  if (!muted) audio.engage();
});

const playableKeys = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "KeyW", "KeyS", "KeyA", "KeyD", "Space", "ShiftLeft", "ShiftRight"]);
window.addEventListener("keydown", (event) => {
  if (event.altKey || event.metaKey || event.ctrlKey) return;
  if (event.code === "KeyR" && !event.repeat && assetsReady) {
    event.preventDefault();
    audio.engage();
    restart();
    return;
  }
  if ((event.code === "KeyP" || event.code === "Escape") && !event.repeat) {
    event.preventDefault();
    togglePause();
    return;
  }
  if (ride.phase === "menu" && (event.code === "Enter" || event.code === "Space") && !event.repeat && assetsReady) {
    if (event.target instanceof HTMLButtonElement) return;
    event.preventDefault();
    audio.engage();
    restart();
    return;
  }
  if (ride.phase === "playing" && playableKeys.has(event.code)) {
    event.preventDefault();
    keyboard.add(event.code);
  }
});
window.addEventListener("keyup", (event) => keyboard.delete(event.code));
window.addEventListener("blur", clearInputs);
document.addEventListener("visibilitychange", () => { if (document.hidden) clearInputs(); });

for (const button of touchButtons) {
  const control = button.dataset.control as MobileControl;
  button.addEventListener("pointerdown", (event) => {
    if (ride.phase !== "playing" || event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    button.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, control);
    button.classList.add("is-down");
  });
  const release = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
    button.classList.toggle("is-down", [...pointers.values()].includes(control));
  };
  button.addEventListener("pointerup", release);
  button.addEventListener("pointercancel", release);
  button.addEventListener("lostpointercapture", release);
  button.addEventListener("contextmenu", (event) => event.preventDefault());
}

let orbitId: number | null = null;
host.addEventListener("pointerdown", (event) => {
  if (event.button !== 2 || event.pointerType !== "mouse" || ride.phase !== "playing") return;
  orbitId = event.pointerId;
  host.setPointerCapture(event.pointerId);
});
host.addEventListener("pointermove", (event) => {
  if (orbitId === event.pointerId) view?.orbit(event.movementX, event.movementY);
});
for (const name of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
  host.addEventListener(name, (event) => { if (orbitId === event.pointerId) orbitId = null; });
}
host.addEventListener("contextmenu", (event) => event.preventDefault());

const hook = {
  schemaVersion: 1,
  getSnapshot: snapshot,
  getState: snapshot,
  start: restart,
  restart,
  reset: (options?: StartConfig | number) => restart(options, false),
  setStartConfig: (options: StartConfig) => restart(options, false),
  setSeed: (next: number) => restart(next, ride.phase === "playing"),
  setSceneId: (sceneId: string) => restart({ sceneId }, ride.phase === "playing"),
  setAutomaticStep(enabled: boolean) { automatic = enabled; accum = 0; prior = getMotion(ride); },
  setInput(next?: Partial<Controls>) { simulated = next ?? null; },
  step: simulate,
  advanceFrames: simulate,
  applyConfigPatch: setConfig,
  setConfig,
  pickAt(x: number, y: number) {
    const box = host.getBoundingClientRect();
    return view?.pickAtNormalized((x - box.left) / box.width, (y - box.top) / box.height) ?? null;
  },
};
function frame(now: number) {
  const dt = lastFrame ? clamp((now - lastFrame) / 1000, 0, .10) : STEP;
  lastFrame = now;
  if (ride.phase !== "paused") visualTime += dt;
  if (automatic && ride.phase === "playing") {
    accum += dt;
    const input = gameplayInput();
    while (accum >= STEP && ride.phase === "playing") {
      stepFrame(input);
      accum -= STEP;
    }
  }
  const weight = automatic && ride.phase === "playing" ? clamp(accum / STEP, 0, 1) : 1;
  const next = getMotion(ride);
  for (const key of Object.keys(presented) as Array<keyof Motion>) {
    presented[key] = mix(prior[key], next[key], weight);
  }
  view?.render(ride, presented, visualTime, ride.phase === "paused" ? 0 : dt, tuning);
  audio.frame(ride);
  updateUi();
  requestAnimationFrame(frame);
}
async function boot() {
  try {
    await view?.ready;
    assetsReady = view !== null;
  } catch (error) {
    console.error("Scene assets failed to load", error);
    const status = byId("unsupported");
    status.textContent = "场景素材加载失败，重新打开可再试一次。";
    status.hidden = false;
    view = null;
  }
  startButton.disabled = !assetsReady;
  (window as Window & { __PRESSMAKE__?: typeof hook }).__PRESSMAKE__ = hook;
  initDormantPreviewBridge({
    snapshot, tune, tuning: () => ({ ...tuning }), restart, clearInputs,
    projectObjects: () => snapshot().objects,
    pickAtNormalized: (x,y) => view?.pickAtNormalized(x,y) ?? null,
    select: (id) => view?.select(id),
  });
  updateUi(true);
  requestAnimationFrame(frame);
}
void boot();
