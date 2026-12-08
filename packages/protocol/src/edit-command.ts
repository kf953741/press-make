import { z } from "zod";
import {
  ArtifactManifestSchema,
  SafeNonNegativeIntSchema,
  ValidationIssueSchema,
  ValidationReportSchema,
} from "./artifact.js";
import { canonicalJson, isValidBase32Digest, isValidSha256Hex } from "./codec.js";
import { TuningParamSpecSchema } from "./creative.js";
import { UiSkinDescriptorBindingsSchema, UiSkinDescriptorPathSchema, UiSkinSlotIdSchema } from "./ui-skin.js";

const FORBIDDEN_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const EditCommandTargetKindSchema = z.enum([
  "param",
  "entity_prop",
  "asset_slot",
  "ui_skin",
  "camera",
  "material",
  "transform",
]);
export type EditCommandTargetKind = z.infer<typeof EditCommandTargetKindSchema>;

export const EditCommandApplyPolicySchema = z.enum(["live", "next_restart"]);
export type EditCommandApplyPolicy = z.infer<typeof EditCommandApplyPolicySchema>;

export const EditCommandSourceSchema = z.enum([
  "chat",
  "slider",
  "stage_direct",
  "inspector",
  "undo_redo",
]);
export type EditCommandSource = z.infer<typeof EditCommandSourceSchema>;

export const EditImpactScopeSchema = z.enum([
  "declared_param",
  "object_prop",
  "asset_slot",
  "behavior_code",
  "unknown",
]);
export type EditImpactScope = z.infer<typeof EditImpactScopeSchema>;

export const EditPatchValueSchema = z.union([
  z.number().finite(),
  z.boolean(),
  z.string().max(512),
  z.null(),
]);
export type EditPatchValue = z.infer<typeof EditPatchValueSchema>;

const EditPatchKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((key) => !FORBIDDEN_PATCH_KEYS.has(key), {
    message: "Forbidden patch key",
  });

export const EditPatchRecordSchema = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    for (const key of Object.getOwnPropertyNames(raw)) {
      if (FORBIDDEN_PATCH_KEYS.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Forbidden patch key: "${key}"`,
        });
      }
    }
  })
  .pipe(z.record(EditPatchKeySchema, EditPatchValueSchema))
  .superRefine((patch, ctx) => {
    const keys = Object.keys(patch);
    if (keys.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "EditCommand patch must contain at least one field",
      });
      return;
    }
    if (keys.length > 32) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "EditCommand patch cannot exceed 32 fields",
      });
    }
    for (const key of keys) {
      if (FORBIDDEN_PATCH_KEYS.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Forbidden patch key: "${key}"`,
        });
      }
    }
  });
export type EditPatchRecord = z.infer<typeof EditPatchRecordSchema>;

export const EditCommandTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("param"),
      key: z.string().trim().min(1).max(80).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("entity_prop"),
      entityId: z.string().trim().min(1).max(128),
      sceneId: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("asset_slot"),
      slotId: z.string().trim().min(1).max(128),
      entityId: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("ui_skin"),
      emblemSlotId: UiSkinSlotIdSchema,
      frameSlotId: UiSkinSlotIdSchema,
      descriptorPath: UiSkinDescriptorPathSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("camera"),
      entityId: z.string().trim().min(1).max(128).optional(),
      cameraId: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("material"),
      entityId: z.string().trim().min(1).max(128),
      materialSlot: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("transform"),
      entityId: z.string().trim().min(1).max(128),
    })
    .strict(),
]);
export type EditCommandTarget = z.infer<typeof EditCommandTargetSchema>;

export const EditCommandSchema = z
  .object({
    operationId: z.string().trim().min(1).max(128),
    projectSessionEpoch: SafeNonNegativeIntSchema,
    expectedDocumentRevision: SafeNonNegativeIntSchema,
    target: EditCommandTargetSchema,
    patch: EditPatchRecordSchema,
    applyPolicy: EditCommandApplyPolicySchema.default("live"),
    coalesceKey: z.string().trim().min(1).max(128).optional(),
    source: EditCommandSourceSchema,
    label: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type EditCommand = z.infer<typeof EditCommandSchema>;
export type EditCommandInput = z.input<typeof EditCommandSchema>;

export const EditCommandRejectionCodeSchema = z.enum([
  "STALE_EPOCH",
  "REVISION_CONFLICT",
  "UNDECLARED_TARGET",
  "UNDECLARED_PROP",
  "INVALID_PATCH_VALUE",
  "NO_OP",
  "SESSION_CLOSED",
  "READ_ONLY_MODE",
]);
export type EditCommandRejectionCode = z.infer<typeof EditCommandRejectionCodeSchema>;

export const EditCommandResultSchema = z
  .object({
    status: z.enum(["accepted", "rejected"]),
    operationId: z.string().trim().min(1).max(128),
    reason: z.string().min(1).max(400).optional(),
    rejectionCode: EditCommandRejectionCodeSchema.optional(),
    normalizedPatch: EditPatchRecordSchema.optional(),
    inverseCommand: EditCommandSchema.optional(),
    impactScope: EditImpactScopeSchema,
    documentRevision: SafeNonNegativeIntSchema,
    requiresBuild: z.boolean(),
    applyPolicy: EditCommandApplyPolicySchema,
    coalesced: z.boolean().optional(),
    persistedMs: z.number().finite().nonnegative().optional(),
  })
  .strict();
export type EditCommandResult = z.infer<typeof EditCommandResultSchema>;

export const EditablePropGroupSchema = z.enum(["prop", "camera", "material", "transform"]);
export type EditablePropGroup = z.infer<typeof EditablePropGroupSchema>;

export const EditablePropTypeSchema = z.enum(["number", "boolean", "string", "color"]);
export type EditablePropType = z.infer<typeof EditablePropTypeSchema>;

export const EditablePropSpecSchema = z
  .object({
    key: z.string().trim().min(1).max(80),
    label: z.string().trim().min(1).max(120).optional(),
    group: EditablePropGroupSchema.default("prop"),
    type: EditablePropTypeSchema,
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    step: z.number().finite().positive().optional(),
    unit: z.string().trim().min(1).max(24).optional(),
    options: z.array(z.string().min(1).max(80)).max(32).optional(),
    defaultValue: EditPatchValueSchema.optional(),
    applyPolicy: EditCommandApplyPolicySchema.default("live"),
    aliases: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (FORBIDDEN_PATCH_KEYS.has(spec.key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Forbidden editableProp key: "${spec.key}"`,
      });
    }
    if (spec.min !== undefined && spec.max !== undefined && spec.min > spec.max) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `editableProp "${spec.key}": min (${spec.min}) > max (${spec.max})`,
      });
    }
  });
export type EditablePropSpec = z.infer<typeof EditablePropSpecSchema>;
export type EditablePropSpecInput = z.input<typeof EditablePropSpecSchema>;

export const EditableEntityBindingSchema = z
  .object({
    entityId: z.string().trim().min(1).max(128),
    sceneId: z.string().trim().min(1).max(128).default("main"),
    label: z.string().trim().min(1).max(160),
    kind: z.string().trim().min(1).max(64),
    parentId: z.string().trim().min(1).max(128).optional(),
    tuningKeys: z.array(z.string().trim().min(1).max(80)).max(64).default([]),
    assetSlotId: z.string().trim().min(1).max(128).nullable().default(null),
    editableProps: z.array(EditablePropSpecSchema).max(64).default([]),
    props: z.record(z.string().trim().min(1).max(80), EditPatchValueSchema).default({}),
    aliases: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  })
  .strict();
export type EditableEntityBinding = z.infer<typeof EditableEntityBindingSchema>;
export type EditableEntityBindingInput = z.input<typeof EditableEntityBindingSchema>;

export const EditableAssetSlotBindingSchema = z
  .object({
    slotId: z.string().trim().min(1).max(128),
    kind: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(160),
    adoptedPath: z.string().trim().min(1).max(512),
    adoptedHash: z.string().trim().min(1).max(128),
  })
  .strict();
export type EditableAssetSlotBinding = z.infer<typeof EditableAssetSlotBindingSchema>;

export const VerifiedAssetAdoptionSourceSchema = z.enum([
  "media_job_journal",
  "asset_service_intake",
]);
export type VerifiedAssetAdoptionSource = z.infer<typeof VerifiedAssetAdoptionSourceSchema>;

export const VerifiedAssetAdoptionCommandSchema = z
  .object({
    operationId: z.string().trim().min(1).max(128),
    projectSessionEpoch: SafeNonNegativeIntSchema,
    expectedDocumentRevision: SafeNonNegativeIntSchema,
    slotId: z.string().trim().min(1).max(128),
    entityId: z.string().trim().min(1).max(128).optional(),
    assetId: z.string().trim().min(1).max(128),
    adoptedPath: z.string().trim().min(1).max(512),
    contentHash: z.string().refine(isValidSha256Hex, "contentHash must be 64-char SHA-256 hex"),
    verificationSource: VerifiedAssetAdoptionSourceSchema,
    applyPolicy: EditCommandApplyPolicySchema.default("live"),
    source: EditCommandSourceSchema.default("inspector"),
    label: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type VerifiedAssetAdoptionCommand = z.infer<typeof VerifiedAssetAdoptionCommandSchema>;
export type VerifiedAssetAdoptionCommandInput = z.input<typeof VerifiedAssetAdoptionCommandSchema>;

export const EditableDocumentViewSchema = z
  .object({
    schemaVersion: z.literal(1),
    projectId: z.string().trim().min(1).max(128),
    engineId: z.string().trim().min(1).max(64),
    skeletonId: z.string().trim().min(1).max(64).optional(),
    artRecipeId: z.string().trim().min(1).max(128).optional(),
    documentRevision: SafeNonNegativeIntSchema,
    specs: z.array(TuningParamSpecSchema),
    values: z.record(
      z.string().trim().min(1).max(80),
      z.union([z.number().finite(), z.boolean()]),
    ),
    entities: z.array(EditableEntityBindingSchema),
    assetSlots: z.array(EditableAssetSlotBindingSchema).default([]),
    uiSkinDescriptors: UiSkinDescriptorBindingsSchema.optional(),
    cameraEntityId: z.string().trim().min(1).max(128).optional(),
    updatedAt: z.string().datetime().optional(),
  })
  .strict();
export type EditableDocumentView = z.infer<typeof EditableDocumentViewSchema>;

/**
 * Portable persisted project document written to `src/editable-document.json` and embedded
 * into compiled web artifacts for deterministic cold-start restoration.
 */
export const PersistedEditableDocumentSchema = z
  .object({
    schemaVersion: z.literal(1),
    cameraEntityId: z.string().trim().min(1).max(128).optional(),
    artRecipeId: z.string().trim().min(1).max(128).optional(),
    entities: z.array(EditableEntityBindingSchema).max(256).default([]),
    assetSlots: z.array(EditableAssetSlotBindingSchema).max(256).optional(),
    uiSkinDescriptors: UiSkinDescriptorBindingsSchema.optional(),
    entityPatchOverlay: z
      .record(z.string().trim().min(1).max(128), EditPatchRecordSchema)
      .default({}),
  })
  .strict();
export type PersistedEditableDocument = z.infer<typeof PersistedEditableDocumentSchema>;

export const StagePatchAckSchema = z
  .object({
    ok: z.boolean(),
    operationId: z.string().trim().min(1).max(128).optional(),
    appliedRevision: SafeNonNegativeIntSchema,
    entityId: z.string().trim().min(1).max(128).optional(),
    appliedProps: z.record(z.string().trim().min(1).max(80), EditPatchValueSchema).default({}),
    applyPolicy: EditCommandApplyPolicySchema.default("live"),
    error: z.string().min(1).max(400).optional(),
  })
  .strict();
export type StagePatchAck = z.infer<typeof StagePatchAckSchema>;

export const PostCommitDraftHandoffStatusSchema = z.enum([
  "replayed",
  "rebased",
  "archived_conflict",
  "reopen_failed",
]);
export type PostCommitDraftHandoffStatus = z.infer<typeof PostCommitDraftHandoffStatusSchema>;

export const PostCommitDraftConflictKindSchema = z.enum([
  "same_field_edited",
  "spec_deleted",
  "spec_incompatible",
  "entity_or_asset_draft",
  "replay_rejected",
]);
export type PostCommitDraftConflictKind = z.infer<typeof PostCommitDraftConflictKindSchema>;

export const PostCommitDraftConflictDetailSchema = z
  .object({
    kind: PostCommitDraftConflictKindSchema,
    key: z.string().trim().min(1).max(160),
    previousValue: EditPatchValueSchema.optional(),
    reason: z.string().trim().min(1).max(400),
  })
  .strict();
export type PostCommitDraftConflictDetail = z.infer<typeof PostCommitDraftConflictDetailSchema>;

export const CreatorSessionPostCommitHandoffSchema = z
  .object({
    status: PostCommitDraftHandoffStatusSchema,
    oldBaseRev: z.string().trim().min(1).max(128).optional(),
    newBaseRev: z.string().trim().min(1).max(128).optional(),
    committedRevision: SafeNonNegativeIntSchema.nullable().optional(),
    replayedParamKeys: z.array(z.string().trim().min(1).max(80)).default([]),
    replayedStepCount: SafeNonNegativeIntSchema.default(0),
    conflicts: z.array(PostCommitDraftConflictDetailSchema).max(64).default([]),
    conflictCount: SafeNonNegativeIntSchema.optional(),
    archivedJournalFile: z.string().max(256).regex(/^journal-before-source-change-[a-zA-Z0-9-]+\.json$/).optional(),
    reason: z.string().trim().min(1).max(500).optional(),
    recordedAt: z.string().datetime(),
  })
  .strict();
export type CreatorSessionPostCommitHandoff = z.infer<typeof CreatorSessionPostCommitHandoffSchema>;

export const CreatorSessionSnapshotSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    projectSessionId: z.string().trim().min(1).max(128).optional(),
    projectSessionEpoch: SafeNonNegativeIntSchema,
    documentRevision: SafeNonNegativeIntSchema,
    activeRuntimeRevision: SafeNonNegativeIntSchema,
    lastStageAckRevision: SafeNonNegativeIntSchema,
    dirty: z.boolean(),
    canUndo: z.boolean(),
    canRedo: z.boolean(),
    undoCount: SafeNonNegativeIntSchema,
    redoCount: SafeNonNegativeIntSchema,
    lastCheckpointId: z.string().trim().min(1).max(128).nullable(),
    documentView: EditableDocumentViewSchema,
    /** Active unsealed per-entity draft overrides for deterministic stage remount replay. */
    entityPatchOverlay: z
      .record(z.string().trim().min(1).max(128), EditPatchRecordSchema)
      .optional(),
    /** Explicit post-commit draft handoff / recovery status when a commit or reopen handled prior drafts. */
    postCommitHandoff: CreatorSessionPostCommitHandoffSchema.optional(),
  })
  .strict();
export type CreatorSessionSnapshot = z.infer<typeof CreatorSessionSnapshotSchema>;

export const CompilationInputIdentitySchema = z
  .object({
    engineId: z.string().trim().min(1).max(64),
    documentHash: z.string().refine(isValidSha256Hex, "documentHash must be 64-char SHA-256 hex"),
    codeHash: z.string().refine(isValidSha256Hex, "codeHash must be 64-char SHA-256 hex"),
    runtimePackVersion: z.string().trim().min(1).max(128),
    assetSetHash: z.string().refine(isValidSha256Hex, "assetSetHash must be 64-char SHA-256 hex"),
    compilerVersion: z.string().trim().min(1).max(128),
  })
  .strict();
export type CompilationInputIdentity = z.infer<typeof CompilationInputIdentitySchema>;

export function canonicalCompilationInputIdentity(identity: CompilationInputIdentity): string {
  const parsed = CompilationInputIdentitySchema.parse(identity);
  return canonicalJson({
    schemaVersion: 1,
    engineId: parsed.engineId,
    documentHash: parsed.documentHash,
    codeHash: parsed.codeHash,
    runtimePackVersion: parsed.runtimePackVersion,
    assetSetHash: parsed.assetSetHash,
    compilerVersion: parsed.compilerVersion,
  });
}

export const CompilationReceiptSchema = z
  .object({
    schemaVersion: z.literal(1),
    receiptId: z.string().refine(isValidSha256Hex, "receiptId must be 64-char SHA-256 hex"),
    inputIdentity: CompilationInputIdentitySchema,
    sourceRev: z.string().refine(isValidSha256Hex, "sourceRev must be 64-char SHA-256 hex").optional(),
    validation: ValidationReportSchema,
    artifactDigestHex: z.string().refine(isValidSha256Hex, "Invalid artifactDigestHex").optional(),
    artifactDigestLabel: z
      .string()
      .refine(isValidBase32Digest, "Invalid Base32 SHA-256 label")
      .optional(),
    artifactManifest: ArtifactManifestSchema.optional(),
    buildDurationMs: SafeNonNegativeIntSchema.optional(),
    warnings: z.array(z.string()).default([]),
    diagnostics: z.array(ValidationIssueSchema).default([]),
    createdAt: z.string().datetime(),
  })
  .strict();
export type CompilationReceipt = z.infer<typeof CompilationReceiptSchema>;

export const NaturalLanguageEditResolutionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("edit_command"),
      command: EditCommandSchema,
      summary: z.string().min(1).max(400),
      matchedField: z.string().min(1).max(160),
      confidence: z.enum(["exact", "alias"]),
      usedRemoteModel: z.literal(false),
    })
    .strict(),
  z
    .object({
      kind: z.literal("undo"),
      summary: z.string().min(1).max(200),
      usedRemoteModel: z.literal(false),
    })
    .strict(),
  z
    .object({
      kind: z.literal("redo"),
      summary: z.string().min(1).max(200),
      usedRemoteModel: z.literal(false),
    })
    .strict(),
  z
    .object({
      kind: z.literal("not_declared"),
      reason: z.string().min(1).max(400),
      impactScope: z.enum(["behavior_code", "unknown"]),
      suggestedPath: z.literal("coding_agent"),
    })
    .strict(),
]);
export type NaturalLanguageEditResolution = z.infer<typeof NaturalLanguageEditResolutionSchema>;

export const DispatchEditCommandResponseSchema = z
  .object({
    result: EditCommandResultSchema,
    snapshot: CreatorSessionSnapshotSchema,
  })
  .strict();
export type DispatchEditCommandResponse = z.infer<typeof DispatchEditCommandResponseSchema>;

export const CreatorCheckpointResultSchema = z
  .object({
    ok: z.boolean(),
    checkpointId: z.string().min(1).max(128).optional(),
    documentRevision: SafeNonNegativeIntSchema,
    committedRevision: SafeNonNegativeIntSchema.nullable(),
    persistedMs: z.number().finite().nonnegative(),
    snapshot: CreatorSessionSnapshotSchema,
    reason: z.string().min(1).max(400).optional(),
  })
  .strict();
export type CreatorCheckpointResult = z.infer<typeof CreatorCheckpointResultSchema>;
