import {
  CANONICAL_TEMPLATE_CATALOG,
  LOCAL_HARBOR_POST_SKELETON_ID,
  LOCAL_PLAYABLE_PILOTS,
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
  aspect: "16:9" | "9:16";
  tagline: string;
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

const HARBOR_PILOT_SPEC = LOCAL_PLAYABLE_PILOTS[LOCAL_HARBOR_POST_SKELETON_ID];

export const HARBOR_POST_PILOT_TEMPLATE: StudioTemplateCatalogItem & {
  readonly initialPromptZh: string;
  readonly initialPromptEn: string;
} = Object.freeze({
  skeletonId: LOCAL_HARBOR_POST_SKELETON_ID,
  engineId: "three-3d" as const,
  name: HARBOR_PILOT_SPEC.defaultTitleEn,
  nameZh: HARBOR_PILOT_SPEC.defaultTitleZh,
  genre: "轻艇航行 · 浮标投递",
  aspect: "16:9" as const,
  tagline: "开小艇穿梭浮标、把信送到港湾码头，离线零配置即玩",
  defaultSceneId: HARBOR_PILOT_SPEC.defaultSceneId,
  coverImage: KNOWN_TEMPLATE_COVER_IMAGES[LOCAL_HARBOR_POST_SKELETON_ID]!,
  palette: ["#1E4E6E", "#2E86AB", "#F59E0B"] as const,
  highlights: ["3D 轻艇航行", "浮标投递", "离线即玩"] as const,
  starterPromptRecipes: [
    "把小艇改成红白帆船配色，加入海鸥与更明媚的晨光海湾",
  ] as const,
  initialPromptZh: HARBOR_PILOT_SPEC.welcomeExampleZh,
  initialPromptEn: HARBOR_PILOT_SPEC.welcomeExampleEn,
});

export function getHarborPilotInitialPrompt(locale: WorkbenchLocale = "zh-CN"): string {
  return locale === "en-US" ? HARBOR_POST_PILOT_TEMPLATE.initialPromptEn : HARBOR_POST_PILOT_TEMPLATE.initialPromptZh;
}

const FEATURED_SKELETON_ORDER: readonly string[] = [
  LOCAL_HARBOR_POST_SKELETON_ID,
  "unbound-nightline",
  "toy-warehouse-night-race",
  "alpine-drift",
  "reedlight-post",
  "neon-survivor",
  "sunlit-cove",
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
    aspect: spec.aspect,
    tagline: spec.tagline,
    defaultSceneId: spec.defaultSceneId,
    ...(spec.coverImage ? { coverImage: spec.coverImage } : {}),
    palette: spec.palette,
    highlights: spec.highlights,
    starterPromptRecipes: spec.starterPromptRecipes,
  }));
}

/**
 * Deduplicated selectable template catalog including the offline Harbor Post 3D pilot card.
 * Excludes blank starters; includes Godot templates only when `godotEnabled` is true.
 */
export function collectSelectableTemplates(
  catalog?: readonly StudioEngineCatalogItem[],
  godotEnabled = false,
): StudioTemplateCatalogItem[] {
  const base = collectBaseTemplates(catalog).filter((tpl) => godotEnabled || tpl.engineId !== "godot-4");
  const merged: StudioTemplateCatalogItem[] = [];
  const seen = new Set<string>();
  for (const tpl of [HARBOR_POST_PILOT_TEMPLATE, ...base]) {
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
  const locale: WorkbenchLocale = options.locale ?? "zh-CN";
  const templates = collectSelectableTemplates(options.catalog, godotEnabled);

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
      ...(tpl.skeletonId === LOCAL_HARBOR_POST_SKELETON_ID
        ? { initialPrompt: getHarborPilotInitialPrompt(locale) }
        : {}),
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
          media.prepend(buildCoverFallback(card));
        }
      });
      media.appendChild(img);
    } else {
      media.appendChild(buildCoverFallback(card));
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
    const cleanGenre = card.genre.replace(new RegExp(`^${dimLabel}\\s*[·\\-]?\\s*`, "i"), "").trim() || card.genre;
    sub.textContent = `${dimLabel} · ${cleanGenre}`;

    body.append(title, sub);
    article.append(media, body);
    container.appendChild(article);
  }
}
