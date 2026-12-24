package qa_test

import (
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

func TestJourneyPatchUsesBasePositions(t *testing.T) {
	old := "Rejected"
	inputs := []qa.JourneyCheck{{Key: "check", ScenarioInput: qa.ScenarioInput{Steps: []qa.Step{
		{Action: "navigate", Path: "/"}, {Action: "assert_alert", Value: &old}, {Action: "assert_visible", TestID: "retry"},
	}}}}
	updated, err := qa.ApplyJourneyEdits(inputs, []qa.EditOperation{
		{Op: "insert_after", Check: 1, Step: 1, Steps: []qa.Step{{Action: "assert_path", Path: "/"}}},
		{Op: "set_value", Check: 1, Step: 2, Text: "Please retry."},
		{Op: "remove", Check: 1, Step: 3},
	})
	if err != nil || len(updated[0].Steps) != 3 || *updated[0].Steps[2].Value != "Please retry." || *inputs[0].Steps[1].Value != "Rejected" {
		t.Fatal("index drift", err)
	}
	diff := qa.CompareJourneyChecks(inputs, updated)
	if len(diff.Checks) != 1 || diff.ChangedAssertions+diff.RemovedAssertions != 2 {
		t.Fatal(diff)
	}
	for _, op := range []qa.EditOperation{{Op: "approve", Check: 1, Step: 1}, {Op: "remove", Check: 2, Step: 1}, {Op: "remove", Check: 1, Step: 4}, {Op: "remove", Check: 1, Step: 2}} {
		if _, err := qa.ApplyJourneyEdits(inputs, []qa.EditOperation{{Op: "set_value", Check: 1, Step: 2, Text: "Test"}, op}); !errors.Is(err, qa.ErrInvalid) {
			t.Fatal("accepted invalid operation", op)
		}
	}
}

func TestJourneyRevisionLifecycle(t *testing.T) {
	store, db := testStore(t)
	ctx := t.Context()
	app, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Example", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	var serial int
	id := func() string { serial++; return fmt.Sprintf("%032x", serial) }
	task, err := store.CreateTask(ctx, app.ID, qa.TaskInput{RequestID: id(), Title: "Sign out", Prompt: "Test sign out", JourneyName: "Sign out"})
	if err != nil {
		t.Fatal(err)
	}
	main := approvedScenario(t, store, app.ID)
	second := approvedScenario(t, store, app.ID)
	for _, s := range []qa.Scenario{main, second} {
		if err = store.AssignJourney(ctx, app.ID, s.ID, task.JourneyID); err != nil {
			t.Fatal(err)
		}
	}
	named := func() qa.Run {
		res, err := store.RunSavedJourney(ctx, app.ID, task.ID, qa.RunJourneyInput{RequestID: id(), Reference: "sign out", Prompt: "run sign out", Mode: "advisory"}, nil)
		if err != nil || res.Turn == nil {
			t.Fatal(res, err)
		}
		r, err := store.GetRun(ctx, res.Turn.RunID)
		if err != nil || len(r.Scenarios) != 2 {
			t.Fatal("named", r, err)
		}
		return r
	}
	original := named()
	history := func() qa.JourneyHistory {
		h, err := store.JourneyHistory(ctx, app.ID, task.JourneyID)
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	h := history()
	if len(h.Versions) != 1 || len(h.Current.Checks) != 2 {
		t.Fatalf("missing legacy version: %+v", h)
	}
	input := qa.JourneyEditInput{RequestID: id(), Base: h.Base, Summary: "Change approved total", Checks: slices.Clone(h.Current.Checks)}
	input.Checks[0].ExpectedOutcome = "The dashboard shows 150000"
	if _, err = store.DraftJourneyEdit(ctx, app.ID, task.JourneyID, input); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("allowed prose alone", err)
	}
	value := "150000"
	input.Checks[0].Steps = slices.Clone(input.Checks[0].Steps)
	input.Checks[0].Steps[1].Value = &value
	draft, err := store.DraftJourneyEdit(ctx, app.ID, task.JourneyID, input)
	if err != nil || draft.Changes.ChangedAssertions != 1 || draft.Changes.Unchanged != 1 {
		t.Fatal("draft", err, draft.Changes)
	}
	if _, err = store.JourneyEdit(ctx, "wrong-project", draft.ID); !errors.Is(err, qa.ErrNotFound) {
		t.Fatal("cross-project read", err)
	}
	if _, err = store.ApproveJourneyEdit(ctx, app.ID, draft.ID, qa.EditApproval{}, nil); !errors.Is(err, qa.ErrReviewAssertions) {
		t.Fatal("no acknowledgement", err)
	}
	if named().Scenarios[0].ID != main.ID {
		t.Fatal("draft went live")
	}
	input.RequestID = id()
	stale, err := store.DraftJourneyEdit(ctx, app.ID, task.JourneyID, input)
	if err != nil {
		t.Fatal(err)
	}
	approval := qa.EditApproval{ReviewedAssertions: true, Run: true}
	var wg sync.WaitGroup
	receipts := make([]qa.JourneyEdit, 2)
	for i := range receipts {
		wg.Add(1)
		go func() {
			defer wg.Done()
			accepted, err := store.ApproveJourneyEdit(ctx, app.ID, draft.ID, approval, nil)
			if err != nil {
				t.Error(err)
				return
			}
			receipts[i] = accepted
		}()
	}
	wg.Wait()
	if receipts[0].Version != 2 || receipts[0].RunID == "" || receipts[0].RunID != receipts[1].RunID {
		t.Fatal("duplicate approval")
	}
	if _, err = store.ApproveJourneyEdit(ctx, app.ID, stale.ID, approval, nil); !errors.Is(err, qa.ErrStaleEdit) {
		t.Fatal("stale approval", err)
	}
	if _, err = store.DiscardJourneyEdit(ctx, app.ID, stale.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = store.DiscardJourneyEdit(ctx, app.ID, draft.ID); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("discarded approval", err)
	}
	v2 := named()
	if v2.Scenarios[0].ID == main.ID || v2.Scenarios[1].ID != second.ID || v2.Scenarios[0].JourneyVersion != 2 {
		t.Fatal("wrong current version", v2.Scenarios)
	}
	all, err := store.CreateChatRun(ctx, app.ID, qa.ChatRunInput{RequestID: id(), Prompt: "Run all", Action: "all_approved", Mode: "advisory"}, "all")
	if err != nil {
		t.Fatal(err)
	}
	suite, err := store.GetRun(ctx, all.RunID)
	if err != nil || len(suite.Scenarios) != 2 || slices.ContainsFunc(suite.Scenarios, func(c qa.Scenario) bool { return c.ID == main.ID }) {
		t.Fatal("superseded check ran", err)
	}
	if _, err = db.Exec(ctx, "UPDATE runs SET status='passed', finished_at=now() WHERE id=$1", original.ID); err != nil {
		t.Fatal(err)
	}
	rerun, err := store.RecheckRun(ctx, original.ID, qa.RecheckInput{RequestID: id(), Mode: "advisory"})
	if err != nil || rerun.Scenarios[0].ID != main.ID || *rerun.Scenarios[0].Steps[1].Value != "140000" {
		t.Fatal("history changed", err)
	}
	h = history()
	restore, err := store.DraftJourneyEdit(ctx, app.ID, task.JourneyID, qa.JourneyEditInput{RequestID: id(), Base: h.Base, Restore: 1})
	if err != nil {
		t.Fatal(err)
	}
	accepted, err := store.ApproveJourneyEdit(ctx, app.ID, restore.ID, qa.EditApproval{ReviewedAssertions: true}, nil)
	if err != nil || accepted.Version != 3 || accepted.RunID != "" {
		t.Fatal("restore", err, accepted.Version)
	}
	diff, err := store.CompareVersions(ctx, app.ID, task.JourneyID, 1, 3)
	if err != nil || diff.Changes.Unchanged != 2 || diff.After.RestoredFrom != 1 {
		t.Fatal(diff, err)
	}
	if len(history().Drafts) != 0 || len(history().Versions) != 3 || *named().Scenarios[0].Steps[1].Value != "140000" {
		t.Fatal("bad restore")
	}
}
