import type { I18nKey, I18nParams, WorkbenchLocale } from "../i18n.js";

export interface RailHoverCardProject {
  projectId: string;
  name: string;
  engineId: string;
  updatedAt: string;
  isActive: boolean;
}

export interface RectLike {
  top: number;
  bottom: number;
  right: number;
  height: number;
}

export interface SizeLike {
  width: number;
  height: number;
}

export interface TitaniumTone {
  readonly index: number;
  readonly id: string;
}

const TITANIUM_TONES: readonly TitaniumTone[] = [
  { index: 0, id: "slate" },
  { index: 1, id: "pine" },
  { index: 2, id: "bronze" },
  { index: 3, id: "indigo" },
  { index: 4, id: "ocean" },
  { index: 5, id: "plum" },
];

export function hashRailSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/**
 * Deterministically maps a project name to one of 6 restrained, low-saturation
 * dark-titanium gradients (with matching light-mode satin palettes in CSS).
 */
export function resolveTitaniumTone(projName: string, engineId = ""): TitaniumTone {
  const seed = `${projName.trim().toLowerCase()}|${engineId}`;
  const idx = hashRailSeed(seed) % TITANIUM_TONES.length;
  return TITANIUM_TONES[idx] ?? TITANIUM_TONES[0]!;
}

export function formatRailMonogram(projName: string): string {
  const trimmed = projName.trim();
  if (!trimmed) return "PM";
  if (/[\u4e00-\u9fff]/.test(trimmed[0]!)) {
    return trimmed.slice(0, 1);
  }
  const words = trimmed
    .split(/[\s_\-·•/|]+/)
    .map((w) => w.replace(/[^A-Za-z0-9\u4e00-\u9fff]/g, ""))
    .filter(Boolean);
  if (words.length >= 2 && /^[A-Za-z0-9]+$/.test(words[0]!) && /^[A-Za-z0-9]+$/.test(words[1]!)) {
    return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
  }
  return (words[0] ?? trimmed).slice(0, 2).toUpperCase();
}

/**
 * Pure-DOM (zero innerHTML) dark-titanium monogram tile for truly blank projects
 * that have no saved cover yet. Clean single monogram without cluttered icon overlays.
 */
export function buildRailMonogramTile(projName: string, engineId: string): HTMLSpanElement {
  const tone = resolveTitaniumTone(projName, engineId);
  const tile = document.createElement("span");
  tile.className = "rail-proj-cover is-fallback pm-rail-titanium";
  tile.dataset.engine = engineId;
  tile.dataset.titaniumTone = tone.id;

  const initial = document.createElement("span");
  initial.className = "rail-proj-initial";
  initial.textContent = formatRailMonogram(projName);
  tile.appendChild(initial);
  return tile;
}

export function formatRailEngineBadge(engineId: string, locale: WorkbenchLocale): string {
  if (engineId === "three-3d") return locale === "en-US" ? "3D · Three.js" : "3D · Three.js";
  if (engineId === "godot-4") return "Godot 4";
  return locale === "en-US" ? "2D · Phaser" : "2D · Phaser";
}

export function formatRailUpdatedTime(
  updatedAt: string,
  locale: WorkbenchLocale,
  nowMs = Date.now(),
): string {
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) {
    return locale === "en-US" ? "Recently edited" : "最近编辑";
  }
  const diffSec = Math.max(0, Math.round((nowMs - ts) / 1000));
  if (diffSec < 60) return locale === "en-US" ? "Just now" : "刚刚编辑";
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    return locale === "en-US" ? `${mins}m ago` : `${mins} 分钟前`;
  }
  if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600);
    return locale === "en-US" ? `${hrs}h ago` : `${hrs} 小时前`;
  }
  const days = Math.floor(diffSec / 86400);
  if (days === 1) return locale === "en-US" ? "Yesterday" : "昨天";
  if (days < 30) return locale === "en-US" ? `${days}d ago` : `${days} 天前`;
  const d = new Date(ts);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function computeHoverCardPosition(
  anchorRect: RectLike,
  cardSize: SizeLike,
  viewport: SizeLike,
  options?: { gap?: number; margin?: number },
): { left: number; top: number } {
  const gap = options?.gap ?? 12;
  const margin = options?.margin ?? 8;
  const maxLeft = Math.max(margin, viewport.width - cardSize.width - margin);
  const left = Math.min(Math.max(margin, Math.round(anchorRect.right + gap)), Math.round(maxLeft));
  const anchorCenterY = anchorRect.top + anchorRect.height / 2;
  const rawTop = Math.round(anchorCenterY - cardSize.height / 2);
  const maxTop = Math.max(margin, viewport.height - cardSize.height - margin);
  const top = Math.min(Math.max(margin, rawTop), Math.round(maxTop));
  return { left, top };
}

export interface RailHoverCardOptions {
  host?: HTMLElement | null;
  scrollContainer?: HTMLElement | null;
  getLocale?: () => WorkbenchLocale;
  t?: (key: I18nKey, params?: I18nParams) => string;
}

export interface RailHoverCardController {
  attach(button: HTMLButtonElement, project: RailHoverCardProject): void;
  show(anchor: HTMLElement, project: RailHoverCardProject): void;
  hide(): void;
  destroy(): void;
}

export function createRailHoverCardController(
  options: RailHoverCardOptions = {},
): RailHoverCardController {
  let cardEl: HTMLDivElement | null = null;
  let titleEl: HTMLSpanElement | null = null;
  let activePillEl: HTMLSpanElement | null = null;
  let engineEl: HTMLSpanElement | null = null;
  let timeEl: HTMLSpanElement | null = null;
  let currentAnchor: HTMLElement | null = null;
  let globalListenersBound = false;

  const getLocale = (): WorkbenchLocale => options.getLocale?.() ?? "zh-CN";

  const ensureCard = (): HTMLDivElement | null => {
    if (cardEl && cardEl.isConnected) return cardEl;
    if (typeof document === "undefined") return null;
    const host = options.host ?? document.getElementById("appWindow") ?? document.body;
    if (!host) return null;

    const existing = document.getElementById("pm-rail-hover-card");
    if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing);
    }

    const card = document.createElement("div");
    card.id = "pm-rail-hover-card";
    card.className = "pm-rail-hover-card";
    card.setAttribute("role", "tooltip");
    card.setAttribute("aria-hidden", "true");

    const head = document.createElement("div");
    head.className = "pm-rail-hover-head";

    const title = document.createElement("span");
    title.className = "pm-rail-hover-title";

    const activePill = document.createElement("span");
    activePill.className = "pm-rail-hover-active hidden";

    head.append(title, activePill);

    const meta = document.createElement("div");
    meta.className = "pm-rail-hover-meta";

    const engine = document.createElement("span");
    engine.className = "pm-rail-hover-engine";

    const sep = document.createElement("span");
    sep.className = "pm-rail-hover-sep";
    sep.setAttribute("aria-hidden", "true");
    sep.textContent = "·";

    const time = document.createElement("span");
    time.className = "pm-rail-hover-time";

    meta.append(engine, sep, time);
    card.append(head, meta);
    host.appendChild(card);

    cardEl = card;
    titleEl = title;
    activePillEl = activePill;
    engineEl = engine;
    timeEl = time;

    if (!globalListenersBound && typeof window !== "undefined") {
      globalListenersBound = true;
      window.addEventListener("resize", handleDismiss);
      window.addEventListener("blur", handleDismiss);
      window.addEventListener("keydown", handleKeyDown);
      options.scrollContainer?.addEventListener("scroll", handleDismiss, { passive: true });
    }
    return card;
  };

  const handleDismiss = (): void => {
    hide();
  };

  const handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      hide();
    }
  };

  const show = (anchor: HTMLElement, project: RailHoverCardProject): void => {
    const anchorRect = anchor.getBoundingClientRect();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const clip = options.scrollContainer?.getBoundingClientRect();
    if (!anchorRect.width || !anchorRect.height || anchorRect.bottom <= Math.max(0, clip?.top ?? 0) ||
        anchorRect.top >= Math.min(viewport.height, clip?.bottom ?? viewport.height) ||
        anchorRect.right <= 0 || anchorRect.left >= viewport.width || (clip && clip.width <= 0)) {
      hide();
      return;
    }
    const card = ensureCard();
    if (!card || !titleEl || !activePillEl || !engineEl || !timeEl) return;
    currentAnchor = anchor;

    const locale = getLocale();
    titleEl.textContent = project.name;
    const activeLabel = options.t
      ? options.t("rail.hoverActive")
      : locale === "en-US"
        ? "Active"
        : "当前";
    activePillEl.textContent = activeLabel;
    activePillEl.classList.toggle("hidden", !project.isActive);

    engineEl.textContent = formatRailEngineBadge(project.engineId, locale);
    timeEl.textContent = formatRailUpdatedTime(project.updatedAt, locale);

    card.dataset.projectId = project.projectId;
    card.dataset.engine = project.engineId;

    const pos = computeHoverCardPosition(anchorRect, {
      width: card.offsetWidth || 196,
      height: card.offsetHeight || 56,
    }, viewport);

    card.style.left = `${pos.left}px`;
    card.style.top = `${pos.top}px`;
    card.classList.add("is-visible");
    card.setAttribute("aria-hidden", "false");
  };

  const hide = (): void => {
    currentAnchor = null;
    if (!cardEl) return;
    cardEl.classList.remove("is-visible");
    cardEl.setAttribute("aria-hidden", "true");
  };

  const attach = (button: HTMLButtonElement, project: RailHoverCardProject): void => {
    button.addEventListener("mouseenter", () => show(button, project));
    button.addEventListener("mouseleave", () => {
      if (currentAnchor === button) hide();
    });
    button.addEventListener("focus", () => show(button, project));
    button.addEventListener("blur", () => {
      if (currentAnchor === button) hide();
    });
    button.addEventListener("click", () => hide());
  };

  const destroy = (): void => {
    hide();
    if (globalListenersBound && typeof window !== "undefined") {
      globalListenersBound = false;
      window.removeEventListener("resize", handleDismiss);
      window.removeEventListener("blur", handleDismiss);
      window.removeEventListener("keydown", handleKeyDown);
      options.scrollContainer?.removeEventListener("scroll", handleDismiss);
    }
    if (cardEl && cardEl.parentNode) {
      cardEl.parentNode.removeChild(cardEl);
    }
    cardEl = null;
    titleEl = null;
    activePillEl = null;
    engineEl = null;
    timeEl = null;
  };

  return { attach, show, hide, destroy };
}
