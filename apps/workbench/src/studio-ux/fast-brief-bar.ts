import {
  ART_RECIPE_PRESETS,
  resolveArtRecipeForPrompt,
  type ArtRecipeFamilyId,
} from "@pressmake/protocol";
import {
  DEFAULT_WORKBENCH_LOCALE,
  I18N_DICTIONARIES,
  type I18nKey,
  type I18nParams,
  type WorkbenchLocale,
} from "../i18n.js";
import type { FastFirstPlayablePlanResponse } from "../types.js";

export interface ArtRecipeUiCopy {
  readonly shortName: string;
  readonly description: string;
}

const ART_RECIPE_FAMILY_I18N_KEYS: Readonly<
  Record<ArtRecipeFamilyId, { readonly name: I18nKey; readonly desc: I18nKey }>
> = {
  "sunlit-craft-ceramic": {
    name: "artRecipe.family.sunlit-craft-ceramic.name",
    desc: "artRecipe.family.sunlit-craft-ceramic.desc",
  },
  "kinetic-arcade-coastal": {
    name: "artRecipe.family.kinetic-arcade-coastal.name",
    desc: "artRecipe.family.kinetic-arcade-coastal.desc",
  },
  "tactile-clockwork-diorama": {
    name: "artRecipe.family.tactile-clockwork-diorama.name",
    desc: "artRecipe.family.tactile-clockwork-diorama.desc",
  },
  "atmospheric-twilight-noir": {
    name: "artRecipe.family.atmospheric-twilight-noir.name",
    desc: "artRecipe.family.atmospheric-twilight-noir.desc",
  },
};

export function translateArtRecipeCopy(
  locale: WorkbenchLocale | undefined,
  key: I18nKey,
  params?: I18nParams,
): string {
  const resolvedLocale = locale ?? DEFAULT_WORKBENCH_LOCALE;
  const dict = I18N_DICTIONARIES[resolvedLocale] ?? I18N_DICTIONARIES[DEFAULT_WORKBENCH_LOCALE];
  const template = dict[key] ?? I18N_DICTIONARIES[DEFAULT_WORKBENCH_LOCALE][key];
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

export function getArtRecipeUiCopy(
  family: ArtRecipeFamilyId,
  locale: WorkbenchLocale = DEFAULT_WORKBENCH_LOCALE,
): ArtRecipeUiCopy {
  const keys = ART_RECIPE_FAMILY_I18N_KEYS[family];
  return {
    shortName: translateArtRecipeCopy(locale, keys.name),
    description: translateArtRecipeCopy(locale, keys.desc),
  };
}

export function getArtRecipeShortName(
  family: ArtRecipeFamilyId,
  locale: WorkbenchLocale = DEFAULT_WORKBENCH_LOCALE,
): string {
  return getArtRecipeUiCopy(family, locale).shortName;
}

export const ART_RECIPE_UI_COPY: Readonly<Record<ArtRecipeFamilyId, ArtRecipeUiCopy>> = {
  "sunlit-craft-ceramic": getArtRecipeUiCopy("sunlit-craft-ceramic", DEFAULT_WORKBENCH_LOCALE),
  "kinetic-arcade-coastal": getArtRecipeUiCopy("kinetic-arcade-coastal", DEFAULT_WORKBENCH_LOCALE),
  "tactile-clockwork-diorama": getArtRecipeUiCopy("tactile-clockwork-diorama", DEFAULT_WORKBENCH_LOCALE),
  "atmospheric-twilight-noir": getArtRecipeUiCopy("atmospheric-twilight-noir", DEFAULT_WORKBENCH_LOCALE),
};

export const ART_RECIPE_SHORT_NAMES: Readonly<Record<ArtRecipeFamilyId, string>> = {
  "sunlit-craft-ceramic": ART_RECIPE_UI_COPY["sunlit-craft-ceramic"].shortName,
  "kinetic-arcade-coastal": ART_RECIPE_UI_COPY["kinetic-arcade-coastal"].shortName,
  "tactile-clockwork-diorama": ART_RECIPE_UI_COPY["tactile-clockwork-diorama"].shortName,
  "atmospheric-twilight-noir": ART_RECIPE_UI_COPY["atmospheric-twilight-noir"].shortName,
};

/**
 * Attach the selected style to the outgoing prompt while preserving the creator's text.
 */
export function applyArtRecipePreferenceToPrompt(
  rawPrompt: string,
  family: ArtRecipeFamilyId | null,
  locale: WorkbenchLocale = DEFAULT_WORKBENCH_LOCALE,
): string {
  const base = rawPrompt.trim();
  if (!base || !family) return base;
  const preference = translateArtRecipeCopy(locale, "artRecipe.promptSuffix", {
    name: getArtRecipeShortName(family, locale),
  });
  return base.endsWith(preference) ? base : base + preference;
}

/**
 * Pure protocol-level deterministic helper kept for silent director planning.
 */
export function buildLocalFallbackFastPlan(
  rawPrompt: string,
  preferredArtRecipeFamily?: ArtRecipeFamilyId,
): FastFirstPlayablePlanResponse {
  const prompt = rawPrompt.trim();
  const recipe = preferredArtRecipeFamily
    ? ART_RECIPE_PRESETS[preferredArtRecipeFamily]
    : resolveArtRecipeForPrompt(prompt);
  const clauses = prompt
    .split(/[，。；！？,;!?\n]+/u)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  const hasDriving = /卡丁车|赛车|漂移|氮气|赛道|\b(?:kart|racing|drift)\b/iu.test(prompt);
  const hasTactile = /陶艺|陶轮|黏土|粘土|捏陶|拉坯|上釉|\b(?:pottery|ceramic|clay|sculpt)\b/iu.test(prompt);
  const hasPuzzle = /座钟|齿轮|机关盒|发条|解谜|\b(?:clockwork|gear|puzzle\s*box)\b/iu.test(prompt);
  const packs: Array<"action-driving" | "tactile-object-studio" | "rule-puzzle-mechanics"> = [];
  if (hasDriving) packs.push("action-driving");
  if (hasTactile) packs.push("tactile-object-studio");
  if (hasPuzzle) packs.push("rule-puzzle-mechanics");
  const isDeferredScope =
    /(?:\d+|[三四五六七八九十两])\s*(?:个|条|张|座|首)?[\u4e00-\u9fff]{0,6}(?:关卡|关|赛道|地图|章节)|完整战役|开放世界|多人联机/iu.test(
      prompt,
    );

  const explicitRequirements = clauses.map((clause, idx) => {
    const isDeferred =
      /(?:\d+|[三四五六七八九十两])\s*(?:个|条|张|座|首)?[\u4e00-\u9fff]{0,6}(?:关卡|关|赛道|地图|章节)|完整战役|开放世界|多人联机/iu.test(
        clause,
      );
    return {
      id: `req-${idx + 1}`,
      category: /不要|禁止|别用|无需|\bwithout\b/iu.test(clause)
        ? "exclusion"
        : isDeferred
          ? "scope"
          : "action",
      text: clause.slice(0, 220),
      mustPreserve: true as const,
      deliveredInFirstPlayable: !isDeferred,
      ...(isDeferred ? { deferredPhaseNote: "首版先交付完整核心切片，后续阶段按原范围扩展。" } : {}),
    };
  });

  const deferredIds = explicitRequirements
    .filter((r) => !r.deliveredInFirstPlayable)
    .map((r) => r.id);

  return {
    schemaVersion: 1,
    planningMode: "local_deterministic",
    routingDurationMs: 0.5,
    engineId: /2d|像素|横版|俯视/iu.test(prompt) ? "phaser-2d" : "three-3d",
    dimension: /2d|像素|横版|俯视/iu.test(prompt) ? "2d" : "3d",
    creationLane:
      packs.length > 0 ? "capability_composition" : "brand_new_rules",
    laneReason:
      packs.length > 0
        ? "匹配内置高质感能力包，直接组合进入快速首玩。"
        : "直接按受控行为模块进入快速首玩。",
    matchedCapabilityPacks: packs,
    capabilityModules: [],
    artRecipeFamily: recipe.family,
    artRecipe: recipe,
    intentRecord: {
      schemaVersion: 1,
      rawPrompt: prompt,
      normalizedTitle: (clauses[0] ?? prompt).slice(0, 36),
      explicitRequirements,
      firstPlayableScope: {
        summary: "首版交付 1 个完整核心玩法闭环（含错误恢复、结果结算与一键重开）。",
        coreAction: clauses[0] ?? prompt,
        primaryOutcome: "明确胜负或达成反馈，支持一键重开",
        errorRecoveryPath: "错误/碰撞/误操作具备清晰提示与可恢复路径",
        restartPath: "一键重开并完整重置状态",
        estimatedFirstPlayableSec: 45,
        milestones: ["initial", "core_action", "error_recovery", "success", "failure", "restart"],
      },
      stagedDelivery: {
        hasDeferredExplicitScope: isDeferredScope && deferredIds.length > 0,
        firstPlayableDeliverables: [
          "核心玩法可玩闭环",
          `画风：${ART_RECIPE_SHORT_NAMES[recipe.family]}`,
        ],
        deferredPhases:
          isDeferredScope && deferredIds.length > 0
            ? [
                {
                  phase: 2,
                  title: "阶段二扩展：兑现多关卡 / 大范围扩展需求",
                  preservedRequirementIds: deferredIds,
                  deliverables: deferredIds.map((id) => `兑现原始需求 ${id}`),
                  reason: "首版聚焦 1 个高质量核心切片，剩余范围保留在后续阶段兑现，绝不悄悄删减。",
                },
              ]
            : [],
      },
      followUpSuggestions: [],
    },
    deferredAsyncDoc: {
      status: "deferred_async",
      blocksFirstPlayable: false,
      triggerPolicy: "after_first_playable_ready",
      plannedSections: ["art_bible", "progression", "qa_matrix"],
      reason: "首版跳过冗长文档直接开做，完整长文档在首玩就绪后异步补全。",
    },
  };
}
