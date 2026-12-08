/**
 * Ephemeral dynamic floating thumbstick that appears where the left thumb lands
 * and vanishes cleanly on release, cancel, blur, or orientation change.
 */

export interface FloatingThumbstickOptions {
  readonly container?: HTMLElement | null;
  readonly maxRadiusPx?: number;
  readonly deadZoneRatio?: number;
  readonly reducedMotion?: boolean;
  /** Restrict activation to the left fraction of the container width (default 0.5 in landscape). */
  readonly activationWidthFraction?: number;
  readonly isGameplayActive?: () => boolean;
  readonly onChange?: (state: FloatingThumbstickState) => void;
}

export interface FloatingThumbstickState {
  readonly active: boolean;
  readonly pointerId: number | null;
  readonly originX: number;
  readonly originY: number;
  readonly x: number;
  readonly y: number;
  readonly magnitude: number;
}

export interface FloatingThumbstickController {
  handlePointerDown(pointerId: number, clientX: number, clientY: number, containerRect?: { left: number; top: number; width: number; height: number }): boolean;
  handlePointerMove(pointerId: number, clientX: number, clientY: number): void;
  handlePointerEnd(pointerId: number): void;
  cancel(): void;
  getState(): FloatingThumbstickState;
  setCleanCoverHidden(hidden: boolean): void;
  dispose(): void;
}

export function createFloatingThumbstick(
  options: FloatingThumbstickOptions = {},
): FloatingThumbstickController {
  const maxRadiusPx = Math.max(24, Math.min(96, options.maxRadiusPx ?? 52));
  const deadZoneRatio = Math.max(0.05, Math.min(0.4, options.deadZoneRatio ?? 0.15));
  const activationWidthFraction = Math.max(0.25, Math.min(1, options.activationWidthFraction ?? 0.5));
  const reducedMotion = options.reducedMotion ?? false;

  let active = false;
  let pointerId: number | null = null;
  let originX = 0;
  let originY = 0;
  let axisX = 0;
  let axisY = 0;
  let magnitude = 0;
  let cleanCoverHidden = false;
  let disposed = false;

  let ringEl: HTMLElement | null = null;
  let knobEl: HTMLElement | null = null;

  const container = options.container ?? null;
  if (container && container.ownerDocument) {
    const doc = container.ownerDocument;
    ringEl = doc.createElement("div");
    ringEl.className = "pm-floating-stick-ring";
    ringEl.setAttribute("aria-hidden", "true");
    ringEl.setAttribute("data-pm-decorative", "true");
    ringEl.setAttribute("data-pm-ephemeral-stick", "true");
    ringEl.style.position = "absolute";
    ringEl.style.pointerEvents = "none";
    ringEl.style.width = `${maxRadiusPx * 2}px`;
    ringEl.style.height = `${maxRadiusPx * 2}px`;
    ringEl.style.borderRadius = "50%";
    ringEl.style.border = "2px solid var(--pm-ui-border, #c8a96e)";
    ringEl.style.background = "rgba(15, 20, 28, 0.32)";
    ringEl.style.transform = "translate(-50%, -50%)";
    ringEl.style.display = "none";
    ringEl.style.zIndex = "26";
    ringEl.style.transition = reducedMotion ? "none" : "opacity 110ms ease";

    knobEl = doc.createElement("div");
    knobEl.className = "pm-floating-stick-knob";
    knobEl.style.position = "absolute";
    knobEl.style.left = "50%";
    knobEl.style.top = "50%";
    knobEl.style.width = "40px";
    knobEl.style.height = "40px";
    knobEl.style.borderRadius = "50%";
    knobEl.style.background = "var(--pm-ui-accent, #d95d39)";
    knobEl.style.border = "2px solid var(--pm-ui-ink, #f6f2e8)";
    knobEl.style.transform = "translate(-50%, -50%)";
    ringEl.appendChild(knobEl);
    container.appendChild(ringEl);
  }

  const getState = (): FloatingThumbstickState => ({
    active,
    pointerId,
    originX,
    originY,
    x: axisX,
    y: axisY,
    magnitude,
  });

  const render = () => {
    if (!ringEl || !knobEl) return;
    const show = active && !cleanCoverHidden && !disposed;
    ringEl.style.display = show ? "block" : "none";
    ringEl.style.opacity = show ? "1" : "0";
    if (!show) return;
    ringEl.style.left = `${Math.round(originX)}px`;
    ringEl.style.top = `${Math.round(originY)}px`;
    const kx = axisX * maxRadiusPx * 0.72;
    const ky = axisY * maxRadiusPx * 0.72;
    knobEl.style.transform = `translate(calc(-50% + ${kx.toFixed(1)}px), calc(-50% + ${ky.toFixed(1)}px))`;
  };

  const reset = () => {
    const wasActive = active;
    active = false;
    pointerId = null;
    axisX = 0;
    axisY = 0;
    magnitude = 0;
    render();
    if (wasActive) options.onChange?.(getState());
  };

  return {
    handlePointerDown(pid, clientX, clientY, explicitRect) {
      if (disposed || active) return false;
      if (options.isGameplayActive && !options.isGameplayActive()) return false;
      const rect = explicitRect ?? container?.getBoundingClientRect?.() ?? { left: 0, top: 0, width: 844, height: 390 };
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;
      if (localX > rect.width * activationWidthFraction) return false;

      active = true;
      pointerId = pid;
      // Clamp visual ring safely inside container bounds
      originX = Math.max(maxRadiusPx + 8, Math.min(rect.width - maxRadiusPx - 8, localX));
      originY = Math.max(maxRadiusPx + 8, Math.min(rect.height - maxRadiusPx - 8, localY));
      axisX = 0;
      axisY = 0;
      magnitude = 0;
      render();
      options.onChange?.(getState());
      return true;
    },
    handlePointerMove(pid, clientX, clientY) {
      if (!active || pointerId !== pid) return;
      const rect = container?.getBoundingClientRect?.() ?? { left: 0, top: 0, width: 844, height: 390 };
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;
      const dx = localX - originX;
      const dy = localY - originY;
      const dist = Math.hypot(dx, dy);
      const rawMag = Math.min(1, dist / maxRadiusPx);
      if (rawMag <= deadZoneRatio) {
        axisX = 0;
        axisY = 0;
        magnitude = 0;
      } else {
        const rescaled = (rawMag - deadZoneRatio) / (1 - deadZoneRatio);
        axisX = Number(((dx / Math.max(1e-5, dist)) * rescaled).toFixed(4));
        axisY = Number(((dy / Math.max(1e-5, dist)) * rescaled).toFixed(4));
        magnitude = Number(rescaled.toFixed(4));
      }
      render();
      options.onChange?.(getState());
    },
    handlePointerEnd(pid) {
      if (pointerId !== pid) return;
      reset();
    },
    cancel: reset,
    getState,
    setCleanCoverHidden(hidden: boolean) {
      cleanCoverHidden = hidden;
      render();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      reset();
      ringEl?.parentNode?.removeChild(ringEl);
      ringEl = null;
      knobEl = null;
    },
  };
}
