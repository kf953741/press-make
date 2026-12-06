-- PressMake Cloud Phase 2 — Stable Project Pointers (/p/:slug), In-Place Revision Concurrency,
-- SSR Open Graph Dimensions & Opt-In Whitelist Remix Support.
-- Pure SQLite / Cloudflare D1 DDL.

PRAGMA foreign_keys = ON;

-- 1. Stable Project Pointers (1:1 per author + project_key, globally unique slug)
CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_key TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  latest_release_id TEXT NOT NULL REFERENCES releases(release_id),
  latest_revision_number INTEGER NOT NULL DEFAULT 1,
  release_count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'hidden_under_review', 'unpublished_by_author', 'taken_down')),
  visibility TEXT NOT NULL DEFAULT 'unlisted' CHECK (visibility IN ('unlisted', 'public')),
  total_view_count INTEGER NOT NULL DEFAULT 0,
  total_like_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (author_id, project_key)
);

CREATE INDEX IF NOT EXISTS idx_projects_author_updated
  ON projects(author_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_projects_latest_release
  ON projects(latest_release_id);

-- 2. Staging Publish Sessions Phase 2 Columns & Idempotency Index
ALTER TABLE publish_sessions ADD COLUMN project_slug TEXT;
ALTER TABLE publish_sessions ADD COLUMN expected_latest_release_id TEXT;
ALTER TABLE publish_sessions ADD COLUMN idempotency_key TEXT;
ALTER TABLE publish_sessions ADD COLUMN allow_remix INTEGER NOT NULL DEFAULT 0 CHECK (allow_remix IN (0, 1));
ALTER TABLE publish_sessions ADD COLUMN remixed_from_release_id TEXT;
ALTER TABLE publish_sessions ADD COLUMN remixed_from_title TEXT;
ALTER TABLE publish_sessions ADD COLUMN remixed_from_author_handle TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_publish_sessions_user_idempotency
  ON publish_sessions(user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 3. Immutable Releases Phase 2 Columns
ALTER TABLE releases ADD COLUMN project_slug TEXT;
ALTER TABLE releases ADD COLUMN previous_release_id TEXT;
ALTER TABLE releases ADD COLUMN is_project_latest INTEGER NOT NULL DEFAULT 1 CHECK (is_project_latest IN (0, 1));
ALTER TABLE releases ADD COLUMN cover_width INTEGER;
ALTER TABLE releases ADD COLUMN cover_height INTEGER;
ALTER TABLE releases ADD COLUMN allow_remix INTEGER NOT NULL DEFAULT 0 CHECK (allow_remix IN (0, 1));
ALTER TABLE releases ADD COLUMN remixed_from_release_id TEXT;
ALTER TABLE releases ADD COLUMN remixed_from_title TEXT;
ALTER TABLE releases ADD COLUMN remixed_from_author_handle TEXT;
ALTER TABLE releases ADD COLUMN remix_count INTEGER NOT NULL DEFAULT 0;

-- 4. Idempotent Backfill: keep is_project_latest = 1 only for the newest release per (author_id, project_key)
UPDATE releases
SET is_project_latest = 0
WHERE project_key IS NOT NULL
  AND release_id NOT IN (
    SELECT r1.release_id
    FROM releases r1
    WHERE r1.project_key IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM releases r2
        WHERE r2.author_id = r1.author_id
          AND r2.project_key = r1.project_key
          AND (
            COALESCE(r2.revision_number, 0) > COALESCE(r1.revision_number, 0)
            OR (COALESCE(r2.revision_number, 0) = COALESCE(r1.revision_number, 0) AND r2.published_at > r1.published_at)
            OR (COALESCE(r2.revision_number, 0) = COALESCE(r1.revision_number, 0) AND r2.published_at = r1.published_at AND r2.release_id > r1.release_id)
          )
      )
  );

-- 5. Composite Cursor Indexes for Deduplicated Community Square (zero full-table scans)
CREATE INDEX IF NOT EXISTS idx_releases_public_latest_newest
  ON releases(status, visibility, is_project_latest, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_public_latest_views
  ON releases(status, visibility, is_project_latest, view_count DESC, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_public_latest_likes
  ON releases(status, visibility, is_project_latest, like_count DESC, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_public_latest_featured
  ON releases(status, visibility, is_project_latest, featured_rank DESC, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_public_latest_engine_newest
  ON releases(status, visibility, is_project_latest, engine_id, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_public_latest_engine_views
  ON releases(status, visibility, is_project_latest, engine_id, view_count DESC, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_public_latest_engine_likes
  ON releases(status, visibility, is_project_latest, engine_id, like_count DESC, published_at DESC, release_id DESC);

CREATE INDEX IF NOT EXISTS idx_releases_public_latest_engine_featured
  ON releases(status, visibility, is_project_latest, engine_id, featured_rank DESC, published_at DESC, release_id DESC);

-- 6. Monotonic Revision Uniqueness, Project Latest Lookup, Remix Lineage & Quota Cleanup Indexes
CREATE UNIQUE INDEX IF NOT EXISTS idx_releases_author_project_revision
  ON releases(author_id, project_key, revision_number)
  WHERE project_key IS NOT NULL AND revision_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_releases_author_project_latest
  ON releases(author_id, project_key, is_project_latest)
  WHERE project_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_releases_remixed_from
  ON releases(remixed_from_release_id, published_at DESC, release_id DESC)
  WHERE remixed_from_release_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_remix_quota_expiry
  ON quota_counters(updated_at)
  WHERE metric IN ('remix_bundles', 'remix_files');
