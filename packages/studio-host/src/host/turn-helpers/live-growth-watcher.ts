import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
export const MAX_INLINE_BUBBLE_IMAGE_BYTES = 220 * 1024;
export const MAX_INLINE_BUBBLE_IMAGE_DATA_URL_CHARS = 320_000;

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
const WRITE_TOOL_RE = /^(?:write(?:_file)?|edit(?:_file)?|multi_?edit|apply_?patch|file_?change|generate_image|choose_imagegen|pressmake_(?:asset|audio|tuning|update_tuning_config|update_design_constraints|apply_art_recipe))$/i;
const UNCOORDINATED_WRITE_TOOL_RE = /^(?:bash|shell|exec_command|command_execution|commandExecution)$/i;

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
  private readonly autoProbeEnabled: boolean;
  private readonly milestoneCounter: { value: number };
  private readonly lastGoodDigestRef: { value: string | null };

  private baselineDigest = "";
  private lastObservedFiles = new Map<string, WorkspaceFileFinger>();
  private lastGoodFiles = new Map<string, WorkspaceFileFinger>();
  private lastProbedDigest = "";
  private readonly emittedAssetHashes = new Map<string, string>();
  private readonly emittedMediaContent = new Set<string>();
  private readonly emittedScreenshotDigests = new Set<string>();

  private started = false;
  private writeGeneration = 0;
  private uncoordinatedWrites = false;
  private readonly writeCalls = new Set<string>();
  private foregroundVerifications = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: { controller: AbortController; done: Promise<void> } | null = null;
  private checkpointQueued = false;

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
    this.autoProbeEnabled = FAST_LIVE_GROWTH_ENGINES.has(options.ctx.project.engineId);
    this.milestoneCounter = options.milestoneCounter ?? { value: 0 };
    this.lastGoodDigestRef = options.lastGoodDigestRef ?? { value: null };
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
      for (const [rel, finger] of baseline.files) {
        this.emittedAssetHashes.set(rel, finger.sha256Hex);
      }
    } catch {
      // Never block or fail a turn if initial baseline capture hits an abort or transient error.
    }

  }

  handleRuntimeEvent(event: RuntimeEvent): void {
    if (!this.started || this.signal.aborted || event.attemptId !== this.attemptId) return;
    if (event.type === "tool_started") {
      const uncoordinated = UNCOORDINATED_WRITE_TOOL_RE.test(event.toolName);
      if (uncoordinated || WRITE_TOOL_RE.test(event.toolName)) {
        this.uncoordinatedWrites ||= uncoordinated;
        this.writeCalls.add(event.callId);
        this.invalidateProbe();
      }
    } else if (event.type === "tool_finished") {
      const tracked = this.writeCalls.delete(event.callId);
      const uncoordinated = UNCOORDINATED_WRITE_TOOL_RE.test(event.toolName);
      this.uncoordinatedWrites ||= uncoordinated;
      if (tracked || uncoordinated || (event.ok && WRITE_TOOL_RE.test(event.toolName))) {
        this.invalidateProbe();
        this.checkpointQueued = true;
        this.scheduleCheckpoint();
      }
    } else if (event.type === "asset_generated") {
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
    this.media.fence();
    this.lifetime.abort();
    this.checkpointQueued = false;
    this.invalidateProbe();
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

  private emitEvent(event: LiveGrowthEvent): void {
    if (!this.isStillActiveContext()) return;
    this.host.emit(event, this.attemptId, this.turnToken);
  }

  private scheduleCheckpoint(): void {
    if (!this.checkpointQueued || this.signal.aborted || this.inFlight || this.writeCalls.size ||
        this.foregroundVerifications || this.debounceTimer !== null) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.checkpointQueued = false;
      const controller = new AbortController();
      const signal = AbortSignal.any([this.signal, controller.signal]);
      const done = this.runCheckpoint(signal).catch(() => {
        // Unstable files stay out of the preview until the next write checkpoint.
      }).finally(() => {
        this.inFlight = null;
        this.scheduleCheckpoint();
      });
      this.inFlight = { controller, done };
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private async runCheckpoint(signal: AbortSignal): Promise<void> {
    if (!this.isStillActiveContext()) return;
    const generation = this.writeGeneration;
    const snapshot = await captureWorkspaceSnapshot(this.workspaceDir, this.lastObservedFiles, signal);
    signal.throwIfAborted();
    this.lastObservedFiles = snapshot.files;
    await this.extractAndEmitAssetBubbles(snapshot.files, signal);
    signal.throwIfAborted();
    if (!this.autoProbeEnabled || this.uncoordinatedWrites || !this.baselineDigest ||
        snapshot.digest === this.lastProbedDigest) return;
    const changedFiles = diffChangedPaths(this.lastGoodFiles, snapshot.files);
    if (changedFiles.length === 0) return;
    const retainCandidate = this.beginCandidate?.();
    if (!retainCandidate) return;
    await this.executeSingleProbe(snapshot, changedFiles, signal, generation, retainCandidate);
  }

  private async executeSingleProbe(
    snapshot: WorkspaceSnapshot,
    changedFiles: readonly string[],
    probeSignal: AbortSignal,
    generation: number,
    retainCandidate: (candidate: BuiltInteractiveCandidate) => string | null,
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

      const compiled = await this.host.compilationCache.validateAndBuildWithReceipt(
        this.ctx.engine,
        workCopy,
        outDir,
        { timeoutMs: 30_000, signal: probeSignal },
      );
      probeSignal.throwIfAborted();
      if (!this.isStillActiveContext()) return;
      const latest = await captureWorkspaceSnapshot(this.workspaceDir, afterCopy.files, probeSignal);
      if (latest.digest !== snapshot.digest || generation !== this.writeGeneration || !this.isStillActiveContext()) return;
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
        return;
      }

      if (!this.isStillActiveContext()) return;
      const policy = this.ctx.ledger.getProjectPolicy(this.ctx.project.projectId);
      const seed = policy?.profile.defaultSeed;
      const sceneId = policy?.profile.defaultSceneId;
      const candidateId = retainCandidate({
        artifact,
        tmpDir: tmpBase,
        ...(seed !== undefined ? { seed } : {}),
        ...(sceneId ? { sceneId } : {}),
      });
      if (!candidateId) return;
      retainedByHost = true;

      this.milestoneCounter.value += 1;
      const milestoneIndex = this.milestoneCounter.value;
      this.lastGoodDigestRef.value = artifact.artifactDigestHex;
      this.lastGoodFiles = new Map(snapshot.files);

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
      if (probeSignal.aborted || !this.isStillActiveContext()) return;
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
