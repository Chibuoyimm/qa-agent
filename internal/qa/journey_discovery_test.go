package qa_test

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
	"github.com/Chibuoyimm/qa-agent/internal/repository"
	"github.com/Chibuoyimm/qa-agent/migrations"
)

func TestJourneyDiscoveryQueue(t *testing.T) {
	ctx := t.Context()
	store, db := testStore(t)
	if err := migrations.Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	project, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Shop", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	root := project.ID
	state := func(want string) qa.JourneyDiscovery {
		t.Helper()
		scan, err := store.JourneyDiscovery(ctx, root, false)
		if err != nil || scan.Status != want {
			t.Fatalf("wanted %q, got %q (%v)", want, scan.Status, err)
		}
		return scan
	}
	due := func() {
		t.Helper()
		if _, err := db.Exec(ctx, "UPDATE project_journey_discovery SET available_at=now()-interval '1 second' WHERE project_id=$1", root); err != nil {
			t.Fatal(err)
		}
	}
	claim := func() qa.JourneyScan {
		t.Helper()
		due()
		job, ok, err := store.ClaimJourneyScan(ctx)
		if !ok || err != nil || job.ProjectID != root {
			t.Fatalf("claim failed: %v %v", ok, err)
		}
		return job
	}
	idle := func() {
		t.Helper()
		if _, ok, err := store.ClaimJourneyScan(ctx); ok || err != nil {
			t.Fatalf("unexpected claim %v %v", ok, err)
		}
	}
	const cred = "not a provider input"
	sha := strings.Repeat("a", 40)
	source, err := store.ConnectSource(ctx, root, qa.ProjectSource{Provider: "github", Repository: "shop/ui", Ref: "main", Role: "frontend", CheckedCommit: sha, Credential: []byte(cred)})
	if err != nil {
		t.Fatal(err)
	}
	state("off")
	idle()
	invalid := qa.JourneyDiscoverySettings{CredentialMode: "byok", Provider: "openai", Model: "fixture"}
	if err := store.SetJourneyDiscovery(ctx, root, &invalid); !errors.Is(err, qa.ErrInvalid) {
		t.Fatalf("one-time key: %v", err)
	}
	settings := qa.JourneyDiscoverySettings{CredentialMode: "managed", Provider: "openai", Model: "fixture"}
	if err := store.SetJourneyDiscovery(ctx, root, &settings); err != nil {
		t.Fatal(err)
	}
	first := claim()
	if err := store.SetJourneyDiscovery(ctx, root, &settings); err != nil {
		t.Fatal(err)
	}
	if err := store.UpdateSourceRevision(ctx, root, source, "main", sha); err != nil {
		t.Fatal(err)
	}
	if state("scanning").Version != first.Version {
		t.Fatal("a duplicate revision interrupted the running scan")
	}
	idle()
	if err := store.AuthorizeJourneyScan(ctx, first); err != nil {
		t.Fatal(err)
	}
	// Losing the lease between two batches revokes the stale owner's authority.
	first.Work = []qa.SurveyWork{{SourceSurvey: qa.SourceSurvey{
		SourceID: source.ID, Repository: source.Repository, Role: source.Role, CommitSHA: sha,
		Status: "scanning", BatchesRead: 1, Batches: 3, Paths: []string{"cart.ts"},
	}}}
	if err := store.SaveJourneyScanProgress(ctx, first, "Reading"); err != nil {
		t.Fatal(err)
	}
	progress := state("scanning").Sources
	if len(progress) != 1 || progress[0].BatchesRead != 1 || progress[0].Batches != 3 ||
		progress[0].Files != 1 || progress[0].Repository != source.Repository {
		t.Fatal("missing repository progress", progress)
	}
	resumed := claim()
	if resumed.Version != first.Version || resumed.Lease == first.Lease || len(resumed.Work) != 1 || resumed.Work[0].BatchesRead != 1 {
		t.Fatal("recovery dropped the last complete batch")
	}
	if !errors.Is(store.AuthorizeJourneyScan(ctx, first), qa.ErrConflict) {
		t.Fatal("expired lease accepted")
	}
	if err := store.ReleaseJourneyScan(ctx, first); err != nil {
		t.Fatal(err)
	}
	state("scanning")
	if err := store.ReleaseJourneyScan(ctx, resumed); err != nil {
		t.Fatal(err)
	}
	state("queued")
	resumed = claim()
	if len(resumed.Work) != 1 || resumed.Work[0].BatchesRead != 1 {
		t.Fatal("a server restart dropped the partial scan")
	}
	if err := store.UpdateSourceRevision(ctx, root, source, "stable", sha); err != nil {
		t.Fatal(err)
	}
	source.Ref = "stable"
	if !errors.Is(store.AuthorizeJourneyScan(ctx, resumed), qa.ErrConflict) || !errors.Is(store.FinishJourneyScan(ctx, resumed, nil, "failure"), qa.ErrConflict) {
		t.Fatal("a revision change did not invalidate stale work")
	}
	if state("queued").Version == first.Version {
		t.Fatal("a ref change was not detected")
	}
	// Coalesce successive changes before spending another model call.
	idle()
	source.Role = "backend"
	if _, err := store.ConnectSource(ctx, root, source); err != nil {
		t.Fatal(err)
	}
	current := claim()
	if len(current.Work) != 0 {
		t.Fatal("checkpoint followed a revision change")
	}
	if err := store.FinishJourneyScan(ctx, current, nil, "Connection failed"); err != nil {
		t.Fatal(err)
	}
	failed := state("failed")
	if failed.Progress != "Connection failed" || failed.Proposal != nil {
		t.Fatal("failed draft exposed")
	}
	if err := store.RescanJourneys(ctx, root, failed.Version); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(store.RescanJourneys(ctx, root, failed.Version), qa.ErrConflict) {
		t.Fatal("a replay queued an extra scan")
	}
	current = claim()
	if err := store.ForgetRepositoryCredential(ctx, root, source.ID); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(store.AuthorizeJourneyScan(ctx, current), qa.ErrConflict) {
		t.Fatal("credential removal must stop the scan")
	}
	current = claim()
	settings.Model = "other"
	if err := store.SetJourneyDiscovery(ctx, root, &settings); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(store.AuthorizeJourneyScan(ctx, current), qa.ErrConflict) {
		t.Fatal("old provider still authorized")
	}
	current = claim()
	if err := store.SetJourneyDiscovery(ctx, root, nil); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(store.AuthorizeJourneyScan(ctx, current), qa.ErrConflict) {
		t.Fatal("revoked project may still send code")
	}
	state("off")
	if err := store.SetJourneyDiscovery(ctx, root, &settings); err != nil {
		t.Fatal(err)
	}
	claim()
	claim()
	due()
	idle()
	if state("failed").Progress == "" {
		t.Fatal("an interrupted retry needs a visible remedy")
	}
}

func TestJourneyDiscoveryOnImports(t *testing.T) {
	ctx := t.Context()
	store, db := testStore(t)
	p, err := store.CreateProject(ctx, qa.ProjectInput{Name: "Shop", BaseURL: "http://localhost:4174"})
	if err != nil {
		t.Fatal(err)
	}
	cfg := qa.JourneyDiscoverySettings{Provider: "openai", Model: "fixture", CredentialMode: "managed"}
	if err := store.SetJourneyDiscovery(ctx, p.ID, &cfg); err != nil {
		t.Fatal(err)
	}
	settle := func() string {
		t.Helper()
		var id string
		if err := db.QueryRow(ctx, "UPDATE project_journey_discovery SET status='waiting' WHERE project_id=$1 RETURNING version", p.ID).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	importFiles := func(ref, sha string, wantChange bool) {
		t.Helper()
		previous := settle()
		_, err := store.CreateRepositorySnapshot(ctx, p.ID, repository.Snapshot{Provider: "github", Repository: "shop/ui", Role: "frontend", Ref: ref,
			CommitSHA: strings.Repeat(sha, 40), ContentSHA256: strings.Repeat(sha, 64), Files: []repository.File{{Path: "cart.ts", Content: "cart"}}, TotalBytes: 4})
		if err != nil {
			t.Fatal(err)
		}
		current, err := store.JourneyDiscovery(ctx, p.ID, false)
		if err != nil || (current.Status == "queued") != wantChange || (current.Version != previous) != wantChange {
			t.Fatalf("%s %s expected change=%v state=%s %v", ref, sha, wantChange, current.Status, err)
		}
	}
	importFiles("main", "a", true)
	importFiles("main", "a", false)
	importFiles("main", "b", true)
	src, err := store.ConnectSource(ctx, p.ID, qa.ProjectSource{Provider: "github", Repository: "shop/ui", Ref: "release", Role: "frontend", CheckedCommit: strings.Repeat("a", 40)})
	if err != nil {
		t.Fatal(err)
	}
	importFiles("main", "c", false)
	importFiles("release", "c", true)
	if err := store.DisconnectSource(ctx, p.ID, src.ID); err != nil {
		t.Fatal(err)
	}
	importFiles("release", "d", false)
}

func TestReviewDiscoveredJourney(t *testing.T) {
	ctx := t.Context()
	store, db := testStore(t)
	makeProject := func(name string) string {
		t.Helper()
		p, err := store.CreateProject(ctx, qa.ProjectInput{Name: name, BaseURL: "http://localhost:4174"})
		if err != nil {
			t.Fatal(err)
		}
		return p.ID
	}
	project, other := makeProject("Shop"), makeProject("Unrelated")
	cfg := qa.JourneyDiscoverySettings{Provider: "openai", Model: "fixture", CredentialMode: "managed"}
	if err := store.SetJourneyDiscovery(ctx, project, &cfg); err != nil {
		t.Fatal(err)
	}
	empty, found, err := store.ClaimJourneyScan(ctx)
	if err != nil || !found || empty.ProjectID != project {
		t.Fatal("missing initial scan", err)
	}
	if err := store.FinishJourneyScan(ctx, empty, nil, ""); err != nil {
		t.Fatal(err)
	}
	if waiting, err := store.JourneyDiscovery(ctx, project, true); err != nil || waiting.Status != "waiting" {
		t.Fatal("project should wait for a connection", err)
	}
	src, err := store.ConnectSource(ctx, project, qa.ProjectSource{Repository: "shop/main", Ref: "main", Role: "frontend", Provider: "github", CheckedCommit: strings.Repeat("b", 40)})
	if err != nil {
		t.Fatal(err)
	}
	claim := func() qa.JourneyScan {
		t.Helper()
		if _, err := db.Exec(ctx, "UPDATE project_journey_discovery SET available_at=now() WHERE project_id=$1", project); err != nil {
			t.Fatal(err)
		}
		job, ok, err := store.ClaimJourneyScan(ctx)
		if !ok || err != nil {
			t.Fatal("expected a job", err)
		}
		return job
	}
	job := claim()
	first := qa.ScenarioInput{Name: "Search", ExpectedOutcome: "Results appear", Steps: []qa.Step{{Action: "navigate", Path: "/"}, {Action: "assert_visible", TestID: "search"}}}
	second := qa.ScenarioInput{Name: "View a cart", ExpectedOutcome: "The cart is empty", Steps: []qa.Step{{Action: "navigate", Path: "/cart"}, {Action: "assert_visible", TestID: "empty"}}}
	gap := qa.SetupJourney{Name: "Pay", ExpectedOutcome: "A receipt appears", SourceRefs: []string{"R1.J3"}, MissingSetup: []string{"A test payment account"}}
	source := qa.SourceSurvey{SourceID: src.ID, Ref: "main", Role: "frontend", Provider: "github", Repository: src.Repository, Status: "live", CommitSHA: src.CheckedCommit,
		Journeys: []qa.InferredJourney{{Name: "Find", Paths: []string{"search.ts"}}, {Name: "Shopping bag", Paths: []string{"cart.ts"}}, {Name: "Payment", Paths: []string{"pay.ts"}}}}
	proposal := qa.Proposal{Evidence: &qa.PlanEvidence{ProposedData: []string{"Unrelated account"}}, Questions: []string{"Who can pay?"}, Scenarios: []qa.ScenarioInput{first, second}, WholeApp: &qa.WholeAppPlan{ReusedChecks: 1, Adapted: []qa.AdaptedCheck{{Index: 1, FromCheck: first.Name}},
		NeedsSetup: []qa.SetupJourney{gap}, Coverage: [][]string{{"R1.J1"}, {"R1.J2"}}, Sources: []qa.SourceSurvey{source}}}
	if err := store.FinishJourneyScan(ctx, job, &proposal, ""); err != nil {
		t.Fatal(err)
	}
	roots, err := store.ProjectSources(ctx, project)
	if err != nil || len(roots) != 1 || roots[0].SurveyCommit != src.CheckedCommit {
		t.Fatal("last scan missing", err)
	}
	summary, err := store.JourneyDiscovery(ctx, project, true)
	if err != nil || summary.Proposal != nil || summary.Status != "ready" || summary.ReadyCount != 2 || summary.SetupCount != 1 {
		t.Fatal("invalid summary", err)
	}
	if _, err := store.OpenJourneyDiscovery(ctx, other, job.Version, "ready:1", true); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("cross-project result", err)
	}
	if _, err := store.OpenJourneyDiscovery(ctx, project, job.Version, "ready:2", true); !errors.Is(err, qa.ErrInvalid) {
		t.Fatal("out-of-range suggestion", err)
	}
	if tasks, err := store.ListTasks(ctx, project, false); err != nil || len(tasks) > 0 {
		t.Fatal("discovery changed the user's request history", err)
	}
	if coverage, err := store.Coverage(ctx, project); err != nil || len(coverage.Journeys)+len(coverage.Scenarios) != 0 {
		t.Fatal("unapproved suggestions counted as tracked", err)
	}
	single, err := store.OpenJourneyDiscovery(ctx, project, job.Version, "ready:1", false)
	if err != nil || single.JourneyID != "" {
		t.Fatal("review saved a journey", err)
	}
	page, err := store.ListTaskChat(ctx, project, single.TaskID, 0)
	if err != nil || len(page.Turns) != 1 {
		t.Fatal("missing review", err)
	}
	selected := page.Turns[0].Proposal
	if selected.Evidence == nil || len(selected.Evidence.ProposedData) > 0 {
		t.Fatal("the scoped plan inherited an unrelated account profile")
	}
	if len(selected.Questions) != 0 || len(selected.WholeApp.SharedQuestions) != 1 || selected.WholeApp.SharedQuestions[0] != proposal.Questions[0] {
		t.Fatal("the single review should keep shared questions in context only")
	}
	if len(selected.Scenarios) != 1 || !selected.Scenarios[0].SameSteps(second) || selected.Scenarios[0].Approved || len(selected.WholeApp.NeedsSetup) != 0 ||
		selected.WholeApp.ReusedChecks != 0 || selected.WholeApp.Adapted[0].Index != 0 || selected.WholeApp.Sources[0].Paths[0] != "cart.ts" ||
		selected.WholeApp.Coverage[0][0] != "R1.J1" || selected.WholeApp.Sources[0].Journeys[0].Name != "Shopping bag" {
		t.Fatal("the review includes another journey or its evidence")
	}
	saved, err := store.OpenJourneyDiscovery(ctx, project, job.Version, "ready:1", true)
	if err != nil || saved.JourneyID == "" || saved.TurnID != single.TurnID {
		t.Fatal("save did not use the inspected check", err)
	}
	repeat, err := store.OpenJourneyDiscovery(ctx, project, job.Version, "ready:1", true)
	if err != nil || saved != repeat {
		t.Fatal("replayed save changed the result", err)
	}
	blocked, err := store.OpenJourneyDiscovery(ctx, project, job.Version, "setup:0", true)
	if err != nil {
		t.Fatal(err)
	}
	missing, err := store.SavedJourneyPlan(ctx, project, blocked.JourneyID)
	if err != nil || len(missing.Steps) != 0 || missing.MissingSetup[0] != gap.MissingSetup[0] {
		t.Fatal("setup was lost", err)
	}
	full, err := store.OpenJourneyDiscovery(ctx, project, job.Version, "", false)
	if err != nil || full.TaskID == single.TaskID {
		t.Fatal("wrong task", err)
	}
	fullPage, err := store.ListTaskChat(ctx, project, full.TaskID, 0)
	if err != nil || len(fullPage.Turns[0].Proposal.Scenarios) != 2 || len(fullPage.Turns[0].Proposal.WholeApp.NeedsSetup) != 1 || len(fullPage.Turns[0].Proposal.Questions) != 1 {
		t.Fatal("whole plan damaged", err)
	}
	fromFull, err := store.SavePlanJourney(ctx, project, full.TaskID, qa.SaveJourneyInput{
		RequestID: strings.Repeat("b", 32), Prompt: "Save cart", TurnID: full.TurnID, Item: "ready:1",
	})
	if err != nil || fromFull.Turn == nil || fromFull.Turn.SavedJourneyID != saved.JourneyID {
		t.Fatal("the same journey saved from a full plan should keep its original ID", err)
	}
	coverage, err := store.Coverage(ctx, project)
	if err != nil || len(coverage.Plans) != 3 {
		t.Fatal("expected the full plan and two individual reviews", err)
	}
	for _, scope := range coverage.Plans {
		if scope.ScanOrigin == nil || scope.ScanOrigin.Version != job.Version ||
			(scope.TurnID == full.TurnID) != (scope.ScanOrigin.Item == "") {
			t.Fatal("missing or wrong original scope", scope.ScanOrigin)
		}
	}
	for _, j := range coverage.Journeys {
		origin := j.SavedPlan.ScanOrigin
		if origin == nil || origin.Version != job.Version || (j.ID == saved.JourneyID && origin.Item != "ready:1") {
			t.Fatal("the selected item's original position was lost", origin)
		}
	}
	if err := store.RescanJourneys(ctx, project, job.Version); err != nil {
		t.Fatal(err)
	}
	if _, err := store.OpenJourneyDiscovery(ctx, project, job.Version, "setup:0", true); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("replayed stale selection")
	}
	next := claim()
	proposal.Scenarios[1].ExpectedOutcome = "The cart shows items"
	proposal.WholeApp.NeedsSetup[0].Name = "Pay by card"
	if err := store.FinishJourneyScan(ctx, next, &proposal, ""); err != nil {
		t.Fatal(err)
	}
	latest, err := store.JourneyDiscovery(ctx, project, false)
	if err != nil || latest.Changes["ready:1"] != "changed" || latest.Changes["setup:0"] != "new" || len(latest.Changes) != 2 {
		t.Fatal("incorrect change summary", latest.Changes, err)
	}
	if _, err := store.OpenJourneyDiscovery(ctx, project, next.Version, "ready:1", true); !errors.Is(err, qa.ErrJourneyNameTaken) {
		t.Fatal("replaced a saved journey", err)
	}
	newCommit := strings.Repeat("c", 40)
	if err := store.UpdateSourceRevision(ctx, project, src, src.Ref, newCommit); err != nil {
		t.Fatal(err)
	}
	changed, err := store.JourneyDiscovery(ctx, project, false)
	if err != nil || changed.Status != "queued" || changed.Version == next.Version || changed.Proposal != nil {
		t.Fatal("new commit on the same branch must retire the old suggestions", err)
	}
	if err := store.UpdateSourceRevision(ctx, project, src, src.Ref, newCommit); err != nil {
		t.Fatal(err)
	}
	if again, err := store.JourneyDiscovery(ctx, project, true); err != nil || again.Version != changed.Version {
		t.Fatal("checking the new commit twice queued duplicate work", err)
	}
	if err := store.SetJourneyDiscovery(ctx, project, nil); err != nil {
		t.Fatal(err)
	}
	original, err := store.SavedJourneyPlan(ctx, project, saved.JourneyID)
	if err != nil || original.ExpectedOutcome != second.ExpectedOutcome || original.TurnID != saved.TurnID {
		t.Fatal("the original saved draft changed", err)
	}
	if err := store.AuthorizeJourneyScan(ctx, job); !errors.Is(err, qa.ErrConflict) {
		t.Fatal("disabled scan still authorized")
	}
	var runs, approvals int
	if err := db.QueryRow(ctx, "select (select count(*) from runs),(select count(*) from task_approvals)").Scan(&runs, &approvals); err != nil || runs != 0 || approvals != 0 {
		t.Fatal("saves must not approve or run", err)
	}
	body, _ := json.Marshal(latest)
	if strings.Contains(string(body), "pending_files") {
		t.Fatal("pending file identities exposed")
	}
}
