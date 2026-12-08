import { createUiGlyphSvg, type UiGlyphId } from "../ui-surface/tokens.js";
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
  let orientation: MobileOrientation = options.orientation ?? "portrait";
  const paradigm: MobileControlParadigm =
    options.paradigm ??
    (options.genre ? selectMobileControlParadigm(options.genre, orientation).id : "one-thumb-gesture");
  const spec = MOBILE_CONTROL_PARADIGMS[paradigm];

  let gameplayActive = true;
  let cleanCoverHidden = false;
  let disposed = false;
  const cleanups: Array<() => void> = [];

  const isActive = () => !disposed && gameplayActive && (options.isGameplayActive ? options.isGameplayActive() : true);

  const recognizer = createMobileGestureRecognizer({
    paradigm,
    orientation,
    ...(options.swipeThresholdPx !== undefined ? { swipeThresholdPx: options.swipeThresholdPx } : {}),
    ...(options.holdDelayMs !== undefined ? { holdDelayMs: options.holdDelayMs } : {}),
    ...(options.getFacingDirection ? { getFacingDirection: options.getFacingDirection } : {}),
    isGameplayActive: isActive,
    ...(options.onAction ? { onAction: options.onAction } : {}),
    onConfirmedAction: (actionId) => {
      options.firstActionHint?.confirmAction(actionId);
    },
  });

  const container = options.container ?? null;
  const floatingStick: FloatingThumbstickController | null =
    spec.usesAnalogStick
      ? createFloatingThumbstick({
          container,
          ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
          isGameplayActive: isActive,
        })
      : null;

  let surfaceEl: HTMLElement | null = null;
  let arcEl: HTMLElement | null = null;
  const buttonElements = new Map<string, HTMLElement>();
  const buttonSpecs = new Map<string, MinimalArcButtonSpec>();

  // Enforce strict per-paradigm button cap
  const maxButtons = getMaxConcurrentButtonsForParadigm(paradigm, orientation);
  const allowedButtons = (options.buttons ?? []).slice(0, maxButtons);

  if (container && container.ownerDocument) {
    const doc = container.ownerDocument;
    surfaceEl = doc.createElement("div");
    surfaceEl.className = "pm-mobile-gesture-layer";
    surfaceEl.setAttribute("data-pm-mobile-paradigm", paradigm);
    surfaceEl.setAttribute("data-pm-orientation", orientation);
    surfaceEl.style.position = "absolute";
    surfaceEl.style.inset = "0";
    surfaceEl.style.zIndex = "18";
    surfaceEl.style.touchAction = "none";
    surfaceEl.style.background = "transparent";
    container.appendChild(surfaceEl);
    recognizer.attach(surfaceEl, doc.defaultView);

    if (floatingStick) {
      const onDown = (ev: Event) => {
        const pe = ev as PointerEvent;
        floatingStick.handlePointerDown(pe.pointerId, pe.clientX, pe.clientY);
      };
      const onMove = (ev: Event) => {
        const pe = ev as PointerEvent;
        floatingStick.handlePointerMove(pe.pointerId, pe.clientX, pe.clientY);
      };
      const onEnd = (ev: Event) => {
        const pe = ev as PointerEvent;
        floatingStick.handlePointerEnd(pe.pointerId);
      };
      surfaceEl.addEventListener("pointerdown", onDown);
      surfaceEl.addEventListener("pointermove", onMove);
      surfaceEl.addEventListener("pointerup", onEnd);
      surfaceEl.addEventListener("pointercancel", onEnd);
      cleanups.push(() => {
        surfaceEl?.removeEventListener("pointerdown", onDown);
        surfaceEl?.removeEventListener("pointermove", onMove);
        surfaceEl?.removeEventListener("pointerup", onEnd);
        surfaceEl?.removeEventListener("pointercancel", onEnd);
      });
    }

    if (allowedButtons.length > 0) {
      arcEl = doc.createElement("div");
      arcEl.className = "pm-mobile-thumb-arc";
      arcEl.setAttribute("data-pm-thumb-arc", paradigm);
      arcEl.style.position = "absolute";
      arcEl.style.right = "calc(max(env(safe-area-inset-right, 0px), var(--pm-safe-area-inset-right, 0px)) + 16px)";
      arcEl.style.bottom = "calc(max(env(safe-area-inset-bottom, 0px), var(--pm-safe-area-inset-bottom, 0px)) + 20px)";
      arcEl.style.zIndex = "24";
      arcEl.style.display = "flex";
      arcEl.style.alignItems = "center";
      arcEl.style.gap = "12px";
      arcEl.style.pointerEvents = "none";

      for (const btnSpec of allowedButtons) {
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

        if (btnSpec.contextual) {
          btn.hidden = true;
        }

        const unbind = recognizer.bindAimableButton(btn, {
          actionId: btnSpec.actionId,
          ...(btnSpec.aimable ? { aimThresholdPx: 18, cancelDeadZonePx: 14 } : { aimThresholdPx: 9999 }),
        });
        cleanups.push(unbind);
        buttonElements.set(btnSpec.id, btn);
        buttonSpecs.set(btnSpec.id, btnSpec);
        arcEl.appendChild(btn);
      }
      container.appendChild(arcEl);
    }
  } else {
    for (const btnSpec of allowedButtons) {
      buttonSpecs.set(btnSpec.id, btnSpec);
    }
  }

  const getUiLayoutEntries = (): MobileGestureRegionRect[] => {
    const entries: MobileGestureRegionRect[] = [...recognizer.getUiLayoutRegions()];
    for (const [id, btn] of buttonElements) {
      if (btn.hidden) continue;
      const r = btn.getBoundingClientRect?.();
      if (r && r.width > 0 && r.height > 0) {
        const bSpec = buttonSpecs.get(id)!;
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

  const syncPublishedLayout = () => {
    if (options.publishUiLayout === false) return;
    try {
      const g = globalThis as Record<string, unknown>;
      g.__PRESSMAKE_UI_LAYOUT__ = getUiLayoutEntries();
    } catch {
      // Ignore read-only global environments.
    }
  };
  syncPublishedLayout();

  return {
    paradigm,
    get orientation() {
      return orientation;
    },
    recognizer,
    floatingStick,
    mountedButtonIds: allowedButtons.map((b) => b.id),
    setOrientation(next: MobileOrientation) {
      orientation = next;
      recognizer.setOrientation(next);
      floatingStick?.cancel();
      surfaceEl?.setAttribute("data-pm-orientation", next);
      syncPublishedLayout();
    },
    setGameplayActive(active: boolean) {
      gameplayActive = active;
      if (!active) {
        recognizer.cancelAll("phase-inactive");
        floatingStick?.cancel();
      }
      if (surfaceEl) surfaceEl.style.pointerEvents = active ? "auto" : "none";
      if (arcEl) arcEl.hidden = !active || cleanCoverHidden;
    },
    setContextualActionReady(buttonId: string, ready: boolean) {
      const btn = buttonElements.get(buttonId);
      if (btn) {
        btn.hidden = !ready;
        syncPublishedLayout();
      }
    },
    drainTickActions(): MobileControlActionEvent[] {
      const events = recognizer.drainTickActions();
      if (floatingStick) {
        const s = floatingStick.getState();
        if (s.active && s.pointerId !== null) {
          events.push({
            actionId: "move",
            value: s.magnitude,
            pressed: false,
            released: false,
            phase: "held",
            sourceDevice: "touch",
            pointerId: s.pointerId,
            x: s.x,
            y: s.y,
          });
        }
      }
      return events;
    },
    getUiLayoutEntries,
    reset() {
      recognizer.cancelAll("reset");
      floatingStick?.cancel();
    },
    setCleanCoverHidden(hidden: boolean) {
      cleanCoverHidden = hidden;
      floatingStick?.setCleanCoverHidden(hidden);
      if (arcEl) arcEl.hidden = hidden || !gameplayActive;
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
}
