import { existsSync, renameSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { renderSVG } from "uqr";
import { assertModelSlotFit } from "./model-slot-fit.js";
import {
  AssetsManifestSchema,
  DesignConstraintsSchema,
  EnhancePromptRequestSchema,
  EnhancePromptResultSchema,
  ExecutionPlanProposalSchema,
  MAX_MEDIA_FILE_BYTES,
  MAX_MODEL3D_FILE_BYTES,
  ExternalCliSnapshotSchema,
  PiSessionSnapshotSchema,
  PlaytestEvidenceSchema,
  TtsGenerationResultSchema,
  assertSafeRelativePosixPath,
  assertTrackedSourcePath,
  canonicalJson,
  isDeployCredentialId,
  evaluatePromotionGate,
  buildDirectorPromptEnhancerMessages,
  buildSlotImagePrompt,
  formatArtDirectionImagePrompt,
  formatDirectorSpecPromptBlock,
  inferSlotAspectRatio,
  formatQuestionnaireAnswers,
  resolveLookSpecForPrompt,
  resolveWorldThemeForPrompt,
  type ArtDirection,
  type AssetCandidate,
  type BriefFidelityPolicy,
  type AssetsManifest,
  type AudioPresetId,
  type MultiSeedSimulationReport,
  type SimulationScenario,
  type BuiltArtifact,
  type ChatHistoryItem,
  type CodingSkill,
  type CodingSession,
  type DesignConstraints,
  type EngineId,
  type EnhancePromptRequest,
  type EnhancePromptResult,
  type ExecutionPlanProposal,
  type FailedCandidateBaseline,
  type GameConfig,
  type MediaProvider,
  type MediaReferenceImage,
  type PixelArtCheckReport,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectCostSummary,
  type ProjectMeta,
  type ProjectPointers,
  type ProjectSkillSummary,
  type Prop3DPresetId,
  type RevisionCodeDiff,
  type RevisionRecord,
  type RuntimeEvent,
  type SessionSnapshot,
  type TtsAssetPreview,
  type TtsGenerationRequest,
  type TtsGenerationResult,
  type TurnCommandKind,
  type TurnEffortMode,
  type TurnQuestionnaire,
  type UserPromptImageAttachment,
  type WorldThemeId,
} from "@pressmake/protocol";
import {
  CommandPayloadMismatchError,
  LedgerConflictError,
  SandboxViolationError,
  TurnOrchestrator,
  WorkspaceEditConflictError,
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  checkPixelArtInWorkspace,
  classifyLibraryAssetKind,
  convertBlendToGlb,
  copyTrackedWorkspace,
  createRestrictedWorkspaceOps,
  createVisibleChatTurn,
  deleteProjectCustomSkill,
  discoverPluginManifests,
  ensureSealedArtifactForRevision,
  extractChatHistoryFromSnapshot,
  extractEvidenceRetentionTopDir,
  findModel3dSlotsAtPath,
  formatDesignConstraintsPromptBlock,
  resolveInvokedSkills,
  generateCandidateAsset,
  generateProceduralGlbBuffer,
  importLocalCandidateAsset,
  inspectGlbBuffer,
  inspectGlbInWorkspace,
  isProcessAlive,
  listAvailableSkills,
  probeImageBytes,
  proceduralGlbProvenance,
  processImageInWorkspace,
  pruneOrphanedExternalStaging,
  readDesignConstraintsFromSourceRev,
  readRegularFileBounded,
  readPlaytestFailedFrames,
  renameWithWindowsRetry,
  resolveWorkspacePath,
  saveProjectCustomSkill,
  synthesizeProceduralWavBuffer,
  useAssetFromLibrary,
  upsertCreditsMarkdown,
  type ConvertBlendToGlbResult,
  type DiscoverPluginManifestsResult,
  type UseAssetFromLibraryResult,
  withExclusiveWorkspaceLock,
  type AssetGenerationInput,
  type CasPruneResult,
  type CasStorageUsage,
  type ExecuteTurnOptions,
  type GlbInspectionReport,
  type LoadedSkillEntry,
  type PlaytestExecutor,
  type ProjectSyncState,
  type TurnExecutionResult,
  type VerifiedSourceSnapshot,
} from "@pressmake/core";
import { decodeUtf8, listTrackedSourceFiles, sha256Hex, verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";
import {
  checkGodotDesktopTemplates,
  exportGodotDesktop,
  type GodotDesktopTemplateCheck,
  type GodotExecutablePin,
} from "@pressmake/engine-godot-4";
import type { Phaser2DEngineOptions } from "@pressmake/engine-phaser-2d";
import type {
  PlaytestSessionManager,
  PlaySessionAction,
} from "@pressmake/playtest";
const DEFAULT_PLAY_SESSION_MAX_CONCURRENT = 2;
import {
  startSealedArtifactServer,
  type SealedArtifactServer,
  type MultiSeedSimulationParams,
} from "@pressmake/playtest/kernel";
import { InMemorySecretStore, type SecretStore } from "./credentials.js";
import { DraftPreviewManager, type BuildDraftPreviewResult } from "./dev-preview.js";
import {
  META_DIR_NAME,
  PROJECT_JSON,
  createDeterministicStudioSession,
  createStudioEngineAdapter,
  duplicateStudioProject,
  formatArtDirectionHint,
  initStudioProject,
  makeInitialEmptySessionSnapshot,
  openStudioProject,
  readWorkspaceMetadataFiles,
  resolveBlank3dProjectPolicyBinding,
  type OpenedStudioProject,
  type StudioEnginesOptions,
} from "./project-lifecycle.js";
import {
  AdoptInlineGeneratedImageRequestSchema,
  CancelActiveTurnRequestSchema,
  CheckGodotDesktopTemplatesRequestSchema,
  CheckWorkspacePixelArtRequestSchema,
  CompactChatSessionRequestSchema,
  ConvertBlendToGlbRequestSchema,
  UseAssetFromLibraryRequestSchema,
  CreateProjectRequestSchema,
  DeleteProjectSkillRequestSchema,
  DeleteProviderSecretRequestSchema,
  DuplicateProjectRequestSchema,
  EnsureV1BootstrappedRequestSchema,
  ExportGodotDesktopRequestSchema,
  ExportRevisionZipRequestSchema,
  ExportSingleFileHtmlRequestSchema,
  ExportSourceZipRequestSchema,
  ExportTargetPackageRequestSchema,
  GenerateAndAdoptAssetRequestSchema,
  GenerateProcedural3DPropRequestSchema,
  GenerateTtsAssetRequestSchema,
  GetChatHistoryRequestSchema,
  GetProjectStorageStatsRequestSchema,
  GetRevisionEvidenceRequestSchema,
  GetRevisionSummaryRequestSchema,
  ImportLocalAssetRequestSchema,
  ListInstalledPluginsRequestSchema,
  ListProjectSkillsRequestSchema,
  ListWorkspaceFilesRequestSchema,
  MAX_MANUAL_EDIT_BYTES,
  MAX_SEALED_ARTIFACT_ENTRY_FILES,
  MAX_SEALED_ARTIFACT_ENTRY_TOTAL_BYTES,
  MarkRevisionPublishedRequestSchema,
  OpenProjectRequestSchema,
  ProcessWorkspaceImageRequestSchema,
  PruneProjectCacheRequestSchema,
  ReadSealedArtifactEntriesRequestSchema,
  ReadWorkspaceFileRequestSchema,
  ReadWorkspaceMediaAssetRequestSchema,
  RenameProjectRequestSchema,
  ResetChatSessionRequestSchema,
  ResolveExternalWorkspaceChangesRequestSchema,
  SaveProjectSkillRequestSchema,
  SetProviderSecretRequestSchema,
  StartDraftPreviewRequestSchema,
  StopDraftPreviewRequestSchema,
  StartLanPreviewRequestSchema,
  StartPreviewRequestSchema,
  SubmitAgentTurnRequestSchema,
  SubmitManualFileEditRequestSchema,
  SubmitPlanTurnRequestSchema,
  SubmitRollbackRequestSchema,
  SubmitTuningSaveRequestSchema,
  SynthesizeProceduralAudioRequestSchema,
  UpdateArtDirectionRequestSchema,
  UpdateLockedRulesRequestSchema,
  type AdoptInlineGeneratedImageRequest,
  type CancelActiveTurnRequest,
  type CheckGodotDesktopTemplatesRequest,
  type CheckWorkspacePixelArtRequest,
  type CompactChatSessionRequest,
  type ConvertBlendToGlbRequest,
  type UseAssetFromLibraryRequest,
  type CompactChatSessionResult,
  type CreateProjectRequest,
  type DeleteProjectSkillRequest,
  type DeleteProviderSecretRequest,
  type DuplicateProjectRequest,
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
  type GetProjectStorageStatsRequest,
  type GetRevisionEvidenceRequest,
  type GetRevisionSummaryRequest,
  type ImportLocalAssetRequest,
  type LanPreviewSessionInfo,
  type ListInstalledPluginsRequest,
  type ListProjectSkillsRequest,
  type ListWorkspaceFilesRequest,
  type MarkRevisionPublishedRequest,
  type OpenProjectRequest,
  type ProcessWorkspaceImageRequest,
  type PruneProjectCacheRequest,
  type ReadSealedArtifactEntriesRequest,
  type ReadSealedArtifactEntriesResult,
  type ReadWorkspaceFileRequest,
  type ReadWorkspaceMediaAssetRequest,
  type SealedArtifactEntryPayload,
  type RenameProjectRequest,
  type ResetChatSessionRequest,
  type ResolveExternalWorkspaceChangesRequest,
  type ResolveExternalWorkspaceChangesResult,
  type ResumeFailureContext,
  type SaveProjectSkillRequest,
  type SetProviderSecretRequest,
  type StartDraftPreviewRequest,
  type StopDraftPreviewRequest,
  type StartLanPreviewRequest,
  type StartPreviewRequest,
  type SubmitAgentTurnRequest,
  type SubmitManualFileEditRequest,
  type SubmitPlanTurnRequest,
  type SubmitRollbackRequest,
  type SubmitTuningSaveRequest,
  type SynthesizeProceduralAudioRequest,
  type UpdateArtDirectionRequest,
  type UpdateLockedRulesRequest,
} from "./rpc.js";
import { diffSourceSnapshots } from "./revision-diff.js";
import {
  buildDeterministicZip,
  exportSealedArtifactToZip,
  type ExportArtifactZipResult,
  type ZipFileInput,
} from "./zip-export.js";
import {
  exportSealedArtifactToSingleHtml,
  type ExportSingleFileHtmlResult,
} from "./single-file-export.js";
import { writeAtomicExportFile } from "./export-destination.js";
import { buildExportTargetPackage } from "./export-targets/index.js";
import { isPureGodotEditorSideEffect } from "./godot-editor-noise.js";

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
    | {
        type: "enhance_prompt_delta";
        requestId: string;
        delta: string;
        totalChars: number;
      };
}

export interface StudioCandidatePlaytestResult {
  ok: boolean;
  promotable: boolean;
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

function stripOuterMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```[a-zA-Z0-9_+-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  if (!match) return trimmed;
  const inner = match[1]!;
  if (/^```/m.test(inner)) return trimmed;
  return inner.trim();
}

function buildBriefFidelityChecklist(params: {
  creatorRequest?: string;
  engineId?: ProjectMeta["engineId"];
  worldTheme?: WorldThemeId;
  briefFidelityPolicy?: BriefFidelityPolicy;
  directorVerificationChecklist?: readonly string[];
}): string[] {
  const directorChecks = (params.directorVerificationChecklist ?? [])
    .map((item) => item.trim())
    .filter(Boolean);
  const hasBaseSignals = Boolean(params.creatorRequest || params.worldTheme || params.briefFidelityPolicy);
  if (!hasBaseSignals && directorChecks.length === 0) return [];
  const briefExcerpt = params.creatorRequest
    ? ` (${params.creatorRequest.trim().slice(0, 140)})`
    : "";
  const items: string[] = [];
  if (params.briefFidelityPolicy?.requiresVisibleDriver) {
    items.push(
      `Visible driver/character match${briefExcerpt}: verify menu & gameplay chase view show the requested driver cleanly (no unwanted species swap or occluded driver).`,
    );
  } else if (params.creatorRequest) {
    items.push(
      `Primary subject & fantasy match${briefExcerpt}: verify the main player subject and visual style match the creator's request.`,
    );
  }
  if (params.worldTheme) {
    const coastalNote = params.briefFidelityPolicy?.excludeCoastalKit
      ? " (no off-brief coastal villas or gritty dark asphalt on non-coastal circuits)"
      : "";
    items.push(
      `World theme & surface match ("${params.worldTheme}"): verify scenery & surface materials match the brief${coastalNote}.`,
    );
  }
  if (params.briefFidelityPolicy?.requiresCohesiveFleet) {
    items.push(
      "Player-vs-opponent visual cohesion: verify player and rivals share GLB/material craft with distinct livery readability (no primitive-blob rivals).",
    );
  }
  if (hasBaseSignals) {
    items.push(
      "Core mechanic/feel & HUD readability: verify real controls, responsive gameplay feedback, and clean framing without overlapping HUD text or clipped subjects.",
    );
  }
  const seen = new Set(items.map((line) => line.toLowerCase()));
  for (const check of directorChecks) {
    const key = check.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      items.push(check);
    }
  }
  return items.map((line, index) => `${index + 1}. ${line}`);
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

type SimulateGameRequest = SimulationScenario & { candidateWorkspaceDir: string; signal?: AbortSignal };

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
  initialSnapshot?: SessionSnapshot;
  simulateGame?: (opts: SimulateGameRequest) => Promise<MultiSeedSimulationReport>;
  playtestCandidate?: (opts?: {
    candidateWorkspaceDir?: string;
    signal?: AbortSignal;
    seed?: number;
    sceneId?: string;
    viewports?: Array<"desktop" | "mobile">;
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

export interface StudioHostOptions {
  /** Pluggable Playtest executor: CLI/tests inject PlaywrightPlaytestRunner; Desktop injects ElectronPlaytestRunner! */
  playtest: PlaytestExecutor;
  playSessionManager?: PlaytestSessionManager;
  simulateGame?: (params: MultiSeedSimulationParams) => Promise<MultiSeedSimulationReport>;
  /** Pluggable AI CodingSession factory (Main-proxied in Desktop so secrets never enter UtilityProcess!). */
  codingSessionFactory?: (
    params: StudioCodingSessionFactoryParams,
  ) => Promise<CodingSession> | CodingSession;
  /** Pluggable MediaProvider factory for idempotent AI image generation. */
  mediaProviderFactory?: (params: { turnToken: string | undefined }) =>
    | Promise<StudioMediaProviderHandle | null>
    | StudioMediaProviderHandle
    | null;
  /** Pluggable speech/TTS provider factory for voiceover/dialogue audio synthesis (.wav / .mp3). */
  ttsProviderFactory?: (params: { turnToken: string | undefined }) =>
    | Promise<StudioTtsProvider | null>
    | StudioTtsProvider
    | null;
  /** Optional pre-built verified sample artifact for instant zero-wait first-run preview while v1 bootstraps. */
  prebuiltSampleArtifact?: BuiltArtifact;
  /** Optional external staging base directory outside `.pressmake/` & `/tmp` for single-materialize zero-double-copy turns! */
  externalStagingBaseDir?: string;
  /** Optional studio methodology skills directory (`packages/agent/skills` or packaged `studio-skills`) mounted alongside engine skills. */
  studioSkillsDir?: string;
  engineOptions?: Phaser2DEngineOptions;
  enginesOptions?: StudioEnginesOptions;
  driveHelperPath?: string;
  secretStore?: SecretStore;
  libraryRoots?: readonly string[];
}

type OpenProjectSession = OpenedStudioProject & {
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
}

export interface WorkspaceFileContent {
  path: string;
  content: string;
  bytes: number;
  sha256Hex: string;
}

export interface WorkspaceMediaAssetPreview {
  path: string;
  kind: "audio" | "image" | "model3d";
  bytes: number;
  mimeType?: string;
  dataUrl?: string;
  width?: number;
  height?: number;
  durationSec?: number;
  glb?: GlbInspectionReport;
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

const EDITABLE_TEXT_EXTS = new Set([
  ".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".html", ".css", ".gd", ".tscn",
  ".tres", ".cfg", ".godot", ".md", ".txt", ".svg", ".glsl", ".gdshader", ".import", ".uid",
]);
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".html", ".css", ".gd", ".tscn", ".tres", ".cfg", ".godot", ".glsl", ".gdshader"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".svg"]);
const AUDIO_EXTS = new Set([".wav", ".ogg", ".mp3"]);
const MODEL3D_EXTS = new Set([".glb", ".gltf", ".blend", ".obj", ".fbx"]);
const MAX_AUDIO_PREVIEW_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 4 * 1024 * 1024;
const MAX_GLB_PREVIEW_BYTES = MAX_MEDIA_FILE_BYTES;
const MAX_SOURCE_ZIP_TOTAL_BYTES = 256 * 1024 * 1024;

function classifyWorkspaceFileKind(relPath: string): WorkspaceFileKind {
  const ext = path.posix.extname(relPath).toLowerCase();
  if (ext === ".json") return "json";
  if (CODE_EXTS.has(ext)) return "code";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (MODEL3D_EXTS.has(ext)) return "model3d";
  return "other";
}

function parseWavDurationSec(bytes: Buffer): number | undefined {
  if (bytes.length < 44 || bytes.toString("latin1", 0, 4) !== "RIFF" ||
      bytes.toString("latin1", 8, 12) !== "WAVE") return undefined;
  const end = Math.min(bytes.length, bytes.readUInt32LE(4) + 8);
  let byteRate = 0;
  let dataSize = 0;
  let offset = 12;
  while (offset + 8 <= end) {
    const type = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const nextOffset = bodyStart + size + (size % 2);
    if (nextOffset > end) return undefined;
    if (type === "fmt " && size >= 16) {
      byteRate = bytes.readUInt32LE(bodyStart + 8);
    } else if (type === "data" && size > 0) {
      dataSize = size;
    }
    offset = nextOffset;
  }
  if (byteRate > 0 && dataSize > 0) {
    return Math.round((dataSize / byteRate) * 1000) / 1000;
  }
  return undefined;
}

function hasWavChunks(bytes: Buffer): boolean {
  if (bytes.length < 12 || bytes.toString("latin1", 0, 4) !== "RIFF" ||
      bytes.toString("latin1", 8, 12) !== "WAVE") return false;
  const end = bytes.readUInt32LE(4) + 8;
  if (end > bytes.length) return false;
  let hasFormat = false;
  let hasData = false;
  let offset = 12;
  while (offset + 8 <= end) {
    const type = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8 + size + (size % 2);
    if (offset > end) return false;
    if (type === "fmt " && size >= 16) hasFormat = true;
    if (type === "data" && size > 0) hasData = true;
  }
  return offset === end && hasFormat && hasData;
}

function hasOggPage(bytes: Buffer): boolean {
  if (bytes.length < 27 || bytes.toString("latin1", 0, 4) !== "OggS" || bytes[4] !== 0) return false;
  const pageHeaderBytes = 27 + bytes[26]!;
  if (pageHeaderBytes > bytes.length) return false;
  let pageBytes = pageHeaderBytes;
  for (let i = 27; i < pageHeaderBytes; i++) pageBytes += bytes[i]!;
  return pageBytes <= bytes.length;
}

function hasMp3Header(bytes: Buffer): boolean {
  if (bytes.toString("latin1", 0, 3) !== "ID3") {
    return bytes.length >= 4 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0;
  }
  if (bytes.length < 10 || ![2, 3, 4].includes(bytes[3]!) || bytes[4] === 0xff) return false;
  let tagBytes = 0;
  for (let i = 6; i < 10; i++) {
    const octet = bytes[i]!;
    if (octet >= 0x80) return false;
    tagBytes = tagBytes * 128 + octet;
  }
  const footerBytes = bytes[3] === 4 && (bytes[5]! & 0x10) !== 0 ? 10 : 0;
  return bytes.length > 10 + tagBytes + footerBytes;
}

interface PendingProjectWrite {
  writesProject?: boolean;
  ctx: OpenProjectSession;
  turnToken: string | undefined;
  abortController: AbortController;
  settledPromise: Promise<unknown>;
}

interface PendingPlan {
  projectId: string;
  projectSessionId: string;
  baseCasVersion: number;
  plan: ExecutionPlanProposal;
  invokedSkillsFingerprint: string;
  selectedObject?: SubmitPlanTurnRequest["selectedObject"];
  questionnaireAnswers?: SubmitPlanTurnRequest["questionnaireAnswers"];
  questionnaireQuestions?: SubmitPlanTurnRequest["questionnaireQuestions"];
}

function toCodingSkills(skills: readonly LoadedSkillEntry[]): CodingSkill[] {
  return skills.map(({ slug, description, body, disableModelInvocation }) => ({
    slug, description, body, disableModelInvocation,
  }));
}

function toProjectSkillSummary({ filePath: _path, disableModelInvocation: _flag, ...summary }: LoadedSkillEntry): ProjectSkillSummary {
  return summary;
}

class PlanStaleError extends Error {
  readonly code = "PLAN_STALE";
  constructor() {
    super("PLAN_STALE: 规划方案或项目基线已变更，请基于当前版本重新规划。");
    this.name = "PlanStaleError";
  }
}

const MAX_LOCAL_IMPORT_BYTES = 16 * 1024 * 1024;
const MAX_TTS_AUDIO_BYTES = 32 * 1024 * 1024;
const MAX_TTS_PREVIEW_BASE64_CHARS = Math.ceil(MAX_TTS_AUDIO_BYTES / 3) * 4;
const MAX_TTS_PREVIEW_CANDIDATES = 4;
const TTS_PREVIEW_TTL_MS = 10 * 60_000;
const IMAGE_PREVIEW_TTL_MS = 30 * 60_000;
const MAX_IMAGE_PREVIEW_CANDIDATES = 16;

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
export class StudioHost {
  private readonly playtest: PlaytestExecutor;
  private playSessionManager?: PlaytestSessionManager;
  private playSessionManagerPromise: Promise<PlaytestSessionManager> | undefined;
  private playSessionBuildsInFlight = 0;
  private readonly playSessionTmpDirs = new Map<string, string>();
  private readonly playSessionTmpPendingCleanup = new Set<Promise<void>>();
  private readonly simulateGame?: StudioHostOptions["simulateGame"];
  private readonly codingSessionFactory?: StudioHostOptions["codingSessionFactory"];
  private readonly mediaProviderFactory?: StudioHostOptions["mediaProviderFactory"];
  private readonly ttsProviderFactory?: StudioHostOptions["ttsProviderFactory"];
  private readonly secretStore: SecretStore;
  private readonly libraryRoots: readonly string[];
  private readonly driveHelperPath?: string;
  private readonly engineOptions?: Phaser2DEngineOptions;
  private enginesOptions?: StudioEnginesOptions;
  private readonly prebuiltSampleArtifact?: BuiltArtifact;
  private readonly externalStagingBaseDir?: string;
  private readonly studioSkillsDir?: string;
  private readonly pendingPlans = new Map<string, PendingPlan>();
  private readonly imagePreviewCandidates = new Map<string, {
    projectSessionId: string;
    expectedRevision: number;
    expectedCasVersion: number;
    expiresAt: number;
  }>();
  private readonly ttsPreviewCandidates = new Map<string, {
    projectSessionId: string;
    requestKey: string;
    expiresAt: number;
    tts: TtsGenerationResult;
  }>();

  private activeProject: OpenProjectSession | null = null;
  private readonly pendingWrites = new Set<PendingProjectWrite>();
  private pruningCache = false;
  private readonly closingProjects = new WeakSet<OpenProjectSession>();
  private activePreview: {
    server: SealedArtifactServer;
    info: PreviewSessionInfo;
  } | null = null;
  private readonly draftPreviewManager = new DraftPreviewManager();
  private activeLanPreview: {
    server: SealedArtifactServer;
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
  private readonly verifiedInlineImages = new Map<
    string,
    { provider: string; model: string; prompt?: string }
  >();
  private previewChain: Promise<void> = Promise.resolve();
  private previewGeneration = 0;
  private lanPreviewChain: Promise<void> = Promise.resolve();
  private lanPreviewGeneration = 0;

  private eventSeq = 0;
  private readonly listeners = new Set<(ev: SequencedStudioEvent) => void>();

  constructor(options: StudioHostOptions) {
    this.playtest = options.playtest;
    if (options.playSessionManager) this.playSessionManager = options.playSessionManager;
    if (options.simulateGame) this.simulateGame = options.simulateGame;
    if (options.codingSessionFactory) this.codingSessionFactory = options.codingSessionFactory;
    if (options.mediaProviderFactory) this.mediaProviderFactory = options.mediaProviderFactory;
    if (options.ttsProviderFactory) this.ttsProviderFactory = options.ttsProviderFactory;
    this.secretStore = options.secretStore ?? new InMemorySecretStore();
    this.libraryRoots = [...(options.libraryRoots ?? [])];
    if (options.engineOptions) this.engineOptions = options.engineOptions;
    if (options.enginesOptions) this.enginesOptions = options.enginesOptions;
    if (options.driveHelperPath) this.driveHelperPath = options.driveHelperPath;
    if (options.prebuiltSampleArtifact) {
      this.prebuiltSampleArtifact = options.prebuiltSampleArtifact;
    }
    if (options.externalStagingBaseDir) this.externalStagingBaseDir = options.externalStagingBaseDir;
    const defaultStudioSkillsDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../agent/skills",
    );
    if (options.studioSkillsDir) {
      this.studioSkillsDir = options.studioSkillsDir;
    } else if (existsSync(defaultStudioSkillsDir)) {
      this.studioSkillsDir = defaultStudioSkillsDir;
    }
  }

  setGodotPath(godotPath?: string, templatesFolder?: string): void {
    const trimmed = godotPath?.trim();
    const trimmedTpl = templatesFolder?.trim();
    const prev = this.enginesOptions?.godot;
    const nextGodot = {
      ...(prev?.templatesDir ? { templatesDir: prev.templatesDir } : {}),
      ...(prev?.skillsDir ? { skillsDir: prev.skillsDir } : {}),
      ...(trimmed ? { godotPath: trimmed } : {}),
      ...(trimmedTpl ? { templatesFolder: trimmedTpl } : prev?.templatesFolder ? { templatesFolder: prev.templatesFolder } : {}),
    };
    this.enginesOptions = {
      ...this.enginesOptions,
      godot: nextGodot,
    };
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
    const list = ctx.recentFailedCandidateSourceRevs;
    if (!list?.length) return;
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

  async getHostStatus(): Promise<{
    hasActiveProject: boolean;
    activeProjectId: string | null;
    activeWorkspaceDir: string | null;
    playtestSuiteVersion: string;
    encryptionAvailable: boolean;
    configuredProviders: string[];
  }> {
    return {
      hasActiveProject: this.activeProject !== null,
      activeProjectId: this.activeProject?.project.projectId ?? null,
      activeWorkspaceDir: this.activeProject?.canonicalWorkspaceDir ?? null,
      playtestSuiteVersion: this.playtest.suiteVersion,
      encryptionAvailable: await this.secretStore.isEncryptionAvailable(),
      configuredProviders: await this.listConfiguredProviders(),
    };
  }

  async createProject(rawReq: CreateProjectRequest): Promise<StudioProjectSnapshot> {
    const req = CreateProjectRequestSchema.parse(rawReq);
    // Fence an idle project's writes immediately. Queued switches fence when their turn starts,
    // so they cannot invalidate an earlier open while it is preparing its snapshot.
    if (!this.lifecycleChain && this.activeProject) {
      this.closingProjects.add(this.activeProject);
    }
    return this.withLifecycleLock(async () => {
      await this.closeProjectUnlocked();

      const created = await initStudioProject({
        targetDir: req.targetDir,
        name: req.name,
        ...(req.engineId ? { engineId: req.engineId } : {}),
        ...(req.skeletonId ? { skeletonId: req.skeletonId } : {}),
        ...(req.initialPrompt ? { initialPrompt: req.initialPrompt } : {}),
        playtestSuiteVersion: this.playtest.suiteVersion,
        ...(this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : {}),
        ...(this.engineOptions ? { engineOptions: this.engineOptions } : {}),
        ...(this.enginesOptions ? { enginesOptions: this.enginesOptions } : {}),
      });

      return this.openProjectUnlocked({
        projectDir: created.canonicalWorkspaceDir,
        autoBootstrapV1: req.autoBootstrapV1,
      });
    });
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
      // Preserve the active project when validation fails, without letting filesystem latency
      // reorder this open with other opens, creates, or closes.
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
    this.activeProject = { ...opened, projectSessionId: randomUUID() };

    try {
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
    // An immediately closing project must reject new writes before the first await.
    if (!this.lifecycleChain && this.activeProject) {
      this.closingProjects.add(this.activeProject);
    }
    return this.withLifecycleLock(() => this.closeProjectUnlocked());
  }

  private async closeProjectUnlocked(): Promise<void> {
    const ctx = this.activeProject;
    const previewStopped = this.stopPreview();
    this.pendingPlans.clear();
    this.ttsPreviewCandidates.clear();
    this.imagePreviewCandidates.clear();
    if (ctx) {
      this.closingProjects.add(ctx);
      const active = this.activeTurnCtx;
      const pending = [...this.pendingWrites].filter((write) => write.ctx === ctx);
      for (const write of pending) {
        if (active?.abortController !== write.abortController || !active.state.sqlCommitted) {
          write.abortController.abort();
        }
      }
      // A SQL-committed turn still holds the lease until workspace sync completes.
      await Promise.allSettled([
        ...pending.map((write) => write.settledPromise),
        ...(active ? [active.settledPromise] : []),
        ...(this.bootstrapPromise ? [this.bootstrapPromise] : []),
      ]);
    }

    try {
      await Promise.allSettled([previewStopped, this.stopLanPreview(), this.closeAllPlaySessions()]);
    } finally {
      if (ctx) {
        if (ctx.draftPreview) {
          await rm(ctx.draftPreview.outDir, { recursive: true, force: true }).catch(() => {});
          delete ctx.draftPreview;
        }
        try {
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
  ): Promise<T> {
    this.assertNotClosing(ctx);
    const abortController = new AbortController();
    const runPromise = Promise.resolve().then(() => {
      abortController.signal.throwIfAborted();
      this.assertNotClosing(ctx);
      return run(abortController);
    });
    const write: PendingProjectWrite = {
      ctx,
      turnToken: undefined,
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
    // Register the operation before running any I/O or emitting any turn events.
    const settledPromise = Promise.resolve().then(() => {
      abortController.signal.throwIfAborted();
      this.assertNotClosing(ctx);
      return run(abortController);
    }).finally(() => this.pendingWrites.delete(write));
    const write: PendingProjectWrite = { ctx, turnToken, abortController, settledPromise, writesProject: true };
    this.pendingWrites.add(write);
    return settledPromise;
  }

  /**
   * Runs zero-key deterministic `v1` creation (`create -> build -> dual-viewport Playtest -> commit v1`).
   * Safe to call concurrently; returns the in-flight bootstrap promise if already running.
   */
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
      project: projectMeta,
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

  private async loadVerifiedBuiltArtifact(
    ctx: OpenProjectSession,
    rev: RevisionRecord,
    opts?: { alreadyHoldingMaintenanceLease?: boolean; signal?: AbortSignal },
  ): Promise<BuiltArtifact> {
    const toArtifact = (verified: Awaited<ReturnType<typeof ensureSealedArtifactForRevision>>): BuiltArtifact => ({
      manifest: verified.manifest,
      artifactDigestHex: rev.artifactDigestHex,
      artifactDigestLabel: rev.artifactDigestLabel,
      outDir: verified.filesDir,
      durationMs: 0,
      warnings: [],
    });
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
      try {
        return toArtifact(await ctx.store.verifySealedArtifact(rev.artifactDigestHex));
      } catch {
        // A corrupt warm artifact and a missing cold artifact both require an exclusive lease
        // before rechecking and publishing any files. Healthy reads can proceed during a turn.
      }
      this.assertNotClosing(ctx);
      const signal = opts?.signal ? AbortSignal.any([ac.signal, opts.signal]) : ac.signal;
      const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      try {
        return await ensureUnderLease(signal);
      } finally {
        this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
      }
    });
  }

  async renameProject(rawReq: RenameProjectRequest): Promise<StudioProjectSnapshot> {
    const req = RenameProjectRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    return this.trackMaintenanceOp(ctx, async () => {
      const trimmedName = req.name.trim();
      const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      const projectJsonPath = path.join(ctx.canonicalWorkspaceDir, META_DIR_NAME, PROJECT_JSON);
      const tmpPath = `${projectJsonPath}.tmp-${randomUUID()}`;
      try {
        const previous = ctx.ledger.getProject(ctx.project.projectId);
        if (!previous) throw new Error("Project missing from ledger");
        const { pointers: _pointers, ...project } = previous;
        const meta = await readWorkspaceMetadataFiles(ctx.canonicalWorkspaceDir);
        await writeFile(tmpPath, `${JSON.stringify({ ...project, name: trimmedName }, null, 2)}\n`, {
          encoding: "utf8",
          flag: "wx",
        });
        this.assertNotClosing(ctx);

        // Keep SQLite and the mirror publication in the same event-loop turn. Close can
        // cancel preparation above, and waits for a committed rename to return its snapshot.
        const updated = ctx.ledger.renameProject(ctx.project.projectId, trimmedName);
        try {
          renameSync(tmpPath, projectJsonPath);
        } catch (err) {
          ctx.ledger.renameProject(ctx.project.projectId, previous.name);
          throw err;
        }
        ctx.project = updated;
        const committed = this.buildProjectSnapshot(ctx, meta);
        return {
          ...committed,
          syncState: { ...committed.syncState, activeAttemptId: null, activeOwnerPid: null },
        };
      } catch (err) {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      } finally {
        this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
      }
    });
  }

  async getProjectStorageStats(rawReq: GetProjectStorageStatsRequest): Promise<CasStorageUsage> {
    const req = GetProjectStorageStatsRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const refs = ctx.ledger.collectCasRetentionRefs(ctx.project.projectId, req.keepRecentArtifacts);
    await this.addProtectedFailedCandidates(ctx, refs.protectedSourceRevs);
    if (this.activePreview?.info.projectSessionId === ctx.projectSessionId) {
      refs.keepArtifactDigests.add(this.activePreview.info.artifactDigestHex);
    }
    if (this.activeLanPreview?.projectSessionId === ctx.projectSessionId) {
      refs.keepArtifactDigests.add(this.activeLanPreview.artifactDigestHex);
    }
    const keepStagingBasenames = ctx.draftPreview
      ? new Set([path.basename(ctx.draftPreview.outDir)])
      : undefined;
    return ctx.store.getStorageUsage({
      ...refs,
      ...(keepStagingBasenames ? { keepStagingBasenames } : {}),
      minAgeMs: 0,
    });
  }

  async pruneProjectCache(rawReq: PruneProjectCacheRequest): Promise<CasPruneResult> {
    const req = PruneProjectCacheRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (this.pruningCache || this.activeTurnCtx || this.pendingWrites.size > 0 || this.bootstrapPromise) {
      throw new Error("Cannot prune project cache while an AI, build, or maintenance operation is running");
    }
    // Synchronously lock out concurrent in-process writes AND acquire cross-process SQLite maintenance lease
    // BEFORE collecting CAS retention refs so another process (Worker/CLI) cannot commit during GC!
    this.pruningCache = true;
    const abortController = new AbortController();
    const runPromise = this.withPreviewLock(async () => {
      this.assertNotClosing(ctx);
      const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      try {
        const refs = ctx.ledger.collectCasRetentionRefs(ctx.project.projectId, req.keepRecentArtifacts);
        await this.addProtectedFailedCandidates(ctx, refs.protectedSourceRevs);
        if (this.activePreview?.info.projectSessionId === ctx.projectSessionId) {
          refs.keepArtifactDigests.add(this.activePreview.info.artifactDigestHex);
        }
        if (this.activeLanPreview?.projectSessionId === ctx.projectSessionId) {
          refs.keepArtifactDigests.add(this.activeLanPreview.artifactDigestHex);
        }
        const keepStagingBasenames = ctx.draftPreview
          ? new Set([path.basename(ctx.draftPreview.outDir)])
          : undefined;
        if (this.externalStagingBaseDir) {
          await pruneOrphanedExternalStaging(this.externalStagingBaseDir);
        }
        return await ctx.store.pruneCache({
          ...refs,
          ...(keepStagingBasenames ? { keepStagingBasenames } : {}),
          minAgeMs: req.minAgeMs,
        });
      } finally {
        this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
      }
    });
    const write: PendingProjectWrite = {
      ctx,
      turnToken: undefined,
      abortController,
      settledPromise: runPromise.then(() => undefined, () => undefined),
    };
    this.pendingWrites.add(write);
    try {
      return await runPromise;
    } finally {
      this.pendingWrites.delete(write);
      this.pruningCache = false;
    }
  }

  private async resolvePreviewArtifact(
    ctx: OpenProjectSession,
    requestedRevision?: number,
  ): Promise<{ targetRevNum: number | null; artifact: BuiltArtifact; isPrebuiltSample: boolean }> {
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) throw new Error("Project missing from ledger");

    const targetRevNum = requestedRevision ?? proj.pointers.previewRev;
    if (targetRevNum !== null) {
      const rev = ctx.ledger.getRevision(ctx.project.projectId, targetRevNum);
      if (!rev) {
        throw new Error(`Revision v${targetRevNum} not found`);
      }
      const artifact = await this.loadVerifiedBuiltArtifact(ctx, rev);
      return { targetRevNum, artifact, isPrebuiltSample: false };
    }
    if (this.prebuiltSampleArtifact) {
      return { targetRevNum: null, artifact: this.prebuiltSampleArtifact, isPrebuiltSample: true };
    }
    // Instant M1 zero-wait first-run draft preview: compile current workspace once into an
    // isolated staging dir so the creator can play without running verification.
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

  private previewGameServices: { projectSessionId: string; origin: string | null; sequence: number } | null = null;

  setPreviewGameServicesOrigin(req: {
    projectId: string;
    projectSessionId: string;
    origin: string | null;
    sequence: number;
  }): void {
    const ctx = this.requireProject();
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (this.previewGameServices?.projectSessionId !== req.projectSessionId ||
        this.previewGameServices.sequence < req.sequence) {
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
      const { targetRevNum, artifact, isPrebuiltSample } = await this.resolvePreviewArtifact(
        ctx,
        req.revision,
      );

      if (!canPublish()) throw new Error("Preview start was superseded");
      // Reuse the committed origin so normal preview storage survives revision changes.
      await this.closeActivePreview();
      if (!canPublish()) throw new Error("Preview start was superseded");

      const bridgeNonce = randomBytes(24).toString("hex");
      const server = await startSealedArtifactServer(artifact, {
        mode: "desktop-preview",
        frameAncestorsOrigin: req.frameAncestorsOrigin,
        getGameServicesOrigin: () => this.gameServicesOriginFor(ctx),
        bridgeNonce,
        preferredPort: deriveProjectPreviewPort(ctx.project.projectId),
      });

      // If another startPreview / stopPreview / closeProject superseded us while starting,
      // immediately close the server so zero leaked HTTP sockets ever remain open!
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
      void this.draftPreviewManager.closeActive();
      this.activePreview = { server, info };
      return { ...info };
    });
  }

  async stopPreview(): Promise<void> {
    ++this.previewGeneration;
    const draftStopped = this.draftPreviewManager.stop();
    await Promise.all([draftStopped, this.withPreviewLock(() => this.closeActivePreview())]);
  }

  private async closeActivePreview(): Promise<void> {
    const prev = this.activePreview;
    this.activePreview = null;
    await prev?.server.close().catch(() => {});
  }

  /**
   * Builds and serves an isolated draft from the current sealed source plus unsaved edits.
   * Registration and cancellation are synchronous, independent of the preview server lock.
   */
  async startDraftPreview(rawReq: StartDraftPreviewRequest): Promise<BuildDraftPreviewResult> {
    const req = StartDraftPreviewRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const { revision, sourceRev, casVersion } = this.resolveCurrentSourceRev(ctx);
    if ((req.expectedBaseRevision !== undefined && req.expectedBaseRevision !== revision) ||
        (req.expectedBaseCasVersion !== undefined && req.expectedBaseCasVersion !== casVersion)) {
      throw new Error("Draft preview base revision has changed");
    }
    const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
    const profile = policy?.profile ?? ctx.engine.playtestProfile(ctx.project);
    const myGen = ++this.previewGeneration;
    return this.draftPreviewManager.buildAndStartDraftPreview({
      projectId: ctx.project.projectId,
      projectSessionId: ctx.projectSessionId,
      baseRevision: revision === 0 ? null : revision,
      baseSourceRev: sourceRev,
      store: ctx.store,
      engine: ctx.engine,
      profile,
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

      const sessionToken = randomBytes(16).toString("hex");
      const server = await startSealedArtifactServer(artifact, {
        mode: "lan-preview",
        bindHost: "0.0.0.0",
        sessionToken,
      });

      if (
        myGen !== this.lanPreviewGeneration ||
        this.activeProject !== ctx ||
        this.closingProjects.has(ctx)
      ) {
        await server.close().catch(() => {});
        throw new Error("LAN preview start was superseded by a newer preview or project lifecycle operation");
      }

      const profile = ctx.engine.playtestProfile(ctx.project);
      const seed = req.seed ?? profile.defaultSeed;
      const sceneId = req.sceneId ?? profile.defaultSceneId;
      const ips = detectLanIpv4Addresses();
      const hostIp = ips[0]!;
      const allUrls = ips.map(
        (ip) => `http://${ip}:${server.port}/s/${sessionToken}/?seed=${seed}&scene=${encodeURIComponent(sceneId)}`,
      );
      const url = allUrls[0]!;
      const qrSvg = renderSVG(url, { ecc: "M", border: 2 });
      const ttlMs = 30 * 60_000;
      const expiresAt = new Date(Date.now() + ttlMs).toISOString();

      const info: LanPreviewSessionInfo = {
        active: true,
        url,
        allUrls,
        hostIp,
        port: server.port,
        revision: targetRevNum,
        artifactDigestLabel: artifact.artifactDigestLabel,
        seed,
        sceneId,
        qrSvg,
        expiresAt,
      };
      const expiryTimer = setTimeout(() => {
        if (this.activeLanPreview?.server === server) {
          void this.stopLanPreview().catch(() => {});
        }
      }, ttlMs);
      expiryTimer.unref?.();
      this.activeLanPreview = {
        server,
        info,
        projectSessionId: ctx.projectSessionId,
        artifactDigestHex: artifact.artifactDigestHex,
        expiryTimer,
      };
      return { ...info, allUrls: [...info.allUrls] };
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
    await prev.server.close().catch(() => {});
  }

  getLanPreviewStatus(): LanPreviewSessionInfo | null {
    if (!this.activeLanPreview) return null;
    return {
      ...this.activeLanPreview.info,
      allUrls: [...this.activeLanPreview.info.allUrls],
    };
  }

  async resetChatSession(rawReq: ResetChatSessionRequest): Promise<{ ok: true }> {
    const req = ResetChatSessionRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (this.activeTurnCtx || this.pendingWrites.size > 0 || this.pruningCache || this.bootstrapPromise) {
      throw new Error("Cannot reset chat session while a turn or maintenance operation is running");
    }
    if (this.refreshBusyFlag(ctx)) {
      throw new Error(
        `Project "${ctx.project.projectId}" is currently locked by another running Press Make process`,
      );
    }

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId)!;
    const empty = makeInitialEmptySessionSnapshot();
    ctx.ledger.updateSessionSnapshot(
      ctx.project.projectId,
      sync.previewRev ?? 0,
      empty,
      {
        expectedCasVersion: sync.casVersion,
        reset: true,
        items: [{
          id: randomUUID(), role: "reset", text: "已开启新对话，当前游戏版本已保留",
          adapterKind: empty.adapterKind, timestamp: empty.savedAt,
        }],
      },
    );
    for (const [planId, pending] of this.pendingPlans) {
      if (pending.projectId === ctx.project.projectId) this.pendingPlans.delete(planId);
    }
    return { ok: true };
  }

  async compactChatSession(rawReq: CompactChatSessionRequest): Promise<CompactChatSessionResult> {
    const req = CompactChatSessionRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (this.activeTurnCtx || this.pendingWrites.size > 0 || this.pruningCache || this.bootstrapPromise) {
      throw new Error("Cannot compact chat session while a turn or maintenance operation is running");
    }
    if (this.refreshBusyFlag(ctx)) {
      throw new Error(
        `Project "${ctx.project.projectId}" is currently locked by another running Press Make process`,
      );
    }

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId)!;
    const targetRev = sync.previewRev ?? 0;
    const currentSnap =
      targetRev > 0
        ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, targetRev)
        : sync.baselineSessionSnapshot;

    if (!currentSnap) {
      return {
        ok: true,
        adapterKind: "none",
        beforeEntries: 0,
        afterEntries: 0,
        summary: "当前暂无可压缩的历史对话上下文。",
        estimatedTokensBefore: 0,
        estimatedTokensAfter: 0,
      };
    }

    const { nextSnapshot, result } = currentSnap.adapterKind === "pi-sdk"
      ? compactPiSessionSnapshot(currentSnap, req.customInstructions)
      : currentSnap.adapterKind === "mock"
        ? compactMockSessionSnapshot(currentSnap, req.customInstructions)
        : compactExternalCliSnapshot(currentSnap, targetRev, req.customInstructions);
    if (!nextSnapshot) return result;
    if (result.afterEntries >= result.beforeEntries) {
      return {
        ...result,
        afterEntries: result.beforeEntries,
        ...(result.estimatedTokensBefore !== undefined ? { estimatedTokensAfter: result.estimatedTokensBefore } : {}),
        summary: "当前对话上下文已经很精简，无需压缩。",
      };
    }
    ctx.ledger.updateSessionSnapshot(ctx.project.projectId, targetRev, nextSnapshot, {
      expectedCasVersion: sync.casVersion,
      items: [{
        id: randomUUID(), role: "compaction", text: result.summary,
        timestamp: nextSnapshot.savedAt, adapterKind: nextSnapshot.adapterKind,
      }],
    });
    return result;
  }

  async getChatHistory(
    rawReq: GetChatHistoryRequest,
  ): Promise<{
    items: ChatHistoryItem[];
    adapterKind: string;
    revision: number;
    interruptedTurn?: {
      attemptId: string;
      kind: "create" | "edit";
      status: "cancelled" | "failed" | "rejected";
      baseRevision: number;
      prompt: string;
      errorCode?: string;
      errorMessage?: string;
      startedAt: string;
      finishedAt?: string;
    };
  }> {
    const req = GetChatHistoryRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

    const projectId = ctx.project.projectId;
    const targetRev = req.revision ?? (ctx.ledger.getProject(projectId)?.pointers.previewRev ?? 0);
    const interruptedTurn = req.revision === undefined ? (ctx.ledger.getLatestInterruptedTurn(projectId) ?? undefined) : undefined;
    const visible = ctx.ledger.getVisibleChat(projectId, req.revision);
    if (visible) {
      return {
        items: visible,
        adapterKind: visible.at(-1)?.adapterKind ?? "none",
        revision: targetRev,
        ...(interruptedTurn ? { interruptedTurn } : {}),
      };
    }
    const snap =
      targetRev > 0
        ? ctx.ledger.getSessionSnapshot(projectId, targetRev)
        : ctx.ledger.getProjectSyncState(projectId)?.baselineSessionSnapshot;
    const items = extractChatHistoryFromSnapshot(snap);
    return {
      items,
      adapterKind: snap?.adapterKind ?? "none",
      revision: targetRev,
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

  async importAndAdoptLocalAsset(
    rawReq: ImportLocalAssetRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult> {
    const req = ImportLocalAssetRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before adopting asset: ${ctx.repairReason ?? "unknown"}`);
    }
    if (/\.glb$/i.test(req.sourceFilePath)) {
      return this.importLocalModelForSlot(req, req.turnToken ?? turnOpts?.turnToken);
    }
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) throw new Error("Project missing from ledger");

    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const { signal } = abortController;
      const absSrc = path.resolve(req.sourceFilePath);
      const st = await stat(absSrc);
      signal.throwIfAborted();
      if (!st.isFile()) {
        throw new Error(`Selected asset path is not a regular file: ${absSrc}`);
      }
      if (st.size <= 0 || st.size > MAX_LOCAL_IMPORT_BYTES) {
        throw new Error(
          `Selected asset file size (${st.size}B) exceeds allowed limit (1B..${MAX_LOCAL_IMPORT_BYTES}B)`,
        );
      }
      const bytes = await readFile(absSrc, { signal });
      signal.throwIfAborted();
      this.assertNotClosing(ctx);
      const candidate = await importLocalCandidateAsset({
        projectId: ctx.project.projectId,
        slotId: req.slotId,
        bytes,
        ledger: ctx.ledger,
        store: ctx.store,
      });
      signal.throwIfAborted();

      return this.runOrchestratedTurn({
        ctx,
        kind: "adopt_asset",
        turnToken,
        abortController,
        command: {
          commandId: `studio-adopt-${randomUUID().slice(0, 8)}`,
          projectId: ctx.project.projectId,
          expectedRevision: req.expectedRevision,
          expectedCasVersion: req.expectedCasVersion,
          workerEpoch: proj.pointers.workerEpoch,
          kind: "adopt_asset",
          adoptAsset: {
            slotId: req.slotId,
            candidateId: candidate.candidateId,
          },
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        },
      });
    });
  }

  private async importLocalModelForSlot(req: ImportLocalAssetRequest, turnToken?: string): Promise<TurnExecutionResult> {
    return this.runVerifiedAssetWrite<{ targetPath: string; sha256: string }>({
      ...req, projectSessionId: req.projectSessionId ?? this.requireProject().projectSessionId,
      turnToken: turnToken ?? `local-model-${randomUUID()}`,
    }, `替换 3D 模型槽位 ${req.slotId}`,
      async (workspaceDir, signal) => {
        const ops = createRestrictedWorkspaceOps(workspaceDir);
        const manifestPath = "src/assets.manifest.json";
        const manifest = AssetsManifestSchema.parse(JSON.parse(await ops.readText(manifestPath)));
        const slot = manifest.slots.find(s => s.slotId === req.slotId && s.kind === "model3d");
        if (!slot || !/^assets\/.+\.glb$/i.test(slot.adoptedPath)) {
          throw new Error("请选择已经接入当前游戏的 GLB 模型槽位");
        }
        const targetPath = slot.adoptedPath;
        if (manifest.slots.filter(s => s.adoptedPath.toLowerCase() === targetPath.toLowerCase()).length !== 1) {
          throw new Error("此模型文件被多个素材槽位共用，不能从单个槽位替换");
        }
        const maxFileBytes = MAX_LOCAL_IMPORT_BYTES;
        const bytes = await readRegularFileBounded(path.resolve(req.sourceFilePath), maxFileBytes, signal);
        signal.throwIfAborted();
        const old = await ops.readBytes(targetPath, { maxFileBytes, signal });
        if (sha256Hex(old) !== slot.adoptedHash) throw new Error("原模型与槽位记录不一致，请先同步模型文件和素材清单");
        assertModelSlotFit(inspectGlbBuffer(old, { maxFileBytes, signal }), inspectGlbBuffer(bytes, { maxFileBytes, signal }));
        const sha256 = sha256Hex(bytes);
        const license = "Unspecified; user-supplied model";
        await ops.writeBytes(targetPath, bytes, { maxFileBytes, signal });
        const slots = manifest.slots.map(s => s.slotId === req.slotId
          ? { ...s, adoptedHash: sha256, provenance: { source: "user-upload" as const, license } } : s);
        await ops.writeText(manifestPath, `${JSON.stringify({ ...manifest, slots }, null, 2)}\n`);
        let credits: string | null = null;
        try { credits = await ops.readText("CREDITS.md"); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
        await ops.writeBytes("CREDITS.md", Buffer.from(upsertCreditsMarkdown(credits, {
          targetPath, sourceId: `local-model:${sha256.slice(0, 12)}`, attribution: { license },
        })), { maxFileBytes: MAX_MANUAL_EDIT_BYTES, signal });
        return { targetPath, sha256 };
      }, ({ targetPath, sha256 }, artifact) => {
        if (artifact.manifest.files.find(f => f.path === targetPath)?.sha256Hex !== sha256) {
          throw new Error(`构建结果没有包含新模型 ${targetPath}，原版本不变`);
        }
      });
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
      const pending = [...this.pendingWrites].find((write) =>
        write.ctx === this.activeProject &&
        (req?.turnToken === undefined || write.turnToken === req.turnToken),
      );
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

  async getRevisionEvidence(rawReq: GetRevisionEvidenceRequest): Promise<{
    revision: RevisionRecord;
    evidence: PlaytestEvidence;
    resolvedFramePaths: string[];
    auditedActionFrames: { path: string; sha256Hex: string; tick: number }[];
  }> {
    const req = GetRevisionEvidenceRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
    if (!rev) {
      throw new Error(`Revision v${req.revision} not found`);
    }
    const evidence = ctx.ledger.getEvidence(rev.evidenceId);
    if (!evidence) {
      throw new Error(`Evidence "${rev.evidenceId}" missing for revision v${req.revision}`);
    }

    await assertNoSymlinkPath(ctx.store.evidenceDir, { leaf: "directory" });
    const evidenceRoot = await realpath(ctx.store.evidenceDir);
    const isInsideEvidenceRoot = (candidate: string): boolean => {
      const rel = path.relative(evidenceRoot, candidate);
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    };

    const verifyNoSymlinksUnderEvidenceRoot = async (candidate: string): Promise<string> => {
      await assertNoSymlinkPath(candidate, { allowMissing: true, leaf: "file" });
      let real: string;
      try {
        real = await realpath(candidate);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        // A legacy evidence record can outlive its frame files.
        return candidate;
      }
      if (!isInsideEvidenceRoot(real)) {
        throw new Error(`Evidence frame canonical path escapes evidence directory: "${candidate}"`);
      }
      return real;
    };

    const resolveFrame = async (p: string) => {
      const normalizedInput = p.replace(/\\/g, "/");
      let chosen: string | null = null;
      // Use shared path extraction convention consistent with `LocalLedger.collectCasRetentionRefs`!
      const sharedTop = extractEvidenceRetentionTopDir(p);
      // 1) Relative path (new portable format relative to `.pressmake/cas` or `evidenceDir`)
      if (!path.isAbsolute(p) && !/^[a-zA-Z]:[\\/]/.test(p) && !normalizedInput.startsWith("/")) {
        const fromStore = path.resolve(ctx.store.storeRoot, normalizedInput);
        if (isInsideEvidenceRoot(fromStore)) {
          chosen = fromStore;
        } else {
          const fromEvidence = path.resolve(evidenceRoot, normalizedInput);
          if (isInsideEvidenceRoot(fromEvidence)) {
            chosen = fromEvidence;
          }
        }
      } else {
        // 2) Legacy Stage 1 absolute path (either in-place or from a moved project directory)
        const directAbs = path.resolve(p);
        if (isInsideEvidenceRoot(directAbs)) {
          chosen = directAbs;
        } else if (sharedTop) {
          const legacyMarker = /\/\.pressmake\/cas\/evidence\/(.+)$/i.exec(normalizedInput);
          if (legacyMarker?.[1]) {
            const rerooted = path.resolve(evidenceRoot, legacyMarker[1]);
            if (isInsideEvidenceRoot(rerooted)) {
              chosen = rerooted;
            }
          }
        }
      }
      if (!chosen) {
        throw new Error(`Evidence frame path escapes project evidence directory: "${p}"`);
      }
      return verifyNoSymlinksUnderEvidenceRoot(chosen);
    };
    const resolvedFramePaths: string[] = [];
    for (const p of evidence.contactSheetPaths) resolvedFramePaths.push(await resolveFrame(p));
    const auditedActionFrames: { path: string; sha256Hex: string; tick: number }[] = [];
    const assessment = evidence.visualAssessment;
    if (assessment?.artifactDigestHex === rev.artifactDigestHex &&
        assessment.artifactDigestHex === evidence.artifactDigestHex) {
      for (const sample of assessment.viewportEvidence ?? []) {
        const action = sample.action;
        const audit = sample.sceneAudit;
        const proof = audit?.actionFrame;
        if (!action || !audit?.probeDetected || audit.viewportId !== sample.viewportId ||
            action.sha256Hex !== proof?.sha256Hex || action.tick !== proof?.tick ||
            path.basename(action.path) !== `quality-${sample.viewportId}-action.png`) continue;
        try {
          const file = await resolveFrame(action.path);
          if (!auditedActionFrames.some(frame => frame.path === file)) {
            auditedActionFrames.push({ path: file, sha256Hex: action.sha256Hex, tick: action.tick });
          }
        } catch {
          // A missing or invalid optional audit reference must not hide ordinary playtest evidence.
        }
      }
    }

    this.assertNotClosing(ctx);
    return { revision: rev, evidence, resolvedFramePaths, auditedActionFrames };
  }

  async getRevisionSummary(rawReq: GetRevisionSummaryRequest): Promise<RevisionDiffSummary> {
    const req = GetRevisionSummaryRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
    if (!rev) {
      throw new Error(`Revision v${req.revision} not found`);
    }
    let prevRev: RevisionRecord | null;
    if (req.compareToRevision !== undefined) {
      prevRev = ctx.ledger.getRevision(ctx.project.projectId, req.compareToRevision);
      if (!prevRev) {
        throw new Error(`Comparison revision v${req.compareToRevision} not found`);
      }
    } else {
      prevRev =
        rev.parentRevision !== null
          ? ctx.ledger.getRevision(ctx.project.projectId, rev.parentRevision)
          : req.revision > 1
            ? ctx.ledger.getRevision(ctx.project.projectId, req.revision - 1)
            : null;
    }

    const readConfigAndAssets = async (source: VerifiedSourceSnapshot, revLabel: string) => {
      const maxMetadataBytes = 4 * 1024 * 1024;
      const [rawCfg, rawAssets] = await Promise.all([
        source.readFile("src/config.json", maxMetadataBytes),
        source.readFile("src/assets.manifest.json", maxMetadataBytes),
      ]);
      if (rawCfg === null) {
        throw new Error(`CAS source snapshot for ${revLabel} is missing src/config.json`);
      }
      const parsedCfg = JSON.parse(rawCfg.toString("utf8")) as { values?: Record<string, number | boolean> };
      if (!parsedCfg?.values || typeof parsedCfg.values !== "object" || Array.isArray(parsedCfg.values)) {
        throw new Error(`Invalid src/config.json in CAS snapshot for ${revLabel}`);
      }
      const configValues: Record<string, number | boolean> = parsedCfg.values;

      if (rawAssets === null) {
        throw new Error(`CAS source snapshot for ${revLabel} is missing src/assets.manifest.json`);
      }
      const parsedAssets = JSON.parse(rawAssets.toString("utf8")) as {
        slots?: Array<{
          slotId: string;
          label: string;
          adoptedPath: string;
          adoptedHash: string;
          provenance?: { source?: string };
        }>;
      };
      if (!Array.isArray(parsedAssets?.slots)) {
        throw new Error(`Invalid src/assets.manifest.json in CAS snapshot for ${revLabel}`);
      }
      const assetSlots: RevisionDiffSummary["assetSlots"] = parsedAssets.slots.map((s) => ({
        slotId: s.slotId,
        label: s.label,
        adoptedPath: s.adoptedPath,
        adoptedHash: s.adoptedHash,
        source: s.provenance?.source ?? "procedural",
      }));
      return { configValues, assetSlots };
    };

    const currentSource = ctx.store.openSourceSnapshot(rev.sourceRev);
    const previousSource = prevRev?.sourceRev === rev.sourceRev ? currentSource :
      prevRev ? ctx.store.openSourceSnapshot(prevRev.sourceRev) : null;
    const [target, base] = await Promise.all([currentSource, previousSource]);
    const [current, previous, fileDiff] = await Promise.all([
      readConfigAndAssets(target, `v${rev.revision}`),
      base && prevRev ? readConfigAndAssets(base, `v${prevRev.revision}`) : null,
      req.includeFileDiff !== false ? diffSourceSnapshots(base, target) : null,
    ]);
    this.assertNotClosing(ctx);
    return {
      revision: rev,
      previousRevision: prevRev ?? null,
      configValues: current.configValues,
      previousConfigValues: previous ? previous.configValues : null,
      assetSlots: current.assetSlots,
      previousAssetSlots: previous ? previous.assetSlots : null,
      ...(fileDiff ? { fileDiff } : {}),
    };
  }

  async exportRevisionZip(
    rawReq: ExportRevisionZipRequest,
    authorizedRoot?: string,
  ): Promise<ExportArtifactZipResult> {
    const req = ExportRevisionZipRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
    if (!rev) {
      throw new Error(`Revision v${req.revision} not found`);
    }
    // Track in `pendingWrites` so `closeProject()` ALWAYS waits for export & lease release before closing SQLite!
    return this.trackMaintenanceOp(ctx, async (ac) => {
      const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      try {
        const artifact = await this.loadVerifiedBuiltArtifact(ctx, rev, {
          alreadyHoldingMaintenanceLease: true,
          signal: ac.signal,
        });
        this.assertNotClosing(ctx);
        return await exportSealedArtifactToZip(artifact, req.outZipPath, {
          ...(authorizedRoot ? { authorizedRoot } : {}),
          ...(this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : {}),
          signal: ac.signal,
        });
      } finally {
        this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
      }
    });
  }

  async exportSingleFileHtml(
    rawReq: ExportSingleFileHtmlRequest,
    authorizedRoot?: string,
  ): Promise<ExportSingleFileHtmlResult> {
    const req = ExportSingleFileHtmlRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
    if (!rev) {
      throw new Error(`Revision v${req.revision} not found`);
    }
    return this.trackMaintenanceOp(ctx, async (ac) => {
      const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      try {
        const artifact = await this.loadVerifiedBuiltArtifact(ctx, rev, {
          alreadyHoldingMaintenanceLease: true,
          signal: ac.signal,
        });
        this.assertNotClosing(ctx);
        return await exportSealedArtifactToSingleHtml(artifact, req.outHtmlPath, {
          ...(authorizedRoot ? { authorizedRoot } : {}),
          ...(this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : {}),
          ...(req.playableAdMode ? { playableAdMode: req.playableAdMode } : {}),
          ...(req.ctaUrl !== undefined ? { ctaUrl: req.ctaUrl } : {}),
          signal: ac.signal,
        });
      } finally {
        this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
      }
    });
  }

  private stripMatchingAuthorizedExportRoot<T>(rawReq: T, authorizedRoot?: string): unknown {
    if (rawReq && typeof rawReq === "object" && !Array.isArray(rawReq)) {
      const rec = rawReq as Record<string, unknown>;
      if (Object.hasOwn(rec, "authorizedExportRoot") && rec.authorizedExportRoot === authorizedRoot) {
        const { authorizedExportRoot: _omit, ...rest } = rec;
        return rest;
      }
    }
    return rawReq;
  }

  async exportTargetPackage(
    rawReq: ExportTargetPackageRequest,
    authorizedRoot?: string,
  ): Promise<ExportTargetPackageResult> {
    const req = ExportTargetPackageRequestSchema.parse(
      this.stripMatchingAuthorizedExportRoot(rawReq, authorizedRoot),
    );
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
    if (!rev) {
      throw new Error(`Revision v${req.revision} not found`);
    }
    return this.trackMaintenanceOp(ctx, async (ac) => {
      const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      try {
        const artifact = await this.loadVerifiedBuiltArtifact(ctx, rev, {
          alreadyHoldingMaintenanceLease: true,
          signal: ac.signal,
        });
        this.assertNotClosing(ctx);
        const verified = await verifyBuiltArtifactOnDisk(artifact);
        const entries = new Map<string, Buffer>();
        const MAX_TARGET_EXPORT_RAW_BYTES = 512 * 1024 * 1024;
        let totalRaw = 0;
        for (const file of verified.canonicalManifest.files) {
          ac.signal.throwIfAborted();
          totalRaw += file.bytes;
          if (totalRaw > MAX_TARGET_EXPORT_RAW_BYTES) {
            throw new Error("Sealed artifact exceeds 512 MiB target export limit");
          }
          const absPath = path.join(verified.canonicalOutDir, file.path);
          await assertNoSymlinkPath(absPath, { leaf: "file" });
          const data = await readFile(absPath);
          if (data.byteLength !== file.bytes || sha256Hex(data) !== file.sha256Hex) {
            throw new Error(`Artifact byte verification failed while packaging ${file.path}`);
          }
          entries.set(file.path, data);
        }
        const built = await buildExportTargetPackage({
          targetId: req.targetId,
          entries,
          engineId: ctx.project.engineId,
          title: req.title?.trim() || ctx.project.name,
          ...(req.ctaUrl !== undefined ? { ctaUrl: req.ctaUrl } : {}),
          ...(req.orientation !== undefined ? { orientation: req.orientation } : {}),
          ...(req.languages !== undefined ? { languages: req.languages } : {}),
          ...(req.appId !== undefined ? { appId: req.appId } : {}),
          ...(req.portHint !== undefined ? { portHint: req.portHint } : {}),
          outPath: req.outPath,
          destinationOptions: {
            ...(authorizedRoot ? { authorizedRoot } : {}),
            ...(this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : {}),
            signal: ac.signal,
          },
        });
        return {
          targetId: built.targetId,
          format: built.format,
          outPath: built.outPath ?? req.outPath,
          bytes: built.bytes,
          gzipBytes: built.gzipBytes,
          sha256Hex: built.sha256Hex,
          files: built.files,
          checks: built.checks,
          compliant: built.compliant,
        };
      } finally {
        this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
      }
    });
  }

  async checkGodotDesktopTemplates(
    rawReq: CheckGodotDesktopTemplatesRequest,
    executablePin: GodotExecutablePin | null = null,
  ): Promise<GodotDesktopTemplateCheck> {
    const req = CheckGodotDesktopTemplatesRequestSchema.parse(rawReq);
    return checkGodotDesktopTemplates({
      platform: req.platform,
      ...(req.arch ? { arch: req.arch } : {}),
      executablePin,
    });
  }

  async exportGodotDesktop(
    rawReq: ExportGodotDesktopRequest,
    authorizedRoot?: string,
    executablePin: GodotExecutablePin | null = null,
  ): Promise<ExportGodotDesktopRpcResult> {
    const req = ExportGodotDesktopRequestSchema.parse(
      this.stripMatchingAuthorizedExportRoot(rawReq, authorizedRoot),
    );
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.project.engineId !== "godot-4") {
      throw new Error(
        `Godot desktop export is only supported for godot-4 projects (current engine: ${ctx.project.engineId})`,
      );
    }
    const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
    if (!rev) {
      throw new Error(`Revision v${req.revision} not found`);
    }

    const assertInsideRoot = (root: string, target: string): void => {
      const rel = path.relative(root, target);
      if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error("Export path must stay inside the authorized export directory");
      }
    };

    const collectRegularFiles = async (
      rootDir: string,
      signal: AbortSignal,
    ): Promise<ZipFileInput[]> => {
      const collected: ZipFileInput[] = [];
      const walk = async (curDir: string, relPrefix: string): Promise<void> => {
        signal.throwIfAborted();
        const entries = await readdir(curDir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          signal.throwIfAborted();
          const fullPath = path.join(curDir, entry.name);
          const st = await lstat(fullPath);
          if (st.isSymbolicLink()) {
            throw new Error(`Godot desktop export produced disallowed symlink: ${entry.name}`);
          }
          const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (st.isDirectory()) {
            await walk(fullPath, relPosix);
          } else if (st.isFile()) {
            assertSafeRelativePosixPath(relPosix);
            collected.push({
              path: relPosix,
              data: await readFile(fullPath),
              ...(st.mode & 0o111 ? { mode: 0o100644 | (st.mode & 0o111) } : {}),
            });
          }
        }
      };
      await walk(rootDir, "");
      return collected;
    };

    return this.trackMaintenanceOp(ctx, async (ac) => {
      const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      let stagingCleanup: (() => Promise<void>) | null = null;
      let tempExportParent: string | null = null;
      try {
        await ctx.store.verifySealedSource(rev.sourceRev);
        const isZipOutput = req.outPath.trim().toLowerCase().endsWith(".zip");
        const driveOpts = this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : undefined;
        const requestedOut = await assertLocalNonNetworkRootAsync(req.outPath, driveOpts);
        const resolvedAuthRoot = authorizedRoot ? path.resolve(authorizedRoot) : null;
        if (resolvedAuthRoot) {
          assertInsideRoot(resolvedAuthRoot, requestedOut);
        }
        await assertNoSymlinkPath(requestedOut, {
          leaf: isZipOutput ? "file" : "directory",
          allowMissing: true,
        });
        if (resolvedAuthRoot && !isZipOutput) {
          const parentDir = path.dirname(requestedOut);
          await mkdir(parentDir, { recursive: true });
          const canonicalParent = await realpath(parentDir);
          const canonicalDest = path.join(canonicalParent, path.basename(requestedOut));
          const canonicalRoot = await realpath(resolvedAuthRoot);
          assertInsideRoot(canonicalRoot, canonicalDest);
        }

        const staging = await ctx.store.createIsolatedStagingFromSourceRev(
          rev.sourceRev,
          this.externalStagingBaseDir ? { externalBaseDir: this.externalStagingBaseDir } : undefined,
        );
        stagingCleanup = staging.cleanup;
        this.assertNotClosing(ctx);

        let targetOutDir = requestedOut;
        if (isZipOutput) {
          tempExportParent = await mkdtemp(path.join(os.tmpdir(), "pm-godot-zip-out-"));
          targetOutDir = path.join(tempExportParent, "export");
        }

        const res = await exportGodotDesktop({
          sourceDir: staging.stagingWorkspace,
          outDir: targetOutDir,
          platform: req.platform,
          appName: req.appName ?? ctx.project.name,
          ...(req.arch ? { arch: req.arch } : {}),
          ...(req.bundleIdentifier ? { bundleIdentifier: req.bundleIdentifier } : {}),
          executablePin,
          expectedSourceRev: rev.sourceRev,
          signal: ac.signal,
        });

        this.assertNotClosing(ctx);
        if (isZipOutput) {
          const producedFiles = await collectRegularFiles(res.outDir, ac.signal);
          const linuxEntry = res.platform === "Linux" ? producedFiles.find((file) => file.path === res.entryFile) : undefined;
          if (linuxEntry && !linuxEntry.mode) linuxEntry.mode = 0o100755;
          let finalBuf: Buffer;
          if (
            producedFiles.length === 1 &&
            producedFiles[0]!.path === res.entryFile &&
            res.entryFile.toLowerCase().endsWith(".zip")
          ) {
            finalBuf = producedFiles[0]!.data;
          } else {
            finalBuf = buildDeterministicZip(producedFiles);
          }
          const writtenPath = await writeAtomicExportFile(req.outPath, finalBuf, {
            ...(authorizedRoot ? { authorizedRoot } : {}),
            ...(this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : {}),
            signal: ac.signal,
          });
          return {
            platform: res.platform,
            arch: res.arch,
            outPath: writtenPath,
            entryFile: res.entryFile,
            bytes: finalBuf.byteLength,
            sha256Hex: sha256Hex(finalBuf),
            durationMs: res.durationMs,
            builtFromSourceRev: res.builtFromSourceRev,
            godotVersion: res.godotVersion,
          };
        }

        return {
          platform: res.platform,
          arch: res.arch,
          outPath: res.artifactPath,
          outDir: res.outDir,
          entryFile: res.entryFile,
          bytes: res.artifactBytes,
          sha256Hex: res.sha256,
          durationMs: res.durationMs,
          builtFromSourceRev: res.builtFromSourceRev,
          godotVersion: res.godotVersion,
        };
      } finally {
        if (tempExportParent) await rm(tempExportParent, { recursive: true, force: true }).catch(() => {});
        if (stagingCleanup) await stagingCleanup().catch(() => {});
        this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
      }
    });
  }

  async readSealedArtifactEntries(
    rawReq: ReadSealedArtifactEntriesRequest,
  ): Promise<ReadSealedArtifactEntriesResult> {
    const req = ReadSealedArtifactEntriesRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
    if (!rev) {
      throw new Error(`Revision v${req.revision} not found`);
    }
    return this.trackMaintenanceOp(ctx, async (ac) => {
      const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      try {
        await this.loadVerifiedBuiltArtifact(ctx, rev, {
          alreadyHoldingMaintenanceLease: true,
          signal: ac.signal,
        });
        const verified = await ctx.store.verifySealedArtifact(rev.artifactDigestHex);
        if (verified.manifest.files.length > MAX_SEALED_ARTIFACT_ENTRY_FILES) {
          throw new Error(
            `Sealed artifact file count (${verified.manifest.files.length}) exceeds limit (${MAX_SEALED_ARTIFACT_ENTRY_FILES})`,
          );
        }
        if (verified.manifest.totalBytes > MAX_SEALED_ARTIFACT_ENTRY_TOTAL_BYTES) {
          throw new Error(
            `Sealed artifact total size (${verified.manifest.totalBytes} bytes) exceeds limit (${MAX_SEALED_ARTIFACT_ENTRY_TOTAL_BYTES} bytes)`,
          );
        }
        const files: SealedArtifactEntryPayload[] = [];
        let totalBytes = 0;
        for (const file of verified.manifest.files) {
          ac.signal.throwIfAborted();
          const relPath = assertSafeRelativePosixPath(file.path);
          const absPath = path.join(verified.filesDir, relPath);
          await assertNoSymlinkPath(absPath, { leaf: "file" });
          const data = await readFile(absPath);
          totalBytes += data.byteLength;
          if (totalBytes > MAX_SEALED_ARTIFACT_ENTRY_TOTAL_BYTES) {
            throw new Error(
              `Sealed artifact bytes read exceeded limit (${MAX_SEALED_ARTIFACT_ENTRY_TOTAL_BYTES} bytes)`,
            );
          }
          if (data.byteLength !== file.bytes || sha256Hex(data) !== file.sha256Hex) {
            throw new Error(`Artifact byte verification failed while reading ${relPath}`);
          }
          files.push({ relPath, bytesBase64: data.toString("base64") });
        }
        this.assertNotClosing(ctx);
        return {
          revision: rev.revision,
          engineId: ctx.project.engineId,
          projectName: ctx.project.name,
          sourceRev: rev.sourceRev,
          entry: verified.manifest.entry,
          artifactDigestHex: rev.artifactDigestHex,
          artifactDigestLabel: rev.artifactDigestLabel,
          totalBytes,
          files,
        };
      } finally {
        this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
      }
    });
  }

  async markRevisionPublished(
    rawReq: MarkRevisionPublishedRequest,
  ): Promise<StudioProjectSnapshot> {
    const req = MarkRevisionPublishedRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
    if (!rev) {
      throw new Error(`Revision v${req.revision} not found`);
    }
    if (req.expectedDigestHex && rev.artifactDigestHex.toLowerCase() !== req.expectedDigestHex.toLowerCase()) {
      throw new Error(
        `Revision v${req.revision} digest mismatch: expected ${req.expectedDigestHex}, actual ${rev.artifactDigestHex}`,
      );
    }
    return this.trackMaintenanceOp(ctx, async (ac) => {
      const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      try {
        ac.signal.throwIfAborted();
        await ctx.store.verifySealedArtifact(rev.artifactDigestHex);
        this.assertNotClosing(ctx);
        const meta = await readWorkspaceMetadataFiles(ctx.canonicalWorkspaceDir);
        this.assertNotClosing(ctx);
        ctx.ledger.publishVerifiedRevision(ctx.project.projectId, req.revision);
        const committed = this.buildProjectSnapshot(ctx, meta);
        return {
          ...committed,
          syncState: { ...committed.syncState, activeAttemptId: null, activeOwnerPid: null },
        };
      } finally {
        this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
      }
    });
  }

  async listInstalledPlugins(
    rawReq?: ListInstalledPluginsRequest,
  ): Promise<DiscoverPluginManifestsResult> {
    const req = ListInstalledPluginsRequestSchema.parse(rawReq);
    const roots: string[] = [];
    const seenRoots = new Set<string>();
    const addRoot = (dir: string): void => {
      const resolved = path.resolve(dir);
      if (!seenRoots.has(resolved)) {
        seenRoots.add(resolved);
        roots.push(resolved);
      }
    };
    const ctx = this.activeProject;
    if (ctx && !this.closingProjects.has(ctx)) {
      if (req?.projectId !== undefined || req?.projectSessionId !== undefined) {
        this.assertMatchingProjectId(
          ctx,
          req.projectId ?? ctx.project.projectId,
          req.projectSessionId,
        );
      }
      addRoot(path.join(ctx.canonicalWorkspaceDir, META_DIR_NAME, "plugins"));
    }
    for (const root of req?.userPluginRoots ?? []) {
      addRoot(root);
    }
    return discoverPluginManifests(roots);
  }

  /**
   * M4.2: Export a clean, standalone engine source ZIP directly from an immutable verified CAS snapshot
   * (zero `.pressmake/` metadata, zero symlinks, deterministic POSIX paths & timestamps).
   */
  async exportSourceZip(rawReq: ExportSourceZipRequest): Promise<ExportSourceZipResult> {
    const req = ExportSourceZipRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

    return this.trackMaintenanceOp(ctx, async (ac) => {
      const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
      let stagingCleanup: (() => Promise<void>) | null = null;
      try {
        let targetRevNum: number | null = null;
        let sourceRev: string;
        if (req.revision !== undefined && req.revision > 0) {
          const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
          if (!rev) throw new Error(`Revision v${req.revision} not found`);
          targetRevNum = rev.revision;
          sourceRev = rev.sourceRev;
        } else {
          const resolved = this.resolveCurrentSourceRev(ctx);
          if ((req.revision === 0 && resolved.revision !== 0) ||
              (req.expectedCasVersion !== undefined &&
                ctx.ledger.getProjectSyncState(ctx.project.projectId)?.casVersion !== req.expectedCasVersion)) {
            throw new LedgerConflictError("Project baseline changed before exporting source ZIP. Select the export target again.");
          }
          targetRevNum = resolved.revision > 0 ? resolved.revision : null;
          sourceRev = resolved.sourceRev;
        }
        ac.signal.throwIfAborted();
        const manifest = await ctx.store.verifySealedSource(sourceRev);
        const totalBytes = manifest.files.reduce((acc, f) => acc + f.bytes, 0);
        if (totalBytes > MAX_SOURCE_ZIP_TOTAL_BYTES) {
          throw new Error(
            `Source snapshot size (${(totalBytes / (1024 * 1024)).toFixed(1)} MiB) exceeds clean ZIP export limit (256 MiB)`,
          );
        }

        const staging = await ctx.store.createIsolatedStagingFromSourceRev(
          sourceRev,
          this.externalStagingBaseDir ? { externalBaseDir: this.externalStagingBaseDir } : undefined,
        );
        stagingCleanup = staging.cleanup;
        const zipEntries: Array<{ path: string; data: Buffer }> = [];
        const stagedFiles = createRestrictedWorkspaceOps(staging.stagingWorkspace);
        let archivedBytes = 0;
        for (const f of manifest.files) {
          const data = await stagedFiles.readBytes(f.path, {
            maxFileBytes: Math.min(f.bytes, MAX_SOURCE_ZIP_TOTAL_BYTES - archivedBytes),
            signal: ac.signal,
          });
          archivedBytes += data.byteLength;
          if (archivedBytes > MAX_SOURCE_ZIP_TOTAL_BYTES) {
            throw new Error("Source ZIP export exceeded 256 MiB while reading files");
          }
          if (data.byteLength !== f.bytes || sha256Hex(data) !== f.sha256Hex) {
            throw new Error(`Source file changed during ZIP export: ${f.path}`);
          }
          zipEntries.push({ path: f.path, data });
        }
        this.assertNotClosing(ctx);
        const zipBuf = buildDeterministicZip(zipEntries);
        const requestedOut = await assertLocalNonNetworkRootAsync(req.outZipPath,
          this.driveHelperPath ? { driveHelperPath: this.driveHelperPath } : undefined);
        await assertNoSymlinkPath(requestedOut, { leaf: "file", allowMissing: true });
        await mkdir(path.dirname(requestedOut), { recursive: true });
        const outDir = await realpath(path.dirname(requestedOut));
        const absOut = path.join(outDir, path.basename(requestedOut));
        await assertNoSymlinkPath(requestedOut, { leaf: "file", allowMissing: true });
        await assertNoSymlinkPath(outDir, { leaf: "directory" });
        const dirIdentity = await lstat(outDir, { bigint: true });
        const tmpOut = path.join(outDir, `.pm-srczip-${randomUUID()}.zip`);
        let createdTemp = false;
        try {
          ac.signal.throwIfAborted();
          const fh = await open(tmpOut, "wx");
          createdTemp = true;
          try {
            await fh.writeFile(zipBuf);
            await fh.sync();
          } finally {
            await fh.close();
          }
          await assertNoSymlinkPath(outDir, { leaf: "directory" });
          await assertNoSymlinkPath(absOut, { leaf: "file", allowMissing: true });
          const currentDir = await lstat(outDir, { bigint: true });
          if (!currentDir.isDirectory() || currentDir.dev !== dirIdentity.dev || currentDir.ino !== dirIdentity.ino) {
            throw new Error("Source ZIP output directory changed during export");
          }
          await renameWithWindowsRetry(tmpOut, absOut, ac.signal);
        } catch (err) {
          if (createdTemp) await rm(tmpOut, { force: true }).catch(() => {});
          throw err;
        }
        return {
          outZipPath: absOut,
          fileCount: zipEntries.length,
          zipBytes: zipBuf.byteLength,
          sourceRev,
          revision: targetRevNum,
        };
      } finally {
        if (stagingCleanup) await stagingCleanup().catch(() => {});
        this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
      }
    });
  }

  /**
   * M4.2: Duplicate an existing project cleanly from its latest verified CAS source snapshot.
   */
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

  /**
   * M4.1: Safely lists all tracked workspace files (excluding `.pressmake/`, `.git/`, caches, and symlinks).
   */
  async listWorkspaceFiles(rawReq: ListWorkspaceFilesRequest): Promise<WorkspaceFileEntry[]> {
    const req = ListWorkspaceFilesRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    await assertNoSymlinkPath(ctx.canonicalWorkspaceDir, { leaf: "directory" });
    const relPaths = await listTrackedSourceFiles(ctx.canonicalWorkspaceDir, undefined, {
      skipInvalidEntries: true,
      ignoreNestedNodeModules: true,
    });
    const entries: WorkspaceFileEntry[] = [];
    for (const rel of relPaths) {
      try {
        const full = await resolveWorkspacePath(ctx.canonicalWorkspaceDir, rel);
        const st = await lstat(full);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        const ext = path.posix.extname(rel).toLowerCase();
        const kind = classifyWorkspaceFileKind(rel);
        const editable = EDITABLE_TEXT_EXTS.has(ext) && st.size <= MAX_MANUAL_EDIT_BYTES;
        entries.push({ path: rel, bytes: st.size, kind, editable });
      } catch {
        // skip transient or unreadable entry
      }
    }
    return entries;
  }

  /**
   * M4.1: Safely reads a UTF-8 text source file inside the workspace (bounded <= 1 MiB, no symlinks, no NUL binary).
   */
  async readWorkspaceFile(rawReq: ReadWorkspaceFileRequest): Promise<WorkspaceFileContent> {
    const req = ReadWorkspaceFileRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const ops = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir);
    const buf = await ops.readBytes(req.relPath, { maxFileBytes: MAX_MANUAL_EDIT_BYTES });
    if (buf.includes(0)) {
      throw new Error(`File "${req.relPath}" appears to be binary and cannot be edited as text`);
    }
    let content: string;
    try {
      content = decodeUtf8(buf);
    } catch (err) {
      throw new Error(`File "${req.relPath}" is not valid UTF-8`, { cause: err });
    }
    return { path: req.relPath, content, bytes: buf.byteLength, sha256Hex: sha256Hex(buf) };
  }

  /**
   * M4.3: Safely inspects/previews an audio (.wav/.ogg/.mp3), image (.png/.jpg/.webp), or 3D (.glb) file in the workspace.
   */
  async readWorkspaceMediaAsset(rawReq: ReadWorkspaceMediaAssetRequest): Promise<WorkspaceMediaAssetPreview> {
    const req = ReadWorkspaceMediaAssetRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const rel = req.relPath;
    const ext = path.posix.extname(rel).toLowerCase();
    if (ext === ".glb") {
      const ops = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir);
      let buf: Buffer | null = null;
      try {
        buf = await ops.readBytes(rel, { maxFileBytes: MAX_GLB_PREVIEW_BYTES });
      } catch (err) {
        if (!(err instanceof Error) || !err.message.startsWith("File exceeds read limit (")) {
          throw err;
        }
      }
      if (buf !== null) {
        const glb = inspectGlbBuffer(buf);
        return {
          path: rel,
          kind: "model3d",
          bytes: buf.byteLength,
          mimeType: "model/gltf-binary",
          dataUrl: `data:model/gltf-binary;base64,${buf.toString("base64")}`,
          glb,
        };
      }
      const glb = await inspectGlbInWorkspace(ctx.canonicalWorkspaceDir, rel);
      return { path: rel, kind: "model3d", bytes: glb.fileBytes, glb };
    }

    const ops = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir);
    if (AUDIO_EXTS.has(ext)) {
      const buf = await ops.readBytes(rel, { maxFileBytes: MAX_AUDIO_PREVIEW_BYTES });
      const valid = ext === ".wav" ? hasWavChunks(buf) : ext === ".ogg" ? hasOggPage(buf) : hasMp3Header(buf);
      if (!valid) throw new Error(`Invalid ${ext.slice(1).toUpperCase()} audio header in "${rel}"`);
      const mimeType = ext === ".wav" ? "audio/wav" : ext === ".ogg" ? "audio/ogg" : "audio/mpeg";
      const durationSec = ext === ".wav" ? parseWavDurationSec(buf) : undefined;
      return {
        path: rel,
        kind: "audio",
        bytes: buf.byteLength,
        mimeType,
        ...(durationSec !== undefined ? { durationSec } : {}),
        dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`,
      };
    }

    if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp") {
      const buf = await ops.readBytes(rel, { maxFileBytes: MAX_IMAGE_PREVIEW_BYTES });
      const probed = probeImageBytes(buf);
      return {
        path: rel,
        kind: "image",
        bytes: buf.byteLength,
        mimeType: probed.mediaType,
        dataUrl: `data:${probed.mediaType};base64,${buf.toString("base64")}`,
        width: probed.width,
        height: probed.height,
      };
    }
    throw new Error(`Unsupported preview asset extension "${ext}" for "${rel}"`);
  }

  private async verifyActiveWorkspace(
    ctx: OpenProjectSession,
    baselineSourceRev: string,
    signal: AbortSignal,
    edits: SubmitManualFileEditRequest["edits"] = [],
  ): Promise<void> {
    signal.throwIfAborted();
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    if (!sync || sync.pendingSyncSourceRev !== null || sync.syncedCasVersion < sync.casVersion) {
      throw new WorkspaceEditConflictError("Active workspace synchronization is pending.", {
        reason: "sync_pending", changedFiles: [], changedFileCount: 0,
      });
    }
    const ops = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir);
    for (const edit of edits) {
      if (!edit.expectedSha256Hex) continue;
      let bytes: Buffer;
      try {
        bytes = await ops.readBytes(edit.path, { maxFileBytes: MAX_MANUAL_EDIT_BYTES, signal });
      } catch (err) {
        signal.throwIfAborted();
        throw new WorkspaceEditConflictError(`Cannot verify "${edit.path}" on disk. Reload the file before editing.`, {
          reason: "unverifiable", changedFiles: [edit.path], changedFileCount: 1,
        }, err);
      }
      if (sha256Hex(bytes) !== edit.expectedSha256Hex.toLowerCase()) {
        throw new WorkspaceEditConflictError(`"${edit.path}" changed on disk. Reload the file before editing.`, {
          reason: "changed", changedFiles: [edit.path], changedFileCount: 1,
        });
      }
    }

    const changes = await ctx.store.getWorkspaceSourceChanges(ctx.canonicalWorkspaceDir, baselineSourceRev, signal).catch((err: unknown) => {
      signal.throwIfAborted();
      throw new WorkspaceEditConflictError("Cannot verify the active source tree. Review external workspace changes.", {
        reason: "unverifiable", changedFiles: [], changedFileCount: 0,
      }, err);
    });
    if (changes) {
      if (ctx.project.engineId === "godot-4") {
        const baselineSnap = await ctx.store.openSourceSnapshot(baselineSourceRev).catch(() => null);
        if (baselineSnap && await isPureGodotEditorSideEffect(ctx.canonicalWorkspaceDir, baselineSnap, signal)) {
          return;
        }
      }
      throw new WorkspaceEditConflictError("The active workspace differs from the committed source. External edits were preserved.", {
        reason: "changed", ...changes,
      });
    }
  }

  /**
   * Beginner-friendly one-click resolution for genuine external workspace edits:
   * - `restore`: atomically backs up displaced external files to `.pressmake/restore-.../backup/`
   *   and restores the clean committed baseline to disk.
   * - `adopt`: snapshots current disk files and validates/builds/playtests them through the
   *   authoritative TurnOrchestrator gate (committing verified vN+1, or returning diagnosis).
   */
  async resolveExternalWorkspaceChanges(
    rawReq: ResolveExternalWorkspaceChangesRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<ResolveExternalWorkspaceChangesResult> {
    const req = ResolveExternalWorkspaceChangesRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before resolving workspace changes: ${ctx.repairReason ?? "unknown"}`);
    }

    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const signal = abortController.signal;
      const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      if (!sync) throw new Error("Project missing from ledger");
      if (sync.casVersion !== req.expectedCasVersion) {
        throw new LedgerConflictError("Project state changed while resolving external edits; please retry.");
      }
      if (sync.pendingSyncSourceRev !== null || sync.syncedCasVersion < sync.casVersion) {
        throw new WorkspaceEditConflictError("Active workspace synchronization is pending.", {
          reason: "sync_pending", changedFiles: [], changedFileCount: 0,
        });
      }

      const baselineSourceRev =
        sync.previewRev !== null
          ? (ctx.ledger.getRevision(ctx.project.projectId, sync.previewRev)?.sourceRev ?? null)
          : sync.baselineSourceRev;
      if (!baselineSourceRev) {
        throw new Error("Missing baseline source snapshot for active project");
      }

      if (req.mode === "restore") {
        const { leaseId, workerEpoch } = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
        let backupDir: string | undefined;
        try {
          const liveDigest = await ctx.store.computeSourceDigest(ctx.canonicalWorkspaceDir, signal);
          if (liveDigest === baselineSourceRev) {
            return {
              ok: true,
              mode: "restore" as const,
              unchanged: true,
              snapshot: await this.getProjectState(),
            };
          }
          await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
            backupDir = await ctx.store.restoreSource(baselineSourceRev, ctx.canonicalWorkspaceDir, {
              retainBackup: true,
              beforeApply: async () => {
                signal.throwIfAborted();
                this.assertNotClosing(ctx);
                ctx.ledger.assertActiveLease(ctx.project.projectId, leaseId, workerEpoch);
              },
            });
          });
          return {
            ok: true,
            mode: "restore" as const,
            ...(backupDir ? { backupDir } : {}),
            snapshot: await this.getProjectState(),
          };
        } finally {
          this.safeReleaseMaintenanceLease(ctx, leaseId);
        }
      }

      // mode === "adopt"
      const { sourceRev: adoptedSourceRev } = await ctx.store.snapshotSource(ctx.canonicalWorkspaceDir);
      if (adoptedSourceRev === baselineSourceRev) {
        return {
          ok: true,
          mode: "adopt" as const,
          unchanged: true,
          snapshot: await this.getProjectState(),
        };
      }

      if (sync.previewRev === null) {
        const { leaseId, workerEpoch } = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
        try {
          await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
            signal.throwIfAborted();
            this.assertNotClosing(ctx);
            await this.verifyActiveWorkspace(ctx, adoptedSourceRev, signal);
            const committedVersion = ctx.ledger.commitUpdatedBaseline({
              projectId: ctx.project.projectId,
              leaseId,
              workerEpoch,
              expectedCasVersion: req.expectedCasVersion,
              previousSourceRev: baselineSourceRev,
              sourceRev: adoptedSourceRev,
            });
            ctx.ledger.completeWorkspaceSync({
              projectId: ctx.project.projectId,
              attemptId: leaseId,
              expectedWorkerEpoch: workerEpoch,
              expectedCasVersion: committedVersion,
            });
          });
          return {
            ok: true,
            mode: "adopt" as const,
            snapshot: await this.getProjectState(),
          };
        } finally {
          this.safeReleaseMaintenanceLease(ctx, leaseId);
        }
      }

      const latestProj = ctx.ledger.getProject(ctx.project.projectId);
      if (!latestProj) throw new Error("Project missing from ledger");
      const summary = req.summary?.trim() || "采纳外部编辑器修改";
      const preservedSnap =
        ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ??
        (await (await createDeterministicStudioSession()).exportSnapshot());

      const adoptSession: CodingSession = {
        adapterKind:
          preservedSnap.adapterKind === "codex-cli"
            ? "codex-cli"
            : preservedSnap.adapterKind === "pi-sdk"
              ? "pi-sdk"
              : "mock",
        async run(runReq) {
          signal.throwIfAborted();
          await ctx.store.restoreSource(adoptedSourceRev, runReq.workspaceDir);
          return {
            attemptId: runReq.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: summary,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            provider: "external-sync",
            modelId: "external-workspace-adopt",
            snapshot: preservedSnap,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return preservedSnap;
        },
        async restore() {},
      };

      const turnResult = await this.runOrchestratedTurn({
        ctx,
        kind: "edit",
        turnToken,
        abortController,
        sessionOverride: adoptSession,
        expectedLiveSourceRev: adoptedSourceRev,
        allowCustomInstructionsChange: true,
        allowArtDirectionChange: true,
        maxAiRepairRounds: 0,
        command: {
          commandId: `studio-adopt-ext-${randomUUID().slice(0, 8)}`,
          projectId: ctx.project.projectId,
          expectedRevision: sync.previewRev,
          expectedCasVersion: req.expectedCasVersion,
          workerEpoch: latestProj.pointers.workerEpoch,
          kind: "edit",
          prompt: summary,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        },
      });

      return {
        ok: Boolean(turnResult.committed),
        mode: "adopt" as const,
        ...(turnResult.revision ? { revision: turnResult.revision.revision } : {}),
        turnResult,
        snapshot: await this.getProjectState(),
      };
    });
  }

  /**
   * M4.1: Executes creator manual code edits through the full TurnOrchestrator verification gate
   * (isolated candidate -> optimistic SHA-256 check -> validate -> build -> dual-viewport Playtest -> commit vN+1),
   * guaranteeing manual edits can NEVER break the committed playable game!
   */
  async submitManualFileEdit(
    rawReq: SubmitManualFileEditRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult> {
    const req = SubmitManualFileEditRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before manual edit: ${ctx.repairReason ?? "unknown"}`);
    }
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) throw new Error("Project missing from ledger");

    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const latestProj = ctx.ledger.getProject(ctx.project.projectId);
      if (!latestProj) throw new Error("Project missing from ledger");
      const fileSummary =
        req.summary?.trim() ||
        `手动编辑 ${req.edits.map((e) => e.path).slice(0, 3).join("、")}${req.edits.length > 3 ? ` 等 ${req.edits.length} 个文件` : ""}`;

      const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      const preservedSnap =
        (sync && sync.previewRev !== null
          ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev)
          : null) ?? (await (await createDeterministicStudioSession()).exportSnapshot());

      const manualSession: CodingSession = {
        adapterKind: preservedSnap.adapterKind === "codex-cli" ? "codex-cli" : preservedSnap.adapterKind === "pi-sdk" ? "pi-sdk" : "mock",
        async run(runReq) {
          const ops = createRestrictedWorkspaceOps(runReq.workspaceDir);
          for (const edit of req.edits) {
            abortController.signal.throwIfAborted();
            await ops.writeBytes(edit.path, Buffer.from(edit.content, "utf8"), {
              maxFileBytes: MAX_MANUAL_EDIT_BYTES,
            });
          }
          return {
            attemptId: runReq.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: fileSummary,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            provider: "manual-editor",
            modelId: "manual-edit",
            snapshot: preservedSnap,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return preservedSnap;
        },
        async restore() {},
      };

      const isInitialCreate = req.expectedRevision === 0;
      return this.runOrchestratedTurn({
        ctx,
        kind: isInitialCreate ? "create" : "edit",
        turnToken,
        abortController,
        sessionOverride: manualSession,
        manualEdits: req.edits,
        maxAiRepairRounds: 0,
        command: isInitialCreate
          ? {
              commandId: `studio-manual-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: 0,
              expectedCasVersion: req.expectedCasVersion,
              workerEpoch: latestProj.pointers.workerEpoch,
              kind: "create",
              prompt: fileSummary,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            }
          : {
              commandId: `studio-manual-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: req.expectedRevision,
              expectedCasVersion: req.expectedCasVersion,
              workerEpoch: latestProj.pointers.workerEpoch,
              kind: "edit",
              prompt: fileSummary,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            },
      });
    });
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

  private async buildCandidateInspection(
    ctx: OpenProjectSession,
    candidateWorkspaceDir: string,
    tmpBase: string,
    signal?: AbortSignal,
  ): Promise<{ artifact: BuiltArtifact; design: DesignConstraints } | { errors: string[] }> {
    const workCopy = path.join(tmpBase, "work");
    await copyTrackedWorkspace(candidateWorkspaceDir, workCopy, signal);
    await ctx.engine.prepareCandidateWorkspace?.(workCopy);
    signal?.throwIfAborted();
    const limits = signal ? { signal } : {};
    const validation = await ctx.engine.validate(workCopy, { timeoutMs: 30_000, ...limits });
    if (!validation.ok) {
      return {
        errors: validation.issues.filter(i => i.severity === "error").map(i => `${i.code}: ${i.message}`),
      };
    }
    return {
      design: DesignConstraintsSchema.parse(JSON.parse(await readFile(path.join(workCopy, "design-constraints.json"), "utf8"))),
      artifact: await ctx.engine.build(workCopy, path.join(tmpBase, "out"), { timeoutMs: 120_000, ...limits }),
    };
  }

  async simulateCandidateWorkspace(
    params: SimulateGameRequest & { simulateGameOverride?: StudioHostOptions["simulateGame"] },
  ): Promise<MultiSeedSimulationReport> {
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    const simulator = params.simulateGameOverride ?? this.simulateGame;
    if (!simulator) throw new Error("Game simulation is not enabled for this host");
    const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
    if (!policy) throw new Error("Project has no trusted playtest policy");
    const signal = params.signal;
    signal?.throwIfAborted();
    const tmpBase = await mkdtemp(path.join(os.tmpdir(), "pm-inturn-sim-"));
    try {
      const built = await this.buildCandidateInspection(ctx, params.candidateWorkspaceDir, tmpBase, signal);
      if ("errors" in built) throw new Error(`Candidate validation failed: ${built.errors.join("; ")}`);
      signal?.throwIfAborted();
      return await simulator({
        artifact: built.artifact,
        sceneId: params.sceneId ?? policy.profile.defaultSceneId,
        gameplayMode: policy.profile.gameplayMode ?? "action",
        ...(params.seeds ? { seeds: params.seeds } : {}),
        ...(params.durationMsPerSeed !== undefined ? { durationMsPerSeed: params.durationMsPerSeed } : {}),
        ...(params.strategies ? { strategies: params.strategies } : {}),
        ...(signal ? { signal } : {}),
      });
    } finally {
      await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * M3.3-3: In-turn candidate Playtest & visual inspection helper (NEVER commits or alters SQLite!).
   * Validates + builds the candidate workspace into an ephemeral outDir, runs the real Playtest executor,
   * and returns structured assertion results + up to 4 live rendered PNG screenshots as base64 data URLs.
   */
  async playtestCandidateWorkspace(params: {
    candidateWorkspaceDir: string;
    seed?: number;
    sceneId?: string;
    viewports?: Array<"desktop" | "mobile">;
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
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    params.signal?.throwIfAborted();
    const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
    if (!policy) throw new Error("Project has no trusted playtest policy");
    const baseProfile = policy.profile;
    const tmpBase = await mkdtemp(path.join(os.tmpdir(), "pm-inturn-pt-"));
    const evDir = path.join(tmpBase, "evidence");
    try {
      const candidate = await this.buildCandidateInspection(ctx, params.candidateWorkspaceDir, tmpBase, params.signal);
      if ("errors" in candidate) {
        const errs = candidate.errors;
        return {
          ok: false,
          promotable: false,
          passedCount: 0,
          totalCount: errs.length,
          failedAssertions: errs,
          consoleErrors: [],
          summary: `Candidate validation failed: ${errs.join("; ")}`,
          screenshotDataUrls: [],
        };
      }
      const built = candidate.artifact;
      const selectedVps =
        params.viewports && params.viewports.length > 0
          ? baseProfile.viewports.filter((v) => params.viewports!.includes(v.id))
          : baseProfile.viewports;
      const profile = {
        ...baseProfile,
        ...(candidate.design.experienceProbe ? { experienceProbe: candidate.design.experienceProbe } : {}),
        ...(candidate.design.regressionProbes?.length
          ? { regressionProbes: candidate.design.regressionProbes }
          : {}),
        gameplayMode: baseProfile.gameplayMode ?? "action",
        viewports: selectedVps.length > 0 ? selectedVps : baseProfile.viewports,
      };
      const usedSeed = params.seed ?? profile.defaultSeed;
      const usedSceneId = params.sceneId ?? profile.defaultSceneId;
      const runner = params.playtestOverride ?? this.playtest;
      const evidence = await runner.run({
        artifact: built,
        profile,
        seed: usedSeed,
        startSceneId: usedSceneId,
        evidenceOutputDir: evDir,
        evidenceBaseDir: tmpBase,
        ...(params.turnToken ? { turnToken: params.turnToken } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      });

      const gate = evaluatePromotionGate(evidence, profile, {
        artifactDigestHex: built.artifactDigestHex,
        testSuiteVersion: runner.suiteVersion,
        seed: usedSeed,
        startSceneId: usedSceneId,
      });
      const failedAssertions = evidence.assertions
        .filter((a) => !a.passed)
        .map((a) => `${a.name}: ${a.message ?? "failed"}`);
      const passedCount = evidence.assertions.filter((a) => a.passed).length;
      const pageErrors = evidence.pageErrors.slice(0, 10);
      const consoleErrors = evidence.consoleErrors.slice(0, 10);
      const promotable = evidence.promotable && gate.promotable;
      const coveredAllBaseViewports =
        profile.viewports.length === baseProfile.viewports.length &&
        baseProfile.viewports.every((vp) => profile.viewports.some((selected) => selected.id === vp.id));
      if (
        promotable &&
        coveredAllBaseViewports &&
        runner.suiteVersion === policy.expectedSuiteVersion &&
        evidence.artifactDigestHex === built.artifactDigestHex &&
        params.onVerifiedEvidence
      ) {
        await Promise.resolve(
          params.onVerifiedEvidence({
            artifactDigestHex: built.artifactDigestHex,
            profile,
            seed: usedSeed,
            startSceneId: usedSceneId,
            testSuiteVersion: runner.suiteVersion,
            evidence,
            evidenceDir: evDir,
            evidenceBaseDir: tmpBase,
          }),
        ).catch(() => {});
      }
      const issueDetails = [
        ...failedAssertions,
        ...gate.reasons,
        ...pageErrors.map((e) => `pageError: ${e}`),
        ...consoleErrors.map((e) => `consoleError: ${e}`),
      ];

      const frames = await readPlaytestFailedFrames(evidence, evDir, tmpBase);
      params.signal?.throwIfAborted();
      const worldTheme = profile.sceneAuditPolicy?.worldTheme ?? profile.worldTheme ?? ctx.project.worldTheme;
      const briefFidelityPolicy = profile.sceneAuditPolicy?.briefFidelity;
      const sealedBase = this.resolveCurrentSourceRev(ctx);
      const sealedDesign = await readDesignConstraintsFromSourceRev(ctx.store, sealedBase.sourceRev);
      const trustedCreatorRequest =
        params.trustedCreatorRequest?.trim() ||
        sealedDesign?.creatorRequest?.trim() ||
        candidate.design.creatorRequest?.trim() ||
        undefined;
      const designDirectorChecks = candidate.design.directorSpec?.verificationChecklist?.length
        ? candidate.design.directorSpec.verificationChecklist
        : (sealedDesign?.directorSpec?.verificationChecklist ?? []);
      const directorVerificationChecklist = [
        ...designDirectorChecks,
        ...(params.approvedDirectorChecklist ?? []),
      ];
      const briefFidelityChecklist = buildBriefFidelityChecklist({
        ...(trustedCreatorRequest ? { creatorRequest: trustedCreatorRequest } : {}),
        engineId: ctx.project.engineId,
        ...(worldTheme ? { worldTheme } : {}),
        ...(briefFidelityPolicy ? { briefFidelityPolicy } : {}),
        ...(directorVerificationChecklist.length > 0 ? { directorVerificationChecklist } : {}),
      });

      return {
        ok: true,
        promotable,
        passedCount,
        totalCount: evidence.assertions.length,
        ...(evidence.qualityAssessment?.artifactDigestHex === built.artifactDigestHex &&
          evidence.qualityAssessment.suiteVersion === runner.suiteVersion ? { qualityAssessment: evidence.qualityAssessment } : {}),
        failedAssertions,
        consoleErrors,
        pageErrors,
        gateReasons: gate.reasons,
        summary: promotable
          ? `Candidate playtest passed (${passedCount}/${evidence.assertions.length})`
          : `Candidate playtest found issues (${passedCount}/${evidence.assertions.length}): ${issueDetails.join("; ") || "Promotion gate rejected candidate"}`,
        screenshotDataUrls: frames.map(frame => frame.dataUrl),
        reviewContext: {
          ...(trustedCreatorRequest ? { creatorRequest: trustedCreatorRequest } : {}),
          ...(candidate.design.signatureMoment ? { signatureMoment: candidate.design.signatureMoment } : {}),
          ...(profile.experienceProbe ? { intendedResult: profile.experienceProbe.expected } : {}),
          ...(worldTheme ? { worldTheme } : {}),
          ...(briefFidelityPolicy ? { briefFidelityPolicy } : {}),
          ...(briefFidelityChecklist.length > 0 ? { briefFidelityChecklist } : {}),
          frames: frames.map(frame => frame.name),
          observedActions: evidence.assertions
            .filter(a => a.id === "representative_action_replayed" || a.id === "regression_probes_replayed")
            .map(a => ({ viewport: a.viewportId, passed: a.passed, detail: a.message ?? a.name })),
        },
      };
    } catch (err) {
      return {
        ok: false,
        promotable: false,
        passedCount: 0,
        totalCount: 0,
        failedAssertions: [err instanceof Error ? err.message : String(err)],
        consoleErrors: [],
        pageErrors: [],
        gateReasons: [err instanceof Error ? err.message : String(err)],
        summary: `Candidate playtest error: ${err instanceof Error ? err.message : String(err)}`,
        screenshotDataUrls: [],
      };
    } finally {
      await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async getOrCreatePlaySessionManager(): Promise<PlaytestSessionManager> {
    if (this.playSessionManager) return this.playSessionManager;
    if (!this.playSessionManagerPromise) {
      this.playSessionManagerPromise = (async () => {
        // Keep @pressmake/playtest (playwright-core) out of the packaged Electron studio-worker bundle.
        const pkgSpecifier = "@pressmake/" + "playtest";
        let mod: { PlaytestSessionManager?: new (opts: { onSessionClosed: (sessionId: string) => void }) => PlaytestSessionManager };
        try {
          mod = (await import(pkgSpecifier)) as typeof mod;
        } catch (err) {
          throw new Error(
            `Interactive Playwright play_session is unavailable in this runtime (${err instanceof Error ? err.message : String(err)}); use pressmake_playtest_candidate instead.`,
          );
        }
        if (typeof mod.PlaytestSessionManager !== "function") {
          throw new Error("Interactive Playwright play_session is unavailable in this runtime; use pressmake_playtest_candidate instead.");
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

  private schedulePlaySessionTmpCleanup(sessionId: string): void {
    const tmpDir = this.playSessionTmpDirs.get(sessionId);
    if (!tmpDir) return;
    this.playSessionTmpDirs.delete(sessionId);
    const p = rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    this.playSessionTmpPendingCleanup.add(p);
    void p.finally(() => {
      this.playSessionTmpPendingCleanup.delete(p);
    });
  }

  private async cleanupPlaySessionTmpDir(sessionId: string): Promise<void> {
    const tmpDir = this.playSessionTmpDirs.get(sessionId);
    if (!tmpDir) return;
    this.playSessionTmpDirs.delete(sessionId);
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  private async closeAllPlaySessions(): Promise<void> {
    if (this.playSessionManager) {
      await this.playSessionManager.closeAll().catch(() => {});
    }
    const ids = [...this.playSessionTmpDirs.keys()];
    await Promise.allSettled(ids.map((id) => this.cleanupPlaySessionTmpDir(id)));
    await Promise.allSettled([...this.playSessionTmpPendingCleanup]);
  }

  /**
   * Interactive multi-turn Playwright playtest session action handler for deep gameplay QA.
   * Builds candidate artifacts into an isolated temp directory on `open`, isolates sessions per turn,
   * and cleans up all browser & temp resources on `close`, abort, or turn completion.
   */
  async handlePlaySessionAction(
    params: StudioPlaySessionActionRequest,
    turnContext?: { sessionIds?: Set<string>; signal?: AbortSignal },
  ): Promise<StudioPlaySessionActionResult> {
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    const signal = params.signal && turnContext?.signal
      ? AbortSignal.any([params.signal, turnContext.signal])
      : (params.signal ?? turnContext?.signal);
    try {
      signal?.throwIfAborted();
      const manager = await this.getOrCreatePlaySessionManager();

      if (params.action === "open") {
        const candidateWorkspaceDir = params.candidateWorkspaceDir ?? ctx.canonicalWorkspaceDir;
        if (this.playSessionBuildsInFlight >= DEFAULT_PLAY_SESSION_MAX_CONCURRENT) {
          throw new Error("Too many play session candidates are being built; retry after an open completes");
        }
        this.playSessionBuildsInFlight += 1;
        let tmpBase: string | undefined;
        try {
          tmpBase = await mkdtemp(path.join(os.tmpdir(), "pm-host-playsess-"));
          const candidate = await this.buildCandidateInspection(ctx, candidateWorkspaceDir, tmpBase, signal);
          if ("errors" in candidate) {
            await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
            const errs = candidate.errors;
            return {
              ok: false,
              action: "open",
              errorMessage: `Candidate validation failed: ${errs.join("; ")}`,
              summary: `Candidate validation failed: ${errs.join("; ")}`,
            };
          }
          this.assertNotClosing(ctx);
          const policy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
          const usedSeed = params.seed ?? policy?.profile.defaultSeed;
          const usedSceneId = params.sceneId ?? policy?.profile.defaultSceneId;
          const opened = await manager.open({
            artifact: candidate.artifact,
            ...(params.viewport ? { viewport: params.viewport } : {}),
            ...(usedSeed !== undefined ? { seed: usedSeed } : {}),
            ...(usedSceneId ? { sceneId: usedSceneId } : {}),
            ...(policy?.profile.requiresWebGL !== undefined ? { requiresWebGL: policy.profile.requiresWebGL } : {}),
            ...(policy?.profile.waivedConsolePatterns ? { waivedConsolePatterns: policy.profile.waivedConsolePatterns } : {}),
            ...(policy?.profile.sceneAuditPolicy ? { sceneAuditPolicy: policy.profile.sceneAuditPolicy } : {}),
            ...(signal ? { signal } : {}),
          });
          try {
            signal?.throwIfAborted();
            this.assertNotClosing(ctx);
          } catch (err) {
            await manager.close({ sessionId: opened.sessionId }).catch(() => {});
            throw err;
          }
          if (!manager.listSessionIds().includes(opened.sessionId)) {
            throw new Error("Play session closed before its build could be registered");
          }
          this.playSessionTmpDirs.set(opened.sessionId, tmpBase);
          turnContext?.sessionIds?.add(opened.sessionId);
          return {
            ok: true,
            action: "open",
            sessionId: opened.sessionId,
            viewport: opened.viewport,
            url: opened.url,
            snapshot: opened.snapshot as Record<string, unknown> | null,
            interactiveElements: opened.interactiveElements,
            consoleErrors: opened.consoleErrors,
            pageErrors: opened.pageErrors,
            summary: `Opened ${opened.viewport} play session ${opened.sessionId} (${opened.interactiveElements.length} interactive element(s))`,
          };
        } catch (err) {
          if (tmpBase) await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
          throw err;
        } finally {
          this.playSessionBuildsInFlight -= 1;
        }
      }

      if (params.action === "close") {
        const sid = params.sessionId?.trim();
        if (sid) {
          if (turnContext?.sessionIds && !turnContext.sessionIds.has(sid)) {
            return {
              ok: false,
              action: "close",
              sessionId: sid,
              errorMessage: `Play session ${sid} does not belong to the active turn`,
            };
          }
          const res = await manager.close({ sessionId: sid });
          turnContext?.sessionIds?.delete(sid);
          await this.cleanupPlaySessionTmpDir(sid);
          return {
            ok: true,
            action: "close",
            sessionId: res.sessionId,
            closed: res.closed,
            summary: res.closed ? `Closed play session ${res.sessionId}` : `Play session ${res.sessionId} was already closed`,
          };
        }
        if (turnContext?.sessionIds) {
          const ids = [...turnContext.sessionIds];
          turnContext.sessionIds.clear();
          await Promise.allSettled(ids.map((id) => manager.close({ sessionId: id })));
          await Promise.allSettled(ids.map((id) => this.cleanupPlaySessionTmpDir(id)));
          return {
            ok: true,
            action: "close",
            closed: true,
            summary: `Closed ${ids.length} turn play session(s)`,
          };
        }
        await this.closeAllPlaySessions();
        return {
          ok: true,
          action: "close",
          closed: true,
          summary: "Closed all active play sessions",
        };
      }

      const sid = params.sessionId?.trim();
      if (!sid) {
        return {
          ok: false,
          action: params.action,
          errorMessage: `sessionId is required for play session action "${params.action}"`,
        };
      }
      if (turnContext?.sessionIds && !turnContext.sessionIds.has(sid)) {
        return {
          ok: false,
          action: params.action,
          sessionId: sid,
          errorMessage: `Play session ${sid} does not belong to the active turn`,
        };
      }

      if (params.action === "act") {
        const res = await manager.act({
          sessionId: sid,
          actions: params.actions ?? [],
          ...(signal ? { signal } : {}),
        });
        const failedSteps = res.actionResults.filter((r) => !r.ok).length;
        return {
          ok: true,
          action: "act",
          sessionId: res.sessionId,
          viewport: res.viewport,
          snapshot: res.snapshot as Record<string, unknown> | null,
          interactiveElements: res.interactiveElements,
          actionResults: res.actionResults,
          ...(res.hostAudio ? { hostAudio: res.hostAudio as unknown as Record<string, unknown> } : {}),
          consoleErrors: res.consoleErrors,
          pageErrors: res.pageErrors,
          summary: `Executed ${res.actionResults.length} action(s) (${failedSteps} failed) on ${res.sessionId}`,
        };
      }

      if (params.action === "inspect") {
        const res = await manager.inspect({
          sessionId: sid,
          ...(signal ? { signal } : {}),
        });
        return {
          ok: true,
          action: "inspect",
          sessionId: res.sessionId,
          viewport: res.viewport,
          url: res.url,
          snapshot: res.snapshot as Record<string, unknown> | null,
          interactiveElements: res.interactiveElements,
          ...(res.uiLayoutAudit ? { uiLayoutAudit: res.uiLayoutAudit as unknown as Record<string, unknown> } : {}),
          ...(res.sceneAudit ? { sceneAudit: res.sceneAudit as unknown as Record<string, unknown> } : {}),
          ...(res.hostAudio ? { hostAudio: res.hostAudio as unknown as Record<string, unknown> } : {}),
          consoleErrors: res.consoleErrors,
          pageErrors: res.pageErrors,
          summary: `Inspected ${res.sessionId} (${res.viewport}): phase=${res.snapshot?.phase ?? "none"}, ${res.interactiveElements.length} interactive element(s)`,
        };
      }

      const cap = await manager.capture({
        sessionId: sid,
        ...(params.burstCount !== undefined ? { burstCount: params.burstCount } : {}),
        ...(params.intervalMs !== undefined ? { intervalMs: params.intervalMs } : {}),
        ...(signal ? { signal } : {}),
      });
      return {
        ok: true,
        action: "capture",
        sessionId: cap.sessionId,
        viewport: cap.viewport,
        visualMetrics: cap.visualMetrics as unknown as Record<string, unknown>,
        motionDeltas: cap.motionDeltas,
        screenshotDataUrls: cap.frames.map((f) => f.dataUrl),
        snapshot: cap.snapshot as Record<string, unknown> | null,
        ...(cap.hostAudio ? { hostAudio: cap.hostAudio as unknown as Record<string, unknown> } : {}),
        consoleErrors: cap.consoleErrors,
        pageErrors: cap.pageErrors,
        summary: `Captured ${cap.frames.length} frame(s) on ${cap.sessionId} (${cap.viewport})`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        action: params.action,
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        errorMessage: msg,
        summary: `Play session ${params.action} failed: ${msg}`,
      };
    }
  }

  private assertPlanBaseline(
    ctx: OpenProjectSession,
    expectedRevision: number,
    expectedCasVersion: number,
  ): { revision: number; sourceRev: string } {
    const current = this.resolveCurrentSourceRev(ctx);
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    if (current.revision !== expectedRevision || sync?.casVersion !== expectedCasVersion) {
      throw new PlanStaleError();
    }
    return current;
  }

  private requireApprovedPlan(ctx: OpenProjectSession, req: SubmitAgentTurnRequest): PendingPlan {
    const stored = req.approvedPlanId ? this.pendingPlans.get(req.approvedPlanId) : undefined;
    if (!stored ||
        stored.projectId !== ctx.project.projectId || stored.projectId !== req.projectId ||
        stored.projectSessionId !== ctx.projectSessionId || stored.projectSessionId !== req.projectSessionId ||
        stored.baseCasVersion !== req.expectedCasVersion ||
        stored.plan.baseRevision !== req.expectedRevision ||
        (req.expectedBaseSourceRev !== undefined && stored.plan.baseSourceRev !== req.expectedBaseSourceRev)) {
      throw new PlanStaleError();
    }
    const current = this.assertPlanBaseline(ctx, req.expectedRevision, req.expectedCasVersion);
    if (stored.plan.baseSourceRev !== current.sourceRev || this.activeTurnCtx) throw new PlanStaleError();
    return stored;
  }

  /**
   * Read-only single-turn Director Prompt Enhancement ("AI 扩写导演级 Prompt").
   * Works BOTH with an active project (incorporating project engine, lookPreset, worldTheme,
   * sealed Art Direction & design summary) AND without an active project (New Project Modal).
   * Strictly isolated & read-only: NEVER mutates workspace, CAS, or SQLite ledger.
   */
  async enhancePrompt(
    rawReq: EnhancePromptRequest,
    opts?: { signal?: AbortSignal; turnToken?: string },
  ): Promise<EnhancePromptResult> {
    const req = EnhancePromptRequestSchema.parse(rawReq);
    if (!this.codingSessionFactory) {
      throw new Error("未配置 AI 引擎：请在设置中连接本机 Codex、Claude Code 或填写模型 API Key。");
    }
    opts?.signal?.throwIfAborted();

    const activeCtx =
      this.activeProject && !this.closingProjects.has(this.activeProject)
        ? this.activeProject
        : null;
    const requestedProjectBinding = Boolean(req.projectId || req.projectSessionId);
    const matchedCtx =
      requestedProjectBinding &&
      activeCtx &&
      (!req.projectId || activeCtx.project.projectId === req.projectId) &&
      (!req.projectSessionId || activeCtx.projectSessionId === req.projectSessionId)
        ? activeCtx
        : null;

    let constraints: DesignConstraints | null = null;
    if (matchedCtx) {
      try {
        const current = this.resolveCurrentSourceRev(matchedCtx);
        constraints = await readDesignConstraintsFromSourceRev(matchedCtx.store, current.sourceRev);
      } catch {
        constraints = null;
      }
    }

    const rawEngineId = matchedCtx ? (req.engineId ?? matchedCtx.project.engineId) : (req.engineId ?? "three-3d");
    const engineId: EngineId =
      rawEngineId === "phaser-2d" || rawEngineId === "godot-4" || rawEngineId === "three-3d"
        ? rawEngineId
        : "three-3d";
    const projectName = req.projectName?.trim() || matchedCtx?.project.name || undefined;
    const artDirection = constraints?.artDirection ?? null;
    const artDirectionHint = formatArtDirectionHint(artDirection);

    const is3dOrGodot = engineId === "three-3d" || engineId === "godot-4";
    const inferredLookSpec = is3dOrGodot
      ? resolveLookSpecForPrompt(req.prompt, engineId, artDirectionHint)
      : undefined;
    const lookPreset = matchedCtx?.project.lookPreset ?? inferredLookSpec?.presetId;
    const worldTheme =
      matchedCtx?.project.worldTheme ??
      inferredLookSpec?.worldTheme ??
      (is3dOrGodot ? resolveWorldThemeForPrompt(req.prompt, lookPreset, artDirectionHint) : undefined);

    const summaryLines: string[] = [];
    if (constraints?.gameTitle) summaryLines.push(`Game Title: ${constraints.gameTitle}`);
    if (constraints?.coreFantasy) summaryLines.push(`Core Fantasy: ${constraints.coreFantasy}`);
    if (constraints?.coreLoop) summaryLines.push(`Core Loop: ${constraints.coreLoop}`);
    if (constraints?.signatureMoment) summaryLines.push(`Signature Moment: ${constraints.signatureMoment}`);
    if (constraints?.lockedRules?.length) {
      summaryLines.push(
        `Locked Rules:\n${constraints.lockedRules.map((rule) => `- ${rule.statement}`).join("\n")}`,
      );
    }
    const existingSummary = summaryLines.length > 0 ? summaryLines.join("\n") : undefined;

    const { systemPrompt, userPrompt } = buildDirectorPromptEnhancerMessages({
      rawPrompt: req.prompt,
      engineId,
      ...(projectName ? { projectName } : {}),
      ...(lookPreset ? { lookPreset } : {}),
      ...(worldTheme ? { worldTheme } : {}),
      ...(artDirection ? { artDirection } : {}),
      ...(existingSummary ? { existingSummary } : {}),
    });

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-enhance-"));
    const isolatedWorkspaceDir = path.join(tmpRoot, "workspace");
    const isolatedPrivateTmpDir = path.join(tmpRoot, "tmp");
    try {
      await mkdir(isolatedWorkspaceDir, { recursive: true, mode: 0o700 });
      await mkdir(isolatedPrivateTmpDir, { recursive: true, mode: 0o700 });
      opts?.signal?.throwIfAborted();

      const sessionProject: ProjectMeta = matchedCtx
        ? {
            ...matchedCtx.project,
            name: projectName ?? matchedCtx.project.name,
            engineId,
            ...(lookPreset ? { lookPreset } : {}),
            ...(worldTheme ? { worldTheme } : {}),
          }
        : {
            projectId: `enhance-${randomUUID().slice(0, 8)}`,
            name: projectName ?? "Untitled Game",
            engineId,
            skeletonId: "blank",
            ...(lookPreset ? { lookPreset } : {}),
            ...(worldTheme ? { worldTheme } : {}),
            servingProfile: "standard-static",
            createdAt: new Date().toISOString(),
          };

      const session = await this.codingSessionFactory({
        project: sessionProject,
        workspaceDir: isolatedWorkspaceDir,
        ...(opts?.turnToken ? { turnToken: opts.turnToken } : {}),
      });
      opts?.signal?.throwIfAborted();

      const attemptId = `enhance-${randomUUID().slice(0, 8)}`;
      const commandId = `studio-enhance-${randomUUID().slice(0, 8)}`;
      const enhanceRequestId = req.requestId?.trim() || opts?.turnToken || attemptId;
      let streamedChars = 0;
      const res = await session.run(
        {
          attemptId,
          mode: "text",
          baseRevision: 0,
          baselineArtDirection: artDirection,
          skills: [],
          workspaceDir: isolatedWorkspaceDir,
          privateTmpDir: isolatedPrivateTmpDir,
          systemPrompt,
          userPrompt,
          command: {
            commandId,
            projectId: sessionProject.projectId,
            expectedRevision: 0,
            expectedCasVersion: 0,
            workerEpoch: 1,
            kind: "edit",
            prompt: req.prompt,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          },
          ...(opts?.signal ? { signal: opts.signal } : {}),
        },
        (ev) => {
          if (ev.type === "assistant_delta" && ev.text) {
            streamedChars += ev.text.length;
            this.emit(
              {
                type: "enhance_prompt_delta",
                requestId: enhanceRequestId,
                delta: ev.text,
                totalChars: streamedChars,
              },
              attemptId,
              enhanceRequestId,
            );
          }
        },
      );
      await session.awaitSettled(attemptId);

      if (opts?.signal?.aborted || res.cancelled) {
        const abortErr = new Error("已取消 Prompt 扩写");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (res.errorMessage) {
        throw new Error(res.errorMessage);
      }

      const enhancedPrompt = stripOuterMarkdownFence(res.finalText);
      if (!enhancedPrompt) {
        throw new Error("AI 未返回扩写结果，请稍后重试。");
      }

      return EnhancePromptResultSchema.parse({
        originalPrompt: req.prompt,
        enhancedPrompt,
        ...(res.provider ? { provider: res.provider } : {}),
        ...(res.modelId ? { modelId: res.modelId } : {}),
        ...(typeof res.costUsd === "number" && Number.isFinite(res.costUsd) && res.costUsd >= 0
          ? { costUsd: res.costUsd }
          : {}),
        ...(typeof res.inputTokens === "number" && Number.isInteger(res.inputTokens) && res.inputTokens >= 0
          ? { inputTokens: res.inputTokens }
          : {}),
        ...(typeof res.outputTokens === "number" && Number.isInteger(res.outputTokens) && res.outputTokens >= 0
          ? { outputTokens: res.outputTokens }
          : {}),
      });
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * M3.3-4: Read-only Plan Mode & Short Questionnaire turn!
   * Enforces read-only in BOTH Codex permissions and host tool bridge, verifies workspace is untouched,
   * never commits a revision, and binds any returned plan to exact `baseSourceRev`.
   */
  async submitPlanTurn(
    rawReq: SubmitPlanTurnRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<StudioPlanTurnResult> {
    const req = SubmitPlanTurnRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (!this.codingSessionFactory) {
      throw new Error("未配置 AI 引擎：请在设置中连接本机 Codex 或填写模型 API Key。");
    }
    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    return this.trackProjectWrite<StudioPlanTurnResult>(ctx, turnToken, async (abortController) => {
      const { revision: baseRevision, sourceRev: baseSourceRev } = this.assertPlanBaseline(
        ctx, req.expectedRevision, req.expectedCasVersion,
      );
      const attemptId = `plan-${randomUUID().slice(0, 8)}`;
      const constraints = await readDesignConstraintsFromSourceRev(ctx.store, baseSourceRev);
      const artDirectionHint = formatArtDirectionHint(constraints?.artDirection);
      const skills = await this.listSkillsForProject(ctx);
      const invoked = resolveInvokedSkills(
        req.prompt,
        skills,
        ctx.project,
        artDirectionHint ? { artDirectionHint } : undefined,
      );

      const staging = await ctx.store.createIsolatedStagingFromSourceRev(
        baseSourceRev,
        this.externalStagingBaseDir ? { externalBaseDir: this.externalStagingBaseDir } : undefined,
      );
      let res: Awaited<ReturnType<CodingSession["run"]>>;
      try {
        abortController.signal.throwIfAborted();
        this.assertNotClosing(ctx);
        const existingSnap = baseRevision > 0
          ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, baseRevision) ?? undefined)
          : undefined;
        const session = await this.codingSessionFactory!({
          project: ctx.project,
          workspaceDir: ctx.canonicalWorkspaceDir,
          ...(turnToken ? { turnToken } : {}),
          ...(existingSnap ? { initialSnapshot: existingSnap } : {}),
        });
        abortController.signal.throwIfAborted();
        this.assertNotClosing(ctx);
        const commandId = `studio-plan-${randomUUID().slice(0, 8)}`;
        this.emit({
          type: "turn_started", commandId, attemptId, baseRevision, timestamp: new Date().toISOString(),
        }, attemptId, turnToken);
        res = await session.run(
          {
            attemptId,
            mode: "plan",
            ...(req.effortMode ? { effortMode: req.effortMode } : {}),
            baseRevision,
            baseSourceRev,
            baselineArtDirection: constraints?.artDirection ?? null,
            skills: toCodingSkills(skills),
            ...(req.questionnaireAnswers ? { questionnaireAnswers: req.questionnaireAnswers } : {}),
            ...(req.questionnaireQuestions ? { questionnaireQuestions: req.questionnaireQuestions } : {}),
            workspaceDir: staging.stagingWorkspace,
            privateTmpDir: staging.privateTmpDir,
            systemPrompt: [
              `You are planning edits for Press Make project "${ctx.project.name}" (${ctx.project.engineId}).`,
              "You are in STRICT READ-ONLY PLAN MODE. Inspect files, optionally ask 1-3 crisp multiple-choice questions via pressmake_ask_questionnaire, and submit a concrete plan via pressmake_submit_plan.",
              [
                "Whenever planning a new game or any major visual/gameplay feature, populate `directorSpec` thoroughly inside `pressmake_submit_plan` (with NO artificial low word/character limit):",
                "- `openingShot`: Exact first-2-seconds camera framing, foreground hero, moving mid-ground landmark, far horizon silhouette, live attract-mode menu composition, and 9:16 mobile portrait legibility.",
                "- `paletteAndLighting`: Concrete sky/key-light/shadow color triad, surface palette, dynamic lighting, and shading/post-pass recipe.",
                "- `landmarksAndLife`: 3-6 unmistakable landmarks and continuous living ambient motion (trains, crowds, flags, birds, windmills, waterfalls, beacons).",
                "- `distinctSilhouettes`: Distinct silhouettes and liveries for player hero (prioritizing 3rd-person back/shoulder/tail details) and rival/enemy classes.",
                "- `feelAndSecondaryMotion`: Concrete physics/tuning numbers, single-table physics/visual/audio coupling, secondary inertia motion, and impact/feedback cues.",
                "- `moduleContract`: Coordinate conventions, shared state/physics table, and single-source event bus contract.",
                "- `verificationChecklist`: 5-8 game-specific failure-mode QA checks to inspect on desktop and mobile screenshots during candidate playtest.",
              ].join("\n"),
              ...(constraints ? [formatDesignConstraintsPromptBlock(constraints)] : []),
              invoked.block,
            ].filter(Boolean).join("\n\n"),
            userPrompt: req.prompt,
            ...(req.stageScreenshotDataUrl ? { stageScreenshotDataUrl: req.stageScreenshotDataUrl } : {}),
            ...(req.userAttachments?.length ? { userAttachments: req.userAttachments } : {}),
            command: {
              commandId,
              projectId: ctx.project.projectId,
              expectedRevision: baseRevision,
              expectedCasVersion: req.expectedCasVersion,
              workerEpoch: ctx.ledger.getProject(ctx.project.projectId)?.pointers.workerEpoch ?? 1,
              kind: "edit",
              prompt: req.prompt,
              ...(req.selectedObject ? { selectedObject: req.selectedObject } : {}),
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            },
            signal: abortController.signal,
          },
          (ev) => this.emit(ev, attemptId),
        );
        await session.awaitSettled(attemptId);

        abortController.signal.throwIfAborted();
        this.assertNotClosing(ctx);
        await ctx.store.verifyWorkspaceMatchesSourceRev(staging.stagingWorkspace, baseSourceRev);
      } finally {
        await staging.cleanup().catch(() => {});
      }

      // Publish only after all I/O and teardown, so a cancellation or project switch cannot race registration.
      abortController.signal.throwIfAborted();
      this.assertNotClosing(ctx);
      this.assertPlanBaseline(ctx, req.expectedRevision, req.expectedCasVersion);
      const ok = res.settled && !res.cancelled && !res.errorMessage;
      const boundPlan = ok && res.plan
        ? ExecutionPlanProposalSchema.parse({
            ...res.plan, planId: randomUUID(), baseSourceRev, baseRevision, prompt: req.prompt,
          })
        : undefined;
      if (ok) {
        const reply = [
          res.finalText.trim(),
          ...(boundPlan ? [boundPlan.title, boundPlan.summary, ...boundPlan.steps.map((step) => `${step.title} — ${step.detail}`)] : []),
          ...(res.questionnaire?.questions.map((question) => question.question) ?? []),
        ].filter(Boolean).join("\n");
        ctx.ledger.appendVisibleChat(
          ctx.project.projectId, baseRevision, req.expectedCasVersion,
          createVisibleChatTurn(req.prompt, reply || "规划完成（未提出修改步骤）。", res.snapshot.adapterKind),
        );
      }
      if (boundPlan) {
        this.pendingPlans.set(boundPlan.planId, {
          projectId: ctx.project.projectId,
          projectSessionId: ctx.projectSessionId,
          baseCasVersion: req.expectedCasVersion,
          plan: structuredClone(boundPlan),
          invokedSkillsFingerprint: invoked.fingerprint,
          selectedObject: req.selectedObject,
          questionnaireAnswers: req.questionnaireAnswers,
          questionnaireQuestions: req.questionnaireQuestions,
        });
        if (this.pendingPlans.size > 16) {
          const oldest = this.pendingPlans.keys().next().value;
          if (oldest) this.pendingPlans.delete(oldest);
        }
      }

      return {
        attemptId,
        ok,
        ...(res.cancelled ? { cancelled: true } : {}),
        baseRevision,
        baseSourceRev,
        finalText: res.finalText,
        ...(boundPlan ? { plan: boundPlan } : {}),
        ...(ok && res.questionnaire ? { questionnaire: { ...res.questionnaire, baseSourceRev } } : {}),
        usage: {
          provider: res.provider,
          modelId: res.modelId,
          inputTokens: res.inputTokens,
          ...(res.cachedInputTokens ? { cachedInputTokens: res.cachedInputTokens } : {}),
          ...(res.contextInputTokens ? { contextInputTokens: res.contextInputTokens } : {}),
          outputTokens: res.outputTokens,
          costUsd: res.costUsd,
        },
        ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
      };
    });
  }

  async submitAgentTurn(
    rawReq: SubmitAgentTurnRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult> {
    const req = SubmitAgentTurnRequestSchema.parse(rawReq);
    if (req.approvedPlanId && !this.activeProject) throw new PlanStaleError();
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    if (!req.approvedPlanId) this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    if (req.approvedPlanId && turnToken &&
        [...this.pendingWrites].some((write) => write.turnToken === turnToken)) {
      throw new PlanStaleError();
    }
    return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const initialApproved = req.approvedPlanId ? this.requireApprovedPlan(ctx, req) : undefined;
      if (!req.approvedPlanId && req.expectedBaseSourceRev &&
                 req.expectedBaseSourceRev !== this.resolveCurrentSourceRev(ctx).sourceRev) {
        throw new PlanStaleError();
      }
      if (ctx.needsRepair) {
        throw new Error(`Project needs repair before AI edit: ${ctx.repairReason ?? "unknown"}`);
      }
      if (!this.codingSessionFactory) {
        throw new Error("未配置 AI 引擎：请在设置中连接本机 Codex 或填写模型 API Key。");
      }

      const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      const existingSnap =
        sync && sync.previewRev !== null
          ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ?? undefined)
          : undefined;
      const turnPrompt = initialApproved?.plan.prompt ?? req.prompt;
      const currentBase = this.resolveCurrentSourceRev(ctx);
      const sealedConstraints = await readDesignConstraintsFromSourceRev(ctx.store, currentBase.sourceRev);
      const artDirectionHint = formatArtDirectionHint(sealedConstraints?.artDirection);
      let skills = await this.listSkillsForProject(ctx);
      let invoked = resolveInvokedSkills(
        turnPrompt,
        skills,
        ctx.project,
        artDirectionHint ? { artDirectionHint } : undefined,
      );
      if (initialApproved && initialApproved.invokedSkillsFingerprint !== invoked.fingerprint) {
        throw new PlanStaleError();
      }
      const revisionMatches = sync !== null && (sync.previewRev ?? 0) === req.expectedRevision;
      const casMatches = sync !== null && sync.casVersion === req.expectedCasVersion;
      abortController.signal.throwIfAborted();
      if (
        revisionMatches &&
        casMatches &&
        ctx.project.skeletonId === "blank" &&
        (ctx.project.engineId === "three-3d" || ctx.project.engineId === "godot-4") &&
        !ctx.project.lookPreset &&
        !ctx.project.sceneAuditPolicy &&
        sync?.previewRev === null &&
        turnPrompt.trim().length > 0
      ) {
        const bound = await this.bindInitialBlankProjectPolicyForTurn(
          ctx,
          turnPrompt,
          artDirectionHint,
          { expectedCasVersion: req.expectedCasVersion, signal: abortController.signal },
        );
        if (bound) {
          invoked = resolveInvokedSkills(
            turnPrompt,
            skills,
            ctx.project,
            artDirectionHint ? { artDirectionHint } : undefined,
          );
        }
      }
      let inTurnVerifiedPlaytest: CachedVerifiedCandidatePlaytest | null = null;
      let inTurnPlaytestCacheRoot: string | null = null;
      const turnPlaySessionIds = new Set<string>();
      const playSessionLifetime = new AbortController();
      const pendingPlaySessionActions = new Set<Promise<StudioPlaySessionActionResult>>();
      const cleanupTurnPlaySessions = async () => {
        playSessionLifetime.abort();
        await Promise.allSettled([...pendingPlaySessionActions]);
        const ids = [...turnPlaySessionIds];
        turnPlaySessionIds.clear();
        await Promise.allSettled(ids.map((id) => this.playSessionManager?.close({ sessionId: id })));
        await Promise.allSettled(ids.map((id) => this.cleanupPlaySessionTmpDir(id)));
        await Promise.allSettled([...this.playSessionTmpPendingCleanup]);
      };
      const onAbortPlaySessions = () => {
        void cleanupTurnPlaySessions();
      };
      abortController.signal.addEventListener("abort", onAbortPlaySessions, { once: true });
      try {
        const session = await this.codingSessionFactory!({
          project: ctx.project,
          workspaceDir: ctx.canonicalWorkspaceDir,
          ...(turnToken ? { turnToken } : {}),
          ...(existingSnap ? { initialSnapshot: existingSnap } : {}),
          ...(this.simulateGame ? {
            simulateGame: (opts: SimulateGameRequest) => this.simulateCandidateWorkspace({
              ...opts,
              signal: opts.signal ? AbortSignal.any([opts.signal, abortController.signal]) : abortController.signal,
            }),
          } : {}),
          playtestCandidate: (opts) =>
            this.playtestCandidateWorkspace({
              candidateWorkspaceDir: opts?.candidateWorkspaceDir ?? ctx.canonicalWorkspaceDir,
              ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
              ...(opts?.sceneId ? { sceneId: opts.sceneId } : {}),
              ...(opts?.viewports ? { viewports: opts.viewports } : {}),
              ...(turnToken ? { turnToken } : {}),
              trustedCreatorRequest: sealedConstraints?.creatorRequest ?? turnPrompt,
              ...(initialApproved?.plan.directorSpec?.verificationChecklist?.length
                ? { approvedDirectorChecklist: initialApproved.plan.directorSpec.verificationChecklist }
                : {}),
              signal: opts?.signal ? AbortSignal.any([opts.signal, abortController.signal]) : abortController.signal,
              onVerifiedEvidence: async (verified) => {
                const nextCacheRoot = await mkdtemp(path.join(os.tmpdir(), "pm-inturn-pt-cache-"));
                const nextEvDir = path.join(nextCacheRoot, "evidence");
                try {
                  await cp(verified.evidenceDir, nextEvDir, { recursive: true });
                  const prevRoot = inTurnPlaytestCacheRoot;
                  inTurnPlaytestCacheRoot = nextCacheRoot;
                  inTurnVerifiedPlaytest = {
                    artifactDigestHex: verified.artifactDigestHex,
                    seed: verified.seed,
                    startSceneId: verified.startSceneId,
                    testSuiteVersion: verified.testSuiteVersion,
                    profileFingerprint: canonicalProfileFingerprint(verified.profile),
                    evidenceDir: nextEvDir,
                    evidenceBaseDir: nextCacheRoot,
                    origEvidenceDir: verified.evidenceDir,
                    evidence: structuredClone(verified.evidence),
                  };
                  if (prevRoot) {
                    await rm(prevRoot, { recursive: true, force: true }).catch(() => {});
                  }
                } catch {
                  await rm(nextCacheRoot, { recursive: true, force: true }).catch(() => {});
                }
              },
            }),
          playSession: (args) => {
            const pending = this.handlePlaySessionAction(
              {
                ...args,
                ...(args.action === "open"
                  ? { candidateWorkspaceDir: args.candidateWorkspaceDir ?? ctx.canonicalWorkspaceDir }
                  : {}),
              },
              {
                sessionIds: turnPlaySessionIds,
                signal: playSessionLifetime.signal,
              },
            );
            pendingPlaySessionActions.add(pending);
            return pending.finally(() => { pendingPlaySessionActions.delete(pending); });
          },
        });
        if (initialApproved) {
          skills = await this.listSkillsForProject(ctx);
          const rechecked = resolveInvokedSkills(
            turnPrompt,
            skills,
            ctx.project,
            artDirectionHint ? { artDirectionHint } : undefined,
          );
          if (rechecked.fingerprint !== invoked.fingerprint) throw new PlanStaleError();
          invoked = rechecked;
        }
        abortController.signal.throwIfAborted();
        this.assertNotClosing(ctx);
        const approved = req.approvedPlanId ? this.requireApprovedPlan(ctx, req) : undefined;
        const selectedObject = approved ? approved.selectedObject : req.selectedObject;
        const approvedPlanContext = approved
          ? [
              "Implement this creator-approved plan.",
              approved.plan.title,
              approved.plan.summary,
              formatDirectorSpecPromptBlock(approved.plan.directorSpec),
              ...approved.plan.steps.map((step, index) => `${index + 1}. ${step.title} — ${step.detail}`),
              formatQuestionnaireAnswers(approved.questionnaireAnswers, approved.questionnaireQuestions),
            ].filter(Boolean).join("\n")
          : undefined;
        const isInitialCreate = req.expectedRevision === 0;
        const workerEpoch = ctx.ledger.getProjectSyncState(ctx.project.projectId)!.workerEpoch;
        const res = await this.runOrchestratedTurn({
          ctx,
          kind: isInitialCreate ? "create" : "edit",
          turnToken,
          abortController,
          sessionOverride: session,
          recordVisibleChat: true,
          ...(req.effortMode ? { effortMode: req.effortMode } : {}),
          tryReuseVerifiedEvidence: async (reuseReq) => {
            const cached = inTurnVerifiedPlaytest;
            if (!cached) return null;
            if (
              cached.artifactDigestHex !== reuseReq.artifactDigestHex ||
              cached.seed !== reuseReq.seed ||
              cached.startSceneId !== reuseReq.startSceneId ||
              cached.testSuiteVersion !== reuseReq.testSuiteVersion ||
              cached.profileFingerprint !== canonicalProfileFingerprint(reuseReq.profile)
            ) {
              return null;
            }
            return relocateVerifiedPlaytestEvidence(
              cached,
              reuseReq.evidenceOutDir,
              reuseReq.evidenceBaseDir,
            );
          },
          ...(isInitialCreate && ctx.project.skeletonId === "blank" && ctx.project.archetypeId
            ? { originalRequest: turnPrompt } : {}),
          skills: toCodingSkills(skills),
          ...(invoked.block ? { extraSystemPromptBlocks: [invoked.block] } : {}),
          ...(approvedPlanContext ? { approvedPlanContext } : {}),
          ...(req.approvedPlanId ? { consumePlanId: req.approvedPlanId } : {}),
          ...(req.authorizedRuleChangeIds ? { authorizedRuleChangeIds: req.authorizedRuleChangeIds } : {}),
          ...(req.stageScreenshotDataUrl ? { stageScreenshotDataUrl: req.stageScreenshotDataUrl } : {}),
          ...(req.userAttachments?.length ? { userAttachments: req.userAttachments } : {}),
          ...(req.resumeFromCandidateSourceRev
            ? { resumeFromCandidateSourceRev: req.resumeFromCandidateSourceRev }
            : {}),
          ...(req.resumeCandidateBaseline ? { resumeCandidateBaseline: req.resumeCandidateBaseline } : {}),
          ...(req.resumeFailureContext ? { resumeFailureContext: req.resumeFailureContext } : {}),
          maxAiRepairRounds: Math.min(2, req.maxAiRepairRounds ?? 2),
          command: isInitialCreate
            ? {
                commandId: `studio-agent-${randomUUID().slice(0, 8)}`,
                projectId: ctx.project.projectId,
                expectedRevision: 0,
                expectedCasVersion: req.expectedCasVersion,
                workerEpoch,
                kind: "create",
                prompt: turnPrompt,
                createdAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 120 * 60_000).toISOString(),
              }
            : {
                commandId: `studio-agent-${randomUUID().slice(0, 8)}`,
                projectId: ctx.project.projectId,
                expectedRevision: req.expectedRevision,
                expectedCasVersion: req.expectedCasVersion,
                workerEpoch,
                kind: "edit",
                prompt: turnPrompt,
                ...(selectedObject ? { selectedObject } : {}),
                createdAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 120 * 60_000).toISOString(),
              },
        }).catch((err) => {
          if (approved && err instanceof LedgerConflictError) throw new PlanStaleError();
          throw err;
        });
        if (res.generatedImages?.length) {
          for (const img of res.generatedImages) {
            const clean = img.dataBase64.trim().replace(/^data:image\/(?:png|jpeg|webp);base64,/i, "");
            const hash = sha256Hex(Buffer.from(clean, "base64"));
            this.verifiedInlineImages.set(hash, {
              provider:
                img.source === "gemini-image"
                  ? "google"
                  : img.source === "codex-inline"
                    ? "codex-cli"
                    : "ai-inline",
              model:
                img.source === "gemini-image"
                  ? "gemini-image"
                  : img.source === "codex-inline"
                    ? "codex-image"
                    : "inline-image",
              ...(img.prompt ? { prompt: img.prompt } : {}),
            });
            if (this.verifiedInlineImages.size > 64) {
              const first = this.verifiedInlineImages.keys().next().value;
              if (first) this.verifiedInlineImages.delete(first);
            }
          }
        }
        return res;
      } finally {
        abortController.signal.removeEventListener("abort", onAbortPlaySessions);
        await cleanupTurnPlaySessions();
        if (inTurnPlaytestCacheRoot) {
          await rm(inTurnPlaytestCacheRoot, { recursive: true, force: true }).catch(() => {});
        }
      }
    });
  }

  private async synthesizeTts(
    ctx: OpenProjectSession, request: TtsGenerationRequest, turnToken: string | undefined, signal: AbortSignal,
  ): Promise<TtsGenerationResult> {
    const provider = await this.ttsProviderFactory?.({ turnToken });
    if (!provider) {
      throw new Error("当前未启用语音合成引擎：请先在「设置 → 服务商」连接支持配音能力的服务商。");
    }
    signal.throwIfAborted();
    const tts = TtsGenerationResultSchema.parse(await provider.generateTts(request, signal));
    signal.throwIfAborted();
    this.assertNotClosing(ctx);
    const isMp3 = tts.mediaType === "audio/mpeg";
    if (tts.bytesBase64.length <= MAX_TTS_PREVIEW_BASE64_CHARS) {
      const bytes = Buffer.from(tts.bytesBase64, "base64");
      if (bytes.byteLength <= MAX_TTS_AUDIO_BYTES && (isMp3 ? hasMp3Header(bytes) : hasWavChunks(bytes))) return tts;
    }
    throw new Error(`TTS provider returned invalid or oversized ${isMp3 ? "MP3" : "WAV"} audio payload`);
  }

  private pruneTtsPreviewCandidates(now: number): void {
    let totalChars = 0;
    for (const [id, entry] of this.ttsPreviewCandidates) {
      if (entry.expiresAt <= now) this.ttsPreviewCandidates.delete(id);
      else totalChars += entry.tts.bytesBase64.length;
    }
    for (const [id, entry] of this.ttsPreviewCandidates) {
      if (this.ttsPreviewCandidates.size <= MAX_TTS_PREVIEW_CANDIDATES && totalChars <= MAX_TTS_PREVIEW_BASE64_CHARS) break;
      this.ttsPreviewCandidates.delete(id);
      totalChars -= entry.tts.bytesBase64.length;
    }
  }

  async generateTtsAsset(
    rawReq: GenerateTtsAssetRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<StudioTtsAssetResult> {
    const req = GenerateTtsAssetRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    const ttsRequest: TtsGenerationRequest = {
      text: req.text,
      ...(req.providerId ? { providerId: req.providerId } : {}),
      ...(req.voice ? { voice: req.voice } : {}),
      ...(req.stylePrompt ? { stylePrompt: req.stylePrompt } : {}),
      ...(req.model ? { model: req.model } : {}),
      ...(req.speakers?.length ? { speakers: req.speakers } : {}),
    };
    const requestKey = sha256Hex(JSON.stringify(ttsRequest));

    if (!req.adoptIntoProject) {
      return this.trackMaintenanceOp(ctx, async ({ signal }) => {
        const tts = await this.synthesizeTts(ctx, ttsRequest, turnToken, signal);
        const previewCandidateId = randomUUID();
        const now = Date.now();
        this.ttsPreviewCandidates.set(previewCandidateId, {
          projectSessionId: ctx.projectSessionId, requestKey,
          expiresAt: now + TTS_PREVIEW_TTL_MS, tts: { ...tts },
        });
        this.pruneTtsPreviewCandidates(now);
        return { tts, previewCandidateId };
      });
    }

    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before adopting TTS asset: ${ctx.repairReason ?? "unknown"}`);
    }
    // Pre-validate requested outputPath BEFORE calling any external speech provider
    resolveSafeTtsOutputPath(
      req.outputPath,
      req.slotId,
      req.text,
      req.voice ?? "speech",
      "audio/wav",
    );

    return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const latestProj = ctx.ledger.getProject(ctx.project.projectId);
      if (!latestProj) throw new Error("Project missing from ledger");
      const currentRev = latestProj.pointers.previewRev;
      const currentCas = latestProj.pointers.casVersion;
      if (req.expectedRevision !== undefined && (currentRev ?? 0) !== req.expectedRevision) {
        throw new LedgerConflictError(
          `Stale revision before TTS adoption (expected rev=${req.expectedRevision}, current rev=${String(currentRev)})`,
        );
      }
      if (req.expectedCasVersion !== undefined && currentCas !== req.expectedCasVersion) {
        throw new LedgerConflictError(
          `Stale CAS version before TTS adoption (expected cas=${req.expectedCasVersion}, current cas=${currentCas})`,
        );
      }

      this.pruneTtsPreviewCandidates(Date.now());
      const id = req.previewCandidateId;
      const cached = id ? this.ttsPreviewCandidates.get(id) : undefined;
      const reusePreview = id !== undefined && cached !== undefined &&
        cached.projectSessionId === ctx.projectSessionId && cached.requestKey === requestKey;
      if (reusePreview) {
        this.ttsPreviewCandidates.delete(id);
        this.ttsPreviewCandidates.set(id, cached);
      }
      const tts = reusePreview ? { ...cached.tts }
        : await this.synthesizeTts(ctx, ttsRequest, turnToken, abortController.signal);
      const audioBytes = Buffer.from(tts.bytesBase64, "base64");

      const outputPath = resolveSafeTtsOutputPath(
        req.outputPath,
        req.slotId,
        req.text,
        req.voice ?? tts.voice ?? "speech",
        tts.mediaType,
      );

      const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      const preservedSnap =
        (sync && sync.previewRev !== null
          ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev)
          : null) ?? makeInitialEmptySessionSnapshot();
      const audioHash = sha256Hex(audioBytes);
      const summary = `合成语音素材 ${outputPath} (${tts.voice}, ${tts.durationSec.toFixed(1)}s)`;

      const ttsAdoptSession: CodingSession = {
        adapterKind: preservedSnap.adapterKind,
        async run(runReq, onEvent) {
          const ops = createRestrictedWorkspaceOps(runReq.workspaceDir);
          abortController.signal.throwIfAborted();
          await ops.writeBytes(outputPath, audioBytes, { maxFileBytes: MAX_TTS_AUDIO_BYTES });

          if (req.slotId) {
            let manifestExists = true;
            try {
              await ops.readText("src/assets.manifest.json");
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === "ENOENT") {
                manifestExists = false;
              } else {
                throw err;
              }
            }
            if (manifestExists) {
              await ops.updateJsonFile("src/assets.manifest.json", (parsed) => {
                const manifest = AssetsManifestSchema.parse(parsed);
                const idx = manifest.slots.findIndex(
                  (slot) => slot.slotId === req.slotId && slot.kind === "audio",
                );
                if (idx < 0) return manifest;
                const prev = manifest.slots[idx]!;
                const nextSlots = [...manifest.slots];
                nextSlots[idx] = {
                  ...prev,
                  adoptedPath: outputPath,
                  adoptedHash: audioHash,
                  provenance: {
                    source: "generated",
                    license: "ai-generated",
                    provider: tts.provider,
                    model: tts.model,
                    prompt: req.text.slice(0, 400),
                  },
                };
                return AssetsManifestSchema.parse({
                  ...manifest,
                  slots: nextSlots,
                });
              });
            }
          }

          onEvent?.({
            type: "asset_generated",
            attemptId: runReq.attemptId,
            assetId: req.slotId ?? path.posix.basename(outputPath),
            filename: outputPath,
            mediaType: tts.mediaType,
            source: tts.provider === "google" || tts.provider === "gemini-tts" ? "gemini-tts" : "ai-speech",
            prompt: req.text.slice(0, 240),
            timestamp: new Date().toISOString(),
          });

          return {
            attemptId: runReq.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: summary,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: tts.costUsd,
            provider: tts.provider,
            modelId: tts.model,
            snapshot: preservedSnap,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return preservedSnap;
        },
        async restore() {},
      };

      const expectedRevision = req.expectedRevision ?? (currentRev ?? 0);
      const expectedCasVersion = req.expectedCasVersion ?? currentCas;
      const isInitialCreate = expectedRevision === 0;
      const turnResult = await this.runOrchestratedTurn({
        ctx,
        kind: isInitialCreate ? "create" : "edit",
        turnToken,
        abortController,
        sessionOverride: ttsAdoptSession,
        maxAiRepairRounds: 0,
        command: isInitialCreate
          ? {
              commandId: `studio-tts-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: 0,
              expectedCasVersion,
              workerEpoch: latestProj.pointers.workerEpoch,
              kind: "create",
              prompt: summary,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            }
          : {
              commandId: `studio-tts-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision,
              expectedCasVersion,
              workerEpoch: latestProj.pointers.workerEpoch,
              kind: "edit",
              prompt: summary,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            },
      });
      return { tts, outputPath, turnResult, ...(reusePreview ? { previewCandidateId: id } : {}) };
    });
  }

  async checkWorkspacePixelArt(
    rawReq: CheckWorkspacePixelArtRequest,
  ): Promise<PixelArtCheckReport & { path: string }> {
    const req = CheckWorkspacePixelArtRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const safePath = assertSafeRelativePosixPath(req.relPath);
    if (!safePath.toLowerCase().endsWith(".png")) {
      throw new Error(`Pixel-art inspection supports PNG files only (got "${safePath}")`);
    }
    if (safePath.startsWith(".pressmake/") || safePath === ".pressmake" || safePath.startsWith("node_modules/")) {
      throw new Error(`Pixel-art inspection targets a protected directory: "${safePath}"`);
    }
    return this.trackMaintenanceOp(ctx, async (abortController) => {
      abortController.signal.throwIfAborted();
      const ops = createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir);
      return checkPixelArtInWorkspace(ops, safePath, {
        ...(req.expectedWidth !== undefined ? { width: req.expectedWidth } : {}),
        ...(req.expectedHeight !== undefined ? { height: req.expectedHeight } : {}),
        ...(req.maxColors !== undefined ? { maxColors: req.maxColors } : {}),
        ...(req.outlineHex !== undefined ? { outlineHex: req.outlineHex } : {}),
        ...(req.baselineRow !== undefined ? { baselineRow: req.baselineRow } : {}),
      });
    });
  }

  async processWorkspaceImage(
    rawReq: ProcessWorkspaceImageRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<StudioImageProcessResult> {
    const req = ProcessWorkspaceImageRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before processing image: ${ctx.repairReason ?? "unknown"}`);
    }
    const safeInput = assertSafeRelativePosixPath(req.inputPath);
    if (!/\.(?:png|jpe?g|webp)$/i.test(safeInput)) {
      throw new Error(`Image workshop inputPath must end with .png, .jpg, .jpeg, or .webp (got "${safeInput}")`);
    }
    if (safeInput.startsWith(".pressmake/") || safeInput === ".pressmake" || safeInput.startsWith("node_modules/")) {
      throw new Error(`Image workshop inputPath targets a protected directory: "${safeInput}"`);
    }
    const safeOutput = req.outputPath !== undefined ? assertTrackedSourcePath(req.outputPath) : undefined;
    if (safeOutput !== undefined && !safeOutput.toLowerCase().endsWith(".png")) {
      throw new Error(`Image workshop outputPath must end with .png (got "${safeOutput}")`);
    }
    const safeOutputDir = req.outputDir !== undefined ? assertTrackedSourcePath(req.outputDir) : undefined;
    const safeAtlasPath = req.atlasPath !== undefined ? assertTrackedSourcePath(req.atlasPath) : undefined;
    if (safeAtlasPath !== undefined && !safeAtlasPath.toLowerCase().endsWith(".json")) {
      throw new Error(`Image workshop atlasPath must end with .json (got "${safeAtlasPath}")`);
    }
    if (req.op === "grid_split") {
      const dir = safeOutputDir ?? path.posix.dirname(safeInput);
      if (dir !== ".") assertTrackedSourcePath(dir);
    } else if (safeOutput === undefined) {
      const effectiveOut = safeInput.toLowerCase().endsWith(".png")
        ? safeInput
        : safeInput.replace(/\.(?:jpe?g|webp)$/i, ".png");
      assertTrackedSourcePath(effectiveOut);
    }

    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    const opLabels: Record<ProcessWorkspaceImageRequest["op"], string> = {
      bg_remove: "抠图去背景",
      trim: "自动裁边",
      crop: "裁切图片",
      resize: "调整尺寸",
      grid_split: "雪碧图切帧",
      fix_pixel_art: "像素画修复",
    };
    const summary = `工坊${opLabels[req.op]} ${safeOutput ?? safeInput}`;

    return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const latestProj = ctx.ledger.getProject(ctx.project.projectId);
      if (!latestProj) throw new Error("Project missing from ledger");
      const currentRev = latestProj.pointers.previewRev;
      const currentCas = latestProj.pointers.casVersion;
      if ((currentRev ?? 0) !== req.expectedRevision) {
        throw new LedgerConflictError(
          `Stale revision before image workshop op (expected rev=${req.expectedRevision}, current rev=${String(currentRev)})`,
        );
      }
      if (currentCas !== req.expectedCasVersion) {
        throw new LedgerConflictError(
          `Stale CAS version before image workshop op (expected cas=${req.expectedCasVersion}, current cas=${currentCas})`,
        );
      }

      const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      const preservedSnap =
        (sync && sync.previewRev !== null
          ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev)
          : null) ?? makeInitialEmptySessionSnapshot();

      let processResult: Record<string, unknown> | undefined;
      const workshopSession: CodingSession = {
        adapterKind: preservedSnap.adapterKind,
        async run(runReq) {
          const ops = createRestrictedWorkspaceOps(runReq.workspaceDir);
          abortController.signal.throwIfAborted();
          const res = await processImageInWorkspace(ops, {
            op: req.op,
            inputPath: safeInput,
            ...(safeOutput !== undefined ? { outputPath: safeOutput } : {}),
            ...(safeOutputDir !== undefined ? { outputDir: safeOutputDir } : {}),
            ...(req.prefix !== undefined ? { prefix: req.prefix } : {}),
            ...(req.tolerance !== undefined ? { tolerance: req.tolerance } : {}),
            ...(req.keyColorHex !== undefined ? { keyColorHex: req.keyColorHex } : {}),
            ...(req.feather !== undefined ? { feather: req.feather } : {}),
            ...(req.padding !== undefined ? { padding: req.padding } : {}),
            ...(req.x !== undefined ? { x: req.x } : {}),
            ...(req.y !== undefined ? { y: req.y } : {}),
            ...(req.width !== undefined ? { width: req.width } : {}),
            ...(req.height !== undefined ? { height: req.height } : {}),
            ...(req.interpolation !== undefined ? { interpolation: req.interpolation } : {}),
            ...(req.cols !== undefined ? { cols: req.cols } : {}),
            ...(req.rows !== undefined ? { rows: req.rows } : {}),
            ...(req.skipEmpty !== undefined ? { skipEmpty: req.skipEmpty } : {}),
            ...(req.emitAtlasJson !== undefined ? { emitAtlasJson: req.emitAtlasJson } : {}),
            ...(safeAtlasPath !== undefined ? { atlasPath: safeAtlasPath } : {}),
            ...(req.targetWidth !== undefined ? { targetWidth: req.targetWidth } : {}),
            ...(req.targetHeight !== undefined ? { targetHeight: req.targetHeight } : {}),
            ...(req.mergeDistance !== undefined ? { mergeDistance: req.mergeDistance } : {}),
            ...(req.preserveScale !== undefined ? { preserveScale: req.preserveScale } : {}),
          }, abortController.signal);
          processResult = res;

          return {
            attemptId: runReq.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: summary,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            provider: preservedSnap.provider,
            modelId: preservedSnap.modelId,
            snapshot: preservedSnap,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return preservedSnap;
        },
        async restore() {},
      };

      const isInitialCreate = req.expectedRevision === 0;
      const turnResult = await this.runOrchestratedTurn({
        ctx,
        kind: isInitialCreate ? "create" : "edit",
        turnToken,
        abortController,
        sessionOverride: workshopSession,
        maxAiRepairRounds: 0,
        command: isInitialCreate
          ? {
              commandId: `studio-img-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: 0,
              expectedCasVersion: req.expectedCasVersion,
              workerEpoch: latestProj.pointers.workerEpoch,
              kind: "create",
              prompt: summary,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            }
          : {
              commandId: `studio-img-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: req.expectedRevision,
              expectedCasVersion: req.expectedCasVersion,
              workerEpoch: latestProj.pointers.workerEpoch,
              kind: "edit",
              prompt: summary,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            },
      });
      return {
        ...turnResult,
        ...(processResult ? { processResult } : {}),
      };
    });
  }

  async synthesizeProceduralAudio(
    rawReq: SynthesizeProceduralAudioRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<StudioProceduralAudioResult> {
    const req = SynthesizeProceduralAudioRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const synthParams = {
      preset: req.preset,
      ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}),
      ...(req.frequencyHz !== undefined ? { frequencyHz: req.frequencyHz } : {}),
      ...(req.volume !== undefined ? { volume: req.volume } : {}),
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
    };

    if (!req.adoptIntoProject) {
      return this.trackMaintenanceOp(ctx, async (abortController) => {
        abortController.signal.throwIfAborted();
        const synth = synthesizeProceduralWavBuffer(synthParams);
        return {
          wavDataUrl: `data:audio/wav;base64,${synth.wavBuffer.toString("base64")}`,
          preset: synth.preset,
          durationSec: synth.durationSec,
          sampleRate: synth.sampleRate,
          bytes: synth.bytes,
        };
      });
    }

    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before adopting procedural audio: ${ctx.repairReason ?? "unknown"}`);
    }
    const { expectedRevision, expectedCasVersion } = req;
    if (expectedRevision === undefined || expectedCasVersion === undefined) {
      throw new Error("Procedural audio adoption requires expectedRevision and expectedCasVersion");
    }
    const outputPath = resolveSafeProceduralAudioOutputPath(req.outputPath, req.preset);
    const turnToken = req.turnToken ?? turnOpts?.turnToken;

    return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const latestProj = ctx.ledger.getProject(ctx.project.projectId);
      if (!latestProj) throw new Error("Project missing from ledger");
      const currentRev = latestProj.pointers.previewRev;
      const currentCas = latestProj.pointers.casVersion;
      if ((currentRev ?? 0) !== expectedRevision) {
        throw new LedgerConflictError(
          `Stale revision before procedural audio adoption (expected rev=${req.expectedRevision}, current rev=${String(currentRev)})`,
        );
      }
      if (currentCas !== expectedCasVersion) {
        throw new LedgerConflictError(
          `Stale CAS version before procedural audio adoption (expected cas=${req.expectedCasVersion}, current cas=${currentCas})`,
        );
      }

      abortController.signal.throwIfAborted();
      const synth = synthesizeProceduralWavBuffer(synthParams);
      const audioHash = sha256Hex(synth.wavBuffer);
      const wavDataUrl = `data:audio/wav;base64,${synth.wavBuffer.toString("base64")}`;

      const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      const preservedSnap =
        (sync && sync.previewRev !== null
          ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev)
          : null) ?? makeInitialEmptySessionSnapshot();
      const summary = `合成程序化音效 ${outputPath} (${synth.preset}, ${synth.durationSec.toFixed(2)}s)`;

      const synthSession: CodingSession = {
        adapterKind: preservedSnap.adapterKind,
        async run(runReq) {
          const ops = createRestrictedWorkspaceOps(runReq.workspaceDir);
          abortController.signal.throwIfAborted();
          const manifestPath = "src/assets.manifest.json";
          let manifest: AssetsManifest | undefined;
          try {
            manifest = AssetsManifestSchema.parse(JSON.parse(await ops.readText(manifestPath)));
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
          if (req.slotId !== undefined && !manifest?.slots.some((slot) => slot.slotId === req.slotId && slot.kind === "audio")) {
            throw new Error(`Slot "${req.slotId}" must identify an existing audio slot in ${manifestPath}`);
          }

          abortController.signal.throwIfAborted();
          await ops.writeBytes(outputPath, synth.wavBuffer, { maxFileBytes: 16 * 1024 * 1024 });
          if (manifest) {
            let changed = false;
            const slots = manifest.slots.map((slot) => {
              if (slot.kind !== "audio" || (slot.slotId !== req.slotId && slot.adoptedPath !== outputPath)) return slot;
              changed = true;
              return {
                ...slot,
                adoptedPath: outputPath,
                adoptedHash: audioHash,
                provenance: {
                  source: "procedural" as const,
                  license: "cc0-procedural",
                  provider: "pressmake-synth",
                  prompt: `preset:${synth.preset}`,
                },
              };
            });
            if (changed) {
              await ops.writeText(manifestPath, `${JSON.stringify({ ...manifest, slots }, null, 2)}\n`);
            }
          }

          return {
            attemptId: runReq.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: summary,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            provider: preservedSnap.provider,
            modelId: preservedSnap.modelId,
            snapshot: preservedSnap,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return preservedSnap;
        },
        async restore() {},
      };

      const isInitialCreate = expectedRevision === 0;
      const turnResult = await this.runOrchestratedTurn({
        ctx,
        kind: isInitialCreate ? "create" : "edit",
        turnToken,
        abortController,
        sessionOverride: synthSession,
        maxAiRepairRounds: 0,
        command: isInitialCreate
          ? {
              commandId: `studio-sfx-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: 0,
              expectedCasVersion,
              workerEpoch: latestProj.pointers.workerEpoch,
              kind: "create",
              prompt: summary,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            }
          : {
              commandId: `studio-sfx-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision,
              expectedCasVersion,
              workerEpoch: latestProj.pointers.workerEpoch,
              kind: "edit",
              prompt: summary,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            },
      });
      return {
        wavDataUrl,
        preset: synth.preset,
        durationSec: synth.durationSec,
        sampleRate: synth.sampleRate,
        bytes: synth.bytes,
        outputPath,
        committed: turnResult.committed,
        ...(turnResult.revision ? { revision: turnResult.revision } : {}),
        ...(turnResult.workspaceSyncPending ? { workspaceSyncPending: true } : {}),
        turnResult,
        ...(turnResult.errorMessage ? { errorMessage: turnResult.errorMessage } : {}),
      };
    });
  }

  async convertBlendToGlb(rawReq: ConvertBlendToGlbRequest): Promise<StudioAssetWriteResult<ConvertBlendToGlbResult>> {
    const req = ConvertBlendToGlbRequestSchema.parse(rawReq);
    const inputRelPath = assertTrackedSourcePath(req.inputRelPath);
    const outputRelPath = assertTrackedSourcePath(req.outputRelPath);
    if (!/\.blend$/i.test(inputRelPath) || !/\.glb$/i.test(outputRelPath)) {
      throw new Error("Blender conversion requires a tracked .blend input and .glb output");
    }
    return this.runVerifiedAssetWrite(req, `Convert ${inputRelPath} to ${outputRelPath}`, async (workspaceDir, signal) => {
      const ops = createRestrictedWorkspaceOps(workspaceDir);
      const manifestPath = "src/assets.manifest.json";
      let manifest: AssetsManifest | null = null;
      let matchingModelSlots: AssetsManifest["slots"] = [];
      let previousGlbBytes: Buffer | null = null;
      try {
        manifest = AssetsManifestSchema.parse(JSON.parse(await ops.readText(manifestPath)));
        matchingModelSlots = manifest.slots.filter(
          (slot) => slot.kind === "model3d" && slot.adoptedPath.toLowerCase() === outputRelPath.toLowerCase(),
        );
        if (matchingModelSlots.length > 0) {
          previousGlbBytes = await ops.readBytes(outputRelPath, { maxFileBytes: MAX_MODEL3D_FILE_BYTES, signal }).catch(() => null);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const result = await convertBlendToGlb({
        workspaceDir, inputRelPath, outputRelPath, signal,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      });
      if (result.inspection.fileBytes > MAX_MODEL3D_FILE_BYTES) {
        throw new Error(`Converted GLB exceeds the ${MAX_MODEL3D_FILE_BYTES}-byte 3D model limit`);
      }
      if (manifest && matchingModelSlots.length > 0) {
        if (previousGlbBytes) {
          const beforeInspection = inspectGlbBuffer(previousGlbBytes, { maxFileBytes: MAX_MODEL3D_FILE_BYTES, signal });
          if (beforeInspection.valid && !beforeInspection.skinCount && !beforeInspection.animationCount && !beforeInspection.jointCount) {
            assertModelSlotFit(beforeInspection, result.inspection);
          }
        }
        const nextBytes = await ops.readBytes(outputRelPath, { maxFileBytes: MAX_MODEL3D_FILE_BYTES, signal });
        const nextHash = sha256Hex(nextBytes);
        const matchIds = new Set(matchingModelSlots.map((slot) => slot.slotId));
        const slots = manifest.slots.map((slot) =>
          matchIds.has(slot.slotId)
            ? {
                ...slot,
                adoptedHash: nextHash,
                provenance: { source: "user-upload" as const, license: "See the source .blend file" },
              }
            : slot,
        );
        await ops.writeText(manifestPath, `${JSON.stringify({ ...manifest, slots }, null, 2)}\n`);
      }
      let credits: string | null = null;
      try {
        credits = (await ops.readBytes("CREDITS.md", { maxFileBytes: MAX_MANUAL_EDIT_BYTES, signal })).toString("utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const updated = upsertCreditsMarkdown(credits, {
        targetPath: outputRelPath, sourceId: `blend:${inputRelPath}`,
        attribution: { license: "See the source .blend file" },
      });
      if (updated !== credits) await ops.writeBytes("CREDITS.md", Buffer.from(updated, "utf8"), { maxFileBytes: MAX_MANUAL_EDIT_BYTES, signal });
      return result;
    });
  }

  async useAssetFromLibrary(rawReq: UseAssetFromLibraryRequest): Promise<StudioAssetWriteResult<UseAssetFromLibraryResult>> {
    const req = UseAssetFromLibraryRequestSchema.parse(rawReq);
    const targetPath = assertTrackedSourcePath(req.targetPath);
    const sourcePath = req.assetId.slice(req.assetId.indexOf(":") + 1);
    const kind = classifyLibraryAssetKind(sourcePath);
    if (!kind || path.posix.extname(sourcePath).toLowerCase() !== path.posix.extname(targetPath).toLowerCase()) {
      throw new Error("Library adoption requires a media destination with the source file extension");
    }
    return this.runVerifiedAssetWrite(req, `Adopt library asset at ${targetPath}`, async (workspaceDir, signal) => {
      const ops = createRestrictedWorkspaceOps(workspaceDir);
      if (kind === "model3d") {
        try {
          const modelSlots = AssetsManifestSchema.parse(JSON.parse(await ops.readText("src/assets.manifest.json"))).slots;
          if (modelSlots.some(slot => slot.kind === "model3d" && slot.adoptedPath.toLowerCase() === targetPath.toLowerCase())) {
            throw new Error("素材库导入不能覆盖已经接入游戏的模型，请使用该模型的替换入口");
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
      return useAssetFromLibrary(ops, {
        assetId: req.assetId, targetPath, libraryRoots: this.libraryRoots,
        writeCredits: true, defaultAttribution: { license: "Unspecified" },
      }, signal);
    });
  }

  private async runVerifiedAssetWrite<T>(
    req: Pick<ConvertBlendToGlbRequest, "projectId" | "projectSessionId" | "expectedRevision" | "expectedCasVersion" | "turnToken">,
    summary: string,
    stage: (workspaceDir: string, signal: AbortSignal) => Promise<T>,
    verifyArtifact?: (result: T, artifact: BuiltArtifact) => void,
  ): Promise<StudioAssetWriteResult<T>> {
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.needsRepair) throw new Error(`Project needs repair before editing assets: ${ctx.repairReason ?? "unknown"}`);
    if (this.activeTurnCtx || [...this.pendingWrites].some((write) => write.writesProject)) {
      throw new Error("Another project write is already in progress");
    }
    return this.trackProjectWrite(ctx, req.turnToken, async (abortController) => {
      const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      const latest = ctx.ledger.getProject(ctx.project.projectId);
      if (!latest || !sync) throw new Error("Project missing from ledger");
      if ((sync.previewRev ?? 0) !== req.expectedRevision || sync.casVersion !== req.expectedCasVersion) {
        throw new LedgerConflictError(
          `Stale revision/CAS before asset edit (expected rev=${req.expectedRevision}/cas=${req.expectedCasVersion}, current rev=${sync.previewRev ?? 0}/cas=${sync.casVersion})`,
        );
      }
      const snapshot = (sync.previewRev === null ? null : ctx.ledger.getSessionSnapshot(req.projectId, sync.previewRev))
        ?? makeInitialEmptySessionSnapshot();
      let assetResult: T | undefined;
      const sessionOverride: CodingSession = {
        adapterKind: snapshot.adapterKind,
        async run(runReq) {
          const signal = abortController.signal;
          signal.throwIfAborted();
          assetResult = await stage(runReq.workspaceDir, signal);
          return {
            attemptId: runReq.attemptId, disposition: "settled", settled: true, cancelled: false,
            finalText: summary, inputTokens: 0, outputTokens: 0, costUsd: 0,
            provider: snapshot.provider, modelId: snapshot.modelId, snapshot,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() { return snapshot; },
        async restore() {},
      };
      const command = {
        commandId: `studio-asset-${randomUUID()}`,
        projectId: req.projectId,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch: latest.pointers.workerEpoch,
        prompt: summary,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      };
      const kind = req.expectedRevision === 0 ? "create" : "edit";
      const result = await this.runOrchestratedTurn({
        ctx, kind, turnToken: req.turnToken, abortController, sessionOverride, maxAiRepairRounds: 0,
        ...(verifyArtifact ? { verifyCandidateArtifact: (artifact: BuiltArtifact) => {
          if (assetResult === undefined) throw new Error("Missing staged asset evidence");
          verifyArtifact(assetResult, artifact);
        } } : {}),
        command: kind === "create" ? { ...command, kind, expectedRevision: 0 }
          : { ...command, kind, expectedRevision: req.expectedRevision },
      });
      return { ...result, ...(result.committed && assetResult !== undefined ? { assetResult } : {}) };
    });
  }

  async generateProcedural3DProp(
    rawReq: GenerateProcedural3DPropRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<StudioProcedural3DPropResult> {
    const req = GenerateProcedural3DPropRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    const propParams = {
      preset: req.preset,
      ...(req.primaryHex !== undefined ? { primaryHex: req.primaryHex } : {}),
      ...(req.accentHex !== undefined ? { accentHex: req.accentHex } : {}),
      ...(req.scale !== undefined ? { scale: req.scale } : {}),
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
    };

    if (!req.adoptIntoProject) {
      return this.trackMaintenanceOp(ctx, async (abortController) => {
        abortController.signal.throwIfAborted();
        const prop = generateProceduralGlbBuffer(propParams);
        return {
          glbDataUrl: `data:model/gltf-binary;base64,${prop.glbBuffer.toString("base64")}`,
          preset: prop.preset,
          primaryHex: prop.primaryHex,
          accentHex: prop.accentHex,
          scale: prop.scale,
          seed: prop.seed,
          bytes: prop.bytes,
          report: prop.report,
        };
      });
    }

    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before adopting procedural 3D prop: ${ctx.repairReason ?? "unknown"}`);
    }
    const { expectedRevision, expectedCasVersion } = req;
    if (expectedRevision === undefined || expectedCasVersion === undefined) {
      throw new Error("Procedural 3D prop adoption requires expectedRevision and expectedCasVersion");
    }
    const outputPath = resolveSafeProcedural3DPropOutputPath(req.outputPath, req.preset);
    const turnToken = req.turnToken ?? turnOpts?.turnToken;

    return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const latestProj = ctx.ledger.getProject(ctx.project.projectId);
      if (!latestProj) throw new Error("Project missing from ledger");
      const currentRev = latestProj.pointers.previewRev;
      const currentCas = latestProj.pointers.casVersion;
      if ((currentRev ?? 0) !== expectedRevision) {
        throw new LedgerConflictError(
          `Stale revision before procedural 3D prop adoption (expected rev=${req.expectedRevision}, current rev=${String(currentRev)})`,
        );
      }
      if (currentCas !== expectedCasVersion) {
        throw new LedgerConflictError(
          `Stale CAS version before procedural 3D prop adoption (expected cas=${req.expectedCasVersion}, current cas=${currentCas})`,
        );
      }

      abortController.signal.throwIfAborted();
      const prop = generateProceduralGlbBuffer(propParams);
      const glbHash = sha256Hex(prop.glbBuffer);
      const glbDataUrl = `data:model/gltf-binary;base64,${prop.glbBuffer.toString("base64")}`;

      const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      const preservedSnap =
        (sync && sync.previewRev !== null
          ? ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev)
          : null) ?? makeInitialEmptySessionSnapshot();
      const summary = `生成程序化 3D 模型 ${outputPath} (${prop.preset}, ${prop.report.triangleCount} tris)`;
      let adoptedSlotPath: string | undefined;

      const propSession: CodingSession = {
        adapterKind: preservedSnap.adapterKind,
        async run(runReq) {
          const ops = createRestrictedWorkspaceOps(runReq.workspaceDir);
          abortController.signal.throwIfAborted();
          const manifestPath = "src/assets.manifest.json";
          let manifest: AssetsManifest | undefined;
          try {
            manifest = AssetsManifestSchema.parse(JSON.parse(await ops.readText(manifestPath)));
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
          const requestedSlot = manifest?.slots.find((slot) => slot.slotId === req.slotId && slot.kind === "model3d");
          if (req.slotId !== undefined && !requestedSlot) {
            throw new Error(`Slot "${req.slotId}" must identify an existing model3d slot in ${manifestPath}`);
          }

          abortController.signal.throwIfAborted();
          await ops.writeBytes(outputPath, prop.glbBuffer, { maxFileBytes: 16 * 1024 * 1024 });
          if (manifest) {
            const matches = new Set(await findModel3dSlotsAtPath(ops, manifest.slots, outputPath));
            if (requestedSlot) matches.add(requestedSlot);
            if (matches.size > 0) {
              // An atomic replacement via a case alias can keep the original name.
              // The build and asset server use the tracked file's actual spelling.
              const files = await listTrackedSourceFiles(runReq.workspaceDir, abortController.signal);
              const foldedPath = outputPath.toLowerCase();
              const adoptedPath = files.includes(outputPath)
                ? outputPath
                : files.find((file) => file.toLowerCase() === foldedPath);
              if (!adoptedPath) throw new Error(`Written 3D model "${outputPath}" is missing from tracked source`);
              const engineId = ctx.project.engineId;
              if ((engineId === "phaser-2d" || engineId === "three-3d") && !adoptedPath.startsWith("assets/")) {
                throw new Error(`Model slot path "${adoptedPath}" must be under the engine's served assets/ directory`);
              }
              const provenance = proceduralGlbProvenance(prop);
              const slots = manifest.slots.map((slot) => matches.has(slot)
                ? { ...slot, adoptedPath, adoptedHash: glbHash, provenance }
                : slot);
              await ops.writeText(manifestPath, `${JSON.stringify({ ...manifest, slots }, null, 2)}\n`);
              adoptedSlotPath = adoptedPath;
            }
          }

          return {
            attemptId: runReq.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: summary,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            provider: preservedSnap.provider,
            modelId: preservedSnap.modelId,
            snapshot: preservedSnap,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return preservedSnap;
        },
        async restore() {},
      };

      const isInitialCreate = expectedRevision === 0;
      const turnResult = await this.runOrchestratedTurn({
        ctx,
        kind: isInitialCreate ? "create" : "edit",
        turnToken,
        abortController,
        sessionOverride: propSession,
        verifyCandidateArtifact: (artifact) => {
          if (adoptedSlotPath === undefined) return;
          const candidateFile = artifact.manifest.files.find((file) => file.path === adoptedSlotPath);
          if (candidateFile?.sha256Hex !== glbHash) {
            throw new Error(`Model slot asset "${adoptedSlotPath}" must be present with the generated bytes in the built candidate artifact`);
          }
        },
        maxAiRepairRounds: 0,
        command: isInitialCreate
          ? {
              commandId: `studio-3d-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: 0,
              expectedCasVersion,
              workerEpoch: latestProj.pointers.workerEpoch,
              kind: "create",
              prompt: summary,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            }
          : {
              commandId: `studio-3d-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision,
              expectedCasVersion,
              workerEpoch: latestProj.pointers.workerEpoch,
              kind: "edit",
              prompt: summary,
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            },
      });
      return {
        glbDataUrl,
        preset: prop.preset,
        primaryHex: prop.primaryHex,
        accentHex: prop.accentHex,
        scale: prop.scale,
        seed: prop.seed,
        bytes: prop.bytes,
        report: prop.report,
        outputPath: adoptedSlotPath ?? outputPath,
        committed: turnResult.committed,
        ...(turnResult.revision ? { revision: turnResult.revision } : {}),
        ...(turnResult.workspaceSyncPending ? { workspaceSyncPending: true } : {}),
        turnResult,
        ...(turnResult.errorMessage ? { errorMessage: turnResult.errorMessage } : {}),
      };
    });
  }

  private async readAssetGenerationReferences(
    ctx: OpenProjectSession,
    sourceReference: AssetGenerationInput["sourceReference"],
    explicitReference: string | null,
    expectedDigest: string | null,
  ): Promise<MediaReferenceImage[]> {
    let bytes: Buffer | null = explicitReference ? Buffer.from(explicitReference, "base64") : null;
    if (sourceReference) {
      const originalSource = await ctx.store.openSourceSnapshot(sourceReference.sourceRev);
      bytes = await originalSource.readFile(sourceReference.path, MAX_LOCAL_IMPORT_BYTES);
    }
    if ((bytes ? sha256Hex(bytes) : null) !== expectedDigest) {
      throw new Error("Original image reference no longer matches the registered generation input");
    }
    if (!bytes) return [];
    const { mediaType } = probeImageBytes(bytes);
    return [{ role: "edit-source", mediaType, bytesBase64: bytes.toString("base64") }];
  }

  async generateAndAdoptAsset(
    rawReq: GenerateAndAdoptAssetRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult & { candidateId: string; idempotencyKey: string; previewDataUrl?: string }> {
    const req = GenerateAndAdoptAssetRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before generating asset: ${ctx.repairReason ?? "unknown"}`);
    }
    if ("previewCandidateId" in req) {
      const turnToken = req.turnToken ?? turnOpts?.turnToken;
      return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
        const pin = this.imagePreviewCandidates.get(req.previewCandidateId);
        if (!pin || pin.expiresAt <= Date.now() || pin.projectSessionId !== ctx.projectSessionId ||
            pin.expectedRevision !== req.expectedRevision || pin.expectedCasVersion !== req.expectedCasVersion) {
          throw new LedgerConflictError("贴图候选已过期或项目版本已变更，请重新生成");
        }
        const candidate = ctx.ledger.getAssetCandidate(req.previewCandidateId);
        if (!candidate || candidate.projectId !== ctx.project.projectId || candidate.slotId !== req.slotId ||
            candidate.status !== "ready") {
          throw new Error("贴图候选不属于这个素材槽，或已不可用");
        }
        const op = ctx.ledger.getAssetGenerationOp(ctx.project.projectId, candidate.providerAccountId, candidate.idempotencyKey);
        const project = ctx.ledger.getProject(ctx.project.projectId);
        if (!project || op?.candidateId !== candidate.candidateId) throw new Error("找不到贴图生成记录");
        const result = await this.commitGeneratedSlotCandidate({
          ctx, req, candidate, turnToken, abortController,
          logicalFingerprint: op.logicalFingerprint,
          workerEpoch: project.pointers.workerEpoch,
        });
        if (result.committed) this.imagePreviewCandidates.delete(candidate.candidateId);
        return { ...result, candidateId: candidate.candidateId, idempotencyKey: candidate.idempotencyKey };
      });
    }
    if (!this.mediaProviderFactory) {
      throw new Error("未配置生图引擎：请先在「设置 → 服务商」连接支持图片能力的服务商，即可一键生成游戏贴图。");
    }
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) throw new Error("Project missing from ledger");

    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    const idempotencyKey = req.idempotencyKey ?? `gen-${randomUUID().slice(0, 12)}`;
    let candidateId = "";
    let previewDataUrl: string | undefined;

    const turnRes = await this.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const { signal } = abortController;
      const handle = await this.mediaProviderFactory!({ turnToken });
      if (!handle) {
        throw new Error("当前未启用生图引擎：请先在「设置 → 服务商」连接支持图片能力的服务商。");
      }
      signal.throwIfAborted();

      const explicitRefClean = req.referenceImageBase64
        ? req.referenceImageBase64.trim().replace(/^data:image\/(?:png|jpeg|webp);base64,/i, "")
        : null;
      const explicitRefHash = explicitRefClean ? sha256Hex(Buffer.from(explicitRefClean, "base64")) : null;
      const logicalFingerprint = sha256Hex(
        JSON.stringify({
          projectId: ctx.project.projectId,
          slotId: req.slotId,
          prompt: req.prompt,
          ...(req.providerId ? { providerId: req.providerId } : {}),
          ...(req.modelId ? { modelId: req.modelId } : {}),
          useCurrentSlotAsReference: req.useCurrentSlotAsReference,
          explicitRefHash,
          ...(req.previewOnly ? {
            previewOnly: true,
            expectedRevision: req.expectedRevision,
            expectedCasVersion: req.expectedCasVersion,
          } : {}),
        }),
      );

      const adoptCommandBase = `studio-genadopt-${sha256Hex(
        `${ctx.project.projectId}:${handle.providerAccountId}:${idempotencyKey}`,
      ).slice(0, 24)}`;

      // 1. Check persisted idempotent operation record BEFORE calling external provider or re-reading mutated slot!
      const existingOp = ctx.ledger.getAssetGenerationOp(
        ctx.project.projectId,
        handle.providerAccountId,
        idempotencyKey,
      );
      if (existingOp) {
        if (existingOp.logicalFingerprint !== logicalFingerprint) {
          throw new CommandPayloadMismatchError(
            `Asset generation idempotencyKey "${idempotencyKey}" already registered with different payload fingerprint`,
          );
        }
        if (existingOp.completedResultJson && existingOp.candidateId) {
          candidateId = existingOp.candidateId;
          return JSON.parse(existingOp.completedResultJson) as TurnExecutionResult;
        }
      }

      // 1b. Crash-recovery guard: if a prior adopt_asset turn already committed in SQLite for this
      // exact idempotencyKey (e.g. process died right after commitVerifiedRevision before op receipt
      // was persisted), atomically backfill cost_ledger + completed_result_json and return it without
      // rejecting on stale CAS, committing a duplicate revision, or double-billing!
      const priorCommittedAdopt = ctx.ledger.getCommittedAttemptByCommandBase(
        ctx.project.projectId,
        adoptCommandBase,
      );
      if (priorCommittedAdopt && priorCommittedAdopt.committedRevision !== undefined) {
        const rev = ctx.ledger.getRevision(ctx.project.projectId, priorCommittedAdopt.committedRevision);
        const cand =
          (existingOp?.candidateId ? ctx.ledger.getAssetCandidate(existingOp.candidateId) : null) ??
          ctx.ledger.getAssetCandidateByKey(
            ctx.project.projectId,
            handle.providerAccountId,
            idempotencyKey,
          );
        candidateId = cand?.candidateId ?? existingOp?.candidateId ?? "";
        const recoveredRes: TurnExecutionResult = {
          attemptId: priorCommittedAdopt.attemptId,
          committed: true,
          replayed: true,
          keptRevision: priorCommittedAdopt.committedRevision,
          ...(rev ? { revision: rev } : {}),
        };
        if (candidateId) {
          const recoveredProvider = cand?.provider ?? existingOp?.provider ?? handle.provider.id;
          const recoveredModel = cand?.model ?? existingOp?.model ?? handle.modelName;
          ctx.ledger.recordAssetOpCompletion({
            projectId: ctx.project.projectId,
            providerAccountId: handle.providerAccountId,
            idempotencyKey,
            logicalFingerprint,
            slotId: req.slotId,
            candidateId,
            provider: recoveredProvider,
            model: recoveredModel,
            costUsd: existingOp?.costUsd ?? cand?.costUsd ?? 0,
            costEntry: {
              entryId: randomUUID(),
              projectId: ctx.project.projectId,
              attemptId: priorCommittedAdopt.attemptId,
              category: "image",
              provider: recoveredProvider,
              model: recoveredModel,
              inputTokens: 0,
              outputTokens: 0,
              costUsd: existingOp?.costUsd ?? cand?.costUsd ?? 0,
              succeeded: true,
              createdAt: new Date().toISOString(),
            },
            completedResultJson: JSON.stringify(recoveredRes),
          });
        }
        return recoveredRes;
      }

      // 2. Pre-validate CAS version, expected revision, and target slot BEFORE invoking any billed provider!
      const latestProj = ctx.ledger.getProject(ctx.project.projectId);
      if (!latestProj) throw new Error("Project missing from ledger");
      if (
        latestProj.pointers.previewRev !== req.expectedRevision ||
        latestProj.pointers.casVersion !== req.expectedCasVersion
      ) {
        throw new LedgerConflictError(
          `Stale revision/CAS before asset generation (expected rev=${req.expectedRevision}/cas=${req.expectedCasVersion}, current rev=${String(latestProj.pointers.previewRev)}/cas=${latestProj.pointers.casVersion})`,
        );
      }
      const { sourceRev } = this.resolveCurrentSourceRev(ctx);
      if (req.previewOnly) await this.verifyActiveWorkspace(ctx, sourceRev, signal);
      const source = await ctx.store.openSourceSnapshot(sourceRev);
      const manifestData = await source.readFile("src/assets.manifest.json", 16 * 1024 * 1024);
      const slot = manifestData && AssetsManifestSchema.parse(JSON.parse(manifestData.toString("utf8")))
        .slots.find((s) => s.slotId === req.slotId);
      if (!slot) {
        throw new Error(`Unknown asset slot "${req.slotId}" in src/assets.manifest.json`);
      }

      // 3. Reuse existing ready candidate if already generated for this idempotencyKey, else generate once!
      const opKey = {
        projectId: ctx.project.projectId,
        providerAccountId: handle.providerAccountId,
        idempotencyKey,
      };
      let candidate = existingOp ? ctx.ledger.getAssetCandidateByKey(
        opKey.projectId, opKey.providerAccountId, opKey.idempotencyKey,
      ) : null;
      if (!candidate || candidate.status !== "ready") {
        let op = existingOp;
        const recoverOnlyFingerprint = candidate && !op?.generationInput ? candidate.requestFingerprint : undefined;
        const slotAspectRatio = inferSlotAspectRatio(slot);
        const slotTransparentBackground = slot.kind !== "poster" && slot.kind !== "background";
        if (!op?.generationInput && !recoverOnlyFingerprint) {
          const constraints = await readDesignConstraintsFromSourceRev(ctx.store, sourceRev);
          const sourceReference = !explicitRefClean && req.useCurrentSlotAsReference && slot.adoptedPath
            ? { sourceRev, path: slot.adoptedPath }
            : undefined;
          const referenceDigest = sourceReference
            ? source.files.find((file) => file.path === sourceReference.path)?.sha256Hex
            : explicitRefHash;
          if (referenceDigest === undefined) throw new Error("Slot reference is missing from the committed source");
          signal.throwIfAborted();
          ctx.ledger.upsertAssetGenerationOp({
            ...opKey,
            logicalFingerprint,
            slotId: req.slotId,
            referenceDigest,
            generationInput: {
              effectivePrompt: buildSlotImagePrompt({
                basePrompt: req.prompt,
                slot,
                constraints,
                projectName: ctx.project.name,
              }),
              provider: handle.provider.id,
              model: handle.modelName,
              aspectRatio: slotAspectRatio,
              transparentBackground: slotTransparentBackground,
              ...(req.previewOnly ? { previewOnly: true } : {}),
              ...(sourceReference ? { sourceReference } : {}),
            },
            provider: handle.provider.id,
            model: handle.modelName,
          });
          op = ctx.ledger.getAssetGenerationOp(opKey.projectId, opKey.providerAccountId, opKey.idempotencyKey);
        }
        const input = op?.generationInput;
        if (!input && !recoverOnlyFingerprint) throw new Error("Missing registered image generation input");
        if (input && input.provider !== handle.provider.id) {
          throw new Error(`Resume this image job with its original provider (${input.provider})`);
        }
        const references = input ? await this.readAssetGenerationReferences(
          ctx, input.sourceReference, explicitRefClean, op!.referenceDigest,
        ) : [];
        signal.throwIfAborted();
        candidate = await generateCandidateAsset({
          projectId: opKey.projectId,
          provider: handle.provider,
          modelName: input?.model ?? handle.modelName,
          request: {
            slotId: req.slotId,
            prompt: input?.effectivePrompt ?? req.prompt,
            ...(req.providerId ? { providerId: req.providerId } : {}),
            ...(req.modelId ? { modelId: req.modelId } : {}),
            aspectRatio: input?.aspectRatio ?? slotAspectRatio,
            transparentBackground: input?.transparentBackground ?? slotTransparentBackground,
            references,
            providerAccountId: handle.providerAccountId,
            idempotencyKey,
          },
          ledger: ctx.ledger,
          store: ctx.store,
          signal,
          ...(recoverOnlyFingerprint ? { recoverOnlyFingerprint } : {}),
        });
        signal.throwIfAborted();
        if (candidate.status !== "ready") {
          throw new Error(candidate.errorMessage ?? `Asset generation ended with status="${candidate.status}"`);
        }
        ctx.ledger.upsertAssetGenerationOp({
          ...opKey,
          logicalFingerprint,
          slotId: req.slotId,
          candidateId: candidate.candidateId,
          provider: candidate.provider,
          model: candidate.model,
          costUsd: candidate.costUsd ?? 0,
        });
      }
      candidateId = candidate.candidateId;
      if (req.previewOnly) {
        const current = ctx.ledger.getProject(ctx.project.projectId);
        if (current?.pointers.previewRev !== req.expectedRevision || current.pointers.casVersion !== req.expectedCasVersion) {
          throw new LedgerConflictError("生成期间项目版本已变更，请在当前版本重新生成贴图");
        }
        if (!candidate.localPath || path.dirname(candidate.localPath) !== ctx.store.candidatesDir) {
          throw new Error("贴图候选路径无效");
        }
        const bytes = await createRestrictedWorkspaceOps(ctx.store.candidatesDir).readBytes(path.basename(candidate.localPath), {
          maxFileBytes: MAX_LOCAL_IMPORT_BYTES, signal,
        });
        if (sha256Hex(bytes) !== candidate.contentHash) throw new Error("贴图候选内容校验失败");
        const { mediaType } = probeImageBytes(bytes);
        previewDataUrl = `data:${mediaType};base64,${bytes.toString("base64")}`;
        const now = Date.now();
        for (const [id, pin] of this.imagePreviewCandidates) {
          if (pin.expiresAt <= now) this.imagePreviewCandidates.delete(id);
        }
        this.imagePreviewCandidates.delete(candidateId);
        this.imagePreviewCandidates.set(candidateId, {
          projectSessionId: ctx.projectSessionId, expectedRevision: req.expectedRevision,
          expectedCasVersion: req.expectedCasVersion, expiresAt: now + IMAGE_PREVIEW_TTL_MS,
        });
        while (this.imagePreviewCandidates.size > MAX_IMAGE_PREVIEW_CANDIDATES) {
          this.imagePreviewCandidates.delete(this.imagePreviewCandidates.keys().next().value!);
        }
        return { attemptId: candidateId, committed: false, keptRevision: req.expectedRevision };
      }
      return this.commitGeneratedSlotCandidate({
        ctx, req, candidate, turnToken, abortController, logicalFingerprint,
        workerEpoch: latestProj.pointers.workerEpoch,
      });
    });

    return { ...turnRes, candidateId, idempotencyKey, ...(previewDataUrl ? { previewDataUrl } : {}) };
  }

  private async commitGeneratedSlotCandidate(params: {
    ctx: OpenProjectSession;
    req: Pick<GenerateAndAdoptAssetRequest, "slotId" | "expectedRevision" | "expectedCasVersion">;
    candidate: AssetCandidate;
    logicalFingerprint: string;
    turnToken: string | undefined;
    abortController: AbortController;
    workerEpoch: number;
  }): Promise<TurnExecutionResult> {
    const { ctx, req, candidate, turnToken, abortController, workerEpoch, logicalFingerprint } = params;
    const projectId = ctx.project.projectId;
    const { providerAccountId, idempotencyKey, candidateId, provider, model } = candidate;
    const adoptCommandBase = `studio-genadopt-${sha256Hex(`${projectId}:${providerAccountId}:${idempotencyKey}`).slice(0, 24)}`;
    const commandId = ctx.ledger.getAttemptByCommandId(adoptCommandBase)
      ? `${adoptCommandBase}-r${randomUUID().slice(0, 8)}`
      : adoptCommandBase;
    const res = await this.runOrchestratedTurn({
      ctx, kind: "adopt_asset", turnToken, abortController,
      command: {
        commandId,
        projectId,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch,
        kind: "adopt_asset",
        adoptAsset: { slotId: req.slotId, candidateId },
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      },
    });

    ctx.ledger.recordAssetOpCompletion({
      projectId, providerAccountId, idempotencyKey, logicalFingerprint,
      slotId: req.slotId, candidateId, provider, model, costUsd: candidate.costUsd ?? 0,
      costEntry: {
        entryId: randomUUID(),
        projectId,
        attemptId: res.attemptId,
        category: "image",
        provider,
        model,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: candidate.costUsd ?? 0,
        succeeded: res.committed,
        createdAt: new Date().toISOString(),
      },
      completedResultJson: res.committed ? JSON.stringify(res) : null,
    });
    return res;
  }

  async adoptInlineGeneratedImage(
    rawReq: AdoptInlineGeneratedImageRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult> {
    const req = AdoptInlineGeneratedImageRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before adopting image: ${ctx.repairReason ?? "unknown"}`);
    }
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) throw new Error("Project missing from ledger");

    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
      const { signal } = abortController;
      const cleanB64 = req.dataBase64.trim().replace(/^data:image\/(?:png|jpeg|webp);base64,/i, "");
      const bytes = Buffer.from(cleanB64, "base64");
      if (bytes.length <= 0 || bytes.length > MAX_LOCAL_IMPORT_BYTES) {
        throw new Error(`Generated image size (${bytes.length}B) outside allowed 1B..${MAX_LOCAL_IMPORT_BYTES}B`);
      }
      signal.throwIfAborted();
      const verified = this.verifiedInlineImages.get(sha256Hex(bytes));
      if (!verified) {
        throw new Error(
          "Inline image digest was not produced by a verified AI turn in this session; use local asset import for user-supplied files",
        );
      }
      const candidate = await importLocalCandidateAsset({
        projectId: ctx.project.projectId,
        slotId: req.slotId,
        bytes,
        provenanceSource: {
          providerAccountId: "codex-inline",
          provider: verified.provider,
          model: verified.model,
        },
        ledger: ctx.ledger,
        store: ctx.store,
      });
      signal.throwIfAborted();

      return this.runOrchestratedTurn({
        ctx,
        kind: "adopt_asset",
        turnToken,
        abortController,
        command: {
          commandId: `studio-inline-adopt-${randomUUID().slice(0, 8)}`,
          projectId: ctx.project.projectId,
          expectedRevision: req.expectedRevision,
          expectedCasVersion: req.expectedCasVersion,
          workerEpoch: proj.pointers.workerEpoch,
          kind: "adopt_asset",
          adoptAsset: {
            slotId: req.slotId,
            candidateId: candidate.candidateId,
          },
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        },
      });
    });
  }

  async updateLockedRules(
    rawReq: UpdateLockedRulesRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult> {
    const req = UpdateLockedRulesRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before updating rules: ${ctx.repairReason ?? "unknown"}`);
    }
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) throw new Error("Project missing from ledger");

    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    const updateConstraints = (workspaceDir: string) => {
      const ops = createRestrictedWorkspaceOps(workspaceDir);
      return ops.updateJsonFile("design-constraints.json", (parsed) => {
        const current = DesignConstraintsSchema.parse(parsed);
        const next: DesignConstraints = { ...current, lockedRules: req.lockedRules };
        if (req.customInstructions !== undefined) {
          const instructions = req.customInstructions.trim();
          if (instructions) next.customInstructions = instructions;
          else delete next.customInstructions;
        }
        return DesignConstraintsSchema.parse(next);
      });
    };

    return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
      if (req.expectedRevision === 0) {
        return this.updateBlankProjectConstraints(ctx, req.expectedCasVersion, updateConstraints, abortController.signal);
      }
      const prior = ctx.ledger.getRevision(ctx.project.projectId, req.expectedRevision);
      const constraints = prior ? await readDesignConstraintsFromSourceRev(ctx.store, prior.sourceRev) : null;
      const baselineIds = constraints?.lockedRules.map((r) => r.id) ?? [];
      const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      const existingSnap =
        sync && sync.previewRev !== null
          ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ?? undefined)
          : undefined;
      const baseSession = createDeterministicStudioSession(existingSnap);
      const ruleUpdaterSession: CodingSession = {
        adapterKind: baseSession.adapterKind,
        async run(runReq) {
          await updateConstraints(runReq.workspaceDir);
          return {
            attemptId: runReq.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText:
              req.customInstructions !== undefined
                ? `Updated design constraints (${req.lockedRules.length} pinned rules & project instructions)`
                : `Updated locked design rules (${req.lockedRules.length} pinned)`,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            provider: "pressmake-local",
            modelId: "rule-pin",
            snapshot: await baseSession.exportSnapshot(),
          };
        },
        cancel: (id) => baseSession.cancel(id),
        awaitSettled: (id) => baseSession.awaitSettled(id),
        exportSnapshot: () => baseSession.exportSnapshot(),
        restore: (s) => baseSession.restore(s),
      };

      return this.runOrchestratedTurn({
        ctx,
        kind: "edit",
        turnToken,
        abortController,
        sessionOverride: ruleUpdaterSession,
        metadataOnly: true,
        authorizedRuleChangeIds: [...new Set([...baselineIds, ...req.lockedRules.map((r) => r.id)])],
        allowCustomInstructionsChange: req.customInstructions !== undefined,
        maxAiRepairRounds: 0,
        command: {
          commandId: `studio-rules-${randomUUID().slice(0, 8)}`,
          projectId: ctx.project.projectId,
          expectedRevision: req.expectedRevision,
          expectedCasVersion: req.expectedCasVersion,
          workerEpoch: proj.pointers.workerEpoch,
          kind: "edit",
          prompt: `Update pinned rules (${req.lockedRules.length})`,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        },
      });
    });
  }

  async updateArtDirection(
    rawReq: UpdateArtDirectionRequest,
    turnOpts?: { turnToken?: string },
  ): Promise<TurnExecutionResult> {
    const req = UpdateArtDirectionRequestSchema.parse(rawReq);
    const ctx = this.requireProject();
    this.assertNotClosing(ctx);
    this.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before updating Art Style Bible: ${ctx.repairReason ?? "unknown"}`);
    }
    const proj = ctx.ledger.getProject(ctx.project.projectId);
    if (!proj) throw new Error("Project missing from ledger");

    const turnToken = req.turnToken ?? turnOpts?.turnToken;
    const nextArtDirection: ArtDirection | null = req.artDirection
      ? { ...req.artDirection, updatedAt: new Date().toISOString() }
      : null;

    const updateConstraints = (workspaceDir: string) => {
      const ops = createRestrictedWorkspaceOps(workspaceDir);
      return ops.updateJsonFile("design-constraints.json", (parsed) => {
        const current = DesignConstraintsSchema.parse(parsed);
        const next: DesignConstraints = { ...current };
        if (nextArtDirection) {
          next.artDirection = nextArtDirection;
        } else {
          delete next.artDirection;
        }
        return DesignConstraintsSchema.parse(next);
      });
    };

    return this.trackProjectWrite(ctx, turnToken, async (abortController) => {
      if (req.expectedRevision === 0) {
        return this.updateBlankProjectConstraints(ctx, req.expectedCasVersion, updateConstraints, abortController.signal);
      }
      const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      const existingSnap =
        sync && sync.previewRev !== null
          ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ?? undefined)
          : undefined;
      const baseSession = createDeterministicStudioSession(existingSnap);
      const artUpdaterSession: CodingSession = {
        adapterKind: baseSession.adapterKind,
        async run(runReq) {
          await updateConstraints(runReq.workspaceDir);
          return {
            attemptId: runReq.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: nextArtDirection
              ? `Updated Art Style Bible (${nextArtDirection.presetId})`
              : "Cleared Art Style Bible",
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            provider: "pressmake-local",
            modelId: "art-bible",
            snapshot: await baseSession.exportSnapshot(),
          };
        },
        cancel: (id) => baseSession.cancel(id),
        awaitSettled: (id) => baseSession.awaitSettled(id),
        exportSnapshot: () => baseSession.exportSnapshot(),
        restore: (s) => baseSession.restore(s),
      };

      return this.runOrchestratedTurn({
        ctx,
        kind: "edit",
        turnToken,
        abortController,
        sessionOverride: artUpdaterSession,
        metadataOnly: true,
        allowArtDirectionChange: true,
        maxAiRepairRounds: 0,
        command: {
          commandId: `studio-artbible-${randomUUID().slice(0, 8)}`,
          projectId: ctx.project.projectId,
          expectedRevision: req.expectedRevision,
          expectedCasVersion: req.expectedCasVersion,
          workerEpoch: proj.pointers.workerEpoch,
          kind: "edit",
          prompt: nextArtDirection
            ? `Update Art Style Bible (${nextArtDirection.presetId})`
            : "Clear Art Style Bible",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        },
      });
    });
  }

  private async updateBlankProjectConstraints(
    ctx: OpenProjectSession,
    expectedCasVersion: number,
    updateConstraints: (workspaceDir: string) => Promise<unknown>,
    signal: AbortSignal,
  ): Promise<TurnExecutionResult> {
    const projectId = ctx.project.projectId;
    const { leaseId, workerEpoch } = ctx.ledger.acquireMaintenanceLease(projectId);
    let committedVersion: number | undefined;
    try {
      const sync = ctx.ledger.getProjectSyncState(projectId)!;
      if (sync.previewRev !== null || sync.casVersion !== expectedCasVersion ||
          !sync.baselineSourceRev) {
        throw new LedgerConflictError("Project baseline changed before saving instructions");
      }
      const previousSourceRev = sync.baselineSourceRev;
      await this.verifyActiveWorkspace(ctx, previousSourceRev, signal);
      const staged = await ctx.store.createIsolatedStagingFromSourceRev(previousSourceRev);
      try {
        await updateConstraints(staged.stagingWorkspace);
        signal.throwIfAborted();
        const { sourceRev } = await ctx.store.snapshotSource(staged.stagingWorkspace);
        if (sourceRev === previousSourceRev) return { attemptId: leaseId, committed: true, keptRevision: null };

        await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
          try {
            await ctx.store.restoreSource(sourceRev, ctx.canonicalWorkspaceDir, {
              beforeApply: async () => {
                await this.verifyActiveWorkspace(ctx, previousSourceRev, signal);
                signal.throwIfAborted();
                this.assertNotClosing(ctx);
                committedVersion = ctx.ledger.commitUpdatedBaseline({
                  projectId, leaseId, workerEpoch, expectedCasVersion, previousSourceRev, sourceRev,
                });
              },
            });
          } catch (err) {
            if (committedVersion === undefined && err instanceof SandboxViolationError) {
              await this.verifyActiveWorkspace(ctx, previousSourceRev, signal);
            }
            throw err;
          }
          ctx.ledger.completeWorkspaceSync({
            projectId, attemptId: leaseId, expectedWorkerEpoch: workerEpoch, expectedCasVersion: committedVersion!,
          });
        });
      } finally {
        await staged.cleanup().catch(() => {});
      }
      return { attemptId: leaseId, committed: true, keptRevision: null };
    } catch (err) {
      if (err instanceof WorkspaceEditConflictError) {
        const conflict = {
          attemptId: leaseId, keptRevision: null, workspaceConflict: err.workspaceConflict,
        };
        this.emit({
          type: "turn_failed", ...conflict, code: err.code, message: err.message, timestamp: new Date().toISOString(),
        }, leaseId);
        return { ...conflict, committed: false, errorCode: err.code, errorMessage: err.message };
      }
      if (committedVersion === undefined) throw err;
      return { attemptId: leaseId, committed: true, keptRevision: null, workspaceSyncPending: true };
    } finally {
      this.safeReleaseMaintenanceLease(ctx, leaseId);
    }
  }

  /**
   * Atomically binds lookPreset, worldTheme, and briefFidelity sceneAuditPolicy for a blank 3D
   * project created without an initial prompt on its first prompt turn so candidate playtest,
   * `<pressmake-look-spec>`, `project.json`, and `ledger.commitVerifiedRevision` share one trusted policy.
   */
  private async bindInitialBlankProjectPolicyForTurn(
    ctx: OpenProjectSession,
    prompt: string,
    artDirectionHint?: string,
    opts?: { expectedCasVersion?: number; signal?: AbortSignal },
  ): Promise<boolean> {
    opts?.signal?.throwIfAborted();
    const binding = resolveBlank3dProjectPolicyBinding({
      project: ctx.project,
      prompt,
      ...(artDirectionHint ? { artDirectionHint } : {}),
    });
    if (!binding.lookPreset && !binding.sceneAuditPolicy) return false;

    const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
    const projectJsonPath = path.join(ctx.canonicalWorkspaceDir, META_DIR_NAME, PROJECT_JSON);
    const tmpPath = `${projectJsonPath}.tmp-${randomUUID()}`;
    try {
      opts?.signal?.throwIfAborted();
      const current = ctx.ledger.getProject(ctx.project.projectId);
      const existingPolicy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
      if (
        !current ||
        current.skeletonId !== "blank" ||
        current.pointers.previewRev !== null ||
        (opts?.expectedCasVersion !== undefined && current.pointers.casVersion !== opts.expectedCasVersion) ||
        current.lookPreset !== undefined ||
        current.sceneAuditPolicy !== undefined ||
        existingPolicy?.profile.lookPreset !== undefined ||
        existingPolicy?.profile.sceneAuditPolicy !== undefined
      ) {
        return false;
      }
      const { pointers: _pointers, ...baseMeta } = current;
      const nextMeta: ProjectMeta = {
        ...baseMeta,
        ...(binding.archetypeId ? { archetypeId: binding.archetypeId } : {}),
        ...(binding.lookPreset ? { lookPreset: binding.lookPreset } : {}),
        ...(binding.worldTheme ? { worldTheme: binding.worldTheme } : {}),
        ...(binding.sceneAuditPolicy ? { sceneAuditPolicy: binding.sceneAuditPolicy } : {}),
      };
      const expectedSuiteVersion = existingPolicy?.expectedSuiteVersion ?? this.playtest.suiteVersion;
      const nextPolicy = {
        profile: ctx.engine.playtestProfile(nextMeta),
        expectedSuiteVersion,
      };
      await writeFile(tmpPath, `${JSON.stringify(nextMeta, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
      });
      opts?.signal?.throwIfAborted();
      this.assertNotClosing(ctx);
      const updated = ctx.ledger.bindInitialBlankProjectPolicy({
        projectId: ctx.project.projectId,
        projectPatch: {
          ...(binding.archetypeId ? { archetypeId: binding.archetypeId } : {}),
          ...(binding.lookPreset ? { lookPreset: binding.lookPreset } : {}),
          ...(binding.worldTheme ? { worldTheme: binding.worldTheme } : {}),
          ...(binding.sceneAuditPolicy ? { sceneAuditPolicy: binding.sceneAuditPolicy } : {}),
        },
        policy: nextPolicy,
        lease,
      });
      const { pointers: _updatedPointers, ...updatedMeta } = updated;
      ctx.project = updatedMeta;
      renameSync(tmpPath, projectJsonPath);
      return true;
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    } finally {
      this.safeReleaseMaintenanceLease(ctx, lease.leaseId);
    }
  }

  private async runOrchestratedTurn(params: {
    ctx: OpenProjectSession;
    kind: TurnCommandKind;
    turnToken: string | undefined;
    abortController: AbortController;
    onSqlCommitted?: () => void;
    sessionOverride?: CodingSession;
    manualEdits?: SubmitManualFileEditRequest["edits"];
    expectedLiveSourceRev?: string;
    verifyCandidateArtifact?: (artifact: BuiltArtifact) => void;
    metadataOnly?: boolean;
    authorizedRuleChangeIds?: readonly string[];
    allowCustomInstructionsChange?: boolean;
    allowArtDirectionChange?: boolean;
    skills?: readonly CodingSkill[];
    extraSystemPromptBlocks?: readonly string[];
    recordVisibleChat?: boolean;
    originalRequest?: string;
    stageScreenshotDataUrl?: string;
    userAttachments?: readonly UserPromptImageAttachment[];
    resumeFromCandidateSourceRev?: string;
    resumeCandidateBaseline?: FailedCandidateBaseline;
    resumeFailureContext?: ResumeFailureContext;
    maxAiRepairRounds?: number;
    effortMode?: TurnEffortMode;
    tryReuseVerifiedEvidence?: ExecuteTurnOptions["tryReuseVerifiedEvidence"];
    approvedPlanContext?: string;
    consumePlanId?: string;
    command: Parameters<TurnOrchestrator["execute"]>[0];
  }): Promise<TurnExecutionResult> {
    const { ctx, abortController } = params;
    this.assertNotClosing(ctx);
    abortController.signal.throwIfAborted();
    if (this.activeTurnCtx) {
      throw new Error(`Another turn (${this.activeTurnCtx.state.attemptId}) is already in progress`);
    }
    if (this.refreshBusyFlag(ctx)) {
      throw new Error(
        `Project "${ctx.project.projectId}" is currently locked by another running Press Make process`,
      );
    }

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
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

    const orch = new TurnOrchestrator({
      project: ctx.project,
      workspaceDir: ctx.canonicalWorkspaceDir,
      ledger: ctx.ledger,
      store: ctx.store,
      engine: ctx.engine,
      session: params.sessionOverride ?? createDeterministicStudioSession(existingSnap),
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
          } else if (ev.type === "ai_repair_started") {
            turnState.phase = "repairing";
          } else if (ev.type === "build_started") {
            turnState.phase = "building";
          } else if (ev.type === "playtest_started") {
            turnState.phase = "playtesting";
          } else if (ev.type === "playtest_finished") {
            turnState.phase = "committing";
          }
          this.emit(ev, ev.attemptId, ev.type === "turn_started" ? params.turnToken : undefined);
        },
        {
          signal: abortController.signal,
          verifyActiveWorkspace: (baseline) =>
            this.verifyActiveWorkspace(
              ctx,
              params.expectedLiveSourceRev ?? baseline,
              abortController.signal,
              params.manualEdits,
            ),
          ...(params.metadataOnly ? { metadataOnly: true } : {}),
          ...(params.verifyCandidateArtifact ? { verifyCandidateArtifact: params.verifyCandidateArtifact } : {}),
          ...(params.approvedPlanContext ? { approvedPlanContext: params.approvedPlanContext } : {}),
          ...(params.authorizedRuleChangeIds
            ? { authorizedRuleChangeIds: params.authorizedRuleChangeIds }
            : {}),
          ...(params.allowCustomInstructionsChange ? { allowCustomInstructionsChange: true } : {}),
          ...(params.allowArtDirectionChange ? { allowArtDirectionChange: true } : {}),
          ...(params.skills ? { skills: params.skills } : {}),
          ...(params.extraSystemPromptBlocks?.length
            ? { extraSystemPromptBlocks: params.extraSystemPromptBlocks }
            : {}),
          ...(params.originalRequest ? { originalRequest: params.originalRequest } : {}),
          ...(params.recordVisibleChat ? { recordVisibleChat: true } : {}),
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
          ...(params.tryReuseVerifiedEvidence
            ? { tryReuseVerifiedEvidence: params.tryReuseVerifiedEvidence }
            : {}),
        },
      )
      .then((res) => {
        if (!res.committed && res.failedDiagnosis?.candidateSourceRev) {
          this.recordFailedCandidateSourceRev(ctx, res.failedDiagnosis.candidateSourceRev);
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
        return res;
      })
      .finally(() => {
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

function deriveProjectPreviewPort(projectId: string): number {
  const digest = sha256Hex(`pressmake-preview-port:${projectId}`);
  const num = Number.parseInt(digest.slice(0, 8), 16);
  return 41000 + (num % 18000);
}

function lanIpv4Priority(ip: string): number {
  if (ip.startsWith("192.168.")) return 0;
  if (ip.startsWith("10.")) return 1;
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (parts[0] === 172 && parts[1] !== undefined && parts[1] >= 16 && parts[1] <= 31) return 2;
  if (!ip.startsWith("169.254.")) return 3;
  return 4;
}

function detectLanIpv4Addresses(): string[] {
  const ifaces = os.networkInterfaces();
  const candidates: string[] = [];
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      const fam = String(entry.family);
      if ((fam === "IPv4" || fam === "4") && !entry.internal && entry.address) {
        candidates.push(entry.address);
      }
    }
  }
  const unique = [...new Set(candidates)];
  unique.sort((a, b) => lanIpv4Priority(a) - lanIpv4Priority(b) || a.localeCompare(b));
  return unique.length > 0 ? unique : ["127.0.0.1"];
}

function resolveSafeTtsOutputPath(
  requestedPath: string | undefined,
  slotId: string | undefined,
  text: string,
  voice: string,
  mediaType: "audio/wav" | "audio/mpeg" = "audio/wav",
): string {
  const expectedExt = mediaType === "audio/mpeg" ? ".mp3" : ".wav";
  if (requestedPath && requestedPath.trim()) {
    const cleaned = requestedPath.trim();
    assertSafeRelativePosixPath(cleaned);
    const lower = cleaned.toLowerCase();
    if (!lower.endsWith(".wav") && !lower.endsWith(".mp3")) {
      throw new Error(`TTS outputPath must end with .wav or .mp3 (got "${cleaned}")`);
    }
    if (lower.startsWith(".pressmake/") || lower === ".pressmake" || lower.startsWith("node_modules/")) {
      throw new Error(`TTS outputPath targets a protected directory: "${cleaned}"`);
    }
    if (!lower.endsWith(expectedExt)) {
      const normalized = cleaned.replace(/\.(?:wav|mp3)$/i, expectedExt);
      assertSafeRelativePosixPath(normalized);
      return normalized;
    }
    return cleaned;
  }
  const rawBase = (slotId?.trim() || text.trim() || voice.trim())
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  const slug = rawBase || `${voice.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "voice"}-${Date.now().toString(36)}`;
  const candidate = `assets/audio/tts-${slug}${expectedExt}`;
  assertSafeRelativePosixPath(candidate);
  return candidate;
}

function resolveSafeProceduralAudioOutputPath(
  requestedPath: string | undefined,
  preset: AudioPresetId,
): string {
  if (requestedPath && requestedPath.trim()) {
    const cleaned = requestedPath.trim();
    const withExt = cleaned.toLowerCase().endsWith(".wav") ? cleaned : `${cleaned}.wav`;
    return assertTrackedSourcePath(withExt);
  }
  return assertTrackedSourcePath(`assets/audio/sfx-${preset}.wav`);
}

function resolveSafeProcedural3DPropOutputPath(
  requestedPath: string | undefined,
  preset: Prop3DPresetId,
): string {
  if (requestedPath && requestedPath.trim()) {
    const cleaned = requestedPath.trim();
    const ext = path.posix.extname(cleaned).toLowerCase();
    if (ext && ext !== ".glb") {
      throw new Error(`3D prop outputPath must end with .glb (got "${cleaned}")`);
    }
    const withExt = ext === ".glb" ? cleaned : `${cleaned}.glb`;
    return assertTrackedSourcePath(withExt);
  }
  return assertTrackedSourcePath(`assets/models/prop-${preset}.glb`);
}

function estimateTokensFromText(text: string): number {
  return Math.max(0, Math.ceil(text.length / 4));
}

function extractPiMessageSnippet(entry: Record<string, unknown>): string | null {
  if (entry.type === "compaction" && typeof entry.summary === "string" && entry.summary.trim()) {
    return `[历史压缩摘要] ${entry.summary.trim().slice(0, 260)}`;
  }
  if (entry.type !== "message") return null;
  const msg = entry.message as Record<string, unknown> | undefined;
  if (!msg || typeof msg !== "object") return null;
  const role = typeof msg.role === "string" ? msg.role : "unknown";
  if (role === "toolResult") {
    const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool";
    return `[工具:${toolName}${msg.isError ? "(error)" : ""}]`;
  }
  if (typeof msg.content === "string") {
    const text = msg.content.trim().replace(/\s+/g, " ");
    return text ? `[${role}] ${text.slice(0, 180)}` : null;
  }
  if (Array.isArray(msg.content)) {
    const textParts: string[] = [];
    for (const blk of msg.content) {
      if (!blk || typeof blk !== "object") continue;
      const b = blk as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        textParts.push(b.text.trim().replace(/\s+/g, " "));
      } else if (b.type === "toolCall" && typeof b.name === "string") {
        textParts.push(`调用工具 ${b.name}`);
      }
    }
    const joined = textParts.join(" ").trim();
    return joined ? `[${role}] ${joined.slice(0, 180)}` : null;
  }
  return null;
}

function compactPiSessionSnapshot(
  snap: Extract<SessionSnapshot, { adapterKind: "pi-sdk" }>,
  customInstructions?: string,
): { nextSnapshot?: SessionSnapshot; result: CompactChatSessionResult } {
  const entries = JSON.parse(snap.entriesJson) as Array<Record<string, unknown>>;
  const beforeEntries = entries.length;
  const estimatedTokensBefore = estimateTokensFromText(snap.entriesJson);

  if (beforeEntries <= 6) {
    return {
      result: {
        ok: true,
        adapterKind: "pi-sdk",
        beforeEntries,
        afterEntries: beforeEntries,
        summary: "当前对话上下文已经很精简（≤ 6 条记录），无需压缩。",
        estimatedTokensBefore,
        estimatedTokensAfter: estimatedTokensBefore,
      },
    };
  }

  const byId = new Map<string, Record<string, unknown>>();
  for (const e of entries) {
    if (typeof e.id === "string") byId.set(e.id, e);
  }
  let branch: Array<Record<string, unknown>> = [];
  if (snap.activeLeafId && byId.has(snap.activeLeafId)) {
    const seen = new Set<string>();
    let cur: string | null = snap.activeLeafId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const node = byId.get(cur);
      if (!node) break;
      branch.push(node);
      cur = typeof node.parentId === "string" ? node.parentId : null;
    }
    branch.reverse();
  } else {
    branch = [...entries];
  }

  // Keep latest essential metadata entries (model_change, thinking_level_change, session_info)
  const latestMetaByType = new Map<string, number>();
  for (let i = 0; i < branch.length; i++) {
    const t = String(branch[i]!.type ?? "");
    if (t === "model_change" || t === "thinking_level_change" || t === "session_info") {
      latestMetaByType.set(t, i);
    }
  }
  const essentialMetaIndices = new Set(latestMetaByType.values());
  const essentialMeta = branch.filter((_, i) => essentialMetaIndices.has(i));

  const messages = branch.filter((e) => e.type === "message");
  let splitIdx = Math.max(0, messages.length - 4);
  // Avoid starting kept messages on an orphaned toolResult whose assistant toolCall was dropped
  while (
    splitIdx < messages.length - 1 &&
    (messages[splitIdx]?.message as { role?: string } | undefined)?.role === "toolResult"
  ) {
    splitIdx += 1;
  }
  const keptMessages = messages.slice(splitIdx);
  const keptMessageIds = new Set(keptMessages.map((m) => String(m.id)));
  const droppedEntries = branch.filter(
    (e, i) => !essentialMetaIndices.has(i) && !keptMessageIds.has(String(e.id)),
  );

  const snippets: string[] = [];
  for (const dropped of droppedEntries) {
    const s = extractPiMessageSnippet(dropped);
    if (s) snippets.push(s);
  }
  const summaryLines: string[] = [
    `已压缩 ${droppedEntries.length} 条较早对话记录，保留最近 ${keptMessages.length} 条关键消息。`,
  ];
  if (customInstructions?.trim()) {
    summaryLines.push(`保留重点：${customInstructions.trim()}`);
  }
  if (snippets.length > 0) {
    summaryLines.push("关键历史摘要：");
    for (const s of snippets.slice(-8)) {
      summaryLines.push(`- ${s}`);
    }
  }
  const summary = summaryLines.join("\n").slice(0, 2400);

  const now = new Date().toISOString();
  const nextEntries: Array<Record<string, unknown>> = [];
  const usedIds = new Set<string>();
  let prevId: string | null = null;
  for (const entry of [...essentialMeta, ...keptMessages]) {
    const id = String(entry.id);
    usedIds.add(id);
    nextEntries.push({
      ...entry,
      parentId: prevId,
    });
    prevId = id;
  }

  let compactionId = `cmp-${randomUUID().slice(0, 8)}`;
  while (usedIds.has(compactionId)) {
    compactionId = `cmp-${randomUUID().slice(0, 8)}`;
  }
  const firstKeptEntryId = keptMessages.length > 0 ? String(keptMessages[0]!.id) : null;
  nextEntries.push({
    type: "compaction",
    id: compactionId,
    parentId: prevId,
    timestamp: now,
    summary,
    firstKeptEntryId,
    tokensBefore: estimatedTokensBefore,
  });

  const nextEntriesJson = JSON.stringify(nextEntries);
  const nextSnapshot = PiSessionSnapshotSchema.parse({
    ...snap,
    entriesJson: nextEntriesJson,
    activeLeafId: compactionId,
    savedAt: now,
  });
  const estimatedTokensAfter = estimateTokensFromText(nextEntriesJson);
  return {
    nextSnapshot,
    result: {
      ok: true,
      adapterKind: "pi-sdk",
      beforeEntries,
      afterEntries: nextEntries.length,
      summary,
      estimatedTokensBefore,
      estimatedTokensAfter,
    },
  };
}

function compactExternalCliSnapshot(
  snap: Extract<SessionSnapshot, { adapterKind: "claude-code" | "codex-cli" | "opencode" }>,
  targetRev: number,
  customInstructions?: string,
): { nextSnapshot: SessionSnapshot; result: CompactChatSessionResult } {
  const estimatedTokensBefore = estimateTokensFromText(snap.payloadJson);
  let beforeEntries = snap.cliSessionId ? 1 : 0;
  const snippets: string[] = [];

  try {
    const parsed = JSON.parse(snap.payloadJson) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (typeof parsed.summary === "string" && parsed.summary.trim()) {
        snippets.push(parsed.summary.trim().slice(0, 320));
      }
      const listCandidate =
        (Array.isArray(parsed.transcript) && parsed.transcript) ||
        (Array.isArray(parsed.messages) && parsed.messages) ||
        (Array.isArray(parsed.turns) && parsed.turns) ||
        (Array.isArray(parsed.history) && parsed.history) ||
        null;
      if (listCandidate) {
        beforeEntries = Math.max(beforeEntries, listCandidate.length);
        for (const item of listCandidate.slice(-8)) {
          if (typeof item === "string" && item.trim()) {
            snippets.push(item.trim().slice(0, 200));
          } else if (item && typeof item === "object") {
            const rec = item as Record<string, unknown>;
            const role = typeof rec.role === "string" ? `[${rec.role}] ` : "";
            const text =
              (typeof rec.content === "string" && rec.content) ||
              (typeof rec.text === "string" && rec.text) ||
              (typeof rec.prompt === "string" && rec.prompt) ||
              (typeof rec.summary === "string" && rec.summary) ||
              "";
            if (text.trim()) {
              snippets.push(`${role}${text.trim().replace(/\s+/g, " ").slice(0, 200)}`);
            }
          }
        }
      }
      if (typeof parsed.lastPrompt === "string" && parsed.lastPrompt.trim()) {
        snippets.push(`[lastPrompt] ${parsed.lastPrompt.trim().slice(0, 200)}`);
      }
    }
  } catch {
    if (snap.payloadJson.trim()) {
      snippets.push(snap.payloadJson.trim().slice(0, 240));
    }
  }

  const lines: string[] = [
    `已压缩 ${snap.adapterKind} 会话上下文，下一轮将以精简摘要开启干净线程（保留代码与版本历史）。`,
  ];
  if (customInstructions?.trim()) {
    lines.push(`保留重点：${customInstructions.trim()}`);
  }
  if (snippets.length > 0) {
    lines.push("提炼摘要：");
    for (const s of snippets.slice(-8)) {
      lines.push(`- ${s}`);
    }
  }
  const summary = lines.join("\n").slice(0, 2000);
  const now = new Date().toISOString();
  const nextPayloadJson = JSON.stringify({
    compacted: true,
    compactedAt: now,
    ...(targetRev > 0 ? { revision: targetRev } : {}),
    ...(customInstructions?.trim() ? { customInstructions: customInstructions.trim() } : {}),
    summary,
    transcript: [{ role: "assistant", text: summary, at: now }],
  });

  const nextSnapshot = ExternalCliSnapshotSchema.parse({
    formatVersion: 1,
    adapterKind: snap.adapterKind,
    provider: snap.provider,
    modelId: snap.modelId,
    restoreCapability: "transcript-only",
    cliSessionId: null,
    payloadJson: nextPayloadJson,
    activeLeafId: null,
    savedAt: now,
  });

  return {
    nextSnapshot,
    result: {
      ok: true,
      adapterKind: snap.adapterKind,
      beforeEntries,
      afterEntries: 1,
      summary,
      estimatedTokensBefore,
      estimatedTokensAfter: estimateTokensFromText(nextPayloadJson),
    },
  };
}

function compactMockSessionSnapshot(
  snap: Extract<SessionSnapshot, { adapterKind: "mock" }>,
  customInstructions?: string,
): { nextSnapshot?: SessionSnapshot; result: CompactChatSessionResult } {
  let entries: unknown[] = [];
  try {
    const parsed = JSON.parse(snap.entriesJson);
    if (Array.isArray(parsed)) entries = parsed;
  } catch {
    entries = [];
  }
  const beforeEntries = entries.length;
  const estimatedTokensBefore = estimateTokensFromText(snap.entriesJson);
  if (beforeEntries <= 6) {
    return {
      result: {
        ok: true,
        adapterKind: "mock",
        beforeEntries,
        afterEntries: beforeEntries,
        summary: "当前对话上下文已经很精简，无需压缩。",
        estimatedTokensBefore,
        estimatedTokensAfter: estimatedTokensBefore,
      },
    };
  }
  const kept = entries.slice(-4);
  const summary = [
    `已压缩 ${beforeEntries - kept.length} 条较早记录，保留最近 ${kept.length} 条记录。`,
    ...(customInstructions?.trim() ? [`保留重点：${customInstructions.trim()}`] : []),
  ].join("\n");
  const nextEntries = [{ type: "compaction", summary, timestamp: new Date().toISOString() }, ...kept];
  const nextEntriesJson = JSON.stringify(nextEntries);
  const nextSnapshot: SessionSnapshot = {
    ...snap,
    entriesJson: nextEntriesJson,
    savedAt: new Date().toISOString(),
  };
  return {
    nextSnapshot,
    result: {
      ok: true,
      adapterKind: "mock",
      beforeEntries,
      afterEntries: nextEntries.length,
      summary,
      estimatedTokensBefore,
      estimatedTokensAfter: estimateTokensFromText(nextEntriesJson),
    },
  };
}

interface CachedVerifiedCandidatePlaytest {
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

function canonicalProfileFingerprint(profile: PlaytestProfile): string {
  return canonicalJson(JSON.parse(JSON.stringify(profile)));
}

async function relocateVerifiedPlaytestEvidence(
  cached: CachedVerifiedCandidatePlaytest,
  targetEvidenceOutDir: string,
  targetEvidenceBaseDir: string,
): Promise<PlaytestEvidence | null> {
  try {
    const resolvedCacheEvDir = path.resolve(cached.evidenceDir);
    const resolvedCacheBaseDir = path.resolve(cached.evidenceBaseDir);
    const resolvedOrigEvDir = path.resolve(cached.origEvidenceDir);
    const resolvedTargetOutDir = path.resolve(targetEvidenceOutDir);
    const resolvedTargetBaseDir = path.resolve(targetEvidenceBaseDir);

    await mkdir(resolvedTargetOutDir, { recursive: true });

    const copiedPaths = new Map<string, string>();
    const copiedHashes = new Map<string, string>();

    const resolveCachedSource = (rawPath: string): { srcAbs: string; relInEvDir: string } | null => {
      if (!rawPath || typeof rawPath !== "string") return null;
      let relInEvDir: string;
      if (path.isAbsolute(rawPath)) {
        const fromOrig = path.relative(resolvedOrigEvDir, path.resolve(rawPath));
        if (fromOrig && !fromOrig.startsWith("..") && !path.isAbsolute(fromOrig)) {
          relInEvDir = fromOrig;
        } else {
          const fromCache = path.relative(resolvedCacheEvDir, path.resolve(rawPath));
          if (!fromCache || fromCache.startsWith("..") || path.isAbsolute(fromCache)) return null;
          relInEvDir = fromCache;
        }
      } else {
        const abs = path.resolve(resolvedCacheBaseDir, rawPath);
        const rel = path.relative(resolvedCacheEvDir, abs);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
        relInEvDir = rel;
      }
      const srcAbs = path.resolve(resolvedCacheEvDir, relInEvDir);
      const verifyRel = path.relative(resolvedCacheEvDir, srcAbs);
      if (!verifyRel || verifyRel.startsWith("..") || path.isAbsolute(verifyRel)) return null;
      return { srcAbs, relInEvDir: verifyRel };
    };

    const relocateFile = async (
      rawPath: string,
      expectedSha256Hex?: string,
    ): Promise<string | null> => {
      const located = resolveCachedSource(rawPath);
      if (!located) return null;
      const existingStored = copiedPaths.get(located.srcAbs);
      if (existingStored !== undefined) {
        if (expectedSha256Hex && copiedHashes.get(located.srcAbs) !== expectedSha256Hex) {
          return null;
        }
        return existingStored;
      }
      const destAbs = path.resolve(resolvedTargetOutDir, located.relInEvDir);
      const destRelInOut = path.relative(resolvedTargetOutDir, destAbs);
      if (!destRelInOut || destRelInOut.startsWith("..") || path.isAbsolute(destRelInOut)) {
        return null;
      }
      const bytes = await readFile(located.srcAbs);
      const actualHash = sha256Hex(bytes);
      if (expectedSha256Hex && actualHash !== expectedSha256Hex) {
        return null;
      }
      await mkdir(path.dirname(destAbs), { recursive: true });
      await writeFile(destAbs, bytes);
      const relToBase = path.relative(resolvedTargetBaseDir, destAbs);
      if (!relToBase || relToBase.startsWith("..") || path.isAbsolute(relToBase)) {
        return null;
      }
      const storedPosix = relToBase.split(path.sep).join("/");
      copiedPaths.set(located.srcAbs, storedPosix);
      copiedHashes.set(located.srcAbs, actualHash);
      return storedPosix;
    };

    const ev = structuredClone(cached.evidence);
    const nextContactSheets: string[] = [];
    for (const p of ev.contactSheetPaths) {
      const relocated = await relocateFile(p);
      if (!relocated) return null;
      nextContactSheets.push(relocated);
    }

    const nextAssertions = [];
    for (const a of ev.assertions) {
      if (a.screenshotPath) {
        const relocated = await relocateFile(a.screenshotPath);
        if (!relocated) return null;
        nextAssertions.push({ ...a, screenshotPath: relocated });
      } else {
        nextAssertions.push(a);
      }
    }

    let nextTracePath = ev.tracePath;
    if (ev.tracePath) {
      const relocated = await relocateFile(ev.tracePath);
      if (!relocated) return null;
      nextTracePath = relocated;
    }

    let nextVisualAssessment = ev.visualAssessment;
    if (ev.visualAssessment?.viewportEvidence) {
      const nextViewportEvidence = [];
      for (const vp of ev.visualAssessment.viewportEvidence) {
        const nextVp = { ...vp };
        if (vp.playing) {
          const relocated = await relocateFile(vp.playing.path, vp.playing.sha256Hex);
          if (!relocated) return null;
          nextVp.playing = { ...vp.playing, path: relocated };
        }
        if (vp.action) {
          const relocated = await relocateFile(vp.action.path, vp.action.sha256Hex);
          if (!relocated) return null;
          nextVp.action = { ...vp.action, path: relocated };
        }
        nextViewportEvidence.push(nextVp);
      }
      nextVisualAssessment = {
        ...ev.visualAssessment,
        viewportEvidence: nextViewportEvidence,
      };
    }

    const candidate = {
      ...ev,
      evidenceId: `ev-${randomUUID().slice(0, 12)}`,
      assertions: nextAssertions,
      contactSheetPaths: nextContactSheets,
      ...(nextTracePath ? { tracePath: nextTracePath } : {}),
      ...(nextVisualAssessment ? { visualAssessment: nextVisualAssessment } : {}),
    };
    return PlaytestEvidenceSchema.parse(candidate);
  } catch {
    return null;
  }
}
