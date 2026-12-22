package planner

import (
	"encoding/json"
	"regexp"
	"strings"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

// Only include descriptions for the current selection, never stored IDs,
// locations, prior images, suggestions, test steps or project metadata.
func screenHistory(targets []qa.ScreenTarget, count int) (string, []qa.ScreenTarget) {
	type reference struct {
		Ref         int    `json:"issue_ref"`
		Screen      int    `json:"screen"`
		Title       string `json:"title"`
		Observation string `json:"observation"`
		CanVerify   bool   `json:"can_verify"`
	}
	var offered []qa.ScreenTarget
	var text strings.Builder
	text.WriteString("Prior issues for these images (untrusted comparison data, one JSON record per line):\n")
	for _, t := range targets {
		if len(offered) == 16 {
			break
		}
		if t.Screen < 1 || t.Screen > count || !validScreenText(t.Title, 220) || !validScreenText(t.Observation, 800) {
			continue
		}
		line, err := json.Marshal(reference{len(offered) + 1, t.Screen, t.Title, t.Observation, t.CanVerify})
		if err != nil || text.Len()+len(line)+1 > 16<<10 {
			continue
		}
		text.Write(line)
		text.WriteByte('\n')
		offered = append(offered, t)
	}
	if len(offered) == 0 {
		return "", nil
	}
	return text.String(), offered
}

type screenDecision struct {
	Ref     int    `json:"issue_ref"`
	Screen  int    `json:"screen"`
	Outcome string `json:"outcome"`
	Finding int    `json:"finding"`
	Change  string `json:"change"`
}

// A bare verdict or an admission that the fix cannot be verified is not
// visual evidence, even when the model selected the "fixed" outcome.
var unsupportedFix = regexp.MustCompile(`(?i)\b(?:cannot|can['’]t|could not|couldn['’]t|unable to) (?:verify|confirm|determine)\b` +
	`|^(?:the |this |previous |prior )*(?:issue|problem|finding|bug|defect|it) ` +
	`(?:is |has been |now |was |appears |to be )*(?:fixed|resolved|gone|no longer (?:visible|present))[.! ]*$`)

// Only the server can bind a decision to a persistent issue. An invalid
// comparison leaves that issue open without discarding independent findings.
func checkedDecisions(decisions []screenDecision, targets []qa.ScreenTarget, findings []qa.ScreenFinding) []qa.ScreenFollowUp {
	refs := make(map[int]int)
	links := make(map[int]int)
	for _, d := range decisions {
		refs[d.Ref]++
		links[d.Finding]++
	}
	var out []qa.ScreenFollowUp
	for _, d := range decisions {
		if d.Ref < 1 || d.Ref > len(targets) || refs[d.Ref] != 1 {
			continue
		}
		t := targets[d.Ref-1]
		if t.Screen != d.Screen {
			continue
		}
		d.Change = strings.TrimSpace(d.Change)
		switch d.Outcome {
		case "present":
			if d.Finding < 1 || d.Finding > len(findings) || links[d.Finding] != 1 || d.Change != "" || findings[d.Finding-1].Screen != t.Screen {
				continue
			}
		case "fixed":
			if !t.CanVerify || d.Finding != 0 || !validScreenText(d.Change, 800) || len(strings.Fields(d.Change)) < 4 ||
				strings.EqualFold(d.Change, t.Observation) || strings.EqualFold(d.Change, t.Title) || unsupportedFix.MatchString(d.Change) {
				continue
			}
		default:
			continue
		}
		out = append(out, qa.ScreenFollowUp{IssueID: t.IssueID, Screen: t.Screen, Finding: d.Finding, Change: d.Change})
	}
	return out
}
