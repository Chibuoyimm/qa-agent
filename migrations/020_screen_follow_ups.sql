-- Existing grants cover images and earlier batches within one review.
-- Sending descriptions from a different review requires explicit consent.
ALTER TABLE project_screen_review_settings
    ADD COLUMN IF NOT EXISTS compare_findings boolean NOT NULL DEFAULT false;

ALTER TABLE screen_reviews
    ADD COLUMN IF NOT EXISTS compare_findings boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS follow_ups jsonb NOT NULL DEFAULT '[]'::jsonb;
