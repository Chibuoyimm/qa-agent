package qa_test

import (
	"errors"
	"testing"
	"time"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
	"github.com/Chibuoyimm/qa-agent/internal/repository"
)

func TestDiscoveryPreparation(t *testing.T) {
	ctx := t.Context()
	store, db := testStore(t)
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Shop", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	id := project.ID
	cfg := qa.JourneyDiscoverySettings{Provider: "openai", CredentialMode: "managed", Model: "fixture"}
	if err = store.SetJourneyDiscovery(ctx, id, &cfg); err != nil {
		t.Fatal(err)
	}
	scan, ok, err := store.ClaimJourneyScan(ctx)
	if err != nil || !ok {
		t.Fatal("missing scan", err)
	}
	gap := func(name string) qa.SetupJourney {
		return qa.SetupJourney{Name: name, ExpectedOutcome: name + " complete", SourceRefs: []string{"R1.J1"}, MissingSetup: []string{"Need data"}}
	}
	check := func(name string) *qa.ScenarioInput {
		return &qa.ScenarioInput{Name: name, ExpectedOutcome: name + " complete", Steps: []qa.Step{{Action: "navigate", Path: "/"}, {Action: "assert_visible", TestID: "done"}}}
	}
	plan := qa.Proposal{Questions: []string{"Find what?", "Who can send?"}, Scenarios: []qa.ScenarioInput{*check("Retained")}, WholeApp: &qa.WholeAppPlan{
		KeptChecks: 1, AdjustedAlerts: []int{0}, Coverage: [][]string{{"R1.J1"}},
		Sources:    []qa.SourceSurvey{{SourceID: "web", Journeys: []qa.InferredJourney{{Name: "Order", Paths: []string{"shop.ts"}}}}},
		NeedsSetup: []qa.SetupJourney{gap("Find"), gap("Send"), gap("Pay")},
	}}
	if err = store.FinishJourneyScan(ctx, scan, &plan, ""); err != nil {
		t.Fatal(err)
	}
	claim := func() qa.PreparationJob {
		t.Helper()
		job, ok, err := store.ClaimPreparation(ctx)
		if !ok || err != nil {
			t.Fatal("missing job", err)
		}
		return job
	}
	control := func(version, action string) {
		t.Helper()
		if err := store.ControlPreparation(ctx, id, qa.PreparationCommand{Version: version, Action: action}); err != nil {
			t.Fatal(action, err)
		}
	}
	if _, ok, err := store.ClaimPreparation(ctx); err != nil || ok {
		t.Fatal("preparation requires a choice", err)
	}
	cfg.PrepareSetup = true
	if err = store.SetJourneyDiscovery(ctx, id, &cfg); err != nil {
		t.Fatal(err)
	}
	if current, err := store.JourneyDiscovery(ctx, id, true); err != nil || current.Status != "ready" || current.Version != scan.Version || current.Setup != nil || !current.Settings.PrepareSetup {
		t.Fatal("future preference discarded the current scan or started a job", err)
	}
	original, err := store.OpenJourneyDiscovery(ctx, id, scan.Version, "", false)
	if err != nil {
		t.Fatal(err)
	}
	control(scan.Version, "start")
	if err = store.ControlPreparation(ctx, id, qa.PreparationCommand{Version: scan.Version, Action: "start"}); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("duplicate start", err)
	}
	job := claim()
	if _, ok, err := store.ClaimPreparation(ctx); ok || err != nil {
		t.Fatal("double claim", err)
	}
	if err = store.CheckpointPreparation(ctx, &job, qa.PreparationResult{Status: "ready", Check: check("Wrong")}); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("changed outcome", err)
	}
	if err = store.CheckpointPreparation(ctx, &job, qa.PreparationResult{Status: "ready", Check: check("Find")}); err != nil {
		t.Fatal(err)
	}
	if err = store.PublishPreparation(ctx, job); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("premature publication", err)
	}
	control(scan.Version, "pause")
	if err = store.AuthorizePreparation(ctx, job, "no"); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("paused worker", err)
	}
	control(scan.Version, "resume")
	again := claim()
	if again.Lease == job.Lease || len(again.Results) != 1 {
		t.Fatal("lost checkpoint or reused lease")
	}
	again.Activity = "Reviewing the proposed steps"
	if err = store.AuthorizePreparation(ctx, again, "Send"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(ctx, "UPDATE journey_preparations SET activity_started_at=now()-interval '2 minutes' WHERE project_id=$1", id); err != nil {
		t.Fatal(err)
	}
	current, err := store.JourneyDiscovery(ctx, id, true)
	if err != nil || current.Setup == nil || current.Setup.ActivitySeconds < 120 || current.Setup.Activity != again.Activity || current.Setup.Current != "Send" {
		t.Fatal("lost progress after leaving the page", err)
	}
	part := qa.PreparationResult{
		Status: "partial", Summary: "Can send locally. Delivery needs an account.",
		Check: check("Send locally"), Missing: []string{"No delivery account"},
		Sources: []qa.SetupSource{{Paths: []string{"shop.ts", "send.ts"}}},
	}
	part.Check.Steps[1].TestID = "local-draft"
	if err = store.CheckpointPreparation(ctx, &job, part); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("late reply", err)
	}
	if err = store.CheckpointPreparation(ctx, &again, part); err != nil {
		t.Fatal(err)
	}
	// A graceful shutdown immediately returns the job to the queue. If a
	// process dies instead, another worker can pick up the same checkpoint
	// once. An expired owner must never publish or append a late response.
	if err = store.ReleasePreparation(ctx, again, ""); err != nil {
		t.Fatal(err)
	}
	interrupted := claim()
	expire := func() {
		t.Helper()
		if _, err := db.Exec(ctx, "UPDATE journey_preparations SET available_at=now()-interval '1 minute' WHERE project_id=$1", id); err != nil {
			t.Fatal(err)
		}
	}
	expire()
	again = claim()
	if again.Lease == interrupted.Lease || len(again.Results) != 2 || again.Results[1].Check.Name != "Send locally" {
		t.Fatal("lost work on restart")
	}
	if err = store.CheckpointPreparation(ctx, &interrupted, qa.PreparationResult{Status: "blocked", Missing: []string{"Need data"}}); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("expired lease reused", err)
	}
	expire()
	if _, ok, err = store.ClaimPreparation(ctx); err != nil || ok {
		t.Fatal("unexpected third attempt", err)
	}
	if scan, err := store.JourneyDiscovery(ctx, id, true); err != nil || scan.Setup == nil || scan.Setup.Status != "failed" || scan.Setup.Finished != 2 || scan.Setup.Problem == "" {
		t.Fatal("repeated shutdown should preserve progress and wait for resume", err)
	}
	control(scan.Version, "resume")
	again = claim()
	if err = store.ReleasePreparation(ctx, again, "Service unavailable"); err != nil {
		t.Fatal(err)
	}
	summary, err := store.JourneyDiscovery(ctx, id, true)
	if err != nil || summary.Setup == nil || summary.Setup.Status != "failed" || summary.Setup.Ready != 1 || summary.Setup.Partial != 1 || summary.Setup.Finished != 2 || summary.Proposal != nil {
		t.Fatal("unexpected progress", summary.Setup, err)
	}
	if len(summary.Setup.Reviewed) != 2 || summary.Setup.Reviewed[0].Item != "setup:1" ||
		summary.Setup.Reviewed[0].Status != "partial" || summary.Setup.Reviewed[0].Summary != part.Summary {
		t.Fatal("missing progress receipts")
	}
	control(scan.Version, "resume")
	last := claim()
	last.Answers = map[int]int{0: 0, 1: 1} // Only the full check can resolve a question.
	if err = store.CheckpointPreparation(ctx, &last, qa.PreparationResult{Status: "failed", Missing: []string{"Need data"}}); err != nil {
		t.Fatal(err)
	}
	if err = store.PublishPreparation(ctx, last); err != nil {
		t.Fatal(err)
	}
	done, err := store.JourneyDiscovery(ctx, id, false)
	if err != nil || done.Setup != nil || done.Version == scan.Version || done.TaskID != "" || done.ReadyCount != 2 || done.SetupCount != 2 {
		t.Fatal("unexpected publish", err)
	}
	p := done.Proposal
	if len(p.Questions) != 1 || p.Questions[0] != "Who can send?" || len(p.Assumptions) != 1 || len(p.WholeApp.Preparation.Items[0].Answered) != 1 {
		t.Fatal("prepared answers were lost or hid unrelated questions")
	}
	if p.Scenarios[0].Name != "Find" || p.Scenarios[1].Name != "Retained" || p.WholeApp.AdjustedAlerts[0] != 1 || p.WholeApp.NeedsSetup[1].MissingSetup[0] != "Need data" || p.WholeApp.Preparation.Items[1].Item != "setup:0" {
		t.Fatal("bad merge")
	}
	if _, err := store.OpenJourneyDiscovery(ctx, id, scan.Version, "ready:0", true); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("stale review", err)
	}
	if _, err := store.OpenJourneyDiscovery(ctx, id, done.Version, "partial:1", true); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("blocked review", err)
	}
	scoped, err := store.OpenJourneyDiscovery(ctx, id, done.Version, "partial:0", true)
	if err != nil {
		t.Fatal(err)
	}
	saved, err := store.SavedJourneyPlan(ctx, id, scoped.JourneyID)
	if err != nil || saved.ExpectedOutcome != "Send locally complete" || len(saved.Steps) != 2 {
		t.Fatal("wrong partial", err)
	}
	full, err := store.OpenJourneyDiscovery(ctx, id, done.Version, "", false)
	if err != nil || full.TaskID == original.TaskID {
		t.Fatal("rewrote review", err)
	}
	for task, total := range map[string]int{full.TaskID: 2, scoped.TaskID: 1, original.TaskID: 1} {
		page, err := store.ListTaskChat(ctx, id, task, 0)
		if err != nil || len(page.Turns) == 0 || len(page.Turns[0].Proposal.Scenarios) != total || page.Turns[0].Proposal.WholeApp.Preparation != nil {
			t.Fatal("incorrect review", err)
		}
		if task == scoped.TaskID {
			gaps := page.Turns[0].Proposal.WholeApp.NeedsSetup
			if len(gaps) != 1 || gaps[0].Name != "Send" || gaps[0].MissingSetup[0] != "No delivery account" {
				t.Fatal("partial review removed the untested goal")
			}
			paths := page.Turns[0].Proposal.WholeApp.Sources[0].Paths
			if len(paths) != 2 || paths[1] != "send.ts" {
				t.Fatal("additional setup evidence missing or duplicated")
			}
		}
	}
	var count int
	if err = db.QueryRow(ctx, "SELECT (select count(*) from runs)+(select count(*) from task_approvals)").Scan(&count); err != nil || count != 0 {
		t.Fatal("implicit approval", err)
	}
	control(done.Version, "retry_failed")
	retry := claim()
	if prior, _ := retry.PreviousPartial(); prior != "" {
		t.Fatal("selective retry included another journey's partial outcome")
	}
	if len(retry.Goals) != 1 || retry.Goals[0].Name != "Pay" {
		t.Fatal("repeated a completed assessment")
	}
	candidate := qa.PreparationResult{Status: "partial", Check: check("Send")}
	candidate.Check.Steps[1].TestID = "different"
	if !retry.ConflictsWithDraft(candidate) {
		t.Fatal("a partial check can shadow a different unresolved goal")
	}
	candidate.Check.Name = "send LOCALLY"
	if !retry.ConflictsWithDraft(candidate) {
		t.Fatal("a retry can shadow an earlier partial check")
	}
	candidate.Check.Name = "Pay by card"
	if retry.ConflictsWithDraft(candidate) {
		t.Fatal("a distinct check was rejected")
	}
	if err = store.CheckpointPreparation(ctx, &retry, qa.PreparationResult{Status: "blocked", Missing: []string{"Test card required"}}); err != nil {
		t.Fatal(err)
	}
	if err = store.PublishPreparation(ctx, retry); err != nil {
		t.Fatal(err)
	}
	done, err = store.JourneyDiscovery(ctx, id, false)
	if err != nil {
		t.Fatal(err)
	}
	report := done.Proposal.WholeApp.Preparation
	if len(report.Items) != 3 || report.Items[0].Check.Name != "Send locally" || report.Items[1].Missing[0] != "Test card required" || report.Items[2].Item != "ready:0" {
		t.Fatal("lost partial checks or prepared evidence on retry")
	}
	if err = store.ControlPreparation(ctx, id, qa.PreparationCommand{Version: done.Version, Action: "retry_failed"}); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("started a retry with no failed journeys", err)
	}
	for _, item := range []string{"ready:0", "setup:2", "setup:01"} {
		if err := store.ControlPreparation(ctx, id, qa.PreparationCommand{Version: done.Version, Action: "retry_one", Item: item}); !errors.Is(err, qa.ErrConflict) {
			t.Fatal("retried an invalid item", item, err)
		}
	}
	if err := store.ControlPreparation(ctx, id, qa.PreparationCommand{Version: done.Version, Action: "retry_one"}); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("retry requires a specific journey", err)
	}
	for _, bad := range []struct {
		items []string
		want  error
	}{
		{nil, qa.ErrInvalid}, {[]string{"setup:1", "setup:1"}, qa.ErrInvalid},
		{[]string{"setup:1", "ready:0"}, qa.ErrConflict}, {[]string{"setup:1", "setup:9"}, qa.ErrConflict},
	} {
		if err = store.ControlPreparation(ctx, id, qa.PreparationCommand{Version: done.Version, Action: "retry_selected", Items: bad.items}); !errors.Is(err, bad.want) {
			t.Fatalf("unexpected selection result for %v: %v", bad.items, err)
		}
	}
	batch := qa.PreparationCommand{Version: done.Version, Action: "retry_selected", Items: []string{"setup:1", "setup:0"}}
	if err = store.ControlPreparation(ctx, id, batch); err != nil {
		t.Fatal(err)
	}
	group := claim()
	if len(group.Goals) != 2 || group.Goals[0].Name != "Send" || group.Goals[1].Name != "Pay" || group.SelectedItems[0] != "setup:0" {
		t.Fatal("selection did not follow original journey order")
	}
	if err = store.CheckpointPreparation(ctx, &group, part); err != nil {
		t.Fatal(err)
	}
	if err = store.CheckpointPreparation(ctx, &group, qa.PreparationResult{Status: "blocked", Missing: []string{"Test card required"}}); err != nil {
		t.Fatal(err)
	}
	if err = store.PublishPreparation(ctx, group); err != nil {
		t.Fatal(err)
	}
	if err = store.ControlPreparation(ctx, id, batch); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("stale selection retried after publication", err)
	}
	done, err = store.JourneyDiscovery(ctx, id, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.ControlPreparation(ctx, id, qa.PreparationCommand{Version: done.Version, Action: "retry_one", Item: "setup:1"}); err != nil {
		t.Fatal(err)
	}
	one := claim()
	if len(one.Goals) != 1 || one.Goals[0].Name != "Pay" || len(one.Results) != 0 {
		t.Fatal("retried unrelated journeys")
	}
	if err := store.CheckpointPreparation(ctx, &one, qa.PreparationResult{Status: "ready", Check: check("Pay"), Adapted: &qa.AdaptedCheck{FromCheck: "Buy", SetupSteps: 1}}); err != nil {
		t.Fatal(err)
	}
	preview, err := store.JourneyDiscovery(ctx, id, true)
	if err != nil || len(preview.Setup.Reviewed) != 1 || preview.Setup.Reviewed[0].Item != "setup:1" || preview.Setup.Reviewed[0].Status != "ready" {
		t.Fatal("retry receipt does not refer to the original journey", err)
	}
	if err := store.PublishPreparation(ctx, one); err != nil {
		t.Fatal(err)
	}
	done, err = store.JourneyDiscovery(ctx, id, false)
	if err != nil {
		t.Fatal(err)
	}
	w := done.Proposal.WholeApp
	if len(w.NeedsSetup) != 1 || w.NeedsSetup[0].Name != "Send" || w.Preparation.Items[0].Check.Name != "Send locally" ||
		len(w.Preparation.Items) != 3 || w.Preparation.Items[1].Item != "ready:1" || w.Preparation.Items[2].Item != "ready:0" ||
		len(w.Adapted) != 1 || w.Adapted[0].Index != 1 || w.AdjustedAlerts[0] != 2 || done.Proposal.Scenarios[2].Name != "Retained" {
		t.Fatal("retry did not preserve the old draft or the retained checks")
	}
	t.Run("refresh one prepared check without rewriting its review", func(t *testing.T) {
		opened, err := store.OpenJourneyDiscovery(ctx, id, done.Version, "", false)
		if err != nil {
			t.Fatal(err)
		}
		for _, invalid := range []string{"ready:2", "setup:0", "ready:01"} {
			if err := store.ControlPreparation(ctx, id, qa.PreparationCommand{Version: done.Version, Action: "refresh_draft", Item: invalid}); !errors.Is(err, qa.ErrConflict) {
				t.Fatalf("refreshed an ineligible draft %s: %v", invalid, err)
			}
		}
		refresh := func() qa.PreparationJob {
			t.Helper()
			if err := store.ControlPreparation(ctx, id, qa.PreparationCommand{Version: done.Version, Action: "refresh_draft", Item: "ready:1"}); err != nil {
				t.Fatal(err)
			}
			job := claim()
			if !job.RefreshingDraft() || len(job.Goals) != 1 || job.Goals[0].Name != "Pay" || job.Goals[0].SourceRefs[0] != "R1.J1" {
				t.Fatal("wrong goal for refresh")
			}
			return job
		}
		attempt := refresh()
		if err := store.CheckpointPreparation(ctx, &attempt, qa.PreparationResult{Status: "blocked", Summary: "Account unavailable", Missing: []string{"Need a test account"}}); err != nil {
			t.Fatal(err)
		}
		if err := store.PublishPreparation(ctx, attempt); err != nil {
			t.Fatal(err)
		}
		done, err = store.JourneyDiscovery(ctx, id, false)
		if err != nil {
			t.Fatal(err)
		}
		kept := done.Proposal.WholeApp.Preparation.Items[1]
		if kept.RetryProblem == "" || kept.Status != "ready" || done.Proposal.Scenarios[1].Name != "Pay" || len(done.Proposal.WholeApp.Adapted) != 1 {
			t.Fatal("lost the earlier check or hid an incomplete replacement")
		}
		retry := refresh()
		result := qa.PreparationResult{Status: "ready", Check: check("Pay")}
		if !retry.ConflictsWithDraft(result) {
			t.Fatal("duplicate of a different check allowed")
		}
		result.Check.Steps[1].TestID = "payment-complete"
		if retry.ConflictsWithDraft(result) {
			t.Fatal("a draft conflicts with its own name")
		}
		if err := store.CheckpointPreparation(ctx, &retry, result); err != nil {
			t.Fatal(err)
		}
		if err := store.PublishPreparation(ctx, retry); err != nil {
			t.Fatal(err)
		}
		done, err = store.JourneyDiscovery(ctx, id, false)
		if err != nil {
			t.Fatal(err)
		}
		w := done.Proposal.WholeApp
		if done.Version == retry.Version || len(done.Proposal.Scenarios) != 3 || done.Proposal.Scenarios[1].Steps[1].TestID != "payment-complete" ||
			done.Proposal.Scenarios[1].Approved || len(w.Adapted) != 0 || w.AdjustedAlerts[0] != 2 || len(w.NeedsSetup) != 1 ||
			w.Preparation.Items[0].Check.Name != "Send locally" || w.Preparation.Items[1].RetryProblem != "" || w.Preparation.Items[1].Check != nil ||
			w.Preparation.Items[2].Item != "ready:0" {
			t.Fatal("refresh affected unrelated state or published invalid steps")
		}
		previous, err := store.ListTaskChat(ctx, id, opened.TaskID, 0)
		if err != nil || len(previous.Turns) != 1 || previous.Turns[0].Proposal.Scenarios[1].Steps[1].TestID != "done" {
			t.Fatal("refresh rewrote the earlier review", err)
		}
	})
	control(done.Version, "start")
	incomplete := claim()
	if prior, interrupted := incomplete.PreviousPartial(); prior != "Send locally complete" || interrupted {
		t.Fatal("lost the earlier proposed scope")
	}
	if incomplete.ConflictsWithDraft(part) {
		t.Fatal("a journey cannot retain its own partial check")
	}
	if err := store.CheckpointPreparation(ctx, &incomplete, qa.PreparationResult{Status: "failed", Summary: "Draft interrupted", Missing: []string{"Unknown"}}); err != nil {
		t.Fatal(err)
	}
	if err := store.PublishPreparation(ctx, incomplete); err != nil {
		t.Fatal(err)
	}
	done, err = store.JourneyDiscovery(ctx, id, false)
	if err != nil {
		t.Fatal(err)
	}
	kept := done.Proposal.WholeApp.Preparation.Items[0]
	if kept.RetryProblem != "Draft interrupted" || kept.Status != "partial" || kept.Check == nil || kept.Check.Name != "Send locally" ||
		kept.Check.Approved || kept.Missing[0] != "No delivery account" || kept.Sources[0].Paths[1] != "send.ts" {
		t.Fatal("an interrupted retry lost the original draft or hid the reason")
	}
	control(done.Version, "start")
	old := claim()
	if prior, interrupted := old.PreviousPartial(); prior != "Send locally complete" || !interrupted {
		t.Fatal("did not identify the interrupted retry")
	}
	other := old
	other.Target = "https://other.test"
	if prior, _ := other.PreviousPartial(); prior != "" {
		t.Fatal("reused a partial outcome on a different deployment")
	}
	if err := store.RescanJourneys(ctx, id, done.Version); err != nil {
		t.Fatal(err)
	}
	if err = store.AuthorizePreparation(ctx, old, "no"); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("revoked scan", err)
	}
	cfg.PrepareSetup = true
	if err = store.SetJourneyDiscovery(ctx, id, &cfg); err != nil {
		t.Fatal(err)
	}
	scan, ok, err = store.ClaimJourneyScan(ctx)
	if !ok || err != nil {
		t.Fatal(err)
	}
	if err = store.FinishJourneyScan(ctx, scan, &plan, ""); err != nil {
		t.Fatal(err)
	}
	auto := claim()
	if auto.Version != scan.Version || len(auto.Results) != 0 {
		t.Fatal("wrong automatic job")
	}
	if err = store.SetJourneyDiscovery(ctx, id, nil); err != nil {
		t.Fatal(err)
	}
	if err = store.AuthorizePreparation(ctx, auto, "no"); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("opted out", err)
	}
}

func TestPreparationWaitsForRepository(t *testing.T) {
	ctx := t.Context()
	store, db := testStore(t)
	queue := func(name string) qa.JourneyScan {
		t.Helper()
		project, err := store.CreateProject(ctx, qa.ProjectInput{Name: name, BaseURL: "http://localhost:4174"})
		if err != nil {
			t.Fatal(err)
		}
		cfg := qa.JourneyDiscoverySettings{Provider: "openai", CredentialMode: "managed", Model: "fixture", PrepareSetup: true}
		if err := store.SetJourneyDiscovery(ctx, project.ID, &cfg); err != nil {
			t.Fatal(err)
		}
		scan, ok, err := store.ClaimJourneyScan(ctx)
		if err != nil || !ok || scan.ProjectID != project.ID {
			t.Fatal("claim", err)
		}
		plan := qa.Proposal{WholeApp: &qa.WholeAppPlan{NeedsSetup: []qa.SetupJourney{{Name: "Order"}, {Name: "Cancel"}}}}
		if err := store.FinishJourneyScan(ctx, scan, &plan, ""); err != nil {
			t.Fatal(err)
		}
		return scan
	}
	first := queue("Shop")
	claim := func(id string) qa.PreparationJob {
		t.Helper()
		job, found, err := store.ClaimPreparation(ctx)
		if err != nil || found != (id != "") || job.ProjectID != id {
			t.Fatal("wrong job", found, job.ProjectID, err)
		}
		return job
	}
	check := func(status string) *qa.PreparationProgress {
		t.Helper()
		scan, err := store.JourneyDiscovery(ctx, first.ProjectID, true)
		if err != nil || scan.Setup == nil || scan.Setup.Status != status || scan.Setup.Finished != 1 {
			t.Fatal("unexpected progress", scan.Setup, err)
		}
		return scan.Setup
	}
	command := func(action string) {
		t.Helper()
		if err := store.ControlPreparation(ctx, first.ProjectID, qa.PreparationCommand{Version: first.Version, Action: action}); err != nil {
			t.Fatal(err)
		}
	}
	due := func() {
		t.Helper()
		if _, err := db.Exec(ctx, "UPDATE journey_preparations SET available_at=now() WHERE project_id=$1", first.ProjectID); err != nil {
			t.Fatal(err)
		}
	}
	job := claim(first.ProjectID)
	index := repository.PublicIndex{Repository: "shop/web", CommitSHA: "1111111111111111111111111111111111111111",
		Files: []repository.SurveyFile{{Path: "order.ts", Size: 10, SHA: "2222222222222222222222222222222222222222"}}}
	if err := store.SavePreparationIndex(ctx, job, "frontend", index); err != nil {
		t.Fatal(err)
	}
	firstResult := qa.PreparationResult{Status: "blocked", Missing: []string{"An account"}}
	if err := store.CheckpointPreparation(ctx, &job, firstResult); err != nil {
		t.Fatal(err)
	}
	reset := time.Now().Add(time.Hour)
	if err := store.DeferPreparation(ctx, job, reset); err != nil {
		t.Fatal(err)
	}
	if err := store.DeferPreparation(ctx, job, reset); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("stale lease rescheduled", err)
	}
	if err := store.AuthorizePreparation(ctx, job, "Cancel"); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("kept working during a rate limit", err)
	}
	if err := store.SavePreparationIndex(ctx, job, "frontend", repository.PublicIndex{}); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("late reply replaced the pinned index", err)
	}
	second := queue("Books")
	other := claim(second.ProjectID)
	if len(other.PublicIndexes) != 0 {
		t.Fatal("shared an index across projects")
	}
	if err := store.ReleasePreparation(ctx, other, "Other project paused"); err != nil {
		t.Fatal(err)
	}
	claim("")
	command("pause")
	if check("paused").ResumeAt != nil {
		t.Fatal("paused work should not show an automatic retry")
	}
	command("resume")
	if next := check("queued").ResumeAt; next == nil || next.Before(reset) {
		t.Fatal("lost provider reset time")
	}
	claim("")
	for i := 0; i < 2; i++ {
		due()
		job = claim(first.ProjectID)
		if kept := job.PublicIndexes["frontend"]; kept.CommitSHA != index.CommitSHA || len(kept.Files) != 1 || kept.Files[0] != index.Files[0] {
			t.Fatal("lost the public file index on retry")
		}
		if len(job.Results) != 1 || job.Results[0].Missing[0] != "An account" {
			t.Fatal("lost completed work")
		}
		if err := store.DeferPreparation(ctx, job, reset); err != nil {
			t.Fatal(err)
		}
	}
	if check("failed").Problem == "" {
		t.Fatal("repeated limit needs an explanation")
	}
	claim("")
	command("resume")
	claim("")
	due()
	job = claim(first.ProjectID)
	if err := store.CheckpointPreparation(ctx, &job, firstResult); err != nil {
		t.Fatal(err)
	}
	if err := store.PublishPreparation(ctx, job); err != nil {
		t.Fatal(err)
	}
	claim("")
}
