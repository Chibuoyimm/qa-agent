package qa_test

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

func TestWholeAppChecksRespectApprovalTargetAndRevision(t *testing.T) {
	ctx := t.Context()
	_, db := testStore(t)
	const target, otherTarget = "http://localhost:4174", "http://localhost:4175"
	store := qa.NewStore(db, map[string]bool{target: true, otherTarget: true})
	app, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Checkout", BaseURL: target})
	if err != nil {
		t.Fatal(err)
	}
	other, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Other", BaseURL: target})
	if err != nil {
		t.Fatal(err)
	}
	check := qa.ScenarioInput{Name: "Checkout", ExpectedOutcome: "Receipt", Approved: true, Steps: []qa.Step{{Action: "assert_path", Path: "/receipt"}}}
	if _, err := store.CreateScenario(ctx, other.ID, check); err != nil {
		t.Fatal(err)
	}
	for i := range 13 {
		check.Name = fmt.Sprintf("Version %d", i)
		if _, err := store.CreateScenario(ctx, app.ID, check); err != nil {
			t.Fatal(err)
		}
	}
	task, err := store.CreateTask(ctx, app.ID, qa.TaskInput{RequestID: strings.Repeat("b", 32), Prompt: "Test checkout", Title: "Checkout", ProjectWide: true})
	if err != nil {
		t.Fatal(err)
	}
	for i, url := range []string{target, otherTarget} {
		turn, _, err := store.BeginTaskChat(ctx, app.ID, task.ID, fmt.Sprintf("%032x", i), task.Request, "draft")
		if err != nil {
			t.Fatal(err)
		}
		check.Name, check.Approved = "Version 0", false
		check.Steps[0].Path = fmt.Sprintf("/updated/%d", i)
		if _, err := store.FinishChat(ctx, app.ID, turn.ID, "Review", &qa.Proposal{Scenarios: []qa.ScenarioInput{check}}); err != nil {
			t.Fatal(err)
		}
		if _, err := store.ApproveTask(ctx, app.ID, task.ID, qa.TaskApprovalInput{TurnID: turn.ID, BaseURL: url, Drafts: []qa.ReviewedDraft{{Index: 0, ScenarioInput: check}}}); err != nil {
			t.Fatal(err)
		}
	}
	checks, err := store.WholeAppChecks(ctx, app)
	if err != nil || len(checks) != 13 {
		t.Fatalf("expected 13 distinct project checks, got %d: %v", len(checks), err)
	}
	if checks[0].Name != "Version 0" || checks[0].Draft.Steps[0].Path != "/updated/0" || checks[0].Draft.Approved {
		t.Fatal("expected the latest local revision, with no inherited approval")
	}
}

func TestWholeAppDraftHistoryStopsAtReview(t *testing.T) {
	ctx := t.Context()
	store, _ := testStore(t)
	app, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Shop", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	const prompt = "Test the whole shop"
	draft := qa.ScenarioInput{Name: "Receipt", ExpectedOutcome: "Receipt shown", Steps: []qa.Step{{Action: "assert_path", Path: "/receipt"}}}
	omitted := qa.ScenarioInput{Name: "Basket", ExpectedOutcome: "Basket shown", Steps: []qa.Step{{Action: "assert_path", Path: "/basket"}}}
	for i, want := range []int{1, 0, 1} {
		task, err := store.CreateTask(ctx, app.ID, qa.TaskInput{RequestID: fmt.Sprintf("%032x", i), Prompt: prompt, Title: "Shop", ProjectWide: true})
		if err != nil {
			t.Fatal(err)
		}
		turn, _, err := store.BeginTaskChat(ctx, app.ID, task.ID, fmt.Sprintf("%032x", i+10), prompt, "draft")
		if err != nil {
			t.Fatal(err)
		}
		plan := &qa.Proposal{Scenarios: []qa.ScenarioInput{draft, omitted}, WholeApp: &qa.WholeAppPlan{}}
		if _, err := store.FinishChat(ctx, app.ID, turn.ID, "Review", plan); err != nil {
			t.Fatal(err)
		}
		if i == 1 {
			_, err := store.ApproveTask(ctx, app.ID, task.ID, qa.TaskApprovalInput{TurnID: turn.ID, Drafts: []qa.ReviewedDraft{{Index: 0, ScenarioInput: draft}}})
			if err != nil {
				t.Fatal(err)
			}
		}
		history, err := store.EarlierWholeAppDrafts(ctx, app.ID, strings.ToLower(prompt))
		// The partial approval also closes older drafts. New unreviewed
		// checks can be retained again after that review.
		if err != nil || len(history) != want {
			t.Fatalf("after draft %d got %d previous plans: %v", i, len(history), err)
		}
	}
}

func TestWorkspaceApprovalCoverageAndFrozenRecheck(t *testing.T) {
	store, db := testStore(t)
	ctx := context.Background()
	store = qa.NewStore(db, map[string]bool{"http://localhost:4174": true, "http://localhost:4175": true})
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Workspace flow", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	task, err := store.CreateTask(ctx, project.ID, qa.TaskInput{RequestID: strings.Repeat("a", 32), Prompt: "Check report access", Title: "Report access", JourneyName: "Report access"})
	if err != nil {
		t.Fatal(err)
	}
	other, err := store.CreateTask(ctx, project.ID, qa.TaskInput{RequestID: strings.Repeat("b", 32), Prompt: "Check sign in", Title: "Sign in", JourneyName: "Sign in"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateTask(ctx, project.ID, qa.TaskInput{RequestID: task.ID, Prompt: task.Request, Title: task.Title, JourneyName: "Report access"}); err != nil {
		t.Fatal("idempotent task", err)
	}
	first, _, err := store.BeginTaskChat(ctx, project.ID, task.ID, strings.Repeat("c", 32), task.Request, "first")
	if err != nil {
		t.Fatal(err)
	}
	second, _, err := store.BeginTaskChat(ctx, project.ID, other.ID, strings.Repeat("d", 32), other.Request, "second")
	if err != nil {
		t.Fatal("other task blocked by pending chat", err)
	}
	draft := qa.ScenarioInput{Name: "Report hidden", ExpectedOutcome: "The removed account cannot see the report", Steps: []qa.Step{{Action: "navigate", Path: "/report"}, {Action: "assert_visible", TestID: "access-denied"}}}
	if _, err := store.FinishChat(ctx, project.ID, first.ID, "Review this check", &qa.Proposal{Scenarios: []qa.ScenarioInput{{Name: "Different check"}, draft}, WholeApp: &qa.WholeAppPlan{
		NeedsSetup: []qa.SetupJourney{{Name: "Recover access"}}, Sources: []qa.SourceSurvey{{Repository: "team/app", CommitSHA: "pinned", Role: "frontend"}},
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.FinishChat(ctx, project.ID, second.ID, "Need the sign-in requirement", &qa.Proposal{Questions: []string{"What should happen?"}}); err != nil {
		t.Fatal(err)
	}
	unreviewed, err := store.Coverage(ctx, project.ID)
	if err != nil || len(unreviewed.Plans) != 1 || len(unreviewed.Plans[0].AwaitingReview) != 2 || len(unreviewed.Plans[0].Omitted) != 0 {
		t.Fatalf("unapproved drafts counted as omitted: %+v %v", unreviewed.Plans, err)
	}
	page, err := store.ListTaskChat(ctx, project.ID, task.ID, 0)
	if err != nil || len(page.Turns) != 1 || page.Turns[0].ID != first.ID {
		t.Fatalf("task history leaked: %+v %v", page, err)
	}
	input := qa.TaskApprovalInput{TurnID: first.ID, Drafts: []qa.ReviewedDraft{{Index: 1, ScenarioInput: draft}}}
	approval, err := store.ApproveTask(ctx, project.ID, task.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	repeated, err := store.ApproveTask(ctx, project.ID, task.ID, input)
	if err != nil || !reflect.DeepEqual(approval, repeated) {
		t.Fatal("approval duplicated", err)
	}
	if _, err := store.ApproveTask(ctx, project.ID, other.ID, input); !errors.Is(err, qa.ErrNotFound) {
		t.Fatalf("cross-task proposal allowed: %v", err)
	}
	scenarios, err := store.ListScenarios(ctx, project.ID)
	if err != nil || len(scenarios) != 1 || scenarios[0].JourneyID != task.JourneyID {
		t.Fatalf("duplicate or ungrouped checks: %+v %v", scenarios, err)
	}
	invalidTarget := qa.ChatRunInput{TaskID: task.ID, RequestID: strings.Repeat("d", 32), Prompt: "Run approved checks", Action: "selected", ScenarioIDs: approval.ScenarioIDs, Mode: "advisory", BaseURL: "https://unknown.test"}
	if _, err := store.CreateChatRun(ctx, project.ID, invalidTarget, "invalid"); !errors.Is(err, qa.ErrInvalid) {
		t.Fatalf("unexpected result for an unconfigured deployment: %v", err)
	}
	turn, err := store.CreateChatRun(ctx, project.ID, qa.ChatRunInput{TaskID: task.ID, RequestID: strings.Repeat("e", 32), Prompt: "Run approved checks", Action: "selected", ScenarioIDs: approval.ScenarioIDs, Mode: "advisory"}, "run")
	if err != nil {
		t.Fatal(err)
	}
	run, lease, _, found, err := store.ClaimRun(ctx, "workspace-worker")
	if err != nil || !found || run.ID != turn.RunID || run.TaskID != task.ID {
		t.Fatalf("task run: %+v %v", run, err)
	}
	result := qa.ScenarioResult{ScenarioID: approval.ScenarioIDs[0], Status: "failed", Message: "Report was visible", Artifacts: []qa.Artifact{}}
	if _, err := store.CompleteRun(ctx, run.ID, qa.CompleteInput{LeaseToken: lease, Results: []qa.ScenarioResult{result}}); err != nil {
		t.Fatal(err)
	}
	review, err := store.ReviewFinding(ctx, run.ID, qa.FindingReview{ScenarioID: result.ScenarioID, Status: "Confirmed issue", Owner: "Engineering"})
	if err != nil || review.UpdatedAt.IsZero() {
		t.Fatal(err)
	}
	if _, err := store.ReviewFinding(ctx, run.ID, qa.FindingReview{ScenarioID: result.ScenarioID, Status: "Works as intended"}); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("missing reason accepted")
	}
	answerID := strings.Repeat("7", 32)
	answer, err := store.ExplainRun(ctx, project.ID, task.ID, answerID, "Why did this fail?", run.ID, "explain")
	if err != nil || answer.RunID != "" || !strings.Contains(answer.Reply, result.Message) || !strings.Contains(answer.Reply, "Recover access") || !strings.Contains(answer.Reply, "Different check") {
		t.Fatalf("missing failure evidence or scope: %+v %v", answer, err)
	}
	again, err := store.ExplainRun(ctx, project.ID, task.ID, answerID, answer.Prompt, run.ID, "explain")
	if err != nil || again.ID != answer.ID || again.Reply != answer.Reply {
		t.Fatal("duplicate result question", err)
	}
	if _, err := store.ExplainRun(ctx, "other", task.ID, answerID, answer.Prompt, run.ID, "explain"); !errors.Is(err, qa.ErrNotFound) {
		t.Fatal("result visible across projects", err)
	}
	if runs, err := store.ListRuns(ctx, project.ID); err != nil || len(runs) != 1 {
		t.Fatal("explanation dispatched a run", err)
	}
	// A later edit cannot alter the expectations used by the recheck.
	if _, err := db.Exec(ctx, `UPDATE scenarios SET expected_outcome='A different new expectation' WHERE id=$1`, result.ScenarioID); err != nil {
		t.Fatal(err)
	}
	recheckInput := qa.RecheckInput{RequestID: strings.Repeat("f", 32), BaseURL: "http://localhost:4175", Mode: "advisory"}
	recheck, err := store.RecheckRun(ctx, run.ID, recheckInput)
	if err != nil {
		t.Fatal(err)
	}
	if len(recheck.Scopes) != 1 || !reflect.DeepEqual(recheck.Scenarios, run.Scenarios) || recheck.TaskID != task.ID || recheck.SourceRunID != run.ID || recheck.BaseURL != "http://localhost:4175" {
		t.Fatalf("recheck changed proof: %+v", recheck)
	}
	for _, id := range []string{run.ID, recheck.ID} {
		got, err := store.GetRun(ctx, id)
		if err != nil || len(got.Scopes) != 1 {
			t.Fatalf("missing original scope: %+v %v", got.Scopes, err)
		}
		scope := got.Scopes[0]
		if scope.TurnID != first.ID || !reflect.DeepEqual(scope.NeedsSetup, []string{"Recover access"}) || !reflect.DeepEqual(scope.Omitted, []string{"Different check"}) || len(scope.Sources) != 1 || scope.Sources[0].CommitSHA != "pinned" {
			t.Fatalf("wrong scope: %+v", scope)
		}
	}
	for _, target := range []string{project.BaseURL, recheck.BaseURL, ""} {
		cov, err := store.CoverageForTarget(ctx, project.ID, target)
		if err != nil || len(cov.Plans) != 1 || len(cov.Plans[0].NeedsSetup) != 1 || len(cov.Plans[0].Omitted) != 1 {
			t.Fatalf("lost unsaved gap at %q: %+v %v", target, cov.Plans, err)
		}
	}
	replay, err := store.RecheckRun(ctx, run.ID, recheckInput)
	if err != nil || replay.ID != recheck.ID || !reflect.DeepEqual(replay.Scopes, recheck.Scopes) {
		t.Fatal("duplicate recheck", err)
	}
	if _, err := store.RecheckRun(ctx, run.ID, qa.RecheckInput{RequestID: strings.Repeat("1", 32), BaseURL: "http://unapproved.test", Mode: "advisory"}); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("unapproved target accepted", err)
	}
	claimed, lease, _, found, err := store.ClaimRun(ctx, "workspace-worker")
	if err != nil || !found || claimed.ID != recheck.ID {
		t.Fatal("recheck claim", err)
	}
	result.Status = "passed"
	result.Message = "Access denied"
	if _, err := store.CompleteRun(ctx, recheck.ID, qa.CompleteInput{LeaseToken: lease, Results: []qa.ScenarioResult{result}}); err != nil {
		t.Fatal(err)
	}
	coverage, err := store.Coverage(ctx, project.ID)
	if err != nil || len(coverage.Journeys) != 2 || len(coverage.Checks) != 1 || coverage.Checks[0].Result.Status != "passed" || coverage.Checks[0].RunID != recheck.ID {
		t.Fatalf("coverage double-counted or stale: %+v %v", coverage, err)
	}
	original, err := store.GetRun(ctx, run.ID)
	if err != nil || original.Status != "failed" || original.Scenarios[0].ExpectedOutcome != draft.ExpectedOutcome {
		t.Fatal("original evidence lost", err)
	}
	// A later environment failure retains the earlier pass and its deployment.
	attempt, err := store.RecheckRun(ctx, recheck.ID, qa.RecheckInput{RequestID: strings.Repeat("9", 32), BaseURL: run.BaseURL, Mode: "advisory"})
	if err != nil {
		t.Fatal(err)
	}
	claimed, lease, _, found, err = store.ClaimRun(ctx, "workspace-worker")
	if err != nil || !found || claimed.ID != attempt.ID {
		t.Fatal("third claim", err)
	}
	result.Status = "error"
	if _, err = store.CompleteRun(ctx, attempt.ID, qa.CompleteInput{LeaseToken: lease, Results: []qa.ScenarioResult{result}}); err != nil {
		t.Fatal(err)
	}
	for target, wantVerified := range map[string]string{"": recheck.ID, run.BaseURL: run.ID, recheck.BaseURL: recheck.ID} {
		report, err := store.CoverageForTarget(ctx, project.ID, target)
		if err != nil || len(report.Checks) != 1 || report.Checks[0].LastVerified == nil || report.Checks[0].LastVerified.RunID != wantVerified {
			t.Fatalf("coverage on %q: %+v %v", target, report, err)
		}
		if target != recheck.BaseURL && report.Checks[0].Result.Status != "error" {
			t.Fatal("latest inconclusive attempt hidden")
		}
	}
	// Unrun requests can outnumber the history page without hiding an older
	// request title attached to one of the displayed runs.
	_, err = db.Exec(ctx, `INSERT INTO testing_tasks(id,project_id,journey_id,title,request,request_sha256)
    SELECT md5('new request ' || n),project_id,journey_id,'New request','A newer request',request_sha256
    FROM testing_tasks CROSS JOIN generate_series(1,101) AS n WHERE id=$1`, task.ID)
	if err != nil {
		t.Fatal(err)
	}
	historyTasks, err := store.ListTasks(ctx, project.ID, true)
	if err != nil || len(historyTasks) != 1 || historyTasks[0].Title != task.Title {
		t.Fatalf("missing request name in run history: %+v %v", historyTasks, err)
	}
}

func TestTaskDiscoveryScopeAndRetry(t *testing.T) {
	store, _ := testStore(t)
	ctx := context.Background()
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Discovery flow", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	task, err := store.CreateTask(ctx, project.ID, qa.TaskInput{RequestID: strings.Repeat("a", 32), Title: "Explore", Prompt: "Explore login", JourneyName: "Login"})
	if err != nil {
		t.Fatal(err)
	}
	input := qa.TaskDiscoveryInput{DiscoveryInput: qa.DiscoveryInput{StartPath: "/", MaxPages: 3}}
	discovery, err := store.DiscoverTask(ctx, project.ID, task.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	repeated, err := store.DiscoverTask(ctx, project.ID, task.ID, input)
	if err != nil || discovery.ID != repeated.ID {
		t.Fatal("retry created duplicate discovery", err)
	}
	saved, err := store.GetTask(ctx, project.ID, task.ID)
	if err != nil || saved.DiscoveryID != discovery.ID {
		t.Fatal("discovery not attached", err)
	}
	other, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Other", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.DiscoverTask(ctx, other.ID, task.ID, input); !errors.Is(err, qa.ErrNotFound) {
		t.Fatal("cross project task accepted", err)
	}
	if _, err := store.CreateTask(ctx, other.ID, qa.TaskInput{RequestID: strings.Repeat("b", 32), Title: "Other", Prompt: "Other journey", JourneyID: task.JourneyID}); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("cross-project journey accepted", err)
	}
}

func TestTaskTemporaryAccountsAreScopedAtApproval(t *testing.T) {
	ctx := t.Context()
	_, db := testStore(t)
	const target, other = "http://localhost:4174", "http://localhost:4175"
	store := qa.NewStore(db, map[string]bool{target: true, other: true})
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Identity", BaseURL: target})
	if err != nil {
		t.Fatal(err)
	}
	task, err := store.CreateTask(ctx, project.ID, qa.TaskInput{RequestID: strings.Repeat("a", 32), Prompt: "Test review", Title: "Review", JourneyName: "Review"})
	if err != nil {
		t.Fatal(err)
	}
	turn, _, err := store.BeginTaskChat(ctx, project.ID, task.ID, strings.Repeat("b", 32), "Test review", "request")
	if err != nil {
		t.Fatal(err)
	}
	profile := qa.FixtureProfile{ID: "local_review", ProjectID: project.ID, Origins: []string{target}, Accounts: []qa.TemporaryAccount{{Alias: "member", Role: "customer", Verification: "pending", Status: "active"}}}
	draft := qa.ScenarioInput{Name: "Review", ExpectedOutcome: "Reviewer can open the account", Steps: []qa.Step{
		{Action: "prepare_fixture", Value: &profile.ID},
		{Action: "navigate", Path: "/staff"},
		{Action: "assert_visible", Locator: &qa.ElementLocator{WithinAccount: "member", Role: "button", Name: "Review"}},
		{Action: "cleanup_fixture", Value: &profile.ID},
	}}
	if _, err = store.FinishChat(ctx, project.ID, turn.ID, "Review", &qa.Proposal{Scenarios: []qa.ScenarioInput{draft}}); err != nil {
		t.Fatal(err)
	}
	in := qa.TaskApprovalInput{TurnID: turn.ID, Drafts: []qa.ReviewedDraft{{Index: 0, ScenarioInput: draft}}}
	for _, test := range []struct {
		target   string
		profiles []qa.FixtureProfile
	}{
		{target, nil}, {other, []qa.FixtureProfile{profile}},
		{target, []qa.FixtureProfile{{ID: profile.ID, ProjectID: strings.Repeat("c", 32), Origins: profile.Origins, Accounts: profile.Accounts}}},
		{target, []qa.FixtureProfile{{ID: profile.ID, ProjectID: project.ID, Origins: profile.Origins, Accounts: []qa.TemporaryAccount{{Alias: "other"}}}}},
	} {
		in.BaseURL, in.FixtureProfiles = test.target, test.profiles
		if _, err = store.ApproveTask(ctx, project.ID, task.ID, in); !errors.Is(err, qa.ErrInvalid) {
			t.Fatalf("accepted incompatible test setup: %v", err)
		}
	}
	in.BaseURL, in.FixtureProfiles = target, []qa.FixtureProfile{profile}
	approval, err := store.ApproveTask(ctx, project.ID, task.ID, in)
	if err != nil || len(approval.ScenarioIDs) != 1 {
		t.Fatal("matching account setup did not approve", err)
	}
}

func TestOutcomeEditCannotApproveUnchangedAssertions(t *testing.T) {
	store, _ := testStore(t)
	ctx := context.Background()
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Approval regression", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	task, err := store.CreateTask(ctx, project.ID, qa.TaskInput{RequestID: strings.Repeat("a", 32), Prompt: "Check sign in", Title: "Sign in", JourneyName: "Sign in"})
	if err != nil {
		t.Fatal(err)
	}
	turn, _, err := store.BeginTaskChat(ctx, project.ID, task.ID, strings.Repeat("b", 32), "Check sign in", "request")
	if err != nil {
		t.Fatal(err)
	}
	value := "Sign in"
	draft := qa.ScenarioInput{Name: "Sign in", ExpectedOutcome: "The button says Sign in", Steps: []qa.Step{{Action: "navigate", Path: "/"}, {Action: "assert_text", TestID: "submit", Value: &value}}}
	if _, err = store.FinishChat(ctx, project.ID, turn.ID, "Review", &qa.Proposal{Scenarios: []qa.ScenarioInput{draft}}); err != nil {
		t.Fatal(err)
	}
	draft.ExpectedOutcome = "The button says Continue"
	input := qa.TaskApprovalInput{TurnID: turn.ID, Drafts: []qa.ReviewedDraft{{Index: 0, ScenarioInput: draft}}}
	if _, err = store.ApproveTask(ctx, project.ID, task.ID, input); !errors.Is(err, qa.ErrInvalid) {
		t.Fatalf("prose-only edit accepted: %v", err)
	}
	draft.Steps[0].Path = "/login"
	if _, err = store.ApproveTask(ctx, project.ID, task.ID, input); !errors.Is(err, qa.ErrInvalid) {
		t.Fatalf("navigation edit bypassed guard: %v", err)
	}
	checks, err := store.ListScenarios(ctx, project.ID)
	if err != nil || len(checks) != 0 {
		t.Fatalf("rejected approval saved checks: %v", err)
	}
	revised := "Continue"
	draft.Steps[1].Value = &revised
	if _, err = store.ApproveTask(ctx, project.ID, task.ID, input); err != nil {
		t.Fatal(err)
	}
}

func TestPlanningKeepsAlertExpectationsWithoutReusingFormInput(t *testing.T) {
	store, _ := testStore(t)
	ctx := t.Context()
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Sign in", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	input, message := "invalid-example", "Please enter a valid email."
	_, err = store.CreateScenario(ctx, project.ID, qa.ScenarioInput{
		Name: "Sign in rejects a malformed email", ExpectedOutcome: "The email error appears", Approved: true,
		Steps: []qa.Step{
			{Action: "navigate", Path: "/login"},
			{Action: "fill", TestID: "email", Value: &input},
			{Action: "click", TestID: "submit"},
			{Action: "assert_invalid", TestID: "email"},
			{Action: "assert_alert", Value: &message},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	prior, err := store.PlanningChecks(ctx, project, "test sign in")
	if err != nil || len(prior) != 1 || len(prior[0].Steps) != 5 {
		t.Fatalf("missing prior sign-in check: %v", err)
	}
	steps := prior[0].Steps
	if steps[1].Value != nil || steps[3].TestID != "email" || steps[4].Value == nil || *steps[4].Value != message {
		t.Fatal("planning should retain the field and alert expectation and omit private inputs")
	}
}

func TestVerifiedAccessRequiresSuccessfulScopedDiscovery(t *testing.T) {
	store, _ := testStore(t)
	ctx := context.Background()
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Access", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	setup := approvedScenario(t, store, project.ID)
	discovery, err := store.CreateDiscovery(ctx, project.ID, qa.DiscoveryInput{StartPath: "/", MaxPages: 1, SetupScenarioID: setup.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = store.SaveVerifiedAccess(ctx, project.ID, discovery.ID); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("unverified access accepted", err)
	}
	_, lease, _, found, err := store.ClaimDiscovery(ctx, "worker")
	if err != nil || !found {
		t.Fatal(err)
	}
	if _, err = store.CompleteDiscovery(ctx, discovery.ID, qa.CompleteDiscoveryInput{LeaseToken: lease, Result: discoveryResult()}); err != nil {
		t.Fatal(err)
	}
	other, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Other", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = store.SaveVerifiedAccess(ctx, other.ID, discovery.ID); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("foreign access accepted", err)
	}
	saved, err := store.SaveVerifiedAccess(ctx, project.ID, discovery.ID)
	if err != nil || saved.SetupScenarioID != setup.ID || saved.VerifiedAt == nil {
		t.Fatalf("default setup missing: %+v %v", saved, err)
	}
	loaded, err := store.GetVerifiedAccess(ctx, project.ID)
	if err != nil || loaded.DiscoveryID != discovery.ID {
		t.Fatal("default not persisted", err)
	}
}
