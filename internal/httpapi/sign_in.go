package httpapi

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/Chibuoyimm/qa-agent/internal/planner"
	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

// Looking up sign-in is read-only. The user reviews the controls before the
// separate approval and verification request can use a browser account.
func (a *API) findSignIn(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Provider         string            `json:"provider"`
		Model            string            `json:"model"`
		CredentialMode   string            `json:"credential_mode"`
		ChatGPTProfileID string            `json:"chatgpt_profile_id"`
		Consent          bool              `json:"consent"`
		Refs             map[string]string `json:"refs"`
	}
	if !decodeJSONLimit(w, r, &req, 32768) {
		return
	}
	ctx := r.Context()
	if deadline, ok := ctx.Deadline(); ok {
		_ = http.NewResponseController(w).SetWriteDeadline(deadline.Add(5 * time.Second))
	}
	project := r.PathValue("id")
	if _, err := a.store.GetProject(ctx, project); err != nil {
		a.fail(w, err)
		return
	}
	roots, err := a.store.ProjectSources(ctx, project)
	if err != nil {
		a.fail(w, err)
		return
	}
	if len(roots) == 0 {
		writeError(w, http.StatusBadRequest, "Connect a repository with the sign-in screen or set up sign-in manually.")
		return
	}
	// Bind consent to exactly the connections and revisions shown at review.
	for _, root := range roots {
		if ref, ok := req.Refs[root.ID]; !ok || root.Ref != ref || len(req.Refs) != len(roots) {
			writeError(w, http.StatusConflict, "The connected repositories changed. Review the current list and try again.")
			return
		}
	}
	in := planner.Input{
		SignIn: true, Prompt: "Find the application sign-in page, login form, submit button, and a stable signed-in control on the destination page.",
		Context:  "Sign-in discovery from connected source files.",
		Provider: req.Provider, Model: req.Model, CredentialMode: req.CredentialMode, ChatGPTProfileID: req.ChatGPTProfileID, Consent: req.Consent,
		WorkspaceID: r.Header.Get("X-QA-Anthropic-Workspace"),
	}
	key := r.Header.Get("X-QA-Provider-Key")
	if err := a.planner.Validate(in, key); err != nil {
		a.fail(w, err)
		return
	}
	budget := min(84000, 220000/len(roots))
	sources, files, err := a.readSetupSources(ctx, project, roots, in, key, in.Prompt, budget, nil)
	if err != nil {
		a.fail(w, err)
		return
	}
	var body strings.Builder
	for i, source := range sources {
		if len(source.Paths) == 0 {
			if source.Note == "" {
				sources[i].Note = "No readable source files in this revision."
			}
			continue
		}
		fmt.Fprintf(&body, "\nSource index %d (%s, %s)\n%s\n", i, source.Repository, roots[i].Role, files[i])
	}
	options := []planner.SignInOption{}
	if body.Len() > 0 {
		in.Context = body.String()
		options, err = a.planner.FindSignIn(ctx, in, key, files)
		if err != nil {
			a.fail(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, struct {
		Options []planner.SignInOption `json:"options"`
		Sources []qa.SetupSource       `json:"sources"`
	}{options, sources})
}

func (a *API) verifySignIn(w http.ResponseWriter, r *http.Request) {
	var in qa.SignInInput
	if !decodeJSONLimit(w, r, &in, 16384) {
		return
	}
	discovery, err := a.store.VerifySignIn(r.Context(), r.PathValue("id"), in)
	if err != nil {
		a.fail(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, discovery)
}
