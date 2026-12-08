import { applyUiSurfaceTokens, createUiGlyphSvg, createVisualDirection, type UiGlyphId } from "../ui-surface/tokens.js";
import { acquireUniversalUiStyles } from "../ui-surface/primitives.js";
import type { FirstActionHintController } from "../ui-surface/first-action-hint.js";
import {
  createFloatingThumbstick,
  type FloatingThumbstickController,
} from "./floating-stick.js";
import {
  createMobileGestureRecognizer,
  type MobileControlActionEvent,
  type MobileGestureRecognizer,
  type MobileGestureRegionRect,
} from "./gesture-recognizer.js";
import {
  MOBILE_CONTROL_PARADIGMS,
  getMaxConcurrentButtonsForParadigm,
  selectMobileControlParadigm,
  type MobileControlParadigm,
  type MobileGameGenre,
  type MobileOrientation,
} from "./taxonomy.js";

export interface MinimalArcButtonSpec {
  readonly id: string;
  readonly actionId: string;
  readonly label: string;
  readonly glyph?: UiGlyphId;
  /** When true, button stays hidden until `setContextualActionReady(id, true)` (e.g. charged Special orb). */
  readonly contextual?: boolean;
  /** Supports drag-to-aim and drag-back-to-cancel. */
  readonly aimable?: boolean;
}

export interface MountMobileControlsOptions {
  readonly container?: HTMLElement | null;
  /** Existing gameplay canvas or input element. Direct manipulation uses the first canvas by default. */
  readonly surface?: HTMLElement;
  readonly paradigm?: MobileControlParadigm;
  readonly genre?: MobileGameGenre;
  readonly orientation?: MobileOrientation;
  /** Minimal thumb-arc / contextual action buttons (strictly capped per paradigm policy!). */
  readonly buttons?: readonly MinimalArcButtonSpec[];
  readonly swipeThresholdPx?: number;
  readonly holdDelayMs?: number;
  readonly getFacingDirection?: () => 1 | -1;
  readonly isGameplayActive?: () => boolean;
  readonly firstActionHint?: FirstActionHintController | null;
  readonly reducedMotion?: boolean;
  readonly onAction?: (event: MobileControlActionEvent) => void;
  /** When true, exposes declared gesture zones on `globalThis.__PRESSMAKE_UI_LAYOUT__`. Default true. */
  readonly publishUiLayout?: boolean;
}

export interface MountedMobileControlsHandle {
  readonly paradigm: MobileControlParadigm;
  readonly orientation: MobileOrientation;
  readonly recognizer: MobileGestureRecognizer;
  readonly floatingStick: FloatingThumbstickController | null;
  readonly mountedButtonIds: readonly string[];
  setOrientation(next: MobileOrientation): void;
  setGameplayActive(active: boolean): void;
  setContextualActionReady(buttonId: string, ready: boolean): void;
  drainTickActions(): MobileControlActionEvent[];
  getUiLayoutEntries(): MobileGestureRegionRect[];
  reset(): void;
  setCleanCoverHidden(hidden: boolean): void;
  dispose(): void;
}

/**
 * High-level AAA Mobile-Native Control controller supporting all 6 Genre x Orientation paradigms,
 * enforcing button count caps, minimal thumb-arc geometry (>=48px hitbox, >=8px gaps),
 * dynamic floating thumbstick where applicable, and Playtest layout region publication.
 */
export function mountMobileControls(
  options: MountMobileControlsOptions,
): MountedMobileControlsHandle {
  const container = options.container ?? null;
  const win = container?.ownerDocument.defaultView;
  const landscapeQuery = win?.matchMedia?.("(orientation: landscape)");
  const touchQuery = win?.matchMedia?.("(any-pointer: coarse)");
  const resolveParadigm = (next: MobileOrientation) => options.paradigm ??
    (options.genre ? selectMobileControlParadigm(options.genre, next).id : "one-thumb-gesture");
  let orientation: MobileOrientation = options.orientation ?? (landscapeQuery?.matches ? "landscape" : "portrait");
  let paradigm = resolveParadigm(orientation);

  let gameplayActive = true;
  let cleanCoverHidden = false;
  let disposed = false;
  const cleanups: Array<() => void> = [];

  const touchAvailable = () => !win || Boolean(touchQuery?.matches || win.navigator.maxTouchPoints > 0);
  const isActive = () => !disposed && gameplayActive && (options.isGameplayActive?.() ?? true);

  const floatingStick: FloatingThumbstickController | null =
    (["portrait", "landscape"] as const).some((mode) => MOBILE_CONTROL_PARADIGMS[resolveParadigm(mode)].usesAnalogStick)
      ? createFloatingThumbstick({
          container,
          reducedMotion: options.reducedMotion ?? win?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
          isGameplayActive: isActive,
        })
      : null;

  const recognizer = createMobileGestureRecognizer({
    paradigm,
    orientation,
    ...(options.swipeThresholdPx !== undefined ? { swipeThresholdPx: options.swipeThresholdPx } : {}),
    ...(options.holdDelayMs !== undefined ? { holdDelayMs: options.holdDelayMs } : {}),
    ...(options.getFacingDirection ? { getFacingDirection: options.getFacingDirection } : {}),
    isGameplayActive: isActive,
    ...(floatingStick ? { floatingStick } : {}),
    ...(options.onAction ? { onAction: options.onAction } : {}),
    onConfirmedAction: (actionId) => {
      options.firstActionHint?.confirmAction(actionId);
    },
  });

  let surfaceEl: HTMLElement | null = null;
  let attachedSurface: HTMLElement | null = null;
  let arcEl: HTMLElement | null = null;
  const buttonElements = new Map<string, HTMLElement>();
  const readyButtons = new Map<string, boolean>();
  const availableButtons = new Map<string, MinimalArcButtonSpec>();
  const publisher = win ?? globalThis;
  const page = publisher as unknown as Record<string, unknown>;
  const priorLayout = Object.getOwnPropertyDescriptor(page, "__PRESSMAKE_UI_LAYOUT__");

  // Enforce strict per-paradigm button cap
  const maxButtons = Math.max(
    getMaxConcurrentButtonsForParadigm(resolveParadigm("portrait"), "portrait"),
    getMaxConcurrentButtonsForParadigm(resolveParadigm("landscape"), "landscape"),
  );
  for (const spec of options.buttons ?? []) {
    if (availableButtons.size >= maxButtons) break;
    if (!availableButtons.has(spec.id)) availableButtons.set(spec.id, spec);
  }
  const allowedButtons = () => [...availableButtons.values()].slice(0, getMaxConcurrentButtonsForParadigm(paradigm, orientation));

  if (container && container.ownerDocument) {
    const doc = container.ownerDocument;
    if (win?.getComputedStyle(container).position === "static") {
      const previous = container.style.position;
      container.style.position = "relative";
      cleanups.push(() => { if (container.style.position === "relative") container.style.position = previous; });
    }
    surfaceEl = doc.createElement("div");
    surfaceEl.className = "pm-mobile-gesture-layer";
    surfaceEl.setAttribute("data-pm-mobile-paradigm", paradigm);
    surfaceEl.setAttribute("data-pm-orientation", orientation);
    surfaceEl.style.position = "absolute";
    surfaceEl.style.inset = "0";
    surfaceEl.style.zIndex = "18";
    surfaceEl.style.background = "transparent";
    container.appendChild(surfaceEl);

    if (availableButtons.size > 0) {
      cleanups.push(acquireUniversalUiStyles(doc));
      arcEl = doc.createElement("div");
      arcEl.className = "pm-mobile-thumb-arc";
      applyUiSurfaceTokens(arcEl, createVisualDirection());
      arcEl.setAttribute("data-pm-thumb-arc", paradigm);
      arcEl.style.position = "absolute";
      arcEl.style.right = "calc(max(env(safe-area-inset-right, 0px), var(--pm-safe-area-inset-right, 0px)) + 16px)";
      arcEl.style.zIndex = "24";
      arcEl.style.display = "flex";
      arcEl.style.alignItems = "center";
      arcEl.style.gap = "12px";
      arcEl.style.pointerEvents = "none";

      for (const btnSpec of availableButtons.values()) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.id = `pm-arc-${btnSpec.id}`;
        btn.className = "pm-ui-btn pm-mobile-arc-btn";
        btn.setAttribute("data-pm-control", btnSpec.actionId);
        btn.setAttribute("data-pm-action", btnSpec.actionId);
        btn.setAttribute("aria-label", btnSpec.label);
        btn.style.pointerEvents = "auto";
        btn.style.minWidth = "56px";
        btn.style.minHeight = "56px";
        btn.style.padding = "10px 14px";
        btn.style.touchAction = "none";
        if (btnSpec.glyph) {
          btn.appendChild(createUiGlyphSvg(doc, btnSpec.glyph, 20));
        }
        const labelSpan = doc.createElement("span");
        labelSpan.textContent = btnSpec.label;
        btn.appendChild(labelSpan);

        readyButtons.set(btnSpec.id, !btnSpec.contextual);

        const unbind = recognizer.bindAimableButton(btn, {
          actionId: btnSpec.actionId,
          ...(btnSpec.aimable ? { aimThresholdPx: 18, cancelDeadZonePx: 14 } : { aimThresholdPx: 9999 }),
        });
        cleanups.push(unbind);
        buttonElements.set(btnSpec.id, btn);
        arcEl.appendChild(btn);
      }
      container.appendChild(arcEl);
    }
  }

  const getUiLayoutEntries = (): MobileGestureRegionRect[] => {
    if (!isActive() || !touchAvailable()) return [];
    const entries: MobileGestureRegionRect[] = [...recognizer.getUiLayoutRegions()];
    for (const [id, btn] of buttonElements) {
      if (btn.hidden) continue;
      const r = btn.getBoundingClientRect?.();
      if (r && r.width > 0 && r.height > 0) {
        const bSpec = availableButtons.get(id)!;
        entries.push({
          id: bSpec.actionId,
          kind: "touch",
          paradigm,
          actionIds: [bSpec.actionId],
          rectCss: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
          visible: true,
        });
      }
    }
    return entries;
  };

  const sync = () => {
    const active = isActive() && touchAvailable();
    const nativeSurface = options.surface ?? (paradigm === "direct-manipulation" ? container?.querySelector("canvas") : null);
    const target = active ? nativeSurface ?? surfaceEl : null;
    if (target !== attachedSurface) {
      if (target) recognizer.attach(target, win);
      else recognizer.detach();
      attachedSurface = target;
    }
    if (surfaceEl) surfaceEl.style.pointerEvents = target === surfaceEl ? "auto" : "none";
    if (arcEl) {
      arcEl.style.display = active && !cleanCoverHidden ? "flex" : "none";
      arcEl.style.bottom = `max(${orientation === "portrait" ? 12 : 0}%, calc(max(env(safe-area-inset-bottom, 0px), var(--pm-safe-area-inset-bottom, 0px)) + 20px))`;
    }
    const allowedIds = new Set(allowedButtons().map((button) => button.id));
    for (const [id, btn] of buttonElements) {
      btn.hidden = !allowedIds.has(id) || !readyButtons.get(id);
      btn.style.display = btn.hidden ? "none" : "";
    }
  };
  const layoutGetter = () => getUiLayoutEntries();
  if (options.publishUiLayout !== false) {
    try {
      Object.defineProperty(page, "__PRESSMAKE_UI_LAYOUT__", { configurable: true, get: layoutGetter });
      cleanups.push(() => {
        if (Object.getOwnPropertyDescriptor(page, "__PRESSMAKE_UI_LAYOUT__")?.get !== layoutGetter) return;
        if (priorLayout) Object.defineProperty(page, "__PRESSMAKE_UI_LAYOUT__", priorLayout);
        else delete page.__PRESSMAKE_UI_LAYOUT__;
      });
    } catch {
      // Ignore read-only global environments.
    }
  }

  const handle: MountedMobileControlsHandle = {
    get paradigm() { return paradigm; },
    get orientation() {
      return orientation;
    },
    recognizer,
    floatingStick,
    get mountedButtonIds() { return allowedButtons().map((button) => button.id); },
    setOrientation(next: MobileOrientation) {
      orientation = next;
      paradigm = resolveParadigm(next);
      recognizer.setLayout(paradigm, next);
      surfaceEl?.setAttribute("data-pm-orientation", next);
      surfaceEl?.setAttribute("data-pm-mobile-paradigm", paradigm);
      arcEl?.setAttribute("data-pm-thumb-arc", paradigm);
      sync();
    },
    setGameplayActive(active: boolean) {
      gameplayActive = active;
      if (!active) recognizer.cancelAll("phase-inactive");
      sync();
    },
    setContextualActionReady(buttonId: string, ready: boolean) {
      readyButtons.set(buttonId, ready);
      sync();
    },
    drainTickActions(): MobileControlActionEvent[] {
      if (!isActive()) recognizer.cancelAll("phase-inactive");
      return recognizer.drainTickActions();
    },
    getUiLayoutEntries,
    reset() {
      recognizer.cancelAll("reset");
    },
    setCleanCoverHidden(hidden: boolean) {
      cleanCoverHidden = hidden;
      floatingStick?.setCleanCoverHidden(hidden);
      options.firstActionHint?.setCleanCoverHidden(hidden || !gameplayActive);
      sync();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      recognizer.detach();
      floatingStick?.dispose();
      for (const fn of cleanups) fn();
      cleanups.length = 0;
      surfaceEl?.parentNode?.removeChild(surfaceEl);
      arcEl?.parentNode?.removeChild(arcEl);
      surfaceEl = null;
      arcEl = null;
      buttonElements.clear();
    },
  };
  const onOrientation = () => handle.setOrientation(landscapeQuery?.matches ? "landscape" : "portrait");
  landscapeQuery?.addEventListener?.("change", onOrientation);
  touchQuery?.addEventListener?.("change", sync);
  cleanups.push(() => {
    landscapeQuery?.removeEventListener?.("change", onOrientation);
    touchQuery?.removeEventListener?.("change", sync);
  });
  sync();
  return handle;
}
