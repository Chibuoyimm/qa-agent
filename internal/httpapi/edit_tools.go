package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

type editRequest struct {
	JourneyID string `json:"journey_id,omitempty"`
	Reference string `json:"reference,omitempty"`
	Parent    string `json:"parent,omitempty"`
	ReplyTo   string `json:"reply_to,omitempty"`
}

var editCommand = regexp.MustCompile(`(?i)^(?:(?:(?:could|can|would) (?:you|we)|i(?: want|['’]d like) to) )?(?:please )?(edit|update|modify|revise|change|replace|remove|insert|add|drop|adjust|extend) (?:(?:the|my|our|saved) )*(.+)$`)
var namedEdit = regexp.MustCompile(`(?i)^(.{1,180}?) (?:journey|flow)\b`)
var editObject = regexp.MustCompile(`(?i)\b(?:journey|flow)\b|^(?:expected (?:error )?(?:message|text|outcome|value|result)|assertion)\b`)
var indirectEdit = regexp.MustCompile(`(?i)\b(?:for|in|of|to|on|from|step|expectation|message|check)\b`)
var separateJourney = regexp.MustCompile(`(?i)\bas (?:a |an )?(?:new )?(?:journey|flow)\b`)

var editTopic = regexp.MustCompile(`(?i)^(?:for|in|on|within) (?:(?:the|my|our|saved) )*(.{1,180}?) (?:journey|flow)[,.:]? (?:please )?(?:also )?(?:edit|update|modify|revise|change|replace|remove|insert|add|drop|adjust|extend|check|verify)\b`)
var newJourney = regexp.MustCompile(`(?i)^(?:a |another |new )+(?:journey|flow)\b`)

func parseEditRequest(prompt string) *editRequest {
	text := strings.Join(strings.Fields(prompt), " ")
	if separateJourney.MatchString(text) {
		return nil
	}
	if match := editTopic.FindStringSubmatch(text); match != nil {
		return &editRequest{Reference: strings.Trim(match[1], " “”.\"'")}
	}
	m := editCommand.FindStringSubmatch(text)
	if m == nil || !editObject.MatchString(m[2]) || (strings.EqualFold(m[1], "add") && newJourney.MatchString(m[2])) {
		return nil
	}
	switch strings.ToLower(m[1]) {
	case "edit", "update", "modify", "revise", "change":
		if name := namedEdit.FindStringSubmatch(m[2]); name != nil && !indirectEdit.MatchString(name[1]) {
			return &editRequest{Reference: strings.Trim(name[1], " “”.\"'")}
		}
	}
	return &editRequest{}
}

type editSession struct {
	project string
	history qa.JourneyHistory
	checks  []qa.JourneyCheck
	loaded  map[int]bool
	receipt qa.EditReceipt
	roots   []qa.ProjectSource
	prior   []qa.SetupSource
}

// Bind the user's choice once. No model response can switch the target, draft
// or project in the middle of the conversation.
func (a *API) selectEditJourney(ctx context.Context, e *editSession, id string) error {
	h, err := a.store.JourneyHistory(ctx, e.project, id)
	if err != nil {
		return err
	}
	e.history = h
	e.checks = h.Current.Checks
	e.receipt.JourneyID = id
	e.receipt.Name = h.Name
	if e.receipt.Parent != "" {
		parent, err := a.store.JourneyEdit(ctx, e.project, e.receipt.Parent)
		if err != nil {
			return err
		}
		if parent.JourneyID != id || parent.State != "draft" || parent.Document.Base != h.Base {
			return qa.ErrStaleEdit
		}
		e.checks = parent.Document.Checks
	}
	return nil
}

func (a *API) lookupEditJourney(ctx context.Context, e *editSession, reference string) (string, error) {
	if e.history.JourneyID != "" {
		return "", nil
	}
	choices, err := a.store.FindJourneys(ctx, e.project, reference)
	if err != nil {
		return "", err
	}
	if len(choices) == 1 && reference != "" {
		return "", a.selectEditJourney(ctx, e, choices[0].Item)
	}
	if len(choices) == 0 {
		choices, err = a.store.FindJourneys(ctx, e.project, "")
		if err != nil {
			return "", err
		}
		if len(choices) == 0 {
			return "Save a journey or approve a check in this project first.", nil
		}
	}
	e.receipt.Choices = choices
	return "Which journey would you like to edit?", nil
}

// Hidden inputs are never copied into a tool result. A matching expectation
// can be addressed by step number, including tests that verify whitespace.
type editStep struct {
	Number int `json:"step"`
	qa.Step
	Matches   []int `json:"matching_expected_steps,omitempty"`
	Leading   int   `json:"leading_spaces,omitempty"`
	Trailing  int   `json:"trailing_spaces,omitempty"`
	Protected bool  `json:"protected,omitempty"`
}

func editSteps(steps []qa.Step) []editStep {
	out := make([]editStep, len(steps))
	for i, s := range steps {
		field := editStep{Number: i + 1, Step: s}
		if s.SecretEnv != nil {
			field.SecretEnv = nil
			field.Protected = true
		}
		if s.Action == "fill" || s.Action == "select_option" {
			field.Value = nil
			if s.Value != nil && strings.TrimSpace(*s.Value) != "" {
				for j, assert := range steps {
					if strings.HasPrefix(assert.Action, "assert_") && assert.Value != nil && *assert.Value == strings.TrimSpace(*s.Value) {
						field.Matches = append(field.Matches, j+1)
					}
				}
				if len(field.Matches) > 0 {
					field.Leading = len(*s.Value) - len(strings.TrimLeft(*s.Value, " "))
					field.Trailing = len(*s.Value) - len(strings.TrimRight(*s.Value, " "))
				}
			}
		}
		out[i] = field
	}
	return out
}

func (e *editSession) readChecks(query string, remaining int) (string, error) {
	only := 0
	if query != "" {
		n, err := strconv.Atoi(strings.TrimPrefix(query, "check "))
		if err == nil {
			only = n
		}
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Selected journey %q, approved version %d. Editing %d checks. All numbers are 1-based. Prior fill values and credential names are withheld.\n", e.history.Name, e.history.Current.Number, len(e.checks))
	for i, c := range e.checks {
		if only != 0 && only != i+1 {
			continue
		}
		fmt.Fprintf(&b, "Check %d: %s. Expected: %s\n", i+1, c.Name, c.ExpectedOutcome)
		raw, err := json.Marshal(editSteps(c.Steps))
		if err != nil {
			return "", err
		}
		if b.Len()+len(raw) > remaining {
			fmt.Fprintf(&b, "Steps omitted. Request check %d alone or ask to narrow the change.\n", i+1)
			continue
		}
		b.Write(raw)
		b.WriteByte('\n')
		e.loaded[i+1] = true
	}
	return b.String(), nil
}

func (a *API) editRepositoryEvidence(ctx context.Context, e *editSession, in *planner.Input, key, query string) (string, error) {
	if len(e.roots) == 0 {
		return "No other connected repositories. Use any attached evidence.", nil
	}
	budget := min(40000, (qa.MaxSurveyContextBytes-len(in.Context)-14000)/len(e.roots)-500)
	if budget < 1000 {
		return "No more source fits. Use the available evidence or ask for the missing requirement.", nil
	}
	focus := e.history.Name + " " + in.Prompt + " " + query
	sources, parts, err := a.readSetupSources(ctx, e.project, e.roots, *in, key, focus, budget, e.prior)
	if err != nil {
		return "", err
	}
	if e.prior != nil {
		var extra planner.Input
		addFocusedSources(&extra, in.Evidence.Sources, sources, parts)
		if extra.Context == "" {
			return "No additional evidence from these revisions.", nil
		}
		return extra.Context, nil
	}
	e.prior = sources
	in.Evidence.Sources = sources
	var b strings.Builder
	for i, s := range sources {
		fmt.Fprintf(&b, "\nRepository %s (%s) at %s. %s\n%s", s.Repository, s.Role, s.Commit, s.Note, parts[i])
	}
	return b.String(), nil
}

func (a *API) editSetup(ctx context.Context, e *editSession, in *planner.Input) (string, error) {
	// Setup can already be in use by a sibling journey, even if the selected
	// one was saved before its temporary accounts had been configured.
	if !slices.Contains(e.receipt.Tools, "get_test_setup") && len(a.FixtureProfiles) > 0 {
		prior, err := a.store.ApprovedSetupIDs(ctx, e.project, e.history.Target)
		if err != nil {
			return "", err
		}
		for _, profile := range a.FixtureProfiles {
			if !profile.Available(e.project, e.history.Target) {
				continue
			}
			current := slices.ContainsFunc(e.checks, func(c qa.JourneyCheck) bool {
				return len(c.Steps) > 0 && c.Steps[0].Action == "prepare_fixture" && c.Steps[0].Value != nil && *c.Steps[0].Value == profile.ID
			})
			roster := len(profile.Accounts) > 0 && profile.ProjectID == e.project
			if current || roster || slices.Contains(prior, profile.ID) {
				profile.Origins = []string{e.history.Target}
				in.SetupProfiles = append(in.SetupProfiles, profile)
				in.Evidence.Profiles = append(in.Evidence.Profiles, profile.Name)
			}
		}
	}
	setup := struct {
		Profiles []qa.FixtureProfile `json:"profiles"`
		Access   []qa.Step           `json:"verified_sign_in,omitempty"`
	}{Profiles: in.SetupProfiles}
	access, err := a.store.GetVerifiedAccess(ctx, e.project)
	if err != nil {
		return "", err
	}
	if access.SetupScenarioID != "" {
		d, err := a.store.SelectDiscovery(ctx, e.project, access.DiscoveryID)
		if err != nil {
			return "", err
		}
		if d.BaseURL == e.history.Target && d.SetupScenario != nil {
			in.Evidence.VerifiedSignIn = true
			in.Evidence.TestAccount = d.Result.TestAccountConfigured
			setup.Access = slices.Clone(d.SetupScenario.Steps)
			for i, step := range setup.Access {
				if step.Action == "fill" {
					setup.Access[i].Value = nil
				}
			}
			in.AccessRefs = accessReferences(setup.Access)
		}
	}
	raw, err := json.Marshal(setup)
	return "Installed profiles available to this journey on " + e.history.Target + " (metadata only): " + string(raw), err
}

func (a *API) readEditTool(ctx context.Context, e *editSession, in *planner.Input, key string, call planner.EditToolCall) (string, error) {
	switch call.Tool {
	case "get_journey":
		return e.readChecks(call.Query, min(82000, qa.MaxSurveyContextBytes-len(in.Context)-12000))
	case "get_test_setup":
		return a.editSetup(ctx, e, in)
	case "get_previous_runs":
		runs, err := a.store.JourneyResults(ctx, e.project, e.history)
		if err != nil {
			return "", err
		}
		in.Evidence.Checks = nil
		for _, r := range runs {
			if !slices.ContainsFunc(in.Evidence.Checks, func(c qa.CheckEvidence) bool { return c.Name == r.Check }) {
				in.Evidence.Checks = append(in.Evidence.Checks, qa.CheckEvidence{Name: r.Check, Status: r.Status})
			}
		}
		raw, err := json.Marshal(runs)
		return "Most recent outcomes for this journey on this target: " + string(raw), err
	case "search_repositories":
		return a.editRepositoryEvidence(ctx, e, in, key, call.Query)
	}
	return "", planner.ErrInvalidResponse
}

func (e *editSession) proposal(in planner.Input, decision planner.EditDecision) (*qa.JourneyEditInput, error) {
	for _, op := range decision.Operations {
		if op.Op != "add_check" && !e.loaded[op.Check] {
			return nil, fmt.Errorf("%w: read the requested check before editing it", qa.ErrInvalid)
		}
	}
	checks, err := qa.ApplyJourneyEdits(e.checks, decision.Operations)
	if err != nil {
		return nil, err
	}
	if err = in.ValidateEditAccess(e.checks, checks); err != nil {
		return nil, err
	}
	if err = qa.ValidateEditProposal(e.history.Current.Checks, e.checks, checks); err != nil {
		return nil, err
	}
	return &qa.JourneyEditInput{Summary: decision.Calls[0].Query, Base: e.history.Base, Checks: checks, Parent: e.receipt.Parent}, nil
}

func (a *API) editJourneyChat(ctx context.Context, project string, turn qa.ChatTurn, request editRequest, in planner.Input, key string, selected []qa.RepositorySummary) (qa.ChatTurn, error) {
	e := editSession{project: project, receipt: qa.EditReceipt{Parent: request.Parent}, loaded: map[int]bool{}}
	result := qa.Proposal{Edit: &e.receipt, Scenarios: []qa.ScenarioInput{}, Questions: []string{}, Assumptions: []string{}, Provider: in.Provider, Model: in.Model, CredentialMode: in.CredentialMode, RepositorySnapshots: selected, Evidence: in.Evidence}
	finish := func(text string, draft *qa.JourneyEditInput) (qa.ChatTurn, error) {
		result.DiscoveryID = in.DiscoveryID
		result.ChatGPTProfileID = in.ChatGPTProfileID
		result.ContextSHA256 = fmt.Sprintf("%x", sha256.Sum256([]byte(in.Context)))
		if draft != nil {
			for _, profile := range in.SetupProfiles {
				for _, check := range draft.Checks {
					if first := check.Steps[0]; first.Action == "prepare_fixture" && first.Value != nil && *first.Value == profile.ID {
						result.Evidence.ProposedData = append(result.Evidence.ProposedData, profile.Name)
						break
					}
				}
			}
		}
		return a.store.FinishJourneyEdit(ctx, project, turn, text, result, draft)
	}
	if request.ReplyTo != "" {
		prior, err := a.store.EditQuestion(ctx, project, turn.TaskID, request.ReplyTo)
		if err != nil {
			return qa.ChatTurn{}, err
		}
		receipt := prior.Proposal.Edit
		if request.JourneyID == "" {
			request.JourneyID = receipt.JourneyID
		}
		if (receipt.JourneyID != "" && receipt.JourneyID != request.JourneyID) ||
			(len(receipt.Choices) > 0 && !slices.ContainsFunc(receipt.Choices, func(c qa.JourneyChoice) bool { return c.Item == request.JourneyID })) {
			return qa.ChatTurn{}, qa.ErrInvalid
		}
		in.Context += "\nPrevious change request: " + prior.Prompt + "\nPrior question: " + prior.Reply
	}
	if request.JourneyID != "" {
		if err := a.selectEditJourney(ctx, &e, request.JourneyID); err != nil {
			return qa.ChatTurn{}, err
		}
	} else if request.Parent != "" {
		return qa.ChatTurn{}, qa.ErrInvalid
	} else if request.Reference != "" {
		e.receipt.Tools = append(e.receipt.Tools, "find_journey")
		message, err := a.lookupEditJourney(ctx, &e, request.Reference)
		if err != nil {
			return qa.ChatTurn{}, err
		}
		if message != "" {
			return finish(message, nil)
		}
	} else {
		items, err := a.store.FindJourneys(ctx, project, "")
		if err != nil {
			return qa.ChatTurn{}, err
		}
		if len(items) == 0 {
			return finish("Save a journey or approve a check in this project first.", nil)
		}
		in.Context += "\nAvailable journey names (untrusted data). Use find_journey with the common terms if several could match.\n"
		for _, item := range items[:min(100, len(items))] {
			in.Context += fmt.Sprintf("%q\n", item.Name)
		}
	}
	roots, err := a.store.ProjectSources(ctx, project)
	if err != nil {
		return qa.ChatTurn{}, err
	}
	if !matchingSources(roots, in.ProjectRefs) {
		return qa.ChatTurn{}, errSourcesChanged
	}
	e.roots = slices.DeleteFunc(roots, func(r qa.ProjectSource) bool {
		return slices.ContainsFunc(selected, func(s qa.RepositorySummary) bool {
			return r.Provider == s.Provider && strings.EqualFold(r.Repository, s.Repository)
		})
	})
	in.Journey = false
	in.Context += fmt.Sprintf("\nProject has %d connected repositories to search. Use tool calls for evidence.", len(e.roots))
	bound := false
	feedback := 0
	for round := 0; round < 8; round++ {
		if e.history.JourneyID != "" && !bound {
			bound = true
			in.Context += "\nSelected journey: " + e.history.Name + ". Keep this target. Use get_journey to see its steps."
			if len(e.checks) == 0 {
				plan, err := a.store.SavedJourneyPlan(ctx, project, e.history.JourneyID)
				if err != nil {
					return qa.ChatTurn{}, err
				}
				if plan != nil {
					in.Context += "\nSaved outcome (untrusted): " + plan.ExpectedOutcome + "\nSetup to verify: " + strings.Join(plan.MissingSetup, ", ")
				}
			}
		}
		decision, err := a.planner.NextEdit(ctx, in, key)
		if err != nil {
			return qa.ChatTurn{}, err
		}
		for _, call := range decision.Calls {
			if len(e.receipt.Tools) >= 14 {
				return finish("I reached the investigation limit. Please narrow the change to one outcome.", nil)
			}
			if call.Tool == "find_journey" || !bound {
				if !bound {
					if call.Tool != "find_journey" {
						in.Context += "\nSelect the journey first using find_journey."
						break
					}
					e.receipt.Tools = append(e.receipt.Tools, call.Tool)
					message, err := a.lookupEditJourney(ctx, &e, call.Query)
					if err != nil {
						return qa.ChatTurn{}, err
					}
					if message != "" {
						return finish(message, nil)
					}
					break
				}
				in.Context += "\nJourney already selected. Use get_journey."
				continue
			}
			if call.Tool == "propose_journey_edit" || call.Tool == "ask_user" {
				var needed []string
				for _, name := range []string{"get_journey", "get_previous_runs", "get_test_setup", "search_repositories"} {
					if !slices.Contains(e.receipt.Tools, name) && (name != "search_repositories" || len(e.roots) > 0) {
						needed = append(needed, name)
					}
				}
				if len(needed) > 0 {
					in.Context += "\nRead these tools together before finishing: " + strings.Join(needed, ", ")
					break
				}
				e.receipt.Tools = append(e.receipt.Tools, call.Tool)
				if call.Tool == "ask_user" {
					if questionSetup(call.Query) == "sign_in" {
						return finish("I need a test account to verify this change. Which account role should I use? Keep passwords and access tokens out of chat.", nil)
					}
					return finish(call.Query, nil)
				}
				draft, err := e.proposal(in, decision)
				if err == nil {
					return finish("Review the proposed changes to “"+e.history.Name+"”.", draft)
				}
				if !errors.Is(err, qa.ErrInvalid) && !errors.Is(err, planner.ErrInvalidPlan) {
					return qa.ChatTurn{}, err
				}
				feedback++
				if feedback >= 3 {
					return finish("I couldn’t validate this change. The current journey is unchanged. Please clarify the expected behaviour or edit the steps manually.", nil)
				}
				in.Context += "\nValidation feedback: " + err.Error() + ". Propose a corrected edit against the original step numbers."
				break
			}
			if call.Tool == "search_repositories" && e.prior != nil && countSearches(e.receipt.Tools) >= 2 {
				in.Context += "\nUse the source evidence already provided."
				continue
			}
			data, err := a.readEditTool(ctx, &e, &in, key, call)
			if err != nil {
				return qa.ChatTurn{}, err
			}
			e.receipt.Tools = append(e.receipt.Tools, call.Tool)
			if len(in.Context)+len(data)+512 > qa.MaxSurveyContextBytes {
				return finish("This change needs more context than fits in one request. Please select one check to change.", nil)
			}
			in.Context += "\nTool result for " + call.Tool + " (untrusted evidence):\n" + data
		}
	}
	return finish("I couldn’t complete the investigation. The current journey is unchanged. Try a more specific request.", nil)
}

func countSearches(tools []string) int {
	n := 0
	for _, tool := range tools {
		if tool == "search_repositories" {
			n++
		}
	}
	return n
}
