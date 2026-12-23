package qa

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

var bindingName = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
var bindingToken = regexp.MustCompile(`\{\{([a-z][a-z0-9_]{0,39})\}\}`)
var arraySize = regexp.MustCompile(`^(0|[1-9][0-9]{0,4})$`)
var revisionPointer = regexp.MustCompile(`/(updated_at|updatedAt|modified_at|modifiedAt|revision|version)$`)

func IsJourney(steps []Step) bool {
	for _, step := range steps {
		if step.Action == "phase" || step.Action == "use_actor" || step.Action == "prepare_fixture" {
			return true
		}
	}
	return false
}

func validPointer(pointer string) bool {
	if pointer == "" || len(pointer) > 300 || !strings.HasPrefix(pointer, "/") {
		return false
	}
	for _, part := range strings.Split(pointer[1:], "/") {
		for i := 0; i < len(part); i++ {
			if part[i] == '~' {
				if i+1 == len(part) || (part[i+1] != '0' && part[i+1] != '1') {
					return false
				}
				i++
			}
		}
	}
	return validObservationText(pointer, 300)
}
func identifierPointer(pointer string) bool {
	part := pointer[strings.LastIndex(pointer, "/")+1:]
	return part == "id" || strings.HasSuffix(part, "_id")
}
func safeStepPath(value string) bool {
	return len(value) > 0 && len(value) <= 2048 && strings.HasPrefix(value, "/") && !strings.HasPrefix(value, "//") && !strings.ContainsAny(value, "?#\\\r\n\t ") && !strings.Contains(value, "..")
}
func scalarTargetOnly(s Step) bool { return s.TestID == "" && s.Locator == nil && s.SecretEnv == nil }

func validCountPath(path string) bool {
	return strings.HasPrefix(path, "/") && bindingName.MatchString(path[1:])
}

func validateJourneyStep(s Step) error {
	switch s.Action {
	case "assert_fixture_count":
		if !scalarTargetOnly(s) || !validCountPath(s.Path) || s.Value == nil || !arraySize.MatchString(*s.Value) || s.SaveAs != "" || s.JSONPointer != "" || s.ValueRef != "" {
			return errors.New("an account count requires a named count and a fixed whole number from 0 to 99999")
		}
	case "phase", "use_actor", "prepare_fixture", "advance_fixture", "cleanup_fixture":
		if !scalarTargetOnly(s) || s.Path != "" || s.Value == nil || strings.TrimSpace(*s.Value) == "" || len(*s.Value) > 200 || s.SaveAs != "" || s.JSONPointer != "" || s.ValueRef != "" {
			return errors.New("journey control requires only its name in value")
		}
		if s.Action != "phase" && !bindingName.MatchString(*s.Value) {
			return errors.New("actor and fixture names must be simple identifiers")
		}
	case "capture_id":
		if !scalarTargetOnly(s) || !safeStepPath(s.Path) || !strings.HasSuffix(s.Path, "/") || s.Value != nil || !bindingName.MatchString(s.SaveAs) || s.JSONPointer != "" || s.ValueRef != "" {
			return errors.New("capture_id requires a same-origin path prefix and save_as")
		}
	case "capture_json", "assert_json", "assert_json_number", "assert_json_count", "remember_revision", "assert_revision_unchanged":
		if !scalarTargetOnly(s) || !safeStepPath(s.Path) || !validPointer(s.JSONPointer) {
			return errors.New("JSON reads require a same-origin path and JSON pointer")
		}
		if s.Action == "capture_json" {
			if s.Value != nil || s.ValueRef != "" || !bindingName.MatchString(s.SaveAs) || !identifierPointer(s.JSONPointer) {
				return errors.New("capture_json saves only an identifier field")
			}
			return nil
		}
		if s.Action == "remember_revision" || s.Action == "assert_revision_unchanged" {
			if s.Value != nil || s.ValueRef != "" || s.SaveAs != "" || !revisionPointer.MatchString(s.JSONPointer) {
				return errors.New("a revision comparison needs only a path and a version or update timestamp field")
			}
			return nil
		}
		if s.SaveAs != "" || (s.Value == nil) == (s.ValueRef == "") {
			return errors.New("JSON assertion requires exactly one expected value")
		}
		if s.Value != nil && len(*s.Value) > 4000 {
			return errors.New("JSON expectation exceeds its size limit")
		}
		if s.ValueRef != "" && (!bindingName.MatchString(s.ValueRef) || !identifierPointer(s.JSONPointer)) {
			return errors.New("only identifier expectations may use a reference")
		}
		if s.Action == "assert_json_number" && (s.Value == nil || !decimalLiteral.MatchString(*s.Value)) {
			return errors.New("numeric assertions require a fixed decimal expectation")
		}
		if s.Action == "assert_json_count" && (s.Value == nil || !arraySize.MatchString(*s.Value)) {
			return errors.New("a list count requires a fixed whole number from 0 to 99999")
		}
	case "assert_path", "assert_link_path":
		if !scalarTargetOnly(s) || !safeStepPath(s.Path) || s.Value != nil || s.SaveAs != "" || s.JSONPointer != "" || s.ValueRef != "" {
			return errors.New("a page or link assertion requires only a same-origin path")
		}
	default:
		return errors.New("unsupported journey action")
	}
	return nil
}

var decimalLiteral = regexp.MustCompile(`^[+-]?[0-9]{1,100}(\.[0-9]{1,100})?$`)

func fixtureBinding(key string) bool {
	return strings.HasPrefix(key, "fixture_") && len(key) > len("fixture_") && bindingName.MatchString(key)
}

func fixtureReferences(step Step) []string {
	var refs []string
	if fixtureBinding(step.ValueRef) {
		refs = append(refs, step.ValueRef)
	}
	value := step.Path
	if step.Action == "fill" && step.Value != nil {
		value = *step.Value
	}
	for _, match := range bindingToken.FindAllStringSubmatch(value, -1) {
		if fixtureBinding(match[1]) {
			refs = append(refs, match[1])
		}
	}
	return refs
}

// Bindings are declared in plan order and cannot change approved business values.
func validateBindings(steps []Step) error {
	known := map[string]bool{"run_id": true}
	actors := map[string]bool{}
	// Keep versions separate from IDs. They can only be compared once,
	// by the same actor reading the exact same field after an interaction.
	type record struct{ actor, path, pointer string }
	revisions := map[record]int{}
	actor, interaction := "default", -1
	fixture := ""
	advanced := false
	for i, step := range steps {
		if step.Action == "advance_fixture" {
			if fixture == "" || advanced {
				return errors.New("advance temporary accounts only once after preparation")
			}
			if !slices.ContainsFunc(steps[i+1:], func(s Step) bool { return strings.HasPrefix(s.Action, "assert_") }) {
				return errors.New("verify a result after advancing temporary accounts")
			}
			advanced = true
		}
		if step.Action == "assert_fixture_count" && fixture == "" {
			return errors.New("a temporary record count needs a prepared account profile")
		}
		if step.Locator != nil && step.Locator.WithinAccount != "" && fixture == "" {
			return errors.New("an account row needs an approved account profile")
		}
		if fixture != "" {
			if fixtureBinding(step.SaveAs) {
				return errors.New("fixture identifiers are read-only")
			}
			for _, key := range fixtureReferences(step) {
				known[key] = true
			}
		}
		values := []string{step.Path}
		if step.Action == "fill" && step.Value != nil {
			values = append(values, *step.Value)
		}
		for _, value := range values {
			for _, match := range bindingToken.FindAllStringSubmatch(value, -1) {
				if !known[match[1]] {
					return fmt.Errorf("step %d references an unknown identifier", i+1)
				}
			}
			stripped := bindingToken.ReplaceAllString(value, "")
			if strings.Contains(stripped, "{{") || strings.Contains(stripped, "}}") {
				return fmt.Errorf("step %d has a malformed binding", i+1)
			}
		}
		if step.ValueRef != "" && !known[step.ValueRef] {
			return fmt.Errorf("step %d references an unknown identifier", i+1)
		}
		if step.SaveAs != "" {
			if known[step.SaveAs] {
				return errors.New("bindings cannot be overwritten")
			}
			known[step.SaveAs] = true
		}
		if step.Action == "use_actor" {
			actor = *step.Value
			actors[*step.Value] = true
			if len(actors) > 5 {
				return errors.New("a journey supports at most five actors")
			}
		}
		switch step.Action {
		case "click", "click_with_failure", "assert_print", "select_option", "fill", "advance_fixture":
			interaction = i
		case "remember_revision", "assert_revision_unchanged":
			key := record{actor, step.Path, step.JSONPointer}
			start, exists := revisions[key]
			if step.Action == "remember_revision" {
				if exists {
					return errors.New("check a record version before replacing it")
				}
				revisions[key] = i
			} else {
				if !exists || interaction <= start {
					return errors.New("compare the same participant’s saved version after an interaction")
				}
				delete(revisions, key)
			}
		}
		if step.Action == "prepare_fixture" {
			if i != 0 {
				return errors.New("prepare_fixture must be the first step")
			}
			fixture = *step.Value
		}
		if step.Action == "cleanup_fixture" {
			if i != len(steps)-1 || fixture == "" || *step.Value != fixture {
				return errors.New("cleanup_fixture must close its prepared fixture as the last step")
			}
		}
	}
	if fixture != "" && steps[len(steps)-1].Action != "cleanup_fixture" {
		return errors.New("a prepared fixture requires an approved cleanup step")
	}
	if len(revisions) != 0 {
		return errors.New("a remembered revision needs a matching comparison")
	}
	return nil
}

func ValidateAccessSteps(steps []Step) error {
	for _, step := range steps {
		switch step.Action {
		case "navigate", "fill", "click", "assert_text", "assert_visible":
		default:
			return fmt.Errorf("%w: choose a dedicated sign-in check instead of a complete journey", ErrInvalid)
		}
	}
	return nil
}
