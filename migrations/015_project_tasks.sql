-- Whole-app and result-only requests can span several journeys.
ALTER TABLE testing_tasks ALTER COLUMN journey_id DROP NOT NULL;
CREATE INDEX IF NOT EXISTS approvals_by_check ON task_approvals USING gin(scenario_ids);
CREATE INDEX IF NOT EXISTS whole_app_by_task ON chat_turns(project_id,task_id,sequence DESC)
 WHERE status='completed' AND proposal->'whole_app' IS NOT NULL;
CREATE INDEX IF NOT EXISTS chat_task_sequence ON chat_turns(project_id,task_id,sequence DESC);
