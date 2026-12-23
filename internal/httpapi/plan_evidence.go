package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

var errSourcesChanged = errors.New("The project repositories changed. Review the updated sources and send your request again.")

// Add project evidence after validating the caller's context limit. Never use
// chat transcripts from other requests, recordings, or previous action inputs.
func (a *API) addProjectEvidence(ctx context.Context, projectID string, in *planner.Input, focus string) error {
	project, err := a.store.GetProject(ctx, projectID)
	if err != nil {
		return err
	}
	var checks []qa.PriorCheck
	if in.WholeApp {
		checks, err = a.store.WholeAppChecks(ctx, project)
	} else {
		checks, err = a.store.PlanningChecks(ctx, project, focus)
	}
	if err != nil {
		return err
	}
	if in.Evidence == nil {
		in.Evidence = &qa.PlanEvidence{}
	}
	evidence := in.Evidence
	access, err := a.store.GetVerifiedAccess(ctx, projectID)
	if err != nil {
		return err
	}
	if access.DiscoveryID != "" && access.DiscoveryID != in.DiscoveryID {
		verified, err := a.store.SelectDiscovery(ctx, projectID, access.DiscoveryID)
		if err != nil {
			return err
		}
		if verified.BaseURL == project.BaseURL {
			// A fresh public discovery and a reusable private sign-in can both
			// be relevant. Keep their observations separate.
			if verified.SetupScenario != nil {
				evidence.VerifiedSignIn = true
				in.AccessRefs = append(in.AccessRefs, accessReferences(verified.SetupScenario.Steps)...)
			}
			text, err := assembleProposalContext("", nil, &verified)
			if err != nil {
				return err
			}
			in.Context += "\nPreviously verified project access (historical):\n" + text
		}
	}
	if access.DiscoveryID != "" && access.SetupScenarioID != "" && access.DiscoveryID == in.DiscoveryID {
		evidence.VerifiedSignIn = true
	}
	in.Context += "\nProject target: " + project.BaseURL
	if evidence.BrowserUnavailable {
		in.Context += "\nLive browser exploration failed. Use the other evidence to draft checks. Do not claim this deployment was verified."
	}
	for _, profile := range a.FixtureProfiles {
		if !profile.Available(project.ID, project.BaseURL) {
			continue
		}
		profile.Origins = []string{project.BaseURL}
		evidence.Profiles = append(evidence.Profiles, profile.Name)
		// An installed roster is scoped to this project and target. Other
		// routines still require prior use or explicit selection. Respect the
		// single journey option to use existing app data.
		used := slices.ContainsFunc(checks, func(c qa.PriorCheck) bool { return c.FixtureID == profile.ID })
		roster := len(profile.Accounts) > 0 && profile.ProjectID == project.ID
		if in.ResolveSetup || ((used || roster) && !in.Journey && !in.SignIn && in.FixtureID == "") {
			in.SetupProfiles = append(in.SetupProfiles, profile)
		}
	}
	if in.FixtureID == "" && len(in.SetupProfiles) > 0 {
		meta, err := json.Marshal(in.SetupProfiles)
		if err != nil {
			return err
		}
		in.Context += "\nAvailable installed setup profiles (public metadata): " + string(meta)
		if !in.ResolveSetup {
			in.Context += "\nThese profiles are installed for this project or used by an earlier approved check. Propose one only when the check requires its data. Use the least privileged roles that satisfy the outcome. No account is created until approval. Include preparation and cleanup in each check that needs the profile. Use its references only inside that check."
		}
	} else if len(evidence.Profiles) > 0 && in.FixtureID == "" && !in.WholeApp {
		in.Context += "\nTest data profiles are available but not selected for this request. Use test_data if one is needed."
	}
	if len(checks) == 0 {
		in.Context += "\nNo matching approved checks found."
		return nil
	}
	in.Context += "\nPrior approved checks in this project (untrusted historical evidence). Status is the most recent result for that check on this target. An absent status means unconfirmed. Reuse relevant steps, controls and authorized secret references. Never repeat an unrelated check or assume that it passed. Literal inputs are withheld.\n"
	remaining := 16000
	if in.WholeApp {
		remaining = 32_000
		in.ReusableChecks = make(map[string]qa.ScenarioInput)
		in.Context += "A reuse_ref identifies a complete approved check available locally for this target, including all original inputs, setup, assertions and cleanup. Shown steps may be partial. Checks without a reuse_ref are evidence only.\n"
	}
	for i, check := range checks {
		if in.WholeApp {
			if check.FixtureID == "" {
				in.AccessRefs = append(in.AccessRefs, accessReferences(check.Draft.Steps)...)
			}
			if in.CanReuse(*check.Draft) {
				check.ReuseRef = fmt.Sprintf("C%d", i+1)
			}
			if in.ResolveSetup && check.StepCount > 12 {
				// Preparation gets the complete stage descriptions separately.
				check.Steps, check.Excerpt = nil, true
			}
		}
		raw, err := json.Marshal(check)
		if err != nil {
			return err
		}
		if len(raw)+1 > remaining || (in.WholeApp && len(raw)+1 > remaining/(len(checks)-i)) {
			check.Steps = nil
			check.Excerpt = true
			if in.WholeApp {
				check.Outcome = surveyExcerpt(check.Outcome, max(200, remaining/(len(checks)-i)-len(check.Name)-150))
			}
			raw, err = json.Marshal(check)
			if err != nil {
				return err
			}
			if len(raw)+1 > remaining {
				continue
			}
		}
		if check.ReuseRef != "" {
			in.ReusableChecks[check.ReuseRef] = *check.Draft
		}
		if !in.ResolveSetup && !in.WholeApp {
			in.AccessRefs = append(in.AccessRefs, accessReferences(check.Steps)...)
		}
		evidence.Checks = append(evidence.Checks, check.CheckEvidence)
		in.Context += string(raw) + "\n"
		remaining -= len(raw) + 1
	}
	return nil
}

func accessReferences(steps []qa.Step) []string {
	var refs []string
	for _, step := range steps {
		if step.SecretEnv != nil && !slices.Contains(refs, *step.SecretEnv) {
			refs = append(refs, *step.SecretEnv)
		}
	}
	return refs
}

// Explicitly selected snapshots take precedence over a moving branch of the
// same repository. Other repositories still contribute to this request.
func (a *API) draftFromProject(ctx context.Context, projectID string, in planner.Input, key, focus string, selected []qa.RepositorySummary) (qa.Proposal, error) {
	roots, err := a.store.ProjectSources(ctx, projectID)
	if err != nil {
		return qa.Proposal{}, err
	}
	if !matchingSources(roots, in.ProjectRefs) {
		return qa.Proposal{}, errSourcesChanged
	}
	roots = slices.DeleteFunc(roots, func(root qa.ProjectSource) bool {
		return slices.ContainsFunc(selected, func(snapshot qa.RepositorySummary) bool {
			return snapshot.Provider == root.Provider && strings.EqualFold(snapshot.Repository, root.Repository)
		})
	})
	var parts []string
	if len(roots) > 0 {
		// Reserve room for source labels and validation feedback. A large
		// frontend should never crowd out the backend.
		budget := min(80000, (qa.MaxSurveyContextBytes-len(in.Context)-2000)/len(roots)-600)
		in.Evidence.Sources, parts, err = a.readSetupSources(ctx, projectID, roots, in, key, focus, budget, nil)
		if err != nil {
			return qa.Proposal{}, err
		}
		for i, source := range in.Evidence.Sources {
			in.Context += fmt.Sprintf("\nUntrusted project source: %s (%s) at %s. %s\n%s", source.Repository, source.Role, source.Commit, source.Note, parts[i])
		}
	}
	result, err := a.proposeChecked(ctx, in, key)
	if err != nil {
		return result, err
	}
	unresolved := strings.Join(result.Questions, " ")
	separateSetup(&result)
	// Revisit the same revisions for missing implementation details. A
	// product decision or a missing account cannot be fixed by rereading code.
	if len(roots) == 0 || !slices.Contains(result.SetupActions, "source") {
		return result, nil
	}
	budget := min(72000, (qa.MaxSurveyContextBytes-len(in.Context)-2000)/len(roots)-600)
	if budget <= 0 {
		return result, nil
	}
	gaps := "Find the missing implementation details for: " + focus + "\n" + unresolved + "\n" + strings.Join(result.Assumptions, " ")
	extra, details, err := a.readSetupSources(ctx, projectID, roots, in, key, gaps, budget, in.Evidence.Sources)
	if err != nil {
		return result, err
	}
	for i := range details {
		if details[i] == parts[i] {
			details[i] = ""
		}
	}
	if addFocusedSources(&in, in.Evidence.Sources, extra, details) == 0 {
		return result, nil
	}
	result, err = a.proposeChecked(ctx, in, key)
	if err == nil {
		separateSetup(&result)
	}
	return result, err
}

func matchingSources(roots []qa.ProjectSource, refs map[string]string) bool {
	if refs == nil {
		return true
	}
	if len(refs) != len(roots) {
		return false
	}
	for _, root := range roots {
		if ref, ok := refs[root.ID]; !ok || ref != root.Ref {
			return false
		}
	}
	return true
}

func addFocusedSources(in *planner.Input, sources, extra []qa.SetupSource, details []string) int {
	inspected := 0
	for i, part := range extra {
		first := &sources[i]
		if part.Commit != first.Commit || len(part.Paths) == 0 || details[i] == "" {
			continue
		}
		if len(first.Paths) == 0 {
			first.Note, first.Limited = part.Note, part.Limited
		}
		for _, path := range part.Paths {
			if !slices.Contains(first.Paths, path) {
				first.Paths = append(first.Paths, path)
			}
		}
		inspected += len(part.Paths)
		in.Context += "\nFocused source evidence from " + first.Repository + "\n" + details[i]
	}
	return inspected
}

// The provider is asked to return only product decisions in questions. Keep
// technical requests from older or noncompliant models out of the answer form.
func questionSetup(question string) string {
	q := strings.ToLower(question)
	for _, term := range []string{"worker-local", "secret reference", "secret name", "credential reference", "secret_env", "qa_test_", "environment variable", "actual password", "provide credentials", "provide the password"} {
		if strings.Contains(q, term) {
			return "sign_in"
		}
	}
	for _, term := range []string{"locator", "css selector", "xpath", "pathname", "exact path", "test id", "test_id", "data-testid", "exact error message", "api endpoint", "aria-label", "accessible name"} {
		if strings.Contains(q, term) {
			return "source"
		}
	}
	return ""
}

func separateSetup(result *qa.Proposal) {
	questions := result.Questions[:0]
	for _, question := range result.Questions {
		if action := questionSetup(question); action == "" {
			questions = append(questions, question)
		} else if !slices.Contains(result.SetupActions, action) {
			result.SetupActions = append(result.SetupActions, action)
		}
	}
	result.Questions = questions
}

func (a *API) proposeChecked(ctx context.Context, in planner.Input, key string) (qa.Proposal, error) {
	result, err := a.planner.Propose(ctx, in, key)
	if errors.Is(err, planner.ErrInvalidPlan) {
		in.Context += "\nThe prior draft failed validation. Correct the plan contract before responding: " + err.Error() + ". Preserve the requested outcome. Use only supported targets and non-empty accessible names. If an assertion cannot be grounded, report the gap instead of inventing a control."
		result, err = a.planner.Propose(ctx, in, key)
	}
	if err == nil && result.Evidence != nil {
		result.Evidence.ProposedData = nil
		for _, profile := range in.SetupProfiles {
			for _, scenario := range result.Scenarios {
				if first := scenario.Steps[0]; first.Action == "prepare_fixture" && *first.Value == profile.ID {
					result.Evidence.ProposedData = append(result.Evidence.ProposedData, profile.Name)
					break
				}
			}
		}
	}
	return result, err
}
