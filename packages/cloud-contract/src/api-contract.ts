/**
 * PressMake Cloud Phase 1 HTTP API routes, request/response contracts, and pure runtime validators.
 */

import {
  CLOUD_CONTRACT_VERSION,
  CLOUD_FEED_SORT_VALUES,
  CLOUD_FEED_TIME_RANGE_VALUES,
  CLOUD_LIMITS,
  CLOUD_PHASE1_SUPPORTED_ENGINES,
  CLOUD_REPORT_REASONS,
  CLOUD_VIEW_SOURCES,
  CLOUD_VISIBILITY_VALUES,
  type CloudAuthProvider,
  type CloudFeedSort,
  type CloudFeedTimeRange,
  type CloudModerationAction,
  type CloudReleaseStatus,
  type CloudReportReason,
  type CloudSupportedEngineId,
  type CloudSupportedServingProfile,
  type CloudViewSource,
  type CloudVisibility,
} from "./constants.js";
import { validationFail, validationOk, type ValidationResult } from "./errors.js";
import {
  CLOUD_COVER_MIME_TO_EXTENSION,
  isValidSha256Hex,
  scanTextForSecrets,
  validatePublishManifest,
  validateSafeRelativeArtifactPath,
  type CloudCoverExtension,
  type CloudCoverMimeType,
  type CloudPublishManifest,
  type ManifestValidationLimits,
} from "./manifest-security.js";
import {
  isValidProjectSlug,
  isValidReleaseId,
  type GameIframeAttributes,
} from "./origin-policy.js";
import { validateSafeRemixRelativePath } from "./remix-security.js";

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,63}$/;
const OTP_CODE_RE = /^\d{6}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9._~-]{16,256}$/;
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const TAG_RE = /^[\p{L}\p{N}][\p{L}\p{N}\s_-]{0,23}$/u;
const PROJECT_KEY_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{16,128}$/;
const VIEW_SESSION_NONCE_RE = /^[A-Za-z0-9._-]{8,64}$/;

export const CLOUD_API_ROUTES = {
  health: "/api/v1/health",
  authMe: "/api/v1/auth/me",
  authLogout: "/api/v1/auth/logout",
  authGithubStart: "/api/v1/auth/github/start",
  authGithubCallback: "/api/v1/auth/github/callback",
  authEmailRequestOtp: "/api/v1/auth/email/request-otp",
  authEmailVerifyOtp: "/api/v1/auth/email/verify-otp",
  authDesktopExchange: "/api/v1/auth/desktop/exchange",
  publishSessions: "/api/v1/publish/sessions",
  publishSessionFile: (sessionId: string, relPath: string): string =>
    `/api/v1/publish/sessions/${encodeURIComponent(sessionId)}/files/${relPath}`,
  publishSessionCover: (sessionId: string): string =>
    `/api/v1/publish/sessions/${encodeURIComponent(sessionId)}/cover`,
  publishSessionCommit: (sessionId: string): string =>
    `/api/v1/publish/sessions/${encodeURIComponent(sessionId)}/commit`,
  publishSessionAbort: (sessionId: string): string =>
    `/api/v1/publish/sessions/${encodeURIComponent(sessionId)}`,
  feed: "/api/v1/feed",
  feedSnapshot: "/cdn/feed/snapshot.json",
  releaseDetail: (releaseId: string): string => `/api/v1/releases/${encodeURIComponent(releaseId)}`,
  releaseLike: (releaseId: string): string =>
    `/api/v1/releases/${encodeURIComponent(releaseId)}/like`,
  releaseView: (releaseId: string): string =>
    `/api/v1/releases/${encodeURIComponent(releaseId)}/view`,
  releaseReport: (releaseId: string): string =>
    `/api/v1/releases/${encodeURIComponent(releaseId)}/reports`,
  // Phase 2: stable project resolution & opt-in Remix download routes
  projectDetail: (slug: string): string => `/api/v1/projects/${encodeURIComponent(slug)}`,
  releaseRemixBundle: (releaseId: string): string =>
    `/api/v1/releases/${encodeURIComponent(releaseId)}/remix-bundle`,
  releaseRemixFile: (releaseId: string, relPath: string): string =>
    `/api/v1/releases/${encodeURIComponent(releaseId)}/remix-bundle/files/${relPath}`,
  myReleases: "/api/v1/me/releases",
  adminReports: "/api/v1/admin/reports",
  adminTakedownRelease: (releaseId: string): string =>
    `/api/v1/admin/releases/${encodeURIComponent(releaseId)}/takedown`,
  adminRestoreRelease: (releaseId: string): string =>
    `/api/v1/admin/releases/${encodeURIComponent(releaseId)}/restore`,
  adminAuditLogs: "/api/v1/admin/audit-logs",

  // Portal HTML & static routes
  portalHome: "/",
  portalDesktopAuth: "/auth/desktop",
  portalPlay: (releaseId: string): string => `/g/${encodeURIComponent(releaseId)}`,
  portalPlayEmbed: (releaseId: string): string => `/g/${encodeURIComponent(releaseId)}?embed=1`,
  portalProject: (slug: string): string => `/p/${encodeURIComponent(slug)}`,
  portalProjectEmbed: (slug: string): string => `/p/${encodeURIComponent(slug)}?embed=1`,
  portalCover: (releaseId: string, ext: CloudCoverExtension): string =>
    `/cdn/covers/${encodeURIComponent(releaseId)}.${ext}`,
} as const;

// ============================================================================
// Health & Discovery
// ============================================================================

export interface CloudHealthResponse {
  readonly contractVersion: typeof CLOUD_CONTRACT_VERSION;
  readonly portalOrigin: string;
  readonly sandboxHostPattern: string;
  readonly features: {
    readonly githubOAuth: boolean;
    readonly emailOtp: boolean;
    readonly turnstileRequired: boolean;
    readonly stableProjectLinks?: boolean;
    readonly remixBundles?: boolean;
    readonly socialOpenGraph?: boolean;
  };
  readonly limits: {
    readonly maxTotalBytes: number;
    readonly maxSingleFileBytes: number;
    readonly maxFilesPerRelease: number;
    readonly maxCoverBytes: number;
  };
}

// ============================================================================
// Auth & Session Contracts
// ============================================================================

export type CloudAuthIntent = "web" | "desktop";

export interface CloudUserProfile {
  readonly id: string;
  readonly handle: string;
  readonly displayName: string;
  readonly avatarUrl?: string;
  readonly providers: readonly CloudAuthProvider[];
  readonly isAdmin: boolean;
  readonly createdAt: string;
}

export interface CloudAccountQuotaSnapshot {
  readonly dailyPublishesUsed: number;
  readonly dailyPublishesLimit: number;
  readonly activeReleasesUsed: number;
  readonly activeReleasesLimit: number;
  readonly dailyUploadBytesUsed: number;
  readonly dailyUploadBytesLimit: number;
  readonly totalStorageBytesUsed: number;
  readonly totalStorageBytesLimit: number;
}

export type CloudAuthMeResponse =
  | {
      readonly authenticated: true;
      readonly user: CloudUserProfile;
      readonly quotas: CloudAccountQuotaSnapshot;
      readonly expiresAt: string;
    }
  | {
      readonly authenticated: false;
      readonly user: null;
    };

export interface CloudEmailOtpRequest {
  readonly email: string;
  readonly turnstileToken: string;
  readonly intent: CloudAuthIntent;
  readonly desktopState?: string;
  readonly codeChallenge?: string;
  readonly desktopCallbackPort?: number;
}

export interface CloudEmailOtpRequestResponse {
  readonly sent: true;
  readonly cooldownSeconds: number;
  readonly expiresInSeconds: number;
}

export interface CloudEmailOtpVerifyRequest {
  readonly email: string;
  readonly code: string;
  readonly intent: CloudAuthIntent;
  readonly desktopState?: string;
  readonly codeChallenge?: string;
  readonly desktopCallbackPort?: number;
}

export interface CloudEmailOtpVerifyResponse {
  readonly user: CloudUserProfile;
  readonly expiresAt: string;
  /** Present only when `intent === "desktop"`; short-lived single-use code for `/auth/desktop/exchange`. */
  readonly desktopAuthCode?: string;
  readonly desktopState?: string;
  readonly desktopRedirectUrl?: string;
}

export interface CloudDesktopExchangeRequest {
  readonly code: string;
  readonly codeVerifier: string;
}

export interface CloudDesktopExchangeResponse {
  readonly accessToken: string;
  readonly tokenType: "Bearer";
  readonly expiresAt: string;
  readonly user: CloudUserProfile;
  readonly quotas: CloudAccountQuotaSnapshot;
}

export interface CloudLogoutResponse {
  readonly loggedOut: true;
}

// ============================================================================
// Publish, Staging & Release Contracts
// ============================================================================

export interface CloudReleaseMetadataInput {
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly visibility: CloudVisibility;
  readonly parentReleaseId?: string;
  readonly projectKey?: string;
  readonly revisionNumber?: number;
  // Phase 2: stable project slug, concurrency/idempotency & opt-in Remix attribution
  /** Optional preferred `/p/:slug` on initial project creation (or confirmation on updates). */
  readonly projectSlug?: string;
  /** Optional optimistic concurrency guard verifying current `latest_release_id` before switching pointer. */
  readonly expectedLatestReleaseId?: string;
  /** Optional retry-safe idempotency key (16..128 URL-safe chars) to deduplicate publish sessions. */
  readonly idempotencyKey?: string;
  /** Explicit creator opt-in allowing community Remix download (defaults to `false`). */
  readonly allowRemix?: boolean;
  /** Cross-author attribution lineage pointing to a public, active, `allowRemix === true` release. */
  readonly remixedFromReleaseId?: string;
}

export interface CloudCoverDeclaration {
  readonly bytes: number;
  readonly sha256Hex: string;
  readonly contentType: CloudCoverMimeType;
}

export interface CloudCreatePublishSessionRequest {
  readonly manifest: CloudPublishManifest;
  readonly metadata: CloudReleaseMetadataInput;
  readonly cover?: CloudCoverDeclaration;
  /** Require the author/project key to remain unpublished until this session commits. */
  readonly expectedProjectAbsent?: true;
}

export interface CloudPlannedFileUpload {
  readonly path: string;
  readonly bytes: number;
  readonly sha256Hex: string;
  readonly contentType: string;
  readonly method: "PUT";
  readonly uploadUrl: string;
}

export interface CloudPlannedCoverUpload {
  readonly bytes: number;
  readonly sha256Hex: string;
  readonly contentType: CloudCoverMimeType;
  readonly method: "PUT";
  readonly uploadUrl: string;
}

export interface CloudCreatePublishSessionResponse {
  readonly sessionId: string;
  readonly releaseId: string;
  readonly expiresAt: string;
  readonly uploadFiles: readonly CloudPlannedFileUpload[];
  readonly coverUpload?: CloudPlannedCoverUpload;
  readonly commitUrl: string;
  readonly abortUrl: string;
  readonly alreadyCommitted?: true;
  readonly release?: CloudPublishedRelease;
}

export interface CloudUploadFileReceipt {
  readonly path: string;
  readonly bytes: number;
  readonly sha256Hex: string;
  readonly uploaded: true;
  readonly uploadedCount: number;
  readonly totalCount: number;
}

export interface CloudUploadCoverReceipt {
  readonly bytes: number;
  readonly sha256Hex: string;
  readonly mimeType: CloudCoverMimeType;
  readonly extension: CloudCoverExtension;
  readonly width: number;
  readonly height: number;
  readonly uploaded: true;
}

export interface CloudCommitPublishSessionRequest {
  readonly turnstileToken?: string;
}

export interface CloudReleaseAuthorSummary {
  readonly id: string;
  readonly handle: string;
  readonly displayName: string;
  readonly avatarUrl?: string;
}

export interface CloudPublishedRelease {
  readonly releaseId: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly engineId: CloudSupportedEngineId;
  readonly servingProfile: CloudSupportedServingProfile;
  readonly visibility: CloudVisibility;
  readonly status: CloudReleaseStatus;
  readonly entry: string;
  readonly totalBytes: number;
  readonly fileCount: number;
  readonly artifactDigestHex: string;
  readonly requiresWasmEval: boolean;
  readonly playUrl: string;
  readonly sandboxOrigin: string;
  readonly coverUrl?: string;
  readonly coverWidth?: number;
  readonly coverHeight?: number;
  readonly parentReleaseId?: string;
  /** Immediately superseded release within the same `(author, projectKey)` stable project lineage. */
  readonly previousReleaseId?: string;
  readonly projectKey?: string;
  /** Canonical stable project slug backing `/p/<projectSlug>`. */
  readonly projectSlug?: string;
  /** Canonical stable share URL (`https://play.bigsmart.cc/p/<projectSlug>`). */
  readonly projectUrl?: string;
  readonly revisionNumber?: number;
  /** True when this immutable release is currently the active pointer target of `/p/<projectSlug>`. */
  readonly isLatestRelease?: boolean;
  readonly author: CloudReleaseAuthorSummary;
  /** Convenience mirror of `author.avatarUrl` for direct card/player rendering. */
  readonly authorAvatarUrl?: string;
  /** Current release view count (authoritative for `/releases/:id/view`). */
  readonly viewCount?: number;
  /** Current release like count (authoritative for `/releases/:id/like`). */
  readonly likeCount?: number;
  /** Sum of views across all releases belonging to this stable project. */
  readonly projectTotalViewCount?: number;
  /** Sum of likes across all releases belonging to this stable project. */
  readonly projectTotalLikeCount?: number;
  readonly viewerHasLiked?: boolean;
  /** Explicit creator opt-in flag for Remix (defaults to `false` when omitted). */
  readonly allowRemix?: boolean;
  readonly remixedFromReleaseId?: string;
  readonly remixedFromTitle?: string;
  readonly remixedFromAuthorHandle?: string;
  readonly remixCount?: number;
  readonly publishedAt: string;
  readonly updatedAt: string;
}

export interface CloudUpdateReleaseRequest {
  readonly visibility?: CloudVisibility;
  readonly title?: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly allowRemix?: boolean;
}

export interface CloudUnpublishReleaseResponse {
  readonly releaseId: string;
  readonly status: "unpublished_by_author";
  readonly cachePurged: boolean;
}

// ============================================================================
// Community Feed & Release Playback
// ============================================================================

export interface CloudReleaseEngagementMetrics {
  readonly viewCount: number;
  readonly likeCount: number;
  readonly viewerHasLiked?: boolean;
}

export interface CloudCommunityReleaseCard {
  readonly releaseId: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly engineId: CloudSupportedEngineId;
  readonly playUrl: string;
  /** Stable project slug (`/p/<projectSlug>`) when this release belongs to a stable project. */
  readonly projectSlug?: string;
  /** Canonical stable share URL (`https://play.bigsmart.cc/p/<projectSlug>`). */
  readonly projectUrl?: string;
  readonly revisionNumber?: number;
  readonly coverUrl?: string;
  readonly totalBytes: number;
  readonly author: CloudReleaseAuthorSummary;
  /** Convenience mirror of `author.avatarUrl` for direct card rendering. */
  readonly authorAvatarUrl?: string;
  /** Current release view count (paired with `releaseId` for engagement endpoints). */
  readonly viewCount?: number;
  /** Current release like count (paired with `releaseId` and `viewerHasLiked`). */
  readonly likeCount?: number;
  /** Cumulative view count across all revisions of this stable project. */
  readonly projectTotalViewCount?: number;
  /** Cumulative like count across all revisions of this stable project. */
  readonly projectTotalLikeCount?: number;
  readonly viewerHasLiked?: boolean;
  /** True only when the creator explicitly enabled opt-in Remix on this release. */
  readonly allowRemix?: boolean;
  readonly remixedFromReleaseId?: string;
  readonly remixedFromTitle?: string;
  readonly remixedFromAuthorHandle?: string;
  readonly remixCount?: number;
  readonly publishedAt: string;
}

export interface CloudFeedQuery {
  readonly cursor?: string;
  readonly limit: number;
  readonly engineId?: CloudSupportedEngineId;
  readonly tag?: string;
  readonly q?: string;
  readonly sort: CloudFeedSort;
  readonly range?: CloudFeedTimeRange;
  readonly mine?: boolean;
  /**
   * Controls per-project deduplication in feed results.
   * When omitted, `shouldDedupeFeedProjects()` defaults to `true` for the public community
   * square (`!mine`) and `false` for creator history (`mine === true`).
   */
  readonly dedupeProjects?: boolean;
}

export interface CloudToggleLikeResponse {
  readonly releaseId: string;
  readonly liked: boolean;
  readonly viewerHasLiked: boolean;
  readonly likeCount: number;
  /** True when this call mutated the viewer's like state; false for idempotent retries. */
  readonly changed: boolean;
}

export interface CloudRecordViewRequest {
  readonly source?: CloudViewSource;
  readonly sessionNonce?: string;
}

export interface CloudRecordViewResponse {
  readonly releaseId: string;
  /** True when the view incremented `viewCount`; false if deduplicated within the anti-spam window. */
  readonly counted: boolean;
  readonly viewCount: number;
  readonly dedupeWindowSeconds: number;
}

export interface CloudFeedResponse {
  readonly items: readonly CloudCommunityReleaseCard[];
  readonly nextCursor: string | null;
  readonly generatedAt: string;
  readonly source: "snapshot" | "d1";
}

export interface CloudCommunityFeedSnapshot {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly portalOrigin: string;
  readonly items: readonly CloudCommunityReleaseCard[];
  readonly nextCursor: string | null;
}

export type CloudReleasePlayResponse =
  | {
      readonly available: true;
      readonly release: CloudPublishedRelease;
      readonly iframe: GameIframeAttributes;
      readonly noindex: boolean;
      readonly reportEndpoint: string;
      /** Present ONLY when `release.status === "active" && release.visibility === "public" && release.allowRemix === true`. */
      readonly remixEndpoint?: string;
    }
  | {
      readonly available: false;
      readonly releaseId: string;
      readonly status: Exclude<CloudReleaseStatus, "active">;
      readonly message: string;
    };

export interface CloudProjectRevisionSummary {
  readonly releaseId: string;
  readonly revisionNumber: number;
  readonly title: string;
  readonly visibility: CloudVisibility;
  readonly status: CloudReleaseStatus;
  readonly playUrl: string;
  readonly coverUrl?: string;
  readonly publishedAt: string;
}

export interface CloudStableProjectPointer {
  readonly slug: string;
  readonly projectKey: string;
  readonly projectUrl: string;
  readonly latestReleaseId: string;
  readonly latestRevisionNumber: number;
  readonly previousReleaseId?: string;
  readonly releaseCount: number;
  readonly status: CloudReleaseStatus;
  readonly visibility: CloudVisibility;
  readonly totalViewCount: number;
  readonly totalLikeCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type CloudProjectResolveResponse =
  | {
      readonly available: true;
      readonly project: CloudStableProjectPointer;
      readonly release: CloudPublishedRelease;
      readonly iframe: GameIframeAttributes;
      readonly noindex: boolean;
      readonly reportEndpoint: string;
      readonly remixEndpoint?: string;
      readonly recentRevisions?: readonly CloudProjectRevisionSummary[];
    }
  | {
      readonly available: false;
      readonly slug: string;
      readonly status: Exclude<CloudReleaseStatus, "active">;
      readonly message: string;
    };

export interface CloudMyReleasesResponse {
  readonly items: readonly CloudPublishedRelease[];
  readonly nextCursor: string | null;
  /** Authoritative pointer for a first-page request scoped to a project key. */
  readonly projectLatestRelease?: CloudPublishedRelease | null;
}

// ============================================================================
// Reports & Moderation Contracts
// ============================================================================

export interface CloudCreateReportRequest {
  readonly reason: CloudReportReason;
  readonly details: string;
  readonly turnstileToken: string;
}

export interface CloudCreateReportResponse {
  readonly reportId: string;
  readonly releaseId: string;
  readonly accepted: true;
  readonly autoHidden: boolean;
}

export interface CloudReportRecord {
  readonly reportId: string;
  readonly releaseId: string;
  readonly reason: CloudReportReason;
  readonly details: string;
  readonly status: "open" | "resolved" | "dismissed";
  readonly reporterType: "user" | "anonymous";
  readonly createdAt: string;
}

export interface CloudAdminReportsResponse {
  readonly items: readonly CloudReportRecord[];
  readonly nextCursor: string | null;
}

export interface CloudAdminTakedownRequest {
  readonly reason: string;
  readonly purgeAssets: boolean;
  readonly suspendAuthor: boolean;
}

export interface CloudAdminTakedownResponse {
  readonly releaseId: string;
  readonly status: "taken_down";
  readonly assetsPurged: boolean;
  readonly cachePurged: boolean;
  readonly authorSuspended: boolean;
  readonly auditLogId: string;
}

export interface CloudAdminRestoreRequest {
  readonly reason: string;
}

export interface CloudAdminRestoreResponse {
  readonly releaseId: string;
  readonly status: "active";
  readonly auditLogId: string;
}

export interface CloudModerationAuditLogEntry {
  readonly auditLogId: string;
  readonly action: CloudModerationAction;
  readonly targetReleaseId?: string;
  readonly targetUserId?: string;
  readonly actorId: string;
  readonly actorRole: "system" | "admin" | "author";
  readonly reason: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface CloudAdminAuditLogsResponse {
  readonly items: readonly CloudModerationAuditLogEntry[];
  readonly nextCursor: string | null;
}

// ============================================================================
// Pure Runtime Validators (Zero External Dependencies)
// ============================================================================

function asPlainRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

export function isValidEmailAddress(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length >= 5 && trimmed.length <= 254 && EMAIL_RE.test(trimmed);
}

export function isValidPkceChallenge(value: unknown): value is string {
  return typeof value === "string" && PKCE_CHALLENGE_RE.test(value);
}

export function isValidPkceVerifier(value: unknown): value is string {
  return typeof value === "string" && PKCE_VERIFIER_RE.test(value);
}

export function isValidLoopbackCallbackPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function validateDesktopAuthParams(
  obj: Record<string, unknown>,
  intent: CloudAuthIntent,
): ValidationResult<{
  readonly desktopState?: string;
  readonly codeChallenge?: string;
  readonly desktopCallbackPort?: number;
}> {
  if (intent === "web") {
    return validationOk({});
  }
  const desktopState = obj.desktopState;
  if (typeof desktopState !== "string" || !OPAQUE_TOKEN_RE.test(desktopState)) {
    return validationFail(
      "INVALID_REQUEST",
      "desktopState must be a 16-256 char URL-safe opaque token for desktop login",
    );
  }
  const codeChallenge = obj.codeChallenge;
  if (!isValidPkceChallenge(codeChallenge)) {
    return validationFail(
      "INVALID_REQUEST",
      "codeChallenge must be a valid PKCE S256 challenge (43-128 base64url chars) for desktop login",
    );
  }
  let desktopCallbackPort: number | undefined;
  if (obj.desktopCallbackPort !== undefined) {
    if (!isValidLoopbackCallbackPort(obj.desktopCallbackPort)) {
      return validationFail("INVALID_REQUEST", "desktopCallbackPort must be an integer in 1024..65535");
    }
    desktopCallbackPort = obj.desktopCallbackPort;
  }
  return validationOk({
    desktopState,
    codeChallenge,
    ...(desktopCallbackPort !== undefined ? { desktopCallbackPort } : {}),
  });
}

export function validateEmailOtpRequest(raw: unknown): ValidationResult<CloudEmailOtpRequest> {
  const obj = asPlainRecord(raw);
  if (!obj) return validationFail("INVALID_REQUEST", "Request body must be a JSON object");

  if (!isValidEmailAddress(obj.email)) {
    return validationFail("INVALID_REQUEST", "A valid email address is required");
  }
  const email = obj.email.trim().toLowerCase();

  if (typeof obj.turnstileToken !== "string" || obj.turnstileToken.trim().length < 8) {
    return validationFail("TURNSTILE_REQUIRED", "A valid Turnstile verification token is required");
  }
  const turnstileToken = obj.turnstileToken.trim();

  const intentRaw = obj.intent ?? "web";
  if (intentRaw !== "web" && intentRaw !== "desktop") {
    return validationFail("INVALID_REQUEST", 'intent must be "web" or "desktop"');
  }
  const desktop = validateDesktopAuthParams(obj, intentRaw);
  if (!desktop.ok) return desktop;

  return validationOk({
    email,
    turnstileToken,
    intent: intentRaw,
    ...desktop.value,
  });
}

export function validateEmailOtpVerifyRequest(
  raw: unknown,
): ValidationResult<CloudEmailOtpVerifyRequest> {
  const obj = asPlainRecord(raw);
  if (!obj) return validationFail("INVALID_REQUEST", "Request body must be a JSON object");

  if (!isValidEmailAddress(obj.email)) {
    return validationFail("INVALID_REQUEST", "A valid email address is required");
  }
  const email = obj.email.trim().toLowerCase();

  if (typeof obj.code !== "string" || !OTP_CODE_RE.test(obj.code.trim())) {
    return validationFail("OTP_INVALID", "Verification code must be a 6-digit number");
  }
  const code = obj.code.trim();

  const intentRaw = obj.intent ?? "web";
  if (intentRaw !== "web" && intentRaw !== "desktop") {
    return validationFail("INVALID_REQUEST", 'intent must be "web" or "desktop"');
  }
  const desktop = validateDesktopAuthParams(obj, intentRaw);
  if (!desktop.ok) return desktop;

  return validationOk({
    email,
    code,
    intent: intentRaw,
    ...desktop.value,
  });
}

export function validateDesktopExchangeRequest(
  raw: unknown,
): ValidationResult<CloudDesktopExchangeRequest> {
  const obj = asPlainRecord(raw);
  if (!obj) return validationFail("INVALID_REQUEST", "Request body must be a JSON object");

  if (typeof obj.code !== "string" || !OPAQUE_TOKEN_RE.test(obj.code.trim())) {
    return validationFail("AUTH_CODE_INVALID", "Desktop authorization code is invalid");
  }
  if (!isValidPkceVerifier(obj.codeVerifier)) {
    return validationFail("AUTH_CODE_INVALID", "PKCE codeVerifier is invalid");
  }
  return validationOk({
    code: obj.code.trim(),
    codeVerifier: obj.codeVerifier,
  });
}

function validateTitleField(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string") {
    return validationFail("INVALID_REQUEST", "Title must be a string");
  }
  const trimmed = raw.trim();
  if (trimmed.length < CLOUD_LIMITS.minTitleLength || trimmed.length > CLOUD_LIMITS.maxTitleLength) {
    return validationFail(
      "INVALID_REQUEST",
      `Title must be ${CLOUD_LIMITS.minTitleLength}-${CLOUD_LIMITS.maxTitleLength} characters`,
    );
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return validationFail("INVALID_REQUEST", "Title contains forbidden control characters");
  }
  return validationOk(trimmed);
}

function validateDescriptionField(raw: unknown): ValidationResult<string> {
  if (raw === undefined || raw === null) return validationOk("");
  if (typeof raw !== "string") {
    return validationFail("INVALID_REQUEST", "Description must be a string");
  }
  const trimmed = raw.trim();
  if (trimmed.length > CLOUD_LIMITS.maxDescriptionLength) {
    return validationFail(
      "INVALID_REQUEST",
      `Description cannot exceed ${CLOUD_LIMITS.maxDescriptionLength} characters`,
    );
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return validationFail("INVALID_REQUEST", "Description contains forbidden control characters");
  }
  return validationOk(trimmed);
}

function validateTagsField(raw: unknown): ValidationResult<readonly string[]> {
  if (raw === undefined || raw === null) return validationOk([]);
  if (!Array.isArray(raw)) {
    return validationFail("INVALID_REQUEST", "Tags must be an array of strings");
  }
  if (raw.length > CLOUD_LIMITS.maxTagsPerRelease) {
    return validationFail(
      "INVALID_REQUEST",
      `At most ${CLOUD_LIMITS.maxTagsPerRelease} tags are allowed`,
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      return validationFail("INVALID_REQUEST", "Each tag must be a string");
    }
    const normalized = item.trim().replace(/\s+/g, " ");
    if (
      normalized.length < CLOUD_LIMITS.minTagLength ||
      normalized.length > CLOUD_LIMITS.maxTagLength ||
      !TAG_RE.test(normalized)
    ) {
      return validationFail(
        "INVALID_REQUEST",
        `Invalid tag "${item}": use 1-${CLOUD_LIMITS.maxTagLength} letters, numbers, spaces, hyphens, or underscores`,
      );
    }
    const dedupeKey = normalized.toLowerCase();
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      out.push(normalized);
    }
  }
  return validationOk(out);
}

function validateVisibilityField(raw: unknown): ValidationResult<CloudVisibility> {
  if (typeof raw !== "string" || !(CLOUD_VISIBILITY_VALUES as readonly string[]).includes(raw)) {
    return validationFail("INVALID_REQUEST", 'visibility must be "unlisted" or "public"');
  }
  return validationOk(raw as CloudVisibility);
}

function validateShareableMetadataText(fields: readonly string[]): ValidationResult<true> {
  const findings = scanTextForSecrets(fields.join("\n"));
  return findings.length
    ? validationFail("SECRET_CONTENT_BLOCKED", "Remove credentials from the release metadata before publishing", { findings })
    : validationOk(true);
}

export function validateReleaseMetadataInput(
  raw: unknown,
): ValidationResult<CloudReleaseMetadataInput> {
  const obj = asPlainRecord(raw);
  if (!obj) return validationFail("INVALID_REQUEST", "Release metadata must be a JSON object");

  const title = validateTitleField(obj.title);
  if (!title.ok) return title;

  const description = validateDescriptionField(obj.description);
  if (!description.ok) return description;

  const tags = validateTagsField(obj.tags);
  if (!tags.ok) return tags;

  const shareable = validateShareableMetadataText([title.value, description.value, ...tags.value]);
  if (!shareable.ok) return shareable;

  const visibility = validateVisibilityField(obj.visibility ?? "unlisted");
  if (!visibility.ok) return visibility;

  let parentReleaseId: string | undefined;
  if (obj.parentReleaseId !== undefined) {
    if (typeof obj.parentReleaseId !== "string" || !isValidReleaseId(obj.parentReleaseId)) {
      return validationFail("INVALID_REQUEST", "parentReleaseId is not a valid releaseId");
    }
    parentReleaseId = obj.parentReleaseId;
  }

  let projectKey: string | undefined;
  if (obj.projectKey !== undefined) {
    if (typeof obj.projectKey !== "string" || !PROJECT_KEY_RE.test(obj.projectKey)) {
      return validationFail("INVALID_REQUEST", "projectKey must be 1-128 safe identifier characters");
    }
    projectKey = obj.projectKey;
  }

  let revisionNumber: number | undefined;
  if (obj.revisionNumber !== undefined) {
    if (
      typeof obj.revisionNumber !== "number" ||
      !Number.isSafeInteger(obj.revisionNumber) ||
      obj.revisionNumber <= 0
    ) {
      return validationFail("INVALID_REQUEST", "revisionNumber must be a positive safe integer");
    }
    revisionNumber = obj.revisionNumber;
  }

  let projectSlug: string | undefined;
  if (obj.projectSlug !== undefined) {
    if (typeof obj.projectSlug !== "string") {
      return validationFail("PROJECT_SLUG_INVALID", "projectSlug must be a string");
    }
    const normalizedSlug = obj.projectSlug.trim().toLowerCase();
    if (!isValidProjectSlug(normalizedSlug)) {
      return validationFail(
        "PROJECT_SLUG_INVALID",
        `projectSlug "${obj.projectSlug}" must be ${CLOUD_LIMITS.minProjectSlugLength}-${CLOUD_LIMITS.maxProjectSlugLength} lowercase alphanumeric/single-hyphen characters and not reserved`,
      );
    }
    projectSlug = normalizedSlug;
  }

  let expectedLatestReleaseId: string | undefined;
  if (obj.expectedLatestReleaseId !== undefined) {
    if (
      typeof obj.expectedLatestReleaseId !== "string" ||
      !isValidReleaseId(obj.expectedLatestReleaseId)
    ) {
      return validationFail(
        "INVALID_REQUEST",
        "expectedLatestReleaseId is not a valid releaseId",
      );
    }
    expectedLatestReleaseId = obj.expectedLatestReleaseId;
  }

  let idempotencyKey: string | undefined;
  if (obj.idempotencyKey !== undefined) {
    if (
      typeof obj.idempotencyKey !== "string" ||
      !IDEMPOTENCY_KEY_RE.test(obj.idempotencyKey.trim())
    ) {
      return validationFail(
        "INVALID_REQUEST",
        `idempotencyKey must be ${CLOUD_LIMITS.minIdempotencyKeyLength}-${CLOUD_LIMITS.maxIdempotencyKeyLength} URL-safe characters`,
      );
    }
    idempotencyKey = obj.idempotencyKey.trim();
  }

  let allowRemix: boolean | undefined;
  if (obj.allowRemix !== undefined) {
    if (typeof obj.allowRemix !== "boolean") {
      return validationFail("INVALID_REQUEST", "allowRemix must be a boolean");
    }
    allowRemix = obj.allowRemix;
  }

  let remixedFromReleaseId: string | undefined;
  if (obj.remixedFromReleaseId !== undefined) {
    if (
      typeof obj.remixedFromReleaseId !== "string" ||
      !isValidReleaseId(obj.remixedFromReleaseId)
    ) {
      return validationFail(
        "INVALID_REQUEST",
        "remixedFromReleaseId is not a valid releaseId",
      );
    }
    remixedFromReleaseId = obj.remixedFromReleaseId;
  }

  return validationOk({
    title: title.value,
    description: description.value,
    tags: tags.value,
    visibility: visibility.value,
    ...(parentReleaseId !== undefined ? { parentReleaseId } : {}),
    ...(projectKey !== undefined ? { projectKey } : {}),
    ...(revisionNumber !== undefined ? { revisionNumber } : {}),
    ...(projectSlug !== undefined ? { projectSlug } : {}),
    ...(expectedLatestReleaseId !== undefined ? { expectedLatestReleaseId } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    ...(allowRemix !== undefined ? { allowRemix } : {}),
    ...(remixedFromReleaseId !== undefined ? { remixedFromReleaseId } : {}),
  });
}

function validateCoverDeclaration(raw: unknown): ValidationResult<CloudCoverDeclaration> {
  const obj = asPlainRecord(raw);
  if (!obj) return validationFail("COVER_INVALID", "Cover declaration must be an object");

  if (
    typeof obj.bytes !== "number" ||
    !Number.isSafeInteger(obj.bytes) ||
    obj.bytes <= 0 ||
    obj.bytes > CLOUD_LIMITS.maxCoverBytes
  ) {
    return validationFail(
      "COVER_INVALID",
      `Cover byte length must be within 1..${CLOUD_LIMITS.maxCoverBytes}`,
    );
  }
  if (!isValidSha256Hex(obj.sha256Hex)) {
    return validationFail("COVER_INVALID", "Cover sha256Hex must be a 64-character lowercase SHA-256 hex digest");
  }
  if (typeof obj.contentType !== "string" || !(obj.contentType in CLOUD_COVER_MIME_TO_EXTENSION)) {
    return validationFail(
      "COVER_INVALID",
      "Cover contentType must be one of image/png, image/jpeg, or image/webp",
    );
  }
  return validationOk({
    bytes: obj.bytes,
    sha256Hex: obj.sha256Hex,
    contentType: obj.contentType as CloudCoverMimeType,
  });
}

export function validateCreatePublishSessionRequest(
  raw: unknown,
  limits?: ManifestValidationLimits,
): ValidationResult<CloudCreatePublishSessionRequest> {
  const obj = asPlainRecord(raw);
  if (!obj) return validationFail("INVALID_REQUEST", "Publish session request must be a JSON object");

  const manifest = validatePublishManifest(obj.manifest, limits);
  if (!manifest.ok) return manifest;

  const metadata = validateReleaseMetadataInput(obj.metadata);
  if (!metadata.ok) return metadata;

  if (obj.expectedProjectAbsent !== undefined && typeof obj.expectedProjectAbsent !== "boolean") {
    return validationFail("INVALID_REQUEST", "expectedProjectAbsent must be a boolean");
  }
  if (obj.expectedProjectAbsent && (!metadata.value.projectKey || metadata.value.expectedLatestReleaseId)) {
    return validationFail(
      "INVALID_REQUEST",
      "expectedProjectAbsent requires projectKey and cannot be combined with expectedLatestReleaseId",
    );
  }

  let cover: CloudCoverDeclaration | undefined;
  if (obj.cover !== undefined) {
    const coverCheck = validateCoverDeclaration(obj.cover);
    if (!coverCheck.ok) return coverCheck;
    cover = coverCheck.value;
  }

  return validationOk({
    manifest: manifest.value,
    metadata: metadata.value,
    ...(cover !== undefined ? { cover } : {}),
    ...(obj.expectedProjectAbsent ? { expectedProjectAbsent: true } : {}),
  });
}

export function validateCommitPublishSessionRequest(
  raw: unknown,
): ValidationResult<CloudCommitPublishSessionRequest> {
  if (raw === undefined || raw === null) return validationOk({});
  const obj = asPlainRecord(raw);
  if (!obj) return validationFail("INVALID_REQUEST", "Commit body must be a JSON object");
  if (obj.turnstileToken !== undefined) {
    if (typeof obj.turnstileToken !== "string" || obj.turnstileToken.trim().length < 8) {
      return validationFail("TURNSTILE_REQUIRED", "Invalid Turnstile token");
    }
    return validationOk({ turnstileToken: obj.turnstileToken.trim() });
  }
  return validationOk({});
}

export function validateUpdateReleaseRequest(
  raw: unknown,
): ValidationResult<CloudUpdateReleaseRequest> {
  const obj = asPlainRecord(raw);
  if (!obj) return validationFail("INVALID_REQUEST", "Update body must be a JSON object");

  // Guard immutability explicitly if a caller attempts to mutate release artifacts or lineage.
  for (const forbidden of [
    "files",
    "manifest",
    "artifactDigestHex",
    "releaseId",
    "entry",
    "engineId",
    "remixedFromReleaseId",
    "projectSlug",
    "projectKey",
    "previousReleaseId",
  ]) {
    if (Object.prototype.hasOwnProperty.call(obj, forbidden)) {
      return validationFail(
        "RELEASE_IMMUTABLE",
        `Release field "${forbidden}" is immutable; publish a new release version instead`,
      );
    }
  }

  let visibility: CloudVisibility | undefined;
  if (obj.visibility !== undefined) {
    const res = validateVisibilityField(obj.visibility);
    if (!res.ok) return res;
    visibility = res.value;
  }

  let title: string | undefined;
  if (obj.title !== undefined) {
    const res = validateTitleField(obj.title);
    if (!res.ok) return res;
    title = res.value;
  }

  let description: string | undefined;
  if (obj.description !== undefined) {
    const res = validateDescriptionField(obj.description);
    if (!res.ok) return res;
    description = res.value;
  }

  let tags: readonly string[] | undefined;
  if (obj.tags !== undefined) {
    const res = validateTagsField(obj.tags);
    if (!res.ok) return res;
    tags = res.value;
  }

  let allowRemix: boolean | undefined;
  if (obj.allowRemix !== undefined) {
    if (typeof obj.allowRemix !== "boolean") {
      return validationFail("INVALID_REQUEST", "allowRemix must be a boolean");
    }
    allowRemix = obj.allowRemix;
  }

  if (
    visibility === undefined &&
    title === undefined &&
    description === undefined &&
    tags === undefined &&
    allowRemix === undefined
  ) {
    return validationFail(
      "INVALID_REQUEST",
      "At least one mutable metadata field (visibility, title, description, tags, allowRemix) must be provided",
    );
  }

  const shareable = validateShareableMetadataText([title ?? "", description ?? "", ...(tags ?? [])]);
  if (!shareable.ok) return shareable;

  return validationOk({
    ...(visibility !== undefined ? { visibility } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(allowRemix !== undefined ? { allowRemix } : {}),
  });
}

export function normalizeCloudFeedSort(
  sort?: CloudFeedSort,
): "latest" | "views" | "likes" | "featured" {
  if (!sort || sort === "newest") return "latest";
  return sort;
}

export function getCloudFeedTimeRangeCutoffIso(
  range?: CloudFeedTimeRange,
  now: Date = new Date(),
): string | null {
  if (!range || range === "all") return null;
  const days =
    range === "week" ? CLOUD_LIMITS.feedWeekWindowDays : CLOUD_LIMITS.feedMonthWindowDays;
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

export function validateFeedQuery(
  raw: Readonly<Record<string, string | number | boolean | undefined>>,
): ValidationResult<CloudFeedQuery> {
  let limit: number = CLOUD_LIMITS.defaultFeedPageSize;
  if (raw.limit !== undefined && raw.limit !== "") {
    const num = typeof raw.limit === "number" ? raw.limit : Number(raw.limit);
    if (!Number.isInteger(num) || num < 1 || num > CLOUD_LIMITS.maxFeedPageSize) {
      return validationFail(
        "INVALID_REQUEST",
        `limit must be an integer between 1 and ${CLOUD_LIMITS.maxFeedPageSize}`,
      );
    }
    limit = num;
  }

  let cursor: string | undefined;
  if (raw.cursor !== undefined && raw.cursor !== "") {
    const str = String(raw.cursor).trim();
    if (str.length > 256 || CONTROL_CHAR_RE.test(str)) {
      return validationFail("INVALID_REQUEST", "Invalid pagination cursor");
    }
    cursor = str;
  }

  let engineId: CloudSupportedEngineId | undefined;
  const rawEngine = raw.engine !== undefined && raw.engine !== "" ? raw.engine : raw.engineId;
  if (rawEngine !== undefined && rawEngine !== "") {
    const eng = String(rawEngine).trim();
    if (!(CLOUD_PHASE1_SUPPORTED_ENGINES as readonly string[]).includes(eng)) {
      return validationFail("UNSUPPORTED_ENGINE", `Unsupported feed engine filter "${eng}"`);
    }
    engineId = eng as CloudSupportedEngineId;
  }

  let tag: string | undefined;
  if (raw.tag !== undefined && raw.tag !== "") {
    const normalizedTag = String(raw.tag).trim();
    if (normalizedTag.length > CLOUD_LIMITS.maxTagLength || !TAG_RE.test(normalizedTag)) {
      return validationFail("INVALID_REQUEST", `Invalid tag filter "${normalizedTag}"`);
    }
    tag = normalizedTag;
  }

  let q: string | undefined;
  if (raw.q !== undefined && raw.q !== "") {
    const queryStr = String(raw.q).trim();
    if (queryStr.length > CLOUD_LIMITS.maxSearchQueryLength || CONTROL_CHAR_RE.test(queryStr)) {
      return validationFail(
        "INVALID_REQUEST",
        `Search query cannot exceed ${CLOUD_LIMITS.maxSearchQueryLength} characters`,
      );
    }
    q = queryStr;
  }

  let sort: CloudFeedSort = "latest";
  if (raw.sort !== undefined && raw.sort !== "") {
    const sortStr = String(raw.sort).trim();
    if (!(CLOUD_FEED_SORT_VALUES as readonly string[]).includes(sortStr)) {
      return validationFail("INVALID_REQUEST", `sort must be one of ${CLOUD_FEED_SORT_VALUES.join(", ")}`);
    }
    sort = sortStr as CloudFeedSort;
  }

  let range: CloudFeedTimeRange = "all";
  if (raw.range !== undefined && raw.range !== "") {
    const rangeStr = String(raw.range).trim();
    if (!(CLOUD_FEED_TIME_RANGE_VALUES as readonly string[]).includes(rangeStr)) {
      return validationFail(
        "INVALID_REQUEST",
        `range must be one of ${CLOUD_FEED_TIME_RANGE_VALUES.join(", ")}`,
      );
    }
    range = rangeStr as CloudFeedTimeRange;
  }

  let mine: boolean | undefined;
  if (raw.mine !== undefined && raw.mine !== "") {
    if (typeof raw.mine === "boolean") {
      if (raw.mine) mine = true;
    } else {
      const mineStr = String(raw.mine).trim().toLowerCase();
      if (mineStr === "true" || mineStr === "1") {
        mine = true;
      } else if (mineStr === "false" || mineStr === "0") {
        mine = undefined;
      } else {
        return validationFail(
          "INVALID_REQUEST",
          'mine must be a boolean ("true", "false", "1", or "0")',
        );
      }
    }
  }

  let dedupeProjects: boolean | undefined;
  if (raw.dedupeProjects !== undefined && raw.dedupeProjects !== "") {
    if (typeof raw.dedupeProjects === "boolean") {
      dedupeProjects = raw.dedupeProjects;
    } else {
      const dedupeStr = String(raw.dedupeProjects).trim().toLowerCase();
      if (dedupeStr === "true" || dedupeStr === "1") {
        dedupeProjects = true;
      } else if (dedupeStr === "false" || dedupeStr === "0") {
        dedupeProjects = false;
      } else {
        return validationFail(
          "INVALID_REQUEST",
          'dedupeProjects must be a boolean ("true", "false", "1", or "0")',
        );
      }
    }
  }

  return validationOk({
    limit,
    sort,
    range,
    ...(mine ? { mine: true } : {}),
    ...(dedupeProjects !== undefined ? { dedupeProjects } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(engineId !== undefined ? { engineId } : {}),
    ...(tag !== undefined ? { tag } : {}),
    ...(q !== undefined ? { q } : {}),
  });
}

/**
 * Resolves effective feed project-deduplication mode:
 * - Public community square (`!query.mine`) defaults to `true` (one latest active card per project)
 * - Creator "My Games" (`query.mine === true`) defaults to `false` unless explicitly enabled
 */
export function shouldDedupeFeedProjects(
  query: Pick<CloudFeedQuery, "mine" | "dedupeProjects">,
): boolean {
  if (query.dedupeProjects !== undefined) return query.dedupeProjects;
  return !query.mine;
}

/**
 * Computes the strictly monotonically increasing cloud revision number for an in-place
 * project update. Preserves an explicit initial revision hint (e.g. local revision 3 on
 * first publish) while guaranteeing every subsequent publish strictly exceeds the prior
 * `latestRevisionNumber`.
 */
export function computeNextMonotonicRevisionNumber(params: {
  readonly currentLatestRevisionNumber?: number | null;
  readonly requestedRevisionNumber?: number | null;
}): number {
  const current =
    typeof params.currentLatestRevisionNumber === "number" &&
    Number.isInteger(params.currentLatestRevisionNumber) &&
    params.currentLatestRevisionNumber > 0
      ? params.currentLatestRevisionNumber
      : 0;
  const requested =
    typeof params.requestedRevisionNumber === "number" &&
    Number.isInteger(params.requestedRevisionNumber) &&
    params.requestedRevisionNumber > 0
      ? params.requestedRevisionNumber
      : 1;
  return Math.max(current + 1, requested);
}

export function validateProjectSlugParam(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string") {
    return validationFail("PROJECT_SLUG_INVALID", "project slug must be a string");
  }
  const trimmed = raw.trim().toLowerCase();
  if (!isValidProjectSlug(trimmed)) {
    return validationFail(
      "PROJECT_SLUG_INVALID",
      `project slug "${raw}" is invalid or reserved`,
    );
  }
  return validationOk(trimmed);
}

export function validateReleaseIdParam(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string") {
    return validationFail("INVALID_REQUEST", "releaseId must be a string");
  }
  const trimmed = raw.trim();
  if (!isValidReleaseId(trimmed)) {
    return validationFail("INVALID_REQUEST", "releaseId is not a valid release identifier");
  }
  return validationOk(trimmed);
}

export function validateReleaseLikeBody(raw: unknown): ValidationResult<Record<string, never>> {
  if (raw === undefined || raw === null) return validationOk({});
  const obj = asPlainRecord(raw);
  if (!obj) return validationFail("INVALID_REQUEST", "Like request body must be a JSON object");
  return validationOk({});
}

export function validateRecordViewRequest(raw: unknown): ValidationResult<CloudRecordViewRequest> {
  if (raw === undefined || raw === null) {
    return validationOk({ source: "portal" });
  }
  const obj = asPlainRecord(raw);
  if (!obj) {
    return validationFail("INVALID_REQUEST", "View request body must be a JSON object");
  }

  let source: CloudViewSource = "portal";
  if (obj.source !== undefined) {
    if (
      typeof obj.source !== "string" ||
      !(CLOUD_VIEW_SOURCES as readonly string[]).includes(obj.source)
    ) {
      return validationFail(
        "INVALID_REQUEST",
        `source must be one of ${CLOUD_VIEW_SOURCES.join(", ")}`,
      );
    }
    source = obj.source as CloudViewSource;
  }

  let sessionNonce: string | undefined;
  if (obj.sessionNonce !== undefined && obj.sessionNonce !== "") {
    if (typeof obj.sessionNonce !== "string") {
      return validationFail("INVALID_REQUEST", "sessionNonce must be a string");
    }
    const trimmed = obj.sessionNonce.trim();
    if (
      trimmed.length < CLOUD_LIMITS.minViewSessionNonceLength ||
      trimmed.length > CLOUD_LIMITS.maxViewSessionNonceLength ||
      !VIEW_SESSION_NONCE_RE.test(trimmed)
    ) {
      return validationFail(
        "INVALID_REQUEST",
        `sessionNonce must be ${CLOUD_LIMITS.minViewSessionNonceLength}-${CLOUD_LIMITS.maxViewSessionNonceLength} URL-safe characters`,
      );
    }
    sessionNonce = trimmed;
  }

  return validationOk({
    source,
    ...(sessionNonce !== undefined ? { sessionNonce } : {}),
  });
}

export function validateCreateReportRequest(raw: unknown): ValidationResult<CloudCreateReportRequest> {
  const obj = asPlainRecord(raw);
  if (!obj) return validationFail("INVALID_REQUEST", "Report request must be a JSON object");

  if (
    typeof obj.reason !== "string" ||
    !(CLOUD_REPORT_REASONS as readonly string[]).includes(obj.reason)
  ) {
    return validationFail(
      "INVALID_REQUEST",
      `reason must be one of ${CLOUD_REPORT_REASONS.join(", ")}`,
    );
  }
  const reason = obj.reason as CloudReportReason;

  const detailsRaw = obj.details ?? "";
  if (typeof detailsRaw !== "string") {
    return validationFail("INVALID_REQUEST", "details must be a string");
  }
  const details = detailsRaw.trim();
  if (details.length > CLOUD_LIMITS.maxReportDetailsLength) {
    return validationFail(
      "INVALID_REQUEST",
      `details cannot exceed ${CLOUD_LIMITS.maxReportDetailsLength} characters`,
    );
  }
  if (CONTROL_CHAR_RE.test(details)) {
    return validationFail("INVALID_REQUEST", "details contains forbidden control characters");
  }

  if (typeof obj.turnstileToken !== "string" || obj.turnstileToken.trim().length < 8) {
    return validationFail("TURNSTILE_REQUIRED", "A valid Turnstile token is required to submit a report");
  }

  return validationOk({
    reason,
    details,
    turnstileToken: obj.turnstileToken.trim(),
  });
}

export function validateAdminTakedownRequest(
  raw: unknown,
): ValidationResult<CloudAdminTakedownRequest> {
  const obj = asPlainRecord(raw);
  if (!obj) return validationFail("INVALID_REQUEST", "Takedown request must be a JSON object");

  if (typeof obj.reason !== "string") {
    return validationFail("INVALID_REQUEST", "Takedown reason is required");
  }
  const reason = obj.reason.trim();
  if (reason.length < 3 || reason.length > CLOUD_LIMITS.maxModerationReasonLength) {
    return validationFail(
      "INVALID_REQUEST",
      `Takedown reason must be 3-${CLOUD_LIMITS.maxModerationReasonLength} characters`,
    );
  }
  if (CONTROL_CHAR_RE.test(reason)) {
    return validationFail("INVALID_REQUEST", "Takedown reason contains forbidden control characters");
  }

  const purgeAssets = obj.purgeAssets !== undefined ? Boolean(obj.purgeAssets) : true;
  const suspendAuthor = obj.suspendAuthor !== undefined ? Boolean(obj.suspendAuthor) : false;

  return validationOk({ reason, purgeAssets, suspendAuthor });
}

export function validateAdminRestoreRequest(
  raw: unknown,
): ValidationResult<CloudAdminRestoreRequest> {
  const obj = asPlainRecord(raw);
  if (!obj) return validationFail("INVALID_REQUEST", "Restore request must be a JSON object");
  if (typeof obj.reason !== "string") {
    return validationFail("INVALID_REQUEST", "Restore reason is required");
  }
  const reason = obj.reason.trim();
  if (reason.length < 3 || reason.length > CLOUD_LIMITS.maxModerationReasonLength) {
    return validationFail(
      "INVALID_REQUEST",
      `Restore reason must be 3-${CLOUD_LIMITS.maxModerationReasonLength} characters`,
    );
  }
  if (CONTROL_CHAR_RE.test(reason)) {
    return validationFail("INVALID_REQUEST", "Restore reason contains forbidden control characters");
  }
  return validationOk({ reason });
}

/**
 * Convenience validator for staging file upload route path parameters.
 */
export function validateStagingFileRoutePath(rawRelPath: string): ValidationResult<string> {
  return validateSafeRelativeArtifactPath(rawRelPath);
}

/**
 * Convenience validator for Remix file download route path parameters
 * (`/api/v1/releases/:id/remix-bundle/files/<relPath>`).
 */
export function validateRemixFileRoutePath(rawRelPath: string): ValidationResult<string> {
  return validateSafeRemixRelativePath(rawRelPath);
}
