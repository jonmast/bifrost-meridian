package quota_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/modules/postgres"

	"github.com/jonmast/bifrost-meridian/quota-service/internal/quota"
)

const interval = 5 * time.Minute

var adminDSN string

func TestMain(m *testing.M) {
	ctx := context.Background()
	pg, err := postgres.Run(ctx, "docker.io/library/postgres:17-alpine",
		postgres.WithDatabase("quota"),
		postgres.WithUsername("quota"),
		postgres.WithPassword("quota"),
		postgres.BasicWaitStrategies(),
	)
	if err != nil {
		fmt.Fprintln(os.Stderr, "start postgres:", err)
		os.Exit(1)
	}
	adminDSN, err = pg.ConnectionString(ctx, "sslmode=disable")
	if err != nil {
		fmt.Fprintln(os.Stderr, "postgres DSN:", err)
		os.Exit(1)
	}
	code := m.Run()
	_ = testcontainers.TerminateContainer(pg)
	os.Exit(code)
}

// newDatabase creates an empty database for one test and returns its DSN and name.
func newDatabase(t *testing.T) (dsn, name string) {
	t.Helper()
	ctx := context.Background()
	name = "t_" + strings.ToLower(strings.NewReplacer("/", "_", "-", "_").Replace(t.Name()))
	conn, err := pgx.Connect(ctx, adminDSN)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { dropDatabase(t, name) })
	return strings.Replace(adminDSN, "/quota?", "/"+name+"?", 1), name
}

func dsnOnly(dsn, _ string) string { return dsn }

func dropDatabase(t *testing.T, name string) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, adminDSN)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, "DROP DATABASE IF EXISTS "+name+" WITH (FORCE)"); err != nil {
		t.Fatal(err)
	}
}

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

type harness struct {
	api   *httptest.Server
	clock *fakeClock
	dsn   string
}

// start runs the service in-process against dsn and a stub serving both
// Anthropic's usage endpoint and Meridian's telemetry, with a Claude Login
// stored whose access token outlives the test.
func start(t *testing.T, dsn string, claude http.Handler) *harness {
	t.Helper()
	return startWith(t, dsn, claude, nil, func(dsn string) { seedLogin(t, dsn, longLivedLogin) })
}

// startWith is start with Config adjusted by configure, and the database
// prepared by seed after migrations, before the first poll. Either may be nil.
func startWith(t *testing.T, dsn string, claude http.Handler, configure func(*quota.Config), seed func(dsn string)) *harness {
	t.Helper()
	stub := httptest.NewServer(claude)
	t.Cleanup(stub.Close)

	clock := &fakeClock{now: time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)}
	ctx, cancel := context.WithCancel(context.Background())
	cfg := quota.Config{
		DatabaseURL:    dsn,
		MeridianURL:    stub.URL,
		MeridianAPIKey: "test-key",
		ClaudeAPIURL:   stub.URL,
		ClaudeTokenURL: stub.URL + tokenPath,
		PollInterval:   interval,
	}
	if configure != nil {
		configure(&cfg)
	}
	svc, err := quota.New(ctx, cfg, quota.Options{Clock: clock.Now, Logger: slog.New(slog.NewJSONHandler(io.Discard, nil))})
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	if seed != nil {
		seed(dsn)
	}
	done := make(chan struct{})
	go func() { svc.Run(ctx); close(done) }()
	api := httptest.NewServer(svc.Handler())
	t.Cleanup(func() {
		api.Close()
		cancel()
		<-done
		svc.Close()
	})
	return &harness{api: api, clock: clock, dsn: dsn}
}

// claudeReturning answers Anthropic's usage endpoint for the seeded Claude
// Login with the given utilizations (percent) and resets.
func claudeReturning(fiveHour, sevenDay float64, reset5h, reset7d time.Time) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != usagePath || r.Header.Get("Authorization") != "Bearer "+longLivedLogin.access {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		fmt.Fprint(w, usageJSON(&win{fiveHour, &reset5h}, &win{sevenDay, &reset7d}, nil))
	}
}

type window struct {
	Utilization   float64    `json:"utilization"`
	ResetsAt      *time.Time `json:"resets_at"`
	FetchedAt     time.Time  `json:"fetched_at"`
	Stale         bool       `json:"stale"`
	WindowSeconds *float64   `json:"window_seconds"`
}

type upstream struct {
	LastError *string           `json:"last_error"`
	Windows   map[string]window `json:"windows"`
}

func (h *harness) quota(t *testing.T) map[string]upstream {
	t.Helper()
	resp, err := http.Get(h.api.URL + "/v1/quota")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/quota: %d", resp.StatusCode)
	}
	var body struct {
		Upstreams map[string]upstream `json:"upstreams"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	return body.Upstreams
}

// eventually polls GET /v1/quota until cond holds for the claude Upstream.
func (h *harness) eventually(t *testing.T, cond func(upstream) bool) upstream {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		claude := h.quota(t)["claude"]
		if cond(claude) {
			return claude
		}
		if time.Now().After(deadline) {
			t.Fatalf("condition not met; last claude quota: %+v", claude)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func hasWindows(u upstream) bool {
	_, has5h := u.Windows["5h"]
	_, has7d := u.Windows["7d"]
	return has5h && has7d
}

func TestServesPolledQuota(t *testing.T) {
	reset5h := time.Date(2026, 9, 1, 15, 0, 0, 0, time.UTC)
	reset7d := time.Date(2026, 9, 5, 9, 0, 0, 0, time.UTC)
	h := start(t, dsnOnly(newDatabase(t)), claudeReturning(42, 17.5, reset5h, reset7d))

	claude := h.eventually(t, hasWindows)
	if claude.LastError != nil {
		t.Errorf("last_error = %q, want null", *claude.LastError)
	}
	want := map[string]struct {
		util  float64
		reset time.Time
	}{"5h": {42, reset5h}, "7d": {17.5, reset7d}}
	for name, w := range want {
		got := claude.Windows[name]
		if got.Utilization != w.util {
			t.Errorf("%s utilization = %v, want %v", name, got.Utilization, w.util)
		}
		if got.ResetsAt == nil || !got.ResetsAt.Equal(w.reset) {
			t.Errorf("%s resets_at = %v, want %v", name, got.ResetsAt, w.reset)
		}
		if !got.FetchedAt.Equal(h.clock.Now()) {
			t.Errorf("%s fetched_at = %v, want %v", name, got.FetchedAt, h.clock.Now())
		}
		if got.Stale {
			t.Errorf("%s stale = true on a fresh sample", name)
		}
	}
}

func TestStaleAfterThreeIntervals(t *testing.T) {
	now := time.Now()
	h := start(t, dsnOnly(newDatabase(t)), claudeReturning(10, 20, now, now))
	h.eventually(t, hasWindows)

	h.clock.Advance(3 * interval)
	for name, w := range h.quota(t)["claude"].Windows {
		if w.Stale {
			t.Errorf("%s stale at exactly 3x interval", name)
		}
	}

	h.clock.Advance(time.Second)
	for name, w := range h.quota(t)["claude"].Windows {
		if !w.Stale {
			t.Errorf("%s not stale past 3x interval", name)
		}
	}
}

func TestWindowTheUpstreamStoppedReportingIsDropped(t *testing.T) {
	seed := func(dsn string) {
		seedLogin(t, dsn, longLivedLogin)
		ctx := context.Background()
		conn, err := pgx.Connect(ctx, dsn)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close(ctx)
		if _, err := conn.Exec(ctx, `INSERT INTO samples (upstream, "window", observed_at, utilization) VALUES ('claude', '5h', $1, 0)`,
			time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)); err != nil {
			t.Fatal(err)
		}
	}
	reset7d := time.Date(2026, 9, 5, 9, 0, 0, 0, time.UTC)
	h := startWith(t, dsnOnly(newDatabase(t)), http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != usagePath {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		fmt.Fprint(w, usageJSON(nil, &win{17.5, &reset7d}, nil))
	}), nil, seed)

	claude := h.eventually(t, func(u upstream) bool { _, ok := u.Windows["7d"]; return ok })
	if w, ok := claude.Windows["5h"]; ok {
		t.Errorf("5h window served although the upstream stopped reporting it: %+v", w)
	}
}

func TestFailingClaudeRecordsLastErrorAndNoSample(t *testing.T) {
	h := start(t, dsnOnly(newDatabase(t)), http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "boom", http.StatusBadGateway)
	}))

	claude := h.eventually(t, func(u upstream) bool { return u.LastError != nil })
	if !strings.Contains(*claude.LastError, "502") {
		t.Errorf("last_error = %q, want it to mention HTTP 502", *claude.LastError)
	}
	if len(claude.Windows) != 0 {
		t.Errorf("windows = %+v, want none stored", claude.Windows)
	}
}

func TestMigrationsIdempotentOnRestart(t *testing.T) {
	dsn, _ := newDatabase(t)
	now := time.Now()
	first := start(t, dsn, claudeReturning(30, 40, now, now))
	first.eventually(t, hasWindows)

	// A second instance on the same database re-runs migrations and still
	// serves the samples the first one stored.
	second := start(t, dsn, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "down", http.StatusServiceUnavailable)
	}))
	claude := second.eventually(t, func(u upstream) bool { return u.LastError != nil })
	if claude.Windows["5h"].Utilization != 30 {
		t.Errorf("5h utilization after restart = %v, want 30", claude.Windows["5h"].Utilization)
	}
}

func TestHealthz(t *testing.T) {
	dsn, name := newDatabase(t)
	h := start(t, dsn, claudeReturning(10, 10, time.Now(), time.Now()))

	if code := get(t, h.api.URL+"/healthz"); code != http.StatusOK {
		t.Fatalf("healthz with DB up = %d, want 200", code)
	}

	dropDatabase(t, name)
	if code := get(t, h.api.URL+"/healthz"); code != http.StatusServiceUnavailable {
		t.Fatalf("healthz with DB gone = %d, want 503", code)
	}
}

func get(t *testing.T, url string) int {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}
