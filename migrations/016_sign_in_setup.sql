-- Sign-in is reusable browser setup, separate from checks in a release.
ALTER TABLE scenarios ADD COLUMN IF NOT EXISTS access_only boolean NOT NULL DEFAULT false;
