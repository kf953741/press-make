/**
 * Universal high-craft visual direction tokens and original SVG path glyphs for PressMake games.
 * Designed for 0-image-call offline craft across any genre (3D, 2D, puzzle, fighting, racing, cozy).
 */

export type UiShapeMotif =
  | "chamfer"
  | "ink-seal"
  | "tactical-bracket"
  | "rounded-craft"
  | "editorial";

export type UiMaterialWashStyle =
  | "paper"
  | "brushed-metal"
  | "lacquer"
  | "canvas-grain"
  | "wash"
  | "none";

export type UiDirectionPresetId =
  | "arcade-fighting"
  | "oriental-ink"
  | "cyber-neon"
  | "cozy-craft"
  | "editorial-minimal"
  | "tactical-race";

export interface GameVisualDirection {
  readonly id: string;
  readonly surface: string;
  readonly surfaceElevated: string;
  readonly surfaceBorder: string;
  readonly ink: string;
  readonly inkMuted: string;
  readonly accent: string;
  readonly accentContrast: string;
  readonly secondaryAccent: string;
  readonly focus: string;
  readonly danger: string;
  readonly trail: string;
  readonly displayFont: string;
  readonly bodyFont: string;
  readonly shapeMotif: UiShapeMotif;
  readonly materialWash: UiMaterialWashStyle;
  readonly spacingScale: number;
  readonly reducedMotion?: boolean;
}

export type GameVisualDirectionInput = Partial<GameVisualDirection> & {
  readonly preset?: UiDirectionPresetId;
};

const SYSTEM_DISPLAY_SANS =
  '"Avenir Next", "DIN Alternate", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", system-ui, sans-serif';
const SYSTEM_DISPLAY_SERIF =
  '"Songti SC", "STSong", "Noto Serif CJK SC", "Georgia", serif';
const SYSTEM_BODY_SANS =
  '"SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif';
const SYSTEM_MONO =
  '"SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace';

export const VISUAL_DIRECTION_PRESETS: Readonly<Record<UiDirectionPresetId, GameVisualDirection>> = Object.freeze({
  "arcade-fighting": Object.freeze({
    id: "arcade-fighting",
    surface: "rgba(18, 20, 26, 0.88)",
    surfaceElevated: "rgba(31, 35, 44, 0.94)",
    surfaceBorder: "#c8a96e",
    ink: "#f6f2e8",
    inkMuted: "#c5beae",
    accent: "#d95d39",
    accentContrast: "#fff8f2",
    secondaryAccent: "#e4b363",
    focus: "#f5d061",
    danger: "#dc2626",
    trail: "#f3e3b3",
    displayFont: SYSTEM_DISPLAY_SANS,
    bodyFont: SYSTEM_BODY_SANS,
    shapeMotif: "chamfer",
    materialWash: "brushed-metal",
    spacingScale: 1,
  }),
  "oriental-ink": Object.freeze({
    id: "oriental-ink",
    surface: "rgba(244, 238, 224, 0.92)",
    surfaceElevated: "rgba(251, 247, 238, 0.96)",
    surfaceBorder: "#6b5a42",
    ink: "#1c1917",
    inkMuted: "#574e44",
    accent: "#b9382c",
    accentContrast: "#fdf8f4",
    secondaryAccent: "#2f7d6d",
    focus: "#9a3412",
    danger: "#991b1b",
    trail: "#e5c38b",
    displayFont: SYSTEM_DISPLAY_SERIF,
    bodyFont: SYSTEM_BODY_SANS,
    shapeMotif: "ink-seal",
    materialWash: "paper",
    spacingScale: 1,
  }),
  "cyber-neon": Object.freeze({
    id: "cyber-neon",
    surface: "rgba(10, 16, 24, 0.88)",
    surfaceElevated: "rgba(16, 27, 40, 0.94)",
    surfaceBorder: "#22d3ee",
    ink: "#ecfeff",
    inkMuted: "#94c5d1",
    accent: "#06b6d4",
    accentContrast: "#04131a",
    secondaryAccent: "#f59e0b",
    focus: "#67e8f9",
    danger: "#f43f5e",
    trail: "#fde68a",
    displayFont: SYSTEM_MONO,
    bodyFont: SYSTEM_BODY_SANS,
    shapeMotif: "tactical-bracket",
    materialWash: "lacquer",
    spacingScale: 1,
  }),
  "cozy-craft": Object.freeze({
    id: "cozy-craft",
    surface: "rgba(250, 244, 232, 0.92)",
    surfaceElevated: "rgba(255, 251, 244, 0.97)",
    surfaceBorder: "#a88b63",
    ink: "#2d241b",
    inkMuted: "#6c5b48",
    accent: "#c96a42",
    accentContrast: "#fffaf5",
    secondaryAccent: "#4d7c58",
    focus: "#b45309",
    danger: "#b91c1c",
    trail: "#f2cc8f",
    displayFont: SYSTEM_DISPLAY_SERIF,
    bodyFont: SYSTEM_BODY_SANS,
    shapeMotif: "rounded-craft",
    materialWash: "paper",
    spacingScale: 1,
  }),
  "editorial-minimal": Object.freeze({
    id: "editorial-minimal",
    surface: "rgba(247, 245, 240, 0.94)",
    surfaceElevated: "rgba(255, 254, 251, 0.98)",
    surfaceBorder: "#2b2a27",
    ink: "#171715",
    inkMuted: "#5e5c56",
    accent: "#1f2937",
    accentContrast: "#fafaf8",
    secondaryAccent: "#b45309",
    focus: "#0f766e",
    danger: "#b91c1c",
    trail: "#d6cfc2",
    displayFont: SYSTEM_DISPLAY_SERIF,
    bodyFont: SYSTEM_BODY_SANS,
    shapeMotif: "editorial",
    materialWash: "canvas-grain",
    spacingScale: 1,
  }),
  "tactical-race": Object.freeze({
    id: "tactical-race",
    surface: "rgba(15, 19, 24, 0.88)",
    surfaceElevated: "rgba(26, 32, 41, 0.94)",
    surfaceBorder: "#f59e0b",
    ink: "#f8fafc",
    inkMuted: "#b6c2d2",
    accent: "#ea580c",
    accentContrast: "#fff7ed",
    secondaryAccent: "#eab308",
    focus: "#fbbf24",
    danger: "#ef4444",
    trail: "#fed7aa",
    displayFont: SYSTEM_DISPLAY_SANS,
    bodyFont: SYSTEM_BODY_SANS,
    shapeMotif: "chamfer",
    materialWash: "brushed-metal",
    spacingScale: 1,
  }),
});

export function createVisualDirection(input: GameVisualDirectionInput = {}): GameVisualDirection {
  const base = VISUAL_DIRECTION_PRESETS[input.preset ?? "arcade-fighting"];
  return {
    ...base,
    ...input,
    id: input.id ?? input.preset ?? base.id,
    spacingScale: Math.max(0.75, Math.min(1.5, Number.isFinite(input.spacingScale) ? Number(input.spacingScale) : base.spacingScale)),
  };
}

/**
 * Computes safe-area CSS length combining browser `env()` and host-injected `--pm-safe-area-inset-*`
 * without double-counting, plus a minimum gutter (default 8px).
 */
export function safeAreaEdgeCss(
  edge: "top" | "right" | "bottom" | "left",
  gutterPx = 8,
): string {
  const gutter = Math.max(0, Math.round(gutterPx));
  return `calc(max(env(safe-area-inset-${edge}, 0px), var(--pm-safe-area-inset-${edge}, 0px)) + ${gutter}px)`;
}

export function getShapeClipPathCss(motif: UiShapeMotif): string {
  switch (motif) {
    case "chamfer":
      return "polygon(10px 0, 100% 0, 100% calc(100% - 10px), calc(100% - 10px) 100%, 0 100%, 0 10px)";
    case "tactical-bracket":
      return "polygon(8px 0, calc(100% - 8px) 0, 100% 8px, 100% calc(100% - 8px), calc(100% - 8px) 100%, 8px 100%, 0 calc(100% - 8px), 0 8px)";
    case "ink-seal":
      return "none";
    case "editorial":
      return "none";
    case "rounded-craft":
      return "none";
  }
}

export function getShapeRadiusCss(motif: UiShapeMotif): string {
  switch (motif) {
    case "chamfer":
      return "2px";
    case "tactical-bracket":
      return "2px";
    case "ink-seal":
      return "3px";
    case "editorial":
      return "4px";
    case "rounded-craft":
      return "12px";
  }
}

export function applyUiSurfaceTokens(el: HTMLElement, direction: GameVisualDirection): void {
  const style = el.style;
  style.setProperty("--pm-ui-surface", direction.surface);
  style.setProperty("--pm-ui-surface-elevated", direction.surfaceElevated);
  style.setProperty("--pm-ui-border", direction.surfaceBorder);
  style.setProperty("--pm-ui-ink", direction.ink);
  style.setProperty("--pm-ui-ink-muted", direction.inkMuted);
  style.setProperty("--pm-ui-accent", direction.accent);
  style.setProperty("--pm-ui-accent-contrast", direction.accentContrast);
  style.setProperty("--pm-ui-secondary", direction.secondaryAccent);
  style.setProperty("--pm-ui-focus", direction.focus);
  style.setProperty("--pm-ui-danger", direction.danger);
  style.setProperty("--pm-ui-trail", direction.trail);
  style.setProperty("--pm-ui-font-display", direction.displayFont);
  style.setProperty("--pm-ui-font-body", direction.bodyFont);
  style.setProperty("--pm-ui-clip", getShapeClipPathCss(direction.shapeMotif));
  style.setProperty("--pm-ui-radius", getShapeRadiusCss(direction.shapeMotif));
  style.setProperty("--pm-ui-spacing", `${Math.round(8 * direction.spacingScale)}px`);
  style.setProperty("--pm-ui-safe-top", safeAreaEdgeCss("top", 10));
  style.setProperty("--pm-ui-safe-right", safeAreaEdgeCss("right", 10));
  style.setProperty("--pm-ui-safe-bottom", safeAreaEdgeCss("bottom", 10));
  style.setProperty("--pm-ui-safe-left", safeAreaEdgeCss("left", 10));
  if (direction.reducedMotion) {
    el.setAttribute("data-pm-reduced-motion", "true");
  } else {
    el.removeAttribute("data-pm-reduced-motion");
  }
}

export type UiGlyphId =
  | "play"
  | "pause"
  | "replay"
  | "strike"
  | "slash"
  | "guard"
  | "special"
  | "evade"
  | "boost"
  | "steer";

/** Original minimal geometric SVG path definitions (24x24 viewBox, zero emoji dependencies). */
export const UI_GLYPH_PATHS: Readonly<Record<UiGlyphId, string>> = Object.freeze({
  play: "M7 5.5L19 12L7 18.5V5.5Z",
  pause: "M7 5H10.5V19H7V5ZM13.5 5H17V19H13.5V5Z",
  replay: "M12 5A7 7 0 1 1 5.6 14.9L7.4 14.1A5 5 0 1 0 12 7V10L7.5 6L12 2V5Z",
  strike: "M4 17L10 11L8 9L14 4L13 10L20 7L14 14L16 16L10 20L11 14L4 17Z",
  slash: "M4 19C8 14 13 8 20 4C16 10 12 15 6 20L4 19ZM13 13L18 18L16.5 19.5L11.5 14.5L13 13Z",
  guard: "M12 3L19 6V12.2C19 16.4 16 19.8 12 21C8 19.8 5 16.4 5 12.2V6L12 3ZM12 5.4L7.2 7.5V12.1C7.2 15.1 9.3 17.7 12 18.7C14.7 17.7 16.8 15.1 16.8 12.1V7.5L12 5.4Z",
  special: "M12 2L14.8 8.6L22 9.4L16.5 14.1L18.2 21.2L12 17.4L5.8 21.2L7.5 14.1L2 9.4L9.2 8.6L12 2Z",
  evade: "M15 6L9 12L15 18L16.6 16.4L12.2 12L16.6 7.6L15 6ZM9.5 6L3.5 12L9.5 18L11.1 16.4L6.7 12L11.1 7.6L9.5 6Z",
  boost: "M13 3L5 14H11.5L10.5 21L19 10H12.5L13 3Z",
  steer: "M12 4A8 8 0 1 0 12 20A8 8 0 1 0 12 4ZM12 6.2A5.8 5.8 0 0 1 17.6 11H14.2A2.4 2.4 0 0 0 9.8 11H6.4A5.8 5.8 0 0 1 12 6.2ZM11 14.1V17.7A5.8 5.8 0 0 1 6.5 13H9.7A2.4 2.4 0 0 0 11 14.1ZM13 17.7V14.1A2.4 2.4 0 0 0 14.3 13H17.5A5.8 5.8 0 0 1 13 17.7Z",
});

export function createUiGlyphSvg(
  doc: Document,
  glyph: UiGlyphId,
  sizePx = 18,
): SVGSVGElement | HTMLElement {
  const SVG_NS = "http://www.w3.org/2000/svg";
  if (typeof doc.createElementNS === "function") {
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", String(sizePx));
    svg.setAttribute("height", String(sizePx));
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.setAttribute("data-pm-glyph", glyph);
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", UI_GLYPH_PATHS[glyph]);
    path.setAttribute("fill", "currentColor");
    svg.appendChild(path);
    return svg;
  }
  const fallback = doc.createElement("span");
  fallback.setAttribute("aria-hidden", "true");
  fallback.setAttribute("data-pm-glyph", glyph);
  return fallback;
}
