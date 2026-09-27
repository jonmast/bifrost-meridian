package quota_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jonmast/bifrost-meridian/quota-service/internal/quota"
)

// schedClock is a fake clock whose timers fire when Advance reaches them, so
// tests control when scheduled polls and pruning happen.
type schedClock struct {
	mu      sync.Mutex
	now     time.Time
	waiters []schedWaiter
}

type schedWaiter struct {
	at time.Time
	ch chan time.Time
}

func (c *schedClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *schedClock) Timer(at time.Time) <-chan time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	ch := make(chan time.Time, 1)
	if !c.now.Before(at) {
		ch <- c.now
		return ch
	}
	c.waiters = append(c.waiters, schedWaiter{at, ch})
	return ch
}

func (c *schedClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
	kept := c.waiters[:0]
	for _, w := range c.waiters {
		if c.now.Before(w.at) {
			kept = append(kept, w)
		} else {
			w.ch <- c.now
		}
	}
	c.waiters = kept
}

// countingMeridian is a Meridian stub that counts hits and can be switched
// between failing and returning a given 5h/7d utilization (0..1).
type countingMeridian struct {
	hits    atomic.Int64
	delay   time.Duration
	mu      sync.Mutex
	failing bool
	util    float64
}

func (m *countingMeridian) set(failing bool, util float64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.failing, m.util = failing, util
}

func (m *countingMeridian) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	m.hits.Add(1)
	time.Sleep(m.delay)
	m.mu.Lock()
	failing, util := m.failing, m.util
	m.mu.Unlock()
	if failing {
		http.Error(w, "down", http.StatusBadGateway)
		return
	}
	fmt.Fprintf(w, `{"buckets":[
		{"type":"five_hour","utilization":%g,"resetsAt":null},
		{"type":"seven_day","utilization":%g,"resetsAt":null}]}`, util, util)
}

type schedHarness struct {
	api   *httptest.Server
	clock *schedClock
	stub  *countingMeridian
}

var t0 = time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)

// startScheduled runs the service with a clock-driven scheduler and waits for
// its first scheduled poll to reach the stub.
func startScheduled(t *testing.T, stub *countingMeridian) *schedHarness {
	t.Helper()
	dsn, _ := newDatabase(t)
	srv := httptest.NewServer(stub)
	t.Cleanup(srv.Close)

	clock := &schedClock{now: t0}
	ctx, cancel := context.WithCancel(context.Background())
	svc, err := quota.New(ctx, quota.Config{
		DatabaseURL:  dsn,
		MeridianURL:  srv.URL,
		PollInterval: interval,
	}, quota.Options{Clock: clock.Now, Timer: clock.Timer, Logger: slog.New(slog.NewJSONHandler(io.Discard, nil))})
	if err != nil {
		cancel()
		t.Fatal(err)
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
	h := &schedHarness{api: api, clock: clock, stub: stub}
	(&harness{api: api}).eventually(t, func(u upstream) bool { return hasWindows(u) || u.LastError != nil })
	h.assertHits(t, 1)
	return h
}

func (h *schedHarness) waitHits(t *testing.T, want int64) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for h.stub.hits.Load() < want {
		if time.Now().After(deadline) {
			t.Fatalf("stub hits = %d, want %d", h.stub.hits.Load(), want)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got := h.stub.hits.Load(); got != want {
		t.Fatalf("stub hits = %d, want %d", got, want)
	}
}

// settle gives the service time to finish a poll and re-arm its timers.
func (h *schedHarness) settle() { time.Sleep(150 * time.Millisecond) }

func (h *schedHarness) assertHits(t *testing.T, want int64) {
	t.Helper()
	h.settle()
	if got := h.stub.hits.Load(); got != want {
		t.Fatalf("stub hits = %d, want %d", got, want)
	}
}

type refreshBody struct {
	Fresh     bool                `json:"fresh"`
	Upstreams map[string]upstream `json:"upstreams"`
}

func (h *schedHarness) refresh(t *testing.T, query string) (refreshBody, []byte) {
	t.Helper()
	resp, err := http.Post(h.api.URL+"/v1/quota/refresh"+query, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST refresh: %d %s", resp.StatusCode, raw)
	}
	var body refreshBody
	if err := json.Unmarshal(raw, &body); err != nil {
		t.Fatal(err)
	}
	return body, raw
}

func TestConcurrentRefreshesShareOnePoll(t *testing.T) {
	h := startScheduled(t, &countingMeridian{util: 0.1, delay: 200 * time.Millisecond})
	h.clock.Advance(time.Minute)
	h.stub.set(false, 0.2)

	const n = 10
	bodies := make([][]byte, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Go(func() {
			resp, err := http.Post(h.api.URL+"/v1/quota/refresh", "", nil)
			if err != nil {
				t.Error(err)
				return
			}
			defer resp.Body.Close()
			bodies[i], _ = io.ReadAll(resp.Body)
		})
	}
	wg.Wait()

	h.assertHits(t, 2)
	for i := 1; i < n; i++ {
		if !bytes.Equal(bodies[i], bodies[0]) {
			t.Fatalf("body %d = %s, want %s", i, bodies[i], bodies[0])
		}
	}
	var body refreshBody
	if err := json.Unmarshal(bodies[0], &body); err != nil {
		t.Fatal(err)
	}
	if !body.Fresh {
		t.Error("fresh = false, want true")
	}
	if got := body.Upstreams["claude"].Windows["5h"].Utilization; got != 20 {
		t.Errorf("5h utilization = %v, want 20 (the refreshed reading)", got)
	}
}

func TestRefreshWithin30sIsNotFresh(t *testing.T) {
	h := startScheduled(t, &countingMeridian{util: 0.1})
	h.clock.Advance(time.Minute)

	if body, _ := h.refresh(t, ""); !body.Fresh {
		t.Error("first refresh: fresh = false, want true")
	}
	h.assertHits(t, 2)

	h.clock.Advance(29 * time.Second)
	h.stub.set(false, 0.5)
	body, _ := h.refresh(t, "")
	if body.Fresh {
		t.Error("refresh within 30s: fresh = true, want false")
	}
	if got := body.Upstreams["claude"].Windows["5h"].Utilization; got != 10 {
		t.Errorf("refresh within 30s: 5h utilization = %v, want latest stored 10", got)
	}
	h.assertHits(t, 2)

	h.clock.Advance(time.Second)
	body, _ = h.refresh(t, "?upstream=claude")
	if !body.Fresh {
		t.Error("refresh after 30s: fresh = false, want true")
	}
	if got := body.Upstreams["claude"].Windows["5h"].Utilization; got != 50 {
		t.Errorf("refresh after 30s: 5h utilization = %v, want 50", got)
	}
	h.assertHits(t, 3)
}

func TestRefreshUnknownUpstream(t *testing.T) {
	h := startScheduled(t, &countingMeridian{util: 0.1})
	resp, err := http.Post(h.api.URL+"/v1/quota/refresh?upstream=nope", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Errorf("status = %d, want 404", resp.StatusCode)
	}
	h.assertHits(t, 1)
}

func TestRefreshDuringBackoffPollsAndResetsTimer(t *testing.T) {
	stub := &countingMeridian{failing: true}
	h := startScheduled(t, stub) // failed at t0: next scheduled poll backs off to t0+10m

	h.clock.Advance(time.Minute)
	stub.set(false, 0.3)
	if body, _ := h.refresh(t, ""); !body.Fresh || body.Upstreams["claude"].LastError != nil {
		t.Fatalf("refresh during backoff: fresh=%v last_error=%v", body.Fresh, body.Upstreams["claude"].LastError)
	}
	h.assertHits(t, 2)

	// The next scheduled poll is one interval after the refresh.
	h.clock.Advance(interval - time.Second)
	h.assertHits(t, 2)
	h.clock.Advance(time.Second)
	h.waitHits(t, 3)
}

func TestFailuresBackOffExponentiallyCappedAt30m(t *testing.T) {
	stub := &countingMeridian{failing: true}
	h := startScheduled(t, stub)

	hits := int64(1)
	for _, gap := range []time.Duration{10 * time.Minute, 20 * time.Minute, 30 * time.Minute, 30 * time.Minute} {
		h.clock.Advance(gap - time.Second)
		h.assertHits(t, hits)
		h.clock.Advance(time.Second)
		hits++
		h.waitHits(t, hits)
		h.settle()
	}

	// A success resets the interval.
	stub.set(false, 0.1)
	h.clock.Advance(30 * time.Minute)
	hits++
	h.waitHits(t, hits)
	h.settle()
	h.clock.Advance(interval - time.Second)
	h.assertHits(t, hits)
	h.clock.Advance(time.Second)
	h.waitHits(t, hits+1)
}

type historySample struct {
	Upstream    string    `json:"upstream"`
	Window      string    `json:"window"`
	ObservedAt  time.Time `json:"observed_at"`
	Utilization float64   `json:"utilization"`
}

func (h *schedHarness) history(t *testing.T, params url.Values) []historySample {
	t.Helper()
	resp, err := http.Get(h.api.URL + "/v1/quota/history?" + params.Encode())
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET history: %d", resp.StatusCode)
	}
	var body struct {
		Samples []historySample `json:"samples"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	return body.Samples
}

func TestHistoryFilters(t *testing.T) {
	h := startScheduled(t, &countingMeridian{util: 0.1}) // samples at t0
	h.clock.Advance(time.Minute)
	h.stub.set(false, 0.2)
	h.refresh(t, "") // samples at t0+1m

	all := h.history(t, url.Values{})
	if len(all) != 4 {
		t.Fatalf("unfiltered history = %+v, want 4 samples", all)
	}
	if !all[0].ObservedAt.Equal(t0) || !all[3].ObservedAt.Equal(t0.Add(time.Minute)) {
		t.Errorf("history not oldest first: %+v", all)
	}

	if got := h.history(t, url.Values{"upstream": {"claude"}}); len(got) != 4 {
		t.Errorf("upstream=claude: %d samples, want 4", len(got))
	}
	if got := h.history(t, url.Values{"upstream": {"go"}}); len(got) != 0 {
		t.Errorf("upstream=go: %+v, want none", got)
	}

	got := h.history(t, url.Values{"window": {"5h"}})
	if len(got) != 2 || got[0].Window != "5h" || got[1].Window != "5h" {
		t.Errorf("window=5h: %+v, want two 5h samples", got)
	}

	since := t0.Add(30 * time.Second).Format(time.RFC3339)
	got = h.history(t, url.Values{"upstream": {"claude"}, "window": {"7d"}, "since": {since}})
	if len(got) != 1 || got[0].Window != "7d" || got[0].Utilization != 20 {
		t.Errorf("window=7d since=%s: %+v, want the one 7d sample at 20", since, got)
	}

	resp, err := http.Get(h.api.URL + "/v1/quota/history?since=yesterday")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("bad since: status %d, want 400", resp.StatusCode)
	}
}

func TestDailyPruneDropsSamplesOlderThan35Days(t *testing.T) {
	h := startScheduled(t, &countingMeridian{util: 0.1}) // samples at t0

	// Two days on: a scheduled poll stores samples at t0+2d; the daily prune
	// runs but nothing is 35 days old yet.
	h.clock.Advance(2 * 24 * time.Hour)
	h.waitHits(t, 2)
	h.settle()
	if got := h.history(t, url.Values{"window": {"5h"}}); len(got) != 2 {
		t.Fatalf("after 2 days: %+v, want 2 samples", got)
	}

	// At t0+36d the prune removes t0's samples (36 days old) and keeps
	// t0+2d's (34 days old).
	h.clock.Advance(34 * 24 * time.Hour)
	h.waitHits(t, 3)
	h.settle()
	got := h.history(t, url.Values{"window": {"5h"}})
	if len(got) != 2 || !got[0].ObservedAt.Equal(t0.Add(2*24*time.Hour)) {
		t.Fatalf("after 36 days: %+v, want samples from t0+2d and t0+36d only", got)
	}
}

func TestFailedRefreshDoesNotExtendBackoff(t *testing.T) {
	h := startScheduled(t, &countingMeridian{failing: true}) // next scheduled poll at t0+10m

	h.clock.Advance(time.Minute)
	if body, _ := h.refresh(t, ""); body.Fresh || body.Upstreams["claude"].LastError == nil {
		t.Fatalf("failed refresh: fresh=%v last_error=%v", body.Fresh, body.Upstreams["claude"].LastError)
	}
	h.assertHits(t, 2)

	h.clock.Advance(9*time.Minute - time.Second)
	h.assertHits(t, 2)
	h.clock.Advance(time.Second)
	h.waitHits(t, 3)
}
