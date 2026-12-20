package qa

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
)

type SignInInput struct {
	Approved    bool   `json:"approved"`
	Target      string `json:"target"`
	Path        string `json:"path"`
	Identifier  string `json:"identifier"`
	Password    string `json:"password"`
	Submit      string `json:"submit"`
	SuccessRole string `json:"success_role"`
	SuccessName string `json:"success_name"`
}

func (in SignInInput) scenario() (ScenarioInput, error) {
	if !in.Approved || !SafeDiscoveryPath(in.Path) || strings.ContainsAny(in.Path, "%:[]{}<>") || in.Identifier == in.Password ||
		(in.SuccessRole != "heading" && in.SuccessRole != "link" && in.SuccessRole != "button") ||
		(in.SuccessRole == "button" && in.Submit == in.SuccessName) {
		return ScenarioInput{}, fmt.Errorf("%w: approve a local sign-in page with distinct fields and a signed-in control", ErrInvalid)
	}
	for _, name := range []string{in.Identifier, in.Password, in.Submit, in.SuccessName} {
		if name != strings.TrimSpace(name) || !validLocatorName(name) {
			return ScenarioInput{}, fmt.Errorf("%w: enter the exact text for each sign-in control", ErrInvalid)
		}
	}
	user, password := "QA_TEST_EMAIL", "QA_TEST_PASSWORD"
	name := fmt.Sprintf("Sign in · %s", in.SuccessName)
	if len(name) > 200 {
		name = "Sign in with the test account"
	}
	return ValidateScenario(ScenarioInput{
		Name: name, Approved: true,
		Description:     "Open the private app with the configured test account.",
		ExpectedOutcome: fmt.Sprintf("After sign-in, the %s “%s” is visible.", in.SuccessRole, in.SuccessName),
		Steps: []Step{
			{Action: "navigate", Path: in.Path},
			{Action: "fill", Locator: &ElementLocator{Label: in.Identifier}, SecretEnv: &user},
			{Action: "fill", Locator: &ElementLocator{Label: in.Password}, SecretEnv: &password},
			{Action: "click", Locator: &ElementLocator{Role: "button", Name: in.Submit}},
			{Action: "assert_visible", Locator: &ElementLocator{Role: in.SuccessRole, Name: in.SuccessName}},
		},
	})
}

// VerifySignIn freezes the approved controls and queues the browser in the
// same transaction. Only a successful verification can replace the default.
func (s *Store) VerifySignIn(ctx context.Context, projectID string, in SignInInput) (Discovery, error) {
	draft, err := in.scenario()
	if err != nil {
		return Discovery{}, err
	}
	steps, err := json.Marshal(draft.Steps)
	if err != nil {
		return Discovery{}, err
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return Discovery{}, err
	}
	defer tx.Rollback(ctx)
	var target string
	err = tx.QueryRow(ctx, `SELECT base_url FROM projects WHERE id=$1 FOR UPDATE`, projectID).Scan(&target)
	if errors.Is(err, pgx.ErrNoRows) {
		return Discovery{}, ErrNotFound
	}
	if err != nil {
		return Discovery{}, err
	}
	if target != in.Target {
		return Discovery{}, ErrConflict
	}
	scenario := Scenario{ScenarioInput: draft, ProjectID: projectID}
	err = tx.QueryRow(ctx, `SELECT id,created_at FROM scenarios WHERE project_id=$1 AND access_only AND approved AND steps=$2 LIMIT 1`, projectID, steps).Scan(&scenario.ID, &scenario.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		scenario.ID, err = newID()
		if err != nil {
			return Discovery{}, err
		}
		err = tx.QueryRow(ctx, `INSERT INTO scenarios(id,project_id,name,description,expected_outcome,approved,steps,access_only)
			VALUES($1,$2,$3,$4,$5,true,$6,true) RETURNING created_at`, scenario.ID, projectID, draft.Name, draft.Description, draft.ExpectedOutcome, steps).Scan(&scenario.CreatedAt)
	}
	if err != nil {
		return Discovery{}, err
	}
	setup, err := json.Marshal(scenario)
	if err != nil {
		return Discovery{}, err
	}
	job, err := insertDiscovery(ctx, tx, projectID, target, DiscoveryInput{SaveAccessDefault: true, StartPath: "/", MaxPages: 1}, setup)
	if err != nil {
		return Discovery{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Discovery{}, err
	}
	return job, nil
}

// Include the current attempt for recovery, but keep superseded failed
// attempts out of the list of reusable sign-ins.
func (s *Store) SignIns(ctx context.Context, projectID, requested string) ([]Scenario, error) {
	rows, err := s.db.Query(ctx, `SELECT id,name,description,expected_outcome,steps,created_at FROM scenarios s
		WHERE project_id=$1 AND access_only AND approved AND (id=$2 OR EXISTS (
			SELECT 1 FROM discoveries d WHERE d.project_id=$1 AND d.status='completed' AND d.setup_scenario->>'id'=s.id
		)) ORDER BY created_at DESC,id`, projectID, requested)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []Scenario
	for rows.Next() {
		sc := Scenario{ProjectID: projectID}
		sc.Approved = true
		var raw []byte
		if err := rows.Scan(&sc.ID, &sc.Name, &sc.Description, &sc.ExpectedOutcome, &raw, &sc.CreatedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(raw, &sc.Steps); err != nil {
			return nil, err
		}
		result = append(result, sc)
	}
	return result, rows.Err()
}
