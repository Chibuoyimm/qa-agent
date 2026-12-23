package httpapi

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
	"github.com/Chibuoyimm/qa-agent/internal/repository"
	"golang.org/x/sync/errgroup"
)

func (a *API) resolveJourneyChat(w http.ResponseWriter, r *http.Request, req chatProposalInput, fingerprint string) {
	// A scoped resolution can involve multiple repository reads and model calls.
	ctx, cancel := context.WithTimeout(r.Context(), qa.SetupResolutionTimeout)
	defer cancel()
	if deadline, ok := ctx.Deadline(); ok {
		_ = http.NewResponseController(w).SetWriteDeadline(deadline.Add(5 * time.Second))
	}
	project, taskID := r.PathValue("id"), r.PathValue("task_id")
	in := req.Input
	if taskID == "" || !in.Consent || in.WholeApp || in.FixtureID != "" || len(req.Resolve.Reference) > 400 || len(in.Context) > 4000 {
		a.fail(w, qa.ErrInvalid)
		return
	}
	task, err := a.store.GetTask(ctx, project, taskID)
	if err != nil {
		a.fail(w, err)
		return
	}
	target, err := a.store.GetProject(ctx, project)
	if err != nil {
		a.fail(w, err)
		return
	}
	if req.Resolve.Target != target.BaseURL {
		a.fail(w, qa.ErrConflict)
		return
	}
	key := r.Header.Get("X-QA-Provider-Key")
	in.WorkspaceID = r.Header.Get("X-QA-Anthropic-Workspace")
	in.ResolveSetup = true
	in.Journey = true
	in.RepositorySnapshotIDs = nil
	in.DiscoveryID = ""
	in.Context = "Workspace target: " + target.BaseURL + "\nAdditional details: " + in.Context
	if err = a.planner.Validate(in, key); err != nil {
		a.fail(w, err)
		return
	}
	turn, fresh, err := a.store.BeginTaskChat(ctx, project, taskID, req.RequestID, req.Prompt, "resolve:"+fingerprint)
	if err != nil {
		a.fail(w, err)
		return
	}
	if !fresh {
		writeJSON(w, 200, turn)
		return
	}
	fail := func(e error) {
		failure, reply := planningFailure(e)
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		a.logger.Warn("setup resolution failed", "request_id", req.RequestID, "failure", failure.Code, "detail", failure.Detail)
		if _, err := a.store.FailChat(cleanup, project, req.RequestID, reply, failure); err != nil {
			a.logger.Error("close setup resolution", "error", err)
		}
		a.fail(w, e)
	}
	id, question, err := a.store.SetupJourney(ctx, project, task, req.SavedFlowID, req.Resolve.Reference)
	if err != nil {
		fail(err)
		return
	}
	receipt := &qa.SetupResolution{ReviewOnly: req.Resolve.ReviewOnly, Target: target.BaseURL, Sources: []qa.SetupSource{}}
	result := qa.Proposal{Provider: in.Provider, Model: in.Model, CredentialMode: in.CredentialMode, Scenarios: []qa.ScenarioInput{}, Questions: []string{}, Assumptions: []string{}}
	if question != "" {
		result.Questions = []string{question}
	} else {
		in, goal, err := a.journeySetupContext(ctx, project, task, target.BaseURL, id, in)
		if err != nil {
			fail(err)
			return
		}
		result, err = a.resolveFromSources(ctx, project, turn.ID, in, key, goal, receipt)
		if err != nil {
			fail(err)
			return
		}
	}
	result.Resolution = receipt
	result.SavedFlowID = id
	// Re-evaluating a specific journey supersedes older setup, even if it
	// uncovers a blocker. Never fall back to executing a stale approval.
	if id != "" {
		result.FlowVersion = turn.ID
	}
	separateSetup(&result)
	if len(result.Questions) > 0 || len(result.SetupActions) > 0 {
		result.Scenarios = []qa.ScenarioInput{}
		message := "I need the following before I can run this journey."
		if req.Resolve.ReviewOnly {
			message = "I need the following to prepare this journey for review. No checks have run."
		}
		if len(result.Questions) == 0 {
			message = "Setup is incomplete. No checks have run."
		}
		turn, err = a.store.FinishChat(ctx, project, turn.ID, message, &result)
	} else {
		if req.Resolve.ReviewOnly {
			turn, err = a.store.FinishChat(ctx, project, turn.ID, "Setup is ready for review. No checks have run.", &result)
		} else {
			turn, err = a.store.FinishResolvedRun(ctx, project, taskID, turn.ID, target.BaseURL, result, a.FixtureProfiles)
		}
	}
	if err != nil {
		fail(err)
		return
	}
	writeJSON(w, 200, turn)
}

func (a *API) journeySetupContext(ctx context.Context, project string, task qa.TestingTask, target, id string, in planner.Input) (planner.Input, string, error) {
	saved, err := a.store.SavedJourneyPlan(ctx, project, id)
	if err != nil {
		return in, "", err
	}
	goal := task.Request
	if saved != nil {
		goal = saved.ExpectedOutcome
		in.Context += "\nPreviously missing setup (re-evaluate using current evidence): " + strings.Join(saved.MissingSetup, "; ")
	}
	in.Context += "\nRequested business outcome: " + goal
	page, err := a.store.ListTaskChat(ctx, project, task.ID, 0)
	if err != nil {
		return in, "", err
	}
	historyBytes := 0
	for i := len(page.Turns) - 1; i >= 0; i-- {
		t := page.Turns[i]
		if t.Proposal != nil && t.Proposal.SavedFlowID == id && t.Proposal.Resolution != nil && len(t.Proposal.Questions) > 0 {
			entry := "\nPrior setup exchange: " + t.Prompt + "\nQuestions at that point: " + strings.Join(t.Proposal.Questions, "; ")
			if historyBytes+len(entry) > 12000 {
				break
			}
			in.Context += entry
			historyBytes += len(entry)
		}
	}
	if err := a.addProjectEvidence(ctx, project, &in, goal); err != nil {
		return in, "", err
	}
	return in, goal, nil
}

func (a *API) resolveFromSources(ctx context.Context, project, turnID string, in planner.Input, key, goal string, receipt *qa.SetupResolution) (qa.Proposal, error) {
	result := qa.Proposal{Provider: in.Provider, Model: in.Model, CredentialMode: in.CredentialMode, Scenarios: []qa.ScenarioInput{}, Assumptions: []string{}, Questions: []string{}}
	roots, err := a.store.ProjectSources(ctx, project)
	if err != nil {
		return result, err
	}
	result.Evidence = in.Evidence
	if !matchingSources(roots, in.ProjectRefs) {
		return result, errSourcesChanged
	}
	if len(roots) == 0 {
		result.SetupActions = []string{"source"}
		return result, nil
	}
	budget := (265000 - len(in.Context)) / len(roots)
	if err = a.store.UpdateSetupProgress(ctx, project, turnID, fmt.Sprintf("Reading %d connected repositories for this journey…", len(roots))); err != nil {
		return result, err
	}
	sources, evidence, err := a.readSetupSources(ctx, project, roots, in, key, goal, budget, nil)
	if err != nil {
		return result, err
	}
	receipt.Sources = sources
	filesRead := 0
	for i, source := range receipt.Sources {
		filesRead += len(source.Paths)
		in.Context += "\nRepository: " + source.Repository + " (" + roots[i].Role + ") " + source.Note + "\n" + evidence[i]
	}
	if filesRead == 0 {
		result.SetupActions = []string{"source"}
		return result, nil
	}
	msg := fmt.Sprintf("Read %d files across %d repositories. Checking the journey against available setup…", filesRead, len(roots))
	if err = a.store.UpdateSetupProgress(ctx, project, turnID, msg); err != nil {
		return result, err
	}
	result, err = a.proposeChecked(ctx, in, key)
	if err != nil || len(result.Questions) == 0 {
		return result, err
	}
	if err = a.store.UpdateSetupProgress(ctx, project, turnID, "Checking additional source files before asking you: "+strings.Join(result.Questions, " ")); err != nil {
		return result, err
	}
	focus := strings.Join(result.Questions, "; ") + " " + goal
	budget = min(72000, (340000-len(in.Context))/len(roots))
	more, details, err := a.readSetupSources(ctx, project, roots, in, key, focus, budget, receipt.Sources)
	if err != nil {
		return result, err
	}
	inspected := addFocusedSources(&in, receipt.Sources, more, details)
	if inspected == 0 {
		return result, nil
	}
	if err = a.store.UpdateSetupProgress(ctx, project, turnID, fmt.Sprintf("Checked %d files for the remaining setup questions…", inspected)); err != nil {
		return result, err
	}
	in.Context += "\nRe-evaluate the outstanding questions against all source evidence: " + strings.Join(result.Questions, "; ")
	return a.proposeChecked(ctx, in, key)
}

// Revisit files at the same pinned revisions on a focused pass. An initial
// summary may have omitted the exact detail the follow-up is looking for.
func (a *API) readSetupSources(ctx context.Context, project string, roots []qa.ProjectSource, in planner.Input, key, focus string, budget int, prior []qa.SetupSource) ([]qa.SetupSource, []string, error) {
	sources := make([]qa.SetupSource, len(roots))
	evidence := make([]string, len(roots))
	group, readCtx := errgroup.WithContext(ctx)
	group.SetLimit(2)
	for i, root := range roots {
		if prior != nil {
			if prior[i].Commit == "" {
				continue
			}
			root.Ref = prior[i].Commit
		}
		group.Go(func() error {
			var err error
			sources[i], evidence[i], err = a.readSetupSource(readCtx, project, root, in, key, focus, budget, prior != nil)
			return err
		})
	}
	return sources, evidence, group.Wait()
}

func (a *API) readSetupSource(ctx context.Context, project string, root qa.ProjectSource, in planner.Input, key, goal string, budget int, focused bool) (qa.SetupSource, string, error) {
	source := qa.SetupSource{Repository: root.Repository, Provider: root.Provider, Role: root.Role, Ref: root.Ref, Paths: []string{}}
	automatic := in.Evidence != nil && !in.ResolveSetup
	if budget <= 0 {
		source.Limited = true
		source.Note = "This source did not fit in the remaining space for this plan."
		return source, "", nil
	}
	repo := repository.Input{Repository: root.Repository, Provider: root.Provider, Role: root.Role, Ref: root.Ref}
	token, err := a.sourceToken(project, root)
	var inventory repository.Inventory
	importOnly := automatic && root.ID == root.SnapshotID && root.SnapshotID != ""
	if err == nil && !importOnly {
		inventory, err = a.repositories.SurveyInventory(ctx, repo, token)
	}
	var files []repository.File
	if err != nil || importOnly {
		if ctx.Err() != nil || (!automatic && errors.Is(err, repository.ErrBusy)) {
			return source, "", cmp.Or(ctx.Err(), err)
		}
		if !importOnly {
			source.Limited = true
			switch {
			case errors.Is(err, repository.ErrRateLimit):
				source.Note = "The repository provider reached its request limit. Try again later."
			case errors.Is(err, repository.ErrBusy), errors.Is(err, repository.ErrTimeout):
				source.Note = "The repository was temporarily unavailable. Try again later."
			default:
				source.Note = "Couldn’t read the current version. Check repository access and the chosen branch."
			}
		}
		if root.SnapshotID == "" {
			return source, "", nil
		}
		snapshot, err := a.store.GetRepositorySnapshot(ctx, project, root.SnapshotID)
		if err != nil {
			return source, "", err
		}
		if focused && root.Ref != snapshot.CommitSHA {
			return source, "", nil
		}
		source.Commit = snapshot.CommitSHA
		source.Note = strings.TrimSpace(source.Note + " Used the saved source snapshot.")
		files = snapshot.Files
	} else if len(inventory.Files) > 0 {
		source.Commit = inventory.CommitSHA
		repo.Ref = source.Commit

		in.Prompt = goal
		if len(in.Prompt) > 4000 {
			in.Prompt = strings.ToValidUTF8(in.Prompt[:4000], "")
		}
		sizes := make(map[string]int, len(inventory.Files))
		ranked := make([]string, 0, len(inventory.Files))
		cost := 0
		for _, f := range inventory.Files {
			sizes[f.Path] = f.Size
			ranked = append(ranked, f.Path)
			cost += f.Size + len(f.Path) + 20
		}
		if cost > budget || focused || in.SignIn || automatic {
			selected, err := a.planner.SelectFiles(ctx, in, key, inventory)
			if err != nil && !errors.Is(err, planner.ErrFileSelection) {
				return source, "", err
			}
			if selected.Unmatched > 0 {
				source.Limited = true
				source.Note = "Some suggested files were not present in this revision."
			}
			if len(selected.Paths) > 0 {
				ranked = selected.Paths
			} else if in.SignIn && err == nil {
				source.Note = "No sign-in files identified."
				return source, "", nil
			} else if automatic && err == nil {
				source.Note = "No relevant files were identified."
				return source, "", nil
			} else {
				// Even an invalid AI selection can be recovered using actual inventory paths.
				ranks := map[string]int{}
				words := strings.FieldsFunc(strings.ToLower(goal), func(r rune) bool { return !unicode.IsLetter(r) })
				for _, path := range ranked {
					name := strings.ToLower(path)
					for _, word := range words {
						if len(word) > 3 && strings.Contains(name, strings.TrimSuffix(word, "s")) {
							ranks[path] += 3
						}
					}
					for _, term := range []string{"route", "page", "form", "schema", "service", "login", "auth", "proxy", "api", "test"} {
						if strings.Contains(name, term) {
							ranks[path]++
						}
					}
				}
				if automatic {
					ranked = slices.DeleteFunc(ranked, func(path string) bool { return ranks[path] == 0 })
					source.Limited = true
					source.Note = "File selection was incomplete. Used matching paths in this revision."
				}
				slices.SortStableFunc(ranked, func(x, y string) int { return cmp.Compare(ranks[y], ranks[x]) })
			}
		}
		used := 0
		paths := []string{}
		for _, p := range ranked {
			cost := sizes[p] + len(p) + 20
			if cost <= budget-used {
				used += cost
				paths = append(paths, p)
			}
		}
		batches, err := inventory.SurveyBatches(paths)
		if err != nil {
			return source, "", err
		}
		skipped := len(paths) < len(ranked) || inventory.Partial
		for _, b := range batches {
			part, excluded, err := a.repositories.ReadSurveyBatch(ctx, repo, token, b)
			if err != nil {
				if automatic && ctx.Err() == nil && (errors.Is(err, repository.ErrBusy) || errors.Is(err, repository.ErrRateLimit)) {
					skipped = true
					break
				}
				if (in.SignIn || automatic) && ctx.Err() == nil && !errors.Is(err, repository.ErrBusy) {
					skipped = true
					continue
				}
				return source, "", err
			}
			skipped = skipped || excluded > 0
			files = append(files, part...)
		}
		if skipped && (in.SignIn || automatic) {
			source.Limited = true
			source.Note = "Some selected files were unavailable, excluded or too large to read."
		}
	} else {
		source.Commit = inventory.CommitSHA
		source.Limited = true
		source.Note = "No readable files were found in this revision."
	}
	var body strings.Builder
	for _, f := range files {
		if body.Len()+len(f.Content)+len(f.Path)+20 <= budget {
			fmt.Fprintf(&body, "\nFile %s\n%s\n", f.Path, f.Content)
			source.Paths = append(source.Paths, f.Path)
		} else {
			source.Limited = true
			source.Note = "Some files did not fit in this plan."
		}
	}
	text := body.String()
	if len(text) > 24_000 && !focused && !in.SignIn {
		evidence, err := a.planner.SetupEvidence(ctx, in, key, root.Repository, goal, text)
		if err != nil {
			return source, "", err
		}
		if evidence != "" {
			text = evidence
		}
	}
	return source, text, nil
}
