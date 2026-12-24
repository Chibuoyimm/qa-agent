package qa

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type Journey struct {
	Version      int          `json:"version,omitempty"`
	PendingEdits int          `json:"pending_edits,omitempty"`
	SavedState   string       `json:"saved_state,omitempty"`
	SavedPlan    *JourneyPlan `json:"saved_plan,omitempty"`
	ID           string       `json:"id"`
	ProjectID    string       `json:"project_id"`
	Name         string       `json:"name"`
	CreatedAt    time.Time    `json:"created_at"`
}
type TaskApproval struct {
	TurnID      string   `json:"turn_id"`
	ScenarioIDs []string `json:"scenario_ids"`
}
type TestingTask struct {
	LatestAction string         `json:"latest_action,omitempty"`
	UpdatedAt    time.Time      `json:"updated_at,omitzero"`
	ID           string         `json:"id"`
	ProjectID    string         `json:"project_id"`
	JourneyID    string         `json:"journey_id"`
	Title        string         `json:"title"`
	Request      string         `json:"request"`
	DiscoveryID  string         `json:"discovery_id,omitempty"`
	CreatedAt    time.Time      `json:"created_at"`
	Approvals    []TaskApproval `json:"approvals"`
}
type TaskInput struct {
	ProjectWide bool   `json:"project_wide,omitempty"`
	RequestID   string `json:"request_id"`
	Prompt      string `json:"prompt"`
	Title       string `json:"title"`
	JourneyID   string `json:"journey_id,omitempty"`
	JourneyName string `json:"journey_name,omitempty"`
}

const taskColumns = `id,project_id,COALESCE(journey_id,''),title,request,COALESCE(discovery_id,''),created_at`

func scanTask(row rowScanner) (TestingTask, error) {
	t := TestingTask{Approvals: []TaskApproval{}}
	err := row.Scan(&t.ID, &t.ProjectID, &t.JourneyID, &t.Title, &t.Request, &t.DiscoveryID, &t.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return t, ErrNotFound
	}
	return t, err
}
func (s *Store) CreateJourney(ctx context.Context, projectID, name string) (Journey, error) {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > 200 {
		return Journey{}, fmt.Errorf("%w: journey name must be 1–200 bytes", ErrInvalid)
	}
	if _, err := s.GetProject(ctx, projectID); err != nil {
		return Journey{}, err
	}
	id, err := newID()
	if err != nil {
		return Journey{}, err
	}
	var j Journey
	err = s.db.QueryRow(ctx, `INSERT INTO journeys(id,project_id,name) VALUES($1,$2,$3) ON CONFLICT(project_id,lower(name)) DO UPDATE SET name=journeys.name RETURNING id,project_id,name,created_at`, id, projectID, name).Scan(&j.ID, &j.ProjectID, &j.Name, &j.CreatedAt)
	return j, err
}
func (s *Store) ListJourneys(ctx context.Context, projectID string) ([]Journey, error) {
	if _, err := s.GetProject(ctx, projectID); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(ctx, `SELECT j.id,j.project_id,j.name,j.created_at,j.saved_plan,
 CASE WHEN v.version IS NOT NULL THEN 'approved' WHEN j.saved_plan IS NULL THEN ''
 WHEN rev.id IS NULL AND j.saved_plan->>'item' LIKE 'setup:%' THEN 'setup'
 WHEN rev.id IS NOT NULL AND COALESCE(jsonb_array_length(NULLIF(rev.proposal->'scenarios','null'::jsonb)),0)=0 THEN 'setup'
 WHEN EXISTS (
 SELECT 1 FROM task_approvals a JOIN chat_turns c ON c.id=a.turn_id
 WHERE c.project_id=j.project_id AND a.base_url=p.base_url AND (
 (rev.id IS NULL AND c.id=j.saved_plan->>'turn_id' AND split_part(j.saved_plan->>'item',':',2)::int=ANY(a.draft_indices))
 OR (c.proposal->>'saved_flow_id'=j.id AND c.proposal->>'flow_version'=COALESCE(rev.id,j.saved_plan->>'turn_id'))
 )) THEN 'approved' ELSE 'review' END,COALESCE(v.version,0),
 (SELECT count(*) FROM journey_edits d WHERE d.journey_id=j.id AND d.base_url=p.base_url AND d.state='draft')
 FROM journeys j JOIN projects p ON p.id=j.project_id
 LEFT JOIN LATERAL (SELECT version FROM journey_versions jv WHERE jv.journey_id=j.id AND jv.base_url=p.base_url ORDER BY version DESC LIMIT 1) v ON true
 LEFT JOIN LATERAL (SELECT id,proposal FROM chat_turns WHERE project_id=j.project_id AND proposal->>'saved_flow_id'=j.id
 AND proposal->>'flow_version'=id AND status='completed' ORDER BY sequence DESC LIMIT 1) rev ON j.saved_plan IS NOT NULL
 WHERE j.project_id=$1 ORDER BY j.created_at,j.id`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Journey{}
	for rows.Next() {
		var j Journey
		if err := rows.Scan(&j.ID, &j.ProjectID, &j.Name, &j.CreatedAt, &j.SavedPlan, &j.SavedState, &j.Version, &j.PendingEdits); err != nil {
			return nil, err
		}
		list = append(list, j)
	}
	return list, rows.Err()
}
func (s *Store) CreateTask(ctx context.Context, projectID string, in TaskInput) (TestingTask, error) {
	if err := ValidateChatRequest(in.RequestID, in.Prompt); err != nil {
		return TestingTask{}, err
	}
	in.Title = strings.TrimSpace(in.Title)
	in.JourneyName = strings.TrimSpace(in.JourneyName)
	hasJourney := in.JourneyID != "" || in.JourneyName != ""
	if in.Title == "" || len(in.Title) > 200 || len(in.JourneyName) > 200 || hasJourney == in.ProjectWide || (in.JourneyID != "" && in.JourneyName != "") {
		return TestingTask{}, fmt.Errorf("%w: provide a title and either a journey or project-wide scope", ErrInvalid)
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return TestingTask{}, err
	}
	sum := sha256.Sum256(raw)
	fingerprint := hex.EncodeToString(sum[:])
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return TestingTask{}, err
	}
	defer tx.Rollback(ctx)
	var exists string
	if err := tx.QueryRow(ctx, `SELECT id FROM projects WHERE id=$1 FOR UPDATE`, projectID).Scan(&exists); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return TestingTask{}, ErrNotFound
		}
		return TestingTask{}, err
	}
	var previous string
	err = tx.QueryRow(ctx, `SELECT request_sha256 FROM testing_tasks WHERE id=$1 AND project_id=$2`, in.RequestID, projectID).Scan(&previous)
	if err == nil {
		if previous != fingerprint {
			return TestingTask{}, ErrConflict
		}
		return scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM testing_tasks WHERE id=$1`, in.RequestID))
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return TestingTask{}, err
	}
	journeyID := in.JourneyID
	if journeyID != "" {
		if err := tx.QueryRow(ctx, `SELECT id FROM journeys WHERE id=$1 AND project_id=$2`, journeyID, projectID).Scan(&exists); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return TestingTask{}, ErrInvalid
			}
			return TestingTask{}, err
		}
	} else if !in.ProjectWide {
		id, err := newID()
		if err != nil {
			return TestingTask{}, err
		}
		if err := tx.QueryRow(ctx, `INSERT INTO journeys(id,project_id,name) VALUES($1,$2,$3) ON CONFLICT(project_id,lower(name)) DO UPDATE SET name=journeys.name RETURNING id`, id, projectID, in.JourneyName).Scan(&journeyID); err != nil {
			return TestingTask{}, err
		}
	}
	task, err := scanTask(tx.QueryRow(ctx, `INSERT INTO testing_tasks(id,project_id,journey_id,title,request,request_sha256) VALUES($1,$2,NULLIF($3,''),$4,$5,$6) RETURNING `+taskColumns, in.RequestID, projectID, journeyID, in.Title, in.Prompt, fingerprint))
	if err != nil {
		return TestingTask{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return TestingTask{}, err
	}
	return task, nil
}
func (s *Store) ListTasks(ctx context.Context, projectID string, forRunHistory bool) ([]TestingTask, error) {
	if _, err := s.GetProject(ctx, projectID); err != nil {
		return nil, err
	}
	query := `SELECT t.id,t.project_id,COALESCE(t.journey_id,''),t.title,t.request,COALESCE(t.discovery_id,''),t.created_at,
  COALESCE(latest.created_at,t.created_at),COALESCE(latest.next,'draft')
  FROM testing_tasks t LEFT JOIN LATERAL (
    SELECT c.created_at,CASE
    WHEN c.status='pending' THEN 'planning' WHEN c.status='error' THEN 'retry'
    WHEN c.run_id IS NOT NULL THEN 'result'
    WHEN c.proposal->'edit' IS NOT NULL THEN COALESCE((SELECT CASE WHEN d.state='draft' THEN 'edit' WHEN d.run_id IS NOT NULL THEN 'result'
      WHEN d.state='approved' THEN 'saved' WHEN d.state='discarded' THEN 'discarded' ELSE 'revised' END FROM journey_edits d
      WHERE d.id=c.proposal->'edit'->>'draft_id' AND d.project_id=c.project_id),'answer')
    WHEN c.journey_setup IS NOT NULL THEN 'setup'
    WHEN jsonb_array_length(NULLIF(c.proposal->'questions','null'::jsonb))>0 THEN 'answer'
    WHEN jsonb_array_length(NULLIF(c.proposal->'scenarios','null'::jsonb))>0 THEN 'review'
    ELSE 'setup' END AS next
    FROM chat_turns c WHERE c.project_id=t.project_id AND c.task_id=t.id
    AND (c.status<>'completed' OR c.run_id IS NOT NULL OR c.journey_setup IS NOT NULL OR c.proposal IS NOT NULL)
    ORDER BY c.sequence DESC LIMIT 1
  ) latest ON true WHERE t.project_id=$1`
	if forRunHistory {
		query += ` AND t.id IN (SELECT task_id FROM runs WHERE project_id=$1 ORDER BY created_at DESC,id DESC LIMIT 100)`
	}
	rows, err := s.db.Query(ctx, query+` ORDER BY COALESCE(latest.created_at,t.created_at) DESC,t.id DESC LIMIT 100`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []TestingTask{}
	for rows.Next() {
		t := TestingTask{Approvals: []TaskApproval{}}
		err := rows.Scan(&t.ID, &t.ProjectID, &t.JourneyID, &t.Title, &t.Request, &t.DiscoveryID, &t.CreatedAt, &t.UpdatedAt, &t.LatestAction)
		if err != nil {
			return nil, err
		}
		list = append(list, t)
	}
	return list, rows.Err()
}
func (s *Store) GetTask(ctx context.Context, projectID, id string) (TestingTask, error) {
	t, err := scanTask(s.db.QueryRow(ctx, `SELECT `+taskColumns+` FROM testing_tasks WHERE id=$1 AND project_id=$2`, id, projectID))
	if err != nil {
		return t, err
	}
	rows, err := s.db.Query(ctx, `SELECT turn_id,scenario_ids FROM task_approvals WHERE task_id=$1 ORDER BY created_at`, id)
	if err != nil {
		return t, err
	}
	defer rows.Close()
	for rows.Next() {
		var a TaskApproval
		var raw []byte
		if err := rows.Scan(&a.TurnID, &raw); err != nil {
			return t, err
		}
		if err := json.Unmarshal(raw, &a.ScenarioIDs); err != nil {
			return t, err
		}
		t.Approvals = append(t.Approvals, a)
	}
	return t, rows.Err()
}

type TaskDiscoveryInput struct {
	DiscoveryInput
	Refresh bool `json:"refresh"`
}

func (s *Store) DiscoverTask(ctx context.Context, projectID, id string, in TaskDiscoveryInput) (Discovery, error) {
	if !SafeDiscoveryPath(in.StartPath) || in.MaxPages < 1 || in.MaxPages > 5 {
		return Discovery{}, fmt.Errorf("%w: choose a start path and 1–5 pages", ErrInvalid)
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return Discovery{}, err
	}
	defer tx.Rollback(ctx)
	task, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM testing_tasks WHERE id=$1 AND project_id=$2 FOR UPDATE`, id, projectID))
	if err != nil {
		return Discovery{}, err
	}
	if task.DiscoveryID != "" {
		previous, err := scanDiscovery(tx.QueryRow(ctx, `SELECT `+discoveryColumns+` FROM discoveries WHERE id=$1`, task.DiscoveryID))
		if err != nil {
			return Discovery{}, err
		}
		if !in.Refresh || previous.Status == "queued" || previous.Status == "running" {
			return previous, nil
		}
	}
	var baseURL string
	if err := tx.QueryRow(ctx, `SELECT base_url FROM projects WHERE id=$1`, projectID).Scan(&baseURL); err != nil {
		return Discovery{}, err
	}
	var setup []byte
	if in.SetupScenarioID != "" {
		var scenario Scenario
		var raw []byte
		err := tx.QueryRow(ctx, `SELECT id,project_id,name,description,expected_outcome,approved,steps,created_at FROM scenarios WHERE id=$1 AND project_id=$2 AND NOT superseded AND (edit_target IS NULL OR edit_target=$3)`, in.SetupScenarioID, projectID, baseURL).Scan(&scenario.ID, &scenario.ProjectID, &scenario.Name, &scenario.Description, &scenario.ExpectedOutcome, &scenario.Approved, &raw, &scenario.CreatedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return Discovery{}, ErrInvalid
		}
		if err != nil {
			return Discovery{}, err
		}
		if !scenario.Approved {
			return Discovery{}, fmt.Errorf("%w: test access setup must be approved", ErrInvalid)
		}
		if err := json.Unmarshal(raw, &scenario.Steps); err != nil {
			return Discovery{}, err
		}
		if err := ValidateAccessSteps(scenario.Steps); err != nil {
			return Discovery{}, err
		}
		setup, err = json.Marshal(scenario)
		if err != nil {
			return Discovery{}, err
		}
	}
	discoveryID, err := newID()
	if err != nil {
		return Discovery{}, err
	}
	discovery, err := scanDiscovery(tx.QueryRow(ctx, `INSERT INTO discoveries(id,project_id,base_url,start_path,max_pages,setup_scenario,status) VALUES($1,$2,$3,$4,$5,$6,'queued') RETURNING `+discoveryColumns, discoveryID, projectID, baseURL, in.StartPath, in.MaxPages, setup))
	if err != nil {
		return Discovery{}, err
	}
	if _, err := tx.Exec(ctx, `UPDATE testing_tasks SET discovery_id=$2 WHERE id=$1`, id, discoveryID); err != nil {
		return Discovery{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Discovery{}, err
	}
	return discovery, nil
}

type assertionKey struct {
	action, target, value, path, pointer, reference, actor string
	locator                                                ElementLocator
}

func assertionKeys(steps []Step) []assertionKey {
	keys := []assertionKey{}
	actor := ""
	for _, step := range steps {
		if step.Action == "use_actor" && step.Value != nil {
			actor = *step.Value
		}
		if !strings.HasPrefix(step.Action, "assert_") {
			continue
		}
		key := assertionKey{action: step.Action, target: step.TestID, path: step.Path, pointer: step.JSONPointer, reference: step.ValueRef, actor: actor}
		if step.Locator != nil {
			key.locator = *step.Locator
		}
		if step.Value != nil {
			key.value = *step.Value
		}
		keys = append(keys, key)
	}
	return keys
}

type ReviewedDraft struct {
	Index int `json:"index"`
	ScenarioInput
}
type TaskApprovalInput struct {
	FixtureProfiles []FixtureProfile `json:"-"`
	BaseURL         string           `json:"base_url,omitempty"`
	TurnID          string           `json:"turn_id"`
	Drafts          []ReviewedDraft  `json:"drafts"`
}

func (s *Store) ApproveTask(ctx context.Context, projectID, taskID string, in TaskApprovalInput) (TaskApproval, error) {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return TaskApproval{}, err
	}
	defer tx.Rollback(ctx)
	approval, err := s.approveTaskTx(ctx, tx, projectID, taskID, in)
	if err != nil {
		return TaskApproval{}, err
	}
	return approval, tx.Commit(ctx)
}

func (s *Store) approveTaskTx(ctx context.Context, tx pgx.Tx, projectID, taskID string, in TaskApprovalInput) (TaskApproval, error) {
	if len(in.Drafts) == 0 || len(in.Drafts) > 50 {
		return TaskApproval{}, fmt.Errorf("%w: review 1–50 checks", ErrInvalid)
	}
	seen := map[int]bool{}
	for i := range in.Drafts {
		d := &in.Drafts[i]
		if d.Index < 0 || seen[d.Index] {
			return TaskApproval{}, ErrInvalid
		}
		seen[d.Index] = true
		d.Approved = true
		var err error
		d.ScenarioInput, err = ValidateScenario(d.ScenarioInput)
		if err != nil {
			return TaskApproval{}, err
		}
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return TaskApproval{}, err
	}
	sum := sha256.Sum256(raw)
	fingerprint := hex.EncodeToString(sum[:])
	task, err := scanTask(tx.QueryRow(ctx, `SELECT `+taskColumns+` FROM testing_tasks WHERE id=$1 AND project_id=$2 FOR UPDATE`, taskID, projectID))
	if err != nil {
		return TaskApproval{}, err
	}
	var previous string
	var idsRaw []byte
	err = tx.QueryRow(ctx, `SELECT input_sha256,scenario_ids FROM task_approvals WHERE task_id=$1 AND turn_id=$2`, taskID, in.TurnID).Scan(&previous, &idsRaw)
	if err == nil {
		if previous != fingerprint {
			return TaskApproval{}, ErrConflict
		}
		approval := TaskApproval{TurnID: in.TurnID}
		err = json.Unmarshal(idsRaw, &approval.ScenarioIDs)
		return approval, err
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return TaskApproval{}, err
	}
	turn, err := scanChatTurn(tx.QueryRow(ctx, `SELECT `+chatColumns+` FROM chat_turns WHERE id=$1 AND project_id=$2 AND task_id=$3`, in.TurnID, projectID, taskID))
	if errors.Is(err, pgx.ErrNoRows) {
		return TaskApproval{}, ErrNotFound
	}
	if err != nil {
		return TaskApproval{}, err
	}
	if turn.Status != "completed" || turn.Proposal == nil {
		return TaskApproval{}, ErrConflict
	}
	target := in.BaseURL
	if target == "" {
		if err := tx.QueryRow(ctx, "SELECT base_url FROM projects WHERE id=$1", projectID).Scan(&target); err != nil {
			return TaskApproval{}, err
		}
	}
	checkedTarget, err := ValidateProject(ProjectInput{Name: "Plan approval", BaseURL: target}, s.allowed)
	if err != nil {
		return TaskApproval{}, err
	}
	journeyID := task.JourneyID
	if turn.Proposal.SavedFlowID != "" {
		journeyID = turn.Proposal.SavedFlowID
	}
	if journeyID != "" {
		var owner string
		if err := tx.QueryRow(ctx, "SELECT project_id FROM journeys WHERE id=$1 AND project_id=$2 FOR UPDATE", journeyID, projectID).Scan(&owner); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return TaskApproval{}, ErrNotFound
			}
			return TaskApproval{}, err
		}
	}
	additions := map[string][]JourneyCheck{}
	indices := make([]int32, 0, len(in.Drafts))
	approval := TaskApproval{TurnID: in.TurnID, ScenarioIDs: []string{}}
	for _, draft := range in.Drafts {
		if draft.Index >= len(turn.Proposal.Scenarios) {
			return TaskApproval{}, ErrInvalid
		}
		if missing := missingJourneyFixtures([]ScenarioInput{draft.ScenarioInput}, projectID, checkedTarget.BaseURL, in.FixtureProfiles); len(missing) > 0 {
			return TaskApproval{}, fmt.Errorf("%w: check %d needs a test data profile available for this project and target", ErrInvalid, draft.Index+1)
		}
		original := turn.Proposal.Scenarios[draft.Index]
		if draft.ExpectedOutcome != original.ExpectedOutcome && slices.Equal(assertionKeys(draft.Steps), assertionKeys(original.Steps)) {
			return TaskApproval{}, fmt.Errorf("%w: the expected outcome changed but the assertions did not; revise the test plan before approving", ErrInvalid)
		}
		id, err := newID()
		if err != nil {
			return TaskApproval{}, err
		}
		steps, err := json.Marshal(draft.Steps)
		if err != nil {
			return TaskApproval{}, err
		}
		// A broad request is a container for journeys, never a journey itself.
		group := journeyID
		if group == "" {
			group, err = newID()
			if err != nil {
				return TaskApproval{}, err
			}
			if err := tx.QueryRow(ctx, `INSERT INTO journeys(id,project_id,name) VALUES($1,$2,$3)
				ON CONFLICT(project_id,lower(name)) DO UPDATE SET name=journeys.name RETURNING id`, group, projectID, original.Name).Scan(&group); err != nil {
				return TaskApproval{}, err
			}
		}
		_, err = tx.Exec(ctx, `INSERT INTO scenarios(id,project_id,name,description,expected_outcome,approved,steps,journey_id,task_id) VALUES($1,$2,$3,$4,$5,true,$6,$7,$8)`, id, projectID, draft.Name, draft.Description, draft.ExpectedOutcome, steps, group, taskID)
		if err != nil {
			return TaskApproval{}, err
		}
		additions[group] = append(additions[group], JourneyCheck{Key: id, ID: id, ScenarioInput: draft.ScenarioInput})
		indices = append(indices, int32(draft.Index))
		approval.ScenarioIDs = append(approval.ScenarioIDs, id)
	}
	for group, checks := range additions {
		if err := appendToVersion(ctx, tx, group, checkedTarget.BaseURL, checks); err != nil {
			return TaskApproval{}, err
		}
	}
	idsRaw, err = json.Marshal(approval.ScenarioIDs)
	if err != nil {
		return TaskApproval{}, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO task_approvals(task_id,turn_id,input_sha256,scenario_ids,base_url,draft_indices) VALUES($1,$2,$3,$4,$5,$6)`, taskID, in.TurnID, fingerprint, idsRaw, checkedTarget.BaseURL, indices); err != nil {
		return TaskApproval{}, err
	}
	return approval, nil
}

type CoverageVerification struct {
	RunID      string    `json:"run_id"`
	BaseURL    string    `json:"base_url"`
	FinishedAt time.Time `json:"finished_at"`
	Status     string    `json:"status"`
}
type CoverageCheck struct {
	SavedJourneyIDs []string              `json:"saved_journey_ids,omitempty"`
	LastVerified    *CoverageVerification `json:"last_verified,omitempty"`
	RunStatus       string                `json:"run_status"`
	Scenario        Scenario              `json:"scenario"`
	Result          ScenarioResult        `json:"result"`
	RunID           string                `json:"run_id"`
	BaseURL         string                `json:"base_url"`
	FinishedAt      time.Time             `json:"finished_at"`
}
type Coverage struct {
	Plans     []PlanScope     `json:"plans,omitempty"`
	Targets   []string        `json:"targets"`
	Journeys  []Journey       `json:"journeys"`
	Checks    []CoverageCheck `json:"checks"`
	Scenarios []Scenario      `json:"scenarios"`
}

func (s *Store) Coverage(ctx context.Context, projectID string) (Coverage, error) {
	return s.CoverageForTarget(ctx, projectID, "")
}

func (s *Store) CoverageForTarget(ctx context.Context, projectID, target string) (Coverage, error) {
	journeys, err := s.ListJourneys(ctx, projectID)
	if err != nil {
		return Coverage{}, err
	}
	scenarios, err := s.ListScenarios(ctx, projectID)
	if err != nil {
		return Coverage{}, err
	}
	if err := s.expireLeases(ctx); err != nil {
		return Coverage{}, err
	}
	var targets []string
	if err := s.db.QueryRow(ctx, `SELECT ARRAY(SELECT DISTINCT base_url FROM runs WHERE project_id=$1 ORDER BY base_url)`, projectID).Scan(&targets); err != nil {
		return Coverage{}, err
	}
	rows, err := s.db.Query(ctx, `WITH attempts AS (
 SELECT r.id,r.base_url,r.status,r.created_at,COALESCE(r.finished_at,r.created_at) AS finished_at,r.scenarios,result,result->>'scenario_id' AS scenario_id,receipt.saved_journey_id
 FROM runs r CROSS JOIN LATERAL jsonb_array_elements(r.results) result
 LEFT JOIN chat_turns receipt ON receipt.run_id=r.id AND receipt.saved_journey_id IS NOT NULL
 WHERE r.project_id=$1 AND ($2='' OR r.base_url=$2) AND r.status NOT IN ('queued','running')
 ), latest AS (
 SELECT DISTINCT ON (scenario_id) * FROM attempts ORDER BY scenario_id,created_at DESC,id DESC
 ), verified AS (
 SELECT DISTINCT ON (scenario_id) scenario_id,jsonb_build_object('run_id',id,'base_url',base_url,'finished_at',finished_at,'status',result->>'status') AS proof
 FROM attempts WHERE result->>'status' IN ('passed','failed') ORDER BY scenario_id,created_at DESC,id DESC
 ), named AS (
 SELECT scenario_id,array_agg(DISTINCT saved_journey_id) AS journeys FROM attempts WHERE saved_journey_id IS NOT NULL GROUP BY scenario_id
 ) SELECT snapshot,l.result,l.id,l.base_url,l.finished_at,l.status,v.proof,n.journeys
 FROM latest l LEFT JOIN verified v USING(scenario_id) LEFT JOIN named n USING(scenario_id)
 CROSS JOIN LATERAL jsonb_array_elements(l.scenarios) snapshot
 WHERE snapshot->>'id'=l.scenario_id AND NOT EXISTS (
 SELECT FROM scenarios s WHERE s.id=l.scenario_id AND (s.superseded OR (s.edit_target IS NOT NULL AND s.edit_target<>(SELECT base_url FROM projects WHERE id=$1)))
 )`, projectID, target)
	if err != nil {
		return Coverage{}, err
	}
	defer rows.Close()
	coverage := Coverage{Targets: targets, Journeys: journeys, Scenarios: scenarios, Checks: []CoverageCheck{}}
	for rows.Next() {
		var c CoverageCheck
		var scenario, result, proof []byte
		if err := rows.Scan(&scenario, &result, &c.RunID, &c.BaseURL, &c.FinishedAt, &c.RunStatus, &proof, &c.SavedJourneyIDs); err != nil {
			return Coverage{}, err
		}
		if err := json.Unmarshal(scenario, &c.Scenario); err != nil {
			return Coverage{}, err
		}
		if err := json.Unmarshal(result, &c.Result); err != nil {
			return Coverage{}, err
		}
		if len(proof) > 0 {
			if err := json.Unmarshal(proof, &c.LastVerified); err != nil {
				return Coverage{}, err
			}
		}
		coverage.Checks = append(coverage.Checks, c)
	}
	if err := rows.Err(); err != nil {
		return Coverage{}, err
	}
	plans, err := s.planRecords(ctx, projectID, nil, target)
	if err != nil {
		return Coverage{}, err
	}
	for _, p := range plans {
		scope := p.scope(nil)
		if len(scope.NeedsSetup)+len(scope.Omitted)+len(scope.AwaitingReview) > 0 || scope.UnknownSelection {
			scope.Sources = nil
			coverage.Plans = append(coverage.Plans, scope)
		}
	}
	return coverage, nil
}

// Assigning a journey changes organization, never a frozen run definition.
func (s *Store) AssignJourney(ctx context.Context, projectID, scenarioID, journeyID string) error {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var target string
	err = tx.QueryRow(ctx, `SELECT p.base_url FROM projects p JOIN journeys j ON j.project_id=p.id WHERE p.id=$1 AND j.id=$2 FOR UPDATE OF p,j`, projectID, journeyID).Scan(&target)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	var previous string
	var approved bool
	err = tx.QueryRow(ctx, `SELECT COALESCE(journey_id,''),approved FROM scenarios WHERE id=$1 AND project_id=$2 AND NOT access_only AND NOT superseded FOR UPDATE`, scenarioID, projectID).Scan(&previous, &approved)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if previous == journeyID {
		return nil
	}
	if previous != "" {
		var versioned bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM journey_versions WHERE journey_id=$1)`, previous).Scan(&versioned); err != nil {
			return err
		}
		if versioned {
			return fmt.Errorf("%w: use Edit journey to remove versioned checks", ErrInvalid)
		}
	}
	if _, err = tx.Exec(ctx, `UPDATE scenarios SET journey_id=$2 WHERE id=$1`, scenarioID, journeyID); err != nil {
		return err
	}
	if approved {
		sc, err := approvedRunScenarios(ctx, tx, projectID, []string{scenarioID})
		if err != nil {
			return err
		}
		if err = appendToVersion(ctx, tx, journeyID, target, []JourneyCheck{{Key: scenarioID, ID: scenarioID, ScenarioInput: sc[0].ScenarioInput}}); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
