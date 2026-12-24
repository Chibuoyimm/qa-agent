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
	if len(diff.Checks) != 1 || diff.ChangedAssertions != 1 || diff.RemovedAssertions != 1 || len(diff.Checks[0].Steps) != 3 {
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
	if original.Scenarios[0].JourneyVersion != 1 {
		t.Fatal("missing original version")
	}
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
	if open, err := store.JourneyEdit(ctx, app.ID, stale.ID); err != nil || !open.Stale {
		t.Fatal("stale review was not marked", err)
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
	if err != nil || rerun.Scenarios[0].ID != main.ID || rerun.Scenarios[0].JourneyVersion != 1 || *rerun.Scenarios[0].Steps[1].Value != "140000" {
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

func TestNewJourneyCheckCanBeRefinedAndRemoved(t *testing.T) {
	store, _ := testStore(t)
	ctx := t.Context()
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Checkout", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	journey, err := store.CreateJourney(ctx, project.ID, "Checkout")
	if err != nil {
		t.Fatal(err)
	}
	current := func() qa.JourneyHistory {
		t.Helper()
		h, err := store.JourneyHistory(ctx, project.ID, journey.ID)
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	var sequence int
	submit := func(parent string, checks []qa.JourneyCheck) qa.JourneyEdit {
		t.Helper()
		sequence++
		in := qa.JourneyEditInput{RequestID: fmt.Sprintf("%032x", sequence), Base: current().Base, Parent: parent, Summary: "Change checkout", Checks: checks}
		draft, err := store.DraftJourneyEdit(ctx, project.ID, journey.ID, in)
		if err != nil {
			t.Fatal(err)
		}
		again, err := store.DraftJourneyEdit(ctx, project.ID, journey.ID, in)
		if err != nil || again.ID != draft.ID {
			t.Fatal("request mutated or retried", err)
		}
		return draft
	}
	check := func(name string) qa.JourneyCheck {
		return qa.JourneyCheck{ScenarioInput: qa.ScenarioInput{Name: name, ExpectedOutcome: "Order is visible", Steps: []qa.Step{
			{Action: "navigate", Path: "/orders"}, {Action: "assert_visible", TestID: "order"},
		}}}
	}
	first := submit("", []qa.JourneyCheck{check("Checkout"), check("Confirmation")})
	next := slices.Clone(first.Document.Checks)
	next[1].Name = "Verify the order confirmation"
	refined := submit(first.ID, next)
	replaced, err := store.JourneyEdit(ctx, project.ID, first.ID)
	if err != nil || replaced.RevisedBy != refined.ID || replaced.State != "revised" {
		t.Fatal("lost link to replacement", err)
	}
	if refined.Document.Checks[1].Key != first.Document.Checks[1].Key || current().Current.Number != 0 {
		t.Fatal("lost draft identity or activated before approval")
	}
	if _, err = store.ApproveJourneyEdit(ctx, project.ID, first.ID, qa.EditApproval{}, nil); !errors.Is(err, qa.ErrStaleEdit) {
		t.Fatal("allowed superseded draft", err)
	}
	v1, err := store.ApproveJourneyEdit(ctx, project.ID, refined.ID, qa.EditApproval{}, nil)
	if err != nil || v1.Version != 1 {
		t.Fatal(err, v1.Version)
	}
	before := current().Current
	cut := submit("", before.Checks[:1])
	if cut.Changes.RemovedAssertions != 1 || cut.Changes.Unchanged != 1 {
		t.Fatal("missing removal", cut.Changes)
	}
	if _, err = store.ApproveJourneyEdit(ctx, project.ID, cut.ID, qa.EditApproval{}, nil); !errors.Is(err, qa.ErrReviewAssertions) {
		t.Fatal("missing safety confirmation", err)
	}
	if _, err = store.ApproveJourneyEdit(ctx, project.ID, cut.ID, qa.EditApproval{ReviewedAssertions: true}, nil); err != nil {
		t.Fatal(err)
	}
	after := current().Current
	if len(after.Checks) != 1 || after.Checks[0].ID != before.Checks[0].ID {
		t.Fatal("unrelated check changed")
	}
	if _, err = store.CreateRun(ctx, project.ID, qa.RunInput{ScenarioIDs: []string{before.Checks[1].ID}, Mode: "advisory"}); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("ran removed check", err)
	}
}

func TestJourneyReviewIncludesActorChanges(t *testing.T) {
	bidder, owner := "bidder", "owner"
	check := func(actor string) []qa.JourneyCheck {
		return []qa.JourneyCheck{{Key: "offer", ScenarioInput: qa.ScenarioInput{Steps: []qa.Step{
			{Action: "use_actor", Value: &actor}, {Action: "assert_visible", TestID: "offer-message"},
			{Action: "use_actor", Value: &owner}, {Action: "assert_path", Path: "/offers"},
		}}}}
	}
	changes := qa.CompareJourneyChecks(check(bidder), check(owner))
	if changes.ChangedAssertions != 1 || len(changes.Checks[0].Steps) != 2 {
		t.Fatalf("actor change should affect only one assertion: %+v", changes)
	}
	d := changes.Checks[0].Steps[1]
	if d.FromActor != bidder || d.ToActor != owner || d.From != 2 || d.To != 2 {
		t.Fatal(d)
	}
	if _, err := qa.ApplyJourneyEdits(check(bidder), []qa.EditOperation{{Check: 1, Step: 1}, {Op: "remove", Check: 1, Step: 1}}); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("accepted a repeated operation on the same step", err)
	}
}

func TestEditCredentialFieldsCannotBeRedirected(t *testing.T) {
	store, _ := testStore(t)
	ctx := t.Context()
	app, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Private", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	journey, err := store.CreateJourney(ctx, app.ID, "Sign in")
	if err != nil {
		t.Fatal(err)
	}
	ref := "QA_TEST_PASSWORD"
	check, err := store.CreateScenario(ctx, app.ID, qa.ScenarioInput{Name: "Check access", ExpectedOutcome: "Access is granted", Approved: true, Steps: []qa.Step{
		{Action: "navigate", Path: "/login"}, {Action: "fill", TestID: "password", SecretEnv: &ref}, {Action: "assert_visible", TestID: "dashboard"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err = store.AssignJourney(ctx, app.ID, check.ID, journey.ID); err != nil {
		t.Fatal(err)
	}
	h, err := store.JourneyHistory(ctx, app.ID, journey.ID)
	if err != nil {
		t.Fatal(err)
	}
	h.Current.Checks[0].Steps[1].TestID = "other-field"
	draft, err := store.DraftJourneyEdit(ctx, app.ID, journey.ID, qa.JourneyEditInput{RequestID: fmt.Sprintf("%032x", 42), Base: h.Base, Summary: "Change password field", Checks: h.Current.Checks})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = store.ApproveJourneyEdit(ctx, app.ID, draft.ID, qa.EditApproval{Run: true, ReviewedAssertions: true}, nil); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("used a credential with a new destination", err)
	}
	after, err := store.JourneyHistory(ctx, app.ID, journey.ID)
	if err != nil || after.Base != h.Base {
		t.Fatal("invalid change affected current checks", err)
	}
}

func TestSavedSelectionRemainsIndependentWhenSourceChanges(t *testing.T) {
	store, _ := testStore(t)
	ctx := t.Context()
	app, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Marketplace", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	var seq int
	id := func() string { seq++; return fmt.Sprintf("%032x", seq) }
	task, err := store.CreateTask(ctx, app.ID, qa.TaskInput{RequestID: id(), Prompt: "Test offers", Title: "Offers", JourneyName: "Manage offers"})
	if err != nil {
		t.Fatal(err)
	}
	step := qa.Step{Action: "assert_visible", TestID: "accepted"}
	item := qa.ScenarioInput{Name: "Accept offer", ExpectedOutcome: "See accepted offer", Steps: []qa.Step{{Action: "navigate", Path: "/offers"}, step}}
	turn, _, err := store.BeginTaskChat(ctx, app.ID, task.ID, id(), "Test acceptance", "plan")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = store.FinishChat(ctx, app.ID, turn.ID, "Review", &qa.Proposal{Scenarios: []qa.ScenarioInput{item}}); err != nil {
		t.Fatal(err)
	}
	if _, err = store.ApproveTask(ctx, app.ID, task.ID, qa.TaskApprovalInput{TurnID: turn.ID, Drafts: []qa.ReviewedDraft{{Index: 0, ScenarioInput: item}}}); err != nil {
		t.Fatal(err)
	}
	saved, err := store.SavePlanJourney(ctx, app.ID, task.ID, qa.SaveJourneyInput{RequestID: id(), Prompt: "Save offer acceptance", TurnID: turn.ID, Item: "ready:0"})
	if err != nil {
		t.Fatal(err)
	}
	history := func(journey string) qa.JourneyHistory {
		t.Helper()
		h, err := store.JourneyHistory(ctx, app.ID, journey)
		if err != nil || len(h.Current.Checks) != 1 {
			t.Fatal(err, h)
		}
		return h
	}
	other := saved.Turn.SavedJourneyID
	owner := history(task.JourneyID)
	if history(other).Current.Checks[0].ID != owner.Current.Checks[0].ID {
		t.Fatal("original approval not reused")
	}
	edit := func(h qa.JourneyHistory, expected string) {
		t.Helper()
		h.Current.Checks[0].Steps[1].TestID = expected
		d, err := store.DraftJourneyEdit(ctx, app.ID, h.JourneyID, qa.JourneyEditInput{RequestID: id(), Base: h.Base, Summary: "Change expectation", Checks: h.Current.Checks})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = store.ApproveJourneyEdit(ctx, app.ID, d.ID, qa.EditApproval{ReviewedAssertions: true}, nil); err != nil {
			t.Fatal(err)
		}
	}
	edit(owner, "approved")
	verify := func(journey, expected string, version int) {
		t.Helper()
		r, err := store.RunSavedJourney(ctx, app.ID, task.ID, qa.RunJourneyInput{RequestID: id(), Prompt: "Run this", JourneyID: journey, Mode: "advisory"}, nil)
		if err != nil || r.Turn == nil {
			t.Fatal(err, r)
		}
		v, err := store.GetRun(ctx, r.Turn.RunID)
		if err != nil || len(v.Scenarios) != 1 || v.Scenarios[0].Steps[1].TestID != expected || v.Scenarios[0].JourneyVersion != version {
			t.Fatal("saved journey ran the wrong checks", err, v.Scenarios)
		}
	}
	verify(other, "accepted", 1)
	edit(history(other), "confirmed")
	verify(task.JourneyID, "approved", 2)
	verify(other, "confirmed", 2)
}
