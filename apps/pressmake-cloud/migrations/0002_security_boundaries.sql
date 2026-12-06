CREATE TABLE community_feed_revision (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL
);

INSERT INTO community_feed_revision (id, revision) VALUES (1, 1);

CREATE TRIGGER community_feed_release_insert AFTER INSERT ON releases
WHEN NEW.status = 'active' AND NEW.visibility = 'public'
BEGIN
  UPDATE community_feed_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER community_feed_release_update AFTER UPDATE ON releases
WHEN (OLD.status = 'active' AND OLD.visibility = 'public')
  OR (NEW.status = 'active' AND NEW.visibility = 'public')
BEGIN
  UPDATE community_feed_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER community_feed_release_delete AFTER DELETE ON releases
WHEN OLD.status = 'active' AND OLD.visibility = 'public'
BEGIN
  UPDATE community_feed_revision SET revision = revision + 1 WHERE id = 1;
END;

CREATE TRIGGER moderation_audit_no_update BEFORE UPDATE ON moderation_audit_logs
BEGIN
  SELECT RAISE(ABORT, 'Moderation audit logs are append-only');
END;

CREATE TRIGGER moderation_audit_no_delete BEFORE DELETE ON moderation_audit_logs
BEGIN
  SELECT RAISE(ABORT, 'Moderation audit logs are append-only');
END;

CREATE TRIGGER moderation_audit_no_replace BEFORE INSERT ON moderation_audit_logs
WHEN EXISTS (SELECT 1 FROM moderation_audit_logs WHERE audit_log_id = NEW.audit_log_id)
BEGIN
  SELECT RAISE(ABORT, 'Moderation audit logs are append-only');
END;

CREATE INDEX idx_reports_created ON reports(created_at DESC, report_id DESC);
CREATE INDEX idx_reports_release_created ON reports(release_id, created_at DESC, report_id DESC);
CREATE INDEX idx_reports_release_status_created ON reports(release_id, status, created_at DESC, report_id DESC);
CREATE INDEX idx_audit_release_cursor ON moderation_audit_logs(target_release_id, created_at DESC, audit_log_id DESC);
CREATE INDEX idx_release_engine_featured ON releases(status, visibility, engine_id, featured_rank DESC, published_at DESC, release_id DESC);

ALTER TABLE publish_sessions ADD COLUMN commit_started_at TEXT;
ALTER TABLE publish_sessions ADD COLUMN upload_started INTEGER NOT NULL DEFAULT 0 CHECK (upload_started IN (0, 1));
ALTER TABLE publish_sessions ADD COLUMN staging_cleaned_at TEXT;
ALTER TABLE publish_sessions ADD COLUMN cover_uploading INTEGER NOT NULL DEFAULT 0 CHECK (cover_uploading IN (0, 1));
ALTER TABLE publish_session_files ADD COLUMN uploading INTEGER NOT NULL DEFAULT 0 CHECK (uploading IN (0, 1));

UPDATE publish_sessions SET upload_started = 1
WHERE cover_uploaded = 1 OR EXISTS (
  SELECT 1 FROM publish_session_files f WHERE f.session_id = publish_sessions.session_id AND f.uploaded = 1
);

CREATE INDEX idx_publish_pending_cleanup ON publish_sessions(status, staging_cleaned_at, expires_at);

ALTER TABLE releases ADD COLUMN assets_purge_pending_at TEXT;
CREATE INDEX idx_release_pending_purge ON releases(assets_purge_pending_at)
  WHERE assets_purge_pending_at IS NOT NULL;
