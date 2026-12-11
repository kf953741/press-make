import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  SessionSnapshotSchema,
  isDeployCredentialId,
  type BuiltArtifact,
  type ChatHistoryItem,
  type CreatorCheckpointResult,
  type CreatorSessionSnapshot,
  type DispatchEditCommandResponse,
  type EditCommand,
  type EnhancePromptRequest,
  type EnhancePromptResult,
  type LiveGrowthMediaRef,
  type MultiSeedSimulationReport,
  type NaturalLanguageEditResolution,
  type PixelArtCheckReport,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectSkillSummary,
  type RevisionRecord,
  type ViewportId,
} from "@pressmake/protocol";
import {
  CREATOR_REPORTING_PROMPT_BLOCK,
  LocalCasStore,
  TurnOrchestrator,
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  deleteProjectCustomSkill,
  ensureSealedArtifactForRevision,
  isProcessAlive,
  listAvailableSkills,
  readDesignConstraintsFromSourceRev,
  sanitizeCreatorDisplayText,
  sanitizeVisibleErrorMessage,
  saveProjectCustomSkill,
  type AmbientCgSearchResult,
  type CasPruneResult,
  type CasStorageUsage,
  type ConvertBlendToGlbResult,
  type DiscoverPluginManifestsResult,
  type FetchAmbientCgAssetResult,
  type LoadedSkillEntry,
  type PlaytestExecutor,
  type ProjectPrepareOriginalTelemetryLink,
  type TurnExecutionResult,
  type UseAssetFromLibraryResult,
} from "@pressmake/core";
import type {
  GodotDesktopTemplateCheck,
  GodotExecutablePin,
} from "@pressmake/engine-godot-4";
import type { Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import type { PlaySessionBackend } from "@pressmake/playtest/kernel";
import {
  startSealedArtifactServer,
  type SealedArtifactServer,
} from "@pressmake/playtest/kernel";
import { InMemorySecretStore, type SecretStore } from "./credentials.js";
import { DraftPreviewManager, type BuildDraftPreviewResult } from "./dev-preview.js";
import { prepareOriginalIdea } from "./host/original-idea.js";
import {
  createCreatorChatSession,
  sanitizeDirectorSpecDisplay,
  sanitizePlanText,
  sanitizeRuntimeEventForDisplay,
  throwVisibleTurnError,
} from "./host/creator-chat-session.js";
import {
  PrepareOriginalTelemetryStore,
  buildLedgerPrepareOriginalLink,
  classifyPrepareOriginalFailure,
  resolvePrepareOriginalTelemetryDbPath,
  type PrepareOriginalErrorCategory,
  type PrepareOriginalStageObserver,
  type PrepareOriginalStageTimingsMs,
  type PrepareOriginalTelemetryRecord,
} from "./host/prepare-original-telemetry.js";
import {
  CompilationReceiptCache,
  CreatorSession,
  createHostProjectMediaContext,
  openHostCreatorSession,
  preparePromotedAssetSlotSync,
  type AckStageRevisionResult,
  type CompilationCacheStats,
  type HostProjectMediaContext,
  type SessionAssetAdoptionOutcome,
} from "./session/index.js";
import {
  ackStageRevisionOp,
  createCreatorCheckpointOp,
  dispatchEditCommandOp,
  getCreatorSessionStateOp,
  redoEditCommandOp,
  resolveDeclaredNaturalLanguageEditOp,
  undoEditCommandOp,
  verifyCheckpointAssetBindings,
  type HostCreatorSessionBridge,
} from "./session/host-session-ops.js";
import { buildUnavailableCreatorSessionSnapshot, runPostCommitDraftHandoff } from "./session/post-commit-draft-handoff.js";
import { createEnginePluginRegistry, type EnginePluginRegistry } from "./engine-plugins.js";
import {
  computeOnboardingCapabilities,
  type ComputeOnboardingCapabilitiesInput,
  type StudioOnboardingCapabilities,
} from "./host/onboarding-capabilities.js";
import {
  StatefulShareFeedbackService,
  createFixedVersionSharePayload,
  type CreateFixedVersionSharePayloadInput,
} from "./share/stateful-share-feedback.js";
import type { FastFirstPlayablePlan } from "./director/fast-first-playable-director.js";
import type { FourLayerQualificationReport } from "./verification/qualification-report.js";
import {
  applyArtRecipeOp,
  createStatefulShareBundleOp,
  getQualificationReportOp,
  importShareFeedbackOp,
  listArtRecipesOp,
  listExportTargetsGroupedOp,
  planFastFirstPlayableOp,
  runFeelABReplayOp,
  type StudioUxHostDeps,
} from "./host/studio-ux-ops.js";
import {
  startHostLanFeedbackPreview,
  type HostLanFeedbackPreviewContext,
} from "./share/host-lan-feedback-bridge.js";
import {
  CasVerificationEvidenceStore,
  type HostSharedVerificationResult,
} from "./verification/index.js";
import {
  META_DIR_NAME,
  PROJECT_JSON,
  createDeterministicStudioSession,
  createStudioEngineAdapter,
  duplicateStudioProject,
  initStudioProject,
  openStudioProject,
  readWorkspaceMetadataFiles,
  type StudioEnginesOptions,
} from "./project-lifecycle.js";
import {
  AdoptVerifiedAssetToSessionRequestSchema,
  CancelActiveTurnRequestSchema,
  CreateProjectRequestSchema,
  DeleteProjectSkillRequestSchema,
  DeleteProviderSecretRequestSchema,
  DuplicateProjectRequestSchema,
  EnsureV1BootstrappedRequestSchema,
  ListProjectSkillsRequestSchema,
  OpenProjectRequestSchema,
  SaveProjectSkillRequestSchema,
  SettleDraftPreviewRequestSchema,
  SetEnginePluginEnabledRequestSchema,
  SetProviderSecretRequestSchema,
  StartDraftPreviewRequestSchema,
  StartLanPreviewRequestSchema,
  StartPreviewRequestSchema,
  StopDraftPreviewRequestSchema,
  SubmitRollbackRequestSchema,
  SubmitTuningSaveRequestSchema,
  type AdoptInlineGeneratedImageRequest,
  type AckStageRevisionRequest,
  type ApplyArtRecipeRequest,
  type ApplyArtRecipeResult,
  type CancelActiveTurnRequest,
  type CheckGodotDesktopTemplatesRequest,
  type CheckWorkspacePixelArtRequest,
  type CompactChatSessionRequest,
  type CompactChatSessionResult,
  type ConvertBlendToGlbRequest,
  type CreateCreatorCheckpointRequest,
  type CreateProjectRequest,
  type CreateStatefulShareBundleRequest,
  type CreateStatefulShareBundleResult,
  type DeleteProjectSkillRequest,
  type DeleteProviderSecretRequest,
  type DispatchEditCommandRequest,
  type DuplicateProjectRequest,
  type EnginePluginsResponse,
  type ExportTargetsGroupedResult,
  type FeelABReplayResult,
  type GetQualificationReportRequest,
  type ImportShareFeedbackRequest,
  type ImportShareFeedbackResult,
  type ListArtRecipesResult,
  type ListExportTargetsGroupedRequest,
  type PlanFastFirstPlayableRequest,
  type RunFeelABReplayRequest,
  type EnsureV1BootstrappedRequest,
  type ExportGodotDesktopRequest,
  type ExportGodotDesktopRpcResult,
  type ExportRevisionZipRequest,
  type ExportSingleFileHtmlRequest,
  type ExportSourceZipRequest,
  type ExportTargetPackageRequest,
  type ExportTargetPackageResult,
  type GenerateAndAdoptAssetRequest,
  type GenerateProcedural3DPropRequest,
  type GenerateTtsAssetRequest,
  type GetChatHistoryRequest,
  type GetCreatorSessionStateRequest,
  type GetProjectStorageStatsRequest,
  type GetRevisionEvidenceRequest,
  type GetRevisionSummaryRequest,
  type GetShareSummaryRequest,
  type ImportLocalAssetRequest,
  type InflateImageTo3DRequest,
  type LanPreviewSessionInfo,
  type ListInstalledPluginsRequest,
  type ListProjectSkillsRequest,
  type ListWorkspaceFilesRequest,
  type MarkRevisionPublishedRequest,
  type OpenProjectRequest,
  type PrepareSealedArtifactForCloudPublishRequest,
  type PrepareSealedArtifactForCloudPublishResult,
  type ProcessWorkspaceImageRequest,
  type PruneProjectCacheRequest,
  type ReadSealedArtifactEntriesRequest,
  type ReadSealedArtifactEntriesResult,
  type ReadWorkspaceFileRequest,
  type ReadWorkspaceMediaAssetRequest,
  type RedoEditCommandRequest,
  type RenameProjectRequest,
  type ResetChatSessionRequest,
  type ResolveDeclaredNaturalLanguageEditRequest,
  type ResolveExternalWorkspaceChangesRequest,
  type ResolveExternalWorkspaceChangesResult,
  type RunFullShipVerificationRequest,
  type RunFullShipVerificationRpcResult,
  type SaveProjectSkillRequest,
  type SetEnginePluginEnabledRequest,
  type SettleDraftPreviewRequest,
  type SetProviderSecretRequest,
  type StudioShareSummaryResult,
  type StartDraftPreviewRequest,
  type StartLanPreviewRequest,
  type StartPreviewRequest,
  type StopDraftPreviewRequest,
  type SubmitAgentTurnRequest,
  type UndoEditCommandRequest,
  type SubmitManualFileEditRequest,
  type SubmitPlanTurnRequest,
  type SubmitRollbackRequest,
  type SubmitTuningSaveRequest,
  type SynthesizeProceduralAudioRequest,
  type UpdateArtDirectionRequest,
  type UpdateLockedRulesRequest,
  type FetchAmbientCgPbrRequest,
  type SearchAmbientCgPbrRequest,
  type UseAssetFromLibraryRequest,
} from "./rpc.js";
import type { ExportArtifactZipResult } from "./zip-export.js";
import type { ExportSingleFileHtmlResult } from "./single-file-export.js";
import {
  buildUpdatedGodotEnginesOptions,
  checkGodotDesktopTemplatesOp,
  exportGodotDesktopOp,
} from "./host/godot-ops.js";
import {
  exportRevisionZipOp,
  exportSingleFileHtmlOp,
  exportSourceZipOp,
  exportTargetPackageOp,
  getShareSummaryOp,
  markRevisionPublishedOp,
  readSealedArtifactEntriesOp,
} from "./host/export-ops.js";
import { prepareSealedArtifactForCloudPublishOp } from "./host/cloud-publish-ops.js";
import {
  adoptInlineGeneratedImageOp,
  adoptVerifiedAssetToSessionOp,
  checkWorkspacePixelArtOp,
  convertBlendToGlbOp,
  fetchAmbientCgPbrOp,
  generateAndAdoptAssetOp,
  generateProcedural3DPropOp,
  generateTtsAssetOp,
  importAndAdoptLocalAssetOp,
  inflateImageTo3DOp,
  processWorkspaceImageOp,
  produceUiSkinOp,
  readWorkspaceMediaAssetOp,
  searchAmbientCgPbrOp,
  synthesizeProceduralAudioOp,
  useAssetFromLibraryOp,
  type AdoptVerifiedAssetToSessionRequest,
} from "./host/asset-ops.js";
import { clearUiSkinPreviews } from "./host/ui-skin-ops.js";
import {
  enhancePromptOp,
  handlePlaySessionActionOp,
  playtestCandidateWorkspaceOp,
  resolveHostToolSurface,
  runFullShipVerificationOp,
  simulateCandidateWorkspaceOp,
  submitAgentTurnOp,
  submitPlanTurnOp,
  toProjectSkillSummary,
  updateArtDirectionOp,
  updateLockedRulesOp,
} from "./host/turn-helpers.js";
import { registerPrepareOriginalClockSample } from "./host/turn-helpers/agent-turn.js";
import type { LiveGrowthMedia } from "./host/turn-helpers/live-growth-media.js";
import type { PrepareOriginalClockSample } from "./host/turn-helpers/live-growth-watcher.js";
import {
  compactChatSessionOp,
  deriveProjectPreviewPort,
  detectLanIpv4AddressesAsync,
  getChatHistoryOp,
  getProjectStorageStatsOp,
  getRevisionEvidenceOp,
  getRevisionSummaryOp,
  listInstalledPluginsOp,
  listWorkspaceFilesOp,
  pruneProjectCacheOp,
  readWorkspaceFileOp,
  renameProjectOp,
  resetChatSessionOp,
  resolveExternalWorkspaceChangesOp,
  submitManualFileEditOp,
  verifyActiveWorkspaceOp,
} from "./host/project-helpers.js";
import { MAX_IN_TURN_CANDIDATES } from "./host/types.js";
import type {
  ActiveTurnState,
  BootstrapState,
  DuplicateProjectResult,
  ExportSourceZipResult,
  ImagePreviewCandidateRecord,
  OpenProjectSession,
  PendingPlan,
  PendingProjectWrite,
  PreviewSessionInfo,
  RevisionDiffSummary,
  RunOrchestratedTurnParams,
  SequencedStudioEvent,
  SimulateGameRequest,
  StudioAssetWriteResult,
  StudioCandidatePlaytestResult,
  StudioCodingSessionFactoryParams,
  StudioHostOpsContext,
  StudioHostOptions,
  StudioImageProcessResult,
  StudioInflateImageTo3DResult,
  StudioMediaProviderHandle,
  StudioPlanTurnResult,
  StudioPlaySessionActionRequest,
  InteractiveTurnContext,
  BuiltInteractiveCandidate,
  StudioPlaySessionActionResult,
  StudioProcedural3DPropResult,
  StudioProceduralAudioResult,
  StudioProjectSnapshot,
  StudioRollbackResult,
  StudioTtsAssetResult,
  StudioTtsProvider,
  StudioUiSkinProduceResult,
  TtsPreviewCandidateRecord,
  UiSkinAdoptedRollbackRecord,
  UiSkinPreviewCandidateRecord,
  VerifiedInlineImageRecord,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceFileKind,
  WorkspaceMediaAssetPreview,
  WorkspaceMediaAssetVfxSummary,
} from "./host/types.js";

export { MAX_IN_TURN_CANDIDATES };
export type {
  BootstrapState,
  ActiveTurnState,
  PreviewSessionInfo,
  StudioProjectSnapshot,
  SequencedStudioEvent,
  StudioCandidatePlaytestResult,
  StudioPlanTurnResult,
  StudioPlaySessionActionRequest,
  StudioPlaySessionActionResult,
  StudioCodingSessionFactoryParams,
  StudioMediaProviderHandle,
  StudioTtsProvider,
  StudioTtsAssetResult,
  StudioAssetWriteResult,
  StudioImageProcessResult,
  StudioInflateImageTo3DResult,
  StudioProceduralAudioResult,
  StudioProcedural3DPropResult,
  StudioHostOptions,
  StudioRollbackResult,
  StudioUiSkinProduceResult,
  RevisionDiffSummary,
  WorkspaceFileKind,
  WorkspaceFileEntry,
  WorkspaceFileContent,
  WorkspaceMediaAssetPreview,
  WorkspaceMediaAssetVfxSummary,
  ExportSourceZipResult,
  DuplicateProjectResult,
};

/**
 * Pure-Node Studio Host service powering Press Make's desktop Workbench (run inside Electron's
 * trusted UtilityProcess or directly in unit/integration tests):
 * - Single active canonical project context per host instance
 * - Authoritative SQLite WAL ledger + CAS + cross-process lock coordination
 * - Zero-key v1 bootstrap with clear Draft / Verifying / Saved state transitions
 * - Hardened `desktop-preview` static server with per-mount random bridge nonce
 * - Clean pre-commit cancellation (`cancelled`) vs post-commit sync notice (`already_committed_syncing`)
 * - Local image import (`user-upload` provenance) & itch.io HTML5 ZIP export
 * - Narrow encrypted SecretStore boundary (settings never read raw API keys)
 */
type InteractiveCandidate = BuiltInteractiveCandidate & {
  ctx: OpenProjectSession;
  id: string;
  turnToken: string;
  order: number;
  casVersion: number;
  workerEpoch: number;
  previewReadyEmitted: boolean;
};

const MAX_IN_TURN_ARTIFACT_BYTES = 192 * 1024 * 1024;

const CreateProjectWithRecoverySchema = CreateProjectRequestSchema.extend({
  preparedRecovery: z.object({
    verifyOnly: z.boolean().optional(),
    projectId: z.string().min(1).max(128).optional(),
  }).strict().optional(),
});
type CreateProjectWithRecovery = z.input<typeof CreateProjectWithRecoverySchema> & CreateProjectRequest;

function preparedProjectError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

type StudioHostInitOptions = StudioHostOptions & {
  /** Optional explicit directory or SQLite file path for pre-project `prepare-original` telemetry. */
  prepareTelemetryDir?: string;
  /** Optional pre-configured `PrepareOriginalTelemetryStore` (primarily for tests). */
  prepareTelemetryStore?: PrepareOriginalTelemetryStore;
  /** Optional injectable cleanup callback for testing `prepare-original` temp cleanup failures. */
  prepareTelemetryCleanupFn?: (tmpRoot: string) => Promise<void>;
};

export class StudioHost {
  private readonly hostInstanceId = randomUUID();
  private readonly playtest: PlaytestExecutor;
  private readonly browserVerificationTransport?: StudioHostOptions["browserVerificationTransport"];
  private playSessionManager?: PlaySessionBackend;
  private playSessionManagerPromise: Promise<PlaySessionBackend> | undefined;
  private playSessionBuildsInFlight = 0;
  private readonly interactiveCandidates = new Map<string, InteractiveCandidate>();
  private readonly candidateTmpLeases = new Map<string, number>();
  private readonly deferredTmpDirCleanups = new Set<string>();
  private readonly candidateTmpPendingCleanup = new Set<Promise<void>>();
  private turnMedia: { ctx: OpenProjectSession; turnToken: string; media: LiveGrowthMedia } | null = null;
  private readonly activeTurnFenceCallbacks = new Set<() => void>();
  private readonly preparedIdeas = new Map<string, {
    brief: ReturnType<typeof prepareOriginalIdea>;
    expiresAt: number;
    workspaceDir?: string;
    operationId: string;
    clockSample: PrepareOriginalClockSample;
    telemetryLinkTemplate: Omit<ProjectPrepareOriginalTelemetryLink, "projectId" | "linkedAtUtc">;
  }>();
  private readonly prepareTelemetryStore: PrepareOriginalTelemetryStore;
  private readonly prepareTelemetryCleanupFn?: (tmpRoot: string) => Promise<void>;
  private readonly playSessionTmpDirs = new Map<string, string>();
  private readonly playSessionTmpPendingCleanup = new Set<Promise<void>>();
  private readonly simulateGame?: StudioHostOptions["simulateGame"];
  private readonly codingSessionFactory?: StudioHostOptions["codingSessionFactory"];
  private readonly mediaProviderFactory?: StudioHostOptions["mediaProviderFactory"];
  private readonly ttsProviderFactory?: StudioHostOptions["ttsProviderFactory"];
  private readonly secretStore: SecretStore;
  private readonly enginePluginRegistry: EnginePluginRegistry;
  private readonly libraryRoots: readonly string[];
  private readonly ambientCgCacheDir?: string;
  private readonly ambientCgFetch?: typeof fetch;
  private readonly driveHelperPath?: string;
  private readonly engineOptions?: Phaser2DEngineOptions;
  private enginesOptions?: StudioEnginesOptions;
  private readonly prebuiltSampleArtifact?: BuiltArtifact;
  private readonly externalStagingBaseDir?: string;
  private readonly mediaJobsDbPath?: string;
  private readonly studioSkillsDir?: string;
  private readonly pendingPlans = new Map<string, PendingPlan>();
  private readonly imagePreviewCandidates = new Map<string, ImagePreviewCandidateRecord>();
  private readonly uiSkinPreviewCandidates = new Map<string, UiSkinPreviewCandidateRecord>();
  private readonly uiSkinRollbackRecords = new Map<string, UiSkinAdoptedRollbackRecord>();
  private readonly ttsPreviewCandidates = new Map<string, TtsPreviewCandidateRecord>();

  private activeProject: OpenProjectSession | null = null;
  private readonly pendingWrites = new Set<PendingProjectWrite>();
  private pruningCache = false;
  private readonly closingProjects = new WeakSet<OpenProjectSession>();
  private activePreview: {
    server: SealedArtifactServer;
    info: PreviewSessionInfo;
    verifiedMetaSig?: string;
  } | null = null;
  private readonly verifiedSealedArtifactReceipts = new Map<
    string,
    {
      readonly manifest: BuiltArtifact["manifest"];
      readonly filesDir: string;
      readonly metaSig: string;
    }
  >();
  private readonly draftPreviewManager = new DraftPreviewManager();
  private activeLanPreview: {
    context: HostLanFeedbackPreviewContext;
    info: LanPreviewSessionInfo;
    projectSessionId: string;
    artifactDigestHex: string;
    expiryTimer?: NodeJS.Timeout;
  } | null = null;
  private activeTurnCtx: {
    state: ActiveTurnState;
    turnToken?: string;
    abortController: AbortController;
    settledPromise: Promise<TurnExecutionResult>;
  } | null = null;
  private bootstrapPromise: Promise<TurnExecutionResult> | null = null;
  private lifecycleChain: Promise<void> | null = null;
  private readonly verifiedInlineImages = new Map<string, VerifiedInlineImageRecord>();
  private previewChain: Promise<void> = Promise.resolve();
  private previewGeneration = 0;
  private lanPreviewChain: Promise<void> = Promise.resolve();
  private lanPreviewGeneration = 0;
  private previewGameServices: { projectSessionId: string; origin: string | null; sequence: number } | null = null;

  private eventSeq = 0;
  private sessionEpochCounter = 0;
  private activeCreatorSession: CreatorSession | null = null;
  private degradedCreatorSessionSnapshot: CreatorSessionSnapshot | null = null;
  private activeMediaContext: HostProjectMediaContext | null = null;
  private readonly shareFeedbackServices = new WeakMap<object, Promise<StatefulShareFeedbackService>>();
  private readonly latestSharedVerificationByRev = new Map<number, HostSharedVerificationResult>();
  private readonly compilationCache = new CompilationReceiptCache();
  private readonly listeners = new Set<(ev: SequencedStudioEvent) => void>();
  private readonly opsCtx: StudioHostOpsContext;
  private readonly creatorSessionBridge: HostCreatorSessionBridge;

  constructor(options: StudioHostInitOptions) {
    this.playtest = options.playtest;
    if (options.browserVerificationTransport) {
      this.browserVerificationTransport = options.browserVerificationTransport;
    }
    if (options.playSessionManager) this.playSessionManager = options.playSessionManager;
    if (options.simulateGame) this.simulateGame = options.simulateGame;
    if (options.codingSessionFactory) this.codingSessionFactory = options.codingSessionFactory;
    if (options.mediaProviderFactory) this.mediaProviderFactory = options.mediaProviderFactory;
    if (options.ttsProviderFactory) this.ttsProviderFactory = options.ttsProviderFactory;
    this.secretStore = options.secretStore ?? new InMemorySecretStore();
    this.enginePluginRegistry =
      options.enginePluginRegistry ?? createEnginePluginRegistry(options.initialEnabledEnginePlugins);
    this.libraryRoots = [...(options.libraryRoots ?? [])];
    if (options.ambientCgCacheDir) this.ambientCgCacheDir = options.ambientCgCacheDir;
    if (options.ambientCgFetch) this.ambientCgFetch = options.ambientCgFetch;
    if (options.engineOptions) this.engineOptions = options.engineOptions;
    if (options.enginesOptions) this.enginesOptions = options.enginesOptions;
    if (options.driveHelperPath) this.driveHelperPath = options.driveHelperPath;
    if (options.prebuiltSampleArtifact) {
      this.prebuiltSampleArtifact = options.prebuiltSampleArtifact;
    }
    if (options.externalStagingBaseDir) this.externalStagingBaseDir = options.externalStagingBaseDir;
    if (options.mediaJobsDbPath) this.mediaJobsDbPath = options.mediaJobsDbPath;
    if (options.prepareTelemetryCleanupFn) {
      this.prepareTelemetryCleanupFn = options.prepareTelemetryCleanupFn;
    }
    this.prepareTelemetryStore =
      options.prepareTelemetryStore ??
      new PrepareOriginalTelemetryStore({
        storagePath: resolvePrepareOriginalTelemetryDbPath({
          ...(options.prepareTelemetryDir ? { explicitPath: options.prepareTelemetryDir } : {}),
          ...(options.mediaJobsDbPath ? { mediaJobsDbPath: options.mediaJobsDbPath } : {}),
          hostInstanceId: this.hostInstanceId,
        }),
        hostInstanceId: this.hostInstanceId,
      });
    const defaultStudioSkillsDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../agent/skills",
    );
    if (options.studioSkillsDir) {
      this.studioSkillsDir = options.studioSkillsDir;
    } else if (existsSync(defaultStudioSkillsDir)) {
      this.studioSkillsDir = defaultStudioSkillsDir;
    }

    this.opsCtx = {
      playtest: this.playtest,
      ...(this.browserVerificationTransport
        ? { browserVerificationTransport: this.browserVerificationTransport }
        : {}),
      ...(this.simulateGame ? { simulateGame: this.simulateGame } : {}),
      ...(this.codingSessionFactory ? { codingSessionFactory: this.codingSessionFactory } : {}),
      ...(this.mediaProviderFactory ? { mediaProviderFactory: this.mediaProviderFactory } : {}),
      ...(this.ttsProviderFactory ? { ttsProviderFactory: this.ttsProviderFactory } : {}),
      libraryRoots: this.libraryRoots,
      ...(this.ambientCgCacheDir ? { ambientCgCacheDir: this.ambientCgCacheDir } : {}),
      ...(this.ambientCgFetch ? { ambientCgFetch: this.ambientCgFetch } : {}),
      ...(this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : {}),
      ...(this.externalStagingBaseDir ? { externalStagingBaseDir: this.externalStagingBaseDir } : {}),
      pendingPlans: this.pendingPlans,
      pendingWrites: this.pendingWrites,
      closingProjects: this.closingProjects,
      imagePreviewCandidates: this.imagePreviewCandidates,
      uiSkinPreviewCandidates: this.uiSkinPreviewCandidates,
      uiSkinRollbackRecords: this.uiSkinRollbackRecords,
      ttsPreviewCandidates: this.ttsPreviewCandidates,
      verifiedInlineImages: this.verifiedInlineImages,
      playSessionTmpDirs: this.playSessionTmpDirs,
      playSessionTmpPendingCleanup: this.playSessionTmpPendingCleanup,
      compilationCache: this.compilationCache,
      getActiveProject: () => this.activeProject,
      getCreatorSession: () => this.activeCreatorSession,
      getMediaContext: () => this.activeMediaContext,
      getActiveTurnCtx: () => this.activeTurnCtx,
      getActivePreviewInfo: () => this.activePreview?.info ?? null,
      getActiveLanPreviewInfo: () =>
        this.activeLanPreview
          ? {
              projectSessionId: this.activeLanPreview.projectSessionId,
              artifactDigestHex: this.activeLanPreview.artifactDigestHex,
              info: {
                ...this.activeLanPreview.info,
                allUrls: [...this.activeLanPreview.info.allUrls],
              },
            }
          : null,
      getBootstrapPromise: () => this.bootstrapPromise,
      getPruningCache: () => this.pruningCache,
      setPruningCache: (value) => { this.pruningCache = value; },
      getPlaySessionManager: () => this.playSessionManager,
      getOrCreatePlaySessionManager: () => this.getOrCreatePlaySessionManager(),
      getPlaySessionBuildsInFlight: () => this.playSessionBuildsInFlight,
      setPlaySessionBuildsInFlight: (value) => { this.playSessionBuildsInFlight = value; },
      cleanupPlaySessionTmpDir: (sessionId) => this.cleanupPlaySessionTmpDir(sessionId),
      closeAllPlaySessions: () => this.closeAllPlaySessions(),
      handlePlaySessionAction: (params, turnContext) =>
        this.handlePlaySessionAction(params, turnContext),
      retainInteractiveCandidate: (ctx, candidate) => this.retainInteractiveCandidate(ctx, candidate),
      offerInteractiveCandidate: (ctx, candidate) => this.offerInteractiveCandidate(ctx, candidate),
      discardInteractiveCandidate: (turnToken) => this.discardInteractiveCandidate(turnToken),
      registerTurnMedia: (ctx, turnToken, media) => this.registerTurnMedia(ctx, turnToken, media),
      acquireTurnMedia: (ctx, turnToken, relPath, ref) => this.acquireTurnMedia(ctx, turnToken, relPath, ref),
      registerTurnFence: (cb) => this.registerTurnFence(cb),
      requireProject: () => this.requireProject(),
      assertNotClosing: (ctx) => this.assertNotClosing(ctx),
      assertMatchingProjectId: (ctx, projectId, sessionId) =>
        this.assertMatchingProjectId(ctx, projectId, sessionId),
      refreshBusyFlag: (ctx) => this.refreshBusyFlag(ctx),
      emit: (event, attemptId, turnToken) => this.emit(event, attemptId, turnToken),
      withPreviewLock: (fn) => this.withPreviewLock(fn),
      trackMaintenanceOp: (ctx, run) => this.trackMaintenanceOp(ctx, run),
      safeReleaseMaintenanceLease: (ctx, leaseId) => this.safeReleaseMaintenanceLease(ctx, leaseId),
      trackProjectWrite: (ctx, turnToken, run) => this.trackProjectWrite(ctx, turnToken, run),
      addProtectedFailedCandidates: (ctx, protectedSourceRevs) =>
        this.addProtectedFailedCandidates(ctx, protectedSourceRevs),
      getProjectState: () => this.getProjectState(),
      buildProjectSnapshot: (ctx, meta) => this.buildProjectSnapshot(ctx, meta),
      loadVerifiedBuiltArtifact: (ctx, rev, opts) => this.loadVerifiedBuiltArtifact(ctx, rev, opts),
      listSkillsForProject: (ctx) => this.listSkillsForProject(ctx),
      resolveCurrentSourceRev: (ctx) => this.resolveCurrentSourceRev(ctx),
      verifyActiveWorkspace: (ctx, baselineSourceRev, signal, edits) =>
        verifyActiveWorkspaceOp(ctx, baselineSourceRev, signal, edits),
      runOrchestratedTurn: (params) => this.runOrchestratedTurn(params),
    };

    this.creatorSessionBridge = {
      assertWritable: (ctx) => {
        if (this.pruningCache || ctx.needsRepair || this.refreshBusyFlag(ctx) || this.activeTurnCtx ||
            [...this.pendingWrites].some(write => write.ctx === ctx && write.writesProject)) {
          throw new Error("CreatorSession is read-only while project repair or another write is pending");
        }
      },
      runCheckpoint: (ctx, task) => this.trackProjectWrite(ctx, undefined, async () => {
        const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
        try { return await task(); }
        finally { this.safeReleaseMaintenanceLease(ctx, lease.leaseId); }
      }),
      requireProject: () => this.requireProject(),
      assertNotClosing: (ctx) => this.assertNotClosing(ctx),
      assertMatchingProjectId: (ctx, projectId, sessionId) =>
        this.assertMatchingProjectId(ctx, projectId, sessionId),
      requireCreatorSession: () => {
        if (!this.activeCreatorSession || this.activeCreatorSession.isClosed()) {
          const degradedHandoff = this.degradedCreatorSessionSnapshot?.postCommitHandoff;
          if (degradedHandoff?.status === "reopen_failed" || degradedHandoff?.reason) {
            const degradedReason = degradedHandoff.reason?.trim();
            throw new Error(
              degradedReason
                ? `CreatorSession is unavailable after commit (${degradedReason})`
                : "CreatorSession is unavailable after commit",
            );
          }
          throw new Error("No active CreatorSession is currently open");
        }
        return this.activeCreatorSession;
      },
      getDegradedSessionSnapshot: (ctx) =>
        this.degradedCreatorSessionSnapshot &&
        this.degradedCreatorSessionSnapshot.projectId === ctx.project.projectId &&
        this.degradedCreatorSessionSnapshot.projectSessionId === ctx.projectSessionId
          ? this.degradedCreatorSessionSnapshot
          : null,
      getMediaContext: () => this.activeMediaContext,
      submitTuningSave: (req) => this.submitTuningSave(req),
      promoteDocumentToRevision: async ({ ctx, session, documentRevision, tuningPatch, editableDocument, turnToken }) => {
        const proj = ctx.ledger.getProject(ctx.project.projectId);
        if (!proj) throw new Error("Project missing from ledger");
        const expectedRevision = proj.pointers.previewRev ?? 0;
        return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
          const baselineSourceRev = expectedRevision > 0
            ? ctx.ledger.getRevision(ctx.project.projectId, expectedRevision)?.sourceRev
            : ctx.ledger.getProjectSyncState(ctx.project.projectId)?.baselineSourceRev ??
              (await ctx.store.snapshotSource(ctx.canonicalWorkspaceDir, abortController.signal)).sourceRev;
          if (!baselineSourceRev) throw new Error("Cannot resolve source for checkpoint promotion");
          const { applyVerifiedAssets } = await preparePromotedAssetSlotSync({
            ctx,
            baselineSourceRev,
            slots: editableDocument?.assetSlots ?? [],
            uiSkinDescriptors: editableDocument?.uiSkinDescriptors,
            mediaContext: this.activeMediaContext,
          });
          return this.runOrchestratedTurn({
            ctx,
            kind: "tune_apply",
            turnToken,
            abortController,
            creatorPromotion: { session, documentRevision },
            ...(applyVerifiedAssets ? { applyReadyDirectorArtwork: applyVerifiedAssets } : {}),
            command: {
              commandId: `studio-doc-promote-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision,
              expectedCasVersion: proj.pointers.casVersion,
              workerEpoch: proj.pointers.workerEpoch,
              kind: "tune_apply",
              tuningPatch,
              ...(editableDocument ? { editableDocument } : {}),
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            },
          });
        });
      },
    };
  }

  setGodotPath(godotPath?: string, templatesFolder?: string): void {
    this.enginesOptions = buildUpdatedGodotEnginesOptions(this.enginesOptions, godotPath, templatesFolder);
    // Immediately refresh active Godot 4 adapter so saved path takes effect without reopening!
    if (this.activeProject && this.activeProject.project.engineId === "godot-4") {
      this.activeProject.engine = createStudioEngineAdapter("godot-4", {
        ...(this.engineOptions ? { engineOptions: this.engineOptions } : {}),
        ...(this.enginesOptions ? { enginesOptions: this.enginesOptions } : {}),
      });
    }
  }

  private async withLifecycleLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lifecycleChain;
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.lifecycleChain = tail;
    await prev;
    try {
      return await fn();
    } finally {
      if (this.lifecycleChain === tail) this.lifecycleChain = null;
      release();
    }
  }

  private async withPreviewLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.previewChain;
    let release!: () => void;
    this.previewChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async withLanPreviewLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lanPreviewChain;
    let release!: () => void;
    this.lanPreviewChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private recordFailedCandidateSourceRev(ctx: OpenProjectSession, sourceRev: string): void {
    const list = ctx.recentFailedCandidateSourceRevs ?? [];
    const filtered = list.filter((rev) => rev !== sourceRev);
    filtered.push(sourceRev);
    if (filtered.length > 16) {
      filtered.splice(0, filtered.length - 16);
    }
    ctx.recentFailedCandidateSourceRevs = filtered;
  }

  private async addProtectedFailedCandidates(
    ctx: OpenProjectSession,
    protectedSourceRevs: Set<string>,
  ): Promise<void> {
    const list = new Set([
      ...(ctx.recentFailedCandidateSourceRevs ?? []),
      ...ctx.ledger.listRecentLockedCandidateSourceRevs(ctx.project.projectId),
      ...ctx.ledger.listRecentResumableCandidateSourceRevs(ctx.project.projectId),
    ]);
    if (!list.size) return;
    const surviving: string[] = [];
    for (const rev of list) {
      try {
        await ctx.store.verifySealedSource(rev);
        protectedSourceRevs.add(rev);
        surviving.push(rev);
      } catch {
        // Skip any externally deleted/corrupted candidate so fail-closed blob GC is never wedged.
      }
    }
    ctx.recentFailedCandidateSourceRevs = surviving;
  }

  private assertMatchingProjectId(
    ctx: OpenProjectSession,
    requestedProjectId: string,
    requestedSessionId?: string,
  ): void {
    if (!requestedProjectId || requestedProjectId !== ctx.project.projectId) {
      throw new Error(
        `Project handle mismatch: requested "${requestedProjectId}", active project is "${ctx.project.projectId}"`,
      );
    }
    if (requestedSessionId !== undefined && requestedSessionId !== ctx.projectSessionId) {
      throw new Error(`Project session has changed for "${requestedProjectId}"`);
    }
  }

  private assertNotClosing(ctx: OpenProjectSession): void {
    if (this.activeProject !== ctx || this.closingProjects.has(ctx)) {
      throw new Error(
        `Project "${ctx.project.projectId}" is closing or switching; cannot start a new operation`,
      );
    }
  }

  subscribe(listener: (ev: SequencedStudioEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(
    event: SequencedStudioEvent["event"],
    attemptId?: string,
    turnToken?: string,
  ): SequencedStudioEvent {
    const wrapped: SequencedStudioEvent = {
      seq: ++this.eventSeq,
      projectId: this.activeProject?.project.projectId ?? null,
      projectSessionId: this.activeProject?.projectSessionId ?? null,
      ...(attemptId ? { attemptId } : {}),
      ...(turnToken ? { turnToken } : {}),
      timestamp: new Date().toISOString(),
      event,
    };
    for (const fn of this.listeners) {
      try {
        fn(wrapped);
      } catch {
        // Isolate subscriber errors from host state machine
      }
    }
    return wrapped;
  }

  private requireProject(): OpenProjectSession {
    if (!this.activeProject) {
      throw new Error("No active Press Make project is open");
    }
    return this.activeProject;
  }

  private computeBootstrapState(ctx: OpenProjectSession): BootstrapState {
    if (ctx.needsRepair) return "needs_repair";
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) return "needs_repair";
    if (proj.pointers.previewRev !== null) return "ready";
    if (this.bootstrapPromise || this.activeTurnCtx?.state.kind === "create") {
      return "bootstrapping_v1";
    }
    return "uninitialized";
  }

  private refreshBusyFlag(ctx: OpenProjectSession): boolean {
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    if (!sync || sync.activeAttemptId === null) {
      ctx.busyByOtherProcess = false;
      return false;
    }
    if (this.activeTurnCtx && this.activeTurnCtx.state.attemptId === sync.activeAttemptId) {
      ctx.busyByOtherProcess = false;
      return false;
    }
    const otherLive =
      sync.activeOwnerPid !== null &&
      sync.activeOwnerPid !== process.pid &&
      isProcessAlive(sync.activeOwnerPid);
    ctx.busyByOtherProcess = otherLive;
    return otherLive;
  }

  getEnginePlugins(): EnginePluginsResponse {
    return {
      plugins: this.enginePluginRegistry.listPlugins(),
      enabledPlugins: this.enginePluginRegistry.getState().enabledPlugins,
    };
  }

  setEnginePluginEnabled(rawReq: SetEnginePluginEnabledRequest): EnginePluginsResponse {
    const req = SetEnginePluginEnabledRequestSchema.parse(rawReq);
    const state = this.enginePluginRegistry.setPluginEnabled(req.pluginId, req.enabled);
    return {
      plugins: this.enginePluginRegistry.listPlugins(),
      enabledPlugins: state.enabledPlugins,
    };
  }

  async getOnboardingCapabilities(
    overrides?: ComputeOnboardingCapabilitiesInput,
  ): Promise<StudioOnboardingCapabilities> {
    const allSecrets = await this.secretStore.listConfiguredProviders();
    const configuredAiProviders = allSecrets.filter((id) => !isDeployCredentialId(id));
    const configuredDeployProviders = allSecrets.filter((id) => isDeployCredentialId(id));
    return computeOnboardingCapabilities({
      configuredAiProviders,
      configuredDeployProviders,
      godotEnabled: this.enginePluginRegistry.isEngineEnabled("godot-4"),
      activeProjectEngineId: this.activeProject?.project.engineId ?? null,
      ...overrides,
    });
  }

  async getHostStatus(): Promise<{
    hasActiveProject: boolean;
    activeProjectId: string | null;
    activeWorkspaceDir: string | null;
    playtestSuiteVersion: string;
    encryptionAvailable: boolean;
    configuredProviders: string[];
    enginePlugins: EnginePluginsResponse;
    hostInstanceId: string;
  }> {
    return {
      hasActiveProject: this.activeProject !== null,
      activeProjectId: this.activeProject?.project.projectId ?? null,
      activeWorkspaceDir: this.activeProject?.canonicalWorkspaceDir ?? null,
      playtestSuiteVersion: this.playtest.suiteVersion,
      encryptionAvailable: await this.secretStore.isEncryptionAvailable(),
      configuredProviders: await this.listConfiguredProviders(),
      enginePlugins: this.getEnginePlugins(),
      hostInstanceId: this.hostInstanceId,
    };
  }

  private async inspectPreparedTargetDir(
    targetDir: string,
    expected: { engineId: string | undefined; initialPrompt: string; projectId?: string },
  ) {
    const unverified = () => preparedProjectError(
      "PREPARED_PROJECT_DISK_UNVERIFIED",
      "无法确认目标目录的落盘状态，已暂停建项以避免覆盖。",
    );
    let absDir: string;
    try {
      absDir = await assertLocalNonNetworkRootAsync(targetDir, {
        ...(this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : {}),
      });
      await assertNoSymlinkPath(absDir, { leaf: "directory", allowMissing: true });
    } catch {
      throw unverified();
    }
    try {
      if ((await readdir(absDir)).every((entry) => entry === ".DS_Store")) return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw unverified();
    }

    const incomplete = () => preparedProjectError(
      "PREPARED_PROJECT_INCOMPLETE",
      "检测到目标目录的项目不完整或无法验证，已保留现场并暂停建项。",
    );
    let disk;
    try {
      const canonicalDir = await realpath(absDir);
      await assertLocalNonNetworkRootAsync(canonicalDir, {
        ...(this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : {}),
      });
      const metaDir = path.join(canonicalDir, META_DIR_NAME);
      const projectJson = path.join(metaDir, PROJECT_JSON);
      const ledgerPath = path.join(metaDir, "ledger.sqlite");
      await assertNoSymlinkPath(projectJson, { leaf: "file" });
      await assertNoSymlinkPath(ledgerPath, { leaf: "file" });
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        await assertNoSymlinkPath(ledgerPath + suffix, { leaf: "file", allowMissing: true });
      }
      if ((await lstat(ledgerPath)).size === 0) throw incomplete();
      const meta = JSON.parse(await readFile(projectJson, "utf8")) as {
        projectId?: string;
        engineId?: string;
        skeletonId?: string;
        preparedOriginal?: boolean;
      };
      if (typeof meta?.projectId !== "string" || !meta.projectId.trim() || !meta.engineId || !meta.skeletonId) {
        throw incomplete();
      }

      // Inspect the ledger and sealed source before normal open can recover the working
      // files or displace the active project. The working copy may contain local edits.
      const db = new DatabaseSync(ledgerPath, { readOnly: true });
      let row;
      try {
        row = db.prepare(`
          SELECT projects.engine_id AS engineId, projects.skeleton_id AS skeletonId,
            projects.preview_rev AS previewRev, projects.baseline_session_json AS baselineSession,
            CASE WHEN projects.preview_rev IS NULL THEN projects.baseline_source_rev
                 ELSE revisions.source_rev END AS sourceRev
          FROM projects LEFT JOIN revisions ON revisions.project_id = projects.project_id
            AND revisions.revision = projects.preview_rev
          WHERE projects.project_id = ?
        `).get(meta.projectId);
      } finally {
        db.close();
      }
      if (!row || typeof row.sourceRev !== "string") throw incomplete();
      const store = new LocalCasStore(path.join(metaDir, "cas"));
      const constraints = await readDesignConstraintsFromSourceRev(store, row.sourceRev);
      if (!constraints?.creatorRequest) throw incomplete();
      if (row.previewRev === null) {
        if (typeof row.baselineSession !== "string" || !constraints.firstPlayablePrompt) throw incomplete();
        SessionSnapshotSchema.parse(JSON.parse(row.baselineSession));
        await store.verifySealedSource(row.sourceRev);
      }
      disk = { canonicalDir, projectId: meta.projectId, meta, row, constraints };
    } catch {
      throw incomplete();
    }

    const { canonicalDir, projectId, meta, row, constraints } = disk;
    if (
      meta.preparedOriginal !== true || meta.skeletonId !== "blank" || row.skeletonId !== "blank" ||
      meta.engineId !== expected.engineId || row.engineId !== expected.engineId || constraints.engineId !== expected.engineId ||
      constraints.creatorRequest !== expected.initialPrompt ||
      (expected.projectId && projectId !== expected.projectId)
    ) {
      throw preparedProjectError("PREPARED_PROJECT_MISMATCH", "目标目录的项目与当前创意、引擎或身份不匹配，已暂停建项。");
    }
    return { canonicalDir, projectId, previewRev: row.previewRev, constraints };
  }

  async createProject(rawReq: CreateProjectWithRecovery): Promise<StudioProjectSnapshot> {
    const req = CreateProjectWithRecoverySchema.parse(rawReq);
    if (req.preparedRecovery && !req.preparationId) {
      throw new Error("Prepared original recovery requires a plan");
    }
    if (!req.preparationId && !this.lifecycleChain && this.activeProject) {
      this.closingProjects.add(this.activeProject);
    }
    return this.withLifecycleLock(async () => {
      let preparation = req.preparationId ? this.preparedIdeas.get(req.preparationId) : undefined;
      if (req.preparationId) {
        if (req.skeletonId !== "blank" || req.autoBootstrapV1 || !req.initialPrompt) {
          throw preparedProjectError("PREPARED_PROJECT_MISMATCH", "建项请求与原创游戏方案不匹配。");
        }
        if (preparation && (preparation.brief.originalPrompt !== req.initialPrompt ||
            req.engineId !== preparation.brief.engineId)) {
          throw preparedProjectError("PREPARED_PROJECT_MISMATCH", "建项请求与原创游戏方案不匹配。");
        }
        const disk = await this.inspectPreparedTargetDir(req.targetDir, {
          engineId: req.engineId,
          initialPrompt: req.initialPrompt,
          ...(req.preparedRecovery?.projectId ? { projectId: req.preparedRecovery.projectId } : {}),
        });
        if (disk) {
          if (preparation?.workspaceDir && preparation.workspaceDir !== disk.canonicalDir) {
            throw preparedProjectError("PREPARED_PROJECT_MISMATCH", "这份方案已用于另一个项目。");
          }
          const alreadyOpen = this.activeProject?.canonicalWorkspaceDir === disk.canonicalDir;
          try {
            const snap = alreadyOpen ? await this.getProjectState() : await this.openProjectUnlocked({
              projectDir: disk.canonicalDir,
              autoBootstrapV1: false,
            });
            if (snap.needsRepair || snap.project.projectId !== disk.projectId ||
                snap.project.engineId !== req.engineId || !snap.project.preparedOriginal ||
                snap.pointers.previewRev !== disk.previewRev) {
              throw new Error("Prepared project changed during open");
            }
            if (preparation?.workspaceDir === snap.workspaceDir) {
              if (this.activeProject?.project.projectId === snap.project.projectId) {
                this.linkPreparedIdeaTelemetryToProject(preparation, req.preparationId, this.activeProject, true);
              }
            }
            return snap.pointers.previewRev === null ? { ...snap, constraints: disk.constraints } : snap;
          } catch {
            if (!alreadyOpen && this.activeProject?.canonicalWorkspaceDir === disk.canonicalDir) {
              await this.closeProjectUnlocked();
            }
            throw preparedProjectError("PREPARED_PROJECT_INCOMPLETE", "目标项目已保存，但无法验证或打开，已暂停建项。");
          }
        }

        if (req.preparedRecovery?.projectId || preparation?.workspaceDir) {
          throw preparedProjectError("PREPARED_PROJECT_MISSING", "无法确认原项目的落盘状态，请检查原目录。");
        }
        preparation = this.preparedIdeas.get(req.preparationId);
        if (req.preparedRecovery?.verifyOnly || !preparation || preparation.expiresAt <= Date.now()) {
          throw preparedProjectError("PREPARATION_EXPIRED", "目标目录尚未建项，游戏方案需要重新准备。");
        }
        if (preparation.brief.engineId === "godot-4") {
          const engine = createStudioEngineAdapter("godot-4", this.enginesOptions ? { enginesOptions: this.enginesOptions } : {});
          const status = await engine.detectEnvironment?.();
          if (!status?.available) throw new Error("当前创意指定了 Godot，安装或配置 Godot 后即可继续。");
        }
      }

      if (this.activeProject) this.closingProjects.add(this.activeProject);
      await this.closeProjectUnlocked();

      const created = await initStudioProject({
        targetDir: req.targetDir,
        name: req.name,
        ...(req.engineId ? { engineId: req.engineId } : {}),
        ...(req.skeletonId ? { skeletonId: req.skeletonId } : {}),
        ...(req.initialPrompt ? { initialPrompt: req.initialPrompt } : {}),
        ...(preparation ? { preparedOriginal: {
          expandedPrompt: preparation.brief.enhancedPrompt,
          ...(preparation.brief.direction ? { direction: preparation.brief.direction } : {}),
        } } : {}),
        playtestSuiteVersion: this.playtest.suiteVersion,
        ...(this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : {}),
        ...(this.engineOptions ? { engineOptions: this.engineOptions } : {}),
        ...(this.enginesOptions ? { enginesOptions: this.enginesOptions } : {}),
      });

      if (preparation) preparation.workspaceDir = created.canonicalWorkspaceDir;
      const openedSnap = await this.openProjectUnlocked({
        projectDir: created.canonicalWorkspaceDir,
        autoBootstrapV1: req.autoBootstrapV1,
      });
      if (
        preparation &&
        req.preparationId &&
        this.activeProject &&
        this.activeProject.project.projectId === openedSnap.project.projectId
      ) {
        this.linkPreparedIdeaTelemetryToProject(preparation, req.preparationId, this.activeProject);
      }
      return openedSnap;
    });
  }

  private linkPreparedIdeaTelemetryToProject(
    preparation: {
      operationId: string;
      clockSample: PrepareOriginalClockSample;
      telemetryLinkTemplate: Omit<ProjectPrepareOriginalTelemetryLink, "projectId" | "linkedAtUtc">;
    },
    preparationId: string,
    ctx: OpenProjectSession,
    cacheHit = false,
  ): void {
    try {
      registerPrepareOriginalClockSample(ctx.project.projectId, preparation.clockSample);
      ctx.ledger.recordPrepareOriginalLink({
        ...preparation.telemetryLinkTemplate,
        projectId: ctx.project.projectId,
        linkedAtUtc: new Date().toISOString(),
      });
      const link = ctx.ledger.listPrepareOriginalLinks(ctx.project.projectId)
        .find((entry) => entry.preparationId === preparationId && entry.operationId === preparation.operationId);
      if (link) this.syncPrepareOriginalLink(link, cacheHit);
    } catch {
      // Telemetry linkage failure must never block project creation or recovery.
    }
  }

  private syncPrepareOriginalLink(link: ProjectPrepareOriginalTelemetryLink, cacheHit = false): void {
    this.prepareTelemetryStore.markLinkedToProject(
      link.operationId, link.preparationId, link.projectId, link.linkedAtUtc, cacheHit,
    );
    if (link.firstAttemptId) {
      this.prepareTelemetryStore.attachFirstTurnAttempt(link.operationId, link.projectId, link.firstAttemptId);
    }
  }

  private async prevalidateOpenProjectDir(projectDir: string): Promise<void> {
    const absDir = await assertLocalNonNetworkRootAsync(projectDir, {
      ...(this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : {}),
    });
    await assertNoSymlinkPath(absDir, { leaf: "directory" });
    const metaDir = path.join(absDir, ".pressmake");
    await assertNoSymlinkPath(metaDir, { leaf: "directory" });
    const projFile = path.join(metaDir, "project.json");
    await assertNoSymlinkPath(projFile, { leaf: "file" });
    const raw = await readFile(projFile, "utf8");
    const parsed = JSON.parse(raw) as { projectId?: unknown };
    if (typeof parsed?.projectId !== "string" || !parsed.projectId) {
      throw new Error(`Invalid Press Make project metadata in "${projFile}"`);
    }
    const ledgerFile = path.join(metaDir, "ledger.sqlite");
    await assertNoSymlinkPath(ledgerFile, { leaf: "file" });
  }

  async openProject(rawReq: OpenProjectRequest): Promise<StudioProjectSnapshot> {
    const req = OpenProjectRequestSchema.parse(rawReq);
    return this.withLifecycleLock(async () => {
      await this.prevalidateOpenProjectDir(req.projectDir);
      return this.openProjectUnlocked(req);
    });
  }

  private async openProjectUnlocked(req: OpenProjectRequest): Promise<StudioProjectSnapshot> {
    await this.closeProjectUnlocked();

    const opened = await openStudioProject({
      projectDir: req.projectDir,
      playtest: this.playtest,
      ...(this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : {}),
      ...(this.engineOptions ? { engineOptions: this.engineOptions } : {}),
      ...(this.enginesOptions ? { enginesOptions: this.enginesOptions } : {}),
    });
    this.enginePluginRegistry.ensureEnabledForProject(opened.project.engineId);
    this.activeProject = { ...opened, projectSessionId: randomUUID() };
    if (opened.project.preparedOriginal) {
      try {
        const link = opened.ledger.listPrepareOriginalLinks(opened.project.projectId).at(-1);
        if (link) this.syncPrepareOriginalLink(link);
      } catch {
        // A project can be opened even if telemetry synchronization fails.
      }
    }
    try {
      this.activeMediaContext = createHostProjectMediaContext(
        this.activeProject,
        this.mediaJobsDbPath ? { mediaJobsDbPath: this.mediaJobsDbPath } : undefined,
      );
      const creatorIdentity = {
        projectId: opened.project.projectId,
        projectSessionId: this.activeProject.projectSessionId,
        engineId: opened.project.engineId,
        ...(opened.project.skeletonId ? { skeletonId: opened.project.skeletonId } : {}),
      };
      const epoch = ++this.sessionEpochCounter;
      try {
        const ctx = this.activeProject;
        this.activeCreatorSession = await openHostCreatorSession({
          ...creatorIdentity,
          workspaceDir: opened.canonicalWorkspaceDir,
          projectSessionEpoch: epoch,
          syncWorkspaceConfig: false,
          mediaContext: this.activeMediaContext,
          acquireArchiveLease: () => {
            const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
            return () => this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown creator session error";
        const committedRevision = opened.ledger.getProjectSyncState(opened.project.projectId)?.previewRev ?? null;
        console.warn("[studio-host] creator session unavailable on project open", { projectId: opened.project.projectId, committedRevision, error: message });
        this.degradedCreatorSessionSnapshot = buildUnavailableCreatorSessionSnapshot(creatorIdentity, epoch, {
          status: "reopen_failed",
          committedRevision,
          conflicts: [],
          replayedParamKeys: [],
          replayedStepCount: 0,
          reason: `Creator session recovery failed during project open. ${message}`.slice(0, 500),
          recordedAt: new Date().toISOString(),
        });
      }
      const projRow = opened.ledger.getProject(opened.project.projectId);
      if (
        req.autoBootstrapV1 &&
        opened.project.skeletonId !== "blank" &&
        !opened.needsRepair &&
        !opened.busyByOtherProcess &&
        projRow &&
        projRow.pointers.previewRev === null
      ) {
        void this.ensureV1Bootstrapped({ projectId: opened.project.projectId }).catch(() => {
          // Reflected in authoritative ledger/events
        });
      }

      const snap = await this.getProjectState();
      this.emit({
        type: "project_state_changed",
        bootstrapState: snap.bootstrapState,
        previewRev: snap.pointers.previewRev,
        casVersion: snap.pointers.casVersion,
      });
      return snap;
    } catch (err) {
      await this.closeProjectUnlocked();
      throw err;
    }
  }

  async closeProject(): Promise<void> {
    this.draftPreviewManager.cancelPending(this.activeProject?.projectSessionId);
    if (!this.lifecycleChain && this.activeProject) {
      this.closingProjects.add(this.activeProject);
    }
    return this.withLifecycleLock(() => this.closeProjectUnlocked());
  }

  private async closeProjectUnlocked(): Promise<void> {
    const ctx = this.activeProject;
    if (ctx) this.closingProjects.add(ctx);
    this.fenceActiveTurnCallbacks();
    const previewStopped = this.stopPreview();
    const lanStopped = this.stopLanPreview();
    this.pendingPlans.clear();
    this.ttsPreviewCandidates.clear();
    this.imagePreviewCandidates.clear();
    this.activeCreatorSession?.close();
    await this.activeCreatorSession?.drain();
    this.activeCreatorSession = null;
    this.degradedCreatorSessionSnapshot = null;
    if (ctx) {
      const active = this.activeTurnCtx;
      const pending = [...this.pendingWrites].filter((write) => write.ctx === ctx);
      for (const write of pending) {
        if (active?.abortController !== write.abortController || !active.state.sqlCommitted) {
          write.abortController.abort();
        }
      }
      await Promise.allSettled([
        ...pending.map((write) => write.settledPromise),
        ...(active ? [active.settledPromise] : []),
        ...(this.bootstrapPromise ? [this.bootstrapPromise] : []),
      ]);
      await clearUiSkinPreviews(this.opsCtx, ctx);
    }
    this.activeMediaContext?.close();
    this.activeMediaContext = null;
    this.turnMedia = null;
    this.latestSharedVerificationByRev.clear();
    this.verifiedSealedArtifactReceipts.clear();

    try {
      await Promise.allSettled([
        previewStopped,
        lanStopped,
        this.discardInteractiveCandidateAsync(),
        this.closeAllPlaySessions(),
        this.compilationCache.dispose(),
      ]);
      await Promise.allSettled([...this.candidateTmpPendingCleanup]);
    } finally {
      if (ctx) {
        if (ctx.draftPreview) {
          await rm(ctx.draftPreview.outDir, { recursive: true, force: true }).catch(() => {});
          delete ctx.draftPreview;
        }
        try {
          await ctx.directorMediaBridge?.close();
          ctx.ledger.close();
        } finally {
          this.activeProject = null;
        }
      }
    }
  }

  private trackMaintenanceOp<T>(
    ctx: OpenProjectSession,
    run: (controller: AbortController) => Promise<T>,
    opts?: { turnToken?: string; writesProject?: boolean },
  ): Promise<T> {
    this.assertNotClosing(ctx);
    if (opts?.turnToken && [...this.pendingWrites].some((write) => write.turnToken === opts.turnToken)) {
      throw new Error(`Turn token "${opts.turnToken}" is already active`);
    }
    const abortController = new AbortController();
    const runPromise = Promise.resolve().then(() => {
      abortController.signal.throwIfAborted();
      this.assertNotClosing(ctx);
      return run(abortController);
    });
    const write: PendingProjectWrite = {
      ctx,
      turnToken: opts?.turnToken,
      ...(opts?.writesProject ? { writesProject: true } : {}),
      abortController,
      settledPromise: runPromise.then(() => undefined, () => undefined),
    };
    this.pendingWrites.add(write);
    return runPromise.finally(() => {
      this.pendingWrites.delete(write);
    });
  }

  private safeReleaseMaintenanceLease(ctx: OpenProjectSession, leaseId: string): void {
    try {
      ctx.ledger.releaseMaintenanceLease(ctx.project.projectId, leaseId);
    } catch {
      // ignore if ledger already closed during fatal teardown
    }
  }

  private trackProjectWrite<T = TurnExecutionResult>(
    ctx: OpenProjectSession,
    turnToken: string | undefined,
    run: (controller: AbortController) => Promise<T>,
  ): Promise<T> {
    this.assertNotClosing(ctx);
    if (this.pruningCache) {
      throw new Error("Cannot start write while project cache cleanup is running");
    }
    if (turnToken && [...this.pendingWrites].some((write) => write.turnToken === turnToken)) {
      throw new Error(`Turn token "${turnToken}" is already active`);
    }
    const abortController = new AbortController();
    const settledPromise = Promise.resolve().then(() => {
      abortController.signal.throwIfAborted();
      this.assertNotClosing(ctx);
      return run(abortController);
    }).finally(() => this.pendingWrites.delete(write));
    const write: PendingProjectWrite = { ctx, turnToken, abortController, settledPromise, writesProject: true };
    this.pendingWrites.add(write);
    return settledPromise;
  }

  async ensureV1Bootstrapped(
    rawReq: EnsureV1BootstrappedRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult | null> {
    const req = EnsureV1BootstrappedRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.needsRepair) {
      throw new Error(`Cannot bootstrap v1: project needs repair (${ctx.repairReason ?? "unknown"})`);
    }
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) throw new Error("Project missing from ledger");
    if (proj.pointers.previewRev !== null) {
      return null;
    }
    if (this.bootstrapPromise) {
      return this.bootstrapPromise;
    }

    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    const promise = this.trackProjectWrite(ctx, turnToken, (abortController) => this.runOrchestratedTurn({
      ctx,
      kind: "create",
      turnToken,
      abortController,
      command: {
        commandId: `studio-bootstrap-v1-${randomUUID().slice(0, 8)}`,
        projectId: ctx.project.projectId,
        expectedRevision: 0,
        expectedCasVersion: proj.pointers.casVersion,
        workerEpoch: proj.pointers.workerEpoch,
        kind: "create",
        prompt: `Initialize verified v1 for ${ctx.project.name}`,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    })).finally(() => {
      if (this.bootstrapPromise === promise) {
        this.bootstrapPromise = null;
      }
    });

    this.bootstrapPromise = promise;
    return promise;
  }

  async getProjectState(): Promise<StudioProjectSnapshot> {
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    const meta = await readWorkspaceMetadataFiles(ctx.canonicalWorkspaceDir);
    this.assertNotClosing(ctx);
    return this.buildProjectSnapshot(ctx, meta);
  }

  private buildProjectSnapshot(
    ctx: OpenProjectSession,
    meta: Awaited<ReturnType<typeof readWorkspaceMetadataFiles>>,
  ): StudioProjectSnapshot {
    const busyByOtherProcess = this.refreshBusyFlag(ctx);
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    if (!proj || !sync) {
      throw new Error(`Project "${ctx.project.projectId}" missing from ledger`);
    }
    const revisions = ctx.ledger.listRevisions(ctx.project.projectId);
    const bootstrapState = this.computeBootstrapState(ctx);

    const { pointers, ...projectMeta } = proj;
    const costSummary = ctx.ledger.getProjectCostSummary(ctx.project.projectId);
    return {
      projectSessionId: ctx.projectSessionId,
      project: { ...projectMeta, ...(ctx.project.preparedOriginal ? { preparedOriginal: true } : {}) },
      workspaceDir: ctx.canonicalWorkspaceDir,
      pointers,
      syncState: sync,
      bootstrapState,
      busyByOtherProcess,
      needsRepair: ctx.needsRepair,
      ...(ctx.repairReason ? { repairReason: ctx.repairReason } : {}),
      ...(ctx.workspaceBackupDir ? { workspaceBackupDir: ctx.workspaceBackupDir } : {}),
      activeTurn: this.activeTurnCtx ? { ...this.activeTurnCtx.state } : null,
      revisions,
      config: meta.config,
      constraints: meta.constraints,
      assetsManifest: meta.assetsManifest,
      preview: this.activePreview ? { ...this.activePreview.info } : null,
      costSummary,
    };
  }

  private async readSealedArtifactMetaSig(
    ctx: OpenProjectSession,
    artifactDigestHex: string,
  ): Promise<string | null> {
    const sealedDir = path.join(ctx.store.artifactsDir, artifactDigestHex);
    try {
      await assertNoSymlinkPath(sealedDir, { leaf: "directory" });
      const [sealedSt, manifestSt, filesSt] = await Promise.all([
        lstat(path.join(sealedDir, "sealed.json"), { bigint: true }),
        lstat(path.join(sealedDir, "manifest.json"), { bigint: true }),
        lstat(path.join(sealedDir, "files"), { bigint: true }),
      ]);
      if (
        !sealedSt.isFile() ||
        sealedSt.isSymbolicLink() ||
        !manifestSt.isFile() ||
        manifestSt.isSymbolicLink() ||
        !filesSt.isDirectory() ||
        filesSt.isSymbolicLink()
      ) {
        return null;
      }
      return [sealedSt, manifestSt, filesSt].map((st) =>
        `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`,
      ).join("|");
    } catch {
      return null;
    }
  }

  private rememberVerifiedSealedArtifact(
    ctx: OpenProjectSession,
    artifactDigestHex: string,
    verified: { readonly manifest: BuiltArtifact["manifest"]; readonly filesDir: string },
    metaSig: string | null,
  ): void {
    if (!metaSig) return;
    const key = `${ctx.store.artifactsDir}\0${artifactDigestHex}`;
    if (this.verifiedSealedArtifactReceipts.has(key)) {
      this.verifiedSealedArtifactReceipts.delete(key);
    } else if (this.verifiedSealedArtifactReceipts.size >= 32) {
      const oldest = this.verifiedSealedArtifactReceipts.keys().next();
      if (!oldest.done) this.verifiedSealedArtifactReceipts.delete(oldest.value);
    }
    this.verifiedSealedArtifactReceipts.set(key, {
      manifest: verified.manifest,
      filesDir: verified.filesDir,
      metaSig,
    });
  }

  private async tryReuseVerifiedArtifactReceiptForServer(
    ctx: OpenProjectSession,
    rev: RevisionRecord,
  ): Promise<{ readonly artifact: BuiltArtifact; readonly receiptKey: string; readonly metaSig: string } | null> {
    const receiptKey = `${ctx.store.artifactsDir}\0${rev.artifactDigestHex}`;
    const cached = this.verifiedSealedArtifactReceipts.get(receiptKey);
    if (!cached) return null;
    const currentSig = await this.readSealedArtifactMetaSig(ctx, rev.artifactDigestHex);
    if (!currentSig || currentSig !== cached.metaSig) {
      this.verifiedSealedArtifactReceipts.delete(receiptKey);
      return null;
    }
    return {
      receiptKey,
      metaSig: currentSig,
      artifact: {
        manifest: cached.manifest,
        artifactDigestHex: rev.artifactDigestHex,
        artifactDigestLabel: rev.artifactDigestLabel,
        outDir: cached.filesDir,
        durationMs: 0,
        warnings: [],
      },
    };
  }

  private async loadVerifiedBuiltArtifact(
    ctx: OpenProjectSession,
    rev: RevisionRecord,
    opts?: { alreadyHoldingMaintenanceLease?: boolean; signal?: AbortSignal },
  ): Promise<BuiltArtifact> {
    const toArtifact = (
      verified: Awaited<ReturnType<typeof ensureSealedArtifactForRevision>>,
    ): BuiltArtifact => {
      return {
        manifest: verified.manifest,
        artifactDigestHex: rev.artifactDigestHex,
        artifactDigestLabel: rev.artifactDigestLabel,
        outDir: verified.filesDir,
        durationMs: 0,
        warnings: [],
      };
    };
    const ensureUnderLease = async (signal?: AbortSignal): Promise<BuiltArtifact> => {
      signal?.throwIfAborted();
      return toArtifact(await ensureSealedArtifactForRevision({
        store: ctx.store,
        engine: ctx.engine,
        revision: rev,
        ...(signal ? { signal } : {}),
      }));
    };

    if (opts?.alreadyHoldingMaintenanceLease) {
      return ensureUnderLease(opts.signal);
    }
    return this.trackMaintenanceOp(ctx, async (ac) => {
      const signal = opts?.signal ? AbortSignal.any([ac.signal, opts.signal]) : ac.signal;
      try {
        signal.throwIfAborted();
        const before = await this.readSealedArtifactMetaSig(ctx, rev.artifactDigestHex);
        const verified = await ctx.store.verifySealedArtifact(rev.artifactDigestHex, signal);
        const after = await this.readSealedArtifactMetaSig(ctx, rev.artifactDigestHex);
        signal.throwIfAborted();
        if (before === after) this.rememberVerifiedSealedArtifact(ctx, rev.artifactDigestHex, verified, after);
        return toArtifact(verified);
      } catch (err) {
        if (signal.aborted) throw err;
        // Corrupt warm artifact and missing cold artifact both require an exclusive lease.
        const code = (err as NodeJS.ErrnoException | null)?.code;
        console.warn("[studio-host] warm sealed artifact verification failed; falling back to exclusive lease recovery", {
          projectId: ctx.project.projectId,
          revision: rev.revision,
          artifactDigestHex: rev.artifactDigestHex,
          ...(code ? { code } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
      }
      this.assertNotClosing(ctx);
      signal.throwIfAborted();
      const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      try {
        return await ensureUnderLease(signal);
      } finally {
        this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
      }
    });
  }

  renameProject(rawReq: RenameProjectRequest): Promise<StudioProjectSnapshot> {
    return renameProjectOp(this.opsCtx, rawReq);
  }

  getProjectStorageStats(rawReq: GetProjectStorageStatsRequest): Promise<CasStorageUsage> {
    return getProjectStorageStatsOp(this.opsCtx, rawReq);
  }

  pruneProjectCache(rawReq: PruneProjectCacheRequest): Promise<CasPruneResult> {
    return pruneProjectCacheOp(this.opsCtx, rawReq);
  }

  private async resolvePreviewArtifact(
    ctx: OpenProjectSession,
    requestedRevision?: number,
    opts?: { allowVerifiedReceiptForServer?: boolean },
  ): Promise<{
    targetRevNum: number | null;
    artifact: BuiltArtifact;
    isPrebuiltSample: boolean;
    usedVerifiedReceipt?: boolean;
    verifiedReceiptKey?: string;
    verifiedMetaSig?: string;
  }> {
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) throw new Error("Project missing from ledger");

    const targetRevNum = requestedRevision ?? proj.pointers.previewRev;
    if (targetRevNum !== null) {
      const rev = ctx.ledger.getRevision(ctx.project.projectId, targetRevNum);
      if (!rev) {
        throw new Error(`Revision v${targetRevNum} not found`);
      }
      if (opts?.allowVerifiedReceiptForServer) {
        const reused = await this.tryReuseVerifiedArtifactReceiptForServer(ctx, rev);
        if (reused) {
          return {
            targetRevNum,
            artifact: reused.artifact,
            isPrebuiltSample: false,
            usedVerifiedReceipt: true,
            verifiedReceiptKey: reused.receiptKey,
            verifiedMetaSig: reused.metaSig,
          };
        }
      }
      const artifact = await this.loadVerifiedBuiltArtifact(ctx, rev);
      const verifiedReceiptKey = `${ctx.store.artifactsDir}\0${rev.artifactDigestHex}`;
      const verifiedMetaSig = this.verifiedSealedArtifactReceipts.get(verifiedReceiptKey)?.metaSig;
      return {
        targetRevNum,
        artifact,
        isPrebuiltSample: false,
        verifiedReceiptKey,
        ...(verifiedMetaSig ? { verifiedMetaSig } : {}),
      };
    }
    if (this.prebuiltSampleArtifact) {
      return { targetRevNum: null, artifact: this.prebuiltSampleArtifact, isPrebuiltSample: true };
    }
    if (!ctx.draftPreview) {
      const draftOutDir = path.join(
        ctx.store.stagingDir,
        `draft-preview-${ctx.projectSessionId.slice(0, 8)}-${Date.now().toString(36)}`,
      );
      await mkdir(draftOutDir, { recursive: true });
      try {
        const builtDraft = await ctx.engine.build(
          ctx.canonicalWorkspaceDir,
          draftOutDir,
          { timeoutMs: 25_000, maxOutputBytes: 32 * 1024 * 1024 },
        );
        ctx.draftPreview = { artifact: builtDraft, outDir: draftOutDir };
      } catch (err) {
        await rm(draftOutDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    }
    return { targetRevNum: null, artifact: ctx.draftPreview.artifact, isPrebuiltSample: true };
  }

  setPreviewGameServicesOrigin(req: {
    projectId: string;
    projectSessionId: string;
    origin: string | null;
    sequence: number;
  }): void {
    const ctx = this.requireProject();
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (
      this.previewGameServices?.projectSessionId !== req.projectSessionId ||
      this.previewGameServices.sequence < req.sequence
    ) {
      this.previewGameServices = req;
    }
  }

  private gameServicesOriginFor(ctx: OpenProjectSession): string | null {
    return this.activeProject === ctx && this.previewGameServices?.projectSessionId === ctx.projectSessionId
      ? this.previewGameServices.origin
      : null;
  }

  async startPreview(rawReq: StartPreviewRequest): Promise<PreviewSessionInfo> {
    const req = StartPreviewRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const myGen = ++this.previewGeneration;
    this.draftPreviewManager.cancelPending();
    const canPublish = () =>
      myGen === this.previewGeneration && this.activeProject === ctx && !this.closingProjects.has(ctx);
    return this.withPreviewLock(async () => {
      this.assertNotClosing(ctx);

      // Fast path: reuse the already-running immutable verified preview server when the
      // requested `(projectSessionId, revision, artifactDigestHex, frameAncestorsOrigin)` is identical.
      const proj = ctx.ledger.getProject(ctx.project.projectId);
      const requestedRevNum = proj ? (req.revision ?? proj.pointers.previewRev) : null;
      if (
        proj &&
        requestedRevNum !== null &&
        this.activePreview &&
        !this.activePreview.info.isPrebuiltSample &&
        this.activePreview.info.projectSessionId === ctx.projectSessionId &&
        this.activePreview.info.revision === requestedRevNum &&
        this.activePreview.info.frameAncestorsOrigin === req.frameAncestorsOrigin
      ) {
        const rev = ctx.ledger.getRevision(ctx.project.projectId, requestedRevNum);
        if (rev && rev.artifactDigestHex === this.activePreview.info.artifactDigestHex) {
          await this.draftPreviewManager.closeActive();
          if (!canPublish()) throw new Error("Preview start was superseded");
          const currentMetaSig = await this.readSealedArtifactMetaSig(ctx, rev.artifactDigestHex);
          if (
            currentMetaSig &&
            this.activePreview.verifiedMetaSig &&
            currentMetaSig === this.activePreview.verifiedMetaSig &&
            await this.activePreview.server.artifactFilesUnchanged?.()
          ) {
            if (!canPublish()) throw new Error("Preview start was superseded");
            const profile = ctx.engine.playtestProfile(ctx.project);
            const updatedInfo: PreviewSessionInfo = {
              ...this.activePreview.info,
              seed: req.seed ?? profile.defaultSeed,
              sceneId: req.sceneId ?? profile.defaultSceneId,
            };
            this.activePreview = {
              ...this.activePreview,
              info: updatedInfo,
            };
            return { ...updatedInfo };
          }
        }
      }

      let resolved = await this.resolvePreviewArtifact(ctx, req.revision, {
        allowVerifiedReceiptForServer: true,
      });

      if (!canPublish()) throw new Error("Preview start was superseded");
      await this.closeActivePreview();
      if (!canPublish()) throw new Error("Preview start was superseded");

      const bridgeNonce = randomBytes(24).toString("hex");
      const startServerFor = (artifact: BuiltArtifact) =>
        startSealedArtifactServer(artifact, {
          mode: "desktop-preview",
          frameAncestorsOrigin: req.frameAncestorsOrigin,
          getGameServicesOrigin: () => this.gameServicesOriginFor(ctx),
          bridgeNonce,
          trackArtifactChanges: !resolved.isPrebuiltSample,
          preferredPort: deriveProjectPreviewPort(ctx.project.projectId),
        });

      let server: SealedArtifactServer;
      try {
        server = await startServerFor(resolved.artifact);
      } catch (err) {
        if (!resolved.usedVerifiedReceipt) {
          throw err;
        }
        // Receipt failed server's full single-pass SHA-256 & exact-file-set verification:
        // invalidate receipt immediately and fall back to full CAS verify/repair.
        if (resolved.verifiedReceiptKey) {
          this.verifiedSealedArtifactReceipts.delete(resolved.verifiedReceiptKey);
        }
        resolved = await this.resolvePreviewArtifact(ctx, req.revision, {
          allowVerifiedReceiptForServer: false,
        });
        if (!canPublish()) throw new Error("Preview start was superseded");
        server = await startServerFor(resolved.artifact);
      }

      const { targetRevNum, artifact, isPrebuiltSample } = resolved;

      if (!canPublish()) {
        await server.close().catch(() => {});
        throw new Error("Preview start was superseded by a newer preview or project lifecycle operation");
      }

      const profile = ctx.engine.playtestProfile(ctx.project);
      const info: PreviewSessionInfo = {
        projectSessionId: ctx.projectSessionId,
        baseUrl: server.baseUrl,
        origin: new URL(server.baseUrl).origin,
        revision: targetRevNum,
        isPrebuiltSample,
        artifactDigestHex: artifact.artifactDigestHex,
        artifactDigestLabel: artifact.artifactDigestLabel,
        bridgeNonce,
        frameAncestorsOrigin: req.frameAncestorsOrigin,
        seed: req.seed ?? profile.defaultSeed,
        sceneId: req.sceneId ?? profile.defaultSceneId,
      };
      await this.draftPreviewManager.closeActive();
      if (!canPublish()) {
        await server.close().catch(() => {});
        throw new Error("Preview start was superseded by a newer preview or project lifecycle operation");
      }
      const currentMetaSig = resolved.verifiedMetaSig &&
        await this.readSealedArtifactMetaSig(ctx, artifact.artifactDigestHex);
      if (!canPublish()) {
        await server.close().catch(() => {});
        throw new Error("Preview start was superseded by a newer preview or project lifecycle operation");
      }
      this.activePreview = {
        server,
        info,
        ...(currentMetaSig && currentMetaSig === resolved.verifiedMetaSig ? { verifiedMetaSig: currentMetaSig } : {}),
      };
      return { ...info };
    });
  }

  async stopPreview(): Promise<void> {
    ++this.previewGeneration;
    if (this.interactiveCandidates.size > 0) {
      void this.discardInteractiveCandidateAsync();
    }
    const draftStopped = this.draftPreviewManager.stop();
    await Promise.all([draftStopped, this.withPreviewLock(() => this.closeActivePreview())]);
  }

  private async closeActivePreview(): Promise<void> {
    const prev = this.activePreview;
    this.activePreview = null;
    await prev?.server.close().catch(() => {});
  }

  async startDraftPreview(rawReq: StartDraftPreviewRequest): Promise<BuildDraftPreviewResult> {
    const req = StartDraftPreviewRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const { revision, sourceRev, casVersion } = this.resolveCurrentSourceRev(ctx);
    if (
      (req.expectedBaseRevision !== undefined && req.expectedBaseRevision !== revision) ||
      (req.expectedBaseCasVersion !== undefined && req.expectedBaseCasVersion !== casVersion)
    ) {
      throw new Error("Draft preview base revision has changed");
    }
    const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
    const profile = policy?.profile ?? ctx.engine.playtestProfile(ctx.project);
    const myGen = ++this.previewGeneration;
    const hasDraftOverrides = Boolean(
      req.edits || req.tuningPatch || req.seed !== undefined || req.sceneId !== undefined,
    );
    const requestedCandidate = req.candidateId
      ? this.interactiveCandidates.get(req.candidateId)
      : (!hasDraftOverrides ? this.getLatestInteractiveCandidate(ctx) : undefined);
    const canPublishCandidate = (candidate: InteractiveCandidate): boolean => {
      const active = this.activeTurnCtx;
      if (
        !active || active.state.sqlCommitted || active.abortController.signal.aborted ||
        (active.turnToken ?? active.state.attemptId) !== candidate.turnToken ||
        this.interactiveCandidates.get(candidate.id) !== candidate ||
        candidate.ctx !== ctx ||
        myGen !== this.previewGeneration ||
        this.activeProject !== ctx ||
        this.closingProjects.has(ctx)
      ) {
        return false;
      }
      const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      return sync?.casVersion === candidate.casVersion && sync.workerEpoch === candidate.workerEpoch;
    };
    if (req.deferActivation && !req.candidateId) throw new Error("Deferred activation requires a candidate ID");
    if (req.candidateId && (!requestedCandidate || !canPublishCandidate(requestedCandidate) || hasDraftOverrides)) {
      throw new Error("这个试玩候选已不可用。");
    }
    if (requestedCandidate && canPublishCandidate(requestedCandidate)) {
      const candidate = requestedCandidate;
      const releaseMountingLease = this.acquireCandidateLease(candidate.tmpDir);
      try {
        return await this.withPreviewLock(async () => {
          const preview = await this.draftPreviewManager.startBuiltCandidate({
            projectId: ctx.project.projectId,
            projectSessionId: ctx.projectSessionId,
            candidateId: candidate.id,
            turnToken: candidate.turnToken,
            artifact: candidate.artifact,
            baseRevision: revision === 0 ? null : revision,
            baseSourceRev: sourceRev,
            frameAncestorsOrigin: req.frameAncestorsOrigin,
            seed: candidate.seed ?? profile.defaultSeed,
            sceneId: candidate.sceneId ?? profile.defaultSceneId,
            ...(req.deferActivation ? { deferActivation: true } : {}),
            canPublish: () => canPublishCandidate(candidate),
            onActivated: () => this.acquireCandidateLease(candidate.tmpDir),
          });
          if (!preview.superseded && !req.deferActivation) await this.closeActivePreview();
          return preview;
        });
      } finally {
        releaseMountingLease();
      }
    }
    return this.draftPreviewManager.buildAndStartDraftPreview({
      projectId: ctx.project.projectId,
      projectSessionId: ctx.projectSessionId,
      baseRevision: revision === 0 ? null : revision,
      baseSourceRev: sourceRev,
      store: ctx.store,
      engine: ctx.engine,
      profile,
      compilationCache: this.compilationCache,
      frameAncestorsOrigin: req.frameAncestorsOrigin,
      getGameServicesOrigin: () => this.gameServicesOriginFor(ctx),
      canPublish: () => myGen === this.previewGeneration && this.activeProject === ctx && !this.closingProjects.has(ctx) &&
        ctx.ledger.getProjectSyncState(ctx.project.projectId)?.casVersion === casVersion,
      onPublish: () => { void this.closeActivePreview(); },
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
      ...(req.sceneId ? { sceneId: req.sceneId } : {}),
      ...(req.edits ? { edits: req.edits } : {}),
      ...(req.tuningPatch ? { tuningPatch: req.tuningPatch } : {}),
    });
  }

  async settleDraftPreview(rawReq: SettleDraftPreviewRequest): Promise<boolean> {
    const req = SettleDraftPreviewRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    return this.withPreviewLock(async () => {
      const accepted = await this.draftPreviewManager.settleCandidate(req.projectSessionId, req.draftGeneration, req.accept);
      if (accepted) await this.closeActivePreview();
      return accepted;
    });
  }

  async stopDraftPreview(rawReq: StopDraftPreviewRequest): Promise<boolean> {
    const req = StopDraftPreviewRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    return this.draftPreviewManager.invalidate(ctx.projectSessionId);
  }

  async startLanPreview(rawReq: StartLanPreviewRequest): Promise<LanPreviewSessionInfo> {
    const req = StartLanPreviewRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const myGen = ++this.lanPreviewGeneration;
    return this.withLanPreviewLock(async () => {
      this.assertNotClosing(ctx);
      const { targetRevNum, artifact } = await this.resolvePreviewArtifact(ctx, req.revision);

      this.assertNotClosing(ctx);
      await this.stopLanPreviewUnlocked();
      this.assertNotClosing(ctx);

      const ips = await detectLanIpv4AddressesAsync();
      if (ips.length === 0) throw new Error("LAN preview requires a non-loopback IPv4 network interface");
      const profile = ctx.engine.playtestProfile(ctx.project);
      const seed = req.seed ?? profile.defaultSeed;
      const sceneId = req.sceneId ?? profile.defaultSceneId;
      const ttlMs = 30 * 60_000;
      const feedbackService = await this.createShareFeedbackService();
      const context = await startHostLanFeedbackPreview({
        ctx,
        artifact,
        targetRevNum,
        seed,
        sceneId,
        defaultProfileSceneId: profile.defaultSceneId,
        lanIps: ips,
        creatorSession: this.activeCreatorSession,
        feedbackService,
        ttlMs,
      });

      if (
        myGen !== this.lanPreviewGeneration ||
        this.activeProject !== ctx ||
        this.closingProjects.has(ctx)
      ) {
        await context.handle.close().catch(() => {});
        throw new Error("LAN preview start was superseded by a newer preview or project lifecycle operation");
      }

      const expiryTimer = setTimeout(() => {
        if (this.activeLanPreview?.context.handle === context.handle) {
          void this.stopLanPreview().catch(() => {});
        }
      }, ttlMs);
      expiryTimer.unref?.();
      this.activeLanPreview = {
        context,
        info: context.info,
        projectSessionId: ctx.projectSessionId,
        artifactDigestHex: artifact.artifactDigestHex,
        expiryTimer,
      };
      return {
        ...context.info,
        allUrls: [...context.info.allUrls],
        ...(context.info.qrSvgByUrl ? { qrSvgByUrl: { ...context.info.qrSvgByUrl } } : {}),
      };
    });
  }

  async stopLanPreview(): Promise<void> {
    ++this.lanPreviewGeneration;
    return this.withLanPreviewLock(() => this.stopLanPreviewUnlocked());
  }

  private async stopLanPreviewUnlocked(): Promise<void> {
    if (!this.activeLanPreview) return;
    const prev = this.activeLanPreview;
    this.activeLanPreview = null;
    if (prev.expiryTimer) clearTimeout(prev.expiryTimer);
    await prev.context.handle.close().catch(() => {});
  }

  getLanPreviewStatus(): LanPreviewSessionInfo | null {
    if (!this.activeLanPreview) return null;
    return {
      ...this.activeLanPreview.info,
      allUrls: [...this.activeLanPreview.info.allUrls],
      ...(this.activeLanPreview.info.qrSvgByUrl ? { qrSvgByUrl: { ...this.activeLanPreview.info.qrSvgByUrl } } : {}),
    };
  }

  getActiveLanFeedbackContext(): HostLanFeedbackPreviewContext | null {
    return this.activeLanPreview?.context ?? null;
  }

  resetChatSession(rawReq: ResetChatSessionRequest): Promise<{ ok: true }> {
    return resetChatSessionOp(this.opsCtx, rawReq);
  }

  compactChatSession(rawReq: CompactChatSessionRequest): Promise<CompactChatSessionResult> {
    return compactChatSessionOp(this.opsCtx, rawReq);
  }

  async getChatHistory(rawReq: GetChatHistoryRequest): Promise<{
    items: ChatHistoryItem[];
    adapterKind: string;
    revision: number;
    interruptedTurn?: {
      attemptId: string;
      kind: "create" | "edit";
      status: "cancelled" | "failed" | "rejected";
      baseRevision: number;
      baseCasVersion?: number;
      baseSourceRev?: string;
      candidateSourceRev?: string;
      prompt: string;
      errorCode?: string;
      errorMessage?: string;
      startedAt: string;
      finishedAt?: string;
    };
  }> {
    const res = await getChatHistoryOp(this.opsCtx, rawReq);
    const items = res.items.map((item) => item.role === "user" ? item : {
      ...item,
      text: sanitizePlanText(item.text),
      ...(item.toolSummary ? { toolSummary: sanitizePlanText(item.toolSummary) } : {}),
    });
    const interruptedTurn = res.interruptedTurn
      ? {
          ...res.interruptedTurn,
          ...(res.interruptedTurn.errorMessage
            ? { errorMessage: sanitizeVisibleErrorMessage(res.interruptedTurn.errorMessage, "creator") }
            : {}),
        }
      : undefined;
    return {
      ...res,
      items,
      ...(interruptedTurn ? { interruptedTurn } : {}),
    };
  }

  async submitTuningSave(
    rawReq: SubmitTuningSaveRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult> {
    const req = SubmitTuningSaveRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before saving changes: ${ctx.repairReason ?? "unknown"}`);
    }
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) throw new Error("Project missing from ledger");

    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    return this.trackProjectWrite(ctx, turnToken, (abortController) => this.runOrchestratedTurn({
      ctx,
      kind: "tune_apply",
      turnToken,
      abortController,
      command: {
        commandId: `studio-tune-${randomUUID().slice(0, 8)}`,
        projectId: ctx.project.projectId,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch: proj.pointers.workerEpoch,
        kind: "tune_apply",
        tuningPatch: req.tuningPatch,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    }));
  }

  async submitRollback(
    rawReq: SubmitRollbackRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<StudioRollbackResult> {
    const req = SubmitRollbackRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before rollback: ${ctx.repairReason ?? "unknown"}`);
    }
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) throw new Error("Project missing from ledger");

    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    const t0 = performance.now();
    let verifyAndSqlMs = 0;
    const res = await this.trackProjectWrite(ctx, turnToken, (abortController) => this.runOrchestratedTurn({
      ctx,
      kind: "rollback",
      turnToken,
      abortController,
      onSqlCommitted: () => {
        verifyAndSqlMs = Math.round((performance.now() - t0) * 100) / 100;
      },
      command: {
        commandId: `studio-rb-${randomUUID().slice(0, 8)}`,
        projectId: ctx.project.projectId,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch: proj.pointers.workerEpoch,
        kind: "rollback",
        rollbackTargetRevision: req.targetRevision,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      },
    }));
    const totalMs = Math.round((performance.now() - t0) * 100) / 100;
    if (!res.committed || typeof res.sqlCommitMs !== "number") {
      return res;
    }
    return {
      ...res,
      rollbackTimingMs: {
        sqlCommitMs: res.sqlCommitMs,
        verifyAndSqlMs: verifyAndSqlMs || totalMs,
        totalMs,
      },
    };
  }

  importAndAdoptLocalAsset(
    rawReq: ImportLocalAssetRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<SessionAssetAdoptionOutcome> {
    return importAndAdoptLocalAssetOp(this.opsCtx, rawReq, turnOpts);
  }

  async cancelActiveTurn(rawReq?: CancelActiveTurnRequest): Promise<{
    outcome: "no_active_turn" | "cancelled" | "already_committed_syncing";
    attemptId?: string;
  }> {
    const req = rawReq ? CancelActiveTurnRequestSchema.parse(rawReq) : undefined;
    if (req?.projectId !== undefined || req?.projectSessionId !== undefined) {
      const ctx = this.requireProject();
      this.assertMatchingProjectId(ctx, req.projectId ?? ctx.project.projectId, req.projectSessionId);
    }
    const active = this.activeTurnCtx;
    if (!active || (req?.turnToken !== undefined && active.turnToken !== req.turnToken)) {
      const matchingWrites = [...this.pendingWrites].filter((write) =>
        write.ctx === this.activeProject &&
        (req?.turnToken === undefined || write.turnToken === req.turnToken),
      );
      const pending =
        (req?.turnToken === undefined
          ? matchingWrites.find((write) => write.writesProject === true)
          : undefined) ?? matchingWrites[0];
      if (!pending) return { outcome: "no_active_turn" };
      pending.abortController.abort();
      await pending.settledPromise.catch(() => {});
      return { outcome: "cancelled" };
    }
    if (active.state.sqlCommitted) {
      return {
        outcome: "already_committed_syncing",
        attemptId: active.state.attemptId,
      };
    }
    active.abortController.abort();
    const res = await active.settledPromise;
    if (res.committed) {
      return {
        outcome: "already_committed_syncing",
        attemptId: res.attemptId,
      };
    }
    return {
      outcome: "cancelled",
      attemptId: res.attemptId,
    };
  }

  getRevisionEvidence(rawReq: GetRevisionEvidenceRequest): Promise<{
    revision: RevisionRecord;
    evidence: PlaytestEvidence;
    resolvedFramePaths: string[];
    auditedActionFrames: { path: string; sha256Hex: string; tick: number }[];
  }> {
    return getRevisionEvidenceOp(this.opsCtx, rawReq);
  }

  getRevisionSummary(rawReq: GetRevisionSummaryRequest): Promise<RevisionDiffSummary> {
    return getRevisionSummaryOp(this.opsCtx, rawReq);
  }

  async getShareSummary(
    rawReq: GetShareSummaryRequest,
    opts?: { configuredDeployProviders?: readonly string[] },
  ): Promise<StudioShareSummaryResult> {
    const configuredDeployProviders =
      opts?.configuredDeployProviders ??
      (await this.secretStore.listConfiguredProviders()).filter((id) => isDeployCredentialId(id));
    return getShareSummaryOp(this.opsCtx, rawReq, { configuredDeployProviders });
  }

  async createFixedVersionSharePayload(input: CreateFixedVersionSharePayloadInput) {
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, input.projectId);
    const checkpoint = await this.activeCreatorSession?.getCheckpointRecord(input.shareCheckpointId);
    if (this.activeProject !== ctx || !checkpoint?.committedRevision || checkpoint.documentRevision !== input.documentRevision) {
      throw new Error("Sharing requires a committed checkpoint from the active project");
    }
    const revision = ctx.ledger.getRevision(input.projectId, checkpoint.committedRevision);
    if (!revision || revision.sourceRev !== checkpoint.sourceRev || revision.artifactDigestHex !== input.artifactDigest.toLowerCase()) {
      throw new Error("Share checkpoint does not match its sealed source and artifact");
    }
    await ctx.store.verifySealedArtifact(revision.artifactDigestHex);
    const summary = await this.getShareSummary({ projectId: input.projectId, projectSessionId: ctx.projectSessionId, revision: revision.revision,
      ...(input.channel === "public_static" && input.deploymentReceipt ? { deployedUrl: input.deploymentReceipt.liveUrl } : {}) });
    this.assertNotClosing(ctx);
    if (this.activeProject !== ctx || !summary.readiness.readyForInstantShare) {
      throw new Error("The sealed revision is not ready for sharing");
    }

    if (input.channel === "lan_qr") {
      const lan = this.activeLanPreview;
      if (!lan?.info.expiresAt || lan.projectSessionId !== ctx.projectSessionId || lan.artifactDigestHex !== revision.artifactDigestHex ||
          !lan.info.allUrls.includes(input.lanUrl) || Date.parse(lan.info.expiresAt) <= Date.now()) {
        throw new Error("The checkpoint has no matching active LAN preview");
      }
      const served = lan.context.handle.sharePayload;
      if (served.shareCheckpointId !== input.shareCheckpointId || served.documentRevision !== input.documentRevision ||
        (input.targetDeviceProfile && served.targetDeviceProfile !== input.targetDeviceProfile)) {
        throw new Error("The active LAN feedback link does not serve this checkpoint or device profile");
      }
      return structuredClone(served);
    }

    const link = summary.latestPublishedLink;
    const receipt = input.deploymentReceipt;
    if (!link?.verifiedLive || !receipt || link.provider !== receipt.provider || link.deploymentId !== receipt.deploymentId ||
        link.publishedAt !== receipt.publishedAt || link.liveUrl !== receipt.liveUrl ||
        !summary.configuredCloudProviders.includes(receipt.provider)) {
      throw new Error("Public static sharing requires configured hosting and the matching persisted deployment receipt");
    }
    return (await this.createShareFeedbackService()).registerSharePayload(createFixedVersionSharePayload(input));
  }

  async createShareFeedbackService(): Promise<StatefulShareFeedbackService> {
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    let pending = this.shareFeedbackServices.get(ctx);
    if (!pending) {
      const service = new StatefulShareFeedbackService({
        storeDir: path.join(ctx.store.storeRoot, "share-feedback"), projectId: ctx.project.projectId,
      });
      pending = service.loadFromDisk().then(() => service).catch((error) => {
        this.shareFeedbackServices.delete(ctx);
        throw error;
      });
      this.shareFeedbackServices.set(ctx, pending);
    }
    const service = await pending;
    this.assertNotClosing(ctx);
    if (this.activeProject !== ctx) throw new Error("Share feedback service belongs to an inactive project session");
    return service;
  }

  exportRevisionZip(
    rawReq: ExportRevisionZipRequest,
    authorizedRoot?: string,
  ): Promise<ExportArtifactZipResult> {
    return exportRevisionZipOp(this.opsCtx, rawReq, authorizedRoot);
  }

  exportSingleFileHtml(
    rawReq: ExportSingleFileHtmlRequest,
    authorizedRoot?: string,
  ): Promise<ExportSingleFileHtmlResult> {
    return exportSingleFileHtmlOp(this.opsCtx, rawReq, authorizedRoot);
  }

  exportTargetPackage(
    rawReq: ExportTargetPackageRequest,
    authorizedRoot?: string,
  ): Promise<ExportTargetPackageResult> {
    return exportTargetPackageOp(this.opsCtx, rawReq, authorizedRoot);
  }

  checkGodotDesktopTemplates(
    rawReq: CheckGodotDesktopTemplatesRequest,
    executablePin: GodotExecutablePin | null = null,
  ): Promise<GodotDesktopTemplateCheck> {
    return checkGodotDesktopTemplatesOp(rawReq, executablePin);
  }

  exportGodotDesktop(
    rawReq: ExportGodotDesktopRequest,
    authorizedRoot?: string,
    executablePin: GodotExecutablePin | null = null,
  ): Promise<ExportGodotDesktopRpcResult> {
    return exportGodotDesktopOp(this.opsCtx, rawReq, authorizedRoot, executablePin);
  }

  readSealedArtifactEntries(
    rawReq: ReadSealedArtifactEntriesRequest,
  ): Promise<ReadSealedArtifactEntriesResult> {
    return readSealedArtifactEntriesOp(this.opsCtx, rawReq);
  }

  prepareSealedArtifactForCloudPublish(
    rawReq: PrepareSealedArtifactForCloudPublishRequest,
  ): Promise<PrepareSealedArtifactForCloudPublishResult> {
    return prepareSealedArtifactForCloudPublishOp(this.opsCtx, rawReq);
  }

  markRevisionPublished(rawReq: MarkRevisionPublishedRequest): Promise<StudioProjectSnapshot> {
    return markRevisionPublishedOp(this.opsCtx, rawReq);
  }

  listInstalledPlugins(rawReq?: ListInstalledPluginsRequest): Promise<DiscoverPluginManifestsResult> {
    return listInstalledPluginsOp(this.opsCtx, rawReq);
  }

  exportSourceZip(rawReq: ExportSourceZipRequest): Promise<ExportSourceZipResult> {
    return exportSourceZipOp(this.opsCtx, rawReq);
  }

  async duplicateProject(rawReq: DuplicateProjectRequest): Promise<DuplicateProjectResult> {
    const req = DuplicateProjectRequestSchema.parse(rawReq);
    return this.withLifecycleLock(async () => {
      return duplicateStudioProject({
        sourceWorkspaceDir: req.sourceWorkspaceDir,
        targetDir: req.targetDir,
        newName: req.newName,
        playtestSuiteVersion: this.playtest.suiteVersion,
        ...(this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : {}),
        ...(this.engineOptions ? { engineOptions: this.engineOptions } : {}),
        ...(this.enginesOptions ? { enginesOptions: this.enginesOptions } : {}),
      });
    });
  }

  listWorkspaceFiles(rawReq: ListWorkspaceFilesRequest): Promise<WorkspaceFileEntry[]> {
    return listWorkspaceFilesOp(this.opsCtx, rawReq);
  }

  readWorkspaceFile(rawReq: ReadWorkspaceFileRequest): Promise<WorkspaceFileContent> {
    return readWorkspaceFileOp(this.opsCtx, rawReq);
  }

  readWorkspaceMediaAsset(rawReq: ReadWorkspaceMediaAssetRequest): Promise<WorkspaceMediaAssetPreview> {
    return readWorkspaceMediaAssetOp(this.opsCtx, rawReq);
  }

  resolveExternalWorkspaceChanges(
    rawReq: ResolveExternalWorkspaceChangesRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<ResolveExternalWorkspaceChangesResult> {
    return resolveExternalWorkspaceChangesOp(this.opsCtx, rawReq, turnOpts);
  }

  submitManualFileEdit(
    rawReq: SubmitManualFileEditRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult> {
    return submitManualFileEditOp(this.opsCtx, rawReq, turnOpts);
  }

  async listConfiguredProviders(): Promise<string[]> {
    const providers = await this.secretStore.listConfiguredProviders();
    return providers.filter((id) => !isDeployCredentialId(id));
  }

  async setProviderSecret(rawReq: SetProviderSecretRequest): Promise<{ configuredProviders: string[] }> {
    const req = SetProviderSecretRequestSchema.parse(rawReq);
    await this.secretStore.setSecret(req.providerId, req.secret);
    return { configuredProviders: await this.listConfiguredProviders() };
  }

  async deleteProviderSecret(
    rawReq: DeleteProviderSecretRequest,
  ): Promise<{ configuredProviders: string[] }> {
    const req = DeleteProviderSecretRequestSchema.parse(rawReq);
    await this.secretStore.deleteSecret(req.providerId);
    return { configuredProviders: await this.listConfiguredProviders() };
  }

  private listSkillsForProject(ctx: OpenProjectSession): Promise<LoadedSkillEntry[]> {
    return listAvailableSkills({
      ...(this.studioSkillsDir ? { studioSkillsDir: this.studioSkillsDir } : {}),
      engineSkillsDir: ctx.engine.skillsDir(),
      engineId: ctx.project.engineId,
      workspaceDir: ctx.canonicalWorkspaceDir,
    });
  }

  async listProjectSkills(rawReq: ListProjectSkillsRequest): Promise<{ skills: ProjectSkillSummary[] }> {
    const req = ListProjectSkillsRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const loaded = await this.listSkillsForProject(ctx);
    return { skills: loaded.map(toProjectSkillSummary) };
  }

  async saveProjectSkill(rawReq: SaveProjectSkillRequest): Promise<{ skill: ProjectSkillSummary }> {
    const req = SaveProjectSkillRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const saved = await saveProjectCustomSkill(ctx.canonicalWorkspaceDir, {
      slug: req.slug,
      ...(req.name ? { name: req.name } : {}),
      description: req.description,
      body: req.body,
      ...(req.expectedSha256Hex !== undefined ? { expectedSha256Hex: req.expectedSha256Hex } : {}),
    });
    return { skill: toProjectSkillSummary(saved) };
  }

  async deleteProjectSkill(rawReq: DeleteProjectSkillRequest): Promise<{ deleted: boolean; slug: string }> {
    const req = DeleteProjectSkillRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    return deleteProjectCustomSkill(ctx.canonicalWorkspaceDir, req.slug);
  }

  private resolveCurrentSourceRev(ctx: OpenProjectSession): { revision: number; sourceRev: string; casVersion: number } {
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    if (!sync) throw new Error("Project sync state missing from ledger");
    if (sync.previewRev !== null) {
      const rev = ctx.ledger.getRevision(ctx.project.projectId, sync.previewRev);
      if (!rev) throw new Error(`Missing revision v${sync.previewRev}`);
      return { revision: rev.revision, sourceRev: rev.sourceRev, casVersion: sync.casVersion };
    }
    if (!sync.baselineSourceRev) {
      throw new Error("Project baseline_source_rev missing");
    }
    return { revision: 0, sourceRev: sync.baselineSourceRev, casVersion: sync.casVersion };
  }

  simulateCandidateWorkspace(
    params: SimulateGameRequest & { simulateGameOverride?: StudioHostOptions["simulateGame"] },
  ): Promise<MultiSeedSimulationReport> {
    return simulateCandidateWorkspaceOp(this.opsCtx, params);
  }

  playtestCandidateWorkspace(params: {
    candidateWorkspaceDir: string;
    seed?: number;
    sceneId?: string;
    viewports?: readonly ViewportId[];
    turnToken?: string;
    trustedCreatorRequest?: string;
    approvedDirectorChecklist?: readonly string[];
    signal?: AbortSignal;
    playtestOverride?: PlaytestExecutor;
    onVerifiedEvidence?: (verified: {
      artifactDigestHex: string;
      profile: PlaytestProfile;
      seed: number;
      startSceneId: string;
      testSuiteVersion: string;
      evidence: PlaytestEvidence;
      evidenceDir: string;
      evidenceBaseDir: string;
    }) => Promise<void> | void;
  }): Promise<StudioCandidatePlaytestResult> {
    return playtestCandidateWorkspaceOp(this.opsCtx, params);
  }

  private async getOrCreatePlaySessionManager(): Promise<PlaySessionBackend> {
    if (this.playSessionManager) return this.playSessionManager;
    if (!this.playSessionManagerPromise) {
      this.playSessionManagerPromise = (async () => {
        // Keep @pressmake/playtest (playwright-core) out of the packaged Electron studio-worker bundle.
        const pkgSpecifier = "@pressmake/" + "playtest";
        let mod: { PlaytestSessionManager?: new (opts: { onSessionClosed: (sessionId: string) => void }) => PlaySessionBackend };
        try {
          mod = (await import(pkgSpecifier)) as typeof mod;
        } catch (err) {
          throw new Error(
            `Interactive Playwright play_session is unavailable in this runtime (${err instanceof Error ? err.message : String(err)}); use pressmake_verify (action: "playtest_candidate") / pressmake_playtest_candidate instead.`,
          );
        }
        if (typeof mod.PlaytestSessionManager !== "function") {
          throw new Error(
            'Interactive Playwright play_session is unavailable in this runtime; use pressmake_verify (action: "playtest_candidate") / pressmake_playtest_candidate instead.',
          );
        }
        const created = new mod.PlaytestSessionManager({
          onSessionClosed: (sessionId: string) => {
            this.schedulePlaySessionTmpCleanup(sessionId);
          },
        });
        this.playSessionManager = created;
        return created;
      })().catch((err) => {
        this.playSessionManagerPromise = undefined;
        throw err;
      });
    }
    return this.playSessionManagerPromise;
  }

  schedulePlaySessionTmpCleanup(sessionId: string): void {
    const p = this.cleanupPlaySessionTmpDir(sessionId);
    this.playSessionTmpPendingCleanup.add(p);
    void p.finally(() => {
      this.playSessionTmpPendingCleanup.delete(p);
    });
  }

  private async cleanupPlaySessionTmpDir(sessionId: string): Promise<void> {
    const tmpDir = this.playSessionTmpDirs.get(sessionId);
    if (!tmpDir) return;
    this.playSessionTmpDirs.delete(sessionId);
    if (this.isCandidateTmpDirInUse(tmpDir)) {
      if (!this.isCandidateTmpDirRetained(tmpDir)) {
        this.deferredTmpDirCleanups.add(tmpDir);
      }
      return;
    }
    this.deferredTmpDirCleanups.delete(tmpDir);
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  private isCandidateTmpDirRetained(tmpDir: string): boolean {
    for (const candidate of this.interactiveCandidates.values()) {
      if (candidate.tmpDir === tmpDir) return true;
    }
    return false;
  }

  private isCandidateTmpDirInUse(tmpDir: string): boolean {
    if (this.isCandidateTmpDirRetained(tmpDir)) return true;
    if ((this.candidateTmpLeases.get(tmpDir) ?? 0) > 0) return true;
    for (const psTmpDir of this.playSessionTmpDirs.values()) {
      if (psTmpDir === tmpDir) return true;
    }
    return false;
  }

  private isCandidatePinned(candidate: InteractiveCandidate): boolean {
    if ((this.candidateTmpLeases.get(candidate.tmpDir) ?? 0) > 0) return true;
    for (const psTmpDir of this.playSessionTmpDirs.values()) {
      if (psTmpDir === candidate.tmpDir) return true;
    }
    return false;
  }

  private acquireCandidateLease(tmpDir: string): () => void {
    this.candidateTmpLeases.set(tmpDir, (this.candidateTmpLeases.get(tmpDir) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const nextTmpCount = (this.candidateTmpLeases.get(tmpDir) ?? 1) - 1;
      if (nextTmpCount <= 0) this.candidateTmpLeases.delete(tmpDir);
      else this.candidateTmpLeases.set(tmpDir, nextTmpCount);

      if (nextTmpCount <= 0 && this.deferredTmpDirCleanups.has(tmpDir) && !this.isCandidateTmpDirInUse(tmpDir)) {
        this.deferredTmpDirCleanups.delete(tmpDir);
        this.scheduleCandidateTmpCleanup(tmpDir);
      }
    };
  }

  private makeRoomForCandidate(bytes: number): boolean {
    let count = this.interactiveCandidates.size + 1;
    let totalBytes = bytes;
    for (const entry of this.interactiveCandidates.values()) totalBytes += entry.artifact.manifest.totalBytes;
    const evictions: InteractiveCandidate[] = [];
    for (const entry of this.interactiveCandidates.values()) {
      if (count <= MAX_IN_TURN_CANDIDATES && totalBytes <= MAX_IN_TURN_ARTIFACT_BYTES) break;
      if (this.isCandidatePinned(entry)) continue;
      evictions.push(entry);
      count -= 1;
      totalBytes -= entry.artifact.manifest.totalBytes;
    }
    if (count > MAX_IN_TURN_CANDIDATES || totalBytes > MAX_IN_TURN_ARTIFACT_BYTES) return false;
    for (const entry of evictions) {
      this.interactiveCandidates.delete(entry.id);
      void this.scheduleCandidateTmpCleanup(entry.tmpDir);
      this.emit({ type: "candidate_preview_evicted", candidateId: entry.id }, this.activeTurnCtx?.state.attemptId, entry.turnToken);
    }
    return true;
  }

  private scheduleCandidateTmpCleanup(tmpDir: string): Promise<void> {
    const p = this.releaseInteractiveCandidate(tmpDir);
    this.candidateTmpPendingCleanup.add(p);
    void p.finally(() => {
      this.candidateTmpPendingCleanup.delete(p);
    });
    return p;
  }

  private registerTurnFence(cb: () => void): () => void {
    this.activeTurnFenceCallbacks.add(cb);
    return () => {
      this.activeTurnFenceCallbacks.delete(cb);
    };
  }

  private fenceActiveTurnCallbacks(): void {
    for (const cb of [...this.activeTurnFenceCallbacks]) {
      try {
        cb();
      } catch {
        // Isolate watcher fence errors from host lifecycle
      }
    }
  }

  private getLatestInteractiveCandidate(ctx: OpenProjectSession) {
    const active = this.activeTurnCtx;
    if (!active || active.abortController.signal.aborted || active.state.sqlCommitted) return;
    const activeKey = active.turnToken ?? active.state.attemptId;
    let latest: InteractiveCandidate | undefined;
    for (const candidate of this.interactiveCandidates.values()) {
      if (candidate.ctx === ctx && candidate.turnToken === activeKey) {
        if (!latest || candidate.order >= latest.order) {
          latest = candidate;
        }
      }
    }
    return latest;
  }

  private registerTurnMedia(ctx: OpenProjectSession, turnToken: string, media: LiveGrowthMedia): () => void {
    const registration = { ctx, turnToken, media };
    if (this.activeProject === ctx && !this.closingProjects.has(ctx)) this.turnMedia = registration;
    return () => {
      if (this.turnMedia === registration) this.turnMedia = null;
    };
  }

  private acquireTurnMedia(
    ctx: OpenProjectSession,
    turnToken: string,
    relPath: string,
    ref: LiveGrowthMediaRef,
  ) {
    const active = this.activeTurnCtx;
    const registration = this.turnMedia;
    if (this.activeProject !== ctx || this.closingProjects.has(ctx) ||
        !active || active.turnToken !== turnToken || active.state.attemptId !== ref.attemptId ||
        active.state.sqlCommitted || active.abortController.signal.aborted ||
        registration?.ctx !== ctx || registration.turnToken !== turnToken) return null;
    return registration.media.acquire(relPath, ref);
  }

  private retainInteractiveCandidate(
    ctx: OpenProjectSession,
    candidate: BuiltInteractiveCandidate & {
      turnToken: string;
      order: number;
      casVersion: number;
      workerEpoch: number;
      emitPreviewReady?: boolean;
    },
  ): string | null {
    const active = this.activeTurnCtx;
    const activeKey = active ? (active.turnToken ?? active.state.attemptId) : undefined;
    if (
      this.activeProject !== ctx ||
      this.closingProjects.has(ctx) ||
      !active ||
      activeKey !== candidate.turnToken ||
      active.abortController.signal.aborted ||
      active.state.sqlCommitted
    ) {
      return null;
    }
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    if (sync?.casVersion !== candidate.casVersion || sync.workerEpoch !== candidate.workerEpoch) return null;

    // Clear stale candidates belonging to a prior turn or project session
    for (const [existingId, existing] of this.interactiveCandidates) {
      if (existing.turnToken !== candidate.turnToken || existing.ctx !== ctx) {
        this.interactiveCandidates.delete(existingId);
        void this.scheduleCandidateTmpCleanup(existing.tmpDir);
      }
    }

    const profile = ctx.ledger.getProjectPolicy(ctx.project.projectId)?.profile ?? ctx.engine.playtestProfile(ctx.project);
    const seed = candidate.seed ?? profile.defaultSeed;
    const sceneId = candidate.sceneId ?? profile.defaultSceneId;
    const latest = this.getLatestInteractiveCandidate(ctx);
    const same = [...this.interactiveCandidates.values()].find((entry) =>
      entry.artifact.artifactDigestHex === candidate.artifact.artifactDigestHex &&
      entry.seed === seed && entry.sceneId === sceneId);
    if (same) {
      if (same === latest) same.order = Math.max(same.order, candidate.order);
      if (candidate.emitPreviewReady !== false && (!same.previewReadyEmitted || (candidate.verified && !same.verified))) {
        same.previewReadyEmitted = true;
        same.verified = Boolean(same.verified || candidate.verified);
        this.emit({ type: "candidate_preview_ready", candidateId: same.id,
          artifactDigestHex: same.artifact.artifactDigestHex, verified: same.verified }, active.state.attemptId, active.turnToken);
      }
      return null;
    }
    if ((latest && latest.order >= candidate.order) || !this.makeRoomForCandidate(candidate.artifact.manifest.totalBytes)) return null;

    const id = randomUUID();
    const shouldEmitPreviewReady = candidate.emitPreviewReady !== false;
    this.interactiveCandidates.set(id, {
      ...candidate,
      seed,
      sceneId,
      ctx,
      id,
      previewReadyEmitted: shouldEmitPreviewReady,
    });

    if (shouldEmitPreviewReady) {
      this.emit(
        {
          type: "candidate_preview_ready",
          candidateId: id,
          artifactDigestHex: candidate.artifact.artifactDigestHex,
          verified: Boolean(candidate.verified),
        },
        active.state.attemptId,
        active.turnToken,
      );
    }
    return id;
  }

  private offerInteractiveCandidate(
    ctx: OpenProjectSession,
    candidate: BuiltInteractiveCandidate & { turnToken: string; order: number; casVersion: number; workerEpoch: number },
  ): boolean {
    return this.retainInteractiveCandidate(ctx, { ...candidate, emitPreviewReady: true }) !== null;
  }

  private releaseInteractiveCandidate(tmpDir: string): Promise<void> {
    return this.withPreviewLock(async () => {
      if (this.isCandidateTmpDirInUse(tmpDir)) {
        if (!this.isCandidateTmpDirRetained(tmpDir)) {
          this.deferredTmpDirCleanups.add(tmpDir);
        }
        return;
      }
      this.deferredTmpDirCleanups.delete(tmpDir);
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    });
  }

  private async discardInteractiveCandidateAsync(turnToken?: string): Promise<void> {
    const removedTmpDirs = new Set<string>();
    const removedTokens = new Set<string>();
    for (const [id, candidate] of this.interactiveCandidates) {
      if (turnToken === undefined || candidate.turnToken === turnToken) {
        this.interactiveCandidates.delete(id);
        removedTmpDirs.add(candidate.tmpDir);
        removedTokens.add(candidate.turnToken);
      }
    }
    if (turnToken !== undefined) removedTokens.add(turnToken);
    // Close active draft servers first so their mounted leases release before directory cleanup.
    await Promise.allSettled(
      [...removedTokens].map((tok) => this.draftPreviewManager.closeTurnCandidate(tok)),
    );
    await Promise.allSettled(
      [...removedTmpDirs].map((tmpDir) => this.scheduleCandidateTmpCleanup(tmpDir)),
    );
    await Promise.allSettled([...this.candidateTmpPendingCleanup]);
  }

  private discardInteractiveCandidate(turnToken: string): void {
    void this.discardInteractiveCandidateAsync(turnToken);
  }

  private async closeAllPlaySessions(): Promise<void> {
    if (this.playSessionManager) {
      await this.playSessionManager.closeAll().catch(() => {});
    }
    const ids = [...this.playSessionTmpDirs.keys()];
    await Promise.allSettled(ids.map((id) => this.cleanupPlaySessionTmpDir(id)));
    await Promise.allSettled([...this.playSessionTmpPendingCleanup]);
  }

  handlePlaySessionAction(
    params: StudioPlaySessionActionRequest,
    turnContext?: InteractiveTurnContext,
  ): Promise<StudioPlaySessionActionResult> {
    return handlePlaySessionActionOp(this.opsCtx, params, turnContext);
  }

  listPrepareOriginalTelemetry(limit = 50): PrepareOriginalTelemetryRecord[] {
    return this.prepareTelemetryStore.listRecent(limit);
  }

  getProjectPrepareOriginalTelemetry(projectId?: string): ProjectPrepareOriginalTelemetryLink[] {
    const ctx = this.activeProject;
    if (!ctx || this.closingProjects.has(ctx)) return [];
    const targetProjectId = projectId ?? ctx.project.projectId;
    if (targetProjectId !== ctx.project.projectId) return [];
    try {
      return ctx.ledger.listPrepareOriginalLinks(targetProjectId);
    } catch {
      return [];
    }
  }

  reconcilePrepareOriginalTelemetry(opts?: { includeOtherHostInstancesOnSamePid?: boolean }): number {
    return this.prepareTelemetryStore.reconcileInterruptedPreparations(opts);
  }

  async enhancePrompt(
    rawReq: EnhancePromptRequest,
    opts?: { signal?: AbortSignal; turnToken?: string },
  ): Promise<EnhancePromptResult> {
    if (rawReq.scope !== "prepare-original") return enhancePromptOp(this.opsCtx, rawReq, opts);
    if (rawReq.projectId || rawReq.projectSessionId || rawReq.engineId) {
      throw new Error("原创游戏方案必须在建项前准备。");
    }

    const operationId = `prep-op-${randomUUID()}`;
    const requestId = rawReq.requestId?.trim() || opts?.turnToken || operationId;
    const submittedAtWallMs = Date.now();
    const startedAtUtc = new Date(submittedAtWallMs).toISOString();
    const totalStartMs = performance.now();
    let serviceEntryWallMs: number | undefined;

    let enhanceAttemptId: string | null = null;
    let providerKind: string | null = null;
    let provider: string | null = null;
    let modelId: string | null = null;
    let errorPhase: "service" | "provider" | "parse" | "system" = "service";
    let cleanupFailed = false;
    const timingsMs: PrepareOriginalStageTimingsMs = { totalMs: 0 };

    // Persist `started` in app-data telemetry immediately (independent of activeProject!) so
    // an unexpected process crash leaves a detectable `incomplete` record on next startup.
    this.prepareTelemetryStore.recordStarted({
      operationId,
      requestId,
      ...(opts?.turnToken ? { turnToken: opts.turnToken } : {}),
      startedAtUtc,
    });

    const telemetryObserver: PrepareOriginalStageObserver = {
      onServiceEntry(info) {
        timingsMs.serviceEntryMs = info.durationMs;
        serviceEntryWallMs ??= Math.round(performance.timeOrigin + performance.now() - info.durationMs);
        enhanceAttemptId = info.enhanceAttemptId;
        providerKind = info.providerKind;
      },
      onProviderFirstChunk(durationMs) {
        if (timingsMs.providerFirstChunkMs === undefined) {
          timingsMs.providerFirstChunkMs = durationMs;
        }
      },
      onProviderSettled(info) {
        timingsMs.providerSettleMs = info.durationMs;
        if (info.provider) provider = info.provider;
        if (info.modelId) modelId = info.modelId;
      },
      onEnhanceParsed(durationMs) {
        timingsMs.enhanceParseMs = durationMs;
      },
      onCleanup(durationMs, failed) {
        timingsMs.cleanupMs = durationMs;
        cleanupFailed = failed;
      },
      onStageError(phase) {
        errorPhase = phase;
      },
    };

    try {
      const enhanced = await enhancePromptOp(this.opsCtx, rawReq, {
        ...opts,
        telemetryObserver,
        ...(this.prepareTelemetryCleanupFn ? { cleanupFn: this.prepareTelemetryCleanupFn } : {}),
      });

      const interpretStartMs = performance.now();
      let brief: ReturnType<typeof prepareOriginalIdea>;
      try {
        brief = prepareOriginalIdea(enhanced);
      } catch (parseErr) {
        errorPhase = "parse";
        throw parseErr;
      } finally {
        timingsMs.briefInterpretMs = performance.now() - interpretStartMs;
      }

      opts?.signal?.throwIfAborted();

      const registerStartMs = performance.now();
      const preparationId = randomUUID();
      for (const [id, preparation] of this.preparedIdeas) {
        if (preparation.expiresAt <= Date.now()) this.preparedIdeas.delete(id);
      }
      if (this.preparedIdeas.size >= 8) {
        const oldest = this.preparedIdeas.keys().next().value;
        if (oldest) this.preparedIdeas.delete(oldest);
      }
      timingsMs.preparationRegisterMs = performance.now() - registerStartMs;
      timingsMs.totalMs = performance.now() - totalStartMs;
      const finishedAtWallMs = Date.now();
      const finishedAtUtc = new Date(finishedAtWallMs).toISOString();
      const clockSample: PrepareOriginalClockSample = {
        submittedAtMs: submittedAtWallMs,
        ...(serviceEntryWallMs === undefined ? {} : { startedAtMs: serviceEntryWallMs }),
        finishedAtMs: finishedAtWallMs,
        durationMs: Math.max(0, Math.round(timingsMs.totalMs)),
      };

      const nonFatalCleanupCategory: PrepareOriginalErrorCategory | null =
        cleanupFailed ? "system_cleanup_error" : null;
      this.prepareTelemetryStore.recordFinished({
        operationId,
        requestId,
        preparationId,
        enhanceAttemptId,
        turnToken: opts?.turnToken ?? null,
        providerKind,
        provider: provider ?? brief.provider ?? null,
        modelId: modelId ?? brief.modelId ?? null,
        resolvedEngineId: brief.engineId,
        status: "succeeded",
        errorCategory: nonFatalCleanupCategory,
        timingsMs,
        startedAtUtc,
        finishedAtUtc,
      });

      const { projectId: _omitProject, linkedAtUtc: _omitLinked, ...telemetryLinkTemplate } =
        buildLedgerPrepareOriginalLink({
          preparationId,
          projectId: "__pending__",
          requestId,
          operationId,
          providerKind,
          provider: provider ?? brief.provider ?? null,
          modelId: modelId ?? brief.modelId ?? null,
          status: "succeeded",
          errorCategory: nonFatalCleanupCategory,
          timingsMs,
          startedAtUtc,
          finishedAtUtc,
        });

      this.preparedIdeas.set(preparationId, {
        brief,
        expiresAt: Date.now() + 15 * 60_000,
        operationId,
        clockSample,
        telemetryLinkTemplate,
      });
      return {
        ...brief,
        enhancedPrompt: sanitizePlanText(brief.enhancedPrompt) || brief.originalPrompt,
        ...(brief.direction ? {
          direction: {
            ...brief.direction,
            title: sanitizePlanText(brief.direction.title) || "原创游戏",
            playerAction: sanitizePlanText(brief.direction.playerAction) || "开始游戏",
            outcome: sanitizePlanText(brief.direction.outcome) || "体验游戏目标",
            requirements: brief.direction.requirements.map(sanitizePlanText).filter(Boolean),
            references: brief.direction.references.map(sanitizePlanText).filter(Boolean),
            directorSpec: sanitizeDirectorSpecDisplay(brief.direction.directorSpec),
          },
        } : {}),
        preparationId,
      };
    } catch (err) {
      timingsMs.totalMs = performance.now() - totalStartMs;
      const classified = classifyPrepareOriginalFailure(
        err,
        errorPhase,
        Boolean(opts?.signal?.aborted),
      );
      this.prepareTelemetryStore.recordFinished({
        operationId,
        requestId,
        preparationId: null,
        enhanceAttemptId,
        turnToken: opts?.turnToken ?? null,
        providerKind,
        provider,
        modelId,
        resolvedEngineId: null,
        status: classified.status,
        errorCategory: classified.errorCategory,
        timingsMs,
        startedAtUtc,
        finishedAtUtc: new Date().toISOString(),
      });
      if (classified.status === "cancelled") {
        throw Object.assign(new Error("已取消 Prompt 扩写"), { name: "AbortError" });
      }
      if (classified.errorCategory === "parse_error") {
        throw new Error("AI 扩写结果无法读取，请重新准备。");
      }
      throwVisibleTurnError(err);
    }
  }

  submitPlanTurn(
    rawReq: SubmitPlanTurnRequest,
    turnOpts?: { turnToken?: string; toolSurface?: "unified" | "legacy" },
  ): Promise<StudioPlanTurnResult> {
    return submitPlanTurnOp(this.opsCtx, rawReq, turnOpts).catch(throwVisibleTurnError);
  }

  submitAgentTurn(
    rawReq: SubmitAgentTurnRequest,
    turnOpts?: { turnToken?: string; toolSurface?: "unified" | "legacy" },
  ): Promise<TurnExecutionResult> {
    return submitAgentTurnOp(this.opsCtx, rawReq, turnOpts).catch(throwVisibleTurnError);
  }

  runFullShipVerification(
    rawReq: RunFullShipVerificationRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<RunFullShipVerificationRpcResult> {
    return runFullShipVerificationOp(this.opsCtx, rawReq, turnOpts, (shared) => {
      this.latestSharedVerificationByRev.set(shared.revision, shared);
    });
  }

  getLatestSharedVerification(revision?: number): HostSharedVerificationResult | null {
    if (revision !== undefined) {
      return this.latestSharedVerificationByRev.get(revision) ?? null;
    }
    let latest: HostSharedVerificationResult | null = null;
    for (const entry of this.latestSharedVerificationByRev.values()) {
      if (!latest || entry.revision >= latest.revision) latest = entry;
    }
    return latest;
  }

  createCasVerificationEvidenceStore(): CasVerificationEvidenceStore {
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    return new CasVerificationEvidenceStore({
      store: ctx.store,
      projectId: ctx.project.projectId,
    });
  }

  generateTtsAsset(
    rawReq: GenerateTtsAssetRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<StudioTtsAssetResult> {
    return generateTtsAssetOp(this.opsCtx, rawReq, turnOpts);
  }

  checkWorkspacePixelArt(
    rawReq: CheckWorkspacePixelArtRequest,
  ): Promise<PixelArtCheckReport & { path: string }> {
    return checkWorkspacePixelArtOp(this.opsCtx, rawReq);
  }

  processWorkspaceImage(
    rawReq: ProcessWorkspaceImageRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<StudioImageProcessResult> {
    return processWorkspaceImageOp(this.opsCtx, rawReq, turnOpts);
  }

  synthesizeProceduralAudio(
    rawReq: SynthesizeProceduralAudioRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<StudioProceduralAudioResult> {
    return synthesizeProceduralAudioOp(this.opsCtx, rawReq, turnOpts);
  }

  convertBlendToGlb(
    rawReq: ConvertBlendToGlbRequest,
  ): Promise<StudioAssetWriteResult<ConvertBlendToGlbResult>> {
    return convertBlendToGlbOp(this.opsCtx, rawReq);
  }

  useAssetFromLibrary(
    rawReq: UseAssetFromLibraryRequest,
  ): Promise<StudioAssetWriteResult<UseAssetFromLibraryResult>> {
    return useAssetFromLibraryOp(this.opsCtx, rawReq);
  }

  searchAmbientCgPbr(
    rawReq: SearchAmbientCgPbrRequest,
    signal?: AbortSignal,
  ): Promise<AmbientCgSearchResult> {
    return searchAmbientCgPbrOp(this.opsCtx, rawReq, signal);
  }

  fetchAmbientCgPbr(
    rawReq: FetchAmbientCgPbrRequest,
  ): Promise<StudioAssetWriteResult<FetchAmbientCgAssetResult>> {
    return fetchAmbientCgPbrOp(this.opsCtx, rawReq);
  }

  generateProcedural3DProp(
    rawReq: GenerateProcedural3DPropRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<StudioProcedural3DPropResult> {
    return generateProcedural3DPropOp(this.opsCtx, rawReq, turnOpts);
  }

  inflateImageTo3D(
    rawReq: InflateImageTo3DRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<StudioInflateImageTo3DResult> {
    return inflateImageTo3DOp(this.opsCtx, rawReq, turnOpts);
  }

  generateAndAdoptAsset(
    rawReq: GenerateAndAdoptAssetRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult & { candidateId: string; idempotencyKey: string; previewDataUrl?: string }> {
    return generateAndAdoptAssetOp(this.opsCtx, rawReq, turnOpts);
  }

  produceUiSkin(
    rawReq: import("./rpc.js").ProduceUiSkinRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<StudioUiSkinProduceResult> {
    return produceUiSkinOp(this.opsCtx, rawReq, turnOpts);
  }

  adoptInlineGeneratedImage(
    rawReq: AdoptInlineGeneratedImageRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<SessionAssetAdoptionOutcome> {
    return adoptInlineGeneratedImageOp(this.opsCtx, rawReq, turnOpts);
  }

  adoptVerifiedAssetToSession(
    rawReq: AdoptVerifiedAssetToSessionRequest,
  ): Promise<DispatchEditCommandResponse & { readonly assetId: string; readonly adoptedPath: string; readonly contentHash: string }> {
    const req = AdoptVerifiedAssetToSessionRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    return this.trackProjectWrite(ctx, undefined, (controller) =>
      adoptVerifiedAssetToSessionOp(this.opsCtx, req, controller.signal));
  }

  getMediaJobJournal() {
    return this.activeMediaContext?.mediaJobJournal ?? null;
  }

  updateLockedRules(
    rawReq: UpdateLockedRulesRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult> {
    return updateLockedRulesOp(this.opsCtx, rawReq, turnOpts);
  }

  updateArtDirection(
    rawReq: UpdateArtDirectionRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult> {
    return updateArtDirectionOp(this.opsCtx, rawReq, turnOpts);
  }

  getCompilationCacheStats(): CompilationCacheStats {
    return this.compilationCache.getStats();
  }

  getCreatorSessionState(rawReq: GetCreatorSessionStateRequest): Promise<CreatorSessionSnapshot> {
    return getCreatorSessionStateOp(this.creatorSessionBridge, rawReq);
  }

  dispatchEditCommand(rawReq: DispatchEditCommandRequest): Promise<DispatchEditCommandResponse> {
    return dispatchEditCommandOp(this.creatorSessionBridge, rawReq);
  }

  ackStageRevision(rawReq: AckStageRevisionRequest): Promise<AckStageRevisionResult> {
    return ackStageRevisionOp(this.creatorSessionBridge, rawReq);
  }

  undoEditCommand(
    rawReq: UndoEditCommandRequest,
  ): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }> {
    return undoEditCommandOp(this.creatorSessionBridge, rawReq);
  }

  redoEditCommand(
    rawReq: RedoEditCommandRequest,
  ): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }> {
    return redoEditCommandOp(this.creatorSessionBridge, rawReq);
  }

  createCreatorCheckpoint(rawReq: CreateCreatorCheckpointRequest): Promise<CreatorCheckpointResult> {
    return createCreatorCheckpointOp(this.creatorSessionBridge, rawReq);
  }

  resolveDeclaredNaturalLanguageEdit(
    rawReq: ResolveDeclaredNaturalLanguageEditRequest,
  ): Promise<NaturalLanguageEditResolution> {
    return resolveDeclaredNaturalLanguageEditOp(this.creatorSessionBridge, rawReq);
  }

  private getStudioUxDeps(): StudioUxHostDeps {
    return {
      opsCtx: this.opsCtx,
      creatorSessionBridge: this.creatorSessionBridge,
      startLanPreview: (req) => this.startLanPreview(req),
      getShareSummary: (req, opts) => this.getShareSummary(req, opts),
    };
  }

  planFastFirstPlayable(rawReq: PlanFastFirstPlayableRequest): FastFirstPlayablePlan {
    return planFastFirstPlayableOp(rawReq);
  }

  listArtRecipes(): ListArtRecipesResult {
    return listArtRecipesOp();
  }

  applyArtRecipe(rawReq: ApplyArtRecipeRequest): Promise<ApplyArtRecipeResult> {
    return applyArtRecipeOp(this.getStudioUxDeps(), rawReq);
  }

  runFeelABReplay(rawReq: RunFeelABReplayRequest): Promise<FeelABReplayResult> {
    return runFeelABReplayOp(this.getStudioUxDeps(), rawReq);
  }

  getQualificationReport(
    rawReq: GetQualificationReportRequest,
  ): Promise<FourLayerQualificationReport> {
    return getQualificationReportOp(this.getStudioUxDeps(), rawReq);
  }

  listExportTargetsGrouped(
    rawReq?: ListExportTargetsGroupedRequest,
  ): ExportTargetsGroupedResult {
    return listExportTargetsGroupedOp(rawReq);
  }

  async createStatefulShareBundle(
    rawReq: CreateStatefulShareBundleRequest,
    opts?: { configuredDeployProviders?: readonly string[] },
  ): Promise<CreateStatefulShareBundleResult> {
    const configuredDeployProviders =
      opts?.configuredDeployProviders ??
      (await this.secretStore.listConfiguredProviders()).filter((id) => isDeployCredentialId(id));
    return createStatefulShareBundleOp(this.getStudioUxDeps(), rawReq, {
      configuredDeployProviders,
    });
  }

  importShareFeedback(rawReq: ImportShareFeedbackRequest): Promise<ImportShareFeedbackResult> {
    return importShareFeedbackOp(this.getStudioUxDeps(), rawReq);
  }

  private async runOrchestratedTurn(params: RunOrchestratedTurnParams): Promise<TurnExecutionResult> {
    const { ctx, abortController } = params;
    this.assertNotClosing(ctx);
    abortController.signal.throwIfAborted();
    if (this.activeTurnCtx) {
      throw new Error(`Another turn (${this.activeTurnCtx.state.attemptId}) is already in progress`);
    }
    const activeSync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    if (activeSync?.activeAttemptId && activeSync.activeOwnerPid === process.pid) {
      throw new Error(
        `Another operation (${activeSync.activeAttemptId}) is already in progress`,
      );
    }
    if (this.refreshBusyFlag(ctx)) {
      throw new Error(
        `Project "${ctx.project.projectId}" is currently locked by another running Press Make process`,
      );
    }

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const projectPolicy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
    const effectiveVerificationTrack =
      projectPolicy?.profile.uiCraftProfile === "fighting-ui-v1"
        ? "full_gate"
        : params.verificationTrack;
    const existingSnap =
      sync && sync.previewRev !== null
        ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ?? undefined)
        : undefined;

    const turnState: ActiveTurnState = {
      attemptId: "pending",
      commandId: params.command.commandId,
      kind: params.kind,
      phase: "starting",
      startedAt: new Date().toISOString(),
      sqlCommitted: false,
      cancellable: true,
    };

    const isCreatorVisibleExecute = Boolean(
      params.recordVisibleChat && (params.kind === "create" || params.kind === "edit"),
    );
    const rawSession = params.sessionOverride ?? createDeterministicStudioSession(existingSnap);
    const effectiveSession = isCreatorVisibleExecute
      ? createCreatorChatSession(rawSession, {
          mode: "creator-execute",
          projectName: ctx.project.name,
          engineId: ctx.project.engineId,
        })
      : rawSession;
    const effectiveExtraSystemPromptBlocks = isCreatorVisibleExecute
      ? [...(params.extraSystemPromptBlocks ?? []), CREATOR_REPORTING_PROMPT_BLOCK]
      : params.extraSystemPromptBlocks;

    const orch = new TurnOrchestrator({
      project: ctx.project,
      workspaceDir: ctx.canonicalWorkspaceDir,
      ledger: ctx.ledger,
      store: ctx.store,
      engine: ctx.engine,
      ...(ctx.engine.getCompilationFingerprint ? { compilationProvider: this.compilationCache.asOrchestratorProvider() } : {}),
      session: effectiveSession,
      ...(this.externalStagingBaseDir ? { externalStagingBaseDir: this.externalStagingBaseDir } : {}),
      playtest: {
        suiteVersion: this.playtest.suiteVersion,
        run: (p) =>
          this.playtest.run({
            ...p,
            ...(params.turnToken ? { turnToken: params.turnToken } : {}),
          }),
      },
      onPhaseHook: (phase) => {
        if (phase === "after_sql_commit") {
          if (params.consumePlanId) this.pendingPlans.delete(params.consumePlanId);
          turnState.sqlCommitted = true;
          turnState.cancellable = false;
          turnState.phase = "syncing";
          this.fenceActiveTurnCallbacks();
          void this.discardInteractiveCandidateAsync(params.turnToken ?? turnState.attemptId);
          if (params.turnToken && this.activeProject === ctx && !this.closingProjects.has(ctx)) {
            this.emit({ type: "turn_committed", attemptId: turnState.attemptId }, turnState.attemptId, params.turnToken);
          }
          params.onSqlCommitted?.();
        }
      },
    });

    const settledPromise = orch
      .execute(
        params.command,
        (ev) => {
          if (ev.type === "turn_started") {
            turnState.attemptId = ev.attemptId;
            turnState.phase = "running";
            if (params.kind === "create" && ctx.project.preparedOriginal) {
              try {
                ctx.ledger.attachFirstAttemptToPrepareOriginal(ctx.project.projectId, ev.attemptId);
                const link = ctx.ledger.listPrepareOriginalLinks(ctx.project.projectId).at(-1);
                if (link) this.syncPrepareOriginalLink(link);
              } catch {
                // Telemetry correlation must never disrupt the first execute turn
              }
            }
          } else if (ev.type === "ai_repair_started") {
            turnState.phase = "repairing";
            this.fenceActiveTurnCallbacks();
          } else if (ev.type === "build_started") {
            turnState.phase = "building";
            this.fenceActiveTurnCallbacks();
          } else if (ev.type === "playtest_started") {
            turnState.phase = "playtesting";
            this.fenceActiveTurnCallbacks();
          } else if (ev.type === "playtest_finished") {
            turnState.phase = "committing";
          } else if (ev.type === "turn_cancelled" || ev.type === "turn_failed" || ev.type === "turn_settled") {
            this.fenceActiveTurnCallbacks();
          }
          const turnBoundary = ev.type === "turn_started" || ev.type === "turn_cancelled" ||
            ev.type === "turn_failed" || ev.type === "turn_settled";
          const outboundEvent = isCreatorVisibleExecute
            ? sanitizeRuntimeEventForDisplay(ev, "creator")
            : ev;
          this.emit(outboundEvent, ev.attemptId, turnBoundary ? params.turnToken : undefined);
        },
        {
          signal: abortController.signal,
          verifyActiveWorkspace: (baseline) =>
            verifyActiveWorkspaceOp(
              ctx,
              params.expectedLiveSourceRev ?? baseline,
              abortController.signal,
              params.manualEdits,
            ),
          ...(params.metadataOnly ? { metadataOnly: true } : {}),
          ...(params.verifyCandidateArtifact ? { verifyCandidateArtifact: params.verifyCandidateArtifact } : {}),
          ...(params.applyReadyDirectorArtwork ? { applyReadyDirectorArtwork: params.applyReadyDirectorArtwork } : {}),
          ...(params.approvedPlanContext ? { approvedPlanContext: params.approvedPlanContext } : {}),
          ...(params.authorizedRuleChangeIds
            ? { authorizedRuleChangeIds: params.authorizedRuleChangeIds }
            : {}),
          ...(params.allowCustomInstructionsChange ? { allowCustomInstructionsChange: true } : {}),
          ...(params.allowArtDirectionChange ? { allowArtDirectionChange: true } : {}),
          ...(params.skills ? { skills: params.skills } : {}),
          ...(effectiveExtraSystemPromptBlocks?.length
            ? { extraSystemPromptBlocks: effectiveExtraSystemPromptBlocks }
            : {}),
          ...(params.originalRequest ? { originalRequest: params.originalRequest } : {}),
          ...(params.recordVisibleChat ? { recordVisibleChat: true } : {}),
          ...(params.visibleUserPrompt ? { visibleUserPrompt: params.visibleUserPrompt } : {}),
          ...(params.stageScreenshotDataUrl
            ? { stageScreenshotDataUrl: params.stageScreenshotDataUrl }
            : {}),
          ...(params.userAttachments?.length
            ? { userAttachments: params.userAttachments }
            : {}),
          ...(params.resumeFromCandidateSourceRev
            ? { resumeFromCandidateSourceRev: params.resumeFromCandidateSourceRev }
            : {}),
          ...(params.resumeCandidateBaseline ? { resumeCandidateBaseline: params.resumeCandidateBaseline } : {}),
          ...(params.resumeFailureContext
            ? {
                resumeFailureContext: {
                  ...(params.resumeFailureContext.stage ? { stage: params.resumeFailureContext.stage } : {}),
                  summary: params.resumeFailureContext.summary,
                  details: params.resumeFailureContext.details,
                  ...(params.resumeFailureContext.screenshotDataUrls
                    ? { screenshotDataUrls: params.resumeFailureContext.screenshotDataUrls }
                    : {}),
                },
              }
            : {}),
          ...(params.maxAiRepairRounds !== undefined
            ? { maxAiRepairRounds: params.maxAiRepairRounds }
            : {}),
          ...(params.effortMode ? { effortMode: params.effortMode } : {}),
          ...(effectiveVerificationTrack ? { verificationTrack: effectiveVerificationTrack } : {}),
          ...(params.tryReuseVerifiedEvidence
            ? { tryReuseVerifiedEvidence: params.tryReuseVerifiedEvidence }
            : {}),
          toolSurface: resolveHostToolSurface(params.toolSurface),
        },
      )
      .then(async (res) => {
        if (res.committed && !res.replayed && !res.workspaceSyncPending && this.activeProject === ctx && !this.closingProjects.has(ctx)) {
          const previousSession = this.activeCreatorSession;
          const handoffResult = await runPostCommitDraftHandoff({
            workspaceDir: ctx.canonicalWorkspaceDir,
            projectId: ctx.project.projectId,
            projectSessionId: ctx.projectSessionId,
            engineId: ctx.project.engineId,
            ...(ctx.project.skeletonId ? { skeletonId: ctx.project.skeletonId } : {}),
            committedRevision: res.revision?.revision ?? null,
            ...(res.revision?.sourceRev ? { newBaseRev: res.revision.sourceRev } : {}),
            commandKind: params.kind,
            previousSession,
            ...(params.creatorPromotion ? { creatorPromotion: params.creatorPromotion } : {}),
            allocateNextEpoch: () => ++this.sessionEpochCounter,
            acquireWorkspaceLease: () => {
              const projectId = ctx.project.projectId;
              const lease = ctx.ledger.acquireMaintenanceLease(projectId);
              const release = () => this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
              try {
                const sync = ctx.ledger.getProjectSyncState(projectId);
                if (!sync || sync.pendingSyncSourceRev || (res.revision && sync.previewRev !== res.revision.revision)) {
                  throw new Error("The committed project revision changed before creator draft handoff");
                }
                return release;
              } catch (error) {
                release();
                throw error;
              }
            },
            openNextSession: (epoch, startFromCommittedSource) =>
              openHostCreatorSession({
                workspaceDir: ctx.canonicalWorkspaceDir,
                projectId: ctx.project.projectId,
                projectSessionId: ctx.projectSessionId,
                projectSessionEpoch: epoch,
                engineId: ctx.project.engineId,
                skeletonId: ctx.project.skeletonId,
                syncWorkspaceConfig: false,
                startFromCommittedSource,
                ...(res.revision?.sourceRev ? { expectedSourceRev: res.revision.sourceRev } : {}),
                mediaContext: this.activeMediaContext,
              }),
            isStillActive: () => this.activeProject === ctx && !this.closingProjects.has(ctx),
          });
          if (!handoffResult.abortedByClose && this.activeProject === ctx && !this.closingProjects.has(ctx)) {
            if (handoffResult.nextSession) {
              this.activeCreatorSession = handoffResult.nextSession;
              this.degradedCreatorSessionSnapshot = null;
            } else {
              if (this.activeCreatorSession === previousSession) this.activeCreatorSession = null;
              this.degradedCreatorSessionSnapshot = handoffResult.degradedSnapshot;
            }
          } else {
            handoffResult.nextSession?.close();
          }
        }
        if (!res.committed) {
          const candidateRev =
            res.failedDiagnosis?.candidateSourceRev ??
            res.resumableCandidate?.candidateSourceRev ??
            res.lockedRuleCandidate?.candidateSourceRev;
          if (candidateRev) {
            this.recordFailedCandidateSourceRev(ctx, candidateRev);
          }
        }
        if (res.committed && res.workspaceSyncPending && res.revision) {
          this.emit(
            {
              type: "turn_sync_pending",
              attemptId: res.attemptId,
              committedRevision: res.revision.revision,
            },
            res.attemptId,
          );
        }
        const latest = ctx.ledger.getProject(ctx.project.projectId);
        if (latest) {
          this.emit({
            type: "project_state_changed",
            bootstrapState: this.computeBootstrapState(ctx),
            previewRev: latest.pointers.previewRev,
            casVersion: latest.pointers.casVersion,
          });
        }
        if (!isCreatorVisibleExecute) {
          return res;
        }
        const safeErrorMessage = res.errorMessage
          ? sanitizeVisibleErrorMessage(res.errorMessage, "creator")
          : undefined;
        const safeFailedDiagnosis = res.failedDiagnosis
          ? {
              ...res.failedDiagnosis,
              headlineZh: sanitizeCreatorDisplayText(res.failedDiagnosis.headlineZh),
              summaryZh: sanitizeCreatorDisplayText(res.failedDiagnosis.summaryZh),
              itemsZh: res.failedDiagnosis.itemsZh.map((item) => sanitizeCreatorDisplayText(item)).filter(Boolean),
              rawReasons: res.failedDiagnosis.rawReasons.map((reason) => sanitizeCreatorDisplayText(reason)).filter(Boolean),
              failedAssertions: res.failedDiagnosis.failedAssertions.map((assertion) => ({
                ...assertion,
                name: sanitizeCreatorDisplayText(assertion.name) || "未通过的试玩检查",
                ...(assertion.message ? { message: sanitizeCreatorDisplayText(assertion.message) } : {}),
              })),
              consoleErrors: res.failedDiagnosis.consoleErrors.map((line) => sanitizeCreatorDisplayText(line)).filter(Boolean),
              pageErrors: res.failedDiagnosis.pageErrors.map((line) => sanitizeCreatorDisplayText(line)).filter(Boolean),
            }
          : undefined;
        return {
          ...res,
          ...(res.generatedImages ? {
            generatedImages: res.generatedImages.map((image) => ({
              ...image,
              filename: sanitizePlanText(image.filename) || "生成的图片",
              ...(image.prompt ? { prompt: sanitizePlanText(image.prompt) } : {}),
            })),
          } : {}),
          ...(safeErrorMessage !== undefined ? { errorMessage: safeErrorMessage } : {}),
          ...(safeFailedDiagnosis ? { failedDiagnosis: safeFailedDiagnosis } : {}),
        };
      })
      .finally(async () => {
        this.fenceActiveTurnCallbacks();
        const candidateKey = params.turnToken ?? turnState.attemptId;
        await this.discardInteractiveCandidateAsync(candidateKey);
        if (this.activeTurnCtx?.settledPromise === settledPromise) {
          this.activeTurnCtx = null;
        }
      });

    this.activeTurnCtx = {
      state: turnState,
      ...(params.turnToken ? { turnToken: params.turnToken } : {}),
      abortController,
      settledPromise,
    };
    return settledPromise;
  }
}
