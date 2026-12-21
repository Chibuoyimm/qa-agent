-- An absent setting means off. A version belongs to one uninterrupted
-- opt-in for one project and one connection. Never copy keys into the queue.
CREATE TABLE IF NOT EXISTS project_screen_review_settings (
    project_id text PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    version text NOT NULL UNIQUE,
    provider text NOT NULL CHECK (provider IN ('openai', 'anthropic', 'google')),
    model text NOT NULL CHECK (length(model) BETWEEN 1 AND 100),
    credential_mode text NOT NULL,
    chatgpt_profile_id text NOT NULL DEFAULT '',
    CHECK ((credential_mode = 'managed' AND chatgpt_profile_id = '') OR
           (credential_mode = 'chatgpt' AND provider = 'openai' AND chatgpt_profile_id <> ''))
);

-- Snapshots deliberately survive changes to the setting. Older runs are
-- never eligible for a later opt-in, including after turning it off and on.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS screen_review_version text;
ALTER TABLE screen_reviews
    ADD COLUMN IF NOT EXISTS automatic_version text,
    ADD COLUMN IF NOT EXISTS claimed_at timestamptz,
    ADD COLUMN IF NOT EXISTS submitted boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS reason text NOT NULL DEFAULT '';

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'screen_reviews'::regclass
               AND conname = 'screen_reviews_status_check') THEN
        ALTER TABLE screen_reviews DROP CONSTRAINT screen_reviews_status_check,
            ADD CONSTRAINT screen_review_status CHECK (status IN ('pending','completed','failed','skipped'));
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS one_automatic_screen_review
    ON screen_reviews(run_id) WHERE automatic_version IS NOT NULL;
CREATE INDEX IF NOT EXISTS automatic_screen_review_queue
    ON screen_reviews(created_at, run_id)
    WHERE automatic_version IS NOT NULL AND status = 'pending' AND claimed_at IS NULL;
