import { CANONICAL_TEMPLATE_CATALOG, routePromptToArchetype } from "@pressmake/protocol";
import type { StudioEngineCatalogItem, StudioTemplateCatalogItem } from "./types.js";

export { routePromptToArchetype };

export const FALLBACK_TEMPLATE_CATALOG: readonly StudioTemplateCatalogItem[] = CANONICAL_TEMPLATE_CATALOG;

export function resolveTemplatesForEngine(
  catalog: readonly StudioEngineCatalogItem[],
  engineId: "phaser-2d" | "three-3d" | "godot-4",
): StudioTemplateCatalogItem[] {
  const matched = catalog.find((e) => e.engineId === engineId);
  if (matched?.templates && matched.templates.length > 0) {
    return [...matched.templates];
  }
  return FALLBACK_TEMPLATE_CATALOG.filter((t) => t.engineId === engineId);
}

export function findCatalogTemplateBySkeleton(
  catalog: readonly StudioEngineCatalogItem[],
  skeletonId?: string,
): StudioTemplateCatalogItem | undefined {
  if (!skeletonId || skeletonId === "blank") return undefined;
  for (const engine of catalog) {
    const found = engine.templates?.find((t) => t.skeletonId === skeletonId);
    if (found) return found;
  }
  return FALLBACK_TEMPLATE_CATALOG.find((t) => t.skeletonId === skeletonId);
}

export function resolveStarterPromptRecipes(
  catalog: readonly StudioEngineCatalogItem[],
  skeletonId?: string,
): string[] {
  const tpl = findCatalogTemplateBySkeleton(catalog, skeletonId);
  if (tpl && tpl.starterPromptRecipes.length > 0) {
    return [...tpl.starterPromptRecipes];
  }
  return [
    "设计一个像素风俯视角地牢冒险游戏，带自动攻击、宝箱掉落与 3 个关卡",
    "做一个 9:16 竖屏节奏躲避小游戏，单指滑动控制角色并配清脆合成音效",
    "创建一个 Three.js 3D 低多边形赛道竞速游戏，带加速垫与计时排行榜",
  ];
}

export function applyStarterPrompt(draft: string, prompt: string, recipes: readonly string[]): string {
  const trimmed = draft.trim();
  if (!trimmed || recipes.includes(trimmed)) return prompt;
  if (draft.split("\n").some((line) => line.trim() === prompt)) return draft;
  return draft + (draft.endsWith("\n") ? "" : "\n") + prompt;
}

export function isPortraitSkeleton(
  catalog: readonly StudioEngineCatalogItem[],
  skeletonId?: string,
): boolean {
  const tpl = findCatalogTemplateBySkeleton(catalog, skeletonId);
  return tpl?.aspect === "9:16";
}
