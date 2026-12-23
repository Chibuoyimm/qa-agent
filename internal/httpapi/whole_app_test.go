package httpapi_test

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/httpapi"
	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
	"github.com/Chibuoyimm/qa-agent/internal/repository"
)

func TestWholeApp(t *testing.T) {
	ctx := context.Background()
	// Serve the same checkout journey the fixture repositories describe.
	const checkout = `<a data-testid="checkout" href="/receipt">Place order</a><a data-testid="track" href="/shipment">Track shipment</a>`
	const receipt = `<strong data-testid="status">Order confirmed</strong><a data-testid="receipt-shipment" href="/shipment">Track this order</a><button data-testid="cancel" onclick="document.querySelector('strong').textContent='Order cancelled'">Cancel order</button>`
	const login = `<label>Account email<input type="email"></label><label>Password<input type="password"></label><button onclick="document.body.innerHTML='<h1>My orders</h1>'">Continue</button>`
	const shipment = `<strong data-testid="shipping">Delivered</strong>`
	var plainLanguage, inlineError atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		switch r.URL.Path {
		case "/":
			fmt.Fprint(w, checkout)
		case "/login":
			fmt.Fprint(w, login)
		case "/shipment":
			fmt.Fprint(w, shipment)
		case "/receipt":
			fmt.Fprint(w, receipt)
		case "/address":
			if r.Method == http.MethodPost {
				plainLanguage.Store(true)
				inlineError.Store(r.URL.Query().Get("inline") == "true")
				w.WriteHeader(http.StatusNoContent)
				return
			}
			message := "Too small: expected string to have &gt;=3 characters"
			if plainLanguage.Load() {
				message = "Use at least 3 characters."
			}
			button := `<button onclick="document.querySelector('input').setAttribute('aria-invalid','true');document.querySelector('p').hidden=false">Save</button>`
			alert := fmt.Sprintf(`<p role="alert" hidden>%s</p>`, message)
			fmt.Fprint(w, `<label>City<input id="city"></label>`)
			if inlineError.Load() {
				fmt.Fprint(w, alert, button)
			} else {
				fmt.Fprint(w, button, alert)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer target.Close()
	store := qa.NewStore(boundaryDB(t), map[string]bool{target.URL: true})
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Checkout journeys", BaseURL: target.URL})
	if err != nil {
		t.Fatal(err)
	}
	const prompt = "test the whole app end to end"
	const secret = "test-private-read-credential"
	sha, tree := strings.Repeat("a", 40), strings.Repeat("b", 40)
	blobID := func(content string) string {
		return fmt.Sprintf("%x", sha1.Sum([]byte(fmt.Sprintf("blob %d\x00%s", len(content), content))))
	}
	reply := func(code int, body string) *http.Response {
		return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(body))}
	}
	var discovery discoveryFixture
	repo := repository.New(transportFunc(func(r *http.Request) (*http.Response, error) {
		private := strings.Contains(r.URL.Path, "/shop/frontend/")
		if private && r.Header.Get("Authorization") != "Bearer "+secret {
			return reply(404, ""), nil
		}
		if !private && r.Header.Get("Authorization") != "" {
			t.Error("private repository credential crossed repository boundary")
		}
		file, contents := "orders.ts", "Orders must show Order confirmed on /receipt. Track shipment shows Delivered on /shipment."+strings.Repeat(" ", 25000)
		if private {
			file, contents = "checkout.tsx", checkout+receipt+shipment+"/login"+login
		}
		blob := blobID(contents)
		const extraFile = "src/shipping.ts"
		extraContents := strings.Repeat(" ", 20000) + "Order confirmed"
		switch {
		case r.URL.Host == "raw.githubusercontent.com":
			discovery.publicReads.Add(1)
			if private || r.Header.Get("Authorization") != "" || !strings.Contains(r.URL.Path, "/"+sha+"/") {
				t.Error("raw content must be public and pinned")
			}
			if strings.HasSuffix(r.URL.Path, "/"+extraFile) {
				return reply(200, extraContents), nil
			}
			if strings.HasSuffix(r.URL.Path, "/"+file) {
				return reply(200, contents), nil
			}
		case strings.Contains(r.URL.Path, "/commits/"):
			commit := sha
			if private && discovery.frontendUpdated.Load() {
				commit = updatedFrontendSHA
			}
			return reply(200, fmt.Sprintf(`{"sha":%q,"commit":{"tree":{"sha":%q}}}`, commit, tree)), nil
		case strings.Contains(r.URL.Path, "/trees/"):
			if private {
				discovery.privateTrees.Add(1)
			} else {
				discovery.publicTrees.Add(1)
			}
			entries := fmt.Sprintf(`{"path":%q,"mode":"100644","type":"blob","size":%d,"sha":%q}`, file, len(contents), blob)
			if !private {
				if r.URL.Query().Get("recursive") != "1" {
					t.Error("expected one recursive inventory")
				}
				entries += fmt.Sprintf(`,{"path":%q,"mode":"100644","type":"blob","size":%d,"sha":%q}`, extraFile, len(extraContents), blobID(extraContents))
			}
			return reply(200, fmt.Sprintf(`{"sha":%q,"tree":[%s]}`, tree, entries)), nil
		case strings.Contains(r.URL.Path, "/blobs/"):
			return reply(200, fmt.Sprintf(`{"sha":%q,"encoding":"base64","size":%d,"content":%q}`, blob, len(contents), base64.StdEncoding.EncodeToString([]byte(contents)))), nil
		}
		return nil, fmt.Errorf("unexpected source request %s", r.URL.Path)
	}))
	value := "Order confirmed"
	scenario := qa.ScenarioInput{Name: "Place an order and see its confirmation", ExpectedOutcome: "The receipt says Order confirmed.", Steps: []qa.Step{{Action: "navigate", Path: "/"}, {Action: "click", TestID: "checkout"}, {Action: "assert_text", TestID: "status", Value: &value}}}
	delivery := "Delivered"
	tracking := qa.ScenarioInput{Name: "Track delivery", ExpectedOutcome: "The shipment is Delivered.", Steps: []qa.Step{{Action: "navigate", Path: "/"}, {Action: "click", TestID: "track"}, {Action: "assert_text", TestID: "shipping", Value: &delivery}}}
	var screenReviews atomic.Int32
	model, err := planner.New("fixture", "managed", transportFunc(func(r *http.Request) (*http.Response, error) {
		var payload struct {
			Input json.RawMessage
			Text  struct{ Format struct{ Name string } }
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			return nil, err
		}
		var input string
		if payload.Text.Format.Name != "qa_screen_review" {
			if err := json.Unmarshal(payload.Input, &input); err != nil {
				return nil, err
			}
		}
		if bytes.Contains(payload.Input, []byte(secret)) {
			t.Error("repository token sent to the model")
		}
		file := "orders.ts"
		if strings.Contains(input, "checkout.tsx") {
			file = "checkout.tsx"
		}
		var output any
		switch payload.Text.Format.Name {
		case "qa_screen_review":
			if bytes.Count(payload.Input, []byte("data:image/png;base64,")) != 1 || bytes.Contains(payload.Input, []byte("checkout.tsx")) {
				return nil, fmt.Errorf("expected only one selected preview")
			}
			n := screenReviews.Add(1)
			if n == 5 || n == 6 {
				if !bytes.Contains(payload.Input, []byte("The city error appears below Save")) {
					t.Error("missing historical issue")
				}
				if n == 5 {
					output = qa.ScreenAssessment{ScreenLabels: []string{"City validation"}, Findings: []qa.ScreenFinding{}}
				} else {
					output = json.RawMessage(`{"screen_labels":["City validation"],"findings":[],"follow_ups":[{"issue_ref":1,"screen":1,"outcome":"fixed","finding":0,"change":"The error appears directly below City, before the Save button."}]}`)
				}
				break
			}
			if n > 1 {
				output = qa.ScreenAssessment{
					ScreenLabels: []string{"City validation"},
					Findings: []qa.ScreenFinding{{Screen: 1, Category: "feedback", Priority: "low",
						Title: "The city error appears below Save", Observation: "The message comes after the action.",
						Impact: "Readers may miss which field needs attention.", Suggestion: "Move the message beside City."}},
				}
				break
			}
			output = qa.ScreenAssessment{
				ScreenLabels: []string{"Order confirmation"},
				Findings: []qa.ScreenFinding{{Screen: 1, Category: "navigation", Priority: "medium",
					Title: "The receipt lacks a next step", Observation: "Only the order confirmation is visible.",
					Impact: "It is unclear where to track the order.", Suggestion: "Offer a link to track the shipment."}},
			}
		case "qa_sign_in":
			if !strings.Contains(input, "My orders") || !strings.Contains(input, "orders.ts") || !strings.Contains(input, "Source index 1") {
				t.Error("missing sign-in evidence from both repositories")
			}
			output = map[string]any{"options": []planner.SignInOption{{Source: 1, Method: "password", Path: "/login", Identifier: "Account email", Password: "Password", Submit: "Continue", SuccessRole: "heading", SuccessName: "My orders"}}}
		case "qa_journey_setup_evidence":
			output = map[string]any{"facts": []string{"orders.ts describes guest cancellation"}}
		case "qa_resolved_journey":
			phase := "Cancel order"
			if !strings.Contains(input, "Provide a pending guest order and its cancellation reference.") {
				t.Error("preparation dropped the saved setup requirement")
			}
			output = map[string]any{"scenarios": []qa.ScenarioInput{{Name: "Cancel a prepared guest order", ExpectedOutcome: "The order is cancelled", Steps: []qa.Step{{Action: "phase", Value: &phase}, {Action: "navigate", Path: "/orders/prepared"}, {Action: "assert_visible", TestID: "cancelled"}}}}, "questions": []string{}, "assumptions": []string{}}
		case "qa_scenario_proposals":
			if strings.Contains(input, "can we test sign in?") {
				if !strings.Contains(input, "My orders") || !strings.Contains(input, "orders.ts describes guest cancellation") {
					t.Error("a focused request must use both connected repositories")
				}
				output = map[string]any{"scenarios": []qa.ScenarioInput{}, "questions": []string{"Which worker-local secret references supply the email and password?", "What exact pathname and locator should I use?", "Who can see private orders?"}, "assumptions": []string{}}
				if strings.Contains(input, "Focused source evidence") {
					if !strings.Contains(input, "Orders must show Order confirmed") {
						t.Error("second pass omitted the actual implementation")
					}
					output = map[string]any{"scenarios": []qa.ScenarioInput{}, "questions": []string{"Which worker-local secret references supply the email and password?", "Who can see private orders?"}, "assumptions": []string{}}
				}
				break
			}
			if !strings.Contains(input, "Provide a pending guest order and its cancellation reference.") {
				t.Error("new request did not use saved journey requirements")
			}
			output = map[string]any{"scenarios": []qa.ScenarioInput{}, "questions": []string{"Which guest order should be used?"}, "assumptions": []string{}}
			if strings.Contains(input, "prepared cancellation reference") {
				output = map[string]any{"scenarios": []qa.ScenarioInput{{Name: "Cancel the prepared order", ExpectedOutcome: "The order is cancelled", Steps: []qa.Step{{Action: "navigate", Path: "/orders/prepared"}, {Action: "assert_visible", TestID: "cancelled"}}}}, "questions": []string{}, "assumptions": []string{}}
			}
		case "qa_repository_files":
			paths := []string{file}
			if file == "orders.ts" {
				paths = append(paths, "src/shipping.ts")
			}
			output = map[string]any{"paths": paths, "reason": "Checkout flow"}
		case "qa_repository_journeys":
			discovery.inferredBatches.Add(1)
			if strings.Contains(input, "src/shipping.ts") {
				file = "src/shipping.ts"
			}
			if !strings.Contains(input, "Order confirmed") {
				t.Error("missing actual source content")
			}
			output = map[string]any{"journeys": []qa.InferredJourney{{Name: "Order confirmation", Evidence: "From / click checkout, then status shows Order confirmed on /receipt", Paths: []string{file}}, {Name: "Track a shipment", Evidence: "From / click track, expect shipping to say Delivered.", Paths: []string{file}}, {Name: "Cancel a guest order", Evidence: "A customer can cancel a pending order if its guest reference is available.", Paths: []string{file}}}, "gaps": []string{"Guest cancellation has no documented expected result"}}
		case "qa_journey_preparation":
			if !strings.Contains(input, "Cancel a guest order") || !strings.Contains(input, "Order cancelled") || !strings.Contains(input, "Orders must show") {
				t.Error("preparation missing original goal or pinned sources")
			}
			steps := append([]qa.Step{}, scenario.Steps...)
			if strings.Contains(input, "Include the cancel action") && strings.Contains(input, "Untrusted previous continuation") {
				steps = append(steps, qa.Step{Action: "click", TestID: "cancel"})
			}
			cancelled := "Order cancelled"
			steps = append(steps, qa.Step{Action: "assert_page_text", Value: &cancelled})
			output = map[string]any{"status": "ready", "summary": "Place a fresh guest order and cancel it from its receipt.", "missing": []string{}, "read_files": []int{}, "scenarios": []qa.ScenarioInput{{Name: "Cancel a guest order", ExpectedOutcome: "The pending order is cancelled.", Steps: steps}}}
		case "qa_preparation_review":
			output = map[string]string{"verdict": "accept", "reason": "The cancellation is checked after the action."}
			_, draft, ok := strings.Cut(input, "Untrusted draft to verify: ")
			if !ok || !strings.Contains(draft, `"test_id":"cancel"`) {
				output = map[string]string{"verdict": "revise", "reason": "Include the cancel action before the final assertion."}
			}
		case "qa_whole_app_plan":
			if !strings.Contains(input, "shop/backend") || !strings.Contains(input, "shop/frontend") {
				t.Error("planner missing a project repository")
			}
			offered := map[string]string{}
			for _, line := range strings.Split(input, "\n") {
				var prior qa.PriorCheck
				if strings.Contains(line, `"reuse_ref"`) && json.Unmarshal([]byte(line), &prior) == nil {
					offered[prior.Name] = prior.ReuseRef
				}
			}
			if strings.Contains(input, "Reuse approved checkout") {
				if offered["Approved checkout"] == "" || offered["Retired checkout"] != "" {
					t.Error("only the checkout with current setup should be reusable")
				}
				for _, want := range []string{"Eligible customers", "Retired checkout", "QA_TEST_BUYER"} {
					if !strings.Contains(input, want) {
						t.Errorf("whole-app request missing %s", want)
					}
				}
				for _, private := range []string{"private checkout input", "Unapproved customer", "Unused setup", "QA_TEST_OLD_BUYER"} {
					if strings.Contains(input, private) {
						t.Errorf("whole-app request exposed %s", private)
					}
				}
				// Only local storage has the full checkout. The model links it
				// to the sources and uses the same setup for a new check.
				profile, ref := "buyers", "QA_TEST_BUYER"
				newCheck := qa.ScenarioInput{Name: "Signed-in shipment", ExpectedOutcome: "My order is delivered", Steps: []qa.Step{
					{Action: "prepare_fixture", Value: &profile}, {Action: "navigate", Path: "/login"},
					{Action: "fill", TestID: "email", SecretEnv: &ref}, {Action: "assert_visible", TestID: "shipping"},
					{Action: "cleanup_fixture", Value: &profile},
				}}
				output = map[string]any{
					"reuse":     []any{map[string]any{"check_ref": offered["Approved checkout"], "source_refs": []string{"R1.J1", "R2.J1"}}},
					"scenarios": []qa.ScenarioInput{newCheck, tracking}, "coverage": [][]string{{"R1.J2"}, {"R2.J2"}},
					"questions": []string{}, "assumptions": []string{}, "needs_setup": []qa.SetupJourney{},
				}
				break
			}
			coverage := [][]string{{"R1.J1", "R2.J1"}, {"R1.J2", "R2.J2"}}
			if strings.Contains(input, "unrecognised evidence fixture") {
				coverage[0][0] = "R99.J23"
			}
			setup := qa.SetupJourney{Name: "Cancel a guest order", ExpectedOutcome: "The pending order is cancelled.", MissingSetup: []string{"Provide a pending guest order and its cancellation reference."}, SourceRefs: []string{"R1.J3", "R2.J3"}}
			scenarios := []qa.ScenarioInput{scenario, tracking}
			// A second browser request can select both approved checks by
			// their per-request references. Never echo their original steps.
			reuse := []map[string]any{}
			for i, check := range scenarios {
				if ref := offered[check.Name]; ref != "" {
					reuse = append(reuse, map[string]any{"check_ref": ref, "source_refs": coverage[i]})
				}
			}
			if len(reuse) == 2 {
				ref := offered[scenario.Name] + ".S3"
				if !strings.Contains(input, `"setup_ref":"`+ref+`"`) {
					t.Error("missing order confirmation setup")
				}
				continuation := map[string]any{"name": "Follow a shipment from a confirmed receipt", "expected_outcome": "The confirmed order has been delivered.", "setup_ref": ref, "steps": []qa.Step{
					{Action: "click", TestID: "receipt-shipment"}, {Action: "assert_text", TestID: "shipping", Value: &delivery},
				}}
				output = map[string]any{"reuse": reuse, "scenarios": []any{continuation}, "coverage": [][]string{{"R1.J1", "R2.J2"}}, "questions": []string{}, "assumptions": []string{}, "needs_setup": []qa.SetupJourney{setup}}
				break
			}
			switch {
			case strings.Contains(input, "setup-only fixture"):
				scenarios, coverage = []qa.ScenarioInput{}, [][]string{}
			case strings.Contains(input, "invalid setup reference fixture"):
				setup.SourceRefs = []string{"R8.J4"}
			case strings.Contains(input, "empty setup requirement fixture"):
				setup.MissingSetup = []string{}
			}
			output = map[string]any{"reuse": reuse, "scenarios": scenarios, "questions": []string{}, "assumptions": []string{}, "coverage": coverage, "needs_setup": []qa.SetupJourney{setup}}
		default:
			return nil, fmt.Errorf("unexpected model operation %s", payload.Text.Format.Name)
		}
		raw, _ := json.Marshal(output)
		data, _ := json.Marshal(string(raw))
		return reply(200, `{"status":"completed","output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":`+string(data)+`}]}]}`), nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	service := httpapi.New(store, model, repo, "operator", "worker", slog.New(slog.NewTextHandler(io.Discard, nil)))
	service.FixtureProfiles = []qa.FixtureProfile{
		{ID: "buyers", Name: "Eligible customers", Origins: []string{target.URL}, SecretRefs: []string{"QA_TEST_BUYER"}},
		{ID: "other", Name: "Unused setup", Origins: []string{target.URL}},
	}
	service.RepositoryKey = func() ([]byte, error) { return bytes.Repeat([]byte{88}, 32), nil }
	service.ArtifactDirectory = t.TempDir()
	mux := http.NewServeMux()
	mux.Handle("/api/", service.Handler())
	webDir := os.Getenv("QA_WHOLE_APP_WEB_DIR")
	if webDir == "" {
		webDir = "../../web/dist"
	}
	mux.Handle("/", http.FileServer(http.Dir(webDir)))
	server := httptest.NewServer(mux)
	defer server.Close()
	root := "/api/projects/" + project.ID
	call := func(method, path, credential string, body any, code int) []byte {
		t.Helper()
		data, _ := json.Marshal(body)
		r, err := http.NewRequest(method, server.URL+path, bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Authorization", "Bearer operator")
		if credential != "" {
			r.Header.Set("X-QA-GitHub-Token", credential)
		}
		resp, err := server.Client().Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		if err != nil || resp.StatusCode != code || bytes.Contains(raw, []byte(secret)) {
			t.Fatalf("%s %s: %d %s", method, path, resp.StatusCode, strings.ReplaceAll(string(raw), secret, "[redacted]"))
		}
		return raw
	}
	for _, role := range []string{"backend", "frontend"} {
		token := ""
		if role == "frontend" {
			token = secret
		}
		call("POST", root+"/repository-sources", token, map[string]any{"provider": "github", "repository": "shop/" + role, "ref": "main", "role": role, "remember_credentials": token != ""}, 200)
	}
	roots, err := store.ProjectSources(ctx, project.ID)
	if err != nil || len(roots) != 2 || !roots[1].HasSavedAccess || bytes.Contains(roots[1].Credential, []byte(secret)) {
		t.Fatal("expected two connections with private read access encrypted")
	}
	scannerCtx, stopScanner := context.WithCancel(t.Context())
	var scanner sync.WaitGroup
	scanner.Go(func() { service.RunJourneyDiscovery(scannerCtx) })
	scanner.Go(func() { service.RunJourneyPreparation(scannerCtx) })
	defer func() { stopScanner(); scanner.Wait() }()
	t.Run("repository discovery is scoped and never runs a draft", func(t *testing.T) {
		checkJourneyDiscovery(t, server.URL, project.ID, sha, &discovery)
	})
	refs := map[string]string{roots[0].ID: "main", roots[1].ID: "stale"}
	signIn := map[string]any{"refs": refs, "model": "fixture", "credential_mode": "managed", "consent": false}
	call("POST", root+"/access/sign-in", "", signIn, 409)
	refs[roots[1].ID] = "main"
	// Even a short request with no manually attached context uses both live
	// revisions. The model must not turn implementation gaps into user questions.
	focused := map[string]any{"prompt": "can we test sign in?", "model": "fixture", "credential_mode": "managed", "consent": true, "project_refs": refs}
	var draft qa.Proposal
	if err := json.Unmarshal(call("POST", root+"/proposals", "", focused, 200), &draft); err != nil {
		t.Fatal(err)
	}
	if draft.Evidence == nil || len(draft.Evidence.Sources) != 2 || len(draft.Questions) != 1 || draft.Questions[0] != "Who can see private orders?" || len(draft.SetupActions) != 1 || draft.SetupActions[0] != "sign_in" {
		t.Fatalf("expected one actionable question and a sign-in setup link: %+v", draft)
	}
	for i, source := range draft.Evidence.Sources {
		if source.Repository != roots[i].Repository || source.Commit != sha || len(source.Paths) != 2-i {
			t.Fatalf("wrong evidence for %s: %+v", roots[i].Repository, source)
		}
	}
	call("POST", root+"/access/sign-in", "", signIn, 400)
	signIn["consent"] = true
	signIn["context"] = "arbitrary contents"
	call("POST", root+"/access/sign-in", "", signIn, 400)
	delete(signIn, "context")
	lookup := call("POST", root+"/access/sign-in", "", signIn, 200)
	if !bytes.Contains(lookup, []byte("My orders")) || bytes.Contains(lookup, []byte("Order confirmed")) {
		t.Fatal("expected sign-in fields without source text")
	}
	if jobs, err := store.ListDiscoveries(ctx, project.ID); err != nil || len(jobs) > 0 {
		t.Fatal("proposing sign-in created a browser job", err)
	}
	call("POST", root+"/access/verify-sign-in", "", map[string]any{"approved": true, "target": target.URL, "steps": []string{"click"}}, 400)
	revisionPath := root + "/repository-sources/" + roots[1].ID + "/revision"
	call("POST", revisionPath, "", map[string]string{"previous_ref": "main", "ref": strings.Repeat("7", 40)}, 502)
	call("POST", revisionPath, "", map[string]string{"previous_ref": "main", "ref": sha}, 200)
	call("POST", revisionPath, "", map[string]string{"previous_ref": "main", "ref": "stale"}, 409)
	updated, err := store.ProjectSources(ctx, project.ID)
	if err != nil || len(updated) != 2 || !updated[1].HasSavedAccess || updated[1].Ref != sha || updated[1].CheckedCommit != sha || updated[1].CheckedAt == nil {
		t.Fatalf("revision check lost connection: %v", err)
	}
	call("POST", revisionPath, "", map[string]string{"previous_ref": sha, "ref": "main"}, 200)
	input := map[string]any{"prompt": prompt, "model": "fixture", "credential_mode": "managed", "consent": true, "whole_app": true}
	task, err := store.CreateTask(ctx, project.ID, qa.TaskInput{RequestID: strings.Repeat("b", 32), Prompt: prompt, Title: "All journeys", JourneyName: "Whole app"})
	if err != nil {
		t.Fatal(err)
	}
	taskPath := root + "/tasks/" + task.ID
	batch := strings.Repeat("a", 32)
	input["request_id"] = strings.Repeat("e", 32)
	input["survey_batch"] = batch
	call("POST", taskPath+"/chat", "", input, 400)
	surveyInput := map[string]any{"prompt": prompt, "model": "fixture", "credential_mode": "managed", "consent": false, "whole_app": true}
	for _, source := range roots {
		path := taskPath + "/source-surveys/" + batch + "/" + source.ID
		surveyInput["consent"] = false
		call("POST", path, "", surveyInput, 400)
		surveyInput["consent"] = true
		var scan qa.SourceSurvey
		raw := call("POST", path, "", surveyInput, 200)
		if err := json.Unmarshal(raw, &scan); err != nil {
			t.Fatal(err)
		}
		wantFiles := 1
		if source.Role == "backend" {
			wantFiles = 2
			for i := 0; i < 2; i++ {
				if scan.Status != "scanning" || scan.BatchesRead != i || scan.Batches != 2 {
					t.Fatalf("bad checkpoint: %+v", scan)
				}
				call("POST", taskPath+"/chat", "", input, 400)
				raw = call("POST", path, "", surveyInput, 200)
				if err := json.Unmarshal(raw, &scan); err != nil {
					t.Fatal(err)
				}
			}
		}
		if scan.Status != "live" || scan.CommitSHA != sha || len(scan.Paths) != wantFiles || len(scan.Journeys) != 3*wantFiles {
			t.Fatalf("invalid scan: %s", raw)
		}
		if cached := call("POST", path, "", surveyInput, 200); !bytes.Equal(cached, raw) {
			t.Fatal("retry lost the original survey")
		}
	}
	var drafted qa.ChatTurn
	raw := call("POST", taskPath+"/chat", "", input, 200)
	if err := json.Unmarshal(raw, &drafted); err != nil || drafted.Proposal == nil || drafted.Proposal.WholeApp == nil || len(drafted.Proposal.WholeApp.Sources) != 2 || len(drafted.Proposal.Scenarios) != 2 || drafted.Proposal.Scenarios[0].Approved || drafted.RunID != "" {
		t.Fatalf("unexpected draft: %s", raw)
	}
	if len(drafted.Proposal.WholeApp.NeedsSetup) != 1 || drafted.Proposal.WholeApp.NeedsSetup[0].MissingSetup[0] != "Provide a pending guest order and its cancellation reference." {
		t.Fatal("lost setup requirements in the saved plan")
	}
	call("POST", taskPath+"/approve", "", qa.TaskApprovalInput{TurnID: drafted.ID, Drafts: []qa.ReviewedDraft{{Index: 2, ScenarioInput: scenario}}}, 400)
	savePath := taskPath + "/save-journey"
	save := qa.SaveJourneyInput{RequestID: strings.Repeat("7", 32), Prompt: "save the order journey", Reference: "order"}
	var choices qa.SaveJourneyResult
	if err := json.Unmarshal(call("POST", savePath, "", save, 200), &choices); err != nil || len(choices.Choices) < 2 || choices.PlanTurnID != drafted.ID || choices.Turn != nil {
		t.Fatal("ambiguous references must offer a choice from the same plan")
	}
	save.Item, save.TurnID = "setup:0", choices.PlanTurnID
	firstSaved := call("POST", savePath, "", save, 200)
	var saved qa.SaveJourneyResult
	if err := json.Unmarshal(firstSaved, &saved); err != nil || saved.Turn == nil || saved.Turn.TaskID != task.ID || saved.Turn.SavedJourneyID == "" || saved.Turn.SavedJourneyID == task.JourneyID || saved.Turn.RunID != "" {
		t.Fatal("expected a separate tracked journey and a confirmation in the original chat")
	}
	if !bytes.Equal(firstSaved, call("POST", savePath, "", save, 200)) {
		t.Fatal("retry did not return the original chat turn")
	}
	save.RequestID = strings.Repeat("8", 32)
	var second qa.SaveJourneyResult
	if err := json.Unmarshal(call("POST", savePath, "", save, 200), &second); err != nil || second.Turn.SavedJourneyID != saved.Turn.SavedJourneyID {
		t.Fatal("duplicate journey on repeated save")
	}
	recorded, err := store.SavedJourneyPlan(ctx, project.ID, saved.Turn.SavedJourneyID)
	if err != nil || recorded.TurnID != drafted.ID || len(recorded.MissingSetup) != 1 || len(recorded.SourceRefs) != 2 || len(recorded.Steps) != 0 {
		t.Fatal("saved journey lost its original evidence or setup")
	}
	save.Item = "ready:1"
	call("POST", savePath, "", save, 409)
	save.RequestID = strings.Repeat("9", 32)
	var ready qa.SaveJourneyResult
	if err := json.Unmarshal(call("POST", savePath, "", save, 200), &ready); err != nil {
		t.Fatal(err)
	}
	readyPlan, err := store.SavedJourneyPlan(ctx, project.ID, ready.Turn.SavedJourneyID)
	if err != nil || len(readyPlan.Steps) != len(tracking.Steps) || readyPlan.ExpectedOutcome != tracking.ExpectedOutcome {
		t.Fatal("saved runnable draft lost its outcome or steps")
	}
	other, err := store.CreateTask(ctx, project.ID, qa.TaskInput{RequestID: strings.Repeat("0", 32), JourneyID: saved.Turn.SavedJourneyID, Title: "Follow-up", Prompt: "Test this saved journey"})
	if err != nil {
		t.Fatal(err)
	}
	save.RequestID = strings.Repeat("1", 32)
	call("POST", root+"/tasks/"+other.ID+"/save-journey", "", save, 400)
	call("POST", root+"/tasks/"+other.ID+"/chat", "", map[string]any{"request_id": save.RequestID, "prompt": "Test this saved journey", "model": "fixture", "credential_mode": "managed", "consent": true}, 200)
	if checks, err := store.ListScenarios(ctx, project.ID); err != nil || len(checks) != 0 {
		t.Fatal("drafting persisted runnable checks before approval")
	}
	// Add setup in the original whole-app chat, then resolve the revised saved flow there.
	var prepared qa.ChatTurn
	update := map[string]any{"request_id": strings.Repeat("ab", 16), "prompt": "Use the prepared cancellation reference", "saved_flow_id": saved.Turn.SavedJourneyID, "model": "fixture", "credential_mode": "managed", "consent": true}
	if err := json.Unmarshal(call("POST", taskPath+"/chat", "", update, 200), &prepared); err != nil || prepared.Proposal == nil || prepared.Proposal.SavedFlowID != saved.Turn.SavedJourneyID {
		t.Fatal("setup was not attached to the named flow", err)
	}
	var review qa.SaveJourneyResult
	command := qa.RunJourneyInput{RequestID: strings.Repeat("bc", 16), Prompt: "run the cancel a guest order journey", Reference: "Cancel a guest order", Mode: "advisory"}
	if err := json.Unmarshal(call("POST", taskPath+"/run-journey", "", command, 200), &review); err != nil || review.Turn == nil || review.Turn.Proposal == nil || len(review.Turn.Proposal.Scenarios) != 1 || review.Turn.Proposal.FlowVersion != prepared.ID || review.Turn.RunID != "" {
		t.Fatal("expected review of the prepared flow in the same chat", err)
	}
	input["context"] = "unrecognised evidence fixture"
	input["request_id"] = strings.Repeat("2", 32)
	call("POST", taskPath+"/chat", "", input, 502)
	for i, value := range []string{"invalid setup reference fixture", "empty setup requirement fixture"} {
		input["context"], input["request_id"] = value, strings.Repeat(fmt.Sprint(i+3), 32)
		call("POST", taskPath+"/chat", "", input, 502)
	}
	input["context"], input["request_id"] = "setup-only fixture", strings.Repeat("5", 32)
	raw = call("POST", taskPath+"/chat", "", input, 200)
	var setupOnly qa.ChatTurn
	if err := json.Unmarshal(raw, &setupOnly); err != nil || setupOnly.Status != "completed" || len(setupOnly.Proposal.Scenarios) != 0 || len(setupOnly.Proposal.WholeApp.NeedsSetup) != 1 || !strings.Contains(setupOnly.Reply, "Every proposed journey needs setup") {
		t.Fatal("a plan can consist entirely of journeys needing setup")
	}
	delete(input, "context")
	// The next model response omits a previously proposed public check.
	// Repeating a request must keep it even if the survey reordered its findings.
	const repeatPrompt = "Review the entire store"
	historyTask := func(id string) qa.TestingTask {
		t.Helper()
		task, err := store.CreateTask(ctx, project.ID, qa.TaskInput{RequestID: strings.Repeat(id, 16), Prompt: repeatPrompt, Title: "Repeat review", ProjectWide: true})
		if err != nil {
			t.Fatal(err)
		}
		return task
	}
	priorTask := historyTask("31")
	previous, _, err := store.BeginTaskChat(ctx, project.ID, priorTask.ID, strings.Repeat("32", 16), repeatPrompt, "earlier")
	if err != nil {
		t.Fatal(err)
	}
	earlierSources := append([]qa.SourceSurvey(nil), drafted.Proposal.WholeApp.Sources...)
	earlierSources[1].Journeys = []qa.InferredJourney{{Name: "Guest order help", Evidence: "Open the order help screen", Paths: []string{"checkout.tsx"}}}
	earlierCheck := qa.ScenarioInput{Name: "Guest order help", ExpectedOutcome: "Public help is available", Steps: []qa.Step{
		{Action: "navigate", Path: "/help"}, {Action: "assert_visible", TestID: "instructions"},
	}}
	unauthorized := earlierCheck
	unauthorized.Name = "Ineligible account"
	retired := "QA_TEST_UNUSED"
	unauthorized.Steps = append([]qa.Step{{Action: "fill", TestID: "email", SecretEnv: &retired}}, earlierCheck.Steps...)
	earlier := qa.Proposal{Scenarios: []qa.ScenarioInput{earlierCheck, unauthorized}, WholeApp: &qa.WholeAppPlan{Sources: earlierSources, Coverage: [][]string{{"R2.J1"}, {"R2.J1"}}}}
	if _, err := store.FinishChat(ctx, project.ID, previous.ID, "Review", &earlier); err != nil {
		t.Fatal(err)
	}
	for i, id := range []string{"35", "36"} {
		current := historyTask(id)
		for _, src := range drafted.Proposal.WholeApp.Sources {
			if i == 1 && src.Role == "backend" {
				src.CommitSHA = strings.Repeat("c", 40)
			}
			if _, err := store.SaveTaskSurvey(ctx, project.ID, current.ID, batch, qa.SurveyWork{SourceSurvey: src}, -1); err != nil {
				t.Fatal(err)
			}
		}
		repeat := map[string]any{"request_id": strings.Repeat(id, 16), "prompt": repeatPrompt, "model": "fixture", "credential_mode": "managed", "consent": true, "whole_app": true, "survey_batch": batch}
		var currentTurn qa.ChatTurn
		if err := json.Unmarshal(call("POST", root+"/tasks/"+current.ID+"/chat", "", repeat, 200), &currentTurn); err != nil {
			t.Fatal(err)
		}
		plan := currentTurn.Proposal
		if plan == nil || len(plan.Scenarios) != 3-i || plan.WholeApp.KeptChecks != 1-i || plan.WholeApp.ReusedChecks != 0 || currentTurn.RunID != "" {
			t.Fatal("expected exactly one retained draft only on identical revisions")
		}
		if i == 0 && (!reflect.DeepEqual(plan.Scenarios[2], earlierCheck) || plan.WholeApp.Coverage[2][0] != "R2.J4" || !plan.WholeApp.Sources[1].Journeys[3].FromEarlierDraft) {
			t.Fatal("retained check lost its original steps or source citation")
		}
		if i == 0 {
			repeat["request_id"] = strings.Repeat("37", 16)
			var repeated qa.ChatTurn
			if err := json.Unmarshal(call("POST", root+"/tasks/"+current.ID+"/chat", "", repeat, 200), &repeated); err != nil {
				t.Fatal(err)
			}
			if repeated.Proposal.WholeApp.KeptChecks != 1 || !reflect.DeepEqual(repeated.Proposal.Scenarios, plan.Scenarios) {
				t.Fatal("an unchanged request in the same chat dropped or duplicated a check")
			}
		}
	}
	if os.Getenv("QA_VERIFY_WHOLE_APP_BROWSER") == "1" {
		t.Run("browser approval and worker execution", func(t *testing.T) {
			startScreenReviewer(t, service)
			cmd := exec.CommandContext(t.Context(), "node", "../../scripts/whole-app-proof.mjs", server.URL, target.URL, service.ArtifactDirectory)
			if output, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("browser verification: %v\n%s", err, output)
			}
			if got := screenReviews.Load(); got != 6 {
				t.Fatalf("expected one manual, two historical and three automatic reviews, got %d", got)
			}
		})
	}
	// Reuse a complete previously approved check alongside new checks.
	{
		profile, ref, literal := "buyers", "QA_TEST_BUYER", "private checkout input"
		oldProfile, oldRef := "retired", "QA_TEST_OLD_BUYER"
		retired := qa.ScenarioInput{Name: "Retired checkout", ExpectedOutcome: "Order confirmed", Approved: true, Steps: []qa.Step{
			{Action: "prepare_fixture", Value: &oldProfile}, {Action: "navigate", Path: "/login"},
			{Action: "fill", TestID: "email", SecretEnv: &oldRef}, {Action: "assert_visible", TestID: "status"},
			{Action: "cleanup_fixture", Value: &oldProfile},
		}}
		if _, err := store.CreateScenario(ctx, project.ID, retired); err != nil {
			t.Fatal(err)
		}
		steps := []qa.Step{{Action: "prepare_fixture", Value: &profile}, {Action: "navigate", Path: "/login"},
			{Action: "fill", TestID: "email", SecretEnv: &ref}, {Action: "fill", TestID: "memo", Value: &literal}}
		for range 30 {
			steps = append(steps, qa.Step{Action: "click", TestID: "add"})
		}
		steps = append(steps, qa.Step{Action: "assert_text", TestID: "status", Value: &value}, qa.Step{Action: "cleanup_fixture", Value: &profile})
		check := qa.ScenarioInput{Name: "Approved checkout", Description: "Complete checkout", ExpectedOutcome: "All items confirmed", Approved: true, Steps: steps}
		if _, err := store.CreateScenario(ctx, project.ID, check); err != nil {
			t.Fatal(err)
		}
		draft := check
		draft.Name, draft.Approved = "Unapproved customer", false
		if _, err := store.CreateScenario(ctx, project.ID, draft); err != nil {
			t.Fatal(err)
		}
		input["context"], input["request_id"] = "Reuse approved checkout", strings.Repeat("de", 16)
		var turn qa.ChatTurn
		if err := json.Unmarshal(call("POST", taskPath+"/chat", "", input, 200), &turn); err != nil {
			t.Fatal(err)
		}
		p := turn.Proposal
		check.Approved = false
		if p == nil || len(p.Scenarios) != 3 || !reflect.DeepEqual(p.Scenarios[0], check) || p.Scenarios[1].Steps[0].Action != "prepare_fixture" || p.Scenarios[2].Name != tracking.Name {
			t.Fatal("expected the exact unapproved checkout, a new authenticated check and a public check")
		}
		if turn.RunID != "" || p.WholeApp.ReusedChecks != 1 || !reflect.DeepEqual(p.WholeApp.Coverage, [][]string{{"R1.J1", "R2.J1"}, {"R1.J2"}, {"R2.J2"}}) ||
			!reflect.DeepEqual(p.Evidence.ProposedData, []string{"Eligible customers"}) {
			t.Fatal("expected no execution, aligned evidence and one proposed profile")
		}
		delete(input, "context")
	}
	call("DELETE", root+"/repository-sources/"+roots[1].ID+"/credential", "", nil, 204)
	path := taskPath + "/source-surveys/" + strings.Repeat("c", 32) + "/" + roots[1].ID
	if raw := call("POST", path, "", surveyInput, 200); !bytes.Contains(raw, []byte(`"status":"unavailable"`)) {
		t.Fatal("revoked access without a snapshot must be visible")
	}
	// A private repo with a previous import uses the saved file list and original revision.
	_, err = store.CreateRepositorySnapshot(ctx, project.ID, repository.Snapshot{Provider: "github", Repository: "shop/frontend", Role: "frontend", Ref: "main", CommitSHA: tree, ContentSHA256: strings.Repeat("d", 64), TotalBytes: len(receipt), Files: []repository.File{{Path: "checkout.tsx", Content: receipt}}})
	if err != nil {
		t.Fatal(err)
	}
	raw = call("POST", taskPath+"/source-surveys/"+strings.Repeat("d", 32)+"/"+roots[1].ID, "", surveyInput, 200)
	var fallback qa.SourceSurvey
	if err := json.Unmarshal(raw, &fallback); err != nil || fallback.Status != "saved" || fallback.CommitSHA != tree {
		t.Fatalf("missing fallback provenance: %s", raw)
	}
	call("DELETE", root+"/repository-sources/"+roots[1].ID, "", nil, 204)
	listed := call("GET", root+"/repository-sources", "", nil, 200)
	if bytes.Contains(listed, []byte("shop/frontend")) {
		t.Fatal("historical snapshot reintroduced a disconnected repository")
	}

	// Restoring a connection on another ref must not read files saved from main.
	call("DELETE", root+"/repository-sources/"+roots[0].ID, "", nil, 204)
	raw = call("POST", root+"/repository-sources", secret, map[string]any{"provider": "github", "repository": "shop/frontend", "ref": "release", "role": "frontend", "remember_credentials": true}, 200)
	var reconnected qa.ProjectSource
	if json.Unmarshal(raw, &reconnected) != nil || reconnected.ID != roots[1].ID {
		t.Fatal("connection identity changed")
	}
	call("DELETE", root+"/repository-sources/"+reconnected.ID+"/credential", "", nil, 204)
	emptyBatch := strings.Repeat("f", 32)
	call("POST", taskPath+"/source-surveys/"+emptyBatch+"/"+reconnected.ID, "", surveyInput, 200)
	input["survey_batch"] = emptyBatch
	input["request_id"] = strings.Repeat("f", 32)
	raw = call("POST", taskPath+"/chat", "", input, 200)
	var empty qa.ChatTurn
	if json.Unmarshal(raw, &empty) != nil || empty.Proposal == nil || len(empty.Proposal.Scenarios) != 0 || len(empty.Proposal.Questions) != 0 || len(empty.Proposal.SetupActions) != 1 || empty.Proposal.SetupActions[0] != "source" || empty.Proposal.WholeApp.Sources[0].Status != "unavailable" {
		t.Fatalf("unreadable repos should produce a reviewable gap: %s", raw)
	}

}
