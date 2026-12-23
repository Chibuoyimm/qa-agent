package httpapi_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

type discoveryFixture struct {
	frontendUpdated atomic.Bool
	inferredBatches atomic.Int32
	publicTrees     atomic.Int32
	privateTrees    atomic.Int32
	publicReads     atomic.Int32
}

var updatedFrontendSHA = strings.Repeat("c", 40)

// Exercise the real consumer with the public and private repositories from
// TestWholeApp. No browser, operator prompt or worker starts the discovery.
func checkJourneyDiscovery(t *testing.T, base, project, sha string, fixture *discoveryFixture) {
	root := base + "/api/projects/" + project
	request := func(method, suffix, credential string, input any, want int, output any) {
		t.Helper()
		data, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(t.Context(), method, root+suffix, bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+credential)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil || resp.StatusCode != want {
			t.Fatalf("%s %s status %d (want %d), %v", method, suffix, resp.StatusCode, want, err)
		}
		if bytes.Contains(body, []byte("test-private-read-credential")) || bytes.Contains(body, []byte("pending_files")) {
			t.Fatal("source access exposed")
		}
		if output != nil {
			if err := json.Unmarshal(body, output); err != nil {
				t.Fatal(err)
			}
		}
	}
	const endpoint = "/journey-discovery"
	get := func() qa.JourneyDiscovery {
		t.Helper()
		var out qa.JourneyDiscovery
		request("GET", endpoint, "operator", nil, 200, &out)
		return out
	}
	if get().Status != "off" {
		t.Fatal("connection enabled sharing without permission")
	}
	request("GET", endpoint, "worker", nil, 401, nil)
	settings := map[string]any{"provider": "openai", "credential_mode": "managed", "model": "fixture", "enabled": true}
	request("PUT", endpoint, "operator", settings, 400, nil)
	settings["consent"] = true
	settings["credential_mode"] = "byok"
	request("PUT", endpoint, "operator", settings, 400, nil)
	settings["credential_mode"] = "managed"
	request("PUT", endpoint, "operator", settings, 200, nil)
	awaitScan := func() qa.JourneyDiscovery {
		t.Helper()
		deadline := time.Now().Add(15 * time.Second)
		scan := get()
		for scan.Status == "queued" || scan.Status == "scanning" {
			if time.Now().After(deadline) {
				t.Fatal("discovery did not finish", scan.Progress)
			}
			time.Sleep(60 * time.Millisecond)
			scan = get()
		}
		return scan
	}
	scan := awaitScan()
	if scan.Status != "ready" || scan.Proposal == nil || len(scan.Proposal.Scenarios) != 2 || len(scan.Proposal.WholeApp.NeedsSetup) != 1 || scan.TaskID != "" {
		t.Fatal("expected two ready, one blocked, and no created task", scan.Status, scan.Progress)
	}
	sources := scan.Proposal.WholeApp.Sources
	if len(sources) != 2 || sources[0].CommitSHA != sha || sources[1].CommitSHA != sha || sources[0].BatchesRead != 2 || sources[1].BatchesRead != 1 {
		t.Fatal("did not finish both repositories")
	}
	for _, check := range scan.Proposal.Scenarios {
		if check.Approved {
			t.Fatal("discovery approved a check")
		}
	}
	request("POST", endpoint+"/review", "operator", map[string]any{"version": scan.Version, "item": "ready:0", "scenarios": []string{"changed"}}, 400, nil)
	request("POST", "/repository-sources/"+sources[0].SourceID+"/revision", "operator", map[string]string{"previous_ref": "main", "ref": "main"}, 200, nil)
	if again := get(); again.Status != "ready" || again.Version != scan.Version {
		t.Fatal("duplicate scan for the same revision")
	}
	// The branch name stays the same. Resolve both commits again, but only
	// send the one changed frontend batch to the model.
	batches := fixture.inferredBatches.Load()
	fixture.frontendUpdated.Store(true)
	checkFrontend := func() {
		request("POST", "/repository-sources/"+sources[1].SourceID+"/revision", "operator", map[string]string{"previous_ref": "main", "ref": "main"}, 200, nil)
	}
	checkFrontend()
	updated := awaitScan()
	if updated.Version == scan.Version || updated.Status != "ready" || updated.Proposal == nil ||
		updated.Proposal.WholeApp.Sources[1].CommitSHA != updatedFrontendSHA || fixture.inferredBatches.Load() != batches+1 {
		t.Fatal("did not refresh just the changed repository", updated.Status, updated.Progress)
	}
	request("POST", endpoint+"/review", "operator", map[string]string{"version": scan.Version, "item": "ready:0"}, 409, nil)
	start := map[string]string{"version": updated.Version, "action": "start"}
	beforePublic, beforePrivate, beforeReads := fixture.publicTrees.Load(), fixture.privateTrees.Load(), fixture.publicReads.Load()
	request("POST", endpoint+"/prepare", "worker", start, 401, nil)
	request("POST", endpoint+"/prepare", "operator", map[string]string{"version": scan.Version, "action": "start"}, 409, nil)
	request("POST", endpoint+"/prepare", "operator", start, 200, nil)
	deadline := time.Now().Add(15 * time.Second)
	prepared := get()
	for prepared.Setup != nil && time.Now().Before(deadline) && prepared.Setup.Status != "failed" {
		time.Sleep(70 * time.Millisecond)
		prepared = get()
	}
	if prepared.Setup != nil || prepared.Version == updated.Version || prepared.Proposal == nil || len(prepared.Proposal.Scenarios) != 3 {
		t.Fatalf("did not finish setup %+v, %v", prepared.Setup, prepared.Progress)
	}
	whole := prepared.Proposal.WholeApp
	if fixture.publicTrees.Load() != beforePublic || fixture.privateTrees.Load() != beforePrivate+1 || fixture.publicReads.Load() <= beforeReads {
		t.Fatal("preparation should reuse the public index, read public content again and recheck private access")
	}
	check := prepared.Proposal.Scenarios[2]
	if whole.Preparation == nil || len(whole.Preparation.Items) != 1 || whole.Preparation.Items[0].Status != "ready" ||
		len(whole.NeedsSetup) != 0 || check.Approved || len(check.Steps) != 5 || check.Steps[3].TestID != "cancel" {
		t.Fatal("did not apply review feedback or preserve the approval boundary")
	}
	request("POST", endpoint+"/review", "operator", map[string]string{"version": updated.Version, "item": "setup:0"}, 409, nil)
	request("POST", "/repository-sources/"+sources[0].SourceID+"/revision", "operator", map[string]string{"previous_ref": "main", "ref": "release"}, 200, nil)
	if queued := get(); queued.Status != "queued" || queued.Version == updated.Version || queued.Proposal != nil {
		t.Fatal("new ref did not retire old suggestions")
	}
	request("POST", endpoint+"/review", "operator", map[string]string{"version": updated.Version, "item": "ready:0"}, 409, nil)
	request("PUT", endpoint, "operator", map[string]bool{"enabled": false}, 200, nil)
	fixture.frontendUpdated.Store(false)
	checkFrontend()
	request("POST", "/repository-sources/"+sources[0].SourceID+"/revision", "operator", map[string]string{"previous_ref": "release", "ref": "main"}, 200, nil)
	var tasks []qa.TestingTask
	request("GET", "/tasks", "operator", nil, 200, &tasks)
	if len(tasks) != 0 || get().Status != "off" {
		t.Fatal("automatic work left a request behind")
	}
}
