package qa

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Each approval creates new scenario IDs. These IDs survive a recheck, even
// after another version of the same plan has been approved.
type PlanScope struct {
	ScanOrigin       *JourneyScanOrigin `json:"scan_origin,omitempty"`
	TaskID           string             `json:"task_id"`
	TurnID           string             `json:"turn_id"`
	Title            string             `json:"title"`
	AwaitingReview   []string           `json:"awaiting_review,omitempty"`
	NeedsSetup       []string           `json:"needs_setup"`
	Omitted          []string           `json:"omitted"`
	UnknownSelection bool               `json:"unknown_selection,omitempty"`
	Sources          []PlanSource       `json:"sources,omitempty"`
}

type PlanSource struct {
	Repository string `json:"repository"`
	Ref        string `json:"ref,omitempty"`
	CommitSHA  string `json:"commit_sha,omitempty"`
	Status     string `json:"status,omitempty"`
}

type planRecord struct {
	PlanScope
	names   []string
	indices []int32
	ids     []string
}

func (p planRecord) scope(selected map[string]bool) PlanScope {
	scope := p.PlanScope
	if len(p.indices) != len(p.ids) {
		scope.UnknownSelection = true
		return scope
	}
	included := make([]bool, len(p.names))
	for i, index := range p.indices {
		if index < 0 || int(index) >= len(included) {
			scope.UnknownSelection = true
			return scope
		}
		included[index] = included[index] || selected == nil || selected[p.ids[i]]
	}
	if len(p.ids) == 0 {
		scope.AwaitingReview = p.names
	} else {
		for i, name := range p.names {
			if !included[i] {
				scope.Omitted = append(scope.Omitted, name)
			}
		}
	}
	return scope
}

// For Coverage keep the latest whole-app plan per request, including setup-only
// drafts. Run history instead follows the actual approval, never the latest one.
func (s *Store) planRecords(ctx context.Context, project string, ids []string, target string) ([]planRecord, error) {
	// When a ready item was saved and approved separately, translate the
	// single-item review back to the index in its original whole-app plan.
	const approvals = `WITH reviewed AS (
 SELECT a.scenario_ids,COALESCE(j.saved_plan->>'turn_id',a.turn_id) AS turn_id,
 CASE WHEN j.id IS NULL THEN a.draft_indices
 ELSE ARRAY[split_part(j.saved_plan->>'item',':',2)::int] END AS draft_indices
 FROM task_approvals a JOIN chat_turns r ON r.id=a.turn_id
 LEFT JOIN journeys j ON j.project_id=r.project_id AND j.id=r.proposal->>'saved_flow_id'
 AND j.saved_plan->>'item' LIKE 'ready:%' AND j.saved_plan->>'turn_id'=r.proposal->>'flow_version'
 WHERE r.project_id=$1 AND a.scenario_ids ?| $2::text[]
 ) `
	const fields = `SELECT t.id,c.id,t.title,c.proposal #> '{whole_app,scan_origin}',
 jsonb_path_query_array(c.proposal,'$.whole_app.needs_setup[*].name'),
 jsonb_path_query_array(c.proposal,'$.scenarios[*].name'),
 a.scenario_ids,a.draft_indices,
 (SELECT jsonb_agg(jsonb_build_object('repository',src->>'repository','ref',src->>'ref',
 'commit_sha',COALESCE(src->>'commit_sha',src->>'commit'),'status',src->>'status'))
 FROM jsonb_array_elements(NULLIF(COALESCE(c.proposal #> '{whole_app,sources}',
 c.proposal #> '{resolution,sources}',c.proposal->'repository_snapshots'),'null'::jsonb)) src)
 FROM chat_turns c JOIN testing_tasks t ON t.id=c.task_id AND t.project_id=c.project_id
 `
	query := approvals + fields + ` JOIN reviewed a ON a.turn_id=c.id
 WHERE c.project_id=$1 AND c.status='completed' ORDER BY c.sequence DESC`
	if ids == nil {
		query = fields + ` LEFT JOIN task_approvals a ON a.turn_id=c.id AND a.task_id=t.id
 WHERE c.project_id=$1 AND c.id IN (
    SELECT DISTINCT ON (v.task_id) v.id FROM chat_turns v
    LEFT JOIN task_approvals b ON b.turn_id=v.id
    WHERE v.project_id=$1 AND v.status='completed' AND v.proposal->'whole_app' IS NOT NULL
    AND ($2::text='' OR COALESCE(b.base_url,(SELECT base_url FROM projects WHERE id=$1))=$2 OR EXISTS(
      SELECT 1 FROM runs r WHERE r.project_id=$1 AND r.base_url=$2 AND r.task_id=v.task_id
      AND b.scenario_ids ?| ARRAY(SELECT jsonb_array_elements(r.scenarios)->>'id')
    )) ORDER BY v.task_id,v.sequence DESC
  ) ORDER BY c.sequence DESC`
	}
	var plans []planRecord
	var rows pgx.Rows
	var err error
	if ids == nil {
		rows, err = s.db.Query(ctx, query, project, target)
	} else {
		rows, err = s.db.Query(ctx, query, project, ids)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var p planRecord
		if err := rows.Scan(&p.TaskID, &p.TurnID, &p.Title, &p.ScanOrigin, &p.NeedsSetup, &p.names, &p.ids, &p.indices, &p.Sources); err != nil {
			return nil, err
		}
		// Multiple approvals can reference the same version in one batch.
		if n := len(plans); n > 0 && plans[n-1].TurnID == p.TurnID {
			plans[n-1].ids = append(plans[n-1].ids, p.ids...)
			plans[n-1].indices = append(plans[n-1].indices, p.indices...)
			continue
		}
		plans = append(plans, p)
	}
	return plans, rows.Err()
}

func (s *Store) attachRunContext(ctx context.Context, project string, runs []Run) error {
	var ids []string
	runIDs := make([]string, len(runs))
	for i, run := range runs {
		runIDs[i] = run.ID
		for _, sc := range run.Scenarios {
			ids = append(ids, sc.ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	if err := attachScreenReviews(ctx, s.db, runs, runIDs); err != nil {
		return err
	}
	// A named run can reuse a check from a different journey. Its chat receipt
	// records which saved journey the user actually requested.
	rows, err := s.db.Query(ctx, `SELECT run_id,saved_journey_id FROM chat_turns
 WHERE project_id=$1 AND run_id=ANY($2) AND saved_journey_id IS NOT NULL`, project, runIDs)
	if err != nil {
		return err
	}
	defer rows.Close()
	saved := make(map[string]string)
	for rows.Next() {
		var runID, journeyID string
		if err := rows.Scan(&runID, &journeyID); err != nil {
			return err
		}
		saved[runID] = journeyID
	}
	if err := rows.Err(); err != nil {
		return err
	}
	plans, err := s.planRecords(ctx, project, ids, "")
	if err != nil {
		return err
	}
	for i, run := range runs {
		runs[i].SavedJourneyID = saved[run.ID]
		selected := make(map[string]bool, len(run.Scenarios))
		for _, sc := range run.Scenarios {
			selected[sc.ID] = true
		}
		for _, p := range plans {
			if slices.ContainsFunc(p.ids, func(id string) bool { return selected[id] }) {
				runs[i].Scopes = append(runs[i].Scopes, p.scope(selected))
			}
		}
		runs[i].HistoricalPlanScopes = historicalPlanScopes(runs[i])
	}
	return nil
}

// An omission in a source plan may be included by another plan or a newer
// journey version in the same suite. Only describe gaps as current when the
// run represents that one plan.
func historicalPlanScopes(run Run) bool {
	if len(run.Scopes) != 1 {
		return len(run.Scopes) > 1
	}
	if run.SavedJourneyID != "" {
		return true
	}
	for _, scenario := range run.Scenarios {
		if scenario.JourneyVersion > 0 && scenario.TaskID != run.Scopes[0].TaskID {
			return true
		}
	}
	return false
}

// ExplainRun records the observed evidence, without dispatching a model or worker.
func (s *Store) ExplainRun(ctx context.Context, project, task, id, prompt, runID, fingerprint string) (ChatTurn, error) {
	run, err := s.GetRun(ctx, runID)
	if err != nil {
		return ChatTurn{}, err
	}
	if run.ProjectID != project || task == "" {
		return ChatTurn{}, ErrNotFound
	}
	lines := []string{fmt.Sprintf("Recorded result on %s · %s · %s", run.BaseURL, run.Status, run.CreatedAt.In(time.FixedZone("WAT", 3600)).Format("2 Jan 2006, 15:04 MST"))}
	for _, sc := range run.Scenarios {
		label := "No completed result"
		var notes []UXNote
		for _, r := range run.Results {
			if r.ScenarioID != sc.ID {
				continue
			}
			label = r.Status
			notes = r.UXNotes
			if r.Status == "failed" || r.Status == "error" || r.Status == "blocked" {
				label += " · " + r.Message
				for _, step := range r.StepResults {
					if step.Status == "failed" && step.Observed != "" {
						label += fmt.Sprintf(" · Observed %q", step.Observed)
						break
					}
				}
			}
			break
		}
		name := sc.Name
		if sc.JourneyVersion > 0 {
			name += fmt.Sprintf(" · version %d", sc.JourneyVersion)
		}
		lines = append(lines, name+" — "+label+". Expected outcome · "+sc.ExpectedOutcome)
		for _, note := range notes {
			lines = append(lines, fmt.Sprintf("UX note · Step %d · %s", note.Step, note.summary()))
		}
	}
	if run.HistoricalPlanScopes {
		lines = append(lines, "The original plans are available in Results. Their setup and selection notes describe earlier approvals.")
	} else {
		for _, scope := range run.Scopes {
			if scope.UnknownSelection {
				lines = append(lines, "The original selection was not recorded.")
			}
			if len(scope.NeedsSetup) > 0 {
				lines = append(lines, "Needed setup in the plan · "+strings.Join(scope.NeedsSetup, " · "))
			}
			if len(scope.Omitted) > 0 {
				lines = append(lines, "Outside this run · "+strings.Join(scope.Omitted, " · "))
			}
		}
	}
	// Report the latest attempt's coverage separately from tracked issues.
	if len(run.ScreenReviews) > 0 {
		review := run.ScreenReviews[0]
		reviewed := 0
		for _, label := range review.ScreenLabels {
			if label != "" {
				reviewed++
			}
		}
		switch {
		case review.Status == "pending":
			lines = append(lines, "Screen review in progress.")
		case review.Status != "completed" && reviewed > 0:
			lines = append(lines, "Partial screen review. "+review.Reason)
		case review.Status == "skipped":
			lines = append(lines, "Screen review skipped. "+review.Reason)
		case review.Status == "failed":
			if review.Reason != "" {
				lines = append(lines, "Screen review unavailable. "+review.Reason)
			} else {
				lines = append(lines, "Latest screen review unavailable. Check Results for any earlier reviews.")
			}
		case review.Status == "completed":
			unit := "screens"
			if len(review.ScreenIDs) == 1 {
				unit = "screen"
			}
			title := fmt.Sprintf("Screen review · %s · %d %s", review.Model, len(review.ScreenIDs), unit)
			if len(review.BatchSizes) > 1 {
				title += fmt.Sprintf(" · %d batches", len(review.BatchSizes))
			}
			lines = append(lines, title)
			if len(review.Findings) == 0 && len(run.ScreenIssues) == 0 {
				lines = append(lines, "The model flagged no issues in these screens.")
			}
		}
		if review.Status != "completed" && reviewed > 0 {
			lines = append(lines, fmt.Sprintf("%d of %d screens reviewed.", reviewed, len(review.ScreenIDs)))
		}
		if len(run.ScreenIssues) == 0 {
			lines = append(lines, review.findingLines()...)
		}
	}
	if len(run.ScreenIssues) > 0 {
		lines = append(lines, run.screenIssueLines()...)
	}
	lines = append(lines, "Only the recorded checks are covered. No new tests were started.")
	prior, fresh, err := s.BeginTaskChat(ctx, project, task, id, prompt, fingerprint)
	if err != nil || !fresh {
		return prior, err
	}
	turn, err := scanChatTurn(s.db.QueryRow(ctx, `UPDATE chat_turns SET status='completed',reply=$3 WHERE id=$1 AND project_id=$2 AND status='pending' RETURNING `+chatColumns, id, project, strings.Join(lines, "\n")))
	if err == pgx.ErrNoRows {
		return ChatTurn{}, ErrConflict
	}
	return turn, err
}
