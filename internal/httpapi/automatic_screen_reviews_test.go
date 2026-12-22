package httpapi_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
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
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Chibuoyimm/qa-agent/internal/httpapi"
	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
	"github.com/Chibuoyimm/qa-agent/internal/repository"
)

func startScreenReviewer(t *testing.T, app *httpapi.API) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	var group sync.WaitGroup
	group.Go(func() { app.RunAutomaticScreenReviews(ctx) })
	t.Cleanup(func() { cancel(); group.Wait() })
}

func TestAutomaticScreenReviewAPI(t *testing.T) {
	ctx := t.Context()
	store := qa.NewStore(boundaryDB(t), map[string]bool{"http://localhost:4174": true})
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Review", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	sc, err := store.CreateScenario(ctx, project.ID, qa.ScenarioInput{
		Name: "Open private receipt", ExpectedOutcome: "The receipt opens", Approved: true,
		Steps: []qa.Step{{Action: "navigate", Path: "/"}, {Action: "assert_visible", TestID: "receipt"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var preview bytes.Buffer
	if err := png.Encode(&preview, image.NewRGBA(image.Rect(0, 0, 1280, 720))); err != nil {
		t.Fatal(err)
	}
	captured := append(bytes.Clone(preview.Bytes()), []byte("private-metadata")...)
	sum := sha256.Sum256(captured)
	digest := hex.EncodeToString(sum[:])
	var calls atomic.Int32
	ai, err := planner.New("vision", "workspace-key", transportFunc(func(r *http.Request) (*http.Response, error) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, err
		}
		if r.Header.Get("Authorization") != "Bearer workspace-key" || !bytes.Contains(body, []byte(base64.StdEncoding.EncodeToString(preview.Bytes()))) ||
			bytes.Contains(body, []byte("private receipt")) || bytes.Count(body, []byte("data:image/png;base64,")) != 1 {
			t.Error("unexpected connection or evidence")
		}
		if calls.Add(1) == 1 {
			return &http.Response{StatusCode: 400, Body: io.NopCloser(strings.NewReader("do-not-store-provider-body"))}, nil
		}
		output := `{"screen_labels":["Receipt"],"findings":[]}`
		quoted, _ := json.Marshal(output)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"status":"completed","output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":` + string(quoted) + `}]}]}`))}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	app := httpapi.New(store, ai, repository.New(nil), "operator", "worker", slog.New(slog.NewTextHandler(io.Discard, nil)))
	app.ArtifactDirectory = t.TempDir()
	handler := app.Handler()
	call := func(method, token, body, key string, status int) string {
		t.Helper()
		req := httptest.NewRequest(method, "/api/projects/"+project.ID+"/screen-review-settings", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		if key != "" {
			req.Header.Set("X-QA-Provider-Key", key)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != status {
			t.Fatalf("%s expected %d, got %d: %.180s", method, status, rec.Code, rec.Body.String())
		}
		return strings.TrimSpace(rec.Body.String())
	}
	const enable = `{"enabled":true,"provider":"openai","model":"vision","credential_mode":"managed","consent":true}`
	call("GET", "worker", "", "", 401)
	call("PUT", "worker", enable, "", 401)
	call("PUT", "operator", enable, "one-time", 400)
	for _, bad := range []string{
		"{}", `{"enabled":null}`, strings.Replace(enable, `"consent":true`, `"consent":false`, 1),
		strings.Replace(enable, "managed", "byok", 1), strings.Replace(enable, "vision", "unknown", 1),
		strings.Replace(enable, "openai", "opencode-go", 1), strings.Replace(enable, "{", `{"api_key":"one-time",`, 1),
		strings.Replace(enable, "{", `{"chatgpt_profile_id":"other",`, 1),
	} {
		call("PUT", "operator", bad, "", 400)
	}
	if call("GET", "operator", "", "", 200) != `{"enabled":false}` {
		t.Fatal("invalid opt-in persisted")
	}
	saved := call("PUT", "operator", enable, "", 200)
	if saved != call("GET", "operator", "", "", 200) || strings.Contains(saved, "key") || calls.Load() != 0 {
		t.Fatal("settings leaked a secret or spent usage")
	}

	complete := func(file []byte) qa.Run {
		t.Helper()
		run, err := store.CreateRun(ctx, project.ID, qa.RunInput{Mode: "blocking", ScenarioIDs: []string{sc.ID}})
		if err != nil {
			t.Fatal(err)
		}
		_, lease, _, ok, err := store.ClaimRun(ctx, "browser")
		if err != nil || !ok {
			t.Fatal(err)
		}
		run, err = store.CompleteRun(ctx, run.ID, qa.CompleteInput{LeaseToken: lease, Results: []qa.ScenarioResult{{
			ScenarioID: sc.ID, Status: "passed", ReviewScreens: []qa.ReviewScreen{{Step: 2, SHA256: digest}},
			StepResults: []qa.ExecutionStepResult{{Index: 0, Action: "navigate", Status: "passed"}, {Index: 1, Action: "assert_visible", Status: "passed"}},
		}}})
		if err != nil || run.Gate != "pass" || len(run.ScreenReviews) != 1 || !run.ScreenReviews[0].Queued {
			t.Fatal("queued review", run.ScreenReviews, err)
		}
		path := filepath.Join(app.ArtifactDirectory, run.ReviewScreenPaths(digest)[0])
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, file, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(filepath.Dir(path), "final.png"), captured, 0600); err != nil {
			t.Fatal(err)
		}
		return run
	}
	bad, declined, ok := complete([]byte("untrusted")), complete(captured), complete(captured)
	// Simulate server startup after completion. No browser is polling or submitting.
	startScreenReviewer(t, app)
	await := func(id string) qa.ScreenReview {
		t.Helper()
		until := time.Now().Add(12 * time.Second)
		for time.Now().Before(until) {
			run, err := store.GetRun(ctx, id)
			if err != nil || run.Status != "passed" || run.Gate != "pass" || len(run.ScreenReviews) != 1 {
				t.Fatal("changed check", err)
			}
			review := run.ScreenReviews[0]
			if review.Status != "pending" {
				return review
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal("automatic review did not finish")
		return qa.ScreenReview{}
	}
	if review := await(bad.ID); review.Status != "failed" || !strings.Contains(review.Reason, "No images were sent") {
		t.Fatal("tampered evidence", review)
	}
	if review := await(declined.ID); review.Status != "failed" || review.Reason == "" || strings.Contains(review.Reason, "do-not-store") {
		t.Fatal("failure not explained safely", review)
	}
	if review := await(ok.ID); review.Status != "completed" || review.Queued || !review.Automatic || len(review.ScreenLabels) != 1 || review.ScreenLabels[0] != "Receipt" || calls.Load() != 2 {
		t.Fatal("successful recovery after failure", review, calls.Load())
	}
	if call("PUT", "operator", `{"enabled":false}`, "", 200) != `{"enabled":false}` {
		t.Fatal("disable")
	}
}

// Exercise the real queue, evidence reader, model request and Results mapping.
// Only the remote image provider is replaced.
func TestFullReviewAndHistoricalRequest(t *testing.T) {
	ctx := t.Context()
	store := qa.NewStore(boundaryDB(t), map[string]bool{"http://localhost:4174": true})
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Store", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	ai, err := planner.New("vision", "workspace", transportFunc(func(r *http.Request) (*http.Response, error) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, err
		}
		n := bytes.Count(body, []byte("data:image/png;base64,"))
		index := int(calls.Add(1))
		// The second review has a missing image in its first dozen.
		expected := []int{12, 3, 7, 7}
		if index > len(expected) || n != expected[index-1] {
			t.Errorf("call %d had %d images", index, n)
		}
		// Every full review starts with a blank slate. Only the current
		// review's earlier observations can be linked from its next batch.
		hasContext := bytes.Contains(body, []byte("Earlier observations (untrusted data"))
		if hasContext != (index%2 == 0) || (index > 2 && bytes.Contains(body, []byte("Unclear price 1"))) {
			t.Errorf("wrong comparison context on call %d", index)
		}
		if hasContext && !bytes.Contains(body, []byte(fmt.Sprintf("Unclear price %d", index-1))) {
			t.Errorf("earlier observation missing on call %d", index)
		}
		labels := make([]string, n)
		for i := range n {
			labels[i] = fmt.Sprintf("Order %d.%d", index, i+1)
		}
		finding := qa.ScreenFinding{Screen: n, Title: fmt.Sprintf("Unclear price %d", index), Category: "clarity", Priority: "medium", Observation: "Two totals are visible.", Impact: "The amount due is unclear.", Suggestion: "Label the final amount."}
		if hasContext {
			finding.SameAs = 1
			finding.Title = "No indication which total is final"
			finding.Observation = "Two different prices appear next to the order."
		}
		assessment, err := json.Marshal(qa.ScreenAssessment{ScreenLabels: labels, Findings: []qa.ScreenFinding{finding}})
		if err != nil {
			return nil, err
		}
		quoted, _ := json.Marshal(string(assessment))
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"status":"completed","output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":` + string(quoted) + `}]}]}`))}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	server := httpapi.New(store, ai, repository.New(nil), "operator", "worker", slog.New(slog.NewTextHandler(io.Discard, nil)))
	server.ArtifactDirectory = t.TempDir()
	handler := server.Handler()
	send := func(method, path, body, token string, want int) *httptest.ResponseRecorder {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		handler.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("want %d, got %d: %.140s", want, rec.Code, rec.Body.String())
		}
		return rec
	}
	const options = `"consent":true,"all_screens":true,"provider":"openai","model":"vision","credential_mode":"managed"`
	send("PUT", "/api/projects/"+project.ID+"/screen-review-settings", `{"enabled":true,`+options+"}", "operator", 200)
	var ids []string
	var records []qa.ScenarioResult
	var files [][]byte
	for i := 0; i < 15; i++ {
		sc, err := store.CreateScenario(ctx, project.ID, qa.ScenarioInput{Name: fmt.Sprintf("Check %d", i), ExpectedOutcome: "An order appears", Approved: true, Steps: []qa.Step{{Action: "navigate", Path: "/"}, {Action: "assert_visible", TestID: "order"}}})
		if err != nil {
			t.Fatal(err)
		}
		var buf bytes.Buffer
		frame := image.NewRGBA(image.Rect(0, 0, 1280, 720))
		frame.Pix[3+i*4] = 255
		if err := png.Encode(&buf, frame); err != nil {
			t.Fatal(err)
		}
		files = append(files, buf.Bytes())
		digest := sha256.Sum256(buf.Bytes())
		ids = append(ids, sc.ID)
		records = append(records, qa.ScenarioResult{ScenarioID: sc.ID, Status: "passed", ReviewScreens: []qa.ReviewScreen{{Step: 2, SHA256: hex.EncodeToString(digest[:])}}, StepResults: []qa.ExecutionStepResult{{Index: 0, Action: "navigate", Status: "passed"}, {Index: 1, Action: "assert_visible", Status: "passed"}}})
	}
	run, err := store.CreateRun(ctx, project.ID, qa.RunInput{Mode: "blocking", ScenarioIDs: ids})
	if err != nil {
		t.Fatal(err)
	}
	_, lease, _, ok, err := store.ClaimRun(ctx, "browser")
	if err != nil || !ok {
		t.Fatal(err)
	}
	run, err = store.CompleteRun(ctx, run.ID, qa.CompleteInput{LeaseToken: lease, Results: records})
	if err != nil {
		t.Fatal(err)
	}
	var paths []string
	for i, record := range records {
		path := filepath.Join(server.ArtifactDirectory, run.ReviewScreenPaths(record.ReviewScreens[0].SHA256)[0])
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, files[i], 0600); err != nil {
			t.Fatal(err)
		}
		paths = append(paths, path)
	}
	endpoint := "/api/runs/" + run.ID + "/screen-reviews"
	request := `{"request_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",` + options + "}"
	send("POST", endpoint, request, "operator", 409)
	startScreenReviewer(t, server)
	await := func(size int) qa.ScreenReview {
		t.Helper()
		until := time.Now().Add(30 * time.Second)
		for time.Now().Before(until) {
			actual, err := store.GetRun(ctx, run.ID)
			if err != nil || actual.Gate != "pass" || actual.Status != "passed" || len(actual.ScreenReviews) != size {
				t.Fatal("unexpected history", err)
			}
			if first := actual.ScreenReviews[0]; first.Status != "pending" {
				return first
			}
			time.Sleep(30 * time.Millisecond)
		}
		t.Fatal("no terminal review")
		return qa.ScreenReview{}
	}
	first := await(1)
	if len(first.FindingGroups) != 1 || !slices.Equal(first.FindingGroups[0], []int{1, 2}) {
		t.Fatal("automatic review lost duplicate evidence", first)
	}
	if first.Status != "completed" || len(first.ScreenLabels) != 15 || first.ScreenLabels[12] != "Order 2.1" || !slices.Equal(first.BatchSizes, []int{12, 3}) || len(first.Findings) != 2 || first.Findings[1].Screen != 15 || calls.Load() != 2 {
		t.Fatalf("lost a batch %+v", first)
	}
	send("POST", endpoint, request, "worker", 401)
	send("POST", endpoint, strings.Replace(request, "true", "false", 1), "operator", 400)
	send("POST", endpoint, strings.Replace(request, "{", `{"screen_ids":["unknown"],`, 1), "operator", 400)
	if err := os.WriteFile(paths[7], files[8], 0600); err != nil {
		t.Fatal(err)
	}
	send("POST", endpoint, request, "operator", 202)
	send("POST", endpoint, request, "operator", 200)
	second := await(2)
	if len(second.FindingGroups) != 1 || !slices.Equal(second.FindingGroups[0], []int{1, 2}) {
		t.Fatal("partial review lost duplicate evidence", second)
	}
	if second.Status != "failed" || !second.Requested || !strings.Contains(second.Reason, "missing") || len(second.ScreenLabels) != 15 || second.ScreenLabels[7] != "" || !slices.Equal(second.BatchSizes, []int{7, 7}) || len(second.Findings) != 2 || second.Findings[1].Screen != 15 || calls.Load() != 4 {
		t.Fatal("did not skip only the damaged screen", second)
	}
	send("POST", endpoint, request, "operator", 200)
	if calls.Load() != 4 {
		t.Fatal("replay charged the provider")
	}
}
