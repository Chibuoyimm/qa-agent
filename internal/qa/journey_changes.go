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
	FromActor string `json:"from_actor,omitempty"`
	ToActor   string `json:"to_actor,omitempty"`
	From      int    `json:"from,omitempty"`
	To        int    `json:"to,omitempty"`
	Before    *Step  `json:"before,omitempty"`
	After     *Step  `json:"after,omitempty"`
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

// The same assertion in a different actor's browser checks a different outcome.
func assertionActors(steps []Step) []string {
	actors := make([]string, len(steps))
	current := ""
	for i, step := range steps {
		if step.Action == "use_actor" && step.Value != nil {
			current = *step.Value
		}
		if strings.HasPrefix(step.Action, "assert_") {
			actors[i] = current
		}
	}
	return actors
}

// Align unchanged steps first. Within changed regions, prefer matching the
// same action, so adding one assertion never disguises removal of another.
func stepChanges(before, after []Step) []StepChange {
	n, m := len(before), len(after)
	oldActors, newActors := assertionActors(before), assertionActors(after)
	exact := n + m + 1
	weight := func(i, j int) int {
		if before[i].Action != after[j].Action {
			return 0
		}
		if oldActors[i] == newActors[j] && before[i].Equal(after[j]) {
			return exact
		}
		return 1
	}
	score := make([][]int, n+1)
	score[n] = make([]int, m+1)
	for i := n - 1; i >= 0; i-- {
		score[i] = make([]int, m+1)
		for j := m - 1; j >= 0; j-- {
			score[i][j] = max(score[i+1][j], score[i][j+1], weight(i, j)+score[i+1][j+1])
		}
	}
	changes := []StepChange{}
	i, j := 0, 0
	for i < n || j < m {
		var c StepChange
		switch {
		case i < n && j < m && weight(i, j) > 0 && score[i][j] == weight(i, j)+score[i+1][j+1]:
			if weight(i, j) == exact {
				i++
				j++
				continue
			}
			c.From, c.Before = i+1, &before[i]
			c.To, c.After = j+1, &after[j]
			if oldActors[i] != newActors[j] {
				c.FromActor, c.ToActor = oldActors[i], newActors[j]
			}
			i++
			j++
		case j == m || (i < n && score[i+1][j] >= score[i][j+1]):
			c.From, c.Before = i+1, &before[i]
			i++
		default:
			c.To, c.After = j+1, &after[j]
			j++
		}
		changes = append(changes, c)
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
			if _, duplicate := perStep[op.Step]; op.Step < 1 || op.Step > len(c.Steps) || duplicate {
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
