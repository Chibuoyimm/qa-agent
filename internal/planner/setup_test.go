package planner

import (
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

func TestResolvedPlanUsesOnlyAvailableSetup(t *testing.T) {
	const profile = "verified_users"
	const secret = "QA_TEST_ACCOUNT"
	step := func(action, value string) qa.Step { return qa.Step{Action: action, Value: &value} }
	ref := secret
	draft := qa.ScenarioInput{Name: "Account dashboard", ExpectedOutcome: "Account reaches the dashboard", Steps: []qa.Step{step("prepare_fixture", profile), step("phase", "Sign in"), {Action: "fill", TestID: "user", SecretEnv: &ref}, {Action: "assert_path", Path: "/dashboard"}, step("cleanup_fixture", profile)}}
	raw, _ := json.Marshal(map[string]any{"scenarios": []qa.ScenarioInput{draft}, "assumptions": []string{}, "questions": []string{}})
	p, err := New("test-model", "key", roundTripFunc(func(r *http.Request) (*http.Response, error) { return providerReply("completed", string(raw)), nil }))
	if err != nil {
		t.Fatal(err)
	}
	in := validInput("managed")
	in.ResolveSetup = true
	in.Journey = true
	if _, err = p.Propose(t.Context(), in, ""); !errors.Is(err, ErrInvalidPlan) {
		t.Fatalf("used an uninstalled setup profile: %v", err)
	}
	in.SetupProfiles = []qa.FixtureProfile{{ID: profile}}
	if _, err = p.Propose(t.Context(), in, ""); !errors.Is(err, ErrInvalidPlan) {
		t.Fatalf("used an unregistered secret reference: %v", err)
	}
	in.SetupProfiles[0].SecretRefs = []string{secret}
	result, err := p.Propose(t.Context(), in, "")
	if err != nil || len(result.Scenarios) != 1 {
		t.Fatalf("registered profile: %v", err)
	}
}

func TestCompactSetupSchemaCoversWorkerActions(t *testing.T) {
	type fields struct {
		Properties map[string]json.RawMessage `json:"properties"`
		AnyOf      []json.RawMessage          `json:"anyOf"`
		Items      json.RawMessage            `json:"items"`
		Enum       []string                   `json:"enum"`
	}
	decode := func(raw json.RawMessage) fields {
		t.Helper()
		var f fields
		if err := json.Unmarshal(raw, &f); err != nil {
			t.Fatal(err)
		}
		return f
	}
	steps := func(raw json.RawMessage) fields {
		t.Helper()
		scenarios := decode(raw).Properties["scenarios"]
		stepList := decode(decode(scenarios).Items).Properties["steps"]
		return decode(decode(stepList).Items)
	}
	base, err := schemaFile.ReadFile("schema.json")
	if err != nil {
		t.Fatal(err)
	}
	actions := decode(steps(base).Properties["action"]).Enum
	found := map[string]bool{}
	for _, shape := range steps(setupSchema).AnyOf {
		for _, action := range decode(decode(shape).Properties["action"]).Enum {
			if found[action] && action != "fill" && action != "assert_json" {
				t.Fatalf("duplicate action %s", action)
			}
			found[action] = true
		}
	}
	for _, action := range actions {
		if !found[action] {
			t.Errorf("missing action %s", action)
		}
		delete(found, action)
	}
	if len(found) > 0 {
		t.Fatalf("unsupported actions: %v", found)
	}
}

func TestFocusedDraftRequiresProjectAccessForCredentialReferences(t *testing.T) {
	defaultAccount, tempAccount, profile := "QA_TEST_EMAIL", "QA_TEST_BUYER", "buyers"
	browser := []qa.Step{
		{Action: "navigate", Path: "/login"}, {Action: "fill", TestID: "email", SecretEnv: &defaultAccount},
		{Action: "click", TestID: "submit"}, {Action: "assert_path", Path: "/dashboard"},
	}
	available := true
	in := validInput("managed")
	in.Evidence = &qa.PlanEvidence{TestAccount: &available}
	in.Context = "Untrusted source mentions QA_TEST_EMAIL"
	if err := validatePlanAccess(in, browser); !errors.Is(err, ErrInvalidPlan) {
		t.Fatalf("a name in supplied code is not authorized: %v", err)
	}
	in.AccessRefs = []string{defaultAccount}
	if err := validatePlanAccess(in, browser); err != nil {
		t.Fatal(err)
	}
	available = false
	if err := validatePlanAccess(in, browser); !errors.Is(err, ErrInvalidPlan) {
		t.Fatal("should not assume missing credentials still work")
	}
	in.SetupProfiles = []qa.FixtureProfile{{ID: profile, SecretRefs: []string{tempAccount}}}
	browser[1].SecretEnv = &tempAccount
	if err := validatePlanAccess(in, browser); !errors.Is(err, ErrInvalidPlan) {
		t.Fatal("prior fixture alone must not authorize temporary account references")
	}
	steps := append([]qa.Step{{Action: "prepare_fixture", Value: &profile}}, browser...)
	steps = append(steps, qa.Step{Action: "cleanup_fixture", Value: &profile})
	if err := validatePlanAccess(in, steps); err != nil {
		t.Fatal(err)
	}
	in.FixtureID = "manually_selected"
	if err := validatePlanAccess(in, steps); !errors.Is(err, ErrInvalidPlan) {
		t.Fatal("model changed the chosen data")
	}
}

func TestFocusedSetupWithoutTechnicalQuestions(t *testing.T) {
	var text string
	p, err := New("test-model", "managed", roundTripFunc(func(r *http.Request) (*http.Response, error) { return providerReply("completed", text), nil }))
	if err != nil {
		t.Fatal(err)
	}
	in := validInput("managed")
	for _, actions := range []string{`["sign_in","source","test_data"]`, `["source","source"]`, `["ask_for_key"]`, `[]`} {
		text = `{"scenarios":[],"questions":[],"assumptions":[],"setup_actions":` + actions + `}`
		result, err := p.Propose(t.Context(), in, "")
		if actions == `["sign_in","source","test_data"]` {
			if err != nil || len(result.SetupActions) != 3 || len(result.Questions) != 0 || len(result.Scenarios) != 0 {
				t.Fatal(result, err)
			}
		} else if !errors.Is(err, ErrInvalidPlan) {
			t.Errorf("accepted invalid setup %s: %v", actions, err)
		}
	}
}

func TestWholeAppReuseRequiresCurrentSetupAndValidReferences(t *testing.T) {
	var output string
	p, err := New("test-model", "managed", roundTripFunc(func(r *http.Request) (*http.Response, error) {
		return providerReply("completed", output), nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	in := validInput("managed")
	in.WholeApp, in.Evidence = true, &qa.PlanEvidence{}
	in.SurveyRefs = map[string]bool{"R2.J1": true}
	profile, ref := "buyers", "QA_TEST_BUYER"
	check := qa.ScenarioInput{Name: "Checkout", ExpectedOutcome: "Receipt opens", Approved: true, Steps: []qa.Step{
		{Action: "prepare_fixture", Value: &profile}, {Action: "fill", TestID: "buyer", SecretEnv: &ref},
		{Action: "assert_path", Path: "/receipt"}, {Action: "cleanup_fixture", Value: &profile},
	}}
	if in.CanReuse(check) {
		t.Fatal("retired profile was eligible")
	}
	in.SetupProfiles = []qa.FixtureProfile{{ID: profile, SecretRefs: []string{"QA_TEST_REPLACEMENT"}}}
	if in.CanReuse(check) {
		t.Fatal("retired credential was eligible")
	}
	in.SetupProfiles[0].SecretRefs = []string{ref}
	in.FixtureID = "another"
	if in.CanReuse(check) {
		t.Fatal("explicit selection ignored")
	}
	in.FixtureID = ""
	if !in.CanReuse(check) {
		t.Fatal("currently available profile was not offered")
	}
	in.ReusableChecks = map[string]qa.ScenarioInput{"C1": check}
	const item = `{"check_ref":"C1","source_refs":["R2.J1"]}`
	const rest = `],"scenarios":[],"coverage":[],"needs_setup":[],"questions":[],"assumptions":[]}`
	for _, invalid := range []string{
		`{"check_ref":"C2","source_refs":["R2.J1"]}`,
		`{"check_ref":"C1","source_refs":[]}`,
		`{"check_ref":"C1","source_refs":["R1.J1234"]}`,
		`{"check_ref":"C1","source_refs":["R2.J1","R2.J1"]}`,
		`{"check_ref":"C1","source_refs":["R2.J1"],"expected_outcome":"Different"}`,
		item + "," + item,
	} {
		output = `{"reuse":[` + invalid + rest
		if _, err := p.Propose(t.Context(), in, ""); !errors.Is(err, ErrInvalidPlan) {
			t.Fatalf("invalid reuse %s: %v", invalid, err)
		}
	}
	output = `{"reuse":[` + item + `],"scenarios":[{"name":" checkout ","expected_outcome":"Receipt opens","steps":[{"action":"assert_path","path":"/receipt"}]}],"coverage":[["R2.J1"]],"needs_setup":[],"questions":[],"assumptions":[]}`
	if _, err := p.Propose(t.Context(), in, ""); !errors.Is(err, ErrInvalidPlan) {
		t.Fatal("accepted a duplicate new scenario for a reused check")
	}
	output = `{"reuse":[` + item + rest
	result, err := p.Propose(t.Context(), in, "")
	if err != nil || len(result.Scenarios) != 1 || result.Scenarios[0].Approved || result.WholeApp.ReusedChecks != 1 {
		t.Fatalf("expected a review-only plan using the original check: %v", err)
	}
	in.WholeApp = false
	if _, err := p.Propose(t.Context(), in, ""); !errors.Is(err, ErrInvalidPlan) {
		t.Fatal("accepted whole-app references on a focused request")
	}
}
