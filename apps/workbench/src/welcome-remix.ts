import { CANONICAL_TEMPLATE_CATALOG, type CanonicalTemplateSpec } from "@pressmake/protocol";
import { engineDisplayName } from "./state.js";
import type { StudioEngineCatalogItem, StudioTemplateCatalogItem } from "./types.js";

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
  onPlay: (card: WelcomeRemixCardSpec) => void;
  onRemix: (card: WelcomeRemixCardSpec) => void;
}

export const KNOWN_TEMPLATE_COVER_IMAGES: Readonly<Record<string, string>> = {
  "toy-warehouse-night-race": "./media/tpl-toy-warehouse-night-race.webp",
  "alpine-drift": "./media/tpl-alpine-drift.webp",
  "reedlight-post": "./media/tpl-reedlight-post.webp",
  "voxel-arena": "./media/tpl-voxel-arena.png",
  "sunlit-cove": "./media/tpl-sunlit-cove.png",
  "neon-survivor": "./media/tpl-neon-survivor.png",
};

const FEATURED_SKELETON_ORDER: readonly string[] = [
  "sunlit-cove",
  "alpine-drift",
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

export function resolveTemplateCoverImage(
  template: Pick<StudioTemplateCatalogItem, "skeletonId" | "coverImage">,
): string | null {
  if (typeof template.coverImage === "string" && template.coverImage.trim().length > 0) {
    return template.coverImage.trim();
  }
  return KNOWN_TEMPLATE_COVER_IMAGES[template.skeletonId] ?? null;
}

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

export function getWelcomeRemixFilterOptions(godotEnabled: boolean): Array<{ id: WelcomeRemixFilter; label: string }> {
  const base: Array<{ id: WelcomeRemixFilter; label: string }> = [
    { id: "all", label: "精选推荐" },
    { id: "three-3d", label: "3D 精选" },
    { id: "phaser-2d", label: "2D 精选" },
  ];
  if (godotEnabled) {
    base.push({ id: "godot-4", label: "Godot 4" });
  }
  return base;
}

export function renderWelcomeRemixFilters(
  container: HTMLElement | null | undefined,
  activeFilter: WelcomeRemixFilter,
  godotEnabled: boolean,
  onSelect: (nextFilter: WelcomeRemixFilter) => void,
): void {
  if (!container) return;
  container.replaceChildren();
  for (const option of getWelcomeRemixFilterOptions(godotEnabled)) {
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = `welcome-remix-filter-pill${activeFilter === option.id ? " active" : ""}`;
    pill.dataset.remixFilter = option.id;
    pill.setAttribute("aria-pressed", String(activeFilter === option.id));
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
  container.replaceChildren();
  const disabled = Boolean(callbacks.disabled);

  for (const card of cards) {
    const article = document.createElement("article");
    article.className = "welcome-remix-card welcome-quick-card";
    article.dataset.remixSkeleton = card.skeletonId;
    article.dataset.quickSkeleton = card.skeletonId;
    article.dataset.remixEngine = card.engineId;

    const media = document.createElement("div");
    media.className = "welcome-remix-media";
    if (card.coverImage) {
      const img = document.createElement("img");
      img.className = "welcome-remix-thumb";
      img.src = card.coverImage;
      img.alt = `${card.nameZh}实机画面`;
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
    const badge = document.createElement("span");
    badge.className = "welcome-remix-badge";
    badge.textContent = card.badgeText;
    media.appendChild(badge);

    const body = document.createElement("div");
    body.className = "welcome-remix-body";

    const titleRow = document.createElement("div");
    titleRow.className = "welcome-remix-title-row";
    const title = document.createElement("strong");
    title.className = "welcome-remix-title";
    title.textContent = card.nameZh;
    const tag = document.createElement("span");
    tag.className = "welcome-remix-tag";
    tag.textContent = card.genre;
    titleRow.append(title, tag);

    const desc = document.createElement("p");
    desc.className = "welcome-remix-desc";
    desc.textContent = card.tagline;

    const remixHint = document.createElement("div");
    remixHint.className = "welcome-remix-prompt-preview";
    remixHint.title = card.remixPrompt;
    remixHint.textContent = `✨ 改编灵感：${card.remixPrompt}`;

    const actions = document.createElement("div");
    actions.className = "welcome-remix-actions";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "outline-btn welcome-remix-play-btn welcome-quick-play-cta";
    playBtn.dataset.quickEngine = card.engineId;
    playBtn.dataset.quickSkeleton = card.skeletonId;
    playBtn.dataset.quickName = card.name;
    playBtn.dataset.remixAction = "play";
    playBtn.disabled = disabled;
    playBtn.textContent = "试玩";
    playBtn.addEventListener("click", () => callbacks.onPlay(card));

    const remixBtn = document.createElement("button");
    remixBtn.type = "button";
    remixBtn.className = "primary-btn welcome-remix-cta";
    remixBtn.dataset.quickEngine = card.engineId;
    remixBtn.dataset.quickSkeleton = card.skeletonId;
    remixBtn.dataset.quickName = card.name;
    remixBtn.dataset.remixPrompt = card.remixPrompt;
    remixBtn.dataset.remixAction = "remix";
    remixBtn.disabled = disabled;
    remixBtn.textContent = "一键 Remix";
    remixBtn.addEventListener("click", () => callbacks.onRemix(card));

    actions.append(playBtn, remixBtn);
    body.append(titleRow, desc, remixHint, actions);
    article.append(media, body);
    container.appendChild(article);
  }
}
