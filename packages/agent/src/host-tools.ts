import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  KITBASH_RECIPES,
  assessGlbRuntimeIntake,
  decodeImageRgba,
  encodePngRgba,
  MAX_MEDIA_FILE_BYTES,
  MAX_MODEL3D_FILE_BYTES,
  findModel3dSlotsAtPath,
  generateParametricKitbash,
  generateProceduralGlbBuffer,
  inspectGlbInWorkspace,
  inspectGlbBuffer,
  loadOfflineArtKitManifest,
  materializeArtKitFiles,
  processActorGlbInWorkspace,
  proceduralGlbProvenance,
  reconcileWrittenImages,
  removeBackgroundRgba,
  WorkspaceFileHashConflictError,
  type KitbashRecipe,
  type RestrictedWorkspaceOps,
} from "@pressmake/core";
import {
  ACTOR_BUDGET_TIERS,
  AssetsManifestSchema,
  DesignConstraintsSchema,
  ExecutionPlanProposalSchema,
  GameConfigSchema,
  GLB_RUNTIME_PROFILES,
  type GlbRuntimeProfile,
  MAX_PIXEL_ART_TARGET_DIMENSION,
  MediaOperationIdSchema,
  MediaOperationKindSchema,
  PROP_3D_PRESETS,
  SimulationScenarioSchema,
  SimulationStrategySchema,
  TurnQuestionnaireSchema,
  TtsSpeakerSpecSchema,
  assertSafeRelativePosixPath,
  assertTrackedSourcePath,
  buildSlotImagePrompt,
  enrichImagePrompt,
  inferSlotAspectRatio,
  isVoxaGenerationFeatureDisabled,
  type ArtDirection,
  type AudioAssetGenerationOutcome,
  type BriefFidelityPolicy,
  type ImageAssetGenerationOutcome,
  type MediaAssetOperationResult,
  type MediaJobCollectionOptions,
  type MediaOperationKind,
  type ExecutionPlanProposal,
  type Model3dGenerationOutcome,
  type MultiSeedSimulationReport,
  type SimulationScenario,
  type SpeechAssetGenerationOutcome,
  type Prop3DPresetId,
  type TtsGenerationResult,
  type TtsSpeakerSpec,
  type TurnQuestionnaire,
  type WorldThemeId,
} from "@pressmake/protocol";
import { computeCanonicalFingerprint, sha256Hex } from "@pressmake/protocol/node";
import { convertBlendToGlb, discoverBlenderCli } from "./blender-tools.js";
import { sniffImageMediaType } from "./codex/images.js";
import type { MediaJobReadyNotice } from "./media-background-jobs.js";
import { redactMediaProviderText } from "./media-network.js";
import { snapVoxaExportPolycount } from "./voxa-mcp.js";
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
} from "./operation-registry.js";
import {
  UNIFIED_READ_ONLY_TOOLS,
  UNIFIED_TOOL_NAMES,
  UNIFIED_WRITE_ONLY_TOOLS,
  buildUnifiedHostTools,
  isUnifiedToolName,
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
  texture?: boolean;
  pbr?: boolean;
  rig?: boolean;
  collectionOptions?: MediaJobCollectionOptions;
  signal?: AbortSignal;
  waitBudgetMs?: number;
}

export interface UnifiedHostToolCallbacks {
  toolSurface?: HostToolSurface;
  godot?: GodotControlledToolsCallbacks & {
    exportWeb?: (opts?: { timeoutMs?: number }) => Promise<unknown>;
  };
  playtestCandidate?: (opts?: {
    candidateWorkspaceDir?: string;
    signal?: AbortSignal;
    seed?: number;
    sceneId?: string;
    viewports?: Array<"desktop" | "mobile">;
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

const mediaOperationProperty = {
  type: "string",
  description: "Stable operation ID from a previous response. Reuse it for the same request after a verified rejection.",
};

const mediaWaitSecondsProperty = {
  type: "number",
  minimum: 0,
  maximum: MAX_AGENT_MEDIA_WAIT_SECONDS,
  description:
    `Optional wait window in seconds (0..${MAX_AGENT_MEDIA_WAIT_SECONDS}). ` +
    "0 returns immediately after local queue acceptance or performs an instant non-blocking check on resume_media. " +
    "Defaults: 0s for generate_3d_model, 5s for music, 15s for image/sfx/speech, and 0s for resume_media.",
};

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
): Promise<string | null> {
  try {
    const existing = await ctx.ops.readBytes(outputPath, {
      maxFileBytes: MAX_MODEL3D_FILE_BYTES,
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
  const outputPath = assertTrackedSourcePath(assertSafeRelativePosixPath(String(value ?? "").trim()));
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
  if (!/\.(?:mp3|wav)$/i.test(outputPath)) {
    throw new Error("outputPath must end with .wav or .mp3");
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

function formatMediaReadyNoticeText(
  notices: readonly MediaJobReadyNotice[],
  toolSurface: HostToolSurface | undefined,
): string {
  const lines = ["[Background media update]"];
  for (const item of notices) {
    const target = item.outputPath ? JSON.stringify(item.outputPath) : `operationId=${JSON.stringify(item.operationId)}`;
    if (item.outcome === "completed") {
      const output = item.outputPath ? JSON.stringify(item.outputPath) : "<new workspace path matching the media format>";
      const collectCall =
        toolSurface === "legacy"
          ? `pressmake_resume_media_operation(kind: "${item.kind}", operationId: "${item.operationId}", outputPath: ${output}, waitSeconds: 0)`
          : `pressmake_asset(action: "resume_media", kind: "${item.kind}", operationId: "${item.operationId}", outputPath: ${output}, waitSeconds: 0)`;
      lines.push(
        `- READY ${item.kind} ${target} (${item.provider}/${item.model}). Collect immediately with ${collectCall}.`,
      );
    } else {
      lines.push(
        `- ${item.outcome.toUpperCase()} ${item.kind} ${target} (operationId: "${item.operationId}"): ${item.errorMessage ?? "Check with resume_media."}`,
      );
    }
  }
  return lines.join("\n");
}

const assetProfileProperty = {
  type: "string", enum: [...GLB_RUNTIME_PROFILES],
  description: "Choose the intended runtime capability: static visual, skinned humanoid, or vehicle with four independent wheels.",
};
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
  const usage: "realtime" | "source" = args.assetUsage === "source" ? "source" : "realtime";
  if (usage === "source" && !outputPath.startsWith("art-source/")) {
    throw new Error("Offline GLB source outputs must be in art-source/, outside the packaged assets/ tree");
  }
  return { usage, profile: modelAssetProfile(args.assetProfile), ...(typeof n === "number" ? { maxTriangles: n } : {}) };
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
    };
    imageOptions?: {
      transparentBackground?: boolean;
      appliedArtDirection?: boolean;
    };
  },
): Promise<UnifiedHostToolResult> {
  let kind: MediaOperationKind | undefined;
  try {
    const result = await run();
    kind = result.kind;
    const getCollectionOptions = ctx.callbacks?.getMediaCollectionOptions;
    const persistedOpts = !opts?.isResume && getCollectionOptions && result.result.outcome === "completed"
      ? getCollectionOptions(kind, operationId)
      : result.collectionOptions;
    const intakeInput = opts?.modelIntake;
    const maxTriangles = opts?.isResume && intakeInput?.explicitMaxTriangles
      ? intakeInput.maxTriangles : persistedOpts?.maxGameTriangles ?? intakeInput?.maxTriangles;
    const requestedPolycount = persistedOpts?.requestedPolycount ?? intakeInput?.requestedPolycount;
    const modelIntake =
      result.kind === "model3d"
        ? {
            usage:
              opts?.isResume && intakeInput?.explicitUsage
                ? intakeInput.usage
                : (persistedOpts?.assetUsage ?? intakeInput?.usage ?? "realtime"),
            profile:
              opts?.isResume && intakeInput?.explicitProfile
                ? intakeInput.profile
                : (persistedOpts?.assetProfile ?? intakeInput?.profile ?? "static"),
            maxTriangles,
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
        ...(message ? { errorMessage: redactMediaProviderText(message) } : {}),
      };
      return { ok: false, text: JSON.stringify(summary, null, 2), details: summary };
    }

    const expectedBaseHash = persistedOpts?.outputPath?.toLowerCase() === outputPath.toLowerCase()
      ? persistedOpts.expectedOutputBaseHash ?? null
      : null;
    const writeMediaBytes = (bytes: Buffer, maxFileBytes = MAX_MEDIA_FILE_BYTES) =>
      ctx.ops.writeBytes(outputPath, bytes, {
        maxFileBytes,
        expectedBaseHash,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });

    if (result.kind === "image") {
      const generated = result.result;
      const rawBytes = Buffer.from(generated.bytesBase64, "base64");
      if (!rawBytes.byteLength) throw new Error("Image generator returned empty bytes");
      const extension = generated.mediaType === "image/jpeg" ? /\.jpe?g$/i
        : generated.mediaType === "image/webp" ? /\.webp$/i : /\.png$/i;
      if (!extension.test(outputPath)) {
        throw new Error(`Image provider returned ${generated.mediaType}; collect with a matching outputPath via resume_media`);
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
        // Process alpha removal in memory before publishing so raw un-removed bytes never land in workspace.
        // Fall back to raw provider PNG if an exotic PNG color encoding cannot be decoded locally.
        try {
          const decoded = decodeImageRgba(rawBytes);
          finalBuf = Buffer.from(encodePngRgba(removeBackgroundRgba(decoded, {})));
          backgroundRemoved = true;
        } catch {
          finalBuf = rawBytes;
          backgroundRemoved = false;
        }
      }
      await writeMediaBytes(finalBuf);
      await reconcileWrittenImages(ctx.ops, [outputPath], ctx.signal).catch(() => {});
      const rawDataUrl = `data:${generated.mediaType};base64,${finalBuf.toString("base64")}`;
      const compactUrl = downscalePngDataUrlForAi(rawDataUrl, 512);
      const parsedPreview = parseImageDataUrl(compactUrl);
      const summary = {
        operationId,
        outputPath,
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

    if (result.kind === "speech") {
      const generated = result.result;
      const mediaType = generated.mediaType;
      if (mediaType === "audio/wav" && !/\.wav$/i.test(outputPath)) {
        throw new Error(
          `Speech provider returned audio/wav, so outputPath must end with .wav (got "${outputPath}"); use a matching outputPath with pressmake_resume_media_operation`,
        );
      }
      if (mediaType === "audio/mpeg" && !/\.mp3$/i.test(outputPath)) {
        throw new Error(
          `Speech provider returned audio/mpeg, so outputPath must end with .mp3 (got "${outputPath}"); use a matching outputPath with pressmake_resume_media_operation`,
        );
      }
      const audioBytes = Buffer.from(generated.bytesBase64, "base64");
      if (!audioBytes.byteLength) throw new Error("TTS generator returned empty audio bytes");
      await writeMediaBytes(audioBytes);
      const summary = {
        operationId,
        outputPath,
        kind: "speech" as const,
        outcome: "completed" as const,
        mediaType,
        provider: redactMediaProviderText(generated.provider),
        durationSec: generated.durationSec,
        sampleRate: generated.sampleRate,
        voice: redactMediaProviderText(generated.voice),
        model: redactMediaProviderText(generated.model),
        bytes: audioBytes.byteLength,
        sha256: sha256Hex(audioBytes),
        ...(generated.providerJobId ? { providerJobId: redactMediaProviderText(generated.providerJobId) } : {}),
      };
      return { ok: true, text: JSON.stringify(summary, null, 2), details: summary };
    }

    if (result.kind === "sfx" || result.kind === "music") {
      const generated = result.result;
      const mediaType = generated.mediaType;
      if (mediaType === "audio/wav" && !/\.wav$/i.test(outputPath)) {
        throw new Error(
          `Provider returned audio/wav, so outputPath must end with .wav (got "${outputPath}"); use a matching outputPath with pressmake_resume_media_operation`,
        );
      }
      if (mediaType === "audio/mpeg" && !/\.mp3$/i.test(outputPath)) {
        throw new Error(
          `Provider returned audio/mpeg, so outputPath must end with .mp3 (got "${outputPath}"); use a matching outputPath with pressmake_resume_media_operation`,
        );
      }
      const bytes = Buffer.from(generated.bytesBase64, "base64");
      if (!bytes.byteLength) throw new Error("Media generator returned empty bytes");
      await writeMediaBytes(bytes);
      const summary = {
        operationId,
        outputPath,
        kind: result.kind,
        outcome: "completed" as const,
        mediaType,
        bytes: bytes.byteLength,
        sha256: sha256Hex(bytes),
        provider: redactMediaProviderText(generated.provider),
        model: redactMediaProviderText(generated.model),
        durationSec: generated.durationSec,
        sampleRate: generated.sampleRate,
      };
      return { ok: true, text: JSON.stringify(summary, null, 2), details: summary };
    }

    if (result.kind !== "model3d") {
      throw new Error(`Unsupported media operation kind: ${String((result as { kind?: unknown }).kind)}`);
    }
    if (modelIntake?.usage === "source" && !outputPath.startsWith("art-source/")) {
      throw new Error("Offline GLB source outputs must be in art-source/, outside the packaged assets/ tree");
    }
    const generated = result.result;
    const mediaType = generated.mediaType;
    const bytes = Buffer.from(generated.bytes);
    if (!bytes.byteLength) throw new Error("Media generator returned empty bytes");
    const report = inspectGlbBuffer(bytes);
    if (!report.valid || !report.selfContained) {
      throw new Error("Generated model must be a valid, self-contained GLB");
    }
    const isVoxa = generated.provider.trim().toLowerCase() === "voxa3d";
    if (report.triangleCount < 1) throw new Error("Generated GLB has no drawable triangles");
    const runtimeTriangleLimit =
      modelIntake?.maxTriangles ??
      (isVoxa && modelIntake?.requestedPolycount
        ? Math.ceil(snapVoxaExportPolycount(modelIntake.requestedPolycount) * 1.2)
        : undefined);
    const readiness = assessGlbRuntimeIntake(bytes, {
      inspection: report,
      ...(modelIntake ? { profile: modelIntake.profile } : {}),
      ...(runtimeTriangleLimit === undefined ? {} : { maxTriangles: runtimeTriangleLimit }),
    });
    if (readiness.status === "source-only" && modelIntake?.usage === "realtime") {
      const budget = readiness.issues.includes("triangle-budget") || readiness.issues.includes("byte-budget");
      const summary = {
        operationId,
        outcome: budget ? "game_asset_budget_rejected" : "game_asset_role_rejected",
        provider: redactMediaProviderText(generated.provider),
        providerResultRetained: true,
        workspaceFileWritten: false,
        triangles: readiness.actual.triangles,
        maxTriangles: readiness.budget.triangles,
        bytes: bytes.byteLength,
        maxBytes: readiness.budget.bytes,
        readiness,
        nextStep:
          "Generation completed, but this GLB does not meet the requested runtime contract. Do not resubmit the paid generation. Recover the same operation with assetUsage=source under art-source/. Optimize excess geometry/bytes, rig the character, or use a separate articulated wheel donor as applicable. Reinspect before adopting; verify pose/visibility/animation and frame time in the real scene.",
      };
      return { ok: false, text: JSON.stringify(summary, null, 2), details: summary };
    }
    await writeMediaBytes(bytes, MAX_MODEL3D_FILE_BYTES);
    const summary = {
      operationId,
      outputPath,
      kind: result.kind,
      outcome: "completed" as const,
      mediaType,
      bytes: bytes.byteLength,
      provider: redactMediaProviderText(generated.provider),
      model: redactMediaProviderText(generated.model),
      ...(modelIntake ? { assetUsage: modelIntake.usage, runtimeVisualReviewRequired: true } : {}),
      readiness,
      ...(generated.providerJobId ? { providerJobId: redactMediaProviderText(generated.providerJobId) } : {}),
      sha256: sha256Hex(bytes),
      report: {
        ...report,
        ...(report.generator ? { generator: redactMediaProviderText(report.generator) } : {}),
      },
    };
    return { ok: true, text: JSON.stringify(summary, null, 2), details: summary };
  } catch (err) {
    if (err instanceof WorkspaceFileHashConflictError) {
      const conflict = {
        operationId,
        outputPath,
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
  if (ctx.mode === "text") {
    return [];
  }
  const requestedSurface = ctx.toolSurface ?? ctx.callbacks?.toolSurface;
  if (resolveToolSurface(requestedSurface, { defaultSurface: "legacy" }) === "unified") {
    return buildUnifiedHostTools(ctx);
  }
  const tools: CodexDynamicToolSpec[] = [
    {
      type: "function",
      name: "pressmake_get_stage_context",
      description:
        "Read src/config.json, src/assets.manifest.json, and design-constraints.json from the Press Make project.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      type: "function",
      name: "pressmake_library_search",
      description:
        "Search existing images, sprites, audio files, and 3D models in the workspace and local asset libraries.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Optional substring filter" },
          kind: { type: "string", enum: ["all", "image", "audio", "model3d"] },
        },
      },
    },
    {
      type: "function",
      name: "pressmake_check_pixel_art",
      description:
        "Read-only quality inspection on a workspace PNG pixel-art sprite: detects logical grid resolution, integer upscale factor, semi-transparent fringe pixels, palette count, isolated noise pixels, outline coverage, and feet baseline row.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative path to the PNG sprite" },
          expectedWidth: { type: "number", description: "Optional expected logical width in pixels" },
          expectedHeight: { type: "number", description: "Optional expected logical height in pixels" },
          maxColors: { type: "number", description: "Optional maximum allowed color count" },
          outlineHex: { type: "string", description: "Optional expected 6-digit hex outline color (e.g. #14141c)" },
          baselineRow: { type: "number", description: "Optional expected feet baseline row index" },
        },
        required: ["path"],
      },
    },
    {
      type: "function",
      name: "pressmake_inspect_glb",
      description:
        "Inspect a glTF 2.0 binary (.glb) 3D model inside the workspace: reports mesh/material/animation/triangle counts, bounding box size, and self-contained offline compliance.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative path to the .glb file" },
          assetProfile: assetProfileProperty,
          maxGameTriangles: { type: "integer", minimum: 100, maximum: 300000 },
        },
        required: ["path"],
      },
    },
    {
      type: "function",
      name: "pressmake_blender_status",
      description:
        "Check if local Blender 4.0+ CLI is installed and available for headless .blend -> .glb conversion.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      type: "function",
      name: "pressmake_list_art_kit",
      description:
        "List Press Make's bundled offline Art Kit (512x256 RGBE HDRIs, CC0 PBR textures, and sculpted fallback starter GLBs) with IDs, sizes, and material metadata. Zero network required.",
      inputSchema: { type: "object", properties: {} },
    },
  ];

  if (ctx.callbacks?.playtestCandidate) {
    tools.push({
      type: "function",
      name: "pressmake_playtest_candidate",
      description:
        "Build and run Press Make's authoritative Playtest gate on the current candidate game, returning exact promotion gate reasons, page/console errors, assertion results, and compact rendered screenshots. Omit `seed` to use the project's canonical defaultSeed so in-turn checks match final commit evidence. Use `viewports: [\"desktop\"]` during iterative debugging (faster, smaller screenshot context), and run a single full `[\"desktop\", \"mobile\"]` verification once changes are final — if files remain unchanged, the promotion gate reuses that verified evidence directly without re-running playtest. Set experienceProbe in design-constraints.json to check a specific interaction.",
      inputSchema: {
        type: "object",
        properties: {
          seed: { type: "number" },
          sceneId: { type: "string" },
          viewports: { type: "array", items: { type: "string", enum: ["desktop", "mobile"] } },
        },
      },
    });
  }

  if (ctx.callbacks?.playSession) {
    tools.push({
      type: "function",
      name: "pressmake_play_session",
      description:
        "Run a stateful multi-turn Chromium playtest session on the candidate workspace (`open` -> `act` -> `inspect` -> `capture` -> `close`). Play through later waves, level 2, upgrades, boss fights, and win/fail/restart screens, switch desktop/mobile viewports, burst-capture motion frames, and invoke optional window.__PRESSMAKE__.debug hooks.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          action: {
            type: "string",
            enum: ["open", "act", "inspect", "capture", "close"],
            description: "Session lifecycle action to execute.",
          },
          sessionId: {
            type: "string",
            description: "Session ID returned by `open` (required for `act`, `inspect`, `capture`; optional on `close`).",
          },
          viewport: {
            type: "string",
            enum: ["desktop", "mobile"],
            description: "Viewport preset for `open` (desktop 1280x720 or mobile 390x844 touch).",
          },
          seed: { type: "number", description: "Optional deterministic seed for `open`." },
          sceneId: { type: "string", description: "Optional scene ID for `open`." },
          actions: {
            type: "array",
            minItems: 1,
            maxItems: 25,
            description: "Sequential player actions for `act`.",
            items: {
              type: "object",
              properties: {
                type: { type: "string", enum: ["click", "key", "drag", "wait", "viewport", "debug"] },
                selector: { type: "string" },
                label: { type: "string" },
                x: { type: "number", minimum: 0, maximum: 1 },
                y: { type: "number", minimum: 0, maximum: 1 },
                button: { type: "string", enum: ["left", "right", "middle"] },
                doubleClick: { type: "boolean" },
                code: { type: "string", description: "KeyboardEvent.code e.g. ArrowRight, Space, KeyW" },
                holdMs: { type: "number", minimum: 0, maximum: 4000 },
                fromX: { type: "number", minimum: 0, maximum: 1 },
                fromY: { type: "number", minimum: 0, maximum: 1 },
                toX: { type: "number", minimum: 0, maximum: 1 },
                toY: { type: "number", minimum: 0, maximum: 1 },
                steps: { type: "integer", minimum: 1, maximum: 60 },
                ms: { type: "number", minimum: 0, maximum: 5000 },
                viewport: { type: "string", enum: ["desktop", "mobile"] },
                command: { type: "string", enum: ["reset", "setSeed", "step", "warp"] },
                seed: { type: "number" },
                ticks: { type: "integer", minimum: 1, maximum: 1000 },
                input: { type: "object", additionalProperties: true },
                target: { type: "string", description: "Optional target ID or scene for debug.warp" },
                level: { type: "string", description: "Optional level identifier for debug.warp" },
                phase: { type: "string", description: "Optional target phase for debug.warp" },
              },
              required: ["type"],
            },
          },
          burstCount: {
            type: "integer",
            minimum: 1,
            maximum: 4,
            description: "Number of frames to capture (1..4) in `capture`.",
          },
          intervalMs: {
            type: "integer",
            minimum: 100,
            maximum: 1500,
            description: "Interval in ms between burst frames (100..1500) in `capture`.",
          },
        },
        required: ["action"],
      },
    });
  }

  if (ctx.mode === "execute" && ctx.callbacks?.simulateGame) {
    tools.push({
      type: "function",
      name: "pressmake_simulate_game",
      description: "Build the current candidate in isolation and compare idle and active gameplay across seeds. Returns observed scenarios, input divergence, and score summaries.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          seeds: {
            type: "array",
            minItems: 1,
            maxItems: 10,
            uniqueItems: true,
            items: { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
          },
          sceneId: { type: "string", minLength: 1, maxLength: 128 },
          durationMsPerSeed: { type: "integer", minimum: 200, maximum: 15_000 },
          strategies: { type: "array", minItems: 1, maxItems: 3, uniqueItems: true,
            items: { type: "string", enum: [...SimulationStrategySchema.options] } },
        },
      },
    });
  }

  if (ctx.callbacks?.godot) {
    tools.push(
      {
        type: "function",
        name: "godot_status",
        description: "Inspect installed Godot 4.3+ executable, version, diagnostics, and Web export template readiness.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        type: "function",
        name: "godot_run_headless",
        description:
          "Run the candidate Godot 4 project headless (--headless --quit-after N) to catch GDScript parse/runtime errors.",
        inputSchema: {
          type: "object",
          properties: {
            quitAfterFrames: { type: "number" },
            timeoutMs: { type: "number" },
          },
        },
      },
    );
  }

  if (ctx.mode === "plan") {
    tools.push(
      {
        type: "function",
        name: "pressmake_ask_questionnaire",
        description:
          "Ask the creator 1-3 crisp multiple-choice questions to resolve major gameplay or art direction choices before finalizing a plan.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            questions: {
              type: "array",
              minItems: 1,
              maxItems: 3,
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  question: { type: "string" },
                  options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 6 },
                  multiSelect: { type: "boolean" },
                },
                required: ["id", "question", "options"],
              },
            },
          },
          required: ["questions"],
        },
      },
      {
        type: "function",
        name: "pressmake_submit_plan",
        description:
          "Submit a structured, step-by-step execution plan bound to the current project revision for creator approval before any files are modified. Whenever planning a new game or major visual/gameplay redesign, populate directorSpec thoroughly (opening shot, palette & lighting, landmarks & ambient life, distinct silhouettes & hero back details, feel/physics & secondary motion, module contract, and game-specific verification checklist) with no artificial length cap.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            summary: { type: "string" },
            directorSpec: {
              type: "object",
              description:
                "Game Director Production Specification. Populate thoroughly whenever planning a new game or major visual/gameplay redesign (no artificial character cap).",
              properties: {
                openingShot: {
                  type: "string",
                  description:
                    "Exact first-2-seconds camera framing: foreground hero, moving mid-ground landmark, far horizon silhouette, live attract-mode title framing, and 9:16 mobile portrait legibility.",
                },
                paletteAndLighting: {
                  type: "string",
                  description:
                    "Concrete sky/key-light/shadow color triad, surface palette, dynamic lighting, and shading/post-pass recipe.",
                },
                landmarksAndLife: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "Iconic landmarks and continuous ambient motion (trains, crowds, flags, birds, windmills, waterfalls, beacons).",
                },
                distinctSilhouettes: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "Distinct silhouettes for player hero and rivals/enemies, prioritizing 3rd-person back/shoulder/tail/scarf detail where the camera looks.",
                },
                feelAndSecondaryMotion: {
                  type: "string",
                  description:
                    "Concrete physics numbers, unified surface/physics/VFX/audio coupling table, and secondary inertia motion (body roll, scarf/cloak lag, FOV kick, recoil, comic pop-ups).",
                },
                moduleContract: {
                  type: "string",
                  description:
                    "Coordinate conventions, shared parameter/state tables, and single-source event bus contract.",
                },
                verificationChecklist: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "5-8 game-specific failure-mode QA checks to verify on desktop and mobile frames during candidate playtest.",
                },
              },
            },
            steps: {
              type: "array",
              minItems: 1,
              maxItems: 16,
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  title: { type: "string" },
                  detail: { type: "string" },
                },
                required: ["id", "title", "detail"],
              },
            },
          },
          required: ["title", "summary", "steps"],
        },
      },
    );
    return tools.filter((tool) => READ_ONLY_TOOLS.has(tool.name));
  }

  // Execute-mode write & media tools
  tools.push(
    {
      type: "function",
      name: "pressmake_update_tuning_config",
      description:
        "Atomically update numeric/boolean values in src/config.json with range & step validation.",
      inputSchema: {
        type: "object",
        properties: {
          patch: { type: "object", additionalProperties: true },
        },
        required: ["patch"],
      },
    },
    {
      type: "function",
      name: "pressmake_image_process",
      description:
        "Process candidate PNG sprites/textures: bg_remove (alpha matting; despill=true removes white/green fringes, removeInteriorHoles=true clears enclosed gaps such as between legs), trim, crop, resize, grid_split (slice sprite sheet into frames), fix_pixel_art (auto-detect/snap uneven AI pixel grids, binarize alpha, merge near-color diffusion noise), normalize_frames (re-register every cols x rows sprite-sheet cell on one equal-size frame pinned to a bottom-center/center anchor; reports maxAnchorDriftBeforePx/AfterPx), make_tileable (cross-fade wrap seams, default blendFraction 0.15; reports seamErrorBefore/After), or derive_pbr (wrap-around Sobel normal map + roughness map from an albedo; writes normalOutputPath and roughnessOutputPath).",
      inputSchema: {
        type: "object",
        properties: {
          op: {
            type: "string",
            enum: [
              "bg_remove", "trim", "crop", "resize", "grid_split", "fix_pixel_art",
              "normalize_frames", "make_tileable", "derive_pbr",
            ],
          },
          inputPath: { type: "string" },
          outputPath: { type: "string" },
          outputDir: { type: "string" },
          prefix: { type: "string" },
          tolerance: { type: "number" },
          keyColorHex: { type: "string" },
          feather: { type: "number" },
          padding: { type: "number" },
          x: { type: "number" },
          y: { type: "number" },
          width: { type: "number" },
          height: { type: "number" },
          interpolation: { type: "string", enum: ["nearest", "bilinear"] },
          cols: { type: "number" },
          rows: { type: "number" },
          skipEmpty: { type: "boolean" },
          emitAtlasJson: { type: "boolean", description: "When op=grid_split, emit a Phaser/Pixi JSON hash atlas alongside frames" },
          atlasPath: { type: "string", description: "Optional workspace-relative path for the emitted sprite-sheet JSON atlas" },
          targetWidth: { type: "integer", minimum: 1, maximum: MAX_PIXEL_ART_TARGET_DIMENSION },
          targetHeight: { type: "integer", minimum: 1, maximum: MAX_PIXEL_ART_TARGET_DIMENSION },
          mergeDistance: { type: "number" },
          preserveScale: { type: "boolean" },
          despill: { type: "boolean", description: "op=bg_remove: un-mix background-coloured fringe pixels on the subject rim (default false)" },
          removeInteriorHoles: { type: "boolean", description: "op=bg_remove: also clear background-coloured holes enclosed by the subject (default false)" },
          anchor: { type: "string", enum: ["bottom-center", "center"], description: "op=normalize_frames: shared frame anchor (default bottom-center)" },
          alphaThreshold: { type: "number", minimum: 0, maximum: 254, description: "op=normalize_frames: alpha <= threshold is ignored when measuring frame bounds (default 8)" },
          blendFraction: { type: "number", minimum: 0.02, maximum: 0.5, description: "op=make_tileable: seam cross-fade band as a fraction of each axis (default 0.15)" },
          normalOutputPath: { type: "string", description: "op=derive_pbr: normal map PNG path (default <input>_normal.png)" },
          roughnessOutputPath: { type: "string", description: "op=derive_pbr: roughness map PNG path (default <input>_roughness.png)" },
          normalStrength: { type: "number", minimum: 0, maximum: 32, description: "op=derive_pbr: normal slope gain (default 2)" },
          normalConvention: { type: "string", enum: ["opengl", "directx"], description: "op=derive_pbr: green channel convention (default opengl)" },
        },
        required: ["op", "inputPath"],
      },
    },
    {
      type: "function",
      name: "pressmake_library_use",
      description:
        "Copy an existing verified asset found via pressmake_library_search into a candidate workspace path (and update CREDITS.md when attribution metadata is present).",
      inputSchema: {
        type: "object",
        properties: {
          assetId: { type: "string" },
          targetPath: { type: "string" },
          writeCredits: { type: "boolean" },
        },
        required: ["assetId", "targetPath"],
      },
    },
    {
      type: "function",
      name: "pressmake_library_import",
      description:
        "Import a verified cross-project library asset (found via pressmake_library_search) into isolated candidate staging and record license/attribution in CREDITS.md.",
      inputSchema: {
        type: "object",
        properties: {
          assetId: { type: "string" },
          targetPath: { type: "string" },
          writeCredits: { type: "boolean" },
        },
        required: ["assetId", "targetPath"],
      },
    },
    {
      type: "function",
      name: "pressmake_generate_audio",
      description:
        "Synthesize a deterministic Web-ready 16-bit PCM WAV sound effect or looping BGM into the candidate workspace.",
      inputSchema: {
        type: "object",
        properties: {
          preset: {
            type: "string",
            enum: [...AUDIO_PRESETS],
          },
          outputPath: { type: "string" },
          durationSec: { type: "number" },
          frequencyHz: { type: "number" },
          volume: { type: "number" },
          seed: { type: "number" },
        },
        required: ["preset", "outputPath"],
      },
    },
    {
      type: "function",
      name: "pressmake_generate_3d_prop",
      description:
        "Generate a zero-cost, self-contained procedural low-poly glTF 2.0 binary (.glb) 3D prop (crate, crystal, tree, spaceship, tower, coin) directly into the candidate workspace.",
      inputSchema: {
        type: "object",
        properties: {
          preset: { type: "string", enum: [...PROP_3D_PRESETS] },
          outputPath: { type: "string", description: "Workspace-relative tracked .glb output path (e.g. assets/models/prop-crystal.glb)" },
          primaryHex: { type: "string", description: "Optional 6-digit hex primary albedo color (e.g. #38BDF8)" },
          accentHex: { type: "string", description: "Optional 6-digit hex accent/emissive color (e.g. #A855F7)" },
          scale: { type: "number", minimum: 0.2, maximum: 10 },
          seed: { type: "integer", minimum: 0, maximum: 1_000_000 },
        },
        required: ["preset", "outputPath"],
      },
    },
    {
      type: "function",
      name: "pressmake_blend_to_glb",
      description:
        "Safely convert a workspace .blend source file into a verified self-contained .glb via local Blender 4.0+ CLI (--background --factory-startup --disable-autoexec).",
      inputSchema: {
        type: "object",
        properties: {
          inputPath: { type: "string", description: "Workspace-relative .blend path" },
          outputPath: { type: "string", description: "Workspace-relative .glb output path" },
          timeoutMs: { type: "number" },
        },
        required: ["inputPath", "outputPath"],
      },
    },
    {
      type: "function",
      name: "pressmake_process_3d_actor",
      description:
        "Normalize and optimize a workspace 3D .glb asset (metric scale, grounded pivot, optional canonical 36-bone humanoid auto-rigging, Draco decode, role-based triangle/texture budgets, and purpose-aware EXT_texture_webp encoding via Blender 4.0+) and emit a verified .actor.json contract sidecar. Source masters under art-source/ are immutable and require a separate runtime outputPath under assets/.",
      inputSchema: {
        type: "object",
        properties: {
          inputPath: { type: "string", description: "Workspace-relative source .glb path (e.g. art-source/hero-raw.glb)" },
          outputPath: { type: "string", description: "Workspace-relative runtime .glb output path (required and must be outside art-source/ when inputPath is under art-source/)" },
          actorId: { type: "string", description: "Semantic actor identifier (e.g. 'dune-surfer')" },
          role: { type: "string", enum: ["humanoid_actor", "creature_actor", "vehicle_prop", "environment_prop"] },
          budgetTier: {
            type: "string",
            enum: [...ACTOR_BUDGET_TIERS],
            description: "Optional automatic runtime budget tier: hero (40k tris / 1024px), humanoid_actor (25k / 1024px), vehicle_prop (20k / 1024px), environment_prop (10k / 1024px). Applied automatically when deriving from art-source/.",
          },
          stylePreset: { type: "string", enum: ["pbr", "cel-stylized"] },
          styleMode: { type: "string", enum: ["stylized-cel", "unbound-neon", "pbr"], description: "Visual look mode: stylized-cel bakes glTF-local _SMOOTH_NORMAL outlines; unbound-neon preserves vehicle clearcoat/glass/emissive roles" },
          bakeSmoothNormals: { type: "boolean", description: "Bake position-averaged _SMOOTH_NORMAL vertex attribute for tear-free cel ink outlines" },
          targetHeightMeters: { type: "number", description: "Target metric height (default 1.75m for humanoid)" },
          maxTriangles: { type: "integer", minimum: 100, maximum: 300000, description: "Explicit hard triangle cap for static geometry; requires a separate outputPath and does not rig fused wheels." },
          maxTextureDimension: { type: "integer", minimum: 256, maximum: 4096, description: "Explicit maximum texture edge (px); renormalizes normal maps linearly and preserves the source file." },
          textureEncoding: {
            type: "string",
            enum: ["webp", "preserve"],
            description: "Runtime texture encoding: 'webp' tries Color/Emissive WebP q85 and lossless Normal/ORM via EXT_texture_webp, keeping the original encoding when WebP is larger or changes data channels. 'preserve' keeps the existing format.",
          },
          preserveOriginalGeometry: {
            type: "boolean",
            description: "Set true to skip automatic role-based triangle/texture reduction when explicitly keeping source detail.",
          },
          autoRig: { type: "boolean", description: "Synthesize canonical humanoid armature & skinning weights when Blender 4.0+ is available" },
        },
        required: ["inputPath"],
      },
    },
    {
      type: "function",
      name: "pressmake_materialize_art_kit",
      description:
        "Copy ONLY requested asset IDs from Press Make's verified offline Art Kit into assets/art-kit/ (HDRI environments, CC0 PBR textures, and background/fallback GLBs). When Voxa3D is available, generate original hero/landmark assets with Voxa3D first and use this tool for IBL, PBR maps, and scene dressing.",
      inputSchema: {
        type: "object",
        properties: {
          assetIds: {
            type: "array",
            minItems: 1,
            maxItems: 24,
            items: { type: "string" },
            description: "Exact asset IDs from pressmake_list_art_kit",
          },
          targetSubdir: {
            type: "string",
            description: "Optional workspace-relative target subdirectory (default 'assets/art-kit')",
          },
        },
        required: ["assetIds"],
      },
    },
    {
      type: "function",
      name: "pressmake_generate_kitbash",
      description:
        "Generate a custom-seeded multi-material Blender 4.0+ kitbash .glb (city-pack, coastal-pack, hero-coupe, landmark-arch) with baked _SMOOTH_NORMAL and grounded Y=0 / -Z forward pivot directly into the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          recipe: { type: "string", enum: [...KITBASH_RECIPES] },
          outputPath: { type: "string", description: "Workspace-relative tracked .glb output path (e.g. assets/models/city-kit.glb)" },
          seed: { type: "integer", minimum: 0, maximum: 1_000_000 },
          palette: { type: "string", description: "Optional palette preset name (e.g. golden-coast, midnight-neon)" },
          timeoutMs: { type: "number" },
        },
        required: ["recipe", "outputPath"],
      },
    },
  );

  if (ctx.callbacks?.generateImage) {
    tools.push({
      type: "function",
      name: "pressmake_generate_image",
      description:
        "Generate a 2D game sprite, icon, tile, or background via the configured image provider. The project's Art Style Bible applies by default. Set ignoreArtDirection=true to opt out. When transparentBackground=true on PNG output, applies alpha background removal.",
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Detailed visual description of the image to generate" },
          slotId: { type: "string", description: "Existing manifest slot. Its purpose and dimensions guide generation." },
          assetKind: { type: "string", enum: ["sprite", "spritesheet", "background", "poster"], description: "Image role for a new asset without a manifest slot." },
          outputPath: {
            type: "string",
            description: "Workspace-relative image path ending in .png, .jpg, .jpeg, or .webp",
          },
          operationId: mediaOperationProperty,
          waitSeconds: mediaWaitSecondsProperty,
          providerId: {
            type: "string",
            description: "Optional connected image provider ID override (defaults to creator's configured image provider)",
          },
          modelId: {
            type: "string",
            description: "Optional image model ID override for the selected provider",
          },
          aspectRatio: { type: "string", enum: ["1:1", "16:9", "9:16", "4:3", "3:4"] },
          transparentBackground: { type: "boolean" },
          ignoreArtDirection: { type: "boolean", description: "Skip the project Art Style Bible for this image" },
          referencePaths: {
            type: "array",
            maxItems: 6,
            items: { type: "string" },
            description: "Optional workspace-relative reference image paths (up to 6) for visual consistency",
          },
        },
        required: ["prompt", "outputPath"],
      },
    });
  }

  if (ctx.callbacks?.generateTts) {
    tools.push({
      type: "function",
      name: "pressmake_generate_tts",
      description:
        "Synthesize natural voiceover, character dialogue, or announcer lines as a Web-ready .wav or .mp3 audio file via the configured speech provider (args: text, outputPath, providerId?, modelId?, model?, voice?, stylePrompt?, speakers?).",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "Spoken script text to synthesize (1-4000 chars)" },
          outputPath: {
            type: "string",
            description: "Workspace-relative .wav or .mp3 output path (e.g. assets/audio/voice_intro.wav)",
          },
          operationId: mediaOperationProperty,
          waitSeconds: mediaWaitSecondsProperty,
          providerId: {
            type: "string",
            description: "Optional connected speech provider ID override (defaults to creator's configured speech provider)",
          },
          modelId: {
            type: "string",
            description: "Optional speech model ID override",
          },
          model: {
            type: "string",
            description: "Alias for modelId: optional speech model override",
          },
          voice: {
            type: "string",
            description: "Optional voice name supported by the active speech provider (e.g. coral/alloy/nova, Sadaltager/Leda, or a custom local voice ID)",
          },
          stylePrompt: { type: "string", description: "Optional performance direction or tone prompt" },
          speakers: {
            type: "array",
            maxItems: 4,
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                voice: { type: "string" },
              },
              required: ["label", "voice"],
            },
          },
        },
        required: ["text", "outputPath"],
      },
    });
  }

  if (ctx.callbacks?.generateSfx) {
    tools.push({
      type: "function",
      name: "pressmake_generate_sfx",
      description:
        "Generate a high-fidelity Web-ready game sound effect (.mp3 or .wav) via the configured SFX provider (e.g. ElevenLabs SFX v3 or procedural fallback).",
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Description of the sound effect to synthesize" },
          outputPath: { type: "string", description: "Workspace-relative .mp3 or .wav output path" },
          operationId: mediaOperationProperty,
          waitSeconds: mediaWaitSecondsProperty,
          providerId: { type: "string" },
          modelId: { type: "string" },
          durationSec: { type: "number", minimum: 0.5, maximum: 30 },
          promptInfluence: { type: "number", minimum: 0, maximum: 1 },
          loop: { type: "boolean" },
          preset: { type: "string", enum: [...AUDIO_PRESETS] },
        },
        required: ["prompt", "outputPath"],
      },
    });
  }

  if (ctx.callbacks?.generateMusic) {
    tools.push({
      type: "function",
      name: "pressmake_generate_music",
      description:
        "Generate a Web-ready background music track (.mp3 or .wav) via the configured Music provider (e.g. ElevenLabs Music or procedural fallback).",
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Mood, genre, and instrumentation of the music track" },
          outputPath: { type: "string", description: "Workspace-relative .mp3 or .wav output path" },
          operationId: mediaOperationProperty,
          waitSeconds: mediaWaitSecondsProperty,
          providerId: { type: "string" },
          modelId: { type: "string" },
          durationSec: { type: "number", minimum: 3, maximum: 180 },
          instrumental: { type: "boolean" },
          loop: { type: "boolean" },
        },
        required: ["prompt", "outputPath"],
      },
    });
  }

  if (ctx.callbacks?.generateModel3d) {
    tools.push({
      type: "function",
      name: "pressmake_generate_3d_model",
      description:
        "Generate a PBR glTF 2.0 binary (.glb) 3D model via the configured 3D provider with durable host-managed background execution. Defaults to waitSeconds=0 (queues durably and returns outcome='pending' immediately so you can code while it runs; collect via pressmake_resume_media_operation).",
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Detailed description of the 3D prop/character to generate" },
          outputPath: { type: "string", description: "Workspace-relative .glb output path (e.g. assets/models/hero.glb)" },
          operationId: mediaOperationProperty,
          waitSeconds: mediaWaitSecondsProperty,
          providerId: { type: "string" },
          modelId: { type: "string" },
          mode: { type: "string", enum: ["text-to-3d", "image-to-3d"] },
          referencePath: { type: "string", description: "Optional workspace-relative reference image path for image-to-3d" },
          targetPolycount: { type: "integer", minimum: 100, maximum: 300000 },
          assetProfile: assetProfileProperty,
          maxGameTriangles: { type: "integer", minimum: 100, maximum: 300000, description: "Maximum actual GLB triangles for a game-ready asset. Checked after download." },
          assetUsage: { type: "string", enum: ["realtime", "source"], description: "Default realtime checks the actual game asset. Source writes under art-source/ for offline cleanup, not into packaged assets." },
          texture: { type: "boolean" },
          pbr: { type: "boolean" },
          rig: { type: "boolean" },
        },
        required: ["prompt", "outputPath"],
      },
    });
  }

  if (ctx.callbacks?.resumeMediaOperation) {
    tools.push({
      type: "function",
      name: "pressmake_resume_media_operation",
      description:
        "Check status, wait (optional waitSeconds 0..90, default 0), or collect a background/recorded media operation (image, speech, sfx, music, model3d) by operation ID and write the verified bytes to the candidate workspace.",
      inputSchema: {
        type: "object",
        properties: {
          operationId: { type: "string" },
          kind: { type: "string", enum: MediaOperationKindSchema.options },
          waitSeconds: mediaWaitSecondsProperty,
          assetProfile: assetProfileProperty,
          assetUsage: { type: "string", enum: ["realtime", "source"], description: "For model3d only. Source recovers raw bytes for offline cleanup; do not attach them to a game." },
          maxGameTriangles: { type: "integer", minimum: 100, maximum: 300000, description: "For model3d only. Maximum actual drawable triangles." },
          outputPath: { type: "string", description: "Workspace-relative path matching the media format" },
        },
        required: ["operationId", "kind", "outputPath"],
      },
    });
  }

  if (ctx.callbacks?.godot?.exportWeb) {
    tools.push({
      type: "function",
      name: "godot_export_web",
      description: "Run an isolated Godot 4 single-threaded Web export verification check on the candidate project.",
      inputSchema: {
        type: "object",
        properties: {
          timeoutMs: { type: "number" },
        },
      },
    });
  }

  return tools;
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
  if (ctx.mode === "text") {
    return {
      ok: false,
      text: `Error: Tool "${requestedToolName}" is disabled in pure-text mode.`,
    };
  }

  if (ctx.mode === "plan" && UNIFIED_WRITE_ONLY_TOOLS.has(requestedToolName)) {
    return {
      ok: false,
      text: `Error: Tool "${requestedToolName}" is blocked in Plan Mode (read-only). Submit a plan via pressmake_plan (submit_plan) or pressmake_submit_plan for creator approval first.`,
    };
  }

  let toolName = requestedToolName;
  let rawArgs = requestedArgs;

  if (isUnifiedToolName(requestedToolName)) {
    if (requestedToolName === "pressmake_godot" && ctx.engineId !== undefined && ctx.engineId !== "godot-4") {
      return {
        ok: false,
        text: `Error: Tool "pressmake_godot" is only available on godot-4 projects (current engine: ${ctx.engineId}).`,
      };
    }
    try {
      const invocation = DEFAULT_OPERATION_REGISTRY.resolveUnifiedInvocation(requestedToolName, requestedArgs);
      if (invocation) {
        const perm = DEFAULT_OPERATION_REGISTRY.checkPermission(ctx, invocation);
        if (!perm.allowed) {
          return {
            ok: false,
            text: `Error: ${perm.reason}`,
          };
        }
        toolName = invocation.legacyToolName ?? requestedToolName;
        rawArgs = invocation.normalizedArgs;
      }
    } catch (err) {
      return { ok: false, text: `Error: ${err instanceof Error ? err.message : String(err)}` };
    }
  } else {
    const legacyInvocation = DEFAULT_OPERATION_REGISTRY.resolveAnyInvocation(requestedToolName, requestedArgs);
    if (legacyInvocation) {
      const perm = DEFAULT_OPERATION_REGISTRY.checkPermission(ctx, legacyInvocation);
      if (!perm.allowed) {
        return {
          ok: false,
          text: `Error: ${perm.reason}`,
        };
      }
      toolName = legacyInvocation.legacyToolName ?? requestedToolName;
      rawArgs = legacyInvocation.normalizedArgs;
    } else if (ctx.mode === "plan" && !READ_ONLY_TOOLS.has(toolName)) {
      return {
        ok: false,
        text: `Error: Tool "${toolName}" is blocked in Plan Mode (read-only). Submit a plan via pressmake_submit_plan for creator approval first.`,
      };
    }
  }

  const abortSignal = ctx.signal;
  try {
    abortSignal?.throwIfAborted();
    if (toolName === "pressmake_get_stage_context") {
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

    if (toolName === "pressmake_update_tuning_config") {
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

    if (toolName === "pressmake_playtest_candidate") {
      if (!ctx.callbacks?.playtestCandidate) {
        throw new Error("In-turn candidate playtest is not enabled for this session");
      }
      const viewports = Array.isArray(rawArgs.viewports)
        ? (rawArgs.viewports.filter((v) => v === "desktop" || v === "mobile") as Array<"desktop" | "mobile">)
        : undefined;
      const out = await ctx.callbacks.playtestCandidate({
        candidateWorkspaceDir: ctx.workspaceDir,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(typeof rawArgs.seed === "number" ? { seed: rawArgs.seed } : {}),
        ...(typeof rawArgs.sceneId === "string" && rawArgs.sceneId.trim() ? { sceneId: rawArgs.sceneId.trim() } : {}),
        ...(viewports && viewports.length > 0 ? { viewports } : {}),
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

    if (toolName === "pressmake_play_session") {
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

    if (toolName === "pressmake_simulate_game") {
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

    if (toolName === "pressmake_check_pixel_art") {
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

    if (toolName === "pressmake_image_process") {
      const res = await processImageInWorkspace(
        ctx.ops,
        rawArgs as unknown as Parameters<typeof processImageInWorkspace>[1],
        ctx.signal,
      );
      return { ok: true, text: JSON.stringify(res, null, 2), details: res };
    }

    if (toolName === "pressmake_library_search") {
      const items = await searchAssetLibrary(ctx.ops, {
        ...(typeof rawArgs.query === "string" ? { query: rawArgs.query } : {}),
        ...(rawArgs.kind === "image" || rawArgs.kind === "audio" || rawArgs.kind === "model3d"
          ? { kind: rawArgs.kind }
          : { kind: "all" }),
        ...(ctx.callbacks?.libraryRoots ? { libraryRoots: ctx.callbacks.libraryRoots } : {}),
      });
      return { ok: true, text: JSON.stringify({ count: items.length, items }, null, 2), details: { count: items.length } };
    }

    if (toolName === "pressmake_library_use" || toolName === "pressmake_library_import") {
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

    if (toolName === "pressmake_generate_audio") {
      const preset = String(rawArgs.preset ?? "") as AudioPresetId;
      const outputPath = String(rawArgs.outputPath ?? "").trim();
      if (!preset || !outputPath) throw new Error("preset and outputPath are required");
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

    if (toolName === "pressmake_generate_image") {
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

    if (toolName === "pressmake_generate_tts") {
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

    if (toolName === "pressmake_resume_media_operation") {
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
              },
            }
          : {}),
      });
    }

    if (toolName === "pressmake_generate_sfx" || toolName === "pressmake_generate_music") {
      const kind = toolName === "pressmake_generate_sfx" ? "sfx" : "music";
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
      return finishMediaTool(ctx, outputPath, operationId, async () => ({
        kind,
        operationId,
        collectionOptions,
        result: await generate({
          prompt, operationId,
          ...(typeof rawArgs.providerId === "string" && rawArgs.providerId.trim() ? { providerId: rawArgs.providerId.trim() } : {}),
          ...(typeof rawArgs.modelId === "string" && rawArgs.modelId.trim() ? { model: rawArgs.modelId.trim() } : {}),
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

    if (toolName === "pressmake_generate_3d_model") {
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
      const requestedPolycount = typeof requested === "number" ? requested : intake.maxTriangles;
      let referenceImage: UnifiedHostGenerateModel3dArgs["referenceImage"];
      if (typeof rawArgs.referencePath === "string" && rawArgs.referencePath.trim()) {
        const safeRef = assertSafeRelativePosixPath(rawArgs.referencePath.trim());
        const refBytes = await ctx.ops.readBytes(safeRef, { maxFileBytes: MAX_MEDIA_FILE_BYTES });
        const mediaType = sniffImageMediaType(refBytes);
        if (!mediaType) throw new Error(`Reference image "${safeRef}" is not a valid PNG, JPEG, or WebP file`);
        referenceImage = { dataBase64: refBytes.toString("base64"), mediaType };
      }
      const expectedOutputBaseHash = await captureDestinationBaseHash(ctx, outputPath);
      const collectionOptions: MediaJobCollectionOptions = {
        outputPath,
        assetProfile: intake.profile,
        assetUsage: intake.usage,
        ...(intake.maxTriangles !== undefined ? { maxGameTriangles: intake.maxTriangles } : {}),
        ...(requestedPolycount !== undefined ? { requestedPolycount } : {}),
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
            ...(requestedPolycount !== undefined ? { targetPolycount: requestedPolycount } : {}),
            ...(typeof rawArgs.texture === "boolean" ? { texture: rawArgs.texture } : {}),
            ...(typeof rawArgs.pbr === "boolean" ? { pbr: rawArgs.pbr } : {}),
            ...(typeof rawArgs.rig === "boolean" ? { rig: rawArgs.rig } : {}),
            collectionOptions,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
            ...(waitBudgetMs !== undefined ? { waitBudgetMs } : {}),
          }),
        }),
        {
          modelIntake: {
            ...intake,
            ...(requestedPolycount !== undefined ? { requestedPolycount } : {}),
            explicitUsage: rawArgs.assetUsage !== undefined,
            explicitProfile: rawArgs.assetProfile !== undefined,
            explicitMaxTriangles: rawArgs.maxGameTriangles !== undefined,
          },
        },
      );
    }

    if (toolName === "pressmake_generate_3d_prop") {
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

    if (toolName === "pressmake_inspect_glb") {
      const relPath = String(rawArgs.path ?? "").trim();
      if (!relPath) throw new Error("path is required");
      const intake = modelIntakeOptions(rawArgs, relPath);
      if (rawArgs.assetProfile !== undefined || rawArgs.maxGameTriangles !== undefined) {
        const bytes = await ctx.ops.readBytes(relPath, { maxFileBytes: MAX_MODEL3D_FILE_BYTES });
        const report = inspectGlbBuffer(bytes);
        const readiness = assessGlbRuntimeIntake(bytes, {
          inspection: report, profile: intake.profile,
          ...(intake.maxTriangles === undefined ? {} : { maxTriangles: intake.maxTriangles }),
        });
        const details = { path: relPath, ...report, readiness };
        return { ok: true, text: JSON.stringify(details, null, 2), details };
      }
      const report = await inspectGlbInWorkspace(ctx.workspaceDir, relPath, ctx.signal ? { signal: ctx.signal } : undefined);
      return { ok: true, text: JSON.stringify(report, null, 2), details: report as unknown as Record<string, unknown> };
    }

    if (toolName === "pressmake_blender_status") {
      const st = await discoverBlenderCli(ctx.signal ? { signal: ctx.signal } : undefined);
      return { ok: true, text: JSON.stringify(st, null, 2), details: st as unknown as Record<string, unknown> };
    }

    if (toolName === "pressmake_list_art_kit") {
      const manifest = await loadOfflineArtKitManifest();
      return {
        ok: true,
        text: JSON.stringify(manifest, null, 2),
        details: manifest as unknown as Record<string, unknown>,
      };
    }

    if (toolName === "pressmake_materialize_art_kit") {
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

    if (toolName === "pressmake_generate_kitbash") {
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

    if (toolName === "pressmake_blend_to_glb") {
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

    if (toolName === "pressmake_process_3d_actor") {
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
      const textureEncoding = rawArgs.textureEncoding;
      if (textureEncoding !== undefined && textureEncoding !== "webp" && textureEncoding !== "preserve") {
        throw new Error("textureEncoding must be webp or preserve");
      }
      const preserveOriginalGeometry = rawArgs.preserveOriginalGeometry;
      if (preserveOriginalGeometry !== undefined && typeof preserveOriginalGeometry !== "boolean") {
        throw new Error("preserveOriginalGeometry must be a boolean");
      }
      const res = await processActorGlbInWorkspace({
        workspaceDir: ctx.workspaceDir,
        inputRelPath: inputPath,
        ...(outputPath ? { outputRelPath: outputPath } : {}),
        ...(actorId ? { actorId } : {}),
        role,
        ...(budgetTier ? { budgetTier } : {}),
        ...(stylePreset ? { stylePreset } : {}),
        ...(styleMode ? { styleMode } : {}),
        ...(bakeSmoothNormals !== undefined ? { bakeSmoothNormals } : {}),
        ...(targetHeightMeters !== undefined ? { targetHeightMeters } : {}),
        ...(rawArgs.maxTriangles !== undefined ? { maxTriangles: typeof rawArgs.maxTriangles === "number" ? rawArgs.maxTriangles : NaN } : {}),
        ...(rawArgs.maxTextureDimension !== undefined ? { maxTextureDimension: typeof rawArgs.maxTextureDimension === "number" ? rawArgs.maxTextureDimension : NaN } : {}),
        ...(textureEncoding ? { textureEncoding } : {}),
        ...(preserveOriginalGeometry !== undefined ? { preserveOriginalGeometry } : {}),
        autoRig: rawArgs.autoRig === true,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      return { ok: true, text: JSON.stringify(res, null, 2), details: res as unknown as Record<string, unknown> };
    }

    if (toolName === "godot_status") {
      if (!ctx.callbacks?.godot) throw new Error("godot_status is only available on godot-4 projects");
      const status = await ctx.callbacks.godot.probeStatus();
      return { ok: true, text: JSON.stringify(status, null, 2) };
    }

    if (toolName === "godot_run_headless") {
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

    if (toolName === "godot_export_web") {
      if (!ctx.callbacks?.godot?.exportWeb) throw new Error("godot_export_web is not available");
      const timeoutMs =
        typeof rawArgs.timeoutMs === "number" && Number.isFinite(rawArgs.timeoutMs)
          ? Math.max(10_000, Math.min(240_000, Math.round(rawArgs.timeoutMs)))
          : 120_000;
      const res = await ctx.callbacks.godot.exportWeb({ timeoutMs });
      return { ok: true, text: JSON.stringify(res, null, 2) };
    }

    if (toolName === "pressmake_ask_questionnaire") {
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

    if (toolName === "pressmake_submit_plan") {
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

    return { ok: false, text: `Error: Unsupported dynamic tool: ${toolName}` };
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
      parameters:
        surface === "unified" ||
        spec.name === "pressmake_generate_image" ||
        spec.name === "pressmake_submit_plan" ||
        spec.name === "pressmake_play_session"
          ? Type.Unsafe(spec.inputSchema)
          : Type.Record(Type.String(), Type.Any()),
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
