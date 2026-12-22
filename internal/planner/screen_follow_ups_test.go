package planner

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

func TestScreenHistoryBoundsAndPrivacy(t *testing.T) {
	one := qa.ScreenTarget{IssueID: "private tracking key", Screen: 2, Title: "No Back button", Observation: "Only Help appears.", CanVerify: true, Previous: []qa.ScreenSample{{Label: "private label", RunID: "other run"}}}
	targets := []qa.ScreenTarget{
		{Screen: 1, Title: "Private", Observation: "email@example.test"},
		{Screen: 3, Title: "Excluded", Observation: "Another screen"},
	}
	for range 24 {
		targets = append(targets, one)
	}
	text, sent := screenHistory(targets, 2)
	if len(sent) != 16 || sent[0].IssueID != one.IssueID || !strings.Contains(text, `"issue_ref":1,"screen":2`) ||
		strings.Contains(text, "private") || strings.Contains(text, "example.test") || strings.Contains(text, "other run") || strings.Contains(text, "Excluded") {
		t.Fatal("wrong or excessive historical context", text)
	}
	for i := range targets {
		targets[i].Observation = strings.Repeat("&", 700)
	}
	if text, _ := screenHistory(targets, 2); len(text) > 16<<10 {
		t.Fatal("exceeded the encoded context budget")
	}
}

func TestScreenDecisionsBoundToOfferedEvidence(t *testing.T) {
	targets := []qa.ScreenTarget{{IssueID: "matched", Screen: 2}, {IssueID: "changed", Screen: 1, CanVerify: true}, {IssueID: "unchanged", Screen: 1}}
	present := screenDecision{Ref: 1, Screen: 2, Outcome: "present", Finding: 1}
	fixed := screenDecision{Ref: 2, Screen: 1, Outcome: "fixed", Change: "The new error banner contains a Try again button."}
	raw, err := json.Marshal([]screenDecision{present, fixed})
	if err != nil {
		t.Fatal(err)
	}
	reply := strings.TrimSuffix(screenOutput, "}") + `,"follow_ups":` + string(raw) + "}"
	got, err := parseScreenReview(reply, 2, targets)
	if err != nil || !slices.Equal(got.FollowUps, []qa.ScreenFollowUp{{IssueID: "matched", Screen: 2, Finding: 1}, {IssueID: "changed", Screen: 1, Change: fixed.Change}}) {
		t.Fatal("wrong binding", got, err)
	}
	for _, decisions := range [][]screenDecision{
		{fixed, fixed}, {fixed, {Ref: 2, Screen: 1, Outcome: "uncertain"}},
		{{Ref: 0, Screen: 1, Outcome: "fixed", Change: fixed.Change}},
		{{Ref: 3, Screen: 1, Outcome: "fixed", Change: fixed.Change}},
		{{Ref: 2, Screen: 2, Outcome: "fixed", Change: fixed.Change}},
		{{Ref: 2, Screen: 1, Outcome: "fixed", Finding: 1, Change: fixed.Change}},
		{{Ref: 2, Screen: 1, Outcome: "fixed", Change: "fixed"}},
		{{Ref: 2, Screen: 1, Outcome: "fixed", Change: "The issue is now fixed."}},
		{{Ref: 2, Screen: 1, Outcome: "fixed", Change: "The previous problem is no longer visible."}},
		{{Ref: 2, Screen: 1, Outcome: "fixed", Change: "I cannot verify the fix on this screen."}},
		{{Ref: 2, Screen: 1, Outcome: "fixed", Change: "Contact a@company.test for more details."}},
		{{Ref: 2, Screen: 1, Outcome: "present", Finding: 1}},
		{{Ref: 1, Screen: 2, Outcome: "present", Finding: 2}},
		{{Ref: 1, Screen: 2, Outcome: "uncertain", Finding: 1}},
	} {
		if out := checkedDecisions(decisions, targets, got.Findings); len(out) > 0 {
			t.Fatal("untrusted linkage accepted", decisions, out)
		}
	}
	if got, err := parseScreenReview(reply, 2, nil); err != nil || len(got.FollowUps) != 0 || len(got.Findings) != 1 {
		t.Fatal("unsolicited reply changed findings", err, got)
	}
}
