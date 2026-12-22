package qa

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

// Unavailable files occupy a screen number but no place in a batch.
func (r ScreenReview) screenBatches() []int {
	batches := make([]int, len(r.ScreenLabels)+1)
	batch, used := 0, 0
	for i, label := range r.ScreenLabels {
		if label == "" {
			continue
		}
		if batch >= len(r.BatchSizes) {
			return nil
		}
		batches[i+1] = batch + 1
		used++
		if used == r.BatchSizes[batch] {
			batch++
			used = 0
		}
	}
	if batch != len(r.BatchSizes) || used != 0 {
		return nil
	}

	return batches
}

// Build a presentation index at read time. The stored findings and their
// original screen numbers remain intact, including in partial reviews.
func (r ScreenReview) groupFindings() [][]int {
	if len(r.BatchSizes) < 2 || len(r.Findings) < 2 {
		return nil
	}
	batches := r.screenBatches()
	var groups [][]int
	for i, finding := range r.Findings {
		if finding.Screen < 1 || finding.Screen >= len(batches) || batches[finding.Screen] == 0 {
			return nil
		}
		match := -1
		for j, group := range groups {
			last := r.Findings[group[len(group)-1]-1]
			if batches[last.Screen] >= batches[finding.Screen] {
				continue
			}
			if finding.SameAs != 0 {
				// A previous observation can already be grouped by wording.
				// A direct link to that example belongs in the same group.
				if slices.Contains(group, finding.SameAs) {
					match = j
					break
				}
				continue
			}
			if sameScreenIssue(r.Findings[group[0]-1], finding) {
				if match >= 0 {
					// Multiple possible matches. Keep the new evidence separate.
					match = -1
					break
				}
				match = j
			}
		}
		if match < 0 {
			groups = append(groups, []int{i + 1})
		} else {
			groups[match] = append(groups[match], i+1)
		}
	}
	if len(groups) == len(r.Findings) {
		return nil
	}
	// Promote the most urgent example only after resolving all references.
	rank := map[string]int{"high": 3, "medium": 2, "low": 1}
	for _, group := range groups {
		lead := 0
		for i, n := range group {
			if rank[r.Findings[n-1].Priority] > rank[r.Findings[group[lead]-1].Priority] {
				lead = i
			}
		}
		best := group[lead]
		copy(group[1:], group[:lead])
		group[0] = best
	}
	return groups
}

// Older reports have no explicit links. Accept an exact repeat, or near-
// identical observations naming the same quoted UI with similar titles.
// Titles or categories alone are too ambiguous to suppress a separate issue.
var quotedUI = regexp.MustCompile(`["“‘«]([^"“”‘’«»]+)["”’»]`)

func sameScreenIssue(a, b ScreenFinding) bool {
	if a.Category != b.Category || a.Title == "" || a.Observation == "" {
		return false
	}
	if strings.EqualFold(a.Title, b.Title) && strings.EqualFold(a.Observation, b.Observation) {
		return true
	}
	left, right := quotedUI.FindAllStringSubmatch(a.Observation, -1), quotedUI.FindAllStringSubmatch(b.Observation, -1)
	if len(left) != 1 || len(right) != 1 || !strings.EqualFold(left[0][1], right[0][1]) {
		return false
	}
	return wordOverlap(a.Title, b.Title) >= 0.6 && wordOverlap(a.Observation, b.Observation) >= 0.8
}

// Count shared words with multiplicity so a repeated word cannot match
// several different words in the other sentence.
func wordOverlap(a, b string) float64 {
	separator := func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsNumber(r) }
	left := strings.FieldsFunc(strings.ToLower(a), separator)
	right := strings.FieldsFunc(strings.ToLower(b), separator)
	if len(left) == 0 || len(right) == 0 {
		return 0
	}
	counts := make(map[string]int)
	for _, word := range left {
		counts[word]++
	}
	common := 0
	for _, word := range right {
		if counts[word] > 0 {
			counts[word]--
			common++
		}
	}
	return float64(2*common) / float64(len(left)+len(right))
}

func (r ScreenReview) findingLines() []string {
	var lines []string
	if len(r.FindingGroups) == 0 {
		for _, finding := range r.Findings {
			lines = append(lines, fmt.Sprintf("• Screen %d · %s — %s", finding.Screen, finding.Title, finding.Suggestion))
		}
		return lines
	}
	for _, group := range r.FindingGroups {
		lead := r.Findings[group[0]-1]
		screens := make([]string, len(group))
		for i, n := range group {
			screens[i] = strconv.Itoa(r.Findings[n-1].Screen)
		}
		unit := "Screen"
		if len(group) > 1 {
			unit = "Screens"
		}
		lines = append(lines, fmt.Sprintf("• %s %s · %s — %s", unit, strings.Join(screens, ", "), lead.Title, lead.Suggestion))
	}
	return lines
}
