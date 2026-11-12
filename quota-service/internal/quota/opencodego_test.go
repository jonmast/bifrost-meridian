package quota_test

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jonmast/bifrost-meridian/quota-service/internal/quota"
)

const goKey = "go-test-key"

// steppedClock is a fake clock whose After channels fire only when Advance
// moves time past their deadline.
type steppedClock struct {
	mu      sync.Mutex
	now     time.Time
	waiters []waiter
}

type waiter struct {
	at time.Time
	ch chan time.Time
}

func (c *steppedClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *steppedClock) After(d time.Duration) <-chan time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	ch := make(chan time.Time, 1)
	c.waiters = append(c.waiters, waiter{at: c.now.Add(d), ch: ch})
	return ch
}

func (c *steppedClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
	pending := c.waiters[:0]
	for _, w := range c.waiters {
		if w.at.After(c.now) {
			pending = append(pending, w)
		} else {
			w.ch <- c.now
		}
	}
	c.waiters = pending
}

func (c *steppedClock) pending() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.waiters)
}

// startBoth runs the service against stub Anthropic and opencode.ai servers,
// driven by a stepped clock, with a long-lived Claude Login stored.
func startBoth(t *testing.T, claude, openCodeGo http.Handler, tweak func(*quota.Config)) (*harness, *steppedClock) {
	t.Helper()
	mStub := httptest.NewServer(claude)
	t.Cleanup(mStub.Close)
	gStub := httptest.NewServer(openCodeGo)
	t.Cleanup(gStub.Close)

	clock := &steppedClock{now: time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)}
	cfg := quota.Config{
		DatabaseURL:      dsnOnly(newDatabase(t)),
		MeridianURL:      mStub.URL,
		MeridianAPIKey:   "test-key",
		ClaudeAPIURL:     mStub.URL,
		ClaudeTokenURL:   mStub.URL + tokenPath,
		OpenCodeGoURL:    gStub.URL,
		OpenCodeGoAPIKey: goKey,
		PollInterval:     interval,
	}
	if tweak != nil {
		tweak(&cfg)
	}
	ctx, cancel := context.WithCancel(context.Background())
	svc, err := quota.New(ctx, cfg, quota.Options{
		Clock:  clock.Now,
		After:  clock.After,
		Logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	seedLogin(t, cfg.DatabaseURL, longLivedLogin)
	done := make(chan struct{})
	go func() { svc.Run(ctx); close(done) }()
	api := httptest.NewServer(svc.Handler())
	t.Cleanup(func() {
		api.Close()
		cancel()
		<-done
		svc.Close()
	})
	return &harness{api: api, dsn: cfg.DatabaseURL}, clock
}

func openCodeGoReturning(rolling, weekly, monthly float64, resets [3]time.Time) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/zen/go/v1/usage" || r.Header.Get("Authorization") != "Bearer "+goKey {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		fmt.Fprintf(w, `{"usage":{
			"rolling":{"status":"ok","percent":%g,"resetsAt":%q},
			"weekly":{"status":"ok","percent":%g,"resetsAt":%q},
			"monthly":{"status":"ok","percent":%g,"resetsAt":%q}}}`,
			rolling, resets[0].Format(time.RFC3339Nano),
			weekly, resets[1].Format(time.RFC3339Nano),
			monthly, resets[2].Format(time.RFC3339Nano))
	}
}

func failing(status int) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) { http.Error(w, "boom", status) }
}

// counting counts the requests h serves, other than Meridian telemetry polls.
func counting(n *atomic.Int32, h http.Handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/telemetry/") {
			n.Add(1)
		}
		h.ServeHTTP(w, r)
	}
}

// eventuallyAll polls GET /v1/quota until cond holds.
func (h *harness) eventuallyAll(t *testing.T, cond func(map[string]upstream) bool) map[string]upstream {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		ups := h.quota(t)
		if cond(ups) {
			return ups
		}
		if time.Now().After(deadline) {
			t.Fatalf("condition not met; last quota: %+v", ups)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestServesOpenCodeGoQuota(t *testing.T) {
	resets := [3]time.Time{
		time.Date(2026, 9, 1, 16, 30, 0, 226e6, time.UTC),
		time.Date(2026, 9, 7, 0, 0, 0, 0, time.UTC),
		time.Date(2026, 9, 11, 20, 27, 49, 0, time.UTC),
	}
	now := time.Now()
	h, clock := startBoth(t,
		claudeReturning(10, 20, now, now),
		openCodeGoReturning(0, 24, 53.5, resets), nil)

	ups := h.eventuallyAll(t, func(u map[string]upstream) bool { return len(u["opencode-go"].Windows) == 3 })
	gw := ups["opencode-go"]
	if gw.LastError != nil {
		t.Errorf("last_error = %q, want null", *gw.LastError)
	}
	want := map[string]struct {
		util  float64
		reset time.Time
	}{"rolling": {0, resets[0]}, "weekly": {24, resets[1]}, "monthly": {53.5, resets[2]}}
	for name, w := range want {
		got := gw.Windows[name]
		if got.Utilization != w.util {
			t.Errorf("%s utilization = %v, want %v", name, got.Utilization, w.util)
		}
		if got.ResetsAt == nil || !got.ResetsAt.Equal(w.reset) {
			t.Errorf("%s resets_at = %v, want %v", name, got.ResetsAt, w.reset)
		}
		if !got.FetchedAt.Equal(clock.Now()) {
			t.Errorf("%s fetched_at = %v, want %v", name, got.FetchedAt, clock.Now())
		}
		if got.Stale {
			t.Errorf("%s stale = true on a fresh sample", name)
		}
	}
}

func TestOpenCodeGoWrongKeyIsAnError(t *testing.T) {
	now := time.Now()
	h, _ := startBoth(t,
		claudeReturning(10, 20, now, now),
		openCodeGoReturning(1, 2, 3, [3]time.Time{now, now, now}),
		func(c *quota.Config) { c.OpenCodeGoAPIKey = "wrong" })

	ups := h.eventuallyAll(t, func(u map[string]upstream) bool { return u["opencode-go"].LastError != nil })
	if !strings.Contains(*ups["opencode-go"].LastError, "401") {
		t.Errorf("last_error = %q, want it to mention HTTP 401", *ups["opencode-go"].LastError)
	}
}

func TestUpstreamsFailIndependently(t *testing.T) {
	now := time.Now()
	resets := [3]time.Time{now, now, now}
	cases := map[string]struct {
		claude, openCodeGo http.Handler
		failed, healthy    string
		healthyWindows     int
	}{
		"go fails": {
			claude:         claudeReturning(10, 20, now, now),
			openCodeGo:     failing(http.StatusBadGateway),
			failed:         "opencode-go",
			healthy:        "claude",
			healthyWindows: 2,
		},
		"claude fails": {
			claude:         failing(http.StatusBadGateway),
			openCodeGo:     openCodeGoReturning(1, 2, 3, resets),
			failed:         "claude",
			healthy:        "opencode-go",
			healthyWindows: 3,
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			h, _ := startBoth(t, tc.claude, tc.openCodeGo, nil)
			ups := h.eventuallyAll(t, func(u map[string]upstream) bool {
				return u[tc.failed].LastError != nil && len(u[tc.healthy].Windows) == tc.healthyWindows
			})
			if !strings.Contains(*ups[tc.failed].LastError, "502") {
				t.Errorf("%s last_error = %q, want it to mention HTTP 502", tc.failed, *ups[tc.failed].LastError)
			}
			if len(ups[tc.failed].Windows) != 0 {
				t.Errorf("%s windows = %+v, want none", tc.failed, ups[tc.failed].Windows)
			}
			if ups[tc.healthy].LastError != nil {
				t.Errorf("%s last_error = %q, want null", tc.healthy, *ups[tc.healthy].LastError)
			}
			for w, v := range ups[tc.healthy].Windows {
				if v.Stale {
					t.Errorf("%s %s stale", tc.healthy, w)
				}
			}
		})
	}
}

func TestPerUpstreamIntervals(t *testing.T) {
	var claudeHits, goHits atomic.Int32
	now := time.Now()
	_, clock := startBoth(t,
		counting(&claudeHits, claudeReturning(10, 20, now, now)),
		counting(&goHits, openCodeGoReturning(1, 2, 3, [3]time.Time{now, now, now})),
		func(c *quota.Config) {
			c.ClaudePollInterval = time.Minute
			c.OpenCodeGoPollInterval = 3 * time.Minute
		})

	// Each step: advance one minute, then wait for the expected hit counts
	// and for both pollers (plus Meridian telemetry and the daily prune) to be
	// waiting on the clock again.
	want := [][2]int32{{1, 1}, {2, 1}, {3, 1}, {4, 2}, {5, 2}, {6, 2}, {7, 3}}
	for i, w := range want {
		if i > 0 {
			clock.Advance(time.Minute)
		}
		waitFor(t, fmt.Sprintf("step %d hits %v", i, w), func() bool {
			return claudeHits.Load() == w[0] && goHits.Load() == w[1] && clock.pending() == 4
		})
	}
	time.Sleep(50 * time.Millisecond)
	if c, g := claudeHits.Load(), goHits.Load(); c != 7 || g != 3 {
		t.Fatalf("hits after settling = claude %d, go %d; want 7, 3", c, g)
	}
}
