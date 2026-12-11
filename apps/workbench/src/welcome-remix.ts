import {
  CANONICAL_TEMPLATE_CATALOG,
  LOCAL_HARBOR_POST_SKELETON_ID,
  type CanonicalTemplateSpec,
} from "@pressmake/protocol";
import type { WorkbenchLocale } from "./i18n.js";
import {
  KNOWN_TEMPLATE_COVER_IMAGES,
  clearElementChildren,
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
  genreEn?: string;
  aspect: "16:9" | "9:16";
  tagline: string;
  taglineEn?: string;
  coverImage: string | null;
  palette: readonly [string, string, string];
  remixPrompt: string;
  initialPrompt?: string;
  engineLabel: string;
  badgeText: string;
  featuredRank: number;
}

export interface BuildWelcomeRemixOptions {
  catalog?: readonly StudioEngineCatalogItem[];
  godotEnabled?: boolean;
  filter?: WelcomeRemixFilter;
  maxFeaturedAll?: number;
  maxPerFilter?: number;
  locale?: WorkbenchLocale;
}

export interface RenderWelcomeRemixCallbacks {
  disabled?: boolean;
  locale?: WorkbenchLocale;
  onPlay: (card: WelcomeRemixCardSpec) => void;
  onRemix: (card: WelcomeRemixCardSpec) => void;
}

const FEATURED_SKELETON_ORDER: readonly string[] = [
  "reedlight-post",
  "unbound-nightline",
  "toy-warehouse-night-race",
  "alpine-drift",
  "pixel-dash",
  "gate-rush",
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

function collectBaseTemplates(catalog?: readonly StudioEngineCatalogItem[]): StudioTemplateCatalogItem[] {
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
    ...(spec.genreEn ? { genreEn: spec.genreEn } : {}),
    aspect: spec.aspect,
    tagline: spec.tagline,
    ...(spec.taglineEn ? { taglineEn: spec.taglineEn } : {}),
    defaultSceneId: spec.defaultSceneId,
    ...(spec.coverImage ? { coverImage: spec.coverImage } : {}),
    palette: spec.palette,
    highlights: spec.highlights,
    starterPromptRecipes: spec.starterPromptRecipes,
  }));
}

/**
 * Deduplicated selectable template catalog.
 * Excludes blank starters and local one-shot pilots; includes Godot templates only when `godotEnabled` is true.
 */
export function collectSelectableTemplates(
  catalog?: readonly StudioEngineCatalogItem[],
  godotEnabled = false,
): StudioTemplateCatalogItem[] {
  const base = collectBaseTemplates(catalog).filter(
    (tpl) => (godotEnabled || tpl.engineId !== "godot-4") && tpl.skeletonId !== LOCAL_HARBOR_POST_SKELETON_ID,
  );
  const merged: StudioTemplateCatalogItem[] = [];
  const seen = new Set<string>();
  for (const tpl of base) {
    if (seen.has(tpl.skeletonId)) continue;
    seen.add(tpl.skeletonId);
    merged.push(tpl);
  }
  return merged;
}

export function countSelectableTemplates(
  catalog?: readonly StudioEngineCatalogItem[],
  godotEnabled = false,
): number {
  return collectSelectableTemplates(catalog, godotEnabled).length;
}

function featuredRankFor(skeletonId: string): number {
  const idx = FEATURED_SKELETON_ORDER.indexOf(skeletonId);
  return idx === -1 ? FEATURED_SKELETON_ORDER.length + 100 : idx;
}

export function buildWelcomeRemixCards(options: BuildWelcomeRemixOptions = {}): WelcomeRemixCardSpec[] {
  const godotEnabled = Boolean(options.godotEnabled);
  const filter: WelcomeRemixFilter = options.filter ?? "all";
  const templates = collectSelectableTemplates(options.catalog, godotEnabled);
  const cards: WelcomeRemixCardSpec[] = templates.map((tpl) => {
    const engineShort = tpl.engineId === "three-3d" ? "3D" : tpl.engineId === "godot-4" ? "Godot 4" : "2D";
    return {
      skeletonId: tpl.skeletonId,
      engineId: tpl.engineId,
      name: tpl.name,
      nameZh: tpl.nameZh,
      genre: tpl.genre,
      ...(tpl.genreEn ? { genreEn: tpl.genreEn } : {}),
      aspect: tpl.aspect,
      tagline: tpl.tagline,
      ...(tpl.taglineEn ? { taglineEn: tpl.taglineEn } : {}),
      coverImage: resolveTemplateCoverImage(tpl),
      palette: tpl.palette,
      remixPrompt: resolveRemixPromptSuggestion(tpl),
      engineLabel: engineDisplayName(tpl.engineId),
      badgeText: `${engineShort} · ${tpl.aspect}`,
      featuredRank: featuredRankFor(tpl.skeletonId),
    };
  });

  cards.sort((a, b) => a.featuredRank - b.featuredRank);
  return filterWelcomeRemixCards(cards, filter, options.maxFeaturedAll, options.maxPerFilter);
}

export function filterWelcomeRemixCards(
  cards: readonly WelcomeRemixCardSpec[],
  filter: WelcomeRemixFilter = "all",
  maxFeaturedAll = 4,
  maxPerFilter = 4,
): WelcomeRemixCardSpec[] {
  if (filter === "all") {
    return cards.slice(0, Math.max(1, maxFeaturedAll));
  }
  return cards.filter((card) => card.engineId === filter).slice(0, Math.max(1, maxPerFilter));
}

export function getWelcomeRemixFilterOptions(
  _godotEnabled: boolean,
  locale: WorkbenchLocale = "zh-CN",
): Array<{ id: WelcomeRemixFilter; label: string; i18nKey: string }> {
  const isEn = locale === "en-US";
  return [
    { id: "all", label: isEn ? "Featured" : "推荐", i18nKey: "tpl.filterAll" },
    { id: "three-3d", label: "3D", i18nKey: "tpl.filter3d" },
    { id: "phaser-2d", label: "2D", i18nKey: "tpl.filter2d" },
  ];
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
    pill.className = `welcome-remix-filter-pill pm-filter-link${activeFilter === option.id ? " active is-active" : ""}`;
    pill.dataset.remixFilter = option.id;
    pill.setAttribute("aria-pressed", String(activeFilter === option.id));
    pill.setAttribute("data-i18n", option.i18nKey);
    pill.textContent = option.label;
    pill.addEventListener("click", () => onSelect(option.id));
    container.appendChild(pill);
  }
}

function buildCoverFallback(card: WelcomeRemixCardSpec, locale: WorkbenchLocale = "zh-CN"): HTMLDivElement {
  const isEn = locale === "en-US";
  const fallback = document.createElement("div");
  fallback.className = "welcome-remix-fallback-cover";
  const [c0, c1, c2] = card.palette;
  fallback.style.background = `linear-gradient(135deg, ${c0} 0%, ${c1} 58%, ${c2} 100%)`;
  const title = document.createElement("span");
  title.className = "welcome-remix-fallback-title";
  title.textContent = isEn ? card.name : card.nameZh;
  const sub = document.createElement("span");
  sub.className = "welcome-remix-fallback-genre";
  sub.textContent = isEn ? (card.genreEn ?? card.genre) : card.genre;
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
    article.className = "welcome-remix-card welcome-quick-card pm-card";
    article.dataset.remixSkeleton = card.skeletonId;
    article.dataset.quickSkeleton = card.skeletonId;
    article.dataset.remixEngine = card.engineId;

    const media = document.createElement("div");
    media.className = "welcome-remix-media pm-arcade-cover pm-art";
    if (card.coverImage) {
      const img = document.createElement("img");
      img.className = "welcome-remix-thumb pm-arcade-cover-img";
      img.src = card.coverImage;
      img.alt = isEn ? `${card.name} live artwork` : `${card.nameZh}实机画面`;
      img.loading = "lazy";
      img.decoding = "async";
      img.addEventListener("error", () => {
        img.remove();
        if (!media.querySelector(".welcome-remix-fallback-cover")) {
          media.prepend(buildCoverFallback(card, locale));
        }
      });
      media.appendChild(img);
    } else {
      media.appendChild(buildCoverFallback(card, locale));
    }

    // Calm Plan A frosted-glass hover/focus actions (no solid white CTA, no corner badges)
    const actions = document.createElement("div");
    actions.className = "pm-card-actions welcome-remix-actions";

    const remixBtn = document.createElement("button");
    remixBtn.type = "button";
    remixBtn.className = "welcome-remix-cta pm-glass-pill pm-remix-pill";
    remixBtn.dataset.quickEngine = card.engineId;
    remixBtn.dataset.quickSkeleton = card.skeletonId;
    remixBtn.dataset.quickName = card.name;
    remixBtn.dataset.remixPrompt = card.remixPrompt;
    remixBtn.dataset.remixAction = "remix";
    remixBtn.setAttribute("data-i18n", "tpl.remixAction");
    remixBtn.title = card.remixPrompt;
    remixBtn.disabled = disabled;
    remixBtn.textContent = isEn ? "Remix" : "改编";
    remixBtn.addEventListener("click", (ev) => {
      ev?.stopPropagation?.();
      callbacks.onRemix(card);
    });

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "welcome-remix-play-btn welcome-quick-play-cta pm-glass-pill pm-play-pill";
    playBtn.dataset.quickEngine = card.engineId;
    playBtn.dataset.quickSkeleton = card.skeletonId;
    playBtn.dataset.quickName = card.name;
    playBtn.dataset.remixAction = "play";
    playBtn.setAttribute("data-i18n", "tpl.playNow");
    playBtn.disabled = disabled;
    playBtn.textContent = isEn ? "Play" : "立即试玩";
    playBtn.addEventListener("click", (ev) => {
      ev?.stopPropagation?.();
      callbacks.onPlay(card);
    });

    actions.append(remixBtn, playBtn);
    media.appendChild(actions);
    media.addEventListener("click", () => {
      if (!disabled) callbacks.onPlay(card);
    });

    // Quiet below-canvas Plan A typography
    const body = document.createElement("div");
    body.className = "welcome-remix-body pm-card-meta";

    const title = document.createElement("div");
    title.className = "welcome-remix-title pm-card-title";
    title.textContent = isEn ? card.name : card.nameZh;

    const sub = document.createElement("div");
    sub.className = "welcome-remix-tag pm-card-sub";
    const dimLabel = engineShortDimensionLabel(card.engineId);
    const rawGenre = isEn ? (card.genreEn ?? card.genre) : card.genre;
    const cleanGenre = rawGenre.replace(new RegExp(`^${dimLabel}\\s*[·\\-]?\\s*`, "i"), "").trim() || rawGenre;
    sub.textContent = `${dimLabel} · ${cleanGenre}`;

    body.append(title, sub);
    article.append(media, body);
    container.appendChild(article);
  }
}
