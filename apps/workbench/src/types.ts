import type { PressMakeCloudDesktopBridge } from "@pressmake/cloud-contract";
import type {
  AcpDiscoveryStatus,
  AiRequestErrorDiagnosis,
  AiSettings,
  ArtDirection,
  ArtDirectionPresetId,
  ArtRecipe,
  ArtRecipeFamilyId,
  AssetsManifest,
  AudioPresetId,
  AudioAssetGenerationOutcome,
  CreatorCheckpointResult,
  CreatorSessionSnapshot,
  DevicePerformanceBudgetEvaluation,
  DispatchEditCommandResponse,
  EditCommand,
  EditCommandApplyPolicy,
  EditCommandInput,
  EditPatchValue,
  EditablePropSpec,
  FixedVersionSharePayload,
  ImageAssetGenerationOutcome,
  LiveGrowthMediaRef,
  MediaOperationKind,
  Model3dAssetTier,
  Model3dGenerationOutcome,
  NaturalLanguageEditResolution,
  PlaytestFeedbackCategory,
  PlaytestShareFeedback,
  ProjectedRuntimeArtRecipeBinding,
  ShareDistributionChannel,
  SpeechAssetGenerationOutcome,
  StagePatchAck,
  TargetDeviceProfileId,
  GlbRuntimeIntake,
  GlbRuntimeProfile,
  BuiltinProviderOverride,
  ByokApiProtocol,
  ByokPresetId,
  CapabilityModelOption,
  ChatHistoryItem,
  ClaudeCodeDiscoveryStatus,
  CodexDiscoveryStatus,
  CustomProviderConfig,
  DesignConstraints,
  DirectorSpec,
  EnhancePromptRequest,
  EnhancePromptResult,
  ExecutionPlanProposal,
  FailedCandidateBaseline,
  FailedPlaytestDiagnosis,
  GameConfig,
  GeneratedTurnImage,
  ImageAdapterProtocol,
  InterruptedTurnSummary,
  LockedRule,
  ResolvedVerificationTrack,
  TurnEffortMode,
  TurnVerificationTrack,
  MediaCapabilitiesStatus,
  MediaDefaults,
  MediaModelRef,
  PixelArtCheckItem,
  PixelArtCheckReport,
  PlayableAdBudgetTier,
  PlayableAdMode,
  PlaytestEvidence,
  ProjectCostSummary,
  ProjectMeta,
  ProjectPointers,
  ProjectSkillSummary,
  Prop3DPresetId,
  ProviderCapability,
  ProviderCatalogEntry,
  RevisionCodeDiff,
  RevisionDiffLine,
  RevisionFileDiffEntry,
  RevisionRecord,
  SpeechAdapterProtocol,
  StableObjectRef,
  TtsAssetPreview,
  TtsSpeakerSpec,
  TurnQuestionnaire,
  UserPromptImageAttachment,
  WorkspaceEditConflict,
} from "@pressmake/protocol";

export type {
  AiRequestErrorDiagnosis,
  ArtDirection,
  ArtDirectionPresetId,
  AudioPresetId,
  BuiltinProviderOverride,
  CapabilityModelOption,
  ChatHistoryItem,
  CustomProviderConfig,
  DirectorSpec,
  EnhancePromptRequest,
  EnhancePromptResult,
  ImageAdapterProtocol,
  MediaDefaults,
  MediaModelRef,
  PixelArtCheckItem,
  PixelArtCheckReport,
  ProjectSkillSummary,
  ProviderCapability,
  ProviderCatalogEntry,
  RevisionCodeDiff,
  RevisionDiffLine,
  RevisionFileDiffEntry,
  SpeechAdapterProtocol,
};

export type WorkbenchTheme = "dark" | "light";
export type WorkbenchTab = "game" | "tuning" | "assets" | "code" | "diff";

export interface WorkspaceFileEntry {
  path: string;
  bytes: number;
  kind: "code" | "json" | "image" | "audio" | "model3d" | "other";
  editable: boolean;
  collectedMediaOperations?: WorkspaceMediaOperationRef[];
}

export interface WorkspaceMediaOperationRef {
  kind: "model3d" | "sfx" | "music";
  operationId: string;
}

export interface WorkspaceFileContent {
  path: string;
  content: string;
  bytes: number;
  sha256Hex: string;
}

export interface GlbInspectionReport {
  valid: boolean;
  version: number;
  fileBytes: number;
  jsonChunkBytes: number;
  binChunkBytes: number;
  generator?: string;
  sceneCount: number;
  nodeCount: number;
  meshCount: number;
  primitiveCount: number;
  materialCount: number;
  textureCount: number;
  animationCount: number;
  vertexCount: number;
  triangleCount: number;
  selfContained: boolean;
  externalUris: string[];
  bounds: { min: [number, number, number]; max: [number, number, number]; size: [number, number, number] } | null;
  warnings: string[];
}

export interface WorkspaceMediaAssetPreview {
  path: string;
  kind: "audio" | "image" | "model3d" | "vfx";
  bytes: number;
  mimeType?: string;
  dataUrl?: string;
  width?: number;
  height?: number;
  durationSec?: number;
  glb?: GlbInspectionReport;
}

export interface ByokPresetDefinition {
  id: ByokPresetId;
  displayName: string;
  providerId: string;
  defaultModelId: string;
  suggestedModels: readonly string[];
  defaultBaseUrl: string;
  defaultApiProtocol: ByokApiProtocol;
  requiresBaseUrl: boolean;
}

export interface ByokModelCatalogItem {
  id: string;
  name: string;
  providerId: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  thinkingLevels?: NonNullable<AiSettings["byok"]["thinkingLevel"]>[];
  supportsImages?: boolean;
  source: "live" | "builtin" | "preset";
  recommended?: boolean;
}

export interface ByokModelDiscoveryResult {
  presetId: ByokPresetId;
  providerId: string;
  source: "live" | "builtin" | "preset";
  models: ByokModelCatalogItem[];
  fetchedAt: string;
  warning?: string;
  errorMessage?: string;
}

export interface ByokConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  providerId: string;
  modelId: string;
  replyPreview?: string;
  errorMessage?: string;
}

export interface DesktopInfo {
  appVersion: string;
  electronVersion: string;
  chromiumVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  isPackaged: boolean;
  workbenchOrigin: string;
  managedProjectsRoot: string;
  encryptionAvailable: boolean;
  mcpCliPath?: string;
}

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

export interface ListManagedProjectsOptions {
  mode?: "rail" | "full";
  includeDiskBytes?: boolean;
  coverLimit?: number;
  bypassDiskBytesCache?: boolean;
}

export interface CasStorageUsage {
  totalBytes: number;
  blobsBytes: number;
  sourcesBytes: number;
  artifactsBytes: number;
  evidenceBytes: number;
  candidatesBytes: number;
  stagingBytes: number;
  blobCount: number;
  sourceSnapshotCount: number;
  artifactCount: number;
  evidenceCount: number;
  reclaimableBytes: number;
}

export interface CasPruneResult {
  freedBytes: number;
  removedSources: number;
  removedArtifacts: number;
  removedEvidence: number;
  removedCandidates: number;
  removedBlobs: number;
  usageAfter: CasStorageUsage;
}

export interface StudioTemplateCatalogItem {
  skeletonId: string;
  engineId: "phaser-2d" | "three-3d" | "godot-4";
  name: string;
  nameZh: string;
  genre: string;
  aspect: "16:9" | "9:16";
  tagline: string;
  defaultSceneId: string;
  coverImage?: string;
  palette: readonly [string, string, string];
  highlights: readonly string[];
  starterPromptRecipes: readonly string[];
}

export interface StudioEngineCatalogItem {
  engineId: "phaser-2d" | "three-3d" | "godot-4";
  displayName: string;
  tagline: string;
  defaultSkeletonId: string;
  defaultProjectName: string;
  blankSkeletonId?: string;
  blankProjectName?: string;
  blankTagline?: string;
  requiresLocalRuntime: boolean;
  templates?: readonly StudioTemplateCatalogItem[];
}

export interface GodotEnvironmentStatus {
  generation: number;
  available: boolean;
  found: boolean;
  version?: string;
  executablePath?: string;
  problem: "old" | "mono" | "custom" | "unknown" | null;
  webTemplatesInstalled: boolean;
  templatesFolder?: string;
  selfContained: boolean;
  details?: string;
  configuredPath: string;
}

export interface GodotTemplateInstallStatus {
  state: "idle" | "running" | "done" | "failed" | "cancelled";
  version?: string;
  receivedBytes: number;
  totalBytes: number;
  currentFile?: string;
  error?: string;
}

export interface PreviewSessionInfo {
  isDraft?: true;
  candidateId?: string;
  turnToken?: string;
  projectSessionId: string;
  baseUrl: string;
  origin: string;
  revision: number | null;
  isPrebuiltSample: boolean;
  artifactDigestHex: string;
  artifactDigestLabel: string;
  bridgeNonce: string;
  frameAncestorsOrigin: string;
  seed: number;
  sceneId: string;
}

export interface DraftPreviewRequest {
  projectId: string;
  projectSessionId: string;
  expectedBaseRevision?: number;
  expectedBaseCasVersion?: number;
  candidateId?: string;
  deferActivation?: boolean;
  seed?: number;
  sceneId?: string;
  edits?: Array<{ path: string; content: string }>;
  tuningPatch?: Record<string, number | boolean>;
}

export type DraftPreviewResult =
  | { superseded: true; draftId: string; draftGeneration: number }
  | (Omit<PreviewSessionInfo, "isPrebuiltSample" | "revision"> & {
      superseded?: false;
      isDraft: true;
      draftId: string;
      draftGeneration: number;
      baseRevision: number | null;
      buildDurationMs: number;
      warnings: string[];
    });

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

export interface StageConsoleEntry {
  id: string;
  level: "log" | "info" | "warn" | "error";
  source: "console" | "window_error" | "unhandled_rejection";
  message: string;
  stack?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
  timestamp: string;
}

export interface ActiveTurnState {
  attemptId: string;
  commandId: string;
  kind: string;
  phase: "starting" | "running" | "repairing" | "building" | "playtesting" | "committing" | "syncing";
  startedAt: string;
  sqlCommitted: boolean;
  cancellable: boolean;
}

export interface ProjectSyncState {
  projectId: string;
  syncedCasVersion: number;
  pendingSyncSourceRev?: string | null;
  baselineSourceRev?: string | null;
  activeAttemptId: string | null;
  updatedAt: string;
}

export interface StudioProjectSnapshot {
  projectSessionId: string;
  project: ProjectMeta;
  workspaceDir: string;
  pointers: ProjectPointers;
  syncState: ProjectSyncState;
  bootstrapState: "uninitialized" | "bootstrapping_v1" | "ready" | "needs_repair";
  busyByOtherProcess: boolean;
  needsRepair: boolean;
  repairReason?: string;
  workspaceBackupDir?: string;
  activeTurn: ActiveTurnState | null;
  revisions: RevisionRecord[];
  config: GameConfig | null;
  constraints?: DesignConstraints | null;
  assetsManifest: AssetsManifest | null;
  preview: PreviewSessionInfo | null;
  costSummary?: ProjectCostSummary;
}

export interface TurnExecutionResult {
  attemptId: string;
  committed: boolean;
  replayed?: boolean;
  revision?: RevisionRecord;
  evidence?: PlaytestEvidence;
  keptRevision: number | null;
  workspaceSyncPending?: boolean;
  sqlCommitMs?: number;
  violatedRuleIds?: string[];
  lockedRuleCandidate?: FailedCandidateBaseline & { candidateSourceRev: string };
  resumableCandidate?: FailedCandidateBaseline & { candidateSourceRev: string };
  repairAttempts?: number;
  reusedCandidatePlaytest?: boolean;
  assistantMessage?: string;
  generatedImages?: GeneratedTurnImage[];
  usage?: {
    provider: string;
    modelId: string;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    contextInputTokens?: number;
    costUsd: number;
  };
  failedDiagnosis?: FailedPlaytestDiagnosis;
  workspaceConflict?: WorkspaceEditConflict;
  errorCode?: string;
  errorMessage?: string;
  verificationTrack?: ResolvedVerificationTrack;
  needsFullShipCheck?: boolean;
  rollbackTimingMs?: {
    sqlCommitMs: number;
    verifyAndSqlMs?: number;
    totalMs: number;
  };
}

export interface FullShipVerificationResult {
  ok: boolean;
  revision: number;
  verificationLevel: string;
  needsFullShipCheck: boolean;
  durationMs?: number;
  reasons?: string[];
}

export interface ShareSummaryResponse {
  revision: number | null;
  readiness: {
    readyForInstantShare: boolean;
    recommendsFullShipCheck: boolean;
    reasonZh: string;
    status: string;
  };
  options: {
    configuredProviders: string[];
    oneClickCloudReady: boolean;
    primary: Array<{ id: string; labelZh: string; ready: boolean }>;
  };
}

export interface EnginePluginItem {
  id: string;
  engineId: string;
  name: string;
  nameZh: string;
  descriptionZh: string;
  enabled: boolean;
  defaultEnabled: boolean;
  requiresLocalBinary: boolean;
}

export interface EnginePluginsResponse {
  plugins: EnginePluginItem[];
  enabledPlugins: string[];
}

export interface OnboardingCapabilitiesResponse {
  aiReady: boolean;
  recommendedEngine: string;
  detectedLocalAgents: string[];
  managedCloudConfigured: boolean;
  threeDAssetPipeline: {
    mode: string;
    ready: boolean;
    blenderInstalled: boolean;
    needsSetup: boolean;
    summaryZh: string;
  };
  optionalPlugins: {
    godotInstalled: boolean;
    godotEnabled: boolean;
  };
  shareHosting: {
    configuredProviders: string[];
    instantLanReady: boolean;
    singleHtmlReady: boolean;
    oneClickCloudReady: boolean;
  };
  quickStartSteps: Array<{
    id: string;
    titleZh: string;
    detailZh: string;
    done: boolean;
  }>;
}

export interface StudioPlanTurnResult {
  attemptId: string;
  ok: boolean;
  cancelled?: boolean;
  baseRevision: number;
  baseSourceRev: string;
  finalText: string;
  plan?: ExecutionPlanProposal;
  questionnaire?: TurnQuestionnaire;
  usage?: {
    provider: string;
    modelId: string;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    contextInputTokens?: number;
    costUsd: number;
  };
  errorMessage?: string;
}

export interface CancelActiveTurnResult {
  outcome: "no_active_turn" | "cancelled" | "already_committed_syncing";
  attemptId?: string;
}

export interface RevisionEvidenceResponse {
  revision: RevisionRecord;
  evidence: PlaytestEvidence;
  frames: Array<{ name: string; dataUrl: string }>;
  auditFrames?: Array<{ name: string; dataUrl: string; tick: number }>;
}

export interface RevisionDiffSummary {
  revision: RevisionRecord;
  previousRevision: RevisionRecord | null;
  configValues: Record<string, number | boolean>;
  previousConfigValues: Record<string, number | boolean> | null;
  assetSlots: Array<{
    slotId: string;
    label: string;
    adoptedPath: string;
    adoptedHash: string;
    source: string;
  }>;
  previousAssetSlots: Array<{
    slotId: string;
    label: string;
    adoptedPath: string;
    adoptedHash: string;
    source: string;
  }> | null;
  fileDiff?: RevisionCodeDiff;
}

export interface SequencedStudioEvent {
  seq: number;
  projectId: string | null;
  projectSessionId: string | null;
  attemptId?: string;
  turnToken?: string;
  timestamp: string;
  event: Record<string, unknown>;
}

export interface ProjectedStageObject {
  parentId?: string;
  sceneId?: string;
  objectId: string;
  label: string;
  kind: string;
  screenBounds?: { x: number; y: number; w: number; h: number };
  worldPos?: { x: number; y: number; z?: number };
  visible?: boolean;
  tuningKeys?: string[];
  assetSlotId?: string | null;
  editableProps?: EditablePropSpec[];
  aliases?: string[];
  props?: Record<string, string | number | boolean | null>;
}

export interface StageFramePushPayload {
  captureId: string;
  projectSessionId: string;
  seq: number;
  timestampMs: number;
  width: number;
  height: number;
  format: "jpeg" | "png";
  mimeType: "image/jpeg" | "image/png";
  bytes: Uint8Array;
}

export interface StageProjectionPerf {
  fps?: number;
  frameTimeMs?: number;
  heapUsedMb?: number;
}

export type StageProfilerHealth = "good" | "warn" | "bad" | "unknown";

export interface StageProfilerSample {
  timestampMs: number;
  tick: number;
  sceneId: string;
  seed: number;
  fps: number | null;
  frameTimeMs: number | null;
  heapUsedMb: number | null;
  source: "perf" | "estimated" | "none";
  health: StageProfilerHealth;
}

export type StageViewportPreset =
  | "desktop-16x9"
  | "mobile-9x16"
  | "mobile-landscape"
  | "square-1x1";

export interface StageProjectionSnapshot {
  sceneId: string;
  seed: number;
  phase: string;
  tick: number;
  score: number;
  ringsPassed: number;
  totalRings: number;
  hull: number;
  maxHull: number;
  boostCharge: number;
  selectedObjectId: string | null;
  appliedRevision?: number;
  viewport: {
    cssWidth: number;
    cssHeight: number;
    dpr: number;
    contentRect?: { x: number; y: number; width: number; height: number };
  };
  objects: ProjectedStageObject[];
  perf?: StageProjectionPerf;
}

export type WorkbenchAudioAssetOutcome = AudioAssetGenerationOutcome & {
  budget?: { bytes: number; kb: number; bitrateKbps: number; budgetStatus: string; recommendation?: string };
};
export type WorkbenchModel3dOutcome =
  | (Omit<Extract<Model3dGenerationOutcome, { outcome: "completed" }>, "bytes"> & { bytes: number; glbBase64: string; readiness?: GlbRuntimeIntake; readinessUnavailable?: boolean })
  | (Extract<Model3dGenerationOutcome, { outcome: "pending" }> & {
      phase?: "queued" | "generating" | "exporting";
      stageMessage?: string;
    })
  | Exclude<Model3dGenerationOutcome, { outcome: "completed" | "pending" }>;

export interface WorkbenchMediaJobReadyNotice {
  readonly jobId: string;
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly kind: MediaOperationKind;
  readonly operationId: string;
  readonly outputPath?: string;
  readonly outcome: "completed" | "failed" | "unknown_outcome";
  readonly provider: string;
  readonly model: string;
  readonly providerJobId?: string;
  readonly errorMessage?: string;
  readonly settledAt: string;
  readonly version: number;
}

export interface WorkshopProjectSession {
  projectId: string;
  projectSessionId: string;
}
export interface WorkshopAssetWriteRequest extends WorkshopProjectSession {
  expectedRevision: number;
  expectedCasVersion: number;
  turnToken: string;
}
export type WorkshopAssetWriteResult<T> = TurnExecutionResult & { assetResult?: T };

export interface SlotPreviewExpectation {
  revision: number;
  casVersion: number;
  slotId: string;
  adoptedHash: string;
  adoptedPath: string;
}

export interface PressMakeDesktopBridge extends Partial<PressMakeCloudDesktopBridge> {
  getDesktopInfo(): Promise<DesktopInfo>;
  getHostStatus(): Promise<Record<string, unknown>>;
  getProjectState(): Promise<StudioProjectSnapshot>;
  createManagedProject(req?: {
    name?: string;
    engineId?: "phaser-2d" | "three-3d" | "godot-4";
    skeletonId?: string;
    initialPrompt?: string;
    preparationId?: string;
    autoBootstrapV1?: boolean;
  }): Promise<StudioProjectSnapshot>;
  createProjectAtAuthorizedDir(req: {
    targetDir: string;
    name: string;
    engineId?: "phaser-2d" | "three-3d" | "godot-4";
    skeletonId?: string;
    initialPrompt?: string;
    autoBootstrapV1?: boolean;
  }): Promise<StudioProjectSnapshot>;
  openProject(req: {
    projectDir: string;
    autoBootstrapV1?: boolean;
  }): Promise<StudioProjectSnapshot>;
  closeProject(): Promise<{ ok: boolean }>;
  ensureV1Bootstrapped(req: {
    projectId: string;
    projectSessionId: string;
    turnToken?: string;
  }): Promise<TurnExecutionResult | null>;
  startPreview(req: {
    projectId: string;
    projectSessionId: string;
    revision?: number;
    seed?: number;
    sceneId?: string;
  }): Promise<PreviewSessionInfo>;
  stopPreview(): Promise<{ ok: boolean }>;
  startDraftPreview?(req: DraftPreviewRequest): Promise<DraftPreviewResult>;
  settleDraftPreview?(req: { projectId: string; projectSessionId: string; draftGeneration: number; accept: boolean }): Promise<boolean>;
  stopDraftPreview?(req: Pick<DraftPreviewRequest, "projectId" | "projectSessionId">): Promise<{ ok: boolean; stoppedActiveDraft: boolean }>;
  startLanPreview(req: {
    projectId: string;
    projectSessionId: string;
    revision?: number;
    seed?: number;
    sceneId?: string;
  }): Promise<LanPreviewSessionInfo>;
  stopLanPreview(): Promise<{ ok: boolean }>;
  getLanPreviewStatus(): Promise<LanPreviewSessionInfo | null>;
  submitTuningSave(req: {
    projectId: string;
    projectSessionId: string;
    expectedRevision: number;
    expectedCasVersion: number;
    tuningPatch: Record<string, number | boolean>;
    turnToken?: string;
  }): Promise<TurnExecutionResult>;
  getCreatorSessionState?(req: {
    projectId: string;
    projectSessionId?: string;
    projectSessionEpoch?: number;
    syncEntities?: Array<{
      objectId: string;
      sceneId?: string;
      label: string;
      kind: string;
      parentId?: string;
      tuningKeys?: string[];
      assetSlotId?: string | null;
      editableProps?: EditablePropSpec[];
      props?: Record<string, EditPatchValue>;
      aliases?: string[];
    }>;
  }): Promise<CreatorSessionSnapshot>;
  dispatchEditCommand?(req: {
    projectId: string;
    projectSessionId?: string;
    command: EditCommandInput;
  }): Promise<DispatchEditCommandResponse>;
  ackStageRevision?(req: {
    projectId: string;
    projectSessionId?: string;
    projectSessionEpoch: number;
    appliedRevision: number;
    ok: boolean;
    operationId?: string;
    entityId?: string;
    appliedProps?: Record<string, EditPatchValue>;
    applyPolicy?: EditCommandApplyPolicy;
    error?: string;
  }): Promise<{ accepted: boolean; reason?: string; ack: StagePatchAck; snapshot: CreatorSessionSnapshot }>;
  undoEditCommand?(req: {
    projectId: string;
    projectSessionId?: string;
    projectSessionEpoch?: number;
    discardDraftAtRevision?: number;
    expectedOperationId?: string;
  }): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }>;
  redoEditCommand?(req: {
    projectId: string;
    projectSessionId?: string;
    projectSessionEpoch?: number;
  }): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }>;
  createCreatorCheckpoint?(req: {
    projectId: string;
    projectSessionId?: string;
    projectSessionEpoch?: number;
    label?: string;
    promoteToRevision?: boolean;
    expectedSlotPreview?: SlotPreviewExpectation;
    turnToken?: string;
  }): Promise<CreatorCheckpointResult>;
  resolveDeclaredNaturalLanguageEdit?(req: {
    projectId: string;
    projectSessionId?: string;
    text: string;
    selectedEntityId?: string | null;
    operationId?: string;
  }): Promise<NaturalLanguageEditResolution>;
  planFastFirstPlayable?(req: {
    prompt: string;
    engineId?: "phaser-2d" | "three-3d" | "godot-4";
    artDirectionHint?: string;
    preferredArtRecipeFamily?: ArtRecipeFamilyId;
    projectName?: string;
  }): Promise<FastFirstPlayablePlanResponse>;
  listArtRecipes?(): Promise<{
    defaultFamilyId: ArtRecipeFamilyId;
    recipes: readonly ArtRecipe[];
  }>;
  applyArtRecipe?(req: {
    projectId: string;
    projectSessionId?: string;
    recipeId: ArtRecipeFamilyId;
    operationId?: string;
    projectSessionEpoch?: number;
    expectedDocumentRevision?: number;
  }): Promise<
    DispatchEditCommandResponse & {
      recipe: ArtRecipe;
      runtimeBinding: ProjectedRuntimeArtRecipeBinding;
      entityId: "world-art-recipe";
    }
  >;
  runFeelABReplay?(req: {
    projectId: string;
    projectSessionId?: string;
    bookmarkId: string;
    variantA: Record<string, number | boolean>;
    variantB: Record<string, number | boolean>;
    seed?: number;
    capabilityPack?: "action-driving" | "tactile-object-studio" | "rule-puzzle-mechanics";
  }): Promise<FeelABReplayResponse>;
  getQualificationReport?(req: {
    projectId: string;
    projectSessionId?: string;
    revision?: number;
  }): Promise<FourLayerQualificationReportResponse>;
  listExportTargetsGrouped?(req?: {
    engineId?: "phaser-2d" | "three-3d" | "godot-4";
  }): Promise<ExportTargetsGroupedResponse>;
  createStatefulShareBundle?(req: {
    projectId: string;
    projectSessionId?: string;
    channel: ShareDistributionChannel;
    revision?: number;
    targetDeviceProfile?: TargetDeviceProfileId;
  }): Promise<{
    sharePayload: FixedVersionSharePayload;
    existingFeedbacks: readonly StoredShareFeedbackEntry[];
  }>;
  importShareFeedback?(req: {
    projectId: string;
    projectSessionId?: string;
    feedback: PlaytestShareFeedback | string;
  }): Promise<ImportShareFeedbackResponse>;
  submitRollback(req: {
    projectId: string;
    projectSessionId: string;
    targetRevision: number;
    expectedRevision: number;
    expectedCasVersion: number;
    turnToken?: string;
  }): Promise<TurnExecutionResult>;
  importAndAdoptLocalAsset(req: {
    projectId: string;
    projectSessionId: string;
    slotId: string;
    expectedRevision: number;
    expectedCasVersion: number;
    promoteToRevision?: boolean;
    turnToken?: string;
  } & ({ sourceFilePath: string } | { referenceImageDataUrl: string })): Promise<TurnExecutionResult>;
  adoptVerifiedAssetToSession?(req: {
    projectId: string;
    projectSessionId?: string;
    slotId: string;
    entityId?: string;
    sourceFilePath?: string;
    mediaJobId?: string;
    candidateId?: string;
    adoptedPath?: string;
    operationId?: string;
    expectedDocumentRevision?: number;
    projectSessionEpoch?: number;
    applyPolicy?: "live" | "next_restart";
    source?: "chat" | "slider" | "stage_direct" | "inspector" | "undo_redo";
    label?: string;
  }): Promise<
    DispatchEditCommandResponse & {
      readonly assetId: string;
      readonly adoptedPath: string;
      readonly contentHash: string;
    }
  >;
  submitAgentTurn(req: {
    projectId: string;
    projectSessionId: string;
    prompt: string;
    expectedRevision: number;
    expectedCasVersion: number;
    selectedObject?: StableObjectRef;
    stageScreenshotDataUrl?: string;
    userAttachments?: UserPromptImageAttachment[];
    resumeFromCandidateSourceRev?: string;
    resumeCandidateBaseline?: FailedCandidateBaseline;
    resumeFailureContext?: {
      stage?: "validation" | "build" | "playtest";
      summary: string;
      details: string[];
      screenshotDataUrls?: string[];
    };
    authorizedRuleChangeIds?: string[];
    maxAiRepairRounds?: number;
    approvedPlanId?: string;
    expectedBaseSourceRev?: string;
    effortMode?: TurnEffortMode;
    verificationTrack?: TurnVerificationTrack;
    turnToken?: string;
  }): Promise<TurnExecutionResult>;
  submitPlanTurn(req: {
    projectId: string;
    projectSessionId: string;
    prompt: string;
    expectedRevision: number;
    expectedCasVersion: number;
    selectedObject?: StableObjectRef;
    stageScreenshotDataUrl?: string;
    userAttachments?: UserPromptImageAttachment[];
    questionnaireAnswers?: Record<string, string | string[]>;
    effortMode?: TurnEffortMode;
    turnToken?: string;
  }): Promise<StudioPlanTurnResult>;
  enhancePrompt?(req: EnhancePromptRequest): Promise<EnhancePromptResult>;
  cancelEnhancePrompt?(req?: { requestId?: string }): Promise<{ cancelled: number }>;
  resetChatSession(req: {
    projectId: string;
    projectSessionId: string;
  }): Promise<{ ok: boolean }>;
  compactChatSession(req: {
    projectId: string;
    projectSessionId: string;
    customInstructions?: string;
  }): Promise<CompactChatSessionResult>;
  getChatHistory(req: {
    projectId: string;
    projectSessionId: string;
    revision?: number;
  }): Promise<{
    items: ChatHistoryItem[];
    adapterKind: string;
    revision: number;
    interruptedTurn?: InterruptedTurnSummary;
  }>;
  generateAndAdoptAsset(req: {
    projectId: string;
    projectSessionId: string;
    slotId: string;
    expectedRevision: number;
    expectedCasVersion: number;
    promoteToRevision?: boolean;
    turnToken?: string;
  } & ({
    prompt: string;
    providerId?: string;
    modelId?: string;
    useCurrentSlotAsReference?: boolean;
    referenceImageBase64?: string;
    idempotencyKey?: string;
    previewOnly?: true;
  } | {
    previewCandidateId: string;
  })): Promise<TurnExecutionResult & { candidateId?: string; idempotencyKey?: string; previewDataUrl?: string }>;
  produceUiSkin?(req: WorkbenchProduceUiSkinRequest): Promise<WorkbenchUiSkinProduceResult>;
  generateTtsAsset(req: {
    projectId: string;
    projectSessionId: string;
    text: string;
    providerId?: string;
    voice?: string;
    stylePrompt?: string;
    model?: string;
    speakers?: TtsSpeakerSpec[];
    idempotencyKey?: string;
    previewCandidateId?: string;
    slotId?: string;
    outputPath?: string;
    adoptIntoProject?: boolean;
    expectedRevision?: number;
    expectedCasVersion?: number;
    turnToken?: string;
  }): Promise<TtsAssetPreview & {
    outputPath?: string;
    turnResult?: TurnExecutionResult;
  }>;
  processWorkspaceImage(req: {
    projectId: string;
    projectSessionId: string;
    op: "bg_remove" | "trim" | "crop" | "resize" | "grid_split" | "fix_pixel_art";
    inputPath: string;
    outputPath?: string;
    outputDir?: string;
    prefix?: string;
    tolerance?: number;
    keyColorHex?: string;
    feather?: number;
    padding?: number;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    interpolation?: "nearest" | "bilinear";
    cols?: number;
    rows?: number;
    skipEmpty?: boolean;
    emitAtlasJson?: boolean;
    atlasPath?: string;
    targetWidth?: number;
    targetHeight?: number;
    mergeDistance?: number;
    preserveScale?: boolean;
    expectedRevision: number;
    expectedCasVersion: number;
    turnToken?: string;
  }): Promise<TurnExecutionResult & { processResult?: Record<string, unknown> }>;
  checkWorkspacePixelArt(req: {
    projectId: string;
    projectSessionId: string;
    relPath: string;
    expectedWidth?: number;
    expectedHeight?: number;
    maxColors?: number;
    outlineHex?: string;
    baselineRow?: number;
  }): Promise<PixelArtCheckReport & { path: string }>;
  synthesizeProceduralAudio(req: {
    projectId: string;
    projectSessionId: string;
    preset: AudioPresetId;
    durationSec?: number;
    frequencyHz?: number;
    volume?: number;
    seed?: number;
    slotId?: string;
    outputPath?: string;
    adoptIntoProject?: boolean;
    expectedRevision?: number;
    expectedCasVersion?: number;
    turnToken?: string;
  }): Promise<{
    wavDataUrl: string;
    preset: AudioPresetId;
    durationSec: number;
    sampleRate: number;
    bytes: number;
    outputPath?: string;
    committed?: boolean;
    revision?: RevisionRecord;
    workspaceSyncPending?: boolean;
    turnResult?: TurnExecutionResult;
    errorMessage?: string;
  }>;
  generateSfxAsset?(req: WorkshopProjectSession & {
    prompt: string;
    providerId?: string;
    model?: string;
    durationSec?: number;
    promptInfluence?: number;
    loop?: boolean;
    idempotencyKey: string;
    waitSeconds?: number;
    retainForAdoption?: boolean;
  }): Promise<WorkbenchAudioAssetOutcome>;
  generateMusicAsset?(req: WorkshopProjectSession & {
    prompt: string;
    providerId?: string;
    model?: string;
    durationSec?: number;
    instrumental?: boolean;
    loop?: boolean;
    idempotencyKey: string;
    waitSeconds?: number;
    retainForAdoption?: boolean;
  }): Promise<WorkbenchAudioAssetOutcome>;
  generateModel3dAsset?(req: WorkshopProjectSession & {
    prompt?: string;
    providerId?: string;
    modelId?: string;
    mode?: "text-to-3d" | "image-to-3d";
    referenceImage?:
      | string
      | { workspaceRelPath: string }
      | { dataUrl: string }
      | { dataBase64: string; mediaType: "image/png" | "image/jpeg" | "image/webp" }
      | { sourceFilePath: string };
    targetPolycount?: number;
    assetTier?: Model3dAssetTier;
    assetProfile?: GlbRuntimeProfile;
    texture?: boolean;
    pbr?: boolean;
    idempotencyKey: string;
    waitSeconds?: number;
  }): Promise<WorkbenchModel3dOutcome>;
  resumeMediaOperation?(req: WorkshopProjectSession & {
    kind: MediaOperationKind;
    operationId: string;
    assetProfile?: GlbRuntimeProfile;
    waitSeconds?: number;
  }): Promise<
    | { kind: "image"; operationId: string; result: ImageAssetGenerationOutcome }
    | { kind: "speech"; operationId: string; result: SpeechAssetGenerationOutcome }
    | { kind: "sfx" | "music"; operationId: string; result: WorkbenchAudioAssetOutcome }
    | { kind: "model3d"; operationId: string; result: WorkbenchModel3dOutcome }
  >;
  probeBlenderStatus?(): Promise<{
    found: boolean;
    compatible: boolean;
    version: string | null;
    binaryPath: string | null;
    diagnostic: string | null;
  }>;
  convertBlendToGlb?(req: {
    projectId: string;
    projectSessionId: string;
    inputRelPath: string;
    outputRelPath: string;
    timeoutMs?: number;
  }): Promise<WorkshopAssetWriteResult<{
    ok: true;
    inputPath: string;
    outputPath: string;
    blenderVersion: string | null;
    durationMs: number;
  }>>;
  searchAssetLibrary?(req: {
    projectId: string;
    projectSessionId: string;
    query?: string;
    kind?: "all" | "image" | "audio" | "model3d";
    tag?: string;
    limit?: number;
  }): Promise<{
    items: Array<{
      id: string;
      path: string;
      source: "workspace" | "library";
      kind: "image" | "audio" | "model3d";
      bytes: number;
      tags?: string[];
      attribution?: { license: string; author?: string; sourceUrl?: string; title?: string; notes?: string };
    }>;
  }>;
  importAssetToUserLibrary?(req: (
    { sourcePath: string } | (WorkshopProjectSession & { workspaceRelPath: string })
  ) & {
    targetRelPath: string;
    tags?: string[];
    attribution?: { license: string; author?: string; sourceUrl?: string; title?: string; notes?: string };
  }): Promise<{ id: string; path: string; kind: string; bytes: number }>;
  useAssetFromLibrary?(req: WorkshopAssetWriteRequest & {
    assetId: string;
    targetPath: string;
    writeCredits?: true;
  }): Promise<WorkshopAssetWriteResult<{ assetId: string; targetPath: string; bytes: number; creditsUpdated: boolean }>>;
  pickLocalAssetFile?(kind?: "model3d"): Promise<{ canceled: boolean; path?: string }>;
  generateProcedural3DProp?(req: {
    projectId: string;
    projectSessionId: string;
    preset: Prop3DPresetId;
    primaryHex?: string;
    accentHex?: string;
    scale?: number;
    seed?: number;
    slotId?: string;
    outputPath?: string;
    adoptIntoProject?: boolean;
    expectedRevision?: number;
    expectedCasVersion?: number;
    turnToken?: string;
  }): Promise<{
    glbDataUrl: string;
    preset: Prop3DPresetId;
    primaryHex: string;
    accentHex: string;
    scale: number;
    seed: number;
    bytes: number;
    report: GlbInspectionReport;
    outputPath?: string;
    committed?: boolean;
    revision?: RevisionRecord;
    workspaceSyncPending?: boolean;
    turnResult?: TurnExecutionResult;
    errorMessage?: string;
  }>;
  adoptInlineGeneratedImage(req: {
    projectId: string;
    projectSessionId: string;
    slotId: string;
    dataBase64: string;
    prompt?: string;
    expectedRevision: number;
    expectedCasVersion: number;
    promoteToRevision?: boolean;
    turnToken?: string;
  }): Promise<TurnExecutionResult>;
  updateLockedRules(req: {
    projectId: string;
    projectSessionId: string;
    lockedRules: LockedRule[];
    customInstructions?: string;
    expectedRevision: number;
    expectedCasVersion: number;
    turnToken?: string;
  }): Promise<TurnExecutionResult>;
  updateArtDirection?(req: {
    projectId: string;
    projectSessionId: string;
    artDirection: ArtDirection | null;
    expectedRevision: number;
    expectedCasVersion: number;
    turnToken?: string;
  }): Promise<TurnExecutionResult>;
  listProjectSkills?(req: {
    projectId: string;
    projectSessionId: string;
  }): Promise<{ skills: ProjectSkillSummary[] }>;
  saveProjectSkill?(req: {
    projectId: string;
    projectSessionId: string;
    slug: string;
    name?: string;
    description: string;
    body: string;
    expectedSha256Hex?: string | null;
  }): Promise<{ skill: ProjectSkillSummary }>;
  deleteProjectSkill?(req: {
    projectId: string;
    projectSessionId: string;
    slug: string;
  }): Promise<{ deleted: boolean; slug: string }>;
  cancelActiveTurn(req?: {
    projectId?: string;
    projectSessionId?: string;
    turnToken?: string;
  }): Promise<CancelActiveTurnResult>;
  getRevisionEvidence(req: {
    projectId: string;
    projectSessionId: string;
    revision: number;
  }): Promise<RevisionEvidenceResponse>;
  getRevisionSummary(req: {
    projectId: string;
    projectSessionId: string;
    revision: number;
    compareToRevision?: number;
    includeFileDiff?: boolean;
  }): Promise<RevisionDiffSummary>;
  exportRevisionZip(req: {
    projectId: string;
    projectSessionId: string;
    revision: number;
    outZipPath: string;
  }): Promise<{
    outZipPath: string;
    fileCount: number;
    zipBytes: number;
    artifactDigestLabel: string;
  }>;
  exportSingleFileHtml?(req: {
    projectId: string;
    projectSessionId: string;
    revision: number;
    outHtmlPath: string;
    playableAdMode?: PlayableAdMode;
    ctaUrl?: string;
  }): Promise<{
    outHtmlPath: string;
    artifactDigestHex: string;
    artifactDigestLabel: string;
    inlinedEntryCount: number;
    embeddedAssetCount: number;
    htmlBytes: number;
    gzipBytes: number;
    playableAdMode: PlayableAdMode;
    budgetTier: PlayableAdBudgetTier;
    htmlSha256Hex: string;
  }>;
  exportSourceZip(req: {
    projectId: string;
    projectSessionId: string;
    revision?: number;
    expectedCasVersion?: number;
    outZipPath: string;
  }): Promise<{
    outZipPath: string;
    fileCount: number;
    zipBytes: number;
    sourceRev: string;
    revision: number | null;
  }>;
  saveProjectCover?(req: {
    projectId: string;
    projectSessionId: string;
    pngDataUrl: string;
  }): Promise<{
    ok: true;
    coverDataUrl: string;
    width: number;
    height: number;
    bytes: number;
  }>;
  saveStageClip?(req: {
    projectId: string;
    projectSessionId: string;
    outClipPath: string;
    bytesBase64: string;
  }): Promise<{
    ok: true;
    outClipPath: string;
    bytes: number;
  }>;
  exportDiagnosticsZip?(req: {
    outZipPath: string;
  }): Promise<{
    ok: true;
    outZipPath: string;
    fileCount: number;
    zipBytes: number;
  }>;
  duplicateProject(req: {
    sourceWorkspaceDir: string;
    newName: string;
  }): Promise<{
    project: ProjectMeta;
    workspaceDir: string;
    canonicalWorkspaceDir: string;
    sourceRev: string;
  }>;
  listWorkspaceFiles(req: {
    projectId: string;
    projectSessionId: string;
    mediaOperations?: WorkspaceMediaOperationRef[];
  }): Promise<WorkspaceFileEntry[]>;
  readWorkspaceFile(req: {
    projectId: string;
    projectSessionId: string;
    relPath: string;
  }): Promise<WorkspaceFileContent>;
  readWorkspaceMediaAsset(req: {
    projectId: string;
    projectSessionId: string;
    relPath: string;
    allowLargeGlb?: boolean;
    metadataOnly?: boolean;
    turnToken?: string;
    mediaRef?: LiveGrowthMediaRef;
  }): Promise<WorkspaceMediaAssetPreview>;
  submitManualFileEdit(req: {
    projectId: string;
    projectSessionId: string;
    expectedRevision: number;
    expectedCasVersion: number;
    edits: Array<{ path: string; content: string; expectedSha256Hex?: string }>;
    summary?: string;
    turnToken?: string;
  }): Promise<TurnExecutionResult>;
  resolveExternalWorkspaceChanges?(req: {
    projectId: string;
    projectSessionId?: string;
    expectedCasVersion: number;
    mode: "adopt" | "restore";
    summary?: string;
    turnToken?: string;
  }): Promise<{
    ok: boolean;
    mode: "adopt" | "restore";
    unchanged?: boolean;
    backupDir?: string;
    revision?: number;
    turnResult?: TurnExecutionResult;
    snapshot?: StudioProjectSnapshot;
  }>;
  listManagedProjects(req?: ListManagedProjectsOptions): Promise<ManagedProjectSummary[]>;
  renameProject(req: {
    projectId: string;
    projectSessionId: string;
    name: string;
  }): Promise<StudioProjectSnapshot>;
  deleteProject(req: {
    workspaceDir: string;
    projectId?: string;
    mode?: "trash" | "remove_recent";
  }): Promise<{ ok: boolean; mode: "trash" | "remove_recent"; closedActive: boolean }>;
  revealProjectInFolder(req: { workspaceDir: string }): Promise<{ ok: boolean }>;
  getProjectStorageStats(req: {
    projectId: string;
    projectSessionId: string;
    keepRecentArtifacts?: number;
  }): Promise<CasStorageUsage>;
  pruneProjectCache(req: {
    projectId: string;
    projectSessionId: string;
    keepRecentArtifacts?: number;
  }): Promise<CasPruneResult>;
  listEngineCatalog(): Promise<StudioEngineCatalogItem[]>;
  probeGodotStatus(req?: { godotPath?: string; force?: boolean }): Promise<GodotEnvironmentStatus>;
  saveGodotPath(req: { godotPath: string }): Promise<GodotEnvironmentStatus>;
  pickGodotExecutable(): Promise<{ canceled: true } | { canceled: false; path: string }>;
  installGodotWebTemplates(req?: { godotPath?: string }): Promise<GodotTemplateInstallStatus>;
  getGodotTemplateInstallStatus(): Promise<GodotTemplateInstallStatus>;
  cancelGodotTemplateInstall(): Promise<GodotTemplateInstallStatus>;
  openProjectInGodot(req: {
    projectId: string;
    projectSessionId: string;
  }): Promise<{ started: true; executablePath: string; pid?: number }>;
  setWindowTheme(req: { theme: WorkbenchTheme }): Promise<{ ok: boolean; theme: WorkbenchTheme }>;
  copyTextToClipboard?(text: string): Promise<{ ok: true }>;
  openExternalUrl?(req: { url: string }): Promise<{ ok: true }>;
  notifyTurnFinished?(req: { title: string; body: string; ok?: boolean }): Promise<{ delivered: boolean }>;
  captureStageFrame(req: {
    rect: { x: number; y: number; width: number; height: number };
    clipInside?: boolean;
  }): Promise<{
    dataUrl: string | null;
    boundsCss?: { x: number; y: number; width: number; height: number };
    pageZoom?: number;
  }>;
  startStageFrameCapture?(req: {
    captureId: string;
    projectId: string;
    projectSessionId?: string;
    rect: { x: number; y: number; width: number; height: number };
    fps?: number;
    format?: "jpeg" | "png";
    jpegQuality?: number;
  }): Promise<{ captureId: string; projectSessionId: string; fps: number; format: "jpeg" | "png" }>;
  stopStageFrameCapture?(req: { captureId: string }): Promise<{ stopped: boolean }>;
  ackStageFrameCapture?(req: {
    captureId: string;
    seq: number;
  }): Promise<{ acked: boolean }>;
  updateStageFrameCaptureRect?(req: {
    captureId: string;
    rect: { x: number; y: number; width: number; height: number } | null;
  }): Promise<{ updated: boolean }>;
  onStageFrame?(callback: (frame: StageFramePushPayload) => void): () => void;
  listConfiguredProviders(): Promise<string[]>;
  listDeploySecrets(): Promise<string[]>;
  setDeploySecret(req: {
    providerId: "cloudflare-pages" | "github-pages";
    secret: string;
  } | {
    providerId: "s3-r2";
    secret: string;
    accessKeyId: string;
    endpoint: string;
  }): Promise<{ configuredProviders: string[] }>;
  deleteDeploySecret(req: {
    providerId: "cloudflare-pages" | "s3-r2" | "github-pages";
  }): Promise<{ configuredProviders: string[] }>;
  setProviderSecret(req: {
    providerId: string;
    secret: string;
  }): Promise<{ configuredProviders: string[] }>;
  deleteProviderSecret(req: {
    providerId: string;
  }): Promise<{ configuredProviders: string[] }>;
  getAiSettings(): Promise<AiSettings>;
  saveAiSettings(req: Partial<AiSettings>): Promise<AiSettings>;
  getByokPresets(): Promise<ByokPresetDefinition[]>;
  listByokModels(req?: {
    presetId?: ByokPresetId;
    providerId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
    forceRefresh?: boolean;
  }): Promise<ByokModelDiscoveryResult>;
  testByokConnection(req?: {
    presetId?: ByokPresetId;
    providerId?: string;
    modelId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
  }): Promise<ByokConnectionTestResult>;
  probeCodexStatus(req?: {
    binaryPath?: string;
    forceRefresh?: boolean;
  }): Promise<CodexDiscoveryStatus>;
  probeClaudeCodeStatus(req?: {
    binaryPath?: string;
    forceRefresh?: boolean;
  }): Promise<ClaudeCodeDiscoveryStatus>;
  probeAcpAgentStatus?(req?: {
    agentId?: string;
    binaryPath?: string;
    forceRefresh?: boolean;
  }): Promise<AcpDiscoveryStatus>;
  getMediaCapabilities(): Promise<MediaCapabilitiesStatus>;
  pickProjectDirectory(): Promise<{ canceled: true } | { canceled: false; path: string }>;
  pickLocalImage(): Promise<{ canceled: true } | { canceled: false; path: string }>;
  pickExportZipPath(
    defaultFileName?: string,
  ): Promise<{ canceled: true } | { canceled: false; path: string }>;
  pickExportHtmlPath?(
    defaultFileName?: string,
  ): Promise<{ canceled: true } | { canceled: false; path: string }>;
  pickExportClipPath?(
    defaultFileName?: string,
  ): Promise<{ canceled: true } | { canceled: false; path: string }>;
  pickExportDiagnosticsPath?(
    defaultFileName?: string,
  ): Promise<{ canceled: true } | { canceled: false; path: string }>;
  listExportTargetProfiles?(): Promise<
    Array<{
      id: string;
      label: string;
      category: string;
      format: "html" | "zip";
      maxBytes: number;
      description: string;
    }>
  >;
  exportTargetPackage?(req: {
    projectId: string;
    projectSessionId?: string;
    revision: number;
    targetId: string;
    outPath: string;
    title?: string;
    ctaUrl?: string;
    orientation?: "portrait" | "landscape";
    languages?: string[];
    appId?: string;
    portHint?: number;
  }): Promise<{
    targetId: string;
    format: "html" | "zip";
    outPath: string;
    bytes: number;
    gzipBytes: number;
    sha256Hex: string;
    files: string[];
    checks: Array<{ id: string; status: "pass" | "warn" | "fail"; message: string }>;
    compliant: boolean;
  }>;
  publishProjectToCloud?(req: {
    projectId: string;
    projectSessionId?: string;
    revision: number;
    providerId: "cloudflare-pages" | "s3-r2" | "github-pages" | "byo-zip";
    config: Record<string, unknown>;
    outZipPath?: string;
    verifyLive?: boolean;
  }): Promise<{
    ok: boolean;
    providerId: string;
    url?: string;
    deploymentId?: string;
    verifiedLive: boolean;
    uploadedFiles: number;
    totalBytes: number;
    outZipPath?: string;
    qrSvg?: string;
    warnings: string[];
  }>;
  checkGodotDesktopTemplates?(req: {
    projectId: string;
    projectSessionId: string;
    platform: "macOS" | "Windows Desktop" | "Linux";
    arch?: "x86_64" | "arm64" | "universal" | "x86_32";
  }): Promise<{
    ok: boolean;
    platform: string;
    arch: string;
    guidance?: string;
    missingFiles?: string[];
    downloadUrl?: string | null;
  }>;
  exportGodotDesktop?(req: {
    projectId: string;
    projectSessionId?: string;
    revision: number;
    platform: "macOS" | "Windows Desktop" | "Linux";
    arch?: "x86_64" | "arm64" | "universal" | "x86_32";
    outPath: string;
    appName?: string;
    bundleIdentifier?: string;
  }): Promise<{
    platform: string;
    arch: string;
    outPath: string;
    bytes: number;
    sha256Hex: string;
    durationMs: number;
  }>;
  getGameServicesConfig?(req: {
    projectId: string;
    projectSessionId?: string;
  }): Promise<{
    enabled: boolean;
    origin: string | null;
    wsUrl: string | null;
    httpUrl: string | null;
  }>;
  setGameServicesOptIn?(req: {
    projectId: string;
    projectSessionId?: string;
    enabled: boolean;
  }): Promise<{
    enabled: boolean;
    origin: string | null;
    wsUrl: string | null;
    httpUrl: string | null;
  }>;
  listInstalledPlugins?(req?: {
    projectId?: string;
    projectSessionId?: string;
  }): Promise<{
    plugins: Array<{
      manifest: {
        id: string;
        name: string;
        version: string;
        description?: string;
        permissions: string[];
      };
      pluginDir: string;
    }>;
    issues: Array<{ rootDir: string; pluginDir?: string; code: string; message: string }>;
  }>;
  checkForAppUpdates?(req?: {
    forceRefresh?: boolean;
  }): Promise<{
    status: "up_to_date" | "update_available" | "disabled" | "error";
    currentVersion: string;
    latestVersion?: string;
    releaseUrl?: string;
    message?: string;
    checkedAt?: string;
  }>;
  runFullShipVerification?: (req: {
    projectId: string;
    projectSessionId?: string;
    revision?: number;
    skipIfAlreadyVerified?: boolean;
  }) => Promise<FullShipVerificationResult>;
  getShareSummary?: (req: {
    projectId: string;
    projectSessionId?: string;
    revision?: number;
    deployedUrl?: string;
  }) => Promise<ShareSummaryResponse>;
  getEnginePlugins?: () => Promise<EnginePluginsResponse>;
  setEnginePluginEnabled?: (req: {
    pluginId: string;
    enabled: boolean;
  }) => Promise<EnginePluginsResponse>;
  getOnboardingCapabilities?: () => Promise<OnboardingCapabilitiesResponse>;
  onStudioEvent(callback: (ev: SequencedStudioEvent) => void): () => void;
  onMediaJobReady?(callback: (notice: WorkbenchMediaJobReadyNotice) => void): () => void;
}

export interface FastFirstPlayablePlanResponse {
  schemaVersion: 1;
  planningMode: "local_deterministic" | "light_remote_refined";
  routingDurationMs: number;
  engineId: "phaser-2d" | "three-3d" | "godot-4";
  dimension: "2d" | "3d";
  creationLane: "capability_composition" | "hybrid_new_rules" | "brand_new_rules";
  laneReason: string;
  matchedCapabilityPacks: readonly ("action-driving" | "tactile-object-studio" | "rule-puzzle-mechanics")[];
  capabilityModules: readonly string[];
  artRecipeFamily: ArtRecipeFamilyId;
  artRecipe: ArtRecipe;
  intentRecord: {
    schemaVersion: 1;
    rawPrompt: string;
    normalizedTitle: string;
    explicitRequirements: readonly {
      id: string;
      category: string;
      text: string;
      mustPreserve: true;
      deliveredInFirstPlayable: boolean;
      deferredPhaseNote?: string;
    }[];
    firstPlayableScope: {
      summary: string;
      coreAction: string;
      primaryOutcome: string;
      errorRecoveryPath: string;
      restartPath: string;
      estimatedFirstPlayableSec: number;
      milestones: readonly string[];
    };
    stagedDelivery: {
      hasDeferredExplicitScope: boolean;
      firstPlayableDeliverables: readonly string[];
      deferredPhases: readonly {
        phase: number;
        title: string;
        preservedRequirementIds: readonly string[];
        deliverables: readonly string[];
        reason: string;
      }[];
    };
    followUpSuggestions: readonly string[];
  };
  deferredAsyncDoc: {
    status: "deferred_async";
    blocksFirstPlayable: false;
    triggerPolicy: "after_first_playable_ready";
    plannedSections: readonly string[];
    reason: string;
  };
}

export interface FeelMetricComparisonItem {
  key: string;
  labelZh: string;
  unit: string;
  valueA: number;
  valueB: number;
  delta: number;
  betterDirection: "lower" | "higher" | "neutral";
}

export interface FeelABReplayResponse {
  projectId: string;
  bookmarkId: string;
  bookmarkLabel: string;
  capabilityPack: "action-driving" | "tactile-object-studio" | "rule-puzzle-mechanics";
  seed: number;
  totalTicks: number;
  wallClockMs: number;
  deterministic: true;
  variantA: Record<string, number | boolean>;
  variantB: Record<string, number | boolean>;
  metrics: readonly FeelMetricComparisonItem[];
  summaryZh: string;
}

export type QualificationLayerStatusView =
  | "passed"
  | "failed"
  | "unverified"
  | "unverified_on_target_device";

export interface FourLayerQualificationReportResponse {
  schemaVersion: 1;
  projectId: string;
  checkpointId?: string;
  layers: {
    engineering_runnable: {
      layer: "engineering_runnable";
      status: "passed" | "failed" | "unverified";
      coverageScope: string;
      fullBrowserIntegrationVerified: boolean;
      buildSucceeded: boolean;
      assetIntegrityOk: boolean;
      offlineCompliant: boolean;
      hardDefects: readonly string[];
      summary: string;
    };
    explicit_requirements: {
      layer: "explicit_requirements";
      status: "passed" | "failed" | "unverified";
      requirements: readonly {
        requirementId: string;
        text: string;
        status: "verified" | "failed" | "unverified" | "deferred_staged";
        reason: string;
      }[];
      milestonesCovered: readonly string[];
      milestonesFailed: readonly string[];
      milestonesMissing: readonly string[];
      summary: string;
    };
    target_device_budget: {
      layer: "target_device_budget";
      status: QualificationLayerStatusView;
      budgetCalibrationStatus: string;
      perDevice: readonly {
        profileId: TargetDeviceProfileId;
        status: QualificationLayerStatusView;
        isRealTargetDevice: boolean;
        captureEnvironment: string;
        reasons: readonly string[];
      }[];
      unverifiedProfiles: readonly TargetDeviceProfileId[];
      failedProfiles: readonly TargetDeviceProfileId[];
      metricSeparationDisclaimers: readonly string[];
      summary: string;
    };
    human_preference: {
      layer: "human_preference";
      status: "passed" | "failed" | "unverified";
      blindProtocolVerified: boolean;
      participantCount: number;
      thresholdsMet: boolean;
      reasons: readonly string[];
      summary: string;
    };
  };
  highQualityBadge: {
    eligible: boolean;
    label: "high_quality_verified" | "not_eligible";
    blockingLayers: readonly string[];
    honestSummary: string;
  };
  generatedAt: string;
}

export interface CoreWebExportTargetItem {
  id: "fixed-link-qr" | "itch-zip" | "single-file-html";
  label: string;
  labelZh: string;
  format: "url_qr" | "zip" | "html";
  surfaceTier: "core_web";
  maturity: "production";
  supportedEngines: readonly ("phaser-2d" | "three-3d" | "godot-4")[];
  profileId?: string;
  unsupportedEngineNotice?: string;
}

export interface QuarantinedExportProfileItem {
  id: string;
  label: string;
  category: "playable-ad" | "platform" | "desktop";
  format: "html" | "zip";
  surfaceTier: "quarantined_extension";
  maturity: "production" | "scaffold";
  quarantineReason?: string;
  outputKind?: "scaffold";
  maxBytes: number;
  supportedEngines: readonly ("phaser-2d" | "three-3d" | "godot-4")[];
}

export interface ExportTargetsGroupedResponse {
  coreWeb: readonly CoreWebExportTargetItem[];
  advancedExtensions: {
    playableAds: readonly QuarantinedExportProfileItem[];
    platformScaffolds: readonly QuarantinedExportProfileItem[];
    desktopScaffolds: readonly QuarantinedExportProfileItem[];
    all: readonly QuarantinedExportProfileItem[];
  };
  defaultExpandedGroups: readonly ["core_web"];
  defaultCollapsedGroups: readonly ["advanced_extensions"];
}

export interface StoredShareFeedbackEntry {
  feedback: PlaytestShareFeedback;
  shareChannel: ShareDistributionChannel;
  status: "open" | "imported" | "resolved" | "needs_followup";
  telemetryEvaluation?: DevicePerformanceBudgetEvaluation;
}

export interface FeedbackEditableTargetHintItem {
  kind: "param" | "entity_prop" | "camera" | "material";
  key: string;
  entityId?: string;
  label: string;
}

export interface ImportShareFeedbackResponse {
  stored: StoredShareFeedbackEntry;
  shareBindingStatus: "matched_registered_share" | "unregistered_share_external";
  focusedSceneId: string;
  focusedEntityId: string | null;
  bookmarkId: string;
  bookmarkTick: number;
  bookmarkLabel: string;
  candidateEditableTargets: readonly FeedbackEditableTargetHintItem[];
  telemetryEvaluation?: DevicePerformanceBudgetEvaluation;
  sessionSnapshot: CreatorSessionSnapshot;
  allFeedbacks: readonly StoredShareFeedbackEntry[];
}

export interface WorkbenchUiSkinDescriptor {
  readonly schemaVersion: 1;
  readonly role: "emblem" | "frame" | "button" | "icon";
  readonly path: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly insets: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  readonly contentPadding: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  readonly edgeMode: "stretch" | "repeat" | "round";
  readonly confidence: "validated" | "ornament-only";
  readonly alphaMode: "native-alpha" | "chroma-keyed" | "opaque";
  readonly warnings?: readonly string[];
}

export interface WorkbenchUiSkinBundleDescriptor {
  readonly schemaVersion: 1;
  readonly kind: "pressmake.ui-skin.bundle";
  readonly bundleId: string;
  readonly createdAt: string;
  readonly themePrompt?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly descriptorPath: string;
  readonly emblemSlotId: string;
  readonly frameSlotId: string;
  readonly emblem: WorkbenchUiSkinDescriptor;
  readonly frame: WorkbenchUiSkinDescriptor;
  readonly frameRenderMode: "nine-slice" | "ornament-only";
  readonly fallbackContract: {
    readonly preserveOfflineBaseFrame: boolean;
    readonly ornamentPlacement: "header-crest" | "none";
    readonly minTouchHitboxPx: 44;
    readonly preserveLiveTextContrast: true;
    readonly preserveFocusRings: true;
    readonly reasons: readonly string[];
  };
  readonly bundleSha256: string;
}

export type WorkbenchProduceUiSkinRequest =
  | {
      projectId: string;
      projectSessionId: string;
      action: "preview" | "generate_and_adopt";
      themePrompt: string;
      palette?: string;
      motif?: string;
      providerId?: string;
      modelId?: string;
      emblemSlotId?: string;
      frameSlotId?: string;
      emblemPath?: string;
      framePath?: string;
      descriptorPath?: string;
      dpr?: number;
      insets?: { top: number; right: number; bottom: number; left: number };
      edgeMode?: "stretch" | "repeat" | "round";
      idempotencyKey?: string;
      expectedRevision: number;
      expectedCasVersion: number;
      promoteToRevision?: boolean;
      turnToken?: string;
    }
  | {
      projectId: string;
      projectSessionId: string;
      action: "adopt";
      previewCandidateId: string;
      expectedRevision: number;
      expectedCasVersion: number;
      promoteToRevision?: boolean;
      turnToken?: string;
    }
  | {
      projectId: string;
      projectSessionId: string;
      action: "discard";
      previewCandidateId: string;
    }
  | {
      projectId: string;
      projectSessionId: string;
      action: "rollback";
      candidateId?: string;
      targetRevision?: number;
      expectedRevision: number;
      expectedCasVersion: number;
      turnToken?: string;
    };

export interface WorkbenchUiSkinProduceResult extends TurnExecutionResult {
  readonly candidateId?: string;
  readonly idempotencyKey?: string;
  readonly emblemPreviewDataUrl?: string;
  readonly framePreviewDataUrl?: string;
  readonly emblemAlphaMode?: "native-alpha" | "chroma-keyed";
  readonly frameAlphaMode?: "native-alpha" | "chroma-keyed";
  readonly emblemBackgroundRemoved?: boolean;
  readonly frameBackgroundRemoved?: boolean;
  readonly descriptor?: WorkbenchUiSkinBundleDescriptor;
  readonly adopted?: boolean;
  readonly adoptedVia?: "creator-session" | "workspace-turn";
  readonly discarded?: boolean;
  readonly rolledBack?: boolean;
  readonly restoredRevision?: number;
  readonly restoredVia?: "creator-session-undo" | "revision-rollback";
  readonly rollbackTargetRevision?: number;
  readonly sessionSnapshot?: CreatorSessionSnapshot;
}

export type PressMakeDesktopApi = PressMakeDesktopBridge;

declare global {
  interface Window {
    pressmakeDesktop: PressMakeDesktopBridge;
    __PM_WORKBENCH_TEST__?: Record<string, unknown>;
  }
}
