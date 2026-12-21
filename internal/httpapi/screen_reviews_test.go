package httpapi_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/httpapi"
	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
	"github.com/Chibuoyimm/qa-agent/internal/repository"
)

func TestScreenReviewUsesOnlyRecordedMaskedEvidence(t *testing.T) {
	ctx := context.Background()
	store := qa.NewStore(boundaryDB(t), map[string]bool{"http://localhost:4174": true})
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Review", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	sc, err := store.CreateScenario(ctx, project.ID, qa.ScenarioInput{
		Name: "Open the report", ExpectedOutcome: "The report opens", Approved: true,
		Steps: []qa.Step{{Action: "navigate", Path: "/"}, {Action: "assert_visible", TestID: "report"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	run, err := store.CreateRun(ctx, project.ID, qa.RunInput{Mode: "blocking", ScenarioIDs: []string{sc.ID}})
	if err != nil {
		t.Fatal(err)
	}
	_, lease, _, found, err := store.ClaimRun(ctx, "fixture")
	if err != nil || !found {
		t.Fatal(err)
	}
	var masked bytes.Buffer
	pixels := image.NewRGBA(image.Rect(0, 0, 1280, 720))
	pixels.Set(4, 10, color.RGBA{R: 60, G: 120, B: 180, A: 255})
	if err := png.Encode(&masked, pixels); err != nil {
		t.Fatal(err)
	}
	captured := append(bytes.Clone(masked.Bytes()), []byte("do-not-send-metadata")...)
	digestBytes := sha256.Sum256(captured)
	digest := hex.EncodeToString(digestBytes[:])
	other := strings.Repeat("9", 64)
	run, err = store.CompleteRun(ctx, run.ID, qa.CompleteInput{LeaseToken: lease, Results: []qa.ScenarioResult{{
		ScenarioID: sc.ID, Status: "failed",
		StepResults:   []qa.ExecutionStepResult{{Index: 0, Action: "navigate", Status: "passed"}, {Index: 1, Action: "assert_visible", Status: "failed"}},
		ReviewScreens: []qa.ReviewScreen{{Step: 1, SHA256: other}, {Step: 2, SHA256: digest}},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	var preview []byte
	ai, err := planner.New("vision", "managed", transportFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		data, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, err
		}
		if len(preview) == 0 || !bytes.Contains(data, []byte(base64.StdEncoding.EncodeToString(preview))) ||
			bytes.Contains(data, []byte("original-local")) || bytes.Count(data, []byte("data:image/png;base64,")) != 1 {
			t.Error("preview and provider evidence differ")
		}
		output := `{"screen_labels":["Report"],"findings":[]}`
		if calls > 1 {
			output = `{"screen_labels":[],"findings":[]}`
		}
		quoted, _ := json.Marshal(output)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"status":"completed","output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":` + string(quoted) + `}]}]}`))}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	app := httpapi.New(store, ai, repository.New(nil), "operator", "worker", slog.New(slog.NewTextHandler(io.Discard, nil)))
	app.ArtifactDirectory = t.TempDir()
	path := filepath.Join(app.ArtifactDirectory, run.ReviewScreenPaths(digest)[0])
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	write := func(dest string, data []byte) {
		t.Helper()
		if err := os.WriteFile(dest, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(filepath.Dir(path), "final.png"), []byte("original-local"))
	handler := app.Handler()
	call := func(token, method, suffix, body string, code int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, "/api/runs/"+run.ID+"/"+suffix, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, r)
		if rec.Code != code {
			t.Fatalf("%s expected %d, got %d, %.160s", suffix, code, rec.Code, rec.Body.String())
		}
		return rec
	}
	const post = "screen-reviews"
	get := "screens/" + digest
	id := strings.Repeat("a", 32)
	body := `{"provider":"openai","model":"vision","credential_mode":"managed","consent":true,"request_id":"` + id + `","screen_ids":["` + digest + `"]}`
	call("worker", "GET", get, "", 401)
	call("worker", "POST", post, body, 401)
	call("operator", "GET", "screens/final.png", "", 404)
	call("operator", "GET", get, "", 404)
	call("operator", "POST", post, strings.Replace(body, "true", "false", 1), 400)
	call("operator", "POST", post, strings.Replace(body, digest, strings.Repeat("a", 64), 1), 400)
	call("operator", "POST", post, strings.Replace(body, `"model"`, `"images":["final.png"],"model"`, 1), 400)
	write(path, []byte("original-local"))
	call("operator", "GET", get, "", 404)
	call("operator", "POST", post, strings.Replace(body, id, strings.Repeat("b", 32), 1), 404)
	write(path, captured)
	response := call("operator", "GET", get, "", 200)
	preview = response.Body.Bytes()
	if response.Header().Get("Cache-Control") != "private, no-store" || response.Header().Get("Content-Type") != "image/png" ||
		bytes.Contains(preview, []byte("metadata")) || !bytes.Equal(preview, masked.Bytes()) {
		t.Fatal("invalid or unprotected preview")
	}
	if calls != 0 {
		t.Fatal("previewing evidence or invalid input spent model usage")
	}
	call("operator", "POST", post, body, 201)
	call("operator", "POST", post, body, 200)
	if calls != 1 {
		t.Fatal("replay spent model usage")
	}
	call("operator", "POST", post, strings.Replace(body, id, strings.Repeat("c", 32), 1), 502)
	after, err := store.GetRun(ctx, run.ID)
	if err != nil || after.Gate != "fail" || after.Status != "failed" || len(after.ScreenReviews) != 3 {
		t.Fatal("failed check should still block release", err, after.Gate)
	}
	reviews := after.ScreenReviews
	if reviews[0].Status != "failed" || reviews[1].Status != "completed" || reviews[1].Findings == nil || reviews[2].Status != "failed" {
		t.Fatal("invalid evidence or missing model coverage misreported as a clean review")
	}
}
