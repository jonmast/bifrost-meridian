//go:build e2e

package e2e

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

// Sextant joins a Gateway request log to Meridian's telemetry by the request
// ID the Client Plugins send, and groups and links Sessions by the Session and
// parent they send as Gateway-only headers (ADR 0005).
func TestPassthroughLogJoinsMeridianByRequestID(t *testing.T) {
	t.Parallel()
	gw := Start(t, Options{
		Upstreams: []string{"meridian"},
		Handlers: map[string]http.Handler{"meridian": http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !strings.HasSuffix(r.URL.Path, "/v1/messages") {
				meridianStub(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{
  "id": "msg_stub", "type": "message", "role": "assistant", "model": "claude-sonnet-4-5",
  "content": [{"type": "text", "text": "hi"}], "stop_reason": "end_turn",
  "usage": {"input_tokens": 3, "output_tokens": 4, "cache_read_input_tokens": 1000,
            "cache_creation_input_tokens": 200,
            "cache_creation": {"ephemeral_5m_input_tokens": 0, "ephemeral_1h_input_tokens": 200}}
}`)
		})},
	})
	meridian := gw.Upstream("meridian")
	vk := gw.CreateVirtualKey("e2e-sextant-join")

	req := NewRequest(t, http.MethodPost, "/anthropic_passthrough/v1/messages", "", map[string]any{
		"model":      "claude-sonnet-4-5",
		"max_tokens": 16,
		"messages":   []map[string]string{{"role": "user", "content": "hi"}},
	})
	req.Header.Set("x-api-key", vk)
	req.Header.Set("anthropic-version", "2023-06-01")
	req.Header.Set("x-request-id", "req-e2e-join")
	req.Header.Set("x-bf-session-id", "ses_child")
	req.Header.Set("x-bf-lh-parent-session-id", "ses_parent")
	if resp, body := gw.Do(req); resp.StatusCode != http.StatusOK {
		t.Fatalf("status %s: %s", resp.Status, body)
	}

	var sent RecordedRequest
	for _, r := range meridian.Requests() {
		if strings.HasSuffix(r.Path, "/v1/messages") {
			sent = r
		}
	}
	// Meridian takes x-request-id as its own requestId.
	if v := sent.Header.Get("x-request-id"); v != "req-e2e-join" {
		t.Errorf("stub Meridian saw x-request-id %q, want req-e2e-join", v)
	}
	for _, h := range []string{"x-bf-session-id", "x-bf-lh-parent-session-id"} {
		if v := sent.Header.Get(h); v != "" {
			t.Errorf("Gateway-only header %s reached Meridian: %q", h, v)
		}
	}

	log := gw.Log("req-e2e-join")
	if log["session_id"] != "ses_child" {
		t.Errorf("log session_id = %v, want ses_child", log["session_id"])
	}
	metadata, _ := log["metadata"].(map[string]any)
	if metadata["parent-session-id"] != "ses_parent" {
		t.Errorf("log metadata = %v, want parent-session-id ses_parent", metadata)
	}
	usage, _ := log["token_usage"].(map[string]any)
	details, _ := usage["prompt_tokens_details"].(map[string]any)
	if details["cached_read_tokens"] != float64(1000) || details["cached_write_tokens"] != float64(200) {
		t.Errorf("log token_usage = %v, want 1000 cache-read and 200 cache-write tokens", usage)
	}
	writes, _ := details["cached_write_token_details"].(map[string]any)
	if writes["cached_write_tokens_1h"] != float64(200) {
		t.Errorf("log cache writes = %v, want 200 at the 1h TTL", writes)
	}
}

func TestClaudePassthroughReachesMeridianWithBareHeaders(t *testing.T) {
	t.Parallel()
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
