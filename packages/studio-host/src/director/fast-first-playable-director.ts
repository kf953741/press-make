import { performance } from "node:perf_hooks";
import { z } from "zod";
import {
  ART_RECIPE_PRESETS,
  ArtRecipeFamilyIdSchema,
  ArtRecipeSchema,
  CapabilityModeSchema,
  DeclaredParameterSpecSchema,
  DirectorSpecSchema,
  LOCAL_HARBOR_POST_SKELETON_ID,
  LOCAL_PLAYABLE_PILOTS,
  getArtRecipePreset,
  projectArtRecipeToLookSpec,
  projectArtRecipeToRuntimeBinding,
  resolveArtRecipeForPrompt,
  readArtRecipePromptPreference,
  type ArtRecipe,
  type ArtRecipeCameraComposition,
  type ArtRecipeFamilyId,
  type ArtRecipeOverrides,
  type AssetPlanItem,
  type CapabilityMode,
  type ClockworkLocalPlayablePlanMetadata,
  type DeclaredParameterSpec,
  type DirectorSpec,
  type LocalPlayablePilotSkeletonId,
  type LocalPlayablePilotSpec,
  type LookSpec,
  type OriginalIdeaDirection,
  type ProjectedRuntimeArtRecipeBinding,
} from "@pressmake/protocol";

import { DRIVING_PHYSICS_PARAMETERS, FOLLOW_CAMERA_3C_PARAMETERS, DRIFT_FEEDBACK_PARAMETERS } from "@pressmake/three-runtime/capabilities/action-driving";
import { ORBIT_SHOWCASE_CAMERA_PARAMETERS, TACTILE_MATERIAL_CRAFT_PARAMETERS, SURFACE_SCULPT_PAINT_PARAMETERS } from "@pressmake/three-runtime/capabilities/tactile-object-studio";
import { MECHANISM_GRAPH_PARAMETERS, TURN_TICK_PUZZLE_PARAMETERS } from "@pressmake/three-runtime/capabilities/rule-puzzle-mechanics";
import {
  LOCAL_RULE_PUZZLE_PRESETS,
  LOCAL_RULE_PUZZLE_SKELETON_ID,
  LocalPlayablePlanMetadataSchema,
  LocalRulePuzzlePresetIdSchema,
  matchLocalRulePuzzleGrammar,
  verifyLocalRulePuzzlePlanEligibility,
  type LocalPlayablePlanMetadata,
  type LocalRulePuzzleGrammarMatch,
  type LocalRulePuzzlePresetId,
  type LocalRulePuzzlePresetSpec,
} from "./local-rule-puzzle-preset.js";
import {
  HARBOR_POST_ART_RECIPE,
  HARBOR_POST_CAPABILITY_MODULES,
  HARBOR_POST_DECLARED_PARAMETERS,
  HARBOR_LOCAL_ASSET_PLAN,
  LOCAL_HARBOR_POST_PRESET,
  getLocalPlayablePilotPreset,
  matchLocalHarborPostGrammar,
  matchLocalPlayablePilotGrammar,
  verifyLocalHarborPostPlanEligibility,
  verifyLocalPlayablePilotPlanEligibility,
  type LocalHarborPostGrammarMatch,
  type LocalHarborPostPresetSpec,
  type LocalPlayablePilotGrammarMatch,
  type LocalPlayablePilotPresetSpec,
} from "./local-playable-pilots.js";

export {
  HARBOR_POST_ART_RECIPE,
  HARBOR_POST_CAPABILITY_MODULES,
  HARBOR_POST_DECLARED_PARAMETERS,
  LOCAL_HARBOR_POST_PRESET,
  LOCAL_HARBOR_POST_SKELETON_ID,
  LOCAL_RULE_PUZZLE_PRESETS,
  LOCAL_RULE_PUZZLE_SKELETON_ID,
  LocalPlayablePlanMetadataSchema,
  LocalRulePuzzlePresetIdSchema,
  matchLocalHarborPostGrammar,
  matchLocalPlayablePilotGrammar,
  matchLocalRulePuzzleGrammar,
  verifyLocalHarborPostPlanEligibility,
  verifyLocalPlayablePilotPlanEligibility,
  verifyLocalRulePuzzlePlanEligibility,
  type LocalHarborPostGrammarMatch,
  type LocalHarborPostPresetSpec,
  type LocalPlayablePilotGrammarMatch,
  type LocalPlayablePilotPresetSpec,
  type LocalPlayablePlanMetadata,
  type LocalRulePuzzleGrammarMatch,
  type LocalRulePuzzlePresetId,
  type LocalRulePuzzlePresetSpec,
};

// --- Core Phase 2B Schemas & Types ---

export const CreationLaneSchema = z.enum([
  "capability_composition",
  "hybrid_new_rules",
  "brand_new_rules",
]);
export type CreationLane = z.infer<typeof CreationLaneSchema>;

export const CapabilityPackIdSchema = z.enum([
  "action-driving",
  "tactile-object-studio",
  "rule-puzzle-mechanics",
]);
export type CapabilityPackId = z.infer<typeof CapabilityPackIdSchema>;

export const CAPABILITY_PACK_IDS = CapabilityPackIdSchema.options;

export const ExplicitRequirementCategorySchema = z.enum([
  "genre",
  "action",
  "art_style",
  "engine",
  "scope",
  "control",
  "exclusion",
  "content_count",
]);
export type ExplicitRequirementCategory = z.infer<typeof ExplicitRequirementCategorySchema>;

export const ExplicitRequirementSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    category: ExplicitRequirementCategorySchema,
    text: z.string().min(1).max(240),
    mustPreserve: z.literal(true),
    deliveredInFirstPlayable: z.boolean(),
    deferredPhaseNote: z.string().trim().min(1).max(320).optional(),
  })
  .strict();
export type ExplicitRequirement = z.infer<typeof ExplicitRequirementSchema>;

export const InferredChoiceSchema = z
  .object({
    field: z.string().trim().min(1).max(80),
    value: z.string().trim().min(1).max(200),
    confidence: z.number().finite().min(0).max(1),
    rationale: z.string().trim().min(1).max(320),
  })
  .strict();
export type InferredChoice = z.infer<typeof InferredChoiceSchema>;

export const StagedDeliveryPhaseSchema = z
  .object({
    phase: z.number().int().min(2).max(10),
    title: z.string().trim().min(1).max(120),
    preservedRequirementIds: z.array(z.string().trim().min(1).max(64)).min(1),
    deliverables: z.array(z.string().trim().min(1).max(240)).min(1),
    reason: z.string().trim().min(1).max(320),
  })
  .strict();
export type StagedDeliveryPhase = z.infer<typeof StagedDeliveryPhaseSchema>;

export const IntentRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    rawPrompt: z.string().min(1),
    normalizedTitle: z.string().trim().min(1).max(80),
    explicitRequirements: z.array(ExplicitRequirementSchema),
    inferredChoices: z.array(InferredChoiceSchema),
    firstPlayableScope: z
      .object({
        summary: z.string().trim().min(1).max(360),
        coreAction: z.string().trim().min(1).max(240),
        primaryOutcome: z.string().trim().min(1).max(240),
        errorRecoveryPath: z.string().trim().min(1).max(240),
        restartPath: z.string().trim().min(1).max(240),
        estimatedFirstPlayableSec: z.number().int().positive().max(600),
        milestones: z.array(
          z.enum(["initial", "core_action", "error_recovery", "success", "failure", "restart"]),
        ),
      })
      .strict(),
    stagedDelivery: z
      .object({
        hasDeferredExplicitScope: z.boolean(),
        firstPlayableDeliverables: z.array(z.string().trim().min(1).max(240)).min(1),
        deferredPhases: z.array(StagedDeliveryPhaseSchema),
      })
      .strict(),
    followUpSuggestions: z.array(z.string().trim().min(1).max(240)).max(12),
    pinnedByUser: z.array(z.string().trim().min(1).max(240)).default([]),
  })
  .strict();
export type IntentRecord = z.infer<typeof IntentRecordSchema>;

export const DeferredAsyncDocPlanSchema = z
  .object({
    status: z.literal("deferred_async"),
    blocksFirstPlayable: z.literal(false),
    triggerPolicy: z.literal("after_first_playable_ready"),
    plannedSections: z.array(z.string().trim().min(1).max(120)).min(1),
    reason: z.string().trim().min(1).max(320),
  })
  .strict();
export type DeferredAsyncDocPlan = z.infer<typeof DeferredAsyncDocPlanSchema>;

export const CustomBehaviorModuleBudgetSchema = z
  .object({
    requiresCustomBehaviorModule: z.boolean(),
    maxNewModules: z.number().int().min(0).max(6),
    suggestedModuleIds: z.array(z.string().trim().min(1).max(96)).max(6),
    capabilityMode: CapabilityModeSchema,
    rationale: z.string().trim().min(1).max(320),
  })
  .strict();
export type CustomBehaviorModuleBudget = z.infer<typeof CustomBehaviorModuleBudgetSchema>;

export interface CapabilityPackDescriptor {
  readonly id: CapabilityPackId;
  readonly displayName: string;
  readonly summary: string;
  readonly defaultArtRecipeFamily: ArtRecipeFamilyId;
  readonly moduleIds: readonly string[];
  readonly inputActions: readonly string[];
  readonly declaredParameters: readonly DeclaredParameterSpec[];
}

export type FastDirectorEngineId = "phaser-2d" | "three-3d" | "godot-4";

export interface FastFirstPlayablePlan {
  readonly schemaVersion: 1;
  readonly planningMode: "local_deterministic" | "light_remote_refined";
  readonly routingDurationMs: number;
  readonly engineId: FastDirectorEngineId;
  readonly dimension: "2d" | "3d";
  readonly creationLane: CreationLane;
  readonly laneReason: string;
  readonly intentRecord: IntentRecord;
  readonly matchedCapabilityPacks: readonly CapabilityPackId[];
  readonly capabilityModules: readonly string[];
  readonly customModuleBudget: CustomBehaviorModuleBudget;
  readonly artRecipeFamily: ArtRecipeFamilyId;
  readonly artRecipe: ArtRecipe;
  readonly runtimeArtBinding: ProjectedRuntimeArtRecipeBinding;
  readonly lookSpec: LookSpec;
  readonly threeCameraComposition: ArtRecipeCameraComposition;
  readonly declaredParameters: readonly DeclaredParameterSpec[];
  readonly starterAssetPlan: readonly AssetPlanItem[];
  readonly compactDirectorSpec: DirectorSpec;
  readonly firstPlayablePromptBlock: string;
  readonly deferredAsyncDoc: DeferredAsyncDocPlan;
  readonly localPlayable?: LocalPlayablePlanMetadata;
}

export interface FastFirstPlayableDirectorInput {
  readonly prompt: string;
  readonly engineId?: FastDirectorEngineId;
  readonly artDirectionHint?: string;
  readonly preferredArtRecipeFamily?: ArtRecipeFamilyId;
  readonly projectName?: string;
}

export const LightRemoteEnrichmentPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(80).optional(),
    coreAction: z.string().trim().min(1).max(200).optional(),
    primaryOutcome: z.string().trim().min(1).max(200).optional(),
    errorRecoveryPath: z.string().trim().min(1).max(200).optional(),
    signatureTwist: z.string().trim().min(1).max(220).optional(),
    artRecipeFamily: ArtRecipeFamilyIdSchema.optional(),
    followUpSuggestions: z.array(z.string().trim().min(1).max(200)).max(4).optional(),
  })
  .strict();
export type LightRemoteEnrichmentPatch = z.infer<typeof LightRemoteEnrichmentPatchSchema>;

// --- Canonical 2A Capability Pack Catalog (Parameter-Parity with @pressmake/three-runtime) ---

function parseParams(specs: readonly unknown[]): readonly DeclaredParameterSpec[] {
  return Object.freeze(specs.map((s) => {
    const parsed = DeclaredParameterSpecSchema.parse(s);
    for (const value of Object.values(parsed)) if (Array.isArray(value)) Object.freeze(value);
    return Object.freeze(parsed);
  }));
}

const ACTION_DRIVING_PARAMETERS = parseParams([...DRIVING_PHYSICS_PARAMETERS, ...FOLLOW_CAMERA_3C_PARAMETERS, ...DRIFT_FEEDBACK_PARAMETERS]);
const TACTILE_OBJECT_STUDIO_PARAMETERS = parseParams([...ORBIT_SHOWCASE_CAMERA_PARAMETERS, ...TACTILE_MATERIAL_CRAFT_PARAMETERS, ...SURFACE_SCULPT_PAINT_PARAMETERS]);
const RULE_PUZZLE_MECHANICS_PARAMETERS = parseParams([...MECHANISM_GRAPH_PARAMETERS, ...TURN_TICK_PUZZLE_PARAMETERS]);

const BRAND_NEW_RULES_BASELINE_PARAMETERS = parseParams([
  {
    key: "actionResponseScale",
    label: "核心操作响应速度",
    ownerComponent: "custom-rule-core",
    type: "number",
    unit: "x",
    min: 0.5,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "input"],
    impactScope: "declared_param",
  },
  {
    key: "cameraZoomScale",
    label: "主视口缩放距离",
    ownerComponent: "custom-rule-camera",
    type: "number",
    unit: "x",
    min: 0.6,
    max: 1.6,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["镜头距离", "zoom"],
  },
  {
    key: "feedbackIntensity",
    label: "视听反馈强度",
    ownerComponent: "custom-rule-feedback",
    type: "number",
    unit: "x",
    min: 0,
    max: 2.0,
    step: 0.1,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["effects", "audio"],
    impactScope: "declared_param",
  },
]);

export const CAPABILITY_PACK_CATALOG: Readonly<Record<CapabilityPackId, CapabilityPackDescriptor>> = Object.freeze({
  "action-driving": Object.freeze({
    id: "action-driving",
    displayName: "动作驾驶能力包 (Action & Driving)",
    summary: "固定步长漂移/抓地驾驶物理、3C 低视角追尾镜头与事件驱动火花/氮气视听反馈。",
    defaultArtRecipeFamily: "kinetic-arcade-coastal",
    moduleIds: Object.freeze(["cap.action-driving.physics", "cap.action-driving.follow-camera", "cap.action-driving.drift-feedback"]),
    inputActions: Object.freeze(["throttle", "brake", "steer", "drift", "nitro", "restart"]),
    declaredParameters: ACTION_DRIVING_PARAMETERS,
  }),
  "tactile-object-studio": Object.freeze({
    id: "tactile-object-studio",
    displayName: "静物手作工坊能力包 (Tactile Object Studio)",
    summary: "阻尼展台环绕镜头、陶土/木材/拉丝黄铜材质工艺切换与表面推塑/上釉/撤销交互。",
    defaultArtRecipeFamily: "sunlit-craft-ceramic",
    moduleIds: Object.freeze(["cap.tactile-studio.orbit-camera", "cap.tactile-studio.material-craft", "cap.tactile-studio.sculpt-paint"]),
    inputActions: Object.freeze(["orbit_drag", "orbit_x", "orbit_y", "zoom_delta", "turntable_toggle", "sculpt_push", "sculpt_smooth", "paint_glaze", "undo_stroke", "restart"]),
    declaredParameters: TACTILE_OBJECT_STUDIO_PARAMETERS,
  }),
  "rule-puzzle-mechanics": Object.freeze({
    id: "rule-puzzle-mechanics",
    displayName: "机关与规则解谜能力包 (Rule & Puzzle Mechanics)",
    summary: "齿轮/杠杆/棘轮耦合状态图、卡死检测、步数与撤回恢复闭环以及 2D/3D 统一投影。",
    defaultArtRecipeFamily: "tactile-clockwork-diorama",
    moduleIds: Object.freeze(["cap.rule-puzzle.mechanism-graph", "cap.rule-puzzle.turn-controller"]),
    inputActions: Object.freeze(["select_next", "select_prev", "actuate_primary", "actuate:<nodeId>", "undo_move", "restart"]),
    declaredParameters: RULE_PUZZLE_MECHANICS_PARAMETERS,
  }),
});

// --- Deterministic Clause Analysis & Intent Extraction ---

const NEGATION_RE =
  /不(?:要|用|使用|含|加|带)|别用|禁止|无需|不要出现|明确不要|\b(?:don't|do\s+not|without|avoid|exclude|no)\b/iu;
const BACKGROUND_REFERENCE_RE =
  /(?:墙上|海报|挂画|贴着|背景里|类似.*但不是|只是比喻|\b(?:poster|wallpaper|on the wall|metaphor)\b)/iu;

const EXPLICIT_ENGINE_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly engineId: FastDirectorEngineId }> = [
  { pattern: /(?:使用|用|选用|基于|引擎\s*[:：]|use\b|build\s+(?:it\s+)?(?:with|in)\b)\s*godot\b/iu, engineId: "godot-4" },
  { pattern: /\bgodot\s*4(?:\.\d+)?\b/iu, engineId: "godot-4" },
  { pattern: /(?:使用|用|选用|基于|引擎\s*[:：]|use\b|build\s+(?:it\s+)?(?:with|in)\b)\s*phaser\b/iu, engineId: "phaser-2d" },
  { pattern: /(?:使用|用|选用|基于|引擎\s*[:：]|use\b|build\s+(?:it\s+)?(?:with|in)\b)\s*three(?:\.js)?\b/iu, engineId: "three-3d" },
];

const THREE_D_CUE = /(?:\b3d\b|三维|第一人称|第三人称|座钟|陶轮|陶艺|黏土|粘土|金缮|高架|屋顶|月面|星轨|卡丁车|折纸.*小岛|机关盒)/iu;
const TWO_D_EXPLICIT_CUE = /(?:\b2d\b|二维|横版|竖屏|俯视|侧视|像素|版画|水墨|剪纸|图像小说|棋盘|书信)/iu;

// Pure capability pack cues
const DRIVING_CORE_CUE =
  /卡丁车|赛车|漂移|氮气|赛道|计时赛|拉力赛|公路赛|飙车|\b(?:kart|karting|racing|drift\s*car|circuit\s*race|time\s*trial)\b/iu;
const DRIVING_HYBRID_CUE =
  /(?:月面小车|探测车|低重力.*(?:运|送)|易碎.*(?:球|货)|屋顶.*送信|助跑跳过.*空隙|自行车送花|\b(?:moon\s*rover|low[- ]gravity.*cargo|rooftop.*(?:courier|post|delivery))\b)/iu;

const TACTILE_CORE_CUE =
  /陶艺|陶轮|黏土|粘土|捏陶|拉坯|坯体|上釉|试釉|烧制|陶器|瓷器|茶杯.*拉坯|陶瓷.*展示|\b(?:pottery|ceramic|clay\s*wheel|wheel[- ]thrown|glaze|kiln|sculpt(?:ing)?\s*vessel)\b/iu;
const TACTILE_HYBRID_CUE =
  /(?:金缮|补瓷|裂纹.*涂金|烘干火候|刻纹.*评分|火候控制|\b(?:kintsugi|crack\s*repair|kiln\s*heat\s*control)\b)/iu;

const PUZZLE_CORE_CUE =
  /黄铜座钟|座钟|修钟|齿轮.*啮合|发条.*(?:解谜|回廊|座钟|机关盒)|机关盒|棘轮|推箱.*压力板|黄铜配重块|\b(?:clockwork|gearbox|escapement|puzzle\s*box|mechanism\s*puzzle)\b/iu;
const PUZZLE_HYBRID_CUE =
  /(?:折光小岛|折纸.*小岛|折桥.*(?:卡位|灯塔)|星轨苗圃|旋转.*轨道.*光.*开花|水电站.*(?:排水闸|配电台)|镜面航标灯塔|\b(?:fold.*bridge|star\s*orbit.*light|floodgate\s*rescue)\b)/iu;

const BRAND_NEW_NON_PACK_CUE =
  /(?:推理|账册|证词|展签|磁带|节奏|节拍|水母|雨滴.*水盆|灯笼.*节奏|种子商店|果园订单|渔港早市|互动小说|书信|图像小说|天平棋盘|丝网套印|铁路调度|道岔|滑翔|剪影折纸|海底摄影|match-?3|\b(?:deduction|rhythm|inventory\s*shop|interactive\s*fiction|visual\s*novel|board\s*strategy|railway\s*dispatch|screen[- ]?print)\b)/iu;

const MULTI_STAGE_SCOPE_PATTERNS: ReadonlyArray<{
  readonly regex: RegExp;
  readonly category: ExplicitRequirementCategory;
  readonly phaseTitle: string;
  readonly reason: string;
}> = [
  {
    regex: /(?:\d+|[三四五六七八九十两])\s*(?:个|条|张|座|首|场)?[\u4e00-\u9fff]{0,6}(?:关卡|关|赛道|地图|章节|案件|曲目|BOSS|boss)|\b(?:[3-9]|[1-9]\d+)\s*(?:[a-z-]+\s+){0,2}(?:levels?|stages?|tracks?|maps?|chapters?|cases?|songs?|bosses?)\b/iu,
    category: "content_count",
    phaseTitle: "阶段二扩展：补齐剩余关卡/曲目/赛道数量",
    reason: "首版先交付 1 个完整可玩且手感/画面达标的垂直切片，随后按同架构批量扩展用户要求的完整数量，绝不悄悄删减。",
  },
  {
    regex: /完整战役|长篇剧情|开放世界|多结局分支|\b(?:full\s+campaign|open\s+world|branching\s+campaign)\b/iu,
    category: "scope",
    phaseTitle: "阶段二扩展：完整战役与大世界内容填充",
    reason: "首版聚焦核心循环与代表性首段体验，大世界与完整战役保留在后续交付阶段。",
  },
  {
    regex: /多人联机|在线对战|全球排行榜|好友联机|\b(?:multiplayer|online\s+pvp|co-?op\s+netcode|leaderboard)\b/iu,
    category: "scope",
    phaseTitle: "阶段二扩展：多人联机与联网同步层",
    reason: "首版先完成单人本地可玩闭环与确定性仿真，联网对战作为独立后续阶段交付。",
  },
];

const SPLIT_CLAUSES_PREFIX_RE = /明确不要|不要|禁止|\bwithout\b/giu;
const SPLIT_CLAUSES_DELIM_RE = /[，。；！？,;!?\n]+|(?:但是|但要|但|而且|\bbut\b)/iu;
const QUOTED_ZH_TITLE_RE = /《([^》]{1,40})》/u;
const QUOTED_EN_TITLE_RE = /"([^"]{2,40})"/u;
const TITLE_STRIP_ZH_RE = /^(?:请|帮我)?(?:做|制作|开发|创建|我想要)(?:一款|一个|个)?(?:真正可玩(?:的)?|原创(?:的)?)?/u;
const TITLE_STRIP_EN_RE = /^(?:make|build|create)\s+(?:a|an)\s+/iu;
const THREE_D_EXPLICIT_RE = /\b3d\b|三维/iu;
const COMPOSITION_VOCABULARY_RE =
  /(?:3d|2d|q版|一键|一个|一款|小游戏|游戏|做|制作|原创|卡通|微缩|黄铜|海滨|海边|海岸|海岛|雨夜|雨后|暮光|高架|公路|赛璐璐|画风|阳光|工作室|手作|青瓷|茶杯|陶轮|陶艺|黏土|粘土|陶器|瓷器|转盘|展示台|工作台|固定|前|拖动|拖拽|坯体|改变|花瓶|轮廓|选择|釉色|入窑|烧制|观察|出窑|成品|再做|下一件|旋转|上釉|塑形|上|推塑|杯壁|弧度|切换|哑光|釉面|质感|细看|卡丁车|竞速|赛车|漂移|积攒|攒|氮气|松漂|后|触发|小喷|加速|键盘|和|手机|触屏|都能|跑完|完成|一圈|立即|重开|重来|赛道|计时赛|计时|单圈|支持|湿滑|反光|路面|与|琥珀|路灯|引导|弯道|冲过|终点|座钟|机关盒|修复|修钟|第一人称|点击|耦合|齿轮|棘轮|杠杆|限定|步数|内|对齐|所有|齿位|解锁|钟声|啮合|检验|连动|撤销|恢复|上釉|拉坯|在|并|的|有|用|为|能|让|把|从|到|将|三维|3|d|a|make|game|kart|racing|pottery|ceramic|clay|clockwork|drift|and|with|the|one|lap|restart)/giu;
const STRIP_PUNCT_NUM_RE = /[\s\p{P}\p{N}]/gu;
const ROOFTOP_RE = /屋顶|送信|跳/;
const ORBITAL_RE = /星轨|苗圃|光.*开花/;
const FLOODGATE_RE = /水电站|排水闸|配电台/;
const CUSTOM_SLUG_DEDUCTION_RE = /推理|账册|展签|磁带|\bdeduction\b/iu;
const CUSTOM_SLUG_RHYTHM_RE = /节奏|节拍|水母|水盆|灯笼|\brhythm\b/iu;
const CUSTOM_SLUG_SHOP_RE = /种子|果园|渔港|商店|订单|\b(?:shop|market|inventory)\b/iu;
const CUSTOM_SLUG_RAILWAY_RE = /铁路|道岔|信号|\brailway\b/iu;
const CUSTOM_SLUG_NARRATIVE_RE = /书信|小说|列车|\bnarrative\b/iu;
const CUSTOM_SLUG_STRATEGY_RE = /天平|棋盘|\bstrategy\b/iu;
const CUSTOM_SLUG_SCREENPRINT_RE = /丝网|套印|\bscreen[- ]?print\b/iu;
const CUSTOM_SLUG_GLIDE_RE = /滑翔|\bglide\b/iu;
const NOIR_OVERRIDE_RE =
  /暮光|午夜|雨夜|夜雨|剪影|霓虹|赛博|月光|月面|深夜|屋顶|\b(?:twilight|noir|midnight|nocturnal|rainy?\s*night|neon|moon)\b/iu;
const EXCLUDES_COASTAL_RE = /不要海边|不要海岸|无海边|别用海滨|\b(?:no\s+coast(?:al)?|without\s+coast)\b/iu;
const SAFE_SLUG_RE = /[^a-z0-9-]/g;

interface CachedArtRecipeProjections {
  readonly artRecipe: ArtRecipe;
  readonly runtimeArtBinding: ProjectedRuntimeArtRecipeBinding;
  readonly lookSpec: LookSpec;
}

const ART_RECIPE_PROJECTION_CACHE = new WeakMap<ArtRecipe, CachedArtRecipeProjections>();

function getOrCacheArtRecipeProjections(recipe: ArtRecipe, alreadyValidated: boolean): CachedArtRecipeProjections {
  const cached = ART_RECIPE_PROJECTION_CACHE.get(recipe);
  if (cached) return cached;
  const validated = alreadyValidated ? recipe : ArtRecipeSchema.parse(recipe);
  const entry: CachedArtRecipeProjections = {
    artRecipe: validated,
    runtimeArtBinding: projectArtRecipeToRuntimeBinding(validated),
    lookSpec: projectArtRecipeToLookSpec(validated),
  };
  ART_RECIPE_PROJECTION_CACHE.set(recipe, entry);
  if (validated !== recipe) ART_RECIPE_PROJECTION_CACHE.set(validated, entry);
  return entry;
}

// Pre-warm static frozen ArtRecipe presets at module init so first routing call skips redundant Zod parses.
for (const preset of Object.values(ART_RECIPE_PRESETS)) {
  getOrCacheArtRecipeProjections(preset, true);
}
getOrCacheArtRecipeProjections(HARBOR_POST_ART_RECIPE, true);

const DEFAULT_DEFERRED_ASYNC_DOC: DeferredAsyncDocPlan = Object.freeze(
  DeferredAsyncDocPlanSchema.parse({
    status: "deferred_async",
    blocksFirstPlayable: false,
    triggerPolicy: "after_first_playable_ready",
    plannedSections: [
      "detailed_art_bible_and_lighting_notes",
      "extended_progression_and_level_inventory",
      "secondary_asset_production_queue",
      "long_form_qa_and_device_matrix",
    ],
    reason: "首版仅输出结构化轻方案以立刻进入可玩构建；完整长设计文档改为首玩就绪后异步补全，绝不阻塞首玩。",
  }),
);

function splitClauses(prompt: string): string[] {
  return prompt
    .replace(SPLIT_CLAUSES_PREFIX_RE, (match) => `，${match}`)
    .split(SPLIT_CLAUSES_DELIM_RE)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

function positiveGameplayText(prompt: string): string {
  return splitClauses(prompt)
    .filter((clause) => !NEGATION_RE.test(clause) && !BACKGROUND_REFERENCE_RE.test(clause))
    .join("，");
}

function detectExplicitEngine(prompt: string): FastDirectorEngineId | undefined {
  for (const clause of splitClauses(prompt)) {
    if (NEGATION_RE.test(clause)) continue;
    for (const { pattern, engineId } of EXPLICIT_ENGINE_PATTERNS) {
      if (pattern.test(clause)) return engineId;
    }
  }
  return undefined;
}

function deriveConciseTitle(prompt: string, projectName?: string): string {
  if (projectName?.trim()) return projectName.trim().slice(0, 80);
  const quoted = prompt.match(QUOTED_ZH_TITLE_RE) ?? prompt.match(QUOTED_EN_TITLE_RE);
  if (quoted?.[1]?.trim()) return quoted[1].trim().slice(0, 80);
  const firstClause = splitClauses(prompt)[0] ?? prompt.trim();
  const stripped = firstClause
    .replace(TITLE_STRIP_ZH_RE, "")
    .replace(TITLE_STRIP_EN_RE, "")
    .trim();
  return (stripped || "原创游戏").slice(0, 48);
}

function extractExplicitRequirements(
  prompt: string,
  explicitEngine: FastDirectorEngineId | undefined,
): {
  readonly requirements: ExplicitRequirement[];
  readonly deferredPhases: StagedDeliveryPhase[];
} {
  const clauses = splitClauses(prompt);
  const requirements: ExplicitRequirement[] = [];
  const deferredPhases: StagedDeliveryPhase[] = [];
  let seq = 1;
  if (explicitEngine) requirements.push({ id: "engine-" + seq++, category: "engine", text: explicitEngine, mustPreserve: true, deliveredInFirstPlayable: true });
  for (const clause of clauses) {
    const scope = !NEGATION_RE.test(clause) ? MULTI_STAGE_SCOPE_PATTERNS.filter((rule) => rule.regex.test(clause)) : [];
    const ids: string[] = [];
    // Split schema-sized chunks without truncating any part of a requirement.
    for (let offset = 0; offset < clause.length; offset += 220) {
      const id = "req-" + seq++;
      ids.push(id);
      requirements.push({
        id, category: NEGATION_RE.test(clause) ? "exclusion" : scope[0]?.category ?? "action",
        text: clause.slice(offset, offset + 220), mustPreserve: true,
        deliveredInFirstPlayable: scope.length === 0,
        ...(scope.length ? { deferredPhaseNote: "保留全部原始范围；在完整核心切片后按阶段兑现。" } : {}),
      });
    }
    for (const rule of scope) {
      const existing = deferredPhases.find((p) => p.title === rule.phaseTitle);
      if (existing) {
        existing.preservedRequirementIds.push(...ids);
        existing.deliverables.push(...ids.map((id) => "兑现原始需求 " + id));
      } else deferredPhases.push({
      phase: 2 + deferredPhases.length, title: rule.phaseTitle, preservedRequirementIds: ids,
      deliverables: ids.map((id) => "兑现原始需求 " + id), reason: rule.reason,
      });
    }
  }

  return { requirements, deferredPhases };
}

interface LaneRoutingDecision {
  readonly creationLane: CreationLane;
  readonly matchedCapabilityPacks: readonly CapabilityPackId[];
  readonly customModuleIds: readonly string[];
  readonly capabilityMode: CapabilityMode;
  readonly laneReason: string;
  readonly coreAction: string;
  readonly primaryOutcome: string;
  readonly errorRecoveryPath: string;
  readonly restartPath: string;
  readonly estimatedFirstPlayableSec: number;
  readonly confidence: number;
}

function routeCreationLane(
  positiveText: string,
  fullPrompt: string,
  engineId: FastDirectorEngineId,
  dimension: "2d" | "3d",
): LaneRoutingDecision {
  // Godot or explicitly 2D novel genres go straight to brand_new_rules (never forced into 3D capability packs!)
  if (engineId === "godot-4") {
    return {
      creationLane: "brand_new_rules",
      matchedCapabilityPacks: [],
      customModuleIds: ["godot-custom-gameplay"],
      capabilityMode: "opaque_unknown",
      laneReason: "用户明确指定 Godot 4 引擎，走独立自定义规则车道并标注保守验证策略。",
      coreAction: "在 Godot 场景中执行核心玩法交互并触发真实状态推进",
      primaryOutcome: "达成关卡目标并呈现明确结算",
      errorRecoveryPath: "错误操作或失误被清晰拦截且允许立即重试",
      restartPath: "一键重置关卡与状态到初始起点",
      estimatedFirstPlayableSec: 150,
      confidence: 0.92,
    };
  }

  const isBrandNewNovel = BRAND_NEW_NON_PACK_CUE.test(positiveText);
  const hasDrivingHybrid = DRIVING_HYBRID_CUE.test(positiveText);
  const hasTactileHybrid = TACTILE_HYBRID_CUE.test(positiveText);
  const hasPuzzleHybrid = PUZZLE_HYBRID_CUE.test(positiveText);

  const hasDrivingCore = DRIVING_CORE_CUE.test(positiveText);
  const hasTactileCore = TACTILE_CORE_CUE.test(positiveText);
  const hasPuzzleCore = PUZZLE_CORE_CUE.test(positiveText);

  const hasPackCore = hasDrivingCore || hasTactileCore || hasPuzzleCore;
  // Composition is a positive allowlist. Unrecognized rules require a module,
  // even when a familiar pack keyword appears elsewhere in the same sentence.
  const uncovered = positiveText.replace(COMPOSITION_VOCABULARY_RE, "").replace(STRIP_PUNCT_NUM_RE, "");
  const extraRule = uncovered.length > 0;
  if (dimension === "3d" && hasPackCore && (isBrandNewNovel || extraRule)) {
    return {
      creationLane: "hybrid_new_rules",
      matchedCapabilityPacks: [hasDrivingCore ? "action-driving" : hasTactileCore ? "tactile-object-studio" : "rule-puzzle-mechanics"],
      customModuleIds: [deriveCustomModuleSlug(fullPrompt)], capabilityMode: "controlled",
      laneReason: "用户包含能力包之外的独立规则，必须新增模块并逐项实现，不能按纯能力组合宣称完成。",
      coreAction: "逐项实现原始需求中的核心操作和新增规则",
      primaryOutcome: "按用户原句指定条件完成明确结算",
      errorRecoveryPath: "错误规则路径可验证并可恢复", restartPath: "一键重开并清零状态",
      estimatedFirstPlayableSec: 115, confidence: 0.65,
    };
  }

  // Hybrid checks first so specialized rules atop capability packs are NEVER misclassified as pure composition!
  if (dimension === "3d" && hasDrivingHybrid) {
    const isRooftop = ROOFTOP_RE.test(positiveText);
    return {
      creationLane: "hybrid_new_rules",
      matchedCapabilityPacks: ["action-driving"],
      customModuleIds: [isRooftop ? "rooftop-leap-delivery-rule" : "low-gravity-fragile-cargo-rule"],
      capabilityMode: "controlled",
      laneReason:
        "复用 action-driving 能力包（3C 镜头/运动反馈）作为底座，仅新增 1 个受控自定义行为模块实现特殊移动/运送规则。",
      coreAction: isRooftop
        ? "助跑、把握起跳时机跨越屋顶空隙并精准投递信件"
        : "低重力坡面控速行驶并稳住易碎货物直达目标气闸",
      primaryOutcome: isRooftop ? "成功将信送入亮灯目标窗口并结算" : "完整护送易碎玻璃球抵达气闸通关",
      errorRecoveryPath: isRooftop ? "踩空或偏航快速回到屋顶起点重来" : "货物磕碰受损或翻车后清晰提示并快速重开",
      restartPath: "一键重置起点、货物状态与计时器",
      estimatedFirstPlayableSec: 85,
      confidence: 0.88,
    };
  }

  if (dimension === "3d" && hasTactileHybrid) {
    return {
      creationLane: "hybrid_new_rules",
      matchedCapabilityPacks: ["tactile-object-studio"],
      customModuleIds: ["kintsugi-seam-heat-rule"],
      capabilityMode: "controlled",
      laneReason:
        "复用 tactile-object-studio 展台镜头、材质工艺与表面笔刷能力，仅新增 1 个受控行为模块实现裂纹路径与火候判定。",
      coreAction: "旋转展台观察器皿裂纹，沿缝精准涂敷金漆并控制烘干火候",
      primaryOutcome: "所有裂纹修复完成且火候达标，展示金缮成品",
      errorRecoveryPath: "涂偏或火候过头触发直观反馈并支持撤回/重置",
      restartPath: "一键恢复待修器皿初始裂纹状态",
      estimatedFirstPlayableSec: 80,
      confidence: 0.88,
    };
  }

  if (dimension === "3d" && hasPuzzleHybrid) {
    const isOrbital = ORBITAL_RE.test(positiveText);
    const isFloodgate = FLOODGATE_RE.test(positiveText);
    return {
      creationLane: "hybrid_new_rules",
      matchedCapabilityPacks: ["rule-puzzle-mechanics"],
      customModuleIds: [
        isOrbital
          ? "orbital-light-bloom-rule"
          : isFloodgate
            ? "ordered-floodgate-rescue-rule"
            : "fold-bridge-traversal-rule",
      ],
      capabilityMode: "controlled",
      laneReason:
        "复用 rule-puzzle-mechanics 机关图与撤回/步数状态机，仅新增 1 个受控行为模块承载专属空间/光学/顺序规则。",
      coreAction: isOrbital
        ? "旋转双层星轨引导光束精准照射目标种子"
        : isFloodgate
          ? "躲避蒸汽管道、先复位电源再开闸并护送巡检员至出口"
          : "拖拽折桥旋转至正确卡位，渡桥取灯芯并点亮灯塔",
      primaryOutcome: isOrbital
        ? "光束汇聚使目标种子绽放开花并结算"
        : isFloodgate
          ? "电源复位并排水后成功将巡检员带达出口通关"
          : "成功点亮纸灯塔并展示清晰通关结算",
      errorRecoveryPath: "错误折法/错误顺序/光路偏离被明确阻断并支持撤销或复位",
      restartPath: "一键重置机关状态与角色位置",
      estimatedFirstPlayableSec: 90,
      confidence: 0.87,
    };
  }

  // Pure capability composition lane (highest speed, zero custom boilerplate!)
  if (dimension === "3d" && !isBrandNewNovel) {
    const packs: CapabilityPackId[] = [];
    if (hasDrivingCore) packs.push("action-driving");
    if (hasTactileCore) packs.push("tactile-object-studio");
    if (hasPuzzleCore) packs.push("rule-puzzle-mechanics");

    if (packs.length > 0) {
      const primary = packs[0]!;
      if (primary === "action-driving") {
        return {
          creationLane: "capability_composition",
          matchedCapabilityPacks: packs,
          customModuleIds: [],
          capabilityMode: "controlled",
          laneReason:
            "直接组合 action-driving 能力包（driving-physics + follow-camera-3c + drift-feedback）与对应 ArtRecipe，无需从零重写核心物理与镜头。",
          coreAction: "起步加速、过弯漂移充能、松漂触发小喷/氮气加速冲线",
          primaryOutcome: "跑完完整赛道一圈并展示清晰成绩结算",
          errorRecoveryPath: "偏离赛道或擦墙减速带清晰触觉/视觉反馈并能迅速回正",
          restartPath: "立即重置至发车线并清零圈速与氮气状态",
          estimatedFirstPlayableSec: 45,
          confidence: 0.94,
        };
      }
      if (primary === "tactile-object-studio") {
        return {
          creationLane: "capability_composition",
          matchedCapabilityPacks: packs,
          customModuleIds: [],
          capabilityMode: "controlled",
          laneReason:
            "直接组合 tactile-object-studio 能力包（orbit-showcase-camera + tactile-material-craft + surface-sculpt-paint）与陶艺视觉家族。",
          coreAction: "在转盘前拖拽坯体塑形、切换釉色/材质光泽并入窑烧制检视成品",
          primaryOutcome: "出窑成品准确保留所捏轮廓与所选釉色，并可旋转欣赏",
          errorRecoveryPath: "塑形过度时支持一步撤销或抚平恢复",
          restartPath: "立即放置新泥坯开始制作下一件器皿",
          estimatedFirstPlayableSec: 42,
          confidence: 0.94,
        };
      }
      return {
        creationLane: "capability_composition",
        matchedCapabilityPacks: packs,
        customModuleIds: [],
        capabilityMode: "controlled",
        laneReason:
          "直接组合 rule-puzzle-mechanics 能力包（mechanism-graph + turn-tick-puzzle）与微缩机关盒视觉家族。",
        coreAction: "拨动或旋转耦合齿轮/杠杆机关，在步数预算内对齐目标锁定位置",
        primaryOutcome: "全部耦合机关同步对齐，触发解锁鸣响与清晰结算",
        errorRecoveryPath: "卡死/错位触发明确阻断反馈，支持单步撤销恢复",
        restartPath: "一键重置机关初始刻度与步数计数",
        estimatedFirstPlayableSec: 44,
        confidence: 0.93,
      };
    }
  }

  // Fallback: brand_new_rules (wholly original / niche mechanics — never forced into ill-fitting templates!)
  const customSlug = deriveCustomModuleSlug(fullPrompt);
  return {
    creationLane: "brand_new_rules",
    matchedCapabilityPacks: [],
    customModuleIds: [customSlug],
    capabilityMode: "controlled",
    laneReason:
      "该题材属于三套核心能力包之外的原创/冷门规则，进入 brand_new_rules 自由规则车道，按受控 BehaviorModule 契约独立实现核心循环。",
    coreAction: "执行用户原句定义的独特核心操作并立即获得清晰的因果状态反馈",
    primaryOutcome: "完成一个从开局到明确结算的完整可玩回合/案件/曲目",
    errorRecoveryPath: "错误选择或失误呈现清晰可理解反馈，不卡死且可恢复/重试",
    restartPath: "一键干净重开，状态与统计归零",
    estimatedFirstPlayableSec: 115,
    confidence: 0.84,
  };
}

function deriveCustomModuleSlug(prompt: string): string {
  if (CUSTOM_SLUG_DEDUCTION_RE.test(prompt)) return "deduction-clue-rule";
  if (CUSTOM_SLUG_RHYTHM_RE.test(prompt)) return "rhythm-timing-rule";
  if (CUSTOM_SLUG_SHOP_RE.test(prompt)) return "inventory-order-rule";
  if (CUSTOM_SLUG_RAILWAY_RE.test(prompt)) return "signal-dispatch-rule";
  if (CUSTOM_SLUG_NARRATIVE_RE.test(prompt)) return "branching-narrative-rule";
  if (CUSTOM_SLUG_STRATEGY_RE.test(prompt)) return "turn-board-rule";
  if (CUSTOM_SLUG_SCREENPRINT_RE.test(prompt)) return "layer-registration-rule";
  if (CUSTOM_SLUG_GLIDE_RE.test(prompt)) return "glider-thermal-rule";
  return "custom-gameplay-rule";
}

function resolveCuratedArtRecipe(params: {
  prompt: string;
  positiveText: string;
  artDirectionHint?: string;
  preferredFamily?: ArtRecipeFamilyId;
  matchedPacks: readonly CapabilityPackId[];
}): ArtRecipe {
  const baseRecipe = params.preferredFamily
    ? ART_RECIPE_PRESETS[params.preferredFamily]
    : (() => {
        // Explicit noir/night/rain cues take priority even for driving packs
        const combined = `${params.artDirectionHint ?? ""}\n${params.positiveText}`.trim();
        if (NOIR_OVERRIDE_RE.test(combined)) {
          return ART_RECIPE_PRESETS["atmospheric-twilight-noir"];
        }
        if (params.matchedPacks.includes("tactile-object-studio")) {
          return ART_RECIPE_PRESETS["sunlit-craft-ceramic"];
        }
        if (params.matchedPacks.includes("rule-puzzle-mechanics")) {
          return ART_RECIPE_PRESETS["tactile-clockwork-diorama"];
        }
        if (params.matchedPacks.includes("action-driving")) {
          return ART_RECIPE_PRESETS["kinetic-arcade-coastal"];
        }
        return resolveArtRecipeForPrompt(params.positiveText, params.artDirectionHint);
      })();

  // Honor explicit negative visual exclusions (e.g. "不要海边") without breaking ArtRecipe cohesion
  const excludesCoastal = EXCLUDES_COASTAL_RE.test(params.prompt);
  if (excludesCoastal) {
    const overrides: ArtRecipeOverrides = {
      worldTheme: baseRecipe.family === "atmospheric-twilight-noir" ? "urban-neon" : "cartoon-circuit",
      assetFamilyConstraints: {
        ...baseRecipe.assetFamilyConstraints,
        forbiddenArtKits: Array.from(
          new Set([...baseRecipe.assetFamilyConstraints.forbiddenArtKits, "models/coastal_kit.glb"]),
        ),
      },
      directorBrief: `${baseRecipe.directorBrief} Explicit exclusion honored: no coastal/beach kit.`,
    };
    return getArtRecipePreset(baseRecipe.family, overrides);
  }

  return baseRecipe;
}

function assembleDeclaredParameters(matchedPacks: readonly CapabilityPackId[]): readonly DeclaredParameterSpec[] {
  if (matchedPacks.length === 0) {
    return BRAND_NEW_RULES_BASELINE_PARAMETERS;
  }
  const seen = new Set<string>();
  const merged: DeclaredParameterSpec[] = [];
  for (const packId of matchedPacks) {
    const pack = CAPABILITY_PACK_CATALOG[packId];
    for (const param of pack.declaredParameters) {
      if (seen.has(param.key)) continue;
      seen.add(param.key);
      merged.push(param);
    }
  }
  return Object.freeze(merged);
}

function buildStarterAssetPlan(
  recipe: ArtRecipe,
  title: string,
  dimension: "2d" | "3d",
): readonly AssetPlanItem[] {
  const safeSlug = recipe.family.replace(SAFE_SLUG_RE, "-");
  return Object.freeze([
    {
      id: "director-mood-backdrop",
      kind: "image",
      role: `${title} (${dimension.toUpperCase()}) 氛围参考与${recipe.displayName}开场背景图`,
      targetPath: `assets/director/${safeSlug}-backdrop.png`,
      fallback: `使用 ${recipe.family} 内置程序化材质与 ${recipe.lightingRig.iblPreset} IBL 光照直接渲染，确保零等待首玩。`,
    },
  ]);
}

function buildCompactFirstPlayablePromptBlock(params: {
  intentRecord: IntentRecord;
  creationLane: CreationLane;
  matchedPacks: readonly CapabilityPackId[];
  capabilityModules?: readonly string[];
  customModuleIds: readonly string[];
  recipe: ArtRecipe;
  declaredParameters: readonly DeclaredParameterSpec[];
}): string {
  const { intentRecord, creationLane, matchedPacks, capabilityModules, customModuleIds, recipe, declaredParameters } = params;
  const reqLines = intentRecord.explicitRequirements.map((r) =>
    `- [${r.category}${r.deliveredInFirstPlayable ? " · 首版交付" : " · 后续阶段保留"}] ${r.text}${r.deferredPhaseNote ? ` (${r.deferredPhaseNote})` : ""}`,
  );
  const cam = recipe.cameraComposition;
  const keyParams = declaredParameters
    .slice(0, 8)
    .map((p) => `${p.key}=${String(p.defaultValue)}${p.unit ? p.unit : ""} (${p.applyPolicy})`)
    .join(", ");

  return [
    `[Fast First-Playable Director Plan]`,
    `Title: ${intentRecord.normalizedTitle}`,
    `Original Creator Prompt (verbatim; authoritative):\n${intentRecord.rawPrompt}`,
    `Creation Lane: ${creationLane}`,
    `Matched Capability Packs: ${matchedPacks.length > 0 ? matchedPacks.join(", ") : capabilityModules?.length ? "none" : "none (brand-new controlled module)"}`,
    ...(capabilityModules?.length ? [`Capability Modules: ${capabilityModules.join(", ")}`] : []),
    ...(customModuleIds.length > 0 ? [`Custom Behavior Modules: ${customModuleIds.join(", ")}`] : []),
    `ArtRecipe Family: ${recipe.family} (${recipe.displayName})`,
    `Camera Shots:`,
    `  - Opening: fov=${cam.opening.fov}, dist=${cam.opening.distance}m, h=${cam.opening.height}m — ${cam.opening.compositionRule}`,
    `  - Core Action: fov=${cam.coreAction.fov}, dist=${cam.coreAction.distance}m, h=${cam.coreAction.height}m — ${cam.coreAction.compositionRule}`,
    `  - Climax: fov=${cam.climax.fov}, dist=${cam.climax.distance}m, h=${cam.climax.height}m — ${cam.climax.compositionRule}`,
    `Declared Live Parameters: ${keyParams}`,
    `Core Loop: ${intentRecord.firstPlayableScope.coreAction} -> ${intentRecord.firstPlayableScope.primaryOutcome}`,
    `Error/Restart: ${intentRecord.firstPlayableScope.errorRecoveryPath} | ${intentRecord.firstPlayableScope.restartPath}`,
    `Creator Explicit Requirements (NEVER drop):`,
    ...reqLines,
    `Long-form Design Doc: deferred_async (does not block first playable).`,
  ].join("\n");
}

/**
 * Deterministic, sub-10ms Fast First-Playable Director router.
 * Translates a one-sentence creator prompt into a structured `FastFirstPlayablePlan`:
 * - Preserves verbatim user prompt & all explicit requirements (honest staged delivery when over budget)
 * - Classifies creation lane (`capability_composition` | `hybrid_new_rules` | `brand_new_rules`)
 * - Matches the 3 curated 2A capability packs & 4 `ArtRecipe` visual families with 3-shot camera composition
 * - Defers long-form prose design docs to `deferredAsyncDoc` so first-playable is never blocked!
 */
export function planFastFirstPlayable(input: FastFirstPlayableDirectorInput): FastFirstPlayablePlan {
  const started = performance.now();
  const rawPrompt = input.prompt;
  if (!rawPrompt.trim()) {
    throw new Error("FastFirstPlayableDirector requires a non-empty prompt.");
  }

  const preference = readArtRecipePromptPreference(rawPrompt);
  const localPilotMatch = matchLocalPlayablePilotGrammar(input);
  const localClockworkMatch =
    localPilotMatch?.skeletonId === LOCAL_RULE_PUZZLE_SKELETON_ID ? localPilotMatch : null;
  const localHarborMatch =
    localPilotMatch?.skeletonId === LOCAL_HARBOR_POST_SKELETON_ID ? localPilotMatch : null;
  const gameplayBrief = preference?.brief ?? rawPrompt;
  const preferredFamily =
    input.preferredArtRecipeFamily ??
    preference?.family ??
    localPilotMatch?.explicitArtRecipeFamily;
  const classificationBrief = localClockworkMatch?.preset.canonicalPlanningBrief ?? gameplayBrief;
  const positiveText = positiveGameplayText(classificationBrief);
  const explicitEngine = input.engineId ?? detectExplicitEngine(rawPrompt);
  const inferredDimension: "2d" | "3d" = (() => {
    if (explicitEngine === "phaser-2d") return "2d";
    if (explicitEngine === "three-3d") return "3d";
    if (localPilotMatch) return "3d";
    if (TWO_D_EXPLICIT_CUE.test(positiveText) && !THREE_D_EXPLICIT_RE.test(positiveText)) return "2d";
    if (THREE_D_CUE.test(positiveText)) return "3d";
    return "2d";
  })();
  const engineId: FastDirectorEngineId = explicitEngine ?? (inferredDimension === "3d" ? "three-3d" : "phaser-2d");

  const normalizedTitle = localPilotMatch && !input.projectName?.trim()
    ? (localPilotMatch.language === "en"
        ? localPilotMatch.preset.defaultTitleEn
        : localPilotMatch.preset.defaultTitleZh)
    : deriveConciseTitle(gameplayBrief, input.projectName);
  const { requirements, deferredPhases } = extractExplicitRequirements(rawPrompt, explicitEngine);
  const routing: LaneRoutingDecision = localHarborMatch
    ? {
        creationLane: "capability_composition",
        matchedCapabilityPacks: [],
        customModuleIds: [],
        capabilityMode: "controlled",
        laneReason:
          "港湾送信严格命中本地离线 3D 题材，直接组合港航模拟、有界响应式水面与 Starter Presentation 模块，零新生成模块预算且不误归类为漂移赛车能力包。",
        coreAction: localHarborMatch.preset.coreAction,
        primaryOutcome: localHarborMatch.preset.primaryOutcome,
        errorRecoveryPath: localHarborMatch.preset.errorRecoveryPath,
        restartPath: localHarborMatch.preset.restartPath,
        estimatedFirstPlayableSec: 45,
        confidence: 0.96,
      }
    : routeCreationLane(positiveText, classificationBrief, engineId, inferredDimension);

  const rawRecipe = localHarborMatch
    ? localHarborMatch.preset.artRecipe
    : resolveCuratedArtRecipe({
        prompt: rawPrompt,
        positiveText,
        ...(input.artDirectionHint ? { artDirectionHint: input.artDirectionHint } : {}),
        ...(preferredFamily ? { preferredFamily } : {}),
        matchedPacks: routing.matchedCapabilityPacks,
      });
  const { artRecipe, runtimeArtBinding, lookSpec } = getOrCacheArtRecipeProjections(rawRecipe, true);
  const declaredParameters = localHarborMatch
    ? localHarborMatch.preset.declaredParameters
    : assembleDeclaredParameters(routing.matchedCapabilityPacks);
  const capabilityModules = localHarborMatch
    ? localHarborMatch.preset.capabilityModules
    : Object.freeze(
        routing.matchedCapabilityPacks.flatMap((id) => [...CAPABILITY_PACK_CATALOG[id].moduleIds]),
      );
  const starterAssetPlan = localHarborMatch
    ? HARBOR_LOCAL_ASSET_PLAN
    : buildStarterAssetPlan(artRecipe, normalizedTitle, inferredDimension);

  const inferredChoices: InferredChoice[] = [
    {
      field: "engineId",
      value: engineId,
      confidence: explicitEngine ? 1.0 : 0.88,
      rationale: explicitEngine
        ? `依据用户原句明确指定的引擎 ${explicitEngine} 路由。`
        : `根据题材维度（${inferredDimension}）默认选择 ${engineId} Web 主线底座。`,
    },
    {
      field: "creationLane",
      value: routing.creationLane,
      confidence: routing.confidence,
      rationale: routing.laneReason,
    },
    {
      field: "artRecipeFamily",
      value: artRecipe.family,
      confidence: preferredFamily ? 1.0 : 0.9,
      rationale: `装配 ${artRecipe.displayName} 视觉家族与三机位构图（开场/核心动作/高潮结算）。`,
    },
  ];

  const followUpSuggestions: string[] = [
    ...(localHarborMatch
      ? ["增加清晨薄雾与潮汐横流进阶航线", "在起始或目标码头点选小艇微调船体涂装与追尾镜头距离"]
      : routing.matchedCapabilityPacks.includes("action-driving")
        ? ["扩展第二条风格赛道与额外 AI 对手涂装", "在后台媒体工坊异步替换高精度主角载具 GLB"]
        : routing.matchedCapabilityPacks.includes("tactile-object-studio")
          ? ["增加更多窑变釉色配方与成品陈列架", "在后台异步生成手作工作室环境参考贴图"]
          : routing.matchedCapabilityPacks.includes("rule-puzzle-mechanics")
            ? ["新增进阶多齿比互锁关卡与计时星级挑战", "异步补全黄铜机关盒细节装饰资产"]
            : ["基于首版核心玩法继续扩展关卡内容与进阶变体", "在后台异步补充关键视觉氛围图与音频"]),
  ];

  const intentRecord = IntentRecordSchema.parse({
    schemaVersion: 1,
    rawPrompt,
    normalizedTitle,
    explicitRequirements: requirements,
    inferredChoices,
    firstPlayableScope: {
      summary: `${normalizedTitle} 首版可玩切片：${routing.coreAction}，并完整包含错误恢复、明确结果与一键重开。`,
      coreAction: routing.coreAction,
      primaryOutcome: routing.primaryOutcome,
      errorRecoveryPath: routing.errorRecoveryPath,
      restartPath: routing.restartPath,
      estimatedFirstPlayableSec: routing.estimatedFirstPlayableSec,
      milestones: ["initial", "core_action", "error_recovery", "success", "failure", "restart"],
    },
    stagedDelivery: {
      hasDeferredExplicitScope: deferredPhases.length > 0,
      firstPlayableDeliverables: [
        `核心玩法闭环：${routing.coreAction}`,
        `统一视觉家族：${artRecipe.displayName} + 三机位构图`,
        `阶段一实时可调参数：${declaredParameters.length} 项声明参数支持零 Agent 热调与撤销`,
      ],
      deferredPhases,
    },
    followUpSuggestions,
    pinnedByUser: [],
  });

  const compactDirectorSpec = DirectorSpecSchema.parse({
    openingShot: `${artRecipe.cameraComposition.opening.compositionRule} [fov=${artRecipe.cameraComposition.opening.fov}, dist=${artRecipe.cameraComposition.opening.distance}m, height=${artRecipe.cameraComposition.opening.height}m, portraitPullback=+${artRecipe.cameraComposition.opening.portraitPullback}m]`,
    paletteAndLighting: `${artRecipe.displayName}: primary ${artRecipe.palette.primary}, secondary ${artRecipe.palette.secondary}, accent ${artRecipe.palette.accent}, lighting=${artRecipe.lightingRig.lighting} (${artRecipe.lightingRig.iblPreset}), shading=${artRecipe.materialRules.shadingModel}.`,
    landmarksAndLife: [...artRecipe.shapeLanguage.primaryMotifs],
    distinctSilhouettes: [artRecipe.shapeLanguage.silhouetteStyle],
    feelAndSecondaryMotion: `${artRecipe.motionAndAudioCues.primaryImpulseCurve}; lag=${artRecipe.motionAndAudioCues.secondaryMotionLagSec}s; audio=${artRecipe.motionAndAudioCues.audioPalette}.`,
    moduleContract:
      localHarborMatch
        ? `Compose harbor pilot modules [${capabilityModules.join(", ")}] with bounded reactive water and Starter Presentation; declared hull color & main-camera chaseDistance editable via Phase 1 EditCommand.`
        : routing.matchedCapabilityPacks.length > 0
          ? `Compose capability packs [${routing.matchedCapabilityPacks.join(", ")}]${routing.customModuleIds.length ? ` + custom controlled module [${routing.customModuleIds.join(", ")}]` : ""}; all declared parameters editable via Phase 1 EditCommand.`
          : `Implement self-contained BehaviorModule [${routing.customModuleIds.join(", ")}] (${routing.capabilityMode}) with init/step/snapshot/restore/migrate/present.`,
    verificationChecklist: [
      `核心动作可执行：${routing.coreAction}`,
      `错误路径与恢复可验证：${routing.errorRecoveryPath}`,
      `结果结算与一键重开归零：${routing.primaryOutcome}`,
    ],
    genreAnchor: {
      firstGlance: artRecipe.cameraComposition.opening.compositionRule,
      nativeFun: routing.coreAction,
      outcome: routing.primaryOutcome,
    },
    assetPlan: [...starterAssetPlan],
  });

  const firstPlayablePromptBlock = buildCompactFirstPlayablePromptBlock({
    intentRecord,
    creationLane: routing.creationLane,
    matchedPacks: routing.matchedCapabilityPacks,
    ...(localHarborMatch ? { capabilityModules } : {}),
    customModuleIds: routing.customModuleIds,
    recipe: artRecipe,
    declaredParameters,
  });

  const deferredAsyncDoc = DEFAULT_DEFERRED_ASYNC_DOC;

  const customModuleBudget = CustomBehaviorModuleBudgetSchema.parse({
    requiresCustomBehaviorModule: routing.customModuleIds.length > 0,
    maxNewModules: routing.creationLane === "capability_composition" ? 0 : routing.creationLane === "hybrid_new_rules" ? 1 : 3,
    suggestedModuleIds: [...routing.customModuleIds],
    capabilityMode: routing.capabilityMode,
    rationale: routing.laneReason,
  });

  const routingDurationMs = Number((performance.now() - started).toFixed(3));

  const basePlan: FastFirstPlayablePlan = {
    schemaVersion: 1,
    planningMode: "local_deterministic",
    routingDurationMs,
    engineId,
    dimension: inferredDimension,
    creationLane: routing.creationLane,
    laneReason: routing.laneReason,
    intentRecord,
    matchedCapabilityPacks: routing.matchedCapabilityPacks,
    capabilityModules,
    customModuleBudget,
    artRecipeFamily: artRecipe.family,
    artRecipe,
    runtimeArtBinding,
    lookSpec,
    threeCameraComposition: artRecipe.cameraComposition,
    declaredParameters,
    starterAssetPlan,
    compactDirectorSpec,
    firstPlayablePromptBlock,
    deferredAsyncDoc,
  };
  const localPlayable = verifyLocalPlayablePilotPlanEligibility(localPilotMatch, basePlan);

  return {
    ...basePlan,
    ...(localPlayable ? { localPlayable } : {}),
  };
}

export interface EligibleLocalPlayablePilotResolution {
  readonly pilotSpec: LocalPlayablePilotSpec;
  readonly preset: LocalPlayablePilotPresetSpec;
  readonly plan: FastFirstPlayablePlan;
  readonly localPlayable: LocalPlayablePlanMetadata;
}

/**
 * Single shared eligibility predicate across ALL closed-table offline pilots, reused by BOTH
 * welcome-page planning (`planFastFirstPlayable`) and managed project creation (`initStudioProject`).
 */
export function resolveEligibleLocalPlayablePilot(
  input: FastFirstPlayableDirectorInput & { readonly expectedSkeletonId?: LocalPlayablePilotSkeletonId },
): EligibleLocalPlayablePilotResolution | null {
  if (!input.prompt.trim()) return null;
  const plan = planFastFirstPlayable(input);
  if (!plan.localPlayable) return null;
  if (input.expectedSkeletonId && plan.localPlayable.skeletonId !== input.expectedSkeletonId) {
    return null;
  }
  return {
    pilotSpec: LOCAL_PLAYABLE_PILOTS[plan.localPlayable.skeletonId],
    preset: getLocalPlayablePilotPreset(plan.localPlayable),
    plan,
    localPlayable: plan.localPlayable,
  };
}

export interface EligibleLocalRulePuzzleResolution {
  readonly preset: LocalRulePuzzlePresetSpec;
  readonly plan: FastFirstPlayablePlan;
  readonly localPlayable: ClockworkLocalPlayablePlanMetadata;
}

/**
 * Backward-compatible helper scoped specifically to Clockwork rule-puzzle pilot eligibility.
 */
export function resolveEligibleLocalRulePuzzle(
  input: FastFirstPlayableDirectorInput,
): EligibleLocalRulePuzzleResolution | null {
  const resolved = resolveEligibleLocalPlayablePilot({
    ...input,
    expectedSkeletonId: LOCAL_RULE_PUZZLE_SKELETON_ID,
  });
  if (!resolved || resolved.localPlayable.skeletonId !== LOCAL_RULE_PUZZLE_SKELETON_ID) {
    return null;
  }
  return {
    preset: LOCAL_RULE_PUZZLE_PRESETS[resolved.localPlayable.presetId],
    plan: resolved.plan,
    localPlayable: resolved.localPlayable,
  };
}

/**
 * Builds a compact, strictly-bounded prompt pair when optional remote refinement of a
 * `FastFirstPlayablePlan` is desired — explicitly forbids long prose essays so remote
 * enrichment remains lightweight and never turns into a 96-second blocking monologue.
 */
export function buildLightFirstPlayableEnrichmentMessages(plan: FastFirstPlayablePlan): {
  readonly systemPrompt: string;
  readonly userPrompt: string;
} {
  return {
    systemPrompt: [
      "You are PressMake's Fast First-Playable Director.",
      "Output ONLY one compact JSON object matching: { title?, coreAction?, primaryOutcome?, errorRecoveryPath?, signatureTwist?, artRecipeFamily?, followUpSuggestions? }.",
      "HARD BUDGET: Keep every string concise (<=200 chars), max 4 followUpSuggestions, ZERO markdown fences, ZERO long-form essays (long production docs are deferred asynchronously).",
      "NEVER drop or contradict any explicit requirement or exclusion from the creator's original sentence.",
    ].join("\n"),
    userPrompt: [
      `Original Creator Prompt: ${plan.intentRecord.rawPrompt}`,
      `Routed Lane: ${plan.creationLane}`,
      `Matched Capability Packs: ${plan.matchedCapabilityPacks.join(", ") || "none"}`,
      `Selected ArtRecipe Family: ${plan.artRecipeFamily}`,
      `Explicit Requirements:\n${plan.intentRecord.explicitRequirements.map((r) => `- ${r.text}`).join("\n")}`,
    ].join("\n\n"),
  };
}

/**
 * Applies an optional lightweight remote refinement JSON patch onto a local `FastFirstPlayablePlan`
 * while preserving the original verbatim prompt, explicit requirements, lane invariants, and `deferredAsyncDoc`.
 */
export function applyLightRemoteEnrichment(
  basePlan: FastFirstPlayablePlan,
  rawPatch: unknown,
): FastFirstPlayablePlan {
  const patch = LightRemoteEnrichmentPatchSchema.parse(rawPatch);
  const nextRecipe = basePlan.artRecipe;

  const nextIntent = IntentRecordSchema.parse({
    ...basePlan.intentRecord,
    normalizedTitle: patch.title ?? basePlan.intentRecord.normalizedTitle,
    firstPlayableScope: {
      ...basePlan.intentRecord.firstPlayableScope,
      coreAction: basePlan.intentRecord.firstPlayableScope.coreAction,
      primaryOutcome: basePlan.intentRecord.firstPlayableScope.primaryOutcome,
      errorRecoveryPath: basePlan.intentRecord.firstPlayableScope.errorRecoveryPath,
    },
    followUpSuggestions: [...(patch.followUpSuggestions ?? []), ...(patch.signatureTwist ? [patch.signatureTwist] : []), ...(patch.coreAction ? [patch.coreAction] : []), ...(patch.primaryOutcome ? [patch.primaryOutcome] : []), ...(patch.errorRecoveryPath ? [patch.errorRecoveryPath] : []), ...basePlan.intentRecord.followUpSuggestions].slice(0, 12),
  });

  const nextDirectorSpec = DirectorSpecSchema.parse({
    ...basePlan.compactDirectorSpec,
    genreAnchor: {
      ...basePlan.compactDirectorSpec.genreAnchor,
      nativeFun: nextIntent.firstPlayableScope.coreAction,
      outcome: nextIntent.firstPlayableScope.primaryOutcome,
    },
  });

  return {
    ...basePlan,
    planningMode: "light_remote_refined",
    intentRecord: nextIntent,
    artRecipeFamily: nextRecipe.family,
    artRecipe: nextRecipe,
    runtimeArtBinding: projectArtRecipeToRuntimeBinding(nextRecipe),
    lookSpec: projectArtRecipeToLookSpec(nextRecipe),
    threeCameraComposition: nextRecipe.cameraComposition,
    compactDirectorSpec: nextDirectorSpec,
    firstPlayablePromptBlock: buildCompactFirstPlayablePromptBlock({
      intentRecord: nextIntent,
      creationLane: basePlan.creationLane,
      matchedPacks: basePlan.matchedCapabilityPacks,
      ...(basePlan.matchedCapabilityPacks.length === 0 && basePlan.capabilityModules.length > 0
        ? { capabilityModules: basePlan.capabilityModules }
        : {}),
      customModuleIds: basePlan.customModuleBudget.suggestedModuleIds,
      recipe: nextRecipe,
      declaredParameters: basePlan.declaredParameters,
    }),
  };
}

/**
 * Projects a `FastFirstPlayablePlan` into the legacy-compatible `OriginalIdeaDirection` contract
 * for seamless thin integration with `original-idea.ts` and `StudioHost.createProject`.
 */
export function projectFastPlanToOriginalIdeaDirection(plan: FastFirstPlayablePlan): OriginalIdeaDirection {
  const gameplay: OriginalIdeaDirection["gameplay"] =
    plan.matchedCapabilityPacks.includes("action-driving") &&
    plan.creationLane === "capability_composition"
      ? /水翼|摩托艇|快艇|帆船|\b(?:boat|hydrofoil|water\s*race)\b/iu.test(plan.intentRecord.rawPrompt)
        ? "water-racing"
        : /卡丁车|\bkart/iu.test(plan.intentRecord.rawPrompt)
          ? "kart-racing"
          : "road-racing"
      : "other";

  return {
    title: plan.intentRecord.normalizedTitle,
    dimension: plan.dimension,
    gameplay,
    playerAction: plan.intentRecord.firstPlayableScope.coreAction,
    outcome: plan.intentRecord.firstPlayableScope.primaryOutcome,
    requirements: plan.intentRecord.explicitRequirements.map((r) => r.text),
    references: [],
    directorSpec: plan.compactDirectorSpec,
  };
}
