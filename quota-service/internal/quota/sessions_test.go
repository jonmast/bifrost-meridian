package quota_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/jonmast/bifrost-meridian/quota-service/internal/quota"
)

const setupToken = "test-setup-token"

// gatewayLog is one request in the stub Gateway's log. Prompt counts every
// input token, cached or not, as Bifrost's prompt_tokens does.
type gatewayLog struct {
	ID        string
	At        time.Time
	Status    string // "" means success
	Model     string
	Session   string
	Parent    string
	LatencyMS float64
	Prompt    int64
	Output    int64
	Read      int64
	Write5m   int64
	Write1h   int64
}

func (l gatewayLog) json() map[string]any {
	status := l.Status
	if status == "" {
		status = "success"
	}
	entry := map[string]any{
		"id":        l.ID,
		"timestamp": l.At.Format(time.RFC3339Nano),
		"object":    "chat.completion",
		"provider":  "anthropic",
		"model":     l.Model,
		"status":    status,
		"stream":    true,
		// Content Sextant must never copy.
		"input_history":   []map[string]any{{"role": "user", "content": "secret prompt"}},
		"content_summary": "secret prompt",
	}
	if l.Session != "" {
		entry["session_id"] = l.Session
	}
	if l.Parent != "" {
		entry["metadata"] = map[string]any{"parent-session-id": l.Parent}
	}
	if status != "processing" {
		entry["latency"] = l.LatencyMS
		entry["token_usage"] = map[string]any{
			"prompt_tokens":     l.Prompt,
			"completion_tokens": l.Output,
			"total_tokens":      l.Prompt + l.Output,
			"prompt_tokens_details": map[string]any{
				"cached_read_tokens":  l.Read,
				"cached_write_tokens": l.Write5m + l.Write1h,
				"cached_write_token_details": map[string]any{
					"cached_write_tokens_5m": l.Write5m,
					"cached_write_tokens_1h": l.Write1h,
				},
			},
		}
	}
	return entry
}

// fakeGateway serves the Gateway's GET /api/logs: start_time (inclusive),
// order=asc, limit and offset, behind the setup token.
type fakeGateway struct {
	// fail, if set, is the HTTP status every poll gets instead of logs.
	fail int

	mu      sync.Mutex
	logs    []gatewayLog
	queries []url.Values
}

func (g *fakeGateway) put(logs ...gatewayLog) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, l := range logs {
		i := slices.IndexFunc(g.logs, func(have gatewayLog) bool { return have.ID == l.ID })
		if i >= 0 {
			g.logs[i] = l
		} else {
			g.logs = append(g.logs, l)
		}
	}
}

func (g *fakeGateway) polls() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.queries)
}

func (g *fakeGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/api/logs" || r.Header.Get("X-Bifrost-Setup-Token") != setupToken {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	q := r.URL.Query()
	g.mu.Lock()
	g.queries = append(g.queries, q)
	logs := slices.Clone(g.logs)
	g.mu.Unlock()

	if g.fail != 0 {
		http.Error(w, "gateway down", g.fail)
		return
	}
	if q.Get("order") != "asc" {
		http.Error(w, "test stub only serves order=asc", http.StatusBadRequest)
		return
	}
	var since time.Time
	if v := q.Get("start_time"); v != "" {
		t, err := time.Parse(time.RFC3339Nano, v)
		if err != nil {
			http.Error(w, "bad start_time", http.StatusBadRequest)
			return
		}
		since = t
	}
	logs = slices.DeleteFunc(logs, func(l gatewayLog) bool { return l.At.Before(since) })
	slices.SortStableFunc(logs, func(a, b gatewayLog) int { return a.At.Compare(b.At) })
	limit, offset := 50, 0
	fmt.Sscan(q.Get("limit"), &limit)
	fmt.Sscan(q.Get("offset"), &offset)
	page := logs[min(offset, len(logs)):min(offset+limit, len(logs))]
	entries := make([]map[string]any, len(page))
	for i, l := range page {
		entries[i] = l.json()
	}
	_ = json.NewEncoder(w).Encode(map[string]any{
		"logs":       entries,
		"pagination": map[string]any{"limit": limit, "offset": offset, "total_count": len(logs)},
		"has_logs":   len(logs) > 0,
	})
}

type hubHarness struct {
	api     *httptest.Server
	clock   *steppedClock
	gateway *fakeGateway
}

// startHub runs the service with a clock-driven scheduler against a stub
// Gateway and healthy Quota stubs, and waits for the first Gateway poll.
// configure, if given, adjusts the Config first.
func startHub(t *testing.T, gateway *fakeGateway, configure ...func(*quota.Config)) *hubHarness {
	t.Helper()
	dsn, _ := newDatabase(t)
	gwSrv := httptest.NewServer(gateway)
	t.Cleanup(gwSrv.Close)
	claude := httptest.NewServer(&countingUpstream{util: 0.1})
	t.Cleanup(claude.Close)
	goSrv := httptest.NewServer(&countingUpstream{goFormat: true, util: 0.1})
	t.Cleanup(goSrv.Close)

	clock := &steppedClock{now: t0}
	ctx, cancel := context.WithCancel(context.Background())
	cfg := quota.Config{
		DatabaseURL:       dsn,
		MeridianURL:       claude.URL,
		ClaudeAPIURL:      claude.URL,
		ClaudeTokenURL:    claude.URL + tokenPath,
		OpenCodeGoURL:     goSrv.URL,
		BifrostURL:        gwSrv.URL,
		BifrostSetupToken: setupToken,
		PollInterval:      interval,
	}
	for _, f := range configure {
		f(&cfg)
	}
	svc, err := quota.New(ctx, cfg, quota.Options{Clock: clock.Now, After: clock.After, Logger: slog.New(slog.NewJSONHandler(io.Discard, nil))})
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	seedLogin(t, dsn, longLivedLogin)
	done := make(chan struct{})
	go func() { svc.Run(ctx); close(done) }()
	api := httptest.NewServer(svc.Handler())
	t.Cleanup(func() {
		api.Close()
		cancel()
		<-done
		svc.Close()
	})
	h := &hubHarness{api: api, clock: clock, gateway: gateway}
	h.waitPolls(t, 1)
	return h
}

// waitPolls waits until the Gateway has been polled n times in all and the
// last poll has been stored.
func (h *hubHarness) waitPolls(t *testing.T, n int) {
	t.Helper()
	waitFor(t, fmt.Sprintf("gateway poll %d", n), func() bool { return h.gateway.polls() >= n })
	time.Sleep(150 * time.Millisecond)
}

// advance moves the clock one poll interval on and waits for the next poll.
func (h *hubHarness) advance(t *testing.T) {
	t.Helper()
	n := h.gateway.polls()
	h.clock.Advance(interval)
	h.waitPolls(t, n+1)
}

type cacheExpiry struct {
	ExpiresAt  *time.Time `json:"expires_at"`
	TTLSeconds int64      `json:"ttl_seconds"`
	TTLSource  string     `json:"ttl_source"`
	Expired    bool       `json:"expired"`
}

type sessionSummary struct {
	SessionID       string      `json:"session_id"`
	ParentSessionID string      `json:"parent_session_id"`
	RequestCount    int64       `json:"request_count"`
	CacheMissAlerts int64       `json:"cache_miss_alerts"`
	LastModel       string      `json:"last_model"`
	LastSeen        time.Time   `json:"last_seen"`
	CacheHitRate    float64     `json:"cache_hit_rate"`
	CacheExpiry     cacheExpiry `json:"cache_expiry"`
}

type sessionList struct {
	Sessions []sessionSummary `json:"sessions"`
	Sources  map[string]struct {
		LastError *string `json:"last_error"`
	} `json:"sources"`
}

type requestDetail struct {
	At                 time.Time `json:"at"`
	RequestID          string    `json:"request_id"`
	Model              string    `json:"model"`
	InputTokens        int64     `json:"input_tokens"`
	OutputTokens       int64     `json:"output_tokens"`
	CacheReadTokens    int64     `json:"cache_read_tokens"`
	CacheWriteTokens   int64     `json:"cache_write_tokens"`
	CacheWrite5mTokens int64     `json:"cache_write_5m_tokens"`
	CacheWrite1hTokens int64     `json:"cache_write_1h_tokens"`
	ContextTokens      int64     `json:"context_tokens"`
	LatencyMS          float64   `json:"latency_ms"`
	Classification     string    `json:"classification"`
	MissCause          string    `json:"miss_cause"`
}

type sessionDetail struct {
	SessionID       string          `json:"session_id"`
	ParentSessionID string          `json:"parent_session_id"`
	Children        []string        `json:"children"`
	CacheHitRate    float64         `json:"cache_hit_rate"`
	CacheExpiry     cacheExpiry     `json:"cache_expiry"`
	Requests        []requestDetail `json:"requests"`
}

func getJSON(t *testing.T, url string, want int, v any) {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != want {
		t.Fatalf("GET %s: %d %s, want %d", url, resp.StatusCode, raw, want)
	}
	if v != nil {
		if err := json.Unmarshal(raw, v); err != nil {
			t.Fatalf("decode %s: %v", raw, err)
		}
	}
}

func (h *hubHarness) sessions(t *testing.T) sessionList {
	t.Helper()
	var list sessionList
	getJSON(t, h.api.URL+"/v1/sessions", http.StatusOK, &list)
	return list
}

func (h *hubHarness) session(t *testing.T, id string) sessionDetail {
	t.Helper()
	var detail sessionDetail
	getJSON(t, h.api.URL+"/v1/sessions/"+url.PathEscape(id), http.StatusOK, &detail)
	return detail
}

func TestSessionClassifiesGatewayRequests(t *testing.T) {
	gw := &fakeGateway{}
	// The first request writes the cache; the second reads all of it back and
	// adds more (a hit); the third reads less than the second left (a miss).
	gw.put(
		gatewayLog{ID: "r1", At: t0.Add(-30 * time.Minute), Model: "claude-opus", Session: "ses_a",
			LatencyMS: 2000, Prompt: 10000, Output: 300, Write1h: 8000},
		gatewayLog{ID: "r2", At: t0.Add(-20 * time.Minute), Model: "claude-opus", Session: "ses_a",
			LatencyMS: 3000, Prompt: 12000, Output: 400, Read: 8000, Write1h: 3000},
		gatewayLog{ID: "r3", At: t0.Add(-10 * time.Minute), Model: "claude-fable", Session: "ses_a",
			LatencyMS: 4000, Prompt: 18000, Output: 500, Read: 2000, Write1h: 15000},
	)
	h := startHub(t, gw)

	list := h.sessions(t)
	if src, ok := list.Sources["bifrost"]; !ok || src.LastError != nil {
		t.Errorf("sources = %+v, want bifrost with no last_error", list.Sources)
	}
	if len(list.Sessions) != 1 {
		t.Fatalf("sessions = %+v, want only ses_a", list.Sessions)
	}
	s := list.Sessions[0]
	if s.SessionID != "ses_a" || s.RequestCount != 3 || s.LastModel != "claude-fable" {
		t.Errorf("summary = %+v, want ses_a with 3 requests, last model claude-fable", s)
	}
	if !s.LastSeen.Equal(t0.Add(-10 * time.Minute)) {
		t.Errorf("last_seen = %v, want r3's start", s.LastSeen)
	}
	// 10000 cache reads over 40000 context tokens.
	if s.CacheHitRate != 0.25 {
		t.Errorf("cache_hit_rate = %v, want 0.25", s.CacheHitRate)
	}

	d := h.session(t, "ses_a")
	if d.CacheHitRate != 0.25 {
		t.Errorf("detail cache_hit_rate = %v, want 0.25", d.CacheHitRate)
	}
	var got []string
	for _, r := range d.Requests {
		got = append(got, r.RequestID+":"+r.Classification)
	}
	if want := []string{"r1:neutral", "r2:hit", "r3:miss"}; !slices.Equal(got, want) {
		t.Errorf("classifications = %v, want %v", got, want)
	}
	r2 := d.Requests[1]
	want := requestDetail{
		At: t0.Add(-20 * time.Minute), RequestID: "r2", Model: "claude-opus",
		InputTokens: 1000, OutputTokens: 400, CacheReadTokens: 8000,
		CacheWriteTokens: 3000, CacheWrite1hTokens: 3000, ContextTokens: 12000,
		LatencyMS: 3000, Classification: "hit",
	}
	if !r2.At.Equal(want.At) {
		t.Errorf("r2 at = %v, want %v", r2.At, want.At)
	}
	r2.At = want.At
	if r2 != want {
		t.Errorf("r2 = %+v, want %+v", r2, want)
	}
}

func TestCacheExpiryFollowsTheWrittenTTL(t *testing.T) {
	gw := &fakeGateway{}
	gw.put(
		// Wrote at 1h, then only read: the read refreshes the entry for 1h
		// from when its response finished.
		gatewayLog{ID: "i1", At: t0.Add(-50 * time.Minute), Model: "m", Session: "ses_inherit",
			LatencyMS: 1000, Prompt: 5000, Write1h: 5000},
		gatewayLog{ID: "i2", At: t0.Add(-40 * time.Minute), Model: "m", Session: "ses_inherit",
			LatencyMS: 2000, Prompt: 5100, Read: 5000},
		// Wrote at 5m ten minutes ago: cold now.
		gatewayLog{ID: "f1", At: t0.Add(-10 * time.Minute), Model: "m", Session: "ses_5m",
			LatencyMS: 1000, Prompt: 3000, Write5m: 3000},
		// Wrote at both TTLs: the 1h entry is the last to go cold.
		gatewayLog{ID: "b1", At: t0.Add(-10 * time.Minute), Model: "m", Session: "ses_both",
			Prompt: 3000, Write5m: 1000, Write1h: 2000},
		// Used no cache.
		gatewayLog{ID: "n1", At: t0.Add(-5 * time.Minute), Model: "m", Session: "ses_none",
			LatencyMS: 1000, Prompt: 100},
		// Read the cache, but no write says at which TTL.
		gatewayLog{ID: "u1", At: t0.Add(-5 * time.Minute), Model: "m", Session: "ses_unknown",
			LatencyMS: 1000, Prompt: 4000, Read: 4000},
	)
	h := startHub(t, gw)

	at := func(t time.Time) *time.Time { return &t }
	want := map[string]cacheExpiry{
		"ses_inherit": {ExpiresAt: at(t0.Add(-40*time.Minute + 2*time.Second + time.Hour)), TTLSeconds: 3600, TTLSource: "inherited"},
		"ses_5m":      {ExpiresAt: at(t0.Add(-10*time.Minute + time.Second + 5*time.Minute)), TTLSeconds: 300, TTLSource: "write", Expired: true},
		"ses_both":    {ExpiresAt: at(t0.Add(-10*time.Minute + time.Hour)), TTLSeconds: 3600, TTLSource: "write"},
		"ses_none":    {TTLSource: "none"},
		"ses_unknown": {TTLSource: "unknown"},
	}
	sameExpiry := func(got, want cacheExpiry) bool {
		if (got.ExpiresAt == nil) != (want.ExpiresAt == nil) {
			return false
		}
		if got.ExpiresAt != nil && !got.ExpiresAt.Equal(*want.ExpiresAt) {
			return false
		}
		got.ExpiresAt, want.ExpiresAt = nil, nil
		return got == want
	}
	list := h.sessions(t)
	if len(list.Sessions) != len(want) {
		t.Fatalf("sessions = %+v, want %d", list.Sessions, len(want))
	}
	for _, s := range list.Sessions {
		if !sameExpiry(s.CacheExpiry, want[s.SessionID]) {
			t.Errorf("%s list cache_expiry = %+v (expires %v), want %+v (expires %v)",
				s.SessionID, s.CacheExpiry, s.CacheExpiry.ExpiresAt, want[s.SessionID], want[s.SessionID].ExpiresAt)
		}
		if d := h.session(t, s.SessionID); !sameExpiry(d.CacheExpiry, want[s.SessionID]) {
			t.Errorf("%s detail cache_expiry = %+v, want %+v", s.SessionID, d.CacheExpiry, want[s.SessionID])
		}
	}
}

func TestCacheMissesGetAMissCause(t *testing.T) {
	gw := &fakeGateway{}
	gw.put(
		gatewayLog{ID: "c1", At: t0.Add(-10 * time.Hour), Model: "m1", Session: "ses_causes",
			LatencyMS: 1000, Prompt: 10000, Write1h: 10000},
		// Expired too, but a model switch re-writes the cache even when warm.
		gatewayLog{ID: "c2", At: t0.Add(-8 * time.Hour), Model: "m2", Session: "ses_causes",
			LatencyMS: 1000, Prompt: 20000, Write1h: 20000},
		// Expired too, but the context shrank below half: compaction.
		gatewayLog{ID: "c3", At: t0.Add(-6 * time.Hour), Model: "m2", Session: "ses_causes",
			LatencyMS: 1000, Prompt: 5000, Write1h: 5000},
		gatewayLog{ID: "c4", At: t0.Add(-4 * time.Hour), Model: "m2", Session: "ses_causes",
			LatencyMS: 1000, Prompt: 6000, Write1h: 6000},
		// Still warm, same model, no compaction: no known cause.
		gatewayLog{ID: "c5", At: t0.Add(-4*time.Hour + time.Minute), Model: "m2", Session: "ses_causes",
			LatencyMS: 1000, Prompt: 7000, Read: 1000, Write1h: 6000},
		gatewayLog{ID: "c6", At: t0.Add(-4*time.Hour + 2*time.Minute), Model: "m2", Session: "ses_causes",
			LatencyMS: 1000, Prompt: 7100, Read: 7000},
		// No write says at which TTL, so a long gap is never called Expired.
		gatewayLog{ID: "u1", At: t0.Add(-3 * time.Hour), Model: "m", Session: "ses_nottl",
			LatencyMS: 1000, Prompt: 4000, Read: 4000},
		gatewayLog{ID: "u2", At: t0.Add(-1 * time.Hour), Model: "m", Session: "ses_nottl",
			LatencyMS: 1000, Prompt: 4000},
		// i2 only reads, so its TTL is inherited from i1's 1h write; i3 comes after it.
		gatewayLog{ID: "i1", At: t0.Add(-5 * time.Hour), Model: "m", Session: "ses_inherited",
			LatencyMS: 1000, Prompt: 4000, Write1h: 4000},
		gatewayLog{ID: "i2", At: t0.Add(-5*time.Hour + 10*time.Minute), Model: "m", Session: "ses_inherited",
			LatencyMS: 1000, Prompt: 4000, Read: 4000},
		gatewayLog{ID: "i3", At: t0.Add(-2 * time.Hour), Model: "m", Session: "ses_inherited",
			LatencyMS: 1000, Prompt: 4000},
	)
	h := startHub(t, gw)

	causes := func(id string) []string {
		var got []string
		for _, r := range h.session(t, id).Requests {
			got = append(got, r.RequestID+":"+r.Classification+":"+r.MissCause)
		}
		return got
	}
	want := []string{"c1:neutral:", "c2:miss:model_switch", "c3:miss:compaction", "c4:miss:expired", "c5:miss:unknown", "c6:hit:"}
	if got := causes("ses_causes"); !slices.Equal(got, want) {
		t.Errorf("ses_causes = %v, want %v", got, want)
	}
	if got, want := causes("ses_nottl"), []string{"u1:neutral:", "u2:miss:unknown"}; !slices.Equal(got, want) {
		t.Errorf("ses_nottl = %v, want %v", got, want)
	}
	if got, want := causes("ses_inherited"), []string{"i1:neutral:", "i2:hit:", "i3:miss:expired"}; !slices.Equal(got, want) {
		t.Errorf("ses_inherited = %v, want %v", got, want)
	}
}

func TestSessionCacheServesOnlyTheNewestRequest(t *testing.T) {
	gw := &fakeGateway{}
	gw.put(
		gatewayLog{ID: "r1", At: t0.Add(-3 * time.Hour), Model: "m", Session: "ses_c",
			LatencyMS: 1000, Prompt: 8000, Write1h: 8000},
		gatewayLog{ID: "r2", At: t0.Add(-10 * time.Minute), Model: "m", Session: "ses_c",
			LatencyMS: 2000, Prompt: 9000, Write1h: 9000},
	)
	h := startHub(t, gw)

	var raw map[string]json.RawMessage
	getJSON(t, h.api.URL+"/v1/cache/ses_c", http.StatusOK, &raw)
	if len(raw) != 2 || raw["cache_expiry"] == nil || raw["last_request"] == nil {
		t.Errorf("keys = %v, want only cache_expiry and last_request", slices.Collect(maps.Keys(raw)))
	}
	var got struct {
		CacheExpiry cacheExpiry    `json:"cache_expiry"`
		LastRequest map[string]any `json:"last_request"`
	}
	getJSON(t, h.api.URL+"/v1/cache/ses_c", http.StatusOK, &got)
	if got.CacheExpiry.TTLSource != "write" || got.CacheExpiry.TTLSeconds != 3600 {
		t.Errorf("cache_expiry = %+v, want a 1h write", got.CacheExpiry)
	}
	want := map[string]any{
		"at": t0.Add(-10 * time.Minute).UTC().Format(time.RFC3339Nano), "ended_at": t0.Add(-10*time.Minute + 2*time.Second).UTC().Format(time.RFC3339Nano),
		"classification": "miss", "miss_cause": "expired", "cache_write_tokens": float64(9000),
	}
	if !maps.Equal(got.LastRequest, want) {
		t.Errorf("last_request = %v, want %v", got.LastRequest, want)
	}
	getJSON(t, h.api.URL+"/v1/cache/ses_nope", http.StatusNotFound, nil)
}

func TestSubagentSessionsAreLinkedNotFolded(t *testing.T) {
	gw := &fakeGateway{}
	gw.put(
		gatewayLog{ID: "p1", At: t0.Add(-30 * time.Minute), Model: "m", Session: "ses_parent", Prompt: 100},
		gatewayLog{ID: "k2", At: t0.Add(-20 * time.Minute), Model: "m", Session: "ses_kid2", Parent: "ses_parent", Prompt: 100},
		gatewayLog{ID: "k1", At: t0.Add(-25 * time.Minute), Model: "m", Session: "ses_kid1", Parent: "ses_parent", Prompt: 100},
		gatewayLog{ID: "k1b", At: t0.Add(-15 * time.Minute), Model: "m", Session: "ses_kid1", Parent: "ses_parent", Prompt: 100},
		gatewayLog{ID: "s1", At: t0.Add(-10 * time.Minute), Model: "m", Session: "ses_self", Parent: "ses_self", Prompt: 100},
	)
	h := startHub(t, gw)

	got := map[string]sessionSummary{}
	for _, s := range h.sessions(t).Sessions {
		got[s.SessionID] = s
	}
	if p := got["ses_parent"]; p.RequestCount != 1 || p.ParentSessionID != "" {
		t.Errorf("ses_parent = %+v, want its own 1 request and no parent", p)
	}
	if k := got["ses_kid1"]; k.RequestCount != 2 || k.ParentSessionID != "ses_parent" {
		t.Errorf("ses_kid1 = %+v, want 2 requests under ses_parent", k)
	}
	if s := got["ses_self"]; s.ParentSessionID != "" {
		t.Errorf("ses_self parent = %q, want none: a Session isn't its own subagent", s.ParentSessionID)
	}

	parent := h.session(t, "ses_parent")
	if want := []string{"ses_kid1", "ses_kid2"}; !slices.Equal(parent.Children, want) {
		t.Errorf("ses_parent children = %v, want %v in start order", parent.Children, want)
	}
	if len(parent.Requests) != 1 {
		t.Errorf("ses_parent requests = %d, want 1", len(parent.Requests))
	}
	kid := h.session(t, "ses_kid1")
	if kid.ParentSessionID != "ses_parent" || kid.Children == nil || len(kid.Children) != 0 {
		t.Errorf("ses_kid1 parent = %q, children = %#v, want ses_parent and []", kid.ParentSessionID, kid.Children)
	}
}

func (g *fakeGateway) lastStartTime(t *testing.T) time.Time {
	t.Helper()
	g.mu.Lock()
	defer g.mu.Unlock()
	at, err := time.Parse(time.RFC3339Nano, g.queries[len(g.queries)-1].Get("start_time"))
	if err != nil {
		t.Fatalf("last poll start_time: %v", err)
	}
	return at
}

func requestCounts(list sessionList) map[string]int64 {
	counts := map[string]int64{}
	for _, s := range list.Sessions {
		counts[s.SessionID] = s.RequestCount
	}
	return counts
}

func TestGatewayPollsResumeFromTheCursor(t *testing.T) {
	gw := &fakeGateway{}
	// More than one page of history.
	for i := range 1200 {
		gw.put(gatewayLog{ID: fmt.Sprintf("bulk%04d", i), At: t0.Add(-3*time.Hour + time.Duration(i)*time.Second),
			Model: "m", Session: "ses_bulk", Prompt: 10})
	}
	old := gatewayLog{ID: "old", At: t0.Add(-90 * time.Minute), Model: "m", Session: "ses_live", Prompt: 100}
	live := gatewayLog{ID: "live", At: t0.Add(-10 * time.Minute), Model: "m", Session: "ses_live", Status: "processing"}
	after := gatewayLog{ID: "after", At: t0.Add(-30 * time.Second), Model: "m", Session: "ses_live", Prompt: 100}
	gw.put(old, live, after)
	h := startHub(t, gw)

	// A request in progress isn't part of its Session yet.
	if got := requestCounts(h.sessions(t)); got["ses_bulk"] != 1200 || got["ses_live"] != 2 {
		t.Fatalf("request counts = %v, want 1200 bulk and 2 live", got)
	}

	// Once it completes, the next poll reads it again: the cursor waited for it.
	live.Status, live.Prompt, live.LatencyMS = "", 200, 500
	gw.put(live)
	h.advance(t)
	if since := gw.lastStartTime(t); !since.After(old.At) || since.After(live.At) {
		t.Errorf("second poll start_time = %v, want after %v and not after %v", since, old.At, live.At)
	}
	if got := requestCounts(h.sessions(t)); got["ses_live"] != 3 {
		t.Fatalf("ses_live requests = %d, want 3 once the live one completed", got["ses_live"])
	}

	// A log stamped behind the newest one read still turns up.
	gw.put(
		gatewayLog{ID: "late", At: after.At.Add(-30 * time.Second), Model: "m", Session: "ses_live", Prompt: 150},
		gatewayLog{ID: "next", At: after.At.Add(30 * time.Second), Model: "m", Session: "ses_live", Prompt: 250},
	)
	h.advance(t)
	if got := requestCounts(h.sessions(t)); got["ses_live"] != 5 || got["ses_bulk"] != 1200 {
		t.Fatalf("request counts = %v, want 5 live and still 1200 bulk", got)
	}
}

func TestUnknownSessionIs404(t *testing.T) {
	h := startHub(t, &fakeGateway{})
	getJSON(t, h.api.URL+"/v1/sessions/ses_nope", http.StatusNotFound, nil)
}
