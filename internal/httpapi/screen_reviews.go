package httpapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image/png"
	"io"
	"net/http"
	"os"
	"time"

	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

const maxScreenBytes = 3 << 20

// Preview and provider requests share the exact same path, digest check and
// PNG encoding. Only pixels leave the evidence directory, never file metadata.
func readScreen(root *os.Root, path, digest string) []byte {
	file, err := root.Open(path)
	if err != nil {
		return nil
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxScreenBytes {
		return nil
	}
	data, err := io.ReadAll(io.LimitReader(file, maxScreenBytes+1))
	if err != nil || len(data) > maxScreenBytes {
		return nil
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != digest {
		return nil
	}
	config, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width != 1280 || config.Height != 720 {
		return nil
	}
	image, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return nil
	}
	var pixels bytes.Buffer
	if png.Encode(&pixels, image) != nil || pixels.Len() > maxScreenBytes {
		return nil
	}
	return pixels.Bytes()
}

var (
	errScreenUnavailable = errors.New("A selected screen is missing, changed or has expired. Deselect it or recheck the app.")
	errScreenLimit       = errors.New("The selected images exceed 12 MB. Select fewer screens.")
)

func (a *API) selectedScreens(ctx context.Context, runID string, digests []string, compareReview string) ([][]byte, []qa.ScreenTarget, error) {
	run, err := a.store.ScreenReviewRun(ctx, runID, compareReview != "")
	if err != nil {
		return nil, nil, err
	}
	if a.ArtifactDirectory == "" {
		return nil, nil, errScreenUnavailable
	}
	root, err := os.OpenRoot(a.ArtifactDirectory)
	if err != nil {
		return nil, nil, errScreenUnavailable
	}
	defer root.Close()
	images, err := readSelectedScreens(ctx, root, run, digests)
	if compareReview == "" || len(images) == 0 {
		return images, nil, err
	}
	targets := run.ScreenTargets(compareReview, digests[:len(images)])
	for i, target := range targets {
		if !target.CanVerify {
			continue
		}
		// Compare the normalized pixels locally. A changed file name, PNG
		// encoding or private metadata is not a changed user experience.
		for _, prior := range target.Previous {
			var old []byte
			for _, path := range prior.PriorPaths() {
				if ctx.Err() != nil {
					return nil, nil, ctx.Err()
				}
				if old = readScreen(root, path, prior.ScreenID); old != nil {
					break
				}
			}
			if old == nil || bytes.Equal(images[target.Screen-1], old) {
				targets[i].CanVerify = false
				break
			}
		}
	}
	return images, targets, err
}

func readSelectedScreens(ctx context.Context, root *os.Root, run qa.Run, digests []string) ([][]byte, error) {
	var images [][]byte
	size := 0
	for _, digest := range digests {
		var image []byte
		for _, path := range run.ReviewScreenPaths(digest) {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			image = readScreen(root, path, digest)
			if image != nil {
				break
			}
		}
		if image == nil {
			return images, errScreenUnavailable
		}
		size += len(image)
		if size > 12<<20 {
			// A full review picks up this image in the next batch.
			// Manual selections still require the entire group to fit.
			return images, errScreenLimit
		}
		images = append(images, image)
	}
	return images, nil
}

func (a *API) previewScreen(w http.ResponseWriter, r *http.Request) {
	images, _, err := a.selectedScreens(r.Context(), r.PathValue("run_id"), []string{r.PathValue("digest")}, "")
	if err != nil {
		a.screenError(w, err)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'")
	_, _ = w.Write(images[0])
}

type screenRequest struct {
	AllScreens       bool     `json:"all_screens,omitempty"`
	CompareFindings  bool     `json:"compare_findings,omitempty"`
	RequestID        string   `json:"request_id"`
	ScreenIDs        []string `json:"screen_ids"`
	Provider         string   `json:"provider"`
	Model            string   `json:"model"`
	CredentialMode   string   `json:"credential_mode"`
	ChatGPTProfileID string   `json:"chatgpt_profile_id,omitempty"`
	Consent          bool     `json:"consent"`
}

func (a *API) reviewScreens(w http.ResponseWriter, r *http.Request) {
	var req screenRequest
	if !decodeJSONLimit(w, r, &req, 8192) {
		return
	}
	key := r.Header.Get("X-QA-Provider-Key")
	in := planner.Input{
		Provider: req.Provider, Model: req.Model, CredentialMode: req.CredentialMode,
		ChatGPTProfileID: req.ChatGPTProfileID, Consent: req.Consent,
		WorkspaceID: r.Header.Get("X-QA-Anthropic-Workspace"),
	}
	if err := a.planner.ValidateScreenReview(in, key); err != nil {
		a.screenError(w, err)
		return
	}
	// The key stays in this request. A retry with the same selection and
	// account cannot spend usage twice, even if the client lost its response.
	raw, err := json.Marshal(req)
	if err != nil {
		a.fail(w, err)
		return
	}
	fingerprint := sha256.Sum256(append(raw, in.WorkspaceID...))
	if req.AllScreens {
		if len(req.ScreenIDs) > 0 || len(r.Header.Values("X-QA-Provider-Key")) > 0 || len(r.Header.Values("X-QA-Anthropic-Workspace")) > 0 ||
			(req.CredentialMode != "managed" && req.CredentialMode != "chatgpt") {
			writeError(w, http.StatusBadRequest, "Use the project's automatic review connection to review all screens.")
			return
		}
		settings := qa.ScreenReviewSettings{Enabled: true, AllScreens: true, CompareFindings: req.CompareFindings, Provider: req.Provider, Model: req.Model, CredentialMode: req.CredentialMode, ChatGPTProfileID: req.ChatGPTProfileID}
		review, fresh, err := a.store.RequestAllScreens(r.Context(), r.PathValue("run_id"), req.RequestID, settings, hex.EncodeToString(fingerprint[:]))
		if errors.Is(err, qa.ErrConflict) {
			writeError(w, http.StatusConflict, "Check the current automatic review settings and wait for any active review to finish.")
			return
		}
		if err != nil {
			a.screenError(w, err)
			return
		}
		if !fresh {
			writeJSON(w, http.StatusOK, review)
			return
		}
		writeJSON(w, http.StatusAccepted, review)
		return
	}
	review, fresh, err := a.store.BeginScreenReview(r.Context(), qa.ScreenReview{
		ID: req.RequestID, RunID: r.PathValue("run_id"), Provider: req.Provider, Model: req.Model, ScreenIDs: req.ScreenIDs, CompareFindings: req.CompareFindings,
	}, hex.EncodeToString(fingerprint[:]))
	if err != nil {
		a.screenError(w, err)
		return
	}
	if !fresh {
		writeJSON(w, http.StatusOK, review)
		return
	}
	var assessment *qa.ScreenAssessment
	var compareReview string
	if review.CompareFindings {
		compareReview = review.ID
	}
	images, targets, reviewErr := a.selectedScreens(r.Context(), review.RunID, review.ScreenIDs, compareReview)
	in.ScreenTargets = targets
	if reviewErr == nil {
		assessment, reviewErr = a.planner.ReviewScreens(r.Context(), in, key, images)
	}
	// Disconnection cancels inference, but we still record the final state.
	finish, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer cancel()
	completed, err := a.store.FinishScreenReview(finish, review.RunID, review.ID, assessment, "")
	if err != nil {
		a.screenError(w, err)
		return
	}
	if reviewErr != nil {
		a.screenError(w, reviewErr)
		return
	}
	writeJSON(w, http.StatusCreated, completed)
}

func (a *API) screenError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errScreenUnavailable):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, errScreenLimit):
		writeError(w, http.StatusRequestEntityTooLarge, err.Error())
	case errors.Is(err, qa.ErrConflict):
		writeError(w, http.StatusConflict, "Finish the current run or review before starting another screen review.")
	case errors.Is(err, planner.ErrTimeout), errors.Is(err, context.DeadlineExceeded):
		writeError(w, http.StatusGatewayTimeout, "The screen review timed out. Try fewer screens.")
	case errors.Is(err, planner.ErrBusy):
		writeError(w, http.StatusTooManyRequests, "The model is busy. Try the review again shortly.")
	case errors.Is(err, planner.ErrSubscriptionCapability), errors.Is(err, planner.ErrProviderRequest):
		writeError(w, http.StatusBadGateway, "The provider declined this review. Choose a model that accepts images or try fewer screens.")
	case errors.Is(err, planner.ErrInvalidResponse), errors.Is(err, planner.ErrIncompleteResponse), errors.Is(err, planner.ErrResponseLimit), errors.Is(err, planner.ErrUpstream):
		writeError(w, http.StatusBadGateway, "The model did not return a usable screen review. Check the model and try again.")
	case errors.Is(err, planner.ErrUnavailable):
		writeError(w, http.StatusServiceUnavailable, "Connect a model that accepts images to review screens.")
	case errors.Is(err, context.Canceled):
		return
	default:
		a.fail(w, err)
	}
}
