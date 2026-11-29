import { z } from "zod";
import { assertSafeRelativePosixPath, isValidSha256Hex } from "./codec.js";

/**
 * Versioned creative intent stored inside `source_rev` (`design-constraints.json`).
 * Prevents turn 10-30 edits from silently drifting core feel, rules, readability, or art direction.
 */
export const LockedRuleSchema = z.object({
  id: z.string().min(1),
  statement: z.string().min(1),
  lockedAtRevision: z.number().int().nonnegative().refine(Number.isSafeInteger),
  category: z.enum(["feel", "rule", "visual", "audio", "camera", "accessibility"]),
});
export type LockedRule = z.infer<typeof LockedRuleSchema>;

export const DesignConstraintsSchema = z
  .object({
    schemaVersion: z.literal(1),
    gameTitle: z.string().min(1),
    engineId: z.string().min(1),
    coreFantasy: z.string().min(1),
    coreLoop: z.string().min(1),
    keyChoices: z.array(z.string().min(1)).min(1),
    lockedRules: z.array(LockedRuleSchema),
    visualDirection: z.object({
      palette: z.array(z.string().min(1)).min(2),
      camera: z.string().min(1),
      readabilityHierarchy: z.array(z.string().min(1)).min(1),
      uiSafeZones: z.string().min(1),
      referenceAssetHashes: z.array(z.string().refine(isValidSha256Hex)).default([]),
    }),
    audioDirection: z.object({
      mood: z.string().min(1),
      eventCues: z.array(z.string().min(1)).default([]),
    }),
    accessibility: z
      .object({
        reducedMotionDefault: z.boolean().default(false),
        reducedFlashDefault: z.boolean().default(false),
      })
      .default({ reducedMotionDefault: false, reducedFlashDefault: false }),
    /** Optional project-level creator instructions persistently injected into AI turns. */
    customInstructions: z.string().max(4000).optional(),
  })
  .superRefine((doc, ctx) => {
    const seenIds = new Set<string>();
    for (const rule of doc.lockedRules) {
      if (seenIds.has(rule.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate lockedRule id: ${rule.id}`,
        });
      }
      seenIds.add(rule.id);
    }
  });
export type DesignConstraints = z.infer<typeof DesignConstraintsSchema>;

/**
 * Structured gameplay events bridging fixed-timestep simulation and presentation/juice layers.
 */
export const CoreGameplayEventSchema = z.enum([
  "game_start",
  "boost",
  "near_miss",
  "objective_hit",
  "checkpoint_clear",
  "upgrade_offered",
  "upgrade_selected",
  "hazard_hit",
  "run_clear",
  "run_fail",
  "game_restart",
]);
export type CoreGameplayEvent = z.infer<typeof CoreGameplayEventSchema>;

export const GameplayEventPayloadSchema = z.object({
  event: z.union([CoreGameplayEventSchema, z.string().min(1)]),
  tick: z.number().int().nonnegative().refine(Number.isSafeInteger),
  sceneId: z.string().min(1),
  objectId: z.string().min(1).optional(),
  intensity: z.number().finite().min(0).max(2).optional(),
  data: z.record(z.unknown()).optional(),
});
export type GameplayEventPayload = z.infer<typeof GameplayEventPayloadSchema>;

/**
 * Typed runtime tuning specification backed by `src/config.json`.
 * Enforces unique keys, valid min<=default<=max, exact spec<->values alignment, and finite values.
 */
export const NumberTuningParamSpecBaseSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.literal("number"),
  unit: z.string().optional(),
  min: z.number().finite(),
  max: z.number().finite(),
  step: z.number().finite().positive(),
  defaultValue: z.number().finite(),
  category: z.enum(["feel", "difficulty", "presentation", "accessibility"]),
});

/**
 * Floating-point tolerance for tuning grid validation (`min + k * step` or `max`).
 * `step` defines the legal quantized value grid (not just a UI hint), enforced on both
 * `defaultValue` and runtime `values[key]`.
 */
export const TUNING_STEP_EPSILON = 1e-6;

export function isOnTuningStepGrid(val: number, min: number, max: number, step: number): boolean {
  if (val < min - TUNING_STEP_EPSILON || val > max + TUNING_STEP_EPSILON) return false;
  if (Math.abs(val - max) <= TUNING_STEP_EPSILON) return true;
  const steps = (val - min) / step;
  return Math.abs(steps - Math.round(steps)) <= TUNING_STEP_EPSILON;
}

function validateNumberTuningSpec(
  spec: z.infer<typeof NumberTuningParamSpecBaseSchema>,
  ctx: z.RefinementCtx,
): void {
  if (spec.min > spec.max) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Spec "${spec.key}": min (${spec.min}) > max (${spec.max})`,
    });
    return;
  }
  if (spec.defaultValue < spec.min || spec.defaultValue > spec.max) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Spec "${spec.key}": defaultValue (${spec.defaultValue}) outside [${spec.min}, ${spec.max}]`,
    });
  } else if (!isOnTuningStepGrid(spec.defaultValue, spec.min, spec.max, spec.step)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Spec "${spec.key}": defaultValue (${spec.defaultValue}) is not aligned to step grid (min=${spec.min}, step=${spec.step})`,
    });
  }
}

export const NumberTuningParamSpecSchema = NumberTuningParamSpecBaseSchema.superRefine(
  validateNumberTuningSpec,
);

export const BooleanTuningParamSpecSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.literal("boolean"),
  defaultValue: z.boolean(),
  category: z.enum(["feel", "difficulty", "presentation", "accessibility"]),
});

export const TuningParamSpecSchema = z
  .discriminatedUnion("type", [
    NumberTuningParamSpecBaseSchema,
    BooleanTuningParamSpecSchema,
  ])
  .superRefine((spec, ctx) => {
    if (spec.type === "number") {
      validateNumberTuningSpec(spec, ctx);
    }
  });
export type TuningParamSpec = z.infer<typeof TuningParamSpecSchema>;

export const GameConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    specs: z.array(TuningParamSpecSchema),
    values: z.record(z.union([z.number().finite(), z.boolean()])),
  })
  .superRefine((cfg, ctx) => {
    const specMap = new Map<string, TuningParamSpec>();
    for (const spec of cfg.specs) {
      if (specMap.has(spec.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate tuning spec key: ${spec.key}`,
        });
      }
      specMap.set(spec.key, spec);
    }

    const valueKeys = new Set(Object.keys(cfg.values));
    for (const [key, spec] of specMap) {
      if (!valueKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Missing tuning value for declared spec "${key}"`,
        });
        continue;
      }
      const val = cfg.values[key];
      if (spec.type === "number") {
        if (typeof val !== "number" || !Number.isFinite(val)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Tuning value "${key}" must be a finite number`,
          });
        } else if (val < spec.min || val > spec.max) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Tuning value "${key}" (${val}) outside [${spec.min}, ${spec.max}]`,
          });
        } else if (!isOnTuningStepGrid(val, spec.min, spec.max, spec.step)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Tuning value "${key}" (${val}) is not aligned to step grid (min=${spec.min}, step=${spec.step})`,
          });
        }
      } else if (typeof val !== "boolean") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Tuning value "${key}" must be a boolean`,
        });
      }
    }

    for (const key of valueKeys) {
      if (!specMap.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Undeclared tuning value key "${key}" not present in specs[]`,
        });
      }
    }
  });
export type GameConfig = z.infer<typeof GameConfigSchema>;

/**
 * Stable scene & gameplay object identity for "click object -> edit -> same-scene A/B playtest".
 */
export const NormalizedRectSchema = z
  .object({
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    w: z.number().finite().positive().max(1),
    h: z.number().finite().positive().max(1),
  })
  .strict()
  .superRefine((rect, ctx) => {
    if (rect.x + rect.w > 1.0001 || rect.y + rect.h > 1.0001) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "NormalizedRect extends outside [0, 1] bounds",
      });
    }
  });
export type NormalizedRect = z.infer<typeof NormalizedRectSchema>;

export const StableObjectRefSchema = z
  .object({
    sceneId: z.string().min(1),
    objectId: z.string().min(1),
    kind: z.string().min(1),
    label: z.string().min(1),
    screenBounds: NormalizedRectSchema.optional(),
  })
  .strict();
export type StableObjectRef = z.infer<typeof StableObjectRefSchema>;

/**
 * Structured asset slot manifest enforcing Generation != Adoption and hitbox/anchor locks.
 */
export const AssetKindSchema = z.enum([
  "sprite",
  "spritesheet",
  "poster",
  "audio",
  "model3d",
  "font",
]);
export type AssetKind = z.infer<typeof AssetKindSchema>;

export const HitboxSpecSchema = z.object({
  unit: z.enum(["px", "world"]).default("px"),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
  offsetX: z.number().finite().default(0),
  offsetY: z.number().finite().default(0),
});
export type HitboxSpec = z.infer<typeof HitboxSpecSchema>;

export const AnchorSpecSchema = z.object({
  origin: z.enum(["top-left", "center", "bottom-center"]).default("top-left"),
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
});
export type AnchorSpec = z.infer<typeof AnchorSpecSchema>;

export const AssetProvenanceSchema = z.object({
  source: z.enum(["procedural", "generated", "library-cc0", "user-upload"]),
  license: z.string().min(1),
  provider: z.string().optional(),
  model: z.string().optional(),
  prompt: z.string().optional(),
  referenceHash: z.string().refine(isValidSha256Hex).optional(),
});
export type AssetProvenance = z.infer<typeof AssetProvenanceSchema>;

export const AssetSlotEntrySchema = z
  .object({
    slotId: z.string().min(1),
    kind: AssetKindSchema,
    label: z.string().min(1),
    adoptedHash: z.string().refine(isValidSha256Hex),
    adoptedPath: z.string().min(1).superRefine((val, ctx) => {
      try {
        assertSafeRelativePosixPath(val);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: err instanceof Error ? err.message : "Invalid relative POSIX path",
        });
      }
    }),
    expectedWidth: z.number().int().positive().optional(),
    expectedHeight: z.number().int().positive().optional(),
    maxAspectDelta: z.number().finite().min(0).max(1).default(0.15),
    hitbox: HitboxSpecSchema.optional(),
    anchor: AnchorSpecSchema.optional(),
    provenance: AssetProvenanceSchema,
  })
  .superRefine((slot, ctx) => {
    const hasW = slot.expectedWidth !== undefined;
    const hasH = slot.expectedHeight !== undefined;
    if (hasW !== hasH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Slot "${slot.slotId}": expectedWidth and expectedHeight must be provided as a pair`,
      });
    }
  });
export type AssetSlotEntry = z.infer<typeof AssetSlotEntrySchema>;

export const AssetsManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    slots: z.array(AssetSlotEntrySchema),
  })
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    for (const slot of manifest.slots) {
      if (seen.has(slot.slotId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate slotId in AssetsManifest: ${slot.slotId}`,
        });
      }
      seen.add(slot.slotId);
    }
  });
export type AssetsManifest = z.infer<typeof AssetsManifestSchema>;

export const AssetCandidateStatusSchema = z.enum([
  "pending",
  "ready",
  "failed",
  "unknown_outcome",
]);
export type AssetCandidateStatus = z.infer<typeof AssetCandidateStatusSchema>;

export const AssetCandidateRemoteStatusSchema = z.enum([
  "not_submitted",
  "pending",
  "completed",
  "failed",
  "unknown_outcome",
]);
export type AssetCandidateRemoteStatus = z.infer<typeof AssetCandidateRemoteStatusSchema>;

export const AssetCandidateLocalStateSchema = z.enum([
  "none",
  "fetching",
  "persisted",
  "write_failed",
]);
export type AssetCandidateLocalState = z.infer<typeof AssetCandidateLocalStateSchema>;

export const AssetCandidateSchema = z
  .object({
    candidateId: z.string().min(1),
    projectId: z.string().min(1),
    slotId: z.string().min(1),
    providerAccountId: z.string().min(1).default("default"),
    idempotencyKey: z.string().min(1),
    requestFingerprint: z.string().refine(isValidSha256Hex, "Must be SHA-256 request fingerprint"),
    status: AssetCandidateStatusSchema,
    remoteStatus: AssetCandidateRemoteStatusSchema.default("not_submitted"),
    localState: AssetCandidateLocalStateSchema.default("none"),
    version: z.number().int().positive().refine(Number.isSafeInteger).default(1),
    contentHash: z.string().refine(isValidSha256Hex).optional(),
    localPath: z.string().min(1).optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    costUsd: z.number().finite().nonnegative().optional(),
    provider: z.string().min(1),
    model: z.string().min(1),
    providerJobId: z.string().min(1).optional(),
    errorMessage: z.string().optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .superRefine((cand, ctx) => {
    if (cand.status === "ready") {
      if (!cand.contentHash || !cand.localPath) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "AssetCandidate with status='ready' requires both contentHash and localPath",
        });
      }
      if (cand.remoteStatus !== "completed" || cand.localState !== "persisted") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "AssetCandidate with status='ready' requires remoteStatus='completed' and localState='persisted'",
        });
      }
    }
    if (cand.localState === "persisted" && (!cand.contentHash || !cand.localPath)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "AssetCandidate with localState='persisted' requires contentHash and localPath",
      });
    }
    const hasW = cand.width !== undefined;
    const hasH = cand.height !== undefined;
    if (hasW !== hasH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "AssetCandidate width and height must be provided as a pair",
      });
    }
  });
export type AssetCandidate = z.infer<typeof AssetCandidateSchema>;
