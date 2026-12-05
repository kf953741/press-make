import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderSVG } from "uqr";
import {
  EditCommandSchema,
  FixedVersionSharePayloadSchema,
  PlaytestShareFeedbackSchema,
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
): DeviceBudgetEvidenceInput {
  const evaluated = evaluateDevicePerformanceBudget(report);
  return {
    profileId: report.profileId,
    captureEnvironment: report.captureEnvironment.kind,
    isRealTargetDevice: report.captureEnvironment.kind === "real_target_device",
    targetHz: 60,
    rafCadence: {
      p95Ms: report.rafCadence.p95Ms,
      frameOver50msRatio: report.rafCadence.frameOver50msRatio,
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
    sustainedPlaytestMinutes: report.sustainedMemory.durationMinutes,
    memoryMonotonicLeakDetected: evaluated.monotonicHeapLeakDetected,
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
  readonly updatedAt: string;
}

const SHARE_FEEDBACK_SUBDIR = path.join(".pressmake", "share-feedback");
const STORE_FILENAME = "store.json";

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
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

function buildRestorableSnapshotFromBookmark(
  session: RuntimeSession,
  bookmark: PlaytestShareFeedback["replayBookmark"],
): RuntimeSessionSnapshot {
  if (bookmark.sessionSnapshot) {
    return structuredClone(bookmark.sessionSnapshot) as unknown as RuntimeSessionSnapshot;
  }
  const current = session.snapshot();
  const mergedEntityProps: Record<string, Record<string, any>> = structuredClone(current.entityProps);
  for (const [entId, props] of Object.entries(bookmark.entityProps)) {
    mergedEntityProps[entId] = { ...(mergedEntityProps[entId] ?? {}), ...props };
  }
  const mergedModules =
    Object.keys(bookmark.moduleSnapshots).length > 0
      ? structuredClone(bookmark.moduleSnapshots)
      : structuredClone(current.moduleSnapshots);

  return {
    ...current,
    tick: bookmark.tick,
    elapsedSec: bookmark.elapsedSec,
    seed: bookmark.seed,
    rngState: bookmark.rngState,
    documentRevision: bookmark.documentRevision,
    ...(bookmark.artRecipeId ? { artRecipeId: bookmark.artRecipeId } : {}),
    paramValues: { ...current.paramValues, ...bookmark.paramValues },
    entityProps: mergedEntityProps,
    moduleSnapshots: mergedModules as RuntimeSessionSnapshot["moduleSnapshots"],
  };
}

function computeIdentityFromSession(
  session: RuntimeSession,
  codeHash: string,
  runtimePackVersion: string,
): VerificationContentIdentity {
  const snap = session.snapshot();
  return {
    documentHash: sha256Hex(
      canonicalJson({
        documentRevision: snap.documentRevision,
        artRecipeId: snap.artRecipeId ?? null,
        paramValues: snap.paramValues,
        entityProps: snap.entityProps,
      }),
    ),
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

  constructor(options?: { readonly workspaceDir?: string }) {
    this.storePath = options?.workspaceDir
      ? path.join(options.workspaceDir, SHARE_FEEDBACK_SUBDIR, STORE_FILENAME)
      : null;
  }

  async loadFromDisk(): Promise<void> {
    if (!this.storePath) return;
    try {
      const raw = await readFile(this.storePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedShareFeedbackStore;
      if (parsed?.schemaVersion !== 1) return;
      this.shares.clear();
      this.feedbacks.clear();
      for (const s of parsed.shares ?? []) {
        const validShare = FixedVersionSharePayloadSchema.safeParse(s);
        if (validShare.success) this.shares.set(validShare.data.shareId, validShare.data);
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
    const payload: PersistedShareFeedbackStore = {
      schemaVersion: 1,
      shares: [...this.shares.values()],
      feedbacks: [...this.feedbacks.values()],
      updatedAt: new Date().toISOString(),
    };
    await atomicWriteJson(this.storePath, payload);
  }

  async registerSharePayload(payload: FixedVersionSharePayload): Promise<FixedVersionSharePayload> {
    const parsed = FixedVersionSharePayloadSchema.parse(payload);
    this.shares.set(parsed.shareId, structuredClone(parsed));
    await this.persistIfConfigured();
    return structuredClone(parsed);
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

    const telemetryEvaluation = parsed.telemetrySample
      ? evaluateDevicePerformanceBudget(parsed.telemetrySample)
      : undefined;

    const record: StoredPlaytestShareFeedback = {
      feedback: parsed,
      shareChannel: share.channel,
      status: "open",
      ...(telemetryEvaluation ? { telemetryEvaluation } : {}),
    };
    this.feedbacks.set(parsed.feedbackId, structuredClone(record));
    await this.persistIfConfigured();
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
   * Imports a player's stateful playtest feedback directly into the creator's RuntimeSession,
   * restoring the exact replayBookmark state and focusing the reported sceneId/entityId context.
   */
  async importFeedbackToSession(
    feedbackId: string,
    session: RuntimeSession,
  ): Promise<ImportedFeedbackContext> {
    const record = this.feedbacks.get(feedbackId);
    if (!record) {
      throw new Error(`Feedback "${feedbackId}" not found.`);
    }
    const sharePayload = this.shares.get(record.feedback.shareId);
    if (!sharePayload) {
      throw new Error(`Share payload "${record.feedback.shareId}" missing for feedback "${feedbackId}".`);
    }

    const restorableSnap = buildRestorableSnapshotFromBookmark(session, record.feedback.replayBookmark);
    session.restore(restorableSnap);

    const restoredSnap = session.snapshot();
    const candidateEditableTargets = deriveEditableTargetHints(session, record.feedback);

    if (record.status === "open") {
      this.feedbacks.set(feedbackId, {
        ...record,
        status: "imported",
      });
      await this.persistIfConfigured();
    }

    return {
      feedback: structuredClone(record.feedback),
      sharePayload: structuredClone(sharePayload),
      restoredTick: restoredSnap.tick,
      restoredDocumentRevision: restoredSnap.documentRevision,
      focusedSceneId: record.feedback.sceneId,
      focusedEntityId: record.feedback.entityId ?? null,
      restoredBookmarkId: record.feedback.replayBookmark.bookmarkId,
      candidateEditableTargets,
      ...(record.telemetryEvaluation ? { telemetryEvaluation: structuredClone(record.telemetryEvaluation) } : {}),
    };
  }

  /**
   * Executes the full "feedback -> context restore -> targeted EditCommand -> Scheduler reverification" loop.
   */
  async applyFeedbackEditRound(
    options: ApplyFeedbackEditRoundOptions,
  ): Promise<FeedbackEditRoundResult> {
    if (options.editCommands.length === 0) {
      throw new Error("applyFeedbackEditRound requires at least one targeted EditCommand.");
    }
    const importedContext = await this.importFeedbackToSession(options.feedbackId, options.session);
    const beforeDocumentRevision = options.session.getDocumentRevision();
    const epoch = options.projectSessionEpoch ?? 1;

    const dispatchedOutcomes: RuntimeEditDispatchOutcome[] = [];
    const impactScopes = new Set<EditImpactScope>();
    const appliedOperationIds: string[] = [];

    for (const rawCmd of options.editCommands) {
      const currentRev = options.session.getDocumentRevision();
      const parsedCmd = EditCommandSchema.parse({
        ...rawCmd,
        projectSessionEpoch: rawCmd.projectSessionEpoch ?? epoch,
        expectedDocumentRevision: rawCmd.expectedDocumentRevision ?? currentRev,
      });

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

      const outcome = options.session.applyEditCommand(runtimeCmd);
      dispatchedOutcomes.push(outcome);
      if (outcome.result.status !== "accepted" || !outcome.ack.ok) {
        throw new Error(
          `Targeted feedback edit "${parsedCmd.operationId}" rejected: ${outcome.result.reason ?? outcome.ack.error ?? "unknown error"}`,
        );
      }

      if (options.creatorSession) {
        const creatorRev = options.creatorSession.getDocumentRevision();
        const creatorRes = await options.creatorSession.dispatchEditCommand({
          ...parsedCmd,
          projectSessionEpoch: options.creatorSession.getEpoch(),
          expectedDocumentRevision: creatorRev,
        });
        if (creatorRes.result.status !== "accepted") {
          throw new Error(
            `CreatorSession rejected mirrored feedback edit "${parsedCmd.operationId}": ${creatorRes.result.reason ?? "rejected"}`,
          );
        }
      }

      impactScopes.add(outcome.result.impactScope);
      appliedOperationIds.push(parsedCmd.operationId);
    }

    const afterDocumentRevision = options.session.getDocumentRevision();
    const affectedMilestones =
      options.affectedMilestones && options.affectedMilestones.length > 0
        ? options.affectedMilestones
        : defaultMilestonesForFeedback(importedContext.feedback);

    const feedbackBookmark = options.session.createBookmark(
      importedContext.feedback.replayBookmark.milestone,
      `post-fix-${importedContext.feedback.feedbackId}`,
    );
    const bookmarksByMilestone: Partial<Record<VerificationMilestoneKind, RuntimeReplayBookmark>> = {};
    for (const m of affectedMilestones) {
      bookmarksByMilestone[m] = feedbackBookmark;
    }

    const simDriver = createRuntimeSessionVerificationDriver({
      session: options.session,
      bookmarksByMilestone,
      ...(options.extractMetrics ? { extractMetrics: options.extractMetrics } : {}),
    });

    const contentIdentity = computeIdentityFromSession(
      options.session,
      options.codeHash,
      options.runtimePackVersion ?? "three-runtime@2.0.0-phase3",
    );

    const verification = await options.verificationScheduler.executePlan({
      suite: options.verificationSuite,
      contentIdentity,
      seed: importedContext.feedback.replayBookmark.seed,
      planInput: {
        impactScopes: [...impactScopes],
        moduleContracts: options.session.snapshot().moduleContracts ?? [],
        affectedMilestones,
      },
      simulationDriver: simDriver,
      ...(options.browserDriver ? { browserDriver: options.browserDriver } : {}),
    });

    const status: FeedbackResolutionStatus = verification.passed ? "resolved" : "needs_followup";
    const receipt: FeedbackResolutionReceipt = {
      resolvedAt: new Date().toISOString(),
      beforeDocumentRevision,
      afterDocumentRevision,
      appliedOperationIds,
      reverifiedMilestones: [...affectedMilestones],
      verificationPassed: verification.passed,
      evidenceIds: verification.allEvidence.map((e) => e.evidenceId),
    };

    const existing = this.feedbacks.get(options.feedbackId)!;
    const updatedRecord: StoredPlaytestShareFeedback = {
      ...existing,
      status,
      resolution: receipt,
    };
    this.feedbacks.set(options.feedbackId, structuredClone(updatedRecord));
    await this.persistIfConfigured();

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
