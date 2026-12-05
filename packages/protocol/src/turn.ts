import { z } from "zod";
import { SafeNonNegativeIntSchema } from "./artifact.js";
import { hexToBase32Digest, isValidBase32Digest, isValidSha256Hex } from "./codec.js";
import { NormalizedRectSchema, StableObjectRefSchema } from "./creative.js";
import { PersistedEditableDocumentSchema } from "./edit-command.js";

const SafePositiveIntSchema = z
  .number()
  .int()
  .positive()
  .refine(Number.isSafeInteger, "Must be a safe positive integer");

export const TurnCommandKindSchema = z.enum([
  "create",
  "edit",
  "tune_apply",
  "adopt_asset",
  "rollback",
]);
export type TurnCommandKind = z.infer<typeof TurnCommandKindSchema>;

export const TurnVerificationTrackSchema = z.enum(["auto", "fast_tweak", "full_gate"]);
export type TurnVerificationTrack = z.infer<typeof TurnVerificationTrackSchema>;

export const ResolvedVerificationTrackSchema = z.enum(["fast_tweak", "full_gate"]);
export type ResolvedVerificationTrack = z.infer<typeof ResolvedVerificationTrackSchema>;

export const FailedCandidateBaselineSchema = z.object({
  attemptId: z.string().min(1).max(128),
  baseSourceRev: z.string().refine(isValidSha256Hex),
  baseRevision: SafeNonNegativeIntSchema,
  baseCasVersion: SafeNonNegativeIntSchema,
}).strict();
export type FailedCandidateBaseline = z.infer<typeof FailedCandidateBaselineSchema>;

export const MAX_WORKSPACE_CONFLICT_FILES = 20;
export const WorkspaceEditConflictSchema = z.object({
  reason: z.enum(["changed", "unverifiable", "sync_pending"]),
  changedFiles: z.array(z.string()).max(MAX_WORKSPACE_CONFLICT_FILES),
  changedFileCount: SafeNonNegativeIntSchema,
}).strict();
export type WorkspaceEditConflict = z.infer<typeof WorkspaceEditConflictSchema>;

export const CanvasAnnotationSchema = z
  .object({
    id: z.string().min(1),
    note: z.string().trim().min(1),
    bounds: NormalizedRectSchema,
    /** Authorized attachment ID (never an arbitrary unvalidated local filesystem path). */
    attachmentId: z.string().min(1).optional(),
  })
  .strict();
export type CanvasAnnotation = z.infer<typeof CanvasAnnotationSchema>;

const AbScenarioSchema = z
  .object({
    sceneId: z.string().min(1),
    seed: z.number().int().refine(Number.isSafeInteger),
  })
  .strict();

const BaseCommandFields = {
  commandId: z.string().min(1),
  projectId: z.string().min(1),
  workerEpoch: SafePositiveIntSchema,
  expiresAt: z.string().datetime(),
  createdAt: z.string().datetime(),
  verificationTrack: TurnVerificationTrackSchema.optional(),
};

const CreateCommandSchema = z
  .object({
    ...BaseCommandFields,
    kind: z.literal("create"),
    expectedRevision: z.literal(0),
    expectedCasVersion: SafeNonNegativeIntSchema,
    prompt: z.string().trim().min(1),
    abScenario: AbScenarioSchema.optional(),
  })
  .strict();

const EditCommandSchema = z
  .object({
    ...BaseCommandFields,
    kind: z.literal("edit"),
    expectedRevision: SafePositiveIntSchema,
    expectedCasVersion: SafePositiveIntSchema,
    prompt: z.string().trim().min(1),
    selectedObject: StableObjectRefSchema.optional(),
    annotations: z.array(CanvasAnnotationSchema).optional(),
    abScenario: AbScenarioSchema.optional(),
  })
  .strict();

const TuneApplyCommandSchema = z
  .object({
    ...BaseCommandFields,
    kind: z.literal("tune_apply"),
    expectedRevision: SafeNonNegativeIntSchema,
    expectedCasVersion: SafeNonNegativeIntSchema,
    tuningPatch: z.record(z.union([z.number().finite(), z.boolean()])),
    /** Optional full declarative editable document (`src/editable-document.json`) promoted atomically with config.json. */
    editableDocument: PersistedEditableDocumentSchema.optional(),
    abScenario: AbScenarioSchema.optional(),
  })
  .strict();

const AdoptAssetCommandSchema = z
  .object({
    ...BaseCommandFields,
    kind: z.literal("adopt_asset"),
    expectedRevision: SafePositiveIntSchema,
    expectedCasVersion: SafePositiveIntSchema,
    adoptAsset: z
      .object({
        slotId: z.string().min(1),
        candidateId: z.string().min(1),
      })
      .strict(),
    abScenario: AbScenarioSchema.optional(),
  })
  .strict();

const RollbackCommandSchema = z
  .object({
    ...BaseCommandFields,
    kind: z.literal("rollback"),
    expectedRevision: SafePositiveIntSchema,
    expectedCasVersion: SafePositiveIntSchema,
    rollbackTargetRevision: SafePositiveIntSchema,
  })
  .strict();

/**
 * Day 1 locked command envelope shared across Desktop IPC, CLI, and Reverse SSE Bridge.
 * Strict discriminated union by `kind` enforcing required payloads, monotonic `expectedCasVersion`
 * (preventing ABA stale commands after `v7 -> v3` rollback), and `expiresAt >= createdAt`.
 */
export const TurnCommandSchema = z
  .discriminatedUnion("kind", [
    CreateCommandSchema,
    EditCommandSchema,
    TuneApplyCommandSchema,
    AdoptAssetCommandSchema,
    RollbackCommandSchema,
  ])
  .superRefine((cmd, ctx) => {
    if (Date.parse(cmd.expiresAt) < Date.parse(cmd.createdAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "expiresAt must be >= createdAt",
      });
    }
    if (cmd.kind === "tune_apply" && !cmd.editableDocument && Object.keys(cmd.tuningPatch).length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tuningPatch"],
        message: "tuningPatch must contain at least one key",
      });
    }
    if (cmd.kind === "rollback" && cmd.rollbackTargetRevision === cmd.expectedRevision) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "rollbackTargetRevision must differ from expectedRevision",
      });
    }
  });
export type TurnCommand = z.infer<typeof TurnCommandSchema>;

export const TurnStatusSchema = z.enum([
  "queued",
  "running",
  "building",
  "playtesting",
  "committed",
  "rejected",
  "failed",
  "cancelled",
]);
export type TurnStatus = z.infer<typeof TurnStatusSchema>;

export const AttemptRecordSchema = z
  .object({
    attemptId: z.string().min(1),
    commandId: z.string().min(1),
    requestFingerprint: z.string().refine(isValidSha256Hex, "Invalid SHA-256 requestFingerprint"),
    projectId: z.string().min(1),
    baseRevision: SafeNonNegativeIntSchema,
    baseCasVersion: SafeNonNegativeIntSchema,
    workerEpoch: SafePositiveIntSchema,
    kind: TurnCommandKindSchema,
    status: TurnStatusSchema,
    prompt: z.string().optional(),
    candidateDigestHex: z.string().refine(isValidSha256Hex).optional(),
    evidenceId: z.string().min(1).optional(),
    errorCode: z.string().min(1).optional(),
    errorMessage: z.string().min(1).optional(),
    committedRevision: SafePositiveIntSchema.optional(),
    startedAt: z.string().datetime(),
    finishedAt: z.string().datetime().optional(),
  })
  .superRefine((att, ctx) => {
    if (att.finishedAt && Date.parse(att.finishedAt) < Date.parse(att.startedAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "finishedAt cannot precede startedAt",
      });
    }
    if (att.status === "committed") {
      if (att.committedRevision === undefined || !att.finishedAt) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "status='committed' requires committedRevision and finishedAt",
        });
      }
      if (att.kind !== "rollback" && (!att.candidateDigestHex || !att.evidenceId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "committed build/edit attempt requires candidateDigestHex and evidenceId",
        });
      }
    }
    if (
      (att.status === "rejected" || att.status === "failed" || att.status === "cancelled") &&
      !att.finishedAt
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Terminal status='${att.status}' requires finishedAt`,
      });
    }
  });
export type AttemptRecord = z.infer<typeof AttemptRecordSchema>;

export const CostLedgerEntrySchema = z.object({
  entryId: z.string().min(1),
  projectId: z.string().min(1),
  attemptId: z.string().min(1),
  category: z.enum(["llm", "image", "audio", "model3d", "other"]),
  provider: z.string().min(1),
  model: z.string().min(1),
  inputTokens: SafeNonNegativeIntSchema.default(0),
  outputTokens: SafeNonNegativeIntSchema.default(0),
  costUsd: z.number().finite().nonnegative(),
  succeeded: z.boolean(),
  createdAt: z.string().datetime(),
});
export type CostLedgerEntry = z.infer<typeof CostLedgerEntrySchema>;

/**
 * Immutable committed revision stored atomically alongside Pi activeLeafId and evidence ref.
 * Cross-validates artifactDigestLabel === hexToBase32Digest(artifactDigestHex).
 */
export const RevisionRecordSchema = z
  .object({
    revision: SafePositiveIntSchema,
    projectId: z.string().min(1),
    parentRevision: SafePositiveIntSchema.nullable(),
    commandId: z.string().min(1),
    sourceRev: z.string().refine(isValidSha256Hex, "sourceRev must be a SHA-256 hex digest"),
    artifactSourceRev: z.string().refine(isValidSha256Hex).optional(),
    artifactDigestHex: z.string().refine(isValidSha256Hex),
    artifactDigestLabel: z.string().refine(isValidBase32Digest),
    evidenceId: z.string().min(1),
    piActiveLeafId: z.string().nullable(),
    summary: z.string().min(1),
    verificationTrack: ResolvedVerificationTrackSchema.optional(),
    needsFullShipCheck: z.boolean().optional(),
    createdAt: z.string().datetime(),
  })
  .superRefine((rev, ctx) => {
    try {
      const expected = hexToBase32Digest(rev.artifactDigestHex);
      if (rev.artifactDigestLabel !== expected) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `RevisionRecord artifactDigestLabel does not match artifactDigestHex`,
        });
      }
    } catch {
      // Field refinement already flags invalid hex
    }
  });
export type RevisionRecord = z.infer<typeof RevisionRecordSchema>;

export const ProjectPointersSchema = z.object({
  projectId: z.string().min(1),
  previewRev: SafePositiveIntSchema.nullable(),
  /** Monotonic CAS counter incremented on EVERY state mutation including rollback (prevents ABA). */
  casVersion: SafeNonNegativeIntSchema,
  publishedRev: SafePositiveIntSchema.nullable(),
  publishedDigestLabel: z.string().refine(isValidBase32Digest).nullable(),
  workerEpoch: SafePositiveIntSchema,
  updatedAt: z.string().datetime(),
});
export type ProjectPointers = z.infer<typeof ProjectPointersSchema>;
