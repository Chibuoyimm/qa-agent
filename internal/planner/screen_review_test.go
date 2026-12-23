package planner

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/Chibuoyimm/qa-agent/internal/qa"
)

const singleFinding = `{"screen":2,"category":"clarity","priority":"medium","title":"Unclear action","observation":"Two buttons say Go.","impact":"The next action is ambiguous.","suggestion":"Name each destination."}`
const screenOutput = `{"screen_labels":["Home","Request form"],"findings":[` + singleFinding + `]}`

func TestScreenReviewContract(t *testing.T) {
	result, err := parseScreenReview(screenOutput, 2, nil)
	if err != nil || len(result.Findings) != 1 || result.ScreenLabels[result.Findings[0].Screen-1] != "Request form" {
		t.Fatal("finding is detached from its screen", result, err)
	}
	clean, err := parseScreenReview(`{"screen_labels":["Home"],"findings":[]}`, 1, nil)
	if err != nil || clean.Findings == nil || len(clean.Findings) != 0 {
		t.Fatal("empty findings should be a valid completed review", err)
	}
	for _, bad := range []string{
		`{}`, `{"findings":[]}`, `{"screen_labels":["One","Two"],"findings":null}`,
		screenOutput + `{}`, strings.Replace(screenOutput, "Home", " ", 1),
		strings.Replace(screenOutput, `"Home",`, "", 1),
		strings.Replace(screenOutput, "Home", "user@company.test", 1),
		strings.Replace(screenOutput, "Unclear action", "https://example.test", 1),
		strings.Replace(screenOutput, "Unclear action", "9beadb5c-6a3b-494e-9cbf-654c6ceb5d58", 1),
		strings.Replace(screenOutput, "Unclear action", strings.Repeat("x", 221), 1),
		strings.Replace(screenOutput, "Name each destination.", "", 1),
		strings.Replace(screenOutput, `"screen":2`, `"screen":0`, 1),
		strings.Replace(screenOutput, `"screen":2`, `"screen":3`, 1),
		strings.Replace(screenOutput, "medium", "block", 1),
		strings.Replace(screenOutput, "clarity", "other", 1),
		strings.Replace(screenOutput, `"category"`, `"actions":[],"category"`, 1),
		strings.Replace(screenOutput, singleFinding, singleFinding+","+singleFinding, 1),
	} {
		if got, err := parseScreenReview(bad, 2, nil); !errors.Is(err, ErrInvalidResponse) || got != nil {
			t.Errorf("accepted malformed or sensitive output %s", bad)
		}
	}
}

func TestScreenComparisonBudget(t *testing.T) {
	previous := []qa.ScreenFinding{
		{Title: "Missing", Observation: "http://example.test"},
		{Title: "Already grouped", Observation: "Duplicate", SameAs: 1},
	}
	if text, ids := screenComparison(previous); text != "" || len(ids) > 0 {
		t.Fatal("included sensitive or already linked observations")
	}
	for range 60 {
		previous = append(previous, qa.ScreenFinding{Title: "A label", Observation: strings.Repeat("word ", 159) + "label"})
	}
	text, ids := screenComparison(previous)
	if len(text) > 32<<10 || !ids[3] || ids[len(previous)] || len(ids) != strings.Count(text, `"finding_id"`) {
		t.Fatal("comparison data exceeded its budget or references no longer map back to their original positions")
	}
}

func TestReviewBatchReferences(t *testing.T) {
	for _, provider := range []string{"openai", "anthropic", "google"} {
		t.Run(provider, func(t *testing.T) {
			valid := strings.Replace(singleFinding, `"screen":2`, `"screen":2,"same_as":1`, 1)
			skipped := strings.Replace(strings.Replace(valid, "Unclear action", "Another issue", 1), `"same_as":1`, `"same_as":2`, 1)
			repeated := strings.Replace(valid, "Unclear action", "Different problem", 1)
			output := strings.Replace(screenOutput, singleFinding, strings.Join([]string{valid, skipped, repeated}, ","), 1)
			p, err := NewProviders([]ProviderSettings{{Provider: provider, Models: "vision", ManagedKey: "workspace-secret"}}, roundTripFunc(func(r *http.Request) (*http.Response, error) {
				body, err := io.ReadAll(r.Body)
				if err != nil || !bytes.Contains(body, []byte("Earlier caption")) || !bytes.Contains(body, []byte("Previously observed")) || bytes.Contains(body, []byte("private draft")) || bytes.Contains(body, []byte("example.test")) {
					t.Fatal("unexpected information in comparison", err)
				}
				if provider == "openai" {
					return providerReply("completed", output), nil
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(adapterReply(provider, output)))}, nil
			}))
			if err != nil {
				t.Fatal(err)
			}
			in := Input{Provider: provider, Model: "vision", CredentialMode: "managed", Consent: true, Prompt: "private draft",
				PriorScreenFindings: []qa.ScreenFinding{
					{Title: "Earlier caption", Observation: "Previously observed", Impact: "private draft", Suggestion: "private draft"},
					{Title: "Hidden", Observation: "contact@example.test"},
				}}
			got, err := p.ReviewScreens(t.Context(), in, "", [][]byte{{1}, {2}})
			if err != nil || len(got.Findings) != 3 || got.Findings[0].SameAs != 1 || got.Findings[1].SameAs != 0 || got.Findings[2].SameAs != 0 {
				t.Fatal("invalid link hid or changed a finding", got, err)
			}
		})
	}
}

func TestScreenReviewProviderRequestsAreImageOnly(t *testing.T) {
	images := [][]byte{[]byte("first-preview"), []byte("second-preview")}
	for _, provider := range []string{"openai", "anthropic", "google", "chatgpt"} {
		t.Run(provider, func(t *testing.T) {
			calls := 0
			route := provider
			if provider == "chatgpt" {
				route = "openai"
			}
			p, err := NewProviders([]ProviderSettings{{Provider: route, Models: "vision", ManagedKey: "workspace-secret"}}, roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				data, err := io.ReadAll(r.Body)
				if err != nil || !json.Valid(data) || !bytes.Contains(data, []byte("screen_labels")) {
					t.Fatal("missing review schema", err)
				}
				for _, private := range []string{"private prompt", "private context", "workspace-secret", "account-secret", "private-id", "api-key"} {
					if bytes.Contains(data, []byte(private)) {
						t.Error("unrelated content in review")
					}
				}
				first, second := base64.StdEncoding.EncodeToString(images[0]), base64.StdEncoding.EncodeToString(images[1])
				body := string(data)
				if strings.Count(body, first) != 1 || strings.Count(body, second) != 1 ||
					strings.Index(body, first) > strings.Index(body, second) || strings.Index(body, "Screen 1") < 0 || strings.Index(body, "Screen 2") < 0 {
					t.Fatal("missing, duplicated or reordered images")
				}
				if route == "openai" {
					if strings.Count(body, `"type":"input_image"`) != 2 || !strings.Contains(body, `"store":false`) ||
						!strings.Contains(body, "data:image/png;base64,"+first) || !strings.Contains(body, `"name":"qa_screen_review"`) {
						t.Fatal("incorrect vision contract")
					}
					if provider == "chatgpt" {
						if !strings.Contains(body, `"stream":true`) || strings.Contains(body, "max_output_tokens") ||
							r.Header.Get("Authorization") != "Bearer account-secret" {
							t.Fatal("incorrect subscription contract")
						}
						completed := strings.Replace(completedEvent(t), quotedText(t, validOutput), quotedText(t, screenOutput), 1)
						return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(completed))}, nil
					}
					return providerReply("completed", screenOutput), nil
				}
				if provider == "anthropic" && strings.Count(body, `"source":{"type":"base64","media_type":"image/png"`) != 2 {
					t.Error("incorrect Anthropic images")
				}
				if provider == "google" && strings.Count(body, `"inlineData":{"mimeType":"image/png"`) != 2 {
					t.Error("incorrect Gemini images")
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(adapterReply(provider, screenOutput)))}, nil
			}))
			if err != nil {
				t.Fatal(err)
			}
			in := Input{Provider: route, Model: "vision", CredentialMode: "byok", Consent: true, Prompt: "private prompt", Context: "private context", RepositorySnapshotIDs: []string{"private-id"}}
			if provider == "chatgpt" {
				in.screens = images
				response, err := p.streamSubscription(context.Background(), in, "account-secret", draftSpec{screenInstructions, "qa_screen_review", screenSchema})
				if err != nil {
					t.Fatal(err)
				}
				out, err := openAIOutput(response)
				if err != nil || out != screenOutput {
					t.Error("subscription response", err)
				}
			} else {
				output, err := p.ReviewScreens(context.Background(), in, "api-key", images)
				if err != nil || len(output.Findings) != 1 || output.Findings[0].Screen != 2 {
					t.Fatal("invalid review", err)
				}
			}
			if calls != 1 {
				t.Fatal("unexpected number of provider requests", calls)
			}
		})
	}
}

func TestAutomaticReviewRechecksPermissionBeforeSubmission(t *testing.T) {
	ctx := t.Context()
	client, _ := subscriptionFixture(t)
	defer client.Close()
	sent := 0
	authorized := false
	p, err := New("test-model", "workspace-secret", roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if !authorized || r.Header.Get("Authorization") != "Bearer subscription-token" {
			t.Fatal("submitted without project permission or substituted a different account")
		}
		sent++
		stream := strings.Replace(completedEvent(t), quotedText(t, validOutput), quotedText(t, screenOutput), 1)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(stream))}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	p.ChatGPT = client
	const account = "a31b37be-f14b-4891-a97e-1c8e297652f6"
	images := [][]byte{{1}, {2}}
	revoked := errors.New("opted out while preparing")
	in := Input{Provider: "openai", Model: "test-model", CredentialMode: "managed", Consent: true,
		AuthorizeSubmission: func(context.Context) error { return revoked }}
	if _, err := p.ReviewScreens(ctx, in, "", images); !errors.Is(err, revoked) {
		t.Fatal("workspace revocation", err)
	}
	in.CredentialMode, in.ChatGPTProfileID = "chatgpt", account
	if _, err := p.ReviewScreens(ctx, in, "", images); !errors.Is(err, revoked) {
		t.Fatal("ChatGPT revocation", err)
	}
	in.AuthorizeSubmission = func(context.Context) error { authorized = true; return nil }
	if _, err := p.ReviewScreens(ctx, in, "", images); err != nil || sent != 1 {
		t.Fatal("ChatGPT submission", sent, err)
	}
	authorized = false
	in.ChatGPTProfileID = "another-account"
	if _, err := p.ReviewScreens(ctx, in, "", images); err == nil || authorized || sent != 1 {
		t.Fatal("fell back to a different account")
	}
	in.ChatGPTProfileID, in.Model = account, "removed"
	if _, err := p.ReviewScreens(ctx, in, "", images); err == nil || authorized || sent != 1 {
		t.Fatal("fell back to a different model")
	}
}

func quotedText(t *testing.T, value string) string {
	t.Helper()
	js, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(js)
}

func TestScreenReviewRequiresExplicitSharingAndSupportedConnection(t *testing.T) {
	p, err := New("test-model", "workspace-secret", roundTripFunc(func(*http.Request) (*http.Response, error) {
		t.Fatal("invalid request left the server")
		return nil, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	for _, in := range []Input{
		{Provider: "openai", CredentialMode: "managed", Model: "test-model"},
		{Provider: "openai", CredentialMode: "managed", Model: "unapproved", Consent: true},
		{Provider: "opencode-go", CredentialMode: "opencode", Model: "test-model", Consent: true},
		{Provider: "openai", CredentialMode: "byok", Model: "test-model", Consent: true},
	} {
		if _, err := p.ReviewScreens(context.Background(), in, "", [][]byte{{1}}); err == nil {
			t.Fatal("missing rejection")
		}
	}
	in := Input{Provider: "openai", CredentialMode: "managed", Model: "test-model", Consent: true}
	if _, err := p.ReviewScreens(context.Background(), in, "unexpected-key", [][]byte{{1}}); !errors.Is(err, ErrInvalid) {
		t.Fatal("a one-time key must not silently bill a shared account", err)
	}
	for _, images := range [][][]byte{nil, make([][]byte, 13)} {
		if _, err := p.ReviewScreens(context.Background(), in, "", images); !errors.Is(err, ErrInvalid) {
			t.Fatal(err)
		}
	}
}
