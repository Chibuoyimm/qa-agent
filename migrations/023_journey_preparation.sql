-- Public file identifiers stay with the discovery, never in the plan or
-- the model response. A new scan replaces them when it finishes.
ALTER TABLE project_journey_discovery ADD COLUMN IF NOT EXISTS public_indexes jsonb NOT NULL DEFAULT '{}';

-- One resumable preparation per discovery. Only unapproved proposals and
-- progress are stored here. No source code, account values or browser work.
CREATE TABLE IF NOT EXISTS journey_preparations (
    project_id text PRIMARY KEY REFERENCES project_journey_discovery(project_id) ON DELETE CASCADE,
    version text NOT NULL,
    target text NOT NULL,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','working','paused','failed')),
    total int NOT NULL CHECK (total BETWEEN 1 AND 50),
    results jsonb NOT NULL DEFAULT '[]',
    current_name text NOT NULL DEFAULT '',
    problem text NOT NULL DEFAULT '',
    lease text,
    attempts int NOT NULL DEFAULT 0,
    available_at timestamptz NOT NULL DEFAULT now()
);
-- Null means every unresolved journey. A retry always refers to the
-- original reviewable version so that setup indexes cannot drift.
ALTER TABLE journey_preparations ADD COLUMN IF NOT EXISTS selected_items text[];
ALTER TABLE journey_preparations ADD COLUMN IF NOT EXISTS activity text NOT NULL DEFAULT '';
ALTER TABLE journey_preparations ADD COLUMN IF NOT EXISTS activity_started_at timestamptz;
ALTER TABLE journey_preparations ADD COLUMN IF NOT EXISTS repository_waits int NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS journey_preparations_pending ON journey_preparations(available_at)
    WHERE status IN ('queued','working');

CREATE OR REPLACE FUNCTION manage_journey_preparation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.version <> OLD.version THEN
        DELETE FROM journey_preparations WHERE project_id=OLD.project_id;
    END IF;
    IF NEW.status='ready' AND OLD.status='scanning' AND NEW.settings->>'prepare_setup'='true'
       AND jsonb_array_length(NULLIF(NEW.proposal #> '{whole_app,needs_setup}', 'null'::jsonb)) > 0 THEN
        INSERT INTO journey_preparations(project_id,version,target,total)
        SELECT id,NEW.version,base_url,jsonb_array_length(NEW.proposal #> '{whole_app,needs_setup}')
        FROM projects WHERE id=NEW.project_id;
    END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER preparation_on_discovery
    AFTER UPDATE OF version, status ON project_journey_discovery
    FOR EACH ROW EXECUTE FUNCTION manage_journey_preparation();
