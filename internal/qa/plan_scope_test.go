package qa

import "testing"

func TestSavedJourneyRunsSeparateCurrentResultsFromPriorPlans(t *testing.T) {
	run := Run{Scopes: []PlanScope{{TaskID: "orders", NeedsSetup: []string{"Cancel"}}},
		Scenarios: []Scenario{{TaskID: "orders", JourneyVersion: 1}}}
	if historicalPlanScopes(run) {
		t.Fatal("a run of one plan should show its remaining gaps")
	}
	run.SavedJourneyID = "checkout"
	if !historicalPlanScopes(run) {
		t.Fatal("a saved journey should not inherit unrelated gaps from its original plan")
	}
	run.SavedJourneyID = ""
	run.Scenarios = append(run.Scenarios, Scenario{JourneyVersion: 2})
	if !historicalPlanScopes(run) {
		t.Fatal("a separately edited check can cover an earlier omission")
	}
	run.Scenarios[1] = Scenario{TaskID: "returns", JourneyVersion: 1}
	run.Scopes = append(run.Scopes, PlanScope{TaskID: "returns"})
	if !historicalPlanScopes(run) {
		t.Fatal("mixed suites must preserve plan context separately")
	}
}
