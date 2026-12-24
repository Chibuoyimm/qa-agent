package qa

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

var ErrStaleEdit = errors.New("this journey has changed since the draft was opened")
var ErrReviewAssertions = errors.New("review the changed or removed assertions before approving")

type JourneyEditInput struct {
	RequestID string         `json:"request_id"`
	Base      string         `json:"base"`
	Parent    string         `json:"parent,omitempty"`
	Summary   string         `json:"summary"`
	Checks    []JourneyCheck `json:"checks,omitempty"`
	Restore   int            `json:"restore,omitempty"`
}

type EditDocument struct {
	Name         string         `json:"name"`
	Summary      string         `json:"summary"`
	Base         string         `json:"base"`
	Before       JourneyVersion `json:"before"`
	Checks       []JourneyCheck `json:"checks"`
	RestoredFrom int            `json:"restored_from,omitempty"`
	Parent       string         `json:"parent,omitempty"`
}

type JourneyEdit struct {
	ID        string         `json:"id"`
	JourneyID string         `json:"journey_id"`
	TaskID    string         `json:"task_id,omitempty"`
	Target    string         `json:"target"`
	State     string         `json:"state"`
	Version   int            `json:"version,omitempty"`
	RunID     string         `json:"run_id,omitempty"`
	CreatedAt time.Time      `json:"created_at"`
	Document  EditDocument   `json:"document"`
	Changes   JourneyChanges `json:"changes"`
}

type EditApproval struct {
	ReviewedAssertions bool   `json:"reviewed_assertions"`
	Run                bool   `json:"run"`
	Mode               string `json:"mode,omitempty"`
}

func validateEditedChecks(old, checks []JourneyCheck, restore bool) error {
	if len(checks) < 1 || len(checks) > 50 {
		return fmt.Errorf("%w: keep 1–50 checks in a journey", ErrInvalid)
	}
	used := map[string]bool{}
	last := -1
	for i := range checks {
		c := &checks[i]
		c.ID = ""
		if c.Key == "" {
			key, err := newID()
			if err != nil {
				return err
			}
			c.Key = key
		} else {
			index := slices.IndexFunc(old, func(b JourneyCheck) bool { return b.Key == c.Key })
			if !restore && (index < 0 || index <= last) {
				return fmt.Errorf("%w: keep the original check identities and order", ErrInvalid)
			}
			last = index
		}
		if used[c.Key] {
			return fmt.Errorf("%w: repeated check", ErrInvalid)
		}
		used[c.Key] = true
		c.Approved = true
		checked, err := ValidateScenario(c.ScenarioInput)
		if err != nil {
			return fmt.Errorf("%w: check %d: %v", ErrInvalid, i+1, err)
		}
		c.ScenarioInput = checked
		c.Approved = false
		j := slices.IndexFunc(old, func(b JourneyCheck) bool { return b.Key == c.Key })
		if j >= 0 && c.ExpectedOutcome != old[j].ExpectedOutcome && slices.Equal(assertionKeys(c.Steps), assertionKeys(old[j].Steps)) {
			return fmt.Errorf("%w: update the assertions for the changed outcome in check %d", ErrInvalid, i+1)
		}
	}
	if len(CompareJourneyChecks(old, checks).Checks) == 0 {
		return fmt.Errorf("%w: the proposed edit does not change the journey", ErrInvalid)
	}
	return nil
}

func makeEdit(ctx context.Context, tx pgx.Tx, project, journey, task string, in JourneyEditInput) (JourneyEdit, error) {
	var edit JourneyEdit
	if err := validateRequestID(in.RequestID); err != nil {
		return edit, err
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return edit, err
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(raw))
	h, err := currentJourney(ctx, tx, project, journey, true)
	if err != nil {
		return edit, err
	}
	var prior string
	err = tx.QueryRow(ctx, `SELECT request_hash FROM journey_edits WHERE id=$1 AND journey_id=$2 AND project_id=$3 AND COALESCE(task_id,'')=$4`, in.RequestID, journey, project, task).Scan(&prior)
	if err == nil {
		if hash != prior {
			return edit, ErrConflict
		}
		return scanJourneyEdit(tx.QueryRow(ctx, editQuery, in.RequestID, project))
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return edit, err
	}
	if h.Base != in.Base {
		return edit, ErrStaleEdit
	}
	if in.Restore != 0 {
		if in.Restore < 1 || in.Restore >= h.Current.Number || len(in.Checks) > 0 || in.Parent != "" {
			return edit, ErrInvalid
		}
		v, err := storedVersion(ctx, tx, journey, h.Target, in.Restore)
		if err != nil {
			return edit, err
		}
		in.Checks = v.Checks
		in.Summary = fmt.Sprintf("Restore version %d", in.Restore)
	}
	in.Summary = strings.TrimSpace(in.Summary)
	if in.Summary == "" || len(in.Summary) > 1000 {
		return edit, fmt.Errorf("%w: add a short change summary", ErrInvalid)
	}
	if err := validateEditedChecks(h.Current.Checks, in.Checks, in.Restore > 0); err != nil {
		return edit, err
	}
	if in.Parent != "" {
		tag, err := tx.Exec(ctx, `UPDATE journey_edits SET state='revised' WHERE id=$1 AND project_id=$2 AND journey_id=$3 AND base_url=$4 AND state='draft' AND document->>'base'=$5`, in.Parent, project, journey, h.Target, h.Base)
		if err != nil {
			return edit, err
		}
		if tag.RowsAffected() != 1 {
			return edit, ErrStaleEdit
		}
	}
	doc := EditDocument{Name: h.Name, Summary: in.Summary, Before: h.Current, Base: h.Base, Checks: in.Checks, RestoredFrom: in.Restore, Parent: in.Parent}
	tag, err := tx.Exec(ctx, `INSERT INTO journey_edits(id,journey_id,project_id,base_url,task_id,request_hash,document,state)
       VALUES($1,$2,$3,$4,NULLIF($5,''),$6,$7,'draft') ON CONFLICT(id) DO NOTHING`, in.RequestID, journey, project, h.Target, task, hash, doc)
	if err != nil {
		return edit, err
	}
	if tag.RowsAffected() != 1 {
		return edit, ErrConflict
	}
	return scanJourneyEdit(tx.QueryRow(ctx, editQuery, in.RequestID, project))
}

func (s *Store) DraftJourneyEdit(ctx context.Context, project, journey string, in JourneyEditInput) (JourneyEdit, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return JourneyEdit{}, err
	}
	defer tx.Rollback(ctx)
	edit, err := makeEdit(ctx, tx, project, journey, "", in)
	if err != nil {
		return JourneyEdit{}, err
	}
	return edit, tx.Commit(ctx)
}

const editQuery = `SELECT id,journey_id,COALESCE(task_id,''),base_url,state,COALESCE(version,0),COALESCE(run_id,''),created_at,document
    FROM journey_edits WHERE id=$1 AND project_id=$2`

func scanJourneyEdit(row rowScanner) (JourneyEdit, error) {
	var e JourneyEdit
	err := row.Scan(&e.ID, &e.JourneyID, &e.TaskID, &e.Target, &e.State, &e.Version, &e.RunID, &e.CreatedAt, &e.Document)
	if errors.Is(err, pgx.ErrNoRows) {
		return e, ErrNotFound
	}
	if err != nil {
		return e, err
	}
	e.Changes = CompareJourneyChecks(e.Document.Before.Checks, e.Document.Checks)
	return e, nil
}

func (s *Store) JourneyEdit(ctx context.Context, project, id string) (JourneyEdit, error) {
	return scanJourneyEdit(s.db.QueryRow(ctx, editQuery, id, project))
}

func (s *Store) DiscardJourneyEdit(ctx context.Context, project, id string) (JourneyEdit, error) {
	tag, err := s.db.Exec(ctx, `UPDATE journey_edits SET state='discarded' WHERE id=$1 AND project_id=$2 AND state IN ('draft','discarded')`, id, project)
	if err != nil {
		return JourneyEdit{}, err
	}
	if tag.RowsAffected() != 1 {
		return JourneyEdit{}, ErrConflict
	}
	return s.JourneyEdit(ctx, project, id)
}

func (s *Store) ApproveJourneyEdit(ctx context.Context, project, id string, in EditApproval, profiles []FixtureProfile) (JourneyEdit, error) {
	var empty JourneyEdit
	if in.Mode == "" {
		in.Mode = "advisory"
	}
	if in.Mode != "advisory" && in.Mode != "blocking" {
		return empty, ErrInvalid
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return empty, err
	}
	defer tx.Rollback(ctx)
	var target string
	err = tx.QueryRow(ctx, "SELECT base_url FROM projects WHERE id=$1 FOR UPDATE", project).Scan(&target)
	if errors.Is(err, pgx.ErrNoRows) {
		return empty, ErrNotFound
	}
	if err != nil {
		return empty, err
	}
	e, err := scanJourneyEdit(tx.QueryRow(ctx, editQuery+" FOR UPDATE", id, project))
	if err != nil {
		return empty, err
	}
	if e.State == "approved" {
		if in.Run != (e.RunID != "") {
			return empty, ErrConflict
		}
		if in.Run {
			var mode string
			if err = tx.QueryRow(ctx, "SELECT mode FROM runs WHERE id=$1", e.RunID).Scan(&mode); err != nil {
				return empty, err
			}
			if in.Mode != mode {
				return empty, ErrConflict
			}
		}
		return e, nil
	}
	if e.State != "draft" || target != e.Target {
		return empty, ErrStaleEdit
	}
	if !in.ReviewedAssertions && e.Changes.ChangedAssertions+e.Changes.RemovedAssertions > 0 {
		return empty, ErrReviewAssertions
	}
	if _, err = ValidateProject(ProjectInput{Name: "Journey edit", BaseURL: target}, s.allowed); err != nil {
		return empty, err
	}
	h, err := currentJourney(ctx, tx, project, e.JourneyID, true)
	if err != nil {
		return empty, err
	}
	if h.Base != e.Document.Base {
		return empty, ErrStaleEdit
	}
	checks := slices.Clone(e.Document.Checks)
	if err = validateEditedChecks(h.Current.Checks, checks, true); err != nil {
		return empty, err
	}
	for _, c := range checks {
		if missing := missingJourneyFixtures([]ScenarioInput{c.ScenarioInput}, project, target, profiles); len(missing) > 0 {
			return empty, fmt.Errorf("%w: %s", ErrInvalid, missing[0])
		}
	}
	if h.Current.Number == 1 {
		var stored bool
		if err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM journey_versions WHERE journey_id=$1 AND base_url=$2)", e.JourneyID, target).Scan(&stored); err != nil {
			return empty, err
		}
		if !stored {
			if err = insertVersion(ctx, tx, e.JourneyID, target, h.Current); err != nil {
				return empty, err
			}
		}
	}
	for _, old := range h.Current.Checks {
		i := slices.IndexFunc(checks, func(c JourneyCheck) bool { return old.Key == c.Key })
		if i >= 0 && old.ID != "" && !slices.ContainsFunc(e.Changes.Checks, func(c CheckChange) bool { return c.Key == old.Key }) {
			checks[i].ID = old.ID
			continue
		}
		// A saved selection can share a scenario with another journey. Its
		// original owner keeps the original when this selection diverges.
		if old.ID != "" {
			if _, err = tx.Exec(ctx, `UPDATE scenarios SET superseded=true WHERE id=$1 AND project_id=$2 AND journey_id=$3`, old.ID, project, e.JourneyID); err != nil {
				return empty, err
			}
		}
	}
	for i := range checks {
		c := &checks[i]
		c.Approved = true
		if c.ID != "" {
			continue
		}
		c.ID, err = newID()
		if err != nil {
			return empty, err
		}
		_, err = tx.Exec(ctx, `INSERT INTO scenarios(id,project_id,journey_id,name,description,expected_outcome,steps,approved,edit_target)
            VALUES($1,$2,$3,$4,$5,$6,$7,true,$8)`, c.ID, project, e.JourneyID, c.Name, c.Description, c.ExpectedOutcome, c.Steps, target)
		if err != nil {
			return empty, err
		}
	}
	e.Version = h.Current.Number + 1
	v := JourneyVersion{VersionSummary: VersionSummary{Number: e.Version, Summary: e.Document.Summary, RestoredFrom: e.Document.RestoredFrom}, Checks: checks}
	if err = insertVersion(ctx, tx, e.JourneyID, target, v); err != nil {
		return empty, err
	}
	if in.Run {
		e.RunID, err = newID()
		if err != nil {
			return empty, err
		}
		scenarios, err := approvedRunScenarios(ctx, tx, project, checkIDs(checks))
		if err != nil {
			return empty, err
		}
		if _, err = insertRunSnapshot(ctx, tx, Run{ID: e.RunID, ProjectID: project, BaseURL: target, TaskID: e.TaskID, Scenarios: scenarios, Mode: in.Mode}); err != nil {
			return empty, err
		}
	}
	e.State = "approved"
	if _, err = tx.Exec(ctx, `UPDATE journey_edits SET state='approved',version=$2,run_id=NULLIF($3,'') WHERE id=$1`, id, e.Version, e.RunID); err != nil {
		return empty, err
	}
	return e, tx.Commit(ctx)
}
