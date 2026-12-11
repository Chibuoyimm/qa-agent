ALTER TABLE project_repository_sources ADD COLUMN IF NOT EXISTS checked_at timestamptz;
ALTER TABLE project_repository_sources ADD COLUMN IF NOT EXISTS checked_commit text;
ALTER TABLE repository_surveys ADD COLUMN IF NOT EXISTS surveyed_at timestamptz;
CREATE INDEX IF NOT EXISTS surveys_by_source ON repository_surveys(source_id,surveyed_at DESC);
