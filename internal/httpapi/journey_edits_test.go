package httpapi_test

import (
	"encoding/json"
	"errors"
	"fmt"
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

func verifyJourneyEditHTTP(t *testing.T, store *qa.Store) {
	ctx := t.Context()
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Journey edits", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	task, err := store.CreateTask(ctx, project.ID, qa.TaskInput{Prompt: "Test orders", RequestID: strings.Repeat("c1", 16), Title: "Order validation", JourneyName: "Order validation"})
	if err != nil {
		t.Fatal(err)
	}
	literal, expected := "do-not-send-fill-value", "Order missing"
	check, err := store.CreateScenario(ctx, project.ID, qa.ScenarioInput{Name: "Order error", ExpectedOutcome: "Explain missing order", Approved: true, Steps: []qa.Step{{Action: "navigate", Path: "/order"}, {Action: "fill", TestID: "email", Value: &literal}, {Action: "assert_alert", Value: &expected}}})
	if err != nil {
		t.Fatal(err)
	}
	if err = store.AssignJourney(ctx, project.ID, check.ID, task.JourneyID); err != nil {
		t.Fatal(err)
	}
	profile := "approved_orders"
	_, err = store.CreateScenario(ctx, project.ID, qa.ScenarioInput{Name: "Other project check", ExpectedOutcome: "Can view orders", Approved: true, Steps: []qa.Step{
		{Action: "prepare_fixture", Value: &profile}, {Action: "navigate", Path: "/orders"}, {Action: "assert_path", Path: "/orders"}, {Action: "cleanup_fixture", Value: &profile},
	}})
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	p, err := planner.New("fixture", "", transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		raw, err := io.ReadAll(r.Body)
		if err != nil {
			t.Fatal(err)
		}
		var input struct {
			Input string `json:"input"`
		}
		if json.Unmarshal(raw, &input) != nil || strings.Contains(string(raw), literal) || !strings.Contains(string(raw), "qa_journey_edit") {
			t.Fatal("invalid or sensitive agent input")
		}
		var output string
		switch calls {
		case 1:
			output = `{"calls":[{"tool":"get_journey","query":""},{"tool":"get_test_setup","query":""},{"tool":"get_previous_runs","query":""}],"operations":[]}`
		case 2:
			if !strings.Contains(input.Input, profile) || strings.Contains(input.Input, "unrelated_setup") {
				t.Fatal("did not limit setup to approved, available project profiles")
			}
			if !strings.Contains(input.Input, "Order missing") || !strings.Contains(input.Input, "Most recent outcomes") {
				t.Fatal("missing tool reply")
			}
			output = `{"calls":[{"tool":"propose_journey_edit","query":"Change the alert"}],"operations":[{"op":"set_value","step":42,"check":1,"text":"No order found","steps":[],"name":""}]}`
		case 3:
			if !strings.Contains(input.Input, "Validation feedback") {
				t.Fatal("missing repair feedback")
			}
			output = `{"calls":[{"tool":"propose_journey_edit","query":"Change the alert"}],"operations":[{"op":"set_value","step":3,"check":1,"text":"No order found","steps":[],"name":""}]}`
		default:
			t.Fatalf("unexpected call %d", calls)
		}
		text, _ := json.Marshal(output)
		body := fmt.Sprintf(`{"status":"completed","output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":%s}]}]}`, text)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	app := httpapi.New(store, p, repository.New(nil), "operator", "worker", slog.New(slog.NewTextHandler(io.Discard, nil)))
	app.FixtureProfiles = []qa.FixtureProfile{{ID: profile, Name: "Prepare orders", Origins: []string{project.BaseURL}}, {ID: "unrelated_setup", Name: "Unused routine", Origins: []string{project.BaseURL}}}
	handler := app.Handler()
	request := func(method, route, token, body string, want int) string {
		t.Helper()
		req := httptest.NewRequest(method, "/api/projects/"+project.ID+route, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-QA-Provider-Key", "transient-fixture-key")
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, req)
		if response.Code != want {
			t.Fatalf("expected %d, got %d %s", want, response.Code, response.Body)
		}
		return response.Body.String()
	}
	id := strings.Repeat("ab01", 8)
	chat := "/tasks/" + task.ID + "/chat"
	body := `{"request_id":"` + id + `","provider":"openai","prompt":"Edit the order validation journey to expect No order found","model":"fixture","credential_mode":"byok","consent":true}`
	request("POST", chat, "operator", strings.Replace(body, `consent":true`, `consent":false`, 1), 400)
	for range 2 {
		turn := request("POST", chat, "operator", body, 200)
		if !strings.Contains(turn, `"draft_id":"`+id+`"`) || strings.Contains(turn, literal) || calls != 3 {
			t.Fatal("edit or idempotency failed", turn)
		}
	}
	path := "/journey-edits/" + id
	request("GET", path, "worker", "", 401)
	request("POST", path+"/approve", "worker", `{}`, 401)
	review := request("GET", path, "operator", "", 200)
	if !strings.Contains(review, `"changed_assertions":1`) || !strings.Contains(review, "No order found") {
		t.Fatal("review skipped changes")
	}
	request("POST", path+"/approve", "operator", `{}`, 409)
	var d qa.JourneyEdit
	if err := json.Unmarshal([]byte(review), &d); err != nil {
		t.Fatal(err)
	}
	// A manual refinement made inside chat must still be the draft the
	// tester sees after reloading. No second inference is needed.
	child := strings.Repeat("ba02", 8)
	d.Document.Checks[0].Name = "Updated order validation"
	edit, err := json.Marshal(qa.JourneyEditInput{RequestID: child, Base: d.Document.Base, Parent: d.ID, Summary: "Clarify check name", Checks: d.Document.Checks})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		request("POST", "/journeys/"+task.JourneyID+"/edits", "operator", string(edit), 201)
	}
	if !strings.Contains(request("GET", chat, "operator", "", 200), `"draft_id":"`+child+`"`) {
		t.Fatal("manual refinement disappeared from the task")
	}
	request("POST", path+"/approve", "operator", `{"reviewed_assertions":true}`, 409)
	request("POST", "/journey-edits/"+child+"/approve", "operator", `{"run":true,"reviewed_assertions":true}`, 200)
	if !strings.Contains(request("GET", chat, "operator", "", 200), `"run_id":"`) {
		t.Fatal("edited run missing from the task")
	}
	if _, err = store.EditQuestion(ctx, project.ID, "wrong-task", id); !errors.Is(err, qa.ErrNotFound) {
		t.Fatal("could reply across tasks", err)
	}
	if prior, err := store.EditQuestion(ctx, project.ID, task.ID, id); err != nil || prior.Proposal.Edit.DraftID != child {
		t.Fatal("missing prior request", err)
	}
	checks, err := store.ListScenarios(ctx, project.ID)
	if err != nil || len(checks) != 2 || checks[1].JourneyID != task.JourneyID || *checks[1].Steps[1].Value != literal || *checks[1].Steps[2].Value != "No order found" {
		t.Fatal("incorrect active checks", err)
	}
	request("GET", "/journeys/"+task.JourneyID+"/compare?from=1&to=2", "operator", "", 200)
}
