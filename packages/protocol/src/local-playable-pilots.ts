import { z } from "zod";
import type { ArtRecipeFamilyId } from "./art-recipe.js";
import type { StudioEngineId } from "./catalog.js";

export const LOCAL_RULE_PUZZLE_SKELETON_ID = "clockwork-puzzle-pilot" as const;
export const LOCAL_HARBOR_POST_SKELETON_ID = "harbor-post-pilot" as const;

export const LOCAL_PLAYABLE_PILOT_SKELETON_IDS = [
  LOCAL_RULE_PUZZLE_SKELETON_ID,
  LOCAL_HARBOR_POST_SKELETON_ID,
] as const;

export const LocalPlayablePilotSkeletonIdSchema = z.enum(LOCAL_PLAYABLE_PILOT_SKELETON_IDS);
export type LocalPlayablePilotSkeletonId = z.infer<typeof LocalPlayablePilotSkeletonIdSchema>;

export const LocalRulePuzzlePresetIdSchema = z.enum(["puzzle-box", "brass-clock"]);
export type LocalRulePuzzlePresetId = z.infer<typeof LocalRulePuzzlePresetIdSchema>;

export const LocalHarborPostPresetIdSchema = z.enum(["harbor-delivery"]);
export type LocalHarborPostPresetId = z.infer<typeof LocalHarborPostPresetIdSchema>;

export const LocalPlayablePilotPresetIdSchema = z.enum([
  "puzzle-box",
  "brass-clock",
  "harbor-delivery",
]);
export type LocalPlayablePilotPresetId = z.infer<typeof LocalPlayablePilotPresetIdSchema>;

export interface LocalPlayablePilotSpec {
  readonly skeletonId: LocalPlayablePilotSkeletonId;
  readonly engineId: StudioEngineId;
  readonly presetIds: readonly LocalPlayablePilotPresetId[];
  readonly artRecipeFamily: ArtRecipeFamilyId;
  readonly defaultSceneId: string;
  readonly defaultTitleZh: string;
  readonly defaultTitleEn: string;
  readonly welcomeExampleZh: string;
  readonly welcomeExampleEn: string;
  readonly bootstrappingLabelZh: string;
  readonly readyHintZh: string;
}

export const ClockworkLocalPlayablePlanMetadataSchema = z
  .object({
    eligible: z.literal(true),
    engineId: z.literal("three-3d"),
    skeletonId: z.literal(LOCAL_RULE_PUZZLE_SKELETON_ID),
    presetId: LocalRulePuzzlePresetIdSchema,
    artRecipeFamily: z.literal("tactile-clockwork-diorama"),
    title: z.string().trim().min(1).max(80),
  })
  .strict();
export type ClockworkLocalPlayablePlanMetadata = z.infer<
  typeof ClockworkLocalPlayablePlanMetadataSchema
>;

export const HarborPostLocalPlayablePlanMetadataSchema = z
  .object({
    eligible: z.literal(true),
    engineId: z.literal("three-3d"),
    skeletonId: z.literal(LOCAL_HARBOR_POST_SKELETON_ID),
    presetId: LocalHarborPostPresetIdSchema,
    artRecipeFamily: z.literal("kinetic-arcade-coastal"),
    title: z.string().trim().min(1).max(80),
  })
  .strict();
export type HarborPostLocalPlayablePlanMetadata = z.infer<
  typeof HarborPostLocalPlayablePlanMetadataSchema
>;

export const LocalPlayablePlanMetadataSchema = z.discriminatedUnion("skeletonId", [
  ClockworkLocalPlayablePlanMetadataSchema,
  HarborPostLocalPlayablePlanMetadataSchema,
]);
export type LocalPlayablePlanMetadata = z.infer<typeof LocalPlayablePlanMetadataSchema>;

/**
 * Closed static catalog of internal zero-key offline playable pilots shared across
 * Studio Host, Engine Adapters, and Quiet Workbench (no runtime remote registration).
 */
export const LOCAL_PLAYABLE_PILOTS: Readonly<
  Record<LocalPlayablePilotSkeletonId, LocalPlayablePilotSpec>
> = Object.freeze({
  [LOCAL_RULE_PUZZLE_SKELETON_ID]: Object.freeze({
    skeletonId: LOCAL_RULE_PUZZLE_SKELETON_ID,
    engineId: "three-3d" as const,
    presetIds: Object.freeze(["puzzle-box", "brass-clock"] as const),
    artRecipeFamily: "tactile-clockwork-diorama" as const,
    defaultSceneId: "main",
    defaultTitleZh: "黄铜机关盒",
    defaultTitleEn: "Brass Puzzle Box",
    welcomeExampleZh: "做个旋转齿轮打开机关盒的游戏",
    welcomeExampleEn: "make a game where you rotate gears to open a puzzle box",
    bootstrappingLabelZh: "机关解谜",
    readyHintZh: "点击开始即可试玩。也可以点选齿轮来改颜色和大小，或调整镜头。",
  }),
  [LOCAL_HARBOR_POST_SKELETON_ID]: Object.freeze({
    skeletonId: LOCAL_HARBOR_POST_SKELETON_ID,
    engineId: "three-3d" as const,
    presetIds: Object.freeze(["harbor-delivery"] as const),
    artRecipeFamily: "kinetic-arcade-coastal" as const,
    defaultSceneId: "main",
    defaultTitleZh: "港湾送信",
    defaultTitleEn: "Harbor Post",
    welcomeExampleZh: "做一个 3D 港湾送信小游戏，开小艇过浮标，把信送到码头",
    welcomeExampleEn:
      "Make a 3D harbor mail delivery game where I steer a small boat through buoys and deliver a letter to the dock.",
    bootstrappingLabelZh: "港湾送信",
    readyHintZh: "点击开始即可开船过浮标送信。停在泊位时也可以点选小艇改颜色，或把镜头拉远一点。",
  }),
});

export function isLocalPlayablePilotSkeleton(
  skeletonId?: string | null,
): skeletonId is LocalPlayablePilotSkeletonId {
  return (
    typeof skeletonId === "string" &&
    Object.prototype.hasOwnProperty.call(LOCAL_PLAYABLE_PILOTS, skeletonId)
  );
}

export function findLocalPlayablePilot(
  skeletonId?: string | null,
): LocalPlayablePilotSpec | undefined {
  if (!isLocalPlayablePilotSkeleton(skeletonId)) return undefined;
  return LOCAL_PLAYABLE_PILOTS[skeletonId];
}

export function parseLocalPlayablePlanMetadata(value: unknown): LocalPlayablePlanMetadata | null {
  const parsed = LocalPlayablePlanMetadataSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function isClockworkLocalPlayableMetadata(
  meta: LocalPlayablePlanMetadata,
): meta is ClockworkLocalPlayablePlanMetadata {
  return meta.skeletonId === LOCAL_RULE_PUZZLE_SKELETON_ID;
}

export function isHarborPostLocalPlayableMetadata(
  meta: LocalPlayablePlanMetadata,
): meta is HarborPostLocalPlayablePlanMetadata {
  return meta.skeletonId === LOCAL_HARBOR_POST_SKELETON_ID;
}
