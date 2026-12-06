/**
 * Parameterized D1 data access repository for PressMake Cloud Phase 1.
 * All hot queries use composite indexes + opaque keyset cursors (zero OFFSET / full-table scans).
 * Audit logs are strictly append-only.
 */

import {
  buildPortalCoverUrl,
  buildPortalPlayUrl,
  buildSandboxOrigin,
  type CloudAuthIntent,
  type CloudAuthProvider,
  type CloudCommunityReleaseCard,
  type CloudCoverExtension,
  type CloudFeedQuery,
  type CloudModerationAction,
  type CloudModerationAuditLogEntry,
  type CloudPublishManifestFile,
  type CloudPublishedRelease,
  type CloudReleaseStatus,
  type CloudReportReason,
  type CloudReportRecord,
  type CloudSupportedEngineId,
  type CloudSupportedServingProfile,
  type CloudUserProfile,
  type CloudVisibility,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";
import type { D1Database, D1PreparedStatement } from "../cf-types.js";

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
  readonly f?: number;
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
    if (parsed.f !== undefined && (typeof parsed.f !== "number" || !Number.isInteger(parsed.f))) {
      return null;
    }
    return {
      p: parsed.p,
      id: parsed.id,
      ...(parsed.f !== undefined ? { f: parsed.f } : {}),
    };
  } catch {
    return null;
  }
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

export interface DbPublishSessionRow {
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
  readonly entry: string;
  readonly total_bytes: number;
  readonly file_count: number;
  readonly artifact_digest_hex: string;
  readonly requires_wasm_eval: number;
  readonly cover_extension: CloudCoverExtension | null;
  readonly cover_bytes: number;
  readonly assets_purged: number;
  readonly parent_release_id: string | null;
  readonly project_key: string | null;
  readonly revision_number: number | null;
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

export function mapReleaseRowToPublished(
  row: DbReleaseWithAuthorRow,
  origins: NormalizedCloudOriginConfig,
): CloudPublishedRelease {
  const coverUrl = row.cover_extension
    ? buildPortalCoverUrl(row.release_id, row.cover_extension, origins)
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
    ...(row.parent_release_id !== null ? { parentReleaseId: row.parent_release_id } : {}),
    ...(row.project_key !== null ? { projectKey: row.project_key } : {}),
    ...(row.revision_number !== null ? { revisionNumber: row.revision_number } : {}),
    author: {
      id: row.author_id,
      handle: row.author_handle,
      displayName: row.author_display_name,
      ...(row.author_avatar_url !== null ? { avatarUrl: row.author_avatar_url } : {}),
    },
    publishedAt: row.published_at,
    updatedAt: row.updated_at,
  };
}

export function mapReleaseRowToFeedCard(
  row: DbReleaseWithAuthorRow,
  origins: NormalizedCloudOriginConfig,
): CloudCommunityReleaseCard {
  const coverUrl = row.cover_extension
    ? buildPortalCoverUrl(row.release_id, row.cover_extension, origins)
    : undefined;
  return {
    releaseId: row.release_id,
    title: row.title,
    description: row.description,
    tags: parseTagsJson(row.tags_json),
    engineId: row.engine_id,
    playUrl: buildPortalPlayUrl(row.release_id, origins),
    ...(coverUrl !== undefined ? { coverUrl } : {}),
    totalBytes: row.total_bytes,
    author: {
      id: row.author_id,
      handle: row.author_handle,
      displayName: row.author_display_name,
      ...(row.author_avatar_url !== null ? { avatarUrl: row.author_avatar_url } : {}),
    },
    publishedAt: row.published_at,
  };
}

// ============================================================================
// Repository Implementation
// ============================================================================

const RELEASE_SELECT_COLUMNS = `
  r.release_id, r.author_id, r.title, r.description, r.tags_json,
  r.engine_id, r.serving_profile, r.visibility, r.status, r.featured_rank,
  r.entry, r.total_bytes, r.file_count, r.artifact_digest_hex, r.requires_wasm_eval,
  r.cover_extension, r.cover_bytes, r.assets_purged,
  r.parent_release_id, r.project_key, r.revision_number,
  r.published_at, r.updated_at,
  u.handle AS author_handle, u.display_name AS author_display_name, u.avatar_url AS author_avatar_url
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
  }): Promise<void> {
    await this.db.batch([
      this.db
        .prepare("UPDATE email_otps SET consumed_at = ? WHERE email = ? AND consumed_at IS NULL")
        .bind(params.nowIso, params.email),
      this.db
        .prepare(
          `INSERT INTO email_otps (
             id, email, code_hash, salt, attempts, max_attempts,
             expires_at, consumed_at, request_ip_hash, created_at
           ) VALUES (?, ?, ?, ?, 0, ?, ?, NULL, ?, ?)`,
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
        ),
    ]);
  }

  public async deleteEmailOtpById(id: string): Promise<void> {
    await this.db.prepare("DELETE FROM email_otps WHERE id = ?").bind(id).run();
  }

  public async incrementEmailOtpAttempts(id: string): Promise<number> {
    await this.db
      .prepare("UPDATE email_otps SET attempts = attempts + 1 WHERE id = ?")
      .bind(id)
      .run();
    const row = await this.db
      .prepare("SELECT attempts FROM email_otps WHERE id = ?")
      .bind(id)
      .first<{ attempts: number }>();
    return row?.attempts ?? 0;
  }

  public async consumeEmailOtp(id: string, nowIso: string): Promise<boolean> {
    const res = await this.db
      .prepare("UPDATE email_otps SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL")
      .bind(nowIso, id)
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

  public async incrementDesktopAuthCodeFailures(codeHash: string): Promise<number> {
    await this.db
      .prepare("UPDATE desktop_auth_codes SET failed_attempts = failed_attempts + 1 WHERE code_hash = ?")
      .bind(codeHash)
      .run();
    const row = await this.db
      .prepare("SELECT failed_attempts FROM desktop_auth_codes WHERE code_hash = ?")
      .bind(codeHash)
      .first<{ failed_attempts: number }>();
    return row?.failed_attempts ?? 0;
  }

  public async consumeDesktopAuthCode(codeHash: string, nowIso: string): Promise<boolean> {
    const res = await this.db
      .prepare(
        "UPDATE desktop_auth_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL",
      )
      .bind(nowIso, codeHash)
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

  public async incrementQuotaCounter(
    scopeKey: string,
    metric: string,
    windowKey: string,
    delta: number,
    nowIso: string,
  ): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO quota_counters (scope_key, metric, window_key, value, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope_key, metric, window_key)
         DO UPDATE SET value = value + excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(scopeKey, metric, windowKey, delta, nowIso)
      .run();
  }

  public async decrementQuotaCounter(
    scopeKey: string,
    metric: string,
    windowKey: string,
    delta: number,
    nowIso: string,
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE quota_counters
         SET value = MAX(0, value - ?), updated_at = ?
         WHERE scope_key = ? AND metric = ? AND window_key = ?`,
      )
      .bind(delta, nowIso, scopeKey, metric, windowKey)
      .run();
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
  // Publish Staging Sessions
  // --------------------------------------------------------------------------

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
    readonly cover?: {
      readonly bytes: number;
      readonly sha256Hex: string;
      readonly contentType: string;
    };
    readonly clientIpHash: string;
    readonly quotaWindowDay: string;
    readonly expiresAt: string;
    readonly nowIso: string;
  }): Promise<void> {
    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO publish_sessions (
             session_id, release_id, user_id, status, engine_id, serving_profile,
             entry, artifact_digest_hex, requires_wasm_eval, total_bytes, file_count,
             title, description, tags_json, visibility,
             parent_release_id, project_key, revision_number,
             cover_required, cover_expected_bytes, cover_expected_sha256, cover_expected_mime,
             cover_uploaded, client_ip_hash, quota_window_day, quota_reserved,
             expires_at, created_at
           ) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, ?, ?)`,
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
          params.cover ? 1 : 0,
          params.cover?.bytes ?? null,
          params.cover?.sha256Hex ?? null,
          params.cover?.contentType ?? null,
          params.clientIpHash,
          params.quotaWindowDay,
          params.expiresAt,
          params.nowIso,
        ),
    ];

    for (const file of params.files) {
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO publish_session_files (
               session_id, rel_path, bytes, sha256_hex, content_type, uploaded, uploaded_at
             ) VALUES (?, ?, ?, ?, ?, 0, NULL)`,
          )
          .bind(params.sessionId, file.path, file.bytes, file.sha256Hex, file.contentType),
      );
    }

    await this.db.batch(stmts);
  }

  public async getPublishSession(sessionId: string): Promise<DbPublishSessionRow | null> {
    return this.db
      .prepare("SELECT * FROM publish_sessions WHERE session_id = ?")
      .bind(sessionId)
      .first<DbPublishSessionRow>();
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
  ): Promise<{ readonly uploadedCount: number; readonly totalCount: number }> {
    await this.db
      .prepare(
        "UPDATE publish_session_files SET uploaded = 1, uploaded_at = ? WHERE session_id = ? AND rel_path = ?",
      )
      .bind(nowIso, sessionId, relPath)
      .run();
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
  }): Promise<void> {
    await this.db
      .prepare(
        `UPDATE publish_sessions
         SET cover_uploaded = 1, cover_extension = ?, cover_width = ?, cover_height = ?
         WHERE session_id = ?`,
      )
      .bind(params.extension, params.width, params.height, params.sessionId)
      .run();
  }

  public async markPublishSessionStatus(
    sessionId: string,
    nextStatus: "aborted" | "expired",
  ): Promise<boolean> {
    const res = await this.db
      .prepare(
        "UPDATE publish_sessions SET status = ?, quota_reserved = 0 WHERE session_id = ? AND status = 'open'",
      )
      .bind(nextStatus, sessionId)
      .run();
    return (res.meta.changes ?? 0) === 1;
  }

  public async listExpiredOpenPublishSessions(nowIso: string, limit = 50): Promise<DbPublishSessionRow[]> {
    const res = await this.db
      .prepare(
        `SELECT * FROM publish_sessions
         WHERE status = 'open' AND expires_at <= ?
         ORDER BY expires_at ASC
         LIMIT ?`,
      )
      .bind(nowIso, limit)
      .all<DbPublishSessionRow>();
    return res.results;
  }

  public async commitPublishSessionAtomic(params: {
    readonly session: DbPublishSessionRow;
    readonly files: readonly DbPublishSessionFileRow[];
    readonly nowIso: string;
  }): Promise<void> {
    const s = params.session;
    const tags = parseTagsJson(s.tags_json);
    const coverBytes = s.cover_uploaded === 1 && s.cover_expected_bytes ? s.cover_expected_bytes : 0;

    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO releases (
             release_id, author_id, title, title_lower, description, description_lower,
             tags_json, engine_id, serving_profile, visibility, status, featured_rank,
             entry, total_bytes, file_count, artifact_digest_hex, requires_wasm_eval,
             cover_extension, cover_bytes, assets_purged,
             parent_release_id, project_key, revision_number,
             published_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
        )
        .bind(
          s.release_id,
          s.user_id,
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
          s.parent_release_id,
          s.project_key,
          s.revision_number,
          params.nowIso,
          params.nowIso,
        ),
    ];

    for (const file of params.files) {
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO release_files (release_id, rel_path, bytes, sha256_hex, content_type)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .bind(s.release_id, file.rel_path, file.bytes, file.sha256_hex, file.content_type),
      );
    }

    for (const tag of tags) {
      stmts.push(
        this.db
          .prepare("INSERT OR IGNORE INTO release_tags (tag_lower, release_id) VALUES (?, ?)")
          .bind(tag.toLowerCase(), s.release_id),
      );
    }

    stmts.push(
      this.db
        .prepare(
          "UPDATE publish_sessions SET status = 'committed', committed_at = ? WHERE session_id = ? AND status = 'open'",
        )
        .bind(params.nowIso, s.session_id),
    );

    await this.db.batch(stmts);
  }

  // --------------------------------------------------------------------------
  // Releases & Files
  // --------------------------------------------------------------------------

  public async getReleaseWithAuthor(releaseId: string): Promise<DbReleaseWithAuthorRow | null> {
    return this.db
      .prepare(
        `SELECT ${RELEASE_SELECT_COLUMNS}
         FROM releases r
         INNER JOIN users u ON u.id = r.author_id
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
    readonly nowIso: string;
  }): Promise<void> {
    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare(
          `UPDATE releases
           SET title = ?, title_lower = ?, description = ?, description_lower = ?,
               tags_json = ?, visibility = ?, updated_at = ?
           WHERE release_id = ?`,
        )
        .bind(
          params.title,
          params.title.toLowerCase(),
          params.description,
          params.description.toLowerCase(),
          JSON.stringify(params.tags),
          params.visibility,
          params.nowIso,
          params.releaseId,
        ),
      this.db.prepare("DELETE FROM release_tags WHERE release_id = ?").bind(params.releaseId),
    ];

    for (const tag of params.tags) {
      stmts.push(
        this.db
          .prepare("INSERT OR IGNORE INTO release_tags (tag_lower, release_id) VALUES (?, ?)")
          .bind(tag.toLowerCase(), params.releaseId),
      );
    }

    await this.db.batch(stmts);
  }

  public async setReleaseStatus(params: {
    readonly releaseId: string;
    readonly status: CloudReleaseStatus;
    readonly assetsPurged?: boolean;
    readonly nowIso: string;
  }): Promise<void> {
    if (params.assetsPurged !== undefined) {
      await this.db
        .prepare(
          "UPDATE releases SET status = ?, assets_purged = ?, updated_at = ? WHERE release_id = ?",
        )
        .bind(params.status, params.assetsPurged ? 1 : 0, params.nowIso, params.releaseId)
        .run();
    } else {
      await this.db
        .prepare("UPDATE releases SET status = ?, updated_at = ? WHERE release_id = ?")
        .bind(params.status, params.nowIso, params.releaseId)
        .run();
    }
  }

  public async queryPublicFeed(
    query: CloudFeedQuery,
    decodedCursor: ReleaseFeedCursor | null,
  ): Promise<{ readonly rows: DbReleaseWithAuthorRow[]; readonly nextCursor: string | null }> {
    const conditions: string[] = ["r.status = 'active'", "r.visibility = 'public'"];
    const bindings: unknown[] = [];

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
        "(r.title_lower LIKE ? ESCAPE '\\' OR r.description_lower LIKE ? ESCAPE '\\')",
      );
      bindings.push(pattern, pattern);
    }

    if (decodedCursor) {
      if (query.sort === "featured" && decodedCursor.f !== undefined) {
        conditions.push(
          "(r.featured_rank < ? OR (r.featured_rank = ? AND (r.published_at < ? OR (r.published_at = ? AND r.release_id < ?))))",
        );
        bindings.push(
          decodedCursor.f,
          decodedCursor.f,
          decodedCursor.p,
          decodedCursor.p,
          decodedCursor.id,
        );
      } else {
        conditions.push("(r.published_at < ? OR (r.published_at = ? AND r.release_id < ?))");
        bindings.push(decodedCursor.p, decodedCursor.p, decodedCursor.id);
      }
    }

    const orderBy =
      query.sort === "featured"
        ? "r.featured_rank DESC, r.published_at DESC, r.release_id DESC"
        : "r.published_at DESC, r.release_id DESC";

    const sql = `
      SELECT ${RELEASE_SELECT_COLUMNS}
      FROM releases r
      INNER JOIN users u ON u.id = r.author_id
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
            ...(query.sort === "featured" ? { f: last.featured_rank } : {}),
          })
        : null;

    return { rows, nextCursor };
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
      conditions.push("(r.published_at < ? OR (r.published_at = ? AND r.release_id < ?))");
      bindings.push(params.cursor.p, params.cursor.p, params.cursor.id);
    }

    const sql = `
      SELECT ${RELEASE_SELECT_COLUMNS}
      FROM releases r
      INNER JOIN users u ON u.id = r.author_id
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
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO reports (
           report_id, release_id, reason, details, status,
           reporter_type, reporter_hash, reporter_ip_hash, created_at, resolved_at
         ) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, NULL)`,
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
      )
      .run();
  }

  public async countOpenUniqueReports(releaseId: string): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS cnt FROM reports WHERE release_id = ? AND status = 'open'")
      .bind(releaseId)
      .first<{ cnt: number }>();
    return row?.cnt ?? 0;
  }

  public async resolveReportsForRelease(
    releaseId: string,
    nextStatus: "resolved" | "dismissed",
    nowIso: string,
  ): Promise<void> {
    await this.db
      .prepare(
        "UPDATE reports SET status = ?, resolved_at = ? WHERE release_id = ? AND status = 'open'",
      )
      .bind(nextStatus, nowIso, releaseId)
      .run();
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
      conditions.push("(created_at < ? OR (created_at = ? AND report_id < ?))");
      bindings.push(params.cursor.t, params.cursor.t, params.cursor.id);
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
  public async appendAuditLog(params: {
    readonly auditLogId: string;
    readonly action: CloudModerationAction;
    readonly targetReleaseId?: string;
    readonly targetUserId?: string;
    readonly actorId: string;
    readonly actorRole: "system" | "admin" | "author";
    readonly reason: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO moderation_audit_logs (
           audit_log_id, action, target_release_id, target_user_id,
           actor_id, actor_role, reason, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      )
      .run();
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
      conditions.push("(created_at < ? OR (created_at = ? AND audit_log_id < ?))");
      bindings.push(params.cursor.t, params.cursor.t, params.cursor.id);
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
    await this.db.batch([
      this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(cutoffIso),
      this.db.prepare("DELETE FROM oauth_states WHERE expires_at < ?").bind(cutoffIso),
      this.db.prepare("DELETE FROM email_otps WHERE expires_at < ?").bind(cutoffIso),
      this.db.prepare("DELETE FROM desktop_auth_codes WHERE expires_at < ?").bind(cutoffIso),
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
