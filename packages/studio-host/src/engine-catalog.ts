import {
  findLocalPlayablePilot,
  findStudioTemplate,
  STUDIO_ENGINE_CATALOG,
  routePromptToArchetype,
  type ArchetypeId,
  type PromptRouteDecision,
} from "@pressmake/protocol";
import type { Godot4EngineOptions } from "@pressmake/engine-godot-4";
import type { Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import type { Three3DEngineOptions } from "@pressmake/engine-three-3d";

export { routePromptToArchetype, type ArchetypeId, type PromptRouteDecision };

export interface StudioEnginesOptions {
  phaser?: Phaser2DEngineOptions;
  three?: Three3DEngineOptions;
  godot?: Godot4EngineOptions;
}

export { STUDIO_ENGINE_CATALOG, STUDIO_TEMPLATE_CATALOG, findStudioTemplate,
  type StudioEngineCatalogItem, type StudioTemplateCatalogItem } from "@pressmake/protocol";

export function inferEngineIdForSkeleton(skeletonId?: string): "phaser-2d" | "three-3d" | "godot-4" {
  return findStudioTemplate(skeletonId)?.engineId ?? findLocalPlayablePilot(skeletonId)?.engineId ?? "phaser-2d";
}

export function defaultSkeletonForEngine(engineId: string): string {
  return (STUDIO_ENGINE_CATALOG.find(item => item.engineId === engineId) ?? STUDIO_ENGINE_CATALOG[0]!).defaultSkeletonId;
}

export * from "./engine-plugins.js";
