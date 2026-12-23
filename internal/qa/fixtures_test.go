package qa

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFixtureMetadataNeverReturnsCommandsOrEnvironment(t *testing.T) {
	file := filepath.Join(t.TempDir(), "profiles.json")
	raw := `[{"id":"escrow_local","name":"Local escrow","description":"Fresh artificial customers","origins":["http://127.0.0.1:3000"],"secret_refs":["QA_TEST_PASSWORD"],"prepare":["/private/operator-command","private-command-argument"],"cleanup":["/private/cleanup"],"environment":["QA_FIXTURE_DATABASE_URL"]}]`
	if err := os.WriteFile(file, []byte(raw), 0600); err != nil {
		t.Fatal(err)
	}
	profiles, err := LoadFixtureProfiles(file)
	if err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(profiles)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(body), "private") || strings.Contains(string(body), "QA_FIXTURE_DATABASE_URL") {
		t.Fatal("private worker configuration exposed")
	}
	if !strings.Contains(string(body), "QA_TEST_PASSWORD") {
		t.Fatal("test credential references missing")
	}
}

func TestTemporaryAccountScopeAndBindings(t *testing.T) {
	const profile = `[{"id":"local_staff","name":"Local staff","description":"Only test records","project_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","origins":["http://127.0.0.1:3000"],"accounts":[{"alias":"staff","role":"operations","verification":"verified","status":"active","country":"NG"},{"alias":"member","role":"customer","verification":"requires_review","status":"active","country":"NG"}],"secret_refs":[],"record_ids":["fixture_attempt"]}]`
	path := filepath.Join(t.TempDir(), "profiles.json")
	load := func(config string) ([]FixtureProfile, error) {
		t.Helper()
		if err := os.WriteFile(path, []byte(config), 0600); err != nil {
			t.Fatal(err)
		}
		return LoadFixtureProfiles(path)
	}
	profiles, err := load(profile)
	if err != nil || len(profiles) != 1 {
		t.Fatal(err)
	}
	p := profiles[0]
	if p.ID != "local_staff_757b3a739fba6031" || len(p.SecretRefs) != 4 || p.SecretRefs[2] != "QA_TEST_MEMBER_EMAIL" {
		t.Fatalf("worker profile metadata mismatch: %+v", p)
	}
	if !p.Available(strings.Repeat("a", 32), p.Origins[0]) || p.Available(strings.Repeat("b", 32), p.Origins[0]) || p.Available(p.ProjectID, "http://localhost:3000") {
		t.Fatal("incorrect temporary account scope")
	}
	sample, err := load(strings.Replace(profile, `"accounts":`, `"sample_accounts":1,"accounts":`, 1))
	if err != nil || sample[0].ID == p.ID {
		t.Fatal("sample account change retained the previous approval", err)
	}
	changed, err := load(strings.Replace(profile, "operations", "admin", 1))
	if err != nil || changed[0].ID == p.ID {
		t.Fatal("changing permissions reused an approval")
	}
	body, err := json.Marshal(p)
	if err != nil || strings.Contains(string(body), p.ProjectID) {
		t.Fatal("private scope leaked")
	}
	for _, edit := range [][2]string{{p.ProjectID, ""}, {"127.0.0.1", "example.com"}, {`"member"`, `"staff"`}, {"operations", "root-user"}, {"fixture_attempt", "run_id"}, {`"secret_refs":[]`, `"secret_refs":["QA_TEST_OLD"]`}, {`"role":`, `"password":"injected","role":`}} {
		if _, err = load(strings.Replace(profile, edit[0], edit[1], 1)); err == nil {
			t.Errorf("accepted invalid account metadata %v", edit)
		}
	}
	steps := []Step{{Action: "prepare_fixture", Value: &p.ID}, {Action: "navigate", Path: "/review/{{fixture_attempt}}"},
		{Action: "fill", Locator: &ElementLocator{Label: "Email"}, SecretEnv: &p.SecretRefs[0]},
		{Action: "assert_visible", Locator: &ElementLocator{Role: "button", Name: "Review", WithinAccount: "member"}},
		{Action: "cleanup_fixture", Value: &p.ID}}
	if err := validateBindings(steps); err != nil {
		t.Fatal(err)
	}
	if err := p.ValidateReferences(steps); err != nil {
		t.Fatal(err)
	}
	if err := validateBindings(steps[1:4]); err == nil {
		t.Fatal("unprepared accounts")
	}
	other := "QA_TEST_PASSWORD"
	for _, step := range []Step{{Action: "fill", SecretEnv: &other}, {Action: "assert_absent", Locator: &ElementLocator{WithinAccount: "admin"}},
		{Action: "navigate", Path: "/review/{{fixture_private}}"}, {Action: "assert_json", ValueRef: "fixture_missing"}} {
		if err := p.ValidateReferences([]Step{step}); err == nil {
			t.Fatal("unexpected account configuration accepted", step.Action)
		}
	}
	if (ElementLocator{WithinDialog: "Test", WithinAccount: "staff", Role: "button", Name: "OK"}).Valid() {
		t.Fatal("ambiguous row and dialog")
	}
	if validateBindings([]Step{steps[0], {Action: "capture_id", SaveAs: "fixture_attempt"}, steps[4]}) == nil {
		t.Fatal("overwrite of temporary identifier")
	}
}

func TestTemporaryAccountAssertions(t *testing.T) {
	base := FixtureProfile{ID: "local", Counts: []string{"/pending"}, Transition: "finish_review"}
	start, end := Step{Action: "prepare_fixture", Value: &base.ID}, Step{Action: "cleanup_fixture", Value: &base.ID}
	change := Step{Action: "advance_fixture", Value: &base.Transition}
	one, zero, large, blank := "1", "0", "100000", " "
	count := Step{Action: "assert_fixture_count", Path: "/pending", Value: &zero}
	metric := Step{Action: "assert_metric", Locator: &ElementLocator{Label: "Accounts"}, Value: &one}
	excluded := Step{Action: "assert_page_text_absent", Value: &one}
	field := Step{Action: "assert_input_limit", Locator: &ElementLocator{Label: "Reason", WithinDialog: "Reject"}, Value: &one}
	nav := Step{Action: "assert_visible", Locator: &ElementLocator{WithinNavigation: "Workspace", Role: "link", Name: "Users"}}
	repeated := Step{Action: "assert_text_count", Locator: &ElementLocator{Label: "Accepted"}, Value: &zero}
	valid := []Step{start, change, count, metric, excluded, field, nav, repeated, end}
	check := ScenarioInput{Name: "Review", ExpectedOutcome: "Pending attempt completed", Approved: true, Steps: valid}
	if _, err := ValidateScenario(check); err != nil {
		t.Fatal(err)
	}
	if err := base.ValidateReferences(valid); err != nil {
		t.Fatal(err)
	}
	for _, steps := range [][]Step{{count}, {start, change, change, count, end}, {start, count, change, end}, {change, count}} {
		check.Steps = steps
		if _, err := ValidateScenario(check); err == nil {
			t.Errorf("accepted invalid order for %+v", steps)
		}
	}
	for _, s := range []Step{
		{Action: count.Action, Path: "/not/allowed", Value: &one},
		{Action: count.Action, Path: "/test", Value: &large},
		{Action: count.Action, Path: "/test", Value: &one, SaveAs: "result"},
		{Action: count.Action, Path: "/test", ValueRef: "id"},
		{Action: nav.Action, Locator: &ElementLocator{Role: "button", Name: "Users", WithinNavigation: "Workspace"}},
		{Action: nav.Action, Locator: &ElementLocator{Role: "link", Name: "Users", WithinNavigation: "Workspace", WithinAccount: "staff"}},
		{Action: repeated.Action, Value: &large, Locator: repeated.Locator},
		{Action: repeated.Action, Value: &one, Locator: nav.Locator},
		{Action: metric.Action, Value: &one, TestID: "total"},
		{Action: metric.Action, Value: &one, Locator: field.Locator},
		{Action: field.Action, Value: &zero, Locator: field.Locator},
		{Action: field.Action, Value: &large, Locator: field.Locator},
		{Action: excluded.Action, Value: &blank},
		{Action: change.Action, Value: &base.Transition, Path: "/extra"},
	} {
		if validateStep(s) == nil {
			t.Errorf("unexpected acceptance for %s", s.Action)
		}
	}
	for _, s := range []Step{count, change} {
		if (FixtureProfile{}).ValidateReferences([]Step{s}) == nil {
			t.Errorf("unregistered %s", s.Action)
		}
	}
}

func TestTransitionIsBoundToTheAccountProfile(t *testing.T) {
	const raw = `[{"id":"local_staff","name":"Test staff","description":"Only test records","project_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","origins":["http://127.0.0.1:3000"],"accounts":[{"alias":"staff","role":"operations","verification":"verified","status":"active","country":"NG"},{"alias":"member","role":"customer","verification":"requires_review","status":"active","country":"NG"}],"secret_refs":[],"record_ids":["fixture_attempt"],"counts":["/member_attempts"],"inspect":["/private/inspect"],"transition":"finish_review","advance":["/private/advance"]}]`
	file := filepath.Join(t.TempDir(), "profiles.json")
	load := func(text string) ([]FixtureProfile, error) {
		t.Helper()
		if err := os.WriteFile(file, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
		return LoadFixtureProfiles(file)
	}
	profiles, err := load(raw)
	if err != nil {
		t.Fatal(err)
	}
	p := profiles[0]
	if p.ID == "local_staff_757b3a739fba6031" || p.Transition != "finish_review" || len(p.Counts) != 1 {
		t.Fatal("account transition was not pinned")
	}
	safe, err := json.Marshal(p)
	if err != nil || strings.Contains(string(safe), "/private/") {
		t.Fatal("private configuration in metadata")
	}
	for _, edit := range [][2]string{
		{"finish_review", "run this"}, {"/member_attempts", "/bad/path"}, {`"/member_attempts"`, `"/same","/same"`},
		{`["/private/inspect"]`, `[]`}, {`["/private/advance"]`, `[]`}, {`"finish_review"`, `""`},
	} {
		if _, err := load(strings.Replace(raw, edit[0], edit[1], 1)); err == nil {
			t.Errorf("accepted %v", edit)
		}
	}
}
