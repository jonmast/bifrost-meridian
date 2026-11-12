package quota_test

import (
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"
)

type usageTotals struct {
	Calls            int64 `json:"calls"`
	Failures         int64 `json:"failures"`
	TotalTokens      int64 `json:"total_tokens"`
	InputTokens      int64 `json:"input_tokens"`
	CacheReadTokens  int64 `json:"cache_read_tokens"`
	CacheWriteTokens int64 `json:"cache_write_tokens"`
	OutputTokens     int64 `json:"output_tokens"`
}

type usageSummary struct {
	Since       time.Time   `json:"since"`
	GeneratedAt time.Time   `json:"generated_at"`
	Totals      usageTotals `json:"totals"`
	Last30m     struct {
		RPM float64 `json:"rpm"`
		TPM float64 `json:"tpm"`
	} `json:"last_30m"`
	TopModels []struct {
		Model           string `json:"model"`
		Calls           int64  `json:"calls"`
		Tokens          int64  `json:"tokens"`
		InputTokens     int64  `json:"input_tokens"`
		CacheReadTokens int64  `json:"cache_read_tokens"`
	} `json:"top_models"`
	Sources map[string]struct {
		LastError *string `json:"last_error"`
	} `json:"sources"`
}

func (h *hubHarness) usage(t *testing.T, since time.Time) usageSummary {
	t.Helper()
	var sum usageSummary
	getJSON(t, h.api.URL+"/v1/usage/summary?since="+url.QueryEscape(since.Format(time.RFC3339)), http.StatusOK, &sum)
	return sum
}

func TestUsageSummaryTotalsCompletedGatewayRequestsSinceSince(t *testing.T) {
	since := t0.Add(-3 * time.Hour)
	gw := &fakeGateway{}
	gw.put(
		// Before since: left out.
		gatewayLog{ID: "old", At: since.Add(-time.Second), Model: "m", Prompt: 99999, Output: 99999},
		// Exactly at since: counted. Prompt is uncached input plus cache reads and writes.
		gatewayLog{ID: "r1", At: since, Model: "m", Session: "ses_a", Prompt: 10000, Output: 300, Read: 6000, Write1h: 3000},
		gatewayLog{ID: "r2", At: t0.Add(-time.Hour), Model: "m", Prompt: 2000, Output: 100, Read: 1000, Write5m: 500},
		// Errored: a call and a failure.
		gatewayLog{ID: "r3", At: t0.Add(-50 * time.Minute), Model: "m", Status: "error", Prompt: 50},
		// Still in progress: left out.
		gatewayLog{ID: "r4", At: t0.Add(-time.Minute), Model: "m", Status: "processing"},
	)
	h := startHub(t, gw)

	sum := h.usage(t, since)
	if !sum.Since.Equal(since) || !sum.GeneratedAt.Equal(t0) {
		t.Errorf("since, generated_at = %v, %v; want %v, %v", sum.Since, sum.GeneratedAt, since, t0)
	}
	want := usageTotals{Calls: 3, Failures: 1, TotalTokens: 12450, InputTokens: 12050,
		CacheReadTokens: 7000, CacheWriteTokens: 3500, OutputTokens: 400}
	if sum.Totals != want {
		t.Errorf("totals = %+v, want %+v", sum.Totals, want)
	}
	if src, ok := sum.Sources["bifrost"]; !ok || src.LastError != nil {
		t.Errorf("sources = %+v, want bifrost with no last_error", sum.Sources)
	}
}

func TestUsageSummaryCountsWhatMeridianFailedAsAFailure(t *testing.T) {
	since := t0.Add(-time.Hour)
	gw := &fakeGateway{}
	gw.put(
		gatewayLog{ID: "r1", At: t0.Add(-30 * time.Minute), Model: "m", Session: "ses_a", Prompt: 100},
		// The Gateway logged it a success; Meridian answered 429.
		gatewayLog{ID: "r2", At: t0.Add(-20 * time.Minute), Model: "m", Session: "ses_a"},
	)
	m := &fakeMeridian{}
	m.record(metric("r2", t0.Add(-20*time.Minute+time.Second), map[string]any{"status": 429, "error": "rate_limit_error"}))
	h := startMeridianHub(t, gw, m)

	if got := h.usage(t, since).Totals; got.Calls != 2 || got.Failures != 1 {
		t.Errorf("calls, failures = %d, %d; want 2, 1", got.Calls, got.Failures)
	}
}

func TestUsageSummaryLast30mIgnoresSince(t *testing.T) {
	gw := &fakeGateway{}
	gw.put(
		// Just outside the last 30 minutes.
		gatewayLog{ID: "out", At: t0.Add(-30*time.Minute - time.Second), Model: "m", Prompt: 99999},
		gatewayLog{ID: "r1", At: t0.Add(-29 * time.Minute), Model: "m", Prompt: 2000, Output: 1000},
		gatewayLog{ID: "r2", At: t0.Add(-10 * time.Minute), Model: "m", Status: "error", Prompt: 500, Output: 500},
		gatewayLog{ID: "r3", At: t0.Add(-time.Minute), Model: "m", Prompt: 4000, Output: 1000},
		gatewayLog{ID: "live", At: t0.Add(-time.Minute), Model: "m", Status: "processing"},
	)
	h := startHub(t, gw)

	// since is after every request; the last 30 minutes still count them.
	sum := h.usage(t, t0.Add(time.Minute))
	if sum.Totals.Calls != 0 {
		t.Errorf("calls = %d, want 0 after since", sum.Totals.Calls)
	}
	// 3 calls and 9000 tokens over 30 minutes.
	if sum.Last30m.RPM != 0.1 || sum.Last30m.TPM != 300 {
		t.Errorf("last_30m = %+v, want rpm 0.1, tpm 300", sum.Last30m)
	}
}

func TestUsageSummaryTopModelsByCallsThenTokens(t *testing.T) {
	since := t0.Add(-time.Hour)
	gw := &fakeGateway{}
	call := func(id, model string, tokens int64, status string) gatewayLog {
		return gatewayLog{ID: id, At: t0.Add(-10 * time.Minute), Model: model, Prompt: tokens, Read: tokens * 4 / 5, Status: status}
	}
	gw.put(
		call("a1", "opus", 10, ""), call("a2", "opus", 10, ""), call("a3", "opus", 10, "error"),
		// Two calls each: fable outweighs sonnet in tokens; haiku doesn't make the top 3.
		call("b1", "sonnet", 100, ""), call("b2", "sonnet", 100, ""),
		call("c1", "fable", 500, ""), call("c2", "fable", 500, ""),
		call("d1", "haiku", 50, ""), call("d2", "haiku", 50, ""),
		call("e1", "haiku", 9999, "processing"),
		// Before since.
		gatewayLog{ID: "old", At: since.Add(-time.Minute), Model: "haiku", Prompt: 1},
	)
	h := startHub(t, gw)

	type top struct {
		Model                       string
		Calls, Tokens, Input, Reads int64
	}
	var got []top
	for _, m := range h.usage(t, since).TopModels {
		got = append(got, top{m.Model, m.Calls, m.Tokens, m.InputTokens, m.CacheReadTokens})
	}
	want := []top{{"opus", 3, 30, 30, 24}, {"fable", 2, 1000, 1000, 800}, {"sonnet", 2, 200, 200, 160}}
	if !slices.Equal(got, want) {
		t.Errorf("top_models = %v, want %v", got, want)
	}
}

func TestUsageSummarySinceDefaultsToStartOfToday(t *testing.T) {
	gw := &fakeGateway{}
	gw.put(gatewayLog{ID: "r1", At: t0, Model: "m", Prompt: 100})
	h := startHub(t, gw)

	var sum usageSummary
	getJSON(t, h.api.URL+"/v1/usage/summary", http.StatusOK, &sum)
	// TZ decides where today starts.
	local := t0.In(time.Local)
	if midnight := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, time.Local); !sum.Since.Equal(midnight) {
		t.Errorf("since = %v, want %v", sum.Since, midnight)
	}
	if sum.Totals.Calls != 1 {
		t.Errorf("calls = %d, want 1", sum.Totals.Calls)
	}

	for _, bad := range []string{"yesterday", "2026-09-01", "1756684800"} {
		getJSON(t, h.api.URL+"/v1/usage/summary?since="+bad, http.StatusBadRequest, nil)
	}
}

func TestUsageSummaryReportsAFailingGateway(t *testing.T) {
	h := startHub(t, &fakeGateway{fail: http.StatusBadGateway})

	sum := h.usage(t, t0.Add(-time.Hour))
	if sum.Totals != (usageTotals{}) || sum.TopModels == nil || len(sum.TopModels) != 0 {
		t.Errorf("totals = %+v, top_models = %#v; want zeros and []", sum.Totals, sum.TopModels)
	}
	if err := sum.Sources["bifrost"].LastError; err == nil || !strings.Contains(*err, "502") {
		t.Errorf("bifrost last_error = %v, want the 502", err)
	}
}

func TestUsageSummaryReportsTheGatewaySourceOff(t *testing.T) {
	h := start(t, dsnOnly(newDatabase(t)), &countingUpstream{util: 0.1})

	var sum usageSummary
	getJSON(t, h.api.URL+"/v1/usage/summary", http.StatusOK, &sum)
	if sum.Totals != (usageTotals{}) {
		t.Errorf("totals = %+v, want zeros", sum.Totals)
	}
	if err := sum.Sources["bifrost"].LastError; err == nil || !strings.Contains(*err, "BIFROST_URL") {
		t.Errorf("bifrost last_error = %v, want it to say BIFROST_URL is unset", err)
	}
}

func TestUsageSummaryCountsOnlyGatewayRequests(t *testing.T) {
	gw := &fakeGateway{}
	gw.put(gatewayLog{ID: "r1", At: t0.Add(-5 * time.Minute), Model: "m", Prompt: 100, Output: 10})
	m := &fakeMeridian{}
	// r1 joined with its Gateway log; r2 only reported by Meridian so far.
	m.record(metric("r1", t0.Add(-4*time.Minute), nil), metric("r2", t0.Add(-time.Minute), nil))
	h := startMeridianHub(t, gw, m)

	if got := h.usage(t, t0.Add(-time.Hour)).Totals; got.Calls != 1 || got.TotalTokens != 110 {
		t.Errorf("totals = %+v, want only r1: 1 call, 110 tokens", got)
	}
}
