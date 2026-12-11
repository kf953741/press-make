import { z } from "zod";
import type {
  CloudPublishManifestFile,
  CloudSupportedEngineId,
  CloudSupportedServingProfile,
} from "@pressmake/cloud-contract";
import type { FullShipVerificationResult, TurnExecutionResult } from "@pressmake/core";
import {
  AmbientCgAssetIdSchema,
  AmbientCgFormatSchema,
  AmbientCgResolutionSchema,
  AMBIENTCG_SLOT_PREFIX_RE,
  ArtDirectionSchema,
  ArtRecipeFamilyIdSchema,
  assertSafeAmbientCgOutputDir,
  DEPLOY_CREDENTIAL_PROVIDER_IDS,
  EditCommandApplyPolicySchema,
  EditCommandSchema,
  EditPatchValueSchema,
  EditablePropSpecSchema,
  isDeployCredentialId,
  AudioPresetIdSchema,
  CancelEnhancePromptRequestSchema,
  EnhancePromptRequestSchema,
  EnhancePromptResultSchema,
  FailedCandidateBaselineSchema,
  InflateImageTo3DFieldsShape,
  LiveGrowthMediaRefSchema,
  LockedRuleSchema,
  MAX_PIXEL_ART_TARGET_DIMENSION,
  MAX_SKILL_FILE_BYTES,
  MediaOperationIdSchema,
  PlayableAdModeSchema,
  PlaytestShareFeedbackSchema,
  Prop3DPresetIdSchema,
  SKILL_SLUG_PATTERN,
  SafeNonNegativeIntSchema,
  SearchPbrMaterialsInputSchema,
  ShareDistributionChannelSchema,
  StableObjectRefSchema,
  TargetDeviceProfileIdSchema,
  TtsGenerationRequestSchema,
  TtsPreviewCandidateIdSchema,
  TurnEffortModeSchema,
  TurnVerificationTrackSchema,
  UserPromptImageAttachmentSchema,
  isValidSha256Hex,
  type ArtRecipe,
  type ArtRecipeFamilyId,
  type CreatorSessionSnapshot,
  type DevicePerformanceBudgetEvaluation,
  type DispatchEditCommandResponse,
  type EngineId,
  type FixedVersionSharePayload,
  type ProjectedRuntimeArtRecipeBinding,
  type CancelEnhancePromptRequest,
  type EnhancePromptRequest,
  type EnhancePromptResult,
  type PlaytestEvidence,
  type ResolvedVerificationTrack,
  type RevisionRecord,
  type TurnVerificationTrack,
} from "@pressmake/protocol";

export {
  CancelEnhancePromptRequestSchema,
  EnhancePromptRequestSchema,
  EnhancePromptResultSchema,
  TurnVerificationTrackSchema,
  type CancelEnhancePromptRequest,
  type EnhancePromptRequest,
  type EnhancePromptResult,
  type TurnVerificationTrack,
};
export {
  computeOnboardingCapabilities,
  type ComputeOnboardingCapabilitiesInput,
  type LocalAgentId,
  type ManagedPresetCandidate,
  type OnboardingQuickStartStep,
  type OnboardingRecommendedEngine,
  type OptionalPluginsCapability,
  type ShareHostingCapability,
  type StudioOnboardingCapabilities,
  type ThreeDAssetPipelineCapability,
} from "./host/onboarding-capabilities.js";
import type { EnginePluginStatus } from "./engine-plugins.js";
import type {
  PrimaryShareOption,
  RevisionShareReadiness,
  ShareOptionsSummary,
  ShareVerificationStatus,
} from "./host/share-publisher.js";
import type {
  CoreWebExportTarget,
  ExportComplianceCheck,
  ExportTargetFormat,
  ExportTargetId,
  ExportTargetProfile,
} from "./export-targets/index.js";
import type {
  FeedbackEditableTargetHint,
  StoredPlaytestShareFeedback,
} from "./share/stateful-share-feedback.js";

const TuningValueSchema = z.union([z.number().finite(), z.boolean()]);
const ProjectSessionFields = {
  projectId: z.string().min(1).max(128),
  projectSessionId: z.string().uuid().optional(),
};

const PROJECT_NAME_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export function hasLoneSurrogateInProjectName(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export const ProjectDisplayNameSchema = z
  .string()
  .trim()
  .min(1, "Project name must be 1..80 non-whitespace characters")
  .max(80, "Project name must be 1..80 non-whitespace characters")
  .refine(
    (name) => !PROJECT_NAME_CONTROL_CHARS_RE.test(name) && !hasLoneSurrogateInProjectName(name),
    "Project name cannot contain control characters, line breaks, or incomplete surrogates",
  );

export const CreateProjectRequestSchema = z
  .object({
    targetDir: z.string().min(1).max(1024),
    name: ProjectDisplayNameSchema,
    engineId: z.enum(["phaser-2d", "three-3d", "godot-4"]).optional(),
    skeletonId: z.string().trim().min(1).max(64).optional(),
    initialPrompt: z.string().trim().min(1).optional(),
    preparationId: z.string().uuid().optional(),
    autoBootstrapV1: z.boolean().default(false),
  })
  .strict();
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

// Optimistic comparison must also accept names saved by older versions.
const ExpectedProjectNameSchema = z.string().trim().min(1).max(80).optional();

export const RenameProjectRequestSchema = z
  .object({
    ...ProjectSessionFields,
    name: ProjectDisplayNameSchema,
    expectedName: ExpectedProjectNameSchema,
  })
  .strict();
export type RenameProjectRequest = z.infer<typeof RenameProjectRequestSchema>;

export const RenameInactiveProjectRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    workspaceDir: z.string().min(1).max(1024),
    name: ProjectDisplayNameSchema,
    expectedName: ExpectedProjectNameSchema,
  })
  .strict();
export type RenameInactiveProjectRequest = z.infer<typeof RenameInactiveProjectRequestSchema>;

export interface RenameInactiveProjectResult {
  projectId: string;
  workspaceDir: string;
  name: string;
  updatedAt: string;
}

export const GetProjectStorageStatsRequestSchema = z
  .object({
    ...ProjectSessionFields,
    keepRecentArtifacts: z.number().int().min(1).max(100).default(10),
  })
  .strict();
export type GetProjectStorageStatsRequest = z.input<typeof GetProjectStorageStatsRequestSchema>;

export const PruneProjectCacheRequestSchema = z
  .object({
    ...ProjectSessionFields,
    keepRecentArtifacts: z.number().int().min(1).max(100).default(10),
    minAgeMs: z.number().int().min(0).max(30 * 24 * 60 * 60 * 1000).default(0),
  })
  .strict();
export type PruneProjectCacheRequest = z.input<typeof PruneProjectCacheRequestSchema>;

export const OpenProjectRequestSchema = z
  .object({
    projectDir: z.string().min(1).max(1024),
    autoBootstrapV1: z.boolean().default(false),
  })
  .strict();
export type OpenProjectRequest = z.infer<typeof OpenProjectRequestSchema>;

export const EnsureV1BootstrappedRequestSchema = z
  .object({
    ...ProjectSessionFields,
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type EnsureV1BootstrappedRequest = z.infer<typeof EnsureV1BootstrappedRequestSchema>;

export const StartPreviewRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive().optional(),
    frameAncestorsOrigin: z.string().min(1).max(256),
    seed: z.number().int().optional(),
    sceneId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type StartPreviewRequest = z.infer<typeof StartPreviewRequestSchema>;

export const StartDraftPreviewRequestSchema = z
  .object({
    ...ProjectSessionFields,
    projectSessionId: z.string().uuid(),
    expectedBaseRevision: z.number().int().nonnegative().optional(),
    expectedBaseCasVersion: z.number().int().nonnegative().optional(),
    candidateId: z.string().uuid().optional(),
    deferActivation: z.boolean().optional(),
    frameAncestorsOrigin: z.string().min(1).max(256),
    seed: z.number().int().refine(Number.isSafeInteger).optional(),
    sceneId: z.string().min(1).max(128).optional(),
    edits: z
      .array(
        z
          .object({
            path: z.string().trim().min(1).max(512),
            content: z.string().max(512 * 1024),
          })
          .strict(),
      )
      .max(24)
      .optional(),
    tuningPatch: z.record(z.string().min(1).max(80), TuningValueSchema).optional(),
  })
  .strict();
export type StartDraftPreviewRequest = z.infer<typeof StartDraftPreviewRequestSchema>;

export const SettleDraftPreviewRequestSchema = z.object({
  ...ProjectSessionFields,
  projectSessionId: z.string().uuid(),
  draftGeneration: z.number().int().positive(),
  accept: z.boolean(),
}).strict();
export type SettleDraftPreviewRequest = z.infer<typeof SettleDraftPreviewRequestSchema>;

export const StopDraftPreviewRequestSchema = z
  .object({
    ...ProjectSessionFields,
    projectSessionId: z.string().uuid(),
  })
  .strict();
export type StopDraftPreviewRequest = z.infer<typeof StopDraftPreviewRequestSchema>;

export const SubmitTuningSaveRequestSchema = z
  .object({
    ...ProjectSessionFields,
    expectedRevision: SafeNonNegativeIntSchema,
    expectedCasVersion: SafeNonNegativeIntSchema,
    tuningPatch: z
      .record(z.string().min(1).max(80), TuningValueSchema)
      .refine((v) => Object.keys(v).length > 0, "tuningPatch must be non-empty"),
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type SubmitTuningSaveRequest = z.infer<typeof SubmitTuningSaveRequestSchema>;

export const SubmitRollbackRequestSchema = z
  .object({
    ...ProjectSessionFields,
    targetRevision: z.number().int().positive(),
    expectedRevision: z.number().int().positive(),
    expectedCasVersion: SafeNonNegativeIntSchema,
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type SubmitRollbackRequest = z.infer<typeof SubmitRollbackRequestSchema>;

const ImportLocalAssetFields = z
  .object({
    ...ProjectSessionFields,
    slotId: z.string().min(1).max(128),
    expectedRevision: z.number().int().positive(),
    expectedCasVersion: SafeNonNegativeIntSchema,
    promoteToRevision: z.boolean().optional(),
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export const ImportLocalAssetRequestSchema = z.union([
  ImportLocalAssetFields.extend({ sourceFilePath: z.string().min(1).max(1024) }),
  ImportLocalAssetFields.extend({ referenceImageDataUrl: z.string().min(16).max(24 * 1024 * 1024) }),
]);
export type ImportLocalAssetRequest = z.infer<typeof ImportLocalAssetRequestSchema>;

export const AdoptVerifiedAssetToSessionRequestSchema = z
  .object({
    ...ProjectSessionFields,
    slotId: z.string().trim().min(1).max(128),
    entityId: z.string().trim().min(1).max(128).optional(),
    sourceFilePath: z.string().trim().min(1).max(1024).optional(),
    mediaJobId: z.string().trim().min(1).max(160).optional(),
    candidateId: z.string().trim().min(1).max(160).optional(),
    adoptedPath: z.string().trim().min(1).max(512).optional(),
    operationId: z.string().trim().min(1).max(160).optional(),
    expectedDocumentRevision: SafeNonNegativeIntSchema.optional(),
    projectSessionEpoch: SafeNonNegativeIntSchema.optional(),
    applyPolicy: z.enum(["live", "next_restart"]).optional(),
    source: z.enum(["chat", "slider", "stage_direct", "inspector", "undo_redo"]).optional(),
    label: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine(
    (req) =>
      [req.sourceFilePath, req.mediaJobId, req.candidateId].filter((value) => value !== undefined)
        .length === 1,
    "adoptVerifiedAssetToSession requires exactly one of sourceFilePath, mediaJobId, or candidateId",
  );
export type AdoptVerifiedAssetToSessionRequest = z.infer<
  typeof AdoptVerifiedAssetToSessionRequestSchema
>;

export const CancelActiveTurnRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    projectSessionId: z.string().uuid().optional(),
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type CancelActiveTurnRequest = z.infer<typeof CancelActiveTurnRequestSchema>;

export const GetRevisionEvidenceRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive(),
  })
  .strict();
export type GetRevisionEvidenceRequest = z.infer<typeof GetRevisionEvidenceRequestSchema>;

export const GetRevisionSummaryRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive(),
    compareToRevision: z.number().int().positive().optional(),
    includeFileDiff: z.boolean().optional(),
  })
  .strict();
export type GetRevisionSummaryRequest = z.infer<typeof GetRevisionSummaryRequestSchema>;

export const GetChatHistoryRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().nonnegative().optional(),
  })
  .strict();
export type GetChatHistoryRequest = z.infer<typeof GetChatHistoryRequestSchema>;

export const ExportRevisionZipRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive(),
    outZipPath: z.string().min(1).max(1024),
  })
  .strict();
export type ExportRevisionZipRequest = z.infer<typeof ExportRevisionZipRequestSchema>;

export const ExportSingleFileHtmlRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive(),
    outHtmlPath: z.string().min(1).max(1024),
    playableAdMode: PlayableAdModeSchema.optional(),
    ctaUrl: z.string().trim().max(512).optional(),
  })
  .strict();
export type ExportSingleFileHtmlRequest = z.infer<typeof ExportSingleFileHtmlRequestSchema>;

export { DEPLOY_CREDENTIAL_PROVIDER_IDS };
export type DeployCredentialProviderId = (typeof DEPLOY_CREDENTIAL_PROVIDER_IDS)[number];

const AiCredentialProviderIdSchema = z.string().trim().min(1).max(64)
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i, "Invalid providerId")
  .refine((id) => !isDeployCredentialId(id), "Deployment credentials are reserved");

export const SetDeploySecretRequestSchema = z.discriminatedUnion("providerId", [
  z.object({
    providerId: z.literal("cloudflare-pages"),
    secret: z.string().trim().min(1).max(4096),
  }).strict(),
  z.object({
    providerId: z.literal("github-pages"),
    secret: z.string().trim().min(1).max(4096),
  }).strict(),
  z.object({
    providerId: z.literal("s3-r2"),
    endpoint: z.string().trim().min(1).max(2048),
    accessKeyId: z.string().trim().min(1).max(256),
    secret: z.string().trim().min(1).max(4096),
  }).strict(),
]);
export const DeleteDeploySecretRequestSchema = z.object({
  providerId: z.enum(DEPLOY_CREDENTIAL_PROVIDER_IDS),
}).strict();

export const SetProviderSecretRequestSchema = z
  .object({
    providerId: AiCredentialProviderIdSchema,
    secret: z.string().min(1).max(4096),
  })
  .strict();
export type SetProviderSecretRequest = z.infer<typeof SetProviderSecretRequestSchema>;

export const DeleteProviderSecretRequestSchema = z
  .object({
    providerId: AiCredentialProviderIdSchema,
  })
  .strict();
export type DeleteProviderSecretRequest = z.infer<typeof DeleteProviderSecretRequestSchema>;

export const ResumeFailureContextSchema = z
  .object({
    stage: z.enum(["validation", "build", "playtest"]).optional(),
    summary: z.string().trim().min(1).max(2000),
    details: z.array(z.string().max(1000)).max(24).default([]),
    screenshotDataUrls: z.array(z.string().max(4 * 1024 * 1024)).max(4).optional(),
  })
  .strict();
export type ResumeFailureContext = z.infer<typeof ResumeFailureContextSchema>;

export const SubmitAgentTurnRequestSchema = z
  .object({
    ...ProjectSessionFields,
    prompt: z.string().trim().min(1),
    originalPrompt: z.string().trim().min(1).optional(),
    expectedRevision: z.number().int().nonnegative(),
    expectedCasVersion: SafeNonNegativeIntSchema,
    selectedObject: StableObjectRefSchema.optional(),
    stageScreenshotDataUrl: z.string().max(14 * 1024 * 1024).optional(),
    userAttachments: z.array(UserPromptImageAttachmentSchema).max(4).optional(),
    resumeFromCandidateSourceRev: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
    resumeCandidateBaseline: FailedCandidateBaselineSchema.optional(),
    resumeFailureContext: ResumeFailureContextSchema.optional(),
    authorizedRuleChangeIds: z.array(z.string().min(1).max(128)).max(32).optional(),
    maxAiRepairRounds: z.number().int().min(0).max(2).optional(),
    approvedPlanId: z.string().min(1).max(128).optional(),
    expectedBaseSourceRev: z.string().min(1).max(128).optional(),
    effortMode: TurnEffortModeSchema.optional(),
    verificationTrack: TurnVerificationTrackSchema.optional(),
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type SubmitAgentTurnRequest = z.infer<typeof SubmitAgentTurnRequestSchema>;

export const RunFullShipVerificationRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive().optional(),
    skipIfAlreadyVerified: z.boolean().optional(),
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type RunFullShipVerificationRequest = z.infer<typeof RunFullShipVerificationRequestSchema>;

export interface RunFullShipVerificationRpcResult {
  ok: boolean;
  promotable: boolean;
  revision: number;
  revisionRecord: RevisionRecord;
  verificationLevel: PlaytestEvidence["verificationLevel"];
  verificationTrack: ResolvedVerificationTrack;
  needsFullShipCheck: boolean;
  alreadyFullVerified?: boolean;
  durationMs: number;
  reasons: string[];
  evidenceId: string;
  failedDiagnosis?: FullShipVerificationResult["failedDiagnosis"];
  snapshot?: unknown;
}

export const GetShareSummaryRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive().optional(),
    deployedUrl: z.string().trim().min(1).max(2048).optional(),
  })
  .strict();
export type GetShareSummaryRequest = z.infer<typeof GetShareSummaryRequestSchema>;

export interface StudioShareSummaryResult extends ShareOptionsSummary {
  readiness: RevisionShareReadiness & {
    status: ShareVerificationStatus;
  };
  options: {
    configuredProviders: string[];
    oneClickCloudReady: boolean;
    primary: Array<PrimaryShareOption & { labelZh: string }>;
  };
}

export const SetEnginePluginEnabledRequestSchema = z
  .object({
    pluginId: z.string().trim().min(1).max(64),
    enabled: z.boolean(),
  })
  .strict();
export type SetEnginePluginEnabledRequest = z.infer<typeof SetEnginePluginEnabledRequestSchema>;

export interface EnginePluginsResponse {
  plugins: EnginePluginStatus[];
  enabledPlugins: string[];
}

export const SubmitPlanTurnRequestSchema = z
  .object({
    ...ProjectSessionFields,
    prompt: z.string().trim().min(1),
    expectedRevision: z.number().int().nonnegative(),
    expectedCasVersion: SafeNonNegativeIntSchema,
    selectedObject: StableObjectRefSchema.optional(),
    stageScreenshotDataUrl: z.string().max(14 * 1024 * 1024).optional(),
    userAttachments: z.array(UserPromptImageAttachmentSchema).max(4).optional(),
    questionnaireAnswers: z
      .record(z.string().min(1).max(64), z.union([z.string().max(500), z.array(z.string().max(500)).max(8)]))
      .optional(),
    questionnaireQuestions: z.record(z.string().min(1).max(64), z.string().min(1).max(240)).optional(),
    effortMode: TurnEffortModeSchema.optional(),
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type SubmitPlanTurnRequest = z.infer<typeof SubmitPlanTurnRequestSchema>;

const AssetGenerationSlotFields = {
  ...ProjectSessionFields,
  slotId: z.string().min(1).max(128),
  expectedRevision: z.number().int().positive(),
  expectedCasVersion: SafeNonNegativeIntSchema,
  turnToken: z.string().min(1).max(128).optional(),
};

export const GenerateAndAdoptAssetRequestSchema = z.union([
  z.object({
    ...AssetGenerationSlotFields,
    // Limit the creator's base prompt in code points. The sealed Bible is appended after RPC validation.
    prompt: z.string().trim().min(1).refine(
      (prompt) => prompt.length <= 8000 && [...prompt].length <= 4000 && !/[\uD800-\uDFFF]/u.test(prompt),
      "Image prompt must contain at most 4,000 Unicode characters",
    ),
    providerId: z.string().trim().min(1).max(64).optional(),
    modelId: z.string().trim().min(1).max(160).optional(),
    useCurrentSlotAsReference: z.boolean().default(false),
    referenceImageBase64: z.string().max(16 * 1024 * 1024).optional(),
    idempotencyKey: z.string().min(1).max(128).optional(),
    previewOnly: z.literal(true).optional(),
    promoteToRevision: z.boolean().optional(),
  }).strict(),
  z.object({
    ...AssetGenerationSlotFields,
    previewCandidateId: z.string().uuid(),
    promoteToRevision: z.boolean().optional(),
  }).strict(),
]);
export type GenerateAndAdoptAssetRequest = z.infer<typeof GenerateAndAdoptAssetRequestSchema>;

export { ProduceUiSkinRequestSchema, UiSkinInsetsSchema, type ProduceUiSkinRequest } from "@pressmake/protocol";

export const AdoptInlineGeneratedImageRequestSchema = z
  .object({
    ...ProjectSessionFields,
    slotId: z.string().min(1).max(128),
    dataBase64: z.string().min(16).max(24 * 1024 * 1024),
    prompt: z.string().max(4000).optional(),
    expectedRevision: z.number().int().positive(),
    expectedCasVersion: SafeNonNegativeIntSchema,
    promoteToRevision: z.boolean().optional(),
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type AdoptInlineGeneratedImageRequest = z.infer<typeof AdoptInlineGeneratedImageRequestSchema>;

export const UpdateLockedRulesRequestSchema = z
  .object({
    ...ProjectSessionFields,
    lockedRules: z.array(LockedRuleSchema).max(32),
    customInstructions: z.string().max(4000).optional(),
    expectedRevision: z.number().int().nonnegative(),
    expectedCasVersion: SafeNonNegativeIntSchema,
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type UpdateLockedRulesRequest = z.infer<typeof UpdateLockedRulesRequestSchema>;

// M4.1: Built-in Code Explorer & Verified Manual File Edit
const WorkspaceMediaOperationRefSchema = z.object({
  kind: z.enum(["model3d", "sfx", "music"]),
  operationId: MediaOperationIdSchema,
}).strict();
export type WorkspaceMediaOperationRef = z.infer<typeof WorkspaceMediaOperationRefSchema>;

export const ListWorkspaceFilesRequestSchema = z
  .object({
    ...ProjectSessionFields,
    mediaOperations: z.array(WorkspaceMediaOperationRefSchema).max(12).optional(),
  })
  .strict();
export type ListWorkspaceFilesRequest = z.infer<typeof ListWorkspaceFilesRequestSchema>;

export const ReadWorkspaceFileRequestSchema = z
  .object({
    ...ProjectSessionFields,
    relPath: z.string().trim().min(1).max(512),
  })
  .strict();
export type ReadWorkspaceFileRequest = z.infer<typeof ReadWorkspaceFileRequestSchema>;

export const ReadWorkspaceMediaAssetRequestSchema = z
  .object({
    ...ProjectSessionFields,
    relPath: z.string().trim().min(1).max(512),
    allowLargeGlb: z.boolean().optional(),
    metadataOnly: z.boolean().optional(),
    turnToken: z.string().min(1).max(128).optional(),
    mediaRef: LiveGrowthMediaRefSchema.optional(),
  })
  .strict();
export type ReadWorkspaceMediaAssetRequest = z.infer<typeof ReadWorkspaceMediaAssetRequestSchema>;

export const MAX_MANUAL_EDIT_BYTES = 1024 * 1024;
export const MAX_MANUAL_EDIT_FILES = 64;
export const MAX_MANUAL_EDIT_TOTAL_BYTES = 16 * 1024 * 1024;

export const SubmitManualFileEditRequestSchema = z
  .object({
    ...ProjectSessionFields,
    expectedRevision: z.number().int().nonnegative(),
    expectedCasVersion: SafeNonNegativeIntSchema,
    edits: z
      .array(
        z
          .object({
            path: z.string().trim().min(1).max(512),
            content: z.string().max(MAX_MANUAL_EDIT_BYTES)
              .refine((content) => Buffer.byteLength(content, "utf8") <= MAX_MANUAL_EDIT_BYTES,
                "Manual edit exceeds the 1 MiB UTF-8 byte limit")
              .refine((content) => !/[\u0000\uD800-\uDFFF]/u.test(content),
                "Manual edit must be UTF-8 text without NUL characters"),
            expectedSha256Hex: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_MANUAL_EDIT_FILES)
      .refine(
        (edits) =>
          edits.reduce((total, edit) => total + Buffer.byteLength(edit.content, "utf8"), 0) <=
          MAX_MANUAL_EDIT_TOTAL_BYTES,
        "Manual edit batch exceeds the 16 MiB total UTF-8 byte limit",
      ),
    summary: z.string().trim().min(1).max(200).optional(),
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type SubmitManualFileEditRequest = z.infer<typeof SubmitManualFileEditRequestSchema>;

// M4.2: Standalone Clean Source ZIP Export & Project Duplication
export const ExportSourceZipRequestSchema = z
  .object({
    ...ProjectSessionFields,
    // Zero selects the project baseline before its first verified revision.
    revision: SafeNonNegativeIntSchema.optional(),
    expectedCasVersion: SafeNonNegativeIntSchema.optional(),
    outZipPath: z.string().min(1).max(1024),
  })
  .strict();
export type ExportSourceZipRequest = z.infer<typeof ExportSourceZipRequestSchema>;

export const DuplicateProjectRequestSchema = z
  .object({
    sourceWorkspaceDir: z.string().min(1).max(1024),
    targetDir: z.string().min(1).max(1024),
    newName: z.string().trim().min(1).max(80),
  })
  .strict();
export type DuplicateProjectRequest = z.infer<typeof DuplicateProjectRequestSchema>;

// M5: Provider-agnostic speech/TTS asset synthesis, LAN QR preview, and chat session compact/reset
export const GenerateTtsAssetRequestSchema = z
  .object({
    ...ProjectSessionFields,
    ...TtsGenerationRequestSchema.shape,
    previewCandidateId: TtsPreviewCandidateIdSchema.optional(),
    slotId: z.string().trim().min(1).max(128).optional(),
    outputPath: z.string().trim().min(1).max(256).optional(),
    adoptIntoProject: z.boolean().default(true),
    expectedRevision: z.number().int().nonnegative().optional(),
    expectedCasVersion: SafeNonNegativeIntSchema.optional(),
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type GenerateTtsAssetRequest = z.infer<typeof GenerateTtsAssetRequestSchema>;

export const StartLanPreviewRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive().optional(),
    seed: z.number().int().optional(),
    sceneId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type StartLanPreviewRequest = z.infer<typeof StartLanPreviewRequestSchema>;

export const ResetChatSessionRequestSchema = z
  .object({
    ...ProjectSessionFields,
  })
  .strict();
export type ResetChatSessionRequest = z.infer<typeof ResetChatSessionRequestSchema>;

export const CompactChatSessionRequestSchema = z
  .object({
    ...ProjectSessionFields,
    customInstructions: z.string().trim().max(1000).optional(),
  })
  .strict();
export type CompactChatSessionRequest = z.infer<typeof CompactChatSessionRequestSchema>;

export interface LanPreviewSessionInfo {
  active: boolean;
  url: string;
  allUrls: string[];
  hostIp: string;
  port: number;
  revision: number | null;
  artifactDigestLabel: string;
  seed: number;
  sceneId: string;
  qrSvg: string;
  qrSvgByUrl?: Record<string, string>;
  expiresAt?: string;
}

export interface CompactChatSessionResult {
  ok: boolean;
  adapterKind: string;
  beforeEntries: number;
  afterEntries: number;
  summary: string;
  estimatedTokensBefore?: number;
  estimatedTokensAfter?: number;
}

// M7: All-in-One Asset Workshop (Sprite Post-Processing, Pixel-Art QA & Procedural Audio)
export const ProcessWorkspaceImageRequestSchema = z
  .object({
    ...ProjectSessionFields,
    op: z.enum(["bg_remove", "trim", "crop", "resize", "grid_split", "fix_pixel_art"]),
    inputPath: z.string().trim().min(1).max(256),
    outputPath: z.string().trim().min(1).max(256).optional(),
    outputDir: z.string().trim().min(1).max(256).optional(),
    prefix: z.string().trim().min(1).max(64).optional(),
    tolerance: z.number().finite().min(0).max(255).optional(),
    keyColorHex: z.string().trim().regex(/^#?[0-9a-f]{6}$/i).optional(),
    feather: z.number().finite().min(0).max(64).optional(),
    padding: z.number().int().min(0).max(64).optional(),
    x: z.number().int().min(0).max(8192).optional(),
    y: z.number().int().min(0).max(8192).optional(),
    width: z.number().int().min(1).max(4096).optional(),
    height: z.number().int().min(1).max(4096).optional(),
    interpolation: z.enum(["nearest", "bilinear"]).optional(),
    cols: z.number().int().min(1).max(32).optional(),
    rows: z.number().int().min(1).max(32).optional(),
    skipEmpty: z.boolean().optional(),
    emitAtlasJson: z.boolean().optional(),
    atlasPath: z.string().trim().min(1).max(256).optional(),
    targetWidth: z.number().int().min(1).max(MAX_PIXEL_ART_TARGET_DIMENSION).optional(),
    targetHeight: z.number().int().min(1).max(MAX_PIXEL_ART_TARGET_DIMENSION).optional(),
    mergeDistance: z.number().finite().min(0).max(64).optional(),
    preserveScale: z.boolean().optional(),
    expectedRevision: z.number().int().nonnegative(),
    expectedCasVersion: SafeNonNegativeIntSchema,
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type ProcessWorkspaceImageRequest = z.infer<typeof ProcessWorkspaceImageRequestSchema>;

export const CheckWorkspacePixelArtRequestSchema = z
  .object({
    ...ProjectSessionFields,
    relPath: z.string().trim().min(1).max(256),
    expectedWidth: z.number().int().min(1).max(4096).optional(),
    expectedHeight: z.number().int().min(1).max(4096).optional(),
    maxColors: z.number().int().min(1).max(256).optional(),
    outlineHex: z.string().trim().regex(/^#?[0-9a-f]{6}$/i).optional(),
    baselineRow: z.number().int().min(0).max(4095).optional(),
  })
  .strict();
export type CheckWorkspacePixelArtRequest = z.infer<typeof CheckWorkspacePixelArtRequestSchema>;

export const SynthesizeProceduralAudioRequestSchema = z
  .object({
    ...ProjectSessionFields,
    preset: AudioPresetIdSchema,
    durationSec: z.number().finite().min(0.05).max(8).optional(),
    frequencyHz: z.number().finite().min(60).max(4000).optional(),
    volume: z.number().finite().min(0.05).max(1).optional(),
    seed: z.number().int().min(0).max(1_000_000).optional(),
    slotId: z.string().trim().min(1).max(128).optional(),
    outputPath: z.string().trim().min(1).max(256).optional(),
    adoptIntoProject: z.boolean().default(false),
    expectedRevision: z.number().int().nonnegative().optional(),
    expectedCasVersion: SafeNonNegativeIntSchema.optional(),
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((req, ctx) => {
    if (!req.adoptIntoProject) return;
    for (const field of ["expectedRevision", "expectedCasVersion"] as const) {
      if (req[field] === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: `${field} is required for audio adoption` });
      }
    }
  });
export type SynthesizeProceduralAudioRequest = z.input<typeof SynthesizeProceduralAudioRequestSchema>;

// M10: $skill Studio & Art Style Bible
export const ListProjectSkillsRequestSchema = z
  .object({
    ...ProjectSessionFields,
  })
  .strict();
export type ListProjectSkillsRequest = z.infer<typeof ListProjectSkillsRequestSchema>;

export const SaveProjectSkillRequestSchema = z
  .object({
    ...ProjectSessionFields,
    slug: z.string().trim().toLowerCase().regex(SKILL_SLUG_PATTERN, "Use 2-48 lowercase letters, digits, or hyphens with at least one letter"),
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(400).default(""),
    body: z.string().trim().min(1).max(MAX_SKILL_FILE_BYTES).refine(
      (body) => Buffer.byteLength(body, "utf8") <= MAX_SKILL_FILE_BYTES,
      `Skill content exceeds ${MAX_SKILL_FILE_BYTES} UTF-8 bytes`,
    ),
    expectedSha256Hex: z.string().toLowerCase().refine(isValidSha256Hex).nullable().optional(),
  })
  .strict();
export type SaveProjectSkillRequest = z.input<typeof SaveProjectSkillRequestSchema>;

export const DeleteProjectSkillRequestSchema = z
  .object({
    ...ProjectSessionFields,
    slug: z.string().trim().toLowerCase().regex(SKILL_SLUG_PATTERN, "Invalid skill slug"),
  })
  .strict();
export type DeleteProjectSkillRequest = z.infer<typeof DeleteProjectSkillRequestSchema>;

export const UpdateArtDirectionRequestSchema = z
  .object({
    ...ProjectSessionFields,
    artDirection: ArtDirectionSchema.nullable(),
    expectedRevision: z.number().int().nonnegative(),
    expectedCasVersion: SafeNonNegativeIntSchema,
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict();
export type UpdateArtDirectionRequest = z.infer<typeof UpdateArtDirectionRequestSchema>;

// M11: Procedural Low-Poly 3D (.glb) Prop Workshop
const HEX_COLOR_PATTERN = /^#?[0-9a-fA-F]{6}$/;

export const GenerateProcedural3DPropRequestSchema = z
  .object({
    ...ProjectSessionFields,
    preset: Prop3DPresetIdSchema,
    primaryHex: z.string().trim().regex(HEX_COLOR_PATTERN, "primaryHex must be a 6-digit hex color").optional(),
    accentHex: z.string().trim().regex(HEX_COLOR_PATTERN, "accentHex must be a 6-digit hex color").optional(),
    scale: z.number().finite().min(0.2).max(10).optional(),
    seed: z.number().int().min(0).max(1_000_000).optional(),
    slotId: z.string().trim().min(1).max(128).optional(),
    outputPath: z.string().trim().min(1).max(256).optional(),
    adoptIntoProject: z.boolean().default(false),
    expectedRevision: z.number().int().nonnegative().optional(),
    expectedCasVersion: SafeNonNegativeIntSchema.optional(),
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((req, ctx) => {
    if (!req.adoptIntoProject) return;
    for (const field of ["expectedRevision", "expectedCasVersion"] as const) {
      if (req[field] === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: `${field} is required for 3D prop adoption` });
      }
    }
  });
export type GenerateProcedural3DPropRequest = z.input<typeof GenerateProcedural3DPropRequestSchema>;

// Item 137: Pure-TS 2D Image -> 3D Inflated GLB Prop Workshop
export const InflateImageTo3DRequestSchema = z
  .object({
    ...ProjectSessionFields,
    inputPath: z.string().trim().min(1).max(512),
    ...InflateImageTo3DFieldsShape,
    slotId: z.string().trim().min(1).max(128).optional(),
    label: z.string().trim().min(1).max(160).optional(),
    outputPath: z.string().trim().min(1).max(512).optional(),
    updateManifest: z.boolean().default(true),
    adoptIntoProject: z.boolean().default(false),
    expectedRevision: z.number().int().nonnegative().optional(),
    expectedCasVersion: SafeNonNegativeIntSchema.optional(),
    turnToken: z.string().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((req, ctx) => {
    if (req.widthMeters !== undefined && req.heightMeters !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["widthMeters"],
        message: "Specify at most one of widthMeters or heightMeters",
      });
    }
    if (req.thicknessMeters !== undefined && req.relativeThickness !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["thicknessMeters"],
        message: "Specify at most one of thicknessMeters or relativeThickness",
      });
    }
    if (!req.adoptIntoProject) return;
    for (const field of ["expectedRevision", "expectedCasVersion"] as const) {
      if (req[field] === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `${field} is required for inflated 3D prop adoption`,
        });
      }
    }
  });
export type InflateImageTo3DRequest = z.input<typeof InflateImageTo3DRequestSchema>;


const VerifiedAssetWriteFields = {
  ...ProjectSessionFields,
  projectSessionId: z.string().uuid(),
  expectedRevision: SafeNonNegativeIntSchema,
  expectedCasVersion: SafeNonNegativeIntSchema,
  turnToken: z.string().min(1).max(128),
};

export const ConvertBlendToGlbRequestSchema = z.object({
  ...VerifiedAssetWriteFields,
  inputRelPath: z.string().trim().min(1).max(256),
  outputRelPath: z.string().trim().min(1).max(256),
  timeoutMs: z.number().int().min(5_000).max(300_000).optional(),
}).strict();
export type ConvertBlendToGlbRequest = z.input<typeof ConvertBlendToGlbRequestSchema>;

export const UseAssetFromLibraryRequestSchema = z.object({
  ...VerifiedAssetWriteFields,
  assetId: z.string().trim().min(1).max(512).regex(/^lib\d+:/),
  targetPath: z.string().trim().min(1).max(256),
  writeCredits: z.literal(true).optional(),
}).strict();
export type UseAssetFromLibraryRequest = z.input<typeof UseAssetFromLibraryRequestSchema>;

export const SearchAmbientCgPbrRequestSchema = SearchPbrMaterialsInputSchema;
export type SearchAmbientCgPbrRequest = z.input<typeof SearchAmbientCgPbrRequestSchema>;

export const FetchAmbientCgPbrRequestSchema = z
  .object({
    ...VerifiedAssetWriteFields,
    assetId: AmbientCgAssetIdSchema,
    resolution: AmbientCgResolutionSchema.optional(),
    format: AmbientCgFormatSchema.optional(),
    outputDir: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .superRefine((val, ctx) => {
        try {
          assertSafeAmbientCgOutputDir(val);
        } catch (err) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: err instanceof Error ? err.message : "Invalid outputDir under assets/",
          });
        }
      })
      .optional(),
    updateManifest: z.boolean().optional(),
    writeCredits: z.boolean().optional(),
    slotPrefix: z
      .string()
      .trim()
      .regex(AMBIENTCG_SLOT_PREFIX_RE, "slotPrefix must be 1..64 alphanumeric/underscore/hyphen characters")
      .optional(),
  })
  .strict();
export type FetchAmbientCgPbrRequest = z.input<typeof FetchAmbientCgPbrRequestSchema>;

// Wave 4: Multi-Target Export Factory, Godot Desktop Export, Cloud Publish Bridge & Declarative Plugins
export const ExportTargetIdSchema = z.enum([
  "mraid",
  "applovin",
  "unity-ads",
  "google-ads",
  "meta",
  "tiktok-pangle",
  "mintegral",
  "moloco",
  "liftoff",
  "itch-zip",
  "wechat-minigame",
  "douyin-minigame",
  "telegram-miniapp",
  "discord-activity",
  "desktop-launcher-zip",
]);

export const ExportTargetPackageRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive(),
    targetId: ExportTargetIdSchema,
    outPath: z.string().min(1).max(1024),
    title: z.string().trim().max(120).optional(),
    ctaUrl: z.string().trim().max(512).optional(),
    orientation: z.enum(["portrait", "landscape"]).optional(),
    languages: z.array(z.string().trim().min(2).max(16)).max(16).optional(),
    appId: z.string().trim().max(128).optional(),
    portHint: z.number().int().min(1024).max(65535).optional(),
  })
  .strict();
export type ExportTargetPackageRequest = z.infer<typeof ExportTargetPackageRequestSchema>;

export interface ExportTargetPackageResult {
  targetId: ExportTargetId;
  format: ExportTargetFormat;
  outPath: string;
  bytes: number;
  gzipBytes: number;
  sha256Hex: string;
  files: string[];
  checks: ExportComplianceCheck[];
  compliant: boolean;
}

export const GodotDesktopPlatformSchema = z.enum(["macOS", "Windows Desktop", "Linux"]);
export const GodotDesktopArchSchema = z.enum(["x86_64", "arm64", "universal", "x86_32"]);

export const CheckGodotDesktopTemplatesRequestSchema = z
  .object({
    platform: GodotDesktopPlatformSchema,
    arch: GodotDesktopArchSchema.optional(),
  })
  .strict();
export type CheckGodotDesktopTemplatesRequest = z.infer<typeof CheckGodotDesktopTemplatesRequestSchema>;

export const ExportGodotDesktopRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive(),
    platform: GodotDesktopPlatformSchema,
    arch: GodotDesktopArchSchema.optional(),
    outPath: z.string().min(1).max(1024),
    appName: z.string().trim().min(1).max(120).optional(),
    bundleIdentifier: z.string().trim().min(1).max(120).optional(),
  })
  .strict();
export type ExportGodotDesktopRequest = z.infer<typeof ExportGodotDesktopRequestSchema>;

export interface ExportGodotDesktopRpcResult {
  platform: z.infer<typeof GodotDesktopPlatformSchema>;
  arch: z.infer<typeof GodotDesktopArchSchema>;
  outPath: string;
  outDir?: string;
  entryFile: string;
  bytes: number;
  sha256Hex: string;
  durationMs: number;
  builtFromSourceRev: string;
  godotVersion: string;
}

export const MAX_SEALED_ARTIFACT_ENTRY_FILES = 1024;
export const MAX_SEALED_ARTIFACT_ENTRY_TOTAL_BYTES = 100 * 1024 * 1024;

export const ReadSealedArtifactEntriesRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive(),
    publication: z.enum(["public", "preview"]).optional(),
  })
  .strict();
export type ReadSealedArtifactEntriesRequest = z.infer<typeof ReadSealedArtifactEntriesRequestSchema>;

export interface SealedArtifactEntryPayload {
  relPath: string;
  bytesBase64: string;
}

export interface ReadSealedArtifactEntriesResult {
  revision: number;
  engineId: EngineId;
  projectName: string;
  sourceRev: string;
  entry: string;
  artifactDigestHex: string;
  artifactDigestLabel: string;
  totalBytes: number;
  files: SealedArtifactEntryPayload[];
}

export const PrepareSealedArtifactForCloudPublishRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive(),
    publication: z.enum(["public", "preview"]).default("public"),
  })
  .strict();
export type PrepareSealedArtifactForCloudPublishRequest = z.input<
  typeof PrepareSealedArtifactForCloudPublishRequestSchema
>;

export interface PrepareSealedArtifactForCloudPublishResult {
  readonly revision: number;
  readonly projectId: string;
  readonly projectName: string;
  readonly workspaceDir: string;
  readonly engineId: CloudSupportedEngineId;
  readonly servingProfile: CloudSupportedServingProfile;
  readonly sourceRev: string;
  readonly entry: string;
  readonly artifactDigestHex: string;
  readonly artifactDigestLabel: string;
  readonly filesDir: string;
  readonly totalBytes: number;
  readonly files: readonly CloudPublishManifestFile[];
  readonly coverImagePath?: string;
}

export const MarkRevisionPublishedRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive(),
    expectedDigestHex: z
      .string()
      .trim()
      .toLowerCase()
      .refine(isValidSha256Hex, "expectedDigestHex must be a valid 64-character SHA-256 hex digest")
      .optional(),
  })
  .strict();
export type MarkRevisionPublishedRequest = z.infer<typeof MarkRevisionPublishedRequestSchema>;

export const ListInstalledPluginsRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    projectSessionId: z.string().uuid().optional(),
    userPluginRoots: z.array(z.string().trim().min(1).max(1024)).max(16).optional(),
  })
  .strict()
  .optional();
export type ListInstalledPluginsRequest = z.infer<typeof ListInstalledPluginsRequestSchema>;

export const ResolveExternalWorkspaceChangesRequestSchema = z
  .object({
    ...ProjectSessionFields,
    expectedCasVersion: z.number().int().nonnegative(),
    mode: z.enum(["adopt", "restore"]),
    summary: z.string().trim().max(200).optional(),
    turnToken: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type ResolveExternalWorkspaceChangesRequest = z.infer<
  typeof ResolveExternalWorkspaceChangesRequestSchema
>;

export interface ResolveExternalWorkspaceChangesResult {
  ok: boolean;
  mode: "adopt" | "restore";
  unchanged?: boolean;
  backupDir?: string;
  revision?: number;
  turnResult?: TurnExecutionResult;
  snapshot: unknown;
}

// Phase 1: Unified CreatorSession EditCommand RPC contracts
const RuntimeProjectedEntityRpcSchema = z
  .object({
    objectId: z.string().trim().min(1).max(128),
    sceneId: z.string().trim().min(1).max(128).optional(),
    label: z.string().trim().min(1).max(160),
    kind: z.string().trim().min(1).max(64),
    parentId: z.string().trim().min(1).max(128).optional(),
    tuningKeys: z.array(z.string().trim().min(1).max(80)).max(64).optional(),
    assetSlotId: z.string().trim().min(1).max(128).nullable().optional(),
    editableProps: z.array(EditablePropSpecSchema).max(64).optional(),
    props: z.record(z.string().trim().min(1).max(80), EditPatchValueSchema).optional(),
    aliases: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  })
  .strict();

export const GetCreatorSessionStateRequestSchema = z
  .object({
    ...ProjectSessionFields,
    projectSessionEpoch: SafeNonNegativeIntSchema.optional(),
    syncEntities: z.array(RuntimeProjectedEntityRpcSchema).max(128).optional(),
  })
  .strict();
export type GetCreatorSessionStateRequest = z.input<typeof GetCreatorSessionStateRequestSchema>;

export const DispatchEditCommandRequestSchema = z
  .object({
    ...ProjectSessionFields,
    command: EditCommandSchema,
  })
  .strict();
export type DispatchEditCommandRequest = z.input<typeof DispatchEditCommandRequestSchema>;

export const AckStageRevisionRequestSchema = z
  .object({
    ...ProjectSessionFields,
    projectSessionEpoch: SafeNonNegativeIntSchema,
    appliedRevision: SafeNonNegativeIntSchema,
    ok: z.boolean(),
    operationId: z.string().trim().min(1).max(128).optional(),
    entityId: z.string().trim().min(1).max(128).optional(),
    appliedProps: z.record(z.string().trim().min(1).max(80), EditPatchValueSchema).optional(),
    applyPolicy: EditCommandApplyPolicySchema.optional(),
    error: z.string().min(1).max(400).optional(),
  })
  .strict();
export type AckStageRevisionRequest = z.input<typeof AckStageRevisionRequestSchema>;

export const UndoEditCommandRequestSchema = z
  .object({
    ...ProjectSessionFields,
    projectSessionEpoch: SafeNonNegativeIntSchema.optional(),
    discardDraftAtRevision: SafeNonNegativeIntSchema.optional(),
    expectedOperationId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type UndoEditCommandRequest = z.input<typeof UndoEditCommandRequestSchema>;

export const RedoEditCommandRequestSchema = z
  .object({
    ...ProjectSessionFields,
    projectSessionEpoch: SafeNonNegativeIntSchema.optional(),
  })
  .strict();
export type RedoEditCommandRequest = z.input<typeof RedoEditCommandRequestSchema>;

export const CreateCreatorCheckpointRequestSchema = z
  .object({
    ...ProjectSessionFields,
    projectSessionEpoch: SafeNonNegativeIntSchema.optional(),
    label: z.string().trim().min(1).max(200).optional(),
    promoteToRevision: z.boolean().optional(),
    expectedSlotPreview: z.object({
      revision: z.number().int().positive(),
      casVersion: SafeNonNegativeIntSchema,
      slotId: z.string().min(1).max(128),
      adoptedHash: z.string().regex(/^[a-f0-9]{64}$/),
      adoptedPath: z.string().min(1).max(1024),
    }).strict().optional(),
    turnToken: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type CreateCreatorCheckpointRequest = z.input<typeof CreateCreatorCheckpointRequestSchema>;

export const ResolveDeclaredNaturalLanguageEditRequestSchema = z
  .object({
    ...ProjectSessionFields,
    text: z.string().trim().min(1).max(1000),
    selectedEntityId: z.string().trim().min(1).max(128).nullable().optional(),
    operationId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type ResolveDeclaredNaturalLanguageEditRequest = z.input<
  typeof ResolveDeclaredNaturalLanguageEditRequestSchema
>;

// Phase 2/3 Workbench Thin UX RPC contracts
export const PlanFastFirstPlayableRequestSchema = z
  .object({
    prompt: z.string().trim().min(1).max(4000),
    engineId: z.enum(["phaser-2d", "three-3d", "godot-4"]).optional(),
    artDirectionHint: z.string().trim().max(400).optional(),
    preferredArtRecipeFamily: ArtRecipeFamilyIdSchema.optional(),
    projectName: z.string().trim().max(80).optional(),
  })
  .strict();
export type PlanFastFirstPlayableRequest = z.input<typeof PlanFastFirstPlayableRequestSchema>;

export interface ListArtRecipesResult {
  readonly defaultFamilyId: ArtRecipeFamilyId;
  readonly recipes: readonly ArtRecipe[];
}

export const ApplyArtRecipeRequestSchema = z
  .object({
    ...ProjectSessionFields,
    recipeId: ArtRecipeFamilyIdSchema,
    operationId: z.string().trim().min(1).max(128).optional(),
    projectSessionEpoch: SafeNonNegativeIntSchema.optional(),
    expectedDocumentRevision: SafeNonNegativeIntSchema.optional(),
  })
  .strict();
export type ApplyArtRecipeRequest = z.input<typeof ApplyArtRecipeRequestSchema>;

export interface ApplyArtRecipeResult extends DispatchEditCommandResponse {
  readonly recipe: ArtRecipe;
  readonly runtimeBinding: ProjectedRuntimeArtRecipeBinding;
  readonly entityId: "world-art-recipe";
}

export const FeelVariantParamsSchema = z
  .record(z.string().trim().min(1).max(80), z.union([z.number().finite(), z.boolean()]))
  .refine((v) => Object.keys(v).length > 0, "Variant parameter map must be non-empty");

export const RunFeelABReplayRequestSchema = z
  .object({
    ...ProjectSessionFields,
    bookmarkId: z.string().trim().min(1).max(128),
    variantA: FeelVariantParamsSchema,
    variantB: FeelVariantParamsSchema,
    seed: z.number().int().optional(),
    capabilityPack: z
      .enum(["action-driving", "tactile-object-studio", "rule-puzzle-mechanics"])
      .optional(),
  })
  .strict();
export type RunFeelABReplayRequest = z.input<typeof RunFeelABReplayRequestSchema>;

export interface FeelMetricComparison {
  readonly key: string;
  readonly labelZh: string;
  readonly unit: string;
  readonly valueA: number;
  readonly valueB: number;
  readonly delta: number;
  readonly betterDirection: "lower" | "higher" | "neutral";
}

export interface FeelABReplayResult {
  readonly projectId: string;
  readonly bookmarkId: string;
  readonly bookmarkLabel: string;
  readonly capabilityPack: "action-driving" | "tactile-object-studio" | "rule-puzzle-mechanics";
  readonly seed: number;
  readonly totalTicks: number;
  readonly wallClockMs: number;
  readonly deterministic: true;
  readonly variantA: Record<string, number | boolean>;
  readonly variantB: Record<string, number | boolean>;
  readonly metrics: readonly FeelMetricComparison[];
  readonly summaryZh: string;
}

export const GetQualificationReportRequestSchema = z
  .object({
    ...ProjectSessionFields,
    revision: z.number().int().positive().optional(),
  })
  .strict();
export type GetQualificationReportRequest = z.input<typeof GetQualificationReportRequestSchema>;

export const ListExportTargetsGroupedRequestSchema = z
  .object({
    engineId: z.enum(["phaser-2d", "three-3d", "godot-4"]).optional(),
  })
  .strict()
  .optional();
export type ListExportTargetsGroupedRequest = z.input<typeof ListExportTargetsGroupedRequestSchema>;

export interface ExportTargetsGroupedResult {
  readonly coreWeb: readonly CoreWebExportTarget[];
  readonly advancedExtensions: {
    readonly playableAds: readonly ExportTargetProfile[];
    readonly platformScaffolds: readonly ExportTargetProfile[];
    readonly desktopScaffolds: readonly ExportTargetProfile[];
    readonly all: readonly ExportTargetProfile[];
  };
  readonly defaultExpandedGroups: readonly ["core_web"];
  readonly defaultCollapsedGroups: readonly ["advanced_extensions"];
}

export const CreateStatefulShareBundleRequestSchema = z
  .object({
    ...ProjectSessionFields,
    channel: ShareDistributionChannelSchema,
    revision: z.number().int().positive().optional(),
    targetDeviceProfile: TargetDeviceProfileIdSchema.optional(),
  })
  .strict();
export type CreateStatefulShareBundleRequest = z.input<
  typeof CreateStatefulShareBundleRequestSchema
>;

export interface CreateStatefulShareBundleResult {
  readonly sharePayload: FixedVersionSharePayload;
  readonly existingFeedbacks: readonly StoredPlaytestShareFeedback[];
}

export const ImportShareFeedbackRequestSchema = z
  .object({
    ...ProjectSessionFields,
    feedback: z.union([
      PlaytestShareFeedbackSchema,
      z.string().trim().min(2).max(128 * 1024),
    ]),
  })
  .strict();
export type ImportShareFeedbackRequest = z.input<typeof ImportShareFeedbackRequestSchema>;

export interface ImportShareFeedbackResult {
  readonly stored: StoredPlaytestShareFeedback;
  readonly shareBindingStatus: "matched_registered_share" | "unregistered_share_external";
  readonly focusedSceneId: string;
  readonly focusedEntityId: string | null;
  readonly bookmarkId: string;
  readonly bookmarkTick: number;
  readonly bookmarkLabel: string;
  readonly candidateEditableTargets: readonly FeedbackEditableTargetHint[];
  readonly telemetryEvaluation?: DevicePerformanceBudgetEvaluation;
  readonly sessionSnapshot: CreatorSessionSnapshot;
  readonly allFeedbacks: readonly StoredPlaytestShareFeedback[];
}
