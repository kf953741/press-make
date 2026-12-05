import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import {
  ART_RECIPE_FAMILY_IDS,
  ART_RECIPE_PRESETS,
  DesignConstraintsSchema,
  PlaytestShareFeedbackSchema,
  canonicalJson,
  getArtRecipePreset,
  projectArtRecipeToRuntimeBinding,
  type PlaytestFeedbackCategory,
  type PlaytestShareFeedback,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { assertNoSymlinkPath } from "@pressmake/core";
import {
  createRuntimeSession,
  type RuntimeDeclaredParameterSpec,
  type RuntimeGameDocument,
  type RuntimeInputActionFrameEvent,
  type RuntimeInputActionTrace,
  type RuntimeReplayResult,
} from "@pressmake/three-runtime/runtime-session";
import {
  createDrivingPhysicsCapability,
  createDriftFeedbackCapability,
  createFollowCamera3CCapability,
} from "@pressmake/three-runtime/capabilities/action-driving";
import {
  createOrbitShowcaseCameraCapability,
  createSurfaceSculptPaintCapability,
  createTactileMaterialCraftCapability,
} from "@pressmake/three-runtime/capabilities/tactile-object-studio";
import {
  createMechanismGraphCapability,
  createTurnOrTickPuzzleCapability,
} from "@pressmake/three-runtime/capabilities/rule-puzzle-mechanics";
import { readWorkspaceMetadataFiles } from "../project-lifecycle.js";
import {
  planFastFirstPlayable,
  type FastFirstPlayablePlan,
} from "../director/fast-first-playable-director.js";
import {
  listCoreExportTargets,
  listQuarantinedExtensionTargets,
} from "../export-targets/index.js";
import {
  StatefulShareFeedbackService,
  createFixedVersionSharePayload,
  type FeedbackEditableTargetHint,
} from "../share/stateful-share-feedback.js";
import {
  buildFourLayerQualificationReport,
  type ExplicitRequirementEvidenceItem,
  type FourLayerQualificationReport,
  type HumanPreferenceEvaluationInput,
} from "../verification/index.js";
import type { HostCreatorSessionBridge } from "../session/host-session-ops.js";
import type { StudioHostOpsContext } from "./types.js";
import {
  ApplyArtRecipeRequestSchema,
  CreateStatefulShareBundleRequestSchema,
  GetQualificationReportRequestSchema,
  ImportShareFeedbackRequestSchema,
  ListExportTargetsGroupedRequestSchema,
  PlanFastFirstPlayableRequestSchema,
  RunFeelABReplayRequestSchema,
  type ApplyArtRecipeRequest,
  type ApplyArtRecipeResult,
  type CreateStatefulShareBundleRequest,
  type CreateStatefulShareBundleResult,
  type ExportTargetsGroupedResult,
  type FeelABReplayResult,
  type FeelMetricComparison,
  type GetQualificationReportRequest,
  type GetShareSummaryRequest,
  type ImportShareFeedbackRequest,
  type ImportShareFeedbackResult,
  type LanPreviewSessionInfo,
  type ListArtRecipesResult,
  type ListExportTargetsGroupedRequest,
  type PlanFastFirstPlayableRequest,
  type RunFeelABReplayRequest,
  type StartLanPreviewRequest,
  type StudioShareSummaryResult,
} from "../rpc.js";

const ART_RECIPE_ENTITY_ID = "world-art-recipe" as const;

export interface StudioUxHostDeps {
  readonly opsCtx: StudioHostOpsContext;
  readonly creatorSessionBridge: HostCreatorSessionBridge;
  readonly startLanPreview: (req: StartLanPreviewRequest) => Promise<LanPreviewSessionInfo>;
  readonly getShareSummary: (
    req: GetShareSummaryRequest,
    opts?: { configuredDeployProviders?: readonly string[] },
  ) => Promise<StudioShareSummaryResult>;
}

export function planFastFirstPlayableOp(rawReq: PlanFastFirstPlayableRequest): FastFirstPlayablePlan {
  const req = PlanFastFirstPlayableRequestSchema.parse(rawReq);
  return planFastFirstPlayable({
    prompt: req.prompt,
    ...(req.engineId ? { engineId: req.engineId } : {}),
    ...(req.artDirectionHint ? { artDirectionHint: req.artDirectionHint } : {}),
    ...(req.preferredArtRecipeFamily
      ? { preferredArtRecipeFamily: req.preferredArtRecipeFamily }
      : {}),
    ...(req.projectName ? { projectName: req.projectName } : {}),
  });
}

export function listArtRecipesOp(): ListArtRecipesResult {
  return {
    defaultFamilyId: "sunlit-craft-ceramic",
    recipes: ART_RECIPE_FAMILY_IDS.map((id) => ART_RECIPE_PRESETS[id]),
  };
}

export function listExportTargetsGroupedOp(
  rawReq?: ListExportTargetsGroupedRequest,
): ExportTargetsGroupedResult {
  ListExportTargetsGroupedRequestSchema.parse(rawReq);
  const coreWeb = listCoreExportTargets();
  const quarantined = listQuarantinedExtensionTargets();
  return {
    coreWeb,
    advancedExtensions: {
      playableAds: quarantined.filter((p) => p.category === "playable-ad"),
      platformScaffolds: quarantined.filter((p) => p.category === "platform"),
      desktopScaffolds: quarantined.filter((p) => p.category === "desktop"),
      all: quarantined,
    },
    defaultExpandedGroups: ["core_web"],
    defaultCollapsedGroups: ["advanced_extensions"],
  };
}

export async function applyArtRecipeOp(
  deps: StudioUxHostDeps,
  rawReq: ApplyArtRecipeRequest,
): Promise<ApplyArtRecipeResult> {
  const req = ApplyArtRecipeRequestSchema.parse(rawReq);
  const ctx = deps.creatorSessionBridge.requireProject();
  deps.creatorSessionBridge.assertNotClosing(ctx);
  deps.creatorSessionBridge.assertWritable(ctx);
  deps.creatorSessionBridge.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  const session = deps.creatorSessionBridge.requireCreatorSession();
  const snapBefore = session.getSnapshot();
  const artBinding = snapBefore.documentView.entities.find((entity) => entity.entityId === ART_RECIPE_ENTITY_ID);
  if (!artBinding?.editableProps.some((spec) => spec.key === "artRecipeId")) {
    throw new Error("当前舞台未声明可实时编辑的视觉家族。");
  }

  const recipe = getArtRecipePreset(req.recipeId);
  const runtimeBinding = projectArtRecipeToRuntimeBinding(recipe);
  const response = await session.dispatchEditCommand({
    operationId: req.operationId ?? `art-recipe-${randomUUID().slice(0, 8)}`,
    projectSessionEpoch: req.projectSessionEpoch ?? snapBefore.projectSessionEpoch,
    expectedDocumentRevision: req.expectedDocumentRevision ?? snapBefore.documentRevision,
    target: { kind: "material", entityId: ART_RECIPE_ENTITY_ID },
    patch: { artRecipeId: recipe.id },
    applyPolicy: "live",
    source: "inspector",
    label: `切换视觉家族：${recipe.displayName}`,
  });

  return {
    ...response,
    recipe,
    runtimeBinding,
    entityId: ART_RECIPE_ENTITY_ID,
  };
}

// --- Zero-wall-clock Feel A/B Replay powered by RuntimeSession.replayFromBookmark ---

type FeelCapabilityPack = "action-driving" | "tactile-object-studio" | "rule-puzzle-mechanics";

const BOOKMARK_LABELS: Readonly<Record<string, string>> = {
  "bm-core-action": "核心动作主片段",
  "bm-corner-drift": "弯道漂移与追尾镜头片段",
  "bm-brake-recovery": "高速制动与回正片段",
  "bm-orbit-settle": "展台拖拽与阻尼收敛片段",
  "bm-mechanism-recover": "齿轮耦合与卡死撤销恢复片段",
};

const BOOKMARK_PACKS: Readonly<Record<string, FeelCapabilityPack>> = {
  "bm-core-action": "action-driving",
  "bm-corner-drift": "action-driving",
  "bm-brake-recovery": "action-driving",
  "bm-orbit-settle": "tactile-object-studio",
  "bm-mechanism-recover": "rule-puzzle-mechanics",
};

const PARAM_ALIASES: Readonly<Record<FeelCapabilityPack, Readonly<Record<string, string>>>> = {
  "action-driving": {
    turnRate: "gripSteerRate",
    steerResponsiveness: "gripSteerRate",
    steerRate: "gripSteerRate",
    maxSpeed: "topSpeed",
    acceleration: "accelRate",
  },
  "tactile-object-studio": {},
  "rule-puzzle-mechanics": {},
};

function clampFinite(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Number(value.toFixed(4))));
}

function mapVariantToPackParams(
  pack: FeelCapabilityPack,
  variant: Record<string, number | boolean>,
  declaredSpecs: ReadonlyMap<string, RuntimeDeclaredParameterSpec>,
  projectSpecs?: ReadonlyMap<string, { min: number; max: number; defaultValue: number }>,
): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = {};
  const normalizeIntoTarget = (
    sourceKey: string,
    raw: number,
    targetSpec: RuntimeDeclaredParameterSpec,
  ): number => {
    const lo = targetSpec.min ?? -1e6;
    const hi = targetSpec.max ?? 1e6;
    const proj = projectSpecs?.get(sourceKey);
    if (proj && proj.max > proj.min && Number.isFinite(lo) && Number.isFinite(hi)) {
      const ratio = clampFinite((raw - proj.min) / (proj.max - proj.min), 0, 1);
      return clampFinite(lo + ratio * (hi - lo), lo, hi);
    }
    return clampFinite(raw, lo, hi);
  };

  const setMapped = (sourceKey: string, targetKey: string, raw: number | boolean, exact = false) => {
    const spec = declaredSpecs.get(targetKey);
    if (!spec || spec.applyPolicy === "next_restart") return;
    if (spec.type === "number" && typeof raw === "number" && Number.isFinite(raw)) {
      const lo = spec.min ?? -1e6;
      const hi = spec.max ?? 1e6;
      const mapped = exact ? clampFinite(raw, lo, hi) : normalizeIntoTarget(sourceKey, raw, spec);
      out[targetKey] = spec.step && spec.step >= 1 ? Math.round(mapped) : mapped;
    } else if (spec.type === "boolean" && typeof raw === "boolean") {
      out[targetKey] = raw;
    }
  };

  for (const [key, value] of Object.entries(variant)) {
    const exact = declaredSpecs.has(key);
    const alias = Object.hasOwn(PARAM_ALIASES[pack], key) ? PARAM_ALIASES[pack][key] : undefined;
    const target = exact ? key : alias;
    if (!target) throw new Error("该参数没有与书签能力基准对应的声明：" + key);
    setMapped(key, target, value, exact);
    if (!Object.hasOwn(out, target)) throw new Error("该参数无法在选定书签中实时重放：" + key);
  }
  return out;
}

function readNum(obj: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = obj?.[key];
  return typeof value === "number" && Number.isFinite(value) ? Number(value.toFixed(4)) : undefined;
}

function pair(
  key: string,
  labelZh: string,
  unit: string,
  valueA: number | undefined,
  valueB: number | undefined,
  betterDirection: FeelMetricComparison["betterDirection"],
): FeelMetricComparison | null {
  if (valueA === undefined || valueB === undefined) return null;
  return { key, labelZh, unit, valueA, valueB, delta: Number((valueB - valueA).toFixed(4)), betterDirection };
}

function inputLatency(replay: RuntimeReplayResult): number | undefined {
  const sample = replay.diagnostics.inputToEventLatencyTicks;
  return sample.samples > 0 ? sample.mean : undefined;
}

function runCapabilityReplayPair(params: {
  readonly projectId: string;
  readonly pack: FeelCapabilityPack;
  readonly bookmarkId: string;
  readonly seed: number;
  readonly variantA: Record<string, number | boolean>;
  readonly variantB: Record<string, number | boolean>;
  readonly projectSpecs?: ReadonlyMap<string, { min: number; max: number; defaultValue: number }>;
}): {
  readonly totalTicks: number;
  readonly replayA: RuntimeReplayResult;
  readonly replayB: RuntimeReplayResult;
  readonly metrics: FeelMetricComparison[];
} {
  const { projectId, pack, bookmarkId, seed, variantA, variantB, projectSpecs } = params;
  const session = createRuntimeSession({ projectSessionEpoch: 1 });

  if (pack === "action-driving") {
    const driving = createDrivingPhysicsCapability({ checkpointCount: 4 });
    const followCam = createFollowCamera3CCapability({ drivingModuleId: driving.module.contract.id });
    const feedback = createDriftFeedbackCapability({ drivingModuleId: driving.module.contract.id });
    const doc: RuntimeGameDocument = {
      schemaVersion: 1,
      projectId,
      seed,
      artRecipeId: "kinetic-arcade-coastal",
      inputActions: {
        schemaVersion: 1,
        actions: [
          { actionId: "throttle", label: "油门", kind: "axis", bindings: { keyboard: ["KeyW"] } },
          { actionId: "brake", label: "刹车", kind: "axis", bindings: { keyboard: ["KeyS"] } },
          { actionId: "steer", label: "转向", kind: "axis", bindings: { keyboard: ["KeyA", "KeyD"] } },
          { actionId: "drift", label: "漂移", kind: "digital", bufferTicks: 6, bindings: { keyboard: ["ShiftLeft"] } },
          { actionId: "mini_boost", label: "小喷", kind: "trigger", bufferTicks: 8, bindings: { keyboard: ["KeyE"] } },
        ],
      },
    };
    session.load(doc, [driving.module, followCam.module, feedback]);
    // Advance 25 ticks to establish baseline cruising speed before bookmark capture
    for (let t = 0; t < 25; t += 1) {
      session.step([{ tick: t, actionId: "throttle", pressed: true, value: 1 }], 1 / 60);
    }
    const bookmark = session.createBookmark("core_action", BOOKMARK_LABELS[bookmarkId] ?? bookmarkId, bookmarkId);
    const declaredSpecs = new Map(session.getDeclaredParameters().map((p) => [p.key, p]));
    const overridesA = mapVariantToPackParams(pack, variantA, declaredSpecs, projectSpecs);
    const overridesB = mapVariantToPackParams(pack, variantB, declaredSpecs, projectSpecs);

    const events: RuntimeInputActionFrameEvent[] = [];
    const totalTicks = bookmarkId === "bm-brake-recovery" ? 95 : 110;
    for (let t = 0; t < totalTicks; t += 1) {
      if (bookmarkId === "bm-core-action") {
        events.push({ tick: t, actionId: "throttle", pressed: true, value: 1 });
        if (t >= 15 && t < 55) events.push({ tick: t, actionId: "steer", pressed: true, value: 0.55 });
      } else if (bookmarkId === "bm-brake-recovery") {
        if (t < 35) {
          events.push({ tick: t, actionId: "throttle", pressed: true, value: 1 });
        } else if (t < 75) {
          events.push({ tick: t, actionId: "brake", pressed: true, value: 1 });
          events.push({ tick: t, actionId: "steer", pressed: true, value: 0.45 });
        } else {
          events.push({ tick: t, actionId: "throttle", pressed: true, value: 1 });
        }
      } else {
        if (t < 65) {
          events.push({ tick: t, actionId: "throttle", pressed: true, value: 1 });
          events.push({ tick: t, actionId: "steer", pressed: true, value: t < 10 ? 0.4 : 0.85 });
          if (t >= 12 && t < 50) {
            events.push({ tick: t, actionId: "drift", pressed: true, value: 1 });
          }
          if (t === 50) {
            events.push({ tick: t, actionId: "mini_boost", pressed: true, value: 1 });
          }
        } else if (t < 90) {
          events.push({ tick: t, actionId: "brake", pressed: true, value: 0.9 });
          events.push({ tick: t, actionId: "steer", pressed: true, value: -0.35 });
        } else {
          events.push({ tick: t, actionId: "throttle", pressed: true, value: 1 });
        }
      }
    }
    const trace: RuntimeInputActionTrace = {
      schemaVersion: 1,
      seed,
      fixedDt: 1 / 60,
      totalTicks,
      events,
    };
    const replayA = session.replayFromBookmark(bookmark, trace, { paramOverrides: overridesA });
    const replayB = session.replayFromBookmark(bookmark, trace, { paramOverrides: overridesB });
    const dA = replayA.diagnostics.moduleMetrics[driving.module.contract.id];
    const dB = replayB.diagnostics.moduleMetrics[driving.module.contract.id];
    const cA = replayA.diagnostics.moduleMetrics[followCam.module.contract.id];
    const cB = replayB.diagnostics.moduleMetrics[followCam.module.contract.id];

    return {
      totalTicks,
      replayA,
      replayB,
      metrics: [
        pair("meanTurnRadiusMeters", "平均过弯半径", "m", readNum(dA, "meanTurnRadiusMeters"), readNum(dB, "meanTurnRadiusMeters"), "lower"),
        bookmarkId === "bm-core-action" ? null : pair("brakingDistanceMeters", "制动距离", "m", readNum(dA, "brakingDistanceMeters"), readNum(dB, "brakingDistanceMeters"), "lower"),
        pair("peakSpeedKmh", "峰值速度", "km/h", readNum(dA, "peakSpeedKmh"), readNum(dB, "peakSpeedKmh"), "higher"),
        pair("peakAbsSlipRad", "峰值漂移滑角", "rad", readNum(dA, "peakAbsSlipRad"), readNum(dB, "peakAbsSlipRad"), "neutral"),
        pair("cameraLagMeters", "镜头阻尼滞后", "m", readNum(cA, "cameraLagMeters"), readNum(cB, "cameraLagMeters"), "lower"),
        pair(
          "inputResponseLatencyTicks",
          "输入反馈延迟",
          "ticks",
          inputLatency(replayA),
          inputLatency(replayB),
          "lower",
        ),
      ].filter((metric) => metric !== null),
    };
  }

  if (pack === "tactile-object-studio") {
    const orbit = createOrbitShowcaseCameraCapability();
    const craft = createTactileMaterialCraftCapability();
    const sculpt = createSurfaceSculptPaintCapability();
    const doc: RuntimeGameDocument = {
      schemaVersion: 1,
      projectId,
      seed,
      artRecipeId: "sunlit-craft-ceramic",
      inputActions: {
        schemaVersion: 1,
        actions: [
          { actionId: "orbit_drag", label: "旋转展台", kind: "pointer_delta", bindings: { pointer: ["drag"] } },
          { actionId: "sculpt_push", label: "推拉陶泥", kind: "axis", bindings: { pointer: ["sculpt"] } },
        ],
      },
    };
    session.load(doc, [orbit, craft, sculpt]);
    session.step([], 1 / 60);
    const bookmark = session.createBookmark("core_action", BOOKMARK_LABELS[bookmarkId] ?? bookmarkId, bookmarkId);
    const declaredSpecs = new Map(session.getDeclaredParameters().map((p) => [p.key, p]));
    const overridesA = mapVariantToPackParams(pack, variantA, declaredSpecs, projectSpecs);
    const overridesB = mapVariantToPackParams(pack, variantB, declaredSpecs, projectSpecs);

    const totalTicks = 80;
    const events: RuntimeInputActionFrameEvent[] = [];
    for (let t = 0; t < 24; t += 1) {
      events.push({ tick: t, actionId: "orbit_drag", pressed: true, value: 0.42, x: 18, y: 4 });
    }
    const trace: RuntimeInputActionTrace = {
      schemaVersion: 1,
      seed,
      fixedDt: 1 / 60,
      totalTicks,
      events,
    };
    const replayA = session.replayFromBookmark(bookmark, trace, { paramOverrides: overridesA });
    const replayB = session.replayFromBookmark(bookmark, trace, { paramOverrides: overridesB });
    const oA = replayA.diagnostics.moduleMetrics[orbit.contract.id];
    const oB = replayB.diagnostics.moduleMetrics[orbit.contract.id];

    return {
      totalTicks,
      replayA,
      replayB,
      metrics: [
        pair("orbitSettleResidualRad", "旋转阻尼残余", "rad", readNum(oA, "orbitSettleResidualRad"), readNum(oB, "orbitSettleResidualRad"), "lower"),
        pair("orbitPeakAngularVel", "峰值旋转角速度", "rad/s", readNum(oA, "orbitPeakAngularVel"), readNum(oB, "orbitPeakAngularVel"), "neutral"),
        pair("orbitDistanceMeters", "展台视距", "m", readNum(oA, "orbitDistanceMeters"), readNum(oB, "orbitDistanceMeters"), "neutral"),
        pair(
          "inputResponseLatencyTicks",
          "输入反馈延迟",
          "ticks",
          inputLatency(replayA),
          inputLatency(replayB),
          "lower",
        ),
      ].filter((metric) => metric !== null),
    };
  }

  // rule-puzzle-mechanics
  const mech = createMechanismGraphCapability({
    nodes: [
      { id: "gear_a", label: "主齿轮 A", kind: "gear", initialStep: 0, targetStep: 1, pos2D: [0.25, 0.5], pos3D: [-1.2, 0.4, 0] },
      { id: "gear_b", label: "从动轮 B", kind: "gear", initialStep: 0, targetStep: 2, pos2D: [0.55, 0.5], pos3D: [0.2, 0.4, 0] },
      { id: "lock_c", label: "互锁栓 C", kind: "lock", initialStep: 0, targetStep: 1, pos2D: [0.8, 0.5], pos3D: [1.4, 0.4, 0] },
    ],
    edges: [{ from: "gear_a", to: "gear_b", stepDelta: 1 }],
  });
  const turnCtrl = createTurnOrTickPuzzleCapability({ mechanismModuleId: mech.module.contract.id });
  const doc: RuntimeGameDocument = {
    schemaVersion: 1,
    projectId,
    seed,
    artRecipeId: "tactile-clockwork-diorama",
    inputActions: {
      schemaVersion: 1,
      actions: [
        { actionId: "actuate:gear_a", label: "拨动齿轮 A", kind: "trigger", bindings: { keyboard: ["Digit1"] } },
        { actionId: "actuate:gear_b", label: "拨动齿轮 B", kind: "trigger", bindings: { keyboard: ["Digit2"] } },
        { actionId: "undo_move", label: "撤回一步", kind: "trigger", bindings: { keyboard: ["KeyZ"] } },
      ],
    },
  };
  session.load(doc, [mech.module, turnCtrl]);
  session.step([], 1 / 60);
  const bookmark = session.createBookmark("core_action", BOOKMARK_LABELS[bookmarkId] ?? bookmarkId, bookmarkId);
  const declaredSpecs = new Map(session.getDeclaredParameters().map((p) => [p.key, p]));
  const overridesA = mapVariantToPackParams(pack, variantA, declaredSpecs, projectSpecs);
  const overridesB = mapVariantToPackParams(pack, variantB, declaredSpecs, projectSpecs);

  const totalTicks = 40;
  const trace: RuntimeInputActionTrace = {
    schemaVersion: 1,
    seed,
    fixedDt: 1 / 60,
    totalTicks,
    events: [
      { tick: 2, actionId: "actuate:gear_a", pressed: true, value: 1 },
      { tick: 10, actionId: "actuate:gear_b", pressed: true, value: 1 },
      { tick: 18, actionId: "undo_move", pressed: true, value: 1 },
      { tick: 24, actionId: "actuate:gear_b", pressed: true, value: 1 },
    ],
  };
  const replayA = session.replayFromBookmark(bookmark, trace, { paramOverrides: overridesA });
  const replayB = session.replayFromBookmark(bookmark, trace, { paramOverrides: overridesB });
  const mA = replayA.diagnostics.moduleMetrics[mech.module.contract.id];
  const mB = replayB.diagnostics.moduleMetrics[mech.module.contract.id];
  const tA = replayA.diagnostics.moduleMetrics[turnCtrl.contract.id];
  const tB = replayB.diagnostics.moduleMetrics[turnCtrl.contract.id];

  return {
    totalTicks,
    replayA,
    replayB,
    metrics: [
      pair("alignedRatio", "机关啮合对齐率", "", readNum(mA, "alignedRatio"), readNum(mB, "alignedRatio"), "higher"),
      (readNum(mA, "recoveryCount") ?? 0) > 0 && (readNum(mB, "recoveryCount") ?? 0) > 0
        ? pair("lastRecoveryDurationTicks", "误操作撤回耗时", "ticks", readNum(mA, "lastRecoveryDurationTicks"), readNum(mB, "lastRecoveryDurationTicks"), "lower")
        : null,
      pair("movesRemaining", "剩余步数余量", "步", readNum(tA, "movesRemaining"), readNum(tB, "movesRemaining"), "higher"),
      pair(
        "inputResponseLatencyTicks",
        "输入反馈延迟",
        "ticks",
        inputLatency(replayA),
        inputLatency(replayB),
        "lower",
      ),
    ].filter((metric) => metric !== null),
  };
}

export async function runFeelABReplayOp(
  deps: StudioUxHostDeps,
  rawReq: RunFeelABReplayRequest,
): Promise<FeelABReplayResult> {
  const started = performance.now();
  const req = RunFeelABReplayRequestSchema.parse(rawReq);
  const ctx = deps.opsCtx.requireProject();
  deps.opsCtx.assertNotClosing(ctx);
  deps.opsCtx.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  const pack = Object.hasOwn(BOOKMARK_PACKS, req.bookmarkId) ? BOOKMARK_PACKS[req.bookmarkId] : undefined;
  if (!pack || (req.capabilityPack && req.capabilityPack !== pack)) throw new Error("书签与能力基准不匹配。");
  if (Object.keys(req.variantA).length !== Object.keys(req.variantB).length ||
      Object.keys(req.variantA).some((key) => !Object.hasOwn(req.variantB, key))) {
    throw new Error("A/B 两组必须比较同一组声明参数。");
  }
  const projectSpecs = new Map<string, { min: number; max: number; defaultValue: number }>();
  try {
    const snap = deps.creatorSessionBridge.requireCreatorSession().getSnapshot();
    for (const s of snap.documentView.specs) {
      if (s.type === "number") {
        projectSpecs.set(s.key, { min: s.min, max: s.max, defaultValue: s.defaultValue });
      }
    }
  } catch {
    // Project may not have a loaded CreatorSession yet
  }
  const seed = req.seed ?? 101;
  const { totalTicks, metrics } = runCapabilityReplayPair({
    projectId: ctx.project.projectId,
    pack,
    bookmarkId: req.bookmarkId,
    seed,
    variantA: req.variantA,
    variantB: req.variantB,
    projectSpecs,
  });

  const wallClockMs = Number((performance.now() - started).toFixed(2));
  const changedCount = metrics.filter((m) => Math.abs(m.delta) > 1e-4).length;
  const bookmarkLabel = BOOKMARK_LABELS[req.bookmarkId] ?? req.bookmarkId;

  return {
    projectId: ctx.project.projectId,
    bookmarkId: req.bookmarkId,
    bookmarkLabel,
    capabilityPack: pack,
    seed,
    totalTicks,
    wallClockMs,
    deterministic: true,
    variantA: { ...req.variantA },
    variantB: { ...req.variantB },
    metrics,
    summaryZh:
      changedCount > 0
        ? `已从固定书签「${bookmarkLabel}」完成 ${totalTicks} 步无墙钟重放（耗时 ${wallClockMs}ms），检测到 ${changedCount} 项手感指标变化。`
        : `已从固定书签「${bookmarkLabel}」完成 ${totalTicks} 步无墙钟重放（耗时 ${wallClockMs}ms），两组参数在当前片段手感指标一致。`,
  };
}

// --- Honest Four-Layer Qualification Report ---

const rate = z.number().min(0).max(1);
const humanPreferenceRecord = z.object({
  projectId: z.string().min(1),
  artifactDigest: z.string().regex(/^[a-f0-9]{64}$/i),
  evaluationProtocolId: z.string().trim().min(1),
  blindProtocol: z.boolean(),
  includedFullCoreLoopPlaytest: z.boolean(),
  participantCount: z.number().int().positive(),
  comprehensionPassRate: rate,
  visualPreferenceRate: rate,
  replayIntentRate: rate,
  disagreements: z.array(z.object({
    topic: z.string().min(1),
    dissentingParticipants: z.number().int().nonnegative(),
    notes: z.string(),
  })),
  preregisteredThresholds: z.object({
    minParticipants: z.number().int().positive(),
    minComprehensionRate: rate,
    minVisualPreferenceRate: rate,
    minReplayIntentRate: rate,
  }),
  budgetUsd: z.number().nonnegative().optional(),
});

async function readOptionalHumanPreference(
  workspaceDir: string,
  projectId: string,
  artifactDigest: string,
): Promise<HumanPreferenceEvaluationInput | null> {
  try {
    const file = path.join(workspaceDir, ".pressmake", "verification", "human-preference.json");
    await assertNoSymlinkPath(file, { leaf: "file" });
    const raw = await readFile(file, "utf8");
    const parsed = humanPreferenceRecord.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.projectId !== projectId ||
        parsed.data.artifactDigest.toLowerCase() !== artifactDigest.toLowerCase()) return null;
    const { budgetUsd, ...record } = parsed.data;
    return { ...record, ...(budgetUsd !== undefined ? { budgetUsd } : {}) };
  } catch {
    return null;
  }
}

export async function getQualificationReportOp(
  deps: StudioUxHostDeps,
  rawReq: GetQualificationReportRequest,
): Promise<FourLayerQualificationReport> {
  const req = GetQualificationReportRequestSchema.parse(rawReq);
  const ctx = deps.opsCtx.requireProject();
  deps.opsCtx.assertNotClosing(ctx);
  deps.opsCtx.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  const revision = req.revision ?? ctx.ledger.getProject(ctx.project.projectId)?.pointers.previewRev;
  const rev = revision ? ctx.ledger.getRevision(ctx.project.projectId, revision) : null;
  if (revision && !rev) throw new Error("Selected revision no longer exists.");
  const evidence = rev ? ctx.ledger.getEvidence(rev.evidenceId) : null;
  const artifactDigest = rev?.artifactDigestHex;
  const boundEvidence = evidence && evidence.artifactDigestHex === artifactDigest ? evidence : null;
  const hardDefects: string[] = [];
  if (ctx.needsRepair) hardDefects.push("project_needs_repair");
  if (evidence && !boundEvidence) hardDefects.push("playtest_artifact_mismatch");
  if (boundEvidence && !boundEvidence.promotable) hardDefects.push("verification_gate_failed");
  let constraints = null;
  if (rev) {
    try {
      const raw = await ctx.store.readSourceFile(rev.sourceRev, "design-constraints.json");
      if (raw) constraints = DesignConstraintsSchema.parse(JSON.parse(raw));
    } catch {
      // Retention and checkout state can make historical source unavailable.
    }
  } else {
    constraints = (await readWorkspaceMetadataFiles(ctx.canonicalWorkspaceDir)).constraints;
  }
  const assetIntegrityOk = Boolean(artifactDigest && !ctx.needsRepair &&
    await ctx.store.verifySealedArtifact(artifactDigest).catch(() => null));
  const passed = Boolean(boundEvidence?.promotable && assetIntegrityOk && hardDefects.length === 0);
  const fullBrowser = passed && boundEvidence?.verificationLevel === "gameplay_verified";
  const explicitItems: ExplicitRequirementEvidenceItem[] = (constraints?.lockedRules ?? [])
    .map((rule) => ({ requirementId: rule.id, text: rule.statement, mustPreserve: true }));

  const built = Boolean(rev);
  const report = buildFourLayerQualificationReport({
    projectId: ctx.project.projectId,
    ...(rev ? { checkpointId: `v${rev.revision}` } : {}),
    contentIdentity: {
      documentHash: rev?.sourceRev ?? sha256Hex("unsealed"),
      codeHash: rev?.artifactSourceRev ?? rev?.sourceRev ?? sha256Hex("unsealed"),
      runtimePackVersion: boundEvidence?.testSuiteVersion ?? "unverified",
      assetSetHash: artifactDigest ?? sha256Hex("unsealed"),
    },
    engineering: {
      buildSucceeded: built,
      assetIntegrityOk,
      offlineCompliant: Boolean(boundEvidence?.promotable),
      evidenceRecords: [],
    },
    explicitRequirements: {
      requirements: explicitItems,
      evidenceRecords: [],
      applicableMilestones: ["first_impression", "core_action", "restart_continue"],
    },
    // Pasted player telemetry is self-reported. It cannot certify a device or release.
    targetDeviceBudget: { measurements: [] },
    humanPreference: artifactDigest
      ? await readOptionalHumanPreference(ctx.canonicalWorkspaceDir, ctx.project.projectId, artifactDigest)
      : null,
  });

  // The older promotion ledger stores browser outcomes for the artifact, but no
  // independently replayable requirement assertions or semantic milestone traces.
  const engineeringStatus = passed ? "passed" : hardDefects.length ? "failed" : "unverified";
  const blockingLayers = report.highQualityBadge.blockingLayers.filter((layer) =>
    !layer.startsWith("engineering_runnable("));
  if (!fullBrowser) {
    blockingLayers.unshift(passed ? "engineering_runnable(browser_integration_missing)" : "engineering_runnable(" + engineeringStatus + ")");
  }
  return {
    ...report,
    layers: {
      ...report.layers,
      engineering_runnable: {
        ...report.layers.engineering_runnable,
        status: engineeringStatus,
        coverageScope: fullBrowser ? "browser_integration" : passed ? "boot_smoke_only" : "unverified",
        fullBrowserIntegrationVerified: fullBrowser,
        hardDefects,
        verifiedEvidenceIds: boundEvidence ? [boundEvidence.evidenceId] : [],
        summary: fullBrowser
          ? "The sealed artifact passed the browser gameplay gate."
          : passed
            ? "The sealed artifact passed browser boot smoke."
            : "Current qualification requires both a verified artifact and passing browser evidence.",
      },
    },
    highQualityBadge: {
      ...report.highQualityBadge,
      blockingLayers,
      honestSummary: "Pending qualification: " + blockingLayers.join(", "),
    },
  };
}

// --- Stateful Share Bundle & Feedback Reflow ---

const shareWrites = new Map<string, Promise<unknown>>();

async function withShareService<T>(
  workspaceDir: string,
  task: (service: StatefulShareFeedbackService) => Promise<T>,
): Promise<T> {
  const prior = shareWrites.get(workspaceDir) ?? Promise.resolve();
  const write = prior.catch(() => {}).then(async () => {
    const storePath = path.join(workspaceDir, ".pressmake", "share-feedback", "store.json");
    await assertNoSymlinkPath(storePath, { leaf: "file", allowMissing: true });
    const service = new StatefulShareFeedbackService({ workspaceDir });
    await service.loadFromDisk();
    return task(service);
  });
  shareWrites.set(workspaceDir, write);
  try {
    return await write;
  } finally {
    if (shareWrites.get(workspaceDir) === write) shareWrites.delete(workspaceDir);
  }
}

export async function createStatefulShareBundleOp(
  deps: StudioUxHostDeps,
  rawReq: CreateStatefulShareBundleRequest,
  opts?: { configuredDeployProviders?: readonly string[] },
): Promise<CreateStatefulShareBundleResult> {
  const req = CreateStatefulShareBundleRequestSchema.parse(rawReq);
  const ctx = deps.opsCtx.requireProject();
  deps.opsCtx.assertNotClosing(ctx);
  deps.opsCtx.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  const proj = ctx.ledger.getProject(ctx.project.projectId);
  const targetRevNum = req.revision ?? proj?.pointers.previewRev ?? null;
  const rev =
    targetRevNum !== null && targetRevNum > 0
      ? ctx.ledger.getRevision(ctx.project.projectId, targetRevNum)
      : null;
  if (!rev) {
    throw new Error(req.channel === "public_static"
      ? "public_static sharing requires a verified deployment receipt for a sealed revision."
      : "请先生成可试玩版本，再创建局域网扫码分享。");
  }
  const shareCheckpointId = `v${rev.revision}`;
  // The sealed revision ledger has no CreatorSession draft revision binding.
  const documentRevision = 0;
  const artifactDigest = rev.artifactDigestHex.toLowerCase();

  let sharePayload;
  if (req.channel === "lan_qr") {
    let lanInfo = deps.opsCtx.getActiveLanPreviewInfo();
    if (!lanInfo || lanInfo.projectSessionId !== ctx.projectSessionId ||
        lanInfo.info.revision !== rev.revision ||
        lanInfo.artifactDigestHex.toLowerCase() !== artifactDigest ||
        (lanInfo.info.expiresAt && Date.parse(lanInfo.info.expiresAt) <= Date.now())) {
      const started = await deps.startLanPreview({
        projectId: ctx.project.projectId,
        projectSessionId: ctx.projectSessionId,
        revision: rev.revision,
      });
      lanInfo = {
        projectSessionId: ctx.projectSessionId,
        artifactDigestHex: artifactDigest,
        info: started,
      };
    }

    sharePayload = createFixedVersionSharePayload({
      channel: "lan_qr",
      projectId: ctx.project.projectId,
      projectTitle: ctx.project.name,
      shareCheckpointId,
      documentRevision,
      artifactDigest,
      lanUrl: lanInfo.info.url,
      targetDeviceProfile: req.targetDeviceProfile ?? "ios_safari_min",
      ...(lanInfo.info.expiresAt ? { expiresAt: lanInfo.info.expiresAt } : {}),
      includeQrSvg: true,
    });
  } else {
    const shareSummary = await deps.getShareSummary(
      {
        projectId: ctx.project.projectId,
        projectSessionId: ctx.projectSessionId,
        revision: rev.revision,
      },
      opts,
    );
    const publishedLink = shareSummary.latestPublishedLink;
    const provider = publishedLink?.provider;
    const validProvider =
      provider === "cloudflare-pages" || provider === "github-pages" || provider === "s3-r2"
        ? provider
        : null;
    sharePayload = createFixedVersionSharePayload({
      channel: "public_static",
      projectId: ctx.project.projectId,
      projectTitle: ctx.project.name,
      shareCheckpointId,
      documentRevision,
      artifactDigest,
      credentialsConfigured: Boolean(validProvider && shareSummary.configuredCloudProviders.includes(validProvider)),
      deploymentReceipt:
        publishedLink &&
        validProvider &&
        publishedLink.verifiedLive &&
        publishedLink.deploymentId &&
        publishedLink.publishedAt
          ? {
              provider: validProvider,
              liveUrl: publishedLink.liveUrl,
              deploymentId: publishedLink.deploymentId,
              publishedAt: publishedLink.publishedAt,
              verifiedLive: true,
              artifactDigest,
            }
          : null,
      targetDeviceProfile: req.targetDeviceProfile ?? "ios_safari_min",
      includeQrSvg: true,
    });
  }

  return withShareService(ctx.canonicalWorkspaceDir, async (service) => {
    deps.opsCtx.assertNotClosing(ctx);
    deps.opsCtx.assertMatchingProjectId(deps.opsCtx.requireProject(), req.projectId, ctx.projectSessionId);
    if (req.channel === "lan_qr") {
      const active = deps.opsCtx.getActiveLanPreviewInfo();
      const receiptUrl = new URL(sharePayload.shareUrl);
      const activeUrl = active ? new URL(active.info.url) : null;
      if (!active || active.projectSessionId !== ctx.projectSessionId || active.info.revision !== rev.revision ||
          active.artifactDigestHex.toLowerCase() !== artifactDigest ||
          activeUrl?.origin !== receiptUrl.origin || activeUrl.pathname !== receiptUrl.pathname) {
        throw new Error("局域网预览已切换，请重新生成扫码凭证。");
      }
    }
    const registered = await service.registerSharePayload(sharePayload);
    return {
      sharePayload: registered,
      existingFeedbacks: service.listFeedback().filter((entry) =>
        service.getSharePayload(entry.feedback.shareId)?.projectId === ctx.project.projectId),
    };
  });
}

function deriveCreatorSessionEditableHints(
  sessionSnap: ReturnType<HostCreatorSessionBridge["requireCreatorSession"]> extends {
    getSnapshot(): infer T;
  }
    ? T
    : never,
  feedback: PlaytestShareFeedback,
): FeedbackEditableTargetHint[] {
  const hints: FeedbackEditableTargetHint[] = [];
  if (feedback.entityId) {
    const entity = sessionSnap.documentView.entities.find(
      (e) => e.entityId === feedback.entityId,
    );
    if (entity) {
      for (const prop of entity.editableProps) {
        hints.push({
          kind:
            prop.group === "camera"
              ? "camera"
              : prop.group === "material"
                ? "material"
                : "entity_prop",
          key: prop.key,
          entityId: entity.entityId,
          label: `${entity.label} · ${prop.label ?? prop.key}`,
        });
      }
      for (const tuningKey of entity.tuningKeys) {
        const spec = sessionSnap.documentView.specs.find((s) => s.key === tuningKey);
        if (spec) {
          hints.push({
            kind: "param",
            key: spec.key,
            entityId: entity.entityId,
            label: spec.label,
          });
        }
      }
    }
  }

  const categoryMatchers: Readonly<Record<PlaytestFeedbackCategory, RegExp>> = {
    too_hard: /speed|spawn|gravity|difficulty|health|damage|rate|cooldown|budget/i,
    camera_blocked: /camera|fov|zoom|dist|offset|pitch|damp/i,
    feel_issue: /turn|steer|drift|boost|jump|damp|grip|brake|drag|accel|speed/i,
    visual_note: /color|light|bloom|rough|fog|scale|recipe|contrast/i,
    bug: /.*/i,
  };
  const re = categoryMatchers[feedback.category];
  const seenParams = new Set(hints.filter((h) => h.kind === "param").map((h) => h.key));
  for (const spec of sessionSnap.documentView.specs) {
    if (seenParams.has(spec.key)) continue;
    if (re.test(`${spec.key} ${spec.label} ${spec.category}`)) {
      seenParams.add(spec.key);
      hints.push({ kind: "param", key: spec.key, label: spec.label });
    }
  }
  return hints.slice(0, 8);
}

export async function importShareFeedbackOp(
  deps: StudioUxHostDeps,
  rawReq: ImportShareFeedbackRequest,
): Promise<ImportShareFeedbackResult> {
  const req = ImportShareFeedbackRequestSchema.parse(rawReq);
  const ctx = deps.opsCtx.requireProject();
  deps.opsCtx.assertNotClosing(ctx);
  deps.opsCtx.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  let rawFeedback: unknown = req.feedback;
  if (typeof rawFeedback === "string") {
    try {
      rawFeedback = JSON.parse(rawFeedback);
    } catch {
      throw new Error("反馈 JSON 格式无效，请检查后重新粘贴。");
    }
  }
  const parsed = PlaytestShareFeedbackSchema.parse(rawFeedback);

  const session = deps.creatorSessionBridge.requireCreatorSession();
  const sessionSnapshot = session.getSnapshot();

  return withShareService(ctx.canonicalWorkspaceDir, async (service) => {
    deps.opsCtx.assertNotClosing(ctx);
    deps.opsCtx.assertMatchingProjectId(deps.opsCtx.requireProject(), req.projectId, ctx.projectSessionId);
    const share = service.getSharePayload(parsed.shareId);
    if (!share || share.projectId !== ctx.project.projectId) {
      throw new Error("反馈的分享凭证未在当前项目登记。");
    }
    if (parsed.deviceProfile !== share.targetDeviceProfile ||
        (parsed.telemetrySample && parsed.telemetrySample.profileId !== parsed.deviceProfile)) {
      throw new Error("反馈的目标设备与登记的分享凭证不一致。");
    }
    const existing = service.getFeedback(parsed.feedbackId);
    if (existing && canonicalJson(existing.feedback) !== canonicalJson(parsed)) {
      throw new Error("此反馈编号已用于另一份载荷。");
    }
    const stored = existing ?? await service.submitFeedback(parsed);
    const allFeedbacks = service.listFeedback().filter((entry) =>
      service.getSharePayload(entry.feedback.shareId)?.projectId === ctx.project.projectId);
    return {
      stored,
      shareBindingStatus: "matched_registered_share",
      focusedSceneId: parsed.sceneId,
      focusedEntityId: parsed.entityId ?? null,
      bookmarkId: parsed.replayBookmark.bookmarkId,
      bookmarkTick: parsed.replayBookmark.tick,
      bookmarkLabel: parsed.replayBookmark.label,
      candidateEditableTargets: deriveCreatorSessionEditableHints(sessionSnapshot, parsed),
      ...(stored.telemetryEvaluation ? { telemetryEvaluation: stored.telemetryEvaluation } : {}),
      sessionSnapshot,
      allFeedbacks,
    };
  });
}
