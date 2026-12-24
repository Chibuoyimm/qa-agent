package httpapi

import (
	"net/http"
	"strconv"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

func (a *API) journeyHistory(w http.ResponseWriter, r *http.Request) {
	h, err := a.store.JourneyHistory(r.Context(), r.PathValue("id"), r.PathValue("journey"))
	if err != nil {
		a.fail(w, err)
		return
	}
	writeJSON(w, 200, h)
}

func (a *API) compareJourney(w http.ResponseWriter, r *http.Request) {
	from, errFrom := strconv.Atoi(r.URL.Query().Get("from"))
	to, errTo := strconv.Atoi(r.URL.Query().Get("to"))
	if errFrom != nil || errTo != nil {
		a.fail(w, qa.ErrInvalid)
		return
	}
	diff, err := a.store.CompareVersions(r.Context(), r.PathValue("id"), r.PathValue("journey"), from, to)
	if err != nil {
		a.fail(w, err)
		return
	}
	writeJSON(w, 200, diff)
}

func (a *API) draftJourneyEdit(w http.ResponseWriter, r *http.Request) {
	var in qa.JourneyEditInput
	if !decodeJSONLimit(w, r, &in, 4<<20) {
		return
	}
	draft, err := a.store.DraftJourneyEdit(r.Context(), r.PathValue("id"), r.PathValue("journey"), in)
	if err != nil {
		a.fail(w, err)
		return
	}
	writeJSON(w, 201, draft)
}

func (a *API) getJourneyEdit(w http.ResponseWriter, r *http.Request) {
	draft, err := a.store.JourneyEdit(r.Context(), r.PathValue("id"), r.PathValue("edit"))
	if err != nil {
		a.fail(w, err)
		return
	}
	writeJSON(w, 200, draft)
}

func (a *API) discardJourneyEdit(w http.ResponseWriter, r *http.Request) {
	var in struct{}
	if !decodeJSON(w, r, &in) {
		return
	}
	draft, err := a.store.DiscardJourneyEdit(r.Context(), r.PathValue("id"), r.PathValue("edit"))
	if err != nil {
		a.fail(w, err)
		return
	}
	writeJSON(w, 200, draft)
}

func (a *API) approveJourneyEdit(w http.ResponseWriter, r *http.Request) {
	var in qa.EditApproval
	if !decodeJSON(w, r, &in) {
		return
	}
	draft, err := a.store.ApproveJourneyEdit(r.Context(), r.PathValue("id"), r.PathValue("edit"), in, a.FixtureProfiles)
	if err != nil {
		a.fail(w, err)
		return
	}
	writeJSON(w, 200, draft)
}
