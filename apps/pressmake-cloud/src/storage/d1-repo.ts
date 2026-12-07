/**
 * Parameterized D1 data access repository for PressMake Cloud Phase 1.
 * All hot queries use composite indexes + opaque keyset cursors (zero OFFSET / full-table scans).
 * Audit logs are strictly append-only.
 */

import {
  CLOUD_FEED_TIME_RANGE_VALUES,
  CLOUD_LIMITS,
  buildPortalCoverUrl,
  buildPortalPlayUrl,
  buildPortalProjectUrl,
  buildSandboxOrigin,
  computeNextMonotonicRevisionNumber,
  formatProjectSlugCandidate,
  getCloudFeedTimeRangeCutoffIso,
  normalizeCloudFeedSort,
  shouldDedupeFeedProjects,
  type CloudAuthIntent,
  type CloudAuthProvider,
  type CloudCommunityReleaseCard,
  type CloudCoverExtension,
  type CloudErrorCode,
  type CloudFeedQuery,
  type CloudFeedTimeRange,
  type CloudModerationAction,
  type CloudModerationAuditLogEntry,
  type CloudProjectRevisionSummary,
  type CloudPublishManifestFile,
  type CloudPublishedRelease,
  type CloudReleaseStatus,
  type CloudReportReason,
  type CloudReportRecord,
  type CloudStableProjectPointer,
  type CloudSupportedEngineId,
  type CloudSupportedServingProfile,
  type CloudUserProfile,
  type CloudVisibility,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";
import type { D1Database, D1PreparedStatement } from "../cf-types.js";
import type { ResolvedCloudQuotas } from "../env.js";

type PublishCommitConflictCode = Extract<CloudErrorCode,
  "REVISION_CONFLICT" | "PROJECT_SLUG_CONFLICT" | "REMIX_NOT_ALLOWED" | "STAGING_INCOMPLETE" | "RELEASE_IMMUTABLE">;

export class PublishCommitConflictError extends Error {
  public readonly code: PublishCommitConflictCode;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: PublishCommitConflictCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "PublishCommitConflictError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

// ============================================================================
// Pure Web-Standard Base64url Cursor Codec
// ============================================================================

function encodeBase64UrlUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeBase64UrlUtf8(raw: string): string | null {
  try {
    const padded = raw.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (raw.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

export interface ReleaseFeedCursor {
  readonly p: string;
  readonly id: string;
  readonly r?: CloudFeedTimeRange;
  readonly f?: number;
  readonly v?: number;
  readonly l?: number;
}

export interface TimestampIdCursor {
  readonly t: string;
  readonly id: string;
}

export function encodeReleaseFeedCursor(cursor: ReleaseFeedCursor): string {
  return encodeBase64UrlUtf8(JSON.stringify(cursor));
}

export function decodeReleaseFeedCursor(raw: string): ReleaseFeedCursor | null {
  const text = decodeBase64UrlUtf8(raw);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed.p !== "string" || typeof parsed.id !== "string") return null;
    if (parsed.r !== undefined && !CLOUD_FEED_TIME_RANGE_VALUES.includes(parsed.r as CloudFeedTimeRange)) {
      return null;
    }
    if (parsed.f !== undefined && (typeof parsed.f !== "number" || !Number.isInteger(parsed.f))) {
      return null;
    }
    if (
      parsed.v !== undefined &&
      (typeof parsed.v !== "number" || !Number.isInteger(parsed.v) || parsed.v < 0)
    ) {
      return null;
    }
    if (
      parsed.l !== undefined &&
      (typeof parsed.l !== "number" || !Number.isInteger(parsed.l) || parsed.l < 0)
    ) {
      return null;
    }
    const sortKeyCount =
      (parsed.f !== undefined ? 1 : 0) +
      (parsed.v !== undefined ? 1 : 0) +
      (parsed.l !== undefined ? 1 : 0);
    if (sortKeyCount > 1) {
      return null;
    }
    return {
      p: parsed.p,
      id: parsed.id,
      ...(parsed.r !== undefined ? { r: parsed.r as CloudFeedTimeRange } : {}),
      ...(parsed.f !== undefined ? { f: parsed.f } : {}),
      ...(parsed.v !== undefined ? { v: parsed.v } : {}),
      ...(parsed.l !== undefined ? { l: parsed.l } : {}),
    };
  } catch {
    return null;
  }
}

export function isCursorCompatibleWithFeedQuery(
  cursor: ReleaseFeedCursor,
  query: CloudFeedQuery,
): boolean {
  if ((cursor.r ?? "all") !== (query.range ?? "all")) return false;
  const normalized = normalizeCloudFeedSort(query.sort);
  if (normalized === "views") {
    return cursor.v !== undefined && cursor.f === undefined && cursor.l === undefined;
  }
  if (normalized === "likes") {
    return cursor.l !== undefined && cursor.f === undefined && cursor.v === undefined;
  }
  if (normalized === "featured") {
    return cursor.f !== undefined && cursor.v === undefined && cursor.l === undefined;
  }
  return cursor.f === undefined && cursor.v === undefined && cursor.l === undefined;
}

export function encodeTimestampIdCursor(cursor: TimestampIdCursor): string {
  return encodeBase64UrlUtf8(JSON.stringify(cursor));
}

export function decodeTimestampIdCursor(raw: string): TimestampIdCursor | null {
  const text = decodeBase64UrlUtf8(raw);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed.t !== "string" || typeof parsed.id !== "string") return null;
    return { t: parsed.t, id: parsed.id };
  } catch {
    return null;
  }
}

function escapeSqlLike(input: string): string {
  return input.replace(/[\\%_]/g, "\\$&");
}

function parseTagsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseMetadataJson(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed metadata
  }
  return undefined;
}

// ============================================================================
// Internal Row Records
// ============================================================================

export interface DbUserRow {
  readonly id: string;
  readonly handle: string;
  readonly display_name: string;
  readonly avatar_url: string | null;
  readonly is_admin: number;
  readonly suspended_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface DbSessionWithUser {
  readonly tokenHash: string;
  readonly sessionType: "web" | "desktop";
  readonly expiresAt: string;
  readonly user: CloudUserProfile;
  readonly suspendedAt: string | null;
}

export interface DbOAuthStateRow {
  readonly state_hash: string;
  readonly provider: "github";
  readonly intent: CloudAuthIntent;
  readonly desktop_state: string | null;
  readonly code_challenge: string | null;
  readonly desktop_callback_port: number | null;
  readonly return_to: string | null;
  readonly expires_at: string;
  readonly consumed_at: string | null;
  readonly created_at: string;
}

export interface DbEmailOtpRow {
  readonly id: string;
  readonly email: string;
  readonly code_hash: string;
  readonly salt: string;
  readonly attempts: number;
  readonly max_attempts: number;
  readonly expires_at: string;
  readonly consumed_at: string | null;
  readonly request_ip_hash: string;
  readonly created_at: string;
}

export interface DbDesktopAuthCodeRow {
  readonly code_hash: string;
  readonly user_id: string;
  readonly desktop_state: string;
  readonly code_challenge: string;
  readonly failed_attempts: number;
  readonly expires_at: string;
  readonly consumed_at: string | null;
  readonly created_at: string;
}

export interface DbProjectRow {
  readonly project_id: string;
  readonly author_id: string;
  readonly project_key: string;
  readonly slug: string;
  readonly latest_release_id: string;
  readonly latest_revision_number: number;
  readonly release_count: number;
  readonly status: CloudReleaseStatus;
  readonly visibility: CloudVisibility;
  readonly total_view_count: number;
  readonly total_like_count: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface DbPublishSessionRow {
  readonly commit_started_at: string | null;
  readonly upload_started: number;
  readonly session_id: string;
  readonly release_id: string;
  readonly user_id: string;
  readonly status: "open" | "committed" | "aborted" | "expired";
  readonly engine_id: CloudSupportedEngineId;
  readonly serving_profile: CloudSupportedServingProfile;
  readonly entry: string;
  readonly artifact_digest_hex: string;
  readonly requires_wasm_eval: number;
  readonly total_bytes: number;
  readonly file_count: number;
  readonly title: string;
  readonly description: string;
  readonly tags_json: string;
  readonly visibility: CloudVisibility;
  readonly parent_release_id: string | null;
  readonly project_key: string | null;
  readonly revision_number: number | null;
  readonly project_slug: string | null;
  readonly expected_latest_release_id: string | null;
  readonly expected_project_absent: number;
  readonly idempotency_key: string | null;
  readonly idempotency_payload_hash: string | null;
  readonly allow_remix: number;
  readonly remixed_from_release_id: string | null;
  readonly remixed_from_title: string | null;
  readonly remixed_from_author_handle: string | null;
  readonly cover_required: number;
  readonly cover_expected_bytes: number | null;
  readonly cover_expected_sha256: string | null;
  readonly cover_expected_mime: string | null;
  readonly cover_uploaded: number;
  readonly cover_extension: CloudCoverExtension | null;
  readonly cover_width: number | null;
  readonly cover_height: number | null;
  readonly client_ip_hash: string;
  readonly quota_window_day: string;
  readonly quota_reserved: number;
  readonly expires_at: string;
  readonly created_at: string;
  readonly committed_at: string | null;
}

export interface DbPublishSessionFileRow {
  readonly session_id: string;
  readonly rel_path: string;
  readonly bytes: number;
  readonly sha256_hex: string;
  readonly content_type: string;
  readonly uploaded: number;
  readonly uploaded_at: string | null;
}

export interface DbReleaseWithAuthorRow {
  readonly release_id: string;
  readonly author_id: string;
  readonly title: string;
  readonly description: string;
  readonly tags_json: string;
  readonly engine_id: CloudSupportedEngineId;
  readonly serving_profile: CloudSupportedServingProfile;
  readonly visibility: CloudVisibility;
  readonly status: CloudReleaseStatus;
  readonly featured_rank: number;
  readonly view_count: number;
  readonly like_count: number;
  readonly entry: string;
  readonly total_bytes: number;
  readonly file_count: number;
  readonly artifact_digest_hex: string;
  readonly requires_wasm_eval: number;
  readonly cover_extension: CloudCoverExtension | null;
  readonly cover_bytes: number;
  readonly cover_width: number | null;
  readonly cover_height: number | null;
  readonly assets_purged: number;
  readonly parent_release_id: string | null;
  readonly previous_release_id: string | null;
  readonly project_key: string | null;
  readonly project_slug: string | null;
  readonly revision_number: number | null;
  readonly is_project_latest: number;
  readonly allow_remix: number;
  readonly remixed_from_release_id: string | null;
  readonly remixed_from_title: string | null;
  readonly remixed_from_author_handle: string | null;
  readonly remix_count: number;
  readonly project_total_view_count: number | null;
  readonly project_total_like_count: number | null;
  readonly published_at: string;
  readonly updated_at: string;
  readonly author_handle: string;
  readonly author_display_name: string;
  readonly author_avatar_url: string | null;
}

export interface DbReleaseFileRow {
  readonly release_id: string;
  readonly rel_path: string;
  readonly bytes: number;
  readonly sha256_hex: string;
  readonly content_type: string;
}

export interface DbReportRow {
  readonly report_id: string;
  readonly release_id: string;
  readonly reason: CloudReportReason;
  readonly details: string;
  readonly status: "open" | "resolved" | "dismissed";
  readonly reporter_type: "user" | "anonymous";
  readonly reporter_hash: string;
  readonly reporter_ip_hash: string;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

export interface DbAuditLogRow {
  readonly audit_log_id: string;
  readonly action: CloudModerationAction;
  readonly target_release_id: string | null;
  readonly target_user_id: string | null;
  readonly actor_id: string;
  readonly actor_role: "system" | "admin" | "author";
  readonly reason: string;
  readonly metadata_json: string | null;
  readonly created_at: string;
}

interface AuditLogWrite {
  readonly auditLogId: string;
  readonly action: CloudModerationAction;
  readonly targetReleaseId?: string;
  readonly targetUserId?: string;
  readonly actorId: string;
  readonly actorRole: "system" | "admin" | "author";
  readonly reason: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly nowIso: string;
}

export interface MapReleaseEngagementOptions {
  readonly viewerHasLiked?: boolean;
}

export function mapReleaseRowToPublished(
  row: DbReleaseWithAuthorRow,
  origins: NormalizedCloudOriginConfig,
  options?: MapReleaseEngagementOptions,
): CloudPublishedRelease {
  const coverUrl = row.cover_extension
    ? buildPortalCoverUrl(row.release_id, row.cover_extension, origins)
    : undefined;
  const projectUrl = row.project_slug
    ? buildPortalProjectUrl(row.project_slug, origins)
    : undefined;
  return {
    releaseId: row.release_id,
    title: row.title,
    description: row.description,
    tags: parseTagsJson(row.tags_json),
    engineId: row.engine_id,
    servingProfile: row.serving_profile,
    visibility: row.visibility,
    status: row.status,
    entry: row.entry,
    totalBytes: row.total_bytes,
    fileCount: row.file_count,
    artifactDigestHex: row.artifact_digest_hex,
    requiresWasmEval: row.requires_wasm_eval === 1,
    playUrl: buildPortalPlayUrl(row.release_id, origins),
    sandboxOrigin: buildSandboxOrigin(row.release_id, origins),
    ...(coverUrl !== undefined ? { coverUrl } : {}),
    ...(row.cover_width !== null ? { coverWidth: row.cover_width } : {}),
    ...(row.cover_height !== null ? { coverHeight: row.cover_height } : {}),
    ...(row.parent_release_id !== null ? { parentReleaseId: row.parent_release_id } : {}),
    ...(row.previous_release_id !== null ? { previousReleaseId: row.previous_release_id } : {}),
    ...(row.project_key !== null ? { projectKey: row.project_key } : {}),
    ...(row.project_slug !== null ? { projectSlug: row.project_slug } : {}),
    ...(projectUrl !== undefined ? { projectUrl } : {}),
    ...(row.revision_number !== null ? { revisionNumber: row.revision_number } : {}),
    isLatestRelease: row.is_project_latest === 1,
    author: {
      id: row.author_id,
      handle: row.author_handle,
      displayName: row.author_display_name,
      ...(row.author_avatar_url !== null ? { avatarUrl: row.author_avatar_url } : {}),
    },
    ...(row.author_avatar_url !== null ? { authorAvatarUrl: row.author_avatar_url } : {}),
    viewCount: row.view_count,
    likeCount: row.like_count,
    ...(row.project_total_view_count !== null
      ? { projectTotalViewCount: row.project_total_view_count }
      : {}),
    ...(row.project_total_like_count !== null
      ? { projectTotalLikeCount: row.project_total_like_count }
      : {}),
    ...(options?.viewerHasLiked !== undefined ? { viewerHasLiked: options.viewerHasLiked } : {}),
    allowRemix: row.allow_remix === 1,
    ...(row.remixed_from_release_id !== null && row.remixed_from_title !== null
      ? { remixedFromReleaseId: row.remixed_from_release_id }
      : {}),
    ...(row.remixed_from_title !== null ? { remixedFromTitle: row.remixed_from_title } : {}),
    ...(row.remixed_from_author_handle !== null
      ? { remixedFromAuthorHandle: row.remixed_from_author_handle }
      : {}),
    remixCount: row.remix_count,
    publishedAt: row.published_at,
    updatedAt: row.updated_at,
  };
}

export function mapReleaseRowToFeedCard(
  row: DbReleaseWithAuthorRow,
  origins: NormalizedCloudOriginConfig,
  options?: MapReleaseEngagementOptions,
): CloudCommunityReleaseCard {
  const coverUrl = row.cover_extension
    ? buildPortalCoverUrl(row.release_id, row.cover_extension, origins)
    : undefined;
  const projectSlug = row.is_project_latest === 1 ? row.project_slug : null;
  const projectUrl = projectSlug
    ? buildPortalProjectUrl(projectSlug, origins)
    : undefined;
  return {
    releaseId: row.release_id,
    title: row.title,
    description: row.description,
    tags: parseTagsJson(row.tags_json),
    engineId: row.engine_id,
    playUrl: buildPortalPlayUrl(row.release_id, origins),
    ...(projectSlug !== null ? { projectSlug } : {}),
    ...(projectUrl !== undefined ? { projectUrl } : {}),
    ...(row.revision_number !== null ? { revisionNumber: row.revision_number } : {}),
    ...(coverUrl !== undefined ? { coverUrl } : {}),
    totalBytes: row.total_bytes,
    author: {
      id: row.author_id,
      handle: row.author_handle,
      displayName: row.author_display_name,
      ...(row.author_avatar_url !== null ? { avatarUrl: row.author_avatar_url } : {}),
    },
    ...(row.author_avatar_url !== null ? { authorAvatarUrl: row.author_avatar_url } : {}),
    viewCount: row.view_count,
    likeCount: row.like_count,
    ...(projectSlug !== null && row.project_total_view_count !== null
      ? { projectTotalViewCount: row.project_total_view_count }
      : {}),
    ...(projectSlug !== null && row.project_total_like_count !== null
      ? { projectTotalLikeCount: row.project_total_like_count }
      : {}),
    ...(options?.viewerHasLiked !== undefined ? { viewerHasLiked: options.viewerHasLiked } : {}),
    allowRemix: row.allow_remix === 1,
    ...(row.remixed_from_release_id !== null && row.remixed_from_title !== null
      ? { remixedFromReleaseId: row.remixed_from_release_id }
      : {}),
    ...(row.remixed_from_title !== null ? { remixedFromTitle: row.remixed_from_title } : {}),
    ...(row.remixed_from_author_handle !== null
      ? { remixedFromAuthorHandle: row.remixed_from_author_handle }
      : {}),
    remixCount: row.remix_count,
    publishedAt: row.published_at,
  };
}

export function mapProjectRowToPointer(
  row: DbProjectRow,
  latestRelease: Pick<DbReleaseWithAuthorRow, "previous_release_id">,
  origins: NormalizedCloudOriginConfig,
): CloudStableProjectPointer {
  return {
    slug: row.slug,
    projectKey: row.project_key,
    projectUrl: buildPortalProjectUrl(row.slug, origins),
    latestReleaseId: row.latest_release_id,
    latestRevisionNumber: row.latest_revision_number,
    ...(latestRelease.previous_release_id !== null
      ? { previousReleaseId: latestRelease.previous_release_id }
      : {}),
    releaseCount: row.release_count,
    status: row.status,
    visibility: row.visibility,
    totalViewCount: row.total_view_count,
    totalLikeCount: row.total_like_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapReleaseRowToRevisionSummary(
  row: DbReleaseWithAuthorRow,
  origins: NormalizedCloudOriginConfig,
): CloudProjectRevisionSummary {
  const coverUrl = row.cover_extension
    ? buildPortalCoverUrl(row.release_id, row.cover_extension, origins)
    : undefined;
  return {
    releaseId: row.release_id,
    revisionNumber: row.revision_number ?? 1,
    title: row.title,
    visibility: row.visibility,
    status: row.status,
    playUrl: buildPortalPlayUrl(row.release_id, origins),
    ...(coverUrl !== undefined ? { coverUrl } : {}),
    publishedAt: row.published_at,
  };
}

// ============================================================================
// Repository Implementation
// ============================================================================

const RELEASE_SELECT_COLUMNS = `
  r.release_id, r.author_id, r.title, r.description, r.tags_json,
  r.engine_id, r.serving_profile, r.visibility, r.status, r.featured_rank,
  r.view_count, r.like_count,
  r.entry, r.total_bytes, r.file_count, r.artifact_digest_hex, r.requires_wasm_eval,
  r.cover_extension, r.cover_bytes, r.cover_width, r.cover_height, r.assets_purged,
  r.parent_release_id, r.previous_release_id, r.project_key,
  COALESCE(r.project_slug, p.slug) AS project_slug,
  r.revision_number, r.is_project_latest,
  r.allow_remix, r.remixed_from_release_id, r.remix_count,
  CASE WHEN src.status = 'active' AND src.visibility = 'public' AND src.assets_purged = 0
    THEN r.remixed_from_title END AS remixed_from_title,
  CASE WHEN src.status = 'active' AND src.visibility = 'public' AND src.assets_purged = 0
    THEN r.remixed_from_author_handle END AS remixed_from_author_handle,
  p.total_view_count AS project_total_view_count,
  p.total_like_count AS project_total_like_count,
  r.published_at, r.updated_at,
  u.handle AS author_handle, u.display_name AS author_display_name, u.avatar_url AS author_avatar_url
`;

const RELEASE_JOIN_CLAUSE = `
  FROM releases r
  INNER JOIN users u ON u.id = r.author_id
  LEFT JOIN projects p
    ON r.project_key IS NOT NULL
   AND p.author_id = r.author_id
   AND p.project_key = r.project_key
  LEFT JOIN releases src ON src.release_id = r.remixed_from_release_id
`;

export class CloudD1Repo {
  public readonly db: D1Database;

  public constructor(db: D1Database) {
    this.db = db;
  }

  // --------------------------------------------------------------------------
  // Users & Identities
  // --------------------------------------------------------------------------

  public async getUserProviders(userId: string): Promise<CloudAuthProvider[]> {
    const res = await this.db
      .prepare("SELECT DISTINCT provider FROM user_identities WHERE user_id = ? ORDER BY provider ASC")
      .bind(userId)
      .all<{ provider: CloudAuthProvider }>();
    return res.results.map((r) => r.provider);
  }

  public async getUserById(
    userId: string,
  ): Promise<{ readonly profile: CloudUserProfile; readonly suspendedAt: string | null } | null> {
    const row = await this.db
      .prepare("SELECT * FROM users WHERE id = ?")
      .bind(userId)
      .first<DbUserRow>();
    if (!row) return null;
    const providers = await this.getUserProviders(row.id);
    return {
      profile: {
        id: row.id,
        handle: row.handle,
        displayName: row.display_name,
        ...(row.avatar_url !== null ? { avatarUrl: row.avatar_url } : {}),
        providers,
        isAdmin: row.is_admin === 1,
        createdAt: row.created_at,
      },
      suspendedAt: row.suspended_at,
    };
  }

  public async findOrCreateUserByIdentity(params: {
    readonly provider: CloudAuthProvider;
    readonly providerSubject: string;
    readonly email?: string;
    readonly preferredHandle: string;
    readonly displayName: string;
    readonly avatarUrl?: string;
    readonly newUserId: string;
    readonly newIdentityId: string;
    readonly uniqueHandleSuffix: string;
    readonly nowIso: string;
  }): Promise<{ readonly profile: CloudUserProfile; readonly suspendedAt: string | null }> {
    const existing = await this.db
      .prepare(
        "SELECT user_id FROM user_identities WHERE provider = ? AND provider_subject = ?",
      )
      .bind(params.provider, params.providerSubject)
      .first<{ user_id: string }>();

    if (existing) {
      if (params.provider === "github") {
        await this.db
          .prepare(
            "UPDATE users SET display_name = ?, avatar_url = COALESCE(?, avatar_url), updated_at = ? WHERE id = ?",
          )
          .bind(params.displayName, params.avatarUrl ?? null, params.nowIso, existing.user_id)
          .run();
      }
      const found = await this.getUserById(existing.user_id);
      if (found) return found;
    }

    const baseHandle = sanitizeHandle(params.preferredHandle);
    let candidateHandle = baseHandle;
    const taken = await this.db
      .prepare("SELECT id FROM users WHERE handle = ?")
      .bind(candidateHandle)
      .first<{ id: string }>();
    if (taken) {
      candidateHandle = `${baseHandle.slice(0, 22)}_${params.uniqueHandleSuffix}`;
    }

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO users (id, handle, display_name, avatar_url, is_admin, suspended_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, NULL, ?, ?)`,
        )
        .bind(
          params.newUserId,
          candidateHandle,
          params.displayName,
          params.avatarUrl ?? null,
          params.nowIso,
          params.nowIso,
        ),
      this.db
        .prepare(
          `INSERT INTO user_identities (id, user_id, provider, provider_subject, email, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          params.newIdentityId,
          params.newUserId,
          params.provider,
          params.providerSubject,
          params.email ?? null,
          params.nowIso,
        ),
    ]);

    return {
      profile: {
        id: params.newUserId,
        handle: candidateHandle,
        displayName: params.displayName,
        ...(params.avatarUrl !== undefined ? { avatarUrl: params.avatarUrl } : {}),
        providers: [params.provider],
        isAdmin: false,
        createdAt: params.nowIso,
      },
      suspendedAt: null,
    };
  }

  public async suspendUserAndRevokeSessions(userId: string, nowIso: string): Promise<void> {
    await this.db.batch([
      this.db
        .prepare("UPDATE users SET suspended_at = COALESCE(suspended_at, ?), updated_at = ? WHERE id = ?")
        .bind(nowIso, nowIso, userId),
      this.db
        .prepare("UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?")
        .bind(nowIso, userId),
    ]);
  }

  // --------------------------------------------------------------------------
  // Sessions
  // --------------------------------------------------------------------------

  public async createSession(params: {
    readonly tokenHash: string;
    readonly userId: string;
    readonly sessionType: "web" | "desktop";
    readonly expiresAt: string;
    readonly nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO sessions (token_hash, user_id, session_type, expires_at, revoked_at, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?)`,
      )
      .bind(
        params.tokenHash,
        params.userId,
        params.sessionType,
        params.expiresAt,
        params.nowIso,
        params.nowIso,
      )
      .run();
  }

  public async findActiveSession(tokenHash: string, nowIso: string): Promise<DbSessionWithUser | null> {
    const row = await this.db
      .prepare(
        `SELECT s.token_hash, s.session_type, s.expires_at,
                u.id, u.handle, u.display_name, u.avatar_url, u.is_admin, u.suspended_at, u.created_at
         FROM sessions s
         INNER JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`,
      )
      .bind(tokenHash, nowIso)
      .first<{
        token_hash: string;
        session_type: "web" | "desktop";
        expires_at: string;
        id: string;
        handle: string;
        display_name: string;
        avatar_url: string | null;
        is_admin: number;
        suspended_at: string | null;
        created_at: string;
      }>();
    if (!row) return null;
    const providers = await this.getUserProviders(row.id);
    return {
      tokenHash: row.token_hash,
      sessionType: row.session_type,
      expiresAt: row.expires_at,
      suspendedAt: row.suspended_at,
      user: {
        id: row.id,
        handle: row.handle,
        displayName: row.display_name,
        ...(row.avatar_url !== null ? { avatarUrl: row.avatar_url } : {}),
        providers,
        isAdmin: row.is_admin === 1,
        createdAt: row.created_at,
      },
    };
  }

  public async revokeSession(tokenHash: string, nowIso: string): Promise<void> {
    await this.db
      .prepare("UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ?")
      .bind(nowIso, tokenHash)
      .run();
  }

  // --------------------------------------------------------------------------
  // OAuth States
  // --------------------------------------------------------------------------

  public async createOAuthState(params: {
    readonly stateHash: string;
    readonly provider: "github";
    readonly intent: CloudAuthIntent;
    readonly desktopState?: string;
    readonly codeChallenge?: string;
    readonly desktopCallbackPort?: number;
    readonly returnTo?: string;
    readonly expiresAt: string;
    readonly nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO oauth_states (
           state_hash, provider, intent, desktop_state, code_challenge,
           desktop_callback_port, return_to, expires_at, consumed_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .bind(
        params.stateHash,
        params.provider,
        params.intent,
        params.desktopState ?? null,
        params.codeChallenge ?? null,
        params.desktopCallbackPort ?? null,
        params.returnTo ?? null,
        params.expiresAt,
        params.nowIso,
      )
      .run();
  }

  public async consumeOAuthState(stateHash: string, nowIso: string): Promise<DbOAuthStateRow | null> {
    const row = await this.db
      .prepare(
        "SELECT * FROM oauth_states WHERE state_hash = ? AND consumed_at IS NULL AND expires_at > ?",
      )
      .bind(stateHash, nowIso)
      .first<DbOAuthStateRow>();
    if (!row) return null;

    const updated = await this.db
      .prepare("UPDATE oauth_states SET consumed_at = ? WHERE state_hash = ? AND consumed_at IS NULL")
      .bind(nowIso, stateHash)
      .run();
    if ((updated.meta.changes ?? 0) !== 1) return null;
    return row;
  }

  // --------------------------------------------------------------------------
  // Email OTPs
  // --------------------------------------------------------------------------

  public async getLatestEmailOtp(email: string): Promise<DbEmailOtpRow | null> {
    return this.db
      .prepare(
        `SELECT * FROM email_otps
         WHERE email = ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .bind(email)
      .first<DbEmailOtpRow>();
  }

  public async getLatestUnconsumedEmailOtp(email: string): Promise<DbEmailOtpRow | null> {
    return this.db
      .prepare(
        `SELECT * FROM email_otps
         WHERE email = ? AND consumed_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .bind(email)
      .first<DbEmailOtpRow>();
  }

  public async createEmailOtp(params: {
    readonly id: string;
    readonly email: string;
    readonly codeHash: string;
    readonly salt: string;
    readonly maxAttempts: number;
    readonly expiresAt: string;
    readonly requestIpHash: string;
    readonly nowIso: string;
    readonly cooldownCutoff: string;
    readonly requestHour: string;
    readonly emailScope: string;
    readonly emailLimit: number;
    readonly ipLimit: number;
  }): Promise<boolean> {
    const scopes = [params.emailScope, `otp_ip:${params.requestIpHash}`];
    const [created] = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO email_otps (
             id, email, code_hash, salt, attempts, max_attempts,
             expires_at, consumed_at, request_ip_hash, created_at
           ) SELECT ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM email_otps WHERE email = ? AND created_at > ?)
             AND COALESCE((SELECT value FROM quota_counters WHERE scope_key = ? AND metric = 'otp_requests' AND window_key = ?), 0) < ?
             AND COALESCE((SELECT value FROM quota_counters WHERE scope_key = ? AND metric = 'otp_requests' AND window_key = ?), 0) < ?`,
        )
        .bind(
          params.id,
          params.email,
          params.codeHash,
          params.salt,
          params.maxAttempts,
          params.expiresAt,
          params.requestIpHash,
          params.nowIso,
          params.email, params.cooldownCutoff,
          scopes[0], params.requestHour, params.emailLimit,
          scopes[1], params.requestHour, params.ipLimit,
        ),
      this.db.prepare(`UPDATE email_otps SET consumed_at = ? WHERE email = ? AND id <> ? AND consumed_at IS NULL
                       AND EXISTS (SELECT 1 FROM email_otps WHERE id = ?)`)
        .bind(params.nowIso, params.email, params.id, params.id),
      ...scopes.map((scope) => this.db.prepare(
        `INSERT INTO quota_counters (scope_key, metric, window_key, value, updated_at)
         SELECT ?, 'otp_requests', ?, 1, ? WHERE EXISTS (SELECT 1 FROM email_otps WHERE id = ?)
         ON CONFLICT(scope_key, metric, window_key) DO UPDATE SET value = value + 1, updated_at = excluded.updated_at`,
      ).bind(scope, params.requestHour, params.nowIso, params.id)),
    ]);
    return created?.meta.changes === 1;
  }

  public async deleteEmailOtpById(id: string): Promise<void> {
    await this.db.prepare("DELETE FROM email_otps WHERE id = ?").bind(id).run();
  }

  public async incrementEmailOtpAttempts(id: string, nowIso: string): Promise<number> {
    await this.db
      .prepare(`UPDATE email_otps SET attempts = attempts + 1
                WHERE id = ? AND consumed_at IS NULL AND expires_at > ? AND attempts < max_attempts`)
      .bind(id, nowIso)
      .run();
    const row = await this.db
      .prepare("SELECT attempts FROM email_otps WHERE id = ?")
      .bind(id)
      .first<{ attempts: number }>();
    return row?.attempts ?? 0;
  }

  public async consumeEmailOtp(id: string, nowIso: string): Promise<boolean> {
    const res = await this.db
      .prepare(`UPDATE email_otps SET consumed_at = ?
                WHERE id = ? AND consumed_at IS NULL AND expires_at > ? AND attempts < max_attempts`)
      .bind(nowIso, id, nowIso)
      .run();
    return (res.meta.changes ?? 0) === 1;
  }

  // --------------------------------------------------------------------------
  // Desktop PKCE Auth Codes
  // --------------------------------------------------------------------------

  public async createDesktopAuthCode(params: {
    readonly codeHash: string;
    readonly userId: string;
    readonly desktopState: string;
    readonly codeChallenge: string;
    readonly expiresAt: string;
    readonly nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO desktop_auth_codes (
           code_hash, user_id, desktop_state, code_challenge,
           failed_attempts, expires_at, consumed_at, created_at
         ) VALUES (?, ?, ?, ?, 0, ?, NULL, ?)`,
      )
      .bind(
        params.codeHash,
        params.userId,
        params.desktopState,
        params.codeChallenge,
        params.expiresAt,
        params.nowIso,
      )
      .run();
  }

  public async getDesktopAuthCode(codeHash: string): Promise<DbDesktopAuthCodeRow | null> {
    return this.db
      .prepare("SELECT * FROM desktop_auth_codes WHERE code_hash = ?")
      .bind(codeHash)
      .first<DbDesktopAuthCodeRow>();
  }

  public async incrementDesktopAuthCodeFailures(codeHash: string, nowIso: string, maxAttempts: number): Promise<void> {
    await this.db
      .prepare(`UPDATE desktop_auth_codes SET failed_attempts = failed_attempts + 1
                WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ? AND failed_attempts < ?`)
      .bind(codeHash, nowIso, maxAttempts)
      .run();
  }

  public async consumeDesktopAuthCode(codeHash: string, nowIso: string, maxAttempts: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE desktop_auth_codes SET consumed_at = ?
         WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ? AND failed_attempts < ?`,
      )
      .bind(nowIso, codeHash, nowIso, maxAttempts)
      .run();
    return (res.meta.changes ?? 0) === 1;
  }

  // --------------------------------------------------------------------------
  // Quota Counters & Storage Usage
  // --------------------------------------------------------------------------

  public async getQuotaCounter(scopeKey: string, metric: string, windowKey: string): Promise<number> {
    const row = await this.db
      .prepare(
        "SELECT value FROM quota_counters WHERE scope_key = ? AND metric = ? AND window_key = ?",
      )
      .bind(scopeKey, metric, windowKey)
      .first<{ value: number }>();
    return row?.value ?? 0;
  }

  public async consumeHourlyRateLimit(params: {
    readonly checks: readonly {
      readonly scopeKey: string;
      readonly metric: string;
      readonly limit: number;
    }[];
    readonly windowKey: string;
    readonly nowIso: string;
  }): Promise<boolean> {
    if (params.checks.length === 0) return true;
    const [first, ...rest] = params.checks;
    const predicates = params.checks.map(
      () =>
        "COALESCE((SELECT value FROM quota_counters WHERE scope_key = ? AND metric = ? AND window_key = ?), 0) < ?",
    );
    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO quota_counters (scope_key, metric, window_key, value, updated_at)
           SELECT ?, ?, ?, 1, ?
           WHERE ${predicates.join(" AND ")}
           ON CONFLICT(scope_key, metric, window_key)
           DO UPDATE SET value = value + 1, updated_at = excluded.updated_at`,
        )
        .bind(
          first!.scopeKey,
          first!.metric,
          params.windowKey,
          params.nowIso,
          ...params.checks.flatMap((c) => [c.scopeKey, c.metric, params.windowKey, c.limit]),
        ),
    ];

    for (const check of rest) {
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO quota_counters (scope_key, metric, window_key, value, updated_at)
             SELECT ?, ?, ?, 1, ?
             WHERE changes() = 1
             ON CONFLICT(scope_key, metric, window_key)
             DO UPDATE SET value = value + 1, updated_at = excluded.updated_at`,
          )
          .bind(check.scopeKey, check.metric, params.windowKey, params.nowIso),
      );
    }

    const [primary] = await this.db.batch(stmts);
    return (primary?.meta.changes ?? 0) === 1;
  }

  public async getAccountStorageUsage(
    userId: string,
    nowIso: string,
  ): Promise<{ readonly activeReleasesCount: number; readonly totalStorageBytes: number }> {
    const rel = await this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_bytes + cover_bytes), 0) AS bytes
         FROM releases
         WHERE author_id = ? AND status IN ('active', 'hidden_under_review')`,
      )
      .bind(userId)
      .first<{ cnt: number; bytes: number }>();

    const staging = await this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_bytes + COALESCE(cover_expected_bytes, 0)), 0) AS bytes
         FROM publish_sessions
         WHERE user_id = ? AND status = 'open' AND expires_at > ?`,
      )
      .bind(userId, nowIso)
      .first<{ cnt: number; bytes: number }>();

    return {
      activeReleasesCount: (rel?.cnt ?? 0) + (staging?.cnt ?? 0),
      totalStorageBytes: (rel?.bytes ?? 0) + (staging?.bytes ?? 0),
    };
  }

  // --------------------------------------------------------------------------
  // Stable Projects (`/p/:slug`)
  // --------------------------------------------------------------------------

  public async getProjectByAuthorAndKey(
    authorId: string,
    projectKey: string,
  ): Promise<DbProjectRow | null> {
    return this.db
      .prepare("SELECT * FROM projects WHERE author_id = ? AND project_key = ?")
      .bind(authorId, projectKey)
      .first<DbProjectRow>();
  }

  public async getProjectBySlug(slug: string): Promise<DbProjectRow | null> {
    return this.db
      .prepare("SELECT * FROM projects WHERE slug = ?")
      .bind(slug)
      .first<DbProjectRow>();
  }

  public async getLatestAuthorProjectRelease(
    authorId: string,
    projectKey: string,
  ): Promise<DbReleaseWithAuthorRow | null> {
    return this.db
      .prepare(`SELECT ${RELEASE_SELECT_COLUMNS} ${RELEASE_JOIN_CLAUSE}
        WHERE r.author_id = ? AND r.project_key = ?
          AND (p.project_id IS NULL OR r.release_id = p.latest_release_id)
        ORDER BY r.is_project_latest DESC, r.revision_number DESC, r.published_at DESC, r.release_id DESC
        LIMIT 1`)
      .bind(authorId, projectKey)
      .first<DbReleaseWithAuthorRow>();
  }

  public async resolveProjectBySlug(slug: string): Promise<{
    readonly project: DbProjectRow;
    readonly release: DbReleaseWithAuthorRow;
  } | null> {
    // Read the pointer and its release in one D1 snapshot, even during an in-place publish.
    const [projects, releases] = await this.db.batch<DbProjectRow | DbReleaseWithAuthorRow>([
      this.db.prepare("SELECT * FROM projects WHERE slug = ?").bind(slug),
      this.db.prepare(`SELECT ${RELEASE_SELECT_COLUMNS} ${RELEASE_JOIN_CLAUSE}
        WHERE p.slug = ? AND r.release_id = p.latest_release_id AND r.is_project_latest = 1`).bind(slug),
    ]);
    const project = projects?.results[0] as DbProjectRow | undefined;
    const release = releases?.results[0] as DbReleaseWithAuthorRow | undefined;
    return project && release ? { project, release } : null;
  }

  public async listProjectRevisions(params: {
    readonly authorId: string;
    readonly projectKey: string;
    readonly publicOnly?: boolean;
    readonly limit?: number;
  }): Promise<DbReleaseWithAuthorRow[]> {
    const conditions = ["r.author_id = ?", "r.project_key = ?"];
    if (params.publicOnly) {
      conditions.push("r.status = 'active'", "r.visibility = 'public'");
    }
    const res = await this.db
      .prepare(
        `SELECT ${RELEASE_SELECT_COLUMNS}
         ${RELEASE_JOIN_CLAUSE}
         WHERE ${conditions.join(" AND ")}
         ORDER BY COALESCE(r.revision_number, 0) DESC, r.published_at DESC, r.release_id DESC
         LIMIT ?`,
      )
      .bind(params.authorId, params.projectKey, params.limit ?? 10)
      .all<DbReleaseWithAuthorRow>();
    return res.results;
  }

  // --------------------------------------------------------------------------
  // Publish Staging Sessions
  // --------------------------------------------------------------------------

  public async getPublishSessionByIdempotencyKey(
    userId: string,
    idempotencyKey: string,
  ): Promise<DbPublishSessionRow | null> {
    return this.db
      .prepare("SELECT * FROM publish_sessions WHERE user_id = ? AND idempotency_key = ?")
      .bind(userId, idempotencyKey)
      .first<DbPublishSessionRow>();
  }

  public async createPublishSession(params: {
    readonly sessionId: string;
    readonly releaseId: string;
    readonly userId: string;
    readonly engineId: CloudSupportedEngineId;
    readonly servingProfile: CloudSupportedServingProfile;
    readonly entry: string;
    readonly artifactDigestHex: string;
    readonly requiresWasmEval: boolean;
    readonly totalBytes: number;
    readonly files: readonly CloudPublishManifestFile[];
    readonly title: string;
    readonly description: string;
    readonly tags: readonly string[];
    readonly visibility: CloudVisibility;
    readonly parentReleaseId?: string;
    readonly projectKey?: string;
    readonly revisionNumber?: number;
    readonly projectSlug?: string;
    readonly expectedLatestReleaseId?: string;
    readonly expectedProjectAbsent?: true;
    readonly idempotencyKey?: string;
    readonly idempotencyPayloadHash?: string;
    readonly allowRemix?: boolean;
    readonly remixedFromReleaseId?: string;
    readonly remixedFromTitle?: string;
    readonly remixedFromAuthorHandle?: string;
    readonly cover?: {
      readonly bytes: number;
      readonly sha256Hex: string;
      readonly contentType: string;
    };
    readonly clientIpHash: string;
    readonly quotaWindowDay: string;
    readonly expiresAt: string;
    readonly nowIso: string;
    readonly quotas: ResolvedCloudQuotas;
  }): Promise<"created" | "quota_exceeded" | "idempotency_conflict"> {
    const q = params.quotas;
    const bytes = params.totalBytes + (params.cover?.bytes ?? 0);
    const userScope = `user:${params.userId}`;
    const ipScope = `ip:${params.clientIpHash}`;
    const counters = [
      ["global", "publishes", 1, q.globalDailyPublishes],
      ["global", "upload_bytes", bytes, q.globalDailyUploadBytes],
      [userScope, "publishes", 1, q.dailyPublishesPerAccount],
      [userScope, "upload_bytes", bytes, q.dailyUploadBytesPerAccount],
      [ipScope, "publishes", 1, q.dailyPublishesPerIp],
    ] as const;
    const canReserveCounter = `COALESCE((SELECT value FROM quota_counters
      WHERE scope_key = ? AND metric = ? AND window_key = ?), 0) <= ?`;
    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO publish_sessions (
             session_id, release_id, user_id, status, engine_id, serving_profile,
             entry, artifact_digest_hex, requires_wasm_eval, total_bytes, file_count,
             title, description, tags_json, visibility,
             parent_release_id, project_key, revision_number,
             project_slug, expected_latest_release_id, expected_project_absent, idempotency_key, idempotency_payload_hash,
             allow_remix, remixed_from_release_id, remixed_from_title, remixed_from_author_handle,
             cover_required, cover_expected_bytes, cover_expected_sha256, cover_expected_mime,
             cover_uploaded, client_ip_hash, quota_window_day, quota_reserved,
             expires_at, created_at
           ) SELECT ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, ?, ?
           WHERE ${counters.map(() => canReserveCounter).join(" AND ")}
             AND (SELECT COUNT(*) FROM releases WHERE author_id = ? AND status IN ('active', 'hidden_under_review'))
                 + (SELECT COUNT(*) FROM publish_sessions WHERE user_id = ? AND status = 'open' AND expires_at > ?) < ?
             AND (SELECT COALESCE(SUM(total_bytes + cover_bytes), 0) FROM releases
                    WHERE author_id = ? AND status IN ('active', 'hidden_under_review'))
                 + (SELECT COALESCE(SUM(total_bytes + COALESCE(cover_expected_bytes, 0)), 0) FROM publish_sessions
                    WHERE user_id = ? AND status = 'open' AND expires_at > ?) <= ?`,
        )
        .bind(
          params.sessionId,
          params.releaseId,
          params.userId,
          params.engineId,
          params.servingProfile,
          params.entry,
          params.artifactDigestHex,
          params.requiresWasmEval ? 1 : 0,
          params.totalBytes,
          params.files.length,
          params.title,
          params.description,
          JSON.stringify(params.tags),
          params.visibility,
          params.parentReleaseId ?? null,
          params.projectKey ?? null,
          params.revisionNumber ?? null,
          params.projectSlug ?? null,
          params.expectedLatestReleaseId ?? null,
          params.expectedProjectAbsent ? 1 : 0,
          params.idempotencyKey ?? null,
          params.idempotencyPayloadHash ?? null,
          params.allowRemix ? 1 : 0,
          params.remixedFromReleaseId ?? null,
          params.remixedFromTitle ?? null,
          params.remixedFromAuthorHandle ?? null,
          params.cover ? 1 : 0,
          params.cover?.bytes ?? null,
          params.cover?.sha256Hex ?? null,
          params.cover?.contentType ?? null,
          params.clientIpHash,
          params.quotaWindowDay,
          params.expiresAt,
          params.nowIso,
          ...counters.flatMap(([scope, metric, delta, limit]) => [scope, metric, params.quotaWindowDay, limit - delta]),
          params.userId, params.userId, params.nowIso, q.activeReleasesPerAccount,
          params.userId, params.userId, params.nowIso, q.totalStorageBytesPerAccount - bytes,
        ),
    ];

    stmts.push(this.db.prepare(`INSERT INTO publish_session_files
      (session_id, rel_path, bytes, sha256_hex, content_type, uploaded, uploaded_at)
      SELECT ?, value ->> '$.path', value ->> '$.bytes', value ->> '$.sha256Hex', value ->> '$.contentType', 0, NULL
      FROM json_each(?) WHERE EXISTS (SELECT 1 FROM publish_sessions WHERE session_id = ?)`)
      .bind(params.sessionId, JSON.stringify(params.files), params.sessionId));

    for (const [scope, metric, delta] of counters) {
      stmts.push(this.db.prepare(
        `INSERT INTO quota_counters (scope_key, metric, window_key, value, updated_at)
         SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM publish_sessions WHERE session_id = ?)
         ON CONFLICT(scope_key, metric, window_key)
         DO UPDATE SET value = value + excluded.value, updated_at = excluded.updated_at`,
      ).bind(scope, metric, params.quotaWindowDay, delta, params.nowIso, params.sessionId));
    }
    try {
      const [insert] = await this.db.batch(stmts);
      return insert?.meta.changes === 1 ? "created" : "quota_exceeded";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (params.idempotencyKey && /UNIQUE/i.test(msg) && /idempotency_key/i.test(msg)) {
        return "idempotency_conflict";
      }
      throw err;
    }
  }

  public async getPublishSession(sessionId: string): Promise<DbPublishSessionRow | null> {
    return this.db
      .prepare("SELECT * FROM publish_sessions WHERE session_id = ?")
      .bind(sessionId)
      .first<DbPublishSessionRow>();
  }

  public async beginStagingUpload(sessionId: string, relPath: string | null, nowIso: string): Promise<boolean> {
    const open = "session_id = ? AND status = 'open' AND commit_started_at IS NULL AND expires_at > ?";
    if (relPath === null) {
      const cover = await this.db.prepare(`UPDATE publish_sessions SET cover_uploading = 1, upload_started = 1
        WHERE ${open} AND cover_uploaded = 0 AND cover_uploading = 0`).bind(sessionId, nowIso).run();
      return cover.meta.changes === 1;
    }
    const [file] = await this.db.batch([
      this.db.prepare(`UPDATE publish_session_files SET uploading = 1
        WHERE session_id = ? AND rel_path = ? AND uploaded = 0 AND uploading = 0
          AND EXISTS (SELECT 1 FROM publish_sessions WHERE ${open})`)
        .bind(sessionId, relPath, sessionId, nowIso),
      this.db.prepare("UPDATE publish_sessions SET upload_started = 1 WHERE session_id = ? AND changes() = 1")
        .bind(sessionId),
    ]);
    return file?.meta.changes === 1;
  }

  public async endStagingUpload(sessionId: string, relPath: string | null): Promise<void> {
    if (relPath === null) {
      await this.db.prepare("UPDATE publish_sessions SET cover_uploading = 0 WHERE session_id = ?").bind(sessionId).run();
    } else {
      await this.db.prepare("UPDATE publish_session_files SET uploading = 0 WHERE session_id = ? AND rel_path = ?")
        .bind(sessionId, relPath).run();
    }
  }

  public async claimPublishCommit(sessionId: string, nowIso: string): Promise<boolean> {
    const res = await this.db.prepare(
      `UPDATE publish_sessions SET commit_started_at = ?
       WHERE session_id = ? AND status = 'open' AND commit_started_at IS NULL AND expires_at > ?`,
    ).bind(nowIso, sessionId, nowIso).run();
    return res.meta.changes === 1;
  }

  public async releasePublishCommit(sessionId: string, startedAt: string): Promise<void> {
    await this.db.prepare(
      `UPDATE publish_sessions SET commit_started_at = NULL
       WHERE session_id = ? AND status = 'open' AND commit_started_at = ?`,
    ).bind(sessionId, startedAt).run();
  }

  public async getPublishSessionFile(
    sessionId: string,
    relPath: string,
  ): Promise<DbPublishSessionFileRow | null> {
    return this.db
      .prepare("SELECT * FROM publish_session_files WHERE session_id = ? AND rel_path = ?")
      .bind(sessionId, relPath)
      .first<DbPublishSessionFileRow>();
  }

  public async listPublishSessionFiles(sessionId: string): Promise<DbPublishSessionFileRow[]> {
    const res = await this.db
      .prepare("SELECT * FROM publish_session_files WHERE session_id = ? ORDER BY rel_path ASC")
      .bind(sessionId)
      .all<DbPublishSessionFileRow>();
    return res.results;
  }

  public async markPublishSessionFileUploaded(
    sessionId: string,
    relPath: string,
    nowIso: string,
  ): Promise<{ readonly uploadedCount: number; readonly totalCount: number } | null> {
    const result = await this.db
      .prepare(
        `UPDATE publish_session_files SET uploaded = 1, uploaded_at = COALESCE(uploaded_at, ?)
         WHERE session_id = ? AND rel_path = ? AND EXISTS (
           SELECT 1 FROM publish_sessions WHERE session_id = ? AND status = 'open'
             AND commit_started_at IS NULL AND expires_at > ?)`,
      )
      .bind(nowIso, sessionId, relPath, sessionId, nowIso)
      .run();
    if (result.meta.changes !== 1) return null;
    const counts = await this.db
      .prepare(
        `SELECT SUM(CASE WHEN uploaded = 1 THEN 1 ELSE 0 END) AS uploaded_cnt, COUNT(*) AS total_cnt
         FROM publish_session_files
         WHERE session_id = ?`,
      )
      .bind(sessionId)
      .first<{ uploaded_cnt: number; total_cnt: number }>();
    return {
      uploadedCount: counts?.uploaded_cnt ?? 0,
      totalCount: counts?.total_cnt ?? 0,
    };
  }

  public async markPublishSessionCoverUploaded(params: {
    readonly sessionId: string;
    readonly extension: CloudCoverExtension;
    readonly width: number;
    readonly height: number;
    readonly nowIso: string;
  }): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE publish_sessions
         SET cover_uploaded = 1, cover_extension = ?, cover_width = ?, cover_height = ?
         WHERE session_id = ? AND status = 'open' AND commit_started_at IS NULL AND expires_at > ?`,
      )
      .bind(params.extension, params.width, params.height, params.sessionId, params.nowIso)
      .run();
    return result.meta.changes === 1;
  }

  public async markPublishSessionStatus(
    session: DbPublishSessionRow,
    nextStatus: "aborted" | "expired",
    nowIso: string,
    staleCommitCutoff?: string,
  ): Promise<boolean> {
    const guard = `session_id = ? AND status = 'open'
      AND (commit_started_at IS NULL OR commit_started_at < ?)`;
    const guardBindings = [session.session_id, staleCommitCutoff ?? ""];
    const [ , transition ] = await this.db.batch([
      this.db.prepare(`UPDATE quota_counters
        SET value = MAX(0, value - CASE WHEN metric = 'publishes' THEN 1 ELSE ? END), updated_at = ?
        WHERE (scope_key, metric, window_key) IN ((?, 'publishes', ?), (?, 'upload_bytes', ?),
          ('global', 'publishes', ?), ('global', 'upload_bytes', ?), (?, 'publishes', ?))
        AND EXISTS (SELECT 1 FROM publish_sessions WHERE ${guard} AND quota_reserved = 1 AND upload_started = 0)`
      ).bind(session.total_bytes + (session.cover_expected_bytes ?? 0), nowIso,
        `user:${session.user_id}`, session.quota_window_day,
        `user:${session.user_id}`, session.quota_window_day,
        session.quota_window_day, session.quota_window_day,
        `ip:${session.client_ip_hash}`, session.quota_window_day, ...guardBindings),
      this.db.prepare(`UPDATE publish_sessions SET status = ?, quota_reserved = 0 WHERE ${guard}`)
        .bind(nextStatus, ...guardBindings),
    ]);
    return transition?.meta.changes === 1;
  }

  public async listExpiredOpenPublishSessions(nowIso: string, staleCommitCutoff: string): Promise<DbPublishSessionRow[]> {
    const res = await this.db
      .prepare(
        `SELECT * FROM publish_sessions
         WHERE status = 'open' AND expires_at <= ? AND (commit_started_at IS NULL OR commit_started_at < ?)
         ORDER BY expires_at ASC
         LIMIT 50`,
      )
      .bind(nowIso, staleCommitCutoff)
      .all<DbPublishSessionRow>();
    return res.results;
  }

  public async listPublishSessionsNeedingCleanup(): Promise<DbPublishSessionRow[]> {
    const result = await this.db.prepare(
      `SELECT * FROM publish_sessions
       WHERE status IN ('committed', 'aborted', 'expired') AND staging_cleaned_at IS NULL
       ORDER BY expires_at ASC LIMIT 50`,
    ).all<DbPublishSessionRow>();
    return result.results;
  }

  public async markPublishCleanupComplete(sessionId: string, nowIso: string): Promise<void> {
    await this.db.prepare(
      "UPDATE publish_sessions SET staging_cleaned_at = ? WHERE session_id = ?",
    ).bind(nowIso, sessionId).run();
  }

  public async retryExpiredPublishCleanup(sessionId: string, commitStartedAt: string): Promise<void> {
    await this.db.prepare(`UPDATE publish_sessions SET staging_cleaned_at = NULL
      WHERE session_id = ? AND commit_started_at = ? AND status = 'expired'`)
      .bind(sessionId, commitStartedAt).run();
  }

  public async commitPublishSessionAtomic(params: {
    readonly session: DbPublishSessionRow;
    readonly files: readonly DbPublishSessionFileRow[];
    readonly commitStartedAt: string;
    readonly nowIso: string;
    readonly newProjectId: string;
  }): Promise<{ readonly previousVisibility: CloudVisibility | null; readonly projectSlug: string | null }> {
    const s = params.session;
    const tags = parseTagsJson(s.tags_json);
    const coverBytes = s.cover_uploaded === 1 && s.cover_expected_bytes ? s.cover_expected_bytes : 0;
    const coverWidth = s.cover_uploaded === 1 ? s.cover_width : null;
    const coverHeight = s.cover_uploaded === 1 ? s.cover_height : null;

    let existingProject: DbProjectRow | null = null;
    let resolvedSlug: string | null = null;
    let previousReleaseId: string | null = null;
    let nextRevisionNumber: number | null = s.revision_number;
    let legacyStats: { cnt: number; views: number; likes: number } | null = null;

    if (s.project_key !== null) {
      existingProject = await this.getProjectByAuthorAndKey(s.user_id, s.project_key);
      if (s.expected_project_absent === 1 && existingProject) {
        throw new PublishCommitConflictError(
          "REVISION_CONFLICT",
          "Project already has a published release; refresh latest state before publishing",
          { actualLatestReleaseId: existingProject.latest_release_id },
        );
      }

      if (existingProject && s.project_slug !== null && existingProject.slug !== s.project_slug) {
        throw new PublishCommitConflictError(
          "PROJECT_SLUG_CONFLICT",
          `Project "${s.project_key}" is permanently bound to slug "${existingProject.slug}"`,
          { boundSlug: existingProject.slug, requestedSlug: s.project_slug },
        );
      }

      if (existingProject) {
        if (
          s.expected_latest_release_id !== null &&
          existingProject.latest_release_id !== s.expected_latest_release_id
        ) {
          throw new PublishCommitConflictError(
            "REVISION_CONFLICT",
            "Project latest release changed concurrently; refresh latest revision and retry",
            {
              expectedLatestReleaseId: s.expected_latest_release_id,
              actualLatestReleaseId: existingProject.latest_release_id,
              latestRevisionNumber: existingProject.latest_revision_number,
            },
          );
        }
        resolvedSlug = existingProject.slug;
        previousReleaseId = existingProject.latest_release_id;
        nextRevisionNumber = computeNextMonotonicRevisionNumber({
          currentLatestRevisionNumber: existingProject.latest_revision_number,
          requestedRevisionNumber: s.revision_number,
        });
      } else {
        const legacyLatest = await this.getLatestAuthorProjectRelease(s.user_id, s.project_key);
        if (s.expected_project_absent === 1 && legacyLatest) {
          throw new PublishCommitConflictError(
            "REVISION_CONFLICT",
            "Project already has a published release; refresh latest state before publishing",
            { actualLatestReleaseId: legacyLatest.release_id },
          );
        }

        if (
          s.expected_latest_release_id !== null &&
          (!legacyLatest || legacyLatest.release_id !== s.expected_latest_release_id)
        ) {
          throw new PublishCommitConflictError(
            "REVISION_CONFLICT",
            "Project latest release does not match expectedLatestReleaseId",
            {
              expectedLatestReleaseId: s.expected_latest_release_id,
              actualLatestReleaseId: legacyLatest?.release_id ?? null,
            },
          );
        }

        legacyStats = await this.db
          .prepare(
            `SELECT COUNT(*) AS cnt, COALESCE(SUM(view_count), 0) AS views, COALESCE(SUM(like_count), 0) AS likes
             FROM releases
             WHERE author_id = ? AND project_key = ?`,
          )
          .bind(s.user_id, s.project_key)
          .first<{ cnt: number; views: number; likes: number }>();

        resolvedSlug = s.project_slug ?? formatProjectSlugCandidate(s.title, s.release_id.slice(0, 6));
        previousReleaseId = legacyLatest?.release_id ?? null;
        nextRevisionNumber = computeNextMonotonicRevisionNumber({
          currentLatestRevisionNumber: legacyLatest?.revision_number ?? 0,
          requestedRevisionNumber: s.revision_number,
        });
      }
    }

    if (nextRevisionNumber !== null && !Number.isSafeInteger(nextRevisionNumber)) {
      throw new PublishCommitConflictError("REVISION_CONFLICT", "The project revision exceeds the supported range");
    }

    const stmts: D1PreparedStatement[] = [];

    if (s.project_key !== null && existingProject !== null) {
      stmts.push(
        this.db
          .prepare(
            `UPDATE releases
             SET is_project_latest = 0
             WHERE author_id = ? AND project_key = ? AND is_project_latest = 1
               AND EXISTS (
                 SELECT 1 FROM projects p
                 WHERE p.author_id = ? AND p.project_key = ? AND p.latest_release_id = ?
               )
               AND EXISTS (
                 SELECT 1 FROM publish_sessions ps
                 WHERE ps.session_id = ? AND ps.status = 'open' AND ps.commit_started_at = ? AND ps.expires_at > ?
               )`,
          )
          .bind(
            s.user_id,
            s.project_key,
            s.user_id,
            s.project_key,
            existingProject.latest_release_id,
            s.session_id,
            params.commitStartedAt,
            params.nowIso,
          ),
      );
    } else if (s.project_key !== null && previousReleaseId !== null) {
      stmts.push(
        this.db
          .prepare(
            `UPDATE releases
             SET is_project_latest = 0
             WHERE author_id = ? AND project_key = ? AND is_project_latest = 1
               AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.author_id = ? AND p.project_key = ?)
               AND EXISTS (
                 SELECT 1 FROM publish_sessions ps
                 WHERE ps.session_id = ? AND ps.status = 'open' AND ps.commit_started_at = ? AND ps.expires_at > ?
               )`,
          )
          .bind(
            s.user_id,
            s.project_key,
            s.user_id,
            s.project_key,
            s.session_id,
            params.commitStartedAt,
            params.nowIso,
          ),
      );
    }

    const authorGuardSql =
      s.project_key !== null && existingProject !== null
        ? `(SELECT ps.user_id FROM publish_sessions ps
            WHERE ps.session_id = ? AND ps.status = 'open' AND ps.commit_started_at = ? AND ps.expires_at > ?
              AND EXISTS (
                SELECT 1 FROM projects p
                WHERE p.author_id = ps.user_id
                  AND p.project_key = ?
                  AND p.latest_release_id = ?
                  AND p.slug = ?
              ))`
        : s.project_key !== null
          ? `(SELECT ps.user_id FROM publish_sessions ps
              WHERE ps.session_id = ? AND ps.status = 'open' AND ps.commit_started_at = ? AND ps.expires_at > ?
                AND NOT EXISTS (
                  SELECT 1 FROM projects p
                  WHERE p.author_id = ps.user_id AND p.project_key = ?
                )
                AND (ps.expected_project_absent = 0 OR NOT EXISTS (
                  SELECT 1 FROM releases r WHERE r.author_id = ps.user_id AND r.project_key = ps.project_key
                )))`
          : `(SELECT user_id FROM publish_sessions
              WHERE session_id = ? AND status = 'open' AND commit_started_at = ? AND expires_at > ?)`;

    const authorGuardBindings: unknown[] =
      s.project_key !== null && existingProject !== null
        ? [s.session_id, params.commitStartedAt, params.nowIso, s.project_key, existingProject.latest_release_id, existingProject.slug]
        : s.project_key !== null
          ? [s.session_id, params.commitStartedAt, params.nowIso, s.project_key]
          : [s.session_id, params.commitStartedAt, params.nowIso];

    stmts.push(
      this.db
        .prepare(
          `INSERT INTO releases (
             release_id, author_id, title, title_lower, description, description_lower,
             tags_json, engine_id, serving_profile, visibility, status, featured_rank,
             entry, total_bytes, file_count, artifact_digest_hex, requires_wasm_eval,
             cover_extension, cover_bytes, cover_width, cover_height, assets_purged,
             parent_release_id, previous_release_id, project_key, project_slug,
             revision_number, is_project_latest,
             allow_remix, remixed_from_release_id, remixed_from_title, remixed_from_author_handle, remix_count,
             published_at, updated_at
           ) VALUES (?, ${authorGuardSql},
             ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, 0,
             ?, ?, ?, ?,
             ?, 1,
             ?, ?, ?, ?, 0,
             ?, ?)`,
        )
        .bind(
          s.release_id,
          ...authorGuardBindings,
          s.title,
          s.title.toLowerCase(),
          s.description,
          s.description.toLowerCase(),
          s.tags_json,
          s.engine_id,
          s.serving_profile,
          s.visibility,
          s.entry,
          s.total_bytes,
          s.file_count,
          s.artifact_digest_hex,
          s.requires_wasm_eval,
          s.cover_uploaded === 1 ? s.cover_extension : null,
          coverBytes,
          coverWidth,
          coverHeight,
          s.parent_release_id,
          previousReleaseId,
          s.project_key,
          resolvedSlug,
          nextRevisionNumber,
          s.allow_remix,
          s.remixed_from_release_id,
          s.remixed_from_title,
          s.remixed_from_author_handle,
          params.nowIso,
          params.nowIso,
        ),
    );

    stmts.push(
      this.db.prepare(`INSERT INTO release_files (release_id, rel_path, bytes, sha256_hex, content_type)
        SELECT ?, value ->> '$.rel_path', value ->> '$.bytes', value ->> '$.sha256_hex', value ->> '$.content_type'
        FROM json_each(?)`).bind(s.release_id, JSON.stringify(params.files)),
      this.db.prepare(`INSERT OR IGNORE INTO release_tags (tag_lower, release_id)
        SELECT value, ? FROM json_each(?)`).bind(s.release_id, JSON.stringify(tags.map((tag) => tag.toLowerCase()))),
    );

    if (s.project_key !== null && resolvedSlug !== null) {
      if (existingProject !== null) {
        stmts.push(
          this.db
            .prepare(
              `UPDATE projects
               SET latest_release_id = ?,
                   latest_revision_number = ?,
                   release_count = release_count + 1,
                   status = 'active',
                   visibility = ?,
                   updated_at = ?
               WHERE author_id = ? AND project_key = ? AND latest_release_id = ?`,
            )
            .bind(
              s.release_id,
              nextRevisionNumber ?? existingProject.latest_revision_number + 1,
              s.visibility,
              params.nowIso,
              s.user_id,
              s.project_key,
              existingProject.latest_release_id,
            ),
        );
      } else {
        stmts.push(
          this.db
            .prepare(
              `INSERT INTO projects (
                 project_id, author_id, project_key, slug,
                 latest_release_id, latest_revision_number, release_count,
                 status, visibility, total_view_count, total_like_count,
                 created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
            )
            .bind(
              params.newProjectId,
              s.user_id,
              s.project_key,
              resolvedSlug,
              s.release_id,
              nextRevisionNumber ?? 1,
              (legacyStats?.cnt ?? 0) + 1,
              s.visibility,
              legacyStats?.views ?? 0,
              legacyStats?.likes ?? 0,
              params.nowIso,
              params.nowIso,
            ),
        );
      }
    }

    stmts.push(
      this.db
        .prepare(
          "UPDATE publish_sessions SET status = 'committed', committed_at = ? WHERE session_id = ? AND commit_started_at = ? AND status = 'open'",
        )
        .bind(params.nowIso, s.session_id, params.commitStartedAt),
    );

    try {
      await this.db.batch(stmts);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Remix source is no longer available for remixing")) {
        throw new PublishCommitConflictError("REMIX_NOT_ALLOWED", "The source release is no longer available for remixing");
      }
      if (s.project_key !== null) {
        if (resolvedSlug !== null) {
          const slugOwner = await this.getProjectBySlug(resolvedSlug);
          if (
            /projects\.slug/i.test(msg) ||
            (slugOwner !== null && !(slugOwner.author_id === s.user_id && slugOwner.project_key === s.project_key))
          ) {
            throw new PublishCommitConflictError(
              "PROJECT_SLUG_CONFLICT",
              `Project slug "${resolvedSlug}" is already in use`,
              { slug: resolvedSlug },
            );
          }
        }
        const currentProject = await this.getProjectByAuthorAndKey(s.user_id, s.project_key);
        if (
          /projects\.author_id|releases\.author_id, releases\.project_key/i.test(msg) ||
          (existingProject !== null && currentProject?.latest_release_id !== existingProject.latest_release_id) ||
          (existingProject === null && currentProject !== null)
        ) {
          throw new PublishCommitConflictError(
            "REVISION_CONFLICT",
            "Project revision conflicted with a concurrent publish; refresh and retry",
            {
              actualLatestReleaseId: currentProject?.latest_release_id ?? null,
              latestRevisionNumber: currentProject?.latest_revision_number ?? null,
            },
          );
        }
      }
      throw err;
    }

    return {
      previousVisibility: existingProject?.visibility ?? null,
      projectSlug: resolvedSlug,
    };
  }

  // --------------------------------------------------------------------------
  // Releases & Files
  // --------------------------------------------------------------------------

  public async getCommunityFeedRevision(): Promise<number> {
    const revision = await this.db.prepare("SELECT revision FROM community_feed_revision WHERE id = 1")
      .first<number>("revision");
    if (revision === null) throw new Error("Community feed revision is missing");
    return revision;
  }

  public async getReleaseWithAuthor(releaseId: string): Promise<DbReleaseWithAuthorRow | null> {
    return this.db
      .prepare(
        `SELECT ${RELEASE_SELECT_COLUMNS}
         ${RELEASE_JOIN_CLAUSE}
         WHERE r.release_id = ?`,
      )
      .bind(releaseId)
      .first<DbReleaseWithAuthorRow>();
  }

  public async getReleaseFile(releaseId: string, relPath: string): Promise<DbReleaseFileRow | null> {
    return this.db
      .prepare("SELECT * FROM release_files WHERE release_id = ? AND rel_path = ?")
      .bind(releaseId, relPath)
      .first<DbReleaseFileRow>();
  }

  public async listReleaseFiles(releaseId: string): Promise<DbReleaseFileRow[]> {
    const res = await this.db
      .prepare("SELECT * FROM release_files WHERE release_id = ? ORDER BY rel_path ASC")
      .bind(releaseId)
      .all<DbReleaseFileRow>();
    return res.results;
  }

  public async updateReleaseMetadata(params: {
    readonly releaseId: string;
    readonly title: string;
    readonly description: string;
    readonly tags: readonly string[];
    readonly visibility: CloudVisibility;
    readonly allowRemix: boolean;
    readonly nowIso: string;
    readonly previous: DbReleaseWithAuthorRow;
  }): Promise<boolean> {
    const previous = params.previous;
    const nextTags = JSON.stringify(params.tags);
    const nextAllowRemix = params.allowRemix ? 1 : 0;
    // Keep the predicates for tag writes stable after the release row changes.
    // Update tags, release metadata, and latest project visibility in one transaction.
    const unchanged = `release_id = ? AND status = 'active' AND title = ? AND description = ? AND tags_json = ? AND visibility = ? AND allow_remix = ?`;
    const previousBindings = [
      params.releaseId,
      previous.title,
      previous.description,
      previous.tags_json,
      previous.visibility,
      previous.allow_remix,
    ];
    const stmts: D1PreparedStatement[] = [
      this.db.prepare(`DELETE FROM release_tags WHERE release_id = ? AND EXISTS (SELECT 1 FROM releases WHERE ${unchanged})`)
        .bind(params.releaseId, ...previousBindings),
    ];
    for (const tag of params.tags) {
      stmts.push(this.db.prepare(`INSERT OR IGNORE INTO release_tags (tag_lower, release_id)
        SELECT ?, ? WHERE EXISTS (SELECT 1 FROM releases WHERE ${unchanged})`)
        .bind(tag.toLowerCase(), params.releaseId, ...previousBindings));
    }
    const releaseUpdateIdx = stmts.length;
    stmts.push(
      this.db
        .prepare(
          `UPDATE releases
           SET title = ?, title_lower = ?, description = ?, description_lower = ?,
               tags_json = ?, visibility = ?, allow_remix = ?, updated_at = ?
           WHERE ${unchanged}`,
        )
        .bind(
          params.title,
          params.title.toLowerCase(),
          params.description,
          params.description.toLowerCase(),
          nextTags,
          params.visibility,
          nextAllowRemix,
          params.nowIso,
          ...previousBindings,
        ),
    );
    stmts.push(
      this.db
        .prepare(
          `UPDATE projects
           SET visibility = ?, updated_at = ?
           WHERE latest_release_id = ? AND changes() = 1`,
        )
        .bind(params.visibility, params.nowIso, params.releaseId),
    );
    const results = await this.db.batch(stmts);
    return (results[releaseUpdateIdx]?.meta.changes ?? 0) > 0;
  }

  public async setReleaseStatus(params: {
    readonly releaseId: string;
    readonly status: CloudReleaseStatus;
    readonly assetsPurged?: boolean;
    readonly nowIso: string;
    readonly from: readonly CloudReleaseStatus[];
    readonly audit: AuditLogWrite;
    readonly resolveReports?: "resolved" | "dismissed";
    readonly minimumOpenReports?: number;
  }): Promise<boolean> {
    const reportGuard = params.minimumOpenReports === undefined ? "" :
      "AND (SELECT COUNT(*) FROM reports WHERE release_id = releases.release_id AND status = 'open') >= ?";
    const purge = params.assetsPurged ? 1 : 0;
    const stmts = [this.db.prepare(`UPDATE releases
      SET status = ?, assets_purged = MAX(assets_purged, ?), updated_at = ?,
          assets_purge_pending_at = CASE WHEN ? = 1 THEN COALESCE(assets_purge_pending_at, ?) ELSE assets_purge_pending_at END
      WHERE release_id = ? AND status IN (${params.from.map(() => "?").join(", ")})
        AND (? <> 'active' OR assets_purged = 0) ${reportGuard}`)
      .bind(params.status, purge, params.nowIso, purge, params.nowIso, params.releaseId, ...params.from, params.status,
        ...(params.minimumOpenReports === undefined ? [] : [params.minimumOpenReports])),
      this.auditLogStatement(params.audit, true)];
    if (params.resolveReports) {
      stmts.push(this.db.prepare(`UPDATE reports SET status = ?, resolved_at = ?
        WHERE release_id = ? AND status = 'open' AND changes() = 1`)
        .bind(params.resolveReports, params.nowIso, params.releaseId));
    }
    // Fail-closed project status sync: NEVER roll back projects.latest_release_id to an older release.
    stmts.push(
      this.db
        .prepare(
          `UPDATE projects
           SET status = ?, updated_at = ?
           WHERE latest_release_id = ?
             AND EXISTS (SELECT 1 FROM moderation_audit_logs WHERE audit_log_id = ?)`,
        )
        .bind(params.status, params.nowIso, params.releaseId, params.audit.auditLogId),
    );
    const [updated] = await this.db.batch(stmts);
    return (updated?.meta.changes ?? 0) > 0;
  }

  public async listReleasesNeedingPurge(): Promise<string[]> {
    const result = await this.db.prepare(`SELECT release_id FROM releases WHERE assets_purge_pending_at IS NOT NULL
      ORDER BY assets_purge_pending_at LIMIT 20`).all<{ release_id: string }>();
    return result.results.map((row) => row.release_id);
  }

  public async markReleasePurgeComplete(releaseId: string): Promise<void> {
    await this.db.prepare("UPDATE releases SET assets_purge_pending_at = NULL WHERE release_id = ?")
      .bind(releaseId).run();
  }

  public async queryPublicFeed(
    query: CloudFeedQuery,
    decodedCursor: ReleaseFeedCursor | null,
    options?: {
      readonly now?: Date;
      readonly authorId?: string;
    },
  ): Promise<{ readonly rows: DbReleaseWithAuthorRow[]; readonly nextCursor: string | null }> {
    const conditions: string[] = ["r.status = 'active'"];
    const bindings: unknown[] = [];

    if (query.mine) {
      if (!options?.authorId) {
        throw new Error("authorId is required when querying mine feed");
      }
      conditions.push("r.author_id = ?");
      bindings.push(options.authorId);
    } else if (options?.authorId) {
      conditions.push("r.author_id = ?");
      bindings.push(options.authorId);
    } else {
      conditions.push("r.visibility = 'public'");
    }

    if (shouldDedupeFeedProjects(query)) {
      conditions.push("r.is_project_latest = 1");
    }

    const cutoffIso = getCloudFeedTimeRangeCutoffIso(query.range, options?.now ?? new Date());
    if (cutoffIso !== null) {
      conditions.push("r.published_at >= ?");
      bindings.push(cutoffIso);
    }

    if (query.engineId) {
      conditions.push("r.engine_id = ?");
      bindings.push(query.engineId);
    }

    if (query.tag) {
      conditions.push(
        "EXISTS (SELECT 1 FROM release_tags rt WHERE rt.release_id = r.release_id AND rt.tag_lower = ?)",
      );
      bindings.push(query.tag.toLowerCase());
    }

    if (query.q) {
      const pattern = `%${escapeSqlLike(query.q.toLowerCase())}%`;
      conditions.push(
        "(r.title_lower LIKE ? ESCAPE '\\' OR r.description_lower LIKE ? ESCAPE '\\' OR LOWER(u.handle) LIKE ? ESCAPE '\\' OR LOWER(u.display_name) LIKE ? ESCAPE '\\')",
      );
      bindings.push(pattern, pattern, pattern, pattern);
    }

    const normalizedSort = normalizeCloudFeedSort(query.sort);
    if (decodedCursor) {
      if (normalizedSort === "views" && decodedCursor.v !== undefined) {
        conditions.push("(r.view_count, r.published_at, r.release_id) < (?, ?, ?)");
        bindings.push(decodedCursor.v, decodedCursor.p, decodedCursor.id);
      } else if (normalizedSort === "likes" && decodedCursor.l !== undefined) {
        conditions.push("(r.like_count, r.published_at, r.release_id) < (?, ?, ?)");
        bindings.push(decodedCursor.l, decodedCursor.p, decodedCursor.id);
      } else if (normalizedSort === "featured" && decodedCursor.f !== undefined) {
        conditions.push("(r.featured_rank, r.published_at, r.release_id) < (?, ?, ?)");
        bindings.push(decodedCursor.f, decodedCursor.p, decodedCursor.id);
      } else {
        conditions.push("(r.published_at, r.release_id) < (?, ?)");
        bindings.push(decodedCursor.p, decodedCursor.id);
      }
    }

    const orderBy =
      normalizedSort === "views"
        ? "r.view_count DESC, r.published_at DESC, r.release_id DESC"
        : normalizedSort === "likes"
          ? "r.like_count DESC, r.published_at DESC, r.release_id DESC"
          : normalizedSort === "featured"
            ? "r.featured_rank DESC, r.published_at DESC, r.release_id DESC"
            : "r.published_at DESC, r.release_id DESC";

    const sql = `
      SELECT ${RELEASE_SELECT_COLUMNS}
      ${RELEASE_JOIN_CLAUSE}
      WHERE ${conditions.join(" AND ")}
      ORDER BY ${orderBy}
      LIMIT ?
    `;
    bindings.push(query.limit + 1);

    const res = await this.db.prepare(sql).bind(...bindings).all<DbReleaseWithAuthorRow>();
    const hasMore = res.results.length > query.limit;
    const rows = hasMore ? res.results.slice(0, query.limit) : res.results;
    const last = rows[rows.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeReleaseFeedCursor({
            p: last.published_at,
            id: last.release_id,
            ...(query.range && query.range !== "all" ? { r: query.range } : {}),
            ...(normalizedSort === "views"
              ? { v: last.view_count }
              : normalizedSort === "likes"
                ? { l: last.like_count }
                : normalizedSort === "featured"
                  ? { f: last.featured_rank }
                  : {}),
          })
        : null;

    return { rows, nextCursor };
  }

  // --------------------------------------------------------------------------
  // Engagement (Likes & Deduplicated Views)
  // --------------------------------------------------------------------------

  public async getViewerLikedReleaseIds(
    userId: string,
    releaseIds: readonly string[],
  ): Promise<Set<string>> {
    const uniqueIds = Array.from(new Set(releaseIds));
    if (uniqueIds.length === 0) return new Set();
    const placeholders = uniqueIds.map(() => "?").join(", ");
    const res = await this.db
      .prepare(
        `SELECT release_id FROM release_likes WHERE user_id = ? AND release_id IN (${placeholders})`,
      )
      .bind(userId, ...uniqueIds)
      .all<{ release_id: string }>();
    return new Set(res.results.map((r) => r.release_id));
  }

  public async addReleaseLike(params: {
    readonly releaseId: string;
    readonly userId: string;
    readonly nowIso: string;
  }): Promise<{ readonly active: boolean; readonly changed: boolean; readonly likeCount: number }> {
    const [inserted, , , rowRes] = await this.db.batch([
      this.db
        .prepare(
          `INSERT OR IGNORE INTO release_likes (release_id, user_id, created_at)
           SELECT ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM releases WHERE release_id = ? AND status = 'active')`,
        )
        .bind(params.releaseId, params.userId, params.nowIso, params.releaseId),
      this.db
        .prepare(
          `UPDATE releases
           SET like_count = like_count + 1
           WHERE release_id = ? AND status = 'active' AND changes() = 1`,
        )
        .bind(params.releaseId),
      this.db
        .prepare(
          `UPDATE projects
           SET total_like_count = total_like_count + 1
           WHERE EXISTS (
             SELECT 1 FROM releases r
             WHERE r.release_id = ? AND r.project_key IS NOT NULL
               AND r.author_id = projects.author_id AND r.project_key = projects.project_key
           ) AND changes() = 1`,
        )
        .bind(params.releaseId),
      this.db
        .prepare("SELECT status, like_count FROM releases WHERE release_id = ?")
        .bind(params.releaseId),
    ]);
    const row = rowRes?.results?.[0] as { status: CloudReleaseStatus; like_count: number } | undefined;
    if (!row || row.status !== "active") {
      return { active: false, changed: false, likeCount: row?.like_count ?? 0 };
    }
    return {
      active: true,
      changed: (inserted?.meta.changes ?? 0) === 1,
      likeCount: row.like_count,
    };
  }

  public async removeReleaseLike(params: {
    readonly releaseId: string;
    readonly userId: string;
  }): Promise<{ readonly active: boolean; readonly changed: boolean; readonly likeCount: number }> {
    const [deleted, , , rowRes] = await this.db.batch([
      this.db
        .prepare(
          `DELETE FROM release_likes
           WHERE release_id = ? AND user_id = ?
             AND EXISTS (SELECT 1 FROM releases WHERE release_id = ? AND status = 'active')`,
        )
        .bind(params.releaseId, params.userId, params.releaseId),
      this.db
        .prepare(
          `UPDATE releases
           SET like_count = MAX(0, like_count - 1)
           WHERE release_id = ? AND status = 'active' AND changes() = 1`,
        )
        .bind(params.releaseId),
      this.db
        .prepare(
          `UPDATE projects
           SET total_like_count = MAX(0, total_like_count - 1)
           WHERE EXISTS (
             SELECT 1 FROM releases r
             WHERE r.release_id = ? AND r.project_key IS NOT NULL
               AND r.author_id = projects.author_id AND r.project_key = projects.project_key
           ) AND changes() = 1`,
        )
        .bind(params.releaseId),
      this.db
        .prepare("SELECT status, like_count FROM releases WHERE release_id = ?")
        .bind(params.releaseId),
    ]);
    const row = rowRes?.results?.[0] as { status: CloudReleaseStatus; like_count: number } | undefined;
    if (!row || row.status !== "active") {
      return { active: false, changed: false, likeCount: row?.like_count ?? 0 };
    }
    return {
      active: true,
      changed: (deleted?.meta.changes ?? 0) === 1,
      likeCount: row.like_count,
    };
  }

  public async recordReleaseViewIfFresh(params: {
    readonly releaseId: string;
    readonly viewerHash: string;
    readonly windowBucket: number;
    readonly nowIso: string;
  }): Promise<{ readonly active: boolean; readonly counted: boolean; readonly viewCount: number }> {
    const [inserted, , , rowRes] = await this.db.batch([
      this.db
        .prepare(
          `INSERT OR IGNORE INTO release_view_dedupe (release_id, viewer_hash, window_bucket, created_at)
           SELECT ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM releases WHERE release_id = ? AND status = 'active')`,
        )
        .bind(
          params.releaseId,
          params.viewerHash,
          params.windowBucket,
          params.nowIso,
          params.releaseId,
        ),
      this.db
        .prepare(
          `UPDATE releases
           SET view_count = view_count + 1
           WHERE release_id = ? AND status = 'active' AND changes() = 1`,
        )
        .bind(params.releaseId),
      this.db
        .prepare(
          `UPDATE projects
           SET total_view_count = total_view_count + 1
           WHERE EXISTS (
             SELECT 1 FROM releases r
             WHERE r.release_id = ? AND r.project_key IS NOT NULL
               AND r.author_id = projects.author_id AND r.project_key = projects.project_key
           ) AND changes() = 1`,
        )
        .bind(params.releaseId),
      this.db
        .prepare("SELECT status, view_count FROM releases WHERE release_id = ?")
        .bind(params.releaseId),
    ]);
    const row = rowRes?.results?.[0] as { status: CloudReleaseStatus; view_count: number } | undefined;
    if (!row || row.status !== "active") {
      return { active: false, counted: false, viewCount: row?.view_count ?? 0 };
    }
    return {
      active: true,
      counted: (inserted?.meta.changes ?? 0) === 1,
      viewCount: row.view_count,
    };
  }

  public async listAuthorReleases(params: {
    readonly authorId: string;
    readonly projectKey?: string;
    readonly limit: number;
    readonly cursor: ReleaseFeedCursor | null;
  }): Promise<{ readonly rows: DbReleaseWithAuthorRow[]; readonly nextCursor: string | null }> {
    const conditions: string[] = ["r.author_id = ?"];
    const bindings: unknown[] = [params.authorId];

    if (params.projectKey) {
      conditions.push("r.project_key = ?");
      bindings.push(params.projectKey);
    }

    if (params.cursor) {
      conditions.push("(r.published_at, r.release_id) < (?, ?)");
      bindings.push(params.cursor.p, params.cursor.id);
    }

    const sql = `
      SELECT ${RELEASE_SELECT_COLUMNS}
      ${RELEASE_JOIN_CLAUSE}
      WHERE ${conditions.join(" AND ")}
      ORDER BY r.published_at DESC, r.release_id DESC
      LIMIT ?
    `;
    bindings.push(params.limit + 1);

    const res = await this.db.prepare(sql).bind(...bindings).all<DbReleaseWithAuthorRow>();
    const hasMore = res.results.length > params.limit;
    const rows = hasMore ? res.results.slice(0, params.limit) : res.results;
    const last = rows[rows.length - 1];
    const nextCursor =
      hasMore && last ? encodeReleaseFeedCursor({ p: last.published_at, id: last.release_id }) : null;

    return { rows, nextCursor };
  }

  // --------------------------------------------------------------------------
  // Reports & Append-Only Moderation Audit Logs
  // --------------------------------------------------------------------------

  public async hasReporterReportedRelease(releaseId: string, reporterHash: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT report_id FROM reports WHERE release_id = ? AND reporter_hash = ?")
      .bind(releaseId, reporterHash)
      .first<{ report_id: string }>();
    return Boolean(row);
  }

  public async insertReport(params: {
    readonly reportId: string;
    readonly releaseId: string;
    readonly reason: CloudReportReason;
    readonly details: string;
    readonly reporterType: "user" | "anonymous";
    readonly reporterHash: string;
    readonly reporterIpHash: string;
    readonly nowIso: string;
    readonly hour: string;
    readonly hourlyLimit: number;
  }): Promise<boolean> {
    const scope = `report_ip:${params.reporterIpHash}`;
    const [inserted] = await this.db.batch([this.db
      .prepare(
        `INSERT INTO reports (
           report_id, release_id, reason, details, status,
           reporter_type, reporter_hash, reporter_ip_hash, created_at, resolved_at
         ) SELECT ?, ?, ?, ?, 'open', ?, ?, ?, ?, NULL
         WHERE EXISTS (SELECT 1 FROM releases WHERE release_id = ? AND status IN ('active', 'hidden_under_review'))
           AND COALESCE((SELECT value FROM quota_counters WHERE scope_key = ? AND metric = 'reports' AND window_key = ?), 0) < ?
         ON CONFLICT(release_id, reporter_hash) DO NOTHING`,
      )
      .bind(
        params.reportId,
        params.releaseId,
        params.reason,
        params.details,
        params.reporterType,
        params.reporterHash,
        params.reporterIpHash,
        params.nowIso,
        params.releaseId, scope, params.hour, params.hourlyLimit,
      ),
      this.db.prepare(`INSERT INTO quota_counters (scope_key, metric, window_key, value, updated_at)
         SELECT ?, 'reports', ?, 1, ? WHERE changes() = 1
         ON CONFLICT(scope_key, metric, window_key) DO UPDATE SET value = value + 1, updated_at = excluded.updated_at`)
        .bind(scope, params.hour, params.nowIso),
    ]);
    return inserted?.meta.changes === 1;
  }

  public async countOpenUniqueReports(releaseId: string): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS cnt FROM reports WHERE release_id = ? AND status = 'open'")
      .bind(releaseId)
      .first<{ cnt: number }>();
    return row?.cnt ?? 0;
  }

  public async listReports(params: {
    readonly status?: "open" | "resolved" | "dismissed";
    readonly releaseId?: string;
    readonly limit: number;
    readonly cursor: TimestampIdCursor | null;
  }): Promise<{ readonly items: CloudReportRecord[]; readonly nextCursor: string | null }> {
    const conditions: string[] = [];
    const bindings: unknown[] = [];

    if (params.status) {
      conditions.push("status = ?");
      bindings.push(params.status);
    }
    if (params.releaseId) {
      conditions.push("release_id = ?");
      bindings.push(params.releaseId);
    }
    if (params.cursor) {
      conditions.push("(created_at, report_id) < (?, ?)");
      bindings.push(params.cursor.t, params.cursor.id);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `
      SELECT * FROM reports
      ${where}
      ORDER BY created_at DESC, report_id DESC
      LIMIT ?
    `;
    bindings.push(params.limit + 1);

    const res = await this.db.prepare(sql).bind(...bindings).all<DbReportRow>();
    const hasMore = res.results.length > params.limit;
    const rows = hasMore ? res.results.slice(0, params.limit) : res.results;
    const last = rows[rows.length - 1];
    const nextCursor =
      hasMore && last ? encodeTimestampIdCursor({ t: last.created_at, id: last.report_id }) : null;

    return {
      items: rows.map((r) => ({
        reportId: r.report_id,
        releaseId: r.release_id,
        reason: r.reason,
        details: r.details,
        status: r.status,
        reporterType: r.reporter_type,
        createdAt: r.created_at,
      })),
      nextCursor,
    };
  }

  /** Strictly append-only immutable audit log write. */
  public async appendAuditLog(params: AuditLogWrite): Promise<void> {
    await this.auditLogStatement(params).run();
  }

  private auditLogStatement(params: AuditLogWrite, whenChanged = false): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO moderation_audit_logs (
           audit_log_id, action, target_release_id, target_user_id,
           actor_id, actor_role, reason, metadata_json, created_at
         ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? ${whenChanged ? "WHERE changes() = 1" : ""}`,
      )
      .bind(
        params.auditLogId,
        params.action,
        params.targetReleaseId ?? null,
        params.targetUserId ?? null,
        params.actorId,
        params.actorRole,
        params.reason,
        params.metadata ? JSON.stringify(params.metadata) : null,
        params.nowIso,
      );
  }

  public async listAuditLogs(params: {
    readonly releaseId?: string;
    readonly limit: number;
    readonly cursor: TimestampIdCursor | null;
  }): Promise<{ readonly items: CloudModerationAuditLogEntry[]; readonly nextCursor: string | null }> {
    const conditions: string[] = [];
    const bindings: unknown[] = [];

    if (params.releaseId) {
      conditions.push("target_release_id = ?");
      bindings.push(params.releaseId);
    }
    if (params.cursor) {
      conditions.push("(created_at, audit_log_id) < (?, ?)");
      bindings.push(params.cursor.t, params.cursor.id);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `
      SELECT * FROM moderation_audit_logs
      ${where}
      ORDER BY created_at DESC, audit_log_id DESC
      LIMIT ?
    `;
    bindings.push(params.limit + 1);

    const res = await this.db.prepare(sql).bind(...bindings).all<DbAuditLogRow>();
    const hasMore = res.results.length > params.limit;
    const rows = hasMore ? res.results.slice(0, params.limit) : res.results;
    const last = rows[rows.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeTimestampIdCursor({ t: last.created_at, id: last.audit_log_id })
        : null;

    return {
      items: rows.map((row) => {
        const metadata = parseMetadataJson(row.metadata_json);
        return {
          auditLogId: row.audit_log_id,
          action: row.action,
          ...(row.target_release_id !== null ? { targetReleaseId: row.target_release_id } : {}),
          ...(row.target_user_id !== null ? { targetUserId: row.target_user_id } : {}),
          actorId: row.actor_id,
          actorRole: row.actor_role,
          reason: row.reason,
          ...(metadata !== undefined ? { metadata } : {}),
          createdAt: row.created_at,
        };
      }),
      nextCursor,
    };
  }

  // --------------------------------------------------------------------------
  // Cron Housekeeping
  // --------------------------------------------------------------------------

  public async purgeExpiredEphemeralRecords(cutoffIso: string): Promise<void> {
    const cutoffMs = Date.parse(cutoffIso);
    const bucketCutoff = Number.isFinite(cutoffMs)
      ? Math.floor(cutoffMs / (CLOUD_LIMITS.viewDedupeWindowSeconds * 1000))
      : 0;
    await this.db.batch([
      this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(cutoffIso),
      this.db.prepare("DELETE FROM oauth_states WHERE expires_at < ?").bind(cutoffIso),
      this.db.prepare("DELETE FROM email_otps WHERE expires_at < ?").bind(cutoffIso),
      this.db.prepare("DELETE FROM desktop_auth_codes WHERE expires_at < ?").bind(cutoffIso),
      this.db.prepare("DELETE FROM release_view_dedupe WHERE window_bucket < ?").bind(bucketCutoff),
      this.db.prepare("DELETE FROM quota_counters WHERE metric IN ('like_actions', 'view_records') AND updated_at < ?")
        .bind(cutoffIso),
      this.db.prepare("DELETE FROM quota_counters WHERE metric IN ('remix_bundles', 'remix_files') AND updated_at < ?")
        .bind(cutoffIso),
    ]);
  }
}

function sanitizeHandle(raw: string): string {
  const base = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 28);
  return base.length >= 2 ? base : "creator";
}
