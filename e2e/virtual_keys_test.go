//go:build e2e

package e2e

import (
	"bytes"
	"net/http"
	"strings"
	"testing"
)

// Virtual Keys guard every inference route, integration and passthrough alike,
// are never forwarded to the Upstream, and live in the DB across restarts.
func TestVirtualKeyEnforcement(t *testing.T) {
	t.Parallel()
	gw := Start(t, Options{
		Upstreams: []string{"openai", "anthropic"},
		Values:    []string{"testdata/virtual-keys-values.yaml.tmpl"},
	})

	type route struct {
		name, path string
		body       any
	}
	routes := []route{
		{"integration", "/v1/chat/completions", map[string]any{
			"model":    "openai/" + StubModel,
			"messages": []map[string]string{{"role": "user", "content": "hi"}},
		}},
		{"passthrough", "/anthropic_passthrough/v1/messages", map[string]any{
			"model":      StubModel,
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "hi"}},
		}},
	}
	// Each delivery sets the key on a request built without one.
	deliveries := map[string]func(*http.Request, string){
		"x-api-key": func(r *http.Request, vk string) { r.Header.Set("x-api-key", vk) },
		"bearer":    func(r *http.Request, vk string) { r.Header.Set("Authorization", "Bearer "+vk) },
		"x-bf-vk":   func(r *http.Request, vk string) { r.Header.Set("x-bf-vk", vk) },
	}
	send := func(t *testing.T, rt route, deliver func(*http.Request, string), vk string) (*http.Response, []byte) {
		t.Helper()
		req := NewRequest(t, http.MethodPost, rt.path, "", rt.body)
		req.Header.Set("anthropic-version", "2023-06-01")
		if deliver != nil {
			deliver(req, vk)
		}
		return gw.Do(req)
	}
	upstreamCalls := func() int {
		return len(gw.Upstream("openai").Requests()) + len(gw.Upstream("anthropic").Requests())
	}

	t.Run("missing key is rejected", func(t *testing.T) {
		for _, rt := range routes {
			before := upstreamCalls()
			resp, body := send(t, rt, nil, "")
			if resp.StatusCode != http.StatusUnauthorized {
				t.Errorf("%s without a Virtual Key: status %s, want 401: %s", rt.name, resp.Status, body)
			}
			if n := upstreamCalls() - before; n != 0 {
				t.Errorf("%s without a Virtual Key reached the stub Upstreams %d times", rt.name, n)
			}
		}
	})

	t.Run("unknown key is rejected", func(t *testing.T) {
		for _, rt := range routes {
			before := upstreamCalls()
			resp, body := send(t, rt, deliveries["bearer"], "sk-bf-not-a-real-key")
			if resp.StatusCode < 400 || resp.StatusCode >= 500 {
				t.Errorf("%s with an unknown Virtual Key: status %s, want 4xx: %s", rt.name, resp.Status, body)
			}
			if n := upstreamCalls() - before; n != 0 {
				t.Errorf("%s with an unknown Virtual Key reached the stub Upstreams %d times", rt.name, n)
			}
		}
	})

	vk := gw.CreateVirtualKey("opencode")
	if !strings.HasPrefix(vk, "sk-bf-") {
		t.Fatalf("Virtual Key %q lacks the sk-bf- prefix", vk)
	}
	succeeds := func(t *testing.T) {
		for _, rt := range routes {
			for name, deliver := range deliveries {
				resp, body := send(t, rt, deliver, vk)
				if resp.StatusCode != http.StatusOK {
					t.Errorf("%s with the Virtual Key as %s: status %s: %s", rt.name, name, resp.Status, body)
				}
			}
		}
	}
	t.Run("valid key succeeds", succeeds)

	t.Run("key is not forwarded upstream", func(t *testing.T) {
		for _, name := range []string{"openai", "anthropic"} {
			reqs := gw.Upstream(name).Requests()
			var inference int
			for _, r := range reqs {
				if !strings.HasSuffix(r.Path, "/models") {
					inference++
				}
				for h, vs := range r.Header {
					for _, v := range vs {
						if strings.Contains(v, "sk-bf-") {
							t.Errorf("stub %s saw the Virtual Key in header %s on %s", name, h, r.Path)
						}
					}
				}
				if bytes.Contains(r.Body, []byte("sk-bf-")) {
					t.Errorf("stub %s saw the Virtual Key in the body of %s", name, r.Path)
				}
			}
			if inference == 0 {
				t.Errorf("stub %s got no inference requests; the check proves nothing", name)
			}
		}
	})

	t.Run("key survives a Gateway restart", func(t *testing.T) {
		gw.Restart(t)
		succeeds(t)
	})
}
