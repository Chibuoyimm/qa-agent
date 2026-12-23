package qa

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

type JourneyDiscoveryReview struct {
	TaskID    string `json:"task_id"`
	TurnID    string `json:"turn_id"`
	JourneyID string `json:"journey_id,omitempty"`
}

// A single-item review renumbers its one check to ready:0 or setup:0.
// Remember the original index for display across reviews of the same scan.
// Approvals continue to refer only to the exact reviewed turn.
type JourneyScanOrigin struct {
	Version string `json:"version"`
	Item    string `json:"item,omitempty"`
}

// Materialize only explicitly requested drafts. Serialize opening and saving
// against changes to the source set. The server selects the steps, never the
// caller, and opening an item cannot inherit a sibling's approval.
func (s *Store) OpenJourneyDiscovery(ctx context.Context, project, version, item string, save bool) (JourneyDiscoveryReview, error) {
	var result JourneyDiscoveryReview
	if save && item == "" {
		return result, ErrInvalid
	}
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return result, err
	}
	defer tx.Rollback(ctx)
	var plan Proposal
	err = tx.QueryRow(ctx, `SELECT proposal FROM project_journey_discovery
  WHERE project_id=$1 AND version=$2 AND status='ready' FOR UPDATE`, project, version).Scan(&plan)
	if errors.Is(err, pgx.ErrNoRows) {
		return result, ErrConflict
	}
	if err != nil {
		return result, err
	}
	if plan.WholeApp == nil || len(plan.Scenarios)+len(plan.WholeApp.NeedsSetup) == 0 {
		return result, ErrInvalid
	}
	title := "Journeys from repositories"
	prompt := "Review the journeys discovered in the connected repositories."
	reply := "Review the journeys below and choose which checks to run."
	if item != "" {
		title, err = selectDiscoveryItem(&plan, item)
		if err != nil {
			return result, err
		}
		prompt = "Review the discovered journey “" + title + "”."
		reply = "Review the expected outcome and steps before running this check."
		if len(plan.Scenarios) == 0 {
			reply = "This journey needs setup. Review what’s missing before preparing it."
		} else if strings.HasPrefix(item, "partial:") {
			reply = "This is a partial check. The full journey still needs setup."
		}
	} else {
		for i := range plan.WholeApp.Sources {
			source := &plan.WholeApp.Sources[i]
			source.Paths = plan.WholeApp.Preparation.withEvidence("", *source, source.Paths)
		}
	}
	// The discovery report may hold other unreviewed partial checks.
	// Only the selected scenarios belong in chat or an approval.
	// Setup may have prepared new checks since the initial scan. A single
	// journey cannot inherit another journey’s test-data label. The selected
	// steps identify the exact installed profiles to show during approval.
	if plan.Evidence != nil {
		plan.Evidence.ProposedData = nil
	}
	plan.WholeApp.Preparation = nil
	plan.WholeApp.ScanOrigin = &JourneyScanOrigin{Version: version, Item: item}
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte("journey-discovery:"+version+":"+item)))
	fingerprint := "journey-discovery:" + hash
	err = tx.QueryRow(ctx, `SELECT task_id,id FROM chat_turns WHERE project_id=$1 AND fingerprint=$2`, project, fingerprint).Scan(&result.TaskID, &result.TurnID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return result, err
	}
	if errors.Is(err, pgx.ErrNoRows) {
		result.TaskID, err = newID()
		if err != nil {
			return result, err
		}
		result.TurnID, err = newID()
		if err != nil {
			return result, err
		}
		_, err = tx.Exec(ctx, `INSERT INTO testing_tasks(id,project_id,title,request,request_sha256)
           VALUES($1,$2,$3,$4,$5)`, result.TaskID, project, title, prompt, hash)
		if err != nil {
			return result, err
		}
		_, err = tx.Exec(ctx, `INSERT INTO chat_turns(id,project_id,task_id,fingerprint,prompt,status,reply,proposal)
           VALUES($1,$2,$3,$4,$5,'completed',$6,$7)`, result.TurnID, project, result.TaskID, fingerprint, prompt, reply, plan)
		if err != nil {
			return result, err
		}
		if item == "" {
			_, err = tx.Exec(ctx, `UPDATE project_journey_discovery SET task_id=$2,turn_id=$3 WHERE project_id=$1`, project, result.TaskID, result.TurnID)
			if err != nil {
				return result, err
			}
		}
	}
	if save {
		candidate := planCandidates(ChatTurn{ID: result.TurnID, TaskID: result.TaskID, Proposal: &plan})[0]
		result.JourneyID, err = saveJourneyCandidate(ctx, tx, project, title, candidate)
		if err != nil {
			return result, err
		}
	}
	return result, tx.Commit(ctx)
}

// Preserve the additional files consulted during setup even after the
// report and its unrelated drafts are removed from a chat review.
func (report *PreparationReport) withEvidence(item string, source SourceSurvey, paths []string) []string {
	if report == nil {
		return paths
	}
	for _, result := range report.Items {
		if item != "" && result.Item != item {
			continue
		}
		for _, used := range result.Sources {
			if used.Repository != source.Repository || used.Role != source.Role || used.Provider != source.Provider || used.Commit != source.CommitSHA {
				continue
			}
			for _, path := range used.Paths {
				if !slices.Contains(paths, path) {
					paths = append(paths, path)
				}
			}
		}
	}
	return paths
}

// Keep only the selected item and its citations. Reference IDs are relative
// to the reduced source list, and check annotations are now at index zero.
func selectDiscoveryItem(plan *Proposal, item string) (string, error) {
	original := plan.WholeApp
	var partial *PreparationResult
	if suffix, ok := strings.CutPrefix(item, "partial:"); ok {
		if original.Preparation == nil {
			return "", ErrInvalid
		}
		item = "setup:" + suffix
		for i := range original.Preparation.Items {
			result := &original.Preparation.Items[i]
			if result.Item == item && result.Status == "partial" && result.Check != nil {
				partial = result
				break
			}
		}
		if partial == nil {
			return "", ErrInvalid
		}
	}
	choices := planCandidates(ChatTurn{Proposal: plan})
	index := slices.IndexFunc(choices, func(c journeyCandidate) bool { return c.Item == item })
	if index < 0 {
		return "", ErrInvalid
	}
	selected := choices[index]
	// The model poses questions for the combined plan. Keep them available
	// for reference without making each independent check wait for answers
	// about other journeys.
	single := &WholeAppPlan{Individual: true, SharedQuestions: plan.Questions, Coverage: [][]string{}, NeedsSetup: []SetupJourney{}}
	plan.Questions = []string{}
	var refs []string
	for i, source := range original.Sources {
		records := []InferredJourney{}
		var paths []string
		for j, record := range source.Journeys {
			if !slices.Contains(selected.plan.SourceRefs, JourneyRef(i, j)) {
				continue
			}
			refs = append(refs, JourneyRef(len(single.Sources), len(records)))
			records = append(records, record)
			for _, path := range record.Paths {
				if !slices.Contains(paths, path) {
					paths = append(paths, path)
				}
			}
		}
		paths = original.Preparation.withEvidence(item, source, paths)
		if len(records) > 0 || len(paths) > 0 {
			source.Journeys = records
			source.Paths = paths
			source.Gaps = []string{}
			single.Sources = append(single.Sources, source)
		}
	}
	if len(refs) == 0 || len(refs) != len(selected.plan.SourceRefs) {
		return "", fmt.Errorf("%w: missing journey evidence", ErrInvalid)
	}
	if partial != nil {
		// Keep the broader goal in the plan's untested scope, including
		// historical reports after the narrower check has been approved.
		gap := original.NeedsSetup[index-len(plan.Scenarios)]
		gap.SourceRefs = refs
		single.NeedsSetup = []SetupJourney{gap}
		selected.Name = partial.Check.Name
		plan.Scenarios = []ScenarioInput{*partial.Check}
		plan.Assumptions = []string{}
		single.Coverage = [][]string{refs}
		if partial.Adapted != nil {
			single.Adapted = []AdaptedCheck{*partial.Adapted}
		}
	} else if index < len(plan.Scenarios) {
		plan.Scenarios = []ScenarioInput{plan.Scenarios[index]}
		single.Coverage = [][]string{refs}
		if index < original.ReusedChecks {
			single.ReusedChecks = 1
		}
		if slices.Contains(original.AdjustedAlerts, index) {
			single.AdjustedAlerts = []int{0}
		}
		for _, adapted := range original.Adapted {
			if adapted.Index == index {
				adapted.Index = 0
				single.Adapted = []AdaptedCheck{adapted}
			}
		}
	} else {
		gap := original.NeedsSetup[index-len(plan.Scenarios)]
		gap.SourceRefs = refs
		single.NeedsSetup = []SetupJourney{gap}
		plan.Scenarios = []ScenarioInput{}
	}
	plan.WholeApp = single
	return selected.Name, nil
}
