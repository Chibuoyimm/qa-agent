-- Advisory reviews never update the run snapshot, status or release gate.
CREATE TABLE IF NOT EXISTS screen_reviews (
    run_id text NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    id text NOT NULL,
    fingerprint text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    screen_ids text[] NOT NULL,
    screen_labels text[] NOT NULL DEFAULT '{}',
    status text NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
    findings jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(run_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS screen_review_pending ON screen_reviews(run_id) WHERE status = 'pending';
