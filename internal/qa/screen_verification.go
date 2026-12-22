package qa

import (
	"slices"
	"strings"
)

// A failed-only retry can omit or renumber checks. Follow scenario IDs and
// one-based steps, including every occurrence of a shared screenshot.
func (run Run) priorityScreenSteps() map[string][]int {
	limits := make(map[string]int, len(run.Scenarios))
	for _, sc := range run.Scenarios {
		limits[sc.ID] = len(sc.Steps)
	}
	steps := make(map[string][]int)
	// Findings from several rechecks can compete for the same four slots.
	for _, priority := range []string{"high", "medium", "low"} {
		for _, issue := range run.ScreenIssues {
			if issue.Status == "fixed" || issue.Priority != priority {
				continue
			}
			for _, evidence := range issue.Evidence {
				for _, src := range evidence.Sources {
					id := src.ScenarioID
					if src.Step > 0 && src.Step <= limits[id] && !slices.Contains(steps[id], src.Step) {
						steps[id] = append(steps[id], src.Step)
					}
				}
			}
		}
	}
	return steps
}

// Targets stay local. The provider gets only a batch-local number, the
// corresponding image number and the text needed to compare that issue.
type ScreenTarget struct {
	IssueID     string
	Screen      int
	Title       string
	Observation string
	CanVerify   bool
	Previous    []ScreenSample
}

func (run Run) ScreenTargets(reviewID string, ids []string) []ScreenTarget {
	var targets []ScreenTarget
	sources := run.screenSources()
	for i, digest := range ids {
		current := ScreenSample{RunID: run.ID, ScreenID: digest, Sources: sources[digest]}
		for _, issue := range run.ScreenIssues {
			if issue.Status == "fixed" {
				continue
			}
			target := ScreenTarget{IssueID: issue.ID, Screen: i + 1, CanVerify: run.SourceRunID != "" && !issue.observed[digest]}
			for _, prior := range issue.Evidence {
				if prior.RunID == run.ID && prior.ReviewID == reviewID || !prior.overlaps(current) {
					continue
				}
				if target.Title == "" {
					target.Title, target.Observation = prior.Finding.Title, prior.Finding.Observation
				}
				if !current.canVerify(prior.ScreenSample) {
					target.CanVerify = false
				}
				target.Previous = append(target.Previous, prior.ScreenSample)
			}
			if len(target.Previous) != 0 {
				targets = append(targets, target)
			}
		}
	}
	return targets
}

func (s ScreenSample) PriorPaths() []string {
	var paths []string
	for _, src := range s.Sources {
		paths = append(paths, reviewScreenPath(s.RunID, src.ScenarioID, src.Step))
	}
	return paths
}

func (s ScreenSample) canVerify(prior ScreenSample) bool {
	if s.RunID == prior.RunID || s.ScreenID == prior.ScreenID {
		return false
	}
	matched := false
	for _, src := range s.Sources {
		if prior.includes(src) {
			if !src.passed {
				return false
			}
			matched = true
		}
	}
	return matched
}

// Every previously affected step must have a positive, non-conflicting
// comparison. This also covers shared captures which split on a recheck.
func (r ScreenReview) fixProof(issue ScreenIssue, samples map[int]ScreenSample) []ScreenProof {
	var proof []ScreenProof
	seen := make(map[int]bool)
	for _, link := range r.FollowUps {
		if link.IssueID != issue.ID {
			continue
		}
		sample, ok := samples[link.Screen]
		if !ok || issue.observed[sample.ScreenID] || seen[link.Screen] || link.Finding != 0 || strings.TrimSpace(link.Change) == "" {
			return nil
		}
		seen[link.Screen] = true
		proof = append(proof, ScreenProof{sample, link.Change})
	}
	for _, prior := range issue.Evidence {
		if len(prior.Sources) == 0 {
			return nil
		}
		for _, src := range prior.Sources {
			covered := false
			for _, current := range proof {
				if current.includes(src) && current.canVerify(prior.ScreenSample) {
					covered = true
					break
				}
			}
			if !covered {
				return nil
			}
		}
	}
	return proof
}
