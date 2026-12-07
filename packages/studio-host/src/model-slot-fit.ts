import { inspectGlbBufferAsync, type GlbInspectionReport } from "@pressmake/core";

export type ModelSlotFitCategory = "character" | "static-prop";
export type ModelSlotFitStatus = "ok" | "adaptable" | "rejected";
export type RecommendedActorRole = "humanoid_actor" | "creature_actor" | "environment_prop";

export const MAX_SLOT_MODEL_TRIANGLES = 300_000;

export interface ModelSlotFitOptions {
  /** Optional slot ID (e.g. `"hero-astral-blade"`, `"enemy-crimson-valkyrie"`, `"boss-guardian"`). */
  readonly slotId?: string;
  /** Optional display label for semantic slot classification. */
  readonly slotLabel?: string;
  /** Optional workspace-relative adopted path (e.g. `"assets/models/hero.glb"`). */
  readonly adoptedPath?: string;
  /** Explicit slot category override (`"character"` vs rigid `"static-prop"`). */
  readonly category?: ModelSlotFitCategory;
  /**
   * When `true`, `assertModelSlotFit` returns structured `"adaptable"` reports (raw unnormalized GLBs
   * or rigged/animated GLBs that can run through `processActorGlbInWorkspace` / normalization) instead
   * of throwing, while still throwing on genuinely corrupt, empty, or malformed models.
   */
  readonly allowAdaptable?: boolean;
}

export interface ModelSlotFitReport {
  readonly ok: boolean;
  readonly status: ModelSlotFitStatus;
  readonly category: ModelSlotFitCategory;
  /** True when the candidate is valid geometry that can be auto-normalized to match the slot's height & grounding. */
  readonly needsNormalization: boolean;
  /** True when the slot or candidate contains skeletons/animations and should go through actor rig adaptation. */
  readonly needsActorRigAdapt: boolean;
  /** Target height in meters derived from the existing slot model for automatic normalization/adaptation. */
  readonly targetHeightMeters?: number;
  /** Recommended role for `processActorGlbInWorkspace` when adapting this model. */
  readonly recommendedActorRole?: RecommendedActorRole;
  /** Human-readable diagnostic / guidance message when `status !== "ok"`. */
  readonly reason?: string;
  /** Machine-readable diagnostic codes explaining the evaluation outcome. */
  readonly reasons: readonly string[];
}

export class ModelSlotFitError extends Error {
  readonly report: ModelSlotFitReport;

  constructor(report: ModelSlotFitReport, message?: string) {
    super(message ?? report.reason ?? "模型槽位适配校验失败");
    this.name = "ModelSlotFitError";
    this.report = report;
  }
}

const STATIC_PROP_SLOT_RE =
  /(?:^|[^a-z0-9])(prop|crate|box|wall|pillar|block|platform|floor|ground|terrain|tile|pedestal|vessel|gear|building|house|tree|rock|bridge|fence|barrier|vehicle|car|kart|ship|skiff)(?:$|[^a-z0-9])/i;

const CHARACTER_SLOT_RE =
  /(?:^|[^a-z0-9])(hero|enemy|boss|character|actor|player|champ(?:ion)?|knight|warrior|valkyrie|assassin|mage|archer|fighter|npc|minion|monster|creature|avatar|humanoid)(?:$|[^a-z0-9])/i;

const CHARACTER_SLOT_CJK_RE = /英雄|角色|主角|敌人|敌方|首领|战姬|剑客|怪物|小兵|人物/;

const CREATURE_OR_BOSS_RE = /(?:^|[^a-z0-9])(boss|creature|monster|golem|dragon|beast|guardian|wolf)(?:$|[^a-z0-9])/i;

/**
 * Classifies whether a `model3d` slot represents an animated/swappable character (prioritizing
 * Y-axis height normalization with generous X/Z wingspan tolerance for weapons/capes/dual blades)
 * or a rigid static environment/collision prop.
 */
export function inferModelSlotFitCategory(options?: ModelSlotFitOptions): ModelSlotFitCategory {
  if (options?.category === "character" || options?.category === "static-prop") {
    return options.category;
  }
  const slotId = options?.slotId ?? "";
  const slotLabel = options?.slotLabel ?? "";
  const adoptedPath = options?.adoptedPath ?? "";
  if (slotId && STATIC_PROP_SLOT_RE.test(slotId)) {
    return "static-prop";
  }
  const combined = `${slotId} ${slotLabel} ${adoptedPath}`;
  if (CHARACTER_SLOT_RE.test(combined) || CHARACTER_SLOT_CJK_RE.test(combined)) {
    return "character";
  }
  return "static-prop";
}

function resolveRecommendedActorRole(
  before: GlbInspectionReport,
  after: GlbInspectionReport,
  category: ModelSlotFitCategory,
  options?: ModelSlotFitOptions,
): RecommendedActorRole {
  if (category !== "character") return "environment_prop";
  const combined = `${options?.slotId ?? ""} ${options?.slotLabel ?? ""} ${options?.adoptedPath ?? ""}`;
  if (
    after.humanoidRigCoverage >= 0.3 ||
    before.humanoidRigCoverage >= 0.3 ||
    !CREATURE_OR_BOSS_RE.test(combined)
  ) {
    return "humanoid_actor";
  }
  return "creature_actor";
}

/**
 * Evaluates whether a replacement GLB fits an existing `model3d` slot, cleanly distinguishing:
 * - `"ok"`: direct drop-in replacement (including character swaps with matching height and wider weapons/capes)
 * - `"adaptable"`: valid geometry that requires automatic normalization (`needsNormalization`) and/or
 *   actor rig/contract adaptation (`needsActorRigAdapt`, e.g. `processActorGlbInWorkspace`)
 * - `"rejected"`: corrupt, non-self-contained, empty, degenerate, or severely distorted meshes
 */
export function evaluateModelSlotFit(
  before: GlbInspectionReport,
  after: GlbInspectionReport,
  options?: ModelSlotFitOptions,
): ModelSlotFitReport {
  const category = inferModelSlotFitCategory(options);

  if (
    !before.valid || !after.valid ||
    !before.selfContained || !after.selfContained ||
    !before.bounds || !after.bounds || before.geometryVerified === false || after.geometryVerified === false ||
    !Number.isSafeInteger(before.triangleCount) || !Number.isSafeInteger(after.triangleCount) ||
    before.triangleCount <= 0 || after.triangleCount <= 0
  ) {
    return {
      ok: false,
      status: "rejected",
      category,
      needsNormalization: false,
      needsActorRigAdapt: false,
      reason: "模型替换需要两个自包含、有可见网格且可测量边界的 GLB 文件",
      reasons: ["invalid_or_empty_glb"],
    };
  }

  if (after.triangleCount > MAX_SLOT_MODEL_TRIANGLES) {
    return {
      ok: false,
      status: "rejected",
      category,
      needsNormalization: false,
      needsActorRigAdapt: false,
      reason: "新模型超过 30 万个三角面，请简化后再用于游戏",
      reasons: ["triangle_budget"],
    };
  }

  const beforeMax = Math.max(...before.bounds.size);
  const beforeH = before.bounds.size[1];
  if (!Number.isFinite(beforeMax) || beforeMax <= 1e-5 || !Number.isFinite(beforeH) || beforeH <= 1e-5) {
    return {
      ok: false,
      status: "rejected",
      category,
      needsNormalization: false,
      needsActorRigAdapt: false,
      reason: "原模型的实际尺寸无法验证",
      reasons: ["invalid_before_bounds"],
    };
  }

  const afterMax = Math.max(...after.bounds.size);
  const afterH = after.bounds.size[1];
  if (
    !before.bounds.min.every(Number.isFinite) || !before.bounds.max.every(Number.isFinite) ||
    !after.bounds.min.every(Number.isFinite) || !after.bounds.max.every(Number.isFinite) ||
    before.bounds.size.some((size) => !Number.isFinite(size) || size < 0) ||
    after.bounds.size.some((size) => !Number.isFinite(size) || size < 0) ||
    !Number.isFinite(afterMax) || afterMax <= 1e-5 ||
    !Number.isFinite(afterH) || afterH <= 1e-5
  ) {
    return {
      ok: false,
      status: "rejected",
      category,
      needsNormalization: false,
      needsActorRigAdapt: false,
      reason: "新模型几何尺寸异常或已退化，无法用于槽位替换",
      reasons: ["degenerate_after_bounds"],
    };
  }

  const targetHeightMeters = Number(beforeH.toFixed(4));

  // Hard reject extreme shape distortions that uniform normalization cannot repair.
  if (category === "character") {
    const heightScale = beforeH / afterH;
    const normW = after.bounds.size[0] * heightScale;
    const normD = after.bounds.size[2] * heightScale;
    const maxSpanRatio = Math.max(normW, normD) / beforeH;
    if (!Number.isFinite(maxSpanRatio) || maxSpanRatio > 3.5 || maxSpanRatio < 0.08) {
      return {
        ok: false,
        status: "rejected",
        category,
        needsNormalization: false,
        needsActorRigAdapt: false,
        targetHeightMeters,
        reason: "新角色模型的长宽比例极端畸形，无法安全适配角色槽位",
        reasons: ["malformed_character_aspect"],
      };
    }
  } else {
    for (const axis of [0, 1, 2] as const) {
      const bRatio = before.bounds.size[axis] / beforeMax;
      const aRatio = after.bounds.size[axis] / afterMax;
      const distortion = Math.max(bRatio, 0.005) / Math.max(aRatio, 0.005);
      const invDistortion = Math.max(aRatio, 0.005) / Math.max(bRatio, 0.005);
      if (Math.max(distortion, invDistortion) > 2.5) {
        return {
          ok: false,
          status: "rejected",
          category,
          needsNormalization: false,
          needsActorRigAdapt: false,
          targetHeightMeters,
          reason: "新模型与原模型的尺寸或原点偏移差异过大，可能堵住路径；请先在 3D 工具中校正比例、朝向与原点",
          reasons: ["malformed_static_prop_aspect"],
        };
      }
    }
  }

  const hasRig = Boolean(before.skinCount || before.jointCount || after.skinCount || after.jointCount);
  const hasAnim = Boolean(before.animationCount || after.animationCount);
  const needsActorRigAdapt = hasRig || hasAnim;
  const recommendedActorRole = resolveRecommendedActorRole(before, after, category, options);

  const reasons: string[] = [];
  if (needsActorRigAdapt) {
    reasons.push(hasRig ? "rigged_actor_requires_adapt" : "animated_actor_requires_adapt");
  }

  let needsNormalization = false;
  if (category === "character") {
    // Character slots validate primarily on Y-height & grounding, allowing generous X/Z wingspan
    // differences caused by greatswords, capes, wings, or dual blades.
    const heightRatio = afterH / beforeH;
    if (heightRatio < 0.75 || heightRatio > 1.30) {
      needsNormalization = true;
      reasons.push("character_height_mismatch");
    }

    const baseTolerance = Math.min(0.2, Math.max(beforeH * 0.1, 0.05));
    if (Math.abs(after.bounds.min[1] - before.bounds.min[1]) > baseTolerance) {
      needsNormalization = true;
      reasons.push("character_grounding_offset");
    }

    const refWidth = Math.max(before.bounds.size[0], beforeH * 0.25);
    const refDepth = Math.max(before.bounds.size[2], beforeH * 0.25);
    const widthRatio = after.bounds.size[0] / refWidth;
    const depthRatio = after.bounds.size[2] / refDepth;
    if (widthRatio < 0.35 || widthRatio > 2.5 || depthRatio < 0.35 || depthRatio > 2.5) {
      needsNormalization = true;
      reasons.push("character_wingspan_mismatch");
    }

    for (const axis of [0, 2] as const) {
      const beforeCenter = (before.bounds.min[axis] + before.bounds.max[axis]) / 2;
      const afterCenter = (after.bounds.min[axis] + after.bounds.max[axis]) / 2;
      const centerTol = Math.max(beforeH * 0.35, before.bounds.size[axis] * 0.35, 0.15);
      if (Math.abs(afterCenter - beforeCenter) > centerTol) {
        needsNormalization = true;
        reasons.push("character_center_offset");
        break;
      }
    }
  } else {
    const toleranceM = beforeMax * 0.2;
    for (const axis of [0, 1, 2] as const) {
      const beforeSize = before.bounds.size[axis];
      const afterSize = after.bounds.size[axis];
      const expectedCenter = (before.bounds.min[axis] + before.bounds.max[axis]) / 2;
      const newCenter = (after.bounds.min[axis] + after.bounds.max[axis]) / 2;
      const sizeTolerance = Math.max(
        beforeSize * 0.25,
        Math.min(toleranceM * 0.25, Math.max(beforeSize * 0.5, 0.05)),
      );
      const centerTolerance = Math.min(toleranceM, Math.max(beforeSize * 0.25, 0.05));
      if (
        Math.abs(afterSize - beforeSize) > sizeTolerance ||
        Math.abs(newCenter - expectedCenter) > centerTolerance
      ) {
        needsNormalization = true;
        reasons.push("static_prop_bounds_or_origin_mismatch");
        break;
      }
    }
    const baseTolerance = Math.min(toleranceM, Math.max(beforeH * 0.2, 0.05));
    if (Math.abs(after.bounds.min[1] - before.bounds.min[1]) > baseTolerance) {
      needsNormalization = true;
      if (!reasons.includes("static_prop_bounds_or_origin_mismatch")) {
        reasons.push("static_prop_base_offset");
      }
    }
  }

  if (!needsNormalization && !needsActorRigAdapt) {
    return {
      ok: true,
      status: "ok",
      category,
      needsNormalization: false,
      needsActorRigAdapt: false,
      targetHeightMeters,
      recommendedActorRole,
      reasons: [],
    };
  }

  let reason: string;
  if (needsActorRigAdapt && needsNormalization) {
    reason =
      `此槽位或新模型包含骨骼或动画，而且新模型的尺寸或原点不匹配（目标高度 ${targetHeightMeters} 米）`;
  } else if (needsActorRigAdapt) {
    reason = "此槽位或新模型包含骨骼或动画，需要先适配角色";
  } else {
    reason =
      `新模型与原模型的尺寸或原点偏移差异过大（目标高度 ${targetHeightMeters} 米）`;
  }

  return {
    ok: false,
    status: "adaptable",
    category,
    needsNormalization,
    needsActorRigAdapt,
    targetHeightMeters,
    recommendedActorRole,
    reason,
    reasons,
  };
}

/**
 * Import preflight, not an in-scene collision or facing-direction guarantee.
 * Returns the structured `ModelSlotFitReport` when compatible (or when `options.allowAdaptable` is set
 * and the model only needs automatic normalization / actor rig adaptation); throws `ModelSlotFitError`
 * otherwise.
 */
export function assertModelSlotFit(
  before: GlbInspectionReport,
  after: GlbInspectionReport,
  options?: ModelSlotFitOptions,
): ModelSlotFitReport {
  const report = evaluateModelSlotFit(before, after, options);
  if (report.ok || (options?.allowAdaptable === true && report.status === "adaptable")) {
    return report;
  }
  throw new ModelSlotFitError(report);
}

/**
 * Inspects two raw GLB buffers (including Draco-compressed meshes via `inspectGlbBufferAsync`)
 * and evaluates model slot compatibility.
 */
export async function evaluateModelSlotFitFromBuffers(
  beforeBytes: Uint8Array,
  afterBytes: Uint8Array,
  options?: ModelSlotFitOptions & {
    readonly maxFileBytes?: number;
    readonly signal?: AbortSignal;
    readonly strictGeometry?: { maxTriangles: number; maxVertices: number };
  },
): Promise<{
  readonly before: GlbInspectionReport;
  readonly after: GlbInspectionReport;
  readonly report: ModelSlotFitReport;
}> {
  const readOpts = {
    ...(options?.maxFileBytes !== undefined ? { maxFileBytes: options.maxFileBytes } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  };
  const [before, after] = await Promise.all([
    inspectGlbBufferAsync(beforeBytes, readOpts),
    inspectGlbBufferAsync(afterBytes, {
      ...readOpts,
      ...(options?.strictGeometry ? { strictGeometry: options.strictGeometry } : {}),
    }),
  ]);
  return { before, after, report: evaluateModelSlotFit(before, after, options) };
}
