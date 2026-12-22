package qa

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// Only reusable connections can be selected. API keys and access tokens
// remain with their existing credential owners.
type ScreenReviewSettings struct {
	Enabled          bool   `json:"enabled"`
	AllScreens       bool   `json:"all_screens,omitempty"`
	CompareFindings  bool   `json:"compare_findings,omitempty"`
	Provider         string `json:"provider,omitempty"`
	Model            string `json:"model,omitempty"`
	CredentialMode   string `json:"credential_mode,omitempty"`
	ChatGPTProfileID string `json:"chatgpt_profile_id,omitempty"`
}

func (s *Store) ScreenReviewSettings(ctx context.Context, project string) (ScreenReviewSettings, error) {
	var settings ScreenReviewSettings
	err := s.db.QueryRow(ctx, `SELECT s.version IS NOT NULL, COALESCE(s.all_screens,false), COALESCE(s.compare_findings,false), COALESCE(s.provider,''), COALESCE(s.model,''),
		COALESCE(s.credential_mode,''), COALESCE(s.chatgpt_profile_id,'')
		FROM projects p LEFT JOIN project_screen_review_settings s ON s.project_id=p.id
		WHERE p.id=$1`, project).Scan(&settings.Enabled, &settings.AllScreens, &settings.CompareFindings, &settings.Provider, &settings.Model, &settings.CredentialMode, &settings.ChatGPTProfileID)
	if errors.Is(err, pgx.ErrNoRows) {
		return ScreenReviewSettings{}, ErrNotFound
	}
	return settings, err
}

func (s *Store) SetScreenReviewSettings(ctx context.Context, project string, in ScreenReviewSettings) error {
	if in.Enabled {
		managed := in.CredentialMode == "managed" && in.ChatGPTProfileID == ""
		plan := in.CredentialMode == "chatgpt" && in.Provider == "openai" && in.ChatGPTProfileID != ""
		if (!managed && !plan) || (in.Provider != "openai" && in.Provider != "anthropic" && in.Provider != "google") ||
			in.Model == "" || len(in.Model) > 100 {
			return fmt.Errorf("%w: choose a connected ChatGPT account or a workspace model", ErrInvalid)
		}
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	// Serialize edits even on a project with no previous opt-in.
	var id string
	err = tx.QueryRow(ctx, "SELECT id FROM projects WHERE id=$1 FOR UPDATE", project).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	var previous ScreenReviewSettings
	var version string
	err = tx.QueryRow(ctx, `SELECT version, all_screens, compare_findings, provider, model, credential_mode, chatgpt_profile_id
		FROM project_screen_review_settings WHERE project_id=$1 FOR UPDATE`, project).
		Scan(&version, &previous.AllScreens, &previous.CompareFindings, &previous.Provider, &previous.Model, &previous.CredentialMode, &previous.ChatGPTProfileID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	previous.Enabled = err == nil
	if previous == in {
		return nil
	}
	if previous.Enabled {
		if _, err := tx.Exec(ctx, "DELETE FROM project_screen_review_settings WHERE project_id=$1", project); err != nil {
			return err
		}
		// A call that has already been submitted may finish. Unsent work
		// must not follow a switch to another provider or a new opt-in.
		if _, err := tx.Exec(ctx, `UPDATE screen_reviews SET status=CASE WHEN submitted THEN 'pending' ELSE 'skipped' END,
			reason='Automatic reviews were turned off or changed. Unsent screens will stay local.'
			WHERE COALESCE(automatic_version,requested_version)=$1 AND status='pending'`, version); err != nil {
			return err
		}
	}
	if in.Enabled {
		next, err := newID()
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO project_screen_review_settings(project_id,version,provider,model,credential_mode,chatgpt_profile_id,all_screens,compare_findings)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, project, next, in.Provider, in.Model, in.CredentialMode, in.ChatGPTProfileID, in.AllScreens, in.CompareFindings)
		if err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// Put exact recheck evidence in the first batch, including for projects
// limited to a single batch. Then sample outcomes, starting with failures.
func automaticScreenIDs(run Run) []string {
	byID := make(map[string]ScenarioResult, len(run.Results))
	depth := 0
	for _, result := range run.Results {
		byID[result.ScenarioID] = result
		depth = max(depth, len(result.ReviewScreens))
	}
	ids := make([]string, 0, MaxReviewImages)
	seen := make(map[string]bool)
	add := func(digest string) {
		if !seen[digest] {
			ids = append(ids, digest)
			seen[digest] = true
		}
	}
	for _, sc := range run.Scenarios {
		for _, step := range run.PriorityScreenSteps[sc.ID] {
			for _, capture := range byID[sc.ID].ReviewScreens {
				if capture.Step == step {
					add(capture.SHA256)
				}
			}
		}
	}
	for offset := 1; offset <= depth; offset++ {
		for _, failed := range []bool{true, false} {
			for _, scenario := range run.Scenarios {
				result := byID[scenario.ID]
				if (result.Status == "failed") != failed || len(result.ReviewScreens) < offset {
					continue
				}
				add(result.ReviewScreens[len(result.ReviewScreens)-offset].SHA256)
			}
		}
	}
	return ids
}

// The worker commits only its own results and the reservation. No model
// request or artifact read runs inside the completion transaction.
func queueScreenReview(ctx context.Context, tx pgx.Tx, run *Run) error {
	var version, provider, model string
	var allScreens, compare bool
	err := tx.QueryRow(ctx, `SELECT s.version,s.provider,s.model,s.all_screens,s.compare_findings
		FROM project_screen_review_settings s JOIN runs r
		ON s.project_id=r.project_id AND s.version=r.screen_review_version
		WHERE r.id=$1 FOR SHARE OF s`, run.ID).Scan(&version, &provider, &model, &allScreens, &compare)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	id, err := newID()
	if err != nil {
		return err
	}
	ids := automaticScreenIDs(*run)
	if !allScreens && len(ids) > MaxReviewImages {
		ids = ids[:MaxReviewImages]
	}
	status, reason := "pending", ""
	if len(ids) == 0 {
		status, reason = "skipped", "This run captured no masked screens. No images were sent."
	}
	review, _, err := scanScreenReview(tx.QueryRow(ctx, `INSERT INTO screen_reviews
		(run_id,id,provider,model,screen_ids,fingerprint,status,reason,automatic_version,compare_findings)
		VALUES ($1,$2,$3,$4,$5,'automatic',$6,$7,$8,$9) RETURNING `+screenReviewColumns,
		run.ID, id, provider, model, ids, status, reason, version, compare))
	if err != nil {
		return err
	}
	run.ScreenReviews = []ScreenReview{review}
	return nil
}

type AutomaticScreenReview struct {
	RunID         string
	ID            string
	Offset        int
	ScreenIDs     []string
	PriorFindings []ScreenFinding
	Settings      ScreenReviewSettings
}

// Multiple servers can consume the queue. A claimed request is never
// replayed after a crash because a provider may already have billed it.
func (s *Store) ClaimScreenReview(ctx context.Context) (AutomaticScreenReview, bool, error) {
	var job AutomaticScreenReview
	err := s.db.QueryRow(ctx, `WITH next AS (
		SELECT run_id,id FROM screen_reviews WHERE (automatic_version IS NOT NULL OR requested_version IS NOT NULL)
		AND status='pending' AND claimed_at IS NULL ORDER BY created_at,run_id
		LIMIT 1 FOR UPDATE SKIP LOCKED
	)
	UPDATE screen_reviews r SET claimed_at=clock_timestamp()
	FROM next n,project_screen_review_settings s
	WHERE r.run_id=n.run_id AND r.id=n.id AND COALESCE(r.automatic_version,r.requested_version)=s.version
	RETURNING r.run_id,r.id,cardinality(r.screen_labels),
		r.screen_ids[cardinality(r.screen_labels)+1:cardinality(r.screen_labels)+$1],
		r.findings,r.provider,r.model,s.all_screens,r.compare_findings,s.credential_mode,s.chatgpt_profile_id`, MaxReviewImages).
		Scan(&job.RunID, &job.ID, &job.Offset, &job.ScreenIDs, &job.PriorFindings, &job.Settings.Provider, &job.Settings.Model, &job.Settings.AllScreens, &job.Settings.CompareFindings,
			&job.Settings.CredentialMode, &job.Settings.ChatGPTProfileID)
	if errors.Is(err, pgx.ErrNoRows) {
		return AutomaticScreenReview{}, false, nil
	}
	if err != nil {
		return AutomaticScreenReview{}, false, err
	}
	job.Settings.Enabled = true
	return job, true, nil
}

// Authorize exactly once, after reading the images and checking model access.
// An intervening opt-out cancels preparation without spending any usage.
func (s *Store) SubmitScreenReview(ctx context.Context, job AutomaticScreenReview, count int) error {
	if count < 1 || count > MaxReviewImages || count > len(job.ScreenIDs) {
		return ErrConflict
	}
	// A late worker cannot send a previous batch after the queue advances.
	tag, err := s.db.Exec(ctx, `UPDATE screen_reviews r SET submitted=true, submitted_count=$3,
		screen_ids=CASE WHEN s.all_screens THEN r.screen_ids ELSE r.screen_ids[1:$3] END
		FROM project_screen_review_settings s WHERE r.run_id=$1 AND r.id=$2
		AND cardinality(r.screen_labels)=$4 AND r.screen_ids[$4+1:$4+$3]=$5::text[]
		AND COALESCE(r.automatic_version,r.requested_version)=s.version AND r.status='pending' AND NOT r.submitted
		AND r.claimed_at >= clock_timestamp()-interval '4 minutes'`, job.RunID, job.ID, count, job.Offset, job.ScreenIDs[:count])
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrConflict
	}
	return nil
}
