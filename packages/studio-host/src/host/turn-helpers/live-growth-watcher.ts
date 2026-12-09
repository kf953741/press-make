import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  VFX_RECIPE_LIMITS,
  canonicalJson,
  type LiveGrowthBubblePayload,
  type LiveGrowthEvent,
  type LiveGrowthStageKind,
  type RuntimeEvent,
} from "@pressmake/protocol";
import {
  listTrackedSourceFiles,
  probeAudioAsset,
  sha256Hex,
} from "@pressmake/protocol/node";
import {
  copyTrackedWorkspace,
  createRestrictedWorkspaceOps,
  hashRegularFileStreamingNoFollow,
  inspectGlbBufferAsync,
  probeImageBytes,
} from "@pressmake/core";
import {
  hasMp3Header,
  hasOggPage,
  hasWavChunks,
  parseWavDurationSec,
  summarizeVfxRecipeJson,
} from "../asset-ops.js";
import {
  MAX_AUDIO_PREVIEW_BYTES,
  MAX_GLB_PREVIEW_BYTES,
  MAX_IMAGE_PREVIEW_BYTES,
  type BuiltInteractiveCandidate,
  type OpenProjectSession,
  type StudioHostOpsContext,
} from "../types.js";
import { LiveGrowthMedia } from "./live-growth-media.js";

export const FAST_LIVE_GROWTH_ENGINES = new Set<string>(["three-3d", "phaser-2d"]);
export const DEFAULT_LIVE_GROWTH_DEBOUNCE_MS = 500;
export const DEFAULT_FIRST_ENTRY_FAST_DEBOUNCE_MS = 0;
export const FIRST_PLAYABLE_SLO_MS = 60_000;
export const MAX_INLINE_BUBBLE_IMAGE_BYTES = 220 * 1024;
export const MAX_INLINE_BUBBLE_IMAGE_DATA_URL_CHARS = 320_000;

const ENTRY_SCRIPT_REL_PATH = "src/main.ts";
const MAX_ENTRY_SEMANTIC_BYTES = 512 * 1024;
const ALWAYS_HASH_MAX_BYTES = 512 * 1024;
const BGM_FILENAME_RE = /bgm|music|loop|theme/i;
const IMAGE_ASSET_RE = /\.(?:png|jpg|jpeg|webp)$/i;
const GLB_ASSET_RE = /\.glb$/i;
const MODEL3D_CHANGED_RE = /\.(?:glb|gltf)$/i;
const ASSETS_IMAGE_CHANGED_RE = /^assets\/.+\.(?:png|jpg|jpeg|webp)$/i;
const VFX_RECIPE_RE = /^src\/vfx\/.+\.vfx\.json$/i;
const AUDIO_BUBBLE_RE = /\.(?:wav|mp3|ogg)$/i;
const ASSETS_AUDIO_CHANGED_RE = /^assets\/.+\.(?:wav|mp3|ogg|m4a)$/i;
const GAMEPLAY_SCRIPT_RE = /^src\/.+\.ts$/i;
const DATA_URL_IMAGE_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const CODE_WRITE_TOOL_RE = /^(?:write(?:_file|_to_file)?|create_file|edit(?:_file)?|multi_?edit|apply_?patch|patch_file|file_?change|replace_file_content|multi_replace_file_content|str_replace_editor|notebook_?edit|pressmake_(?:tuning|update_tuning_config|update_design_constraints|apply_art_recipe))$/i;
const ASYNC_MEDIA_TOOL_RE = /^(?:generate_image|choose_imagegen|pressmake_(?:generate_image|generate_ui_skin|generate_3d_model|resume_media_operation|generate_sfx|generate_music|generate_tts))$/i;
const LOCAL_ASSET_WRITE_TOOL_RE = /^pressmake_(?:asset|audio|library_use|library_import|image_process|generate_3d_prop|generate_kitbash|materialize_art_kit|process_3d_actor|blend_to_glb|generate_audio)$/i;
const UNIFIED_ASYNC_ASSET_ACTION_RE = /^(?:generate_3d_model|generate_image|generate_ui_skin|resume_media)(?:\b|\s|·|$)/i;
const UNIFIED_READONLY_ASSET_ACTION_RE = /^(?:library_search|check_pixel_art|inspect_glb)(?:\b|\s|·|$)/i;
const UNIFIED_ASYNC_AUDIO_ACTION_RE = /^(?:sfx|music|tts)(?:\b|\s|·|$)/i;
const UNCOORDINATED_WRITE_TOOL_RE = /^(?:bash|shell|exec_command|command_execution|commandExecution)$/i;

export type LiveGrowthToolKind =
  | "code_write"
  | "local_asset_write"
  | "async_media"
  | "uncoordinated"
  | "other";

export function classifyLiveGrowthTool(toolName: string, target?: string): LiveGrowthToolKind {
  const normalizedName = toolName.trim();
  if (!normalizedName) return "other";
  if (UNCOORDINATED_WRITE_TOOL_RE.test(normalizedName)) return "uncoordinated";
  if (CODE_WRITE_TOOL_RE.test(normalizedName)) return "code_write";
  if (ASYNC_MEDIA_TOOL_RE.test(normalizedName)) return "async_media";
  const lower = normalizedName.toLowerCase();
  const trimmedTarget = target?.trim() ?? "";
  if (lower === "pressmake_asset") {
    if (trimmedTarget && UNIFIED_READONLY_ASSET_ACTION_RE.test(trimmedTarget)) return "other";
    if (trimmedTarget && UNIFIED_ASYNC_ASSET_ACTION_RE.test(trimmedTarget)) return "async_media";
    return "local_asset_write";
  }
  if (lower === "pressmake_audio") {
    if (trimmedTarget && UNIFIED_ASYNC_AUDIO_ACTION_RE.test(trimmedTarget)) return "async_media";
    return "local_asset_write";
  }
  if (LOCAL_ASSET_WRITE_TOOL_RE.test(normalizedName)) return "local_asset_write";
  return "other";
}

export function extractDirtyRelativePath(
  target: string | undefined,
  workspaceDir: string,
): string | null {
  if (!target) return null;
  let raw = target.trim();
  if (!raw) return null;
  const separatorIdx = raw.indexOf("·");
  if (separatorIdx >= 0) {
    raw = raw.slice(separatorIdx + 1).trim();
  }
  raw = raw.replace(/^['"`]|['"`]$/g, "").trim();
  if (!raw) return null;

  const isAbs = path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw);
  let rel: string;
  if (isAbs) {
    const resolvedWorkspace = path.resolve(workspaceDir);
    const resolvedTarget = path.resolve(raw);
    const computed = path.relative(resolvedWorkspace, resolvedTarget);
    if (!computed || computed.startsWith("..") || path.isAbsolute(computed)) return null;
    rel = computed;
  } else {
    rel = raw;
  }
  const posixRel = rel.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
  if (!posixRel || posixRel.startsWith("/") || posixRel.split("/").includes("..")) return null;
  return posixRel;
}

/**
 * Computes a comment- and formatting-insensitive semantic digest of TypeScript source
 * so comment/whitespace-only edits never trigger spurious first-entry rebuilds.
 */
export function computeEntrySemanticDigest(source: string): string {
  const out: string[] = [];
  let i = 0;
  const len = source.length;
  let inWhitespace = false;

  const pushSpace = () => {
    if (out.length > 0 && !inWhitespace) {
      out.push(" ");
      inWhitespace = true;
    }
  };

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1] : "";

    // String literals (preserve contents verbatim)
    if (ch === "'" || ch === '"' || ch === "`") {
      inWhitespace = false;
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < len) {
        const cur = source[i]!;
        out.push(cur);
        if (cur === "\\" && i + 1 < len) {
          out.push(source[i + 1]!);
          i += 2;
          continue;
        }
        i += 1;
        if (cur === quote) break;
      }
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      pushSpace();
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i = Math.min(len, i + 2);
      pushSpace();
      continue;
    }

    if (/\s/.test(ch)) {
      pushSpace();
      i += 1;
      continue;
    }

    inWhitespace = false;
    out.push(ch);
    i += 1;
  }

  return sha256Hex(out.join("").trim());
}

export interface PrepareOriginalClockSample {
  readonly submittedAtMs: number;
  readonly startedAtMs?: number;
  readonly finishedAtMs?: number;
  readonly durationMs?: number;
}

export type FirstPlayableMissStage =
  | "none"
  | "late_first_entry_write"
  | "compile_failed"
  | "compile_slow"
  | "uncoordinated_writes"
  | "cancelled_before_ready"
  | "pending";

export interface FirstPlayableTimelineSnapshot {
  readonly attemptId: string;
  readonly turnToken?: string;
  readonly projectId: string;
  readonly engineId: string;
  readonly expectedRevision: number;
  readonly sloBudgetMs: number;
  /** Clock 1: Independent user-submit / prepare-original clock (separate from 60s primary SLO). */
  readonly prepareOriginalClock?: {
    readonly submittedAtMs: number;
    readonly startedAtMs?: number;
    readonly finishedAtMs?: number;
    readonly durationMs?: number;
    readonly totalSinceSubmitToCandidateReadyMs?: number;
  };
  /** Clock 2: Project-ready / agent-turn-accepted clock governing the 60s first-playable SLO. */
  readonly agentAcceptedAtMs: number;
  readonly agentAcceptedWallMs: number;
  readonly agentAcceptedIso: string;
  readonly firstCoordinatedEntryWriteAtMs: number | null;
  readonly firstCoordinatedEntryWriteOffsetMs: number | null;
  readonly firstCoordinatedWriteTool: string | null;
  readonly firstCompileStartAtMs: number | null;
  readonly firstCompileStartOffsetMs: number | null;
  readonly firstCompileFinishAtMs: number | null;
  readonly firstCompileFinishOffsetMs: number | null;
  readonly firstCompileDurationMs: number | null;
  readonly firstCompileOk: boolean | null;
  readonly candidateReadyAtMs: number | null;
  readonly candidateReadyOffsetMs: number | null;
  readonly candidateId: string | null;
  readonly candidateArtifactDigestHex: string | null;
  readonly usedFirstEntryFastPath: boolean;
  readonly uncoordinatedWriteBlocked: boolean;
  readonly fencedAtMs: number | null;
  readonly lateFramesBlockedCount: number;
  readonly totalCompilesStarted: number;
  readonly firstPlayableSloMet: boolean | null;
  readonly missStage: FirstPlayableMissStage;
}

export function computeWallClockPercentiles(samplesMs: readonly number[]): {
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
} {
  if (samplesMs.length === 0) {
    return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const pick = (p: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Math.round(sorted[idx]! * 100) / 100;
  };
  return {
    count: sorted.length,
    p50Ms: pick(50),
    p95Ms: pick(95),
    maxMs: Math.round(sorted[sorted.length - 1]! * 100) / 100,
  };
}

export interface ClassifyLiveGrowthInput {
  readonly expectedRevision: number;
  readonly milestoneIndex: number;
  readonly changedFiles: readonly string[];
}

export interface LiveGrowthClassification {
  readonly stageKind: LiveGrowthStageKind;
  readonly badgeLabel: string;
  readonly milestoneLabel: string;
}

/**
 * Deterministic plain-Chinese classifier for live-growth preview milestones.
 * Strictly distinguishes compile-only viewable builds from playtest-verified builds.
 */
export function classifyLiveGrowthChange(
  input: ClassifyLiveGrowthInput,
): LiveGrowthClassification {
  const changed = input.changedFiles;
  if (input.expectedRevision === 0 && input.milestoneIndex === 1) {
    return {
      stageKind: "graybox",
      badgeLabel: "✨ 新画面可查看 · 亮屏骨架",
      milestoneLabel: "亮屏骨架",
    };
  }
  if (changed.some((rel) => MODEL3D_CHANGED_RE.test(rel))) {
    return {
      stageKind: "model3d",
      badgeLabel: "✨ 新 3D 模型已生成 · 可查看",
      milestoneLabel: "3D 模型",
    };
  }
  if (changed.some((rel) => ASSETS_IMAGE_CHANGED_RE.test(rel))) {
    return {
      stageKind: "model3d",
      badgeLabel: "✨ 新贴图已生成 · 可查看",
      milestoneLabel: "美术素材",
    };
  }
  if (changed.some((rel) => VFX_RECIPE_RE.test(rel))) {
    return {
      stageKind: "vfx_audio",
      badgeLabel: "✨ 新特效已生成 · 可查看",
      milestoneLabel: "特效配方",
    };
  }
  const audioPaths = changed.filter((rel) => ASSETS_AUDIO_CHANGED_RE.test(rel));
  if (audioPaths.length > 0) {
    return {
      stageKind: "vfx_audio",
      badgeLabel: "✨ 音频已生成 · 可试听",
      milestoneLabel: "音频素材",
    };
  }
  if (
    input.milestoneIndex >= 2 &&
    changed.some((rel) => rel === "src/config.json" || GAMEPLAY_SCRIPT_RE.test(rel))
  ) {
    return {
      stageKind: "gameplay",
      badgeLabel: "✨ 新画面可查看 · 核心玩法",
      milestoneLabel: "核心玩法",
    };
  }
  return {
    stageKind: "update",
    badgeLabel: "✨ 新画面可查看 · 增量更新",
    milestoneLabel: "增量更新",
  };
}

interface WorkspaceFileFinger {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly ino: bigint;
  readonly sha256Hex: string;
}

interface WorkspaceSnapshot {
  readonly files: Map<string, WorkspaceFileFinger>;
  readonly digest: string;
}

function estimateBase64DecodedBytes(base64Payload: string): number {
  const clean = base64Payload.replace(/\s+/g, "");
  if (clean.length === 0) return 0;
  let padding = 0;
  if (clean.endsWith("==")) padding = 2;
  else if (clean.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

function formatTriangleCount(triangles: number): string {
  if (triangles >= 1000) {
    return `${(triangles / 1000).toFixed(1)}k 三角面`;
  }
  return `${triangles} 三角面`;
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}

async function captureWorkspaceSnapshot(
  workspaceDir: string,
  previous: ReadonlyMap<string, WorkspaceFileFinger> | null,
  signal?: AbortSignal,
): Promise<WorkspaceSnapshot> {
  const relFiles = await listTrackedSourceFiles(workspaceDir, signal, {
    skipInvalidEntries: true,
    ignoreNestedNodeModules: true,
  });
  const files = new Map<string, WorkspaceFileFinger>();
  const digestEntries: Array<{ path: string; sha256Hex: string; bytes: number }> = [];

  for (const rel of relFiles) {
    signal?.throwIfAborted();
    const full = path.join(workspaceDir, rel);
    const st = await lstat(full, { bigint: true });
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`Tracked file changed while scanning: ${rel}`);

    const prev = previous?.get(rel);
    const sizeNum = Number(st.size);
    let digestHex: string;
    if (
      prev &&
      sizeNum > ALWAYS_HASH_MAX_BYTES &&
      prev.size === st.size &&
      prev.mtimeNs === st.mtimeNs &&
      prev.ctimeNs === st.ctimeNs &&
      prev.ino === st.ino
    ) {
      digestHex = prev.sha256Hex;
    } else {
      const hashed = await hashRegularFileStreamingNoFollow(full, signal);
      const after = await lstat(full, { bigint: true });
      if (after.dev !== st.dev || after.ino !== st.ino || after.size !== st.size ||
          after.mtimeNs !== st.mtimeNs || after.ctimeNs !== st.ctimeNs) {
        throw new Error(`Tracked file changed while scanning: ${rel}`);
      }
      digestHex = hashed.sha256Hex;
    }

    files.set(rel, {
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      ino: st.ino,
      sha256Hex: digestHex,
    });
    digestEntries.push({ path: rel, sha256Hex: digestHex, bytes: sizeNum });
  }

  return {
    files,
    digest: sha256Hex(canonicalJson({ schemaVersion: 1, files: digestEntries })),
  };
}

function diffChangedPaths(
  previous: ReadonlyMap<string, WorkspaceFileFinger>,
  current: ReadonlyMap<string, WorkspaceFileFinger>,
): string[] {
  const changed: string[] = [];
  for (const [rel, finger] of current) {
    const prev = previous.get(rel);
    if (!prev || prev.sha256Hex !== finger.sha256Hex) {
      changed.push(rel);
    }
  }
  for (const rel of previous.keys()) {
    if (!current.has(rel)) {
      changed.push(rel);
    }
  }
  return changed.sort();
}

export interface LiveGrowthWatcherOptions {
  readonly host: StudioHostOpsContext;
  readonly ctx: OpenProjectSession;
  readonly workspaceDir: string;
  readonly attemptId: string;
  readonly expectedRevision: number;
  readonly turnToken?: string;
  readonly baseSync?: { readonly casVersion: number; readonly workerEpoch: number };
  readonly prepareSnapshot?: (workspaceDir: string) => Promise<void>;
  readonly beginCandidate?: () => (candidate: BuiltInteractiveCandidate) => string | null;
  readonly signal?: AbortSignal;
  readonly debounceMs?: number;
  readonly fastEntryDebounceMs?: number;
  readonly sloBudgetMs?: number;
  readonly agentAcceptedAtMs?: number;
  readonly agentAcceptedWallMs?: number;
  readonly prepareOriginalClock?: PrepareOriginalClockSample;
  readonly onFirstPlayableTimelineUpdate?: (snapshot: FirstPlayableTimelineSnapshot) => void;
  readonly milestoneCounter?: { value: number };
  readonly lastGoodDigestRef?: { value: string | null };
}

export interface PlaytestScreenshotBubbleInput {
  readonly source: "play_session" | "playtest_candidate";
  readonly screenshotDataUrls: readonly string[];
  readonly passed: boolean;
  readonly viewport?: "desktop" | "mobile";
  readonly passedCount?: number;
  readonly totalCount?: number;
}

/**
 * Atomic, zero-mutation mid-turn Live-Growth Watcher:
 * - Snapshots baseline `attemptWork` fingerprint before `session.run`.
 * - Runs debounced background compile probes strictly on fast web engines (`three-3d`, `phaser-2d`)
 *   via `CompilationReceiptCache.validateAndBuildWithReceipt` into ephemeral temp dirs.
 * - Retains successful candidates in `StudioHost`'s bounded ring buffer and emits `live_preview_updated`.
 * - Keeps the last-known-good candidate intact on transient compile failures, emitting non-alarming
 *   `live_preview_building` (`editing_in_progress`).
 * - Extracts bounded `live_growth_bubble` events for new/modified images, GLBs, VFX recipes, audio,
 *   and playtest screenshots without bloating IPC or mutating `attemptWork` / `canonicalWorkspaceDir`.
 */
export class LiveGrowthWatcher {
  readonly media: LiveGrowthMedia;
  private readonly host: StudioHostOpsContext;
  private readonly ctx: OpenProjectSession;
  private readonly workspaceDir: string;
  private readonly attemptId: string;
  private readonly expectedRevision: number;
  private readonly turnToken?: string;
  private readonly baseSync: LiveGrowthWatcherOptions["baseSync"];
  private readonly prepareSnapshot?: (workspaceDir: string) => Promise<void>;
  private readonly beginCandidate?: LiveGrowthWatcherOptions["beginCandidate"];
  private readonly lifetime = new AbortController();
  private readonly signal: AbortSignal;
  private readonly debounceMs: number;
  private readonly fastEntryDebounceMs: number;
  private readonly sloBudgetMs: number;
  private readonly agentAcceptedAtMs: number;
  private readonly agentAcceptedWallMs: number;
  private readonly prepareOriginalClock?: PrepareOriginalClockSample;
  private readonly onFirstPlayableTimelineUpdate?: (snapshot: FirstPlayableTimelineSnapshot) => void;
  private readonly autoProbeEnabled: boolean;
  private readonly milestoneCounter: { value: number };
  private readonly lastGoodDigestRef: { value: string | null };

  private baselineDigest = "";
  private baselineEntryFileHash: string | null = null;
  private baselineEntrySemanticDigest: string | null = null;
  private lastGoodEntrySemanticDigest: string | null = null;
  private lastObservedFiles = new Map<string, WorkspaceFileFinger>();
  private lastGoodFiles = new Map<string, WorkspaceFileFinger>();
  private lastProbedDigest = "";
  private readonly emittedAssetHashes = new Map<string, string>();
  private readonly emittedMediaContent = new Set<string>();
  private readonly emittedScreenshotDigests = new Set<string>();

  private started = false;
  private writeGeneration = 0;
  private uncoordinatedWrites = false;
  private readonly writeCalls = new Map<string, { kind: LiveGrowthToolKind; toolName: string; dirtyPath: string | null }>();
  private readonly asyncMediaCalls = new Map<string, { toolName: string; dirtyPath: string | null }>();
  private readonly dirtyPaths = new Set<string>();
  private sawCoordinatedWriteSinceStart = false;
  private lastCoordinatedWriteTool: string | null = null;
  private firstEntryPreviewSucceeded = false;
  private firstEntryFastProbeAttempted = false;
  private usedFirstEntryFastPath = false;
  private foregroundVerifications = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: { controller: AbortController; done: Promise<void> } | null = null;
  private checkpointQueued = false;

  private firstCoordinatedEntryWriteAtMs: number | null = null;
  private firstCoordinatedWriteTool: string | null = null;
  private firstCompileStartAtMs: number | null = null;
  private firstCompileFinishAtMs: number | null = null;
  private firstCompileOk: boolean | null = null;
  private candidateReadyAtMs: number | null = null;
  private candidateReadyWallMs: number | null = null;
  private candidateId: string | null = null;
  private candidateArtifactDigestHex: string | null = null;
  private fencedAtMs: number | null = null;
  private lateFramesBlockedCount = 0;
  private totalCompilesStarted = 0;

  constructor(options: LiveGrowthWatcherOptions) {
    this.host = options.host;
    this.ctx = options.ctx;
    this.workspaceDir = options.workspaceDir;
    this.attemptId = options.attemptId;
    this.media = new LiveGrowthMedia(options.attemptId);
    this.expectedRevision = options.expectedRevision;
    this.baseSync = options.baseSync;
    if (options.turnToken !== undefined) this.turnToken = options.turnToken;
    if (options.prepareSnapshot) this.prepareSnapshot = options.prepareSnapshot;
    if (options.beginCandidate) this.beginCandidate = options.beginCandidate;
    this.signal = options.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_LIVE_GROWTH_DEBOUNCE_MS);
    this.fastEntryDebounceMs = Math.max(0, options.fastEntryDebounceMs ?? DEFAULT_FIRST_ENTRY_FAST_DEBOUNCE_MS);
    this.sloBudgetMs = Math.max(1_000, options.sloBudgetMs ?? FIRST_PLAYABLE_SLO_MS);
    this.agentAcceptedAtMs = options.agentAcceptedAtMs ?? performance.now();
    this.agentAcceptedWallMs = options.agentAcceptedWallMs ?? Date.now();
    if (options.prepareOriginalClock) this.prepareOriginalClock = options.prepareOriginalClock;
    if (options.onFirstPlayableTimelineUpdate) this.onFirstPlayableTimelineUpdate = options.onFirstPlayableTimelineUpdate;
    this.autoProbeEnabled = FAST_LIVE_GROWTH_ENGINES.has(options.ctx.project.engineId);
    this.milestoneCounter = options.milestoneCounter ?? { value: 0 };
    this.lastGoodDigestRef = options.lastGoodDigestRef ?? { value: null };
    this.publishTimeline();
  }

  async start(): Promise<void> {
    if (this.started || this.signal.aborted) return;
    this.started = true;
    try {
      const baseline = await captureWorkspaceSnapshot(this.workspaceDir, null, this.signal);
      this.baselineDigest = baseline.digest;
      this.lastProbedDigest = baseline.digest;
      this.lastObservedFiles = new Map(baseline.files);
      this.lastGoodFiles = new Map(baseline.files);
      const entryFinger = baseline.files.get(ENTRY_SCRIPT_REL_PATH);
      if (entryFinger) {
        this.baselineEntryFileHash = entryFinger.sha256Hex;
        this.baselineEntrySemanticDigest = await this.readEntrySemanticDigest(entryFinger.sha256Hex, this.signal);
        this.lastGoodEntrySemanticDigest = this.baselineEntrySemanticDigest;
      }
      for (const [rel, finger] of baseline.files) {
        this.emittedAssetHashes.set(rel, finger.sha256Hex);
      }
    } catch {
      // Never block or fail a turn if initial baseline capture hits an abort or transient error.
    }
  }

  getFirstPlayableTimeline(): FirstPlayableTimelineSnapshot {
    const offset = (atMs: number | null): number | null =>
      atMs === null ? null : Math.max(0, Math.round(atMs - this.agentAcceptedAtMs));
    const entryOffset = offset(this.firstCoordinatedEntryWriteAtMs);
    const compileStartOffset = offset(this.firstCompileStartAtMs);
    const compileFinishOffset = offset(this.firstCompileFinishAtMs);
    const candidateOffset = offset(this.candidateReadyAtMs);
    const firstCompileDurationMs =
      this.firstCompileStartAtMs !== null && this.firstCompileFinishAtMs !== null
        ? Math.max(0, Math.round(this.firstCompileFinishAtMs - this.firstCompileStartAtMs))
        : null;

    let firstPlayableSloMet: boolean | null = null;
    let missStage: FirstPlayableMissStage = "pending";
    if (candidateOffset !== null) {
      firstPlayableSloMet = candidateOffset < this.sloBudgetMs;
      if (firstPlayableSloMet) {
        missStage = "none";
      } else if (entryOffset !== null && entryOffset >= this.sloBudgetMs) {
        missStage = "late_first_entry_write";
      } else {
        missStage = "compile_slow";
      }
    } else if (this.uncoordinatedWrites) {
      firstPlayableSloMet = false;
      missStage = "uncoordinated_writes";
    } else if (this.fencedAtMs !== null) {
      firstPlayableSloMet = false;
      missStage = "cancelled_before_ready";
    } else if (this.firstCompileOk === false) {
      firstPlayableSloMet = null;
      missStage = "compile_failed";
    } else if (performance.now() - this.agentAcceptedAtMs >= this.sloBudgetMs) {
      firstPlayableSloMet = false;
      missStage = this.firstCoordinatedEntryWriteAtMs === null ? "late_first_entry_write" : "compile_slow";
    }

    const prep = this.prepareOriginalClock;
    const totalSinceSubmit =
      prep && this.candidateReadyWallMs !== null
        ? Math.max(0, Math.round(this.candidateReadyWallMs - prep.submittedAtMs))
        : undefined;

    return {
      attemptId: this.attemptId,
      ...(this.turnToken !== undefined ? { turnToken: this.turnToken } : {}),
      projectId: this.ctx.project.projectId,
      engineId: this.ctx.project.engineId,
      expectedRevision: this.expectedRevision,
      sloBudgetMs: this.sloBudgetMs,
      ...(prep
        ? {
            prepareOriginalClock: {
              submittedAtMs: prep.submittedAtMs,
              ...(prep.startedAtMs !== undefined ? { startedAtMs: prep.startedAtMs } : {}),
              ...(prep.finishedAtMs !== undefined ? { finishedAtMs: prep.finishedAtMs } : {}),
              ...(prep.durationMs !== undefined ? { durationMs: prep.durationMs } : {}),
              ...(totalSinceSubmit !== undefined ? { totalSinceSubmitToCandidateReadyMs: totalSinceSubmit } : {}),
            },
          }
        : {}),
      agentAcceptedAtMs: this.agentAcceptedAtMs,
      agentAcceptedWallMs: this.agentAcceptedWallMs,
      agentAcceptedIso: new Date(this.agentAcceptedWallMs).toISOString(),
      firstCoordinatedEntryWriteAtMs: this.firstCoordinatedEntryWriteAtMs,
      firstCoordinatedEntryWriteOffsetMs: entryOffset,
      firstCoordinatedWriteTool: this.firstCoordinatedWriteTool,
      firstCompileStartAtMs: this.firstCompileStartAtMs,
      firstCompileStartOffsetMs: compileStartOffset,
      firstCompileFinishAtMs: this.firstCompileFinishAtMs,
      firstCompileFinishOffsetMs: compileFinishOffset,
      firstCompileDurationMs,
      firstCompileOk: this.firstCompileOk,
      candidateReadyAtMs: this.candidateReadyAtMs,
      candidateReadyOffsetMs: candidateOffset,
      candidateId: this.candidateId,
      candidateArtifactDigestHex: this.candidateArtifactDigestHex,
      usedFirstEntryFastPath: this.usedFirstEntryFastPath,
      uncoordinatedWriteBlocked: this.uncoordinatedWrites,
      fencedAtMs: this.fencedAtMs,
      lateFramesBlockedCount: this.lateFramesBlockedCount,
      totalCompilesStarted: this.totalCompilesStarted,
      firstPlayableSloMet,
      missStage,
    };
  }

  /**
   * Explicit coordinated write/snapshot signal for alternative adapters that do not emit
   * per-file `tool_started`/`tool_finished` events. Still validates via stable copy & dual digest.
   */
  notifyCoordinatedWrite(paths?: readonly string[], sourceTool = "coordinated_snapshot"): void {
    if (!this.started || this.signal.aborted || !this.isStillActiveContext()) return;
    this.sawCoordinatedWriteSinceStart = true;
    this.lastCoordinatedWriteTool = sourceTool;
    if (paths) {
      for (const rawPath of paths) {
        const rel = extractDirtyRelativePath(rawPath, this.workspaceDir);
        if (rel) this.dirtyPaths.add(rel);
      }
    }
    this.invalidateProbe();
    this.checkpointQueued = true;
    this.scheduleCheckpoint();
  }

  handleRuntimeEvent(event: RuntimeEvent): void {
    if (!this.started || this.signal.aborted || event.attemptId !== this.attemptId) return;
    if (event.type === "tool_started") {
      const kind = classifyLiveGrowthTool(event.toolName, event.target);
      const dirtyPath = extractDirtyRelativePath(event.target, this.workspaceDir);
      if (kind === "uncoordinated") {
        this.uncoordinatedWrites = true;
        this.writeCalls.set(event.callId, { kind, toolName: event.toolName, dirtyPath });
        this.invalidateProbe();
        this.publishTimeline();
      } else if (kind === "code_write" || kind === "local_asset_write") {
        this.writeCalls.set(event.callId, { kind, toolName: event.toolName, dirtyPath });
        this.invalidateProbe();
      } else if (kind === "async_media") {
        // Long-running remote media jobs (e.g., >120s 3D model generation) run asynchronously
        // and must NEVER block or abort the first-entry `src/main.ts` single-flight compile.
        this.asyncMediaCalls.set(event.callId, { toolName: event.toolName, dirtyPath });
      }
    } else if (event.type === "tool_finished") {
      const trackedWrite = this.writeCalls.get(event.callId);
      if (trackedWrite) this.writeCalls.delete(event.callId);
      const trackedAsync = this.asyncMediaCalls.get(event.callId);
      if (trackedAsync) this.asyncMediaCalls.delete(event.callId);

      const kind = trackedWrite?.kind ?? (trackedAsync ? "async_media" : classifyLiveGrowthTool(event.toolName));
      if (kind === "uncoordinated") {
        this.uncoordinatedWrites = true;
        this.invalidateProbe();
        this.checkpointQueued = true;
        this.publishTimeline();
        this.scheduleCheckpoint();
        return;
      }
      if (kind === "code_write" || kind === "local_asset_write") {
        if (event.ok) {
          this.sawCoordinatedWriteSinceStart = true;
          this.lastCoordinatedWriteTool = trackedWrite?.toolName ?? event.toolName;
          if (trackedWrite?.dirtyPath) this.dirtyPaths.add(trackedWrite.dirtyPath);
        }
        this.invalidateProbe();
        this.checkpointQueued = true;
        this.scheduleCheckpoint();
      } else if (kind === "async_media" && event.ok) {
        if (trackedAsync?.dirtyPath) this.dirtyPaths.add(trackedAsync.dirtyPath);
        this.checkpointQueued = true;
        this.scheduleCheckpoint();
      }
    } else if (event.type === "asset_generated") {
      const dirtyPath = extractDirtyRelativePath(event.filename, this.workspaceDir);
      if (dirtyPath) this.dirtyPaths.add(dirtyPath);
      this.checkpointQueued = true;
      this.scheduleCheckpoint();
    }
  }

  prioritizeVerification(): () => void {
    this.foregroundVerifications += 1;
    if (this.inFlight) this.checkpointQueued = true;
    this.invalidateProbe();
    return () => {
      this.foregroundVerifications -= 1;
      this.scheduleCheckpoint();
    };
  }

  recordPlaytestScreenshots(input: PlaytestScreenshotBubbleInput): void {
    if (!this.isStillActiveContext()) return;
    if (!input.screenshotDataUrls.length) return;

    let selectedDataUrl: string | undefined;
    let selectedMimeType: string | undefined;
    for (const rawUrl of input.screenshotDataUrls) {
      if (typeof rawUrl !== "string") continue;
      const trimmed = rawUrl.trim();
      if (trimmed.length > MAX_INLINE_BUBBLE_IMAGE_DATA_URL_CHARS) continue;
      const match = DATA_URL_IMAGE_RE.exec(trimmed);
      if (!match) continue;
      const decodedBytes = estimateBase64DecodedBytes(match[2]!);
      if (decodedBytes <= MAX_INLINE_BUBBLE_IMAGE_BYTES) {
        selectedDataUrl = trimmed;
        selectedMimeType = match[1]!.toLowerCase();
        break;
      }
    }

    const dedupeKey = sha256Hex(selectedDataUrl ?? input.screenshotDataUrls[0]!);
    if (this.emittedScreenshotDigests.has(dedupeKey)) return;
    this.emittedScreenshotDigests.add(dedupeKey);

    const title =
      input.source === "playtest_candidate"
        ? (input.passed ? "实机试玩验收通过" : "实机试玩实况截图")
        : "实机试玩实时截图";
    const subtitle =
      input.source === "playtest_candidate" && input.passedCount !== undefined && input.totalCount !== undefined
        ? `${input.passedCount}/${input.totalCount} 项检查通过`
        : input.viewport === "mobile"
          ? "移动端实机画面"
          : "桌面端实机画面";

    const bubble: LiveGrowthBubblePayload = {
      bubbleId: randomUUID(),
      kind: "playtest_screenshot",
      title: truncateText(title, 80),
      subtitle: truncateText(subtitle, 160),
      ...(selectedMimeType ? { mimeType: selectedMimeType } : {}),
      ...(selectedDataUrl ? { thumbnailDataUrl: selectedDataUrl } : {}),
      timestamp: new Date().toISOString(),
    };
    this.emitEvent({ type: "live_growth_bubble", bubble });
  }

  fence(): void {
    if (this.fencedAtMs === null) {
      this.fencedAtMs = performance.now();
    }
    this.media.fence();
    this.lifetime.abort();
    this.checkpointQueued = false;
    this.invalidateProbe();
    this.publishTimeline();
  }

  private invalidateProbe(): void {
    this.writeGeneration += 1;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.inFlight?.controller.abort();
  }

  async stop(): Promise<void> {
    this.fence();
    await Promise.allSettled([this.inFlight?.done, this.media.close()]);
  }

  private isStillActiveContext(): boolean {
    if (this.signal.aborted) return false;
    if (typeof this.host.getActiveProject === "function") {
      if (this.host.getActiveProject() !== this.ctx) return false;
    }
    if (this.host.closingProjects?.has(this.ctx)) return false;
    if (this.baseSync) {
      const latest = this.ctx.ledger.getProjectSyncState(this.ctx.project.projectId);
      if (!latest || latest.casVersion !== this.baseSync.casVersion || latest.workerEpoch !== this.baseSync.workerEpoch) return false;
    }
    if (typeof this.host.getActiveTurnCtx === "function") {
      const activeTurn = this.host.getActiveTurnCtx();
      if (!activeTurn || activeTurn.state.attemptId !== this.attemptId) return false;
      if (activeTurn.abortController.signal.aborted || activeTurn.state.sqlCommitted) return false;
      if (this.turnToken !== undefined && activeTurn.turnToken !== this.turnToken) return false;
      const phase = activeTurn.state.phase;
      if (phase !== "starting" && phase !== "running" && phase !== "repairing") return false;
    }
    return true;
  }

  private publishTimeline(): void {
    if (!this.onFirstPlayableTimelineUpdate) return;
    try {
      this.onFirstPlayableTimelineUpdate(this.getFirstPlayableTimeline());
    } catch {
      // Never allow telemetry observers to interfere with live-growth execution.
    }
  }

  private async readEntrySemanticDigest(
    expectedSha256Hex: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    try {
      const ops = createRestrictedWorkspaceOps(this.workspaceDir);
      const bytes = await ops.readBytes(ENTRY_SCRIPT_REL_PATH, {
        maxFileBytes: MAX_ENTRY_SEMANTIC_BYTES,
        signal,
      });
      if (sha256Hex(bytes) !== expectedSha256Hex) return null;
      return computeEntrySemanticDigest(bytes.toString("utf8"));
    } catch {
      return null;
    }
  }

  private emitEvent(event: LiveGrowthEvent): void {
    if (!this.isStillActiveContext()) {
      this.lateFramesBlockedCount += 1;
      this.publishTimeline();
      return;
    }
    this.host.emit(event, this.attemptId, this.turnToken);
  }

  private shouldUseFirstEntryFastPath(): boolean {
    if (!this.autoProbeEnabled || this.uncoordinatedWrites || this.firstEntryPreviewSucceeded) {
      return false;
    }
    if (this.dirtyPaths.has(ENTRY_SCRIPT_REL_PATH)) {
      return true;
    }
    return this.dirtyPaths.size === 0 && this.sawCoordinatedWriteSinceStart && !this.firstEntryFastProbeAttempted;
  }

  private scheduleCheckpoint(): void {
    if (!this.checkpointQueued || this.signal.aborted || this.inFlight || this.writeCalls.size ||
        this.foregroundVerifications || this.debounceTimer !== null) return;
    const fastPath = this.shouldUseFirstEntryFastPath();
    const delayMs = fastPath ? this.fastEntryDebounceMs : this.debounceMs;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.checkpointQueued = false;
      const controller = new AbortController();
      const signal = AbortSignal.any([this.signal, controller.signal]);
      const done = this.runCheckpoint(signal, fastPath).catch(() => {
        // Unstable files stay out of the preview until the next write checkpoint.
      }).finally(() => {
        this.inFlight = null;
        this.scheduleCheckpoint();
      });
      this.inFlight = { controller, done };
    }, delayMs);
    this.debounceTimer.unref?.();
  }

  private async runCheckpoint(signal: AbortSignal, fastPathAttempt: boolean): Promise<void> {
    if (!this.isStillActiveContext()) {
      this.lateFramesBlockedCount += 1;
      this.publishTimeline();
      return;
    }
    const generation = this.writeGeneration;
    const checkpointDirtyPaths = new Set(this.dirtyPaths);
    this.dirtyPaths.clear();

    const snapshot = await captureWorkspaceSnapshot(this.workspaceDir, this.lastObservedFiles, signal);
    signal.throwIfAborted();
    this.lastObservedFiles = snapshot.files;

    const entryFinger = snapshot.files.get(ENTRY_SCRIPT_REL_PATH);
    let currentEntrySemanticDigest: string | null = this.baselineEntrySemanticDigest;
    let entrySemanticallyChangedFromBaseline = false;
    let entrySemanticallyChangedFromLastGood = false;
    if (entryFinger) {
      if (entryFinger.sha256Hex !== this.baselineEntryFileHash || this.baselineEntrySemanticDigest === null) {
        currentEntrySemanticDigest = await this.readEntrySemanticDigest(entryFinger.sha256Hex, signal);
        signal.throwIfAborted();
      }
      if (currentEntrySemanticDigest !== null) {
        entrySemanticallyChangedFromBaseline =
          this.baselineEntrySemanticDigest === null ||
          currentEntrySemanticDigest !== this.baselineEntrySemanticDigest;
        entrySemanticallyChangedFromLastGood =
          this.lastGoodEntrySemanticDigest === null ||
          currentEntrySemanticDigest !== this.lastGoodEntrySemanticDigest;
      }
    }

    if (entrySemanticallyChangedFromBaseline && this.firstCoordinatedEntryWriteAtMs === null) {
      this.firstCoordinatedEntryWriteAtMs = performance.now();
      this.firstCoordinatedWriteTool = this.lastCoordinatedWriteTool ?? "coordinated_write";
      this.publishTimeline();
    }

    const canAutoProbe =
      this.autoProbeEnabled &&
      !this.uncoordinatedWrites &&
      Boolean(this.baselineDigest) &&
      snapshot.digest !== this.lastProbedDigest;
    const changedFiles = canAutoProbe ? diffChangedPaths(this.lastGoodFiles, snapshot.files) : [];

    // Before first preview on a blank revision-0 project, never waste a compile or emit a false
    // first-playable milestone for untouched blank `src/main.ts` when only off-screen modules changed.
    const isBlankUntouchedEntry =
      !this.firstEntryPreviewSucceeded &&
      this.expectedRevision === 0 &&
      this.ctx.project.skeletonId === "blank" &&
      !entrySemanticallyChangedFromBaseline;

    // Skip no-op whitespace/comment-only edits when only `src/main.ts` changed.
    const isCommentOnlyEntryTouch =
      changedFiles.length === 1 &&
      changedFiles[0] === ENTRY_SCRIPT_REL_PATH &&
      !entrySemanticallyChangedFromLastGood;

    const shouldProbe = canAutoProbe && changedFiles.length > 0 && !isBlankUntouchedEntry && !isCommentOnlyEntryTouch;
    const prioritizeFirstEntryBuild =
      shouldProbe &&
      !this.firstEntryPreviewSucceeded &&
      entrySemanticallyChangedFromBaseline;

    if (fastPathAttempt) {
      this.firstEntryFastProbeAttempted = true;
    }

    if (prioritizeFirstEntryBuild) {
      this.usedFirstEntryFastPath = true;
      const retainCandidate = this.beginCandidate?.();
      if (retainCandidate) {
        await this.executeSingleProbe(
          snapshot,
          changedFiles,
          signal,
          generation,
          retainCandidate,
          currentEntrySemanticDigest,
        );
      }
      signal.throwIfAborted();
      await this.extractAndEmitAssetBubbles(snapshot.files, signal);
      return;
    }

    await this.extractAndEmitAssetBubbles(snapshot.files, signal);
    signal.throwIfAborted();
    if (!shouldProbe) {
      if (canAutoProbe && (isBlankUntouchedEntry || isCommentOnlyEntryTouch)) {
        this.lastProbedDigest = snapshot.digest;
      }
      if (checkpointDirtyPaths.size > 0 && !this.isStillActiveContext()) {
        this.lateFramesBlockedCount += 1;
        this.publishTimeline();
      }
      return;
    }
    const retainCandidate = this.beginCandidate?.();
    if (!retainCandidate) return;
    await this.executeSingleProbe(
      snapshot,
      changedFiles,
      signal,
      generation,
      retainCandidate,
      currentEntrySemanticDigest,
    );
  }

  private async executeSingleProbe(
    snapshot: WorkspaceSnapshot,
    changedFiles: readonly string[],
    probeSignal: AbortSignal,
    generation: number,
    retainCandidate: (candidate: BuiltInteractiveCandidate) => string | null,
    entrySemanticDigest: string | null,
  ): Promise<void> {
    const cappedChangedFiles = changedFiles.slice(0, 12).map((rel) => truncateText(rel, 260));
    this.emitEvent({
      type: "live_preview_building",
      probeState: "probing",
      message: "正在刷新实时画面...",
      ...(cappedChangedFiles.length > 0 ? { changedFiles: cappedChangedFiles } : {}),
      keepingLastGood: this.lastGoodDigestRef.value !== null,
      timestamp: new Date().toISOString(),
    });

    let tmpBase: string | undefined;
    let retainedByHost = false;
    const startedAt = Date.now();
    const isFirstCompile = this.firstCompileStartAtMs === null;
    try {
      probeSignal.throwIfAborted();
      tmpBase = await mkdtemp(path.join(os.tmpdir(), "pm-live-growth-"));
      const workCopy = path.join(tmpBase, "work");
      const outDir = path.join(tmpBase, "out");
      await copyTrackedWorkspace(this.workspaceDir, workCopy, probeSignal);
      const copiedDigest = await this.ctx.store.computeSourceDigest(workCopy, probeSignal);
      const afterCopy = await captureWorkspaceSnapshot(this.workspaceDir, snapshot.files, probeSignal);
      if (copiedDigest !== snapshot.digest || afterCopy.digest !== snapshot.digest ||
          generation !== this.writeGeneration) return;
      await this.prepareSnapshot?.(workCopy);
      await this.ctx.engine.prepareCandidateWorkspace?.(workCopy);
      probeSignal.throwIfAborted();

      if (isFirstCompile) {
        this.firstCompileStartAtMs = performance.now();
      }
      this.totalCompilesStarted += 1;
      this.publishTimeline();

      const compiled = await this.host.compilationCache.validateAndBuildWithReceipt(
        this.ctx.engine,
        workCopy,
        outDir,
        { timeoutMs: 30_000, signal: probeSignal },
      );
      if (isFirstCompile && this.firstCompileFinishAtMs === null) {
        this.firstCompileFinishAtMs = performance.now();
        this.firstCompileOk = Boolean(compiled.validation.ok && compiled.artifact);
        this.publishTimeline();
      }
      if (probeSignal.aborted || !this.isStillActiveContext()) {
        this.lateFramesBlockedCount += 1;
        this.publishTimeline();
        return;
      }
      const latest = await captureWorkspaceSnapshot(this.workspaceDir, afterCopy.files, probeSignal);
      if (latest.digest !== snapshot.digest || generation !== this.writeGeneration || !this.isStillActiveContext()) {
        if (!this.isStillActiveContext()) {
          this.lateFramesBlockedCount += 1;
          this.publishTimeline();
        }
        return;
      }
      probeSignal.throwIfAborted();

      this.lastProbedDigest = snapshot.digest;
      const buildDurationMs = Math.max(0, Math.round(Date.now() - startedAt));

      if (!compiled.validation.ok || !compiled.artifact) {
        this.emitEvent({
          type: "live_preview_building",
          probeState: "editing_in_progress",
          message: "正在编写多文件改动...",
          ...(cappedChangedFiles.length > 0 ? { changedFiles: cappedChangedFiles } : {}),
          keepingLastGood: this.lastGoodDigestRef.value !== null,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const artifact = compiled.artifact;
      await rm(workCopy, { recursive: true, force: true });
      probeSignal.throwIfAborted();
      if (artifact.artifactDigestHex === this.lastGoodDigestRef.value) {
        this.lastGoodFiles = new Map(snapshot.files);
        if (entrySemanticDigest !== null) this.lastGoodEntrySemanticDigest = entrySemanticDigest;
        return;
      }

      if (!this.isStillActiveContext()) {
        this.lateFramesBlockedCount += 1;
        this.publishTimeline();
        return;
      }
      const policy = this.ctx.ledger.getProjectPolicy(this.ctx.project.projectId);
      const seed = policy?.profile.defaultSeed;
      const sceneId = policy?.profile.defaultSceneId;
      const candidateId = retainCandidate({
        artifact,
        tmpDir: tmpBase,
        ...(seed !== undefined ? { seed } : {}),
        ...(sceneId ? { sceneId } : {}),
      });
      if (!candidateId) {
        this.lateFramesBlockedCount += 1;
        this.publishTimeline();
        return;
      }
      retainedByHost = true;

      this.milestoneCounter.value += 1;
      const milestoneIndex = this.milestoneCounter.value;
      this.lastGoodDigestRef.value = artifact.artifactDigestHex;
      this.lastGoodFiles = new Map(snapshot.files);
      if (entrySemanticDigest !== null) this.lastGoodEntrySemanticDigest = entrySemanticDigest;
      this.firstEntryPreviewSucceeded = true;

      if (this.candidateReadyAtMs === null) {
        this.candidateReadyAtMs = performance.now();
        this.candidateReadyWallMs = Date.now();
        this.candidateId = candidateId;
        this.candidateArtifactDigestHex = artifact.artifactDigestHex;
      }
      this.publishTimeline();

      const classification = classifyLiveGrowthChange({
        expectedRevision: this.expectedRevision,
        milestoneIndex,
        changedFiles,
      });

      this.emitEvent({
        type: "live_preview_updated",
        candidateId,
        artifactDigestHex: artifact.artifactDigestHex,
        milestoneIndex,
        stageKind: classification.stageKind,
        badgeLabel: classification.badgeLabel,
        milestoneLabel: classification.milestoneLabel,
        changedFiles: cappedChangedFiles,
        buildDurationMs,
        ...(compiled.receipt.sourceRev ? { buildTiming: {
          sourceRev: compiled.receipt.sourceRev,
          cacheHit: compiled.cacheHit,
          materializeDurationMs: compiled.materializeDurationMs,
          ...(!compiled.cacheHit && artifact.bundleDurationMs !== undefined ? { bundleDurationMs: artifact.bundleDurationMs } : {}),
        } } : {}),
        muteByDefault: true,
        timestamp: new Date().toISOString(),
      });
    } catch {
      if (probeSignal.aborted || !this.isStillActiveContext()) {
        this.lateFramesBlockedCount += 1;
        this.publishTimeline();
        return;
      }
      if (isFirstCompile && this.firstCompileStartAtMs !== null && this.firstCompileFinishAtMs === null) {
        this.firstCompileFinishAtMs = performance.now();
        this.firstCompileOk = false;
        this.publishTimeline();
      }
      this.emitEvent({
        type: "live_preview_building",
        probeState: "editing_in_progress",
        message: "正在编写多文件改动...",
        ...(cappedChangedFiles.length > 0 ? { changedFiles: cappedChangedFiles } : {}),
        keepingLastGood: this.lastGoodDigestRef.value !== null,
        timestamp: new Date().toISOString(),
      });
    } finally {
      if (tmpBase && !retainedByHost) {
        await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private async extractAndEmitAssetBubbles(
    files: ReadonlyMap<string, WorkspaceFileFinger>,
    signal: AbortSignal,
  ): Promise<void> {
    const ops = createRestrictedWorkspaceOps(this.workspaceDir);
    for (const [relPath, finger] of files) {
      signal.throwIfAborted();
      if (this.emittedAssetHashes.get(relPath) === finger.sha256Hex) continue;

      const isImage = IMAGE_ASSET_RE.test(relPath);
      const isGlb = GLB_ASSET_RE.test(relPath);
      const isVfx = VFX_RECIPE_RE.test(relPath);
      const isAudio = AUDIO_BUBBLE_RE.test(relPath);
      if (!isImage && !isGlb && !isVfx && !isAudio) continue;
      const contentId = `${path.posix.extname(relPath).toLowerCase()}:${finger.sha256Hex}`;
      if (this.emittedMediaContent.has(contentId)) continue;

      try {
        const limit = isImage ? MAX_IMAGE_PREVIEW_BYTES : isGlb ? MAX_GLB_PREVIEW_BYTES
          : isVfx ? VFX_RECIPE_LIMITS.maxJsonBytes : MAX_AUDIO_PREVIEW_BYTES;
        const bytes = await ops.readBytes(relPath, { maxFileBytes: limit, signal });
        if (sha256Hex(bytes) !== finger.sha256Hex) continue;
        const bubble = await this.buildAssetBubble(bytes, relPath, { isImage, isGlb, isVfx, isAudio }, signal);
        signal.throwIfAborted();
        if (!bubble) continue;
        const mediaRef = this.turnToken ? this.media.retain(relPath, bytes, finger.sha256Hex) : undefined;
        if (isAudio && !mediaRef) continue;
        this.emittedAssetHashes.set(relPath, finger.sha256Hex);
        if (this.emittedMediaContent.size >= 128) {
          const oldest = this.emittedMediaContent.values().next().value;
          if (oldest !== undefined) this.emittedMediaContent.delete(oldest);
        }
        this.emittedMediaContent.add(contentId);
        this.emitEvent({ type: "live_growth_bubble", bubble: { ...bubble, ...(mediaRef ? { mediaRef } : {}) } });
      } catch {
        // Ignore transient/incomplete mid-write asset files; next scan retries cleanly once written.
      }
    }
  }

  private async buildAssetBubble(
    buf: Buffer,
    relPath: string,
    kindFlags: { isImage: boolean; isGlb: boolean; isVfx: boolean; isAudio: boolean },
    signal: AbortSignal,
  ): Promise<LiveGrowthBubblePayload | null> {
    const basename = path.posix.basename(relPath);
    const nowIso = new Date().toISOString();

    if (kindFlags.isImage) {
      const probed = probeImageBytes(buf, { stillOnly: true });
      let thumbnailDataUrl: string | undefined;
      if (buf.byteLength <= MAX_INLINE_BUBBLE_IMAGE_BYTES) {
        const candidateUrl = `data:${probed.mediaType};base64,${buf.toString("base64")}`;
        if (candidateUrl.length <= MAX_INLINE_BUBBLE_IMAGE_DATA_URL_CHARS) {
          thumbnailDataUrl = candidateUrl;
        }
      }
      return {
        bubbleId: randomUUID(),
        kind: "image",
        title: "新贴图已生成",
        subtitle: truncateText(`${basename} · ${probed.width}×${probed.height}`, 160),
        relPath: truncateText(relPath, 512),
        mimeType: probed.mediaType,
        ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
        timestamp: nowIso,
      };
    }

    if (kindFlags.isGlb) {
      const report = await inspectGlbBufferAsync(buf, { signal });
      const triangles = Math.max(0, Math.round(report.triangleCount));
      const meshes = Math.max(0, Math.round(report.meshCount));
      const animations = Math.max(0, Math.round(report.animationCount));
      const bytes = Math.max(0, Math.round(report.fileBytes));
      return {
        bubbleId: randomUUID(),
        kind: "model3d",
        title: "新 3D 模型已生成",
        subtitle: truncateText(`${basename} · ${formatTriangleCount(triangles)}`, 160),
        relPath: truncateText(relPath, 512),
        mimeType: "model/gltf-binary",
        model3dSummary: { triangles, meshes, animations, bytes },
        timestamp: nowIso,
      };
    }

    if (kindFlags.isVfx) {
      const summary = summarizeVfxRecipeJson(relPath, buf.toString("utf8"));
      if (!summary) return null;
      return {
        bubbleId: randomUUID(),
        kind: "vfx",
        title: "新特效已生成",
        subtitle: truncateText(`${summary.name ?? summary.recipeId} · ${summary.layerCount} 图层`, 160),
        relPath: truncateText(relPath, 512),
        mimeType: "application/json",
        vfxSummary: {
          recipeId: summary.recipeId,
          ...(summary.surfaceMode ? { surfaceMode: summary.surfaceMode } : {}),
          layerCount: summary.layerCount,
          palette: summary.palette,
        },
        timestamp: nowIso,
      };
    }

    if (kindFlags.isAudio) {
      const ext = path.posix.extname(relPath).toLowerCase();
      const valid =
        ext === ".wav"
          ? hasWavChunks(buf)
          : ext === ".mp3"
            ? hasMp3Header(buf)
            : ext === ".ogg"
              ? hasOggPage(buf)
              : false;
      if (!valid) return null;

      const mimeType = ext === ".wav" ? "audio/wav" : ext === ".mp3" ? "audio/mpeg" : "audio/ogg";
      const durationSec = ext === ".wav" ? parseWavDurationSec(buf) : probeAudioAsset(buf)?.durationSec;
      const isMusic = BGM_FILENAME_RE.test(basename);
      const durationLabel =
        durationSec !== undefined && Number.isFinite(durationSec)
          ? ` · ${durationSec.toFixed(1)}s`
          : "";
      return {
        bubbleId: randomUUID(),
        kind: isMusic ? "audio_music" : "audio_sfx",
        title: isMusic ? "背景音乐已生成 · 可试听" : "音频已生成 · 可试听",
        subtitle: truncateText(`${basename}${durationLabel} · ${ext.slice(1).toUpperCase()}`, 160),
        relPath: truncateText(relPath, 512),
        mimeType,
        ...(durationSec !== undefined && Number.isFinite(durationSec) && durationSec >= 0
          ? { durationSec }
          : {}),
        timestamp: nowIso,
      };
    }

    return null;
  }
}
