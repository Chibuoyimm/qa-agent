package qa_test

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

func TestReviewScreenRecordedAtCompletedBrowserStep(t *testing.T) {
	scenarios := []qa.Scenario{{ID: "check", ScenarioInput: qa.ScenarioInput{Steps: []qa.Step{
		{Action: "navigate"}, {Action: "fill"}, {Action: "assert_invalid"}, {Action: "assert_alert"},
	}}}}
	result := qa.ScenarioResult{ScenarioID: "check", Status: "failed", StepResults: []qa.ExecutionStepResult{
		{Index: 0, Action: "navigate", Status: "passed"},
		{Index: 1, Action: "fill", Status: "passed"},
		{Index: 2, Action: "assert_invalid", Status: "failed"},
		{Index: 3, Action: "assert_alert", Status: "not_run"},
	}}
	first, second := strings.Repeat("a", 64), strings.Repeat("b", 64)
	result.ReviewScreens = []qa.ReviewScreen{{Step: 1, SHA256: first}, {Step: 3, SHA256: second}}
	if status, err := qa.ValidateResults(scenarios, []qa.ScenarioResult{result}); err != nil || status != "failed" {
		t.Fatal("review should preserve the failed check", status, err)
	}
	for _, screens := range [][]qa.ReviewScreen{
		{{Step: 1, SHA256: "../final.png"}}, {{Step: 0, SHA256: first}}, {{Step: 2, SHA256: first}}, {{Step: 4, SHA256: first}}, {{Step: 5, SHA256: first}},
		{{Step: 3, SHA256: first}, {Step: 1, SHA256: second}}, {{Step: 1, SHA256: first}, {Step: 3, SHA256: first}},
		{{Step: 1, SHA256: first}, {Step: 1, SHA256: second}}, make([]qa.ReviewScreen, 5),
	} {
		result.ReviewScreens = screens
		if _, err := qa.ValidateResults(scenarios, []qa.ScenarioResult{result}); !errors.Is(err, qa.ErrInvalid) {
			t.Errorf("unsafe review screens accepted: %v (%v)", screens, err)
		}
	}
}

func TestScreenReviewLifecycle(t *testing.T) {
	store, db := testStore(t)
	ctx := context.Background()
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Workspace", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	task, err := store.CreateTask(ctx, project.ID, qa.TaskInput{RequestID: strings.Repeat("e", 32), Prompt: "Check totals", Title: "Revenue", JourneyName: "Revenue"})
	if err != nil {
		t.Fatal(err)
	}
	sc := approvedScenario(t, store, project.ID)
	run, err := store.CreateRun(ctx, project.ID, qa.RunInput{Mode: "blocking", ScenarioIDs: []string{sc.ID}})
	if err != nil {
		t.Fatal(err)
	}
	digest := strings.Repeat("a", 64)
	input := qa.ScreenReview{ID: strings.Repeat("a", 32), RunID: run.ID, Provider: "openai", Model: "review", ScreenIDs: []string{digest}}
	if _, _, err := store.BeginScreenReview(ctx, input, "ordered"); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("accepted unfinished run", err)
	}
	_, lease, _, found, err := store.ClaimRun(ctx, "browser")
	if err != nil || !found {
		t.Fatal("claim", err)
	}
	completed, err := store.CompleteRun(ctx, run.ID, qa.CompleteInput{LeaseToken: lease, Results: []qa.ScenarioResult{{
		ScenarioID: sc.ID, Status: "passed", ReviewScreens: []qa.ReviewScreen{{Step: 2, SHA256: digest}},
		StepResults: []qa.ExecutionStepResult{{Index: 0, Action: "navigate", Status: "passed"}, {Index: 1, Action: "assert_text", Status: "passed"}},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	for _, ids := range [][]string{nil, {digest, digest}, {strings.Repeat("f", 64)}, make([]string, qa.MaxReviewImages+1)} {
		invalid := input
		invalid.ScreenIDs = ids
		if _, _, err := store.BeginScreenReview(ctx, invalid, "ordered"); !errors.Is(err, qa.ErrInvalid) {
			t.Fatal("accepted invalid selection", err)
		}
	}

	// Simultaneous duplicate requests must reserve exactly one model call.
	type attempt struct {
		status string
		fresh  bool
		err    error
	}
	attempts := make(chan attempt, 2)
	for range 2 {
		go func(in qa.ScreenReview) {
			review, fresh, err := store.BeginScreenReview(ctx, in, "ordered")
			attempts <- attempt{review.Status, fresh, err}
		}(input)
	}
	first, second := <-attempts, <-attempts
	if first.err != nil || second.err != nil || first.status != "pending" || second.status != "pending" || first.fresh == second.fresh {
		t.Fatal("duplicate submission", first, second)
	}
	if _, _, err := store.BeginScreenReview(ctx, input, "changed"); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("changed replay accepted", err)
	}
	next := input
	next.ID = strings.Repeat("b", 32)
	if _, _, err := store.BeginScreenReview(ctx, next, "next"); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("overlapping reviews accepted", err)
	}
	if _, err := db.Exec(ctx, `UPDATE screen_reviews SET created_at=clock_timestamp()-interval '5 minutes' WHERE run_id=$1`, run.ID); err != nil {
		t.Fatal(err)
	}
	stale, err := store.GetRun(ctx, run.ID)
	if err != nil || len(stale.ScreenReviews) != 1 || stale.ScreenReviews[0].Status != "failed" {
		t.Fatal("interrupted review", err)
	}
	if _, err := store.FinishScreenReview(ctx, run.ID, input.ID, nil, ""); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("late completion accepted", err)
	}
	if _, fresh, err := store.BeginScreenReview(ctx, next, "next"); err != nil || !fresh {
		t.Fatal(err)
	}
	empty := qa.ScreenAssessment{ScreenLabels: []string{"Dashboard"}, Findings: []qa.ScreenFinding{}}
	clean, err := store.FinishScreenReview(ctx, run.ID, next.ID, &empty, "")
	if err != nil || clean.Status != "completed" || clean.Findings == nil || len(clean.Findings) != 0 {
		t.Fatal("valid empty review", err)
	}
	next.ID = strings.Repeat("c", 32)
	if _, fresh, err := store.BeginScreenReview(ctx, next, "last"); err != nil || !fresh {
		t.Fatal(err)
	}
	result := qa.ScreenAssessment{ScreenLabels: []string{"Dashboard"}, Findings: []qa.ScreenFinding{{Screen: 1, Priority: "high", Category: "clarity", Title: "Two totals", Observation: "Two totals are named Revenue.", Impact: "The net total is ambiguous.", Suggestion: "Label the net figure."}}}
	saved, err := store.FinishScreenReview(ctx, run.ID, next.ID, &result, "")
	if err != nil || saved.Status != "completed" || !reflect.DeepEqual(saved.ScreenAssessment, result) {
		t.Fatal("save", err)
	}
	replay, fresh, err := store.BeginScreenReview(ctx, next, "last")
	if err != nil || fresh || !reflect.DeepEqual(saved, replay) {
		t.Fatal("lost response should replay only", err)
	}
	all, err := store.ListRuns(ctx, project.ID)
	if err != nil || len(all) != 1 || len(all[0].ScreenReviews) != 3 || all[0].Gate != "pass" || all[0].Status != "passed" || !reflect.DeepEqual(all[0].Results, completed.Results) {
		t.Fatal("screen reviews modified the release decision", err)
	}
	reply, err := store.ExplainRun(ctx, project.ID, task.ID, strings.Repeat("d", 32), "What happened?", run.ID, "explain")
	if err != nil || strings.Count(reply.Reply, "Screen review ·") != 1 || !strings.Contains(reply.Reply, "Screen 1 · Two totals") {
		t.Fatal("missing or duplicated screen evidence", err, reply.Reply)
	}
	rerun, err := store.RecheckRun(ctx, run.ID, qa.RecheckInput{RequestID: strings.Repeat("f", 32), BaseURL: run.BaseURL, Mode: run.Mode})
	if err != nil || len(rerun.Results) != 0 || len(rerun.ScreenReviews) != 0 {
		t.Fatalf("previous evidence leaked to recheck, %v", err)
	}
}
