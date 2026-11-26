//go:build e2e

package e2e

import (
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// Headers OpenCode sends when its provider ID starts with "opencode".
var opencodeHeaders = map[string]string{
	"x-opencode-session": "ses_e2e_session",
	"x-opencode-request": "msg_e2e_request",
	"x-opencode-client":  "cli",
	"x-opencode-project": "prj_e2e_project",
}

const opencodeUserAgent = "opencode/1.14.0 ai-sdk/provider-utils/3.0.0 runtime/bun/1.3.13"

func TestChartDefaultsWireOpenCodeGo(t *testing.T) {
	t.Parallel()
	r, err := renderChart(ChartDir(), []string{filepath.Join(ChartDir(), "ci", "site-values.yaml")})
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Client struct {
			HeaderFilterConfig struct {
				Allowlist []string `json:"allowlist"`
			} `json:"header_filter_config"`
		} `json:"client"`
		Providers map[string]struct {
			Keys []struct {
				Value  string   `json:"value"`
				Models []string `json:"models"`
			} `json:"keys"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(r.ConfigJSON, &cfg); err != nil {
		t.Fatal(err)
	}

	// Every header an Upstream relies on (spec #22), not just Go's.
	allow := []string{"user-agent", "x-meridian-agent", "anthropic-beta", "x-request-id", canaryHeader}
	for h := range opencodeHeaders {
		allow = append(allow, h)
	}
	for _, h := range allow {
		if !slices.Contains(cfg.Client.HeaderFilterConfig.Allowlist, h) {
			t.Errorf("allowlist %v lacks %s", cfg.Client.HeaderFilterConfig.Allowlist, h)
		}
	}

	keys := cfg.Providers["opencode-go"].Keys
	if len(keys) != 1 || keys[0].Value != "env.OPENCODE_GO_API_KEY" || !slices.Equal(keys[0].Models, []string{"*"}) {
		t.Fatalf("opencode-go keys = %+v, want one env.OPENCODE_GO_API_KEY key for all models", keys)
	}
	var found bool
	for _, e := range r.Env {
		if e.Name != "OPENCODE_GO_API_KEY" {
			continue
		}
		found = true
		if e.SecretRef == nil || *e.SecretRef != (secretRef{Name: "bifrost-secrets", Key: "opencode_go_api_key"}) {
			t.Errorf("OPENCODE_GO_API_KEY comes from %+v, want required bifrost-secrets/opencode_go_api_key", e.SecretRef)
		}
	}
	if !found {
		t.Error("Gateway env has no OPENCODE_GO_API_KEY")
	}
}

func TestOpenCodeGoHeadersReachUpstream(t *testing.T) {
	t.Parallel()
	gw := Start(t, Options{
		Upstreams: []string{"anthropic"},
		Values:    []string{"testdata/opencode-go-values.yaml.tmpl"},
	})
	gw.Upstream("anthropic").Handle(http.HandlerFunc(anthropicStub))
	vk := gw.CreateVirtualKey("e2e")

	t.Run("go on /v1", func(t *testing.T) {
		req := NewRequest(t, http.MethodPost, "/v1/chat/completions", vk, map[string]any{
			"model":    "opencode-go/" + StubModel,
			"messages": []map[string]string{{"role": "user", "content": "hi"}},
		})
		setOpenCodeHeaders(req)
		resp, body := gw.Do(req)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status %s: %s", resp.Status, body)
		}
		got := onlyRequest(t, gw.Upstream("opencode-go"), "/v1/chat/completions")
		// Bifrost owns x-opencode-session on the OpenCode provider family: a
		// client value is namespaced with the Virtual Key (<vk-id>:<client>),
		// and a request without one gets a generated session. Every other
		// allowlisted header still reaches the Upstream unchanged.
		want := maps.Clone(opencodeHeaders)
		delete(want, "x-opencode-session")
		assertHeaders(t, got, want)
		if s := got.Header.Get("x-opencode-session"); !strings.HasSuffix(s, ":"+opencodeHeaders["x-opencode-session"]) {
			t.Errorf("stub saw x-opencode-session = %q, want the client value namespaced by the Virtual Key", s)
		}
		if ua := got.Header.Get("User-Agent"); ua != opencodeUserAgent {
			t.Errorf("stub saw User-Agent %q, want %q", ua, opencodeUserAgent)
		}
		if auth := got.Header.Get("Authorization"); auth == "" || strings.Contains(auth, vk) {
			t.Errorf("stub saw Authorization %q, want the Gateway's provider key", auth)
		}
	})

	t.Run("passthrough under the same allowlist", func(t *testing.T) {
		req := NewRequest(t, http.MethodPost, "/anthropic_passthrough/v1/messages", vk, map[string]any{
			"model":      StubModel,
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "hi"}},
		})
		want := map[string]string{
			"x-opencode-session": opencodeHeaders["x-opencode-session"],
			"x-meridian-agent":   "build",
			"anthropic-beta":     "interleaved-thinking-2025-05-14",
			"x-request-id":       "req_e2e",
			"user-agent":         opencodeUserAgent,
		}
		for k, v := range want {
			req.Header.Set(k, v)
		}
		resp, body := gw.Do(req)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status %s: %s", resp.Status, body)
		}
		assertHeaders(t, onlyRequest(t, gw.Upstream("anthropic"), "/v1/messages"), want)
	})
}

func setOpenCodeHeaders(req *http.Request) {
	for k, v := range opencodeHeaders {
		req.Header.Set(k, v)
	}
	req.Header.Set("User-Agent", opencodeUserAgent)
}

func onlyRequest(t *testing.T, u *Upstream, suffix string) RecordedRequest {
	t.Helper()
	var got []RecordedRequest
	for _, r := range u.Requests() {
		if strings.HasSuffix(r.Path, suffix) {
			got = append(got, r)
		}
	}
	if len(got) != 1 {
		t.Fatalf("stub %s got %d %s requests, want 1", u.Name, len(got), suffix)
	}
	return got[0]
}

func assertHeaders(t *testing.T, r RecordedRequest, want map[string]string) {
	t.Helper()
	for k, v := range want {
		if got := r.Header.Get(k); got != v {
			t.Errorf("stub saw %s = %q, want %q", k, got, v)
		}
	}
}

// anthropicStub answers Messages calls. Model listing (at Gateway startup,
// before the test can swap handlers) is left to the default stub, whose
// StubModel is what a Virtual Key then allows.
func anthropicStub(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, `{
  "id": "msg_stub",
  "type": "message",
  "role": "assistant",
  "model": "`+StubModel+`",
  "content": [{"type": "text", "text": "hello from stub"}],
  "stop_reason": "end_turn",
  "usage": {"input_tokens": 1, "output_tokens": 3}
}`)
}
