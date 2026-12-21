package qa_test

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
	"github.com/Chibuoyimm/qa-agent/migrations"
)

func TestAutomaticReviewConsentAndQueue(t *testing.T) {
	store, db := testStore(t)
	ctx := t.Context()
	makeProject := func(name string) qa.Project {
		t.Helper()
		p, err := store.CreateProject(ctx, qa.ProjectInput{Name: name, BaseURL: "http://localhost:4174"})
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	project, other := makeProject("One"), makeProject("Two")
	sc := approvedScenario(t, store, project.ID)
	otherSC := approvedScenario(t, store, other.ID)
	if settings, err := store.ScreenReviewSettings(ctx, project.ID); err != nil || settings.Enabled {
		t.Fatal("default must be off", settings, err)
	}
	if _, err := store.ScreenReviewSettings(ctx, "missing"); !errors.Is(err, qa.ErrNotFound) {
		t.Fatal("missing project", err)
	}
	on := qa.ScreenReviewSettings{Enabled: true, Provider: "openai", CredentialMode: "chatgpt", ChatGPTProfileID: "account-1", Model: "vision"}
	off := qa.ScreenReviewSettings{}
	set := func(s qa.ScreenReviewSettings) {
		t.Helper()
		if err := store.SetScreenReviewSettings(ctx, project.ID, s); err != nil {
			t.Fatal(err)
		}
		if actual, err := store.ScreenReviewSettings(ctx, project.ID); err != nil || actual != s {
			t.Fatal("settings", actual, err)
		}
	}
	create := func(s qa.Scenario) qa.Run {
		t.Helper()
		run, err := store.CreateRun(ctx, s.ProjectID, qa.RunInput{Mode: "blocking", ScenarioIDs: []string{s.ID}})
		if err != nil {
			t.Fatal(err)
		}
		return run
	}
	digest := strings.Repeat("a", 64)
	finish := func(run qa.Run, capture bool) qa.Run {
		t.Helper()
		claimed, lease, _, found, err := store.ClaimRun(ctx, "browser")
		if err != nil || !found || claimed.ID != run.ID {
			t.Fatal("claim", err)
		}
		result := qa.ScenarioResult{ScenarioID: run.Scenarios[0].ID, Status: "failed", StepResults: []qa.ExecutionStepResult{
			{Index: 0, Action: "navigate", Status: "passed"}, {Index: 1, Action: "assert_text", Status: "failed"},
		}}
		if capture {
			result.ReviewScreens = []qa.ReviewScreen{{Step: 2, SHA256: digest}}
		}
		in := qa.CompleteInput{LeaseToken: lease, Results: []qa.ScenarioResult{result}}
		done, err := store.CompleteRun(ctx, run.ID, in)
		if err != nil || done.Gate != "fail" || done.Status != "failed" {
			t.Fatal("completion", err)
		}
		if _, err := store.CompleteRun(ctx, run.ID, in); !errors.Is(err, qa.ErrConflict) {
			t.Fatal("repeated completion", err)
		}
		return done
	}
	check := func(run qa.Run, status string) qa.ScreenReview {
		t.Helper()
		got, err := store.GetRun(ctx, run.ID)
		if err != nil || got.Gate != "fail" || len(got.ScreenReviews) != 1 || !got.ScreenReviews[0].Automatic || got.ScreenReviews[0].Status != status {
			t.Fatalf("expected %s, got %+v, %v", status, got.ScreenReviews, err)
		}
		return got.ScreenReviews[0]
	}
	earlier := create(sc)
	set(on)
	if len(finish(earlier, true).ScreenReviews) != 0 || len(finish(create(otherSC), true).ScreenReviews) != 0 {
		t.Fatal("opt-in reached an older run or a different project")
	}
	turn, err := store.CreateChatRun(ctx, project.ID, qa.ChatRunInput{
		Action: "rerun_failed", RequestID: strings.Repeat("b", 32), SourceRunID: earlier.ID,
		Mode: "blocking", Prompt: "Run the failed checks again",
	}, "retry-after-opt-in")
	if err != nil {
		t.Fatal("chat retry", err)
	}
	retry, err := store.GetRun(ctx, turn.RunID)
	if err != nil || retry.SourceRunID != earlier.ID {
		t.Fatal("chat retry missing source", err)
	}
	check(finish(retry, true), "pending")
	beforeOff := create(sc)
	set(off)
	check(retry, "skipped")
	set(on)
	if len(finish(beforeOff, true).ScreenReviews) != 0 {
		t.Fatal("re-enable shared an older run")
	}
	if review := check(finish(create(sc), false), "skipped"); review.Reason == "" || len(review.ScreenIDs) != 0 {
		t.Fatal("missing captures", review)
	}
	cancelled := create(sc)
	if _, err := store.CancelRun(ctx, cancelled.ID); err != nil {
		t.Fatal(err)
	}
	if _, found, err := store.ClaimScreenReview(ctx); err != nil || found {
		t.Fatal("unexpected review", err)
	}

	queued := finish(create(sc), true)
	set(on) // a repeated settings PUT must leave the job intact
	if err := migrations.Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "UPDATE screen_reviews SET created_at=clock_timestamp()-interval '6 minutes' WHERE run_id=$1", queued.ID); err != nil {
		t.Fatal(err)
	}
	if !check(queued, "pending").Queued {
		t.Fatal("waiting in queue consumed the model timeout")
	}
	manual := qa.ScreenReview{ID: strings.Repeat("a", 32), RunID: queued.ID, Provider: "openai", Model: "vision", ScreenIDs: []string{digest}}
	if _, _, err := store.BeginScreenReview(ctx, manual, "manual"); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("manual review overlapped automatic review", err)
	}
	jobs := make(chan qa.AutomaticScreenReview, 2)
	for range 2 {
		go func() {
			job, _, err := store.ClaimScreenReview(ctx)
			if err != nil {
				t.Error(err)
			}
			jobs <- job
		}()
	}
	job, second := <-jobs, <-jobs
	if job.ID == "" {
		job, second = second, job
	}
	if job.RunID != queued.ID || job.Settings != on || second.ID != "" || check(queued, "pending").Queued {
		t.Fatal("expected a single claim", job, second)
	}
	// Revocation has to reach both waiting and claimed-but-unsent work.
	waiting := finish(create(sc), true)
	set(off)
	if err := store.SubmitScreenReview(ctx, job.RunID, job.ID, len(job.ScreenIDs)); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("revoked review submitted", err)
	}
	for _, run := range []qa.Run{queued, waiting} {
		if check(run, "skipped").Reason == "" {
			t.Fatal("revocation not explained")
		}
	}
	if _, found, err := store.ClaimScreenReview(ctx); err != nil || found {
		t.Fatal("revoked queue", err)
	}

	set(on)
	recheck, err := store.RecheckRun(ctx, earlier.ID, qa.RecheckInput{RequestID: strings.Repeat("c", 32), Mode: "blocking"})
	if err != nil {
		t.Fatal(err)
	}
	recheck = finish(recheck, true)
	job, found, err := store.ClaimScreenReview(ctx)
	if err != nil || !found || job.RunID != recheck.ID {
		t.Fatal("new recheck missing", err)
	}
	if err := store.SubmitScreenReview(ctx, job.RunID, job.ID, len(job.ScreenIDs)); err != nil {
		t.Fatal(err)
	}
	if err := store.SubmitScreenReview(ctx, job.RunID, job.ID, len(job.ScreenIDs)); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("allowed second upload", err)
	}
	set(off)
	assessment := qa.ScreenAssessment{ScreenLabels: []string{"Revenue"}, Findings: []qa.ScreenFinding{}}
	if _, err := store.FinishScreenReview(ctx, job.RunID, job.ID, &assessment, ""); err != nil {
		t.Fatal(err)
	}
	check(recheck, "completed")
	if len(finish(create(sc), true).ScreenReviews) != 0 {
		t.Fatal("a later run opted itself in")
	}
	set(on)
	changed := finish(create(sc), true)
	replacement := on
	replacement.ChatGPTProfileID = "account-2"
	set(replacement)
	check(changed, "skipped")
	stale := finish(create(sc), true)
	job, found, err = store.ClaimScreenReview(ctx)
	if err != nil || !found || job.Settings != replacement {
		t.Fatal("wrong connection", err)
	}
	if _, err := db.Exec(ctx, "UPDATE screen_reviews SET claimed_at=clock_timestamp()-interval '5 minutes' WHERE run_id=$1", stale.ID); err != nil {
		t.Fatal(err)
	}
	if check(stale, "failed").Reason == "" {
		t.Fatal("missing timeout reason")
	}
	if _, found, err := store.ClaimScreenReview(ctx); err != nil || found {
		t.Fatal("stale work replayed", err)
	}
	if err := store.SubmitScreenReview(ctx, job.RunID, job.ID, len(job.ScreenIDs)); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("late upload", err)
	}
}

func TestAutomaticReviewPrioritizesDistinctOutcomes(t *testing.T) {
	store, _ := testStore(t)
	ctx := t.Context()
	p, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Selection", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SetScreenReviewSettings(ctx, p.ID, qa.ScreenReviewSettings{Enabled: true, Provider: "google", CredentialMode: "managed", Model: "vision"}); err != nil {
		t.Fatal(err)
	}
	var ids, want []string
	var results []qa.ScenarioResult
	for i := 0; i < qa.MaxReviewImages+2; i++ {
		s := approvedScenario(t, store, p.ID)
		ids = append(ids, s.ID)
		final := fmt.Sprintf("%064x", i+1)
		status := "passed"
		if i == 1 {
			final = want[0] // two independent checks end on identical pixels
		} else if i == qa.MaxReviewImages+1 {
			status = "failed"
			want = append([]string{final}, want[:qa.MaxReviewImages-1]...)
		} else {
			want = append(want, final)
		}
		results = append(results, qa.ScenarioResult{ScenarioID: s.ID, Status: status,
			ReviewScreens: []qa.ReviewScreen{{Step: 1, SHA256: strings.Repeat("e", 64)}, {Step: 2, SHA256: final}},
			StepResults:   []qa.ExecutionStepResult{{Index: 0, Action: "navigate", Status: "passed"}, {Index: 1, Action: "assert_text", Status: status}}})
	}
	slices.Reverse(results)
	run, err := store.CreateRun(ctx, p.ID, qa.RunInput{Mode: "advisory", ScenarioIDs: ids})
	if err != nil {
		t.Fatal(err)
	}
	_, lease, _, found, err := store.ClaimRun(ctx, "browser")
	if err != nil || !found {
		t.Fatal(err)
	}
	run, err = store.CompleteRun(ctx, run.ID, qa.CompleteInput{LeaseToken: lease, Results: results})
	if err != nil || run.Gate != "warn" || len(run.ScreenReviews) != 1 || !slices.Equal(run.ScreenReviews[0].ScreenIDs, want) {
		t.Fatal("selection or advisory status", run.ScreenReviews, err)
	}
	job, found, err := store.ClaimScreenReview(ctx)
	if err != nil || !found {
		t.Fatal("claim", err)
	}
	for _, count := range []int{0, qa.MaxReviewImages + 1} {
		if err := store.SubmitScreenReview(ctx, job.RunID, job.ID, count); !errors.Is(err, qa.ErrConflict) {
			t.Fatal("accepted invalid image count", count, err)
		}
	}
	if err := store.SubmitScreenReview(ctx, job.RunID, job.ID, 2); err != nil {
		t.Fatal(err)
	}
	sent := qa.ScreenAssessment{ScreenLabels: []string{"Failure", "Success"}, Findings: []qa.ScreenFinding{}}
	saved, err := store.FinishScreenReview(ctx, job.RunID, job.ID, &sent, "")
	if err != nil || !slices.Equal(saved.ScreenIDs, want[:2]) {
		t.Fatal("review must point only to images within the byte budget", err)
	}
}
