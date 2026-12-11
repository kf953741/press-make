import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  KITBASH_RECIPES,
  assessGlbRuntimeIntake,
  buildActorContractFromInspection,
  fetchAmbientCgAsset,
  MAX_MEDIA_FILE_BYTES,
  MAX_MODEL3D_FILE_BYTES,
  findModel3dSlotsAtPath,
  generateParametricKitbash,
  generateProceduralGlbBuffer,
  inflateImageToGlb,
  inspectGlbInWorkspace,
  inspectGlbBufferAsync,
  inspectGlbDracoCoverage,
  inspectGlbRigMetadata,
  loadOfflineArtKitManifest,
  materializeArtKitFiles,
  optimizeGlbZeroBlender,
  prepareTransparentUiAsset,
  processActorGlbInWorkspace,
  proceduralGlbProvenance,
  publishCollectedActor,
  reconcileWrittenImages,
  resolveActorPipelineBudget,
  runLocalHumanoidAutoRigInWorker,
  sanitizeLocalPathsForStorage,
  searchAmbientCgAssets,
  separateVehicleWheelsZeroBlender,
  writeInflated3DPropToWorkspace,
  WorkspaceFileHashConflictError,
  type ActorContractFile,
  type KitbashRecipe,
  type LandmarkOverrides,
  type RestrictedWorkspaceOps,
} from "@pressmake/core";
import {
  ACTOR_BUDGET_TIERS,
  AUDIO_ASSET_EXTENSIONS,
  AssetsManifestSchema,
  type ActorBudgetTier,
  DesignConstraintsSchema,
  ExecutionPlanProposalSchema,
  FetchPbrMaterialInputSchema,
  GameConfigSchema,
  GLB_RUNTIME_PROFILES,
  type GlbRuntimeProfile,
  MediaOperationIdSchema,
  MediaOperationKindSchema,
  Model3dAnimationActionsSchema,
  Model3dAnimationPromptItemSchema,
  PROP_3D_PRESETS,
  SearchPbrMaterialsInputSchema,
  SimulationScenarioSchema,
  TurnQuestionnaireSchema,
  TtsSpeakerSpecSchema,
  ViewportIdSchema,
  assertInflate3DModelsOutputPath,
  assertSafeRelativePosixPath,
  assertTrackedSourcePath,
  InflateImageTo3DConfigSchema,
  buildSlotImagePrompt,
  enrichImagePrompt,
  formatPbrMaterialSchemaHint,
  inferSlotAspectRatio,
  isOfflineArtSourcePath,
  isVoxaGenerationFeatureDisabled,
  sanitizeVfxRecipe,
  VFX_RECIPE_LIMITS,
  type ArtDirection,
  type AudioAssetGenerationOutcome,
  type BriefFidelityPolicy,
  type ImageAssetGenerationOutcome,
  type MediaAssetOperationResult,
  type MediaJobCollectionOptions,
  type MediaOperationKind,
  type Model3dAnimationActions,
  type Model3dAnimationPromptItem,
  type ExecutionPlanProposal,
  type Model3dGenerationOutcome,
  type MultiSeedSimulationReport,
  type SimulationScenario,
  type SpeechAssetGenerationOutcome,
  type Prop3DPresetId,
  type TtsGenerationResult,
  type TtsSpeakerSpec,
  type TurnQuestionnaire,
  type VfxRecipeDocument,
  type VfxSurfaceMode,
  type ViewportId,
  type WorldThemeId,
} from "@pressmake/protocol";
import { computeCanonicalFingerprint, probeAudioAsset, sha256Hex } from "@pressmake/protocol/node";
import { MAX_EXTERNAL_AUDIO_BYTES } from "./audio-network.js";
import { decodeAudioBase64 } from "./audio-payload.js";
import { convertBlendToGlb, discoverBlenderCli } from "./blender-tools.js";
import { sniffImageMediaType } from "./codex/images.js";
import type { MediaJobReadyNotice } from "./media-background-jobs.js";
import { redactMediaProviderText } from "./media-network.js";
import { executeGenerateUiSkinOperation } from "./ui-skin-tool.js";
import {
  AUDIO_PRESETS,
  checkPixelArtInWorkspace,
  downscalePngDataUrlForAi,
  generateProceduralWavAudio,
  processImageInWorkspace,
  searchAssetLibrary,
  useAssetFromLibrary,
  type AudioPresetId,
} from "./media-tools.js";
import type { GodotControlledToolsCallbacks } from "./tools.js";
import {
  DEFAULT_OPERATION_REGISTRY,
  type ResolvedOperationInvocation,
} from "./operation-registry.js";
import {
  UNIFIED_READ_ONLY_TOOLS,
  UNIFIED_TOOL_NAMES,
  resolveToolSurface,
  type HostToolSurface,
} from "./unified-tools.js";

/**
 * Maximum explicit per-call wait window for coding-agent media tools (90s leaves ample
 * headroom inside 180s external MCP client deadlines for local verification & writes).
 */
export const MAX_AGENT_MEDIA_WAIT_SECONDS = 90;
export const DEFAULT_AGENT_MEDIA_WAIT_BUDGET_MS = MAX_AGENT_MEDIA_WAIT_SECONDS * 1000;
/** Per-kind submit wait defaults: 3D returns immediately after local queue commit; fast media keeps a brief grace window. */
export const DEFAULT_MEDIA_SUBMIT_WAIT_SECONDS: Record<MediaOperationKind, number> = {
  model3d: 0,
  music: 5,
  image: 15,
  sfx: 15,
  speech: 15,
};
export const DEFAULT_MEDIA_RESUME_WAIT_SECONDS = 0;

export interface CandidatePlaytestToolOutput {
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
  qualityAssessment?: import("@pressmake/protocol").QualityAssessment;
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
}

export type PlaySessionActionName = "open" | "act" | "inspect" | "capture" | "close";

export type PlaySessionInputStep =
  | {
      type: "click";
      selector?: string;
      label?: string;
      x?: number;
      y?: number;
      button?: "left" | "right" | "middle";
      doubleClick?: boolean;
    }
  | {
      type: "key";
      code: string;
      holdMs?: number;
    }
  | {
      type: "drag";
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      steps?: number;
      holdMs?: number;
    }
  | {
      type: "wait";
      ms: number;
    }
  | {
      type: "viewport";
      viewport: "desktop" | "mobile";
    }
  | {
      type: "debug";
      command: "reset" | "setSeed" | "step" | "warp";
      seed?: number;
      ticks?: number;
      input?: Record<string, unknown>;
      target?: string | Record<string, unknown>;
      level?: string | number;
      phase?: string;
      args?: unknown;
    };

export interface UnifiedHostPlaySessionArgs {
  action: PlaySessionActionName;
  candidateWorkspaceDir?: string;
  sessionId?: string;
  viewport?: "desktop" | "mobile";
  seed?: number;
  sceneId?: string;
  actions?: PlaySessionInputStep[];
  burstCount?: number;
  intervalMs?: number;
  signal?: AbortSignal;
}

export interface UnifiedHostPlaySessionOutput {
  ok: boolean;
  action: PlaySessionActionName;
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

export interface UnifiedHostGenerateImageArgs {
  operationId?: string;
  prompt: string;
  providerId?: string;
  modelId?: string;
  aspectRatio?: "1:1" | "16:9" | "9:16" | "4:3" | "3:4";
  transparentBackground?: boolean;
  referenceImages?: Array<{
    dataBase64: string;
    mediaType?: "image/png" | "image/jpeg" | "image/webp";
    role?: "style-reference" | "concept-mockup" | "character-sheet" | "edit-source";
  }>;
  collectionOptions?: MediaJobCollectionOptions;
  signal?: AbortSignal;
  waitBudgetMs?: number;
}

export interface UnifiedHostGenerateImageOutput {
  bytesBase64: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  provider: string;
  model: string;
  costUsd?: number;
}

export interface UnifiedHostGenerateTtsArgs {
  operationId?: string;
  text: string;
  providerId?: string;
  voice?: string;
  stylePrompt?: string;
  model?: string;
  speakers?: TtsSpeakerSpec[];
  collectionOptions?: MediaJobCollectionOptions;
  signal?: AbortSignal;
  waitBudgetMs?: number;
}

export interface UnifiedHostGenerateSfxArgs {
  operationId: string;
  prompt: string;
  providerId?: string;
  model?: string;
  durationSec?: number;
  promptInfluence?: number;
  loop?: boolean;
  preset?: AudioPresetId;
  collectionOptions?: MediaJobCollectionOptions;
  signal?: AbortSignal;
  waitBudgetMs?: number;
}

export interface UnifiedHostGenerateMusicArgs {
  operationId: string;
  prompt: string;
  providerId?: string;
  model?: string;
  durationSec?: number;
  instrumental?: boolean;
  loop?: boolean;
  collectionOptions?: MediaJobCollectionOptions;
  signal?: AbortSignal;
  waitBudgetMs?: number;
}

export interface UnifiedHostGenerateModel3dArgs {
  operationId: string;
  prompt: string;
  providerId?: string;
  modelId?: string;
  mode?: "text-to-3d" | "image-to-3d";
  referenceImage?: {
    dataBase64: string;
    mediaType: "image/png" | "image/jpeg" | "image/webp";
  };
  targetPolycount?: number;
  assetTier?: "standard" | "hero";
  assetProfile?: GlbRuntimeProfile;
  posePreset?: "a-pose" | "t-pose";
  texture?: boolean;
  pbr?: boolean;
  rig?: boolean;
  animationPreset?: string;
  animationPresets?: string[];
  animationActions?: Model3dAnimationActions;
  animationPrompts?: Model3dAnimationPromptItem[];
  animationInPlace?: boolean;
  collectionOptions?: MediaJobCollectionOptions;
  signal?: AbortSignal;
  waitBudgetMs?: number;
}

export interface UnifiedHostPreviewVfxRecipeArgs {
  readonly recipe: VfxRecipeDocument;
  readonly surfaceMode: VfxSurfaceMode;
  readonly outputPath: string;
  readonly workspaceDir: string;
  readonly signal?: AbortSignal;
}

export interface UnifiedHostPreviewVfxRecipeOutput {
  readonly ok?: boolean;
  readonly surfaceMode: VfxSurfaceMode;
  readonly pngPath?: string;
  readonly pngDataUrl?: string;
  readonly hasVisibleVfx: boolean;
  readonly clippedWhiteRatio: number;
  readonly nonBgPixels: number;
  readonly consoleErrors?: readonly string[];
  readonly glErrors?: readonly string[];
  readonly disposedResources?: number;
  readonly summary?: string;
}

export interface UnifiedHostToolCallbacks {
  toolSurface?: HostToolSurface;
  godot?: GodotControlledToolsCallbacks & {
    exportWeb?: (opts?: { timeoutMs?: number }) => Promise<unknown>;
  };
  previewVfxRecipe?: (
    args: UnifiedHostPreviewVfxRecipeArgs,
  ) => Promise<UnifiedHostPreviewVfxRecipeOutput>;
  playtestCandidate?: (opts?: {
    candidateWorkspaceDir?: string;
    signal?: AbortSignal;
    seed?: number;
    sceneId?: string;
    viewports?: readonly ViewportId[];
  }) => Promise<CandidatePlaytestToolOutput>;
  playSession?: (args: UnifiedHostPlaySessionArgs) => Promise<UnifiedHostPlaySessionOutput>;
  simulateGame?: (opts: SimulationScenario & {
    candidateWorkspaceDir: string;
    signal?: AbortSignal;
  }) => Promise<MultiSeedSimulationReport>;
  generateImage?: (
    args: UnifiedHostGenerateImageArgs,
  ) => Promise<UnifiedHostGenerateImageOutput | ImageAssetGenerationOutcome>;
  generateTts?: (
    args: UnifiedHostGenerateTtsArgs,
  ) => Promise<TtsGenerationResult | SpeechAssetGenerationOutcome>;
  generateSfx?: (args: UnifiedHostGenerateSfxArgs) => Promise<AudioAssetGenerationOutcome>;
  generateMusic?: (args: UnifiedHostGenerateMusicArgs) => Promise<AudioAssetGenerationOutcome>;
  authorizeProceduralAudio?: (capability: "sfx" | "music") => void;
  generateModel3d?: (args: UnifiedHostGenerateModel3dArgs) => Promise<Model3dGenerationOutcome>;
  mediaOperationScope?: string;
  /** Read the original destination and intake options after the durable operation has resolved. */
  getMediaCollectionOptions?: (kind: MediaOperationKind, operationId: string) => MediaJobCollectionOptions | null;
  resumeMediaOperation?: (
    kind: MediaOperationKind,
    operationId: string,
    signal?: AbortSignal,
    opts?: { waitBudgetMs?: number },
  ) => Promise<MediaAssetOperationResult>;
  /** Drain redacted background media completion notices scoped to the active project/turn. */
  drainMediaReadyNotices?: () => readonly MediaJobReadyNotice[];
  libraryRoots?: readonly string[];
  /** Optional host cache directory for free CC0 ambientCG PBR textures and HDRIs. */
  ambientCgCacheDir?: string;
  /** Optional fetch implementation override for deterministic offline testing of ambientCG PBR tools. */
  ambientCgFetch?: typeof fetch;
  onQuestionnaire?: (q: TurnQuestionnaire) => void;
  onPlanProposed?: (p: ExecutionPlanProposal) => void;
}

export interface UnifiedHostToolContext {
  workspaceDir: string;
  ops: RestrictedWorkspaceOps;
  mode: "execute" | "plan" | "text";
  engineId?: string;
  toolSurface?: HostToolSurface;
  baseSourceRev?: string;
  baseRevision?: number;
  baselineArtDirection?: ArtDirection | null;
  userPrompt?: string;
  signal?: AbortSignal;
  /** Enable per-kind async submit/resume wait defaults (0s 3D, 5s music, 15s image/sfx/speech, 0s resume). */
  mediaAsyncDefaults?: boolean;
  /** Optional explicit ceiling/override wait budget in ms. */
  mediaWaitBudgetMs?: number;
  callbacks?: UnifiedHostToolCallbacks;
}

export interface UnifiedHostToolResult {
  ok: boolean;
  text: string;
  images?: Array<{ dataUrl: string; mediaType: "image/png" | "image/jpeg" | "image/webp" }>;
  /** Extra bounded notification text blocks appended AFTER primary content so content[0].text stays pure JSON. */
  notices?: string[];
  details?: Record<string, unknown>;
}

export interface CodexDynamicToolSpec {
  type: "function";
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "list_files",
  "read_file",
  "get_stage_context",
  "pressmake_get_stage_context",
  "pressmake_library_search",
  "pressmake_check_pixel_art",
  "pressmake_inspect_glb",
  "pressmake_blender_status",
  "pressmake_list_art_kit",
  "godot_status",
  "pressmake_ask_questionnaire",
  "pressmake_submit_plan",
  ...UNIFIED_READ_ONLY_TOOLS,
]);

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

export function normalizeDirectorSpecInput(raw: unknown): {
  openingShot?: string;
  paletteAndLighting?: string;
  landmarksAndLife?: string[];
  distinctSilhouettes?: string[];
  feelAndSecondaryMotion?: string;
  moduleContract?: string;
  verificationChecklist?: string[];
} | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const cleanText = (val: unknown): string | undefined => {
    if (typeof val !== "string") return undefined;
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
  const cleanList = (val: unknown): string[] => {
    if (!Array.isArray(val)) return [];
    return val
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  };
  const openingShot = cleanText(rec.openingShot);
  const paletteAndLighting = cleanText(rec.paletteAndLighting);
  const landmarksAndLife = cleanList(rec.landmarksAndLife);
  const distinctSilhouettes = cleanList(rec.distinctSilhouettes);
  const feelAndSecondaryMotion = cleanText(rec.feelAndSecondaryMotion);
  const moduleContract = cleanText(rec.moduleContract);
  const verificationChecklist = cleanList(rec.verificationChecklist);
  if (
    !openingShot &&
    !paletteAndLighting &&
    landmarksAndLife.length === 0 &&
    distinctSilhouettes.length === 0 &&
    !feelAndSecondaryMotion &&
    !moduleContract &&
    verificationChecklist.length === 0
  ) {
    return undefined;
  }
  return {
    ...(openingShot ? { openingShot } : {}),
    ...(paletteAndLighting ? { paletteAndLighting } : {}),
    ...(landmarksAndLife.length > 0 ? { landmarksAndLife } : {}),
    ...(distinctSilhouettes.length > 0 ? { distinctSilhouettes } : {}),
    ...(feelAndSecondaryMotion ? { feelAndSecondaryMotion } : {}),
    ...(moduleContract ? { moduleContract } : {}),
    ...(verificationChecklist.length > 0 ? { verificationChecklist } : {}),
  };
}

function parsePlaySessionInputSteps(rawActions: unknown): PlaySessionInputStep[] {
  if (!Array.isArray(rawActions) || rawActions.length === 0 || rawActions.length > 25) {
    throw new Error("actions must be a non-empty array with at most 25 steps");
  }
  const steps: PlaySessionInputStep[] = [];
  for (let i = 0; i < rawActions.length; i += 1) {
    const rec = asRecord(rawActions[i]);
    if (!rec || typeof rec.type !== "string") {
      throw new Error(`actions[${i}] must be an object with a string type`);
    }
    const t = rec.type;
    if (t === "click") {
      const selector = typeof rec.selector === "string" && rec.selector.trim() ? rec.selector.trim() : undefined;
      const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : undefined;
      const hasX = rec.x !== undefined;
      const hasY = rec.y !== undefined;
      if (!selector && !label && (!hasX || !hasY)) {
        throw new Error(`actions[${i}] click requires selector, label, or x/y coordinates`);
      }
      if (hasX && (typeof rec.x !== "number" || !Number.isFinite(rec.x) || rec.x < 0 || rec.x > 1)) {
        throw new Error(`actions[${i}].x must be a finite number in [0, 1]`);
      }
      if (hasY && (typeof rec.y !== "number" || !Number.isFinite(rec.y) || rec.y < 0 || rec.y > 1)) {
        throw new Error(`actions[${i}].y must be a finite number in [0, 1]`);
      }
      const button = rec.button === "left" || rec.button === "right" || rec.button === "middle" ? rec.button : undefined;
      if (rec.button !== undefined && !button) {
        throw new Error(`actions[${i}].button must be left, right, or middle`);
      }
      steps.push({
        type: "click",
        ...(selector ? { selector } : {}),
        ...(label ? { label } : {}),
        ...(hasX ? { x: rec.x as number } : {}),
        ...(hasY ? { y: rec.y as number } : {}),
        ...(button ? { button } : {}),
        ...(typeof rec.doubleClick === "boolean" ? { doubleClick: rec.doubleClick } : {}),
      });
    } else if (t === "key") {
      const code = typeof rec.code === "string" ? rec.code.trim() : "";
      if (!code) throw new Error(`actions[${i}].code must be a non-empty key code`);
      if (rec.holdMs !== undefined && (typeof rec.holdMs !== "number" || !Number.isFinite(rec.holdMs) || rec.holdMs < 0 || rec.holdMs > 4000)) {
        throw new Error(`actions[${i}].holdMs must be between 0 and 4000`);
      }
      steps.push({
        type: "key",
        code,
        ...(rec.holdMs !== undefined ? { holdMs: Math.round(rec.holdMs) } : {}),
      });
    } else if (t === "drag") {
      for (const k of ["fromX", "fromY", "toX", "toY"] as const) {
        const v = rec[k];
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
          throw new Error(`actions[${i}].${k} must be a finite number in [0, 1]`);
        }
      }
      if (rec.steps !== undefined && (typeof rec.steps !== "number" || !Number.isInteger(rec.steps) || rec.steps < 1 || rec.steps > 60)) {
        throw new Error(`actions[${i}].steps must be an integer between 1 and 60`);
      }
      if (rec.holdMs !== undefined && (typeof rec.holdMs !== "number" || !Number.isFinite(rec.holdMs) || rec.holdMs < 0 || rec.holdMs > 4000)) {
        throw new Error(`actions[${i}].holdMs must be between 0 and 4000`);
      }
      steps.push({
        type: "drag",
        fromX: rec.fromX as number,
        fromY: rec.fromY as number,
        toX: rec.toX as number,
        toY: rec.toY as number,
        ...(rec.steps !== undefined ? { steps: rec.steps as number } : {}),
        ...(rec.holdMs !== undefined ? { holdMs: Math.round(rec.holdMs as number) } : {}),
      });
    } else if (t === "wait") {
      if (typeof rec.ms !== "number" || !Number.isFinite(rec.ms) || rec.ms < 0 || rec.ms > 5000) {
        throw new Error(`actions[${i}].ms must be between 0 and 5000`);
      }
      steps.push({ type: "wait", ms: Math.round(rec.ms) });
    } else if (t === "viewport") {
      if (rec.viewport !== "desktop" && rec.viewport !== "mobile") {
        throw new Error(`actions[${i}].viewport must be desktop or mobile`);
      }
      steps.push({ type: "viewport", viewport: rec.viewport });
    } else if (t === "debug") {
      if (rec.command !== "reset" && rec.command !== "setSeed" && rec.command !== "step" && rec.command !== "warp") {
        throw new Error(`actions[${i}].command must be reset, setSeed, step, or warp`);
      }
      if (rec.seed !== undefined && (typeof rec.seed !== "number" || !Number.isFinite(rec.seed))) {
        throw new Error(`actions[${i}].seed must be a finite number`);
      }
      if (rec.ticks !== undefined && (typeof rec.ticks !== "number" || !Number.isInteger(rec.ticks) || rec.ticks < 1 || rec.ticks > 1000)) {
        throw new Error(`actions[${i}].ticks must be an integer between 1 and 1000`);
      }
      const inputRec = asRecord(rec.input);
      const targetVal = typeof rec.target === "string" || asRecord(rec.target) ? (rec.target as string | Record<string, unknown>) : undefined;
      const levelVal = typeof rec.level === "string" || (typeof rec.level === "number" && Number.isFinite(rec.level)) ? rec.level : undefined;
      const phaseVal = typeof rec.phase === "string" && rec.phase.trim() ? rec.phase.trim() : undefined;
      steps.push({
        type: "debug",
        command: rec.command,
        ...(rec.seed !== undefined ? { seed: rec.seed } : {}),
        ...(rec.ticks !== undefined ? { ticks: rec.ticks } : {}),
        ...(inputRec ? { input: inputRec } : {}),
        ...(targetVal !== undefined ? { target: targetVal } : {}),
        ...(levelVal !== undefined ? { level: levelVal } : {}),
        ...(phaseVal ? { phase: phaseVal } : {}),
        ...(rec.args !== undefined ? { args: rec.args } : {}),
      });
    } else {
      throw new Error(`Unsupported actions[${i}].type: ${t}`);
    }
  }
  return steps;
}

function parseImageDataUrl(raw: string): { dataUrl: string; mediaType: "image/png" | "image/jpeg" | "image/webp"; base64: string } | null {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(raw.trim());
  if (!m) return null;
  return {
    dataUrl: `data:${m[1]};base64,${m[2]}`,
    mediaType: m[1] as "image/png" | "image/jpeg" | "image/webp",
    base64: m[2]!,
  };
}

function resolveMediaWaitBudgetMs(
  ctx: UnifiedHostToolContext,
  rawWaitSeconds: unknown,
  defaultSeconds: number,
): number | undefined {
  if (rawWaitSeconds !== undefined) {
    if (
      typeof rawWaitSeconds !== "number" ||
      !Number.isFinite(rawWaitSeconds) ||
      rawWaitSeconds < 0 ||
      rawWaitSeconds > MAX_AGENT_MEDIA_WAIT_SECONDS
    ) {
      throw new Error(`waitSeconds must be a number between 0 and ${MAX_AGENT_MEDIA_WAIT_SECONDS}`);
    }
    const requestedMs = Math.round(rawWaitSeconds * 1000);
    return ctx.mediaWaitBudgetMs !== undefined
      ? Math.min(requestedMs, Math.max(0, ctx.mediaWaitBudgetMs))
      : requestedMs;
  }
  if (ctx.mediaAsyncDefaults) {
    const defaultMs = Math.round(defaultSeconds * 1000);
    return ctx.mediaWaitBudgetMs !== undefined
      ? Math.min(defaultMs, Math.max(0, ctx.mediaWaitBudgetMs))
      : defaultMs;
  }
  return ctx.mediaWaitBudgetMs;
}

async function captureDestinationBaseHash(
  ctx: UnifiedHostToolContext,
  outputPath: string,
  maxFileBytes = MAX_MODEL3D_FILE_BYTES,
): Promise<string | null> {
  try {
    const existing = await ctx.ops.readBytes(outputPath, {
      maxFileBytes,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    return sha256Hex(existing);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return null;
  }
}

function mediaOperationId(ctx: UnifiedHostToolContext, kind: MediaOperationKind, outputPath: string, explicitId: unknown): string {
  if (explicitId !== undefined) return MediaOperationIdSchema.parse(explicitId);
  const scope = ctx.callbacks?.mediaOperationScope ?? ctx.baseSourceRev ?? ctx.workspaceDir;
  return computeCanonicalFingerprint({ scope, kind, outputPath });
}

function mediaToolOutputPath(value: unknown, kind: MediaOperationKind): string {
  const requestedPath = String(value ?? "").trim();
  const outputPath = assertTrackedSourcePath(kind === "model3d" ? requestedPath.replace(/\\/g, "/") : requestedPath);
  if (kind === "model3d") {
    if (!/\.glb$/i.test(outputPath)) throw new Error("outputPath must end with .glb");
    return outputPath;
  }
  if (kind === "image") {
    if (!/\.(?:png|jpe?g|webp)$/i.test(outputPath)) {
      throw new Error("outputPath must end with .png, .jpg, .jpeg, or .webp");
    }
    return outputPath;
  }
  if (kind === "speech") {
    if (!/\.(?:mp3|wav)$/i.test(outputPath)) throw new Error("outputPath must end with .wav or .mp3");
  } else if (!/\.(?:mp3|wav|ogg|flac|m4a)$/i.test(outputPath)) {
    throw new Error("outputPath must end with .mp3, .wav, .ogg, .flac, or .m4a");
  }
  return outputPath;
}

function normalizeImageCallbackOutcome(
  raw: UnifiedHostGenerateImageOutput | ImageAssetGenerationOutcome,
  meta: { appliedArtDirection?: boolean; transparentBackground?: boolean },
): ImageAssetGenerationOutcome {
  if ("outcome" in raw) {
    if (raw.outcome === "completed") {
      return {
        ...raw,
        ...(raw.appliedArtDirection === undefined && meta.appliedArtDirection !== undefined
          ? { appliedArtDirection: meta.appliedArtDirection }
          : {}),
        ...(raw.transparentBackground === undefined && meta.transparentBackground !== undefined
          ? { transparentBackground: meta.transparentBackground }
          : {}),
      };
    }
    return raw;
  }
  return {
    outcome: "completed",
    ...raw,
    ...(meta.appliedArtDirection !== undefined ? { appliedArtDirection: meta.appliedArtDirection } : {}),
    ...(meta.transparentBackground !== undefined ? { transparentBackground: meta.transparentBackground } : {}),
  };
}

function normalizeSpeechCallbackOutcome(
  raw: TtsGenerationResult | SpeechAssetGenerationOutcome,
): SpeechAssetGenerationOutcome {
  if ("outcome" in raw) return raw;
  return { outcome: "completed", ...raw };
}

const MEDIA_TYPE_EXTENSIONS: Readonly<Record<string, string>> = {
  ...AUDIO_ASSET_EXTENSIONS,
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "model/gltf-binary": ".glb",
};

function alignMediaOutputPathExtension(outputPath: string, mediaType: string | undefined): string {
  const normalizedMediaType = mediaType?.trim().toLowerCase().split(";")[0]?.trim();
  if (!normalizedMediaType) return outputPath;
  const expectedExt = MEDIA_TYPE_EXTENSIONS[normalizedMediaType];
  if (!expectedExt) return outputPath;
  if (normalizedMediaType === "image/jpeg" && /\.jpe?g$/i.test(outputPath)) {
    return outputPath;
  }
  if (outputPath.toLowerCase().endsWith(expectedExt)) {
    return outputPath;
  }
  const lastDot = outputPath.lastIndexOf(".");
  const lastSlash = Math.max(outputPath.lastIndexOf("/"), outputPath.lastIndexOf("\\"));
  if (lastDot > lastSlash) {
    return outputPath.slice(0, lastDot) + expectedExt;
  }
  return outputPath + expectedExt;
}

function isDeterministicPlanOrAuthMediaFailure(errorMessage: string | undefined): boolean {
  if (!errorMessage) return false;
  return /\b(?:subscription_required|paid_plan_required|payment_required|feature_not_available|insufficient_credits|quota_exceeded)\b|\bHTTP\s*402\b|\(402\)|only_for_creator\+|subscription upgrade required|需要更高订阅套餐|未开放此.*功能/i.test(
    errorMessage,
  );
}

function buildPlanRestrictedAudioGuidance(kind: MediaOperationKind): {
  readonly fallbackAction: string;
  readonly nextStep: string;
} {
  if (kind === "music") {
    return {
      fallbackAction: "procedural_bgm_or_webaudio",
      nextStep:
        'External music generation failed due to provider subscription/plan limits (HTTP 402). Do NOT call resume_media or retry external music for this operationId; treat external AI music as unavailable in this session and fall back to built-in procedural BGM (pressmake_audio action "procedural") or WebAudio synthesis.',
    };
  }
  if (kind === "sfx") {
    return {
      fallbackAction: "procedural_sfx_or_webaudio",
      nextStep:
        'External SFX generation failed due to provider subscription/plan limits. Do NOT call resume_media or retry external SFX for this operationId; fall back to built-in procedural SFX (pressmake_audio action "procedural") or WebAudio synthesis.',
    };
  }
  return {
    fallbackAction: "skip_external_provider",
    nextStep:
      "External audio capability failed due to provider subscription/plan limits. Do NOT call resume_media or retry this operationId in this session.",
  };
}

function formatMediaReadyNoticeText(
  notices: readonly MediaJobReadyNotice[],
  toolSurface: HostToolSurface | undefined,
): string {
  const lines = ["[Background media update]"];
  for (const item of notices) {
    if (item.outcome === "completed") {
      const alignedOutputPath = item.outputPath
        ? alignMediaOutputPathExtension(item.outputPath, item.mediaType)
        : undefined;
      const target = alignedOutputPath
        ? JSON.stringify(alignedOutputPath)
        : `operationId=${JSON.stringify(item.operationId)}`;
      const output = alignedOutputPath
        ? JSON.stringify(alignedOutputPath)
        : "<new workspace path matching the media format>";
      const collectCall =
        toolSurface === "legacy"
          ? `pressmake_resume_media_operation(kind: "${item.kind}", operationId: "${item.operationId}", outputPath: ${output}, waitSeconds: 0)`
          : `pressmake_asset(action: "resume_media", kind: "${item.kind}", operationId: "${item.operationId}", outputPath: ${output}, waitSeconds: 0)`;
      const extNote =
        alignedOutputPath && item.outputPath && alignedOutputPath !== item.outputPath && item.mediaType
          ? ` (format ${item.mediaType}; aligned from ${JSON.stringify(item.outputPath)})`
          : "";
      lines.push(
        `- READY ${item.kind} ${target} (${item.provider}/${item.model})${extNote}. Collect immediately with ${collectCall}.`,
      );
    } else if (item.outcome === "failed" && isDeterministicPlanOrAuthMediaFailure(item.errorMessage)) {
      const target = item.outputPath
        ? JSON.stringify(item.outputPath)
        : `operationId=${JSON.stringify(item.operationId)}`;
      const guidance = buildPlanRestrictedAudioGuidance(item.kind);
      lines.push(
        `- FAILED ${item.kind} ${target} (operationId: "${item.operationId}", blockedBy: "provider_plan_restricted"): ${item.errorMessage ?? "Provider plan/subscription limit."} ${guidance.nextStep}`,
      );
    } else {
      const target = item.outputPath
        ? JSON.stringify(item.outputPath)
        : `operationId=${JSON.stringify(item.operationId)}`;
      lines.push(
        `- ${item.outcome.toUpperCase()} ${item.kind} ${target} (operationId: "${item.operationId}"): ${item.errorMessage ?? "Check with resume_media."}`,
      );
    }
  }
  return lines.join("\n");
}

function modelAssetProfile(value: unknown): GlbRuntimeProfile {
  if (value === undefined) return "static";
  if (typeof value !== "string" || !GLB_RUNTIME_PROFILES.includes(value as GlbRuntimeProfile)) {
    throw new Error("assetProfile must be static, animated-humanoid, or articulated-vehicle");
  }
  return value as GlbRuntimeProfile;
}

function modelIntakeOptions(args: Record<string, unknown>, outputPath: string) {
  if (args.assetUsage !== undefined && args.assetUsage !== "realtime" && args.assetUsage !== "source") {
    throw new Error("assetUsage must be realtime or source");
  }
  const n = args.maxGameTriangles;
  if (n !== undefined && (typeof n !== "number" || !Number.isSafeInteger(n) || n < 100 || n > 300_000)) {
    throw new Error("maxGameTriangles must be an integer from 100 through 300000");
  }
  const rawTex = args.maxTextureDimension;
  if (rawTex !== undefined && (typeof rawTex !== "number" || !Number.isSafeInteger(rawTex) || rawTex < 256 || rawTex > 4096)) {
    throw new Error("maxTextureDimension must be an integer from 256 through 4096");
  }
  const rawAssetTier = args.assetTier;
  if (rawAssetTier !== undefined && rawAssetTier !== "standard" && rawAssetTier !== "hero") {
    throw new Error("assetTier must be standard or hero");
  }
  const budgetTier = ACTOR_BUDGET_TIERS.find(tier => tier === args.budgetTier);
  if (args.budgetTier !== undefined && budgetTier === undefined) {
    throw new Error(`budgetTier must be one of ${ACTOR_BUDGET_TIERS.join(", ")}`);
  }
  const isOfflineSource = isOfflineArtSourcePath(outputPath);
  const usage: "realtime" | "source" =
    args.assetUsage === "source"
      ? "source"
      : args.assetUsage === "realtime"
        ? "realtime"
        : isOfflineSource
          ? "source"
          : "realtime";
  if (usage === "source" && !isOfflineSource) {
    throw new Error("Offline GLB source outputs must be in art-source/, outside the packaged assets/ tree");
  }
  return {
    usage,
    profile: modelAssetProfile(args.assetProfile),
    ...(typeof n === "number" ? { maxTriangles: n } : {}),
    ...(typeof rawTex === "number" ? { maxTextureDimension: rawTex } : {}),
    ...(rawAssetTier !== undefined ? { assetTier: rawAssetTier as "standard" | "hero" } : {}),
    ...(budgetTier !== undefined ? { budgetTier: budgetTier as ActorBudgetTier } : {}),
  };
}

async function finishMediaTool(
  ctx: UnifiedHostToolContext,
  outputPath: string,
  operationId: string,
  run: () => Promise<MediaAssetOperationResult>,
  opts?: {
    isResume?: boolean;
    modelIntake?: ReturnType<typeof modelIntakeOptions> & {
      requestedPolycount?: number;
      explicitUsage?: boolean;
      explicitProfile?: boolean;
      explicitMaxTriangles?: boolean;
      explicitAssetTier?: boolean;
    };
    imageOptions?: {
      transparentBackground?: boolean;
      appliedArtDirection?: boolean;
    };
  },
): Promise<UnifiedHostToolResult> {
  let kind: MediaOperationKind | undefined;
  let resolvedOutputPath = outputPath;
  try {
    const result = await run();
    kind = result.kind;
    const getCollectionOptions = ctx.callbacks?.getMediaCollectionOptions;
    const localAudio = "journaled" in result.result && result.result.journaled === false;
    const persistedOpts = !opts?.isResume && !localAudio && getCollectionOptions && result.result.outcome === "completed"
      ? getCollectionOptions(kind, operationId) ?? result.collectionOptions
      : result.collectionOptions;
    const intakeInput = opts?.modelIntake;
    const maxTriangles = opts?.isResume && intakeInput?.explicitMaxTriangles
      ? intakeInput.maxTriangles : persistedOpts?.maxGameTriangles ?? intakeInput?.maxTriangles;
    const requestedPolycount = persistedOpts?.requestedPolycount ?? intakeInput?.requestedPolycount;
    const assetTier = opts?.isResume && intakeInput?.explicitAssetTier
      ? intakeInput.assetTier : persistedOpts?.assetTier ?? intakeInput?.assetTier;
    const budgetTier = intakeInput?.budgetTier;
    const maxTextureDimension = intakeInput?.maxTextureDimension;
    const modelIntake =
      result.kind === "model3d"
        ? {
            usage: intakeInput?.explicitUsage
              ? intakeInput.usage
              : isOfflineArtSourcePath(outputPath)
                ? "source"
                : (persistedOpts?.assetUsage ?? intakeInput?.usage ?? "realtime"),
            profile:
              opts?.isResume && intakeInput?.explicitProfile
                ? intakeInput.profile
                : (persistedOpts?.assetProfile ?? intakeInput?.profile ?? "static"),
            maxTriangles,
            maxTextureDimension,
            assetTier,
            budgetTier,
            requestedPolycount,
          }
        : undefined;

    if (result.result.outcome === "pending") {
      const elapsedMs = "elapsedMs" in result.result ? result.result.elapsedMs : undefined;
      const progressPct = "progressPct" in result.result ? result.result.progressPct : undefined;
      const remoteId = "providerJobId" in result.result ? result.result.providerJobId : undefined;
      const resumeUsageHint = modelIntake?.usage === "source" ? `, assetUsage: "source"` : "";
      const resumeCall =
        ctx.toolSurface === "legacy"
          ? `pressmake_resume_media_operation(kind: "${result.kind}", operationId: "${operationId}", outputPath: "${outputPath}"${resumeUsageHint}, waitSeconds: 0)`
          : `pressmake_asset(action: "resume_media", kind: "${result.kind}", operationId: "${operationId}", outputPath: "${outputPath}"${resumeUsageHint}, waitSeconds: 0)`;
      const summary = {
        operationId,
        outputPath,
        kind: result.kind,
        outcome: "pending" as const,
        workspaceFileWritten: false,
        provider: redactMediaProviderText(result.result.provider),
        model: redactMediaProviderText(result.result.model),
        ...(remoteId ? { providerJobId: redactMediaProviderText(remoteId) } : {}),
        ...(progressPct !== undefined ? { progressPct } : {}),
        ...(elapsedMs !== undefined ? { elapsedSec: Math.max(0, Math.round(elapsedMs / 1000)) } : {}),
        nextStep:
          `Accepted and running in the host background under this operationId (do NOT resubmit a duplicate job and do NOT immediately spin-loop resume_media). ` +
          `Continue implementing game code, scenes, and UI with clean fallback handling now; then call ${resumeCall} before first use and before pressmake_verify (pass waitSeconds: 30..90 only once this asset is the sole remaining blocker).`,
      };
      return { ok: true, text: JSON.stringify(summary, null, 2), details: summary };
    }

    if (result.result.outcome !== "completed") {
      const message = "errorMessage" in result.result ? result.result.errorMessage : undefined;
      const voxaDisabled = result.kind === "model3d" && isVoxaGenerationFeatureDisabled(message);
      const capacityRejected = result.kind === "model3d" && result.result.outcome === "failed" &&
        result.result.retryable && message?.includes("no_more_concurrent_tasks");
      const downloadFailed = result.kind === "model3d" && result.result.outcome === "unknown_outcome" &&
        message?.startsWith("Failed to download 3D GLB artifact");
      const planRestrictedAudio =
        (result.kind === "music" || result.kind === "sfx" || result.kind === "speech") &&
        result.result.outcome === "failed" &&
        isDeterministicPlanOrAuthMediaFailure(message);
      const planGuidance = planRestrictedAudio ? buildPlanRestrictedAudioGuidance(result.kind) : undefined;
      const summary = {
        operationId, outputPath, kind: result.kind, outcome: result.result.outcome,
        ...(voxaDisabled ? {
          blockedBy: "provider_generation_disabled",
          nextStep: "Voxa3D connection/auth can work while generation is disabled. Keep the existing operation ID for reconciliation. Do not submit again, switch provider, or claim that a fallback was generated by Voxa3D.",
        } : {}),
        ...(capacityRejected ? {
          blockedBy: "provider_capacity",
          nextStep: "No model task was created. Continue other work. Once a slot is available, retry generate_3d_model with the same operation ID and inputs. resume_media only recovers an existing remote task.",
        } : {}),
        ...(downloadFailed ? {
          blockedBy: "artifact_download",
          nextStep: "The remote model is already available. Recover the same operation with resume_media after the download connection is available. Do not submit a new generation.",
        } : {}),
        ...(planGuidance ? {
          workspaceFileWritten: false,
          blockedBy: "provider_plan_restricted",
          retryable: false,
          capabilityDegraded: true,
          fallbackAction: planGuidance.fallbackAction,
          nextStep: planGuidance.nextStep,
        } : {}),
        ...(message ? { errorMessage: redactMediaProviderText(message) } : {}),
      };
      // When resuming an already plan-restricted audio job, return structured degradation guidance cleanly
      // instead of triggering a redundant red error retry loop.
      const degradedResume = Boolean(planRestrictedAudio && opts?.isResume);
      return { ok: degradedResume, text: JSON.stringify(summary, null, 2), details: summary };
    }

    const expectedBaseHash = persistedOpts?.outputPath?.toLowerCase() === outputPath.toLowerCase()
      ? persistedOpts.expectedOutputBaseHash ?? null
      : null;
    const writeMediaBytes = (bytes: Buffer, maxFileBytes = MAX_MEDIA_FILE_BYTES, targetPath = outputPath) => {
      resolvedOutputPath = targetPath;
      const targetExpectedBaseHash = persistedOpts?.outputPath?.toLowerCase() === targetPath.toLowerCase()
        ? persistedOpts.expectedOutputBaseHash ?? null
        : null;
      return ctx.ops.writeBytes(targetPath, bytes, {
        maxFileBytes,
        expectedBaseHash: targetExpectedBaseHash,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    };

    if (result.kind === "image") {
      const generated = result.result;
      const rawBytes = Buffer.from(generated.bytesBase64, "base64");
      if (!rawBytes.byteLength) throw new Error("Image generator returned empty bytes");
      const extension = generated.mediaType === "image/jpeg" ? /\.jpe?g$/i
        : generated.mediaType === "image/webp" ? /\.webp$/i : /\.png$/i;
      let finalOutputPath = outputPath;
      let normalizedFrom: string | undefined;
      if (!extension.test(outputPath)) {
        if (opts?.isResume) {
          const suggestedPath = mediaToolOutputPath(
            alignMediaOutputPathExtension(outputPath, generated.mediaType),
            "image",
          );
          finalOutputPath = suggestedPath;
          normalizedFrom = outputPath;
        } else {
          throw new Error(`Image provider returned ${generated.mediaType}; collect with a matching outputPath via resume_media`);
        }
      }
      const transparentBackground =
        persistedOpts?.transparentBackground ??
        opts?.imageOptions?.transparentBackground ??
        generated.transparentBackground;
      const appliedArtDirection =
        persistedOpts?.appliedArtDirection ??
        opts?.imageOptions?.appliedArtDirection ??
        generated.appliedArtDirection ??
        false;
      let finalBuf: Buffer = rawBytes;
      let backgroundRemoved = false;
      if (transparentBackground === true && generated.mediaType === "image/png") {
        // Preserve native-alpha PNGs untouched while keying & despilling opaque chroma-backdrop PNGs.
        const prepared = prepareTransparentUiAsset(rawBytes, {
          trimChroma: false,
          rejectClippedSubject: false,
          requireUniformChromaBackdrop: false,
        });
        if (prepared.ok) {
          finalBuf = prepared.pngBuffer;
          backgroundRemoved = prepared.backgroundRemoved;
        }
      }
      await writeMediaBytes(finalBuf, MAX_MEDIA_FILE_BYTES, finalOutputPath);
      await reconcileWrittenImages(ctx.ops, [finalOutputPath], ctx.signal).catch(() => {});
      const rawDataUrl = `data:${generated.mediaType};base64,${finalBuf.toString("base64")}`;
      const compactUrl = downscalePngDataUrlForAi(rawDataUrl, 512);
      const parsedPreview = parseImageDataUrl(compactUrl);
      const summary = {
        operationId,
        outputPath: finalOutputPath,
        ...(normalizedFrom
          ? {
              normalizedFrom,
              note: `Output path extension auto-aligned to match provider ${generated.mediaType} format; reference ${finalOutputPath} in code and manifests.`,
            }
          : {}),
        kind: "image" as const,
        outcome: "completed" as const,
        mediaType: generated.mediaType,
        bytes: finalBuf.byteLength,
        sha256: sha256Hex(finalBuf),
        provider: redactMediaProviderText(generated.provider),
        model: redactMediaProviderText(generated.model),
        appliedArtDirection,
        ...(backgroundRemoved ? { backgroundRemoved: true } : {}),
        ...(generated.providerJobId ? { providerJobId: redactMediaProviderText(generated.providerJobId) } : {}),
      };
      return {
        ok: true,
        text: JSON.stringify(summary, null, 2),
        ...(parsedPreview
          ? { images: [{ dataUrl: parsedPreview.dataUrl, mediaType: parsedPreview.mediaType }] }
          : {}),
        details: summary,
      };
    }

    if (result.kind === "speech" || result.kind === "sfx" || result.kind === "music") {
      const generated = result.result;
      const mediaType = generated.mediaType;
      const bytes = decodeAudioBase64(generated.bytesBase64, "Generated audio");
      if (probeAudioAsset(bytes)?.mediaType !== mediaType) {
        throw new Error("Generated audio bytes do not match the provider's declared format");
      }
      const extension = AUDIO_ASSET_EXTENSIONS[mediaType];
      let finalOutputPath = outputPath;
      let normalizedFrom: string | undefined;
      if (!outputPath.toLowerCase().endsWith(extension)) {
        const suggestedPath = alignMediaOutputPathExtension(outputPath, mediaType);
        if (opts?.isResume && !localAudio) {
          finalOutputPath = mediaToolOutputPath(suggestedPath, result.kind);
          normalizedFrom = outputPath;
        } else {
          const args = "kind: " + JSON.stringify(result.kind) + ", operationId: " + JSON.stringify(operationId) +
            ", outputPath: " + JSON.stringify(suggestedPath);
          const resume = ctx.toolSurface === "legacy"
            ? "pressmake_resume_media_operation(" + args + ")"
            : 'pressmake_asset(action: "resume_media", ' + args + ")";
          const recovery = localAudio ? "generate again with " + JSON.stringify(suggestedPath) : "collect via " + resume;
          throw new Error("Provider returned " + mediaType + ", so outputPath must end with " + extension + ". To continue, " + recovery);
        }
      }
      await writeMediaBytes(bytes, MAX_EXTERNAL_AUDIO_BYTES, finalOutputPath);
      const summary = {
        operationId,
        outputPath: finalOutputPath,
        ...(normalizedFrom
          ? {
              normalizedFrom,
              note: `Output path extension auto-aligned to ${extension} to match provider ${mediaType} format; reference ${finalOutputPath} in code and manifests.`,
            }
          : {}),
        kind: result.kind,
        outcome: "completed" as const,
        mediaType,
        bytes: bytes.byteLength,
        sha256: sha256Hex(bytes),
        provider: redactMediaProviderText(generated.provider),
        model: redactMediaProviderText(generated.model),
        durationSec: generated.durationSec,
        sampleRate: generated.sampleRate,
        ...("voice" in generated ? { voice: redactMediaProviderText(generated.voice) } : {}),
        ...("providerJobId" in generated && generated.providerJobId
          ? { providerJobId: redactMediaProviderText(generated.providerJobId) }
          : {}),
      };
      return { ok: true, text: JSON.stringify(summary, null, 2), details: summary };
    }

    if (result.kind !== "model3d") {
      throw new Error(`Unsupported media operation kind: ${String((result as { kind?: unknown }).kind)}`);
    }
    if (modelIntake?.usage === "source" && !isOfflineArtSourcePath(outputPath)) {
      throw new Error("Offline GLB source outputs must be in art-source/, outside the packaged assets/ tree");
    }
    const generated = result.result;
    const mediaType = generated.mediaType;
    const bytes = Buffer.from(generated.bytes.buffer, generated.bytes.byteOffset, generated.bytes.byteLength);
    if (!bytes.byteLength) throw new Error("Media generator returned empty bytes");
    const report = await inspectGlbBufferAsync(bytes, ctx.signal ? { signal: ctx.signal } : {});
    if (!report.valid || !report.selfContained) {
      throw new Error("Generated model must be a valid, self-contained GLB");
    }
    if (report.triangleCount < 1) throw new Error("Generated GLB has no drawable triangles");
    const runtimeTriangleLimit = modelIntake?.maxTriangles ?? modelIntake?.requestedPolycount;
    const intakeOptions = {
      outputPath,
      ...(modelIntake ? { profile: modelIntake.profile } : {}),
      ...(modelIntake?.assetTier ? { assetTier: modelIntake.assetTier } : {}),
      ...(modelIntake?.budgetTier ? { budgetTier: modelIntake.budgetTier } : {}),
      ...(runtimeTriangleLimit === undefined ? {} : { maxTriangles: runtimeTriangleLimit }),
      ...(modelIntake?.maxTextureDimension === undefined ? {} : { maxTextureDimension: modelIntake.maxTextureDimension }),
    };
    const readiness = assessGlbRuntimeIntake(bytes, { ...intakeOptions, inspection: report });
    let finalBytes = bytes;
    let finalReport = report;
    let finalReadiness = readiness;
    const wantsStaticDraco = modelIntake?.usage === "realtime" && modelIntake.profile !== "animated-humanoid" &&
      report.geometryVerified === true && report.skinCount === 0 && !report.hasSkinningAttributes && !report.hasMorphTargets;
    if (wantsStaticDraco && readiness.issues.every(issue =>
      issue === "missing-independent-wheels" || issue === "texture-dimension-budget")) {
      if (!inspectGlbDracoCoverage(finalBytes).fullCoverage || readiness.issues.includes("texture-dimension-budget")) {
        const candidate = await optimizeGlbZeroBlender(finalBytes, {
          draco: true,
          requireDraco: true,
          skipSimplify: true,
          textureEncoding: "preserve",
          maxTextureDimension: readiness.budget.maxTextureDimension,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        finalBytes = Buffer.from(candidate.bytes);
        finalReport = await inspectGlbBufferAsync(finalBytes, ctx.signal ? { signal: ctx.signal } : {});
        finalReadiness = assessGlbRuntimeIntake(finalBytes, { ...intakeOptions, inspection: finalReport });
      }
      if (finalReadiness.issues.length === 1 && finalReadiness.issues[0] === "missing-independent-wheels") {
        const split = await separateVehicleWheelsZeroBlender(finalBytes, {
          draco: true,
          requireDraco: true,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        if (split.separated) {
          finalBytes = split.bytes;
          finalReport = await inspectGlbBufferAsync(finalBytes, ctx.signal ? { signal: ctx.signal } : {});
          finalReadiness = assessGlbRuntimeIntake(finalBytes, { ...intakeOptions, inspection: finalReport });
        }
      }
    }
    let localRigged = false;
    let localRigOutcome: string | undefined;
    let localRigReasonCodes: readonly string[] | undefined;
    let localRigDiagnosticZh: string | undefined;
    let localRigClipMap: Readonly<Record<string, string>> | undefined;
    let localRigSocketMap: Readonly<Record<string, string>> | undefined;
    let localRigContract: ActorContractFile | undefined;
    const originalSourceGlbSha256 = sha256Hex(bytes);

    // Tier 2 · Staged local auto-rigging for static humanoid outputs before runtime rejection.
    if (
      finalReadiness.status === "source-only" &&
      modelIntake?.usage === "realtime" &&
      modelIntake.profile === "animated-humanoid" &&
      finalReadiness.issues.includes("missing-humanoid-rig") &&
      !finalReport.hasSkinningAttributes &&
      !finalReport.hasMorphTargets && finalReport.skinCount === 0 && finalReport.animationCount === 0 &&
      finalReadiness.issues.every(issue =>
        issue === "missing-humanoid-rig" ||
        issue === "byte-budget" ||
        issue === "triangle-budget" ||
        issue === "texture-dimension-budget",
      )
    ) {
      let rigInputBytes = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (
        finalReadiness.issues.includes("triangle-budget") ||
        finalReadiness.issues.includes("texture-dimension-budget")
      ) {
        try {
          const preOpt = await optimizeGlbZeroBlender(rigInputBytes, {
            targetPolycount: finalReadiness.budget.triangles,
            ...(finalReadiness.budget.maxTextureDimension !== undefined
              ? { maxTextureDimension: finalReadiness.budget.maxTextureDimension }
              : {}),
            draco: false,
            skipSimplify: !finalReadiness.issues.includes("triangle-budget"),
            forceSimplify: finalReadiness.issues.includes("triangle-budget"),
            textureEncoding: "preserve",
            preserveDeformationGeometry: true,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          });
          rigInputBytes = preOpt.bytes;
        } catch {
          ctx.signal?.throwIfAborted();
        }
      }
      const localRig = await runLocalHumanoidAutoRigInWorker(
        rigInputBytes,
        {
          targetHeightMeters: 1.75,
          originalSourceGlbSha256,
          ...(persistedOpts?.posePreset ? { posePreset: persistedOpts.posePreset } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        },
      );
      localRigOutcome = localRig.status;
      localRigReasonCodes = localRig.reasonCodes;
      localRigDiagnosticZh = localRig.diagnosticZh;
      if (localRig.status === "verified" && localRig.bytes) {
        let candidateBytes = Buffer.from(localRig.bytes.buffer, localRig.bytes.byteOffset, localRig.bytes.byteLength);
        if (candidateBytes.byteLength > finalReadiness.budget.bytes) {
          try {
            const opt = await optimizeGlbZeroBlender(candidateBytes, {
              targetPolycount: Math.max(finalReport.triangleCount, 100_000),
              draco: true,
              skipSimplify: true,
              textureEncoding: "preserve",
              preserveDeformationGeometry: true,
              ...(ctx.signal ? { signal: ctx.signal } : {}),
            });
            candidateBytes = Buffer.from(opt.bytes.buffer, opt.bytes.byteOffset, opt.bytes.byteLength);
          } catch {
            ctx.signal?.throwIfAborted();
          }
        }
        const candidateReport = await inspectGlbBufferAsync(candidateBytes, ctx.signal ? { signal: ctx.signal } : {});
        const candidateReadiness = assessGlbRuntimeIntake(candidateBytes, {
          inspection: candidateReport,
          outputPath,
          profile: modelIntake.profile,
          ...(modelIntake.assetTier ? { assetTier: modelIntake.assetTier } : {}),
          ...(modelIntake.budgetTier ? { budgetTier: modelIntake.budgetTier } : {}),
          ...(runtimeTriangleLimit === undefined ? {} : { maxTriangles: runtimeTriangleLimit }),
          ...(modelIntake.maxTextureDimension === undefined ? {} : { maxTextureDimension: modelIntake.maxTextureDimension }),
        });
        if (candidateReadiness.status === "eligible-for-scene-review" && candidateReport.playableAnimationCount === 10) {
          finalBytes = candidateBytes;
          finalReport = candidateReport;
          finalReadiness = candidateReadiness;
          localRigged = true;
          localRigClipMap = localRig.clipMap;
          localRigSocketMap = localRig.socketMap;
          const rigMeta = inspectGlbRigMetadata(finalBytes, "humanoid_actor", finalReport);
          const actorId = outputPath.replace(/^.*\//, "").replace(/\.glb$/i, "") || "humanoid";
          localRigContract = buildActorContractFromInspection({
            actorId,
            role: "humanoid_actor",
            stylePreset: "pbr",
            wheelNodes: rigMeta.wheelNodes,
            wheelNodeIndices: rigMeta.wheelNodeIndices,
            meshCount: rigMeta.meshCount,
            materialCount: rigMeta.materialCount,
            rigStatus: rigMeta.rigStatus,
            rigRoute: "local-autorig",
            rigOutcome: "verified",
            rigAlgorithmVersion: localRig.algorithmVersion,
            motionPackVersion: localRig.motionPackVersion,
            landmarkRevision: localRig.landmarkRevision,
            ...(localRig.clipMap ? { clipMap: localRig.clipMap } : {}),
            ...(localRig.socketMap ? { socketMap: localRig.socketMap } : {}),
            ...(localRig.perSlotClipSource ? { perSlotClipSource: localRig.perSlotClipSource } : {}),
            sourceGlbPath: outputPath,
            sourceGlbSha256: sha256Hex(finalBytes),
            originalSourceGlbSha256,
            targetHeightMeters: 1.75,
            inspection: finalReport,
          });
        } else {
          localRigOutcome = "failed";
          localRigDiagnosticZh = "绑骨未通过变形检查，已保留原模型";
          localRigReasonCodes = candidateReadiness.issues.includes("byte-budget") ? ["budget_exceeded"] : ["intake_rejected"];
        }
      }
    }

    const dracoMissing = wantsStaticDraco && !inspectGlbDracoCoverage(finalBytes).fullCoverage;
    if ((finalReadiness.status === "source-only" || dracoMissing) && modelIntake?.usage === "realtime") {
      const budget = dracoMissing || finalReadiness.issues.includes("triangle-budget") || finalReadiness.issues.includes("byte-budget") ||
        finalReadiness.issues.includes("texture-dimension-budget") ||
        localRigReasonCodes?.includes("budget_exceeded") === true;
      const summary = {
        operationId,
        outcome: budget ? "game_asset_budget_rejected" : "game_asset_role_rejected",
        provider: redactMediaProviderText(generated.provider),
        providerResultRetained: true,
        workspaceFileWritten: false,
        originalSourceGlbSha256,
        ...(localRigOutcome ? { rigOutcome: localRigOutcome } : {}),
        ...(localRigReasonCodes && localRigReasonCodes.length > 0 ? { rigReasonCodes: localRigReasonCodes } : {}),
        ...(localRigDiagnosticZh ? { diagnosticZh: localRigDiagnosticZh } : {}),
        triangles: finalReadiness.actual.triangles,
        maxTriangles: finalReadiness.budget.triangles,
        bytes: finalBytes.byteLength,
        maxBytes: finalReadiness.budget.bytes,
        ...(dracoMissing ? { dracoRequired: true, dracoFullCoverage: false } : {}),
        readiness: finalReadiness,
        nextStep:
          "Generation completed, but this GLB does not meet the requested runtime contract. Do not resubmit the paid generation. Recover the same operation with assetUsage=source under art-source/. Optimize excess geometry/bytes, adjust rig pins / re-rig locally, or use a separate articulated wheel donor as applicable. Reinspect before adopting; verify pose/visibility/animation and frame time in the real scene.",
      };
      return { ok: false, text: JSON.stringify(summary, null, 2), details: summary };
    }
    if (localRigContract) {
      await publishCollectedActor(ctx.workspaceDir, outputPath, finalBytes, localRigContract, expectedBaseHash, ctx.signal);
    } else await writeMediaBytes(finalBytes, MAX_MODEL3D_FILE_BYTES);
    const cloudRigged = !localRigged && generated.rigged === true;
    const summary = {
      operationId,
      outputPath,
      kind: result.kind,
      outcome: "completed" as const,
      mediaType,
      bytes: finalBytes.byteLength,
      provider: redactMediaProviderText(generated.provider),
      model: redactMediaProviderText(generated.model),
      ...(modelIntake ? { assetUsage: modelIntake.usage, runtimeVisualReviewRequired: true } : {}),
      ...(localRigged ? {
        rigged: true,
        rigRoute: "local-autorig" as const,
        rigOutcome: "verified" as const,
        originalSourceGlbSha256,
        ...(localRigClipMap ? { clipMap: localRigClipMap } : {}),
        ...(localRigSocketMap ? { socketMap: localRigSocketMap } : {}),
      } : cloudRigged ? {
        rigged: true,
        rigRoute: "cloud-rig" as const,
        rigOutcome: finalReadiness.status === "eligible-for-scene-review" ? "verified" as const : "source-only" as const,
        ...(generated.animationClipMap ? { clipMap: generated.animationClipMap } : {}),
        ...(generated.animationPresetApplied ? { animationPresetApplied: generated.animationPresetApplied } : {}),
      } : {}),
      ...(generated.rigFallbackReason ? {
        cloudRigFallbackReason: redactMediaProviderText(generated.rigFallbackReason),
      } : {}),
      readiness: finalReadiness,
      ...(generated.providerJobId ? { providerJobId: redactMediaProviderText(generated.providerJobId) } : {}),
      sha256: sha256Hex(finalBytes),
      report: {
        ...finalReport,
        ...(finalReport.generator ? { generator: redactMediaProviderText(finalReport.generator) } : {}),
      },
    };
    return { ok: true, text: JSON.stringify(summary, null, 2), details: summary };
  } catch (err) {
    if (err instanceof WorkspaceFileHashConflictError) {
      const conflict = {
        operationId,
        outputPath: resolvedOutputPath,
        kind,
        outcome: "destination_modified_conflict",
        providerResultRetained: true,
        workspaceFileWritten: false,
        nextStep: "Collect the same operation with resume_media into a new outputPath to preserve the existing workspace changes.",
      };
      return { ok: false, text: JSON.stringify(conflict, null, 2), details: conflict };
    }
    const summary = {
      operationId,
      errorMessage: redactMediaProviderText(err instanceof Error ? err.message : String(err)),
    };
    return { ok: false, text: JSON.stringify(summary, null, 2), details: summary };
  }
}

/**
 * Returns the exact Codex `dynamicTools` specification list for the current project & execution mode.
 * In `plan` mode, ONLY strictly read-only inspection + questionnaire + plan submission tools are exposed!
 */
type ToolAvailability = {
  mode: UnifiedHostToolContext["mode"];
  engineId?: string | undefined;
  toolSurface?: HostToolSurface | undefined;
  callbacks?:
    | (Partial<Record<keyof UnifiedHostToolCallbacks, unknown>> & {
        godot?: { probeStatus?: unknown; runHeadless?: unknown; exportWeb?: unknown } | undefined;
        toolSurface?: HostToolSurface | undefined;
      })
    | undefined;
};

export function buildCodexDynamicToolSpecs<T extends ToolAvailability>(ctx: T): CodexDynamicToolSpec[] {
  return DEFAULT_OPERATION_REGISTRY.buildToolSpecsForSurface(ctx, { defaultSurface: "legacy" });
}


/** Includes every conditional provider capability and both planning and execution tools. */
export function listRegisteredHostToolNames(): string[] {
  const callbacks = { playtestCandidate: true, playSession: true, simulateGame: true, generateImage: true, generateTts: true,
    generateSfx: true, generateMusic: true, generateModel3d: true, resumeMediaOperation: true, godot: { exportWeb: true } };
  const legacyNames = (["plan", "execute"] as const).flatMap(mode =>
    buildCodexDynamicToolSpecs({ mode, toolSurface: "legacy", callbacks }).map(spec => spec.name));
  return [...new Set([...legacyNames, ...UNIFIED_TOOL_NAMES])];
}

/**
 * Single authoritative executor shared by BOTH Codex `item/tool/call` AND Pi custom tools!
 * Enforces Plan Mode read-only boundary at the host bridge regardless of which AI engine invoked it.
 */
export async function executeUnifiedHostTool(
  ctx: UnifiedHostToolContext,
  requestedToolName: string,
  requestedArgs: Record<string, unknown>,
): Promise<UnifiedHostToolResult> {
  const result = await executeUnifiedHostToolInner(ctx, requestedToolName, requestedArgs);
  if (ctx.mode === "execute" && !ctx.signal?.aborted && ctx.callbacks?.drainMediaReadyNotices) {
    const rawNotices = ctx.callbacks.drainMediaReadyNotices();
    const justHandledOpId =
      typeof result.details?.operationId === "string" &&
      (result.details?.outcome === "completed" || result.details?.outcome === "failed" ||
        result.details?.outcome === "unknown_outcome")
        ? result.details.operationId
        : undefined;
    const filtered = rawNotices.filter((n) => n.operationId !== justHandledOpId || n.kind !== result.details?.kind);
    if (filtered.length > 0) {
      const noticeText = formatMediaReadyNoticeText(
        filtered,
        ctx.toolSurface ?? ctx.callbacks.toolSurface,
      );
      return {
        ...result,
        notices: [...(result.notices ?? []), noticeText],
      };
    }
  }
  return result;
}

async function executeUnifiedHostToolInner(
  ctx: UnifiedHostToolContext,
  requestedToolName: string,
  requestedArgs: Record<string, unknown>,
): Promise<UnifiedHostToolResult> {
  const { operationId: _, impactScope: _scope, permission: _permission, idempotent: _idempotent, viaQuarantinedLegacySurface: _legacy, ...result } =
    await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, requestedToolName, requestedArgs, executeHostOperation);
  return result;
}

async function executeHostOperation(
  ctx: UnifiedHostToolContext,
  rawArgs: Record<string, unknown>,
  { operationId: canonicalOperationId }: ResolvedOperationInvocation,
): Promise<UnifiedHostToolResult> {
  const abortSignal = ctx.signal;
  try {
    abortSignal?.throwIfAborted();
    if (canonicalOperationId === "context.stage_context") {
      const readOpt = async (rel: string) => {
        try {
          return JSON.parse(await ctx.ops.readText(rel));
        } catch {
          return null;
        }
      };
      const [config, assets, constraints] = await Promise.all([
        readOpt("src/config.json"),
        readOpt("src/assets.manifest.json"),
        readOpt("design-constraints.json"),
      ]);
      if (constraints?.productionStage === "critic-verified") constraints.productionStage = "vertical-slice";
      return {
        ok: true,
        text: JSON.stringify({ config, assets, constraints, mode: ctx.mode, engineId: ctx.engineId ?? null }, null, 2),
      };
    }

    if (canonicalOperationId === "tuning.update") {
      const patch = asRecord(rawArgs.patch) as Record<string, number | boolean> | undefined;
      if (!patch || Object.keys(patch).length === 0) {
        throw new Error("patch must be a non-empty object");
      }
      await ctx.ops.updateJsonFile("src/config.json", (parsed) => {
        const cur = GameConfigSchema.parse(parsed);
        return GameConfigSchema.parse({
          ...cur,
          values: { ...cur.values, ...patch },
        });
      });
      return { ok: true, text: `Updated src/config.json keys: ${Object.keys(patch).join(", ")}` };
    }

    if (canonicalOperationId === "verify.playtest_candidate") {
      if (!ctx.callbacks?.playtestCandidate) {
        throw new Error("In-turn candidate playtest is not enabled for this session");
      }
      let viewports: ViewportId[] | undefined;
      if (rawArgs.viewports !== undefined) {
        if (!Array.isArray(rawArgs.viewports)) {
          throw new Error(
            `viewports must be a non-empty array of valid viewport IDs (${ViewportIdSchema.options.join(", ")})`,
          );
        }
        if (rawArgs.viewports.length === 0) {
          throw new Error("viewports must not be empty; omit viewports to run the full trusted project profile");
        }
        const validated: ViewportId[] = [];
        for (const item of rawArgs.viewports) {
          const parsedVp = ViewportIdSchema.safeParse(item);
          if (!parsedVp.success) {
            throw new Error(
              `Invalid viewport "${String(item)}"; expected one of: ${ViewportIdSchema.options.join(", ")}`,
            );
          }
          if (!validated.includes(parsedVp.data)) validated.push(parsedVp.data);
        }
        viewports = validated;
      }
      const out = await ctx.callbacks.playtestCandidate({
        candidateWorkspaceDir: ctx.workspaceDir,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(typeof rawArgs.seed === "number" ? { seed: rawArgs.seed } : {}),
        ...(typeof rawArgs.sceneId === "string" && rawArgs.sceneId.trim() ? { sceneId: rawArgs.sceneId.trim() } : {}),
        ...(viewports ? { viewports } : {}),
      });
      const images: Array<{ dataUrl: string; mediaType: "image/png" | "image/jpeg" | "image/webp" }> = [];
      for (const rawUrl of (out.screenshotDataUrls ?? []).slice(0, 4)) {
        const compactUrl = downscalePngDataUrlForAi(rawUrl, 640);
        const parsed = parseImageDataUrl(compactUrl);
        if (parsed) images.push({ dataUrl: parsed.dataUrl, mediaType: parsed.mediaType });
      }
      const summaryObj = {
        ok: out.ok,
        promotable: out.promotable,
        ...(out.partial ? { partial: true } : {}),
        ...(out.evaluatedViewports ? { evaluatedViewports: out.evaluatedViewports } : {}),
        ...(out.requiredViewports ? { requiredViewports: out.requiredViewports } : {}),
        passedCount: out.passedCount,
        totalCount: out.totalCount,
        failedAssertions: out.failedAssertions,
        consoleErrors: out.consoleErrors,
        pageErrors: out.pageErrors ?? [],
        gateReasons: out.gateReasons ?? [],
        summary: out.summary,
        qualityAssessment: out.qualityAssessment ?? null,
        ...(out.reviewContext ? { reviewContext: out.reviewContext } : {}),
        assessmentScope: out.reviewContext?.briefFidelityChecklist?.length
          ? "Engineering checks. Inspect attached playing and action frames against every item in reviewContext.briefFidelityChecklist and the creator brief."
          : "Engineering checks. Inspect attached playing and action frames against the creator brief.",
        attachedScreenshots: images.length,
      };
      return {
        ok: out.ok,
        text: JSON.stringify(summaryObj, null, 2),
        ...(images.length ? { images } : {}),
        details: summaryObj,
      };
    }

    if (canonicalOperationId === "verify.play_session") {
      if (!ctx.callbacks?.playSession) {
        throw new Error("Interactive play session is not enabled for this session");
      }
      const actionRaw = rawArgs.action;
      if (actionRaw !== "open" && actionRaw !== "act" && actionRaw !== "inspect" && actionRaw !== "capture" && actionRaw !== "close") {
        throw new Error("action must be one of: open, act, inspect, capture, close");
      }
      const sessionId = typeof rawArgs.sessionId === "string" ? rawArgs.sessionId.trim() : "";
      if ((actionRaw === "act" || actionRaw === "inspect" || actionRaw === "capture") && !sessionId) {
        throw new Error(`sessionId is required for play session action "${actionRaw}"`);
      }
      const playArgs: UnifiedHostPlaySessionArgs = {
        action: actionRaw,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(sessionId ? { sessionId } : {}),
      };
      if (actionRaw === "open") {
        playArgs.candidateWorkspaceDir = ctx.workspaceDir;
        if (rawArgs.viewport === "desktop" || rawArgs.viewport === "mobile") {
          playArgs.viewport = rawArgs.viewport;
        } else if (rawArgs.viewport !== undefined) {
          throw new Error("viewport must be desktop or mobile");
        }
        if (typeof rawArgs.seed === "number" && Number.isFinite(rawArgs.seed)) {
          playArgs.seed = rawArgs.seed;
        } else if (rawArgs.seed !== undefined) {
          throw new Error("seed must be a finite number");
        }
        if (typeof rawArgs.sceneId === "string" && rawArgs.sceneId.trim()) {
          playArgs.sceneId = rawArgs.sceneId.trim();
        }
      } else if (actionRaw === "act") {
        playArgs.actions = parsePlaySessionInputSteps(rawArgs.actions);
      } else if (actionRaw === "capture") {
        if (rawArgs.burstCount !== undefined) {
          if (typeof rawArgs.burstCount !== "number" || !Number.isInteger(rawArgs.burstCount) || rawArgs.burstCount < 1 || rawArgs.burstCount > 4) {
            throw new Error("burstCount must be an integer between 1 and 4");
          }
          playArgs.burstCount = rawArgs.burstCount;
        }
        if (rawArgs.intervalMs !== undefined) {
          if (typeof rawArgs.intervalMs !== "number" || !Number.isFinite(rawArgs.intervalMs) || rawArgs.intervalMs < 100 || rawArgs.intervalMs > 1500) {
            throw new Error("intervalMs must be a number between 100 and 1500");
          }
          playArgs.intervalMs = Math.round(rawArgs.intervalMs);
        }
      }
      const out = await ctx.callbacks.playSession(playArgs);
      const images: Array<{ dataUrl: string; mediaType: "image/png" | "image/jpeg" | "image/webp" }> = [];
      for (const rawUrl of (out.screenshotDataUrls ?? []).slice(0, 4)) {
        const compactUrl = downscalePngDataUrlForAi(rawUrl, 640);
        const parsed = parseImageDataUrl(compactUrl);
        if (parsed) images.push({ dataUrl: parsed.dataUrl, mediaType: parsed.mediaType });
      }
      const { screenshotDataUrls: _omitUrls, ...restOut } = out;
      const summaryObj = {
        ...restOut,
        attachedScreenshots: images.length,
      };
      return {
        ok: out.ok,
        text: JSON.stringify(summaryObj, null, 2),
        ...(images.length ? { images } : {}),
        details: summaryObj,
      };
    }

    if (canonicalOperationId === "verify.simulate") {
      if (!ctx.callbacks?.simulateGame) throw new Error("Game simulation is not enabled for this session");
      const scenario = SimulationScenarioSchema.parse(rawArgs);
      const report = await ctx.callbacks.simulateGame({
        ...scenario,
        candidateWorkspaceDir: ctx.workspaceDir,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      ctx.signal?.throwIfAborted();
      return { ok: report.ok, text: JSON.stringify(report, null, 2), details: { ...report } };
    }

    if (canonicalOperationId === "asset.check_pixel_art") {
      const relPath = String(rawArgs.path ?? "").trim();
      if (!relPath) throw new Error("path is required");
      const report = await checkPixelArtInWorkspace(ctx.ops, relPath, {
        ...(typeof rawArgs.expectedWidth === "number" ? { width: rawArgs.expectedWidth } : {}),
        ...(typeof rawArgs.expectedHeight === "number" ? { height: rawArgs.expectedHeight } : {}),
        ...(typeof rawArgs.maxColors === "number" ? { maxColors: rawArgs.maxColors } : {}),
        ...(typeof rawArgs.outlineHex === "string" && rawArgs.outlineHex.trim()
          ? { outlineHex: rawArgs.outlineHex.trim() }
          : {}),
        ...(typeof rawArgs.baselineRow === "number" ? { baselineRow: rawArgs.baselineRow } : {}),
      });
      return { ok: true, text: JSON.stringify(report, null, 2), details: report as unknown as Record<string, unknown> };
    }

    if (canonicalOperationId === "asset.process_image") {
      const res = await processImageInWorkspace(
        ctx.ops,
        rawArgs as unknown as Parameters<typeof processImageInWorkspace>[1],
        ctx.signal,
      );
      return { ok: true, text: JSON.stringify(res, null, 2), details: res };
    }

    if (canonicalOperationId === "asset.library_search") {
      const limit =
        typeof rawArgs.limit === "number" && Number.isFinite(rawArgs.limit)
          ? Math.max(1, Math.min(50, Math.floor(rawArgs.limit)))
          : undefined;
      const items = await searchAssetLibrary(ctx.ops, {
        ...(typeof rawArgs.query === "string" ? { query: rawArgs.query } : {}),
        ...(rawArgs.kind === "image" || rawArgs.kind === "audio" || rawArgs.kind === "model3d"
          ? { kind: rawArgs.kind }
          : { kind: "all" }),
        ...(limit !== undefined ? { limit } : {}),
        ...(ctx.callbacks?.libraryRoots ? { libraryRoots: ctx.callbacks.libraryRoots } : {}),
      });
      const boundedItems = limit !== undefined ? items.slice(0, limit) : items;
      return {
        ok: true,
        text: JSON.stringify({ count: boundedItems.length, items: boundedItems }, null, 2),
        details: { count: boundedItems.length },
      };
    }

    if (canonicalOperationId === "asset.library_use" || canonicalOperationId === "asset.library_import") {
      const assetId = String(rawArgs.assetId ?? "").trim();
      const targetPath = String(rawArgs.targetPath ?? "").trim();
      if (!assetId || !targetPath) throw new Error("assetId and targetPath are required");
      const res = await useAssetFromLibrary(ctx.ops, {
        assetId,
        targetPath,
        ...(typeof rawArgs.writeCredits === "boolean" ? { writeCredits: rawArgs.writeCredits } : {}),
        ...(ctx.callbacks?.libraryRoots ? { libraryRoots: ctx.callbacks.libraryRoots } : {}),
      }, abortSignal);
      return { ok: true, text: JSON.stringify(res, null, 2), details: res };
    }

    if (canonicalOperationId === "asset.search_pbr_materials") {
      const parsed = SearchPbrMaterialsInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0];
        const fieldPath = firstIssue?.path.length ? `/${firstIssue.path.join("/")}` : undefined;
        const hint = formatPbrMaterialSchemaHint({
          operation: "asset.search_pbr_materials",
          ...(fieldPath ? { fieldPath } : {}),
        });
        const msg = sanitizeLocalPathsForStorage(firstIssue?.message ?? "Invalid search_pbr_materials arguments");
        return { ok: false, text: `Error: ${msg}. ${hint}` };
      }
      try {
        const result = await searchAmbientCgAssets({
          ...(parsed.data.query !== undefined ? { query: parsed.data.query } : {}),
          ...(parsed.data.ids !== undefined ? { ids: parsed.data.ids } : {}),
          ...(parsed.data.type !== undefined ? { type: parsed.data.type } : {}),
          ...(parsed.data.sort !== undefined ? { sort: parsed.data.sort } : {}),
          ...(parsed.data.limit !== undefined ? { limit: parsed.data.limit } : {}),
          ...(parsed.data.offset !== undefined ? { offset: parsed.data.offset } : {}),
          ...(abortSignal ? { signal: abortSignal } : {}),
          ...(ctx.callbacks?.ambientCgFetch ? { fetchImpl: ctx.callbacks.ambientCgFetch } : {}),
        });
        const payload = {
          provider: "ambientcg" as const,
          license: "CC0-1.0" as const,
          totalResults: result.totalResults,
          count: result.assets.length,
          limit: result.limit,
          offset: result.offset,
          assets: result.assets.map((asset) => ({
            id: asset.id,
            title: asset.title,
            type: asset.type,
            tags: asset.tags,
            maps: asset.maps,
            downloads: asset.downloads.filter((d) => d.resolution === "1K" || d.resolution === "2K"),
            license: asset.license,
            sourceUrl: asset.sourceUrl,
          })),
        };
        return {
          ok: true,
          text: JSON.stringify(payload, null, 2),
          details: { totalResults: result.totalResults, count: result.assets.length },
        };
      } catch (err) {
        const safeMsg = sanitizeLocalPathsForStorage(err instanceof Error ? err.message : String(err));
        return { ok: false, text: `Error: ${safeMsg}` };
      }
    }

    if (canonicalOperationId === "asset.fetch_pbr_material") {
      const parsed = FetchPbrMaterialInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0];
        const fieldPath = firstIssue?.path.length ? `/${firstIssue.path.join("/")}` : undefined;
        const hint = formatPbrMaterialSchemaHint({
          operation: "asset.fetch_pbr_material",
          ...(fieldPath ? { fieldPath } : {}),
        });
        const msg = sanitizeLocalPathsForStorage(firstIssue?.message ?? "Invalid fetch_pbr_material arguments");
        return { ok: false, text: `Error: ${msg}. ${hint}` };
      }
      try {
        const res = await fetchAmbientCgAsset({
          assetId: parsed.data.assetId,
          ...(parsed.data.resolution !== undefined ? { resolution: parsed.data.resolution } : {}),
          ...(parsed.data.format !== undefined ? { format: parsed.data.format } : {}),
          ...(parsed.data.outputDir !== undefined ? { outputDir: parsed.data.outputDir } : {}),
          ...(parsed.data.updateManifest !== undefined ? { updateManifest: parsed.data.updateManifest } : {}),
          ...(parsed.data.writeCredits !== undefined ? { writeCredits: parsed.data.writeCredits } : {}),
          ...(parsed.data.slotPrefix !== undefined ? { slotPrefix: parsed.data.slotPrefix } : {}),
          ops: ctx.ops,
          ...(ctx.callbacks?.ambientCgCacheDir ? { cacheDir: ctx.callbacks.ambientCgCacheDir } : {}),
          ...(ctx.callbacks?.ambientCgFetch ? { fetchImpl: ctx.callbacks.ambientCgFetch } : {}),
          ...(abortSignal ? { signal: abortSignal } : {}),
        });
        const payload = {
          provider: "ambientcg" as const,
          assetId: res.assetId,
          title: res.title,
          type: res.type,
          resolution: res.resolution,
          format: res.format,
          normalConvention: res.normalConvention,
          cacheHit: res.cacheHit,
          license: res.license,
          sourceUrl: res.sourceUrl,
          outputDir: res.outputDir,
          materialJsonPath: res.materialJsonPath,
          maps: res.maps,
          workspaceMaps: res.workspaceMaps,
          sha256s: res.sha256s,
          dimensions: res.dimensions,
          manifestUpdated: res.manifestUpdated,
          registeredSlots: res.registeredSlots,
          creditsUpdated: res.creditsUpdated,
        };
        return {
          ok: true,
          text: JSON.stringify(payload, null, 2),
          details: payload,
        };
      } catch (err) {
        const safeMsg = sanitizeLocalPathsForStorage(err instanceof Error ? err.message : String(err));
        return { ok: false, text: `Error: ${safeMsg}` };
      }
    }

    if (canonicalOperationId === "audio.procedural") {
      const preset = String(rawArgs.preset ?? "") as AudioPresetId;
      const outputPath = String(rawArgs.outputPath ?? "").trim();
      if (!preset || !outputPath) throw new Error("preset and outputPath are required");
      const audioCapability = preset.startsWith("bgm_") ? "music" : "sfx";
      const authorize = ctx.callbacks?.authorizeProceduralAudio;
      if (authorize) {
        authorize(audioCapability);
      }
      const res = await generateProceduralWavAudio(ctx.ops, {
        preset,
        outputPath,
        ...(typeof rawArgs.durationSec === "number" ? { durationSec: rawArgs.durationSec } : {}),
        ...(typeof rawArgs.frequencyHz === "number" ? { frequencyHz: rawArgs.frequencyHz } : {}),
        ...(typeof rawArgs.volume === "number" ? { volume: rawArgs.volume } : {}),
        ...(typeof rawArgs.seed === "number" ? { seed: rawArgs.seed } : {}),
      }, abortSignal);
      return { ok: true, text: JSON.stringify(res, null, 2), details: res };
    }

    if (canonicalOperationId === "asset.generate_image") {
      if (!ctx.callbacks?.generateImage) {
        throw new Error("Image generation is not configured for this session");
      }
      const prompt = String(rawArgs.prompt ?? "").trim();
      const rawOutputPath = String(rawArgs.outputPath ?? "").trim();
      if (!prompt || !rawOutputPath) {
        throw new Error("prompt and outputPath are required");
      }
      const safeOutputPath = mediaToolOutputPath(rawOutputPath, "image");
      const operationId = mediaOperationId(ctx, "image", safeOutputPath, rawArgs.operationId);
      const waitBudgetMs = resolveMediaWaitBudgetMs(
        ctx,
        rawArgs.waitSeconds,
        DEFAULT_MEDIA_SUBMIT_WAIT_SECONDS.image,
      );
      const rawAspect = typeof rawArgs.aspectRatio === "string" ? rawArgs.aspectRatio.trim() : undefined;
      const validAspects = new Set(["1:1", "16:9", "9:16", "4:3", "3:4"]);
      const aspectRatio =
        rawAspect && validAspects.has(rawAspect)
          ? (rawAspect as "1:1" | "16:9" | "9:16" | "4:3" | "3:4")
          : undefined;
      const transparentBackground =
        typeof rawArgs.transparentBackground === "boolean" ? rawArgs.transparentBackground : undefined;

      const referenceImages: Array<{
        dataBase64: string;
        mediaType?: "image/png" | "image/jpeg" | "image/webp";
      }> = [];
      const ignoreArtDirection = rawArgs.ignoreArtDirection === true;
      let design: import("@pressmake/protocol").DesignConstraints | undefined;
      if (!ignoreArtDirection) {
        const raw = await ctx.ops.readText("design-constraints.json").catch(() => undefined);
        if (raw) design = DesignConstraintsSchema.safeParse(JSON.parse(raw)).data;
      }
      const slotId = typeof rawArgs.slotId === "string" ? rawArgs.slotId.trim() : "";
      const referenceHashes = design?.visualDirection.referenceAssetHashes ?? [];
      const manifest = slotId || (!Array.isArray(rawArgs.referencePaths) && referenceHashes.length)
        ? AssetsManifestSchema.parse(JSON.parse(await ctx.ops.readText("src/assets.manifest.json"))) : undefined;
      const imageKinds = ["sprite", "spritesheet", "background", "poster"];
      const slot = slotId ? manifest?.slots.find(entry => entry.slotId === slotId) : undefined;
      if (slotId && (!slot || !imageKinds.includes(slot.kind))) throw new Error("Unknown image slot: " + slotId);
      const kind = typeof rawArgs.assetKind === "string" && imageKinds.includes(rawArgs.assetKind) ? rawArgs.assetKind : undefined;
      const target = slot ?? (kind ? { slotId: safeOutputPath, kind } : undefined);
      const requestedRefs = Array.isArray(rawArgs.referencePaths)
        ? rawArgs.referencePaths.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
        : undefined;
      const references = new Map<string, string | undefined>();
      if (requestedRefs) {
        for (const item of requestedRefs.slice(0, 6)) references.set(assertSafeRelativePosixPath(item.trim()), undefined);
      } else if (manifest && referenceHashes.length) {
        for (const hash of referenceHashes) {
          const reference = manifest.slots.find(entry => entry.adoptedHash === hash && imageKinds.includes(entry.kind));
          if (reference) references.set(reference.adoptedPath, hash);
          if (references.size === 6) break;
        }
      }
      for (const [safeRef, hash] of references) {
        const bytes = await ctx.ops.readBytes(safeRef, { maxFileBytes: 16 * 1024 * 1024 });
        if (hash && sha256Hex(bytes) !== hash) throw new Error("Selected art reference changed: " + safeRef);
        const mediaType = sniffImageMediaType(bytes);
        if (!mediaType) throw new Error("Invalid PNG, JPEG or WebP reference: " + safeRef);
        referenceImages.push({ dataBase64: bytes.toString("base64"), mediaType });
      }

      const providerId =
        typeof rawArgs.providerId === "string" && rawArgs.providerId.trim()
          ? rawArgs.providerId.trim()
          : undefined;
      const modelId =
        typeof rawArgs.modelId === "string" && rawArgs.modelId.trim()
          ? rawArgs.modelId.trim()
          : undefined;

      const artDirection = ignoreArtDirection ? null
        : ctx.baselineArtDirection === undefined ? design?.artDirection : ctx.baselineArtDirection;
      const { prompt: styledPrompt, appliedArtDirection } = enrichImagePrompt(prompt, artDirection);
      // A creator-owned style override always wins. Add authored scene context only to originals.
      let effectivePrompt = styledPrompt;
      if (target || design?.creatorRequest || design?.experienceProbe) {
        const context = design ? { ...design, artDirection: undefined } : null;
        const productionPrompt = buildSlotImagePrompt({ basePrompt: prompt, constraints: context, ...(target ? { slot: target } : {}) });
        effectivePrompt = enrichImagePrompt(productionPrompt, artDirection).prompt;
      }
      const targetAspect = aspectRatio ?? (target ? inferSlotAspectRatio(target) : undefined);
      const expectedOutputBaseHash = await captureDestinationBaseHash(ctx, safeOutputPath);
      const collectionOptions: MediaJobCollectionOptions = {
        outputPath: safeOutputPath,
        ...(transparentBackground !== undefined ? { transparentBackground } : {}),
        appliedArtDirection,
        expectedOutputBaseHash,
      };
      const generateImage = ctx.callbacks.generateImage;
      return finishMediaTool(
        ctx,
        safeOutputPath,
        operationId,
        async () => {
          const raw = await generateImage({
            operationId,
            prompt: effectivePrompt,
            ...(providerId ? { providerId } : {}),
            ...(modelId ? { modelId } : {}),
            ...(targetAspect ? { aspectRatio: targetAspect } : {}),
            ...(transparentBackground !== undefined ? { transparentBackground } : {}),
            ...(referenceImages.length ? { referenceImages } : {}),
            collectionOptions,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
            ...(waitBudgetMs !== undefined ? { waitBudgetMs } : {}),
          });
          return {
            kind: "image",
            operationId,
            collectionOptions,
            result: normalizeImageCallbackOutcome(raw, {
              appliedArtDirection,
              ...(transparentBackground !== undefined ? { transparentBackground } : {}),
            }),
          };
        },
        {
          imageOptions: {
            ...(transparentBackground !== undefined ? { transparentBackground } : {}),
            appliedArtDirection,
          },
        },
      );
    }

    if (canonicalOperationId === "asset.generate_ui_skin") {
      const waitBudgetMs = resolveMediaWaitBudgetMs(
        ctx,
        rawArgs.waitSeconds,
        DEFAULT_MEDIA_SUBMIT_WAIT_SECONDS.image,
      );
      return executeGenerateUiSkinOperation(ctx, rawArgs, {
        ...(waitBudgetMs !== undefined ? { waitBudgetMs } : {}),
      });
    }

    if (canonicalOperationId === "audio.tts") {
      if (!ctx.callbacks?.generateTts) {
        throw new Error("TTS generation is not configured for this session");
      }
      const text = String(rawArgs.text ?? "").trim();
      const rawOutputPath = String(rawArgs.outputPath ?? "").trim();
      if (!text || !rawOutputPath) {
        throw new Error("text and outputPath are required");
      }
      if (text.length > 4000) {
        throw new Error("text exceeds maximum length of 4000 characters");
      }
      const safeOutputPath = mediaToolOutputPath(rawOutputPath, "speech");
      const operationId = mediaOperationId(ctx, "speech", safeOutputPath, rawArgs.operationId);
      const waitBudgetMs = resolveMediaWaitBudgetMs(
        ctx,
        rawArgs.waitSeconds,
        DEFAULT_MEDIA_SUBMIT_WAIT_SECONDS.speech,
      );
      const providerId =
        typeof rawArgs.providerId === "string" && rawArgs.providerId.trim()
          ? rawArgs.providerId.trim()
          : undefined;
      const voice = typeof rawArgs.voice === "string" && rawArgs.voice.trim() ? rawArgs.voice.trim() : undefined;
      const stylePrompt =
        typeof rawArgs.stylePrompt === "string" && rawArgs.stylePrompt.trim()
          ? rawArgs.stylePrompt.trim()
          : undefined;
      const rawModel =
        (typeof rawArgs.modelId === "string" && rawArgs.modelId.trim() ? rawArgs.modelId.trim() : undefined) ??
        (typeof rawArgs.model === "string" && rawArgs.model.trim() ? rawArgs.model.trim() : undefined);
      let speakers: TtsSpeakerSpec[] | undefined;
      if (Array.isArray(rawArgs.speakers) && rawArgs.speakers.length > 0) {
        speakers = rawArgs.speakers.slice(0, 4).map((s) => TtsSpeakerSpecSchema.parse(s));
      }
      const expectedOutputBaseHash = await captureDestinationBaseHash(ctx, safeOutputPath);
      const collectionOptions: MediaJobCollectionOptions = {
        outputPath: safeOutputPath,
        expectedOutputBaseHash,
      };
      const generateTts = ctx.callbacks.generateTts;
      return finishMediaTool(ctx, safeOutputPath, operationId, async () => {
        const raw = await generateTts({
          operationId,
          text,
          ...(providerId ? { providerId } : {}),
          ...(voice ? { voice } : {}),
          ...(stylePrompt ? { stylePrompt } : {}),
          ...(rawModel ? { model: rawModel } : {}),
          ...(speakers?.length ? { speakers } : {}),
          collectionOptions,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          ...(waitBudgetMs !== undefined ? { waitBudgetMs } : {}),
        });
        return {
          kind: "speech",
          operationId,
          collectionOptions,
          result: normalizeSpeechCallbackOutcome(raw),
        };
      });
    }

    if (canonicalOperationId === "asset.resume_media") {
      const resume = ctx.callbacks?.resumeMediaOperation;
      if (!resume) throw new Error("Media operation recovery is not available for this session");
      const kind = MediaOperationKindSchema.parse(rawArgs.kind);
      const operationId = MediaOperationIdSchema.parse(rawArgs.operationId);
      const outputPath = mediaToolOutputPath(rawArgs.outputPath, kind);
      const waitBudgetMs = resolveMediaWaitBudgetMs(
        ctx,
        rawArgs.waitSeconds,
        DEFAULT_MEDIA_RESUME_WAIT_SECONDS,
      );
      const invokeResume = () =>
        waitBudgetMs !== undefined
          ? resume(kind, operationId, ctx.signal, { waitBudgetMs })
          : resume(kind, operationId, ctx.signal);
      return finishMediaTool(ctx, outputPath, operationId, invokeResume, {
        isResume: true,
        ...(kind === "model3d"
          ? {
              modelIntake: {
                ...modelIntakeOptions(rawArgs, outputPath),
                explicitUsage: rawArgs.assetUsage !== undefined,
                explicitProfile: rawArgs.assetProfile !== undefined,
                explicitMaxTriangles: rawArgs.maxGameTriangles !== undefined,
                explicitAssetTier: rawArgs.assetTier !== undefined,
              },
            }
          : {}),
      });
    }

    if (canonicalOperationId === "audio.sfx" || canonicalOperationId === "audio.music") {
      const kind = canonicalOperationId === "audio.sfx" ? "sfx" : "music";
      const generate = kind === "sfx" ? ctx.callbacks?.generateSfx : ctx.callbacks?.generateMusic;
      if (!generate) throw new Error(`AI ${kind} generation is not configured for this session`);
      const prompt = String(rawArgs.prompt ?? "").trim();
      if (!prompt) throw new Error("prompt is required");
      const outputPath = mediaToolOutputPath(rawArgs.outputPath, kind);
      const operationId = mediaOperationId(ctx, kind, outputPath, rawArgs.operationId);
      const waitBudgetMs = resolveMediaWaitBudgetMs(
        ctx,
        rawArgs.waitSeconds,
        DEFAULT_MEDIA_SUBMIT_WAIT_SECONDS[kind],
      );
      const expectedOutputBaseHash = await captureDestinationBaseHash(ctx, outputPath);
      const collectionOptions: MediaJobCollectionOptions = {
        outputPath,
        expectedOutputBaseHash,
      };
      const requestedAudioModel =
        (typeof rawArgs.modelId === "string" && rawArgs.modelId.trim() ? rawArgs.modelId.trim() : undefined) ??
        (typeof rawArgs.model === "string" && rawArgs.model.trim() ? rawArgs.model.trim() : undefined);
      return finishMediaTool(ctx, outputPath, operationId, async () => ({
        kind,
        operationId,
        collectionOptions,
        result: await generate({
          prompt, operationId,
          ...(typeof rawArgs.providerId === "string" && rawArgs.providerId.trim() ? { providerId: rawArgs.providerId.trim() } : {}),
          ...(requestedAudioModel ? { model: requestedAudioModel } : {}),
          ...(typeof rawArgs.durationSec === "number" ? { durationSec: rawArgs.durationSec } : {}),
          ...(typeof rawArgs.loop === "boolean" ? { loop: rawArgs.loop } : {}),
          ...(kind === "sfx" ? {
            ...(typeof rawArgs.promptInfluence === "number" ? { promptInfluence: rawArgs.promptInfluence } : {}),
            ...(AUDIO_PRESETS.includes(rawArgs.preset as AudioPresetId) ? { preset: rawArgs.preset as AudioPresetId } : {}),
          } : {
            ...(typeof rawArgs.instrumental === "boolean" ? { instrumental: rawArgs.instrumental } : {}),
          }),
          collectionOptions,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          ...(waitBudgetMs !== undefined ? { waitBudgetMs } : {}),
        }),
      }));
    }

    if (canonicalOperationId === "asset.generate_3d_model") {
      const generate = ctx.callbacks?.generateModel3d;
      if (!generate) throw new Error("3D AI model generation is not configured for this session");
      const prompt = String(rawArgs.prompt ?? "").trim();
      if (!prompt) throw new Error("prompt is required");
      const outputPath = mediaToolOutputPath(rawArgs.outputPath, "model3d");
      const operationId = mediaOperationId(ctx, "model3d", outputPath, rawArgs.operationId);
      const waitBudgetMs = resolveMediaWaitBudgetMs(
        ctx,
        rawArgs.waitSeconds,
        DEFAULT_MEDIA_SUBMIT_WAIT_SECONDS.model3d,
      );
      const intake = modelIntakeOptions(rawArgs, outputPath);
      const requested = rawArgs.targetPolycount;
      if (requested !== undefined && (typeof requested !== "number" || !Number.isSafeInteger(requested) ||
          requested < 100 || requested > 300_000)) throw new Error("targetPolycount must be between 100 and 300000");
      const rawAssetTier = intake.assetTier;
      const explicitPolycount = typeof requested === "number"
        ? intake.usage === "realtime" && intake.maxTriangles !== undefined
          ? Math.min(requested, intake.maxTriangles)
          : requested
        : intake.maxTriangles;
      const resolvedBudget = resolveActorPipelineBudget({
        profile: intake.profile,
        budgetTier: intake.budgetTier,
        assetTier: rawAssetTier,
        outputPath,
        prompt,
        ...(explicitPolycount !== undefined ? { maxTriangles: explicitPolycount } : {}),
        ...(intake.maxTextureDimension !== undefined ? { maxTextureDimension: intake.maxTextureDimension } : {}),
      });
      const resolvedAssetTier = resolvedBudget.assetTier;
      const requestedPolycount = resolvedBudget.maxTriangles;
      let referenceImage: UnifiedHostGenerateModel3dArgs["referenceImage"];
      if (typeof rawArgs.referencePath === "string" && rawArgs.referencePath.trim()) {
        const safeRef = assertSafeRelativePosixPath(rawArgs.referencePath.trim());
        const refBytes = await ctx.ops.readBytes(safeRef, { maxFileBytes: MAX_MEDIA_FILE_BYTES });
        const mediaType = sniffImageMediaType(refBytes);
        if (!mediaType) throw new Error(`Reference image "${safeRef}" is not a valid PNG, JPEG, or WebP file`);
        referenceImage = { dataBase64: refBytes.toString("base64"), mediaType };
      }
      const expectedOutputBaseHash = await captureDestinationBaseHash(ctx, outputPath);
      const posePreset = !referenceImage && rawArgs.mode !== "image-to-3d" && intake.profile === "animated-humanoid" &&
        (rawArgs.posePreset === "a-pose" || rawArgs.posePreset === "t-pose") ? rawArgs.posePreset : undefined;
      const animationPreset =
        typeof rawArgs.animationPreset === "string" && rawArgs.animationPreset.trim()
          ? rawArgs.animationPreset.trim()
          : undefined;
      const animationPresets = Array.isArray(rawArgs.animationPresets)
        ? rawArgs.animationPresets
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .map((item) => item.trim())
        : undefined;
      const animationActions =
        rawArgs.animationActions !== undefined
          ? Model3dAnimationActionsSchema.parse(rawArgs.animationActions)
          : undefined;
      const animationPrompts = Array.isArray(rawArgs.animationPrompts)
        ? rawArgs.animationPrompts.map((item) => Model3dAnimationPromptItemSchema.parse(item))
        : undefined;
      const animationInPlace = typeof rawArgs.animationInPlace === "boolean" ? rawArgs.animationInPlace : undefined;
      const collectionOptions: MediaJobCollectionOptions = {
        outputPath,
        assetProfile: intake.profile,
        ...(posePreset ? { posePreset } : {}),
        assetTier: resolvedAssetTier,
        assetUsage: intake.usage,
        ...(intake.maxTriangles !== undefined ? { maxGameTriangles: intake.maxTriangles } : {}),
        requestedPolycount,
        expectedOutputBaseHash,
      };
      return finishMediaTool(
        ctx,
        outputPath,
        operationId,
        async () => ({
          kind: "model3d",
          operationId,
          collectionOptions,
          result: await generate({
            prompt, operationId,
            ...(typeof rawArgs.providerId === "string" && rawArgs.providerId.trim() ? { providerId: rawArgs.providerId.trim() } : {}),
            ...(typeof rawArgs.modelId === "string" && rawArgs.modelId.trim() ? { modelId: rawArgs.modelId.trim() } : {}),
            mode: rawArgs.mode === "image-to-3d" || referenceImage ? "image-to-3d" : "text-to-3d",
            ...(referenceImage ? { referenceImage } : {}),
            targetPolycount: requestedPolycount,
            assetTier: resolvedAssetTier,
            assetProfile: intake.profile,
            ...(posePreset ? { posePreset } : {}),
            ...(typeof rawArgs.texture === "boolean" ? { texture: rawArgs.texture } : {}),
            ...(typeof rawArgs.pbr === "boolean" ? { pbr: rawArgs.pbr } : {}),
            ...(typeof rawArgs.rig === "boolean" ? { rig: rawArgs.rig } : {}),
            ...(animationPreset ? { animationPreset } : {}),
            ...(animationPresets && animationPresets.length > 0 ? { animationPresets } : {}),
            ...(animationActions ? { animationActions } : {}),
            ...(animationPrompts && animationPrompts.length > 0 ? { animationPrompts } : {}),
            ...(animationInPlace !== undefined ? { animationInPlace } : {}),
            collectionOptions,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
            ...(waitBudgetMs !== undefined ? { waitBudgetMs } : {}),
          }),
        }),
        {
          modelIntake: {
            ...intake,
            assetTier: resolvedAssetTier,
            budgetTier: resolvedBudget.budgetTier,
            requestedPolycount,
            explicitUsage: rawArgs.assetUsage !== undefined,
            explicitProfile: rawArgs.assetProfile !== undefined,
            explicitMaxTriangles: rawArgs.maxGameTriangles !== undefined,
            explicitAssetTier: rawArgs.assetTier !== undefined,
          },
        },
      );
    }

    if (canonicalOperationId === "asset.generate_3d_prop") {
      const preset = String(rawArgs.preset ?? "").trim() as Prop3DPresetId;
      const rawOutputPath = String(rawArgs.outputPath ?? "").trim();
      if (!preset || !PROP_3D_PRESETS.includes(preset)) {
        throw new Error(`preset must be one of: ${PROP_3D_PRESETS.join(", ")}`);
      }
      if (!rawOutputPath) throw new Error("outputPath is required");
      const safeOutputPath = assertTrackedSourcePath(assertSafeRelativePosixPath(rawOutputPath));
      if (!safeOutputPath.toLowerCase().endsWith(".glb")) {
        throw new Error(`outputPath must end with .glb (got "${safeOutputPath}")`);
      }
      const primaryHex =
        typeof rawArgs.primaryHex === "string" && rawArgs.primaryHex.trim()
          ? rawArgs.primaryHex.trim()
          : undefined;
      const accentHex =
        typeof rawArgs.accentHex === "string" && rawArgs.accentHex.trim()
          ? rawArgs.accentHex.trim()
          : undefined;
      const scale =
        typeof rawArgs.scale === "number" && Number.isFinite(rawArgs.scale)
          ? rawArgs.scale
          : undefined;
      const seed =
        typeof rawArgs.seed === "number" && Number.isSafeInteger(rawArgs.seed)
          ? rawArgs.seed
          : undefined;
      const prop = generateProceduralGlbBuffer({
        preset,
        ...(primaryHex ? { primaryHex } : {}),
        ...(accentHex ? { accentHex } : {}),
        ...(scale !== undefined ? { scale } : {}),
        ...(seed !== undefined ? { seed } : {}),
      });
      const manifestPath = "src/assets.manifest.json";
      const fileLimit = { maxFileBytes: MAX_MODEL3D_FILE_BYTES, ...(abortSignal ? { signal: abortSignal } : {}) };
      const writeProp = () => {
        abortSignal?.throwIfAborted();
        return ctx.ops.writeBytes(safeOutputPath, prop.glbBuffer, fileLimit);
      };
      let manifestRead = false;
      try {
        await ctx.ops.updateJsonFile(manifestPath, async (parsed) => {
          manifestRead = true;
          const manifest = AssetsManifestSchema.parse(parsed);
          // Serialize the model write with reconciliation so simultaneous calls
          // for the same file also publish the provenance of the final writer.
          await writeProp();
          const matches = new Set(
            await findModel3dSlotsAtPath(ctx.ops, manifest.slots, safeOutputPath),
          );
          if (matches.size === 0) return undefined;
          const bytes = await ctx.ops.readBytes(safeOutputPath, {
            ...fileLimit,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          });
          const adoptedHash = sha256Hex(bytes);
          const provenance = proceduralGlbProvenance(prop);
          return {
            ...manifest,
            slots: manifest.slots.map((slot) => matches.has(slot) ? { ...slot, adoptedHash, provenance } : slot),
          };
        });
      } catch (err) {
        if (manifestRead || (err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new Error(
            `Could not reconcile ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          );
        }
        await writeProp();
      }
      const summary = {
        outputPath: safeOutputPath,
        preset: prop.preset,
        primaryHex: prop.primaryHex,
        accentHex: prop.accentHex,
        scale: prop.scale,
        seed: prop.seed,
        bytes: prop.bytes,
        report: prop.report,
      };
      return { ok: true, text: JSON.stringify(summary, null, 2), details: summary };
    }

    if (canonicalOperationId === "asset.inflate_image_to_3d") {
      const rawInputPath = String(rawArgs.inputPath ?? "").trim();
      const rawOutputPath = String(rawArgs.outputPath ?? "").trim();
      if (!rawInputPath) throw new Error("inputPath is required");
      if (!rawOutputPath) throw new Error("outputPath is required");
      const safeInputPath = assertSafeRelativePosixPath(rawInputPath);
      const safeOutputPath = assertTrackedSourcePath(assertInflate3DModelsOutputPath(rawOutputPath));

      const config = InflateImageTo3DConfigSchema.parse({
        ...(rawArgs.preset !== undefined ? { preset: rawArgs.preset } : {}),
        ...(rawArgs.widthMeters !== undefined ? { widthMeters: rawArgs.widthMeters } : {}),
        ...(rawArgs.heightMeters !== undefined ? { heightMeters: rawArgs.heightMeters } : {}),
        ...(rawArgs.maxTriangles !== undefined ? { maxTriangles: rawArgs.maxTriangles } : {}),
        ...(rawArgs.profile !== undefined ? { profile: rawArgs.profile } : {}),
        ...(rawArgs.thicknessMeters !== undefined ? { thicknessMeters: rawArgs.thicknessMeters } : {}),
        ...(rawArgs.relativeThickness !== undefined ? { relativeThickness: rawArgs.relativeThickness } : {}),
        ...(rawArgs.back !== undefined ? { back: rawArgs.back } : {}),
        ...(rawArgs.backColorHex !== undefined ? { backColorHex: rawArgs.backColorHex } : {}),
        ...(rawArgs.backScale !== undefined ? { backScale: rawArgs.backScale } : {}),
        ...(rawArgs.orient !== undefined ? { orient: rawArgs.orient } : {}),
        ...(rawArgs.backgroundMode !== undefined ? { backgroundMode: rawArgs.backgroundMode } : {}),
        ...(rawArgs.textureSize !== undefined ? { textureSize: rawArgs.textureSize } : {}),
      });

      const slotId = typeof rawArgs.slotId === "string" && rawArgs.slotId.trim() ? rawArgs.slotId.trim() : undefined;
      const label = typeof rawArgs.label === "string" && rawArgs.label.trim() ? rawArgs.label.trim() : undefined;
      const updateManifest = rawArgs.updateManifest !== false;

      abortSignal?.throwIfAborted();
      const inputBytes = await ctx.ops.readBytes(safeInputPath, {
        maxFileBytes: MAX_MEDIA_FILE_BYTES,
        ...(abortSignal ? { signal: abortSignal } : {}),
      });
      const inputSha256 = sha256Hex(inputBytes);
      const inflated = await inflateImageToGlb(inputBytes, {
        ...config,
        ...(abortSignal ? { signal: abortSignal } : {}),
      });
      const written = await writeInflated3DPropToWorkspace(ctx.ops, inflated, {
        outputPath: safeOutputPath,
        inputPath: safeInputPath,
        inputSha256,
        ...(slotId ? { slotId } : {}),
        ...(label ? { label } : {}),
        updateManifest,
        ...(abortSignal ? { signal: abortSignal } : {}),
      });

      const summary = {
        outputPath: written.outputPath,
        inputPath: safeInputPath,
        adoptedHash: written.adoptedHash,
        slotId: written.slotId,
        label: written.label,
        manifestUpdated: written.manifestUpdated,
        preset: inflated.preset,
        profile: inflated.profile,
        orient: inflated.orient,
        back: inflated.back,
        backScale: inflated.backScale,
        backgroundModeResolved: inflated.backgroundModeResolved,
        dimensionsMeters: inflated.dimensionsMeters,
        triangleCount: inflated.triangleCount,
        vertexCount: inflated.vertexCount,
        textureDimensions: inflated.textureDimensions,
        bytes: inflated.bytes,
        provenance: written.provenance,
        intake: written.intake,
        report: inflated.report,
      };
      return { ok: true, text: JSON.stringify(summary, null, 2), details: summary };
    }

    if (canonicalOperationId === "asset.create_vfx_recipe") {
      const requestedSurfaceMode =
        rawArgs.surfaceMode === "daylight" || rawArgs.surfaceMode === "dark"
          ? (rawArgs.surfaceMode as VfxSurfaceMode)
          : undefined;
      const sanitized = sanitizeVfxRecipe(
        rawArgs.recipe,
        requestedSurfaceMode ? { surfaceMode: requestedSurfaceMode } : undefined,
      );
      if (!sanitized.ok) {
        const failPayload = {
          ok: false,
          errors: sanitized.errors,
          issues: sanitized.issues,
          warnings: sanitized.warnings,
        };
        return {
          ok: false,
          text: JSON.stringify(failPayload, null, 2),
          details: failPayload,
        };
      }

      const rawOutputPath =
        typeof rawArgs.outputPath === "string" && rawArgs.outputPath.trim().length > 0
          ? rawArgs.outputPath.trim()
          : `src/vfx/${sanitized.recipe.id}.vfx.json`;
      const safeOutputPath = assertTrackedSourcePath(rawOutputPath);
      if (isOfflineArtSourcePath(safeOutputPath)) {
        throw new Error(`VFX recipe outputPath cannot live inside art-source/: ${safeOutputPath}`);
      }
      if (!safeOutputPath.toLowerCase().endsWith(".vfx.json")) {
        throw new Error(`VFX recipe outputPath must end with .vfx.json (got "${safeOutputPath}")`);
      }

      const jsonBytes = Buffer.from(`${JSON.stringify(sanitized.recipe, null, 2)}\n`, "utf8");
      abortSignal?.throwIfAborted();
      const expectedBaseHash = await captureDestinationBaseHash(ctx, safeOutputPath, VFX_RECIPE_LIMITS.maxJsonBytes);
      await ctx.ops.writeBytes(safeOutputPath, jsonBytes, {
        maxFileBytes: VFX_RECIPE_LIMITS.maxJsonBytes,
        expectedBaseHash,
        ...(abortSignal ? { signal: abortSignal } : {}),
      });

      const effectiveSurfaceMode: VfxSurfaceMode =
        requestedSurfaceMode ?? sanitized.recipe.surfaceMode ?? sanitized.budget.effectiveSurfaceMode;
      const images: Array<{ dataUrl: string; mediaType: "image/png" | "image/jpeg" | "image/webp" }> = [];
      let previewSummary: Record<string, unknown> | undefined;
      if (rawArgs.preview !== false && ctx.callbacks?.previewVfxRecipe) {
        try {
          abortSignal?.throwIfAborted();
          const previewOut = await ctx.callbacks.previewVfxRecipe({
            recipe: sanitized.recipe,
            surfaceMode: effectiveSurfaceMode,
            outputPath: safeOutputPath,
            workspaceDir: ctx.workspaceDir,
            ...(abortSignal ? { signal: abortSignal } : {}),
          });
          abortSignal?.throwIfAborted();
          if (typeof previewOut.pngDataUrl === "string" && previewOut.pngDataUrl.trim()) {
            const parsed = parseImageDataUrl(previewOut.pngDataUrl);
            if (parsed) {
              images.push({ dataUrl: parsed.dataUrl, mediaType: parsed.mediaType });
            }
          }
          const { pngDataUrl: _omitDataUrl, ...restPreview } = previewOut;
          previewSummary = restPreview;
        } catch (error) {
          abortSignal?.throwIfAborted();
          previewSummary = { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }

      const payload: Record<string, unknown> = {
        ok: true,
        recipeId: sanitized.recipe.id,
        outputPath: safeOutputPath,
        surfaceMode: effectiveSurfaceMode,
        bytes: jsonBytes.byteLength,
        warnings: sanitized.warnings,
        budgetSummary: sanitized.budget,
        ...(previewSummary ? { preview: previewSummary } : {}),
      };
      return {
        ok: true,
        text: JSON.stringify(payload, null, 2),
        ...(images.length > 0 ? { images } : {}),
        details: payload,
      };
    }

    if (canonicalOperationId === "asset.inspect_glb") {
      const relPath = String(rawArgs.path ?? "").trim().replace(/\\/g, "/");
      if (!relPath) throw new Error("path is required");
      const intake = modelIntakeOptions(rawArgs, relPath);
      if (
        rawArgs.assetProfile !== undefined ||
        rawArgs.maxGameTriangles !== undefined ||
        rawArgs.maxTextureDimension !== undefined ||
        rawArgs.budgetTier !== undefined ||
        rawArgs.assetTier !== undefined
      ) {
        const bytes = await ctx.ops.readBytes(relPath, { maxFileBytes: MAX_MODEL3D_FILE_BYTES });
        const report = await inspectGlbBufferAsync(bytes);
        const readiness = assessGlbRuntimeIntake(bytes, {
          inspection: report,
          outputPath: relPath,
          profile: intake.profile,
          ...(intake.budgetTier ? { budgetTier: intake.budgetTier } : {}),
          ...(intake.assetTier ? { assetTier: intake.assetTier } : {}),
          ...(intake.maxTriangles === undefined ? {} : { maxTriangles: intake.maxTriangles }),
          ...(intake.maxTextureDimension === undefined ? {} : { maxTextureDimension: intake.maxTextureDimension }),
        });
        const details = { path: relPath, ...report, readiness };
        return { ok: true, text: JSON.stringify(details, null, 2), details };
      }
      const report = await inspectGlbInWorkspace(ctx.workspaceDir, relPath, ctx.signal ? { signal: ctx.signal } : undefined);
      return { ok: true, text: JSON.stringify(report, null, 2), details: report as unknown as Record<string, unknown> };
    }

    if (canonicalOperationId === "context.blender_status") {
      const st = await discoverBlenderCli(ctx.signal ? { signal: ctx.signal } : undefined);
      return { ok: true, text: JSON.stringify(st, null, 2), details: st as unknown as Record<string, unknown> };
    }

    if (canonicalOperationId === "context.art_kit_list") {
      const manifest = await loadOfflineArtKitManifest();
      return {
        ok: true,
        text: JSON.stringify(manifest, null, 2),
        details: manifest as unknown as Record<string, unknown>,
      };
    }

    if (canonicalOperationId === "asset.materialize_art_kit") {
      const rawIds = Array.isArray(rawArgs.assetIds)
        ? rawArgs.assetIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((s) => s.trim())
        : [];
      if (rawIds.length === 0) throw new Error("assetIds must be a non-empty array of art-kit asset IDs");
      if (rawIds.length > 24) throw new Error("assetIds cannot exceed 24 items per call");
      const targetSubdir =
        typeof rawArgs.targetSubdir === "string" && rawArgs.targetSubdir.trim()
          ? assertSafeRelativePosixPath(rawArgs.targetSubdir.trim())
          : "assets/art-kit";
      const res = await materializeArtKitFiles({
        projectDir: ctx.workspaceDir,
        assetIds: rawIds,
        targetSubdir,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      return { ok: true, text: JSON.stringify(res, null, 2), details: res as unknown as Record<string, unknown> };
    }

    if (canonicalOperationId === "asset.generate_kitbash") {
      const recipe = String(rawArgs.recipe ?? "").trim() as KitbashRecipe;
      if (!KITBASH_RECIPES.includes(recipe)) {
        throw new Error(`Unsupported kitbash recipe "${recipe}". Supported: ${KITBASH_RECIPES.join(", ")}`);
      }
      const rawOut = String(rawArgs.outputPath ?? "").trim();
      if (!rawOut) throw new Error("outputPath is required");
      const safeOut = assertTrackedSourcePath(assertSafeRelativePosixPath(rawOut));
      if (!safeOut.toLowerCase().endsWith(".glb")) throw new Error("outputPath must end with .glb");
      const seed =
        typeof rawArgs.seed === "number" && Number.isFinite(rawArgs.seed)
          ? Math.max(0, Math.min(1_000_000, Math.round(rawArgs.seed)))
          : 42;
      const palette = typeof rawArgs.palette === "string" && rawArgs.palette.trim() ? rawArgs.palette.trim() : undefined;
      const timeoutMs =
        typeof rawArgs.timeoutMs === "number" && Number.isFinite(rawArgs.timeoutMs)
          ? Math.max(10_000, Math.min(300_000, Math.round(rawArgs.timeoutMs)))
          : 120_000;
      const res = await generateParametricKitbash({
        recipe,
        seed,
        ...(palette ? { palette } : {}),
        outputPath: safeOut,
        workspaceDir: ctx.workspaceDir,
        timeoutMs,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      return { ok: true, text: JSON.stringify(res, null, 2), details: res as unknown as Record<string, unknown> };
    }

    if (canonicalOperationId === "asset.blend_to_glb") {
      const inputPath = String(rawArgs.inputPath ?? "").trim();
      const outputPath = String(rawArgs.outputPath ?? "").trim();
      if (!inputPath || !outputPath) throw new Error("inputPath and outputPath are required");
      const timeoutMs =
        typeof rawArgs.timeoutMs === "number" && Number.isFinite(rawArgs.timeoutMs)
          ? Math.max(5_000, Math.min(300_000, Math.round(rawArgs.timeoutMs)))
          : 120_000;
      const res = await convertBlendToGlb({
        workspaceDir: ctx.workspaceDir,
        inputRelPath: inputPath,
        outputRelPath: outputPath,
        timeoutMs,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      return { ok: true, text: JSON.stringify(res, null, 2), details: res as unknown as Record<string, unknown> };
    }

    if (canonicalOperationId === "asset.process_3d_actor") {
      const inputPath = String(rawArgs.inputPath ?? "").trim();
      if (!inputPath) throw new Error("inputPath is required");
      const outputPath = typeof rawArgs.outputPath === "string" && rawArgs.outputPath.trim() ? rawArgs.outputPath.trim() : undefined;
      const actorId = typeof rawArgs.actorId === "string" && rawArgs.actorId.trim() ? rawArgs.actorId.trim() : undefined;
      const role =
        rawArgs.role === "humanoid_actor" || rawArgs.role === "creature_actor" ||
        rawArgs.role === "vehicle_prop" || rawArgs.role === "environment_prop"
          ? rawArgs.role
          : "humanoid_actor";
      const stylePreset = rawArgs.stylePreset === "cel-stylized" || rawArgs.stylePreset === "pbr" ? rawArgs.stylePreset : undefined;
      const styleMode =
        rawArgs.styleMode === "stylized-cel" || rawArgs.styleMode === "unbound-neon" || rawArgs.styleMode === "pbr"
          ? rawArgs.styleMode
          : undefined;
      const bakeSmoothNormals = typeof rawArgs.bakeSmoothNormals === "boolean" ? rawArgs.bakeSmoothNormals : undefined;
      const targetHeightMeters =
        typeof rawArgs.targetHeightMeters === "number" && Number.isFinite(rawArgs.targetHeightMeters) && rawArgs.targetHeightMeters > 0.05
          ? rawArgs.targetHeightMeters
          : undefined;
      const budgetTier = ACTOR_BUDGET_TIERS.find(tier => tier === rawArgs.budgetTier);
      if (rawArgs.budgetTier !== undefined && budgetTier === undefined) {
        throw new Error(`budgetTier must be one of ${ACTOR_BUDGET_TIERS.join(", ")}`);
      }
      const assetTier = rawArgs.assetTier === "standard" || rawArgs.assetTier === "hero" ? rawArgs.assetTier : undefined;
      if (rawArgs.assetTier !== undefined && assetTier === undefined) {
        throw new Error("assetTier must be standard or hero");
      }
      const textureEncoding = rawArgs.textureEncoding;
      if (textureEncoding !== undefined && textureEncoding !== "webp" && textureEncoding !== "preserve") {
        throw new Error("textureEncoding must be webp or preserve");
      }
      const preserveOriginalGeometry = rawArgs.preserveOriginalGeometry;
      if (preserveOriginalGeometry !== undefined && typeof preserveOriginalGeometry !== "boolean") {
        throw new Error("preserveOriginalGeometry must be a boolean");
      }
      const draco = rawArgs.draco;
      if (draco !== undefined && typeof draco !== "boolean") {
        throw new Error("draco must be a boolean");
      }
      const detachWheels = rawArgs.detachWheels;
      if (detachWheels !== undefined && typeof detachWheels !== "boolean") {
        throw new Error("detachWheels must be a boolean");
      }
      const useBlender = rawArgs.useBlender;
      if (useBlender !== undefined && typeof useBlender !== "boolean") {
        throw new Error("useBlender must be a boolean");
      }
      const preferWasm = rawArgs.preferWasm;
      if (preferWasm !== undefined && typeof preferWasm !== "boolean") {
        throw new Error("preferWasm must be a boolean");
      }
      const centerOnOrigin = rawArgs.centerOnOrigin;
      if (centerOnOrigin !== undefined && typeof centerOnOrigin !== "boolean") {
        throw new Error("centerOnOrigin must be a boolean");
      }
      const maxTriangles = rawArgs.maxTriangles ?? rawArgs.maxGameTriangles;
      const facingYawDeg =
        typeof rawArgs.facingYawDeg === "number" && Number.isFinite(rawArgs.facingYawDeg)
          ? rawArgs.facingYawDeg
          : undefined;
      const posePreset =
        rawArgs.posePreset === "a-pose" || rawArgs.posePreset === "t-pose"
          ? rawArgs.posePreset
          : undefined;
      const landmarkOverrides =
        rawArgs.landmarkOverrides && typeof rawArgs.landmarkOverrides === "object" && !Array.isArray(rawArgs.landmarkOverrides)
          ? (rawArgs.landmarkOverrides as LandmarkOverrides)
          : undefined;
      const res = await processActorGlbInWorkspace({
        workspaceDir: ctx.workspaceDir,
        inputRelPath: inputPath,
        ...(outputPath ? { outputRelPath: outputPath } : {}),
        ...(actorId ? { actorId } : {}),
        role,
        ...(budgetTier ? { budgetTier } : {}),
        ...(assetTier ? { assetTier } : {}),
        ...(stylePreset ? { stylePreset } : {}),
        ...(styleMode ? { styleMode } : {}),
        ...(bakeSmoothNormals !== undefined ? { bakeSmoothNormals } : {}),
        ...(targetHeightMeters !== undefined ? { targetHeightMeters } : {}),
        ...(typeof maxTriangles === "number" ? { maxTriangles } : {}),
        ...(rawArgs.maxTextureDimension !== undefined ? { maxTextureDimension: typeof rawArgs.maxTextureDimension === "number" ? rawArgs.maxTextureDimension : NaN } : {}),
        ...(textureEncoding ? { textureEncoding } : {}),
        ...(preserveOriginalGeometry !== undefined ? { preserveOriginalGeometry } : {}),
        ...(draco !== undefined ? { draco } : {}),
        ...(detachWheels !== undefined ? { detachWheels } : {}),
        ...(useBlender !== undefined ? { useBlender } : {}),
        ...(preferWasm !== undefined ? { preferWasm } : {}),
        ...(centerOnOrigin !== undefined ? { centerOnOrigin } : {}),
        ...(facingYawDeg !== undefined ? { facingYawDeg } : {}),
        ...(posePreset ? { posePreset } : {}),
        ...(landmarkOverrides ? { landmarkOverrides } : {}),
        autoRig: rawArgs.autoRig === true,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      return { ok: true, text: JSON.stringify(res, null, 2), details: res as unknown as Record<string, unknown> };
    }

    if (canonicalOperationId === "godot.status") {
      if (!ctx.callbacks?.godot) throw new Error("godot_status is only available on godot-4 projects");
      const status = await ctx.callbacks.godot.probeStatus();
      return { ok: true, text: JSON.stringify(status, null, 2) };
    }

    if (canonicalOperationId === "godot.run_headless") {
      if (!ctx.callbacks?.godot) throw new Error("godot_run_headless is only available on godot-4 projects");
      const quitAfterFrames =
        typeof rawArgs.quitAfterFrames === "number" && Number.isFinite(rawArgs.quitAfterFrames)
          ? Math.max(1, Math.min(180, Math.round(rawArgs.quitAfterFrames)))
          : 60;
      const timeoutMs =
        typeof rawArgs.timeoutMs === "number" && Number.isFinite(rawArgs.timeoutMs)
          ? Math.max(1_000, Math.min(45_000, Math.round(rawArgs.timeoutMs)))
          : 20_000;
      const res = await ctx.callbacks.godot.runHeadless({ quitAfterFrames, timeoutMs });
      return { ok: true, text: JSON.stringify(res, null, 2) };
    }

    if (canonicalOperationId === "godot.export_web") {
      if (!ctx.callbacks?.godot?.exportWeb) throw new Error("godot_export_web is not available");
      const timeoutMs =
        typeof rawArgs.timeoutMs === "number" && Number.isFinite(rawArgs.timeoutMs)
          ? Math.max(10_000, Math.min(240_000, Math.round(rawArgs.timeoutMs)))
          : 120_000;
      const res = await ctx.callbacks.godot.exportWeb({ timeoutMs });
      return { ok: true, text: JSON.stringify(res, null, 2) };
    }

    if (canonicalOperationId === "plan.ask_questionnaire") {
      if (ctx.mode !== "plan") {
        throw new Error("pressmake_ask_questionnaire is only available in Plan Mode");
      }
      const parsed = TurnQuestionnaireSchema.parse({
        questionnaireId: `q-${randomUUID().slice(0, 8)}`,
        ...(typeof rawArgs.title === "string" && rawArgs.title.trim() ? { title: rawArgs.title.trim() } : {}),
        questions: rawArgs.questions,
        ...(ctx.baseSourceRev ? { baseSourceRev: ctx.baseSourceRev } : {}),
        createdAt: new Date().toISOString(),
      });
      ctx.callbacks?.onQuestionnaire?.(parsed);
      return {
        ok: true,
        text: `Questionnaire ${parsed.questionnaireId} queued for creator (${parsed.questions.length} question(s)). Stop and wait for creator answers.`,
        details: { questionnaireId: parsed.questionnaireId },
      };
    }

    if (canonicalOperationId === "plan.submit_plan") {
      if (ctx.mode !== "plan") {
        throw new Error("pressmake_submit_plan is only available in Plan Mode");
      }
      const directorSpec = normalizeDirectorSpecInput(rawArgs.directorSpec);
      const parsed = ExecutionPlanProposalSchema.parse({
        planId: `plan-${randomUUID().slice(0, 8)}`,
        title: String(rawArgs.title ?? "实施计划").trim(),
        summary: String(rawArgs.summary ?? "").trim(),
        ...(directorSpec ? { directorSpec } : {}),
        steps: rawArgs.steps,
        prompt: ctx.userPrompt ?? "",
        baseSourceRev: ctx.baseSourceRev ?? "uninitialized",
        baseRevision: ctx.baseRevision ?? 0,
        createdAt: new Date().toISOString(),
      });
      ctx.callbacks?.onPlanProposed?.(parsed);
      return {
        ok: true,
        text: `Plan ${parsed.planId} submitted for creator approval (${parsed.steps.length} step(s)${parsed.directorSpec ? ", with Director Spec" : ""}, bound to sourceRev=${parsed.baseSourceRev.slice(0, 12)}).`,
        details: {
          planId: parsed.planId,
          ...(parsed.directorSpec ? { directorSpec: parsed.directorSpec } : {}),
        },
      };
    }

    return { ok: false, text: `Error: Unsupported operation: ${canonicalOperationId}` };
  } catch (err) {
    return { ok: false, text: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Wraps the unified host tools into Pi SDK `ToolDefinition[]` so BYOK/Pi receives the EXACT same
 * multimodal playtest, media/audio, library, Godot, and Plan Mode capabilities as Codex CLI!
 */
export function createUnifiedPiHostTools(ctx: UnifiedHostToolContext): ToolDefinition<any, any, any>[] {
  const requestedSurface = ctx.toolSurface ?? ctx.callbacks?.toolSurface;
  const surface = resolveToolSurface(requestedSurface, { defaultSurface: "legacy" });
  const specs = buildCodexDynamicToolSpecs({ ...ctx, toolSurface: surface });
  // In legacy surface, skip `pressmake_get_stage_context` and `pressmake_update_tuning_config` since Stage 1 Pi tools already expose `get_stage_context` / `update_tuning_config`.
  // In unified surface, keep the full high-cohesion intent catalog so Pi receives identical tool schemas.
  const piSpecs = surface === "unified"
    ? specs
    : specs.filter(
        (s) => s.name !== "pressmake_get_stage_context" && s.name !== "pressmake_update_tuning_config",
      );
  return piSpecs.map((spec) =>
    defineTool({
      name: spec.name,
      label: spec.name,
      description: spec.description,
      promptSnippet: spec.description,
      parameters: Type.Unsafe(spec.inputSchema),
      async execute(_id, params, signal) {
        const executionContext = signal
          ? { ...ctx, signal: ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal }
          : ctx;
        const res = await executeUnifiedHostTool(executionContext, spec.name, asRecord(params) ?? {});
        const content: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: "image/png" | "image/jpeg" | "image/webp" }
        > = [{ type: "text", text: res.text }];
        for (const img of res.images ?? []) {
          const parsed = parseImageDataUrl(img.dataUrl);
          if (parsed) {
            content.push({ type: "image", data: parsed.base64, mimeType: parsed.mediaType });
          }
        }
        for (const notice of res.notices ?? []) {
          content.push({ type: "text", text: notice });
        }
        return {
          content,
          details: { ok: res.ok, ...(res.details ?? {}) },
        };
      },
    }),
  );
}
