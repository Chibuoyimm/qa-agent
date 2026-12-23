package qa

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
)

// ScreenIssue is the state at this report, separate from the immutable
// observations on each attempt. Only "fixed" is closed.
type ScreenIssue struct {
	ID        string           `json:"id"`
	Status    string           `json:"status"`
	Priority  string           `json:"priority"`
	FirstSeen time.Time        `json:"first_seen"`
	LastSeen  time.Time        `json:"last_seen"`
	Evidence  []ScreenEvidence `json:"evidence"`
	Proof     []ScreenProof    `json:"proof,omitempty"`
	observed  map[string]bool
}

type ScreenSource struct {
	ScenarioID string `json:"scenario_id"`
	Check      int    `json:"check"`
	Step       int    `json:"step"`
	Name       string `json:"name"`
	passed     bool
}

type ScreenSample struct {
	RunID      string         `json:"run_id"`
	ReviewID   string         `json:"review_id"`
	ScreenID   string         `json:"screen_id"`
	Screen     int            `json:"screen"`
	Label      string         `json:"label"`
	Batch      int            `json:"batch,omitempty"`
	ReviewedAt time.Time      `json:"reviewed_at"`
	Sources    []ScreenSource `json:"sources"`
}

type ScreenEvidence struct {
	ScreenSample
	Finding ScreenFinding `json:"finding"`
}

type ScreenProof struct {
	ScreenSample
	Change string `json:"change"`
}

// A positive sighting references a finding. A fix must instead describe
// a visible change. Uncertain or omitted comparisons have no effect.
type ScreenFollowUp struct {
	IssueID string `json:"issue_id"`
	Screen  int    `json:"screen"`
	Finding int    `json:"finding,omitempty"`
	Change  string `json:"change,omitempty"`
}

// Fetch missing ancestors in one query, including rechecks beyond the run
// list's page. Only explicit rechecks share frozen checks and step numbers.
func screenRunHistory(ctx context.Context, db screenReader, runs []Run, ids []string) (map[string]*Run, error) {
	byID := make(map[string]*Run, len(runs))
	for i := range runs {
		byID[runs[i].ID] = &runs[i]
	}
	var missing []string
	for _, run := range runs {
		if run.SourceRunID != "" && byID[run.SourceRunID] == nil {
			missing = append(missing, run.SourceRunID)
		}
	}
	if len(missing) == 0 {
		return byID, nil
	}
	rows, err := db.Query(ctx, `WITH RECURSIVE history(id,source_run_id) AS (
		SELECT id,source_run_id FROM runs WHERE project_id=$1 AND id=ANY($2)
		UNION
		SELECT r.id,r.source_run_id FROM runs r JOIN history h ON h.source_run_id=r.id WHERE r.project_id=$1
	) SELECT `+runColumns+` FROM runs WHERE id IN (SELECT id FROM history) AND NOT id=ANY($3)`, runs[0].ProjectID, missing, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		run, err := scanRun(rows)
		if err != nil {
			return nil, err
		}
		byID[run.ID] = &run
	}
	return byID, rows.Err()
}

func trackScreenIssues(run *Run, byID map[string]*Run) []ScreenIssue {
	var chain []*Run
	visited := make(map[string]bool)
	for r := run; r != nil && r.ProjectID == run.ProjectID && !visited[r.ID]; r = byID[r.SourceRunID] {
		chain = append(chain, r)
		visited[r.ID] = true
	}
	var issues []ScreenIssue
	for i := len(chain) - 1; i >= 0; i-- {
		r := chain[i]
		if len(r.ScreenReviews) == 0 {
			// A recheck with no review carries prior findings as unverified.
			if i == 0 {
				markUnverified(issues)
			}
			continue
		}
		sources := r.screenSources()
		for j := len(r.ScreenReviews) - 1; j >= 0; j-- {
			review := r.ScreenReviews[j]
			// Reviewing an old run later must not rewrite a subsequent report.
			if i > 0 && review.CreatedAt.After(chain[i-1].CreatedAt) {
				continue
			}
			issues = review.applyTo(issues, sources)
		}
	}
	return issues
}

func (run Run) screenSources() map[string][]ScreenSource {
	byID := make(map[string]ScenarioResult, len(run.Results))
	for _, result := range run.Results {
		byID[result.ScenarioID] = result
	}
	sources := make(map[string][]ScreenSource)
	for i, sc := range run.Scenarios {
		result := byID[sc.ID]
		for _, capture := range result.ReviewScreens {
			step := capture.Step
			passed := step > 0 && step <= len(result.StepResults) && result.StepResults[step-1].Status == "passed"
			sources[capture.SHA256] = append(sources[capture.SHA256], ScreenSource{
				ScenarioID: sc.ID, Check: i + 1, Step: step, Name: sc.Name, passed: passed,
			})
		}
	}
	return sources
}

func (r ScreenReview) samples(sources map[string][]ScreenSource) map[int]ScreenSample {
	out := make(map[int]ScreenSample)
	batches := r.screenBatches()
	for i, label := range r.ScreenLabels {
		if label == "" || i >= len(r.ScreenIDs) {
			continue
		}
		id := r.ScreenIDs[i]
		sample := ScreenSample{RunID: r.RunID, ReviewID: r.ID, ReviewedAt: r.CreatedAt, ScreenID: id, Screen: i + 1, Label: label, Sources: sources[id]}
		if len(batches) > 0 {
			sample.Batch = batches[i+1]
		}
		out[i+1] = sample
	}
	return out
}

func markUnverified(issues []ScreenIssue) {
	for i := range issues {
		if issues[i].Status != "fixed" {
			issues[i].Status = "unverified"
		}
	}
}

func (r ScreenReview) applyTo(issues []ScreenIssue, sources map[string][]ScreenSource) []ScreenIssue {
	previous := len(issues)
	markUnverified(issues)
	samples := r.samples(sources)
	groups := r.FindingGroups
	if len(groups) == 0 {
		for i := range r.Findings {
			groups = append(groups, []int{i + 1})
		}
	}
	for _, group := range groups {
		var examples []ScreenEvidence
		for _, n := range group {
			f := r.Findings[n-1]
			if sample, ok := samples[f.Screen]; ok {
				examples = append(examples, ScreenEvidence{sample, f})
			}
		}
		if len(examples) == 0 {
			continue
		}
		index := r.matchIssue(issues[:previous], group, examples)
		if index < 0 {
			index = len(issues)
			issues = append(issues, ScreenIssue{ID: fmt.Sprintf("%s/%s/%d", r.RunID, r.ID, slices.Min(group)),
				Status: "new", FirstSeen: r.CreatedAt, observed: make(map[string]bool)})
		} else if issues[index].Status == "fixed" {
			issues[index].Status = "reopened"
			issues[index].Proof = nil
		} else if issues[index].Status == "unverified" {
			issues[index].Status = "repeated"
		}
		issue := &issues[index]
		issue.LastSeen = r.CreatedAt
		for _, example := range slices.Backward(examples) {
			issue.record(example)
		}
	}
	// A later batch can still contradict an earlier one. Wait for the
	// complete review before applying any positive fix evidence.
	if r.Status == "completed" && len(r.FollowUps) > 0 {
		for i := range issues[:previous] {
			if issues[i].Status == "unverified" {
				if proof := r.fixProof(issues[i], samples); len(proof) > 0 {
					issues[i].Proof = proof
					issues[i].Status = "fixed"
				}
			}
		}
	}
	return issues
}

func (issue *ScreenIssue) record(next ScreenEvidence) {
	issue.observed[next.ScreenID] = true
	if issue.Priority == "" || next.Finding.Priority == "high" || issue.Priority == "low" {
		issue.Priority = next.Finding.Priority
	}
	// Keep the latest example for each affected step. One image may
	// represent several checks which diverge on the next deployment.
	remaining := issue.Evidence[:0]
	for _, old := range issue.Evidence {
		var unmatched []ScreenSource
		for _, src := range old.Sources {
			if !next.includes(src) {
				unmatched = append(unmatched, src)
			}
		}
		if len(unmatched) > 0 || (len(old.Sources) == 0 && old.ScreenID != next.ScreenID) {
			old.Sources = unmatched
			remaining = append(remaining, old)
		}
	}
	issue.Evidence = append([]ScreenEvidence{next}, remaining...)
}

func (s ScreenSample) includes(src ScreenSource) bool {
	for _, other := range s.Sources {
		if other.ScenarioID == src.ScenarioID && other.Step == src.Step {
			return true
		}
	}
	return false
}

func (s ScreenSample) overlaps(other ScreenSample) bool {
	// A shared screen can be sampled by a different check on the next
	// run. Unchanged pixels give context but can never prove a fix.
	if s.ScreenID != "" && s.ScreenID == other.ScreenID {
		return true
	}
	if s.RunID == other.RunID {
		return false
	}
	for _, src := range other.Sources {
		if s.includes(src) {
			return true
		}
	}
	return false
}

// Prefer an explicit link to the same screen or frozen step. For historical
// reviews use conservative wording matches, never the screen number alone.
func (r ScreenReview) matchIssue(issues []ScreenIssue, group []int, examples []ScreenEvidence) int {
	links := make(map[int]string)
	for _, link := range r.FollowUps {
		if link.Finding > 0 && slices.Contains(group, link.Finding) && r.Findings[link.Finding-1].Screen == link.Screen {
			links[link.Screen] = link.IssueID
		}
	}
	match := -1
	for i, issue := range issues {
		for _, old := range issue.Evidence {
			for _, next := range examples {
				if !old.overlaps(next.ScreenSample) {
					continue
				}
				if len(links) > 0 {
					if links[next.Screen] != issue.ID {
						continue
					}
				} else if !repeatedObservation(old, next) {
					continue
				}
				if match != -1 && match != i {
					return -1
				}
				match = i
			}
		}
	}
	return match
}

func repeatedObservation(a, b ScreenEvidence) bool {
	left, right := a.Finding, b.Finding
	if sameScreenIssue(left, right) {
		return true
	}
	if a.ScreenID == "" || a.ScreenID != b.ScreenID || left.Observation == "" || left.Title == "" {
		return false
	}
	overlap := wordOverlap(left.Observation, right.Observation)
	if overlap < .6 {
		return false
	}
	x, y := quotedUI.FindAllStringSubmatch(left.Observation, -1), quotedUI.FindAllStringSubmatch(right.Observation, -1)
	// Two descriptions of the same conflict can quote the labels in
	// opposite order, with sentence punctuation inside the quotes.
	if len(x) >= 2 && len(y) >= 2 && left.Category == right.Category && wordOverlap(left.Title, right.Title) >= .45 {
		labels := quotedLabels(x)
		if len(labels) >= 2 && slices.Equal(labels, quotedLabels(y)) {
			return true
		}
	}
	if overlap < .7 {
		return false
	}
	if strings.EqualFold(left.Title, right.Title) {
		// Two similar messages naming different controls can have exactly
		// the same title. Require at least one shared label when both quote UI.
		if len(x) == 0 || len(y) == 0 {
			return true
		}
		for _, a := range x {
			for _, b := range y {
				if strings.EqualFold(a[1], b[1]) {
					return true
				}
			}
		}
		return false
	}
	return left.Category == right.Category && wordOverlap(left.Title, right.Title) >= .3 && len(x) > 0 &&
		slices.EqualFunc(x, y, func(a, b []string) bool { return strings.EqualFold(a[1], b[1]) })
}

func quotedLabels(matches [][]string) []string {
	var labels []string
	for _, match := range matches {
		label := strings.Join(strings.Fields(strings.ToLower(match[1])), " ")
		if label = strings.TrimRight(label, ".,"); label != "" {
			labels = append(labels, label)
		}
	}
	slices.Sort(labels)
	return slices.Compact(labels)
}

func (run Run) screenIssueLines() []string {
	lines := []string{""}
	fixed := 0
	states := map[string]string{"new": "New", "repeated": "Seen again", "unverified": "Still open · awaiting verification", "reopened": "Reopened"}
	for _, issue := range run.ScreenIssues {
		example := issue.Evidence[0]
		if issue.Status == "fixed" {
			fixed++
			lines = append(lines, fmt.Sprintf("• Verified fixed · %s — %s", example.Finding.Title, issue.Proof[0].Change))
			continue
		}
		state := states[issue.Status]
		var screens []string
		for _, e := range issue.Evidence {
			if e.RunID == example.RunID && e.ReviewID == example.ReviewID {
				screens = append(screens, strconv.Itoa(e.Screen))
			}
		}
		unit := "Screen"
		if len(screens) > 1 {
			unit = "Screens"
		}
		location := unit + " " + strings.Join(screens, ", ")
		if example.RunID != run.ID || len(run.ScreenReviews) == 0 || example.ReviewID != run.ScreenReviews[0].ID {
			location = "Earlier review · " + location
		}
		lines = append(lines, fmt.Sprintf("• %s · %s · %s — %s", state, location, example.Finding.Title, example.Finding.Suggestion))
	}
	lines[0] = fmt.Sprintf("Visual findings · %d open · %d verified fixed", len(run.ScreenIssues)-fixed, fixed)
	return lines
}
