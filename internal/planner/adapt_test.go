package planner

import (
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
	"github.com/Chibuoyimm/qa-agent/internal/repository"
)

func TestScreenEvidenceKeepsOnlyLiteralAlertsFromCitedFiles(t *testing.T) {
	const reply = `{"journeys":[{"name":"Redeem invite","evidence":"Handle an expired invite","paths":["invite.tsx"],"headings":["Invite"],"alerts":["Expired","Changed wording","Another screen"],"from_earlier_draft":true}],"gaps":[]}`
	p, err := New("test-model", "managed", roundTripFunc(func(*http.Request) (*http.Response, error) {
		return providerReply("completed", reply), nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	journeys, _, err := p.InferJourneys(t.Context(), validInput("managed"), "", "shop/app", []repository.File{
		{Path: "invite.tsx", Content: `<h1>Invite</h1><div role="alert">Expired</div>`},
		{Path: "other.tsx", Content: `<div role="alert">Another screen</div>`},
	})
	if err != nil || len(journeys) != 1 || journeys[0].FromEarlierDraft ||
		!slices.Equal(journeys[0].Headings, []string{"Invite"}) || !slices.Equal(journeys[0].Alerts, []string{"Expired"}) {
		t.Fatal("unsupported alert message or incorrect origin", err)
	}
}

func TestWholeAppBuildsIndependentJourneysFromApprovedStages(t *testing.T) {
	var output []byte
	p, err := New("test-model", "managed", roundTripFunc(func(r *http.Request) (*http.Response, error) {
		return providerReply("completed", string(output)), nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	named := func(action, value string) qa.Step { return qa.Step{Action: action, Value: &value} }
	profile, secret, private := "customers", "QA_TEST_CUSTOMER", "private-order-input"
	original := qa.ScenarioInput{Name: "Finish an order", Description: "Local description", ExpectedOutcome: "Delivered", Steps: []qa.Step{
		named("prepare_fixture", profile), named("phase", "Create order"), named("use_actor", "buyer"),
		{Action: "fill", TestID: "login", SecretEnv: &secret}, {Action: "fill", TestID: "memo", Value: &private},
		{Action: "click", TestID: "submit"}, {Action: "capture_id", Path: "/orders/", SaveAs: "order_id"},
		{Action: "assert_visible", TestID: "pending"},
		named("phase", "Dispatch order"), named("use_actor", "seller"), {Action: "click", TestID: "dispatch"}, {Action: "assert_visible", TestID: "sent"},
		named("phase", "Deliver order"), {Action: "click", TestID: "deliver"}, {Action: "assert_visible", TestID: "received"}, named("cleanup_fixture", profile),
	}}
	before := slices.Clone(original.Steps)
	in := validInput("managed")
	in.WholeApp, in.Evidence = true, &qa.PlanEvidence{}
	in.SurveyRefs = map[string]bool{"R1.J1": true, "R1.J2": true, "R1.J3": true}
	in.SetupProfiles = []qa.FixtureProfile{{ID: profile, SecretRefs: []string{secret}}}
	in.ReusableChecks = map[string]qa.ScenarioInput{"C1": original}
	sources := []qa.SourceSurvey{{Journeys: []qa.InferredJourney{
		{Name: "Order details", Headings: []string{"Order details"}},
		{Name: "Cancel an order", Evidence: "The customer sees the badge Your order.", Headings: []string{"Cancellation"}},
	}}}
	if err := in.AddSetupOptions(sources); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(in.Context, private) || strings.Contains(in.Context, secret) || strings.Contains(in.Context, original.Description) {
		t.Fatal("setup exposed local inputs")
	}
	for _, want := range []string{"C1.S8", "C1.S12", "order_id", "buyer", "seller"} {
		if !strings.Contains(in.Context, want) {
			t.Errorf("missing %q in offered setup", want)
		}
	}
	continuation := func(name, ref string) proposedCheck {
		return proposedCheck{SetupRef: ref, ScenarioInput: qa.ScenarioInput{Name: name, ExpectedOutcome: "Order is cancelled", Steps: []qa.Step{
			named("phase", "Cancel"), named("use_actor", "buyer"), {Action: "navigate", Path: "/orders/{{order_id}}"},
			{Action: "click", TestID: "cancel"}, {Action: "assert_visible", TestID: "cancelled"},
		}}}
	}
	run := func(items ...proposedCheck) (qa.Proposal, error) {
		t.Helper()
		refs := [][]string{{"R1.J2"}, {"R1.J3"}}
		output, err = json.Marshal(map[string]any{
			"scenarios": items, "coverage": refs[:len(items)], "needs_setup": []qa.SetupJourney{}, "questions": []string{}, "assumptions": []string{},
			"reuse": []map[string]any{{"check_ref": "C1", "source_refs": []string{"R1.J1"}}},
		})
		if err != nil {
			t.Fatal(err)
		}
		return p.Propose(t.Context(), in, "")
	}
	result, err := run(continuation("Cancel before dispatch", "C1.S8"), continuation("Cancel after dispatch", "C1.S12"))
	if err != nil || len(result.Scenarios) != 3 || len(result.WholeApp.Adapted) != 2 || result.WholeApp.ReusedChecks != 1 {
		t.Fatal("expected one exact copy and two independent adaptations", err)
	}
	for i, stop := range []int{8, 12} {
		item := result.Scenarios[i+1]
		meta := result.WholeApp.Adapted[i]
		if meta.Index != i+1 || meta.SetupSteps != stop || meta.FromCheck != original.Name || item.Approved ||
			len(item.Steps) != stop+6 || !reflect.DeepEqual(item.Steps[:stop], before[:stop]) || item.Steps[stop].Action != "phase" ||
			!reflect.DeepEqual(item.Steps[len(item.Steps)-1], before[len(before)-1]) {
			t.Fatalf("lost setup, continuation or cleanup for check %d", i+1)
		}
	}
	if !reflect.DeepEqual(original.Steps, before) {
		t.Fatal("adaptation mutated the prior approval")
	}
	cancel := continuation("Cancel with receipt", "C1.S8")
	heading := &qa.ElementLocator{Role: "heading", Name: "Your order"}
	cancel.Steps = append(cancel.Steps, qa.Step{Action: "assert_visible", Locator: heading})
	for _, unsupported := range []string{"Your order", "Order details"} {
		heading.Name = unsupported
		if _, err := run(cancel); !errors.Is(err, ErrInvalidPlan) {
			t.Errorf("accepted an unsupported heading %q", unsupported)
		}
	}
	heading.Name = "Cancellation"
	confirmed, err := run(cancel)
	if err != nil {
		t.Fatal(err)
	}
	plan := confirmed.WholeApp
	plan.Sources = sources
	meta, check := plan.Adapted[0], confirmed.Scenarios[1]
	if ref, ok := in.MatchAdaptation(check, meta, plan); !ok || ref != "C1.S8" {
		t.Fatal("lost a supported continuation with an unchanged approved prefix")
	}
	changed := check
	changed.Steps = slices.Clone(check.Steps)
	changed.Steps[6].SaveAs = "different_id"
	if ref, ok := in.MatchAdaptation(changed, meta, plan); ok || ref != "" {
		t.Fatal("retained a different setup under the original approval")
	}
	in.KeptChecks = []KeptCheck{{Check: check, Setup: &meta, Refs: plan.Coverage[1]}}
	repeated, err := run(continuation("Cancel after dispatch", "C1.S12"))
	if err != nil || len(repeated.WholeApp.Adapted) != 2 || repeated.WholeApp.KeptChecks != 0 ||
		repeated.WholeApp.Adapted[1].Index != 2 || !repeated.WholeApp.Adapted[1].FromEarlierDraft || !check.SameSteps(repeated.Scenarios[2]) {
		t.Fatal("missing continuation or wrong setup attribution on repeat", err)
	}
	in.KeptChecks = nil
	plan.Sources = nil
	if ref, ok := in.MatchAdaptation(check, meta, plan); ok || ref != "C1.S8" {
		t.Fatal("kept an earlier continuation without evidence for its heading")
	}
	in.RebuildChecks = []qa.SetupJourney{{
		Name: cancel.Name, ExpectedOutcome: cancel.ExpectedOutcome, SourceRefs: plan.Coverage[1],
		MissingSetup: []string{"The prior check used an unconfirmed heading."},
	}}
	omitted, err := run([]proposedCheck{}...)
	if err != nil || !reflect.DeepEqual(omitted.WholeApp.NeedsSetup, in.RebuildChecks) {
		t.Fatal("a journey awaiting repair disappeared", err)
	}
	repaired, err := run(continuation(cancel.Name, "C1.S8"))
	if err != nil || len(repaired.Scenarios) != 2 || len(repaired.WholeApp.NeedsSetup) != 0 {
		t.Fatal("a repaired journey still requires setup", err)
	}
	in.RebuildChecks = nil
	for _, bad := range []string{"C1.S6", "C1.S9", "C2.S8"} {
		if _, err := run(continuation("Cancel", bad)); !errors.Is(err, ErrInvalidPlan) {
			t.Errorf("accepted unoffered setup %s", bad)
		}
	}
	for name, steps := range map[string][]qa.Step{
		"no independent outcome": {{Action: "click", TestID: "cancel"}},
		"only preconditions":     {{Action: "assert_visible", TestID: "open"}, {Action: "click", TestID: "cancel"}},
		"unknown binding":        {{Action: "assert_path", Path: "/orders/{{other_order}}"}},
		"overwritten binding":    {{Action: "capture_id", Path: "/orders/", SaveAs: "order_id"}, {Action: "assert_visible", TestID: "order"}},
		"duplicate cleanup":      {{Action: "assert_visible", TestID: "order"}, named("cleanup_fixture", profile)},
		"unknown credential":     {{Action: "fill", TestID: "email", SecretEnv: &private}, {Action: "assert_visible", TestID: "order"}},
	} {
		bad := continuation(name, "C1.S8")
		bad.Steps = steps
		if _, err := run(bad); !errors.Is(err, ErrInvalidPlan) {
			t.Errorf("accepted %s: %v", name, err)
		}
	}
	in.SetupProfiles = nil
	if _, err := run(continuation("Cancel", "C1.S8")); !errors.Is(err, ErrInvalidPlan) {
		t.Fatalf("accepted retired setup: %v", err)
	}
}

func TestWholeAppRetainsOriginalChecksWithoutGrantingSetup(t *testing.T) {
	value := "Example text"
	check := qa.ScenarioInput{Name: "Verify the message", ExpectedOutcome: "The exact message appears.", Steps: []qa.Step{
		{Action: "navigate", Path: "/start"}, {Action: "assert_text", Locator: &qa.ElementLocator{Role: "heading", Name: "Message"}, Value: &value},
	}}
	in := validInput("managed")
	in.WholeApp, in.Evidence = true, &qa.PlanEvidence{}
	in.SurveyRefs = map[string]bool{"R1.J1": true}
	in.KeptChecks = []KeptCheck{{Check: check, Refs: []string{"R1.J1"}}}
	var output []byte
	p, err := New("test-model", "managed", roundTripFunc(func(r *http.Request) (*http.Response, error) {
		return providerReply("completed", string(output)), nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	run := func(items []proposedCheck) (qa.Proposal, error) {
		t.Helper()
		coverage := make([][]string, len(items))
		for i := range coverage {
			coverage[i] = []string{"R1.J1"}
		}
		output, err = json.Marshal(map[string]any{"scenarios": items, "coverage": coverage, "needs_setup": []qa.SetupJourney{}, "reuse": []any{}, "questions": []string{}, "assumptions": []string{}})
		if err != nil {
			t.Fatal(err)
		}
		return p.Propose(t.Context(), in, "")
	}
	result, err := run([]proposedCheck{})
	if err != nil || len(result.Scenarios) != 1 || result.WholeApp.KeptChecks != 1 || !reflect.DeepEqual(result.Scenarios[0], check) {
		t.Fatal("the retained draft alone should be reviewable", err)
	}
	same := proposedCheck{ScenarioInput: check}
	same.Name = "Display the welcome message"
	result, err = run([]proposedCheck{same})
	if err != nil || len(result.Scenarios) != 1 {
		t.Fatal("duplicate executable steps in the plan", err)
	}
	same.SetupRef = "C1.S2"
	if _, err = run([]proposedCheck{same}); !errors.Is(err, ErrInvalidPlan) {
		t.Fatal("used an unapproved draft as an authorized setup", err)
	}
	weaker := proposedCheck{ScenarioInput: check}
	weaker.Steps = []qa.Step{{Action: "assert_visible", TestID: "heading"}}
	if _, err = run([]proposedCheck{weaker}); !errors.Is(err, ErrInvalidPlan) {
		t.Fatal("silently replaced the original assertion", err)
	}
}
