-- Previous grants covered one request with at most twelve images.
ALTER TABLE project_screen_review_settings
    ADD COLUMN IF NOT EXISTS all_screens boolean NOT NULL DEFAULT false;

-- Keep the single automatic reservation per run. An explicit request for a
-- historical run uses the current grant and gets its own idempotent history entry.
ALTER TABLE screen_reviews
    ADD COLUMN IF NOT EXISTS requested_version text CHECK (requested_version IS NULL OR automatic_version IS NULL),
    ADD COLUMN IF NOT EXISTS submitted_count integer NOT NULL DEFAULT 0 CHECK (submitted_count BETWEEN 0 AND 12),
    ADD COLUMN IF NOT EXISTS batch_sizes integer[] NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS requested_screen_review_queue
    ON screen_reviews(created_at, run_id)
    WHERE requested_version IS NOT NULL AND status = 'pending' AND claimed_at IS NULL;
