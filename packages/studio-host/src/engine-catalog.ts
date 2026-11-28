import type { Godot4EngineOptions } from "@pressmake/engine-godot-4";
import type { Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import type { Three3DEngineOptions } from "@pressmake/engine-three-3d";

export interface StudioEnginesOptions {
  phaser?: Phaser2DEngineOptions;
  three?: Three3DEngineOptions;
  godot?: Godot4EngineOptions;
}

export interface StudioEngineCatalogItem {
  engineId: "phaser-2d" | "three-3d" | "godot-4";
  displayName: string;
  tagline: string;
  defaultSkeletonId: string;
  defaultProjectName: string;
  requiresLocalRuntime: boolean;
}

export const STUDIO_ENGINE_CATALOG: readonly StudioEngineCatalogItem[] = [
  {
    engineId: "phaser-2d",
    displayName: "Phaser 2D",
    tagline: "零依赖 2D Web 游戏（内置 Sunlit Cove 模板，开箱即玩）",
    defaultSkeletonId: "sunlit-cove",
    defaultProjectName: "Sunlit Cove",
    requiresLocalRuntime: false,
  },
  {
    engineId: "three-3d",
    displayName: "Three.js 3D",
    tagline: "零依赖 3D WebGL 轻游戏（内置 Skyward Drift 滑翔模板 + 3D 点选）",
    defaultSkeletonId: "skyward-drift",
    defaultProjectName: "Skyward Drift",
    requiresLocalRuntime: false,
  },
  {
    engineId: "godot-4",
    displayName: "Godot 4",
    tagline: "跨端 2D/3D 引擎（本机 Godot 4.3+ + 17 MB Web 导出 + 自动试玩门禁）",
    defaultSkeletonId: "lantern-hopper",
    defaultProjectName: "Lantern Hopper",
    requiresLocalRuntime: true,
  },
] as const;

export function inferEngineIdForSkeleton(skeletonId?: string): "phaser-2d" | "three-3d" | "godot-4" {
  if (skeletonId === "skyward-drift") return "three-3d";
  if (skeletonId === "lantern-hopper") return "godot-4";
  return "phaser-2d";
}

export function defaultSkeletonForEngine(engineId: string): string {
  if (engineId === "three-3d") return "skyward-drift";
  if (engineId === "godot-4") return "lantern-hopper";
  return "sunlit-cove";
}
