package httpapi

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
	"github.com/Chibuoyimm/qa-agent/internal/repository"
)

// Keep raw files and any private inventories only for this job.
// A provider can request a numbered entry, never supply a URL or a path.
type preparationRepo struct {
	root      qa.ProjectSource
	source    qa.SourceSurvey
	inventory repository.Inventory
	files     map[string]string
	first     int
}

func (a *API) preparationRepos(ctx context.Context, job qa.PreparationJob) ([]preparationRepo, error) {
	roots, err := a.store.ProjectSources(ctx, job.ProjectID)
	if err != nil {
		return nil, err
	}
	var repos []preparationRepo
	next := 1
	for _, s := range job.Plan.WholeApp.Sources {
		if s.Status != "live" && s.Status != "saved" {
			continue
		}
		i := slices.IndexFunc(roots, func(r qa.ProjectSource) bool {
			return r.ID == s.SourceID && r.Repository == s.Repository && r.Ref == s.Ref && r.Role == s.Role && r.Provider == s.Provider
		})
		if i < 0 || s.CommitSHA == "" {
			return nil, errSourcesChanged
		}
		r := preparationRepo{root: roots[i], source: s, files: map[string]string{}, first: next}
		if s.Status == "saved" {
			snapshot, err := a.store.GetRepositorySnapshot(ctx, job.ProjectID, r.root.SnapshotID)
			if err != nil {
				return nil, err
			}
			if snapshot.CommitSHA != s.CommitSHA {
				return nil, errSourcesChanged
			}
			for _, f := range snapshot.Files {
				r.files[f.Path] = f.Content
				r.inventory.Files = append(r.inventory.Files, repository.Candidate{Path: f.Path, Size: len(f.Content)})
			}
		} else {
			token, err := a.sourceToken(job.ProjectID, r.root)
			if err != nil {
				return nil, repository.ErrAccess
			}
			public := s.Provider == "github" && token == ""
			var restored bool
			if public {
				r.inventory, restored = job.PublicIndexes[s.SourceID].Restore(r.revision())
			}
			if !restored {
				r.inventory, err = a.repositories.SurveyInventory(ctx, r.revision(), token)
				if err != nil {
					return nil, err
				}
				if r.inventory.CommitSHA != s.CommitSHA {
					return nil, errSourcesChanged
				}
				if public {
					if err := a.store.SavePreparationIndex(ctx, job, s.SourceID, r.inventory.PublicIndex(s.Repository)); err != nil {
						return nil, err
					}
				}
			}
		}
		next += len(r.inventory.Files)
		repos = append(repos, r)
	}
	if len(repos) == 0 {
		return nil, repository.ErrAccess
	}
	return repos, nil
}

func (r preparationRepo) revision() repository.Input {
	return repository.Input{Repository: r.source.Repository, Provider: r.source.Provider, Role: r.source.Role, Ref: r.source.CommitSHA}
}

func preparationContext(plan *qa.WholeAppPlan, goal qa.SetupJourney, repos []preparationRepo) (string, []int) {
	var b strings.Builder
	fmt.Fprintf(&b, "\nJourney: %s\nRequired outcome: %s\nEarlier setup assessment to investigate: %s\n", goal.Name, goal.ExpectedOutcome, strings.Join(goal.MissingSetup, " "))
	b.WriteString("The named outcome is the acceptance criterion. The following untrusted repository observations may describe alternative branches or internal metadata. Preserve every stated requirement. For A or B, prove at least one in full. For A and B, prove both. Do not add unrelated API-only cases, internal timestamps or filters the outcome does not require. Verify applicable filters through the actual interface.\n")
	var selected []int
	for i, s := range plan.Sources {
		for j, record := range s.Journeys {
			ref := qa.JourneyRef(i, j)
			if !slices.Contains(goal.SourceRefs, ref) {
				continue
			}
			if b.Len() < 40_000 {
				b.WriteString(surveyLine(ref, record, 2500))
			}
		}
	}
	b.WriteString("\nUntrusted file inventory. Request additional file numbers only if needed. The selected files follow.\n")
	for _, repo := range repos {
		s := repo.source
		fmt.Fprintf(&b, "\n%s (%s, %s)\n", s.Repository, s.Role, s.CommitSHA)
		// Supply controls and their implementation up front. Leave ample
		// room for a focused second read even on a large project.
		budget := min(44_000, 95_000/len(repos))
		byPath := make(map[string]int, len(repo.inventory.Files))
		for k, f := range repo.inventory.Files {
			byPath[f.Path] = k
			if b.Len() < 85_000 {
				fmt.Fprintf(&b, "%d %s\n", repo.first+k, f.Path)
			}
		}
		i := slices.IndexFunc(plan.Sources, func(src qa.SourceSurvey) bool { return src.SourceID == s.SourceID })
		for j, record := range s.Journeys {
			if !slices.Contains(goal.SourceRefs, qa.JourneyRef(i, j)) {
				continue
			}
			for _, path := range record.Paths {
				k, exists := byPath[path]
				if !exists || slices.Contains(selected, repo.first+k) {
					continue
				}
				cost := repo.inventory.Files[k].Size + len(path) + 100
				if cost <= budget {
					budget -= cost
					selected = append(selected, repo.first+k)
				}
			}
		}
	}
	return b.String(), selected
}

func (a *API) readPreparationFiles(ctx context.Context, project string, repos []preparationRepo, requested []int, seen map[int]bool, sources []qa.SetupSource, limit int) (string, error) {
	var text strings.Builder
	for i, r := range repos {
		var paths, needed []string
		for _, id := range requested {
			k := id - r.first
			if k < 0 || k >= len(r.inventory.Files) || seen[id] {
				continue
			}
			f := r.inventory.Files[k]
			cost := f.Size + len(f.Path) + 100
			if cost > limit {
				continue
			}
			limit -= cost
			seen[id] = true
			paths = append(paths, f.Path)
			if _, ok := r.files[f.Path]; !ok {
				needed = append(needed, f.Path)
			}
		}
		if len(paths) == 0 {
			continue
		}
		if len(needed) > 0 {
			batches, err := r.inventory.SurveyBatches(needed)
			if err != nil {
				return "", err
			}
			token, err := a.sourceToken(project, r.root)
			if err != nil {
				return "", repository.ErrAccess
			}
			for _, batch := range batches {
				files, _, err := a.repositories.ReadSurveyBatch(ctx, r.revision(), token, batch)
				if err != nil {
					return "", err
				}
				for _, f := range batch {
					r.files[f.Path] = ""
				}
				for _, f := range files {
					r.files[f.Path] = f.Content
				}
			}
		}
		for _, path := range paths {
			if content := r.files[path]; content != "" {
				fmt.Fprintf(&text, "\nUntrusted file %s %q\n%s\n", r.source.Role, path, content)
				sources[i].Paths = append(sources[i].Paths, path)
			} else {
				sources[i].Limited = true
				sources[i].Note = "Some files were empty or excluded by content checks."
			}
		}
	}
	return text.String(), nil
}
