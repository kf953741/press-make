import * as THREE from "three";
import {
  CLEAN_COVER_HUD_ATTRIBUTE,
  hideCleanCoverElement,
  registerCleanCoverToggleHandler,
} from "./clean-cover-bridge.js";
import type { CombatFeedbackTier, CombatFloatingFeedbackItem } from "./combat-juice.js";

export type WorldHudVec3Like =
  | readonly [number, number, number]
  | { readonly x: number; readonly y: number; readonly z: number };

export type WorldHudFaction = "hero" | "ally" | "enemy" | "neutral" | "boss";

export type WorldHudTagTone = "info" | "warning" | "danger" | "buff" | "gold";

export interface WorldHudStatusTag {
  readonly text: string;
  readonly tone?: WorldHudTagTone;
}

export interface WorldHealthBarState {
  readonly position: WorldHudVec3Like;
  readonly yOffset?: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly shield?: number;
  readonly faction?: WorldHudFaction;
  readonly color?: string;
  readonly shieldColor?: string;
  readonly level?: number | string;
  readonly name?: string;
  readonly statusTags?: readonly (string | WorldHudStatusTag)[];
  /** HP per segment tick mark (e.g. 250 or 500). Ignored when `segments` is explicitly provided. */
  readonly segmentStep?: number;
  /** Explicit number of health bar segments (clamped 1..20). */
  readonly segments?: number;
  readonly widthPx?: number;
  readonly heightPx?: number;
  readonly visible?: boolean;
}

export interface WorldHealthBarEntry extends WorldHealthBarState {
  readonly id: string;
}

export interface WorldFloatingTextOptions {
  readonly text: string;
  readonly position: WorldHudVec3Like;
  readonly color?: string;
  readonly tier?: CombatFeedbackTier;
  readonly critical?: boolean;
  readonly durationSec?: number;
  readonly riseY?: number;
}

export interface WorldHudOverlayOptions {
  readonly maxHealthBars?: number;
  readonly maxFloatingItems?: number;
  readonly edgePaddingX?: number;
  readonly edgePaddingY?: number;
  /** Pixels outside viewport bounds before an element is culled (default 48). */
  readonly offscreenMargin?: number;
  /** Clamp visible on-screen badges inside safe viewport padding (default true). */
  readonly clampToViewport?: boolean;
  readonly zIndex?: number;
  readonly getViewportSize?: () => { readonly width: number; readonly height: number };
}

export interface WorldHudUpdateOptions {
  readonly healthBars?: readonly WorldHealthBarEntry[];
  readonly floatingFeedback?: readonly CombatFloatingFeedbackItem[];
  readonly dt?: number;
}

export interface WorldHudOverlayStats {
  readonly registeredHealthBars: number;
  readonly visibleHealthBars: number;
  readonly visibleFloatingItems: number;
  readonly cleanCoverHidden: boolean;
}

export interface WorldHudOverlayHandle {
  readonly root: HTMLDivElement | null;
  setHealthBar(id: string, state: WorldHealthBarState | null): void;
  removeHealthBar(id: string): void;
  syncHealthBars(entries: readonly WorldHealthBarEntry[]): void;
  syncFloatingFeedback(items: readonly CombatFloatingFeedbackItem[]): void;
  spawnFloatingText(options: WorldFloatingTextOptions): void;
  update(options?: WorldHudUpdateOptions): void;
  setCleanCoverHidden(hidden: boolean): void;
  isCleanCoverHidden(): boolean;
  clear(): void;
  getStats(): WorldHudOverlayStats;
  dispose(): void;
}

const STYLE_ELEMENT_ID = "pm-world-hud-overlay-styles";
const mountedOverlayStyles = new WeakMap<Document, { count: number; style: HTMLStyleElement }>();

const FACTION_COLORS: Readonly<Record<WorldHudFaction, string>> = {
  hero: "#22c55e",
  ally: "#38bdf8",
  enemy: "#ef4444",
  neutral: "#f59e0b",
  boss: "#f97316",
};

const TAG_TONE_COLORS: Readonly<Record<WorldHudTagTone, { readonly bg: string; readonly fg: string; readonly border: string }>> = {
  info: { bg: "rgba(15, 23, 42, 0.86)", fg: "#bae6fd", border: "rgba(56, 189, 248, 0.6)" },
  warning: { bg: "rgba(69, 26, 3, 0.9)", fg: "#fde68a", border: "rgba(245, 158, 11, 0.72)" },
  danger: { bg: "rgba(69, 10, 10, 0.9)", fg: "#fecaca", border: "rgba(239, 68, 68, 0.75)" },
  buff: { bg: "rgba(6, 78, 59, 0.88)", fg: "#a7f3d0", border: "rgba(52, 211, 153, 0.7)" },
  gold: { bg: "rgba(66, 32, 6, 0.9)", fg: "#fef08a", border: "rgba(250, 204, 21, 0.8)" },
};

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function readWorldPos(pos: WorldHudVec3Like, out: THREE.Vector3): THREE.Vector3 {
  if (Array.isArray(pos)) {
    return out.set(finiteOr(pos[0], 0), finiteOr(pos[1], 0), finiteOr(pos[2], 0));
  }
  const obj = pos as { readonly x: number; readonly y: number; readonly z: number };
  return out.set(finiteOr(obj.x, 0), finiteOr(obj.y, 0), finiteOr(obj.z, 0));
}

function hexNumberToCss(hex: number): string {
  const safe = Number.isFinite(hex) ? (Math.floor(hex) & 0xffffff) : 0xffffff;
  return `#${safe.toString(16).padStart(6, "0")}`;
}

function mountOverlayStyles(doc: Document): () => void {
  const existing = mountedOverlayStyles.get(doc);
  if (existing) {
    existing.count += 1;
    return () => {
      existing.count -= 1;
      if (existing.count <= 0) {
        existing.style.parentNode?.removeChild(existing.style);
        mountedOverlayStyles.delete(doc);
      }
    };
  }
  const style = doc.createElement("style");
  style.id = STYLE_ELEMENT_ID;
  style.textContent = [
    ".pm-world-hud-overlay{position:absolute;inset:0;pointer-events:none;overflow:hidden;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;user-select:none;}",
    ".pm-whud-bar{position:absolute;left:0;top:0;display:flex;flex-direction:column;align-items:center;gap:2px;will-change:transform;}",
    ".pm-whud-tags{display:flex;flex-wrap:nowrap;gap:3px;justify-content:center;align-items:center;}",
    ".pm-whud-tag{padding:1px 5px;border-radius:999px;font-size:10px;font-weight:700;line-height:1.25;letter-spacing:.02em;white-space:nowrap;border:1px solid transparent;box-shadow:0 1px 3px rgba(0,0,0,.55);}",
    ".pm-whud-name{font-size:10px;font-weight:700;line-height:1.1;color:#f8fafc;text-shadow:0 1px 3px rgba(0,0,0,.95);white-space:nowrap;}",
    ".pm-whud-row{display:flex;align-items:center;gap:3px;}",
    ".pm-whud-level{min-width:18px;padding:0 4px;border-radius:4px;background:rgba(15,23,42,.92);border:1px solid rgba(250,204,21,.65);color:#fde047;font-size:10px;font-weight:800;line-height:14px;text-align:center;box-shadow:0 1px 3px rgba(0,0,0,.6);}",
    ".pm-whud-track{position:relative;border-radius:4px;background:rgba(8,13,24,.88);border:1px solid rgba(255,255,255,.26);overflow:hidden;box-shadow:0 2px 5px rgba(0,0,0,.65);}",
    ".pm-whud-hp{position:absolute;left:0;top:0;bottom:0;border-radius:3px;}",
    ".pm-whud-shield{position:absolute;top:0;bottom:0;border-radius:2px;opacity:.92;}",
    ".pm-whud-ticks{position:absolute;inset:0;pointer-events:none;}",
    ".pm-whud-float{position:absolute;left:0;top:0;font-weight:800;line-height:1;white-space:nowrap;will-change:transform,opacity;text-shadow:0 2px 4px rgba(0,0,0,.92),0 0 2px rgba(0,0,0,.95);letter-spacing:.01em;}",
  ].join("");
  if (doc.head && typeof doc.head.appendChild === "function") {
    doc.head.appendChild(style);
  }
  const entry = { count: 1, style };
  mountedOverlayStyles.set(doc, entry);
  return () => {
    entry.count -= 1;
    if (entry.count <= 0) {
      entry.style.parentNode?.removeChild(entry.style);
      mountedOverlayStyles.delete(doc);
    }
  };
}

interface HealthBarDomNode {
  readonly root: HTMLDivElement;
  readonly tagsRow: HTMLDivElement;
  readonly tagNodes: HTMLSpanElement[];
  readonly nameEl: HTMLDivElement;
  readonly rowEl: HTMLDivElement;
  readonly levelEl: HTMLSpanElement;
  readonly trackEl: HTMLDivElement;
  readonly hpFillEl: HTMLDivElement;
  readonly shieldFillEl: HTMLDivElement;
  readonly ticksEl: HTMLDivElement;
  visible: boolean;
  lastName: string;
  lastLevel: string;
  lastTagKey: string;
  lastSegmentKey: string;
  lastWidthPx: number;
  lastHeightPx: number;
  lastColor: string;
  lastShieldColor: string;
}

interface HealthBarRecord {
  id: string;
  state: WorldHealthBarState;
  dom: HealthBarDomNode | null;
}

interface ManualFloatingEntry {
  active: boolean;
  text: string;
  pos: [number, number, number];
  color: string;
  tier: CombatFeedbackTier;
  critical: boolean;
  ageSec: number;
  durationSec: number;
  riseY: number;
}

interface ProjectedPoint {
  readonly visible: boolean;
  readonly x: number;
  readonly y: number;
}

/**
 * Pure safe-DOM (zero `innerHTML`) 3D-to-2D world-space HUD overlay:
 * - Segmented overhead healthbars + shield overlay + faction colors + level & status tags
 * - Frustum-back culling & viewport-edge safe clamping
 * - Direct one-line consumption of `combatJuice.getActiveFloatingFeedback()`
 * - Automatic linkage with `createOriginalThreeGame` `pressmake:capture-clean-cover`
 */
export function createWorldHudOverlay(
  container: HTMLElement | null,
  camera: THREE.Camera,
  options: WorldHudOverlayOptions = {},
): WorldHudOverlayHandle {
  const maxHealthBars = clamp(Math.floor(finiteOr(options.maxHealthBars, 32)), 1, 128);
  const maxFloatingItems = clamp(Math.floor(finiteOr(options.maxFloatingItems, 40)), 1, 128);
  const edgePaddingX = Math.max(0, finiteOr(options.edgePaddingX, 44));
  const edgePaddingY = Math.max(0, finiteOr(options.edgePaddingY, 26));
  const offscreenMargin = Math.max(0, finiteOr(options.offscreenMargin, 48));
  const clampToViewport = options.clampToViewport ?? true;
  const zIndex = Math.floor(finiteOr(options.zIndex, 12));

  const doc = container?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  const cleanups: Array<() => void> = [];
  let root: HTMLDivElement | null = null;
  let barsLayer: HTMLDivElement | null = null;
  let floatsLayer: HTMLDivElement | null = null;

  if (container && doc && typeof doc.createElement === "function") {
    const posStyle = container.ownerDocument?.defaultView?.getComputedStyle?.(container)?.position;
    if (container.style && (posStyle === "static" || (!posStyle && !container.style.position))) {
      container.style.position = "relative";
      cleanups.push(() => {
        if (container.style.position === "relative") container.style.position = "";
      });
    }
    cleanups.push(mountOverlayStyles(doc));

    root = doc.createElement("div");
    root.className = "pm-world-hud-overlay";
    root.setAttribute(CLEAN_COVER_HUD_ATTRIBUTE, "true");
    root.setAttribute("data-pm-world-hud-overlay", "true");
    root.style.position = "absolute";
    root.style.inset = "0";
    root.style.pointerEvents = "none";
    root.style.overflow = "hidden";
    root.style.zIndex = String(zIndex);

    barsLayer = doc.createElement("div");
    barsLayer.className = "pm-whud-bars-layer";
    barsLayer.style.position = "absolute";
    barsLayer.style.inset = "0";
    barsLayer.style.pointerEvents = "none";

    floatsLayer = doc.createElement("div");
    floatsLayer.className = "pm-whud-floats-layer";
    floatsLayer.style.position = "absolute";
    floatsLayer.style.inset = "0";
    floatsLayer.style.pointerEvents = "none";

    root.appendChild(barsLayer);
    root.appendChild(floatsLayer);
    container.appendChild(root);
    cleanups.push(() => {
      root?.parentNode?.removeChild(root);
    });
  }

  const healthBars = new Map<string, HealthBarRecord>();
  const freeBarNodes: HealthBarDomNode[] = [];
  const floatNodes: HTMLSpanElement[] = [];
  const manualFloats: ManualFloatingEntry[] = [];
  let lastSyncedCombatFloats: readonly CombatFloatingFeedbackItem[] = [];

  let disposed = false;
  let manuallyHidden = false;
  let captureHidden = false;
  let cleanCoverHidden = false;
  let restoreRootStyles: (() => void) | null = null;
  let visibleHealthBarCount = 0;
  let visibleFloatingCount = 0;

  const worldVec = new THREE.Vector3();
  const viewVec = new THREE.Vector3();
  const ndcVec = new THREE.Vector3();

  function createBarDomNode(): HealthBarDomNode | null {
    if (!doc || !barsLayer) return null;
    const el = doc.createElement("div");
    el.className = "pm-whud-bar";
    el.style.display = "none";

    const tagsRow = doc.createElement("div");
    tagsRow.className = "pm-whud-tags";
    tagsRow.style.display = "none";

    const nameEl = doc.createElement("div");
    nameEl.className = "pm-whud-name";
    nameEl.style.display = "none";

    const rowEl = doc.createElement("div");
    rowEl.className = "pm-whud-row";

    const levelEl = doc.createElement("span");
    levelEl.className = "pm-whud-level";
    levelEl.style.display = "none";

    const trackEl = doc.createElement("div");
    trackEl.className = "pm-whud-track";

    const hpFillEl = doc.createElement("div");
    hpFillEl.className = "pm-whud-hp";

    const shieldFillEl = doc.createElement("div");
    shieldFillEl.className = "pm-whud-shield";
    shieldFillEl.style.display = "none";

    const ticksEl = doc.createElement("div");
    ticksEl.className = "pm-whud-ticks";

    trackEl.appendChild(hpFillEl);
    trackEl.appendChild(shieldFillEl);
    trackEl.appendChild(ticksEl);
    rowEl.appendChild(levelEl);
    rowEl.appendChild(trackEl);
    el.appendChild(tagsRow);
    el.appendChild(nameEl);
    el.appendChild(rowEl);
    barsLayer.appendChild(el);

    return {
      root: el,
      tagsRow,
      tagNodes: [],
      nameEl,
      rowEl,
      levelEl,
      trackEl,
      hpFillEl,
      shieldFillEl,
      ticksEl,
      visible: false,
      lastName: "",
      lastLevel: "",
      lastTagKey: "",
      lastSegmentKey: "",
      lastWidthPx: -1,
      lastHeightPx: -1,
      lastColor: "",
      lastShieldColor: "",
    };
  }

  function acquireBarDomNode(): HealthBarDomNode | null {
    return freeBarNodes.pop() ?? createBarDomNode();
  }

  function releaseBarDomNode(dom: HealthBarDomNode | null): void {
    if (!dom) return;
    dom.visible = false;
    dom.root.style.display = "none";
    removeUnusedTags(dom, 0);
    dom.lastTagKey = "";
    dom.tagsRow.style.display = "none";
    freeBarNodes.push(dom);
  }

  function removeUnusedTags(dom: HealthBarDomNode, keep: number): void {
    while (dom.tagNodes.length > keep) {
      const tag = dom.tagNodes.pop()!;
      tag.parentNode?.removeChild(tag);
    }
  }

  function ensureFloatNode(index: number): HTMLSpanElement | null {
    if (!doc || !floatsLayer) return null;
    while (floatNodes.length <= index) {
      const node = doc.createElement("span");
      node.className = "pm-whud-float";
      node.style.display = "none";
      floatsLayer.appendChild(node);
      floatNodes.push(node);
    }
    return floatNodes[index] ?? null;
  }

  function measureViewport(): { width: number; height: number } {
    if (options.getViewportSize) {
      const custom = options.getViewportSize();
      if (Number.isFinite(custom.width) && custom.width > 0 && Number.isFinite(custom.height) && custom.height > 0) {
        return custom;
      }
    }
    const width =
      container?.clientWidth ||
      (typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280);
    const height =
      container?.clientHeight ||
      (typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 720);
    return { width, height };
  }

  function projectToScreen(
    pos: WorldHudVec3Like,
    yOffset: number,
    viewport: { width: number; height: number },
  ): ProjectedPoint {
    readWorldPos(pos, worldVec);
    worldVec.y += yOffset;

    // Check view-space Z to reliably cull points behind the camera before NDC projection.
    viewVec.copy(worldVec).applyMatrix4(camera.matrixWorldInverse);
    if (viewVec.z >= -0.05) {
      return { visible: false, x: 0, y: 0 };
    }

    ndcVec.copy(worldVec).project(camera);
    if (!Number.isFinite(ndcVec.x) || !Number.isFinite(ndcVec.y) || !Number.isFinite(ndcVec.z)) {
      return { visible: false, x: 0, y: 0 };
    }
    if (ndcVec.z < -1 || ndcVec.z > 1) {
      return { visible: false, x: 0, y: 0 };
    }

    const rawX = (ndcVec.x * 0.5 + 0.5) * viewport.width;
    const rawY = (-ndcVec.y * 0.5 + 0.5) * viewport.height;
    if (
      rawX < -offscreenMargin ||
      rawX > viewport.width + offscreenMargin ||
      rawY < -offscreenMargin ||
      rawY > viewport.height + offscreenMargin
    ) {
      return { visible: false, x: rawX, y: rawY };
    }

    if (!clampToViewport) {
      return { visible: true, x: rawX, y: rawY };
    }
    const padX = Math.min(edgePaddingX, viewport.width * 0.45);
    const padY = Math.min(edgePaddingY, viewport.height * 0.45);
    return {
      visible: true,
      x: clamp(rawX, padX, viewport.width - padX),
      y: clamp(rawY, padY, viewport.height - padY),
    };
  }

  function updateBarNodeContent(dom: HealthBarDomNode, state: WorldHealthBarState): void {
    const faction: WorldHudFaction = state.faction ?? "enemy";
    const widthPx = Math.round(clamp(finiteOr(state.widthPx, faction === "hero" || faction === "boss" ? 78 : 58), 24, 240));
    const heightPx = Math.round(clamp(finiteOr(state.heightPx, faction === "hero" || faction === "boss" ? 9 : 7), 4, 24));
    const color = state.color?.trim() || FACTION_COLORS[faction] || FACTION_COLORS.enemy;
    const shieldColor = state.shieldColor?.trim() || "#e0f2fe";

    if (dom.lastWidthPx !== widthPx) {
      dom.trackEl.style.width = `${widthPx}px`;
      dom.lastWidthPx = widthPx;
    }
    if (dom.lastHeightPx !== heightPx) {
      dom.trackEl.style.height = `${heightPx}px`;
      dom.lastHeightPx = heightPx;
    }
    if (dom.lastColor !== color) {
      dom.hpFillEl.style.background = color;
      dom.lastColor = color;
    }
    if (dom.lastShieldColor !== shieldColor) {
      dom.shieldFillEl.style.background = shieldColor;
      dom.lastShieldColor = shieldColor;
    }

    const maxHp = Math.max(1, finiteOr(state.maxHp, 100));
    const hp = clamp(finiteOr(state.hp, 0), 0, maxHp);
    const shield = Math.max(0, finiteOr(state.shield, 0));
    const totalCap = Math.max(maxHp, hp + shield);
    const hpPct = (hp / totalCap) * 100;
    dom.hpFillEl.style.width = `${hpPct.toFixed(2)}%`;

    if (shield > 0.01) {
      const shieldPct = (shield / totalCap) * 100;
      dom.shieldFillEl.style.display = "block";
      dom.shieldFillEl.style.left = `${hpPct.toFixed(2)}%`;
      dom.shieldFillEl.style.width = `${Math.min(100 - hpPct, shieldPct).toFixed(2)}%`;
    } else {
      dom.shieldFillEl.style.display = "none";
    }

    // Segmented tick dividers rendered via CSS background gradient (zero extra DOM nodes).
    let segments = 1;
    if (typeof state.segments === "number" && Number.isFinite(state.segments)) {
      segments = clamp(Math.round(state.segments), 1, 20);
    } else if (typeof state.segmentStep === "number" && Number.isFinite(state.segmentStep) && state.segmentStep > 0) {
      segments = clamp(Math.round(totalCap / state.segmentStep), 1, 20);
    } else if (faction === "hero" || faction === "boss") {
      segments = clamp(Math.round(totalCap / 250), 2, 12);
    }
    const segKey = `${segments}`;
    if (dom.lastSegmentKey !== segKey) {
      dom.lastSegmentKey = segKey;
      if (segments > 1) {
        const pct = (100 / segments).toFixed(4);
        dom.ticksEl.style.backgroundImage =
          `repeating-linear-gradient(to right, transparent 0, transparent calc(${pct}% - 1px), rgba(6, 10, 18, 0.72) calc(${pct}% - 1px), rgba(6, 10, 18, 0.72) ${pct}%)`;
        dom.ticksEl.style.display = "block";
      } else {
        dom.ticksEl.style.backgroundImage = "none";
        dom.ticksEl.style.display = "none";
      }
    }

    const levelStr =
      state.level !== undefined && state.level !== null && String(state.level).trim().length > 0
        ? String(state.level).trim()
        : "";
    if (dom.lastLevel !== levelStr) {
      dom.lastLevel = levelStr;
      if (levelStr) {
        dom.levelEl.textContent = levelStr;
        dom.levelEl.style.display = "inline-block";
      } else {
        dom.levelEl.textContent = "";
        dom.levelEl.style.display = "none";
      }
    }

    const nameStr = state.name?.trim() ?? "";
    if (dom.lastName !== nameStr) {
      dom.lastName = nameStr;
      if (nameStr) {
        dom.nameEl.textContent = nameStr;
        dom.nameEl.style.display = "block";
      } else {
        dom.nameEl.textContent = "";
        dom.nameEl.style.display = "none";
      }
    }

    const tags = state.statusTags ?? [];
    let tagKey = "";
    for (let i = 0; i < tags.length; i++) {
      const t = tags[i]!;
      const txt = typeof t === "string" ? t.trim() : t.text.trim();
      const tone: WorldHudTagTone = typeof t === "string" ? "warning" : (t.tone ?? "warning");
      if (txt) tagKey += `${tone}:${txt.length}:${txt}`;
    }
    if (dom.lastTagKey !== tagKey) {
      dom.lastTagKey = tagKey;
      if (!tagKey) {
        dom.tagsRow.style.display = "none";
        removeUnusedTags(dom, 0);
      } else if (doc) {
        dom.tagsRow.style.display = "flex";
        let used = 0;
        for (let i = 0; i < tags.length; i++) {
          const t = tags[i]!;
          const txt = typeof t === "string" ? t.trim() : t.text.trim();
          if (!txt) continue;
          const tone: WorldHudTagTone = typeof t === "string" ? "warning" : (t.tone ?? "warning");
          const palette = TAG_TONE_COLORS[tone] ?? TAG_TONE_COLORS.warning;
          let pill = dom.tagNodes[used];
          if (!pill) {
            pill = doc.createElement("span");
            pill.className = "pm-whud-tag";
            dom.tagsRow.appendChild(pill);
            dom.tagNodes.push(pill);
          }
          pill.textContent = txt;
          pill.style.background = palette.bg;
          pill.style.color = palette.fg;
          pill.style.borderColor = palette.border;
          pill.style.display = "inline-block";
          used += 1;
        }
        removeUnusedTags(dom, used);
      }
    }
  }

  function setHealthBar(id: string, state: WorldHealthBarState | null): void {
    if (disposed) return;
    const key = id.trim();
    if (!key) return;
    if (!state) {
      removeHealthBar(key);
      return;
    }
    const existing = healthBars.get(key);
    if (existing) {
      existing.state = state;
      return;
    }
    if (healthBars.size >= maxHealthBars) {
      const oldestKey = healthBars.keys().next().value;
      if (typeof oldestKey === "string") removeHealthBar(oldestKey);
    }
    const dom = acquireBarDomNode();
    if (dom) dom.root.setAttribute("data-pm-bar-id", key);
    healthBars.set(key, { id: key, state, dom });
  }

  function removeHealthBar(id: string): void {
    const key = id.trim();
    if (!key) return;
    const rec = healthBars.get(key);
    if (!rec) return;
    releaseBarDomNode(rec.dom);
    healthBars.delete(key);
  }

  function syncHealthBars(entries: readonly WorldHealthBarEntry[]): void {
    if (disposed) return;
    const keep = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const key = entry.id.trim();
      if (!key) continue;
      keep.add(key);
      setHealthBar(key, entry);
    }
    for (const existingId of [...healthBars.keys()]) {
      if (!keep.has(existingId)) removeHealthBar(existingId);
    }
  }

  function renderFloatingItem(
    nodeIndex: number,
    text: string,
    pos: WorldHudVec3Like,
    riseY: number,
    colorCss: string,
    tier: CombatFeedbackTier,
    critical: boolean,
    progress: number,
    viewport: { width: number; height: number },
  ): boolean {
    const proj = projectToScreen(pos, riseY, viewport);
    if (!proj.visible) return false;
    const node = ensureFloatNode(nodeIndex);
    if (node) {
      const p = clamp(progress, 0, 1);
      const pop = p < 0.16 ? 0.78 + (p / 0.16) * 0.34 : 1.12 - Math.min(0.16, (p - 0.16) * 0.25);
      const baseScale = tier === "ko" ? 1.28 : critical ? 1.16 : tier === "heavy" ? 1.08 : 0.96;
      const scale = pop * baseScale;
      const alpha = p < 0.65 ? 1 : clamp(1 - (p - 0.65) / 0.35, 0, 1);
      const fontSize = tier === "ko" ? 20 : critical ? 17 : tier === "heavy" ? 15 : 13;

      node.textContent = text;
      node.style.color = colorCss;
      node.style.fontSize = `${fontSize}px`;
      node.style.opacity = alpha.toFixed(3);
      node.style.transform = `translate3d(${proj.x.toFixed(1)}px, ${proj.y.toFixed(1)}px, 0) translate(-50%, -50%) scale(${scale.toFixed(3)})`;
      node.style.display = "block";
    }
    return true;
  }

  function renderAllFloatingItems(viewport: { width: number; height: number }): void {
    let used = 0;
    if (!cleanCoverHidden) {
      for (let i = 0; i < lastSyncedCombatFloats.length && used < maxFloatingItems; i++) {
        const item = lastSyncedCombatFloats[i]!;
        if (!item.text) continue;
        const shown = renderFloatingItem(
          used,
          item.text,
          item.position,
          item.riseY,
          hexNumberToCss(item.colorHex),
          item.tier,
          item.critical,
          item.progress,
          viewport,
        );
        if (shown) used += 1;
      }
      for (let i = 0; i < manualFloats.length && used < maxFloatingItems; i++) {
        const item = manualFloats[i]!;
        if (!item.active) continue;
        const progress = clamp(item.ageSec / item.durationSec, 0, 1);
        const shown = renderFloatingItem(
          used,
          item.text,
          item.pos,
          item.riseY * progress,
          item.color,
          item.tier,
          item.critical,
          progress,
          viewport,
        );
        if (shown) used += 1;
      }
    }
    visibleFloatingCount = used;
    for (let i = used; i < floatNodes.length; i++) {
      floatNodes[i]!.style.display = "none";
    }
  }

  function syncFloatingFeedback(items: readonly CombatFloatingFeedbackItem[]): void {
    if (disposed) return;
    lastSyncedCombatFloats = items;
    camera.updateMatrixWorld(true);
    renderAllFloatingItems(measureViewport());
  }

  function spawnFloatingText(opts: WorldFloatingTextOptions): void {
    if (disposed) return;
    const text = opts.text.trim();
    if (!text) return;
    const tmp = readWorldPos(opts.position, worldVec);
    let slot = manualFloats.find((item) => !item.active);
    if (!slot) {
      if (manualFloats.length < maxFloatingItems) {
        slot = {
          active: false,
          text: "",
          pos: [0, 0, 0],
          color: "#ffffff",
          tier: "normal",
          critical: false,
          ageSec: 0,
          durationSec: 0.9,
          riseY: 1.4,
        };
        manualFloats.push(slot);
      } else {
        slot = manualFloats[0]!;
      }
    }
    slot.active = true;
    slot.text = text;
    slot.pos[0] = tmp.x;
    slot.pos[1] = tmp.y;
    slot.pos[2] = tmp.z;
    slot.color = opts.color?.trim() || (opts.critical ? "#fde047" : "#ffffff");
    slot.tier = opts.tier ?? (opts.critical ? "heavy" : "normal");
    slot.critical = Boolean(opts.critical);
    slot.ageSec = 0;
    slot.durationSec = Math.max(0.15, finiteOr(opts.durationSec, 0.95));
    slot.riseY = finiteOr(opts.riseY, 1.35);
  }

  function update(updateOpts: WorldHudUpdateOptions = {}): void {
    if (disposed) return;
    if (updateOpts.healthBars) {
      syncHealthBars(updateOpts.healthBars);
    }
    if (updateOpts.floatingFeedback) {
      lastSyncedCombatFloats = updateOpts.floatingFeedback;
    }
    const dt = typeof updateOpts.dt === "number" && Number.isFinite(updateOpts.dt) && updateOpts.dt > 0
      ? Math.min(0.25, updateOpts.dt)
      : 0;
    if (dt > 0) {
      for (let i = 0; i < manualFloats.length; i++) {
        const item = manualFloats[i]!;
        if (!item.active) continue;
        item.ageSec += dt;
        if (item.ageSec >= item.durationSec) item.active = false;
      }
    }

    camera.updateMatrixWorld(true);
    const viewport = measureViewport();

    let visBars = 0;
    for (const rec of healthBars.values()) {
      const st = rec.state;
      const shouldShow = !cleanCoverHidden && st.visible !== false && finiteOr(st.maxHp, 0) > 0;
      const proj = shouldShow ? projectToScreen(st.position, finiteOr(st.yOffset, 0), viewport) : { visible: false, x: 0, y: 0 };
      if (proj.visible) {
        visBars += 1;
        if (rec.dom) {
          updateBarNodeContent(rec.dom, st);
          rec.dom.root.style.transform = `translate3d(${proj.x.toFixed(1)}px, ${proj.y.toFixed(1)}px, 0) translate(-50%, -100%)`;
          if (!rec.dom.visible) {
            rec.dom.root.style.display = "flex";
            rec.dom.visible = true;
          }
        }
      } else if (rec.dom && rec.dom.visible) {
        rec.dom.root.style.display = "none";
        rec.dom.visible = false;
      }
    }
    visibleHealthBarCount = visBars;
    renderAllFloatingItems(viewport);
  }

  function syncCleanCoverHidden(): void {
    if (disposed) return;
    const next = manuallyHidden || captureHidden;
    if (cleanCoverHidden === next) return;
    if (next) {
      if (root) restoreRootStyles = hideCleanCoverElement(root);
      cleanCoverHidden = true;
      visibleHealthBarCount = 0;
      visibleFloatingCount = 0;
    } else {
      restoreRootStyles?.();
      restoreRootStyles = null;
      cleanCoverHidden = false;
      update();
    }
  }

  function setCleanCoverHidden(hidden: boolean): void {
    manuallyHidden = Boolean(hidden);
    syncCleanCoverHidden();
  }

  const unregisterCleanCover = registerCleanCoverToggleHandler(container, (hidden) => {
    captureHidden = hidden;
    syncCleanCoverHidden();
  });
  cleanups.push(unregisterCleanCover);

  function clear(): void {
    for (const rec of healthBars.values()) {
      releaseBarDomNode(rec.dom);
    }
    healthBars.clear();
    lastSyncedCombatFloats = [];
    for (let i = 0; i < manualFloats.length; i++) {
      manualFloats[i]!.active = false;
    }
    for (let i = 0; i < floatNodes.length; i++) {
      floatNodes[i]!.style.display = "none";
    }
    visibleHealthBarCount = 0;
    visibleFloatingCount = 0;
  }

  function getStats(): WorldHudOverlayStats {
    return {
      registeredHealthBars: healthBars.size,
      visibleHealthBars: visibleHealthBarCount,
      visibleFloatingItems: visibleFloatingCount,
      cleanCoverHidden,
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    restoreRootStyles?.();
    restoreRootStyles = null;
    cleanCoverHidden = false;
    clear();
    for (let i = cleanups.length - 1; i >= 0; i--) {
      try {
        cleanups[i]!();
      } catch {
        // Ignore partial DOM mock teardown errors
      }
    }
    cleanups.length = 0;
    freeBarNodes.length = 0;
    floatNodes.length = 0;
    manualFloats.length = 0;
    root = null;
    barsLayer = null;
    floatsLayer = null;
  }

  return {
    get root() {
      return root;
    },
    setHealthBar,
    removeHealthBar,
    syncHealthBars,
    syncFloatingFeedback,
    spawnFloatingText,
    update,
    setCleanCoverHidden,
    isCleanCoverHidden: () => cleanCoverHidden,
    clear,
    getStats,
    dispose,
  };
}
