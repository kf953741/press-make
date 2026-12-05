import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderSVG } from "uqr";
import { assertNoSymlinkPath, renameWithWindowsRetry } from "@pressmake/core";
import {
  EditCommandSchema,
  FixedVersionSharePayloadSchema,
  PlaytestShareFeedbackSchema,
  ReplayBookmarkSchema,
  canonicalJson,
  evaluateDevicePerformanceBudget,
  type DevicePerformanceBudgetEvaluation,
  type DevicePerformanceTelemetryReport,
  type EditCommandInput,
  type EditImpactScope,
  type FixedVersionSharePayload,
  type PlaytestFeedbackCategory,
  type PlaytestShareFeedback,
  type PlaytestShareFeedbackInput,
  type ReplayMilestoneKind,
  type TargetDeviceProfileId,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type {
  RuntimeEditCommand,
  RuntimeEditDispatchOutcome,
  RuntimeReplayBookmark,
  RuntimeSession,
  RuntimeSessionSnapshot,
} from "@pressmake/three-runtime/runtime-session";
import type { DeployProviderId } from "../deploy/types.js";
import { normalizeDeployedUrl } from "../host/share-publisher.js";
import type { CreatorSession } from "../session/creator-session.js";
import {
  VerificationScheduler,
  createRuntimeSessionVerificationDriver,
  toVerificationMilestoneKind,
  type DeviceBudgetEvidenceInput,
  type SharedVerificationSuite,
  type VerificationContentIdentity,
  type VerificationDriver,
  type VerificationMilestoneKind,
  type VerificationSchedulerExecuteResult,
} from "../verification/index.js";

// ============================================================================
// 1. Fixed-Version Share Payload Builder (Honest LAN QR vs Credentialed Public)
// ============================================================================

export interface CreateLanQrSharePayloadInput {
  readonly channel: "lan_qr";
  readonly projectId: string;
  readonly projectTitle: string;
  readonly shareCheckpointId: string;
  readonly documentRevision: number;
  readonly artifactDigest: string;
  readonly lanUrl: string;
  readonly targetDeviceProfile?: TargetDeviceProfileId;
  readonly expiresAt?: string;
  readonly includeQrSvg?: boolean;
}

export interface PublicStaticDeploymentReceipt {
  readonly provider: Exclude<DeployProviderId, "byo-zip">;
  readonly liveUrl: string;
  readonly deploymentId: string;
  readonly publishedAt: string;
  readonly verifiedLive: boolean;
  readonly artifactDigest: string;
}

export interface CreatePublicStaticSharePayloadInput {
  readonly channel: "public_static";
  readonly projectId: string;
  readonly projectTitle: string;
  readonly shareCheckpointId: string;
  readonly documentRevision: number;
  readonly artifactDigest: string;
  /** Must be explicitly true — Press Make never fabricates zero-config public cloud hosting. */
  readonly credentialsConfigured: boolean;
  readonly deploymentReceipt: PublicStaticDeploymentReceipt | null | undefined;
  readonly targetDeviceProfile?: TargetDeviceProfileId;
  readonly includeQrSvg?: boolean;
}

export type CreateFixedVersionSharePayloadInput =
  | CreateLanQrSharePayloadInput
  | CreatePublicStaticSharePayloadInput;

function bindCheckpointQueryParam(rawUrl: string, shareCheckpointId: string): string {
  const normalized = normalizeDeployedUrl(rawUrl);
  const parsed = new URL(normalized);
  parsed.searchParams.set("pm_share_chk", shareCheckpointId);
  return parsed.toString();
}

/**
 * Generates an immutable fixed-checkpoint share payload with strict channel honesty:
 * - `lan_qr`: zero-config local Wi-Fi QR testing (`requiresCredentials: false`, `isPubliclyReachable: false`).
 * - `public_static`: requires explicit hosting credentials AND a verified deployment receipt whose
 *   `artifactDigest` matches the fixed checkpoint (`requiresCredentials: true`, `isPubliclyReachable: true`).
 *   Fails closed when credentials or verified receipt are missing — NEVER fakes zero-config public hosting.
 */
export function createFixedVersionSharePayload(
  input: CreateFixedVersionSharePayloadInput,
): FixedVersionSharePayload {
  const shareCheckpointId = input.shareCheckpointId.trim();
  if (!shareCheckpointId) {
    throw new Error("shareCheckpointId is required for fixed-version sharing");
  }
  const targetDeviceProfile: TargetDeviceProfileId = input.targetDeviceProfile ?? "ios_safari_min";
  const createdAt = new Date().toISOString();
  const shareId = `share-${input.channel}-${shareCheckpointId.slice(0, 16)}-${randomUUID().slice(0, 8)}`;

  if (input.channel === "lan_qr") {
    const shareUrl = bindCheckpointQueryParam(input.lanUrl, shareCheckpointId);
    const qrSvg = input.includeQrSvg !== false ? renderSVG(shareUrl) : undefined;
    return FixedVersionSharePayloadSchema.parse({
      schemaVersion: 1,
      shareId,
      projectId: input.projectId,
      projectTitle: input.projectTitle.trim() || "Untitled Game",
      channel: "lan_qr",
      requiresCredentials: false,
      hostingProvider: "lan-preview",
      isPubliclyReachable: false,
      shareCheckpointId,
      documentRevision: input.documentRevision,
      artifactDigest: input.artifactDigest.toLowerCase(),
      shareUrl,
      ...(qrSvg ? { qrSvg } : {}),
      targetDeviceProfile,
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      honestChannelNotice:
        "Zero-config LAN QR preview (same Wi-Fi network only; not publicly reachable on the internet).",
      createdAt,
    });
  }

  // public_static: fail closed unless explicit hosting credentials & verified receipt exist!
  if (!input.credentialsConfigured) {
    throw new Error(
      "public_static sharing requires explicit hosting provider credentials (Cloudflare Pages, GitHub Pages, or S3/R2). Use lan_qr for zero-config local Wi-Fi playtesting.",
    );
  }
  const receipt = input.deploymentReceipt;
  if (!receipt || !receipt.verifiedLive || !receipt.deploymentId.trim() || !receipt.publishedAt.trim()) {
    throw new Error(
      "public_static sharing requires a verified deployment receipt with deploymentId, publishedAt, and verifiedLive=true.",
    );
  }
  if (receipt.artifactDigest.toLowerCase() !== input.artifactDigest.toLowerCase()) {
    throw new Error(
      `Deployment receipt artifactDigest (${receipt.artifactDigest}) does not match checkpoint artifactDigest (${input.artifactDigest}).`,
    );
  }

  const shareUrl = bindCheckpointQueryParam(receipt.liveUrl, shareCheckpointId);
  const qrSvg = input.includeQrSvg !== false ? renderSVG(shareUrl) : undefined;
  return FixedVersionSharePayloadSchema.parse({
    schemaVersion: 1,
    shareId,
    projectId: input.projectId,
    projectTitle: input.projectTitle.trim() || "Untitled Game",
    channel: "public_static",
    requiresCredentials: true,
    hostingProvider: receipt.provider,
    isPubliclyReachable: true,
    shareCheckpointId,
    documentRevision: input.documentRevision,
    artifactDigest: input.artifactDigest.toLowerCase(),
    shareUrl,
    ...(qrSvg ? { qrSvg } : {}),
    targetDeviceProfile,
    deploymentId: receipt.deploymentId.trim(),
    publishedAt: receipt.publishedAt.trim(),
    honestChannelNotice: `Published via configured ${receipt.provider} static hosting (deployment ${receipt.deploymentId.trim()}, fixed checkpoint ${shareCheckpointId}).`,
    createdAt,
  });
}

/**
 * Converts a protocol `DevicePerformanceTelemetryReport` (e.g. attached to a real-device
 * `PlaytestShareFeedback.telemetrySample`) directly into a Four-Layer Qualification input.
 */
export function toQualificationDeviceBudgetEvidence(
  report: DevicePerformanceTelemetryReport,
  contentIdentity?: VerificationContentIdentity,
): DeviceBudgetEvidenceInput {
  const evaluated = evaluateDevicePerformanceBudget(report);
  return {
    profileId: report.profileId,
    captureEnvironment: report.captureEnvironment.kind,
    isRealTargetDevice: evaluated.isRealTargetDevice,
    ...(contentIdentity ? { contentIdentity: structuredClone(contentIdentity) } : {}),
    targetHz: 60,
    rafCadence: {
      p95Ms: report.rafCadence.p95Ms,
      frameOver50msRatio: report.rafCadence.over50msCount / report.rafCadence.intervals,
      intervals: report.rafCadence.intervals,
    },
    ...(report.gpuFps
      ? {
          gpuFps: {
            averageFps: report.gpuFps.averageGpuFps,
            p05Fps: report.gpuFps.p05GpuFps,
            measurementMethod: report.gpuFps.measurementMethod,
          },
        }
      : {}),
    ...(report.endToEndInputLatencyMs
      ? {
          endToEndInputLatencyMs: {
            medianMs: report.endToEndInputLatencyMs.medianMs,
            p95Ms: report.endToEndInputLatencyMs.p95Ms,
            measurementMethod: report.endToEndInputLatencyMs.measurementMethod,
          },
        }
      : {}),
    sustainedPlaytestMinutes: report.sustainedMemory.heapSnapshotsMb.at(-1)!.minute - report.sustainedMemory.heapSnapshotsMb[0]!.minute,
    memoryMonotonicLeakDetected: evaluated.monotonicHeapLeakDetected,
    memoryBudgetExceeded: evaluated.memoryBudgetExceeded,
    audioUnlockSucceeded: report.lifecycle.audioUnlockSucceeded,
    ...(report.lifecycle.initialLoadSucceeded !== undefined ? { initialLoadSucceeded: report.lifecycle.initialLoadSucceeded } : {}),
    ...(report.lifecycle.inputActionsTested !== undefined ? { inputActionsTested: report.lifecycle.inputActionsTested } : {}),
    pauseResumeCyclesTested: report.lifecycle.pauseResumeCyclesTested,
    inputBlockedCount: report.lifecycle.inputBlockedCount,
    audioBlockedCount: report.lifecycle.audioBlockedCount,
    pauseResumeBlockedCount: report.lifecycle.pauseResumeBlockedCount,
    deviceLabel: `${report.captureEnvironment.deviceModel} (${report.captureEnvironment.osName} ${report.captureEnvironment.osVersion} / ${report.captureEnvironment.browserName})`,
  };
}

// ============================================================================
// 2. Stateful Share Feedback Store, Import & Targeted Edit-Reverify Loop
// ============================================================================

export type FeedbackResolutionStatus = "open" | "imported" | "resolved" | "needs_followup";

export interface FeedbackResolutionReceipt {
  readonly resolvedAt: string;
  readonly beforeDocumentRevision: number;
  readonly afterDocumentRevision: number;
  readonly appliedOperationIds: readonly string[];
  readonly reverifiedMilestones: readonly VerificationMilestoneKind[];
  readonly verificationPassed: boolean;
  readonly evidenceIds: readonly string[];
}

export interface StoredPlaytestShareFeedback {
  readonly feedback: PlaytestShareFeedback;
  readonly shareChannel: FixedVersionSharePayload["channel"];
  readonly status: FeedbackResolutionStatus;
  readonly telemetryEvaluation?: DevicePerformanceBudgetEvaluation;
  readonly resolution?: FeedbackResolutionReceipt;
}

export interface FeedbackEditableTargetHint {
  readonly kind: "param" | "entity_prop" | "camera" | "material";
  readonly key: string;
  readonly entityId?: string;
  readonly label: string;
}

export interface ImportedFeedbackContext {
  readonly feedback: PlaytestShareFeedback;
  readonly sharePayload: FixedVersionSharePayload;
  readonly restoredTick: number;
  readonly restoredDocumentRevision: number;
  readonly focusedSceneId: string;
  readonly focusedEntityId: string | null;
  readonly restoredBookmarkId: string;
  readonly candidateEditableTargets: readonly FeedbackEditableTargetHint[];
  readonly telemetryEvaluation?: DevicePerformanceBudgetEvaluation;
}

export interface ApplyFeedbackEditRoundOptions {
  readonly feedbackId: string;
  readonly expectedShareCheckpointId: string;
  readonly session: RuntimeSession;
  readonly creatorSession?: CreatorSession;
  readonly projectSessionEpoch?: number;
  readonly editCommands: readonly (Omit<EditCommandInput, "expectedDocumentRevision" | "projectSessionEpoch"> & {
    readonly expectedDocumentRevision?: number;
    readonly projectSessionEpoch?: number;
  })[];
  readonly verificationSuite: SharedVerificationSuite;
  readonly verificationScheduler: VerificationScheduler;
  readonly codeHash: string;
  readonly runtimePackVersion?: string;
  readonly affectedMilestones?: readonly VerificationMilestoneKind[];
  readonly browserDriver?: VerificationDriver;
  readonly extractMetrics?: (session: RuntimeSession, milestone: VerificationMilestoneKind) => Record<string, unknown>;
}

export interface FeedbackEditRoundResult {
  readonly feedbackId: string;
  readonly importedContext: ImportedFeedbackContext;
  readonly dispatchedOutcomes: readonly RuntimeEditDispatchOutcome[];
  readonly verification: VerificationSchedulerExecuteResult;
  readonly status: FeedbackResolutionStatus;
  readonly receipt: FeedbackResolutionReceipt;
  readonly updatedRecord: StoredPlaytestShareFeedback;
}

interface PersistedShareFeedbackStore {
  readonly schemaVersion: 1;
  readonly shares: FixedVersionSharePayload[];
  readonly feedbacks: StoredPlaytestShareFeedback[];
  readonly bookmarks?: TrustedShareBookmark[];
  readonly updatedAt: string;
}

interface TrustedShareBookmark {
  readonly shareId: string;
  readonly sceneId: string;
  readonly bookmark: PlaytestShareFeedback["replayBookmark"];
}

const SHARE_FEEDBACK_SUBDIR = path.join(".pressmake", "share-feedback");
const STORE_FILENAME = "store.json";

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", flag: "wx", mode: 0o600, flush: true });
    await renameWithWindowsRetry(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function defaultMilestonesForFeedback(feedback: PlaytestShareFeedback): VerificationMilestoneKind[] {
  const bookmarkMilestone = toVerificationMilestoneKind(feedback.replayBookmark.milestone);
  const base = new Set<VerificationMilestoneKind>([bookmarkMilestone, "core_action", "success"]);
  if (feedback.category === "bug") {
    base.add("intentional_error");
    base.add("failure_recovery");
    base.add("restart_continue");
  } else if (feedback.category === "too_hard") {
    base.add("failure_recovery");
  } else if (feedback.category === "camera_blocked" || feedback.category === "visual_note") {
    base.add("first_impression");
  }
  return [...base];
}

function deriveEditableTargetHints(
  session: RuntimeSession,
  feedback: PlaytestShareFeedback,
): FeedbackEditableTargetHint[] {
  const hints: FeedbackEditableTargetHint[] = [];
  const declaredParams = session.getDeclaredParameters();
  const snap = session.snapshot();

  const categoryDomains: Readonly<Record<PlaytestFeedbackCategory, readonly string[]>> = {
    camera_blocked: ["camera"],
    too_hard: ["simulation", "puzzle_logic", "input"],
    feel_issue: ["simulation", "input", "effects", "camera"],
    visual_note: ["material", "scene", "ui", "camera"],
    bug: ["simulation", "puzzle_logic", "input", "camera"],
  };
  const wantedDomains = new Set(categoryDomains[feedback.category]);

  if (feedback.entityId && snap.entityProps[feedback.entityId]) {
    for (const key of Object.keys(snap.entityProps[feedback.entityId]!)) {
      hints.push({
        kind: feedback.category === "camera_blocked" ? "camera" : "entity_prop",
        key,
        entityId: feedback.entityId,
        label: `${feedback.entityId}.${key}`,
      });
    }
  }

  for (const param of declaredParams) {
    if (param.dependencyDomains.some((d) => wantedDomains.has(d))) {
      hints.push({
        kind: "param",
        key: param.key,
        label: param.label,
      });
    }
  }

  return hints;
}

function documentState(snapshot: RuntimeSessionSnapshot | NonNullable<PlaytestShareFeedback["replayBookmark"]["sessionSnapshot"]>): unknown {
  return {
    projectId: snapshot.projectId,
    documentRevision: snapshot.documentRevision,
    activeRuntimeRevision: snapshot.activeRuntimeRevision,
    artRecipeId: snapshot.artRecipeId ?? null,
    paramValues: snapshot.paramValues,
    entityProps: snapshot.entityProps,
    documentParams: snapshot.documentParams ?? snapshot.paramValues,
    documentEntityProps: snapshot.documentEntityProps ?? snapshot.entityProps,
    pendingRestartParams: snapshot.pendingRestartParams,
    pendingRestartEntities: snapshot.pendingRestartEntities,
    assetSlots: snapshot.assetSlots ?? [],
    pendingRestartAssetSlots: snapshot.pendingRestartAssetSlots ?? [],
    moduleContracts: snapshot.moduleContracts ?? [],
    pendingModuleContracts: snapshot.pendingModuleContracts ?? [],
  };
}

function computeIdentityFromSession(
  session: RuntimeSession,
  codeHash: string,
  runtimePackVersion: string,
): VerificationContentIdentity {
  const snap = session.snapshot();
  return {
    documentHash: sha256Hex(canonicalJson(documentState(snap))),
    codeHash,
    runtimePackVersion,
    assetSetHash: sha256Hex(canonicalJson(snap.assetSlots ?? [])),
  };
}

/**
 * Closed-loop Stateful Share & Playtest Feedback service (Phase 3):
 * Fixed-checkpoint QR/static share -> real player stateful feedback (scene/entity/bookmark/device/telemetry)
 * -> import into creator session -> targeted EditCommand -> Scheduler reverification!
 */
export class StatefulShareFeedbackService {
  private readonly storePath: string | null;
  private readonly shares = new Map<string, FixedVersionSharePayload>();
  private readonly feedbacks = new Map<string, StoredPlaytestShareFeedback>();
  private readonly bookmarks = new Map<string, TrustedShareBookmark>();
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options?: { readonly workspaceDir?: string; readonly storeDir?: string; readonly projectId?: string }) {
    this.projectId = options?.projectId ?? null;
    const storeDir = options?.storeDir ?? (options?.workspaceDir ? path.join(options.workspaceDir, SHARE_FEEDBACK_SUBDIR) : undefined);
    this.storePath = storeDir
      ? path.join(storeDir, STORE_FILENAME)
      : null;
  }

  private readonly projectId: string | null;

  async loadFromDisk(): Promise<void> {
    return this.serialize(() => this.readStore());
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(action);
    this.writeQueue = run.catch(() => {});
    return run;
  }

  private async readStore(): Promise<void> {
    if (!this.storePath) return;
    try {
      await assertNoSymlinkPath(this.storePath, { leaf: "file", allowMissing: true });
      const raw = await readFile(this.storePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedShareFeedbackStore;
      if (parsed?.schemaVersion !== 1) return;
      this.shares.clear();
      this.feedbacks.clear();
      this.bookmarks.clear();
      for (const s of parsed.shares ?? []) {
        const validShare = FixedVersionSharePayloadSchema.safeParse(s);
        if (validShare.success && (!this.projectId || validShare.data.projectId === this.projectId)) this.shares.set(validShare.data.shareId, validShare.data);
      }
      for (const entry of parsed.bookmarks ?? []) {
        const bookmark = ReplayBookmarkSchema.safeParse(entry.bookmark);
        if (bookmark.success && this.shares.has(entry.shareId) && typeof entry.sceneId === "string") {
          this.bookmarks.set(this.bookmarkKey(entry.shareId, bookmark.data.bookmarkId), { ...entry, bookmark: bookmark.data });
        }
      }
      for (const fb of parsed.feedbacks ?? []) {
        const validFb = PlaytestShareFeedbackSchema.safeParse(fb.feedback);
        if (validFb.success) {
          this.feedbacks.set(validFb.data.feedbackId, {
            ...fb,
            feedback: validFb.data,
          });
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
  }

  private async persistIfConfigured(): Promise<void> {
    if (!this.storePath) return;
    await assertNoSymlinkPath(this.storePath, { leaf: "file", allowMissing: true });
    const payload: PersistedShareFeedbackStore = {
      schemaVersion: 1,
      shares: [...this.shares.values()],
      feedbacks: [...this.feedbacks.values()],
      bookmarks: [...this.bookmarks.values()],
      updatedAt: new Date().toISOString(),
    };
    await atomicWriteJson(this.storePath, payload);
  }

  async registerSharePayload(payload: FixedVersionSharePayload): Promise<FixedVersionSharePayload> {
    const parsed = FixedVersionSharePayloadSchema.parse(payload);
    if (this.projectId && parsed.projectId !== this.projectId) throw new Error("Share payload belongs to a different project");
    return this.serialize(async () => {
      await this.insertImmutable(this.shares, parsed.shareId, parsed);
      return structuredClone(parsed);
    });
  }

  private async insertImmutable<T>(records: Map<string, T>, id: string, value: T): Promise<void> {
    const existing = records.get(id);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(value)) throw new Error(`Conflicting immutable record "${id}"`);
      return;
    }
    records.set(id, value);
    try {
      await this.persistIfConfigured();
    } catch (error) {
      records.delete(id);
      throw error;
    }
  }

  private bookmarkKey(shareId: string, bookmarkId: string): string {
    return JSON.stringify([shareId, bookmarkId]);
  }

  /** Capture on the trusted fixed-version runtime, before accepting a player reference to this state. */
  async registerShareBookmark(shareId: string, sceneId: string, bookmarkId: string, session: RuntimeSession): Promise<void> {
    const bookmark = ReplayBookmarkSchema.parse(session.getBookmark(bookmarkId));
    await this.serialize(async () => {
      const share = this.shares.get(shareId);
      if (!share || bookmark.sessionSnapshot?.projectId !== share.projectId ||
          bookmark.documentRevision !== share.documentRevision || bookmark.sessionSnapshot.activeRuntimeRevision !== share.documentRevision ||
          !session.hasScene(sceneId)) {
        throw new Error("Trusted bookmark must belong to the fixed share project, scene and revision");
      }
      await this.insertImmutable(this.bookmarks, this.bookmarkKey(shareId, bookmarkId), { shareId, sceneId, bookmark });
    });
  }

  getSharePayload(shareId: string): FixedVersionSharePayload | null {
    const found = this.shares.get(shareId);
    return found ? structuredClone(found) : null;
  }

  listSharePayloads(): readonly FixedVersionSharePayload[] {
    return [...this.shares.values()].map((s) => structuredClone(s));
  }

  async submitFeedback(rawFeedback: PlaytestShareFeedbackInput): Promise<StoredPlaytestShareFeedback> {
    const parsed = PlaytestShareFeedbackSchema.parse(rawFeedback);
    return this.serialize(() => this.submitParsedFeedback(parsed));
  }

  /**
   * Server-authenticated LAN feedback intake: binds a verified live player report
   * (captured from `window.__PRESSMAKE__` and authenticated by a per-share HMAC token)
   * onto the host's trusted fixed-checkpoint `RuntimeSession` bookmark, never trusting
   * client-supplied snapshot bytes to alter host document/revision state.
   */
  async acceptAuthenticatedLanFeedback(params: {
    readonly shareId: string;
    readonly feedbackId: string;
    readonly sceneId: string;
    readonly entityId?: string;
    readonly category: PlaytestFeedbackCategory;
    readonly note: string;
    readonly deviceProfile: TargetDeviceProfileId;
    readonly telemetrySample?: DevicePerformanceTelemetryReport;
    readonly submittedBy?: string;
    readonly submittedAt?: string;
    readonly trustedSession: RuntimeSession;
    readonly baseBookmarkId: string;
    readonly clientLiveCapture?: {
      readonly tick?: number;
      readonly elapsedSec?: number;
      readonly milestone?: ReplayMilestoneKind;
    };
  }): Promise<StoredPlaytestShareFeedback> {
    return this.serialize(async () => {
      const share = this.shares.get(params.shareId);
      if (!share) {
        throw new Error(`Unknown shareId "${params.shareId}"; register fixed-version share payload first.`);
      }
      if (share.channel !== "lan_qr") {
        throw new Error(`Share "${params.shareId}" is not a LAN QR feedback share.`);
      }
      if (share.expiresAt && Date.parse(share.expiresAt) <= Date.now()) {
        throw new Error("Share checkpoint link has expired");
      }
      const sessionSnap = params.trustedSession.snapshot();
      if (
        sessionSnap.projectId !== share.projectId ||
        sessionSnap.documentRevision !== share.documentRevision ||
        sessionSnap.activeRuntimeRevision !== share.documentRevision
      ) {
        throw new Error("Trusted runtime session does not match the active LAN share project and revision");
      }
      if (!params.trustedSession.hasScene(params.sceneId, params.entityId)) {
        throw new Error(
          `Scene "${params.sceneId}"${params.entityId ? ` / entity "${params.entityId}"` : ""} is not declared in the shared checkpoint`,
        );
      }

      const rawBase = params.trustedSession.getBookmark(params.baseBookmarkId);
      const baseBookmark = ReplayBookmarkSchema.parse(rawBase);
      if (
        baseBookmark.sessionSnapshot?.projectId !== share.projectId ||
        baseBookmark.documentRevision !== share.documentRevision ||
        baseBookmark.sessionSnapshot.activeRuntimeRevision !== share.documentRevision
      ) {
        throw new Error("Trusted base bookmark does not match the fixed LAN share revision");
      }

      const liveTickNote =
        params.clientLiveCapture?.tick !== undefined
          ? ` (client live tick=${params.clientLiveCapture.tick})`
          : "";
      const trustedBookmark = ReplayBookmarkSchema.parse({
        ...structuredClone(baseBookmark),
        bookmarkId: `lan-bm-${params.feedbackId}`.slice(0, 128),
        milestone: params.clientLiveCapture?.milestone ?? baseBookmark.milestone,
        label: `LAN mobile feedback @ ${params.sceneId}${liveTickNote}`.slice(0, 160),
      });

      await this.insertImmutable(
        this.bookmarks,
        this.bookmarkKey(share.shareId, trustedBookmark.bookmarkId),
        {
          shareId: share.shareId,
          sceneId: params.sceneId,
          bookmark: trustedBookmark,
        },
      );

      const feedback = PlaytestShareFeedbackSchema.parse({
        schemaVersion: 1,
        feedbackId: params.feedbackId,
        shareId: share.shareId,
        shareCheckpointId: share.shareCheckpointId,
        artifactDigest: share.artifactDigest,
        sceneId: params.sceneId,
        ...(params.entityId ? { entityId: params.entityId } : {}),
        replayBookmark: trustedBookmark,
        deviceProfile: params.deviceProfile,
        category: params.category,
        note: params.note,
        ...(params.telemetrySample ? { telemetrySample: params.telemetrySample } : {}),
        ...(params.submittedBy ? { submittedBy: params.submittedBy } : {}),
        submittedAt: params.submittedAt ?? new Date().toISOString(),
      });

      return this.submitParsedFeedback(feedback);
    });
  }

  private validateFeedback(parsed: PlaytestShareFeedback): { share: FixedVersionSharePayload; trusted: TrustedShareBookmark } {
    const share = this.shares.get(parsed.shareId);
    if (!share) {
      throw new Error(`Unknown shareId "${parsed.shareId}"; register fixed-version share payload first.`);
    }
    if (share.shareCheckpointId !== parsed.shareCheckpointId) {
      throw new Error(
        `Feedback shareCheckpointId "${parsed.shareCheckpointId}" does not match registered share checkpoint "${share.shareCheckpointId}".`,
      );
    }
    if (share.artifactDigest.toLowerCase() !== parsed.artifactDigest.toLowerCase()) {
      throw new Error(
        `Feedback artifactDigest "${parsed.artifactDigest}" does not match registered share artifactDigest "${share.artifactDigest}".`,
      );
    }
    if (share.expiresAt && Date.parse(share.expiresAt) <= Date.now()) throw new Error("Share checkpoint link has expired");
    const trusted = this.bookmarks.get(this.bookmarkKey(share.shareId, parsed.replayBookmark.bookmarkId));
    if (!trusted || trusted.sceneId !== parsed.sceneId ||
        canonicalJson(trusted.bookmark) !== canonicalJson(parsed.replayBookmark) ||
        trusted.bookmark.sessionSnapshot?.projectId !== share.projectId || trusted.bookmark.documentRevision !== share.documentRevision) {
      throw new Error("Feedback bookmark and scene do not match the trusted fixed-share capture");
    }
    if (parsed.entityId && !Object.hasOwn(trusted.bookmark.entityProps, parsed.entityId)) {
      throw new Error("Feedback entity is not declared in the shared checkpoint");
    }
    return { share, trusted };
  }

  private async submitParsedFeedback(parsed: PlaytestShareFeedback): Promise<StoredPlaytestShareFeedback> {
    const { share } = this.validateFeedback(parsed);
    const existing = this.feedbacks.get(parsed.feedbackId);
    if (existing) {
      if (canonicalJson(existing.feedback) !== canonicalJson(parsed)) throw new Error(`Conflicting feedback ID "${parsed.feedbackId}"`);
      return structuredClone(existing);
    }

    const telemetryEvaluation = parsed.telemetrySample
      ? evaluateDevicePerformanceBudget(parsed.telemetrySample)
      : undefined;

    const record: StoredPlaytestShareFeedback = {
      feedback: parsed,
      shareChannel: share.channel,
      status: "open",
      ...(telemetryEvaluation ? { telemetryEvaluation } : {}),
    };
    await this.insertImmutable(this.feedbacks, parsed.feedbackId, record);
    return structuredClone(record);
  }

  getFeedback(feedbackId: string): StoredPlaytestShareFeedback | null {
    const found = this.feedbacks.get(feedbackId);
    return found ? structuredClone(found) : null;
  }

  listFeedback(filter?: {
    readonly shareCheckpointId?: string;
    readonly category?: PlaytestFeedbackCategory;
    readonly status?: FeedbackResolutionStatus;
    readonly deviceProfile?: TargetDeviceProfileId;
  }): readonly StoredPlaytestShareFeedback[] {
    return [...this.feedbacks.values()]
      .filter((item) => {
        if (filter?.shareCheckpointId && item.feedback.shareCheckpointId !== filter.shareCheckpointId) return false;
        if (filter?.category && item.feedback.category !== filter.category) return false;
        if (filter?.status && item.status !== filter.status) return false;
        if (filter?.deviceProfile && item.feedback.deviceProfile !== filter.deviceProfile) return false;
        return true;
      })
      .map((item) => structuredClone(item));
  }

  /**
   * Restore the fixed-share state in an isolated preview and return its edit context.
   */
  async importFeedbackToSession(
    feedbackId: string,
    session: RuntimeSession,
    expectedShareCheckpointId: string,
  ): Promise<ImportedFeedbackContext> {
    return this.serialize(async () => {
      const { context } = this.prepareFeedback(feedbackId, session, expectedShareCheckpointId);
      const record = this.feedbacks.get(feedbackId)!;
      if (record.status === "open") await this.updateFeedback(feedbackId, { ...record, status: "imported" });
      return context;
    });
  }

  private async updateFeedback(feedbackId: string, updated: StoredPlaytestShareFeedback): Promise<void> {
    const previous = this.feedbacks.get(feedbackId)!;
    this.feedbacks.set(feedbackId, structuredClone(updated));
    try {
      await this.persistIfConfigured();
    } catch (error) {
      this.feedbacks.set(feedbackId, previous);
      throw error;
    }
  }

  private prepareFeedback(feedbackId: string, session: RuntimeSession, expectedShareCheckpointId: string): {
    context: ImportedFeedbackContext;
    preview: RuntimeSession;
  } {
    const record = this.feedbacks.get(feedbackId);
    if (!record) {
      throw new Error(`Feedback "${feedbackId}" not found.`);
    }
    const { share: sharePayload, trusted } = this.validateFeedback(record.feedback);
    const currentSnapshot = session.snapshot();
    const checkpoint = trusted.bookmark.sessionSnapshot;
    if (sharePayload.shareCheckpointId !== expectedShareCheckpointId || !checkpoint ||
        canonicalJson(documentState(currentSnapshot)) !== canonicalJson(documentState(checkpoint))) {
      throw new Error("Feedback does not match the active project and fixed share checkpoint revision");
    }
    if (!session.hasScene(record.feedback.sceneId, record.feedback.entityId)) {
      throw new Error("Feedback scene or entity is not declared in the active checkpoint");
    }
    const preview = session.forkFromBookmark(trusted.bookmark as RuntimeReplayBookmark);
    const restoredSnap = preview.snapshot();
    const candidateEditableTargets = deriveEditableTargetHints(preview, record.feedback);

    return { preview, context: {
      feedback: structuredClone(record.feedback),
      sharePayload: structuredClone(sharePayload),
      restoredTick: restoredSnap.tick,
      restoredDocumentRevision: restoredSnap.documentRevision,
      focusedSceneId: record.feedback.sceneId,
      focusedEntityId: record.feedback.entityId ?? null,
      restoredBookmarkId: record.feedback.replayBookmark.bookmarkId,
      candidateEditableTargets,
      ...(record.telemetryEvaluation ? { telemetryEvaluation: structuredClone(record.telemetryEvaluation) } : {}),
    } };
  }

  /**
   * Executes the full "feedback -> context restore -> targeted EditCommand -> Scheduler reverification" loop.
   */
  async applyFeedbackEditRound(
    options: ApplyFeedbackEditRoundOptions,
  ): Promise<FeedbackEditRoundResult> {
    return this.serialize(() => this.applyFeedbackEditRoundLocked(options));
  }

  private async applyFeedbackEditRoundLocked(options: ApplyFeedbackEditRoundOptions): Promise<FeedbackEditRoundResult> {
    if (options.editCommands.length === 0) {
      throw new Error("applyFeedbackEditRound requires at least one targeted EditCommand.");
    }
    const { context: importedContext, preview } = this.prepareFeedback(options.feedbackId, options.session, options.expectedShareCheckpointId);
    const projectId = importedContext.sharePayload.projectId;
    const beforeDocumentRevision = preview.getDocumentRevision();
    const epoch = options.session.getProjectSessionEpoch();
    const creator = options.creatorSession;
    const creatorEpoch = creator?.getEpoch();
    if (options.verificationSuite.projectId !== projectId ||
        (options.projectSessionEpoch !== undefined && options.projectSessionEpoch !== epoch) ||
        (creator && (creator.getProjectId() !== projectId || creator.getDocumentRevision() !== beforeDocumentRevision || creator.getSnapshot().lastCheckpointId !== options.expectedShareCheckpointId))) {
      throw new Error("Feedback edit session or verification suite does not match the fixed share project and revision");
    }

    const dispatchedOutcomes: RuntimeEditDispatchOutcome[] = [];
    const impactScopes = new Set<EditImpactScope>();
    const appliedOperationIds: string[] = [];
    const runtimeCommands: RuntimeEditCommand[] = [];
    const creatorCommands: EditCommandInput[] = [];

    for (const rawCmd of options.editCommands) {
      const currentRev = preview.getDocumentRevision();
      const parsedCmd = EditCommandSchema.parse({
        ...rawCmd,
        projectSessionEpoch: rawCmd.projectSessionEpoch ?? epoch,
        expectedDocumentRevision: rawCmd.expectedDocumentRevision ?? currentRev,
      });
      const target = parsedCmd.target;
      const entityId = "entityId" in target ? target.entityId : undefined;
      const reportedEntity = importedContext.focusedEntityId;
      if (appliedOperationIds.includes(parsedCmd.operationId) || target.kind === "asset_slot" ||
          ("sceneId" in target && target.sceneId !== undefined && target.sceneId !== importedContext.focusedSceneId) ||
          (target.kind !== "param" && (!reportedEntity || (entityId ?? (target.kind === "camera" ? target.cameraId : undefined)) !== reportedEntity)) ||
          (target.kind === "param" && Object.keys(parsedCmd.patch).some((key) =>
            !importedContext.candidateEditableTargets.some((hint) => hint.kind === "param" && hint.key === key)))) {
        throw new Error(`Edit "${parsedCmd.operationId}" is outside the declared feedback targets`);
      }

      const runtimeTarget: RuntimeEditCommand["target"] = (() => {
        const t = parsedCmd.target;
        switch (t.kind) {
          case "param":
            return { kind: "param", ...(t.key !== undefined ? { key: t.key } : {}) };
          case "entity_prop":
            return { kind: "entity_prop", entityId: t.entityId, ...(t.sceneId !== undefined ? { sceneId: t.sceneId } : {}) };
          case "asset_slot":
            return { kind: "asset_slot", slotId: t.slotId, ...(t.entityId !== undefined ? { entityId: t.entityId } : {}) };
          case "camera":
            return {
              kind: "camera",
              ...(t.entityId !== undefined ? { entityId: t.entityId } : {}),
              ...(t.cameraId !== undefined ? { cameraId: t.cameraId } : {}),
            };
          case "material":
            return {
              kind: "material",
              entityId: t.entityId,
              ...(t.materialSlot !== undefined ? { materialSlot: t.materialSlot } : {}),
            };
          case "transform":
            return { kind: "transform", entityId: t.entityId };
        }
      })();

      const runtimeCmd: RuntimeEditCommand = {
        operationId: parsedCmd.operationId,
        projectSessionEpoch: parsedCmd.projectSessionEpoch,
        expectedDocumentRevision: parsedCmd.expectedDocumentRevision,
        target: runtimeTarget,
        patch: parsedCmd.patch,
        applyPolicy: parsedCmd.applyPolicy,
        ...(parsedCmd.coalesceKey ? { coalesceKey: parsedCmd.coalesceKey } : {}),
        source: parsedCmd.source,
        ...(parsedCmd.label ? { label: parsedCmd.label } : {}),
      };

      const outcome = preview.applyEditCommand(runtimeCmd);
      dispatchedOutcomes.push(outcome);
      if (outcome.result.status !== "accepted" || !outcome.ack.ok) {
        throw new Error(
          `Targeted feedback edit "${parsedCmd.operationId}" rejected: ${outcome.result.reason ?? outcome.ack.error ?? "unknown error"}`,
        );
      }

      if (creatorEpoch !== undefined) {
        creatorCommands.push({
          ...parsedCmd,
          projectSessionEpoch: creatorEpoch,
          applyPolicy: outcome.result.applyPolicy,
        });
      }

      runtimeCommands.push(runtimeCmd);
      impactScopes.add(outcome.result.impactScope);
      appliedOperationIds.push(parsedCmd.operationId);
    }

    const afterDocumentRevision = preview.getDocumentRevision();
    const affectedMilestones =
      options.affectedMilestones && options.affectedMilestones.length > 0
        ? options.affectedMilestones
        : defaultMilestonesForFeedback(importedContext.feedback);

    const feedbackBookmark = preview.captureBookmark(
      importedContext.feedback.replayBookmark.milestone,
      `post-fix-${importedContext.feedback.feedbackId}`,
    );
    const bookmarksByMilestone: Partial<Record<VerificationMilestoneKind, RuntimeReplayBookmark>> = {};
    for (const m of affectedMilestones) {
      bookmarksByMilestone[m] = feedbackBookmark;
    }

    const simDriver = createRuntimeSessionVerificationDriver({
      session: preview,
      bookmarksByMilestone,
      ...(options.extractMetrics ? { extractMetrics: options.extractMetrics } : {}),
    });

    const contentIdentity = computeIdentityFromSession(
      preview,
      options.codeHash,
      options.runtimePackVersion ?? "three-runtime@2.0.0-phase3",
    );

    const verification = await options.verificationScheduler.executePlan({
      suite: options.verificationSuite,
      contentIdentity,
      seed: importedContext.feedback.replayBookmark.seed,
      planInput: {
        impactScopes: [...impactScopes],
        moduleContracts: preview.snapshot().moduleContracts ?? [],
        affectedMilestones,
      },
      simulationDriver: simDriver,
      instantChecker: () => ({ ok: true, hardDefects: [] }),
      ...(options.browserDriver ? { browserDriver: options.browserDriver } : {}),
    });

    if (options.session.getProjectSessionEpoch() !== epoch || options.session.getDocumentRevision() !== beforeDocumentRevision) {
      throw new Error("Active project session changed during feedback verification");
    }
    if (creator) await creator.dispatchEditCommandsAtomically(creatorCommands);
    else options.session.applyEditCommandsAtomically(runtimeCommands);

    const status: FeedbackResolutionStatus = verification.passed && preview.getActiveRuntimeRevision() === afterDocumentRevision
      ? "resolved" : "needs_followup";
    const receipt: FeedbackResolutionReceipt = {
      resolvedAt: new Date().toISOString(),
      beforeDocumentRevision,
      afterDocumentRevision,
      appliedOperationIds,
      reverifiedMilestones: [...new Set(verification.allEvidence.flatMap((e) => e.milestoneResults.filter((m) => m.applicable).map((m) => m.milestone)))],
      verificationPassed: verification.passed,
      evidenceIds: verification.allEvidence.map((e) => e.evidenceId),
    };

    const existing = this.feedbacks.get(options.feedbackId)!;
    const updatedRecord: StoredPlaytestShareFeedback = {
      ...existing,
      status,
      resolution: receipt,
    };
    await this.updateFeedback(options.feedbackId, updatedRecord);

    return {
      feedbackId: options.feedbackId,
      importedContext,
      dispatchedOutcomes,
      verification,
      status,
      receipt,
      updatedRecord: structuredClone(updatedRecord),
    };
  }
}
