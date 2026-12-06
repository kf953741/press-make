-- PressMake Cloud Phase 1 — Initial D1 Schema & Composite Cursor Indexes
-- Pure SQLite / Cloudflare D1 DDL. All hot queries use composite indexes + keyset cursors.

PRAGMA foreign_keys = ON;

-- 1. Accounts
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  suspended_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 2. Federated & Email Identities (strictly 1:1 per provider + subject)
CREATE TABLE IF NOT EXISTS user_identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'email')),
  provider_subject TEXT NOT NULL,
  email TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (provider, provider_subject)
);

CREATE INDEX IF NOT EXISTS idx_user_identities_user
  ON user_identities(user_id);

-- 3. Web (__Host-pm_session) & Desktop (Bearer) Sessions (hashed tokens only)
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_type TEXT NOT NULL CHECK (session_type IN ('web', 'desktop')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_active
  ON sessions(user_id, revoked_at, expires_at);

CREATE INDEX IF NOT EXISTS idx_sessions_expires
  ON sessions(expires_at);

-- 4. Short-lived OAuth CSRF States (bound to __Host-pm_oauth_state cookie)
CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('github')),
  intent TEXT NOT NULL CHECK (intent IN ('web', 'desktop')),
  desktop_state TEXT,
  code_challenge TEXT,
  desktop_callback_port INTEGER,
  return_to TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires
  ON oauth_states(expires_at);

-- 5. Email 6-Digit OTP Challenges (salted SHA-256 hashes only)
CREATE TABLE IF NOT EXISTS email_otps (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  request_ip_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_email_otps_email_created
  ON email_otps(email, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_email_otps_expires
  ON email_otps(expires_at);

-- 6. Single-Use Desktop PKCE S256 Authorization Codes (hashed codes only)
CREATE TABLE IF NOT EXISTS desktop_auth_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  desktop_state TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_desktop_auth_codes_expires
  ON desktop_auth_codes(expires_at);

-- 7. Streaming Publish Staging Sessions
CREATE TABLE IF NOT EXISTS publish_sessions (
  session_id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('open', 'committed', 'aborted', 'expired')),
  engine_id TEXT NOT NULL,
  serving_profile TEXT NOT NULL,
  entry TEXT NOT NULL,
  artifact_digest_hex TEXT NOT NULL,
  requires_wasm_eval INTEGER NOT NULL DEFAULT 0 CHECK (requires_wasm_eval IN (0, 1)),
  total_bytes INTEGER NOT NULL,
  file_count INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('unlisted', 'public')),
  parent_release_id TEXT,
  project_key TEXT,
  revision_number INTEGER,
  cover_required INTEGER NOT NULL DEFAULT 0 CHECK (cover_required IN (0, 1)),
  cover_expected_bytes INTEGER,
  cover_expected_sha256 TEXT,
  cover_expected_mime TEXT,
  cover_uploaded INTEGER NOT NULL DEFAULT 0 CHECK (cover_uploaded IN (0, 1)),
  cover_extension TEXT,
  cover_width INTEGER,
  cover_height INTEGER,
  client_ip_hash TEXT NOT NULL,
  quota_window_day TEXT NOT NULL,
  quota_reserved INTEGER NOT NULL DEFAULT 1 CHECK (quota_reserved IN (0, 1)),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  committed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_publish_sessions_user_status
  ON publish_sessions(user_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_publish_sessions_status_expires
  ON publish_sessions(status, expires_at);

-- 8. Declared Files in a Staging Session
CREATE TABLE IF NOT EXISTS publish_session_files (
  session_id TEXT NOT NULL REFERENCES publish_sessions(session_id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256_hex TEXT NOT NULL,
  content_type TEXT NOT NULL,
  uploaded INTEGER NOT NULL DEFAULT 0 CHECK (uploaded IN (0, 1)),
  uploaded_at TEXT,
  PRIMARY KEY (session_id, rel_path)
);

-- 9. Immutable Published Releases
CREATE TABLE IF NOT EXISTS releases (
  release_id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  title_lower TEXT NOT NULL,
  description TEXT NOT NULL,
  description_lower TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  engine_id TEXT NOT NULL,
  serving_profile TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('unlisted', 'public')),
  status TEXT NOT NULL CHECK (status IN ('active', 'hidden_under_review', 'unpublished_by_author', 'taken_down')),
  featured_rank INTEGER NOT NULL DEFAULT 0,
  entry TEXT NOT NULL,
  total_bytes INTEGER NOT NULL,
  file_count INTEGER NOT NULL,
  artifact_digest_hex TEXT NOT NULL,
  requires_wasm_eval INTEGER NOT NULL DEFAULT 0 CHECK (requires_wasm_eval IN (0, 1)),
  cover_extension TEXT,
  cover_bytes INTEGER NOT NULL DEFAULT 0,
  assets_purged INTEGER NOT NULL DEFAULT 0 CHECK (assets_purged IN (0, 1)),
  parent_release_id TEXT,
  project_key TEXT,
  revision_number INTEGER,
  published_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Composite cursor indexes for community square & author library (zero full-table scans)
CREATE INDEX IF NOT EXISTS idx_releases_public_newest
  ON releases(status, visibility, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_public_featured
  ON releases(status, visibility, featured_rank DESC, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_public_engine_newest
  ON releases(status, visibility, engine_id, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_author_newest
  ON releases(author_id, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_author_project_newest
  ON releases(author_id, project_key, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_author_status
  ON releases(author_id, status);

-- Auxiliary indexed tag lookup table for indexed community tag filtering
CREATE TABLE IF NOT EXISTS release_tags (
  tag_lower TEXT NOT NULL,
  release_id TEXT NOT NULL REFERENCES releases(release_id) ON DELETE CASCADE,
  PRIMARY KEY (tag_lower, release_id)
);

CREATE INDEX IF NOT EXISTS idx_release_tags_release
  ON release_tags(release_id);

-- 10. Immutable Release File Manifest (authoritative R2 + MIME + ETag index)
CREATE TABLE IF NOT EXISTS release_files (
  release_id TEXT NOT NULL REFERENCES releases(release_id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256_hex TEXT NOT NULL,
  content_type TEXT NOT NULL,
  PRIMARY KEY (release_id, rel_path)
);

-- 11. Abuse Reports (covers BOTH public and unlisted releases; deduplicated per reporter)
CREATE TABLE IF NOT EXISTS reports (
  report_id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL REFERENCES releases(release_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  details TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  reporter_type TEXT NOT NULL CHECK (reporter_type IN ('user', 'anonymous')),
  reporter_hash TEXT NOT NULL,
  reporter_ip_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (release_id, reporter_hash)
);

CREATE INDEX IF NOT EXISTS idx_reports_status_created
  ON reports(status, created_at DESC, report_id DESC);

CREATE INDEX IF NOT EXISTS idx_reports_release_status
  ON reports(release_id, status);

-- 12. Append-Only Immutable Moderation & Lifecycle Audit Logs
CREATE TABLE IF NOT EXISTS moderation_audit_logs (
  audit_log_id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  target_release_id TEXT,
  target_user_id TEXT,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('system', 'admin', 'author')),
  reason TEXT NOT NULL,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_moderation_audit_created
  ON moderation_audit_logs(created_at DESC, audit_log_id DESC);

CREATE INDEX IF NOT EXISTS idx_moderation_audit_release
  ON moderation_audit_logs(target_release_id, created_at DESC);

-- 13. Sliding/Windowed Rate-Limit & Quota Counters (Account, IP, Global Circuit Breaker)
CREATE TABLE IF NOT EXISTS quota_counters (
  scope_key TEXT NOT NULL,
  metric TEXT NOT NULL,
  window_key TEXT NOT NULL,
  value INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, metric, window_key)
);
