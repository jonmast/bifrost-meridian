//go:build e2e

// Package e2e boots the built Gateway image with the config.json rendered by
// `helm template` from the chart defaults, overriding only site endpoints.
// Throwaway Postgres and MinIO containers stand in for CNPG and MinIO, and
// in-process stub Upstreams stand in for the real Upstreams.
package e2e

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"text/template"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"github.com/moby/moby/api/types/container"
	"github.com/testcontainers/testcontainers-go"
	tcexec "github.com/testcontainers/testcontainers-go/exec"
	tcminio "github.com/testcontainers/testcontainers-go/modules/minio"
	tcpostgres "github.com/testcontainers/testcontainers-go/modules/postgres"
	"github.com/testcontainers/testcontainers-go/network"
	"github.com/testcontainers/testcontainers-go/wait"
)

const (
	postgresAlias = "postgres"
	minioAlias    = "minio"
	gatewayPort   = "8080/tcp"
	// hostAlias is how the Gateway container reaches stub Upstreams on the host.
	hostAlias = "e2e-host"
	// traceCollector is the harness-owned stub standing in for Phoenix.
	traceCollector = "trace-collector"
	// egressGuard is the harness-owned HTTP(S) proxy the Gateway is given for
	// every host that isn't a harness container or stub. Any request it sees
	// is an attempted call to the internet and fails the test.
	egressGuard = "egress-guard"
	// datasheet stands in for getbifrost.ai's pricing, model parameter and
	// MCP catalog feeds, which the Gateway fetches at startup.
	datasheet = "datasheet"

	// Env vars the upstream chart fills from the MinIO Secret. They are
	// optional refs in the chart, so the harness supplies them explicitly.
	minioAccessKeyEnv = "BIFROST_OBJECT_STORAGE_ACCESS_KEY_ID"
	minioSecretKeyEnv = "BIFROST_OBJECT_STORAGE_SECRET_ACCESS_KEY"

	// setupTokenEnv is the env var the chart's setup_token references. Plugins
	// read it from their environment, so it must hold setupToken below.
	setupTokenEnv = "BIFROST_SETUP_TOKEN"
)

// httpClient bounds every call to the Gateway so a hung Gateway fails the test.
var httpClient = &http.Client{Timeout: 2 * time.Minute}

// Options configures a Gateway under test.
type Options struct {
	// Upstreams names the stub Upstreams to start. Values templates reach
	// them with {{ upstream "<name>" }}.
	Upstreams []string
	// Handlers overrides the default handler of the named stub Upstreams
	// from the start, so it also answers the Gateway's boot-time model listing.
	Handlers map[string]http.Handler
	// Values are extra values templates, relative to the e2e directory,
	// applied after testdata/site-values.yaml.tmpl.
	Values []string
}

// Gateway is a running Gateway container plus its dependencies.
type Gateway struct {
	// URL is the Gateway's base URL, reachable from the test process.
	URL string

	t         *testing.T
	upstreams map[string]*Upstream
	env       map[string]string
	container testcontainers.Container
}

// setupToken authorizes management-API calls while dashboard auth is off and no
// admin exists (Bifrost 2.2.6's OSS management-API setup lock). The chart
// renders config.json's setup_token as env.BIFROST_SETUP_TOKEN, and the harness
// gives that env var this value, so the Gateway, its Plugins and the harness's
// management calls share one token.
const setupToken = "e2e-setup-token"

// templateData is what values templates can reference.
type templateData struct {
	PostgresHost      string
	PostgresPort      int
	MinIOEndpoint     string
	TraceCollectorURL string
	DatasheetURL      string
}

// Image is the Gateway image under test (E2E_IMAGE, default bifrost-meridian:dev).
func Image() string {
	if v := os.Getenv("E2E_IMAGE"); v != "" {
		return v
	}
	return "bifrost-meridian:dev"
}

// ChartDir is the umbrella chart (E2E_CHART, default ../charts/bifrost-meridian).
func ChartDir() string {
	if v := os.Getenv("E2E_CHART"); v != "" {
		return v
	}
	return filepath.Join("..", "charts", "bifrost-meridian")
}

// Start boots a Gateway and everything it needs. Everything is torn down
// when the test ends.
func Start(t *testing.T, opts Options) *Gateway {
	t.Helper()
	ctx := context.Background()
	g := &Gateway{t: t, upstreams: map[string]*Upstream{}}

	collector := newUpstream(traceCollector)
	collector.Handle(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	t.Cleanup(collector.close)
	g.upstreams[traceCollector] = collector
	guard := newUpstream(egressGuard)
	guard.Handle(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "e2e: outbound call to a non-stub host", http.StatusForbidden)
	}))
	t.Cleanup(guard.close)
	g.upstreams[egressGuard] = guard
	sheet := newUpstream(datasheet)
	sheet.Handle(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/mcp-library" {
			_, _ = io.WriteString(w, `{"servers": []}`)
			return
		}
		_, _ = io.WriteString(w, `{}`)
	}))
	t.Cleanup(sheet.close)
	g.upstreams[datasheet] = sheet
	for _, name := range append(append([]string(nil), DefaultUpstreams...), opts.Upstreams...) {
		if _, taken := g.upstreams[name]; taken {
			if slices.Contains(DefaultUpstreams, name) {
				continue // a test may list a default stub it asserts on
			}
			t.Fatalf("stub Upstream name %q is taken", name)
		}
		u := newUpstream(name)
		if h, ok := defaultHandlers[name]; ok {
			u.Handle(h)
		}
		if h, ok := opts.Handlers[name]; ok {
			u.Handle(h)
		}
		t.Cleanup(u.close)
		g.upstreams[name] = u
	}

	r := g.render(opts.Values, templateData{
		PostgresHost:      postgresAlias,
		PostgresPort:      5432,
		MinIOEndpoint:     "http://" + minioAlias + ":9000",
		TraceCollectorURL: collector.URL + "/v1/traces",
		DatasheetURL:      sheet.URL,
	})

	env, err := resolveEnv(r.Env)
	if err != nil {
		t.Fatal(err)
	}
	var cfg gatewayConfig
	if err := json.Unmarshal(r.ConfigJSON, &cfg); err != nil {
		t.Fatalf("parse rendered config.json: %v", err)
	}
	if err := checkProvidersStubbed(cfg); err != nil {
		t.Fatal(err)
	}
	g.guardEgress(env)

	nw, err := network.New(ctx)
	if err != nil {
		t.Fatalf("create network: %v", err)
	}
	t.Cleanup(func() { _ = nw.Remove(ctx) })

	g.env = env
	g.startPostgres(ctx, nw, cfg, env)
	g.startMinIO(ctx, nw, cfg, env)
	hostIP := g.startHostTunnel(ctx, nw)
	g.startGateway(ctx, nw, r.ConfigJSON, env, hostIP)
	return g
}

// DefaultUpstreams are the stubs every Gateway gets, one per provider the
// chart enables by default. testdata/site-values.yaml.tmpl points each
// provider at its stub so no test reaches a real Upstream.
var DefaultUpstreams = []string{"opencode-go", "opencode-jev", "meridian"}

// defaultHandlers answer for default stubs that don't speak the OpenAI API,
// including the Gateway's boot-time model listing.
var defaultHandlers = map[string]http.Handler{"meridian": http.HandlerFunc(meridianStub)}

// checkProvidersStubbed fails if any provider in the rendered config would
// reach a host other than a harness stub. Provider clients don't all honour
// the proxy env, so this is checked statically.
func checkProvidersStubbed(cfg gatewayConfig) error {
	for name, p := range cfg.Providers {
		u, err := url.Parse(p.NetworkConfig.BaseURL)
		if err != nil || u.Hostname() != hostAlias {
			return fmt.Errorf("provider %s base_url %q is not a stub Upstream; point it at one in testdata/site-values.yaml.tmpl (and add it to DefaultUpstreams)", name, p.NetworkConfig.BaseURL)
		}
	}
	return nil
}

// guardEgress routes the Gateway's proxy-aware HTTP clients through the egress
// guard, exempting harness containers and stubs, and fails the test if the
// guard saw any request.
func (g *Gateway) guardEgress(env map[string]string) {
	guard := g.upstreams[egressGuard]
	noProxy := strings.Join([]string{hostAlias, postgresAlias, minioAlias, "localhost", "127.0.0.1"}, ",")
	// Uppercase only: Go reads these, while the image's busybox wget
	// HEALTHCHECK reads only the lowercase ones and ignores no_proxy.
	env["HTTP_PROXY"], env["HTTPS_PROXY"], env["NO_PROXY"] = guard.URL, guard.URL, noProxy
	g.t.Cleanup(func() {
		var hosts []string
		for _, r := range guard.Requests() {
			hosts = append(hosts, r.Host)
		}
		if len(hosts) > 0 {
			g.t.Errorf("Gateway tried to reach non-stub hosts: %v", hosts)
		}
	})
}

// Upstream returns the stub Upstream started under name.
func (g *Gateway) Upstream(name string) *Upstream {
	u, ok := g.upstreams[name]
	if !ok {
		g.t.Fatalf("no stub Upstream %q; add it to Options.Upstreams", name)
	}
	return u
}

// Env returns the value the Gateway container got for an env var, including
// the random values the harness generated for Secret references.
func (g *Gateway) Env(name string) string { return g.env[name] }

func (g *Gateway) render(extra []string, data templateData) *rendered {
	t := g.t
	dir := t.TempDir()
	funcs := template.FuncMap{"upstream": func(name string) (string, error) {
		u, ok := g.upstreams[name]
		if !ok {
			return "", fmt.Errorf("no stub Upstream %q", name)
		}
		return u.URL, nil
	}}
	var files []string
	for i, src := range append([]string{"testdata/site-values.yaml.tmpl"}, extra...) {
		tmpl, err := template.New(filepath.Base(src)).Funcs(funcs).ParseFiles(src)
		if err != nil {
			t.Fatalf("parse values template: %v", err)
		}
		var buf bytes.Buffer
		if err := tmpl.Execute(&buf, data); err != nil {
			t.Fatalf("render values template %s: %v", src, err)
		}
		out := filepath.Join(dir, fmt.Sprintf("%02d-values.yaml", i))
		if err := os.WriteFile(out, buf.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
		files = append(files, out)
	}
	r, err := renderChart(ChartDir(), files)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// resolveEnv plays the kubelet: literal env values pass through, and each
// required Secret reference gets a fresh random value, except the setup token,
// which the Gateway, its Plugins and the harness share. Optional references
// stay unset, except the MinIO credentials the harness provides.
func resolveEnv(vars []envVar) (map[string]string, error) {
	env := map[string]string{}
	for _, v := range vars {
		switch {
		case v.SecretRef == nil:
			env[v.Name] = v.Value
		case v.Name == setupTokenEnv:
			env[v.Name] = setupToken
		case !v.SecretRef.Optional || v.Name == minioAccessKeyEnv || v.Name == minioSecretKeyEnv:
			env[v.Name] = randomSecret()
		}
	}
	for _, name := range []string{minioAccessKeyEnv, minioSecretKeyEnv} {
		if env[name] == "" {
			return nil, fmt.Errorf("rendered Gateway env has no %s; is object storage wired to a Secret?", name)
		}
	}
	if env[setupTokenEnv] == "" {
		return nil, fmt.Errorf("rendered Gateway env has no %s; is the setup token wired to a Secret?", setupTokenEnv)
	}
	return env, nil
}

func randomSecret() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

type gatewayConfig struct {
	Providers map[string]struct {
		NetworkConfig struct {
			BaseURL string `json:"base_url"`
		} `json:"network_config"`
	} `json:"providers"`
	ConfigStore struct {
		Config postgresConfig `json:"config"`
	} `json:"config_store"`
	LogsStore struct {
		Config        postgresConfig `json:"config"`
		ObjectStorage struct {
			Bucket string `json:"bucket"`
		} `json:"object_storage"`
	} `json:"logs_store"`
}

type postgresConfig struct {
	User     string `json:"user"`
	Password string `json:"password"`
	DBName   string `json:"db_name"`
}

// deref resolves a config value that may be an env.* reference.
func deref(v string, env map[string]string) string {
	if name, ok := strings.CutPrefix(v, "env."); ok {
		return env[name]
	}
	return v
}

func (g *Gateway) startPostgres(ctx context.Context, nw *testcontainers.DockerNetwork, cfg gatewayConfig, env map[string]string) {
	t := g.t
	cs, ls := cfg.ConfigStore.Config, cfg.LogsStore.Config
	if cs.User == "" || cs.DBName == "" {
		t.Fatal("rendered config.json has no Postgres config store")
	}
	if ls.User != cs.User || ls.DBName != cs.DBName || ls.Password != cs.Password {
		t.Fatal("harness expects the config and logs stores to share one Postgres database")
	}
	pg, err := tcpostgres.Run(ctx, "postgres:16-alpine",
		tcpostgres.WithUsername(cs.User),
		tcpostgres.WithPassword(deref(cs.Password, env)),
		tcpostgres.WithDatabase(cs.DBName),
		tcpostgres.BasicWaitStrategies(),
		network.WithNetwork([]string{postgresAlias}, nw),
	)
	testcontainers.CleanupContainer(t, pg)
	if err != nil {
		t.Fatalf("start postgres: %v", err)
	}
}

func (g *Gateway) startMinIO(ctx context.Context, nw *testcontainers.DockerNetwork, cfg gatewayConfig, env map[string]string) {
	t := g.t
	bucket := cfg.LogsStore.ObjectStorage.Bucket
	if bucket == "" {
		t.Fatal("rendered config.json has no object storage bucket")
	}
	user, pass := env[minioAccessKeyEnv], env[minioSecretKeyEnv]
	mc, err := tcminio.Run(ctx, "cgr.dev/chainguard/minio:latest",
		tcminio.WithUsername(user),
		tcminio.WithPassword(pass),
		network.WithNetwork([]string{minioAlias}, nw),
	)
	testcontainers.CleanupContainer(t, mc)
	if err != nil {
		t.Fatalf("start minio: %v", err)
	}
	endpoint, err := mc.ConnectionString(ctx)
	if err != nil {
		t.Fatal(err)
	}
	client, err := minio.New(endpoint, &minio.Options{Creds: credentials.NewStaticV4(user, pass, "")})
	if err != nil {
		t.Fatal(err)
	}
	if err := client.MakeBucket(ctx, bucket, minio.MakeBucketOptions{}); err != nil {
		t.Fatalf("create bucket %s: %v", bucket, err)
	}
}

// startHostTunnel makes the stub Upstreams reachable from nw and returns the
// address to reach them at. The Gateway lists models from its Upstreams at
// boot, so the tunnel must be up before the Gateway starts; testcontainers
// only opens it once the requesting container is ready, hence a placeholder
// container. host-gateway is no substitute: under rootless podman it is a
// link-local address, which the Gateway refuses to dial.
func (g *Gateway) startHostTunnel(ctx context.Context, nw *testcontainers.DockerNetwork) string {
	t := g.t
	var ports []int
	for _, u := range g.upstreams {
		ports = append(ports, u.port())
	}
	if len(ports) == 0 {
		return "127.0.0.1"
	}
	req := testcontainers.GenericContainerRequest{
		ContainerRequest: testcontainers.ContainerRequest{
			Image:           Image(),
			Entrypoint:      []string{"sleep", "infinity"},
			HostAccessPorts: ports,
		},
		Started: true,
	}
	if err := network.WithNetwork(nil, nw).Customize(&req); err != nil {
		t.Fatal(err)
	}
	c, err := testcontainers.GenericContainer(ctx, req)
	testcontainers.CleanupContainer(t, c)
	if err != nil {
		t.Fatalf("start host tunnel: %v", err)
	}
	_, out, err := c.Exec(ctx, []string{"getent", "hosts", testcontainers.HostInternal}, tcexec.Multiplexed())
	if err != nil {
		t.Fatalf("resolve host tunnel: %v", err)
	}
	b, _ := io.ReadAll(out)
	fields := strings.Fields(string(b))
	if len(fields) == 0 {
		t.Fatalf("resolve host tunnel: no address for %s", testcontainers.HostInternal)
	}
	return fields[0]
}

func (g *Gateway) startGateway(ctx context.Context, nw *testcontainers.DockerNetwork, config []byte, env map[string]string, hostIP string) {
	t := g.t
	appDir := env["APP_DIR"]
	if appDir == "" {
		t.Fatal("rendered Gateway env has no APP_DIR")
	}
	cfgFile := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(cfgFile, config, 0o644); err != nil {
		t.Fatal(err)
	}
	req := testcontainers.GenericContainerRequest{
		ContainerRequest: testcontainers.ContainerRequest{
			Image:        Image(),
			Env:          env,
			ExposedPorts: []string{gatewayPort},
			// Mounted read-only like the chart's ConfigMap subPath. A copied
			// file would be hidden by the image's /app/data volume.
			HostConfigModifier: func(hc *container.HostConfig) {
				hc.Binds = append(hc.Binds, cfgFile+":"+appDir+"/config.json:ro")
				hc.ExtraHosts = append(hc.ExtraHosts, hostAlias+":"+hostIP)
			},
			WaitingFor: wait.ForHTTP("/health").WithPort(gatewayPort).WithStartupTimeout(2 * time.Minute),
		},
		Started: true,
	}
	if err := network.WithNetwork(nil, nw).Customize(&req); err != nil {
		t.Fatal(err)
	}
	c, err := testcontainers.GenericContainer(ctx, req)
	testcontainers.CleanupContainer(t, c)
	if c != nil {
		t.Cleanup(func() {
			if t.Failed() {
				logs, err := c.Logs(context.Background())
				if err == nil {
					b, _ := io.ReadAll(logs)
					t.Logf("Gateway logs:\n%s", b)
				}
			}
		})
	}
	if err != nil {
		t.Fatalf("start Gateway (%s): %v", Image(), err)
	}
	g.container = c
	endpoint, err := c.PortEndpoint(ctx, gatewayPort, "http")
	if err != nil {
		t.Fatal(err)
	}
	g.URL = endpoint
}

// CreateVirtualKey creates a Virtual Key through the management API, as the
// operator would in the dashboard, and returns its value.
func (g *Gateway) CreateVirtualKey(name string) string {
	t := g.t
	t.Helper()
	body, _ := json.Marshal(map[string]any{"name": name, "allow_all_providers": true})
	req, err := http.NewRequest("POST", g.URL+"/api/governance/virtual-keys", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("create Virtual Key: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	// Dashboard auth is off, so the setup lock requires the bootstrap token.
	req.Header.Set("X-Bifrost-Setup-Token", setupToken)
	resp, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("create Virtual Key: %v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("create Virtual Key: %s: %s", resp.Status, raw)
	}
	var out struct {
		VirtualKey struct {
			Value string `json:"value"`
		} `json:"virtual_key"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.VirtualKey.Value == "" {
		t.Fatalf("create Virtual Key: unexpected response %s", raw)
	}
	return out.VirtualKey.Value
}

// virtualKeyID returns the management API ID of the Virtual Key named name.
// The search is a substring match, so only an exact-name hit counts.
func (g *Gateway) virtualKeyID(name string) string {
	t := g.t
	t.Helper()
	endpoint := g.URL + "/api/governance/virtual-keys?search=" + url.QueryEscape(name) + "&limit=100"
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		t.Fatalf("find Virtual Key %q: %v", name, err)
	}
	req.Header.Set("X-Bifrost-Setup-Token", setupToken)
	resp, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("find Virtual Key %q: %v", name, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("find Virtual Key %q: %s: %s", name, resp.Status, raw)
	}
	var out struct {
		VirtualKeys []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"virtual_keys"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("find Virtual Key %q: %v: %s", name, err, raw)
	}
	for _, key := range out.VirtualKeys {
		if key.Name == name {
			return key.ID
		}
	}
	t.Fatalf("find Virtual Key %q: no exact-name match in %s", name, raw)
	return ""
}

// UpdateVirtualKey changes a Virtual Key through the management API, as the
// operator would in the dashboard. changes is the JSON body, such as
// {"is_active": false} or {"name": "renamed"}.
func (g *Gateway) UpdateVirtualKey(name string, changes map[string]any) {
	t := g.t
	t.Helper()
	body, _ := json.Marshal(changes)
	endpoint := g.URL + "/api/governance/virtual-keys/" + url.PathEscape(g.virtualKeyID(name))
	req, err := http.NewRequest(http.MethodPut, endpoint, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("update Virtual Key %q: %v", name, err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Bifrost-Setup-Token", setupToken)
	resp, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("update Virtual Key %q: %v", name, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("update Virtual Key %q: %s: %s", name, resp.Status, raw)
	}
}

// DeleteVirtualKey deletes a Virtual Key through the management API, as the
// operator would in the dashboard.
func (g *Gateway) DeleteVirtualKey(name string) {
	t := g.t
	t.Helper()
	endpoint := g.URL + "/api/governance/virtual-keys/" + url.PathEscape(g.virtualKeyID(name))
	req, err := http.NewRequest(http.MethodDelete, endpoint, nil)
	if err != nil {
		t.Fatalf("delete Virtual Key %q: %v", name, err)
	}
	req.Header.Set("X-Bifrost-Setup-Token", setupToken)
	resp, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("delete Virtual Key %q: %v", name, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusNoContent {
		t.Fatalf("delete Virtual Key %q: %s: %s", name, resp.Status, raw)
	}
}

// Log polls the management API for the request log with ID id, as Sextant
// reads it, until it exists or the wait runs out. Logs are written after the
// response, so a request that just returned may not be logged yet.
func (g *Gateway) Log(id string) map[string]any {
	t := g.t
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for {
		req, err := http.NewRequest(http.MethodGet, g.URL+"/api/logs/"+url.PathEscape(id), nil)
		if err != nil {
			t.Fatalf("get log %s: %v", id, err)
		}
		req.Header.Set("X-Bifrost-Setup-Token", setupToken)
		resp, err := httpClient.Do(req)
		if err != nil {
			t.Fatalf("get log %s: %v", id, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			var log map[string]any
			if err := json.Unmarshal(raw, &log); err != nil {
				t.Fatalf("get log %s: %v: %s", id, err, raw)
			}
			// The log is created when the request arrives and completed after the response.
			if log["status"] != "processing" {
				return log
			}
		} else if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("get log %s: %s: %s", id, resp.Status, raw)
		}
		if time.Now().After(deadline) {
			t.Fatalf("get log %s: not logged after 30s (last %s: %s)", id, resp.Status, raw)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// Do sends req to the Gateway (req.URL is a path such as /v1/chat/completions)
// and returns the response with its body read.
func (g *Gateway) Do(req *http.Request) (*http.Response, []byte) {
	t := g.t
	t.Helper()
	base, _ := url.Parse(g.URL)
	req.URL = base.ResolveReference(req.URL)
	req.Host = ""
	resp, err := httpClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", req.Method, req.URL, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, body
}

// NewRequest builds a JSON request for Do. A non-empty virtualKey is sent as
// `Authorization: Bearer`, the OpenAI-style delivery.
func NewRequest(t *testing.T, method, path, virtualKey string, body any) *http.Request {
	t.Helper()
	b, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(method, path, bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if virtualKey != "" {
		req.Header.Set("Authorization", "Bearer "+virtualKey)
	}
	return req
}
