//go:build e2e

package e2e

import (
	"net/http"
	"strings"
	"testing"
)

// Must match plugins/internal/helloworld. Kept as a literal so that renaming
// the canary header breaks this test rather than silently following along.
const (
	canaryHeader = "x-bifrost-meridian-canary"
	canaryValue  = "hello-world"
)

func TestCanaryPluginRunsInRequestPath(t *testing.T) {
	t.Parallel()
	gw := Start(t, Options{
		Upstreams: []string{"openai"},
		Values:    []string{"testdata/canary-values.yaml.tmpl"},
	})
	vk := gw.CreateVirtualKey("e2e")

	resp, body := gw.Do(NewRequest(t, http.MethodPost, "/v1/chat/completions", vk, map[string]any{
		"model":    "openai/" + StubModel,
		"messages": []map[string]string{{"role": "user", "content": "hi"}},
	}))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %s: %s", resp.Status, body)
	}

	var chats []RecordedRequest
	for _, r := range gw.Upstream("openai").Requests() {
		if strings.HasSuffix(r.Path, "/chat/completions") {
			chats = append(chats, r)
		}
	}
	if len(chats) != 1 {
		t.Fatalf("stub Upstream got %d chat completion requests, want 1", len(chats))
	}
	if got := chats[0].Header.Get(canaryHeader); got != canaryValue {
		t.Fatalf("stub Upstream saw %s = %q, want %q", canaryHeader, got, canaryValue)
	}
}
