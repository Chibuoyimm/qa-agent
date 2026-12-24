package qa

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

type VersionSummary struct {
	Number       int       `json:"number"`
	Summary      string    `json:"summary"`
	CreatedAt    time.Time `json:"created_at"`
	RestoredFrom int       `json:"restored_from,omitempty"`
}

type JourneyVersion struct {
	VersionSummary
	Checks []JourneyCheck `json:"checks"`
}

type OpenEdit struct {
	ID        string    `json:"id"`
	Summary   string    `json:"summary"`
	CreatedAt time.Time `json:"created_at"`
}

type JourneyHistory struct {
	JourneyID string           `json:"journey_id"`
	Name      string           `json:"name"`
	Target    string           `json:"target"`
	Base      string           `json:"base"`
	Current   JourneyVersion   `json:"current"`
	Versions  []VersionSummary `json:"versions"`
	Drafts    []OpenEdit       `json:"drafts"`
}

type JourneyComparison struct {
	Before  JourneyVersion `json:"before"`
	After   JourneyVersion `json:"after"`
	Changes JourneyChanges `json:"changes"`
}

func storedVersion(ctx context.Context, tx pgx.Tx, journey, target string, number int) (JourneyVersion, error) {
	var v JourneyVersion
	err := tx.QueryRow(ctx, `SELECT version,summary,created_at,COALESCE(restored_from,0),checks FROM journey_versions
        WHERE journey_id=$1 AND base_url=$2 AND ($3=0 OR version=$3) ORDER BY version DESC LIMIT 1`, journey, target, number).
		Scan(&v.Number, &v.Summary, &v.CreatedAt, &v.RestoredFrom, &v.Checks)
	if errors.Is(err, pgx.ErrNoRows) {
		return v, ErrNotFound
	}
	return v, err
}

func insertVersion(ctx context.Context, tx pgx.Tx, journey, target string, v JourneyVersion) error {
	_, err := tx.Exec(ctx, `INSERT INTO journey_versions(journey_id,base_url,version,summary,checks,restored_from,created_at)
        VALUES($1,$2,$3,$4,$5,NULLIF($6,0),COALESCE($7,clock_timestamp()))`,
		journey, target, v.Number, v.Summary, v.Checks, v.RestoredFrom, nullableTime(v.CreatedAt))
	return err
}

func nullableTime(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

// Include a newly approved check from an ordinary plan in subsequent edits.
// Until the first revision the existing approvals themselves are the baseline.
func appendToVersion(ctx context.Context, tx pgx.Tx, journey, target string, checks []JourneyCheck) error {
	v, err := storedVersion(ctx, tx, journey, target, 0)
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if len(v.Checks)+len(checks) > 50 {
		return fmt.Errorf("%w: a journey can contain up to 50 checks", ErrInvalid)
	}
	v.VersionSummary = VersionSummary{Number: v.Number + 1, Summary: "Approved additional checks"}
	v.Checks = append(v.Checks, checks...)
	return insertVersion(ctx, tx, journey, target, v)
}

// Existing whole-app approvals are grouped by journey_id. A separately saved
// plan may instead borrow a reviewed check from its original task.
func baselineVersion(ctx context.Context, tx pgx.Tx, project, journey, target string, saved bool) (JourneyVersion, error) {
	v := JourneyVersion{Checks: []JourneyCheck{}}
	var ids []string
	var unapproved []ScenarioInput
	if saved {
		plan, _, index, err := journeyDraft(ctx, tx, project, journey)
		if err != nil {
			return v, err
		}
		if len(plan.Scenarios) > 0 {
			ids, err = journeyApproval(ctx, tx, project, target, plan, index)
			if err != nil {
				return v, err
			}
			unapproved = plan.Scenarios
		}
	}
	if len(ids) == 0 {
		err := tx.QueryRow(ctx, `SELECT ARRAY(SELECT s.id FROM scenarios s
            WHERE s.project_id=$1 AND s.journey_id=$2 AND s.approved AND NOT s.access_only AND NOT s.superseded
            AND (s.edit_target IS NULL OR s.edit_target=$3)
            AND NOT EXISTS(SELECT 1 FROM task_approvals a WHERE a.task_id=s.task_id AND a.scenario_ids ? s.id AND a.base_url<>$3)
            ORDER BY s.created_at,s.id)`, project, journey, target).Scan(&ids)
		if err != nil {
			return v, err
		}
	}
	if len(ids) == 0 {
		for i, c := range unapproved {
			v.Checks = append(v.Checks, JourneyCheck{Key: fmt.Sprintf("draft-%d", i+1), ScenarioInput: c})
		}
		v.Summary = "No approved version yet"
		return v, nil
	}
	approved, err := approvedRunScenarios(ctx, tx, project, ids)
	if err != nil {
		return v, err
	}
	v.Number = 1
	v.Summary = "Original approved checks"
	for _, c := range approved {
		if c.CreatedAt.After(v.CreatedAt) {
			v.CreatedAt = c.CreatedAt
		}
		v.Checks = append(v.Checks, JourneyCheck{Key: c.ID, ID: c.ID, ScenarioInput: c.ScenarioInput})
	}
	return v, nil
}

func currentJourney(ctx context.Context, tx pgx.Tx, project, journey string, lock bool) (JourneyHistory, error) {
	h := JourneyHistory{JourneyID: journey, Versions: []VersionSummary{}, Drafts: []OpenEdit{}}
	var saved bool
	q := `SELECT j.name,p.base_url,j.saved_plan IS NOT NULL FROM journeys j JOIN projects p ON p.id=j.project_id WHERE j.project_id=$1 AND j.id=$2`
	if lock {
		q += " FOR UPDATE OF j"
	}
	err := tx.QueryRow(ctx, q, project, journey).Scan(&h.Name, &h.Target, &saved)
	if errors.Is(err, pgx.ErrNoRows) {
		return h, ErrNotFound
	}
	if err != nil {
		return h, err
	}
	h.Current, err = storedVersion(ctx, tx, journey, h.Target, 0)
	if errors.Is(err, ErrNotFound) {
		h.Current, err = baselineVersion(ctx, tx, project, journey, h.Target, saved)
	}
	if err != nil {
		return h, err
	}
	// Detect additions to a legacy group even before its first stored revision.
	raw, err := json.Marshal(h.Current)
	if err != nil {
		return h, err
	}
	h.Base = fmt.Sprintf("%x", sha256.Sum256(append([]byte(journey+"\n"+h.Target+"\n"), raw...)))
	return h, nil
}

func (s *Store) JourneyHistory(ctx context.Context, project, journey string) (JourneyHistory, error) {
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return JourneyHistory{}, err
	}
	defer tx.Rollback(ctx)
	h, err := currentJourney(ctx, tx, project, journey, false)
	if err != nil {
		return h, err
	}
	rows, err := tx.Query(ctx, `SELECT version,summary,created_at,COALESCE(restored_from,0) FROM journey_versions
       WHERE journey_id=$1 AND base_url=$2 ORDER BY version DESC`, journey, h.Target)
	if err != nil {
		return h, err
	}
	h.Versions, err = pgx.CollectRows(rows, pgx.RowToStructByPos[VersionSummary])
	if err != nil {
		return h, err
	}
	if len(h.Versions) == 0 && h.Current.Number > 0 {
		h.Versions = []VersionSummary{h.Current.VersionSummary}
	}
	rows, err = tx.Query(ctx, `SELECT id,document->>'summary',created_at FROM journey_edits
        WHERE project_id=$1 AND journey_id=$2 AND base_url=$3 AND state='draft' ORDER BY created_at DESC`, project, journey, h.Target)
	if err != nil {
		return h, err
	}
	h.Drafts, err = pgx.CollectRows(rows, pgx.RowToStructByPos[OpenEdit])
	return h, err
}

func (s *Store) CompareVersions(ctx context.Context, project, journey string, from, to int) (JourneyComparison, error) {
	var comparison JourneyComparison
	if from < 1 || to < 1 || from == to {
		return comparison, ErrInvalid
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return comparison, err
	}
	defer tx.Rollback(ctx)
	var target string
	err = tx.QueryRow(ctx, `SELECT p.base_url FROM journeys j JOIN projects p ON p.id=j.project_id WHERE j.id=$1 AND p.id=$2`, journey, project).Scan(&target)
	if errors.Is(err, pgx.ErrNoRows) {
		return comparison, ErrNotFound
	}
	if err != nil {
		return comparison, err
	}
	comparison.Before, err = storedVersion(ctx, tx, journey, target, from)
	if err != nil {
		return comparison, err
	}
	comparison.After, err = storedVersion(ctx, tx, journey, target, to)
	if err != nil {
		return comparison, err
	}
	comparison.Changes = CompareJourneyChecks(comparison.Before.Checks, comparison.After.Checks)
	return comparison, nil
}

func (s *Store) FindJourneys(ctx context.Context, project, reference string) ([]JourneyChoice, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	items, err := journeyCandidates(ctx, tx, project, true)
	if err != nil {
		return nil, err
	}
	if reference != "" {
		items = matchNamedJourneys(items, reference)
	}
	choices := []JourneyChoice{}
	for _, c := range items {
		choices = append(choices, c.JourneyChoice)
	}
	return choices, nil
}

func checkIDs(checks []JourneyCheck) []string {
	ids := make([]string, len(checks))
	for i, c := range checks {
		ids[i] = c.ID
	}
	return ids
}

// A reviewer can save a single check from a larger approved plan without
// duplicating it in "Run all". Once the owner changes it, keep the separately
// saved journey runnable with its own copy of the original approval.
func preserveSavedSelections(ctx context.Context, tx pgx.Tx, project, journey, target string, retiring []string) error {
	if len(retiring) == 0 {
		return nil
	}
	rows, err := tx.Query(ctx, `SELECT j.id FROM journeys j
		WHERE j.project_id=$1 AND j.id<>$2 AND j.saved_plan->>'item' LIKE 'ready:%'
		AND EXISTS(SELECT FROM task_approvals a WHERE a.turn_id=j.saved_plan->>'turn_id'
			AND a.scenario_ids ?| $3 AND (a.base_url=$4 OR a.base_url IS NULL))
		AND NOT EXISTS(SELECT FROM journey_versions v WHERE v.journey_id=j.id AND v.base_url=$4)
		ORDER BY j.id FOR UPDATE`, project, journey, retiring, target)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, id := range ids {
		v, err := baselineVersion(ctx, tx, project, id, target, true)
		if err != nil {
			return err
		}
		if v.Number != 1 || len(v.Checks) != 1 || !slices.Contains(retiring, v.Checks[0].ID) {
			continue
		}
		if err := insertEditedCheck(ctx, tx, project, id, target, &v.Checks[0]); err != nil {
			return err
		}
		if err := insertVersion(ctx, tx, id, target, v); err != nil {
			return err
		}
	}
	return nil
}

func insertEditedCheck(ctx context.Context, tx pgx.Tx, project, journey, target string, c *JourneyCheck) error {
	id, err := newID()
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO scenarios(id,project_id,journey_id,name,description,expected_outcome,steps,approved,edit_target)
        VALUES($1,$2,$3,$4,$5,$6,$7,true,$8)`, id, project, journey, c.Name, c.Description, c.ExpectedOutcome, c.Steps, target)
	if err != nil {
		return err
	}
	c.ID = id
	c.Approved = true
	return nil
}
