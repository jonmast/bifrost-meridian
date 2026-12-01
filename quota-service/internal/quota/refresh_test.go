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
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jonmast/bifrost-meridian/quota-service/internal/quota"
)

// countingUpstream is an Upstream stub that counts hits and can be switched
// between failing, returning a given utilization (0..1), and returning a raw
// body. By default it speaks Anthropic's 5h/7d usage format; goFormat
// switches to opencode.ai's. Only Quota polls count: it has no telemetry and
// answers 404.
type countingUpstream struct {
	hits     atomic.Int64
	goFormat bool
	mu       sync.Mutex
	failing  bool
	util     float64
	body     string
	gate     chan struct{}
}

// hold makes polls wait inside the stub until release is called, or until
// the test ends, so a failing test can't leave a handler stuck.
func (m *countingUpstream) hold(t *testing.T) (release func()) {
	gate := make(chan struct{})
	m.mu.Lock()
	m.gate = gate
	m.mu.Unlock()
	release = sync.OnceFunc(func() { close(gate) })
	t.Cleanup(release)
	return release
}

func (m *countingUpstream) set(failing bool, util float64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.failing, m.util, m.body = failing, util, ""
}

// setBody makes the stub answer 200 with body verbatim.
func (m *countingUpstream) setBody(body string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.failing, m.body = false, body
}

func (m *countingUpstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/telemetry/") {
		http.NotFound(w, r)
		return
	}
	m.hits.Add(1)
	m.mu.Lock()
	gate := m.gate
	m.mu.Unlock()
	if gate != nil {
		<-gate
	}
	m.mu.Lock()
	failing, util, body := m.failing, m.util, m.body
	m.mu.Unlock()
	if failing {
		http.Error(w, "down", http.StatusBadGateway)
		return
	}
	if body != "" {
		fmt.Fprint(w, body)
		return
	}
	if m.goFormat {
		p := util * 100
		fmt.Fprintf(w, `{"usage":{"rolling":{"percent":%g},"weekly":{"percent":%g},"monthly":{"percent":%g}}}`, p, p, p)
		return
	}
	fmt.Fprint(w, usageJSON(&win{util * 100, nil}, &win{util * 100, nil}, nil))
}

type schedHarness struct {
	api    *httptest.Server
	clock  *steppedClock
	stub   *countingUpstream // Anthropic
	goStub *countingUpstream // opencode.ai
	// handling counts API requests that have reached the service's handler.
	handling atomic.Int64
}

var t0 = time.Date(2026, 9, 1, 12, 0, 0, 0, time.UTC)

// startScheduled runs the service with a clock-driven scheduler and waits for
// the first scheduled poll of each Upstream, with a healthy opencode.ai stub.
func startScheduled(t *testing.T, stub *countingUpstream) *schedHarness {
	return startScheduledBoth(t, stub, &countingUpstream{goFormat: true, util: 0.5})
}

func startScheduledBoth(t *testing.T, stub, goStub *countingUpstream) *schedHarness {
	t.Helper()
	dsn, _ := newDatabase(t)
	srv := httptest.NewServer(stub)
	t.Cleanup(srv.Close)
	goSrv := httptest.NewServer(goStub)
	t.Cleanup(goSrv.Close)

	clock := &steppedClock{now: t0}
	ctx, cancel := context.WithCancel(context.Background())
	svc, err := quota.New(ctx, quota.Config{
		DatabaseURL:    dsn,
		MeridianURL:    srv.URL,
		ClaudeAPIURL:   srv.URL,
		ClaudeTokenURL: srv.URL + tokenPath,
		OpenCodeGoURL:  goSrv.URL,
		PollInterval:   interval,
	}, quota.Options{Clock: clock.Now, After: clock.After, Logger: slog.New(slog.NewJSONHandler(io.Discard, nil))})
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	seedLogin(t, dsn, longLivedLogin)
	done := make(chan struct{})
	go func() { svc.Run(ctx); close(done) }()
	h := &schedHarness{clock: clock, stub: stub, goStub: goStub}
	handler := svc.Handler()
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.handling.Add(1)
		handler.ServeHTTP(w, r)
	}))
	h.api = api
	t.Cleanup(func() {
		api.Close()
		cancel()
		<-done
		svc.Close()
	})
	(&harness{api: api}).eventuallyAll(t, func(ups map[string]upstream) bool {
		c, g := ups["claude"], ups["opencode-go"]
		_, has7d := c.Windows["7d"]
		return (has7d || c.LastError != nil) && (len(g.Windows) == 3 || g.LastError != nil)
	})
	h.assertHits(t, 1)
	if got := goStub.hits.Load(); got != 1 {
		t.Fatalf("opencode.ai stub hits = %d, want 1", got)
	}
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
	h := startScheduled(t, &countingUpstream{util: 0.1})
	h.clock.Advance(time.Minute)
	h.stub.set(false, 0.2)

	// Both polls stay in flight until every request has reached the handler,
	// so none can arrive after a poll ends and be skipped instead of joining.
	releaseMeridian, releaseGo := h.stub.hold(t), h.goStub.hold(t)
	const n = 10
	before := h.handling.Load()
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
	deadline := time.Now().Add(10 * time.Second)
	for h.handling.Load()-before < n {
		if time.Now().After(deadline) {
			t.Fatalf("%d of %d refreshes reached the handler", h.handling.Load()-before, n)
		}
		time.Sleep(time.Millisecond)
	}
	// Reaching the handler isn't yet joining the poll; give them time to.
	h.settle()
	releaseMeridian()
	releaseGo()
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
	h := startScheduled(t, &countingUpstream{util: 0.1})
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

func TestRefreshCoversBothUpstreams(t *testing.T) {
	h := startScheduledBoth(t, &countingUpstream{util: 0.1}, &countingUpstream{goFormat: true, util: 0.2})
	h.clock.Advance(time.Minute)
	h.stub.set(false, 0.3)
	h.goStub.set(false, 0.4)

	// No filter: both Upstreams are polled once and both show the new reading.
	body, _ := h.refresh(t, "")
	if !body.Fresh {
		t.Error("refresh all: fresh = false, want true")
	}
	if got := body.Upstreams["claude"].Windows["5h"].Utilization; got != 30 {
		t.Errorf("claude 5h = %v, want 30", got)
	}
	if got := body.Upstreams["opencode-go"].Windows["weekly"].Utilization; got != 40 {
		t.Errorf("opencode-go weekly = %v, want 40", got)
	}
	h.assertHits(t, 2)
	if got := h.goStub.hits.Load(); got != 2 {
		t.Fatalf("opencode.ai hits = %d, want 2", got)
	}

	// ?upstream= polls only that Upstream; the other's 30s window still holds,
	// and the body still carries both.
	h.clock.Advance(time.Minute)
	h.goStub.set(false, 0.6)
	body, _ = h.refresh(t, "?upstream=opencode-go")
	if !body.Fresh {
		t.Error("refresh opencode-go: fresh = false, want true")
	}
	if got := body.Upstreams["opencode-go"].Windows["weekly"].Utilization; got != 60 {
		t.Errorf("opencode-go weekly = %v, want 60", got)
	}
	if _, ok := body.Upstreams["claude"].Windows["5h"]; !ok {
		t.Error("refresh opencode-go: body lacks claude")
	}
	h.assertHits(t, 2)
	if got := h.goStub.hits.Load(); got != 3 {
		t.Fatalf("opencode.ai hits = %d, want 3", got)
	}

	// Within 30s of Go's refresh, a refresh of all polls only Claude and is not fresh.
	h.clock.Advance(10 * time.Second)
	if body, _ = h.refresh(t, ""); body.Fresh {
		t.Error("refresh all within opencode-go's 30s: fresh = true, want false")
	}
	h.assertHits(t, 3)
	if got := h.goStub.hits.Load(); got != 3 {
		t.Fatalf("opencode.ai hits = %d, want 3", got)
	}

	// A failing Go backs off independently: a refresh bypasses it and on
	// success Go's next scheduled poll is one interval later.
	h.goStub.set(true, 0)
	h.clock.Advance(interval) // scheduled polls for both; Go fails, backs off 10m
	h.waitHits(t, 4)
	waitFor(t, "go scheduled poll", func() bool { return h.goStub.hits.Load() == 4 })
	h.settle()
	h.goStub.set(false, 0.7)
	h.clock.Advance(time.Minute)
	if body, _ = h.refresh(t, "?upstream=opencode-go"); !body.Fresh || body.Upstreams["opencode-go"].LastError != nil {
		t.Fatalf("go refresh during backoff: fresh=%v last_error=%v", body.Fresh, body.Upstreams["opencode-go"].LastError)
	}
	h.settle()
	if got := h.goStub.hits.Load(); got != 5 {
		t.Fatalf("opencode.ai hits = %d, want 5", got)
	}
	h.clock.Advance(interval - time.Second)
	h.settle()
	if got := h.goStub.hits.Load(); got != 5 {
		t.Fatalf("opencode.ai hits before interval = %d, want 5", got)
	}
	h.clock.Advance(time.Second)
	waitFor(t, "go scheduled poll after refresh", func() bool { return h.goStub.hits.Load() == 6 })
}

func TestRefreshUnknownUpstream(t *testing.T) {
	h := startScheduled(t, &countingUpstream{util: 0.1})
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
	stub := &countingUpstream{failing: true}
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
	stub := &countingUpstream{failing: true}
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
	h := startScheduled(t, &countingUpstream{util: 0.1}) // samples at t0
	h.clock.Advance(time.Minute)
	h.stub.set(false, 0.2)
	h.refresh(t, "") // samples for both Upstreams at t0+1m

	all := h.history(t, url.Values{})
	if len(all) != 10 {
		t.Fatalf("unfiltered history = %+v, want 10 samples (2 polls x (2 claude + 3 opencode-go))", all)
	}
	if !all[0].ObservedAt.Equal(t0) || !all[9].ObservedAt.Equal(t0.Add(time.Minute)) {
		t.Errorf("history not oldest first: %+v", all)
	}

	for up, want := range map[string]int{"claude": 4, "opencode-go": 6, "nope": 0} {
		got := h.history(t, url.Values{"upstream": {up}})
		if len(got) != want {
			t.Errorf("upstream=%s: %d samples, want %d", up, len(got), want)
		}
		for _, smp := range got {
			if smp.Upstream != up {
				t.Errorf("upstream=%s returned %+v", up, smp)
			}
		}
	}
	if got := h.history(t, url.Values{"upstream": {"opencode-go"}, "window": {"weekly"}}); len(got) != 2 {
		t.Errorf("upstream=opencode-go window=weekly: %+v, want 2 samples", got)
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
	h := startScheduled(t, &countingUpstream{util: 0.1}) // samples at t0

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
	h := startScheduled(t, &countingUpstream{failing: true}) // next scheduled poll at t0+10m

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
