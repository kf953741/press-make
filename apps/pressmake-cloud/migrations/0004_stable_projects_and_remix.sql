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
ALTER TABLE publish_sessions ADD COLUMN idempotency_payload_hash TEXT;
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

-- 4. Backfill stable projects for releases with a pre-existing project key. Preserve the
-- original revisions and immutable release URLs, including duplicate legacy revision hints.
WITH ranked AS (
  SELECT release_id,
         ROW_NUMBER() OVER (
           PARTITION BY author_id, project_key
           ORDER BY COALESCE(revision_number, 0) DESC, published_at DESC, release_id DESC
         ) AS position
  FROM releases WHERE project_key IS NOT NULL
)
UPDATE releases
SET is_project_latest = 0
WHERE release_id IN (SELECT release_id FROM ranked WHERE position > 1);

WITH history AS (
  SELECT author_id, project_key, COUNT(*) AS release_count,
         SUM(view_count) AS views, SUM(like_count) AS likes, MIN(published_at) AS created_at
  FROM releases WHERE project_key IS NOT NULL GROUP BY author_id, project_key
)
INSERT INTO projects (
  project_id, author_id, project_key, slug, latest_release_id, latest_revision_number,
  release_count, status, visibility, total_view_count, total_like_count, created_at, updated_at
)
SELECT 'prj_legacy_' || r.release_id, r.author_id, r.project_key, 'project-' || r.release_id,
       r.release_id, COALESCE(r.revision_number, 1), h.release_count, r.status, r.visibility,
       h.views, h.likes, h.created_at, r.updated_at
FROM releases r JOIN history h USING (author_id, project_key)
WHERE r.is_project_latest = 1;

-- Invalidate snapshots built before the stable project URLs were available.
UPDATE community_feed_revision SET revision = revision + 1 WHERE id = 1;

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

-- 6. Enforce one latest release per project. The publish transaction allocates the
-- next revision while guarding the latest pointer, so historical numbers can stay intact.
CREATE UNIQUE INDEX IF NOT EXISTS idx_releases_author_project_latest
  ON releases(author_id, project_key)
  WHERE project_key IS NOT NULL AND is_project_latest = 1;

CREATE INDEX IF NOT EXISTS idx_releases_remixed_from
  ON releases(remixed_from_release_id, published_at DESC, release_id DESC)
  WHERE remixed_from_release_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_remix_quota_expiry
  ON quota_counters(updated_at)
  WHERE metric IN ('remix_bundles', 'remix_files');

-- A creator may revoke Remix or moderate the source while a dependent upload is staged.
CREATE TRIGGER release_remix_requires_opt_in BEFORE INSERT ON releases
WHEN NEW.remixed_from_release_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM releases src WHERE src.release_id = NEW.remixed_from_release_id
    AND src.status = 'active' AND src.visibility = 'public' AND src.allow_remix = 1 AND src.assets_purged = 0
)
BEGIN
  SELECT RAISE(ABORT, 'Remix source is no longer available for remixing');
END;

CREATE TRIGGER release_remix_count_insert AFTER INSERT ON releases
WHEN NEW.remixed_from_release_id IS NOT NULL AND NEW.status = 'active' AND NEW.visibility = 'public'
BEGIN
  UPDATE releases SET remix_count = remix_count + 1 WHERE release_id = NEW.remixed_from_release_id;
END;

CREATE TRIGGER release_remix_count_update AFTER UPDATE OF status, visibility ON releases
WHEN NEW.remixed_from_release_id IS NOT NULL
  AND (NEW.status = 'active' AND NEW.visibility = 'public') <> (OLD.status = 'active' AND OLD.visibility = 'public')
BEGIN
  UPDATE releases SET remix_count = MAX(0, remix_count + CASE WHEN NEW.status = 'active' AND NEW.visibility = 'public' THEN 1 ELSE -1 END)
  WHERE release_id = NEW.remixed_from_release_id;
END;
