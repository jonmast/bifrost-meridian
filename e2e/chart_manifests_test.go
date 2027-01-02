//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"slices"
	"testing"

	"gopkg.in/yaml.v3"
)

// renderManifests runs `helm template` on the chart with its CI site values and
// returns every rendered object.
func renderManifests(t *testing.T) []map[string]any {
	t.Helper()
	cmd := exec.Command("helm", "template", "e2e", ChartDir(), "-f", ChartDir()+"/ci/site-values.yaml")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("helm template: %v\n%s", err, stderr.String())
	}
	var objs []map[string]any
	dec := yaml.NewDecoder(bytes.NewReader(out))
	for {
		var obj map[string]any
		if err := dec.Decode(&obj); err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			t.Fatalf("parse rendered manifests: %v", err)
		}
		if obj != nil {
			objs = append(objs, obj)
		}
	}
	return objs
}

// dig walks nested maps and returns nil when any step is missing.
func dig(v any, path ...string) any {
	for _, k := range path {
		m, ok := v.(map[string]any)
		if !ok {
			return nil
		}
		v = m[k]
	}
	return v
}

func find(objs []map[string]any, kind, name string) map[string]any {
	for _, o := range objs {
		if o["kind"] == kind && dig(o, "metadata", "name") == name {
			return o
		}
	}
	return nil
}

func TestChartGatewayAnthropicProvider(t *testing.T) {
	t.Parallel()
	// Blood Meridian fills the anthropic provider slot.
	r, err := renderChart(ChartDir(), []string{ChartDir() + "/ci/site-values.yaml"})
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Providers map[string]struct {
			Keys []struct {
				Value  string   `json:"value"`
				Models []string `json:"models"`
			} `json:"keys"`
			NetworkConfig struct {
				BaseURL             string `json:"base_url"`
				AllowPrivateNetwork bool   `json:"allow_private_network"`
				Timeout             int    `json:"default_request_timeout_in_seconds"`
			} `json:"network_config"`
		} `json:"providers"`
		Client struct {
			HeaderFilterConfig struct {
				Allowlist []string `json:"allowlist"`
			} `json:"header_filter_config"`
		} `json:"client"`
	}
	if err := json.Unmarshal(r.ConfigJSON, &cfg); err != nil {
		t.Fatal(err)
	}
	a, ok := cfg.Providers["anthropic"]
	if !ok {
		t.Fatal("no anthropic provider in the Gateway config")
	}
	if len(a.Keys) != 1 || a.Keys[0].Value != "env.MERIDIAN_API_KEY" || !slices.Equal(a.Keys[0].Models, []string{"*"}) {
		t.Errorf("anthropic keys %+v, want one env.MERIDIAN_API_KEY key for *", a.Keys)
	}
	nc := a.NetworkConfig
	if nc.BaseURL != "http://anthropic-upstream:3456" || !nc.AllowPrivateNetwork || nc.Timeout != 600 {
		t.Errorf("anthropic network_config %+v, want http://anthropic-upstream:3456, private network allowed, 600 s", nc)
	}
	var keyRef *secretRef
	for _, e := range r.Env {
		if e.Name == "MERIDIAN_API_KEY" {
			keyRef = e.SecretRef
		}
	}
	if keyRef == nil || keyRef.Name != "meridian-api-key" {
		t.Errorf("Gateway MERIDIAN_API_KEY comes from %+v, want Secret meridian-api-key", keyRef)
	}
	for _, h := range []string{"user-agent", "x-meridian-agent", "anthropic-beta", "x-request-id", canaryHeader, "x-opencode-session", "x-opencode-request", "x-opencode-client", "x-opencode-project"} {
		if !slices.Contains(cfg.Client.HeaderFilterConfig.Allowlist, h) {
			t.Errorf("header allowlist %v lacks %s", cfg.Client.HeaderFilterConfig.Allowlist, h)
		}
	}
}
