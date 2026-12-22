package httpapi_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Chibuoyimm/qa-agent/internal/httpapi"
	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
	"github.com/Chibuoyimm/qa-agent/internal/repository"
)

// Drive the manual, automatic and explicitly requested paths through the
// actual evidence reader, queue, provider parser and database.
func TestScreenIssueVerification(t *testing.T) {
	ctx := t.Context()
	db := boundaryDB(t)
	store := qa.NewStore(db, map[string]bool{"http://localhost:4174": true})
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Confirmation", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	sc, err := store.CreateScenario(ctx, project.ID, qa.ScenarioInput{Name: "Private checkout", ExpectedOutcome: "A receipt opens", Approved: true, Steps: []qa.Step{{Action: "navigate", Path: "/"}, {Action: "assert_visible", TestID: "receipt"}}})
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	model, err := planner.New("vision", "workspace", transportFunc(func(r *http.Request) (*http.Response, error) {
		data, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, err
		}
		n := calls.Add(1)
		if bytes.Count(data, []byte("data:image/png;base64,")) != 1 || bytes.Contains(data, []byte("Private checkout")) || bytes.Contains(data, []byte(sc.ID)) {
			t.Error("sent unrelated or historical evidence")
		}
		var payload struct {
			Input []struct{ Content []struct{ Text string } }
		}
		if err := json.Unmarshal(data, &payload); err != nil {
			return nil, err
		}
		var instructions string
		for _, part := range payload.Input {
			for _, item := range part.Content {
				instructions += item.Text
			}
		}
		wantHistory := n >= 3
		if strings.Contains(instructions, "Retry is missing") != wantHistory || strings.Contains(instructions, `"can_verify":true`) != (n == 5) {
			t.Errorf("unexpected context or comparison eligibility for request %d", n)
		}
		// The model claims resolution even on identical pixels. Only the
		// final response is eligible for a real fix.
		response := `{"screen_labels":["Receipt"],"findings":[],"follow_ups":[{"issue_ref":1,"outcome":"fixed","screen":1,"finding":0,"change":"There is a Retry button beside the message."}]}`
		if n == 1 {
			response = `{"screen_labels":["Receipt"],"findings":[{"screen":1,"priority":"high","category":"feedback","title":"Retry is missing","observation":"A retry message appears without a button.","impact":"Readers are stuck.","suggestion":"Show a Retry button."}]}`
		}
		encoded, _ := json.Marshal(response)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"status":"completed","output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":` + string(encoded) + `}]}]}`))}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	app := httpapi.New(store, model, repository.New(nil), "operator", "worker", slog.New(slog.NewTextHandler(io.Discard, nil)))
	app.ArtifactDirectory = t.TempDir()
	handler := app.Handler()
	complete := func(run qa.Run, pixel byte, metadata string) string {
		t.Helper()
		claimed, lease, _, ok, err := store.ClaimRun(ctx, "browser")
		if err != nil || !ok || claimed.ID != run.ID {
			t.Fatal(err)
		}
		if run.SourceRunID == "" {
			if len(claimed.PriorityScreenSteps) != 0 {
				t.Fatal("unexpected capture targets for a fresh run")
			}
		} else if !slices.Equal(claimed.PriorityScreenSteps[sc.ID], []int{2}) ||
			len(claimed.ScreenIssues) != 0 || !claimed.Scenarios[0].SameSteps(sc.ScenarioInput) {
			t.Fatal("expected only the open step and the unchanged approval in the claim")
		}
		var imageData bytes.Buffer
		frame := image.NewRGBA(image.Rect(0, 0, 1280, 720))
		frame.Pix[0], frame.Pix[3] = pixel, 255
		if err := png.Encode(&imageData, frame); err != nil {
			t.Fatal(err)
		}
		data := append(imageData.Bytes(), metadata...)
		digest := fmt.Sprintf("%x", sha256.Sum256(data))
		screens := []qa.ReviewScreen{{Step: 2, SHA256: digest}}
		// Identical pixels from an earlier visit must not erase the later
		// comparison. The provider must still get exactly one image.
		if run.SourceRunID != "" {
			screens = []qa.ReviewScreen{{Step: 1, SHA256: digest}, {Step: 2, SHA256: digest}}
		}
		results := []qa.ScenarioResult{{ScenarioID: sc.ID, Status: "passed", StepResults: []qa.ExecutionStepResult{{Action: "navigate", Status: "passed"}, {Index: 1, Action: "assert_visible", Status: "passed"}}, ReviewScreens: screens}}
		run.Results = results
		for _, path := range run.ReviewScreenPaths(digest) {
			file := filepath.Join(app.ArtifactDirectory, path)
			if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(file, data, 0600); err != nil {
				t.Fatal(err)
			}
		}
		if err = store.RecordProgress(ctx, run.ID, qa.CompleteInput{LeaseToken: lease, Results: results}); err != nil {
			t.Fatal(err)
		}
		if _, err = store.CompleteRun(ctx, run.ID, qa.CompleteInput{LeaseToken: lease, Results: results}); err != nil {
			t.Fatal(err)
		}
		return digest
	}
	first, err := store.CreateRun(ctx, project.ID, qa.RunInput{Mode: "blocking", ScenarioIDs: []string{sc.ID}})
	if err != nil {
		t.Fatal(err)
	}
	digest := complete(first, 30, "old metadata")
	review := func(id, options string, status int) {
		t.Helper()
		body := `{"provider":"openai","model":"vision","consent":true,"credential_mode":"managed","request_id":"` + strings.Repeat(id, 32) + `",` + options + `}`
		req := httptest.NewRequest("POST", "/api/runs/"+first.ID+"/screen-reviews", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer operator")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != status {
			t.Fatal(rec.Code, rec.Body.String())
		}
	}
	check := func(id, want string) qa.ScreenIssue {
		t.Helper()
		until := time.Now().Add(10 * time.Second)
		for time.Now().Before(until) {
			run, err := store.GetRun(ctx, id)
			if err != nil || run.Gate != "pass" || len(run.ScreenReviews) == 0 {
				t.Fatal("lost result", err)
			}
			if run.ScreenReviews[0].Status == "pending" {
				time.Sleep(30 * time.Millisecond)
				continue
			}
			if run.ScreenReviews[0].Status != "completed" || len(run.ScreenIssues) != 1 || run.ScreenIssues[0].Status != want {
				t.Fatalf("expected %s, got %+v %+v", want, run.ScreenIssues, run.ScreenReviews)
			}
			return run.ScreenIssues[0]
		}
		t.Fatal("review did not complete")
		return qa.ScreenIssue{}
	}
	selected := `"screen_ids":["` + digest + `"]`
	review("a", selected, 201)
	firstIssue := check(first.ID, "new")
	review("b", selected, 201)
	check(first.ID, "unverified")
	settings := qa.ScreenReviewSettings{Enabled: true, AllScreens: true, CompareFindings: true, Provider: "openai", CredentialMode: "managed", Model: "vision"}
	if err := store.SetScreenReviewSettings(ctx, project.ID, settings); err != nil {
		t.Fatal(err)
	}
	startScreenReviewer(t, app)
	review("c", `"all_screens":true,"compare_findings":true`, 202)
	check(first.ID, "unverified")
	recheck := func(source, id string, pixel byte) string {
		t.Helper()
		next, err := store.RecheckRun(ctx, source, qa.RecheckInput{RequestID: strings.Repeat(id, 32), Mode: "blocking"})
		if err != nil {
			t.Fatal(err)
		}
		complete(next, pixel, "new metadata")
		return next.ID
	}
	same := recheck(first.ID, "d", 30)
	check(same, "unverified")
	changed := recheck(same, "e", 80)
	fixed := check(changed, "fixed")
	if fixed.ID != firstIssue.ID || len(fixed.Proof) != 1 || fixed.Proof[0].RunID != changed || fixed.Evidence[0].RunID != first.ID || calls.Load() != 5 {
		t.Fatal("lost verification provenance", fixed, calls.Load())
	}
	if sources := fixed.Proof[0].Sources; len(sources) != 2 || sources[1].Step != 2 {
		t.Fatal("the proof lost the targeted return visit", sources)
	}
	list, err := store.ListRuns(ctx, project.ID)
	if err != nil || len(list) != 3 || len(list[0].ScreenIssues) != 1 || list[0].ScreenIssues[0].Status != "fixed" || list[2].ScreenIssues[0].Status != "unverified" {
		t.Fatal("inconsistent history or previous reports changed", err)
	}
}
