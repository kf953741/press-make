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
  blankSkeletonId: string;
  blankProjectName: string;
  blankTagline: string;
  requiresLocalRuntime: boolean;
}

export const STUDIO_ENGINE_CATALOG: readonly StudioEngineCatalogItem[] = [
  {
    engineId: "phaser-2d",
    displayName: "Phaser 2D",
    tagline: "内置 Sunlit Cove 2D 航海示例，创建后免 Key 即可试玩调参",
    defaultSkeletonId: "sunlit-cove",
    defaultProjectName: "Sunlit Cove",
    blankSkeletonId: "blank",
    blankProjectName: "My 2D Game",
    blankTagline: "纯净 Phaser 3 空白画布骨架，无预设玩法与素材，适合从零创作",
    requiresLocalRuntime: false,
  },
  {
    engineId: "three-3d",
    displayName: "Three.js 3D",
    tagline: "内置 Skyward Drift 3D 滑翔示例，支持 3D 点选与实时调参",
    defaultSkeletonId: "skyward-drift",
    defaultProjectName: "Skyward Drift",
    blankSkeletonId: "blank",
    blankProjectName: "My 3D Game",
    blankTagline: "纯净 Three.js WebGL 空白场景骨架，无预设关卡，自由搭建 3D 玩法",
    requiresLocalRuntime: false,
  },
  {
    engineId: "godot-4",
    displayName: "Godot 4",
    tagline: "内置 Lantern Hopper 示例（需本机 Godot 4.3+ 与 17 MB Web 模板）",
    defaultSkeletonId: "lantern-hopper",
    defaultProjectName: "Lantern Hopper",
    blankSkeletonId: "blank",
    blankProjectName: "My Godot Game",
    blankTagline: "纯净 Godot 4.3+ Compatibility 空白工程，随时用 AI 或本地 Godot 编辑",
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
