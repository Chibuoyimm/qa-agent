package qa

import (
	"fmt"
	"slices"
	"strings"
)

// Key follows a check across versions. ID identifies the exact approved definition
// used in a run and changes only when the check itself changes.
type JourneyCheck struct {
	Key string `json:"key"`
	ID  string `json:"id,omitempty"`
	ScenarioInput
}

type StepChange struct {
	From   int   `json:"from,omitempty"`
	To     int   `json:"to,omitempty"`
	Before *Step `json:"before,omitempty"`
	After  *Step `json:"after,omitempty"`
}

type CheckChange struct {
	Key    string       `json:"key"`
	Change string       `json:"change"`
	Steps  []StepChange `json:"steps"`
}

type JourneyChanges struct {
	Checks            []CheckChange `json:"checks"`
	Unchanged         int           `json:"unchanged"`
	ChangedAssertions int           `json:"changed_assertions"`
	RemovedAssertions int           `json:"removed_assertions"`
}

func sameStep(a, b Step) bool {
	return (ScenarioInput{Steps: []Step{a}}).SameSteps(ScenarioInput{Steps: []Step{b}})
}

// Align unchanged steps before comparing replacements. Inserting a step near
// the beginning of a 200-step journey should produce one line in review.
func stepChanges(before, after []Step) []StepChange {
	n, m := len(before), len(after)
	common := make([][]int, n+1)
	for i := n; i >= 0; i-- {
		common[i] = make([]int, m+1)
		if i == n {
			continue
		}
		for j := m - 1; j >= 0; j-- {
			if sameStep(before[i], after[j]) {
				common[i][j] = 1 + common[i+1][j+1]
			} else {
				common[i][j] = max(common[i+1][j], common[i][j+1])
			}
		}
	}
	changes := []StepChange{}
	i, j := 0, 0
	for i < n || j < m {
		if i < n && j < m && sameStep(before[i], after[j]) {
			i++
			j++
			continue
		}
		start, end := i, j
		for (i < n || j < m) && !(i < n && j < m && sameStep(before[i], after[j])) {
			if j == m || (i < n && common[i+1][j] >= common[i][j+1]) {
				i++
			} else {
				j++
			}
		}
		for start < i || end < j {
			var c StepChange
			if start < i {
				c.From, c.Before = start+1, &before[start]
				start++
			}
			if end < j {
				c.To, c.After = end+1, &after[end]
				end++
			}
			changes = append(changes, c)
		}
	}
	return changes
}

func CompareJourneyChecks(before, after []JourneyCheck) JourneyChanges {
	diff := JourneyChanges{Checks: []CheckChange{}}
	for _, old := range before {
		index := slices.IndexFunc(after, func(c JourneyCheck) bool { return c.Key == old.Key })
		var next JourneyCheck
		kind := "removed"
		if index >= 0 {
			next = after[index]
			if old.Name == next.Name && old.Description == next.Description && old.ExpectedOutcome == next.ExpectedOutcome && old.SameSteps(next.ScenarioInput) {
				diff.Unchanged++
				continue
			}
			kind = "modified"
		}
		changes := stepChanges(old.Steps, next.Steps)
		for _, delta := range changes {
			if delta.Before != nil && strings.HasPrefix(delta.Before.Action, "assert_") {
				if delta.After == nil || !strings.HasPrefix(delta.After.Action, "assert_") {
					diff.RemovedAssertions++
				} else {
					diff.ChangedAssertions++
				}
			}
		}
		diff.Checks = append(diff.Checks, CheckChange{Key: old.Key, Change: kind, Steps: changes})
	}
	for _, next := range after {
		if !slices.ContainsFunc(before, func(c JourneyCheck) bool { return c.Key == next.Key }) {
			diff.Checks = append(diff.Checks, CheckChange{Key: next.Key, Change: "added", Steps: stepChanges(nil, next.Steps)})
		}
	}
	return diff
}

// Model edits refer to one immutable input, never to the result of a previous
// operation. Check and step numbers are 1-based within this particular draft.
type EditOperation struct {
	Op    string `json:"op"`
	Check int    `json:"check"`
	Step  int    `json:"step"`
	Text  string `json:"text"`
	Steps []Step `json:"steps"`
	Name  string `json:"name"`
}

func ApplyJourneyEdits(input []JourneyCheck, ops []EditOperation) ([]JourneyCheck, error) {
	if len(ops) == 0 || len(ops) > 100 {
		return nil, fmt.Errorf("%w: propose 1–100 changes", ErrInvalid)
	}
	result := make([]JourneyCheck, 0, len(input))
	byCheck := make(map[int][]EditOperation)
	for _, op := range ops {
		if op.Check < 0 || op.Check > len(input) || (op.Check == 0) != (op.Op == "add_check") || (op.Op != "add_check" && op.Name != "") {
			return nil, fmt.Errorf("%w: unknown check or operation", ErrInvalid)
		}
		byCheck[op.Check] = append(byCheck[op.Check], op)
	}
	for i, c := range input {
		actions := byCheck[i+1]
		if len(actions) == 1 && actions[0].Op == "remove_check" && actions[0].Step == 0 && len(actions[0].Steps) == 0 && actions[0].Text == "" {
			continue
		}
		perStep := map[int]EditOperation{}
		changedOutcome := false
		for _, op := range actions {
			if op.Op == "set_outcome" && !changedOutcome && op.Step == 0 && len(op.Steps) == 0 && op.Text != "" {
				c.ExpectedOutcome = op.Text
				changedOutcome = true
				continue
			}
			if op.Step < 1 || op.Step > len(c.Steps) || perStep[op.Step].Op != "" {
				return nil, fmt.Errorf("%w: ambiguous or invalid step in check %d", ErrInvalid, i+1)
			}
			perStep[op.Step] = op
		}
		var steps []Step
		for j, s := range c.Steps {
			op, found := perStep[j+1]
			switch {
			case !found:
				steps = append(steps, s)
			case op.Op == "set_value" && len(op.Steps) == 0 && s.Value != nil && s.SecretEnv == nil &&
				(strings.HasPrefix(s.Action, "assert_") || s.Action == "fill" || s.Action == "select_option"):
				s.Value = &op.Text
				steps = append(steps, s)
			case op.Op == "remove" && len(op.Steps) == 0 && op.Text == "":
				continue
			case (op.Op == "insert_before" || op.Op == "insert_after" || op.Op == "replace") && len(op.Steps) > 0 && op.Text == "":
				if op.Op == "insert_after" {
					steps = append(steps, s)
				}
				steps = append(steps, op.Steps...)
				if op.Op == "insert_before" {
					steps = append(steps, s)
				}
			default:
				return nil, fmt.Errorf("%w: invalid operation on check %d step %d", ErrInvalid, i+1, j+1)
			}
		}
		c.Steps = steps
		result = append(result, c)
	}
	for _, op := range byCheck[0] {
		if op.Step != 0 || op.Name == "" || op.Text == "" || len(op.Steps) == 0 {
			return nil, fmt.Errorf("%w: incomplete new check", ErrInvalid)
		}
		result = append(result, JourneyCheck{ScenarioInput: ScenarioInput{Name: op.Name, ExpectedOutcome: op.Text, Steps: op.Steps}})
	}
	return result, nil
}
