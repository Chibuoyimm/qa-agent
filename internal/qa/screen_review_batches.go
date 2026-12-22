package qa

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
)

// RequestAllScreens queues a new review for an existing run only on an
// explicit operator request. The run's original opt-in and report stay intact.
func (s *Store) RequestAllScreens(ctx context.Context, runID, id string, settings ScreenReviewSettings, fingerprint string) (ScreenReview, bool, error) {
	if err := validateRequestID(id); err != nil {
		return ScreenReview{}, false, err
	}
	if !settings.Enabled || !settings.AllScreens {
		return ScreenReview{}, false, fmt.Errorf("%w: choose automatic reviews for all screens first", ErrInvalid)
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return ScreenReview{}, false, err
	}
	defer tx.Rollback(ctx)
	run, err := scanRun(tx.QueryRow(ctx, "SELECT "+runColumns+" FROM runs WHERE id=$1 FOR UPDATE", runID))
	if errors.Is(err, pgx.ErrNoRows) {
		return ScreenReview{}, false, ErrNotFound
	}
	if err != nil {
		return ScreenReview{}, false, err
	}
	previous, prior, err := scanScreenReview(tx.QueryRow(ctx, "SELECT "+screenReviewColumns+" FROM screen_reviews WHERE run_id=$1 AND id=$2", runID, id))
	if err == nil {
		if !previous.Requested || fingerprint != prior {
			return ScreenReview{}, false, ErrConflict
		}
		return previous, false, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return ScreenReview{}, false, err
	}
	switch run.Status {
	case "passed", "failed", "blocked", "error":
	default:
		return ScreenReview{}, false, ErrConflict
	}
	ids := automaticScreenIDs(run)
	if len(ids) == 0 {
		return ScreenReview{}, false, fmt.Errorf("%w: the run has no masked screens", ErrInvalid)
	}
	// The account and model must still match the ones shown to the operator.
	var version string
	err = tx.QueryRow(ctx, `SELECT version FROM project_screen_review_settings
		WHERE project_id=$1 AND all_screens AND provider=$2 AND model=$3 AND credential_mode=$4
		AND chatgpt_profile_id=$5 FOR SHARE`, run.ProjectID, settings.Provider, settings.Model, settings.CredentialMode, settings.ChatGPTProfileID).Scan(&version)
	if errors.Is(err, pgx.ErrNoRows) {
		return ScreenReview{}, false, fmt.Errorf("%w: check the project's automatic review connection", ErrConflict)
	}
	if err != nil {
		return ScreenReview{}, false, err
	}
	if _, err := tx.Exec(ctx, `UPDATE screen_reviews SET status='failed', reason='The review timed out or was interrupted.'
		WHERE run_id=$1 AND `+expiredReview, runID); err != nil {
		return ScreenReview{}, false, err
	}
	review, _, err := scanScreenReview(tx.QueryRow(ctx, `INSERT INTO screen_reviews
		(run_id,id,provider,model,screen_ids,fingerprint,status,requested_version,compare_findings)
		VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8) ON CONFLICT DO NOTHING RETURNING `+screenReviewColumns,
		runID, id, settings.Provider, settings.Model, ids, fingerprint, version, settings.CompareFindings))
	if errors.Is(err, pgx.ErrNoRows) {
		return ScreenReview{}, false, ErrConflict
	}
	if err != nil {
		return ScreenReview{}, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ScreenReview{}, false, err
	}
	return review, true, nil
}

const missingScreenReason = "Some masked screens were missing, changed or expired. Only the available screens were reviewed."

// Keep the original numbering even if an individual file has expired.
func (s *Store) SkipMissingScreen(ctx context.Context, job AutomaticScreenReview) error {
	tag, err := s.db.Exec(ctx, `UPDATE screen_reviews SET screen_labels=array_append(screen_labels,''),
		status=CASE WHEN cardinality(screen_ids)=$3+1 THEN 'failed' ELSE 'pending' END,
		reason=CASE WHEN cardinality(screen_ids)>$3+1 THEN ''
		            WHEN batch_sizes='{}' THEN 'Masked screens were missing, changed or expired. No images were sent.'
		            ELSE $4 END,
		claimed_at=NULL
		WHERE run_id=$1 AND id=$2 AND status='pending' AND NOT submitted
		AND claimed_at >= clock_timestamp()-interval '4 minutes' AND cardinality(screen_labels)=$3`, job.RunID, job.ID, job.Offset, missingScreenReason)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrConflict
	}
	return nil
}

// FinishScreenBatch commits the findings and releases the next batch in one
// transaction. A failed call cannot erase findings from earlier batches.
func (s *Store) FinishScreenBatch(ctx context.Context, job AutomaticScreenReview, assessment *ScreenAssessment, reason string) error {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var total, sent int
	var revoked string
	var missing bool
	err = tx.QueryRow(ctx, `SELECT cardinality(screen_ids),submitted_count,reason,''=ANY(screen_labels) FROM screen_reviews
		WHERE run_id=$1 AND id=$2 AND status='pending' AND cardinality(screen_labels)=$3
		AND claimed_at >= clock_timestamp()-interval '4 minutes' FOR UPDATE`, job.RunID, job.ID, job.Offset).Scan(&total, &sent, &revoked, &missing)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrConflict
	}
	if err != nil {
		return err
	}

	status := "failed"
	var labels []string
	findings := []ScreenFinding{}
	followUps := []ScreenFollowUp{}
	if assessment != nil {
		labels = assessment.ScreenLabels
		if sent == 0 || sent != len(labels) || job.Offset+sent > total || slices.Contains(labels, "") {
			return ErrConflict
		}
		for _, item := range assessment.Findings {
			if item.Screen < 1 || item.Screen > sent {
				return ErrInvalid
			}
			item.Screen += job.Offset
			findings = append(findings, item)
		}
		for _, item := range assessment.FollowUps {
			if item.Screen < 1 || item.Screen > sent || item.Finding < 0 || item.Finding > len(findings) {
				return ErrInvalid
			}
			item.Screen += job.Offset
			if item.Finding > 0 {
				item.Finding += len(job.PriorFindings)
			}
			followUps = append(followUps, item)
		}
		status = "pending"
	}
	if status == "pending" && job.Offset+sent == total {
		status = "completed"
		if missing {
			status, reason = "failed", missingScreenReason
		}
	} else if status == "pending" && revoked != "" {
		status, reason = "skipped", revoked
	}
	raw, err := json.Marshal(findings)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE screen_reviews SET
		screen_labels=screen_labels || $3::text[],
		findings=findings || $4::jsonb, follow_ups=follow_ups || $7::jsonb,
		batch_sizes=CASE WHEN cardinality($3::text[])>0 THEN array_append(batch_sizes,submitted_count) ELSE batch_sizes END,
		status=$5,reason=$6,submitted=false,submitted_count=0,claimed_at=NULL
		WHERE run_id=$1 AND id=$2`, job.RunID, job.ID, labels, raw, status, reason, followUps)
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}
