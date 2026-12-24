-- Scenario definitions are immutable. Superseding changes the active suite only.
ALTER TABLE scenarios ADD COLUMN IF NOT EXISTS superseded boolean NOT NULL DEFAULT false;
ALTER TABLE scenarios ADD COLUMN IF NOT EXISTS edit_target text;
CREATE INDEX IF NOT EXISTS scenarios_current_journey ON scenarios(project_id,journey_id,created_at,id)
    WHERE approved AND NOT access_only AND NOT superseded;

-- Baselines for pre-existing journeys are captured with the first accepted edit.
CREATE TABLE IF NOT EXISTS journey_versions (
    journey_id text NOT NULL REFERENCES journeys(id),
    base_url text NOT NULL,
    version integer NOT NULL CHECK (version >= 1),
    summary text NOT NULL,
    checks jsonb NOT NULL,
    restored_from integer,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (journey_id,base_url,version)
);

CREATE TABLE IF NOT EXISTS journey_edits (
    id text PRIMARY KEY,
    journey_id text NOT NULL REFERENCES journeys(id),
    project_id text NOT NULL REFERENCES projects(id),
    base_url text NOT NULL,
    task_id text REFERENCES testing_tasks(id),
    request_hash text NOT NULL,
    document jsonb NOT NULL,
    state text NOT NULL CHECK (state IN ('draft','approved','discarded','revised')),
    version integer,
    run_id text REFERENCES runs(id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS journey_open_edits ON journey_edits(journey_id,base_url,created_at DESC) WHERE state='draft';
CREATE UNIQUE INDEX IF NOT EXISTS journey_edit_parent ON journey_edits((document->>'parent')) WHERE document->>'parent' IS NOT NULL;
