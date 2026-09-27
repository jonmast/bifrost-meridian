//go:build e2e

package e2e

import (
	"net/http"
	"strings"
	"testing"
)

func TestClaudePassthroughReachesMeridianWithBareHeaders(t *testing.T) {
	gw := Start(t, Options{
		Upstreams: []string{"meridian"},
	})
	meridian := gw.Upstream("meridian")
	vk := gw.CreateVirtualKey("e2e-claude")

	req := NewRequest(t, http.MethodPost, "/anthropic_passthrough/v1/messages", "", map[string]any{
		"model":      "claude-sonnet-4-5",
		"max_tokens": 16,
		"messages":   []map[string]string{{"role": "user", "content": "hi"}},
	})
	req.Header.Set("x-api-key", vk)
	req.Header.Set("anthropic-version", "2023-06-01")
	forwarded := map[string]string{
		"x-opencode-session": "ses_e2e_passthrough",
		"x-meridian-agent":   "opencode",
		"user-agent":         "opencode/1.2.3 e2e",
		"anthropic-beta":     "interleaved-thinking-2025-05-14",
		"x-request-id":       "req-e2e-27",
		"x-opencode-request": "req_e2e",
		"x-opencode-client":  "cli",
		"x-opencode-project": "proj_e2e",
	}
	for k, v := range forwarded {
		req.Header.Set(k, v)
	}

	resp, body := gw.Do(req)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %s: %s", resp.Status, body)
	}

	var msgs []RecordedRequest
	for _, r := range meridian.Requests() {
		if strings.HasSuffix(r.Path, "/v1/messages") {
			msgs = append(msgs, r)
		}
	}
	if len(msgs) != 1 {
		t.Fatalf("stub Meridian got %d /v1/messages requests, want 1", len(msgs))
	}
	got := msgs[0]
	for k, want := range forwarded {
		if v := got.Header.Get(k); v != want {
			t.Errorf("stub Meridian saw %s = %q, want %q", k, v, want)
		}
	}

	// Bifrost doesn't apply header_filter_config to passthrough: every client
	// header except credentials and hop-by-hop ones reaches Meridian, so
	// there is no "unlisted header is dropped" assertion here. See #65.

	key := gw.Env("MERIDIAN_API_KEY")
	if key == "" {
		t.Fatal("rendered Gateway env has no MERIDIAN_API_KEY")
	}
	if v := got.Header.Get("x-api-key"); v != key {
		t.Errorf("stub Meridian saw x-api-key %q, want the Meridian key %q", v, key)
	}
	for k, vs := range got.Header {
		for _, v := range vs {
			if strings.Contains(v, vk) {
				t.Errorf("client's Virtual Key leaked to Meridian in %s", k)
			}
		}
	}
}
