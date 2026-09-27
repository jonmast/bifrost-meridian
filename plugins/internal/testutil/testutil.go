// Package testutil provides fake core/schemas request and response builders
// shared by Plugin unit tests.
package testutil

import (
	"context"

	"github.com/maximhq/bifrost/core/schemas"
)

// NewContext returns a fresh BifrostContext with no deadline.
func NewContext() *schemas.BifrostContext {
	return schemas.NewBifrostContext(context.Background(), schemas.NoDeadline)
}

// ChatRequest builds a single-user-message chat request.
func ChatRequest(provider schemas.ModelProvider, model, content string) *schemas.BifrostRequest {
	return &schemas.BifrostRequest{
		RequestType: schemas.ChatCompletionRequest,
		ChatRequest: &schemas.BifrostChatRequest{
			Provider: provider,
			Model:    model,
			Input: []schemas.ChatMessage{{
				Role:    schemas.ChatMessageRoleUser,
				Content: &schemas.ChatMessageContent{ContentStr: &content},
			}},
		},
	}
}

// ChatResponse builds a single-choice assistant chat response.
func ChatResponse(model, content string) *schemas.BifrostResponse {
	return &schemas.BifrostResponse{
		ChatResponse: &schemas.BifrostChatResponse{
			Model: model,
			Choices: []schemas.BifrostResponseChoice{{
				ChatNonStreamResponseChoice: &schemas.ChatNonStreamResponseChoice{
					Message: &schemas.ChatMessage{
						Role:    schemas.ChatMessageRoleAssistant,
						Content: &schemas.ChatMessageContent{ContentStr: &content},
					},
				},
			}},
		},
	}
}
