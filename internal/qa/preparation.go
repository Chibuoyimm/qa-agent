package qa

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/Chibuoyimm/qa-agent/internal/repository"
	"github.com/jackc/pgx/v5"
)

type PreparationProgress struct {
	Status          string               `json:"status"`
	Total           int                  `json:"total"`
	Finished        int                  `json:"finished"`
	Ready           int                  `json:"ready"`
	Partial         int                  `json:"partial"`
	Current         string               `json:"current,omitempty"`
	Activity        string               `json:"activity,omitempty"`
	ActivitySeconds int                  `json:"activity_seconds,omitempty"`
	ResumeAt        *time.Time           `json:"resume_at,omitempty"`
	Problem         string               `json:"problem,omitempty"`
	Reviewed        []PreparationPreview `json:"reviewed,omitempty"`
}

// A lightweight receipt for a checkpoint. The full draft stays private
// to the job until all the results can be published together.
type PreparationPreview struct {
	Item    string `json:"item"`
	Status  string `json:"status"`
	Summary string `json:"summary,omitempty"`
}

type PreparationReport struct {
	CompletedAt time.Time           `json:"completed_at"`
	Target      string              `json:"target"`
	Items       []PreparationResult `json:"items"`
}

// Item points into the published plan. Full checks live alongside other
// reviewable checks. A narrower draft stays attached to its unresolved goal.
type PreparationResult struct {
	Item         string         `json:"item,omitempty"`
	Status       string         `json:"status"`
	Summary      string         `json:"summary"`
	Missing      []string       `json:"missing,omitempty"`
	Sources      []SetupSource  `json:"sources,omitempty"`
	Check        *ScenarioInput `json:"check,omitempty"`
	Adapted      *AdaptedCheck  `json:"adapted,omitempty"`
	Answered     []string       `json:"answered,omitempty"`
	RetryProblem string         `json:"retry_problem,omitempty"`
	Interrupted  bool           `json:"interrupted,omitempty"`
}

type PreparationJob struct {
	ProjectID, Version, Target, Lease string
	Settings                          JourneyDiscoverySettings
	Plan                              Proposal
	Goals                             []SetupJourney
	Results                           []PreparationResult
	SelectedItems                     []string
	PublicIndexes                     map[string]repository.PublicIndex
	// Matching question and result positions in this job, both zero based.
	Answers  map[int]int
	Activity string
}

type PreparationCommand struct {
	Version string   `json:"version"`
	Action  string   `json:"action"`
	Item    string   `json:"item,omitempty"`
	Items   []string `json:"items,omitempty"`
}

func (s *Store) ControlPreparation(ctx context.Context, project string, command PreparationCommand) error {
	if command.Version == "" || (command.Action == "retry_one" || command.Action == "refresh_draft") != (command.Item != "") ||
		(command.Action == "retry_selected") != (len(command.Items) > 0) || len(command.Items) > 50 {
		return ErrInvalid
	}
	var query string
	args := []any{project, command.Version}
	switch command.Action {
	case "start":
		query = `INSERT INTO journey_preparations(project_id, version, target, total)
 SELECT d.project_id,d.version,p.base_url,jsonb_array_length(d.proposal #> '{whole_app,needs_setup}')
 FROM project_journey_discovery d JOIN projects p ON p.id=d.project_id
 WHERE d.project_id=$1 AND d.version=$2 AND d.status='ready'
 AND jsonb_array_length(NULLIF(d.proposal #> '{whole_app,needs_setup}','null'::jsonb)) BETWEEN 1 AND 50
 FOR UPDATE OF d ON CONFLICT(project_id) DO NOTHING`
	case "refresh_draft":
		// Only a draft produced by setup on this same deployment is replaceable.
		// Saved journeys, approved checks and retained drafts have no such receipt.
		args = append(args, command.Item)
		query = `INSERT INTO journey_preparations(project_id,version,target,total,selected_items)
 SELECT d.project_id,d.version,p.base_url,1,ARRAY[$3::text]
 FROM project_journey_discovery d JOIN projects p ON p.id=d.project_id
 WHERE d.project_id=$1 AND d.version=$2 AND d.status='ready'
 AND d.proposal #>> '{whole_app,preparation,target}'=p.base_url
 AND EXISTS (SELECT FROM jsonb_array_elements(d.proposal #> '{whole_app,preparation,items}') entry
 WHERE entry->>'status'='ready' AND entry->>'item'=$3 AND entry->>'item' LIKE 'ready:%')
 FOR UPDATE OF d ON CONFLICT(project_id) DO NOTHING`
	case "retry_failed", "retry_one", "retry_selected":
		selected := command.Items
		if command.Action == "retry_one" {
			selected = []string{command.Item}
		}
		if command.Action == "retry_failed" {
			selected = nil
		}
		for i, item := range selected {
			if item == "" || slices.Contains(selected[:i], item) {
				return ErrInvalid
			}
		}
		// Use scan order regardless of selection order. A stale or ineligible
		// selection rejects the whole request before starting any work.
		args = append(args, selected)
		query = `INSERT INTO journey_preparations(project_id,version,target,total,selected_items)
 SELECT d.project_id,d.version,p.base_url,cardinality(f.items),f.items
 FROM project_journey_discovery d JOIN projects p ON p.id=d.project_id
 CROSS JOIN LATERAL (SELECT array_agg(entry->>'item' ORDER BY ord) AS items
 FROM jsonb_array_elements(d.proposal #> '{whole_app,preparation,items}') WITH ORDINALITY AS report(entry,ord)
 WHERE ($3::text[] IS NULL AND entry->>'status'='failed')
    OR (entry->>'item'=ANY($3) AND entry->>'status' IN ('partial','blocked','failed'))) f
 WHERE d.project_id=$1 AND d.version=$2 AND d.status='ready' AND cardinality(f.items) BETWEEN 1 AND 50
 AND ($3 IS NULL OR cardinality(f.items)=cardinality($3))
 FOR UPDATE OF d ON CONFLICT(project_id) DO NOTHING`
	case "pause":
		query = `UPDATE journey_preparations SET status='paused', lease=NULL,
 available_at=CASE WHEN status='working' THEN now() ELSE available_at END
 WHERE project_id=$1 AND version=$2 AND status IN ('queued','working')`
	case "resume":
		query = `UPDATE journey_preparations SET status='queued',problem='',attempts=0,
 repository_waits=CASE WHEN status='failed' THEN 0 ELSE repository_waits END,available_at=GREATEST(now(),available_at)
 WHERE project_id=$1 AND version=$2 AND status IN ('paused','failed')`
	default:
		return ErrInvalid
	}
	tag, err := s.db.Exec(ctx, query, args...)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrConflict
	}
	return nil
}

func (s *Store) ClaimPreparation(ctx context.Context) (PreparationJob, bool, error) {
	var job PreparationJob
	_, err := s.db.Exec(ctx, `UPDATE journey_preparations SET status='failed',lease=NULL,
 problem='Preparation was interrupted. Resume from the last completed journey.'
 WHERE status='working' AND available_at<=now() AND attempts>=2`)
	if err != nil {
		return job, false, err
	}
	err = s.db.QueryRow(ctx, `UPDATE journey_preparations j SET status='working',
 attempts=j.attempts+1,lease=gen_random_uuid()::text,available_at=now()+interval '15 minutes'
 FROM project_journey_discovery d
 WHERE j.project_id=(SELECT project_id FROM journey_preparations WHERE status IN ('queued','working') AND available_at<=now()
 ORDER BY available_at,project_id LIMIT 1 FOR UPDATE SKIP LOCKED)
 AND d.project_id=j.project_id AND d.version=j.version AND d.status='ready'
 RETURNING j.project_id,j.version,j.target,j.lease,d.settings,d.proposal,j.results,j.selected_items,d.public_indexes`).
		Scan(&job.ProjectID, &job.Version, &job.Target, &job.Lease, &job.Settings, &job.Plan, &job.Results, &job.SelectedItems, &job.PublicIndexes)
	if errors.Is(err, pgx.ErrNoRows) {
		return job, false, nil
	}
	if err != nil {
		return job, false, err
	}
	if job.RefreshingDraft() {
		i, _, err := job.Plan.preparedDraft(job.SelectedItems[0], job.Target)
		if err != nil {
			return job, true, err
		}
		check := job.Plan.Scenarios[i]
		job.Goals = []SetupJourney{{Name: check.Name, ExpectedOutcome: check.ExpectedOutcome, SourceRefs: job.Plan.WholeApp.Coverage[i]}}
	} else if plan := job.Plan.WholeApp; plan != nil {
		for i, goal := range plan.NeedsSetup {
			if job.SelectedItems != nil && !slices.Contains(job.SelectedItems, fmt.Sprintf("setup:%d", i)) {
				continue
			}
			job.Goals = append(job.Goals, goal)
		}
	}
	return job, true, nil
}

// Discoveries made before indexes were retained fill them on first use.
func (s *Store) SavePreparationIndex(ctx context.Context, job PreparationJob, sourceID string, index repository.PublicIndex) error {
	tag, err := s.db.Exec(ctx, `UPDATE project_journey_discovery d SET public_indexes=jsonb_set(public_indexes,ARRAY[$4::text],$5::jsonb)
 WHERE d.project_id=$1 AND d.version=$2 AND d.status='ready'
 AND EXISTS (SELECT FROM journey_preparations j WHERE j.project_id=d.project_id AND j.version=d.version
 AND j.lease=$3 AND j.status='working' AND j.available_at>now())`, job.ProjectID, job.Version, job.Lease, sourceID, index)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConflict
	}
	return nil
}

func (report *PreparationReport) forGap(index int) *PreparationResult {
	if report == nil {
		return nil
	}
	key := fmt.Sprintf("setup:%d", index)
	for i := range report.Items {
		if report.Items[i].Item == key {
			return &report.Items[i]
		}
	}
	return nil
}

func (job PreparationJob) RefreshingDraft() bool {
	return len(job.SelectedItems) == 1 && strings.HasPrefix(job.SelectedItems[0], "ready:")
}

func (plan *Proposal) preparedDraft(item, target string) (int, *PreparationResult, error) {
	w := plan.WholeApp
	if w == nil || w.Preparation == nil || w.Preparation.Target != target || len(w.Coverage) != len(plan.Scenarios) {
		return 0, nil, ErrInvalid
	}
	for i, check := range plan.Scenarios {
		if i < w.ReusedChecks || i >= len(plan.Scenarios)-w.KeptChecks || check.Approved || item != fmt.Sprintf("ready:%d", i) {
			continue
		}
		for n := range w.Preparation.Items {
			prior := &w.Preparation.Items[n]
			if prior.Item == item && prior.Status == "ready" {
				return i, prior, nil
			}
		}
	}
	return 0, nil, ErrInvalid
}

func (job PreparationJob) currentItem() string {
	n := len(job.Results)
	if n >= len(job.Goals) {
		return ""
	}
	if len(job.SelectedItems) > n {
		return job.SelectedItems[n]
	}
	return fmt.Sprintf("setup:%d", n)
}

// A retry can take the earlier proposed outcome into account. Never pass
// the actual steps, inputs or an assessment from another deployment.
func (job PreparationJob) PreviousPartial() (outcome string, interrupted bool) {
	whole := job.Plan.WholeApp
	if whole == nil || whole.Preparation == nil || whole.Preparation.Target != job.Target {
		return "", false
	}
	current := job.currentItem()
	for _, prior := range whole.Preparation.Items {
		if prior.Item == current && prior.Status == "partial" && prior.Check != nil {
			return prior.Check.ExpectedOutcome, prior.RetryProblem != ""
		}
	}
	return "", false
}

// A partial check can be saved under its own name, so it must not shadow
// another goal. A selective retry must also respect the drafts left alone.
func (job PreparationJob) ConflictsWithDraft(result PreparationResult) bool {
	check := result.Check
	if check == nil {
		return false
	}
	duplicate := func(prior *ScenarioInput) bool {
		return prior != nil && (strings.EqualFold(prior.Name, check.Name) || prior.SameSteps(*check))
	}
	for i := range job.Plan.Scenarios {
		if job.RefreshingDraft() && job.SelectedItems[0] == fmt.Sprintf("ready:%d", i) {
			continue
		}
		if duplicate(&job.Plan.Scenarios[i]) {
			return true
		}
	}
	for _, prior := range job.Results {
		if duplicate(prior.Check) {
			return true
		}
	}
	whole := job.Plan.WholeApp
	if result.Status == "partial" {
		for _, goal := range whole.NeedsSetup {
			if strings.EqualFold(goal.Name, check.Name) {
				return true
			}
		}
	}
	// A retry that fails to return a valid assessment may keep its last
	// partial check. Don't let a different goal take that check's place.
	if whole.Preparation != nil && len(job.Results) < len(job.Goals) {
		current := job.currentItem()
		for _, prior := range whole.Preparation.Items {
			if prior.Item != current && duplicate(prior.Check) {
				return true
			}
		}
	}
	return false
}

// The lease is checked again immediately before each provider call. Pause,
// rescan, changing a repository and disabling discovery all revoke it.
func (s *Store) AuthorizePreparation(ctx context.Context, job PreparationJob, name string) error {
	tag, err := s.db.Exec(ctx, `UPDATE journey_preparations j SET current_name=$4,activity=$5,
 activity_started_at=now(),available_at=now()+interval '15 minutes'
 WHERE project_id=$1 AND version=$2 AND lease=$3 AND status='working' AND available_at>now()
 AND EXISTS(SELECT FROM projects p WHERE p.id=j.project_id AND p.base_url=j.target)`,
		job.ProjectID, job.Version, job.Lease, name, job.Activity)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConflict
	}
	return nil
}

func (s *Store) CheckpointPreparation(ctx context.Context, job *PreparationJob, result PreparationResult) error {
	n := len(job.Results)
	if job.Plan.WholeApp == nil || n >= len(job.Goals) {
		return ErrInvalid
	}
	switch result.Status {
	case "ready", "partial":
		if result.Check == nil || result.Check.Approved || (result.Status == "ready") != (len(result.Missing) == 0) {
			return ErrInvalid
		}
		check := *result.Check
		check.Approved = true
		if _, err := ValidateScenario(check); err != nil {
			return err
		}
		goal := job.Goals[n]
		if result.Status == "ready" {
			if check.Name != goal.Name || check.ExpectedOutcome != goal.ExpectedOutcome {
				return ErrInvalid
			}
		} else if strings.EqualFold(goal.Name, check.Name) || strings.EqualFold(goal.ExpectedOutcome, check.ExpectedOutcome) {
			return ErrInvalid
		}
	case "blocked", "failed":
		if result.Check != nil || len(result.Missing) == 0 {
			return ErrInvalid
		}
	default:
		return ErrInvalid
	}
	tag, err := s.db.Exec(ctx, `UPDATE journey_preparations SET results=results || jsonb_build_array($4::jsonb),
 current_name='',activity='',attempts=1,repository_waits=0,available_at=now()+interval '15 minutes'
 WHERE project_id=$1 AND version=$2 AND lease=$3 AND jsonb_array_length(results)=$5
 AND status='working' AND available_at>now()`, job.ProjectID, job.Version, job.Lease, result, n)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConflict
	}
	job.Results = append(job.Results, result)
	return nil
}

// DeferPreparation releases this worker to take another project. Two
// consecutive provider waits without completing a journey require a
// manual retry. An expired lease cannot reschedule a replacement job.
func (s *Store) DeferPreparation(ctx context.Context, job PreparationJob, reset time.Time) error {
	tag, err := s.db.Exec(ctx, `UPDATE journey_preparations SET
 status=CASE WHEN repository_waits<2 THEN 'queued' ELSE 'failed' END,
 problem=CASE WHEN repository_waits<2 THEN '' ELSE 'The repository request limit was reached repeatedly. Resume setup after the limit resets.' END,
 lease=NULL,attempts=0,repository_waits=repository_waits+1,activity='',
 available_at=GREATEST(now(),$4::timestamptz)+interval '2 seconds'
 WHERE project_id=$1 AND version=$2 AND lease=$3 AND status='working' AND available_at>now()`,
		job.ProjectID, job.Version, job.Lease, reset)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrConflict
	}
	return nil
}

// A clean shutdown releases the next unfinished journey. An unavailable
// provider pauses the job for an explicit retry without losing completed work.
func (s *Store) ReleasePreparation(ctx context.Context, job PreparationJob, problem string) error {
	status := "queued"
	if problem != "" {
		status = "failed"
	}
	_, err := s.db.Exec(ctx, `UPDATE journey_preparations SET status=$4,problem=$5,lease=NULL,attempts=0,available_at=now()
 WHERE project_id=$1 AND version=$2 AND lease=$3 AND status='working'`, job.ProjectID, job.Version, job.Lease, status, problem)
	return err
}

// Publish a new reviewable version in one step. Never rewrite a review that
// someone has already opened, or make a partial check part of a full run.
func (s *Store) PublishPreparation(ctx context.Context, job PreparationJob) error {
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var plan Proposal
	var changes map[string]string
	err = tx.QueryRow(ctx, `SELECT proposal,changes FROM project_journey_discovery
 WHERE project_id=$1 AND version=$2 AND status='ready' FOR UPDATE`, job.ProjectID, job.Version).Scan(&plan, &changes)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrConflict
	}
	if err != nil {
		return err
	}
	var report PreparationReport
	var selected []string
	err = tx.QueryRow(ctx, `SELECT target,results,now(),selected_items FROM journey_preparations j
 WHERE project_id=$1 AND version=$2 AND lease=$3 AND status='working' AND available_at>now()
 AND total=jsonb_array_length(results) AND EXISTS(SELECT FROM projects p WHERE p.id=j.project_id AND p.base_url=j.target)
 FOR UPDATE`, job.ProjectID, job.Version, job.Lease).Scan(&report.Target, &report.Items, &report.CompletedAt, &selected)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrConflict
	}
	if err != nil {
		return err
	}
	if plan.WholeApp == nil {
		return ErrInvalid
	}
	if len(job.Answers) > 0 && !job.RefreshingDraft() {
		// A model can link an earlier question only to the exact outcome
		// already prepared. Keep that choice visible for human review.
		unanswered := []string{}
		for i, question := range plan.Questions {
			index, ok := job.Answers[i]
			if !ok || index < 0 || index >= len(report.Items) || report.Items[index].Status != "ready" || report.Items[index].Check == nil {
				unanswered = append(unanswered, question)
				continue
			}
			result := &report.Items[index]
			answer := question + " Proposed answer from “" + result.Check.Name + "” — " + result.Check.ExpectedOutcome
			// Preserve the original proposal bounds. An answer that can't
			// be shown in full must stay open for review.
			if len(plan.Assumptions) >= 20 || len(answer) > 4000 {
				unanswered = append(unanswered, question)
				continue
			}
			result.Answered = append(result.Answered, question)
			plan.Assumptions = append(plan.Assumptions, answer)
		}
		plan.Questions = unanswered
	}
	if len(selected) == 1 && strings.HasPrefix(selected[0], "ready:") {
		if changes == nil {
			changes = make(map[string]string)
		}
		if err := plan.refreshDraft(selected[0], report, changes); err != nil {
			return err
		}
	} else {
		if selected != nil {
			if err := report.restoreSkipped(plan.WholeApp, selected); err != nil {
				return err
			}
		}
		changes, err = plan.applyPreparation(report, changes)
		if err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, `UPDATE project_journey_discovery SET version=gen_random_uuid()::text,proposal=$2,
 changes=$3,task_id=NULL,turn_id=NULL,updated_at=now() WHERE project_id=$1`, job.ProjectID, plan, changes)
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// A fresh draft must cover exactly the same outcome. Keep the existing
// steps and surface the reason if the replacement would narrow coverage.
func (plan *Proposal) refreshDraft(item string, report PreparationReport, changes map[string]string) error {
	i, prior, err := plan.preparedDraft(item, report.Target)
	if err != nil || len(report.Items) != 1 {
		return ErrInvalid
	}
	next := report.Items[0]
	w := plan.WholeApp
	w.Preparation.CompletedAt = report.CompletedAt
	if next.Status != "ready" {
		prior.RetryProblem = "Couldn’t prepare a complete replacement. " + next.Summary
		return nil
	}
	old := plan.Scenarios[i]
	if next.Check == nil || next.Check.Approved || next.Check.Name != old.Name || next.Check.ExpectedOutcome != old.ExpectedOutcome {
		return ErrInvalid
	}
	w.Adapted = slices.DeleteFunc(w.Adapted, func(a AdaptedCheck) bool { return a.Index == i })
	w.AdjustedAlerts = slices.DeleteFunc(w.AdjustedAlerts, func(index int) bool { return index == i })
	if next.Adapted != nil {
		next.Adapted.Index = i
		w.Adapted = append(w.Adapted, *next.Adapted)
		next.Adapted = nil
	}
	plan.Scenarios[i] = *next.Check
	next.Item, next.Answered, next.Check = item, prior.Answered, nil
	*prior = next
	changes[item] = "changed"
	return nil
}

// A selective retry must keep all other assessments, including any
// independently reviewable partial checks.
func (report *PreparationReport) restoreSkipped(whole *WholeAppPlan, selected []string) error {
	results := report.Items
	report.Items = make([]PreparationResult, len(whole.NeedsSetup))
	for i := range whole.NeedsSetup {
		previous := whole.Preparation.forGap(i)
		if previous == nil {
			return ErrInvalid
		}
		if !slices.Contains(selected, previous.Item) {
			report.Items[i] = *previous
			continue
		}
		if len(results) == 0 {
			return ErrInvalid
		}
		report.Items[i], results = results[0], results[1:]
	}
	if len(results) != 0 {
		return ErrInvalid
	}
	return nil
}

func (plan *Proposal) applyPreparation(report PreparationReport, changes map[string]string) (map[string]string, error) {
	whole := plan.WholeApp
	if len(whole.NeedsSetup) != len(report.Items) {
		return nil, ErrInvalid
	}
	remaining := []SetupJourney{}
	// Retained checks always occupy the tail. Insert preparations before it.
	at := len(plan.Scenarios) - whole.KeptChecks
	if at < 0 || at > len(plan.Scenarios) || len(plan.Scenarios) != len(whole.Coverage) {
		return nil, ErrInvalid
	}
	var ready []ScenarioInput
	var refs [][]string
	var adapted []AdaptedCheck
	updated := map[string]string{}
	for i := range report.Items {
		item := &report.Items[i]
		gap := whole.NeedsSetup[i]
		// An inconclusive model call isn't evidence against the current
		// draft. A verified blocker or a changed target still supersedes it.
		if item.Status == "failed" && whole.Preparation != nil && whole.Preparation.Target == report.Target {
			if previous := whole.Preparation.forGap(i); previous != nil && previous.Status == "partial" && previous.Check != nil {
				problem := item.Summary
				*item = *previous
				item.RetryProblem = problem
			}
		}
		if item.Status == "ready" {
			if item.Check == nil || item.Check.Approved || item.Check.Name != gap.Name || item.Check.ExpectedOutcome != gap.ExpectedOutcome {
				return nil, ErrInvalid
			}
			index := at + len(ready)
			item.Item = fmt.Sprintf("ready:%d", index)
			if item.Adapted != nil {
				item.Adapted.Index = index
				adapted = append(adapted, *item.Adapted)
				item.Adapted = nil
			}
			ready = append(ready, *item.Check)
			refs = append(refs, gap.SourceRefs)
			item.Check = nil
			updated[item.Item] = "changed"
		} else {
			item.Item = fmt.Sprintf("setup:%d", len(remaining))
			if item.Status != "failed" {
				gap.MissingSetup = item.Missing
			}
			remaining = append(remaining, gap)
			if change := changes[fmt.Sprintf("setup:%d", i)]; change != "" {
				updated[item.Item] = change
			}
		}
	}
	for i := range plan.Scenarios {
		next := i
		if i >= at {
			next += len(ready)
		}
		if change := changes[fmt.Sprintf("ready:%d", i)]; change != "" {
			updated[fmt.Sprintf("ready:%d", next)] = change
		}
	}
	for i := range whole.Adapted {
		if whole.Adapted[i].Index >= at {
			whole.Adapted[i].Index += len(ready)
		}
	}
	for i, index := range whole.AdjustedAlerts {
		if index >= at {
			whole.AdjustedAlerts[i] += len(ready)
		}
	}
	whole.Adapted = append(whole.Adapted, adapted...)
	whole.NeedsSetup = remaining
	// Previous successes are before the retained tail and keep their
	// original indexes and citations when we prepare the remaining gaps.
	if whole.Preparation != nil {
		for _, item := range whole.Preparation.Items {
			if item.Status == "ready" {
				report.Items = append(report.Items, item)
			}
		}
	}
	whole.Preparation = &report
	whole.Coverage = slices.Insert(whole.Coverage, at, refs...)
	plan.Scenarios = slices.Insert(plan.Scenarios, at, ready...)
	return updated, nil
}
