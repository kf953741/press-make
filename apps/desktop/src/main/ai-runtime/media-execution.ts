import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  AudioProviderPreExecutionError,
  BUILTIN_AUDIO_LABEL_ZH,
  DEFAULT_ELEVENLABS_SFX_MODEL,
  DEFAULT_MAX_AUDIO_RATE_LIMIT_RETRIES,
  DEFAULT_MAX_AUDIO_RETRY_AFTER_MS,
  DEFAULT_MINIMAX_VOICE_ID,
  DEFAULT_VOXA_MODEL,
  ElevenLabsPreExecutionError,
  FalAudioJobFailedError,
  MAX_EXTERNAL_AUDIO_BYTES,
  MediaGenerationHttpError,
  PROCEDURAL_AUDIO_PROVIDER_ID,
  assertAmbientLoopFallbackAuthorized,
  assertMediaWaitBudget,
  audioCapabilityLabelZh,
  claimModel3dSubmission,
  classifyAudioProviderError,
  deriveAudioFallbackSubKey,
  estimateAudioBudgetSummary,
  executeClaimedModel3dSubmission,
  formatAmbientLoopFallbackBadge,
  formatAudioExternalPendingNotice,
  formatAudioProviderDetailedUnavailableNotice,
  formatAudioProviderUnavailableNotice,
  formatAudioUnknownOutcomeNotice,
  formatBuiltinPreviewCompletedBadge,
  formatBuiltinPreviewPendingNotice,
  formatExternalAudioVerifiedBadge,
  generateImageViaProtocol,
  generateImageWithCodex,
  generateMusicViaProtocol,
  generateSfxViaProtocol,
  generateSpeechViaProtocol,
  isLoopbackBaseUrl,
  isProceduralAudioProviderId,
  matchesModel3dResumeEndpoint,
  normalizeVoxa3dModelId,
  redactAudioDiagnostics,
  redactMediaProviderText,
  redactSecrets,
  resolveAudioIntentPolicy,
  resolveAudioProviderDisplayName,
  resolveMediaCapabilitiesStatus,
  resolveMusicFailureRecoveryPlan,
  resolveVoxa3dFriendlyStatus,
  resumeFalAudioQueue,
  resumeModel3dWithJournal,
  sanitizeAudioReceipt,
  sanitizeRemoteJobId,
  type AudioCapability,
  type AudioFallbackKind,
  type AudioIntentReasonCode,
  type AudioProvenanceReceipt,
  type AudioProviderErrorClassification,
  type AudioProviderErrorCode,
  type ProceduralAudioConsent,
  type FalSfxRequest,
  type BackgroundMediaJobSnapshot,
  type HostToolSurface,
  type MediaJobSettledClassification,
  type Model3dProviderConfig,
  type Voxa3dTaskPhase,
} from "@pressmake/agent";
import {
  MediaJobConflictError,
  MediaJobFingerprintMismatchError,
  type MediaJobJournal,
  assertNoSymlinkPath,
  classifyModel3dAssetTier,
  createRestrictedWorkspaceOps,
  ensureGlbDracoDecoderReady,
  resolveModel3dTargetPolycount,
  syncDir,
} from "@pressmake/core";
import { computeCanonicalFingerprint, probeAudioAsset, sha256Hex } from "@pressmake/protocol/node";
import {
  AUDIO_ASSET_EXTENSIONS,
  AudioAssetMediaTypeSchema,
  MAX_MEDIA_FILE_BYTES,
  MAX_MODEL3D_FILE_BYTES,
  MediaOperationIdSchema,
  migrateBuiltinImageModelRef,
  Model3dGenerationRequestSchema,
  MusicGenerationRequestSchema,
  SfxGenerationRequestSchema,
  SfxGenerationResultSchema,
  TtsGenerationResultSchema,
  type AiSettings,
  type AudioAssetGenerationOutcome,
  type ImageAssetGenerationOutcome,
  type MediaAssetOperationResult,
  type MediaCapabilitiesStatus,
  type MediaJobRecord,
  type MediaOperationKind,
  type Model3dGenerationOutcome,
  type ProviderCatalogEntry,
  type SfxGenerationResult,
  type SpeechAssetGenerationOutcome,
} from "@pressmake/protocol";
import { withSafeMediaDiagnostics } from "./probe-and-diagnostics.js";
import {
  AudioIntentNoticeLedger,
  projectAudioIntentNotice,
  type AudioIntentNotice,
} from "./audio-intent-notice.js";
import type {
  MainAudioGenerationOutcome,
  MainImageGenRequest,
  MainImageGenResult,
  MainModel3dGenRequest,
  MainMusicGenRequest,
  MainSfxGenRequest,
  MainTtsGenRequest,
  MainTtsGenResult,
  MediaExecutionHost,
} from "./types.js";

function audioWithBudget(result: AudioAssetGenerationOutcome, decoded?: Buffer): MainAudioGenerationOutcome {
  if (result.outcome !== "completed") return result;
  const bytes = decoded ?? Buffer.from(result.bytesBase64, "base64");
  return { ...result, budget: estimateAudioBudgetSummary(bytes, result.mediaType, result.durationSec) };
}

// The trusted Workbench uses this operation ID to carry the selected origin through
// the existing IPC schema. Resolve the origin within the project and capability in Main.
const BUILTIN_PREVIEW_PREFIX = "builtin-preview-";
const BUILTIN_PREVIEW_ID = /^builtin-preview-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})-([0-9a-f]{64})$/;
const AMBIENT_LOOP_PREFIX = "ambient-loop-";
const AMBIENT_LOOP_ID = /^ambient-loop-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})-([0-9a-f]{64})$/;
const MAX_AUDIO_FAILURE_RECEIPT_BYTES = 8 * 1024;
const builtinPreviewOriginDigest = (originId: string): string => sha256Hex(Buffer.from(originId));

function withAudioSourceBadge(notice: AudioIntentNotice): AudioIntentNotice {
  return notice.receipt.fallbackKind === "ambient_loop" ? { ...notice, badgeLabel: "连续氛围声" } : notice;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    const err = new Error("Audio generation cancelled");
    err.name = "AbortError";
    return Promise.reject(err);
  }
  if (!(ms > 0)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Audio generation cancelled");
      err.name = "AbortError";
      reject(err);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface DesktopAudioExecutionOptions {
  waitBudgetMs?: number;
  noticeScope?: string;
  /** Explicit user acceptance of one alternate-model submission on confirmed model denial. */
  acceptModelFallback?: boolean;
  /** Override max bounded HTTP 429 Retry-After retries on the same request (default 1). */
  maxRateLimitRetries?: number;
  /** Override max Retry-After wait cap in ms (default 5000). */
  maxRetryAfterMs?: number;
}

const pendingAudioCopy = (capability: AudioCapability, provider: string, providerName: string, submitted: boolean) =>
  isProceduralAudioProviderId(provider)
    ? formatBuiltinPreviewPendingNotice(capability)
    : submitted
      ? formatAudioExternalPendingNotice(providerName)
      : `正在请求 ${providerName} 生成${audioCapabilityLabelZh(capability)}。`;

function makeAudioPending(
  snapshot: BackgroundMediaJobSnapshot,
  meta?: {
    projectId: string;
    capability: AudioCapability;
    requestedProvider: string;
    requestedModel?: string;
    sessionId?: string;
    attemptId?: string;
    providerName?: string;
    secrets?: readonly string[];
    originExternalProvider?: string;
    originExternalOperationId?: string;
    fallbackKind?: AudioFallbackKind;
  },
): MainAudioGenerationOutcome {
  const secrets = meta?.secrets ?? [];
  const providerName = meta?.providerName ?? resolveAudioProviderDisplayName(snapshot.provider);
  const sanitizedRemoteJobId = sanitizeRemoteJobId(snapshot.providerJobId, secrets);
  const userNotice = redactAudioDiagnostics(
    meta?.fallbackKind === "ambient_loop"
      ? `正在请求 ${providerName} 生成连续氛围声（音效循环）。`
      : pendingAudioCopy(meta?.capability ?? "sfx", snapshot.provider, providerName, Boolean(sanitizedRemoteJobId)),
    secrets,
  );
  const provenance = meta
    ? sanitizeAudioReceipt(
        {
          projectId: meta.projectId,
          ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
          ...(meta.attemptId ? { attemptId: meta.attemptId } : {}),
          operationId: snapshot.operationId,
          capability: meta.capability,
          requestedProvider: meta.requestedProvider,
          ...(meta.requestedModel ? { requestedModel: meta.requestedModel } : {}),
          actualProvider: snapshot.provider,
          actualModel: snapshot.model,
          actualSource: isProceduralAudioProviderId(snapshot.provider) ? "built-in" : "external",
          state: "pending",
          reasonCode: "remote_pending",
          ...(sanitizedRemoteJobId ? { sanitizedRemoteJobId } : {}),
          ...(meta.originExternalProvider ? { originExternalProvider: meta.originExternalProvider } : {}),
          ...(meta.originExternalOperationId ? { originExternalOperationId: meta.originExternalOperationId } : {}),
          ...(meta.fallbackKind ? { fallbackKind: meta.fallbackKind } : {}),
          userNotice,
        },
        secrets,
      )
    : undefined;
  return {
    outcome: "pending",
    provider: redactAudioDiagnostics(snapshot.provider, secrets),
    model: redactAudioDiagnostics(snapshot.model, secrets),
    jobId: snapshot.jobId,
    ...(sanitizedRemoteJobId ? { providerJobId: sanitizedRemoteJobId } : {}),
    elapsedMs: snapshot.elapsedMs,
    reasonCode: "remote_pending",
    userNotice,
    canOfferBuiltinPreview: !isProceduralAudioProviderId(snapshot.provider),
    ...(provenance ? { provenance } : {}),
  };
}

function artifactFilename(job: MediaJobRecord, contentHash: string, mediaType: string): string {
  const audio = AudioAssetMediaTypeSchema.safeParse(mediaType);
  const ext = audio.success
    ? AUDIO_ASSET_EXTENSIONS[audio.data]
    : mediaType === "model/gltf-binary" ? ".glb"
      : mediaType === "image/png" ? ".png"
        : mediaType === "image/jpeg" ? ".jpg"
          : mediaType === "image/webp" ? ".webp"
            : null;
  if (!ext) throw new Error("Unsupported media artifact type");
  return job.jobId + "-" + contentHash + ext;
}

function classifyMediaOutcome(outcome: { outcome: string; errorMessage?: string }): MediaJobSettledClassification | null {
  if (outcome.outcome === "completed") return { outcome: "completed" };
  if (outcome.outcome === "failed") {
    return { outcome: "failed", ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}) };
  }
  if (outcome.outcome === "unknown_outcome") {
    return { outcome: "unknown_outcome", ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}) };
  }
  return null;
}

function makeModel3dPending(snapshot: BackgroundMediaJobSnapshot): Model3dGenerationOutcome {
  const { operationId: _operationId, ...pending } = snapshot;
  return { outcome: "pending", ...pending };
}

function isConfirmedNotExecutedMediaError(err: unknown): boolean {
  return (
    (err instanceof MediaGenerationHttpError && [400, 401, 403, 422].includes(err.httpStatus)) ||
    err instanceof ElevenLabsPreExecutionError ||
    err instanceof AudioProviderPreExecutionError
  );
}

const AUDIO_ARTIFACT_SAVE_FAILURE: AudioProviderErrorClassification = {
  reasonCode: "provider_error",
  confirmedNotExecuted: false,
  safeDiagnostic: "provider audio received but local artifact could not be recorded",
};

function maxArtifactBytesForKind(kind: MediaOperationKind): number {
  if (kind === "model3d") return MAX_MODEL3D_FILE_BYTES;
  if (kind === "speech" || kind === "sfx" || kind === "music") return MAX_EXTERNAL_AUDIO_BYTES;
  return MAX_MEDIA_FILE_BYTES;
}

export class DesktopMediaExecutor {
  private readonly model3dStageByJobId = new Map<string, { phase: Voxa3dTaskPhase; stageMessage: string }>();
  private readonly audioNoticeLedger: AudioIntentNoticeLedger;

  constructor(private readonly host: MediaExecutionHost) {
    const noticePath = path.join(path.dirname(this.host.artifactCacheRoot()), "audio-intent-notices.json");
    this.audioNoticeLedger = new AudioIntentNoticeLedger(noticePath);
  }

  getAudioIntentNotices(projectId: string, opts?: { capability?: AudioCapability; limit?: number }): AudioIntentNotice[] {
    return this.audioNoticeLedger.listForProject(projectId, opts).map(withAudioSourceBadge);
  }

  getAudioIntentNoticeForOperation(
    projectId: string,
    capability: AudioCapability,
    operationId: string,
  ): AudioIntentNotice | null {
    const notice = this.audioNoticeLedger.getLatestForOperation(projectId, capability, operationId);
    return notice && withAudioSourceBadge(notice);
  }

  assertAgentCanResumeAudioOperation(projectId: string, kind: AudioCapability, operationId: string): void {
    const receipt = this.getAudioIntentNoticeForOperation(projectId, kind, operationId)?.receipt;
    if (operationId.startsWith(BUILTIN_PREVIEW_PREFIX) || operationId.startsWith(AMBIENT_LOOP_PREFIX) ||
        receipt?.fallbackKind === "ambient_loop" || receipt?.fallbackKind === "builtin_preview") {
      throw new Error("试听或替代音频可在音频工坊中查看和采用。");
    }
  }

  private recordAudioProvenanceNotice(params: {
    receipt: AudioProvenanceReceipt;
    canOfferBuiltinPreview?: boolean;
    providers?: readonly ProviderCatalogEntry[];
    secrets?: readonly string[];
  }): AudioIntentNotice {
    const notice = projectAudioIntentNotice(params);
    return withAudioSourceBadge(this.audioNoticeLedger.record(notice).notice);
  }

  private mediaJobJournalFilePath(): string {
    return path.join(path.dirname(this.host.artifactCacheRoot()), "media-jobs.sqlite");
  }

  private peekExistingAudioJournalJob(
    projectId: string,
    kind: AudioCapability,
    operationId: string,
  ): MediaJobRecord | null {
    if (!existsSync(this.mediaJobJournalFilePath())) return null;
    return this.host.getOrOpenMediaJobJournal().getJobByOperationId(projectId, kind, operationId);
  }

  private findPreviewOrigin(projectId: string, kind: AudioCapability, originDigest: string) {
    if (existsSync(this.mediaJobJournalFilePath())) {
      const job = this.host.getOrOpenMediaJobJournal().listJobs({ projectId, kind })
        .find((entry) => builtinPreviewOriginDigest(entry.idempotencyKey) === originDigest);
      if (job) {
        return job.status !== "completed" && !isProceduralAudioProviderId(job.providerId)
          ? { originExternalOperationId: job.idempotencyKey, originExternalProvider: job.providerId }
          : undefined;
      }
    }
    const notice = this.audioNoticeLedger.listForProject(projectId, { capability: kind })
      .findLast((entry) => builtinPreviewOriginDigest(entry.operationId) === originDigest);
    return notice?.actualSource === "external" && notice.canOfferBuiltinPreview && notice.state !== "verified"
      ? { originExternalOperationId: notice.operationId, originExternalProvider: notice.requestedProvider }
      : undefined;
  }

  private audioFailureReceiptRoot(): string {
    return path.join(path.dirname(this.host.artifactCacheRoot()), "audio-failure-receipts");
  }

  private async recordAudioJobFailure(
    journal: MediaJobJournal,
    job: MediaJobRecord,
    confirmedNotExecuted: boolean,
    notice: Parameters<DesktopMediaExecutor["recordAudioProvenanceNotice"]>[0],
  ): Promise<MediaJobRecord> {
    const { receipt } = notice;
    const failure = {
      errorMessage: `${receipt.userNotice} (${receipt.safeDiagnostic})`,
      expectedVersion: job.version,
    };
    // Use the journal captured before dispatch so cancelled work can settle during shutdown.
    const settled = receipt.state === "failed"
      ? journal.recordFailed(job.jobId, { ...failure, confirmedNotExecuted })
      : journal.recordUnknownOutcome(job.jobId, failure);
    this.recordAudioProvenanceNotice(notice);
    const root = this.audioFailureReceiptRoot();
    try {
      await assertNoSymlinkPath(root, { leaf: "directory", allowMissing: true });
      if (await mkdir(root, { recursive: true, mode: 0o700 })) await syncDir(path.dirname(root));
      await createRestrictedWorkspaceOps(root).writeBytes(
        `${job.jobId}.json`,
        Buffer.from(JSON.stringify({ version: settled.version, receipt })),
        { maxFileBytes: MAX_AUDIO_FAILURE_RECEIPT_BYTES },
      );
      await syncDir(root);
    } catch {
      // The journal still records the billing outcome if the diagnostic file cannot be written.
    }
    return settled;
  }

  private async readAudioFailureReceipt(job: MediaJobRecord): Promise<AudioProvenanceReceipt | undefined> {
    if (job.status !== "failed" && job.status !== "unknown_outcome") return undefined;
    try {
      const root = this.audioFailureReceiptRoot();
      await assertNoSymlinkPath(root, { leaf: "directory" });
      const bytes = await createRestrictedWorkspaceOps(root).readBytes(
        `${job.jobId}.json`, { maxFileBytes: MAX_AUDIO_FAILURE_RECEIPT_BYTES },
      );
      const { version, receipt } = JSON.parse(Buffer.from(bytes).toString("utf8")) as {
        version: number;
        receipt: AudioProvenanceReceipt;
      };
      if (version === job.version && receipt.projectId === job.projectId && receipt.capability === job.kind &&
          receipt.operationId === job.idempotencyKey && receipt.state === job.status) return sanitizeAudioReceipt(receipt);
    } catch {
      // Older jobs may only have a receipt in the notice history.
    }
    return undefined;
  }

  private findExistingModelFallbackSubJob(
    root: MediaJobRecord,
  ): MediaJobRecord | null {
    if (root.kind !== "music" || root.status !== "failed" || !root.confirmedNotExecuted) return null;
    const journal = this.host.getOrOpenMediaJobJournal();
    return journal.listJobs({ projectId: root.projectId, kind: "music", providerId: root.providerId })
      .find((entry) => entry.providerAccountId === root.providerAccountId && entry.model !== root.model &&
        entry.idempotencyKey === deriveAudioFallbackSubKey(root.idempotencyKey, "model", entry.model)) ?? null;
  }

  private buildModel3dPending(snapshot: BackgroundMediaJobSnapshot): Model3dGenerationOutcome {
    const base = makeModel3dPending(snapshot);
    const liveStage = this.model3dStageByJobId.get(snapshot.jobId);
    if (liveStage) {
      return Object.assign({}, base, liveStage) as Model3dGenerationOutcome;
    }
    try {
      const job = this.host.getOrOpenMediaJobJournal().getJob(snapshot.jobId);
      if (job?.model3dResume?.protocol !== "voxa-3d-mcp" && job?.providerId !== "voxa3d") return base;
      const rigStage = job?.checkpoint?.rigStage;
      const stageWarning =
        rigStage?.startsWith("remesh_") ? "正在优化模型面数" :
        rigStage?.startsWith("rig_") ? "正在自动绑定骨骼" :
        rigStage?.startsWith("animation_") ? "正在生成角色动作" :
        undefined;
      const hasExportStarted = Boolean(job?.checkpoint?.voxaExportId || job?.checkpoint?.voxaExportStarted);
      const inferred = resolveVoxa3dFriendlyStatus({
        status: job?.status === "queued" ? "queued" : snapshot.providerJobId ? "running" : "pending",
        hasExportStarted,
        ...(stageWarning ? { warning: stageWarning } : {}),
        ...(snapshot.progressPct !== undefined ? { progressPct: snapshot.progressPct } : {}),
      });
      return Object.assign({}, base, {
        phase: inferred.phase,
        stageMessage: inferred.hint,
      }) as Model3dGenerationOutcome;
    } catch {
      return base;
    }
  }

  private recordModel3dStageFromPoll(
    job: MediaJobRecord,
    poll: { status: string; progressPct?: number | undefined; warning?: string | undefined },
  ): void {
    if (job.model3dResume?.protocol !== "voxa-3d-mcp" && job.providerId !== "voxa3d") return;
    const friendly = resolveVoxa3dFriendlyStatus({
      status: poll.status,
      ...(poll.progressPct !== undefined ? { progressPct: poll.progressPct } : {}),
      ...(poll.warning !== undefined ? { warning: poll.warning } : {}),
      hasExportStarted: Boolean(job.checkpoint?.voxaExportId || job.checkpoint?.voxaExportStarted),
    });
    this.model3dStageByJobId.set(job.jobId, {
      phase: friendly.phase,
      stageMessage: friendly.hint,
    });
  }

  private async persistMediaArtifact({
    job, bytes, mediaType, contentHash,
  }: { job: MediaJobRecord; bytes: Uint8Array; mediaType: string; contentHash: string }): Promise<string> {
    const maxBytes = maxArtifactBytesForKind(job.kind);
    if (bytes.byteLength === 0 || bytes.byteLength > maxBytes || sha256Hex(bytes) !== contentHash) {
      throw new Error("Media artifact failed size or SHA-256 verification");
    }
    const root = this.host.artifactCacheRoot();
    await assertNoSymlinkPath(root, { leaf: "directory", allowMissing: true });
    const createdRoot = await mkdir(root, { recursive: true, mode: 0o700 });
    if (createdRoot) await syncDir(path.dirname(root));
    await assertNoSymlinkPath(root, { leaf: "directory" });
    const filename = artifactFilename(job, contentHash, mediaType);
    await createRestrictedWorkspaceOps(root).writeBytes(filename, bytes, { maxFileBytes: maxBytes });
    await syncDir(root);
    return path.join(root, filename);
  }

  private async readPersistedMediaArtifact(job: MediaJobRecord): Promise<Buffer> {
    if (!job.contentHash || !job.mediaType) throw new Error("The media operation has no verified artifact");
    const root = this.host.artifactCacheRoot();
    const filename = artifactFilename(job, job.contentHash, job.mediaType);
    if (job.localPath !== path.join(root, filename)) throw new Error("The cached media artifact has an invalid path");
    await assertNoSymlinkPath(root, { leaf: "directory" });
    const maxBytes = maxArtifactBytesForKind(job.kind);
    const bytes = await createRestrictedWorkspaceOps(root).readBytes(filename, { maxFileBytes: maxBytes });
    if (!bytes.byteLength || sha256Hex(bytes) !== job.contentHash) {
      throw new Error("The cached media artifact failed SHA-256 verification");
    }
    return bytes;
  }

  private mediaArtifactOptions() {
    return {
      journal: this.host.getOrOpenMediaJobJournal(),
      persistArtifact: this.persistMediaArtifact.bind(this),
      readPersistedArtifact: this.readPersistedMediaArtifact.bind(this),
    };
  }

  formatCrossTurnMediaReceipts(projectId: string, toolSurface: HostToolSurface): string {
    try {
      const journal = this.host.getOrOpenMediaJobJournal();
      const jobs = journal.listJobs({ projectId, limit: 16 });
      const now = Date.now();
      const recentWindowMs = 30 * 60_000;
      const relevant = jobs.filter((job) => {
        if (job.status === "queued" || job.status === "claimed" || job.status === "submitted") return true;
        if (job.status === "unknown_outcome" && job.providerJobId) return true;
        if (job.collectionOptions?.outputPath) {
          const updatedAtMs = Date.parse(job.updatedAt);
          return Number.isFinite(updatedAtMs) && now - updatedAtMs <= recentWindowMs;
        }
        return false;
      });
      const audioNotices = this.audioNoticeLedger.listForProject(projectId, { limit: 6 }).filter(
        (item) => item.state === "failed" || item.state === "unknown_outcome" || item.state === "pending",
      );
      if (relevant.length === 0 && audioNotices.length === 0) return "";
      const lines = [
        "[Background Media Receipts for Current Project]",
        "Existing background/recent media operations recorded in PressMake host journal (reuse operationId via resume_media; do NOT resubmit duplicates):",
      ];
      for (const job of relevant.slice(0, 8)) {
        const out = job.collectionOptions?.outputPath
          ? `, outputPath=${JSON.stringify(job.collectionOptions.outputPath)}`
          : ", outputPath=<new workspace path matching the media format>";
        const resumeHint =
          toolSurface === "legacy"
            ? `pressmake_resume_media_operation(kind="${job.kind}", operationId="${job.idempotencyKey}"${out}, waitSeconds=0)`
            : `pressmake_asset(action="resume_media", kind="${job.kind}", operationId="${job.idempotencyKey}"${out}, waitSeconds=0)`;
        const audioPolicyNote =
          (job.kind === "sfx" || job.kind === "music") && !isProceduralAudioProviderId(job.providerId)
            ? " [DO NOT replace with pressmake-procedural/audio.procedural]"
            : "";
        const line = `- [${job.status}] ${job.kind}${out} (${job.providerId}/${job.model}) -> ${resumeHint}${audioPolicyNote}`;
        lines.push(job.kind === "sfx" || job.kind === "music" ? redactAudioDiagnostics(line) : line);
      }
      for (const notice of audioNotices) {
        if (relevant.some((job) => job.kind === notice.capability && job.idempotencyKey === notice.operationId)) {
          continue;
        }
        lines.push(
          `- [${notice.state}] ${notice.capability} operationId=${JSON.stringify(notice.operationId)} (${notice.requestedProvider}): ${notice.message} [DO NOT silently replace with built-in procedural audio]`,
        );
      }
      return lines.join("\n");
    } catch {
      return "";
    }
  }

  private resolveTargetImageProvider(
    settings: AiSettings,
    caps: MediaCapabilitiesStatus,
    requestedProviderId?: string,
    requestedModelId?: string,
  ): { provider: ProviderCatalogEntry; modelId: string } {
    const providersById = new Map(caps.providers.map((p) => [p.id, p]));
    const cleanProviderId = requestedProviderId?.trim() || undefined;
    const cleanModelId = requestedModelId?.trim() || undefined;
    const effectiveModelId = (provider: ProviderCatalogEntry, modelId: string) =>
      provider.builtIn ? migrateBuiltinImageModelRef({ providerId: provider.id, modelId }, settings).ref.modelId : modelId;

    if (cleanProviderId) {
      const provider = providersById.get(cleanProviderId);
      if (!provider) {
        throw new Error(`未找到生图服务商 "${cleanProviderId}"，请先在「设置 → 服务商」中添加。`);
      }
      if (!provider.capabilities.includes("image") || !provider.imageProtocol) {
        throw new Error(`服务商「${provider.displayName}」不支持图片生成能力。`);
      }
      if (
        !provider.connected ||
        !provider.enabled ||
        (provider.id === "codex-cli" && !settings.codex.imageGenerationEnabled)
      ) {
        throw new Error(
          `服务商「${provider.displayName}」尚未连接或已停用，请先在「设置 → 服务商」中检查配置。`,
        );
      }
      const modelId = cleanModelId || provider.imageModels[0] || "";
      if (!modelId) {
        throw new Error(`服务商「${provider.displayName}」未配置可用生图模型 ID，请先在设置中填写。`);
      }
      return { provider, modelId: effectiveModelId(provider, modelId) };
    }

    if (cleanModelId) {
      const matched = caps.availableModels.image.find((m) => m.modelId === cleanModelId);
      if (matched) {
        const provider = providersById.get(matched.providerId);
        if (provider) return { provider, modelId: matched.modelId };
      }
    }

    const configuredImage = caps.configuredDefaults.image;
    if (configuredImage) {
      const configuredProvider = providersById.get(configuredImage.providerId);
      const configuredReady = Boolean(
        configuredProvider &&
          configuredProvider.connected &&
          configuredProvider.enabled &&
          configuredProvider.imageProtocol &&
          (configuredProvider.id !== "codex-cli" || settings.codex.imageGenerationEnabled),
      );
      if (configuredReady && configuredProvider) {
        return {
          provider: configuredProvider,
          modelId: effectiveModelId(configuredProvider, cleanModelId || configuredImage.modelId || configuredProvider.imageModels[0] || ""),
        };
      }
    }

    if (caps.resolvedDefaults.image) {
      const resolvedProvider = providersById.get(caps.resolvedDefaults.image.providerId);
      if (resolvedProvider) {
        return {
          provider: resolvedProvider,
          modelId: effectiveModelId(resolvedProvider, cleanModelId || caps.resolvedDefaults.image.modelId),
        };
      }
    }

    throw new Error(
      "尚未连接支持图片生成的服务商：请先在「设置 → 服务商」连接支持图片能力的服务商（如 OpenAI、Google Gemini、OpenRouter、本机 Codex 或自定义生图网关）。",
    );
  }

  private resolveTargetSpeechProvider(
    caps: MediaCapabilitiesStatus,
    requestedProviderId?: string,
    requestedModelId?: string,
  ): { provider: ProviderCatalogEntry; modelId: string } {
    const providersById = new Map(caps.providers.map((p) => [p.id, p]));
    const cleanProviderId = requestedProviderId?.trim() || undefined;
    const cleanModelId = requestedModelId?.trim() || undefined;

    if (cleanProviderId) {
      const provider = providersById.get(cleanProviderId);
      if (!provider) {
        throw new Error(`未找到配音服务商 "${cleanProviderId}"，请先在「设置 → 服务商」中添加。`);
      }
      if (!provider.capabilities.includes("speech") || !provider.speechProtocol) {
        throw new Error(`服务商「${provider.displayName}」不支持语音合成（配音）能力。`);
      }
      if (!provider.connected || !provider.enabled) {
        throw new Error(
          `服务商「${provider.displayName}」尚未连接或已停用，请先在「设置 → 服务商」中检查配置。`,
        );
      }
      const modelId = cleanModelId || provider.speechModels[0] || "";
      if (!modelId) {
        throw new Error(`服务商「${provider.displayName}」未配置可用配音模型 ID，请先在设置中填写。`);
      }
      return { provider, modelId };
    }

    if (cleanModelId) {
      const matched = caps.availableModels.speech.find((m) => m.modelId === cleanModelId);
      if (matched) {
        const provider = providersById.get(matched.providerId);
        if (provider) return { provider, modelId: matched.modelId };
      }
    }

    const configuredSpeech = caps.configuredDefaults.speech;
    if (configuredSpeech) {
      const configuredProvider = providersById.get(configuredSpeech.providerId);
      if (
        configuredProvider &&
        configuredProvider.connected &&
        configuredProvider.enabled &&
        configuredProvider.speechProtocol
      ) {
        return {
          provider: configuredProvider,
          modelId: cleanModelId || configuredSpeech.modelId || configuredProvider.speechModels[0] || "",
        };
      }
    }

    if (caps.resolvedDefaults.speech) {
      const resolvedProvider = providersById.get(caps.resolvedDefaults.speech.providerId);
      if (resolvedProvider) {
        return {
          provider: resolvedProvider,
          modelId: cleanModelId || caps.resolvedDefaults.speech.modelId,
        };
      }
    }

    throw new Error(
      "尚未连接支持配音的服务商：请先在「设置 → 服务商」连接支持语音合成能力的服务商（如 OpenAI、Google Gemini、ElevenLabs、MiniMax 音频或自定义 TTS 网关）。",
    );
  }

  private resolveTargetModel3dProvider(
    caps: MediaCapabilitiesStatus,
    requestedProviderId?: string,
    requestedModelId?: string,
  ): { provider: ProviderCatalogEntry; modelId: string } {
    const providersById = new Map(caps.providers.map((p) => [p.id, p]));
    const cleanProviderId = requestedProviderId?.trim() || undefined;
    const cleanModelId = requestedModelId?.trim() || undefined;
    if (cleanProviderId) {
      const provider = providersById.get(cleanProviderId);
      if (!provider || !provider.model3dProtocol) {
        throw new Error(`服务商「${cleanProviderId}」不支持 3D 模型生成能力。`);
      }
      if (!provider.connected || !provider.enabled) {
        throw new Error(`服务商「${provider.displayName}」未连接或已禁用。`);
      }
      const fallbackModel =
        provider.model3dProtocol === "voxa-3d-mcp"
          ? DEFAULT_VOXA_MODEL
          : provider.model3dProtocol === "meshy-3d"
            ? "meshy-6"
            : "v3.0-20250812";
      const normalizedModel =
        cleanModelId && provider.model3dProtocol === "voxa-3d-mcp"
          ? normalizeVoxa3dModelId(cleanModelId)
          : cleanModelId;
      return { provider, modelId: normalizedModel || provider.model3dModels[0] || fallbackModel };
    }
    const def = caps.resolvedDefaults.model3d ?? caps.availableModels.model3d[0];
    if (def) {
      const provider = providersById.get(def.providerId);
      if (provider && provider.model3dProtocol) {
        const normalizedModel =
          cleanModelId && provider.model3dProtocol === "voxa-3d-mcp"
            ? normalizeVoxa3dModelId(cleanModelId)
            : cleanModelId;
        return { provider, modelId: normalizedModel || def.modelId };
      }
    }
    throw new Error("尚未连接支持 3D 生成的服务商：请先在「设置 → 服务商」配置 Voxa 3D (MCP)、Tripo 3D 或 Meshy API Key。");
  }

  private async readImageJob(job: MediaJobRecord): Promise<ImageAssetGenerationOutcome> {
    const provider = job.providerId;
    const model = job.model;
    if (job.status !== "completed") {
      if (job.status === "failed") {
        return {
          outcome: "failed",
          provider,
          model,
          retryable: job.confirmedNotExecuted,
          errorMessage: job.errorMessage ?? "Image generation failed",
          ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
        };
      }
      if (job.status === "unknown_outcome") {
        return {
          outcome: "unknown_outcome",
          provider,
          model,
          errorMessage: job.errorMessage ?? "Image generation outcome is pending reconciliation",
          ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
        };
      }
      return {
        outcome: "pending",
        provider,
        model,
        jobId: job.jobId,
        ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
      };
    }
    const bytes = await this.readPersistedMediaArtifact(job);
    const meta = JSON.parse(job.resultJson ?? "{}") as {
      appliedArtDirection?: boolean;
      transparentBackground?: boolean;
    };
    const mediaType =
      job.mediaType === "image/jpeg" || job.mediaType === "image/webp" ? job.mediaType : "image/png";
    return {
      outcome: "completed",
      bytesBase64: bytes.toString("base64"),
      mediaType,
      provider,
      model,
      costUsd: job.costUsd,
      ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
      ...(meta.appliedArtDirection !== undefined ? { appliedArtDirection: meta.appliedArtDirection } : {}),
      ...(meta.transparentBackground !== undefined ? { transparentBackground: meta.transparentBackground } : {}),
    };
  }

  private async readSpeechJob(job: MediaJobRecord): Promise<SpeechAssetGenerationOutcome> {
    const provider = job.providerId;
    const model = job.model;
    if (job.status !== "completed") {
      if (job.status === "failed") {
        return {
          outcome: "failed",
          provider,
          model,
          retryable: job.confirmedNotExecuted,
          errorMessage: job.errorMessage ?? "Speech synthesis failed",
          ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
        };
      }
      if (job.status === "unknown_outcome") {
        return {
          outcome: "unknown_outcome",
          provider,
          model,
          errorMessage: job.errorMessage ?? "Speech synthesis outcome is pending reconciliation",
          ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
        };
      }
      return {
        outcome: "pending",
        provider,
        model,
        jobId: job.jobId,
        ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
      };
    }
    const bytes = await this.readPersistedMediaArtifact(job);
    const meta = JSON.parse(job.resultJson ?? "{}") as {
      voice?: string;
      sampleRate?: number;
      durationSec?: number;
    };
    const parsed = TtsGenerationResultSchema.parse({
      provider,
      model,
      voice: meta.voice || "default",
      mediaType: job.mediaType,
      costUsd: job.costUsd,
      bytesBase64: bytes.toString("base64"),
      sampleRate: meta.sampleRate ?? 24000,
      durationSec: meta.durationSec ?? 0,
    });
    return {
      outcome: "completed",
      ...parsed,
      ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
    };
  }

  private async readAudioJob(
    job: MediaJobRecord,
    opts?: {
      secrets?: readonly string[];
      providers?: readonly ProviderCatalogEntry[];
      fallbackReasonCode?: AudioIntentReasonCode;
    },
  ): Promise<MainAudioGenerationOutcome> {
    const secrets = opts?.secrets ?? [];
    const provider = redactAudioDiagnostics(job.providerId, secrets);
    const model = redactAudioDiagnostics(job.model, secrets);
    const capability: AudioCapability = job.kind === "music" ? "music" : "sfx";
    const isBuiltin = isProceduralAudioProviderId(provider);
    const providerName = resolveAudioProviderDisplayName(provider, opts?.providers);
    const persistedNotice = this.audioNoticeLedger.getLatestForOperation(job.projectId, capability, job.idempotencyKey);
    const safeRemoteJobId = sanitizeRemoteJobId(job.providerJobId, secrets);

    if (job.status !== "completed") {
      const outcome = job.status === "failed" || job.status === "unknown_outcome" ? job.status : "pending";
      const receiptState =
        outcome === "failed" ? "failed" : outcome === "unknown_outcome" ? "unknown_outcome" : "pending";
      const storedReceipt = await this.readAudioFailureReceipt(job) ??
        (persistedNotice?.state === receiptState ? persistedNotice.receipt : undefined);
      const reasonCode: AudioIntentReasonCode =
        opts?.fallbackReasonCode ??
        storedReceipt?.reasonCode ??
        (outcome === "pending"
          ? "remote_pending"
          : outcome === "unknown_outcome"
            ? "remote_unknown_outcome"
            : classifyAudioProviderError(new Error(job.errorMessage ?? ""), secrets).reasonCode);
      const rawNotice =
        storedReceipt?.userNotice ??
        (outcome === "pending"
          ? pendingAudioCopy(capability, provider, providerName, Boolean(safeRemoteJobId))
          : outcome === "unknown_outcome"
            ? formatAudioUnknownOutcomeNotice(providerName)
            : isBuiltin
              ? `内置${audioCapabilityLabelZh(capability)}生成失败，请重试。`
              : formatAudioProviderUnavailableNotice(providerName, capability));
      const userNotice = redactAudioDiagnostics(rawNotice, secrets);
      const provenance = sanitizeAudioReceipt(
        {
          ...(storedReceipt ?? {}),
          projectId: job.projectId,
          operationId: job.idempotencyKey,
          capability,
          requestedProvider: storedReceipt?.requestedProvider ?? provider,
          requestedModel: storedReceipt?.requestedModel ?? model,
          actualProvider: provider,
          actualModel: model,
          actualSource: isBuiltin ? "built-in" : "external",
          state: receiptState,
          reasonCode,
          ...(safeRemoteJobId ? { sanitizedRemoteJobId: safeRemoteJobId } : {}),
          userNotice,
        },
        secrets,
      );
      return {
        outcome,
        provider,
        model,
        jobId: job.jobId,
        ...(safeRemoteJobId ? { providerJobId: safeRemoteJobId } : {}),
        ...(outcome === "pending" ? {} : { errorMessage: userNotice }),
        ...(job.status === "failed" ? { retryable: job.confirmedNotExecuted } : {}),
        reasonCode,
        userNotice,
        canOfferBuiltinPreview: !isBuiltin,
        provenance,
      };
    }
    const bytes = await this.readPersistedMediaArtifact(job);
    const decoded = probeAudioAsset(bytes);
    if (!decoded || decoded.mediaType !== job.mediaType || !(decoded.durationSec > 0)) {
      throw new Error("The cached audio artifact failed format verification");
    }
    const metadata = JSON.parse(job.resultJson ?? "{}") as {
      provenance?: AudioProvenanceReceipt;
    };
    const result = SfxGenerationResultSchema.parse({
      provider,
      model,
      mediaType: job.mediaType,
      costUsd: job.costUsd,
      bytesBase64: bytes.toString("base64"),
      sampleRate: decoded.sampleRate,
      durationSec: decoded.durationSec,
    });
    const contentHash = job.contentHash ?? sha256Hex(bytes);
    const storedProv = metadata.provenance ?? (persistedNotice?.state === "verified" || persistedNotice?.state === "fallback_preview"
      ? persistedNotice.receipt
      : undefined);
    const isAmbientLoop =
      storedProv?.fallbackKind === "ambient_loop" || storedProv?.reasonCode === "ok_ambient_loop_fallback";
    const isFallbackPreview =
      isAmbientLoop ||
      storedProv?.state === "fallback_preview" ||
      (isBuiltin && Boolean(storedProv?.originExternalProvider));
    const originName = storedProv?.originExternalProvider
      ? resolveAudioProviderDisplayName(storedProv.originExternalProvider, opts?.providers)
      : undefined;
    const defaultUserNotice = isAmbientLoop
      ? formatAmbientLoopFallbackBadge(originName ?? providerName)
      : isBuiltin
        ? isFallbackPreview
          ? formatBuiltinPreviewCompletedBadge(originName)
          : BUILTIN_AUDIO_LABEL_ZH
        : formatExternalAudioVerifiedBadge(providerName, { durationSec: result.durationSec, model });
    const reasonCode: AudioIntentReasonCode =
      storedProv?.reasonCode ??
      (isAmbientLoop
        ? "ok_ambient_loop_fallback"
        : isBuiltin
          ? (isFallbackPreview ? "ok_builtin_preview" : "ok_builtin_explicit")
          : "ok_external");
    const provenance = sanitizeAudioReceipt(
      {
        ...(storedProv ?? {}),
        projectId: job.projectId,
        operationId: job.idempotencyKey,
        capability,
        requestedProvider: storedProv?.requestedProvider ?? provider,
        ...(storedProv?.requestedModel ? { requestedModel: storedProv.requestedModel } : { requestedModel: model }),
        actualProvider: provider,
        actualModel: model,
        actualSource: isBuiltin ? "built-in" : "external",
        state: isAmbientLoop || (isBuiltin && isFallbackPreview) ? "fallback_preview" : "verified",
        reasonCode,
        artifactSha256: contentHash,
        format: result.mediaType,
        durationSec: result.durationSec,
        ...(safeRemoteJobId ? { sanitizedRemoteJobId: safeRemoteJobId } : {}),
        userNotice: storedProv?.userNotice ?? defaultUserNotice,
      },
      secrets,
    );
    return {
      ...audioWithBudget({ outcome: "completed", ...result, jobId: job.jobId }, bytes),
      reasonCode,
      userNotice: provenance.userNotice ?? redactAudioDiagnostics(defaultUserNotice, secrets),
      canOfferBuiltinPreview: false,
      provenance,
    };
  }

  private async model3dProviderConfig(provider: ProviderCatalogEntry, model: string): Promise<Model3dProviderConfig | undefined> {
    if (!provider.model3dProtocol) return undefined;
    const apiKey = (await this.host.getAiSecret(provider.id))?.trim() || "";
    if (!apiKey && provider.requiresSecret && !isLoopbackBaseUrl(provider.baseUrl)) return undefined;
    return {
      protocol: provider.model3dProtocol,
      providerId: provider.id,
      model,
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(this.host.fetchImpl ? { fetchImpl: this.host.fetchImpl } : {}),
    };
  }

  async generateImageOperationWithSettings(
    settings: AiSettings,
    params: MainImageGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<ImageAssetGenerationOutcome> {
    assertMediaWaitBudget(opts?.waitBudgetMs);
    if (signal.aborted) {
      const err = new Error("Image generation cancelled");
      err.name = "AbortError";
      throw err;
    }
    const configuredProviders = await this.host.listAiCredentialIds();
    const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });
    const { provider, modelId } = this.resolveTargetImageProvider(
      settings,
      caps,
      params.providerId,
      params.modelId,
    );
    const protocol = provider.imageProtocol!;
    const apiKey = (await this.host.getAiSecret(provider.id))?.trim() || "";
    const keylessAllowed =
      !provider.requiresSecret || Boolean(provider.baseUrl && isLoopbackBaseUrl(provider.baseUrl));
    if (!apiKey && !keylessAllowed) {
      throw new Error(
        `服务商「${provider.displayName}」尚未保存 API Key，请先在「设置 → 服务商」中填写并保存。`,
      );
    }

    const allSecrets = await this.host.collectAllStoredSecrets(apiKey);
    const safeText = (text: string) => redactMediaProviderText(redactSecrets(text, allSecrets), allSecrets);

    const runUnjournaled = async (execSignal: AbortSignal): Promise<ImageAssetGenerationOutcome> => {
      try {
        const res = await generateImageViaProtocol({
          protocol,
          providerId: provider.id,
          ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          prompt: params.prompt,
          ...(modelId ? { model: modelId } : {}),
          ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
          ...(params.transparentBackground !== undefined
            ? { transparentBackground: params.transparentBackground }
            : {}),
          ...(params.referenceImages ? { referenceImages: params.referenceImages } : {}),
          ...(settings.codex.binaryPath ? { codexBinaryPath: settings.codex.binaryPath } : {}),
          codexImageImpl: generateImageWithCodex,
          signal: execSignal,
          ...(this.host.fetchImpl ? { fetchImpl: this.host.fetchImpl } : {}),
        });
        return {
          outcome: "completed",
          bytesBase64: res.bytesBase64,
          mediaType: res.mediaType,
          provider: res.provider,
          model: res.model,
          costUsd: res.costUsd,
          ...(params.collectionOptions?.appliedArtDirection !== undefined
            ? { appliedArtDirection: params.collectionOptions.appliedArtDirection }
            : {}),
          ...(params.transparentBackground !== undefined
            ? { transparentBackground: params.transparentBackground }
            : {}),
        };
      } catch (err) {
        const msg = safeText(err instanceof Error ? err.message : String(err));
        const sanitized = new Error(msg);
        if (err instanceof Error && err.name) sanitized.name = err.name;
        throw sanitized;
      }
    };

    if (!params.projectId || !params.idempotencyKey) {
      return runUnjournaled(signal);
    }

    const operationId = MediaOperationIdSchema.parse(params.idempotencyKey);
    const referenceDigests = (params.referenceImages ?? []).map((ref) => ({
      sha256: sha256Hex(Buffer.from(ref.dataBase64, "base64")),
      mediaType: ref.mediaType ?? null,
      role: ref.role ?? null,
    }));
    const requestFingerprint = computeCanonicalFingerprint({
      provider: provider.id,
      modelId: modelId ?? null,
      protocol,
      baseUrl: provider.baseUrl ?? null,
      prompt: params.prompt,
      aspectRatio: params.aspectRatio ?? null,
      transparentBackground: params.transparentBackground ?? false,
      references: referenceDigests,
    });
    signal.throwIfAborted();
    const journal = this.host.getOrOpenMediaJobJournal();
    const claim = journal.enqueueSubmission({
      projectId: params.projectId,
      kind: "image",
      providerId: safeText(provider.id),
      providerAccountId: provider.id,
      model: safeText(modelId || provider.id),
      idempotencyKey: operationId,
      operationScoped: true,
      requestFingerprint,
      ...(params.collectionOptions ? { collectionOptions: params.collectionOptions } : {}),
    });

    const makeImagePending = ({
      jobId,
      provider: p,
      model: m,
      providerJobId,
      progressPct,
      elapsedMs,
    }: BackgroundMediaJobSnapshot): ImageAssetGenerationOutcome => ({
      outcome: "pending",
      provider: p,
      model: m,
      jobId,
      ...(providerJobId ? { providerJobId } : {}),
      ...(progressPct !== undefined ? { progressPct } : {}),
      elapsedMs,
    });

    if (claim.action === "in_progress") {
      const attached = await this.host.backgroundMediaJobs.attachIfActive<ImageAssetGenerationOutcome>(claim.job.jobId, {
        ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
        waitSignal: signal,
        makePending: makeImagePending,
      });
      if (attached.found) return attached.result;
      return this.readImageJob(journal.resumeJob(claim.job.jobId).job);
    }
    if (claim.action !== "submit") {
      return this.readImageJob(claim.job);
    }

    let job = claim.job;
    const runJournaledImage = async (execSignal: AbortSignal): Promise<ImageAssetGenerationOutcome> => {
      if (job.status === "queued") {
        const transitioned = journal.transitionQueuedToClaimed(job.jobId, { expectedVersion: job.version });
        job = transitioned.job;
        if (!transitioned.claimed) return this.readImageJob(job);
      }
      try {
        const res = await generateImageViaProtocol({
          protocol,
          providerId: provider.id,
          ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          prompt: params.prompt,
          ...(modelId ? { model: modelId } : {}),
          ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
          ...(params.transparentBackground !== undefined
            ? { transparentBackground: params.transparentBackground }
            : {}),
          ...(params.referenceImages ? { referenceImages: params.referenceImages } : {}),
          ...(settings.codex.binaryPath ? { codexBinaryPath: settings.codex.binaryPath } : {}),
          codexImageImpl: generateImageWithCodex,
          signal: execSignal,
          ...(this.host.fetchImpl ? { fetchImpl: this.host.fetchImpl } : {}),
        });
        const bytes = Buffer.from(res.bytesBase64, "base64");
        const contentHash = sha256Hex(bytes);
        const localPath = await this.persistMediaArtifact({ job, bytes, mediaType: res.mediaType, contentHash });
        const appliedArtDirection = params.collectionOptions?.appliedArtDirection;
        const transparentBackground = params.transparentBackground ?? params.collectionOptions?.transparentBackground;
        job = journal.recordCompleted(job.jobId, {
          localPath,
          contentHash,
          mediaType: res.mediaType,
          costUsd: res.costUsd,
          resultJson: JSON.stringify({
            ...(appliedArtDirection !== undefined ? { appliedArtDirection } : {}),
            ...(transparentBackground !== undefined ? { transparentBackground } : {}),
          }),
          expectedVersion: job.version,
        });
        return {
          outcome: "completed",
          bytesBase64: res.bytesBase64,
          mediaType: res.mediaType,
          provider: job.providerId,
          model: job.model,
          costUsd: res.costUsd,
          ...(appliedArtDirection !== undefined ? { appliedArtDirection } : {}),
          ...(transparentBackground !== undefined ? { transparentBackground } : {}),
        };
      } catch (err) {
        const failure = {
          errorMessage: safeText(err instanceof Error ? err.message : String(err)),
          expectedVersion: job.version,
        };
        const updated = isConfirmedNotExecutedMediaError(err)
          ? journal.recordFailed(job.jobId, { ...failure, confirmedNotExecuted: true })
          : journal.recordUnknownOutcome(job.jobId, failure);
        return this.readImageJob(updated);
      }
    };

    return this.host.backgroundMediaJobs.runOrAttach<ImageAssetGenerationOutcome>({
      key: job.jobId,
      projectId: params.projectId,
      kind: "image",
      operationId,
      provider: job.providerId,
      model: job.model,
      providerAccountId: job.providerAccountId,
      ...(job.collectionOptions?.outputPath ? { outputPath: job.collectionOptions.outputPath } : {}),
      ...(opts?.noticeScope ? { noticeScope: opts.noticeScope } : {}),
      ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
      waitSignal: signal,
      start: ({ signal: jobSignal }) => runJournaledImage(jobSignal),
      makePending: makeImagePending,
      classifyOutcome: classifyMediaOutcome,
    });
  }

  async generateImageWithSettings(
    settings: AiSettings,
    params: MainImageGenRequest,
    signal: AbortSignal,
  ): Promise<MainImageGenResult> {
    const outcome = await this.generateImageOperationWithSettings(settings, params, signal);
    if (outcome.outcome !== "completed") {
      throw new Error(
        "errorMessage" in outcome && outcome.errorMessage
          ? outcome.errorMessage
          : `Image generation ended with status "${outcome.outcome}"`,
      );
    }
    return {
      bytesBase64: outcome.bytesBase64,
      mediaType: outcome.mediaType,
      provider: outcome.provider,
      model: outcome.model,
      costUsd: outcome.costUsd ?? 0,
      ...(outcome.providerJobId ? { providerJobId: outcome.providerJobId } : {}),
    };
  }

  async recoverWorkerImage(projectId: string, operationId: string, signal: AbortSignal): Promise<ImageAssetGenerationOutcome> {
    signal.throwIfAborted();
    const journal = this.host.getOrOpenMediaJobJournal();
    const job = journal.getJobByOperationId(projectId, "image", MediaOperationIdSchema.parse(operationId));
    if (job) return this.readImageJob(journal.resumeJob(job.jobId).job);
    return {
      outcome: "unknown_outcome", provider: "media-router", model: "auto-image",
      errorMessage: "No image receipt is available in the media journal",
    };
  }

  async generateTtsOperationWithSettings(
    settings: AiSettings,
    params: MainTtsGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<SpeechAssetGenerationOutcome> {
    assertMediaWaitBudget(opts?.waitBudgetMs);
    if (signal.aborted) {
      const err = new Error("TTS generation cancelled");
      err.name = "AbortError";
      throw err;
    }
    const configuredProviders = await this.host.listAiCredentialIds();
    const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });
    const { provider, modelId } = this.resolveTargetSpeechProvider(
      caps,
      params.providerId,
      params.model,
    );
    const protocol = provider.speechProtocol!;
    const apiKey = (await this.host.getAiSecret(provider.id))?.trim() || "";
    const keylessAllowed =
      !provider.requiresSecret || Boolean(provider.baseUrl && isLoopbackBaseUrl(provider.baseUrl));
    if (!apiKey && !keylessAllowed) {
      throw new Error(
        `服务商「${provider.displayName}」尚未保存 API Key，请先在「设置 → 服务商」中填写并保存。`,
      );
    }

    const legacyGeminiVoice =
      protocol === "gemini-tts" ? settings.media?.geminiTtsVoice?.trim() || undefined : undefined;
    const effectiveVoice =
      params.voice?.trim() ||
      settings.mediaDefaults?.defaultSpeechVoice?.trim() ||
      legacyGeminiVoice ||
      provider.defaultSpeechVoice?.trim() ||
      (protocol === "gemini-tts"
        ? "Sadaltager"
        : protocol === "minimax-tts"
          ? DEFAULT_MINIMAX_VOICE_ID
          : protocol === "elevenlabs-tts"
            ? "JBFqnCBsd6RMkjVDRZzb"
            : "coral");

    const allSecrets = await this.host.collectAllStoredSecrets(apiKey);
    const safeText = (text: string) => redactMediaProviderText(redactSecrets(text, allSecrets), allSecrets);

    const runUnjournaled = async (execSignal: AbortSignal): Promise<SpeechAssetGenerationOutcome> => {
      try {
        const res = await generateSpeechViaProtocol({
          protocol,
          providerId: provider.id,
          ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          text: params.text,
          voice: effectiveVoice,
          ...(params.stylePrompt ? { stylePrompt: params.stylePrompt } : {}),
          ...(modelId ? { model: modelId } : {}),
          ...(params.speakers ? { speakers: params.speakers } : {}),
          signal: execSignal,
          ...(this.host.fetchImpl ? { fetchImpl: this.host.fetchImpl } : {}),
        });
        return { outcome: "completed", ...res };
      } catch (err) {
        const msg = safeText(err instanceof Error ? err.message : String(err));
        const sanitized = new Error(msg);
        if (err instanceof Error && err.name) sanitized.name = err.name;
        throw sanitized;
      }
    };

    if (!params.projectId || !params.idempotencyKey) {
      if (protocol === "minimax-tts") {
        throw new AudioProviderPreExecutionError("MiniMax speech requires a project and media operation ID");
      }
      return runUnjournaled(signal);
    }

    const operationId = MediaOperationIdSchema.parse(params.idempotencyKey);
    const requestFingerprint = computeCanonicalFingerprint({
      provider: provider.id,
      modelId: modelId ?? null,
      protocol,
      baseUrl: provider.baseUrl ?? null,
      text: params.text,
      voice: effectiveVoice,
      stylePrompt: params.stylePrompt ?? null,
      speakers: params.speakers ?? null,
    });
    signal.throwIfAborted();
    const journal = this.host.getOrOpenMediaJobJournal();
    const claim = journal.enqueueSubmission({
      projectId: params.projectId,
      kind: "speech",
      providerId: safeText(provider.id),
      providerAccountId: provider.id,
      model: safeText(modelId || provider.id),
      idempotencyKey: operationId,
      operationScoped: true,
      requestFingerprint,
      ...(params.collectionOptions ? { collectionOptions: params.collectionOptions } : {}),
    });

    const makeSpeechPending = ({
      jobId,
      provider: p,
      model: m,
      providerJobId,
      progressPct,
      elapsedMs,
    }: BackgroundMediaJobSnapshot): SpeechAssetGenerationOutcome => ({
      outcome: "pending",
      provider: p,
      model: m,
      jobId,
      ...(providerJobId ? { providerJobId } : {}),
      ...(progressPct !== undefined ? { progressPct } : {}),
      elapsedMs,
    });

    if (claim.action === "in_progress") {
      const attached = await this.host.backgroundMediaJobs.attachIfActive<SpeechAssetGenerationOutcome>(claim.job.jobId, {
        ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
        waitSignal: signal,
        makePending: makeSpeechPending,
      });
      if (attached.found) return attached.result;
      return this.readSpeechJob(journal.resumeJob(claim.job.jobId).job);
    }
    if (claim.action !== "submit") {
      return this.readSpeechJob(claim.job);
    }

    let job = claim.job;
    const runJournaledSpeech = async (execSignal: AbortSignal): Promise<SpeechAssetGenerationOutcome> => {
      if (job.status === "queued") {
        const transitioned = journal.transitionQueuedToClaimed(job.jobId, { expectedVersion: job.version });
        job = transitioned.job;
        if (!transitioned.claimed) return this.readSpeechJob(job);
      }
      try {
        const res = await generateSpeechViaProtocol({
          protocol,
          providerId: provider.id,
          ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          text: params.text,
          voice: effectiveVoice,
          ...(params.stylePrompt ? { stylePrompt: params.stylePrompt } : {}),
          ...(modelId ? { model: modelId } : {}),
          ...(params.speakers ? { speakers: params.speakers } : {}),
          signal: execSignal,
          ...(this.host.fetchImpl ? { fetchImpl: this.host.fetchImpl } : {}),
        });
        const bytes = Buffer.from(res.bytesBase64, "base64");
        const contentHash = sha256Hex(bytes);
        const localPath = await this.persistMediaArtifact({ job, bytes, mediaType: res.mediaType, contentHash });
        job = journal.recordCompleted(job.jobId, {
          localPath,
          contentHash,
          mediaType: res.mediaType,
          costUsd: res.costUsd,
          resultJson: JSON.stringify({
            voice: safeText(res.voice),
            sampleRate: res.sampleRate,
            durationSec: res.durationSec,
          }),
          expectedVersion: job.version,
        });
        return { outcome: "completed", ...res, voice: safeText(res.voice), provider: job.providerId, model: job.model };
      } catch (err) {
        const failure = {
          errorMessage: safeText(err instanceof Error ? err.message : String(err)),
          expectedVersion: job.version,
        };
        const updated = isConfirmedNotExecutedMediaError(err)
          ? journal.recordFailed(job.jobId, { ...failure, confirmedNotExecuted: true })
          : journal.recordUnknownOutcome(job.jobId, failure);
        return this.readSpeechJob(updated);
      }
    };

    return this.host.backgroundMediaJobs.runOrAttach<SpeechAssetGenerationOutcome>({
      key: job.jobId,
      projectId: params.projectId,
      kind: "speech",
      operationId,
      provider: job.providerId,
      model: job.model,
      providerAccountId: job.providerAccountId,
      ...(job.collectionOptions?.outputPath ? { outputPath: job.collectionOptions.outputPath } : {}),
      ...(opts?.noticeScope ? { noticeScope: opts.noticeScope } : {}),
      ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
      waitSignal: signal,
      start: ({ signal: jobSignal }) => runJournaledSpeech(jobSignal),
      makePending: makeSpeechPending,
      classifyOutcome: classifyMediaOutcome,
    });
  }

  async generateTtsWithSettings(
    settings: AiSettings,
    params: MainTtsGenRequest,
    signal: AbortSignal,
  ): Promise<MainTtsGenResult> {
    const outcome = await this.generateTtsOperationWithSettings(settings, params, signal);
    if (outcome.outcome !== "completed") {
      throw new Error(
        "errorMessage" in outcome && outcome.errorMessage
          ? outcome.errorMessage
          : `TTS synthesis ended with status "${outcome.outcome}"`,
      );
    }
    return {
      bytesBase64: outcome.bytesBase64,
      mediaType: outcome.mediaType,
      sampleRate: outcome.sampleRate,
      durationSec: outcome.durationSec,
      provider: outcome.provider,
      model: outcome.model,
      voice: outcome.voice,
      costUsd: outcome.costUsd,
    };
  }

  private async completeAudioJob(
    journal: MediaJobJournal,
    job: MediaJobRecord,
    audio: SfxGenerationResult,
    opts?: {
      requestedProvider?: string;
      requestedModel?: string;
      sessionId?: string;
      attemptId?: string;
      reasonCode?: AudioIntentReasonCode;
      fallbackKind?: AudioFallbackKind;
      originExternalProvider?: string;
      originExternalOperationId?: string;
      firstFailureDiagnostic?: string;
      firstFailureCode?: AudioProviderErrorCode;
      firstFailureHttpStatus?: number;
      providers?: readonly ProviderCatalogEntry[];
      secrets?: readonly string[];
    },
  ): Promise<MainAudioGenerationOutcome> {
    const secrets = opts?.secrets ?? [];
    const bytes = Buffer.from(audio.bytesBase64, "base64");
    const contentHash = sha256Hex(bytes);
    const localPath = await this.persistMediaArtifact({ job, bytes, mediaType: audio.mediaType, contentHash });
    const capability: AudioCapability = job.kind === "music" ? "music" : "sfx";
    const isBuiltin = isProceduralAudioProviderId(job.providerId);
    const providerName = resolveAudioProviderDisplayName(job.providerId, opts?.providers);
    const originName = opts?.originExternalProvider
      ? resolveAudioProviderDisplayName(opts.originExternalProvider, opts?.providers)
      : undefined;
    const isAmbientLoop =
      opts?.fallbackKind === "ambient_loop" || opts?.reasonCode === "ok_ambient_loop_fallback";
    const isPreview =
      isAmbientLoop ||
      (isBuiltin && (opts?.reasonCode === "ok_builtin_preview" || Boolean(opts?.originExternalProvider)));
    const previousReceipt = this.getAudioIntentNoticeForOperation(job.projectId, capability, job.idempotencyKey)?.receipt;
    const sessionId = opts?.sessionId ?? previousReceipt?.sessionId;
    const attemptId = opts?.attemptId ?? previousReceipt?.attemptId;
    const reasonCode: AudioIntentReasonCode =
      opts?.reasonCode ??
      (isAmbientLoop
        ? "ok_ambient_loop_fallback"
        : isBuiltin
          ? (isPreview ? "ok_builtin_preview" : "ok_builtin_explicit")
          : "ok_external");
    const userNotice = isAmbientLoop
      ? formatAmbientLoopFallbackBadge(originName ?? providerName)
      : isBuiltin
        ? isPreview
          ? formatBuiltinPreviewCompletedBadge(originName)
          : BUILTIN_AUDIO_LABEL_ZH
        : formatExternalAudioVerifiedBadge(providerName, { durationSec: audio.durationSec, model: job.model });
    const safeRemoteJobId = sanitizeRemoteJobId(job.providerJobId, secrets);
    const resolvedFallbackKind: AudioFallbackKind | undefined =
      opts?.fallbackKind ?? (isBuiltin && isPreview ? "builtin_preview" : undefined);
    const provenance = sanitizeAudioReceipt(
      {
        projectId: job.projectId,
        ...(sessionId ? { sessionId } : {}),
        ...(attemptId ? { attemptId } : {}),
        operationId: job.idempotencyKey,
        capability,
        requestedProvider: opts?.requestedProvider ?? job.providerId,
        ...(opts?.requestedModel ? { requestedModel: opts.requestedModel } : { requestedModel: job.model }),
        actualProvider: job.providerId,
        actualModel: job.model,
        actualSource: isBuiltin ? "built-in" : "external",
        state: isPreview ? "fallback_preview" : "verified",
        reasonCode,
        artifactSha256: contentHash,
        format: audio.mediaType,
        durationSec: audio.durationSec,
        ...(safeRemoteJobId ? { sanitizedRemoteJobId: safeRemoteJobId } : {}),
        userNotice,
        ...(opts?.originExternalProvider ? { originExternalProvider: opts.originExternalProvider } : {}),
        ...(opts?.originExternalOperationId ? { originExternalOperationId: opts.originExternalOperationId } : {}),
        ...(resolvedFallbackKind ? { fallbackKind: resolvedFallbackKind } : {}),
        ...(opts?.firstFailureDiagnostic ? { firstFailureDiagnostic: opts.firstFailureDiagnostic } : {}),
        ...(opts?.firstFailureCode ? { firstFailureCode: opts.firstFailureCode } : {}),
        ...(opts?.firstFailureHttpStatus !== undefined ? { firstFailureHttpStatus: opts.firstFailureHttpStatus } : {}),
      },
      secrets,
    );
    journal.recordCompleted(job.jobId, {
      localPath,
      contentHash,
      mediaType: audio.mediaType,
      costUsd: audio.costUsd,
      resultJson: JSON.stringify({
        sampleRate: audio.sampleRate,
        durationSec: audio.durationSec,
        provenance,
      }),
      expectedVersion: job.version,
    });
    this.recordAudioProvenanceNotice({
      receipt: provenance,
      canOfferBuiltinPreview: false,
      ...(opts?.providers ? { providers: opts.providers } : {}),
      secrets,
    });
    return {
      ...audioWithBudget({ ...audio, provider: job.providerId, model: job.model, outcome: "completed", jobId: job.jobId }, bytes),
      reasonCode,
      userNotice: provenance.userNotice ?? redactAudioDiagnostics(userNotice, secrets),
      canOfferBuiltinPreview: false,
      provenance,
    };
  }

  private async recoverFalAudioJob(
    settings: AiSettings,
    job: MediaJobRecord,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<MainAudioGenerationOutcome> {
    const requestId = job.providerJobId;
    const endpointFingerprint = job.checkpoint?.falQueueEndpointFingerprint;
    const knownSecrets = await this.host.collectAllStoredSecrets();
    if (!requestId || !endpointFingerprint || (job.kind !== "sfx" && job.kind !== "music")) {
      return this.readAudioJob(job, { secrets: knownSecrets });
    }
    let configuredProviders: string[] = [];
    let credentialsUnreadable = false;
    try {
      configuredProviders = await this.host.listAiCredentialIds();
    } catch {
      credentialsUnreadable = true;
    }
    const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders, credentialsUnreadable });
    const provider = caps.providers.find((entry) => entry.id === job.providerAccountId);
    const protocol = job.kind === "sfx" ? provider?.sfxProtocol : provider?.musicProtocol;
    const providerName = resolveAudioProviderDisplayName(job.providerId, caps.providers);
    const reconnect = (reasonCode: AudioIntentReasonCode) => {
      const userNotice = redactAudioDiagnostics(formatAudioUnknownOutcomeNotice(providerName), knownSecrets);
      const previousReceipt = this.getAudioIntentNoticeForOperation(job.projectId, job.kind as AudioCapability, job.idempotencyKey)?.receipt;
      const provenance = sanitizeAudioReceipt({
        ...(previousReceipt ?? {}),
        projectId: job.projectId,
        operationId: job.idempotencyKey,
        capability: job.kind as AudioCapability,
        requestedProvider: job.providerId,
        requestedModel: job.model,
        actualProvider: job.providerId,
        actualModel: job.model,
        actualSource: "external",
        state: "unknown_outcome",
        reasonCode,
        sanitizedRemoteJobId: requestId,
        userNotice,
      }, knownSecrets);
      this.recordAudioProvenanceNotice({ receipt: provenance, canOfferBuiltinPreview: true, providers: caps.providers, secrets: knownSecrets });
      return {
        outcome: "unknown_outcome" as const,
        provider: provenance.actualProvider,
        model: provenance.actualModel ?? "unresolved",
        jobId: job.jobId,
        ...(provenance.sanitizedRemoteJobId ? { providerJobId: provenance.sanitizedRemoteJobId } : {}),
        errorMessage: "Reconnect the original fal.ai provider to collect this audio job",
        reasonCode: provenance.reasonCode,
        userNotice,
        canOfferBuiltinPreview: true,
        provenance,
      };
    };
    if (!provider?.connected || !provider.enabled || (protocol !== "fal-sfx" && protocol !== "fal-music")) {
      return reconnect(credentialsUnreadable ? "secret_store_unreadable" : "credentials_missing");
    }
    let apiKey: string | undefined;
    try {
      apiKey = (await this.host.getAiSecret(provider.id))?.trim();
    } catch {
      return reconnect("secret_store_unreadable");
    }
    if (!apiKey && provider.requiresSecret && !isLoopbackBaseUrl(provider.baseUrl)) return reconnect("credentials_missing");
    const secrets = await this.host.collectAllStoredSecrets(apiKey);
    const journal = this.host.getOrOpenMediaJobJournal();
    return this.host.backgroundMediaJobs.runOrAttach<MainAudioGenerationOutcome>({
      key: job.jobId, projectId: job.projectId, kind: job.kind,
      operationId: job.idempotencyKey, provider: job.providerId, model: job.model,
      providerAccountId: job.providerAccountId, providerJobId: requestId,
      ...(job.collectionOptions?.outputPath ? { outputPath: job.collectionOptions.outputPath } : {}),
      ...(opts?.noticeScope ? { noticeScope: opts.noticeScope } : {}),
      ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
      waitSignal: signal,
      makePending: (snapshot) =>
        makeAudioPending(snapshot, {
          projectId: job.projectId,
          capability: job.kind as AudioCapability,
          requestedProvider: job.providerId,
          requestedModel: job.model,
          providerName,
          secrets,
        }),
      classifyOutcome: classifyMediaOutcome,
      start: async ({ signal: jobSignal }) => {
        const lease = journal.claimRemoteProcessing(job.jobId, job.version);
        if (!lease.claimed) return this.readAudioJob(lease.job, { secrets, providers: caps.providers });
        try {
          const audio = await resumeFalAudioQueue({
            requestId, endpointFingerprint, providerId: provider.id, model: job.model, signal: jobSignal,
            ...(apiKey ? { apiKey } : {}),
            ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
            ...(this.host.fetchImpl ? { fetchImpl: this.host.fetchImpl } : {}),
          });
          return await this.completeAudioJob(journal, lease.job, audio, {
            requestedProvider: job.providerId,
            requestedModel: job.model,
            providers: caps.providers,
            secrets,
          });
        } catch (err) {
          const classified = classifyAudioProviderError(err, secrets);
          const isTerminalFail = err instanceof FalAudioJobFailedError || classified.reasonCode === "invalid_payload";
          const userNotice = isTerminalFail
            ? formatAudioProviderUnavailableNotice(providerName, job.kind as AudioCapability)
            : formatAudioUnknownOutcomeNotice(providerName);
          const failure = {
            errorMessage: redactAudioDiagnostics(`${userNotice} (${classified.safeDiagnostic})`, secrets),
            expectedVersion: lease.job.version,
          };
          const updated = isTerminalFail
            ? journal.recordFailed(job.jobId, { ...failure, confirmedNotExecuted: false })
            : journal.recordUnknownOutcome(job.jobId, failure);
          const provenance = sanitizeAudioReceipt(
            {
              projectId: job.projectId,
              operationId: job.idempotencyKey,
              capability: job.kind as AudioCapability,
              requestedProvider: job.providerId,
              requestedModel: job.model,
              actualProvider: job.providerId,
              actualModel: job.model,
              actualSource: "external",
              state: isTerminalFail ? "failed" : "unknown_outcome",
              reasonCode: classified.reasonCode,
              sanitizedRemoteJobId: requestId,
              userNotice,
            },
            secrets,
          );
          this.recordAudioProvenanceNotice({
            receipt: provenance,
            canOfferBuiltinPreview: true,
            providers: caps.providers,
            secrets,
          });
          return this.readAudioJob(updated, {
            secrets,
            providers: caps.providers,
            fallbackReasonCode: classified.reasonCode,
          });
        }
      },
    });
  }

  async generateAudioWithSettings(
    kind: "sfx" | "music",
    settings: AiSettings,
    params: MainSfxGenRequest | MainMusicGenRequest,
    signal: AbortSignal,
    opts?: DesktopAudioExecutionOptions,
  ): Promise<MainAudioGenerationOutcome> {
    try {
      return await this.executeAudioWithSettings(kind, settings, params, signal, opts);
    } catch (error) {
      if (signal.aborted) {
        const cancelled = new Error("Audio generation cancelled");
        cancelled.name = "AbortError";
        throw cancelled;
      }
      if (error instanceof MediaJobFingerprintMismatchError) {
        throw new MediaJobFingerprintMismatchError("audio-operation", "This audio operation ID belongs to a different request");
      }
      if (error instanceof MediaJobConflictError) {
        throw new MediaJobConflictError("The audio operation changed while it was being processed");
      }
      throw new Error("Audio generation could not be started or recovered");
    }
  }

  private async executeAudioWithSettings(
    kind: AudioCapability,
    settings: AiSettings,
    params: MainSfxGenRequest | MainMusicGenRequest,
    signal: AbortSignal,
    opts?: DesktopAudioExecutionOptions,
  ): Promise<MainAudioGenerationOutcome> {
    assertMediaWaitBudget(opts?.waitBudgetMs);
    if (signal.aborted) {
      const err = new Error("Audio generation cancelled");
      err.name = "AbortError";
      throw err;
    }
    const {
      projectId,
      collectionOptions,
      retainForAdoption,
      caller,
      sessionId: callerSessionId,
      attemptId,
      proceduralConsent,
      agentAudioIntents,
      ...rawRequest
    } = params;
    const operationId = MediaOperationIdSchema.parse(rawRequest.idempotencyKey);
    if (/-fb-model-[0-9a-f]{16}$/.test(operationId)) {
      throw new MediaJobFingerprintMismatchError(operationId);
    }
    const request = kind === "sfx" ? SfxGenerationRequestSchema.parse(rawRequest) : MusicGenerationRequestSchema.parse(rawRequest);
    const isPreviewRequest = operationId.startsWith(BUILTIN_PREVIEW_PREFIX);
    const previewId = BUILTIN_PREVIEW_ID.exec(operationId);
    const isAmbientLoopIdRequest = operationId.startsWith(AMBIENT_LOOP_PREFIX);
    const ambientLoopId = AMBIENT_LOOP_ID.exec(operationId);
    const isAmbientLoopRequest =
      isAmbientLoopIdRequest || proceduralConsent?.alternativeKind === "ambient_loop";
    const sessionId =
      callerSessionId ??
      (caller === "workbench" ? (previewId?.[1] ?? ambientLoopId?.[1]) : undefined);

    let configuredProviders: string[] = [];
    let credentialsUnreadable = false;
    try {
      configuredProviders = await this.host.listAiCredentialIds();
    } catch {
      credentialsUnreadable = true;
      configuredProviders = [];
    }
    const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders, credentialsUnreadable });
    const allSecretsBase = await this.host.collectAllStoredSecrets();
    for (const identity of [projectId, operationId, sessionId, attemptId, collectionOptions?.outputPath]) {
      if (identity && redactAudioDiagnostics(identity, allSecretsBase) !== identity) {
        throw new Error("Audio operation metadata contains a credential");
      }
    }

    const existing = this.peekExistingAudioJournalJob(projectId, kind, operationId);
    const remembered = this.getAudioIntentNoticeForOperation(projectId, kind, operationId);
    const existingProvider = existing?.providerId ?? remembered?.requestedProvider;
    let consent: ProceduralAudioConsent | undefined = proceduralConsent;
    if (previewId && previewId[1] === sessionId && caller === "workbench" &&
        isProceduralAudioProviderId(request.providerId) && retainForAdoption) {
      // The IPC handler validates the active project/session before dispatch. A
      // preview ID is only a correlation key and cannot grant agent consent.
      const origin = remembered?.receipt.originExternalOperationId && remembered.receipt.originExternalProvider
        ? {
            originExternalOperationId: remembered.receipt.originExternalOperationId,
            originExternalProvider: remembered.receipt.originExternalProvider,
          }
        : this.findPreviewOrigin(projectId, kind, previewId[2]!);
      if (origin) {
        consent = {
          grantedByUser: true,
          source: "workbench_ui",
          projectId,
          ...(sessionId ? { sessionId } : {}),
          operationId,
          capability: kind,
          ...origin,
        };
      }
    } else if (kind === "music" && ambientLoopId && ambientLoopId[1] === sessionId &&
        caller === "workbench" && retainForAdoption && !consent) {
      const origin = remembered?.receipt.originExternalOperationId && remembered.receipt.originExternalProvider
        ? {
            originExternalOperationId: remembered.receipt.originExternalOperationId,
            originExternalProvider: remembered.receipt.originExternalProvider,
          }
        : this.findPreviewOrigin(projectId, "music", ambientLoopId[2]!);
      if (origin) {
        consent = {
          grantedByUser: true,
          source: "workbench_ui",
          projectId,
          ...(sessionId ? { sessionId } : {}),
          operationId,
          capability: "music",
          alternativeKind: "ambient_loop",
          ...origin,
        };
      }
    }

    // Explicitly consented ElevenLabs `/v1/sound-generation` + v3 + `loop:true` continuous ambient loop
    // replacement for a failed/unavailable Music operation. Never shadows the original operation ID and
    // never reports itself as verified ElevenLabs Music.
    if (isAmbientLoopRequest) {
      const failAmbient = (
        reasonCode: AudioIntentReasonCode,
        userNotice: string,
        reqProvider: string,
        canOfferBuiltinPreview: boolean,
      ): MainAudioGenerationOutcome => {
        const provenance = sanitizeAudioReceipt({
          projectId,
          ...(sessionId ? { sessionId } : {}),
          ...(attemptId ? { attemptId } : {}),
          operationId,
          capability: kind,
          requestedProvider: reqProvider,
          actualProvider: "none",
          actualSource: "external",
          state: "failed",
          reasonCode,
          fallbackKind: "ambient_loop",
          userNotice,
        }, allSecretsBase);
        const safeNotice = provenance.userNotice ?? "连续氛围声替代任务无法启动。";
        return {
          outcome: "failed",
          provider: provenance.requestedProvider,
          model: DEFAULT_ELEVENLABS_SFX_MODEL,
          retryable: reasonCode !== "procedural_consent_mismatch" && reasonCode !== "operation_provider_conflict",
          reasonCode,
          errorMessage: safeNotice,
          userNotice: safeNotice,
          canOfferBuiltinPreview,
          provenance,
        };
      };

      if (kind !== "music") {
        return failAmbient("procedural_consent_mismatch", "连续氛围声替代仅适用于背景音乐任务。", request.providerId ?? "elevenlabs", false);
      }
      if (isAmbientLoopIdRequest && (!ambientLoopId || ambientLoopId[1] !== sessionId || caller !== "workbench")) {
        return failAmbient("procedural_consent_mismatch", "连续氛围声替代任务已失效，请从原音乐任务重新打开。", request.providerId ?? "elevenlabs", false);
      }
      let ambientAuth: ReturnType<typeof assertAmbientLoopFallbackAuthorized>;
      try {
        ambientAuth = assertAmbientLoopFallbackAuthorized({
          capability: "music",
          projectId,
          ...(sessionId ? { sessionId } : {}),
          operationId,
          consent: consent ?? null,
          providers: caps.providers,
        });
      } catch (err) {
        const code = err && typeof err === "object" && "reasonCode" in err
          ? ((err as { reasonCode: AudioIntentReasonCode }).reasonCode)
          : "procedural_consent_mismatch";
        return failAmbient(code, "连续氛围声替代需要针对当前音乐任务的明确确认。", consent?.originExternalProvider ?? "elevenlabs", false);
      }

      const origin = ambientAuth.originExternalOperationId
        ? this.peekExistingAudioJournalJob(projectId, "music", ambientAuth.originExternalOperationId)
        : null;
      const originReceipt = origin && (await this.readAudioFailureReceipt(origin) ??
        this.getAudioIntentNoticeForOperation(projectId, "music", origin.idempotencyKey)?.receipt);
      const targetProviderId = origin?.providerId ?? "elevenlabs";
      if (!origin || origin.status !== "failed" || !origin.confirmedNotExecuted ||
          (originReceipt?.sessionId && sessionId !== originReceipt.sessionId) ||
          originReceipt?.fallbackKind ||
          originReceipt?.providerErrorCategory === "credits_or_quota" ||
          originReceipt?.providerErrorCategory === "rate_or_concurrency" ||
          this.findExistingModelFallbackSubJob(origin) ||
          (ambientAuth.originExternalProvider && ambientAuth.originExternalProvider !== targetProviderId) ||
          (request.providerId && request.providerId !== targetProviderId)) {
        return failAmbient("procedural_consent_mismatch", "连续氛围声替代须关联当前项目中已确认失败的原音乐任务。", targetProviderId, false);
      }
      const ambientProvider = caps.providers.find((entry) => entry.id === targetProviderId);
      const canOfferBuiltin = caps.providers.some((entry) => isProceduralAudioProviderId(entry.id) && entry.enabled);
      if (!ambientProvider || !ambientProvider.enabled || ambientProvider.musicProtocol !== "elevenlabs-music" ||
          ambientProvider.sfxProtocol !== "elevenlabs-sfx") {
        return failAmbient(
          ambientProvider && !ambientProvider.enabled ? "provider_disabled" : "capability_unsupported",
          formatAudioProviderUnavailableNotice(resolveAudioProviderDisplayName(targetProviderId, caps.providers), "music"),
          targetProviderId,
          canOfferBuiltin,
        );
      }
      if (credentialsUnreadable && ambientProvider.requiresSecret) {
        return failAmbient(
          "secret_store_unreadable",
          formatAudioProviderUnavailableNotice(ambientProvider.displayName, "music"),
          ambientProvider.id,
          canOfferBuiltin,
        );
      }
      if (!ambientProvider.connected) {
        return failAmbient(
          "credentials_missing",
          formatAudioProviderUnavailableNotice(ambientProvider.displayName, "music"),
          ambientProvider.id,
          canOfferBuiltin,
        );
      }

      if (existing && existing.providerId !== ambientProvider.id) {
        return failAmbient("operation_provider_conflict", "此音频任务已绑定原服务商，请使用新的任务 ID。", ambientProvider.id, false);
      }

      let ambientApiKey = "";
      let ambientSecretErr = false;
      try {
        ambientApiKey = (await this.host.getAiSecret(ambientProvider.id))?.trim() || "";
      } catch {
        ambientSecretErr = true;
      }
      const ambientKeyless = !ambientProvider.requiresSecret || Boolean(ambientProvider.baseUrl && isLoopbackBaseUrl(ambientProvider.baseUrl));
      if (ambientSecretErr || (!ambientApiKey && !ambientKeyless)) {
        return failAmbient(
          ambientSecretErr ? "secret_store_unreadable" : "credentials_missing",
          formatAudioProviderUnavailableNotice(ambientProvider.displayName, "music"),
          ambientProvider.id,
          canOfferBuiltin,
        );
      }

      const ambientSecrets = await this.host.collectAllStoredSecrets(ambientApiKey);
      const safeAmbientText = (text: string) => redactAudioDiagnostics(text, ambientSecrets);
      const ambientModelId = DEFAULT_ELEVENLABS_SFX_MODEL;
      const ambientDurationSec = Math.min(30, Math.max(0.5, request.durationSec ?? 22));
      const requestedModelForOrigin = originReceipt?.requestedModel ?? origin.model;
      const firstFailureDiagnostic = originReceipt?.safeDiagnostic ?? origin.errorMessage;
      const originDiag = {
        ...(firstFailureDiagnostic ? { firstFailureDiagnostic } : {}),
        ...(originReceipt?.providerErrorCode ? { firstFailureCode: originReceipt.providerErrorCode } : {}),
        ...(originReceipt?.httpStatus !== undefined ? { firstFailureHttpStatus: originReceipt.httpStatus } : {}),
      };

      signal.throwIfAborted();
      const ambientJournal = this.host.getOrOpenMediaJobJournal();
      const ambientFingerprint = computeCanonicalFingerprint({
        provider: ambientProvider.id,
        modelId: ambientModelId,
        protocol: "elevenlabs-sfx",
        fallbackKind: "ambient_loop",
        baseUrl: ambientProvider.baseUrl ?? null,
        prompt: request.prompt,
        durationSec: ambientDurationSec,
        loop: true,
        originExternalOperationId: ambientAuth.originExternalOperationId ?? null,
      });
      const existingAmbient = ambientJournal.getJobByOperationId(projectId, "music", operationId);
      if (existingAmbient && (existingAmbient.requestFingerprint !== ambientFingerprint ||
          existingAmbient.providerAccountId !== ambientProvider.id)) {
        throw new MediaJobFingerprintMismatchError(operationId);
      }
      const ambientClaim = existingAmbient ? ambientJournal.resumeJob(existingAmbient.jobId) : ambientJournal.enqueueSubmission({
        projectId,
        kind: "music",
        providerId: safeAmbientText(ambientProvider.id),
        providerAccountId: ambientProvider.id,
        model: safeAmbientText(ambientModelId),
        idempotencyKey: operationId,
        operationScoped: true,
        requestFingerprint: ambientFingerprint,
      });

      const ambientPendingMeta = {
        projectId,
        capability: "music" as const,
        requestedProvider: ambientAuth.originExternalProvider ?? ambientProvider.id,
        requestedModel: requestedModelForOrigin,
        ...(sessionId ? { sessionId } : {}),
        ...(attemptId ? { attemptId } : {}),
        providerName: ambientProvider.displayName,
        secrets: ambientSecrets,
        fallbackKind: "ambient_loop" as const,
        ...(ambientAuth.originExternalProvider ? { originExternalProvider: ambientAuth.originExternalProvider } : {}),
        ...(ambientAuth.originExternalOperationId ? { originExternalOperationId: ambientAuth.originExternalOperationId } : {}),
      };

      if (ambientClaim.action === "in_progress") {
        const attached = await this.host.backgroundMediaJobs.attachIfActive<MainAudioGenerationOutcome>(ambientClaim.job.jobId, {
          waitBudgetMs: opts?.waitBudgetMs ?? 0,
          waitSignal: signal,
          makePending: (snapshot) => makeAudioPending(snapshot, ambientPendingMeta),
        });
        if (attached.found) return attached.result;
        return this.readAudioJob(ambientJournal.resumeJob(ambientClaim.job.jobId).job, { secrets: ambientSecrets, providers: caps.providers });
      }
      if (ambientClaim.action !== "submit") {
        return this.readAudioJob(ambientClaim.job, { secrets: ambientSecrets, providers: caps.providers });
      }

      let ambientJob = ambientClaim.job;
      const runAmbientLoop = async (execSignal: AbortSignal): Promise<MainAudioGenerationOutcome> => {
        if (ambientJob.status === "queued") {
          const transitioned = ambientJournal.transitionQueuedToClaimed(ambientJob.jobId, { expectedVersion: ambientJob.version });
          ambientJob = transitioned.job;
          if (!transitioned.claimed) return this.readAudioJob(ambientJob, { secrets: ambientSecrets, providers: caps.providers });
        }
        let receivedAudio = false;
        try {
          const audio = await generateSfxViaProtocol({
            protocol: "elevenlabs-sfx",
            providerId: ambientProvider.id,
            model: ambientModelId,
            prompt: request.prompt,
            durationSec: ambientDurationSec,
            loop: true,
            ...(ambientProvider.baseUrl ? { baseUrl: ambientProvider.baseUrl } : {}),
            ...(ambientApiKey ? { apiKey: ambientApiKey } : {}),
            signal: execSignal,
            ...(this.host.fetchImpl ? { fetchImpl: this.host.fetchImpl } : {}),
          });
          receivedAudio = true;
          return await this.completeAudioJob(ambientJournal, ambientJob, audio, {
            requestedProvider: ambientAuth.originExternalProvider ?? ambientProvider.id,
            requestedModel: requestedModelForOrigin,
            ...(sessionId ? { sessionId } : {}),
            ...(attemptId ? { attemptId } : {}),
            reasonCode: "ok_ambient_loop_fallback",
            fallbackKind: "ambient_loop",
            ...(ambientAuth.originExternalProvider ? { originExternalProvider: ambientAuth.originExternalProvider } : {}),
            ...(ambientAuth.originExternalOperationId ? { originExternalOperationId: ambientAuth.originExternalOperationId } : {}),
            ...originDiag,
            providers: caps.providers,
            secrets: ambientSecrets,
          });
        } catch (err) {
          const classified = receivedAudio ? AUDIO_ARTIFACT_SAVE_FAILURE : classifyAudioProviderError(err, ambientSecrets);
          const confirmedNotExecuted = !receivedAudio && ambientJob.status === "claimed" &&
            (classified.confirmedNotExecuted || isConfirmedNotExecutedMediaError(err));
          const isTerminalFailure = confirmedNotExecuted || classified.reasonCode === "invalid_payload";
          const userNotice = isTerminalFailure
            ? formatAudioProviderDetailedUnavailableNotice({
                providerName: ambientProvider.displayName,
                capability: "music",
                classification: classified,
                canOfferAmbientLoop: false,
              })
            : formatAudioUnknownOutcomeNotice(ambientProvider.displayName);
          const provenance = sanitizeAudioReceipt(
            {
              projectId,
              ...(sessionId ? { sessionId } : {}),
              ...(attemptId ? { attemptId } : {}),
              operationId,
              capability: "music",
              requestedProvider: ambientAuth.originExternalProvider ?? ambientProvider.id,
              requestedModel: requestedModelForOrigin,
              actualProvider: ambientJob.providerId,
              actualModel: ambientJob.model,
              actualSource: "external",
              state: isTerminalFailure ? "failed" : "unknown_outcome",
              reasonCode: classified.reasonCode,
              fallbackKind: "ambient_loop",
              ...(ambientAuth.originExternalProvider ? { originExternalProvider: ambientAuth.originExternalProvider } : {}),
              ...(ambientAuth.originExternalOperationId ? { originExternalOperationId: ambientAuth.originExternalOperationId } : {}),
              ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
              ...(classified.providerErrorCode ? { providerErrorCode: classified.providerErrorCode } : {}),
              ...(classified.providerErrorCategory ? { providerErrorCategory: classified.providerErrorCategory } : {}),
              ...(classified.providerRequestId ? { providerRequestId: classified.providerRequestId } : {}),
              safeDiagnostic: classified.safeDiagnostic,
              ...originDiag,
              userNotice,
            },
            ambientSecrets,
          );
          const updated = await this.recordAudioJobFailure(ambientJournal, ambientJob, confirmedNotExecuted, {
            receipt: provenance,
            canOfferBuiltinPreview: canOfferBuiltin,
            providers: caps.providers,
            secrets: ambientSecrets,
          });
          return this.readAudioJob(updated, {
            secrets: ambientSecrets,
            providers: caps.providers,
            fallbackReasonCode: classified.reasonCode,
          });
        }
      };

      return this.host.backgroundMediaJobs.runOrAttach<MainAudioGenerationOutcome>({
        key: ambientJob.jobId,
        projectId,
        kind: "music",
        operationId,
        provider: ambientJob.providerId,
        model: ambientJob.model,
        providerAccountId: ambientJob.providerAccountId,
        ...(opts?.noticeScope ? { noticeScope: opts.noticeScope } : {}),
        ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
        waitSignal: signal,
        start: ({ signal: jobSignal }) => runAmbientLoop(jobSignal),
        makePending: (snapshot) => makeAudioPending(snapshot, ambientPendingMeta),
        classifyOutcome: classifyMediaOutcome,
      });
    }

    const decision = resolveAudioIntentPolicy({
      capability: kind,
      settings,
      capabilities: caps,
      requestedProviderId: request.providerId ?? null,
      requestedModelId: request.model ?? null,
      credentialsUnreadable,
      ...(caller ? { caller } : {}),
      ...(consent ? { proceduralConsent: consent } : {}),
      ...(agentAudioIntents?.[kind] ? { earlierExternalIntent: agentAudioIntents[kind] } : {}),
      scope: {
        projectId,
        ...(sessionId ? { sessionId } : {}),
        operationId,
      },
    });
    if (agentAudioIntents && !isProceduralAudioProviderId(decision.requestedProvider)) {
      agentAudioIntents[kind] = { providerId: decision.requestedProvider, providerName: decision.requestedProviderName };
    }

    const fail = (reasonCode: AudioIntentReasonCode, userNotice: string, canOfferBuiltinPreview: boolean) => {
      const provenance = sanitizeAudioReceipt({
        projectId,
        ...(sessionId ? { sessionId } : {}),
        ...(attemptId ? { attemptId } : {}),
        operationId,
        capability: kind,
        requestedProvider: decision.requestedProvider,
        ...(decision.requestedModel ? { requestedModel: decision.requestedModel } : {}),
        actualProvider: "none",
        actualSource: isProceduralAudioProviderId(decision.requestedProvider) ? "built-in" : "external",
        state: "failed",
        reasonCode,
        userNotice,
      }, allSecretsBase);
      if (reasonCode !== "procedural_consent_mismatch" && !existing &&
          (!remembered || remembered.requestedProvider === provenance.requestedProvider)) {
        this.recordAudioProvenanceNotice({
          receipt: provenance, canOfferBuiltinPreview, providers: caps.providers, secrets: allSecretsBase,
        });
      }
      const safeNotice = provenance.userNotice ?? "当前音频任务无法完成。";
      return {
        outcome: "failed" as const,
        provider: provenance.requestedProvider,
        model: provenance.requestedModel ?? "unresolved",
        retryable: reasonCode !== "procedural_consent_mismatch" && reasonCode !== "operation_provider_conflict",
        reasonCode,
        errorMessage: safeNotice,
        userNotice: safeNotice,
        canOfferBuiltinPreview,
        provenance,
      };
    };
    if (isPreviewRequest && (!consent || !previewId || previewId[1] !== sessionId ||
        caller !== "workbench" || !decision.allowed || decision.source !== "built-in")) {
      return fail("procedural_consent_mismatch", "内置试听任务已失效，请从原音频任务重新打开。", false);
    }

    if (existing && !decision.allowed && request.providerId === undefined) {
      return this.readAudioJob(existing, { secrets: allSecretsBase, providers: caps.providers });
    }
    if (existingProvider && (decision.requestedProvider !== existingProvider ||
        (decision.allowed && decision.source === "built-in" && !isProceduralAudioProviderId(existingProvider)))) {
      if (existing && existing.status !== "completed") {
        return this.readAudioJob(existing, { secrets: allSecretsBase, providers: caps.providers });
      }
      return fail("operation_provider_conflict", "此音频任务已绑定原服务商，请使用新的任务 ID。", false);
    }
    if (!decision.allowed) {
      if (existing && existing.status !== "failed") {
        return this.readAudioJob(existing, { secrets: allSecretsBase, providers: caps.providers });
      }
      return fail(decision.reasonCode, decision.userNotice, decision.canOfferBuiltinPreview);
    }

    const { provider, modelId } = decision;
    const protocol = decision.protocol;
    const sfxProtocol = provider.sfxProtocol;
    const musicProtocol = provider.musicProtocol;
    const canOfferBuiltinPreview = caps.providers.some((entry) => isProceduralAudioProviderId(entry.id) && entry.enabled);
    if (protocol === "procedural-wav" && "preset" in request && request.preset?.startsWith("bgm_")) {
      return fail("validation_failed", "请使用背景音乐任务生成内置音乐。", false);
    }

    const generate = (
      execSignal: AbortSignal,
      apiKey?: string,
      onQueueSubmitted?: FalSfxRequest["onQueueSubmitted"],
      modelOverride?: string,
    ): Promise<SfxGenerationResult> => {
      const effectiveModel = modelOverride?.trim() || modelId;
      const args = {
        prompt: request.prompt,
        providerId: provider.id,
        model: effectiveModel,
        ...(request.durationSec !== undefined ? { durationSec: request.durationSec } : {}),
        ...(request.loop !== undefined ? { loop: request.loop } : {}),
        ...("promptInfluence" in request && request.promptInfluence !== undefined ? { promptInfluence: request.promptInfluence } : {}),
        ...("preset" in request && request.preset !== undefined ? { preset: request.preset } : {}),
        ...("instrumental" in request && request.instrumental !== undefined ? { instrumental: request.instrumental } : {}),
        ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(onQueueSubmitted ? { onQueueSubmitted } : {}),
        signal: execSignal,
        ...(this.host.fetchImpl ? { fetchImpl: this.host.fetchImpl } : {}),
      };
      if (kind === "sfx" && sfxProtocol) return generateSfxViaProtocol({ ...args, protocol: sfxProtocol });
      if (kind === "music" && musicProtocol) return generateMusicViaProtocol({ ...args, protocol: musicProtocol });
      throw new AudioProviderPreExecutionError("No audio protocol is configured for this operation");
    };

    if (protocol === "procedural-wav" && !retainForAdoption && !consent && !existing) {
      const generated = await generate(signal);
      const bytes = Buffer.from(generated.bytesBase64, "base64");
      const contentHash = sha256Hex(bytes);
      if (remembered?.receipt.artifactSha256 && remembered.receipt.artifactSha256 !== contentHash) {
        return fail("operation_provider_conflict", "此音频任务已有已验证的结果，请使用新的任务 ID。", false);
      }
      const isPreview = decision.reasonCode === "ok_builtin_preview" || Boolean(decision.originExternalProvider);
      const provenance = sanitizeAudioReceipt(
        {
          projectId,
          ...(sessionId ? { sessionId } : {}),
          ...(attemptId ? { attemptId } : {}),
          operationId,
          capability: kind,
          requestedProvider: decision.requestedProvider,
          ...(decision.requestedModel ? { requestedModel: decision.requestedModel } : { requestedModel: modelId }),
          actualProvider: generated.provider,
          actualModel: generated.model,
          actualSource: "built-in",
          state: isPreview ? "fallback_preview" : "verified",
          reasonCode: decision.reasonCode,
          artifactSha256: contentHash,
          format: generated.mediaType,
          durationSec: generated.durationSec,
          userNotice: decision.badgeLabel,
          ...(decision.originExternalProvider ? { originExternalProvider: decision.originExternalProvider } : {}),
          ...(decision.originExternalOperationId ? { originExternalOperationId: decision.originExternalOperationId } : {}),
        },
        allSecretsBase,
      );
      this.recordAudioProvenanceNotice({ receipt: provenance, canOfferBuiltinPreview: false, secrets: allSecretsBase });
      return {
        ...audioWithBudget({ ...generated, outcome: "completed", journaled: false }, bytes),
        reasonCode: decision.reasonCode,
        userNotice: provenance.userNotice ?? BUILTIN_AUDIO_LABEL_ZH,
        canOfferBuiltinPreview: false,
        provenance,
      };
    }

    let apiKey = "";
    let secretReadFailed = false;
    if (protocol !== "procedural-wav") {
      try {
        apiKey = (await this.host.getAiSecret(provider.id))?.trim() || "";
      } catch {
        secretReadFailed = true;
      }
      const keylessAllowed = !provider.requiresSecret || Boolean(provider.baseUrl && isLoopbackBaseUrl(provider.baseUrl));
      if (secretReadFailed || (!apiKey && !keylessAllowed)) {
        const reasonCode: AudioIntentReasonCode = secretReadFailed ? "secret_store_unreadable" : "credentials_missing";
        if (existing && existing.status !== "failed") {
          return this.readAudioJob(existing, { secrets: allSecretsBase, providers: caps.providers });
        }
        return fail(reasonCode, formatAudioProviderUnavailableNotice(provider.displayName, kind), canOfferBuiltinPreview);
      }
    }

    const allSecrets = await this.host.collectAllStoredSecrets(apiKey);
    const safeText = (text: string) => redactAudioDiagnostics(text, allSecrets);
    for (const identity of [projectId, operationId, provider.id, modelId, collectionOptions?.outputPath]) {
      if (identity && safeText(identity) !== identity) {
        throw new Error("Audio operation metadata contains a credential");
      }
    }
    signal.throwIfAborted();
    const journal = this.host.getOrOpenMediaJobJournal();

    const requestFingerprint = computeCanonicalFingerprint({
      provider: provider.id, modelId, protocol: protocol ?? null, baseUrl: provider.baseUrl ?? null,
      prompt: request.prompt, durationSec: request.durationSec ?? null, loop: request.loop ?? false,
      promptInfluence: "promptInfluence" in request ? request.promptInfluence ?? null : null,
      preset: "preset" in request ? request.preset ?? null : null,
      instrumental: "instrumental" in request ? request.instrumental ?? null : null,
    });
    const pendingMeta = {
      projectId,
      capability: kind,
      requestedProvider: decision.requestedProvider,
      requestedModel: decision.requestedModel ?? modelId,
      ...(sessionId ? { sessionId } : {}),
      ...(attemptId ? { attemptId } : {}),
      providerName: provider.displayName,
      secrets: allSecrets,
      ...(decision.originExternalProvider ? { originExternalProvider: decision.originExternalProvider } : {}),
      ...(decision.originExternalOperationId ? { originExternalOperationId: decision.originExternalOperationId } : {}),
    };
    const isElevenLabsMusic = protocol === "elevenlabs-music";
    const existingRoot = journal.getJobByOperationId(projectId, kind, operationId);
    const observeOnly = existingRoot && (isElevenLabsMusic || isPreviewRequest);
    let claim;
    if (observeOnly) {
      if (existingRoot.requestFingerprint !== requestFingerprint || existingRoot.providerAccountId !== provider.id) {
        throw new MediaJobFingerprintMismatchError(operationId);
      }
      const attached = await this.host.backgroundMediaJobs.attachIfActive<MainAudioGenerationOutcome>(existingRoot.jobId, {
        waitBudgetMs: opts?.waitBudgetMs ?? 0,
        waitSignal: signal,
        makePending: (snapshot) => makeAudioPending(snapshot, pendingMeta),
      });
      if (attached.found) return attached.result;
      const settledRoot = journal.getJob(existingRoot.jobId) ?? existingRoot;
      const subJob = isElevenLabsMusic ? this.findExistingModelFallbackSubJob(settledRoot) : null;
      claim = journal.resumeJob((subJob ?? existingRoot).jobId);
    } else {
      claim = journal.enqueueSubmission({
        projectId, kind, providerId: safeText(provider.id), providerAccountId: provider.id,
        model: safeText(modelId), idempotencyKey: operationId,
        operationScoped: true,
        requestFingerprint,
        ...(collectionOptions && decision.reasonCode !== "ok_builtin_preview" ? { collectionOptions } : {}),
      });
    }

    if (claim.action === "in_progress") {
      const attached = await this.host.backgroundMediaJobs.attachIfActive<MainAudioGenerationOutcome>(claim.job.jobId, {
        waitBudgetMs: opts?.waitBudgetMs ?? 0,
        waitSignal: signal,
        makePending: (snapshot) => makeAudioPending(snapshot, pendingMeta),
      });
      if (attached.found) return attached.result;
      return this.readAudioJob(journal.resumeJob(claim.job.jobId).job, { secrets: allSecrets, providers: caps.providers });
    }
    if (claim.action === "poll_remote") return this.recoverFalAudioJob(settings, claim.job, signal, opts);
    if (claim.action !== "submit") return this.readAudioJob(claim.job, { secrets: allSecrets, providers: caps.providers });

    let job = claim.job;
    const supportsAmbientLoopAlternative =
      kind === "music" && protocol === "elevenlabs-music" && provider.sfxProtocol === "elevenlabs-sfx";
    const explicitModelPinned = Boolean(request.model?.trim());
    const strictModelRequired = explicitModelPinned && opts?.acceptModelFallback !== true;
    const acceptModelFallback = opts?.acceptModelFallback === true;
    const maxRateLimitRetries = opts?.maxRateLimitRetries ?? DEFAULT_MAX_AUDIO_RATE_LIMIT_RETRIES;
    const maxRetryAfterMs = opts?.maxRetryAfterMs ?? DEFAULT_MAX_AUDIO_RETRY_AFTER_MS;
    let rootRateLimitRetried = false;

    const executeWithBoundedRateLimitRetry = async (
      execSignal: AbortSignal,
      targetModel: string,
      onQueueSubmitted?: FalSfxRequest["onQueueSubmitted"],
    ): Promise<SfxGenerationResult> => {
      let rateLimitRetries = 0;
      while (true) {
        try {
          return await generate(execSignal, apiKey, onQueueSubmitted, targetModel);
        } catch (err) {
          const classified = classifyAudioProviderError(err, allSecrets);
          const plan = resolveMusicFailureRecoveryPlan({
            capability: kind,
            protocol,
            providerId: provider.id,
            operationId,
            requestedModel: targetModel,
            availableModels: kind === "music" ? provider.musicModels : provider.sfxModels,
            classification: classified,
            strictModelRequired: true,
            acceptModelFallback: false,
            priorRateLimitRetries: rateLimitRetries,
            maxRateLimitRetries,
            maxRetryAfterMs,
            supportsAmbientLoopAlternative,
            canOfferBuiltinPreview,
          });
          if (plan.action === "retry_same_request_after_delay") {
            rateLimitRetries = plan.attemptIndex;
            try {
              await sleepAbortable(plan.delayMs, execSignal);
              rootRateLimitRetried = true;
            } catch {
              // Aborted BEFORE transmitting the retry POST -> previous 429 was confirmedNotExecuted.
              throw err;
            }
            continue;
          }
          throw err;
        }
      }
    };

    const runBoundedModelFallback = async (
      execSignal: AbortSignal,
      fallbackModelId: string,
      fallbackIdempotencyKey: string,
      firstFailure: {
        safeDiagnostic: string;
        providerErrorCode?: AudioProviderErrorCode;
        httpStatus?: number;
      },
    ): Promise<MainAudioGenerationOutcome> => {
      const subFingerprint = computeCanonicalFingerprint({
        provider: provider.id,
        modelId: fallbackModelId,
        protocol: protocol ?? null,
        baseUrl: provider.baseUrl ?? null,
        prompt: request.prompt,
        durationSec: request.durationSec ?? null,
        loop: request.loop ?? false,
        instrumental: "instrumental" in request ? request.instrumental ?? null : null,
        fallbackFromOperationId: operationId,
        fallbackFromModelId: modelId,
      });
      const subClaim = journal.enqueueSubmission({
        projectId,
        kind: "music",
        providerId: safeText(provider.id),
        providerAccountId: provider.id,
        model: safeText(fallbackModelId),
        idempotencyKey: fallbackIdempotencyKey,
        operationScoped: true,
        requestFingerprint: subFingerprint,
        ...(collectionOptions ? { collectionOptions } : {}),
      });
      if (subClaim.action !== "submit") {
        return this.readAudioJob(subClaim.job, { secrets: allSecrets, providers: caps.providers });
      }
      let subJob = subClaim.job;
      if (subJob.status === "queued") {
        const transitioned = journal.transitionQueuedToClaimed(subJob.jobId, { expectedVersion: subJob.version });
        subJob = transitioned.job;
        if (!transitioned.claimed) return this.readAudioJob(subJob, { secrets: allSecrets, providers: caps.providers });
      }
      let receivedAudio = false;
      try {
        // The alternate has its own journal claim and a single provider submission.
        const fallbackAudio = await generate(execSignal, apiKey, undefined, fallbackModelId);
        receivedAudio = true;
        return await this.completeAudioJob(journal, subJob, fallbackAudio, {
          requestedProvider: decision.requestedProvider,
          requestedModel: decision.requestedModel ?? modelId,
          ...(sessionId ? { sessionId } : {}),
          ...(attemptId ? { attemptId } : {}),
          reasonCode: "ok_external",
          fallbackKind: "model_fallback",
          originExternalProvider: provider.id,
          originExternalOperationId: operationId,
          firstFailureDiagnostic: firstFailure.safeDiagnostic,
          ...(firstFailure.providerErrorCode ? { firstFailureCode: firstFailure.providerErrorCode } : {}),
          ...(firstFailure.httpStatus !== undefined ? { firstFailureHttpStatus: firstFailure.httpStatus } : {}),
          providers: caps.providers,
          secrets: allSecrets,
        });
      } catch (subErr) {
        const subClassified = receivedAudio ? AUDIO_ARTIFACT_SAVE_FAILURE : classifyAudioProviderError(subErr, allSecrets);
        const subConfirmed = !receivedAudio && subJob.status === "claimed" &&
          (subClassified.confirmedNotExecuted || isConfirmedNotExecutedMediaError(subErr));
        const subTerminal = subConfirmed || subClassified.reasonCode === "invalid_payload";
        const subNotice = subTerminal
          ? formatAudioProviderDetailedUnavailableNotice({
              providerName: provider.displayName,
              capability: "music",
              classification: subClassified,
              canOfferAmbientLoop: supportsAmbientLoopAlternative && subClassified.providerErrorCategory !== "credits_or_quota",
            })
          : formatAudioUnknownOutcomeNotice(provider.displayName);
        const subProvenance = sanitizeAudioReceipt(
          {
            projectId,
            ...(sessionId ? { sessionId } : {}),
            ...(attemptId ? { attemptId } : {}),
            operationId: fallbackIdempotencyKey,
            capability: "music",
            requestedProvider: decision.requestedProvider,
            requestedModel: decision.requestedModel ?? modelId,
            actualProvider: subJob.providerId,
            actualModel: subJob.model,
            actualSource: "external",
            state: subTerminal ? "failed" : "unknown_outcome",
            reasonCode: subClassified.reasonCode,
            fallbackKind: "model_fallback",
            originExternalProvider: provider.id,
            originExternalOperationId: operationId,
            ...(subClassified.httpStatus !== undefined ? { httpStatus: subClassified.httpStatus } : {}),
            ...(subClassified.providerErrorCode ? { providerErrorCode: subClassified.providerErrorCode } : {}),
            ...(subClassified.providerErrorCategory ? { providerErrorCategory: subClassified.providerErrorCategory } : {}),
            ...(subClassified.providerRequestId ? { providerRequestId: subClassified.providerRequestId } : {}),
            safeDiagnostic: subClassified.safeDiagnostic,
            firstFailureDiagnostic: firstFailure.safeDiagnostic,
            ...(firstFailure.providerErrorCode ? { firstFailureCode: firstFailure.providerErrorCode } : {}),
            ...(firstFailure.httpStatus !== undefined ? { firstFailureHttpStatus: firstFailure.httpStatus } : {}),
            userNotice: subNotice,
          },
          allSecrets,
        );
        const subUpdated = await this.recordAudioJobFailure(journal, subJob, subConfirmed, {
          receipt: subProvenance,
          canOfferBuiltinPreview,
          providers: caps.providers,
          secrets: allSecrets,
        });
        return this.readAudioJob(subUpdated, {
          secrets: allSecrets,
          providers: caps.providers,
          fallbackReasonCode: subClassified.reasonCode,
        });
      }
    };

    const runAudio = async (
      execSignal: AbortSignal,
      onRemoteId: (requestId: string) => void,
    ): Promise<MainAudioGenerationOutcome> => {
      if (job.status === "queued") {
        const transitioned = journal.transitionQueuedToClaimed(job.jobId, { expectedVersion: job.version });
        job = transitioned.job;
        if (!transitioned.claimed) return this.readAudioJob(job, { secrets: allSecrets, providers: caps.providers });
      }
      let receivedAudio = false;
      try {
        const audio = await executeWithBoundedRateLimitRetry(
          execSignal,
          modelId,
          ({ requestId, endpointFingerprint }) => {
            const safeRemote = sanitizeRemoteJobId(requestId, allSecrets);
            if (!safeRemote || safeText(modelId) !== modelId) return;
            job = journal.recordRemoteSubmitted(job.jobId, {
              providerJobId: safeRemote, checkpoint: { falQueueEndpointFingerprint: endpointFingerprint },
              keepOwner: true, expectedVersion: job.version,
            });
            const pendingReceipt = sanitizeAudioReceipt(
              {
                projectId,
                ...(sessionId ? { sessionId } : {}),
                ...(attemptId ? { attemptId } : {}),
                operationId,
                capability: kind,
                requestedProvider: decision.requestedProvider,
                requestedModel: modelId,
                actualProvider: job.providerId,
                actualModel: job.model,
                actualSource: "external",
                state: "pending",
                reasonCode: "remote_pending",
                sanitizedRemoteJobId: safeRemote,
                userNotice: formatAudioExternalPendingNotice(provider.displayName),
              },
              allSecrets,
            );
            this.recordAudioProvenanceNotice({
              receipt: pendingReceipt,
              canOfferBuiltinPreview,
              providers: caps.providers,
              secrets: allSecrets,
            });
            onRemoteId(safeRemote);
          },
        );
        receivedAudio = true;
        return await this.completeAudioJob(journal, job, audio, {
          requestedProvider: decision.requestedProvider,
          requestedModel: decision.requestedModel ?? modelId,
          ...(sessionId ? { sessionId } : {}),
          ...(attemptId ? { attemptId } : {}),
          reasonCode: decision.reasonCode,
          ...(decision.originExternalProvider ? { originExternalProvider: decision.originExternalProvider } : {}),
          ...(decision.originExternalOperationId ? { originExternalOperationId: decision.originExternalOperationId } : {}),
          providers: caps.providers,
          secrets: allSecrets,
        });
      } catch (err) {
        const classified = receivedAudio ? AUDIO_ARTIFACT_SAVE_FAILURE : classifyAudioProviderError(err, allSecrets);
        if (err instanceof MediaJobConflictError) {
          const current = journal.getJob(job.jobId);
          if (current) return this.readAudioJob(current, { secrets: allSecrets, providers: caps.providers });
        }
        const confirmedNotExecuted = !receivedAudio && job.status === "claimed" &&
          (classified.confirmedNotExecuted || isConfirmedNotExecutedMediaError(err));
        const isTerminalFailure =
          confirmedNotExecuted ||
          err instanceof FalAudioJobFailedError ||
          classified.reasonCode === "invalid_payload";
        const recoveryPlan = resolveMusicFailureRecoveryPlan({
          capability: kind,
          protocol,
          providerId: provider.id,
          operationId,
          requestedModel: modelId,
          availableModels: kind === "music" ? provider.musicModels : provider.sfxModels,
          classification: { ...classified, confirmedNotExecuted },
          strictModelRequired,
          acceptModelFallback: acceptModelFallback && !rootRateLimitRetried,
          priorModelFallbackCount: 0,
          priorRateLimitRetries: maxRateLimitRetries,
          maxRateLimitRetries,
          maxRetryAfterMs,
          supportsAmbientLoopAlternative,
          canOfferBuiltinPreview,
        });
        const userNotice = isTerminalFailure
          ? decision.source === "built-in"
            ? `内置${audioCapabilityLabelZh(kind)}生成失败，请重试。`
            : formatAudioProviderDetailedUnavailableNotice({
                providerName: provider.displayName,
                capability: kind,
                classification: classified,
                canOfferAmbientLoop:
                  recoveryPlan.action === "fail" ? recoveryPlan.canOfferAmbientLoopFallback : supportsAmbientLoopAlternative,
              })
          : formatAudioUnknownOutcomeNotice(provider.displayName);
        const provenance = sanitizeAudioReceipt(
          {
            projectId,
            ...(sessionId ? { sessionId } : {}),
            ...(attemptId ? { attemptId } : {}),
            operationId,
            capability: kind,
            requestedProvider: decision.requestedProvider,
            requestedModel: decision.requestedModel ?? modelId,
            actualProvider: job.providerId,
            actualModel: job.model,
            actualSource: isProceduralAudioProviderId(job.providerId) ? "built-in" : "external",
            state: isTerminalFailure ? "failed" : "unknown_outcome",
            reasonCode: classified.reasonCode,
            ...(job.providerJobId ? { sanitizedRemoteJobId: job.providerJobId } : {}),
            ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
            ...(classified.providerErrorCode ? { providerErrorCode: classified.providerErrorCode } : {}),
            ...(classified.providerErrorCategory ? { providerErrorCategory: classified.providerErrorCategory } : {}),
            ...(classified.providerRequestId ? { providerRequestId: classified.providerRequestId } : {}),
            safeDiagnostic: classified.safeDiagnostic,
            userNotice,
          },
          allSecrets,
        );
        const updated = await this.recordAudioJobFailure(journal, job, confirmedNotExecuted, {
          receipt: provenance,
          canOfferBuiltinPreview: !isProceduralAudioProviderId(job.providerId),
          providers: caps.providers,
          secrets: allSecrets,
        });
        if (recoveryPlan.action === "retry_alternate_model" && !execSignal.aborted) {
          return runBoundedModelFallback(
            execSignal,
            recoveryPlan.fallbackModelId,
            recoveryPlan.fallbackIdempotencyKey,
            {
              safeDiagnostic: classified.safeDiagnostic,
              ...(classified.providerErrorCode ? { providerErrorCode: classified.providerErrorCode } : {}),
              ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
            },
          );
        }
        return this.readAudioJob(updated, {
          secrets: allSecrets,
          providers: caps.providers,
          fallbackReasonCode: classified.reasonCode,
        });
      }
    };

    return this.host.backgroundMediaJobs.runOrAttach<MainAudioGenerationOutcome>({
      key: job.jobId,
      projectId,
      kind,
      operationId,
      provider: job.providerId,
      model: job.model,
      providerAccountId: job.providerAccountId,
      ...(job.collectionOptions?.outputPath ? { outputPath: job.collectionOptions.outputPath } : {}),
      ...(opts?.noticeScope ? { noticeScope: opts.noticeScope } : {}),
      ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
      waitSignal: signal,
      start: ({ signal: jobSignal, update }) => runAudio(jobSignal, (providerJobId) => update({ providerJobId })),
      makePending: (snapshot) => {
        const pendingOutcome = makeAudioPending(snapshot, pendingMeta);
        if (pendingOutcome.provenance) {
          this.recordAudioProvenanceNotice({
            receipt: pendingOutcome.provenance,
            canOfferBuiltinPreview: canOfferBuiltinPreview && pendingOutcome.canOfferBuiltinPreview === true,
            providers: caps.providers,
            secrets: allSecrets,
          });
        }
        return pendingOutcome;
      },
      classifyOutcome: classifyMediaOutcome,
    });
  }

  async generateSfx(
    params: MainSfxGenRequest,
    signal: AbortSignal,
    opts?: DesktopAudioExecutionOptions,
  ): Promise<MainAudioGenerationOutcome> {
    return withSafeMediaDiagnostics(
      (extra) => this.host.collectAllStoredSecrets(extra),
      async () => this.generateAudioWithSettings("sfx", await this.host.getSettings(), { ...params, caller: params.caller ?? "workbench" }, signal, opts),
    );
  }

  async generateMusic(
    params: MainMusicGenRequest,
    signal: AbortSignal,
    opts?: DesktopAudioExecutionOptions,
  ): Promise<MainAudioGenerationOutcome> {
    return withSafeMediaDiagnostics(
      (extra) => this.host.collectAllStoredSecrets(extra),
      async () => this.generateAudioWithSettings("music", await this.host.getSettings(), { ...params, caller: params.caller ?? "workbench" }, signal, opts),
    );
  }

  async generateModel3dWithSettings(
    settings: AiSettings,
    params: MainModel3dGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<Model3dGenerationOutcome> {
    assertMediaWaitBudget(opts?.waitBudgetMs);
    if (signal.aborted) {
      const err = new Error("3D generation cancelled");
      err.name = "AbortError";
      throw err;
    }
    return withSafeMediaDiagnostics(
      (extra) => this.host.collectAllStoredSecrets(extra),
      async (secrets) => {
        const configuredProviders = await this.host.listAiCredentialIds();
        const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });
        const { provider, modelId } = this.resolveTargetModel3dProvider(caps, params.providerId, params.modelId);
        const config = await this.model3dProviderConfig(provider, modelId);
        if (!config) throw new Error(`服务商「${provider.displayName}」尚未保存 API Key。`);
        const idempotencyKey = MediaOperationIdSchema.parse(params.idempotencyKey);
        await ensureGlbDracoDecoderReady();
        const resolvedAssetTier =
          params.collectionOptions?.assetTier ??
          classifyModel3dAssetTier({
            outputPath: params.collectionOptions?.outputPath,
            prompt: params.prompt,
          });
        const resolvedTargetPolycount = resolveModel3dTargetPolycount({
          targetPolycount: params.targetPolycount ?? params.collectionOptions?.requestedPolycount,
          assetTier: params.collectionOptions?.assetTier,
          outputPath: params.collectionOptions?.outputPath,
          prompt: params.prompt,
        });
        const request = Model3dGenerationRequestSchema.parse({
          idempotencyKey,
          providerAccountId: provider.id,
          prompt: params.prompt,
          providerId: provider.id,
          modelId,
          mode: params.mode ?? (params.referenceImage ? "image-to-3d" : "text-to-3d"),
          ...(params.referenceImage ? {
            referenceImage: {
              mediaType: params.referenceImage.mediaType,
              bytesBase64: params.referenceImage.dataBase64,
              role: "concept-mockup" as const,
            },
          } : {}),
          targetPolycount: resolvedTargetPolycount,
          assetTier: resolvedAssetTier,
          ...(params.assetProfile !== undefined
            ? { assetProfile: params.assetProfile }
            : params.collectionOptions?.assetProfile !== undefined
              ? { assetProfile: params.collectionOptions.assetProfile }
              : {}),
          ...(params.posePreset !== undefined
            ? { posePreset: params.posePreset }
            : params.collectionOptions?.posePreset !== undefined
              ? { posePreset: params.collectionOptions.posePreset }
              : {}),
          texture: params.texture ?? true,
          pbr: params.pbr ?? true,
          rig: params.rig ?? false,
          ...(params.animationPreset !== undefined ? { animationPreset: params.animationPreset } : {}),
          ...(params.animationPresets !== undefined ? { animationPresets: params.animationPresets } : {}),
          ...(params.animationActions !== undefined ? { animationActions: params.animationActions } : {}),
          ...(params.animationPrompts !== undefined ? { animationPrompts: params.animationPrompts } : {}),
          ...(params.animationInPlace !== undefined ? { animationInPlace: params.animationInPlace } : {}),
        });

        signal.throwIfAborted();
        const artifactOpts = this.mediaArtifactOptions();
        const diagnosticConfig = { ...config, diagnosticSecrets: secrets };
        let claimed = claimModel3dSubmission({
          projectId: params.projectId,
          config: diagnosticConfig,
          request,
          journal: artifactOpts.journal,
          initialStatus: "queued",
          ...(params.collectionOptions ? { collectionOptions: params.collectionOptions } : {}),
        });
        if (claimed.claim.action === "in_progress") {
          if (opts?.waitBudgetMs !== undefined) {
            const attached = await this.host.backgroundMediaJobs.attachIfActive<Model3dGenerationOutcome>(claimed.claim.job.jobId, {
              waitBudgetMs: opts.waitBudgetMs,
              waitSignal: signal,
              makePending: (snapshot) => this.buildModel3dPending(snapshot),
            });
            if (attached.found) return attached.result;
            claimed = { ...claimed, claim: artifactOpts.journal.resumeJob(claimed.claim.job.jobId) };
          }
        }

        const execute = (jobSignal: AbortSignal, onProgress?: Parameters<typeof executeClaimedModel3dSubmission>[0]["onProgress"]) =>
          executeClaimedModel3dSubmission({
            ...artifactOpts,
            config: diagnosticConfig,
            request,
            projectId: params.projectId,
            signal: jobSignal,
            ...(onProgress ? { onProgress } : {}),
          }, claimed);

        const job = claimed.claim.job;
        if (claimed.claim.action !== "submit" && claimed.claim.action !== "poll_remote") {
          return (await execute(signal)).outcome;
        }
        return this.host.backgroundMediaJobs.runOrAttach<Model3dGenerationOutcome>({
          key: job.jobId,
          projectId: params.projectId,
          kind: "model3d",
          operationId: idempotencyKey,
          provider: job.providerId,
          model: job.model,
          providerAccountId: job.providerAccountId,
          ...(job.providerJobId ? { providerJobId: job.providerJobId } : {}),
          ...(job.collectionOptions?.outputPath ? { outputPath: job.collectionOptions.outputPath } : {}),
          ...(opts?.noticeScope ? { noticeScope: opts.noticeScope } : {}),
          ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
          waitSignal: signal,
          start: async ({ signal: jobSignal, update }) => {
            try {
              return (await execute(jobSignal, ({ job: progressJob, poll }) => {
                this.recordModel3dStageFromPoll(progressJob, poll);
                update({
                  ...(progressJob.providerJobId ? { providerJobId: progressJob.providerJobId } : {}),
                  ...(poll.progressPct !== undefined ? { progressPct: poll.progressPct } : {}),
                });
              })).outcome;
            } finally {
              this.model3dStageByJobId.delete(job.jobId);
            }
          },
          makePending: (snapshot) => this.buildModel3dPending(snapshot),
          classifyOutcome: classifyMediaOutcome,
        });
      },
    );
  }

  async resumeMediaOperation(
    projectId: string,
    kind: MediaOperationKind,
    operationId: string,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<MediaAssetOperationResult> {
    assertMediaWaitBudget(opts?.waitBudgetMs);
    if (signal.aborted) {
      const err = new Error("Media resume cancelled");
      err.name = "AbortError";
      throw err;
    }
    return withSafeMediaDiagnostics(
      (extra) => this.host.collectAllStoredSecrets(extra),
      async (secrets) => {
        const normalizedOperationId = MediaOperationIdSchema.parse(operationId);
        // Look up durable journal receipt FIRST so provider/setting changes never strand a completed or active job.
        const options = this.mediaArtifactOptions();
        const job = options.journal.getJobByOperationId(projectId, kind, normalizedOperationId);
        if (!job) throw new Error("No media operation with this ID was found in the current project");
        const collectionOptions = () => options.journal.getJob(job.jobId)?.collectionOptions ?? null;

        if (kind === "image") {
          const attached = await this.host.backgroundMediaJobs.attachIfActive<ImageAssetGenerationOutcome>(job.jobId, {
            ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
            waitSignal: signal,
            makePending: ({ jobId, provider: p, model: m, providerJobId, progressPct, elapsedMs }) => ({
              outcome: "pending",
              provider: p,
              model: m,
              jobId,
              ...(providerJobId ? { providerJobId } : {}),
              ...(progressPct !== undefined ? { progressPct } : {}),
              elapsedMs,
            }),
          });
          if (attached.found) {
            return { kind: "image", operationId: normalizedOperationId, result: attached.result, collectionOptions: collectionOptions() };
          }
          this.host.backgroundMediaJobs.acknowledgeNotice(projectId, job.jobId);
          return {
            kind: "image",
            operationId: normalizedOperationId,
            result: await this.readImageJob(options.journal.resumeJob(job.jobId).job),
            collectionOptions: collectionOptions(),
          };
        }

        if (kind === "speech") {
          const attached = await this.host.backgroundMediaJobs.attachIfActive<SpeechAssetGenerationOutcome>(job.jobId, {
            ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
            waitSignal: signal,
            makePending: ({ jobId, provider: p, model: m, providerJobId, progressPct, elapsedMs }) => ({
              outcome: "pending",
              provider: p,
              model: m,
              jobId,
              ...(providerJobId ? { providerJobId } : {}),
              ...(progressPct !== undefined ? { progressPct } : {}),
              elapsedMs,
            }),
          });
          if (attached.found) {
            return { kind: "speech", operationId: normalizedOperationId, result: attached.result, collectionOptions: collectionOptions() };
          }
          this.host.backgroundMediaJobs.acknowledgeNotice(projectId, job.jobId);
          return {
            kind: "speech",
            operationId: normalizedOperationId,
            result: await this.readSpeechJob(options.journal.resumeJob(job.jobId).job),
            collectionOptions: collectionOptions(),
          };
        }

        if (kind === "sfx" || kind === "music") {
          // The live execution is registered under the root job, including while its
          // alternate POST is in flight. Resolve the durable child only after checking it.
          const targetJob = this.findExistingModelFallbackSubJob(job) ?? job;
          const attached = await this.host.backgroundMediaJobs.attachIfActive<MainAudioGenerationOutcome>(job.jobId, {
            ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
            waitSignal: signal,
            makePending: (snapshot) =>
              makeAudioPending(snapshot, {
                projectId,
                capability: kind,
                requestedProvider: targetJob.providerId,
                requestedModel: targetJob.model,
                secrets,
              }),
          });
          if (attached.found) {
            return { kind, operationId: normalizedOperationId, result: attached.result, collectionOptions: collectionOptions() };
          }
          this.host.backgroundMediaJobs.acknowledgeNotice(projectId, targetJob.jobId);
          const receipt = options.journal.resumeJob(targetJob.jobId);
          return {
            kind,
            operationId: normalizedOperationId,
            result: receipt.action === "poll_remote" && receipt.job.checkpoint?.falQueueEndpointFingerprint
              ? await this.recoverFalAudioJob(await this.host.getSettings(), receipt.job, signal, opts)
              : await this.readAudioJob(receipt.job, { secrets }),
            collectionOptions: collectionOptions(),
          };
        }

        await ensureGlbDracoDecoderReady();
        const attached = await this.host.backgroundMediaJobs.attachIfActive<Model3dGenerationOutcome>(job.jobId, {
          ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
          waitSignal: signal,
          makePending: (snapshot) => this.buildModel3dPending(snapshot),
        });
        if (attached.found) {
          return { kind: "model3d", operationId: normalizedOperationId, result: attached.result, collectionOptions: collectionOptions() };
        }

        const observed = options.journal.resumeJob(job.jobId);
        const latest = observed.job;
        let config: Model3dProviderConfig | undefined;
        const needsProvider = observed.action === "poll_remote" ||
          (observed.action === "reuse_completed" && !latest.localPath && latest.providerJobId !== null);
        if (needsProvider) {
          const settings = await this.host.getSettings();
          const configuredProviders = await this.host.listAiCredentialIds();
          const caps = resolveMediaCapabilitiesStatus({ settings, configuredProviders });
          const provider = caps.providers.find((item) => item.id === latest.providerAccountId && item.enabled);
          if (provider) config = await this.model3dProviderConfig(provider, latest.model);
          if (config && !matchesModel3dResumeEndpoint(config, latest)) config = undefined;
        }
        signal.throwIfAborted();
        const diagnosticConfig = config ? { ...config, diagnosticSecrets: secrets } : undefined;
        const execute = (jobSignal: AbortSignal, onProgress?: Parameters<typeof resumeModel3dWithJournal>[0]["onProgress"]) =>
          resumeModel3dWithJournal({ ...options, signal: jobSignal, ...(onProgress ? { onProgress } : {}) }, latest.jobId, diagnosticConfig);
        if (needsProvider && config) {
          const result = await this.host.backgroundMediaJobs.runOrAttach<Model3dGenerationOutcome>({
            key: latest.jobId,
            projectId,
            kind: "model3d",
            operationId: normalizedOperationId,
            provider: latest.providerId,
            model: latest.model,
            providerAccountId: latest.providerAccountId,
            ...(latest.providerJobId ? { providerJobId: latest.providerJobId } : {}),
            ...(latest.collectionOptions?.outputPath ? { outputPath: latest.collectionOptions.outputPath } : {}),
            ...(opts?.noticeScope ? { noticeScope: opts.noticeScope } : {}),
            ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
            waitSignal: signal,
            start: async ({ signal: jobSignal, update }) => {
              try {
                return (await execute(jobSignal, ({ job: progressJob, poll }) => {
                  this.recordModel3dStageFromPoll(progressJob, poll);
                  update({
                    ...(progressJob.providerJobId ? { providerJobId: progressJob.providerJobId } : {}),
                    ...(poll.progressPct !== undefined ? { progressPct: poll.progressPct } : {}),
                  });
                })).outcome;
              } finally {
                this.model3dStageByJobId.delete(latest.jobId);
              }
            },
            makePending: (snapshot) => this.buildModel3dPending(snapshot),
            classifyOutcome: classifyMediaOutcome,
          });
          return { kind: "model3d", operationId: normalizedOperationId, result, collectionOptions: collectionOptions() };
        }
        const result = await execute(signal);
        if (result.outcome.outcome !== "pending") this.host.backgroundMediaJobs.acknowledgeNotice(projectId, job.jobId);
        return { kind: "model3d", operationId: normalizedOperationId, result: result.outcome, collectionOptions: collectionOptions() };
      },
    );
  }
}
