package qa

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Journey discovery is a separate opt-in from screenshot reviews. These are
// references to existing connections, never keys supplied with a request.
type JourneyDiscoverySettings struct {
	PrepareSetup     bool   `json:"prepare_setup,omitempty"`
	Provider         string `json:"provider"`
	Model            string `json:"model"`
	CredentialMode   string `json:"credential_mode"`
	ChatGPTProfileID string `json:"chatgpt_profile_id,omitempty"`
}

type JourneyDiscovery struct {
	Setup       *PreparationProgress      `json:"setup,omitempty"`
	Settings    *JourneyDiscoverySettings `json:"settings,omitempty"`
	Version     string                    `json:"version,omitempty"`
	Status      string                    `json:"status"`
	Progress    string                    `json:"progress,omitempty"`
	CompletedAt *time.Time                `json:"completed_at,omitempty"`
	TaskID      string                    `json:"task_id,omitempty"`
	TurnID      string                    `json:"turn_id,omitempty"`
	Proposal    *Proposal                 `json:"proposal,omitempty"`
	Changes     map[string]string         `json:"changes,omitempty"`
	ReadyCount  int                       `json:"ready_count,omitempty"`
	SetupCount  int                       `json:"setup_count,omitempty"`
	Sources     []ScanProgress            `json:"sources,omitempty"`
}

// Return compact progress without sending the pending file lists or partial
// model findings to every open Settings and Coverage tab.
type ScanProgress struct {
	Repository  string `json:"repository"`
	Role        string `json:"role"`
	Status      string `json:"status"`
	Files       int    `json:"files"`
	Batches     int    `json:"batches"`
	BatchesRead int    `json:"batches_read"`
}

func (s *Store) JourneyDiscovery(ctx context.Context, project string, summary bool) (JourneyDiscovery, error) {
	var result JourneyDiscovery
	err := s.db.QueryRow(ctx, `SELECT d.settings,COALESCE(d.version,''),COALESCE(d.status,'off'),COALESCE(d.progress,''),
    CASE WHEN d.status='ready' THEN d.completed_at END,COALESCE(d.task_id,''),COALESCE(d.turn_id,''),
    CASE WHEN d.status='ready' AND NOT $2 THEN d.proposal END,
    CASE WHEN d.status='ready' AND NOT $2 THEN d.changes END,
    CASE WHEN d.status='ready' THEN COALESCE(jsonb_array_length(NULLIF(d.proposal->'scenarios','null'::jsonb)),0) ELSE 0 END,
    CASE WHEN d.status='ready' THEN COALESCE(jsonb_array_length(NULLIF(d.proposal #> '{whole_app,needs_setup}','null'::jsonb)),0) ELSE 0 END,
    CASE WHEN d.status IN ('scanning','failed') THEN (
        SELECT jsonb_agg(jsonb_build_object('repository',src->'repository','role',src->'role','status',src->'status',
          'batches',src->'batches','batches_read',src->'batches_read','files',jsonb_array_length(NULLIF(src->'paths','null'::jsonb))) ORDER BY ord)
        FROM jsonb_array_elements(d.work) WITH ORDINALITY AS progress(src,ord)
    ) END,
    CASE WHEN j.project_id IS NOT NULL THEN jsonb_build_object(
        'status',j.status,'total',j.total,'finished',jsonb_array_length(j.results),
        'current',j.current_name,'problem',j.problem,'activity',j.activity,
        'resume_at',CASE WHEN j.status='queued' AND j.available_at>now() THEN j.available_at END,
        'activity_seconds',CASE WHEN j.status='working' AND j.activity<>'' THEN
            GREATEST(0,floor(extract(epoch FROM now()-j.activity_started_at))::int) END,
        'ready',jsonb_array_length(jsonb_path_query_array(j.results,'$[*] ? (@.status == "ready")')),
        'partial',jsonb_array_length(jsonb_path_query_array(j.results,'$[*] ? (@.status == "partial")')),
        'reviewed',(SELECT jsonb_agg(jsonb_build_object('item',COALESCE(j.selected_items[ord::int],'setup:'||(ord-1)),
             'status',result->'status','summary',result->'summary') ORDER BY ord DESC)
           FROM jsonb_array_elements(j.results) WITH ORDINALITY AS done(result,ord))
    ) END
 FROM projects p LEFT JOIN project_journey_discovery d ON d.project_id=p.id
 LEFT JOIN journey_preparations j ON j.project_id=p.id AND j.version=d.version WHERE p.id=$1`, project, summary).
		Scan(&result.Settings, &result.Version, &result.Status, &result.Progress, &result.CompletedAt,
			&result.TaskID, &result.TurnID, &result.Proposal, &result.Changes, &result.ReadyCount, &result.SetupCount, &result.Sources, &result.Setup)
	if errors.Is(err, pgx.ErrNoRows) {
		return result, ErrNotFound
	}
	return result, err
}

func (s *Store) SetJourneyDiscovery(ctx context.Context, project string, settings *JourneyDiscoverySettings) error {
	if settings != nil {
		managed := settings.CredentialMode == "managed" && settings.ChatGPTProfileID == "" && slices.Contains([]string{"openai", "anthropic", "google"}, settings.Provider)
		chat := settings.CredentialMode == "chatgpt" && settings.Provider == "openai" && settings.ChatGPTProfileID != ""
		goPlan := settings.CredentialMode == "opencode" && settings.Provider == "opencode-go" && settings.ChatGPTProfileID == ""
		if (!managed && !chat && !goPlan) || strings.TrimSpace(settings.Model) == "" || len(settings.Model) > 100 {
			return fmt.Errorf("%w: choose a reusable planning connection and model", ErrInvalid)
		}
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var id string
	err = tx.QueryRow(ctx, "SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE", project).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if settings == nil {
		_, err = tx.Exec(ctx, "DELETE FROM project_journey_discovery WHERE project_id=$1", project)
	} else {
		// A preference for future scans does not change the evidence or
		// authorize re-scanning the current repositories.
		tag, updateErr := tx.Exec(ctx, `UPDATE project_journey_discovery SET settings=$2,updated_at=now()
 WHERE project_id=$1 AND settings - 'prepare_setup'::text = $2::jsonb - 'prepare_setup'::text`, project, settings)
		if updateErr != nil {
			return updateErr
		}
		if tag.RowsAffected() == 1 {
			return tx.Commit(ctx)
		}
		// A replay of the same opt-in must not start another billable scan.
		_, err = tx.Exec(ctx, `INSERT INTO project_journey_discovery AS d(project_id,settings) VALUES($1,$2)
   ON CONFLICT(project_id) DO UPDATE SET settings=excluded.settings,version=excluded.version,status='queued',
    available_at=now(),updated_at=now(),lease=NULL,attempts=0,progress='',work='[]',
    proposal=NULL,completed_at=NULL,changes=NULL,task_id=NULL,turn_id=NULL
   WHERE d.settings <> excluded.settings`, project, settings)
	}
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *Store) RescanJourneys(ctx context.Context, project, version string) error {
	// Resume a failed scan at its last complete batch. After success, resolve
	// every revision again and reuse evidence only for unchanged commits.
	tag, err := s.db.Exec(ctx, `UPDATE project_journey_discovery SET version=gen_random_uuid()::text,
  status='queued',available_at=now(),updated_at=now(),attempts=0,progress='',lease=NULL,
  work=CASE WHEN status='failed' THEN work ELSE '[]'::jsonb END,task_id=NULL,turn_id=NULL
  WHERE project_id=$1 AND version=$2 AND status IN ('ready','failed','waiting')`, project, version)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConflict
	}
	return nil
}

type JourneyScan struct {
	ProjectID string
	Settings  JourneyDiscoverySettings
	Version   string
	Lease     string
	Work      []SurveyWork
	Previous  *Proposal
}

// Each owner gets a fresh lease. Restart at the last checkpoint after a
// crash, but stop if even the recovery attempt ran out of time.
func (s *Store) ClaimJourneyScan(ctx context.Context) (JourneyScan, bool, error) {
	var job JourneyScan
	_, err := s.db.Exec(ctx, `UPDATE project_journey_discovery SET status='failed',lease=NULL,
 progress='Discovery was interrupted. Try again to resume it.',updated_at=now()
 WHERE status='scanning' AND available_at<=now() AND attempts>=2`)
	if err != nil {
		return job, false, err
	}
	err = s.db.QueryRow(ctx, `UPDATE project_journey_discovery SET status='scanning',lease=gen_random_uuid()::text,
  attempts=attempts+1,available_at=now()+interval '8 minutes',updated_at=now(),progress='Checking connected repositories…'
  WHERE project_id=(SELECT project_id FROM project_journey_discovery
   WHERE status IN ('queued','scanning') AND available_at<=now() AND attempts<2
   ORDER BY available_at,project_id LIMIT 1 FOR UPDATE SKIP LOCKED)
  RETURNING project_id,settings,version,lease,work,proposal`).
		Scan(&job.ProjectID, &job.Settings, &job.Version, &job.Lease, &job.Work, &job.Previous)
	if errors.Is(err, pgx.ErrNoRows) {
		return job, false, nil
	}
	return job, err == nil, err
}

// Recheck permission after waiting for a model slot, immediately before each
// submission. A replacement version cannot use the outgoing scan's lease.
func (s *Store) AuthorizeJourneyScan(ctx context.Context, job JourneyScan) error {
	tag, err := s.db.Exec(ctx, `UPDATE project_journey_discovery SET available_at=now()+interval '8 minutes'
 WHERE project_id=$1 AND version=$2 AND lease=$3 AND status='scanning' AND available_at>now()`, job.ProjectID, job.Version, job.Lease)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConflict
	}
	return nil
}

func (s *Store) SaveJourneyScanProgress(ctx context.Context, job JourneyScan, progress string) error {
	tag, err := s.db.Exec(ctx, `UPDATE project_journey_discovery SET progress=$4,work=$5,updated_at=now(),available_at=now()+interval '8 minutes'
 WHERE project_id=$1 AND version=$2 AND lease=$3 AND status='scanning' AND available_at>now()`,
		job.ProjectID, job.Version, job.Lease, progress, job.Work)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConflict
	}
	return nil
}

// A planned server restart should resume at the last checkpoint without
// counting against the abandoned lease limit or reviving a revoked version.
func (s *Store) ReleaseJourneyScan(ctx context.Context, job JourneyScan) error {
	_, err := s.db.Exec(ctx, `UPDATE project_journey_discovery SET status='queued',lease=NULL,
 attempts=attempts-1,available_at=now(),updated_at=now(),progress='Waiting to resume discovery…'
 WHERE project_id=$1 AND version=$2 AND lease=$3 AND status='scanning'`, job.ProjectID, job.Version, job.Lease)
	return err
}

func (s *Store) FinishJourneyScan(ctx context.Context, job JourneyScan, proposal *Proposal, reason string) error {
	status := "waiting"
	var changes map[string]string
	if reason != "" {
		status = "failed"
	} else if proposal != nil {
		if proposal.WholeApp == nil {
			return ErrInvalid
		}
		status = "ready"
		changes = journeyChanges(job.Previous, proposal)
	}
	// Keep a previous successful result only for change comparison. An
	// obsolete proposal is never returned by JourneyDiscovery or opened.
	tag, err := s.db.Exec(ctx, `UPDATE project_journey_discovery SET status=$4,progress=$5,lease=NULL,updated_at=now(),
   proposal=CASE WHEN $4='failed' THEN proposal ELSE $6 END,changes=$7,
   public_indexes=CASE WHEN $4='ready' THEN COALESCE((
     SELECT jsonb_object_agg(src->>'source_id',src->'public_index')
     FROM jsonb_array_elements(work) src WHERE src ? 'public_index' AND src->>'status'='live'
   ),'{}'::jsonb) ELSE '{}'::jsonb END,
   work=CASE WHEN $4='failed' THEN work ELSE '[]'::jsonb END,
   completed_at=CASE WHEN $4='ready' THEN now() END
 WHERE project_id=$1 AND version=$2 AND lease=$3 AND status='scanning' AND available_at>now()`,
		job.ProjectID, job.Version, job.Lease, status, reason, proposal, changes)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConflict
	}
	return nil
}

func journeyChanges(previous, current *Proposal) map[string]string {
	if previous == nil {
		return nil
	}
	before := map[string]JourneyPlan{}
	for _, item := range planCandidates(ChatTurn{Proposal: previous}) {
		before[strings.ToLower(strings.TrimSpace(item.Name))] = item.plan
	}
	changes := map[string]string{}
	for _, item := range planCandidates(ChatTurn{Proposal: current}) {
		old, exists := before[strings.ToLower(strings.TrimSpace(item.Name))]
		switch {
		case !exists:
			changes[item.Item] = "new"
		case !old.sameJourney(item.plan):
			changes[item.Item] = "changed"
		}
	}
	return changes
}
