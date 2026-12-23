package repository

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
)

func TestInventoryExcludesUnsafeAndGeneratedFilesWithoutReadingContents(t *testing.T) {
	for _, provider := range []string{"github", "azure"} {
		t.Run(provider, func(t *testing.T) {
			calls := 0
			client := New(roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				if strings.Contains(r.URL.Path, "/commits/") {
					if provider == "azure" {
						return response(200, `{"commitId":"`+commitSHA+`","treeId":"`+treeSHA+`"}`), nil
					}
					return response(200, `{"sha":"`+commitSHA+`","commit":{"tree":{"sha":"`+treeSHA+`"}}}`), nil
				}
				if !strings.Contains(r.URL.Path, "/trees/") {
					t.Fatalf("unexpected content read: %s", r.URL)
				}
				entries := `[{"path":"app.tsx","mode":"100644","type":"blob","size":50,"sha":"` + blobSHA + `"},{"path":".env","mode":"100644","type":"blob","size":10,"sha":"` + blobSHA + `"},{"path":"node_modules","mode":"040000","type":"tree","sha":"` + treeSHA + `"},{"path":"logo.png","mode":"100644","type":"blob","size":10,"sha":"` + blobSHA + `"},{"path":"link.ts","mode":"120000","type":"blob","size":5,"sha":"` + blobSHA + `"},{"path":"huge.ts","mode":"100644","type":"blob","size":40001,"sha":"` + blobSHA + `"}]`
				body := `{"sha":"` + treeSHA + `","tree":` + entries + `}`
				if provider == "azure" {
					entries = strings.NewReplacer(`"path":`, `"relativePath":`, `"type":`, `"gitObjectType":`, `"sha":`, `"objectId":`).Replace(entries)
					body = `{"objectId":"` + treeSHA + `","treeEntries":` + entries + `}`
				}
				return response(200, body), nil
			}))
			repo := "owner/repo"
			if provider == "azure" {
				repo = "https://dev.azure.com/org/project/_git/repo"
			}
			got, err := client.Inventory(context.Background(), Input{Provider: provider, Repository: repo, Ref: commitSHA, Role: "frontend"}, "")
			if err != nil || got.CommitSHA != commitSHA || len(got.Files) != 1 || got.Files[0].Path != "app.tsx" || got.Excluded != 5 || calls != 2 {
				t.Fatalf("inventory=%+v calls=%d err=%v", got, calls, err)
			}
		})
	}
}

func TestInventoryRefusesTruncationAndUnboundedTrees(t *testing.T) {
	for _, truncated := range []bool{true, false} {
		client := New(roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if strings.Contains(r.URL.Path, "/commits/") {
				return response(200, `{"sha":"`+commitSHA+`","commit":{"tree":{"sha":"`+treeSHA+`"}}}`), nil
			}
			if truncated {
				return response(200, `{"sha":"`+treeSHA+`","truncated":true}`), nil
			}
			return response(200, `{"sha":"`+treeSHA+`","tree":[{"path":"recursive","type":"tree","mode":"040000","sha":"`+treeSHA+`"}]}`), nil
		}))
		_, err := client.Inventory(context.Background(), Input{Repository: "owner/repo", Ref: "main", Role: "frontend"}, "")
		want := ErrInventoryLimit
		if truncated {
			want = ErrUpstream
		}
		if !errors.Is(err, want) {
			t.Fatalf("want %v, got %v", want, err)
		}
	}
}

func TestSurveyFallsBackToDirectoriesWhenWholeTreeIsTooLarge(t *testing.T) {
	client := New(roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if strings.Contains(r.URL.Path, "/commits/") {
			return response(200, `{"sha":"`+commitSHA+`","commit":{"tree":{"sha":"`+treeSHA+`"}}}`), nil
		}
		if r.URL.Query().Get("recursive") == "1" {
			return response(200, strings.Repeat(" ", maxMetadataBytes/2+1)), nil
		}
		return response(200, `{"sha":"`+treeSHA+`","tree":[{"path":"app.ts","mode":"100644","type":"blob","size":20,"sha":"`+blobSHA+`"}]}`), nil
	}))
	got, err := client.SurveyInventory(context.Background(), Input{Repository: "owner/repo", Ref: "main", Role: "frontend"}, "")
	if err != nil || got.Partial || len(got.Files) != 1 || got.Files[0].Path != "app.ts" {
		t.Fatalf("did not recover inventory: %+v %v", got, err)
	}
}

func TestPublicIndexIsBoundToTheProjectRevisionAndEligibilityRules(t *testing.T) {
	in := Input{Provider: "github", Repository: "shop/backend", Ref: commitSHA}
	original := Inventory{CommitSHA: commitSHA, Files: []Candidate{{Path: "src/main.go", Size: 175}}, blobs: map[string]string{"src/main.go": blobSHA}, Partial: true, Excluded: 2}
	saved := original.PublicIndex(in.Repository)
	restored, ok := saved.Restore(in)
	if !ok || !restored.Partial || restored.Excluded != 2 || len(restored.Files) != 1 || restored.Files[0] != original.Files[0] {
		t.Fatal("lost revision or limits")
	}
	batches, err := restored.SurveyBatches([]string{"src/main.go"})
	if err != nil || len(batches) != 1 || len(batches[0]) != 1 || batches[0][0].SHA != blobSHA {
		t.Fatal("lost blob identity", err)
	}
	for _, request := range []Input{
		{Provider: "github", Repository: "shop/frontend", Ref: commitSHA},
		{Provider: "github", Repository: in.Repository, Ref: treeSHA},
		{Provider: "azure", Repository: in.Repository, Ref: commitSHA},
		{Provider: "github", Repository: in.Repository, Ref: "main"},
	} {
		if _, ok := saved.Restore(request); ok {
			t.Fatal("index used on a different revision or repository", request)
		}
	}
	for _, bad := range []SurveyFile{
		{Path: "src/.env", SHA: blobSHA}, {Path: "node_modules/dep.js", SHA: blobSHA},
		{Path: "../other.go", SHA: blobSHA}, {Path: "user.go", SHA: "missing"},
		{Path: "user.go", SHA: blobSHA, Size: -1}, {Path: "user.go", SHA: blobSHA, Size: maxBytes + 1},
	} {
		changed := saved
		changed.Files = []SurveyFile{bad}
		if _, ok := changed.Restore(in); ok {
			t.Fatal("ineligible file reused", bad)
		}
	}
	saved.Files = append(saved.Files, saved.Files[0])
	if _, ok := saved.Restore(in); ok {
		t.Fatal("duplicate path accepted")
	}
}
