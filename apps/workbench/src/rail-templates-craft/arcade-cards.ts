import type { WorkbenchLocale } from "../i18n.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export function clearElementChildren(el: HTMLElement | null | undefined): void {
  if (!el) return;
  if (typeof el.replaceChildren === "function") {
    el.replaceChildren();
    return;
  }
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

export function createSvgIcon(
  width: number,
  height: number,
  viewBox: string,
  paths: readonly string[],
  strokeWidth = "1.8",
): HTMLElement | SVGSVGElement {
  if (typeof document !== "undefined" && typeof document.createElementNS === "function") {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
    svg.setAttribute("viewBox", viewBox);
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", strokeWidth);
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    for (const d of paths) {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", d);
      svg.appendChild(p);
    }
    return svg;
  }
  const fallback = document.createElement("span");
  fallback.setAttribute("aria-hidden", "true");
  fallback.textContent = "+";
  return fallback;
}

export function createSelectedCheckBadge(): HTMLSpanElement {
  const badge = document.createElement("span");
  badge.className = "pm-arcade-selected-check";
  badge.setAttribute("aria-hidden", "true");
  if (typeof document !== "undefined" && typeof document.createElementNS === "function") {
    badge.appendChild(createSvgIcon(12, 12, "0 0 16 16", ["M3.5 8.4L6.6 11.5L12.6 5.2"], "2.1"));
  } else {
    badge.textContent = "✓";
  }
  return badge;
}

export interface BlankStartCardOptions {
  locale?: WorkbenchLocale;
  disabled?: boolean;
  onClick: () => void;
}

/**
 * Pure-DOM (zero innerHTML) Apple Arcade borderless 16:9 "Start from Blank" entry card.
 * Intentionally omits `.template-card` / `.welcome-quick-card` / `[data-skeleton-id]`
 * so template counts in existing Playwright tests remain exact.
 */
export function createBlankStartCard(options: BlankStartCardOptions): HTMLButtonElement {
  const locale = options.locale ?? "zh-CN";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "pm-arcade-blank-card";
  btn.dataset.action = "start-blank";
  btn.disabled = Boolean(options.disabled);
  btn.setAttribute("data-i18n-aria-label", "tpl.blankCardAria");
  btn.setAttribute(
    "aria-label",
    locale === "en-US" ? "Start a new game from a blank canvas" : "从空白画布开始新游戏",
  );

  const art = document.createElement("div");
  art.className = "pm-arcade-blank-art";

  const plus = document.createElement("span");
  plus.className = "pm-arcade-blank-plus";
  plus.appendChild(createSvgIcon(16, 16, "0 0 16 16", ["M8 3.2v9.6", "M3.2 8h9.6"], "1.7"));
  art.appendChild(plus);

  const meta = document.createElement("div");
  meta.className = "pm-arcade-meta";

  const row1 = document.createElement("div");
  row1.className = "pm-arcade-meta-row1";
  const title = document.createElement("strong");
  title.className = "pm-arcade-title";
  title.setAttribute("data-i18n", "tpl.blankCardTitle");
  title.textContent = locale === "en-US" ? "Start from Blank" : "从空白开始";
  row1.appendChild(title);

  const row2 = document.createElement("div");
  row2.className = "pm-arcade-meta-row2";
  const sub = document.createElement("span");
  sub.setAttribute("data-i18n", "tpl.blankCardSub");
  sub.textContent = locale === "en-US" ? "Create from a prompt" : "用一句话从零创作";
  row2.appendChild(sub);

  meta.append(row1, row2);
  btn.append(art, meta);
  btn.addEventListener("click", () => options.onClick());
  return btn;
}
