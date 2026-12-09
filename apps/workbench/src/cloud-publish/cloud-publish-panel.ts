import {
  buildPortalProjectUrl,
  CLOUD_LIMITS,
  CLOUD_PHASE1_SUPPORTED_ENGINES,
  CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES,
  computeNextMonotonicRevisionNumber,
  DEFAULT_PORTAL_ORIGIN,
  formatProjectSlugCandidate,
  isAllowedCloudPlayUrl,
  isAllowedCloudProjectUrl,
  isValidProjectSlug,
  isValidReleaseId,
  validateReleaseMetadataInput,
  validateRemixAttributionRecord,
  validateUpdateReleaseRequest,
  type CloudAuthProvider,
  type CloudBeginBrowserLoginResult,
  type CloudCoverCaptureMode,
  type CloudDesktopAuthStatus,
  type CloudDesktopPublishResult,
  type CloudDesktopSaveCoverResult,
  type CloudLocalReleaseReceipt,
  type CloudMyReleasesResponse,
  type CloudOriginConfigInput,
  type CloudPublishedRelease,
  type CloudReleaseMetadataInput,
  type CloudReleaseStatus,
  type CloudRemixAttributionRecord,
  type CloudUploadProgressEvent,
  type CloudUploadStage,
  type CloudVisibility,
  type PressMakeCloudDesktopBridge,
} from "@pressmake/cloud-contract";
import type { I18nKey, I18nParams } from "../i18n.js";
import {
  canonicalizeCloudQrUrl,
  renderLocalCloudQrSvg,
  type ValidatedCloudQrPair,
} from "./local-qr-svg.js";

export type CloudPublishPanelMode = "pressmake-cloud" | "lan-qr" | "self-host";
export type CloudReleasesFilter = "project" | "all";
export type CloudShipCheckStatus = "passed" | "needs_check" | "running" | "failed";

export interface CloudShipCheckState {
  /** Exact `${projectSessionId}:${revision}` key this check receipt belongs to. */
  readonly revKey: string;
  readonly status: CloudShipCheckStatus;
  readonly message: string;
  readonly reasons?: readonly string[];
  /** Optional lowercase 64-hex sealed artifact digest bound to this verification receipt. */
  readonly artifactDigestHex?: string;
}

export interface CloudCoverCaptureMeta {
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly mimeType: string;
  readonly captureMode: CloudCoverCaptureMode;
}

export interface CloudPublishTargetInfo {
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly projectName: string;
  readonly revision: number;
  readonly casVersion?: number;
  readonly engineId: string;
  readonly servingProfile?: string;
  readonly artifactDigestHex?: string;
  readonly artifactDigestLabel?: string;
  readonly hasCover?: boolean;
  readonly coverDataUrl?: string | null;
  readonly abSide?: "A" | "B" | null;
  readonly needsFullShipCheck?: boolean;
  readonly remixAttribution?: CloudRemixAttributionRecord | null;
}

export type CloudStageGuardReason =
  | "no_project"
  | "project_switching"
  | "needs_repair"
  | "sync_pending"
  | "busy"
  | "ab_compare"
  | "historical_revision"
  | "unsealed_draft_preview"
  | "creator_session_degraded"
  | "dirty_draft"
  | "blank_project"
  | "preset_demo"
  | "ai_preview_pending"
  | "mount_mismatch"
  | "digest_mismatch"
  | "unsupported_engine";

export type CloudStageGuardActionId =
  | "save-and-publish"
  | "exit-ab"
  | "exit-draft-preview"
  | "reopen-sync"
  | "verify-v1"
  | "mount-latest"
  | "retry-check"
  | "open-export-fallback";

export interface CloudStageGuardBlocked {
  readonly kind: "blocked";
  readonly reason: CloudStageGuardReason;
  readonly tone: "warn" | "error" | "info";
  readonly title: string;
  readonly description: string;
  readonly revision: number | null;
  readonly nextRevision?: number | null;
  readonly action?: {
    readonly id: CloudStageGuardActionId;
    readonly label: string;
  };
}

export type CloudStageGuardEvaluation =
  | { readonly kind: "ready"; readonly target: CloudPublishTargetInfo }
  | CloudStageGuardBlocked;

export interface CloudPrepareBeforePublishResult {
  readonly ok: boolean;
  readonly target?: CloudPublishTargetInfo;
  readonly guard?: CloudStageGuardEvaluation;
  readonly reason?: string;
}

export interface CloudStageGuardActionResult {
  readonly ok: boolean;
  readonly target?: CloudPublishTargetInfo;
  readonly guard?: CloudStageGuardEvaluation;
  readonly errorMessage?: string;
  readonly continuePublish?: boolean;
}

export interface CloudQuickLinkHandoff {
  readonly source: "lan_qr_quick_link";
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly revision: number;
  readonly casVersion: number;
  readonly artifactDigestHex: string;
  readonly artifactDigestLabel: string;
}

export interface ManagedCloudReleaseItem {
  readonly releaseId: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly visibility: CloudVisibility;
  readonly status: CloudReleaseStatus;
  readonly playUrl: string;
  readonly sandboxOrigin: string;
  readonly coverUrl?: string;
  readonly revision?: number;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly publishedAt: string;
  readonly updatedAt: string;
  readonly projectKey?: string;
  readonly projectSlug?: string;
  readonly projectUrl?: string;
  readonly previousReleaseId?: string;
  readonly isLatestRelease?: boolean;
  readonly allowRemix?: boolean;
  readonly remixedFromReleaseId?: string;
  readonly remixedFromTitle?: string;
  readonly remixedFromAuthorHandle?: string;
  readonly qrSvg?: string;
  readonly source: "cloud" | "local" | "both";
}

export interface CloudPublishPanelOptions {
  readonly container: HTMLElement | null;
  readonly modeBar?: HTMLElement | null;
  readonly legacyHost?: HTMLElement | null;
  readonly legacyFooterElements?: readonly (HTMLElement | null | undefined)[];
  readonly bridge: Partial<PressMakeCloudDesktopBridge>;
  readonly getTarget: () => CloudPublishTargetInfo | null;
  readonly t: (key: I18nKey, params?: I18nParams) => string;
  readonly formatBytes?: (bytes: number) => string;
  readonly formatQrSvgDataUrl?: (svg: string) => string;
  readonly copyText?: (text: string, label: string) => Promise<void> | void;
  readonly openExternalUrl?: (url: string) => Promise<void> | void;
  readonly showToast?: (message: string, durationMs?: number) => void;
  readonly onOpenLanShare?: () => void;
  readonly onOpenExportFallback?: () => void;
  readonly onCaptureCover?: () => void;
  readonly onCaptureCleanCover?: (
    target: CloudPublishTargetInfo,
  ) => Promise<CloudDesktopSaveCoverResult | null>;
  readonly onRunFullShipCheck?: (target: CloudPublishTargetInfo) => Promise<void> | void;
  readonly getShipCheckState?: (target: CloudPublishTargetInfo) => CloudShipCheckState | null;
  readonly onEnsureShipCheckReadiness?: (
    target: CloudPublishTargetInfo,
  ) => Promise<CloudShipCheckState | null>;
  readonly getStageGuard?: () => CloudStageGuardEvaluation;
  readonly onPrepareBeforePublish?: (
    expectedTarget?: CloudPublishTargetInfo | null,
  ) => Promise<CloudPrepareBeforePublishResult>;
  readonly onStageGuardAction?: (
    actionId: CloudStageGuardActionId,
    guard: CloudStageGuardBlocked,
  ) => Promise<CloudStageGuardActionResult>;
  readonly isModalOpen?: () => boolean;
  readonly onPublished?: (result: CloudDesktopPublishResult, target: CloudPublishTargetInfo) => void;
  readonly onModeChange?: (mode: CloudPublishPanelMode) => void;
  readonly createPublishOpId?: () => string;
  readonly renderQrSvg?: (canonicalUrl: string) => string;
}

interface CloudPublishFormDraft {
  title: string;
  description: string;
  tags: string[];
  tagDraft: string;
  visibility: CloudVisibility;
  visibilityTouchedByUser: boolean;
  allowRemix: boolean;
  projectSlug: string;
  includeCover: boolean;
  coverDataUrl: string | null;
  coverMeta: CloudCoverCaptureMeta | null;
}

interface ExistingStableProjectContext {
  readonly slug: string;
  readonly projectUrl: string;
  readonly latestRevisionNumber: number;
  readonly nextRevisionNumber: number;
}

interface PendingPublishAttempt {
  readonly fingerprint: string;
  readonly publishOpId: string;
  readonly metadata: CloudReleaseMetadataInput;
  commitStarted: boolean;
}

interface ResolvedRemixAttributionSummary {
  readonly remixedFromReleaseId: string;
  readonly remixedFromTitle: string;
  readonly remixedFromAuthorHandle: string;
}

interface PendingBrowserLogin {
  readonly provider: CloudAuthProvider;
  readonly result: CloudBeginBrowserLoginResult;
}

interface EngineSupportCheck {
  readonly supported: boolean;
  readonly reason?: "godot" | "engine" | "profile";
}

function defaultCreatePublishOpId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return "pmpub-" + cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `pmpub-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function defaultFormatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function defaultFormatQrSvgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function isSafeExternalHttpUrl(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost");
    }
    return false;
  } catch {
    return false;
  }
}

function isSafeCoverPreviewSrc(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^data:image\/(?:png|jpeg|webp);base64,/i.test(trimmed)) return true;
  return isSafeExternalHttpUrl(trimmed);
}

export function isCloudEngineSupported(
  target: Pick<CloudPublishTargetInfo, "engineId" | "servingProfile"> | null | undefined,
): EngineSupportCheck {
  if (!target) return { supported: false, reason: "engine" };
  if (target.engineId === "godot-4") {
    return { supported: false, reason: "godot" };
  }
  if (!(CLOUD_PHASE1_SUPPORTED_ENGINES as readonly string[]).includes(target.engineId)) {
    return { supported: false, reason: "engine" };
  }
  if (
    target.servingProfile &&
    !(CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES as readonly string[]).includes(target.servingProfile)
  ) {
    return { supported: false, reason: "profile" };
  }
  return { supported: true };
}

export function formatCloudUploadPercent(event: CloudUploadProgressEvent | null): number {
  if (!event) return 0;
  if (event.stage === "done") return 100;
  if (event.totalBytes > 0) {
    const ratio = Math.max(0, Math.min(1, event.uploadedBytes / event.totalBytes));
    return Math.min(99, Math.max(1, Math.round(ratio * 100)));
  }
  if (event.totalFiles > 0) {
    const ratio = Math.max(0, Math.min(1, event.completedFiles / event.totalFiles));
    return Math.min(99, Math.max(1, Math.round(ratio * 100)));
  }
  switch (event.stage) {
    case "preflight":
      return 6;
    case "scanning_secrets":
      return 14;
    case "creating_session":
      return 22;
    case "uploading_cover":
      return 32;
    case "uploading_files":
      return 42;
    case "committing":
      return 92;
    case "verifying":
      return 96;
    case "canceled":
    case "error":
    default:
      return 0;
  }
}

function getStageStepIndex(stage: CloudUploadStage): number {
  switch (stage) {
    case "preflight":
    case "scanning_secrets":
      return 0;
    case "creating_session":
      return 1;
    case "uploading_cover":
      return 2;
    case "uploading_files":
      return 3;
    case "committing":
    case "verifying":
    case "done":
      return 4;
    default:
      return -1;
  }
}

function isAbortOrCancelError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "object" && "name" in err && (err as { name?: string }).name === "AbortError") {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:cancel(?:ed|led)?|aborted)\b/i.test(msg);
}

function errorToMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string") return err;
  return String(err);
}

function parseTimestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatShortDate(iso: string): string {
  const ms = parseTimestampMs(iso);
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function makeDraftKey(target: Pick<CloudPublishTargetInfo, "projectSessionId" | "revision"> | null): string | null {
  if (!target) return null;
  return `${target.projectSessionId}:${target.revision}`;
}

function getPortalOriginConfig(rawOrigin: string | null | undefined): CloudOriginConfigInput {
  const portalOrigin = (rawOrigin && rawOrigin.trim()) || DEFAULT_PORTAL_ORIGIN;
  let allowLocalhostHttp = false;
  try {
    const host = new URL(portalOrigin).hostname.toLowerCase();
    allowLocalhostHttp = host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost");
  } catch {
    allowLocalhostHttp = false;
  }
  return { portalOrigin, allowLocalhostHttp };
}

function formatUrlHostAndPath(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

function isRevisionConflictError(err: unknown): boolean {
  const msg = errorToMessage(err);
  return /\bREVISION_CONFLICT\b|409.*(?:revision|latest|already has a published release)|expectedLatestReleaseId|expectedProjectAbsent/i.test(
    msg,
  );
}

function isTerminalPublishError(err: unknown): boolean {
  const msg = errorToMessage(err);
  return /\[(INVALID_REQUEST|UNAUTHORIZED|FORBIDDEN|SECRET_CONTENT_BLOCKED|MANIFEST_INVALID|PROJECT_SLUG_CONFLICT|PROJECT_SLUG_INVALID|CONFLICT|STAGING_EXPIRED|RELEASE_IMMUTABLE|REVISION_CONFLICT|ARTIFACT_DIGEST_MISMATCH)\]/i.test(
    msg,
  );
}

function hashStableString(input: string): string {
  // Deterministic 64-bit FNV-1a (two independent 32-bit lanes) for client-side metadata fingerprinting.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + (i & 0xff)), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function buildPublishOperationFingerprint(params: {
  readonly projectKey: string;
  readonly revision: number;
  readonly artifactDigestHex?: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly visibility: CloudVisibility;
  readonly projectSlug?: string;
  readonly allowRemix?: boolean;
  readonly remixedFromReleaseId?: string;
  readonly includeCover: boolean;
  readonly coverDataUrl: string | null;
}): string {
  const coverSig = params.includeCover && params.coverDataUrl
    ? `${params.coverDataUrl.length}:${hashStableString(params.coverDataUrl)}`
    : params.includeCover
      ? "workspace-cover"
      : "none";
  const metadataHash = hashStableString(
    JSON.stringify({
      title: params.title,
      description: params.description,
      tags: params.tags,
      visibility: params.visibility,
      projectSlug: params.projectSlug ?? null,
      allowRemix: Boolean(params.allowRemix),
      remixedFromReleaseId: params.remixedFromReleaseId ?? null,
      coverSig,
    }),
  );
  return `${params.projectKey}:${params.revision}:${params.artifactDigestHex?.trim().toLowerCase() ?? "rev"}:${metadataHash}`;
}

function mergeManagedReleases(
  cloudItems: readonly CloudPublishedRelease[],
  localReceipts: readonly CloudLocalReleaseReceipt[],
  filter: CloudReleasesFilter,
  projectId: string | undefined,
): ManagedCloudReleaseItem[] {
  const map = new Map<string, ManagedCloudReleaseItem>();

  for (const receipt of localReceipts) {
    map.set(receipt.releaseId, {
      releaseId: receipt.releaseId,
      title: receipt.title,
      description: receipt.description,
      tags: [...receipt.tags],
      visibility: receipt.visibility,
      status: receipt.status,
      playUrl: receipt.playUrl,
      sandboxOrigin: receipt.sandboxOrigin,
      ...(receipt.coverUrl ? { coverUrl: receipt.coverUrl } : {}),
      revision: receipt.revision,
      fileCount: receipt.fileCount,
      totalBytes: receipt.totalBytes,
      publishedAt: receipt.publishedAt,
      updatedAt: receipt.updatedAt,
      ...(projectId ? { projectKey: projectId } : {}),
      ...(receipt.projectSlug ? { projectSlug: receipt.projectSlug } : {}),
      ...(receipt.projectUrl ? { projectUrl: receipt.projectUrl } : {}),
      ...(receipt.previousReleaseId ? { previousReleaseId: receipt.previousReleaseId } : {}),
      ...(receipt.allowRemix !== undefined ? { allowRemix: receipt.allowRemix } : {}),
      ...(receipt.remixedFromReleaseId ? { remixedFromReleaseId: receipt.remixedFromReleaseId } : {}),
      ...(receipt.remixedFromTitle ? { remixedFromTitle: receipt.remixedFromTitle } : {}),
      ...(receipt.remixedFromAuthorHandle
        ? { remixedFromAuthorHandle: receipt.remixedFromAuthorHandle }
        : {}),
      ...(receipt.qrSvg ? { qrSvg: receipt.qrSvg } : {}),
      source: "local",
    });
  }

  for (const rel of cloudItems) {
    const existing = map.get(rel.releaseId);
    if (filter === "project" && projectId && rel.projectKey && rel.projectKey !== projectId && !existing) {
      continue;
    }
    const revision = rel.revisionNumber ?? existing?.revision;
    const coverUrl = rel.coverUrl ?? existing?.coverUrl;
    const projectKey = rel.projectKey ?? existing?.projectKey;
    const projectSlug = rel.projectSlug ?? existing?.projectSlug;
    const projectUrl = rel.projectUrl ?? existing?.projectUrl;
    const previousReleaseId = rel.previousReleaseId ?? existing?.previousReleaseId;
    const isLatestRelease = rel.isLatestRelease ?? existing?.isLatestRelease;
    const allowRemix = rel.allowRemix !== undefined ? rel.allowRemix : existing?.allowRemix;
    const remixedFromReleaseId = rel.remixedFromReleaseId ?? existing?.remixedFromReleaseId;
    const remixedFromTitle = rel.remixedFromTitle ?? existing?.remixedFromTitle;
    const remixedFromAuthorHandle = rel.remixedFromAuthorHandle ?? existing?.remixedFromAuthorHandle;
    const qrSvg = existing?.qrSvg;
    map.set(rel.releaseId, {
      releaseId: rel.releaseId,
      title: rel.title,
      description: rel.description,
      tags: [...rel.tags],
      visibility: rel.visibility,
      status: rel.status,
      playUrl: rel.playUrl,
      sandboxOrigin: rel.sandboxOrigin,
      ...(coverUrl ? { coverUrl } : {}),
      ...(revision !== undefined ? { revision } : {}),
      fileCount: rel.fileCount,
      totalBytes: rel.totalBytes,
      publishedAt: rel.publishedAt,
      updatedAt: rel.updatedAt,
      ...(projectKey ? { projectKey } : {}),
      ...(projectSlug ? { projectSlug } : {}),
      ...(projectUrl ? { projectUrl } : {}),
      ...(previousReleaseId ? { previousReleaseId } : {}),
      ...(isLatestRelease !== undefined ? { isLatestRelease } : {}),
      ...(allowRemix !== undefined ? { allowRemix } : {}),
      ...(remixedFromReleaseId ? { remixedFromReleaseId } : {}),
      ...(remixedFromTitle ? { remixedFromTitle } : {}),
      ...(remixedFromAuthorHandle ? { remixedFromAuthorHandle } : {}),
      ...(qrSvg ? { qrSvg } : {}),
      source: existing ? "both" : "cloud",
    });
  }

  return [...map.values()].sort((a, b) => {
    const diff = parseTimestampMs(b.publishedAt) - parseTimestampMs(a.publishedAt);
    if (diff !== 0) return diff;
    return b.releaseId.localeCompare(a.releaseId);
  });
}

export class CloudPublishPanel {
  private mode: CloudPublishPanelMode = "pressmake-cloud";
  private generation = 0;
  private quickFlowSeq = 0;
  private authReqSeq = 0;
  private releasesReqSeq = 0;

  // Auth state (account-scoped)
  private authLoading = false;
  private authBusy = false;
  private authError = "";
  private authStatus: CloudDesktopAuthStatus | null = null;
  private pendingLogin: PendingBrowserLogin | null = null;
  private manualCodeOpen = false;
  private manualCodeDraft = "";

  // Form state (per `${projectSessionId}:${revision}` draft map)
  private readonly draftsByKey = new Map<string, CloudPublishFormDraft>();
  private activeDraftKey: string | null = null;
  private syncedProjectId: string | null = null;
  private title = "";
  private description = "";
  private tags: string[] = [];
  private tagDraft = "";
  private tagError = "";
  private visibility: CloudVisibility = "unlisted";
  private visibilityTouchedByUser = false;
  private allowRemix = false;
  private projectSlug = "";
  private includeCover = true;
  private coverDataUrl: string | null = null;
  private coverMeta: CloudCoverCaptureMeta | null = null;
  private capturingCover = false;
  private coverCaptureError = "";
  private shipCheckBusyLocal = false;
  private verifyThenPublishInFlight = false;
  private stageGuardActionBusy = false;
  private stageGuardActionError = "";
  private quickFlowBusy = false;
  private quickFlowBanner: {
    readonly tone: "info" | "warn";
    readonly kind: "unlisted" | "confirm-public" | "confirm-existing" | "target-changed";
    readonly message: string;
  } | null = null;
  private formError = "";

  // Publish & streaming progress state (project-scoped)
  private publishBusy = false;
  private activePublishOpId: string | null = null;
  private pendingPublishAttempt: PendingPublishAttempt | null = null;
  private canceling = false;
  private progressEvent: CloudUploadProgressEvent | null = null;
  private publishError = "";
  private lastPublishResult: CloudDesktopPublishResult | null = null;
  private lastPublishReused = false;
  private lastPublishTargetDigestHex: string | null = null;

  // Validated QR cache strictly keyed by canonical share URL (NEVER cross-pollinated)
  private readonly validatedQrByUrl = new Map<string, string>();
  private readonly failedQrUrls = new Set<string>();

  // Releases manager state (project-scoped)
  private releasesFilter: CloudReleasesFilter = "project";
  private releasesLoading = false;
  private releasesError = "";
  private cloudReleases: CloudPublishedRelease[] = [];
  private projectPointer: { projectSessionId: string; release: CloudPublishedRelease | null } | null = null;
  private localReceipts: CloudLocalReleaseReceipt[] = [];
  private mutatingReleaseId: string | null = null;
  private editingReleaseId: string | null = null;
  private editTitleDraft = "";
  private editDescDraft = "";
  private editError = "";
  private confirmingUnpublishId: string | null = null;

  private unsubscribeProgress: (() => void) | null = null;

  constructor(private readonly opts: CloudPublishPanelOptions) {
    if (typeof opts.bridge.onCloudPublishProgress === "function") {
      this.unsubscribeProgress = opts.bridge.onCloudPublishProgress((event) => {
        this.handleProgressEvent(event);
      });
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("focus", this.handleWindowFocusForAuth);
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", this.handleVisibilityChangeForAuth);
    }
    this.syncDraftWithTarget();
    this.render();
  }

  private readonly handleWindowFocusForAuth = (): void => {
    if (this.mode !== "pressmake-cloud") return;
    if (!this.isModalVisible()) return;
    if (this.authStatus?.signedIn || this.authLoading || this.authBusy || this.publishBusy) return;
    void this.refreshAuthOnBrowserReturn();
  };

  private readonly handleVisibilityChangeForAuth = (): void => {
    if (
      typeof document !== "undefined" &&
      "visibilityState" in document &&
      document.visibilityState !== "visible"
    ) {
      return;
    }
    this.handleWindowFocusForAuth();
  };

  private async refreshAuthOnBrowserReturn(): Promise<void> {
    const gen = this.generation;
    const wasSignedIn = Boolean(this.authStatus?.signedIn);
    const status = await this.refreshAuthStatus();
    if (gen !== this.generation || !this.isModalVisible()) return;
    if (status?.signedIn && !wasSignedIn) {
      this.opts.showToast?.(this.opts.t("pmCloud.auth.signedInToast"), 2800);
      await this.refreshReleases();
    }
    // Never auto-upload on login return — user keeps form state and clicks Publish explicitly.
  }

  private isModalVisible(): boolean {
    if (typeof this.opts.isModalOpen === "function") {
      return this.opts.isModalOpen();
    }
    return true;
  }

  getMode(): CloudPublishPanelMode {
    return this.mode;
  }

  getAuthStatus(): CloudDesktopAuthStatus | null {
    return this.authStatus;
  }

  getLastPublishResult(): CloudDesktopPublishResult | null {
    return this.lastPublishResult;
  }

  isPublishBusy(): boolean {
    return this.publishBusy;
  }

  getManagedReleases(): ManagedCloudReleaseItem[] {
    return mergeManagedReleases(
      this.cloudReleases,
      this.localReceipts,
      this.releasesFilter,
      this.opts.getTarget()?.projectId,
    );
  }

  setMode(nextMode: CloudPublishPanelMode): void {
    if (this.mode === nextMode) {
      this.syncHostVisibility();
      return;
    }
    if (nextMode !== "pressmake-cloud") {
      this.quickFlowSeq += 1;
      this.quickFlowBusy = false;
    }
    this.mode = nextMode;
    this.opts.onModeChange?.(nextMode);
    this.render();
  }

  syncTargetAndRefresh(options?: {
    readonly defaultMode?: CloudPublishPanelMode;
    readonly quickPublicLinkFromLan?: boolean;
    readonly expectedHandoff?: CloudQuickLinkHandoff;
  }): void {
    if (options?.defaultMode && !this.publishBusy) {
      this.mode = options.defaultMode;
      this.opts.onModeChange?.(this.mode);
    }
    this.stageGuardActionError = "";
    if (!options?.quickPublicLinkFromLan) {
      this.quickFlowBanner = null;
      this.lastPublishReused = false;
    }
    this.syncDraftWithTarget();
    this.render();
    if (!this.publishBusy && (this.mode === "pressmake-cloud" || options?.defaultMode === "pressmake-cloud")) {
      if (options?.quickPublicLinkFromLan) {
        void this.runLanQuickPublicLinkFlow(options.expectedHandoff);
      } else {
        void this.refreshAll();
      }
    }
  }

  /** Cancels any unsubmitted pre-commit intent when the Cloud Publish modal closes. */
  notifyModalClosed(): void {
    this.quickFlowSeq += 1;
    this.quickFlowBusy = false;
    this.verifyThenPublishInFlight = false;
    this.stageGuardActionBusy = false;
  }

  /** Syncs stage guard / target state in place while modal stays open without losing draft fields. */
  notifyWorkspaceChanged(): void {
    if (!this.isModalVisible()) return;
    this.syncDraftWithTarget();
    this.render();
  }

  /** Re-renders ship-check readiness & target state in place without losing any form draft. */
  notifyShipCheckChanged(): void {
    this.syncDraftWithTarget();
    this.render();
  }

  async refreshAll(): Promise<void> {
    const gen = this.generation;
    await this.refreshAuthStatus();
    if (gen !== this.generation) return;
    await this.refreshReleases();
  }

  resetForProjectSwitch(): void {
    this.persistActiveDraft();
    this.generation += 1;
    this.quickFlowSeq += 1;
    this.authReqSeq += 1;
    this.releasesReqSeq += 1;

    const inFlightOp = this.activePublishOpId;
    if (inFlightOp && typeof this.opts.bridge.cloudCancelPublish === "function") {
      void this.opts.bridge.cloudCancelPublish({ publishOpId: inFlightOp }).catch(() => {});
    }

    this.activeDraftKey = null;
    this.syncedProjectId = null;
    this.title = "";
    this.description = "";
    this.tags = [];
    this.tagDraft = "";
    this.tagError = "";
    this.visibility = "unlisted";
    this.visibilityTouchedByUser = false;
    this.allowRemix = false;
    this.projectSlug = "";
    this.includeCover = true;
    this.coverDataUrl = null;
    this.coverMeta = null;
    this.capturingCover = false;
    this.coverCaptureError = "";
    this.shipCheckBusyLocal = false;
    this.verifyThenPublishInFlight = false;
    this.stageGuardActionBusy = false;
    this.stageGuardActionError = "";
    this.quickFlowBusy = false;
    this.quickFlowBanner = null;
    this.formError = "";

    this.publishBusy = false;
    this.activePublishOpId = null;
    this.pendingPublishAttempt = null;
    this.canceling = false;
    this.progressEvent = null;
    this.publishError = "";
    this.lastPublishResult = null;
    this.lastPublishReused = false;
    this.lastPublishTargetDigestHex = null;
    this.validatedQrByUrl.clear();
    this.failedQrUrls.clear();

    this.releasesFilter = "project";
    this.releasesLoading = false;
    this.releasesError = "";
    this.cloudReleases = [];
    this.projectPointer = null;
    this.localReceipts = [];
    this.mutatingReleaseId = null;
    this.editingReleaseId = null;
    this.editTitleDraft = "";
    this.editDescDraft = "";
    this.editError = "";
    this.confirmingUnpublishId = null;

    this.syncDraftWithTarget();
    this.render();
  }

  dispose(): void {
    this.generation += 1;
    this.quickFlowSeq += 1;
    this.unsubscribeProgress?.();
    this.unsubscribeProgress = null;
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("focus", this.handleWindowFocusForAuth);
    }
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", this.handleVisibilityChangeForAuth);
    }
  }

  private hasCloudBridge(): boolean {
    return (
      typeof this.opts.bridge.cloudGetAuthStatus === "function" ||
      typeof this.opts.bridge.cloudPublishRevision === "function"
    );
  }

  private isCurrent(gen: number, expectedSessionId?: string): boolean {
    if (gen !== this.generation) return false;
    if (expectedSessionId !== undefined) {
      return this.opts.getTarget()?.projectSessionId === expectedSessionId;
    }
    return true;
  }

  private resolveStageGuard(): CloudStageGuardEvaluation {
    if (typeof this.opts.getStageGuard === "function") {
      const evaluated = this.opts.getStageGuard();
      if (evaluated.kind === "ready") {
        const support = isCloudEngineSupported(evaluated.target);
        if (!support.supported) {
          const msg =
            support.reason === "godot"
              ? this.opts.t("pmCloud.preflight.godotUnsupported")
              : this.opts.t("pmCloud.preflight.engineUnsupported", { engine: evaluated.target.engineId });
          return {
            kind: "blocked",
            reason: "unsupported_engine",
            tone: "warn",
            title: msg,
            description: msg,
            revision: evaluated.target.revision,
            action: {
              id: "open-export-fallback",
              label: this.opts.t("pmCloud.preflight.openExportFallback"),
            },
          };
        }
      }
      return evaluated;
    }
    const target = this.opts.getTarget();
    if (!target || !target.revision) {
      return {
        kind: "blocked",
        reason: "no_project",
        tone: "warn",
        title: this.opts.t("pmCloud.preflight.noRevision"),
        description: this.opts.t("pmCloud.preflight.noRevision"),
        revision: null,
      };
    }
    const support = isCloudEngineSupported(target);
    if (!support.supported) {
      const msg =
        support.reason === "godot"
          ? this.opts.t("pmCloud.preflight.godotUnsupported")
          : this.opts.t("pmCloud.preflight.engineUnsupported", { engine: target.engineId });
      return {
        kind: "blocked",
        reason: "unsupported_engine",
        tone: "warn",
        title: msg,
        description: msg,
        revision: target.revision,
        action: {
          id: "open-export-fallback",
          label: this.opts.t("pmCloud.preflight.openExportFallback"),
        },
      };
    }
    return { kind: "ready", target };
  }

  private getReadyTarget(): CloudPublishTargetInfo | null {
    const guard = this.resolveStageGuard();
    return guard.kind === "ready" ? guard.target : null;
  }

  private persistActiveDraft(): void {
    if (!this.activeDraftKey) return;
    this.draftsByKey.set(this.activeDraftKey, {
      title: this.title,
      description: this.description,
      tags: [...this.tags],
      tagDraft: this.tagDraft,
      visibility: this.visibility,
      visibilityTouchedByUser: this.visibilityTouchedByUser,
      allowRemix: this.allowRemix,
      projectSlug: this.projectSlug,
      includeCover: this.includeCover,
      coverDataUrl: this.coverDataUrl,
      coverMeta: this.coverMeta ? { ...this.coverMeta } : null,
    });
  }

  private syncDraftWithTarget(): void {
    const target = this.getReadyTarget() ?? this.opts.getTarget();
    const nextKey = makeDraftKey(target);
    if (!target || !nextKey) {
      this.persistActiveDraft();
      this.activeDraftKey = null;
      this.syncedProjectId = null;
      return;
    }

    if (this.activeDraftKey === nextKey) {
      if (!this.coverDataUrl && isSafeCoverPreviewSrc(target.coverDataUrl)) {
        this.coverDataUrl = target.coverDataUrl!;
        this.persistActiveDraft();
      }
      return;
    }

    this.persistActiveDraft();
    this.activeDraftKey = nextKey;
    this.syncedProjectId = target.projectId;

    const existingDraft = this.draftsByKey.get(nextKey);
    if (existingDraft) {
      this.title = existingDraft.title;
      this.description = existingDraft.description;
      this.tags = [...existingDraft.tags];
      this.tagDraft = existingDraft.tagDraft;
      this.visibility = existingDraft.visibility;
      this.visibilityTouchedByUser = existingDraft.visibilityTouchedByUser;
      this.allowRemix = existingDraft.allowRemix;
      this.projectSlug = existingDraft.projectSlug;
      this.includeCover = existingDraft.includeCover;
      this.coverDataUrl =
        existingDraft.coverDataUrl ??
        (isSafeCoverPreviewSrc(target.coverDataUrl) ? target.coverDataUrl! : null);
      this.coverMeta = existingDraft.coverMeta ? { ...existingDraft.coverMeta } : null;
    } else {
      this.title = target.projectName.slice(0, CLOUD_LIMITS.maxTitleLength);
      this.description = "";
      this.tags = [];
      this.tagDraft = "";
      this.visibility = "unlisted";
      this.visibilityTouchedByUser = false;
      this.allowRemix = false;
      this.projectSlug = "";
      this.includeCover = target.hasCover !== false;
      this.coverDataUrl = isSafeCoverPreviewSrc(target.coverDataUrl) ? target.coverDataUrl! : null;
      this.coverMeta = null;
      this.persistActiveDraft();
    }

    this.formError = "";
    this.publishError = "";
    this.tagError = "";
    this.coverCaptureError = "";
  }

  private syncVisibilityFromPointerIfUntouched(pointer: CloudPublishedRelease | null | undefined): void {
    if (!pointer || this.visibilityTouchedByUser) return;
    if (pointer.visibility === "public" && this.visibility !== "public") {
      this.visibility = "public";
      this.persistActiveDraft();
    }
  }

  private resolveEffectiveShipCheck(target: CloudPublishTargetInfo | null): {
    readonly required: boolean;
    readonly state: CloudShipCheckState | null;
    readonly canPublish: boolean;
  } {
    if (!target || !target.revision) {
      return { required: false, state: null, canPublish: false };
    }
    const expectedKey = makeDraftKey(target)!;
    const provider = this.opts.getShipCheckState;
    const receipt = provider?.(target);
    const digestMatches =
      !receipt?.artifactDigestHex ||
      !target.artifactDigestHex ||
      receipt.artifactDigestHex.trim().toLowerCase() === target.artifactDigestHex.trim().toLowerCase();
    if (!this.shipCheckBusyLocal && receipt?.revKey === expectedKey && digestMatches) {
      return { required: true, state: receipt, canPublish: receipt.status === "passed" };
    }
    if (provider || target.needsFullShipCheck || this.shipCheckBusyLocal) {
      return {
        required: true,
        state: {
          revKey: expectedKey,
          status: this.shipCheckBusyLocal ? "running" : "needs_check",
          message: this.opts.t(
            this.shipCheckBusyLocal ? "pmCloud.shipCheck.running" : "pmCloud.shipCheck.needsCheck",
          ),
        },
        canPublish: false,
      };
    }
    return { required: false, state: null, canPublish: true };
  }

  private resolveValidatedQrPairForUrl(rawUrl: string): ValidatedCloudQrPair | null {
    let canonicalUrl: string;
    try {
      canonicalUrl = canonicalizeCloudQrUrl(rawUrl);
    } catch {
      return null;
    }

    if (this.failedQrUrls.has(canonicalUrl)) return null;
    const cached = this.validatedQrByUrl.get(canonicalUrl);
    if (cached) return { canonicalUrl, qrSvg: cached };

    try {
      const qrSvg = (this.opts.renderQrSvg ?? renderLocalCloudQrSvg)(canonicalUrl);
      if (!qrSvg.startsWith("<svg")) throw new Error("Invalid QR SVG");
      this.validatedQrByUrl.set(canonicalUrl, qrSvg);
      return { canonicalUrl, qrSvg };
    } catch {
      this.failedQrUrls.add(canonicalUrl);
      return null;
    }
  }

  private retryQrForUrl(canonicalUrl: string): void {
    try {
      const normalized = new URL(canonicalUrl.trim()).toString();
      this.failedQrUrls.delete(normalized);
      this.validatedQrByUrl.delete(normalized);
    } catch {
      this.failedQrUrls.delete(canonicalUrl);
      this.validatedQrByUrl.delete(canonicalUrl);
    }
    this.render();
  }

  private readProjectPointer(
    target: CloudPublishTargetInfo,
    response: CloudMyReleasesResponse,
  ): CloudPublishedRelease | null | undefined {
    const belongsToProject = (release: CloudPublishedRelease) =>
      release.projectKey === target.projectId && release.author.id === this.authStatus?.user?.id;
    const pointer = response.projectLatestRelease;
    if (pointer !== undefined) {
      return pointer === null || belongsToProject(pointer) ? pointer : undefined;
    }
    // Older servers still expose the latest marker on each release in the filtered list.
    const items = response.items.filter(belongsToProject);
    const latest = items.find((release) => release.isLatestRelease === true);
    if (latest) return latest;
    if (response.nextCursor === null &&
        items.length === 1 && items[0]?.isLatestRelease !== false) return items[0];
    return response.items.length === 0 && response.nextCursor === null ? null : undefined;
  }

  private getProjectPointer(target: CloudPublishTargetInfo): CloudPublishedRelease | null | undefined {
    return this.projectPointer?.projectSessionId === target.projectSessionId
      ? this.projectPointer.release
      : undefined;
  }

  private resolveExistingStableProject(
    target: CloudPublishTargetInfo | null,
  ): ExistingStableProjectContext | null {
    if (!target) return null;
    const pointer = this.getProjectPointer(target);
    const latest = pointer === undefined
      ? this.localReceipts.find((receipt) => receipt.projectSlug)
      : pointer;
    const slug = latest?.projectSlug;
    if (!latest || !slug || !isValidProjectSlug(slug)) return null;

    const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin);
    let projectUrl = latest.projectUrl;
    if (!projectUrl || !isAllowedCloudProjectUrl(projectUrl, originConfig, slug)) {
      projectUrl = buildPortalProjectUrl(slug, originConfig);
    }

    const latestRevisionNumber = "revision" in latest ? latest.revision : latest.revisionNumber ?? 1;
    const nextRevisionNumber = computeNextMonotonicRevisionNumber({
      currentLatestRevisionNumber: latestRevisionNumber,
      requestedRevisionNumber: target.revision,
    });

    return {
      slug,
      projectUrl,
      latestRevisionNumber,
      nextRevisionNumber,
    };
  }

  private resolveProjectRemixAttribution(
    target: CloudPublishTargetInfo | null,
  ): ResolvedRemixAttributionSummary | null {
    if (!target) return null;
    if (target.remixAttribution) {
      const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin);
      const checked = validateRemixAttributionRecord(target.remixAttribution, originConfig);
      if (checked.ok) {
        return {
          remixedFromReleaseId: checked.value.remixedFromReleaseId,
          remixedFromTitle: checked.value.remixedFromTitle,
          remixedFromAuthorHandle: checked.value.remixedFromAuthorHandle,
        };
      }
      if (
        isValidReleaseId(target.remixAttribution.remixedFromReleaseId) &&
        target.remixAttribution.remixedFromAuthorHandle.trim().length > 0 &&
        target.remixAttribution.remixedFromTitle.trim().length > 0
      ) {
        return {
          remixedFromReleaseId: target.remixAttribution.remixedFromReleaseId,
          remixedFromTitle: target.remixAttribution.remixedFromTitle.trim(),
          remixedFromAuthorHandle: target.remixAttribution.remixedFromAuthorHandle.trim(),
        };
      }
    }

    const projectItems = mergeManagedReleases(
      this.cloudReleases.filter((item) => item.projectKey === target.projectId),
      this.localReceipts,
      "project",
      target.projectId,
    );
    for (const item of projectItems) {
      if (
        item.remixedFromReleaseId &&
        isValidReleaseId(item.remixedFromReleaseId) &&
        item.remixedFromAuthorHandle
      ) {
        return {
          remixedFromReleaseId: item.remixedFromReleaseId,
          remixedFromTitle: item.remixedFromTitle || item.remixedFromReleaseId,
          remixedFromAuthorHandle: item.remixedFromAuthorHandle,
        };
      }
    }
    return null;
  }

  async runFullShipCheck(): Promise<void> {
    if (this.shipCheckBusyLocal || this.publishBusy || this.stageGuardActionBusy || typeof this.opts.onRunFullShipCheck !== "function") {
      return;
    }
    const target = this.getReadyTarget();
    if (!target || !target.revision) return;

    this.persistActiveDraft();
    const gen = this.generation;
    this.shipCheckBusyLocal = true;
    this.formError = "";
    this.render();
    try {
      await this.opts.onRunFullShipCheck(target);
    } finally {
      if (gen === this.generation) {
        this.shipCheckBusyLocal = false;
        this.syncDraftWithTarget();
        this.render();
      }
    }
  }

  async captureCleanCover(): Promise<CloudDesktopSaveCoverResult | null> {
    if (this.capturingCover || this.publishBusy || this.stageGuardActionBusy || typeof this.opts.onCaptureCleanCover !== "function") {
      return null;
    }
    const target = this.getReadyTarget();
    if (!target) return null;

    this.persistActiveDraft();
    const gen = this.generation;
    const draftKey = makeDraftKey(target);
    this.capturingCover = true;
    this.coverCaptureError = "";
    this.render();
    try {
      const saved = await this.opts.onCaptureCleanCover(target);
      if (gen !== this.generation || makeDraftKey(this.opts.getTarget()) !== draftKey) {
        return null;
      }
      if (saved) {
        if (isSafeCoverPreviewSrc(saved.coverDataUrl)) {
          this.coverDataUrl = saved.coverDataUrl;
        }
        this.coverMeta = {
          width: saved.width,
          height: saved.height,
          bytes: saved.bytes,
          mimeType: saved.mimeType,
          captureMode: saved.captureMode,
        };
        this.includeCover = true;
        this.persistActiveDraft();
        this.opts.showToast?.(
          this.opts.t("pmCloud.cover.capturedToast", {
            width: saved.width,
            height: saved.height,
          }),
          3000,
        );
      }
      return saved;
    } catch (err) {
      if (gen !== this.generation || makeDraftKey(this.opts.getTarget()) !== draftKey) {
        return null;
      }
      const msg = this.opts.t("pmCloud.cover.captureError", { error: errorToMessage(err) });
      this.coverCaptureError = msg;
      this.opts.showToast?.(msg, 3800);
      return null;
    } finally {
      if (gen === this.generation) {
        this.capturingCover = false;
        this.render();
      }
    }
  }

  private formatBytesValue(bytes: number): string {
    return (this.opts.formatBytes ?? defaultFormatBytes)(bytes);
  }

  private formatQrUrl(svg: string): string {
    return (this.opts.formatQrSvgDataUrl ?? defaultFormatQrSvgDataUrl)(svg);
  }

  private handleCopy(text: string, label: string): void {
    if (this.opts.copyText) {
      void this.opts.copyText(text, label);
      return;
    }
    const navClipboard = (globalThis as { navigator?: { clipboard?: { writeText?: (v: string) => Promise<void> } } })
      .navigator?.clipboard;
    if (navClipboard && typeof navClipboard.writeText === "function") {
      void navClipboard.writeText(text).catch(() => {});
    }
  }

  private handleOpenExternal(url: string): void {
    if (!isSafeExternalHttpUrl(url)) return;
    if (this.opts.openExternalUrl) {
      void this.opts.openExternalUrl(url);
      return;
    }
    this.handleCopy(url, this.opts.t("pmCloud.result.playUrlLabel"));
  }

  // ============================================================================
  // Auth Flows
  // ============================================================================

  private applyAuthStatus(status: CloudDesktopAuthStatus): void {
    const previous = this.authStatus;
    this.authStatus = status;
    if (previous?.user?.id === status.user?.id && previous?.portalOrigin === status.portalOrigin) return;
    if (previous?.user?.id && previous.user.id !== status.user?.id) {
      this.quickFlowSeq += 1;
      this.quickFlowBusy = false;
      this.verifyThenPublishInFlight = false;
    }
    this.releasesReqSeq++;
    this.releasesLoading = false;
    this.cloudReleases = [];
    this.projectPointer = null;
    this.pendingPublishAttempt = null;
    this.lastPublishResult = null;
    this.lastPublishReused = false;
    this.lastPublishTargetDigestHex = null;
    this.activePublishOpId = null;
    this.publishBusy = false;
    this.canceling = false;
    this.progressEvent = null;
  }

  async refreshAuthStatus(): Promise<CloudDesktopAuthStatus | null> {
    if (typeof this.opts.bridge.cloudGetAuthStatus !== "function") {
      this.authLoading = false;
      this.render();
      return null;
    }
    const gen = this.generation;
    const seq = ++this.authReqSeq;
    this.authLoading = true;
    this.authError = "";
    this.render();
    try {
      const status = await this.opts.bridge.cloudGetAuthStatus();
      if (gen !== this.generation || seq !== this.authReqSeq) return null;
      this.applyAuthStatus(status);
      if (status.signedIn) {
        this.pendingLogin = null;
        this.manualCodeOpen = false;
        this.manualCodeDraft = "";
      }
      return status;
    } catch (err) {
      if (gen !== this.generation || seq !== this.authReqSeq) return null;
      this.authError = this.opts.t("pmCloud.auth.error", { error: errorToMessage(err) });
      return null;
    } finally {
      if (gen === this.generation && seq === this.authReqSeq) {
        this.authLoading = false;
        this.render();
      }
    }
  }

  async startBrowserLogin(provider: CloudAuthProvider): Promise<CloudBeginBrowserLoginResult | null> {
    if (this.authBusy || typeof this.opts.bridge.cloudBeginBrowserLogin !== "function") return null;
    const gen = this.generation;
    const seq = ++this.authReqSeq;
    this.authBusy = true;
    this.authError = "";
    this.render();
    try {
      const result = await this.opts.bridge.cloudBeginBrowserLogin({ provider });
      if (gen !== this.generation || seq !== this.authReqSeq) return null;
      this.pendingLogin = { provider, result };
      this.manualCodeOpen = !result.loopbackListening;
      return result;
    } catch (err) {
      if (gen !== this.generation || seq !== this.authReqSeq) return null;
      this.authError = this.opts.t("pmCloud.auth.error", { error: errorToMessage(err) });
      return null;
    } finally {
      if (gen === this.generation && seq === this.authReqSeq) {
        this.authBusy = false;
        this.render();
      }
    }
  }

  async completeManualLogin(rawCode?: string): Promise<CloudDesktopAuthStatus | null> {
    if (this.authBusy || typeof this.opts.bridge.cloudCompleteDesktopLogin !== "function") return null;
    const code = (rawCode ?? this.manualCodeDraft).trim();
    if (!this.pendingLogin) {
      this.authError = this.opts.t("pmCloud.auth.manualNeedStart");
      this.render();
      return null;
    }
    if (!code) {
      this.authError = this.opts.t("pmCloud.auth.manualCodeEmpty");
      this.render();
      return null;
    }
    const gen = this.generation;
    const seq = ++this.authReqSeq;
    const state = this.pendingLogin.result.state;
    this.authBusy = true;
    this.authError = "";
    this.render();
    try {
      const status = await this.opts.bridge.cloudCompleteDesktopLogin({ code, state });
      if (gen !== this.generation || seq !== this.authReqSeq) return null;
      this.applyAuthStatus(status);
      if (status.signedIn) {
        this.pendingLogin = null;
        this.manualCodeOpen = false;
        this.manualCodeDraft = "";
        this.opts.showToast?.(this.opts.t("pmCloud.auth.signedInToast"), 2800);
        void this.refreshReleases();
      }
      return status;
    } catch (err) {
      if (gen !== this.generation || seq !== this.authReqSeq) return null;
      this.authError = this.opts.t("pmCloud.auth.error", { error: errorToMessage(err) });
      return null;
    } finally {
      if (gen === this.generation && seq === this.authReqSeq) {
        this.authBusy = false;
        this.render();
      }
    }
  }

  async logout(): Promise<void> {
    if (this.authBusy || typeof this.opts.bridge.cloudLogout !== "function") return;
    const gen = this.generation;
    const seq = ++this.authReqSeq;
    this.authBusy = true;
    this.authError = "";
    this.render();
    try {
      await this.opts.bridge.cloudLogout();
      if (gen !== this.generation || seq !== this.authReqSeq) return;
      this.applyAuthStatus({
        signedIn: false,
        portalOrigin: this.authStatus?.portalOrigin ?? "",
        user: null,
        quotas: null,
        expiresAt: null,
      });
      this.pendingLogin = null;
      this.manualCodeDraft = "";
      this.manualCodeOpen = false;
      this.cloudReleases = [];
      this.editingReleaseId = null;
      this.confirmingUnpublishId = null;
      this.opts.showToast?.(this.opts.t("pmCloud.auth.loggedOutToast"), 2600);
    } catch (err) {
      if (gen !== this.generation || seq !== this.authReqSeq) return;
      this.authError = this.opts.t("pmCloud.auth.error", { error: errorToMessage(err) });
    } finally {
      if (gen === this.generation && seq === this.authReqSeq) {
        this.authBusy = false;
        this.render();
      }
    }
  }

  // ============================================================================
  // Tags & Form Helpers
  // ============================================================================

  addTag(rawTag?: string): boolean {
    const candidate = (rawTag ?? this.tagDraft).trim().replace(/\s+/g, " ");
    this.tagError = "";
    if (!candidate) {
      this.tagDraft = "";
      return false;
    }
    if (this.tags.length >= CLOUD_LIMITS.maxTagsPerRelease) {
      this.tagError = this.opts.t("pmCloud.form.tagMaxError", { max: CLOUD_LIMITS.maxTagsPerRelease });
      this.render();
      return false;
    }
    if (this.tags.some((existing) => existing.toLowerCase() === candidate.toLowerCase())) {
      this.tagError = this.opts.t("pmCloud.form.tagDuplicateError");
      this.render();
      return false;
    }
    const check = validateReleaseMetadataInput({
      title: "valid-title",
      description: "",
      tags: [...this.tags, candidate],
      visibility: this.visibility,
    });
    if (!check.ok) {
      this.tagError = this.opts.t("pmCloud.form.tagInvalidError");
      this.render();
      return false;
    }
    this.tags = [...check.value.tags];
    this.tagDraft = "";
    this.tagError = "";
    this.formError = "";
    this.persistActiveDraft();
    this.render();
    return true;
  }

  removeTag(tagToRemove: string): void {
    this.tags = this.tags.filter((item) => item !== tagToRemove);
    this.tagError = "";
    this.persistActiveDraft();
    this.render();
  }

  // ============================================================================
  // Streaming Publish & Cancel
  // ============================================================================

  private handleProgressEvent(event: CloudUploadProgressEvent): void {
    if (!this.activePublishOpId || event.publishOpId !== this.activePublishOpId) return;
    const target = this.opts.getTarget();
    if (!target || (event.projectId && event.projectId !== target.projectId)) return;
    this.progressEvent = event;
    if (event.stage === "committing" && this.pendingPublishAttempt) {
      this.pendingPublishAttempt.commitStarted = true;
    }
    if (event.stage === "canceled") {
      this.canceling = true;
    }
    this.render();
  }

  private findReusableSameArtifactReceipt(
    pointer: CloudPublishedRelease | null | undefined,
    target: CloudPublishTargetInfo,
  ): CloudLocalReleaseReceipt | null {
    if (!pointer || pointer.status !== "active") return null;
    const targetDigest = target.artifactDigestHex?.trim().toLowerCase();
    if (!targetDigest || !/^[0-9a-f]{64}$/.test(targetDigest)) return null;
    const authorId = this.authStatus?.user?.id;
    if (!authorId || pointer.author.id !== authorId) return null;
    if (pointer.projectKey && pointer.projectKey !== target.projectId) return null;
    const activeOrigin = this.authStatus?.portalOrigin?.trim();
    const matched = this.localReceipts.find(
      (receipt) =>
        receipt.releaseId === pointer.releaseId &&
        receipt.artifactDigestHex.trim().toLowerCase() === targetDigest &&
        (!activeOrigin || receipt.portalOrigin.trim() === activeOrigin),
    );
    return matched ?? null;
  }

  private buildReusedPublishResult(
    pointer: CloudPublishedRelease,
    receipt: CloudLocalReleaseReceipt,
  ): CloudDesktopPublishResult {
    const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin ?? receipt.portalOrigin);
    const slug = pointer.projectSlug ?? receipt.projectSlug;
    let projectUrl = pointer.projectUrl ?? receipt.projectUrl;
    if (slug && isValidProjectSlug(slug)) {
      if (!projectUrl || !isAllowedCloudProjectUrl(projectUrl, originConfig, slug)) {
        projectUrl = buildPortalProjectUrl(slug, originConfig);
      }
    }
    return {
      ok: true,
      release: {
        ...pointer,
        ...(slug ? { projectSlug: slug } : {}),
        ...(projectUrl ? { projectUrl } : {}),
      },
      receipt: {
        ...receipt,
        visibility: pointer.visibility,
        status: pointer.status,
        title: pointer.title,
        description: pointer.description,
        tags: [...pointer.tags],
        updatedAt: pointer.updatedAt,
        ...(slug ? { projectSlug: slug } : {}),
        ...(projectUrl ? { projectUrl } : {}),
      },
      ...(projectUrl ? { projectUrl } : {}),
      warnings: [],
    };
  }

  private formatExistingPointerUrl(pointer: CloudPublishedRelease): string {
    const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin);
    if (pointer.projectUrl && isSafeExternalHttpUrl(pointer.projectUrl)) {
      return pointer.projectUrl;
    }
    if (pointer.projectSlug && isValidProjectSlug(pointer.projectSlug)) {
      return buildPortalProjectUrl(pointer.projectSlug, originConfig);
    }
    return pointer.playUrl;
  }

  private async fetchAuthoritativeProjectState(
    target: CloudPublishTargetInfo,
  ): Promise<{ readonly pointer: CloudPublishedRelease | null | undefined }> {
    const canListLocal = typeof this.opts.bridge.cloudListLocalReceipts === "function";
    const canListRemote =
      Boolean(this.authStatus?.signedIn) && typeof this.opts.bridge.cloudListMyReleases === "function";

    const [localRes, remoteRes] = await Promise.all([
      canListLocal
        ? this.opts.bridge
            .cloudListLocalReceipts!({
              projectId: target.projectId,
              projectSessionId: target.projectSessionId,
            })
            .catch(() => null)
        : Promise.resolve(null),
      canListRemote
        ? this.opts.bridge
            .cloudListMyReleases!({
              limit: 30,
              projectId: target.projectId,
            })
            .catch(() => null)
        : Promise.resolve(null),
    ]);

    if (localRes) {
      this.localReceipts = [...localRes];
    }
    if (!remoteRes) {
      return { pointer: undefined };
    }
    if (this.releasesFilter === "project") {
      this.cloudReleases = [...remoteRes.items];
    }
    const pointer = this.readProjectPointer(target, remoteRes);
    if (pointer !== undefined) {
      this.projectPointer = { projectSessionId: target.projectSessionId, release: pointer };
      this.syncVisibilityFromPointerIfUntouched(pointer);
    }
    return { pointer };
  }

  private async runLanQuickPublicLinkFlow(expectedHandoff?: CloudQuickLinkHandoff): Promise<void> {
    if (this.publishBusy) return;
    const gen = this.generation;
    const flowSeq = ++this.quickFlowSeq;
    const isFlowCurrent = () =>
      gen === this.generation &&
      flowSeq === this.quickFlowSeq &&
      this.mode === "pressmake-cloud" &&
      this.isModalVisible();

    this.quickFlowBusy = true;
    this.quickFlowBanner = {
      tone: "info",
      kind: "unlisted",
      message: this.opts.t("pmCloud.quick.unlistedNotice"),
    };
    this.lastPublishReused = false;
    this.stageGuardActionError = "";
    this.formError = "";
    this.publishError = "";
    this.render();

    try {
      if (typeof this.opts.onPrepareBeforePublish === "function") {
        await this.opts.onPrepareBeforePublish(null);
        if (!isFlowCurrent()) return;
      }

      const guard = this.resolveStageGuard();
      if (guard.kind !== "ready") {
        this.quickFlowBusy = false;
        this.render();
        void this.refreshAuthStatus();
        return;
      }

      const target = guard.target;
      const handoffMatches =
        !expectedHandoff ||
        (target.projectId === expectedHandoff.projectId &&
          target.projectSessionId === expectedHandoff.projectSessionId &&
          target.revision === expectedHandoff.revision &&
          (target.casVersion === undefined || target.casVersion === expectedHandoff.casVersion) &&
          target.artifactDigestHex?.trim().toLowerCase() ===
            expectedHandoff.artifactDigestHex.trim().toLowerCase());

      this.syncDraftWithTarget();
      if (!handoffMatches) {
        this.quickFlowBusy = false;
        this.quickFlowBanner = {
          tone: "warn",
          kind: "target-changed",
          message: this.opts.t("pmCloud.quick.targetChanged"),
        };
        this.render();
        await this.refreshAll();
        return;
      }

      const authStatus = await this.refreshAuthStatus();
      if (!isFlowCurrent()) return;

      if (!authStatus?.signedIn || !authStatus.user?.id) {
        // Signed out: preserve target & default Unlisted form, never auto-upload.
        this.quickFlowBusy = false;
        this.render();
        await this.refreshReleases();
        return;
      }
      const authorId = authStatus.user.id;

      const [projectStateRes] = await Promise.all([
        this.fetchAuthoritativeProjectState(target),
        typeof this.opts.onEnsureShipCheckReadiness === "function"
          ? this.opts.onEnsureShipCheckReadiness(target).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!isFlowCurrent() || this.authStatus?.user?.id !== authorId) return;

      const pointer = projectStateRes.pointer;
      if (pointer === undefined) {
        this.quickFlowBusy = false;
        this.publishError = this.opts.t("pmCloud.result.pointerUnavailable");
        this.render();
        return;
      }

      // 1) Same releaseId + same full SHA-256 digest on authoritative active pointer -> 0 upload reuse!
      const matchedReceipt = this.findReusableSameArtifactReceipt(pointer, target);
      if (pointer && matchedReceipt) {
        this.quickFlowBusy = false;
        this.lastPublishResult = this.buildReusedPublishResult(pointer, matchedReceipt);
        this.lastPublishReused = true;
        this.lastPublishTargetDigestHex = target.artifactDigestHex?.trim().toLowerCase() ?? null;
        this.quickFlowBanner = null;
        this.render();
        return;
      }

      // 2) Existing published release for this project -> enter confirmation form (never downgrade public work!)
      if (pointer !== null) {
        this.quickFlowBusy = false;
        const stableUrl = this.formatExistingPointerUrl(pointer);
        this.quickFlowBanner = {
          tone: pointer.visibility === "public" ? "warn" : "info",
          kind: pointer.visibility === "public" ? "confirm-public" : "confirm-existing",
          message: this.opts.t(
            pointer.visibility === "public"
              ? "pmCloud.quick.confirmExistingPublic"
              : "pmCloud.quick.confirmExistingOther",
            { url: formatUrlHostAndPath(stableUrl) },
          ),
        };
        this.render();
        return;
      }

      // 3) First-time publish: check ship-check readiness before proceeding
      const shipCheck = this.resolveEffectiveShipCheck(target);
      if (shipCheck.required && !shipCheck.canPublish) {
        this.quickFlowBusy = false;
        this.render();
        return;
      }

      // Explicit quick-link defaults: Unlisted, default title, Remix off.
      this.visibility = "unlisted";
      this.allowRemix = false;
      if (!this.title.trim()) {
        this.title = target.projectName.slice(0, CLOUD_LIMITS.maxTitleLength);
      }
      this.persistActiveDraft();

      if (typeof this.opts.onPrepareBeforePublish === "function") {
        const recheck = await this.opts.onPrepareBeforePublish(target);
        if (!isFlowCurrent() || this.authStatus?.user?.id !== authorId) return;
        if (!recheck.ok || !recheck.target) {
          this.quickFlowBusy = false;
          this.quickFlowBanner = {
            tone: "warn",
            kind: "target-changed",
            message: recheck.reason ?? this.opts.t("pmCloud.quick.targetChanged"),
          };
          this.render();
          return;
        }
      }

      this.quickFlowBusy = false;
      await this.publish();
    } finally {
      if (gen === this.generation && flowSeq === this.quickFlowSeq) {
        this.quickFlowBusy = false;
        this.render();
      }
    }
  }

  async runStageGuardAction(guard: CloudStageGuardBlocked): Promise<boolean> {
    if (!guard.action || this.stageGuardActionBusy || this.publishBusy || this.shipCheckBusyLocal) {
      return false;
    }
    if (guard.action.id === "open-export-fallback") {
      if (this.opts.onOpenExportFallback) {
        this.opts.onOpenExportFallback();
      } else {
        this.setMode("self-host");
      }
      return true;
    }
    if (typeof this.opts.onStageGuardAction !== "function") {
      return false;
    }

    const gen = this.generation;
    const flowSeq = ++this.quickFlowSeq;
    const initialAuthorId = this.authStatus?.user?.id ?? null;
    this.stageGuardActionBusy = true;
    this.stageGuardActionError = "";
    this.formError = "";
    this.publishError = "";
    this.render();

    let result: CloudStageGuardActionResult;
    try {
      result = await this.opts.onStageGuardAction(guard.action.id, guard);
    } catch (err) {
      result = { ok: false, errorMessage: errorToMessage(err) };
    } finally {
      if (gen === this.generation) {
        this.stageGuardActionBusy = false;
      }
    }

    if (
      gen !== this.generation ||
      flowSeq !== this.quickFlowSeq ||
      !this.isModalVisible() ||
      this.mode !== "pressmake-cloud"
    ) {
      if (gen === this.generation) this.render();
      return false;
    }

    if (!result.ok) {
      this.stageGuardActionError = result.errorMessage ?? "";
      this.syncDraftWithTarget();
      this.render();
      return false;
    }

    this.stageGuardActionError = "";
    this.syncDraftWithTarget();
    this.render();

    if (guard.action.id === "save-and-publish" && result.continuePublish && result.target) {
      if (initialAuthorId && this.authStatus?.user?.id !== initialAuthorId) {
        this.render();
        return false;
      }
      await this.continueAfterSaveClaimedTarget(result.target, gen, flowSeq);
    }
    return true;
  }

  private async continueAfterSaveClaimedTarget(
    claimedTarget: CloudPublishTargetInfo,
    gen: number,
    flowSeq: number,
  ): Promise<void> {
    const isFlowCurrent = () =>
      gen === this.generation &&
      flowSeq === this.quickFlowSeq &&
      this.mode === "pressmake-cloud" &&
      this.isModalVisible();

    if (!this.authStatus) {
      await this.refreshAuthStatus();
      if (!isFlowCurrent()) return;
    }
    if (!this.authStatus?.signedIn || !this.authStatus.user?.id) {
      await this.refreshReleases();
      return;
    }
    const authorId = this.authStatus.user.id;

    const [projectStateRes] = await Promise.all([
      this.fetchAuthoritativeProjectState(claimedTarget),
      typeof this.opts.onEnsureShipCheckReadiness === "function"
        ? this.opts.onEnsureShipCheckReadiness(claimedTarget).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (!isFlowCurrent() || this.authStatus?.user?.id !== authorId) return;

    const pointer = projectStateRes.pointer;
    if (pointer === undefined) {
      this.publishError = this.opts.t("pmCloud.result.pointerUnavailable");
      this.render();
      return;
    }

    const matchedReceipt = this.findReusableSameArtifactReceipt(pointer, claimedTarget);
    if (pointer && matchedReceipt) {
      this.lastPublishResult = this.buildReusedPublishResult(pointer, matchedReceipt);
      this.lastPublishReused = true;
      this.lastPublishTargetDigestHex = claimedTarget.artifactDigestHex?.trim().toLowerCase() ?? null;
      this.quickFlowBanner = null;
      this.render();
      return;
    }

    if (pointer !== null) {
      const stableUrl = this.formatExistingPointerUrl(pointer);
      this.quickFlowBanner = {
        tone: pointer.visibility === "public" ? "warn" : "info",
        kind: pointer.visibility === "public" ? "confirm-public" : "confirm-existing",
        message: this.opts.t(
          pointer.visibility === "public"
            ? "pmCloud.quick.confirmExistingPublic"
            : "pmCloud.quick.confirmExistingOther",
          { url: formatUrlHostAndPath(stableUrl) },
        ),
      };
      this.render();
      return;
    }

    const shipCheck = this.resolveEffectiveShipCheck(claimedTarget);
    if (!shipCheck.required || shipCheck.canPublish) {
      await this.publish();
    } else if (typeof this.opts.onRunFullShipCheck === "function") {
      await this.verifyAndPublish();
    }
  }

  async verifyAndPublish(): Promise<CloudDesktopPublishResult | null> {
    if (
      this.publishBusy ||
      this.shipCheckBusyLocal ||
      this.stageGuardActionBusy ||
      typeof this.opts.onRunFullShipCheck !== "function"
    ) {
      return null;
    }
    this.syncDraftWithTarget();
    const guard = this.resolveStageGuard();
    if (guard.kind !== "ready") {
      this.formError = guard.description;
      this.render();
      return null;
    }
    const initialTarget = guard.target;
    const authorId = this.authStatus?.user?.id;
    if (!this.authStatus?.signedIn || !authorId) {
      this.formError = this.opts.t("pmCloud.form.signInFirstHint");
      this.render();
      return null;
    }
    if (typeof this.opts.bridge.cloudPublishRevision !== "function") {
      this.formError = this.opts.t("pmCloud.bridgeUnavailable");
      this.render();
      return null;
    }

    // Validate form before running the full dual-viewport ship check.
    if (this.tagDraft.trim().length > 0 && !this.addTag(this.tagDraft)) {
      return null;
    }
    const trimmedTitle = this.title.trim();
    if (trimmedTitle.length < CLOUD_LIMITS.minTitleLength || trimmedTitle.length > CLOUD_LIMITS.maxTitleLength) {
      this.formError = this.opts.t("pmCloud.form.validationTitle");
      this.render();
      return null;
    }
    if (this.description.trim().length > CLOUD_LIMITS.maxDescriptionLength) {
      this.formError = this.opts.t("pmCloud.form.validationDesc", {
        max: CLOUD_LIMITS.maxDescriptionLength,
      });
      this.render();
      return null;
    }
    const typedSlug = this.projectSlug.trim().toLowerCase();
    if (typedSlug && !isValidProjectSlug(typedSlug)) {
      this.formError = this.opts.t("pmCloud.stable.slugInvalidError");
      this.render();
      return null;
    }
    const remixAttribution = this.resolveProjectRemixAttribution(initialTarget);
    const validated = validateReleaseMetadataInput({
      title: this.title,
      description: this.description,
      tags: this.tags,
      visibility: this.visibility,
      ...(typedSlug ? { projectSlug: typedSlug } : {}),
      ...(this.allowRemix ? { allowRemix: true } : {}),
      ...(remixAttribution ? { remixedFromReleaseId: remixAttribution.remixedFromReleaseId } : {}),
    });
    if (!validated.ok) {
      this.formError = this.opts.t("pmCloud.form.validationGeneric", { error: validated.error.message });
      this.render();
      return null;
    }

    const gen = this.generation;
    const flowSeq = ++this.quickFlowSeq;
    const sessionId = initialTarget.projectSessionId;
    const expectedRevision = initialTarget.revision;
    const expectedDigestHex = initialTarget.artifactDigestHex?.trim().toLowerCase();
    const expectedCasVersion = initialTarget.casVersion;
    const isStillValid = () =>
      this.isCurrent(gen, sessionId) &&
      flowSeq === this.quickFlowSeq &&
      this.mode === "pressmake-cloud" &&
      this.isModalVisible() &&
      this.authStatus?.signedIn === true &&
      this.authStatus.user?.id === authorId;

    this.persistActiveDraft();

    let verifiedTarget = initialTarget;
    if (typeof this.opts.onPrepareBeforePublish === "function") {
      const preCheck = await this.opts.onPrepareBeforePublish(initialTarget);
      if (!isStillValid()) return null;
      if (!preCheck.ok || !preCheck.target) {
        this.formError = preCheck.reason ?? this.opts.t("pmCloud.quick.targetChanged");
        this.render();
        return null;
      }
      verifiedTarget = preCheck.target;
    }

    const shipBefore = this.resolveEffectiveShipCheck(verifiedTarget);
    if (!shipBefore.canPublish) {
      this.shipCheckBusyLocal = true;
      this.verifyThenPublishInFlight = true;
      this.formError = "";
      this.publishError = "";
      this.render();
      try {
        await this.opts.onRunFullShipCheck(verifiedTarget);
      } finally {
        if (gen === this.generation) {
          this.shipCheckBusyLocal = false;
          this.verifyThenPublishInFlight = false;
        }
      }
      if (!isStillValid()) {
        if (gen === this.generation) this.render();
        return null;
      }
    }

    // Post-ship-check re-verification: generation, modal visibility, author, session, digest & pending edits
    if (typeof this.opts.onPrepareBeforePublish === "function") {
      const postCheck = await this.opts.onPrepareBeforePublish(verifiedTarget);
      if (!isStillValid()) {
        if (gen === this.generation) this.render();
        return null;
      }
      if (!postCheck.ok || !postCheck.target) {
        this.formError = postCheck.reason ?? this.opts.t("pmCloud.shipCheck.postCheckChanged");
        this.render();
        return null;
      }
      verifiedTarget = postCheck.target;
    }

    const postGuard = this.resolveStageGuard();
    if (
      !isStillValid() ||
      postGuard.kind !== "ready" ||
      postGuard.target.projectId !== initialTarget.projectId ||
      postGuard.target.projectSessionId !== sessionId ||
      postGuard.target.revision !== expectedRevision ||
      (expectedDigestHex && postGuard.target.artifactDigestHex?.trim().toLowerCase() !== expectedDigestHex) ||
      (expectedCasVersion !== undefined &&
        postGuard.target.casVersion !== undefined &&
        postGuard.target.casVersion !== expectedCasVersion)
    ) {
      if (gen === this.generation) {
        this.formError = this.opts.t("pmCloud.shipCheck.postCheckChanged");
        this.render();
      }
      return null;
    }

    const shipAfter = this.resolveEffectiveShipCheck(postGuard.target);
    if (shipAfter.required && !shipAfter.canPublish) {
      this.render();
      return null;
    }

    return this.publish();
  }

  async publish(): Promise<CloudDesktopPublishResult | null> {
    if (this.publishBusy || this.stageGuardActionBusy) return null;
    this.syncDraftWithTarget();
    const guard = this.resolveStageGuard();
    if (guard.kind !== "ready") {
      this.formError = guard.description;
      this.render();
      return null;
    }
    const target = guard.target;
    const authorId = this.authStatus?.user?.id;
    if (!this.authStatus?.signedIn || !authorId) {
      this.formError = this.opts.t("pmCloud.form.signInFirstHint");
      this.render();
      return null;
    }
    if (typeof this.opts.bridge.cloudPublishRevision !== "function") {
      this.formError = this.opts.t("pmCloud.bridgeUnavailable");
      this.render();
      return null;
    }

    const shipCheck = this.resolveEffectiveShipCheck(target);
    if (shipCheck.required && !shipCheck.canPublish) {
      this.formError = this.opts.t("pmCloud.shipCheck.blockedError");
      this.render();
      return null;
    }

    // Validate draft tag if user typed something into the tag box before clicking Publish
    if (this.tagDraft.trim().length > 0) {
      if (!this.addTag(this.tagDraft)) {
        return null;
      }
    }

    const trimmedTitle = this.title.trim();
    if (trimmedTitle.length < CLOUD_LIMITS.minTitleLength || trimmedTitle.length > CLOUD_LIMITS.maxTitleLength) {
      this.formError = this.opts.t("pmCloud.form.validationTitle");
      this.render();
      return null;
    }
    if (this.description.trim().length > CLOUD_LIMITS.maxDescriptionLength) {
      this.formError = this.opts.t("pmCloud.form.validationDesc", {
        max: CLOUD_LIMITS.maxDescriptionLength,
      });
      this.render();
      return null;
    }

    const typedSlug = this.projectSlug.trim().toLowerCase();
    if (typedSlug && !isValidProjectSlug(typedSlug)) {
      this.formError = this.opts.t("pmCloud.stable.slugInvalidError");
      this.render();
      return null;
    }
    const remixAttribution = this.resolveProjectRemixAttribution(target);
    const validated = validateReleaseMetadataInput({
      title: this.title,
      description: this.description,
      tags: this.tags,
      visibility: this.visibility,
      ...(typedSlug ? { projectSlug: typedSlug } : {}),
      ...(this.allowRemix ? { allowRemix: true } : {}),
      ...(remixAttribution ? { remixedFromReleaseId: remixAttribution.remixedFromReleaseId } : {}),
    });
    if (!validated.ok) {
      this.formError = this.opts.t("pmCloud.form.validationGeneric", { error: validated.error.message });
      this.render();
      return null;
    }

    const gen = this.generation;
    const flowSeq = ++this.quickFlowSeq;
    const sessionId = target.projectSessionId;
    const expectedDigestHex = target.artifactDigestHex?.trim().toLowerCase();
    const expectedCasVersion = target.casVersion;
    const conflictMessage = this.opts.t("pmCloud.result.revisionConflictHint");
    const opFingerprint = buildPublishOperationFingerprint({
      ...validated.value,
      projectKey: target.projectId,
      revision: target.revision,
      ...(expectedDigestHex ? { artifactDigestHex: expectedDigestHex } : {}),
      includeCover: this.includeCover,
      coverDataUrl: this.coverDataUrl,
    });
    const attempt = this.pendingPublishAttempt?.fingerprint === opFingerprint
      ? this.pendingPublishAttempt
      : null;
    const publishOpId = attempt?.publishOpId ??
      (this.opts.createPublishOpId ?? defaultCreatePublishOpId)();

    this.persistActiveDraft();
    this.publishBusy = true;
    this.activePublishOpId = publishOpId;
    this.canceling = false;
    this.formError = "";
    this.publishError = "";
    this.progressEvent = {
      publishOpId,
      projectId: target.projectId,
      revision: target.revision,
      stage: "preflight",
      completedFiles: 0,
      totalFiles: 0,
      uploadedBytes: 0,
      totalBytes: 0,
    };
    this.render();

    const clearPreCommitBusy = () => {
      if (this.activePublishOpId === publishOpId) {
        this.publishBusy = false;
        this.activePublishOpId = null;
        this.canceling = false;
        this.progressEvent = null;
        this.render();
      }
    };

    const isCurrent = () => this.isCurrent(gen, sessionId) && this.activePublishOpId === publishOpId &&
      this.authStatus?.user?.id === authorId;
    const isCurrentPreCommit = () =>
      isCurrent() && flowSeq === this.quickFlowSeq && this.isModalVisible();

    const verifyTargetPreCommit = async (): Promise<boolean> => {
      if (typeof this.opts.onPrepareBeforePublish !== "function") return true;
      const prep = await this.opts.onPrepareBeforePublish(target);
      if (!isCurrentPreCommit()) {
        clearPreCommitBusy();
        return false;
      }
      if (
        !prep.ok ||
        !prep.target ||
        prep.target.projectId !== target.projectId ||
        prep.target.projectSessionId !== sessionId ||
        prep.target.revision !== target.revision ||
        (expectedDigestHex && prep.target.artifactDigestHex?.trim().toLowerCase() !== expectedDigestHex) ||
        (expectedCasVersion !== undefined &&
          prep.target.casVersion !== undefined &&
          prep.target.casVersion !== expectedCasVersion)
      ) {
        this.publishError = prep.reason ?? this.opts.t("pmCloud.quick.targetChanged");
        clearPreCommitBusy();
        return false;
      }
      return true;
    };

    try {
      if (
        typeof this.opts.onPrepareBeforePublish === "function" &&
        !(await verifyTargetPreCommit())
      ) {
        return null;
      }

      let metadata = attempt?.metadata;
      if (!metadata) {
        let pointer = this.getProjectPointer(target);
        let fetchedPointerAsync = false;
        if (pointer === undefined) {
          const list = this.opts.bridge.cloudListMyReleases;
          if (!list) throw new Error(this.opts.t("pmCloud.result.pointerUnavailable"));
          fetchedPointerAsync = true;
          const response = await list({ limit: 30, projectId: target.projectId });
          if (!isCurrentPreCommit()) {
            clearPreCommitBusy();
            return null;
          }
          pointer = this.readProjectPointer(target, response);
          if (pointer === undefined) throw new Error(this.opts.t("pmCloud.result.pointerUnavailable"));
          this.projectPointer = { projectSessionId: sessionId, release: pointer };
          if (this.releasesFilter === "project") this.cloudReleases = [...response.items];
          if (typedSlug && pointer?.projectSlug && typedSlug !== pointer.projectSlug) {
            this.publishError = conflictMessage;
            clearPreCommitBusy();
            return null;
          }
          if (pointer?.visibility === "public" && validated.value.visibility === "unlisted" && !this.visibilityTouchedByUser) {
            this.visibility = "public";
            this.persistActiveDraft();
            const stableUrl = this.formatExistingPointerUrl(pointer);
            this.quickFlowBanner = {
              tone: "warn",
              kind: "confirm-public",
              message: this.opts.t("pmCloud.quick.confirmExistingPublic", {
                url: formatUrlHostAndPath(stableUrl),
              }),
            };
            clearPreCommitBusy();
            return null;
          }
        }
        if (fetchedPointerAsync && !(await verifyTargetPreCommit())) {
          return null;
        }
        metadata = {
          ...validated.value,
          ...(pointer?.projectSlug ? { projectSlug: pointer.projectSlug } : {}),
          ...(pointer ? { expectedLatestReleaseId: pointer.releaseId } : {}),
        };
      }
      if (!isCurrentPreCommit()) {
        clearPreCommitBusy();
        return null;
      }
      // A retry keeps the exact original pointer even when a refresh now shows that it committed.
      this.pendingPublishAttempt = attempt ?? { fingerprint: opFingerprint, publishOpId, metadata, commitStarted: false };
      const result = await this.opts.bridge.cloudPublishRevision({
        publishOpId,
        projectId: target.projectId,
        projectSessionId: target.projectSessionId,
        expectedCloudAuthorId: authorId,
        revision: target.revision,
        ...(expectedDigestHex ? { expectedArtifactDigestHex: expectedDigestHex } : {}),
        title: metadata.title,
        description: metadata.description,
        tags: [...metadata.tags],
        visibility: metadata.visibility,
        includeCover: this.includeCover,
        ...(metadata.projectSlug ? { projectSlug: metadata.projectSlug } : {}),
        ...(metadata.expectedLatestReleaseId
          ? { expectedLatestReleaseId: metadata.expectedLatestReleaseId }
          : {}),
        ...(metadata.allowRemix ? { allowRemix: true } : {}),
        ...(metadata.remixedFromReleaseId
          ? { remixedFromReleaseId: metadata.remixedFromReleaseId }
          : {}),
      });
      if (!isCurrent()) {
        return null;
      }
      const receiptDigestHex = result.receipt.artifactDigestHex?.trim().toLowerCase();
      const digestMatchesReceipt = !expectedDigestHex || receiptDigestHex === expectedDigestHex;
      const verifiedResult: CloudDesktopPublishResult = digestMatchesReceipt
        ? result
        : {
            ...result,
            warnings: [...result.warnings, this.opts.t("pmCloud.result.digestMismatchWarn")],
          };

      this.pendingPublishAttempt = null;
      this.lastPublishResult = verifiedResult;
      this.lastPublishReused = false;
      this.lastPublishTargetDigestHex = expectedDigestHex ?? receiptDigestHex ?? null;
      this.quickFlowBanner = null;
      this.publishBusy = false;
      this.activePublishOpId = null;
      this.canceling = false;
      this.progressEvent = null;

      // Optimistically reflect the newly published release and receipt
      const updateLatestList = (items: readonly CloudPublishedRelease[]): CloudPublishedRelease[] => [
        verifiedResult.release,
        ...items
          .filter((item) => item.releaseId !== verifiedResult.release.releaseId)
          .map((item) =>
            verifiedResult.release.isLatestRelease !== false &&
            verifiedResult.release.projectKey === item.projectKey
              ? { ...item, isLatestRelease: false }
              : item,
          ),
      ];
      this.cloudReleases = updateLatestList(this.cloudReleases);
      this.projectPointer = verifiedResult.release.isLatestRelease === false
        ? null
        : { projectSessionId: sessionId, release: verifiedResult.release };
      this.localReceipts = [
        verifiedResult.receipt,
        ...this.localReceipts.filter((item) => item.releaseId !== verifiedResult.receipt.releaseId),
      ];

      this.render();
      this.opts.onPublished?.(verifiedResult, target);
      this.opts.showToast?.(this.opts.t("pmCloud.result.publishedToast"), 4000);
      void this.refreshAuthStatus();
      void this.refreshReleases();
      return verifiedResult;
    } catch (err) {
      if (!isCurrent()) return null;
      const wasCanceled = isAbortOrCancelError(err) || this.progressEvent?.stage === "canceled";
      const interruptedCommit = /\bPUBLISH_COMMIT_IN_PROGRESS\b/.test(errorToMessage(err)) ||
        (wasCanceled && this.pendingPublishAttempt?.commitStarted);
      this.publishBusy = false;
      this.activePublishOpId = null;
      this.canceling = false;
      this.progressEvent = null;
      if (isRevisionConflictError(err)) {
        this.pendingPublishAttempt = null;
        this.projectPointer = null;
        this.persistActiveDraft();
        this.publishError = conflictMessage;
        this.opts.showToast?.(conflictMessage, 4200);
        void this.refreshReleases();
      } else if (wasCanceled && !interruptedCommit) {
        this.pendingPublishAttempt = null;
        this.publishError = "";
        this.opts.showToast?.(this.opts.t("pmCloud.progress.canceledToast"), 2800);
      } else {
        if (isTerminalPublishError(err)) this.pendingPublishAttempt = null;
        this.publishError = interruptedCommit
          ? this.opts.t("pmCloud.result.confirmRetry")
          : this.opts.t("pmCloud.result.error", { error: errorToMessage(err) });
        this.opts.showToast?.(this.publishError, 4200);
      }
      this.render();
      return null;
    }
  }

  async cancelPublish(): Promise<boolean> {
    if (!this.publishBusy || !this.activePublishOpId || this.canceling) return false;
    if (typeof this.opts.bridge.cloudCancelPublish !== "function") return false;
    const opId = this.activePublishOpId;
    const gen = this.generation;
    const sessionId = this.opts.getTarget()?.projectSessionId;
    if (this.pendingPublishAttempt?.publishOpId !== opId) {
      this.activePublishOpId = null;
      this.publishBusy = false;
      this.progressEvent = null;
      this.render();
      return true;
    }
    this.canceling = true;
    this.render();
    try {
      const res = await this.opts.bridge.cloudCancelPublish({ publishOpId: opId });
      if (!this.isCurrent(gen, sessionId)) return false;
      if (res.canceled && this.activePublishOpId === opId && this.progressEvent) {
        this.progressEvent = {
          ...this.progressEvent,
          stage: "canceled",
        };
        this.render();
      }
      return res.canceled;
    } catch (err) {
      if (this.isCurrent(gen, sessionId)) {
        this.canceling = false;
        this.publishError = this.opts.t("pmCloud.result.error", { error: errorToMessage(err) });
        this.render();
      }
      return false;
    }
  }

  // ============================================================================
  // Published Releases Manager
  // ============================================================================

  async refreshReleases(): Promise<void> {
    const target = this.opts.getTarget();
    const gen = this.generation;
    const seq = ++this.releasesReqSeq;
    const sessionId = target?.projectSessionId;
    const canListLocal = Boolean(target && typeof this.opts.bridge.cloudListLocalReceipts === "function");
    const canListRemote = Boolean(
      this.authStatus?.signedIn && typeof this.opts.bridge.cloudListMyReleases === "function",
    );

    if (!canListLocal && !canListRemote) {
      this.releasesLoading = false;
      this.render();
      return;
    }

    this.releasesLoading = true;
    this.releasesError = "";
    this.render();

    const errors: string[] = [];

    const localPromise = canListLocal && target
      ? this.opts.bridge
          .cloudListLocalReceipts!({
            projectId: target.projectId,
            projectSessionId: target.projectSessionId,
          })
          .catch((err) => {
            errors.push(errorToMessage(err));
            return null;
          })
      : Promise.resolve(null);

    const remotePromise = canListRemote
      ? this.opts.bridge
          .cloudListMyReleases!({
            limit: 30,
            ...(this.releasesFilter === "project" && target ? { projectId: target.projectId } : {}),
          })
          .catch((err) => {
            errors.push(errorToMessage(err));
            return null;
          })
      : Promise.resolve(null);

    const projectPointerPromise =
      canListRemote &&
      target &&
      this.releasesFilter === "all"
        ? this.opts.bridge
            .cloudListMyReleases!({
              limit: 30,
              projectId: target.projectId,
            })
            .catch(() => null)
        : Promise.resolve(null);

    const [localRes, remoteRes, projectPointerRes] = await Promise.all([
      localPromise,
      remotePromise,
      projectPointerPromise,
    ]);
    if (!this.isCurrent(gen, sessionId) || seq !== this.releasesReqSeq) return;

    if (localRes) {
      this.localReceipts = [...localRes];
    }
    if (remoteRes) {
      this.cloudReleases = [...remoteRes.items];
      if (this.releasesFilter === "project" && target) {
        const release = this.readProjectPointer(target, remoteRes);
        if (release !== undefined) {
          this.projectPointer = { projectSessionId: target.projectSessionId, release };
          this.syncVisibilityFromPointerIfUntouched(release);
        }
      }
    }
    if (projectPointerRes && target) {
      const release = this.readProjectPointer(target, projectPointerRes);
      if (release !== undefined) {
        this.projectPointer = { projectSessionId: target.projectSessionId, release };
        this.syncVisibilityFromPointerIfUntouched(release);
      }
    }
    if (errors.length > 0) {
      this.releasesError = this.opts.t("pmCloud.releases.loadError", { error: errors[0]! });
    }
    this.releasesLoading = false;
    this.render();
  }

  async toggleReleaseVisibility(item: ManagedCloudReleaseItem): Promise<CloudPublishedRelease | null> {
    if (
      this.mutatingReleaseId ||
      !this.authStatus?.signedIn ||
      item.status !== "active" ||
      typeof this.opts.bridge.cloudUpdateRelease !== "function"
    ) {
      return null;
    }
    const target = this.opts.getTarget();
    const gen = this.generation;
    const sessionId = target?.projectSessionId;
    const nextVisibility: CloudVisibility = item.visibility === "public" ? "unlisted" : "public";
    this.mutatingReleaseId = item.releaseId;
    this.releasesError = "";
    this.render();
    try {
      const updated = await this.opts.bridge.cloudUpdateRelease({
        releaseId: item.releaseId,
        patch: { visibility: nextVisibility },
        ...(target ? { projectId: target.projectId, projectSessionId: target.projectSessionId } : {}),
      });
      if (!this.isCurrent(gen, sessionId)) return null;
      this.applyUpdatedRelease(updated);
      this.opts.showToast?.(this.opts.t("pmCloud.releases.visibilityUpdatedToast"), 2600);
      return updated;
    } catch (err) {
      if (!this.isCurrent(gen, sessionId)) return null;
      const msg = this.opts.t("pmCloud.releases.actionError", { error: errorToMessage(err) });
      this.releasesError = msg;
      this.opts.showToast?.(msg, 3800);
      return null;
    } finally {
      if (this.isCurrent(gen, sessionId)) {
        this.mutatingReleaseId = null;
        this.render();
      }
    }
  }

  async toggleReleaseAllowRemix(item: ManagedCloudReleaseItem): Promise<CloudPublishedRelease | null> {
    if (
      this.mutatingReleaseId ||
      !this.authStatus?.signedIn ||
      item.status !== "active" ||
      typeof this.opts.bridge.cloudUpdateRelease !== "function"
    ) {
      return null;
    }
    const target = this.opts.getTarget();
    const gen = this.generation;
    const sessionId = target?.projectSessionId;
    const nextAllowRemix = !Boolean(item.allowRemix);
    this.mutatingReleaseId = item.releaseId;
    this.releasesError = "";
    this.render();
    try {
      const updated = await this.opts.bridge.cloudUpdateRelease({
        releaseId: item.releaseId,
        patch: { allowRemix: nextAllowRemix },
        ...(target ? { projectId: target.projectId, projectSessionId: target.projectSessionId } : {}),
      });
      if (!this.isCurrent(gen, sessionId)) return null;
      this.applyUpdatedRelease(updated);
      this.opts.showToast?.(this.opts.t("pmCloud.releases.remixUpdatedToast"), 2600);
      return updated;
    } catch (err) {
      if (!this.isCurrent(gen, sessionId)) return null;
      const msg = this.opts.t("pmCloud.releases.actionError", { error: errorToMessage(err) });
      this.releasesError = msg;
      this.opts.showToast?.(msg, 3800);
      return null;
    } finally {
      if (this.isCurrent(gen, sessionId)) {
        this.mutatingReleaseId = null;
        this.render();
      }
    }
  }

  async saveReleaseEdit(releaseId: string): Promise<CloudPublishedRelease | null> {
    if (
      this.mutatingReleaseId ||
      !this.authStatus?.signedIn ||
      typeof this.opts.bridge.cloudUpdateRelease !== "function"
    ) {
      return null;
    }
    const validated = validateUpdateReleaseRequest({
      title: this.editTitleDraft,
      description: this.editDescDraft,
    });
    if (!validated.ok) {
      this.editError = this.opts.t("pmCloud.form.validationGeneric", { error: validated.error.message });
      this.render();
      return null;
    }

    const target = this.opts.getTarget();
    const gen = this.generation;
    const sessionId = target?.projectSessionId;
    this.mutatingReleaseId = releaseId;
    this.editError = "";
    this.releasesError = "";
    this.render();
    try {
      const updated = await this.opts.bridge.cloudUpdateRelease({
        releaseId,
        patch: validated.value,
        ...(target ? { projectId: target.projectId, projectSessionId: target.projectSessionId } : {}),
      });
      if (!this.isCurrent(gen, sessionId)) return null;
      this.applyUpdatedRelease(updated);
      this.editingReleaseId = null;
      this.editTitleDraft = "";
      this.editDescDraft = "";
      this.opts.showToast?.(this.opts.t("pmCloud.releases.updatedToast"), 2600);
      return updated;
    } catch (err) {
      if (!this.isCurrent(gen, sessionId)) return null;
      const msg = this.opts.t("pmCloud.releases.actionError", { error: errorToMessage(err) });
      this.editError = msg;
      this.opts.showToast?.(msg, 3800);
      return null;
    } finally {
      if (this.isCurrent(gen, sessionId)) {
        this.mutatingReleaseId = null;
        this.render();
      }
    }
  }

  async confirmUnpublishRelease(releaseId: string): Promise<boolean> {
    if (
      this.mutatingReleaseId ||
      !this.authStatus?.signedIn ||
      typeof this.opts.bridge.cloudUnpublishRelease !== "function"
    ) {
      return false;
    }
    const target = this.opts.getTarget();
    const gen = this.generation;
    const sessionId = target?.projectSessionId;
    this.mutatingReleaseId = releaseId;
    this.releasesError = "";
    this.render();
    try {
      await this.opts.bridge.cloudUnpublishRelease({
        releaseId,
        ...(target ? { projectId: target.projectId, projectSessionId: target.projectSessionId } : {}),
      });
      if (!this.isCurrent(gen, sessionId)) return false;
      this.confirmingUnpublishId = null;
      if (this.editingReleaseId === releaseId) {
        this.editingReleaseId = null;
      }
      this.cloudReleases = this.cloudReleases.map((item) =>
        item.releaseId === releaseId
          ? { ...item, status: "unpublished_by_author" as const }
          : item,
      );
      if (this.projectPointer?.release?.releaseId === releaseId) {
        this.projectPointer.release = { ...this.projectPointer.release, status: "unpublished_by_author" };
      }
      this.localReceipts = this.localReceipts.map((item) =>
        item.releaseId === releaseId
          ? { ...item, status: "unpublished_by_author" as const }
          : item,
      );
      if (this.lastPublishResult?.release.releaseId === releaseId) {
        this.lastPublishResult = null;
      }
      this.opts.showToast?.(this.opts.t("pmCloud.releases.unpublishedToast"), 3200);
      return true;
    } catch (err) {
      if (!this.isCurrent(gen, sessionId)) return false;
      const msg = this.opts.t("pmCloud.releases.actionError", { error: errorToMessage(err) });
      this.releasesError = msg;
      this.opts.showToast?.(msg, 3800);
      return false;
    } finally {
      if (this.isCurrent(gen, sessionId)) {
        this.mutatingReleaseId = null;
        this.render();
      }
    }
  }

  private applyUpdatedRelease(updated: CloudPublishedRelease): void {
    const existsInCloud = this.cloudReleases.some((item) => item.releaseId === updated.releaseId);
    this.cloudReleases = existsInCloud
      ? this.cloudReleases.map((item) => (item.releaseId === updated.releaseId ? updated : item))
      : [updated, ...this.cloudReleases];
    if (this.projectPointer?.release?.releaseId === updated.releaseId) {
      this.projectPointer.release = updated;
    }
    this.localReceipts = this.localReceipts.map((item) =>
      item.releaseId === updated.releaseId
        ? {
            ...item,
            title: updated.title,
            description: updated.description,
            tags: [...updated.tags],
            visibility: updated.visibility,
            status: updated.status,
            ...(updated.allowRemix !== undefined ? { allowRemix: updated.allowRemix } : {}),
            ...(updated.projectSlug ? { projectSlug: updated.projectSlug } : {}),
            ...(updated.projectUrl ? { projectUrl: updated.projectUrl } : {}),
            updatedAt: updated.updatedAt,
          }
        : item,
    );
    if (this.lastPublishResult?.release.releaseId === updated.releaseId) {
      this.lastPublishResult = {
        ...this.lastPublishResult,
        release: updated,
      };
    }
  }

  // ============================================================================
  // DOM Rendering (100% Safe DOM APIs — Zero raw innerHTML)
  // ============================================================================

  private syncHostVisibility(): void {
    const showLegacy = this.mode === "self-host";
    if (this.opts.legacyHost) {
      this.opts.legacyHost.classList.toggle("hidden", !showLegacy);
    }
    if (this.opts.legacyFooterElements) {
      for (const node of this.opts.legacyFooterElements) {
        node?.classList.toggle("hidden", !showLegacy);
      }
    }
  }

  render(): void {
    const container = this.opts.container;
    if (!container || typeof document === "undefined") return;

    this.syncHostVisibility();

    const modeBarHost = this.opts.modeBar ?? null;
    if (modeBarHost) {
      modeBarHost.replaceChildren(...this.buildModeTabs());
    }

    const children: HTMLElement[] = [];
    if (!modeBarHost) {
      const inlineModeBar = document.createElement("div");
      inlineModeBar.className = "pm-cloud-mode-bar";
      inlineModeBar.setAttribute("role", "tablist");
      inlineModeBar.setAttribute("aria-label", this.opts.t("pmCloud.mode.aria"));
      inlineModeBar.append(...this.buildModeTabs());
      children.push(inlineModeBar);
    }

    if (this.mode === "lan-qr") {
      children.push(this.buildLanQuickCard());
      container.replaceChildren(...children);
      return;
    }

    if (this.mode === "self-host") {
      const notice = document.createElement("div");
      notice.className = "pm-cloud-alert is-info";
      notice.dataset.cloudSection = "self-host-notice";
      const text = document.createElement("span");
      text.textContent = this.opts.t("pmCloud.selfHost.hint");
      notice.appendChild(text);
      children.push(notice);
      container.replaceChildren(...children);
      return;
    }

    // PressMake Cloud mode
    if (!this.hasCloudBridge()) {
      const unavailable = document.createElement("div");
      unavailable.className = "pm-cloud-alert is-warn";
      unavailable.dataset.cloudAlert = "bridge-unavailable";
      unavailable.textContent = this.opts.t("pmCloud.bridgeUnavailable");
      children.push(unavailable);
      container.replaceChildren(...children);
      return;
    }

    children.push(this.buildAuthSection());

    if (this.publishBusy || this.progressEvent) {
      children.push(this.buildProgressSection());
    }

    if (this.lastPublishResult) {
      children.push(this.buildResultCard(this.lastPublishResult));
    }

    children.push(this.buildPublishFormSection());
    children.push(this.buildReleasesSection());

    container.replaceChildren(...children);
  }

  private buildModeTabs(): HTMLElement[] {
    const t = this.opts.t;
    const modes: ReadonlyArray<{
      readonly id: CloudPublishPanelMode;
      readonly title: string;
      readonly sub: string;
    }> = [
      {
        id: "pressmake-cloud",
        title: t("pmCloud.mode.cloud"),
        sub: t("pmCloud.mode.cloudDesc"),
      },
      {
        id: "lan-qr",
        title: t("pmCloud.mode.lan"),
        sub: t("pmCloud.mode.lanDesc"),
      },
      {
        id: "self-host",
        title: t("pmCloud.mode.selfHost"),
        sub: t("pmCloud.mode.selfHostDesc"),
      },
    ];

    return modes.map((entry) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = this.mode === entry.id ? "pm-cloud-mode-tab is-active" : "pm-cloud-mode-tab";
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", this.mode === entry.id ? "true" : "false");
      btn.dataset.cloudMode = entry.id;

      const title = document.createElement("span");
      title.className = "pm-cloud-mode-tab-title";
      title.textContent = entry.title;

      const sub = document.createElement("span");
      sub.className = "pm-cloud-mode-tab-sub";
      sub.textContent = entry.sub;

      btn.append(title, sub);
      btn.addEventListener("click", () => {
        this.setMode(entry.id);
        if (entry.id === "pressmake-cloud") {
          void this.refreshAll();
        }
      });
      return btn;
    });
  }

  private buildLanQuickCard(): HTMLElement {
    const t = this.opts.t;
    const card = document.createElement("section");
    card.className = "pm-cloud-card";
    card.dataset.cloudSection = "lan-quick";

    const title = document.createElement("strong");
    title.className = "pm-cloud-card-title";
    title.textContent = t("pmCloud.lan.title");

    const desc = document.createElement("p");
    desc.className = "pm-cloud-muted";
    desc.textContent = t("pmCloud.lan.desc");

    const hint = document.createElement("p");
    hint.className = "pm-cloud-muted";
    hint.textContent = t("pmCloud.lan.hint");

    const actions = document.createElement("div");
    actions.className = "pm-cloud-actions-row";

    const btnOpen = document.createElement("button");
    btnOpen.type = "button";
    btnOpen.className = "pm-cloud-btn is-primary";
    btnOpen.dataset.cloudAction = "open-lan-share";
    btnOpen.textContent = t("pmCloud.lan.openBtn");
    btnOpen.addEventListener("click", () => {
      this.opts.onOpenLanShare?.();
    });

    const btnBack = document.createElement("button");
    btnBack.type = "button";
    btnBack.className = "pm-cloud-btn";
    btnBack.dataset.cloudAction = "switch-to-cloud";
    btnBack.textContent = t("pmCloud.lan.backToCloud");
    btnBack.addEventListener("click", () => {
      this.setMode("pressmake-cloud");
      void this.refreshAll();
    });

    actions.append(btnOpen, btnBack);
    card.append(title, desc, hint, actions);
    return card;
  }

  private buildAuthSection(): HTMLElement {
    const t = this.opts.t;
    const card = document.createElement("section");
    card.className = "pm-cloud-card";
    card.dataset.cloudSection = "auth";

    if (this.authLoading && !this.authStatus) {
      const loading = document.createElement("p");
      loading.className = "pm-cloud-muted";
      loading.textContent = t("pmCloud.auth.loading");
      card.appendChild(loading);
      return card;
    }

    if (this.authStatus?.signedIn && this.authStatus.user) {
      const user = this.authStatus.user;
      const row = document.createElement("div");
      row.className = "pm-cloud-auth-row";

      const userBox = document.createElement("div");
      userBox.className = "pm-cloud-user-box";

      if (user.avatarUrl && isSafeExternalHttpUrl(user.avatarUrl)) {
        const img = document.createElement("img");
        img.className = "pm-cloud-avatar";
        img.src = user.avatarUrl;
        img.alt = "";
        img.setAttribute("referrerpolicy", "no-referrer");
        userBox.appendChild(img);
      } else {
        const fallback = document.createElement("span");
        fallback.className = "pm-cloud-avatar-fallback";
        fallback.textContent = (user.displayName || user.handle || "?").slice(0, 1).toUpperCase();
        userBox.appendChild(fallback);
      }

      const meta = document.createElement("div");
      meta.className = "pm-cloud-user-meta";

      const nameRow = document.createElement("div");
      nameRow.className = "pm-cloud-user-name-row";

      const nameEl = document.createElement("span");
      nameEl.className = "pm-cloud-user-name";
      nameEl.textContent = user.displayName || user.handle;
      nameRow.appendChild(nameEl);

      const handleEl = document.createElement("span");
      handleEl.className = "pm-cloud-user-handle";
      handleEl.textContent = `@${user.handle}`;
      nameRow.appendChild(handleEl);

      for (const provider of user.providers) {
        const badge = document.createElement("span");
        badge.className = "pm-cloud-pill";
        badge.textContent =
          provider === "github"
            ? t("pmCloud.auth.providerGithub")
            : t("pmCloud.auth.providerEmail");
        nameRow.appendChild(badge);
      }
      meta.appendChild(nameRow);

      if (this.authStatus.quotas) {
        const q = this.authStatus.quotas;
        const quotaEl = document.createElement("span");
        quotaEl.className = "pm-cloud-quota-line";
        quotaEl.dataset.cloudQuota = "true";
        quotaEl.textContent = t("pmCloud.auth.quotaSummary", {
          dailyUsed: q.dailyPublishesUsed,
          dailyLimit: q.dailyPublishesLimit,
          activeUsed: q.activeReleasesUsed,
          activeLimit: q.activeReleasesLimit,
          storageUsed: this.formatBytesValue(q.totalStorageBytesUsed),
          storageLimit: this.formatBytesValue(q.totalStorageBytesLimit),
        });
        meta.appendChild(quotaEl);
      }

      userBox.appendChild(meta);

      const actions = document.createElement("div");
      actions.className = "pm-cloud-actions-row";

      const btnRefresh = document.createElement("button");
      btnRefresh.type = "button";
      btnRefresh.className = "pm-cloud-btn is-compact";
      btnRefresh.dataset.cloudAction = "refresh-auth";
      btnRefresh.disabled = this.authLoading || this.authBusy;
      btnRefresh.textContent = t("pmCloud.auth.refresh");
      btnRefresh.addEventListener("click", () => {
        void this.refreshAll();
      });

      const btnLogout = document.createElement("button");
      btnLogout.type = "button";
      btnLogout.className = "pm-cloud-btn is-compact";
      btnLogout.dataset.cloudAction = "logout";
      btnLogout.disabled = this.authBusy || this.publishBusy;
      btnLogout.textContent = t("pmCloud.auth.logout");
      btnLogout.addEventListener("click", () => {
        void this.logout();
      });

      actions.append(btnRefresh, btnLogout);
      row.append(userBox, actions);
      card.appendChild(row);
    } else {
      // Signed out
      const row = document.createElement("div");
      row.className = "pm-cloud-auth-row";

      const info = document.createElement("div");
      info.className = "pm-cloud-user-meta";

      const title = document.createElement("strong");
      title.className = "pm-cloud-card-title";
      title.textContent = t("pmCloud.auth.signedOutTitle");

      const desc = document.createElement("p");
      desc.className = "pm-cloud-muted";
      desc.textContent = t("pmCloud.auth.signedOutDesc");

      info.append(title, desc);

      const actions = document.createElement("div");
      actions.className = "pm-cloud-actions-row";

      const btnGithub = document.createElement("button");
      btnGithub.type = "button";
      btnGithub.className = "pm-cloud-btn is-primary";
      btnGithub.dataset.cloudAction = "login-github";
      btnGithub.disabled = this.authBusy;
      btnGithub.textContent = this.authBusy
        ? t("pmCloud.auth.startingLogin")
        : t("pmCloud.auth.loginGithub");
      btnGithub.addEventListener("click", () => {
        void this.startBrowserLogin("github");
      });

      const btnEmail = document.createElement("button");
      btnEmail.type = "button";
      btnEmail.className = "pm-cloud-btn";
      btnEmail.dataset.cloudAction = "login-email";
      btnEmail.disabled = this.authBusy;
      btnEmail.textContent = t("pmCloud.auth.loginEmail");
      btnEmail.addEventListener("click", () => {
        void this.startBrowserLogin("email");
      });

      actions.append(btnGithub, btnEmail);
      row.append(info, actions);
      card.appendChild(row);

      if (this.pendingLogin) {
        const pendingBox = document.createElement("div");
        pendingBox.className = "pm-cloud-alert is-info";
        pendingBox.dataset.cloudPendingLogin = "true";

        const pendingText = document.createElement("span");
        pendingText.textContent = this.pendingLogin.result.loopbackListening
          ? `${t("pmCloud.auth.pendingTitle")} ${t("pmCloud.auth.pendingLoopback")}`
          : `${t("pmCloud.auth.pendingTitle")} ${t("pmCloud.auth.pendingManualOnly")}`;

        const pendingActions = document.createElement("div");
        pendingActions.className = "pm-cloud-actions-row";

        if (isSafeExternalHttpUrl(this.pendingLogin.result.authorizeUrl)) {
          const authUrl = this.pendingLogin.result.authorizeUrl;
          const btnReopen = document.createElement("button");
          btnReopen.type = "button";
          btnReopen.className = "pm-cloud-btn is-compact";
          btnReopen.dataset.cloudAction = "reopen-auth-browser";
          btnReopen.textContent = t("pmCloud.auth.reopenBrowser");
          btnReopen.addEventListener("click", () => {
            this.handleOpenExternal(authUrl);
          });
          pendingActions.appendChild(btnReopen);
        }

        const btnCheck = document.createElement("button");
        btnCheck.type = "button";
        btnCheck.className = "pm-cloud-btn is-compact";
        btnCheck.dataset.cloudAction = "check-login-status";
        btnCheck.disabled = this.authLoading || this.authBusy;
        btnCheck.textContent = t("pmCloud.auth.checkStatus");
        btnCheck.addEventListener("click", () => {
          void this.refreshAll();
        });

        const btnCancel = document.createElement("button");
        btnCancel.type = "button";
        btnCancel.className = "pm-cloud-btn is-compact";
        btnCancel.dataset.cloudAction = "cancel-login";
        btnCancel.textContent = t("pmCloud.auth.cancelLogin");
        btnCancel.addEventListener("click", () => {
          this.pendingLogin = null;
          this.manualCodeDraft = "";
          this.manualCodeOpen = false;
          this.authError = "";
          this.render();
        });

        pendingActions.append(btnCheck, btnCancel);
        pendingBox.append(pendingText, pendingActions);
        card.appendChild(pendingBox);
      }

      // Collapsible manual one-time code fallback
      const details = document.createElement("details");
      details.className = "pm-cloud-code-fallback";
      details.dataset.cloudManualFallback = "true";
      details.open = this.manualCodeOpen;
      details.addEventListener("toggle", () => {
        this.manualCodeOpen = details.open;
      });

      const summary = document.createElement("summary");
      summary.textContent = t("pmCloud.auth.manualSummary");

      const body = document.createElement("div");
      body.className = "pm-cloud-code-fallback-body";

      const hint = document.createElement("p");
      hint.className = "pm-cloud-muted";
      hint.textContent = t("pmCloud.auth.manualHint");

      const inputRow = document.createElement("div");
      inputRow.className = "pm-cloud-inline-input-row";

      const codeInput = document.createElement("input");
      codeInput.type = "text";
      codeInput.className = "pm-cloud-input";
      codeInput.autocomplete = "off";
      codeInput.placeholder = t("pmCloud.auth.manualPlaceholder");
      codeInput.value = this.manualCodeDraft;
      codeInput.disabled = this.authBusy;
      codeInput.dataset.cloudInput = "auth-code";
      codeInput.addEventListener("input", () => {
        this.manualCodeDraft = codeInput.value;
      });
      codeInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          void this.completeManualLogin(codeInput.value);
        }
      });

      const btnSubmitCode = document.createElement("button");
      btnSubmitCode.type = "button";
      btnSubmitCode.className = "pm-cloud-btn";
      btnSubmitCode.dataset.cloudAction = "complete-login";
      btnSubmitCode.disabled = this.authBusy;
      btnSubmitCode.textContent = this.authBusy
        ? t("pmCloud.auth.completing")
        : t("pmCloud.auth.manualSubmit");
      btnSubmitCode.addEventListener("click", () => {
        void this.completeManualLogin(codeInput.value);
      });

      inputRow.append(codeInput, btnSubmitCode);
      body.append(hint, inputRow);
      details.append(summary, body);
      card.appendChild(details);
    }

    if (this.authError) {
      const errEl = document.createElement("div");
      errEl.className = "pm-cloud-alert is-fail";
      errEl.setAttribute("role", "alert");
      errEl.dataset.cloudAlert = "auth-error";
      errEl.textContent = this.authError;
      card.appendChild(errEl);
    }

    return card;
  }

  private buildPublishFormSection(): HTMLElement {
    const t = this.opts.t;
    const guard = this.resolveStageGuard();
    const target = guard.kind === "ready" ? guard.target : this.opts.getTarget();
    const support = isCloudEngineSupported(target);
    const hasRevision = Boolean(guard.kind === "ready" && target && target.revision > 0);
    const signedIn = Boolean(this.authStatus?.signedIn);
    const shipCheck = this.resolveEffectiveShipCheck(guard.kind === "ready" ? guard.target : null);
    const existingStable = this.resolveExistingStableProject(target);
    const remixAttribution = this.resolveProjectRemixAttribution(target);
    const formDisabled =
      this.publishBusy ||
      this.stageGuardActionBusy ||
      this.quickFlowBusy ||
      guard.kind !== "ready" ||
      !hasRevision ||
      !support.supported;
    const publishBlockedByShipCheck = shipCheck.required && !shipCheck.canPublish;
    const canVerifyAndPublish =
      guard.kind === "ready" &&
      hasRevision &&
      support.supported &&
      signedIn &&
      publishBlockedByShipCheck &&
      typeof this.opts.onRunFullShipCheck === "function";

    const card = document.createElement("section");
    card.className = "pm-cloud-card";
    card.dataset.cloudSection = "publish-form";

    const head = document.createElement("div");
    head.className = "pm-cloud-card-head";
    const sectionTitle = document.createElement("strong");
    sectionTitle.className = "pm-cloud-card-title";
    sectionTitle.textContent = t("pmCloud.form.sectionTitle");
    head.appendChild(sectionTitle);
    if (target && hasRevision) {
      const verPill = document.createElement("span");
      verPill.className = "pm-cloud-pill";
      verPill.textContent = target.abSide ? `${target.abSide} · v${target.revision}` : `v${target.revision}`;
      head.appendChild(verPill);
    }
    card.appendChild(head);

    if (this.quickFlowBusy) {
      const checking = document.createElement("div");
      checking.className = "pm-cloud-alert is-info";
      checking.dataset.cloudQuickStatus = "checking";
      checking.textContent = t("pmCloud.quick.checking");
      card.appendChild(checking);
    } else if (this.quickFlowBanner) {
      const notice = document.createElement("div");
      notice.className = `pm-cloud-alert is-${this.quickFlowBanner.tone}`;
      notice.dataset.cloudQuickNotice = this.quickFlowBanner.kind;
      notice.textContent = this.quickFlowBanner.message;
      card.appendChild(notice);
    }

    // Shared Stage Target Guard & Preflight banners
    if (guard.kind === "blocked") {
      if (guard.reason === "unsupported_engine") {
        const banner = document.createElement("div");
        banner.className = "pm-cloud-alert is-warn";
        banner.dataset.cloudAlert = "unsupported-engine";
        banner.dataset.cloudStageGuard = "unsupported_engine";

        const msg = document.createElement("span");
        msg.textContent = guard.description;
        banner.appendChild(msg);

        const fallbackBtn = document.createElement("button");
        fallbackBtn.type = "button";
        fallbackBtn.className = "pm-cloud-btn is-compact";
        fallbackBtn.dataset.cloudAction = "open-export-fallback";
        fallbackBtn.dataset.cloudGuardAction = "open-export-fallback";
        fallbackBtn.textContent = t("pmCloud.preflight.openExportFallback");
        fallbackBtn.addEventListener("click", () => {
          void this.runStageGuardAction(guard);
        });
        banner.appendChild(fallbackBtn);
        card.appendChild(banner);
      } else if (!this.opts.getStageGuard && guard.reason === "no_project") {
        const banner = document.createElement("div");
        banner.className = "pm-cloud-alert is-warn";
        banner.dataset.cloudAlert = "no-revision";
        banner.dataset.cloudStageGuard = guard.reason;
        banner.textContent = guard.description;
        card.appendChild(banner);
      } else {
        const guardBox = document.createElement("div");
        guardBox.className = `pm-cloud-alert pm-cloud-stage-guard is-${guard.tone === "error" ? "fail" : guard.tone}`;
        guardBox.dataset.cloudStageGuard = guard.reason;
        if (guard.reason === "no_project" || guard.reason === "blank_project") {
          guardBox.dataset.cloudAlert = "no-revision";
        }

        const guardHead = document.createElement("div");
        guardHead.className = "pm-cloud-stage-guard-head";
        const guardTitle = document.createElement("strong");
        guardTitle.className = "pm-cloud-stage-guard-title";
        guardTitle.textContent = guard.title;
        guardHead.appendChild(guardTitle);
        guardBox.appendChild(guardHead);

        const guardDesc = document.createElement("p");
        guardDesc.className = "pm-cloud-stage-guard-desc";
        guardDesc.textContent = guard.description;
        guardBox.appendChild(guardDesc);

        if (guard.action) {
          const guardActions = document.createElement("div");
          guardActions.className = "pm-cloud-stage-guard-actions";
          const actionBtn = document.createElement("button");
          actionBtn.type = "button";
          actionBtn.className =
            guard.action.id === "save-and-publish" ? "pm-cloud-btn is-primary" : "pm-cloud-btn is-compact";
          actionBtn.dataset.cloudGuardAction = guard.action.id;
          actionBtn.disabled = this.stageGuardActionBusy || this.publishBusy || this.shipCheckBusyLocal;
          actionBtn.textContent =
            this.stageGuardActionBusy && guard.action.id === "save-and-publish"
              ? t("pmCloud.guard.savingBtn", {
                  nextRev: guard.nextRevision ?? (guard.revision ?? 0) + 1,
                })
              : guard.action.label;
          actionBtn.addEventListener("click", () => {
            void this.runStageGuardAction(guard);
          });
          guardActions.appendChild(actionBtn);
          guardBox.appendChild(guardActions);
        }

        card.appendChild(guardBox);
      }

      if (this.stageGuardActionError) {
        const guardErr = document.createElement("div");
        guardErr.className = "pm-cloud-alert is-fail";
        guardErr.setAttribute("role", "alert");
        guardErr.dataset.cloudAlert = "stage-guard-error";
        guardErr.textContent = this.stageGuardActionError;
        card.appendChild(guardErr);
      }
    }

    // Phase 2: In-place pre-publish full ship-check readiness bar (preserves draft & modal)
    if (hasRevision && support.supported && shipCheck.state) {
      const sc = shipCheck.state;
      const toneClass =
        sc.status === "passed"
          ? "is-pass"
          : sc.status === "failed"
            ? "is-fail"
            : "is-warn";
      const scBanner = document.createElement("div");
      scBanner.className = `pm-cloud-alert pm-cloud-ship-check ${toneClass}`;
      scBanner.dataset.cloudShipCheck = sc.status;
      scBanner.dataset.cloudShipCheckKey = sc.revKey;

      const scTextWrap = document.createElement("div");
      scTextWrap.className = "pm-cloud-ship-check-copy";
      const scMain = document.createElement("span");
      scMain.textContent = sc.message;
      scTextWrap.appendChild(scMain);

      if (sc.status === "failed" && sc.reasons && sc.reasons.length > 0) {
        const scDetail = document.createElement("span");
        scDetail.className = "pm-cloud-ship-check-reasons";
        scDetail.textContent = sc.reasons.join(" · ");
        scTextWrap.appendChild(scDetail);
      }
      scBanner.appendChild(scTextWrap);

      if (sc.status !== "passed" && typeof this.opts.onRunFullShipCheck === "function") {
        const btnShip = document.createElement("button");
        btnShip.type = "button";
        btnShip.className = "pm-cloud-btn is-compact";
        btnShip.dataset.cloudAction = "run-ship-check";
        btnShip.disabled = sc.status === "running" || this.shipCheckBusyLocal || this.publishBusy;
        btnShip.textContent =
          sc.status === "running" || this.shipCheckBusyLocal
            ? t("pmCloud.shipCheck.runningBtn")
            : sc.status === "failed"
              ? t("pmCloud.shipCheck.retryBtn")
              : t("pmCloud.shipCheck.runBtn");
        btnShip.addEventListener("click", () => {
          void this.runFullShipCheck();
        });
        scBanner.appendChild(btnShip);
      }
      card.appendChild(scBanner);
    }

    // Phase 2: Existing stable project in-place update banner + reopened canonical QR share details
    if (hasRevision && support.supported && existingStable) {
      const stableBanner = document.createElement("div");
      stableBanner.className = "pm-cloud-stable-banner";
      stableBanner.dataset.cloudStableUpdate = "true";
      stableBanner.dataset.cloudProjectSlug = existingStable.slug;

      const stableHead = document.createElement("div");
      stableHead.className = "pm-cloud-stable-title";
      stableHead.textContent = t("pmCloud.stable.updatingTitle", {
        url: formatUrlHostAndPath(existingStable.projectUrl),
        from: existingStable.latestRevisionNumber,
        to: existingStable.nextRevisionNumber,
      });

      const stableSub = document.createElement("p");
      stableSub.className = "pm-cloud-muted";
      stableSub.textContent = t("pmCloud.stable.updatingHint");

      stableBanner.append(stableHead, stableSub);

      // When reopening publish details for an already-published project, render its exact canonical
      // `/p/<slug>` share link & offline local SVG QR (NEVER falling back to `/g/<releaseId>` QR).
      if (!this.lastPublishResult && isSafeExternalHttpUrl(existingStable.projectUrl)) {
        const reopenedBox = document.createElement("div");
        reopenedBox.className = "pm-cloud-result-main";
        reopenedBox.dataset.cloudReopenedShare = "true";

        const qrPair = this.resolveValidatedQrPairForUrl(existingStable.projectUrl);

        if (qrPair) {
          const qrWrap = document.createElement("div");
          qrWrap.className = "pm-cloud-qr-wrap";
          const qrImg = document.createElement("img");
          qrImg.className = "pm-cloud-result-qr";
          qrImg.alt = t("pmCloud.result.scanPhone");
          qrImg.dataset.cloudQrUrl = qrPair.canonicalUrl;
          qrImg.src = this.formatQrUrl(qrPair.qrSvg);
          const qrLabel = document.createElement("span");
          qrLabel.className = "pm-cloud-muted";
          qrLabel.textContent = t("pmCloud.result.scanPhone");
          qrWrap.append(qrImg, qrLabel);
          reopenedBox.appendChild(qrWrap);
        }

        const shareInfo = document.createElement("div");
        shareInfo.className = "pm-cloud-result-info";

        const urlCode = document.createElement("code");
        urlCode.className = "pm-cloud-result-url";
        urlCode.dataset.cloudReopenedPrimaryUrl = existingStable.projectUrl;
        urlCode.textContent = existingStable.projectUrl;
        shareInfo.appendChild(urlCode);

        const shareActions = document.createElement("div");
        shareActions.className = "pm-cloud-actions-row";

        const btnCopyStable = document.createElement("button");
        btnCopyStable.type = "button";
        btnCopyStable.className = "pm-cloud-btn is-compact";
        btnCopyStable.dataset.cloudAction = "stable-copy-link";
        btnCopyStable.textContent = t("pmCloud.result.copyPlayable");
        btnCopyStable.addEventListener("click", () => {
          this.handleCopy(existingStable.projectUrl, t("pmCloud.result.stableUrlLabel"));
        });
        shareActions.appendChild(btnCopyStable);

        if (!qrPair) {
          const btnRetryQr = document.createElement("button");
          btnRetryQr.type = "button";
          btnRetryQr.className = "pm-cloud-btn is-compact";
          btnRetryQr.dataset.cloudAction = "stable-retry-qr";
          btnRetryQr.textContent = t("pmCloud.result.retryQr");
          btnRetryQr.addEventListener("click", () => {
            this.retryQrForUrl(existingStable.projectUrl);
          });
          shareActions.appendChild(btnRetryQr);
        }

        shareInfo.appendChild(shareActions);
        reopenedBox.appendChild(shareInfo);
        stableBanner.appendChild(reopenedBox);
      }

      card.appendChild(stableBanner);
    }

    // Phase 2: Read-only Remix attribution lineage notice when project was remixed
    if (remixAttribution) {
      const attrBox = document.createElement("div");
      attrBox.className = "pm-cloud-attribution-banner";
      attrBox.dataset.cloudRemixAttribution = "true";
      attrBox.dataset.remixedFromReleaseId = remixAttribution.remixedFromReleaseId;

      const attrTitle = document.createElement("span");
      attrTitle.className = "pm-cloud-attribution-title";
      attrTitle.textContent = t("pmCloud.remix.attributionReadonly", {
        handle: remixAttribution.remixedFromAuthorHandle,
        title: remixAttribution.remixedFromTitle,
      });

      const attrSub = document.createElement("span");
      attrSub.className = "pm-cloud-muted";
      attrSub.textContent = t("pmCloud.remix.attributionNote");

      attrBox.append(attrTitle, attrSub);
      card.appendChild(attrBox);
    }

    // Visibility two-option cards
    const visField = document.createElement("div");
    visField.className = "pm-cloud-field";
    const visLabel = document.createElement("span");
    visLabel.className = "pm-cloud-label";
    visLabel.textContent = t("pmCloud.form.visibilityLabel");

    const visGrid = document.createElement("div");
    visGrid.className = "pm-cloud-visibility-grid";
    visGrid.setAttribute("role", "radiogroup");
    visGrid.setAttribute("aria-label", t("pmCloud.form.visibilityLabel"));

    const visOptions: ReadonlyArray<{
      readonly id: CloudVisibility;
      readonly title: string;
      readonly badge: string;
      readonly desc: string;
    }> = [
      {
        id: "unlisted",
        title: t("pmCloud.form.unlistedTitle"),
        badge: t("pmCloud.form.unlistedBadge"),
        desc: t("pmCloud.form.unlistedDesc"),
      },
      {
        id: "public",
        title: t("pmCloud.form.publicTitle"),
        badge: t("pmCloud.form.publicBadge"),
        desc: t("pmCloud.form.publicDesc"),
      },
    ];

    for (const opt of visOptions) {
      const selected = this.visibility === opt.id;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = selected ? "pm-cloud-vis-card is-selected" : "pm-cloud-vis-card";
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", selected ? "true" : "false");
      btn.dataset.cloudVisibility = opt.id;
      btn.disabled = formDisabled;

      const visHead = document.createElement("div");
      visHead.className = "pm-cloud-vis-head";

      const titleEl = document.createElement("span");
      titleEl.className = "pm-cloud-vis-title";
      titleEl.textContent = opt.title;

      const badgeEl = document.createElement("span");
      badgeEl.className = opt.id === "public" ? "pm-cloud-pill is-public" : "pm-cloud-pill is-unlisted";
      badgeEl.textContent = opt.badge;

      visHead.append(titleEl, badgeEl);

      const descEl = document.createElement("span");
      descEl.className = "pm-cloud-vis-desc";
      descEl.textContent = opt.desc;

      btn.append(visHead, descEl);
      btn.addEventListener("click", () => {
        if (this.visibility === opt.id) return;
        this.visibility = opt.id;
        this.visibilityTouchedByUser = true;
        this.persistActiveDraft();
        this.render();
      });
      visGrid.appendChild(btn);
    }

    visField.append(visLabel, visGrid);
    card.appendChild(visField);

    // Title input
    const titleField = document.createElement("label");
    titleField.className = "pm-cloud-field";
    const titleHead = document.createElement("div");
    titleHead.className = "pm-cloud-field-head";
    const titleLabel = document.createElement("span");
    titleLabel.className = "pm-cloud-label";
    titleLabel.textContent = t("pmCloud.form.titleLabel");
    const titleCounter = document.createElement("span");
    titleCounter.className =
      this.title.trim().length > CLOUD_LIMITS.maxTitleLength
        ? "pm-cloud-counter is-over"
        : "pm-cloud-counter";
    titleCounter.dataset.cloudCounter = "title";
    titleCounter.textContent = `${this.title.trim().length} / ${CLOUD_LIMITS.maxTitleLength}`;
    titleHead.append(titleLabel, titleCounter);

    const titleInput = document.createElement("input");
    titleInput.type = "text";
    titleInput.className = "pm-cloud-input";
    titleInput.maxLength = CLOUD_LIMITS.maxTitleLength + 20;
    titleInput.placeholder = t("pmCloud.form.titlePlaceholder");
    titleInput.value = this.title;
    titleInput.disabled = formDisabled;
    titleInput.dataset.cloudInput = "title";
    titleInput.addEventListener("input", () => {
      this.title = titleInput.value;
      this.persistActiveDraft();
      const len = this.title.trim().length;
      titleCounter.textContent = `${len} / ${CLOUD_LIMITS.maxTitleLength}`;
      titleCounter.classList.toggle("is-over", len > CLOUD_LIMITS.maxTitleLength);
    });
    titleField.append(titleHead, titleInput);
    card.appendChild(titleField);

    // Phase 2: Optional custom stable slug input for first-time publish
    if (!existingStable && target) {
      const slugField = document.createElement("label");
      slugField.className = "pm-cloud-field";
      const slugHead = document.createElement("div");
      slugHead.className = "pm-cloud-field-head";
      const slugLabel = document.createElement("span");
      slugLabel.className = "pm-cloud-label";
      slugLabel.textContent = t("pmCloud.stable.slugLabel");
      slugHead.appendChild(slugLabel);

      const slugRow = document.createElement("div");
      slugRow.className = "pm-cloud-slug-row";
      const portalHost = (() => {
        try {
          return new URL(this.authStatus?.portalOrigin || DEFAULT_PORTAL_ORIGIN).host;
        } catch {
          return "play.bigsmart.cc";
        }
      })();
      const slugPrefix = document.createElement("span");
      slugPrefix.className = "pm-cloud-slug-prefix";
      slugPrefix.textContent = `${portalHost}/p/`;

      const slugInput = document.createElement("input");
      slugInput.type = "text";
      slugInput.className = "pm-cloud-input pm-cloud-slug-input";
      slugInput.maxLength = CLOUD_LIMITS.maxProjectSlugLength;
      slugInput.placeholder = formatProjectSlugCandidate(this.title || target.projectName);
      slugInput.value = this.projectSlug;
      slugInput.disabled = formDisabled;
      slugInput.dataset.cloudInput = "project-slug";
      slugInput.addEventListener("input", () => {
        this.projectSlug = slugInput.value;
        this.persistActiveDraft();
      });

      slugRow.append(slugPrefix, slugInput);

      const slugHint = document.createElement("p");
      slugHint.className = "pm-cloud-muted";
      slugHint.textContent = t("pmCloud.stable.slugHint");

      slugField.append(slugHead, slugRow, slugHint);
      card.appendChild(slugField);
    }

    // Description textarea
    const descField = document.createElement("label");
    descField.className = "pm-cloud-field";
    const descHead = document.createElement("div");
    descHead.className = "pm-cloud-field-head";
    const descLabel = document.createElement("span");
    descLabel.className = "pm-cloud-label";
    descLabel.textContent = t("pmCloud.form.descLabel");
    const descCounter = document.createElement("span");
    descCounter.className =
      this.description.length > CLOUD_LIMITS.maxDescriptionLength
        ? "pm-cloud-counter is-over"
        : "pm-cloud-counter";
    descCounter.dataset.cloudCounter = "description";
    descCounter.textContent = `${this.description.length} / ${CLOUD_LIMITS.maxDescriptionLength}`;
    descHead.append(descLabel, descCounter);

    const descTextarea = document.createElement("textarea");
    descTextarea.className = "pm-cloud-textarea";
    descTextarea.rows = 3;
    descTextarea.placeholder = t("pmCloud.form.descPlaceholder");
    descTextarea.value = this.description;
    descTextarea.disabled = formDisabled;
    descTextarea.dataset.cloudInput = "description";
    descTextarea.addEventListener("input", () => {
      this.description = descTextarea.value;
      this.persistActiveDraft();
      const len = this.description.length;
      descCounter.textContent = `${len} / ${CLOUD_LIMITS.maxDescriptionLength}`;
      descCounter.classList.toggle("is-over", len > CLOUD_LIMITS.maxDescriptionLength);
    });
    descField.append(descHead, descTextarea);
    card.appendChild(descField);

    // Tags chip editor
    const tagsField = document.createElement("div");
    tagsField.className = "pm-cloud-field";
    const tagsHead = document.createElement("div");
    tagsHead.className = "pm-cloud-field-head";
    const tagsLabel = document.createElement("span");
    tagsLabel.className = "pm-cloud-label";
    tagsLabel.textContent = t("pmCloud.form.tagsLabel");
    const tagsCount = document.createElement("span");
    tagsCount.className = "pm-cloud-counter";
    tagsCount.dataset.cloudCounter = "tags";
    tagsCount.textContent = t("pmCloud.form.tagsCount", {
      count: this.tags.length,
      max: CLOUD_LIMITS.maxTagsPerRelease,
    });
    tagsHead.append(tagsLabel, tagsCount);
    tagsField.appendChild(tagsHead);

    if (this.tags.length > 0) {
      const chipsWrap = document.createElement("div");
      chipsWrap.className = "pm-cloud-tags-chips";
      chipsWrap.dataset.cloudTagsList = "true";
      for (const tag of this.tags) {
        const chip = document.createElement("span");
        chip.className = "pm-cloud-tag-chip";
        chip.dataset.cloudTag = tag;

        const textSpan = document.createElement("span");
        textSpan.textContent = tag;

        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "pm-cloud-tag-remove";
        removeBtn.dataset.cloudRemoveTag = tag;
        removeBtn.disabled = formDisabled;
        removeBtn.setAttribute("aria-label", t("pmCloud.form.tagRemoveAria", { tag }));
        removeBtn.textContent = "×";
        removeBtn.addEventListener("click", () => {
          this.removeTag(tag);
        });

        chip.append(textSpan, removeBtn);
        chipsWrap.appendChild(chip);
      }
      tagsField.appendChild(chipsWrap);
    }

    const tagRow = document.createElement("div");
    tagRow.className = "pm-cloud-inline-input-row";
    const tagInput = document.createElement("input");
    tagInput.type = "text";
    tagInput.className = "pm-cloud-input";
    tagInput.maxLength = CLOUD_LIMITS.maxTagLength + 8;
    tagInput.placeholder = t("pmCloud.form.tagsPlaceholder");
    tagInput.value = this.tagDraft;
    tagInput.disabled = formDisabled;
    tagInput.dataset.cloudInput = "tag";
    tagInput.addEventListener("input", () => {
      this.tagDraft = tagInput.value;
      this.persistActiveDraft();
    });
    tagInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === ",") {
        ev.preventDefault();
        this.addTag(tagInput.value);
      }
    });

    const btnAddTag = document.createElement("button");
    btnAddTag.type = "button";
    btnAddTag.className = "pm-cloud-btn";
    btnAddTag.dataset.cloudAction = "add-tag";
    btnAddTag.disabled = formDisabled;
    btnAddTag.textContent = t("pmCloud.form.tagsAdd");
    btnAddTag.addEventListener("click", () => {
      this.addTag(tagInput.value);
    });
    tagRow.append(tagInput, btnAddTag);
    tagsField.appendChild(tagRow);

    if (this.tagError) {
      const tagErr = document.createElement("div");
      tagErr.className = "pm-cloud-alert is-fail";
      tagErr.setAttribute("role", "alert");
      tagErr.dataset.cloudAlert = "tag-error";
      tagErr.textContent = this.tagError;
      tagsField.appendChild(tagErr);
    }
    card.appendChild(tagsField);

    // Cover toggle, 16:9 preview & one-click clean HD capture (without closing modal)
    const coverRow = document.createElement("div");
    coverRow.className = "pm-cloud-cover-row";

    const coverLeft = document.createElement("div");
    coverLeft.className = "pm-cloud-cover-left";

    const coverLabel = document.createElement("label");
    coverLabel.className = "pm-cloud-checkbox-label";
    const coverCheck = document.createElement("input");
    coverCheck.type = "checkbox";
    coverCheck.checked = this.includeCover;
    coverCheck.disabled = formDisabled;
    coverCheck.dataset.cloudInput = "include-cover";
    coverCheck.addEventListener("change", () => {
      this.includeCover = coverCheck.checked;
      this.persistActiveDraft();
    });
    const coverText = document.createElement("span");
    coverText.textContent = t("pmCloud.form.coverToggle");
    coverLabel.append(coverCheck, coverText);

    const effectiveCoverSrc = isSafeCoverPreviewSrc(this.coverDataUrl)
      ? this.coverDataUrl!
      : isSafeCoverPreviewSrc(target?.coverDataUrl)
        ? target!.coverDataUrl!
        : null;
    const hasPreviewImg = effectiveCoverSrc !== null;
    const coverHint = document.createElement("p");
    coverHint.className = "pm-cloud-muted";
    coverHint.textContent =
      hasPreviewImg || target?.hasCover
        ? t("pmCloud.form.coverAttachedHint")
        : t("pmCloud.form.coverMissingHint");

    coverLeft.append(coverLabel, coverHint);

    if (this.coverMeta) {
      const metaRow = document.createElement("div");
      metaRow.className = "pm-cloud-cover-meta-row";
      metaRow.dataset.cloudCoverMeta = "true";

      const modeBadge = document.createElement("span");
      modeBadge.className =
        this.coverMeta.captureMode === "clean_hudless"
          ? "pm-cloud-pill is-active"
          : "pm-cloud-pill";
      modeBadge.dataset.cloudCoverMode = this.coverMeta.captureMode;
      modeBadge.textContent =
        this.coverMeta.captureMode === "clean_hudless"
          ? t("pmCloud.cover.modeCleanHudless")
          : this.coverMeta.captureMode === "stage_fallback"
            ? t("pmCloud.cover.modeStageFallback")
            : t("pmCloud.cover.modeCustomUpload");

      const resText = document.createElement("span");
      resText.className = "pm-cloud-cover-res";
      resText.dataset.cloudCoverResolution = `${this.coverMeta.width}x${this.coverMeta.height}`;
      resText.textContent = t("pmCloud.cover.resolutionMeta", {
        width: this.coverMeta.width,
        height: this.coverMeta.height,
        bytes: this.formatBytesValue(this.coverMeta.bytes),
      });

      metaRow.append(modeBadge, resText);
      coverLeft.appendChild(metaRow);
    }

    if (this.coverCaptureError) {
      const coverErr = document.createElement("div");
      coverErr.className = "pm-cloud-alert is-fail";
      coverErr.dataset.cloudAlert = "cover-error";
      coverErr.textContent = this.coverCaptureError;
      coverLeft.appendChild(coverErr);
    }

    coverRow.appendChild(coverLeft);

    const coverRight = document.createElement("div");
    coverRight.className = "pm-cloud-cover-right";

    if (hasPreviewImg && effectiveCoverSrc) {
      const thumbFrame = document.createElement("div");
      thumbFrame.className = "pm-cloud-cover-frame";
      const thumb = document.createElement("img");
      thumb.className = "pm-cloud-cover-thumb";
      thumb.src = effectiveCoverSrc;
      thumb.alt = "";
      thumbFrame.appendChild(thumb);
      coverRight.appendChild(thumbFrame);
    }

    if (typeof this.opts.onCaptureCleanCover === "function") {
      const btnCaptureHd = document.createElement("button");
      btnCaptureHd.type = "button";
      btnCaptureHd.className = "pm-cloud-btn is-compact";
      btnCaptureHd.dataset.cloudAction = "capture-clean-cover";
      btnCaptureHd.disabled = this.publishBusy || this.capturingCover || !target;
      btnCaptureHd.textContent = this.capturingCover
        ? t("pmCloud.cover.capturingBtn")
        : t("pmCloud.cover.captureHdBtn");
      btnCaptureHd.addEventListener("click", () => {
        void this.captureCleanCover();
      });
      coverRight.appendChild(btnCaptureHd);
    } else if (!hasPreviewImg && this.opts.onCaptureCover) {
      const btnCapture = document.createElement("button");
      btnCapture.type = "button";
      btnCapture.className = "pm-cloud-btn is-compact";
      btnCapture.dataset.cloudAction = "capture-cover";
      btnCapture.disabled = this.publishBusy;
      btnCapture.textContent = t("pmCloud.form.coverCaptureBtn");
      btnCapture.addEventListener("click", () => {
        this.opts.onCaptureCover?.();
      });
      coverRight.appendChild(btnCapture);
    }

    if (coverRight.children.length > 0) {
      coverRow.appendChild(coverRight);
    }
    card.appendChild(coverRow);

    // Phase 2: Opt-in Remix toggle (strictly unchecked by default)
    const remixRow = document.createElement("div");
    remixRow.className = "pm-cloud-remix-row";
    const remixLabel = document.createElement("label");
    remixLabel.className = "pm-cloud-checkbox-label";
    const remixCheck = document.createElement("input");
    remixCheck.type = "checkbox";
    remixCheck.checked = this.allowRemix;
    remixCheck.disabled = formDisabled;
    remixCheck.dataset.cloudInput = "allow-remix";
    remixCheck.addEventListener("change", () => {
      this.allowRemix = remixCheck.checked;
      this.persistActiveDraft();
    });
    const remixText = document.createElement("span");
    remixText.textContent = t("pmCloud.remix.optInLabel");
    remixLabel.append(remixCheck, remixText);

    const remixHint = document.createElement("p");
    remixHint.className = "pm-cloud-muted";
    remixHint.textContent = t("pmCloud.remix.optInHint");

    remixRow.append(remixLabel, remixHint);
    card.appendChild(remixRow);

    if (this.formError || this.publishError) {
      const errBanner = document.createElement("div");
      errBanner.className = "pm-cloud-alert is-fail";
      errBanner.setAttribute("role", "alert");
      errBanner.dataset.cloudAlert = "form-error";
      errBanner.textContent = this.formError || this.publishError;
      card.appendChild(errBanner);
    }

    // Form footer & primary publish CTA
    const foot = document.createElement("div");
    foot.className = "pm-cloud-form-foot";

    const footHint = document.createElement("span");
    footHint.className = "pm-cloud-muted";
    footHint.textContent = !signedIn
      ? t("pmCloud.form.signInFirstHint")
      : publishBlockedByShipCheck
        ? t("pmCloud.shipCheck.blockedError")
        : this.visibility === "public"
          ? t("pmCloud.form.publicDesc")
          : t("pmCloud.form.unlistedDesc");

    const footActions = document.createElement("div");
    footActions.className = "pm-cloud-form-foot-actions";

    const isUpdateTarget = Boolean((target && this.getProjectPointer(target)) || existingStable);

    if (canVerifyAndPublish) {
      const btnVerifyAndPublish = document.createElement("button");
      btnVerifyAndPublish.type = "button";
      btnVerifyAndPublish.className = "pm-cloud-btn is-primary";
      btnVerifyAndPublish.dataset.cloudAction = "verify-and-publish";
      btnVerifyAndPublish.disabled =
        formDisabled ||
        !signedIn ||
        this.shipCheckBusyLocal ||
        shipCheck.state?.status === "running";
      btnVerifyAndPublish.textContent =
        this.verifyThenPublishInFlight || this.shipCheckBusyLocal || shipCheck.state?.status === "running"
          ? t("pmCloud.shipCheck.verifyingAndPublishingBtn")
          : t(isUpdateTarget ? "pmCloud.shipCheck.verifyAndUpdateBtn" : "pmCloud.shipCheck.verifyAndPublishBtn");
      btnVerifyAndPublish.addEventListener("click", () => {
        void this.verifyAndPublish();
      });
      footActions.appendChild(btnVerifyAndPublish);
    }

    const btnPublish = document.createElement("button");
    btnPublish.type = "button";
    btnPublish.className = canVerifyAndPublish ? "pm-cloud-btn" : "pm-cloud-btn is-primary";
    btnPublish.dataset.cloudAction = "publish";
    btnPublish.disabled = formDisabled || !signedIn || publishBlockedByShipCheck;
    btnPublish.textContent = this.publishBusy
      ? t("pmCloud.form.publishingBtn")
      : t(isUpdateTarget ? "pmCloud.form.updatePlayable" : "pmCloud.form.publishPlayable");
    btnPublish.addEventListener("click", () => {
      void this.publish();
    });
    footActions.appendChild(btnPublish);

    foot.append(footHint, footActions);
    card.appendChild(foot);

    return card;
  }

  private buildProgressSection(): HTMLElement {
    const t = this.opts.t;
    const ev = this.progressEvent;
    const stage: CloudUploadStage = ev?.stage ?? "preflight";
    const pct = formatCloudUploadPercent(ev);
    const activeStepIdx = getStageStepIndex(stage);

    const card = document.createElement("section");
    card.className = "pm-cloud-card";
    card.dataset.cloudSection = "progress";

    const head = document.createElement("div");
    head.className = "pm-cloud-card-head";

    const title = document.createElement("strong");
    title.className = "pm-cloud-card-title";
    title.textContent = t(`pmCloud.stage.${stage}` as I18nKey);

    const btnCancel = document.createElement("button");
    btnCancel.type = "button";
    btnCancel.className = "pm-cloud-btn is-compact";
    btnCancel.dataset.cloudAction = "cancel-publish";
    btnCancel.disabled = !this.publishBusy || this.canceling;
    btnCancel.textContent = this.canceling
      ? t("pmCloud.progress.canceling")
      : t("pmCloud.progress.cancel");
    btnCancel.addEventListener("click", () => {
      void this.cancelPublish();
    });

    head.append(title, btnCancel);
    card.appendChild(head);

    // 5-stage stepper
    const stepsWrap = document.createElement("div");
    stepsWrap.className = "pm-cloud-progress-steps";
    const stepKeys: readonly I18nKey[] = [
      "pmCloud.progress.stepCheck",
      "pmCloud.progress.stepPrepare",
      "pmCloud.progress.stepCover",
      "pmCloud.progress.stepUpload",
      "pmCloud.progress.stepCommit",
    ];
    stepKeys.forEach((key, idx) => {
      const pill = document.createElement("span");
      const cls =
        stage === "done" || idx < activeStepIdx
          ? "pm-cloud-step is-done"
          : idx === activeStepIdx
            ? "pm-cloud-step is-active"
            : "pm-cloud-step";
      pill.className = cls;
      pill.textContent = t(key);
      stepsWrap.appendChild(pill);
    });
    card.appendChild(stepsWrap);

    // Progress bar
    const track = document.createElement("div");
    track.className = "pm-cloud-progress-track";
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", "100");
    track.setAttribute("aria-valuenow", String(pct));

    const fill = document.createElement("div");
    fill.className = "pm-cloud-progress-fill";
    fill.style.width = `${pct}%`;
    track.appendChild(fill);
    card.appendChild(track);

    // Progress metadata
    const meta = document.createElement("div");
    meta.className = "pm-cloud-progress-meta";

    const leftMeta = document.createElement("span");
    const parts: string[] = [`${pct}%`];
    if (ev && ev.totalFiles > 0) {
      parts.push(
        t("pmCloud.progress.filesCount", {
          completed: ev.completedFiles,
          total: ev.totalFiles,
        }),
      );
    }
    if (ev && ev.totalBytes > 0) {
      parts.push(`${this.formatBytesValue(ev.uploadedBytes)} / ${this.formatBytesValue(ev.totalBytes)}`);
    }
    leftMeta.textContent = parts.join(" · ");
    meta.appendChild(leftMeta);

    if (ev?.currentFilePath) {
      const fileEl = document.createElement("span");
      fileEl.className = "pm-cloud-mono";
      fileEl.textContent = ev.currentFilePath;
      meta.appendChild(fileEl);
    }
    card.appendChild(meta);

    return card;
  }

  private buildResultCard(result: CloudDesktopPublishResult): HTMLElement {
    const t = this.opts.t;
    const { release, receipt } = result;
    const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin ?? receipt.portalOrigin);
    const rawStableUrl = result.projectUrl ?? release.projectUrl ?? receipt.projectUrl;
    const hasStableUrl = Boolean(
      rawStableUrl &&
        isSafeExternalHttpUrl(rawStableUrl) &&
        isAllowedCloudProjectUrl(rawStableUrl, originConfig, release.projectSlug ?? receipt.projectSlug),
    );
    const primaryUrl = hasStableUrl ? rawStableUrl! : release.playUrl;
    const isUpdatedRelease = Boolean(release.previousReleaseId || receipt.previousReleaseId);

    // Strictly bind QR SVG to the exact displayed canonical share URL.
    // NEVER fall back to `/g/<releaseId>` `result.qrSvg` or `receipt.qrSvg` when displaying `/p/<slug>`.
    const primaryQrPair = hasStableUrl || isAllowedCloudPlayUrl(primaryUrl, originConfig, release.releaseId)
      ? this.resolveValidatedQrPairForUrl(primaryUrl)
      : null;

    const card = document.createElement("section");
    card.className = "pm-cloud-card pm-cloud-result-card";
    card.dataset.cloudSection = "result";

    const head = document.createElement("div");
    head.className = "pm-cloud-card-head";

    const title = document.createElement("strong");
    title.className = "pm-cloud-card-title";
    title.textContent = t(
      this.lastPublishReused
        ? "pmCloud.quick.reusedTitle"
        : isUpdatedRelease
          ? "pmCloud.result.updatedPlayable"
          : "pmCloud.result.title",
    );

    const badges = document.createElement("div");
    badges.className = "pm-cloud-actions-row";

    const visPill = document.createElement("span");
    visPill.className =
      release.visibility === "public" ? "pm-cloud-pill is-public" : "pm-cloud-pill is-unlisted";
    visPill.dataset.cloudResultVisibility = release.visibility;
    visPill.textContent =
      release.visibility === "public" ? t("pmCloud.badge.public") : t("pmCloud.badge.unlisted");

    const verPill = document.createElement("span");
    verPill.className = "pm-cloud-pill is-active";
    verPill.dataset.cloudResultVersion = String(release.revisionNumber ?? receipt.revision);
    verPill.textContent = `v${release.revisionNumber ?? receipt.revision}`;

    badges.append(visPill, verPill);

    if (release.allowRemix === true) {
      const remixPill = document.createElement("span");
      remixPill.className = "pm-cloud-pill";
      remixPill.dataset.cloudResultRemix = "true";
      remixPill.textContent = t("pmCloud.badge.remixOn");
      badges.appendChild(remixPill);
    }

    head.append(title, badges);
    card.appendChild(head);

    if (this.lastPublishReused) {
      const reusedBanner = document.createElement("div");
      reusedBanner.className = "pm-cloud-alert is-pass";
      reusedBanner.dataset.cloudResultReused = "true";
      reusedBanner.textContent = t("pmCloud.quick.reusedNotice", { localRev: receipt.revision });
      card.appendChild(reusedBanner);
    }

    const main = document.createElement("div");
    main.className = "pm-cloud-result-main";

    if (primaryQrPair) {
      const qrWrap = document.createElement("div");
      qrWrap.className = "pm-cloud-qr-wrap";
      const qrImg = document.createElement("img");
      qrImg.className = "pm-cloud-result-qr";
      qrImg.alt = t("pmCloud.result.scanPhone");
      qrImg.dataset.cloudQrUrl = primaryQrPair.canonicalUrl;
      qrImg.src = this.formatQrUrl(primaryQrPair.qrSvg);
      const qrCaption = document.createElement("span");
      qrCaption.className = "pm-cloud-muted";
      qrCaption.textContent = t("pmCloud.result.scanPhone");
      qrWrap.append(qrImg, qrCaption);
      main.appendChild(qrWrap);
    }

    const info = document.createElement("div");
    info.className = "pm-cloud-result-info";

    if (hasStableUrl) {
      const stableLabel = document.createElement("span");
      stableLabel.className = "pm-cloud-result-url-label";
      stableLabel.textContent = t("pmCloud.result.stableUrlTitle");
      info.appendChild(stableLabel);
    }

    const urlCode = document.createElement("code");
    urlCode.className = "pm-cloud-result-url";
    urlCode.dataset.cloudResultPrimaryUrl = primaryUrl;
    urlCode.textContent = primaryUrl;
    info.appendChild(urlCode);

    const actions = document.createElement("div");
    actions.className = "pm-cloud-actions-row";

    const btnCopyLink = document.createElement("button");
    btnCopyLink.type = "button";
    btnCopyLink.className = "pm-cloud-btn is-primary";
    btnCopyLink.dataset.cloudAction = "result-copy-link";
    btnCopyLink.textContent = t("pmCloud.result.copyPlayable");
    btnCopyLink.addEventListener("click", () => {
      this.handleCopy(
        primaryUrl,
        hasStableUrl ? t("pmCloud.result.stableUrlLabel") : t("pmCloud.result.playUrlLabel"),
      );
    });
    actions.appendChild(btnCopyLink);

    if (!primaryQrPair && isSafeExternalHttpUrl(primaryUrl)) {
      const btnRetryQr = document.createElement("button");
      btnRetryQr.type = "button";
      btnRetryQr.className = "pm-cloud-btn";
      btnRetryQr.dataset.cloudAction = "result-retry-qr";
      btnRetryQr.textContent = t("pmCloud.result.retryQr");
      btnRetryQr.addEventListener("click", () => {
        this.retryQrForUrl(primaryUrl);
      });
      actions.appendChild(btnRetryQr);
    }

    const shareCopy = t("pmCloud.result.shareCopyTemplate", {
      title: release.title,
      url: primaryUrl,
    });
    const btnCopyShare = document.createElement("button");
    btnCopyShare.type = "button";
    btnCopyShare.className = "pm-cloud-btn";
    btnCopyShare.dataset.cloudAction = "result-copy-share";
    btnCopyShare.textContent = t("pmCloud.result.copyShare");
    btnCopyShare.addEventListener("click", () => {
      this.handleCopy(shareCopy, t("pmCloud.result.shareCopyLabel"));
    });
    actions.appendChild(btnCopyShare);

    if (isSafeExternalHttpUrl(primaryUrl)) {
      const btnOpen = document.createElement("button");
      btnOpen.type = "button";
      btnOpen.className = "pm-cloud-btn";
      btnOpen.dataset.cloudAction = "result-open-play";
      btnOpen.textContent = t("pmCloud.result.openPlay");
      btnOpen.addEventListener("click", () => {
        this.handleOpenExternal(primaryUrl);
      });
      actions.appendChild(btnOpen);
    }

    info.appendChild(actions);

    // Historical fixed version link tucked cleanly under version details (no raw releaseId jargon)
    if (hasStableUrl && release.playUrl && release.playUrl !== primaryUrl) {
      const verLinkDetails = document.createElement("details");
      verLinkDetails.className = "pm-cloud-result-secondary-link";
      verLinkDetails.dataset.cloudResultVersionLink = release.playUrl;

      const verLinkSummary = document.createElement("summary");
      verLinkSummary.className = "pm-cloud-result-url-label";
      verLinkSummary.textContent = t("pmCloud.result.versionDetails");

      const verLinkInline = document.createElement("div");
      verLinkInline.className = "pm-cloud-result-secondary-row";

      const verUrlCode = document.createElement("code");
      verUrlCode.className = "pm-cloud-mono";
      verUrlCode.textContent = release.playUrl;

      const btnCopyVer = document.createElement("button");
      btnCopyVer.type = "button";
      btnCopyVer.className = "pm-cloud-btn is-compact";
      btnCopyVer.dataset.cloudAction = "result-copy-version-link";
      btnCopyVer.textContent = t("pmCloud.result.copyVersionLink");
      btnCopyVer.addEventListener("click", () => {
        this.handleCopy(release.playUrl, t("pmCloud.result.versionUrlLabel"));
      });

      verLinkInline.append(verUrlCode, btnCopyVer);
      verLinkDetails.append(verLinkSummary, verLinkInline);
      info.appendChild(verLinkDetails);
    }

    const cloudRevisionNumber = release.revisionNumber ?? receipt.revision;
    const receiptDigest = receipt.artifactDigestHex?.trim().toLowerCase() ?? "";
    const digestMatchesTarget =
      Boolean(receiptDigest) &&
      (!this.lastPublishTargetDigestHex || receiptDigest === this.lastPublishTargetDigestHex);
    const lineage = document.createElement("div");
    lineage.className = "pm-cloud-result-lineage";
    lineage.dataset.cloudResultCloudRevision = String(cloudRevisionNumber);
    lineage.dataset.cloudResultSourceRevision = String(receipt.revision);
    lineage.dataset.cloudResultDigestVerified = String(digestMatchesTarget);
    if (receiptDigest) {
      lineage.dataset.cloudResultDigest = receiptDigest;
    }
    const revLine = document.createElement("span");
    revLine.textContent = t("pmCloud.result.cloudAndLocalVersion", {
      cloudRev: cloudRevisionNumber,
      localRev: receipt.revision,
    });
    lineage.appendChild(revLine);
    if (receiptDigest) {
      const digestLine = document.createElement("span");
      digestLine.className = "pm-cloud-mono";
      digestLine.textContent = t("pmCloud.result.digestVerified", {
        digest: receiptDigest.slice(0, 12),
      });
      lineage.appendChild(digestLine);
    }
    info.appendChild(lineage);

    const stats = document.createElement("p");
    stats.className = "pm-cloud-muted";
    stats.textContent = t("pmCloud.result.stats", {
      files: release.fileCount,
      bytes: this.formatBytesValue(release.totalBytes),
    });
    info.appendChild(stats);

    main.appendChild(info);
    card.appendChild(main);

    if (result.warnings.length > 0) {
      const details = document.createElement("details");
      details.className = "pm-cloud-alert is-warn";
      const summary = document.createElement("summary");
      summary.textContent = t("pmCloud.result.warnings");
      details.appendChild(summary);
      for (const warning of result.warnings) {
        const notice = document.createElement("p");
        notice.textContent = warning;
        details.appendChild(notice);
      }
      card.appendChild(details);
    }

    return card;
  }

  private buildReleasesSection(): HTMLElement {
    const t = this.opts.t;
    const items = this.getManagedReleases();
    const signedIn = Boolean(this.authStatus?.signedIn);

    const card = document.createElement("section");
    card.className = "pm-cloud-card";
    card.dataset.cloudSection = "releases";

    const head = document.createElement("div");
    head.className = "pm-cloud-card-head";

    const title = document.createElement("strong");
    title.className = "pm-cloud-card-title";
    title.textContent = t("pmCloud.releases.title");

    const controls = document.createElement("div");
    controls.className = "pm-cloud-actions-row";

    const filterGroup = document.createElement("div");
    filterGroup.className = "pm-cloud-filter-group";

    const btnProjFilter = document.createElement("button");
    btnProjFilter.type = "button";
    btnProjFilter.className =
      this.releasesFilter === "project" ? "pm-cloud-filter-btn is-active" : "pm-cloud-filter-btn";
    btnProjFilter.dataset.cloudFilter = "project";
    btnProjFilter.textContent = t("pmCloud.releases.filterProject");
    btnProjFilter.addEventListener("click", () => {
      if (this.releasesFilter === "project") return;
      this.releasesFilter = "project";
      void this.refreshReleases();
    });

    const btnAllFilter = document.createElement("button");
    btnAllFilter.type = "button";
    btnAllFilter.className =
      this.releasesFilter === "all" ? "pm-cloud-filter-btn is-active" : "pm-cloud-filter-btn";
    btnAllFilter.dataset.cloudFilter = "all";
    btnAllFilter.textContent = t("pmCloud.releases.filterAll");
    btnAllFilter.addEventListener("click", () => {
      if (this.releasesFilter === "all") return;
      this.releasesFilter = "all";
      void this.refreshReleases();
    });

    filterGroup.append(btnProjFilter, btnAllFilter);

    const btnRefresh = document.createElement("button");
    btnRefresh.type = "button";
    btnRefresh.className = "pm-cloud-btn is-compact";
    btnRefresh.dataset.cloudAction = "refresh-releases";
    btnRefresh.disabled = this.releasesLoading;
    btnRefresh.textContent = t("pmCloud.releases.refresh");
    btnRefresh.addEventListener("click", () => {
      void this.refreshReleases();
    });

    controls.append(filterGroup, btnRefresh);
    head.append(title, controls);
    card.appendChild(head);

    if (this.releasesError) {
      const err = document.createElement("div");
      err.className = "pm-cloud-alert is-fail";
      err.setAttribute("role", "alert");
      err.textContent = this.releasesError;
      card.appendChild(err);
    }

    if (!signedIn && items.length > 0) {
      const hint = document.createElement("p");
      hint.className = "pm-cloud-muted";
      hint.textContent = t("pmCloud.releases.signInForSync");
      card.appendChild(hint);
    }

    if (this.releasesLoading && items.length === 0) {
      const loading = document.createElement("p");
      loading.className = "pm-cloud-muted";
      loading.textContent = t("pmCloud.releases.loading");
      card.appendChild(loading);
      return card;
    }

    if (items.length === 0) {
      const empty = document.createElement("p");
      empty.className = "pm-cloud-muted";
      empty.dataset.cloudReleasesEmpty = "true";
      empty.textContent =
        this.releasesFilter === "project"
          ? t("pmCloud.releases.emptyProject")
          : t("pmCloud.releases.emptyAll");
      card.appendChild(empty);
      return card;
    }

    const list = document.createElement("div");
    list.className = "pm-cloud-release-list";
    list.dataset.cloudReleaseList = "true";

    for (const item of items) {
      list.appendChild(this.buildReleaseItemCard(item, signedIn));
    }

    card.appendChild(list);
    return card;
  }

  private buildReleaseItemCard(item: ManagedCloudReleaseItem, signedIn: boolean): HTMLElement {
    const t = this.opts.t;
    const isActive = item.status === "active";
    const isMutating = this.mutatingReleaseId === item.releaseId;
    const canManageRemote = signedIn && isActive && !this.mutatingReleaseId && !this.publishBusy;

    const row = document.createElement("article");
    row.className = "pm-cloud-release-item";
    row.dataset.releaseId = item.releaseId;
    row.dataset.releaseStatus = item.status;
    row.dataset.releaseVisibility = item.visibility;
    row.dataset.releaseAllowRemix = String(Boolean(item.allowRemix));

    const head = document.createElement("div");
    head.className = "pm-cloud-release-head";

    const titleGroup = document.createElement("div");
    titleGroup.className = "pm-cloud-release-title-group";

    const titleEl = document.createElement("strong");
    titleEl.className = "pm-cloud-release-title";
    titleEl.textContent = item.title;
    titleGroup.appendChild(titleEl);

    const statusPill = document.createElement("span");
    statusPill.className =
      item.status === "active"
        ? "pm-cloud-pill is-active"
        : item.status === "hidden_under_review"
          ? "pm-cloud-pill is-warn"
          : "pm-cloud-pill is-danger";
    statusPill.textContent = t(`pmCloud.status.${item.status}` as I18nKey);
    titleGroup.appendChild(statusPill);

    const visPill = document.createElement("span");
    visPill.className =
      item.visibility === "public" ? "pm-cloud-pill is-public" : "pm-cloud-pill is-unlisted";
    visPill.textContent =
      item.visibility === "public" ? t("pmCloud.badge.public") : t("pmCloud.badge.unlisted");
    titleGroup.appendChild(visPill);

    if (item.allowRemix === true) {
      const remixPill = document.createElement("span");
      remixPill.className = "pm-cloud-pill";
      remixPill.dataset.cloudReleaseRemixBadge = "true";
      remixPill.textContent = t("pmCloud.badge.remixOn");
      titleGroup.appendChild(remixPill);
    }

    if (item.remixedFromAuthorHandle) {
      const originPill = document.createElement("span");
      originPill.className = "pm-cloud-pill";
      originPill.textContent = t("pmCloud.releases.remixedFromTag", {
        handle: item.remixedFromAuthorHandle,
      });
      titleGroup.appendChild(originPill);
    }

    if (item.source === "local") {
      const localPill = document.createElement("span");
      localPill.className = "pm-cloud-pill";
      localPill.textContent = t("pmCloud.badge.localOnly");
      titleGroup.appendChild(localPill);
    }

    const versionMeta = document.createElement("span");
    versionMeta.className = "pm-cloud-mono";
    const verParts: string[] = [];
    if (item.revision !== undefined) verParts.push(`v${item.revision}`);
    const dateLabel = formatShortDate(item.publishedAt);
    if (dateLabel) verParts.push(dateLabel);
    versionMeta.textContent = verParts.join(" · ");

    head.append(titleGroup, versionMeta);
    row.appendChild(head);

    if (item.description) {
      const descEl = document.createElement("p");
      descEl.className = "pm-cloud-muted";
      descEl.textContent = item.description;
      row.appendChild(descEl);
    }

    if (item.tags.length > 0) {
      const tagsWrap = document.createElement("div");
      tagsWrap.className = "pm-cloud-tags-chips";
      for (const tag of item.tags) {
        const pill = document.createElement("span");
        pill.className = "pm-cloud-pill";
        pill.textContent = tag;
        tagsWrap.appendChild(pill);
      }
      row.appendChild(tagsWrap);
    }

    const urlLine = document.createElement("div");
    urlLine.className = "pm-cloud-mono";
    const urlParts = [item.playUrl];
    if (item.projectUrl && item.projectUrl !== item.playUrl) {
      urlParts.unshift(item.projectUrl);
    }
    urlParts.push(this.formatBytesValue(item.totalBytes));
    urlLine.textContent = urlParts.join(" · ");
    row.appendChild(urlLine);

    // Action buttons
    const actions = document.createElement("div");
    actions.className = "pm-cloud-actions-row";

    if (item.projectUrl && isSafeExternalHttpUrl(item.projectUrl)) {
      const stableUrl = item.projectUrl;
      const btnCopyStable = document.createElement("button");
      btnCopyStable.type = "button";
      btnCopyStable.className = "pm-cloud-btn is-compact";
      btnCopyStable.dataset.cloudReleaseAction = "copy-stable";
      btnCopyStable.disabled = !isActive;
      btnCopyStable.textContent = t("pmCloud.releases.copyStableLink");
      btnCopyStable.addEventListener("click", () => {
        this.handleCopy(stableUrl, t("pmCloud.result.stableUrlLabel"));
      });
      actions.appendChild(btnCopyStable);
    }

    const btnCopy = document.createElement("button");
    btnCopy.type = "button";
    btnCopy.className = "pm-cloud-btn is-compact";
    btnCopy.dataset.cloudReleaseAction = "copy";
    btnCopy.disabled = !isActive;
    btnCopy.textContent = t("pmCloud.releases.copyLink");
    btnCopy.addEventListener("click", () => {
      this.handleCopy(item.playUrl, t("pmCloud.result.playUrlLabel"));
    });
    actions.appendChild(btnCopy);

    if (isActive && isSafeExternalHttpUrl(item.playUrl)) {
      const btnOpen = document.createElement("button");
      btnOpen.type = "button";
      btnOpen.className = "pm-cloud-btn is-compact";
      btnOpen.dataset.cloudReleaseAction = "open";
      btnOpen.textContent = t("pmCloud.releases.openPlay");
      btnOpen.addEventListener("click", () => {
        this.handleOpenExternal(item.playUrl);
      });
      actions.appendChild(btnOpen);
    }

    if (isActive) {
      const btnVis = document.createElement("button");
      btnVis.type = "button";
      btnVis.className = "pm-cloud-btn is-compact";
      btnVis.dataset.cloudReleaseAction = "toggle-visibility";
      btnVis.disabled = !canManageRemote || typeof this.opts.bridge.cloudUpdateRelease !== "function";
      btnVis.textContent =
        item.visibility === "public"
          ? t("pmCloud.releases.makeUnlisted")
          : t("pmCloud.releases.makePublic");
      btnVis.addEventListener("click", () => {
        void this.toggleReleaseVisibility(item);
      });
      actions.appendChild(btnVis);

      const btnRemix = document.createElement("button");
      btnRemix.type = "button";
      btnRemix.className = "pm-cloud-btn is-compact";
      btnRemix.dataset.cloudReleaseAction = "toggle-remix";
      btnRemix.disabled = !canManageRemote || typeof this.opts.bridge.cloudUpdateRelease !== "function";
      btnRemix.textContent = item.allowRemix
        ? t("pmCloud.releases.disableRemix")
        : t("pmCloud.releases.enableRemix");
      btnRemix.addEventListener("click", () => {
        void this.toggleReleaseAllowRemix(item);
      });
      actions.appendChild(btnRemix);

      const btnEdit = document.createElement("button");
      btnEdit.type = "button";
      btnEdit.className = "pm-cloud-btn is-compact";
      btnEdit.dataset.cloudReleaseAction = "edit";
      btnEdit.disabled = !canManageRemote || typeof this.opts.bridge.cloudUpdateRelease !== "function";
      btnEdit.textContent = t("pmCloud.releases.edit");
      btnEdit.addEventListener("click", () => {
        this.confirmingUnpublishId = null;
        this.editingReleaseId = item.releaseId;
        this.editTitleDraft = item.title;
        this.editDescDraft = item.description;
        this.editError = "";
        this.render();
      });
      actions.appendChild(btnEdit);

      const btnUnpublish = document.createElement("button");
      btnUnpublish.type = "button";
      btnUnpublish.className = "pm-cloud-btn is-compact is-danger";
      btnUnpublish.dataset.cloudReleaseAction = "unpublish";
      btnUnpublish.disabled =
        !canManageRemote || typeof this.opts.bridge.cloudUnpublishRelease !== "function";
      btnUnpublish.textContent = t("pmCloud.releases.unpublish");
      btnUnpublish.addEventListener("click", () => {
        this.editingReleaseId = null;
        this.confirmingUnpublishId = item.releaseId;
        this.render();
      });
      actions.appendChild(btnUnpublish);
    }

    row.appendChild(actions);

    // Inline editor
    if (this.editingReleaseId === item.releaseId && isActive) {
      const editBox = document.createElement("div");
      editBox.className = "pm-cloud-release-edit-box";
      editBox.dataset.cloudReleaseEditor = item.releaseId;

      const editTitleLabel = document.createElement("label");
      editTitleLabel.className = "pm-cloud-field";
      const etText = document.createElement("span");
      etText.className = "pm-cloud-label";
      etText.textContent = t("pmCloud.releases.editTitleLabel");
      const etInput = document.createElement("input");
      etInput.type = "text";
      etInput.className = "pm-cloud-input";
      etInput.maxLength = CLOUD_LIMITS.maxTitleLength + 20;
      etInput.value = this.editTitleDraft;
      etInput.disabled = isMutating;
      etInput.dataset.cloudEditInput = "title";
      etInput.addEventListener("input", () => {
        this.editTitleDraft = etInput.value;
      });
      editTitleLabel.append(etText, etInput);

      const editDescLabel = document.createElement("label");
      editDescLabel.className = "pm-cloud-field";
      const edText = document.createElement("span");
      edText.className = "pm-cloud-label";
      edText.textContent = t("pmCloud.releases.editDescLabel");
      const edTextarea = document.createElement("textarea");
      edTextarea.className = "pm-cloud-textarea";
      edTextarea.rows = 2;
      edTextarea.value = this.editDescDraft;
      edTextarea.disabled = isMutating;
      edTextarea.dataset.cloudEditInput = "description";
      edTextarea.addEventListener("input", () => {
        this.editDescDraft = edTextarea.value;
      });
      editDescLabel.append(edText, edTextarea);

      editBox.append(editTitleLabel, editDescLabel);

      if (this.editError) {
        const err = document.createElement("div");
        err.className = "pm-cloud-alert is-fail";
        err.setAttribute("role", "alert");
        err.textContent = this.editError;
        editBox.appendChild(err);
      }

      const editActions = document.createElement("div");
      editActions.className = "pm-cloud-actions-row";

      const btnSave = document.createElement("button");
      btnSave.type = "button";
      btnSave.className = "pm-cloud-btn is-compact is-primary";
      btnSave.dataset.cloudReleaseAction = "save-edit";
      btnSave.disabled = isMutating;
      btnSave.textContent = t("pmCloud.releases.editSave");
      btnSave.addEventListener("click", () => {
        void this.saveReleaseEdit(item.releaseId);
      });

      const btnCancelEdit = document.createElement("button");
      btnCancelEdit.type = "button";
      btnCancelEdit.className = "pm-cloud-btn is-compact";
      btnCancelEdit.dataset.cloudReleaseAction = "cancel-edit";
      btnCancelEdit.disabled = isMutating;
      btnCancelEdit.textContent = t("pmCloud.releases.editCancel");
      btnCancelEdit.addEventListener("click", () => {
        this.editingReleaseId = null;
        this.editError = "";
        this.render();
      });

      editActions.append(btnSave, btnCancelEdit);
      editBox.appendChild(editActions);
      row.appendChild(editBox);
    }

    // Inline 2-step confirmation for unpublish
    if (this.confirmingUnpublishId === item.releaseId && isActive) {
      const confirmBox = document.createElement("div");
      confirmBox.className = "pm-cloud-release-confirm-box";
      confirmBox.dataset.cloudUnpublishConfirm = item.releaseId;

      const warnText = document.createElement("p");
      warnText.className = "pm-cloud-muted";
      warnText.textContent = t("pmCloud.releases.unpublishConfirmText");

      const confirmActions = document.createElement("div");
      confirmActions.className = "pm-cloud-actions-row";

      const btnConfirm = document.createElement("button");
      btnConfirm.type = "button";
      btnConfirm.className = "pm-cloud-btn is-compact is-danger";
      btnConfirm.dataset.cloudReleaseAction = "confirm-unpublish";
      btnConfirm.disabled = isMutating;
      btnConfirm.textContent = t("pmCloud.releases.unpublishConfirmBtn");
      btnConfirm.addEventListener("click", () => {
        void this.confirmUnpublishRelease(item.releaseId);
      });

      const btnCancelConfirm = document.createElement("button");
      btnCancelConfirm.type = "button";
      btnCancelConfirm.className = "pm-cloud-btn is-compact";
      btnCancelConfirm.dataset.cloudReleaseAction = "cancel-unpublish";
      btnCancelConfirm.disabled = isMutating;
      btnCancelConfirm.textContent = t("pmCloud.releases.unpublishCancelBtn");
      btnCancelConfirm.addEventListener("click", () => {
        this.confirmingUnpublishId = null;
        this.render();
      });

      confirmActions.append(btnConfirm, btnCancelConfirm);
      confirmBox.append(warnText, confirmActions);
      row.appendChild(confirmBox);
    }

    return row;
  }
}

export function createCloudPublishPanel(opts: CloudPublishPanelOptions): CloudPublishPanel {
  return new CloudPublishPanel(opts);
}
