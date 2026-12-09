import { z } from "zod";
import {
  CLOUD_FEED_SORT_VALUES,
  CLOUD_FEED_TIME_RANGE_VALUES,
  CLOUD_IPC_CHANNELS,
  CLOUD_LIMITS,
  CLOUD_PHASE1_SUPPORTED_ENGINES,
  CLOUD_VIEW_SOURCES,
  isValidProjectSlug,
  type CloudBeginBrowserLoginRequest,
  type CloudBeginBrowserLoginResult,
  type CloudCompleteDesktopLoginRequest,
  type CloudCoverCaptureMode,
  type CloudDesktopAuthStatus,
  type CloudDesktopFetchFeedRequest,
  type CloudDesktopFetchRemixBundleRequest,
  type CloudDesktopImportRemixProjectRequest,
  type CloudDesktopImportRemixProjectResult,
  type CloudDesktopPortalOriginInfo,
  type CloudDesktopPublishRequest,
  type CloudDesktopPublishResult,
  type CloudDesktopRecordViewRequest,
  type CloudDesktopResolveProjectRequest,
  type CloudDesktopSaveCoverRequest,
  type CloudDesktopSaveCoverResult,
  type CloudDesktopToggleLikeRequest,
  type CloudListLocalReceiptsRequest,
  type CloudListMyReleasesRequest,
  type CloudLocalReleaseReceipt,
  type CloudProjectResolveResponse,
  type CloudRemixAttributionRecord,
  type CloudRemixBundleManifest,
  type CloudRemixImportProgressEvent,
  type CloudRemixImportStage,
  type CloudUnpublishDesktopReleaseRequest,
  type CloudUnpublishDesktopReleaseResult,
  type CloudUpdateDesktopReleaseRequest,
  type CloudUploadProgressEvent,
  type PressMakeCloudDesktopBridge,
  type PressMakeCloudDesktopBridgeComplete,
  type PressMakeCloudDesktopBridgePhase2Complete,
} from "@pressmake/cloud-contract";
import type {
  BuiltArtifact,
  CodingRunRequest,
  CodingRunResult,
  EnhancePromptRequest,
  EnhancePromptResult,
  ImageAssetGenerationOutcome,
  PlaytestEvidence,
  PlaytestProfile,
  ProjectMeta,
  RuntimeEvent,
  SessionSnapshot,
  TtsSpeakerSpec,
} from "@pressmake/protocol";
import type {
  CompactChatSessionResult,
  LanPreviewSessionInfo,
  RenameInactiveProjectRequest,
  RenameInactiveProjectResult,
  RenameProjectRequest,
  SequencedStudioEvent,
  SharedBrowserVerificationTransportRequest,
  VerificationEnvironmentProfile,
  VerificationMilestoneObservation,
} from "@pressmake/studio-host/main";
import type {
  ActPlaytestSessionArgs,
  CapturePlaytestSessionArgs,
  InspectPlaytestSessionArgs,
  OpenPlaytestSessionArgs,
} from "@pressmake/playtest/kernel";

export type { CompactChatSessionResult, EnhancePromptRequest, EnhancePromptResult, LanPreviewSessionInfo };
export {
  CLOUD_IPC_CHANNELS,
  type CloudBeginBrowserLoginRequest,
  type CloudBeginBrowserLoginResult,
  type CloudCompleteDesktopLoginRequest,
  type CloudCoverCaptureMode,
  type CloudDesktopAuthStatus,
  type CloudDesktopFetchFeedRequest,
  type CloudDesktopFetchRemixBundleRequest,
  type CloudDesktopImportRemixProjectRequest,
  type CloudDesktopImportRemixProjectResult,
  type CloudDesktopPortalOriginInfo,
  type CloudDesktopPublishRequest,
  type CloudDesktopPublishResult,
  type CloudDesktopRecordViewRequest,
  type CloudDesktopResolveProjectRequest,
  type CloudDesktopSaveCoverRequest,
  type CloudDesktopSaveCoverResult,
  type CloudDesktopToggleLikeRequest,
  type CloudListLocalReceiptsRequest,
  type CloudListMyReleasesRequest,
  type CloudLocalReleaseReceipt,
  type CloudProjectResolveResponse,
  type CloudRemixAttributionRecord,
  type CloudRemixBundleManifest,
  type CloudRemixImportProgressEvent,
  type CloudRemixImportStage,
  type CloudUnpublishDesktopReleaseRequest,
  type CloudUnpublishDesktopReleaseResult,
  type CloudUpdateDesktopReleaseRequest,
  type CloudUploadProgressEvent,
  type PressMakeCloudDesktopBridge,
  type PressMakeCloudDesktopBridgeComplete,
  type PressMakeCloudDesktopBridgePhase2Complete,
};

export const WORKBENCH_SCHEME = "pressmake" as const;
export const WORKBENCH_HOST = "workbench" as const;
export const WORKBENCH_ORIGIN = "pressmake://workbench" as const;

/**
 * Node's WHATWG `new URL("pressmake://workbench/...").origin` returns `"null"` for custom
 * schemes even when Chromium treats the scheme as `standard: true`. Always verify custom
 * workbench URLs by strict protocol + host + empty port/credentials!
 */
export function isTrustedWorkbenchUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === `${WORKBENCH_SCHEME}:` &&
      parsed.hostname === WORKBENCH_HOST &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

export const IPC_CHANNELS = {
  getDesktopInfo: "pressmake:getDesktopInfo",
  getHostStatus: "pressmake:getHostStatus",
  getProjectState: "pressmake:getProjectState",
  createManagedProject: "pressmake:createManagedProject",
  createProjectAtAuthorizedDir: "pressmake:createProjectAtAuthorizedDir",
  openProject: "pressmake:openProject",
  closeProject: "pressmake:closeProject",
  ensureV1Bootstrapped: "pressmake:ensureV1Bootstrapped",
  startPreview: "pressmake:startPreview",
  stopPreview: "pressmake:stopPreview",
  startDraftPreview: "pressmake:startDraftPreview",
  settleDraftPreview: "pressmake:settleDraftPreview",
  stopDraftPreview: "pressmake:stopDraftPreview",
  startLanPreview: "pressmake:startLanPreview",
  stopLanPreview: "pressmake:stopLanPreview",
  getLanPreviewStatus: "pressmake:getLanPreviewStatus",
  submitTuningSave: "pressmake:submitTuningSave",
  getCreatorSessionState: "pressmake:getCreatorSessionState",
  dispatchEditCommand: "pressmake:dispatchEditCommand",
  ackStageRevision: "pressmake:ackStageRevision",
  undoEditCommand: "pressmake:undoEditCommand",
  redoEditCommand: "pressmake:redoEditCommand",
  createCreatorCheckpoint: "pressmake:createCreatorCheckpoint",
  resolveDeclaredNaturalLanguageEdit: "pressmake:resolveDeclaredNaturalLanguageEdit",
  planFastFirstPlayable: "pressmake:planFastFirstPlayable",
  listArtRecipes: "pressmake:listArtRecipes",
  applyArtRecipe: "pressmake:applyArtRecipe",
  runFeelABReplay: "pressmake:runFeelABReplay",
  getQualificationReport: "pressmake:getQualificationReport",
  listExportTargetsGrouped: "pressmake:listExportTargetsGrouped",
  createStatefulShareBundle: "pressmake:createStatefulShareBundle",
  importShareFeedback: "pressmake:importShareFeedback",
  submitRollback: "pressmake:submitRollback",
  importAndAdoptLocalAsset: "pressmake:importAndAdoptLocalAsset",
  adoptVerifiedAssetToSession: "pressmake:adoptVerifiedAssetToSession",
  submitAgentTurn: "pressmake:submitAgentTurn",
  submitPlanTurn: "pressmake:submitPlanTurn",
  enhancePrompt: "pressmake:enhancePrompt",
  cancelEnhancePrompt: "pressmake:cancelEnhancePrompt",
  resetChatSession: "pressmake:resetChatSession",
  compactChatSession: "pressmake:compactChatSession",
  getChatHistory: "pressmake:getChatHistory",
  generateAndAdoptAsset: "pressmake:generateAndAdoptAsset",
  produceUiSkin: "pressmake:produceUiSkin",
  generateTtsAsset: "pressmake:generateTtsAsset",
  processWorkspaceImage: "pressmake:processWorkspaceImage",
  checkWorkspacePixelArt: "pressmake:checkWorkspacePixelArt",
  synthesizeProceduralAudio: "pressmake:synthesizeProceduralAudio",
  generateProcedural3DProp: "pressmake:generateProcedural3DProp",
  generateSfxAsset: "pressmake:generateSfxAsset",
  generateMusicAsset: "pressmake:generateMusicAsset",
  generateModel3dAsset: "pressmake:generateModel3dAsset",
  resumeMediaOperation: "pressmake:resumeMediaOperation",
  probeBlenderStatus: "pressmake:probeBlenderStatus",
  convertBlendToGlb: "pressmake:convertBlendToGlb",
  searchAssetLibrary: "pressmake:searchAssetLibrary",
  importAssetToUserLibrary: "pressmake:importAssetToUserLibrary",
  useAssetFromLibrary: "pressmake:useAssetFromLibrary",
  adoptInlineGeneratedImage: "pressmake:adoptInlineGeneratedImage",
  updateLockedRules: "pressmake:updateLockedRules",
  updateArtDirection: "pressmake:updateArtDirection",
  listProjectSkills: "pressmake:listProjectSkills",
  saveProjectSkill: "pressmake:saveProjectSkill",
  deleteProjectSkill: "pressmake:deleteProjectSkill",
  cancelActiveTurn: "pressmake:cancelActiveTurn",
  runFullShipVerification: "pressmake:runFullShipVerification",
  getShareSummary: "pressmake:getShareSummary",
  getRevisionEvidence: "pressmake:getRevisionEvidence",
  getRevisionSummary: "pressmake:getRevisionSummary",
  exportRevisionZip: "pressmake:exportRevisionZip",
  exportSingleFileHtml: "pressmake:exportSingleFileHtml",
  exportSourceZip: "pressmake:exportSourceZip",
  listExportTargetProfiles: "pressmake:listExportTargetProfiles",
  exportTargetPackage: "pressmake:exportTargetPackage",
  publishProjectToCloud: "pressmake:publishProjectToCloud",
  checkGodotDesktopTemplates: "pressmake:checkGodotDesktopTemplates",
  exportGodotDesktop: "pressmake:exportGodotDesktop",
  getGameServicesConfig: "pressmake:getGameServicesConfig",
  setGameServicesOptIn: "pressmake:setGameServicesOptIn",
  listInstalledPlugins: "pressmake:listInstalledPlugins",
  checkForAppUpdates: "pressmake:checkForAppUpdates",
  saveProjectCover: "pressmake:saveProjectCover",
  saveStageClip: "pressmake:saveStageClip",
  exportDiagnosticsZip: "pressmake:exportDiagnosticsZip",
  duplicateProject: "pressmake:duplicateProject",
  listWorkspaceFiles: "pressmake:listWorkspaceFiles",
  readWorkspaceFile: "pressmake:readWorkspaceFile",
  readWorkspaceMediaAsset: "pressmake:readWorkspaceMediaAsset",
  submitManualFileEdit: "pressmake:submitManualFileEdit",
  resolveExternalWorkspaceChanges: "pressmake:resolveExternalWorkspaceChanges",
  listManagedProjects: "pressmake:listManagedProjects",
  renameProject: "pressmake:renameProject",
  deleteProject: "pressmake:deleteProject",
  revealProjectInFolder: "pressmake:revealProjectInFolder",
  getProjectStorageStats: "pressmake:getProjectStorageStats",
  pruneProjectCache: "pressmake:pruneProjectCache",
  listEngineCatalog: "pressmake:listEngineCatalog",
  getEnginePlugins: "pressmake:getEnginePlugins",
  setEnginePluginEnabled: "pressmake:setEnginePluginEnabled",
  getOnboardingCapabilities: "pressmake:getOnboardingCapabilities",
  probeGodotStatus: "pressmake:probeGodotStatus",
  saveGodotPath: "pressmake:saveGodotPath",
  pickGodotExecutable: "pressmake:dialog:pickGodotExecutable",
  installGodotWebTemplates: "pressmake:installGodotWebTemplates",
  getGodotTemplateInstallStatus: "pressmake:getGodotTemplateInstallStatus",
  cancelGodotTemplateInstall: "pressmake:cancelGodotTemplateInstall",
  openProjectInGodot: "pressmake:openProjectInGodot",
  setWindowTheme: "pressmake:setWindowTheme",
  captureStageFrame: "pressmake:captureStageFrame",
  startStageFrameCapture: "pressmake:startStageFrameCapture",
  stopStageFrameCapture: "pressmake:stopStageFrameCapture",
  ackStageFrameCapture: "pressmake:ackStageFrameCapture",
  updateStageFrameCaptureRect: "pressmake:updateStageFrameCaptureRect",
  copyTextToClipboard: "pressmake:copyTextToClipboard",
  openExternalUrl: "pressmake:openExternalUrl",
  notifyTurnFinished: "pressmake:notifyTurnFinished",
  listConfiguredProviders: "pressmake:listConfiguredProviders",
  listDeploySecrets: "pressmake:listDeploySecrets",
  setDeploySecret: "pressmake:setDeploySecret",
  deleteDeploySecret: "pressmake:deleteDeploySecret",
  setProviderSecret: "pressmake:setProviderSecret",
  deleteProviderSecret: "pressmake:deleteProviderSecret",
  getAiSettings: "pressmake:getAiSettings",
  saveAiSettings: "pressmake:saveAiSettings",
  getByokPresets: "pressmake:getByokPresets",
  listByokModels: "pressmake:listByokModels",
  testByokConnection: "pressmake:testByokConnection",
  probeCodexStatus: "pressmake:probeCodexStatus",
  probeClaudeCodeStatus: "pressmake:probeClaudeCodeStatus",
  probeAcpAgentStatus: "pressmake:probeAcpAgentStatus",
  getMediaCapabilities: "pressmake:getMediaCapabilities",
  pickProjectDirectory: "pressmake:dialog:pickProjectDirectory",
  pickLocalImage: "pressmake:dialog:pickLocalImage",
  pickLocalAssetFile: "pressmake:dialog:pickLocalAssetFile",
  pickExportZipPath: "pressmake:dialog:pickExportZipPath",
  pickExportHtmlPath: "pressmake:dialog:pickExportHtmlPath",
  pickExportClipPath: "pressmake:dialog:pickExportClipPath",
  pickExportDiagnosticsPath: "pressmake:dialog:pickExportDiagnosticsPath",
  studioEventPush: "pressmake:event",
  stageFramePush: "pressmake:stageFrame",
  mediaJobReadyPush: "pressmake:mediaJobReady",
} as const;

export const SetWindowThemeRequestSchema = z
  .object({
    theme: z.enum(["dark", "light"]),
  })
  .strict();

export const OpenExternalUrlRequestSchema = z
  .object({
    url: z.string().trim().min(1).max(2048),
  })
  .strict();

export const NotifyTurnFinishedRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(160),
    body: z.string().trim().max(400).default(""),
    ok: z.boolean().default(true),
  })
  .strict();
export type SetWindowThemeRequest = z.infer<typeof SetWindowThemeRequestSchema>;

export const CaptureStageFrameRequestSchema = z
  .object({
    clipInside: z.boolean().optional(),
    rect: z
      .object({
        x: z.number().finite(),
        y: z.number().finite(),
        width: z.number().finite().positive().max(8192),
        height: z.number().finite().positive().max(8192),
      })
      .strict(),
  })
  .strict();
export type CaptureStageFrameRequest = z.infer<typeof CaptureStageFrameRequestSchema>;

const StageCaptureRectSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().positive().max(8192),
    height: z.number().finite().positive().max(8192),
  })
  .strict();

export const StartStageFrameCaptureRequestSchema = z
  .object({
    captureId: z.string().uuid(),
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
    rect: StageCaptureRectSchema,
    fps: z.number().int().min(1).max(30).optional(),
    format: z.enum(["jpeg", "png"]).optional(),
    jpegQuality: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type StartStageFrameCaptureRequest = z.infer<typeof StartStageFrameCaptureRequestSchema>;

export const StopStageFrameCaptureRequestSchema = z
  .object({
    captureId: z.string().uuid(),
  })
  .strict();
export type StopStageFrameCaptureRequest = z.infer<typeof StopStageFrameCaptureRequestSchema>;

export const AckStageFrameCaptureRequestSchema = z
  .object({
    captureId: z.string().uuid(),
    seq: z.number().int().positive().safe(),
  })
  .strict();
export type AckStageFrameCaptureRequest = z.infer<typeof AckStageFrameCaptureRequestSchema>;

export const UpdateStageFrameCaptureRectRequestSchema = z
  .object({ captureId: z.string().uuid(), rect: StageCaptureRectSchema.nullable() })
  .strict();

export const CopyTextToClipboardRequestSchema = z.string().min(1).max(256 * 1024);

export const SaveProjectCoverRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
    pngDataUrl: z.string().min(32).max(18 * 1024 * 1024),
  })
  .strict();
export type SaveProjectCoverRequest = z.infer<typeof SaveProjectCoverRequestSchema>;

export const SaveStageClipRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
    outClipPath: z.string().min(1).max(1024),
    bytesBase64: z.string().min(24).max(56 * 1024 * 1024),
  })
  .strict();
export type SaveStageClipRequest = z.infer<typeof SaveStageClipRequestSchema>;

export const ExportDiagnosticsZipRequestSchema = z
  .object({
    outZipPath: z.string().min(1).max(1024),
  })
  .strict();
export type ExportDiagnosticsZipRequest = z.infer<typeof ExportDiagnosticsZipRequestSchema>;

export const ExportTargetPackageIpcRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
    revision: z.number().int().positive(),
    targetId: z.string().min(1).max(64),
    outPath: z.string().min(1).max(1024),
    title: z.string().trim().max(120).optional(),
    ctaUrl: z.string().trim().max(512).optional(),
    orientation: z.enum(["portrait", "landscape"]).optional(),
    languages: z.array(z.string().trim().min(2).max(16)).max(16).optional(),
    appId: z.string().trim().max(128).optional(),
    portHint: z.number().int().min(1024).max(65535).optional(),
  })
  .strict();
export type ExportTargetPackageIpcRequest = z.infer<typeof ExportTargetPackageIpcRequestSchema>;

export const PublishProjectToCloudRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
    revision: z.number().int().positive(),
    providerId: z.enum(["cloudflare-pages", "s3-r2", "github-pages", "byo-zip"]),
    config: z.record(z.string(), z.unknown()).default({}),
    outZipPath: z.string().min(1).max(1024).optional(),
    verifyLive: z.boolean().optional(),
    allowPreviewShare: z.boolean().optional(),
  })
  .strict();
export type PublishProjectToCloudRequest = z.infer<typeof PublishProjectToCloudRequestSchema>;

const CLOUD_RELEASE_ID_PATTERN = /^[a-z0-9]{12,32}$/;
const CLOUD_ARTIFACT_DIGEST_PATTERN = /^[0-9a-f]{64}$/i;
const CLOUD_PROJECT_SLUG_SCHEMA = z
  .string()
  .trim()
  .toLowerCase()
  .refine((slug) => isValidProjectSlug(slug), "Invalid or reserved project slug");

export const CloudBeginBrowserLoginRequestSchema = z
  .object({
    provider: z.enum(["github", "email"]),
    portalOrigin: z.string().trim().min(1).max(256).optional(),
  })
  .strict();

export const CloudCompleteDesktopLoginRequestSchema = z
  .object({
    code: z.string().trim().min(16).max(256),
    state: z.string().trim().min(16).max(256),
  })
  .strict();

export const CloudDesktopPublishRequestSchema = z
  .object({
    publishOpId: z.string().trim().min(1).max(128),
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
    expectedCloudAuthorId: z.string().min(1).max(128).optional(),
    revision: z.number().int().positive(),
    expectedArtifactDigestHex: z
      .string()
      .regex(CLOUD_ARTIFACT_DIGEST_PATTERN, "expectedArtifactDigestHex must be a 64-character SHA-256 hex digest")
      .transform((hex) => hex.toLowerCase())
      .optional(),
    title: z.string().trim().min(1).max(80),
    description: z.string().trim().max(500).optional(),
    tags: z.array(z.string().trim().min(1).max(24)).max(6).optional(),
    visibility: z.enum(["unlisted", "public"]),
    includeCover: z.boolean().optional(),
    parentReleaseId: z.string().trim().regex(CLOUD_RELEASE_ID_PATTERN).optional(),
    allowPreviewShare: z.boolean().optional(),
    projectSlug: CLOUD_PROJECT_SLUG_SCHEMA.optional(),
    expectedLatestReleaseId: z.string().trim().regex(CLOUD_RELEASE_ID_PATTERN).optional(),
    allowRemix: z.boolean().optional(),
    remixedFromReleaseId: z.string().trim().regex(CLOUD_RELEASE_ID_PATTERN).optional(),
  })
  .strict();

export const CloudCancelPublishRequestSchema = z
  .object({
    publishOpId: z.string().trim().min(1).max(128),
  })
  .strict();

export const CloudListMyReleasesRequestSchema = z
  .object({
    cursor: z.string().trim().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(48).optional(),
    projectId: z.string().min(1).max(128).optional(),
  })
  .strict()
  .optional();

export const CloudListLocalReceiptsRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
  })
  .strict();

export const CloudUpdateDesktopReleaseRequestSchema = z
  .object({
    releaseId: z.string().trim().regex(CLOUD_RELEASE_ID_PATTERN),
    patch: z
      .object({
        visibility: z.enum(["unlisted", "public"]).optional(),
        title: z.string().trim().min(1).max(80).optional(),
        description: z.string().trim().max(500).optional(),
        tags: z.array(z.string().trim().min(1).max(24)).max(6).optional(),
        allowRemix: z.boolean().optional(),
      })
      .strict()
      .refine(
        (patch) =>
          patch.visibility !== undefined ||
          patch.title !== undefined ||
          patch.description !== undefined ||
          patch.tags !== undefined ||
          patch.allowRemix !== undefined,
        "At least one mutable release metadata field must be provided",
      ),
    projectId: z.string().min(1).max(128).optional(),
    projectSessionId: z.string().uuid().optional(),
  })
  .strict();

export const CloudUnpublishDesktopReleaseRequestSchema = z
  .object({
    releaseId: z.string().trim().regex(CLOUD_RELEASE_ID_PATTERN),
    projectId: z.string().min(1).max(128).optional(),
    projectSessionId: z.string().uuid().optional(),
  })
  .strict();

const CLOUD_VIEW_SESSION_NONCE_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;

export const CloudFetchFeedRequestSchema = z
  .object({
    sort: z.enum(CLOUD_FEED_SORT_VALUES).optional(),
    range: z.enum(CLOUD_FEED_TIME_RANGE_VALUES).optional(),
    q: z.string().trim().max(CLOUD_LIMITS.maxSearchQueryLength).optional(),
    mine: z.boolean().optional(),
    tag: z.string().trim().max(CLOUD_LIMITS.maxTagLength).optional(),
    engineId: z.enum(CLOUD_PHASE1_SUPPORTED_ENGINES).optional(),
    cursor: z.string().trim().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(CLOUD_LIMITS.maxFeedPageSize).optional(),
  })
  .strict()
  .optional();

export const CloudToggleLikeRequestSchema = z
  .object({
    releaseId: z.string().trim().regex(CLOUD_RELEASE_ID_PATTERN),
    liked: z.boolean(),
  })
  .strict();

export const CloudRecordViewRequestSchema = z
  .object({
    releaseId: z.string().trim().regex(CLOUD_RELEASE_ID_PATTERN),
    source: z.enum(CLOUD_VIEW_SOURCES).optional(),
    sessionNonce: z.string().trim().regex(CLOUD_VIEW_SESSION_NONCE_PATTERN).optional(),
  })
  .strict();

export const CloudGetPortalOriginRequestSchema = z.undefined();

export const CloudResolveProjectRequestSchema = z
  .object({
    slug: CLOUD_PROJECT_SLUG_SCHEMA,
  })
  .strict();

export const CloudSaveCloudCoverRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
    imageDataUrl: z.string().min(32).max(4 * 1024 * 1024),
    captureMode: z.enum(["clean_hudless", "stage_fallback", "custom_upload"]).optional(),
  })
  .strict();

export const CloudFetchRemixBundleRequestSchema = z
  .object({
    releaseId: z.string().trim().regex(CLOUD_RELEASE_ID_PATTERN),
  })
  .strict();

export const CloudImportRemixProjectRequestSchema = z
  .object({
    remixOpId: z.string().trim().min(1).max(128),
    releaseId: z.string().trim().regex(CLOUD_RELEASE_ID_PATTERN),
    projectName: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

export const CloudCancelRemixImportRequestSchema = CloudImportRemixProjectRequestSchema.pick({ remixOpId: true });

export const CheckGodotDesktopTemplatesIpcRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid(),
    platform: z.enum(["macOS", "Windows Desktop", "Linux"]),
    arch: z.enum(["x86_64", "arm64", "universal", "x86_32"]).optional(),
  })
  .strict();

export const ExportGodotDesktopIpcRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
    revision: z.number().int().positive(),
    platform: z.enum(["macOS", "Windows Desktop", "Linux"]),
    arch: z.enum(["x86_64", "arm64", "universal", "x86_32"]).optional(),
    outPath: z.string().min(1).max(1024),
    appName: z.string().trim().min(1).max(120).optional(),
    bundleIdentifier: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export const GetGameServicesConfigRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
  })
  .strict();

export const SetGameServicesOptInRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
    enabled: z.boolean(),
  })
  .strict();

export const ListInstalledPluginsIpcRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128).optional(),
    projectSessionId: z.string().uuid().optional(),
  })
  .strict()
  .optional();

export const CheckForAppUpdatesIpcRequestSchema = z
  .object({
    forceRefresh: z.boolean().optional(),
  })
  .strict()
  .optional();

export interface ManagedProjectSummary {
  projectId: string;
  name: string;
  engineId: string;
  skeletonId: string;
  workspaceDir: string;
  updatedAt: string;
  previewRev?: number | null;
  revisionCount?: number;
  diskBytes?: number;
  isExternal?: boolean;
  missing?: boolean;
  coverDataUrl?: string | null;
}

export const ListManagedProjectsRequestSchema = z
  .object({
    mode: z.enum(["rail", "full"]).optional(),
    includeDiskBytes: z.boolean().optional(),
    coverLimit: z.number().int().min(0).max(64).optional(),
    bypassDiskBytesCache: z.boolean().optional(),
    coverPurpose: z.enum(["home"]).optional(),
    metadataOnly: z.boolean().optional(),
  })
  .strict()
  .optional();
export type ListManagedProjectsRequest = z.infer<typeof ListManagedProjectsRequestSchema>;

const IPC_PROJECT_NAME_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function hasLoneSurrogateInIpcProjectName(value: string): boolean {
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

const IpcProjectDisplayNameSchema = z
  .string()
  .trim()
  .min(1, "Project name must be 1..80 non-whitespace characters")
  .max(80, "Project name must be 1..80 non-whitespace characters")
  .refine(
    (name) => !IPC_PROJECT_NAME_CONTROL_CHARS_RE.test(name) && !hasLoneSurrogateInIpcProjectName(name),
    "Project name cannot contain control characters, line breaks, or incomplete surrogates",
  );

export const InstantOriginalRequestSchema = z
  .object({
    creationId: z.string().uuid(),
    verifyOnly: z.boolean().optional(),
    projectId: z.string().min(1).max(128).optional(),
    expectedManagedRoot: z.string().min(1).max(1024).optional(),
  })
  .strict();
export type InstantOriginalRequest = z.infer<typeof InstantOriginalRequestSchema>;

export const CreateManagedProjectRequestSchema = z
  .object({
    name: IpcProjectDisplayNameSchema.default("Sunlit Cove"),
    engineId: z.enum(["phaser-2d", "three-3d", "godot-4"]).optional(),
    skeletonId: z.string().trim().min(1).max(64).optional(),
    initialPrompt: z.string().trim().min(1).optional(),
    preparationId: z.string().uuid().optional(),
    instantOriginal: InstantOriginalRequestSchema.optional(),
    autoBootstrapV1: z.boolean().default(false),
  })
  .strict();
export type CreateManagedProjectRequest = z.infer<typeof CreateManagedProjectRequestSchema>;

const ExpectedProjectNameSchema = z.string().trim().min(1).max(80).optional();

const RenameActiveProjectIpcRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
    name: IpcProjectDisplayNameSchema,
    expectedName: ExpectedProjectNameSchema,
  })
  .strict();

const RenameInactiveProjectIpcRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    workspaceDir: z.string().min(1).max(1024),
    name: IpcProjectDisplayNameSchema,
    expectedName: ExpectedProjectNameSchema,
  })
  .strict();

export const RenameProjectIpcRequestSchema = z.union([
  RenameActiveProjectIpcRequestSchema,
  RenameInactiveProjectIpcRequestSchema,
]);
export type RenameProjectIpcRequest = z.infer<typeof RenameProjectIpcRequestSchema>;
export type { RenameInactiveProjectRequest, RenameInactiveProjectResult, RenameProjectRequest };

export const DeleteProjectRequestSchema = z
  .object({
    workspaceDir: z.string().min(1).max(1024),
    projectId: z.string().min(1).max(128).optional(),
    mode: z.enum(["trash", "remove_recent"]).default("trash"),
  })
  .strict();
export type DeleteProjectRequest = z.infer<typeof DeleteProjectRequestSchema>;

export const RevealProjectInFolderRequestSchema = z
  .object({
    workspaceDir: z.string().min(1).max(1024),
  })
  .strict();

export const ProbeGodotRequestSchema = z
  .object({
    godotPath: z.string().trim().max(1024).optional(),
    force: z.boolean().optional(),
  })
  .strict()
  .optional();

export const SaveGodotPathRequestSchema = z
  .object({
    godotPath: z.string().trim().max(1024),
  })
  .strict();

export const OpenProjectInGodotRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
  })
  .strict();

export const StartDesktopPreviewRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
    revision: z.number().int().positive().optional(),
    seed: z.number().int().optional(),
    sceneId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type StartDesktopPreviewRequest = z.infer<typeof StartDesktopPreviewRequestSchema>;

export const DuplicateManagedProjectRequestSchema = z
  .object({
    sourceWorkspaceDir: z.string().min(1).max(1024),
    newName: z.string().trim().min(1).max(80),
  })
  .strict();
export type DuplicateManagedProjectRequest = z.infer<typeof DuplicateManagedProjectRequestSchema>;

export interface WorkerEnvAudit {
  hasLeakedVars: boolean;
  leakedKeys: string[];
  sqliteNativeWorking: boolean;
  sqliteDiskJournalMode: string | null;
  nodeVersion: string;
  platform: NodeJS.Platform;
  arch: string;
}

export interface DesktopInfo {
  appVersion: string;
  electronVersion: string;
  chromiumVersion: string;
  nodeVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  isPackaged: boolean;
  workbenchOrigin: string;
  managedProjectsRoot: string;
  encryptionAvailable: boolean;
  mcpCliPath?: string;
}

export interface MainToWorkerRpcRequest {
  type: "rpc_request";
  id: string;
  method:
    | "getHostStatus"
    | "createProject"
    | "openProject"
    | "closeProject"
    | "ensureV1Bootstrapped"
    | "getProjectState"
    | "startPreview"
    | "setPreviewGameServicesOrigin"
    | "stopPreview"
    | "startDraftPreview"
    | "settleDraftPreview"
    | "stopDraftPreview"
    | "startLanPreview"
    | "stopLanPreview"
    | "getLanPreviewStatus"
    | "submitTuningSave"
    | "getCreatorSessionState"
    | "dispatchEditCommand"
    | "ackStageRevision"
    | "undoEditCommand"
    | "redoEditCommand"
    | "createCreatorCheckpoint"
    | "resolveDeclaredNaturalLanguageEdit"
    | "planFastFirstPlayable"
    | "listArtRecipes"
    | "applyArtRecipe"
    | "runFeelABReplay"
    | "getQualificationReport"
    | "listExportTargetsGrouped"
    | "createStatefulShareBundle"
    | "importShareFeedback"
    | "submitRollback"
    | "importAndAdoptLocalAsset"
    | "adoptVerifiedAssetToSession"
    | "submitAgentTurn"
    | "submitPlanTurn"
    | "enhancePrompt"
    | "resetChatSession"
    | "compactChatSession"
    | "getChatHistory"
    | "playtestCandidateWorkspace"
    | "playSessionAction"
    | "generateAndAdoptAsset"
    | "produceUiSkin"
    | "generateTtsAsset"
    | "processWorkspaceImage"
    | "checkWorkspacePixelArt"
    | "synthesizeProceduralAudio"
    | "generateProcedural3DProp"
    | "convertBlendToGlb"
    | "useAssetFromLibrary"
    | "adoptInlineGeneratedImage"
    | "updateLockedRules"
    | "updateArtDirection"
    | "listProjectSkills"
    | "saveProjectSkill"
    | "deleteProjectSkill"
    | "cancelActiveTurn"
    | "runFullShipVerification"
    | "getShareSummary"
    | "getEnginePlugins"
    | "setEnginePluginEnabled"
    | "getOnboardingCapabilities"
    | "getRevisionEvidence"
    | "getRevisionSummary"
    | "exportRevisionZip"
    | "exportSingleFileHtml"
    | "exportSourceZip"
    | "exportTargetPackage"
    | "checkGodotDesktopTemplates"
    | "exportGodotDesktop"
    | "readSealedArtifactEntries"
    | "prepareSealedArtifactForCloudPublish"
    | "markRevisionPublished"
    | "listInstalledPlugins"
    | "duplicateProject"
    | "listWorkspaceFiles"
    | "readWorkspaceFile"
    | "readWorkspaceMediaAsset"
    | "submitManualFileEdit"
    | "resolveExternalWorkspaceChanges"
    | "renameProject"
    | "getProjectStorageStats"
    | "pruneProjectCache"
    | "setGodotPath"
    | "auditEnvironment";
  params?: unknown;
}

export interface MainToWorkerPlaytestResult {
  type: "playtest_result";
  runId: string;
  ok: true;
  evidence: PlaytestEvidence;
}

export interface MainToWorkerPlaytestError {
  type: "playtest_error";
  runId: string;
  ok: false;
  name: string;
  message: string;
}

export interface MainToWorkerSharedVerificationEnvResult {
  type: "shared_verification_env_result";
  runId: string;
  ok: true;
  profile: VerificationEnvironmentProfile;
}

export interface MainToWorkerSharedVerificationResult {
  type: "shared_verification_result";
  runId: string;
  ok: true;
  observations: readonly VerificationMilestoneObservation[];
}

export interface MainToWorkerSharedVerificationError {
  type: "shared_verification_error";
  runId: string;
  ok: false;
  name: string;
  message: string;
}

export interface MainToWorkerAgentEvent {
  type: "agent_event";
  runId: string;
  event: RuntimeEvent;
}

export interface MainToWorkerAgentResult {
  type: "agent_result";
  runId: string;
  ok: true;
  result: CodingRunResult;
}

export interface MainToWorkerAgentError {
  type: "agent_error";
  runId: string;
  ok: false;
  name: string;
  message: string;
}

export interface MainToWorkerImageGenResult {
  type: "image_gen_result";
  runId: string;
  ok: true;
  bytesBase64: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  provider: string;
  model: string;
  costUsd: number;
  providerJobId?: string;
}

export interface MainToWorkerImageGenError {
  type: "image_gen_error";
  runId: string;
  ok: false;
  name: string;
  message: string;
}

export interface MainToWorkerTtsGenResult {
  type: "tts_gen_result";
  runId: string;
  ok: true;
  bytesBase64: string;
  mediaType: "audio/wav" | "audio/mpeg";
  sampleRate: number;
  durationSec: number;
  provider: string;
  model: string;
  voice: string;
  costUsd: number;
}

export interface MainToWorkerTtsGenError {
  type: "tts_gen_error";
  runId: string;
  ok: false;
  name: string;
  message: string;
}

export interface MainToWorkerCandidatePlaytestCancel {
  type: "cancel_candidate_playtest";
  playtestRunId: string;
}

export interface MainToWorkerEnhancePromptCancel {
  type: "cancel_enhance_prompt";
  enhanceRunId: string;
}

export type MainToWorkerMessage =
  | MainToWorkerRpcRequest
  | { type: "play_session_result"; runId: string; result: unknown }
  | { type: "play_session_error"; runId: string; name: string; message: string }
  | { type: "play_session_closed"; sessionId: string }
  | MainToWorkerCandidatePlaytestCancel
  | MainToWorkerEnhancePromptCancel
  | MainToWorkerPlaytestResult
  | MainToWorkerPlaytestError
  | MainToWorkerSharedVerificationEnvResult
  | MainToWorkerSharedVerificationResult
  | MainToWorkerSharedVerificationError
  | MainToWorkerAgentEvent
  | MainToWorkerAgentResult
  | MainToWorkerAgentError
  | MainToWorkerImageGenResult
  | MainToWorkerImageGenError
  | { type: "image_gen_recovered"; runId: string; result: ImageAssetGenerationOutcome }
  | MainToWorkerTtsGenResult
  | MainToWorkerTtsGenError;

export interface WorkerToMainRpcResponse {
  type: "rpc_response";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { name: string; message: string; code?: string };
}

export interface WorkerToMainEventPush {
  type: "studio_event";
  payload: SequencedStudioEvent;
}

export interface WorkerToMainPlaytestRun {
  type: "run_playtest";
  runId: string;
  turnToken?: string;
  params: {
    artifact: BuiltArtifact;
    profile: PlaytestProfile;
    seed: number;
    startSceneId: string;
    evidenceOutputDir: string;
    evidenceBaseDir?: string;
    fastSmoke?: boolean;
  };
}

export interface WorkerToMainPlaytestCancel {
  type: "cancel_playtest";
  runId: string;
}

export interface WorkerToMainSharedVerificationEnv {
  type: "run_shared_verification_env";
  runId: string;
  params: Pick<SharedBrowserVerificationTransportRequest, "requiresWebGL" | "requireHardware3D">;
}

export interface WorkerToMainSharedVerificationRun {
  type: "run_shared_verification";
  runId: string;
  turnToken?: string;
  request: SharedBrowserVerificationTransportRequest;
}

export interface WorkerToMainSharedVerificationCancel {
  type: "cancel_shared_verification";
  runId: string;
}

export type PlaySessionOperation =
  | { method: "open"; args: Omit<OpenPlaytestSessionArgs, "signal"> }
  | { method: "act"; args: Omit<ActPlaytestSessionArgs, "signal"> }
  | { method: "inspect"; args: Omit<InspectPlaytestSessionArgs, "signal"> }
  | { method: "capture"; args: Omit<CapturePlaytestSessionArgs, "signal"> }
  | { method: "close"; sessionId: string }
  | { method: "closeAll" };

export interface WorkerToMainAgentRun {
  type: "run_agent_turn";
  runId: string;
  playSessionAvailable?: true;
  playtestCandidateAvailable?: true;
  turnToken?: string;
  params: {
    toolSurface?: "unified" | "legacy";
    project: ProjectMeta;
    workspaceDir?: string;
    initialSnapshot?: SessionSnapshot;
    request: Omit<CodingRunRequest, "signal">;
  };
}

export interface WorkerToMainAgentCancel {
  type: "cancel_agent_turn";
  runId: string;
}

export interface WorkerToMainImageGenRun {
  type: "run_image_gen";
  runId: string;
  turnToken?: string;
  params: {
    projectId?: string;
    prompt: string;
    providerId?: string;
    modelId?: string;
    aspectRatio?: "1:1" | "16:9" | "9:16" | "4:3" | "3:4";
    transparentBackground?: boolean;
    referenceImages?: Array<{ dataBase64: string; mediaType?: "image/png" | "image/jpeg" | "image/webp" }>;
    idempotencyKey?: string;
  };
}

export interface WorkerToMainImageGenCancel {
  type: "cancel_image_gen";
  runId: string;
}

export interface WorkerToMainTtsGenRun {
  type: "run_tts_gen";
  runId: string;
  turnToken?: string;
  params: {
    projectId?: string;
    text: string;
    providerId?: string;
    voice?: string;
    stylePrompt?: string;
    model?: string;
    speakers?: TtsSpeakerSpec[];
    idempotencyKey?: string;
  };
}

export interface WorkerToMainTtsGenCancel {
  type: "cancel_tts_gen";
  runId: string;
}

export interface WorkerToMainReady {
  type: "worker_ready";
  pid: number;
}

export type WorkerToMainMessage =
  | WorkerToMainReady
  | WorkerToMainRpcResponse
  | WorkerToMainEventPush
  | WorkerToMainPlaytestRun
  | WorkerToMainPlaytestCancel
  | WorkerToMainSharedVerificationEnv
  | WorkerToMainSharedVerificationRun
  | WorkerToMainSharedVerificationCancel
  | { type: "run_play_session"; runId: string; operation: PlaySessionOperation }
  | { type: "cancel_play_session"; runId: string }
  | WorkerToMainAgentRun
  | WorkerToMainAgentCancel
  | WorkerToMainImageGenRun
  | WorkerToMainImageGenCancel
  | { type: "recover_image_gen"; runId: string; projectId: string; operationId: string; turnToken?: string }
  | WorkerToMainTtsGenRun
  | WorkerToMainTtsGenCancel;
