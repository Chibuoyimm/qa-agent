package qa

import (
	"context"
	"slices"
	"strings"
	"unicode"
)

// PlanEvidence is the receipt kept with the draft. Source text, prior inputs and
// browser values stay out of the receipt.
type PlanEvidence struct {
	Sources            []SetupSource   `json:"sources"`
	Checks             []CheckEvidence `json:"checks"`
	VerifiedSignIn     bool            `json:"verified_sign_in"`
	TestAccount        *bool           `json:"test_account,omitempty"`
	Profiles           []string        `json:"profiles,omitempty"`
	ProposedData       []string        `json:"proposed_data,omitempty"`
	BrowserPages       int             `json:"browser_pages,omitempty"`
	BrowserUnavailable bool            `json:"browser_unavailable,omitempty"`
}

type CheckEvidence struct {
	Name   string `json:"name"`
	Status string `json:"status,omitempty"`
}

type PriorCheck struct {
	CheckEvidence
	Outcome   string `json:"approved_outcome"`
	Steps     []Step `json:"steps,omitempty"`
	Excerpt   bool   `json:"excerpt,omitempty"`
	FixtureID string `json:"-"`
	// Only the redacted excerpt is sent to the provider. The complete
	// definition stays local so a selected check keeps its exact assertions.
	Draft     *ScenarioInput `json:"-"`
	ReuseRef  string         `json:"reuse_ref,omitempty"`
	StepCount int            `json:"step_count,omitempty"`
}

func planningTerms(request string) []string {
	words := strings.FieldsFunc(strings.ToLower(request), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	terms := []string{}
	for i, word := range words {
		switch word {
		case "the", "and", "can", "you", "for", "please", "this", "that", "should", "test", "testing", "tests", "check", "checks", "with", "app", "run", "plan", "whole", "end", "full", "all", "everything":
			continue
		case "sign", "log":
			if i+1 < len(words) && (words[i+1] == "in" || words[i+1] == "out" || words[i+1] == "up") {
				word += words[i+1]
			}
		}
		matches := []string{word}
		switch word {
		case "signin", "login", "authenticate", "authentication":
			matches = []string{"login", "log in", "log-in", "sign in", "sign-in", "signin", "sign_in", "signed in", "authentication"}
		case "signup", "register", "registration":
			matches = []string{"signup", "sign up", "sign-up", "register", "registration"}
		case "signout", "logout":
			matches = []string{"logout", "log out", "log-out", "sign out", "sign-out", "signout"}
		}
		for _, term := range matches {
			if len(term) >= 3 && len(term) <= 64 && !slices.Contains(terms, term) {
				terms = append(terms, term)
			}
			if len(terms) == 24 {
				return terms
			}
		}
	}
	return terms
}

// Match the request against approved checks, including their routes and control
// names. An individual check may have passed even when its overall run failed.
func (s *Store) PlanningChecks(ctx context.Context, project Project, request string) ([]PriorCheck, error) {
	return s.planningChecks(ctx, project, planningTerms(request), false)
}

// A whole-app request has no keyword filter, even when the prompt mentions
// particular features. Prefer the latest revision of each named check.
func (s *Store) WholeAppChecks(ctx context.Context, project Project) ([]PriorCheck, error) {
	return s.planningChecks(ctx, project, []string{}, true)
}

func (s *Store) planningChecks(ctx context.Context, project Project, terms []string, whole bool) ([]PriorCheck, error) {
	rows, err := s.db.Query(ctx, `WITH recent AS (
		SELECT results,created_at,id FROM runs
		WHERE project_id=$1 AND base_url=$2 AND status IN ('passed','failed','blocked','error')
		ORDER BY created_at DESC,id DESC LIMIT 100
	), latest AS (
		SELECT DISTINCT ON (r.scenario_id) r.scenario_id,r.status
		FROM recent CROSS JOIN LATERAL jsonb_to_recordset(results) AS r(scenario_id text,status text)
		ORDER BY r.scenario_id,created_at DESC,id DESC
	), eligible AS (
		SELECT DISTINCT ON (CASE WHEN $4 THEN lower(s.name) ELSE s.id END)
			s.id,s.name,s.description,s.expected_outcome,s.steps,s.created_at,latest.status
		FROM scenarios s LEFT JOIN latest ON latest.scenario_id=s.id
		WHERE s.project_id=$1 AND s.approved AND NOT s.access_only AND NOT s.superseded AND (s.edit_target IS NULL OR s.edit_target=$2)
			AND (NOT $4 OR s.task_id IS NULL OR EXISTS (
				SELECT FROM task_approvals a WHERE a.task_id=s.task_id AND a.scenario_ids ? s.id
					AND (a.base_url=$2 OR (a.base_url IS NULL AND latest.scenario_id IS NOT NULL))
			))
		ORDER BY CASE WHEN $4 THEN lower(s.name) ELSE s.id END,s.created_at DESC,s.id
	)
	SELECT s.name, s.description, s.expected_outcome, s.steps, COALESCE(s.status,'')
	FROM eligible s
	CROSS JOIN LATERAL (
		SELECT count(*) AS matches FROM unnest($3::text[]) w
		WHERE strpos(lower(s.name || ' ' || s.expected_outcome),w)>0
			OR EXISTS (SELECT FROM jsonb_array_elements(s.steps) step
				WHERE strpos(lower(concat_ws(' ',step->>'path',step->>'test_id',step->'locator'->>'name',step->'locator'->>'label')),w)>0)
	) score
	WHERE matches>0 OR cardinality($3::text[])=0
	ORDER BY matches DESC, (s.status='passed') DESC NULLS LAST, s.created_at DESC, s.id
	LIMIT CASE WHEN $4 THEN 50 ELSE 12 END`, project.ID, project.BaseURL, terms, whole)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var checks []PriorCheck
	for rows.Next() {
		var check PriorCheck
		var description string
		if err := rows.Scan(&check.Name, &description, &check.Outcome, &check.Steps, &check.Status); err != nil {
			return nil, err
		}
		if whole {
			check.StepCount = len(check.Steps)
			check.Draft = &ScenarioInput{Name: check.Name, Description: description, ExpectedOutcome: check.Outcome, Steps: slices.Clone(check.Steps)}
		}
		if len(check.Steps) > 0 && check.Steps[0].Action == "prepare_fixture" && check.Steps[0].Value != nil {
			check.FixtureID = *check.Steps[0].Value
		}
		// Only assertions can supply a literal expectation. A credential
		// from a temporary account is never a reusable project credential.
		for i, step := range check.Steps {
			switch step.Action {
			case "assert_text", "assert_control_state", "assert_input_limit", "assert_metric", "assert_text_count", "assert_option_unavailable", "assert_alert", "assert_page_text", "assert_page_text_absent", "assert_http_status", "assert_json", "assert_json_number", "assert_json_count", "assert_fixture_count", "assert_revision_unchanged":
			default:
				check.Steps[i].Value = nil
			}
			if check.FixtureID != "" {
				check.Steps[i].SecretEnv = nil
			}
		}
		// Long end-to-end journeys often contain a small, reusable sequence
		// deep in the middle. Preserve the surrounding steps in their order.
		if len(check.Steps) > 24 {
			steps := check.Steps
			check.Steps, check.Excerpt = nil, true
			last := -1
			for i, step := range steps {
				control := strings.ToLower(step.TargetName())
				if len(terms) > 0 && !slices.ContainsFunc(terms, func(term string) bool { return strings.Contains(control, term) }) {
					continue
				}
				for j := max(last+1, i-3); j < min(i+6, len(steps)) && len(check.Steps) < 24; j++ {
					check.Steps = append(check.Steps, steps[j])
					last = j
				}
			}
		}
		checks = append(checks, check)
	}
	return checks, rows.Err()
}
