import { findUi } from "./rosterUi.js";
import type { AlpineSurface } from "./terrain.js";
import type { Phase } from "./types.js";

interface RaceReadout {
  speed: number;
  charge: number;
  surface: AlpineSurface;
  topSpeed: number;
  score: number;
  seconds: number;
}

const SURFACES: Record<AlpineSurface, string> = { snow: "雪地", grass: "草地", sand: "沙地", ice: "冰面", rock: "岩地" };
const SPEED_DIAL_MAX_KMH = 162;

function formatClock(seconds: number): string {
  const tenths = Math.max(0, Math.floor(seconds * 10 + 1e-6));
  const minutes = Math.floor(tenths / 600);
  return `${minutes}:${((tenths % 600) / 10).toFixed(1).padStart(4, "0")}`;
}

function setText(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

export function createRaceUi(onPhaseChange: (phase: Phase) => void) {
  const shell = findUi("game-shell");
  const welcome = findUi("welcome");
  const hud = findUi("playing-ui");
  const speedEl = findUi("hud-speed");
  const speedTrack = findUi("hud-speed-track");
  const surfaceEl = findUi("hud-surface");
  const scoreEl = findUi("hud-score");
  const clock = findUi<HTMLTimeElement>("hud-clock");
  const meter = findUi("hud-fuel-meter");
  const fuelBar = findUi("hud-fuel-bar");
  const fuelValue = findUi("hud-fuel-value");
  const pause = findUi("btn-pause");
  const toast = findUi("hud-toast");
  const panel = findUi("end-panel");
  const summary = findUi("run-summary");
  const panelTitle = findUi("end-title");
  const replay = findUi<HTMLButtonElement>("btn-replay");
  let phase: Phase | null = null;
  let fuelPct = -1;
  let speedKmh = -1;
  let toastTimer: number;

  function update(next: Phase, readout: RaceReadout): void {
    const time = formatClock(readout.seconds);
    const score = readout.score.toLocaleString("zh-CN");
    if (phase !== next) {
      const restoreFocus = !panel.hidden && panel.contains(document.activeElement);
      phase = next;
      shell.dataset.phase = next;
      welcome.hidden = next !== "menu";
      hud.hidden = next !== "playing";
      panel.hidden = next !== "cleared" && next !== "paused";
      summary.hidden = next !== "cleared";
      panelTitle.textContent = next === "cleared" ? "抵达终点" : "已暂停";
      replay.firstChild!.textContent = next === "cleared" ? "再滑一趟 " : "继续速降 ";
      if (next === "cleared") {
        setText(findUi("end-speed"), `${Math.round(readout.topSpeed * 3.6)} km/h`);
        setText(findUi("end-score"), score);
        setText(findUi("end-time"), time);
      }
      if (next !== "playing") toast.hidden = true;
      onPhaseChange(next);
      if (!panel.hidden) replay.focus();
      else if (restoreFocus && next === "playing") pause.focus();
    }
    if (next !== "playing") return;

    const kmh = Math.round(readout.speed * 3.6);
    if (kmh !== speedKmh) {
      speedKmh = kmh;
      setText(speedEl, String(kmh));
      const fill = Math.min(1, Math.max(0, kmh / SPEED_DIAL_MAX_KMH));
      speedTrack.style.setProperty("--speed-fill", `${fill * 100}%`);
    }
    if (hud.dataset.surface !== readout.surface) {
      hud.dataset.surface = readout.surface;
      setText(surfaceEl, SURFACES[readout.surface]);
    }
    setText(scoreEl, score);
    setText(clock, time);
    clock.dateTime = `PT${readout.seconds.toFixed(1)}S`;
    const charge = Math.round(Math.min(1, Math.max(0, readout.charge)) * 100);
    if (charge !== fuelPct) {
      fuelPct = charge;
      meter.setAttribute("aria-valuenow", String(charge));
      meter.toggleAttribute("data-low", charge < 20);
      fuelBar.style.transform = `scaleX(${charge / 100})`;
      setText(fuelValue, `${charge}%`);
    }
  }

  function showToast(message: string): void {
    if (phase !== "playing") return;
    toast.textContent = message;
    toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { toast.hidden = true; }, 1700);
  }

  return { update, showToast };
}

export function bindTouchControls(onHold: (move: string, held: boolean) => void, canPlay: () => boolean) {
  const pad = findUi("touch-pad");
  const active = new Map<number, HTMLButtonElement>();
  const release = (pointerId: number) => {
    const button = active.get(pointerId);
    if (!button) return;
    active.delete(pointerId);
    if (![...active.values()].includes(button)) {
      button.classList.remove("is-held");
      onHold(button.dataset.move!, false);
    }
  };
  const clear = () => {
    for (const pointerId of active.keys()) release(pointerId);
  };
  for (const button of pad.querySelectorAll<HTMLButtonElement>("button[data-move]")) {
    button.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || !canPlay()) return;
      event.preventDefault();
      if (![...active.values()].includes(button)) onHold(button.dataset.move!, true);
      active.set(event.pointerId, button);
      button.classList.add("is-held");
      try { button.setPointerCapture(event.pointerId); } catch { /* Pointer already released. */ }
    });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
      button.addEventListener(type, (event) => release(event.pointerId));
    }
  }
  pad.addEventListener("contextmenu", (event) => event.preventDefault());
  return clear;
}
