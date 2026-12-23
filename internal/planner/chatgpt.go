package planner

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/Chibuoyimm/qa-agent/internal/chatgpt"
)

func (p *Planner) ValidateChatGPTModel(ctx context.Context, profileID, slug string) error {
	if p.ChatGPT == nil {
		return ErrUnavailable
	}
	models, err := p.ChatGPT.Models(ctx, profileID)
	if err != nil {
		return err
	}
	for _, model := range models {
		if model.Slug == slug {
			return nil
		}
	}
	return chatgpt.ErrInvalid
}

func (p *Planner) subscriptionResponse(ctx context.Context, in Input, spec draftSpec) (providerResponse, error) {
	ctx, release, err := p.ChatGPT.RequestContext(ctx, in.ChatGPTProfileID)
	if err != nil {
		return providerResponse{}, err
	}
	defer release()
	if err := p.ValidateChatGPTModel(ctx, in.ChatGPTProfileID, in.Model); err != nil {
		return providerResponse{}, err
	}
	key, err := p.ChatGPT.AccessToken(ctx, in.ChatGPTProfileID)
	if err != nil {
		return providerResponse{}, err
	}
	if in.AuthorizeSubmission != nil {
		if err := in.AuthorizeSubmission(ctx); err != nil {
			return providerResponse{}, err
		}
	}
	return p.streamSubscription(ctx, in, key, spec)
}

func (p *Planner) streamSubscription(ctx context.Context, in Input, key string, spec draftSpec) (providerResponse, error) {
	body, err := openAIBody(in, spec, true)
	if err != nil {
		return providerResponse{}, ErrUpstream
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return providerResponse{}, ErrUpstream
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	response, err := p.client.Do(req)
	if err != nil {
		return providerResponse{}, ErrUpstream
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		data, _ := io.ReadAll(io.LimitReader(response.Body, 64<<10))
		var failure struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		_ = json.Unmarshal(data, &failure)
		return providerResponse{}, subscriptionFailure(failure.Error.Code, response.StatusCode)
	}
	if contentType := strings.Split(response.Header.Get("Content-Type"), ";")[0]; contentType != "" && contentType != "text/event-stream" {
		return providerResponse{}, ErrInvalidResponse
	}
	// A single preparation response is much smaller than a whole plan.
	// Stop oversized generations while streaming, before a lengthy answer
	// consumes the entire provider timeout and stalls other journeys.
	var maxText int
	switch spec.name {
	case "qa_journey_preparation":
		maxText = maxPreparationBytes
	case "qa_preparation_review":
		maxText = 4096
	}
	return readSubscriptionStream(response.Body, maxText)
}

func subscriptionFailure(code string, status int) error {
	switch code {
	case "subscription_sharing_usage_limit_exceeded":
		return chatgpt.ErrUsageLimit
	case "subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable":
		return ErrSubscriptionUnavailable
	case "subscription_sharing_user_not_eligible", "subscription_sharing_route_not_supported", "chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context":
		return ErrSubscriptionDenied
	case "subscription_sharing_unsupported_capability":
		return ErrSubscriptionCapability
	case "subscription_sharing_invalid_user":
		return chatgpt.ErrReconnect
	}
	switch status {
	case http.StatusUnauthorized:
		return chatgpt.ErrReconnect
	case http.StatusForbidden:
		return ErrSubscriptionDenied
	case http.StatusTooManyRequests:
		return chatgpt.ErrUsageLimit
	case http.StatusServiceUnavailable:
		return ErrSubscriptionUnavailable
	default:
		return ErrUpstream
	}
}

func readSubscriptionStream(body io.Reader, maxText int) (providerResponse, error) {
	limited := &io.LimitedReader{R: body, N: (8 << 20) + 1}
	scanner := bufio.NewScanner(limited)
	scanner.Buffer(make([]byte, 4096), 2<<20)
	var data strings.Builder
	eventName := ""
	responseID := ""
	textBytes := 0
	var items []providerOutputItem
	consume := func() (providerResponse, bool, error) {
		if data.Len() == 0 {
			eventName = ""
			return providerResponse{}, false, nil
		}
		var event struct {
			Type        string             `json:"type"`
			Delta       json.RawMessage    `json:"delta"`
			Code        string             `json:"code"`
			OutputIndex *int               `json:"output_index"`
			Item        providerOutputItem `json:"item"`
			Error       struct {
				Code string `json:"code"`
			} `json:"error"`
			Response struct {
				providerResponse
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			} `json:"response"`
		}
		if json.Unmarshal([]byte(data.String()), &event) != nil || event.Type == "" || (eventName != "" && eventName != event.Type) {
			return providerResponse{}, false, ErrInvalidResponse
		}
		data.Reset()
		eventName = ""
		switch event.Type {
		case "response.output_text.delta":
			if maxText > 0 {
				var delta string
				if json.Unmarshal(event.Delta, &delta) != nil {
					return providerResponse{}, false, ErrInvalidResponse
				}
				textBytes += len(delta)
				if textBytes > maxText {
					return providerResponse{}, false, ErrResponseLimit
				}
			}
		case "response.created":
			if responseID != "" || len(items) != 0 {
				return providerResponse{}, false, ErrInvalidResponse
			}
			responseID = event.Response.ID
		case "response.output_item.done":
			if event.OutputIndex == nil || *event.OutputIndex != len(items) || len(items) >= 16 || event.Item.ID == "" || (event.Item.Type != "message" && event.Item.Type != "reasoning") {
				return providerResponse{}, false, ErrInvalidResponse
			}
			for _, item := range items {
				if item.ID == event.Item.ID {
					return providerResponse{}, false, ErrInvalidResponse
				}
			}
			items = append(items, event.Item)
		case "response.completed":
			if event.Response.Status != "completed" || (responseID != "" && event.Response.ID != responseID) {
				return providerResponse{}, false, ErrInvalidResponse
			}
			if len(event.Response.Output) == 0 {
				// The plan route can leave terminal output empty. Only finished
				// items from this response may supply it; deltas never do.
				if responseID == "" || len(items) == 0 {
					return providerResponse{}, false, ErrInvalidResponse
				}
				event.Response.Output = items
			} else if len(items) > 0 {
				if len(items) != len(event.Response.Output) {
					return providerResponse{}, false, ErrInvalidResponse
				}
				for i, item := range items {
					final := event.Response.Output[i]
					if item.ID != final.ID || item.Type != final.Type || item.Role != final.Role || item.Status != final.Status || len(item.Content) != len(final.Content) {
						return providerResponse{}, false, ErrInvalidResponse
					}
					for j, content := range item.Content {
						if content != final.Content[j] {
							return providerResponse{}, false, ErrInvalidResponse
						}
					}
				}
			}
			return event.Response.providerResponse, true, nil
		case "response.failed", "response.incomplete", "error":
			code := event.Code
			if code == "" {
				code = event.Error.Code
			}
			if code == "" {
				code = event.Response.Error.Code
			}
			failure := subscriptionFailure(code, 0)
			if event.Type == "response.incomplete" && errors.Is(failure, ErrUpstream) {
				failure = ErrIncompleteResponse
			}
			return providerResponse{}, false, failure
		}
		return providerResponse{}, false, nil
	}
	for scanner.Scan() {
		if limited.N <= 0 {
			return providerResponse{}, ErrResponseLimit
		}
		line := scanner.Text()
		if line == "" {
			provider, completed, err := consume()
			if err != nil {
				return providerResponse{}, err
			}
			if completed {
				return provider, nil
			}
		} else if strings.HasPrefix(line, "data:") {
			if data.Len() > 0 {
				data.WriteByte('\n')
			}
			data.WriteString(strings.TrimPrefix(strings.TrimPrefix(line, "data:"), " "))
			if data.Len() > 2<<20 {
				return providerResponse{}, ErrResponseLimit
			}
		} else if strings.HasPrefix(line, "event:") {
			eventName = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		}
	}
	if limited.N <= 0 || errors.Is(scanner.Err(), bufio.ErrTooLong) {
		return providerResponse{}, ErrResponseLimit
	}
	// Deltas, an EOF, or a broken connection cannot be accepted as a finished plan.
	return providerResponse{}, ErrIncompleteResponse
}
