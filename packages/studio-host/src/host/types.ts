import { AUDIO_ASSET_EXTENSIONS, MAX_AUTOMATIC_MODEL3D_PREVIEW_BYTES } from "@pressmake/protocol";
import type {
  AssetsManifest,
  AudioPresetId,
  BriefFidelityPolicy,
  BuiltArtifact,
  CodingSession,
  CodingSkill,
  CreatorSessionSnapshot,
  DesignConstraints,
  ExecutionPlanProposal,
  FailedCandidateBaseline,
  GameConfig,
  GlbRuntimeIntake,
  Inflate3DBackMode,
  Inflate3DOrientation,
  Inflate3DPresetId,
  Inflate3DProfile,
  LiveGrowthEvent,
  LiveGrowthMediaRef,
  MediaProvider,
  MultiSeedSimulationReport,
  PlaytestEvidence,
  PlaytestProfile,
  ProjectCostSummary,
  ProjectMeta,
  ProjectPointers,
  Prop3DPresetId,
  RevisionCodeDiff,
  RevisionRecord,
  RuntimeEvent,
  SessionSnapshot,
  SimulationScenario,
  TtsAssetPreview,
  TtsGenerationRequest,
  TtsGenerationResult,
  TurnCommandKind,
  TurnEffortMode,
  TurnQuestionnaire,
  TurnVerificationTrack,
  UserPromptImageAttachment,
  ViewportId,
  WorldThemeId,
} from "@pressmake/protocol";
import type { LiveGrowthMedia, LiveGrowthMediaLease } from "./turn-helpers/live-growth-media.js";
import type {
  ExecuteTurnOptions,
  GlbInspectionReport,
  LoadedSkillEntry,
  NineSliceAnalysisResult,
  PlaytestExecutor,
  ProjectSyncState,
  TurnExecutionResult,
  TurnOrchestrator,
  UiSkinBundleDescriptor,
} from "@pressmake/core";
import type { Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import type { PlaySessionAction, PlaySessionBackend } from "@pressmake/playtest/kernel";
import type { MultiSeedSimulationParams } from "@pressmake/playtest/kernel";
import type { SecretStore } from "../credentials.js";
import type { EnginePluginRegistry } from "../engine-plugins.js";
import type { CompilationReceiptCache } from "../session/compilation-receipt-cache.js";
import type { CreatorSession } from "../session/creator-session.js";
import type { HostProjectMediaContext } from "../session/host-asset-adoption.js";
import type { SharedBrowserVerificationTransport } from "../verification/desktop-browser-transport.js";
import type {
  OpenedStudioProject,
  StudioEnginesOptions,
  readWorkspaceMetadataFiles,
} from "../project-lifecycle.js";
import type {
  LanPreviewSessionInfo,
  ResumeFailureContext,
  SubmitManualFileEditRequest,
  SubmitPlanTurnRequest,
} from "../rpc.js";

export const DEFAULT_PLAY_SESSION_MAX_CONCURRENT = 2;
export const MAX_IN_TURN_CANDIDATES = 6;

export const EDITABLE_TEXT_EXTS = new Set([
  ".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".html", ".css", ".gd", ".tscn",
  ".tres", ".cfg", ".godot", ".md", ".txt", ".svg", ".glsl", ".gdshader", ".import", ".uid",
]);
export const CODE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".mjs", ".cjs", ".html", ".css", ".gd", ".tscn", ".tres", ".cfg", ".godot", ".glsl", ".gdshader",
]);
export const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".svg"]);
export const AUDIO_EXTS = new Set<string>(Object.values(AUDIO_ASSET_EXTENSIONS));
export const MODEL3D_EXTS = new Set([".glb", ".gltf", ".blend", ".obj", ".fbx"]);
export const MAX_AUDIO_PREVIEW_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_PREVIEW_BYTES = 4 * 1024 * 1024;
export const MAX_GLB_PREVIEW_BYTES = MAX_AUTOMATIC_MODEL3D_PREVIEW_BYTES;
export const MAX_SOURCE_ZIP_TOTAL_BYTES = 256 * 1024 * 1024;
export const MAX_LOCAL_IMPORT_BYTES = 16 * 1024 * 1024;
export const MAX_TTS_AUDIO_BYTES = 32 * 1024 * 1024;
export const MAX_TTS_PREVIEW_BASE64_CHARS = Math.ceil(MAX_TTS_AUDIO_BYTES / 3) * 4;
export const MAX_TTS_PREVIEW_CANDIDATES = 4;
export const TTS_PREVIEW_TTL_MS = 10 * 60_000;
export const IMAGE_PREVIEW_TTL_MS = 30 * 60_000;
export const MAX_IMAGE_PREVIEW_CANDIDATES = 16;

export type BootstrapState = "uninitialized" | "bootstrapping_v1" | "ready" | "needs_repair";

export interface ActiveTurnState {
  attemptId: string;
  commandId: string;
  kind: TurnCommandKind;
  phase: "starting" | "running" | "repairing" | "building" | "playtesting" | "committing" | "syncing";
  startedAt: string;
  sqlCommitted: boolean;
  cancellable: boolean;
}

export interface PreviewSessionInfo {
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

export interface StudioProjectSnapshot {
  projectSessionId: string;
  project: ProjectMeta;
  workspaceDir: string;
  pointers: ProjectPointers;
  syncState: ProjectSyncState;
  bootstrapState: BootstrapState;
  busyByOtherProcess: boolean;
  needsRepair: boolean;
  repairReason?: string;
  workspaceBackupDir?: string;
  activeTurn: ActiveTurnState | null;
  revisions: RevisionRecord[];
  config: GameConfig | null;
  constraints: DesignConstraints | null;
  assetsManifest: AssetsManifest | null;
  preview: PreviewSessionInfo | null;
  costSummary: ProjectCostSummary;
}

export interface SequencedStudioEvent {
  seq: number;
  projectId: string | null;
  projectSessionId: string | null;
  attemptId?: string;
  turnToken?: string;
  timestamp: string;
  event:
    | RuntimeEvent
    | {
        type: "project_state_changed";
        bootstrapState: BootstrapState;
        previewRev: number | null;
        casVersion: number;
      }
    | {
        type: "turn_sync_pending";
        attemptId: string;
        committedRevision: number;
      }
    | { type: "turn_committed"; attemptId: string }
    | {
        type: "enhance_prompt_delta";
        requestId: string;
        delta: string;
        totalChars: number;
      }
    | {
        type: "candidate_preview_ready";
        candidateId: string;
        artifactDigestHex: string;
        verified?: boolean;
      }
    | { type: "candidate_preview_evicted"; candidateId: string }
    | LiveGrowthEvent;
}

export interface StudioCandidatePlaytestResult {
  ok: boolean;
  promotable: boolean;
  partial?: boolean;
  evaluatedViewports?: ViewportId[];
  requiredViewports?: ViewportId[];
  passedCount: number;
  totalCount: number;
  failedAssertions: string[];
  consoleErrors: string[];
  pageErrors?: string[];
  gateReasons?: string[];
  summary: string;
  screenshotDataUrls: string[];
  qualityAssessment?: PlaytestEvidence["qualityAssessment"];
  reviewContext?: {
    creatorRequest?: string;
    signatureMoment?: string;
    intendedResult?: string;
    worldTheme?: WorldThemeId;
    briefFidelityPolicy?: BriefFidelityPolicy;
    briefFidelityChecklist?: string[];
    frames: string[];
    observedActions: Array<{ viewport: string; passed: boolean; detail: string }>;
  };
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
    cachedInputTokens?: number;
    contextInputTokens?: number;
    outputTokens: number;
    costUsd: number;
  };
  errorMessage?: string;
}

export type SimulateGameRequest = SimulationScenario & {
  candidateWorkspaceDir: string;
  signal?: AbortSignal;
};

export interface BuiltInteractiveCandidate {
  artifact: BuiltArtifact;
  tmpDir: string;
  seed?: number;
  sceneId?: string;
  verified?: boolean;
}

export interface InteractiveTurnContext {
  sessionIds?: Set<string>;
  signal?: AbortSignal;
  onCandidate?: (candidate: BuiltInteractiveCandidate) => void;
  beforeBuild?: (workspaceDir: string) => Promise<void>;
}

export interface StudioPlaySessionActionRequest {
  action: "open" | "act" | "inspect" | "capture" | "close";
  candidateWorkspaceDir?: string;
  sessionId?: string;
  viewport?: "desktop" | "mobile";
  seed?: number;
  sceneId?: string;
  actions?: PlaySessionAction[];
  burstCount?: number;
  intervalMs?: number;
  signal?: AbortSignal;
}

export interface StudioPlaySessionActionResult {
  ok: boolean;
  action: "open" | "act" | "inspect" | "capture" | "close";
  sessionId?: string;
  viewport?: "desktop" | "mobile";
  url?: string;
  closed?: boolean;
  snapshot?: Record<string, unknown> | null;
  interactiveElements?: Array<{
    selector: string;
    label: string;
    role: string;
    tag?: string;
    disabled?: boolean;
    rect: { x: number; y: number; width: number; height: number };
  }>;
  actionResults?: Array<{
    index: number;
    type: string;
    ok: boolean;
    detail?: string;
    error?: string;
    debugSupported?: boolean;
    result?: unknown;
  }>;
  uiLayoutAudit?: Record<string, unknown>;
  sceneAudit?: Record<string, unknown>;
  hostAudio?: Record<string, unknown>;
  visualMetrics?: Record<string, unknown>;
  motionDeltas?: number[];
  screenshotDataUrls?: string[];
  consoleErrors?: string[];
  pageErrors?: string[];
  summary?: string;
  errorMessage?: string;
}

export interface StudioCodingSessionFactoryParams {
  project: ProjectMeta;
  workspaceDir: string;
  turnToken?: string;
  toolSurface?: "unified" | "legacy";
  initialSnapshot?: SessionSnapshot;
  simulateGame?: (opts: SimulateGameRequest) => Promise<MultiSeedSimulationReport>;
  playtestCandidate?: (opts?: {
    candidateWorkspaceDir?: string;
    signal?: AbortSignal;
    seed?: number;
    sceneId?: string;
    viewports?: readonly ViewportId[];
  }) => Promise<StudioCandidatePlaytestResult>;
  playSession?: (args: StudioPlaySessionActionRequest) => Promise<StudioPlaySessionActionResult>;
}

export interface StudioMediaProviderHandle {
  provider: MediaProvider;
  modelName: string;
  providerAccountId: string;
}

export interface StudioTtsProvider {
  generateTts(
    request: TtsGenerationRequest,
    signal?: AbortSignal,
  ): Promise<TtsGenerationResult>;
}

export interface StudioTtsAssetResult extends TtsAssetPreview {
  outputPath?: string;
  turnResult?: TurnExecutionResult;
}

export interface StudioAssetWriteResult<T> extends TurnExecutionResult {
  assetResult?: T;
}

export interface StudioImageProcessResult extends TurnExecutionResult {
  processResult?: Record<string, unknown>;
}

export interface StudioProceduralAudioResult {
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
}

export interface StudioProcedural3DPropResult {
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
}

export interface StudioInflateImageTo3DResult {
  glbDataUrl: string;
  inputPath: string;
  preset: Inflate3DPresetId;
  profile: Inflate3DProfile;
  orient: Inflate3DOrientation;
  back: Inflate3DBackMode;
  backScale: number;
  backgroundModeResolved: "alpha" | "corner" | "none";
  dimensionsMeters: { readonly x: number; readonly y: number; readonly z: number };
  triangleCount: number;
  vertexCount: number;
  bytes: number;
  adoptedHash: string;
  report: GlbInspectionReport;
  intake: GlbRuntimeIntake;
  outputPath?: string;
  slotId?: string;
  manifestUpdated?: boolean;
  committed?: boolean;
  revision?: RevisionRecord;
  workspaceSyncPending?: boolean;
  turnResult?: TurnExecutionResult;
  errorMessage?: string;
}

export interface StudioHostOptions {
  /** Pluggable Playtest executor: CLI/tests inject PlaywrightPlaytestRunner; Desktop injects ElectronPlaytestRunner! */
  playtest: PlaytestExecutor;
  /** Optional injected browser transport for shared ship verification (Desktop Electron offscreen runner without playwright-core). */
  browserVerificationTransport?: SharedBrowserVerificationTransport;
  playSessionManager?: PlaySessionBackend;
  simulateGame?: (params: MultiSeedSimulationParams) => Promise<MultiSeedSimulationReport>;
  /** Pluggable AI CodingSession factory (Main-proxied in Desktop so secrets never enter UtilityProcess!). */
  codingSessionFactory?: (
    params: StudioCodingSessionFactoryParams,
  ) => Promise<CodingSession> | CodingSession;
  /** Pluggable MediaProvider factory for idempotent AI image generation. */
  mediaProviderFactory?: (params: { turnToken: string | undefined; projectId?: string }) =>
    | Promise<StudioMediaProviderHandle | null>
    | StudioMediaProviderHandle
    | null;
  /** Pluggable speech/TTS provider factory for voiceover/dialogue audio synthesis (.wav / .mp3). */
  ttsProviderFactory?: (params: { turnToken: string | undefined; projectId?: string }) =>
    | Promise<StudioTtsProvider | null>
    | StudioTtsProvider
    | null;
  /** Optional pre-built verified sample artifact for instant zero-wait first-run preview while v1 bootstraps. */
  prebuiltSampleArtifact?: BuiltArtifact;
  /** Optional external staging base directory outside `.pressmake/` & `/tmp` for single-materialize zero-double-copy turns! */
  externalStagingBaseDir?: string;
  /** Optional shared global `media-jobs.sqlite` path (e.g. desktop `userData/media-jobs.sqlite`) queried/adopted with strict `projectId` isolation. */
  mediaJobsDbPath?: string;
  /** Optional studio methodology skills directory (`packages/agent/skills` or packaged `studio-skills`) mounted alongside engine skills. */
  studioSkillsDir?: string;
  engineOptions?: Phaser2DEngineOptions;
  enginesOptions?: StudioEnginesOptions;
  driveHelperPath?: string;
  secretStore?: SecretStore;
  libraryRoots?: readonly string[];
  /** Optional host cache directory for free CC0 ambientCG PBR textures and HDRIs. */
  ambientCgCacheDir?: string;
  /** Optional fetch implementation override for deterministic offline testing of ambientCG PBR ops. */
  ambientCgFetch?: typeof fetch;
  /** Optional initial enabled optional engine plugin IDs (e.g. `["godot-4"]`). Defaults to none enabled. */
  initialEnabledEnginePlugins?: readonly string[];
  /** Optional pre-created engine plugin registry instance. */
  enginePluginRegistry?: EnginePluginRegistry;
}

export type OpenProjectSession = OpenedStudioProject & {
  directorMediaBridge?: import("../director/director-async-media-bridge.js").DirectorAsyncMediaBridge;
  projectSessionId: string;
  draftPreview?: { artifact: BuiltArtifact; outDir: string };
  recentFailedCandidateSourceRevs?: string[];
};

export interface StudioRollbackResult extends TurnExecutionResult {
  rollbackTimingMs?: {
    sqlCommitMs: number;
    verifyAndSqlMs?: number;
    totalMs: number;
  };
}

export interface RevisionDiffSummary {
  revision: RevisionRecord;
  previousRevision: RevisionRecord | null;
  configValues: Record<string, number | boolean>;
  previousConfigValues: Record<string, number | boolean> | null;
  assetSlots: Array<{ slotId: string; label: string; adoptedPath: string; source: string; adoptedHash: string }>;
  previousAssetSlots: Array<{ slotId: string; label: string; adoptedPath: string; source: string; adoptedHash: string }> | null;
  fileDiff?: RevisionCodeDiff;
}

export type WorkspaceFileKind = "code" | "json" | "image" | "audio" | "model3d" | "other";

export interface WorkspaceFileEntry {
  path: string;
  bytes: number;
  kind: WorkspaceFileKind;
  editable: boolean;
  sourceContentHash?: string;
  collectedMediaOperations?: import("../rpc.js").WorkspaceMediaOperationRef[];
}

export interface WorkspaceFileContent {
  path: string;
  content: string;
  bytes: number;
  sha256Hex: string;
}

export interface WorkspaceMediaAssetVfxSummary {
  recipeId: string;
  name?: string;
  surfaceMode?: "daylight" | "dark";
  layerCount: number;
  palette: string[];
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
  vfxSummary?: WorkspaceMediaAssetVfxSummary;
}

export interface ExportSourceZipResult {
  outZipPath: string;
  fileCount: number;
  zipBytes: number;
  sourceRev: string;
  revision: number | null;
}

export interface DuplicateProjectResult {
  project: ProjectMeta;
  workspaceDir: string;
  canonicalWorkspaceDir: string;
  sourceRev: string;
}

export interface PendingProjectWrite {
  writesProject?: boolean;
  ctx: OpenProjectSession;
  turnToken: string | undefined;
  abortController: AbortController;
  settledPromise: Promise<unknown>;
}

export interface PendingPlan {
  projectId: string;
  projectSessionId: string;
  baseCasVersion: number;
  plan: ExecutionPlanProposal;
  invokedSkillsFingerprint: string;
  selectedObject?: SubmitPlanTurnRequest["selectedObject"];
  questionnaireAnswers?: SubmitPlanTurnRequest["questionnaireAnswers"];
  questionnaireQuestions?: SubmitPlanTurnRequest["questionnaireQuestions"];
}

export class PlanStaleError extends Error {
  readonly code = "PLAN_STALE";
  constructor() {
    super("PLAN_STALE: 规划方案或项目基线已变更，请基于当前版本重新规划。");
    this.name = "PlanStaleError";
  }
}

export interface ImagePreviewCandidateRecord {
  projectSessionId: string;
  expectedRevision: number;
  expectedCasVersion: number;
  expiresAt: number;
}

export interface UiSkinPreviewCandidateRecord {
  readonly candidateId: string;
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly idempotencyKey: string;
  readonly expectedRevision: number;
  readonly expectedCasVersion: number;
  readonly expiresAt: number;
  readonly requestFingerprint: string;
  readonly draft: { readonly epoch: number; readonly revision: number } | null;
  readonly emblemFileName: string;
  readonly frameFileName: string;
  readonly descriptorFileName: string;
  readonly bundleMetaFileName: string;
  readonly emblemSha256: string;
  readonly frameSha256: string;
  readonly descriptorSha256: string;
  readonly emblemAlphaMode: "native-alpha" | "chroma-keyed";
  readonly frameAlphaMode: "native-alpha" | "chroma-keyed";
  readonly emblemBackgroundRemoved: boolean;
  readonly frameBackgroundRemoved: boolean;
  readonly provider: string;
  readonly model: string;
  readonly descriptor: UiSkinBundleDescriptor;
  readonly frameAnalysis: NineSliceAnalysisResult;
}

export interface UiSkinAdoptedRollbackRecord {
  readonly candidateId: string;
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly adoptedVia: "creator-session" | "workspace-turn";
  readonly promoted: boolean;
  readonly rollbackTargetRevision: number;
  readonly committedRevision?: number;
  readonly sessionUndoOperationId?: string;
}

export interface StudioUiSkinProduceResult extends TurnExecutionResult {
  readonly candidateId?: string;
  readonly idempotencyKey?: string;
  readonly emblemPreviewDataUrl?: string;
  readonly framePreviewDataUrl?: string;
  readonly emblemAlphaMode?: "native-alpha" | "chroma-keyed";
  readonly frameAlphaMode?: "native-alpha" | "chroma-keyed";
  readonly emblemBackgroundRemoved?: boolean;
  readonly frameBackgroundRemoved?: boolean;
  readonly descriptor?: UiSkinBundleDescriptor;
  readonly frameAnalysis?: NineSliceAnalysisResult;
  readonly adopted?: boolean;
  readonly adoptedVia?: "creator-session" | "workspace-turn";
  readonly discarded?: boolean;
  readonly rolledBack?: boolean;
  readonly restoredRevision?: number;
  readonly restoredVia?: "creator-session-undo" | "revision-rollback";
  readonly rollbackTargetRevision?: number;
  readonly sessionSnapshot?: CreatorSessionSnapshot;
}

export interface TtsPreviewCandidateRecord {
  projectSessionId: string;
  requestKey: string;
  expiresAt: number;
  tts: TtsGenerationResult;
}

export interface VerifiedInlineImageRecord {
  provider: string;
  model: string;
  prompt?: string;
}

export interface CachedVerifiedCandidatePlaytest {
  artifactDigestHex: string;
  seed: number;
  startSceneId: string;
  testSuiteVersion: string;
  profileFingerprint: string;
  evidenceDir: string;
  evidenceBaseDir: string;
  origEvidenceDir: string;
  evidence: PlaytestEvidence;
}

export interface RunOrchestratedTurnParams {
  ctx: OpenProjectSession;
  kind: TurnCommandKind;
  turnToken: string | undefined;
  abortController: AbortController;
  onSqlCommitted?: () => void;
  creatorPromotion?: { session: CreatorSession; documentRevision: number };
  sessionOverride?: CodingSession;
  manualEdits?: SubmitManualFileEditRequest["edits"];
  expectedLiveSourceRev?: string;
  verifyCandidateArtifact?: (artifact: BuiltArtifact) => void;
  applyReadyDirectorArtwork?: (workspaceDir: string) => Promise<void>;
  metadataOnly?: boolean;
  authorizedRuleChangeIds?: readonly string[];
  allowCustomInstructionsChange?: boolean;
  allowArtDirectionChange?: boolean;
  skills?: readonly CodingSkill[];
  extraSystemPromptBlocks?: readonly string[];
  recordVisibleChat?: boolean;
  visibleUserPrompt?: string;
  originalRequest?: string;
  stageScreenshotDataUrl?: string;
  userAttachments?: readonly UserPromptImageAttachment[];
  resumeFromCandidateSourceRev?: string;
  resumeCandidateBaseline?: FailedCandidateBaseline;
  resumeFailureContext?: ResumeFailureContext;
  maxAiRepairRounds?: number;
  effortMode?: TurnEffortMode;
  verificationTrack?: TurnVerificationTrack;
  toolSurface?: "unified" | "legacy";
  tryReuseVerifiedEvidence?: ExecuteTurnOptions["tryReuseVerifiedEvidence"];
  approvedPlanContext?: string;
  consumePlanId?: string;
  command: Parameters<TurnOrchestrator["execute"]>[0];
}

export interface StudioHostOpsContext {
  readonly playtest: PlaytestExecutor;
  readonly browserVerificationTransport?: SharedBrowserVerificationTransport;
  readonly simulateGame?: StudioHostOptions["simulateGame"];
  readonly codingSessionFactory?: StudioHostOptions["codingSessionFactory"];
  readonly mediaProviderFactory?: StudioHostOptions["mediaProviderFactory"];
  readonly ttsProviderFactory?: StudioHostOptions["ttsProviderFactory"];
  readonly libraryRoots: readonly string[];
  readonly ambientCgCacheDir?: string;
  readonly ambientCgFetch?: typeof fetch;
  readonly driveHelperPath?: string;
  readonly externalStagingBaseDir?: string;
  readonly pendingPlans: Map<string, PendingPlan>;
  readonly pendingWrites: Set<PendingProjectWrite>;
  readonly closingProjects: WeakSet<OpenProjectSession>;
  readonly imagePreviewCandidates: Map<string, ImagePreviewCandidateRecord>;
  readonly uiSkinPreviewCandidates: Map<string, UiSkinPreviewCandidateRecord>;
  readonly uiSkinRollbackRecords: Map<string, UiSkinAdoptedRollbackRecord>;
  readonly ttsPreviewCandidates: Map<string, TtsPreviewCandidateRecord>;
  readonly verifiedInlineImages: Map<string, VerifiedInlineImageRecord>;
  readonly playSessionTmpDirs: Map<string, string>;
  readonly playSessionTmpPendingCleanup: Set<Promise<void>>;
  readonly compilationCache: CompilationReceiptCache;
  getActiveProject(): OpenProjectSession | null;
  getCreatorSession?(): CreatorSession | null;
  getMediaContext?(): HostProjectMediaContext | null;
  getActiveTurnCtx(): {
    state: ActiveTurnState;
    turnToken?: string;
    abortController: AbortController;
    settledPromise: Promise<TurnExecutionResult>;
  } | null;
  getActivePreviewInfo(): PreviewSessionInfo | null;
  getActiveLanPreviewInfo(): { projectSessionId: string; artifactDigestHex: string; info: LanPreviewSessionInfo } | null;
  getBootstrapPromise(): Promise<TurnExecutionResult> | null;
  getPruningCache(): boolean;
  setPruningCache(value: boolean): void;
  getPlaySessionManager(): PlaySessionBackend | undefined;
  getOrCreatePlaySessionManager(): Promise<PlaySessionBackend>;
  getPlaySessionBuildsInFlight(): number;
  setPlaySessionBuildsInFlight(value: number): void;
  cleanupPlaySessionTmpDir(sessionId: string): Promise<void>;
  closeAllPlaySessions(): Promise<void>;
  handlePlaySessionAction(
    params: StudioPlaySessionActionRequest,
    turnContext?: InteractiveTurnContext,
  ): Promise<StudioPlaySessionActionResult>;
  retainInteractiveCandidate(
    ctx: OpenProjectSession,
    candidate: BuiltInteractiveCandidate & {
      turnToken: string;
      order: number;
      casVersion: number;
      workerEpoch: number;
      emitPreviewReady?: boolean;
    },
  ): string | null;
  offerInteractiveCandidate(
    ctx: OpenProjectSession,
    candidate: BuiltInteractiveCandidate & { turnToken: string; order: number; casVersion: number; workerEpoch: number },
  ): boolean;
  discardInteractiveCandidate(turnToken: string): void;
  registerTurnMedia(ctx: OpenProjectSession, turnToken: string, media: LiveGrowthMedia): () => void;
  acquireTurnMedia(
    ctx: OpenProjectSession,
    turnToken: string,
    relPath: string,
    mediaRef: LiveGrowthMediaRef,
  ): LiveGrowthMediaLease | null;
  registerTurnFence(cb: () => void): () => void;
  requireProject(): OpenProjectSession;
  assertNotClosing(ctx: OpenProjectSession): void;
  assertMatchingProjectId(
    ctx: OpenProjectSession,
    requestedProjectId: string,
    requestedSessionId?: string,
  ): void;
  refreshBusyFlag(ctx: OpenProjectSession): boolean;
  emit(
    event: SequencedStudioEvent["event"],
    attemptId?: string,
    turnToken?: string,
  ): SequencedStudioEvent;
  withPreviewLock<T>(fn: () => Promise<T>): Promise<T>;
  trackMaintenanceOp<T>(
    ctx: OpenProjectSession,
    run: (controller: AbortController) => Promise<T>,
  ): Promise<T>;
  safeReleaseMaintenanceLease(ctx: OpenProjectSession, leaseId: string): void;
  trackProjectWrite<T = TurnExecutionResult>(
    ctx: OpenProjectSession,
    turnToken: string | undefined,
    run: (controller: AbortController) => Promise<T>,
  ): Promise<T>;
  addProtectedFailedCandidates(
    ctx: OpenProjectSession,
    protectedSourceRevs: Set<string>,
  ): Promise<void>;
  getProjectState(): Promise<StudioProjectSnapshot>;
  buildProjectSnapshot(
    ctx: OpenProjectSession,
    meta: Awaited<ReturnType<typeof readWorkspaceMetadataFiles>>,
  ): StudioProjectSnapshot;
  loadVerifiedBuiltArtifact(
    ctx: OpenProjectSession,
    rev: RevisionRecord,
    opts?: { alreadyHoldingMaintenanceLease?: boolean; signal?: AbortSignal },
  ): Promise<BuiltArtifact>;
  listSkillsForProject(ctx: OpenProjectSession): Promise<LoadedSkillEntry[]>;
  resolveCurrentSourceRev(
    ctx: OpenProjectSession,
  ): { revision: number; sourceRev: string; casVersion: number };
  verifyActiveWorkspace(
    ctx: OpenProjectSession,
    baselineSourceRev: string,
    signal: AbortSignal,
    edits?: SubmitManualFileEditRequest["edits"],
  ): Promise<void>;
  runOrchestratedTurn(params: RunOrchestratedTurnParams): Promise<TurnExecutionResult>;
}
