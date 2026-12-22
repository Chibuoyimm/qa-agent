-- The worker's one-based capture targets are separate from the approved tests.
-- Persist the same selection for progress, completion and the review queue.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS priority_screen_steps jsonb;
