package quota_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jonmast/bifrost-meridian/quota-service/internal/quota"
)

const meridianKey = "meridian-test-key"

// fakeMeridian serves Meridian's Quota and its telemetry ring buffers the way
// Meridian does: each buffer holds the newest capacity entries in the order
// they were recorded, and /telemetry/{requests,logs} return them newest
// first, at most 500, stopping at the first entry older than since.
type fakeMeridian struct {
	capacity int

	mu        sync.Mutex
	metrics   []map[string]any
	logs      []map[string]any
	logPolls  int
	sawHops   bool
	sawFilter bool
}

func (m *fakeMeridian) record(metrics ...map[string]any) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.metrics = m.keep(append(m.metrics, metrics...))
}

func (m *fakeMeridian) log(entries ...map[string]any) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.logs = m.keep(append(m.logs, entries...))
}

func (m *fakeMeridian) keep(buf []map[string]any) []map[string]any {
	if m.capacity > 0 && len(buf) > m.capacity {
		return buf[len(buf)-m.capacity:]
	}
	return buf
}

// restart empties both buffers, as an in-memory Meridian's restart does.
func (m *fakeMeridian) restart() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.metrics, m.logs = nil, nil
}

func (m *fakeMeridian) polls() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.logPolls
}

func (m *fakeMeridian) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("x-api-key") != meridianKey {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	q := r.URL.Query()
	m.mu.Lock()
	var buf []map[string]any
	switch r.URL.Path {
	case "/v1/usage/quota":
		m.mu.Unlock()
		fmt.Fprint(w, `{"buckets":[{"type":"five_hour","utilization":0.1},{"type":"seven_day","utilization":0.1}]}`)
		return
	case "/telemetry/requests":
		buf = m.metrics
		m.sawHops = m.sawHops || q.Get("hops") == "1"
	case "/telemetry/logs":
		buf = m.logs
		m.logPolls++
		m.sawFilter = m.sawFilter || q.Has("category")
	default:
		m.mu.Unlock()
		http.NotFound(w, r)
		return
	}
	buf = append([]map[string]any(nil), buf...)
	m.mu.Unlock()

	limit, _ := strconv.Atoi(q.Get("limit"))
	limit = min(limit, 500)
	since, _ := strconv.ParseInt(q.Get("since"), 10, 64)
	out := []map[string]any{}
	for i := len(buf) - 1; i >= 0 && len(out) < limit; i-- {
		if since > 0 && buf[i]["timestamp"].(int64) < since {
			break
		}
		out = append(out, buf[i])
	}
	_ = json.NewEncoder(w).Encode(out)
}

func ms(t time.Time) int64 { return t.UnixMilli() }

// metric is a Meridian /telemetry/requests row for a request that completed at at.
func metric(id string, at time.Time, fields map[string]any) map[string]any {
	m := map[string]any{
		"requestId": id, "timestamp": ms(at), "adapter": "opencode", "model": "claude-opus-4-6",
		"mode": "stream", "isResume": true, "isPassthrough": true, "status": 200, "error": nil,
		"queueWaitMs": 5, "ttfbMs": 800, "upstreamDurationMs": 2900, "totalDurationMs": 3000,
		"inputTokens": 10, "outputTokens": 400, "cacheReadInputTokens": 8000,
		"cacheCreationInputTokens": 3000, "cacheHitRate": 0.72, "profileId": "max",
		"content": "never stored",
	}
	for k, v := range fields {
		m[k] = v
	}
	return m
}

func logEntry(at time.Time, category, requestID, message string) map[string]any {
	return map[string]any{"level": "error", "category": category, "requestId": requestID, "message": message, "timestamp": ms(at)}
}

type meridianHarness struct {
	*hubHarness
	meridian *fakeMeridian
}

// startMeridianHub runs the hub against gw and a fake Meridian, and waits for
// the first poll of each.
func startMeridianHub(t *testing.T, gw *fakeGateway, m *fakeMeridian) *meridianHarness {
	t.Helper()
	srv := httptest.NewServer(m)
	t.Cleanup(srv.Close)
	h := &meridianHarness{startHub(t, gw, func(cfg *quota.Config) {
		cfg.MeridianURL, cfg.MeridianAPIKey = srv.URL, meridianKey
	}), m}
	h.waitMeridian(t, 1)
	return h
}

func (h *meridianHarness) waitMeridian(t *testing.T, n int) {
	t.Helper()
	waitFor(t, fmt.Sprintf("meridian poll %d", n), func() bool { return h.meridian.polls() >= n })
	time.Sleep(150 * time.Millisecond)
}

// advanceAll moves the clock one interval on and waits for the next poll of
// both the Gateway and Meridian.
func (h *meridianHarness) advanceAll(t *testing.T) {
	t.Helper()
	n := h.meridian.polls()
	h.advance(t)
	h.waitMeridian(t, n+1)
}

func (h *meridianHarness) meridianError(t *testing.T) *string {
	t.Helper()
	src, ok := h.sessions(t).Sources["meridian"]
	if !ok {
		t.Fatal("sources has no meridian")
	}
	return src.LastError
}

type meridianDetail struct {
	Requests []struct {
		RequestID      string `json:"request_id"`
		Classification string `json:"classification"`
		Meridian       *struct {
			At                  time.Time `json:"at"`
			Adapter             *string   `json:"adapter"`
			IsResume            *bool     `json:"is_resume"`
			Status              *int      `json:"status"`
			ProfileID           *string   `json:"profile_id"`
			TTFBMS              *float64  `json:"ttfb_ms"`
			TotalDurationMS     *float64  `json:"total_duration_ms"`
			CacheReadTokens     *int64    `json:"cache_read_tokens"`
			CacheCreationTokens *int64    `json:"cache_creation_tokens"`
			CacheHitRate        *float64  `json:"cache_hit_rate"`
		} `json:"meridian"`
		CacheMissAlert *struct {
			At     time.Time `json:"at"`
			Level  string    `json:"level"`
			Detail string    `json:"detail"`
		} `json:"cache_miss_alert"`
	} `json:"requests"`
}

func (h *meridianHarness) detail(t *testing.T, id string) meridianDetail {
	t.Helper()
	var d meridianDetail
	getJSON(t, h.api.URL+"/v1/sessions/"+id, http.StatusOK, &d)
	return d
}

func TestMeridianTelemetryJoinsGatewayRequests(t *testing.T) {
	gw := &fakeGateway{}
	gw.put(
		gatewayLog{ID: "r1", At: t0.Add(-20 * time.Minute), Model: "claude-opus", Session: "ses_a",
			LatencyMS: 3000, Prompt: 10000, Output: 300, Write1h: 8000},
		gatewayLog{ID: "r2", At: t0.Add(-10 * time.Minute), Model: "claude-opus", Session: "ses_a",
			LatencyMS: 3000, Prompt: 12000, Output: 400, Read: 100, Write1h: 11000},
	)
	m := &fakeMeridian{}
	r1Done, r2Done := t0.Add(-20*time.Minute+3*time.Second), t0.Add(-10*time.Minute+3*time.Second)
	m.record(
		metric("r1", r1Done, map[string]any{"isResume": false, "cacheReadInputTokens": 0, "cacheHitRate": 0}),
		metric("r2", r2Done, map[string]any{"cacheReadInputTokens": 100, "cacheHitRate": 0.008}),
	)
	m.log(
		logEntry(r1Done, "session", "r1", "r1 resumed"),
		logEntry(r1Done, "token", "r1", "r1 context_spike: Input tokens grew 300% in one turn"),
		logEntry(r2Done, "token", "r2", "r2 cache_miss: Cache hit rate 1% on resume (expected >50%)."),
	)
	h := startMeridianHub(t, gw, m)

	if !m.sawHops || m.sawFilter {
		t.Errorf("hops=1 requested %v, logs filtered %v; want every hop and unfiltered logs", m.sawHops, m.sawFilter)
	}
	if err := h.meridianError(t); err != nil {
		t.Errorf("meridian last_error = %q, want null", *err)
	}
	if s := h.sessions(t).Sessions[0]; s.CacheMissAlerts != 1 {
		t.Errorf("cache_miss_alerts = %d, want 1", s.CacheMissAlerts)
	}

	d := h.detail(t, "ses_a")
	if len(d.Requests) != 2 {
		t.Fatalf("requests = %+v, want r1 and r2", d.Requests)
	}
	r1, r2 := d.Requests[0], d.Requests[1]
	if r1.Meridian == nil || r2.Meridian == nil {
		t.Fatalf("meridian = %+v, %+v; want both joined", r1.Meridian, r2.Meridian)
	}
	if got := r2.Meridian; !got.At.Equal(r2Done) || *got.Adapter != "opencode" || !*got.IsResume || *got.Status != 200 ||
		*got.ProfileID != "max" || *got.TTFBMS != 800 || *got.TotalDurationMS != 3000 ||
		*got.CacheReadTokens != 100 || *got.CacheCreationTokens != 3000 || *got.CacheHitRate != 0.008 {
		t.Errorf("r2 meridian = %+v", *got)
	}
	if *r1.Meridian.IsResume {
		t.Error("r1 is_resume = true, want false")
	}
	// Only cache_miss alerts are kept; the context_spike on r1 isn't.
	if r1.CacheMissAlert != nil {
		t.Errorf("r1 cache_miss_alert = %+v, want none", *r1.CacheMissAlert)
	}
	if a := r2.CacheMissAlert; a == nil || !a.At.Equal(r2Done) || a.Level != "error" ||
		a.Detail != "Cache hit rate 1% on resume (expected >50%)." {
		t.Errorf("r2 cache_miss_alert = %+v", a)
	}
}

func TestMeridianRowWaitsForItsGatewayLog(t *testing.T) {
	gw := &fakeGateway{}
	gw.put(gatewayLog{ID: "r1", At: t0.Add(-5 * time.Minute), Model: "m", Session: "ses_a", Prompt: 100})
	m := &fakeMeridian{}
	// r2 completes in Meridian before the Gateway has logged it.
	m.record(metric("r2", t0.Add(-time.Minute), nil))
	m.log(logEntry(t0.Add(-time.Minute), "token", "r2", "r2 cache_miss: Cache hit rate 0% on resume."))
	h := startMeridianHub(t, gw, m)

	if got := requestCounts(h.sessions(t)); got["ses_a"] != 1 || len(got) != 1 {
		t.Fatalf("request counts = %v, want only ses_a's r1", got)
	}
	gw.put(gatewayLog{ID: "r2", At: t0.Add(-90 * time.Second), Model: "m", Session: "ses_a", Prompt: 200, LatencyMS: 30000})
	h.advanceAll(t)
	d := h.detail(t, "ses_a")
	if len(d.Requests) != 2 || d.Requests[1].Meridian == nil || d.Requests[1].CacheMissAlert == nil {
		t.Fatalf("requests = %+v, want r2 joined with its Meridian row and alert", d.Requests)
	}
}

func TestMeridianRouteHopsKeepTheAnsweringHop(t *testing.T) {
	gw := &fakeGateway{}
	gw.put(gatewayLog{ID: "r1", At: t0.Add(-5 * time.Minute), Model: "m", Session: "ses_a", Prompt: 100})
	m := &fakeMeridian{}
	m.record(
		metric("r1", t0.Add(-4*time.Minute), map[string]any{"routeAttempt": 0, "profileId": "max", "status": 429, "error": "rate_limit_error"}),
		metric("r1", t0.Add(-4*time.Minute+time.Second), map[string]any{"routeAttempt": 1, "profileId": "pro"}),
	)
	h := startMeridianHub(t, gw, m)

	got := h.detail(t, "ses_a").Requests[0].Meridian
	if got == nil || *got.ProfileID != "pro" || *got.Status != 200 {
		t.Errorf("r1 meridian = %+v, want the answering hop on pro", got)
	}
}

func TestRequestsMeridianFailedDontCountForTheCache(t *testing.T) {
	gw := &fakeGateway{}
	// The Gateway logs a passthrough stream Meridian answered with a 429 as a
	// success with no tokens; it's shown, but must not read as a Cache Miss.
	gw.put(
		gatewayLog{ID: "r1", At: t0.Add(-30 * time.Minute), Model: "m", Session: "ses_a",
			LatencyMS: 3000, Prompt: 10000, Write1h: 10000},
		gatewayLog{ID: "r2", At: t0.Add(-20 * time.Minute), Model: "m", Session: "ses_a", LatencyMS: 3000},
		gatewayLog{ID: "r3", At: t0.Add(-10 * time.Minute), Model: "m", Session: "ses_a",
			LatencyMS: 3000, Prompt: 12000, Read: 10000, Write1h: 2000},
	)
	m := &fakeMeridian{}
	m.record(
		metric("r1", t0.Add(-30*time.Minute+3*time.Second), nil),
		metric("r2", t0.Add(-20*time.Minute+3*time.Second), map[string]any{"status": 429, "error": "rate_limit_error"}),
		metric("r3", t0.Add(-10*time.Minute+3*time.Second), nil),
	)
	h := startMeridianHub(t, gw, m)

	if got := requestCounts(h.sessions(t)); got["ses_a"] != 2 {
		t.Errorf("request counts = %v, want ses_a with r1 and r3", got)
	}
	var got []string
	for _, r := range h.detail(t, "ses_a").Requests {
		got = append(got, r.RequestID+":"+r.Classification)
	}
	if want := []string{"r1:neutral", "r2:failed", "r3:hit"}; !slices.Equal(got, want) {
		t.Errorf("classifications = %v, want %v", got, want)
	}

	// A failed newest request leaves the cache as the last counted one left it.
	gw.put(gatewayLog{ID: "r4", At: t0.Add(-5 * time.Minute), Model: "m", Session: "ses_a", LatencyMS: 3000})
	m.record(metric("r4", t0.Add(-5*time.Minute+3*time.Second), map[string]any{"status": 429, "error": "rate_limit_error"}))
	h.advanceAll(t)
	var c struct {
		LastRequest struct {
			Classification   string `json:"classification"`
			CacheWriteTokens int64  `json:"cache_write_tokens"`
		} `json:"last_request"`
	}
	getJSON(t, h.api.URL+"/v1/cache/ses_a", http.StatusOK, &c)
	if c.LastRequest.Classification != "hit" || c.LastRequest.CacheWriteTokens != 2000 {
		t.Errorf("last_request = %+v, want r3's hit", c.LastRequest)
	}
}

func TestMeridianBufferOverflowIsReported(t *testing.T) {
	m := &fakeMeridian{capacity: 3}
	m.record(metric("a1", t0.Add(-time.Minute), nil))
	m.log(logEntry(t0.Add(-time.Minute), "session", "a1", "a1 new"))
	h := startMeridianHub(t, &fakeGateway{}, m)
	if err := h.meridianError(t); err != nil {
		t.Fatalf("meridian last_error = %q after the first poll, want null", *err)
	}

	// More requests complete between polls than the buffer holds: a1 is gone.
	for i := range 4 {
		m.record(metric(fmt.Sprintf("b%d", i), t0.Add(time.Duration(i)*time.Second), nil))
	}
	h.advanceAll(t)
	err := h.meridianError(t)
	if err == nil || !strings.Contains(*err, "requests between") || !strings.Contains(*err, "may be missing") {
		t.Fatalf("meridian last_error = %v, want a gap in requests", err)
	}
	if strings.Contains(*err, "logs") {
		t.Errorf("meridian last_error = %q, want only requests reported: the log buffer kept its entry", *err)
	}
	// A failing telemetry source leaves Quota alone.
	if c := (&harness{api: h.api}).quota(t)["claude"]; c.LastError != nil {
		t.Errorf("claude last_error = %q, want null", *c.LastError)
	}

	// The next poll picks up from the newest entry it read, so it's whole.
	h.advanceAll(t)
	if err := h.meridianError(t); err != nil {
		t.Errorf("meridian last_error = %q once caught up, want null", *err)
	}
}

func TestMeridianRestartIsReported(t *testing.T) {
	m := &fakeMeridian{}
	m.record(metric("a1", t0.Add(-time.Minute), nil))
	h := startMeridianHub(t, &fakeGateway{}, m)

	m.restart()
	h.advanceAll(t)
	if err := h.meridianError(t); err == nil || !strings.Contains(*err, "restarted") {
		t.Fatalf("meridian last_error = %v, want a restart reported", err)
	}
	// Starting over, the next poll is whole and reads what Meridian recorded.
	m.record(metric("a2", t0.Add(time.Minute), nil))
	h.advanceAll(t)
	if err := h.meridianError(t); err != nil {
		t.Errorf("meridian last_error = %q after starting over, want null", *err)
	}
}

func TestMeridianTelemetryFailureLeavesQuotaAlone(t *testing.T) {
	// countingMeridian serves Quota but has no telemetry.
	h := startHub(t, &fakeGateway{})
	waitFor(t, "meridian telemetry failure", func() bool {
		src := h.sessions(t).Sources["meridian"]
		return src.LastError != nil && strings.Contains(*src.LastError, "404")
	})
	if c := (&harness{api: h.api}).quota(t)["claude"]; c.LastError != nil {
		t.Errorf("claude last_error = %q, want null", *c.LastError)
	}
}
