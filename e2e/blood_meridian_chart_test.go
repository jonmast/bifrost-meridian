//go:build e2e

package e2e

import (
	"encoding/json"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// bloodMeridianValues switches Blood Meridian on and points anthropic-upstream at it.
func bloodMeridianValues() string {
	return ChartDir() + "/ci/blood-meridian-values.yaml"
}

// containerEnv maps a container's env var names to their entries.
func containerEnv(c any) map[string]any {
	env := map[string]any{}
	vars, _ := dig(c, "env").([]any)
	for _, e := range vars {
		env[dig(e, "name").(string)] = e
	}
	return env
}

// sextantEnv is the env of Sextant's (the Quota Service's) container.
func sextantEnv(t *testing.T, objs []map[string]any) map[string]any {
	t.Helper()
	for _, o := range objs {
		if o["kind"] == "Deployment" && dig(o, "metadata", "labels", "app.kubernetes.io/name") == "quota-service" {
			containers, _ := dig(o, "spec", "template", "spec", "containers").([]any)
			if len(containers) == 1 {
				return containerEnv(containers[0])
			}
			t.Fatalf("Sextant has %d containers, want 1", len(containers))
		}
	}
	t.Fatal("no Sextant Deployment")
	return nil
}

func TestChartAnthropicUpstreamSwitch(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, selects string
		values        []string
	}{
		{name: "default", selects: "meridian"},
		{name: "bloodMeridian", selects: "blood-meridian", values: []string{bloodMeridianValues()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			objs := renderManifests(t, tc.values...)

			upstream := find(objs, "Service", "anthropic-upstream")
			if upstream == nil {
				t.Fatal("no Service named anthropic-upstream")
			}
			if typ := dig(upstream, "spec", "type"); typ != "ClusterIP" {
				t.Errorf("anthropic-upstream type %v, want ClusterIP", typ)
			}
			ports, _ := dig(upstream, "spec", "ports").([]any)
			if len(ports) != 1 || dig(ports[0], "port") != 3456 || dig(ports[0], "targetPort") != 3456 {
				t.Errorf("anthropic-upstream ports %v, want 3456:3456", ports)
			}
			sel, _ := dig(upstream, "spec", "selector").(map[string]any)
			want, _ := dig(find(objs, "Service", tc.selects), "spec", "selector").(map[string]any)
			if len(want) == 0 || !maps.Equal(sel, want) {
				t.Errorf("anthropic-upstream selects %v, want the %s Service's %v", sel, tc.selects, want)
			}
			// It must select the chosen Deployment's pods, and only those.
			for _, o := range objs {
				if o["kind"] != "Deployment" {
					continue
				}
				labels, _ := dig(o, "spec", "template", "metadata", "labels").(map[string]any)
				matches := len(sel) > 0
				for k, v := range sel {
					if labels[k] != v {
						matches = false
					}
				}
				if name := dig(o, "metadata", "name"); matches != (name == tc.selects) {
					t.Errorf("anthropic-upstream selecting Deployment %v is %v, want %v", name, matches, name == tc.selects)
				}
			}

			// Sextant and the Gateway call the Service, whichever Upstream it selects.
			if v := dig(sextantEnv(t, objs)["MERIDIAN_URL"], "value"); v != "http://anthropic-upstream:3456" {
				t.Errorf("Sextant MERIDIAN_URL = %v, want http://anthropic-upstream:3456", v)
			}
			r, err := renderChart(ChartDir(), append([]string{ChartDir() + "/ci/site-values.yaml"}, tc.values...))
			if err != nil {
				t.Fatal(err)
			}
			var cfg struct {
				Providers map[string]struct {
					NetworkConfig struct {
						BaseURL string `json:"base_url"`
					} `json:"network_config"`
				} `json:"providers"`
			}
			if err := json.Unmarshal(r.ConfigJSON, &cfg); err != nil {
				t.Fatal(err)
			}
			if u := cfg.Providers["anthropic"].NetworkConfig.BaseURL; u != "http://anthropic-upstream:3456" {
				t.Errorf("anthropic base_url %q, want http://anthropic-upstream:3456", u)
			}
		})
	}
}

func TestChartBloodMeridianOffByDefault(t *testing.T) {
	t.Parallel()
	for _, o := range renderManifests(t) {
		if dig(o, "metadata", "labels", "app.kubernetes.io/name") == "blood-meridian" {
			t.Errorf("Blood Meridian is off by default, but renders %v %v", o["kind"], dig(o, "metadata", "name"))
		}
	}
}

func TestChartRefusesDisabledUpstream(t *testing.T) {
	t.Parallel()
	values := filepath.Join(t.TempDir(), "values.yaml")
	if err := os.WriteFile(values, []byte("anthropicUpstream: bloodMeridian\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("helm", "template", "e2e", ChartDir(), "-f", ChartDir()+"/ci/site-values.yaml", "-f", values).CombinedOutput()
	if err == nil {
		t.Fatal("chart renders anthropicUpstream=bloodMeridian with Blood Meridian disabled")
	}
	if !strings.Contains(string(out), "bloodMeridian.enabled is false") {
		t.Errorf("refusal doesn't name bloodMeridian.enabled:\n%s", out)
	}
}

func TestChartRendersBloodMeridian(t *testing.T) {
	t.Parallel()
	objs := renderManifests(t, bloodMeridianValues())

	for _, o := range objs {
		if o["kind"] == "Ingress" && dig(o, "metadata", "labels", "app.kubernetes.io/name") == "blood-meridian" {
			t.Errorf("Blood Meridian must have no Ingress, got %v", dig(o, "metadata", "name"))
		}
	}

	svc := find(objs, "Service", "blood-meridian")
	if svc == nil {
		t.Fatal("no Service named blood-meridian")
	}
	if typ := dig(svc, "spec", "type"); typ != "ClusterIP" {
		t.Errorf("blood-meridian Service type %v, want ClusterIP", typ)
	}
	ports, _ := dig(svc, "spec", "ports").([]any)
	if len(ports) != 1 || dig(ports[0], "port") != 3456 {
		t.Errorf("blood-meridian Service ports %v, want 3456", ports)
	}

	pvc := find(objs, "PersistentVolumeClaim", "blood-meridian")
	if pvc == nil {
		t.Fatal("no PersistentVolumeClaim named blood-meridian")
	}
	if size := dig(pvc, "spec", "resources", "requests", "storage"); size != "1Gi" {
		t.Errorf("blood-meridian PVC size %v, want 1Gi", size)
	}
	if modes := dig(pvc, "spec", "accessModes"); !reflect.DeepEqual(modes, []any{"ReadWriteOnce"}) {
		t.Errorf("blood-meridian PVC access modes %v, want [ReadWriteOnce]", modes)
	}
	if ann := dig(pvc, "metadata", "annotations", "helm.sh/resource-policy"); ann != nil {
		t.Errorf("blood-meridian PVC must be deleted with the release, has resource-policy %v", ann)
	}

	dep := find(objs, "Deployment", "blood-meridian")
	if dep == nil {
		t.Fatal("no Deployment named blood-meridian")
	}
	if r := dig(dep, "spec", "replicas"); r != 1 {
		t.Errorf("blood-meridian replicas %v, want 1", r)
	}
	if s := dig(dep, "spec", "strategy", "type"); s != "Recreate" {
		t.Errorf("blood-meridian strategy %v, want Recreate", s)
	}
	pod := dig(dep, "spec", "template", "spec")
	// Above its 30 s drain of in-flight turns.
	if g, _ := dig(pod, "terminationGracePeriodSeconds").(int); g <= 30 {
		t.Errorf("blood-meridian terminationGracePeriodSeconds %v, want more than 30", dig(pod, "terminationGracePeriodSeconds"))
	}
	if u := dig(pod, "securityContext", "runAsUser"); u != 1000 {
		t.Errorf("blood-meridian runAsUser %v, want 1000 (the image's claude user)", u)
	}

	// One container: retention is built in, so no retention sidecar.
	containers, _ := dig(pod, "containers").([]any)
	if len(containers) != 1 || dig(containers[0], "name") != "app" {
		var names []any
		for _, c := range containers {
			names = append(names, dig(c, "name"))
		}
		t.Fatalf("blood-meridian containers %v, want [app]", names)
	}
	app := containers[0]
	if img, _ := dig(app, "image").(string); !strings.HasPrefix(img, "ghcr.io/jonmast/blood-meridian:") {
		t.Errorf("blood-meridian image %q, want ghcr.io/jonmast/blood-meridian", img)
	}
	mounts, _ := dig(app, "volumeMounts").([]any)
	if !slices.ContainsFunc(mounts, func(m any) bool { return dig(m, "mountPath") == "/home/claude" }) {
		t.Error("blood-meridian does not mount its PVC at $HOME (/home/claude)")
	}
	volumes, _ := dig(pod, "volumes").([]any)
	if !slices.ContainsFunc(volumes, func(v any) bool { return dig(v, "persistentVolumeClaim", "claimName") == "blood-meridian" }) {
		t.Errorf("blood-meridian volumes %v lack its PVC", volumes)
	}
	for _, probe := range []string{"startupProbe", "livenessProbe", "readinessProbe"} {
		if p := dig(app, probe, "httpGet", "path"); p != "/health" {
			t.Errorf("blood-meridian %s path %v, want /health", probe, p)
		}
	}
	// A slow start must not trip liveness, and a slow /health under load must
	// not restart it (a restart drops every warm session).
	if n, _ := dig(app, "startupProbe", "failureThreshold").(int); n < 30 {
		t.Errorf("blood-meridian startupProbe failureThreshold %v, want at least 30", dig(app, "startupProbe", "failureThreshold"))
	}
	if s, _ := dig(app, "livenessProbe", "timeoutSeconds").(int); s < 5 {
		t.Errorf("blood-meridian livenessProbe timeoutSeconds %v, want at least 5", dig(app, "livenessProbe", "timeoutSeconds"))
	}
	if n, _ := dig(app, "livenessProbe", "failureThreshold").(int); n < 6 {
		t.Errorf("blood-meridian livenessProbe failureThreshold %v, want at least 6", dig(app, "livenessProbe", "failureThreshold"))
	}

	env := containerEnv(app)
	for name, secret := range map[string]string{"MERIDIAN_CLAUDE_TOKEN": "meridian-claude-token", "MERIDIAN_API_KEY": "meridian-api-key"} {
		if got := dig(env[name], "valueFrom", "secretKeyRef", "name"); got != secret {
			t.Errorf("%s comes from Secret %v, want %s", name, got, secret)
		}
	}
	if v := dig(env["MERIDIAN_PROFILES"], "value"); v != `[{"id":"claude","oauthToken":"$(MERIDIAN_CLAUDE_TOKEN)"}]` {
		t.Errorf("MERIDIAN_PROFILES = %v, want a setup-token profile from MERIDIAN_CLAUDE_TOKEN", v)
	}
	if v := dig(env["MERIDIAN_RETENTION_DAYS"], "value"); v != "30" {
		t.Errorf("MERIDIAN_RETENTION_DAYS = %v, want 30", v)
	}
	if _, ok := env["MERIDIAN_PLUGINS"]; ok {
		t.Error("Blood Meridian sets MERIDIAN_PLUGINS, which it doesn't support")
	}

	// Meridian keeps running beside it, retention sidecar and all.
	mdep := find(objs, "Deployment", "meridian")
	if mdep == nil {
		t.Fatal("Meridian doesn't render beside Blood Meridian")
	}
	mcs, _ := dig(mdep, "spec", "template", "spec", "containers").([]any)
	var mnames []string
	for _, c := range mcs {
		mnames = append(mnames, dig(c, "name").(string))
	}
	if !slices.Equal(mnames, []string{"app", "retention"}) {
		t.Errorf("meridian containers %v beside Blood Meridian, want [app retention]", mnames)
	}
}
