import { z } from "zod";
import { SafeNonNegativeIntSchema } from "./artifact.js";
import type { ProjectedRuntimeArtRecipeBinding } from "./art-recipe.js";
type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
import {
  EditCommandApplyPolicySchema,
  EditCommandSchema,
  EditImpactScopeSchema,
  EditPatchValueSchema,
  EditableAssetSlotBindingSchema,
  EditableEntityBindingSchema,
  EditablePropSpecSchema,
  type EditCommandApplyPolicy,
  type EditPatchValue,
} from "./edit-command.js";

const FORBIDDEN_RUNTIME_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const CapabilityModeSchema = z.enum(["controlled", "opaque_unknown"]);
export type CapabilityMode = z.infer<typeof CapabilityModeSchema>;

export const CapabilityDomainSchema = z.enum([
  "simulation",
  "input",
  "camera",
  "material",
  "effects",
  "audio",
  "ui",
  "puzzle_logic",
  "tactile_craft",
  "locomotion",
  "scene",
]);
export type CapabilityDomain = z.infer<typeof CapabilityDomainSchema>;

export const DeclaredParameterTypeSchema = z.enum(["number", "boolean", "string", "color"]);
export type DeclaredParameterType = z.infer<typeof DeclaredParameterTypeSchema>;

export const DeclaredParameterSpecSchema = z
  .object({
    key: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine((k) => !FORBIDDEN_RUNTIME_KEYS.has(k), { message: "Forbidden parameter key" }),
    label: z.string().trim().min(1).max(120),
    ownerComponent: z.string().trim().min(1).max(128),
    type: DeclaredParameterTypeSchema,
    unit: z.string().trim().min(1).max(24).optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    step: z.number().finite().positive().optional(),
    options: z.array(z.string().trim().min(1).max(80)).max(32).optional(),
    defaultValue: EditPatchValueSchema,
    applyPolicy: EditCommandApplyPolicySchema.default("live"),
    dependencyDomains: z.array(CapabilityDomainSchema).min(1).max(12),
    impactScope: EditImpactScopeSchema.default("declared_param"),
    aliases: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (spec.type === "number") {
      if (typeof spec.defaultValue !== "number" || !Number.isFinite(spec.defaultValue)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Parameter "${spec.key}": number parameter requires finite numeric defaultValue`,
        });
      }
      if (spec.min !== undefined && spec.max !== undefined && spec.min > spec.max) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Parameter "${spec.key}": min (${spec.min}) > max (${spec.max})`,
        });
      }
      if (
        typeof spec.defaultValue === "number" &&
        ((spec.min !== undefined && spec.defaultValue < spec.min) ||
          (spec.max !== undefined && spec.defaultValue > spec.max))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Parameter "${spec.key}": defaultValue (${spec.defaultValue}) outside [${spec.min ?? "-inf"}, ${spec.max ?? "+inf"}]`,
        });
      }
      if (typeof spec.defaultValue === "number" && spec.step !== undefined) {
        const grid = (spec.defaultValue - (spec.min ?? 0)) / spec.step;
        if (Math.abs(grid - Math.round(grid)) > 1e-7) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Parameter "${spec.key}": defaultValue must lie on its step grid` });
      }
    } else if (spec.type === "boolean") {
      if (typeof spec.defaultValue !== "boolean") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Parameter "${spec.key}": boolean parameter requires boolean defaultValue`,
        });
      }
    } else if (spec.type === "string" || spec.type === "color") {
      if (typeof spec.defaultValue !== "string") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Parameter "${spec.key}": ${spec.type} parameter requires string defaultValue`,
        });
      } else if (spec.options && spec.options.length > 0 && !spec.options.includes(spec.defaultValue)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Parameter "${spec.key}": defaultValue "${spec.defaultValue}" not in declared options`,
        });
      }
      if (spec.type === "color" && typeof spec.defaultValue === "string" && !/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(spec.defaultValue)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid color defaultValue" });
    }
  });
export type DeclaredParameterSpec = z.infer<typeof DeclaredParameterSpecSchema>;
export type DeclaredParameterSpecInput = z.input<typeof DeclaredParameterSpecSchema>;

export const BehaviorModuleContractSchema = z
  .object({
    id: z.string().trim().min(1).max(128).refine((key) => !FORBIDDEN_RUNTIME_KEYS.has(key), "Forbidden module id"),
    version: z.string().trim().min(1).max(64),
    stateSchemaVersion: z.number().int().min(1).max(10_000),
    capabilityMode: CapabilityModeSchema,
    codeDigest: z.string().trim().min(1).max(128).optional(),
    declaredCapabilities: z.array(z.string().trim().min(1).max(96)).max(64).default([]),
    declaredEditableProps: z.array(EditablePropSpecSchema).max(64).default([]),
    declaredParameters: z.array(DeclaredParameterSpecSchema).max(128).default([]),
    unsupportedCapabilities: z.array(z.string().trim().min(1).max(96)).max(32).optional(),
    conservativeReason: z.string().trim().min(1).max(400).optional(),
  })
  .strict()
  .superRefine((contract, ctx) => {
    const paramKeys = new Set<string>();
    for (const p of contract.declaredParameters) {
      if (paramKeys.has(p.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate declared parameter key "${p.key}" in module "${contract.id}"`,
        });
      }
      paramKeys.add(p.key);
    }
    const propKeys = new Set<string>();
    for (const prop of contract.declaredEditableProps) {
      if (propKeys.has(prop.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate declared editableProp key "${prop.key}" in module "${contract.id}"`,
        });
      }
      propKeys.add(prop.key);
    }
  });
export type BehaviorModuleContract = z.infer<typeof BehaviorModuleContractSchema>;
export type BehaviorModuleContractInput = z.input<typeof BehaviorModuleContractSchema>;

export const ModuleVerificationPolicySchema = z
  .object({
    capabilityMode: CapabilityModeSchema,
    allowHotSwap: z.boolean(),
    allowIncrementalValidation: z.boolean(),
    allowDeterministicReplay: z.boolean(),
    requiresFullValidation: z.boolean(),
    restartPolicy: z.enum(["tick_boundary_migrate", "conservative_restart"]),
    verificationCoverage: z.enum(["controlled_deterministic", "conservative_opaque_unknown"]),
    opaqueModuleIds: z.array(z.string().trim().min(1).max(128)),
    reasons: z.array(z.string().trim().min(1).max(400)),
  })
  .strict();
export type ModuleVerificationPolicy = z.infer<typeof ModuleVerificationPolicySchema>;

/**
 * Classifies verification & hot-swap eligibility strictly from declared module contracts.
 * Any `opaque_unknown` escape-hatch module forces conservative restart & full validation —
 * it can NEVER masquerade as a controlled deterministic module.
 */
export function classifyModuleVerificationPolicy(
  contract: DeepReadonly<BehaviorModuleContractInput>,
): ModuleVerificationPolicy {
  const parsed = BehaviorModuleContractSchema.parse(contract);
  if (parsed.capabilityMode === "opaque_unknown") {
    return ModuleVerificationPolicySchema.parse({
      capabilityMode: "opaque_unknown",
      allowHotSwap: false,
      allowIncrementalValidation: false,
      allowDeterministicReplay: false,
      requiresFullValidation: true,
      restartPolicy: "conservative_restart",
      verificationCoverage: "conservative_opaque_unknown",
      opaqueModuleIds: [parsed.id],
      reasons: [
        parsed.conservativeReason ??
          `Module "${parsed.id}" declares opaque_unknown capability mode and requires conservative restart and full validation.`,
      ],
    });
  }
  return ModuleVerificationPolicySchema.parse({
    capabilityMode: "controlled",
    allowHotSwap: true,
    allowIncrementalValidation: true,
    allowDeterministicReplay: true,
    requiresFullValidation: false,
    restartPolicy: "tick_boundary_migrate",
    verificationCoverage: "controlled_deterministic",
    opaqueModuleIds: [],
    reasons: [],
  });
}

/**
 * Aggregates verification policy across all loaded modules in a document/session.
 * Fails closed: if ANY module is `opaque_unknown`, the aggregate session enters conservative mode.
 */
export function resolveSessionVerificationPolicy(
  contracts: readonly DeepReadonly<BehaviorModuleContractInput>[],
): ModuleVerificationPolicy {
  const opaqueIds: string[] = [];
  const reasons: string[] = [];
  for (const contract of contracts) {
    const policy = classifyModuleVerificationPolicy(contract);
    if (policy.capabilityMode === "opaque_unknown") {
      opaqueIds.push(...policy.opaqueModuleIds);
      reasons.push(...policy.reasons);
    }
  }
  if (opaqueIds.length > 0) {
    return ModuleVerificationPolicySchema.parse({
      capabilityMode: "opaque_unknown",
      allowHotSwap: false,
      allowIncrementalValidation: false,
      allowDeterministicReplay: false,
      requiresFullValidation: true,
      restartPolicy: "conservative_restart",
      verificationCoverage: "conservative_opaque_unknown",
      opaqueModuleIds: opaqueIds,
      reasons,
    });
  }
  return ModuleVerificationPolicySchema.parse({
    capabilityMode: "controlled",
    allowHotSwap: true,
    allowIncrementalValidation: true,
    allowDeterministicReplay: true,
    requiresFullValidation: false,
    restartPolicy: "tick_boundary_migrate",
    verificationCoverage: "controlled_deterministic",
    opaqueModuleIds: [],
    reasons: [],
  });
}

// --- Semantic Input Action Map & Trace ---

export const InputActionKindSchema = z.enum(["digital", "axis", "pointer_delta", "trigger"]);
export type InputActionKind = z.infer<typeof InputActionKindSchema>;

export const InputDeviceBindingSchema = z
  .object({
    keyboard: z.array(z.string().trim().min(1).max(48)).max(16).default([]),
    touch: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
    gamepad: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
    pointer: z.array(z.string().trim().min(1).max(64)).max(8).optional(),
  })
  .strict();
export type InputDeviceBinding = z.infer<typeof InputDeviceBindingSchema>;
export type InputDeviceBindingInput = z.input<typeof InputDeviceBindingSchema>;

export const InputActionDefinitionSchema = z
  .object({
    actionId: z.string().trim().min(1).max(80),
    label: z.string().trim().min(1).max(120),
    kind: InputActionKindSchema.default("digital"),
    bufferTicks: z.number().int().min(0).max(30).default(0),
    bindings: InputDeviceBindingSchema,
  })
  .strict();
export type InputActionDefinition = z.infer<typeof InputActionDefinitionSchema>;
export type InputActionDefinitionInput = z.input<typeof InputActionDefinitionSchema>;

export const InputActionMapSchema = z
  .object({
    schemaVersion: z.literal(1),
    actions: z.array(InputActionDefinitionSchema).max(64),
  })
  .strict()
  .superRefine((map, ctx) => {
    const seen = new Set<string>();
    for (const action of map.actions) {
      if (seen.has(action.actionId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate semantic input actionId "${action.actionId}"`,
        });
      }
      seen.add(action.actionId);
    }
  });
export type InputActionMap = z.infer<typeof InputActionMapSchema>;
export type InputActionMapInput = z.input<typeof InputActionMapSchema>;

export const InputActionFrameEventSchema = z
  .object({
    tick: SafeNonNegativeIntSchema,
    actionId: z.string().trim().min(1).max(80),
    value: z.number().finite(),
    pressed: z.boolean().optional(),
    released: z.boolean().optional(),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    sourceDevice: z.enum(["keyboard", "touch", "gamepad", "pointer", "replay"]).default("replay"),
  })
  .strict();
export type InputActionFrameEvent = z.infer<typeof InputActionFrameEventSchema>;
export type InputActionFrameEventInput = z.input<typeof InputActionFrameEventSchema>;

export const InputActionTraceSchema = z
  .object({
    schemaVersion: z.literal(1),
    seed: z.number().int(),
    fixedDt: z.number().finite().positive().max(0.1).default(1 / 60),
    totalTicks: SafeNonNegativeIntSchema.refine((ticks) => ticks <= 100_000, "Replay tick budget exceeded"),
    events: z.array(InputActionFrameEventSchema).max(20_000),
  })
  .strict();
export type InputActionTrace = z.infer<typeof InputActionTraceSchema>;
export type InputActionTraceInput = z.input<typeof InputActionTraceSchema>;

// --- Versioned State, Migration & Replay Bookmarks ---

export type RuntimeJsonValue = null | boolean | number | string | RuntimeJsonValue[] | { [key: string]: RuntimeJsonValue };
export const RuntimeJsonValueSchema: z.ZodType<RuntimeJsonValue> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number().finite(), z.string(), z.array(RuntimeJsonValueSchema), z.record(z.string(), RuntimeJsonValueSchema),
]));

export const VersionedModuleStateSchema = z
  .object({
    moduleId: z.string().trim().min(1).max(128),
    schemaVersion: z.number().int().min(1).max(10_000),
    tick: SafeNonNegativeIntSchema,
    data: RuntimeJsonValueSchema,
  })
  .strict();
export type VersionedModuleState<TData = unknown> = {
  readonly moduleId: string;
  readonly schemaVersion: number;
  readonly tick: number;
  readonly data: TData;
};

export const ModuleMigrationRestartRequiredSchema = z
  .object({
    kind: z.literal("restart_required"),
    reason: z.string().trim().min(1).max(400),
  })
  .strict();
export type ModuleMigrationRestartRequired = z.infer<typeof ModuleMigrationRestartRequiredSchema>;

export type ModuleMigrationResult<TState> = TState | ModuleMigrationRestartRequired;

export function isMigrationRestartRequired(
  value: unknown,
): value is ModuleMigrationRestartRequired {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { kind?: unknown }).kind === "restart_required" &&
    typeof (value as { reason?: unknown }).reason === "string"
  );
}

export const ReplayMilestoneKindSchema = z.enum([
  "initial",
  "core_action",
  "error_recovery",
  "success",
  "failure",
  "restart",
  "custom",
]);
export type ReplayMilestoneKind = z.infer<typeof ReplayMilestoneKindSchema>;

const PropMapSchema = z.record(z.string(), EditPatchValueSchema);
const EntityPropMapSchema = z.record(z.string(), PropMapSchema);
const UndoRecordSchema = z.object({ inverseCommand: EditCommandSchema, forwardCommand: EditCommandSchema, applyPolicy: EditCommandApplyPolicySchema }).strict();

/** JSON-only execution checkpoint carried by a replay bookmark. */
export const RuntimeSessionCheckpointSchema = z.object({
  schemaVersion: z.literal(1), projectId: z.string().min(1), tick: SafeNonNegativeIntSchema,
  elapsedSec: z.number().finite().nonnegative(), seed: z.number().int(), rngState: z.number().int(),
  documentRevision: SafeNonNegativeIntSchema, activeRuntimeRevision: SafeNonNegativeIntSchema,
  artRecipeId: z.string().min(1).optional(),
  paramValues: PropMapSchema, entityProps: EntityPropMapSchema,
  pendingRestartParams: PropMapSchema, pendingRestartEntities: EntityPropMapSchema,
  bufferedActions: z.record(z.string(), InputActionFrameEventSchema),
  inputRecording: z.object({ active: z.boolean(), events: z.array(InputActionFrameEventSchema).max(20_000),
    seed: z.number().int(), fixedDt: z.number().finite().positive(), startTick: SafeNonNegativeIntSchema }).strict().optional(),
  moduleSnapshots: z.record(z.string(), VersionedModuleStateSchema),
  effectsState: z.object({
    totalEmitted: SafeNonNegativeIntSchema, eventCounts: z.record(z.string(), SafeNonNegativeIntSchema),
    latencySamples: SafeNonNegativeIntSchema, latencySum: SafeNonNegativeIntSchema,
    latencyMax: SafeNonNegativeIntSchema, mispressCount: SafeNonNegativeIntSchema,
    bufferedInputHits: SafeNonNegativeIntSchema, pendingInputTick: SafeNonNegativeIntSchema.nullable(),
    history: z.array(z.object({
      kind: z.string().min(1), tick: SafeNonNegativeIntSchema, sourceModuleId: z.string().optional(), entityId: z.string().optional(),
      channel: z.enum(["gameplay", "audio", "vfx", "haptic", "milestone", "error"]).optional(),
      intensity: z.number().finite().optional(), payload: z.record(z.string(), RuntimeJsonValueSchema).optional(),
    }).strict()).max(256).optional(),
  }).strict(),
  documentParams: PropMapSchema.optional(), documentEntityProps: EntityPropMapSchema.optional(),
  assetSlots: z.array(EditableAssetSlotBindingSchema).optional(),
  pendingRestartAssetSlots: z.array(EditableAssetSlotBindingSchema).optional(),
  moduleContracts: z.array(BehaviorModuleContractSchema).optional(),
  pendingModuleContracts: z.array(BehaviorModuleContractSchema).optional(),
  undoStack: z.array(UndoRecordSchema).optional(), redoStack: z.array(UndoRecordSchema).optional(),
}).strict();

export const ReplayBookmarkSchema = z
  .object({
    schemaVersion: z.literal(1),
    bookmarkId: z.string().trim().min(1).max(128),
    label: z.string().trim().min(1).max(160),
    milestone: ReplayMilestoneKindSchema,
    seed: z.number().int(),
    rngState: z.number().int(),
    tick: SafeNonNegativeIntSchema,
    elapsedSec: z.number().finite().nonnegative(),
    documentRevision: SafeNonNegativeIntSchema,
    artRecipeId: z.string().trim().min(1).max(128).optional(),
    paramValues: z.record(z.string().trim().min(1).max(80), EditPatchValueSchema).default({}),
    entityProps: z
      .record(
        z.string().trim().min(1).max(128),
        z.record(z.string().trim().min(1).max(80), EditPatchValueSchema),
      )
      .default({}),
    moduleSnapshots: z.record(z.string().trim().min(1).max(128), VersionedModuleStateSchema),
    createdAt: z.string().datetime().optional(),
    sessionSnapshot: RuntimeSessionCheckpointSchema.optional(),
  })
  .strict();
export type ReplayBookmark = z.infer<typeof ReplayBookmarkSchema>;
export type ReplayBookmarkInput = z.input<typeof ReplayBookmarkSchema>;

export const RuntimeGameDocumentSchema = z
  .object({
    schemaVersion: z.literal(1),
    projectId: z.string().trim().min(1).max(128),
    runtimeVersion: z.string().trim().min(1).max(64).default("2.0.0-alpha"),
    documentRevision: SafeNonNegativeIntSchema.default(0),
    seed: z.number().int().default(42),
    fixedDt: z.number().finite().positive().max(0.1).default(1 / 60),
    artRecipeId: z.string().trim().min(1).max(128).optional(),
    cameraEntityId: z.string().trim().min(1).max(128).optional(),
    entities: z.array(EditableEntityBindingSchema).max(256).default([]),
    assetSlots: z.array(EditableAssetSlotBindingSchema).max(128).default([]),
    parameters: z.array(DeclaredParameterSpecSchema).max(256).default([]),
    paramValues: z.record(z.string().trim().min(1).max(80), EditPatchValueSchema).default({}),
    inputActions: InputActionMapSchema.default({ schemaVersion: 1, actions: [] }),
    behaviorModules: z.array(BehaviorModuleContractSchema).max(32).default([]),
    bookmarks: z.array(ReplayBookmarkSchema).max(64).default([]),
  })
  .strict();
export type RuntimeGameDocument = z.infer<typeof RuntimeGameDocumentSchema>;
export type RuntimeGameDocumentInput = z.input<typeof RuntimeGameDocumentSchema>;

export const RuntimeSimulationEventSchema = z
  .object({
    kind: z.string().trim().min(1).max(96),
    tick: SafeNonNegativeIntSchema,
    sourceModuleId: z.string().trim().min(1).max(128).optional(),
    entityId: z.string().trim().min(1).max(128).optional(),
    channel: z.enum(["gameplay", "audio", "vfx", "haptic", "milestone", "error"]).default("gameplay"),
    intensity: z.number().finite().min(0).max(10).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type RuntimeSimulationEvent = z.infer<typeof RuntimeSimulationEventSchema>;
export type RuntimeSimulationEventInput = z.input<typeof RuntimeSimulationEventSchema>;

export const FeelDiagnosticsSnapshotSchema = z
  .object({
    tick: SafeNonNegativeIntSchema,
    elapsedSec: z.number().finite().nonnegative(),
    capabilityMode: CapabilityModeSchema,
    verificationCoverage: z.enum(["controlled_deterministic", "conservative_opaque_unknown"]),
    inputToEventLatencyTicks: z
      .object({
        samples: SafeNonNegativeIntSchema,
        mean: z.number().finite().nonnegative(),
        max: SafeNonNegativeIntSchema,
      })
      .strict(),
    mispressCount: SafeNonNegativeIntSchema,
    bufferedInputHits: SafeNonNegativeIntSchema,
    eventCounts: z.record(z.string(), SafeNonNegativeIntSchema),
    moduleMetrics: z.record(
      z.string(),
      z.record(z.string(), z.union([z.number().finite(), z.string(), z.boolean()])),
    ),
  })
  .strict();
export type FeelDiagnosticsSnapshot = z.infer<typeof FeelDiagnosticsSnapshotSchema>;

// --- Authoritative Runtime BehaviorModule Interface (ADR-003) ---

export interface RuntimeInitContext {
  readonly seed: number;
  readonly fixedDt: number;
  readonly rng: () => number;
  getParam(key: string): EditPatchValue | undefined;
  getAllParams(): Readonly<Record<string, EditPatchValue>>;
  getEntityProps(entityId: string): Readonly<Record<string, EditPatchValue>>;
  getModuleState<TState = unknown>(moduleId: string): Readonly<TState> | undefined;
  getArtRecipe(): DeepReadonly<ProjectedRuntimeArtRecipeBinding> | null;
}

export interface RuntimeStepContext {
  readonly tick: number;
  readonly elapsedSec: number;
  readonly fixedDt: number;
  readonly rng: () => number;
  getParam(key: string): EditPatchValue | undefined;
  getEntityProps(entityId: string): Readonly<Record<string, EditPatchValue>>;
  getModuleState<TState = unknown>(moduleId: string): Readonly<TState> | undefined;
  getArtRecipe(): DeepReadonly<ProjectedRuntimeArtRecipeBinding> | null;
  consumeBufferedAction(actionId: string): InputActionFrameEventInput | null;
  hasBufferedAction(actionId: string): boolean;
  recordMispress(reason?: string): void;
}

export interface RuntimeViewContext {
  readonly tick: number;
  readonly elapsedSec: number;
  readonly interpolation: number;
  readonly artRecipeId?: string;
  readonly artRecipe: DeepReadonly<ProjectedRuntimeArtRecipeBinding> | null;
  readonly emitPresenterCue: (cue: RuntimeSimulationEventInput) => void;
}

export interface BehaviorStepOutput<TState> {
  readonly state: TState;
  readonly events: readonly RuntimeSimulationEventInput[];
}

/**
 * Controlled (or explicit opaque_unknown escape-hatch) gameplay behavior module contract.
 * `step` MUST be pure deterministic simulation (no DOM, wall clock, renderer, or network).
 * `present` receives readonly state and MUST NOT secretly mutate authoritative gameplay state.
 */
export interface BehaviorModule<
  TState = unknown,
  TDoc = RuntimeGameDocument,
  TViewContext extends RuntimeViewContext = RuntimeViewContext,
> {
  readonly contract: DeepReadonly<BehaviorModuleContractInput & Required<Pick<BehaviorModuleContractInput, "declaredCapabilities" | "declaredEditableProps" | "declaredParameters">>>;
  init(context: RuntimeInitContext, document: TDoc): TState;
  step(
    state: TState,
    actionsAtTick: readonly InputActionFrameEventInput[],
    fixedDt: number,
    context: RuntimeStepContext,
  ): BehaviorStepOutput<TState>;
  snapshot(state: TState): VersionedModuleState;
  restore(snapshot: VersionedModuleState): TState;
  migrate(oldState: VersionedModuleState, oldSchemaVersion: number): ModuleMigrationResult<TState>;
  present(readonlyState: Readonly<TState>, interpolation: number, viewContext: TViewContext): void;
  onParamChange?(
    state: TState,
    patch: Readonly<Record<string, EditPatchValue>>,
    applyPolicy: EditCommandApplyPolicy,
  ): TState;
  onEntityPatch?(
    state: TState,
    entityId: string,
    patch: Readonly<Record<string, EditPatchValue>>,
  ): TState;
  getDiagnostics?(state: Readonly<TState>): Readonly<Record<string, number | string | boolean>>;
}
