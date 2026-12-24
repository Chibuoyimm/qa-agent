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
	Stale     bool           `json:"stale,omitempty"`
	Version   int            `json:"version,omitempty"`
	RunID     string         `json:"run_id,omitempty"`
	RevisedBy string         `json:"revised_by,omitempty"`
	CreatedAt time.Time      `json:"created_at"`
	Document  EditDocument   `json:"document"`
	Changes   JourneyChanges `json:"changes"`
}

type EditApproval struct {
	ReviewedAssertions bool   `json:"reviewed_assertions"`
	Run                bool   `json:"run"`
	Mode               string `json:"mode,omitempty"`
}

func validateEditedChecks(old, source, checks []JourneyCheck, restore bool) error {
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
			index := slices.IndexFunc(source, func(b JourneyCheck) bool { return b.Key == c.Key })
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
	if !restore && len(CompareJourneyChecks(source, checks).Checks) == 0 {
		return fmt.Errorf("%w: the proposed edit does not change the draft", ErrInvalid)
	}
	return nil
}

func makeEdit(ctx context.Context, tx pgx.Tx, project, journey string, turn *ChatTurn, in JourneyEditInput) (JourneyEdit, error) {
	var edit JourneyEdit
	var task string
	if turn != nil {
		task = turn.TaskID
	}
	if err := validateRequestID(in.RequestID); err != nil {
		return edit, err
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return edit, err
	}
	hash := fmt.Sprintf("%x", sha256.Sum256(raw))
	// Lock in the same order as approval. A refinement and an approval of
	// its parent must never wait on one another's row locks.
	var exists string
	err = tx.QueryRow(ctx, "SELECT id FROM projects WHERE id=$1 FOR SHARE", project).Scan(&exists)
	if errors.Is(err, pgx.ErrNoRows) {
		return edit, ErrNotFound
	}
	if err != nil {
		return edit, err
	}
	h, err := currentJourney(ctx, tx, project, journey, true)
	if err != nil {
		return edit, err
	}
	var prior string
	err = tx.QueryRow(ctx, `SELECT request_hash FROM journey_edits WHERE id=$1 AND journey_id=$2 AND project_id=$3
		AND (COALESCE(task_id,'')=$4 OR ($4='' AND document->>'parent'=$5))`, in.RequestID, journey, project, task, in.Parent).Scan(&prior)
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
	source := h.Current.Checks
	manualRevision := in.Parent != "" && turn == nil
	if in.Parent != "" {
		parent, err := scanJourneyEdit(tx.QueryRow(ctx, editQuery+" FOR UPDATE", in.Parent, project))
		if err != nil {
			return edit, err
		}
		if parent.State != "draft" || parent.JourneyID != journey || parent.Target != h.Target || parent.Document.Base != h.Base {
			return edit, ErrStaleEdit
		}
		source = parent.Document.Checks
		if manualRevision {
			task = parent.TaskID
		}
	}
	// Assigning keys and normalizing approvals must not change a caller's
	// original request, including on idempotent retries.
	in.Checks = slices.Clone(in.Checks)
	if err := validateEditedChecks(h.Current.Checks, source, in.Checks, in.Restore > 0); err != nil {
		return edit, err
	}
	if in.Parent != "" {
		_, err := tx.Exec(ctx, `UPDATE journey_edits SET state='revised' WHERE id=$1`, in.Parent)
		if err != nil {
			return edit, err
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
	// Inline manual changes do not create a model turn. Keep its review link
	// pointing at the latest draft even after reopening the conversation.
	if manualRevision {
		_, err = tx.Exec(ctx, `UPDATE chat_turns SET proposal=jsonb_set(proposal,'{edit,draft_id}',to_jsonb($3::text))
			WHERE project_id=$1 AND proposal->'edit'->>'draft_id'=$2 AND COALESCE(task_id,'')=$4`, project, in.Parent, in.RequestID, task)
		if err != nil {
			return edit, err
		}
	}
	return scanJourneyEdit(tx.QueryRow(ctx, editQuery, in.RequestID, project))
}

func (s *Store) DraftJourneyEdit(ctx context.Context, project, journey string, in JourneyEditInput) (JourneyEdit, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return JourneyEdit{}, err
	}
	defer tx.Rollback(ctx)
	edit, err := makeEdit(ctx, tx, project, journey, nil, in)
	if err != nil {
		return JourneyEdit{}, err
	}
	return edit, tx.Commit(ctx)
}

const editQuery = `SELECT id,journey_id,COALESCE(task_id,''),base_url,state,COALESCE(version,0),COALESCE(run_id,''),created_at,document,
    CASE WHEN state='revised' THEN COALESCE((SELECT child.id FROM journey_edits child
      WHERE child.journey_id=e.journey_id AND child.project_id=e.project_id AND child.document->>'parent'=e.id),'') ELSE '' END
    FROM journey_edits e WHERE id=$1 AND project_id=$2`

func scanJourneyEdit(row rowScanner) (JourneyEdit, error) {
	var e JourneyEdit
	err := row.Scan(&e.ID, &e.JourneyID, &e.TaskID, &e.Target, &e.State, &e.Version, &e.RunID, &e.CreatedAt, &e.Document, &e.RevisedBy)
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
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return JourneyEdit{}, err
	}
	defer tx.Rollback(ctx)
	e, err := scanJourneyEdit(tx.QueryRow(ctx, editQuery, id, project))
	if err != nil || e.State != "draft" {
		return e, err
	}
	h, err := currentJourney(ctx, tx, project, e.JourneyID, false)
	if err != nil {
		return JourneyEdit{}, err
	}
	e.Stale = h.Base != e.Document.Base
	return e, nil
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

// Authorize credential destinations independently of the model and the UI.
// A worker-local name is not itself permission to use it. Temporary credentials
// may also come from an installed profile scoped to this particular run.
func validateEditCredentials(ctx context.Context, tx pgx.Tx, project, target string, before, after []JourneyCheck, profiles []FixtureProfile) error {
	var access []Step
	readAccess := false
	for _, check := range after {
		var prior []Step
		for _, old := range before {
			if old.Key == check.Key {
				prior = old.Steps
				break
			}
		}
		var temporary []string
		if first := check.Steps[0]; first.Action == "prepare_fixture" {
			for _, p := range profiles {
				if p.ID == *first.Value && p.Available(project, target) {
					temporary = p.SecretRefs
					break
				}
			}
		}
		for _, step := range check.Steps {
			if step.SecretEnv == nil || slices.Contains(temporary, *step.SecretEnv) {
				continue
			}
			sameField := step.Equal
			if slices.ContainsFunc(prior, sameField) {
				continue
			}
			if !readAccess {
				err := tx.QueryRow(ctx, `SELECT d.setup_scenario->'steps' FROM verified_app_access a
					JOIN discoveries d ON d.id=a.discovery_id AND d.project_id=a.project_id
					WHERE a.project_id=$1 AND d.base_url=$2 AND d.status='completed'`, project, target).Scan(&access)
				if err != nil && !errors.Is(err, pgx.ErrNoRows) {
					return err
				}
				readAccess = true
			}
			if !slices.ContainsFunc(access, sameField) {
				return fmt.Errorf("%w: use the approved sign-in fields or an available temporary account", ErrInvalid)
			}
		}
	}
	return nil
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
	if err = validateEditedChecks(h.Current.Checks, nil, checks, true); err != nil {
		return empty, err
	}
	for _, c := range checks {
		if missing := missingJourneyFixtures([]ScenarioInput{c.ScenarioInput}, project, target, profiles); len(missing) > 0 {
			return empty, fmt.Errorf("%w: %s", ErrInvalid, missing[0])
		}
	}
	if err = validateEditCredentials(ctx, tx, project, target, h.Current.Checks, checks, profiles); err != nil {
		return empty, err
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
	var owned []string
	if err = tx.QueryRow(ctx, `SELECT ARRAY(SELECT id FROM scenarios WHERE project_id=$1 AND journey_id=$2 AND id=ANY($3))`,
		project, e.JourneyID, checkIDs(h.Current.Checks)).Scan(&owned); err != nil {
		return empty, err
	}
	var retiring []string
	for _, old := range h.Current.Checks {
		if !slices.Contains(owned, old.ID) {
			continue
		}
		if slices.ContainsFunc(e.Changes.Checks, func(c CheckChange) bool { return c.Key == old.Key }) {
			retiring = append(retiring, old.ID)
			continue
		}
		i := slices.IndexFunc(checks, func(c JourneyCheck) bool { return old.Key == c.Key })
		if i >= 0 {
			checks[i].ID = old.ID
			checks[i].Approved = true
		}
	}
	if err = preserveSavedSelections(ctx, tx, project, e.JourneyID, target, retiring); err != nil {
		return empty, err
	}
	if len(retiring) > 0 {
		if _, err = tx.Exec(ctx, `UPDATE scenarios SET superseded=true WHERE project_id=$1 AND journey_id=$2 AND id=ANY($3)`, project, e.JourneyID, retiring); err != nil {
			return empty, err
		}
	}
	for i := range checks {
		if checks[i].ID == "" {
			if err = insertEditedCheck(ctx, tx, project, e.JourneyID, target, &checks[i]); err != nil {
				return empty, err
			}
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
		// Keep the run in the same conversation so a follow-up question
		// refers to the result that was just approved.
		_, err = tx.Exec(ctx, `UPDATE chat_turns SET run_id=$3,saved_journey_id=$4
			WHERE project_id=$1 AND proposal->'edit'->>'draft_id'=$2 AND COALESCE(task_id,'')=$5`, project, e.ID, e.RunID, e.JourneyID, e.TaskID)
		if err != nil {
			return empty, err
		}
	}
	e.State = "approved"
	if _, err = tx.Exec(ctx, `UPDATE journey_edits SET state='approved',version=$2,run_id=NULLIF($3,'') WHERE id=$1`, id, e.Version, e.RunID); err != nil {
		return empty, err
	}
	return e, tx.Commit(ctx)
}

// The chat keeps a small, durable receipt. The executable draft, previous
// inputs and review data stay out of conversation context sent to the model.
type EditReceipt struct {
	JourneyID string          `json:"journey_id,omitempty"`
	Name      string          `json:"name,omitempty"`
	DraftID   string          `json:"draft_id,omitempty"`
	Parent    string          `json:"parent,omitempty"`
	Choices   []JourneyChoice `json:"choices,omitempty"`
	Tools     []string        `json:"tools"`
}

// Follow-ups can refer to an earlier page of the same conversation. Never
// accept a turn from a different project or task as model context.
func (s *Store) EditQuestion(ctx context.Context, project, task, id string) (ChatTurn, error) {
	turn, err := scanChatTurn(s.db.QueryRow(ctx, `SELECT `+chatColumns+` FROM chat_turns WHERE id=$1 AND project_id=$2
		AND COALESCE(task_id,'')=$3 AND status='completed' AND jsonb_typeof(proposal->'edit')='object'`, id, project, task))
	if errors.Is(err, pgx.ErrNoRows) {
		return ChatTurn{}, ErrNotFound
	}
	return turn, err
}

func (s *Store) FinishJourneyEdit(ctx context.Context, project string, turn ChatTurn, reply string, p Proposal, in *JourneyEditInput) (ChatTurn, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return ChatTurn{}, err
	}
	defer tx.Rollback(ctx)
	if in != nil {
		in.RequestID = turn.ID
		saved, err := makeEdit(ctx, tx, project, p.Edit.JourneyID, &turn, *in)
		if err != nil {
			return ChatTurn{}, err
		}
		p.Edit.DraftID = saved.ID
	}
	completed, err := scanChatTurn(tx.QueryRow(ctx, `UPDATE chat_turns SET status='completed',reply=$3,proposal=$4
        WHERE project_id=$1 AND id=$2 AND COALESCE(task_id,'')=$5 AND status='pending' RETURNING `+chatColumns, project, turn.ID, reply, p, turn.TaskID))
	if errors.Is(err, pgx.ErrNoRows) {
		return ChatTurn{}, ErrConflict
	}
	if err != nil {
		return ChatTurn{}, err
	}
	return completed, tx.Commit(ctx)
}

type PriorJourneyResult struct {
	Check      string    `json:"check"`
	Status     string    `json:"status"`
	FinishedAt time.Time `json:"finished_at"`
	FailedStep int       `json:"failed_step,omitempty"`
	Version    int       `json:"version,omitempty"`
	Review     string    `json:"review,omitempty"`
	Findings   []string  `json:"screen_findings,omitempty"`
}

// Read just the setup names for the active project and deployment. The
// browser inputs of unrelated checks are never part of the model context.
func (s *Store) ApprovedSetupIDs(ctx context.Context, project, target string) ([]string, error) {
	var ids []string
	err := s.db.QueryRow(ctx, `SELECT ARRAY(
		SELECT DISTINCT s.steps->0->>'value' FROM scenarios s
		WHERE s.project_id=$1 AND s.approved AND NOT s.access_only AND NOT s.superseded
			AND s.steps->0->>'action'='prepare_fixture' AND s.steps->0->>'value' IS NOT NULL
			AND (s.edit_target IS NULL OR s.edit_target=$2)
			AND (s.task_id IS NULL OR EXISTS(SELECT FROM task_approvals a
				WHERE a.task_id=s.task_id AND a.scenario_ids ? s.id AND a.base_url=$2))
		ORDER BY 1)`, project, target).Scan(&ids)
	return ids, err
}

// Share only the recorded outcome and relevant review summaries. Raw worker
// messages, screenshots, entered values and private review notes stay local.
func (s *Store) JourneyResults(ctx context.Context, project string, h JourneyHistory) ([]PriorJourneyResult, error) {
	rows, err := s.db.Query(ctx, `WITH recent AS (
        SELECT id,finished_at,results,scenarios FROM runs WHERE project_id=$1 AND base_url=$2 AND finished_at IS NOT NULL
        ORDER BY finished_at DESC LIMIT 100
    ) SELECT sc->>'name',result->>'status',finished_at,COALESCE((
        SELECT ord::int FROM jsonb_array_elements(NULLIF(result->'step_results','null'::jsonb)) WITH ORDINALITY step(row,ord)
        WHERE row->>'status' IN ('failed','blocked','error') ORDER BY ord LIMIT 1),0),
        COALESCE((sc->>'journey_version')::int,0),COALESCE(f.status,''),
        ARRAY(SELECT DISTINCT concat('Step ',capture->>'step',' · ',finding->>'category',' · ',finding->>'priority',' · ',left(finding->>'title',160))
           FROM (SELECT screen_ids,findings FROM screen_reviews WHERE run_id=recent.id AND status='completed'
                 ORDER BY created_at DESC LIMIT 1) review
           CROSS JOIN LATERAL jsonb_array_elements(review.findings) finding
           JOIN LATERAL jsonb_array_elements(NULLIF(result->'review_screens','null'::jsonb)) capture
             ON capture->>'sha256'=review.screen_ids[(finding->>'screen')::int]
           ORDER BY 1 LIMIT 4)
        FROM recent CROSS JOIN LATERAL jsonb_array_elements(scenarios) sc
        JOIN LATERAL jsonb_array_elements(results) result ON result->>'scenario_id'=sc->>'id'
        LEFT JOIN finding_reviews f ON f.run_id=recent.id AND f.scenario_id=sc->>'id'
        WHERE sc->>'journey_id'=$3 OR (sc->>'id')=ANY($4)
        ORDER BY finished_at DESC LIMIT 12`, project, h.Target, h.JourneyID, checkIDs(h.Current.Checks))
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[PriorJourneyResult])
}

// Validate the candidate before closing the model turn. New identities are
// allocated only when storing the proposal.
func ValidateEditProposal(before, source, after []JourneyCheck) error {
	return validateEditedChecks(before, source, slices.Clone(after), false)
}
