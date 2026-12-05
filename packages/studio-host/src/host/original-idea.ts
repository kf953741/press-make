import {
  AssetPlanItemSchema, DirectorSpecSchema, OriginalIdeaDirectionSchema, type EnhancePromptResult,
} from "@pressmake/protocol";
import { z } from "zod";
import {
  planFastFirstPlayable,
  projectFastPlanToOriginalIdeaDirection,
  type FastFirstPlayableDirectorInput,
  type FastFirstPlayablePlan,
} from "../director/fast-first-playable-director.js";

const ProductionBriefSchema = z.object({
  expandedPrompt: z.string().trim().min(1),
  direction: z.unknown().optional(),
});

export function prepareOriginalIdea(result: EnhancePromptResult): EnhancePromptResult & {
  engineId: NonNullable<EnhancePromptResult["engineId"]>;
} {
  const output = result.enhancedPrompt;
  let expandedPrompt = output;
  let direction: EnhancePromptResult["direction"];
  if (output.startsWith("{")) {
    const brief = ProductionBriefSchema.parse(JSON.parse(output));
    expandedPrompt = brief.expandedPrompt;
    direction = readDirectorDirection(brief.direction);
  }
  const explicit = explicitEngine(result.originalPrompt);
  const dimension = /(?:\b3d\b|三维|第一人称|第三人称)/i.test(result.originalPrompt) ? "3d" : "2d";
  const engineId = explicit ?? ((direction?.dimension ?? dimension) === "3d" ? "three-3d" : "phaser-2d");
  return { ...result, enhancedPrompt: expandedPrompt, engineId, ...(direction ? { direction } : {}) };
}

/**
 * Lightweight zero-LLM fast first-playable entry point for StudioHost / creation flows.
 * Produces a deterministic `FastFirstPlayablePlan` in <10ms alongside the legacy-compatible
 * `EnhancePromptResult` projection, deferring long-form design docs asynchronously.
 */
export function prepareFastOriginalIdea(input: FastFirstPlayableDirectorInput): {
  readonly plan: FastFirstPlayablePlan;
  readonly result: EnhancePromptResult & { engineId: NonNullable<EnhancePromptResult["engineId"]> };
} {
  const plan = planFastFirstPlayable(input);
  const direction = projectFastPlanToOriginalIdeaDirection(plan);
  return {
    plan,
    result: {
      originalPrompt: plan.intentRecord.rawPrompt,
      enhancedPrompt: plan.firstPlayablePromptBlock,
      engineId: plan.engineId,
      direction,
      provider: "local-fast-director",
      modelId: "deterministic-v2b",
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    },
  };
}

/** Decode the routing fields separately from optional authoring details. */
function readDirectorDirection(value: unknown): EnhancePromptResult["direction"] {
  const parsed = z.record(z.unknown()).safeParse(value);
  if (!parsed.success) return undefined;
  const data = parsed.data;
  const textList = (field: unknown) => Array.isArray(field)
    ? field.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : typeof field === "string" && field.trim() ? [field] : [];
  const directorData = z.record(z.unknown()).safeParse(data.directorSpec);
  const directorSpec: Record<string, unknown> = {};
  if (directorData.success) {
    for (const key of ["openingShot", "paletteAndLighting", "feelAndSecondaryMotion", "moduleContract"] as const) {
      const text = directorData.data[key];
      if (typeof text === "string" && text.trim()) directorSpec[key] = text;
    }
    for (const key of ["landmarksAndLife", "distinctSilhouettes", "verificationChecklist"] as const) {
      directorSpec[key] = textList(directorData.data[key]);
    }
    const assets = directorData.data.assetPlan;
    if (Array.isArray(assets)) {
      directorSpec.assetPlan = assets.slice(0, 64).flatMap((asset) => {
        const data = z.record(z.unknown()).safeParse(asset);
        if (!data.success) return [];
        const item = data.data;
        const candidate = AssetPlanItemSchema.safeParse({
          ...item, targetPath: item.targetPath ?? item.path ?? item.filePath,
        });
        return candidate.success ? [candidate.data] : [];
      });
    }
    if (typeof directorData.data.genreAnchor === "string" && directorData.data.genreAnchor.trim()) {
      directorSpec.genreAnchor = { nativeFun: directorData.data.genreAnchor };
    }
    for (const key of ["genreAnchor", "progressionArc"] as const) {
      const field = DirectorSpecSchema.shape[key].safeParse(directorData.data[key]);
      if (field.success && field.data) directorSpec[key] = field.data;
    }
  }
  const genreAnchor = DirectorSpecSchema.shape.genreAnchor.safeParse(directorSpec.genreAnchor);
  const direction = OriginalIdeaDirectionSchema.safeParse({
    title: typeof data.title === "string" && data.title.trim() ? data.title.trim().slice(0, 80) : "原创游戏",
    dimension: data.dimension,
    gameplay: data.gameplay,
    playerAction: data.playerAction ?? (genreAnchor.success ? genreAnchor.data?.nativeFun : undefined),
    outcome: data.outcome ?? (genreAnchor.success ? genreAnchor.data?.outcome : undefined),
    requirements: textList(data.requirements),
    references: textList(data.references),
    directorSpec,
  });
  return direction.success ? direction.data : undefined;
}

function explicitEngine(prompt: string) {
  for (const clause of prompt.split(/[，。；！？,;!?\n]/u)) {
    if (/不(?:要|用|使用)|别用|禁止|无需|\b(?:don't|do not|without|avoid)\b/iu.test(clause)) continue;
    const request = clause.match(
      /^(?:\s*(?:请|帮我|please)\s*)*\s*(?:使用|用|选用|基于|use\b|build (?:it )?(?:with|in)\b)\s*(godot\b|phaser\b|three(?:\.js)?\b)/iu,
    ) ?? clause.match(
      /(?:用|使用|选用|引擎\s*[:：])\s*(godot|phaser|three(?:\.js)?)(?:\s*4(?:\.\d+)?\b)?\s*(?:制作|开发|实现|做|$)/iu,
    ) ?? clause.match(
      /^\s*(?:请\s*)?(?:做|制作|开发|创建)\s*(?:一款|一个|个)?\s*(godot\b|phaser\b|three\.js\b)(?!\s*(?:风格|海报|界面))/iu,
    );
    switch (request?.[1]?.toLowerCase()) {
      case "godot": return "godot-4";
      case "phaser": return "phaser-2d";
      case "three":
      case "three.js": return "three-3d";
    }
  }
  return undefined;
}
