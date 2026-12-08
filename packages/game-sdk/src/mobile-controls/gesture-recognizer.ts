import {
  MOBILE_ERGONOMICS_POLICY,
  type MobileControlParadigm,
  type MobileOrientation,
} from "./taxonomy.js";
import { createFloatingThumbstick, type FloatingThumbstickController } from "./floating-stick.js";

export type MobileActionPhase = "pressed" | "held" | "released" | "aiming" | "cancelled";

export interface MobileControlActionEvent {
  readonly actionId: string;
  readonly value: number;
  readonly pressed: boolean;
  readonly released: boolean;
  readonly phase: MobileActionPhase;
  readonly sourceDevice: "touch";
  readonly pointerId: number;
  /** Optional analog X axis (-1..1) or normalized swipe/aim vector X. */
  readonly x?: number;
  /** Optional analog Y axis (-1..1) or normalized swipe/aim vector Y. */
  readonly y?: number;
  /** Optional viewport-space contact coordinates. */
  readonly clientX?: number;
  readonly clientY?: number;
  /** Set when an aimable drag action was cancelled back into dead-zone / invalid target. */
  readonly cancelled?: boolean;
}

export interface MobileGestureRegionRect {
  readonly id: string;
  readonly kind: "gesture-zone" | "touch" | "control";
  readonly paradigm: MobileControlParadigm;
  readonly actionIds: readonly string[];
  readonly rectCss: readonly [number, number, number, number];
  readonly visible: boolean;
}

export interface SyntheticPointerInput {
  readonly pointerId: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly button?: number;
  readonly timeStamp?: number;
}

export interface AimableButtonOptions {
  readonly actionId: string;
  readonly aimThresholdPx?: number;
  readonly cancelDeadZonePx?: number;
  readonly isCancelTarget?: (clientX: number, clientY: number) => boolean;
}

export interface MobileGestureRecognizerOptions {
  readonly paradigm: MobileControlParadigm;
  readonly orientation?: MobileOrientation;
  /** Swipe travel threshold in CSS px (default 22, recommended 18-28). */
  readonly swipeThresholdPx?: number;
  /** Hold activation delay in ms (default 160, recommended 140-180). */
  readonly holdDelayMs?: number;
  /** Drag-back-to-cancel dead-zone radius in CSS px (default 14). */
  readonly cancelDeadZonePx?: number;
  /** Max drag radius in CSS px for analog drag-steer / floating-stick (default 56). */
  readonly dragMaxRadiusPx?: number;
  /**
   * Returns actor facing direction (`1` = rival to the right, `-1` = rival to the left).
   * Sampled ONCE at `pointerdown` and locked for the full lifetime of that contact so
   * mid-swipe cross-ups NEVER flip toward/away interpretation!
   */
  readonly getFacingDirection?: () => 1 | -1;
  /** Returns whether gameplay input is currently allowed (returns false in menus/paused/outcome). */
  readonly isGameplayActive?: () => boolean;
  /** Optional bounds supplier for the gameplay surface (defaults to element rect or 390x844 / 844x390). */
  readonly getSurfaceRect?: () => { left: number; top: number; width: number; height: number };
  /** Immediate callback invoked whenever a non-cancelled or cancelled event is emitted. */
  readonly onAction?: (event: MobileControlActionEvent) => void;
  /** Optional hook to notify a 2-second first-action hint controller upon confirmed input. */
  readonly onConfirmedAction?: (actionId: string) => void;
  readonly floatingStick?: FloatingThumbstickController;
}

interface ActivePointerRecord {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  lastX: number;
  lastY: number;
  readonly startTimeMs: number;
  readonly half: "left" | "right";
  /** Locked rival facing at gesture start (`1` = right, `-1` = left) for cross-up safety. */
  readonly lockedFacing: 1 | -1;
  state: "pending" | "hold" | "swipe" | "drag" | "button-aim" | "cancelled";
  activeHoldActionId: string | null;
  tapSuppressed: boolean;
  holdTimer: ReturnType<typeof setTimeout> | null;
  buttonSpec?: AimableButtonOptions;
  enteredAim?: boolean;
  targetEl?: HTMLElement | null;
}

export interface MobileGestureRecognizer {
  readonly paradigm: MobileControlParadigm;
  readonly orientation: MobileOrientation;
  attach(surfaceEl: HTMLElement, win?: Window | null): void;
  detach(): void;
  bindAimableButton(buttonEl: HTMLElement, spec: AimableButtonOptions): () => void;
  handlePointerDown(input: SyntheticPointerInput, buttonSpec?: AimableButtonOptions): void;
  handlePointerMove(input: SyntheticPointerInput): void;
  handlePointerUp(input: SyntheticPointerInput): void;
  handlePointerCancel(pointerId: number): void;
  /** Deterministic virtual clock step (for fixed-tick/unit tests without real setTimeout waits). */
  advanceTime(dtMs: number): void;
  /** Drains all buffered edges/pulses + current continuous held/analog states for the next fixed tick. */
  drainTickActions(): MobileControlActionEvent[];
  /** Clears all active pointers/holds deterministically (blur, visibility hide, restart, orientation change). */
  cancelAll(reason?: string): void;
  setOrientation(next: MobileOrientation): void;
  setLayout(paradigm: MobileControlParadigm, orientation: MobileOrientation): void;
  getActivePointerCount(): number;
  getUiLayoutRegions(): MobileGestureRegionRect[];
}

export function createMobileGestureRecognizer(
  options: MobileGestureRecognizerOptions,
): MobileGestureRecognizer {
  let paradigm = options.paradigm;
  const floatingStick = options.floatingStick ?? createFloatingThumbstick();
  let orientation: MobileOrientation = options.orientation ?? "portrait";
  const swipeThresholdPx = Math.max(12, Math.min(48, options.swipeThresholdPx ?? MOBILE_ERGONOMICS_POLICY.defaultSwipeThresholdPx));
  const holdDelayMs = Math.max(80, Math.min(350, options.holdDelayMs ?? MOBILE_ERGONOMICS_POLICY.defaultHoldDelayMs));
  const cancelDeadZonePx = Math.max(6, Math.min(36, options.cancelDeadZonePx ?? 14));
  const dragMaxRadiusPx = Math.max(24, Math.min(120, options.dragMaxRadiusPx ?? 56));

  const activePointers = new Map<number, ActivePointerRecord>();
  const bufferedEvents: MobileControlActionEvent[] = [];
  const eventOwners = new WeakMap<MobileControlActionEvent, ActivePointerRecord>();
  const pendingReleases = new WeakSet<MobileControlActionEvent>();
  const heldContinuous = new Map<number, MobileControlActionEvent>();
  const deliveredHolds = new Set<number>();
  let surfaceEl: HTMLElement | null = null;
  let boundWin: Window | null = null;
  let virtualClockMs = 0;
  const surfaceCleanups: Array<() => void> = [];

  const getRect = () => {
    if (options.getSurfaceRect) return options.getSurfaceRect();
    if (surfaceEl && typeof surfaceEl.getBoundingClientRect === "function") {
      const r = surfaceEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      }
    }
    return orientation === "landscape"
      ? { left: 0, top: 0, width: 844, height: 390 }
      : { left: 0, top: 0, width: 390, height: 844 };
  };

  const emit = (ev: MobileControlActionEvent, retainOnReset = false) => {
    const owner = activePointers.get(ev.pointerId);
    if (owner) eventOwners.set(ev, owner);
    if (retainOnReset) pendingReleases.add(ev);
    bufferedEvents.push(ev);
    options.onAction?.(ev);
  };

  const clearTimer = (rec: ActivePointerRecord) => {
    if (rec.holdTimer !== null) {
      clearTimeout(rec.holdTimer);
      rec.holdTimer = null;
    }
  };

  const activateHoldForRecord = (rec: ActivePointerRecord) => {
    if (rec.state !== "pending") return;
    if (options.isGameplayActive && !options.isGameplayActive()) return;
    rec.state = "hold";
    rec.tapSuppressed = true;
    clearTimer(rec);

    let holdActionId: string | null = null;
    if (paradigm === "one-thumb-gesture") {
      holdActionId = "guard";
    } else if (paradigm === "split-gesture-fighter") {
      holdActionId = rec.half === "left" ? "guard" : "heavy-charge";
    } else if (paradigm === "steer-zones") {
      holdActionId = rec.half === "left" ? "steer-left" : "steer-right";
    }

    if (holdActionId) {
      rec.activeHoldActionId = holdActionId;
      const frame: MobileControlActionEvent = {
        actionId: holdActionId,
        value: 1,
        pressed: true,
        released: false,
        phase: "held",
        sourceDevice: "touch",
        pointerId: rec.pointerId,
        clientX: rec.lastX,
        clientY: rec.lastY,
      };
      heldContinuous.set(rec.pointerId, frame);
      emit(frame);
    }
  };

  const releaseHoldForRecord = (rec: ActivePointerRecord, cancelled = false) => {
    clearTimer(rec);
    if (rec.activeHoldActionId) {
      const actionId = rec.activeHoldActionId;
      rec.activeHoldActionId = null;
      const hadHold = heldContinuous.delete(rec.pointerId);
      const wasDelivered = deliveredHolds.delete(rec.pointerId);
      if (!hadHold && !wasDelivered) return;
      emit({
        actionId,
        value: 0,
        pressed: false,
        released: !cancelled || wasDelivered,
        phase: cancelled ? "cancelled" : "released",
        sourceDevice: "touch",
        pointerId: rec.pointerId,
        clientX: rec.lastX,
        clientY: rec.lastY,
        ...(cancelled ? { cancelled: true } : {}),
      }, wasDelivered);
    }
  };

  const releaseCapture = (rec: ActivePointerRecord) => {
    try {
      if (rec.targetEl?.hasPointerCapture(rec.pointerId)) rec.targetEl.releasePointerCapture(rec.pointerId);
    } catch {
      // An interrupted or removed surface has already lost capture.
    }
  };

  const handlePointerDown = (
    input: SyntheticPointerInput,
    buttonSpec?: AimableButtonOptions,
    targetEl?: HTMLElement | null,
  ) => {
    if (input.button !== undefined && input.button !== 0) return;
    if (options.isGameplayActive && !options.isGameplayActive()) return;
    if (activePointers.has(input.pointerId)) return;

    const rect = getRect();
    const relX = input.clientX - rect.left;
    const half: "left" | "right" = relX < rect.width * 0.5 ? "left" : "right";
    if (!buttonSpec) {
      const ownsWholeSurface = paradigm === "one-thumb-gesture" || paradigm === "one-thumb-drag-steer";
      const ownsHalf = paradigm === "split-gesture-fighter" || paradigm === "steer-zones";
      if ([...activePointers.values()].some((p) => !p.buttonSpec && (ownsWholeSurface || (ownsHalf && p.half === half)))) return;
      if (paradigm === "floating-stick-minimal-arc" && !floatingStick.handlePointerDown(input.pointerId, input.clientX, input.clientY, rect)) return;
    } else if ([...activePointers.values()].some((p) => p.buttonSpec?.actionId === buttonSpec.actionId)) {
      return;
    }
    const lockedFacing: 1 | -1 = options.getFacingDirection?.() === -1 ? -1 : 1;
    if (input.timeStamp !== undefined && Number.isFinite(input.timeStamp) && input.timeStamp > virtualClockMs) {
      virtualClockMs = input.timeStamp;
    }
    const now = typeof input.timeStamp === "number" && Number.isFinite(input.timeStamp) ? input.timeStamp : virtualClockMs;

    const rec: ActivePointerRecord = {
      pointerId: input.pointerId,
      startX: input.clientX,
      startY: input.clientY,
      lastX: input.clientX,
      lastY: input.clientY,
      startTimeMs: now,
      half,
      lockedFacing,
      state: buttonSpec ? "button-aim" : "pending",
      activeHoldActionId: null,
      tapSuppressed: false,
      holdTimer: null,
      ...(buttonSpec ? { buttonSpec, enteredAim: false } : {}),
      ...(targetEl ? { targetEl } : {}),
    };

    activePointers.set(input.pointerId, rec);

    if (targetEl && typeof targetEl.setPointerCapture === "function") {
      try {
        targetEl.setPointerCapture(input.pointerId);
      } catch {
        // Synthetic events or detached nodes may not support pointer capture.
      }
    }

    if (buttonSpec) {
      // Aimable button resolves ownership immediately on down; commits on valid release or cancels in dead-zone.
      return;
    }

    if (paradigm === "floating-stick-minimal-arc") {
      rec.state = "drag";
      rec.activeHoldActionId = "move";
      return;
    }

    if (paradigm === "steer-zones") {
      // Steer zones engage immediately on contact in left/right halves.
      activateHoldForRecord(rec);
      return;
    }

    if (paradigm === "one-thumb-drag-steer" || paradigm === "direct-manipulation") {
      rec.state = "drag";
      const actionId = paradigm === "one-thumb-drag-steer" ? "steer" : "direct-drag";
      rec.activeHoldActionId = actionId;
      const frame: MobileControlActionEvent = {
        actionId,
        value: paradigm === "direct-manipulation" ? 1 : 0,
        pressed: true,
        released: false,
        phase: "pressed",
        sourceDevice: "touch",
        pointerId: rec.pointerId,
        x: 0,
        y: 0,
        clientX: input.clientX,
        clientY: input.clientY,
      };
      heldContinuous.set(rec.pointerId, frame);
      emit(frame);
      return;
    }

    if (paradigm === "one-thumb-gesture" || paradigm === "split-gesture-fighter") {
      if (typeof setTimeout === "function") {
        rec.holdTimer = setTimeout(() => {
          activateHoldForRecord(rec);
        }, holdDelayMs);
      }
    }
  };

  const handlePointerMove = (input: SyntheticPointerInput) => {
    const rec = activePointers.get(input.pointerId);
    if (!rec) return;
    if (rec.buttonSpec && rec.targetEl?.hidden) {
      handlePointerCancel(input.pointerId);
      return;
    }
    rec.lastX = input.clientX;
    rec.lastY = input.clientY;
    const dx = input.clientX - rec.startX;
    const dy = input.clientY - rec.startY;
    const dist = Math.hypot(dx, dy);

    if (rec.state === "button-aim" && rec.buttonSpec) {
      const aimThresh = rec.buttonSpec.aimThresholdPx ?? 18;
      if (dist >= aimThresh) {
        rec.enteredAim = true;
      }
      if (rec.enteredAim) {
        const cancelZone = rec.buttonSpec.cancelDeadZonePx ?? cancelDeadZonePx;
        const inCancel =
          dist <= cancelZone || Boolean(rec.buttonSpec.isCancelTarget?.(input.clientX, input.clientY));
        const mag = Math.min(1, dist / dragMaxRadiusPx);
        const nx = dist > 0 ? (dx / dist) * mag : 0;
        const ny = dist > 0 ? (dy / dist) * mag : 0;
        emit({
          actionId: rec.buttonSpec.actionId,
          value: inCancel ? 0 : mag,
          pressed: false,
          released: false,
          phase: inCancel ? "cancelled" : "aiming",
          sourceDevice: "touch",
          pointerId: rec.pointerId,
          x: Number(nx.toFixed(4)),
          y: Number(ny.toFixed(4)),
          clientX: input.clientX,
          clientY: input.clientY,
          ...(inCancel ? { cancelled: true } : {}),
        });
      }
      return;
    }

    if (rec.state === "drag" && rec.activeHoldActionId) {
      let magnitude = Math.min(1, dist / dragMaxRadiusPx);
      let x = dist ? dx / dist * magnitude : 0;
      let y = dist ? dy / dist * magnitude : 0;
      const isStick = rec.activeHoldActionId === "move";
      if (isStick) {
        floatingStick.handlePointerMove(rec.pointerId, input.clientX, input.clientY);
        ({ magnitude, x, y } = floatingStick.getState());
      }
      const pressed = isStick && magnitude > 0 && !heldContinuous.has(rec.pointerId);
      const frame: MobileControlActionEvent = {
        actionId: rec.activeHoldActionId,
        value: Number(magnitude.toFixed(4)),
        pressed,
        released: false,
        phase: "held",
        sourceDevice: "touch",
        pointerId: rec.pointerId,
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        clientX: input.clientX,
        clientY: input.clientY,
      };
      if (!isStick || magnitude > 0 || heldContinuous.has(rec.pointerId)) {
        heldContinuous.set(rec.pointerId, frame);
        emit(frame);
      }
      return;
    }

    if (rec.state === "pending" && dist >= swipeThresholdPx) {
      // Classify directional swipe ONCE; lock ownership & suppress tap!
      rec.state = "swipe";
      rec.tapSuppressed = true;
      clearTimer(rec);

      const isHorizontal = Math.abs(dx) >= Math.abs(dy);
      let actionId = "swipe";
      if (paradigm === "one-thumb-gesture") {
        if (isHorizontal) {
          // Use lockedFacing sampled at pointerdown so cross-ups mid-swipe NEVER flip direction!
          const towardRival = dx * rec.lockedFacing > 0;
          actionId = towardRival ? "dash-heavy" : "evade";
        } else {
          actionId = dy < 0 ? "jump-attack" : "low-sweep";
        }
      } else if (paradigm === "split-gesture-fighter") {
        if (rec.half === "left") {
          const towardRival = dx * rec.lockedFacing > 0;
          actionId = isHorizontal ? (towardRival ? "dash" : "evade") : dy < 0 ? "jump" : "crouch";
        } else {
          actionId = isHorizontal ? "heavy-attack" : dy < 0 ? "launcher" : "sweep";
        }
      } else {
        actionId = isHorizontal ? (dx > 0 ? "swipe-right" : "swipe-left") : dy < 0 ? "swipe-up" : "swipe-down";
      }

      const nx = Number((dx / dist).toFixed(4));
      const ny = Number((dy / dist).toFixed(4));
      emit({
        actionId,
        value: 1,
        pressed: true,
        released: false,
        phase: "pressed",
        sourceDevice: "touch",
        pointerId: rec.pointerId,
        x: nx,
        y: ny,
        clientX: input.clientX,
        clientY: input.clientY,
      });
      emit({
        actionId, value: 0, pressed: false, released: true, phase: "released",
        sourceDevice: "touch", pointerId: rec.pointerId,
      });
    }
  };

  const handlePointerUp = (input: SyntheticPointerInput) => {
    const rec = activePointers.get(input.pointerId);
    if (!rec) return;
    if ((options.isGameplayActive && !options.isGameplayActive()) || (rec.buttonSpec && rec.targetEl?.hidden)) {
      handlePointerCancel(input.pointerId);
      return;
    }
    if (rec.lastX !== input.clientX || rec.lastY !== input.clientY) handlePointerMove(input);
    if (rec.state === "pending" && (input.timeStamp ?? virtualClockMs) - rec.startTimeMs >= holdDelayMs) {
      activateHoldForRecord(rec);
    }
    rec.lastX = input.clientX;
    rec.lastY = input.clientY;
    activePointers.delete(input.pointerId);
    clearTimer(rec);

    releaseCapture(rec);

    if (rec.state === "button-aim" && rec.buttonSpec) {
      const dx = input.clientX - rec.startX;
      const dy = input.clientY - rec.startY;
      const dist = Math.hypot(dx, dy);
      const cancelZone = rec.buttonSpec.cancelDeadZonePx ?? cancelDeadZonePx;
      const invalidTarget = Boolean(rec.buttonSpec.isCancelTarget?.(input.clientX, input.clientY));
      const cancelled = invalidTarget || (rec.enteredAim === true && dist <= cancelZone);
      if (cancelled) {
        emit({
          actionId: rec.buttonSpec.actionId,
          value: 0,
          pressed: false,
          released: true,
          phase: "cancelled",
          sourceDevice: "touch",
          pointerId: rec.pointerId,
          clientX: input.clientX,
          clientY: input.clientY,
          cancelled: true,
        });
        return;
      }
      const nx = dist > 0 ? Number((dx / dist).toFixed(4)) : 0;
      const ny = dist > 0 ? Number((dy / dist).toFixed(4)) : 0;
      emit({
        actionId: rec.buttonSpec.actionId,
        value: 1,
        pressed: true,
        released: false,
        phase: "pressed",
        sourceDevice: "touch",
        pointerId: rec.pointerId,
        ...(rec.enteredAim ? { x: nx, y: ny } : {}),
        clientX: input.clientX,
        clientY: input.clientY,
      });
      emit({
        actionId: rec.buttonSpec.actionId,
        value: 0,
        pressed: false,
        released: true,
        phase: "released",
        sourceDevice: "touch",
        pointerId: rec.pointerId,
        clientX: input.clientX,
        clientY: input.clientY,
      });
      return;
    }

    if (rec.state === "hold" || rec.state === "drag") {
      floatingStick.handlePointerEnd(rec.pointerId);
      releaseHoldForRecord(rec, false);
      return;
    }

    if (rec.state === "swipe" || rec.tapSuppressed) {
      // Tap strictly suppressed after swipe or hold!
      return;
    }

    // Pending quick down+up -> emit complete buffered tap pulse so fast taps between ticks are never dropped!
    if (rec.state === "pending") {
      let tapActionId = "tap";
      if (paradigm === "one-thumb-gesture") {
        tapActionId = "light-attack";
      } else if (paradigm === "split-gesture-fighter") {
        tapActionId = rec.half === "right" ? "light-attack" : "quick-step";
      }
      emit({
        actionId: tapActionId,
        value: 1,
        pressed: true,
        released: false,
        phase: "pressed",
        sourceDevice: "touch",
        pointerId: rec.pointerId,
        clientX: input.clientX,
        clientY: input.clientY,
      });
      emit({
        actionId: tapActionId,
        value: 0,
        pressed: false,
        released: true,
        phase: "released",
        sourceDevice: "touch",
        pointerId: rec.pointerId,
        clientX: input.clientX,
        clientY: input.clientY,
      });
    }
  };

  const handlePointerCancel = (pointerId: number) => {
    const rec = activePointers.get(pointerId);
    if (!rec) return;
    activePointers.delete(pointerId);
    for (let i = bufferedEvents.length - 1; i >= 0; i--) {
      if (eventOwners.get(bufferedEvents[i]!) === rec) bufferedEvents.splice(i, 1);
    }
    rec.state = "cancelled";
    rec.tapSuppressed = true;
    releaseHoldForRecord(rec, true);
    floatingStick.handlePointerEnd(pointerId);
    releaseCapture(rec);
  };

  const cancelAll = (_reason?: string) => {
    for (let i = bufferedEvents.length - 1; i >= 0; i--) {
      const event = bufferedEvents[i]!;
      if (!pendingReleases.has(event)) bufferedEvents.splice(i, 1);
    }
    for (const pointerId of [...activePointers.keys()]) {
      handlePointerCancel(pointerId);
    }
    heldContinuous.clear();
  };

  const detach = () => {
    cancelAll("detach");
    for (const fn of surfaceCleanups) fn();
    surfaceCleanups.length = 0;
    surfaceEl = null;
    boundWin = null;
  };

  const attach = (el: HTMLElement, win?: Window | null) => {
    detach();
    surfaceEl = el;
    boundWin = win ?? el.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
    // Scope touch-action strictly to gameplay surface (never menus/lists)
    const touchAction = el.style.touchAction;
    const priorSurface = el.getAttribute("data-pm-gesture-surface");
    el.style.touchAction = "none";
    el.setAttribute("data-pm-gesture-surface", paradigm);

    const onDown = (ev: Event) => {
      const pe = ev as PointerEvent;
      if (pe.pointerType === "mouse") return;
      handlePointerDown(
        { pointerId: pe.pointerId, clientX: pe.clientX, clientY: pe.clientY, button: pe.button, timeStamp: pe.timeStamp },
        undefined,
        el,
      );
    };
    const onMove = (ev: Event) => {
      const pe = ev as PointerEvent;
      handlePointerMove({ pointerId: pe.pointerId, clientX: pe.clientX, clientY: pe.clientY, timeStamp: pe.timeStamp });
    };
    const onUp = (ev: Event) => {
      const pe = ev as PointerEvent;
      handlePointerUp({ pointerId: pe.pointerId, clientX: pe.clientX, clientY: pe.clientY, timeStamp: pe.timeStamp });
    };
    const onCancel = (ev: Event) => {
      const pe = ev as PointerEvent;
      handlePointerCancel(pe.pointerId);
    };
    const onBlur = () => cancelAll("blur");
    const onVisibility = () => {
      if (el.ownerDocument?.hidden) cancelAll("visibility-hidden");
    };
    const onOrientationChange = () => cancelAll("orientation-change");

    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onCancel);
    el.addEventListener("lostpointercapture", onCancel);
    surfaceCleanups.push(() => {
      el.style.touchAction = touchAction;
      if (priorSurface === null) el.removeAttribute("data-pm-gesture-surface");
      else el.setAttribute("data-pm-gesture-surface", priorSurface);
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onCancel);
      el.removeEventListener("lostpointercapture", onCancel);
    });

    if (boundWin) {
      boundWin.addEventListener("blur", onBlur);
      boundWin.addEventListener("orientationchange", onOrientationChange);
      boundWin.addEventListener("pointercancel", onCancel);
      surfaceCleanups.push(() => {
        boundWin?.removeEventListener("blur", onBlur);
        boundWin?.removeEventListener("orientationchange", onOrientationChange);
        boundWin?.removeEventListener("pointercancel", onCancel);
      });
    }
    el.ownerDocument?.addEventListener?.("visibilitychange", onVisibility);
    surfaceCleanups.push(() => {
      el.ownerDocument?.removeEventListener?.("visibilitychange", onVisibility);
    });
  };

  const bindAimableButton = (buttonEl: HTMLElement, spec: AimableButtonOptions): (() => void) => {
    const priorTouchAction = buttonEl.style.touchAction;
    buttonEl.style.touchAction = "none";
    const onDown = (ev: Event) => {
      const pe = ev as PointerEvent;
      pe.stopPropagation?.();
      handlePointerDown(
        { pointerId: pe.pointerId, clientX: pe.clientX, clientY: pe.clientY, button: pe.button, timeStamp: pe.timeStamp },
        spec,
        buttonEl,
      );
    };
    const onMove = (ev: Event) => {
      const pe = ev as PointerEvent;
      pe.stopPropagation?.();
      handlePointerMove({ pointerId: pe.pointerId, clientX: pe.clientX, clientY: pe.clientY, timeStamp: pe.timeStamp });
    };
    const onUp = (ev: Event) => {
      const pe = ev as PointerEvent;
      pe.stopPropagation?.();
      handlePointerUp({ pointerId: pe.pointerId, clientX: pe.clientX, clientY: pe.clientY, timeStamp: pe.timeStamp });
    };
    const onCancel = (ev: Event) => {
      const pe = ev as PointerEvent;
      pe.stopPropagation?.();
      handlePointerCancel(pe.pointerId);
    };
    const onClick = (ev: MouseEvent) => {
      if (ev.detail !== 0 || (options.isGameplayActive && !options.isGameplayActive())) return;
      const { left, top, width, height } = buttonEl.getBoundingClientRect();
      const input = { pointerId: -1, clientX: left + width / 2, clientY: top + height / 2 };
      handlePointerDown(input, spec);
      handlePointerUp(input);
    };
    buttonEl.addEventListener("click", onClick);
    buttonEl.addEventListener("pointerdown", onDown);
    buttonEl.addEventListener("pointermove", onMove);
    buttonEl.addEventListener("pointerup", onUp);
    buttonEl.addEventListener("pointercancel", onCancel);
    buttonEl.addEventListener("lostpointercapture", onCancel);
    return () => {
      buttonEl.style.touchAction = priorTouchAction;
      for (const rec of activePointers.values()) {
        if (rec.targetEl === buttonEl) handlePointerCancel(rec.pointerId);
      }
      buttonEl.removeEventListener("click", onClick);
      buttonEl.removeEventListener("pointerdown", onDown);
      buttonEl.removeEventListener("pointermove", onMove);
      buttonEl.removeEventListener("pointerup", onUp);
      buttonEl.removeEventListener("pointercancel", onCancel);
      buttonEl.removeEventListener("lostpointercapture", onCancel);
    };
  };

  return {
    get paradigm() { return paradigm; },
    get orientation() {
      return orientation;
    },
    attach,
    detach,
    bindAimableButton,
    handlePointerDown(input, spec) {
      handlePointerDown(input, spec, null);
    },
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    advanceTime(dtMs: number) {
      virtualClockMs += Math.max(0, Number.isFinite(dtMs) ? dtMs : 0);
      for (const rec of activePointers.values()) {
        if (rec.state === "pending" && virtualClockMs - rec.startTimeMs >= holdDelayMs) {
          activateHoldForRecord(rec);
        }
      }
    },
    drainTickActions(): MobileControlActionEvent[] {
      const out = bufferedEvents.splice(0, bufferedEvents.length);
      const emittedPointers = new Set(out.map((e) => e.pointerId));
      for (const [pointerId, held] of heldContinuous) {
        deliveredHolds.add(pointerId);
        if (!emittedPointers.has(pointerId)) out.push({ ...held, pressed: false, phase: "held" });
      }
      for (const event of out) {
        if (!event.cancelled && (event.pressed || (event.actionId === "steer" && event.value > 0))) {
          options.onConfirmedAction?.(event.actionId);
        }
      }
      return out;
    },
    cancelAll,
    setOrientation(next: MobileOrientation) {
      this.setLayout(paradigm, next);
    },
    setLayout(nextParadigm, nextOrientation) {
      if (nextParadigm !== paradigm || nextOrientation !== orientation) {
        cancelAll("orientation-change");
        paradigm = nextParadigm;
        orientation = nextOrientation;
        surfaceEl?.setAttribute("data-pm-gesture-surface", paradigm);
      }
    },
    getActivePointerCount() {
      return activePointers.size;
    },
    getUiLayoutRegions(): MobileGestureRegionRect[] {
      const r = getRect();
      const padX = Math.round(r.width * 0.06);
      const safeTop = Math.round(r.top + r.height * 0.62);
      const safeBottom = Math.round(r.top + r.height * 0.88);
      const bandH = safeBottom - safeTop;

      if (paradigm === "split-gesture-fighter" || paradigm === "steer-zones") {
        const halfW = Math.floor((r.width - padX * 2) / 2);
        return [
          {
            id: `${paradigm}-left-zone`,
            kind: "gesture-zone",
            paradigm,
            actionIds: paradigm === "split-gesture-fighter" ? ["guard", "evade", "dash", "quick-step", "jump", "crouch"] : ["steer-left"],
            rectCss: [Math.round(r.left + padX), safeTop, halfW, bandH],
            visible: true,
          },
          {
            id: `${paradigm}-right-zone`,
            kind: "gesture-zone",
            paradigm,
            actionIds: paradigm === "split-gesture-fighter" ? ["light-attack", "heavy-attack", "heavy-charge", "launcher", "sweep"] : ["steer-right"],
            rectCss: [Math.round(r.left + padX + halfW), safeTop, halfW, bandH],
            visible: true,
          },
        ];
      }

      if (paradigm === "one-thumb-gesture") {
        return [
          {
            id: "one-thumb-gesture-surface",
            kind: "gesture-zone",
            paradigm,
            actionIds: ["light-attack", "guard", "dash-heavy", "evade", "jump-attack", "low-sweep"],
            rectCss: [Math.round(r.left + padX), safeTop, Math.round(r.width - padX * 2), bandH],
            visible: true,
          },
        ];
      }

      return [
        {
          id: `${paradigm}-surface`,
          kind: "gesture-zone",
          paradigm,
          actionIds:
            paradigm === "one-thumb-drag-steer"
              ? ["steer"]
              : paradigm === "floating-stick-minimal-arc"
                ? ["move"]
                : ["direct-drag"],
          rectCss: [Math.round(r.left + padX), safeTop, Math.floor(r.width * (paradigm === "floating-stick-minimal-arc" ? 0.5 : 1) - padX * 2), bandH],
          visible: true,
        },
      ];
    },
  };
}
