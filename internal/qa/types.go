package qa

import (
	"errors"
	"fmt"
	"net/url"
	"path"
	"slices"
	"strings"
	"time"
)

var (
	ErrInvalid  = errors.New("invalid input")
	ErrNotFound = errors.New("record not found")
	ErrConflict = errors.New("invalid state")
)

type Project struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	BaseURL   string    `json:"base_url"`
	CreatedAt time.Time `json:"created_at"`
}

type ProjectInput struct {
	Name    string `json:"name"`
	BaseURL string `json:"base_url"`
}

type Step struct {
	Action      string          `json:"action"`
	SaveAs      string          `json:"save_as,omitempty"`
	JSONPointer string          `json:"json_pointer,omitempty"`
	ValueRef    string          `json:"value_ref,omitempty"`
	Path        string          `json:"path,omitempty"`
	TestID      string          `json:"test_id,omitempty"`
	Locator     *ElementLocator `json:"locator,omitempty"`
	Value       *string         `json:"value,omitempty"`
	SecretEnv   *string         `json:"secret_env,omitempty"`
}

// ElementLocator uses exact accessible names; it never accepts CSS or script.
type ElementLocator struct {
	WithinNavigation string `json:"within_navigation,omitempty"`
	WithinAccount    string `json:"within_account,omitempty"`
	WithinDialog     string `json:"within_dialog,omitempty"`
	Role             string `json:"role,omitempty"`
	Name             string `json:"name,omitempty"`
	Label            string `json:"label,omitempty"`
}

func (l ElementLocator) Valid() bool {
	if l.WithinNavigation != "" && (l.Role != "link" || l.WithinAccount != "" || l.WithinDialog != "" || !validLocatorName(l.WithinNavigation)) {
		return false
	}
	if l.WithinAccount != "" && (l.WithinDialog != "" || !bindingName.MatchString(l.WithinAccount)) {
		return false
	}
	if l.WithinDialog != "" && !validLocatorName(l.WithinDialog) {
		return false
	}
	if l.Label != "" {
		return l.Role == "" && l.Name == "" && validLocatorName(l.Label)
	}
	return validLocatorRole(l.Role) && validLocatorName(l.Name)
}

func validLocatorName(value string) bool {
	return strings.TrimSpace(value) != "" && len(value) <= 300 && validObservationText(value, 300)
}

func validLocatorRole(role string) bool {
	switch role {
	case "button", "link", "textbox", "heading", "checkbox", "radio", "combobox", "option", "tab", "menuitem", "alert", "status", "dialog", "region", "switch", "spinbutton", "searchbox":
		return true
	}
	return false
}

func (s Step) validTarget() bool {
	if s.Locator != nil {
		return s.TestID == "" && s.Locator.Valid()
	}
	return validTestID(s.TestID)
}

func (s Step) TargetName() string {
	if s.Locator != nil {
		suffix := ""
		if s.Locator.WithinNavigation != "" {
			suffix = " in navigation “" + s.Locator.WithinNavigation + "”"
		}
		if s.Locator.WithinAccount != "" {
			suffix = " in the temporary account row for “" + s.Locator.WithinAccount + "”"
		}
		if s.Locator.WithinDialog != "" {
			suffix = " in dialog “" + s.Locator.WithinDialog + "”"
		}
		if s.Locator.Label != "" {
			return s.Locator.Label + suffix
		}
		return s.Locator.Role + " “" + s.Locator.Name + "”" + suffix
	}
	if s.TestID != "" {
		return s.TestID
	}
	if s.Path != "" {
		if s.JSONPointer != "" {
			return s.Path + " #" + s.JSONPointer
		}
		return s.Path
	}
	return ""
}

type ScenarioInput struct {
	Name            string `json:"name"`
	Description     string `json:"description"`
	ExpectedOutcome string `json:"expected_outcome"`
	Approved        bool   `json:"approved"`
	Steps           []Step `json:"steps"`
}

// SameSteps compares the executable definitions, including the values behind
// optional fields. Equal selectors can come from separate JSON documents.
func (s ScenarioInput) SameSteps(other ScenarioInput) bool {
	return slices.EqualFunc(s.Steps, other.Steps, Step.Equal)
}

func (a Step) Equal(b Step) bool {
	equalText := func(a, b *string) bool { return a == b || a != nil && b != nil && *a == *b }
	if !equalText(a.Value, b.Value) || !equalText(a.SecretEnv, b.SecretEnv) {
		return false
	}
	if a.Locator != b.Locator && (a.Locator == nil || b.Locator == nil || *a.Locator != *b.Locator) {
		return false
	}
	a.Value, a.SecretEnv, a.Locator = b.Value, b.SecretEnv, b.Locator
	return a == b
}

type Scenario struct {
	JourneyVersion int `json:"journey_version,omitempty"`
	editTarget     string
	JourneyID      string `json:"journey_id,omitempty"`
	TaskID         string `json:"task_id,omitempty"`
	ID             string `json:"id"`
	ProjectID      string `json:"project_id"`
	ScenarioInput
	CreatedAt time.Time `json:"created_at"`
}

type Artifact struct {
	Actor string `json:"actor,omitempty"`
	Kind  string `json:"kind"`
	Path  string `json:"path"`
}

type ExecutionStepResult struct {
	Index      int    `json:"index"`
	Action     string `json:"action"`
	Status     string `json:"status"`
	DurationMS int64  `json:"duration_ms"`
	Message    string `json:"message,omitempty"`
	Observed   string `json:"observed,omitempty"`
}

type ScenarioResult struct {
	ReviewScreens           []ReviewScreen        `json:"review_screens,omitempty"`
	ScreenCaptureIncomplete bool                  `json:"screen_capture_incomplete,omitempty"`
	StepResults             []ExecutionStepResult `json:"step_results,omitempty"`
	UXNotes                 []UXNote              `json:"ux_notes,omitempty"`
	ScenarioID              string                `json:"scenario_id"`
	Status                  string                `json:"status"`
	Message                 string                `json:"message"`
	DurationMS              int64                 `json:"duration_ms"`
	Artifacts               []Artifact            `json:"artifacts"`
}

type Run struct {
	// Derived at claim time, outside the immutable approved scenarios.
	PriorityScreenSteps map[string][]int `json:"priority_screen_steps,omitempty"`

	ScreenReviews        []ScreenReview   `json:"screen_reviews,omitempty"`
	ScreenIssues         []ScreenIssue    `json:"screen_issues,omitempty"`
	SavedJourneyID       string           `json:"saved_journey_id,omitempty"`
	Scopes               []PlanScope      `json:"plan_scopes,omitempty"`
	HistoricalPlanScopes bool             `json:"historical_plan_scopes,omitempty"`
	Release              *RunDeployment   `json:"release,omitempty"`
	TaskID               string           `json:"task_id,omitempty"`
	SourceRunID          string           `json:"source_run_id,omitempty"`
	ID                   string           `json:"id"`
	ProjectID            string           `json:"project_id"`
	BaseURL              string           `json:"base_url"`
	Mode                 string           `json:"mode"`
	Status               string           `json:"status"`
	Gate                 string           `json:"gate"`
	Scenarios            []Scenario       `json:"scenarios"`
	Results              []ScenarioResult `json:"results"`
	CreatedAt            time.Time        `json:"created_at"`
	StartedAt            *time.Time       `json:"started_at,omitempty"`
	FinishedAt           *time.Time       `json:"finished_at,omitempty"`
}

type RunInput struct {
	ScenarioIDs []string `json:"scenario_ids"`
	Mode        string   `json:"mode"`
}

type CompleteInput struct {
	LeaseToken string           `json:"lease_token"`
	Results    []ScenarioResult `json:"results"`
}

func ValidateProject(in ProjectInput, allowed map[string]bool) (ProjectInput, error) {
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || len(in.Name) > 200 {
		return in, fmt.Errorf("%w: project name must contain 1–200 characters", ErrInvalid)
	}
	u, err := url.Parse(in.BaseURL)
	if err != nil || u.Scheme == "" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.RawFragment != "" || (u.Path != "" && u.Path != "/") || u.RawPath != "" || u.Opaque != "" {
		return in, fmt.Errorf("%w: base_url must be an allowed HTTP(S) origin", ErrInvalid)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return in, fmt.Errorf("%w: base_url must use HTTP(S)", ErrInvalid)
	}
	origin := u.Scheme + "://" + u.Host
	if !allowed[origin] {
		return in, fmt.Errorf("%w: base_url origin is not allowed", ErrInvalid)
	}
	in.BaseURL = origin
	return in, nil
}

func ParseAllowedOrigins(raw string) (map[string]bool, error) {
	allowed := make(map[string]bool)
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		u, err := url.Parse(part)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" {
			return nil, fmt.Errorf("invalid QA_ALLOWED_ORIGINS entry %q", part)
		}
		allowed[part] = true
	}
	if len(allowed) == 0 {
		return nil, errors.New("QA_ALLOWED_ORIGINS must contain at least one HTTP(S) origin")
	}
	return allowed, nil
}

func ValidateScenario(in ScenarioInput) (ScenarioInput, error) {
	in.Name = strings.TrimSpace(in.Name)
	in.ExpectedOutcome = strings.TrimSpace(in.ExpectedOutcome)
	if in.Name == "" || len(in.Name) > 200 || len(in.Description) > 4000 || in.ExpectedOutcome == "" || len(in.ExpectedOutcome) > 4000 {
		return in, fmt.Errorf("%w: scenario requires a name (1–200), description (up to 4000), and expected_outcome (1–4000)", ErrInvalid)
	}
	if len(in.Steps) < 1 || len(in.Steps) > 200 || (len(in.Steps) > 50 && !IsJourney(in.Steps)) {
		return in, fmt.Errorf("%w: scenario must have 1–50 steps, or up to 200 for a complete journey", ErrInvalid)
	}
	assertion := false
	for i, step := range in.Steps {
		if err := validateStep(step); err != nil {
			return in, fmt.Errorf("%w: step %d: %v", ErrInvalid, i+1, err)
		}
		if strings.HasPrefix(step.Action, "assert_") {
			assertion = true
		}
	}
	if err := validateBindings(in.Steps); err != nil {
		return in, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	if in.Approved && !assertion {
		return in, fmt.Errorf("%w: approved scenario requires an assertion", ErrInvalid)
	}
	return in, nil
}

func validateStep(s Step) error {
	switch s.Action {
	case "phase", "use_actor", "prepare_fixture", "advance_fixture", "cleanup_fixture", "capture_id", "capture_json", "assert_json", "assert_json_number", "assert_json_count", "assert_fixture_count", "remember_revision", "assert_revision_unchanged", "assert_path", "assert_link_path":
		return validateJourneyStep(s)
	}
	if s.SaveAs != "" || s.JSONPointer != "" || s.ValueRef != "" {
		return errors.New("unexpected binding or JSON field")
	}
	switch s.Action {
	case "navigate":
		if len(s.Path) > 2048 || !strings.HasPrefix(s.Path, "/") || strings.HasPrefix(s.Path, "//") || strings.ContainsAny(s.Path, "?#\\") || strings.Contains(s.Path, "..") || s.TestID != "" || s.Locator != nil || s.Value != nil || s.SecretEnv != nil {
			return errors.New("navigate requires only a safe same-origin path")
		}
	case "fill":
		if s.Path != "" || !s.validTarget() || (s.Value == nil) == (s.SecretEnv == nil) {
			return errors.New("fill requires one valid target and exactly one of value or secret_env")
		}
		if s.Value != nil && len(*s.Value) > 4000 {
			return errors.New("fill value is too long")
		}
		if s.SecretEnv != nil && !validSecretEnv(*s.SecretEnv) {
			return errors.New("secret_env must be a QA_TEST_ environment name")
		}
	case "click", "assert_visible", "assert_absent", "assert_invalid", "assert_print":
		if s.Path != "" || !s.validTarget() || s.Value != nil || s.SecretEnv != nil {
			return errors.New("action requires only one valid target")
		}
	case "assert_alert", "assert_page_text", "assert_page_text_absent":
		if !scalarTargetOnly(s) || s.Path != "" || s.Value == nil || strings.TrimSpace(*s.Value) == "" || len(*s.Value) > 4000 || !validObservationText(*s.Value, 4000) {
			return fmt.Errorf("%s requires only a nonempty exact message in value", s.Action)
		}
	case "assert_http_status":
		if !scalarTargetOnly(s) || !safeStepPath(s.Path) || s.Value == nil || !slices.Contains([]string{"200", "401", "403", "404", "410", "422"}, *s.Value) {
			return errors.New("assert_http_status requires a same-origin path and expected 200, 401, 403, 404, 410 or 422")
		}
	case "click_with_failure":
		if !s.validTarget() || !safeStepPath(s.Path) || s.SecretEnv != nil || s.Value == nil || (*s.Value != "network" && *s.Value != "503") {
			return errors.New("click_with_failure requires one control, a same-origin request path and network or 503")
		}
	case "assert_metric", "assert_text_count":
		if s.Path != "" || s.SecretEnv != nil || s.Locator == nil || s.Locator.Label == "" || !s.validTarget() || s.Locator.WithinAccount != "" || s.Locator.WithinDialog != "" || s.Value == nil || !validLocatorName(*s.Value) {
			return errors.New("use only locator.label and a value for the metric or text count")
		}
		if s.Action == "assert_text_count" && !arraySize.MatchString(*s.Value) {
			return errors.New("expected an exact number of visible text matches between 0 and 99999")
		}
	case "assert_input_limit":
		if s.Path != "" || !s.validTarget() || s.Value == nil || s.SecretEnv != nil || *s.Value == "0" || !arraySize.MatchString(*s.Value) {
			return errors.New("a character limit requires one text field and a positive integer up to 99999")
		}
	case "assert_option_unavailable":
		if s.Path != "" || !s.validTarget() || s.Value == nil || s.SecretEnv != nil || !validLocatorName(*s.Value) {
			return errors.New("assert_option_unavailable requires a select control and the exact option value")
		}
	case "assert_control_state":
		if s.Path != "" || !s.validTarget() || s.Value == nil || s.SecretEnv != nil ||
			!slices.Contains([]string{"checked", "unchecked", "disabled", "enabled"}, *s.Value) {
			return errors.New("assert_control_state requires one control and checked, unchecked, disabled or enabled")
		}
	case "assert_text", "select_option":
		if s.Path != "" || !s.validTarget() || s.Value == nil || s.SecretEnv != nil || len(*s.Value) > 4000 {
			return errors.New("assert_text requires one valid target and exact value")
		}
	default:
		return errors.New("unsupported action")
	}
	return nil
}

func validTestID(s string) bool {
	if s == "" || len(s) > 200 {
		return false
	}
	for _, r := range s {
		if r < 0x21 || r > 0x7e || r == '\'' || r == '"' || r == '\\' {
			return false
		}
	}
	return true
}

func validSecretEnv(s string) bool {
	if !strings.HasPrefix(s, "QA_TEST_") || len(s) <= len("QA_TEST_") || len(s) > 100 {
		return false
	}
	for _, r := range s[len("QA_TEST_"):] {
		if (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '_' {
			return false
		}
	}
	return true
}

func ValidateResults(scenarios []Scenario, results []ScenarioResult) (string, error) {
	return validateResults(scenarios, results, nil, false)
}
func validateResults(scenarios []Scenario, results []ScenarioResult, priorities map[string][]int, progress bool) (string, error) {
	if (!progress && len(results) != len(scenarios)) || len(results) > len(scenarios) {
		return "", fmt.Errorf("%w: expected exactly one result per scenario", ErrInvalid)
	}
	known := make(map[string]Scenario, len(scenarios))
	for _, scenario := range scenarios {
		known[scenario.ID] = scenario
	}
	seen := make(map[string]bool, len(results))
	status := "passed"
	for _, result := range results {
		scenario, exists := known[result.ScenarioID]
		if !exists || seen[result.ScenarioID] {
			return "", fmt.Errorf("%w: result has an unknown or duplicate scenario_id", ErrInvalid)
		}
		seen[result.ScenarioID] = true
		if len(result.StepResults) > len(scenario.Steps) || (len(result.StepResults) > 0 && result.Status == "passed" && len(result.StepResults) != len(scenario.Steps)) {
			return "", fmt.Errorf("%w: step records do not match the scenario length", ErrInvalid)
		}
		if IsJourney(scenario.Steps) && ((result.Status == "passed" && len(result.StepResults) != len(scenario.Steps)) || (!progress && len(result.StepResults) > 0 && len(result.StepResults) != len(scenario.Steps))) {
			return "", fmt.Errorf("%w: journey completion must account for cleanup and every dependent step", ErrInvalid)
		}
		stopped := false
		for i, step := range result.StepResults {
			if step.Index != i || step.Action != scenario.Steps[i].Action || step.DurationMS < 0 || step.DurationMS > 3600000 || len(step.Message) > 1000 || len(step.Observed) > 4000 || (step.Status != "passed" && step.Status != "failed" && step.Status != "blocked" && step.Status != "error" && step.Status != "not_run") {
				return "", fmt.Errorf("%w: invalid execution step result", ErrInvalid)
			}
			if result.Status == "passed" && step.Status != "passed" {
				return "", fmt.Errorf("%w: a passing result contains an unfinished or failed step", ErrInvalid)
			}
			cleanup := i == len(scenario.Steps)-1 && step.Action == "cleanup_fixture"
			if stopped && step.Status != "not_run" && !cleanup {
				return "", fmt.Errorf("%w: dependent steps ran after a required failure", ErrInvalid)
			}
			if step.Status == "not_run" && !stopped {
				return "", fmt.Errorf("%w: an unreached step requires an earlier failure", ErrInvalid)
			}
			if step.Observed != "" && (step.Action != "assert_text" || step.Status != "failed") {
				return "", fmt.Errorf("%w: observation is only supported for a failed text assertion", ErrInvalid)
			}
			if step.Status != "passed" {
				stopped = true
			}
		}
		if err := validateUXNotes(result.UXNotes, result.StepResults); err != nil {
			return "", err
		}
		if err := validateReviewScreens(result.ReviewScreens, result.StepResults, priorities[scenario.ID]); err != nil {
			return "", err
		}
		if len(result.Message) > 4000 || result.DurationMS < 0 || result.DurationMS > 3_600_000 || len(result.Artifacts) > 20 {
			return "", fmt.Errorf("%w: result message, duration, or artifacts exceed limits", ErrInvalid)
		}
		for _, artifact := range result.Artifacts {
			if (artifact.Kind != "screenshot" && artifact.Kind != "video") || !validArtifactPath(artifact.Path) || (artifact.Actor != "" && !bindingName.MatchString(artifact.Actor)) {
				return "", fmt.Errorf("%w: invalid artifact", ErrInvalid)
			}
		}
		switch result.Status {
		case "running":
			if !progress {
				return "", fmt.Errorf("%w: incomplete result", ErrInvalid)
			}
		case "passed":
		case "failed":
			if status == "passed" {
				status = "failed"
			}
		case "blocked":
			if status != "error" {
				status = "blocked"
			}
		case "error":
			status = "error"
		default:
			return "", fmt.Errorf("%w: unsupported result status", ErrInvalid)
		}
	}
	return status, nil
}

func validArtifactPath(p string) bool {
	if p == "" || len(p) > 1024 || strings.Contains(p, ":") || strings.Contains(p, "\\") || strings.HasPrefix(p, "/") || path.Clean(p) != p {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if part == ".." || part == "." || part == "" {
			return false
		}
	}
	return true
}
