package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"

	"github.com/Chibuoyimm/qa-agent/internal/opencode"
	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
	"github.com/Chibuoyimm/qa-agent/internal/repository"
)

func (a *API) getJourneyDiscovery(w http.ResponseWriter, r *http.Request) {
	scan, err := a.store.JourneyDiscovery(r.Context(), r.PathValue("id"), r.URL.Query().Get("summary") == "1")
	if err != nil {
		a.fail(w, err)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, http.StatusOK, scan)
}

func (a *API) setJourneyDiscovery(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Enabled *bool `json:"enabled"`
		Consent bool  `json:"consent"`
		qa.JourneyDiscoverySettings
	}
	if !decodeJSONLimit(w, r, &in, 2048) {
		return
	}
	if in.Enabled == nil || len(r.Header.Values("X-QA-Provider-Key")) > 0 || len(r.Header.Values("X-QA-Anthropic-Workspace")) > 0 {
		writeError(w, 400, "Choose whether to discover journeys automatically. One-time keys cannot be used in the background.")
		return
	}
	var settings *qa.JourneyDiscoverySettings
	if *in.Enabled {
		if !in.Consent || in.Provider == "" || !slices.Contains([]string{"managed", "chatgpt", "opencode"}, in.CredentialMode) {
			writeError(w, 400, "Choose a connected model and confirm sharing repository evidence for automatic discovery.")
			return
		}
		if a.planner == nil || a.repositories == nil {
			a.fail(w, planner.ErrUnavailable)
			return
		}
		settings = &in.JourneyDiscoverySettings
		if err := a.planner.Validate(journeyDiscoveryInput(*settings), ""); err != nil {
			a.fail(w, err)
			return
		}
		switch settings.CredentialMode {
		case "chatgpt":
			if err := a.planner.ValidateChatGPTModel(r.Context(), settings.ChatGPTProfileID, settings.Model); err != nil {
				a.fail(w, err)
				return
			}
		case "opencode":
			status, err := a.planner.OpenCode.Status(r.Context())
			if err != nil {
				a.fail(w, err)
				return
			}
			if !status.Connected || !slices.ContainsFunc(status.Models, func(model opencode.Model) bool { return model.ID == settings.Model }) {
				writeError(w, 400, "Choose an available model on a connected OpenCode Go plan.")
				return
			}
		}
	}
	if err := a.store.SetJourneyDiscovery(r.Context(), r.PathValue("id"), settings); err != nil {
		a.fail(w, err)
		return
	}
	a.getJourneyDiscovery(w, r)
}

func (a *API) rescanJourneys(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Version string `json:"version"`
	}
	if !decodeJSONLimit(w, r, &in, 512) {
		return
	}
	if err := a.store.RescanJourneys(r.Context(), r.PathValue("id"), in.Version); err != nil {
		a.fail(w, err)
		return
	}
	a.getJourneyDiscovery(w, r)
}

func (a *API) reviewJourneyDiscovery(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Version string `json:"version"`
		Item    string `json:"item,omitempty"`
		Save    bool   `json:"save"`
	}
	if !decodeJSONLimit(w, r, &in, 512) {
		return
	}
	review, err := a.store.OpenJourneyDiscovery(r.Context(), r.PathValue("id"), in.Version, in.Item, in.Save)
	if err != nil {
		a.fail(w, err)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, http.StatusOK, review)
}

func journeyDiscoveryInput(settings qa.JourneyDiscoverySettings) planner.Input {
	return planner.Input{Provider: settings.Provider, Model: settings.Model, CredentialMode: settings.CredentialMode,
		ChatGPTProfileID: settings.ChatGPTProfileID, Consent: true,
		Prompt:  "Discover the distinct journeys people can take through the whole app end to end.",
		Context: "Build a library of independently reviewable journeys. Use short, distinct names in everyday language. Keep the names of matching approved checks. Combine related frontend and backend evidence. Include alternative outcomes, validation and recovery paths. Separate journeys that need setup from checks ready for review. Do not use real money or live third-party services."}
}

// Use one bounded consumer per server. Repository writes invalidate the
// current lease, so a slow operation cannot overwrite a more recent scan.
func (a *API) RunJourneyDiscovery(ctx context.Context) {
	idle := time.NewTicker(2 * time.Second)
	defer idle.Stop()
	for ctx.Err() == nil {
		job, found, err := a.store.ClaimJourneyScan(ctx)
		if err != nil && ctx.Err() == nil {
			a.logger.Error("claim journey discovery", "error", err)
		}
		if found {
			a.runJourneyScan(ctx, job)
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-idle.C:
		}
	}
}

func (a *API) runJourneyScan(parent context.Context, job qa.JourneyScan) {
	ctx, cancel := context.WithTimeout(parent, 2*time.Hour)
	defer cancel()
	proposal, err := a.discoverJourneys(ctx, job)
	if errors.Is(err, qa.ErrConflict) {
		return
	}
	finish, stop := context.WithTimeout(context.WithoutCancel(parent), 5*time.Second)
	defer stop()
	if err != nil && parent.Err() != nil {
		if err := a.store.ReleaseJourneyScan(finish, job); err != nil {
			a.logger.Error("pause journey discovery", "project_id", job.ProjectID, "error", err)
		}
		return
	}
	reason := ""
	if err != nil {
		switch {
		case errors.Is(err, repository.ErrAccess), errors.Is(err, repository.ErrUpstream), errors.Is(err, repository.ErrTimeout):
			reason = "Couldn’t read the repositories. Check the revision and read access in Settings, then try again."
		case errors.Is(err, repository.ErrBusy):
			reason = "The repository service is busy. Try again shortly."
		default:
			failure, message := planningFailure(err)
			switch failure.Code {
			case "invalid_plan", "invalid_response", "incomplete_response", "response_limit":
				reason = "The model didn’t return a complete, usable set of journeys. Retry the scan or choose another model."
			case "timeout", "interrupted", "provider_failed":
				reason = "Discovery was interrupted. Retry the scan to continue from the last completed batch."
			case "internal_error":
				reason = "QA Agent couldn’t finish discovery. Retry the scan to continue from the last completed batch."
			default:
				reason = message
			}
			if failure.Detail != "" {
				a.logger.Warn("journey discovery validation", "project_id", job.ProjectID, "rule", failure.Detail)
			}
		}
		a.logger.Warn("journey discovery interrupted", "project_id", job.ProjectID, "reason", reason)
	}
	if err := a.store.FinishJourneyScan(finish, job, proposal, reason); err != nil && !errors.Is(err, qa.ErrConflict) {
		a.logger.Error("record journey discovery", "project_id", job.ProjectID, "error", err)
	}
}

func (a *API) discoverJourneys(ctx context.Context, job qa.JourneyScan) (*qa.Proposal, error) {
	sources, err := a.store.ProjectSources(ctx, job.ProjectID)
	if err != nil || len(sources) == 0 {
		return nil, err
	}
	in := journeyDiscoveryInput(job.Settings)
	in.AuthorizeSubmission = func(call context.Context) error { return a.store.AuthorizeJourneyScan(call, job) }
	if err := a.planner.Validate(in, ""); err != nil {
		return nil, err
	}
	var previous []qa.SourceSurvey
	if job.Previous != nil && job.Previous.WholeApp != nil {
		previous = job.Previous.WholeApp.Sources
	}
	surveys := make([]qa.SourceSurvey, 0, len(sources))
	for i, source := range sources {
		progress := fmt.Sprintf("Reading %s · repository %d of %d", source.Repository, i+1, len(sources))
		if err := a.store.SaveJourneyScanProgress(ctx, job, progress); err != nil {
			return nil, err
		}
		token, err := a.sourceToken(job.ProjectID, source)
		if err != nil {
			return nil, repository.ErrAccess
		}
		if i == len(job.Work) {
			job.Work = append(job.Work, qa.SurveyWork{})
		}
		work := &job.Work[i]
		if work.SourceID == "" || work.Status == "unavailable" {
			*work, err = a.startSourceSurvey(ctx, in, "", token, job.ProjectID, source, previous)
			if err != nil {
				return nil, err
			}
		}
		if work.SourceID != source.ID || work.Ref != source.Ref || work.Role != source.Role {
			return nil, errSourcesChanged
		}
		for len(work.Pending) > 0 {
			work.Status = "scanning"
			if err := a.store.SaveJourneyScanProgress(ctx, job, fmt.Sprintf("%s · batch %d of %d", progress, work.BatchesRead+1, work.Batches)); err != nil {
				return nil, err
			}
			if err := a.readSurveyBatch(ctx, in, "", token, work); err != nil {
				return nil, err
			}
		}
		surveys = append(surveys, work.SourceSurvey)
	}
	if !slices.ContainsFunc(surveys, func(s qa.SourceSurvey) bool { return s.Status != "unavailable" }) {
		return nil, repository.ErrUpstream
	}
	if err := a.store.SaveJourneyScanProgress(ctx, job, "Comparing journeys with saved setup and approved checks…"); err != nil {
		return nil, err
	}
	in.WholeApp = true
	in, _, err = a.prepareProposal(ctx, job.ProjectID, in, "")
	if err != nil {
		return nil, err
	}
	if err := a.addProjectEvidence(ctx, job.ProjectID, &in, in.Prompt); err != nil {
		return nil, err
	}
	proposal, err := a.wholeAppProposal(ctx, job.ProjectID, in, "", surveys, false)
	if err != nil {
		return nil, err
	}
	proposal.DiscoveryID = in.DiscoveryID
	proposal.Evidence = in.Evidence
	return &proposal, nil
}
