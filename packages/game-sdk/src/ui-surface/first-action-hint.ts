import { createUiGlyphSvg, type UiGlyphId } from "./tokens.js";

export type FirstActionHintMotion =
  | "tap"
  | "hold"
  | "swipe-right"
  | "swipe-left"
  | "swipe-up"
  | "drag";

export interface FirstActionHintCue {
  readonly id: string;
  readonly actionId: string;
  readonly label: string;
  readonly motion: FirstActionHintMotion;
  readonly glyph?: UiGlyphId;
  /** Normalized viewport anchor `(0..1, 0..1)` placed right beside the real touch region. */
  readonly anchorX?: number;
  readonly anchorY?: number;
}

export interface FirstActionHintOptions {
  readonly container?: HTMLElement | null;
  readonly cues: readonly FirstActionHintCue[];
  /** Visible duration for each hint pass in ms. Default 2000ms. */
  readonly durationMs?: number;
  /** Re-show current cue after this many ms of idle or mistake threshold. Default 6000ms. */
  readonly idleTriggerMs?: number;
  /** Force reduced-motion static cue rendering (also auto-detects `prefers-reduced-motion`). */
  readonly reducedMotion?: boolean;
}

export interface FirstActionHintState {
  readonly visible: boolean;
  readonly activeCue: FirstActionHintCue | null;
  readonly reducedMotion: boolean;
  readonly elapsedMs: number;
  readonly remainingMs: number;
  readonly confirmedActions: readonly string[];
  readonly replayCount: number;
}

export interface FirstActionHintController {
  show(cueId?: string): void;
  /** Immediately fades the active cue when the matching gameplay action is confirmed. */
  confirmAction(actionId: string): boolean;
  /** Re-triggers a contextual cue after player idle time or repeated mistakes. */
  notifyIdleOrMistake(cueId?: string): void;
  /** Replays onboarding hints on demand (e.g., from the Pause menu). */
  replayFromPause(): void;
  /** Deterministic fixed-tick advance for animation/timeout verification. */
  step(dtMs: number): FirstActionHintState;
  getState(): FirstActionHintState;
  setCleanCoverHidden(hidden: boolean): void;
  dispose(): void;
}

function detectPrefersReducedMotion(): boolean {
  try {
    return Boolean(
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
  } catch {
    return false;
  }
}

function buildHintPathSvg(doc: Document, motion: FirstActionHintMotion): SVGSVGElement | HTMLElement {
  const SVG_NS = "http://www.w3.org/2000/svg";
  if (typeof doc.createElementNS !== "function") {
    const span = doc.createElement("span");
    span.setAttribute("data-pm-hint-motion", motion);
    return span;
  }
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 64 40");
  svg.setAttribute("width", "48");
  svg.setAttribute("height", "30");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("data-pm-hint-motion", motion);

  const circle = doc.createElementNS(SVG_NS, "circle");
  circle.setAttribute("r", "7");
  circle.setAttribute("fill", "currentColor");
  circle.setAttribute("fill-opacity", "0.28");
  circle.setAttribute("stroke", "currentColor");
  circle.setAttribute("stroke-width", "2");

  const stroke = doc.createElementNS(SVG_NS, "path");
  stroke.setAttribute("fill", "none");
  stroke.setAttribute("stroke", "currentColor");
  stroke.setAttribute("stroke-width", "2.4");
  stroke.setAttribute("stroke-linecap", "round");
  stroke.setAttribute("stroke-linejoin", "round");

  switch (motion) {
    case "tap":
      circle.setAttribute("cx", "32");
      circle.setAttribute("cy", "20");
      stroke.setAttribute("d", "M20 20A12 12 0 1 1 44 20");
      break;
    case "hold":
      circle.setAttribute("cx", "32");
      circle.setAttribute("cy", "20");
      stroke.setAttribute("d", "M18 20A14 14 0 1 1 46 20A14 14 0 1 1 18 20");
      break;
    case "swipe-right":
      circle.setAttribute("cx", "16");
      circle.setAttribute("cy", "20");
      stroke.setAttribute("d", "M24 20H50M44 13L51 20L44 27");
      break;
    case "swipe-left":
      circle.setAttribute("cx", "48");
      circle.setAttribute("cy", "20");
      stroke.setAttribute("d", "M40 20H14M20 13L13 20L20 27");
      break;
    case "swipe-up":
      circle.setAttribute("cx", "32");
      circle.setAttribute("cy", "31");
      stroke.setAttribute("d", "M32 23V7M25 13L32 6L39 13");
      break;
    case "drag":
      circle.setAttribute("cx", "20");
      circle.setAttribute("cy", "20");
      stroke.setAttribute("d", "M28 20C34 12 40 28 50 20M45 15L51 20L45 25");
      break;
  }

  svg.appendChild(stroke);
  svg.appendChild(circle);
  return svg;
}

/**
 * 2-Second Diegetic First-Action Hint controller:
 * Shows a ghost-thumb path + 2-3 localized words right beside the touch region,
 * hides after 2s or on the first confirmed matching action,
 * re-triggers on idle/mistakes, replays from pause, and renders statically under reduced motion.
 */
export function createFirstActionHint(options: FirstActionHintOptions): FirstActionHintController {
  const cues = [...options.cues];
  const durationMs = Math.max(400, Math.min(3000, Math.round(options.durationMs ?? 2000)));
  const idleTriggerMs = Math.max(1000, Math.round(options.idleTriggerMs ?? 6000));
  const reducedMotion = options.reducedMotion ?? options.container?.ownerDocument.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? detectPrefersReducedMotion();

  let activeCue: FirstActionHintCue | null = null;
  let visible = false;
  let elapsedMs = 0;
  let idleAccumMs = 0;
  let replayCount = 0;
  let cleanCoverHidden = false;
  let disposed = false;
  const confirmed = new Set<string>();

  let rootEl: HTMLElement | null = null;
  let labelEl: HTMLElement | null = null;
  let graphicSlotEl: HTMLElement | null = null;
  let renderedCue: FirstActionHintCue | null = null;
  let animation: Animation | undefined;

  const container = options.container ?? null;
  if (container && container.ownerDocument) {
    const doc = container.ownerDocument;
    rootEl = doc.createElement("div");
    rootEl.className = "pm-first-action-hint";
    rootEl.setAttribute("data-pm-decorative", "true");
    rootEl.setAttribute("data-pm-first-action-hint", "true");
    rootEl.setAttribute("aria-live", "polite");
    rootEl.setAttribute("data-reduced-motion", reducedMotion ? "true" : "false");
    rootEl.style.position = "absolute";
    rootEl.style.pointerEvents = "none";
    rootEl.style.zIndex = "32";
    rootEl.style.display = "none";
    rootEl.style.alignItems = "center";
    rootEl.style.gap = "8px";
    rootEl.style.padding = "8px 14px";
    rootEl.style.borderRadius = "6px";
    rootEl.style.background = "var(--pm-ui-surface, rgba(18, 20, 26, 0.86))";
    rootEl.style.border = "1px solid var(--pm-ui-border, #c8a96e)";
    rootEl.style.color = "var(--pm-ui-ink, #f6f2e8)";
    rootEl.style.fontFamily = "var(--pm-ui-font-body, system-ui, sans-serif)";
    rootEl.style.fontSize = "16px";
    rootEl.style.fontWeight = "600";
    rootEl.style.lineHeight = "1.2";
    rootEl.style.transform = "translate(-50%, -50%)";
    rootEl.style.transition = reducedMotion ? "none" : "opacity 160ms ease";

    graphicSlotEl = doc.createElement("span");
    graphicSlotEl.style.display = "inline-flex";
    graphicSlotEl.style.alignItems = "center";

    labelEl = doc.createElement("span");
    rootEl.appendChild(graphicSlotEl);
    rootEl.appendChild(labelEl);
    container.appendChild(rootEl);
  }

  const renderDom = () => {
    if (!rootEl || !labelEl || !graphicSlotEl) return;
    const shouldShow = visible && !cleanCoverHidden && activeCue !== null;
    rootEl.style.display = shouldShow ? "inline-flex" : "none";
    rootEl.style.opacity = shouldShow ? "1" : "0";
    rootEl.setAttribute("data-visible", shouldShow ? "true" : "false");
    if (!shouldShow) {
      animation?.cancel();
      renderedCue = null;
      return;
    }
    if (!activeCue || renderedCue === activeCue) return;
    renderedCue = activeCue;

    rootEl.setAttribute("data-cue-id", activeCue.id);
    rootEl.setAttribute("data-action-id", activeCue.actionId);
    const ax = Math.max(0.14, Math.min(0.86, activeCue.anchorX ?? 0.5));
    const ay = Math.max(0.18, Math.min(0.86, activeCue.anchorY ?? 0.76));
    rootEl.style.left = `${Math.round(ax * 100)}%`;
    rootEl.style.top = `${Math.round(ay * 100)}%`;
    labelEl.textContent = activeCue.label;

    while (graphicSlotEl.firstChild) graphicSlotEl.removeChild(graphicSlotEl.firstChild);
    const doc = rootEl.ownerDocument;
    if (activeCue.glyph) {
      graphicSlotEl.appendChild(createUiGlyphSvg(doc, activeCue.glyph, 18));
    }
    const graphic = buildHintPathSvg(doc, activeCue.motion);
    graphicSlotEl.appendChild(graphic);
    if (!reducedMotion) {
      const vector = { "swipe-right": "26px, 0", "swipe-left": "-26px, 0", "swipe-up": "0, -16px", drag: "20px, -4px" };
      const travel = activeCue.motion in vector ? vector[activeCue.motion as keyof typeof vector] : null;
      animation?.cancel();
      animation = graphic.querySelector("circle")?.animate?.(
        travel ? [{ transform: "translate(0, 0)" }, { transform: `translate(${travel})` }]
          : [{ opacity: 0.3 }, { opacity: 1 }, { opacity: 0.3 }],
        { duration: 620, iterations: Infinity, direction: travel ? "alternate" : "normal", easing: "ease-in-out" },
      );
    }
  };

  const showCue = (cue: FirstActionHintCue | undefined) => {
    if (disposed || !cue) return;
    activeCue = cue;
    renderedCue = null;
    visible = true;
    elapsedMs = 0;
    idleAccumMs = 0;
    renderDom();
  };

  return {
    show(cueId?: string) {
      if (disposed || cues.length === 0) return;
      const target = cueId
        ? cues.find((c) => c.id === cueId || c.actionId === cueId)
        : cues.find((c) => !confirmed.has(c.actionId)) ?? cues[0];
      showCue(target);
    },
    confirmAction(actionId: string): boolean {
      if (disposed) return false;
      if (cues.some((cue) => cue.actionId === actionId)) confirmed.add(actionId);
      idleAccumMs = 0;
      if (visible && activeCue && activeCue.actionId === actionId) {
        visible = false;
        renderDom();
        return true;
      }
      return false;
    },
    notifyIdleOrMistake(cueId?: string) {
      if (disposed || cues.length === 0) return;
      const target = cueId
        ? cues.find((c) => c.id === cueId || c.actionId === cueId)
        : cues.find((c) => !confirmed.has(c.actionId)) ?? activeCue ?? cues[0];
      showCue(target);
    },
    replayFromPause() {
      if (disposed || cues.length === 0) return;
      replayCount += 1;
      confirmed.clear();
      showCue(cues[0]);
    },
    step(dtMs: number): FirstActionHintState {
      const dt = Math.max(0, Number.isFinite(dtMs) ? dtMs : 0);
      if (!disposed) {
        if (visible && activeCue) {
          elapsedMs += dt;
          if (elapsedMs >= durationMs) {
            visible = false;
            renderDom();
          }
        } else if (cues.some((cue) => !confirmed.has(cue.actionId))) {
          idleAccumMs += dt;
          if (idleAccumMs >= idleTriggerMs) {
            const nextUnconfirmed = cues.find((c) => !confirmed.has(c.actionId));
            if (nextUnconfirmed) showCue(nextUnconfirmed);
          }
        }
      }
      return this.getState();
    },
    getState(): FirstActionHintState {
      return {
        visible: visible && !cleanCoverHidden,
        activeCue,
        reducedMotion,
        elapsedMs,
        remainingMs: visible ? Math.max(0, durationMs - elapsedMs) : 0,
        confirmedActions: [...confirmed],
        replayCount,
      };
    },
    setCleanCoverHidden(hidden: boolean) {
      cleanCoverHidden = hidden;
      renderDom();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      animation?.cancel();
      visible = false;
      activeCue = null;
      rootEl?.parentNode?.removeChild(rootEl);
      rootEl = null;
      labelEl = null;
      graphicSlotEl = null;
    },
  };
}
