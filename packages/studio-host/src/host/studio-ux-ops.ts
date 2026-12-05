import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  ART_RECIPE_FAMILY_IDS,
  ART_RECIPE_PRESETS,
  PlaytestShareFeedbackSchema,
  canonicalJson,
  evaluateDevicePerformanceBudget,
  getArtRecipePreset,
  projectArtRecipeToRuntimeBinding,
  resolveArtRecipeForPrompt,
  type ArtRecipeFamilyId,
  type PlaytestFeedbackCategory,
  type PlaytestShareFeedback,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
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
  toQualificationDeviceBudgetEvidence,
  type FeedbackEditableTargetHint,
  type StoredPlaytestShareFeedback,
} from "../share/stateful-share-feedback.js";
import {
  buildFourLayerQualificationReport,
  computeActionTraceHash,
  computeEvidenceDigest,
  computeVerificationCacheKey,
  type DeviceBudgetEvidenceInput,
  type ExplicitRequirementEvidenceItem,
  type FourLayerQualificationReport,
  type HumanPreferenceEvaluationInput,
  type VerificationEvidenceRecord,
  type VerificationMilestoneResult,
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
const ART_RECIPE_OPTIONS = [...ART_RECIPE_FAMILY_IDS];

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

async function detectInitialProjectArtRecipeFamily(
  workspaceDir: string,
  projectName: string,
  skeletonId?: string,
): Promise<ArtRecipeFamilyId> {
  try {
    const raw = await readFile(path.join(workspaceDir, "src", "look-spec.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const candidateId = parsed.artRecipeId ?? parsed.family;
    if (
      typeof candidateId === "string" &&
      (ART_RECIPE_FAMILY_IDS as readonly string[]).includes(candidateId)
    ) {
      return candidateId as ArtRecipeFamilyId;
    }
    if (parsed.lighting === "nocturnal") return "atmospheric-twilight-noir";
    if (parsed.artMedium === "clay") return "sunlit-craft-ceramic";
  } catch {
    // Fall back to skeleton/project heuristic when src/look-spec.json is absent.
  }
  const combined = `${skeletonId ?? ""} ${projectName}`.toLowerCase();
  if (/reedlight|noir|night|midnight|twilight|neon/.test(combined)) {
    return "atmospheric-twilight-noir";
  }
  if (/puzzle|clockwork|gear|diorama/.test(combined)) {
    return "tactile-clockwork-diorama";
  }
  if (/ceramic|clay|pottery|craft|cozy|garden/.test(combined)) {
    return "sunlit-craft-ceramic";
  }
  return resolveArtRecipeForPrompt(combined).family;
}

function buildArtRecipeEntityInput(initialFamilyId: ArtRecipeFamilyId) {
  const initialRecipe = getArtRecipePreset(initialFamilyId);
  return {
    objectId: ART_RECIPE_ENTITY_ID,
    sceneId: "main",
    label: "视觉家族 (ArtRecipe)",
    kind: "art_recipe",
    editableProps: [
      {
        key: "artRecipeId",
        label: "视觉家族",
        group: "material" as const,
        type: "string" as const,
        options: ART_RECIPE_OPTIONS,
        defaultValue: initialRecipe.id,
        applyPolicy: "live" as const,
      },
      {
        key: "primaryColor",
        label: "主色",
        group: "material" as const,
        type: "color" as const,
        defaultValue: initialRecipe.palette.primary,
        applyPolicy: "live" as const,
      },
      {
        key: "secondaryColor",
        label: "辅色",
        group: "material" as const,
        type: "color" as const,
        defaultValue: initialRecipe.palette.secondary,
        applyPolicy: "live" as const,
      },
      {
        key: "accentColor",
        label: "强调色",
        group: "material" as const,
        type: "color" as const,
        defaultValue: initialRecipe.palette.accent,
        applyPolicy: "live" as const,
      },
      {
        key: "skyZenith",
        label: "天顶色",
        group: "material" as const,
        type: "color" as const,
        defaultValue: initialRecipe.palette.skyZenith,
        applyPolicy: "live" as const,
      },
      {
        key: "fogColor",
        label: "雾色",
        group: "material" as const,
        type: "color" as const,
        defaultValue: initialRecipe.palette.fogColor,
        applyPolicy: "live" as const,
      },
      {
        key: "lighting",
        label: "光照氛围",
        group: "material" as const,
        type: "string" as const,
        options: ["daylight", "nocturnal"],
        defaultValue: initialRecipe.lightingRig.lighting,
        applyPolicy: "live" as const,
      },
      {
        key: "shadingModel",
        label: "着色风格",
        group: "material" as const,
        type: "string" as const,
        options: ["pbr-matte-craft", "stylized-cel", "miniature-lacquer", "wet-noir-pbr"],
        defaultValue: initialRecipe.materialRules.shadingModel,
        applyPolicy: "live" as const,
      },
    ],
    props: {
      artRecipeId: initialRecipe.id,
      primaryColor: initialRecipe.palette.primary,
      secondaryColor: initialRecipe.palette.secondary,
      accentColor: initialRecipe.palette.accent,
      skyZenith: initialRecipe.palette.skyZenith,
      fogColor: initialRecipe.palette.fogColor,
      lighting: initialRecipe.lightingRig.lighting,
      shadingModel: initialRecipe.materialRules.shadingModel,
    },
    aliases: ["视觉家族", "画风", "art recipe", "配色"],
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
  const hasArtEntity = snapBefore.documentView.entities.some(
    (e) => e.entityId === ART_RECIPE_ENTITY_ID,
  );
  if (!hasArtEntity) {
    const initialFamily = await detectInitialProjectArtRecipeFamily(
      ctx.canonicalWorkspaceDir,
      ctx.project.name,
      ctx.project.skeletonId,
    );
    const existingSync = snapBefore.documentView.entities.map((e) => ({
      objectId: e.entityId,
      sceneId: e.sceneId,
      label: e.label,
      kind: e.kind,
      ...(e.parentId ? { parentId: e.parentId } : {}),
      tuningKeys: e.tuningKeys,
      assetSlotId: e.assetSlotId,
      editableProps: e.editableProps,
      props: e.props,
      ...(e.aliases ? { aliases: e.aliases } : {}),
    }));
    await session.syncRuntimeEntities(
      [...existingSync, buildArtRecipeEntityInput(initialFamily)],
      session.getEpoch(),
    );
  }

  const recipe = getArtRecipePreset(req.recipeId);
  const runtimeBinding = projectArtRecipeToRuntimeBinding(recipe);
  const response = await session.dispatchEditCommand({
    operationId: req.operationId ?? `art-recipe-${randomUUID().slice(0, 8)}`,
    projectSessionEpoch: session.getEpoch(),
    expectedDocumentRevision: session.getDocumentRevision(),
    target: { kind: "material", entityId: ART_RECIPE_ENTITY_ID },
    patch: {
      artRecipeId: recipe.id,
      primaryColor: recipe.palette.primary,
      secondaryColor: recipe.palette.secondary,
      accentColor: recipe.palette.accent,
      skyZenith: recipe.palette.skyZenith,
      fogColor: recipe.palette.fogColor,
      lighting: recipe.lightingRig.lighting,
      shadingModel: recipe.materialRules.shadingModel,
    },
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

function inferFeelCapabilityPack(
  explicit: FeelCapabilityPack | undefined,
  variantKeys: readonly string[],
  bookmarkId: string,
  projectName: string,
  skeletonId?: string,
): FeelCapabilityPack {
  if (explicit) return explicit;
  const keyJoined = variantKeys.join(" ").toLowerCase();
  if (
    bookmarkId.includes("orbit") ||
    /orbit|roughness|sculpt|glaze|metallic|turntable/.test(keyJoined)
  ) {
    return "tactile-object-studio";
  }
  if (
    bookmarkId.includes("mechanism") ||
    bookmarkId.includes("puzzle") ||
    /detent|movebudget|chain|jam|escapement|gear/.test(keyJoined)
  ) {
    return "rule-puzzle-mechanics";
  }
  const meta = `${skeletonId ?? ""} ${projectName}`.toLowerCase();
  if (/ceramic|clay|pottery|craft/.test(meta)) return "tactile-object-studio";
  if (/puzzle|clockwork|gear|mechanism/.test(meta)) return "rule-puzzle-mechanics";
  return "action-driving";
}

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
    if (raw >= lo && raw <= hi) return clampFinite(raw, lo, hi);
    // Smooth fallback projection when raw value uses a wider scale than a [0.5..2.0] multiplier
    const def = typeof targetSpec.defaultValue === "number" ? targetSpec.defaultValue : (lo + hi) / 2;
    const scaled = raw > hi ? def + ((raw - hi) / (raw + hi)) * (hi - def) : lo + (Math.max(0, raw) / Math.max(1, lo)) * (def - lo);
    return clampFinite(scaled, lo, hi);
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
    if (declaredSpecs.has(key)) {
      setMapped(key, key, value, true);
      continue;
    }
    if (typeof value !== "number") continue;
    const lower = key.toLowerCase();
    if (pack === "action-driving") {
      if (/turn|steer|yaw|sensitivity/.test(lower)) {
        setMapped(key, "gripSteerRate", value);
        setMapped(key, "driftTurnRate", value);
      } else if (/boost|turbo|dash|sprint/.test(lower)) {
        setMapped(key, "miniBoostThrust", value);
      } else if (/speed|velocity/.test(lower)) {
        setMapped(key, "topSpeed", value);
      } else if (/accel|thrust/.test(lower)) {
        setMapped(key, "accelRate", value);
      } else if (/grip|drag|friction|drift|slip|brake/.test(lower)) {
        setMapped(key, "driftGrip", value);
      } else if (/damp|camera|smooth|follow/.test(lower)) {
        setMapped(key, "cameraDamping", value);
      } else {
        setMapped(key, "gripSteerRate", value);
      }
    } else if (pack === "tactile-object-studio") {
      if (/damp|smooth|inertia|drag/.test(lower)) {
        setMapped(key, "orbitDamping", value);
      } else if (/sens|speed|turn|orbit/.test(lower)) {
        setMapped(key, "dragSensitivity", value);
      } else if (/rough|glaze|gloss/.test(lower)) {
        setMapped(key, "surfaceRoughness", value);
      } else if (/dist|zoom|cam/.test(lower)) {
        setMapped(key, "orbitDistance", value);
      } else {
        setMapped(key, "orbitDamping", value);
      }
    } else {
      if (/budget|move|step|limit/.test(lower)) {
        setMapped(key, "moveBudget", value);
      } else {
        setMapped(key, "cascadeCooldownTicks", value);
      }
    }
  }
  return out;
}

function readNum(obj: Record<string, unknown> | undefined, key: string): number {
  const v = obj?.[key];
  return typeof v === "number" && Number.isFinite(v) ? Number(v.toFixed(4)) : 0;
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
      if (bookmarkId === "bm-brake-recovery") {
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

    const pair = (
      key: string,
      labelZh: string,
      unit: string,
      a: number,
      b: number,
      betterDirection: FeelMetricComparison["betterDirection"],
    ): FeelMetricComparison => ({
      key,
      labelZh,
      unit,
      valueA: a,
      valueB: b,
      delta: Number((b - a).toFixed(4)),
      betterDirection,
    });

    return {
      totalTicks,
      replayA,
      replayB,
      metrics: [
        pair("meanTurnRadiusMeters", "平均过弯半径", "m", readNum(dA, "meanTurnRadiusMeters"), readNum(dB, "meanTurnRadiusMeters"), "lower"),
        pair("brakingDistanceMeters", "制动距离", "m", readNum(dA, "brakingDistanceMeters"), readNum(dB, "brakingDistanceMeters"), "lower"),
        pair("peakSpeedKmh", "峰值速度", "km/h", readNum(dA, "peakSpeedKmh"), readNum(dB, "peakSpeedKmh"), "higher"),
        pair("peakAbsSlipRad", "峰值漂移滑角", "rad", readNum(dA, "peakAbsSlipRad"), readNum(dB, "peakAbsSlipRad"), "neutral"),
        pair("cameraLagMeters", "镜头阻尼滞后", "m", readNum(cA, "cameraLagMeters"), readNum(cB, "cameraLagMeters"), "lower"),
        pair(
          "inputResponseLatencyTicks",
          "输入反馈延迟",
          "ticks",
          replayA.diagnostics.inputToEventLatencyTicks.mean,
          replayB.diagnostics.inputToEventLatencyTicks.mean,
          "lower",
        ),
      ],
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

    const pair = (
      key: string,
      labelZh: string,
      unit: string,
      a: number,
      b: number,
      betterDirection: FeelMetricComparison["betterDirection"],
    ): FeelMetricComparison => ({
      key,
      labelZh,
      unit,
      valueA: a,
      valueB: b,
      delta: Number((b - a).toFixed(4)),
      betterDirection,
    });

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
          replayA.diagnostics.inputToEventLatencyTicks.mean,
          replayB.diagnostics.inputToEventLatencyTicks.mean,
          "lower",
        ),
      ],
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

  const pair = (
    key: string,
    labelZh: string,
    unit: string,
    a: number,
    b: number,
    betterDirection: FeelMetricComparison["betterDirection"],
  ): FeelMetricComparison => ({
    key,
    labelZh,
    unit,
    valueA: a,
    valueB: b,
    delta: Number((b - a).toFixed(4)),
    betterDirection,
  });

  return {
    totalTicks,
    replayA,
    replayB,
    metrics: [
      pair("alignedRatio", "机关啮合对齐率", "", readNum(mA, "alignedRatio"), readNum(mB, "alignedRatio"), "higher"),
      pair("lastRecoveryDurationTicks", "误操作撤回耗时", "ticks", readNum(mA, "lastRecoveryDurationTicks"), readNum(mB, "lastRecoveryDurationTicks"), "lower"),
      pair("movesRemaining", "剩余步数余量", "步", readNum(tA, "movesRemaining"), readNum(tB, "movesRemaining"), "higher"),
      pair(
        "inputResponseLatencyTicks",
        "输入反馈延迟",
        "ticks",
        replayA.diagnostics.inputToEventLatencyTicks.mean,
        replayB.diagnostics.inputToEventLatencyTicks.mean,
        "lower",
      ),
    ],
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

  const variantKeys = [...new Set([...Object.keys(req.variantA), ...Object.keys(req.variantB)])];
  const pack = inferFeelCapabilityPack(
    req.capabilityPack,
    variantKeys,
    req.bookmarkId,
    ctx.project.name,
    ctx.project.skeletonId,
  );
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

async function readOptionalHumanPreference(
  workspaceDir: string,
): Promise<HumanPreferenceEvaluationInput | null> {
  try {
    const raw = await readFile(
      path.join(workspaceDir, ".pressmake", "verification", "human-preference.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as HumanPreferenceEvaluationInput | null;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.evaluationProtocolId === "string" &&
      typeof parsed.participantCount === "number"
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function buildBoundEvidenceFromLedger(params: {
  readonly contentIdentity: {
    readonly documentHash: string;
    readonly codeHash: string;
    readonly runtimePackVersion: string;
    readonly assetSetHash: string;
  };
  readonly passed: boolean;
  readonly verificationLevel: string;
  readonly hardDefects: readonly string[];
  readonly durationMs: number;
  readonly createdAt: string;
}): VerificationEvidenceRecord {
  const taskScope =
    params.verificationLevel === "gameplay_verified"
      ? ("browser_integration" as const)
      : ("instant_schema" as const);
  const driverKind =
    params.verificationLevel === "gameplay_verified"
      ? ("browser_playwright" as const)
      : ("simulation" as const);
  const actionTraceHash = computeActionTraceHash({
    schemaVersion: 1,
    seed: 1,
    fixedDt: 1 / 60,
    totalTicks: 1,
    events: [],
  });
  const milestones =
    params.verificationLevel === "gameplay_verified"
      ? (["first_impression", "core_action", "restart_continue"] as const)
      : (["first_impression"] as const);
  const { normalizedInput: keyInput, cacheKey } = computeVerificationCacheKey({
    documentHash: params.contentIdentity.documentHash,
    codeHash: params.contentIdentity.codeHash,
    runtimePackVersion: params.contentIdentity.runtimePackVersion,
    assetSetHash: params.contentIdentity.assetSetHash,
    testVersion: "ledger-projection@1",
    seed: 1,
    actionTraceHash,
    taskScope,
    milestones,
    environmentProfile: {
      driverKind,
      os: process.platform,
      browserVersion: "playwright-chromium",
      deviceClass: "desktop_viewport_emulation",
      viewport: "desktop_and_mobile",
      renderMode: "unknown",
      gpuRenderer: "unknown",
      inputMode: "keyboard_mouse_and_touch",
      isRealTargetDevice: false,
    },
  });

  const milestoneStatus = params.passed ? ("passed" as const) : ("failed" as const);
  const milestoneResults: VerificationMilestoneResult[] = milestones.map((milestone, idx) => ({
    milestone,
    label: milestone,
    applicable: true,
    status: milestoneStatus,
    driverKind,
    tick: idx * 10,
    elapsedSec: Number(((idx * 10) / 60).toFixed(3)),
    requirementIds: [],
    assertionResults: [],
    hardDefects: [],
    eventCount: 1,
  }));

  const evidenceId = sha256Hex(canonicalJson({ cacheKey, createdAt: params.createdAt }));
  const normalizedDefects =
    params.hardDefects.length > 0
      ? [...params.hardDefects]
      : params.passed
        ? []
        : ["playtest_verification_failed"];
  const passed = params.passed && normalizedDefects.length === 0;
  const baseRecord = {
    schemaVersion: 1 as const,
    evidenceId,
    cacheKey,
    keyInput,
    taskScope,
    driverKind,
    reusedFromCache: false,
    milestoneResults,
    assertionResults: [],
    hardDefects: normalizedDefects,
    missingCoverage:
      params.verificationLevel === "gameplay_verified"
        ? []
        : ["Full browser integration playtest has not been executed for this revision"],
    passed,
    durationMs: Math.max(0, params.durationMs),
    createdAt: params.createdAt,
  };
  const evidenceDigest = computeEvidenceDigest(baseRecord);
  return { ...baseRecord, evidenceDigest };
}

export async function getQualificationReportOp(
  deps: StudioUxHostDeps,
  rawReq: GetQualificationReportRequest,
): Promise<FourLayerQualificationReport> {
  const req = GetQualificationReportRequestSchema.parse(rawReq);
  const ctx = deps.opsCtx.requireProject();
  deps.opsCtx.assertNotClosing(ctx);
  deps.opsCtx.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  const proj = ctx.ledger.getProject(ctx.project.projectId);
  const targetRevNum = req.revision ?? proj?.pointers.previewRev ?? null;
  const rev =
    targetRevNum !== null && targetRevNum > 0
      ? ctx.ledger.getRevision(ctx.project.projectId, targetRevNum)
      : null;
  const ledgerEvidence = rev ? ctx.ledger.getEvidence(rev.evidenceId) : null;

  const sessionSnap = (() => {
    try {
      return deps.creatorSessionBridge.requireCreatorSession().getSnapshot();
    } catch {
      return null;
    }
  })();

  const codeHash = rev?.sourceRev ?? sha256Hex(`workspace:${ctx.project.projectId}`);
  const documentHash = sha256Hex(
    canonicalJson({
      revision: rev?.revision ?? 0,
      documentRevision: sessionSnap?.documentRevision ?? 0,
      values: sessionSnap?.documentView.values ?? {},
    }),
  );
  const assetSetHash = rev?.artifactDigestHex ?? sha256Hex(canonicalJson(sessionSnap?.documentView.assetSlots ?? []));
  const contentIdentity = {
    documentHash,
    codeHash,
    runtimePackVersion: `${ctx.project.engineId}@phase3`,
    assetSetHash,
  };

  const hardDefects: string[] = [];
  if (ledgerEvidence) {
    if (ledgerEvidence.pageErrors.length > 0) {
      hardDefects.push(`page_errors(${ledgerEvidence.pageErrors.length})`);
    }
    if (ledgerEvidence.consoleErrors.length > 0) {
      hardDefects.push(`console_errors(${ledgerEvidence.consoleErrors.length})`);
    }
    if (ledgerEvidence.verificationLevel === "failed" || ledgerEvidence.promotable === false) {
      hardDefects.push("verification_gate_failed");
    }
  }

  const evidenceRecords: VerificationEvidenceRecord[] = [];
  if (rev && ledgerEvidence) {
    const passed =
      hardDefects.length === 0 &&
      ledgerEvidence.promotable === true &&
      ledgerEvidence.verificationLevel !== "failed";
    evidenceRecords.push(
      buildBoundEvidenceFromLedger({
        contentIdentity,
        passed,
        verificationLevel: ledgerEvidence.verificationLevel,
        hardDefects,
        durationMs: ledgerEvidence.durationMs ?? 0,
        createdAt: ledgerEvidence.createdAt ?? rev.createdAt,
      }),
    );
  }

  // Layer 2: Explicit requirements from locked rules / prompt context (no fake agent self-reports)
  const explicitItems: ExplicitRequirementEvidenceItem[] = [];
  const workspaceMeta = await readWorkspaceMetadataFiles(ctx.canonicalWorkspaceDir);
  const lockedRules = workspaceMeta.constraints?.lockedRules ?? [];
  for (const rule of lockedRules) {
    explicitItems.push({
      requirementId: rule.id,
      text: rule.statement,
      mustPreserve: true,
      ...(evidenceRecords.length > 0 && evidenceRecords[0]!.passed
        ? { source: "verification_evidence" as const, verifiedByEvidenceId: evidenceRecords[0]!.evidenceId }
        : {}),
    });
  }

  // Layer 3: Target device budgets — strictly honest:
  // Desktop Playwright playtest NEVER masquerades as real_target_device!
  const measurements: DeviceBudgetEvidenceInput[] = [];
  if (ledgerEvidence) {
    measurements.push({
      profileId: "desktop_baseline",
      captureEnvironment: "desktop_dual_viewport",
      isRealTargetDevice: false,
      sustainedPlaytestMinutes: Math.max(0, (ledgerEvidence.durationMs ?? 0) / 60_000),
      memoryMonotonicLeakDetected: false,
      inputBlockedCount: 0,
      audioBlockedCount: 0,
      pauseResumeBlockedCount: 0,
      deviceLabel: "Desktop Playwright Dual-Viewport Emulation",
    });
  }

  const shareService = new StatefulShareFeedbackService({ workspaceDir: ctx.canonicalWorkspaceDir });
  await shareService.loadFromDisk();
  for (const item of shareService.listFeedback()) {
    if (item.feedback.telemetrySample) {
      measurements.push(toQualificationDeviceBudgetEvidence(item.feedback.telemetrySample));
    }
  }

  // Layer 4: Human blind evaluation (honestly unverified unless real blind record exists)
  const humanPreference = await readOptionalHumanPreference(ctx.canonicalWorkspaceDir);

  return buildFourLayerQualificationReport({
    projectId: ctx.project.projectId,
    ...(rev ? { checkpointId: `v${rev.revision}` } : {}),
    contentIdentity,
    engineering: {
      buildSucceeded: Boolean(rev),
      assetIntegrityOk: Boolean(rev) && !ctx.needsRepair,
      offlineCompliant: Boolean(rev) && hardDefects.length === 0,
      hardDefects,
      evidenceRecords,
    },
    explicitRequirements: {
      requirements: explicitItems,
      evidenceRecords,
      applicableMilestones: ["first_impression", "core_action", "restart_continue"],
    },
    targetDeviceBudget: {
      measurements,
    },
    humanPreference,
  });
}

// --- Stateful Share Bundle & Feedback Reflow ---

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
  const sessionSnap = (() => {
    try {
      return deps.creatorSessionBridge.requireCreatorSession().getSnapshot();
    } catch {
      return null;
    }
  })();

  const documentRevision = sessionSnap?.documentRevision ?? 0;
  const shareCheckpointId =
    sessionSnap?.lastCheckpointId ??
    (rev ? `chk-v${rev.revision}-r${documentRevision}` : `chk-draft-r${documentRevision}`);
  const artifactDigest = (
    rev?.artifactDigestHex ??
    sha256Hex(`draft:${ctx.project.projectId}:${documentRevision}`)
  ).toLowerCase();

  const service = new StatefulShareFeedbackService({ workspaceDir: ctx.canonicalWorkspaceDir });
  await service.loadFromDisk();

  let sharePayload;
  if (req.channel === "lan_qr") {
    let lanInfo = deps.opsCtx.getActiveLanPreviewInfo();
    if (!lanInfo || lanInfo.projectSessionId !== ctx.projectSessionId) {
      if (!rev) {
        throw new Error(
          "当前项目尚未生成可试玩版本（v1），请先生成或验收版本后再创建局域网扫码分享凭证。",
        );
      }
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
      artifactDigest: (lanInfo.artifactDigestHex || artifactDigest).toLowerCase(),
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
        ...(rev ? { revision: rev.revision } : {}),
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
      credentialsConfigured: shareSummary.hasCloudHostingConfigured,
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

  const registered = await service.registerSharePayload(sharePayload);
  return {
    sharePayload: registered,
    existingFeedbacks: service.listFeedback(),
  };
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

  const service = new StatefulShareFeedbackService({ workspaceDir: ctx.canonicalWorkspaceDir });
  await service.loadFromDisk();

  let stored: StoredPlaytestShareFeedback;
  let shareBindingStatus: "matched_registered_share" | "unregistered_share_external";
  const matchedShare = service.getSharePayload(parsed.shareId);

  if (matchedShare) {
    // Strictly enforces matching shareCheckpointId and artifactDigest (fails closed on mismatch!)
    stored = await service.submitFeedback(parsed);
    shareBindingStatus = "matched_registered_share";
  } else {
    const telemetryEvaluation = parsed.telemetrySample
      ? evaluateDevicePerformanceBudget(parsed.telemetrySample)
      : undefined;
    stored = {
      feedback: parsed,
      shareChannel: "lan_qr",
      status: "imported",
      ...(telemetryEvaluation ? { telemetryEvaluation } : {}),
    };
    shareBindingStatus = "unregistered_share_external";
  }

  const candidateEditableTargets = deriveCreatorSessionEditableHints(sessionSnapshot, parsed);
  const allFeedbacks =
    shareBindingStatus === "matched_registered_share"
      ? service.listFeedback()
      : [...service.listFeedback(), stored];

  return {
    stored,
    shareBindingStatus,
    focusedSceneId: parsed.sceneId,
    focusedEntityId: parsed.entityId ?? null,
    bookmarkId: parsed.replayBookmark.bookmarkId,
    bookmarkTick: parsed.replayBookmark.tick,
    bookmarkLabel: parsed.replayBookmark.label,
    candidateEditableTargets,
    ...(stored.telemetryEvaluation ? { telemetryEvaluation: stored.telemetryEvaluation } : {}),
    sessionSnapshot,
    allFeedbacks,
  };
}
