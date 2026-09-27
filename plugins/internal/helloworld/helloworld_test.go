package helloworld_test

import (
	"reflect"
	"testing"

	"github.com/jonmast/bifrost-meridian/plugins/internal/helloworld"
	"github.com/jonmast/bifrost-meridian/plugins/internal/testutil"
	"github.com/maximhq/bifrost/core/schemas"
)

func extraHeaders(t *testing.T, ctx *schemas.BifrostContext) map[string][]string {
	t.Helper()
	h, ok := ctx.Value(schemas.BifrostContextKeyExtraHeaders).(map[string][]string)
	if !ok {
		t.Fatalf("extra headers not set")
	}
	return h
}

func TestStampsCanaryHeader(t *testing.T) {
	ctx := testutil.NewContext()
	helloworld.StampUpstreamHeader(ctx)

	got := extraHeaders(t, ctx)[helloworld.HeaderName]
	if !reflect.DeepEqual(got, []string{helloworld.HeaderValue}) {
		t.Fatalf("header = %v", got)
	}
}

func TestPreservesExistingHeadersWithoutMutatingThem(t *testing.T) {
	ctx := testutil.NewContext()
	existing := map[string][]string{"x-other": {"1"}}
	ctx.SetValue(schemas.BifrostContextKeyExtraHeaders, existing)

	helloworld.StampUpstreamHeader(ctx)

	got := extraHeaders(t, ctx)
	if !reflect.DeepEqual(got["x-other"], []string{"1"}) {
		t.Fatalf("existing header lost: %v", got)
	}
	if _, ok := existing[helloworld.HeaderName]; ok {
		t.Fatalf("caller's map was mutated")
	}
}

func TestRequestBuilderIsUsable(t *testing.T) {
	req := testutil.ChatRequest(schemas.Anthropic, "claude", "hi")
	if req.ChatRequest == nil || *req.ChatRequest.Input[0].Content.ContentStr != "hi" {
		t.Fatalf("bad request: %+v", req)
	}
	resp := testutil.ChatResponse("claude", "hello")
	if *resp.ChatResponse.Choices[0].Message.Content.ContentStr != "hello" {
		t.Fatalf("bad response")
	}
}
