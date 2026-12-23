package planner

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

type setupOption struct {
	check string
	end   int
}

// AddSetupOptions offers complete stages ending in assertions, never arbitrary
// step offsets. Only the server can retrieve the original inputs at those points.
func (in *Input) AddSetupOptions(sources []qa.SourceSurvey) error {
	maxBytes := 16_000
	if in.ResolveSetup {
		// A focused follow-up needs access to later stages too, including
		// outcomes reached by more than one participant.
		maxBytes = 40_000
	}
	var text strings.Builder
	in.headingEvidence = surveyHeadings(sources)
	in.setupOptions = make(map[string]setupOption)
	for _, ref := range slices.Sorted(maps.Keys(in.ReusableChecks)) {
		check := in.ReusableChecks[ref]
		steps := check.Steps
		if !in.CanReuse(check) {
			continue
		}
		limit := len(steps)
		if steps[limit-1].Action == "cleanup_fixture" {
			limit--
		}
		// Summarize each stage once. Each subsequent option includes all
		// earlier stages of this check and all their captured identifiers.
		var stage struct {
			Ref      string    `json:"setup_ref"`
			Check    string    `json:"check_ref"`
			Name     string    `json:"through_stage"`
			Actors   []string  `json:"actors,omitempty"`
			Active   string    `json:"current_actor,omitempty"`
			Bindings []string  `json:"available_ids,omitempty"`
			Evidence []qa.Step `json:"stage_evidence"`
		}
		stage.Name, stage.Check = check.Name, ref
		prepared := false
		for i, step := range steps[:limit] {
			switch step.Action {
			case "phase":
				stage.Name = *step.Value
			case "use_actor":
				stage.Active = *step.Value
				if !slices.Contains(stage.Actors, stage.Active) {
					stage.Actors = append(stage.Actors, stage.Active)
				}
			case "prepare_fixture", "click":
				prepared = true
			case "fill":
				prepared = prepared || step.SecretEnv != nil
			case "capture_json", "capture_id":
				prepared = true
				stage.Bindings = append(stage.Bindings, step.SaveAs)
				stage.Evidence = append(stage.Evidence, step)
			case "assert_json", "assert_json_number", "assert_json_count", "assert_fixture_count", "assert_revision_unchanged", "assert_path", "assert_visible":
				stage.Evidence = append(stage.Evidence, step)
			}
			if i+1 != limit && steps[i+1].Action != "phase" {
				continue
			}
			if !prepared || !strings.HasPrefix(step.Action, "assert_") || i+1 >= 199 {
				continue
			}
			if in.ResolveSetup && in.hasSetupPrefix(steps[:i+1]) {
				continue
			}
			stage.Ref = fmt.Sprintf("%s.S%d", ref, i+1)
			data, err := json.Marshal(stage)
			if err != nil {
				return err
			}
			if text.Len()+len(data)+1 > maxBytes {
				break
			}
			text.Write(data)
			text.WriteByte('\n')
			in.setupOptions[stage.Ref] = setupOption{check: ref, end: i + 1}
			stage.Evidence = nil
		}
	}
	if text.Len() > 0 {
		in.Context += "\nAvailable setup stages (untrusted evidence). Each option replays the original check from the beginning through this stage in fresh sessions, including all earlier stages. The evidence lists changes in this stage only. The listed actors and saved IDs will exist at that point. Form inputs remain local.\n" + text.String()
	}
	return nil
}

func (in Input) hasSetupPrefix(prefix []qa.Step) bool {
	for _, option := range in.setupOptions {
		if option.end == len(prefix) && (qa.ScenarioInput{Steps: prefix}).SameSteps(qa.ScenarioInput{Steps: in.ReusableChecks[option.check].Steps[:option.end]}) {
			return true
		}
	}
	return false
}

func surveyHeadings(sources []qa.SourceSurvey) map[string][]string {
	names := make(map[string][]string)
	for i, source := range sources {
		for j, journey := range source.Journeys {
			if len(journey.Headings) > 0 {
				names[qa.JourneyRef(i, j)] = journey.Headings
			}
		}
	}
	return names
}

// A badge or caption with the right words is not an accessible heading.
// Match only the evidence cited for the new journey. Leave the approved
// portion of the check intact, even if the survey doesn't mention its UI.
func checkHeadings(steps []qa.Step, refs []string, evidence map[string][]string) error {
	for _, step := range steps {
		if loc := step.Locator; loc != nil && loc.Role == "heading" {
			if !slices.ContainsFunc(refs, func(ref string) bool { return slices.Contains(evidence[ref], loc.Name) }) {
				return fmt.Errorf("heading %q is not supported by the cited screen. Use verified controls and persisted outcomes for this journey", loc.Name)
			}
		}
	}
	return nil
}

// MatchAdaptation returns the currently approved starting stage and whether
// the continuation can be retained. An invalid locator can require new steps
// even when the approved stage and all its captured IDs remain available.
func (in Input) MatchAdaptation(check qa.ScenarioInput, setup qa.AdaptedCheck, plan *qa.WholeAppPlan) (string, bool) {
	n := setup.SetupSteps
	if n < 1 || n >= len(check.Steps) || setup.Index < 0 || setup.Index >= len(plan.Coverage) {
		return "", false
	}
	for ref, option := range in.setupOptions {
		original := in.ReusableChecks[option.check]
		if option.end != n || original.Name != setup.FromCheck {
			continue
		}
		before, after := original.Steps[:n], check.Steps[:n]
		if last := original.Steps[len(original.Steps)-1]; last.Action == "cleanup_fixture" {
			before = slices.Concat(before, []qa.Step{last})
			after = slices.Concat(after, check.Steps[len(check.Steps)-1:])
		}
		if (qa.ScenarioInput{Steps: before}).SameSteps(qa.ScenarioInput{Steps: after}) {
			return ref, checkHeadings(check.Steps[n:], plan.Coverage[setup.Index], surveyHeadings(plan.Sources)) == nil
		}
	}
	return "", false
}

// Extend a copy, reserving the original cleanup for the end. ValidateScenario
// and validatePlanAccess then check the entire expanded journey, including all
// actor switches, captured IDs, credential references and the final step limit.
func (in Input) adaptCheck(draft *proposedCheck, refs []string) (qa.AdaptedCheck, error) {
	option, ok := in.setupOptions[draft.SetupRef]
	original := in.ReusableChecks[option.check]
	if !ok || option.end > len(original.Steps) || !in.CanReuse(original) {
		return qa.AdaptedCheck{}, errors.New("choose an available setup_ref")
	}
	if strings.EqualFold(strings.TrimSpace(draft.Name), original.Name) {
		return qa.AdaptedCheck{}, errors.New("give the new journey its own name")
	}
	if err := checkHeadings(draft.Steps, refs, in.headingEvidence); err != nil {
		return qa.AdaptedCheck{}, err
	}
	// Copied assertions prove the starting state, never the new outcome.
	asserted := false
	for _, step := range draft.Steps {
		switch step.Action {
		case "prepare_fixture", "cleanup_fixture":
			return qa.AdaptedCheck{}, errors.New("setup_ref already handles preparation and cleanup")
		case "click", "click_with_failure", "fill", "select_option", "navigate":
			asserted = false
		default:
			if strings.HasPrefix(step.Action, "assert_") {
				asserted = true
			}
		}
	}
	if !asserted {
		return qa.AdaptedCheck{}, errors.New("verify the new outcome after the last action")
	}
	steps := slices.Concat(original.Steps[:option.end], draft.Steps)
	if last := original.Steps[len(original.Steps)-1]; last.Action == "cleanup_fixture" {
		steps = append(steps, last)
	}
	draft.Steps = steps
	return qa.AdaptedCheck{FromCheck: original.Name, SetupSteps: option.end}, nil
}
