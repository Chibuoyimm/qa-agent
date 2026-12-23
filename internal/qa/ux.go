package qa

import "fmt"

// UXNote describes a rendered error at a one-based browser step. Keep the
// contract closed to arbitrary page text. Notes never decide the release gate.
type UXNote struct {
	Step  int    `json:"step"`
	Kind  string `json:"kind"`
	Limit int    `json:"limit,omitempty"`
}

func validateUXNotes(notes []UXNote, steps []ExecutionStepResult) error {
	if len(notes) > 8 {
		return fmt.Errorf("%w: too many UX notes for one check", ErrInvalid)
	}
	for i, note := range notes {
		if note.Step < 1 || note.Step > len(steps) {
			return fmt.Errorf("%w: UX note requires a recorded step", ErrInvalid)
		}
		step := steps[note.Step-1]
		if step.Status != "passed" && step.Status != "failed" {
			return fmt.Errorf("%w: UX note requires a completed browser action", ErrInvalid)
		}
		switch step.Action {
		case "click", "click_with_failure", "assert_print", "assert_page_text", "assert_page_text_absent", "assert_visible", "assert_text", "assert_invalid", "assert_control_state", "assert_input_limit", "assert_metric", "assert_text_count", "assert_option_unavailable", "assert_alert", "assert_path", "assert_link_path", "assert_absent":
		default:
			return fmt.Errorf("%w: unsupported browser step for a UX note", ErrInvalid)
		}
		switch note.Kind {
		case "technical_min_length", "technical_max_length":
			if note.Limit < 1 || note.Limit > 999999 {
				return fmt.Errorf("%w: invalid character limit in UX note", ErrInvalid)
			}
		case "technical_type", "exception", "raw_error":
			if note.Limit != 0 {
				return fmt.Errorf("%w: unexpected character limit in UX note", ErrInvalid)
			}
		default:
			return fmt.Errorf("%w: unsupported UX note", ErrInvalid)
		}
		for _, prior := range notes[:i] {
			if note.Kind == prior.Kind && note.Limit == prior.Limit {
				return fmt.Errorf("%w: duplicate UX note", ErrInvalid)
			}
		}
	}
	return nil
}

func (note UXNote) summary() string {
	unit := "characters"
	if note.Limit == 1 {
		unit = "character"
	}
	switch note.Kind {
	case "technical_max_length":
		return fmt.Sprintf("The error uses developer terms. Try “Use %d %s or fewer.”", note.Limit, unit)
	case "technical_min_length":
		return fmt.Sprintf("The error uses developer terms. Try “Use at least %d %s.”", note.Limit, unit)
	case "technical_type":
		return "The error shows internal data types. Tell people what to enter."
	case "exception":
		return "The error shows debugging details. Explain what went wrong and what to do next."
	case "raw_error":
		return "The app displays raw error data. Replace it with a message people can act on."
	default:
		return "Review the error message in Results."
	}
}
