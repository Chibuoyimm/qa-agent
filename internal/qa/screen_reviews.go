package qa

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

const MaxReviewImages = 12

var screenDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)

type ReviewScreen struct {
	Step   int    `json:"step"`
	SHA256 string `json:"sha256"`
}

// A thumbnail needs only the paths recorded on this run. Avoid loading
// plans, models and the full recheck history for every image in a gallery.
func (s *Store) ScreenReviewRun(ctx context.Context, id string, withHistory bool) (Run, error) {
	if withHistory {
		return s.GetRun(ctx, id)
	}
	var run Run
	err := s.db.QueryRow(ctx, "SELECT id,results FROM runs WHERE id=$1", id).Scan(&run.ID, &run.Results)
	if errors.Is(err, pgx.ErrNoRows) {
		return Run{}, ErrNotFound
	}
	return run, err
}

func reviewScreenPath(runID, scenarioID string, step int) string {
	return fmt.Sprintf("%s/%s/screen-%d.png", artifactPart(runID), artifactPart(scenarioID), step)
}

// ReviewScreenPaths resolves only the separate, masked images recorded for
// this run. Identical captures can appear at several steps or in other checks.
func (run Run) ReviewScreenPaths(digest string) []string {
	var paths []string
	for _, result := range run.Results {
		for _, screen := range result.ReviewScreens {
			if screen.SHA256 == digest {
				paths = append(paths, reviewScreenPath(run.ID, result.ScenarioID, screen.Step))
			}
		}
	}
	return paths
}

// Screen is a one-based index into ScreenIDs. Batch-local numbers are
// translated when their results are saved.
type ScreenFinding struct {
	Screen int `json:"screen"`
	// SameAs is a one-based reference to an observation from an earlier
	// batch of this review. It is never an image number or a database ID.
	SameAs      int    `json:"same_as,omitempty"`
	Category    string `json:"category"`
	Priority    string `json:"priority"`
	Title       string `json:"title"`
	Observation string `json:"observation"`
	Impact      string `json:"impact"`
	Suggestion  string `json:"suggestion"`
}

// ScreenLabels follows ScreenIDs. For a running review it covers the processed
// prefix. An empty label is reserved for an unavailable image skipped locally.
type ScreenAssessment struct {
	// Bound to the server’s own issue IDs after validating the model response.
	FollowUps    []ScreenFollowUp `json:"-"`
	ScreenLabels []string         `json:"screen_labels"`
	Findings     []ScreenFinding  `json:"findings"`
}

type ScreenReview struct {
	ScreenAssessment
	// When any observations repeat, these groups partition Findings using
	// one-based indices. The highest-priority example leads each group.
	FindingGroups   [][]int   `json:"finding_groups,omitempty"`
	CompareFindings bool      `json:"compare_findings,omitempty"`
	Automatic       bool      `json:"automatic,omitempty"`
	Requested       bool      `json:"requested,omitempty"`
	BatchSizes      []int     `json:"batch_sizes,omitempty"`
	Queued          bool      `json:"queued,omitempty"`
	Reason          string    `json:"reason,omitempty"`
	ID              string    `json:"id"`
	RunID           string    `json:"run_id"`
	Provider        string    `json:"provider"`
	Model           string    `json:"model"`
	ScreenIDs       []string  `json:"screen_ids"`
	Status          string    `json:"status"`
	CreatedAt       time.Time `json:"created_at"`
}

func validateReviewScreens(screens []ReviewScreen, steps []ExecutionStepResult, priorities []int) error {
	if len(screens) > 4 {
		return fmt.Errorf("%w: too many review screens", ErrInvalid)
	}
	for i, screen := range screens {
		if !screenDigest.MatchString(screen.SHA256) || screen.Step < 1 || screen.Step > len(steps) ||
			(i > 0 && screen.Step <= screens[i-1].Step) {
			return fmt.Errorf("%w: invalid review screen or step", ErrInvalid)
		}
		step := steps[screen.Step-1]
		if step.Status != "passed" && step.Status != "failed" {
			return fmt.Errorf("%w: a screen requires a completed browser step", ErrInvalid)
		}
		switch step.Action {
		case "navigate", "assert_print", "assert_page_text", "assert_page_text_absent", "assert_visible", "assert_text", "assert_invalid", "assert_control_state", "assert_input_limit", "assert_metric", "assert_text_count", "assert_option_unavailable", "assert_alert", "assert_path", "assert_link_path", "assert_absent":
		default:
			return fmt.Errorf("%w: unsupported screen capture step", ErrInvalid)
		}
		// A revisited page can look identical. Keep its exact occurrence only
		// when the server requested that step, then review the pixels once.
		for _, prior := range screens[:i] {
			if prior.SHA256 == screen.SHA256 && !slices.Contains(priorities, screen.Step) {
				return fmt.Errorf("%w: repeated screen in one check", ErrInvalid)
			}
		}
	}
	return nil
}

// Queue time is not model time. Never replay a claimed call after a crash.
// Manual reviews start at creation. Unclaimed automatic reviews have no clock.
const reviewStart = `(CASE WHEN automatic_version IS NULL AND requested_version IS NULL THEN created_at ELSE claimed_at END)`
const expiredReview = `status='pending' AND ` + reviewStart + ` < clock_timestamp()-interval '4 minutes'`
const screenReviewColumns = `run_id,id,provider,model,screen_ids,
 CASE WHEN ` + expiredReview + ` THEN 'failed' ELSE status END,
 screen_labels,findings,NULLIF(follow_ups,'[]'::jsonb),compare_findings,created_at,fingerprint,automatic_version IS NOT NULL,requested_version IS NOT NULL,batch_sizes,
 (automatic_version IS NOT NULL OR requested_version IS NOT NULL) AND status='pending' AND claimed_at IS NULL,
 CASE WHEN ` + expiredReview + ` THEN 'The review timed out or was interrupted.' ELSE reason END`

func scanScreenReview(row rowScanner) (ScreenReview, string, error) {
	var review ScreenReview
	var fingerprint string
	err := row.Scan(&review.RunID, &review.ID, &review.Provider, &review.Model, &review.ScreenIDs,
		&review.Status, &review.ScreenLabels, &review.Findings, &review.FollowUps, &review.CompareFindings, &review.CreatedAt, &fingerprint,
		&review.Automatic, &review.Requested, &review.BatchSizes, &review.Queued, &review.Reason)
	if err == nil {
		review.FindingGroups = review.groupFindings()
	}
	return review, fingerprint, err
}

// History is read both in the worker claim transaction and from the report.
type screenReader interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

func attachScreenReviews(ctx context.Context, db screenReader, runs []Run, ids []string) error {
	byID, err := screenRunHistory(ctx, db, runs, ids)
	if err != nil {
		return err
	}
	ids = make([]string, 0, len(byID))
	for id := range byID {
		ids = append(ids, id)
	}
	rows, err := db.Query(ctx, "SELECT "+screenReviewColumns+" FROM screen_reviews WHERE run_id=ANY($1) ORDER BY created_at DESC,id DESC", ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		review, _, err := scanScreenReview(rows)
		if err != nil {
			return err
		}
		run := byID[review.RunID]
		run.ScreenReviews = append(run.ScreenReviews, review)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for i := range runs {
		runs[i].ScreenIssues = trackScreenIssues(&runs[i], byID)
	}
	return nil
}

// Reserve a single request before spending provider usage. Replaying an ID
// returns the recorded attempt, including an earlier failure or pending call.
func (s *Store) BeginScreenReview(ctx context.Context, in ScreenReview, fingerprint string) (ScreenReview, bool, error) {
	if err := validateRequestID(in.ID); err != nil {
		return ScreenReview{}, false, err
	}
	if in.Model == "" || len(in.Model) > 100 || (in.Provider != "openai" && in.Provider != "anthropic" && in.Provider != "google") {
		return ScreenReview{}, false, fmt.Errorf("%w: select an image review model", ErrInvalid)
	}
	if len(in.ScreenIDs) == 0 || len(in.ScreenIDs) > MaxReviewImages {
		return ScreenReview{}, false, fmt.Errorf("%w: select 1–%d review screens", ErrInvalid, MaxReviewImages)
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return ScreenReview{}, false, err
	}
	defer tx.Rollback(ctx)
	var status string
	var results []ScenarioResult
	err = tx.QueryRow(ctx, "SELECT status,results FROM runs WHERE id=$1 FOR UPDATE", in.RunID).Scan(&status, &results)
	if errors.Is(err, pgx.ErrNoRows) {
		return ScreenReview{}, false, ErrNotFound
	}
	if err != nil {
		return ScreenReview{}, false, err
	}
	if status != "passed" && status != "failed" && status != "blocked" && status != "error" {
		return ScreenReview{}, false, fmt.Errorf("%w: wait for a completed run", ErrConflict)
	}
	available := make(map[string]bool)
	for _, result := range results {
		for _, screen := range result.ReviewScreens {
			available[screen.SHA256] = true
		}
	}
	for _, digest := range in.ScreenIDs {
		if !available[digest] {
			return ScreenReview{}, false, fmt.Errorf("%w: a screen is missing, repeated or outside this run", ErrInvalid)
		}
		delete(available, digest)
	}
	previous, prior, err := scanScreenReview(tx.QueryRow(ctx, "SELECT "+screenReviewColumns+" FROM screen_reviews WHERE run_id=$1 AND id=$2", in.RunID, in.ID))
	if err == nil {
		if fingerprint != prior {
			return ScreenReview{}, false, ErrConflict
		}
		return previous, false, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return ScreenReview{}, false, err
	}
	if _, err := tx.Exec(ctx, `UPDATE screen_reviews SET status='failed', reason='The review timed out or was interrupted.'
		WHERE run_id=$1 AND `+expiredReview, in.RunID); err != nil {
		return ScreenReview{}, false, err
	}
	review, _, err := scanScreenReview(tx.QueryRow(ctx, `INSERT INTO screen_reviews(run_id,id,provider,model,screen_ids,fingerprint,status,compare_findings)
		VALUES ($1,$2,$3,$4,$5,$6,'pending',$7) ON CONFLICT DO NOTHING RETURNING `+screenReviewColumns,
		in.RunID, in.ID, in.Provider, in.Model, in.ScreenIDs, fingerprint, in.CompareFindings))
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

func (s *Store) FinishScreenReview(ctx context.Context, runID, id string, assessment *ScreenAssessment, reason string) (ScreenReview, error) {
	// An empty findings list is a valid review. A nil assessment is a failed
	// or interrupted attempt, and cannot imply a clean screen.
	status := "completed"
	if assessment == nil {
		status = "failed"
		assessment = &ScreenAssessment{ScreenLabels: []string{}, Findings: []ScreenFinding{}}
	}
	raw, err := json.Marshal(assessment.Findings)
	if err != nil {
		return ScreenReview{}, err
	}
	review, _, err := scanScreenReview(s.db.QueryRow(ctx, `UPDATE screen_reviews SET status=$3,findings=$4,screen_labels=$5,reason=$6,follow_ups=COALESCE($7::jsonb,'[]'::jsonb)
		WHERE run_id=$1 AND id=$2 AND status='pending' AND `+reviewStart+` >= clock_timestamp()-interval '4 minutes'
		AND automatic_version IS NULL AND requested_version IS NULL
		AND ($3='failed' OR cardinality(screen_ids) = cardinality($5::text[]))
		RETURNING `+screenReviewColumns, runID, id, status, raw, assessment.ScreenLabels, reason, assessment.FollowUps))
	if errors.Is(err, pgx.ErrNoRows) {
		return ScreenReview{}, ErrConflict
	}
	return review, err
}
