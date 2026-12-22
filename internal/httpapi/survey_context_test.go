package httpapi

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

func TestDraftAlertCorrectionRequiresExactMessageAndMatchingFile(t *testing.T) {
	const message = "This link has expired"
	earlier := []qa.SourceSurvey{{Journeys: []qa.InferredJourney{
		{Name: "Expired invite", Evidence: "The page displays " + message, Paths: []string{"invite.tsx"}},
	}}}
	step := qa.Step{Action: "assert_visible", Locator: &qa.ElementLocator{Role: "heading", Name: message}}
	original := qa.ScenarioInput{Steps: []qa.Step{step}}
	for _, tc := range []struct {
		name                           string
		path                           string
		alert                          string
		alsoHeading, approved, correct bool
	}{
		{"unreviewed message", "invite.tsx", message, false, false, true},
		{"approved", "invite.tsx", message, false, true, false},
		{"different file", "promo.tsx", message, false, false, false},
		{"different text", "invite.tsx", "Link expired", false, false, false},
		{"real heading", "invite.tsx", message, true, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			observed := qa.InferredJourney{Paths: []string{tc.path}, Alerts: []string{tc.alert}}
			if tc.alsoHeading {
				observed.Headings = []string{message}
			}
			current := []qa.SourceSurvey{{Journeys: []qa.InferredJourney{observed}}}
			kept := planner.KeptCheck{Check: original}
			kept.Check.Approved = tc.approved
			if err := keepDraftEvidence(&kept, current, earlier, "R1.J1"); err != nil {
				t.Fatal(err)
			}
			got := kept.Check.Steps[0]
			if original.Steps[0] != step || kept.AdjustedAlert != tc.correct || !slices.Contains(kept.Refs, "R1.J2") {
				t.Fatal("changed an original or lost its citation")
			}
			if !tc.correct && got != step {
				t.Fatal("changed a protected or unrelated assertion")
			}
			if tc.correct && (got.Action != "assert_alert" || got.Value == nil || *got.Value != message || got.Locator != nil || !slices.Contains(kept.Refs, "R1.J1")) {
				t.Fatal("lost the exact alert message or its current evidence")
			}
		})
	}
}

func TestSurveyContextIncludesLateJourneys(t *testing.T) {
	sources := make([]qa.SourceSurvey, 2)
	for i := range sources {
		for j := 0; j < 200; j++ {
			sources[i].Journeys = append(sources[i].Journeys, qa.InferredJourney{Name: fmt.Sprintf("Checkout %d", j), Evidence: "Open checkout " + strings.Repeat("界", 900) + " expect receipt"})
		}
	}
	text, refs, err := wholeAppContext("Inspect shopping", sources, nil)
	if err != nil || len(refs) != 400 || !refs["R2.J200"] || len(text) > qa.MaxSurveyContextBytes || !utf8.ValidString(text) || strings.Count(text, "expect receipt") != 400 {
		t.Fatalf("invalid synthesis: %v, %d references, %d bytes", err, len(refs), len(text))
	}
	sources[1].Journeys[199].Evidence = strings.Repeat("界", 350) + "Submit replacement order" + strings.Repeat("界", 350)
	cited := []qa.SetupJourney{{SourceRefs: []string{"R2.J200", "R1.J5"}}}
	text, refs, err = wholeAppContext("Inspect shopping", sources, cited)
	if err != nil || len(refs) != 400 || !utf8.ValidString(text) || len(text) > qa.MaxSurveyContextBytes ||
		strings.Count(text, "Submit replacement order") != 1 || strings.Count(text, "R2.J200 ") != 1 {
		t.Fatal("lost or duplicated the submission control while repairing the earlier journey", err)
	}
}
