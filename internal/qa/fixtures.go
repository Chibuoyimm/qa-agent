package qa

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
)

// FixtureProfile is public metadata. Commands, environment values and generated
// credentials never enter the API, a plan or a model request.
type FixtureProfile struct {
	ID             string             `json:"id"`
	Name           string             `json:"name"`
	Description    string             `json:"description"`
	Origins        []string           `json:"origins"`
	SecretRefs     []string           `json:"secret_refs"`
	Accounts       []TemporaryAccount `json:"accounts,omitempty"`
	SampleAccounts int                `json:"sample_accounts,omitempty"`
	RecordIDs      []string           `json:"record_ids,omitempty"`
	Counts         []string           `json:"counts,omitempty"`
	Transition     string             `json:"transition,omitempty"`
	ProjectID      string             `json:"-"`
}

// These are operator-defined templates, never roles or states from a model.
type TemporaryAccount struct {
	Alias        string `json:"alias"`
	Role         string `json:"role"`
	Verification string `json:"verification"`
	Status       string `json:"status"`
	Country      string `json:"country,omitempty"`
}

func (p FixtureProfile) Available(project, origin string) bool {
	return (p.ProjectID == "" || p.ProjectID == project) && slices.Contains(p.Origins, origin)
}

var fixtureProject = regexp.MustCompile(`^[0-9a-f]{32}$`)
var fixtureCountry = regexp.MustCompile(`^[A-Z]{2}$`)

// Changes to the installed roster must invalidate prior approvals. Match the
// versioned public ID constructed in worker/src/fixtures.ts. All input fields
// are single-line validated tokens. The worker checks the actual scope too.
func (p *FixtureProfile) configureAccounts(raw json.RawMessage) error {
	invalid := errors.New("invalid temporary account profile")
	if !fixtureProject.MatchString(p.ProjectID) || len(p.Origins) != 1 || len(p.ID) > 23 || len(p.SecretRefs) != 0 || len(p.RecordIDs) > 20 || p.SampleAccounts < 0 || p.SampleAccounts > 1000 {
		return invalid
	}
	u, err := url.Parse(p.Origins[0])
	if err != nil || (u.Scheme != "https" && u.Hostname() != "127.0.0.1" && u.Hostname() != "localhost" && u.Hostname() != "::1") {
		return invalid
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&p.Accounts) != nil || len(p.Accounts) == 0 || len(p.Accounts) > 10 {
		return invalid
	}
	parts := []string{p.ID, p.ProjectID, p.Origins[0]}
	seen := make(map[string]bool)
	for _, a := range p.Accounts {
		if !bindingName.MatchString(a.Alias) || len(a.Alias) > 24 || seen[a.Alias] ||
			!bindingName.MatchString(a.Role) || !bindingName.MatchString(a.Verification) || !bindingName.MatchString(a.Status) ||
			(a.Country != "" && !fixtureCountry.MatchString(a.Country)) {
			return invalid
		}
		seen[a.Alias] = true
		parts = append(parts, strings.Join([]string{a.Alias, a.Role, a.Verification, a.Status, a.Country}, ":"))
		ref := "QA_TEST_" + strings.ToUpper(a.Alias)
		p.SecretRefs = append(p.SecretRefs, ref+"_EMAIL", ref+"_PASSWORD")
	}
	for i, key := range p.RecordIDs {
		if !fixtureBinding(key) || slices.Contains(p.RecordIDs[:i], key) {
			return invalid
		}
	}
	if len(p.Counts) > 20 {
		return invalid
	}
	for i, path := range p.Counts {
		if !validCountPath(path) || slices.Contains(p.Counts[:i], path) {
			return invalid
		}
	}
	if p.SampleAccounts != 0 {
		parts = append(parts, fmt.Sprintf("sample_accounts:%d", p.SampleAccounts))
	}
	parts = append(parts, p.RecordIDs...)
	if p.Transition != "" {
		if !bindingName.MatchString(p.Transition) {
			return invalid
		}
		parts = append(parts, "transition:"+p.Transition)
	}
	// Adding a read-only count does not change existing accounts. Each
	// referenced count is checked separately before preparation.
	digest := sha256.Sum256([]byte(strings.Join(parts, "\n")))
	p.ID += fmt.Sprintf("_%x", digest[:8])
	return nil
}

func (p FixtureProfile) ValidateReferences(steps []Step) error {
	for _, step := range steps {
		if step.Action == "advance_fixture" && (p.Transition == "" || step.Value == nil || *step.Value != p.Transition) {
			return errors.New("choose the transition registered for this temporary account profile")
		}
		if step.Action == "assert_fixture_count" && !slices.Contains(p.Counts, step.Path) {
			return errors.New("choose a count supplied by the prepared account profile")
		}
		if len(p.Accounts) > 0 && step.SecretEnv != nil && !slices.Contains(p.SecretRefs, *step.SecretEnv) {
			return errors.New("use only credentials from the selected temporary accounts")
		}
		if step.Locator != nil && step.Locator.WithinAccount != "" && !slices.ContainsFunc(p.Accounts, func(a TemporaryAccount) bool { return a.Alias == step.Locator.WithinAccount }) {
			return errors.New("choose a row belonging to a temporary account from this profile")
		}
		for _, key := range fixtureReferences(step) {
			if !slices.Contains(p.RecordIDs, key) {
				return errors.New("use only record IDs supplied by the selected profile")
			}
		}
	}
	return nil
}

func LoadFixtureProfiles(path string) ([]FixtureProfile, error) {
	profiles := []FixtureProfile{}
	if path == "" {
		return profiles, nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if len(raw) > 65536 {
		return nil, fmt.Errorf("fixture configuration is too large")
	}
	var config []struct {
		FixtureProfile
		ProjectID string          `json:"project_id"`
		Accounts  json.RawMessage `json:"accounts"`
		Inspect   []string        `json:"inspect"`
		Advance   []string        `json:"advance"`
	}
	if err = json.Unmarshal(raw, &config); err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	if len(config) > 20 {
		return nil, fmt.Errorf("at most twenty fixture profiles are supported")
	}
	for _, entry := range config {
		p := entry.FixtureProfile
		p.ProjectID = entry.ProjectID
		if !bindingName.MatchString(p.ID) || seen[p.ID] || p.Name == "" || len(p.Name) > 100 || len(p.Description) > 1000 || len(p.Origins) == 0 || len(p.Origins) > 20 || len(p.SecretRefs) > 50 {
			return nil, fmt.Errorf("invalid fixture profile metadata")
		}
		seen[p.ID] = true
		for _, origin := range p.Origins {
			allowed, err := ParseAllowedOrigins(origin)
			if err != nil || !allowed[origin] || len(allowed) != 1 {
				return nil, errors.New("fixture must use exact HTTP(S) origins")
			}
		}
		for _, ref := range p.SecretRefs {
			if !validSecretEnv(ref) {
				return nil, fmt.Errorf("fixture credentials must use QA_TEST_ references")
			}
		}
		if (p.Transition != "") != (len(entry.Advance) > 0) {
			return nil, errors.New("a temporary account transition needs an installed routine")
		}
		if (len(p.Counts) > 0) != (len(entry.Inspect) > 0) {
			return nil, errors.New("temporary account counts need an installed inspector")
		}
		if entry.Accounts != nil {
			if err := p.configureAccounts(entry.Accounts); err != nil {
				return nil, err
			}
			if seen[p.ID] {
				return nil, errors.New("duplicate account profile")
			}
			seen[p.ID] = true
		} else if p.SampleAccounts != 0 || p.Transition != "" || p.ProjectID != "" || len(p.RecordIDs) > 0 || len(p.Counts) > 0 {
			return nil, errors.New("project and record IDs require a temporary account profile")
		}
		profiles = append(profiles, p)
	}
	return profiles, nil
}
