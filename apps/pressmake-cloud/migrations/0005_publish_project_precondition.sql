ALTER TABLE publish_sessions ADD COLUMN expected_project_absent INTEGER NOT NULL DEFAULT 0
  CHECK (expected_project_absent IN (0, 1));
