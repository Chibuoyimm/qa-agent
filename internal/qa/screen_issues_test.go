package qa

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func issueRun(id, source string, images ...string) *Run {
	run := &Run{ID: id, SourceRunID: source, ProjectID: "project", CreatedAt: time.Unix(10, 0)}
	for i, image := range images {
		sc := Scenario{ID: string(rune('a' + i))}
		run.Scenarios = append(run.Scenarios, sc)
		run.Results = append(run.Results, ScenarioResult{ScenarioID: sc.ID, Status: "passed",
			StepResults:   []ExecutionStepResult{{Status: "passed"}},
			ReviewScreens: []ReviewScreen{{Step: 1, SHA256: image}},
		})
	}
	return run
}

func issueReview(run, id string, ids []string, findings ...ScreenFinding) ScreenReview {
	r := ScreenReview{ID: id, RunID: run, Status: "completed", ScreenIDs: ids, CreatedAt: time.Unix(2, 0)}
	for range ids {
		r.ScreenLabels = append(r.ScreenLabels, "Orders")
	}
	r.Findings = findings
	return r
}

var missingAction = ScreenFinding{Screen: 1, Priority: "high", Category: "navigation",
	Title: "No retry action", Observation: "The message asks for a retry but offers no button.", Suggestion: "Add a Retry button."}

func TestRecheckCapturePrioritiesFollowOpenSteps(t *testing.T) {
	run := issueRun("next", "prior", "normal", "target")
	for i := range run.Scenarios {
		run.Scenarios[i].Steps = make([]Step, 4)
	}
	issue := func(status, priority string, sources ...ScreenSource) ScreenIssue {
		return ScreenIssue{Status: status, Priority: priority, Evidence: []ScreenEvidence{{ScreenSample: ScreenSample{Sources: sources}}}}
	}
	run.ScreenIssues = []ScreenIssue{
		issue("fixed", "high", ScreenSource{ScenarioID: "a", Step: 2}),
		issue("unverified", "medium", ScreenSource{ScenarioID: "a", Step: 3},
			ScreenSource{ScenarioID: "b", Step: 1}, ScreenSource{ScenarioID: "omitted", Step: 1}),
		issue("reopened", "high", ScreenSource{ScenarioID: "a", Step: 4}),
		issue("repeated", "low", ScreenSource{ScenarioID: "a", Step: 3}),
		issue("new", "medium", ScreenSource{ScenarioID: "a", Step: 5}),
	}
	run.PriorityScreenSteps = run.priorityScreenSteps()
	if p := run.PriorityScreenSteps; len(p) != 2 || !slices.Equal(p["a"], []int{4, 3}) || !slices.Equal(p["b"], []int{1}) {
		t.Fatalf("expected each eligible step once in severity order, got %v", p)
	}
	run.Results[0].ReviewScreens = append(run.Results[0].ReviewScreens, ReviewScreen{Step: 3, SHA256: "shared"}, ReviewScreen{Step: 4, SHA256: "urgent"})
	run.Results[1].ReviewScreens = append(run.Results[1].ReviewScreens, ReviewScreen{Step: 2, SHA256: "shared"})
	slices.Reverse(run.Results)
	if got := automaticScreenIDs(*run); !slices.Equal(got, []string{"urgent", "shared", "target", "normal"}) {
		t.Fatalf("priority images must precede normal sampling without repeating shared images: %v", got)
	}
}

func TestScreenIssuesRemainOpenAcrossAttempts(t *testing.T) {
	run := issueRun("one", "", "a", "b")
	first := issueReview(run.ID, "first", []string{"a", "b"}, missingAction)
	first.CreatedAt = time.Unix(1, 0)
	for _, status := range []string{"pending", "failed", "skipped", "completed"} {
		t.Run(status, func(t *testing.T) {
			latest := issueReview(run.ID, "next", []string{"b", "a"})
			latest.Status = status
			latest.FollowUps = []ScreenFollowUp{{IssueID: "one/first/1", Screen: 2, Change: "The retry button is here."}}
			run.ScreenReviews = []ScreenReview{latest, first}
			run.ScreenIssues = trackScreenIssues(run, nil)
			if len(run.ScreenIssues) != 1 || run.ScreenIssues[0].Status != "unverified" || run.ScreenIssues[0].Evidence[0].ReviewID != "first" {
				t.Fatal("reordering the same files or a false fix erased evidence", run.ScreenIssues)
			}
			targets := run.ScreenTargets("retry", []string{"b", "a"})
			if len(targets) != 1 || targets[0].Screen != 2 || targets[0].CanVerify {
				t.Fatal("incorrectly targeted unchanged evidence", targets)
			}
		})
	}
	other := missingAction
	other.Title = "Help text cut off"
	other.Observation = "The last line of the note is clipped."
	other.Screen = 2
	renamed := missingAction
	renamed.Title = "Can't start over"
	renamed.Observation = "The problem page says to try again without a control."
	renamed.Screen, renamed.Priority = 2, "medium"
	latest := issueReview(run.ID, "next", []string{"b", "a"}, other, renamed)
	latest.FollowUps = []ScreenFollowUp{{IssueID: "one/first/1", Screen: 2, Finding: 2}}
	run.ScreenReviews = []ScreenReview{latest, first}
	issues := trackScreenIssues(run, nil)
	if len(issues) != 2 || issues[0].Priority != "high" || issues[0].Status != "repeated" || issues[0].Evidence[0].Finding != renamed || issues[1].Status != "new" {
		t.Fatal("lost a distinct issue or split a repeat", issues)
	}
	if run.ScreenReviews[1].Findings[0] != missingAction {
		t.Fatal("original observation was overwritten")
	}
	latest.ScreenIDs = []string{"a", "b"}
	run.ScreenReviews[0] = latest
	if got := trackScreenIssues(run, nil); len(got) != 3 || got[0].Status != "unverified" {
		t.Fatal("cross-image link accepted", got)
	}
}

func TestScreenIssuesKeepGroupedEvidenceAndMatchOlderWording(t *testing.T) {
	run := issueRun("one", "", "a", "b")
	old := ScreenFinding{Screen: 1, Priority: "high", Category: "layout", Title: "Checkout action is clipped at the viewport edge",
		Observation: "The “Checkout” panel extends past the bottom edge. Only the top of its green action button is visible, with its label out of view."}
	repeat := ScreenFinding{Screen: 1, Priority: "medium", Category: "layout", Title: "The checkout form's primary action is cut off",
		Observation: "The “Checkout” panel extends past the viewport. Only the top edge of its bottom green button is visible, with its label out of view."}
	second := repeat
	second.Screen, second.SameAs = 2, 1
	first := issueReview(run.ID, "first", []string{"a"}, old)
	both := issueReview(run.ID, "second", []string{"a", "b"}, repeat, second)
	both.BatchSizes = []int{1, 1}
	both.FindingGroups = both.groupFindings()
	again := second
	again.Screen, again.SameAs = 1, 0
	run.ScreenReviews = []ScreenReview{issueReview(run.ID, "third", []string{"b"}, again), both, first}
	issues := trackScreenIssues(run, nil)
	if len(issues) != 1 || issues[0].Priority != "high" || len(issues[0].Evidence) != 2 || issues[0].Status != "repeated" ||
		issues[0].Evidence[0].ScreenID != "b" || issues[0].Evidence[1].ScreenID != "a" {
		t.Fatal("lost an earlier example", issues)
	}
	changed := repeat
	changed.Observation = strings.Replace(changed.Observation, "Checkout", "Pay later", 1)
	changed.Title = old.Title
	if repeatedObservation(ScreenEvidence{Finding: old}, ScreenEvidence{Finding: changed}) {
		t.Fatal("merged different controls")
	}
}

func TestSameCaptureOnDifferentChecksRetainsBothSteps(t *testing.T) {
	first := issueRun("first", "", "other", "shared")
	old := ScreenFinding{Screen: 1, Category: "clarity", Priority: "low",
		Title:       "Verification notice leaves the current step ambiguous",
		Observation: "The account badge says “Pending,” while “Verify before posting” asks users to open verification to “start a check or see its progress.”"}
	first.ScreenReviews = []ScreenReview{issueReview(first.ID, "a", []string{"shared"}, old)}
	second := issueRun("second", "first", "shared", "other")
	parents := map[string]*Run{"first": first, "second": second}
	second.ScreenIssues = trackScreenIssues(second, parents)
	targets := second.ScreenTargets("b", []string{"shared"})
	if len(targets) != 1 || targets[0].CanVerify {
		t.Fatalf("same pixels must give context, never proof: %+v", targets)
	}
	next := ScreenFinding{Screen: 1, Category: "clarity", Priority: "medium",
		Title:       "Verification banner leaves the current check status unclear",
		Observation: "The “Verify before posting” banner says to “start a check or see its progress,” while the account badge says “Pending.” Neither distinguishes an unstarted check from one already submitted."}
	second.ScreenReviews = []ScreenReview{issueReview(second.ID, "b", []string{"shared"}, next)}
	got := trackScreenIssues(second, parents)
	if len(got) != 1 || got[0].Status != "repeated" || got[0].Priority != "medium" || len(got[0].Evidence) != 2 ||
		got[0].Evidence[0].RunID != second.ID || got[0].Evidence[1].RunID != first.ID {
		t.Fatalf("expected one issue with both observations: %+v", got)
	}
	third := issueRun("third", "second", "updated", "changed")
	third.ScreenIssues = trackScreenIssues(third, parents)
	report := issueReview(third.ID, "c", []string{"updated", "changed"})
	for i := 1; i <= 2; i++ {
		report.FollowUps = append(report.FollowUps, ScreenFollowUp{IssueID: got[0].ID, Screen: i, Change: "Submission status is now explicit."})
		third.ScreenReviews = []ScreenReview{report}
		want := "unverified"
		if i == 2 {
			want = "fixed"
		}
		if got := trackScreenIssues(third, parents); len(got) != 1 || got[0].Status != want {
			t.Fatalf("proof for %d steps, want %s: %+v", i, want, got)
		}
	}

	// Identical chrome can surround unrelated controls or concerns.
	for name, change := range map[string]func(*ScreenFinding){
		"another action": func(f *ScreenFinding) {
			f.Observation = strings.Replace(f.Observation, "Verify before posting", "Cancel", 1)
		},
		"another category": func(f *ScreenFinding) { f.Category = "layout" },
		"another problem":  func(f *ScreenFinding) { f.Title = "Low contrast text" },
	} {
		t.Run(name, func(t *testing.T) {
			other := next
			change(&other)
			second.ScreenReviews = []ScreenReview{issueReview(second.ID, "b", []string{"shared"}, other)}
			if got := trackScreenIssues(second, parents); len(got) != 2 {
				t.Fatalf("merged distinct concerns: %+v", got)
			}
		})
	}
}

func TestScreenFixRejectsAReturnToOlderEvidence(t *testing.T) {
	first := issueRun("first", "", "old")
	first.ScreenReviews = []ScreenReview{issueReview(first.ID, "a", []string{"old"}, missingAction)}
	second := issueRun("second", "first", "changed")
	second.ScreenReviews = []ScreenReview{issueReview(second.ID, "b", []string{"changed"}, missingAction)}
	parents := map[string]*Run{"first": first, "second": second}
	third := issueRun("third", "second", "old")
	third.ScreenIssues = trackScreenIssues(third, parents)
	targets := third.ScreenTargets("c", []string{"old"})
	if len(targets) != 1 || targets[0].CanVerify {
		t.Fatal("return to known problem allowed as proof", targets)
	}
	report := issueReview(third.ID, "c", []string{"old"})
	report.FollowUps = []ScreenFollowUp{{IssueID: targets[0].IssueID, Screen: 1, Change: "A Retry button appears beside the message."}}
	third.ScreenReviews = []ScreenReview{report}
	if got := trackScreenIssues(third, parents); len(got) != 1 || got[0].Status != "unverified" {
		t.Fatal("closed on old pixels", got)
	}
	if lines := third.screenIssueLines(); len(lines) != 2 || !strings.Contains(lines[0], "1 open") || !strings.Contains(lines[1], "Earlier review · Screen 1") {
		t.Fatal("chat lost earlier evidence", lines)
	}
}

func TestScreenFixRequiresAllAffectedStepsAndPositiveEvidence(t *testing.T) {
	// The first run had one identical image in two checks. On a deployment
	// the two captures differ. Both need positive confirmation.
	source := issueRun("old", "", "shared", "shared")
	source.ScreenReviews = []ScreenReview{issueReview("old", "report", []string{"shared"}, missingAction)}
	parents := map[string]*Run{"old": source}
	run := issueRun("new", "old", "first", "second")
	run.ScreenIssues = trackScreenIssues(run, parents)
	if len(run.ScreenIssues) != 1 || run.ScreenIssues[0].Status != "unverified" {
		t.Fatal("no review dropped earlier finding")
	}
	targets := run.ScreenTargets("check", []string{"second", "first"})
	if len(targets) != 2 || !targets[0].CanVerify || !targets[1].CanVerify {
		t.Fatal(targets)
	}
	report := issueReview("new", "check", []string{"second", "first"})
	report.FollowUps = []ScreenFollowUp{{IssueID: targets[0].IssueID, Screen: 1, Change: "A Retry button appears beside the error."}, {IssueID: targets[1].IssueID, Screen: 2, Change: "A Retry button follows the explanation."}}
	for name, mutate := range map[string]func(*Run, *ScreenReview){
		"missing check": func(r *Run, _ *ScreenReview) { r.Results = r.Results[:1] },
		"unchanged": func(r *Run, s *ScreenReview) {
			r.Results[1].ReviewScreens[0].SHA256 = "shared"
			s.ScreenIDs[0] = "shared"
		},
		"failed step":     func(r *Run, _ *ScreenReview) { r.Results[0].StepResults[0].Status = "failed" },
		"wrong step":      func(r *Run, _ *ScreenReview) { r.Results[1].ReviewScreens[0].Step = 2 },
		"unavailable":     func(_ *Run, s *ScreenReview) { s.ScreenLabels[0] = "" },
		"failure":         func(_ *Run, s *ScreenReview) { s.Status = "failed" },
		"partial":         func(_ *Run, s *ScreenReview) { s.Status = "pending" },
		"revoked":         func(_ *Run, s *ScreenReview) { s.Status = "skipped" },
		"unconfirmed":     func(_ *Run, s *ScreenReview) { s.FollowUps = s.FollowUps[:1] },
		"empty change":    func(_ *Run, s *ScreenReview) { s.FollowUps[0].Change = " " },
		"wrong issue":     func(_ *Run, s *ScreenReview) { s.FollowUps[1].IssueID = "other" },
		"duplicate proof": func(_ *Run, s *ScreenReview) { s.FollowUps[1].Screen = 1 },
	} {
		t.Run(name, func(t *testing.T) {
			r := issueRun("new", "old", "first", "second")
			s := issueReview("new", "check", slices.Clone(report.ScreenIDs))
			s.FollowUps = slices.Clone(report.FollowUps)
			mutate(r, &s)
			r.ScreenReviews = []ScreenReview{s}
			if got := trackScreenIssues(r, parents); len(got) != 1 || got[0].Status != "unverified" || len(got[0].Proof) > 0 {
				t.Fatal("false resolution", got)
			}
		})
	}
	run.ScreenReviews = []ScreenReview{report}
	verified := trackScreenIssues(run, parents)
	if len(verified) != 1 || verified[0].Status != "fixed" || len(verified[0].Proof) != 2 || verified[0].Proof[0].ScreenID != "second" {
		t.Fatal("verified fix missing", verified)
	}
	parents[run.ID] = run
	regression := issueRun("third", "new", "first", "shared")
	regression.ScreenReviews = []ScreenReview{issueReview("third", "regression", []string{"shared"}, missingAction)}
	if got := trackScreenIssues(regression, parents); len(got) != 1 || got[0].Status != "reopened" || len(got[0].Proof) != 0 {
		t.Fatal("regression remained closed", got)
	}
	report.Findings = []ScreenFinding{missingAction}
	run.ScreenReviews[0] = report
	if got := trackScreenIssues(run, parents); len(got) != 1 || got[0].Status != "repeated" {
		t.Fatal("positive finding lost to contradictory proof", got)
	}
	run.ProjectID = "different"
	run.ScreenReviews = nil
	if got := trackScreenIssues(run, parents); len(got) > 0 {
		t.Fatal("project boundary crossed", got)
	}
	run.ProjectID = source.ProjectID
	source.ScreenReviews[0].CreatedAt = run.CreatedAt.Add(time.Second)
	if got := trackScreenIssues(run, parents); len(got) > 0 {
		t.Fatal("a later review rewrote the original timeline", got)
	}
}
