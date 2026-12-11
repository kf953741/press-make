import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Notification, app, clipboard, dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import { findGodotExecutable, pinGodotExecutable } from "@pressmake/engine-godot-4";
import type { WorkspaceFileEntry } from "@pressmake/studio-host";
import {
  assessGlbRuntimeIntakeAsync,
  assertLocalNonNetworkRoot,
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  classifyLibraryAssetKind,
  createRestrictedWorkspaceOps,
  ensureGlbDracoDecoderReady,
  importAssetToUserLibrary,
  isOutsideRoot,
  probeImageBytes,
  readRegularFileBounded,
  searchAssetLibrary,
  withExclusiveWorkspaceLock,
} from "@pressmake/core";
import {
  AckStageRevisionRequestSchema,
  AdoptInlineGeneratedImageRequestSchema,
  AdoptVerifiedAssetToSessionRequestSchema,
  ApplyArtRecipeRequestSchema,
  CancelActiveTurnRequestSchema,
  CheckWorkspacePixelArtRequestSchema,
  CompactChatSessionRequestSchema,
  ConvertBlendToGlbRequestSchema,
  CreateCreatorCheckpointRequestSchema,
  CreateStatefulShareBundleRequestSchema,
  UseAssetFromLibraryRequestSchema,
  CreateProjectRequestSchema,
  DeleteProjectSkillRequestSchema,
  DeleteProviderSecretRequestSchema,
  DeleteDeploySecretRequestSchema,
  DispatchEditCommandRequestSchema,
  DEPLOY_CREDENTIAL_PROVIDER_IDS,
  DEFAULT_CLOUDFLARE_API_BASE,
  DEFAULT_GITHUB_API_BASE,
  EnsureV1BootstrappedRequestSchema,
  ExportRevisionZipRequestSchema,
  ExportSingleFileHtmlRequestSchema,
  ExportSourceZipRequestSchema,
  GenerateAndAdoptAssetRequestSchema,
  ProduceUiSkinRequestSchema,
  GenerateProcedural3DPropRequestSchema,
  GenerateTtsAssetRequestSchema,
  GetChatHistoryRequestSchema,
  GetCreatorSessionStateRequestSchema,
  GetProjectStorageStatsRequestSchema,
  GetQualificationReportRequestSchema,
  GetRevisionEvidenceRequestSchema,
  GetRevisionSummaryRequestSchema,
  GetShareSummaryRequestSchema,
  normalizeDeployedUrl,
  ImportLocalAssetRequestSchema,
  ImportShareFeedbackRequestSchema,
  ListExportTargetsGroupedRequestSchema,
  ListProjectSkillsRequestSchema,
  ListWorkspaceFilesRequestSchema,
  OpenProjectRequestSchema,
  PlanFastFirstPlayableRequestSchema,
  ProcessWorkspaceImageRequestSchema,
  PruneProjectCacheRequestSchema,
  ReadWorkspaceFileRequestSchema,
  ReadWorkspaceMediaAssetRequestSchema,
  RedoEditCommandRequestSchema,
  RenameProjectRequestSchema,
  ResetChatSessionRequestSchema,
  ResolveDeclaredNaturalLanguageEditRequestSchema,
  ResolveExternalWorkspaceChangesRequestSchema,
  RunFeelABReplayRequestSchema,
  RunFullShipVerificationRequestSchema,
  STUDIO_ENGINE_CATALOG,
  SaveProjectSkillRequestSchema,
  SetEnginePluginEnabledRequestSchema,
  SetProviderSecretRequestSchema,
  SetDeploySecretRequestSchema,
  StartDraftPreviewRequestSchema,
  SettleDraftPreviewRequestSchema,
  StartLanPreviewRequestSchema,
  StopDraftPreviewRequestSchema,
  SubmitAgentTurnRequestSchema,
  SubmitManualFileEditRequestSchema,
  SubmitPlanTurnRequestSchema,
  SubmitRollbackRequestSchema,
  SubmitTuningSaveRequestSchema,
  SynthesizeProceduralAudioRequestSchema,
  UndoEditCommandRequestSchema,
  UpdateArtDirectionRequestSchema,
  UpdateLockedRulesRequestSchema,
  ByoZipDeployAdapter,
  CloudflarePagesDeployAdapter,
  EXPORT_TARGET_PROFILES,
  GitHubPagesDeployAdapter,
  InMemorySecretStore,
  S3R2DeployAdapter,
  assertStrictHttpsUrl,
  computeOnboardingCapabilities,
  criticalPublishAssetPaths,
  defaultSkeletonForEngine,
  getExportTargetProfile,
  inferEngineIdForSkeleton,
  normalizeEnginePluginState,
  type BuildDraftPreviewResult,
  type DeployReceipt,
  type DeployCredentialProviderId,
  type EnginePluginsResponse,
  type ReadSealedArtifactEntriesResult,
  type RunFullShipVerificationRpcResult,
  type ExportTargetId,
  type PreviewSessionInfo,
  type CompactChatSessionResult,
  type SecretStore,
  type StudioProjectSnapshot,
  type StudioShareSummaryResult,
} from "@pressmake/studio-host/main";
import {
  discoverBlenderCli,
  redactSecrets,
  resolveMediaCapabilitiesStatus,
} from "@pressmake/agent";
import {
  AiSettingsSchema,
  ByokApiProtocolSchema,
  ByokPresetIdSchema,
  CancelEnhancePromptRequestSchema,
  EnhancePromptRequestSchema,
  HumanoidPosePresetSchema,
  MAX_MEDIA_FILE_BYTES,
  MAX_MODEL3D_FILE_BYTES,
  MAX_WORKBENCH_MODEL3D_PROMPT_CHARS,
  MediaOperationIdSchema,
  Model3dAnimationActionsSchema,
  Model3dAnimationPromptItemSchema,
  Model3dAssetTierSchema,
  GLB_RUNTIME_PROFILES,
  VOXA_MAX_ANIMATION_CLIPS,
  type GlbRuntimeProfile,
  MediaOperationKindSchema,
  MusicGenerationRequestSchema,
  SfxGenerationRequestSchema,
  assertSafeRelativePosixPath,
  assertTrackedSourcePath,
  isDeployCredentialId,
  type EnhancePromptResult,
  type Model3dGenerationOutcome,
  type ChatHistoryItem,
} from "@pressmake/protocol";
import {
  AckStageFrameCaptureRequestSchema,
  CaptureStageFrameRequestSchema,
  CheckForAppUpdatesIpcRequestSchema,
  CheckGodotDesktopTemplatesIpcRequestSchema,
  CopyTextToClipboardRequestSchema,
  CreateManagedProjectRequestSchema,
  DeleteProjectRequestSchema,
  DuplicateManagedProjectRequestSchema,
  ExportDiagnosticsZipRequestSchema,
  ExportGodotDesktopIpcRequestSchema,
  ExportTargetPackageIpcRequestSchema,
  GetGameServicesConfigRequestSchema,
  IPC_CHANNELS,
  ListInstalledPluginsIpcRequestSchema,
  ListManagedProjectsRequestSchema,
  NotifyTurnFinishedRequestSchema,
  OpenExternalUrlRequestSchema,
  OpenProjectInGodotRequestSchema,
  ProbeGodotRequestSchema,
  PublishProjectToCloudRequestSchema,
  RenameProjectIpcRequestSchema,
  RevealProjectInFolderRequestSchema,
  SaveGodotPathRequestSchema,
  SaveProjectCoverRequestSchema,
  SaveStageClipRequestSchema,
  SetGameServicesOptInRequestSchema,
  SetWindowThemeRequestSchema,
  StartDesktopPreviewRequestSchema,
  StartStageFrameCaptureRequestSchema,
  StopStageFrameCaptureRequestSchema,
  UpdateStageFrameCaptureRectRequestSchema,
  WORKBENCH_ORIGIN,
  isTrustedWorkbenchUrl,
  type DesktopInfo,
  type ManagedProjectSummary,
  type RenameInactiveProjectResult,
} from "../shared/ipc-contract.js";
import { inspectInstantOriginalTargetDir, instantOriginalError } from "./instant-original-recovery.js";
import { StageFrameCaptureSession, type FrameSubscriptionWebContents } from "./stage-capture.js";
import {
  detectManagedCloudGateway,
  redactStructuredStrings,
  resolveDesktopToolSurface,
  type DesktopAiRuntime,
} from "./ai-runtime.js";
import { probeAcpAgentForRuntime } from "./ai-runtime/probe-and-diagnostics.js";
import type { GameServicesBroker, GameServicesProjectGrant } from "./game-services.js";
import { checkForAppUpdates } from "./release-check.js";
import {
  buildRedactedDiagnosticsZip,
  buildRedactionIncompleteDiagnosticsZip,
  processProjectCoverPng,
  type DiagnosticsRedactionFailure,
  verifyAndDecodeStageClipWebm,
  writeFileAtomicBytes,
  writeProjectCoverAtomic,
} from "./diagnostics.js";
import { CLOUD_SESSION_SECRET_KEY } from "./cloud-auth-manager.js";
import type { DesktopGodotService } from "./godot-service.js";
import { RecentProjectsStore, listAllProjects, type RecentProjectRecord } from "./recent-projects.js";
import { registerCloudPublishIpc } from "./cloud-publish-ipc.js";
import type { StudioWorkerBridge } from "./worker-bridge.js";

const StartDesktopDraftPreviewRequestSchema = StartDraftPreviewRequestSchema.omit({ frameAncestorsOrigin: true });

const OptionalFileNameSchema = z.string().trim().min(1).max(120).optional();
const TestByokRequestSchema = z
  .object({
    presetId: ByokPresetIdSchema.optional(),
    providerId: z.string().min(1).max(64).optional(),
    modelId: z.string().min(1).max(160).optional(),
    baseUrl: z.string().trim().max(512).optional(),
    apiProtocol: ByokApiProtocolSchema.optional(),
  })
  .strict()
  .optional();
const ListByokModelsRequestSchema = z
  .object({
    presetId: ByokPresetIdSchema.optional(),
    providerId: z.string().min(1).max(64).optional(),
    baseUrl: z.string().trim().max(512).optional(),
    apiProtocol: ByokApiProtocolSchema.optional(),
    forceRefresh: z.boolean().optional(),
  })
  .strict()
  .optional();
const ProbeCodexRequestSchema = z
  .object({
    binaryPath: z.string().trim().max(1024).optional(),
    forceRefresh: z.boolean().optional(),
  })
  .strict()
  .optional();
const ProbeClaudeCodeRequestSchema = z
  .object({
    binaryPath: z.string().trim().max(1024).optional(),
    forceRefresh: z.boolean().optional(),
  })
  .strict()
  .optional();
const ProbeAcpAgentRequestSchema = z
  .object({
    agentId: z.string().trim().min(1).max(64).optional(),
    binaryPath: z.string().trim().max(1024).optional(),
    forceRefresh: z.boolean().optional(),
  })
  .strict()
  .optional();

export interface DesktopIpcController {
  getActivePreviewOrigin(): string | null;
  getPendingPreviewOrigin(): string | null;
  getPreviewGameServicesGrant(initiatorOrigin: string | undefined): GameServicesProjectGrant | null;
  hasActiveMutatingTurn(): boolean;
  authorizeProjectDir(dirPath: string): Promise<void>;
  authorizeImportFile(filePath: string): Promise<void>;
  authorizeExportPath(filePath: string): Promise<void>;
  probeGodotOnStartup(): Promise<void>;
  dispose(): void;
}

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Resolves a path to its exact canonical OS filesystem path (preserving real OS case on Windows/macOS,
 * resolving `/var/...` -> `/private/var/...` and Windows 8.3 short paths via realpath) so file operations
 * like `shell.trashItem` / `shell.showItemInFolder` / `createProject` ALWAYS receive real OS paths.
 */
async function canonicalizeRealFsPath(targetPath: string, driveHelperPath?: string): Promise<string> {
  const abs = await assertLocalNonNetworkRootAsync(targetPath, driveHelperPath ? { driveHelperPath } : {});
  await assertNoSymlinkPath(abs, { allowMissing: true });
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    let canonical: string;
    try {
      canonical = await realpath(cur);
    } catch (err) {
      const parent = path.dirname(cur);
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || parent === cur) throw err;
      tail.unshift(path.basename(cur));
      cur = parent;
      continue;
    }
    assertLocalNonNetworkRoot(canonical);
    return path.resolve(path.join(canonical, ...tail));
  }
}

/**
 * Resolves a path to a normalized comparison key (lowercased on Windows, exact on POSIX)
 * strictly for authorization Sets and path equality checks.
 */
async function canonicalizePathForAuth(targetPath: string, driveHelperPath?: string): Promise<string> {
  return normalizePathKey(await canonicalizeRealFsPath(targetPath, driveHelperPath));
}

async function readVerifiedProjectMarker(
  targetDirFs: string,
  expectedProjectId?: string,
  operationLabel = "deletion",
): Promise<{
  projectId: string;
  engineId?: string;
  skeletonId?: string;
  dev: bigint;
  ino: bigint;
}> {
  await assertNoSymlinkPath(targetDirFs, { leaf: "directory" });
  const dirStat = await lstat(targetDirFs, { bigint: true });
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error("Target directory is not a Press Make project");
  }
  const markerPath = path.join(targetDirFs, ".pressmake", "project.json");
  await assertNoSymlinkPath(markerPath, { leaf: "file" });
  const markerStat = await lstat(markerPath);
  if (!markerStat.isFile() || markerStat.size <= 0 || markerStat.size > 256 * 1024) {
    throw new Error("Target directory is not a Press Make project");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readRegularFileBounded(markerPath, 256 * 1024)).toString("utf8"));
  } catch {
    throw new Error("Target directory has an invalid Press Make project marker (.pressmake/project.json)");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as { projectId?: unknown }).projectId !== "string" ||
    (parsed as { projectId: string }).projectId.trim().length === 0
  ) {
    throw new Error("Target directory marker is missing a valid projectId");
  }
  const meta = parsed as { projectId: string; engineId?: unknown; skeletonId?: unknown };
  const actualProjectId = meta.projectId;
  if (expectedProjectId !== undefined && actualProjectId !== expectedProjectId) {
    throw new Error(
      `Project identity mismatch before ${operationLabel}: expected "${expectedProjectId}", found "${actualProjectId}"`,
    );
  }
  return {
    projectId: actualProjectId,
    ...(typeof meta.engineId === "string" && meta.engineId.trim().length > 0 ? { engineId: meta.engineId } : {}),
    ...(typeof meta.skeletonId === "string" && meta.skeletonId.trim().length > 0
      ? { skeletonId: meta.skeletonId }
      : {}),
    dev: dirStat.dev,
    ino: dirStat.ino,
  };
}

function isInsideCanonicalDir(canonicalParent: string, canonicalCandidate: string): boolean {
  const rel = path.relative(canonicalParent, canonicalCandidate);
  return rel !== "" && !isOutsideRoot(rel);
}

function sanitizeSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || "sunlit-cove";
}

async function assertSafeRegularFileInsideRoot(
  filePath: string,
  rootDir: string,
): Promise<string> {
  await assertNoSymlinkPath(rootDir, { leaf: "directory" });
  const canonicalRoot = await realpath(rootDir);
  const absTarget = path.resolve(filePath);
  const rel = path.relative(canonicalRoot, absTarget);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Evidence file escapes project evidence directory: ${filePath}`);
  }
  await assertNoSymlinkPath(absTarget, { leaf: "file" });
  const canonicalTarget = await realpath(absTarget);
  const realRel = path.relative(canonicalRoot, canonicalTarget);
  if (realRel === "" || realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new Error(`Evidence canonical target escapes evidence directory: ${filePath}`);
  }
  return canonicalTarget;
}

export const MAX_MODEL3D_REFERENCE_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB (Voxa3D upload_image ceiling)

const MAX_REFERENCE_BASE64_CHARS = Math.ceil(MAX_MODEL3D_REFERENCE_IMAGE_BYTES / 3) * 4;
const MAX_REFERENCE_DATA_URL_CHARS = MAX_REFERENCE_BASE64_CHARS + 64;
const MODEL3D_REF_DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const MODEL3D_REF_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
type Model3dRasterMediaType = "image/png" | "image/jpeg" | "image/webp";
type Model3dRasterImage = { dataBase64: string; mediaType: Model3dRasterMediaType };
const MODEL3D_REFERENCE_FORMAT_ERROR = "请重新选择有效的 PNG、JPG 或 WebP 图片，大小须在 10 MB 以内";

function validateSafeWorkspaceImageRelPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 256) return null;
  if (
    trimmed.includes("\0") ||
    trimmed.includes("\\") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("~") ||
    /^[A-Za-z]:/.test(trimmed) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)
  ) {
    return null;
  }
  let safe: string;
  try {
    safe = assertSafeRelativePosixPath(trimmed);
  } catch {
    return null;
  }
  const segments = safe.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("."))) {
    return null;
  }
  if (!MODEL3D_REF_IMAGE_EXT_RE.test(safe)) return null;
  return safe;
}

function parseModel3dRasterImage(
  bytes: Buffer,
  expectedMediaType?: Model3dRasterMediaType,
): Model3dRasterImage | null {
  if (bytes.byteLength > MAX_MODEL3D_REFERENCE_IMAGE_BYTES) return null;
  try {
    const { mediaType } = probeImageBytes(bytes, { stillOnly: true });
    return expectedMediaType && mediaType !== expectedMediaType ? null : { dataBase64: bytes.toString("base64"), mediaType };
  } catch {
    return null;
  }
}

function parseValidatedBase64RasterImage(
  rawBase64: string,
  expectedMediaType: Model3dRasterMediaType,
): Model3dRasterImage | null {
  const clean = rawBase64.replace(/\s+/g, "");
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null;
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const estimatedBytes = Math.floor((clean.length * 3) / 4) - padding;
  if (estimatedBytes <= 0 || estimatedBytes > MAX_MODEL3D_REFERENCE_IMAGE_BYTES) return null;
  return parseModel3dRasterImage(Buffer.from(clean, "base64"), expectedMediaType);
}

function parseValidatedRasterDataUrl(dataUrl: string): Model3dRasterImage | null {
  const match = MODEL3D_REF_DATA_URL_RE.exec(dataUrl);
  if (!match) return null;
  const declared = match[1]!.toLowerCase() as Model3dRasterMediaType;
  return parseValidatedBase64RasterImage(match[2]!, declared);
}

export const Model3dReferenceImageIpcSchema = z.union([
  z.string().min(1).max(MAX_REFERENCE_DATA_URL_CHARS),
  z.object({ workspaceRelPath: z.string().min(1).max(256) }).strict(),
  z.object({ dataUrl: z.string().min(1).max(MAX_REFERENCE_DATA_URL_CHARS) }).strict(),
  z.object({
    dataBase64: z.string().min(1).max(MAX_REFERENCE_BASE64_CHARS),
    mediaType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  }).strict(),
  z
    .object({
      sourceFilePath: z
        .string()
        .max(1024)
        .pipe(z.string().refine((val) => path.isAbsolute(val) && !val.includes("\0") &&
          !/(?:^|[\\/])\.\.(?:$|[\\/])/.test(val), "请选择本地图片文件")),
    })
    .strict(),
]).transform((input, ctx) => {
  if (typeof input === "object" && "sourceFilePath" in input) return input;
  let resolved: Model3dRasterImage | { workspaceRelPath: string } | null = null;
  if (typeof input === "object" && "dataBase64" in input) {
    resolved = parseValidatedBase64RasterImage(input.dataBase64, input.mediaType);
  } else if (typeof input === "object" && "dataUrl" in input) {
    resolved = parseValidatedRasterDataUrl(input.dataUrl.trim());
  } else if (typeof input === "string" && /^data:/i.test(input.trimStart())) {
    resolved = parseValidatedRasterDataUrl(input.trim());
  } else {
    const relPath = validateSafeWorkspaceImageRelPath(typeof input === "string" ? input : input.workspaceRelPath);
    if (relPath) resolved = { workspaceRelPath: relPath };
  }
  if (resolved) return resolved;
  ctx.addIssue({ code: z.ZodIssueCode.custom, message: MODEL3D_REFERENCE_FORMAT_ERROR });
  return z.NEVER;
});

export type Model3dReferenceImageIpc = z.infer<typeof Model3dReferenceImageIpcSchema>;

const ipcAssetSessionFields = {
  projectId: z.string().min(1).max(128),
  projectSessionId: z.string().uuid(),
};
const ipcAssetOperationFields = { ...ipcAssetSessionFields, idempotencyKey: MediaOperationIdSchema };
const ipcMediaWaitSeconds = z.number().finite().min(0).max(90).optional();

export const model3dRequestSchema = z
  .object({
    ...ipcAssetOperationFields,
    prompt: z.string().trim().max(MAX_WORKBENCH_MODEL3D_PROMPT_CHARS).optional(),
    providerId: z.string().trim().min(1).max(64).optional(),
    modelId: z.string().trim().min(1).max(160).optional(),
    mode: z.enum(["text-to-3d", "image-to-3d"]).optional(),
    referenceImage: Model3dReferenceImageIpcSchema.optional(),
    assetProfile: z.enum(GLB_RUNTIME_PROFILES).optional(),
    posePreset: HumanoidPosePresetSchema.optional(),
    assetTier: Model3dAssetTierSchema.optional(),
    targetPolycount: z.number().int().min(100).max(300_000).optional(),
    texture: z.boolean().optional(),
    pbr: z.boolean().optional(),
    rig: z.boolean().optional(),
    animationPreset: z.string().trim().min(1).max(128).optional(),
    animationPresets: z.array(z.string().trim().min(1).max(128)).min(1).max(10).optional(),
    animationActions: Model3dAnimationActionsSchema.optional(),
    animationPrompts: z.array(Model3dAnimationPromptItemSchema).min(1).max(VOXA_MAX_ANIMATION_CLIPS).optional(),
    animationInPlace: z.boolean().optional(),
    waitSeconds: ipcMediaWaitSeconds,
  })
  .strict()
  .superRefine((req, ctx) => {
    const hasRef = req.referenceImage !== undefined;
    const hasPrompt = typeof req.prompt === "string" && req.prompt.trim().length > 0;
    if (!hasRef && !hasPrompt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["prompt"],
        message: "Prompt is required when referenceImage is not provided",
      });
    }
    if (req.mode === "image-to-3d" && !hasRef) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["referenceImage"],
        message: "referenceImage is required when mode is image-to-3d",
      });
    }
  });

export function registerDesktopIpc(params: {
  mainWindow: BrowserWindow;
  titleBarOverlayEnabled?: boolean;
  worker: StudioWorkerBridge;
  secretStore: SecretStore;
  cloudSecretStore?: SecretStore;
  cloudEnv?: Readonly<Record<string, string | undefined>>;
  cloudFetchImpl?: typeof fetch;
  cloudOpenExternal?: (url: string) => Promise<void>;
  aiRuntime?: DesktopAiRuntime;
  godotService?: DesktopGodotService;
  recentProjectsFilePath?: string;
  managedProjectsRoot: string;
  isPackaged: boolean;
  driveHelperPath?: string;
  mcpCliPath?: string;
  onPreviewOriginChanged?: (origin: string | null) => void;
  getGameServicesBroker?: () => Promise<GameServicesBroker>;
  onGameServicesOriginChanged?: (origin: string | null) => void;
}): DesktopIpcController {
  type ExportGrantKind = "zip" | "html" | "clip" | "any";
  const authorizedProjectDirs = new Set<string>();
  const authorizedImportFiles = new Set<string>();
  const authorizedExportPaths = new Map<
    string,
    { requestedKey: string; realPath: string; kind: ExportGrantKind }
  >();
  const authorizedDiagnosticsExportPaths = new Map<
    string,
    { requestedKey: string; realPath: string }
  >();
  const appUserDataDir = typeof app.getPath === "function" ? app.getPath("userData") : undefined;
  const userDataDir = appUserDataDir ?? path.dirname(params.managedProjectsRoot);
  const recentStore = new RecentProjectsStore(
    params.recentProjectsFilePath ?? path.join(userDataDir, "recent-projects.json"),
  );
  const enginePluginsStatePath = path.join(userDataDir, "engine-plugins.json");
  let disposed = false;
  let currentWorkerGeneration = 1;
  let hydratedWorkerGeneration: number | undefined;
  let hydrationInFlight: { generation: number; promise: Promise<EnginePluginsResponse> } | null = null;
  let enginePluginWriteChain: Promise<void> = Promise.resolve();
  let deployReceiptWriteChain: Promise<void> = Promise.resolve();
  let cachedBlenderProbe: { checkedAt: number; installed: boolean } | null = null;
  let blenderProbeInFlight: Promise<boolean> | null = null;
  let activePreviewOrigin: string | null = null;
  let activePreviewIsDraft = false;
  let pendingPreview: { origin: string; draftGeneration: number; expiresAt: number } | null = null;
  const inFlightMutatingTurns = new Set<symbol>();
  const activeEnhanceRuns = new Set<{
    requestId: string | undefined;
    controller: AbortController;
  }>();
  const makeEnhanceAbortError = (): Error => {
    const err = new Error("已取消 Prompt 扩写");
    err.name = "AbortError";
    return err;
  };
  const trackMutatingTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const id = Symbol("turn");
    inFlightMutatingTurns.add(id);
    return Promise.resolve()
      .then(run)
      .finally(() => {
        inFlightMutatingTurns.delete(id);
      });
  };
  let activeProject: StudioProjectSnapshot | null = null;
  let closingProjectSessionId: string | undefined;
  let projectRequestSequence = 0;
  let lifecycleGeneration = 0;
  let previewStopGeneration = 0;
  let draftStopGeneration = 0;
  let draftStartsInFlight = 0;
  let previewRequestSequence = 0;
  let latestPreviewPublished = 0;
  let godotConfigGeneration = 0;
  let godotStatusGeneration = 0;
  let activeStageCapture: {
    captureId: string;
    projectSessionId: string;
    session: StageFrameCaptureSession;
  } | null = null;
  let gameServicesOptInSeq = 0;
  let activeGameServicesGrant: {
    broker: GameServicesBroker;
    grant: GameServicesProjectGrant;
  } | null = null;

  const revokeActiveGameServices = (): Promise<unknown> | undefined => {
    const sequence = ++gameServicesOptInSeq;
    if (!activeGameServicesGrant) return;
    const { broker, grant } = activeGameServicesGrant;
    activeGameServicesGrant = null;
    broker.revokeProjectAccess(grant.projectSessionId);
    params.onGameServicesOriginChanged?.(null);
    return params.worker.call("setPreviewGameServicesOrigin", {
      projectId: grant.projectId,
      projectSessionId: grant.projectSessionId,
      sequence,
      origin: null,
    }).catch((err: unknown) => {
      console.warn("[desktop-ipc] failed to clear preview game-services origin", {
        projectId: grant.projectId,
        projectSessionId: grant.projectSessionId,
        sequence,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };

  const stopActiveStageCapture = (expectedCaptureId?: string) => {
    if (!activeStageCapture) return null;
    if (expectedCaptureId && activeStageCapture.captureId !== expectedCaptureId) {
      return null;
    }
    const current = activeStageCapture;
    activeStageCapture = null;
    try {
      current.session.stop();
    } catch {
      // Ignore teardown errors when the window/webContents already closed.
    }
    return current.session.getStats();
  };

  const canonicalizeRealFs = (target: string) => canonicalizeRealFsPath(target, params.driveHelperPath);
  const canonicalize = (target: string) => canonicalizePathForAuth(target, params.driveHelperPath);
  const authorizeExport = (chosen: string, realPath: string, kind: ExportGrantKind) => {
    authorizedExportPaths.set(normalizePathKey(realPath), {
      requestedKey: normalizePathKey(path.resolve(chosen)),
      realPath,
      kind,
    });
  };
  const consumeExportPath = async (
    requested: string,
    expectedKind: Exclude<ExportGrantKind, "any">,
  ): Promise<string> => {
    const key = normalizePathKey(path.resolve(requested));
    const grant = authorizedExportPaths.get(key) ??
      [...authorizedExportPaths.values()].find((entry) => entry.requestedKey === key);
    if (!grant || (grant.kind !== "any" && grant.kind !== expectedKind)) {
      throw new Error(`Export ${expectedKind.toUpperCase()} path was not authorized via native save picker`);
    }
    const approvedKey = normalizePathKey(grant.realPath);
    authorizedExportPaths.delete(approvedKey);
    const realPath = await canonicalizeRealFs(requested);
    if (normalizePathKey(realPath) !== approvedKey) throw new Error("Authorized export path changed");
    return realPath;
  };
  const authorizeDiagnosticsExport = (chosen: string, realPath: string) => {
    authorizedDiagnosticsExportPaths.set(normalizePathKey(realPath), {
      requestedKey: normalizePathKey(path.resolve(chosen)),
      realPath,
    });
  };
  const consumeDiagnosticsExportPath = async (requested: string): Promise<string> => {
    const key = normalizePathKey(path.resolve(requested));
    const grant = authorizedDiagnosticsExportPaths.get(key) ??
      [...authorizedDiagnosticsExportPaths.values()].find((entry) => entry.requestedKey === key);
    if (!grant) {
      throw new Error("Diagnostics ZIP path was not authorized via native save picker");
    }
    const approvedKey = normalizePathKey(grant.realPath);
    authorizedDiagnosticsExportPaths.delete(approvedKey);
    const realPath = await canonicalizeRealFs(requested);
    if (normalizePathKey(realPath) !== approvedKey) {
      throw new Error("Authorized diagnostics export path changed");
    }
    return realPath;
  };

  const getCanonicalManagedRootFs = async (create = true): Promise<string> => {
    const rootFs = await canonicalizeRealFs(params.managedProjectsRoot);
    if (create) await mkdir(rootFs, { recursive: true });
    return rootFs;
  };

  const getCanonicalManagedRoot = async (): Promise<string> =>
    normalizePathKey(await getCanonicalManagedRootFs());

  const setPreviewOrigin = (origin: string | null, isDraft = false) => {
    if (origin !== activePreviewOrigin || isDraft !== activePreviewIsDraft) stopActiveStageCapture();
    activePreviewOrigin = origin;
    activePreviewIsDraft = isDraft;
    if (activeGameServicesGrant) {
      activeGameServicesGrant.broker.setPreviewOrigin(activeGameServicesGrant.grant.projectSessionId, origin);
    }
    params.onPreviewOriginChanged?.(origin);
  };

  const clearPreview = () => {
    previewStopGeneration++;
    pendingPreview = null;
    stopActiveStageCapture();
    void revokeActiveGameServices();
    setPreviewOrigin(null);
  };

  let lifecycleQueue: Promise<unknown> = Promise.resolve();

  const runLifecycleSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    // Capture the request's order before any authorization I/O or queued operation can run.
    const generation = ++projectRequestSequence;
    const next = lifecycleQueue.then(() => {
      if (generation < lifecycleGeneration) throw new Error("Project operation was superseded");
      lifecycleGeneration = generation;
      return fn();
    });
    lifecycleQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const switchProject = async (load: () => Promise<StudioProjectSnapshot>) => {
    const prevOrigin = activePreviewOrigin;
    const prevWasDraft = activePreviewIsDraft;
    const previous = activeProject;
    activeProject = null;
    authorizedExportPaths.clear();
    clearPreview();
    try {
      if (previous && params.aiRuntime) {
        await params.aiRuntime.invalidateCodexProject(previous.project.projectId, previous.workspaceDir);
      }
      const snap = await load();
      const canonicalWorkspace = await canonicalize(snap.workspaceDir).catch(() =>
        normalizePathKey(snap.workspaceDir),
      );
      authorizedProjectDirs.add(canonicalWorkspace);
      activeProject = snap;
      void recentStore
        .record({
          workspaceDir: snap.workspaceDir,
          projectId: snap.project.projectId,
          name: snap.project.name,
          engineId: snap.project.engineId,
          skeletonId: snap.project.skeletonId,
          updatedAt: snap.pointers?.updatedAt ?? snap.project?.createdAt ?? new Date().toISOString(),
        })
        .catch((err: unknown) => {
          console.warn("[desktop-ipc] failed to record recent project entry", {
            projectId: snap.project.projectId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      return snap;
    } catch (err) {
      const stillOpen = await params.worker.call<StudioProjectSnapshot>("getProjectState").catch((stateErr: unknown) => {
        console.warn("[desktop-ipc] failed to recover project state after switchProject error", {
          error: stateErr instanceof Error ? stateErr.message : String(stateErr),
        });
        return null;
      });
      if (stillOpen) {
        activeProject = stillOpen;
        setPreviewOrigin(
          stillOpen.preview?.origin ?? (stillOpen.projectSessionId === previous?.projectSessionId ? prevOrigin : null),
          !stillOpen.preview && prevWasDraft && stillOpen.projectSessionId === previous?.projectSessionId,
        );
      } else {
        activeProject = null;
        clearPreview();
      }
      throw err;
    }
  };

  const currentSessionFor = (req: { projectId: string; projectSessionId?: string | undefined }): string => {
    if (!activeProject || activeProject.project.projectId !== req.projectId) {
      throw new Error(`Project handle mismatch: "${req.projectId}" is not the active project`);
    }
    const sessionId = activeProject.projectSessionId;
    if (closingProjectSessionId === sessionId) throw new Error("The active project is closing");
    if (!req.projectSessionId) {
      throw new Error(`Missing required projectSessionId for "${req.projectId}"`);
    }
    if (req.projectSessionId !== sessionId) {
      throw new Error(`Project session has changed for "${req.projectId}"`);
    }
    return sessionId;
  };

  async function withActiveSession<T>(
    req: { projectId: string; projectSessionId: string },
    run: () => Promise<T>,
  ): Promise<T> {
    currentSessionFor(req);
    try {
      return await run();
    } finally {
      currentSessionFor(req);
    }
  }

  /**
   * Authoritative IPC boundary guard:
   * - Rejects EVERY call not originating from our main BrowserWindow's top-level mainFrame
   * - Rejects ALL cross-origin / game iframe / subframe calls!
   * - Enforces exact `pressmake://workbench` origin!
   */
  const assertTrustedTopLevelSender = (event: IpcMainInvokeEvent): void => {
    if (params.mainWindow.isDestroyed()) {
      throw new Error("Main window is unavailable");
    }
    if (event.sender !== params.mainWindow.webContents) {
      throw new Error("Rejected IPC call from unauthorized WebContents");
    }
    if (!event.senderFrame || event.senderFrame !== params.mainWindow.webContents.mainFrame) {
      throw new Error("Rejected IPC call from non-main subframe");
    }
    if (!isTrustedWorkbenchUrl(event.senderFrame.url)) {
      throw new Error(`Rejected IPC call from untrusted sender URL: ${event.senderFrame.url}`);
    }
  };

  const registeredChannels: string[] = [];
  const handle = (
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown> | unknown,
  ) => {
    registeredChannels.push(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      assertTrustedTopLevelSender(event);
      return fn(event, ...args);
    });
  };

  handle(IPC_CHANNELS.getDesktopInfo, async (): Promise<DesktopInfo> => ({
    appVersion: typeof app.getVersion === "function" ? app.getVersion() : "0.1.0",
    electronVersion: process.versions.electron || "unknown",
    chromiumVersion: process.versions.chrome || "unknown",
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    isPackaged: params.isPackaged,
    workbenchOrigin: WORKBENCH_ORIGIN,
    managedProjectsRoot: params.managedProjectsRoot,
    encryptionAvailable: await params.secretStore.isEncryptionAvailable(),
    ...(params.mcpCliPath ? { mcpCliPath: params.mcpCliPath } : {}),
  }));

  handle(IPC_CHANNELS.getHostStatus, async () => {
    const workerStatus = await params.worker.call<Record<string, unknown>>("getHostStatus");
    return {
      ...workerStatus,
      encryptionAvailable: await params.secretStore.isEncryptionAvailable(),
      configuredProviders: await listAiCredentialIds(),
    };
  });

  handle(IPC_CHANNELS.getProjectState, () =>
    params.worker.call<StudioProjectSnapshot>("getProjectState"),
  );

  handle(IPC_CHANNELS.createManagedProject, (_ev, rawReq) => runLifecycleSerialized(async () => {
    const req = CreateManagedProjectRequestSchema.extend({
      originalRecovery: z.object({
        creationId: z.string().uuid(),
        verifyOnly: z.boolean().optional(),
        projectId: z.string().min(1).max(128).optional(),
        expectedWorkspaceDir: z.string().min(1).max(1024).optional(),
      }).strict().optional(),
    }).parse(rawReq ?? {});
    if (req.instantOriginal && (req.preparationId || req.originalRecovery)) {
      throw instantOriginalError(
        "INSTANT_PROJECT_MISMATCH",
        "即时原创建项不能与旧准备方案或恢复参数同时使用。",
      );
    }
    if (req.originalRecovery && (!req.preparationId || req.skeletonId !== "blank" || !req.initialPrompt)) {
      throw new Error("Prepared original recovery requires a plan, prompt and blank project");
    }
    const managedRootFs = await getCanonicalManagedRootFs(!req.instantOriginal);
    const resolvedEngine = req.engineId ?? inferEngineIdForSkeleton(req.skeletonId);
    const resolvedSkeleton = req.skeletonId
      ? req.engineId && (req.skeletonId === "pixel-dash" || req.skeletonId === "sunlit-cove") && req.engineId !== "phaser-2d"
        ? defaultSkeletonForEngine(req.engineId)
        : req.skeletonId
      : defaultSkeletonForEngine(resolvedEngine);

    if (req.instantOriginal) {
      if (req.skeletonId !== "blank" || req.autoBootstrapV1 !== false || !req.initialPrompt) {
        throw instantOriginalError(
          "INSTANT_PROJECT_MISMATCH",
          "即时原创建项仅适用于空白原创且带初始创意的工程。",
        );
      }
      if (req.instantOriginal.expectedManagedRoot) {
        const expectedRootFs = await canonicalizeRealFs(req.instantOriginal.expectedManagedRoot).catch(() => null);
        if (!expectedRootFs || normalizePathKey(expectedRootFs) !== normalizePathKey(managedRootFs)) {
          throw instantOriginalError(
            "INSTANT_PROJECT_ROOT_MISMATCH",
            "无法确认原项目的落盘状态，当前项目库根目录与原记录不一致。",
          );
        }
      }
      const uuidSuffix = `-${req.instantOriginal.creationId.toLowerCase()}`;
      const targetName = `${sanitizeSlug(req.name)}${uuidSuffix}`;
      const targetDir = path.join(managedRootFs, targetName);
      const rootEntries = await readdir(managedRootFs).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return [];
        throw err;
      });
      if (rootEntries.some((entry) => entry !== targetName && entry.toLowerCase().endsWith(uuidSuffix))) {
        throw instantOriginalError(
          "INSTANT_PROJECT_MISMATCH",
          "该创建标识已关联另一个项目目录，已暂停重复建项。",
        );
      }

      // Fast path for normal brand-new instant creation: zero full-tree CAS/SQLite inspection when absent.
      let fastAbsent = false;
      if (!req.instantOriginal.verifyOnly && !req.instantOriginal.projectId) {
        try {
          await assertNoSymlinkPath(targetDir, { leaf: "directory", allowMissing: true });
          await lstat(targetDir);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            fastAbsent = true;
          }
        }
      }
      if (fastAbsent) {
        return switchProject(() => params.worker.call<StudioProjectSnapshot>("createProject", {
          targetDir,
          name: req.name,
          engineId: resolvedEngine,
          skeletonId: "blank",
          initialPrompt: req.initialPrompt,
          autoBootstrapV1: false,
        }));
      }

      const inspected = await inspectInstantOriginalTargetDir({
        targetDir,
        expectedEngineId: resolvedEngine,
        expectedInitialPrompt: req.initialPrompt,
        ...(req.instantOriginal.projectId ? { expectedProjectId: req.instantOriginal.projectId } : {}),
        ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
      });
      if (inspected.status === "absent") {
        if (req.instantOriginal.projectId) {
          throw instantOriginalError(
            "INSTANT_PROJECT_MISSING",
            "无法找到已创建的原项目目录，已暂停重复建项。",
          );
        }
        if (req.instantOriginal.verifyOnly) {
          throw instantOriginalError(
            "INSTANT_PROJECT_ABSENT",
            "目标目录尚未创建项目，未执行写入。",
          );
        }
        return switchProject(() => params.worker.call<StudioProjectSnapshot>("createProject", {
          targetDir,
          name: req.name,
          engineId: resolvedEngine,
          skeletonId: "blank",
          initialPrompt: req.initialPrompt,
          autoBootstrapV1: false,
        }));
      }

      const inspectedKey = normalizePathKey(inspected.canonicalDir);
      const activeCanonical = activeProject
        ? await canonicalize(activeProject.workspaceDir).catch(() => normalizePathKey(activeProject!.workspaceDir))
        : null;
      if (
        activeProject &&
        activeCanonical === inspectedKey &&
        activeProject.project.projectId === inspected.projectId
      ) {
        // Reuse the live project session without closing or disrupting a running Agent turn!
        await inspected.assertUnchanged();
        const fresh = await params.worker.call<StudioProjectSnapshot>("getProjectState");
        const freshCanonical = await canonicalize(fresh.workspaceDir).catch(() => null);
        await inspected.assertUnchanged();
        if (
          fresh.needsRepair ||
          fresh.project.projectId !== inspected.projectId ||
          fresh.project.engineId !== resolvedEngine ||
          fresh.project.skeletonId !== "blank" ||
          freshCanonical !== inspectedKey
        ) {
          throw instantOriginalError(
            "INSTANT_PROJECT_INCOMPLETE",
            "当前活动项目状态不一致或需要修复，已暂停恢复。",
          );
        }
        activeProject = fresh;
        return fresh;
      }

      const previousActiveDir = activeProject?.workspaceDir;
      try {
        return await switchProject(async () => {
          await inspected.assertUnchanged();
          const snap = await params.worker.call<StudioProjectSnapshot>("openProject", {
            projectDir: inspected.canonicalDir,
            autoBootstrapV1: false,
          });
          const postOpenCanonical = await canonicalize(snap.workspaceDir).catch(() => null);
          await inspected.assertUnchanged();
          if (
            snap.needsRepair ||
            snap.project.projectId !== inspected.projectId ||
            snap.project.engineId !== resolvedEngine ||
            snap.project.skeletonId !== "blank" ||
            snap.pointers.previewRev !== inspected.previewRev ||
            postOpenCanonical !== inspectedKey
          ) {
            throw instantOriginalError(
              snap.needsRepair ? "INSTANT_PROJECT_INCOMPLETE" : "INSTANT_PROJECT_MISMATCH",
              "打开后的项目与核验身份不一致或需要修复，已中止自动接管。",
            );
          }
          return snap;
        });
      } catch (err) {
        if (activeProject && activeProject.workspaceDir !== previousActiveDir) {
          await params.worker.call("closeProject").catch(() => {});
          activeProject = null;
          clearPreview();
        }
        if (!activeProject && previousActiveDir) {
          await switchProject(() => params.worker.call<StudioProjectSnapshot>("openProject", {
            projectDir: previousActiveDir,
            autoBootstrapV1: false,
          })).catch(() => {});
        }
        throw err;
      }
    }

    const stamp = req.originalRecovery?.creationId ?? req.preparationId ?? Date.now().toString(36);
    const targetDir = path.join(managedRootFs, `${sanitizeSlug(req.name)}-${stamp}`);
    if (req.originalRecovery?.expectedWorkspaceDir) {
      const originalRoot = await canonicalizeRealFs(path.dirname(req.originalRecovery.expectedWorkspaceDir)).catch(() => null);
      if (!originalRoot || normalizePathKey(originalRoot) !== normalizePathKey(managedRootFs)) {
        throw new Error("无法确认原项目的落盘状态，原目录与当前项目库不一致。");
      }
    }
    return switchProject(() => params.worker.call<StudioProjectSnapshot>("createProject", {
      targetDir,
      name: req.name,
      ...(req.preparationId ? { preparationId: req.preparationId } : {}),
      ...(req.originalRecovery ? {
        preparedRecovery: {
          ...(req.originalRecovery.verifyOnly ? { verifyOnly: true } : {}),
          ...(req.originalRecovery.projectId ? { projectId: req.originalRecovery.projectId } : {}),
        },
      } : {}),
      ...(req.initialPrompt && !req.skeletonId
        ? { initialPrompt: req.initialPrompt, ...(req.engineId ? { engineId: req.engineId } : {}) }
        : { engineId: resolvedEngine, skeletonId: resolvedSkeleton, ...(req.initialPrompt ? { initialPrompt: req.initialPrompt } : {}) }),
      autoBootstrapV1: resolvedSkeleton === "blank" ? false : req.autoBootstrapV1,
    }));
  }));

  handle(IPC_CHANNELS.createProjectAtAuthorizedDir, (_ev, rawReq) => runLifecycleSerialized(async () => {
    const req = CreateProjectRequestSchema.parse(rawReq);
    const canonicalTarget = await canonicalize(req.targetDir);
    const canonicalManagedRoot = await getCanonicalManagedRoot();
    if (
      !authorizedProjectDirs.has(canonicalTarget) &&
      !isInsideCanonicalDir(canonicalManagedRoot, canonicalTarget)
    ) {
      throw new Error("Target directory was not authorized via native picker");
    }
    return switchProject(() => params.worker.call<StudioProjectSnapshot>("createProject", req));
  }));

  handle(IPC_CHANNELS.openProject, (_ev, rawReq) => runLifecycleSerialized(async () => {
    const req = OpenProjectRequestSchema.parse(rawReq);
    const targetDir = await canonicalizeRealFs(req.projectDir);
    const canonicalTarget = normalizePathKey(targetDir);
    const canonicalManagedRoot = await getCanonicalManagedRoot();
    if (
      !authorizedProjectDirs.has(canonicalTarget) &&
      !isInsideCanonicalDir(canonicalManagedRoot, canonicalTarget)
    ) {
      // Cached rail entries can be clicked before the full listing registers external paths.
      const recent = (await recentStore.readEntries()).find(
        (entry) => normalizePathKey(entry.workspaceDir) === canonicalTarget,
      );
      const marker = recent ? await readVerifiedProjectMarker(targetDir).catch(() => null) : null;
      if (!recent || marker?.projectId !== recent.projectId) {
        throw new Error("Project directory was not authorized via native picker");
      }
    }
    return switchProject(() => params.worker.call<StudioProjectSnapshot>("openProject", req));
  }));

  handle(IPC_CHANNELS.closeProject, () =>
    runLifecycleSerialized(async () => {
      const closingDir = activeProject?.workspaceDir;
      const closingProjectId = activeProject?.project.projectId;
      closingProjectSessionId = activeProject?.projectSessionId;
      const draftWasActive = activePreviewIsDraft || draftStartsInFlight > 0;
      clearPreview();
      const previewStopped = draftWasActive
        ? params.worker.call("stopPreview").catch((err: unknown) => {
            console.warn("[desktop-ipc] failed to stop draft preview during closeProject", {
              projectId: closingProjectId,
              error: err instanceof Error ? err.message : String(err),
            });
          })
        : undefined;
      try {
        if (closingDir && params.godotService) {
          const editorDir = await canonicalizeRealFs(closingDir).catch(() => closingDir);
          await params.godotService.stopEditorsForProject(editorDir);
        }
        if (closingProjectId && closingDir && params.aiRuntime) {
          await params.aiRuntime.invalidateCodexProject(closingProjectId, closingDir).catch((err: unknown) => {
            console.warn("[desktop-ipc] failed to invalidate Codex pool during closeProject", {
              projectId: closingProjectId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
        activeProject = null;
        authorizedExportPaths.clear();
        await previewStopped;
        return await params.worker.call("closeProject");
      } finally {
        closingProjectSessionId = undefined;
      }
    }),
  );

  handle(IPC_CHANNELS.ensureV1Bootstrapped, (_ev, rawReq) => {
    const req = EnsureV1BootstrappedRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("ensureV1Bootstrapped", { ...req, projectSessionId });
  });

  handle(IPC_CHANNELS.startPreview, async (_ev, rawReq) => {
    const req = StartDesktopPreviewRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const stopGeneration = previewStopGeneration;
    const requestSequence = ++previewRequestSequence;
    const info = await params.worker.call<PreviewSessionInfo>("startPreview", {
      ...req,
      projectSessionId,
      frameAncestorsOrigin: WORKBENCH_ORIGIN,
    });
    if (stopGeneration !== previewStopGeneration || info.projectSessionId !== activeProject?.projectSessionId ||
        requestSequence < latestPreviewPublished) {
      throw new Error("Preview session was superseded");
    }
    latestPreviewPublished = requestSequence;
    pendingPreview = null;
    setPreviewOrigin(info.origin);
    return info;
  });

  handle(IPC_CHANNELS.stopPreview, async () => {
    clearPreview();
    return params.worker.call("stopPreview");
  });

  handle(IPC_CHANNELS.startDraftPreview, async (_ev, rawReq) => {
    const req = StartDesktopDraftPreviewRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const stopGeneration = previewStopGeneration;
    const draftGeneration = draftStopGeneration;
    const requestSequence = ++previewRequestSequence;
    ++draftStartsInFlight;
    const info = await params.worker.call<BuildDraftPreviewResult>("startDraftPreview", {
      ...req,
      projectSessionId,
      frameAncestorsOrigin: WORKBENCH_ORIGIN,
    }).finally(() => { --draftStartsInFlight; });
    if (stopGeneration !== previewStopGeneration || draftGeneration !== draftStopGeneration ||
        activeProject?.projectSessionId !== projectSessionId || requestSequence < latestPreviewPublished) {
      throw new Error("Draft preview session was superseded");
    }
    if (info.superseded) return info;
    const parsed = new URL(info.baseUrl);
    if (info.isDraft !== true || info.projectId !== req.projectId || info.projectSessionId !== projectSessionId ||
        info.frameAncestorsOrigin !== WORKBENCH_ORIGIN ||
        parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !parsed.port ||
        info.baseUrl !== parsed.origin || info.origin !== parsed.origin) {
      throw new Error("Rejected draft preview origin or project session");
    }
    latestPreviewPublished = requestSequence;
    if (req.deferActivation) {
      pendingPreview = { origin: info.origin, draftGeneration: info.draftGeneration, expiresAt: Date.now() + 30_000 };
    } else {
      pendingPreview = null;
      setPreviewOrigin(info.origin, true);
    }
    return info;
  });

  handle(IPC_CHANNELS.settleDraftPreview, async (_ev, rawReq) => {
    const req = SettleDraftPreviewRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const pending = pendingPreview;
    if (pending?.draftGeneration !== req.draftGeneration) return false;
    const accepted = await params.worker.call<boolean>("settleDraftPreview", { ...req, projectSessionId });
    if (pendingPreview !== pending) return false;
    pendingPreview = null;
    if (accepted) setPreviewOrigin(pending.origin, true);
    return accepted;
  });

  handle(IPC_CHANNELS.stopDraftPreview, (_ev, rawReq) => {
    const req = StopDraftPreviewRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    ++draftStopGeneration;
    pendingPreview = null;
    stopActiveStageCapture();
    if (activePreviewIsDraft) setPreviewOrigin(null);
    return params.worker.call("stopDraftPreview", { ...req, projectSessionId });
  });

  handle(IPC_CHANNELS.startLanPreview, (_ev, rawReq) => {
    const req = StartLanPreviewRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("startLanPreview", { ...req, projectSessionId });
  });

  handle(IPC_CHANNELS.stopLanPreview, () => params.worker.call("stopLanPreview"));

  handle(IPC_CHANNELS.getLanPreviewStatus, () => params.worker.call("getLanPreviewStatus"));

  handle(IPC_CHANNELS.submitTuningSave, (_ev, rawReq) => {
    const req = SubmitTuningSaveRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("submitTuningSave", { ...req, projectSessionId });
  });

  handle(IPC_CHANNELS.getCreatorSessionState, (_ev, rawReq) => {
    const req = GetCreatorSessionStateRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("getCreatorSessionState", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.dispatchEditCommand, (_ev, rawReq) => {
    const req = DispatchEditCommandRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("dispatchEditCommand", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.ackStageRevision, (_ev, rawReq) => {
    const req = AckStageRevisionRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("ackStageRevision", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.undoEditCommand, (_ev, rawReq) => {
    const req = UndoEditCommandRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("undoEditCommand", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.redoEditCommand, (_ev, rawReq) => {
    const req = RedoEditCommandRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("redoEditCommand", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.createCreatorCheckpoint, (_ev, rawReq) => {
    const req = CreateCreatorCheckpointRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("createCreatorCheckpoint", { ...req, projectSessionId }, req.promoteToRevision ? 180_000 : 30_000);
  });

  handle(IPC_CHANNELS.resolveDeclaredNaturalLanguageEdit, (_ev, rawReq) => {
    const req = ResolveDeclaredNaturalLanguageEditRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("resolveDeclaredNaturalLanguageEdit", { ...req, projectSessionId }, 15_000);
  });

  handle(IPC_CHANNELS.planFastFirstPlayable, (_ev, rawReq) => {
    const req = PlanFastFirstPlayableRequestSchema.parse(rawReq);
    return params.worker.call("planFastFirstPlayable", req, 15_000);
  });

  handle(IPC_CHANNELS.listArtRecipes, () => params.worker.call("listArtRecipes", undefined, 15_000));

  handle(IPC_CHANNELS.applyArtRecipe, (_ev, rawReq) => {
    const req = ApplyArtRecipeRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("applyArtRecipe", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.runFeelABReplay, (_ev, rawReq) => {
    const req = RunFeelABReplayRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("runFeelABReplay", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.getQualificationReport, (_ev, rawReq) => {
    const req = GetQualificationReportRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("getQualificationReport", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.listExportTargetsGrouped, (_ev, rawReq) => {
    const req = ListExportTargetsGroupedRequestSchema.parse(rawReq);
    return params.worker.call("listExportTargetsGrouped", req, 15_000);
  });

  handle(IPC_CHANNELS.createStatefulShareBundle, async (_ev, rawReq) => {
    const req = CreateStatefulShareBundleRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const configuredDeployProviders = await listDeployCredentialIds();
    return params.worker.call(
      "createStatefulShareBundle",
      { ...req, projectSessionId, configuredDeployProviders },
      30_000,
    );
  });

  handle(IPC_CHANNELS.importShareFeedback, (_ev, rawReq) => {
    const req = ImportShareFeedbackRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("importShareFeedback", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.submitRollback, (_ev, rawReq) => {
    const req = SubmitRollbackRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("submitRollback", { ...req, projectSessionId });
  });

  handle(IPC_CHANNELS.importAndAdoptLocalAsset, async (_ev, rawReq) => {
    const req = ImportLocalAssetRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    if (!("sourceFilePath" in req)) {
      return params.worker.call("importAndAdoptLocalAsset", { ...req, projectSessionId });
    }
    const canonicalFile = await canonicalize(req.sourceFilePath);
    if (!authorizedImportFiles.has(canonicalFile)) {
      throw new Error("Asset file path was not authorized via native file picker");
    }
    currentSessionFor({ ...req, projectSessionId });
    return params.worker.call("importAndAdoptLocalAsset", { ...req, sourceFilePath: canonicalFile, projectSessionId });
  });

  handle(IPC_CHANNELS.adoptVerifiedAssetToSession, async (_ev, rawReq) => {
    const req = AdoptVerifiedAssetToSessionRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    let canonicalFile: string | undefined;
    if (req.sourceFilePath) {
      canonicalFile = await canonicalize(req.sourceFilePath);
      if (!authorizedImportFiles.has(canonicalFile)) {
        throw new Error("Asset file path was not authorized via native file picker");
      }
      currentSessionFor({ ...req, projectSessionId });
    }
    return params.worker.call("adoptVerifiedAssetToSession", {
      ...req,
      ...(canonicalFile ? { sourceFilePath: canonicalFile } : {}),
      projectSessionId,
    });
  });

  handle(IPC_CHANNELS.submitAgentTurn, (_ev, rawReq) => {
    const req = SubmitAgentTurnRequestSchema.parse(rawReq);
    let projectSessionId: string;
    try {
      projectSessionId = currentSessionFor(req);
    } catch (err) {
      if (req.approvedPlanId) throw new Error("PLAN_STALE: 当前项目会话已切换，请重新规划。");
      throw err;
    }
    return trackMutatingTurn(() =>
      params.worker.call("submitAgentTurn", { ...req, projectSessionId, toolSurface: resolveDesktopToolSurface() }, Infinity),
    );
  });

  handle(IPC_CHANNELS.submitPlanTurn, (_ev, rawReq) => {
    const req = SubmitPlanTurnRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return trackMutatingTurn(() =>
      params.worker.call("submitPlanTurn", { ...req, projectSessionId, toolSurface: resolveDesktopToolSurface() }, Infinity),
    );
  });

  handle(IPC_CHANNELS.enhancePrompt, async (_ev, rawReq) => {
    const req = EnhancePromptRequestSchema.parse(rawReq);
    const projectSessionId = req.projectId
      ? currentSessionFor({ projectId: req.projectId, projectSessionId: req.projectSessionId })
      : undefined;
    const activeRun = { requestId: req.requestId, controller: new AbortController() };
    activeEnhanceRuns.add(activeRun);
    const { signal } = activeRun.controller;
    try {
      const secrets = await readChatSecrets().catch(() => {
        signal.throwIfAborted();
        throw new Error("Could not load stored credentials for chat redaction");
      });
      signal.throwIfAborted();
      try {
        const res = await params.worker.call<EnhancePromptResult>(
          "enhancePrompt",
          {
            ...req,
            ...(projectSessionId ? { projectSessionId } : {}),
          },
          300_000,
          signal,
        );
        signal.throwIfAborted();
        return redactStructuredStrings(res, secrets);
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof Error && err.name === "AbortError") throw makeEnhanceAbortError();
        throw new Error(redactSecrets(err instanceof Error ? err.message : String(err), secrets));
      }
    } finally {
      activeEnhanceRuns.delete(activeRun);
    }
  });

  handle(IPC_CHANNELS.cancelEnhancePrompt, async (_ev, rawReq) => {
    const req = CancelEnhancePromptRequestSchema.parse(rawReq ?? {});
    let cancelled = 0;
    for (const entry of [...activeEnhanceRuns]) {
      if (req.requestId && entry.requestId !== req.requestId) continue;
      activeEnhanceRuns.delete(entry);
      entry.controller.abort(makeEnhanceAbortError());
      cancelled += 1;
    }
    return cancelled > 0 ? { cancelled } : params.worker.cancelEnhancePrompt(req.requestId);
  });

  handle(IPC_CHANNELS.resetChatSession, async (_ev, rawReq) => {
    const req = ResetChatSessionRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const projectId = activeProject!.project.projectId;
    const workspaceDir = activeProject!.workspaceDir;
    const res = await params.worker.call("resetChatSession", { ...req, projectSessionId });
    await params.aiRuntime?.invalidateCodexProject(projectId, workspaceDir).catch((err: unknown) => {
      console.warn("[desktop-ipc] failed to invalidate Codex pool after resetChatSession", {
        projectId,
        projectSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return res;
  });

  const listAiCredentialIds = async () =>
    (await params.secretStore.listConfiguredProviders()).filter((id) => !isDeployCredentialId(id));

  const listDeployCredentialIds = async () => {
    const ids = new Set(await params.secretStore.listConfiguredProviders());
    return DEPLOY_CREDENTIAL_PROVIDER_IDS.filter((provider) => ids.has(`deploy:${provider}`));
  };

  function deployEndpoint(provider: DeployCredentialProviderId, s3Endpoint?: string): string {
    if (provider === "cloudflare-pages") return DEFAULT_CLOUDFLARE_API_BASE;
    if (provider === "github-pages") return DEFAULT_GITHUB_API_BASE;
    const endpoint = assertStrictHttpsUrl(s3Endpoint ?? "", "S3/R2 endpoint");
    if (endpoint.search || endpoint.hash) throw new Error("S3/R2 endpoint must omit query strings and fragments");
    return endpoint.toString().replace(/\/+$/, "");
  }

  const deploySecretSchema = z.object({
    endpoint: z.string(),
    secret: z.string().min(1),
    accessKeyId: z.string().min(1).optional(),
  }).strict();

  async function getDeploySecret(provider: DeployCredentialProviderId, endpoint: string) {
    const raw = await params.secretStore.getSecret(`deploy:${provider}`);
    if (!raw) throw new Error("Save credentials for this deploy provider before publishing");
    let stored: z.infer<typeof deploySecretSchema>;
    try {
      stored = deploySecretSchema.parse(JSON.parse(raw));
    } catch {
      throw new Error("Saved deployment credential is invalid. Save it again before publishing.");
    }
    if (stored.endpoint !== endpoint) {
      throw new Error("Saved deploy credentials are bound to a different endpoint. Save credentials for this endpoint first.");
    }
    return stored;
  }

  async function assertSavedDeployEndpointMatches(
    provider: DeployCredentialProviderId,
    s3Endpoint?: string,
  ): Promise<void> {
    const raw = await params.secretStore.getSecret(`deploy:${provider}`);
    if (!raw) return;
    const endpoint = deployEndpoint(provider, s3Endpoint);
    let stored: z.infer<typeof deploySecretSchema>;
    try {
      stored = deploySecretSchema.parse(JSON.parse(raw));
    } catch {
      throw new Error("Saved deployment credential is invalid. Save it again before publishing.");
    }
    if (stored.endpoint !== endpoint) {
      throw new Error("Saved deploy credentials are bound to a different endpoint. Save credentials for this endpoint first.");
    }
  }

  async function persistDeploymentReceipt(
    workspaceDir: string,
    revision: number,
    receipt: DeployReceipt,
  ): Promise<void> {
    if (!receipt.liveUrl) return;
    const normalizedUrl = normalizeDeployedUrl(receipt.liveUrl);
    const writeTask = deployReceiptWriteChain.then(async () => {
      const metaDir = path.join(workspaceDir, ".pressmake");
      const receiptsPath = path.join(metaDir, "deploy-receipts.json");
      await assertNoSymlinkPath(metaDir, { leaf: "directory", allowMissing: true });
      await assertNoSymlinkPath(receiptsPath, { leaf: "file", allowMissing: true });
      let existing: Array<Record<string, unknown>> = [];
      try {
        const raw = await readFile(receiptsPath, "utf8");
        const parsed = JSON.parse(raw) as { receipts?: unknown };
        if (Array.isArray(parsed?.receipts)) {
          existing = parsed.receipts.filter(
            (item): item is Record<string, unknown> =>
              Boolean(item && typeof item === "object" && !Array.isArray(item)),
          );
        }
      } catch {
        existing = [];
      }
      const nextEntry = {
        revision,
        artifactDigestHex: receipt.artifactDigestHex.toLowerCase(),
        provider: receipt.provider,
        liveUrl: receipt.liveUrl,
        verifiedLive: true,
        publishedAt: receipt.publishedAt,
        deploymentId: receipt.deploymentId,
        ...(receipt.qrSvg ? { qrSvg: receipt.qrSvg } : {}),
      };
      const filtered = existing.filter((item) => {
        if (typeof item.liveUrl !== "string") return false;
        try {
          return normalizeDeployedUrl(item.liveUrl) !== normalizedUrl;
        } catch {
          return false;
        }
      });
      if (receipt.verifiedLive && receipt.publishedAt && receipt.deploymentId) filtered.push(nextEntry);
      if (!receipt.verifiedLive && existing.length === filtered.length) return;
      const bounded = filtered.slice(-32);
      await writeFileAtomicBytes(
        receiptsPath,
        Buffer.from(JSON.stringify({ schemaVersion: 1, receipts: bounded }, null, 2), "utf8"),
        { syncParentDir: true, ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}) },
      );
    });
    deployReceiptWriteChain = writeTask.then(() => undefined, () => undefined);
    await writeTask;
  }

  const readChatSecrets = async (): Promise<string[]> => {
    const providers = await listAiCredentialIds();
    const secrets = await Promise.all(providers.map((provider) => params.secretStore.getSecret(provider)));
    return secrets.map((secret) => {
      if (secret === null) throw new Error("Could not load stored credentials for chat redaction");
      return secret;
    });
  };

  handle(IPC_CHANNELS.compactChatSession, async (_ev, rawReq) => {
    const req = CompactChatSessionRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const projectId = activeProject!.project.projectId;
    const workspaceDir = activeProject!.workspaceDir;
    const secrets = await readChatSecrets();
    const res = await params.worker.call<CompactChatSessionResult>("compactChatSession", { ...req, projectSessionId });
    if (res.afterEntries < res.beforeEntries) {
      await params.aiRuntime?.invalidateCodexProject(projectId, workspaceDir).catch((err: unknown) => {
        console.warn("[desktop-ipc] failed to invalidate Codex pool after compactChatSession", {
          projectId,
          projectSessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
    return redactStructuredStrings(res, secrets);
  });

  handle(IPC_CHANNELS.getChatHistory, async (_ev, rawReq) => {
    const req = GetChatHistoryRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const secrets = await readChatSecrets();
    try {
      const history = await params.worker.call<{ items: ChatHistoryItem[]; adapterKind: string; revision: number }>(
        "getChatHistory", { ...req, projectSessionId },
      );
      return redactStructuredStrings(history, secrets);
    } catch (err) {
      throw new Error(redactSecrets(err instanceof Error ? err.message : String(err), secrets));
    }
  });

  handle(IPC_CHANNELS.generateAndAdoptAsset, (_ev, rawReq) => {
    const req = GenerateAndAdoptAssetRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("generateAndAdoptAsset", { ...req, projectSessionId }, 300_000);
  });

  handle(IPC_CHANNELS.produceUiSkin, (_ev, rawReq) => {
    const req = ProduceUiSkinRequestSchema.parse(rawReq);
    return withActiveSession(req, () => req.action === "discard"
      ? params.worker.call("produceUiSkin", req, 30_000)
      : params.worker.call("produceUiSkin", { ...req, turnToken: req.turnToken ?? randomUUID() }, 300_000));
  });

  handle(IPC_CHANNELS.generateTtsAsset, (_ev, rawReq) => {
    const req = GenerateTtsAssetRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("generateTtsAsset", { ...req, projectSessionId }, 300_000);
  });

  handle(IPC_CHANNELS.processWorkspaceImage, (_ev, rawReq) => {
    const req = ProcessWorkspaceImageRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const turnToken = req.turnToken ?? randomUUID();
    return params.worker.call("processWorkspaceImage", { ...req, projectSessionId, turnToken }, 300_000);
  });

  handle(IPC_CHANNELS.checkWorkspacePixelArt, (_ev, rawReq) => {
    const req = CheckWorkspacePixelArtRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("checkWorkspacePixelArt", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.synthesizeProceduralAudio, (_ev, rawReq) => {
    const req = SynthesizeProceduralAudioRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    if (!req.adoptIntoProject) {
      return params.worker.call("synthesizeProceduralAudio", { ...req, projectSessionId }, 30_000);
    }
    const turnToken = req.turnToken ?? randomUUID();
    return params.worker.call("synthesizeProceduralAudio", { ...req, projectSessionId, turnToken }, 300_000);
  });

  handle(IPC_CHANNELS.generateProcedural3DProp, (_ev, rawReq) => {
    const req = GenerateProcedural3DPropRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    if (!req.adoptIntoProject) {
      return params.worker.call("generateProcedural3DProp", { ...req, projectSessionId }, 30_000);
    }
    const turnToken = req.turnToken ?? randomUUID();
    return params.worker.call("generateProcedural3DProp", { ...req, projectSessionId, turnToken }, 300_000);
  });

  const assetSessionFields = ipcAssetSessionFields;
  const assetOperationFields = ipcAssetOperationFields;
  const mediaWaitSeconds = ipcMediaWaitSeconds;
  const mediaWait = (seconds: number | undefined): [] | [{ waitBudgetMs: number }] =>
    seconds === undefined ? [] : [{ waitBudgetMs: Math.round(seconds * 1000) }];
  const audioJobFields = { ...assetOperationFields, waitSeconds: mediaWaitSeconds, retainForAdoption: z.boolean().optional() };
  const sfxRequestSchema = SfxGenerationRequestSchema.extend(audioJobFields).strict();
  const musicRequestSchema = MusicGenerationRequestSchema.extend(audioJobFields).strict();

  const resolveModel3dReferenceImage = async (
    referenceImage: Model3dReferenceImageIpc | undefined,
    workspaceDir: string,
  ): Promise<Model3dRasterImage | undefined> => {
    if (!referenceImage) return undefined;
    if ("dataBase64" in referenceImage) return referenceImage;
    let bytes: Buffer;
    try {
      if ("workspaceRelPath" in referenceImage) {
        bytes = await createRestrictedWorkspaceOps(workspaceDir).readBytes(referenceImage.workspaceRelPath, {
          maxFileBytes: MAX_MODEL3D_REFERENCE_IMAGE_BYTES,
        });
      } else {
        const canonicalFile = await canonicalizeRealFs(referenceImage.sourceFilePath);
        if (!authorizedImportFiles.has(normalizePathKey(canonicalFile))) throw new Error("Missing import grant");
        bytes = await readRegularFileBounded(canonicalFile, MAX_MODEL3D_REFERENCE_IMAGE_BYTES);
      }
    } catch {
      throw new Error("无法读取参考图，请重新选择当前项目中的图片或从本地选图（最大 10 MB）");
    }
    const parsed = parseModel3dRasterImage(bytes);
    if (!parsed) throw new Error(MODEL3D_REFERENCE_FORMAT_ERROR);
    return parsed;
  };

  // Warm up Draco WASM decoder asynchronously so GLB inspection & intake verify Draco meshes immediately.
  void ensureGlbDracoDecoderReady();

  const requireAiRuntime = () => {
    if (!params.aiRuntime) throw new Error("AI runtime is unavailable");
    return params.aiRuntime;
  };
  const serializeModel3d = async (outcome: Model3dGenerationOutcome, profile?: GlbRuntimeProfile) => {
    if (outcome.outcome !== "completed") return outcome;
    const { bytes, ...metadata } = outcome;
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const payload = { ...metadata, bytes: bytes.byteLength, glbBase64: buffer.toString("base64") };
    try {
      return { ...payload, readiness: await assessGlbRuntimeIntakeAsync(buffer, profile ? { profile } : {}) };
    } catch {
      // Keep a completed provider receipt recoverable even if local GLB inspection fails.
      return { ...payload, readinessUnavailable: true };
    }
  };

  handle(IPC_CHANNELS.generateSfxAsset, (_ev, rawReq) => {
    const { projectSessionId, waitSeconds, ...req } = sfxRequestSchema.parse(rawReq);
    return withActiveSession({ projectId: req.projectId, projectSessionId }, () =>
      requireAiRuntime().generateSfx({ ...req, sessionId: projectSessionId }, new AbortController().signal, ...mediaWait(waitSeconds)));
  });

  handle(IPC_CHANNELS.generateMusicAsset, (_ev, rawReq) => {
    const { projectSessionId, waitSeconds, ...req } = musicRequestSchema.parse(rawReq);
    return withActiveSession({ projectId: req.projectId, projectSessionId }, () =>
      requireAiRuntime().generateMusic({ ...req, sessionId: projectSessionId }, new AbortController().signal, ...mediaWait(waitSeconds)));
  });

  handle(IPC_CHANNELS.generateModel3dAsset, async (_ev, rawReq) => {
    const parsed = model3dRequestSchema.safeParse(rawReq);
    if (!parsed.success) {
      if (parsed.error.issues.some((issue) => issue.path[0] === "idempotencyKey")) {
        throw new Error("3D 任务编号无效（idempotencyKey）");
      }
      throw new Error("3D 生成请求无效，请检查模型描述和参考图格式（PNG、JPG 或 WebP，最大 10 MB）");
    }
    const {
      projectSessionId,
      assetProfile,
      posePreset,
      assetTier,
      waitSeconds,
      referenceImage,
      rig,
      animationPreset,
      animationPresets,
      animationActions,
      animationPrompts,
      animationInPlace,
      ...req
    } = parsed.data;
    const collectionOptions =
      assetProfile || posePreset || assetTier
        ? {
            ...(assetProfile ? { assetProfile } : {}),
            ...(posePreset ? { posePreset } : {}),
            ...(assetTier ? { assetTier } : {}),
          }
        : undefined;
    return await withActiveSession({ projectId: req.projectId, projectSessionId }, async () => {
      const resolvedReferenceImage = await resolveModel3dReferenceImage(referenceImage, activeProject!.workspaceDir);
      currentSessionFor({ projectId: req.projectId, projectSessionId });
      const effectiveMode = resolvedReferenceImage ? "image-to-3d" : req.mode;
      const effectivePrompt = req.prompt?.trim() || "Generate a clean game-ready 3D model matching the reference image";
      const result = await requireAiRuntime().generateModel3d(
        {
          ...req,
          prompt: effectivePrompt,
          ...(assetProfile !== undefined ? { assetProfile } : {}),
          ...(posePreset !== undefined ? { posePreset } : {}),
          ...(rig !== undefined ? { rig } : {}),
          ...(animationPreset !== undefined ? { animationPreset } : {}),
          ...(animationPresets !== undefined ? { animationPresets } : {}),
          ...(animationActions !== undefined ? { animationActions } : {}),
          ...(animationPrompts !== undefined ? { animationPrompts } : {}),
          ...(animationInPlace !== undefined ? { animationInPlace } : {}),
          ...(effectiveMode !== undefined ? { mode: effectiveMode } : {}),
          ...(resolvedReferenceImage ? { referenceImage: resolvedReferenceImage } : {}),
          ...(collectionOptions ? { collectionOptions } : {}),
        },
        new AbortController().signal,
        ...mediaWait(waitSeconds),
      );
      currentSessionFor({ projectId: req.projectId, projectSessionId });
      return await serializeModel3d(result, assetProfile);
    });
  });

  handle(IPC_CHANNELS.resumeMediaOperation, async (_ev, rawReq) => {
    const req = z.object({
      ...assetSessionFields, kind: MediaOperationKindSchema, operationId: MediaOperationIdSchema,
      assetProfile: z.enum(GLB_RUNTIME_PROFILES).optional(),
      waitSeconds: mediaWaitSeconds,
    }).strict().parse(rawReq);
    return await withActiveSession(req, async () => {
      const result = await requireAiRuntime().resumeMediaOperation(
        req.projectId,
        req.kind,
        req.operationId,
        new AbortController().signal,
        ...mediaWait(req.waitSeconds),
      );
      if (result.kind !== "model3d") return result;
      currentSessionFor(req);
      // Journal-persisted collectionOptions ALWAYS take precedence over legacy/compat IPC args.
      const resolvedProfile = result.collectionOptions?.assetProfile ?? req.assetProfile;
      return {
        ...result,
        result: await serializeModel3d(result.result, resolvedProfile),
      };
    });
  });

  handle(IPC_CHANNELS.probeBlenderStatus, () => discoverBlenderCli());

  handle(IPC_CHANNELS.convertBlendToGlb, (_ev, rawReq) => {
    const req = ConvertBlendToGlbRequestSchema.parse(rawReq);
    return trackMutatingTurn(() => withActiveSession(req, () => params.worker.call("convertBlendToGlb", req, 420_000)));
  });

  const resolveUserLibraryDir = (): string =>
    path.join(
      typeof app.getPath === "function" ? app.getPath("userData") : path.dirname(params.managedProjectsRoot),
      "library",
    );

  const resolveLibraryRoots = (): readonly string[] => {
    const runtimeRoots = params.aiRuntime?.getLibraryRoots() ?? [];
    const userDir = resolveUserLibraryDir();
    return runtimeRoots.includes(userDir) ? runtimeRoots : [userDir, ...runtimeRoots];
  };

  handle(IPC_CHANNELS.searchAssetLibrary, (_ev, rawReq) => {
    const req = z.object({
      ...assetSessionFields,
      query: z.string().max(160).optional(),
      kind: z.enum(["all", "image", "audio", "model3d"]).optional(),
      tag: z.string().max(64).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }).strict().parse(rawReq);
    return withActiveSession(req, async () => {
      const ops = createRestrictedWorkspaceOps(activeProject!.workspaceDir);
      const items = await searchAssetLibrary(ops, {
        ...(req.query !== undefined ? { query: req.query } : {}),
        ...(req.kind !== undefined ? { kind: req.kind } : {}),
        ...(req.tag !== undefined ? { tag: req.tag } : {}),
        ...(req.limit !== undefined ? { limit: req.limit } : {}),
        libraryRoots: resolveLibraryRoots(),
      });
      return { items };
    });
  });

  const libraryImportMetadata = {
    targetRelPath: z.string().trim().min(1).max(256),
    tags: z.array(z.string().trim().min(1).max(48)).max(16).optional(),
    attribution: z.object({
      license: z.string().trim().min(1).max(160),
      author: z.string().trim().max(160).optional(),
      sourceUrl: z.string().trim().max(512).optional(),
      title: z.string().trim().max(160).optional(),
      notes: z.string().trim().max(400).optional(),
    }).strict().optional(),
  };
  const libraryImportSchema = z.union([
    z.object({ ...libraryImportMetadata, sourcePath: z.string().min(1).max(1024) }).strict(),
    z.object({ ...libraryImportMetadata, ...assetSessionFields, workspaceRelPath: z.string().min(1).max(256) }).strict(),
  ]);
  handle(IPC_CHANNELS.importAssetToUserLibrary, async (_ev, rawReq) => {
    const req = libraryImportSchema.parse(rawReq);
    const attribution = req.attribution
      ? {
          license: req.attribution.license,
          ...(req.attribution.author ? { author: req.attribution.author } : {}),
          ...(req.attribution.sourceUrl ? { sourceUrl: req.attribution.sourceUrl } : {}),
          ...(req.attribution.title ? { title: req.attribution.title } : {}),
          ...(req.attribution.notes ? { notes: req.attribution.notes } : {}),
        }
      : undefined;
    const options = {
      libraryDir: resolveUserLibraryDir(), targetRelPath: req.targetRelPath,
      ...(req.tags ? { tags: req.tags } : {}),
      ...(attribution ? { attribution } : {}),
    };
    if ("workspaceRelPath" in req) {
      const bytes = await withActiveSession(req, async () => {
        const relPath = assertTrackedSourcePath(req.workspaceRelPath);
        const kind = classifyLibraryAssetKind(relPath);
        if (!kind || kind !== classifyLibraryAssetKind(req.targetRelPath)) {
          throw new Error("Workspace library import requires a tracked media file of the same kind");
        }
        const maxFileBytes = kind === "model3d" ? MAX_MODEL3D_FILE_BYTES : MAX_MEDIA_FILE_BYTES;
        return createRestrictedWorkspaceOps(activeProject!.workspaceDir).readBytes(relPath, { maxFileBytes });
      });
      return importAssetToUserLibrary({ ...options, bytes });
    }
    const sourcePath = await canonicalize(req.sourcePath);
    if (!authorizedImportFiles.has(sourcePath)) {
      throw new Error("Source file was not authorized via the native file picker");
    }
    return importAssetToUserLibrary({ ...options, sourcePath });
  });

  handle(IPC_CHANNELS.useAssetFromLibrary, (_ev, rawReq) => {
    const req = UseAssetFromLibraryRequestSchema.parse(rawReq);
    return trackMutatingTurn(() => withActiveSession(req, () => params.worker.call("useAssetFromLibrary", req, 180_000)));
  });

  handle(IPC_CHANNELS.adoptInlineGeneratedImage, (_ev, rawReq) => {
    const req = AdoptInlineGeneratedImageRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("adoptInlineGeneratedImage", { ...req, projectSessionId }, 180_000);
  });

  handle(IPC_CHANNELS.updateLockedRules, (_ev, rawReq) => {
    const req = UpdateLockedRulesRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("updateLockedRules", { ...req, projectSessionId }, 120_000);
  });

  handle(IPC_CHANNELS.updateArtDirection, (_ev, rawReq) => {
    const req = UpdateArtDirectionRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("updateArtDirection", { ...req, projectSessionId }, 120_000);
  });

  handle(IPC_CHANNELS.listProjectSkills, (_ev, rawReq) => {
    const req = ListProjectSkillsRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("listProjectSkills", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.saveProjectSkill, (_ev, rawReq) => {
    const req = SaveProjectSkillRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("saveProjectSkill", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.deleteProjectSkill, (_ev, rawReq) => {
    const req = DeleteProjectSkillRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("deleteProjectSkill", { ...req, projectSessionId }, 30_000);
  });

  handle(IPC_CHANNELS.cancelActiveTurn, (_ev, rawReq) => {
    if (!activeProject) {
      return { outcome: "no_active_turn" as const };
    }
    const parsed = CancelActiveTurnRequestSchema.parse(rawReq ?? {});
    const projectId = parsed.projectId ?? "";
    const projectSessionId = currentSessionFor({
      projectId,
      projectSessionId: parsed.projectSessionId,
    });
    if (!parsed.turnToken) {
      throw new Error(`Missing required turnToken for cancelling turn on "${projectId}"`);
    }
    return params.worker.call("cancelActiveTurn", {
      ...parsed,
      projectId,
      projectSessionId,
      turnToken: parsed.turnToken,
    });
  });

  handle(IPC_CHANNELS.runFullShipVerification, async (_ev, rawReq) => {
    const req = RunFullShipVerificationRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const res = await trackMutatingTurn(() =>
      params.worker.call<RunFullShipVerificationRpcResult>(
        "runFullShipVerification",
        { ...req, projectSessionId },
        300_000,
      ),
    );
    const snap = res.snapshot as StudioProjectSnapshot | undefined;
    if (snap && activeProject?.projectSessionId === snap.projectSessionId) {
      activeProject = snap;
    }
    return res;
  });

  handle(IPC_CHANNELS.getShareSummary, async (_ev, rawReq) => {
    const req = GetShareSummaryRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const configuredDeployProviders = await listDeployCredentialIds();
    return params.worker.call<StudioShareSummaryResult>("getShareSummary", {
      ...req,
      projectSessionId,
      configuredDeployProviders,
    });
  });

  handle(IPC_CHANNELS.getRevisionEvidence, async (_ev, rawReq) => {
    const req = GetRevisionEvidenceRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const workspaceDir = activeProject!.workspaceDir;
    const res = await params.worker.call<{
      revision: unknown;
      evidence: unknown;
      resolvedFramePaths: string[];
      auditedActionFrames?: { path: string; sha256Hex: string; tick: number }[];
    }>("getRevisionEvidence", { ...req, projectSessionId });
    const evidenceRoot = path.join(workspaceDir, ".pressmake", "cas", "evidence");

    // Convert verified regular non-symlink frame PNGs into bounded data URLs in Main
    // so Renderer never reads `file://` and Main never follows symlinks outside evidenceRoot!
    async function readFrame(framePath: string, expectedHash?: string) {
      try {
        const safePath = await assertSafeRegularFileInsideRoot(framePath, evidenceRoot);
        const st = await lstat(safePath);
        if (!st.isFile() || st.size > 4 * 1024 * 1024) return;
        const buf = await readFile(safePath);
        if (expectedHash && createHash("sha256").update(buf).digest("hex") !== expectedHash) return;
        return {
          name: path.basename(safePath),
          dataUrl: `data:image/png;base64,${buf.toString("base64")}`,
        };
      } catch {
        // skip unreadable or non-conforming frame
      }
    }
    const frames = [];
    for (const file of res.resolvedFramePaths.slice(0, 12)) {
      const frame = await readFrame(file);
      if (frame) frames.push(frame);
    }
    const auditFrames = [];
    for (const proof of res.auditedActionFrames?.slice(0, 2) ?? []) {
      const frame = await readFrame(proof.path, proof.sha256Hex);
      if (frame) auditFrames.push({ ...frame, tick: proof.tick });
    }
    currentSessionFor({ ...req, projectSessionId });
    return {
      revision: res.revision,
      evidence: res.evidence,
      frames,
      auditFrames,
    };
  });

  handle(IPC_CHANNELS.getRevisionSummary, async (_ev, rawReq) => {
    const req = GetRevisionSummaryRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("getRevisionSummary", { ...req, projectSessionId });
  });

  handle(IPC_CHANNELS.exportRevisionZip, async (_ev, rawReq) => {
    const req = ExportRevisionZipRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const realPath = await consumeExportPath(req.outZipPath, "zip");
    currentSessionFor({ ...req, projectSessionId });
    return params.worker.call("exportRevisionZip", { ...req, outZipPath: realPath, projectSessionId });
  });

  handle(IPC_CHANNELS.exportSingleFileHtml, async (_ev, rawReq) => {
    const req = ExportSingleFileHtmlRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const realPath = await consumeExportPath(req.outHtmlPath, "html");
    currentSessionFor({ ...req, projectSessionId });
    return params.worker.call(
      "exportSingleFileHtml",
      { ...req, outHtmlPath: realPath, projectSessionId },
      180_000,
    );
  });

  handle(IPC_CHANNELS.exportSourceZip, async (_ev, rawReq) => {
    const req = ExportSourceZipRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const realPath = await consumeExportPath(req.outZipPath, "zip");
    currentSessionFor({ ...req, projectSessionId });
    return params.worker.call("exportSourceZip", { ...req, outZipPath: realPath, projectSessionId }, 180_000);
  });

  handle(IPC_CHANNELS.listExportTargetProfiles, () => EXPORT_TARGET_PROFILES);

  handle(IPC_CHANNELS.exportTargetPackage, async (_ev, rawReq) => {
    const req = ExportTargetPackageIpcRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const profile = getExportTargetProfile(req.targetId as ExportTargetId);
    const realPath = await consumeExportPath(req.outPath, profile.format);
    currentSessionFor({ ...req, projectSessionId });
    return params.worker.call(
      "exportTargetPackage",
      { ...req, outPath: realPath, projectSessionId },
      180_000,
    );
  });

  async function resolveApprovedGodotExecutable() {
    if (!params.godotService) throw new Error("Godot service is unavailable");
    const saved = await params.godotService.getSavedGodotPath();
    const executable = await findGodotExecutable(saved || undefined);
    return executable ? pinGodotExecutable(executable) : null;
  }

  handle(IPC_CHANNELS.checkGodotDesktopTemplates, async (_ev, rawReq) => {
    const { projectId, projectSessionId, ...req } = CheckGodotDesktopTemplatesIpcRequestSchema.parse(rawReq);
    currentSessionFor({ projectId, projectSessionId });
    const executablePin = await resolveApprovedGodotExecutable();
    currentSessionFor({ projectId, projectSessionId });
    return params.worker.call("checkGodotDesktopTemplates", { ...req, executablePin }, 60_000);
  });

  handle(IPC_CHANNELS.exportGodotDesktop, async (_ev, rawReq) => {
    const req = ExportGodotDesktopIpcRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const realPath = await consumeExportPath(req.outPath, "zip");
    const executablePin = await resolveApprovedGodotExecutable();
    currentSessionFor({ ...req, projectSessionId });
    return params.worker.call(
      "exportGodotDesktop",
      { ...req, outPath: realPath, projectSessionId, executablePin },
      300_000,
    );
  });

  handle(IPC_CHANNELS.publishProjectToCloud, async (_ev, rawReq) => {
    const req = PublishProjectToCloudRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const targetWorkspaceDir = activeProject!.workspaceDir;
    const allowPreviewShare = req.allowPreviewShare === true;
    const authorizedZipPath =
      req.providerId === "byo-zip"
        ? await consumeExportPath(
            req.outZipPath || String(req.config.outZipPath ?? ""),
            "zip",
          )
        : undefined;
    currentSessionFor({ ...req, projectSessionId });

    const assertCloudShareReady = async () => {
      const shareSummary = await params.worker.call<StudioShareSummaryResult>("getShareSummary", {
        projectId: req.projectId,
        projectSessionId,
        revision: req.revision,
      });
      const status = shareSummary?.readiness?.status ?? shareSummary?.readiness?.verificationStatus ?? "unverified";
      if (status === "gameplay_verified" || (allowPreviewShare && status === "boot_smoke_only")) return;
      const detail = status === "failed" ? "未通过发布前全量体检" : "尚未通过双端全量验收";
      throw new Error(`当前版本 (v${req.revision}) ${detail}。请先运行「发布前全量体检」(runFullShipVerification) 后再上传。`);
    };
    if (req.providerId !== "byo-zip") {
      await assertSavedDeployEndpointMatches(
        req.providerId,
        req.providerId === "s3-r2" ? String(req.config.endpoint ?? "") : undefined,
      );
      await assertCloudShareReady();
      currentSessionFor({ ...req, projectSessionId });
    }

    const sealed = await params.worker.call<ReadSealedArtifactEntriesResult>("readSealedArtifactEntries", {
      projectId: req.projectId,
      projectSessionId,
      revision: req.revision,
      ...(req.providerId === "byo-zip" ? {} : { publication: allowPreviewShare ? "preview" : "public" }),
    });
    currentSessionFor({ ...req, projectSessionId });

    const stagingDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-deploy-"));
    const secretsToRedact: string[] = [];
    try {
      for (const entry of sealed.files) {
        const safeRel = assertSafeRelativePosixPath(entry.relPath);
        const dest = path.join(stagingDir, safeRel);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, Buffer.from(entry.bytesBase64, "base64"));
      }

      const deployInput = {
        artifactDir: stagingDir,
        artifactDigestHex: sealed.artifactDigestHex,
        sourceDigestHex: sealed.sourceRev,
        projectTitle: sealed.projectName,
        entry: sealed.entry,
        criticalPaths: criticalPublishAssetPaths(sealed.files.map((file) => file.relPath)),
        verifyLive: req.verifyLive !== false,
      };
      const cfg = req.config;
      const deployToCloud = (deploy: () => Promise<DeployReceipt>) => withExclusiveWorkspaceLock(
        path.join(targetWorkspaceDir, ".pressmake", "cas", "locks"),
        targetWorkspaceDir,
        async () => {
          await assertCloudShareReady();
          currentSessionFor({ ...req, projectSessionId });
          const uploaded = await deploy();
          if (uploaded.artifactDigestHex.toLowerCase() !== sealed.artifactDigestHex.toLowerCase()) {
            throw new Error("Deployment receipt does not match the uploaded artifact digest");
          }
          try {
            await persistDeploymentReceipt(targetWorkspaceDir, req.revision, uploaded);
          } catch (err) {
            uploaded.warnings.push(`Deployment completed but its local receipt could not be saved: ${redactSecrets(String(err), secretsToRedact)}`);
          }
          return uploaded;
        },
      );
      let receipt: DeployReceipt;

      if (req.providerId === "byo-zip") {
        const adapter = new ByoZipDeployAdapter();
        receipt = await adapter.deploy(deployInput, {
          outZipPath: authorizedZipPath!,
          includeDoubleClickLaunchers: Boolean(cfg.includeDoubleClickLaunchers),
          ...(typeof cfg.plannedLiveUrl === "string" && cfg.plannedLiveUrl.trim()
            ? { plannedLiveUrl: cfg.plannedLiveUrl.trim() }
            : {}),
          ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
        });
      } else if (req.providerId === "cloudflare-pages") {
        const apiBaseUrl = deployEndpoint(req.providerId);
        const { secret: apiToken } = await getDeploySecret(req.providerId, apiBaseUrl);
        currentSessionFor({ ...req, projectSessionId });
        secretsToRedact.push(apiToken);
        const adapter = new CloudflarePagesDeployAdapter();
        receipt = await deployToCloud(() => adapter.deploy(deployInput, {
          accountId: String(cfg.accountId ?? "").trim(),
          projectName: String(cfg.projectName ?? "").trim(),
          apiToken,
          apiBaseUrl,
          ...(typeof cfg.branch === "string" && cfg.branch.trim() ? { branch: cfg.branch.trim() } : {}),
          ...(typeof cfg.customLiveUrl === "string" && cfg.customLiveUrl.trim()
            ? { customLiveUrl: cfg.customLiveUrl.trim() }
            : {}),
        }));
      } else if (req.providerId === "s3-r2") {
        const endpoint = deployEndpoint(req.providerId, String(cfg.endpoint ?? ""));
        const { accessKeyId, secret: secretAccessKey } = await getDeploySecret(req.providerId, endpoint);
        currentSessionFor({ ...req, projectSessionId });
        if (!accessKeyId) throw new Error("Saved S3/R2 credential is missing its Access Key ID");
        secretsToRedact.push(accessKeyId, secretAccessKey);
        const adapter = new S3R2DeployAdapter();
        receipt = await deployToCloud(() => adapter.deploy(deployInput, {
          endpoint,
          bucket: String(cfg.bucket ?? "").trim(),
          region: String(cfg.region ?? "auto").trim(),
          accessKeyId,
          secretAccessKey,
          ...(typeof cfg.keyPrefix === "string" && cfg.keyPrefix.trim()
            ? { keyPrefix: cfg.keyPrefix.trim() }
            : {}),
          publicBaseUrl: String(cfg.publicBaseUrl ?? "").trim(),
        }));
      } else {
        const apiBaseUrl = deployEndpoint(req.providerId);
        const { secret: token } = await getDeploySecret(req.providerId, apiBaseUrl);
        currentSessionFor({ ...req, projectSessionId });
        secretsToRedact.push(token);
        const adapter = new GitHubPagesDeployAdapter();
        receipt = await deployToCloud(() => adapter.deploy(deployInput, {
          owner: String(cfg.owner ?? "").trim(),
          repo: String(cfg.repo ?? "").trim(),
          token,
          apiBaseUrl,
          ...(typeof cfg.branch === "string" && cfg.branch.trim() ? { branch: cfg.branch.trim() } : {}),
          ...(typeof cfg.cname === "string" && cfg.cname.trim() ? { cname: cfg.cname.trim() } : {}),
          ...(typeof cfg.liveUrl === "string" && cfg.liveUrl.trim() ? { liveUrl: cfg.liveUrl.trim() } : {}),
        }));
      }

      if (receipt.verifiedLive && !allowPreviewShare && req.providerId !== "byo-zip" &&
          activeProject?.projectSessionId === projectSessionId) {
        try {
          const updated = await params.worker.call<StudioProjectSnapshot>("markRevisionPublished", {
            projectId: req.projectId,
            projectSessionId,
            revision: req.revision,
            expectedDigestHex: sealed.artifactDigestHex,
          });
          if (activeProject?.projectSessionId === updated.projectSessionId) activeProject = updated;
        } catch (err) {
          receipt.warnings.push(`Deployment verified live but the local release status could not be updated: ${redactSecrets(String(err), secretsToRedact)}`);
        }
      }

      return {
        ok: receipt.verifiedLive || req.providerId === "byo-zip",
        providerId: receipt.provider,
        url: receipt.liveUrl,
        deploymentId: receipt.deploymentId,
        verifiedLive: receipt.verifiedLive,
        uploadedFiles: receipt.uploadedFileCount,
        totalBytes: receipt.totalBytes,
        ...(receipt.localOutputPath ? { outZipPath: receipt.localOutputPath } : {}),
        ...(receipt.qrSvg ? { qrSvg: receipt.qrSvg } : {}),
        warnings: receipt.warnings,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(redactSecrets(msg, secretsToRedact));
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  const gameServicesStatus = (projectSessionId: string) => {
    const grant = activeGameServicesGrant?.grant;
    if (grant?.projectSessionId === projectSessionId) {
      return { enabled: true, origin: grant.baseUrl, wsUrl: grant.wsUrl, httpUrl: grant.baseUrl };
    }
    return { enabled: false, origin: null, wsUrl: null, httpUrl: null };
  };

  handle(IPC_CHANNELS.getGameServicesConfig, (_ev, rawReq) => {
    const req = GetGameServicesConfigRequestSchema.parse(rawReq);
    return gameServicesStatus(currentSessionFor(req));
  });

  handle(IPC_CHANNELS.setGameServicesOptIn, async (_ev, rawReq) => {
    const req = SetGameServicesOptInRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const workspaceDir = activeProject!.workspaceDir;
    const revoked = revokeActiveGameServices();
    const sequence = gameServicesOptInSeq;
    if (!req.enabled) {
      await revoked;
      return gameServicesStatus(projectSessionId);
    }
    if (!params.getGameServicesBroker) {
      throw new Error("当前运行环境未启用本地联机与云存档服务代理");
    }
    const [broker, canonicalWorkspace] = await Promise.all([
      params.getGameServicesBroker(),
      canonicalizeRealFs(workspaceDir),
    ]);
    if (sequence !== gameServicesOptInSeq) return gameServicesStatus(projectSessionId);
    currentSessionFor({ ...req, projectSessionId });
    const projectScope = createHash("sha256")
      .update(JSON.stringify([normalizePathKey(canonicalWorkspace), req.projectId]))
      .digest("hex");
    const grant = broker.grantProjectAccess(req.projectId, projectSessionId, { projectScope });
    broker.setPreviewOrigin(projectSessionId, activePreviewOrigin);
    activeGameServicesGrant = { broker, grant };
    params.onGameServicesOriginChanged?.(grant.baseUrl);
    try {
      await params.worker.call("setPreviewGameServicesOrigin", {
        projectId: req.projectId,
        projectSessionId,
        sequence,
        origin: grant.baseUrl,
      });
    } catch (err) {
      if (sequence === gameServicesOptInSeq) {
        await revokeActiveGameServices();
        throw err;
      }
    }
    return gameServicesStatus(projectSessionId);
  });

  handle(IPC_CHANNELS.listInstalledPlugins, async (_ev, rawReq) => {
    const req = ListInstalledPluginsIpcRequestSchema.parse(rawReq);
    const userDataDir =
      typeof app.getPath === "function" ? app.getPath("userData") : path.dirname(params.managedProjectsRoot);
    const userPluginRoots = [path.join(userDataDir, "plugins")];
    const projectSessionId = req?.projectId
      ? currentSessionFor({ projectId: req.projectId, projectSessionId: req.projectSessionId })
      : undefined;
    return params.worker.call("listInstalledPlugins", {
      ...(req?.projectId && projectSessionId ? { projectId: req.projectId, projectSessionId } : {}),
      userPluginRoots,
    });
  });

  handle(IPC_CHANNELS.checkForAppUpdates, async (_ev, rawReq) => {
    const req = CheckForAppUpdatesIpcRequestSchema.parse(rawReq);
    const userDataDir =
      typeof app.getPath === "function" ? app.getPath("userData") : path.dirname(params.managedProjectsRoot);
    const currentVersion = typeof app.getVersion === "function" ? app.getVersion() : "0.1.0";
    const result = await checkForAppUpdates({
      currentVersion,
      cacheFilePath: path.join(userDataDir, "update-check-cache.json"),
      isSmokeTest: process.env.PRESSMAKE_SMOKE_TEST === "1",
      ...(req?.forceRefresh !== undefined ? { forceRefresh: req.forceRefresh } : {}),
    });
    return {
      status: result.status,
      currentVersion: result.currentVersion,
      ...(result.latestVersion ? { latestVersion: result.latestVersion } : {}),
      ...(result.releaseUrl ? { releaseUrl: result.releaseUrl } : {}),
      ...(result.error ? { message: result.error } : result.notes ? { message: result.notes } : {}),
      checkedAt: new Date(result.checkedAtMs).toISOString(),
    };
  });

  handle(IPC_CHANNELS.saveProjectCover, async (_ev, rawReq) => {
    const req = SaveProjectCoverRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const targetProject = activeProject;
    if (!targetProject) throw new Error("No active Press Make project");
    const processed = processProjectCoverPng(req.pngDataUrl);
    currentSessionFor({ ...req, projectSessionId });
    if (activeProject?.workspaceDir !== targetProject.workspaceDir) {
      throw new Error("Active project changed while saving cover");
    }
    await writeProjectCoverAtomic(targetProject.workspaceDir, processed.pngBuffer);
    return {
      ok: true as const,
      coverDataUrl: processed.coverDataUrl,
      width: processed.width,
      height: processed.height,
      bytes: processed.pngBuffer.byteLength,
    };
  });

  handle(IPC_CHANNELS.saveStageClip, async (_ev, rawReq) => {
    const req = SaveStageClipRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const realPath = await consumeExportPath(req.outClipPath, "clip");
    currentSessionFor({ ...req, projectSessionId });
    const clipBuf = verifyAndDecodeStageClipWebm(req.bytesBase64);
    const written = await writeFileAtomicBytes(
      realPath,
      clipBuf,
      params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : undefined,
    );
    return { ok: true as const, outClipPath: written, bytes: clipBuf.byteLength };
  });

  handle(IPC_CHANNELS.exportDiagnosticsZip, async (_ev, rawReq) => {
    const req = ExportDiagnosticsZipRequestSchema.parse(rawReq);
    const realPath = await consumeDiagnosticsExportPath(req.outZipPath);
    const knownSecrets: string[] = [];
    const redactionFailures: DiagnosticsRedactionFailure[] = [];
    const recordRedactionFailure = (source: DiagnosticsRedactionFailure) => {
      redactionFailures.push(source);
      // Secure storage errors can contain credentials that are unavailable for redaction.
      console.warn("[desktop-ipc] exportDiagnosticsZip: redaction incomplete", { source });
    };
    const writeBundle = async ({ zipBuffer, fileCount }: { zipBuffer: Buffer; fileCount: number }) => ({
      ok: true as const,
      outZipPath: await writeFileAtomicBytes(
        realPath,
        zipBuffer,
        params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : undefined,
      ),
      fileCount,
      zipBytes: zipBuffer.byteLength,
    });

    let encryptionAvailable: boolean;
    try {
      encryptionAvailable = await params.secretStore.isEncryptionAvailable();
    } catch {
      encryptionAvailable = false;
    }
    let credentialIds: string[] = [];
    const sharedCloudStore = params.cloudSecretStore === params.secretStore;
    if (!encryptionAvailable) {
      recordRedactionFailure("secure_storage");
    } else {
      try {
        credentialIds = await params.secretStore.listConfiguredProviders();
      } catch {
        recordRedactionFailure("credential_list");
      }
      for (const id of credentialIds) {
        if (sharedCloudStore && id === CLOUD_SESSION_SECRET_KEY) continue;
        try {
          const secret = await params.secretStore.getSecret(id);
          if (secret?.trim()) knownSecrets.push(secret);
          else recordRedactionFailure("provider_secret");
        } catch {
          recordRedactionFailure("provider_secret");
        }
      }
      try {
        const cloudToken = await cloudIpc.getActiveTokenForRedaction();
        if (cloudToken) knownSecrets.push(cloudToken);
        else if (sharedCloudStore && credentialIds.includes(CLOUD_SESSION_SECRET_KEY)) recordRedactionFailure("cloud_token");
      } catch {
        recordRedactionFailure("cloud_token");
      }
    }
    if (redactionFailures.length) {
      return {
        ...await writeBundle(buildRedactionIncompleteDiagnosticsZip(redactionFailures)),
        redactionDegraded: true as const,
        redactionWarningCount: redactionFailures.length,
      };
    }

    const probeFailed = (probe: string) => {
      console.warn("[desktop-ipc] exportDiagnosticsZip: diagnostic probe failed", { probe });
      return null;
    };
    const settings = params.aiRuntime
      ? await params.aiRuntime.getSettings().catch(() => probeFailed("ai_settings")) ?? AiSettingsSchema.parse({})
      : AiSettingsSchema.parse({});
    const codexRaw =
      params.aiRuntime && typeof params.aiRuntime.probeCodex === "function"
        ? await params.aiRuntime.probeCodex().catch(() => probeFailed("codex"))
        : null;
    const claudeRaw =
      params.aiRuntime && typeof params.aiRuntime.probeClaudeCode === "function"
        ? await params.aiRuntime.probeClaudeCode().catch(() => probeFailed("claude_code"))
        : null;
    const antigravityRaw =
      params.aiRuntime && typeof params.aiRuntime.probeAcpAgent === "function"
        ? await params.aiRuntime.probeAcpAgent({ agentId: "antigravity" }).catch(() => probeFailed("antigravity"))
        : null;
    const godotRaw =
      params.godotService && typeof params.godotService.probeStatus === "function"
        ? await params.godotService.probeStatus().catch(() => probeFailed("godot"))
        : null;
    const cur = activeProject;
    return writeBundle(buildRedactedDiagnosticsZip({
      appVersion: typeof app.getVersion === "function" ? app.getVersion() : "0.1.0",
      isPackaged: params.isPackaged,
      electronVersion: process.versions.electron || "unknown",
      chromiumVersion: process.versions.chrome || "unknown",
      encryptionAvailable,
      activeEngine: settings.activeEngine,
      configuredProviderIds: credentialIds,
      customProviderCount: settings.customProviders?.length ?? 0,
      imageDefaultConfigured: Boolean(settings.mediaDefaults?.image),
      speechDefaultConfigured: Boolean(settings.mediaDefaults?.speech),
      codexStatus: codexRaw
        ? {
            found: codexRaw.found,
            compatible: codexRaw.compatible,
            signedIn: codexRaw.signedIn,
            version: codexRaw.version,
          }
        : null,
      claudeStatus: claudeRaw
        ? {
            found: claudeRaw.found,
            compatible: claudeRaw.compatible,
            signedIn: claudeRaw.signedIn,
            version: claudeRaw.version,
          }
        : null,
      antigravityStatus: antigravityRaw
        ? {
            found: antigravityRaw.found,
            compatible: antigravityRaw.compatible,
            signedIn: antigravityRaw.signedIn,
            version: antigravityRaw.version,
          }
        : null,
      godotStatus: godotRaw
        ? {
            available: godotRaw.available,
            found: godotRaw.found,
            version: godotRaw.version ?? null,
            webTemplatesInstalled: godotRaw.webTemplatesInstalled,
            problem: godotRaw.problem,
          }
        : null,
      activeProject: cur
        ? {
            engineId: cur.project.engineId,
            previewRev: cur.pointers.previewRev,
            revisionCount: cur.revisions.length,
            needsRepair: cur.bootstrapState === "needs_repair",
          }
        : null,
      knownSecrets,
    }));
  });

  handle(IPC_CHANNELS.duplicateProject, (_ev, rawReq) =>
    runLifecycleSerialized(async () => {
      const req = DuplicateManagedProjectRequestSchema.parse(rawReq);
      const realSource = await canonicalizeRealFs(req.sourceWorkspaceDir);
      const canonicalSource = normalizePathKey(realSource);
      const managedRootFs = await getCanonicalManagedRootFs();
      const canonicalManagedRoot = normalizePathKey(managedRootFs);
      if (
        !authorizedProjectDirs.has(canonicalSource) &&
        !isInsideCanonicalDir(canonicalManagedRoot, canonicalSource)
      ) {
        throw new Error("Source project directory was not authorized for duplication");
      }
      const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const targetDir = path.join(managedRootFs, `${sanitizeSlug(req.newName)}-${stamp}`);
      const realTarget = await canonicalizeRealFs(targetDir);
      if (!isInsideCanonicalDir(canonicalManagedRoot, normalizePathKey(realTarget))) {
        throw new Error("Allocated duplicate directory escapes managed projects root");
      }
      const res = await params.worker.call<{
        project: { projectId: string; name: string };
        workspaceDir: string;
        canonicalWorkspaceDir: string;
        sourceRev: string;
      }>(
        "duplicateProject",
        {
          sourceWorkspaceDir: realSource,
          targetDir: realTarget,
          newName: req.newName,
        },
        180_000,
      );
      authorizedProjectDirs.add(await canonicalize(res.canonicalWorkspaceDir));
      return res;
    }),
  );

  handle(IPC_CHANNELS.listWorkspaceFiles, async (_ev, rawReq) => {
    const req = ListWorkspaceFilesRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const files = await params.worker.call<WorkspaceFileEntry[]>("listWorkspaceFiles", { ...req, projectSessionId });
    if (!req.mediaOperations?.length) return files;
    currentSessionFor({ ...req, projectSessionId });
    try {
      const completedByHash = params.aiRuntime?.readCompletedMediaOperationHashes?.(req.projectId, req.mediaOperations);
      return files.map((file) => {
        const operations = file.sourceContentHash && completedByHash?.get(file.sourceContentHash);
        return operations ? { ...file, collectedMediaOperations: operations } : file;
      });
    } catch {
      // Keep file browsing and task recovery available if the journal cannot be read.
      return files;
    }
  });

  handle(IPC_CHANNELS.readWorkspaceFile, (_ev, rawReq) => {
    const req = ReadWorkspaceFileRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("readWorkspaceFile", { ...req, projectSessionId });
  });

  handle(IPC_CHANNELS.readWorkspaceMediaAsset, (_ev, rawReq) => {
    const req = ReadWorkspaceMediaAssetRequestSchema.parse(rawReq);
    if (req.turnToken !== undefined && (!req.projectSessionId ||
        req.projectSessionId !== activeProject?.projectSessionId ||
        req.projectId !== activeProject?.project.projectId ||
        req.projectSessionId === closingProjectSessionId)) throw new Error("这段预览已结束");
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("readWorkspaceMediaAsset", { ...req, projectSessionId });
  });

  handle(IPC_CHANNELS.submitManualFileEdit, (_ev, rawReq) => {
    const req = SubmitManualFileEditRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const turnToken = req.turnToken ?? randomUUID();
    return params.worker.call("submitManualFileEdit", { ...req, projectSessionId, turnToken }, 300_000);
  });

  handle(IPC_CHANNELS.resolveExternalWorkspaceChanges, (_ev, rawReq) => {
    const req = ResolveExternalWorkspaceChangesRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    const turnToken = req.turnToken ?? randomUUID();
    return trackMutatingTurn(async () => {
      const res = await params.worker.call<{
        ok: boolean;
        mode: "adopt" | "restore";
        unchanged?: boolean;
        backupDir?: string;
        revision?: number;
        turnResult?: unknown;
        snapshot?: StudioProjectSnapshot;
      }>("resolveExternalWorkspaceChanges", { ...req, projectSessionId, turnToken }, 300_000);
      if (res.snapshot && activeProject?.projectSessionId === res.snapshot.projectSessionId) {
        activeProject = res.snapshot;
      }
      return res;
    });
  });

  handle(IPC_CHANNELS.listManagedProjects, async (_ev, rawReq): Promise<ManagedProjectSummary[]> => {
    const req = ListManagedProjectsRequestSchema.parse(rawReq);
    const isHomeCover = req?.coverPurpose === "home";
    const isRailMode = req?.mode === "rail";
    const includeDiskBytes = isHomeCover ? false : (req?.includeDiskBytes ?? !isRailMode);
    const coverLimit = isHomeCover
      ? Math.min(req?.coverLimit ?? 4, 4)
      : (req?.coverLimit ?? (isRailMode ? 8 : undefined));
    const canonicalRootFs = await getCanonicalManagedRootFs();
    const { projects, validExternalDirs } = await listAllProjects({
      canonicalManagedRoot: canonicalRootFs,
      recentStore,
      includeDiskBytes,
      bypassDiskBytesCache: req?.bypassDiskBytesCache === true,
      ...(coverLimit !== undefined ? { coverLimit } : {}),
      ...(isHomeCover ? { coverPurpose: "home" as const } : {}),
      ...(isRailMode && !isHomeCover && !includeDiskBytes && coverLimit === 0 && req?.metadataOnly === true
        ? { metadataOnly: true } : {}),
      persistCoverThumbnails: false,
      ...(appUserDataDir ? { coverCacheUserDataDir: appUserDataDir } : {}),
    });
    for (const dir of validExternalDirs) {
      const canonicalDir = await canonicalize(dir).catch(() => normalizePathKey(dir));
      authorizedProjectDirs.add(canonicalDir);
    }
    return projects;
  });

  const recordRenameToRecent = async (entry: RecentProjectRecord): Promise<void> => {
    await recentStore
      .record(entry)
      .catch((err: unknown) => {
        console.warn("[desktop-ipc] failed to record renamed project in recent store", {
          projectId: entry.projectId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  };

  const mergeActiveRenamedSnapshot = (snap: StudioProjectSnapshot): void => {
    if (activeProject?.projectSessionId !== snap.projectSessionId) return;
    if (snap.pointers.casVersion > activeProject.pointers.casVersion) {
      activeProject = snap;
    } else {
      activeProject = {
        ...activeProject,
        project: {
          ...activeProject.project,
          name: snap.project.name,
        },
        pointers: {
          ...activeProject.pointers,
          updatedAt:
            snap.pointers.updatedAt > activeProject.pointers.updatedAt
              ? snap.pointers.updatedAt
              : activeProject.pointers.updatedAt,
        },
      };
    }
  };

  handle(IPC_CHANNELS.renameProject, (_ev, rawReq) => runLifecycleSerialized(async () => {
    const req = RenameProjectIpcRequestSchema.parse(rawReq);
    if (!("workspaceDir" in req)) {
      const projectSessionId = currentSessionFor(req);
      const snap = await params.worker.call<StudioProjectSnapshot>("renameProject", {
        ...req,
        projectSessionId,
      });
      mergeActiveRenamedSnapshot(snap);
      await recordRenameToRecent({
        workspaceDir: snap.workspaceDir,
        projectId: snap.project.projectId,
        name: snap.project.name,
        engineId: snap.project.engineId,
        skeletonId: snap.project.skeletonId,
        updatedAt: snap.pointers?.updatedAt ?? snap.project?.createdAt ?? new Date().toISOString(),
      });
      return snap;
    }

    {
      const canonicalManagedRoot = await getCanonicalManagedRoot();
      const targetFsPath = await canonicalizeRealFs(req.workspaceDir);
      const targetKey = normalizePathKey(targetFsPath);
      if (targetKey === canonicalManagedRoot) {
        throw new Error("Refusing to rename the managed projects root directory");
      }
      const isManaged = isInsideCanonicalDir(canonicalManagedRoot, targetKey);
      let matchedRecent: RecentProjectRecord | undefined;
      if (!isManaged && !authorizedProjectDirs.has(targetKey)) {
        // Verify external Recent entries without mutating authorizedProjectDirs (zero authorization side effects).
        matchedRecent = (await recentStore.readEntries()).find(
          (entry) => normalizePathKey(entry.workspaceDir) === targetKey,
        );
        if (!matchedRecent) {
          throw new Error("Project directory is not authorized");
        }
      }
      const marker = await readVerifiedProjectMarker(targetFsPath, req.projectId, "rename");
      if (!isManaged && !authorizedProjectDirs.has(targetKey) && matchedRecent?.projectId !== marker.projectId) {
        throw new Error("Project directory is not authorized");
      }

      const activeCanonical = activeProject
        ? await canonicalize(activeProject.workspaceDir).catch(() =>
            normalizePathKey(activeProject!.workspaceDir),
          )
        : null;
      if (activeProject && activeCanonical === targetKey) {
        if (activeProject.project.projectId !== req.projectId) {
          throw new Error(`Project identity mismatch before rename: expected "${req.projectId}"`);
        }
        const projectSessionId = currentSessionFor({
          projectId: req.projectId,
          projectSessionId: activeProject.projectSessionId,
        });
        const snap = await params.worker.call<StudioProjectSnapshot>("renameProject", {
          projectId: req.projectId,
          projectSessionId,
          name: req.name,
          ...(req.expectedName !== undefined ? { expectedName: req.expectedName } : {}),
        });
        mergeActiveRenamedSnapshot(snap);
        const updatedAt = snap.pointers?.updatedAt ?? snap.project?.createdAt ?? new Date().toISOString();
        await recordRenameToRecent({
          workspaceDir: snap.workspaceDir,
          projectId: snap.project.projectId,
          name: snap.project.name,
          engineId: snap.project.engineId,
          skeletonId: snap.project.skeletonId,
          updatedAt,
        });
        return {
          projectId: snap.project.projectId,
          workspaceDir: snap.workspaceDir,
          name: snap.project.name,
          updatedAt,
        } satisfies RenameInactiveProjectResult;
      }

      const result = await params.worker.call<RenameInactiveProjectResult>("renameProject", {
        projectId: req.projectId,
        workspaceDir: targetFsPath,
        name: req.name,
        ...(req.expectedName !== undefined ? { expectedName: req.expectedName } : {}),
      });
      const existingRecent =
        matchedRecent ??
        (await recentStore.readEntries().catch(() => [])).find((entry) => normalizePathKey(entry.workspaceDir) === targetKey);
      const engineId = marker.engineId ?? existingRecent?.engineId;
      const skeletonId = marker.skeletonId ?? existingRecent?.skeletonId;
      if (engineId && skeletonId) {
        await recordRenameToRecent({
          workspaceDir: result.workspaceDir,
          projectId: result.projectId,
          name: result.name,
          engineId,
          skeletonId,
          updatedAt: result.updatedAt,
        });
      }
      return result;
    }
  }));

  handle(IPC_CHANNELS.deleteProject, (_ev, rawReq) =>
    runLifecycleSerialized(async () => {
      const req = DeleteProjectRequestSchema.parse(rawReq);
      if (req.mode === "remove_recent") {
        await recentStore.remove(req.workspaceDir);
        return { ok: true, mode: "remove_recent" as const, closedActive: false };
      }

      const canonicalManagedRoot = await getCanonicalManagedRoot();
      const targetFsPath = await canonicalizeRealFs(req.workspaceDir);
      const targetKey = normalizePathKey(targetFsPath);
      if (targetKey === canonicalManagedRoot) {
        throw new Error("Refusing to delete the managed projects root directory");
      }
      const isManaged = isInsideCanonicalDir(canonicalManagedRoot, targetKey);
      if (!isManaged && !authorizedProjectDirs.has(targetKey)) {
        throw new Error("Refusing to delete an unauthorized directory");
      }

      // Strictly parse `.pressmake/project.json` and bind projectId + directory (dev, ino)
      // so invalid markers, non-project folders, or swapped directories can NEVER be trashed!
      const beforeIdentity = await readVerifiedProjectMarker(targetFsPath, req.projectId);

      const activeCanonical = activeProject
        ? await canonicalize(activeProject.workspaceDir).catch(() =>
            normalizePathKey(activeProject!.workspaceDir),
          )
        : null;
      const isActive = activeCanonical !== null && activeCanonical === targetKey;
      if (isActive) {
        const prevActive = activeProject;
        const prevOrigin = activePreviewOrigin;
        const prevWasDraft = activePreviewIsDraft;
        closingProjectSessionId = prevActive?.projectSessionId;
        clearPreview();
        try {
          await params.godotService?.stopEditorsForProject(targetFsPath);
          await params.worker.call("closeProject");
          activeProject = null;
          authorizedExportPaths.clear();
        } catch (err) {
          const stillOpen = await params.worker
            .call<StudioProjectSnapshot>("getProjectState")
            .catch(() => null);
          activeProject = stillOpen ?? prevActive;
          if (stillOpen?.preview?.origin) {
            setPreviewOrigin(stillOpen.preview.origin);
          } else if (prevOrigin) {
            setPreviewOrigin(prevOrigin, prevWasDraft);
          }
          throw new Error(
            `Failed to close active project before deletion: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          closingProjectSessionId = undefined;
        }
      } else {
        await params.godotService?.stopEditorsForProject(targetFsPath);
      }

      const verifyTargetUnchanged = async (): Promise<string> => {
        const recheckedFsPath = await canonicalizeRealFs(req.workspaceDir);
        const recheckedKey = normalizePathKey(recheckedFsPath);
        if (recheckedKey !== targetKey) {
          throw new Error("Target project path changed before deletion; aborting");
        }
        const afterIdentity = await readVerifiedProjectMarker(recheckedFsPath, beforeIdentity.projectId);
        if (
          afterIdentity.dev !== beforeIdentity.dev ||
          (beforeIdentity.ino > 0n && afterIdentity.ino !== beforeIdentity.ino)
        ) {
          throw new Error("Target project directory was replaced before deletion; aborting");
        }
        return recheckedFsPath;
      };

      // Bounded retry for Windows SQLite WAL handle release right after closeProject()
      // Re-verify exact projectId + (dev, ino) identity BEFORE EVERY SINGLE trashItem attempt!
      let lastErr: unknown;
      let trashedFsPath = targetFsPath;
      for (let attempt = 0; attempt < 4; attempt++) {
        trashedFsPath = await verifyTargetUnchanged();
        try {
          await shell.trashItem(trashedFsPath);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, 120 * (attempt + 1)));
          }
        }
      }
      if (lastErr) {
        throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      }

      authorizedProjectDirs.delete(targetKey);
      await recentStore.remove(req.workspaceDir).catch(() => {});
      await recentStore.remove(trashedFsPath).catch(() => {});
      return { ok: true, mode: "trash" as const, closedActive: isActive };
    }),
  );

  handle(IPC_CHANNELS.revealProjectInFolder, async (_ev, rawReq) => {
    const req = RevealProjectInFolderRequestSchema.parse(rawReq);
    const canonicalManagedRoot = await getCanonicalManagedRoot();
    const targetFsPath = await canonicalizeRealFs(req.workspaceDir);
    const targetKey = normalizePathKey(targetFsPath);
    if (
      !isInsideCanonicalDir(canonicalManagedRoot, targetKey) &&
      !authorizedProjectDirs.has(targetKey)
    ) {
      throw new Error("Project directory is not authorized");
    }
    shell.showItemInFolder(targetFsPath);
    return { ok: true };
  });

  handle(IPC_CHANNELS.getProjectStorageStats, (_ev, rawReq) => {
    const req = GetProjectStorageStatsRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("getProjectStorageStats", { ...req, projectSessionId });
  });

  handle(IPC_CHANNELS.pruneProjectCache, (_ev, rawReq) => {
    const req = PruneProjectCacheRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    return params.worker.call("pruneProjectCache", { ...req, projectSessionId });
  });

  const readPersistedEnginePlugins = async (): Promise<string[]> => {
    try {
      const raw = await readFile(enginePluginsStatePath, "utf8");
      return normalizeEnginePluginState(JSON.parse(raw)).enabledPlugins;
    } catch {
      return [];
    }
  };

  const persistEnginePlugins = async (enabledPlugins: readonly string[]): Promise<void> => {
    const normalized = normalizeEnginePluginState({ enabledPlugins });
    await mkdir(path.dirname(enginePluginsStatePath), { recursive: true });
    await writeFileAtomicBytes(
      enginePluginsStatePath,
      Buffer.from(JSON.stringify(normalized, null, 2), "utf8"),
      { syncParentDir: true },
    );
  };

  const getWorkerGeneration = (): number => {
    const workerMeta = params.worker as StudioWorkerBridge & {
      generation?: number;
      getGeneration?: () => number;
    };
    if (typeof workerMeta.getGeneration === "function") {
      return workerMeta.getGeneration();
    }
    if (
      typeof workerMeta.generation === "number" &&
      Number.isInteger(workerMeta.generation) &&
      workerMeta.generation > 0
    ) {
      return workerMeta.generation;
    }
    return currentWorkerGeneration;
  };

  const callWorkerEnginePlugins = async <T>(
    method: "getEnginePlugins" | "setEnginePluginEnabled",
    payload?: unknown,
  ): Promise<T> => {
    try {
      return await params.worker.call<T>(method, payload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UtilityProcess (?:exited|is not running)/i.test(msg)) {
        currentWorkerGeneration += 1;
      }
      throw err;
    }
  };

  const enqueueEnginePluginWrite = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = enginePluginWriteChain.then(fn);
    enginePluginWriteChain = next.then(() => undefined, () => undefined);
    return next;
  };

  const ensureEnginePluginsHydrated = async (): Promise<EnginePluginsResponse> => {
    const gen = getWorkerGeneration();
    if (hydratedWorkerGeneration === gen) {
      return callWorkerEnginePlugins<EnginePluginsResponse>("getEnginePlugins");
    }
    if (hydrationInFlight && hydrationInFlight.generation === gen) {
      return hydrationInFlight.promise;
    }
    const run = (async (): Promise<EnginePluginsResponse> => {
      let current = await callWorkerEnginePlugins<EnginePluginsResponse>("getEnginePlugins");
      const persisted = await readPersistedEnginePlugins();
      for (const pluginId of persisted) {
        if (getWorkerGeneration() !== gen) throw new Error("Studio worker changed while applying engine preferences");
        if (!current.enabledPlugins.includes(pluginId)) {
          current = await callWorkerEnginePlugins<EnginePluginsResponse>("setEnginePluginEnabled", {
            pluginId,
            enabled: true,
          });
        }
      }
      if (getWorkerGeneration() !== gen) throw new Error("Studio worker changed while applying engine preferences");
      hydratedWorkerGeneration = gen;
      return current;
    })();
    const entry = { generation: gen, promise: run };
    hydrationInFlight = entry;
    try {
      return await run;
    } finally {
      if (hydrationInFlight === entry) {
        hydrationInFlight = null;
      }
    }
  };

  const loadEnginePlugins = async (): Promise<EnginePluginsResponse> => {
    await enginePluginWriteChain;
    return ensureEnginePluginsHydrated();
  };

  const probeBlenderInstalledCached = async (): Promise<boolean> => {
    const now = Date.now();
    if (cachedBlenderProbe && now - cachedBlenderProbe.checkedAt < 60_000) {
      return cachedBlenderProbe.installed;
    }
    if (blenderProbeInFlight) {
      return blenderProbeInFlight;
    }
    blenderProbeInFlight = (async () => {
      try {
        const status = await discoverBlenderCli({ signal: AbortSignal.timeout(4_000) });
        const installed = Boolean(status.found && status.compatible);
        cachedBlenderProbe = { checkedAt: Date.now(), installed };
        return installed;
      } catch {
        cachedBlenderProbe = { checkedAt: Date.now(), installed: false };
        return false;
      } finally {
        blenderProbeInFlight = null;
      }
    })();
    return blenderProbeInFlight;
  };

  handle(IPC_CHANNELS.listEngineCatalog, () => [...STUDIO_ENGINE_CATALOG]);

  handle(IPC_CHANNELS.getEnginePlugins, () => loadEnginePlugins());

  handle(IPC_CHANNELS.setEnginePluginEnabled, async (_ev, rawReq) => {
    const req = SetEnginePluginEnabledRequestSchema.parse(rawReq);
    return enqueueEnginePluginWrite(async () => {
      const previous = await ensureEnginePluginsHydrated();
      const gen = getWorkerGeneration();
      const updated = await callWorkerEnginePlugins<EnginePluginsResponse>("setEnginePluginEnabled", req);
      if (getWorkerGeneration() !== gen) throw new Error("Studio worker changed while setting engine preferences");
      try {
        await persistEnginePlugins(updated.enabledPlugins);
      } catch (err) {
        if (getWorkerGeneration() === gen) {
          await callWorkerEnginePlugins("setEnginePluginEnabled", {
            pluginId: req.pluginId,
            enabled: previous.enabledPlugins.includes(req.pluginId),
          }).catch(() => {});
        }
        throw err;
      }
      return updated;
    });
  });

  handle(IPC_CHANNELS.getOnboardingCapabilities, async () => {
    const [
      aiSettings,
      configuredAiProviders,
      configuredDeployProviders,
      codexStatus,
      claudeStatus,
      antigravityStatus,
      blenderInstalled,
      godotStatus,
      enginePlugins,
    ] = await Promise.all([
      params.aiRuntime
        ? params.aiRuntime.getSettings().catch(() => AiSettingsSchema.parse({}))
        : Promise.resolve(AiSettingsSchema.parse({})),
      listAiCredentialIds().catch(() => [] as string[]),
      listDeployCredentialIds().catch(() => [] as string[]),
      params.aiRuntime ? params.aiRuntime.probeCodex().catch(() => null) : Promise.resolve(null),
      params.aiRuntime ? params.aiRuntime.probeClaudeCode().catch(() => null) : Promise.resolve(null),
      params.aiRuntime && typeof params.aiRuntime.probeAcpAgent === "function"
        ? probeAcpAgentForRuntime(params.aiRuntime, {
            agentId: "antigravity",
            includeQuotas: false,
          }).catch(() => null)
        : Promise.resolve(null),
      probeBlenderInstalledCached(),
      params.godotService ? params.godotService.probeStatus().catch(() => null) : Promise.resolve(null),
      loadEnginePlugins().catch(async () => ({
        plugins: [],
        enabledPlugins: await readPersistedEnginePlugins(),
      })),
    ]);
    const managedCloud = detectManagedCloudGateway(aiSettings, process.env);
    const activeProjectEngineId = activeProject?.project.engineId ?? null;
    const godotEnabled =
      enginePlugins.enabledPlugins.includes("godot-4") || activeProjectEngineId === "godot-4";
    const capabilities = computeOnboardingCapabilities({
      env: process.env,
      activeEngine: aiSettings.activeEngine,
      ...(managedCloud.gatewayUrl ? { managedGatewayUrl: managedCloud.gatewayUrl } : {}),
      managedCloudConfigured: managedCloud.configured,
      configuredCustomPresets: managedCloud.customPresets,
      configuredAiProviders,
      configuredDeployProviders,
      codexCliDetected: Boolean(codexStatus?.found && codexStatus.compatible && codexStatus.signedIn),
      claudeCodeDetected: Boolean(
        claudeStatus?.found && claudeStatus.compatible && claudeStatus.signedIn,
      ),
      antigravityDetected: Boolean(
        antigravityStatus?.found && antigravityStatus.compatible && antigravityStatus.signedIn,
      ),
      blenderInstalled,
      godotInstalled: Boolean(godotStatus?.found),
      godotEnabled,
      activeProjectEngineId,
    });
    return {
      ...capabilities,
      quickStartSteps: capabilities.quickStartSteps.map((step) => ({
        ...step,
        detailZh: step.descriptionZh,
        done: false,
      })),
    };
  });

  const probeConfiguredGodot = async (
    parsed: ReturnType<typeof ProbeGodotRequestSchema.parse>,
    generation: number,
  ) => {
    if (!params.godotService) {
      return {
        generation,
        available: false,
        found: false,
        problem: null,
        webTemplatesInstalled: false,
        selfContained: false,
        configuredPath: "",
        details: "Godot 服务未启用",
      };
    }
    const configGeneration = godotConfigGeneration;
    const status = await params.godotService.probeStatus(
      parsed?.godotPath,
      parsed?.force ? { force: true } : undefined,
    );
    if (
      !disposed && !params.mainWindow.isDestroyed() &&
      configGeneration === godotConfigGeneration &&
      generation === godotStatusGeneration &&
      parsed?.godotPath === undefined &&
      status.found && status.executablePath
    ) {
      await params.worker
        .call("setGodotPath", {
          godotPath: status.executablePath,
          ...(status.templatesFolder ? { templatesFolder: status.templatesFolder } : {}),
        })
        .catch(() => {});
    }
    return { ...status, generation };
  };

  handle(IPC_CHANNELS.probeGodotStatus, (_ev, rawReq) =>
    probeConfiguredGodot(ProbeGodotRequestSchema.parse(rawReq), ++godotStatusGeneration),
  );

  handle(IPC_CHANNELS.saveGodotPath, async (_ev, rawReq) => {
    if (!params.godotService) throw new Error("Godot service is unavailable");
    const req = SaveGodotPathRequestSchema.parse(rawReq);
    const generation = ++godotStatusGeneration;
    const configGeneration = ++godotConfigGeneration;
    const saved = await params.godotService.saveGodotPath(req.godotPath);
    const status = await params.godotService.probeStatus(saved);
    if (!disposed && !params.mainWindow.isDestroyed() && configGeneration === godotConfigGeneration) {
      await params.worker.call("setGodotPath", {
        godotPath: status.executablePath ?? saved,
        ...(status.templatesFolder ? { templatesFolder: status.templatesFolder } : {}),
      });
    }
    return { ...status, generation };
  });

  handle(IPC_CHANNELS.pickGodotExecutable, async () => {
    const filters =
      process.platform === "win32"
        ? [{ name: "Godot Executable", extensions: ["exe"] }]
        : process.platform === "darwin"
          ? [{ name: "Godot App or Binary", extensions: ["app"] }]
          : [];
    const result = await dialog.showOpenDialog(params.mainWindow, {
      title: "选择本机 Godot 4.3+ 可执行文件",
      properties: ["openFile"],
      ...(filters.length > 0 ? { filters } : {}),
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true as const };
    }
    let chosen = result.filePaths[0]!;
    if (process.platform === "darwin" && chosen.endsWith(".app")) {
      chosen = path.join(chosen, "Contents", "MacOS", "Godot");
    }
    return { canceled: false as const, path: chosen };
  });

  handle(IPC_CHANNELS.installGodotWebTemplates, (_ev, rawReq) => {
    if (!params.godotService) throw new Error("Godot service is unavailable");
    const parsed = ProbeGodotRequestSchema.parse(rawReq);
    return params.godotService.startWebTemplatesInstall(parsed?.godotPath);
  });

  handle(IPC_CHANNELS.getGodotTemplateInstallStatus, () => {
    if (!params.godotService) {
      return { state: "idle", receivedBytes: 0, totalBytes: 0 };
    }
    return params.godotService.getInstallStatus();
  });

  handle(IPC_CHANNELS.cancelGodotTemplateInstall, () => {
    if (!params.godotService) {
      return { state: "idle", receivedBytes: 0, totalBytes: 0 };
    }
    return params.godotService.cancelInstall();
  });

  handle(IPC_CHANNELS.openProjectInGodot, (_ev, rawReq) =>
    runLifecycleSerialized(async () => {
      if (!params.godotService) throw new Error("Godot service is unavailable");
      const req = OpenProjectInGodotRequestSchema.parse(rawReq);
      currentSessionFor(req);
      if (!activeProject) throw new Error("No active project");
      const editorDir = await canonicalizeRealFs(activeProject.workspaceDir);
      return params.godotService.openProjectInEditor(editorDir);
    }),
  );

  handle(IPC_CHANNELS.setWindowTheme, (_ev, rawReq) => {
    const req = SetWindowThemeRequestSchema.parse(rawReq);
    const isLight = req.theme === "light";
    if (!params.mainWindow.isDestroyed()) {
      params.mainWindow.setBackgroundColor(isLight ? "#EFEFED" : "#121212");
      if (process.platform === "win32" && params.titleBarOverlayEnabled) {
        params.mainWindow.setTitleBarOverlay({
          color: isLight ? "#ECECE9" : "#121212",
          symbolColor: isLight ? "#1A1A18" : "#ECECEC",
          height: 38,
        });
      }
    }
    return { ok: true, theme: req.theme };
  });

  handle(IPC_CHANNELS.copyTextToClipboard, (_ev, rawText) => {
    clipboard.writeText(CopyTextToClipboardRequestSchema.parse(rawText));
    return { ok: true as const };
  });

  handle(IPC_CHANNELS.captureStageFrame, async (_ev, rawReq) => {
    const req = CaptureStageFrameRequestSchema.parse(rawReq);
    if (params.mainWindow.isDestroyed()) return { dataUrl: null };
    try {
      const [winW = 0, winH = 0] = params.mainWindow.getContentSize();
      const zoom = params.mainWindow.webContents.getZoomFactor();
      const { x: cssX, y: cssY, width: cssW, height: cssH } = req.rect;
      const roundStart = req.clipInside ? Math.ceil : Math.floor;
      const roundEnd = req.clipInside ? Math.floor : Math.ceil;
      const x = Math.max(0, roundStart(cssX * zoom));
      const y = Math.max(0, roundStart(cssY * zoom));
      const width = Math.min(winW, roundEnd((cssX + cssW) * zoom)) - x;
      const height = Math.min(winH, roundEnd((cssY + cssH) * zoom)) - y;
      if (width <= 0 || height <= 0) return { dataUrl: null };
      const img = await Promise.race([
        params.mainWindow.webContents.capturePage({ x, y, width, height }),
        new Promise<null>((r) => setTimeout(() => r(null), 1000)),
      ]);
      if (!img || img.isEmpty()) return { dataUrl: null };
      const png = img.toPNG();
      const dataUrl = png.byteLength > 0 ? `data:image/png;base64,${png.toString("base64")}` : null;
      return req.clipInside
        ? { dataUrl, boundsCss: { x: x / zoom, y: y / zoom, width: width / zoom, height: height / zoom }, pageZoom: zoom }
        : { dataUrl };
    } catch {
      return { dataUrl: null };
    }
  });

  handle(IPC_CHANNELS.startStageFrameCapture, (_ev, rawReq) => {
    const req = StartStageFrameCaptureRequestSchema.parse(rawReq);
    const projectSessionId = currentSessionFor(req);
    if (activePreviewOrigin === null) throw new Error("No active stage preview");
    if (params.mainWindow.isDestroyed()) {
      throw new Error("Main window is unavailable for stage frame capture");
    }
    const wc = params.mainWindow.webContents as unknown as Partial<FrameSubscriptionWebContents>;
    if (
      typeof wc.beginFrameSubscription !== "function" ||
      typeof wc.endFrameSubscription !== "function" ||
      typeof wc.on !== "function"
    ) {
      throw new Error("Native frame subscription is unavailable in this Electron runtime");
    }

    stopActiveStageCapture();
    const { captureId } = req;
    const session = new StageFrameCaptureSession({
      webContents: wc as FrameSubscriptionWebContents,
      fps: req.fps ?? 30,
      format: req.format ?? "jpeg",
      jpegQuality: req.jpegQuality ?? 82,
      maxInFlight: 2,
      manualAck: true,
      rect: req.rect,
      getContentSize: () => {
        if (params.mainWindow.isDestroyed()) return null;
        const [width = 0, height = 0] = params.mainWindow.getContentSize();
        return width > 0 && height > 0 ? { width, height } : null;
      },
      onFrame: (frame) => {
        if (
          activeStageCapture?.captureId !== captureId ||
          activeProject?.projectSessionId !== projectSessionId ||
          closingProjectSessionId === projectSessionId ||
          activePreviewOrigin === null ||
          params.mainWindow.isDestroyed()
        ) {
          stopActiveStageCapture(captureId);
          return;
        }
        params.mainWindow.webContents.send(IPC_CHANNELS.stageFramePush, {
          captureId,
          projectSessionId,
          seq: frame.seq,
          timestampMs: frame.timestampMs,
          width: frame.width,
          height: frame.height,
          format: frame.format,
          mimeType: frame.mimeType,
          bytes: frame.bytes,
        });
      },
      onStop: () => {
        if (activeStageCapture?.captureId === captureId) {
          activeStageCapture = null;
        }
      },
    });
    activeStageCapture = { captureId, projectSessionId, session };
    const started = session.start();
    if (!started) {
      if (activeStageCapture?.captureId === captureId) {
        activeStageCapture = null;
      }
      throw new Error("Failed to start native stage frame subscription");
    }
    return {
      captureId,
      projectSessionId,
      fps: req.fps ?? 30,
      format: req.format ?? "jpeg",
    };
  });

  handle(IPC_CHANNELS.stopStageFrameCapture, (_ev, rawReq) => {
    const req = StopStageFrameCaptureRequestSchema.parse(rawReq);
    const stats = stopActiveStageCapture(req.captureId);
    return stats ? { stopped: true, stats } : { stopped: false };
  });

  handle(IPC_CHANNELS.ackStageFrameCapture, (_ev, rawReq) => {
    const req = AckStageFrameCaptureRequestSchema.parse(rawReq);
    return {
      acked: activeStageCapture?.captureId === req.captureId &&
        activeStageCapture.session.ackFrame(req.seq),
    };
  });

  handle(IPC_CHANNELS.updateStageFrameCaptureRect, (_ev, rawReq) => {
    const req = UpdateStageFrameCaptureRectRequestSchema.parse(rawReq);
    if (activeStageCapture?.captureId !== req.captureId) return { updated: false };
    activeStageCapture.session.updateRect(req.rect);
    return { updated: true };
  });

  handle(IPC_CHANNELS.listDeploySecrets, listDeployCredentialIds);

  handle(IPC_CHANNELS.setDeploySecret, async (_ev, rawReq) => {
    const req = SetDeploySecretRequestSchema.parse(rawReq);
    const endpoint = deployEndpoint(req.providerId, req.providerId === "s3-r2" ? req.endpoint : undefined);
    await params.secretStore.setSecret(`deploy:${req.providerId}`, JSON.stringify({
      endpoint,
      secret: req.secret,
      ...(req.providerId === "s3-r2" ? { accessKeyId: req.accessKeyId } : {}),
    }));
    return { configuredProviders: await listDeployCredentialIds() };
  });

  handle(IPC_CHANNELS.deleteDeploySecret, async (_ev, rawReq) => {
    const req = DeleteDeploySecretRequestSchema.parse(rawReq);
    await params.secretStore.deleteSecret(`deploy:${req.providerId}`);
    return { configuredProviders: await listDeployCredentialIds() };
  });

  handle(IPC_CHANNELS.listConfiguredProviders, listAiCredentialIds);

  handle(IPC_CHANNELS.setProviderSecret, async (_ev, rawReq) => {
    const req = SetProviderSecretRequestSchema.parse(rawReq);
    await params.secretStore.setSecret(req.providerId, req.secret);
    params.aiRuntime?.invalidateByokModelCache(req.providerId);
    return { configuredProviders: await listAiCredentialIds() };
  });

  handle(IPC_CHANNELS.deleteProviderSecret, async (_ev, rawReq) => {
    const req = DeleteProviderSecretRequestSchema.parse(rawReq);
    await params.secretStore.deleteSecret(req.providerId);
    params.aiRuntime?.invalidateByokModelCache(req.providerId);
    return { configuredProviders: await listAiCredentialIds() };
  });

  handle(IPC_CHANNELS.getAiSettings, () => {
    if (!params.aiRuntime) return AiSettingsSchema.parse({});
    return params.aiRuntime.getSettings();
  });

  handle(IPC_CHANNELS.saveAiSettings, (_ev, rawReq) => {
    if (!params.aiRuntime) throw new Error("AI runtime is unavailable");
    return params.aiRuntime.saveSettings(rawReq, activeProject?.project.projectId);
  });

  handle(IPC_CHANNELS.getByokPresets, () => {
    if (!params.aiRuntime) return [];
    return params.aiRuntime.getByokPresets();
  });

  handle(IPC_CHANNELS.listByokModels, (_ev, rawReq) => {
    if (!params.aiRuntime) throw new Error("AI runtime is unavailable");
    const parsed = ListByokModelsRequestSchema.parse(rawReq);
    if (parsed?.providerId && isDeployCredentialId(parsed.providerId)) throw new Error("Deployment credentials are reserved");
    const opts = parsed
      ? {
          ...(parsed.presetId !== undefined ? { presetId: parsed.presetId } : {}),
          ...(parsed.providerId !== undefined ? { providerId: parsed.providerId } : {}),
          ...(parsed.baseUrl !== undefined ? { baseUrl: parsed.baseUrl } : {}),
          ...(parsed.apiProtocol !== undefined ? { apiProtocol: parsed.apiProtocol } : {}),
          ...(parsed.forceRefresh !== undefined ? { forceRefresh: parsed.forceRefresh } : {}),
        }
      : undefined;
    return params.aiRuntime.listByokModels(opts);
  });

  handle(IPC_CHANNELS.testByokConnection, (_ev, rawReq) => {
    if (!params.aiRuntime) throw new Error("AI runtime is unavailable");
    const parsed = TestByokRequestSchema.parse(rawReq);
    if (parsed?.providerId && isDeployCredentialId(parsed.providerId)) throw new Error("Deployment credentials are reserved");
    const opts = parsed
      ? {
          ...(parsed.presetId !== undefined ? { presetId: parsed.presetId } : {}),
          ...(parsed.providerId !== undefined ? { providerId: parsed.providerId } : {}),
          ...(parsed.modelId !== undefined ? { modelId: parsed.modelId } : {}),
          ...(parsed.baseUrl !== undefined ? { baseUrl: parsed.baseUrl } : {}),
          ...(parsed.apiProtocol !== undefined ? { apiProtocol: parsed.apiProtocol } : {}),
        }
      : undefined;
    return params.aiRuntime.testByok(opts);
  });

  handle(IPC_CHANNELS.probeCodexStatus, (_ev, rawReq) => {
    if (!params.aiRuntime) throw new Error("AI runtime is unavailable");
    const parsed = ProbeCodexRequestSchema.parse(rawReq);
    const opts = parsed
      ? {
          ...(parsed.binaryPath !== undefined ? { binaryPath: parsed.binaryPath } : {}),
          ...(parsed.forceRefresh !== undefined ? { forceRefresh: parsed.forceRefresh } : {}),
        }
      : undefined;
    return params.aiRuntime.probeCodex(opts);
  });

  handle(IPC_CHANNELS.probeClaudeCodeStatus, (_ev, rawReq) => {
    if (!params.aiRuntime) throw new Error("AI runtime is unavailable");
    const parsed = ProbeClaudeCodeRequestSchema.parse(rawReq);
    const opts = parsed
      ? {
          ...(parsed.binaryPath !== undefined ? { binaryPath: parsed.binaryPath } : {}),
          ...(parsed.forceRefresh !== undefined ? { forceRefresh: parsed.forceRefresh } : {}),
        }
      : undefined;
    return params.aiRuntime.probeClaudeCode(opts);
  });

  handle(IPC_CHANNELS.probeAcpAgentStatus, (_ev, rawReq) => {
    if (!params.aiRuntime) throw new Error("AI runtime is unavailable");
    const parsed = ProbeAcpAgentRequestSchema.parse(rawReq);
    const opts = parsed
      ? {
          ...(parsed.agentId !== undefined ? { agentId: parsed.agentId } : {}),
          ...(parsed.binaryPath !== undefined ? { binaryPath: parsed.binaryPath } : {}),
          ...(parsed.forceRefresh !== undefined ? { forceRefresh: parsed.forceRefresh } : {}),
        }
      : undefined;
    return params.aiRuntime.probeAcpAgent(opts);
  });

  handle(IPC_CHANNELS.getMediaCapabilities, () => {
    if (!params.aiRuntime) {
      return resolveMediaCapabilitiesStatus({
        settings: AiSettingsSchema.parse({}),
        configuredProviders: [],
      });
    }
    return params.aiRuntime.getMediaCapabilities();
  });

  handle(IPC_CHANNELS.pickProjectDirectory, async () => {
    const result = await dialog.showOpenDialog(params.mainWindow, {
      title: "Select Press Make Project Folder",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true as const };
    }
    const chosen = result.filePaths[0]!;
    authorizedProjectDirs.add(await canonicalize(chosen));
    return { canceled: false as const, path: chosen };
  });

  handle(IPC_CHANNELS.pickLocalImage, async () => {
    const result = await dialog.showOpenDialog(params.mainWindow, {
      title: "Import Local Artwork Image",
      properties: ["openFile"],
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true as const };
    }
    const chosen = result.filePaths[0]!;
    authorizedImportFiles.add(await canonicalize(chosen));
    return { canceled: false as const, path: chosen };
  });

  handle(IPC_CHANNELS.pickLocalAssetFile, async (_ev, rawKind) => {
    const modelOnly = z.literal("model3d").optional().parse(rawKind) === "model3d";
    const result = await dialog.showOpenDialog(params.mainWindow, {
      title: modelOnly ? "选择要替换的 GLB 模型" : "Import Asset to Cross-Project Library",
      properties: ["openFile"],
      filters: modelOnly ? [{ name: "GLB 3D 模型", extensions: ["glb"] }] : [
        { name: "Game Assets", extensions: ["png", "jpg", "jpeg", "webp", "wav", "mp3", "ogg", "glb"] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true as const };
    }
    const chosen = result.filePaths[0]!;
    authorizedImportFiles.add(await canonicalize(chosen));
    return { canceled: false as const, path: chosen };
  });

  handle(IPC_CHANNELS.pickExportZipPath, async (_ev, rawDefaultName) => {
    const defaultName = OptionalFileNameSchema.parse(rawDefaultName) ?? "pressmake-game.zip";
    const exportSession = activeProject?.projectSessionId;
    const sourceExport = defaultName.toLowerCase().endsWith("-source.zip");
    const result = await dialog.showSaveDialog(params.mainWindow, {
      title: sourceExport ? "Export Clean Source ZIP" : "Export HTML5 ZIP (itch.io ready)",
      defaultPath: defaultName.endsWith(".zip") ? defaultName : `${defaultName}.zip`,
      filters: [{ name: sourceExport ? "Source ZIP Archive" : "HTML5 ZIP Archive", extensions: ["zip"] }],
    });
    if (result.canceled || !result.filePath) {
      return { canceled: true as const };
    }
    const chosen = result.filePath;
    const realPath = await canonicalizeRealFs(chosen);
    if (activeProject?.projectSessionId !== exportSession) return { canceled: true as const };
    authorizeExport(chosen, realPath, "zip");
    return { canceled: false as const, path: realPath };
  });

  handle(IPC_CHANNELS.pickExportHtmlPath, async (_ev, rawDefaultName) => {
    const defaultName = OptionalFileNameSchema.parse(rawDefaultName) ?? "pressmake-game.html";
    const exportSession = activeProject?.projectSessionId;
    const result = await dialog.showSaveDialog(params.mainWindow, {
      title: "Export Standalone Single-File HTML",
      defaultPath: defaultName.toLowerCase().endsWith(".html") ? defaultName : `${defaultName}.html`,
      filters: [{ name: "Standalone HTML Game", extensions: ["html"] }],
    });
    if (result.canceled || !result.filePath) {
      return { canceled: true as const };
    }
    const chosen = result.filePath;
    const realPath = await canonicalizeRealFs(chosen);
    if (activeProject?.projectSessionId !== exportSession) return { canceled: true as const };
    authorizeExport(chosen, realPath, "html");
    return { canceled: false as const, path: realPath };
  });

  handle(IPC_CHANNELS.pickExportClipPath, async (_ev, rawDefaultName) => {
    const defaultName = OptionalFileNameSchema.parse(rawDefaultName) ?? "pressmake-clip.webm";
    const exportSession = activeProject?.projectSessionId;
    const result = await dialog.showSaveDialog(params.mainWindow, {
      title: "Save Gameplay Clip (.webm)",
      defaultPath: defaultName.toLowerCase().endsWith(".webm") ? defaultName : `${defaultName}.webm`,
      filters: [{ name: "WebM Video", extensions: ["webm"] }],
    });
    if (result.canceled || !result.filePath) {
      return { canceled: true as const };
    }
    const chosen = result.filePath;
    const realPath = await canonicalizeRealFs(chosen);
    if (activeProject?.projectSessionId !== exportSession) return { canceled: true as const };
    authorizeExport(chosen, realPath, "clip");
    return { canceled: false as const, path: realPath };
  });

  handle(IPC_CHANNELS.pickExportDiagnosticsPath, async (_ev, rawDefaultName) => {
    const defaultName = OptionalFileNameSchema.parse(rawDefaultName) ?? "pressmake-diagnostics.zip";
    const result = await dialog.showSaveDialog(params.mainWindow, {
      title: "Export Redacted Diagnostics Bundle (.zip)",
      defaultPath: defaultName.toLowerCase().endsWith(".zip") ? defaultName : `${defaultName}.zip`,
      filters: [{ name: "Diagnostics ZIP Archive", extensions: ["zip"] }],
    });
    if (result.canceled || !result.filePath) {
      return { canceled: true as const };
    }
    const chosen = result.filePath;
    const realPath = await canonicalizeRealFs(chosen);
    authorizeDiagnosticsExport(chosen, realPath);
    return { canceled: false as const, path: realPath };
  });

  handle(IPC_CHANNELS.openExternalUrl, async (_ev, rawReq) => {
    const req = OpenExternalUrlRequestSchema.parse(rawReq);
    let parsed: URL;
    try {
      parsed = new URL(req.url);
    } catch {
      throw new Error("无效的外部链接地址");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("仅允许打开 http:// 或 https:// 外部链接");
    }
    await shell.openExternal(parsed.toString());
    return { ok: true as const };
  });

  handle(IPC_CHANNELS.notifyTurnFinished, (_ev, rawReq) => {
    const req = NotifyTurnFinishedRequestSchema.parse(rawReq);
    if (process.env.PRESSMAKE_SMOKE_TEST === "1" || process.env.PRESSMAKE_SMOKE_GPU_PROBE === "1") {
      return { delivered: false as const };
    }
    if (params.mainWindow.isDestroyed() || params.mainWindow.isFocused()) {
      return { delivered: false as const };
    }
    try {
      if (process.platform === "darwin") {
        app.dock?.bounce(req.ok ? "informational" : "critical");
      }
      if (Notification.isSupported()) {
        const note = new Notification({
          title: req.title,
          body: req.body,
          silent: false,
        });
        note.on("click", () => {
          if (!params.mainWindow.isDestroyed()) {
            if (params.mainWindow.isMinimized()) params.mainWindow.restore();
            params.mainWindow.show();
            params.mainWindow.focus();
          }
        });
        note.show();
        return { delivered: true as const };
      }
    } catch {
      // ignore unsupported desktop notification failures
    }
    return { delivered: false as const };
  });

  const cloudIpc = registerCloudPublishIpc({
    mainWindow: params.mainWindow,
    worker: params.worker,
    cloudSecretStore: params.cloudSecretStore ?? new InMemorySecretStore(),
    handle,
    getActiveProject: () => activeProject,
    setActiveProject: (snapshot) => { activeProject = snapshot; },
    currentSessionFor,
    managedProjectsRoot: params.managedProjectsRoot,
    recentProjects: recentStore,
    authorizeProjectDir: async (dirPath) => { authorizedProjectDirs.add(await canonicalize(dirPath)); },
    ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
    ...(params.cloudEnv ? { env: params.cloudEnv } : {}),
    ...(params.cloudFetchImpl ? { fetchImpl: params.cloudFetchImpl } : {}),
    ...(params.cloudOpenExternal ? { openExternal: params.cloudOpenExternal } : {}),
  });

  const unsubscribeEvents = params.worker.onEvent((ev) => {
    if (!params.mainWindow.isDestroyed()) {
      params.mainWindow.webContents.send(IPC_CHANNELS.studioEventPush, ev);
    }
  });

  const unsubscribeMediaReady = params.aiRuntime?.subscribeMediaJobReady?.((notice) => {
    if (!params.mainWindow.isDestroyed() && activeProject?.project.projectId === notice.projectId &&
        activeProject.projectSessionId !== closingProjectSessionId) {
      params.mainWindow.webContents.send(IPC_CHANNELS.mediaJobReadyPush, {
        ...notice, projectSessionId: activeProject.projectSessionId,
      });
    }
  });

  const onMainWindowClosed = () => {
    stopActiveStageCapture();
  };
  if (typeof (params.mainWindow as unknown as { on?: unknown }).on === "function") {
    params.mainWindow.on("closed", onMainWindowClosed);
  }

  return {
    getActivePreviewOrigin: () => activePreviewOrigin,
    getPendingPreviewOrigin: () => pendingPreview && pendingPreview.expiresAt > Date.now() ? pendingPreview.origin : null,
    getPreviewGameServicesGrant: (initiatorOrigin) =>
      activePreviewOrigin !== null && initiatorOrigin === activePreviewOrigin &&
      activeGameServicesGrant?.grant.projectSessionId === activeProject?.projectSessionId
        ? activeGameServicesGrant?.grant ?? null
        : null,
    hasActiveMutatingTurn: () => inFlightMutatingTurns.size > 0,
    authorizeProjectDir: async (dirPath) => {
      authorizedProjectDirs.add(await canonicalize(dirPath));
    },
    authorizeImportFile: async (filePath) => {
      authorizedImportFiles.add(await canonicalize(filePath));
    },
    authorizeExportPath: async (filePath) => {
      authorizeExport(filePath, await canonicalizeRealFs(filePath), "any");
    },
    probeGodotOnStartup: async () => {
      if (disposed || params.mainWindow.isDestroyed()) return;
      await probeConfiguredGodot(undefined, godotStatusGeneration);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      stopActiveStageCapture();
      cloudIpc.dispose();
      void revokeActiveGameServices();
      if (typeof (params.mainWindow as unknown as { removeListener?: unknown }).removeListener === "function") {
        params.mainWindow.removeListener("closed", onMainWindowClosed);
      }
      unsubscribeEvents();
      unsubscribeMediaReady?.();
      for (const entry of activeEnhanceRuns) entry.controller.abort(makeEnhanceAbortError());
      activeEnhanceRuns.clear();
      authorizedExportPaths.clear();
      authorizedDiagnosticsExportPaths.clear();
      for (const ch of registeredChannels) {
        ipcMain.removeHandler(ch);
      }
    },
  };
}
