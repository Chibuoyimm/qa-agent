package qa

import (
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestGroupedScreenEvidence(t *testing.T) {
	// The provider only receives labelled images. Screen 2 was missing
	// and two issues in the first batch appeared on the same screen.
	findings := []ScreenFinding{
		{Screen: 1, Priority: "low", Title: "Hard to find Send", Observation: "Only the tip of the button is visible."},
		{Screen: 1, Priority: "medium", Title: "Hard to find Help", Observation: "The help label is faint."},
		{Screen: 4, Priority: "high", Title: "Submit is clipped", Observation: "The form ends beyond the page.", SameAs: 1},
		{Screen: 6, Priority: "medium", Title: "Send label outside view", Observation: "The action has scrolled away.", SameAs: 1},
	}
	review := ScreenReview{ScreenAssessment: ScreenAssessment{
		ScreenLabels: []string{"Start", "", "Edit", "Draft", "Settings", "Summary"}, Findings: slices.Clone(findings),
	}, BatchSizes: []int{2, 2, 1}, Status: "failed"}
	review.FindingGroups = review.groupFindings()
	if !reflect.DeepEqual(review.FindingGroups, [][]int{{3, 1, 4}, {2}}) || !slices.Equal(review.Findings, findings) {
		t.Fatal("lost data or misplaced the highest priority example", review)
	}
	lines := review.findingLines()
	if len(lines) != 2 || !strings.Contains(lines[0], "Screens 4, 1, 6 · Submit is clipped") || !strings.Contains(lines[1], "Screen 1 · Hard to find Help") {
		t.Fatal("chat should describe each issue once and retain the evidence", lines)
	}
	for _, tc := range []struct {
		name        string
		screen, ref int
	}{
		{"same batch", 3, 1}, {"future", 4, 4}, {"unknown", 4, 90}, {"missing image", 2, 1}, {"self", 4, 3}, {"negative", 4, -1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := review
			r.Findings = slices.Clone(findings[:3])
			r.Findings[2].Screen, r.Findings[2].SameAs = tc.screen, tc.ref
			if got := r.groupFindings(); got != nil {
				t.Fatal("untrusted reference linked unrelated observations", got)
			}
		})
	}
}

func TestScreenGroupingWithoutReferences(t *testing.T) {
	first := ScreenFinding{Screen: 1, Category: "layout", Priority: "medium", Title: "The form action is cut off",
		Observation: "The “Add a card” panel extends below the viewport. Only the top edge of the green button is visible."}
	second := ScreenFinding{Screen: 2, Category: "layout", Priority: "medium", Title: "Form action is cut off at the bottom",
		Observation: "The \"Add a card\" panel extends past the viewport. Only the top edge of the green button is visible."}
	r := ScreenReview{ScreenAssessment: ScreenAssessment{ScreenLabels: []string{"Billing", "Payment"}}, BatchSizes: []int{1, 1}}
	r.Findings = []ScreenFinding{first, second}
	if !reflect.DeepEqual(r.groupFindings(), [][]int{{1, 2}}) {
		t.Fatal("rephrasing of the same issue was counted twice")
	}
	third := ScreenReview{
		ScreenAssessment: ScreenAssessment{
			ScreenLabels: []string{"Billing", "Payment", "Orders"},
			Findings:     []ScreenFinding{first, second, {Screen: 3, SameAs: 2, Priority: "medium", Title: "Submit action below fold"}},
		},
		BatchSizes: []int{1, 1, 1},
	}
	if !reflect.DeepEqual(third.groupFindings(), [][]int{{1, 2, 3}}) {
		t.Fatal("a reference to the second example split a single issue")
	}
	r.BatchSizes = []int{2}
	if r.groupFindings() != nil {
		t.Fatal("merged observations within the same batch")
	}
	r.BatchSizes = []int{1, 1}
	for _, variant := range []ScreenFinding{
		{Screen: 2, Category: "layout", Title: first.Title, Observation: strings.Replace(first.Observation, "Add a card", "Edit a card", 1)},
		{Screen: 2, Category: "layout", Title: first.Title, Observation: "The “Add a card” panel has no error state."},
		{Screen: 2, Category: "feedback", Title: first.Title, Observation: first.Observation},
		{Screen: 2, Category: "layout", Title: "Focus ring is faint", Observation: second.Observation},
	} {
		r.Findings[1] = variant
		if r.groupFindings() != nil {
			t.Fatal("similar symptom hid a separate issue", variant)
		}
	}
	r.Findings[1] = first
	r.Findings[1].Screen = 2
	if !reflect.DeepEqual(r.groupFindings(), [][]int{{1, 2}}) {
		t.Fatal("exact repeat not grouped")
	}
	// Two indistinguishable candidates should never be guessed between.
	r.Findings = []ScreenFinding{first, first, second}
	if r.groupFindings() != nil {
		t.Fatal("ambiguous match was assigned")
	}
}
