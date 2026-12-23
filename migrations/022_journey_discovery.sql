-- A project has at most one pending scan. No row means no permission to
-- share source in the background. Checkpoints contain file identities and
-- inferred evidence, never the repository credentials or raw source files.
CREATE TABLE IF NOT EXISTS project_journey_discovery (
    project_id text PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    settings jsonb NOT NULL,
    version text NOT NULL DEFAULT gen_random_uuid()::text,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('waiting','queued','scanning','ready','failed')),
    available_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    lease text,
    attempts int NOT NULL DEFAULT 0,
    progress text NOT NULL DEFAULT '',
    work jsonb NOT NULL DEFAULT '[]',
    proposal jsonb,
    changes jsonb,
    completed_at timestamptz,
    task_id text REFERENCES testing_tasks(id),
    turn_id text REFERENCES chat_turns(id)
);
CREATE INDEX IF NOT EXISTS journey_discovery_pending ON project_journey_discovery(available_at)
    WHERE status IN ('queued','scanning');

-- Commit the notification with the repository change, including imports
-- from CI. A new version revokes a running scan before its next model call.
CREATE OR REPLACE FUNCTION queue_journey_discovery() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'repository_snapshots' THEN
        -- An explicit connection wins over unrelated branches and imports
        -- of a repository the user has disconnected.
        IF EXISTS (SELECT FROM project_repository_sources c WHERE c.project_id=NEW.project_id
            AND c.provider=NEW.provider AND lower(c.repository)=lower(NEW.repository)
            AND (NOT c.included OR c.ref<>NEW.ref)) THEN
            RETURN NEW;
        END IF;
        IF (SELECT (s.ref,s.role,s.commit_sha,s.content_sha256) =
                    (NEW.ref,NEW.role,NEW.commit_sha,NEW.content_sha256)
            FROM repository_snapshots s WHERE s.project_id=NEW.project_id AND s.id<>NEW.id
            AND s.provider=NEW.provider AND lower(s.repository)=lower(NEW.repository)
            ORDER BY s.created_at DESC,s.id DESC LIMIT 1) THEN
            RETURN NEW;
        END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        IF (OLD.included,OLD.role,OLD.ref,OLD.checked_commit,OLD.credential)
            IS NOT DISTINCT FROM (NEW.included,NEW.role,NEW.ref,NEW.checked_commit,NEW.credential) THEN
            RETURN NEW;
        END IF;
    END IF;
    UPDATE project_journey_discovery SET version=gen_random_uuid()::text,
        status='queued',available_at=clock_timestamp()+interval '4 seconds',updated_at=clock_timestamp(),
        lease=NULL,attempts=0,progress='',work='[]',task_id=NULL,turn_id=NULL
    WHERE project_id=NEW.project_id;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER journey_discovery_on_source
    AFTER INSERT OR UPDATE ON project_repository_sources
    FOR EACH ROW EXECUTE FUNCTION queue_journey_discovery();
CREATE OR REPLACE TRIGGER journey_discovery_on_import
    AFTER INSERT ON repository_snapshots
    FOR EACH ROW EXECUTE FUNCTION queue_journey_discovery();
