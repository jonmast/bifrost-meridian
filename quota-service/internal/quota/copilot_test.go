package quota_test

import (
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jonmast/bifrost-meridian/quota-service/internal/quota"
)

const copilotKey = "ghu-copilot-test"

// copilotReturning serves GitHub's account endpoint, checking the headers the
// real endpoint requires, with the given body.
func copilotReturning(body string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/copilot_internal/user" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+copilotKey {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.Header.Get("User-Agent") != "GitHubCopilot/1.0" {
			http.Error(w, "wrong user agent "+r.Header.Get("User-Agent"), http.StatusForbidden)
			return
		}
		fmt.Fprint(w, body)
	}
}

func startWithCopilot(t *testing.T, copilot http.Handler) *harness {
	t.Helper()
	srv := httptest.NewServer(copilot)
	t.Cleanup(srv.Close)
	now := time.Now()
	h, _ := startBoth(t,
		claudeReturning(10, 20, now, now),
		openCodeGoReturning(1, 2, 3, [3]time.Time{now, now, now}),
		func(c *quota.Config) {
			c.CopilotURL = srv.URL
			c.CopilotToken = copilotKey
		})
	return h
}

func TestServesCopilotQuota(t *testing.T) {
	reset := time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)
	h := startWithCopilot(t, copilotReturning(`{
		"quota_snapshots": {
			"premium_interactions": {"entitlement": 1000, "percent_remaining": 43.4, "unlimited": false},
			"chat": {"entitlement": 0, "percent_remaining": 100, "unlimited": true},
			"completions": {"entitlement": 0, "percent_remaining": 100, "unlimited": true}
		},
		"quota_reset_date": "2026-10-01",
		"quota_reset_date_utc": "2026-10-01T00:00:00Z"
	}`))

	ups := h.eventuallyAll(t, func(u map[string]upstream) bool {
		return len(u["copilot"].Windows) == 1
	})
	got := ups["copilot"]
	if got.LastError != nil {
		t.Fatalf("last_error = %q, want null", *got.LastError)
	}
	w, ok := got.Windows["premium"]
	if !ok {
		t.Fatalf("windows = %+v, want premium", got.Windows)
	}
	if math.Abs(w.Utilization-56.6) > 1e-9 {
		t.Errorf("utilization = %v, want 56.6 (100 − percent_remaining)", w.Utilization)
	}
	if w.ResetsAt == nil || !w.ResetsAt.Equal(reset) {
		t.Errorf("resets_at = %v, want %v", w.ResetsAt, reset)
	}
	// October's cycle starts September 1, a 30-day month.
	if w.WindowSeconds == nil || *w.WindowSeconds != 30*24*60*60 {
		t.Errorf("window_seconds = %v, want %d", w.WindowSeconds, 30*24*60*60)
	}
}

func TestCopilotQuotaDateOnlyReset(t *testing.T) {
	h := startWithCopilot(t, copilotReturning(`{
		"quota_snapshots": {"premium_interactions": {"percent_remaining": 90}},
		"quota_reset_date": "2026-09-01"
	}`))

	ups := h.eventuallyAll(t, func(u map[string]upstream) bool {
		return len(u["copilot"].Windows) == 1
	})
	w := ups["copilot"].Windows["premium"]
	want := time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC)
	if w.ResetsAt == nil || !w.ResetsAt.Equal(want) {
		t.Errorf("resets_at = %v, want %v from the date-only field", w.ResetsAt, want)
	}
	if math.Abs(w.Utilization-10) > 1e-9 {
		t.Errorf("utilization = %v, want 10", w.Utilization)
	}
}

func TestCopilotQuotaWithoutPremiumWindowFails(t *testing.T) {
	h := startWithCopilot(t, copilotReturning(`{
		"quota_snapshots": {"chat": {"percent_remaining": 100, "unlimited": true}},
		"quota_reset_date_utc": "2026-10-01T00:00:00Z"
	}`))

	ups := h.eventuallyAll(t, func(u map[string]upstream) bool { return u["copilot"].LastError != nil })
	if !strings.Contains(*ups["copilot"].LastError, "premium") {
		t.Errorf("last_error = %q, want it to name premium", *ups["copilot"].LastError)
	}
	if len(ups["copilot"].Windows) != 0 {
		t.Errorf("windows = %+v, want none stored", ups["copilot"].Windows)
	}
}

func TestCopilotWithoutTokenHasNoUpstream(t *testing.T) {
	now := time.Now()
	h, _ := startBoth(t,
		claudeReturning(10, 20, now, now),
		openCodeGoReturning(1, 2, 3, [3]time.Time{now, now, now}), nil)

	h.eventuallyAll(t, func(u map[string]upstream) bool { return len(u["opencode-go"].Windows) == 3 })
	if u, ok := h.quota(t)["copilot"]; ok {
		t.Errorf("copilot upstream = %+v, want it absent without COPILOT_TOKEN", u)
	}
}
