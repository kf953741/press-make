import {
  applyUiSurfaceTokens,
  createUiGlyphSvg,
  createVisualDirection,
  type GameVisualDirection,
  type GameVisualDirectionInput,
  type UiGlyphId,
} from "./tokens.js";
import type { FirstActionHintController } from "./first-action-hint.js";
import {
  getUiSkinBundleFrame,
  mountNineSliceSkinLayer,
  type MountedNineSliceHandle,
  type UiSkinBundleDescriptorLike,
  type UiSkinDescriptorLike,
} from "./nine-slice.js";
import { createProceduralSurfaceTexture } from "./procedural-texture.js";

export type UniversalUiPhase = "menu" | "playing" | "paused" | "cleared" | "failed";

export interface VitalityBarOptions {
  readonly maxHp?: number;
  readonly initialHp?: number;
  /** Hold duration before delayed damage trail begins draining (ms). Default 120ms. */
  readonly holdMs?: number;
  /** Ease duration for delayed damage trail convergence (ms). Default 300ms. */
  readonly easeMs?: number;
}

export interface VitalityBarSnapshot {
  readonly maxHp: number;
  readonly currentHp: number;
  readonly trailHp: number;
  readonly currentRatio: number;
  readonly trailRatio: number;
  readonly holding: boolean;
  readonly draining: boolean;
}

export interface VitalityBarController {
  setHp(nextHp: number): VitalityBarSnapshot;
  reset(nextHp?: number): VitalityBarSnapshot;
  step(dtMs: number): VitalityBarSnapshot;
  getSnapshot(): VitalityBarSnapshot;
}

/**
 * Deterministic vitality meter with 120ms hold + 300ms ease-out delayed damage drain trail.
 * Repeated hits merge smoothly from the currently displayed trail value; healing and reset
 * clear trail state deterministically.
 */
export function createVitalityBarController(
  options: VitalityBarOptions = {},
): VitalityBarController {
  const maxHp = Math.max(1, Number.isFinite(options.maxHp) ? Number(options.maxHp) : 100);
  const holdMs = Math.max(0, Number.isFinite(options.holdMs) ? Number(options.holdMs) : 120);
  const easeMs = Math.max(1, Number.isFinite(options.easeMs) ? Number(options.easeMs) : 300);

  const clampHp = (v: number) => Math.max(0, Math.min(maxHp, Number.isFinite(v) ? v : 0));

  let currentHp = clampHp(options.initialHp ?? maxHp);
  let trailHp = currentHp;
  let holdRemainingMs = 0;
  let easeElapsedMs = 0;
  let easeStartHp = currentHp;
  let draining = false;

  const snap = (): VitalityBarSnapshot => ({
    maxHp,
    currentHp,
    trailHp,
    currentRatio: Number((currentHp / maxHp).toFixed(4)),
    trailRatio: Number((trailHp / maxHp).toFixed(4)),
    holding: holdRemainingMs > 0 && trailHp > currentHp,
    draining: draining && trailHp > currentHp,
  });

  return {
    setHp(rawNext: number): VitalityBarSnapshot {
      const next = clampHp(rawNext);
      if (next < currentHp) {
        // Damage: keep trailHp at max(trailHp, currentHp) so rapid repeated hits merge seamlessly.
        trailHp = Math.max(trailHp, currentHp);
        currentHp = next;
        holdRemainingMs = holdMs;
        easeStartHp = trailHp;
        easeElapsedMs = 0;
        draining = false;
      } else if (next > currentHp) {
        // Heal: clear trail deterministically
        currentHp = next;
        trailHp = next;
        holdRemainingMs = 0;
        easeElapsedMs = 0;
        easeStartHp = next;
        draining = false;
      }
      return snap();
    },
    reset(rawHp?: number): VitalityBarSnapshot {
      const v = clampHp(rawHp ?? maxHp);
      currentHp = v;
      trailHp = v;
      holdRemainingMs = 0;
      easeElapsedMs = 0;
      easeStartHp = v;
      draining = false;
      return snap();
    },
    step(dtMs: number): VitalityBarSnapshot {
      const dt = Math.max(0, Number.isFinite(dtMs) ? dtMs : 0);
      if (trailHp <= currentHp) {
        trailHp = currentHp;
        holdRemainingMs = 0;
        draining = false;
        return snap();
      }
      let remaining = dt;
      if (holdRemainingMs > 0) {
        if (remaining < holdRemainingMs) {
          holdRemainingMs -= remaining;
          return snap();
        }
        remaining -= holdRemainingMs;
        holdRemainingMs = 0;
        easeStartHp = trailHp;
        easeElapsedMs = 0;
        draining = true;
      }
      if (remaining > 0) {
        draining = true;
        easeElapsedMs += remaining;
        const t = Math.min(1, easeElapsedMs / easeMs);
        // Smooth cubic ease-out convergence
        const eased = 1 - Math.pow(1 - t, 3);
        trailHp = easeStartHp + (currentHp - easeStartHp) * eased;
        if (t >= 1 || Math.abs(trailHp - currentHp) < 0.05) {
          trailHp = currentHp;
          draining = false;
        }
      }
      return snap();
    },
    getSnapshot: snap,
  };
}

export interface HudFighterViewModel {
  readonly id: string;
  readonly name: string;
  readonly hp: number;
  readonly maxHp: number;
  /** Optional 0..1 super/energy gauge ratio. */
  readonly meterRatio?: number;
  /** Optional portrait data URL or same-origin relative URL. */
  readonly portraitUrl?: string;
  /** Round wins pip count. */
  readonly roundsWon?: number;
}

export interface UniversalUiViewModel {
  readonly phase: UniversalUiPhase;
  readonly title?: string;
  readonly subtitle?: string;
  readonly statusText?: string;
  readonly timerSec?: number;
  readonly roundLabel?: string;
  readonly bannerText?: string;
  readonly outcomeTitle?: string;
  readonly outcomeSummary?: string;
  readonly fighters?: readonly [HudFighterViewModel, HudFighterViewModel];
  readonly reducedMotion?: boolean;
}

export interface UniversalUiSurfaceOptions {
  readonly container: HTMLElement;
  readonly title: string;
  readonly subtitle?: string;
  readonly startLabel?: string;
  readonly pauseLabel?: string;
  readonly resumeLabel?: string;
  readonly restartLabel?: string;
  readonly replayLabel?: string;
  readonly replayHintLabel?: string;
  /** Placement of the world-first title screen. Default "open-left" keeps center/right focal arena unobstructed. */
  readonly titleLayout?: "open-left" | "bottom-left" | "minimal-top";
  readonly direction?: GameVisualDirectionInput;
  readonly textureSeed?: number;
  readonly skinBundle?: UiSkinBundleDescriptorLike;
  readonly emblemSkin?: UiSkinDescriptorLike;
  readonly frameSkin?: UiSkinDescriptorLike;
  readonly buttonSkin?: UiSkinDescriptorLike;
  readonly onStart?: () => void;
  readonly onPause?: () => void;
  readonly onResume?: () => void;
  readonly onRestart?: () => void;
  readonly onReplayControlsHint?: () => void;
  readonly firstActionHint?: FirstActionHintController;
}

export interface UniversalUiSurfaceHandle {
  readonly root: HTMLElement;
  readonly direction: GameVisualDirection;
  update(model: UniversalUiViewModel): void;
  step(dtMs: number): void;
  getVitalitySnapshots(): {
    readonly p1?: VitalityBarSnapshot;
    readonly p2?: VitalityBarSnapshot;
  };
  setCleanCoverHidden(hidden: boolean): void;
  unmount(): void;
}

/** Supplies the lifecycle expected by the Three original-game shell while retaining the standalone DOM kit. */
export function createUniversalUiSurfaceAdapter(
  options: Omit<UniversalUiSurfaceOptions, "container" | "onStart" | "onPause" | "onResume" | "onRestart">,
) {
  let surface: UniversalUiSurfaceHandle | undefined;
  return {
    mount(container: HTMLElement, callbacks: {
      start(): void;
      pause(): void;
      resume(): void;
      restart(): void;
    }): HTMLElement {
      surface?.unmount();
      surface = mountUniversalUiSurface({
        ...options, container,
        onStart: callbacks.start,
        onPause: callbacks.pause,
        onResume: callbacks.resume,
        onRestart: callbacks.restart,
      });
      return surface.root;
    },
    sync(state: UniversalUiViewModel) { surface?.update(state); },
    step(dtMs: number) { surface?.step(dtMs); },
    setCleanCoverHidden(hidden: boolean) { surface?.setCleanCoverHidden(hidden); },
    getRootElement() { return surface?.root ?? null; },
    dispose() {
      surface?.unmount();
      surface = undefined;
    },
  };
}

const UNIVERSAL_SURFACE_STYLE_ATTR = "data-pm-universal-ui-style";

const UNIVERSAL_SURFACE_CSS = `
.pm-ui-root {
  position: absolute;
  inset: 0;
  z-index: 22;
  pointer-events: none;
  overflow: hidden;
  box-sizing: border-box;
  font-family: var(--pm-ui-font-body);
  font-variant-numeric: tabular-nums;
  color: var(--pm-ui-ink);
  user-select: none;
  -webkit-user-select: none;
}
.pm-ui-root *, .pm-ui-root *::before, .pm-ui-root *::after {
  box-sizing: border-box;
}
.pm-ui-root[hidden], .pm-ui-root [hidden] {
  display: none !important;
}
.pm-ui-title-layer {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: flex-start;
  padding: var(--pm-ui-safe-top) var(--pm-ui-safe-right) var(--pm-ui-safe-bottom) var(--pm-ui-safe-left);
  pointer-events: none;
}
.pm-ui-title-head {
  pointer-events: none;
  max-width: min(360px, 68%);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pm-ui-root[data-title-layout="bottom-left"] .pm-ui-title-layer { justify-content: flex-end; gap: 12px; }
.pm-ui-root[data-title-layout="minimal-top"] .pm-ui-title-layer { justify-content: flex-start; gap: 12px; }
.pm-ui-emblem {
  width: 72px;
  height: 72px;
  position: relative;
  pointer-events: none;
}
.pm-ui-title-heading {
  margin: 0;
  font-family: var(--pm-ui-font-display);
  font-size: clamp(24px, 4.4vw, 40px);
  font-weight: 800;
  letter-spacing: 0.02em;
  line-height: 1.08;
  color: var(--pm-ui-ink);
  text-shadow: 0 2px 14px rgba(0, 0, 0, 0.45);
}
.pm-ui-title-sub {
  margin: 0;
  font-size: clamp(16px, 1.8vw, 18px);
  line-height: 1.35;
  color: var(--pm-ui-ink-muted);
  text-shadow: 0 1px 8px rgba(0, 0, 0, 0.42);
}
.pm-ui-title-actions {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 10px;
}
.pm-ui-btn {
  appearance: none;
  position: relative;
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-width: 48px;
  min-height: 48px;
  padding: max(11px, var(--pm-skin-pad-top, 0px)) max(22px, var(--pm-skin-pad-right, 0px)) max(11px, var(--pm-skin-pad-bottom, 0px)) max(22px, var(--pm-skin-pad-left, 0px));
  border: 2px solid var(--pm-ui-border);
  border-radius: var(--pm-ui-radius);
  clip-path: var(--pm-ui-clip);
  background: var(--pm-ui-surface-elevated);
  color: var(--pm-ui-ink);
  font-family: var(--pm-ui-font-display);
  font-size: 16px;
  font-weight: 700;
  line-height: 1.2;
  cursor: pointer;
  touch-action: manipulation;
  transition: transform 90ms ease, filter 120ms ease;
}
.pm-ui-btn > :not(.pm-ui-skin-layer) {
  position: relative;
  z-index: 1;
}
.pm-ui-btn-primary {
  min-width: 152px;
  background: var(--pm-ui-accent);
  color: var(--pm-ui-accent-contrast);
  border-color: var(--pm-ui-border);
}
.pm-ui-btn:focus-visible {
  outline: 3px solid var(--pm-ui-focus);
  outline-offset: -5px;
}
.pm-ui-btn:active:not(:disabled) {
  transform: scale(0.97);
}
.pm-ui-btn:disabled { opacity: 0.53; cursor: default; }
.pm-ui-root[data-pm-reduced-motion="true"] .pm-ui-btn {
  transition: none;
  transform: none;
}
.pm-ui-hud-bar {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: var(--pm-ui-safe-top) var(--pm-ui-safe-right) 0 var(--pm-ui-safe-left);
  pointer-events: none;
}
.pm-ui-status-readout {
  position: relative;
  padding: 8px 14px;
  background: var(--pm-ui-surface);
  border: 1.5px solid var(--pm-ui-border);
  border-radius: var(--pm-ui-radius);
  clip-path: var(--pm-ui-clip);
  font-size: 16px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.25;
}
.pm-ui-hud-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  pointer-events: auto;
}
.pm-ui-btn-compact {
  min-width: 48px;
  min-height: 44px;
  padding: 8px 14px;
  font-size: 16px;
}
.pm-ui-combat-hud {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 10px;
  flex: 1 1 auto;
  min-width: 0;
}
.pm-ui-fighter-slot {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.pm-ui-fighter-slot[data-side="right"] {
  grid-column: 3;
  flex-direction: row-reverse;
  text-align: right;
}
.pm-ui-portrait {
  flex: 0 0 44px;
  width: 44px;
  height: 44px;
  border: 2px solid var(--pm-ui-border);
  border-radius: var(--pm-ui-radius);
  background: var(--pm-ui-surface-elevated);
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
}
.pm-ui-portrait img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.pm-ui-vital-col {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pm-ui-fighter-name {
  font-size: 16px;
  font-weight: 700;
  line-height: 1.15;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pm-ui-hp-track {
  position: relative;
  height: 14px;
  width: 100%;
  background: rgba(8, 10, 14, 0.72);
  border: 1.5px solid var(--pm-ui-border);
  overflow: hidden;
}
.pm-ui-hp-trail {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  background: var(--pm-ui-trail);
}
.pm-ui-hp-fill {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  background: var(--pm-ui-accent);
}
.pm-ui-fighter-slot[data-side="right"] .pm-ui-hp-trail,
.pm-ui-fighter-slot[data-side="right"] .pm-ui-hp-fill {
  left: auto;
  right: 0;
}
.pm-ui-meter-track {
  position: relative;
  height: 6px;
  width: 100%;
  background: rgba(8, 10, 14, 0.65);
  border: 1px solid rgba(255, 255, 255, 0.2);
}
.pm-ui-meter-fill {
  height: 100%;
  background: var(--pm-ui-secondary);
}
.pm-ui-center-clock {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 6px 12px;
  background: var(--pm-ui-surface);
  border: 1.5px solid var(--pm-ui-border);
  border-radius: var(--pm-ui-radius);
  font-family: var(--pm-ui-font-display);
  font-size: 20px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  line-height: 1.05;
}
.pm-ui-banner {
  position: absolute;
  top: 38%;
  left: 50%;
  transform: translate(-50%, -50%);
  padding: 10px 24px;
  background: var(--pm-ui-surface-elevated);
  border: 2px solid var(--pm-ui-border);
  clip-path: var(--pm-ui-clip);
  font-family: var(--pm-ui-font-display);
  font-size: clamp(24px, 5vw, 38px);
  font-weight: 900;
  letter-spacing: 0.08em;
  pointer-events: none;
}
.pm-ui-modal-backdrop {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--pm-ui-safe-top) var(--pm-ui-safe-right) var(--pm-ui-safe-bottom) var(--pm-ui-safe-left);
  background: rgba(8, 10, 14, 0.48);
  pointer-events: auto;
}
.pm-ui-panel {
  position: relative;
  width: min(360px, 100%);
  padding: max(20px, var(--pm-skin-pad-top, 0px)) max(20px, var(--pm-skin-pad-right, 0px)) max(20px, var(--pm-skin-pad-bottom, 0px)) max(20px, var(--pm-skin-pad-left, 0px));
  background: var(--pm-ui-surface-elevated);
  background-image: linear-gradient(135deg, var(--pm-ui-surface-elevated), transparent), var(--pm-ui-wash-image, none);
  background-blend-mode: normal, soft-light;
  border: 2px solid var(--pm-ui-border);
  border-radius: var(--pm-ui-radius);
  clip-path: var(--pm-ui-clip);
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
  text-align: center;
}
.pm-ui-panel > :not(.pm-ui-skin-layer) {
  position: relative;
  z-index: 1;
}
@media (prefers-reduced-motion: reduce) {
  .pm-ui-btn {
    transition: none !important;
    transform: none !important;
  }
}
@media (max-width: 540px) {
  .pm-ui-hud-bar:has(.pm-ui-combat-hud:not([hidden])) { flex-wrap: wrap; }
  .pm-ui-combat-hud:not([hidden]) { flex-basis: 100%; }
  .pm-ui-hud-bar:has(.pm-ui-combat-hud:not([hidden])) .pm-ui-hud-actions { margin-left: auto; }
  .pm-ui-hud-bar:has(.pm-ui-combat-hud:not([hidden])) .pm-ui-hud-actions .pm-ui-btn { padding-inline: 10px; }
}
`;

export function acquireUniversalUiStyles(doc: Document): () => void {
  let style = doc.head?.querySelector<HTMLStyleElement>(`style[${UNIVERSAL_SURFACE_STYLE_ATTR}]`);
  if (!style) {
    if (!doc.head) return () => {};
    style = doc.createElement("style");
    style.textContent = UNIVERSAL_SURFACE_CSS;
    doc.head.appendChild(style);
  }
  const element = style;
  const count = () => Number(element.getAttribute(UNIVERSAL_SURFACE_STYLE_ATTR) ?? 0);
  element.setAttribute(UNIVERSAL_SURFACE_STYLE_ATTR, String(count() + 1));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = count() - 1;
    if (next > 0) element.setAttribute(UNIVERSAL_SURFACE_STYLE_ATTR, String(next));
    else element.remove();
  };
}

export function mountUniversalUiSurface(
  options: UniversalUiSurfaceOptions,
): UniversalUiSurfaceHandle {
  const container = options.container;
  const doc = container.ownerDocument;
  const direction = createVisualDirection(options.direction);
  const cleanups: Array<() => void> = [];
  const mountedSkins: MountedNineSliceHandle[] = [];

  cleanups.push(acquireUniversalUiStyles(doc));

  const root = doc.createElement("div");
  root.className = "pm-ui-root";
  root.setAttribute("data-pm-ui-surface", direction.id);
  root.setAttribute("data-title-layout", options.titleLayout ?? "open-left");
  root.tabIndex = -1;
  applyUiSurfaceTokens(root, direction);

  // Optional seeded procedural wash texture applied subtly to panels
  if (direction.materialWash !== "none") {
    const tex = createProceduralSurfaceTexture({
      seed: options.textureSeed ?? 1337,
      width: 96,
      height: 96,
      dpr: doc.defaultView?.devicePixelRatio ?? 1,
      style: direction.materialWash,
      documentRef: doc,
    });
    if (tex.dataUrl) {
      root.style.setProperty("--pm-ui-wash-image", `url("${tex.dataUrl}")`);
    }
  }

  // 1. World-First Title Layer (open center/right by default)
  const titleLayer = doc.createElement("div");
  titleLayer.className = "pm-ui-title-layer";
  titleLayer.setAttribute("data-pm-phase-layer", "menu");

  const titleHead = doc.createElement("div");
  titleHead.className = "pm-ui-title-head";

  const effectiveEmblemSkin = options.emblemSkin ?? options.skinBundle?.emblem;
  const effectiveFrameSkin = options.frameSkin ?? getUiSkinBundleFrame(options.skinBundle);
  const effectiveButtonSkin = options.buttonSkin ?? options.skinBundle?.button;

  if (effectiveEmblemSkin) {
    const emblemBox = doc.createElement("div");
    emblemBox.className = "pm-ui-emblem";
    mountedSkins.push(mountNineSliceSkinLayer(emblemBox, effectiveEmblemSkin));
    titleHead.appendChild(emblemBox);
  }

  const titleHeading = doc.createElement("h1");
  titleHeading.className = "pm-ui-title-heading";
  titleHeading.setAttribute("data-pm-hud", "game-title");
  titleHeading.textContent = options.title;
  titleHead.appendChild(titleHeading);

  const titleSub = doc.createElement("p");
  titleSub.className = "pm-ui-title-sub";
  titleSub.textContent = options.subtitle ?? "";
  titleSub.hidden = !options.subtitle;
  titleHead.appendChild(titleSub);

  const titleActions = doc.createElement("div");
  titleActions.className = "pm-ui-title-actions";

  const startBtn = doc.createElement("button");
  startBtn.id = "btn-start";
  startBtn.type = "button";
  startBtn.className = "pm-ui-btn pm-ui-btn-primary";
  startBtn.setAttribute("data-pressmake-start", "true");
  startBtn.setAttribute("data-pm-control", "start");
  startBtn.setAttribute("aria-label", options.startLabel ?? "开始游戏");
  startBtn.appendChild(createUiGlyphSvg(doc, "play", 18));
  const startLabelSpan = doc.createElement("span");
  startLabelSpan.textContent = options.startLabel ?? "开始游戏";
  startBtn.appendChild(startLabelSpan);
  if (effectiveButtonSkin) {
    mountedSkins.push(mountNineSliceSkinLayer(startBtn, effectiveButtonSkin));
  }
  const handleStart = () => options.onStart?.();
  startBtn.addEventListener("click", handleStart);
  cleanups.push(() => startBtn.removeEventListener("click", handleStart));
  titleActions.appendChild(startBtn);

  titleLayer.appendChild(titleHead);
  titleLayer.appendChild(titleActions);
  root.appendChild(titleLayer);

  // 2. Playing HUD Strip
  const hudBar = doc.createElement("div");
  hudBar.className = "pm-ui-hud-bar";
  hudBar.setAttribute("data-pm-phase-layer", "playing");
  hudBar.hidden = true;

  const statusReadout = doc.createElement("div");
  statusReadout.className = "pm-ui-status-readout";
  statusReadout.setAttribute("data-pm-hud", "status");
  statusReadout.hidden = true;
  hudBar.appendChild(statusReadout);

  // Opposing fighter HUD (shown when `model.fighters` is supplied)
  const combatHud = doc.createElement("div");
  combatHud.className = "pm-ui-combat-hud";
  combatHud.setAttribute("data-pm-hud", "combat-hud");
  combatHud.hidden = true;

  const buildFighterSlot = (side: "left" | "right") => {
    const slot = doc.createElement("div");
    slot.className = "pm-ui-fighter-slot";
    slot.setAttribute("data-side", side);
    slot.setAttribute("data-pm-fighter-slot", side === "left" ? "p1" : "p2");

    const portrait = doc.createElement("div");
    portrait.className = "pm-ui-portrait";
    portrait.setAttribute("data-pm-fighter-portrait", side === "left" ? "p1" : "p2");
    const portraitImg = doc.createElement("img");
    portraitImg.alt = "";
    portraitImg.hidden = true;
    portrait.appendChild(portraitImg);
    slot.appendChild(portrait);

    const col = doc.createElement("div");
    col.className = "pm-ui-vital-col";

    const nameEl = doc.createElement("div");
    nameEl.className = "pm-ui-fighter-name";
    nameEl.setAttribute("data-pm-player-name", "true");
    col.appendChild(nameEl);

    const hpTrack = doc.createElement("div");
    hpTrack.className = "pm-ui-hp-track";
    hpTrack.setAttribute("role", "progressbar");
    hpTrack.setAttribute("aria-valuemin", "0");
    hpTrack.setAttribute("aria-valuemax", "100");
    hpTrack.setAttribute("aria-valuenow", "100");
    hpTrack.setAttribute("data-pm-hp-bar", side === "left" ? "p1" : "p2");

    const trailEl = doc.createElement("div");
    trailEl.className = "pm-ui-hp-trail";
    trailEl.setAttribute("aria-hidden", "true");
    trailEl.setAttribute("data-pm-hp-trail", side === "left" ? "p1" : "p2");
    trailEl.style.width = "100%";

    const fillEl = doc.createElement("div");
    fillEl.className = "pm-ui-hp-fill";
    fillEl.setAttribute("data-pm-hp-fill", side === "left" ? "p1" : "p2");
    fillEl.style.width = "100%";

    hpTrack.appendChild(trailEl);
    hpTrack.appendChild(fillEl);
    col.appendChild(hpTrack);

    const meterTrack = doc.createElement("div");
    meterTrack.className = "pm-ui-meter-track";
    const meterFill = doc.createElement("div");
    meterFill.className = "pm-ui-meter-fill";
    meterFill.style.width = "0%";
    meterTrack.appendChild(meterFill);
    col.appendChild(meterTrack);

    slot.appendChild(col);
    return { slot, portraitImg, nameEl, hpTrack, trailEl, fillEl, meterFill };
  };

  const p1Dom = buildFighterSlot("left");
  const p2Dom = buildFighterSlot("right");
  const centerClock = doc.createElement("div");
  centerClock.className = "pm-ui-center-clock";
  centerClock.setAttribute("data-pm-hud", "round-timer");
  centerClock.hidden = true;

  combatHud.appendChild(p1Dom.slot);
  combatHud.appendChild(centerClock);
  combatHud.appendChild(p2Dom.slot);
  hudBar.appendChild(combatHud);

  const hudActions = doc.createElement("div");
  hudActions.className = "pm-ui-hud-actions";

  const makeActionBtn = (
    id: string,
    controlName: string,
    label: string,
    glyph: UiGlyphId,
    onClick: () => void,
    primary = false,
  ) => {
    const btn = doc.createElement("button");
    btn.id = id;
    btn.type = "button";
    btn.className = primary ? "pm-ui-btn pm-ui-btn-primary" : "pm-ui-btn pm-ui-btn-compact";
    btn.setAttribute("data-pm-control", controlName);
    btn.setAttribute("aria-label", label);
    btn.appendChild(createUiGlyphSvg(doc, glyph, 16));
    const span = doc.createElement("span");
    span.textContent = label;
    btn.appendChild(span);
    btn.addEventListener("click", onClick);
    cleanups.push(() => btn.removeEventListener("click", onClick));
    return btn;
  };

  let lastFocusBeforePause: HTMLElement | null = null;
  const pauseBtn = makeActionBtn(
    "btn-pause",
    "pause",
    options.pauseLabel ?? "暂停",
    "pause",
    () => {
      lastFocusBeforePause = pauseBtn;
      options.onPause?.();
    },
  );
  const hudRestartBtn = makeActionBtn(
    "btn-hud-restart",
    "hud-restart",
    options.restartLabel ?? "重开",
    "replay",
    () => options.onRestart?.(),
  );
  hudActions.appendChild(pauseBtn);
  hudActions.appendChild(hudRestartBtn);
  hudBar.appendChild(hudActions);
  root.appendChild(hudBar);

  // 3. Center Round / K.O. Banner
  const bannerEl = doc.createElement("div");
  bannerEl.className = "pm-ui-banner";
  bannerEl.setAttribute("data-pm-hud", "banner");
  bannerEl.hidden = true;
  root.appendChild(bannerEl);

  // 4. Pause Modal
  const pauseModal = doc.createElement("div");
  pauseModal.className = "pm-ui-modal-backdrop";
  pauseModal.setAttribute("role", "dialog");
  pauseModal.setAttribute("aria-modal", "true");
  pauseModal.setAttribute("aria-label", options.pauseLabel ?? "暂停");
  pauseModal.hidden = true;

  const pausePanel = doc.createElement("div");
  pausePanel.className = "pm-ui-panel";
  if (effectiveFrameSkin) {
    mountedSkins.push(mountNineSliceSkinLayer(pausePanel, effectiveFrameSkin));
  }
  const pauseHeading = doc.createElement("h2");
  pauseHeading.className = "pm-ui-title-heading";
  pauseHeading.style.fontSize = "22px";
  pauseHeading.textContent = options.pauseLabel ?? "暂停";
  pausePanel.appendChild(pauseHeading);

  const resumeBtn = makeActionBtn(
    "btn-resume",
    "resume",
    options.resumeLabel ?? "继续游玩",
    "play",
    () => options.onResume?.(),
    true,
  );
  pausePanel.appendChild(resumeBtn);

  if (options.onReplayControlsHint || options.firstActionHint) {
    const hintBtn = makeActionBtn(
      "btn-replay-hint",
      "replay-hint",
      options.replayHintLabel ?? "重看操作提示",
      "steer",
      () => {
        options.onResume?.();
        options.firstActionHint?.replayFromPause();
        options.onReplayControlsHint?.();
      },
    );
    pausePanel.appendChild(hintBtn);
  }

  const pauseRestartBtn = makeActionBtn(
    "btn-pause-restart",
    "restart",
    options.restartLabel ?? "重新开始",
    "replay",
    () => options.onRestart?.(),
  );
  pausePanel.appendChild(pauseRestartBtn);
  pauseModal.appendChild(pausePanel);
  root.appendChild(pauseModal);

  // 5. Outcome Modal
  const outcomeModal = doc.createElement("div");
  outcomeModal.className = "pm-ui-modal-backdrop";
  outcomeModal.setAttribute("role", "dialog");
  outcomeModal.setAttribute("aria-modal", "true");
  outcomeModal.setAttribute("aria-labelledby", "pm-ui-outcome-heading");
  outcomeModal.setAttribute("data-pm-outcome", "true");
  outcomeModal.hidden = true;

  const outcomePanel = doc.createElement("div");
  outcomePanel.className = "pm-ui-panel";
  if (effectiveFrameSkin) {
    mountedSkins.push(mountNineSliceSkinLayer(outcomePanel, effectiveFrameSkin));
  }
  const outcomeTitle = doc.createElement("h2");
  outcomeTitle.id = "pm-ui-outcome-heading";
  outcomeTitle.className = "pm-ui-title-heading";
  outcomeTitle.style.fontSize = "24px";
  outcomePanel.appendChild(outcomeTitle);

  const outcomeSummary = doc.createElement("p");
  outcomeSummary.className = "pm-ui-title-sub";
  outcomeSummary.hidden = true;
  outcomePanel.appendChild(outcomeSummary);

  const replayBtn = makeActionBtn(
    "btn-restart",
    "restart",
    options.replayLabel ?? "再来一局",
    "replay",
    () => options.onRestart?.(),
    true,
  );
  outcomePanel.appendChild(replayBtn);
  outcomeModal.appendChild(outcomePanel);
  root.appendChild(outcomeModal);

  container.appendChild(root);

  let currentPhase: UniversalUiPhase = "menu";
  let cleanCoverHidden = false;
  let p1Vitality: VitalityBarController | undefined;
  let p2Vitality: VitalityBarController | undefined;
  let p1Id: string | undefined;
  let p2Id: string | undefined;

  const syncVitalityDom = () => {
    if (p1Vitality) {
      const s = p1Vitality.getSnapshot();
      p1Dom.hpTrack.setAttribute("aria-valuemax", String(s.maxHp));
      p1Dom.hpTrack.setAttribute("aria-valuenow", String(Math.round(s.currentHp)));
      p1Dom.fillEl.style.width = `${(s.currentRatio * 100).toFixed(2)}%`;
      p1Dom.trailEl.style.width = `${(s.trailRatio * 100).toFixed(2)}%`;
    }
    if (p2Vitality) {
      const s = p2Vitality.getSnapshot();
      p2Dom.hpTrack.setAttribute("aria-valuemax", String(s.maxHp));
      p2Dom.hpTrack.setAttribute("aria-valuenow", String(Math.round(s.currentHp)));
      p2Dom.fillEl.style.width = `${(s.currentRatio * 100).toFixed(2)}%`;
      p2Dom.trailEl.style.width = `${(s.trailRatio * 100).toFixed(2)}%`;
    }
  };

  const win = doc.defaultView;
  type FocusPolicy = { features(): string[]; allowsFeature(feature: string): boolean };
  const policyDocument = doc as Document & { permissionsPolicy?: FocusPolicy; featurePolicy?: FocusPolicy };
  const canFocus = (): boolean => {
    if (!win || doc.hasFocus?.() || win.navigator?.userActivation?.isActive) return true;
    const policy = policyDocument.permissionsPolicy ?? policyDocument.featurePolicy;
    const feature = "focus-without-user-activation";
    if (policy?.features().includes(feature)) return policy.allowsFeature(feature);
    const frame = win.frameElement;
    return !win.top || win.top === win || Boolean(frame && !frame.hasAttribute("sandbox"));
  };
  const focusIfAllowed = (el: HTMLElement, focusOpts?: FocusOptions): boolean => {
    if (!canFocus()) return false;
    el.focus(focusOpts);
    return true;
  };

  // Keyboard Escape toggle & focus restoration for Pause
  const onKeyDown = (ev: Event) => {
    const keyEv = ev as KeyboardEvent;
    if (cleanCoverHidden || keyEv.defaultPrevented) return;
    const modal = currentPhase === "paused" ? pauseModal : currentPhase === "cleared" || currentPhase === "failed" ? outcomeModal : null;
    if (modal && keyEv.key === "Tab") {
      const controls = Array.from(modal.querySelectorAll<HTMLButtonElement>("button:not(:disabled):not([hidden])"));
      const first = controls[0];
      const last = controls.at(-1);
      const focus = doc.activeElement;
      if (first && last && (!modal.contains(focus) || (keyEv.shiftKey ? focus === first : focus === last))) {
        if (focusIfAllowed(keyEv.shiftKey ? last : first)) keyEv.preventDefault();
      }
      return;
    }
    if (keyEv.key !== "Escape" || keyEv.repeat) return;
    if (currentPhase === "playing") {
      const previous = doc.activeElement as HTMLElement | null;
      lastFocusBeforePause = previous && previous !== doc.body ? previous : pauseBtn;
      options.onPause?.();
    } else if (currentPhase === "paused") {
      options.onResume?.();
    }
  };
  win?.addEventListener?.("keydown", onKeyDown);
  cleanups.push(() => win?.removeEventListener?.("keydown", onKeyDown));

  const onCleanCoverEvent = (ev: Event) => {
    const custom = ev as CustomEvent<{ hidden?: boolean }>;
    if (typeof custom.detail?.hidden === "boolean") {
      cleanCoverHidden = custom.detail.hidden;
      root.hidden = cleanCoverHidden;
      options.firstActionHint?.setCleanCoverHidden(cleanCoverHidden);
    }
  };
  win?.addEventListener?.("pressmake:capture-clean-cover", onCleanCoverEvent);
  cleanups.push(() => win?.removeEventListener?.("pressmake:capture-clean-cover", onCleanCoverEvent));

  return {
    root,
    direction,
    update(model: UniversalUiViewModel) {
      const prevPhase = currentPhase;
      currentPhase = model.phase;
      if (model.reducedMotion !== undefined) {
        if (model.reducedMotion) root.setAttribute("data-pm-reduced-motion", "true");
        else root.removeAttribute("data-pm-reduced-motion");
      }
      if (model.title !== undefined) titleHeading.textContent = model.title;
      if (model.subtitle !== undefined) {
        titleSub.textContent = model.subtitle;
        titleSub.hidden = !model.subtitle;
      }

      titleLayer.hidden = model.phase !== "menu";
      hudBar.hidden = model.phase === "menu";
      pauseModal.hidden = model.phase !== "paused";
      outcomeModal.hidden = model.phase !== "cleared" && model.phase !== "failed";
      hudBar.inert = !pauseModal.hidden || !outcomeModal.hidden;

      if (model.phase === "paused" && prevPhase !== "paused") {
        lastFocusBeforePause ??= (doc.activeElement as HTMLElement | null);
        focusIfAllowed(resumeBtn);
      } else if (model.phase === "playing" && prevPhase === "paused") {
        const previous = lastFocusBeforePause;
        focusIfAllowed(
          previous?.isConnected && previous !== doc.body && !previous.closest("[hidden]") ? previous : pauseBtn,
        );
        lastFocusBeforePause = null;
      } else if (model.phase === "playing" && prevPhase !== "playing") {
        if (root.contains(doc.activeElement)) focusIfAllowed(root, { preventScroll: true });
        options.firstActionHint?.show();
      } else if (model.phase === "menu" && prevPhase !== "menu") {
        focusIfAllowed(startBtn, { preventScroll: true });
      } else if (!outcomeModal.hidden && prevPhase !== model.phase) {
        focusIfAllowed(replayBtn, { preventScroll: true });
      }

      if (model.fighters) {
        combatHud.hidden = false;
        statusReadout.hidden = true;
        const [f1, f2] = model.fighters;
        if (!p1Vitality || p1Id !== f1.id || p1Vitality.getSnapshot().maxHp !== f1.maxHp) {
          p1Vitality = createVitalityBarController({ maxHp: f1.maxHp, initialHp: f1.hp });
          p1Id = f1.id;
        } else {
          p1Vitality.setHp(f1.hp);
        }
        if (!p2Vitality || p2Id !== f2.id || p2Vitality.getSnapshot().maxHp !== f2.maxHp) {
          p2Vitality = createVitalityBarController({ maxHp: f2.maxHp, initialHp: f2.hp });
          p2Id = f2.id;
        } else {
          p2Vitality.setHp(f2.hp);
        }
        p1Dom.nameEl.textContent = f1.name;
        p2Dom.nameEl.textContent = f2.name;
        p1Dom.hpTrack.setAttribute("aria-label", f1.name);
        p2Dom.hpTrack.setAttribute("aria-label", f2.name);
        p1Dom.meterFill.style.width = `${Math.max(0, Math.min(100, Math.round((f1.meterRatio ?? 0) * 100)))}%`;
        p2Dom.meterFill.style.width = `${Math.max(0, Math.min(100, Math.round((f2.meterRatio ?? 0) * 100)))}%`;
        if (f1.portraitUrl) {
          if (p1Dom.portraitImg.getAttribute("src") !== f1.portraitUrl) p1Dom.portraitImg.src = f1.portraitUrl;
        } else p1Dom.portraitImg.removeAttribute("src");
        if (f2.portraitUrl) {
          if (p2Dom.portraitImg.getAttribute("src") !== f2.portraitUrl) p2Dom.portraitImg.src = f2.portraitUrl;
        } else p2Dom.portraitImg.removeAttribute("src");
        p1Dom.portraitImg.hidden = !f1.portraitUrl;
        p2Dom.portraitImg.hidden = !f2.portraitUrl;
        centerClock.textContent = model.timerSec === undefined ? model.roundLabel ?? "" : String(Math.max(0, Math.ceil(model.timerSec)));
        centerClock.hidden = !centerClock.textContent;
        syncVitalityDom();
      } else {
        p1Vitality = undefined;
        p2Vitality = undefined;
        combatHud.hidden = true;
        if (model.statusText && model.statusText.trim()) {
          statusReadout.textContent = model.statusText.trim();
          statusReadout.hidden = false;
        } else {
          statusReadout.hidden = true;
        }
      }

      if (model.bannerText && model.bannerText.trim()) {
        bannerEl.textContent = model.bannerText.trim();
        bannerEl.hidden = false;
      } else {
        bannerEl.hidden = true;
      }

      if (model.phase === "cleared" || model.phase === "failed") {
        outcomeTitle.textContent =
          model.outcomeTitle?.trim() || (model.phase === "cleared" ? "挑战完成" : "对局结束");
        if (model.outcomeSummary?.trim()) {
          outcomeSummary.textContent = model.outcomeSummary.trim();
          outcomeSummary.hidden = false;
        } else {
          outcomeSummary.hidden = true;
        }
      }
      root.hidden = cleanCoverHidden;
      options.firstActionHint?.setCleanCoverHidden(cleanCoverHidden || model.phase !== "playing");
    },
    step(dtMs: number) {
      p1Vitality?.step(dtMs);
      p2Vitality?.step(dtMs);
      syncVitalityDom();
      if (currentPhase === "playing") options.firstActionHint?.step(dtMs);
    },
    getVitalitySnapshots() {
      return {
        ...(p1Vitality ? { p1: p1Vitality.getSnapshot() } : {}),
        ...(p2Vitality ? { p2: p2Vitality.getSnapshot() } : {}),
      };
    },
    setCleanCoverHidden(hidden: boolean) {
      cleanCoverHidden = hidden;
      root.hidden = hidden;
      options.firstActionHint?.setCleanCoverHidden(hidden || currentPhase !== "playing");
    },
    unmount() {
      for (const s of mountedSkins) s.dispose();
      mountedSkins.length = 0;
      for (const fn of cleanups) fn();
      cleanups.length = 0;
      root.parentNode?.removeChild(root);
    },
  };
}
