package qa

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/Chibuoyimm/qa-agent/internal/repository"
	"github.com/jackc/pgx/v5"
)

type ProjectSource struct {
	CheckedCommit  string     `json:"checked_commit,omitempty"`
	CheckedAt      *time.Time `json:"checked_at,omitempty"`
	SurveyCommit   string     `json:"survey_commit,omitempty"`
	SurveyedAt     *time.Time `json:"surveyed_at,omitempty"`
	SurveyStatus   string     `json:"survey_status,omitempty"`
	ID             string     `json:"id"`
	Repository     string     `json:"repository"`
	Provider       string     `json:"provider"`
	Role           string     `json:"role"`
	Ref            string     `json:"ref"`
	SnapshotID     string     `json:"-"`
	HasSavedAccess bool       `json:"has_saved_access"`
	Credential     []byte     `json:"-"`
}

// Explicit connections retain their chosen ref when CI imports a different revision.
// Projects created before connections existed use the newest import for each repository.
func (s *Store) ProjectSources(ctx context.Context, projectID string) ([]ProjectSource, error) {
	rows, err := s.db.Query(ctx, `WITH latest AS (
	    SELECT DISTINCT ON (provider, lower(repository)) id,provider,repository,role,ref
	    FROM repository_snapshots WHERE project_id=$1
	    ORDER BY provider,lower(repository),created_at DESC,id DESC
 ), roots AS (
 SELECT c.id,c.provider,c.repository,c.role,c.ref,COALESCE((
	    SELECT id FROM repository_snapshots WHERE project_id=$1 AND provider=c.provider
	    AND lower(repository)=lower(c.repository) AND ref=c.ref ORDER BY created_at DESC,id DESC LIMIT 1
	),'') AS snapshot_id, c.credential,COALESCE(c.checked_commit,''),c.checked_at FROM project_repository_sources c WHERE c.project_id=$1 AND c.included
	UNION ALL
	SELECT s.id,s.provider,s.repository,s.role,s.ref,s.id,NULL,'',NULL FROM latest s
	WHERE NOT EXISTS(SELECT 1 FROM project_repository_sources c WHERE c.project_id=$1 AND c.provider=s.provider AND lower(c.repository)=lower(s.repository))
	 )
 SELECT roots.*,COALESCE(r.survey->>'commit_sha',''),r.surveyed_at,COALESCE(r.survey->>'status','')
 FROM roots LEFT JOIN LATERAL (
 (SELECT s.survey,s.surveyed_at FROM repository_surveys s JOIN testing_tasks t ON t.id=s.task_id
 WHERE t.project_id=$1 AND s.source_id=roots.id AND s.survey->>'ref'=roots.ref AND s.surveyed_at IS NOT NULL
 AND s.survey->>'status'<>'scanning' ORDER BY s.surveyed_at DESC LIMIT 1)
 UNION ALL
 SELECT src,d.completed_at FROM project_journey_discovery d
 CROSS JOIN LATERAL jsonb_array_elements(d.proposal #> '{whole_app,sources}') src
 WHERE d.project_id=$1 AND d.completed_at IS NOT NULL AND src->>'source_id'=roots.id
 AND src->>'ref'=roots.ref AND src->>'role'=roots.role
 ORDER BY surveyed_at DESC LIMIT 1
 ) r ON true ORDER BY 2,3`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []ProjectSource{}
	for rows.Next() {
		var v ProjectSource
		if err := rows.Scan(&v.ID, &v.Provider, &v.Repository, &v.Role, &v.Ref, &v.SnapshotID, &v.Credential, &v.CheckedCommit, &v.CheckedAt, &v.SurveyCommit, &v.SurveyedAt, &v.SurveyStatus); err != nil {
			return nil, err
		}
		v.HasSavedAccess = len(v.Credential) > 0
		result = append(result, v)
	}
	return result, rows.Err()
}

func (s *Store) ConnectSource(ctx context.Context, projectID string, source ProjectSource) (ProjectSource, error) {
	id, err := newID()
	if err != nil {
		return source, err
	}
	err = s.db.QueryRow(ctx, `INSERT INTO project_repository_sources(id,project_id,provider,repository,role,ref,credential,checked_commit,checked_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp())
	    ON CONFLICT(project_id,provider,lower(repository)) DO UPDATE SET role=excluded.role,ref=excluded.ref,credential=COALESCE(excluded.credential,project_repository_sources.credential),included=true,checked_commit=excluded.checked_commit,checked_at=excluded.checked_at
	    RETURNING id,credential IS NOT NULL,checked_at`, id, projectID, source.Provider, source.Repository, source.Role, source.Ref, source.Credential, source.CheckedCommit).Scan(&source.ID, &source.HasSavedAccess, &source.CheckedAt)
	return source, err
}

// Retain an explicit opt-out even when historical imports still exist.
func (s *Store) DisconnectSource(ctx context.Context, project, source string) error {
	roots, err := s.ProjectSources(ctx, project)
	if err != nil {
		return err
	}
	for _, root := range roots {
		if root.ID != source {
			continue
		}
		_, err = s.db.Exec(ctx, `INSERT INTO project_repository_sources(id,project_id,provider,repository,ref,role,included)
    VALUES($1,$2,$3,$4,$5,$6,false) ON CONFLICT(project_id,provider,lower(repository))
    DO UPDATE SET included=false,credential=NULL`, root.ID, project, root.Provider, root.Repository, root.Ref, root.Role)
		return err
	}
	return ErrNotFound
}

func (s *Store) ForgetRepositoryCredential(ctx context.Context, project, source string) error {
	result, err := s.db.Exec(ctx, `UPDATE project_repository_sources SET credential=NULL WHERE project_id=$1 AND id=$2`, project, source)
	if err != nil {
		return err
	}
	if result.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}
func (s *Store) TaskSurvey(ctx context.Context, project, task, batch, source string) (SurveyWork, error) {
	var survey SurveyWork
	err := s.db.QueryRow(ctx, `SELECT r.survey FROM repository_surveys r JOIN testing_tasks t ON t.id=r.task_id WHERE t.project_id=$1 AND t.id=$2 AND r.batch_id=$3 AND r.source_id=$4`, project, task, batch, source).Scan(&survey)
	if errors.Is(err, pgx.ErrNoRows) {
		return survey, ErrNotFound
	}
	return survey, err
}

type InferredJourney struct {
	Name             string   `json:"name"`
	Evidence         string   `json:"evidence"`
	Paths            []string `json:"paths"`
	Headings         []string `json:"headings,omitempty"`
	Alerts           []string `json:"alerts,omitempty"`
	FromEarlierDraft bool     `json:"from_earlier_draft,omitempty"`
}

type SourceSurvey struct {
	SourceID          string            `json:"source_id"`
	Repository        string            `json:"repository"`
	Provider          string            `json:"provider"`
	Ref               string            `json:"ref"`
	CommitSHA         string            `json:"commit_sha"`
	Role              string            `json:"role"`
	Status            string            `json:"status"`
	Note              string            `json:"note,omitempty"`
	Batches           int               `json:"batches,omitempty"`
	BatchesRead       int               `json:"batches_read,omitempty"`
	InventoryExcluded int               `json:"inventory_excluded,omitempty"`
	ExcludedContent   int               `json:"excluded_content,omitempty"`
	Candidates        int               `json:"eligible_files,omitempty"`
	Paths             []string          `json:"paths"`
	Journeys          []InferredJourney `json:"journeys"`
	Gaps              []string          `json:"gaps"`
}

// Only the source summary is returned to clients. The queued immutable file
// identities stay with the task so interrupted scans can resume.
type SurveyWork struct {
	SourceSurvey
	Pending     [][]repository.SurveyFile `json:"pending_files,omitempty"`
	PublicIndex *repository.PublicIndex   `json:"public_index,omitempty"`
}

// SetupJourney describes an evidenced flow which does not yet have executable steps.
type SetupJourney struct {
	Name            string   `json:"name"`
	ExpectedOutcome string   `json:"expected_outcome"`
	MissingSetup    []string `json:"missing_setup"`
	SourceRefs      []string `json:"source_refs"`
}

type WholeAppPlan struct {
	Preparation     *PreparationReport `json:"preparation,omitempty"`
	ScanOrigin      *JourneyScanOrigin `json:"scan_origin,omitempty"`
	Individual      bool               `json:"individual,omitempty"`
	SharedQuestions []string           `json:"shared_questions,omitempty"`
	// Reused checks precede newly generated checks in both scenarios and coverage.
	ReusedChecks int `json:"reused_checks,omitempty"`
	// Kept drafts follow the newly generated checks. They have never been approved.
	KeptChecks     int            `json:"kept_checks,omitempty"`
	AdjustedAlerts []int          `json:"adjusted_alerts,omitempty"`
	Adapted        []AdaptedCheck `json:"adapted,omitempty"`
	NeedsSetup     []SetupJourney `json:"needs_setup"`
	Sources        []SourceSurvey `json:"sources"`
	// Each row corresponds to one scenario and contains the source journey IDs it covers.
	Coverage [][]string `json:"coverage"`
}

// AdaptedCheck identifies the approved setup copied into a new, independent check.
type AdaptedCheck struct {
	Index            int    `json:"index"`
	FromCheck        string `json:"from_check"`
	SetupSteps       int    `json:"setup_steps"`
	FromEarlierDraft bool   `json:"from_earlier_draft,omitempty"`
}

// HasLocalSteps identifies inputs restored locally that must stay out of
// provider requests, including any later discussion of this draft.
func (p *WholeAppPlan) HasLocalSteps(index, count int) bool {
	return index < p.ReusedChecks || index >= count-p.KeptChecks ||
		slices.ContainsFunc(p.Adapted, func(item AdaptedCheck) bool { return item.Index == index })
}

func JourneyRef(source, journey int) string { return fmt.Sprintf("R%d.J%d", source+1, journey+1) }

// EarlierWholeAppDrafts returns recent unreviewed plans for a repeat request.
// Stop at the last review: checks the user left out must not silently return.
func (s *Store) EarlierWholeAppDrafts(ctx context.Context, project, prompt string) ([]Proposal, error) {
	rows, err := s.db.Query(ctx, `SELECT c.proposal->'scenarios', c.proposal->'whole_app'
		FROM chat_turns c JOIN testing_tasks t ON t.id=c.task_id AND t.project_id=c.project_id
		WHERE c.project_id=$1 AND c.status='completed' AND c.proposal->'whole_app' IS NOT NULL
			AND t.journey_id IS NULL AND lower(trim(c.prompt))=lower(trim($2)) AND c.prompt=t.request
			AND NOT EXISTS (SELECT FROM chat_turns later WHERE later.task_id=c.task_id
				AND later.sequence>c.sequence AND later.status='completed' AND later.proposal IS NOT NULL)
			AND NOT EXISTS (SELECT FROM task_approvals a JOIN testing_tasks reviewed ON reviewed.id=a.task_id
				WHERE reviewed.project_id=$1 AND lower(trim(reviewed.request))=lower(trim($2))
				AND a.created_at>=c.created_at)
		ORDER BY c.sequence DESC LIMIT 4`, project, prompt)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var plans []Proposal
	for rows.Next() {
		var p Proposal
		if err := rows.Scan(&p.Scenarios, &p.WholeApp); err != nil {
			return nil, err
		}
		plans = append(plans, p)
	}
	return plans, rows.Err()
}

func (s *Store) TaskSurveys(ctx context.Context, projectID, taskID, batch string) (map[string]SourceSurvey, error) {
	rows, err := s.db.Query(ctx, `SELECT r.survey FROM repository_surveys r JOIN testing_tasks t ON t.id=r.task_id
        WHERE t.project_id=$1 AND t.id=$2 AND r.batch_id=$3`, projectID, taskID, batch)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := map[string]SourceSurvey{}
	for rows.Next() {
		var v SourceSurvey
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		result[v.SourceID] = v
	}
	return result, rows.Err()
}

func (s *Store) SaveTaskSurvey(ctx context.Context, projectID, taskID, batch string, survey SurveyWork, previous int) (SourceSurvey, error) {
	raw, err := json.Marshal(survey)
	if err != nil {
		return SourceSurvey{}, err
	}
	err = s.db.QueryRow(ctx, `INSERT INTO repository_surveys(task_id,batch_id,source_id,survey,surveyed_at)
        SELECT t.id,$3,$4,$5,clock_timestamp() FROM testing_tasks t
        WHERE t.project_id=$1 AND t.id=$2
        ON CONFLICT(task_id,batch_id,source_id) DO UPDATE SET survey=EXCLUDED.survey,surveyed_at=EXCLUDED.surveyed_at
        WHERE repository_surveys.survey->>'status'='scanning' AND COALESCE((repository_surveys.survey->>'batches_read')::int,0)=$6 RETURNING survey`,
		projectID, taskID, batch, survey.SourceID, raw, previous).Scan(&survey)
	if errors.Is(err, pgx.ErrNoRows) {
		current, err := s.TaskSurvey(ctx, projectID, taskID, batch, survey.SourceID)
		return current.SourceSurvey, err
	}
	return survey.SourceSurvey, err
}

// Imported snapshots can become explicit connections. A concurrent disconnect,
// ref change or credential revocation must never be overwritten by a late read.
func (s *Store) UpdateSourceRevision(ctx context.Context, project string, source ProjectSource, ref, revision string) error {
	res, err := s.db.Exec(ctx, `INSERT INTO project_repository_sources AS c(id,project_id,provider,repository,role,ref,checked_commit,checked_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp())
 ON CONFLICT(project_id,provider,lower(repository)) DO UPDATE
 SET ref=excluded.ref,checked_commit=excluded.checked_commit,checked_at=excluded.checked_at
 WHERE c.included AND c.id=$1 AND c.ref=$8 AND c.credential IS NOT DISTINCT FROM $9`, source.ID, project, source.Provider, source.Repository, source.Role, ref, revision, source.Ref, source.Credential)
	if err != nil {
		return err
	}
	if res.RowsAffected() != 1 {
		return ErrConflict
	}
	return nil
}
