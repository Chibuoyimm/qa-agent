package planner

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

func TestPreparationChecksEachDecisionAndKeepsLocalDataOutOfBothRequests(t *testing.T) {
	const privateValue = "existing-private-local-input"
	const valid = `{"name":"Cancel","description":"Cancel an existing order","expected_outcome":"Cancelled","setup_ref":"C1.S5","steps":[{"action":"click","test_id":"cancel"},{"action":"assert_page_text","value":"Order cancelled"}]}`
	const ready = `{"status":"ready","summary":"Fresh approved order.","missing":[],"read_files":[],"scenarios":[` + valid + `]}`
	const part = `{"status":"partial","summary":"Check the first branch.","missing":["Allow time to receive a refund."],"read_files":[],"scenarios":[` + valid + `]}`
	const blocked = `{"status":"blocked","summary":"No eligible customer.","missing":["A temporary customer."],"read_files":[],"scenarios":[]}`
	const inspect = `{"status":"inspect","summary":"Read the order screen.","missing":[],"read_files":[9,4],"scenarios":[]}`
	const accept = `{"verdict":"accept","reason":"Shows the intended outcome."}`
	const revise = `{"verdict":"revise","reason":"Check the actual receipt."}`
	const profile = "customers"
	name, input := profile, privateValue
	in := validInput("managed")
	in.Journey, in.ResolveSetup = true, true
	in.SetupProfiles = []qa.FixtureProfile{{ID: profile}}
	in.ReusableChecks = map[string]qa.ScenarioInput{"C1": {
		Name: "New order", ExpectedOutcome: "Order appears", Steps: []qa.Step{
			{Action: "prepare_fixture", Value: &name},
			{Action: "navigate", Path: "/orders/new"},
			{Action: "fill", TestID: "address", Value: &input},
			{Action: "click", TestID: "create"},
			{Action: "assert_visible", TestID: "order"},
			{Action: "cleanup_fixture", Value: &name},
		},
	}}
	if err := in.AddSetupOptions(nil); err != nil {
		t.Fatal(err)
	}
	goal := qa.SetupJourney{Name: "Cancel and refund", ExpectedOutcome: "Cancelled and refunded", MissingSetup: []string{"Customer with order"}}
	for _, tc := range []struct {
		name, response, review, want string
	}{
		{"complete", ready, accept, "ready"},
		{"narrower", part, accept, "partial"},
		{"blocked", blocked, "", "blocked"},
		{"file request", inspect, "", "inspect"},
		{"reviewer rejects", ready, revise, ""},
		{"unrecognised review", ready, `{"verdict":"approved","reason":"All done"}`, ""},
		{"mixed readiness", strings.Replace(part, "partial", "ready", 1), "", ""},
		{"no outstanding items", strings.Replace(ready, "ready", "partial", 1), "", ""},
		{"missing blocker", strings.Replace(blocked, `"A temporary customer."`, "", 1), "", ""},
		{"unknown ref", strings.Replace(ready, "C1.S5", "C2.S5", 1), "", ""},
		{"literal password", strings.Replace(ready, `"action":"click","test_id":"cancel"`, `"action":"fill","test_id":"password","value":"example"`, 1), "", ""},
		{"unknown credential", strings.Replace(ready, `"action":"click","test_id":"cancel"`, `"action":"fill","test_id":"account","secret_env":"QA_TEST_OTHER"`, 1), "", ""},
		{"no final verification", strings.Replace(ready, `"action":"assert_page_text","value":"Order cancelled"`, `"action":"click","test_id":"done"`, 1), "", ""},
		{"grants own approval", strings.Replace(ready, `"description":`, `"approved":true,"description":`, 1), "", ""},
		{"unrecognised field", strings.Replace(ready, `"description":`, `"execute":"true","description":`, 1), "", ""},
		{"two results", ready + blocked, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			p, err := New("test-model", "managed", roundTripFunc(func(r *http.Request) (*http.Response, error) {
				data, err := io.ReadAll(r.Body)
				if err != nil {
					t.Fatal(err)
				}
				if strings.Contains(string(data), privateValue) {
					t.Fatal("forwarded a previous check's input")
				}
				var request providerRequest
				if err := json.Unmarshal(data, &request); err != nil {
					t.Fatal(err)
				}
				calls++
				switch request.Text.Format.Name {
				case "qa_journey_preparation":
					schema := string(request.Text.Format.Schema)
					if !strings.Contains(request.Input, "C1.S5") || !strings.Contains(schema, `"read_files"`) || !strings.Contains(schema, `"$defs"`) {
						t.Fatal("missing setup options or schema")
					}
					if !strings.Contains(schema, `"assert_option_unavailable"`) || !strings.Contains(schema, `"assert_link_path"`) || !strings.Contains(schema, `"assert_control_state"`) || !strings.Contains(schema, `"switch"`) {
						t.Fatal("missing control state action or switch locator")
					}
					if !strings.Contains(schema, `"properties":{"status":`) || !strings.Contains(schema, `"scenarios":{`) {
						t.Fatal("decide the scope before generating test steps")
					}
					return providerReply("completed", tc.response), nil
				case "qa_preparation_review":
					if tc.review == "" || !strings.Contains(request.Input, "Order cancelled") {
						t.Fatal("unexpected or incomplete review")
					}
					return providerReply("completed", tc.review), nil
				default:
					t.Fatal("unsupported model call")
					return nil, nil
				}
			}))
			if err != nil {
				t.Fatal(err)
			}
			result, files, err := p.PrepareJourney(t.Context(), in, goal, false)
			if tc.want == "" {
				if !errors.Is(err, ErrInvalidPlan) || result.Check != nil || strings.Contains(err.Error(), privateValue) {
					t.Fatal("should reject unsafe or unsupported decision", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if tc.want == "inspect" {
				if !slices.Equal(files, []int{9, 4}) || calls != 1 || result.Check != nil {
					t.Fatal("wrong inspection")
				}
				return
			}
			if result.Status != tc.want || len(files) != 0 {
				t.Fatal(result.Status, files)
			}
			if tc.want == "blocked" {
				if result.Check != nil || len(result.Missing) == 0 || calls != 1 {
					t.Fatal("missing blocker")
				}
				return
			}
			if calls != 2 || result.Check == nil || result.Check.Approved || result.Adapted == nil || result.Adapted.SetupSteps != 5 {
				t.Fatal("missing review or adaptation")
			}
			if (tc.want == "ready") != (result.Check.ExpectedOutcome == goal.ExpectedOutcome && result.Check.Name == goal.Name) {
				t.Fatal("lost distinction between original and partial goal")
			}
			steps := result.Check.Steps
			if len(steps) != 8 || *steps[2].Value != privateValue || steps[7].Action != "cleanup_fixture" {
				t.Fatal("setup or cleanup missing")
			}
		})
	}
}

func TestPreparationRetryBoundsNewStepsBeforeReview(t *testing.T) {
	in := validInput("managed")
	in.Journey, in.ResolveSetup = true, true
	goal := qa.SetupJourney{Name: "Cart", ExpectedOutcome: "Cart opens"}
	const step = `{"action":"assert_page_text","value":"Cart"}`
	draft := `{"status":"ready","summary":"Open the cart.","missing":[],"read_files":[],"scenarios":[{"name":"Cart","description":"View the cart","expected_outcome":"Cart opens","setup_ref":null,"steps":[{"action":"navigate","path":"/cart"},` + strings.Repeat(step+",", 79) + step + `]}]}`
	p, err := New("test-model", "managed", roundTripFunc(func(r *http.Request) (*http.Response, error) {
		var request providerRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Fatal(err)
		}
		if request.Text.Format.Name != "qa_journey_preparation" || !strings.Contains(string(request.Text.Format.Schema), `"maxItems":80`) {
			t.Fatal("retry did not bound generation or went to review despite the limit")
		}
		return providerReply("completed", draft), nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	result, _, err := p.PrepareJourney(t.Context(), in, goal, true)
	if !errors.Is(err, ErrResponseLimit) || result.Check != nil {
		t.Fatal("accepted an oversized continuation", err)
	}
}

func TestPreparationAnswersOnlyLinkCompleteReviewedOutcomes(t *testing.T) {
	var response string
	p, err := New("test-model", "managed", roundTripFunc(func(r *http.Request) (*http.Response, error) {
		payload, err := io.ReadAll(r.Body)
		if err != nil || strings.Contains(string(payload), "private-field") || strings.Contains(string(payload), "smaller draft") || !strings.Contains(string(payload), "Outcome 2") {
			t.Fatal("unexpected data sent for question review", err)
		}
		return providerReply("completed", response), nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	values := []qa.PreparationResult{
		{Status: "partial", Check: &qa.ScenarioInput{ExpectedOutcome: "smaller draft"}},
		{Status: "ready", Summary: "The return destination is respected.", Check: &qa.ScenarioInput{ExpectedOutcome: "The user returns to orders.", Steps: []qa.Step{{Action: "fill", TestID: "private-field"}}}},
	}
	questions := []string{"Where does the user land?", "Which customer approves?"}
	in := validInput("managed")
	response = `{"matches":[{"question":1,"outcome":2}]}`
	answers, err := p.PreparationAnswers(t.Context(), in, questions, values)
	if err != nil || len(answers) != 1 || answers[0] != 1 {
		t.Fatal(answers, err)
	}
	for _, response = range []string{
		`{"matches":[{"question":1,"outcome":1}]}`,
		`{"matches":[{"question":3,"outcome":2}]}`,
		`{"matches":[{"question":1,"outcome":2,"answer":"fake"}]}`,
		`{"matches":[{"question":1,"outcome":2},{"question":1,"outcome":2}]}`,
		`{"matches":null}`,
	} {
		if answers, err := p.PreparationAnswers(t.Context(), in, questions, values); !errors.Is(err, ErrInvalidPlan) || len(answers) > 0 {
			t.Fatal("accepted invalid link", err)
		}
	}
}
