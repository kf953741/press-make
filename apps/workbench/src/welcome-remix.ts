import { CANONICAL_TEMPLATE_CATALOG, type CanonicalTemplateSpec } from "@pressmake/protocol";
import type { WorkbenchLocale } from "./i18n.js";
import {
  KNOWN_TEMPLATE_COVER_IMAGES,
  clearElementChildren,
  createBlankStartCard,
  engineShortDimensionLabel,
  resolveTemplateCoverImage,
} from "./rail-templates-craft/index.js";
import { engineDisplayName } from "./state.js";
import type { StudioEngineCatalogItem, StudioTemplateCatalogItem } from "./types.js";

export { KNOWN_TEMPLATE_COVER_IMAGES, resolveTemplateCoverImage };

export type WelcomeRemixFilter = "all" | "three-3d" | "phaser-2d" | "godot-4";

export interface WelcomeRemixCardSpec {
  skeletonId: string;
  engineId: "phaser-2d" | "three-3d" | "godot-4";
  name: string;
  nameZh: string;
  genre: string;
  aspect: "16:9" | "9:16";
  tagline: string;
  coverImage: string | null;
  palette: readonly [string, string, string];
  remixPrompt: string;
  engineLabel: string;
  badgeText: string;
  featuredRank: number;
}

export interface BuildWelcomeRemixOptions {
  catalog?: readonly StudioEngineCatalogItem[];
  godotEnabled?: boolean;
  filter?: WelcomeRemixFilter;
  maxFeaturedAll?: number;
}

export interface RenderWelcomeRemixCallbacks {
  disabled?: boolean;
  locale?: WorkbenchLocale;
  onPlay: (card: WelcomeRemixCardSpec) => void;
  onRemix: (card: WelcomeRemixCardSpec) => void;
  onBlankStart?: () => void;
}

const FEATURED_SKELETON_ORDER: readonly string[] = [
  "sunlit-cove",
  "toy-warehouse-night-race",
  "reedlight-post",
  "neon-survivor",
  "voxel-arena",
  "gate-rush",
  "pixel-dash",
  "cozy-garden",
  "skyward-drift",
  "sand-kite-rescue",
  "lantern-hopper",
  "puzzle-room-3d",
  "forward-plus-3d",
];

const FALLBACK_REMIX_PROMPT = "换一套全新主题配色与关卡节奏，保留顺滑操作手感与开局清晰反馈";

export function resolveRemixPromptSuggestion(
  template: Pick<StudioTemplateCatalogItem, "starterPromptRecipes" | "nameZh">,
): string {
  const first = template.starterPromptRecipes?.find((recipe) => typeof recipe === "string" && recipe.trim().length > 0);
  if (first) return first.trim();
  return `基于「${template.nameZh}」${FALLBACK_REMIX_PROMPT}`;
}

function collectTemplates(catalog?: readonly StudioEngineCatalogItem[]): StudioTemplateCatalogItem[] {
  if (catalog && catalog.length > 0) {
    const merged: StudioTemplateCatalogItem[] = [];
    const seen = new Set<string>();
    for (const engine of catalog) {
      for (const tpl of engine.templates ?? []) {
        if (seen.has(tpl.skeletonId)) continue;
        seen.add(tpl.skeletonId);
        merged.push(tpl);
      }
    }
    if (merged.length > 0) return merged;
  }
  return CANONICAL_TEMPLATE_CATALOG.map((spec: CanonicalTemplateSpec) => ({
    skeletonId: spec.skeletonId,
    engineId: spec.engineId,
    name: spec.name,
    nameZh: spec.nameZh,
    genre: spec.genre,
    aspect: spec.aspect,
    tagline: spec.tagline,
    defaultSceneId: spec.defaultSceneId,
    ...(spec.coverImage ? { coverImage: spec.coverImage } : {}),
    palette: spec.palette,
    highlights: spec.highlights,
    starterPromptRecipes: spec.starterPromptRecipes,
  }));
}

function featuredRankFor(skeletonId: string): number {
  const idx = FEATURED_SKELETON_ORDER.indexOf(skeletonId);
  return idx === -1 ? FEATURED_SKELETON_ORDER.length + 100 : idx;
}

export function buildWelcomeRemixCards(options: BuildWelcomeRemixOptions = {}): WelcomeRemixCardSpec[] {
  const godotEnabled = Boolean(options.godotEnabled);
  const filter: WelcomeRemixFilter = options.filter ?? "all";
  const templates = collectTemplates(options.catalog)
    .filter((tpl) => godotEnabled || tpl.engineId !== "godot-4");

  const cards: WelcomeRemixCardSpec[] = templates.map((tpl) => {
    const engineShort = tpl.engineId === "three-3d" ? "3D" : tpl.engineId === "godot-4" ? "Godot 4" : "2D";
    return {
      skeletonId: tpl.skeletonId,
      engineId: tpl.engineId,
      name: tpl.name,
      nameZh: tpl.nameZh,
      genre: tpl.genre,
      aspect: tpl.aspect,
      tagline: tpl.tagline,
      coverImage: resolveTemplateCoverImage(tpl),
      palette: tpl.palette,
      remixPrompt: resolveRemixPromptSuggestion(tpl),
      engineLabel: engineDisplayName(tpl.engineId),
      badgeText: `${engineShort} · ${tpl.aspect}`,
      featuredRank: featuredRankFor(tpl.skeletonId),
    };
  });

  cards.sort((a, b) => a.featuredRank - b.featuredRank);
  return filterWelcomeRemixCards(cards, filter, options.maxFeaturedAll);
}

export function filterWelcomeRemixCards(
  cards: readonly WelcomeRemixCardSpec[],
  filter: WelcomeRemixFilter = "all",
  maxFeaturedAll = 3,
): WelcomeRemixCardSpec[] {
  if (filter === "all") {
    return cards.slice(0, Math.max(1, maxFeaturedAll));
  }
  return cards.filter((card) => card.engineId === filter);
}

export function getWelcomeRemixFilterOptions(
  godotEnabled: boolean,
  locale: WorkbenchLocale = "zh-CN",
): Array<{ id: WelcomeRemixFilter; label: string; i18nKey: string }> {
  const isEn = locale === "en-US";
  const base: Array<{ id: WelcomeRemixFilter; label: string; i18nKey: string }> = [
    { id: "all", label: isEn ? "Featured" : "精选推荐", i18nKey: "tpl.filterAll" },
    { id: "three-3d", label: isEn ? "3D" : "3D 精选", i18nKey: "tpl.filter3d" },
    { id: "phaser-2d", label: isEn ? "2D" : "2D 精选", i18nKey: "tpl.filter2d" },
  ];
  if (godotEnabled) {
    base.push({ id: "godot-4", label: "Godot 4", i18nKey: "tpl.filterGodot" });
  }
  return base;
}

export function renderWelcomeRemixFilters(
  container: HTMLElement | null | undefined,
  activeFilter: WelcomeRemixFilter,
  godotEnabled: boolean,
  onSelect: (nextFilter: WelcomeRemixFilter) => void,
  options?: { locale?: WorkbenchLocale },
): void {
  if (!container) return;
  clearElementChildren(container);
  for (const option of getWelcomeRemixFilterOptions(godotEnabled, options?.locale ?? "zh-CN")) {
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = `welcome-remix-filter-pill${activeFilter === option.id ? " active" : ""}`;
    pill.dataset.remixFilter = option.id;
    pill.setAttribute("aria-pressed", String(activeFilter === option.id));
    pill.setAttribute("data-i18n", option.i18nKey);
    pill.textContent = option.label;
    pill.addEventListener("click", () => onSelect(option.id));
    container.appendChild(pill);
  }
}

function buildCoverFallback(card: WelcomeRemixCardSpec): HTMLDivElement {
  const fallback = document.createElement("div");
  fallback.className = "welcome-remix-fallback-cover";
  const [c0, c1, c2] = card.palette;
  fallback.style.background = `linear-gradient(135deg, ${c0} 0%, ${c1} 58%, ${c2} 100%)`;
  const title = document.createElement("span");
  title.className = "welcome-remix-fallback-title";
  title.textContent = card.nameZh;
  const sub = document.createElement("span");
  sub.className = "welcome-remix-fallback-genre";
  sub.textContent = card.genre;
  fallback.append(title, sub);
  return fallback;
}

export function renderWelcomeRemixGallery(
  container: HTMLElement | null | undefined,
  cards: readonly WelcomeRemixCardSpec[],
  callbacks: RenderWelcomeRemixCallbacks,
): void {
  if (!container) return;
  clearElementChildren(container);
  const disabled = Boolean(callbacks.disabled);
  const locale = callbacks.locale ?? "zh-CN";
  const isEn = locale === "en-US";

  for (const card of cards) {
    const article = document.createElement("article");
    article.className = "welcome-remix-card welcome-quick-card";
    article.dataset.remixSkeleton = card.skeletonId;
    article.dataset.quickSkeleton = card.skeletonId;
    article.dataset.remixEngine = card.engineId;

    const media = document.createElement("div");
    media.className = "welcome-remix-media pm-arcade-cover";
    if (card.coverImage) {
      const img = document.createElement("img");
      img.className = "welcome-remix-thumb pm-arcade-cover-img";
      img.src = card.coverImage;
      img.alt = isEn ? `${card.name} live artwork` : `${card.nameZh}实机画面`;
      img.loading = "lazy";
      img.addEventListener("error", () => {
        img.remove();
        if (!media.querySelector(".welcome-remix-fallback-cover")) {
          media.prepend(buildCoverFallback(card));
        }
      });
      media.appendChild(img);
    } else {
      media.appendChild(buildCoverFallback(card));
    }

    // Apple Arcade hover scrim (zero plastic corner badges obstructing artwork)
    const scrim = document.createElement("div");
    scrim.className = "pm-arcade-hover-scrim";

    const desc = document.createElement("p");
    desc.className = "pm-arcade-hover-desc welcome-remix-desc";
    desc.textContent = card.tagline;

    const actions = document.createElement("div");
    actions.className = "pm-arcade-hover-actions welcome-remix-actions";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "outline-btn welcome-remix-play-btn welcome-quick-play-cta pm-arcade-play-pill";
    playBtn.dataset.quickEngine = card.engineId;
    playBtn.dataset.quickSkeleton = card.skeletonId;
    playBtn.dataset.quickName = card.name;
    playBtn.dataset.remixAction = "play";
    playBtn.setAttribute("data-i18n", "tpl.playNow");
    playBtn.disabled = disabled;
    playBtn.textContent = isEn ? "▶ Play Now" : "▶ 立刻开玩";
    playBtn.addEventListener("click", (ev) => {
      ev?.stopPropagation?.();
      callbacks.onPlay(card);
    });

    const remixBtn = document.createElement("button");
    remixBtn.type = "button";
    remixBtn.className = "primary-btn welcome-remix-cta pm-arcade-remix-pill";
    remixBtn.dataset.quickEngine = card.engineId;
    remixBtn.dataset.quickSkeleton = card.skeletonId;
    remixBtn.dataset.quickName = card.name;
    remixBtn.dataset.remixPrompt = card.remixPrompt;
    remixBtn.dataset.remixAction = "remix";
    remixBtn.setAttribute("data-i18n", "tpl.remixAction");
    remixBtn.title = card.remixPrompt;
    remixBtn.disabled = disabled;
    remixBtn.textContent = isEn ? "Remix" : "一键 Remix";
    remixBtn.addEventListener("click", (ev) => {
      ev?.stopPropagation?.();
      callbacks.onRemix(card);
    });

    actions.append(playBtn, remixBtn);
    scrim.append(desc, actions);
    media.appendChild(scrim);
    media.addEventListener("click", () => {
      if (!disabled) callbacks.onPlay(card);
    });

    // Quiet below-canvas Apple Arcade typography
    const body = document.createElement("div");
    body.className = "welcome-remix-body pm-arcade-meta";

    const titleRow = document.createElement("div");
    titleRow.className = "welcome-remix-title-row pm-arcade-meta-row1";
    const title = document.createElement("strong");
    title.className = "welcome-remix-title pm-arcade-title";
    title.textContent = isEn ? card.name : card.nameZh;
    const dim = document.createElement("span");
    dim.className = "pm-arcade-dim";
    dim.textContent = engineShortDimensionLabel(card.engineId);
    titleRow.append(title, dim);

    const subRow = document.createElement("div");
    subRow.className = "pm-arcade-meta-row2";
    const tag = document.createElement("span");
    tag.className = "welcome-remix-tag";
    tag.textContent = card.genre;
    subRow.appendChild(tag);

    body.append(titleRow, subRow);
    article.append(media, body);
    container.appendChild(article);
  }

  if (callbacks.onBlankStart) {
    container.appendChild(
      createBlankStartCard({
        locale,
        disabled,
        onClick: callbacks.onBlankStart,
      }),
    );
  }
}
