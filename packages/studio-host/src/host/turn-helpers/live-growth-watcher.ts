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
  sha256FileStreaming,
  sha256Hex,
} from "@pressmake/protocol/node";
import {
  copyTrackedWorkspace,
  createRestrictedWorkspaceOps,
  inspectGlbInWorkspace,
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
  MAX_IMAGE_PREVIEW_BYTES,
  type BuiltInteractiveCandidate,
  type OpenProjectSession,
  type StudioHostOpsContext,
} from "../types.js";

export const FAST_LIVE_GROWTH_ENGINES = new Set<string>(["three-3d", "phaser-2d"]);
export const DEFAULT_LIVE_GROWTH_DEBOUNCE_MS = 500;
export const DEFAULT_LIVE_GROWTH_POLL_INTERVAL_MS = 1500;
export const MAX_INLINE_BUBBLE_IMAGE_BYTES = 220 * 1024;
export const MAX_INLINE_BUBBLE_IMAGE_DATA_URL_CHARS = 320_000;
export const MAX_INLINE_BUBBLE_AUDIO_BYTES = 384 * 1024;
export const MAX_INLINE_BUBBLE_AUDIO_DATA_URL_CHARS = 720_000;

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

export interface ClassifyLiveGrowthInput {
  readonly expectedRevision: number;
  readonly milestoneIndex: number;
  readonly changedFiles: readonly string[];
  readonly afterPlaytestPass?: boolean;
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
  if (input.afterPlaytestPass) {
    return {
      stageKind: "polish",
      badgeLabel: "✨ 实机试玩通过 · 可试玩",
      milestoneLabel: "成品打磨",
    };
  }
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
      milestoneLabel: "换上3D角色",
    };
  }
  if (changed.some((rel) => ASSETS_IMAGE_CHANGED_RE.test(rel))) {
    return {
      stageKind: "model3d",
      badgeLabel: "✨ 新贴图已生成 · 可查看",
      milestoneLabel: "换上美术素材",
    };
  }
  if (changed.some((rel) => VFX_RECIPE_RE.test(rel))) {
    return {
      stageKind: "vfx_audio",
      badgeLabel: "✨ 新特效已生成 · 可查看",
      milestoneLabel: "接入技能特效",
    };
  }
  const audioPaths = changed.filter((rel) => ASSETS_AUDIO_CHANGED_RE.test(rel));
  if (audioPaths.length > 0) {
    return {
      stageKind: "vfx_audio",
      badgeLabel: "✨ 音频已生成 · 可试听",
      milestoneLabel: "接入特效音效",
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
    const st = await lstat(full, { bigint: true }).catch(() => null);
    if (!st || !st.isFile() || st.isSymbolicLink()) continue;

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
      const hashed = await sha256FileStreaming(full, signal).catch(() => null);
      if (!hashed) continue;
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
  readonly prepareSnapshot?: (workspaceDir: string) => Promise<void>;
  readonly retainCandidate?: (candidate: BuiltInteractiveCandidate) => string | null;
  readonly signal?: AbortSignal;
  readonly debounceMs?: number;
  readonly pollIntervalMs?: number;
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
  private readonly host: StudioHostOpsContext;
  private readonly ctx: OpenProjectSession;
  private readonly workspaceDir: string;
  private readonly attemptId: string;
  private readonly expectedRevision: number;
  private readonly turnToken?: string;
  private readonly prepareSnapshot?: (workspaceDir: string) => Promise<void>;
  private readonly retainCandidate?: (candidate: BuiltInteractiveCandidate) => string | null;
  private readonly signal?: AbortSignal;
  private readonly debounceMs: number;
  private readonly pollIntervalMs: number;
  private readonly autoProbeEnabled: boolean;
  private readonly milestoneCounter: { value: number };
  private readonly lastGoodDigestRef: { value: string | null };

  private baselineDigest = "";
  private lastObservedFiles = new Map<string, WorkspaceFileFinger>();
  private lastGoodFiles = new Map<string, WorkspaceFileFinger>();
  private lastProbedDigest = "";
  private readonly emittedAssetHashes = new Map<string, string>();
  private readonly emittedScreenshotDigests = new Set<string>();

  private pendingPlaytestPass = false;
  private started = false;
  private stopped = false;
  private fenced = false;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private scanPromise: Promise<void> | null = null;
  private scanQueued = false;
  private inFlightProbe: {
    controller: AbortController;
    promise: Promise<void>;
    fingerprint: string;
  } | null = null;
  private pendingRescanAfterProbe = false;

  constructor(options: LiveGrowthWatcherOptions) {
    this.host = options.host;
    this.ctx = options.ctx;
    this.workspaceDir = options.workspaceDir;
    this.attemptId = options.attemptId;
    this.expectedRevision = options.expectedRevision;
    if (options.turnToken !== undefined) this.turnToken = options.turnToken;
    if (options.prepareSnapshot) this.prepareSnapshot = options.prepareSnapshot;
    if (options.retainCandidate) this.retainCandidate = options.retainCandidate;
    if (options.signal) this.signal = options.signal;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_LIVE_GROWTH_DEBOUNCE_MS);
    this.pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_LIVE_GROWTH_POLL_INTERVAL_MS);
    this.autoProbeEnabled = FAST_LIVE_GROWTH_ENGINES.has(options.ctx.project.engineId);
    this.milestoneCounter = options.milestoneCounter ?? { value: 0 };
    this.lastGoodDigestRef = options.lastGoodDigestRef ?? { value: null };
  }

  async start(): Promise<void> {
    if (this.started || this.stopped || this.signal?.aborted) return;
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

    if (!this.stopped && !this.signal?.aborted && this.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        if (this.stopped || this.signal?.aborted) return;
        this.notifyWorkspaceActivity();
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }
  }

  handleRuntimeEvent(event: RuntimeEvent): void {
    if (this.stopped || this.signal?.aborted) return;
    if (event.type === "tool_finished" || event.type === "asset_generated") {
      this.notifyWorkspaceActivity();
    }
  }

  notifyWorkspaceActivity(): void {
    if (!this.started || this.stopped || this.signal?.aborted) return;
    if (this.scanPromise) {
      this.scanQueued = true;
      return;
    }
    this.scanPromise = this.runScanLoop().finally(() => {
      this.scanPromise = null;
    });
  }

  markPlaytestPassed(): void {
    if (!this.isStillActiveContext()) return;
    this.pendingPlaytestPass = true;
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
    this.fenced = true;
    this.stopped = true;
    this.scanQueued = false;
    this.pendingRescanAfterProbe = false;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const probe = this.inFlightProbe;
    if (probe && !probe.controller.signal.aborted) {
      probe.controller.abort(Object.assign(new Error("LiveGrowthWatcher fenced"), { name: "AbortError" }));
    }
  }

  async stop(): Promise<void> {
    this.fence();
    const probe = this.inFlightProbe;
    await Promise.allSettled([
      ...(this.scanPromise ? [this.scanPromise] : []),
      ...(probe ? [probe.promise] : []),
    ]);
  }

  private isStillActiveContext(): boolean {
    if (this.fenced || this.stopped || this.signal?.aborted) return false;
    if (typeof this.host.getActiveProject === "function") {
      if (this.host.getActiveProject() !== this.ctx) return false;
    }
    if (this.host.closingProjects?.has(this.ctx)) return false;
    if (typeof this.host.getActiveTurnCtx === "function") {
      const activeTurn = this.host.getActiveTurnCtx();
      if (!activeTurn) return false;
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

  private async runScanLoop(): Promise<void> {
    do {
      this.scanQueued = false;
      if (this.stopped || this.signal?.aborted) return;
      try {
        const snapshot = await captureWorkspaceSnapshot(
          this.workspaceDir,
          this.lastObservedFiles,
          this.signal,
        );
        if (this.stopped || this.signal?.aborted) return;
        this.lastObservedFiles = new Map(snapshot.files);

        await this.extractAndEmitAssetBubbles(snapshot.files);
        if (this.stopped || this.signal?.aborted) return;

        if (!this.autoProbeEnabled) continue;

        const differsFromProbed = snapshot.digest !== this.lastProbedDigest;
        const differsFromUnchangedBaseline =
          this.milestoneCounter.value > 0 || snapshot.digest !== this.baselineDigest;
        if (!differsFromProbed || !differsFromUnchangedBaseline) continue;

        if (this.inFlightProbe && this.inFlightProbe.fingerprint !== snapshot.digest) {
          this.pendingRescanAfterProbe = true;
          if (!this.inFlightProbe.controller.signal.aborted) {
            this.inFlightProbe.controller.abort(
              Object.assign(new Error("Superseded by newer workspace edit"), { name: "AbortError" }),
            );
          }
        }
        this.scheduleDebouncedProbe();
      } catch {
        // Never allow live-growth background inspection to disrupt an active turn.
      }
    } while (this.scanQueued && !this.stopped && !this.signal?.aborted);
  }

  private scheduleDebouncedProbe(): void {
    if (this.stopped || this.signal?.aborted || !this.autoProbeEnabled) return;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.triggerProbe();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private async triggerProbe(): Promise<void> {
    if (this.stopped || this.signal?.aborted || !this.autoProbeEnabled) return;
    if (this.inFlightProbe) {
      this.pendingRescanAfterProbe = true;
      return;
    }

    let snapshot: WorkspaceSnapshot;
    try {
      snapshot = await captureWorkspaceSnapshot(
        this.workspaceDir,
        this.lastObservedFiles,
        this.signal,
      );
    } catch {
      return;
    }
    if (this.stopped || this.signal?.aborted) return;
    this.lastObservedFiles = new Map(snapshot.files);

    const differsFromProbed = snapshot.digest !== this.lastProbedDigest;
    const differsFromUnchangedBaseline =
      this.milestoneCounter.value > 0 || snapshot.digest !== this.baselineDigest;
    if (!differsFromProbed || !differsFromUnchangedBaseline) return;

    const changedFiles = diffChangedPaths(this.lastGoodFiles, snapshot.files);
    if (changedFiles.length === 0 && this.milestoneCounter.value === 0) return;

    const controller = new AbortController();
    const probeSignal = this.signal
      ? AbortSignal.any([this.signal, controller.signal])
      : controller.signal;

    const run = this.executeSingleProbe(snapshot, changedFiles, probeSignal);
    const tracked = { controller, promise: run, fingerprint: snapshot.digest };
    this.inFlightProbe = tracked;
    try {
      await run;
    } finally {
      if (this.inFlightProbe === tracked) {
        this.inFlightProbe = null;
      }
      if (this.pendingRescanAfterProbe && !this.stopped && !this.signal?.aborted) {
        this.pendingRescanAfterProbe = false;
        this.scheduleDebouncedProbe();
      }
    }
  }

  private async executeSingleProbe(
    snapshot: WorkspaceSnapshot,
    changedFiles: readonly string[],
    probeSignal: AbortSignal,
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
      if (artifact.artifactDigestHex === this.lastGoodDigestRef.value) {
        this.lastGoodFiles = new Map(snapshot.files);
        return;
      }

      if (!this.isStillActiveContext()) return;
      const policy = this.ctx.ledger.getProjectPolicy(this.ctx.project.projectId);
      const seed = policy?.profile.defaultSeed;
      const sceneId = policy?.profile.defaultSceneId;
      const candidateId = this.retainCandidate?.({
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
        afterPlaytestPass: this.pendingPlaytestPass,
      });
      this.pendingPlaytestPass = false;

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
        muteByDefault: true,
        timestamp: new Date().toISOString(),
      });
    } catch {
      if (probeSignal.aborted || this.stopped || this.signal?.aborted) return;
      this.lastProbedDigest = snapshot.digest;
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
  ): Promise<void> {
    const ops = createRestrictedWorkspaceOps(this.workspaceDir);
    for (const [relPath, finger] of files) {
      if (this.stopped || this.signal?.aborted) return;
      if (this.emittedAssetHashes.get(relPath) === finger.sha256Hex) continue;

      const isImage = IMAGE_ASSET_RE.test(relPath);
      const isGlb = GLB_ASSET_RE.test(relPath);
      const isVfx = VFX_RECIPE_RE.test(relPath);
      const isAudio = AUDIO_BUBBLE_RE.test(relPath);
      if (!isImage && !isGlb && !isVfx && !isAudio) continue;

      try {
        const bubble = await this.buildAssetBubble(ops, relPath, { isImage, isGlb, isVfx, isAudio });
        if (!bubble) continue;
        this.emittedAssetHashes.set(relPath, finger.sha256Hex);
        this.emitEvent({ type: "live_growth_bubble", bubble });
      } catch {
        // Ignore transient/incomplete mid-write asset files; next scan retries cleanly once written.
      }
    }
  }

  private async buildAssetBubble(
    ops: ReturnType<typeof createRestrictedWorkspaceOps>,
    relPath: string,
    kindFlags: { isImage: boolean; isGlb: boolean; isVfx: boolean; isAudio: boolean },
  ): Promise<LiveGrowthBubblePayload | null> {
    const basename = path.posix.basename(relPath);
    const nowIso = new Date().toISOString();

    if (kindFlags.isImage) {
      const buf = await ops.readBytes(relPath, { maxFileBytes: MAX_IMAGE_PREVIEW_BYTES });
      const probed = probeImageBytes(buf);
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
      const report = await inspectGlbInWorkspace(this.workspaceDir, relPath);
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
      const buf = await ops.readBytes(relPath, { maxFileBytes: VFX_RECIPE_LIMITS.maxJsonBytes });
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
      const buf = await ops.readBytes(relPath, { maxFileBytes: MAX_AUDIO_PREVIEW_BYTES });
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
      let audioDataUrl: string | undefined;
      if (buf.byteLength <= MAX_INLINE_BUBBLE_AUDIO_BYTES) {
        const candidateUrl = `data:${mimeType};base64,${buf.toString("base64")}`;
        if (candidateUrl.length <= MAX_INLINE_BUBBLE_AUDIO_DATA_URL_CHARS) {
          audioDataUrl = candidateUrl;
        }
      }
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
        ...(audioDataUrl ? { audioDataUrl } : {}),
        timestamp: nowIso,
      };
    }

    return null;
  }
}
