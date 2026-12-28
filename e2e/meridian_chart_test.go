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

// renderManifests runs `helm template` on the chart with its CI site values
// and any extra values files (later files win), and returns every rendered object.
func renderManifests(t *testing.T, extra ...string) []map[string]any {
	t.Helper()
	args := []string{"template", "e2e", ChartDir(), "-f", ChartDir() + "/ci/site-values.yaml"}
	for _, f := range extra {
		args = append(args, "-f", f)
	}
	cmd := exec.Command("helm", args...)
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

func TestChartRendersMeridian(t *testing.T) {
	t.Parallel()
	objs := renderManifests(t)

	for _, o := range objs {
		if o["kind"] == "Ingress" && dig(o, "metadata", "labels", "app.kubernetes.io/name") == "meridian" {
			t.Errorf("Meridian must have no Ingress, got %v", dig(o, "metadata", "name"))
		}
	}

	svc := find(objs, "Service", "meridian")
	if svc == nil {
		t.Fatal("no Service named meridian")
	}
	if typ := dig(svc, "spec", "type"); typ != "ClusterIP" {
		t.Errorf("meridian Service type %v, want ClusterIP", typ)
	}
	ports, _ := dig(svc, "spec", "ports").([]any)
	if len(ports) != 1 || dig(ports[0], "port") != 3456 {
		t.Errorf("meridian Service ports %v, want 3456", ports)
	}

	dep := find(objs, "Deployment", "meridian")
	if dep == nil {
		t.Fatal("no Deployment named meridian")
	}
	if r := dig(dep, "spec", "replicas"); r != 1 {
		t.Errorf("meridian replicas %v, want 1", r)
	}
	if s := dig(dep, "spec", "strategy", "type"); s != "Recreate" {
		t.Errorf("meridian strategy %v, want Recreate", s)
	}

	pvc := find(objs, "PersistentVolumeClaim", "meridian")
	if pvc == nil {
		t.Fatal("no PersistentVolumeClaim named meridian")
	}
	if size := dig(pvc, "spec", "resources", "requests", "storage"); size != "1Gi" {
		t.Errorf("meridian PVC size %v, want 1Gi", size)
	}
	if ann := dig(pvc, "metadata", "annotations", "helm.sh/resource-policy"); ann != nil {
		t.Errorf("meridian PVC must be deleted with the release, has resource-policy %v", ann)
	}

	containers, _ := dig(dep, "spec", "template", "spec", "containers").([]any)
	var names []string
	env := map[string]any{}
	for _, c := range containers {
		names = append(names, dig(c, "name").(string))
		mounts, _ := dig(c, "volumeMounts").([]any)
		if !slices.ContainsFunc(mounts, func(m any) bool { return dig(m, "mountPath") == "/home/claude" }) {
			t.Errorf("container %v does not mount the PVC at $HOME (/home/claude)", dig(c, "name"))
		}
		if dig(c, "name") != "app" {
			continue
		}
		vars, _ := dig(c, "env").([]any)
		for _, e := range vars {
			env[dig(e, "name").(string)] = e
		}
	}
	if !slices.Equal(names, []string{"app", "retention"}) {
		t.Errorf("meridian containers %v, want [app retention]", names)
	}
	for name, secret := range map[string]string{"MERIDIAN_CLAUDE_TOKEN": "meridian-claude-token", "MERIDIAN_API_KEY": "meridian-api-key"} {
		if got := dig(env[name], "valueFrom", "secretKeyRef", "name"); got != secret {
			t.Errorf("%s comes from Secret %v, want %s", name, got, secret)
		}
	}
	if v := dig(env["MERIDIAN_PROFILES"], "value"); v != `[{"id":"claude","oauthToken":"$(MERIDIAN_CLAUDE_TOKEN)"}]` {
		t.Errorf("MERIDIAN_PROFILES = %v, want a setup-token profile from MERIDIAN_CLAUDE_TOKEN", v)
	}
	if v := dig(env["MERIDIAN_HOST_ID"], "value"); v != "meridian" {
		t.Errorf("MERIDIAN_HOST_ID = %v, want fixed value meridian", v)
	}
	if v := dig(env["MERIDIAN_PLUGINS"], "value"); v != "@rynfar/meridian-plugin-opencode-scrub@0.3.0,@rynfar/meridian-plugin-pi-scrub@0.2.3,@rynfar/meridian-plugin-hermes-scrub@0.2.0" {
		t.Errorf("MERIDIAN_PLUGINS = %v, want the pinned opencode, pi and hermes scrub plugins", v)
	}

	// Gateway side: Meridian fills the anthropic provider slot.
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
