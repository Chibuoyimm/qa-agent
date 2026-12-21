package qa_test

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

func TestUXNotesMustDescribeARecordedBrowserStep(t *testing.T) {
	scenarios := []qa.Scenario{{ID: "one", ScenarioInput: qa.ScenarioInput{Steps: []qa.Step{
		{Action: "navigate"}, {Action: "assert_invalid"}, {Action: "assert_alert"},
	}}}}
	result := qa.ScenarioResult{ScenarioID: "one", Status: "failed", StepResults: []qa.ExecutionStepResult{
		{Index: 0, Action: "navigate", Status: "passed"},
		{Index: 1, Action: "assert_invalid", Status: "failed"},
		{Index: 2, Action: "assert_alert", Status: "not_run"},
	}}
	result.UXNotes = []qa.UXNote{
		{Step: 2, Kind: "technical_min_length", Limit: 8}, {Step: 2, Kind: "technical_max_length", Limit: 120},
		{Step: 2, Kind: "technical_type"}, {Step: 2, Kind: "exception"}, {Step: 2, Kind: "raw_error"},
	}
	if status, err := qa.ValidateResults(scenarios, []qa.ScenarioResult{result}); err != nil || status != "failed" {
		t.Fatalf("UX notes changed the failed outcome: %s %v", status, err)
	}
	var excessive []qa.UXNote
	for i := 1; i <= 9; i++ {
		excessive = append(excessive, qa.UXNote{Step: 2, Kind: "technical_max_length", Limit: i})
	}
	for _, notes := range [][]qa.UXNote{
		{{Kind: "exception"}}, {{Step: 1, Kind: "exception"}}, {{Step: 3, Kind: "exception"}}, {{Step: 4, Kind: "exception"}},
		{{Step: 2, Kind: "arbitrary text"}}, {{Step: 2, Kind: "technical_max_length"}},
		{{Step: 2, Kind: "technical_min_length", Limit: -1}}, {{Step: 2, Kind: "technical_max_length", Limit: 1000000}},
		{{Step: 2, Kind: "raw_error", Limit: 10}}, {{Step: 2, Kind: "exception"}, {Step: 2, Kind: "exception"}}, excessive,
	} {
		result.UXNotes = notes
		if _, err := qa.ValidateResults(scenarios, []qa.ScenarioResult{result}); !errors.Is(err, qa.ErrInvalid) {
			t.Errorf("accepted invalid notes %+v: %v", notes, err)
		}
	}
}

func TestUXNotePersistsWithoutBlockingReleaseOrFollowingARecheck(t *testing.T) {
	store, _ := testStore(t)
	ctx := context.Background()
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Signup", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	task, err := store.CreateTask(ctx, project.ID, qa.TaskInput{RequestID: strings.Repeat("a", 32), Prompt: "Check signup", Title: "Signup", JourneyName: "Signup"})
	if err != nil {
		t.Fatal(err)
	}
	scenario, err := store.CreateScenario(ctx, project.ID, qa.ScenarioInput{
		Name: "Long name", ExpectedOutcome: "The form flags the name", Approved: true,
		Steps: []qa.Step{{Action: "navigate", Path: "/"}, {Action: "assert_invalid", TestID: "name"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	run, err := store.CreateRun(ctx, project.ID, qa.RunInput{ScenarioIDs: []string{scenario.ID}, Mode: "blocking"})
	if err != nil {
		t.Fatal(err)
	}
	claim, lease, _, found, err := store.ClaimRun(ctx, "browser")
	if err != nil || !found || claim.ID != run.ID {
		t.Fatal("claim", err)
	}
	notes := []qa.UXNote{{Step: 2, Kind: "technical_max_length", Limit: 56}}
	input := qa.CompleteInput{LeaseToken: lease, Results: []qa.ScenarioResult{{
		ScenarioID: scenario.ID, Status: "passed", UXNotes: notes,
		StepResults: []qa.ExecutionStepResult{{Index: 0, Action: "navigate", Status: "passed"}, {Index: 1, Action: "assert_invalid", Status: "passed"}},
	}}}
	if err := store.RecordProgress(ctx, run.ID, input); err != nil {
		t.Fatal(err)
	}
	completed, err := store.CompleteRun(ctx, run.ID, input)
	if err != nil || completed.Status != "passed" || completed.Gate != "pass" || !reflect.DeepEqual(completed.Results[0].UXNotes, notes) {
		t.Fatalf("unexpected result: %+v %v", completed, err)
	}
	answer, err := store.ExplainRun(ctx, project.ID, task.ID, strings.Repeat("b", 32), "What happened?", run.ID, "explain")
	if err != nil || !strings.Contains(answer.Reply, "UX note · Step 2") || !strings.Contains(answer.Reply, "56 characters") {
		t.Fatalf("missing UX note in recorded answer: %+v %v", answer, err)
	}
	recheck, err := store.RecheckRun(ctx, run.ID, qa.RecheckInput{RequestID: strings.Repeat("c", 32), BaseURL: run.BaseURL, Mode: "blocking"})
	if err != nil || len(recheck.Results) != 0 || !reflect.DeepEqual(recheck.Scenarios, claim.Scenarios) {
		t.Fatalf("the recheck must collect its own evidence: %+v %v", recheck, err)
	}
}
