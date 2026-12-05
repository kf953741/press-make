import { performance } from "node:perf_hooks";
import { z } from "zod";
import {
  ART_RECIPE_PRESETS,
  ArtRecipeFamilyIdSchema,
  ArtRecipeSchema,
  CapabilityModeSchema,
  DeclaredParameterSpecSchema,
  DirectorSpecSchema,
  getArtRecipePreset,
  projectArtRecipeToLookSpec,
  projectArtRecipeToRuntimeBinding,
  resolveArtRecipeForPrompt,
  type ArtRecipe,
  type ArtRecipeCameraComposition,
  type ArtRecipeFamilyId,
  type ArtRecipeOverrides,
  type AssetPlanItem,
  type CapabilityMode,
  type DeclaredParameterSpec,
  type DirectorSpec,
  type LookSpec,
  type OriginalIdeaDirection,
  type ProjectedRuntimeArtRecipeBinding,
} from "@pressmake/protocol";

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
    text: z.string().trim().min(1).max(240),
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

function parseParams(specs: readonly z.input<typeof DeclaredParameterSpecSchema>[]): readonly DeclaredParameterSpec[] {
  return Object.freeze(specs.map((s) => Object.freeze(DeclaredParameterSpecSchema.parse(s))));
}

const ACTION_DRIVING_PARAMETERS = parseParams([
  {
    key: "topSpeed",
    label: "最高速度倍率",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.55,
    max: 1.8,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "camera", "audio"],
    impactScope: "declared_param",
    aliases: ["速度", "maxSpeed"],
  },
  {
    key: "accelRate",
    label: "加速响应倍率",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.5,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "audio"],
    impactScope: "declared_param",
  },
  {
    key: "gripSteerRate",
    label: "抓地转向灵敏度",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.5,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "input"],
    impactScope: "declared_param",
    aliases: ["turnRate", "转向"],
  },
  {
    key: "driftTurnRate",
    label: "漂移甩尾转向率",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.5,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "camera"],
    impactScope: "declared_param",
  },
  {
    key: "driftGrip",
    label: "漂移侧向抓地力",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.45,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "effects"],
    impactScope: "declared_param",
    aliases: ["抓地力"],
  },
  {
    key: "miniBoostThrust",
    label: "小喷推力倍率",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.5,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "camera", "effects"],
    impactScope: "declared_param",
  },
  {
    key: "nitroThrust",
    label: "氮气推力倍率",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.5,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "camera", "effects"],
    impactScope: "declared_param",
  },
  {
    key: "autoMiniBoost",
    label: "出弯自动小喷",
    ownerComponent: "driving-physics",
    type: "boolean",
    defaultValue: false,
    applyPolicy: "live",
    dependencyDomains: ["input", "simulation"],
    impactScope: "declared_param",
  },
  {
    key: "startingNitroSlots",
    label: "开局氮气罐数",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "slots",
    min: 0,
    max: 2,
    step: 1,
    defaultValue: 1,
    applyPolicy: "next_restart",
    dependencyDomains: ["simulation"],
    impactScope: "declared_param",
  },
  {
    key: "chaseDistance",
    label: "追尾镜头距离",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "m",
    min: 3.0,
    max: 14.0,
    step: 0.2,
    defaultValue: 5.8,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["镜头距离", "cameraDistance"],
  },
  {
    key: "chaseHeight",
    label: "追尾镜头高度",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "m",
    min: 1.0,
    max: 7.0,
    step: 0.1,
    defaultValue: 2.4,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["镜头高度"],
  },
  {
    key: "baseFov",
    label: "基础视野角",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "deg",
    min: 38,
    max: 85,
    step: 1,
    defaultValue: 60,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["fov"],
  },
  {
    key: "boostFovKick",
    label: "加速视野扩张",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "deg",
    min: 0,
    max: 18,
    step: 0.5,
    defaultValue: 8,
    applyPolicy: "live",
    dependencyDomains: ["camera", "effects"],
    impactScope: "declared_param",
  },
  {
    key: "driftLateralOffset",
    label: "漂移横向摆幅",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "m",
    min: 0,
    max: 3.0,
    step: 0.05,
    defaultValue: 1.15,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
  },
  {
    key: "cameraDamping",
    label: "镜头阻尼系数",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "1/s",
    min: 2.0,
    max: 18.0,
    step: 0.5,
    defaultValue: 9.0,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
  },
  {
    key: "reducedMotion",
    label: "减弱动态晃动",
    ownerComponent: "follow-camera-3c",
    type: "boolean",
    defaultValue: false,
    applyPolicy: "live",
    dependencyDomains: ["camera", "ui"],
    impactScope: "declared_param",
  },
  {
    key: "feedbackIntensity",
    label: "漂移反馈强度",
    ownerComponent: "drift-feedback",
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
  {
    key: "sparkThresholdSlip",
    label: "火花触发滑移角",
    ownerComponent: "drift-feedback",
    type: "number",
    unit: "rad",
    min: 0.08,
    max: 0.65,
    step: 0.02,
    defaultValue: 0.18,
    applyPolicy: "live",
    dependencyDomains: ["effects"],
    impactScope: "declared_param",
  },
  {
    key: "hapticTraumaScale",
    label: "碰撞触觉震感",
    ownerComponent: "drift-feedback",
    type: "number",
    unit: "x",
    min: 0,
    max: 2.0,
    step: 0.1,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["effects", "camera"],
    impactScope: "declared_param",
  },
]);

const TACTILE_OBJECT_STUDIO_PARAMETERS = parseParams([
  {
    key: "orbitDistance",
    label: "展台镜头距离",
    ownerComponent: "orbit-showcase-camera",
    type: "number",
    unit: "m",
    min: 1.8,
    max: 12.0,
    step: 0.1,
    defaultValue: 3.9,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["镜头距离", "distance"],
  },
  {
    key: "orbitDamping",
    label: "旋转阻尼手感",
    ownerComponent: "orbit-showcase-camera",
    type: "number",
    unit: "1/s",
    min: 1.5,
    max: 20.0,
    step: 0.5,
    defaultValue: 8.5,
    applyPolicy: "live",
    dependencyDomains: ["camera", "input"],
    impactScope: "declared_param",
  },
  {
    key: "dragSensitivity",
    label: "拖拽旋转灵敏度",
    ownerComponent: "orbit-showcase-camera",
    type: "number",
    unit: "rad/u",
    min: 0.2,
    max: 3.0,
    step: 0.1,
    defaultValue: 1.1,
    applyPolicy: "live",
    dependencyDomains: ["input", "camera"],
    impactScope: "declared_param",
  },
  {
    key: "turntableSpeed",
    label: "转台自动旋转速度",
    ownerComponent: "orbit-showcase-camera",
    type: "number",
    unit: "rad/s",
    min: -2.0,
    max: 2.0,
    step: 0.05,
    defaultValue: 0.25,
    applyPolicy: "live",
    dependencyDomains: ["camera", "scene"],
    impactScope: "declared_param",
  },
  {
    key: "showcaseFov",
    label: "展台镜头视野角",
    ownerComponent: "orbit-showcase-camera",
    type: "number",
    unit: "deg",
    min: 24,
    max: 65,
    step: 1,
    defaultValue: 38,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["fov"],
  },
  {
    key: "materialFinish",
    label: "材质工艺族群",
    ownerComponent: "tactile-material-craft",
    type: "string",
    options: ["ceramic", "ash-wood", "brushed-brass", "matte-stone"],
    defaultValue: "ceramic",
    applyPolicy: "live",
    dependencyDomains: ["material", "audio"],
    impactScope: "declared_param",
  },
  {
    key: "surfaceColor",
    label: "主材质颜色",
    ownerComponent: "tactile-material-craft",
    type: "color",
    defaultValue: "#d97a54",
    applyPolicy: "live",
    dependencyDomains: ["material"],
    impactScope: "declared_param",
    aliases: ["color", "颜色"],
  },
  {
    key: "surfaceRoughness",
    label: "表面粗糙度",
    ownerComponent: "tactile-material-craft",
    type: "number",
    min: 0.08,
    max: 0.96,
    step: 0.02,
    defaultValue: 0.56,
    applyPolicy: "live",
    dependencyDomains: ["material"],
    impactScope: "declared_param",
    aliases: ["roughness", "粗糙度"],
  },
  {
    key: "surfaceMetalness",
    label: "金属质感",
    ownerComponent: "tactile-material-craft",
    type: "number",
    min: 0,
    max: 0.95,
    step: 0.01,
    defaultValue: 0.04,
    applyPolicy: "live",
    dependencyDomains: ["material"],
    impactScope: "declared_param",
    aliases: ["metalness"],
  },
  {
    key: "glazeSheen",
    label: "釉面微光泽",
    ownerComponent: "tactile-material-craft",
    type: "number",
    min: 0,
    max: 1.0,
    step: 0.05,
    defaultValue: 0.35,
    applyPolicy: "live",
    dependencyDomains: ["material"],
    impactScope: "declared_param",
  },
  {
    key: "turntableRimLight",
    label: "展台轮廓光强度",
    ownerComponent: "tactile-material-craft",
    type: "number",
    min: 0,
    max: 2.5,
    step: 0.05,
    defaultValue: 1.05,
    applyPolicy: "live",
    dependencyDomains: ["material", "scene"],
    impactScope: "declared_param",
  },
  {
    key: "clayResistance",
    label: "泥料阻力手感",
    ownerComponent: "surface-sculpt-paint",
    type: "number",
    unit: "x",
    min: 0.25,
    max: 2.5,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["tactile_craft", "simulation"],
    impactScope: "declared_param",
  },
  {
    key: "brushRadius",
    label: "推塑笔刷范围",
    ownerComponent: "surface-sculpt-paint",
    type: "number",
    unit: "band",
    min: 0.08,
    max: 0.45,
    step: 0.02,
    defaultValue: 0.2,
    applyPolicy: "live",
    dependencyDomains: ["tactile_craft", "input"],
    impactScope: "declared_param",
  },
  {
    key: "brushStrength",
    label: "推塑力度",
    ownerComponent: "surface-sculpt-paint",
    type: "number",
    unit: "m/s",
    min: 0.05,
    max: 0.65,
    step: 0.05,
    defaultValue: 0.25,
    applyPolicy: "live",
    dependencyDomains: ["tactile_craft", "simulation"],
    impactScope: "declared_param",
  },
  {
    key: "wheelSpinRpm",
    label: "陶轮转速",
    ownerComponent: "surface-sculpt-paint",
    type: "number",
    unit: "rpm",
    min: 0,
    max: 120,
    step: 5,
    defaultValue: 45,
    applyPolicy: "live",
    dependencyDomains: ["tactile_craft", "audio"],
    impactScope: "declared_param",
  },
  {
    key: "profileRingCount",
    label: "纵截面环数",
    ownerComponent: "surface-sculpt-paint",
    type: "number",
    unit: "rings",
    min: 6,
    max: 24,
    step: 2,
    defaultValue: 12,
    applyPolicy: "next_restart",
    dependencyDomains: ["tactile_craft", "scene"],
    impactScope: "declared_param",
  },
]);

const RULE_PUZZLE_MECHANICS_PARAMETERS = parseParams([
  {
    key: "detentSteps",
    label: "齿轮分度齿数",
    ownerComponent: "mechanism-graph",
    type: "number",
    unit: "steps",
    min: 4,
    max: 12,
    step: 1,
    defaultValue: 4,
    applyPolicy: "next_restart",
    dependencyDomains: ["puzzle_logic", "simulation"],
    impactScope: "declared_param",
  },
  {
    key: "cascadeCooldownTicks",
    label: "连锁棘轮冷却帧",
    ownerComponent: "mechanism-graph",
    type: "number",
    unit: "ticks",
    min: 0,
    max: 12,
    step: 1,
    defaultValue: 3,
    applyPolicy: "live",
    dependencyDomains: ["puzzle_logic", "input", "effects"],
    impactScope: "declared_param",
  },
  {
    key: "jamPenaltyEnabled",
    label: "启用卡死互锁检测",
    ownerComponent: "mechanism-graph",
    type: "boolean",
    defaultValue: true,
    applyPolicy: "live",
    dependencyDomains: ["puzzle_logic", "audio"],
    impactScope: "declared_param",
  },
  {
    key: "hintGlowEnabled",
    label: "启用对齐提示微光",
    ownerComponent: "mechanism-graph",
    type: "boolean",
    defaultValue: true,
    applyPolicy: "live",
    dependencyDomains: ["ui", "material"],
    impactScope: "declared_param",
  },
  {
    key: "moveBudget",
    label: "步数上限",
    ownerComponent: "turn-tick-puzzle",
    type: "number",
    unit: "moves",
    min: 3,
    max: 40,
    step: 1,
    defaultValue: 12,
    applyPolicy: "next_restart",
    dependencyDomains: ["puzzle_logic", "ui"],
    impactScope: "declared_param",
  },
  {
    key: "allowUndoRecovery",
    label: "允许一步撤销恢复",
    ownerComponent: "turn-tick-puzzle",
    type: "boolean",
    defaultValue: true,
    applyPolicy: "live",
    dependencyDomains: ["puzzle_logic", "input"],
    impactScope: "declared_param",
  },
  {
    key: "parMoves",
    label: "星级参考步数",
    ownerComponent: "turn-tick-puzzle",
    type: "number",
    unit: "moves",
    min: 1,
    max: 25,
    step: 1,
    defaultValue: 5,
    applyPolicy: "live",
    dependencyDomains: ["puzzle_logic", "ui"],
    impactScope: "declared_param",
  },
]);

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
    moduleIds: Object.freeze(["driving-physics", "follow-camera-3c", "drift-feedback"]),
    inputActions: Object.freeze(["throttle", "brake", "steer", "drift", "nitro", "restart"]),
    declaredParameters: ACTION_DRIVING_PARAMETERS,
  }),
  "tactile-object-studio": Object.freeze({
    id: "tactile-object-studio",
    displayName: "静物手作工坊能力包 (Tactile Object Studio)",
    summary: "阻尼展台环绕镜头、陶土/木材/拉丝黄铜材质工艺切换与表面推塑/上釉/撤销交互。",
    defaultArtRecipeFamily: "sunlit-craft-ceramic",
    moduleIds: Object.freeze(["orbit-showcase-camera", "tactile-material-craft", "surface-sculpt-paint"]),
    inputActions: Object.freeze(["orbit_drag", "sculpt_stroke", "select_glaze", "fire_kiln", "undo_stroke", "restart"]),
    declaredParameters: TACTILE_OBJECT_STUDIO_PARAMETERS,
  }),
  "rule-puzzle-mechanics": Object.freeze({
    id: "rule-puzzle-mechanics",
    displayName: "机关与规则解谜能力包 (Rule & Puzzle Mechanics)",
    summary: "齿轮/杠杆/棘轮耦合状态图、卡死检测、步数与撤回恢复闭环以及 2D/3D 统一投影。",
    defaultArtRecipeFamily: "tactile-clockwork-diorama",
    moduleIds: Object.freeze(["mechanism-graph", "turn-tick-puzzle"]),
    inputActions: Object.freeze(["interact_node", "rotate_cw", "rotate_ccw", "undo_move", "hint_pulse", "restart"]),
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

function splitClauses(prompt: string): string[] {
  return prompt
    .split(/[，。；！？,;!?\n]+/u)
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
  const quoted = prompt.match(/《([^》]{1,40})》/u) ?? prompt.match(/"([^"]{2,40})"/u);
  if (quoted?.[1]?.trim()) return quoted[1].trim().slice(0, 80);
  const firstClause = splitClauses(prompt)[0] ?? prompt.trim();
  const stripped = firstClause
    .replace(/^(?:请|帮我)?(?:做|制作|开发|创建|我想要)(?:一款|一个|个)?(?:真正可玩(?:的)?|原创(?:的)?)?/u, "")
    .replace(/^(?:make|build|create)\s+(?:a|an)\s+/iu, "")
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
  const nextId = (prefix: string) => `${prefix}-${seq++}`;

  if (explicitEngine) {
    requirements.push({
      id: nextId("engine"),
      category: "engine",
      text: `明确指定引擎：${explicitEngine}`,
      mustPreserve: true,
      deliveredInFirstPlayable: true,
    });
  }

  // Extract exclusions verbatim so nothing ever overrides negative constraints (e.g. "不要海边", "不要车队")
  for (const clause of clauses) {
    if (NEGATION_RE.test(clause)) {
      requirements.push({
        id: nextId("excl"),
        category: "exclusion",
        text: clause.slice(0, 220),
        mustPreserve: true,
        deliveredInFirstPlayable: true,
      });
    }
  }

  // Extract explicit control requirements (keyboard / mobile touch / drag / chord)
  if (/键盘|触屏|手机|竖屏|鼠标|拖拽|\b(?:keyboard|touch|mobile|mouse|drag|gamepad)\b/iu.test(prompt)) {
    const controlClauses = clauses.filter(
      (c) => !NEGATION_RE.test(c) && /键盘|触屏|手机|竖屏|鼠标|拖拽|\b(?:keyboard|touch|mobile|mouse|drag|gamepad)\b/iu.test(c),
    );
    if (controlClauses.length > 0) {
      requirements.push({
        id: nextId("ctrl"),
        category: "control",
        text: controlClauses[0]!.slice(0, 220),
        mustPreserve: true,
        deliveredInFirstPlayable: true,
      });
    }
  }

  // Extract explicit art style cues
  const artClauses = clauses.filter(
    (c) =>
      !NEGATION_RE.test(c) &&
      /赛璐璐|水墨|剪纸|像素|版画|彩铅|写实|暮光|雨夜|陶艺|黄铜|微缩|霓虹|纸雕|\b(?:cel|ink|paper|pixel|noir|ceramic|brass|diorama|watercolor|neon)\b/iu.test(
        c,
      ),
  );
  if (artClauses.length > 0) {
    requirements.push({
      id: nextId("art"),
      category: "art_style",
      text: artClauses[0]!.slice(0, 220),
      mustPreserve: true,
      deliveredInFirstPlayable: true,
    });
  }

  // Extract primary genre / action clauses (non-negated)
  const coreClauses = clauses.filter((c) => !NEGATION_RE.test(c) && !BACKGROUND_REFERENCE_RE.test(c));
  if (coreClauses.length > 0) {
    requirements.push({
      id: nextId("action"),
      category: "action",
      text: coreClauses.slice(0, 2).join("；").slice(0, 220),
      mustPreserve: true,
      deliveredInFirstPlayable: true,
    });
  }

  // Detect explicit content counts / large scope that exceed fast first-playable budget -> honest staged delivery!
  let phaseNum = 2;
  for (const rule of MULTI_STAGE_SCOPE_PATTERNS) {
    for (const clause of clauses) {
      if (NEGATION_RE.test(clause)) continue;
      if (!rule.regex.test(clause)) continue;
      const reqId = nextId("scope");
      requirements.push({
        id: reqId,
        category: rule.category,
        text: clause.slice(0, 220),
        mustPreserve: true,
        deliveredInFirstPlayable: false,
        deferredPhaseNote: `已保留原始需求并排入阶段 ${phaseNum}（${rule.phaseTitle}），首版先交付完整核心切片。`,
      });
      deferredPhases.push({
        phase: phaseNum,
        title: rule.phaseTitle,
        preservedRequirementIds: [reqId],
        deliverables: [`完整兑现用户原始要求：${clause.slice(0, 180)}`],
        reason: rule.reason,
      });
      phaseNum += 1;
      break;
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

  // Hybrid checks first so specialized rules atop capability packs are NEVER misclassified as pure composition!
  if (dimension === "3d" && hasDrivingHybrid) {
    const isRooftop = /屋顶|送信|跳/.test(positiveText);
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
    const isOrbital = /星轨|苗圃|光.*开花/.test(positiveText);
    const isFloodgate = /水电站|排水闸|配电台/.test(positiveText);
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
  if (/推理|账册|展签|磁带|\bdeduction\b/iu.test(prompt)) return "deduction-clue-rule";
  if (/节奏|节拍|水母|水盆|灯笼|\brhythm\b/iu.test(prompt)) return "rhythm-timing-rule";
  if (/种子|果园|渔港|商店|订单|\b(?:shop|market|inventory)\b/iu.test(prompt)) return "inventory-order-rule";
  if (/铁路|道岔|信号|\brailway\b/iu.test(prompt)) return "signal-dispatch-rule";
  if (/书信|小说|列车|\bnarrative\b/iu.test(prompt)) return "branching-narrative-rule";
  if (/天平|棋盘|\bstrategy\b/iu.test(prompt)) return "turn-board-rule";
  if (/丝网|套印|\bscreen[- ]?print\b/iu.test(prompt)) return "layer-registration-rule";
  if (/滑翔|\bglide\b/iu.test(prompt)) return "glider-thermal-rule";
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
        if (
          /暮光|午夜|雨夜|夜雨|剪影|霓虹|赛博|月光|月面|深夜|屋顶|\b(?:twilight|noir|midnight|nocturnal|rainy?\s*night|neon|moon)\b/iu.test(
            combined,
          )
        ) {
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
  const excludesCoastal = /不要海边|不要海岸|无海边|别用海滨|\b(?:no\s+coast(?:al)?|without\s+coast)\b/iu.test(
    params.prompt,
  );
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
  const safeSlug = recipe.family.replace(/[^a-z0-9-]/g, "-");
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
  customModuleIds: readonly string[];
  recipe: ArtRecipe;
  declaredParameters: readonly DeclaredParameterSpec[];
}): string {
  const { intentRecord, creationLane, matchedPacks, customModuleIds, recipe, declaredParameters } = params;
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
    `Creation Lane: ${creationLane}`,
    `Matched Capability Packs: ${matchedPacks.length > 0 ? matchedPacks.join(", ") : "none (brand-new controlled module)"}`,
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
  const rawPrompt = input.prompt.trim();
  if (!rawPrompt) {
    throw new Error("FastFirstPlayableDirector requires a non-empty prompt.");
  }

  const positiveText = positiveGameplayText(rawPrompt);
  const explicitEngine = input.engineId ?? detectExplicitEngine(rawPrompt);
  const inferredDimension: "2d" | "3d" = (() => {
    if (explicitEngine === "phaser-2d") return "2d";
    if (explicitEngine === "three-3d") return "3d";
    if (TWO_D_EXPLICIT_CUE.test(positiveText) && !/\b3d\b|三维/iu.test(positiveText)) return "2d";
    if (THREE_D_CUE.test(positiveText)) return "3d";
    return "2d";
  })();
  const engineId: FastDirectorEngineId = explicitEngine ?? (inferredDimension === "3d" ? "three-3d" : "phaser-2d");

  const normalizedTitle = deriveConciseTitle(rawPrompt, input.projectName);
  const { requirements, deferredPhases } = extractExplicitRequirements(rawPrompt, explicitEngine);
  const routing = routeCreationLane(positiveText, rawPrompt, engineId, inferredDimension);

  const artRecipe = ArtRecipeSchema.parse(
    resolveCuratedArtRecipe({
      prompt: rawPrompt,
      positiveText,
      ...(input.artDirectionHint ? { artDirectionHint: input.artDirectionHint } : {}),
      ...(input.preferredArtRecipeFamily ? { preferredFamily: input.preferredArtRecipeFamily } : {}),
      matchedPacks: routing.matchedCapabilityPacks,
    }),
  );
  const runtimeArtBinding = projectArtRecipeToRuntimeBinding(artRecipe);
  const lookSpec = projectArtRecipeToLookSpec(artRecipe);
  const declaredParameters = assembleDeclaredParameters(routing.matchedCapabilityPacks);
  const capabilityModules = Object.freeze(
    routing.matchedCapabilityPacks.flatMap((id) => [...CAPABILITY_PACK_CATALOG[id].moduleIds]),
  );
  const starterAssetPlan = buildStarterAssetPlan(artRecipe, normalizedTitle, inferredDimension);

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
      confidence: input.preferredArtRecipeFamily ? 1.0 : 0.9,
      rationale: `装配 ${artRecipe.displayName} 视觉家族与三机位构图（开场/核心动作/高潮结算）。`,
    },
  ];

  const followUpSuggestions: string[] = [
    ...(routing.matchedCapabilityPacks.includes("action-driving")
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
      routing.matchedCapabilityPacks.length > 0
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
    customModuleIds: routing.customModuleIds,
    recipe: artRecipe,
    declaredParameters,
  });

  const deferredAsyncDoc = DeferredAsyncDocPlanSchema.parse({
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
  });

  const customModuleBudget = CustomBehaviorModuleBudgetSchema.parse({
    requiresCustomBehaviorModule: routing.customModuleIds.length > 0,
    maxNewModules: routing.creationLane === "capability_composition" ? 0 : routing.creationLane === "hybrid_new_rules" ? 1 : 3,
    suggestedModuleIds: [...routing.customModuleIds],
    capabilityMode: routing.capabilityMode,
    rationale: routing.laneReason,
  });

  const routingDurationMs = Number((performance.now() - started).toFixed(3));

  return {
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
  const nextRecipe =
    patch.artRecipeFamily && patch.artRecipeFamily !== basePlan.artRecipeFamily
      ? resolveCuratedArtRecipe({
          prompt: basePlan.intentRecord.rawPrompt,
          positiveText: positiveGameplayText(basePlan.intentRecord.rawPrompt),
          preferredFamily: patch.artRecipeFamily,
          matchedPacks: basePlan.matchedCapabilityPacks,
        })
      : basePlan.artRecipe;

  const nextIntent = IntentRecordSchema.parse({
    ...basePlan.intentRecord,
    normalizedTitle: patch.title ?? basePlan.intentRecord.normalizedTitle,
    firstPlayableScope: {
      ...basePlan.intentRecord.firstPlayableScope,
      coreAction: patch.coreAction ?? basePlan.intentRecord.firstPlayableScope.coreAction,
      primaryOutcome: patch.primaryOutcome ?? basePlan.intentRecord.firstPlayableScope.primaryOutcome,
      errorRecoveryPath: patch.errorRecoveryPath ?? basePlan.intentRecord.firstPlayableScope.errorRecoveryPath,
    },
    followUpSuggestions: patch.followUpSuggestions ?? basePlan.intentRecord.followUpSuggestions,
  });

  const nextDirectorSpec = DirectorSpecSchema.parse({
    ...basePlan.compactDirectorSpec,
    genreAnchor: {
      ...basePlan.compactDirectorSpec.genreAnchor,
      nativeFun: nextIntent.firstPlayableScope.coreAction,
      outcome: nextIntent.firstPlayableScope.primaryOutcome,
      ...(patch.signatureTwist ? { signatureTwist: patch.signatureTwist } : {}),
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
