-- PressMake Cloud Phase 1.5 — Community Engagement (Views, Likes & Ranked Gallery Indexes)
-- Pure SQLite / Cloudflare D1 DDL. All community feed sort/filter queries use composite indexes + keyset cursors.

PRAGMA foreign_keys = ON;

-- 1. Engagement counters on releases
ALTER TABLE releases ADD COLUMN view_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE releases ADD COLUMN like_count INTEGER NOT NULL DEFAULT 0;

-- 2. Composite cursor indexes for community gallery sorting (zero full-table scans)
CREATE INDEX IF NOT EXISTS idx_releases_public_views
  ON releases(status, visibility, view_count DESC, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_public_likes
  ON releases(status, visibility, like_count DESC, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_public_engine_views
  ON releases(status, visibility, engine_id, view_count DESC, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_public_engine_likes
  ON releases(status, visibility, engine_id, like_count DESC, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_author_status_newest
  ON releases(author_id, status, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_author_status_views
  ON releases(author_id, status, view_count DESC, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_author_status_likes
  ON releases(author_id, status, like_count DESC, published_at DESC, release_id DESC);

-- 3. Authenticated per-user release likes (idempotent PK)
CREATE TABLE IF NOT EXISTS release_likes (
  release_id TEXT NOT NULL REFERENCES releases(release_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (release_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_release_likes_user
  ON release_likes(user_id, release_id);

-- 4. Anti-spam view deduplication buckets (salted viewer hash only; never stores plaintext IPs)
CREATE TABLE IF NOT EXISTS release_view_dedupe (
  release_id TEXT NOT NULL REFERENCES releases(release_id) ON DELETE CASCADE,
  viewer_hash TEXT NOT NULL,
  window_bucket INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (release_id, viewer_hash, window_bucket)
);

CREATE INDEX IF NOT EXISTS idx_release_view_dedupe_bucket
  ON release_view_dedupe(window_bucket);

CREATE INDEX IF NOT EXISTS idx_community_quota_expiry
  ON quota_counters(updated_at) WHERE metric IN ('like_actions', 'view_records');
