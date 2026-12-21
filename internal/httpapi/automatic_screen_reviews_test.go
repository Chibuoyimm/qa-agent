package httpapi_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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
