package httpapi

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/Chibuoyimm/qa-agent/internal/chatgpt"
	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

func (a *API) getScreenReviewSettings(w http.ResponseWriter, r *http.Request) {
	settings, err := a.store.ScreenReviewSettings(r.Context(), r.PathValue("id"))
	if err != nil {
		a.fail(w, err)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, http.StatusOK, settings)
}

func (a *API) saveScreenReviewSettings(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Enabled          *bool  `json:"enabled"`
		AllScreens       bool   `json:"all_screens"`
		CompareFindings  bool   `json:"compare_findings"`
		Consent          bool   `json:"consent"`
		Provider         string `json:"provider"`
		Model            string `json:"model"`
		CredentialMode   string `json:"credential_mode"`
		ChatGPTProfileID string `json:"chatgpt_profile_id"`
	}
	if !decodeJSONLimit(w, r, &req, 2048) {
		return
	}
	if req.Enabled == nil {
		writeError(w, http.StatusBadRequest, "Choose whether to review new runs automatically.")
		return
	}
	if len(r.Header.Values("X-QA-Provider-Key")) > 0 || len(r.Header.Values("X-QA-Anthropic-Workspace")) > 0 {
		writeError(w, http.StatusBadRequest, "Automatic reviews cannot use one-time credentials.")
		return
	}
	var settings qa.ScreenReviewSettings
	if *req.Enabled {
		if !req.Consent || (req.CredentialMode != "chatgpt" && req.CredentialMode != "managed") {
			writeError(w, http.StatusBadRequest, "Confirm automatic screen sharing with a connected ChatGPT account or workspace model.")
			return
		}
		if a.ArtifactDirectory == "" || a.planner == nil {
			writeError(w, http.StatusServiceUnavailable, "Connect a review model and a shared screenshot directory first.")
			return
		}
		settings = qa.ScreenReviewSettings{
			Enabled: true, AllScreens: req.AllScreens, CompareFindings: req.CompareFindings, Provider: req.Provider, Model: req.Model, CredentialMode: req.CredentialMode, ChatGPTProfileID: req.ChatGPTProfileID,
		}
		if err := a.planner.ValidateScreenReview(automaticReviewInput(settings), ""); err != nil {
			a.screenError(w, err)
			return
		}
		if settings.CredentialMode == "chatgpt" {
			if err := a.planner.ValidateChatGPTModel(r.Context(), settings.ChatGPTProfileID, settings.Model); err != nil {
				a.screenError(w, err)
				return
			}
		}
	}
	if err := a.store.SetScreenReviewSettings(r.Context(), r.PathValue("id"), settings); err != nil {
		a.fail(w, err)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, http.StatusOK, settings)
}

func automaticReviewInput(settings qa.ScreenReviewSettings) planner.Input {
	return planner.Input{
		Provider: settings.Provider, Model: settings.Model, CredentialMode: settings.CredentialMode,
		ChatGPTProfileID: settings.ChatGPTProfileID, Consent: settings.Enabled,
	}
}

// RunAutomaticScreenReviews owns one bounded consumer per server. A run is
// already final before a job can be claimed. The queue survives restarts.
func (a *API) RunAutomaticScreenReviews(ctx context.Context) {
	idle := time.NewTicker(time.Second)
	defer idle.Stop()
	for ctx.Err() == nil {
		job, found, err := a.store.ClaimScreenReview(ctx)
		if err != nil && ctx.Err() == nil {
			a.logger.Error("could not claim automatic screen review", "error", err)
		}
		if found {
			a.runAutomaticReview(ctx, job)
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-idle.C:
		}
	}
}

func (a *API) runAutomaticReview(parent context.Context, job qa.AutomaticScreenReview) {
	ctx, cancel := context.WithTimeout(parent, 210*time.Second)
	defer cancel()
	var assessment *qa.ScreenAssessment
	var compareReview string
	if job.Settings.CompareFindings {
		compareReview = job.ID
	}
	images, targets, err := a.selectedScreens(ctx, job.RunID, job.ScreenIDs, compareReview)
	missing := errors.Is(err, errScreenUnavailable) && job.Settings.AllScreens
	// Commit a usable prefix first. On the next claim, skip only the
	// unavailable file instead of losing the rest of the run.
	if err == nil || ((errors.Is(err, errScreenLimit) || missing) && len(images) > 0) {
		in := automaticReviewInput(job.Settings)
		in.PriorScreenFindings = job.PriorFindings
		in.ScreenTargets = targets
		in.AuthorizeSubmission = func(ctx context.Context) error {
			return a.store.SubmitScreenReview(ctx, job, len(images))
		}
		assessment, err = a.planner.ReviewScreens(ctx, in, "", images)
	}
	finish, stop := context.WithTimeout(context.WithoutCancel(parent), 5*time.Second)
	defer stop()
	var saveErr error
	if missing && len(images) == 0 {
		saveErr = a.store.SkipMissingScreen(finish, job)
	} else {
		saveErr = a.store.FinishScreenBatch(finish, job, assessment, automaticReviewReason(err))
	}
	// Opting out may already have recorded a skipped review.
	if saveErr != nil && !errors.Is(saveErr, qa.ErrConflict) {
		a.logger.Error("could not record automatic screen review", "run", job.RunID, "error", saveErr)
	}
}

// These fixed messages are stored in Results. Provider bodies, account
// details and filesystem errors must never be copied into a review.
func automaticReviewReason(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, errScreenUnavailable):
		return "A masked screen is missing, changed or expired. No images were sent. Choose the available screens to retry."
	case errors.Is(err, errScreenLimit):
		return "The screens exceed 12 MB. No images were sent. Select fewer screens to retry."
	case errors.Is(err, planner.ErrTimeout), errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
		return "The automatic review timed out or was interrupted. You can retry it manually."
	case errors.Is(err, chatgpt.ErrUsageLimit):
		return "The ChatGPT plan has reached its usage limit. Try again when usage is available."
	case errors.Is(err, planner.ErrProviderQuota):
		return "The provider reached a usage or rate limit. Check the workspace allowance or retry later."
	case errors.Is(err, planner.ErrProviderUnavailable), errors.Is(err, planner.ErrSubscriptionUnavailable), errors.Is(err, chatgpt.ErrUpstream):
		return "The review provider was unavailable. You can retry later."
	case errors.Is(err, planner.ErrSubscriptionCapability), errors.Is(err, planner.ErrProviderRequest):
		return "The provider declined the review. Choose a model that accepts images or retry with fewer screens."
	case errors.Is(err, planner.ErrInvalid), errors.Is(err, planner.ErrUnavailable), errors.Is(err, planner.ErrProviderAuth),
		errors.Is(err, chatgpt.ErrInvalid), errors.Is(err, chatgpt.ErrReconnect), errors.Is(err, chatgpt.ErrUnavailable), errors.Is(err, planner.ErrSubscriptionDenied):
		return "The saved account or model is unavailable. Check AI connections or change the review model."
	default:
		return "The model did not return a usable review. You can retry it manually."
	}
}
