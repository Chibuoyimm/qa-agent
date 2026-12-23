package httpapi_test

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/httpapi"
	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
	"github.com/Chibuoyimm/qa-agent/internal/repository"
)

func TestPlanningUsesProjectEvidence(t *testing.T) {
	ctx := t.Context()
	const target = "http://localhost:4174"
	store := qa.NewStore(boundaryDB(t), map[string]bool{target: true})
	app, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Customer portal", BaseURL: target})
	if err != nil {
		t.Fatal(err)
	}
	other, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Another team", BaseURL: target})
	if err != nil {
		t.Fatal(err)
	}
	const source = "Login form is now on /account/login"
	revision, err := store.CreateRepositorySnapshot(ctx, app.ID, repository.Snapshot{
		Provider: "github", Role: "frontend", Repository: "shop/ui", Ref: "feature/login", CommitSHA: strings.Repeat("a", 40),
		ContentSHA256: strings.Repeat("b", 64), Files: []repository.File{{Path: "account.tsx", Content: source}}, TotalBytes: len(source),
	})
	if err != nil {
		t.Fatal(err)
	}
	seed := func(project, name string, approved bool, steps ...qa.Step) qa.Scenario {
		t.Helper()
		s, err := store.CreateScenario(ctx, project, qa.ScenarioInput{Name: name, ExpectedOutcome: name + " works", Approved: approved, Steps: steps})
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	fill, ref := "private input", "QA_TEST_CUSTOMER"
	test := []qa.Step{
		{Action: "navigate", Path: "/login"}, {Action: "fill", TestID: "user", SecretEnv: &ref},
		{Action: "fill", TestID: "other", Value: &fill}, {Action: "click", TestID: "submit"},
		{Action: "assert_path", Path: "/dashboard"},
	}
	ok := seed(app.ID, "Customer sign-in", true, test...)
	failed := seed(app.ID, "Order count after login", true, test...)
	seed(other.ID, "Foreign sign-in", true, test...)
	seed(app.ID, "Draft sign-in", false, test...)
	seed(app.ID, "Unrelated status", true, qa.Step{Action: "assert_visible", TestID: "refund"})
	seed(app.ID, "Review the design", true, qa.Step{Action: "assert_visible", TestID: "product-design"})
	seed(app.ID, "New registration", true, qa.Step{Action: "assert_visible", TestID: "register"})
	signup, err := store.PlanningChecks(ctx, app, "can we test sign up?")
	if err != nil || len(signup) != 1 || signup[0].Name != "New registration" {
		t.Fatalf("registration and sign-in should not be confused: %v %+v", err, signup)
	}
	phase, fixture, private := "Order", "previous_buyers", "QA_TEST_TEMPORARY"
	long := []qa.Step{{Action: "prepare_fixture", Value: &fixture}}
	for range 35 {
		long = append(long, qa.Step{Action: "phase", Value: &phase})
	}
	long = append(long, qa.Step{Action: "navigate", Path: "/legacy/login"}, qa.Step{Action: "fill", TestID: "email", SecretEnv: &private},
		qa.Step{Action: "assert_path", Path: "/customer-home"}, qa.Step{Action: "cleanup_fixture", Value: &fixture})
	seed(app.ID, "Customer orders", true, long...)
	all, err := store.PlanningChecks(ctx, app, "test the whole app end to end")
	if err != nil || len(all) != 6 {
		t.Fatalf("expected all six approved project checks for a general request: %v (%d checks)", err, len(all))
	}
	run, err := store.CreateRun(ctx, app.ID, qa.RunInput{Mode: "advisory", ScenarioIDs: []string{ok.ID, failed.ID}})
	if err != nil {
		t.Fatal(err)
	}
	_, lease, _, claimed, err := store.ClaimRun(ctx, "runner")
	if err != nil || !claimed {
		t.Fatalf("claim: %v", err)
	}
	run, err = store.CompleteRun(ctx, run.ID, qa.CompleteInput{LeaseToken: lease, Results: []qa.ScenarioResult{
		{ScenarioID: ok.ID, Status: "passed"}, {ScenarioID: failed.ID, Status: "failed", Message: "private runner details"},
	}})
	if err != nil || run.Status != "failed" {
		t.Fatalf("mixed run: %v %s", err, run.Status)
	}

	access, err := store.VerifySignIn(ctx, app.ID, qa.SignInInput{Approved: true, Target: target, Path: "/login", Identifier: "Email", Password: "Password", Submit: "Continue", SuccessRole: "heading", SuccessName: "My workspace"})
	if err != nil {
		t.Fatal(err)
	}
	_, lease, _, claimed, err = store.ClaimDiscovery(ctx, "runner")
	if err != nil || !claimed {
		t.Fatalf("claim discovery: %v", err)
	}
	_, err = store.CompleteDiscovery(ctx, access.ID, qa.CompleteDiscoveryInput{LeaseToken: lease, Result: &qa.DiscoveryResult{
		Pages:    []qa.DiscoveryPage{{Path: "/dashboard", Title: "Customer", Headings: []string{"My workspace"}, Links: []qa.DiscoveryLink{}, Elements: []qa.DiscoveryElement{}}},
		Warnings: []string{},
	}})
	if err != nil {
		t.Fatal(err)
	}

	const prompt = "can we test sign in?"
	calls := 0
	p, err := planner.New("fixture", "managed", transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		var body struct{ Input string }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			return nil, err
		}
		for _, want := range []string{prompt, source, "approved_access_steps", "My workspace", ref, "/customer-home", `"name":"Customer sign-in","status":"passed"`, `"name":"Order count after login","status":"failed"`, "Eligible buyers", "Project reviewers", "QA_TEST_REVIEWER_EMAIL"} {
			if !strings.Contains(body.Input, want) {
				t.Errorf("request %d missing %q", calls, want)
			}
		}
		for _, forbidden := range []string{"Foreign sign-in", "Draft sign-in", "Unrelated status", "Review the design", "private runner details", fill, private, "Other environment", "Unused profile", "Foreign reviewers", "QA_TEST_FOREIGN_EMAIL"} {
			if strings.Contains(body.Input, forbidden) {
				t.Errorf("request %d included %q", calls, forbidden)
			}
		}
		if strings.Count(body.Input, source) != 1 {
			t.Error("same source was attached twice")
		}
		output := `{"scenarios":[{"name":"Sign in","expected_outcome":"Customer home opens","steps":[{"action":"prepare_fixture","value":"previous_buyers"},{"action":"navigate","path":"/account/login"},{"action":"fill","test_id":"email","secret_env":"QA_TEST_REGISTERED"},{"action":"click","test_id":"submit"},{"action":"assert_path","path":"/customer-home"},{"action":"cleanup_fixture","value":"previous_buyers"}]}],"questions":[],"assumptions":[],"setup_actions":[]}`
		if calls == 1 {
			output = strings.Replace(output, `{"action":"assert_path","path":"/customer-home"}`, `{"action":"assert_text","value":"Done"}`, 1)
		}
		if calls == 2 && !strings.Contains(body.Input, "assert_text requires one valid target") {
			t.Error("missing specific validation feedback")
		}
		text, _ := json.Marshal(output)
		reply := `{"status":"completed","output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":` + string(text) + `}]}]}`
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(reply))}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	repos := repository.New(transportFunc(func(*http.Request) (*http.Response, error) {
		t.Error("import-only source should use the saved revision")
		return nil, repository.ErrUpstream
	}))
	a := httpapi.New(store, p, repos, "operator", "worker", slog.New(slog.NewTextHandler(io.Discard, nil)))
	a.FixtureProfiles = []qa.FixtureProfile{
		{ID: fixture, Name: "Eligible buyers", Origins: []string{target}, SecretRefs: []string{"QA_TEST_REGISTERED"}},
		{ID: "wrong", Name: "Other environment", Origins: []string{"http://localhost:4444"}},
		{ID: "unused", Name: "Unused profile", Origins: []string{target}},
		{ID: "local", Name: "Project reviewers", ProjectID: app.ID, Origins: []string{target}, SecretRefs: []string{"QA_TEST_REVIEWER_EMAIL"}, Accounts: []qa.TemporaryAccount{{Alias: "reviewer", Role: "operations"}}},
		{ID: "foreign", Name: "Foreign reviewers", ProjectID: other.ID, Origins: []string{target}, SecretRefs: []string{"QA_TEST_FOREIGN_EMAIL"}, Accounts: []qa.TemporaryAccount{{Alias: "foreign", Role: "operations"}}},
	}
	task, err := store.CreateTask(ctx, app.ID, qa.TaskInput{Title: "Sign in", JourneyName: "Login", Prompt: prompt, RequestID: strings.Repeat("a", 32)})
	if err != nil {
		t.Fatal(err)
	}
	root := "/api/projects/" + app.ID
	path := root + "/tasks/" + task.ID + "/chat"
	call := func(path string, input map[string]any, code int) []byte {
		t.Helper()
		raw, _ := json.Marshal(input)
		request := httptest.NewRequest("POST", path, bytes.NewReader(raw))
		request.Header.Set("Authorization", "Bearer operator")
		w := httptest.NewRecorder()
		a.Handler().ServeHTTP(w, request)
		if w.Code != code {
			t.Fatalf("got %d want %d: %s", w.Code, code, w.Body.String())
		}
		return w.Body.Bytes()
	}
	input := map[string]any{"request_id": strings.Repeat("b", 32), "prompt": prompt, "model": "fixture", "consent": true, "credential_mode": "managed", "project_refs": map[string]string{revision.ID: revision.Ref}}
	var turn qa.ChatTurn
	raw := call(path, input, 200)
	if err := json.Unmarshal(raw, &turn); err != nil || turn.Proposal == nil || turn.Proposal.Evidence == nil {
		t.Fatalf("missing draft %v", err)
	}
	e := turn.Proposal.Evidence
	if len(e.Sources) != 1 || e.Sources[0].Commit != revision.CommitSHA || len(e.Checks) != 3 || !e.VerifiedSignIn || len(e.ProposedData) != 1 || len(turn.Proposal.Scenarios) != 1 || turn.Proposal.Scenarios[0].Approved || turn.RunID != "" {
		t.Fatalf("expected a grounded, unapproved draft: %+v", e)
	}
	for _, secret := range []string{source, private, fill, "private runner details", "Other environment"} {
		if bytes.Contains(raw, []byte(secret)) {
			t.Error("source or private material in receipt", secret)
		}
	}
	call(path, input, 200)
	if calls != 2 {
		t.Fatal("replay repeated model work")
	}
	input["request_id"] = strings.Repeat("c", 32)
	input["prompt"] = "Please include validation too"
	call(path, input, 200)
	delete(input, "request_id")
	input["prompt"] = prompt
	input["repository_snapshot_ids"] = []string{revision.ID}
	var standalone qa.Proposal
	raw = call(root+"/proposals", input, 200)
	if json.Unmarshal(raw, &standalone) != nil || standalone.Evidence == nil || len(standalone.Evidence.Sources) != 0 || len(standalone.RepositorySnapshots) != 1 {
		t.Fatal("explicit selection should replace automatic context for the same source")
	}
	input["project_refs"] = map[string]string{revision.ID: "different"}
	call(root+"/proposals", input, 409)
	input["consent"] = false
	call(root+"/proposals", input, 400)
	if calls != 4 {
		t.Fatalf("unexpected provider calls: %d", calls)
	}
	if runs, err := store.ListRuns(ctx, app.ID); err != nil || len(runs) != 1 {
		t.Error("drafting created a run", err)
	}
}
