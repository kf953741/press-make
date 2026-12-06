/**
 * Wave 1B Apple Craft — Stage Control Bar & Popover Anchoring Helpers
 * Keeps frosted stage controls crisp, non-overlapping, and safe at 960px+.
 */

export interface AnchorRectLike {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

export interface ViewportSizeLike {
  readonly width: number;
  readonly height: number;
}

export interface PopoverSizeLike {
  readonly width: number;
  readonly height: number;
}

export interface StageMorePopoverLayout {
  readonly top: number;
  readonly right: number;
  readonly placement: "above" | "below";
}

export type StageHudDensity = "regular" | "compact";

export const STAGE_HUD_COMPACT_BREAKPOINT_PX = 660;

export function resolveStageHudDensity(stageWidthPx: number): StageHudDensity {
  if (!Number.isFinite(stageWidthPx) || stageWidthPx <= 0) return "regular";
  return stageWidthPx <= STAGE_HUD_COMPACT_BREAKPOINT_PX ? "compact" : "regular";
}

/**
 * Computes viewport-clamped anchor coordinates for `#stage-more-popover` relative
 * to `#btn-stage-more`, preferring upward placement when anchored in the bottom HUD.
 */
export function computeStageMorePopoverLayout(
  anchor: AnchorRectLike,
  popover: PopoverSizeLike,
  viewport: ViewportSizeLike,
  margin = 10,
  gap = 8,
): StageMorePopoverLayout {
  const safeMargin = Math.max(4, margin);
  const safeGap = Math.max(4, gap);
  const maxRight = Math.max(safeMargin, viewport.width - popover.width - safeMargin);
  const desiredRight = Math.max(safeMargin, viewport.width - anchor.right);
  const right = Math.min(desiredRight, maxRight);

  const spaceBelow = viewport.height - anchor.bottom - safeMargin;
  const spaceAbove = anchor.top - safeMargin;
  const above = popover.height + safeGap > spaceBelow && spaceAbove >= spaceBelow;
  const desiredTop = above ? anchor.top - popover.height - safeGap : anchor.bottom + safeGap;
  const maxTop = Math.max(safeMargin, viewport.height - popover.height - safeMargin);
  return {
    top: Math.min(Math.max(safeMargin, Math.round(desiredTop)), Math.floor(maxTop)),
    right: Math.floor(right),
    placement: above ? "above" : "below",
  };
}
